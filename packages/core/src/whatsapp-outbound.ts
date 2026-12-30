/**
 * WhatsApp as a channel of a website (ADR-0026), step 3: replies reach the customer. A reply is committed first and
 * marked `sending`; the `whatsapp.send` job sends it here, part by part, to Meta's Cloud API with the business's token,
 * addressed to the customer's phone number if there is one, or else their business-scoped user ID. Meta's statuses then
 * arrive by webhook (whatsapp-inbound.ts).
 *
 * Meta has no idempotency key. A part is recorded as soon as Meta takes it, so a retried job sends only what is left,
 * but a job that dies between Meta's answer and that record sends one part twice. That is rare, and better than none.
 */
import type { DataKeys } from '@openchat/auth';
import {
  failWhatsAppPart,
  finishWhatsAppSend,
  recordWhatsAppSent,
  repositories,
  retryWhatsAppSend,
  whatsappConnectionForWebsite,
  whatsappReplyToSend,
  type Database,
  type WhatsAppReply,
  type WhatsAppConnectionWithSecrets,
  type WhatsAppReplyFile,
  type WhatsAppTemplateSend,
  type WorkspaceContext,
} from '@openchat/database';
import { AppError, createLogger, notFound } from '@openchat/shared';
import { requireCapability } from './workspaces';
import { messageNotFound, toMessage, whatsappWindowClosed, whatsappWindowOpen } from './messaging';
import { GRAPH_API_VERSION, GRAPH_TIMEOUT_MS, type Fetcher } from './meta';
import { openWhatsAppSecret } from './whatsapp';
import { numberedChoices, parseFlowChoices, whatsappChoiceForm, whatsappInteractive } from './flow-channels';

/** WhatsApp's limit for a text message. A longer reply goes as several, in order. */
export const WHATSAPP_TEXT_CHARS = 4096;
const UPLOAD_TIMEOUT_MS = 60_000;

/** What sending reads files from. R2's get, as much as this needs. */
export interface ReplyFileStore {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export interface WhatsAppSendDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  store: ReplyFileStore;
}

/** `extra` is what a channel adds to a text, as a flow question's quick replies or keyboard (ADR-0042 step 3). */
export type ReplyPart = { kind: 'text'; body: string; extra?: Record<string, unknown> } | { kind: 'file'; file: WhatsAppReplyFile };

/** The parts with `extra` on the last text, where a channel shows a question's buttons. */
export function withExtraOnLastText<P extends { kind: string }>(parts: P[], extra: Record<string, unknown> | null): P[] {
  if (!extra) return parts;
  const at = parts.map((p) => p.kind).lastIndexOf('text');
  return at < 0 ? parts : parts.map((p, i) => (i === at ? { ...p, extra } : p));
}
type Part = ReplyPart | { kind: 'template'; template: WhatsAppTemplateSend } | { kind: 'interactive'; interactive: Record<string, unknown> };

/**
 * Meta's `template` object (ADR-0034): the template by name and language, with a text parameter for each variable,
 * by position or, for named ones, by name. Components without variables are left out, as Meta asks.
 */
export function templatePayload(template: WhatsAppTemplateSend): Record<string, unknown> {
  const parameters = (values: { name: string; value: string }[]) =>
    values.map(({ name, value }) => (template.parameterFormat === 'NAMED' ? { type: 'text', parameter_name: name, text: value } : { type: 'text', text: value }));
  const components = [
    ...(template.header.length > 0 ? [{ type: 'header', parameters: parameters(template.header) }] : []),
    ...(template.body.length > 0 ? [{ type: 'body', parameters: parameters(template.body) }] : []),
  ];
  return { name: template.name, language: { code: template.language }, ...(components.length > 0 ? { components } : {}) };
}

/** The longest start of `text` whose size is within `limit`, never ending inside a surrogate pair. */
function fitting(text: string, limit: number, size: (text: string) => number): number {
  let low = 1;
  let high = Math.min(text.length, limit);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(text.slice(0, mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  const code = text.charCodeAt(low - 1);
  return low > 1 && code >= 0xd800 && code <= 0xdbff ? low - 1 : low;
}

/**
 * The text in pieces the channel takes, split at a line or a space where one is near the end, then the files. `size`
 * measures a piece in the channel's unit: characters, or bytes for Instagram (ADR-0028).
 */
export function replyParts(content: string, files: WhatsAppReplyFile[], limit = WHATSAPP_TEXT_CHARS, size: (text: string) => number = (text) => text.length): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let rest = content.trim();
  while (rest.length > 0) {
    let cut = rest.length;
    if (size(rest) > limit) {
      const end = fitting(rest, limit, size);
      const window = rest.slice(0, end);
      const at = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
      cut = at > end / 2 ? at : end;
    }
    parts.push({ kind: 'text', body: rest.slice(0, cut) });
    rest = rest.slice(cut).trim();
  }
  for (const file of files) parts.push({ kind: 'file', file });
  return parts;
}

/** How a file goes: as what WhatsApp shows inline when it takes that type and size, and otherwise as a document. */
export function mediaKind(file: Pick<WhatsAppReplyFile, 'contentType' | 'size'>): 'image' | 'video' | 'audio' | 'document' {
  const type = file.contentType.toLowerCase();
  if ((type === 'image/jpeg' || type === 'image/png') && file.size <= 5 * 1024 * 1024) return 'image';
  if ((type === 'video/mp4' || type === 'video/3gpp') && file.size <= 16 * 1024 * 1024) return 'video';
  if (['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg'].includes(type) && file.size <= 16 * 1024 * 1024) return 'audio';
  return 'document';
}

/**
 * Meta's answers that waiting can fix: throttling and its own trouble. Everything else fails the part with Meta's code.
 * 1, 2: temporary; 4, 80007, 130429: rate limits; 131000: something went wrong; 131016: service unavailable;
 * 131056: too many messages to one customer at once.
 */
const RETRYABLE_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131056]);

class MetaRefused extends Error {
  constructor(readonly code: number) {
    super('Meta refused the message');
  }
}
const tryAgain = () => new AppError(503, 'whatsapp_unavailable', 'Meta could not be reached just now');

async function call(fetcher: Fetcher, token: string, path: string, body: BodyInit, json: boolean, timeoutMs = GRAPH_TIMEOUT_MS): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(`https://graph.facebook.com/${GRAPH_API_VERSION}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw tryAgain();
  }
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown> & { error?: { code?: unknown } };
  if (response.ok) return answer;
  const code = typeof answer.error?.code === 'number' ? answer.error.code : 0;
  if (response.status === 429 || response.status >= 500 || RETRYABLE_CODES.has(code)) throw tryAgain();
  throw new MetaRefused(code);
}

async function sendPart(deps: WhatsAppSendDeps, token: string, phoneNumberId: string, recipient: NonNullable<WhatsAppReply['recipient']>, part: Part): Promise<string> {
  // A phone number if there is one: Meta prefers `to` when both are given, and a BSUID cannot take every message.
  const to = recipient.waId ? { to: recipient.waId } : { recipient: recipient.userId };
  let content: Record<string, unknown>;
  if (part.kind === 'text') {
    content = { type: 'text', text: { body: part.body, preview_url: true } };
  } else if (part.kind === 'template') {
    content = { type: 'template', template: templatePayload(part.template) };
  } else if (part.kind === 'interactive') {
    content = { type: 'interactive', interactive: part.interactive };
  } else {
    const object = await deps.store.get(part.file.storageKey);
    if (!object) throw new MetaRefused(-1);
    const kind = mediaKind(part.file);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', part.file.contentType);
    form.append('file', new Blob([await object.arrayBuffer()], { type: part.file.contentType }), part.file.filename);
    const uploaded = await call(deps.fetcher, token, `${encodeURIComponent(phoneNumberId)}/media`, form, false, UPLOAD_TIMEOUT_MS);
    if (typeof uploaded.id !== 'string') throw tryAgain();
    content = { type: kind, [kind]: { id: uploaded.id, ...(kind === 'document' ? { filename: part.file.filename } : {}) } };
  }
  const sent = await call(deps.fetcher, token, `${encodeURIComponent(phoneNumberId)}/messages`, JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...to, ...content }), true);
  const wamid = (sent.messages as { id?: unknown }[] | undefined)?.[0]?.id;
  if (typeof wamid !== 'string' || wamid.length === 0 || wamid.length > 256) throw tryAgain();
  return wamid;
}

/**
 * A text to a customer that is not a message in a conversation: the installation's word that it could not take theirs
 * (WHATSAPP_REFUSED_REPLY). They have just written, so Meta's window is open. Throws as a reply's part does.
 */
export async function sendWhatsAppNotice(fetcher: Fetcher, keys: DataKeys, connection: WhatsAppConnectionWithSecrets, sender: { waId: string | null; userId: string | null }, body: string): Promise<void> {
  const to = sender.waId ? { to: sender.waId } : sender.userId ? { recipient: sender.userId } : null;
  if (!to) return;
  const token = await openWhatsAppSecret(keys, connection, 'accessToken');
  await call(fetcher, token, `${encodeURIComponent(connection.phoneNumberId)}/messages`, JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...to, type: 'text', text: { body: body.slice(0, WHATSAPP_TEXT_CHARS) } }), true);
}

export type WhatsAppSendOutcome = { outcome: 'sent' | 'failed'; conversationId: string } | { outcome: 'nothing' };

/**
 * Sends what is left of a reply. Throws to be retried while Meta is busy or unreachable; the queue's dead-letter
 * handler then gives up with `unavailable` (giveUpWhatsAppSend). A refusal that will not change fails the part at once.
 */
export async function sendWhatsAppReply(deps: WhatsAppSendDeps, workspaceId: string, messageId: string, now = Date.now()): Promise<WhatsAppSendOutcome> {
  const reply = await whatsappReplyToSend(deps.db, workspaceId, messageId);
  if (!reply) return { outcome: 'nothing' };
  const finish = async (): Promise<WhatsAppSendOutcome> => {
    const delivery = await finishWhatsAppSend(deps.db, workspaceId, messageId);
    return delivery ? { outcome: delivery === 'failed' ? 'failed' : 'sent', conversationId: reply.conversationId } : { outcome: 'nothing' };
  };
  const connection = await whatsappConnectionForWebsite(deps.db, workspaceId, reply.websiteId);
  if (!connection || !connection.enabled || !deps.keys || !reply.recipient || reply.recipient.phoneNumberId !== connection.phoneNumberId) {
    await failWhatsAppPart(deps.db, workspaceId, messageId, 'not_connected');
    return finish();
  }
  // A template is what Meta allows after the window (ADR-0034).
  if (!reply.template && !whatsappWindowOpen(reply.lastCustomerMessageAt, now)) {
    await failWhatsAppPart(deps.db, workspaceId, messageId, 'window_closed');
    return finish();
  }
  const token = await openWhatsAppSecret(deps.keys, connection, 'accessToken');
  const parts: Part[] = reply.template ? [{ kind: 'template', template: reply.template }] : flowQuestionParts(reply) ?? replyParts(reply.content, reply.files);
  for (const [index, part] of parts.entries()) {
    if (reply.sent.includes(index)) continue;
    try {
      const wamid = await sendPart(deps, token, connection.phoneNumberId, reply.recipient, part);
      // Gone meanwhile, as by erasure: nothing more is sent.
      if (!(await recordWhatsAppSent(deps.db, workspaceId, messageId, index, wamid))) return { outcome: 'nothing' };
    } catch (error) {
      if (!(error instanceof MetaRefused)) throw error;
      createLogger({ workspaceId }).warn('whatsapp_send_refused', { errorCode: String(error.code) });
      await failWhatsAppPart(deps.db, workspaceId, messageId, error.code === -1 ? 'unavailable' : `meta:${error.code}`, index);
      break;
    }
  }
  return finish();
}

/**
 * A flow's question (ADR-0042 step 3): one interactive message with reply buttons or a list, or the question with
 * numbered choices when they do not fit. Null for any other message.
 */
function flowQuestionParts(reply: Pick<WhatsAppReply, 'content' | 'files' | 'choicesJson' | 'language'>): Part[] | null {
  const choices = parseFlowChoices(reply.choicesJson);
  if (!choices) return null;
  const form = whatsappChoiceForm(reply.content, choices);
  if (form === 'numbered') return replyParts(numberedChoices(reply.content, choices, reply.language), reply.files);
  return [{ kind: 'interactive', interactive: whatsappInteractive(reply.content, choices, form, reply.language) }];
}

/** The queue gave up on the job: Meta was unreachable for too long. What was not sent fails, and says so. */
export async function giveUpWhatsAppSend(db: Database, workspaceId: string, messageId: string): Promise<{ conversationId: string } | null> {
  const reply = await whatsappReplyToSend(db, workspaceId, messageId);
  if (!reply) return null;
  await failWhatsAppPart(db, workspaceId, messageId, 'unavailable');
  return (await finishWhatsAppSend(db, workspaceId, messageId)) ? { conversationId: reply.conversationId } : null;
}

/** Try again, by a member who may reply. The send job runs from the outbox, after the change is committed. */
export async function retryWhatsAppMessage(db: Database, ctx: WorkspaceContext, conversationId: string, messageId: string) {
  requireCapability(ctx, 'conversation.reply');
  const repos = repositories(db, ctx);
  const conversation = await repos.conversations.get(conversationId);
  if (!conversation) throw notFound();
  if (conversation.channel !== 'whatsapp') throw new AppError(409, 'not_failed', 'This message is not a failed WhatsApp reply');
  // A template may go after the window (ADR-0034); a reply may not.
  const stored = (await repos.messages.byId(conversationId, messageId))?.whatsappJson;
  const isTemplate = stored ? (JSON.parse(stored) as { template?: unknown }).template != null : false;
  if (!isTemplate && !whatsappWindowOpen(conversation.whatsappLastCustomerMessageAt)) throw whatsappWindowClosed();
  if (!(await retryWhatsAppSend(db, ctx.workspaceId, conversationId, messageId))) {
    if (!(await repos.messages.byId(conversationId, messageId))) throw await messageNotFound(db, ctx, conversationId);
    throw new AppError(409, 'not_failed', 'This message is not a failed WhatsApp reply');
  }
  const message = await repos.messages.byId(conversationId, messageId);
  if (!message) throw notFound();
  return toMessage(message);
}
