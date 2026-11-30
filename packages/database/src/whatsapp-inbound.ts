/**
 * What arrives from WhatsApp (ADR-0026): customers, their conversations, and their messages. Meta's webhook has no
 * signed-in user, so these take the connection it named, whose signature the caller has already checked.
 *
 * Meta delivers at least once and may deliver at the same time, so every write here is idempotent and converges:
 * a customer's identity and contact have IDs derived from who they are, a new conversation's ID from the one before
 * it, and a message's WhatsApp ID is its client message ID.
 */
import { deterministicId, newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';
import { attachmentKey } from './repositories';

export interface WhatsAppNumberRef {
  workspaceId: string;
  websiteId: string;
  /** Meta's ID for the connected number. Identities hang from it, so they outlive a connection. */
  phoneNumberId: string;
}

/** Who wrote: Meta's business-scoped user ID, their phone number as digits, or both. */
export interface WhatsAppSender {
  userId: string | null;
  waId: string | null;
  profileName: string | null;
}

export interface WhatsAppCustomer {
  identityId: string;
  contactId: string;
}

/** A file on a WhatsApp message, still at Meta. Kept in the message's metadata until it is fetched. */
export interface WhatsAppMediaRef {
  status: 'pending' | 'failed';
  id: string;
  kind: string;
  mimeType: string | null;
  filename: string | null;
}

const IDENTITY = `SELECT id AS identityId, contact_id AS contactId FROM whatsapp_identities
  WHERE workspace_id = ?1 AND phone_number_id = ?2 AND (user_id = ?3 OR wa_id = ?4)
  ORDER BY CASE WHEN user_id = ?3 THEN 0 ELSE 1 END LIMIT 1`;

/**
 * The contact behind a sender, made on their first message with their WhatsApp name and number. A WhatsApp contact
 * is never joined to a website contact who typed the same number, since that number was never proven. Each message
 * refreshes when they were last seen, which retention reads, and fills in what was missing.
 */
export async function whatsappCustomer(database: Database, number: WhatsAppNumberRef, sender: WhatsAppSender): Promise<WhatsAppCustomer> {
  if (!sender.userId && !sender.waId) throw new Error('A WhatsApp sender needs a user ID or a phone number');
  const d1 = rawHandle(database);
  const w = number.workspaceId;
  const phone = sender.waId ? `+${sender.waId}` : null;
  const find = () => d1.prepare(IDENTITY).bind(w, number.phoneNumberId, sender.userId, sender.waId).first<WhatsAppCustomer>();

  let found = await find();
  if (!found) {
    const key = `${w}|${number.phoneNumberId}|${sender.userId ? `u:${sender.userId}` : `p:${sender.waId}`}`;
    const [identityId, contactId] = await Promise.all([deterministicId('whatsappIdentity', key), deterministicId('contact', `whatsapp|${key}`)]);
    const exists = `EXISTS (SELECT 1 FROM whatsapp_identities WHERE workspace_id = ?1 AND phone_number_id = ?2 AND (user_id = ?3 OR wa_id = ?4))`;
    await d1.batch([
      // Not if another delivery has just made one under the other key, which would leave a contact with nothing.
      d1
        .prepare(
          `INSERT INTO contacts (id, workspace_id, name, phone, first_seen_at, last_seen_at, created_at, updated_at)
           SELECT ?5, ?1, ?6, ?7, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE NOT ${exists}
           ON CONFLICT (id) DO NOTHING`,
        )
        .bind(w, number.phoneNumberId, sender.userId, sender.waId, contactId, sender.profileName, phone),
      d1
        .prepare(
          `INSERT INTO whatsapp_identities (id, workspace_id, contact_id, phone_number_id, user_id, wa_id, created_at, updated_at)
           SELECT ?5, ?1, ?6, ?2, ?3, ?4, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE NOT ${exists} AND EXISTS (SELECT 1 FROM contacts WHERE workspace_id = ?1 AND id = ?6)
           ON CONFLICT DO NOTHING`,
        )
        .bind(w, number.phoneNumberId, sender.userId, sender.waId, identityId, contactId),
    ]);
    found = await find();
    if (!found) throw new Error('A WhatsApp identity was not readable after its batch');
    return found;
  }

  await d1.batch([
    // What Meta gives now and did not before. Never a key that another identity already holds.
    d1
      .prepare(
        `UPDATE whatsapp_identities SET
           user_id = COALESCE(user_id, CASE WHEN NOT EXISTS (SELECT 1 FROM whatsapp_identities o WHERE o.workspace_id = ?1 AND o.phone_number_id = ?2 AND o.user_id = ?4) THEN ?4 END),
           wa_id = COALESCE(wa_id, CASE WHEN NOT EXISTS (SELECT 1 FROM whatsapp_identities o WHERE o.workspace_id = ?1 AND o.phone_number_id = ?2 AND o.wa_id = ?5) THEN ?5 END),
           updated_at = ${DB_NOW_MS}
         WHERE workspace_id = ?1 AND id = ?3`,
      )
      .bind(w, number.phoneNumberId, found.identityId, sender.userId, sender.waId),
    d1
      .prepare(`UPDATE contacts SET name = COALESCE(name, ?3), phone = COALESCE(phone, ?4), last_seen_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`)
      .bind(w, found.contactId, sender.profileName, phone),
  ]);
  return found;
}

/**
 * Meta's notice that a customer's number or user ID changed. The identity follows it, and so does the contact's
 * phone if it was the old number. A change to an ID another identity already holds is left alone.
 */
export async function changeWhatsAppIdentity(
  database: Database,
  number: WhatsAppNumberRef,
  from: { userId: string | null; waId: string | null },
  to: { userId: string | null; waId: string | null },
): Promise<boolean> {
  const d1 = rawHandle(database);
  const found = await d1.prepare(IDENTITY).bind(number.workspaceId, number.phoneNumberId, from.userId, from.waId).first<WhatsAppCustomer>();
  if (!found) return false;
  try {
    await d1.batch([
      d1
        .prepare(`UPDATE whatsapp_identities SET user_id = COALESCE(?3, user_id), wa_id = COALESCE(?4, wa_id), updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`)
        .bind(number.workspaceId, found.identityId, to.userId, to.waId),
      d1
        .prepare(`UPDATE contacts SET phone = ?3, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND ?3 IS NOT NULL AND phone = ?4`)
        .bind(number.workspaceId, found.contactId, to.waId ? `+${to.waId}` : null, from.waId ? `+${from.waId}` : null),
    ]);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) return false;
    throw error;
  }
  return true;
}

export interface WhatsAppMessageInput {
  /** Meta's message ID, the idempotency key. */
  wamid: string;
  content: string;
  /** Under `whatsapp` in the message's metadata: a file still to fetch, or what OpenChat cannot show. */
  whatsapp?: { media?: WhatsAppMediaRef; unsupported?: string } | undefined;
}

export type WhatsAppReceiveResult =
  | { outcome: 'created' | 'replayed'; conversationId: string; messageId: string; conversationCreated: boolean }
  /**
   * No new conversation could be made, because the installation refused it in SQL, as Cloud's free allowance does
   * with a trigger. Nothing was written.
   */
  | { outcome: 'refused' };

/**
 * Into the customer's newest open or pending WhatsApp conversation on this website, or a new one. A resolved
 * conversation is not reopened by a new message, as it would be on the website: the customer starts a new one.
 */
export async function receiveWhatsAppMessage(database: Database, number: WhatsAppNumberRef, customer: WhatsAppCustomer, input: WhatsAppMessageInput): Promise<WhatsAppReceiveResult> {
  const d1 = rawHandle(database);
  const w = number.workspaceId;

  // A repeat, in whichever of their conversations it went, even one resolved since.
  const seen = await d1
    .prepare(
      `SELECT m.id, m.conversation_id AS conversationId FROM messages m
        WHERE m.workspace_id = ?1 AND m.conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2) AND m.client_message_id = ?3 LIMIT 1`,
    )
    .bind(w, customer.contactId, input.wamid)
    .first<{ id: string; conversationId: string }>();
  if (seen) return { outcome: 'replayed', conversationId: seen.conversationId, messageId: seen.id, conversationCreated: false };

  const [open, newest] = await d1.batch<{ id: string }>([
    d1
      .prepare(
        `SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel = 'whatsapp' AND status IN ('open', 'pending')
          ORDER BY last_message_at DESC, id DESC LIMIT 1`,
      )
      .bind(w, customer.contactId, number.websiteId),
    d1
      .prepare(`SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel = 'whatsapp' ORDER BY created_at DESC, id DESC LIMIT 1`)
      .bind(w, customer.contactId, number.websiteId),
  ]);
  const current = open?.results[0]?.id;
  // Two messages that both find none agree on the new conversation, since its ID comes from the one before it.
  const conversationId = current ?? (await deterministicId('conversation', `whatsapp|${number.websiteId}|${customer.contactId}|${newest?.results[0]?.id ?? '-'}`));
  const messageId = newId('message');

  const statements = [
    ...(current
      ? []
      : [
          d1
            .prepare(
              `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel, last_message_at, created_at, updated_at)
               VALUES (?1, ?2, ?3, ?4, 'whatsapp', ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}) ON CONFLICT (id) DO NOTHING`,
            )
            .bind(conversationId, w, number.websiteId, customer.contactId),
        ]),
    ...messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId,
      clientMessageId: input.wamid,
      sender: { type: 'visitor', id: customer.identityId },
      type: 'text',
      content: input.content,
      ownerContactId: customer.contactId,
      ...(input.whatsapp ? { metadata: { whatsapp: input.whatsapp } } : {}),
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
            .bind(newId('outbox'), w, conversationId, messageId),
        ]),
  ];
  const results = await d1.batch(statements);
  const inserted = results[current ? 0 : 1]?.meta.changes === 1;
  if (inserted) return { outcome: 'created', conversationId, messageId, conversationCreated: !current && results[results.length - 1]?.meta.changes === 1 };
  const again = await d1
    .prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`)
    .bind(w, conversationId, input.wamid)
    .first<{ id: string }>();
  if (!again) {
    if (!current && !(await d1.prepare(`SELECT 1 AS found FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(w, conversationId).first())) return { outcome: 'refused' };
    throw new Error('A WhatsApp message was neither written nor found');
  }
  return { outcome: 'replayed', conversationId, messageId: again.id, conversationCreated: false };
}

export interface PendingWhatsAppMedia {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  websiteId: string;
  /** The identity that sent it, who uploads the file. */
  senderId: string;
  createdAt: number;
  media: WhatsAppMediaRef;
}

/** Null once the file is attached or has failed, or if the message is gone: there is nothing left to do. */
export async function pendingWhatsAppMedia(database: Database, workspaceId: string, messageId: string): Promise<PendingWhatsAppMedia | null> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT m.workspace_id AS workspaceId, m.conversation_id AS conversationId, m.id AS messageId, c.website_id AS websiteId, m.sender_id AS senderId, m.created_at AS createdAt,
              json_extract(m.metadata_json, '$.whatsapp.media') AS media
         FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
        WHERE m.workspace_id = ?1 AND m.id = ?2 AND json_extract(m.metadata_json, '$.whatsapp.media.status') = 'pending'`,
    )
    .bind(workspaceId, messageId)
    .first<Omit<PendingWhatsAppMedia, 'media'> & { media: string }>();
  return row ? { ...row, media: JSON.parse(row.media) as WhatsAppMediaRef } : null;
}

/** Where a message's file is stored. Fixed by the message, so a retried job writes the same object. */
export async function whatsappMediaStorage(pending: Pick<PendingWhatsAppMedia, 'workspaceId' | 'conversationId' | 'messageId'>): Promise<{ attachmentId: string; storageKey: string }> {
  const attachmentId = await deterministicId('attachment', `whatsapp|${pending.messageId}`);
  return { attachmentId, storageKey: attachmentKey(pending.workspaceId, pending.conversationId, attachmentId) };
}

/**
 * The stored file goes on its message, which becomes an image or a file message, in one batch. False if the
 * message is gone or no longer waiting, such as after erasure, in which case the caller deletes what it stored.
 * True when it is attached, by this call or an earlier run of the same job.
 */
export async function attachWhatsAppMedia(
  database: Database,
  pending: PendingWhatsAppMedia,
  file: { attachmentId: string; storageKey: string; filename: string; contentType: string; size: number },
): Promise<boolean> {
  const d1 = rawHandle(database);
  const waiting = `EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND id = ?2 AND json_extract(metadata_json, '$.whatsapp.media.status') = 'pending')`;
  const [attached] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO attachments (id, workspace_id, conversation_id, message_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
         SELECT ?3, ?1, ?4, ?2, ?5, ?6, ?7, ?8, 'ready', 'visitor', ?9, ${DB_NOW_MS} WHERE ${waiting}
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(pending.workspaceId, pending.messageId, file.attachmentId, pending.conversationId, file.storageKey, file.filename, file.contentType, file.size, pending.senderId),
    d1
      .prepare(
        `UPDATE messages SET message_type = CASE WHEN ?4 LIKE 'image/%' THEN 'image' ELSE 'file' END, metadata_json = json_remove(metadata_json, '$.whatsapp.media')
          WHERE workspace_id = ?1 AND id = ?2 AND EXISTS (SELECT 1 FROM attachments WHERE workspace_id = ?1 AND id = ?3 AND message_id = ?2)
            AND json_extract(metadata_json, '$.whatsapp.media.status') = 'pending'`,
      )
      .bind(pending.workspaceId, pending.messageId, file.attachmentId, file.contentType),
  ]);
  if (attached?.meta.changes === 1) return true;
  // Another run of the same job may have attached it first, under the same ID.
  return (await d1.prepare(`SELECT 1 AS found FROM attachments WHERE workspace_id = ?1 AND id = ?2 AND message_id = ?3`).bind(pending.workspaceId, file.attachmentId, pending.messageId).first()) !== null;
}

/** The file could not be kept: too large, of a type OpenChat does not store, or gone from Meta. The message says so. */
export async function failWhatsAppMedia(database: Database, workspaceId: string, messageId: string): Promise<boolean> {
  const result = await rawHandle(database)
    .prepare(
      `UPDATE messages SET metadata_json = json_set(metadata_json, '$.whatsapp.media.status', 'failed')
        WHERE workspace_id = ?1 AND id = ?2 AND json_extract(metadata_json, '$.whatsapp.media.status') = 'pending'`,
    )
    .bind(workspaceId, messageId)
    .run();
  return result.meta.changes === 1;
}
