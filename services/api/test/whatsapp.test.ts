import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { mediaKind, replyParts } from '@openchat/core';
import { automationFacts, openDatabase } from '@openchat/database';
import { AUTOMATION_RUN_JOB, doAutomationAction, runAutomationJob } from '../src/automation';
import { FLOW_RUN_JOB, runFlowJob } from '../src/flows';
import { giveUpWhatsAppJob, runWhatsAppMediaJob, runWhatsAppSendJob } from '../src/whatsapp';
import type { JobEnvelope } from '@openchat/shared';

const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';
const DATA_ENCRYPTION_KEY = JSON.stringify({ active: generateDataKey(1) });
const withKey = { ...env, DATA_ENCRYPTION_KEY } as unknown as Env;
const PATH = '/api/v1/admin/workspaces/work_1/websites/site_1/whatsapp';
const KEYS = { phoneNumberId: '1065550001', businessAccountId: '2045550002', accessToken: 'EAAG-first-token', appSecret: 'first-app-secret' };

let counter = 0;
async function call(method: string, path: string, options: { token?: string | undefined; body?: unknown; raw?: string; headers?: Record<string, string>; testEnv?: Env } = {}) {
  const headers: Record<string, string> = { 'cf-connecting-ip': `203.0.113.${++counter % 250}`, ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body }) }), options.testEnv ?? withKey, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const code = async (response: Response) => ((await response.json()) as { code: string }).code;

/** Meta's Graph API, as far as connecting needs it. Records each call, without its token. */
function fakeMeta(options: { tokenOk?: (token: string) => boolean; numbers?: string[] } = {}) {
  const calls: { method: string; path: string; token: string }[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'graph.facebook.com') return realFetch(input, init);
    const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const method = init?.method ?? 'GET';
    calls.push({ method, path: url.pathname, token });
    if (!(options.tokenOk ?? (() => true))(token)) return Response.json({ error: { code: 190, message: 'Invalid OAuth access token' } }, { status: 401 });
    const [, version, id, edge] = url.pathname.split('/');
    expect(version).toBe('v26.0');
    if (!edge) return Response.json({ display_phone_number: '+44 7700 900123', verified_name: 'Shop Ltd', id });
    if (edge === 'phone_numbers') return Response.json({ data: (options.numbers ?? [KEYS.phoneNumberId]).map((n) => ({ id: n })) });
    if (edge === 'subscribed_apps' && method === 'POST') return Response.json({ success: true });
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
  await env.DB.batch(['routing_rules', 'team_members', 'teams', 'audit_log', 'outbox', 'attachments', 'whatsapp_connections', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'auth_tokens', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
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

describe('connecting a WhatsApp number (ADR-0026)', () => {
  it('checks the keys with Meta, keeps them sealed, and never returns them', async () => {
    const calls = fakeMeta();
    const response = await call('PUT', PATH, { token: tokens.boss, body: KEYS });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(KEYS.accessToken);
    expect(text).not.toContain(KEYS.appSecret);
    const connection = JSON.parse(text) as Connection;
    expect(connection).toMatchObject({ phoneNumberId: KEYS.phoneNumberId, displayPhoneNumber: '+44 7700 900123', verifiedName: 'Shop Ltd', enabled: true });
    expect(connection.webhookUrl).toBe(`https://chat.example.com/api/v1/whatsapp/webhook/${connection.id}`);
    expect(connection.verifyToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /v26.0/${KEYS.phoneNumberId}`,
      `GET /v26.0/${KEYS.businessAccountId}/phone_numbers`,
      `POST /v26.0/${KEYS.businessAccountId}/subscribed_apps`,
    ]);
    expect(calls.every((c) => c.token === KEYS.accessToken)).toBe(true);

    const stored = await env.DB.prepare(`SELECT * FROM whatsapp_connections`).first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(KEYS.accessToken);
    expect(JSON.stringify(stored)).not.toContain(KEYS.appSecret);
    expect(JSON.stringify(stored)).not.toContain(connection.verifyToken);
    expect(stored).toMatchObject({ key_version: 1 });

    const read = (await (await call('GET', PATH, { token: tokens.boss })).json()) as Connection;
    expect(read).toEqual(connection);
    expect(await env.DB.prepare(`SELECT action FROM audit_log WHERE action LIKE 'whatsapp.%'`).first('action')).toBe('whatsapp.connected');
  });

  it('is for installation admins only, and 404 for anyone else', async () => {
    fakeMeta();
    expect((await call('PUT', PATH, { token: tokens.lead, body: KEYS })).status).toBe(404);
    expect((await call('GET', PATH, { token: tokens.lead })).status).toBe(404);
    expect((await call('GET', PATH)).status).toBe(401);
    // A website named under another workspace is not found.
    expect((await call('PUT', '/api/v1/admin/workspaces/work_1/websites/site_2/whatsapp', { token: tokens.boss, body: KEYS })).status).toBe(404);
  });

  it('keeps nothing when Meta refuses the keys', async () => {
    fakeMeta({ tokenOk: () => false });
    const refused = await call('PUT', PATH, { token: tokens.boss, body: KEYS });
    expect(refused.status).toBe(400);
    expect(await code(refused)).toBe('whatsapp_token_invalid');
    vi.restoreAllMocks();
    fakeMeta({ numbers: ['999'] });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: KEYS }))).toBe('whatsapp_number_not_in_account');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM whatsapp_connections`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log`).first('n')).toBe(0);
  });

  it('needs both keys to connect, and the installation to have DATA_ENCRYPTION_KEY', async () => {
    fakeMeta();
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { ...KEYS, appSecret: undefined } }))).toBe('whatsapp_keys_required');
    const withoutKey = await call('PUT', PATH, { token: tokens.boss, body: KEYS, testEnv: { ...env, DATA_ENCRYPTION_KEY: undefined } as unknown as Env });
    expect(withoutKey.status).toBe(400);
    expect(await code(withoutKey)).toBe('data_encryption_key_missing');
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { ...KEYS, phoneNumberId: '+44 7700' } }))).toBe('validation_failed');
  });

  it('changes without asking Meta when only `enabled` changes, and asks again for a new token', async () => {
    const first = await connect();
    const calls = fakeMeta({ tokenOk: (t) => t === 'EAAG-second-token' });
    const off = (await (await call('PUT', PATH, { token: tokens.boss, body: { phoneNumberId: KEYS.phoneNumberId, businessAccountId: KEYS.businessAccountId, enabled: false } })).json()) as Connection;
    expect(off).toMatchObject({ enabled: false, verifyToken: first.verifyToken });
    expect(calls).toHaveLength(0);
    const renewed = await call('PUT', PATH, { token: tokens.boss, body: { phoneNumberId: KEYS.phoneNumberId, businessAccountId: KEYS.businessAccountId, accessToken: 'EAAG-second-token' } });
    expect(renewed.status).toBe(200);
    expect(calls.every((c) => c.token === 'EAAG-second-token')).toBe(true);
    expect(((await renewed.json()) as Connection).verifyToken).toBe(first.verifyToken);
  });

  it('connects a number to one website at a time', async () => {
    await connect();
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_3', 'work_1', 'Blog', 'key_3', 1, 1)`).run();
    fakeMeta();
    const taken = await call('PUT', '/api/v1/admin/workspaces/work_1/websites/site_3/whatsapp', { token: tokens.boss, body: KEYS });
    expect(taken.status).toBe(409);
    expect(await code(taken)).toBe('whatsapp_number_taken');
  });

  it('disconnects, deleting the keys', async () => {
    await connect();
    expect((await call('DELETE', PATH, { token: tokens.boss })).status).toBe(204);
    expect((await call('GET', PATH, { token: tokens.boss })).status).toBe(404);
    expect((await call('DELETE', PATH, { token: tokens.boss })).status).toBe(404);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM whatsapp_connections`).first('n')).toBe(0);
  });
});

describe("Meta's webhook", () => {
  it("answers Meta's challenge only with the right verify token", async () => {
    const { id, verifyToken } = await connect();
    const hook = `/api/v1/whatsapp/webhook/${id}`;
    const good = await call('GET', `${hook}?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=1158201444`);
    expect(good.status).toBe(200);
    expect(await good.text()).toBe('1158201444');
    expect((await call('GET', `${hook}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status).toBe(403);
    expect((await call('GET', `${hook}?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=%3Cscript%3E`)).status).toBe(400);
    expect((await call('GET', `${hook}?hub.mode=unsubscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status).toBe(403);
    expect((await call('GET', `/api/v1/whatsapp/webhook/wac_none?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status).toBe(404);
  });

  it('accepts a body signed with the app secret, and nothing else', async () => {
    const { id } = await connect();
    const hook = `/api/v1/whatsapp/webhook/${id}`;
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    expect((await call('POST', hook, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(200);
    expect((await call('POST', hook, { raw: body, headers: { 'x-hub-signature-256': await signature('another-secret', body) } })).status).toBe(403);
    expect((await call('POST', hook, { raw: `${body} `, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(403);
    expect((await call('POST', hook, { raw: body })).status).toBe(403);
    expect((await call('POST', '/api/v1/whatsapp/webhook/wac_none', { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(404);
  });

  it('answers 404 while the connection is turned off', async () => {
    const { id } = await connect();
    fakeMeta();
    await call('PUT', PATH, { token: tokens.boss, body: { phoneNumberId: KEYS.phoneNumberId, businessAccountId: KEYS.businessAccountId, enabled: false } });
    const body = '{}';
    expect((await call('POST', `/api/v1/whatsapp/webhook/${id}`, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) } })).status).toBe(404);
  });
});

// ---------- Receiving (step 2) ----------

const CUSTOMER = { profile: { name: 'Ana' }, wa_id: '447700900456', user_id: 'GB.1ab2' };
const inbound = (messages: object[], options: { contacts?: object[]; phoneNumberId?: string } = {}) =>
  JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: KEYS.businessAccountId,
        changes: [
          {
            field: 'messages',
            value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '447700900123', phone_number_id: options.phoneNumberId ?? KEYS.phoneNumberId }, contacts: options.contacts ?? [CUSTOMER], messages },
          },
        ],
      },
    ],
  });
const textMessage = (id: string, body: string) => ({ from: CUSTOMER.wa_id, from_user_id: CUSTOMER.user_id, id, timestamp: '1764500000', type: 'text', text: { body } });

/** Jobs the webhook queues, caught rather than run. */
const queued: JobEnvelope[] = [];
const catching = { ...withKey, JOBS_QUEUE: { send: async (job: JobEnvelope) => void queued.push(job), sendBatch: async (jobs: { body: JobEnvelope }[]) => void queued.push(...jobs.map((j) => j.body)) } } as unknown as Env;

async function deliver(connectionId: string, body: string) {
  const response = await call('POST', `/api/v1/whatsapp/webhook/${connectionId}`, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) }, testEnv: catching });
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
  sender: { type: string; displayName: string | null };
  attachments: { filename: string; contentType: string; size: number }[];
  whatsapp?: { media?: string; unsupported?: string; delivery?: string; error?: { reason: string; code?: number } };
}
const inbox = async () => ((await (await call('GET', '/api/v1/workspaces/work_1/conversations?status=open', { token: tokens.lead })).json()) as { data: Row[] }).data;
const thread = async (conversationId: string) => ((await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, { token: tokens.lead })).json()) as { data: Msg[] }).data;

describe('receiving WhatsApp messages (ADR-0026 step 2)', () => {
  beforeEach(() => {
    queued.length = 0;
  });

  it('puts a message in the inbox, from a new contact, once however often Meta sends it', async () => {
    const { id } = await connect();
    const body = inbound([textMessage('wamid.1', 'Do you ship to Spain?')]);
    await deliver(id, body);
    await deliver(id, body);
    const [conversation, ...others] = await inbox();
    expect(others).toEqual([]);
    expect(conversation).toMatchObject({ channel: 'whatsapp', contactName: 'Ana', status: 'open' });
    const [message] = await thread(conversation!.id);
    expect(message).toMatchObject({ type: 'text', content: 'Do you ship to Spain?', sender: { type: 'visitor', displayName: 'Ana' } });
    expect(message!.whatsapp).toBeUndefined();
    expect(await env.DB.prepare(`SELECT phone FROM contacts WHERE id = ?1`).bind(conversation!.contactId).first('phone')).toBe('+447700900456');
    expect(await env.DB.prepare(`SELECT user_id AS userId, wa_id AS waId FROM whatsapp_identities`).all()).toMatchObject({ results: [{ userId: 'GB.1ab2', waId: '447700900456' }] });
    // Email follow-ups do not apply: the customer gets replies on WhatsApp.
    expect(await env.DB.prepare(`SELECT next_automation_at FROM conversations`).first('next_automation_at')).toBeNull();
    // Not before replies can reach the customer (step 3).
    expect(queued.map((job) => job.type)).toEqual([]);

    await deliver(id, inbound([textMessage('wamid.2', 'Thanks')]));
    expect((await thread(conversation!.id)).map((m) => m.content)).toEqual(['Do you ship to Spain?', 'Thanks']);
  });

  it('drops what a blocked person writes, in a conversation they have and in a new one, and takes it again once unblocked (ADR-0045)', async () => {
    const connection = await connect();
    await deliver(connection.id, inbound([textMessage('wamid.1', 'Hi')]));
    const [conversation] = await inbox();
    const contactId = (await env.DB.prepare(`SELECT contact_id FROM conversations WHERE id = ?1`).bind(conversation!.id).first<string>('contact_id'))!;
    const setBlocked = async (blocked: boolean) => expect((await call('PUT', `/api/v1/workspaces/work_1/contacts/${contactId}/block`, { token: tokens.lead, body: { blocked } })).status).toBe(200);
    await setBlocked(true);
    await deliver(connection.id, inbound([textMessage('wamid.2', 'Buy this')]));
    expect(await thread(conversation!.id)).toHaveLength(1);
    // Resolved, so that the next would start a conversation.
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    await deliver(connection.id, inbound([textMessage('wamid.3', 'Buy that')]));
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversations`).first<number>('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<number>('n')).toBe(1);
    await setBlocked(false);
    await deliver(connection.id, inbound([textMessage('wamid.3', 'Buy that')]));
    expect((await inbox()).map((row) => row.id)).not.toContain(conversation!.id);
    expect(await inbox()).toHaveLength(1);
  });

  it('puts a new conversation in a team by its channel, once (ADR-0031 step 2)', async () => {
    const { id } = await connect();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_web', 'work_1', 'Web', 1, 1), ('team_wa', 'work_1', 'WhatsApp', 1, 1)`),
      env.DB.prepare(`INSERT INTO routing_rules (id, workspace_id, position, channel, team_id, created_at) VALUES ('rrul_0', 'work_1', 0, 'web', 'team_web', 1), ('rrul_1', 'work_1', 1, 'whatsapp', 'team_wa', 1)`),
    ]);
    await deliver(id, inbound([textMessage('wamid.1', 'Hello')]));
    expect(await env.DB.prepare(`SELECT team_id FROM conversations`).first('team_id')).toBe('team_wa');
    // The next message neither routes it again nor counts as a new conversation.
    await env.DB.prepare(`UPDATE conversations SET team_id = NULL`).run();
    await deliver(id, inbound([textMessage('wamid.2', 'Still there?')]));
    expect(await env.DB.prepare(`SELECT team_id FROM conversations`).first('team_id')).toBeNull();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE topic = 'conversation.created'`).first('n')).toBe(1);
  });

  it('starts a new conversation once the last is resolved, and does not reopen it for a repeat', async () => {
    const { id } = await connect();
    await deliver(id, inbound([textMessage('wamid.1', 'Hello')]));
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    await deliver(id, inbound([textMessage('wamid.1', 'Hello')]));
    expect(await inbox()).toEqual([]);
    await deliver(id, inbound([textMessage('wamid.2', 'Me again')]));
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect((await thread(rows[0]!.id)).map((m) => m.content)).toEqual(['Me again']);
    expect(await env.DB.prepare(`SELECT COUNT(DISTINCT contact_id) AS n FROM conversations`).first('n')).toBe(1);
  });

  it('knows a customer by their user ID when Meta leaves out the phone number', async () => {
    const { id } = await connect();
    await deliver(id, inbound([textMessage('wamid.1', 'One')]));
    const hidden = { from_user_id: CUSTOMER.user_id, id: 'wamid.2', timestamp: '1764500001', type: 'text', text: { body: 'Two' } };
    await deliver(id, inbound([hidden], { contacts: [{ profile: { name: 'Ana' }, user_id: CUSTOMER.user_id }] }));
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect((await thread(rows[0]!.id)).map((m) => m.content)).toEqual(['One', 'Two']);
  });

  it('follows a change of number', async () => {
    const { id } = await connect();
    await deliver(id, inbound([textMessage('wamid.1', 'One')]));
    const change = { from: CUSTOMER.wa_id, id: 'wamid.sys', timestamp: '1764500002', type: 'system', system: { body: 'Ana changed her number', wa_id: '447700900999', type: 'user_changed_number' } };
    await deliver(id, inbound([change]));
    expect(await env.DB.prepare(`SELECT wa_id FROM whatsapp_identities`).first('wa_id')).toBe('447700900999');
    expect(await env.DB.prepare(`SELECT phone FROM contacts`).first('phone')).toBe('+447700900999');
    expect((await thread((await inbox())[0]!.id)).map((m) => m.content)).toEqual(['One']);
  });

  it('fetches a file from Meta into storage, and attaches it to the message with its caption', async () => {
    const { id } = await connect();
    await deliver(id, inbound([{ from: CUSTOMER.wa_id, id: 'wamid.img', timestamp: '1764500003', type: 'image', image: { id: '9988', mime_type: 'image/png', caption: 'This one' } }]));
    const conversation = (await inbox())[0]!;
    let [message] = await thread(conversation.id);
    expect(message).toMatchObject({ type: 'text', content: 'This one', attachments: [], whatsapp: { media: 'pending' } });
    expect(queued).toEqual([expect.objectContaining({ type: 'whatsapp.media', workspaceId: 'work_1', payload: { messageId: message!.id } })]);

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const seen: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seen.push(`${url.hostname}${url.pathname} ${new Headers(init?.headers).get('authorization')}`);
      if (url.hostname === 'graph.facebook.com') return Response.json({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=9988', mime_type: 'image/png', file_size: png.byteLength, id: '9988' });
      return new Response(png, { headers: { 'content-type': 'image/png', 'content-length': String(png.byteLength) } });
    });
    await runWhatsAppMediaJob(queued[0]!, withKey);
    expect(seen).toEqual([`graph.facebook.com/v26.0/9988 Bearer ${KEYS.accessToken}`, `lookaside.fbsbx.com/whatsapp_business/attachments/ Bearer ${KEYS.accessToken}`]);
    [message] = await thread(conversation.id);
    expect(message).toMatchObject({ type: 'image', content: 'This one', attachments: [{ filename: 'photo.png', contentType: 'image/png', size: png.byteLength }] });
    expect(message!.whatsapp).toBeUndefined();
    const key = await env.DB.prepare(`SELECT storage_key FROM attachments`).first<string>('storage_key');
    expect(new Uint8Array(await (await env.ATTACHMENTS.get(key!))!.arrayBuffer())).toEqual(png);
    // Run again, as a queue may: nothing more.
    await runWhatsAppMediaJob(queued[0]!, withKey);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM attachments`).first('n')).toBe(1);
  });

  it('says so when a file cannot be kept, and what it cannot show', async () => {
    const { id } = await connect();
    await deliver(
      id,
      inbound([
        { from: CUSTOMER.wa_id, id: 'wamid.doc', timestamp: '1', type: 'document', document: { id: '7766', mime_type: 'application/msword', filename: 'order.doc' } },
        { from: CUSTOMER.wa_id, id: 'wamid.loc', timestamp: '2', type: 'location', location: { latitude: 51.5, longitude: -0.12, name: 'Shop', address: '1 High St' } },
        { from: CUSTOMER.wa_id, id: 'wamid.ord', timestamp: '3', type: 'order', order: { catalog_id: '1' } },
      ]),
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'graph.facebook.com') return Response.json({ url: 'https://lookaside.fbsbx.com/x', mime_type: 'application/msword', file_size: 10, id: '7766' });
      return new Response(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4, 5, 6]));
    });
    await runWhatsAppMediaJob(queued[0]!, withKey);
    const messages = await thread((await inbox())[0]!.id);
    expect(messages.map((m) => [m.type, m.content.split('\n')[0], m.whatsapp])).toEqual([
      ['text', '', { media: 'failed' }],
      ['text', '📍 Shop', undefined],
      ['text', '', { unsupported: 'order' }],
    ]);
    expect(messages[1]!.content).toContain('https://www.openstreetmap.org/?mlat=51.5&mlon=-0.12');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM attachments`).first('n')).toBe(0);
  });

  it('stores nothing for a number that is not connected, or another app', async () => {
    const { id } = await connect();
    await deliver(id, inbound([textMessage('wamid.1', 'Hello')], { phoneNumberId: '1065550999' }));
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM contacts`).first('n')).toBe(0);
  });

  it('goes with its contact, as erasure and retention do', async () => {
    const { id } = await connect();
    await deliver(id, inbound([textMessage('wamid.1', 'Hello')]));
    await env.DB.prepare(`DELETE FROM contacts`).run();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM whatsapp_identities`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversations`).first('n')).toBe(0);
  });
});

describe('a new conversation the installation refuses', () => {
  const refuser = { ...catching, WHATSAPP_REFUSED_REPLY: 'We cannot take new conversations right now.' } as unknown as Env;
  const sendTo = async (connectionId: string, body: string, testEnv: Env) => {
    const response = await call('POST', `/api/v1/whatsapp/webhook/${connectionId}`, { raw: body, headers: { 'x-hub-signature-256': await signature(KEYS.appSecret, body) }, testEnv });
    expect(response.status).toBe(200);
  };
  beforeEach(async () => {
    // As OpenChat Cloud's free allowance does, past its limit.
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM job_receipts`),
      env.DB.prepare(`CREATE TRIGGER test_refuse_whatsapp BEFORE INSERT ON conversations WHEN NEW.channel = 'whatsapp' BEGIN SELECT RAISE(IGNORE); END`),
    ]);
  });
  afterEach(async () => {
    await env.DB.prepare(`DROP TRIGGER IF EXISTS test_refuse_whatsapp`).run();
  });

  it('tells the customer once a day when the installation says what to tell them, and keeps no number for it', async () => {
    const { id } = await connect();
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEYS.accessToken}`);
      sent.push({ path: url.pathname, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.notice' }] });
    });
    await sendTo(id, inbound([textMessage('wamid.1', 'Hello?')]), refuser);
    await sendTo(id, inbound([textMessage('wamid.2', 'Anyone there?')]), refuser);
    expect(await inbox()).toEqual([]);
    expect(sent).toEqual([
      { path: `/v26.0/${KEYS.phoneNumberId}/messages`, body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: CUSTOMER.wa_id, type: 'text', text: { body: 'We cannot take new conversations right now.' } } },
    ]);
    const receipts = JSON.stringify((await env.DB.prepare(`SELECT * FROM job_receipts`).all()).results);
    expect(receipts).toContain('whatsapp.refused_reply:');
    expect(receipts).not.toContain(CUSTOMER.wa_id);
  });

  it('tells them nothing without that setting', async () => {
    const { id } = await connect();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await sendTo(id, inbound([textMessage('wamid.1', 'Hello?')]), catching);
    expect(await inbox()).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('replying on WhatsApp (ADR-0026 step 3)', () => {
  beforeEach(() => {
    queued.length = 0;
  });

  /** Meta's send and upload endpoints. Each request is kept, without its token; `refuse` answers with an error code. */
  function fakeSend(options: { refuse?: number; status?: number } = {}) {
    const sent: { path: string; body: Record<string, unknown> | string }[] = [];
    let n = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEYS.accessToken}`);
      const body = init?.body instanceof FormData ? `upload ${(init.body.get('file') as File).name} ${init.body.get('type')}` : (JSON.parse(String(init?.body)) as Record<string, unknown>);
      sent.push({ path: url.pathname, body });
      if (options.refuse) return Response.json({ error: { code: options.refuse, message: 'Refused' } }, { status: options.status ?? 400 });
      if (url.pathname.endsWith('/media')) return Response.json({ id: `media-${++n}` });
      return Response.json({ messaging_product: 'whatsapp', messages: [{ id: `wamid.out${++n}` }] });
    });
    return sent;
  }

  const statuses = (items: object[]) =>
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: KEYS.businessAccountId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: KEYS.phoneNumberId }, statuses: items } }] }],
    });

  async function customerWrote(): Promise<{ connectionId: string; conversationId: string }> {
    const { id } = await connect();
    await deliver(id, inbound([textMessage('wamid.in1', 'Is my order on its way?')]));
    return { connectionId: id, conversationId: (await inbox())[0]!.id };
  }
  const reply = (conversationId: string, body: object) => call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, { token: tokens.lead, body: { clientMessageId: crypto.randomUUID(), ...body }, testEnv: catching });
  const latest = async (conversationId: string) => (await thread(conversationId)).at(-1)!;
  const sendJobs = () => queued.filter((j) => j.type === 'whatsapp.send');

  it('sends a reply to the customer, and follows Meta\'s statuses forward only', async () => {
    const { connectionId, conversationId } = await customerWrote();
    const conversation = (await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}`, { token: tokens.lead })).json()) as { whatsappWindowEndsAt: string };
    expect(Date.parse(conversation.whatsappWindowEndsAt)).toBeGreaterThan(Date.now() + 23 * 3600_000);

    const response = await reply(conversationId, { type: 'text', content: 'Yes, tomorrow.' });
    expect(response.status).toBe(201);
    expect(((await response.json()) as Msg).whatsapp).toEqual({ delivery: 'sending' });
    // A note is never sent.
    expect((await reply(conversationId, { type: 'internal_note', content: 'Checked the courier' })).status).toBe(201);
    expect(sendJobs()).toHaveLength(1);

    const sent = fakeSend();
    await runWhatsAppSendJob(sendJobs()[0]!, withKey);
    expect(sent).toEqual([
      { path: `/v26.0/${KEYS.phoneNumberId}/messages`, body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: CUSTOMER.wa_id, type: 'text', text: { body: 'Yes, tomorrow.', preview_url: true } } },
    ]);
    const message = (await thread(conversationId)).find((m) => m.content === 'Yes, tomorrow.')!;
    expect(message.whatsapp).toEqual({ delivery: 'sent' });
    // The queue may run it again: nothing more goes.
    await runWhatsAppSendJob(sendJobs()[0]!, withKey);
    expect(sent).toHaveLength(1);

    vi.restoreAllMocks();
    await deliver(connectionId, statuses([{ id: 'wamid.out1', status: 'delivered', timestamp: '1', recipient_id: CUSTOMER.wa_id }]));
    expect((await thread(conversationId)).find((m) => m.id === message.id)!.whatsapp).toEqual({ delivery: 'delivered' });
    // Late, out of order: ignored. Then read.
    await deliver(connectionId, statuses([{ id: 'wamid.out1', status: 'sent' }, { id: 'wamid.out1', status: 'read' }, { id: 'wamid.unknown', status: 'read' }]));
    expect((await thread(conversationId)).find((m) => m.id === message.id)!.whatsapp).toEqual({ delivery: 'read' });
  });

  it('refuses a reply once 24 hours have passed since the customer wrote, but takes a note', async () => {
    const { conversationId } = await customerWrote();
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now() - 25 * 3600_000).run();
    const refused = await reply(conversationId, { type: 'text', content: 'Sorry for the wait' });
    expect(refused.status).toBe(409);
    expect(await code(refused)).toBe('whatsapp_window_closed');
    expect((await reply(conversationId, { type: 'internal_note', content: 'Too late to reply' })).status).toBe(201);
    expect(sendJobs()).toHaveLength(0);
  });

  it('fails a reply whose window closed before it was sent, without asking Meta', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?1`).bind(Date.now() - 25 * 3600_000).run();
    const sent = fakeSend();
    await runWhatsAppSendJob(sendJobs()[0]!, withKey);
    expect(sent).toHaveLength(0);
    expect((await latest(conversationId)).whatsapp).toEqual({ delivery: 'failed', error: { reason: 'window_closed' } });
  });

  it('says why Meta refused a reply, and sends it again on Try again', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Your parcel is here' });
    fakeSend({ refuse: 131026 });
    await runWhatsAppSendJob(sendJobs()[0]!, withKey);
    const failed = await latest(conversationId);
    expect(failed.whatsapp).toEqual({ delivery: 'failed', error: { reason: 'meta', code: 131026 } });
    vi.restoreAllMocks();

    const retry = (id: string) => call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages/${id}/whatsapp-retry`, { token: tokens.lead, testEnv: catching });
    const again = await retry(failed.id);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Msg).whatsapp).toEqual({ delivery: 'sending' });
    // Not twice, and not for a message that has not failed.
    expect(await code(await retry(failed.id))).toBe('not_failed');
    expect(sendJobs()).toHaveLength(2);
    expect(sendJobs()[1]!.idempotencyKey).not.toBe(sendJobs()[0]!.idempotencyKey);

    const sent = fakeSend();
    await runWhatsAppSendJob(sendJobs()[1]!, withKey);
    expect(sent).toHaveLength(1);
    expect((await latest(conversationId)).whatsapp).toEqual({ delivery: 'sent' });
  });

  it('retries while Meta is busy, and gives up with a reason when the queue does', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'One moment' });
    fakeSend({ refuse: 130429, status: 429 });
    await expect(runWhatsAppSendJob(sendJobs()[0]!, withKey)).rejects.toMatchObject({ code: 'whatsapp_unavailable' });
    expect((await latest(conversationId)).whatsapp).toEqual({ delivery: 'sending' });
    await giveUpWhatsAppJob(sendJobs()[0]!, withKey);
    expect((await latest(conversationId)).whatsapp).toEqual({ delivery: 'failed', error: { reason: 'unavailable' } });
  });

  it('sends a long reply in parts and its files after it, and is failed by any part that fails', async () => {
    const { connectionId, conversationId } = await customerWrote();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await env.ATTACHMENTS.put('w/work_1/test/photo', png);
    await env.DB.prepare(
      `INSERT INTO attachments (id, workspace_id, conversation_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
       VALUES ('att_photo', 'work_1', ?1, 'w/work_1/test/photo', 'label.png', 'image/png', ?2, 'ready', 'member', 'mem_lead', ?3)`,
    )
      .bind(conversationId, png.byteLength, Date.now())
      .run();
    const words = `${'word '.repeat(1000)}`.trim();
    expect((await reply(conversationId, { type: 'text', content: words, attachmentIds: ['att_photo'] })).status).toBe(201);
    const sent = fakeSend();
    await runWhatsAppSendJob(sendJobs()[0]!, withKey);
    expect(sent.map((s) => (typeof s.body === 'string' ? s.body : s.body.type))).toEqual(['text', 'text', 'upload label.png image/png', 'image']);
    expect((sent[0]!.body as { text: { body: string } }).text.body.length).toBeLessThanOrEqual(4096);
    expect(sent[3]!.body).toMatchObject({ type: 'image', image: { id: 'media-3' } });
    vi.restoreAllMocks();
    // The second part never reached them.
    await deliver(connectionId, statuses([{ id: 'wamid.out1', status: 'delivered' }, { id: 'wamid.out2', status: 'failed', errors: [{ code: 131026, title: 'Message undeliverable' }] }]));
    expect((await latest(conversationId)).whatsapp).toEqual({ delivery: 'failed', error: { reason: 'meta', code: 131026 } });
  });

  it('splits text near the limit at a space, and picks how a file goes', () => {
    const parts = replyParts(`${'a'.repeat(4000)} ${'b'.repeat(200)}`, []);
    expect(parts.map((p) => (p.kind === 'text' ? p.body.length : 0))).toEqual([4000, 200]);
    expect(replyParts('   ', [])).toEqual([]);
    expect(mediaKind({ contentType: 'image/png', size: 1000 })).toBe('image');
    expect(mediaKind({ contentType: 'image/png', size: 6 * 1024 * 1024 })).toBe('document');
    expect(mediaKind({ contentType: 'image/webp', size: 1000 })).toBe('document');
    expect(mediaKind({ contentType: 'application/pdf', size: 1000 })).toBe('document');
  });

  it('fails when the number is no longer connected', async () => {
    const { conversationId } = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    await env.DB.prepare(`UPDATE whatsapp_connections SET enabled = 0`).run();
    await runWhatsAppSendJob(sendJobs()[0]!, withKey);
    expect((await latest(conversationId)).whatsapp).toEqual({ delivery: 'failed', error: { reason: 'not_connected' } });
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

  it("asks a flow's question with WhatsApp's reply buttons, and follows the one tapped (ADR-0042 step 3)", async () => {
    await env.DB.batch(['flow_run_steps', 'flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    const steps = [
      { id: 'which', parent: null, type: 'question', content: 'What can we help with?', choices: [{ id: 'sales', label: 'Sales' }, { id: 'support', label: 'Support' }] },
      { id: 'sales-words', parent: { stepId: 'which', branch: 'sales' }, type: 'message', content: 'Our sales team will be with you.' },
      { id: 'support-words', parent: { stepId: 'which', branch: 'support' }, type: 'message', content: 'Tell us what went wrong.' },
    ];
    const flow = (await (await call('POST', '/api/v1/workspaces/work_1/flows', { token: tokens.lead, body: { name: 'Welcome', steps } })).json()) as { id: string };
    const rule = await call('POST', '/api/v1/workspaces/work_1/automation-rules', { token: tokens.lead, body: { name: 'Start', trigger: 'conversation_started', conditions: [], actions: [{ type: 'start_flow', flowId: flow.id }] } });
    expect(rule.status, await rule.clone().text()).toBe(201);

    const { connectionId, conversationId } = await customerWrote();
    await runFlows();
    const question = await latest(conversationId);
    expect(question).toMatchObject({ content: 'What can we help with?', whatsapp: { delivery: 'sending' } });

    const sent = fakeSend();
    for (const job of sendJobs()) await runWhatsAppSendJob(job, withKey);
    expect(sent.at(-1)!.body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: CUSTOMER.wa_id,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: 'What can we help with?' },
        action: { buttons: [{ type: 'reply', reply: { id: 'flow:sales', title: 'Sales' } }, { type: 'reply', reply: { id: 'flow:support', title: 'Support' } }] },
      },
    });
    vi.restoreAllMocks();

    // The customer taps Support: WhatsApp sends its title, which the flow takes as the button.
    queued.length = 0;
    const tap = { from: CUSTOMER.wa_id, from_user_id: CUSTOMER.user_id, id: 'wamid.tap', timestamp: '1764500100', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'flow:support', title: 'Support' } } };
    await deliver(connectionId, inbound([tap]));
    await runFlows();
    expect((await thread(conversationId)).map((m) => m.content).slice(-2)).toEqual(['Support', 'Tell us what went wrong.']);
    expect(await env.DB.prepare(`SELECT choice_id AS c FROM flow_run_steps WHERE step_id = 'which'`).first('c')).toBe('support');
  });

  it('starts no flow once WhatsApp\'s 24 hours have passed (ADR-0042 step 3)', async () => {
    await env.DB.batch(['flow_run_steps', 'flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    const flow = (await (await call('POST', '/api/v1/workspaces/work_1/flows', { token: tokens.lead, body: { name: 'Later', steps: [{ id: 'hi', parent: null, type: 'message', content: 'Hi' }] } })).json()) as { id: string };
    const { conversationId } = await customerWrote();
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?2 WHERE id = ?1`).bind(conversationId, Date.now() - 2 * 86_400_000).run();
    await env.DB.prepare(`UPDATE messages SET created_at = ?2 WHERE conversation_id = ?1`).bind(conversationId, Date.now() - 2 * 86_400_000).run();
    const db = openDatabase(env.DB);
    const facts = (await automationFacts(db, 'work_1', conversationId))!;
    const actor = { workspaceId: 'work_1', conversationId, ruleId: 'arule_test', ruleName: 'Test' };
    const outcome = await doAutomationAction(catching, db, actor, { type: 'start_flow', flowId: flow.id }, { clientMessageId: 'test', authorMemberId: null, facts, triggerKey: 'late', changed: [], freed: new Set() });
    expect(outcome).toBe('whatsapp_window_closed');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM flow_runs WHERE conversation_id = ?1`).bind(conversationId).first('n')).toBe(0);
  });
});
