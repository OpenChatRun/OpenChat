/** API keys (ADR-0033 step 1): making, listing and revoking them, and what a key may reach. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const testEnv = env as unknown as Env;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; env?: Env } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `198.51.100.${++counter % 250}`,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    options.env ?? testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;

interface Key { id: string; key: string; prefix: string; scope: string; member: { id: string }; lastUsedAt: string | null }
let agent = '';
let supervisor = '';
let other = '';
const make = async (token: string, body: Record<string, unknown>) => call('POST', `${W}/api-keys`, { token, body });

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(['api_keys', 'outbox', 'audit_log', 'conversation_events', 'messages', 'conversations', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1), ('user_s', 'sup@example.com', 'Sam Super', ?1, 1, 1), ('user_o', 'other@example.com', 'Bo Other', ?1, 1, 1)`,
    ).bind(hash),
    env.DB.prepare(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1), ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1), ('mem_o', 'work_2', 'user_o', 'supervisor', 'active', 1, 1), ('mem_a2', 'work_2', 'user_a', 'agent', 'active', 1, 1)`,
    ),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  agent = await login('agent@example.com');
  supervisor = await login('sup@example.com');
  other = await login('other@example.com');
});

describe('API keys', () => {
  it('is shown once, stored hashed, and acts as its member on its workspace', async () => {
    const response = await make(agent, { name: 'Zapier', scope: 'write' });
    expect(response.status).toBe(201);
    const key = await json<Key>(response);
    expect(key.key).toMatch(/^ock_[A-Za-z0-9_-]{43}$/);
    expect(key.prefix).toBe(key.key.slice(0, 12));
    expect(key.member.id).toBe('mem_a');
    const stored = await env.DB.prepare(`SELECT key_hash AS hash FROM api_keys WHERE id = ?1`).bind(key.id).first<{ hash: string }>();
    expect(stored?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(await env.DB.prepare(`SELECT * FROM api_keys`).all())).not.toContain(key.key);

    expect((await call('GET', W, { token: key.key })).status).toBe(200);
    expect((await call('GET', `${W}/conversations`, { token: key.key })).status).toBe(200);
    const listed = await json<{ data: { id: string; lastUsedAt: string | null }[] }>(await call('GET', `${W}/api-keys`, { token: agent }));
    expect(listed.data.find((k) => k.id === key.id)?.lastUsedAt).not.toBeNull();
    // Not in the list response, ever again.
    expect(JSON.stringify(listed)).not.toContain(key.key);
    const audit = await env.DB.prepare(`SELECT action FROM audit_log WHERE target_id = ?1`).bind(key.id).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(['api_key.created']);
  });

  it('works only on its own workspace, and never on sign-in, /me, admin or the keys themselves', async () => {
    const key = (await json<Key>(await make(agent, { name: 'Scoped', scope: 'write' }))).key;
    // Ana is also a member of work_2, but the key is for work_1.
    expect((await call('GET', '/api/v1/workspaces/work_2', { token: key })).status).toBe(404);
    expect((await call('GET', '/api/v1/workspaces', { token: key })).status).toBe(403);
    expect((await call('GET', '/api/v1/me', { token: key })).status).toBe(401);
    expect((await call('GET', '/api/v1/admin/workspaces', { token: key })).status).toBe(401);
    expect((await call('GET', `${W}/api-keys`, { token: key })).status).toBe(403);
    expect((await call('POST', `${W}/api-keys`, { token: key, body: { name: 'More', scope: 'write' } })).status).toBe(403);
    // The router decodes the path, so an encoded spelling reaches the same routes and must be refused there too.
    for (const path of [`${W}/api%2Dkeys`, `${W}/%61pi-keys`, `${W}/api%2dkeys`]) {
      expect((await call('POST', path, { token: key, body: { name: 'More', scope: 'write' } })).status).toBe(403);
      expect((await call('GET', `${path}?everyone=true`, { token: key })).status).toBe(403);
    }
  });

  it('a socket opened with a key is authorised for 2 minutes, so it ends soon after the key is revoked', async () => {
    const key = (await json<Key>(await make(agent, { name: 'Socket', scope: 'write' }))).key;
    const before = Date.now();
    const withKey = await json<{ ticket: string }>(await call('POST', `${W}/realtime/tickets`, { token: key }));
    const withSession = await json<{ ticket: string }>(await call('POST', `${W}/realtime/tickets`, { token: agent }));
    const until = (ticket: string) => (JSON.parse(atob(ticket.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { until: number }).until - before;
    expect(until(withKey.ticket)).toBeGreaterThanOrEqual(2 * 60 * 1000);
    expect(until(withKey.ticket)).toBeLessThan(2 * 60 * 1000 + 5000);
    expect(until(withSession.ticket)).toBeGreaterThanOrEqual(15 * 60 * 1000);
  });

  it('a read key only reads', async () => {
    const key = (await json<Key>(await make(agent, { name: 'Reader', scope: 'read' }))).key;
    expect((await call('GET', `${W}/conversations`, { token: key })).status).toBe(200);
    const write = await call('PATCH', `${W}/members/me`, { token: key, body: { away: true } });
    expect(write.status).toBe(403);
    expect((await json(write)).code).toBe('api_key_read_only');
  });

  it('a made-up or revoked key is refused, and revoking is the owner’s or a supervisor’s', async () => {
    expect((await call('GET', W, { token: 'ock_notarealkeyatall' })).status).toBe(401);
    const mine = await json<Key>(await make(agent, { name: 'Short-lived', scope: 'write' }));
    // Another workspace's supervisor cannot see it.
    expect((await call('DELETE', `${W}/api-keys/${mine.id}`, { token: other })).status).toBe(404);
    // An agent cannot list everyone's.
    expect((await call('GET', `${W}/api-keys?everyone=true`, { token: agent })).status).toBe(403);
    const everyone = await json<{ data: { id: string }[] }>(await call('GET', `${W}/api-keys?everyone=true`, { token: supervisor }));
    expect(everyone.data.map((k) => k.id)).toContain(mine.id);
    // The supervisor's own list has only theirs.
    expect((await json<{ data: unknown[] }>(await call('GET', `${W}/api-keys`, { token: supervisor }))).data).toEqual([]);

    expect((await call('DELETE', `${W}/api-keys/${mine.id}`, { token: supervisor })).status).toBe(204);
    expect((await call('GET', W, { token: mine.key })).status).toBe(401);
    expect((await call('DELETE', `${W}/api-keys/${mine.id}`, { token: agent })).status).toBe(404);
    const audit = await env.DB.prepare(`SELECT action, actor_id AS actor FROM audit_log WHERE target_id = ?1 ORDER BY created_at, action`).bind(mine.id).all<{ action: string; actor: string }>();
    expect(audit.results).toEqual([{ action: 'api_key.created', actor: 'user_a' }, { action: 'api_key.revoked', actor: 'user_s' }]);
  });

  it('an agent cannot revoke someone else’s key', async () => {
    const theirs = await json<Key>(await make(supervisor, { name: 'Supervisor key', scope: 'read' }));
    expect((await call('DELETE', `${W}/api-keys/${theirs.id}`, { token: agent })).status).toBe(404);
    expect((await call('GET', W, { token: theirs.key })).status).toBe(200);
  });

  it('dies with the membership and with an expiry', async () => {
    await env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_t', 'temp@example.com', 'Tia Temp', ?1, 1, 1)`).bind(await hashPassword(PASSWORD)).run();
    await env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_t', 'work_1', 'user_t', 'agent', 'active', 1, 1)`).run();
    const temp = (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email: 'temp@example.com', password: PASSWORD, clientType: 'mobile' } }))).accessToken;
    const key = (await json<Key>(await make(temp, { name: 'Leaving', scope: 'write' }))).key;
    expect((await call('GET', W, { token: key })).status).toBe(200);
    await env.DB.prepare(`UPDATE workspace_members SET status = 'suspended' WHERE id = 'mem_t'`).run();
    expect((await call('GET', W, { token: key })).status).toBe(401);

    const expiring = await json<Key>(await make(agent, { name: 'Expiring', scope: 'read', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    expect((await call('GET', W, { token: expiring.key })).status).toBe(200);
    await env.DB.prepare(`UPDATE api_keys SET expires_at = 1 WHERE id = ?1`).bind(expiring.id).run();
    expect((await call('GET', W, { token: expiring.key })).status).toBe(401);
    expect((await make(agent, { name: 'Past', scope: 'read', expiresAt: '2020-01-01T00:00:00Z' })).status).toBe(400);
  });

  it('stops at 10 live keys a member', async () => {
    await env.DB.prepare(`DELETE FROM api_keys WHERE member_id = 'mem_s'`).run();
    for (let i = 0; i < 10; i++) expect((await make(supervisor, { name: `Key ${i}`, scope: 'read' })).status).toBe(201);
    const full = await make(supervisor, { name: 'Eleventh', scope: 'read' });
    expect(full.status).toBe(409);
    expect((await json(full)).code).toBe('api_key_limit');
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'api_key.created' AND metadata_json LIKE '%Eleventh%'`).first<{ n: number }>())?.n).toBe(0);
  });

  it('API_KEYS=off refuses keys and making them', async () => {
    const off = { ...testEnv, API_KEYS: 'off' } as Env;
    const key = (await json<Key>(await make(agent, { name: 'Before off', scope: 'read' }))).key;
    expect((await call('GET', W, { token: key, env: off })).status).toBe(401);
    expect((await call('POST', `${W}/api-keys`, { token: agent, body: { name: 'X', scope: 'read' }, env: off })).status).toBe(404);
    expect((await json(await call('GET', `${W}/api-keys`, { token: agent, env: off }))).available).toBe(false);
    // A person signed in is unaffected.
    expect((await call('GET', W, { token: agent, env: off })).status).toBe(200);
  });
});
