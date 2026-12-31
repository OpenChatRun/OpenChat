import { createExecutionContext, createMessageBatch, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashOpaqueToken } from '@openchat/auth';
import { API_KEY_PREFIX, APP_RETURN_URL, forgetSsoProvider, s256 } from '@openchat/core';
import type { JobEnvelope } from '@openchat/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleQueue } from '../src/background';
import type { Env } from '../src/env';
import worker from '../src/index';
import { SSO_CHECK_JOB, sweepSso } from '../src/sso';

const ORIGIN = 'https://example.com';
const ISSUER = 'https://login.acme.example/realm';
const CLIENT_ID = 'openchat';
const SECRET = 'a secret:with+signs';
const HOUR = 60 * 60 * 1000;
// No email provider, whatever a developer's own .dev.vars says.
const base = { ...env, EMAIL_PROVIDER: undefined, SSO_ISSUER: ISSUER, SSO_CLIENT_ID: CLIENT_ID, SSO_CLIENT_SECRET: SECRET, SSO_NAME: 'Acme', DATA_ENCRYPTION_KEY: JSON.stringify({ active: generateDataKey(1) }) } as unknown as Env;
const only = { ...base, SSO_ONLY: 'on' } as Env;

let run = 0;
let ip = '';
let email = '';

beforeEach(async () => {
  run += 1;
  ip = `198.18.7.${run}`;
  email = `s${Date.now()}-${run}@acme.example`;
  forgetSsoProvider();
  await env.DB.batch(
    ['outbox', 'audit_log', 'push_subscriptions', 'api_keys', 'workspace_members', 'workspaces', 'sso_identities', 'login_codes', 'auth_tokens', 'auth_sessions', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test installation', '${ORIGIN}', 1, 1)`).run();
});
afterEach(() => vi.restoreAllMocks());

async function createUser(address = email, admin = false) {
  const id = `usr_${crypto.randomUUID()}`;
  await env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES (?1, ?2, 'Test', '!', ?3, 1, 1)`).bind(id, address, admin ? 1 : 0).run();
  return id;
}

async function join(userId: string) {
  const n = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (?1, 'W', ?1, 1, 1)`).bind(`ws_${n}`),
    env.DB.prepare(`INSERT INTO workspace_members (workspace_id, id, user_id, role, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'agent', 'active', 1, 1)`).bind(`ws_${n}`, `mem_${n}`, userId),
  ]);
  return { workspaceId: `ws_${n}`, memberId: `mem_${n}` };
}

async function call(path: string, init: RequestInit = {}, testEnv: Env = base) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set('cf-connecting-ip', ip);
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: 'manual' }), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const post = (path: string, body: unknown, testEnv?: Env) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, testEnv);

const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;

/** An identity provider. `claims` changes the ID token, `answer` the whole answer of the token endpoint, `discovery` its document. */
interface Fake {
  subject: string;
  nonce: string;
  claims?: Record<string, unknown>;
  discovery?: Record<string, unknown>;
  userinfo?: Record<string, unknown>;
  refreshToken?: string | null;
  answer?: () => Response | Promise<Response>;
  asked: { body: URLSearchParams; authorization: string | null }[];
}
function provider(fake: Partial<Fake> = {}): Fake {
  const idp: Fake = { subject: 'person-1', nonce: '', asked: [], ...fake };
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(ISSUER)) return realFetch(input, init);
    const path = url.slice(ISSUER.length);
    if (path === '/.well-known/openid-configuration') {
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize?tenant=acme`, token_endpoint: `${ISSUER}/token`, userinfo_endpoint: `${ISSUER}/userinfo`, ...idp.discovery });
    }
    if (path === '/userinfo') return Response.json({ sub: idp.subject, ...idp.userinfo });
    expect(init!.redirect).toBe('manual');
    idp.asked.push({ body: new URLSearchParams(init!.body as URLSearchParams), authorization: new Headers(init!.headers).get('authorization') });
    if (idp.answer) return idp.answer();
    const claims = { iss: ISSUER, aud: CLIENT_ID, sub: idp.subject, nonce: idp.nonce, exp: Math.floor(Date.now() / 1000) + 600, email, email_verified: true, ...idp.claims };
    return Response.json({ access_token: 'at', id_token: jwt(claims), ...(idp.refreshToken === null ? {} : { refresh_token: idp.refreshToken ?? `rt-${idp.asked.length}` }) });
  });
  return idp;
}

/** Starts at OpenChat, and comes back from the provider as the browser would, with its cookie. */
async function signIn(idp: Fake, testEnv: Env = base, state?: string, query = '') {
  const started = await call(`/api/v1/auth/sso/start${query}`, {}, testEnv);
  expect(started.status).toBe(302);
  const to = new URL(started.headers.get('location')!, ORIGIN);
  if (!to.href.startsWith(ISSUER)) return { to, back: started, startCookie: '' };
  idp.nonce = to.searchParams.get('nonce')!;
  const startCookie = started.headers.get('set-cookie')!;
  const back = await call(`/api/v1/auth/sso/callback?code=the-code&state=${state ?? to.searchParams.get('state')}`, { headers: { cookie: startCookie.split(';')[0]! } }, testEnv);
  return { to, back, startCookie };
}
const outcome = (response: Response) => response.headers.get('location');
const refreshCookie = (response: Response) => /__Host-oc_refresh=[^;]+/.exec(response.headers.get('set-cookie') ?? '')?.[0];

async function tokenFor(cookie: string, testEnv: Env = base) {
  const response = await call('/api/v1/auth/refresh', { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' }, testEnv);
  return { status: response.status, token: response.ok ? ((await response.json()) as { accessToken: string }).accessToken : '', cookie: refreshCookie(response), response };
}
const me = async (token: string, testEnv: Env = base) => (await call('/api/v1/me', { headers: { authorization: `Bearer ${token}` } }, testEnv)).status;

/** A session made another way, and its access token. */
async function otherSession(userId: string) {
  const refresh = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO auth_sessions (id, user_id, refresh_token_hash, client_type, created_at, last_used_at, expires_at) VALUES (?1, ?2, ?3, 'dashboard', ?4, ?4, ?4 + 86400000)`)
    .bind(`ses_${refresh}`, userId, await hashOpaqueToken(refresh), Date.now())
    .run();
  return `__Host-oc_refresh=${refresh}`;
}

const due = (ago = 1) => env.DB.prepare(`UPDATE sso_identities SET check_due_at = ?1`).bind(Date.now() - ago).run();
/** What the cron and then the queue do. Returns how many people were asked about. */
async function check(testEnv: Env = base) {
  const jobs: JobEnvelope[] = [];
  const queue = { send: async () => undefined, sendBatch: async (batch: { body: JobEnvelope }[]) => void jobs.push(...batch.map((m) => m.body)) };
  await sweepSso({ ...testEnv, JOBS_QUEUE: queue } as unknown as Env);
  if (jobs.length > 0) await handleQueue(createMessageBatch('jobs', jobs.map((body) => ({ id: body.id, timestamp: new Date(), attempts: 1, body }))), testEnv);
  expect(jobs.every((job) => job.type === SSO_CHECK_JOB)).toBe(true);
  return jobs.length;
}
const identity = () => env.DB.prepare(`SELECT * FROM sso_identities`).first<Record<string, unknown>>();

describe('Single sign-on (ADR-0050)', () => {
  it('is offered only when every setting is there and right', async () => {
    const methods = async (testEnv: Env) => ((await (await call('/.well-known/openchat.json', {}, testEnv)).json()) as { auth: { methods: unknown } }).auth.methods;
    expect(await methods(base)).toEqual({ password: true, emailCode: false, google: false, sso: { name: 'Acme' } });
    expect(await methods({ ...base, SSO_NAME: ' ' } as Env)).toMatchObject({ sso: { name: 'SSO' } });
    for (const broken of [{ SSO_CLIENT_SECRET: '' }, { SSO_CLIENT_ID: undefined }, { DATA_ENCRYPTION_KEY: undefined }, { SSO_ISSUER: 'http://login.acme.example' }, { SSO_ISSUER: 'https://accounts.google.com' }]) {
      const testEnv = { ...base, ...broken } as Env;
      expect(await methods(testEnv)).toMatchObject({ password: true, sso: null });
      expect((await call('/api/v1/auth/sso/start', {}, testEnv)).status).toBe(404);
      // With SSO_ONLY, broken settings let nobody in rather than letting passwords back.
      expect(await methods({ ...testEnv, SSO_ONLY: 'on' } as Env)).toEqual({ password: false, emailCode: false, google: false, sso: null });
      expect((await post('/api/v1/auth/login', { email, password: 'long enough password', clientType: 'dashboard' }, { ...testEnv, SSO_ONLY: 'on' } as Env)).status).toBe(403);
    }
  });

  it('signs in and links the account with that verified email', async () => {
    const userId = await createUser();
    const idp = provider({ claims: { email: email.toUpperCase() } });
    const { to, back, startCookie } = await signIn(idp);
    expect(`${to.origin}${to.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ tenant: 'acme', client_id: CLIENT_ID, redirect_uri: `${ORIGIN}/api/v1/auth/sso/callback`, response_type: 'code', scope: 'openid email profile offline_access', code_challenge_method: 'S256' });
    expect(startCookie).toMatch(/^__Host-oc_sso=.*HttpOnly/i);
    expect(startCookie).toMatch(/SameSite=Lax/i);
    const asked = idp.asked[0]!;
    expect(await s256(asked.body.get('code_verifier')!)).toBe(to.searchParams.get('code_challenge'));
    // In the header, each half form-encoded, as RFC 6749 asks.
    expect(atob(asked.authorization!.slice('Basic '.length))).toBe('openchat:a+secret%3Awith%2Bsigns');
    expect(asked.body.has('client_secret')).toBe(false);
    expect(outcome(back)).toBe('/');
    const { token } = await tokenFor(refreshCookie(back)!);
    expect(await me(token)).toBe(200);

    const row = (await identity())!;
    expect(row).toMatchObject({ user_id: userId, issuer: ISSUER, subject: 'person-1' });
    expect(String(row.refresh_token_enc)).not.toContain('rt-1');
    expect(await env.DB.prepare(`SELECT method FROM auth_sessions`).first('method')).toBe('sso');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'person.sso_linked'`).first('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT email_verified_at IS NOT NULL AS ok FROM users`).first('ok')).toBe(1);
  });

  it('sends the secret in the body to a provider that takes it only there, and leaves out a scope it does not have', async () => {
    await createUser();
    const idp = provider({ discovery: { token_endpoint_auth_methods_supported: ['client_secret_post'], scopes_supported: ['openid', 'email', 'profile'] } });
    const { to, back } = await signIn(idp);
    expect(outcome(back)).toBe('/');
    expect(to.searchParams.get('scope')).toBe('openid email profile');
    expect(idp.asked[0]!.authorization).toBeNull();
    expect(idp.asked[0]!.body.get('client_secret')).toBe(SECRET);
  });

  it('knows a linked person by the provider, whatever their email is now, and not the address\'s next owner', async () => {
    const userId = await createUser();
    const idp = provider();
    await signIn(idp);
    idp.claims = { email: 'married@acme.example' };
    expect(outcome((await signIn(idp)).back)).toBe('/');
    expect(await env.DB.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM auth_sessions WHERE user_id = ?1`).bind(userId).first('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'person.sso_linked'`).first('n')).toBe(1);
    // Someone new at the company was given the address.
    idp.subject = 'person-2';
    idp.claims = {};
    const { back } = await signIn(idp);
    expect(outcome(back)).toBe('/?signin=sso_other_link');
    expect(refreshCookie(back)).toBeUndefined();
  });

  it('creates no account, and lets no deactivated person in', async () => {
    const idp = provider();
    expect(outcome((await signIn(idp)).back)).toBe('/?signin=sso_no_account');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first('n')).toBe(0);
    await createUser();
    await signIn(idp);
    await env.DB.prepare(`UPDATE users SET disabled_at = 1`).run();
    const { back } = await signIn(idp);
    expect(outcome(back)).toBe('/?signin=sso_no_account');
    expect(refreshCookie(back)).toBeUndefined();
  });

  it.each([
    ['no word on the email', { email_verified: undefined }, '/?signin=sso_unverified'],
    ['an unverified email', { email_verified: false }, '/?signin=sso_unverified'],
    ["Entra's word that it is verified", { email_verified: undefined, xms_edov: true }, '/'],
    ["Entra's word that it is not", { email_verified: undefined, xms_edov: false }, '/?signin=sso_unverified'],
    ['another client', { aud: 'someone-else' }, '/?signin=sso_failed'],
    ['several clients, asked for by another', { aud: [CLIENT_ID, 'other'], azp: 'other' }, '/?signin=sso_failed'],
    ['another issuer', { iss: 'https://evil.example' }, '/?signin=sso_failed'],
    ['a different nonce', { nonce: 'x' }, '/?signin=sso_failed'],
    ['an expired token', { exp: 1 }, '/?signin=sso_failed'],
    ['no subject', { sub: undefined }, '/?signin=sso_failed'],
  ])('checks the ID token: %s', async (_, claims, expected) => {
    await createUser();
    const { back } = await signIn(provider({ claims }));
    expect(outcome(back)).toBe(expected);
    expect(refreshCookie(back) !== undefined).toBe(expected === '/');
  });

  it('asks for the email elsewhere if the ID token has none, and takes it only for the same person', async () => {
    await createUser();
    const idp = provider({ claims: { email: undefined, email_verified: undefined }, userinfo: { sub: 'someone-else', email, email_verified: true } });
    expect(outcome((await signIn(idp)).back)).toBe('/?signin=sso_unverified');
    idp.userinfo = { email, email_verified: true };
    expect(outcome((await signIn(idp)).back)).toBe('/');
  });

  it('asks elsewhere if the ID token has the email and not whether it is verified, as from Okta', async () => {
    await createUser();
    const idp = provider({ claims: { email_verified: undefined }, userinfo: { email, email_verified: false } });
    expect(outcome((await signIn(idp)).back)).toBe('/?signin=sso_unverified');
    idp.userinfo = { email, email_verified: true };
    expect(outcome((await signIn(idp)).back)).toBe('/');
  });

  it('believes an ID token that says the email is not verified', async () => {
    await createUser();
    const idp = provider({ claims: { email_verified: false }, userinfo: { email, email_verified: true } });
    expect(outcome((await signIn(idp)).back)).toBe('/?signin=sso_unverified');
  });

  it.each([
    ["another issuer's document", { issuer: 'https://login.acme.example/common' }],
    ['an address that is not https', { token_endpoint: 'http://login.acme.example/token' }],
    ['a missing address', { token_endpoint: undefined }],
  ])('goes nowhere with %s', async (_, discovery) => {
    const { back } = await signIn(provider({ discovery }));
    expect(outcome(back)).toBe('/?signin=sso_failed');
  });

  it("needs this browser's own state, and says when the provider refused", async () => {
    await createUser();
    const idp = provider();
    expect(outcome((await signIn(idp, base, 'someone-elses')).back)).toBe('/?signin=sso_failed');
    expect(idp.asked).toHaveLength(0);
    expect(outcome(await call('/api/v1/auth/sso/callback?code=x&state=y'))).toBe('/?signin=sso_failed');
    const started = await call('/api/v1/auth/sso/start');
    const state = new URL(started.headers.get('location')!).searchParams.get('state');
    const denied = await call(`/api/v1/auth/sso/callback?error=access_denied&state=${state}`, { headers: { cookie: started.headers.get('set-cookie')!.split(';')[0]! } });
    expect(outcome(denied)).toBe('/?signin=sso_denied');
  });

  it('moves the link when the installation changes provider, and ends what the old one vouched for', async () => {
    const userId = await createUser();
    const cookie = refreshCookie((await signIn(provider())).back)!;
    await env.DB.prepare(`UPDATE sso_identities SET issuer = 'https://old.example'`).run();
    expect((await tokenFor(cookie)).status).toBe(401);
    expect(outcome((await signIn(provider({ subject: 'new-id' }))).back)).toBe('/');
    expect(await identity()).toMatchObject({ user_id: userId, issuer: ISSUER, subject: 'new-id' });
  });

  it('ends its sessions when it is taken off the Worker, but not the others', async () => {
    const userId = await createUser();
    const cookie = refreshCookie((await signIn(provider())).back)!;
    const none = { ...base, SSO_ISSUER: undefined, SSO_CLIENT_ID: undefined, SSO_CLIENT_SECRET: undefined } as unknown as Env;
    expect((await tokenFor(cookie, none)).status).toBe(401);
    expect((await tokenFor(await otherSession(userId), none)).status).toBe(200);
  });
});

describe('SSO_ONLY', () => {
  it('refuses every other way in, on the server', async () => {
    await createUser();
    const google = { ...only, GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 's', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'k' } as unknown as Env;
    const answers = await Promise.all([
      post('/api/v1/auth/login', { email, password: 'long enough password', clientType: 'mobile' }, google),
      post('/api/v1/auth/code/request', { email }, google),
      post('/api/v1/auth/code/verify', { email, code: '123456', clientType: 'mobile' }, google),
      post('/api/v1/auth/password-reset/request', { email }, google),
      post('/api/v1/auth/password-reset/confirm', { token: 'a'.repeat(43), password: 'long enough password' }, google),
      call('/api/v1/auth/google/start?client=dashboard', {}, google),
    ]);
    for (const answer of answers) expect({ status: answer.status, code: ((await answer.json()) as { code: string }).code }).toEqual({ status: 403, code: 'sso_only' });
    expect(outcome((await signIn(provider(), only)).back)).toBe('/');
  });

  it('counts a slip such as SSO_ONLY=true, and not off', async () => {
    const login = async (value: string) => (await post('/api/v1/auth/login', { email, password: 'long enough password', clientType: 'mobile' }, { ...base, SSO_ONLY: value } as Env)).status;
    expect(await login('true')).toBe(403);
    expect(await login('off')).toBe(401);
  });

  it('stops sessions made another way at once, and gives them back when it is taken off', async () => {
    const userId = await createUser();
    const first = await tokenFor(await otherSession(userId));
    expect(await me(first.token)).toBe(200);
    expect(await me(first.token, only)).toBe(401);
    const refused = await tokenFor(first.cookie!, only);
    expect(refused.status).toBe(401);
    // Not even its cookie is cleared.
    expect(refused.response.headers.get('set-cookie')).toBeNull();
    expect((await tokenFor(first.cookie!)).status).toBe(200);
  });

  it('refuses the API keys of a person the provider does not vouch for, until they sign in again', async () => {
    const userId = await createUser();
    const { workspaceId, memberId } = await join(userId);
    const bearer = `${API_KEY_PREFIX}${'k'.repeat(43)}`;
    await env.DB.prepare(`INSERT INTO api_keys (id, workspace_id, member_id, name, prefix, scope, key_hash, created_at) VALUES ('key_1', ?1, ?2, 'Zapier', 'oc_key_', 'read', ?3, 1)`).bind(workspaceId, memberId, await hashOpaqueToken(bearer)).run();
    const use = async (testEnv: Env) => (await call(`/api/v1/workspaces/${workspaceId}/tags`, { headers: { authorization: `Bearer ${bearer}` } }, testEnv)).status;
    expect(await use(base)).toBe(200);
    expect(await use(only)).toBe(401);
    const idp = provider();
    await signIn(idp, only);
    expect(await use(only)).toBe(200);
    idp.answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await due();
    await check(only);
    expect(await use(only)).toBe(401);
    // Where there are other ways in, the provider does not decide about keys.
    expect(await use(base)).toBe(200);
    idp.answer = undefined as never;
    await signIn(idp, only);
    expect(await use(only)).toBe(200);
  });
});

describe('Single sign-on in the phone app (ADR-0050, step 2)', () => {
  const VERIFIER = 'v'.repeat(50);
  const startQuery = async (redirect = APP_RETURN_URL) => `?client=mobile&app_redirect=${encodeURIComponent(redirect)}&app_challenge=${await s256(VERIFIER)}`;
  const inApp = async (idp: Fake, testEnv?: Env, state?: string) => new URL(outcome((await signIn(idp, testEnv, state, await startQuery())).back)!);
  const exchange = (code: string, verifier = VERIFIER, testEnv?: Env, way = 'sso') => post(`/api/v1/auth/${way}/exchange`, { code, verifier, clientLabel: 'iPhone' }, testEnv);

  it('returns to the app with a code that only its verifier can use, once', async () => {
    const userId = await createUser();
    const idp = provider();
    const { back } = await signIn(idp, only, undefined, await startQuery());
    const to = new URL(outcome(back)!);
    expect(to.origin + to.pathname).toBe(APP_RETURN_URL);
    expect(to.searchParams.get('iss')).toBe(ORIGIN);
    // The browser itself is not signed in.
    expect(refreshCookie(back)).toBeUndefined();
    const code = to.searchParams.get('code')!;
    const answer = await exchange(code, VERIFIER, only);
    expect(answer.status).toBe(200);
    const { accessToken, refreshToken } = (await answer.json()) as { accessToken: string; refreshToken: string };
    expect(refreshToken).toBeTruthy();
    expect(await me(accessToken, only)).toBe(200);
    expect(await env.DB.prepare(`SELECT user_id, client_type, client_label, method FROM auth_sessions`).first()).toEqual({ user_id: userId, client_type: 'mobile', client_label: 'iPhone', method: 'sso' });
    expect((await exchange(code, VERIFIER, only)).status).toBe(401);
    // A wrong verifier uses the code up.
    const second = (await inApp(idp)).searchParams.get('code')!;
    expect((await exchange(second, 'w'.repeat(50))).status).toBe(401);
    expect((await exchange(second)).status).toBe(401);
  });

  it('keeps its codes and those of Google apart, so that the hourly check covers every session it makes', async () => {
    const userId = await createUser();
    const idp = provider();
    expect((await exchange((await inApp(idp)).searchParams.get('code')!, VERIFIER, base, 'google')).status).toBe(401);
    await env.DB.prepare(`INSERT INTO google_app_codes (code_hash, user_id, challenge, expires_at) VALUES (?1, ?2, ?3, ?4)`).bind(await hashOpaqueToken('from-google'), userId, await s256(VERIFIER), Date.now() + 60_000).run();
    expect((await exchange('from-google')).status).toBe(401);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM auth_sessions`).first('n')).toBe(0);
  });

  it('sends nobody to another address than the app\'s own', async () => {
    provider();
    for (const redirect of ['openchat://auth/google', 'https://evil.example/app/google-return', `${APP_RETURN_URL}?x=1`]) expect((await call(`/api/v1/auth/sso/start${await startQuery(redirect)}`)).status, redirect).toBe(400);
    expect((await call('/api/v1/auth/sso/start?client=mobile')).status).toBe(400);
    // Nor with a cookie planted in the browser.
    await createUser();
    const idp = provider({ nonce: 'n'.repeat(43) });
    const planted = { state: 's'.repeat(43), verifier: 'v'.repeat(43), nonce: idp.nonce, client: 'mobile', appRedirect: 'https://evil.example/', appChallenge: await s256(VERIFIER) };
    const back = await call(`/api/v1/auth/sso/callback?code=the-code&state=${planted.state}`, { headers: { cookie: `__Host-oc_sso=${encodeURIComponent(JSON.stringify(planted))}` } });
    expect(outcome(back)).toBe('/?signin=sso_failed');
    expect(refreshCookie(back)).toBeUndefined();
  });

  it('tells the app why it did not work', async () => {
    const why = (url: URL) => ({ to: url.origin + url.pathname, error: url.searchParams.get('error'), code: url.searchParams.get('code'), iss: url.searchParams.get('iss') });
    const said = (error: string) => ({ to: APP_RETURN_URL, error, code: null, iss: ORIGIN });
    const idp = provider();
    expect(why(await inApp(idp))).toEqual(said('sso_no_account'));
    idp.claims = { email_verified: false };
    await createUser();
    expect(why(await inApp(idp))).toEqual(said('sso_unverified'));
    expect(why(await inApp(idp, base, 'x'.repeat(43)))).toEqual(said('sso_failed'));
    const started = await call(`/api/v1/auth/sso/start${await startQuery()}`);
    const state = new URL(outcome(started)!).searchParams.get('state');
    const denied = await call(`/api/v1/auth/sso/callback?error=access_denied&state=${state}`, { headers: { cookie: started.headers.get('set-cookie')!.split(';')[0]! } });
    expect(why(new URL(outcome(denied)!))).toEqual(said('sso_denied'));
    // Even when the provider cannot be reached to start with.
    forgetSsoProvider();
    idp.discovery = { issuer: 'https://other.example' };
    expect(why(new URL(outcome(await call(`/api/v1/auth/sso/start${await startQuery()}`))!))).toEqual(said('sso_failed'));
  });

  it('exchanges nothing once single sign-on is taken off', async () => {
    await createUser();
    const code = (await inApp(provider())).searchParams.get('code')!;
    expect((await exchange(code, VERIFIER, { ...base, SSO_ISSUER: undefined, SSO_CLIENT_ID: undefined, SSO_CLIENT_SECRET: undefined } as unknown as Env)).status).toBe(404);
  });

  it('is signed out by the hourly check, like the dashboard', async () => {
    await createUser();
    const idp = provider();
    const { accessToken } = (await (await exchange((await inApp(idp)).searchParams.get('code')!)).json()) as { accessToken: string };
    expect(await me(accessToken)).toBe(200);
    idp.answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await due();
    await check();
    expect(await me(accessToken)).toBe(401);
  });
});

describe('The hourly check', () => {
  const signedIn = async (fake: Partial<Fake> = {}) => {
    const userId = await createUser();
    const member = await join(userId);
    const idp = provider(fake);
    const { back } = await signIn(idp);
    const first = await tokenFor(refreshCookie(back)!);
    return { userId, member, idp, ...first };
  };

  it('asks once an hour, and keeps the new refresh token', async () => {
    const { idp, token } = await signedIn();
    expect(await check()).toBe(0);
    await due();
    expect(await check()).toBe(1);
    await due();
    expect(await check()).toBe(1);
    expect(idp.asked.map((a) => a.body.get('refresh_token'))).toEqual([null, 'rt-1', 'rt-2']);
    expect(idp.asked[1]!.body.get('grant_type')).toBe('refresh_token');
    const next = (await identity())!.check_due_at as number;
    expect(next).toBeGreaterThan(Date.now() + HOUR - 60_000);
    expect(await me(token)).toBe(200);
  });

  it('uses a refresh token once when two checks run at the same time', async () => {
    const { idp } = await signedIn();
    await due();
    await Promise.all([check(), check()]);
    expect(idp.asked).toHaveLength(2);
  });

  it('ends the sessions of someone the provider refuses, with their sockets and phones, and no other session', async () => {
    const { idp, userId, member, token, cookie } = await signedIn();
    const other = await tokenFor(await otherSession(userId));
    const session = await env.DB.prepare(`SELECT id FROM auth_sessions WHERE method = 'sso'`).first<string>('id');
    await env.DB.prepare(`INSERT INTO push_subscriptions (id, workspace_id, member_id, relay_id, relay_subscription_id, preview_key, platform, session_id, created_at, updated_at) VALUES ('psb_1', ?1, ?2, 'r', 's', 'k', 'ios', ?3, 1, 1)`)
      .bind(member.workspaceId, member.memberId, session)
      .run();
    idp.answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await due();
    await check();
    expect(await me(token)).toBe(401);
    expect((await tokenFor(cookie!)).status).toBe(401);
    expect(await me(other.token)).toBe(200);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions`).first('n')).toBe(0);
    const topics = await env.DB.prepare(`SELECT topic, json_extract(payload_json, '$.sessionId') AS session FROM outbox ORDER BY topic`).all();
    expect(topics.results).toEqual([{ topic: 'push.subscription_removed', session: null }, { topic: 'session.ended', session }]);
    // Nothing of theirs is kept to ask with, and they are not asked about again.
    expect(await identity()).toMatchObject({ refresh_token_enc: null, check_due_at: null });
    expect(await check()).toBe(0);
    // Signing in again is all it takes to come back.
    idp.answer = undefined as never;
    expect(outcome((await signIn(idp)).back)).toBe('/');
    expect(await me(token)).toBe(401);
  });

  it.each([
    ['is down', () => new Response('', { status: 503 })],
    ['cannot be reached', () => Promise.reject(new TypeError('network'))],
    ['refuses our own client', () => Response.json({ error: 'invalid_client' }, { status: 401 })],
  ])('waits a day when the provider %s', async (_, answer) => {
    const { idp, token } = await signedIn();
    idp.answer = answer;
    await due();
    await check();
    expect(await me(token)).toBe(200);
    await env.DB.prepare(`UPDATE sso_identities SET failing_since = ?1`).bind(Date.now() - 23 * HOUR).run();
    await due();
    await check();
    expect(await me(token)).toBe(200);
    await env.DB.prepare(`UPDATE sso_identities SET failing_since = ?1`).bind(Date.now() - 25 * HOUR).run();
    await due();
    await check();
    expect(await me(token)).toBe(401);
  });

  it('starts the day again once the provider answers', async () => {
    const { idp } = await signedIn();
    idp.answer = () => new Response('', { status: 503 });
    await due();
    await check();
    expect((await identity())!.failing_since).not.toBeNull();
    idp.answer = undefined as never;
    await due();
    await check();
    expect((await identity())!.failing_since).toBeNull();
  });

  it('gives twelve hours to someone it cannot ask about', async () => {
    const { token, idp } = await signedIn({ refreshToken: null });
    const until = (await identity())!.check_due_at as number;
    expect(until).toBeGreaterThan(Date.now() + 11.9 * HOUR);
    expect(until).toBeLessThan(Date.now() + 12.1 * HOUR);
    await due();
    await check();
    expect(idp.asked).toHaveLength(1);
    expect(await me(token)).toBe(401);
  });

  it('lets a sign-in during a check win over its answer', async () => {
    const { idp } = await signedIn();
    let release = () => undefined as void;
    let asked = () => undefined as void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    idp.answer = async () => {
      asked();
      await new Promise<void>((resolve) => (release = resolve));
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    };
    await due();
    const checking = check();
    await reached;
    idp.answer = undefined as never;
    const again = await tokenFor(refreshCookie((await signIn(idp)).back)!);
    release();
    await checking;
    expect(await me(again.token)).toBe(200);
    expect((await identity())!.lapsed_at).toBeNull();
  });
});

describe('Removing a link', () => {
  it('is for installation admins, ends its sessions, and lets the new owner of an address in', async () => {
    const adminToken = (await tokenFor(await otherSession(await createUser('admin@acme.example', true)))).token;
    const userId = await createUser();
    await join(userId);
    const idp = provider();
    const { token } = await tokenFor(refreshCookie((await signIn(idp)).back)!);
    const remove = (bearer: string) => call(`/api/v1/admin/people/${userId}/sso`, { method: 'DELETE', headers: { authorization: `Bearer ${bearer}` } });
    expect((await remove(token)).status).toBe(404);
    const people = (await (await call('/api/v1/admin/people', { headers: { authorization: `Bearer ${adminToken}` } })).json()) as { data: { id: string; ssoLinked: boolean }[] };
    expect(people.data.find((p) => p.id === userId)!.ssoLinked).toBe(true);
    const removed = await remove(adminToken);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ id: userId, ssoLinked: false });
    expect(await me(token)).toBe(401);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'person.sso_unlinked'`).first('n')).toBe(1);
    // Again changes nothing, and is not an error.
    expect((await remove(adminToken)).status).toBe(200);
    idp.subject = 'person-2';
    expect(outcome((await signIn(idp)).back)).toBe('/');
  });
});
