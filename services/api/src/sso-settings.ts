/** Single sign-on's settings (ADR-0050). Set on the Worker and nowhere else, so that nobody signed in can point sign-in at a provider of their own. */
import { issuerProblem, type SsoClient } from '@openchat/core';
import type { SignInPolicy } from '@openchat/database';
import { createLogger } from '@openchat/shared';
import type { Env } from './env';

const MAX_NAME_CHARS = 60;

/** What is wrong with them, for the log. Null when they are right, or when there are none. */
function problemWith(env: Env): string | null {
  const given = [env.SSO_ISSUER, env.SSO_CLIENT_ID, env.SSO_CLIENT_SECRET].filter(Boolean).length;
  if (given === 0) return ssoOnly(env) ? 'SSO_ONLY needs SSO_ISSUER, SSO_CLIENT_ID and SSO_CLIENT_SECRET' : null;
  if (given < 3) return 'SSO_ISSUER, SSO_CLIENT_ID and SSO_CLIENT_SECRET go together';
  if (!env.DATA_ENCRYPTION_KEY) return 'Single sign-on needs DATA_ENCRYPTION_KEY';
  return issuerProblem(env.SSO_ISSUER!, env.ENVIRONMENT === 'development');
}

/** Any value but `off` counts, so that a slip such as `true` does not quietly leave passwords working. */
const ssoOnly = (env: Env): boolean => Boolean(env.SSO_ONLY) && env.SSO_ONLY!.trim().toLowerCase() !== 'off';

let told: string | undefined;

/** Null unless every setting is there and right. A broken one is logged, once for each isolate. */
export function ssoClient(env: Env): SsoClient | null {
  const problem = problemWith(env);
  if (problem) {
    if (told !== problem) createLogger().error('sso_misconfigured', { reason: problem });
    told = problem;
    return null;
  }
  return env.SSO_ISSUER ? { issuer: env.SSO_ISSUER, clientId: env.SSO_CLIENT_ID!, clientSecret: env.SSO_CLIENT_SECRET! } : null;
}

const ssoName = (env: Env) => env.SSO_NAME?.trim().slice(0, MAX_NAME_CHARS) || 'SSO';

export const ssoOnlyName = (env: Env): string | undefined => (ssoOnly(env) ? ssoName(env) : undefined);

/** Broken settings with SSO_ONLY name no issuer, which refuses everyone instead of letting passwords back in. */
export function signInPolicy(env: Env): SignInPolicy | undefined {
  const client = ssoClient(env);
  const only = ssoOnly(env);
  return client || only ? { issuer: client?.issuer ?? '', only } : undefined;
}

export function signInMethods(env: Env, others: { emailCode: boolean; google: boolean }) {
  const sso = ssoClient(env) ? { name: ssoName(env) } : null;
  return ssoOnly(env) ? { password: false, emailCode: false, google: false, sso } : { password: true, ...others, sso };
}
