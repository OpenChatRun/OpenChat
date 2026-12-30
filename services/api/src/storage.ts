/**
 * The storage sweep (ADR-0049): in workspaces that ask for it, the messages of closed conversations that have been
 * quiet long enough move from D1 to a file in R2. The conversation stays, and reads the file when it is opened.
 *
 * The hour's cron queues one `storage.sweep` job per workspace with the setting. A job works through a chunk of
 * conversations, and queues the next round while there is more, up to a limit an hour, so a backlog clears over days
 * and never holds D1, which live traffic shares.
 *
 * For each conversation: read the next messages, write their file, read its size back, then commit one batch that
 * names the file and deletes exactly those messages, only if nothing changed meanwhile. The file is written first, so
 * a failure leaves the messages in D1, in both, or in the file. Never in neither. Everything is safe to repeat: a
 * file's name is fixed by its range, and a batch that already ran does nothing.
 */
import {
  auditStored,
  commitStored,
  encodeStoredFile,
  openDatabase,
  readForStorage,
  storageCandidates,
  storageDaysOf,
  storedPartIsNamed,
  storedPartKey,
  summarise,
  workspacesWithStorage,
  STORED_FILE_VERSION,
  type Database,
  type StorageWorkspace,
  type StoredFileMessage,
  type StoredPart,
} from '@openchat/database';
import { createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';

export const STORAGE_SWEEP_JOB = 'storage.sweep';

const WORKSPACES_PER_RUN = 200;
/** Conversations a job works through. Each is two reads, a file and a batch. */
export const CONVERSATIONS_PER_JOB = 50;
/** Conversations a job works on at the same time. */
const AT_ONCE = 5;
/** Jobs per workspace an hour: 2,000 conversations an hour, 48,000 a day. */
export const ROUNDS_PER_HOUR = 40;

export interface StorageSweepPayload {
  round: number;
  hour: number;
}

export function storageSweepJob(workspaceId: string, hour: number, round: number): JobEnvelope<StorageSweepPayload> {
  return {
    v: 1,
    type: STORAGE_SWEEP_JOB,
    id: newId('job'),
    idempotencyKey: `${STORAGE_SWEEP_JOB}:${workspaceId}:${hour}:${round}`,
    workspaceId,
    occurredAt: new Date().toISOString(),
    payload: { round, hour },
  };
}

/** From the hour's cron. Most installations have no workspace with the setting: then nothing is queued. */
export async function sweepStorage(env: Env, db: Database, scheduledTime: number): Promise<void> {
  const hour = Math.floor(scheduledTime / 3_600_000);
  const workspaces = await workspacesWithStorage(db, WORKSPACES_PER_RUN);
  if (workspaces.length > 0) await env.JOBS_QUEUE.sendBatch(workspaces.map((workspace) => ({ body: storageSweepJob(workspace.id, hour, 0) })));
}

export type StoreOutcome = { moved: number } | 'not_due' | 'changed';

/**
 * Moves the next file's worth of one conversation's messages. 'changed' when the conversation moved on between the
 * read and the batch: it is left for the next hour.
 */
export async function storeConversation(env: Pick<Env, 'ATTACHMENTS'>, db: Database, workspace: StorageWorkspace, conversationId: string): Promise<StoreOutcome> {
  const read = await readForStorage(db, workspace, conversationId);
  if (!read) return 'not_due';
  const last = read.messages.at(-1);
  // Nothing after the mark, though the conversation's count says otherwise: the mark catches up.
  const throughSeq = last ? last.seq : read.lastMessageSeq;
  const moved: StoredFileMessage[] = read.messages.filter((m) => !m.stays).map(({ stays: _stays, ...message }) => message);
  if (moved.length === 0) return (await commitStored(db, workspace, conversationId, read, { throughSeq, movedIds: [], summary: null })) ? { moved: 0 } : 'changed';

  const key = storedPartKey(workspace.id, conversationId, read.storedSeq + 1, throughSeq);
  const bytes = await encodeStoredFile({ v: STORED_FILE_VERSION, workspaceId: workspace.id, conversationId, messages: moved });
  await env.ATTACHMENTS.put(key, bytes, { httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' } });
  // Nothing is deleted on the word of a put alone.
  const written = await env.ATTACHMENTS.head(key);
  if (!written || written.size !== bytes.byteLength) throw new Error('storage_file_not_written');

  const publicSeqs = moved.map((m) => m.publicSeq).filter((seq): seq is number => seq !== null);
  const part: StoredPart = { key, firstSeq: read.storedSeq + 1, lastSeq: throughSeq, firstPublicSeq: publicSeqs[0] ?? null, lastPublicSeq: publicSeqs.at(-1) ?? null, messages: moved.length };
  const summary = summarise(read.storage, moved, part, read.lastMessageSeq);
  if (await commitStored(db, workspace, conversationId, read, { throughSeq, movedIds: moved.map((m) => m.id), summary })) return { moved: moved.length };
  // The messages are still in D1. The file is nobody's, unless another run of the same work named it first.
  if (!(await storedPartIsNamed(db, workspace.id, conversationId, key))) await env.ATTACHMENTS.delete(key);
  return 'changed';
}

export async function runStorageSweepJob(job: JobEnvelope, env: Env): Promise<void> {
  const log = createLogger();
  const db = openDatabase(env.DB);
  const workspaceId = job.workspaceId;
  if (!workspaceId) return;
  const { round, hour } = job.payload as StorageSweepPayload;
  // Read now, not from the job: the setting may have been changed or turned off since the hour began.
  const storageDays = await storageDaysOf(db, workspaceId);
  if (storageDays === null) return;
  const workspace: StorageWorkspace = { id: workspaceId, storageDays };
  const candidates = await storageCandidates(db, workspace, CONVERSATIONS_PER_JOB);
  let conversations = 0;
  let messages = 0;
  let stuck = 0;
  const one = async (conversationId: string) => {
    try {
      const outcome = await storeConversation(env, db, workspace, conversationId);
      if (typeof outcome === 'object') {
        conversations += 1;
        messages += outcome.moved;
      } else if (outcome === 'changed') stuck += 1;
    } catch (error) {
      // One conversation's failure leaves the rest to run. It is first in line again next hour.
      stuck += 1;
      log.error('storage_conversation_failed', { workspaceId, errorName: (error as Error).name });
    }
  };
  // A few at a time: each is mostly waiting on D1 and R2. On real Cloudflare one at a time took two minutes a job.
  for (let i = 0; i < candidates.length; i += AT_ONCE) await Promise.all(candidates.slice(i, i + AT_ONCE).map(one));
  if (conversations > 0) {
    await auditStored(db, workspace, { conversations, messages });
    log.info('storage_conversations_stored', { workspaceId, count: conversations });
  }
  // More to do, and this round got somewhere: the next round follows. Conversations that could not be moved stay at
  // the front of the list, so a round of nothing but those ends the hour's work.
  if (candidates.length === CONVERSATIONS_PER_JOB && stuck < candidates.length && round + 1 < ROUNDS_PER_HOUR) await env.JOBS_QUEUE.send(storageSweepJob(workspaceId, hour, round + 1));
}
