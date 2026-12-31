/** Limits checked before the database, and the cap on bodies (request-limits.ts). */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { limitKey } from '@openchat/core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { forgetRequestCounts, MAX_BODY_BYTES } from '../src/request-limits';

const ORIGIN = 'https://chat.example.com';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const testEnv = env as unknown as Env;

/** Makes this many requests at once and counts the answers. */
async function flood(times: number, send: () => Promise<Response>) {
  const counts: Record<number, number> = {};
  for (const { status } of await Promise.all(Array.from({ length: times }, send))) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}
/** An AuthGuard that answers the same every time. */
const guard = (consume: (limit: number, seconds: number, cost: number) => Promise<unknown>) => ({ AUTH_GUARD: { getByName: () => ({ consume }) } }) as unknown as Partial<Env>;
const refusing = guard(async () => ({ allowed: false, retryAfterSeconds: 7 }));

/** A database that fails when it is touched, to prove that a refusal comes first. */
const noDatabase = new Proxy({}, { get: () => { throw new Error('The database was reached'); } }) as D1Database;

interface Options { token?: string; ip?: string; env?: Partial<Env>; body?: BodyInit; headers?: Record<string, string> }
async function call(method: string, path: string, options: Options = {}) {
  const ctx = createExecutionContext();
  const request = new Request(`${ORIGIN}${path}`, {
    method,
    headers: { 'cf-connecting-ip': options.ip ?? '198.51.100.1', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(options.body === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  const response = await worker.fetch(request, { ...testEnv, ...options.env }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const code = async (response: Response) => ((await response.json()) as { code: string }).code;

let agent = '';
let key = '';
beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_s', 'sup@example.com', 'Sam Super', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1)`),
  ]);
  const login = await call('POST', '/api/v1/auth/login', { body: JSON.stringify({ email: 'sup@example.com', password: PASSWORD, clientType: 'mobile' }) });
  agent = ((await login.json()) as { accessToken: string }).accessToken;
  key = ((await (await call('POST', `${W}/api-keys`, { token: agent, body: JSON.stringify({ name: 'Test', scope: 'write' }) })).json()) as { key: string }).key;
});

beforeEach(forgetRequestCounts);

describe('limits before the database', () => {
  const discover = (ip: string, extra: Partial<Env> = {}) => call('GET', '/.well-known/openchat.json', { ip, env: extra });

  it('limits what anyone can ask, per address', async () => {
    const counts = await flood(130, () => discover('198.51.100.1'));
    // A lease can hold a few back, never let more through.
    expect(counts[200]).toBeLessThanOrEqual(100);
    expect(counts[200]).toBeGreaterThanOrEqual(90);
    const refused = await discover('198.51.100.1', { DB: noDatabase });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(10);
    expect(await code(refused)).toBe('rate_limited');
    expect((await discover('198.51.100.2')).status).toBe(200);
  });

  it('counts across isolates, and one home’s IPv6 addresses as one', async () => {
    let ip = 0;
    // Forgetting between requests is what another isolate looks like: each takes a lease of its own.
    const statuses: number[] = [];
    for (let i = 0; i < 51; i++) {
      forgetRequestCounts();
      statuses.push((await discover(`2001:db8:1:2::${++ip}`)).status);
    }
    expect(statuses).toEqual([...Array<number>(50).fill(200), 429]);
  });

  it('asks AuthGuard once for several requests, and not again while refused', async () => {
    const costs: number[] = [];
    const allowing = guard(async (_limit, _seconds, cost) => (costs.push(cost), { allowed: true, retryAfterSeconds: 10 }));
    for (let i = 0; i < 6; i++) expect((await discover('198.51.100.4', allowing)).status).toBe(200);
    expect(costs).toEqual([2, 2, 2]);

    let asked = 0;
    const no = guard(async () => (asked++, { allowed: false, retryAfterSeconds: 7 }));
    const first = await discover('198.51.100.5', no);
    expect(first.headers.get('retry-after')).toBe('7');
    expect((await discover('198.51.100.5', no)).status).toBe(429);
    expect(asked).toBe(1);
  });

  it('lets requests through when counting fails, but not when the key is what overloads it', async () => {
    expect((await discover('198.51.100.6', guard(() => Promise.reject(new Error('down'))))).status).toBe(200);
    expect((await discover('198.51.100.7', guard(() => Promise.reject(Object.assign(new Error('busy'), { overloaded: true }))))).status).toBe(429);
  });

  it('stops guesses at website keys, but never a cached widget', async () => {
    const guess = (k: string, extra: Partial<Env> = {}) => call('GET', `/api/v1/widget/bootstrap?websiteKey=${k}`, { ip: '198.51.100.3', env: extra });
    expect((await guess('limits_one')).status).toBe(404);
    forgetRequestCounts();
    expect((await guess('limits_two', refusing)).status).toBe(429);
    expect((await guess('limits_one', refusing)).status).toBe(404);
  });

  it('keeps the refresh cookie when a refresh is refused', async () => {
    const response = await call('POST', '/api/v1/auth/refresh', { env: { ...refusing, DB: noDatabase }, headers: { origin: ORIGIN, cookie: '__Host-oc_refresh=something' } });
    expect(response.status).toBe(429);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('limits made-up API keys and AI tool tokens, per address', async () => {
    const limited = { ...refusing, DB: noDatabase };
    expect((await call('GET', W, { token: 'ock_made_up', env: limited })).status).toBe(429);
    forgetRequestCounts();
    expect((await call('POST', '/mcp', { token: 'ock_made_up', body: '{}', env: limited })).status).toBe(429);
  });

  it('limits a signed-in person, whatever the address, and not their API key', async () => {
    // Only a token this installation signed counts against anyone.
    expect((await call('GET', '/api/v1/me', { token: 'not.a.token', env: refusing })).status).toBe(401);
    let ip = 0;
    const counts = await flood(330, () => call('GET', '/api/v1/me', { token: agent, ip: `203.0.113.${++ip % 250}` }));
    expect(counts[200]).toBeLessThanOrEqual(300);
    expect(counts[200]).toBeGreaterThanOrEqual(280);
    expect((await call('GET', W, { token: agent, env: { DB: noDatabase } })).status).toBe(429);
    expect((await call('GET', W, { token: key })).status).toBe(200);
    // Not to be refused in the tests that follow.
    await env.AUTH_GUARD.getByName(await limitKey('requests-person', 'user_s')).reset();
  });

  it('can be off for the browser tests, and never on a real installation', async () => {
    const answered = async (settings: Partial<Env>) => {
      forgetRequestCounts();
      return (await call('GET', `${W}/tags`, { token: agent, env: { ...refusing, REQUEST_LIMITS: 'off', ...settings } })).status;
    };
    expect(await answered({ ENVIRONMENT: 'development' })).toBe(200);
    expect(await answered({ ENVIRONMENT: 'production' })).toBe(429);
    expect(await answered({ ENVIRONMENT: '' })).toBe(429);
  });

  it('limits each kind of heavy read by itself, and plain lists not at all', async () => {
    const get = async (path: string, token = agent) => (await call('GET', `${W}${path}`, { token })).status;
    const use = (path: string, times: number) => Promise.all(Array.from({ length: times }, () => get(path)));
    expect(await get('/conversations?q=hello')).toBe(200);
    await use('/conversations?q=hello', 59);
    expect(await get('/conversations?q=hello', key)).toBe(429);
    expect(await get('/conversations')).toBe(200);
    expect(await get('/contacts?q=hello')).toBe(200);
    await use('/contacts?q=hello', 59);
    expect(await get('/contacts?q=hello')).toBe(429);
    expect(await get('/contacts')).toBe(200);
    await use('/analytics', 60);
    expect(await get('/analytics')).toBe(429);
    await use('/contacts/cont_none/export', 60);
    expect(await get('/contacts/cont_none/export')).toBe(429);
  });
});

describe('the cap on bodies', () => {
  const login = (body: BodyInit, headers = {}) => call('POST', '/api/v1/auth/login', { ip: '198.51.100.20', body, headers });
  const credentials = JSON.stringify({ email: 'sup@example.com', password: PASSWORD, clientType: 'mobile' });
  const stream = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });

  it('refuses a large body, declared or not', async () => {
    const declared = await login('x', { 'content-length': String(MAX_BODY_BYTES + 1) });
    expect(declared.status).toBe(413);
    expect(await code(declared)).toBe('too_large');
    expect((await login('x', { 'content-length': 'lots' })).status).toBe(413);
    expect((await login(stream(' '.repeat(MAX_BODY_BYTES), credentials))).status).toBe(413);
  });

  it('passes on a body sent without its length', async () => {
    expect((await login(stream(credentials.slice(0, 20), credentials.slice(20)))).status).toBe(200);
  });

  it('leaves files to their own limits', async () => {
    const response = await call('POST', `${W}/conversations/conv_none/attachments?filename=a.png`, { token: agent, body: 'x', headers: { 'content-type': 'image/png', 'content-length': String(2 * MAX_BODY_BYTES) } });
    expect(response.status).not.toBe(413);
  });
});
