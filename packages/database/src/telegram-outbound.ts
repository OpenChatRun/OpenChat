/**
 * What goes out to Telegram (ADR-0036 step 2): replies by members and the AI assistant. How parts are recorded and
 * settled is shared with WhatsApp and Messenger, in channel-outbound. Telegram sends no receipts, so a reply is `sent`
 * once Telegram took all of it, or `failed`.
 *
 * These take the workspace ID from the caller: a job's envelope, or a member's request whose workspace context was
 * checked in core.
 */
import { rawHandle, type Database } from './internal/handle';
import { failChannelPart, finishChannelSend, recordChannelSent, retryChannelSend, sendTopic, sentPartsStatement, type ChannelSendError } from './channel-outbound';

export const TELEGRAM_SEND_TOPIC = sendTopic('telegram');

/**
 * Whether the customer has blocked the website's bot, for a query with conversations as c. The contact is theirs alone,
 * made from their user ID with the bot, so any of their identities says.
 */
export const TELEGRAM_BLOCKED = `(SELECT MAX(ti.blocked) FROM telegram_identities ti WHERE ti.workspace_id = c.workspace_id AND ti.contact_id = c.contact_id)`;

export interface TelegramReplyFile {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface TelegramReply {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  websiteId: string;
  content: string;
  files: TelegramReplyFile[];
  /** Who it goes to: the customer's user ID with a bot. Null if there is none, as after erasure. */
  recipient: { botId: string; userId: string; blocked: boolean } | null;
  /** Parts Telegram took already, by an earlier run of the job. */
  sent: number[];
  /** A flow question's choices (ADR-0042 step 3), as JSON. Null for anything else. */
  choicesJson: string | null;
}

/** A reply still to send. Null once it is sent or failed, or if it is not one, or is gone. */
export async function telegramReplyToSend(database: Database, workspaceId: string, messageId: string): Promise<TelegramReply | null> {
  const d1 = rawHandle(database);
  const [main, files, sent] = await d1.batch([
    d1
      .prepare(
        `SELECT m.workspace_id AS workspaceId, m.conversation_id AS conversationId, m.id AS messageId, c.website_id AS websiteId, m.content,
                json_extract(m.metadata_json, '$.flow.choices') AS choicesJson,
                (SELECT json_object('botId', ti.bot_id, 'userId', ti.user_id, 'blocked', ti.blocked) FROM telegram_identities ti
                  WHERE ti.workspace_id = c.workspace_id AND ti.contact_id = c.contact_id ORDER BY ti.updated_at DESC LIMIT 1) AS recipient
           FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
          WHERE m.workspace_id = ?1 AND m.id = ?2 AND c.channel_kind = 'telegram' AND m.visibility = 'public'
            AND json_extract(m.metadata_json, '$.telegram.delivery') = 'sending'`,
      )
      .bind(workspaceId, messageId),
    d1
      .prepare(
        `SELECT id, storage_key AS storageKey, filename, content_type AS contentType, size FROM attachments
          WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'ready' ORDER BY created_at, id`,
      )
      .bind(workspaceId, messageId),
    sentPartsStatement(d1, 'telegram', workspaceId, messageId),
  ]);
  const row = main?.results[0] as (Omit<TelegramReply, 'files' | 'recipient' | 'sent'> & { recipient: string | null }) | undefined;
  if (!row) return null;
  const recipient = row.recipient ? (JSON.parse(row.recipient) as { botId: string; userId: string; blocked: number }) : null;
  return {
    ...row,
    recipient: recipient ? { botId: recipient.botId, userId: recipient.userId, blocked: recipient.blocked === 1 } : null,
    files: (files?.results ?? []) as unknown as TelegramReplyFile[],
    sent: ((sent?.results ?? []) as { part: number }[]).map((r) => r.part),
  };
}

export const recordTelegramSent = (database: Database, workspaceId: string, messageId: string, part: number, telegramId: string) => recordChannelSent(database, 'telegram', workspaceId, messageId, part, telegramId);
export const failTelegramPart = (database: Database, workspaceId: string, messageId: string, error: ChannelSendError, part?: number) => failChannelPart(database, 'telegram', workspaceId, messageId, error, part);
export const finishTelegramSend = (database: Database, workspaceId: string, messageId: string) => finishChannelSend(database, 'telegram', workspaceId, messageId);
export const retryTelegramSend = (database: Database, workspaceId: string, conversationId: string, messageId: string) => retryChannelSend(database, 'telegram', workspaceId, conversationId, messageId);
