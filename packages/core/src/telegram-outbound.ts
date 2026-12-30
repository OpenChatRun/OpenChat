/**
 * Telegram as a channel of a website (ADR-0036), step 2: replies reach the customer. A reply is committed first and
 * marked `sending`; the `telegram.send` job sends it here, part by part, with the bot's token: its text with
 * sendMessage, as plain text with no `parse_mode`, so nothing a member types is read as formatting, then each file with
 * sendPhoto or sendDocument. Telegram sends no receipts, so a reply is Sent once Telegram has taken all of it.
 *
 * Telegram has no idempotency key: a job that dies between Telegram's answer and its record sends one part twice. That
 * is rare, and better than none, as for Meta.
 */
import type { DataKeys } from '@openchat/auth';
import {
  failTelegramPart,
  finishTelegramSend,
  recordTelegramSent,
  repositories,
  retryTelegramSend,
  telegramConnectionForWebsite,
  telegramReplyToSend,
  type Database,
  type TelegramReplyFile,
  type WorkspaceContext,
} from '@openchat/database';
import { AppError, createLogger, notFound } from '@openchat/shared';
import { requireCapability } from './workspaces';
import { messageNotFound, toMessage } from './messaging';
import type { Fetcher } from './meta';
import { callTelegram, openTelegramSecret, TelegramApiError } from './telegram';
import { replyParts, withExtraOnLastText, type ReplyFileStore, type ReplyPart } from './whatsapp-outbound';
import { parseFlowChoices, telegramKeyboard } from './flow-channels';

/** Telegram's limit for a text message, in UTF-16 code units, as JavaScript counts. A longer reply goes as several. */
export const TELEGRAM_TEXT_CHARS = 4096;
/** sendPhoto takes JPEG and PNG up to 10 MB; anything else, or larger, goes as a file. */
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 60_000;

export interface TelegramSendDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  store: ReplyFileStore;
}

/** Telegram is busy: the queue waits as long as it asked, rather than its own backoff. */
export class TelegramBusy extends AppError {
  constructor(readonly retryAfterSeconds: number | null) {
    super(503, 'telegram_unavailable', 'Telegram could not take the message just now');
  }
}

/** How a file goes: as a photo Telegram shows inline, or as a file. */
export function telegramFileMethod(file: Pick<TelegramReplyFile, 'contentType' | 'size'>): 'sendPhoto' | 'sendDocument' {
  const type = file.contentType.toLowerCase();
  return (type === 'image/jpeg' || type === 'image/png') && file.size <= PHOTO_MAX_BYTES ? 'sendPhoto' : 'sendDocument';
}

class TelegramRefused extends Error {
  constructor(readonly reason: 'blocked' | 'unavailable' | `telegram:${number}:${string}`) {
    super('Telegram refused the message');
  }
}

/** What a refusal means for the part: wait and retry, or fail with Telegram's code and words. */
function refusal(error: TelegramApiError): Error {
  if (error.code === 429) return new TelegramBusy(error.retryAfter);
  // 403 is also a deactivated account, which no Try again will reach either; only a block says so.
  if (error.code === 403 && /blocked/i.test(error.description)) return new TelegramRefused('blocked');
  const description = error.description.replace(/[^\x20-\x7e]/g, '').slice(0, 200);
  return new TelegramRefused(`telegram:${error.code}:${description}`);
}

async function sendPart(deps: TelegramSendDeps, token: string, chatId: string, part: ReplyPart): Promise<number> {
  let result: unknown;
  if (part.kind === 'text') {
    result = await callTelegram(deps.fetcher, token, 'sendMessage', { chat_id: chatId, text: part.body, link_preview_options: { is_disabled: true }, ...part.extra });
  } else {
    const object = await deps.store.get(part.file.storageKey);
    if (!object) throw new TelegramRefused('unavailable');
    const method = telegramFileMethod(part.file);
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append(method === 'sendPhoto' ? 'photo' : 'document', new Blob([await object.arrayBuffer()], { type: part.file.contentType }), part.file.filename);
    result = await callTelegram(deps.fetcher, token, method, form, UPLOAD_TIMEOUT_MS);
  }
  const id = (result as { message_id?: unknown } | null)?.message_id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new TelegramBusy(null);
  return id;
}

export type TelegramSendOutcome = { outcome: 'sent' | 'failed'; conversationId: string } | { outcome: 'nothing' };

/**
 * Sends what is left of a reply. Throws to be retried while Telegram is busy or unreachable; the queue's dead-letter
 * handler then gives up with `unavailable` (giveUpTelegramSend). A refusal that will not change fails the part at once.
 */
export async function sendTelegramReply(deps: TelegramSendDeps, workspaceId: string, messageId: string): Promise<TelegramSendOutcome> {
  const reply = await telegramReplyToSend(deps.db, workspaceId, messageId);
  if (!reply) return { outcome: 'nothing' };
  const finish = async (): Promise<TelegramSendOutcome> => {
    const delivery = await finishTelegramSend(deps.db, workspaceId, messageId);
    return delivery ? { outcome: delivery === 'failed' ? 'failed' : 'sent', conversationId: reply.conversationId } : { outcome: 'nothing' };
  };
  const connection = await telegramConnectionForWebsite(deps.db, workspaceId, reply.websiteId);
  if (!connection || !connection.enabled || !deps.keys || !reply.recipient || reply.recipient.botId !== connection.botId) {
    await failTelegramPart(deps.db, workspaceId, messageId, 'not_connected');
    return finish();
  }
  if (reply.recipient.blocked) {
    await failTelegramPart(deps.db, workspaceId, messageId, 'blocked');
    return finish();
  }
  const token = await openTelegramSecret(deps.keys, connection, 'token');
  // A flow's question (ADR-0042 step 3): its buttons as a keyboard under its last text.
  const choices = parseFlowChoices(reply.choicesJson);
  const parts = withExtraOnLastText(replyParts(reply.content, reply.files, TELEGRAM_TEXT_CHARS), choices ? { reply_markup: telegramKeyboard(choices) } : null);
  for (const [index, part] of parts.entries()) {
    if (reply.sent.includes(index)) continue;
    try {
      const sentId = await sendPart(deps, token, reply.recipient.userId, part);
      // Gone meanwhile, as by erasure: nothing more is sent.
      if (!(await recordTelegramSent(deps.db, workspaceId, messageId, index, `${connection.botId}:${reply.recipient.userId}:${sentId}`))) return { outcome: 'nothing' };
    } catch (error) {
      const refused = error instanceof TelegramApiError ? refusal(error) : error;
      if (!(refused instanceof TelegramRefused)) throw refused;
      createLogger({ workspaceId }).warn('telegram_send_refused', { errorCode: refused.reason.split(':', 2).join(':') });
      await failTelegramPart(deps.db, workspaceId, messageId, refused.reason, index);
      break;
    }
  }
  return finish();
}

/** The queue gave up on the job: Telegram was unreachable for too long. What was not sent fails, and says so. */
export async function giveUpTelegramSend(db: Database, workspaceId: string, messageId: string): Promise<{ conversationId: string } | null> {
  const reply = await telegramReplyToSend(db, workspaceId, messageId);
  if (!reply) return null;
  await failTelegramPart(db, workspaceId, messageId, 'unavailable');
  return (await finishTelegramSend(db, workspaceId, messageId)) ? { conversationId: reply.conversationId } : null;
}

export const telegramBlockedError = () => new AppError(409, 'telegram_blocked', 'The customer has blocked the bot, so no reply can reach them until they start it again. Add an internal note instead');

/** Try again, by a member who may reply. The send job runs from the outbox, after the change is committed. */
export async function retryTelegramMessage(db: Database, ctx: WorkspaceContext, conversationId: string, messageId: string) {
  requireCapability(ctx, 'conversation.reply');
  const repos = repositories(db, ctx);
  const conversation = await repos.conversations.get(conversationId);
  if (!conversation) throw notFound();
  if (conversation.channel !== 'telegram') throw new AppError(409, 'not_failed', 'This message is not a failed Telegram reply');
  if (conversation.telegramBlocked === 1) throw telegramBlockedError();
  if (!(await retryTelegramSend(db, ctx.workspaceId, conversationId, messageId))) {
    if (!(await repos.messages.byId(conversationId, messageId))) throw await messageNotFound(db, ctx, conversationId);
    throw new AppError(409, 'not_failed', 'This message is not a failed Telegram reply');
  }
  const message = await repos.messages.byId(conversationId, messageId);
  if (!message) throw notFound();
  return toMessage(message);
}
