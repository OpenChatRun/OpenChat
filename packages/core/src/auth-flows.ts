/**
 * Sign-in, sessions, and account recovery. Rules are in docs/architecture/security.md. Responses are
 * identical whether or not an account exists, which is why reset emails are built in a background job.
 */
import {
  generateOpaqueToken,
  hashOpaqueToken,
  hashPassword,
  isUsableHash,
  MIN_PASSWORD_LENGTH,
  needsRehash,
  signAccessToken,
  verifyAccessToken,
  verifyAgainstDummy,
  verifyPassword,
  ACCESS_TOKEN_TTL_SECONDS,
  type SigningKey,
  type VerificationKeys,
} from '@openchat/auth';
import {
  confirmEmailVerification,
  confirmPasswordReset,
  consumeLoginCode,
  storeLoginCode,
  createSession,
  authorizeInstallationAdmin,
  findActiveUserId,
  findUserForLogin,
  getUserContact,
  findAuthTokenUser,
  issueAuthToken,
  listMemberships,
  setUserLanguage,
  userLanguage,
  loadPrincipal,
  revokeSession,
  hasLiveLoginCode,
  rotateRefreshToken,
  upgradePasswordHash,
  type ClientType,
  type Database,
  type Principal,
  type SignInPolicy,
} from '@openchat/database';
import type { EmailProvider } from '@openchat/email';
import { AppError, DEFAULT_ABUSE_LIMITS, newId, toIso, type AbuseLimits, type HelpLanguage, type JobEnvelope } from '@openchat/shared';
import type { JobQueue } from './index';

export interface RateLimiter {
  /** Counts one attempt against `key`, or `cost` of them, and reports whether it is within the limit. */
  consume(key: string, limit: number, windowSeconds: number, cost?: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  reset(key: string): Promise<void>;
}

export interface AuthDeps {
  db: Database;
  installationId: string;
  signingKey: SigningKey;
  verificationKeys: VerificationKeys;
  limiter: RateLimiter;
  limits: AbuseLimits;
  emailJobs: JobQueue;
  /** Absent unless this installation has single sign-on (ADR-0050). */
  signIn?: SignInPolicy;
  /** Absent unless this installation was deployed with Turnstile keys. */
  turnstile?: TurnstileVerifier;
}

/** Throws if the answer could not be found out, which is not the same as a token being wrong. */
export interface TurnstileVerifier {
  siteKey: string;
  /** True only when Cloudflare passed the token and it was solved on `hostname`, the page's host. */
  verify(token: string, ip: string, hostname: string): Promise<boolean>;
}

export const LIMITS = {
  loginAccount: { limit: 10, windowSeconds: 15 * 60 },
  loginIp: { limit: 50, windowSeconds: 15 * 60 },
  resetEmail: { limit: 3, windowSeconds: 60 * 60 },
  resetIp: { limit: 20, windowSeconds: 60 * 60 },
  confirmIp: { limit: 20, windowSeconds: 15 * 60 },
  /** Codes asked for, silently past the limit, as for a reset: each one is an email to that address. */
  codeEmail: { limit: 5, windowSeconds: 60 * 60 },
  codeIp: { limit: 30, windowSeconds: 60 * 60 },
  /**
   * Code tries per account in a day, on top of the 15-minute login limit. Each new code allows 5 tries, so without this
   * an account's code could be guessed at about 600 tries a day. Only a try at a live code counts: one with no code to
   * guess cannot succeed, and counting it let anyone turn off code sign-in for an address. Past the limit a try is
   * refused as a wrong code would be, so the limit never tells whether the account exists or has a code. Password and
   * Google sign-in do not count towards it.
   */
  codeAccountDay: { limit: 15, windowSeconds: 24 * 60 * 60 },
  /** The same call when there is no live code, so that the time taken does not tell. Never reached. */
  codeAccountIdle: { limit: 1_000_000, windowSeconds: 60 },
  newPeoplePerAdmin: { limit: 30, windowSeconds: 60 * 60 },
  visitorSessionIp: { limit: 30, windowSeconds: 60 * 60 },
  /** High, because large mail providers press one-click links from few addresses, and tokens cannot be guessed. */
  unsubscribeIp: { limit: 1000, windowSeconds: 60 * 60 },
  visitorSessionWebsite: { limit: 3000, windowSeconds: 60 * 60 },
  visitorMessage: { limit: 20, windowSeconds: 60 },
  websiteVisitorMessages: { limit: 600, windowSeconds: 60 },
  /** Everything a visitor can ask for. Well above a chat, and well below hurting a database with a ceiling of about 45 writes a second. */
  visitorRequests: { limit: 120, windowSeconds: 60 },
  /** The writes with no limit of their own. Added to the limit on messages, one website stays under that ceiling. */
  websiteVisitorWrites: { limit: 1200, windowSeconds: 60 },
  /** Page views, in their own bucket, so that browsing cannot use up what messages need. */
  websiteVisitorPages: { limit: 1200, windowSeconds: 60 },
  /** A rating is one or two writes a conversation, so a website rarely comes near this. */
  websiteVisitorRatings: { limit: 300, windowSeconds: 60 },
  visitorUpload: { limit: 20, windowSeconds: 60 * 60 },
  websiteVisitorUploads: { limit: 500, windowSeconds: 60 * 60 },
} as const;

export const PASSWORD_RESET_JOB = 'auth.password_reset_email';
export const PASSWORD_CHANGED_JOB = 'auth.password_changed_email';
export const LOGIN_CODE_JOB = 'auth.login_code_email';
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

const invalidCredentials = () => new AppError(401, 'invalid_credentials', 'The email or password is incorrect');
const invalidCode = () => new AppError(401, 'invalid_code', 'That code is wrong or has expired. Ask for a new one');
const unauthorized = () => new AppError(401, 'unauthorized', 'Sign in again');
export const invalidToken = () => new AppError(400, 'invalid_token', 'This link is invalid or has expired');

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Limiter keys are hashed, so that emails and IP addresses do not appear in Durable Object names.
export const limitKey = async (kind: string, value: string) => `${kind}:${await sha256Hex(value.toLowerCase())}`;

const ipv6Words = (part: string | undefined): string[] =>
  !part
    ? []
    : part.split(':').flatMap((word) => {
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(word)) return [word];
        const [a, b, c, d] = word.split('.').map(Number) as [number, number, number, number];
        return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
      });

/**
 * What counts as one address for a limit. One connection usually holds a whole IPv6 /64, which is billions of
 * addresses, so a limit on the full address would limit nothing. Different spellings of an address must also
 * count as one. Anything that cannot be parsed is used as it stands, so it still counts against something.
 */
export function ipLimitValue(ip: string, ipv6Prefix: number = DEFAULT_ABUSE_LIMITS.ipv6Prefix): string {
  const address = ip.trim().toLowerCase().split('%')[0]!;
  if (!address.includes(':')) return address;
  const parts = address.split('::');
  if (parts.length > 2) return address;
  const head = ipv6Words(parts[0]);
  const tail = ipv6Words(parts[1]);
  const missing = 8 - head.length - tail.length;
  if (parts.length === 1 ? missing !== 0 : missing < 1) return address;
  const words = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return address;
  const numbers = words.map((word) => parseInt(word, 16));
  // An IPv4 address written as IPv6 is that IPv4 address.
  if (numbers.slice(0, 5).every((n) => n === 0) && numbers[5] === 0xffff) {
    return [numbers[6]! >> 8, numbers[6]! & 255, numbers[7]! >> 8, numbers[7]! & 255].join('.');
  }
  const kept = numbers.slice(0, Math.ceil(ipv6Prefix / 16)).map((n, i) => {
    const bits = Math.min(16, ipv6Prefix - i * 16);
    return (n & (0xffff << (16 - bits)) & 0xffff).toString(16);
  });
  return `${kept.join(':')}::/${ipv6Prefix}`;
}

/** Every limit on an address goes through this, so that none of them can miss the rule above. */
export const limitKeyForIp = (deps: Pick<AuthDeps, 'limits'>, kind: string, ip: string) => limitKey(kind, ipLimitValue(ip, deps.limits.ipv6Prefix));

export async function enforce(limiter: RateLimiter, key: string, rule: { limit: number; windowSeconds: number }): Promise<void> {
  const result = await limiter.consume(key, rule.limit, rule.windowSeconds);
  if (!result.allowed) {
    throw new AppError(429, 'rate_limited', 'Too many attempts. Try again later', { retryAfterSeconds: result.retryAfterSeconds });
  }
}

export interface IssuedTokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  clientType: ClientType;
}

async function issueAccess(deps: AuthDeps, userId: string, sessionId: string) {
  const now = Math.floor(Date.now() / 1000);
  const accessToken = await signAccessToken(deps.signingKey, { userId, sessionId, installationId: deps.installationId }, now);
  return { accessToken, accessTokenExpiresAt: toIso((now + ACCESS_TOKEN_TTL_SECONDS) * 1000) };
}

/** For every way in but single sign-on, where that is the only one (ADR-0050). */
export function refuseIfSsoOnly(deps: Pick<AuthDeps, 'signIn'>): void {
  if (deps.signIn?.only) throw new AppError(403, 'sso_only', 'This server signs people in only through their company. Use its button on the sign-in page');
}

export async function login(
  deps: AuthDeps,
  input: { email: string; password: string; clientType: ClientType; clientLabel: string | null; ip: string },
): Promise<IssuedTokens> {
  refuseIfSsoOnly(deps);
  // The account key is hashed from the submitted email, so limits behave the same for unknown accounts.
  const accountKey = await limitKey('login-account', input.email);
  await enforce(deps.limiter, await limitKeyForIp(deps, 'login-ip', input.ip), LIMITS.loginIp);
  await enforce(deps.limiter, accountKey, LIMITS.loginAccount);

  const user = await findUserForLogin(deps.db, input.email);
  const verified = user && isUsableHash(user.passwordHash) ? await verifyPassword(input.password, user.passwordHash) : await verifyAgainstDummy(input.password);
  // A disabled account gets the same answer as a wrong password, after the same work.
  if (!user || !verified || user.disabledAt !== null) throw invalidCredentials();

  let passwordHash = user.passwordHash;
  if (needsRehash(passwordHash)) {
    const upgraded = await hashPassword(input.password);
    if (await upgradePasswordHash(deps.db, user.id, passwordHash, upgraded)) passwordHash = upgraded;
  }
  await deps.limiter.reset(accountKey);
  return startSession(deps, user.id, input.clientType, input.clientLabel, passwordHash);
}

/** The session every way of signing in ends with. `passwordHash` is the one checked, if it was a password: refused if it has changed since. */
export async function startSession(deps: AuthDeps, userId: string, clientType: ClientType, clientLabel: string | null, passwordHash?: string, method?: 'sso'): Promise<IssuedTokens> {
  if (method !== 'sso') refuseIfSsoOnly(deps);
  const refreshToken = generateOpaqueToken();
  const sessionId = await createSession(deps.db, { userId, refreshTokenHash: await hashOpaqueToken(refreshToken), clientType, clientLabel, passwordHash, sso: method === 'sso' });
  if (!sessionId) throw invalidCredentials();
  return { ...(await issueAccess(deps, userId, sessionId)), refreshToken, clientType };
}

// ---------- Email codes (ADR-0025) ----------

export function loginCodeJob(userId: string): JobEnvelope<{ userId: string }> {
  const id = newId('job');
  return {
    v: 1,
    type: LOGIN_CODE_JOB,
    id,
    idempotencyKey: id,
    workspaceId: null,
    occurredAt: new Date().toISOString(),
    // A code that arrives after it has expired is no use to anyone.
    notAfter: new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString(),
    payload: { userId },
  };
}

/** As for a password reset: the caller answers 202 first, and nothing says whether the account exists. */
export async function requestLoginCode(deps: AuthDeps, input: { email: string; ip: string }): Promise<void> {
  refuseIfSsoOnly(deps);
  const [byIp, byEmail] = await Promise.all([
    deps.limiter.consume(await limitKeyForIp(deps, 'code-ip', input.ip), LIMITS.codeIp.limit, LIMITS.codeIp.windowSeconds),
    deps.limiter.consume(await limitKey('code-email', input.email), LIMITS.codeEmail.limit, LIMITS.codeEmail.windowSeconds),
  ]);
  if (!byIp.allowed || !byEmail.allowed) return;
  const userId = await findActiveUserId(deps.db, input.email);
  if (userId) await deps.emailJobs.send(loginCodeJob(userId));
}

/** Six digits, each equally likely: rejection sampling, so that no code is likelier than another. */
export function newLoginCode(): string {
  const bytes = new Uint32Array(1);
  const limit = Math.floor(0xffffffff / 1_000_000) * 1_000_000;
  for (;;) {
    crypto.getRandomValues(bytes);
    if (bytes[0]! < limit) return String(bytes[0]! % 1_000_000).padStart(6, '0');
  }
}

/** Salted with the user's ID, so that one table of the million codes does not undo every row. */
export const hashLoginCode = (userId: string, code: string) => sha256Hex(`login-code:${userId}:${code}`);

/** The code is made as the email is sent, so it never sits in a queue. A failed send throws, and the job retries. */
export async function sendLoginCodeEmail(
  deps: { db: Database; email: EmailProvider; publicBaseUrl: string; installationName: string; fromEmail: string },
  userId: string,
): Promise<void> {
  const contact = await getUserContact(deps.db, userId);
  if (!contact) return;
  const code = newLoginCode();
  const codeHash = await hashLoginCode(userId, code);
  await storeLoginCode(deps.db, userId, codeHash, LOGIN_CODE_TTL_MS);
  await deps.email.send({
    to: contact.email,
    from: { name: deps.installationName, email: deps.fromEmail },
    subject: `${code} is your ${deps.installationName} sign-in code`,
    text: `Your sign-in code is ${code}. It works once, for 10 minutes.\n\nIf you did not ask for it, you can ignore this email: nobody can sign in without it.`,
    html: `<p>Hello ${escapeHtml(contact.name)},</p><p>Your sign-in code is</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p><p>It works once, for 10 minutes.</p><p>If you did not ask for it, you can ignore this email: nobody can sign in without it.</p>`,
    idempotencyKey: `login-code:${codeHash}`,
  });
}

/** Never a user's ID: IDs are generated with a prefix and random characters. */
const NO_USER = 'usr_none';

/** Counts against the same limits as a password, so a code cannot be guessed faster than a password can. */
export async function loginWithCode(
  deps: AuthDeps,
  input: { email: string; code: string; clientType: ClientType; clientLabel: string | null; ip: string },
): Promise<IssuedTokens> {
  refuseIfSsoOnly(deps);
  const accountKey = await limitKey('login-account', input.email);
  const dayKey = await limitKey('code-account-day', input.email);
  await enforce(deps.limiter, await limitKeyForIp(deps, 'login-ip', input.ip), LIMITS.loginIp);
  await enforce(deps.limiter, accountKey, LIMITS.loginAccount);
  const userId = await findActiveUserId(deps.db, input.email);
  // The same work whether or not the account exists, or has a code, so that the time taken does not tell.
  const subject = userId ?? NO_USER;
  const live = await hasLiveLoginCode(deps.db, subject);
  const day = live
    ? await deps.limiter.consume(dayKey, LIMITS.codeAccountDay.limit, LIMITS.codeAccountDay.windowSeconds)
    : await deps.limiter.consume(await limitKey('code-account-idle', input.email), LIMITS.codeAccountIdle.limit, LIMITS.codeAccountIdle.windowSeconds);
  if (!day.allowed) throw invalidCode();
  const valid = /^\d{6}$/.test(input.code) && (await consumeLoginCode(deps.db, subject, await hashLoginCode(subject, input.code)));
  if (!userId || !valid) throw invalidCode();
  await Promise.all([deps.limiter.reset(accountKey), deps.limiter.reset(dayKey)]);
  return startSession(deps, userId, input.clientType, input.clientLabel);
}

export async function refresh(deps: AuthDeps, presentedToken: string): Promise<IssuedTokens> {
  const refreshToken = generateOpaqueToken();
  const result = await rotateRefreshToken(deps.db, await hashOpaqueToken(presentedToken), await hashOpaqueToken(refreshToken), deps.signIn);
  // Reuse and an unknown token look the same to the caller. The session is already revoked.
  if (result.outcome !== 'rotated') throw unauthorized();
  return { ...(await issueAccess(deps, result.userId, result.sessionId)), refreshToken, clientType: result.clientType };
}

/** Returns the outbox rows that close the session's sockets, to dispatch now. */
export const logout = (deps: Pick<AuthDeps, 'db'>, sessionId: string) => revokeSession(deps.db, sessionId);

/**
 * Signature first, then a read, so that a revoked session or disabled user stops working at once. `admit` runs between
 * the two and may refuse, so that a flood of requests with one good token does not reach the database.
 */
export async function authenticate(deps: Pick<AuthDeps, 'db' | 'installationId' | 'verificationKeys' | 'signIn'>, bearerToken: string, admit?: (userId: string) => Promise<void>): Promise<Principal> {
  const verified = await verifyAccessToken(bearerToken, deps.verificationKeys, deps.installationId);
  if (!verified.ok) throw unauthorized();
  await admit?.(verified.claims.sub);
  const principal = await loadPrincipal(deps.db, verified.claims.sub, verified.claims.sid, deps.signIn);
  if (!principal) throw unauthorized();
  return principal;
}

export async function getMe(deps: Pick<AuthDeps, 'db'>, principal: Principal) {
  const [memberships, language] = await Promise.all([listMemberships(deps.db, principal.userId), userLanguage(deps.db, principal.userId)]);
  return {
    id: principal.userId,
    email: principal.email,
    name: principal.name,
    language: language as HelpLanguage | null,
    isInstallationAdmin: (await authorizeInstallationAdmin(deps.db, principal.userId)) !== null,
    memberships: memberships.map((m) => ({
      memberId: m.memberId,
      role: m.role,
      workspace: { id: m.workspaceId, name: m.workspaceName, slug: m.workspaceSlug, createdAt: toIso(m.workspaceCreatedAt) },
    })),
  };
}

/** The language the user reads, which translation is into (ADR-0024). The contract allows only OpenChat's own. */
export async function updateMe(deps: Pick<AuthDeps, 'db'>, principal: Principal, input: { language: HelpLanguage }) {
  await setUserLanguage(deps.db, principal.userId, input.language);
  return getMe(deps, principal);
}

export function passwordResetJob(userId: string): JobEnvelope<{ userId: string }> {
  const id = newId('job');
  return {
    v: 1,
    type: PASSWORD_RESET_JOB,
    id,
    idempotencyKey: id,
    workspaceId: null,
    occurredAt: new Date().toISOString(),
    notAfter: new Date(Date.now() + RESET_TTL_MS).toISOString(),
    payload: { userId },
  };
}

/**
 * The caller answers 202 before this finishes, by way of waitUntil, so that timing does not reveal whether
 * the account exists. The job carries only the user ID: the reset token is created when the email is sent,
 * so it never sits in a queue or a dead-letter record.
 */
export async function requestPasswordReset(deps: AuthDeps, input: { email: string; ip: string }): Promise<void> {
  refuseIfSsoOnly(deps);
  const [byIp, byEmail] = await Promise.all([
    deps.limiter.consume(await limitKeyForIp(deps, 'reset-ip', input.ip), LIMITS.resetIp.limit, LIMITS.resetIp.windowSeconds),
    deps.limiter.consume(await limitKey('reset-email', input.email), LIMITS.resetEmail.limit, LIMITS.resetEmail.windowSeconds),
  ]);
  // Silently, because an error would reveal which addresses are being limited.
  if (!byIp.allowed || !byEmail.allowed) return;
  const userId = await findActiveUserId(deps.db, input.email);
  if (userId) await deps.emailJobs.send(passwordResetJob(userId));
}

export const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const RESET_ENDS_KEYS = 'If you have made API keys, they stop working too, and anything that uses one, such as Zapier, needs a new key afterwards.';

/**
 * A failed send throws, so the job retries. Each attempt has its own token and so a different body, and
 * providers reject a reused idempotency key with a changed body, so the key follows the token. A crash after
 * sending can therefore send two emails, each with a working link, which is harmless.
 */
export async function sendPasswordResetEmail(
  deps: { db: Database; email: EmailProvider; publicBaseUrl: string; installationName: string; fromEmail: string },
  userId: string,
): Promise<void> {
  const contact = await getUserContact(deps.db, userId);
  if (!contact) return;
  const token = generateOpaqueToken();
  const tokenHash = await hashOpaqueToken(token);
  await issueAuthToken(deps.db, { tokenHash, userId, purpose: 'password_reset', ttlMs: RESET_TTL_MS });
  // In the fragment, which browsers do not send to servers, so the token stays out of access logs.
  const link = `${deps.publicBaseUrl.replace(/\/+$/, '')}/reset-password#token=${token}`;
  await deps.email.send({
    to: contact.email,
    from: { name: deps.installationName, email: deps.fromEmail },
    subject: `Reset your ${deps.installationName} password`,
    text: `Use this link to choose a new password. It expires in one hour.\n\n${link}\n\nA new password signs you out on all your devices. ${RESET_ENDS_KEYS}\n\nIf you did not ask for this, you can ignore this email.`,
    html: `<p>Hello ${escapeHtml(contact.name)},</p><p>Use this link to choose a new password. It expires in one hour.</p><p><a href="${escapeHtml(link)}">Reset your password</a></p><p>A new password signs you out on all your devices. ${RESET_ENDS_KEYS}</p><p>If you did not ask for this, you can ignore this email.</p>`,
    idempotencyKey: `password-reset:${tokenHash}`,
  });
}

/** Returns whose password it was. */
export async function completePasswordReset(deps: AuthDeps, input: { token: string; password: string; ip: string }): Promise<string> {
  refuseIfSsoOnly(deps);
  await enforce(deps.limiter, await limitKeyForIp(deps, 'confirm-ip', input.ip), LIMITS.confirmIp);
  if (input.password.length < MIN_PASSWORD_LENGTH) throw new AppError(400, 'password_too_short', 'Choose a longer password');
  const tokenHash = await hashOpaqueToken(input.token);
  // Hashing is costly, so an invalid token is turned away first. The batch still makes the real decision.
  const userId = await findAuthTokenUser(deps.db, tokenHash, 'password_reset');
  if (!userId) throw invalidToken();
  if (!(await confirmPasswordReset(deps.db, tokenHash, await hashPassword(input.password)))) throw invalidToken();
  return userId;
}

export function passwordChangedJob(userId: string): JobEnvelope<{ userId: string }> {
  const id = newId('job');
  return { v: 1, type: PASSWORD_CHANGED_JOB, id, idempotencyKey: id, workspaceId: null, occurredAt: new Date().toISOString(), payload: { userId } };
}

/** So that someone whose password was changed by another person finds out. A first password sends it too. */
export async function sendPasswordChangedEmail(
  deps: { db: Database; email: EmailProvider; publicBaseUrl: string; installationName: string; fromEmail: string },
  job: { userId: string; idempotencyKey: string },
): Promise<void> {
  const contact = await getUserContact(deps.db, job.userId);
  if (!contact) return;
  const link = `${deps.publicBaseUrl.replace(/\/+$/, '')}/forgot-password`;
  await deps.email.send({
    to: contact.email,
    from: { name: deps.installationName, email: deps.fromEmail },
    subject: `Your ${deps.installationName} password was changed`,
    text: `A new password was set for your account. If that was you, there is nothing to do.\n\nIf it was not, someone else may be able to read your email. Secure your email account first, then choose a new password at ${link}, and tell your administrator.`,
    html: `<p>Hello ${escapeHtml(contact.name)},</p><p>A new password was set for your account. If that was you, there is nothing to do.</p><p>If it was not, someone else may be able to read your email. Secure your email account first, then <a href="${escapeHtml(link)}">choose a new password</a>, and tell your administrator.</p>`,
    idempotencyKey: `password-changed:${job.idempotencyKey}`,
  });
}

export async function completeEmailVerification(deps: AuthDeps, input: { token: string; ip: string }): Promise<void> {
  await enforce(deps.limiter, await limitKeyForIp(deps, 'confirm-ip', input.ip), LIMITS.confirmIp);
  if (!(await confirmEmailVerification(deps.db, await hashOpaqueToken(input.token)))) throw invalidToken();
}
