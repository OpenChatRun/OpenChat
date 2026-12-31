/**
 * Account and session data. Users span workspaces, so nothing here takes a WorkspaceContext, and nothing
 * here touches workspace data apart from the caller's own memberships. Decisions that must hold at commit
 * are made in SQL. See docs/architecture/data-model.md#write-patterns.
 */
import { newId } from '@openchat/shared';
import type { Role } from './context';
import { effectiveRole } from './internal/roles';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

export type ClientType = 'dashboard' | 'mobile';
export type AuthTokenPurpose = 'password_reset' | 'email_verification';

export const SESSION_TTL_MS: Record<ClientType, number> = {
  dashboard: 30 * 24 * 60 * 60 * 1000,
  mobile: 90 * 24 * 60 * 60 * 1000,
};

/**
 * However often it is refreshed, a session ends this long after sign-in, and the person signs in again. A stolen
 * refresh token that is kept fresh is still worth nothing after this.
 */
export const SESSION_MAX_AGE_MS: Record<ClientType, number> = {
  dashboard: 90 * 24 * 60 * 60 * 1000,
  mobile: 365 * 24 * 60 * 60 * 1000,
};

/**
 * How an installation with single sign-on (ADR-0050) limits what still works. `issuer` is the provider in use, or ''
 * where its settings are broken, which matches nobody. Absent: no single sign-on.
 */
export interface SignInPolicy {
  issuer: string;
  /** Nothing but single sign-on: other sessions, and the keys of people the provider no longer vouches for, are refused. */
  only: boolean;
}

/** Linked to the provider in use, which has not refused them. `user` is a column holding the user's ID, `n` the issuer's parameter. */
const vouchedFor = (user: string, n: number) => `EXISTS (SELECT 1 FROM sso_identities i WHERE i.user_id = ${user} AND i.issuer = ?${n} AND i.lapsed_at IS NULL)`;

/** Whether a session may still be used, as SQL on `table`, with its parameters from ?n on. */
function sessionAllowed(policy: SignInPolicy | undefined, table: string, n: number): { sql: string; params: string[] } {
  if (!policy) return { sql: `${table}.method IS NULL`, params: [] };
  const sso = `(${table}.method = 'sso' AND ${vouchedFor(`${table}.user_id`, n)})`;
  return { sql: policy.only ? sso : `(${table}.method IS NULL OR ${sso})`, params: [policy.issuer] };
}

/** The same for an API key or an AI tool, which has no session: only limited where single sign-on is the only way in. */
export function keyHolderAllowed(policy: SignInPolicy | undefined, user: string, n: number): { sql: string; params: string[] } {
  return policy?.only ? { sql: vouchedFor(user, n), params: [policy.issuer] } : { sql: '1', params: [] };
}

export interface LoginRow {
  id: string;
  passwordHash: string;
  disabledAt: number | null;
}

export function findUserForLogin(database: Database, email: string): Promise<LoginRow | null> {
  return rawHandle(database)
    .prepare(`SELECT id, password_hash AS passwordHash, disabled_at AS disabledAt FROM users WHERE email = ?1`)
    .bind(email)
    .first<LoginRow>();
}

export async function findActiveUserId(database: Database, email: string): Promise<string | null> {
  const row = await rawHandle(database)
    .prepare(`SELECT id FROM users WHERE email = ?1 AND disabled_at IS NULL`)
    .bind(email)
    .first<{ id: string }>();
  return row?.id ?? null;
}

export function getUserContact(database: Database, userId: string): Promise<{ email: string; name: string } | null> {
  return rawHandle(database)
    .prepare(`SELECT email, name FROM users WHERE id = ?1 AND disabled_at IS NULL`)
    .bind(userId)
    .first<{ email: string; name: string }>();
}

/** Replaces a hash only if it is still the one that was checked, so a concurrent reset wins. Whether it did. */
export async function upgradePasswordHash(database: Database, userId: string, checkedHash: string, newHash: string): Promise<boolean> {
  const updated = await rawHandle(database)
    .prepare(`UPDATE users SET password_hash = ?1, updated_at = ${DB_NOW_MS} WHERE id = ?2 AND password_hash = ?3`)
    .bind(newHash, userId, checkedHash)
    .run();
  return updated.meta.changes === 1;
}

/**
 * Null if the account was disabled meanwhile or, with `passwordHash`, if that is no longer the account's password: a
 * sign-in with the old password that a reset overtook must not leave a session behind. Decided in the insert itself.
 */
export async function createSession(
  database: Database,
  input: { userId: string; refreshTokenHash: string; clientType: ClientType; clientLabel: string | null; passwordHash?: string | undefined; sso?: boolean | undefined },
): Promise<string | null> {
  const id = newId('session');
  const inserted = await rawHandle(database)
    .prepare(
      `INSERT INTO auth_sessions (id, user_id, refresh_token_hash, client_type, client_label, created_at, last_used_at, expires_at, method)
       SELECT ?1, u.id, ?3, ?4, ?5, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS} + ?6, ?8
         FROM users u WHERE u.id = ?2 AND u.disabled_at IS NULL AND (?7 IS NULL OR u.password_hash = ?7)`,
    )
    .bind(id, input.userId, input.refreshTokenHash, input.clientType, input.clientLabel, SESSION_TTL_MS[input.clientType], input.passwordHash ?? null, input.sso ? 'sso' : null)
    .run();
  return inserted.meta.changes === 1 ? id : null;
}

/**
 * Phones stop getting notifications with the access that registered them. `where` picks the rows of
 * `push_subscriptions`, with `params` from ?1 on. The outbox rows come first, because the relay still has to hear.
 */
export function dropSubscriptions(d1: D1Database, where: string, params: string[]): D1PreparedStatement[] {
  return [
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?${params.length + 1} || '_' || id, workspace_id, 'push.subscription_removed', id, json_object('relaySubscriptionId', relay_subscription_id), ${DB_NOW_MS}
           FROM push_subscriptions WHERE ${where}`,
      )
      .bind(...params, newId('outbox')),
    d1.prepare(`DELETE FROM push_subscriptions WHERE ${where}`).bind(...params),
  ];
}

export type RotateResult =
  | { outcome: 'rotated'; sessionId: string; userId: string; clientType: ClientType }
  | { outcome: 'reused' }
  | { outcome: 'invalid' };

/**
 * Rotation and reuse detection in one batch. A token that matches a session's previous hash, and did not
 * just rotate it, was presented twice. One of those parties may be a thief and we cannot tell which, so
 * the session is revoked. Only one generation back is kept, and an older token simply fails.
 */
export async function rotateRefreshToken(database: Database, presentedHash: string, newHash: string, policy?: SignInPolicy): Promise<RotateResult> {
  const d1 = rawHandle(database);
  const allowed = sessionAllowed(policy, 'auth_sessions', 7);
  const reused = `previous_token_hash = ?1 AND refresh_token_hash <> ?2 AND revoked_at IS NULL`;
  const results = await d1.batch([
    d1
      .prepare(
        `UPDATE auth_sessions
            SET refresh_token_hash = ?1,
                previous_token_hash = ?2,
                last_used_at = ${DB_NOW_MS},
                expires_at = MIN(${DB_NOW_MS} + CASE client_type WHEN 'mobile' THEN ?3 ELSE ?4 END,
                                 created_at + CASE client_type WHEN 'mobile' THEN ?5 ELSE ?6 END)
          WHERE refresh_token_hash = ?2
            AND revoked_at IS NULL
            AND expires_at > ${DB_NOW_MS}
            AND created_at + CASE client_type WHEN 'mobile' THEN ?5 ELSE ?6 END > ${DB_NOW_MS}
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = auth_sessions.user_id AND u.disabled_at IS NULL)
            AND ${allowed.sql}
        RETURNING id AS sessionId, user_id AS userId, client_type AS clientType`,
      )
      .bind(newHash, presentedHash, SESSION_TTL_MS.mobile, SESSION_TTL_MS.dashboard, SESSION_MAX_AGE_MS.mobile, SESSION_MAX_AGE_MS.dashboard, ...allowed.params),
    // Reuse means a token is stolen, so sockets close too. Before the revoke below, while the same condition finds it.
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?3 || '_' || m.id, m.workspace_id, 'member.access_changed', m.id, json_object('memberId', m.id), ${DB_NOW_MS}
           FROM workspace_members m
          WHERE m.user_id IN (SELECT user_id FROM auth_sessions WHERE previous_token_hash = ?1 AND refresh_token_hash <> ?2 AND revoked_at IS NULL)`,
      )
      .bind(presentedHash, newHash, crypto.randomUUID()),
    // The phones this session registered, which may be the thief's. A row that names no session could be any of the
    // person's, so it goes too: an app of theirs registers again the next time it starts.
    ...dropSubscriptions(
      d1,
      `session_id IN (SELECT id FROM auth_sessions WHERE ${reused})
         OR (session_id IS NULL AND member_id IN (SELECT id FROM workspace_members WHERE user_id IN (SELECT user_id FROM auth_sessions WHERE ${reused})))`,
      [presentedHash, newHash],
    ),
    d1.prepare(`UPDATE auth_sessions SET revoked_at = ${DB_NOW_MS} WHERE ${reused}`).bind(presentedHash, newHash),
  ]);
  const rotated = results[0];
  const revoked = results.at(-1);
  const row = rotated?.results[0] as { sessionId: string; userId: string; clientType: ClientType } | undefined;
  if (row) return { outcome: 'rotated', ...row };
  return revoked && revoked.meta.changes > 0 ? { outcome: 'reused' } : { outcome: 'invalid' };
}

/** Tells each of the user's workspace hubs to close the sockets this session opened. Payload: `{ sessionId }`. */
export const SESSION_ENDED_TOPIC = 'session.ended';

/**
 * Signing out. The session's open sockets close too, through the outbox, so that they close even if the isolate dies
 * right after the commit, and the phones it registered get no more notifications. Only this session's: the person's
 * other devices stay connected. Returns the rows to
 * dispatch now, none if the session had already ended.
 */
export async function revokeSession(database: Database, sessionId: string): Promise<{ workspaceId: string; memberId: string }[]> {
  const d1 = rawHandle(database);
  const [queued] = await d1.batch([
    // Before the revoke below, while the same condition finds the session.
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?2 || '_' || m.id, m.workspace_id, '${SESSION_ENDED_TOPIC}', m.id, json_object('sessionId', ?1), ${DB_NOW_MS}
           FROM workspace_members m
          WHERE m.user_id = (SELECT user_id FROM auth_sessions WHERE id = ?1 AND revoked_at IS NULL)
         RETURNING workspace_id AS workspaceId, aggregate_id AS memberId`,
      )
      .bind(sessionId, newId('outbox')),
    ...dropSubscriptions(d1, `session_id = ?1`, [sessionId]),
    d1.prepare(`UPDATE auth_sessions SET revoked_at = ${DB_NOW_MS} WHERE id = ?1 AND revoked_at IS NULL`).bind(sessionId),
  ]);
  return (queued?.results ?? []) as { workspaceId: string; memberId: string }[];
}

/** Whether a sign-in session can still be used. A realtime ticket names its session, which may end in the ticket's 30 seconds. */
export async function sessionIsLive(database: Database, sessionId: string, policy?: SignInPolicy): Promise<boolean> {
  const allowed = sessionAllowed(policy, 's', 2);
  const row = await rawHandle(database)
    .prepare(
      `SELECT 1 AS ok FROM auth_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ?1 AND s.revoked_at IS NULL AND s.expires_at > ${DB_NOW_MS} AND u.disabled_at IS NULL AND ${allowed.sql}`,
    )
    .bind(sessionId, ...allowed.params)
    .first<{ ok: number }>();
  return row !== null;
}

export interface Principal {
  userId: string;
  sessionId: string;
  email: string;
  name: string;
}

/** Read on every authenticated request, so revoking a session or disabling a user applies at once. */
export function loadPrincipal(database: Database, userId: string, sessionId: string, policy?: SignInPolicy): Promise<Principal | null> {
  const allowed = sessionAllowed(policy, 's', 3);
  return rawHandle(database)
    .prepare(
      `SELECT u.id AS userId, s.id AS sessionId, u.email, u.name
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ?1 AND s.user_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > ${DB_NOW_MS} AND u.disabled_at IS NULL AND ${allowed.sql}`,
    )
    .bind(sessionId, userId, ...allowed.params)
    .first<Principal>();
}

/** The language the user reads (ADR-0024), or null if no client has set it. */
export async function userLanguage(database: Database, userId: string): Promise<string | null> {
  const row = await rawHandle(database).prepare(`SELECT language FROM users WHERE id = ?1`).bind(userId).first<{ language: string | null }>();
  return row?.language ?? null;
}

export async function setUserLanguage(database: Database, userId: string, language: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE users SET language = ?2, updated_at = ${DB_NOW_MS} WHERE id = ?1`).bind(userId, language).run();
}

export interface MembershipRow {
  memberId: string;
  role: Role;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  workspaceCreatedAt: number;
}

/** The user's own active memberships. Filtering by user is what keeps this safe without a tenant scope. */
export async function listMemberships(database: Database, userId: string): Promise<MembershipRow[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT m.id AS memberId, ${effectiveRole('m')} AS role, w.id AS workspaceId, w.name AS workspaceName, w.slug AS workspaceSlug, w.created_at AS workspaceCreatedAt
         FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = ?1 AND m.status = 'active' ORDER BY w.created_at, w.id`,
    )
    .bind(userId)
    .all<MembershipRow>();
  return results;
}

export async function issueAuthToken(database: Database, input: { tokenHash: string; userId: string; purpose: AuthTokenPurpose; ttlMs: number }): Promise<void> {
  await rawHandle(database)
    .prepare(`INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES (?1, ?2, ?3, ${DB_NOW_MS} + ?4)`)
    .bind(input.tokenHash, input.userId, input.purpose, input.ttlMs)
    .run();
}

/** Whose token it is, while it can be used. Avoids costly hashing for an invalid one; the batch below is what decides. */
export async function findAuthTokenUser(database: Database, tokenHash: string, purpose: AuthTokenPurpose): Promise<string | null> {
  const row = await rawHandle(database)
    .prepare(`SELECT user_id AS userId FROM auth_tokens WHERE token_hash = ?1 AND purpose = ?2 AND consumed_at IS NULL AND expires_at > ${DB_NOW_MS}`)
    .bind(tokenHash, purpose)
    .first<{ userId: string }>();
  return row?.userId ?? null;
}

const consumeToken = (d1: D1Database, tokenHash: string, purpose: AuthTokenPurpose, attempt: string) =>
  d1
    .prepare(
      `UPDATE auth_tokens SET consumed_at = ${DB_NOW_MS}, consumed_by = ?1
        WHERE token_hash = ?2 AND purpose = ?3 AND consumed_at IS NULL AND expires_at > ${DB_NOW_MS}`,
    )
    .bind(attempt, tokenHash, purpose);

/** One token wins exactly once. Every later statement is guarded by this attempt's own ID. */
export async function confirmPasswordReset(database: Database, tokenHash: string, passwordHash: string): Promise<boolean> {
  const d1 = rawHandle(database);
  const attempt = crypto.randomUUID();
  const userOfAttempt = `(SELECT user_id FROM auth_tokens WHERE token_hash = ?2 AND consumed_by = ?1)`;
  const [consumed] = await d1.batch([
    consumeToken(d1, tokenHash, 'password_reset', attempt),
    d1.prepare(`UPDATE users SET password_hash = ?3, updated_at = ${DB_NOW_MS} WHERE id = ${userOfAttempt}`).bind(attempt, tokenHash, passwordHash),
    // A reset usually follows a suspected compromise, so every existing session ends.
    d1.prepare(`UPDATE auth_sessions SET revoked_at = ${DB_NOW_MS} WHERE revoked_at IS NULL AND user_id = ${userOfAttempt}`).bind(attempt, tokenHash),
    // Sessions are not the only way in: an open socket would keep listening until its authorisation ran out.
    // Swept within about two minutes, like removing a member. Guarded by this attempt, so it runs for one winner.
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?1 || '_' || id, workspace_id, 'member.access_changed', id, json_object('memberId', id), ${DB_NOW_MS}
           FROM workspace_members WHERE user_id = ${userOfAttempt}`,
      )
      .bind(attempt, tokenHash),
    // Whoever had the account may have registered a phone or made an API key, and neither needs a session to go on.
    // Every one goes, since nothing tells the owner's apart. The owner's app registers again on signing in.
    ...dropSubscriptions(d1, `member_id IN (SELECT id FROM workspace_members WHERE user_id = ${userOfAttempt})`, [attempt, tokenHash]),
    // The record first, while the same condition finds the keys.
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?3 || '_' || k.id, k.workspace_id, 'user', m.user_id, 'api_key.revoked', 'api_key', k.id,
                json_object('name', k.name, 'memberId', k.member_id, 'reason', 'password_reset'), ${DB_NOW_MS}
           FROM api_keys k JOIN workspace_members m ON m.workspace_id = k.workspace_id AND m.id = k.member_id
          WHERE k.revoked_at IS NULL AND m.user_id = ${userOfAttempt}`,
      )
      .bind(attempt, tokenHash, newId('audit')),
    d1
      .prepare(
        `UPDATE api_keys SET revoked_at = ${DB_NOW_MS}
          WHERE revoked_at IS NULL AND member_id IN (SELECT id FROM workspace_members WHERE user_id = ${userOfAttempt})`,
      )
      .bind(attempt, tokenHash),
    // Codes on their way: one emailed, or one Google sign-in gave a phone app.
    d1.prepare(`DELETE FROM login_codes WHERE user_id = ${userOfAttempt}`).bind(attempt, tokenHash),
    d1.prepare(`DELETE FROM google_app_codes WHERE user_id = ${userOfAttempt}`).bind(attempt, tokenHash),
    // Other reset links for this user stop working too.
    d1
      .prepare(`UPDATE auth_tokens SET consumed_at = ${DB_NOW_MS} WHERE purpose = 'password_reset' AND consumed_at IS NULL AND user_id = ${userOfAttempt}`)
      .bind(attempt, tokenHash),
  ]);
  return consumed?.meta.changes === 1;
}

export async function confirmEmailVerification(database: Database, tokenHash: string): Promise<boolean> {
  const d1 = rawHandle(database);
  const attempt = crypto.randomUUID();
  const [consumed] = await d1.batch([
    consumeToken(d1, tokenHash, 'email_verification', attempt),
    d1
      .prepare(
        `UPDATE users SET email_verified_at = COALESCE(email_verified_at, ${DB_NOW_MS}), updated_at = ${DB_NOW_MS}
          WHERE id = (SELECT user_id FROM auth_tokens WHERE token_hash = ?2 AND consumed_by = ?1)`,
      )
      .bind(attempt, tokenHash),
  ]);
  return consumed?.meta.changes === 1;
}

// ---------- Sign-in codes (ADR-0025) ----------

/** Tries a code allows before it stops working, and a new one must be asked for. */
export const LOGIN_CODE_TRIES = 5;

/** Replaces any code the user already had, so only the newest works. */
export async function storeLoginCode(database: Database, userId: string, codeHash: string, ttlMs: number): Promise<void> {
  await rawHandle(database)
    .prepare(
      `INSERT INTO login_codes (user_id, code_hash, attempts, expires_at) VALUES (?1, ?2, 0, ${DB_NOW_MS} + ?3)
       ON CONFLICT (user_id) DO UPDATE SET code_hash = ?2, attempts = 0, expires_at = ${DB_NOW_MS} + ?3`,
    )
    .bind(userId, codeHash, ttlMs)
    .run();
}

/** Whether the user has a code that is in time and has tries left: only a try at one can succeed, so only it counts towards the day. */
export async function hasLiveLoginCode(database: Database, userId: string): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(`SELECT 1 AS ok FROM login_codes WHERE user_id = ?1 AND expires_at > ${DB_NOW_MS} AND attempts < ?2`)
    .bind(userId, LOGIN_CODE_TRIES)
    .first<{ ok: number }>();
  return row !== null;
}

/**
 * One try at the user's code, in one batch: the try is counted first, then the code is used up only if it matches,
 * is still in time, and this was within its tries. A right code also proves the address.
 */
export async function consumeLoginCode(database: Database, userId: string, codeHash: string): Promise<boolean> {
  const d1 = rawHandle(database);
  const [, used] = await d1.batch([
    d1.prepare(`UPDATE login_codes SET attempts = attempts + 1 WHERE user_id = ?1 AND expires_at > ${DB_NOW_MS}`).bind(userId),
    d1.prepare(`DELETE FROM login_codes WHERE user_id = ?1 AND code_hash = ?2 AND expires_at > ${DB_NOW_MS} AND attempts <= ?3`).bind(userId, codeHash, LOGIN_CODE_TRIES),
    d1.prepare(`UPDATE users SET email_verified_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS} WHERE id = ?1 AND email_verified_at IS NULL AND changes() = 1`).bind(userId),
  ]);
  return used?.meta.changes === 1;
}

// ---------- Google sign-in for phone apps (ADR-0025) ----------

export async function storeGoogleAppCode(database: Database, input: { codeHash: string; userId: string; challenge: string; ttlMs: number }): Promise<void> {
  await rawHandle(database)
    .prepare(`INSERT INTO google_app_codes (code_hash, user_id, challenge, expires_at) VALUES (?1, ?2, ?3, ${DB_NOW_MS} + ?4)`)
    .bind(input.codeHash, input.userId, input.challenge, input.ttlMs)
    .run();
}

/** Used up by the first attempt, right or wrong, so a code cannot be tried twice. Only for an active user. */
export async function takeGoogleAppCode(database: Database, codeHash: string): Promise<{ userId: string; challenge: string } | null> {
  const row = await rawHandle(database)
    .prepare(
      `DELETE FROM google_app_codes WHERE code_hash = ?1 AND expires_at > ${DB_NOW_MS}
         AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)
       RETURNING user_id AS userId, challenge`,
    )
    .bind(codeHash)
    .first<{ userId: string; challenge: string }>();
  return row ?? null;
}
