/**
 * What arrives from a Telegram bot (ADR-0036): customers, their conversations and their messages. Telegram's webhook
 * has no signed-in user, so these take the connection it named, whose secret the caller has already checked.
 *
 * Telegram delivers at least once, so every write converges: a customer's identity and contact have IDs derived from
 * the bot and their user ID, and a message's ID in the chat is its client message ID.
 */
import { deterministicId, newId } from '@openchat/shared';
import { attachChannelMedia, channelMediaStorage, failChannelMedia, pendingChannelMedia, type ChannelMediaFile, type PendingChannelMedia } from './channel-media';
import { receiveChannelMessage, type ChannelReceiveResult } from './channel-inbound';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';

export interface TelegramBotRef {
  workspaceId: string;
  websiteId: string;
  /** Telegram's ID for the bot. Identities hang from it, so they outlive a connection. */
  botId: string;
}

export interface TelegramUser {
  userId: string;
  /** First and last name, as Telegram gave them. */
  name: string;
  username: string | null;
}

export interface TelegramCustomer {
  identityId: string;
  contactId: string;
  created: boolean;
}

/** A file on a Telegram message, still at Telegram. Kept in the message's metadata until it is fetched. */
export interface TelegramMediaRef {
  status: 'pending' | 'failed';
  /** Telegram's file ID, which getFile turns into a download path. It stays on the server. */
  fileId: string;
  kind: string;
  /** As Telegram said: its file server answers every file as application/octet-stream. */
  mimeType: string;
  filename: string | null;
  /** As Telegram said, when it did. */
  size: number | null;
}

/** Under `telegram` in a message's metadata. */
export interface TelegramMessageState {
  media?: TelegramMediaRef;
  /** What OpenChat cannot show, such as a location or a poll, to be seen in Telegram. */
  unsupported?: string;
  /** The customer edited an earlier message: this is its new text. */
  edited?: true;
  /** A reaction to an earlier message: the content is its emoji. */
  reaction?: true;
  /** The customer tapped Start. `start` is the deep link's payload, when there was one. */
  started?: true;
  start?: string;
  /** On a system message: the customer blocked the bot, or started it again. */
  event?: 'blocked' | 'unblocked';
}

const IDENTITY = `SELECT id AS identityId, contact_id AS contactId FROM telegram_identities WHERE workspace_id = ?1 AND bot_id = ?2 AND user_id = ?3`;

/**
 * The contact behind a Telegram user, made with their name on their first message. Telegram gives no email, so the
 * contact is never joined to another. Each message refreshes their @username, that they can be written to again, and
 * when they were last seen, which retention reads.
 */
export async function telegramCustomer(database: Database, bot: TelegramBotRef, user: TelegramUser): Promise<TelegramCustomer> {
  const d1 = rawHandle(database);
  const w = bot.workspaceId;
  const find = () => d1.prepare(IDENTITY).bind(w, bot.botId, user.userId).first<Omit<TelegramCustomer, 'created'>>();
  const found = await find();
  if (found) {
    await d1.batch([
      d1.prepare(`UPDATE contacts SET last_seen_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`).bind(w, found.contactId),
      d1
        .prepare(`UPDATE telegram_identities SET username = ?3, blocked = 0, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND (username IS NOT ?3 OR blocked = 1)`)
        .bind(w, found.identityId, user.username),
    ]);
    return { ...found, created: false };
  }
  const key = `${w}|${bot.botId}|${user.userId}`;
  const [identityId, contactId] = await Promise.all([deterministicId('telegramIdentity', key), deterministicId('contact', `telegram|${key}`)]);
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO contacts (id, workspace_id, name, first_seen_at, last_seen_at, created_at, updated_at)
         VALUES (?2, ?1, ?3, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(w, contactId, user.name || null),
    d1
      .prepare(
        `INSERT INTO telegram_identities (id, workspace_id, contact_id, bot_id, user_id, username, created_at, updated_at)
         SELECT ?2, ?1, ?3, ?4, ?5, ?6, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM contacts WHERE workspace_id = ?1 AND id = ?3)
         ON CONFLICT DO NOTHING`,
      )
      .bind(w, identityId, contactId, bot.botId, user.userId, user.username),
  ]);
  const made = await find();
  if (!made) throw new Error('A Telegram identity was not readable after its batch');
  return { ...made, created: true };
}

export interface TelegramMessageInput {
  /** `message_id` in the chat, or a key made from it for an edit or a reaction. */
  key: string;
  content: string;
  telegram?: TelegramMessageState | undefined;
  /** The customer's app language, canonical. */
  language?: string | undefined;
}

/** Into the customer's newest open or pending Telegram conversation on this website, or a new one. */
export function receiveTelegramMessage(database: Database, bot: TelegramBotRef, customer: Omit<TelegramCustomer, 'created'>, input: TelegramMessageInput): Promise<ChannelReceiveResult> {
  return receiveChannelMessage(database, {
    workspaceId: bot.workspaceId,
    websiteId: bot.websiteId,
    channel: 'telegram',
    contactId: customer.contactId,
    identityId: customer.identityId,
    clientMessageId: input.key,
    content: input.content,
    ...(input.telegram ? { metadata: { telegram: input.telegram } } : {}),
    ...(input.language ? { visitorLanguage: input.language } : {}),
  });
}

/**
 * The customer blocked the bot, or started it again. The identity remembers it, and the customer's newest Telegram
 * conversation on this website gets a system message saying so, without being reopened. Nothing is written for a
 * customer OpenChat has not met, and the key keeps a repeat out.
 */
export async function receiveTelegramMemberChange(
  database: Database,
  bot: TelegramBotRef,
  userId: string,
  input: { key: string; event: 'blocked' | 'unblocked' },
): Promise<{ conversationId: string; messageId: string; created: boolean } | null> {
  const d1 = rawHandle(database);
  const w = bot.workspaceId;
  const identity = await d1.prepare(IDENTITY).bind(w, bot.botId, userId).first<Omit<TelegramCustomer, 'created'>>();
  if (!identity) return null;
  await d1.prepare(`UPDATE telegram_identities SET blocked = ?3, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`).bind(w, identity.identityId, input.event === 'blocked' ? 1 : 0).run();
  const target = await d1
    .prepare(`SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel_kind = 'telegram' ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(w, identity.contactId, bot.websiteId)
    .first<{ id: string }>();
  if (!target) return null;
  const messageId = newId('message');
  const [inserted] = await d1.batch(
    messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId: target.id,
      clientMessageId: input.key,
      sender: { type: 'system', id: null },
      type: 'text',
      content: '',
      metadata: { telegram: { event: input.event } },
    }),
  );
  if (inserted?.meta.changes === 1) return { conversationId: target.id, messageId, created: true };
  const found = await d1.prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, target.id, input.key).first<{ id: string }>();
  return found ? { conversationId: target.id, messageId: found.id, created: false } : null;
}

/** A customer shared their own contact card: its number goes on their contact, unless it has one. */
export async function giveTelegramContactPhone(database: Database, workspaceId: string, contactId: string, phone: string): Promise<boolean> {
  const result = await rawHandle(database).prepare(`UPDATE contacts SET phone = ?3, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND phone IS NULL`).bind(workspaceId, contactId, phone).run();
  return result.meta.changes === 1;
}

// ---------- Files ----------

export type PendingTelegramMedia = PendingChannelMedia<TelegramMediaRef>;
export const pendingTelegramMedia = (database: Database, workspaceId: string, messageId: string) => pendingChannelMedia<TelegramMediaRef>(database, 'telegram', workspaceId, messageId);
export const telegramMediaStorage = (pending: Pick<PendingTelegramMedia, 'workspaceId' | 'conversationId' | 'messageId'>) => channelMediaStorage('telegram', pending);
export const attachTelegramMedia = (database: Database, pending: PendingTelegramMedia, file: ChannelMediaFile) => attachChannelMedia(database, 'telegram', pending, file);
export const failTelegramMedia = (database: Database, workspaceId: string, messageId: string) => failChannelMedia(database, 'telegram', workspaceId, messageId);
