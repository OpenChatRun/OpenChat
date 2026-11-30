/**
 * What goes out to WhatsApp (ADR-0026 step 3): replies by members and the AI assistant, and Meta's statuses for them.
 *
 * A reply is committed first with `whatsapp.delivery = 'sending'` in its metadata (message-statements.ts), then a job
 * sends it, part by part: its text, in WhatsApp's 4,096 characters at most, then each file. Each part Meta accepts is
 * a whatsapp_sent row, so a retried job does not send it again. Meta's status webhooks then move each row on, and the
 * message's own delivery is the least advanced of its parts, or failed if any failed.
 *
 * These take the workspace ID from the caller: a job's envelope, a webhook whose signature was checked, or a member's
 * request whose workspace context was checked in core.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

/** An outbox row asking for a reply to be sent again, after Try again. The dispatcher queues the send job. */
export const WHATSAPP_SEND_TOPIC = 'whatsapp.send_requested';

/** Meta's rule: anything may be sent within 24 hours of the customer's last message to the business. */
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When the customer last wrote on this website's WhatsApp, for a query with conversations as c: across their
 * conversations, since a reply may go in an older one. The contact is theirs alone, made from their WhatsApp identity.
 */
export const WHATSAPP_LAST_CUSTOMER_MESSAGE = `(SELECT MAX(o.last_visitor_message_at) FROM conversations o
    WHERE o.workspace_id = c.workspace_id AND o.contact_id = c.contact_id AND o.website_id = c.website_id AND o.channel = 'whatsapp')`;

export type WhatsAppDelivery = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
export type WhatsAppSendError = 'window_closed' | 'not_connected' | 'unavailable' | `meta:${number}`;

export interface WhatsAppReplyFile {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface WhatsAppReply {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  websiteId: string;
  content: string;
  files: WhatsAppReplyFile[];
  /** Who it goes to: the customer's identity, with the number it hangs from. Null if there is none, as after erasure. */
  recipient: { phoneNumberId: string; userId: string | null; waId: string | null } | null;
  lastCustomerMessageAt: number | null;
  /** Parts Meta accepted already, by an earlier run of the job. */
  sent: number[];
}

/** A reply still to send. Null once it is sent or failed, or if it is not one, or is gone. */
export async function whatsappReplyToSend(database: Database, workspaceId: string, messageId: string): Promise<WhatsAppReply | null> {
  const d1 = rawHandle(database);
  const [main, files, sent] = await d1.batch([
    d1
      .prepare(
        `SELECT m.workspace_id AS workspaceId, m.conversation_id AS conversationId, m.id AS messageId, c.website_id AS websiteId, m.content,
                ${WHATSAPP_LAST_CUSTOMER_MESSAGE} AS lastCustomerMessageAt,
                (SELECT json_object('phoneNumberId', wi.phone_number_id, 'userId', wi.user_id, 'waId', wi.wa_id) FROM whatsapp_identities wi
                  WHERE wi.workspace_id = c.workspace_id AND wi.contact_id = c.contact_id ORDER BY wi.updated_at DESC LIMIT 1) AS recipient
           FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
          WHERE m.workspace_id = ?1 AND m.id = ?2 AND c.channel = 'whatsapp' AND m.visibility = 'public'
            AND json_extract(m.metadata_json, '$.whatsapp.delivery') = 'sending'`,
      )
      .bind(workspaceId, messageId),
    d1
      .prepare(
        `SELECT id, storage_key AS storageKey, filename, content_type AS contentType, size FROM attachments
          WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'ready' ORDER BY created_at, id`,
      )
      .bind(workspaceId, messageId),
    d1.prepare(`SELECT part FROM whatsapp_sent WHERE workspace_id = ?1 AND message_id = ?2 AND status <> 'failed' ORDER BY part`).bind(workspaceId, messageId),
  ]);
  const row = main?.results[0] as (Omit<WhatsAppReply, 'files' | 'recipient' | 'sent'> & { recipient: string | null }) | undefined;
  if (!row) return null;
  return {
    ...row,
    recipient: row.recipient ? (JSON.parse(row.recipient) as WhatsAppReply['recipient']) : null,
    files: (files?.results ?? []) as unknown as WhatsAppReplyFile[],
    sent: ((sent?.results ?? []) as { part: number }[]).map((r) => r.part),
  };
}

/**
 * The message's delivery from its parts, with the reason of the first that failed. `sending` is left alone unless
 * `fromSending`: while the job runs, the parts it has not sent yet would make a status too early.
 */
function settle(d1: D1Database, workspaceId: string, messageId: string, fromSending: boolean): D1PreparedStatement {
  return d1
    .prepare(
      `WITH parts AS (SELECT status, error FROM whatsapp_sent WHERE workspace_id = ?1 AND message_id = ?2),
            failure AS (SELECT error FROM parts WHERE status = 'failed' LIMIT 1),
            least AS (SELECT CASE MIN(CASE status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 ELSE 3 END) WHEN 1 THEN 'sent' WHEN 2 THEN 'delivered' ELSE 'read' END AS status FROM parts)
       UPDATE messages SET metadata_json = CASE
           WHEN EXISTS (SELECT 1 FROM failure) THEN json_set(metadata_json, '$.whatsapp.delivery', 'failed', '$.whatsapp.error',
             (SELECT CASE WHEN error = 'meta:131047' THEN json_object('reason', 'window_closed', 'code', 131047)
                          WHEN error LIKE 'meta:%' THEN json_object('reason', 'meta', 'code', CAST(substr(error, 6) AS INTEGER))
                          ELSE json_object('reason', COALESCE(error, 'unavailable')) END FROM failure))
           ELSE json_set(json_remove(metadata_json, '$.whatsapp.error'), '$.whatsapp.delivery', (SELECT status FROM least)) END
        WHERE workspace_id = ?1 AND id = ?2 AND EXISTS (SELECT 1 FROM parts)
          AND json_extract(metadata_json, '$.whatsapp.delivery') ${fromSending ? `= 'sending'` : `IN ('sent', 'delivered', 'read', 'failed')`}`,
    )
    .bind(workspaceId, messageId);
}

/** A part Meta accepted. False if the message has gone meanwhile, as by erasure, and nothing more should be sent. */
export async function recordWhatsAppSent(database: Database, workspaceId: string, messageId: string, part: number, wamid: string): Promise<boolean> {
  const result = await rawHandle(database)
    .prepare(
      `INSERT INTO whatsapp_sent (wamid, workspace_id, message_id, part, status, created_at, updated_at)
       SELECT ?1, workspace_id, id, ?3, 'sent', ${DB_NOW_MS}, ${DB_NOW_MS} FROM messages WHERE workspace_id = ?2 AND id = ?4
       ON CONFLICT DO NOTHING`,
    )
    .bind(wamid, workspaceId, part, messageId)
    .run();
  if (result.meta.changes === 1) return true;
  return (await rawHandle(database).prepare(`SELECT 1 AS found FROM messages WHERE workspace_id = ?1 AND id = ?2`).bind(workspaceId, messageId).first()) !== null;
}

/**
 * A part that could not be sent, and why. It is a row like the others, under a made-up WhatsApp ID, so that the
 * message's delivery is worked out in one place. With no part, the first not yet sent.
 */
export async function failWhatsAppPart(database: Database, workspaceId: string, messageId: string, error: WhatsAppSendError, part?: number): Promise<void> {
  await rawHandle(database)
    .prepare(
      `INSERT INTO whatsapp_sent (wamid, workspace_id, message_id, part, status, error, created_at, updated_at)
       SELECT 'openchat-failed:' || id || ':' || CAST(p.part AS INTEGER), workspace_id, id, CAST(p.part AS INTEGER), 'failed', ?3, ${DB_NOW_MS}, ${DB_NOW_MS}
         FROM messages, (SELECT COALESCE(?4, (SELECT COALESCE(MAX(part), -1) + 1 FROM whatsapp_sent WHERE workspace_id = ?1 AND message_id = ?2)) AS part) p
        WHERE workspace_id = ?1 AND id = ?2
       ON CONFLICT DO NOTHING`,
    )
    .bind(workspaceId, messageId, error, part ?? null)
    .run();
}

/** The job is done with the message: its delivery now comes from its parts. Null if another run settled it first. */
export async function finishWhatsAppSend(database: Database, workspaceId: string, messageId: string): Promise<WhatsAppDelivery | null> {
  const d1 = rawHandle(database);
  const [settled, now] = await d1.batch([
    settle(d1, workspaceId, messageId, true),
    d1.prepare(`SELECT json_extract(metadata_json, '$.whatsapp.delivery') AS delivery FROM messages WHERE workspace_id = ?1 AND id = ?2`).bind(workspaceId, messageId),
  ]);
  return settled?.meta.changes === 1 ? ((now?.results[0] as { delivery: WhatsAppDelivery } | undefined)?.delivery ?? null) : null;
}

const RANK = `CASE ?3 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END > CASE status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END`;

/**
 * Meta's status for a part, from a webhook for this workspace's number. A status only moves forward, since Meta may
 * deliver them out of order; failed can follow any but read. Null if the part is unknown, or nothing changed.
 */
export async function applyWhatsAppStatus(
  database: Database,
  workspaceId: string,
  wamid: string,
  status: 'sent' | 'delivered' | 'read' | 'failed',
  errorCode: number | null,
): Promise<{ conversationId: string; messageId: string } | null> {
  const d1 = rawHandle(database);
  const part = await d1
    .prepare(`SELECT s.message_id AS messageId, m.conversation_id AS conversationId FROM whatsapp_sent s JOIN messages m ON m.workspace_id = s.workspace_id AND m.id = s.message_id WHERE s.wamid = ?1 AND s.workspace_id = ?2`)
    .bind(wamid, workspaceId)
    .first<{ messageId: string; conversationId: string }>();
  if (!part) return null;
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE whatsapp_sent SET status = ?3, error = CASE WHEN ?3 = 'failed' THEN ?4 END, updated_at = ${DB_NOW_MS}
          WHERE wamid = ?1 AND workspace_id = ?2 AND status <> 'failed' AND ((?3 = 'failed' AND status <> 'read') OR ${RANK})`,
      )
      .bind(wamid, workspaceId, status, status === 'failed' ? `meta:${errorCode ?? 0}` : null),
    settle(d1, workspaceId, part.messageId, false),
  ]);
  return moved?.meta.changes === 1 ? part : null;
}

/**
 * Try again, for a reply that failed: its failed parts are forgotten, so the job sends them and those after them.
 * Parts that went are not sent twice. False if the message is not a failed WhatsApp reply in this conversation.
 */
export async function retryWhatsAppSend(database: Database, workspaceId: string, conversationId: string, messageId: string): Promise<boolean> {
  const d1 = rawHandle(database);
  const failed = `EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND id = ?2 AND conversation_id = ?3 AND json_extract(metadata_json, '$.whatsapp.delivery') = 'failed')`;
  const [, , reset] = await d1.batch([
    d1.prepare(`INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at) SELECT ?4, ?1, '${WHATSAPP_SEND_TOPIC}', ?2, json_object('conversationId', ?3), ${DB_NOW_MS} WHERE ${failed}`).bind(workspaceId, messageId, conversationId, newId('outbox')),
    d1.prepare(`DELETE FROM whatsapp_sent WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'failed' AND ${failed}`).bind(workspaceId, messageId, conversationId),
    d1
      .prepare(
        `UPDATE messages SET metadata_json = json_set(json_remove(metadata_json, '$.whatsapp.error'), '$.whatsapp.delivery', 'sending')
          WHERE workspace_id = ?1 AND id = ?2 AND conversation_id = ?3 AND json_extract(metadata_json, '$.whatsapp.delivery') = 'failed'`,
      )
      .bind(workspaceId, messageId, conversationId),
  ]);
  return reset?.meta.changes === 1;
}
