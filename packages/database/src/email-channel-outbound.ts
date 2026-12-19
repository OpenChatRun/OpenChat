/**
 * Replies in an email conversation, sent by email (ADR-0030 step 3). A reply is committed first with
 * `email.delivery = 'sending'` in its metadata (message-statements.ts), then a job sends it, one email per message,
 * through deliverOnce, and settles it here as sent or failed. Try again makes it `sending` again, with an outbox row
 * whose ID makes the next send a new delivery.
 *
 * These take the workspace ID from the caller: a job's envelope, or a member's request whose workspace context was
 * checked in core.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

export const EMAIL_CHANNEL_SEND_TOPIC = 'email.send_requested';

/** Why a reply was not sent. */
export type EmailChannelSendError = 'suppressed' | 'no_address' | 'too_large' | 'unavailable';

export interface EmailChannelReplyFile {
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface EmailChannelReply {
  conversationId: string;
  content: string;
  /** A flow question's choices (ADR-0042 step 3), as JSON. Null for anything else. */
  choicesJson: string | null;
  fromAssistant: number;
  /** A member's name, or the assistant's. */
  senderName: string | null;
  websiteSettingsJson: string | null;
  workspaceName: string;
  subject: string | null;
  language: string | null;
  contactEmail: string | null;
  contactName: string | null;
  suppressed: number;
  /** The customer's last message before the reply, with whether its sender was proven. */
  lastCustomerJson: string | null;
  /** The code of the website's address while email is on there: answers go to it. */
  inboxCode: string | null;
  /** The Message-IDs of the conversation's emails, received and sent, newest first, for `In-Reply-To` and `References`. */
  threadJson: string;
  files: EmailChannelReplyFile[];
}

/** Earlier emails named in `References`. Mail apps need only the last few to keep a thread together. */
const THREAD_IDS = 10;

/** A reply still to send. Null once it is sent or failed, or if it is not one, or is gone. */
export async function emailChannelReplyToSend(database: Database, workspaceId: string, messageId: string): Promise<EmailChannelReply | null> {
  const d1 = rawHandle(database);
  const [main, files] = await d1.batch([
    d1
      .prepare(
        `SELECT m.conversation_id AS conversationId, m.content, json_extract(m.metadata_json, '$.flow.choices') AS choicesJson, m.assistant_id IS NOT NULL AS fromAssistant, COALESCE(u.name, asst.name) AS senderName,
                site.settings_json AS websiteSettingsJson, w.name AS workspaceName, c.subject, c.visitor_language AS language,
                k.email AS contactEmail, k.name AS contactName,
                EXISTS (SELECT 1 FROM email_suppressions s WHERE s.workspace_id = c.workspace_id AND s.email = k.email) AS suppressed,
                (SELECT e.code FROM website_email_channels e WHERE e.workspace_id = c.workspace_id AND e.website_id = c.website_id AND e.enabled = 1) AS inboxCode,
                (SELECT json_object('content', v.content, 'at', v.created_at, 'proven', json_extract(v.metadata_json, '$.email.proven'), 'from', json_extract(v.metadata_json, '$.email.from'))
                   FROM messages v WHERE v.workspace_id = m.workspace_id AND v.conversation_id = m.conversation_id AND v.sender_type = 'visitor'
                    AND v.visibility = 'public' AND v.seq < m.seq ORDER BY v.seq DESC LIMIT 1) AS lastCustomerJson,
                (SELECT COALESCE(json_group_array(t.id), '[]') FROM (SELECT json_extract(o.metadata_json, '$.email.messageId') AS id FROM messages o
                   WHERE o.workspace_id = m.workspace_id AND o.conversation_id = m.conversation_id AND o.seq < m.seq
                     AND json_extract(o.metadata_json, '$.email.messageId') IS NOT NULL ORDER BY o.seq DESC LIMIT ${THREAD_IDS}) t) AS threadJson
           FROM messages m
           JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
           JOIN workspaces w ON w.id = c.workspace_id
           JOIN contacts k ON k.workspace_id = c.workspace_id AND k.id = c.contact_id
           JOIN websites site ON site.workspace_id = c.workspace_id AND site.id = c.website_id
           LEFT JOIN workspace_members sm ON m.sender_type = 'member' AND sm.workspace_id = m.workspace_id AND sm.id = m.sender_id
           LEFT JOIN users u ON u.id = sm.user_id
           LEFT JOIN assistant_settings asst ON m.assistant_id IS NOT NULL AND asst.workspace_id = m.workspace_id AND asst.id = m.assistant_id
          WHERE m.workspace_id = ?1 AND m.id = ?2 AND c.channel_kind = 'email' AND m.visibility = 'public'
            AND json_extract(m.metadata_json, '$.email.delivery') = 'sending'`,
      )
      .bind(workspaceId, messageId),
    d1
      .prepare(
        `SELECT storage_key AS storageKey, filename, content_type AS contentType, size FROM attachments
          WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'ready' ORDER BY created_at, id`,
      )
      .bind(workspaceId, messageId),
  ]);
  const row = main?.results[0] as Omit<EmailChannelReply, 'files'> | undefined;
  return row ? { ...row, files: (files?.results ?? []) as unknown as EmailChannelReplyFile[] } : null;
}

/**
 * The job is done with the reply: sent, with the Message-ID the provider gave it when it is one, or failed, and why.
 * A sent email's Message-ID is kept, hashed for threading and whole for the next reply's `References`. Null if
 * another run settled it first, or it is gone.
 */
export async function settleEmailChannelReply(
  database: Database,
  workspaceId: string,
  messageId: string,
  outcome: { sent: true; messageId: string | null; messageIdHash: string | null } | { sent: false; error: EmailChannelSendError },
): Promise<{ conversationId: string } | null> {
  const d1 = rawHandle(database);
  const sending = `json_extract(metadata_json, '$.email.delivery') = 'sending'`;
  const [settled] = await d1.batch([
    outcome.sent
      ? d1
          .prepare(
            `UPDATE messages SET metadata_json = json_set(json_remove(metadata_json, '$.email.error'), '$.email.delivery', 'sent', '$.email.messageId', ?3)
              WHERE workspace_id = ?1 AND id = ?2 AND ${sending} RETURNING conversation_id AS conversationId`,
          )
          .bind(workspaceId, messageId, outcome.messageId)
      : d1
          .prepare(
            `UPDATE messages SET metadata_json = json_set(metadata_json, '$.email.delivery', 'failed', '$.email.error', ?3)
              WHERE workspace_id = ?1 AND id = ?2 AND ${sending} RETURNING conversation_id AS conversationId`,
          )
          .bind(workspaceId, messageId, outcome.error),
    ...(outcome.sent && outcome.messageIdHash
      ? [
          d1
            .prepare(
              `INSERT INTO email_message_ids (workspace_id, conversation_id, message_id_hash, direction, created_at)
               SELECT workspace_id, conversation_id, ?3, 'out', ${DB_NOW_MS} FROM messages WHERE workspace_id = ?1 AND id = ?2
               ON CONFLICT DO NOTHING`,
            )
            .bind(workspaceId, messageId, outcome.messageIdHash),
        ]
      : []),
  ]);
  return (settled?.results[0] as { conversationId: string } | undefined) ?? null;
}

/**
 * Try again, for a reply that failed: it is `sending` again, and an outbox row asks for the job. False if the message
 * is not a failed email reply in this conversation.
 */
export async function retryEmailChannelSend(database: Database, workspaceId: string, conversationId: string, messageId: string): Promise<boolean> {
  const d1 = rawHandle(database);
  const failed = `EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND id = ?2 AND conversation_id = ?3 AND json_extract(metadata_json, '$.email.delivery') = 'failed')`;
  const [, reset] = await d1.batch([
    d1
      .prepare(`INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at) SELECT ?4, ?1, '${EMAIL_CHANNEL_SEND_TOPIC}', ?2, json_object('conversationId', ?3), ${DB_NOW_MS} WHERE ${failed}`)
      .bind(workspaceId, messageId, conversationId, newId('outbox')),
    d1
      .prepare(
        `UPDATE messages SET metadata_json = json_set(json_remove(metadata_json, '$.email.error'), '$.email.delivery', 'sending')
          WHERE workspace_id = ?1 AND id = ?2 AND conversation_id = ?3 AND json_extract(metadata_json, '$.email.delivery') = 'failed'`,
      )
      .bind(workspaceId, messageId, conversationId),
  ]);
  return reset?.meta.changes === 1;
}
