/**
 * Instagram direct messages (ADR-0028), step 2: what customers send to the Instagram account linked to a website's
 * Page. Meta's body is read here into the same shape as Messenger's, and stored by the same code, with the Instagram
 * account's ID where Messenger has the Page's, and the customer's Instagram-scoped ID (IGSID) where it has a PSID.
 *
 * Instagram sends things Messenger does not: story mentions and replies, shared posts, view-once media, and unsent
 * messages. Each becomes a message saying what it was, with Meta's link where there is one, rather than being dropped.
 */
import type { MessengerInbound, MessengerPageEvent } from './messenger-inbound';
import { MESSENGER_METADATA_PREFIX } from './messenger-outbound';

/** As for Messenger. Instagram's own limit is 1,000 bytes. */
const MAX_TEXT = 16_000;
const MEDIA_KINDS = ['image', 'video', 'audio', 'file'] as const;
/** Meta's link to a post or story: kept in the message, as it is all Meta gives. */
const MAX_LINK = 2048;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const id = (value: unknown, max = 256): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);
const digits = (value: unknown): string | null => (typeof value === 'string' && /^\d{1,32}$/.test(value) ? value : null);
const words = (value: unknown, max = MAX_TEXT): string => (typeof value === 'string' ? value.slice(0, max) : '');
const https = (value: unknown): string | null => {
  const link = id(value, MAX_LINK);
  return link && link.startsWith('https://') ? link : null;
};
const lines = (...parts: (string | null)[]) => parts.filter((part): part is string => Boolean(part)).join('\n');

/** One message per attachment, as for Messenger. */
function readAttachments(igsid: string, mid: string, text: string, attachments: unknown[]): MessengerInbound[] {
  const out: MessengerInbound[] = [];
  attachments.slice(0, 10).forEach((raw, index) => {
    const attachment = obj(raw);
    const type = id(attachment?.type, 64) ?? 'unknown';
    const payload = obj(attachment?.payload) ?? {};
    const part = index === 0 ? mid : `${mid}#${index + 1}`;
    const caption = index === 0 ? text : '';
    const url = https(payload.url);
    if (type === 'like_heart') {
      out.push({ psid: igsid, mid: part, content: caption ? `${caption}\n❤️` : '❤️' });
      return;
    }
    if ((MEDIA_KINDS as readonly string[]).includes(type) && url) {
      out.push({ psid: igsid, mid: part, content: caption, messenger: { media: { status: 'pending', url, kind: type, filename: null } } });
      return;
    }
    // A post or reel the customer shared, or a story that mentions the business: Meta gives only its link.
    if (type === 'share' || type === 'ig_reel' || type === 'reel' || type === 'story_mention') {
      const kind = type === 'story_mention' ? 'story_mention' : 'share';
      out.push({ psid: igsid, mid: part, content: lines(caption, words(payload.title, 500) || null, url), messenger: { unsupported: kind } });
      return;
    }
    // View-once media has no link at all. Anything else Meta adds later is said, not dropped.
    out.push({ psid: igsid, mid: part, content: caption, messenger: { unsupported: type === 'ephemeral' ? 'ephemeral' : type } });
  });
  return out;
}

/**
 * Everything in a webhook body that is a customer's message to this Instagram account, in order. Echoes, reads and
 * anything for another account are skipped here. Fields are read defensively, never trusted.
 */
export function readInstagramWebhook(accountId: string, body: unknown): MessengerInbound[] {
  const out: MessengerInbound[] = [];
  const root = obj(body);
  if (root?.object !== 'instagram') return out;
  for (const entry of list(root.entry)) {
    if (obj(entry)?.id !== accountId) continue;
    for (const raw of list(obj(entry)?.messaging)) {
      const event = obj(raw);
      const igsid = digits(obj(event?.sender)?.id);
      if (!event || !igsid || igsid === accountId || digits(obj(event.recipient)?.id) !== accountId) continue;
      const message = obj(event.message);
      if (message) {
        const mid = id(message.mid);
        if (!mid || message.is_echo === true) continue;
        // An unsent message keeps its own ID, so the line saying so needs another, or it would count as a repeat.
        if (message.is_deleted === true) {
          out.push({ psid: igsid, mid: `unsent:${mid}`, content: '', messenger: { unsupported: 'unsent' } });
          continue;
        }
        if (message.is_unsupported === true) {
          out.push({ psid: igsid, mid, content: '', messenger: { unsupported: 'unsupported' } });
          continue;
        }
        const text = words(message.text);
        const story = obj(obj(message.reply_to)?.story);
        if (story) {
          out.push({ psid: igsid, mid, content: lines(text || null, https(story.url)), messenger: { unsupported: 'story_reply' } });
          continue;
        }
        const attachments = list(message.attachments);
        if (attachments.length > 0) out.push(...readAttachments(igsid, mid, text, attachments));
        else if (text) out.push({ psid: igsid, mid, content: text });
        continue;
      }
      // An ice breaker or button the customer tapped: its title is what they chose.
      const postback = obj(event.postback);
      if (postback) {
        const mid = id(postback.mid);
        const title = words(postback.title, 500);
        if (mid && title) out.push({ psid: igsid, mid, content: title });
        continue;
      }
      const reaction = obj(event.reaction);
      if (reaction && reaction.action === 'react') {
        const mid = id(reaction.mid);
        const emoji = words(reaction.emoji, 32) || (reaction.reaction === 'love' ? '❤️' : '');
        if (mid && emoji) out.push({ psid: igsid, mid: `reaction:${mid}:${emoji}`, content: emoji, messenger: { unsupported: 'reaction' } });
      }
    }
  }
  return out;
}

/**
 * The business's side (ADR-0028 step 3): replies sent from the Instagram app or Meta Business Suite, shown as sent from
 * Instagram, and the customer's reads of OpenChat's replies. An echo of OpenChat's own reply carries its metadata, or
 * is found by its message ID when stored. Instagram sends no deliveries, and a read names the message read, not a
 * watermark: everything sent before the read's time counts as read.
 */
export function readInstagramPageEvents(accountId: string, body: unknown): MessengerPageEvent[] {
  const out: MessengerPageEvent[] = [];
  const root = obj(body);
  if (root?.object !== 'instagram') return out;
  for (const entry of list(root.entry)) {
    if (obj(entry)?.id !== accountId) continue;
    for (const raw of list(obj(entry)?.messaging)) {
      const event = obj(raw);
      if (!event) continue;
      const sender = digits(obj(event.sender)?.id);
      const recipient = digits(obj(event.recipient)?.id);
      const message = obj(event.message);
      if (message?.is_echo === true) {
        const mid = id(message.mid);
        if (sender !== accountId || !recipient || recipient === accountId || !mid || message.is_deleted === true) continue;
        if (typeof message.metadata === 'string' && message.metadata.startsWith(MESSENGER_METADATA_PREFIX)) continue;
        const attachments = list(message.attachments);
        const text = words(message.text);
        if (!text && attachments.length === 0) continue;
        out.push({ kind: 'echo', psid: recipient, mid, content: text, ...(attachments.length > 0 ? { unsupported: id(obj(attachments[0])?.type, 64) ?? 'unknown' } : {}) });
        continue;
      }
      const read = obj(event.read);
      if (!read || !sender || sender === accountId || recipient !== accountId) continue;
      const at = event.timestamp;
      const mid = id(read.mid);
      if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
      out.push({ kind: 'status', psid: sender, status: 'read', watermark: at, mids: mid ? [mid] : [] });
    }
  }
  return out;
}
