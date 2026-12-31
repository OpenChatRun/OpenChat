/**
 * Single sign-on with the installation's own OpenID Connect provider (ADR-0050). It signs in to accounts that exist,
 * and about once an hour asks the provider whether each person is still there.
 */
import { open, seal, type DataKeys } from '@openchat/auth';
import { claimSsoCheck, failSsoCheck, findOrLinkSsoAccount, passSsoCheck, recordSsoSignIn, type Database } from '@openchat/database';
import { AppError } from '@openchat/shared';
import type { AppPendingSignIn } from './app-sign-in';
import { enforce, LIMITS, limitKeyForIp, type AuthDeps } from './auth-flows';
import { authorizeUrl, idTokenClaims, newPendingSignIn, type Claims, type PendingSignIn } from './oidc';

export interface SsoClient {
  /** Exactly as the provider's discovery document names it. */
  issuer: string;
  clientId: string;
  clientSecret: string;
}

interface Provider {
  authorize: string;
  token: string;
  userinfo: string | null;
  /** Its scopes, or null if it does not list them. */
  scopes: string[] | null;
  /** How the client proves itself at the token endpoint: in the header, unless the provider only takes it in the body. */
  secretInBody: boolean;
}

const GOOGLE_ISSUER = /^(https:\/\/)?accounts\.google\.com\/?$/i;
const FETCH_TIMEOUT_MS = 10_000;
const PROVIDER_MAX_AGE_MS = 10 * 60 * 1000;

const isLocal = (url: URL) => url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');

/** What is wrong with an issuer, or null. `allowLocal` is for a provider on a developer's own machine. */
export function issuerProblem(issuer: string, allowLocal = false): string | null {
  if (GOOGLE_ISSUER.test(issuer)) return 'Google signs in every Google account. Use Continue with Google instead, with GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET';
  if (!URL.canParse(issuer)) return 'SSO_ISSUER must be an https address';
  const url = new URL(issuer);
  if (url.protocol !== 'https:' && !(allowLocal && isLocal(url))) return 'SSO_ISSUER must be an https address';
  if (url.search || url.hash || url.username || url.password) return 'SSO_ISSUER must be only an address, as the provider names it';
  return null;
}

let cached: { issuer: string; provider: Provider; loadedAt: number } | undefined;

/** The provider's addresses. Throws if they cannot be read, or if the document is another issuer's. */
async function providerOf(client: SsoClient, fetcher: typeof fetch): Promise<Provider> {
  if (cached?.issuer === client.issuer && Date.now() - cached.loadedAt < PROVIDER_MAX_AGE_MS) return cached.provider;
  const response = await fetcher(`${client.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`sso_discovery_${response.status}`);
  const document = (await response.json()) as Record<string, unknown>;
  // Also refuses Entra's `common` and `organizations`, which would let in any company's people.
  if (document.issuer !== client.issuer) throw new Error('sso_issuer_mismatch');
  const local = isLocal(new URL(client.issuer));
  const address = (value: unknown): string => {
    if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('sso_endpoint_missing');
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(local && isLocal(url))) throw new Error('sso_endpoint_not_https');
    return value;
  };
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null);
  const methods = list(document.token_endpoint_auth_methods_supported);
  const provider: Provider = {
    authorize: address(document.authorization_endpoint),
    token: address(document.token_endpoint),
    userinfo: document.userinfo_endpoint === undefined ? null : address(document.userinfo_endpoint),
    scopes: list(document.scopes_supported),
    secretInBody: methods !== null && !methods.includes('client_secret_basic') && methods.includes('client_secret_post'),
  };
  cached = { issuer: client.issuer, provider, loadedAt: Date.now() };
  return provider;
}

/** Tests only: each has its own provider. */
export const forgetSsoProvider = () => void (cached = undefined);

const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

async function askForTokens(client: SsoClient, provider: Provider, grant: Record<string, string>, fetcher: typeof fetch): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetcher(provider.token, {
    method: 'POST',
    // The secret never follows a redirect.
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      ...(provider.secretInBody ? {} : { authorization: `Basic ${btoa(`${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`)}` }),
    },
    body: new URLSearchParams({ ...grant, ...(provider.secretInBody ? { client_id: client.clientId, client_secret: client.clientSecret } : {}) }),
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, body };
}

/** `from` is who asked: the dashboard, or the phone app with its return address and challenge. */
export async function startSso(client: SsoClient, redirectUri: string, from: Omit<AppPendingSignIn, keyof PendingSignIn>, fetcher: typeof fetch = fetch): Promise<{ url: string; pending: AppPendingSignIn }> {
  const provider = await providerOf(client, fetcher);
  const pending = { ...newPendingSignIn(), ...from };
  // For the refresh token. A provider that lists its scopes without it can refuse the whole sign-in for asking.
  const offline = provider.scopes === null || provider.scopes.includes('offline_access');
  return { url: await authorizeUrl(provider.authorize, { clientId: client.clientId, redirectUri, scope: `openid email profile${offline ? ' offline_access' : ''}`, pending }), pending };
}

const isTrue = (value: unknown) => value === true || value === 'true' || value === 1 || value === '1';

/** The person's address, only if the provider says it is theirs. `xms_edov` is how Entra says it. */
const verifiedEmail = (claims: Claims): string | null =>
  typeof claims.email === 'string' && claims.email.length > 0 && (isTrue(claims.email_verified) || isTrue(claims.xms_edov)) ? claims.email.toLowerCase() : null;

/** Whether the ID token settles it. Okta's has the email, and says only at userinfo whether it is verified. */
const saysVerified = (claims: Claims) => typeof claims.email === 'string' && (claims.email_verified ?? claims.xms_edov) !== undefined;

/** Some providers put the email, or whether it is verified, only here. The answer counts only for the same person as the ID token. */
async function userinfo(provider: Provider, accessToken: unknown, subject: string, fetcher: typeof fetch): Promise<Claims | null> {
  if (!provider.userinfo || typeof accessToken !== 'string') return null;
  const response = await fetcher(provider.userinfo, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` } });
  const claims = response.ok ? ((await response.json().catch(() => null)) as Claims | null) : null;
  return claims?.sub === subject ? claims : null;
}

const tokenContext = (userId: string) => `sso-refresh-token:${userId}`;

const REFUSALS = {
  no_account: ['sso_no_account', 'No account here uses your address. Ask an admin to add you'],
  unverified: ['sso_unverified', 'Your sign-in provider did not confirm your email address'],
  other_link: ['sso_other_link', 'The account with your address is linked to someone else at your sign-in provider. Ask an admin to remove the link'],
} as const;

/** Trades the provider's code for the account it belongs to, linking it the first time. The caller starts the session, as `sso`. */
export async function ssoAccount(
  deps: AuthDeps,
  sso: { client: SsoClient; keys: DataKeys },
  input: { code: string; redirectUri: string; pending: PendingSignIn; ip: string },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  await enforce(deps.limiter, await limitKeyForIp(deps, 'login-ip', input.ip), LIMITS.loginIp);
  const { client, keys } = sso;
  const provider = await providerOf(client, fetcher);
  const { status, body } = await askForTokens(client, provider, { grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri, code_verifier: input.pending.verifier }, fetcher);
  if (status !== 200 || !body) throw new Error(`sso_token_${status}`);
  const claims = idTokenClaims(body.id_token, { issuers: [client.issuer], clientId: client.clientId, nonce: input.pending.nonce });
  if (!claims || typeof claims.sub !== 'string' || claims.sub === '') throw new Error('sso_id_token_refused');
  const about = saysVerified(claims) ? claims : ((await userinfo(provider, body.access_token, claims.sub, fetcher)) ?? claims);
  const account = await findOrLinkSsoAccount(deps.db, { issuer: client.issuer, subject: claims.sub, email: verifiedEmail(about) });
  if (account.outcome !== 'found') {
    const [code, title] = REFUSALS[account.outcome];
    throw new AppError(403, code, title);
  }
  const token = typeof body.refresh_token === 'string' ? await seal(keys, body.refresh_token, tokenContext(account.userId)) : null;
  // Before the session, which is refused while the provider does not vouch for them.
  await recordSsoSignIn(deps.db, account.userId, token);
  return account.userId;
}

export type SsoCheckResult = { result: 'not_due' | 'passed' | 'waiting' } | { result: 'ended'; why: 'refused' | 'unreachable'; told: { workspaceId: string; memberId: string }[] };

/**
 * Asks the provider about one person, with their refresh token. Only its clear refusal ends their sessions at once.
 * Anything else, such as our own client secret having expired, says nothing about the person, so it is tried again and
 * ends them only after a day.
 */
export async function checkSsoPerson(deps: { db: Database; client: SsoClient; keys: DataKeys | null; onTrouble?: (reason: string) => void }, userId: string, fetcher: typeof fetch = fetch): Promise<SsoCheckResult> {
  const { db, client } = deps;
  const check = await claimSsoCheck(db, client.issuer, userId);
  if (!check) return { result: 'not_due' };
  const fail = async (why: 'refused' | 'unreachable'): Promise<SsoCheckResult> => {
    const told = await failSsoCheck(db, userId, check.checkId, why);
    return told ? { result: 'ended', why, told } : { result: 'waiting' };
  };
  // Nothing to ask with: their time since signing in is up.
  if (check.refreshTokenEnc === null || check.keyVersion === null) return fail('refused');
  let answer: Awaited<ReturnType<typeof askForTokens>>;
  try {
    if (!deps.keys) throw new Error('data_key_missing');
    const refreshToken = await open(deps.keys, { ciphertext: check.refreshTokenEnc, keyVersion: check.keyVersion }, tokenContext(userId));
    answer = await askForTokens(client, await providerOf(client, fetcher), { grant_type: 'refresh_token', refresh_token: refreshToken }, fetcher);
    if (answer.status === 200 && answer.body) {
      // Stored before anything else: a provider that rotates has already ended the old one.
      const next = typeof answer.body.refresh_token === 'string' ? await seal(deps.keys, answer.body.refresh_token, tokenContext(userId)) : null;
      const claims = answer.body.id_token === undefined ? null : idTokenClaims(answer.body.id_token, { issuers: [client.issuer], clientId: client.clientId });
      if (claims && claims.sub !== check.subject) return fail('refused');
      await passSsoCheck(db, userId, check.checkId, next);
      return { result: 'passed' };
    }
  } catch (error) {
    deps.onTrouble?.((error as Error).message.startsWith('sso_') ? (error as Error).message : (error as Error).name);
    return fail('unreachable');
  }
  if (answer.status === 400 && answer.body?.error === 'invalid_grant') return fail('refused');
  deps.onTrouble?.(`sso_token_${answer.status}`);
  return fail('unreachable');
}
