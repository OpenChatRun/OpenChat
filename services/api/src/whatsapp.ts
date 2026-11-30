/** What the WhatsApp routes need from the environment (ADR-0026). Kept out of routes/, which may not reach the database. */
import { importDataKeys, type DataKeys } from '@openchat/auth';
import type { WhatsAppDeps } from '@openchat/core';
import { findWhatsAppConnection, getInstallation, openDatabase, type WhatsAppConnectionWithSecrets } from '@openchat/database';
import { AppError } from '@openchat/shared';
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
