/**
 * Telegram as a channel of a website (ADR-0036): what customers send. Telegram's webhook body, one update, is read here
 * into messages, and stored by the caller after it has checked the secret. Files are not fetched in the webhook: the
 * message is stored at once, and a job fetches the file from Telegram into R2 and attaches it.
 *
 * Only private chats with a person are read. Groups and channels the bot was added to are dropped. Nothing a customer
 * sends is lost silently: what OpenChat cannot keep or show, such as a location or a poll, is a message that says so.
 */
import type { DataKeys } from '@openchat/auth';
import {
  attachTelegramMedia,
  failTelegramMedia,
  giveTelegramContactPhone,
  pendingTelegramMedia,
  receiveTelegramMemberChange,
  receiveTelegramMessage,
  telegramConnectionForWebsite,
  telegramCustomer,
  telegramMediaStorage,
  type Database,
  type TelegramConnectionWithSecrets,
  type TelegramMessageState,
  type TelegramUser,
} from '@openchat/database';
import { AppError, canonicalLanguage, fetchCheckingRedirects, readBodyUpTo } from '@openchat/shared';
import { ATTACHMENT_HEAD_BYTES, MAX_ATTACHMENT_BYTES, whatsappMediaFile } from './attachments';
import type { Fetcher } from './meta';
import { callTelegram, openTelegramSecret, TELEGRAM_API_BASE, TelegramApiError, telegramUnavailable } from './telegram';
import type { MediaStore } from './whatsapp-inbound';

/** As for a member's message. Telegram's own limit is 4,096 characters. */
const MAX_TEXT = 16_000;
/** A bot may download files up to 20 MB. */
export const TELEGRAM_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const words = (value: unknown, max = MAX_TEXT): string => (typeof value === 'string' ? value.slice(0, max) : '');
/** Telegram's IDs are integers up to 52 bits, which JSON carries exactly. */
const intId = (value: unknown): string | null => (typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null);
const text = (value: unknown, max: number): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);

export type TelegramInbound =
  | { kind: 'message'; user: TelegramUser; language?: string; key: string; content: string; telegram?: TelegramMessageState; sharedPhone?: string }
  | { kind: 'member'; userId: string; key: string; event: 'blocked' | 'unblocked' };

/** The sender of a private chat's update, if it is a person writing to the bot in their own chat. */
function person(from: unknown, chat: unknown): (TelegramUser & { language?: string }) | null {
  const sender = obj(from);
  const room = obj(chat);
  const userId = intId(sender?.id);
  if (!sender || !userId || sender.is_bot === true || room?.type !== 'private' || intId(room.id) !== userId) return null;
  const name = [words(sender.first_name, 100), words(sender.last_name, 100)].filter(Boolean).join(' ').trim().slice(0, 100);
  const username = typeof sender.username === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(sender.username) ? sender.username : null;
  const language = typeof sender.language_code === 'string' ? canonicalLanguage(sender.language_code) : null;
  return { userId, name, username, ...(language ? { language } : {}) };
}

/** Defaults where Telegram does not say, by what each kind always is. */
const MIME_DEFAULTS: Record<string, string> = { image: 'image/jpeg', voice: 'audio/ogg', video_note: 'video/mp4', animation: 'video/mp4', video: 'video/mp4', audio: 'audio/mpeg', sticker: 'image/webp' };

/** The file on a message, if it has one OpenChat may keep, or what to say about it. */
function readFile(message: Json): { telegram: TelegramMessageState; content?: string } | null {
  const photos = list(message.photo).map(obj).filter((p): p is Json => p !== null);
  let kind: string | null = null;
  let file: Json | null = null;
  if (photos.length > 0) {
    // The largest size Telegram made, which it lists last.
    file = photos.reduce((best, p) => ((Number(p.file_size) || 0) >= (Number(best.file_size) || 0) ? p : best), photos[photos.length - 1]!);
    kind = 'image';
  } else {
    for (const k of ['document', 'audio', 'voice', 'video', 'video_note', 'animation', 'sticker']) {
      const found = obj(message[k]);
      if (found) {
        kind = k;
        file = found;
        break;
      }
    }
  }
  if (!kind || !file) return null;
  // An animated or video sticker is shown as its emoji: OpenChat keeps no such files.
  if (kind === 'sticker' && (file.is_animated === true || file.is_video === true)) {
    return { telegram: { unsupported: 'sticker' }, content: words(file.emoji, 32) };
  }
  const fileId = text(file.file_id, 256);
  if (!fileId) return { telegram: { unsupported: kind } };
  const size = typeof file.file_size === 'number' && Number.isFinite(file.file_size) ? file.file_size : null;
  if (size !== null && size > TELEGRAM_DOWNLOAD_MAX_BYTES) return { telegram: { unsupported: 'large_file' } };
  const mimeType = text(file.mime_type, 255) ?? MIME_DEFAULTS[kind] ?? 'application/octet-stream';
  return { telegram: { media: { status: 'pending', fileId, kind, mimeType, filename: text(file.file_name, 255), size } } };
}

/** Kinds Telegram may send that OpenChat cannot show: said, never dropped. */
const UNSUPPORTED = ['location', 'venue', 'contact', 'poll', 'dice', 'game', 'story', 'invoice', 'giveaway', 'paid_media'] as const;

function readMessage(message: Json, edited: boolean): TelegramInbound | null {
  const user = person(message.from, message.chat);
  const messageId = intId(message.message_id);
  if (!user || !messageId) return null;
  const { language, ...who } = user;
  const base = { kind: 'message' as const, user: who, ...(language ? { language } : {}) };
  const caption = words(message.text) || words(message.caption);
  if (edited) {
    const date = intId(message.edit_date) ?? intId(message.date) ?? '0';
    return { ...base, key: `edit:${messageId}:${date}`, content: caption, telegram: { edited: true } };
  }
  const key = messageId;
  // Start, from the bot's button or a t.me link with a payload: the conversation begins, quietly.
  const start = /^\/start(?:@\w+)?(?:\s+(\S{1,64}))?\s*$/.exec(words(message.text));
  if (start) return { ...base, key, content: '', telegram: { started: true, ...(start[1] ? { start: start[1] } : {}) } };
  const file = readFile(message);
  if (file) return { ...base, key, content: file.content ? [caption, file.content].filter(Boolean).join('\n') : caption, telegram: file.telegram };
  const other = UNSUPPORTED.find((k) => obj(message[k]) !== null);
  if (other) {
    const card = obj(message.contact);
    // Their own card: the number goes on their contact.
    const own = other === 'contact' && card && intId(card.user_id) === who.userId ? text(card.phone_number, 32) : null;
    const phone = own ? `+${own.replace(/[^\d]/g, '')}` : null;
    return { ...base, key, content: caption, telegram: { unsupported: other }, ...(phone && phone.length > 4 ? { sharedPhone: phone } : {}) };
  }
  if (caption) return { ...base, key, content: caption };
  return { ...base, key, content: '', telegram: { unsupported: 'unsupported' } };
}

/** The new emoji in a reaction. Telegram sends the whole set each time, so only those not there before count. */
function readReaction(reaction: Json): TelegramInbound[] {
  const user = person(reaction.user, reaction.chat);
  const messageId = intId(reaction.message_id);
  if (!user || !messageId) return [];
  const { language, ...who } = user;
  const emoji = (value: unknown) =>
    list(value)
      .map(obj)
      .filter((r): r is Json => r?.type === 'emoji' && typeof r.emoji === 'string')
      .map((r) => words(r.emoji, 32));
  const before = new Set(emoji(reaction.old_reaction));
  return emoji(reaction.new_reaction)
    .filter((e) => e && !before.has(e))
    .map((e) => ({ kind: 'message' as const, user: who, ...(language ? { language } : {}), key: `reaction:${messageId}:${e}`, content: e, telegram: { reaction: true as const } }));
}

/** The customer blocked the bot ('kicked'), or started it again after blocking it. */
function readMemberChange(change: Json): TelegramInbound | null {
  const user = person(change.from, change.chat);
  if (!user) return null;
  const before = obj(change.old_chat_member)?.status;
  const after = obj(change.new_chat_member)?.status;
  const date = intId(change.date) ?? '0';
  if (after === 'kicked' && before !== 'kicked') return { kind: 'member', userId: user.userId, key: `member:${date}:blocked`, event: 'blocked' };
  if (before === 'kicked' && after === 'member') return { kind: 'member', userId: user.userId, key: `member:${date}:unblocked`, event: 'unblocked' };
  return null;
}

/**
 * What one update is, read defensively: anything malformed, from a bot, or from a group or channel, is nothing.
 * `ignored` says the update was of a kind OpenChat does not take, so that it can be counted.
 */
export function readTelegramUpdate(body: unknown): { items: TelegramInbound[]; ignored: boolean } {
  const update = obj(body);
  if (!update) return { items: [], ignored: true };
  const message = obj(update.message) ?? obj(update.edited_message);
  if (message) {
    const item = readMessage(message, obj(update.message) === null);
    return { items: item ? [item] : [], ignored: !item };
  }
  const reaction = obj(update.message_reaction);
  if (reaction) {
    const items = readReaction(reaction);
    return { items, ignored: items.length === 0 && person(reaction.user, reaction.chat) === null };
  }
  const change = obj(update.my_chat_member);
  if (change) {
    const item = readMemberChange(change);
    return { items: item ? [item] : [], ignored: person(change.from, change.chat) === null };
  }
  return { items: [], ignored: true };
}

export interface ReceivedTelegramUpdate {
  /** The conversations and messages written, for the outbox to dispatch now. */
  written: string[];
  /** Messages whose file is to be fetched. A repeat is included: the job does nothing if it is done. */
  media: string[];
  /** Messages dropped because the installation refused a new conversation, as Cloud's free allowance can. */
  refused: number;
  /** Nothing in it is for OpenChat: a group's message, or an update of another kind. */
  ignored: boolean;
}

/** Stores one update, whose secret was checked with this connection's. */
export async function receiveTelegramUpdate(db: Database, connection: TelegramConnectionWithSecrets, body: unknown): Promise<ReceivedTelegramUpdate> {
  const result: ReceivedTelegramUpdate = { written: [], media: [], refused: 0, ignored: false };
  const { items, ignored } = readTelegramUpdate(body);
  result.ignored = ignored;
  const bot = { workspaceId: connection.workspaceId, websiteId: connection.websiteId, botId: connection.botId };
  for (const item of items) {
    if (item.kind === 'member') {
      const stored = await receiveTelegramMemberChange(db, bot, item.userId, item);
      if (stored?.created) result.written.push(stored.conversationId, stored.messageId);
      continue;
    }
    const customer = await telegramCustomer(db, bot, item.user);
    if (item.sharedPhone) await giveTelegramContactPhone(db, bot.workspaceId, customer.contactId, item.sharedPhone);
    const stored = await receiveTelegramMessage(db, bot, customer, { key: item.key, content: item.content, telegram: item.telegram, language: item.language });
    // Dropped, and nobody is told (ADR-0045).
    if (stored.outcome === 'blocked') continue;
    if (stored.outcome === 'refused') {
      result.refused += 1;
      continue;
    }
    result.written.push(stored.conversationId, stored.messageId);
    if (item.telegram?.media) result.media.push(stored.messageId);
  }
  return result;
}

// ---------- Files ----------

export interface TelegramMediaDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  store: MediaStore;
}

/** After this, a file still failing to arrive is given up, and the message says so. */
export const TELEGRAM_MEDIA_GIVE_UP_MS = 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_NAMES: Record<string, string> = { image: 'photo', document: 'file', audio: 'audio', voice: 'voice', video: 'video', video_note: 'video', animation: 'animation', sticker: 'sticker' };

/**
 * Fetches a message's file from Telegram into R2 and attaches it: getFile names a path, which is downloaded with the
 * bot's token in its address. Safe to run twice. Throws to be retried; gives up after an hour, or at once for an answer
 * that will not change, such as a file too large or of a type OpenChat does not store.
 */
export async function fetchTelegramMedia(deps: TelegramMediaDeps, workspaceId: string, messageId: string, now = Date.now()): Promise<{ outcome: 'attached' | 'failed'; conversationId: string } | { outcome: 'nothing' }> {
  const pending = await pendingTelegramMedia(deps.db, workspaceId, messageId);
  if (!pending) return { outcome: 'nothing' };
  const done = (outcome: 'attached' | 'failed') => ({ outcome, conversationId: pending.conversationId });
  const fail = async () => ((await failTelegramMedia(deps.db, workspaceId, messageId)) ? done('failed') : { outcome: 'nothing' as const });
  const connection = await telegramConnectionForWebsite(deps.db, workspaceId, pending.websiteId);
  // The bot is gone, or another is connected: its files cannot be reached.
  if (!connection || !deps.keys) return fail();
  try {
    const token = await openTelegramSecret(deps.keys, connection, 'token');
    let path: string | null;
    try {
      const file = obj(await callTelegram(deps.fetcher, token, 'getFile', { file_id: pending.media.fileId }));
      path = text(file?.file_path, 1024);
    } catch (error) {
      // 400: the file is too big for a bot, or no longer exists. Neither changes.
      if (error instanceof TelegramApiError && error.code === 400) return fail();
      if (error instanceof TelegramApiError && error.code === 401) return fail();
      throw error;
    }
    if (!path || path.includes('..')) return fail();
    // A redirect may lead only to Telegram's own host, checked before it is asked.
    let fetched: Awaited<ReturnType<typeof fetchCheckingRedirects>>;
    try {
      fetched = await fetchCheckingRedirects(deps.fetcher, `${TELEGRAM_API_BASE}/file/bot${token}/${path.split('/').map(encodeURIComponent).join('/')}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }, (next) => next.origin === TELEGRAM_API_BASE);
    } catch {
      throw telegramUnavailable();
    }
    if (!fetched) return fail();
    const { response } = fetched;
    if (response.status === 429 || response.status >= 500) throw telegramUnavailable();
    if (!response.ok) return fail();
    // Read up to the limit, not whole: a server may send more than it declares, or declare nothing.
    const bytes = await readBodyUpTo(response, MAX_ATTACHMENT_BYTES);
    if (!bytes || bytes.byteLength === 0) return fail();
    // Telegram's file server calls everything application/octet-stream, so the type is the one the update gave, checked against the bytes.
    const name = pending.media.filename ?? path.split('/').pop() ?? DEFAULT_NAMES[pending.media.kind] ?? 'file';
    const file = whatsappMediaFile(pending.media.mimeType, name, bytes.subarray(0, ATTACHMENT_HEAD_BYTES));
    if (!file) return fail();
    const { attachmentId, storageKey } = await telegramMediaStorage(pending);
    await deps.store.put(storageKey, bytes, { httpMetadata: { contentType: file.contentType } });
    if (await attachTelegramMedia(deps.db, pending, { attachmentId, storageKey, ...file, size: bytes.byteLength })) return done('attached');
    await deps.store.delete(storageKey);
    return { outcome: 'nothing' };
  } catch (error) {
    if (now - pending.createdAt > TELEGRAM_MEDIA_GIVE_UP_MS) return fail();
    if (error instanceof TelegramApiError) throw new AppError(503, 'telegram_unavailable', 'Telegram refused just now');
    throw error;
  }
}
