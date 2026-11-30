/** What the WhatsApp routes need from the environment (ADR-0026). Kept out of routes/, which may not reach the database. */
import { importDataKeys, type DataKeys } from '@openchat/auth';
import { fetchWhatsAppMedia, receiveWhatsAppWebhook, type WhatsAppDeps } from '@openchat/core';
import { findWhatsAppConnection, getInstallation, openDatabase, type WhatsAppConnectionWithSecrets } from '@openchat/database';
import { hubName } from '@openchat/realtime';
import { AppError, createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Context } from 'hono';
import type { AppEnv } from './context';
import { dispatchSoon } from './dispatch';
import type { Env } from './env';

let cached: { source: string; keys: DataKeys } | undefined;

/** Null when the installation has no DATA_ENCRYPTION_KEY. Imported once per isolate and secret. */
export async function dataKeysFor(env: Pick<Env, 'DATA_ENCRYPTION_KEY'>): Promise<DataKeys | null> {
  const source = env.DATA_ENCRYPTION_KEY;
  if (!source) return null;
  if (cached?.source === source) return cached.keys;
  const keys = await importDataKeys(source);
  if (keys) cached = { source, keys };
  return keys;
}

/** Shared with Cloud, whose organisation admins reach the same functions. */
export async function whatsappDeps(env: Env): Promise<WhatsAppDeps> {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  if (!installation) throw new AppError(503, 'not_initialized', 'This installation has not been initialised');
  return { db, keys: await dataKeysFor(env), fetcher: (input, init) => fetch(input, init), publicBaseUrl: installation.publicBaseUrl };
}

/** The connection Meta's webhook names, with the keys to check it. Null for any reason to answer 404. */
export async function webhookConnection(env: Env, connectionId: string): Promise<{ keys: DataKeys; connection: WhatsAppConnectionWithSecrets } | null> {
  const keys = await dataKeysFor(env);
  if (!keys) return null;
  const connection = await findWhatsAppConnection(openDatabase(env.DB), connectionId);
  return connection ? { keys, connection } : null;
}

export const WHATSAPP_MEDIA_JOB = 'whatsapp.media';

const mediaJob = (workspaceId: string, messageId: string): JobEnvelope<{ messageId: string }> => ({
  v: 1,
  type: WHATSAPP_MEDIA_JOB,
  id: newId('job'),
  idempotencyKey: `${WHATSAPP_MEDIA_JOB}:${messageId}`,
  workspaceId,
  occurredAt: new Date().toISOString(),
  payload: { messageId },
});

/**
 * Stores what a signed webhook body carries, then hands the rest on: the outbox to the inbox and push, and each
 * file to a job. A failure throws, so that Meta sends the body again; what was stored is then found, not repeated.
 */
export async function storeWebhook(c: Context<AppEnv>, keys: DataKeys, connection: WhatsAppConnectionWithSecrets, body: unknown): Promise<void> {
  const received = await receiveWhatsAppWebhook(openDatabase(c.env.DB), keys, connection, body);
  for (const [workspaceId, ids] of received.written) dispatchSoon(c, workspaceId, ids);
  if (received.media.length > 0) await c.env.JOBS_QUEUE.sendBatch(received.media.map(({ workspaceId, messageId }) => ({ body: mediaJob(workspaceId, messageId) })));
  const log = c.get('log');
  if (received.refused > 0) log.warn('whatsapp_conversation_refused', { workspaceId: connection.workspaceId, count: received.refused });
  if (received.skipped > 0) log.info('whatsapp_number_skipped', { workspaceId: connection.workspaceId, count: received.skipped });
}

/** Fetches a message's file from Meta. Members with the conversation open hear that it changed. */
export async function runWhatsAppMediaJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId } = job.payload as { messageId: string };
  const db = openDatabase(env.DB);
  const result = await fetchWhatsAppMedia({ db, keys: await dataKeysFor(env), fetcher: (input, init) => fetch(input, init), store: env.ATTACHMENTS }, workspaceId, messageId);
  if (result.outcome === 'nothing') return;
  createLogger({ workspaceId }).info(result.outcome === 'attached' ? 'whatsapp_media_attached' : 'whatsapp_media_failed', { jobType: job.type });
  await env.WORKSPACE_HUB.getByName(hubName(workspaceId)).publish({ v: 1, kind: 'message.updated', workspaceId, conversationId: result.conversationId, messageId });
}
