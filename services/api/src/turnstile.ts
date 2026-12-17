/** Asks Cloudflare about a Turnstile token. A token and the secret are never logged. */
import type { TurnstileVerifier } from '@openchat/core';
import type { Env } from './env';

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5000;
/**
 * Cloudflare's published test secrets, which pass or fail every token and name a placeholder host. They check nothing,
 * so the host is not checked for them either; the browser tests use one.
 */
const TEST_SECRET = /^[123]x0{31}AA$/;

/** Both keys or none: one without the other could never work. */
export function turnstileFor(env: Env): TurnstileVerifier | undefined {
  const { TURNSTILE_SECRET_KEY: secret, TURNSTILE_SITE_KEY: siteKey } = env;
  if (!secret || !siteKey) return undefined;
  return {
    siteKey,
    async verify(token, ip, hostname) {
      const response = await fetch(SITEVERIFY, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret, response: token, ...(ip === 'unknown' ? {} : { remoteip: ip }) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // Siteverify answers 400 for a bad token, with a body. Anything else without one is an outage.
      const body = (await response.json()) as { success?: boolean; hostname?: string; 'error-codes'?: string[] };
      if (typeof body.success !== 'boolean' || body['error-codes']?.includes('internal-error') || body['error-codes']?.includes('invalid-input-secret')) throw new Error('Turnstile could not answer');
      // Siteverify passes a token from any site that carries our site key, so the page it was solved on is checked here.
      return body.success && (TEST_SECRET.test(secret) || body.hostname === hostname);
    },
  };
}
