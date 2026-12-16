/** What the Telegram routes and jobs need from the environment (ADR-0036). Kept out of routes/, which may not reach the database. */
import type { DataKeys } from '@openchat/auth';
import { fetchTelegramMedia, giveUpTelegramSend, receiveTelegramUpdate, sendTelegramReply, type TelegramDeps } from '@openchat/core';
import { failTelegramMedia, findTelegramConnection, getInstallation, openDatabase, pendingTelegramMedia, type TelegramConnectionWithSecrets } from '@openchat/database';
import { AppError, createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Context } from 'hono';
import type { AppEnv } from './context';
import { dispatchSoon } from './dispatch';
import type { Env } from './env';
import { announceUpdated, dataKeysFor } from './whatsapp';

const fetcher = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);

/** Shared with Cloud, whose organisation admins reach the same functions. */
export async function telegramDeps(env: Env): Promise<TelegramDeps> {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  if (!installation) throw new AppError(503, 'not_initialized', 'This installation has not been initialised');
  return { db, keys: await dataKeysFor(env), fetcher, publicBaseUrl: installation.publicBaseUrl };
}

/** The connection Telegram's webhook names, with the keys to check it. Null for any reason to answer 404. */
export async function telegramWebhookConnection(env: Env, connectionId: string): Promise<{ keys: DataKeys; connection: TelegramConnectionWithSecrets } | null> {
  const keys = await dataKeysFor(env);
  if (!keys) return null;
  const connection = await findTelegramConnection(openDatabase(env.DB), connectionId);
  return connection ? { keys, connection } : null;
}

export const TELEGRAM_MEDIA_JOB = 'telegram.media';
export const TELEGRAM_SEND_JOB = 'telegram.send';

const job = <P>(type: string, key: string, workspaceId: string, payload: P): JobEnvelope<P> => ({
  v: 1,
  type,
  id: newId('job'),
  idempotencyKey: `${type}:${key}`,
  workspaceId,
  occurredAt: new Date().toISOString(),
  payload,
});

/**
 * Stores one update, then hands the rest on: the outbox to the inbox and push, and each file to a job. A failure
 * throws, so that Telegram sends the update again; what was stored is then found, not repeated.
 */
export async function storeTelegramUpdate(c: Context<AppEnv>, connection: TelegramConnectionWithSecrets, body: unknown): Promise<void> {
  const workspaceId = connection.workspaceId;
  const received = await receiveTelegramUpdate(openDatabase(c.env.DB), connection, body);
  if (received.ignored) c.get('log').info('telegram_update_ignored', { workspaceId });
  if (received.written.length > 0) dispatchSoon(c, workspaceId, received.written);
  if (received.media.length > 0) await c.env.JOBS_QUEUE.sendBatch(received.media.map((messageId) => ({ body: job(TELEGRAM_MEDIA_JOB, messageId, workspaceId, { messageId }) })));
  if (received.refused > 0) c.get('log').warn('telegram_conversation_refused', { workspaceId, count: received.refused });
}

/** Fetches a message's file from Telegram. Members with the conversation open hear that it changed. */
export async function runTelegramMediaJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const result = await fetchTelegramMedia({ db: openDatabase(env.DB), keys: await dataKeysFor(env), fetcher, store: env.ATTACHMENTS }, workspaceId, messageId);
  if (result.outcome === 'nothing') return;
  createLogger({ workspaceId }).info(result.outcome === 'attached' ? 'telegram_media_attached' : 'telegram_media_failed', { jobType: job.type });
  await announceUpdated(env, [{ workspaceId, conversationId: result.conversationId, messageId }]);
}

/** `round` tells a Try again's job from the first: each is a job of its own. The job does nothing for a reply already settled. */
export const telegramSendJob = (workspaceId: string, messageId: string, round: string) => job(TELEGRAM_SEND_JOB, `${messageId}:${round}`, workspaceId, { messageId });

/** Sends a reply to the customer on Telegram (ADR-0036 step 2). */
export async function runTelegramSendJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const result = await sendTelegramReply({ db: openDatabase(env.DB), keys: await dataKeysFor(env), fetcher, store: env.ATTACHMENTS }, workspaceId, messageId);
  if (result.outcome === 'nothing') return;
  createLogger({ workspaceId }).info(result.outcome === 'sent' ? 'telegram_reply_sent' : 'telegram_reply_failed', { jobType: job.type });
  await announceUpdated(env, [{ workspaceId, conversationId: result.conversationId, messageId }]);
}

/** The queue gave up on a Telegram job. A reply or a file the message waits for is marked failed, rather than waiting for ever. */
export async function giveUpTelegramJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const db = openDatabase(env.DB);
  if (job.type === TELEGRAM_SEND_JOB) {
    const given = await giveUpTelegramSend(db, workspaceId, messageId);
    if (given) await announceUpdated(env, [{ workspaceId, conversationId: given.conversationId, messageId }]);
    return;
  }
  if (job.type !== TELEGRAM_MEDIA_JOB) return;
  const pending = await pendingTelegramMedia(db, workspaceId, messageId);
  if (pending && (await failTelegramMedia(db, workspaceId, messageId))) await announceUpdated(env, [{ workspaceId, conversationId: pending.conversationId, messageId }]);
}
