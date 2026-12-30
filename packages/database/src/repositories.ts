/**
 * Scoped repositories. Every query here applies ctx.workspaceId. A cross-tenant ID behaves exactly
 * like an ID that does not exist. Write patterns: docs/architecture/data-model.md.
 */
import { newId } from '@openchat/shared';
import type { Role, WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { learnedVectorRemovalSql } from './assistant-learning';
import { ATTACHMENTS_JSON, messageStatements } from './internal/message-statements';
import { effectiveRole } from './internal/roles';
import { TRANSLATIONS_JSON } from './translation-repository';
import { WHATSAPP_LAST_CUSTOMER_MESSAGE } from './whatsapp-outbound';
import { MESSENGER_LAST_CUSTOMER_MESSAGE } from './messenger-outbound';
import { TELEGRAM_BLOCKED } from './telegram-outbound';
import { decodeStoredFile, mergePage, partsOf, senderKey, storedMessageRow, storedPage, storedSenders, StoredMessagesUnavailable, type StoredMessageFiles } from './message-storage';


/** Where the customer writes from: the widget (`web`), WhatsApp (ADR-0026), Messenger (ADR-0027) or Instagram (ADR-0028). */
export type ConversationChannel = 'web' | 'whatsapp' | 'messenger' | 'instagram' | 'email' | 'telegram';
/** A conversation's channel. Messenger's and Instagram's are in `channel_kind`, since `channel`'s CHECK cannot take them (ADR-0027). */
const CHANNEL = 'COALESCE(c.channel_kind, c.channel)';

export interface WorkspaceRow {
  id: string;
  name: string;
  slug: string;
  createdAt: number;
}

export interface WebsiteRow {
  id: string;
  name: string;
  websiteKey: string;
  allowedOrigins: string[];
  settings: Record<string, unknown>;
}

export interface MemberRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  status: 'active' | 'suspended' | 'removed';
  /** Their own choice: an away member does not make the widget say the team is online. */
  away: boolean;
}
type RawMember = Omit<MemberRow, 'away'> & { away: number };
const toMember = (row: RawMember): MemberRow => ({ ...row, away: row.away === 1 });

/** Counts for one member's view of a workspace's inbox. */
export interface InboxSummaryRow {
  open: number;
  unassigned: number;
  mine: number;
  pending: number;
  unread: number;
  /** Open conversations with a response-time clock past due. Null while the workspace has no target switched on. */
  overdue: number | null;
  /** In every status, as the Spam folder shows them. */
  spam: number;
  /** Open conversations in each team that has any. */
  teams: { teamId: string; open: number }[];
  /** Open conversations of each website that has any. */
  websites: { websiteId: string; open: number }[];
}

/** What a workspace has set up, for the checklist on the Dashboard. */
export interface SetupProgressRow {
  installed: boolean;
  appearance: boolean;
  conversation: boolean;
  team: boolean;
  openingHours: boolean;
  channel: boolean;
}

export const WEBSITE_COLUMNS = `id, name, website_key AS websiteKey, allowed_origins_json AS originsJson, settings_json AS settingsJson`;
export type RawWebsite = Omit<WebsiteRow, 'allowedOrigins' | 'settings'> & { originsJson: string; settingsJson: string | null };
export const toWebsite = ({ originsJson, settingsJson, ...row }: RawWebsite): WebsiteRow => ({
  ...row,
  allowedOrigins: JSON.parse(originsJson) as string[],
  settings: settingsJson ? (JSON.parse(settingsJson) as Record<string, unknown>) : {},
});

const MEMBER_SELECT = `SELECT m.id, u.name, u.email, ${effectiveRole('m')} AS role, CASE WHEN m.removed_at IS NOT NULL THEN 'removed' ELSE m.status END AS status, m.away FROM workspace_members m JOIN users u ON u.id = m.user_id`;

export type SendableType = 'text' | 'image' | 'file' | 'system' | 'internal_note';


export interface SendMessageInput {
  conversationId: string;
  clientMessageId: string;
  sender: { type: 'visitor' | 'member' | 'system'; id: string | null };
  type: SendableType;
  content: string;
  attachmentIds?: string[];
  /** What the member wrote, when `content` is its translation for the visitor (ADR-0024). */
  original?: { language: string; content: string } | undefined;
  /** Stored on the message, such as whom an internal note mentions (ADR-0044). */
  metadata?: Record<string, unknown> | undefined;
}

export interface StoredMessage {
  id: string;
  workspaceId: string;
  /** JSON from ATTACHMENTS_JSON. */
  attachmentsJson: string;
  conversationId: string;
  seq: number;
  publicSeq: number | null;
  clientMessageId: string | null;
  senderType: string;
  senderId: string | null;
  type: SendableType;
  visibility: 'public' | 'internal';
  content: string;
  createdAt: number;
  /** The member's or contact's current name. Null if there is none, or the member has since left. */
  senderName: string | null;
  /** The author was removed from the workspace, or their account was deactivated. Agents only. */
  senderRemoved: number | null;
  /** Written by the AI assistant (ADR-0022): an answer, or handing the conversation to the team. */
  assistantKind: AssistantMessageKind | null;
  /** Why it handed over. */
  assistantReason: string | null;
  /** 1 when a handover carries the team's own words. */
  assistantCustom: number | null;
  /** JSON from TRANSLATIONS_JSON, in lists for members only (ADR-0024). */
  translationsJson?: string;
  /** A member wrote it in this language, and `originalContent` is what they wrote (ADR-0024). */
  originalLanguage: string | null;
  originalContent: string | null;
  /** A WhatsApp message's state (ADR-0026), as JSON: a file still being fetched or that could not be kept, or what OpenChat cannot show. */
  whatsappJson: string | null;
  /** What Messenger needs said (ADR-0027): a file on its way, or what cannot be shown. */
  messengerJson: string | null;
  /** What Telegram needs said (ADR-0036): a file on its way, an edit, a reaction, Start, a block, or what cannot be shown. */
  telegramJson?: string | null;
  /** Set when the visitor sent it by answering a reply email (ADR-0029): `{}`, or `{from}` when it came from another address than theirs. */
  emailJson?: string | null;
  /** The website's greeting that the visitor answered (ADR-0032), by its ID in the website's settings. */
  greetingId?: string | null;
  /** A note an automation rule wrote (ADR-0040): the rule, and its name at the time. */
  automationRuleId?: string | null;
  automationRuleName?: string | null;
  /** A chatbot flow's message (ADR-0042): its `flow` metadata, as JSON. */
  flowJson?: string | null;
  /** Whom an internal note mentions (ADR-0044), as JSON. */
  mentionsJson?: string | null;
  /** 1 when it was read from file storage (ADR-0049), in the members' list only. */
  inStorage?: number;
}

export type AssistantMessageKind = 'answer' | 'handover';
export type AssistantState = 'answering' | 'handed_over' | 'stopped';

export interface NewAttachment {
  id: string;
  conversationId: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface AttachmentRow {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export const ATTACHMENT_SELECT = `SELECT id, storage_key AS storageKey, filename, content_type AS contentType, size FROM attachments`;
/** Under the workspace, so that storage has the same boundary as the database. */
export const attachmentKey = (workspaceId: string, conversationId: string, id: string) => `w/${workspaceId}/c/${conversationId}/${id}`;

export type ConversationStatus = 'open' | 'pending' | 'resolved' | 'archived';
export type ConversationPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface TagRow {
  id: string;
  name: string;
}

export interface ContactRow {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  /** What the website's page said about the visitor: a JSON object, as the widget route validated it. */
  attributesJson: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /** The contact this one was merged into (ADR-0037), or null. */
  mergedIntoContactId: string | null;
}

/** A contact as a member opens it: with the team's notes, and whether unread replies on the website reach them by email. */
export interface ContactDetailRow extends ContactRow {
  notes: string | null;
  replyEmails: number;
  blockedAt: number | null;
}

/** One of a contact's conversations, for the list beside an open one. */
export interface ContactConversationRow {
  id: string;
  status: string;
  channel: string;
  subject: string | null;
  /** The start of the first thing they wrote. */
  opening: string | null;
  createdAt: number;
  lastMessageAt: number;
}

/** A contact as the Contacts page lists it: with the conversation that changed last, and how many there are. */
export interface ContactListRow extends ContactRow {
  conversationCount: number;
  lastConversationId: string;
  lastActivityAt: number;
  blocked: number;
}

export interface ContactExportRows {
  contact: ContactRow & { notes: string | null; blockedAt: number | null; followUpConsentAt: number | null; followUpConsentSource: string | null; createdAt: number };
  tags: string[];
  browsers: { id: string; websiteId: string; firstSeenAt: number; lastSeenAt: number }[];
  whatsapp: { phoneNumberId: string; userId: string | null; waId: string | null; createdAt: number }[];
  /** Messenger's and Instagram's (ADR-0028), told apart by `channel`. */
  messenger: { pageId: string; psid: string; channel: 'messenger' | 'instagram'; createdAt: number }[];
  telegram: { botId: string; userId: string; username: string | null; createdAt: number }[];
  conversations: { id: string; websiteId: string; channel: ConversationChannel; status: string; subject: string | null; createdAt: number; visitorPageUrl: string | null; visitorPageAt: number | null; visitorRating: 'good' | 'bad' | null; visitorRatingComment: string | null; visitorRatedAt: number | null }[];
  messages: { id: string; conversationId: string; seq: number; senderType: 'visitor' | 'member' | 'system'; type: string; visibility: 'public' | 'internal'; content: string; createdAt: number; translationsJson: string; originalLanguage: string | null; originalContent: string | null }[];
  files: { messageId: string; filename: string; contentType: string; size: number }[];
  suppressions: { email: string; reason: string; createdAt: number }[];
  /** Contacts merged into this one (ADR-0037), with their own fields as they were when merged. */
  mergedFrom: { id: string; name: string | null; email: string | null; phone: string | null; notes: string | null; attributesJson: string; firstSeenAt: number; lastSeenAt: number; mergedAt: number }[];
}

export interface ConversationRow {
  id: string;
  websiteId: string;
  contactId: string;
  contactName: string | null;
  contactEmail: string | null;
  /** A JSON array of TagRow. */
  tagsJson: string;
  assignedMemberId: string | null;
  /** Its team (ADR-0031), or null. */
  teamId: string | null;
  status: ConversationStatus;
  priority: ConversationPriority;
  subject: string | null;
  spamAt: number | null;
  version: number;
  lastMessageSeq: number;
  lastPublicSeq: number;
  lastMessageAt: number | null;
  /** The calling member's own read position. */
  lastReadSeq: number;
  createdAt: number;
  updatedAt: number;
  assistantState: AssistantState | null;
  helpArticleId: string | null;
  visitorLanguage: string | null;
  /** The page the visitor is on now, as their widget last reported it, without query or fragment. */
  visitorPageUrl: string | null;
  visitorPageAt: number | null;
  visitorRating: 'good' | 'bad' | null;
  visitorRatingComment: string | null;
  visitorRatedAt: number | null;
  /** Where the customer writes from (ADR-0026, ADR-0027). */
  channel: ConversationChannel;
  /** On WhatsApp: when the customer last wrote, which starts Meta's 24-hour window for replies. */
  whatsappLastCustomerMessageAt: number | null;
  messengerLastCustomerMessageAt: number | null;
  /** On Telegram (ADR-0036 step 2): 1 while the customer has blocked the bot, when no reply can reach them. */
  telegramBlocked?: number | null;
  /** A JSON LastMessageRow, or null when the newest message is gone, as retention leaves it. */
  lastMessageJson: string | null;
  /** In a search only: a JSON SearchMatchRow for the newest message with the words, or null when only the contact matched. */
  searchMatchJson?: string | null;
  /** How far any of the contact's browsers has read, as a public sequence number. */
  visitorReadSeq: number;
  /** Response-time targets (ADR-0041): the target that applies, its name, and the clocks as the targets job left them. */
  targetId: string | null;
  /** The soonest due time of a running clock, for Due soonest and Overdue. */
  targetDueAt?: number | null;
  targetName: string | null;
  targetReplyKind: string | null;
  targetReplyStartedAt: number | null;
  targetReplyDueAt: number | null;
  targetResolveStartedAt: number | null;
  targetResolvePausedAt: number | null;
  targetResolveDueAt: number | null;
}

/** The newest message, cut short, for a line under the contact's name in the inbox. */
export interface LastMessageRow {
  text: string;
  senderType: 'visitor' | 'member' | 'assistant' | 'system';
  senderId: string | null;
  type: 'text' | 'image' | 'file' | 'system' | 'internal_note';
}

/** As long as a preview needs to be. A phone shows one line of it. */
export const PREVIEW_CHARS = 140;

export interface ConversationChange {
  /** Null unassigns. Undefined leaves the assignee alone. */
  assignedMemberId?: string | null | undefined;
  /** Null takes it out of its team (ADR-0031). Undefined leaves it alone. */
  teamId?: string | null | undefined;
  status?: ConversationStatus | undefined;
  priority?: ConversationPriority | undefined;
  /** A correction of the visitor's language (ADR-0024). */
  visitorLanguage?: string | undefined;
  /**
   * Only for an email conversation (ADR-0030). False is Not spam, which also trusts the contact, so that their unproven
   * email goes to the inbox; true is Mark as spam, which takes that trust away.
   */
  spam?: boolean | undefined;
}

/** A member ID, or null for conversations nobody is assigned to. */
export interface ConversationFilter {
  status: ConversationStatus;
  assignee?: string | null | undefined;
  /** A team's ID, or 'mine' for the teams the calling member is in (ADR-0031). Not applied with q or spam. */
  team?: string | undefined;
  /** A website's ID. Not applied with q or spam. */
  website?: string | undefined;
  /** Part of the contact's name or email, or of a message, already in lower case. With it, status and assignee are not applied. */
  q?: string | undefined;
  /** Only spam (ADR-0030), in every status and for every assignee. Without it, spam is left out. */
  spam?: boolean | undefined;
  before?: { lastMessageAt: number; id: string } | undefined;
  /**
   * Response-time targets (ADR-0041): only conversations with a running clock, the soonest due first, and with
   * `overdue` only those past due. `before` is then the due time and ID to go on after. Not applied with q or spam.
   */
  due?: { overdue: boolean } | undefined;
  limit: number;
}

export type SendResult =
  | { outcome: 'created'; message: StoredMessage }
  | { outcome: 'replayed'; message: StoredMessage }
  | { outcome: 'not_found' }
  | { outcome: 'invalid_attachments' };

export type AssignResult =
  | { outcome: 'updated'; version: number }
  | { outcome: 'conflict'; currentVersion: number }
  | { outcome: 'invalid_assignee' }
  | { outcome: 'invalid_team' }
  | { outcome: 'not_found' };

/** Names come by primary key, so that this stays cheap on the hot path. Agents only: it includes internal notes. */
export const MESSAGE_SELECT = `SELECT m.id, m.workspace_id AS workspaceId, ${ATTACHMENTS_JSON} AS attachmentsJson, m.conversation_id AS conversationId, m.seq, m.public_seq AS publicSeq,
    m.client_message_id AS clientMessageId, m.sender_type AS senderType, m.sender_id AS senderId,
    m.message_type AS type, m.visibility, m.content, m.created_at AS createdAt, COALESCE(u.name, ct.name, asst.name) AS senderName,
    (sm.removed_at IS NOT NULL OR u.disabled_at IS NOT NULL) AS senderRemoved,
    CASE WHEN m.assistant_id IS NOT NULL THEN COALESCE(json_extract(m.metadata_json, '$.assistant'), 'answer') END AS assistantKind,
    CASE WHEN m.assistant_id IS NOT NULL THEN json_extract(m.metadata_json, '$.reason') END AS assistantReason,
    CASE WHEN m.assistant_id IS NOT NULL THEN json_extract(m.metadata_json, '$.custom') END AS assistantCustom,
    m.original_language AS originalLanguage,
    CASE WHEN m.original_language IS NOT NULL THEN (SELECT o.content FROM message_translations o
      WHERE o.workspace_id = m.workspace_id AND o.message_id = m.id AND o.language = m.original_language) END AS originalContent,
    json_extract(m.metadata_json, '$.whatsapp') AS whatsappJson,
    json_extract(m.metadata_json, '$.messenger') AS messengerJson,
    json_extract(m.metadata_json, '$.telegram') AS telegramJson,
    json_extract(m.metadata_json, '$.email') AS emailJson,
    CASE WHEN m.sender_type = 'system' THEN json_extract(m.metadata_json, '$.greeting.id') END AS greetingId,
    CASE WHEN m.message_type = 'internal_note' OR m.sender_type = 'system' THEN json_extract(m.metadata_json, '$.automation.ruleId') END AS automationRuleId,
    CASE WHEN m.message_type = 'internal_note' OR m.sender_type = 'system' THEN json_extract(m.metadata_json, '$.automation.ruleName') END AS automationRuleName,
    CASE WHEN m.sender_type = 'system' THEN json_extract(m.metadata_json, '$.flow') END AS flowJson,
    CASE WHEN m.message_type = 'internal_note' THEN json_extract(m.metadata_json, '$.mentions') END AS mentionsJson
  FROM messages m
  LEFT JOIN workspace_members sm ON m.sender_type = 'member' AND sm.workspace_id = m.workspace_id AND sm.id = m.sender_id
  LEFT JOIN users u ON u.id = sm.user_id
  LEFT JOIN visitors sv ON m.sender_type = 'visitor' AND sv.workspace_id = m.workspace_id AND sv.id = m.sender_id
  LEFT JOIN whatsapp_identities wi ON m.sender_type = 'visitor' AND wi.workspace_id = m.workspace_id AND wi.id = m.sender_id
  LEFT JOIN contacts ct ON ct.workspace_id = m.workspace_id
    AND ct.id = COALESCE(sv.contact_id, wi.contact_id, CASE WHEN m.sender_type = 'visitor' AND substr(m.sender_id, 1, 5) = 'cont_' THEN m.sender_id END)
  LEFT JOIN assistant_settings asst ON m.assistant_id IS NOT NULL AND asst.workspace_id = m.workspace_id AND asst.id = m.assistant_id`;

/** ?1 is the calling member, for their read position. */
const MAX_TAGS = 500;

/** The member is an installation admin, and active here. ADR-0016: managing does not include reading, so both are needed. */
const memberIsAdmin = (workspace: string, member: string) => `EXISTS (SELECT 1 FROM workspace_members cm JOIN users cu ON cu.id = cm.user_id
    WHERE cm.workspace_id = ${workspace} AND cm.id = ${member} AND cm.status = 'active' AND cu.is_installation_admin = 1 AND cu.disabled_at IS NULL)`;

/**
 * Erases a contact: shared by a workspace's admin and, for a request that reaches the installation itself, an
 * installation admin who need not be a member (`adminRepository.eraseContact`). `actor` is bound as `?4` in
 * `actorUserSql`, which names the user for the audit row, and in `allowedSql`, which decides in the same statement
 * whether they may. Nothing is deleted unless that audit row went in.
 */
export async function eraseContactRows(
  d1: D1Database,
  input: { workspaceId: string; contactId: string; previous: { email: string | null; emailHash: string | null }; actor: string; actorUserSql: string; allowedSql: string },
): Promise<boolean> {
  const w = input.workspaceId;
  const contactId = input.contactId;
  const audit = newId('audit');
  const done = `EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`;
  const theirs = `(SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2)`;
  const [logged] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
         SELECT ?3, ?1, 'user', ${input.actorUserSql}, 'contact.erased', 'contact', ?2, ${DB_NOW_MS}
          WHERE EXISTS (SELECT 1 FROM contacts WHERE workspace_id = ?1 AND id = ?2 AND merged_into_contact_id IS NULL) AND ${input.allowedSql}`,
      )
      .bind(w, contactId, audit, input.actor),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?4, ?1, 'contact.erased', ?2, json_object('conversationIds', (SELECT json_group_array(id) FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2)), ${DB_NOW_MS}
          WHERE ${done}`,
      )
      .bind(w, contactId, audit, newId('outbox')),
    d1
      .prepare(`DELETE FROM email_unsubscribe_links WHERE workspace_id = ?1 AND email IN (?4, (SELECT email FROM contacts WHERE workspace_id = ?1 AND id = ?2)) AND ${done}`)
      .bind(w, contactId, audit, input.previous.email),
    d1.prepare(`DELETE FROM email_deliveries WHERE workspace_id = ?1 AND recipient_hash = ?4 AND ${done}`).bind(w, contactId, audit, input.previous.emailHash),
    // A failed job's envelope can hold a notification's text, and names the conversation it was about.
    d1
      .prepare(`DELETE FROM failed_jobs WHERE workspace_id = ?1 AND EXISTS (SELECT 1 FROM ${theirs} t WHERE instr(failed_jobs.envelope_json, t.id) > 0) AND ${done}`)
      .bind(w, contactId, audit),
    // What the assistant learned from these conversations goes by cascade; its vectors, through the outbox.
    d1.prepare(learnedVectorRemovalSql('?1', theirs, '?2', done)).bind(w, contactId, audit),
    // Messages and files both cascade from a conversation, but a file also refers to its message without a cascade.
    d1.prepare(`DELETE FROM attachments WHERE workspace_id = ?1 AND conversation_id IN ${theirs} AND ${done}`).bind(w, contactId, audit),
    // Contacts merged into this one (ADR-0037) hold their own fields as they were, so they go too.
    d1.prepare(`DELETE FROM contacts WHERE workspace_id = ?1 AND merged_into_contact_id = ?2 AND ${done}`).bind(w, contactId, audit),
    d1.prepare(`DELETE FROM contacts WHERE workspace_id = ?1 AND id = ?2 AND ${done}`).bind(w, contactId, audit),
  ]);
  return logged?.meta.changes === 1;
}


/** The tags are read by primary key per row, and a page is at most 100 rows. */
export const CONVERSATION_TAGS_JSON = `(SELECT COALESCE(json_group_array(json_object('id', t.id, 'name', t.name)), '[]')
       FROM conversation_tags ct JOIN tags t ON t.workspace_id = ct.workspace_id AND t.id = ct.tag_id
      WHERE ct.workspace_id = c.workspace_id AND ct.conversation_id = c.id)`;

/** How much of a message a search shows, and how much of that comes before the words. */
const MATCH_CHARS = 140;
const MATCH_LEAD_CHARS = 40;
/** instr, unlike LIKE, gives no meaning to % or _ in what a member types. lower() changes A to Z only, so positions in it are positions in the text. */
const MESSAGE_HAS = (q: string) => `instr(lower(sm.content), ${q}) > 0`;
const SEARCH_MATCH = (q: string) => `(SELECT json_object('text', substr(sm.content, max(1, instr(lower(sm.content), ${q}) - ${MATCH_LEAD_CHARS}), ${MATCH_CHARS}), 'seq', sm.seq, 'type', sm.message_type)
       FROM messages sm WHERE sm.workspace_id = c.workspace_id AND sm.conversation_id = c.id AND ${MESSAGE_HAS(q)} ORDER BY sm.seq DESC LIMIT 1) AS searchMatchJson,`;

const conversationSelect = (extra = '') => `SELECT ${extra} c.id, c.website_id AS websiteId, c.contact_id AS contactId, k.name AS contactName, k.email AS contactEmail,
    ${CONVERSATION_TAGS_JSON} AS tagsJson, c.assigned_member_id AS assignedMemberId, c.team_id AS teamId,
    c.status, c.priority, c.subject, c.spam_at AS spamAt, c.version, c.last_message_seq AS lastMessageSeq, c.last_public_seq AS lastPublicSeq,
    c.last_message_at AS lastMessageAt, COALESCE(r.read_seq, 0) AS lastReadSeq, c.created_at AS createdAt, c.updated_at AS updatedAt,
    c.assistant_state AS assistantState, c.help_article_id AS helpArticleId, c.visitor_language AS visitorLanguage, c.visitor_page_url AS visitorPageUrl, c.visitor_page_at AS visitorPageAt,
    c.visitor_rating AS visitorRating, c.visitor_rating_comment AS visitorRatingComment, c.visitor_rated_at AS visitorRatedAt, ${CHANNEL} AS channel,
    CASE WHEN c.channel = 'whatsapp' THEN ${WHATSAPP_LAST_CUSTOMER_MESSAGE} END AS whatsappLastCustomerMessageAt,
    CASE WHEN c.channel_kind IN ('messenger', 'instagram') THEN ${MESSENGER_LAST_CUSTOMER_MESSAGE} END AS messengerLastCustomerMessageAt,
    CASE WHEN c.channel_kind = 'telegram' THEN ${TELEGRAM_BLOCKED} END AS telegramBlocked,
    c.target_id AS targetId, c.target_due_at AS targetDueAt, (SELECT rt.name FROM response_targets rt WHERE rt.workspace_id = c.workspace_id AND rt.id = c.target_id) AS targetName,
    c.target_reply_kind AS targetReplyKind, c.target_reply_started_at AS targetReplyStartedAt, c.target_reply_due_at AS targetReplyDueAt,
    c.target_resolve_started_at AS targetResolveStartedAt, c.target_resolve_paused_at AS targetResolvePausedAt, c.target_resolve_due_at AS targetResolveDueAt,
    COALESCE((SELECT json_object('text', substr(lm.content, 1, ${PREVIEW_CHARS}),
              'senderType', CASE WHEN lm.assistant_id IS NOT NULL THEN 'assistant' ELSE lm.sender_type END,
              'senderId', CASE WHEN lm.sender_type = 'member' AND lm.assistant_id IS NULL THEN lm.sender_id END, 'type', lm.message_type)
       FROM messages lm WHERE lm.workspace_id = c.workspace_id AND lm.conversation_id = c.id AND lm.seq = c.last_message_seq),
      -- When the last message is in file storage (ADR-0049), its line was kept. Read only if the conversation has stored messages.
      CASE WHEN c.stored_seq > 0 THEN (SELECT cs.last_message_json FROM conversation_storage cs WHERE cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id) END) AS lastMessageJson,
    COALESCE((SELECT MAX(vr.read_seq) FROM conversation_read_cursors vr
       WHERE vr.workspace_id = c.workspace_id AND vr.conversation_id = c.id AND vr.reader_type = 'visitor'), 0) AS visitorReadSeq
  FROM conversations c
  JOIN contacts k ON k.workspace_id = c.workspace_id AND k.id = c.contact_id
  LEFT JOIN conversation_read_cursors r ON r.workspace_id = c.workspace_id AND r.conversation_id = c.id
    AND r.reader_type = 'member' AND r.reader_id = ?1`;
const CONVERSATION_SELECT = conversationSelect();

/** A conversation as the API shows it, read without a member, for a webhook (ADR-0033). Nobody's read position is in it. */
export function conversationForWebhook(database: Database, workspaceId: string, conversationId: string): Promise<ConversationRow | null> {
  return rawHandle(database).prepare(`${CONVERSATION_SELECT} WHERE c.workspace_id = ?2 AND c.id = ?3`).bind('', workspaceId, conversationId).first<ConversationRow>();
}

export function repositories(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;

  return {
    contacts: {
      get(contactId: string): Promise<ContactDetailRow | null> {
        return d1
          .prepare(
            `SELECT k.id, k.name, k.email, k.phone, k.notes, k.blocked_at AS blockedAt, k.attributes_json AS attributesJson, k.first_seen_at AS firstSeenAt, k.last_seen_at AS lastSeenAt, k.merged_into_contact_id AS mergedIntoContactId,
                    (k.email IS NOT NULL AND (SELECT reply_email_enabled FROM workspaces WHERE id = k.workspace_id) = 1
                      AND NOT EXISTS (SELECT 1 FROM email_suppressions s WHERE s.workspace_id = k.workspace_id AND s.email = k.email)) AS replyEmails
               FROM contacts k WHERE k.workspace_id = ?1 AND k.id = ?2`,
          )
          .bind(w, contactId)
          .first<ContactDetailRow>();
      },
      /** The newest first, spam left out. Null if there is no such contact here. */
      async conversations(contactId: string, limit: number): Promise<ContactConversationRow[] | null> {
        const [contact, conversations] = await d1.batch([
          d1.prepare(`SELECT 1 FROM contacts WHERE workspace_id = ?1 AND id = ?2`).bind(w, contactId),
          d1
            .prepare(
              `SELECT c.id, c.status, COALESCE(c.channel_kind, c.channel) AS channel, c.subject, c.created_at AS createdAt, c.last_message_at AS lastMessageAt,
                      -- The first words may be in file storage (ADR-0049), and then they are older than any in D1.
                      COALESCE(CASE WHEN c.stored_seq > 0 THEN (SELECT cs.opening FROM conversation_storage cs WHERE cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id) END,
                        (SELECT substr(m.content, 1, 100) FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.sender_type = 'visitor' AND m.content <> '' ORDER BY m.seq LIMIT 1)) AS opening
                 FROM conversations c WHERE c.workspace_id = ?1 AND c.contact_id = ?2 AND c.spam_at IS NULL
                ORDER BY c.last_message_at DESC, c.id DESC LIMIT ?3`,
            )
            .bind(w, contactId, limit),
        ]);
        return contact?.results.length ? (conversations?.results as ContactConversationRow[]) : null;
      },
      /**
       * Contacts who have a conversation, the one whose conversation changed last first. It walks the conversations by
       * their last change and keeps each contact's newest, so a page costs about a page of rows however many there are.
       * A browser that never wrote is a contact too, with no conversation, and is not listed.
       */
      async list(filter: { q?: string | undefined; before?: { at: number; id: string } | undefined; limit: number }): Promise<ContactListRow[]> {
        // The + keeps SQLite from using an index on updated_at for a contact's other conversations, so that it looks
        // them up by contact. Without it, it walked every newer conversation in the workspace for each row.
        const before = filter.before ? 'AND (c.updated_at, c.id) < (?3, ?4)' : '';
        // instr, unlike LIKE, gives no meaning to % or _ in what a member types.
        const q = filter.q ? `AND (instr(lower(COALESCE(k.name, '')), ?5) > 0 OR instr(lower(COALESCE(k.email, '')), ?5) > 0 OR instr(COALESCE(k.phone, ''), ?5) > 0)` : '';
        const { results } = await d1
          .prepare(
            `SELECT k.id, k.name, k.email, k.phone, k.attributes_json AS attributesJson, k.first_seen_at AS firstSeenAt, k.last_seen_at AS lastSeenAt,
                    k.merged_into_contact_id AS mergedIntoContactId, c.id AS lastConversationId, c.updated_at AS lastActivityAt, k.blocked_at IS NOT NULL AS blocked,
                    (SELECT COUNT(*) FROM conversations n WHERE n.workspace_id = c.workspace_id AND n.contact_id = c.contact_id) AS conversationCount
               FROM conversations c
               JOIN contacts k ON k.workspace_id = c.workspace_id AND k.id = c.contact_id
              WHERE c.workspace_id = ?1 AND c.spam_at IS NULL ${before} ${q}
                AND NOT EXISTS (SELECT 1 FROM conversations o WHERE o.workspace_id = c.workspace_id AND o.contact_id = c.contact_id AND o.spam_at IS NULL
                                 AND (+o.updated_at > c.updated_at OR (+o.updated_at = c.updated_at AND o.id > c.id)))
              ORDER BY c.updated_at DESC, c.id DESC LIMIT ?2`,
          )
          .bind(w, filter.limit, ...(filter.before ? [filter.before.at, filter.before.id] : filter.q ? [null, null] : []), ...(filter.q ? [filter.q] : []))
          .all<ContactListRow>();
        return results;
      },
      /**
       * Undefined leaves a field alone, and null clears it. There is no email here: it is the visitor's to give, with
       * their consent to follow-ups, and a member cannot change it.
       */
      async update(contactId: string, change: { name?: string | null | undefined; phone?: string | null | undefined; notes?: string | null | undefined }): Promise<boolean> {
        const field = (value: string | null | undefined) => [value === undefined ? 0 : 1, value ?? null];
        const result = await d1
          .prepare(
            `UPDATE contacts
                SET name = CASE WHEN ?1 THEN ?2 ELSE name END, phone = CASE WHEN ?3 THEN ?4 ELSE phone END, notes = CASE WHEN ?7 THEN ?8 ELSE notes END, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?5 AND id = ?6`,
          )
          .bind(...field(change.name), ...field(change.phone), w, contactId, ...field(change.notes))
          .run();
        return result.meta.changes === 1;
      },
      /**
       * Blocks or unblocks (ADR-0045). The audit row goes in first, only if it changes something, and the change needs
       * it. A contact merged into another is left alone: the other is the one that writes.
       */
      async setBlocked(contactId: string, blocked: boolean): Promise<void> {
        const audit = newId('audit');
        await d1.batch([
          d1
            .prepare(
              `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
               SELECT ?1, ?2, 'user', (SELECT user_id FROM workspace_members WHERE id = ?4), ?5, 'contact', id, ${DB_NOW_MS} FROM contacts
                WHERE workspace_id = ?2 AND id = ?3 AND merged_into_contact_id IS NULL AND (blocked_at IS NULL) = ?6`,
            )
            .bind(audit, w, contactId, ctx.memberId, blocked ? 'contact.blocked' : 'contact.unblocked', blocked ? 1 : 0),
          d1
            .prepare(`UPDATE contacts SET blocked_at = CASE WHEN ?4 THEN ${DB_NOW_MS} END, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?2 AND id = ?3 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?1)`)
            .bind(audit, w, contactId, blocked ? 1 : 0),
          // A chatbot flow can say nothing more to them, so it ends here rather than waiting for the sweep.
          d1
            .prepare(
              `UPDATE flow_runs SET state = 'ended', outcome = 'blocked', due_at = NULL, ended_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS}
                WHERE workspace_id = ?2 AND state IN ('running', 'waiting') AND ?4 = 1 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?1)
                  AND conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?2 AND contact_id = ?3)`,
            )
            .bind(audit, w, contactId, blocked ? 1 : 0),
        ]);
      },
      /** Whether the caller may export or erase contacts: an installation admin who is an active member here. */
      async callerIsAdmin(): Promise<boolean> {
        return (await d1.prepare(`SELECT 1 WHERE ${memberIsAdmin('?1', '?2')}`).bind(w, ctx.memberId).first()) !== null;
      },

      /** Read in one batch, so that it is one consistent view. Internal notes only when asked for. */
      async exportData(contactId: string, includeNotes: boolean, storedFiles: StoredMessageFiles): Promise<ContactExportRows | null> {
        const notes = includeNotes ? '' : `AND m.visibility = 'public'`;
        const [contact, tags, browsers, whatsapp, messenger, conversations, messages, files, suppressions, telegram, mergedFrom, storage] = await d1.batch([
          d1
            .prepare(
              `SELECT id, name, email, phone, ${includeNotes ? 'notes, blocked_at' : 'NULL AS notes, NULL'} AS blockedAt, attributes_json AS attributesJson, follow_up_consent_at AS followUpConsentAt,
                      follow_up_consent_source AS followUpConsentSource, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, created_at AS createdAt,
                      merged_into_contact_id AS mergedIntoContactId
                 FROM contacts WHERE workspace_id = ?1 AND id = ?2`,
            )
            .bind(w, contactId),
          d1.prepare(`SELECT t.name FROM contact_tags ct JOIN tags t ON t.workspace_id = ct.workspace_id AND t.id = ct.tag_id WHERE ct.workspace_id = ?1 AND ct.contact_id = ?2 ORDER BY t.name`).bind(w, contactId),
          d1.prepare(`SELECT id, website_id AS websiteId, created_at AS firstSeenAt, last_seen_at AS lastSeenAt FROM visitors WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at`).bind(w, contactId),
          d1.prepare(`SELECT phone_number_id AS phoneNumberId, user_id AS userId, wa_id AS waId, created_at AS createdAt FROM whatsapp_identities WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at`).bind(w, contactId),
          d1.prepare(`SELECT page_id AS pageId, psid, channel, created_at AS createdAt FROM messenger_identities WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at`).bind(w, contactId),
          d1.prepare(`SELECT id, website_id AS websiteId, COALESCE(channel_kind, channel) AS channel, status, subject, created_at AS createdAt, visitor_page_url AS visitorPageUrl, visitor_page_at AS visitorPageAt, visitor_rating AS visitorRating, visitor_rating_comment AS visitorRatingComment, visitor_rated_at AS visitorRatedAt FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at`).bind(w, contactId),
          d1
            .prepare(
              `SELECT m.id, m.conversation_id AS conversationId, m.seq, m.sender_type AS senderType, m.message_type AS type, m.visibility, m.content, m.created_at AS createdAt,
                      ${TRANSLATIONS_JSON} AS translationsJson, m.original_language AS originalLanguage,
                      (SELECT o.content FROM message_translations o WHERE o.workspace_id = m.workspace_id AND o.message_id = m.id AND o.language = m.original_language) AS originalContent
                 FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
                WHERE m.workspace_id = ?1 AND c.contact_id = ?2 ${notes} ORDER BY m.conversation_id, m.seq`,
            )
            .bind(w, contactId),
          d1
            .prepare(
              `SELECT a.message_id AS messageId, a.filename, a.content_type AS contentType, a.size
                 FROM attachments a JOIN conversations c ON c.workspace_id = a.workspace_id AND c.id = a.conversation_id
                 JOIN messages m ON m.workspace_id = a.workspace_id AND m.id = a.message_id
                WHERE a.workspace_id = ?1 AND c.contact_id = ?2 ${notes} ORDER BY a.created_at`,
            )
            .bind(w, contactId),
          d1
            .prepare(
              `SELECT s.email, s.reason, s.created_at AS createdAt FROM email_suppressions s
                WHERE s.workspace_id = ?1 AND s.email = (SELECT email FROM contacts WHERE workspace_id = ?1 AND id = ?2)`,
            )
            .bind(w, contactId),
          d1.prepare(`SELECT bot_id AS botId, user_id AS userId, username, created_at AS createdAt FROM telegram_identities WHERE workspace_id = ?1 AND contact_id = ?2 ORDER BY created_at`).bind(w, contactId),
          d1
            .prepare(
              `SELECT id, name, email, phone, ${includeNotes ? 'notes' : 'NULL AS notes'}, attributes_json AS attributesJson, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, updated_at AS mergedAt
                 FROM contacts WHERE workspace_id = ?1 AND merged_into_contact_id = ?2 ORDER BY updated_at`,
            )
            .bind(w, contactId),
          // Their conversations with messages in file storage (ADR-0049).
          d1
            .prepare(
              `SELECT s.conversation_id AS conversationId, s.parts_json AS partsJson FROM conversation_storage s
                 JOIN conversations c ON c.workspace_id = s.workspace_id AND c.id = s.conversation_id
                WHERE s.workspace_id = ?1 AND c.contact_id = ?2`,
            )
            .bind(w, contactId),
        ]);
        const row = contact?.results[0] as ContactExportRows['contact'] | undefined;
        if (!row) return null;
        const all = messages?.results as ContactExportRows['messages'];
        const inStorage = storage?.results as { conversationId: string; partsJson: string }[];
        for (const { conversationId, partsJson } of inStorage) {
          for (const part of partsOf(partsJson)) {
            const bytes = await storedFiles.read(part.key);
            if (!bytes) throw new StoredMessagesUnavailable(part.key, 'missing');
            for (const m of await decodeStoredFile(bytes, { key: part.key, workspaceId: w, conversationId })) {
              if (!includeNotes && m.visibility !== 'public') continue;
              const shown = storedMessageRow(m, { workspaceId: w, conversationId }, undefined);
              all.push({ id: m.id, conversationId, seq: m.seq, senderType: m.senderType, type: m.type, visibility: m.visibility, content: m.content, createdAt: m.createdAt, translationsJson: shown.translationsJson, originalLanguage: m.originalLanguage, originalContent: shown.originalContent });
            }
          }
        }
        if (inStorage.length > 0) all.sort((a, b) => (a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : a.seq - b.seq));
        return {
          contact: row,
          tags: (tags?.results as { name: string }[]).map((t) => t.name),
          browsers: browsers?.results as ContactExportRows['browsers'],
          whatsapp: whatsapp?.results as ContactExportRows['whatsapp'],
          messenger: messenger?.results as ContactExportRows['messenger'],
          telegram: telegram?.results as ContactExportRows['telegram'],
          conversations: conversations?.results as ContactExportRows['conversations'],
          messages: all,
          files: files?.results as ContactExportRows['files'],
          suppressions: suppressions?.results as ContactExportRows['suppressions'],
          mergedFrom: mergedFrom?.results as ContactExportRows['mergedFrom'],
        };
      },

      /**
       * Pattern 2: the audit row goes in first, only if the contact is here and the caller is an admin who is a member,
       * and every deletion after it depends on that row. Deleting the contact cascades to its browsers, conversations,
       * messages, read positions, events, tags, and automation runs. The outbox row tells dispatch to delete the
       * conversations' files from storage, which it retries until done. `email` and `emailHash` are the address as read
       * before, in case it changes in between; the address in the row at commit is removed as well.
       */
      async erase(contactId: string, previous: { email: string | null; emailHash: string | null }): Promise<boolean> {
        return eraseContactRows(d1, { workspaceId: w, contactId, previous, actor: ctx.memberId, actorUserSql: `(SELECT user_id FROM workspace_members WHERE id = ?4)`, allowedSql: memberIsAdmin('?1', '?4') });
      },
    },

    tags: {
      async list(): Promise<TagRow[]> {
        const { results } = await d1.prepare(`SELECT id, name FROM tags WHERE workspace_id = ?1 ORDER BY name LIMIT ${MAX_TAGS}`).bind(w).all<TagRow>();
        return results;
      },
      /** Null means that the workspace is at its limit, decided in SQL so that a race cannot exceed it. */
      async create(name: string): Promise<{ created: boolean; tag: TagRow } | null> {
        const insert = await d1
          .prepare(
            `INSERT INTO tags (id, workspace_id, name, created_at)
             SELECT ?1, ?2, ?3, ${DB_NOW_MS} WHERE (SELECT COUNT(*) FROM tags WHERE workspace_id = ?2) < ${MAX_TAGS}
             ON CONFLICT (workspace_id, name) DO NOTHING`,
          )
          .bind(newId('tag'), w, name)
          .run();
        const tag = await d1.prepare(`SELECT id, name FROM tags WHERE workspace_id = ?1 AND name = ?2`).bind(w, name).first<TagRow>();
        return tag ? { created: insert.meta.changes === 1, tag } : null;
      },
      async delete(tagId: string): Promise<boolean> {
        // D1 counts cascaded rows here too, so this cannot compare with 1.
        return (await d1.prepare(`DELETE FROM tags WHERE workspace_id = ?1 AND id = ?2`).bind(w, tagId).run()).meta.changes > 0;
      },
    },

    workspace: {
      get(): Promise<WorkspaceRow | null> {
        return d1.prepare(`SELECT id, name, slug, created_at AS createdAt FROM workspaces WHERE id = ?1`).bind(w).first<WorkspaceRow>();
      },
    },

    members: {
      async list(input: { cursor?: string | undefined; limit: number }): Promise<{ data: MemberRow[]; nextCursor: string | null }> {
        const { results } = await d1
          .prepare(`${MEMBER_SELECT} WHERE m.workspace_id = ?1 AND m.id > ?2 ORDER BY m.id LIMIT ?3`)
          .bind(w, input.cursor ?? '', input.limit + 1)
          .all<RawMember>();
        const data = results.slice(0, input.limit).map(toMember);
        return { data, nextCursor: results.length > input.limit ? (data.at(-1)?.id ?? null) : null };
      },
      async get(memberId: string): Promise<MemberRow | null> {
        const row = await d1.prepare(`${MEMBER_SELECT} WHERE m.workspace_id = ?1 AND m.id = ?2`).bind(w, memberId).first<RawMember>();
        return row && toMember(row);
      },
      /** Only ever the caller's own row: the ID comes from the context, not from the request. */
      async setAway(away: boolean): Promise<MemberRow | null> {
        await d1.prepare(`UPDATE workspace_members SET away = ?3, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND away <> ?3`).bind(w, ctx.memberId, away ? 1 : 0).run();
        return this.get(ctx.memberId);
      },
    },

    websites: {
      async setupProgress(): Promise<SetupProgressRow> {
        const connected = ['whatsapp_connections', 'messenger_connections', 'telegram_connections', 'website_email_channels'].map((table) => `EXISTS (SELECT 1 FROM ${table} WHERE workspace_id = ?1 AND enabled = 1)`).join(' OR ');
        const row = await d1
          .prepare(
            `SELECT EXISTS (SELECT 1 FROM websites WHERE workspace_id = ?1 AND widget_seen_at IS NOT NULL) AS installed,
                    EXISTS (SELECT 1 FROM websites WHERE workspace_id = ?1 AND COALESCE(json_extract(settings_json, '$.primaryColor'), json_extract(settings_json, '$.welcomeMessage')) IS NOT NULL) AS appearance,
                    EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?1) AS conversation,
                    (SELECT COUNT(*) FROM workspace_members WHERE workspace_id = ?1 AND status = 'active') > 1 AS team,
                    EXISTS (SELECT 1 FROM websites WHERE workspace_id = ?1 AND json_extract(settings_json, '$.openingHours') IS NOT NULL) AS openingHours,
                    (${connected}) AS channel`,
          )
          .bind(w)
          .first<Record<keyof SetupProgressRow, number>>();
        return Object.fromEntries(Object.entries(row!).map(([name, value]) => [name, value === 1])) as unknown as SetupProgressRow;
      },

      async list(): Promise<WebsiteRow[]> {
        const { results } = await d1.prepare(`SELECT ${WEBSITE_COLUMNS} FROM websites WHERE workspace_id = ?1 ORDER BY id`).bind(w).all<RawWebsite>();
        return results.map(toWebsite);
      },
    },

    conversations: {
      /** Contact names for the Visitors page (ADR-0032 part 2). Bounded by its list of 500. */
      async contactNames(conversationIds: string[]): Promise<Map<string, string | null>> {
        const names = new Map<string, string | null>();
        for (let i = 0; i < conversationIds.length; i += 90) {
          const ids = conversationIds.slice(i, i + 90);
          const { results } = await d1
            .prepare(`SELECT c.id, k.name FROM conversations c JOIN contacts k ON k.workspace_id = c.workspace_id AND k.id = c.contact_id WHERE c.workspace_id = ?1 AND c.id IN (${ids.map((_, n) => `?${n + 2}`).join(', ')})`)
            .bind(w, ...ids)
            .all<{ id: string; name: string | null }>();
          for (const row of results) names.set(row.id, row.name);
        }
        return names;
      },

      get(conversationId: string): Promise<ConversationRow | null> {
        return d1.prepare(`${CONVERSATION_SELECT} WHERE c.workspace_id = ?2 AND c.id = ?3`).bind(ctx.memberId, w, conversationId).first<ConversationRow>();
      },

      /**
       * An inbox view, newest first, using the inbox and assignee indexes. Every conversation starts with a
       * message in the same batch, so last_message_at is set and the row comparison is safe.
       */
      /**
       * One pass over the open and pending rows of conversations_inbox_idx, a row for each website and
       * team, or no team, added up here. Unread counts open conversations with a message past this member's read position.
       */
      async summary(): Promise<InboxSummaryRow> {
        const counts = d1
          .prepare(
            `SELECT c.team_id AS teamId, c.website_id AS websiteId,
                    COALESCE(SUM(c.status = 'open'), 0) AS open,
                    COALESCE(SUM(c.status = 'open' AND c.assigned_member_id IS NULL), 0) AS unassigned,
                    COALESCE(SUM(c.status = 'open' AND c.assigned_member_id = ?1), 0) AS mine,
                    COALESCE(SUM(c.status = 'pending'), 0) AS pending,
                    COALESCE(SUM(c.status = 'open' AND c.last_message_seq > COALESCE(r.read_seq, 0)), 0) AS unread,
                    COALESCE(SUM(c.status = 'open' AND c.target_due_at <= ${DB_NOW_MS}), 0) AS overdue
               FROM conversations c
               LEFT JOIN conversation_read_cursors r ON r.workspace_id = c.workspace_id AND r.conversation_id = c.id AND r.reader_type = 'member' AND r.reader_id = ?1
              WHERE c.workspace_id = ?2 AND c.status IN ('open', 'pending') AND c.spam_at IS NULL
              GROUP BY c.team_id, c.website_id`,
          )
          .bind(ctx.memberId, w);
        const rest = d1
          .prepare(
            `SELECT (SELECT COUNT(*) FROM conversations WHERE workspace_id = ?1 AND spam_at IS NOT NULL) AS spam,
                    EXISTS (SELECT 1 FROM response_targets WHERE workspace_id = ?1 AND enabled = 1) AS hasTargets`,
          )
          .bind(w);
        type Counts = Record<'open' | 'unassigned' | 'mine' | 'pending' | 'unread' | 'overdue', number>;
        const [grouped, other] = await d1.batch<unknown>([counts, rest]);
        const rows = grouped!.results as (Counts & { teamId: string | null; websiteId: string })[];
        const { spam, hasTargets } = other!.results[0] as { spam: number; hasTargets: number };
        const openBy = (key: 'teamId' | 'websiteId') => {
          const open = new Map<string, number>();
          for (const row of rows) {
            const id = row[key];
            if (id && row.open > 0) open.set(id, (open.get(id) ?? 0) + row.open);
          }
          return [...open];
        };
        const total = (name: keyof Counts) => rows.reduce((sum, row) => sum + row[name], 0);
        return {
          open: total('open'),
          unassigned: total('unassigned'),
          mine: total('mine'),
          pending: total('pending'),
          unread: total('unread'),
          overdue: hasTargets ? total('overdue') : null,
          spam,
          teams: openBy('teamId').map(([teamId, open]) => ({ teamId, open })),
          websites: openBy('websiteId').map(([websiteId, open]) => ({ websiteId, open })),
        };
      },

      async list(filter: ConversationFilter): Promise<ConversationRow[]> {
        const byDue = filter.due !== undefined && !filter.q && !filter.spam;
        const before = filter.before ? (byDue ? 'AND (c.target_due_at, c.id) > (?5, ?6)' : 'AND (c.last_message_at, c.id) < (?5, ?6)') : '';
        const due = byDue ? `AND c.target_due_at IS NOT NULL ${filter.due?.overdue ? `AND c.target_due_at <= ${DB_NOW_MS}` : ''}` : '';
        const order = byDue ? 'c.target_due_at, c.id' : 'c.last_message_at DESC, c.id DESC';
        // A search looks in every status, and reads the workspace's conversations newest first until the page is full:
        // the contact first, then that conversation's messages, notes included, up to the first with the words. The
        // piece of text it shows is worked out only for the rows of the page.
        const assignee = filter.assignee === undefined ? '' : filter.assignee === null ? 'AND c.assigned_member_id IS NULL' : 'AND c.assigned_member_id = ?4';
        // A search and the Spam view ignore the team and the website, so only a status view binds them.
        const websiteId = !filter.q && !filter.spam ? filter.website : undefined;
        const website = !websiteId ? '' : 'AND c.website_id = ?10';
        const teamId = !filter.q && !filter.spam && filter.team !== undefined && filter.team !== 'mine' ? filter.team : undefined;
        const team =
          filter.team === undefined
            ? ''
            : filter.team === 'mine'
              ? 'AND c.team_id IN (SELECT tm.team_id FROM team_members tm WHERE tm.workspace_id = ?2 AND tm.member_id = ?1)'
              : 'AND c.team_id = ?9';
        const where = filter.q
          ? `AND (instr(lower(COALESCE(k.name, '')), ?8) > 0 OR instr(lower(COALESCE(k.email, '')), ?8) > 0
               OR EXISTS (SELECT 1 FROM messages sm WHERE sm.workspace_id = c.workspace_id AND sm.conversation_id = c.id AND ${MESSAGE_HAS('?8')}))`
          : filter.spam
            ? ''
            : `AND c.status = ?3 ${assignee} ${team} ${website}`;
        const spam = filter.spam ? 'AND c.spam_at IS NOT NULL' : 'AND c.spam_at IS NULL';
        const { results } = await d1
          .prepare(`${filter.q ? conversationSelect(SEARCH_MATCH('?8')) : CONVERSATION_SELECT} WHERE c.workspace_id = ?2 ${where} ${spam} ${due} ${before} ORDER BY ${order} LIMIT ?7`)
          .bind(
            ctx.memberId, w, filter.status, filter.assignee ?? null, filter.before?.lastMessageAt ?? null, filter.before?.id ?? null, filter.limit,
            // Bound only when used, since D1 refuses more values than the statement has places for.
            ...(filter.q || teamId || websiteId ? [filter.q ?? null] : []),
            ...(teamId || websiteId ? [teamId ?? null] : []),
            ...(websiteId ? [websiteId] : []),
          )
          .all<ConversationRow>();
        return results;
      },

      /** Everything changed since a position, oldest change first, for a client catching up. */
      async listChangedSince(after: { updatedAt: number; id: string }, limit: number): Promise<ConversationRow[]> {
        const { results } = await d1
          .prepare(`${CONVERSATION_SELECT} WHERE c.workspace_id = ?2 AND (c.updated_at, c.id) > (?3, ?4) AND c.spam_at IS NULL ORDER BY c.updated_at, c.id LIMIT ?5`)
          .bind(ctx.memberId, w, after.updatedAt, after.id, limit)
          .all<ConversationRow>();
        return results;
      },

      /**
       * Pattern 2: compare-and-set with follow-up statements, guarded by a value unique to this request.
       * Guarding on version = expected + 1 is wrong: if another writer already advanced the version, a stale
       * request would match it and write a false event. The assignee is checked here, so that someone removed
       * since the request was authorised cannot be assigned.
       */
      async update(conversationId: string, change: ConversationChange, expectedVersion: number): Promise<AssignResult> {
        const mutation = newId('mutation');
        const assigning = change.assignedMemberId !== undefined;
        const assignee = change.assignedMemberId ?? null;
        const teaming = change.teamId !== undefined;
        const team = change.teamId ?? null;
        const event = (type: string, applies: boolean, field: string, value: string | null) =>
          d1
            .prepare(
              `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
               SELECT ?1, workspace_id, id, ?2, 'member', ?3, json_object(?4, ?5), ${DB_NOW_MS}
                 FROM conversations WHERE workspace_id = ?6 AND id = ?7 AND last_mutation_id = ?8 AND ?9`,
            )
            .bind(newId('event'), type, ctx.memberId, field, value, w, conversationId, mutation, applies ? 1 : 0);
        const [update] = await d1.batch([
          d1
            .prepare(
              `UPDATE conversations
                  SET assigned_member_id = CASE WHEN ?1 THEN ?2 ELSE assigned_member_id END,
                      assistant_state = CASE WHEN ?1 AND ?2 IS NOT NULL AND (assistant_state IS NULL OR assistant_state = 'answering') THEN 'stopped' ELSE assistant_state END,
                      team_id = CASE WHEN ?11 THEN ?12 ELSE team_id END,
                      status = COALESCE(?3, status), priority = COALESCE(?4, priority), visitor_language = COALESCE(?9, visitor_language),
                      spam_at = CASE ?10 WHEN 1 THEN COALESCE(spam_at, ${DB_NOW_MS}) WHEN 0 THEN NULL ELSE spam_at END,
                      version = version + 1, last_mutation_id = ?5, updated_at = ${DB_NOW_MS}
                WHERE workspace_id = ?6 AND id = ?7 AND version = ?8 AND (?10 IS NULL OR channel_kind = 'email')
                  AND (NOT ?1 OR ?2 IS NULL OR EXISTS (SELECT 1 FROM workspace_members t
                        JOIN users tu ON tu.id = t.user_id AND tu.disabled_at IS NULL
                        WHERE t.workspace_id = conversations.workspace_id AND t.id = ?2 AND t.status = 'active'))
                  AND (NOT ?11 OR ?12 IS NULL OR EXISTS (SELECT 1 FROM teams tt WHERE tt.workspace_id = conversations.workspace_id AND tt.id = ?12))`,
            )
            .bind(assigning ? 1 : 0, assignee, change.status ?? null, change.priority ?? null, mutation, w, conversationId, expectedVersion, change.visitorLanguage ?? null, change.spam === undefined ? null : change.spam ? 1 : 0, teaming ? 1 : 0, team),
          event('assigned', assigning, 'assignedMemberId', assignee),
          event('team_changed', teaming, 'teamId', team),
          event('status_changed', change.status !== undefined, 'status', change.status ?? null),
          event('priority_changed', change.priority !== undefined, 'priority', change.priority ?? null),
          event('language_changed', change.visitorLanguage !== undefined, 'visitorLanguage', change.visitorLanguage ?? null),
          event('spam_changed', change.spam !== undefined, 'spam', change.spam === undefined ? null : String(change.spam)),
          d1
            .prepare(
              `UPDATE contacts SET email_trusted_at = CASE WHEN ?4 THEN NULL ELSE COALESCE(email_trusted_at, ${DB_NOW_MS}) END, updated_at = ${DB_NOW_MS}
                WHERE workspace_id = ?1 AND id = (SELECT contact_id FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND last_mutation_id = ?3) AND ?5`,
            )
            .bind(w, conversationId, mutation, change.spam ? 1 : 0, change.spam === undefined ? 0 : 1),
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?1, workspace_id, 'conversation.updated', id, json_object('conversationId', id, 'version', version, 'assignedTo', ?5, 'actorId', ?6), ${DB_NOW_MS}
                 FROM conversations WHERE workspace_id = ?2 AND id = ?3 AND last_mutation_id = ?4`,
            )
            .bind(newId('outbox'), w, conversationId, mutation, assignee, ctx.memberId),
        ]);
        if (update?.meta.changes === 1) return { outcome: 'updated', version: expectedVersion + 1 };
        const current = await this.get(conversationId);
        if (!current) return { outcome: 'not_found' };
        if (current.version !== expectedVersion) return { outcome: 'conflict', currentVersion: current.version };
        if (team !== null && !(await d1.prepare(`SELECT 1 FROM teams WHERE workspace_id = ?1 AND id = ?2`).bind(w, team).first())) return { outcome: 'invalid_team' };
        return { outcome: 'invalid_assignee' };
      },

      assign(conversationId: string, memberId: string | null, expectedVersion: number): Promise<AssignResult> {
        return this.update(conversationId, { assignedMemberId: memberId }, expectedVersion);
      },

      /**
       * Pattern 2 without a version: the first statement applies only if the conversation and every tag are in
       * this workspace, and leaves a mark that guards the rest. Tagging does not conflict with anything else.
       */
      async setTags(conversationId: string, tagIds: string[]): Promise<'updated' | 'not_found' | 'unknown_tag'> {
        const mutation = newId('mutation');
        const ids = JSON.stringify(tagIds);
        const mine = `EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND last_mutation_id = ?3)`;
        const [update] = await d1.batch([
          d1
            .prepare(
              `UPDATE conversations SET last_mutation_id = ?3, updated_at = ${DB_NOW_MS}
                WHERE workspace_id = ?1 AND id = ?2
                  AND (SELECT COUNT(*) FROM tags WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?4))) = ?5`,
            )
            .bind(w, conversationId, mutation, ids, tagIds.length),
          d1.prepare(`DELETE FROM conversation_tags WHERE workspace_id = ?1 AND conversation_id = ?2 AND ${mine}`).bind(w, conversationId, mutation),
          d1
            .prepare(
              `INSERT INTO conversation_tags (workspace_id, conversation_id, tag_id, created_at)
               SELECT workspace_id, ?2, id, ${DB_NOW_MS} FROM tags WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?4)) AND ${mine}`,
            )
            .bind(w, conversationId, mutation, ids),
          d1
            .prepare(
              `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
               SELECT ?4, ?1, ?2, 'tags_changed', 'member', ?5, json_object('tagIds', json(?6)), ${DB_NOW_MS} WHERE ${mine}`,
            )
            .bind(w, conversationId, mutation, newId('event'), ctx.memberId, ids),
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?4, ?1, 'conversation.updated', ?2, json_object('conversationId', ?2), ${DB_NOW_MS} WHERE ${mine}`,
            )
            .bind(w, conversationId, mutation, newId('outbox')),
        ]);
        if (update?.meta.changes === 1) return 'updated';
        return (await this.get(conversationId)) ? 'unknown_tag' : 'not_found';
      },

      /** The database's clock, because update times come from it and a Worker's clock can disagree. */
      async now(): Promise<number> {
        return (await d1.prepare(`SELECT ${DB_NOW_MS} AS now`).first<{ now: number }>())!.now;
      },

      /** Positions only move forward, and stop at the last message. False if there is no such conversation. */
      /** Null when the conversation is not in this workspace. publicReadSeq is the only position a visitor may see. */
      async markRead(conversationId: string, input: { deliveredSeq: number; readSeq: number }): Promise<{ deliveredSeq: number; readSeq: number; publicReadSeq: number | null } | null> {
        return d1
          .prepare(
            `INSERT INTO conversation_read_cursors (workspace_id, conversation_id, reader_type, reader_id, delivered_seq, read_seq, updated_at)
             SELECT c.workspace_id, c.id, 'member', ?1, MIN(MAX(?2, ?3), c.last_message_seq), MIN(?3, c.last_message_seq), ${DB_NOW_MS}
               FROM conversations c WHERE c.workspace_id = ?4 AND c.id = ?5
             ON CONFLICT (workspace_id, conversation_id, reader_type, reader_id) DO UPDATE
               SET delivered_seq = MAX(delivered_seq, excluded.delivered_seq), read_seq = MAX(read_seq, excluded.read_seq), updated_at = excluded.updated_at
             RETURNING delivered_seq AS deliveredSeq, read_seq AS readSeq,
               (SELECT m.public_seq FROM messages m
                 WHERE m.workspace_id = conversation_read_cursors.workspace_id AND m.conversation_id = conversation_read_cursors.conversation_id
                   AND m.seq <= conversation_read_cursors.read_seq AND m.public_seq IS NOT NULL
                 ORDER BY m.seq DESC LIMIT 1) AS publicReadSeq`,
          )
          .bind(ctx.memberId, input.deliveredSeq, input.readSeq, w, conversationId)
          .first<{ deliveredSeq: number; readSeq: number; publicReadSeq: number | null }>();
      },
    },

    attachments: {
      /** Null when there is no such conversation here. Pending until its bytes are stored. */
      async begin(input: NewAttachment): Promise<boolean> {
        const result = await d1
          .prepare(
            `INSERT INTO attachments (id, workspace_id, conversation_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
             SELECT ?1, workspace_id, id, ?2, ?3, ?4, ?5, 'pending', 'member', ?6, ${DB_NOW_MS} FROM conversations WHERE workspace_id = ?7 AND id = ?8`,
          )
          .bind(input.id, attachmentKey(w, input.conversationId, input.id), input.filename, input.contentType, input.size, ctx.memberId, w, input.conversationId)
          .run();
        return result.meta.changes === 1;
      },

      async finish(id: string): Promise<void> {
        await d1.prepare(`UPDATE attachments SET status = 'ready' WHERE workspace_id = ?1 AND id = ?2`).bind(w, id).run();
      },

      async abandon(id: string): Promise<void> {
        await d1.prepare(`DELETE FROM attachments WHERE workspace_id = ?1 AND id = ?2 AND message_id IS NULL`).bind(w, id).run();
      },

      /** Any file in this workspace, including those on notes. For agents only. */
      get(id: string): Promise<AttachmentRow | null> {
        return d1.prepare(`${ATTACHMENT_SELECT} WHERE workspace_id = ?1 AND id = ?2 AND status = 'ready'`).bind(w, id).first<AttachmentRow>();
      },

      /** The bytes of these files together, of those in this workspace. */
      async totalSize(ids: string[]): Promise<number> {
        const row = await d1.prepare(`SELECT COALESCE(SUM(size), 0) AS total FROM attachments WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))`).bind(w, JSON.stringify(ids)).first<{ total: number }>();
        return row?.total ?? 0;
      },
    },

    messages: {
      /**
       * Pattern 1: idempotent insert. Later statements are guarded by the fresh message ID, which
       * exists only if the insert took effect, so a replay or a wrong workspace changes nothing.
       */
      byId(conversationId: string, messageId: string): Promise<StoredMessage | null> {
        return d1.prepare(`${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.id = ?3`).bind(w, conversationId, messageId).first<StoredMessage>();
      },

      /** A message already sent with this client ID, so that a retry need not be translated again. */
      byClientId(conversationId: string, clientMessageId: string): Promise<StoredMessage | null> {
        return d1.prepare(`${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.client_message_id = ?3`).bind(w, conversationId, clientMessageId).first<StoredMessage>();
      },

      /**
       * Whom a note's mentions tell (ADR-0044): the active members among these, and those in these teams, without the
       * writer. IDs that are not of this workspace are left out, as a colleague removed a moment ago would be.
       */
      async mentioned(input: { memberIds: string[]; teamIds: string[] }): Promise<{ memberIds: string[]; teamIds: string[]; notified: string[] }> {
        const active = `wm.workspace_id = ?1 AND wm.status = 'active' AND EXISTS (SELECT 1 FROM users u WHERE u.id = wm.user_id AND u.disabled_at IS NULL)`;
        const [members, teams, notified] = await d1.batch<{ id: string }>([
          d1.prepare(`SELECT wm.id FROM workspace_members wm WHERE ${active} AND wm.id IN (SELECT value FROM json_each(?2)) ORDER BY wm.id`).bind(w, JSON.stringify(input.memberIds)),
          d1.prepare(`SELECT id FROM teams WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY id`).bind(w, JSON.stringify(input.teamIds)),
          d1
            .prepare(
              `SELECT wm.id FROM workspace_members wm WHERE ${active} AND wm.id <> ?4
                  AND (wm.id IN (SELECT value FROM json_each(?2))
                       OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.workspace_id = ?1 AND tm.member_id = wm.id AND tm.team_id IN (SELECT value FROM json_each(?3))))
                ORDER BY wm.id`,
            )
            .bind(w, JSON.stringify(input.memberIds), JSON.stringify(input.teamIds), ctx.memberId),
        ]);
        const ids = (result: { results: { id: string }[] } | undefined) => (result?.results ?? []).map((row) => row.id);
        return { memberIds: ids(members), teamIds: ids(teams), notified: ids(notified) };
      },

      async send(input: SendMessageInput): Promise<SendResult> {
        const id = newId('message');
        const c = input.conversationId;
        const [insert] = await d1.batch(messageStatements(d1, { ...input, id, workspaceId: w }));

        const created = insert?.meta.changes === 1;
        const message = await d1
          .prepare(
            `${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.client_message_id = ?3`,
          )
          .bind(w, c, input.clientMessageId)
          .first<StoredMessage>();
        if (message) return { outcome: created ? 'created' : 'replayed', message };
        // Refused for its files, or there is no such conversation.
        if (input.attachmentIds?.length) {
          const exists = await d1.prepare(`SELECT 1 AS found FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(w, c).first();
          if (exists) return { outcome: 'invalid_attachments' };
        }
        return { outcome: 'not_found' };
      },

      /**
       * Everything, including internal notes. For agents only. Oldest first, whichever direction was asked for. With
       * `files`, messages that moved to file storage (ADR-0049) are part of the page; without, only those in D1.
       */
      async list(conversationId: string, input: { afterSeq?: number | undefined; beforeSeq?: number | undefined; limit: number }, files?: StoredMessageFiles): Promise<StoredMessage[]> {
        const backward = input.beforeSeq !== undefined;
        const bound = backward ? (input.beforeSeq as number) : (input.afterSeq ?? 0);
        const limit = Math.min(input.limit, 100);
        // One batch, so the rows and what is in storage are of the same moment.
        const [page, storage] = await d1.batch([
          d1
            .prepare(
              `${MESSAGE_SELECT.replace(' FROM messages m', `, ${TRANSLATIONS_JSON} AS translationsJson FROM messages m`)}
                WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND ${backward ? 'm.seq < ?3 ORDER BY m.seq DESC' : 'm.seq > ?3 ORDER BY m.seq'} LIMIT ?4`,
            )
            .bind(w, conversationId, bound, limit),
          d1.prepare(`SELECT through_seq AS throughSeq, parts_json AS partsJson FROM conversation_storage WHERE workspace_id = ?1 AND conversation_id = ?2`).bind(w, conversationId),
        ]);
        const results = page?.results as StoredMessage[];
        const rows = backward ? results.reverse() : results;
        const stored = storage?.results[0] as { throughSeq: number; partsJson: string } | undefined;
        if (!stored || !files) return rows;
        // Nothing stored is in reach: the page starts after it, or D1 alone filled the page with newer messages.
        const first = rows[0];
        if (backward ? rows.length >= limit && first !== undefined && first.seq > stored.throughSeq : bound >= stored.throughSeq) return rows;
        const fromFiles = await storedPage({ files, workspaceId: w, conversationId, parts: partsOf(stored.partsJson), by: 'seq', backward, bound, limit });
        if (fromFiles.length === 0) return rows;
        const senders = await storedSenders(d1, w, fromFiles);
        return mergePage(
          rows,
          // Marked, so that the dashboard can say so and not offer what a stored message cannot do.
          fromFiles.map((m) => ({ ...storedMessageRow(m, { workspaceId: w, conversationId }, senders.get(senderKey(m))), inStorage: 1 })),
          backward,
          limit,
        );
      },

      /** Whether some of the conversation's messages are in file storage (ADR-0049), where a single one cannot be looked up by ID. */
      async someInStorage(conversationId: string): Promise<boolean> {
        return (await d1.prepare(`SELECT 1 AS found FROM conversation_storage WHERE workspace_id = ?1 AND conversation_id = ?2 AND messages > 0`).bind(w, conversationId).first()) !== null;
      },

      listAfter(conversationId: string, afterSeq: number, limit = 50, files?: StoredMessageFiles): Promise<StoredMessage[]> {
        return this.list(conversationId, { afterSeq, limit }, files);
      },
    },
  };
}

export type Repositories = ReturnType<typeof repositories>;

/** Reads with no tenant, for the discovery document. Deliberately narrow. */
export async function getInstallation(database: Database) {
  return rawHandle(database)
    .prepare(`SELECT id, name, public_base_url AS publicBaseUrl, relay_disconnected_id AS relayDisconnectedId FROM installation LIMIT 1`)
    .first<{ id: string; name: string; publicBaseUrl: string; relayDisconnectedId: string | null }>();
}

/** Consumer idempotency. True if this caller claimed the key first. */
export async function claimJob(database: Database, key: string, jobType: string): Promise<boolean> {
  const result = await rawHandle(database)
    .prepare(
      `INSERT INTO job_receipts (idempotency_key, job_type, status, claimed_at)
       VALUES (?1, ?2, 'claimed', ${DB_NOW_MS}) ON CONFLICT (idempotency_key) DO NOTHING`,
    )
    .bind(key, jobType)
    .run();
  return result.meta.changes === 1;
}

/** Gives back a claim, so that a job that failed before doing its work is done when it is tried again. */
export async function releaseJob(database: Database, key: string): Promise<void> {
  await rawHandle(database).prepare(`DELETE FROM job_receipts WHERE idempotency_key = ?1`).bind(key).run();
}

export async function recordFailedJob(
  database: Database,
  input: { queue: string; jobType: string; idempotencyKey: string; workspaceId: string | null; attempts: number; envelopeJson: string },
): Promise<void> {
  await rawHandle(database)
    .prepare(
      `INSERT INTO failed_jobs (id, workspace_id, queue, job_type, idempotency_key, attempts, envelope_json, failed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ${DB_NOW_MS})`,
    )
    .bind(newId('failedJob'), input.workspaceId, input.queue, input.jobType, input.idempotencyKey, input.attempts, input.envelopeJson)
    .run();
}
