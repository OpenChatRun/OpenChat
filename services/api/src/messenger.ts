/** What the Messenger routes and jobs need from the environment (ADR-0027). Kept out of routes/, which may not reach the database. */
import type { DataKeys } from '@openchat/auth';
import { countInstagramWebhook, fetchMessengerMedia, fetchMessengerProfile, giveUpMessengerSend, receiveMessengerWebhook, sendMessengerReply, type MessengerDeps } from '@openchat/core';
import { failMessengerMedia, findMessengerConnection, getInstallation, openDatabase, pendingMessengerMedia, type MessengerConnectionWithSecrets } from '@openchat/database';
import { AppError, createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Context } from 'hono';
import type { AppEnv } from './context';
import { dispatchSoon } from './dispatch';
import type { Env } from './env';
import { announceUpdated, dataKeysFor } from './whatsapp';

const fetcher = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);

/** Shared with Cloud, whose organisation admins reach the same functions. */
export async function messengerDeps(env: Env): Promise<MessengerDeps> {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  if (!installation) throw new AppError(503, 'not_initialized', 'This installation has not been initialised');
  return { db, keys: await dataKeysFor(env), fetcher, publicBaseUrl: installation.publicBaseUrl };
}

/** The connection Meta's webhook names, with the keys to check it. Null for any reason to answer 404. */
export async function messengerWebhookConnection(env: Env, connectionId: string): Promise<{ keys: DataKeys; connection: MessengerConnectionWithSecrets } | null> {
  const keys = await dataKeysFor(env);
  if (!keys) return null;
  const connection = await findMessengerConnection(openDatabase(env.DB), connectionId);
  return connection ? { keys, connection } : null;
}

export const MESSENGER_MEDIA_JOB = 'messenger.media';
export const MESSENGER_PROFILE_JOB = 'messenger.profile';
export const MESSENGER_SEND_JOB = 'messenger.send';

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
 * Stores what a signed webhook body carries, then hands the rest on: the outbox to the inbox and push, each file to a
 * job, and each new customer to a job that asks Meta for their name. A failure throws, so that Meta sends the body
 * again; what was stored is then found, not repeated.
 */
export async function storeMessengerWebhook(c: Context<AppEnv>, connection: MessengerConnectionWithSecrets, body: unknown): Promise<void> {
  // Instagram's direct messages (ADR-0028) come to the same address. Step 1 only counts them; anything not for this
  // connection's account, or while Instagram is off, is acknowledged and dropped.
  if ((body as { object?: unknown } | null)?.object === 'instagram') {
    const counts = countInstagramWebhook(connection, body);
    if (!counts) {
      c.get('log').info('instagram_webhook_ignored', { workspaceId: connection.workspaceId });
      return;
    }
    for (const [kind, count] of Object.entries(counts)) c.get('log').info(`instagram_webhook_${kind}`, { workspaceId: connection.workspaceId, count });
    return;
  }
  const received = await receiveMessengerWebhook(openDatabase(c.env.DB), connection, body);
  for (const [workspaceId, ids] of received.written) dispatchSoon(c, workspaceId, ids);
  await announceUpdated(c.env, received.updated);
  const jobs = [
    ...received.media.map(({ workspaceId, messageId }) => job(MESSENGER_MEDIA_JOB, messageId, workspaceId, { messageId })),
    ...received.profiles.map(({ workspaceId, identityId }) => job(MESSENGER_PROFILE_JOB, identityId, workspaceId, { identityId })),
  ];
  if (jobs.length > 0) await c.env.JOBS_QUEUE.sendBatch(jobs.map((body) => ({ body })));
  if (received.refused > 0) c.get('log').warn('messenger_conversation_refused', { workspaceId: connection.workspaceId, count: received.refused });
}

/** Fetches a message's file from Meta's CDN. Members with the conversation open hear that it changed. */
export async function runMessengerMediaJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const result = await fetchMessengerMedia({ db: openDatabase(env.DB), keys: await dataKeysFor(env), fetcher, store: env.ATTACHMENTS }, workspaceId, messageId);
  if (result.outcome === 'nothing') return;
  createLogger({ workspaceId }).info(result.outcome === 'attached' ? 'messenger_media_attached' : 'messenger_media_failed', { jobType: job.type });
  await announceUpdated(env, [{ workspaceId, conversationId: result.conversationId, messageId }]);
}

/** Names a new customer's contact from Meta. The inbox reads names through REST, so nothing is announced. */
export async function runMessengerProfileJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const { identityId } = job.payload as { identityId: string };
  const outcome = await fetchMessengerProfile({ db: openDatabase(env.DB), keys: await dataKeysFor(env), fetcher }, job.workspaceId, identityId);
  createLogger({ workspaceId: job.workspaceId }).info(outcome === 'named' ? 'messenger_profile_named' : 'messenger_profile_skipped', { jobType: job.type });
}

/** `round` tells a Try again's job from the first: each is a job of its own. The job does nothing for a reply already settled. */
export const messengerSendJob = (workspaceId: string, messageId: string, round: string) => job(MESSENGER_SEND_JOB, `${messageId}:${round}`, workspaceId, { messageId });

/** Sends a reply to the customer on Messenger (ADR-0027 step 3). */
export async function runMessengerSendJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const result = await sendMessengerReply({ db: openDatabase(env.DB), keys: await dataKeysFor(env), fetcher, store: env.ATTACHMENTS }, workspaceId, messageId);
  if (result.outcome === 'nothing') return;
  createLogger({ workspaceId }).info(result.outcome === 'sent' ? 'messenger_reply_sent' : 'messenger_reply_failed', { jobType: job.type });
  await announceUpdated(env, [{ workspaceId, conversationId: result.conversationId, messageId }]);
}

/** The queue gave up on a Messenger job. A reply or a file the message waits for is marked failed, rather than waiting for ever. */
export async function giveUpMessengerJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const db = openDatabase(env.DB);
  if (job.type === MESSENGER_SEND_JOB) {
    const given = await giveUpMessengerSend(db, workspaceId, messageId);
    if (given) await announceUpdated(env, [{ workspaceId, conversationId: given.conversationId, messageId }]);
    return;
  }
  if (job.type !== MESSENGER_MEDIA_JOB) return;
  const pending = await pendingMessengerMedia(db, workspaceId, messageId);
  if (pending && (await failMessengerMedia(db, workspaceId, messageId))) await announceUpdated(env, [{ workspaceId, conversationId: pending.conversationId, messageId }]);
}
