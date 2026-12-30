/**
 * Accounts linked to the installation's identity provider (ADR-0050). A person is known by the provider's issuer and
 * its `sub`. Their email only finds the account the first time, because it can pass to someone else.
 */
import { newId } from '@openchat/shared';
import { dropSubscriptions, SESSION_ENDED_TOPIC } from './auth-repository';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

/** How often the provider is asked if a person is still there. */
export const SSO_CHECK_MS = 60 * 60 * 1000;
/** Without a refresh token there is nothing to ask with, so signing in vouches for a person this long. */
export const SSO_UNCHECKED_MS = 12 * 60 * 60 * 1000;
/** And while it does not answer. */
export const SSO_RETRY_MS = 5 * 60 * 1000;
/** A provider that has not answered for this long has not vouched for anyone, so its sessions end. */
export const SSO_UNREACHABLE_MS = 24 * 60 * 60 * 1000;
/** A check that never finished, as when its isolate died, is taken up again after this. */
const CHECK_LEASE_MS = 10 * 60 * 1000;

export type SsoAccount = { outcome: 'found'; userId: string } | { outcome: 'no_account' | 'unverified' | 'other_link' };

/**
 * The account for someone the provider signed in. `email` is null unless the provider says it is verified. The link is
 * made in one statement, so of two people at once only one gets the account. A link to a provider that is no longer in
 * use is replaced.
 */
export async function findOrLinkSsoAccount(database: Database, input: { issuer: string; subject: string; email: string | null }): Promise<SsoAccount> {
  const d1 = rawHandle(database);
  const linked = () =>
    d1
      .prepare(`SELECT i.user_id AS userId, u.disabled_at IS NOT NULL AS disabled FROM sso_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ?1 AND i.subject = ?2`)
      .bind(input.issuer, input.subject)
      .first<{ userId: string; disabled: number }>();
  const known = await linked();
  if (known) return known.disabled ? { outcome: 'no_account' } : { outcome: 'found', userId: known.userId };
  if (input.email === null) return { outcome: 'unverified' };
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO sso_identities (user_id, issuer, subject, created_at, updated_at)
         SELECT u.id, ?1, ?2, ${DB_NOW_MS}, ${DB_NOW_MS} FROM users u
          WHERE u.email = ?3 AND u.disabled_at IS NULL AND NOT EXISTS (SELECT 1 FROM sso_identities i WHERE i.issuer = ?1 AND i.subject = ?2)
         ON CONFLICT (user_id) DO UPDATE
            SET issuer = excluded.issuer, subject = excluded.subject, refresh_token_enc = NULL, key_version = NULL, check_due_at = NULL,
                check_id = NULL, failing_since = NULL, lapsed_at = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at
          WHERE sso_identities.issuer <> excluded.issuer`,
      )
      .bind(input.issuer, input.subject, input.email),
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
         SELECT ?1, NULL, 'user', i.user_id, 'person.sso_linked', 'user', i.user_id, ${DB_NOW_MS} FROM sso_identities i WHERE changes() = 1 AND i.issuer = ?2 AND i.subject = ?3`,
      )
      .bind(newId('audit'), input.issuer, input.subject),
    // The provider has proven the address, as a code by email does.
    d1.prepare(`UPDATE users SET email_verified_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS} WHERE changes() = 1 AND email = ?1 AND email_verified_at IS NULL`).bind(input.email),
  ]);
  const made = await linked();
  if (made) return { outcome: 'found', userId: made.userId };
  const taken = await d1.prepare(`SELECT 1 AS ok FROM users WHERE email = ?1 AND disabled_at IS NULL`).bind(input.email).first();
  return { outcome: taken ? 'other_link' : 'no_account' };
}

/**
 * The provider signed them in just now: they are vouched for again, and a check under way no longer counts. Without a
 * new refresh token an earlier one is kept, since earlier sessions still rest on it.
 */
export async function recordSsoSignIn(database: Database, userId: string, token: { ciphertext: string; keyVersion: number } | null): Promise<void> {
  await rawHandle(database)
    .prepare(
      `UPDATE sso_identities
          SET refresh_token_enc = COALESCE(?2, refresh_token_enc), key_version = COALESCE(?3, key_version),
              check_due_at = ${DB_NOW_MS} + CASE WHEN COALESCE(?2, refresh_token_enc) IS NULL THEN ${SSO_UNCHECKED_MS} ELSE ${SSO_CHECK_MS} END,
              check_id = NULL, failing_since = NULL, lapsed_at = NULL, updated_at = ${DB_NOW_MS}
        WHERE user_id = ?1`,
    )
    .bind(userId, token?.ciphertext ?? null, token?.keyVersion ?? null)
    .run();
}

/** Whose turn it is to be asked about, the longest waiting first. */
export async function ssoChecksDue(database: Database, issuer: string, limit: number): Promise<string[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT user_id AS userId FROM sso_identities WHERE check_due_at <= ${DB_NOW_MS} AND issuer = ?1
                  AND EXISTS (SELECT 1 FROM users u WHERE u.id = sso_identities.user_id AND u.disabled_at IS NULL) ORDER BY check_due_at LIMIT ?2`)
    .bind(issuer, limit)
    .all<{ userId: string }>();
  return results.map((row) => row.userId);
}

export interface SsoCheck {
  checkId: string;
  subject: string;
  /** Null, with its key's version, when the provider gave none. */
  refreshTokenEnc: string | null;
  keyVersion: number | null;
}

/** Takes the check for one runner. A refresh token used twice at once can look stolen to the provider. */
export async function claimSsoCheck(database: Database, issuer: string, userId: string): Promise<SsoCheck | null> {
  return rawHandle(database)
    .prepare(
      `UPDATE sso_identities SET check_id = ?3, check_due_at = ${DB_NOW_MS} + ${CHECK_LEASE_MS}
        WHERE user_id = ?1 AND issuer = ?2 AND check_due_at <= ${DB_NOW_MS}
      RETURNING check_id AS checkId, subject, refresh_token_enc AS refreshTokenEnc, key_version AS keyVersion`,
    )
    .bind(userId, issuer, crypto.randomUUID())
    .first<SsoCheck>();
}

/** The provider still vouches for them. `token` is the new refresh token, if it gave one. */
export async function passSsoCheck(database: Database, userId: string, checkId: string, token: { ciphertext: string; keyVersion: number } | null): Promise<void> {
  await rawHandle(database)
    .prepare(
      `UPDATE sso_identities
          SET refresh_token_enc = COALESCE(?3, refresh_token_enc), key_version = COALESCE(?4, key_version),
              check_due_at = ${DB_NOW_MS} + ${SSO_CHECK_MS}, check_id = NULL, failing_since = NULL, updated_at = ${DB_NOW_MS}
        WHERE user_id = ?1 AND check_id = ?2`,
    )
    .bind(userId, checkId, token?.ciphertext ?? null, token?.keyVersion ?? null)
    .run();
}

type Told = { workspaceId: string; memberId: string }[];

/** Ends the person's single sign-on sessions, with their sockets and phones, while `guard` holds. Its parameters are ?1 and ?2. */
function endSsoSessions(d1: D1Database, guard: string, params: [string, string]): D1PreparedStatement[] {
  const theirs = `SELECT s.id FROM auth_sessions s WHERE s.user_id = ?1 AND s.method = 'sso' AND s.revoked_at IS NULL AND ${guard}`;
  return [
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?3 || '_' || s.id || '_' || m.id, m.workspace_id, '${SESSION_ENDED_TOPIC}', m.id, json_object('sessionId', s.id), ${DB_NOW_MS}
           FROM auth_sessions s JOIN workspace_members m ON m.user_id = s.user_id WHERE s.id IN (${theirs})
         RETURNING workspace_id AS workspaceId, aggregate_id AS memberId`,
      )
      .bind(...params, newId('outbox')),
    ...dropSubscriptions(d1, `session_id IN (${theirs})`, params),
    d1.prepare(`UPDATE auth_sessions SET revoked_at = ${DB_NOW_MS} WHERE id IN (${theirs})`).bind(...params),
  ];
}

/**
 * The provider refused them, or with `unreachable`, did not answer: that ends their sessions only once it has lasted.
 * Returns the outbox rows to dispatch now, or null if nothing ended.
 */
export async function failSsoCheck(database: Database, userId: string, checkId: string, why: 'refused' | 'unreachable'): Promise<Told | null> {
  const d1 = rawHandle(database);
  const [lapsed, told] = await d1.batch([
    d1
      .prepare(
        `UPDATE sso_identities SET lapsed_at = ${DB_NOW_MS}, refresh_token_enc = NULL, key_version = NULL, check_due_at = NULL, updated_at = ${DB_NOW_MS}
          WHERE user_id = ?1 AND check_id = ?2 ${why === 'refused' ? '' : `AND failing_since <= ${DB_NOW_MS} - ${SSO_UNREACHABLE_MS}`}`,
      )
      .bind(userId, checkId),
    ...endSsoSessions(d1, `EXISTS (SELECT 1 FROM sso_identities i WHERE i.user_id = ?1 AND i.check_id = ?2 AND i.lapsed_at IS NOT NULL)`, [userId, checkId]),
    d1
      .prepare(
        `UPDATE sso_identities SET failing_since = COALESCE(failing_since, ${DB_NOW_MS}), check_due_at = ${DB_NOW_MS} + ${SSO_RETRY_MS}, check_id = NULL, updated_at = ${DB_NOW_MS}
          WHERE user_id = ?1 AND check_id = ?2 AND lapsed_at IS NULL`,
      )
      .bind(userId, checkId),
  ]);
  return lapsed?.meta.changes === 1 ? ((told?.results ?? []) as Told) : null;
}

/** Statements that take a person's link away, and end what rests on it, while the audit entry `audit` exists. */
export function unlinkSsoStatements(d1: D1Database, audit: string, userId: string): D1PreparedStatement[] {
  const guard = `EXISTS (SELECT 1 FROM audit_log WHERE id = ?2)`;
  return [...endSsoSessions(d1, guard, [userId, audit]), d1.prepare(`DELETE FROM sso_identities WHERE user_id = ?1 AND ${guard}`).bind(userId, audit)];
}
