/** What the Messenger routes need from the environment (ADR-0027). Kept out of routes/, which may not reach the database. */
import type { DataKeys } from '@openchat/auth';
import type { MessengerDeps } from '@openchat/core';
import { findMessengerConnection, getInstallation, openDatabase, type MessengerConnectionWithSecrets } from '@openchat/database';
import { AppError } from '@openchat/shared';
import type { Env } from './env';
import { dataKeysFor } from './whatsapp';

/** Shared with Cloud, whose organisation admins reach the same functions. */
export async function messengerDeps(env: Env): Promise<MessengerDeps> {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  if (!installation) throw new AppError(503, 'not_initialized', 'This installation has not been initialised');
  return { db, keys: await dataKeysFor(env), fetcher: (input, init) => fetch(input, init), publicBaseUrl: installation.publicBaseUrl };
}

/** The connection Meta's webhook names, with the keys to check it. Null for any reason to answer 404. */
export async function messengerWebhookConnection(env: Env, connectionId: string): Promise<{ keys: DataKeys; connection: MessengerConnectionWithSecrets } | null> {
  const keys = await dataKeysFor(env);
  if (!keys) return null;
  const connection = await findMessengerConnection(openDatabase(env.DB), connectionId);
  return connection ? { keys, connection } : null;
}
