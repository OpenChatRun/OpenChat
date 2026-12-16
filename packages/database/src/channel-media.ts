/**
 * A customer's file on a WhatsApp (ADR-0026), Messenger (ADR-0027) or Telegram (ADR-0036) message, from the webhook to an attachment. The
 * message is stored at once with the file described under `<channel>.media` in its metadata, status `pending`; a job
 * fetches it into R2 and attaches it, or marks it `failed`. Each channel keeps its own description of where the file
 * is, which only its job reads.
 */
import { deterministicId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { attachmentKey } from './repositories';

export type MediaChannel = 'whatsapp' | 'messenger' | 'telegram';

export interface PendingChannelMedia<Ref> {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  websiteId: string;
  /** The identity that sent it, who uploads the file. */
  senderId: string;
  createdAt: number;
  media: Ref;
}

export interface ChannelMediaFile {
  attachmentId: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

/** The JSON path of a channel's file in a message's metadata. Fixed strings, never input. */
const path = (channel: MediaChannel) => (channel === 'whatsapp' ? '$.whatsapp.media' : channel === 'telegram' ? '$.telegram.media' : '$.messenger.media');

/** Null once the file is attached or has failed, or if the message is gone: there is nothing left to do. */
export async function pendingChannelMedia<Ref>(database: Database, channel: MediaChannel, workspaceId: string, messageId: string): Promise<PendingChannelMedia<Ref> | null> {
  const p = path(channel);
  const row = await rawHandle(database)
    .prepare(
      `SELECT m.workspace_id AS workspaceId, m.conversation_id AS conversationId, m.id AS messageId, c.website_id AS websiteId, m.sender_id AS senderId, m.created_at AS createdAt,
              json_extract(m.metadata_json, '${p}') AS media
         FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
        WHERE m.workspace_id = ?1 AND m.id = ?2 AND json_extract(m.metadata_json, '${p}.status') = 'pending'`,
    )
    .bind(workspaceId, messageId)
    .first<Omit<PendingChannelMedia<Ref>, 'media'> & { media: string }>();
  return row ? { ...row, media: JSON.parse(row.media) as Ref } : null;
}

/** Where a message's file is stored. Fixed by the message, so a retried job writes the same object. */
export async function channelMediaStorage(channel: MediaChannel, pending: Pick<PendingChannelMedia<unknown>, 'workspaceId' | 'conversationId' | 'messageId'>): Promise<{ attachmentId: string; storageKey: string }> {
  const attachmentId = await deterministicId('attachment', `${channel}|${pending.messageId}`);
  return {
    attachmentId,
    storageKey: attachmentKey(pending.workspaceId, pending.conversationId, attachmentId),
  };
}

/**
 * The stored file goes on its message, which becomes an image or a file message, in one batch. False if the
 * message is gone or no longer waiting, such as after erasure, in which case the caller deletes what it stored.
 * True when it is attached, by this call or an earlier run of the same job.
 */
export async function attachChannelMedia(database: Database, channel: MediaChannel, pending: PendingChannelMedia<unknown>, file: ChannelMediaFile): Promise<boolean> {
  const d1 = rawHandle(database);
  const p = path(channel);
  const waiting = `EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND id = ?2 AND json_extract(metadata_json, '${p}.status') = 'pending')`;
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
        `UPDATE messages SET message_type = CASE WHEN ?4 LIKE 'image/%' THEN 'image' ELSE 'file' END, metadata_json = json_remove(metadata_json, '${p}')
          WHERE workspace_id = ?1 AND id = ?2 AND EXISTS (SELECT 1 FROM attachments WHERE workspace_id = ?1 AND id = ?3 AND message_id = ?2)
            AND json_extract(metadata_json, '${p}.status') = 'pending'`,
      )
      .bind(pending.workspaceId, pending.messageId, file.attachmentId, file.contentType),
  ]);
  if (attached?.meta.changes === 1) return true;
  // Another run of the same job may have attached it first, under the same ID.
  return (await d1.prepare(`SELECT 1 AS found FROM attachments WHERE workspace_id = ?1 AND id = ?2 AND message_id = ?3`).bind(pending.workspaceId, file.attachmentId, pending.messageId).first()) !== null;
}

/** The file could not be kept: too large, of a type OpenChat does not store, or gone from Meta. The message says so. */
export async function failChannelMedia(database: Database, channel: MediaChannel, workspaceId: string, messageId: string): Promise<boolean> {
  const p = path(channel);
  const result = await rawHandle(database)
    .prepare(
      `UPDATE messages SET metadata_json = json_set(metadata_json, '${p}.status', 'failed')
        WHERE workspace_id = ?1 AND id = ?2 AND json_extract(metadata_json, '${p}.status') = 'pending'`,
    )
    .bind(workspaceId, messageId)
    .run();
  return result.meta.changes === 1;
}
