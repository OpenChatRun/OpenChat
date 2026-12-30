/**
 * Conversations and messages, for agents. Visitor-facing code does not use this file: it has its own
 * repository, which cannot read internal notes. Write rules: docs/architecture/data-model.md.
 */
import { canAssignConversation, canChangeConversationTeam, signTicket, TICKET_TTL_SECONDS, verifyTicket, type TicketClaims } from '@openchat/auth';
import { type StoredMessageFiles, adminRepository, memberIsActive, sessionIsLive, mergeContacts, markNotDuplicates, possibleDuplicates, repositories, type PossibleDuplicateSide, type ContactMergeRefusal, type AdminContext, type AssistantHandoverReason, type AttachmentJson, type ContactDetailRow, type ContactRow, type ConversationChange, type ConversationChannel, type ConversationRow, type ConversationStatus, type LastMessageRow, type Database, type StoredMessage, type WorkspaceContext, MESSENGER_WINDOW_MS, WHATSAPP_WINDOW_MS } from '@openchat/database';
import { AGENT_SOCKET_MS, API_KEY_SOCKET_MS, AppError, canonicalLanguage, notFound, toIso } from '@openchat/shared';
import { toAttachment } from './attachments';
import type { AuthDeps } from './auth-flows';
import { translateReply, type TranslationDeps } from './translation';
import { responseTargetsOf } from './targets';
import { requireCapability } from './workspaces';

/** Meta's 24-hour window for replies on WhatsApp (ADR-0026), from the customer's last message. */
export const whatsappWindowOpen = (lastCustomerMessageAt: number | null, now = Date.now()) => lastCustomerMessageAt !== null && now < lastCustomerMessageAt + WHATSAPP_WINDOW_MS;
/** Meta's 24-hour window for replies on Messenger (ADR-0027), from the customer's last message. */
export const messengerWindowOpen = (lastCustomerMessageAt: number | null, now = Date.now()) => lastCustomerMessageAt !== null && now < lastCustomerMessageAt + MESSENGER_WINDOW_MS;
export const messengerWindowClosed = () =>
  new AppError(409, 'messenger_window_closed', 'More than 24 hours have passed since the customer last wrote on Messenger, so Meta allows no reply until they write again. Add an internal note instead');
/** Instagram's window is Messenger's (ADR-0028), but the customer is told where they wrote. */
export const instagramWindowClosed = () =>
  new AppError(409, 'instagram_window_closed', 'More than 24 hours have passed since the customer last wrote on Instagram, so Meta allows no reply until they write again. Add an internal note instead');
export const whatsappWindowClosed = () =>
  new AppError(409, 'whatsapp_window_closed', 'More than 24 hours have passed since the customer last wrote on WhatsApp, so Meta allows no reply until they write again. Add an internal note instead');

const invalidCursor = () => new AppError(400, 'invalid_cursor', 'This cursor is not valid for these filters');

const toRating = (row: { visitorRating: 'good' | 'bad' | null; visitorRatingComment: string | null; visitorRatedAt: number | null }) =>
  row.visitorRating === null || row.visitorRatedAt === null ? null : { value: row.visitorRating, comment: row.visitorRatingComment, at: toIso(row.visitorRatedAt) };

export const toConversation = (row: ConversationRow) => ({
  id: row.id,
  websiteId: row.websiteId,
  contactId: row.contactId,
  contactName: row.contactName,
  contactEmail: row.contactEmail,
  tags: JSON.parse(row.tagsJson) as { id: string; name: string }[],
  assignedMemberId: row.assignedMemberId,
  teamId: row.teamId,
  status: row.status,
  priority: row.priority,
  subject: row.subject,
  version: row.version,
  lastMessageSeq: row.lastMessageSeq,
  lastMessageAt: row.lastMessageAt === null ? null : toIso(row.lastMessageAt),
  lastReadSeq: row.lastReadSeq,
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
  assistantState: row.assistantState,
  helpArticleId: row.helpArticleId,
  visitorLanguage: row.visitorLanguage,
  lastMessage: row.lastMessageJson === null ? null : (JSON.parse(row.lastMessageJson) as LastMessageRow),
  ...(row.searchMatchJson ? { searchMatch: JSON.parse(row.searchMatchJson) as { text: string; seq: number; type: LastMessageRow['type'] } } : {}),
  visitorReadSeq: row.visitorReadSeq,
  visitorPage: row.visitorPageUrl === null || row.visitorPageAt === null ? null : { url: row.visitorPageUrl, at: toIso(row.visitorPageAt) },
  rating: toRating(row),
  channel: row.channel,
  ...(row.channel === 'email' ? { spamAt: row.spamAt === null ? null : toIso(row.spamAt) } : {}),
  ...(row.channel === 'whatsapp' ? { whatsappWindowEndsAt: row.whatsappLastCustomerMessageAt === null ? null : toIso(row.whatsappLastCustomerMessageAt + WHATSAPP_WINDOW_MS) } : {}),
  ...(row.channel === 'messenger' || row.channel === 'instagram' ? { messengerWindowEndsAt: row.messengerLastCustomerMessageAt === null ? null : toIso(row.messengerLastCustomerMessageAt + MESSENGER_WINDOW_MS) } : {}),
  // Telegram has no window, but no reply reaches a customer who has blocked the bot (ADR-0036 step 2).
  ...(row.channel === 'telegram' ? { telegramBlocked: row.telegramBlocked === 1 } : {}),
  responseTargets: responseTargetsOf(row),
});

/** The files of one email reply together (ADR-0030). */
export const EMAIL_FILES_MAX_BYTES = 10 * 1024 * 1024;

const invalidAttachments = () => new AppError(400, 'invalid_attachments', 'A file on this message was not uploaded by you to this conversation, or has already been sent');

export const toMessage = (row: StoredMessage) => ({
  id: row.id,
  conversationId: row.conversationId,
  seq: row.seq,
  publicSeq: row.publicSeq,
  clientMessageId: row.clientMessageId,
  sender: { type: row.senderType as 'visitor' | 'member' | 'system', id: row.senderId, displayName: row.senderName, ...(row.senderRemoved ? { removed: true } : {}) },
  type: row.type,
  visibility: row.visibility,
  content: row.content,
  attachments: (JSON.parse(row.attachmentsJson) as AttachmentJson[]).map((file) => toAttachment(file, `/api/v1/workspaces/${row.workspaceId}/attachments/${file.id}`)),
  createdAt: toIso(row.createdAt),
  metadata: {},
  ...(row.assistantKind ? { assistant: { kind: row.assistantKind, ...(row.assistantReason ? { reason: row.assistantReason as AssistantHandoverReason } : {}), ...(row.assistantCustom ? { custom: true } : {}) } } : {}),
  ...(row.translationsJson && row.translationsJson !== '[]' ? { translations: JSON.parse(row.translationsJson) as { language: string; content: string }[] } : {}),
  ...(row.originalLanguage && row.originalContent !== null ? { original: { language: row.originalLanguage, content: row.originalContent } } : {}),
  ...whatsappState(row.whatsappJson),
  ...messengerState(row.messengerJson),
  ...telegramState(row.telegramJson ?? null),
  ...(row.emailJson ? { email: emailState(row.emailJson) } : {}),
  ...(row.inStorage ? { inStorage: true as const } : {}),
  ...(row.greetingId ? { greeting: { id: row.greetingId } } : {}),
  ...(row.automationRuleId ? { automation: { ruleId: row.automationRuleId, ruleName: row.automationRuleName ?? '' } } : {}),
  ...flowOfMessage(row.flowJson ?? null),
  ...(row.mentionsJson ? { mentions: JSON.parse(row.mentionsJson) as { memberIds: string[]; teamIds: string[]; notified: string[] } } : {}),
});

/** A chatbot flow's message (ADR-0042), for members: which flow, and a question's buttons. */
function flowOfMessage(json: string | null): { flow?: { flowId: string; flowName: string; stepId: string; choices?: { id: string; label: string }[] } } {
  const flow = parseFlowJson(json);
  return flow ? { flow } : {};
}

/** A flow message's `flow` metadata, or null if it is not one or cannot be read. */
export function parseFlowJson(json: string | null): { flowId: string; flowName: string; stepId: string; choices?: { id: string; label: string }[] } | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as { flowId?: unknown; flowName?: unknown; stepId?: unknown; choices?: unknown };
    if (typeof value.flowId !== 'string' || typeof value.stepId !== 'string') return null;
    const choices = Array.isArray(value.choices)
      ? value.choices.flatMap((c: unknown) => {
          const choice = c as { id?: unknown; label?: unknown };
          return typeof choice?.id === 'string' && typeof choice.label === 'string' ? [{ id: choice.id, label: choice.label }] : [];
        })
      : undefined;
    return { flowId: value.flowId, flowName: typeof value.flowName === 'string' ? value.flowName : '', stepId: value.stepId, ...(choices ? { choices } : {}) };
  } catch {
    return null;
  }
}

const EMAIL_DELIVERIES = ['sending', 'sent', 'failed'] as const;
const EMAIL_SEND_ERRORS = ['suppressed', 'no_address', 'too_large', 'unavailable'] as const;

/** Only the address, and only when it is not the contact's own. The email's Message-ID stays on the server. */
function emailState(json: string): { from?: string; filesNotKept?: number; cc?: string[]; proven?: boolean; delivery?: (typeof EMAIL_DELIVERIES)[number]; error?: { reason: (typeof EMAIL_SEND_ERRORS)[number] } } {
  const { from, filesNotKept, cc, proven, delivery, error } = JSON.parse(json) as { from?: unknown; filesNotKept?: unknown; cc?: unknown; proven?: unknown; delivery?: unknown; error?: unknown };
  const sending = EMAIL_DELIVERIES.find((d) => d === delivery);
  return {
    ...(sending ? { delivery: sending } : {}),
    ...(sending === 'failed' ? { error: { reason: EMAIL_SEND_ERRORS.find((r) => r === error) ?? 'unavailable' } } : {}),
    ...(typeof from === 'string' ? { from } : {}),
    ...(typeof filesNotKept === 'number' ? { filesNotKept } : {}),
    ...(Array.isArray(cc) ? { cc: cc.filter((a): a is string => typeof a === 'string') } : {}),
    ...(typeof proven === 'boolean' ? { proven } : {}),
  };
}

/** Only the fields the API names: the stored metadata also holds Meta's media ID, which stays on the server. */
type WhatsAppState = {
  media?: 'pending' | 'failed';
  unsupported?: string;
  delivery?: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
  error?: { reason: 'window_closed' | 'not_connected' | 'unavailable' | 'meta'; code?: number };
  template?: { name: string; language: string; category: 'utility' | 'marketing' | 'authentication' | 'other' };
};
const TEMPLATE_CATEGORIES = ['utility', 'marketing', 'authentication'] as const;
const DELIVERIES = ['sending', 'sent', 'delivered', 'read', 'failed'] as const;
const SEND_ERRORS = ['window_closed', 'not_connected', 'unavailable', 'meta'] as const;

function whatsappState(json: string | null): { whatsapp?: WhatsAppState } {
  if (!json) return {};
  const state = JSON.parse(json) as { media?: { status?: string } | null; unsupported?: string; delivery?: string; error?: { reason?: string; code?: unknown } | null; template?: { name?: unknown; language?: unknown; category?: unknown } | null };
  const status = state.media?.status;
  const whatsapp: WhatsAppState = {};
  if (status === 'pending' || status === 'failed') whatsapp.media = status;
  if (typeof state.unsupported === 'string') whatsapp.unsupported = state.unsupported;
  const delivery = DELIVERIES.find((d) => d === state.delivery);
  if (delivery) whatsapp.delivery = delivery;
  // A template's name and language, not the values it was filled with: those are in the content.
  if (typeof state.template?.name === 'string' && typeof state.template.language === 'string') {
    whatsapp.template = { name: state.template.name, language: state.template.language, category: TEMPLATE_CATEGORIES.find((c) => c === state.template?.category) ?? 'other' };
  }
  const reason = SEND_ERRORS.find((r) => r === state.error?.reason);
  if (delivery === 'failed') {
    whatsapp.error = { reason: reason ?? 'unavailable' };
    if (typeof state.error?.code === 'number' && Number.isInteger(state.error.code)) whatsapp.error.code = state.error.code;
  }
  return Object.keys(whatsapp).length > 0 ? { whatsapp } : {};
}

/** Only the fields the API names: the stored metadata also holds the file's link at Meta, which stays on the server. */
type MessengerState = Omit<WhatsAppState, 'error'> & { error?: WhatsAppState['error']; echo?: true };

function messengerState(json: string | null): { messenger?: MessengerState } {
  if (!json) return {};
  const state = JSON.parse(json) as { media?: { status?: string } | null; unsupported?: unknown; delivery?: string; error?: { reason?: string; code?: unknown } | null; echo?: unknown };
  const messenger: MessengerState = {};
  const status = state.media?.status;
  if (status === 'pending' || status === 'failed') messenger.media = status;
  if (typeof state.unsupported === 'string') messenger.unsupported = state.unsupported;
  if (state.echo === true) messenger.echo = true;
  const delivery = DELIVERIES.find((d) => d === state.delivery);
  if (delivery) messenger.delivery = delivery;
  if (delivery === 'failed') {
    messenger.error = { reason: SEND_ERRORS.find((r) => r === state.error?.reason) ?? 'unavailable' };
    if (typeof state.error?.code === 'number' && Number.isInteger(state.error.code)) messenger.error.code = state.error.code;
  }
  return Object.keys(messenger).length > 0 ? { messenger } : {};
}

/** Only the fields the API names: the stored metadata also holds Telegram's file ID, which stays on the server. */
type TelegramState = {
  media?: 'pending' | 'failed';
  unsupported?: string;
  edited?: true;
  reaction?: true;
  started?: true;
  start?: string;
  event?: 'blocked' | 'unblocked';
  delivery?: 'sending' | 'sent' | 'failed';
  error?: { reason: 'blocked' | 'not_connected' | 'unavailable' | 'telegram'; code?: number; description?: string };
};
const TELEGRAM_SEND_ERRORS = ['blocked', 'not_connected', 'unavailable', 'telegram'] as const;

function telegramState(json: string | null): { telegram?: TelegramState } {
  if (!json) return {};
  const state = JSON.parse(json) as { media?: { status?: string } | null; unsupported?: unknown; edited?: unknown; reaction?: unknown; started?: unknown; start?: unknown; event?: unknown; delivery?: unknown; error?: unknown };
  const telegram: TelegramState = {};
  const status = state.media?.status;
  if (status === 'pending' || status === 'failed') telegram.media = status;
  if (typeof state.unsupported === 'string') telegram.unsupported = state.unsupported;
  if (state.edited === true) telegram.edited = true;
  if (state.reaction === true) telegram.reaction = true;
  if (state.started === true) telegram.started = true;
  if (typeof state.start === 'string') telegram.start = state.start;
  if (state.event === 'blocked' || state.event === 'unblocked') telegram.event = state.event;
  // A reply's delivery (ADR-0036 step 2). Telegram sends no receipts, so it goes no further than sent.
  if (state.delivery === 'sending' || state.delivery === 'sent' || state.delivery === 'failed') telegram.delivery = state.delivery;
  if (state.delivery === 'failed') {
    const error = state.error as { reason?: unknown; code?: unknown; description?: unknown } | null | undefined;
    telegram.error = { reason: TELEGRAM_SEND_ERRORS.find((r) => r === error?.reason) ?? 'unavailable' };
    if (typeof error?.code === 'number' && Number.isInteger(error.code)) telegram.error.code = error.code;
    if (typeof error?.description === 'string' && error.description.length > 0) telegram.error.description = error.description;
  }
  return Object.keys(telegram).length > 0 ? { telegram } : {};
}

const SYNC = 'sync';
/** Commits can land slightly out of time order, so catching up always looks a little further back. */
const SYNC_OVERLAP_MS = 5000;

interface InboxCursor {
  v: 1;
  /** The filters it was issued for. A cursor is refused under any others. */
  f: string;
  at: number;
  id: string;
}

const encodeCursor = (cursor: InboxCursor) => btoa(JSON.stringify(cursor)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function decodeCursor(value: string, filters: string): InboxCursor {
  let cursor: Partial<InboxCursor> | null;
  try {
    cursor = JSON.parse(atob(value.replace(/-/g, '+').replace(/_/g, '/'))) as Partial<InboxCursor> | null;
  } catch {
    throw invalidCursor();
  }
  if (cursor?.v !== 1 || cursor.f !== filters || typeof cursor.at !== 'number' || typeof cursor.id !== 'string') throw invalidCursor();
  return cursor as InboxCursor;
}

export async function listConversations(
  db: Database,
  ctx: WorkspaceContext,
  input: {
    status: ConversationStatus;
    assignee?: string | undefined;
    team?: string | undefined;
    website?: string | undefined;
    q?: string | undefined;
    spam?: boolean | undefined;
    cursor?: string | undefined;
    updatedAfter?: string | undefined;
    /** Response-time targets (ADR-0041): the soonest due first, or only those overdue. */
    sort?: 'recent' | 'due' | undefined;
    overdue?: boolean | undefined;
    limit: number;
  },
) {
  const repo = repositories(db, ctx).conversations;
  const syncCursorAt = async () => encodeCursor({ v: 1, f: SYNC, at: (await repo.now()) - SYNC_OVERLAP_MS, id: '' });
  if (input.updatedAfter) {
    const after = decodeCursor(input.updatedAfter, SYNC);
    const rows = await repo.listChangedSince({ updatedAt: after.at, id: after.id }, input.limit + 1);
    const changed = rows.slice(0, input.limit);
    const last = changed.at(-1);
    const position = rows.length > input.limit && last ? encodeCursor({ v: 1, f: SYNC, at: last.updatedAt, id: last.id }) : null;
    return { data: changed.map(toConversation), nextCursor: position, syncCursor: position ?? (await syncCursorAt()) };
  }
  const assignee = input.assignee === undefined ? undefined : input.assignee === 'none' ? null : input.assignee === 'me' ? ctx.memberId : input.assignee;
  const q = input.q?.toLowerCase() || undefined;
  // A search is in every status, for anyone's conversations, so its cursor is for the words alone.
  const due = !q && !input.spam && (input.sort === 'due' || input.overdue === true) ? { overdue: input.overdue === true } : undefined;
  const filters = q
    ? `q|${q}`
    : input.spam
      ? 'spam'
      : `${input.status}|${assignee === undefined ? '*' : (assignee ?? 'none')}${input.team === undefined ? '' : `|team:${input.team}`}${input.website === undefined ? '' : `|website:${input.website}`}${due ? (due.overdue ? '|overdue' : '|due') : ''}`;
  const cursor = input.cursor ? decodeCursor(input.cursor, filters) : undefined;
  const rows = await repo.list({
    status: input.status,
    assignee,
    team: input.team,
    website: input.website,
    q,
    spam: input.spam === true && !q,
    before: cursor ? { lastMessageAt: cursor.at, id: cursor.id } : undefined,
    due,
    limit: input.limit + 1,
  });
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  const at = due ? last?.targetDueAt : last?.lastMessageAt;
  return {
    data: page.map(toConversation),
    nextCursor: rows.length > input.limit && last && at != null ? encodeCursor({ v: 1, f: filters, at, id: last.id }) : null,
    syncCursor: await syncCursorAt(),
  };
}

export async function getConversation(db: Database, ctx: WorkspaceContext, conversationId: string) {
  const row = await repositories(db, ctx).conversations.get(conversationId);
  if (!row) throw notFound();
  return toConversation(row);
}

/**
 * The assignment rule reads the current assignee. The update only applies at the version the client names, and
 * the rule is only applied when that is also the version read, so the row cannot have changed in between.
 */
export async function updateConversation(
  db: Database,
  ctx: WorkspaceContext,
  conversationId: string,
  input: ConversationChange & { expectedVersion: number },
  onPlaceFreed?: (memberId: string) => void,
) {
  requireCapability(ctx, 'conversation.reply');
  const conversations = repositories(db, ctx).conversations;
  const current = await conversations.get(conversationId);
  if (!current) throw notFound();
  const conflict = (currentVersion: number) => new AppError(409, 'version_conflict', 'Someone else changed this conversation', { currentVersion });
  if (current.version !== input.expectedVersion) throw conflict(current.version);

  const { expectedVersion, ...change } = input;
  if (change.assignedMemberId !== undefined) {
    const allowed = canAssignConversation(ctx.role, { actorMemberId: ctx.memberId, currentAssigneeId: current.assignedMemberId, newAssigneeId: change.assignedMemberId });
    if (!allowed) throw new AppError(403, 'forbidden', 'Your role does not allow this');
  }
  if (change.teamId !== undefined && !canChangeConversationTeam(ctx.role, { actorMemberId: ctx.memberId, currentAssigneeId: current.assignedMemberId })) {
    throw new AppError(403, 'forbidden', 'Your role does not allow this');
  }
  if (change.visitorLanguage !== undefined) {
    requireCapability(ctx, 'conversation.language');
    change.visitorLanguage = canonicalLanguage(change.visitorLanguage) ?? undefined;
    if (change.visitorLanguage === undefined) throw new AppError(400, 'validation_failed', 'That is not a language tag');
  }

  if (change.spam !== undefined && current.channel !== 'email') throw new AppError(400, 'not_email', 'Only an email conversation can be marked as spam');

  const result = await conversations.update(conversationId, change, expectedVersion);
  if (result.outcome === 'not_found') throw notFound();
  if (result.outcome === 'conflict') throw conflict(result.currentVersion);
  if (result.outcome === 'invalid_team') throw new AppError(400, 'invalid_team', 'That team is not in this workspace');
  if (result.outcome === 'invalid_assignee') throw new AppError(400, 'invalid_assignee', 'That person is not an active member of this workspace');
  const updated = await conversations.get(conversationId);
  if (!updated) throw notFound();
  if (onPlaceFreed && freesAPlace(current, updated)) onPlaceFreed(current.assignedMemberId as string);
  return toConversation(updated);
}

const COUNTED = new Set(['open', 'pending']);

/**
 * Whether the change took a conversation off its member's count for automatic assignment (ADR-0031): resolved, or
 * given to someone else. The count is of open and pending conversations, as in packages/database. One given to
 * nobody is not counted: it would itself be the oldest waiting, and go straight back to the member who put it down.
 */
export function freesAPlace(before: { assignedMemberId: string | null; status: string }, after: { assignedMemberId: string | null; status: string }): boolean {
  if (before.assignedMemberId === null || !COUNTED.has(before.status)) return false;
  if (!COUNTED.has(after.status)) return true;
  return after.assignedMemberId !== null && after.assignedMemberId !== before.assignedMemberId;
}

/**
 * The error for a message that was asked for by ID and is not in D1. In a conversation with messages in file storage
 * (ADR-0049) it may be one of those, which can be read but no longer acted on.
 */
export async function messageNotFound(db: Database, ctx: WorkspaceContext, conversationId: string): Promise<AppError> {
  if (await repositories(db, ctx).messages.someInStorage(conversationId)) return new AppError(409, 'message_in_storage', 'This message is in storage. It can be read, but no longer translated or sent again');
  return notFound();
}

/** `files` is where messages in file storage are read from (ADR-0049): a page that reaches into them includes them. */
export async function listMessages(db: Database, ctx: WorkspaceContext, conversationId: string, input: { afterSeq?: number | undefined; beforeSeq?: number | undefined; limit: number }, files: StoredMessageFiles) {
  if (input.afterSeq !== undefined && input.beforeSeq !== undefined) throw new AppError(400, 'validation_failed', 'Use afterSeq or beforeSeq, not both');
  const repos = repositories(db, ctx);
  if (!(await repos.conversations.get(conversationId))) throw notFound();
  return { data: (await repos.messages.list(conversationId, input, files)).map(toMessage) };
}

/**
 * `translate` asks for a reply in the visitor's language when the workspace translates (ADR-0024): the request
 * translates before it commits, so the visitor gets one message, already translated. Notes are never translated.
 */
export async function sendMessage(
  db: Database,
  ctx: WorkspaceContext,
  conversationId: string,
  input: { clientMessageId: string; type: 'text' | 'internal_note'; content: string; attachmentIds?: string[] | undefined; translate?: boolean | undefined; mentions?: { memberIds: string[]; teamIds: string[] } | undefined },
  translation?: { deps: TranslationDeps; userId: string },
) {
  requireCapability(ctx, input.type === 'internal_note' ? 'conversation.note' : 'conversation.reply');
  const repos = repositories(db, ctx);
  let reply: { content: string; original?: { language: string; content: string } } = { content: input.content };
  if (input.type === 'text') {
    // A retry after a lost response is answered from what was stored, and not translated, or paid for, again.
    if (input.translate && translation) {
      const sent = await repos.messages.byClientId(conversationId, input.clientMessageId);
      if (sent) return { created: false, message: toMessage(sent) };
    }
    const conversation = await repos.conversations.get(conversationId);
    if (!conversation) throw notFound();
    // Meta refuses a reply after its window. The send job checks again, since time passes before it runs.
    if (conversation.channel === 'whatsapp' && !whatsappWindowOpen(conversation.whatsappLastCustomerMessageAt)) throw whatsappWindowClosed();
    if (conversation.channel === 'messenger' && !messengerWindowOpen(conversation.messengerLastCustomerMessageAt)) throw messengerWindowClosed();
    if (conversation.channel === 'instagram' && !messengerWindowOpen(conversation.messengerLastCustomerMessageAt)) throw instagramWindowClosed();
    // Telegram has no window (ADR-0036), but a customer who blocked the bot gets nothing. The send job checks again.
    if (conversation.channel === 'telegram' && conversation.telegramBlocked === 1) throw new AppError(409, 'telegram_blocked', 'The customer has blocked the bot, so no reply can reach them until they start it again. Add an internal note instead');
    // An email reply carries its files, and the customer has no other way to get them (ADR-0030).
    if (conversation.channel === 'email' && input.attachmentIds?.length && (await repos.attachments.totalSize([...new Set(input.attachmentIds)])) > EMAIL_FILES_MAX_BYTES) {
      throw new AppError(413, 'email_files_too_large', 'Files on an email reply can be at most 10 MB together');
    }
    if (input.translate && translation) {
      reply = (await translateReply(translation.deps, ctx, { userId: translation.userId, visitorLanguage: conversation.visitorLanguage, content: input.content })) ?? reply;
    }
  }
  const { memberIds = [], teamIds = [] } = input.mentions ?? {};
  if (input.type !== 'internal_note' && input.mentions) throw new AppError(400, 'validation_failed', 'Only an internal note can mention someone');
  const mentions = memberIds.length + teamIds.length > 0 ? await repos.messages.mentioned({ memberIds, teamIds }) : null;
  const result = await repos.messages.send({ conversationId, clientMessageId: input.clientMessageId, sender: { type: 'member', id: ctx.memberId }, type: input.type, content: reply.content, original: reply.original, ...(mentions && mentions.memberIds.length + mentions.teamIds.length > 0 ? { metadata: { mentions } } : {}), ...(input.attachmentIds?.length ? { attachmentIds: [...new Set(input.attachmentIds)] } : {}) });
  if (result.outcome === 'not_found') throw notFound();
  if (result.outcome === 'invalid_attachments') throw invalidAttachments();
  return { created: result.outcome === 'created', message: toMessage(result.message) };
}

const VISITOR_SOCKET_MS = 60 * 60 * 1000;

/**
 * The first half of a connection. The member was just authorised, so the ticket proves it. With an API key, the socket
 * is authorised for a shorter time, so that it ends soon after the key is revoked. Signed in, the ticket names the
 * session, so that signing out closes the socket.
 */
export async function createAgentTicket(
  deps: Pick<AuthDeps, 'signingKey' | 'installationId'>,
  ctx: WorkspaceContext,
  origin: string | undefined,
  via: { apiKey: true } | { sessionId: string },
) {
  const viaApiKey = 'apiKey' in via;
  const until = Date.now() + (viaApiKey ? API_KEY_SOCKET_MS : AGENT_SOCKET_MS);
  return issueTicket(deps, { kind: 'agent', sub: ctx.memberId, wid: ctx.workspaceId, role: ctx.role, until, ...(viaApiKey ? { key: true } : { sid: via.sessionId }), ...(origin ? { org: origin } : {}), iss: deps.installationId });
}

export async function issueTicket(deps: Pick<AuthDeps, 'signingKey'>, claims: Omit<TicketClaims, 'aud' | 'iat' | 'exp'>) {
  const now = Math.floor(Date.now() / 1000);
  return { ticket: await signTicket(deps.signingKey, claims, now), expiresAt: toIso((now + TICKET_TTL_SECONDS) * 1000) };
}

export const visitorSocketUntil = () => Date.now() + VISITOR_SOCKET_MS;

/** The second half. A wrong page is refused here, because browsers send Origin on a WebSocket and any site can try. */
export async function verifyConnection(deps: Pick<AuthDeps, 'db' | 'verificationKeys' | 'installationId' | 'signIn'>, ticket: string, origin: string | undefined): Promise<TicketClaims> {
  const verified = await verifyTicket(ticket, deps.verificationKeys, deps.installationId);
  if (!verified.ok) throw new AppError(401, 'invalid_ticket', 'Ask for a new ticket');
  if (origin !== verified.claims.org) throw new AppError(403, 'bad_origin', 'This ticket was issued to another page');
  // A ticket can outlive the member's access, or their session, by its 30 seconds, so both are read again here.
  if (verified.claims.kind === 'agent') {
    const { wid, sub, sid } = verified.claims;
    const [member, session] = await Promise.all([memberIsActive(deps.db, wid, sub), sid === undefined ? true : sessionIsLive(deps.db, sid, deps.signIn)]);
    if (!member || !session) throw new AppError(403, 'forbidden', 'Access revoked');
  }
  return verified.claims;
}

export async function markConversationRead(db: Database, ctx: WorkspaceContext, conversationId: string, input: { deliveredSeq: number; readSeq: number }) {
  const position = await repositories(db, ctx).conversations.markRead(conversationId, input);
  if (!position) throw notFound();
  return position;
}

/** Only what the widget route would have accepted is passed on, whatever the column holds. */
function contactAttributes(json: string | null): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {};
  let stored: unknown = null;
  try {
    stored = JSON.parse(json ?? '{}');
  } catch {
    // Not written by this code. Nothing to show.
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return attributes;
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) attributes[key] = value;
  }
  return attributes;
}

export const toContact = (row: ContactRow) => ({
  id: row.id,
  name: row.name,
  email: row.email,
  phone: row.phone,
  attributes: contactAttributes(row.attributesJson),
  firstSeenAt: toIso(row.firstSeenAt),
  lastSeenAt: toIso(row.lastSeenAt),
  mergedIntoContactId: row.mergedIntoContactId,
});

export async function getContact(db: Database, ctx: WorkspaceContext, contactId: string, canEmail: boolean) {
  requireCapability(ctx, 'conversation.view');
  const row = await repositories(db, ctx).contacts.get(contactId);
  if (!row) throw notFound();
  return toContactDetail(row, canEmail);
}

/** What only members see, so it is not in `toContact`, which webhooks send too. `canEmail`: this installation sends email at all. */
const toContactDetail = (row: ContactDetailRow, canEmail: boolean) => ({ ...toContact(row), notes: row.notes, repliesByEmail: canEmail && row.replyEmails === 1, blockedAt: row.blockedAt === null ? null : toIso(row.blockedAt) });

const CONTACT_CONVERSATIONS = 20;
export async function listContactConversations(db: Database, ctx: WorkspaceContext, contactId: string) {
  requireCapability(ctx, 'conversation.view');
  const rows = await repositories(db, ctx).contacts.conversations(contactId, CONTACT_CONVERSATIONS);
  if (!rows) throw notFound();
  return { data: rows.map((row) => ({ id: row.id, status: row.status as ConversationStatus, channel: row.channel as ConversationChannel, title: row.subject || row.opening, createdAt: toIso(row.createdAt), lastMessageAt: toIso(row.lastMessageAt) })) };
}

/** Contacts with a conversation, the most recently active first. `q` looks in names and email addresses. */
export async function listContacts(db: Database, ctx: WorkspaceContext, input: { q?: string | undefined; cursor?: string | undefined; limit: number }) {
  requireCapability(ctx, 'conversation.view');
  const q = input.q?.toLowerCase() || undefined;
  const filters = `contacts|${q ?? ''}`;
  const cursor = input.cursor ? decodeCursor(input.cursor, filters) : undefined;
  const rows = await repositories(db, ctx).contacts.list({ q, before: cursor ? { at: cursor.at, id: cursor.id } : undefined, limit: input.limit + 1 });
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    data: page.map((row) => ({ ...toContact(row), conversationCount: row.conversationCount, lastConversationId: row.lastConversationId, lastActivityAt: toIso(row.lastActivityAt), blocked: row.blocked === 1 })),
    nextCursor: rows.length > input.limit && last ? encodeCursor({ v: 1, f: filters, at: last.lastActivityAt, id: last.lastConversationId }) : null,
  };
}

export async function updateContact(db: Database, ctx: WorkspaceContext, contactId: string, change: { name?: string | null | undefined; phone?: string | null | undefined; notes?: string | null | undefined }, canEmail: boolean) {
  requireCapability(ctx, 'conversation.reply');
  const contacts = repositories(db, ctx).contacts;
  if (!(await contacts.update(contactId, change))) throw notFound();
  return toContactDetail((await contacts.get(contactId))!, canEmail);
}

/** Any member may, and it is in the audit log (ADR-0045). Nothing is said to the person. Doing it twice changes nothing. */
export async function blockContact(db: Database, ctx: WorkspaceContext, contactId: string, blocked: boolean, canEmail: boolean) {
  requireCapability(ctx, 'conversation.reply');
  const contacts = repositories(db, ctx).contacts;
  await contacts.setBlocked(contactId, blocked);
  const row = await contacts.get(contactId);
  if (!row) throw notFound();
  if (row.mergedIntoContactId !== null) throw new AppError(409, 'contact_merged', 'This contact was merged into another. Use that contact instead');
  return toContactDetail(row, canEmail);
}

export async function listTags(db: Database, ctx: WorkspaceContext) {
  requireCapability(ctx, 'conversation.view');
  return { data: await repositories(db, ctx).tags.list() };
}

export async function createTag(db: Database, ctx: WorkspaceContext, name: string) {
  requireCapability(ctx, 'conversation.reply');
  const result = await repositories(db, ctx).tags.create(name);
  if (!result) throw new AppError(409, 'tag_limit', 'This workspace has too many tags. Delete some first');
  return result;
}

export async function deleteTag(db: Database, ctx: WorkspaceContext, tagId: string) {
  requireCapability(ctx, 'tag.delete');
  if (!(await repositories(db, ctx).tags.delete(tagId))) throw notFound();
}

export async function setConversationTags(db: Database, ctx: WorkspaceContext, conversationId: string, tagIds: string[]) {
  requireCapability(ctx, 'conversation.reply');
  const outcome = await repositories(db, ctx).conversations.setTags(conversationId, [...new Set(tagIds)]);
  if (outcome === 'not_found') throw notFound();
  if (outcome === 'unknown_tag') throw new AppError(400, 'unknown_tag', 'One of these tags does not exist in this workspace');
}

/** How the delivery log names an address without storing it. Erasure finds the log's rows by the same value. */
export async function emailRecipientHash(email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.toLowerCase()));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/**
 * 404 when the contact is not here, and 403 for a member who is not an installation admin (ADR-0016). A contact merged
 * into another (ADR-0037) is 409: its data is the other's now, so that is the one to export or erase.
 */
async function requireContactAdmin(contacts: ReturnType<typeof repositories>['contacts'], contactId: string): Promise<ContactRow> {
  const row = await contacts.get(contactId);
  if (!row) throw notFound();
  if (!(await contacts.callerIsAdmin())) throw new AppError(403, 'forbidden', 'Only an installation admin who is a member of this workspace can do this');
  if (row.mergedIntoContactId !== null) throw new AppError(409, 'contact_merged', 'This contact was merged into another. Use that contact instead');
  return row;
}

const MERGE_REFUSALS: Record<Exclude<ContactMergeRefusal, 'not_found'>, [string, string]> = {
  same: ['contact_merge_same', 'A contact cannot be merged with itself'],
  already_merged: ['contact_merged', 'One of these contacts was already merged into another'],
  email_conflict: ['contact_merge_email_conflict', 'These contacts have different email addresses'],
  channel_conflict: ['contact_merge_channel_conflict', 'Both contacts write from the same channel, so replies could go to the wrong one'],
  changed: ['conflict', 'One of these contacts changed. Try again'],
};

/**
 * Merges `duplicateId` into `contactId`, which is kept (ADR-0037). Its conversations, browsers and channel
 * identities move to the kept contact, which fills its empty fields from it. Cannot be undone.
 */
export async function mergeContact(db: Database, ctx: WorkspaceContext, contactId: string, duplicateId: string): Promise<{ contact: ReturnType<typeof toContact>; movedConversations: number }> {
  requireCapability(ctx, 'contact.merge');
  const result = await mergeContacts(db, ctx, contactId, duplicateId);
  if (result.outcome === 'not_found') throw notFound();
  if (result.outcome !== 'merged') {
    const [code, message] = MERGE_REFUSALS[result.outcome];
    throw new AppError(409, code, message);
  }
  const row = await repositories(db, ctx).contacts.get(contactId);
  if (!row) throw notFound();
  return { contact: toContact(row), movedConversations: result.conversations };
}

/**
 * Possible duplicates (ADR-0037 step 2), for supervisors. The contact a merge keeps is the one with more conversations,
 * then the one seen first, so that the older history keeps its contact.
 */
export async function listContactDuplicates(db: Database, ctx: WorkspaceContext) {
  requireCapability(ctx, 'contact.merge');
  const rows = await possibleDuplicates(db, ctx, 50);
  const side = (s: PossibleDuplicateSide) => ({ ...s, firstSeenAt: toIso(s.firstSeenAt), lastSeenAt: toIso(s.lastSeenAt) });
  return {
    data: rows.map((row) => {
      const aKept = row.a.conversationCount > row.b.conversationCount || (row.a.conversationCount === row.b.conversationCount && row.a.firstSeenAt <= row.b.firstSeenAt);
      const [kept, other] = aKept ? [row.a, row.b] : [row.b, row.a];
      return { kept: side(kept), other: side(other), reason: row.reason, refusal: row.refusal === null ? null : MERGE_REFUSALS[row.refusal][0] as 'contact_merge_email_conflict' | 'contact_merge_channel_conflict' };
    }),
  };
}

/** Two contacts are not one person (ADR-0037 step 2): the pair leaves the possible duplicates list. */
export async function markContactsNotDuplicate(db: Database, ctx: WorkspaceContext, contactId: string, otherId: string): Promise<void> {
  requireCapability(ctx, 'contact.merge');
  if (contactId === otherId) {
    // Another workspace's contact is 404 first, as everywhere.
    if (!(await repositories(db, ctx).contacts.get(contactId))) throw notFound();
    throw new AppError(409, 'contact_merge_same', 'A contact is always the same person as itself');
  }
  if (!(await markNotDuplicates(db, ctx, contactId, otherId))) throw notFound();
}

export async function exportContact(db: Database, ctx: WorkspaceContext, contactId: string, includeNotes: boolean, storedFiles: StoredMessageFiles) {
  const contacts = repositories(db, ctx).contacts;
  await requireContactAdmin(contacts, contactId);
  const rows = await contacts.exportData(contactId, includeNotes, storedFiles);
  if (!rows) throw notFound();
  const files = groupBy(rows.files, (file) => file.messageId);
  const messages = groupBy(rows.messages, (message) => message.conversationId);
  return {
    exportedAt: new Date().toISOString(),
    includesInternalNotes: includeNotes,
    contact: {
      ...toContact(rows.contact),
      ...(includeNotes ? { notes: rows.contact.notes, blockedAt: rows.contact.blockedAt === null ? null : toIso(rows.contact.blockedAt) } : {}),
      followUpConsentAt: rows.contact.followUpConsentAt === null ? null : toIso(rows.contact.followUpConsentAt),
      followUpConsentSource: rows.contact.followUpConsentSource,
      createdAt: toIso(rows.contact.createdAt),
    },
    tags: rows.tags,
    browsers: rows.browsers.map((b) => ({ id: b.id, websiteId: b.websiteId, firstSeenAt: toIso(b.firstSeenAt), lastSeenAt: toIso(b.lastSeenAt) })),
    // How WhatsApp knows them (ADR-0026): per connected number, Meta's business-scoped user ID and their phone number.
    whatsapp: rows.whatsapp.map((i) => ({ phoneNumberId: i.phoneNumberId, userId: i.userId, phone: i.waId === null ? null : `+${i.waId}`, firstSeenAt: toIso(i.createdAt) })),
    // How Messenger knows them (ADR-0027): per connected Page, Meta's page-scoped ID.
    messenger: rows.messenger.filter((i) => i.channel !== 'instagram').map((i) => ({ pageId: i.pageId, psid: i.psid, firstSeenAt: toIso(i.createdAt) })),
    // How Instagram knows them (ADR-0028): per connected account, Meta's Instagram-scoped ID.
    instagram: rows.messenger.filter((i) => i.channel === 'instagram').map((i) => ({ accountId: i.pageId, igsid: i.psid, firstSeenAt: toIso(i.createdAt) })),
    // How Telegram knows them (ADR-0036): per bot, their user ID and @username.
    telegram: rows.telegram.map((i) => ({ botId: i.botId, userId: i.userId, username: i.username, firstSeenAt: toIso(i.createdAt) })),
    conversations: rows.conversations.map((c) => ({
      id: c.id,
      websiteId: c.websiteId,
      channel: c.channel,
      status: c.status,
      subject: c.subject,
      createdAt: toIso(c.createdAt),
      visitorPage: c.visitorPageUrl === null || c.visitorPageAt === null ? null : { url: c.visitorPageUrl, at: toIso(c.visitorPageAt) },
      rating: toRating(c),
      messages: (messages.get(c.id) ?? []).map((m) => ({
        id: m.id,
        from: m.senderType,
        type: m.type,
        internal: m.visibility === 'internal',
        content: m.content,
        createdAt: toIso(m.createdAt),
        attachments: (files.get(m.id) ?? []).map(({ filename, contentType, size }) => ({ filename, contentType, size })),
        // Written by a model for the team (ADR-0024), not by anyone in the conversation.
        machineTranslations: JSON.parse(m.translationsJson) as { language: string; content: string }[],
        // A member's reply sent translated: `content` is what the visitor received, and this is what the member wrote.
        ...(m.originalLanguage && m.originalContent !== null ? { original: { language: m.originalLanguage, content: m.originalContent } } : {}),
      })),
    })),
    emailSuppressions: rows.suppressions.map((s) => ({ email: s.email, reason: s.reason, createdAt: toIso(s.createdAt) })),
    // Contacts merged into this one (ADR-0037), as they were when merged.
    mergedFrom: rows.mergedFrom.map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      phone: m.phone,
      ...(includeNotes ? { notes: m.notes } : {}),
      attributes: contactAttributes(m.attributesJson),
      firstSeenAt: toIso(m.firstSeenAt),
      lastSeenAt: toIso(m.lastSeenAt),
      mergedAt: toIso(m.mergedAt),
    })),
  };
}

/** Everything the workspace holds about the contact, except suppressions. Files go from storage after this returns. */
export async function eraseContact(db: Database, ctx: WorkspaceContext, contactId: string): Promise<void> {
  const contacts = repositories(db, ctx).contacts;
  const row = await requireContactAdmin(contacts, contactId);
  const emailHash = row.email === null ? null : await emailRecipientHash(row.email);
  if (!(await contacts.erase(contactId, { email: row.email, emailHash }))) {
    // Gone in between, or the caller stopped being an admin.
    await requireContactAdmin(contacts, contactId);
    throw notFound();
  }
}

/**
 * The same erasure, by an installation admin who is not a member of the workspace. For a request that reaches whoever
 * runs the installation, such as one a platform passes on for a shop. It reads nothing back. Files go from storage
 * when the outbox row it writes is dispatched.
 */
export async function eraseContactAsInstallationAdmin(db: Database, ctx: AdminContext, workspaceId: string, contactId: string): Promise<void> {
  const admin = adminRepository(db, ctx);
  // A contact merged into another (ADR-0037) is erased by erasing that one, which holds their data now.
  const row = await admin.contactAddress(workspaceId, contactId);
  if (!row) throw notFound();
  const emailHash = row.email === null ? null : await emailRecipientHash(row.email);
  if (!(await admin.eraseContact(workspaceId, row.id, { email: row.email, emailHash }))) throw notFound();
}
