/**
 * Dispatch of committed events. It runs with no user, either right after a commit or from the cron sweep,
 * so each query filters on an ID from an outbox row. See docs/architecture/background-jobs.md.
 */
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { CONVERSATION_TAGS_JSON, MESSAGE_SELECT, type AssistantState, type ConversationChannel, type ConversationPriority, type ConversationStatus, type StoredMessage } from './repositories';

export interface OutboxRow {
  id: string;
  workspaceId: string;
  topic: string;
  aggregateId: string;
  payloadJson: string;
}

const COLUMNS = `id, workspace_id AS workspaceId, topic, aggregate_id AS aggregateId, payload_json AS payloadJson`;

/** Uses the partial index of pending rows, which stays small however large the table grows. */
export async function pendingOutboxFor(database: Database, workspaceId: string, aggregateIds: string[]): Promise<OutboxRow[]> {
  if (aggregateIds.length === 0) return [];
  const marks = aggregateIds.map((_, i) => `?${i + 2}`).join(', ');
  const { results } = await rawHandle(database)
    .prepare(`SELECT ${COLUMNS} FROM outbox WHERE dispatched_at IS NULL AND workspace_id = ?1 AND aggregate_id IN (${marks}) ORDER BY created_at, id`)
    .bind(workspaceId, ...aggregateIds)
    .all<OutboxRow>();
  return results;
}

/** Fewest attempts first, so that rows which keep failing cannot crowd out the rest. */
export async function staleOutbox(database: Database, olderThanMs: number, limit: number): Promise<OutboxRow[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT ${COLUMNS} FROM outbox WHERE dispatched_at IS NULL AND created_at < ${DB_NOW_MS} - ?1 ORDER BY attempts, created_at LIMIT ?2`)
    .bind(olderThanMs, limit)
    .all<OutboxRow>();
  return results;
}

export async function markOutboxDispatched(database: Database, id: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE outbox SET dispatched_at = ${DB_NOW_MS} WHERE id = ?1`).bind(id).run();
}

/** In chunks, so that one run stays cheap however far behind it is. */
export async function purgeDispatchedOutbox(database: Database, olderThanMs: number, limit: number): Promise<void> {
  await rawHandle(database)
    .prepare(`DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE dispatched_at IS NOT NULL AND dispatched_at < ${DB_NOW_MS} - ?1 LIMIT ?2)`)
    .bind(olderThanMs, limit)
    .run();
}

export async function recordOutboxFailure(database: Database, id: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE outbox SET attempts = attempts + 1 WHERE id = ?1`).bind(id).run();
}

/** Whether a message with this client ID is in the conversation, such as the greeting a visitor answered (ADR-0032). */
export async function hasClientMessage(database: Database, workspaceId: string, conversationId: string, clientMessageId: string): Promise<boolean> {
  const row = await rawHandle(database).prepare(`SELECT 1 AS found FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(workspaceId, conversationId, clientMessageId).first();
  return row !== null;
}

/** Whether the conversation opened with a member's message to a visitor on the site, which the visitor answered (ADR-0032 part 3). */
export async function opensWithInvite(database: Database, workspaceId: string, conversationId: string): Promise<boolean> {
  const row = await rawHandle(database).prepare(`SELECT 1 AS found FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND seq = 1 AND client_message_id LIKE 'invite:%'`).bind(workspaceId, conversationId).first();
  return row !== null;
}

export async function messageForDispatch(database: Database, workspaceId: string, messageId: string): Promise<(StoredMessage & { showAgentNames: boolean; conversationVersion: number | null; channel: ConversationChannel; spam: boolean }) | null> {
  const d1 = rawHandle(database);
  const message = await d1.prepare(`${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.id = ?2`).bind(workspaceId, messageId).first<StoredMessage>();
  if (!message) return null;
  const site = await d1
    .prepare(`SELECT s.settings_json AS settings, c.version, COALESCE(c.channel_kind, c.channel) AS channel, c.spam_at IS NOT NULL AS spam FROM conversations c JOIN websites s ON s.workspace_id = c.workspace_id AND s.id = c.website_id WHERE c.workspace_id = ?1 AND c.id = ?2`)
    .bind(workspaceId, message.conversationId)
    .first<{ settings: string | null; version: number; channel: ConversationChannel; spam: number }>();
  const settings = site?.settings ? (JSON.parse(site.settings) as { showAgentNames?: boolean }) : {};
  return { ...message, showAgentNames: settings.showAgentNames === true, conversationVersion: site?.version ?? null, channel: site?.channel ?? 'web', spam: site?.spam === 1 };
}

export function conversationForDispatch(database: Database, workspaceId: string, conversationId: string) {
  return rawHandle(database)
    .prepare(
      `SELECT id, version, status, priority, assigned_member_id AS assignedMemberId, team_id AS teamId, last_message_seq AS lastMessageSeq,
              last_message_at AS lastMessageAt, updated_at AS updatedAt, ${CONVERSATION_TAGS_JSON} AS tagsJson, assistant_state AS assistantState,
              (c.status = 'resolved'
                AND EXISTS (SELECT 1 FROM assistant_settings s WHERE s.workspace_id = c.workspace_id AND s.website_id = c.website_id AND s.learn = 1)
                AND NOT EXISTS (SELECT 1 FROM assistant_learned l WHERE l.workspace_id = c.workspace_id AND l.conversation_id = c.id
                                   AND (l.learned_seq >= c.last_message_seq OR l.status IN ('approved', 'rejected')))) AS assistantLearnDue,
              spam_at IS NOT NULL AS spam
         FROM conversations c WHERE workspace_id = ?1 AND id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<{
      id: string;
      version: number;
      status: ConversationStatus;
      priority: ConversationPriority;
      assignedMemberId: string | null;
      teamId: string | null;
      lastMessageSeq: number;
      lastMessageAt: number | null;
      updatedAt: number;
      tagsJson: string;
      assistantState: AssistantState | null;
      /** Resolved, on a website whose assistant learns, with something new to learn from (ADR-0022 step 3). */
      assistantLearnDue: number;
      spam: number;
    }>();
}

/** Never put on a message. A message can no longer claim one this old, so that deleting it cannot race a send. */
export async function staleAttachments(database: Database, olderThanMs: number, limit: number): Promise<{ id: string; storageKey: string }[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT id, storage_key AS storageKey FROM attachments WHERE message_id IS NULL AND created_at < ${DB_NOW_MS} - ?1 ORDER BY created_at LIMIT ?2`)
    .bind(olderThanMs, limit)
    .all<{ id: string; storageKey: string }>();
  return results;
}

/** One statement for the whole sweep. A file a message claimed in the meantime keeps its row. */
export async function deleteUnclaimedAttachments(database: Database, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await rawHandle(database).prepare(`DELETE FROM attachments WHERE id IN (SELECT value FROM json_each(?1)) AND message_id IS NULL`).bind(JSON.stringify(ids)).run();
}
