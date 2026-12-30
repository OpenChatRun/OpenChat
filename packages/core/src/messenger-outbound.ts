/**
 * Facebook Messenger as a channel of a website (ADR-0027), step 3: replies reach the customer. A reply is committed
 * first and marked `sending`; the `messenger.send` job sends it here, part by part, with Meta's Send API and the Page's
 * token, to the customer's page-scoped ID, as a response within Meta's 24-hour window. Meta's deliveries and reads
 * then arrive by webhook (messenger-inbound.ts).
 *
 * Each part carries `metadata` naming the message, which Meta echoes back, so that the echo of a reply OpenChat sent
 * is not shown again as one sent from Messenger. As for WhatsApp, Meta has no idempotency key: a job that dies between
 * Meta's answer and its record sends one part twice. That is rare, and better than none.
 */
import type { DataKeys } from '@openchat/auth';
import {
  failMessengerPart,
  finishMessengerSend,
  messengerConnectionForWebsite,
  messengerReplyToSend,
  recordMessengerSent,
  repositories,
  retryMessengerSend,
  type Database,
  type MessengerReplyFile,
  type WorkspaceContext,
} from '@openchat/database';
import { AppError, createLogger, notFound } from '@openchat/shared';
import { requireCapability } from './workspaces';
import { instagramWindowClosed, messengerWindowClosed, messengerWindowOpen, messageNotFound, toMessage } from './messaging';
import { GRAPH_BASE_URL, GRAPH_TIMEOUT_MS, type Fetcher } from './meta';
import { openMessengerSecret } from './messenger';
import { replyParts, withExtraOnLastText, type ReplyFileStore, type ReplyPart } from './whatsapp-outbound';
import { numberedChoices, parseFlowChoices, quickReplies } from './flow-channels';

/** Messenger's limit for a text message. A longer reply goes as several, in order. */
export const MESSENGER_TEXT_CHARS = 2000;
/** Instagram's is 1,000 bytes of UTF-8 (ADR-0028), not characters. */
export const INSTAGRAM_TEXT_BYTES = 1000;
const utf8 = new TextEncoder();
export const utf8Bytes = (text: string) => utf8.encode(text).length;
const UPLOAD_TIMEOUT_MS = 60_000;
/** What a part's metadata starts with. The message ID follows, which only OpenChat reads back. */
export const MESSENGER_METADATA_PREFIX = 'openchat:';

export interface MessengerSendDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  store: ReplyFileStore;
}

/** How a file goes: as what Messenger shows inline when it takes that type, and otherwise as a file. */
export function messengerAttachmentType(contentType: string): 'image' | 'video' | 'audio' | 'file' {
  const type = contentType.toLowerCase();
  if (type === 'image/jpeg' || type === 'image/png' || type === 'image/gif') return 'image';
  if (type === 'video/mp4') return 'video';
  if (['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/ogg'].includes(type)) return 'audio';
  return 'file';
}

/**
 * Meta's answers that waiting can fix: throttling and its own trouble. Everything else fails the part with Meta's code.
 * 1, 2: temporary; 4, 17, 32, 613: rate limits; 341: application limit; 1200: temporary send failure.
 */
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 341, 613, 1200]);
/** Code 10 with these subcodes: the message was sent outside the 24-hour window, on Messenger or on Instagram. */
const OUTSIDE_WINDOW_SUBCODES = new Set([2018278, 2534022]);

class MetaRefused extends Error {
  constructor(readonly reason: 'window_closed' | `meta:${number}` | 'unavailable') {
    super('Meta refused the message');
  }
}
const tryAgain = () => new AppError(503, 'messenger_unavailable', 'Meta could not be reached just now');

async function send(fetcher: Fetcher, token: string, pageId: string, body: BodyInit, json: boolean, timeoutMs: number): Promise<string> {
  let response: Response;
  try {
    response = await fetcher(`${GRAPH_BASE_URL}/${encodeURIComponent(pageId)}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw tryAgain();
  }
  const answer = (await response.json().catch(() => ({}))) as { message_id?: unknown; error?: { code?: unknown; error_subcode?: unknown } };
  if (response.ok) {
    if (typeof answer.message_id !== 'string' || answer.message_id.length === 0 || answer.message_id.length > 256) throw tryAgain();
    return answer.message_id;
  }
  const code = typeof answer.error?.code === 'number' ? answer.error.code : 0;
  if (response.status === 429 || response.status >= 500 || RETRYABLE_CODES.has(code)) throw tryAgain();
  if (code === 10 && OUTSIDE_WINDOW_SUBCODES.has(answer.error?.error_subcode as number)) throw new MetaRefused('window_closed');
  throw new MetaRefused(`meta:${code}`);
}

async function sendPart(deps: MessengerSendDeps, token: string, pageId: string, psid: string, messageId: string, part: ReplyPart): Promise<string> {
  const metadata = `${MESSENGER_METADATA_PREFIX}${messageId}`;
  const common = { recipient: { id: psid }, messaging_type: 'RESPONSE' };
  if (part.kind === 'text') {
    return send(deps.fetcher, token, pageId, JSON.stringify({ ...common, message: { text: part.body, metadata, ...part.extra } }), true, GRAPH_TIMEOUT_MS);
  }
  const object = await deps.store.get(part.file.storageKey);
  if (!object) throw new MetaRefused('unavailable');
  const form = new FormData();
  form.append('recipient', JSON.stringify(common.recipient));
  form.append('messaging_type', common.messaging_type);
  form.append('message', JSON.stringify({ attachment: { type: messengerAttachmentType(part.file.contentType), payload: { is_reusable: false } }, metadata }));
  form.append('filedata', new Blob([await object.arrayBuffer()], { type: part.file.contentType }), part.file.filename);
  return send(deps.fetcher, token, pageId, form, false, UPLOAD_TIMEOUT_MS);
}

export type MessengerSendOutcome = { outcome: 'sent' | 'failed'; conversationId: string } | { outcome: 'nothing' };

/**
 * Sends what is left of a reply. Throws to be retried while Meta is busy or unreachable; the queue's dead-letter
 * handler then gives up with `unavailable` (giveUpMessengerSend). A refusal that will not change fails the part at once.
 */
export async function sendMessengerReply(deps: MessengerSendDeps, workspaceId: string, messageId: string, now = Date.now()): Promise<MessengerSendOutcome> {
  const reply = await messengerReplyToSend(deps.db, workspaceId, messageId);
  if (!reply) return { outcome: 'nothing' };
  const finish = async (): Promise<MessengerSendOutcome> => {
    const delivery = await finishMessengerSend(deps.db, workspaceId, messageId);
    return delivery ? { outcome: delivery === 'failed' ? 'failed' : 'sent', conversationId: reply.conversationId } : { outcome: 'nothing' };
  };
  const connection = await messengerConnectionForWebsite(deps.db, workspaceId, reply.websiteId);
  // On Instagram (ADR-0028) the customer belongs to the linked account, which must still be on; the Page's token sends.
  const instagram = reply.channel === 'instagram';
  const from = instagram ? (connection?.instagram?.enabled ? connection.instagram.accountId : null) : connection?.pageId;
  if (!connection || !connection.enabled || !deps.keys || !reply.recipient || !from || reply.recipient.pageId !== from) {
    await failMessengerPart(deps.db, workspaceId, messageId, 'not_connected');
    return finish();
  }
  if (!messengerWindowOpen(reply.lastCustomerMessageAt, now)) {
    await failMessengerPart(deps.db, workspaceId, messageId, 'window_closed');
    return finish();
  }
  const token = await openMessengerSecret(deps.keys, connection, 'accessToken');
  // A flow's question (ADR-0042 step 3): quick replies under its last text, or numbered choices when they do not fit.
  const choices = parseFlowChoices(reply.choicesJson);
  const quick = choices ? quickReplies(choices) : null;
  const content = choices && !quick ? numberedChoices(reply.content, choices, reply.language) : reply.content;
  const split = instagram ? replyParts(content, reply.files as MessengerReplyFile[], INSTAGRAM_TEXT_BYTES, utf8Bytes) : replyParts(content, reply.files as MessengerReplyFile[], MESSENGER_TEXT_CHARS);
  const parts = withExtraOnLastText(split, quick ? { quick_replies: quick } : null);
  for (const [index, part] of parts.entries()) {
    if (reply.sent.includes(index)) continue;
    try {
      // Before the request: Meta's reads are compared with this, and Meta stamps the part before it answers.
      const sentAt = Date.now();
      const mid = await sendPart(deps, token, connection.pageId, reply.recipient.psid, messageId, part);
      // Gone meanwhile, as by erasure: nothing more is sent.
      if (!(await recordMessengerSent(deps.db, workspaceId, messageId, index, mid, sentAt))) return { outcome: 'nothing' };
    } catch (error) {
      if (!(error instanceof MetaRefused)) throw error;
      createLogger({ workspaceId }).warn('messenger_send_refused', { errorCode: error.reason });
      await failMessengerPart(deps.db, workspaceId, messageId, error.reason, index);
      break;
    }
  }
  return finish();
}

/** The queue gave up on the job: Meta was unreachable for too long. What was not sent fails, and says so. */
export async function giveUpMessengerSend(db: Database, workspaceId: string, messageId: string): Promise<{ conversationId: string } | null> {
  const reply = await messengerReplyToSend(db, workspaceId, messageId);
  if (!reply) return null;
  await failMessengerPart(db, workspaceId, messageId, 'unavailable');
  return (await finishMessengerSend(db, workspaceId, messageId)) ? { conversationId: reply.conversationId } : null;
}

/** Try again, by a member who may reply. The send job runs from the outbox, after the change is committed. */
export async function retryMessengerMessage(db: Database, ctx: WorkspaceContext, conversationId: string, messageId: string) {
  requireCapability(ctx, 'conversation.reply');
  const repos = repositories(db, ctx);
  const conversation = await repos.conversations.get(conversationId);
  if (!conversation) throw notFound();
  if (conversation.channel !== 'messenger' && conversation.channel !== 'instagram') throw new AppError(409, 'not_failed', 'This message is not a failed Messenger reply');
  if (!messengerWindowOpen(conversation.messengerLastCustomerMessageAt)) throw conversation.channel === 'instagram' ? instagramWindowClosed() : messengerWindowClosed();
  if (!(await retryMessengerSend(db, ctx.workspaceId, conversationId, messageId))) {
    if (!(await repos.messages.byId(conversationId, messageId))) throw await messageNotFound(db, ctx, conversationId);
    throw new AppError(409, 'not_failed', 'This message is not a failed Messenger reply');
  }
  const message = await repos.messages.byId(conversationId, messageId);
  if (!message) throw notFound();
  return toMessage(message);
}
