/**
 * The storage sweep's side of D1 (ADR-0049): which conversations have messages to move, the messages themselves, and
 * the one batch that records a file and deletes what is in it. Not scoped to a member: the sweep is the system's.
 * See docs/architecture/data-model.md#messages-in-file-storage.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { PREVIEW_CHARS } from './repositories';
import { partsOf, type StoredFileMessage, type StoredPart } from './message-storage';

const DAY_MS = 86_400_000;

export interface StorageWorkspace {
  id: string;
  storageDays: number;
}

/** Workspaces that move old messages to file storage. */
export async function workspacesWithStorage(database: Database, limit: number): Promise<StorageWorkspace[]> {
  const { results } = await rawHandle(database).prepare(`SELECT id, storage_days AS storageDays FROM workspaces WHERE storage_days IS NOT NULL ORDER BY id LIMIT ?1`).bind(limit).all<StorageWorkspace>();
  return results;
}

/** What the setting is now, or null when it is off or the workspace is gone. */
export async function storageDaysOf(database: Database, workspaceId: string): Promise<number | null> {
  const row = await rawHandle(database).prepare(`SELECT storage_days AS days FROM workspaces WHERE id = ?1`).bind(workspaceId).first<{ days: number | null }>();
  return row?.days ?? null;
}

/** A conversation the sweep may work on, for a query with conversations as c. ?1 is the workspace and ?3 the days. */
const DUE = `c.workspace_id = ?1 AND c.last_message_seq > c.stored_seq AND c.status IN ('resolved', 'archived')
   AND c.last_message_at < ${DB_NOW_MS} - ?3 * ${DAY_MS} AND c.spam_at IS NULL`;

/**
 * Closed conversations, quiet for the workspace's days, with messages the sweep has not looked at: the longest quiet
 * first. Read from conversations_storage_idx, which holds only conversations with something left to look at, so a
 * workspace whose history is all in storage costs nothing to ask.
 */
export async function storageCandidates(database: Database, workspace: StorageWorkspace, limit: number): Promise<string[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT c.id FROM conversations c INDEXED BY conversations_storage_idx WHERE ${DUE.replace('?3', '?2')} ORDER BY c.last_message_at LIMIT ?3`)
    .bind(workspace.id, workspace.storageDays, limit)
    .all<{ id: string }>();
  return results.map((row) => row.id);
}

/** A message the sweep read, and whether it stays in D1 for good: one with files, or a WhatsApp template (ADR-0034). */
export interface SweepMessage extends StoredFileMessage {
  stays: boolean;
}

export interface StoredSummary {
  partsJson: string;
  messages: number;
  publicMessages: number;
  lastMessageJson: string | null;
  opening: string | null;
  firstReplyAt: number | null;
  assistant: number;
  greetingId: string | null;
  memberRepliesJson: string;
}

export interface SweepRead {
  /** As read. The batch that moves the messages holds only if both are still so. */
  storedSeq: number;
  lastMessageSeq: number;
  storage: StoredSummary | null;
  /** The next messages after `storedSeq`, oldest first. */
  messages: SweepMessage[];
}

/** No file is larger than this many messages, or about this much text, so that reading one back stays cheap. */
export const STORED_PART_MESSAGES = 1000;
export const STORED_PART_CHARS = 1_000_000;

/**
 * The next messages of a conversation the sweep has not looked at, up to one file's worth, with the conversation's
 * place and its storage row from the same moment. Null if the conversation is not due, or not this workspace's.
 * Sizes are read first, so that a conversation of long emails is never loaded whole.
 */
export async function readForStorage(database: Database, workspace: StorageWorkspace, conversationId: string): Promise<SweepRead | null> {
  const d1 = rawHandle(database);
  const w = workspace.id;
  const [place, sizes] = await d1.batch([
    d1.prepare(`SELECT c.stored_seq AS storedSeq, c.last_message_seq AS lastMessageSeq FROM conversations c WHERE c.id = ?2 AND ${DUE}`).bind(w, conversationId, workspace.storageDays),
    d1
      .prepare(
        `SELECT m.seq, length(m.content) + COALESCE((SELECT SUM(length(t.content)) FROM message_translations t WHERE t.workspace_id = m.workspace_id AND t.message_id = m.id), 0) AS chars
           FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
          WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.seq > c.stored_seq ORDER BY m.seq LIMIT ?3`,
      )
      .bind(w, conversationId, STORED_PART_MESSAGES),
  ]);
  const at = place?.results[0] as { storedSeq: number; lastMessageSeq: number } | undefined;
  if (!at) return null;
  let chars = 0;
  let through = at.storedSeq;
  for (const row of sizes?.results as { seq: number; chars: number }[]) {
    chars += row.chars;
    // Always at least one, however long.
    if (through > at.storedSeq && chars > STORED_PART_CHARS) break;
    through = row.seq;
  }
  const [rows, storage] = await d1.batch([
    d1
      .prepare(
        `SELECT m.id, m.seq, m.public_seq AS publicSeq, m.client_message_id AS clientMessageId, m.sender_type AS senderType, m.sender_id AS senderId, m.message_type AS type, m.visibility,
                m.content, m.metadata_json AS metadataJson, m.created_at AS createdAt, m.assistant_id AS assistantId, m.original_language AS originalLanguage,
                (SELECT COALESCE(json_group_array(json_object('language', t.language, 'content', t.content, 'model', t.model, 'createdAt', t.created_at)), '[]')
                   FROM message_translations t WHERE t.workspace_id = m.workspace_id AND t.message_id = m.id) AS translationsJson,
                (EXISTS (SELECT 1 FROM attachments a WHERE a.workspace_id = m.workspace_id AND a.message_id = m.id)
                  OR json_extract(m.metadata_json, '$.whatsapp.template.name') IS NOT NULL) AS stays
           FROM messages m WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.seq > ?3 AND m.seq <= ?4 ORDER BY m.seq`,
      )
      .bind(w, conversationId, at.storedSeq, through),
    d1
      .prepare(
        `SELECT parts_json AS partsJson, messages, public_messages AS publicMessages, last_message_json AS lastMessageJson, opening, first_reply_at AS firstReplyAt, assistant,
                greeting_id AS greetingId, member_replies_json AS memberRepliesJson FROM conversation_storage WHERE workspace_id = ?1 AND conversation_id = ?2`,
      )
      .bind(w, conversationId),
  ]);
  const messages = (rows?.results as (Omit<SweepMessage, 'translations' | 'stays'> & { translationsJson: string; stays: number })[]).map(({ translationsJson, stays, ...row }) => ({
    ...row,
    translations: JSON.parse(translationsJson) as StoredFileMessage['translations'],
    stays: stays === 1,
  }));
  return { storedSeq: at.storedSeq, lastMessageSeq: at.lastMessageSeq, storage: (storage?.results[0] as StoredSummary | undefined) ?? null, messages };
}

const first = (text: string, chars: number) => Array.from(text).slice(0, chars).join('');

/** A person's reply, as Analytics counts one: a member's, public, and not the assistant's. */
const byAPerson = (m: StoredFileMessage) => m.senderType === 'member' && m.visibility === 'public' && m.assistantId === null;

/**
 * The storage row after `moved` joins what it already holds: what the inbox, the contact page and Analytics read from
 * messages, kept for the ones that leave D1. `part` is their file, or null when nothing moved.
 */
export function summarise(existing: StoredSummary | null, moved: StoredFileMessage[], part: StoredPart | null, lastMessageSeq: number): StoredSummary {
  const replies = JSON.parse(existing?.memberRepliesJson ?? '{}') as Record<string, number>;
  let firstReplyAt = existing?.firstReplyAt ?? null;
  let greetingId = existing?.greetingId ?? null;
  let opening = existing?.opening ?? null;
  // The preview is of the conversation's last message. If that one is not in a file, the inbox reads it from D1.
  let lastMessageJson: string | null = null;
  for (const m of moved) {
    if (byAPerson(m)) {
      if (firstReplyAt === null || m.createdAt < firstReplyAt) firstReplyAt = m.createdAt;
      if (m.senderId !== null) replies[m.senderId] = (replies[m.senderId] ?? 0) + 1;
    }
    if (m.seq === 1 && m.senderType === 'system' && m.metadataJson !== null) {
      const id = (JSON.parse(m.metadataJson) as { greeting?: { id?: unknown } }).greeting?.id;
      if (typeof id === 'string') greetingId = id;
    }
    if (opening === null && m.senderType === 'visitor' && m.content !== '') opening = first(m.content, 100);
    if (m.seq === lastMessageSeq) {
      lastMessageJson = JSON.stringify({
        text: first(m.content, PREVIEW_CHARS),
        senderType: m.assistantId !== null ? 'assistant' : m.senderType,
        senderId: m.senderType === 'member' && m.assistantId === null ? m.senderId : null,
        type: m.type,
      });
    }
  }
  return {
    partsJson: JSON.stringify(part ? [...partsOf(existing?.partsJson ?? '[]'), part] : partsOf(existing?.partsJson ?? '[]')),
    messages: (existing?.messages ?? 0) + moved.length,
    publicMessages: (existing?.publicMessages ?? 0) + moved.filter((m) => m.visibility === 'public').length,
    lastMessageJson,
    opening,
    firstReplyAt,
    assistant: existing?.assistant === 1 || moved.some((m) => m.assistantId !== null) ? 1 : 0,
    greetingId,
    memberRepliesJson: JSON.stringify(replies),
  };
}

/**
 * One batch: the storage row as it is to be, the moved messages deleted, and the conversation marked as looked at up
 * to `throughSeq`. Every statement holds only if the conversation is still due and still where it was read, and the
 * workspace's setting is unchanged; the conversation's mark is moved last, since the others test it. False when
 * nothing was done: a message arrived, it was reopened, the setting changed, or another sweep got there first.
 *
 * Messages are deleted by ID, exactly those in the file. Their translations and what was sent to a channel for them go
 * by cascade. With nothing moved, only the mark moves.
 */
export async function commitStored(
  database: Database,
  workspace: StorageWorkspace,
  conversationId: string,
  read: Pick<SweepRead, 'storedSeq' | 'lastMessageSeq'>,
  input: { throughSeq: number; movedIds: string[]; summary: StoredSummary | null },
): Promise<boolean> {
  const d1 = rawHandle(database);
  // ?1 workspace, ?2 conversation, ?3 days, ?4 and ?5 where it was read.
  const held = `EXISTS (SELECT 1 FROM conversations c WHERE c.id = ?2 AND ${DUE} AND c.stored_seq = ?4 AND c.last_message_seq = ?5
                 AND (SELECT storage_days FROM workspaces WHERE id = ?1) = ?3)`;
  const binds = [workspace.id, conversationId, workspace.storageDays, read.storedSeq, read.lastMessageSeq] as const;
  const s = input.summary;
  const results = await d1.batch([
    ...(s
      ? [
          d1
            .prepare(
              `INSERT INTO conversation_storage (workspace_id, conversation_id, through_seq, parts_json, messages, public_messages, last_message_json, opening, first_reply_at,
                                                 assistant, greeting_id, member_replies_json, stored_at)
               SELECT ?1, ?2, CAST(?6 AS INTEGER), ?7, CAST(?8 AS INTEGER), CAST(?9 AS INTEGER), ?10, ?11, CAST(?12 AS INTEGER), CAST(?13 AS INTEGER), ?14, ?15, ${DB_NOW_MS} WHERE ${held}
               ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET through_seq = excluded.through_seq, parts_json = excluded.parts_json, messages = excluded.messages,
                 public_messages = excluded.public_messages, last_message_json = excluded.last_message_json, opening = excluded.opening, first_reply_at = excluded.first_reply_at,
                 assistant = excluded.assistant, greeting_id = excluded.greeting_id, member_replies_json = excluded.member_replies_json, stored_at = excluded.stored_at`,
            )
            .bind(...binds, input.throughSeq, s.partsJson, s.messages, s.publicMessages, s.lastMessageJson, s.opening, s.firstReplyAt, s.assistant, s.greetingId, s.memberRepliesJson),
          d1.prepare(`DELETE FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND id IN (SELECT value FROM json_each(?6)) AND ${held}`).bind(...binds, JSON.stringify(input.movedIds)),
        ]
      : []),
    d1
      .prepare(
        `UPDATE conversations SET stored_seq = CAST(?6 AS INTEGER) WHERE workspace_id = ?1 AND id = ?2 AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = ?2 AND ${DUE} AND c.stored_seq = ?4
            AND c.last_message_seq = ?5 AND (SELECT storage_days FROM workspaces WHERE id = ?1) = ?3) RETURNING id`,
      )
      .bind(...binds, input.throughSeq),
  ]);
  return (results.at(-1)?.results.length ?? 0) === 1;
}

/** Whether a file is one the conversation's storage row names. After a batch that did nothing, any other is nobody's. */
export async function storedPartIsNamed(database: Database, workspaceId: string, conversationId: string, key: string): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(`SELECT 1 AS found FROM conversation_storage s, json_each(s.parts_json) p WHERE s.workspace_id = ?1 AND s.conversation_id = ?2 AND p.value ->> 'key' = ?3`)
    .bind(workspaceId, conversationId, key)
    .first();
  return row !== null;
}

/** What a run of the sweep did in a workspace, for the audit log. IDs and counts only. */
export async function auditStored(database: Database, workspace: StorageWorkspace, counts: { conversations: number; messages: number }): Promise<void> {
  await rawHandle(database)
    .prepare(
      `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
       VALUES (?1, ?2, 'system', NULL, 'conversations.stored', 'workspace', ?2, json_object('conversations', CAST(?3 AS INTEGER), 'messages', CAST(?4 AS INTEGER), 'storageDays', CAST(?5 AS INTEGER)), ${DB_NOW_MS})`,
    )
    .bind(newId('audit'), workspace.id, counts.conversations, counts.messages, workspace.storageDays)
    .run();
}
