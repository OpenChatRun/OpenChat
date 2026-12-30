/**
 * AI assistants' connections (ADR-0047). Each is a row of `api_keys`, so that it belongs to a member, is listed and
 * revoked with their keys, and ends when they do. Its tokens are kept only as hashes, and its access token works only
 * at /mcp: the API looks keys up with findApiKey, which leaves connections out.
 */
import { newId } from '@openchat/shared';
import type { ApiKeyPrincipal } from './api-key-repository';
import { keyHolderAllowed, type SignInPolicy } from './auth-repository';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

export const MAX_CONNECTIONS_PER_MEMBER = 10;
export const MCP_ACCESS_TTL_MS = 60 * 60 * 1000;
/** A connection not used for this long ends. Each refresh moves it on. */
export const MCP_CONNECTION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * Assistants do refresh twice at once. A second use this soon is refused, but is not taken for theft, and requests
 * already on their way with the access token before are still answered.
 */
export const MCP_REFRESH_GRACE_MS = 60 * 1000;

export interface TokenHashes {
  accessHash: string;
  refreshHash: string;
  /** Of the secret that every refresh token of one connection carries. */
  familyHash: string;
}

/** The member behind an access token, read on every request, as findApiKey does. */
export async function findMcpConnection(database: Database, accessHash: string, policy?: SignInPolicy): Promise<ApiKeyPrincipal | null> {
  const allowed = keyHolderAllowed(policy, 'u.id', 3);
  return rawHandle(database)
    .prepare(
      `SELECT k.id AS keyId, k.workspace_id AS workspaceId, k.member_id AS memberId, u.id AS userId, u.email, u.name, k.scope, k.last_used_at AS lastUsedAt
         FROM api_keys k
         JOIN workspace_members m ON m.workspace_id = k.workspace_id AND m.id = k.member_id AND m.status = 'active'
         JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL
        WHERE k.client_hash IS NOT NULL AND k.revoked_at IS NULL AND k.expires_at > ${DB_NOW_MS}
          AND ((k.key_hash = ?1 AND k.access_expires_at > ${DB_NOW_MS}) OR (k.previous_key_hash = ?1 AND k.refreshed_at > ${DB_NOW_MS} - ?2)) AND ${allowed.sql}`,
    )
    .bind(accessHash, MCP_REFRESH_GRACE_MS, ...allowed.params)
    .first<ApiKeyPrincipal>();
}

/** Whether the member could connect this client, for saying so before they allow it. createMcpConnection decides. */
export async function hasRoomForConnection(database: Database, member: { workspaceId: string; memberId: string }, clientHash: string): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(`SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?1 AND member_id = ?2 AND client_hash IS NOT NULL AND client_hash <> ?3 AND revoked_at IS NULL AND expires_at > ${DB_NOW_MS}`)
    .bind(member.workspaceId, member.memberId, clientHash)
    .first<{ n: number }>();
  return (row?.n ?? 0) < MAX_CONNECTIONS_PER_MEMBER;
}

/**
 * Makes a connection for the member who approved it. An earlier one of theirs with the same client is replaced.
 * 'refused' if they have the most allowed, or the session that approved it has ended since.
 */
export async function createMcpConnection(
  database: Database,
  approved: { workspaceId: string; memberId: string; sessionId: string },
  input: TokenHashes & { name: string; clientHash: string; clientHost: string; scope: 'read' | 'write'; prefix: string },
): Promise<'made' | 'refused'> {
  const d1 = rawHandle(database);
  const id = newId('apiKey');
  const { workspaceId, memberId } = approved;
  // Everything after the insert depends on it, so a refused one changes nothing.
  const replaced = `workspace_id = ?2 AND member_id = ?3 AND client_hash = ?4 AND id <> ?1 AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM api_keys WHERE id = ?1)`;
  const [insert] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO api_keys (id, workspace_id, member_id, client_hash, name, client_host, prefix, scope, key_hash, refresh_hash, created_at, refreshed_at, expires_at, access_expires_at, refresh_family_hash)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS} + ?11, ${DB_NOW_MS} + ?12, ?15
          WHERE (SELECT COUNT(*) FROM api_keys k WHERE k.workspace_id = ?2 AND k.member_id = ?3 AND k.client_hash IS NOT NULL AND k.client_hash <> ?4
                    AND k.revoked_at IS NULL AND k.expires_at > ${DB_NOW_MS}) < ?13
            AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id = ?14 AND s.revoked_at IS NULL)
            AND EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id
                         WHERE m.workspace_id = ?2 AND m.id = ?3 AND m.status = 'active' AND u.disabled_at IS NULL)`,
      )
      .bind(id, workspaceId, memberId, input.clientHash, input.name, input.clientHost, input.prefix, input.scope, input.accessHash, input.refreshHash, MCP_CONNECTION_TTL_MS, MCP_ACCESS_TTL_MS, MAX_CONNECTIONS_PER_MEMBER, approved.sessionId, input.familyHash),
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?5 || '_' || id, workspace_id, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), 'api_key.revoked', 'api_key', id,
                json_object('name', name, 'memberId', member_id, 'reason', 'connected_again'), ${DB_NOW_MS}
           FROM api_keys WHERE ${replaced}`,
      )
      .bind(id, workspaceId, memberId, input.clientHash, newId('audit')),
    d1.prepare(`UPDATE api_keys SET revoked_at = ${DB_NOW_MS} WHERE ${replaced}`).bind(id, workspaceId, memberId, input.clientHash),
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?2, k.workspace_id, 'user', m.user_id, 'mcp.connected', 'api_key', k.id, json_object('name', k.name, 'scope', k.scope, 'host', k.client_host), ${DB_NOW_MS}
           FROM api_keys k JOIN workspace_members m ON m.workspace_id = k.workspace_id AND m.id = k.member_id WHERE k.id = ?1`,
      )
      .bind(id, newId('audit')),
  ]);
  return insert?.meta.changes === 1 ? 'made' : 'refused';
}

/**
 * Swaps a refresh token for a new pair, in one statement, so that of two at once only one wins. A connection's older
 * token means that someone else has one, and ends the connection, unless it is the last one and was swapped just now.
 */
export async function rotateMcpTokens(
  database: Database,
  presented: { refreshHash: string; familyHash: string; clientHash: string },
  next: { accessHash: string; refreshHash: string; prefix: string },
): Promise<{ scope: 'read' | 'write' } | null> {
  const d1 = rawHandle(database);
  const { refreshHash, familyHash, clientHash } = presented;
  // Runs after the swap, where a token just swapped has become the last one.
  const stolen = `refresh_family_hash = ?1 AND client_hash = ?2 AND revoked_at IS NULL AND refresh_hash <> ?3
                  AND NOT (previous_refresh_hash IS ?3 AND refreshed_at >= ${DB_NOW_MS} - ?4)`;
  const [rotated] = await d1.batch([
    d1
      .prepare(
        `UPDATE api_keys
            SET key_hash = ?4, refresh_hash = ?5, prefix = ?6, previous_refresh_hash = ?3, refreshed_at = ${DB_NOW_MS},
                previous_key_hash = CASE WHEN access_expires_at > ${DB_NOW_MS} THEN key_hash END,
                access_expires_at = ${DB_NOW_MS} + ?7, expires_at = ${DB_NOW_MS} + ?8
          WHERE refresh_family_hash = ?1 AND client_hash = ?2 AND refresh_hash = ?3 AND revoked_at IS NULL AND expires_at > ${DB_NOW_MS}
            AND EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id
                         WHERE m.workspace_id = api_keys.workspace_id AND m.id = api_keys.member_id AND m.status = 'active' AND u.disabled_at IS NULL)
        RETURNING scope`,
      )
      .bind(familyHash, clientHash, refreshHash, next.accessHash, next.refreshHash, next.prefix, MCP_ACCESS_TTL_MS, MCP_CONNECTION_TTL_MS),
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?5, workspace_id, 'system', NULL, 'api_key.revoked', 'api_key', id, json_object('name', name, 'memberId', member_id, 'reason', 'token_reused'), ${DB_NOW_MS}
           FROM api_keys WHERE ${stolen}`,
      )
      .bind(familyHash, clientHash, refreshHash, MCP_REFRESH_GRACE_MS, newId('audit')),
    d1.prepare(`UPDATE api_keys SET revoked_at = ${DB_NOW_MS} WHERE ${stolen}`).bind(familyHash, clientHash, refreshHash, MCP_REFRESH_GRACE_MS),
  ]);
  return (rotated?.results[0] as { scope: 'read' | 'write' } | undefined) ?? null;
}
