/**
 * What goes out to a Meta channel, WhatsApp (ADR-0026) or Messenger (ADR-0027), or to Telegram (ADR-0036): replies by
 * members and the AI assistant, and Meta's statuses for them. Shared by the channels, which differ only in the table
 * and the metadata path they use. Telegram has no statuses, so its parts stay `sent` or `failed`.
 *
 * A reply is committed first with `<channel>.delivery = 'sending'` in its metadata (message-statements.ts), then a job
 * sends it, part by part. Each part Meta accepts is a row in the channel's `_sent` table, so a retried job does not send
 * it again. Meta's statuses then move each row on, and the message's own delivery is the least advanced of its parts,
 * or failed if any failed.
 *
 * These take the workspace ID from the caller: a job's envelope, a webhook whose signature was checked, or a member's
 * request whose workspace context was checked in core.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

export type SendChannel = 'whatsapp' | 'messenger' | 'telegram';
export type ChannelDelivery = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
/**
 * Why a part failed: a reason of OpenChat's, Meta's error code, or on Telegram `blocked` (the customer blocked the bot)
 * or Telegram's code and description, which names what was wrong and holds nothing of the customer's.
 */
export type ChannelSendError = 'window_closed' | 'not_connected' | 'unavailable' | 'blocked' | `meta:${number}` | `telegram:${number}:${string}`;
export type ChannelStatus = 'sent' | 'delivered' | 'read' | 'failed';

/** Fixed strings, never input. */
const SHAPE = {
  whatsapp: { table: 'whatsapp_sent', key: 'wamid', path: '$.whatsapp', topic: 'whatsapp.send_requested' },
  messenger: { table: 'messenger_sent', key: 'mid', path: '$.messenger', topic: 'messenger.send_requested' },
  telegram: { table: 'telegram_sent', key: 'telegram_id', path: '$.telegram', topic: 'telegram.send_requested' },
} as const;

/** An outbox row asking for a reply to be sent again, after Try again. The dispatcher queues the send job. */
export const sendTopic = (channel: SendChannel) => SHAPE[channel].topic;

/** Parts Meta accepted already, by an earlier run of the job. */
export function sentPartsStatement(d1: D1Database, channel: SendChannel, workspaceId: string, messageId: string): D1PreparedStatement {
  return d1.prepare(`SELECT part FROM ${SHAPE[channel].table} WHERE workspace_id = ?1 AND message_id = ?2 AND status <> 'failed' ORDER BY part`).bind(workspaceId, messageId);
}

/**
 * The message's delivery from its parts, with the reason of the first that failed. `sending` is left alone unless
 * `fromSending`: while the job runs, the parts it has not sent yet would make a status too early.
 */
function settle(d1: D1Database, channel: SendChannel, workspaceId: string, messageId: string, fromSending: boolean): D1PreparedStatement {
  const { table, path } = SHAPE[channel];
  return d1
    .prepare(
      `WITH parts AS (SELECT status, error FROM ${table} WHERE workspace_id = ?1 AND message_id = ?2),
            failure AS (SELECT error FROM parts WHERE status = 'failed' LIMIT 1),
            least AS (SELECT CASE MIN(CASE status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 ELSE 3 END) WHEN 1 THEN 'sent' WHEN 2 THEN 'delivered' ELSE 'read' END AS status FROM parts)
       UPDATE messages SET metadata_json = CASE
           WHEN EXISTS (SELECT 1 FROM failure) THEN json_set(metadata_json, '${path}.delivery', 'failed', '${path}.error',
             (SELECT CASE WHEN error = 'meta:131047' THEN json_object('reason', 'window_closed', 'code', 131047)
                          WHEN error LIKE 'meta:%' THEN json_object('reason', 'meta', 'code', CAST(substr(error, 6) AS INTEGER))
                          WHEN error LIKE 'telegram:%' THEN json_object('reason', 'telegram', 'code', CAST(substr(error, 10) AS INTEGER),
                            'description', substr(error, 10 + instr(substr(error, 10), ':')))
                          ELSE json_object('reason', COALESCE(error, 'unavailable')) END FROM failure))
           ELSE json_set(json_remove(metadata_json, '${path}.error'), '${path}.delivery', (SELECT status FROM least)) END
        WHERE workspace_id = ?1 AND id = ?2 AND EXISTS (SELECT 1 FROM parts)
          AND json_extract(metadata_json, '${path}.delivery') ${fromSending ? `= 'sending'` : `IN ('sent', 'delivered', 'read', 'failed')`}`,
    )
    .bind(workspaceId, messageId);
}

/**
 * A part Meta accepted. False if the message has gone meanwhile, as by erasure, and nothing more should be sent.
 * `sentAt` is when the request to Meta began, kept as the row's `created_at`: Messenger's reads name a moment on Meta's
 * clock, which is the part's own time at Meta, earlier than Meta's answer.
 */
export async function recordChannelSent(database: Database, channel: SendChannel, workspaceId: string, messageId: string, part: number, metaId: string, sentAt?: number): Promise<boolean> {
  const { table, key } = SHAPE[channel];
  const d1 = rawHandle(database);
  const result = await d1
    .prepare(
      `INSERT INTO ${table} (${key}, workspace_id, message_id, part, status, created_at, updated_at)
       SELECT ?1, workspace_id, id, ?3, 'sent', COALESCE(?5, ${DB_NOW_MS}), ${DB_NOW_MS} FROM messages WHERE workspace_id = ?2 AND id = ?4
       ON CONFLICT DO NOTHING`,
    )
    .bind(metaId, workspaceId, part, messageId, sentAt ?? null)
    .run();
  if (result.meta.changes === 1) return true;
  return (await d1.prepare(`SELECT 1 AS found FROM messages WHERE workspace_id = ?1 AND id = ?2`).bind(workspaceId, messageId).first()) !== null;
}

/**
 * A part that could not be sent, and why. It is a row like the others, under a made-up Meta ID, so that the message's
 * delivery is worked out in one place. With no part, the first not yet sent.
 */
export async function failChannelPart(database: Database, channel: SendChannel, workspaceId: string, messageId: string, error: ChannelSendError, part?: number): Promise<void> {
  const { table, key } = SHAPE[channel];
  await rawHandle(database)
    .prepare(
      `INSERT INTO ${table} (${key}, workspace_id, message_id, part, status, error, created_at, updated_at)
       SELECT 'openchat-failed:' || id || ':' || CAST(p.part AS INTEGER), workspace_id, id, CAST(p.part AS INTEGER), 'failed', ?3, ${DB_NOW_MS}, ${DB_NOW_MS}
         FROM messages, (SELECT COALESCE(?4, (SELECT COALESCE(MAX(part), -1) + 1 FROM ${table} WHERE workspace_id = ?1 AND message_id = ?2)) AS part) p
        WHERE workspace_id = ?1 AND id = ?2
       ON CONFLICT DO NOTHING`,
    )
    .bind(workspaceId, messageId, error, part ?? null)
    .run();
}

/** The job is done with the message: its delivery now comes from its parts. Null if another run settled it first. */
export async function finishChannelSend(database: Database, channel: SendChannel, workspaceId: string, messageId: string): Promise<ChannelDelivery | null> {
  const d1 = rawHandle(database);
  const [settled, now] = await d1.batch([
    settle(d1, channel, workspaceId, messageId, true),
    d1.prepare(`SELECT json_extract(metadata_json, '${SHAPE[channel].path}.delivery') AS delivery FROM messages WHERE workspace_id = ?1 AND id = ?2`).bind(workspaceId, messageId),
  ]);
  return settled?.meta.changes === 1 ? ((now?.results[0] as { delivery: ChannelDelivery } | undefined)?.delivery ?? null) : null;
}

const rank = (value: string) => `CASE ${value} WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END`;

/**
 * Meta's status for a part, from a webhook for this workspace. A status only moves forward, since Meta may deliver them
 * out of order; failed can follow any but read. Null if the part is unknown, or nothing changed.
 */
export async function applyChannelStatus(
  database: Database,
  channel: SendChannel,
  workspaceId: string,
  metaId: string,
  status: ChannelStatus,
  errorCode: number | null,
): Promise<{ conversationId: string; messageId: string } | null> {
  const { table, key } = SHAPE[channel];
  const d1 = rawHandle(database);
  const part = await d1
    .prepare(`SELECT s.message_id AS messageId, m.conversation_id AS conversationId FROM ${table} s JOIN messages m ON m.workspace_id = s.workspace_id AND m.id = s.message_id WHERE s.${key} = ?1 AND s.workspace_id = ?2`)
    .bind(metaId, workspaceId)
    .first<{ messageId: string; conversationId: string }>();
  if (!part) return null;
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE ${table} SET status = ?3, error = CASE WHEN ?3 = 'failed' THEN ?4 END, updated_at = ${DB_NOW_MS}
          WHERE ${key} = ?1 AND workspace_id = ?2 AND status <> 'failed' AND ((?3 = 'failed' AND status <> 'read') OR ${rank('?3')} > ${rank('status')})`,
      )
      .bind(metaId, workspaceId, status, status === 'failed' ? `meta:${errorCode ?? 0}` : null),
    settle(d1, channel, workspaceId, part.messageId, false),
  ]);
  return moved?.meta.changes === 1 ? part : null;
}

/**
 * Moves forward, to `status`, every part of the given messages that Meta took at or before `before`. For Messenger,
 * whose deliveries and reads name a moment, not a message. Returns the messages whose parts moved.
 */
export async function applyChannelStatusBefore(
  database: Database,
  channel: SendChannel,
  workspaceId: string,
  candidates: { messageId: string; conversationId: string }[],
  status: 'delivered' | 'read',
  before: number,
): Promise<{ conversationId: string; messageId: string }[]> {
  if (candidates.length === 0) return [];
  const { table } = SHAPE[channel];
  const d1 = rawHandle(database);
  const results = await d1.batch(
    candidates.flatMap(({ messageId }) => [
      d1
        .prepare(
          `UPDATE ${table} SET status = ?3, updated_at = ${DB_NOW_MS}
            WHERE workspace_id = ?1 AND message_id = ?2 AND created_at <= ?4 AND status <> 'failed' AND ${rank('?3')} > ${rank('status')}`,
        )
        .bind(workspaceId, messageId, status, before),
      settle(d1, channel, workspaceId, messageId, false),
    ]),
  );
  return candidates.filter((_, index) => (results[index * 2]?.meta.changes ?? 0) > 0);
}

/**
 * Try again, for a reply that failed: its failed parts are forgotten, so the job sends them and those after them.
 * Parts that went are not sent twice. False if the message is not a failed reply on this channel in this conversation.
 */
export async function retryChannelSend(database: Database, channel: SendChannel, workspaceId: string, conversationId: string, messageId: string): Promise<boolean> {
  const { table, path, topic } = SHAPE[channel];
  const d1 = rawHandle(database);
  const failed = `EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND id = ?2 AND conversation_id = ?3 AND json_extract(metadata_json, '${path}.delivery') = 'failed')`;
  const [, , reset] = await d1.batch([
    d1.prepare(`INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at) SELECT ?4, ?1, '${topic}', ?2, json_object('conversationId', ?3), ${DB_NOW_MS} WHERE ${failed}`).bind(workspaceId, messageId, conversationId, newId('outbox')),
    d1.prepare(`DELETE FROM ${table} WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'failed' AND ${failed}`).bind(workspaceId, messageId, conversationId),
    d1
      .prepare(
        `UPDATE messages SET metadata_json = json_set(json_remove(metadata_json, '${path}.error'), '${path}.delivery', 'sending')
          WHERE workspace_id = ?1 AND id = ?2 AND conversation_id = ?3 AND json_extract(metadata_json, '${path}.delivery') = 'failed'`,
      )
      .bind(workspaceId, messageId, conversationId),
  ]);
  return reset?.meta.changes === 1;
}
