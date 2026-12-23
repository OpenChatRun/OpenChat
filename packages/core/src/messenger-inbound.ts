/**
 * Facebook Messenger as a channel of a website (ADR-0027), step 2: what customers send. Meta's webhook body is read
 * into messages here, and stored by the caller after it has checked the signature. Files are not fetched in the
 * webhook: the message is stored at once, and a job fetches the file from Meta's CDN into R2 and attaches it. Another
 * job asks Meta for a new customer's name.
 *
 * Nothing is lost silently: what OpenChat cannot keep or show, such as a reaction or a template, is a message that
 * says so, to be seen in Messenger.
 *
 * Step 3 adds what Meta says about the Page's side: echoes of replies sent from elsewhere, such as Meta Business Suite,
 * which are shown as sent from Messenger, and deliveries and reads of OpenChat's own replies.
 */
import type { DataKeys } from '@openchat/auth';
import {
  applyChannelStatus,
  applyMessengerWatermark,
  attachMessengerMedia,
  isMessengerSent,
  receiveMessengerEcho,
  failMessengerMedia,
  messengerConnectionForWebsite,
  messengerCustomer,
  messengerMediaStorage,
  messengerProfileTarget,
  nameMessengerContact,
  pendingMessengerMedia,
  receiveMessengerMessage,
  type Database,
  type MessengerConnectionWithSecrets,
  type MessengerMediaRef,
} from '@openchat/database';
import { AppError, fetchCheckingRedirects, readBodyUpTo } from '@openchat/shared';
import { ATTACHMENT_HEAD_BYTES, MAX_ATTACHMENT_BYTES, whatsappMediaFile } from './attachments';
import { type Fetcher } from './meta';
import { messengerGraph, openMessengerSecret } from './messenger';
import { MESSENGER_METADATA_PREFIX } from './messenger-outbound';
import { readInstagramPageEvents, readInstagramWebhook } from './instagram-inbound';
import type { MediaStore } from './whatsapp-inbound';

/** As for a member's message. Messenger's own limit is 2,000 characters. */
const MAX_TEXT = 16_000;
/** Meta's own "like" stickers, the thumbs-up button. Shown as the emoji, not fetched as a picture. */
const LIKE_STICKERS = new Set(['369239263222822', '369239343222814', '369239383222810']);
const MEDIA_KINDS = ['image', 'video', 'audio', 'file'] as const;

export interface MessengerInbound {
  /** The customer's page-scoped ID. */
  psid: string;
  /** Meta's message ID, the idempotency key. A second file of the same message gets `#2`, and so on. */
  mid: string;
  content: string;
  messenger?: { media?: MessengerMediaRef; unsupported?: string };
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const id = (value: unknown, max = 256): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);
const digits = (value: unknown): string | null => (typeof value === 'string' && /^\d{1,32}$/.test(value) ? value : null);
const words = (value: unknown, max = MAX_TEXT): string => (typeof value === 'string' ? value.slice(0, max) : '');

/** The file's name, from the last part of its link, which Meta keeps for documents. */
function nameFromUrl(url: string): string | null {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    return last.length > 0 && last.length <= 255 ? last : null;
  } catch {
    return null;
  }
}

/** One message per file: Messenger can carry several in one, and a message holds one file here. */
function readAttachments(psid: string, mid: string, text: string, attachments: unknown[]): MessengerInbound[] {
  const out: MessengerInbound[] = [];
  attachments.slice(0, 10).forEach((raw, index) => {
    const attachment = obj(raw);
    const type = id(attachment?.type, 64) ?? 'unknown';
    const payload = obj(attachment?.payload) ?? {};
    const part = index === 0 ? mid : `${mid}#${index + 1}`;
    const caption = index === 0 ? text : '';
    // Meta sends a sticker's ID as a number.
    const sticker = digits(typeof payload.sticker_id === 'number' ? String(payload.sticker_id) : payload.sticker_id);
    if (sticker && LIKE_STICKERS.has(sticker)) {
      out.push({ psid, mid: part, content: caption ? `${caption}\n👍` : '👍' });
      return;
    }
    const url = id(payload.url, 4096);
    if ((MEDIA_KINDS as readonly string[]).includes(type) && url) {
      out.push({
        psid,
        mid: part,
        content: caption,
        messenger: {
          media: {
            status: 'pending',
            url,
            kind: sticker ? 'sticker' : type,
            filename: type === 'file' ? nameFromUrl(url) : null,
          },
        },
      });
      return;
    }
    // A link preview ('fallback') is its link. A template, a location, or anything Meta adds later: said, not dropped.
    if (type === 'fallback' && url) {
      out.push({
        psid,
        mid: part,
        content: [caption, words(payload.title, 500), url].filter(Boolean).join('\n'),
      });
      return;
    }
    out.push({ psid, mid: part, content: caption, messenger: { unsupported: type } });
  });
  return out;
}

/**
 * Everything in a webhook body that is a customer's message to this Page, in order. Fields are read defensively:
 * anything malformed, or for another Page, is skipped, never trusted.
 */
export function readMessengerWebhook(pageId: string, body: unknown): MessengerInbound[] {
  const out: MessengerInbound[] = [];
  const root = obj(body);
  if (root?.object !== 'page') return out;
  for (const entry of list(root.entry)) {
    if (obj(entry)?.id !== pageId) continue;
    for (const raw of list(obj(entry)?.messaging)) {
      const event = obj(raw);
      const psid = digits(obj(event?.sender)?.id);
      if (!event || !psid || psid === pageId || digits(obj(event.recipient)?.id) !== pageId) continue;
      const message = obj(event.message);
      if (message) {
        const mid = id(message.mid);
        if (!mid || message.is_echo === true) continue;
        const text = words(message.text);
        const attachments = list(message.attachments);
        if (attachments.length > 0) out.push(...readAttachments(psid, mid, text, attachments));
        else if (text) out.push({ psid, mid, content: text });
        continue;
      }
      // A button the customer tapped, such as "Get started": its title is what they chose.
      const postback = obj(event.postback);
      if (postback) {
        const mid = id(postback.mid);
        const title = words(postback.title, 500);
        if (mid && title) out.push({ psid, mid, content: title });
        continue;
      }
      const reaction = obj(event.reaction);
      if (reaction && reaction.action === 'react') {
        const mid = id(reaction.mid);
        const emoji = words(reaction.emoji, 32);
        // Keyed by the message reacted to and the emoji, so that a repeat writes nothing twice.
        if (mid && emoji)
          out.push({
            psid,
            mid: `reaction:${mid}:${emoji}`,
            content: emoji,
            messenger: { unsupported: 'reaction' },
          });
      }
    }
  }
  return out;
}

/** What the Page's side of a conversation is told: a reply sent from elsewhere, or a delivery or read of OpenChat's. */
export type MessengerPageEvent =
  | { kind: 'echo'; psid: string; mid: string; content: string; unsupported?: string }
  | { kind: 'status'; psid: string; status: 'delivered' | 'read'; watermark: number; mids: string[] };

/**
 * Echoes, deliveries and reads in a webhook body, in order. An echo of a reply OpenChat sent, which carries its
 * metadata, is left out here; one that lost it is found by its message ID when stored.
 */
export function readMessengerPageEvents(pageId: string, body: unknown): MessengerPageEvent[] {
  const out: MessengerPageEvent[] = [];
  const root = obj(body);
  if (root?.object !== 'page') return out;
  for (const entry of list(root.entry)) {
    if (obj(entry)?.id !== pageId) continue;
    for (const raw of list(obj(entry)?.messaging)) {
      const event = obj(raw);
      if (!event) continue;
      const sender = digits(obj(event.sender)?.id);
      const recipient = digits(obj(event.recipient)?.id);
      const message = obj(event.message);
      if (message?.is_echo === true) {
        const mid = id(message.mid);
        if (sender !== pageId || !recipient || recipient === pageId || !mid) continue;
        if (typeof message.metadata === 'string' && message.metadata.startsWith(MESSENGER_METADATA_PREFIX)) continue;
        const attachments = list(message.attachments);
        const text = words(message.text);
        const kind = id(obj(attachments[0])?.type, 64);
        if (!text && attachments.length === 0) continue;
        out.push({ kind: 'echo', psid: recipient, mid, content: text, ...(attachments.length > 0 ? { unsupported: kind ?? 'unknown' } : {}) });
        continue;
      }
      if (!sender || sender === pageId || recipient !== pageId) continue;
      for (const status of ['delivery', 'read'] as const) {
        const receipt = obj(event[status]);
        const watermark = receipt?.watermark;
        if (!receipt || typeof watermark !== 'number' || !Number.isFinite(watermark) || watermark <= 0) continue;
        const mids = list(receipt.mids)
          .map((m) => id(m))
          .filter((m): m is string => m !== null)
          .slice(0, 100);
        out.push({ kind: 'status', psid: sender, status: status === 'delivery' ? 'delivered' : 'read', watermark, mids });
      }
    }
  }
  return out;
}

export interface ReceivedMessengerWebhook {
  /** By workspace: the conversations and messages written, for the outbox to dispatch now. */
  written: Map<string, string[]>;
  /** Messages whose file is to be fetched. A repeat is included: the job does nothing if it is done. */
  media: { workspaceId: string; messageId: string }[];
  /** New customers whose name is to be asked of Meta. */
  profiles: { workspaceId: string; identityId: string }[];
  /** Messages dropped because the installation refused a new conversation, as Cloud's free allowance can. */
  refused: number;
  /** Replies whose delivery Meta's deliveries and reads changed, for members to hear. */
  updated: { workspaceId: string; conversationId: string; messageId: string }[];
}

/**
 * Stores everything in a webhook body whose signature was checked with this connection's app secret: the Page's
 * Messenger, or its linked Instagram account's direct messages (ADR-0028) while Instagram is on. `ignored` is true for
 * an Instagram body OpenChat does not take: for another account, or while Instagram is off.
 */
export async function receiveMessengerWebhook(db: Database, connection: MessengerConnectionWithSecrets, body: unknown): Promise<ReceivedMessengerWebhook & { ignored?: true }> {
  const result: ReceivedMessengerWebhook = { written: new Map(), media: [], profiles: [], refused: 0, updated: [] };
  const instagram = obj(body)?.object === 'instagram';
  const account = connection.instagram;
  if (instagram && !account?.enabled) return { ...result, ignored: true };
  const page = {
    workspaceId: connection.workspaceId,
    websiteId: connection.websiteId,
    pageId: instagram && account ? account.accountId : connection.pageId,
    channel: instagram ? ('instagram' as const) : ('messenger' as const),
  };
  const items = instagram ? readInstagramWebhook(page.pageId, body) : readMessengerWebhook(connection.pageId, body);
  for (const item of items) {
    const customer = await messengerCustomer(db, page, item.psid);
    if (customer.created) result.profiles.push({ workspaceId: page.workspaceId, identityId: customer.identityId });
    const stored = await receiveMessengerMessage(db, page, customer, {
      mid: item.mid,
      content: item.content,
      messenger: item.messenger,
    });
    // Dropped, and nobody is told (ADR-0045).
    if (stored.outcome === 'blocked') continue;
    if (stored.outcome === 'refused') {
      result.refused += 1;
      continue;
    }
    const ids = result.written.get(page.workspaceId) ?? [];
    ids.push(stored.conversationId, stored.messageId);
    result.written.set(page.workspaceId, ids);
    if (item.messenger?.media) result.media.push({ workspaceId: page.workspaceId, messageId: stored.messageId });
  }
  const w = page.workspaceId;
  for (const event of instagram ? readInstagramPageEvents(page.pageId, body) : readMessengerPageEvents(connection.pageId, body)) {
    if (event.kind === 'echo') {
      if (await isMessengerSent(db, w, event.mid)) continue;
      const stored = await receiveMessengerEcho(db, page, event.psid, event);
      if (!stored?.created) continue;
      const ids = result.written.get(w) ?? [];
      ids.push(stored.conversationId, stored.messageId);
      result.written.set(w, ids);
      continue;
    }
    const changed = new Map<string, { workspaceId: string; conversationId: string; messageId: string }>();
    for (const mid of event.mids) {
      const moved = await applyChannelStatus(db, 'messenger', w, mid, event.status, null);
      if (moved) changed.set(moved.messageId, { workspaceId: w, ...moved });
    }
    for (const moved of await applyMessengerWatermark(db, page, event.psid, event.status, event.watermark)) changed.set(moved.messageId, { workspaceId: w, ...moved });
    result.updated.push(...changed.values());
  }
  return result;
}

// ---------- The customer's name ----------

export interface MessengerJobDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
}

/**
 * Asks Meta for a new customer's first and last name, and names their contact if it still has none. Needs the Meta
 * app's "Business Asset User Profile Access". A name Meta refuses to give is not worth retrying: the contact stays
 * unnamed, as a website visitor who gave no name does. On Instagram (ADR-0028), the name they chose, else @username.
 */
export async function fetchMessengerProfile(deps: MessengerJobDeps, workspaceId: string, identityId: string): Promise<'named' | 'nothing'> {
  const target = await messengerProfileTarget(deps.db, workspaceId, identityId);
  if (!target || !deps.keys) return 'nothing';
  const connection = await messengerConnectionForWebsite(deps.db, workspaceId, target.websiteId);
  const instagram = target.channel === 'instagram';
  if (!connection || (instagram ? connection.instagram?.accountId : connection.pageId) !== target.pageId) return 'nothing';
  try {
    const token = await openMessengerSecret(deps.keys, connection, 'accessToken');
    const fields = instagram ? 'name,username' : 'first_name,last_name';
    const profile = obj(await messengerGraph(deps.fetcher, token, `${encodeURIComponent(target.psid)}?fields=${fields}`)) ?? {};
    const username = words(profile.username, 100).trim();
    const name = instagram
      ? words(profile.name, 100).trim() || (username ? `@${username}` : '')
      : [words(profile.first_name, 100), words(profile.last_name, 100)].filter(Boolean).join(' ').trim();
    if (!name) return 'nothing';
    return (await nameMessengerContact(deps.db, workspaceId, target.contactId, name)) ? 'named' : 'nothing';
  } catch (error) {
    if (error instanceof AppError && error.status < 500) return 'nothing';
    throw error;
  }
}

// ---------- Files ----------

export interface MessengerMediaDeps extends MessengerJobDeps {
  store: MediaStore;
}

/** After this, a file still failing to arrive is given up, and the message says so. */
export const MESSENGER_MEDIA_GIVE_UP_MS = 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Meta's CDN, Instagram's included. Anything else is not followed. */
const MEDIA_HOST = /(^|\.)(fbcdn\.net|fbsbx\.com|facebook\.com|cdninstagram\.com)$/;
const DEFAULT_NAMES: Record<string, string> = {
  image: 'photo',
  video: 'video',
  audio: 'audio',
  file: 'file',
  sticker: 'sticker',
};
const tryAgain = () => new AppError(503, 'messenger_unavailable', 'Meta could not be reached just now');

/**
 * Fetches a message's file from Meta's CDN into R2 and attaches it. The link is signed by Meta and needs no token.
 * Safe to run twice, as for WhatsApp. Throws to be retried; gives up after an hour, or at once for an answer that will
 * not change, such as a file too large or of a type OpenChat does not store.
 */
export async function fetchMessengerMedia(deps: MessengerMediaDeps, workspaceId: string, messageId: string, now = Date.now()): Promise<{ outcome: 'attached' | 'failed'; conversationId: string } | { outcome: 'nothing' }> {
  const pending = await pendingMessengerMedia(deps.db, workspaceId, messageId);
  if (!pending) return { outcome: 'nothing' };
  const done = (outcome: 'attached' | 'failed') => ({ outcome, conversationId: pending.conversationId });
  const fail = async () => ((await failMessengerMedia(deps.db, workspaceId, messageId)) ? done('failed') : { outcome: 'nothing' as const });
  let link: URL;
  try {
    link = new URL(pending.media.url);
  } catch {
    return fail();
  }
  if (link.protocol !== 'https:' || !MEDIA_HOST.test(link.hostname)) return fail();
  try {
    // Each redirect is checked before it is asked: a link may only lead to Meta's own hosts.
    let fetched: Awaited<ReturnType<typeof fetchCheckingRedirects>>;
    try {
      fetched = await fetchCheckingRedirects(
        deps.fetcher,
        link.href,
        {
          // Without one, Instagram's CDN redirects to an "unsupported browser" page, found on real Cloudflare (ADR-0028).
          headers: { 'user-agent': 'OpenChat' },
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        },
        (next) => next.protocol === 'https:' && MEDIA_HOST.test(next.hostname),
      );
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
    const mimeType = response.headers.get('content-type');
    if (!mimeType) return fail();
    const file = whatsappMediaFile(mimeType, pending.media.filename ?? DEFAULT_NAMES[pending.media.kind] ?? 'file', bytes.subarray(0, ATTACHMENT_HEAD_BYTES));
    if (!file) return fail();
    const { attachmentId, storageKey } = await messengerMediaStorage(pending);
    await deps.store.put(storageKey, bytes, { httpMetadata: { contentType: file.contentType } });
    if (
      await attachMessengerMedia(deps.db, pending, {
        attachmentId,
        storageKey,
        ...file,
        size: bytes.byteLength,
      })
    )
      return done('attached');
    await deps.store.delete(storageKey);
    return { outcome: 'nothing' };
  } catch (error) {
    if (now - pending.createdAt > MESSENGER_MEDIA_GIVE_UP_MS) return fail();
    throw error;
  }
}
