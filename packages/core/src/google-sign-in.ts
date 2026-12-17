/**
 * "Continue with Google" (ADR-0025): the OpenID Connect authorisation code flow with PKCE, run by the server. It signs
 * in to an existing account whose email is the Google account's verified email, and never creates one.
 */
import { generateOpaqueToken, hashOpaqueToken } from '@openchat/auth';
import { findActiveUserId, storeGoogleAppCode, takeGoogleAppCode } from '@openchat/database';
import { AppError } from '@openchat/shared';
import { enforce, LIMITS, limitKeyForIp, startSession, type AuthDeps, type IssuedTokens } from './auth-flows';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const APP_CODE_TTL_MS = 60 * 1000;

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

/** What the browser carries, in an HttpOnly cookie, from the start of a sign-in to Google's return. */
export interface GooglePending {
  state: string;
  verifier: string;
  nonce: string;
  client: 'dashboard' | 'mobile';
  /** The phone app's own return address and PKCE challenge. */
  appRedirect?: string;
  appChallenge?: string;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/**
 * The phone app's verified return address (ADR-0038). Only the official app can open it, as openchat.run publishes, so
 * unlike a scheme no other app on the phone can take the code. One address for every installation.
 */
export const APP_RETURN_URL = 'https://www.openchat.run/app/google-return';

/**
 * Only the app's verified address, or an address with one of the installation's app schemes, such as `openchat://`,
 * so that this cannot send a browser anywhere else. A code it carries is useless without the verifier, which only the
 * app that started has. Schemes are refused once the app returns to the verified address everywhere (ADR-0038, step 3).
 */
export function appRedirectAllowed(redirect: string, schemes: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(redirect);
  } catch {
    return false;
  }
  if (redirect === APP_RETURN_URL) return true;
  return schemes.some((scheme) => url.protocol === `${scheme}:`);
}

export async function startGoogleSignIn(
  client: GoogleClient,
  input: { redirectUri: string; client: 'dashboard' | 'mobile'; appRedirect?: string; appChallenge?: string },
): Promise<{ url: string; pending: GooglePending }> {
  const pending: GooglePending = {
    state: generateOpaqueToken(),
    verifier: generateOpaqueToken(),
    nonce: generateOpaqueToken(),
    client: input.client,
    ...(input.appRedirect ? { appRedirect: input.appRedirect } : {}),
    ...(input.appChallenge ? { appChallenge: input.appChallenge } : {}),
  };
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: 'openid email',
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: await s256(pending.verifier),
    code_challenge_method: 'S256',
    // Always ask which account, so that a shared browser does not sign in as whoever used it last.
    prompt: 'select_account',
  });
  return { url: `${GOOGLE_AUTHORIZE_URL}?${params}`, pending };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const value: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Addresses Google itself gives out, which it never lets anyone else have. */
const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

/**
 * Whether Google can vouch that the address is still this Google account's. Anyone can make a Google account with an
 * address of another domain, and keep it after the address is passed to someone else, so Google's `email_verified`
 * proves the address only for Gmail and for a Google Workspace account of the address's own domain, which Google
 * names in `hd`. Google's own advice for signing in by email.
 */
export function googleOwnsAddress(email: string, hostedDomain: unknown): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return GMAIL_DOMAINS.has(domain) || (typeof hostedDomain === 'string' && hostedDomain.toLowerCase() === domain);
}

/**
 * Trades Google's code for an ID token and returns its verified email. The token comes straight from Google's token
 * endpoint over TLS, so its claims are trusted without checking its signature (OpenID Connect Core 3.1.3.7), but
 * which client it is for, who issued it, its nonce, its expiry and whether the email is verified are all checked.
 */
export async function verifiedGoogleEmail(
  client: GoogleClient,
  input: { code: string; redirectUri: string; pending: GooglePending },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const failed = () => new AppError(401, 'google_failed', 'Google sign-in did not work. Try again');
  const response = await fetcher(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: input.redirectUri,
      code_verifier: input.pending.verifier,
    }),
  });
  if (!response.ok) throw failed();
  const body = (await response.json().catch(() => null)) as { id_token?: unknown } | null;
  const claims = typeof body?.id_token === 'string' ? decodeJwtPayload(body.id_token) : null;
  if (!claims) throw failed();
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    !GOOGLE_ISSUERS.includes(claims.iss as string) ||
    !audience.includes(client.clientId) ||
    claims.nonce !== input.pending.nonce ||
    typeof claims.exp !== 'number' ||
    claims.exp * 1000 < Date.now() ||
    claims.email_verified !== true ||
    typeof claims.email !== 'string'
  ) {
    throw failed();
  }
  if (!googleOwnsAddress(claims.email, claims.hd)) throw new AppError(403, 'google_unproven_address', 'Google can vouch only for a Gmail or Google Workspace address. Sign in another way');
  return claims.email.toLowerCase();
}

/** The account for a Google email, or a refusal that says there is none: Google sign-in creates no accounts. */
export async function googleAccount(deps: AuthDeps, email: string, ip: string): Promise<string> {
  await enforce(deps.limiter, await limitKeyForIp(deps, 'login-ip', ip), LIMITS.loginIp);
  const userId = await findActiveUserId(deps.db, email);
  if (!userId) throw new AppError(404, 'google_no_account', 'No account here uses that Google address. Ask an admin to add you');
  return userId;
}

/** For the phone app: a one-time code for its return address, worth nothing without the app's verifier. */
export async function issueGoogleAppCode(deps: AuthDeps, userId: string, challenge: string): Promise<string> {
  const code = generateOpaqueToken();
  await storeGoogleAppCode(deps.db, { codeHash: await hashOpaqueToken(code), userId, challenge, ttlMs: APP_CODE_TTL_MS });
  return code;
}

export async function exchangeGoogleAppCode(deps: AuthDeps, input: { code: string; verifier: string; clientLabel: string | null }): Promise<IssuedTokens> {
  const taken = await takeGoogleAppCode(deps.db, await hashOpaqueToken(input.code));
  if (!taken || taken.challenge !== (await s256(input.verifier))) throw new AppError(401, 'invalid_code', 'That sign-in has expired. Try again');
  return startSession(deps, taken.userId, 'mobile', input.clientLabel);
}
