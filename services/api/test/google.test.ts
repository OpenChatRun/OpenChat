import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { APP_RETURN_URL, googleOwnsAddress, s256 } from '@openchat/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://example.com';
const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const withGoogle = { ...env, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: 'test-secret' } as unknown as Env;
const VERIFIER = 'v'.repeat(50);

let run = 0;
let ip = '';
let email = '';

beforeEach(async () => {
  run += 1;
  ip = `198.18.0.${run}`;
  email = `g${Date.now()}-${run}@example.com`;
  await env.DB.batch(['workspace_members', 'workspaces', 'google_app_codes', 'login_codes', 'auth_tokens', 'auth_sessions', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test installation', '${ORIGIN}', 1, 1)`).run();
});
afterEach(() => vi.restoreAllMocks());

async function createUser(address = email) {
  const id = `usr_${crypto.randomUUID()}`;
  await env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?1, ?2, 'Test', '!', 1, 1)`).bind(id, address).run();
  return id;
}

async function call(path: string, init: RequestInit = {}, testEnv: Env = withGoogle) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set('cf-connecting-ip', ip);
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: 'manual' }), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Google's token endpoint, answering with an ID token for these claims. */
function fakeGoogle(claims: (nonce: string) => Record<string, unknown>, seen: { body?: URLSearchParams } = {}) {
  const realFetch = globalThis.fetch;
  let nonce = '';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== 'https://oauth2.googleapis.com/token') return realFetch(input, init);
    seen.body = new URLSearchParams(init!.body as URLSearchParams);
    return Response.json({ id_token: `${b64({ alg: 'RS256' })}.${b64(claims(nonce))}.sig` });
  });
  return { setNonce: (value: string) => void (nonce = value), seen };
}

/** Starts a sign-in, then comes back from Google as the browser would, with its cookie. */
async function signInWithGoogle(start: string, claims: (nonce: string) => Record<string, unknown>, state?: string) {
  const google = fakeGoogle(claims);
  const started = await call(start);
  expect(started.status).toBe(302);
  const to = new URL(started.headers.get('location')!);
  google.setNonce(to.searchParams.get('nonce')!);
  const cookie = started.headers.get('set-cookie')!.split(';')[0]!;
  const back = await call(`/api/v1/auth/google/callback?code=google-code&state=${state ?? to.searchParams.get('state')}`, { headers: { cookie } });
  return { to, back, seen: google.seen, startCookie: started.headers.get('set-cookie')! };
}

/** A Google Workspace account of the address's own domain, which Google names in `hd`. */
const good = (nonce: string, address = email) => ({ iss: 'https://accounts.google.com', aud: CLIENT_ID, nonce, exp: Math.floor(Date.now() / 1000) + 600, email: address, email_verified: true, hd: 'example.com' });

describe('Continue with Google (ADR-0025)', () => {
  it('is offered only with both halves of a Google client', async () => {
    const methods = async (testEnv: Env) => ((await (await call('/.well-known/openchat.json', {}, testEnv)).json()) as { auth: { methods: { google: boolean } } }).auth.methods.google;
    expect(await methods(withGoogle)).toBe(true);
    expect(await methods({ ...env, GOOGLE_CLIENT_ID: CLIENT_ID } as unknown as Env)).toBe(false);
    expect((await call('/api/v1/auth/google/start?client=dashboard', {}, env as unknown as Env)).status).toBe(404);
  });

  it('signs the dashboard in to the account with that verified email', async () => {
    await createUser();
    const { to, back, seen, startCookie } = await signInWithGoogle('/api/v1/auth/google/start?client=dashboard', (nonce) => good(nonce, email.toUpperCase()));
    expect(to.origin + to.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(to.searchParams.get('code_challenge_method')).toBe('S256');
    expect(to.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/v1/auth/google/callback`);
    expect(startCookie).toMatch(/HttpOnly/i);
    expect(startCookie).toMatch(/SameSite=Lax/i);
    // The verifier goes to Google, and matches the challenge it was shown.
    expect(await s256(seen.body!.get('code_verifier')!)).toBe(to.searchParams.get('code_challenge'));
    expect(back.status).toBe(302);
    expect(back.headers.get('location')).toBe('/');
    expect(back.headers.get('set-cookie')).toContain('__Host-oc_refresh=');
  });

  it('creates no account, and says so', async () => {
    const { back } = await signInWithGoogle('/api/v1/auth/google/start?client=dashboard', (nonce) => good(nonce));
    expect(back.headers.get('location')).toBe('/?signin=google_no_account');
    expect(back.headers.get('set-cookie') ?? '').not.toContain('__Host-oc_refresh=');
    expect(await env.DB.prepare(`SELECT count(*) AS n FROM users`).first('n')).toBe(0);
  });

  it.each([
    ['an unverified email', (nonce: string) => ({ ...good(nonce), email_verified: false })],
    ['another client', (nonce: string) => ({ ...good(nonce), aud: 'someone-else' })],
    ['another issuer', (nonce: string) => ({ ...good(nonce), iss: 'https://evil.example' })],
    ['a different nonce', (nonce: string) => ({ ...good(nonce), nonce: `${nonce}x` })],
    ['an expired token', (nonce: string) => ({ ...good(nonce), exp: 1 })],
  ])('refuses %s', async (_, claims) => {
    await createUser();
    const { back } = await signInWithGoogle('/api/v1/auth/google/start?client=dashboard', claims);
    expect(back.headers.get('location')).toBe('/?signin=google_failed');
    expect(back.headers.get('set-cookie') ?? '').not.toContain('__Host-oc_refresh=');
  });

  it('trusts the address only for Gmail, or Google Workspace of its own domain', async () => {
    await createUser();
    const withoutHd = (nonce: string) => ({ ...good(nonce), hd: undefined });
    for (const claims of [withoutHd, (nonce: string) => ({ ...good(nonce), hd: 'other.example' })]) {
      const { back } = await signInWithGoogle('/api/v1/auth/google/start?client=dashboard', claims);
      expect(back.headers.get('location')).toBe('/?signin=google_unproven_address');
      expect(back.headers.get('set-cookie') ?? '').not.toContain('__Host-oc_refresh=');
    }
    expect(googleOwnsAddress('someone@gmail.com', undefined)).toBe(true);
    expect(googleOwnsAddress('someone@GoogleMail.com', undefined)).toBe(true);
    expect(googleOwnsAddress('someone@acme.example', 'ACME.example')).toBe(true);
    expect(googleOwnsAddress('someone@acme.example', undefined)).toBe(false);
    expect(googleOwnsAddress('someone@sub.acme.example', 'acme.example')).toBe(false);
  });

  it('refuses a return whose state is not this browser’s', async () => {
    await createUser();
    const { back, seen } = await signInWithGoogle('/api/v1/auth/google/start?client=dashboard', (nonce) => good(nonce), 'someone-elses-state');
    expect(back.headers.get('location')).toBe('/?signin=google_failed');
    expect(seen.body).toBeUndefined();
  });

  it('gives the phone app a one-time code that only its verifier can use', async () => {
    await createUser();
    const challenge = await s256(VERIFIER);
    const { back } = await signInWithGoogle(`/api/v1/auth/google/start?client=mobile&app_redirect=${encodeURIComponent(APP_RETURN_URL)}&app_challenge=${challenge}`, (nonce) => good(nonce));
    const location = new URL(back.headers.get('location')!);
    const code = location.searchParams.get('code')!;
    const exchange = (verifier: string) => call('/api/v1/auth/google/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier }) });
    expect((await exchange('w'.repeat(50))).status).toBe(401);
    // Used up by the wrong try.
    expect((await exchange(VERIFIER)).status).toBe(401);
  });

  it('returns the phone app to its verified address, and to no other web address', async () => {
    await createUser();
    const challenge = await s256(VERIFIER);
    const { back } = await signInWithGoogle(`/api/v1/auth/google/start?client=mobile&app_redirect=${encodeURIComponent(APP_RETURN_URL)}&app_challenge=${challenge}`, (nonce) => good(nonce));
    const location = new URL(back.headers.get('location')!);
    expect(location.origin + location.pathname).toBe('https://www.openchat.run/app/google-return');
    // Says which server the code is for, so that the app can refuse one it did not start at.
    expect(location.searchParams.getAll('iss')).toEqual([ORIGIN]);
    const code = location.searchParams.get('code')!;
    const response = await call('/api/v1/auth/google/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier: VERIFIER }) });
    expect(response.status).toBe(200);
    for (const other of ['https://www.openchat.run/app/google-return?x=1', 'https://openchat.run/app/google-return', 'https://www.openchat.run/app/other', 'https://evil.example/app/google-return', 'http://www.openchat.run/app/google-return']) {
      expect((await call(`/api/v1/auth/google/start?client=mobile&app_redirect=${encodeURIComponent(other)}&app_challenge=${challenge}`)).status, other).toBe(400);
    }
  });

  it('exchanges the phone app’s code for tokens', async () => {
    await createUser();
    const challenge = await s256(VERIFIER);
    const { back } = await signInWithGoogle(`/api/v1/auth/google/start?client=mobile&app_redirect=${encodeURIComponent(APP_RETURN_URL)}&app_challenge=${challenge}`, (nonce) => good(nonce));
    const code = new URL(back.headers.get('location')!).searchParams.get('code')!;
    const response = await call('/api/v1/auth/google/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier: VERIFIER, clientLabel: 'iPhone' }) });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { refreshToken?: string }).refreshToken).toBeTruthy();
  });

  it('refuses a scheme, which any app on the phone can claim (ADR-0038)', async () => {
    const challenge = await s256(VERIFIER);
    for (const redirect of ['openchat://auth/google', 'evilapp://x', 'javascript:alert(1)', 'https://evil.example/']) {
      const response = await call(`/api/v1/auth/google/start?client=mobile&app_redirect=${encodeURIComponent(redirect)}&app_challenge=${challenge}`);
      expect(response.status, redirect).toBe(400);
      expect(response.headers.get('set-cookie'), redirect).toBeNull();
      expect(((await response.json()) as { title: string }).title).toContain('Update the OpenChat app');
    }
  });

  it('keeps its cookie to this host, and never sends a code to a planted return address', async () => {
    await createUser();
    const { startCookie } = await signInWithGoogle('/api/v1/auth/google/start?client=dashboard', (nonce) => good(nonce));
    // `__Host-` cookies cannot be set from a sibling host or over plain HTTP.
    expect(startCookie).toMatch(/^__Host-oc_google=/);
    expect(startCookie).toMatch(/Path=\/(;|$)/);
    expect(startCookie).not.toMatch(/Domain=/i);

    // A cookie someone planted, with their own state and a return address on the web.
    const google = fakeGoogle((nonce) => good(nonce));
    google.setNonce('n'.repeat(43));
    for (const appRedirect of ['https://evil.example/collect', 'openchat://auth/google']) {
      const planted = { state: 's'.repeat(43), verifier: 'v'.repeat(43), nonce: 'n'.repeat(43), client: 'mobile', appRedirect, appChallenge: await s256(VERIFIER) };
      const back = await call(`/api/v1/auth/google/callback?code=google-code&state=${planted.state}`, { headers: { cookie: `__Host-oc_google=${JSON.stringify(planted)}` } });
      expect(back.status).toBe(302);
      expect(back.headers.get('location')).not.toContain(appRedirect);
      expect(back.headers.get('location')).not.toContain('code=');
    }
  });
});
