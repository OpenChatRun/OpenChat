/** Single sign-on (ADR-0050). The flow itself is in @openchat/core's sso. */
import { ssoCallbackRoute, ssoStartRoute } from '@openchat/api-contracts';
import { completeSso, parsePendingSignIn, startSso } from '@openchat/core';
import { AppError } from '@openchat/shared';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { authDeps, type App, type AppEnv } from '../context';
import { limitOpenRequests } from '../request-limits';
import { ssoClient } from '../sso-settings';
import { dataKeysFor } from '../whatsapp';
import { clientIp, tokenResponse } from './auth';

/** `__Host-`, as for Google's: no other host, such as a sibling subdomain, can plant a state of its own. */
const PENDING_COOKIE = '__Host-oc_sso';
/** What the sign-in page has words for. Anything else is logged, and shown as sso_failed. */
const SHOWN = new Set(['sso_no_account', 'sso_unverified', 'sso_other_link', 'rate_limited']);

const redirectUri = (c: Context<AppEnv>) => `${new URL(c.req.url).origin}/api/v1/auth/sso/callback`;

function failed(c: Context<AppEnv>, error: unknown) {
  if (error instanceof AppError && SHOWN.has(error.code)) return c.redirect(`/?signin=${error.code}`, 302);
  const { name, message } = error as Error;
  // Our own reasons only: another error's message could hold what the provider sent.
  c.get('log').warn('sso_failed', { errorName: name, ...(message.startsWith('sso_') ? { reason: message } : {}) });
  return c.redirect('/?signin=sso_failed', 302);
}

export function registerSsoRoutes(app: App) {
  app.openapi(ssoStartRoute, async (c) => {
    const client = ssoClient(c.env);
    if (!client) throw new AppError(404, 'sso_unavailable', 'This server does not offer single sign-on');
    await limitOpenRequests(c);
    try {
      const { url, pending } = await startSso(client, redirectUri(c));
      // Lax, not Strict: it must come back with the provider's top-level redirect to the callback.
      setCookie(c, PENDING_COOKIE, JSON.stringify(pending), { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 10 * 60 });
      return c.redirect(url, 302) as never;
    } catch (error) {
      return failed(c, error) as never;
    }
  });

  app.openapi(ssoCallbackRoute, async (c) => {
    const client = ssoClient(c.env);
    const pending = parsePendingSignIn(getCookie(c, PENDING_COOKIE));
    deleteCookie(c, PENDING_COOKIE, { path: '/', secure: true });
    const query = c.req.valid('query');
    // The state must match this browser's own cookie, so nobody can sign someone else in to their account.
    const ours = pending !== null && query.state === pending.state;
    // They cancelled, or their company has not let them use OpenChat. The provider does not say which.
    if (ours && query.error === 'access_denied') return c.redirect('/?signin=sso_denied', 302) as never;
    try {
      if (!client || !ours || !query.code) throw new Error(!client ? 'sso_unavailable' : ours ? 'sso_provider_error' : 'sso_state_mismatch');
      const keys = await dataKeysFor(c.env);
      if (!keys) throw new Error('sso_data_key_missing');
      tokenResponse(c, await completeSso(await authDeps(c.env), { client, keys }, { code: query.code, redirectUri: redirectUri(c), pending, ip: clientIp(c), clientLabel: 'Dashboard' }));
      return c.redirect('/', 302) as never;
    } catch (error) {
      return failed(c, error) as never;
    }
  });
}
