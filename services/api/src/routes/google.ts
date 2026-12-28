/** Continue with Google (ADR-0025). The flow itself is in @openchat/core's google-sign-in. */
import { googleCallbackRoute, googleExchangeRoute, googleStartRoute } from '@openchat/api-contracts';
import { appRedirectAllowed, exchangeGoogleAppCode, googleAccount, issueGoogleAppCode, startGoogleSignIn, startSession, verifiedGoogleEmail, type GoogleClient, type GooglePending } from '@openchat/core';
import { AppError } from '@openchat/shared';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { authDeps, type App, type AppEnv } from '../context';
import type { Env } from '../env';
import { limitOpenRequests } from '../request-limits';
import { clientIp, tokenResponse } from './auth';

/**
 * `__Host-` makes browsers refuse this cookie from any other host, such as a sibling subdomain, and over plain HTTP.
 * Without it, someone who could set a cookie for the parent domain could plant their own state and return address.
 */
const PENDING_COOKIE = '__Host-oc_google';
const PENDING_PATH = '/';

/** Offered only when the operator has set up both halves of their own Google client. */
export function googleClient(env: Env): GoogleClient | null {
  return env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } : null;
}

const redirectUri = (c: Context<AppEnv>) => `${new URL(c.req.url).origin}/api/v1/auth/google/callback`;

function readPending(c: Context<AppEnv>): GooglePending | null {
  const raw = getCookie(c, PENDING_COOKIE);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as GooglePending;
    return typeof value.state === 'string' && typeof value.verifier === 'string' && typeof value.nonce === 'string' && (value.client === 'dashboard' || value.client === 'mobile')
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Back to where the sign-in started, saying what went wrong where it did. */
function finish(c: Context<AppEnv>, pending: GooglePending | null, outcome: { error: string } | { code: string }) {
  deleteCookie(c, PENDING_COOKIE, { path: PENDING_PATH, secure: true });
  // Checked again here, not only at the start: a code must never be sent to an address that is not the app's.
  if (pending?.client === 'mobile' && pending.appRedirect && appRedirectAllowed(pending.appRedirect)) {
    const url = new URL(pending.appRedirect);
    if ('code' in outcome) url.searchParams.set('code', outcome.code);
    else url.searchParams.set('error', outcome.error);
    // Which server this is, as RFC 9207 does: an app that started at another refuses the code, so that a hostile
    // server cannot send someone here to sign in and be handed a code for this one.
    url.searchParams.set('iss', new URL(c.req.url).origin);
    return c.redirect(url.toString(), 302);
  }
  return c.redirect('error' in outcome && outcome.error !== 'cancelled' ? `/?signin=${outcome.error}` : '/', 302);
}

export function registerGoogleRoutes(app: App) {
  app.openapi(googleStartRoute, async (c) => {
    const client = googleClient(c.env);
    if (!client) throw new AppError(404, 'google_unavailable', 'This server does not offer Google sign-in');
    const query = c.req.valid('query');
    if (query.client === 'mobile' && !(query.app_redirect && query.app_challenge && appRedirectAllowed(query.app_redirect))) {
      // Seen in the browser by someone whose app is older than 1.10.0, which returned to `openchat://`.
      throw new AppError(400, 'validation_failed', 'Update the OpenChat app to continue with Google, or sign in with a code or your password');
    }
    const { url, pending } = await startGoogleSignIn(client, {
      redirectUri: redirectUri(c),
      client: query.client,
      ...(query.client === 'mobile' ? { appRedirect: query.app_redirect!, appChallenge: query.app_challenge! } : {}),
    });
    // Lax, not Strict: it must come back with Google's top-level redirect to the callback.
    setCookie(c, PENDING_COOKIE, JSON.stringify(pending), { httpOnly: true, secure: true, sameSite: 'Lax', path: PENDING_PATH, maxAge: 10 * 60 });
    return c.redirect(url, 302) as never;
  });

  app.openapi(googleCallbackRoute, async (c) => {
    const client = googleClient(c.env);
    const pending = readPending(c);
    const query = c.req.valid('query');
    // The state must match this browser's own cookie, so nobody can sign someone else in to their account.
    // Someone who cancels at Google goes back quietly.
    if (query.error === 'access_denied' && pending && query.state === pending.state) return finish(c, pending, { error: 'cancelled' }) as never;
    if (!client || !pending || !query.code || !query.state || query.state !== pending.state) return finish(c, pending, { error: 'google_failed' }) as never;
    try {
      const email = await verifiedGoogleEmail(client, { code: query.code, redirectUri: redirectUri(c), pending });
      const deps = await authDeps(c.env);
      const userId = await googleAccount(deps, email, clientIp(c));
      if (pending.client === 'mobile') return finish(c, pending, { code: await issueGoogleAppCode(deps, userId, pending.appChallenge!) }) as never;
      tokenResponse(c, await startSession(deps, userId, 'dashboard', 'Dashboard'));
      return finish(c, pending, { code: '' }) as never;
    } catch (error) {
      const code = error instanceof AppError && (error.code === 'google_no_account' || error.code === 'google_unproven_address' || error.code === 'rate_limited') ? error.code : 'google_failed';
      if (code === 'google_failed') c.get('log').warn('google_sign_in_failed', { errorName: (error as Error).name });
      return finish(c, pending, { error: code }) as never;
    }
  });

  app.openapi(googleExchangeRoute, async (c) => {
    await limitOpenRequests(c);
    const body = c.req.valid('json');
    const tokens = await exchangeGoogleAppCode(await authDeps(c.env), { code: body.code, verifier: body.verifier, clientLabel: body.clientLabel ?? null });
    return c.json(tokenResponse(c, tokens), 200);
  });
}
