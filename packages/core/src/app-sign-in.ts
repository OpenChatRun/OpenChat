/**
 * Signing in to the phone app through a browser, with Google (ADR-0025) or single sign-on (ADR-0050). The app opens the
 * start address with a PKCE challenge of its own, and gets back a one-time code that only its verifier can exchange.
 */
import { generateOpaqueToken, hashOpaqueToken } from '@openchat/auth';
import { storeGoogleAppCode, takeGoogleAppCode } from '@openchat/database';
import { AppError } from '@openchat/shared';
import { startSession, type AuthDeps, type IssuedTokens } from './auth-flows';
import { s256, type PendingSignIn } from './oidc';

const APP_CODE_TTL_MS = 60 * 1000;

/** What the browser carries, in an HttpOnly cookie, from the start of a sign-in to the provider's return. */
export interface AppPendingSignIn extends PendingSignIn {
  client: 'dashboard' | 'mobile';
  /** The phone app's own return address and PKCE challenge. */
  appRedirect?: string;
  appChallenge?: string;
}

/**
 * The phone app's verified return address (ADR-0038). Only the official app can open it, as openchat.run publishes, so
 * unlike a scheme no other app on the phone can take the code. One address for every installation and way of signing in.
 */
export const APP_RETURN_URL = 'https://www.openchat.run/app/google-return';

/**
 * Only the app's verified address. The apps once returned to `openchat://`, which any app on the phone can claim, so a
 * start link someone else wrote could hand their app a member's code (ADR-0038, step 3).
 */
export const appRedirectAllowed = (redirect: string): boolean => redirect === APP_RETURN_URL;

export type AppSignInMethod = 'google' | 'sso';

/**
 * Codes are kept with the way they were earned, so that one from single sign-on cannot become a session that the
 * hourly check does not end, nor Google's one that it vouches for. A challenge itself never holds a colon.
 */
const kept = (method: AppSignInMethod, challenge: string) => (method === 'sso' ? `sso:${challenge}` : challenge);

/** A one-time code for the app's return address, worth nothing without the app's verifier. */
export async function issueAppCode(deps: AuthDeps, method: AppSignInMethod, userId: string, challenge: string): Promise<string> {
  const code = generateOpaqueToken();
  await storeGoogleAppCode(deps.db, { codeHash: await hashOpaqueToken(code), userId, challenge: kept(method, challenge), ttlMs: APP_CODE_TTL_MS });
  return code;
}

export async function exchangeAppCode(deps: AuthDeps, method: AppSignInMethod, input: { code: string; verifier: string; clientLabel: string | null }): Promise<IssuedTokens> {
  const taken = await takeGoogleAppCode(deps.db, await hashOpaqueToken(input.code));
  if (!taken || taken.challenge !== kept(method, await s256(input.verifier))) throw new AppError(401, 'invalid_code', 'That sign-in has expired. Try again');
  return startSession(deps, taken.userId, 'mobile', input.clientLabel, undefined, method === 'sso' ? 'sso' : undefined);
}
