/**
 * WhatsApp as a channel of a website (ADR-0026), step 2: what customers send. Meta's webhook body is read into
 * messages and identity changes here, and stored by the caller after it has checked the signature. A file is not
 * fetched in the webhook: the message is stored with its caption at once, and a job fetches the file from Meta into
 * R2 and attaches it.
 *
 * Nothing is lost silently: what OpenChat cannot keep, such as a file of a type it does not store, or cannot show,
 * such as an order, is a message that says so, to be read in WhatsApp.
 */
import type { DataKeys } from '@openchat/auth';
import {
  applyWhatsAppStatus,
  attachWhatsAppMedia,
  changeWhatsAppIdentity,
  failWhatsAppMedia,
  findWhatsAppConnectionByNumber,
  pendingWhatsAppMedia,
  receiveWhatsAppMessage,
  whatsappConnectionForWebsite,
  whatsappCustomer,
  whatsappMediaStorage,
  type Database,
  type WhatsAppConnectionWithSecrets,
  type WhatsAppMediaRef,
  type WhatsAppNumberRef,
  type WhatsAppReceiveResult,
  type WhatsAppSender,
} from '@openchat/database';
import { AppError, fetchCheckingRedirects, readBodyUpTo } from '@openchat/shared';
import { ATTACHMENT_HEAD_BYTES, MAX_ATTACHMENT_BYTES, whatsappMediaFile } from './attachments';
import { sameText, type Fetcher } from './meta';
import { graph, openWhatsAppSecret } from './whatsapp';

/** As for a member's message. WhatsApp's own limit is 4,096 characters. */
const MAX_TEXT = 16_000;
const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'] as const;

export type WhatsAppInbound =
  | {
      kind: 'message';
      /** The number it was sent to, which picks the connection. */
      phoneNumberId: string;
      sender: WhatsAppSender;
      wamid: string;
      content: string;
      whatsapp?: { media?: WhatsAppMediaRef; unsupported?: string };
    }
  | { kind: 'identity_changed'; phoneNumberId: string; from: { userId: string | null; waId: string | null }; to: { userId: string | null; waId: string | null } }
  /** Meta's news of a part of a reply (step 3), with its error code when it failed. */
  | { kind: 'status'; phoneNumberId: string; wamid: string; status: 'sent' | 'delivered' | 'read' | 'failed'; errorCode: number | null };

const STATUSES = ['sent', 'delivered', 'read', 'failed'] as const;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const id = (value: unknown, max = 256): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);
const digits = (value: unknown): string | null => (typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : null);
const words = (value: unknown, max = MAX_TEXT): string => (typeof value === 'string' ? value.slice(0, max) : '');
const coordinate = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** A shared place, with a link to a map, so that a member can see it without WhatsApp. */
function location(value: Json): string {
  const lat = coordinate(value.latitude);
  const lng = coordinate(value.longitude);
  const lines = [words(value.name, 500), words(value.address, 1000), lat !== null && lng !== null ? `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}` : ''];
  return `📍 ${lines.filter(Boolean).join('\n')}`;
}

/** Shared contact cards: each name, with its numbers and addresses. */
function contactCards(value: unknown[]): string {
  return value
    .map(obj)
    .filter((card): card is Json => card !== null)
    .slice(0, 20)
    .map((card) => {
      const name = words(obj(card.name)?.formatted_name, 200);
      const phones = list(card.phones).map((p) => words(obj(p)?.phone, 50));
      const emails = list(card.emails).map((e) => words(obj(e)?.email, 254));
      return `👤 ${[name, ...phones, ...emails].filter(Boolean).join('\n')}`;
    })
    .join('\n\n');
}

/** The message's text, and what goes in its metadata, by WhatsApp's type. Null for something that is not a message here. */
function readMessage(message: Json): Pick<Extract<WhatsAppInbound, { kind: 'message' }>, 'content' | 'whatsapp'> | null {
  const type = id(message.type, 64) ?? 'unknown';
  const body = obj(message[type]) ?? {};
  switch (type) {
    case 'text':
      return { content: words(body.body) };
    case 'button':
      return { content: words(body.text) };
    case 'interactive': {
      const reply = obj(body.button_reply) ?? obj(body.list_reply);
      if (reply) return { content: [words(reply.title, 200), words(reply.description, 500)].filter(Boolean).join('\n') };
      return { content: '', whatsapp: { unsupported: id(body.type, 64) ?? 'interactive' } };
    }
    case 'location':
      return { content: location(body) };
    case 'contacts':
      return { content: contactCards(list(message.contacts)) };
    case 'reaction': {
      const emoji = words(body.emoji, 32);
      // An empty emoji takes a reaction away, which is not worth a message.
      return emoji ? { content: emoji, whatsapp: { unsupported: 'reaction' } } : null;
    }
    default: {
      if ((MEDIA_KINDS as readonly string[]).includes(type)) {
        const mediaId = id(body.id);
        const caption = words(body.caption);
        if (!mediaId) return { content: caption, whatsapp: { unsupported: type } };
        return {
          content: caption,
          whatsapp: { media: { status: 'pending', id: mediaId, kind: type, mimeType: id(body.mime_type, 200), filename: id(body.filename, 255) } },
        };
      }
      // Orders, polls, and anything Meta adds later: said, not dropped.
      return { content: '', whatsapp: { unsupported: type } };
    }
  }
}

/**
 * Everything in a webhook body that is for the inbox, in order: messages, identity changes and the statuses of
 * replies. Fields are read defensively: anything malformed is skipped, never trusted.
 */
export function readWhatsAppWebhook(body: unknown): WhatsAppInbound[] {
  const out: WhatsAppInbound[] = [];
  for (const entry of list(obj(body)?.entry)) {
    for (const change of list(obj(entry)?.changes)) {
      const value = obj(obj(change)?.value);
      if (obj(change)?.field !== 'messages' || !value) continue;
      const phoneNumberId = digits(obj(value.metadata)?.phone_number_id);
      if (!phoneNumberId) continue;
      for (const raw of list(value.statuses)) {
        const item = obj(raw);
        const wamid = id(item?.id);
        const status = STATUSES.find((s) => s === item?.status);
        if (!item || !wamid || !status) continue;
        const code = obj(list(item.errors)[0])?.code;
        out.push({ kind: 'status', phoneNumberId, wamid, status, errorCode: typeof code === 'number' && Number.isInteger(code) ? code : null });
      }
      const contacts = list(value.contacts).map(obj).filter((c): c is Json => c !== null);
      for (const raw of list(value.messages)) {
        const message = obj(raw);
        if (!message) continue;
        const waId = digits(message.from);
        const userId = id(message.from_user_id, 128);
        if (message.type === 'system') {
          const system = obj(message.system) ?? {};
          const newUser = id(system.user_id, 128);
          const previousUser = id(system.previous_user_id, 128);
          const newWa = digits(system.wa_id) ?? digits(system.new_wa_id);
          if (previousUser && newUser) out.push({ kind: 'identity_changed', phoneNumberId, from: { userId: previousUser, waId: null }, to: { userId: newUser, waId: null } });
          else if (newWa && (waId || userId)) out.push({ kind: 'identity_changed', phoneNumberId, from: { userId, waId }, to: { userId: null, waId: newWa } });
          continue;
        }
        const wamid = id(message.id);
        if (!wamid || (!waId && !userId)) continue;
        const contact = contacts.find((c) => (userId && c.user_id === userId) || (waId && c.wa_id === waId)) ?? (contacts.length === 1 ? contacts[0] : undefined);
        const read = readMessage(message);
        if (!read) continue;
        out.push({
          kind: 'message',
          phoneNumberId,
          sender: { userId: userId ?? id(contact?.user_id, 128), waId: waId ?? digits(contact?.wa_id), profileName: words(obj(contact?.profile)?.name, 200) || null },
          wamid,
          content: read.content,
          ...(read.whatsapp ? { whatsapp: read.whatsapp } : {}),
        });
      }
    }
  }
  return out;
}

/** Stores one item for a number. Null for an identity change, which writes no message. */
export async function storeWhatsAppInbound(db: Database, number: WhatsAppNumberRef, item: Exclude<WhatsAppInbound, { kind: 'status' }>): Promise<WhatsAppReceiveResult | null> {
  if (item.kind === 'identity_changed') {
    await changeWhatsAppIdentity(db, number, item.from, item.to);
    return null;
  }
  const customer = await whatsappCustomer(db, number, item.sender);
  return receiveWhatsAppMessage(db, number, customer, { wamid: item.wamid, content: item.content, whatsapp: item.whatsapp });
}

export interface ReceivedWebhook {
  /** By workspace: the conversations and messages written, for the outbox to dispatch now. */
  written: Map<string, string[]>;
  /** Messages whose file is to be fetched, by workspace. A repeat is included: the job does nothing if it is done. */
  media: { workspaceId: string; messageId: string }[];
  /** Replies whose delivery Meta's statuses changed, for members to hear. */
  updated: { workspaceId: string; conversationId: string; messageId: string }[];
  /** Messages dropped because the installation refused a new conversation, or no enabled connection has the number. */
  refused: number;
  /** Who wrote the refused messages, through which number: the installation may tell them (WHATSAPP_REFUSED_REPLY). */
  refusedCustomers: { connection: WhatsAppConnectionWithSecrets; sender: WhatsAppSender }[];
  skipped: number;
}

/**
 * Stores everything in a webhook body whose signature was checked with this connection's app secret. A Meta app can
 * carry several numbers, and sends all their events to the one address it has: an item for another number is stored
 * for that number's connection only if it is on and has the same app secret, so the signature covers it too.
 */
export async function receiveWhatsAppWebhook(db: Database, keys: DataKeys, connection: WhatsAppConnectionWithSecrets, body: unknown): Promise<ReceivedWebhook> {
  const result: ReceivedWebhook = { written: new Map(), media: [], updated: [], refused: 0, refusedCustomers: [], skipped: 0 };
  const appSecret = await openWhatsAppSecret(keys, connection, 'appSecret');
  const numbers = new Map<string, WhatsAppConnectionWithSecrets | null>([[connection.phoneNumberId, connection]]);
  const numberFor = async (phoneNumberId: string) => {
    if (!numbers.has(phoneNumberId)) {
      const other = await findWhatsAppConnectionByNumber(db, phoneNumberId);
      numbers.set(phoneNumberId, other && other.enabled && (await sameText(await openWhatsAppSecret(keys, other, 'appSecret'), appSecret)) ? other : null);
    }
    return numbers.get(phoneNumberId) ?? null;
  };
  for (const item of readWhatsAppWebhook(body)) {
    const target = await numberFor(item.phoneNumberId);
    if (!target) {
      result.skipped += 1;
      continue;
    }
    if (item.kind === 'status') {
      const changed = await applyWhatsAppStatus(db, target.workspaceId, item.wamid, item.status, item.errorCode);
      if (changed) result.updated.push({ workspaceId: target.workspaceId, ...changed });
      continue;
    }
    const stored = await storeWhatsAppInbound(db, target, item);
    if (!stored) continue;
    // Dropped, and nobody is told (ADR-0045).
    if (stored.outcome === 'blocked') continue;
    if (stored.outcome === 'refused') {
      result.refused += 1;
      if (item.kind === 'message') result.refusedCustomers.push({ connection: target, sender: item.sender });
      continue;
    }
    const ids = result.written.get(target.workspaceId) ?? [];
    ids.push(stored.conversationId, stored.messageId);
    result.written.set(target.workspaceId, ids);
    if (item.kind === 'message' && item.whatsapp?.media) result.media.push({ workspaceId: target.workspaceId, messageId: stored.messageId });
  }
  return result;
}

// ---------- Files ----------

/** Where files go. R2's put and delete, as much as this needs. */
export interface MediaStore {
  put(key: string, value: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
  delete(key: string): Promise<void>;
}

export interface WhatsAppMediaDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  store: MediaStore;
}

/** After this, a file still failing to arrive is given up, and the message says so. */
export const WHATSAPP_MEDIA_GIVE_UP_MS = 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Meta's media links. Anything else is not followed with the business's token. */
const MEDIA_HOST = /(^|\.)(fbsbx\.com|facebook\.com|whatsapp\.net|fbcdn\.net)$/;

const DEFAULT_NAMES: Record<string, string> = { image: 'photo', video: 'video', audio: 'audio', document: 'document', sticker: 'sticker' };

/** Meta could not be reached or was busy: worth another try. */
const tryAgain = () => new AppError(503, 'whatsapp_unavailable', 'Meta could not be reached just now');

/**
 * Fetches a message's file from Meta into R2 and attaches it. Safe to run twice: the file's ID and key come from the
 * message, and only a message still waiting takes it. Throws to be retried; gives up after an hour, or at once for an
 * answer that will not change, such as a file too large.
 */
export async function fetchWhatsAppMedia(deps: WhatsAppMediaDeps, workspaceId: string, messageId: string, now = Date.now()): Promise<{ outcome: 'attached' | 'failed'; conversationId: string } | { outcome: 'nothing' }> {
  const pending = await pendingWhatsAppMedia(deps.db, workspaceId, messageId);
  if (!pending) return { outcome: 'nothing' };
  const done = (outcome: 'attached' | 'failed') => ({ outcome, conversationId: pending.conversationId });
  const fail = async () => (await failWhatsAppMedia(deps.db, workspaceId, messageId)) ? done('failed') : { outcome: 'nothing' as const };
  const connection = await whatsappConnectionForWebsite(deps.db, workspaceId, pending.websiteId);
  if (!connection || !deps.keys) return fail();
  try {
    const token = await openWhatsAppSecret(deps.keys, connection, 'accessToken');
    const info = obj(await graph(deps.fetcher, token, encodeURIComponent(pending.media.id))) ?? {};
    const url = id(info.url, 4096);
    const mimeType = id(info.mime_type, 200) ?? pending.media.mimeType;
    const declared = typeof info.file_size === 'number' ? info.file_size : null;
    if (!url || !mimeType || (declared !== null && declared > MAX_ATTACHMENT_BYTES)) return fail();
    const link = new URL(url);
    if (link.protocol !== 'https:' || !MEDIA_HOST.test(link.hostname)) return fail();

    // Each redirect is checked before it is asked, and the token goes to Meta's first host only.
    let fetched: Awaited<ReturnType<typeof fetchCheckingRedirects>>;
    try {
      fetched = await fetchCheckingRedirects(deps.fetcher, link.href, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }, (next) => next.protocol === 'https:' && MEDIA_HOST.test(next.hostname));
    } catch {
      throw tryAgain();
    }
    if (!fetched) return fail();
    const { response } = fetched;
    if (response.status === 429 || response.status >= 500) throw tryAgain();
    if (!response.ok) return fail();
    // Read up to the limit, not whole: a server may send more than it declares, or declare nothing.
    const bytes = await readBodyUpTo(response, MAX_ATTACHMENT_BYTES);
    if (!bytes || bytes.byteLength === 0) return fail();

    const file = whatsappMediaFile(mimeType, pending.media.filename ?? DEFAULT_NAMES[pending.media.kind] ?? 'file', bytes.subarray(0, ATTACHMENT_HEAD_BYTES));
    if (!file) return fail();
    const { attachmentId, storageKey } = await whatsappMediaStorage(pending);
    await deps.store.put(storageKey, bytes, { httpMetadata: { contentType: file.contentType } });
    if (await attachWhatsAppMedia(deps.db, pending, { attachmentId, storageKey, ...file, size: bytes.byteLength })) return done('attached');
    // The message went while this ran, as by erasure. The file goes too.
    await deps.store.delete(storageKey);
    return { outcome: 'nothing' };
  } catch (error) {
    // A token Meta refuses, or a file it no longer has, will not change by waiting.
    if (error instanceof AppError && error.status < 500) return fail();
    if (now - pending.createdAt > WHATSAPP_MEDIA_GIVE_UP_MS) return fail();
    throw error;
  }
}
