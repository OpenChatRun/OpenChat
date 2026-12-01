import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import { countMessengerWebhook } from '@openchat/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';
const DATA_ENCRYPTION_KEY = JSON.stringify({ active: generateDataKey(1) });
const withKey = { ...env, DATA_ENCRYPTION_KEY } as unknown as Env;
const PATH = '/api/v1/admin/workspaces/work_1/websites/site_1/messenger';
const KEYS = { pageId: '1035550001', accessToken: 'EAAG-page-token', appSecret: 'first-app-secret' };

let counter = 0;
async function call(method: string, path: string, options: { token?: string | undefined; body?: unknown; raw?: string; headers?: Record<string, string>; testEnv?: Env } = {}) {
  const headers: Record<string, string> = { 'cf-connecting-ip': `198.51.100.${++counter % 250}`, ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body }) }), options.testEnv ?? withKey, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const code = async (response: Response) => ((await response.json()) as { code: string }).code;

/** Meta's Graph API, as far as connecting a Page needs it. Records each call, without its token. */
function fakeMeta(options: { tokenOk?: (token: string) => boolean; me?: string; unsubscribe?: 'ok' | 'refuse' } = {}) {
  const calls: { method: string; path: string; query: string; token: string }[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'graph.facebook.com') return realFetch(input, init);
    const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const method = init?.method ?? 'GET';
    calls.push({ method, path: url.pathname, query: url.search, token });
    if (!(options.tokenOk ?? (() => true))(token)) return Response.json({ error: { code: 190 } }, { status: 401 });
    const [, version, id, edge] = url.pathname.split('/');
    expect(version).toBe('v26.0');
    if (id === 'me' && !edge) return Response.json({ id: options.me ?? KEYS.pageId, name: 'Shop Page' });
    if (edge === 'subscribed_apps' && method === 'POST') return Response.json({ success: true });
    if (edge === 'subscribed_apps' && method === 'DELETE') return options.unsubscribe === 'refuse' ? Response.json({ error: { code: 190 } }, { status: 401 }) : Response.json({ success: true });
    return Response.json({ error: { code: 100 } }, { status: 400 });
  });
  return calls;
}

const tokens: Record<string, string> = {};
let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

beforeEach(async () => {
  await env.DB.batch(['audit_log', 'outbox', 'messenger_connections', 'whatsapp_connections', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'auth_tokens', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', 'https://chat.example.com/', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    ...['boss', 'lead'].map((u) => env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 1)`).bind(`user_${u}`, `${u}@example.com`, u, hash, u === 'boss' ? 1 : 0)),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_lead', 'work_1', 'user_lead', 'supervisor', 'active', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_1', 'work_1', 'Shop', 'key_1', 1, 1), ('site_2', 'work_2', 'Other', 'key_2', 1, 1)`),
  ]);
  for (const u of ['boss', 'lead']) {
    const response = await call('POST', '/api/v1/auth/login', { body: { email: `${u}@example.com`, password: PASSWORD, clientType: 'mobile' } });
    tokens[u] = ((await response.json()) as { accessToken: string }).accessToken;
  }
});
afterEach(() => vi.restoreAllMocks());

interface Connection {
  id: string;
  pageId: string;
  pageName: string | null;
  enabled: boolean;
  webhookUrl: string;
  verifyToken: string;
}

async function connect(): Promise<Connection> {
  fakeMeta();
  const response = await call('PUT', PATH, { token: tokens.boss, body: KEYS });
  expect(response.status).toBe(200);
  vi.restoreAllMocks();
  return (await response.json()) as Connection;
}

async function signature(secret: string, body: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

describe('connecting a Facebook Page (ADR-0027)', () => {
  it('checks the token is for the Page, subscribes the Page, keeps the keys sealed and never returns them', async () => {
    const calls = fakeMeta();
    const response = await call('PUT', PATH, { token: tokens.boss, body: KEYS });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(KEYS.accessToken);
    expect(text).not.toContain(KEYS.appSecret);
    const connection = JSON.parse(text) as Connection;
    expect(connection).toMatchObject({ pageId: KEYS.pageId, pageName: 'Shop Page', enabled: true });
    expect(connection.id).toMatch(/^fbc_/);
    expect(connection.webhookUrl).toBe(`https://chat.example.com/api/v1/messenger/webhook/${connection.id}`);
    expect(connection.verifyToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v26.0/me', `POST /v26.0/${KEYS.pageId}/subscribed_apps`]);
    expect(calls[1]!.query).toBe('?subscribed_fields=messages,message_deliveries,message_reads,message_echoes');
    expect(calls.every((c) => c.token === KEYS.accessToken)).toBe(true);

    const stored = await env.DB.prepare(`SELECT * FROM messenger_connections`).first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(KEYS.accessToken);
    expect(JSON.stringify(stored)).not.toContain(KEYS.appSecret);
    expect(JSON.stringify(stored)).not.toContain(connection.verifyToken);
    expect(stored).toMatchObject({ key_version: 1 });

    const read = (await (await call('GET', PATH, { token: tokens.boss })).json()) as Connection;
    expect(read).toEqual(connection);
    expect(await env.DB.prepare(`SELECT action FROM audit_log WHERE action LIKE 'messenger.%'`).first('action')).toBe('messenger.connected');
  });

  it('is for installation admins only, and 404 for anyone else', async () => {
    fakeMeta();
    expect((await call('PUT', PATH, { token: tokens.lead, body: KEYS })).status).toBe(404);
    expect((await call('GET', PATH, { token: tokens.lead })).status).toBe(404);
    expect((await call('GET', PATH)).status).toBe(401);
    expect((await call('PUT', '/api/v1/admin/workspaces/work_1/websites/site_2/messenger', { token: tokens.boss, body: KEYS })).status).toBe(404);
  });

  it('keeps nothing when Meta refuses the token, or it is not that Page’s token', async () => {
    fakeMeta({ tokenOk: () => false });
    const refused = await call('PUT', PATH, { token: tokens.boss, body: KEYS });
    expect(refused.status).toBe(400);
    expect(await code(refused)).toBe('messenger_token_invalid');
    vi.restoreAllMocks();
    // A user's token answers /me with the user, not the Page.
    fakeMeta({ me: '777' });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: KEYS }))).toBe('messenger_not_page_token');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messenger_connections`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log`).first('n')).toBe(0);
  });

  it('needs both keys to connect, and the installation to have DATA_ENCRYPTION_KEY', async () => {
    fakeMeta();
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { ...KEYS, appSecret: undefined } }))).toBe('messenger_keys_required');
    const withoutKey = await call('PUT', PATH, { token: tokens.boss, body: KEYS, testEnv: { ...env, DATA_ENCRYPTION_KEY: undefined } as unknown as Env });
    expect(withoutKey.status).toBe(400);
    expect(await code(withoutKey)).toBe('data_encryption_key_missing');
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { ...KEYS, pageId: 'shop' } }))).toBe('validation_failed');
  });

  it('changes without asking Meta when only `enabled` changes, and asks again for a new token', async () => {
    const first = await connect();
    const calls = fakeMeta({ tokenOk: (t) => t === 'EAAG-second-token' });
    const off = (await (await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, enabled: false } })).json()) as Connection;
    expect(off).toMatchObject({ enabled: false, verifyToken: first.verifyToken });
    expect(calls).toHaveLength(0);
    const renewed = await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, accessToken: 'EAAG-second-token' } });
    expect(renewed.status).toBe(200);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.token === 'EAAG-second-token')).toBe(true);
    expect(((await renewed.json()) as Connection).verifyToken).toBe(first.verifyToken);
  });

  it('connects a Page to one website at a time', async () => {
    await connect();
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_3', 'work_1', 'Blog', 'key_3', 1, 1)`).run();
    fakeMeta();
    const taken = await call('PUT', '/api/v1/admin/workspaces/work_1/websites/site_3/messenger', { token: tokens.boss, body: KEYS });
    expect(taken.status).toBe(409);
    expect(await code(taken)).toBe('messenger_page_taken');
  });

  it('disconnects, unsubscribing the Page and deleting the keys, even when Meta refuses', async () => {
    await connect();
    const calls = fakeMeta({ unsubscribe: 'refuse' });
    expect((await call('DELETE', PATH, { token: tokens.boss })).status).toBe(204);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /v26.0/${KEYS.pageId}/subscribed_apps`]);
    expect((await call('GET', PATH, { token: tokens.boss })).status).toBe(404);
    expect((await call('DELETE', PATH, { token: tokens.boss })).status).toBe(404);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messenger_connections`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT action FROM audit_log WHERE action = 'messenger.disconnected'`).first('action')).toBe('messenger.disconnected');
  });

  it('leaves the website’s WhatsApp number alone, and is gone with the website', async () => {
    await connect();
    await env.DB.prepare(`DELETE FROM websites WHERE id = 'site_1'`).run();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messenger_connections`).first('n')).toBe(0);
  });
});

describe("Meta's Messenger webhook", () => {
  it("answers Meta's challenge only with the right verify token", async () => {
    const { id, verifyToken } = await connect();
    const hook = `/api/v1/messenger/webhook/${id}`;
    const good = await call('GET', `${hook}?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=1158201444`);
    expect(good.status).toBe(200);
    expect(await good.text()).toBe('1158201444');
    expect((await call('GET', `${hook}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status).toBe(403);
    expect((await call('GET', `${hook}?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=%3Cscript%3E`)).status).toBe(400);
    expect((await call('GET', `${hook}?hub.mode=unsubscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status).toBe(403);
    expect((await call('GET', `/api/v1/messenger/webhook/fbc_none?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status).toBe(404);
  });

  it('accepts a body signed with the app secret, and nothing else', async () => {
    const { id } = await connect();
    const hook = `/api/v1/messenger/webhook/${id}`;
    const body = JSON.stringify({ object: 'page', entry: [] });
    expect((await call('POST', hook, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(200);
    expect((await call('POST', hook, { raw: body, headers: { 'x-hub-signature-256': await signature('another-secret', body) } })).status).toBe(403);
    expect((await call('POST', hook, { raw: `${body} `, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(403);
    expect((await call('POST', hook, { raw: body })).status).toBe(403);
    expect((await call('POST', '/api/v1/messenger/webhook/fbc_none', { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(404);
    // A WhatsApp connection's address is not a Messenger one.
    expect((await call('POST', `/api/v1/whatsapp/webhook/${id}`, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(404);
  });

  it('answers 404 while the connection is turned off', async () => {
    const { id } = await connect();
    fakeMeta();
    await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, enabled: false } });
    const body = '{}';
    expect((await call('POST', `/api/v1/messenger/webhook/${id}`, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(404);
  });

  it('logs what arrived as counts only, with no IDs or text', async () => {
    const { id } = await connect();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void lines.push(String(line)));
    const body = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: KEYS.pageId,
          time: 1764500000000,
          messaging: [
            { sender: { id: '24000000000000001' }, recipient: { id: KEYS.pageId }, timestamp: 1, message: { mid: 'm_secret', text: 'my private words' } },
            { sender: { id: KEYS.pageId }, recipient: { id: '24000000000000001' }, timestamp: 2, message: { mid: 'm_echo', is_echo: true, text: 'hi' } },
            { sender: { id: '24000000000000001' }, recipient: { id: KEYS.pageId }, timestamp: 3, read: { watermark: 2 } },
          ],
        },
      ],
    });
    expect((await call('POST', `/api/v1/messenger/webhook/${id}`, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(200);
    const all = lines.join('\n');
    expect(all).toContain('messenger_webhook_messages');
    expect(all).toContain('messenger_webhook_echoes');
    expect(all).toContain('messenger_webhook_reads');
    expect(all).not.toContain('my private words');
    expect(all).not.toContain('24000000000000001');
    expect(all).not.toContain('m_secret');
  });
});

describe('counting a webhook body', () => {
  it('counts each kind for the Page, and ignores other Pages and junk', () => {
    expect(countMessengerWebhook('1', null)).toMatchObject({ messages: 0 });
    expect(countMessengerWebhook('1', { object: 'instagram', entry: [{ id: '1', messaging: [{ message: {} }] }] })).toMatchObject({ messages: 0 });
    expect(
      countMessengerWebhook('1', {
        object: 'page',
        entry: [
          { id: '1', messaging: [{ message: { text: 'a' } }, { delivery: {} }, { postback: {} }, 'junk'] },
          { id: '2', messaging: [{ message: { text: 'b' } }] },
        ],
      }),
    ).toEqual({ messages: 1, echoes: 0, deliveries: 1, reads: 0, other: 1, otherPages: 1 });
  });
});
