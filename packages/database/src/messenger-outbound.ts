/**
 * What goes out to Messenger (ADR-0027 step 3): replies by members and the AI assistant, and Meta's deliveries and
 * reads for them. How parts are recorded and settled is shared with WhatsApp, in channel-outbound.
 *
 * These take the workspace ID from the caller: a job's envelope, a webhook whose signature was checked, or a member's
 * request whose workspace context was checked in core.
 */
import { rawHandle, type Database } from './internal/handle';
import {
  applyChannelStatusBefore,
  failChannelPart,
  finishChannelSend,
  recordChannelSent,
  retryChannelSend,
  sendTopic,
  sentPartsStatement,
  type ChannelSendError,
} from './channel-outbound';

export const MESSENGER_SEND_TOPIC = sendTopic('messenger');

/** Meta's rule: a Page may reply freely within 24 hours of the customer's last message. */
export const MESSENGER_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When the customer last wrote on this website's Messenger, or its Instagram (ADR-0028), for a query with conversations
 * as c: across their conversations on that channel, since a reply may go in an older one. The contact is theirs alone,
 * made from their page-scoped or Instagram-scoped ID.
 */
export const MESSENGER_LAST_CUSTOMER_MESSAGE = `(SELECT MAX(o.last_visitor_message_at) FROM conversations o
    WHERE o.workspace_id = c.workspace_id AND o.contact_id = c.contact_id AND o.website_id = c.website_id AND o.channel_kind = c.channel_kind)`;

export interface MessengerReplyFile {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface MessengerReply {
  workspaceId: string;
  /** Messenger, or the Instagram account linked to the Page (ADR-0028). */
  channel: 'messenger' | 'instagram';
  conversationId: string;
  messageId: string;
  websiteId: string;
  content: string;
  files: MessengerReplyFile[];
  /** Who it goes to: the customer's page-scoped ID with the Page, or Instagram-scoped ID with the account. Null if there is none, as after erasure. */
  recipient: { pageId: string; psid: string } | null;
  lastCustomerMessageAt: number | null;
  /** Parts Meta accepted already, by an earlier run of the job. */
  sent: number[];
  /** A flow question's choices (ADR-0042 step 3), as JSON. Null for anything else. */
  choicesJson: string | null;
  /** The customer's language, if known, for the words around the choices. */
  language: string | null;
}

/** A reply still to send. Null once it is sent or failed, or if it is not one, or is gone. */
export async function messengerReplyToSend(database: Database, workspaceId: string, messageId: string): Promise<MessengerReply | null> {
  const d1 = rawHandle(database);
  const [main, files, sent] = await d1.batch([
    d1
      .prepare(
        `SELECT m.workspace_id AS workspaceId, c.channel_kind AS channel, m.conversation_id AS conversationId, m.id AS messageId, c.website_id AS websiteId, m.content,
                json_extract(m.metadata_json, '$.flow.choices') AS choicesJson, c.visitor_language AS language,
                ${MESSENGER_LAST_CUSTOMER_MESSAGE} AS lastCustomerMessageAt,
                (SELECT json_object('pageId', mi.page_id, 'psid', mi.psid) FROM messenger_identities mi
                  WHERE mi.workspace_id = c.workspace_id AND mi.contact_id = c.contact_id AND mi.channel = c.channel_kind ORDER BY mi.updated_at DESC LIMIT 1) AS recipient
           FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
          WHERE m.workspace_id = ?1 AND m.id = ?2 AND c.channel_kind IN ('messenger', 'instagram') AND m.visibility = 'public'
            AND json_extract(m.metadata_json, '$.messenger.delivery') = 'sending'`,
      )
      .bind(workspaceId, messageId),
    d1
      .prepare(
        `SELECT id, storage_key AS storageKey, filename, content_type AS contentType, size FROM attachments
          WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'ready' ORDER BY created_at, id`,
      )
      .bind(workspaceId, messageId),
    sentPartsStatement(d1, 'messenger', workspaceId, messageId),
  ]);
  const row = main?.results[0] as (Omit<MessengerReply, 'files' | 'recipient' | 'sent'> & { recipient: string | null }) | undefined;
  if (!row) return null;
  return {
    ...row,
    recipient: row.recipient ? (JSON.parse(row.recipient) as MessengerReply['recipient']) : null,
    files: (files?.results ?? []) as unknown as MessengerReplyFile[],
    sent: ((sent?.results ?? []) as { part: number }[]).map((r) => r.part),
  };
}

export const recordMessengerSent = (database: Database, workspaceId: string, messageId: string, part: number, mid: string, sentAt: number) => recordChannelSent(database, 'messenger', workspaceId, messageId, part, mid, sentAt);
export const failMessengerPart = (database: Database, workspaceId: string, messageId: string, error: ChannelSendError, part?: number) => failChannelPart(database, 'messenger', workspaceId, messageId, error, part);
export const finishMessengerSend = (database: Database, workspaceId: string, messageId: string) => finishChannelSend(database, 'messenger', workspaceId, messageId);
export const retryMessengerSend = (database: Database, workspaceId: string, conversationId: string, messageId: string) => retryChannelSend(database, 'messenger', workspaceId, conversationId, messageId);

/** At most this many replies move on per delivery or read. Older ones were moved by earlier webhooks. */
const STATUS_BATCH = 50;

/**
 * Meta's delivery or read for one customer: every part sent to them at or before `watermark`, Meta's time in
 * milliseconds, is delivered or read. On Instagram, which has no watermark, it is when they read. A status only moves forward. Returns the replies that changed.
 */
export async function applyMessengerWatermark(
  database: Database,
  page: { workspaceId: string; pageId: string },
  psid: string,
  status: 'delivered' | 'read',
  watermark: number,
): Promise<{ conversationId: string; messageId: string }[]> {
  const d1 = rawHandle(database);
  const { results } = await d1
    .prepare(
      `SELECT DISTINCT s.message_id AS messageId, m.conversation_id AS conversationId
         FROM messenger_identities i
         JOIN conversations c ON c.workspace_id = i.workspace_id AND c.contact_id = i.contact_id AND c.channel_kind = i.channel
         JOIN messages m ON m.workspace_id = c.workspace_id AND m.conversation_id = c.id
         JOIN messenger_sent s ON s.workspace_id = m.workspace_id AND s.message_id = m.id
        WHERE i.workspace_id = ?1 AND i.page_id = ?2 AND i.psid = ?3 AND s.created_at <= ?5 AND s.status <> 'failed'
          AND CASE ?4 WHEN 'delivered' THEN 2 ELSE 3 END > CASE s.status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 ELSE 3 END
        ORDER BY s.created_at DESC LIMIT ${STATUS_BATCH}`,
    )
    .bind(page.workspaceId, page.pageId, psid, status, watermark)
    .all<{ messageId: string; conversationId: string }>();
  return applyChannelStatusBefore(database, 'messenger', page.workspaceId, results, status, watermark);
}

/** Whether a Messenger message ID is a reply OpenChat sent, so that its echo is not shown twice. */
export async function isMessengerSent(database: Database, workspaceId: string, mid: string): Promise<boolean> {
  return (await rawHandle(database).prepare(`SELECT 1 AS found FROM messenger_sent WHERE workspace_id = ?1 AND mid = ?2`).bind(workspaceId, mid).first()) !== null;
}
