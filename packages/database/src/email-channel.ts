/**
 * Email forwarded from a company's support address (ADR-0030). A website has one address, `inbox+<code>@…`, set up by
 * an installation admin as Messenger is: each change writes its audit row first, under the rule that the actor is
 * still an admin.
 *
 * What arrives has no signed-in user: the code in the address it was sent to names the website. A mail server may
 * deliver twice and a job may run twice, so a new conversation's ID and the message's client ID come from the email's
 * Message-ID, and every write converges.
 */
import { deterministicId, newId } from '@openchat/shared';
import type { AdminContext } from './admin-repository';
import { actorIsAdmin } from './internal/admin-sql';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';
import { routeNewConversationStatement } from './internal/routing';
import { contactBlockedSql, isContactBlocked, liveContactSql } from './contact-merge';

export interface EmailChannelRow {
  id: string;
  workspaceId: string;
  websiteId: string;
  code: string;
  supportAddress: string | null;
  enabled: boolean;
  lastReceivedAt: number | null;
  gmailConfirmUrl: string | null;
  gmailConfirmAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const COLUMNS = `id, workspace_id AS workspaceId, website_id AS websiteId, code, support_address AS supportAddress, enabled,
  last_received_at AS lastReceivedAt, gmail_confirm_url AS gmailConfirmUrl, gmail_confirm_at AS gmailConfirmAt, created_at AS createdAt, updated_at AS updatedAt`;

type Raw = Omit<EmailChannelRow, 'enabled'> & { enabled: number };
const toRow = (raw: Raw): EmailChannelRow => ({ ...raw, enabled: raw.enabled === 1 });

export interface EmailChannelChange {
  supportAddress?: string | null | undefined;
  enabled?: boolean | undefined;
  /** A new address, which stops the old one at once. */
  code?: string | undefined;
}

export function emailChannelAdminRepository(database: Database, ctx: AdminContext) {
  const d1 = rawHandle(database);
  const actor = ctx.userId;

  const audit = (action: string, workspaceId: string, websiteId: string, id: string) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
         SELECT ?1, s.workspace_id, 'user', ?2, ?5, 'website', s.id, ${DB_NOW_MS}
           FROM websites s WHERE s.workspace_id = ?3 AND s.id = ?4 AND ${actorIsAdmin('?2')}`,
      )
      .bind(id, actor, workspaceId, websiteId, action);

  return {
    /** Null when the website has none, or is not in this workspace. */
    async get(workspaceId: string, websiteId: string): Promise<EmailChannelRow | null> {
      const raw = await d1.prepare(`SELECT ${COLUMNS} FROM website_email_channels WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
      return raw ? toRow(raw) : null;
    },

    /** The website's address, made with this code. A second call finds the first's. */
    async create(workspaceId: string, websiteId: string, input: { code: string; supportAddress: string | null }): Promise<EmailChannelRow | 'not_found'> {
      const auditId = newId('audit');
      const [allowed] = await d1.batch([
        audit('email_channel.created', workspaceId, websiteId, auditId),
        d1
          .prepare(
            `INSERT INTO website_email_channels (id, workspace_id, website_id, code, support_address, enabled, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?5, 1, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM audit_log WHERE id = ?6)
             ON CONFLICT (workspace_id, website_id) DO NOTHING`,
          )
          .bind(newId('emailChannel'), workspaceId, websiteId, input.code, input.supportAddress, auditId),
      ]);
      if (allowed?.meta.changes !== 1) return 'not_found';
      return (await this.get(workspaceId, websiteId)) ?? 'not_found';
    },

    async update(workspaceId: string, websiteId: string, change: EmailChannelChange): Promise<EmailChannelRow | 'not_found'> {
      const auditId = newId('audit');
      const [allowed] = await d1.batch([
        audit(change.code ? 'email_channel.new_address' : 'email_channel.updated', workspaceId, websiteId, auditId),
        d1
          .prepare(
            `UPDATE website_email_channels SET
               support_address = CASE WHEN ?3 THEN ?4 ELSE support_address END,
               enabled = COALESCE(?5, enabled),
               code = COALESCE(?6, code),
               gmail_confirm_url = CASE WHEN ?6 IS NULL THEN gmail_confirm_url END,
               gmail_confirm_at = CASE WHEN ?6 IS NULL THEN gmail_confirm_at END,
               last_received_at = CASE WHEN ?6 IS NULL THEN last_received_at END,
               updated_at = ${DB_NOW_MS}
             WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?7)`,
          )
          .bind(
            workspaceId,
            websiteId,
            change.supportAddress !== undefined ? 1 : 0,
            change.supportAddress ?? null,
            change.enabled === undefined ? null : change.enabled ? 1 : 0,
            change.code ?? null,
            auditId,
          ),
      ]);
      if (allowed?.meta.changes !== 1) return 'not_found';
      return (await this.get(workspaceId, websiteId)) ?? 'not_found';
    },

    /** The audit row is written only if there is an address to remove, so a repeat leaves no trace. */
    async remove(workspaceId: string, websiteId: string): Promise<boolean> {
      const auditId = newId('audit');
      const [, removed] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
             SELECT ?1, c.workspace_id, 'user', ?2, 'email_channel.removed', 'website', c.website_id, ${DB_NOW_MS}
               FROM website_email_channels c WHERE c.workspace_id = ?3 AND c.website_id = ?4 AND ${actorIsAdmin('?2')}`,
          )
          .bind(auditId, actor, workspaceId, websiteId),
        d1.prepare(`DELETE FROM website_email_channels WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`).bind(workspaceId, websiteId, auditId),
      ]);
      return removed?.meta.changes === 1;
    },
  };
}

/** For the email handler, which has no signed-in user: the website whose address has this code, if it takes email. */
export async function findEmailChannel(database: Database, code: string): Promise<EmailChannelRow | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM website_email_channels WHERE code = ?1 AND enabled = 1`).bind(code).first<Raw>();
  return raw ? toRow(raw) : null;
}

/** For the job: the address it was accepted for, whether or not it is still on. */
export async function emailChannelById(database: Database, channelId: string): Promise<EmailChannelRow | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM website_email_channels WHERE id = ?1`).bind(channelId).first<Raw>();
  return raw ? toRow(raw) : null;
}

/** An email reached the address, so the admin can see their forward works. */
export async function markEmailReceived(database: Database, channelId: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE website_email_channels SET last_received_at = ${DB_NOW_MS} WHERE id = ?1`).bind(channelId).run();
}

/** Gmail's forwarding confirmation, shown on the Email tab until it is a day old. */
export async function saveGmailConfirmation(database: Database, channelId: string, url: string): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE website_email_channels SET gmail_confirm_url = ?2, gmail_confirm_at = ${DB_NOW_MS}, last_received_at = ${DB_NOW_MS} WHERE id = ?1`)
    .bind(channelId, url)
    .run();
}

// ---------- What arrives ----------

/**
 * The email conversation on this website that already holds one of these Message-IDs, sent or received: the newest,
 * if several. An archived conversation is not joined again.
 */
export async function emailThreadConversation(database: Database, workspaceId: string, websiteId: string, messageIdHashes: string[]): Promise<string | null> {
  if (messageIdHashes.length === 0) return null;
  const row = await rawHandle(database)
    .prepare(
      `SELECT c.id FROM email_message_ids e JOIN conversations c ON c.workspace_id = e.workspace_id AND c.id = e.conversation_id
        WHERE e.workspace_id = ?1 AND e.message_id_hash IN (SELECT value FROM json_each(?3))
          AND c.website_id = ?2 AND c.channel_kind = 'email' AND c.status <> 'archived'
        ORDER BY c.last_message_at DESC, c.id DESC LIMIT 1`,
    )
    .bind(workspaceId, websiteId, JSON.stringify(messageIdHashes))
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** Who an email conversation is with, for an answer in it, which is written as theirs. */
/**
 * Whether an email's message is already in the conversation. Asked before its files are stored, so that an email sent
 * again with the same Message-ID cannot replace the files of the one received first.
 */
export async function emailMessageExists(database: Database, workspaceId: string, conversationId: string, clientMessageId: string): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(`SELECT 1 AS found FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`)
    .bind(workspaceId, conversationId, clientMessageId)
    .first();
  return row !== null;
}

export function emailConversationContact(database: Database, workspaceId: string, conversationId: string): Promise<{ contactId: string; email: string | null } | null> {
  return rawHandle(database)
    .prepare(
      `SELECT c.contact_id AS contactId, ct.email FROM conversations c JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<{ contactId: string; email: string | null }>();
}

/**
 * The contact for an address that wrote to the workspace by email. It is a contact of its own, never one a widget
 * visitor made by typing the same address, which nothing proved: joining them would let anyone who typed an address
 * see what its owner emails. Its ID comes from the address, so that two deliveries make one. Once a member has merged
 * it into another contact (ADR-0037), that one is returned, so the new thread joins the merged history.
 */
export async function emailCustomer(database: Database, workspaceId: string, address: string, name: string | null): Promise<string> {
  const d1 = rawHandle(database);
  const contactId = await deterministicId('contact', `email|${workspaceId}|${address.toLowerCase()}`);
  const [, kept] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO contacts (id, workspace_id, name, email, first_seen_at, last_seen_at, created_at, updated_at)
         VALUES (?2, ?1, ?3, ?4, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS})
         ON CONFLICT (id) DO UPDATE SET last_seen_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS}, name = COALESCE(contacts.name, excluded.name)`,
      )
      .bind(workspaceId, contactId, name, address.toLowerCase()),
    d1
      .prepare(
        `UPDATE contacts SET last_seen_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id = ${liveContactSql('?1', '?2')} RETURNING id`,
      )
      .bind(workspaceId, contactId),
  ]);
  return (kept?.results[0] as { id: string } | undefined)?.id ?? contactId;
}

export interface ChannelEmailFile {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface ChannelEmailInput {
  workspaceId: string;
  websiteId: string;
  contactId: string;
  /** The conversation it answers, or null to start one. */
  conversationId: string | null;
  /** From the email's Message-ID: the idempotency key, and the seed of a new conversation's ID. */
  clientMessageId: string;
  subject: string | null;
  content: string;
  /** Stored under `email` on the message. */
  metadata: Record<string, unknown>;
  files: ChannelEmailFile[];
  /** This email's own Message-ID, hashed, so that answers to it find the conversation. */
  messageIdHash: string | null;
  /** Whether Cloudflare proved the sender. A new conversation from an unproven sender is spam, unless a member trusted them. */
  proven: boolean;
}

export type ChannelEmailResult =
  | { outcome: 'created' | 'replayed'; conversationId: string; messageId: string; conversationCreated: boolean }
  /** The conversation went while this ran, or the installation refused a new one in SQL, as Cloud's free allowance does. */
  | { outcome: 'refused' }
  /** A member blocked them (ADR-0045): the message is dropped, and nobody is told. */
  | { outcome: 'blocked' };

/** A conversation's ID for the email that starts it. */
export const emailConversationId = (workspaceId: string, websiteId: string, clientMessageId: string) => deterministicId('conversation', `email|${workspaceId}|${websiteId}|${clientMessageId}`);

/**
 * The email, as the customer's message, with its files and its Message-ID, in one batch. Into the given conversation,
 * which a visitor's message reopens, or a new one with the email's subject.
 */
export async function receiveChannelEmail(database: Database, input: ChannelEmailInput): Promise<ChannelEmailResult> {
  const d1 = rawHandle(database);
  const w = input.workspaceId;
  const conversationId = input.conversationId ?? (await emailConversationId(w, input.websiteId, input.clientMessageId));
  const find = () => d1.prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, conversationId, input.clientMessageId).first<{ id: string }>();
  const seen = await find();
  if (seen) return { outcome: 'replayed', conversationId, messageId: seen.id, conversationCreated: false };

  const messageId = newId('message');
  const createdOutboxId = newId('outbox');
  const starts = input.conversationId === null;
  const file = d1.prepare(
    `INSERT INTO attachments (id, workspace_id, conversation_id, message_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
     SELECT ?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, 'ready', 'visitor', ?8, ${DB_NOW_MS}
      WHERE EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?2 AND id = ?3)
     ON CONFLICT (id) DO NOTHING`,
  );
  const statements = [
    ...(starts
      ? [
          d1
            .prepare(
              `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel_kind, subject, spam_at, last_message_at, created_at, updated_at)
               SELECT ?1, ?2, ?3, ${liveContactSql('?2', '?4')}, 'email', ?5,
                      CASE WHEN ?6 = 0 AND NOT EXISTS (SELECT 1 FROM contacts k WHERE k.workspace_id = ?2 AND k.id = ${liveContactSql('?2', '?4')} AND k.email_trusted_at IS NOT NULL) THEN ${DB_NOW_MS} END,
                      ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}
                WHERE NOT ${contactBlockedSql('?2', liveContactSql('?2', '?4'))}
               ON CONFLICT (id) DO NOTHING`,
            )
            .bind(conversationId, w, input.websiteId, input.contactId, input.subject, input.proven ? 1 : 0),
        ]
      : []),
    ...input.files.map((f) => file.bind(f.id, w, conversationId, f.storageKey, f.filename, f.contentType, f.size, input.contactId)),
    ...messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId,
      clientMessageId: input.clientMessageId,
      sender: { type: 'visitor', id: input.contactId },
      type: 'text',
      content: input.content,
      ownerContactId: input.contactId,
      metadata: { email: input.metadata },
      ...(input.files.length ? { attachmentIds: input.files.map((f) => f.id) } : {}),
    }),
    ...(input.messageIdHash
      ? [
          d1
            .prepare(
              `INSERT INTO email_message_ids (workspace_id, conversation_id, message_id_hash, direction, created_at)
               SELECT ?1, ?2, ?3, 'in', ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM messages m WHERE m.id = ?4) ON CONFLICT DO NOTHING`,
            )
            .bind(w, conversationId, input.messageIdHash, messageId),
        ]
      : []),
    ...(starts
      ? [
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?1, c.workspace_id, 'conversation.created', c.id, json_object('conversationId', c.id), ${DB_NOW_MS}
                 FROM conversations c WHERE c.workspace_id = ?2 AND c.id = ?3 AND c.last_message_seq = 1 AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ?4)`,
            )
            .bind(createdOutboxId, w, conversationId, messageId),
          // Last, so that the outbox row, which says whether the conversation was created, is the one before it.
          routeNewConversationStatement(d1, w, conversationId, createdOutboxId),
        ]
      : []),
  ];
  const results = await d1.batch(statements);
  const messageAt = (starts ? 1 : 0) + input.files.length;
  if (results[messageAt]?.meta.changes === 1) {
    return { outcome: 'created', conversationId, messageId, conversationCreated: starts && results[results.length - 2]?.meta.changes === 1 };
  }
  const again = await find();
  if (again) return { outcome: 'replayed', conversationId, messageId: again.id, conversationCreated: false };
  return { outcome: (await isContactBlocked(d1, w, input.contactId)) ? 'blocked' : 'refused' };
}

// ---------- The daily limit ----------

export interface EmailChannelLimitNotice {
  workspaceId: string;
  workspaceName: string;
  websiteName: string;
  /** The workspace's active supervisors whose accounts are not disabled. */
  recipients: { userId: string; email: string; name: string }[];
}

/** Who to tell that a website's address reached its daily limit, or null if the address is gone. */
export async function emailChannelLimitNotice(database: Database, channelId: string): Promise<EmailChannelLimitNotice | null> {
  const db = rawHandle(database);
  const site = await db
    .prepare(
      `SELECT c.workspace_id AS workspaceId, w.name AS workspaceName, s.name AS websiteName
         FROM website_email_channels c JOIN websites s ON s.id = c.website_id JOIN workspaces w ON w.id = c.workspace_id
        WHERE c.id = ?1`,
    )
    .bind(channelId)
    .first<{ workspaceId: string; workspaceName: string; websiteName: string }>();
  if (!site) return null;
  const { results } = await db
    .prepare(
      `SELECT u.id AS userId, u.email, u.name FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ?1 AND m.role = 'supervisor' AND m.status = 'active' AND u.disabled_at IS NULL
        ORDER BY u.id LIMIT 50`,
    )
    .bind(site.workspaceId)
    .all<{ userId: string; email: string; name: string }>();
  return { ...site, recipients: results };
}
