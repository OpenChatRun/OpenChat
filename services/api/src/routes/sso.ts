/** Single sign-on (ADR-0050). The flow itself is in @openchat/core's sso. */
import { ssoCallbackRoute, ssoExchangeRoute, ssoStartRoute } from '@openchat/api-contracts';
import { appRedirectAllowed, exchangeAppCode, issueAppCode, parsePendingSignIn, ssoAccount, startSession, startSso, type AppPendingSignIn } from '@openchat/core';
import { AppError } from '@openchat/shared';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { authDeps, type App, type AppEnv } from '../context';
import { limitOpenRequests } from '../request-limits';
import { ssoClient } from '../sso-settings';
import { dataKeysFor } from '../whatsapp';
import { backToApp } from './app-return';
import { clientIp, tokenResponse } from './auth';

/** `__Host-`, as for Google's: no other host, such as a sibling subdomain, can plant a state of its own. */
const PENDING_COOKIE = '__Host-oc_sso';
/** What the sign-in page has words for. Anything else is logged, and shown as sso_failed. */
const SHOWN = new Set(['sso_no_account', 'sso_unverified', 'sso_other_link', 'rate_limited']);

const redirectUri = (c: Context<AppEnv>) => `${new URL(c.req.url).origin}/api/v1/auth/sso/callback`;

/** Back to where the sign-in started, the dashboard or the app, with what it has words for. */
const back = (c: Context<AppEnv>, pending: AppPendingSignIn | null, code: string) => backToApp(c, pending, { error: code }) ?? c.redirect(`/?signin=${code}`, 302);

const unavailable = () => new AppError(404, 'sso_unavailable', 'This server does not offer single sign-on');

function failed(c: Context<AppEnv>, pending: AppPendingSignIn | null, error: unknown) {
  if (error instanceof AppError && SHOWN.has(error.code)) return back(c, pending, error.code);
  const { name, message } = error as Error;
  // Our own reasons only: another error's message could hold what the provider sent.
  c.get('log').warn('sso_failed', { errorName: name, ...(message.startsWith('sso_') ? { reason: message } : {}) });
  return back(c, pending, 'sso_failed');
}

export function registerSsoRoutes(app: App) {
  app.openapi(ssoStartRoute, async (c) => {
    const client = ssoClient(c.env);
    if (!client) throw unavailable();
    const query = c.req.valid('query');
    const mobile = query.client === 'mobile';
    if (mobile && !(query.app_redirect && query.app_challenge && appRedirectAllowed(query.app_redirect))) {
      throw new AppError(400, 'validation_failed', "client=mobile needs the app's return address and its challenge");
    }
    const from = mobile ? { client: 'mobile' as const, appRedirect: query.app_redirect!, appChallenge: query.app_challenge! } : { client: 'dashboard' as const };
    await limitOpenRequests(c);
    try {
      const { url, pending } = await startSso(client, redirectUri(c), from);
      // Lax, not Strict: it must come back with the provider's top-level redirect to the callback.
      setCookie(c, PENDING_COOKIE, JSON.stringify(pending), { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 10 * 60 });
      return c.redirect(url, 302) as never;
    } catch (error) {
      return failed(c, { ...from, state: '', verifier: '', nonce: '' }, error) as never;
    }
  });

  app.openapi(ssoCallbackRoute, async (c) => {
    const client = ssoClient(c.env);
    const pending = parsePendingSignIn<AppPendingSignIn>(getCookie(c, PENDING_COOKIE));
    deleteCookie(c, PENDING_COOKIE, { path: '/', secure: true });
    const query = c.req.valid('query');
    // The state must match this browser's own cookie, so nobody can sign someone else in to their account.
    const ours = pending !== null && query.state === pending.state;
    // They cancelled, or their company has not let them use OpenChat. The provider does not say which.
    if (ours && query.error === 'access_denied') return back(c, pending, 'sso_denied') as never;
    try {
      if (!client || !ours || !query.code) throw new Error(!client ? 'sso_unavailable' : ours ? 'sso_provider_error' : 'sso_state_mismatch');
      const keys = await dataKeysFor(c.env);
      if (!keys) throw new Error('sso_data_key_missing');
      const deps = await authDeps(c.env);
      const userId = await ssoAccount(deps, { client, keys }, { code: query.code, redirectUri: redirectUri(c), pending, ip: clientIp(c) });
      if (pending.client === 'mobile') {
        const toApp = backToApp(c, pending, { code: await issueAppCode(deps, 'sso', userId, pending.appChallenge!) });
        if (!toApp) throw new Error('sso_app_address');
        return toApp as never;
      }
      tokenResponse(c, await startSession(deps, userId, 'dashboard', 'Dashboard', undefined, 'sso'));
      return c.redirect('/', 302) as never;
    } catch (error) {
      return failed(c, pending, error) as never;
    }
  });

  app.openapi(ssoExchangeRoute, async (c) => {
    if (!ssoClient(c.env)) throw unavailable();
    await limitOpenRequests(c);
    const body = c.req.valid('json');
    const tokens = await exchangeAppCode(await authDeps(c.env), 'sso', { code: body.code, verifier: body.verifier, clientLabel: body.clientLabel ?? null });
    return c.json(tokenResponse(c, tokens), 200);
  });
}
