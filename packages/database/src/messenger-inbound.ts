/**
 * What arrives from Messenger (ADR-0027), and from the Instagram account linked to a Page (ADR-0028), which shares
 * the same tables: customers, their conversations, and their messages. Meta's webhook has no
 * signed-in user, so these take the connection it named, whose signature the caller has already checked.
 *
 * As for WhatsApp (whatsapp-inbound), Meta delivers at least once and may deliver at the same time, so every write
 * converges: a customer's identity and contact have IDs derived from their page-scoped ID, a new conversation's ID
 * from the one before it, and a message's Messenger ID (`mid`) is its client message ID.
 */
import { deterministicId, newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';
import { attachChannelMedia, channelMediaStorage, failChannelMedia, pendingChannelMedia, type ChannelMediaFile, type PendingChannelMedia } from './channel-media';
import { routeNewConversationStatement } from './internal/routing';

/** Which of Meta's inboxes a customer writes to. Instagram's IDs never collide with a Page's. */
export type MetaInboxChannel = 'messenger' | 'instagram';

export interface MessengerPageRef {
  workspaceId: string;
  websiteId: string;
  /** Meta's ID for the connected Page, or for its Instagram account. Identities hang from it, so they outlive a connection. */
  pageId: string;
  /** Messenger when absent. */
  channel?: MetaInboxChannel | undefined;
}

const channelOf = (page: Pick<MessengerPageRef, 'channel'>): MetaInboxChannel => page.channel ?? 'messenger';

export interface MessengerCustomer {
  identityId: string;
  contactId: string;
  /** True when this message made them: their name is still to be asked of Meta. */
  created: boolean;
}

/** A file on a Messenger message, still on Meta's CDN. Kept in the message's metadata until it is fetched. */
export interface MessengerMediaRef {
  status: 'pending' | 'failed';
  url: string;
  kind: string;
  filename: string | null;
}

const IDENTITY = `SELECT id AS identityId, contact_id AS contactId FROM messenger_identities WHERE workspace_id = ?1 AND page_id = ?2 AND psid = ?3`;

/**
 * The contact behind a page-scoped ID, made on their first message. Messenger gives no email or phone, so the contact
 * is never joined to another; its name comes from Meta afterwards, by a job. Each message refreshes when they were
 * last seen, which retention reads.
 */
export async function messengerCustomer(database: Database, page: MessengerPageRef, psid: string): Promise<MessengerCustomer> {
  const d1 = rawHandle(database);
  const w = page.workspaceId;
  const find = () => d1.prepare(IDENTITY).bind(w, page.pageId, psid).first<Omit<MessengerCustomer, 'created'>>();
  const found = await find();
  if (found) {
    await d1.prepare(`UPDATE contacts SET last_seen_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`).bind(w, found.contactId).run();
    return { ...found, created: false };
  }
  const key = `${w}|${page.pageId}|${psid}`;
  const channel = channelOf(page);
  const [identityId, contactId] = await Promise.all([deterministicId('messengerIdentity', key), deterministicId('contact', `${channel}|${key}`)]);
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO contacts (id, workspace_id, first_seen_at, last_seen_at, created_at, updated_at)
         VALUES (?2, ?1, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(w, contactId),
    d1
      .prepare(
        `INSERT INTO messenger_identities (id, workspace_id, contact_id, page_id, psid, channel, created_at, updated_at)
         SELECT ?2, ?1, ?3, ?4, ?5, ?6, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM contacts WHERE workspace_id = ?1 AND id = ?3)
         ON CONFLICT DO NOTHING`,
      )
      .bind(w, identityId, contactId, page.pageId, psid, channel),
  ]);
  const made = await find();
  if (!made) throw new Error('A Messenger identity was not readable after its batch');
  return { ...made, created: true };
}

export interface MessengerMessageInput {
  /** Meta's message ID, the idempotency key. */
  mid: string;
  content: string;
  /** Under `messenger` in the message's metadata: a file still to fetch, or what OpenChat cannot show. */
  messenger?: { media?: MessengerMediaRef; unsupported?: string } | undefined;
}

export type MessengerReceiveResult =
  | {
      outcome: 'created' | 'replayed';
      conversationId: string;
      messageId: string;
      conversationCreated: boolean;
    }
  /** No new conversation could be made, because the installation refused it in SQL, as Cloud's free allowance does. */
  | { outcome: 'refused' };

/** Into the customer's newest open or pending conversation on this channel and website, or a new one. A resolved one is not reopened. */
export async function receiveMessengerMessage(database: Database, page: MessengerPageRef, customer: Omit<MessengerCustomer, 'created'>, input: MessengerMessageInput): Promise<MessengerReceiveResult> {
  const d1 = rawHandle(database);
  const w = page.workspaceId;
  const channel = channelOf(page);

  const seen = await d1
    .prepare(
      `SELECT m.id, m.conversation_id AS conversationId FROM messages m
        WHERE m.workspace_id = ?1 AND m.conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2) AND m.client_message_id = ?3 LIMIT 1`,
    )
    .bind(w, customer.contactId, input.mid)
    .first<{ id: string; conversationId: string }>();
  if (seen)
    return {
      outcome: 'replayed',
      conversationId: seen.conversationId,
      messageId: seen.id,
      conversationCreated: false,
    };

  const [open, newest] = await d1.batch<{ id: string }>([
    d1
      .prepare(
        `SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel_kind = ?4 AND status IN ('open', 'pending')
          ORDER BY last_message_at DESC, id DESC LIMIT 1`,
      )
      .bind(w, customer.contactId, page.websiteId, channel),
    d1.prepare(`SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel_kind = ?4 ORDER BY created_at DESC, id DESC LIMIT 1`).bind(w, customer.contactId, page.websiteId, channel),
  ]);
  const current = open?.results[0]?.id;
  const conversationId = current ?? (await deterministicId('conversation', `${channel}|${page.websiteId}|${customer.contactId}|${newest?.results[0]?.id ?? '-'}`));
  const messageId = newId('message');
  const createdOutboxId = newId('outbox');

  const statements = [
    ...(current
      ? []
      : [
          d1
            .prepare(
              `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel_kind, last_message_at, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}) ON CONFLICT (id) DO NOTHING`,
            )
            .bind(conversationId, w, page.websiteId, customer.contactId, channel),
        ]),
    ...messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId,
      clientMessageId: input.mid,
      sender: { type: 'visitor', id: customer.identityId },
      type: 'text',
      content: input.content,
      ownerContactId: customer.contactId,
      ...(input.messenger ? { metadata: { messenger: input.messenger } } : {}),
    }),
    ...(current
      ? []
      : [
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?1, c.workspace_id, 'conversation.created', c.id, json_object('conversationId', c.id), ${DB_NOW_MS}
                 FROM conversations c WHERE c.workspace_id = ?2 AND c.id = ?3 AND c.last_message_seq = 1 AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ?4)`,
            )
            .bind(createdOutboxId, w, conversationId, messageId),
          // Last, so that the outbox row, which says whether the conversation was created, is the one before it.
          routeNewConversationStatement(d1, w, conversationId, createdOutboxId),
        ]),
  ];
  const results = await d1.batch(statements);
  const inserted = results[current ? 0 : 1]?.meta.changes === 1;
  if (inserted)
    return {
      outcome: 'created',
      conversationId,
      messageId,
      conversationCreated: !current && results[results.length - 2]?.meta.changes === 1,
    };
  const again = await d1.prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, conversationId, input.mid).first<{ id: string }>();
  if (!again) {
    if (!current && !(await d1.prepare(`SELECT 1 AS found FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(w, conversationId).first())) return { outcome: 'refused' };
    throw new Error(`A ${channel} message was neither written nor found`);
  }
  return { outcome: 'replayed', conversationId, messageId: again.id, conversationCreated: false };
}

// ---------- Echoes ----------

/**
 * A reply the Page sent from somewhere other than OpenChat, such as Meta Business Suite, which Meta echoes back. It
 * goes in the customer's newest Messenger conversation on this website, whatever its status, as a system message
 * marked as an echo: no member wrote it here. It does not reopen the conversation or start one, and the Messenger
 * message ID keeps a repeat out. Null if there is nowhere to put it: an unknown customer, or no conversation.
 */
export async function receiveMessengerEcho(
  database: Database,
  page: MessengerPageRef,
  psid: string,
  input: { mid: string; content: string; unsupported?: string | undefined },
): Promise<{ conversationId: string; messageId: string; created: boolean } | null> {
  const d1 = rawHandle(database);
  const w = page.workspaceId;
  const target = await d1
    .prepare(
      `SELECT c.id FROM messenger_identities i JOIN conversations c ON c.workspace_id = i.workspace_id AND c.contact_id = i.contact_id
        WHERE i.workspace_id = ?1 AND i.page_id = ?2 AND i.psid = ?3 AND c.website_id = ?4 AND c.channel_kind = ?5
        ORDER BY c.created_at DESC, c.id DESC LIMIT 1`,
    )
    .bind(w, page.pageId, psid, page.websiteId, channelOf(page))
    .first<{ id: string }>();
  if (!target) return null;
  const messageId = newId('message');
  const [inserted] = await d1.batch(
    messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId: target.id,
      clientMessageId: input.mid,
      sender: { type: 'system', id: null },
      type: 'text',
      content: input.content,
      metadata: { messenger: { echo: true, ...(input.unsupported ? { unsupported: input.unsupported } : {}) } },
    }),
  );
  if (inserted?.meta.changes === 1) return { conversationId: target.id, messageId, created: true };
  const found = await d1.prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, target.id, input.mid).first<{ id: string }>();
  return found ? { conversationId: target.id, messageId: found.id, created: false } : null;
}

// ---------- The customer's name ----------

export interface MessengerProfileTarget {
  workspaceId: string;
  websiteId: string;
  contactId: string;
  pageId: string;
  psid: string;
  channel: MetaInboxChannel;
}

/** An identity whose contact still has no name, for the job that asks Meta. Null when there is nothing to do. */
export async function messengerProfileTarget(database: Database, workspaceId: string, identityId: string): Promise<MessengerProfileTarget | null> {
  return rawHandle(database)
    .prepare(
      `SELECT i.workspace_id AS workspaceId, w.website_id AS websiteId, i.contact_id AS contactId, i.page_id AS pageId, i.psid, i.channel
         FROM messenger_identities i JOIN contacts c ON c.workspace_id = i.workspace_id AND c.id = i.contact_id
         JOIN messenger_connections w ON w.workspace_id = i.workspace_id
          AND ((i.channel = 'messenger' AND w.page_id = i.page_id) OR (i.channel = 'instagram' AND w.instagram_account_id = i.page_id))
        WHERE i.workspace_id = ?1 AND i.id = ?2 AND c.name IS NULL`,
    )
    .bind(workspaceId, identityId)
    .first<MessengerProfileTarget>();
}

/** Names a contact that has none. A name a member gave since is kept. */
export async function nameMessengerContact(database: Database, workspaceId: string, contactId: string, name: string): Promise<boolean> {
  const result = await rawHandle(database).prepare(`UPDATE contacts SET name = ?3, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND name IS NULL`).bind(workspaceId, contactId, name).run();
  return result.meta.changes === 1;
}

// ---------- Files ----------

export type PendingMessengerMedia = PendingChannelMedia<MessengerMediaRef>;
export const pendingMessengerMedia = (database: Database, workspaceId: string, messageId: string) => pendingChannelMedia<MessengerMediaRef>(database, 'messenger', workspaceId, messageId);
export const messengerMediaStorage = (pending: Pick<PendingMessengerMedia, 'workspaceId' | 'conversationId' | 'messageId'>) => channelMediaStorage('messenger', pending);
export const attachMessengerMedia = (database: Database, pending: PendingMessengerMedia, file: ChannelMediaFile) => attachChannelMedia(database, 'messenger', pending, file);
export const failMessengerMedia = (database: Database, workspaceId: string, messageId: string) => failChannelMedia(database, 'messenger', workspaceId, messageId);
