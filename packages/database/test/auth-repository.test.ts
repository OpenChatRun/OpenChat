import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { SESSION_MAX_AGE_MS, SESSION_TTL_MS, confirmEmailVerification, confirmPasswordReset, createSession, hasLiveLoginCode, openDatabase, revokeSession, rotateRefreshToken, sessionIsLive, storeGoogleAppCode, storeLoginCode, takeGoogleAppCode } from '../src/index';

const db = () => openDatabase(env.DB);
const hashOf = async () => (await env.DB.prepare(`SELECT password_hash AS h FROM users WHERE id = 'usr_a'`).first<{ h: string }>())!.h;
const openSessions = () => env.DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL').first('n');

const insertToken = (hash: string, purpose = 'password_reset', expiresAt = Date.now() + 60_000) =>
  env.DB.prepare(`INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES (?1, 'usr_a', ?2, ?3)`).bind(hash, purpose, expiresAt).run();

const insertSession = (id: string, refreshHash: string, previousHash: string | null = null, clientType = 'mobile', createdAt = Date.now()) =>
  env.DB.prepare(
    `INSERT INTO auth_sessions (id, user_id, refresh_token_hash, previous_token_hash, client_type, created_at, last_used_at, expires_at)
     VALUES (?1, 'usr_a', ?2, ?3, ?5, ?6, ?6, ?4)`,
  )
    .bind(id, refreshHash, previousHash, Date.now() + 60_000, clientType, createdAt)
    .run();
const DAY = 24 * 60 * 60 * 1000;
const expiresAt = (id: string) => env.DB.prepare('SELECT expires_at AS e FROM auth_sessions WHERE id = ?1').bind(id).first<number>('e');

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM auth_tokens'),
    env.DB.prepare('DELETE FROM auth_sessions'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('usr_a', 'a@example.com', 'A', 'original', 1, 1)`),
  ]);
});

// These call the batch directly. The service reads first to skip hashing for a bad token, which hides a
// faulty batch from any sequential test: only a race gets past that read.
describe('confirmPasswordReset', () => {
  it('applies once. A second attempt with a spent token changes nothing', async () => {
    await insertToken('t');
    expect(await confirmPasswordReset(db(), 't', 'first')).toBe(true);
    await insertSession('ses_after', 'r');

    expect(await confirmPasswordReset(db(), 't', 'second')).toBe(false);

    expect(await hashOf()).toBe('first');
    expect(await openSessions()).toBe(1);
  });

  it('changes nothing for an expired, unknown, or wrong-purpose token', async () => {
    await insertSession('ses_a', 'r');
    await insertToken('expired', 'password_reset', 1);
    await insertToken('verify', 'email_verification');
    for (const token of ['expired', 'unknown', 'verify']) expect(await confirmPasswordReset(db(), token, 'changed')).toBe(false);
    expect(await hashOf()).toBe('original');
    expect(await openSessions()).toBe(1);
  });

  it('revokes sessions and spends the other reset tokens, but not verification tokens', async () => {
    await insertSession('ses_a', 'r');
    await insertToken('t1');
    await insertToken('t2');
    await insertToken('verify', 'email_verification');
    expect(await confirmPasswordReset(db(), 't1', 'new')).toBe(true);
    expect(await openSessions()).toBe(0);
    expect(await confirmPasswordReset(db(), 't2', 'again')).toBe(false);
    expect(await hashOf()).toBe('new');
    expect(await confirmEmailVerification(db(), 'verify')).toBe(true);
  });
});

it('a password reset ends the sign-in codes on their way', async () => {
  await storeLoginCode(db(), 'usr_a', 'code', 60_000);
  await storeGoogleAppCode(db(), { codeHash: 'app', userId: 'usr_a', challenge: 'c', ttlMs: 60_000 });
  await insertToken('t');
  expect(await confirmPasswordReset(db(), 'wrong', 'new')).toBe(false);
  expect(await hasLiveLoginCode(db(), 'usr_a')).toBe(true);
  expect(await confirmPasswordReset(db(), 't', 'new')).toBe(true);
  expect(await hasLiveLoginCode(db(), 'usr_a')).toBe(false);
  expect(await takeGoogleAppCode(db(), 'app')).toBeNull();
});

// A sign-in checks the password, then makes the session. A reset can come between the two, and only the insert sees it.
describe('createSession', () => {
  const start = (passwordHash?: string) => createSession(db(), { userId: 'usr_a', refreshTokenHash: crypto.randomUUID(), clientType: 'dashboard', clientLabel: null, passwordHash });

  it('makes none for a password that a reset has replaced since it was checked', async () => {
    const checked = await hashOf();
    await insertToken('t');
    expect(await confirmPasswordReset(db(), 't', 'new')).toBe(true);
    expect(await start(checked)).toBeNull();
    expect(await openSessions()).toBe(0);
    expect(await start('new')).toMatch(/^sess_/);
  });

  it('needs no password for a code or Google, and makes none for a disabled account', async () => {
    expect(await start()).toMatch(/^sess_/);
    await env.DB.prepare(`UPDATE users SET disabled_at = 1`).run();
    expect(await start()).toBeNull();
  });
});

describe('confirmEmailVerification', () => {
  it('does not verify on a spent or expired token, and keeps the first timestamp', async () => {
    await insertToken('expired', 'email_verification', 1);
    expect(await confirmEmailVerification(db(), 'expired')).toBe(false);
    const verifiedAt = () => env.DB.prepare(`SELECT email_verified_at AS v FROM users WHERE id = 'usr_a'`).first<number | null>('v');
    expect(await verifiedAt()).toBeNull();

    await insertToken('t', 'email_verification');
    expect(await confirmEmailVerification(db(), 't')).toBe(true);
    const first = await verifiedAt();
    expect(await confirmEmailVerification(db(), 't')).toBe(false);
    expect(await verifiedAt()).toBe(first);
  });
});

describe('rotateRefreshToken', () => {
  it('reports each outcome, and a rotation does not trigger its own reuse check', async () => {
    await insertSession('ses_a', 'r1');
    expect(await rotateRefreshToken(db(), 'r1', 'r2')).toMatchObject({ outcome: 'rotated', sessionId: 'ses_a', userId: 'usr_a', clientType: 'mobile' });
    expect(await openSessions()).toBe(1);
    expect(await rotateRefreshToken(db(), 'r1', 'r3')).toEqual({ outcome: 'reused' });
    expect(await openSessions()).toBe(0);
    expect(await rotateRefreshToken(db(), 'r2', 'r4')).toEqual({ outcome: 'invalid' });
    expect(await rotateRefreshToken(db(), 'unknown', 'r5')).toEqual({ outcome: 'invalid' });
  });

  it('does not rotate a revoked session', async () => {
    await insertSession('ses_a', 'r1');
    expect(await sessionIsLive(db(), 'ses_a')).toBe(true);
    await revokeSession(db(), 'ses_a');
    expect(await sessionIsLive(db(), 'ses_a')).toBe(false);
    expect(await rotateRefreshToken(db(), 'r1', 'r2')).toEqual({ outcome: 'invalid' });
  });

  it('slides a refresh, but never past the maximum age from sign-in', async () => {
    const now = Date.now();
    await insertSession('ses_new', 'n1', null, 'dashboard', now);
    await rotateRefreshToken(db(), 'n1', 'n2');
    expect(await expiresAt('ses_new')).toBeGreaterThanOrEqual(now + SESSION_TTL_MS.dashboard);

    const created = now - SESSION_MAX_AGE_MS.dashboard + 2 * DAY;
    await insertSession('ses_old', 'o1', null, 'dashboard', created);
    expect(await rotateRefreshToken(db(), 'o1', 'o2')).toMatchObject({ outcome: 'rotated' });
    expect(await expiresAt('ses_old')).toBe(created + SESSION_MAX_AGE_MS.dashboard);
  });

  it('refuses a session older than the maximum age, however recently it was refreshed', async () => {
    await insertSession('ses_d', 'd1', null, 'dashboard', Date.now() - SESSION_MAX_AGE_MS.dashboard - DAY);
    expect(await rotateRefreshToken(db(), 'd1', 'd2')).toEqual({ outcome: 'invalid' });
    await insertSession('ses_m', 'm1', null, 'mobile', Date.now() - SESSION_MAX_AGE_MS.dashboard - DAY);
    expect(await rotateRefreshToken(db(), 'm1', 'm2')).toMatchObject({ outcome: 'rotated' });
    await insertSession('ses_m2', 'x1', null, 'mobile', Date.now() - SESSION_MAX_AGE_MS.mobile - DAY);
    expect(await rotateRefreshToken(db(), 'x1', 'x2')).toEqual({ outcome: 'invalid' });
  });
});
