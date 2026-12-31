/**
 * API keys (ADR-0033 step 1). A key acts as the member who made it, with their role, on one workspace's routes. The
 * Worker decides which routes; this checks the key and keeps them.
 */
import { can, hashOpaqueToken, toBase64Url } from '@openchat/auth';
import { apiKeyRepository, findApiKey, touchApiKey, type ApiKeyPrincipal, type ApiKeyRow, type Database, type Principal, type WorkspaceContext } from '@openchat/database';
import { AppError, notFound, toIso } from '@openchat/shared';
import { enforce, limitKey, type AuthDeps } from './auth-flows';
import { requireCapability } from './workspaces';

export const API_KEY_PREFIX = 'ock_';
/** The characters kept to recognise a key: the prefix and 8 more. */
const SHOWN_CHARS = API_KEY_PREFIX.length + 8;
export const API_KEY_REQUESTS = { limit: 120, windowSeconds: 60 };
const MAX_NAME_CHARS = 60;
/** The furthest an expiry can be set. */
const MAX_EXPIRY_MS = 5 * 366 * 24 * 60 * 60 * 1000;

export const isApiKey = (token: string) => token.startsWith(API_KEY_PREFIX);

const toKey = (row: ApiKeyRow) => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  scope: row.scope,
  member: { id: row.memberId, name: row.memberName },
  createdAt: toIso(row.createdAt),
  expiresAt: row.expiresAt === null ? null : toIso(row.expiresAt),
  lastUsedAt: row.lastUsedAt === null ? null : toIso(row.lastUsedAt),
  connection: row.clientHost === null ? null : { host: row.clientHost },
});

/**
 * The member behind a key, as a principal, and the key. A key that is unknown, revoked, expired, or whose member
 * is no longer active is refused as a signed-out token is. The limit comes after the lookup, so that a made-up key
 * cannot use up a real one's.
 */
export async function authenticateApiKey(deps: Pick<AuthDeps, 'db' | 'limiter' | 'signIn'>, token: string, waitUntil: (work: Promise<unknown>) => void): Promise<{ principal: Principal; key: ApiKeyPrincipal }> {
  const key = token.length <= 200 ? await findApiKey(deps.db, await hashOpaqueToken(token), deps.signIn) : null;
  if (!key) throw new AppError(401, 'unauthorized', 'This API key is not valid');
  await enforce(deps.limiter, await limitKey('api-key', key.keyId), API_KEY_REQUESTS);
  waitUntil(touchApiKey(deps.db, key.keyId).catch(() => undefined));
  return { principal: { userId: key.userId, sessionId: `apikey:${key.keyId}`, email: key.email, name: key.name }, key };
}

/** The caller's keys, or with `everyone`, the workspace's, which needs a supervisor. */
export async function listApiKeys(db: Database, ctx: WorkspaceContext, input: { everyone: boolean }) {
  if (input.everyone) requireCapability(ctx, 'apiKey.manage');
  return { data: (await apiKeyRepository(db, ctx).list(input)).map(toKey) };
}

/** The key itself is in this response and nowhere else, ever. */
export async function createApiKey(db: Database, ctx: WorkspaceContext, input: { sessionId: string; name: string; scope: 'read' | 'write'; expiresAt?: string | undefined }) {
  const name = input.name.trim();
  if (name.length === 0 || name.length > MAX_NAME_CHARS) throw new AppError(400, 'validation_failed', `Name the key in 1 to ${MAX_NAME_CHARS} characters`);
  let expiresAt: number | null = null;
  if (input.expiresAt !== undefined) {
    expiresAt = Date.parse(input.expiresAt);
    if (Number.isNaN(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + MAX_EXPIRY_MS) throw new AppError(400, 'validation_failed', 'An expiry must be in the next five years');
  }
  const secret = `${API_KEY_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const created = await apiKeyRepository(db, ctx).create({ sessionId: input.sessionId, name, scope: input.scope, expiresAt, keyHash: await hashOpaqueToken(secret), prefix: secret.slice(0, SHOWN_CHARS) });
  if (created === 'full') throw new AppError(409, 'api_key_limit', 'You have the most API keys allowed in this workspace. Revoke one first');
  return { ...toKey(created), key: secret };
}

/** Their own key, or anyone's for a supervisor. */
export async function revokeApiKey(db: Database, ctx: WorkspaceContext, keyId: string): Promise<void> {
  if (!(await apiKeyRepository(db, ctx).revoke(keyId, { anyone: can(ctx.role, 'apiKey.manage') }))) throw notFound();
}
