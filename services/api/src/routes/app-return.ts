/** Back to the phone app after signing in through a browser (ADR-0038), for Google and single sign-on. */
import { appRedirectAllowed, type AppPendingSignIn } from '@openchat/core';
import type { Context } from 'hono';
import type { AppEnv } from '../context';

/** Null if the sign-in did not start in the app. */
export function backToApp(c: Context<AppEnv>, pending: AppPendingSignIn | null, outcome: { error: string } | { code: string }) {
  // Checked again here, not only at the start: a code must never be sent to an address that is not the app's.
  if (pending?.client !== 'mobile' || !pending.appRedirect || !appRedirectAllowed(pending.appRedirect)) return null;
  const url = new URL(pending.appRedirect);
  if ('code' in outcome) url.searchParams.set('code', outcome.code);
  else url.searchParams.set('error', outcome.error);
  // Which server this is, as RFC 9207 does: an app that started at another refuses the code, so that a hostile
  // server cannot send someone here to sign in and be handed a code for this one.
  url.searchParams.set('iss', new URL(c.req.url).origin);
  return c.redirect(url.toString(), 302);
}
