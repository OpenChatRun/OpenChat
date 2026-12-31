/**
 * API keys (ADR-0033 step 1). A key belongs to a member and one workspace, and acts as that member. Only its hash is
 * stored. Supervisors see and revoke every key of the workspace; others only their own.
 */
import { newId } from '@openchat/shared';
import { keyHolderAllowed, type SignInPolicy } from './auth-repository';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import type { WorkspaceContext } from './context';

export const MAX_API_KEYS_PER_MEMBER = 10;
/** last_used_at is written at most this often for a key. */
export const API_KEY_TOUCH_MS = 60 * 60 * 1000;

export interface ApiKeyRow {
  id: string;
  memberId: string;
  memberName: string;
  name: string;
  prefix: string;
  scope: 'read' | 'write';
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  /** For an AI assistant's connection (ADR-0047), the host it returns to. Null for a key a person made. */
  clientHost: string | null;
}

/** What a request with a key is: the member behind it, still active, and the key's limits. */
export interface ApiKeyPrincipal {
  keyId: string;
  workspaceId: string;
  memberId: string;
  userId: string;
  email: string;
  name: string;
  scope: 'read' | 'write';
  lastUsedAt: number | null;
}

const COLUMNS = `k.id, k.member_id AS memberId, u.name AS memberName, k.name, k.prefix, k.scope, k.created_at AS createdAt,
  k.expires_at AS expiresAt, k.last_used_at AS lastUsedAt, k.client_host AS clientHost`;
const LIVE = `k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ${DB_NOW_MS})`;

/**
 * Read on every request with a key, so revoking it, an expiry, or the member leaving, being suspended or disabled
 * applies at once. Null for anything else.
 */
export async function findApiKey(database: Database, keyHash: string, policy?: SignInPolicy): Promise<ApiKeyPrincipal | null> {
  const allowed = keyHolderAllowed(policy, 'u.id', 2);
  return rawHandle(database)
    .prepare(
      `SELECT k.id AS keyId, k.workspace_id AS workspaceId, k.member_id AS memberId, u.id AS userId, u.email, u.name, k.scope, k.last_used_at AS lastUsedAt
         FROM api_keys k
         JOIN workspace_members m ON m.workspace_id = k.workspace_id AND m.id = k.member_id AND m.status = 'active'
         JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL
        WHERE k.key_hash = ?1 AND k.client_hash IS NULL AND ${LIVE} AND ${allowed.sql}`,
    )
    .bind(keyHash, ...allowed.params)
    .first<ApiKeyPrincipal>();
}

/** At most once an hour for a key: the condition makes other calls write nothing. */
export async function touchApiKey(database: Database, keyId: string): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE api_keys SET last_used_at = ${DB_NOW_MS} WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at < ${DB_NOW_MS} - ${API_KEY_TOUCH_MS})`)
    .bind(keyId)
    .run();
}

export function apiKeyRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const select = `SELECT ${COLUMNS} FROM api_keys k JOIN workspace_members m ON m.workspace_id = k.workspace_id AND m.id = k.member_id JOIN users u ON u.id = m.user_id`;
  return {
    /** Live keys, newest first: the member's own, or every member's. */
    async list(input: { everyone: boolean }): Promise<ApiKeyRow[]> {
      const { results } = await d1
        .prepare(`${select} WHERE k.workspace_id = ?1 AND (?3 = 1 OR k.member_id = ?2) AND ${LIVE} ORDER BY k.created_at DESC, k.id DESC`)
        .bind(w, ctx.memberId, input.everyone ? 1 : 0)
        .all<ApiKeyRow>();
      return results;
    },

    /**
     * For the caller. Refused past the limit, counted in SQL so that two at once cannot pass it. Also 'full' if the
     * session ended meanwhile, so that a request a password reset overtook leaves no key behind.
     */
    async create(input: { sessionId: string; name: string; scope: 'read' | 'write'; expiresAt: number | null; keyHash: string; prefix: string }): Promise<ApiKeyRow | 'full'> {
      const id = newId('apiKey');
      const [insert] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO api_keys (id, workspace_id, member_id, name, prefix, key_hash, scope, created_at, expires_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ${DB_NOW_MS}, ?8
              WHERE (SELECT COUNT(*) FROM api_keys k WHERE k.workspace_id = ?2 AND k.member_id = ?3 AND k.client_hash IS NULL AND ${LIVE}) < ?9
                AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id = ?10 AND s.revoked_at IS NULL)`,
          )
          .bind(id, w, ctx.memberId, input.name, input.prefix, input.keyHash, input.scope, input.expiresAt, MAX_API_KEYS_PER_MEMBER, input.sessionId),
        // Only for the key just made: none if the limit refused it.
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
             SELECT ?1, k.workspace_id, 'user', m.user_id, 'api_key.created', 'api_key', k.id, json_object('name', k.name, 'scope', k.scope), ${DB_NOW_MS}
               FROM api_keys k JOIN workspace_members m ON m.workspace_id = k.workspace_id AND m.id = k.member_id WHERE k.workspace_id = ?2 AND k.id = ?3`,
          )
          .bind(newId('audit'), w, id),
      ]);
      if (insert?.meta.changes !== 1) return 'full';
      const row = await d1.prepare(`${select} WHERE k.workspace_id = ?1 AND k.id = ?2`).bind(w, id).first<ApiKeyRow>();
      if (!row) throw new Error('An API key was not readable after it was made');
      return row;
    },

    /** False if there is no such live key that the caller may revoke: their own, or anyone's for a supervisor. */
    async revoke(keyId: string, input: { anyone: boolean }): Promise<boolean> {
      // The same condition twice in one batch, the record first, so that it is written only for a key revoked here.
      const mine = `workspace_id = ?2 AND id = ?4 AND revoked_at IS NULL AND (?5 = 1 OR member_id = ?3)`;
      const [, update] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
             SELECT ?1, workspace_id, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), 'api_key.revoked', 'api_key', id,
                    json_object('name', name, 'memberId', member_id), ${DB_NOW_MS}
               FROM api_keys WHERE ${mine}`,
          )
          .bind(newId('audit'), w, ctx.memberId, keyId, input.anyone ? 1 : 0),
        d1.prepare(`UPDATE api_keys SET revoked_at = ${DB_NOW_MS} WHERE ${mine}`).bind(null, w, ctx.memberId, keyId, input.anyone ? 1 : 0),
      ]);
      return update?.meta.changes === 1;
    },
  };
}
