import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import type { JobEnvelope } from '@openchat/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { giveUpMessengerJob, runMessengerMediaJob, runMessengerProfileJob, runMessengerSendJob } from '../src/messenger';
import { AUTOMATION_RUN_JOB, runAutomationJob } from '../src/automation';
import { FLOW_RUN_JOB, runFlowJob } from '../src/flows';
import { replyParts } from '@openchat/core';

const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';
const DATA_ENCRYPTION_KEY = JSON.stringify({ active: generateDataKey(1) });
const withKey = { ...env, DATA_ENCRYPTION_KEY } as unknown as Env;
const PATH = '/api/v1/admin/workspaces/work_1/websites/site_1/messenger';
const KEYS = { pageId: '1035550001', accessToken: 'EAAG-page-token', appSecret: 'first-app-secret' };
const IG_ACCOUNT = '17841400000000001';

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
function fakeMeta(options: { tokenOk?: (token: string) => boolean; me?: string; unsubscribe?: 'ok' | 'refuse'; instagram?: string | null; conversations?: 'ok' | 'refuse' } = {}) {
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
    if (id !== 'me' && !edge && url.searchParams.get('fields') === 'instagram_business_account{id,username}') {
      const account = options.instagram === undefined ? IG_ACCOUNT : options.instagram;
      return Response.json(account ? { id, instagram_business_account: { id: account, username: 'shop.ig' } } : { id });
    }
    if (edge === 'conversations') {
      expect(url.searchParams.get('platform')).toBe('instagram');
      return options.conversations === 'refuse' ? Response.json({ error: { code: 230 } }, { status: 403 }) : Response.json({ data: [] });
    }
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
  await env.DB.batch(['audit_log', 'outbox', 'attachments', 'messenger_sent', 'messages', 'conversations', 'messenger_identities', 'messenger_connections', 'whatsapp_connections', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'auth_tokens', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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
    expect(calls[1]!.query).toBe('?subscribed_fields=messages,message_deliveries,message_reads,message_echoes,messaging_postbacks,message_reactions');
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

describe('turning on Instagram (ADR-0028)', () => {
  it('finds the linked account, proves it can read messages, and keeps it when turned off', async () => {
    await connect();
    const calls = fakeMeta();
    const on = await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: true } });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ enabled: true, instagram: { accountId: IG_ACCOUNT, username: 'shop.ig', enabled: true } });
    expect(calls.map((c) => c.path)).toEqual([`/v26.0/${KEYS.pageId}`, `/v26.0/${KEYS.pageId}/conversations`]);

    // Saving again without a change does not ask Meta.
    calls.length = 0;
    expect((await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId } })).status).toBe(200);
    expect(calls).toHaveLength(0);

    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, enabled: false } }))).toBe('instagram_needs_messenger');
    const off = await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: false } });
    expect(await off.json()).toMatchObject({ instagram: { accountId: IG_ACCOUNT, enabled: false } });
    const got = await call('GET', PATH, { token: tokens.boss });
    expect(await got.json()).toMatchObject({ instagram: { accountId: IG_ACCOUNT, enabled: false } });
  });

  it("says why when Meta names no account, or won't let the token read messages, and keeps nothing", async () => {
    await connect();
    fakeMeta({ instagram: null });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: true } }))).toBe('instagram_not_linked');
    vi.restoreAllMocks();
    fakeMeta({ conversations: 'refuse' });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: true } }))).toBe('instagram_permission_missing');
    vi.restoreAllMocks();
    fakeMeta({ tokenOk: (t) => t !== 'EAAG-expired' });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, accessToken: 'EAAG-expired', instagram: true } }))).toBe('messenger_token_invalid');
    expect(await env.DB.prepare(`SELECT instagram_account_id FROM messenger_connections`).first('instagram_account_id')).toBeNull();
  });

  it('refuses Instagram before the Page is connected, and an account another website has', async () => {
    fakeMeta();
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { ...KEYS, instagram: true } }))).toBe('validation_failed');
    vi.restoreAllMocks();
    await connect();
    fakeMeta();
    expect((await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: true } })).status).toBe(200);
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_3', 'work_1', 'Blog', 'key_3', 1, 1)`).run();
    vi.restoreAllMocks();
    const other = '/api/v1/admin/workspaces/work_1/websites/site_3/messenger';
    fakeMeta({ me: '1035550002' });
    expect((await call('PUT', other, { token: tokens.boss, body: { ...KEYS, pageId: '1035550002' } })).status).toBe(200);
    vi.restoreAllMocks();
    // Meta names the same Instagram account for the second Page.
    fakeMeta();
    expect(await code(await call('PUT', other, { token: tokens.boss, body: { pageId: '1035550002', instagram: true } }))).toBe('instagram_account_taken');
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

  it('logs what arrived with no IDs or text', async () => {
    const { id } = await connect();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void lines.push(String(line)));
    await deliver(id, inbound([text('m_secret', 'my private words')]));
    const all = lines.join('\n');
    expect(all).not.toContain('my private words');
    expect(all).not.toContain(PSID);
    expect(all).not.toContain('m_secret');
  });
});

const PSID = '24000000000000001';
type Event = Record<string, unknown>;
const inbound = (events: Event[], pageId = KEYS.pageId) => JSON.stringify({ object: 'page', entry: [{ id: pageId, time: 1764500000000, messaging: events }] });
const from = (event: Event, psid = PSID): Event => ({
  sender: { id: psid },
  recipient: { id: KEYS.pageId },
  timestamp: 1764500000000,
  ...event,
});
const text = (mid: string, words: string, psid = PSID) => from({ message: { mid, text: words } }, psid);

/** Jobs the webhook queues, caught rather than run. */
const queued: JobEnvelope[] = [];
const catching = {
  ...withKey,
  JOBS_QUEUE: {
    send: async (job: JobEnvelope) => void queued.push(job),
    sendBatch: async (jobs: { body: JobEnvelope }[]) => void queued.push(...jobs.map((j) => j.body)),
  },
} as unknown as Env;

async function deliver(connectionId: string, body: string) {
  const response = await call('POST', `/api/v1/messenger/webhook/${connectionId}`, {
    raw: body,
    headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) },
    testEnv: catching,
  });
  expect(response.status).toBe(200);
}

interface Row {
  id: string;
  channel: string;
  contactId: string;
  contactName: string | null;
  status: string;
}
interface Msg {
  id: string;
  type: string;
  content: string;
  sender: { type: string };
  attachments: { filename: string; contentType: string; size: number }[];
  messenger?: { media?: string; unsupported?: string; delivery?: string; error?: { reason: string; code?: number }; echo?: true };
}
const inbox = async () => ((await (await call('GET', '/api/v1/workspaces/work_1/conversations?status=open', { token: tokens.lead })).json()) as { data: Row[] }).data;
const thread = async (conversationId: string) =>
  (
    (await (
      await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, {
        token: tokens.lead,
      })
    ).json()) as { data: Msg[] }
  ).data;
const count = async (table: string) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n');

describe('receiving Messenger messages (ADR-0027 step 2)', () => {
  beforeEach(() => {
    queued.length = 0;
  });

  it('puts a message in the inbox, from a new contact, once however often Meta sends it', async () => {
    const { id } = await connect();
    const body = inbound([text('m_1', 'Do you ship to Spain?')]);
    await deliver(id, body);
    await deliver(id, body);
    const [conversation, ...others] = await inbox();
    expect(others).toEqual([]);
    expect(conversation).toMatchObject({ channel: 'messenger', status: 'open' });
    const [message] = await thread(conversation!.id);
    expect(message).toMatchObject({
      type: 'text',
      content: 'Do you ship to Spain?',
      sender: { type: 'visitor' },
    });
    expect(message!.messenger).toBeUndefined();
    expect(await env.DB.prepare(`SELECT channel, channel_kind AS kind, next_automation_at AS next FROM conversations`).first()).toEqual({ channel: 'web', kind: 'messenger', next: null });
    expect(await env.DB.prepare(`SELECT page_id AS pageId, psid FROM messenger_identities`).all()).toMatchObject({ results: [{ pageId: KEYS.pageId, psid: PSID }] });
    // Their name is asked of Meta once, when they are new.
    expect(queued.map((job) => job.type)).toEqual(['messenger.profile']);

    await deliver(id, inbound([text('m_2', 'Thanks')]));
    expect((await thread(conversation!.id)).map((m) => m.content)).toEqual(['Do you ship to Spain?', 'Thanks']);
    expect(await count('contacts')).toBe(1);
  });

  it('drops what a blocked person writes, in a conversation they have and in a new one, and takes it again once unblocked (ADR-0045)', async () => {
    const connection = await connect();
    await deliver(connection.id, inbound([text('m_1', 'Hi')]));
    const [conversation] = await inbox();
    const contactId = (await env.DB.prepare(`SELECT contact_id FROM conversations WHERE id = ?1`).bind(conversation!.id).first<string>('contact_id'))!;
    const setBlocked = async (blocked: boolean) => expect((await call('PUT', `/api/v1/workspaces/work_1/contacts/${contactId}/block`, { token: tokens.lead, body: { blocked } })).status).toBe(200);
    await setBlocked(true);
    await deliver(connection.id, inbound([text('m_2', 'Buy this')]));
    expect(await thread(conversation!.id)).toHaveLength(1);
    // Resolved, so that the next would start a conversation.
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    await deliver(connection.id, inbound([text('m_3', 'Buy that')]));
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversations`).first<number>('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<number>('n')).toBe(1);
    await setBlocked(false);
    await deliver(connection.id, inbound([text('m_3', 'Buy that')]));
    expect((await inbox()).map((row) => row.id)).not.toContain(conversation!.id);
    expect(await inbox()).toHaveLength(1);
  });

  it('names the contact from Meta, keeping a name a member gave, and stays unnamed when Meta refuses', async () => {
    const { id } = await connect();
    await deliver(id, inbound([text('m_1', 'Hello'), text('m_2', 'Hi', '24000000000000002')]));
    const [first, second] = queued;
    const seen: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seen.push(`${url.pathname}${url.search} ${new Headers(init?.headers).get('authorization')}`);
      if (url.pathname.endsWith(PSID)) return Response.json({ first_name: 'Ana', last_name: 'Silva', id: PSID });
      return Response.json({ error: { code: 230 } }, { status: 400 });
    });
    await runMessengerProfileJob(first!, withKey);
    await runMessengerProfileJob(second!, withKey);
    expect(seen).toEqual([`/v26.0/${PSID}?fields=first_name,last_name Bearer ${KEYS.accessToken}`, `/v26.0/24000000000000002?fields=first_name,last_name Bearer ${KEYS.accessToken}`]);
    const names = (await env.DB.prepare(`SELECT name FROM contacts ORDER BY name`).all<{ name: string | null }>()).results.map((r) => r.name);
    expect(names.sort()).toEqual(['Ana Silva', null].sort());
    // Run again, after a member named them: nothing is asked or changed.
    await env.DB.prepare(`UPDATE contacts SET name = 'Ana S.' WHERE name = 'Ana Silva'`).run();
    await runMessengerProfileJob(first!, withKey);
    expect(seen).toHaveLength(2);
  });

  it('starts a new conversation once the last is resolved, and does not reopen it for a repeat', async () => {
    const { id } = await connect();
    await deliver(id, inbound([text('m_1', 'Hello')]));
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    await deliver(id, inbound([text('m_1', 'Hello')]));
    expect(await inbox()).toEqual([]);
    await deliver(id, inbound([text('m_2', 'Me again')]));
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect((await thread(rows[0]!.id)).map((m) => m.content)).toEqual(['Me again']);
    expect(await count('contacts')).toBe(1);
  });

  it("fetches a file from Meta's CDN into storage, and attaches it", async () => {
    const { id } = await connect();
    const link = 'https://scontent.xx.fbcdn.net/v/t1.15752-9/photo.png?_nc_cat=1&oh=sig';
    await deliver(id, inbound([from({ message: { mid: 'm_img', attachments: [{ type: 'image', payload: { url: link } }] } })]));
    const conversation = (await inbox())[0]!;
    let [message] = await thread(conversation.id);
    expect(message).toMatchObject({
      type: 'text',
      content: '',
      attachments: [],
      messenger: { media: 'pending' },
    });
    const job = queued.find((j) => j.type === 'messenger.media');
    expect(job).toMatchObject({ workspaceId: 'work_1', payload: { messageId: message!.id } });

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const seen: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seen.push(`${url.href} ${new Headers(init?.headers).get('authorization')}`);
      return new Response(png, {
        headers: { 'content-type': 'image/png', 'content-length': String(png.byteLength) },
      });
    });
    await runMessengerMediaJob(job!, withKey);
    // The link is Meta's own, signed: no token goes with it.
    expect(seen).toEqual([`${link} null`]);
    [message] = await thread(conversation.id);
    expect(message).toMatchObject({
      type: 'image',
      attachments: [{ filename: 'photo.png', contentType: 'image/png', size: png.byteLength }],
    });
    expect(message!.messenger).toBeUndefined();
    const key = await env.DB.prepare(`SELECT storage_key FROM attachments`).first<string>('storage_key');
    expect(new Uint8Array(await (await env.ATTACHMENTS.get(key!))!.arrayBuffer())).toEqual(png);
    await runMessengerMediaJob(job!, withKey);
    expect(await count('attachments')).toBe(1);
  });

  it("asks no host off Meta's that a file's link redirects to", async () => {
    const { id } = await connect();
    await deliver(id, inbound([from({ message: { mid: 'm_away', attachments: [{ type: 'image', payload: { url: 'https://scontent.xx.fbcdn.net/v/away.png' } }] } })]));
    const job = queued.find((j) => j.type === 'messenger.media');
    const asked: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      asked.push(url);
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/collect' } });
    });
    await runMessengerMediaJob(job!, withKey);
    expect(asked).toEqual(['https://scontent.xx.fbcdn.net/v/away.png']);
    const [message] = await thread((await inbox())[0]!.id);
    expect(message!.messenger).toEqual({ media: 'failed' });
  });

  it('stops reading a file that passes the size limit, even with no length given', async () => {
    const { id } = await connect();
    await deliver(id, inbound([from({ message: { mid: 'm_huge', attachments: [{ type: 'image', payload: { url: 'https://scontent.xx.fbcdn.net/v/huge.png' } }] } })]));
    const job = queued.find((j) => j.type === 'messenger.media');
    let pulled = 0;
    const megabyte = new Uint8Array(1024 * 1024).fill(7);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled > 200) return controller.close();
            controller.enqueue(megabyte);
          },
        }),
        { headers: { 'content-type': 'image/png' } },
      ),
    );
    await runMessengerMediaJob(job!, withKey);
    // 25 MB is the limit: the rest of the 200 is never asked for.
    expect(pulled).toBeLessThan(30);
    const [message] = await thread((await inbox())[0]!.id);
    expect(message!.messenger).toEqual({ media: 'failed' });
    expect(await count('attachments')).toBe(0);
  });

  it('follows no link off Meta, and says so when a file cannot be kept or a thing cannot be shown', async () => {
    const { id } = await connect();
    await deliver(
      id,
      inbound([
        from({
          message: {
            mid: 'm_far',
            attachments: [{ type: 'file', payload: { url: 'https://evil.example.com/order.pdf' } }],
          },
        }),
        from({
          message: {
            mid: 'm_like',
            attachments: [
              {
                type: 'image',
                payload: { url: 'https://scontent.xx.fbcdn.net/like.png', sticker_id: 369239263222822 },
              },
            ],
          },
        }),
        from({
          message: {
            mid: 'm_like2',
            attachments: [
              {
                type: 'image',
                payload: { url: 'https://scontent.xx.fbcdn.net/like.png', sticker_id: '369239263222822' },
              },
            ],
          },
        }),
        from({
          message: {
            mid: 'm_tpl',
            attachments: [{ type: 'template', payload: { template_type: 'generic' } }],
          },
        }),
        from({ postback: { mid: 'm_pb', title: 'Get started', payload: 'START' } }),
        from({ reaction: { mid: 'm_tpl', action: 'react', emoji: '❤️', reaction: 'love' } }),
        // The Page's own reply, shown (step 3), and a receipt and a read, which name no reply of OpenChat's.
        {
          sender: { id: KEYS.pageId },
          recipient: { id: PSID },
          timestamp: 1,
          message: { mid: 'm_echo', is_echo: true, text: 'hi' },
        },
        from({ delivery: { mids: ['m_echo'], watermark: 1 } }),
        from({ read: { watermark: 1 } }),
      ]),
    );
    const fetched = vi.spyOn(globalThis, 'fetch');
    for (const job of queued.filter((j) => j.type === 'messenger.media')) await runMessengerMediaJob(job, withKey);
    expect(fetched).not.toHaveBeenCalled();
    const messages = await thread((await inbox())[0]!.id);
    expect(messages.map((m) => [m.content, m.messenger])).toEqual([
      ['', { media: 'failed' }],
      ['👍', undefined],
      ['👍', undefined],
      ['', { unsupported: 'template' }],
      ['Get started', undefined],
      ['❤️', { unsupported: 'reaction' }],
      // The Page's own reply, typed in Meta's inbox (step 3).
      ['hi', { echo: true }],
    ]);
  });

  it('stores nothing for another Page, or from the Page itself', async () => {
    const { id } = await connect();
    await deliver(id, inbound([text('m_1', 'Hello')], '1035550999'));
    await deliver(id, inbound([{ sender: { id: KEYS.pageId }, recipient: { id: KEYS.pageId }, message: { mid: 'm_2', text: 'x' } }]));
    expect(await count('messages')).toBe(0);
    expect(await count('contacts')).toBe(0);
  });

  it('is in the contact export, and goes with its contact, as erasure and retention do', async () => {
    const { id } = await connect();
    await deliver(id, inbound([text('m_1', 'Hello')]));
    const contactId = (await inbox())[0]!.contactId;
    // Export is for an installation admin who is a member.
    await env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_boss', 'work_1', 'user_boss', 'owner', 'active', 1, 1)`).run();
    const exported = (await (await call('GET', `/api/v1/workspaces/work_1/contacts/${contactId}/export`, { token: tokens.boss })).json()) as { messenger: unknown; conversations: { channel: string }[] };
    expect(exported.messenger).toEqual([{ pageId: KEYS.pageId, psid: PSID, firstSeenAt: expect.any(String) }]);
    expect(exported.conversations).toMatchObject([{ channel: 'messenger' }]);
    await env.DB.prepare(`DELETE FROM contacts`).run();
    expect(await count('messenger_identities')).toBe(0);
    expect(await count('conversations')).toBe(0);
  });
});

const IGSID = '6100000000000001';
const igInbound = (events: Event[], account = IG_ACCOUNT) => JSON.stringify({ object: 'instagram', entry: [{ id: account, time: 1764500000000, messaging: events }] });
const igFrom = (event: Event, igsid = IGSID): Event => ({ sender: { id: igsid }, recipient: { id: IG_ACCOUNT }, timestamp: 1764500000000, ...event });
const igText = (mid: string, words: string) => igFrom({ message: { mid, text: words } });

/** A connection with Instagram on. */
async function connectInstagram(): Promise<Connection> {
  const connection = await connect();
  fakeMeta();
  expect((await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: true } })).status).toBe(200);
  vi.restoreAllMocks();
  return connection;
}

describe('receiving Instagram direct messages (ADR-0028 step 2)', () => {
  beforeEach(() => {
    queued.length = 0;
  });

  it('puts a direct message in the inbox as an Instagram conversation, once however often Meta sends it', async () => {
    const { id } = await connectInstagram();
    const body = igInbound([igText('ig_1', 'Is this in stock?')]);
    await deliver(id, body);
    await deliver(id, body);
    const [conversation, ...others] = await inbox();
    expect(others).toEqual([]);
    expect(conversation).toMatchObject({ channel: 'instagram', status: 'open' });
    expect((await thread(conversation!.id)).map((m) => m.content)).toEqual(['Is this in stock?']);
    expect(await env.DB.prepare(`SELECT channel, channel_kind AS kind FROM conversations`).first()).toEqual({ channel: 'web', kind: 'instagram' });
    expect(await env.DB.prepare(`SELECT page_id AS pageId, psid, channel FROM messenger_identities`).first()).toEqual({ pageId: IG_ACCOUNT, psid: IGSID, channel: 'instagram' });
    expect(queued.map((job) => job.type)).toEqual(['messenger.profile']);
  });

  it('keeps Instagram and Messenger conversations apart, even for the same Page', async () => {
    const { id } = await connectInstagram();
    await deliver(id, igInbound([igText('ig_1', 'From Instagram')]));
    await deliver(id, inbound([text('m_1', 'From Messenger')]));
    const rows = await inbox();
    expect(rows.map((r) => r.channel).sort()).toEqual(['instagram', 'messenger']);
    expect(await count('contacts')).toBe(2);
  });

  it('names the contact from Instagram: their name, or else @username', async () => {
    const { id } = await connectInstagram();
    await deliver(id, igInbound([igText('ig_1', 'Hello'), igFrom({ message: { mid: 'ig_2', text: 'Hi' } }, '6100000000000002')]));
    const seen: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seen.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith(IGSID)) return Response.json({ name: 'Ana Silva', username: 'ana.s' });
      return Response.json({ name: '', username: 'shopper_2' });
    });
    for (const job of queued.filter((j) => j.type === 'messenger.profile')) await runMessengerProfileJob(job, withKey);
    expect(seen.sort()).toEqual([`/v26.0/${IGSID}?fields=name,username`, '/v26.0/6100000000000002?fields=name,username'].sort());
    const names = (await env.DB.prepare(`SELECT name FROM contacts ORDER BY name`).all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toEqual(['@shopper_2', 'Ana Silva']);
  });

  it("fetches a photo from Instagram's CDN, and says what a story, a share, view-once media or an unsent message was", async () => {
    const { id } = await connectInstagram();
    const photo = 'https://scontent-lhr8-1.cdninstagram.com/v/t51/photo.jpg?sig=1';
    const story = 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1&signature=x';
    await deliver(
      id,
      igInbound([
        igFrom({ message: { mid: 'ig_img', attachments: [{ type: 'image', payload: { url: photo } }] } }),
        igFrom({ message: { mid: 'ig_story', text: 'Love this!', reply_to: { story: { url: story, id: '1799' } } } }),
        igFrom({ message: { mid: 'ig_mention', attachments: [{ type: 'story_mention', payload: { url: story } }] } }),
        igFrom({ message: { mid: 'ig_share', attachments: [{ type: 'share', payload: { url: 'https://www.instagram.com/p/abc/' } }] } }),
        igFrom({ message: { mid: 'ig_once', attachments: [{ type: 'ephemeral', payload: {} }] } }),
        igFrom({ message: { mid: 'ig_story', is_deleted: true } }),
        igFrom({ message: { mid: 'ig_odd', is_unsupported: true } }),
        igFrom({ reaction: { mid: 'ig_story', action: 'react', reaction: 'love', emoji: '❤️' } }),
      ]),
    );
    const conversation = (await inbox())[0]!;
    const messages = await thread(conversation.id);
    expect(messages.map((m) => [m.content, m.messenger])).toEqual([
      ['', { media: 'pending' }],
      [`Love this!\n${story}`, { unsupported: 'story_reply' }],
      [story, { unsupported: 'story_mention' }],
      ['https://www.instagram.com/p/abc/', { unsupported: 'share' }],
      ['', { unsupported: 'ephemeral' }],
      ['', { unsupported: 'unsent' }],
      ['', { unsupported: 'unsupported' }],
      ['❤️', { unsupported: 'reaction' }],
    ]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    // Instagram's CDN sends a request with no User-Agent to an "unsupported browser" page.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) =>
      new Headers(init?.headers).get('user-agent') ? new Response(png, { headers: { 'content-type': 'image/png' } }) : new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    );
    await runMessengerMediaJob(queued.find((j) => j.type === 'messenger.media')!, withKey);
    expect((await thread(conversation.id))[0]).toMatchObject({ type: 'image', attachments: [{ contentType: 'image/png' }] });
  });

  it('drops what is for another account, from the account itself, or while Instagram is off', async () => {
    const { id } = await connectInstagram();
    await deliver(id, igInbound([igText('ig_1', 'Hello')], '17841400000000099'));
    await deliver(id, igInbound([{ sender: { id: IG_ACCOUNT }, recipient: { id: IG_ACCOUNT }, message: { mid: 'ig_2', text: 'x' } }]));
    await deliver(id, igInbound([igFrom({ message: { mid: 'ig_3', text: 'Mine', is_echo: true } }, IG_ACCOUNT)]));
    fakeMeta();
    await call('PUT', PATH, { token: tokens.boss, body: { pageId: KEYS.pageId, instagram: false } });
    vi.restoreAllMocks();
    await deliver(id, igInbound([igText('ig_4', 'Hello')]));
    expect(await count('messages')).toBe(0);
    expect(await count('contacts')).toBe(0);
  });

  it('is in the contact export under instagram, not messenger', async () => {
    const { id } = await connectInstagram();
    await deliver(id, igInbound([igText('ig_1', 'Hello')]));
    const contactId = (await inbox())[0]!.contactId;
    await env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_boss', 'work_1', 'user_boss', 'owner', 'active', 1, 1)`).run();
    const exported = (await (await call('GET', `/api/v1/workspaces/work_1/contacts/${contactId}/export`, { token: tokens.boss })).json()) as { messenger: unknown; instagram: unknown; conversations: { channel: string }[] };
    expect(exported.messenger).toEqual([]);
    expect(exported.instagram).toEqual([{ accountId: IG_ACCOUNT, igsid: IGSID, firstSeenAt: expect.any(String) }]);
    expect(exported.conversations).toMatchObject([{ channel: 'instagram' }]);
  });
});

describe('replying on Instagram (ADR-0028 step 3)', () => {
  beforeEach(() => {
    queued.length = 0;
  });

  function fakeSend(options: { refuse?: number; subcode?: number } = {}) {
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    let n = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEYS.accessToken}`);
      sent.push({ path: url.pathname, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (options.refuse) return Response.json({ error: { code: options.refuse, error_subcode: options.subcode, message: 'Refused' } }, { status: 400 });
      return Response.json({ recipient_id: IGSID, message_id: `ig_out${++n}` });
    });
    return sent;
  }
  async function customerWrote(): Promise<{ connectionId: string; conversationId: string }> {
    const { id } = await connectInstagram();
    await deliver(id, igInbound([igText('ig_in1', 'Do you ship to Spain?')]));
    return { connectionId: id, conversationId: (await inbox())[0]!.id };
  }
  const reply = (conversationId: string, body: object) =>
    call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, { token: tokens.lead, body: { clientMessageId: crypto.randomUUID(), ...body }, testEnv: catching });
  const latest = async (conversationId: string) => (await thread(conversationId)).at(-1)!;
  const sendJobs = () => queued.filter((j) => j.type === 'messenger.send');
  const igEcho = (mid: string, words: string, extra: Record<string, unknown> = {}): Event => ({
    sender: { id: IG_ACCOUNT },
    recipient: { id: IGSID },
    timestamp: Date.now(),
    message: { mid, is_echo: true, text: words, ...extra },
  });

  it("sends a reply to the customer's Instagram-scoped ID with the Page's token, and marks it read when they read it", async () => {
    const { connectionId, conversationId } = await customerWrote();
    const conversation = (await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}`, { token: tokens.lead })).json()) as { messengerWindowEndsAt: string };
    expect(Date.parse(conversation.messengerWindowEndsAt)).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const created = (await (await reply(conversationId, { type: 'text', content: 'Yes, in 3 days.' })).json()) as Msg;
    expect(created.messenger).toEqual({ delivery: 'sending' });
    const sent = fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect(sent).toEqual([
      { path: `/v26.0/${KEYS.pageId}/messages`, body: { recipient: { id: IGSID }, messaging_type: 'RESPONSE', message: { text: 'Yes, in 3 days.', metadata: `openchat:${created.id}` } } },
    ]);
    vi.restoreAllMocks();
    const mine = async () => (await thread(conversationId)).find((m) => m.id === created.id)!.messenger;
    expect(await mine()).toEqual({ delivery: 'sent' });
    // A read from before it was sent changes nothing; Instagram's read names a message and has no watermark.
    await deliver(connectionId, igInbound([igFrom({ timestamp: 1000, read: { mid: 'ig_in1' } })]));
    expect(await mine()).toEqual({ delivery: 'sent' });
    await deliver(connectionId, igInbound([igFrom({ timestamp: Date.now() + 60_000, read: { mid: 'ig_out1' } })]));
    expect(await mine()).toEqual({ delivery: 'read' });
  });

  it("shows a reply sent from the Instagram app as sent from Instagram, but not the echo of OpenChat's own", async () => {
    const { connectionId, conversationId } = await customerWrote();
    const created = (await (await reply(conversationId, { type: 'text', content: 'From OpenChat' })).json()) as Msg;
    fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    vi.restoreAllMocks();
    queued.length = 0;
    await deliver(
      connectionId,
      igInbound([
        igEcho('ig_out1', 'From OpenChat', { metadata: `openchat:${created.id}` }),
        igEcho('ig_out1', 'From OpenChat'),
        igEcho('ig_app1', 'Typed in Instagram'),
        igEcho('ig_app2', '', { attachments: [{ type: 'image', payload: { url: 'https://scontent.cdninstagram.com/x.jpg' } }] }),
        igEcho('ig_app1', '', { is_deleted: true }),
      ]),
    );
    expect((await thread(conversationId)).map((m) => [m.content, m.sender.type, m.messenger])).toEqual([
      ['Do you ship to Spain?', 'visitor', undefined],
      ['From OpenChat', 'member', { delivery: 'sent' }],
      ['Typed in Instagram', 'system', { echo: true }],
      ['', 'system', { echo: true, unsupported: 'image' }],
    ]);
    expect(sendJobs()).toHaveLength(0);
  });

  it("sends a long reply in parts of at most 1,000 bytes, whatever the script", async () => {
    const { conversationId } = await customerWrote();
    const words = '你好世界 '.repeat(150).trim();
    await reply(conversationId, { type: 'text', content: words });
    const sent = fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    const texts = sent.map((s) => (s.body as { message: { text: string } }).message.text);
    expect(texts.length).toBeGreaterThan(1);
    for (const text of texts) expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(1000);
    expect(texts.join(' ')).toBe(words);
    // Never inside an emoji, which is two UTF-16 units.
    expect(replyParts('😀'.repeat(300), [], 1000, (t) => new TextEncoder().encode(t).length).map((p) => (p.kind === 'text' ? p.body.length : 0))).toEqual([500, 100]);
  });

  it('refuses a reply after the window with its own code, fails on Meta saying so, and on Instagram being turned off', async () => {
    const { conversationId } = await customerWrote();
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now() - 25 * 3600_000).run();
    expect(await code(await reply(conversationId, { type: 'text', content: 'Late' }))).toBe('instagram_window_closed');
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now()).run();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    fakeSend({ refuse: 10, subcode: 2534022 });
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'failed', error: { reason: 'window_closed' } });
    vi.restoreAllMocks();
    await reply(conversationId, { type: 'text', content: 'Hello again' });
    await env.DB.prepare(`UPDATE messenger_connections SET instagram_enabled = 0`).run();
    await runMessengerSendJob(sendJobs()[1]!, withKey);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'failed', error: { reason: 'not_connected' } });
    const retry = await call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages/${(await latest(conversationId)).id}/messenger-retry`, { token: tokens.lead, testEnv: catching });
    expect(retry.status).toBe(200);
  });
});

describe('replying on Messenger (ADR-0027 step 3)', () => {
  beforeEach(() => {
    queued.length = 0;
  });

  /** Meta's Send API. Each request is kept, without its token; `refuse` answers with an error code. */
  function fakeSend(options: { refuse?: number; subcode?: number; status?: number } = {}) {
    const sent: { path: string; body: Record<string, unknown> | string }[] = [];
    let n = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEYS.accessToken}`);
      const body =
        init?.body instanceof FormData
          ? `upload ${(init.body.get('filedata') as File).name} ${(JSON.parse(String(init.body.get('message'))) as { attachment: { type: string } }).attachment.type} ${String(init.body.get('recipient'))}`
          : (JSON.parse(String(init?.body)) as Record<string, unknown>);
      sent.push({ path: url.pathname, body });
      if (options.refuse) return Response.json({ error: { code: options.refuse, error_subcode: options.subcode, message: 'Refused' } }, { status: options.status ?? 400 });
      return Response.json({ recipient_id: PSID, message_id: `m_out${++n}` });
    });
    return sent;
  }

  const page = (events: Event[]) => inbound(events);
  const echo = (mid: string, words: string, extra: Record<string, unknown> = {}): Event => ({
    sender: { id: KEYS.pageId },
    recipient: { id: PSID },
    timestamp: Date.now(),
    message: { mid, is_echo: true, app_id: 263902037430900, text: words, ...extra },
  });

  async function customerWrote(): Promise<{ connectionId: string; conversationId: string }> {
    const { id } = await connect();
    await deliver(id, inbound([text('m_in1', 'Is my order on its way?')]));
    return { connectionId: id, conversationId: (await inbox())[0]!.id };
  }
  const reply = (conversationId: string, body: object) =>
    call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, { token: tokens.lead, body: { clientMessageId: crypto.randomUUID(), ...body }, testEnv: catching });
  const latest = async (conversationId: string) => (await thread(conversationId)).at(-1)!;
  const sendJobs = () => queued.filter((j) => j.type === 'messenger.send');

  it("sends a reply to the customer's page-scoped ID, and follows deliveries and reads forward only", async () => {
    const { connectionId, conversationId } = await customerWrote();
    const conversation = (await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}`, { token: tokens.lead })).json()) as { messengerWindowEndsAt: string };
    expect(Date.parse(conversation.messengerWindowEndsAt)).toBeGreaterThan(Date.now() + 23 * 3600_000);

    const response = await reply(conversationId, { type: 'text', content: 'Yes, tomorrow.' });
    expect(response.status).toBe(201);
    const created = (await response.json()) as Msg;
    expect(created.messenger).toEqual({ delivery: 'sending' });
    // A note is never sent.
    expect((await reply(conversationId, { type: 'internal_note', content: 'Checked the courier' })).status).toBe(201);
    expect(sendJobs()).toHaveLength(1);

    const sent = fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect(sent).toEqual([
      { path: `/v26.0/${KEYS.pageId}/messages`, body: { recipient: { id: PSID }, messaging_type: 'RESPONSE', message: { text: 'Yes, tomorrow.', metadata: `openchat:${created.id}` } } },
    ]);
    const mine = async () => (await thread(conversationId)).find((m) => m.id === created.id)!.messenger;
    expect(await mine()).toEqual({ delivery: 'sent' });
    // The queue may run it again: nothing more goes.
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect(sent).toHaveLength(1);
    vi.restoreAllMocks();

    const later = Date.now() + 60_000;
    // A delivery by message ID, then a read by watermark. A read from before it was sent changes nothing.
    await deliver(connectionId, page([from({ read: { watermark: 1000 } })]));
    expect(await mine()).toEqual({ delivery: 'sent' });
    await deliver(connectionId, page([from({ delivery: { mids: ['m_out1'], watermark: 1000 } })]));
    expect(await mine()).toEqual({ delivery: 'delivered' });
    await deliver(connectionId, page([from({ read: { watermark: later } })]));
    expect(await mine()).toEqual({ delivery: 'read' });
    // Late, out of order: ignored.
    await deliver(connectionId, page([from({ delivery: { mids: ['m_out1'], watermark: later } })]));
    expect(await mine()).toEqual({ delivery: 'read' });
  });

  it("marks a reply read by Meta's read at the moment Meta took it, before Meta answered", async () => {
    const { connectionId, conversationId } = await customerWrote();
    const created = (await (await reply(conversationId, { type: 'text', content: 'Read me' })).json()) as Msg;
    let stamped = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      // Meta stamps the message, then answers a little later.
      stamped = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ recipient_id: PSID, message_id: 'm_read1' });
    });
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    vi.restoreAllMocks();
    // Meta's read names the last message read by its own time, with no message ID.
    await deliver(connectionId, page([from({ read: { watermark: stamped } })]));
    expect((await thread(conversationId)).find((m) => m.id === created.id)!.messenger).toEqual({ delivery: 'read' });
  });

  it("shows a reply typed in Meta's own inbox as sent from Messenger, but not the echo of OpenChat's own", async () => {
    const { connectionId, conversationId } = await customerWrote();
    const created = (await (await reply(conversationId, { type: 'text', content: 'From OpenChat' })).json()) as Msg;
    fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    vi.restoreAllMocks();
    queued.length = 0;

    await deliver(
      connectionId,
      page([
        // OpenChat's own reply, by its metadata, and by its message ID should the metadata be lost.
        echo('m_out1', 'From OpenChat', { metadata: `openchat:${created.id}` }),
        echo('m_out1', 'From OpenChat'),
        echo('m_meta1', 'Typed in Business Suite'),
        echo('m_meta2', '', { attachments: [{ type: 'image', payload: { url: 'https://scontent.xx.fbcdn.net/x.jpg' } }] }),
      ]),
    );
    await deliver(connectionId, page([echo('m_meta1', 'Typed in Business Suite')]));
    const messages = await thread(conversationId);
    expect(messages.map((m) => [m.content, m.sender.type, m.messenger])).toEqual([
      ['Is my order on its way?', 'visitor', undefined],
      ['From OpenChat', 'member', { delivery: 'sent' }],
      ['Typed in Business Suite', 'system', { echo: true }],
      ['', 'system', { echo: true, unsupported: 'image' }],
    ]);
    // An echo is no reply of OpenChat's: nothing is sent, and the conversation stays as it was.
    expect(queued.filter((j) => j.type === 'messenger.send')).toHaveLength(0);
    expect(await env.DB.prepare(`SELECT status, next_automation_at AS next FROM conversations`).first()).toEqual({ status: 'open', next: null });
  });

  it('refuses a reply once 24 hours have passed since the customer wrote, but takes a note', async () => {
    const { conversationId } = await customerWrote();
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now() - 25 * 3600_000).run();
    const refused = await reply(conversationId, { type: 'text', content: 'Sorry for the wait' });
    expect(refused.status).toBe(409);
    expect(await code(refused)).toBe('messenger_window_closed');
    expect((await reply(conversationId, { type: 'internal_note', content: 'Too late to reply' })).status).toBe(201);
    expect(sendJobs()).toHaveLength(0);
  });

  it('fails a reply whose window closed before it was sent, without asking Meta, and says why when Meta does', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now() - 25 * 3600_000).run();
    const sent = fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect(sent).toHaveLength(0);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'failed', error: { reason: 'window_closed' } });
    vi.restoreAllMocks();

    // Meta's clock may disagree with OpenChat's: its own refusal says the same.
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now()).run();
    await reply(conversationId, { type: 'text', content: 'Hello again' });
    fakeSend({ refuse: 10, subcode: 2018278 });
    await runMessengerSendJob(sendJobs()[1]!, withKey);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'failed', error: { reason: 'window_closed' } });
  });

  it('says why Meta refused a reply, and sends it again on Try again', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Your parcel is here' });
    fakeSend({ refuse: 551 });
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    const failed = await latest(conversationId);
    expect(failed.messenger).toEqual({ delivery: 'failed', error: { reason: 'meta', code: 551 } });
    vi.restoreAllMocks();

    const retry = (id: string) => call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages/${id}/messenger-retry`, { token: tokens.lead, testEnv: catching });
    const again = await retry(failed.id);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Msg).messenger).toEqual({ delivery: 'sending' });
    expect(await code(await retry(failed.id))).toBe('not_failed');
    expect(sendJobs()).toHaveLength(2);
    expect(sendJobs()[1]!.idempotencyKey).not.toBe(sendJobs()[0]!.idempotencyKey);

    const sent = fakeSend();
    await runMessengerSendJob(sendJobs()[1]!, withKey);
    expect(sent).toHaveLength(1);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'sent' });
  });

  it('retries while Meta is busy, and gives up with a reason when the queue does', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'One moment' });
    fakeSend({ refuse: 613, status: 400 });
    await expect(runMessengerSendJob(sendJobs()[0]!, withKey)).rejects.toMatchObject({ code: 'messenger_unavailable' });
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'sending' });
    await giveUpMessengerJob(sendJobs()[0]!, withKey);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'failed', error: { reason: 'unavailable' } });
  });

  it("sends a long reply in Messenger's parts and its files after it", async () => {
    const { conversationId } = await customerWrote();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await env.ATTACHMENTS.put('w/work_1/test/photo', png);
    await env.DB.prepare(
      `INSERT INTO attachments (id, workspace_id, conversation_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
       VALUES ('att_photo', 'work_1', ?1, 'w/work_1/test/photo', 'label.png', 'image/png', ?2, 'ready', 'member', 'mem_lead', ?3)`,
    )
      .bind(conversationId, png.byteLength, Date.now())
      .run();
    const words = `${'word '.repeat(500)}`.trim();
    expect((await reply(conversationId, { type: 'text', content: words, attachmentIds: ['att_photo'] })).status).toBe(201);
    const sent = fakeSend();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect(sent.map((s) => (typeof s.body === 'string' ? s.body : 'text'))).toEqual(['text', 'text', `upload label.png image {"id":"${PSID}"}`]);
    expect(((sent[0]!.body as { message: { text: string } }).message.text.length)).toBeLessThanOrEqual(2000);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'sent' });
    expect(await count('messenger_sent')).toBe(3);
    expect(replyParts(`${'a'.repeat(1900)} ${'b'.repeat(200)}`, [], 2000).map((p) => (p.kind === 'text' ? p.body.length : 0))).toEqual([1900, 200]);
  });

  it('fails when the Page is no longer connected', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    await env.DB.prepare(`UPDATE messenger_connections SET enabled = 0`).run();
    await runMessengerSendJob(sendJobs()[0]!, withKey);
    expect((await latest(conversationId)).messenger).toEqual({ delivery: 'failed', error: { reason: 'not_connected' } });
  });
  /** Runs the rules' and flows' jobs caught so far, and those they queue (ADR-0042 step 3). */
  async function runFlows() {
    for (let round = 0; round < 10; round++) {
      const due = queued.filter((j) => j.type === AUTOMATION_RUN_JOB || j.type === FLOW_RUN_JOB);
      if (due.length === 0) return;
      queued.splice(0, queued.length, ...queued.filter((j) => !due.includes(j)));
      for (const job of due) await (job.type === FLOW_RUN_JOB ? runFlowJob(job, catching) : runAutomationJob(job, catching));
    }
  }
  async function flowStartedBy(choices: { id: string; label: string }[]) {
    await env.DB.batch(['flow_run_steps', 'flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    const steps = [
      { id: 'which', parent: null, type: 'question', content: 'What can we help with?', choices },
      { id: 'second-words', parent: { stepId: 'which', branch: choices[1]!.id }, type: 'message', content: 'Tell us what went wrong.' },
    ];
    const flow = (await (await call('POST', '/api/v1/workspaces/work_1/flows', { token: tokens.lead, body: { name: 'Welcome', steps } })).json()) as { id: string };
    const rule = await call('POST', '/api/v1/workspaces/work_1/automation-rules', { token: tokens.lead, body: { name: 'Start', trigger: 'conversation_started', conditions: [], actions: [{ type: 'start_flow', flowId: flow.id }] } });
    expect(rule.status, await rule.clone().text()).toBe(201);
  }

  it("asks a flow's question with quick replies, and follows the one tapped (ADR-0042 step 3)", async () => {
    await flowStartedBy([{ id: 'sales', label: 'Sales' }, { id: 'support', label: 'Support' }]);
    const { connectionId, conversationId } = await customerWrote();
    await runFlows();
    const question = await latest(conversationId);
    const sent = fakeSend();
    for (const job of sendJobs()) await runMessengerSendJob(job, withKey);
    expect(sent.at(-1)!.body).toEqual({
      recipient: { id: PSID },
      messaging_type: 'RESPONSE',
      message: {
        text: 'What can we help with?',
        metadata: `openchat:${question.id}`,
        quick_replies: [{ content_type: 'text', title: 'Sales', payload: 'flow:sales' }, { content_type: 'text', title: 'Support', payload: 'flow:support' }],
      },
    });
    vi.restoreAllMocks();

    await deliver(connectionId, inbound([from({ message: { mid: 'm_tap', text: 'Support', quick_reply: { payload: 'flow:support' } } })]));
    await runFlows();
    expect((await thread(conversationId)).map((m) => m.content).slice(-2)).toEqual(['Support', 'Tell us what went wrong.']);
  });

  it('numbers the choices when a label is too long for a quick reply, and takes the number back', async () => {
    await flowStartedBy([{ id: 'order', label: 'Something about an order I placed' }, { id: 'elsewise', label: 'Something else entirely' }]);
    const { connectionId, conversationId } = await customerWrote();
    await runFlows();
    const sent = fakeSend();
    for (const job of sendJobs()) await runMessengerSendJob(job, withKey);
    const message = (sent.at(-1)!.body as { message: { text: string; quick_replies?: unknown } }).message;
    expect(message.text).toBe('What can we help with?\n\n1. Something about an order I placed\n2. Something else entirely\n\nReply with a number, or the words.');
    expect(message.quick_replies).toBeUndefined();
    vi.restoreAllMocks();

    await deliver(connectionId, inbound([text('m_two', '2')]));
    await runFlows();
    expect((await thread(conversationId)).at(-1)!.content).toBe('Tell us what went wrong.');
  });
});
