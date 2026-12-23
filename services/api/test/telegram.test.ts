import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import type { JobEnvelope } from '@openchat/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { giveUpTelegramJob, runTelegramMediaJob, runTelegramSendJob } from '../src/telegram';
import { AUTOMATION_RUN_JOB, runAutomationJob } from '../src/automation';
import { FLOW_RUN_JOB, runFlowJob } from '../src/flows';

const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';
const DATA_ENCRYPTION_KEY = JSON.stringify({ active: generateDataKey(1) });
const withKey = { ...env, DATA_ENCRYPTION_KEY } as unknown as Env;
const PATH = '/api/v1/admin/workspaces/work_1/websites/site_1/telegram';
const BOT_ID = '7700000001';
const TOKEN = `${BOT_ID}:AAH-telegram-secret-part-0123456789abcd`;
const NEW_TOKEN = `${BOT_ID}:AAH-telegram-secret-part-rotated-98765`;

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

interface FakeOptions {
  tokens?: string[];
  webhook?: string;
  setWebhook?: 'ok' | 'refuse';
  file?: { path: string | null; bytes?: Uint8Array; status?: number; getFile?: number };
  me?: Record<string, unknown>;
  /** How sendMessage, sendPhoto and sendDocument answer: they take it, or refuse with Telegram's code. */
  send?: { code: number; description: string; retryAfter?: number };
}

/** Telegram's Bot API, as far as connecting and fetching files need it. Records each call, with the token it used. */
function fakeTelegram(options: FakeOptions = {}) {
  const calls: { method: string; token: string; params: Record<string, unknown> }[] = [];
  const state = { webhook: options.webhook ?? '' };
  const valid = options.tokens ?? [TOKEN, NEW_TOKEN];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'api.telegram.org') return realFetch(input, init);
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
    if (file) {
      calls.push({ method: 'download', token: file[1]!, params: { path: file[2] } });
      return new Response(options.file?.bytes ?? new Uint8Array(), { status: options.file?.status ?? 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    const [, bot, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
    const token = bot ?? '';
    const form = init?.body instanceof FormData ? init.body : null;
    const upload = form ? ([...form.entries()].find(([, v]) => typeof v !== 'string') as [string, File] | undefined) : undefined;
    const params = form
      ? { chat_id: form.get('chat_id'), ...(upload ? { [upload[0]]: `${upload[1].name} ${upload[1].type} ${upload[1].size}` } : {}) }
      : (JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
    calls.push({ method: method ?? '?', token, params });
    if (!valid.includes(token)) return Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 });
    if (method === 'getMe') return Response.json({ ok: true, result: options.me ?? { id: Number(BOT_ID), is_bot: true, first_name: 'Shop', last_name: 'Help', username: 'shop_help_bot' } });
    if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: state.webhook, pending_update_count: 2, has_custom_certificate: false } });
    if (method === 'setWebhook') {
      if (options.setWebhook === 'refuse') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: bad webhook' }, { status: 400 });
      state.webhook = String(params.url);
      return Response.json({ ok: true, result: true });
    }
    if (method === 'deleteWebhook') {
      state.webhook = '';
      return Response.json({ ok: true, result: true });
    }
    if (method === 'getFile') {
      if (options.file?.getFile) return Response.json({ ok: false, error_code: options.file.getFile, description: 'Bad Request: file is too big' }, { status: options.file.getFile });
      return Response.json({ ok: true, result: { file_id: params.file_id, file_path: options.file?.path ?? null } });
    }
    if (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendDocument') {
      const refuse = options.send;
      if (refuse) return Response.json({ ok: false, error_code: refuse.code, description: refuse.description, ...(refuse.retryAfter ? { parameters: { retry_after: refuse.retryAfter } } : {}) }, { status: refuse.code });
      return Response.json({ ok: true, result: { message_id: 900 + calls.length, chat: { id: params.chat_id }, date: 1765800000 } });
    }
    return Response.json({ ok: false, error_code: 404, description: 'Not Found' }, { status: 404 });
  });
  return { calls, state };
}

const tokens: Record<string, string> = {};
let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

beforeEach(async () => {
  await env.DB.batch(
    ['audit_log', 'outbox', 'telegram_sent', 'attachments', 'messages', 'conversations', 'telegram_identities', 'telegram_connections', 'routing_rules', 'teams', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'auth_tokens', 'workspaces', 'users', 'installation'].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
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
  botId: string;
  botUsername: string;
  botName: string | null;
  link: string;
  enabled: boolean;
  webhook: { connected: boolean; pendingUpdates: number; lastErrorAt: string | null } | null;
}

/** Connects the bot, and returns the connection with the secret Telegram was given. */
async function connect(): Promise<Connection & { secret: string }> {
  const fake = fakeTelegram();
  const response = await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN } });
  expect(response.status).toBe(200);
  const secret = String(fake.calls.find((c) => c.method === 'setWebhook')!.params.secret_token);
  vi.restoreAllMocks();
  return { ...((await response.json()) as Connection), secret };
}

describe('connecting a Telegram bot (ADR-0036)', () => {
  it('checks the token with Telegram, sets the webhook with a secret, keeps both sealed and never returns them', async () => {
    const { calls } = fakeTelegram();
    const response = await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN } });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(TOKEN);
    const connection = JSON.parse(text) as Connection;
    expect(connection).toMatchObject({ botId: BOT_ID, botUsername: 'shop_help_bot', botName: 'Shop Help', link: 'https://t.me/shop_help_bot', enabled: true, webhook: { connected: true, pendingUpdates: 2, lastErrorAt: null } });
    expect(connection.id).toMatch(/^tgc_/);
    expect(calls.map((c) => c.method)).toEqual(['getMe', 'getWebhookInfo', 'setWebhook', 'getWebhookInfo']);
    const set = calls[2]!.params;
    expect(set).toMatchObject({ url: `https://chat.example.com/api/v1/telegram/webhook/${connection.id}`, allowed_updates: ['message', 'edited_message', 'message_reaction', 'my_chat_member'] });
    expect(String(set.secret_token)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(text).not.toContain(String(set.secret_token));
    expect(calls.every((c) => c.token === TOKEN)).toBe(true);

    const stored = await env.DB.prepare(`SELECT * FROM telegram_connections`).first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(TOKEN.split(':')[1]);
    expect(JSON.stringify(stored)).not.toContain(String(set.secret_token));
    expect(stored).toMatchObject({ bot_id: BOT_ID, key_version: 1 });
    expect(await env.DB.prepare(`SELECT action FROM audit_log WHERE action LIKE 'telegram.%'`).first('action')).toBe('telegram.connected');
  });

  it('is for installation admins only, and 404 for anyone else', async () => {
    fakeTelegram();
    expect((await call('PUT', PATH, { token: tokens.lead, body: { token: TOKEN } })).status).toBe(404);
    expect((await call('GET', PATH, { token: tokens.lead })).status).toBe(404);
    expect((await call('GET', PATH)).status).toBe(401);
    expect((await call('PUT', '/api/v1/admin/workspaces/work_1/websites/site_2/telegram', { token: tokens.boss, body: { token: TOKEN } })).status).toBe(404);
    expect((await call('GET', PATH, { token: tokens.boss })).status).toBe(404);
  });

  it('refuses a malformed token without asking Telegram, and one Telegram does not accept', async () => {
    const { calls } = fakeTelegram({ tokens: [] });
    const bad = await call('PUT', PATH, { token: tokens.boss, body: { token: 'not-a-token' } });
    expect(bad.status).toBe(400);
    expect(await code(bad)).toBe('validation_failed');
    expect(calls).toEqual([]);
    const refused = await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN } });
    expect(await code(refused)).toBe('telegram_token_invalid');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM telegram_connections`).first('n')).toBe(0);
  });

  it('refuses a token whose bot is not the one getMe names', async () => {
    fakeTelegram({ me: { id: 1234, is_bot: true, first_name: 'Other', username: 'other_bot' } });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN } }))).toBe('telegram_token_invalid');
  });

  it('asks before taking a webhook that points elsewhere, and takes it when told to', async () => {
    const { calls } = fakeTelegram({ webhook: 'https://bots.example.net/hook' });
    const refused = await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN } });
    expect(refused.status).toBe(409);
    const problem = (await refused.json()) as { code: string; detail?: string; message?: string };
    expect(problem.code).toBe('telegram_webhook_in_use');
    expect(JSON.stringify(problem)).toContain('bots.example.net');
    expect(calls.some((c) => c.method === 'setWebhook')).toBe(false);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM telegram_connections`).first('n')).toBe(0);
    const taken = await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN, replaceWebhook: true } });
    expect(taken.status).toBe(200);
  });

  it('keeps nothing when Telegram refuses the webhook', async () => {
    fakeTelegram({ setWebhook: 'refuse' });
    expect(await code(await call('PUT', PATH, { token: tokens.boss, body: { token: TOKEN } }))).toBe('telegram_refused');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM telegram_connections`).first('n')).toBe(0);
  });

  it('gives a bot to one website only', async () => {
    await connect();
    fakeTelegram();
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_3', 'work_1', 'Blog', 'key_3', 1, 1)`).run();
    const second = await call('PUT', '/api/v1/admin/workspaces/work_1/websites/site_3/telegram', { token: tokens.boss, body: { token: TOKEN, replaceWebhook: true } });
    expect(second.status).toBe(409);
    expect(await code(second)).toBe('telegram_bot_taken');
  });

  it('takes a new token for the same bot, refuses another bot, and turns the webhook off and on', async () => {
    const connection = await connect();
    const fake = fakeTelegram({ webhook: `https://chat.example.com/api/v1/telegram/webhook/${connection.id}` });
    const rotated = await call('PUT', PATH, { token: tokens.boss, body: { token: NEW_TOKEN } });
    expect(rotated.status).toBe(200);
    expect(fake.calls.filter((c) => c.method === 'setWebhook').map((c) => c.token)).toEqual([NEW_TOKEN]);
    expect(fake.calls.find((c) => c.method === 'setWebhook')!.params.secret_token).toBe(connection.secret);

    const other = await call('PUT', PATH, { token: tokens.boss, body: { token: '8800000002:AAH-telegram-secret-part-another-bot1' } });
    expect(other.status).toBe(400);
    expect(await code(other)).toBe('telegram_token_invalid');

    const off = await call('PUT', PATH, { token: tokens.boss, body: { enabled: false } });
    expect(((await off.json()) as Connection).webhook).toBeNull();
    expect(fake.state.webhook).toBe('');
    expect(fake.calls.at(-1)).toMatchObject({ method: 'deleteWebhook', token: NEW_TOKEN });
    const on = await call('PUT', PATH, { token: tokens.boss, body: { enabled: true } });
    expect(((await on.json()) as Connection).webhook?.connected).toBe(true);
  });

  it('says when the webhook was changed outside OpenChat', async () => {
    await connect();
    fakeTelegram({ webhook: 'https://bots.example.net/hook' });
    const read = (await (await call('GET', PATH, { token: tokens.boss })).json()) as Connection;
    expect(read.webhook).toMatchObject({ connected: false });
  });

  it('removes the webhook and the token on disconnect, even when Telegram does not answer', async () => {
    await connect();
    const { calls } = fakeTelegram();
    expect((await call('DELETE', PATH, { token: tokens.boss })).status).toBe(204);
    expect(calls.map((c) => c.method)).toEqual(['deleteWebhook']);
    await connect();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'));
    expect((await call('DELETE', PATH, { token: tokens.boss })).status).toBe(204);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM telegram_connections`).first('n')).toBe(0);
  });
});

// ---------- Receiving ----------

const USER = 5500000001;
type Json = Record<string, unknown>;
const sender = { id: USER, is_bot: false, first_name: 'Ana', last_name: 'Lima', username: 'ana_l', language_code: 'pt-br' };
const chat = { id: USER, type: 'private', first_name: 'Ana' };
let update = 1000;
const message = (id: number, fields: Json): Json => ({ update_id: ++update, message: { message_id: id, from: sender, chat, date: 1765800000, ...fields } });

const queued: JobEnvelope[] = [];
const catching = {
  ...withKey,
  JOBS_QUEUE: {
    send: async (job: JobEnvelope) => void queued.push(job),
    sendBatch: async (jobs: { body: JobEnvelope }[]) => void queued.push(...jobs.map((j) => j.body)),
  },
} as unknown as Env;

async function deliver(connection: { id: string; secret: string }, body: Json, secret = connection.secret) {
  return call('POST', `/api/v1/telegram/webhook/${connection.id}`, { raw: JSON.stringify(body), headers: { 'x-telegram-bot-api-secret-token': secret, 'content-type': 'application/json' }, testEnv: catching });
}

interface Row {
  id: string;
  channel: string;
  contactId: string;
  contactName: string | null;
  status: string;
  visitorLanguage?: string | null;
}
interface Msg {
  id: string;
  type: string;
  content: string;
  sender: { type: string };
  attachments: { filename: string; contentType: string; size: number }[];
  telegram?: { media?: string; unsupported?: string; edited?: true; reaction?: true; started?: true; start?: string; event?: string; delivery?: string; error?: { reason: string; code?: number; description?: string } };
}
const inbox = async () => ((await (await call('GET', '/api/v1/workspaces/work_1/conversations?status=open', { token: tokens.lead })).json()) as { data: Row[] }).data;
const thread = async (conversationId: string) => ((await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, { token: tokens.lead })).json()) as { data: Msg[] }).data;
const count = async (table: string) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n');

describe("Telegram's webhook (ADR-0036)", () => {
  beforeEach(() => {
    queued.length = 0;
  });

  it('accepts only the secret Telegram was given, and 404 for an unknown or turned-off connection', async () => {
    const connection = await connect();
    const body = message(1, { text: 'Hi' });
    expect((await deliver(connection, body, 'wrong')).status).toBe(403);
    expect((await call('POST', `/api/v1/telegram/webhook/${connection.id}`, { raw: JSON.stringify(body), testEnv: catching })).status).toBe(403);
    expect((await deliver({ id: 'tgc_nope', secret: connection.secret }, body)).status).toBe(404);
    expect(await count('messages')).toBe(0);
    fakeTelegram();
    await call('PUT', PATH, { token: tokens.boss, body: { enabled: false } });
    vi.restoreAllMocks();
    expect((await deliver(connection, body)).status).toBe(404);
  });

  it('puts a message in the inbox from a named contact with their language, once however often Telegram sends it', async () => {
    const connection = await connect();
    const body = message(1, { text: 'Olá, preciso de ajuda' });
    expect((await deliver(connection, body)).status).toBe(200);
    expect((await deliver(connection, body)).status).toBe(200);
    const rows = await inbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: 'telegram', contactName: 'Ana Lima' });
    const detail = (await (await call('GET', `/api/v1/workspaces/work_1/conversations/${rows[0]!.id}`, { token: tokens.lead })).json()) as Row;
    expect(detail.visitorLanguage).toBe('pt-BR');
    const messages = await thread(rows[0]!.id);
    expect(messages.map((m) => [m.sender.type, m.content])).toEqual([['visitor', 'Olá, preciso de ajuda']]);
    expect(await env.DB.prepare(`SELECT username FROM telegram_identities`).first('username')).toBe('ana_l');
  });

  it('drops what a blocked person writes, in a conversation they have and in a new one, and takes it again once unblocked (ADR-0045)', async () => {
    const connection = await connect();
    expect((await deliver(connection, message(1, { text: 'Hi' }))).status).toBe(200);
    const [conversation] = await inbox();
    const contactId = (await env.DB.prepare(`SELECT contact_id FROM conversations WHERE id = ?1`).bind(conversation!.id).first<string>('contact_id'))!;
    const setBlocked = async (blocked: boolean) => expect((await call('PUT', `/api/v1/workspaces/work_1/contacts/${contactId}/block`, { token: tokens.lead, body: { blocked } })).status).toBe(200);
    await setBlocked(true);
    expect((await deliver(connection, message(2, { text: 'Buy this' }))).status).toBe(200);
    expect(await thread(conversation!.id)).toHaveLength(1);
    // Resolved, so that the next would start a conversation.
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    expect((await deliver(connection, message(3, { text: 'Buy that' }))).status).toBe(200);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversations`).first<number>('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<number>('n')).toBe(1);
    await setBlocked(false);
    expect((await deliver(connection, message(3, { text: 'Buy that' }))).status).toBe(200);
    expect((await inbox()).map((row) => row.id)).not.toContain(conversation!.id);
    expect(await inbox()).toHaveLength(1);
  });

  it('opens the conversation quietly on Start, keeping the link payload', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { text: '/start pricing-page' }));
    const [row] = await inbox();
    const [first] = await thread(row!.id);
    expect(first).toMatchObject({ content: '', telegram: { started: true, start: 'pricing-page' } });
  });

  it('keeps an edit as a new line and the original as it was, and a reaction as its emoji', async () => {
    const connection = await connect();
    await deliver(connection, message(7, { text: 'Order 123' }));
    const edit = { update_id: ++update, edited_message: { message_id: 7, from: sender, chat, date: 1765800000, edit_date: 1765800100, text: 'Order 124' } };
    await deliver(connection, edit);
    await deliver(connection, edit);
    const reaction = { update_id: ++update, message_reaction: { chat, message_id: 7, user: sender, date: 1765800200, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } };
    await deliver(connection, reaction);
    // Adding a second emoji sends both: only the new one is a new line.
    await deliver(connection, { update_id: ++update, message_reaction: { ...reaction.message_reaction, old_reaction: [{ type: 'emoji', emoji: '👍' }], new_reaction: [{ type: 'emoji', emoji: '👍' }, { type: 'emoji', emoji: '🔥' }] } });
    const [row] = await inbox();
    const messages = await thread(row!.id);
    expect(messages.map((m) => [m.content, m.telegram ?? null])).toEqual([
      ['Order 123', null],
      ['Order 124', { edited: true }],
      ['👍', { reaction: true }],
      ['🔥', { reaction: true }],
    ]);
  });

  it('drops groups, channels and bots, and writes nothing for them', async () => {
    const connection = await connect();
    const group = { id: -100123, type: 'supergroup', title: 'Fans' };
    expect((await deliver(connection, { update_id: ++update, message: { message_id: 1, from: sender, chat: group, date: 1, text: 'hi all' } })).status).toBe(200);
    expect((await deliver(connection, { update_id: ++update, channel_post: { message_id: 2, chat: { id: -1009, type: 'channel' }, date: 1, text: 'news' } })).status).toBe(200);
    expect((await deliver(connection, message(3, { from: { ...sender, is_bot: true }, text: 'beep' }))).status).toBe(200);
    expect((await deliver(connection, { nonsense: true })).status).toBe(200);
    expect((await call('POST', `/api/v1/telegram/webhook/${connection.id}`, { raw: 'not json', headers: { 'x-telegram-bot-api-secret-token': connection.secret }, testEnv: catching })).status).toBe(200);
    expect(await count('messages')).toBe(0);
    expect(await count('contacts')).toBe(0);
  });

  it('says what it cannot show, keeps a shared own number, and shows an animated sticker as its emoji', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { location: { latitude: 1, longitude: 2 } }));
    await deliver(connection, message(2, { contact: { phone_number: '351912345678', first_name: 'Ana', user_id: USER } }));
    await deliver(connection, message(3, { sticker: { file_id: 'stk', file_unique_id: 'u', type: 'regular', width: 512, height: 512, is_animated: true, is_video: false, emoji: '😂' } }));
    await deliver(connection, message(4, { document: { file_id: 'big', file_unique_id: 'b', file_name: 'film.mp4', mime_type: 'video/mp4', file_size: 30 * 1024 * 1024 } }));
    const [row] = await inbox();
    const messages = await thread(row!.id);
    expect(messages.map((m) => [m.content, m.telegram])).toEqual([
      ['', { unsupported: 'location' }],
      ['', { unsupported: 'contact' }],
      ['😂', { unsupported: 'sticker' }],
      ['', { unsupported: 'large_file' }],
    ]);
    expect(await env.DB.prepare(`SELECT phone FROM contacts`).first('phone')).toBe('+351912345678');
    expect(queued).toEqual([]);
  });

  it('notes a block and an unblock in the conversation, without reopening it, and remembers it', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { text: 'Hello' }));
    const [row] = await inbox();
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    const change = (before: string, after: string, date: number) => ({ update_id: ++update, my_chat_member: { chat, from: sender, date, old_chat_member: { status: before, user: { id: 1 } }, new_chat_member: { status: after, user: { id: 1 } } } });
    await deliver(connection, change('member', 'kicked', 1765800300));
    await deliver(connection, change('member', 'kicked', 1765800300));
    expect(await env.DB.prepare(`SELECT blocked FROM telegram_identities`).first('blocked')).toBe(1);
    await deliver(connection, change('kicked', 'member', 1765800400));
    expect(await env.DB.prepare(`SELECT blocked FROM telegram_identities`).first('blocked')).toBe(0);
    expect(await env.DB.prepare(`SELECT status FROM conversations`).first('status')).toBe('resolved');
    const messages = await thread(row!.id);
    expect(messages.slice(1).map((m) => [m.sender.type, m.telegram?.event])).toEqual([
      ['system', 'blocked'],
      ['system', 'unblocked'],
    ]);
  });

  it('starts a new conversation once the last is resolved', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { text: 'First' }));
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    await deliver(connection, message(2, { text: 'Second' }));
    expect(await count('conversations')).toBe(2);
    expect(await count('contacts')).toBe(1);
  });

  it('routes a new conversation by its channel', async () => {
    const connection = await connect();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_tg', 'work_1', 'Telegram desk', 1, 1)`),
      env.DB.prepare(`INSERT INTO routing_rules (id, workspace_id, position, channel, team_id, created_at) VALUES ('rule_1', 'work_1', 0, 'telegram', 'team_tg', 1)`),
    ]);
    await deliver(connection, message(1, { text: 'Hello' }));
    expect(await env.DB.prepare(`SELECT team_id FROM conversations`).first('team_id')).toBe('team_tg');
  });

  it('is in the contact export, and goes with its contact', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { text: 'Hello' }));
    const contactId = (await inbox())[0]!.contactId;
    await env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_boss', 'work_1', 'user_boss', 'owner', 'active', 1, 1)`).run();
    const exported = (await (await call('GET', `/api/v1/workspaces/work_1/contacts/${contactId}/export`, { token: tokens.boss })).json()) as { telegram: unknown; conversations: { channel: string }[] };
    expect(exported.telegram).toEqual([{ botId: BOT_ID, userId: String(USER), username: 'ana_l', firstSeenAt: expect.any(String) }]);
    expect(exported.conversations).toMatchObject([{ channel: 'telegram' }]);
    await env.DB.prepare(`DELETE FROM contacts`).run();
    expect(await count('telegram_identities')).toBe(0);
    expect(await count('conversations')).toBe(0);
  });
});

describe('files from Telegram (ADR-0036)', () => {
  beforeEach(() => {
    queued.length = 0;
  });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  it('fetches the largest photo into R2 with the type the update gave, once, and never logs the token', async () => {
    const connection = await connect();
    const photo = [
      { file_id: 'small', file_unique_id: 's', width: 90, height: 90, file_size: 10 },
      { file_id: 'large', file_unique_id: 'l', width: 800, height: 800, file_size: 12 },
    ];
    await deliver(connection, message(1, { photo, caption: 'Broken' }));
    const job = queued.find((j) => j.type === 'telegram.media');
    expect(job).toBeDefined();
    const [row] = await inbox();
    expect((await thread(row!.id))[0]).toMatchObject({ content: 'Broken', telegram: { media: 'pending' } });

    const logs: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')));
    const { calls } = fakeTelegram({ file: { path: 'photos/file_1.jpg', bytes: png } });
    await runTelegramMediaJob(job!, withKey);
    expect(calls.map((c) => c.method)).toEqual(['getFile', 'download']);
    expect(calls[0]!.params.file_id).toBe('large');
    const [stored] = await thread(row!.id);
    // The bytes are a PNG, though Telegram said JPEG: the bytes are checked, and a mismatch is not kept.
    expect(stored).toMatchObject({ telegram: { media: 'failed' } });
    expect(logs.join('\n')).not.toContain(TOKEN.split(':')[1]);
  });

  it('attaches a document whose bytes match its type, and does it once', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { document: { file_id: 'doc', file_unique_id: 'd', file_name: 'screen.png', mime_type: 'image/png', file_size: 12 } }));
    const job = queued.find((j) => j.type === 'telegram.media')!;
    fakeTelegram({ file: { path: 'documents/file_2.png', bytes: png } });
    await runTelegramMediaJob(job, withKey);
    await runTelegramMediaJob(job, withKey);
    const [row] = await inbox();
    const [stored] = await thread(row!.id);
    expect(stored).toMatchObject({ type: 'image', attachments: [{ filename: 'screen.png', contentType: 'image/png', size: png.byteLength }] });
    expect(stored!.telegram).toBeUndefined();
    expect(await count('attachments')).toBe(1);
  });

  it('gives up at once on a file Telegram will not give, and when the queue gives up', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { voice: { file_id: 'v1', file_unique_id: 'v', duration: 3, mime_type: 'audio/ogg' } }));
    await deliver(connection, message(2, { voice: { file_id: 'v2', file_unique_id: 'w', duration: 3, mime_type: 'audio/ogg' } }));
    const [first, second] = queued.filter((j) => j.type === 'telegram.media');
    fakeTelegram({ file: { path: null, getFile: 400 } });
    await runTelegramMediaJob(first!, withKey);
    await giveUpTelegramJob(second!, withKey);
    const [row] = await inbox();
    expect((await thread(row!.id)).map((m) => m.telegram?.media)).toEqual(['failed', 'failed']);
  });

  it('retries while Telegram is unreachable', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { voice: { file_id: 'v1', file_unique_id: 'v', duration: 3, mime_type: 'audio/ogg' } }));
    const job = queued.find((j) => j.type === 'telegram.media')!;
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'));
    await expect(runTelegramMediaJob(job, withKey)).rejects.toMatchObject({ code: 'telegram_unavailable' });
  });
});

// ---------- Replying ----------

describe('replies on Telegram (ADR-0036 step 2)', () => {
  beforeEach(() => {
    queued.length = 0;
  });
  async function customerWrote(): Promise<string> {
    const connection = await connect();
    await deliver(connection, message(1, { text: 'Do you ship to Lisbon?' }));
    return (await inbox())[0]!.id;
  }
  const reply = (conversationId: string, body: object) =>
    call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages`, { token: tokens.lead, body: { clientMessageId: crypto.randomUUID(), ...body }, testEnv: catching });
  const latest = async (conversationId: string) => (await thread(conversationId)).at(-1)!;
  const sendJobs = () => queued.filter((j) => j.type === 'telegram.send');
  const retry = (conversationId: string, id: string) => call('POST', `/api/v1/workspaces/work_1/conversations/${conversationId}/messages/${id}/telegram-retry`, { token: tokens.lead, testEnv: catching });

  it("sends a reply as plain text to the customer's chat with the bot's token, once, and marks it sent", async () => {
    const conversationId = await customerWrote();
    const conversation = (await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}`, { token: tokens.lead })).json()) as { telegramBlocked?: boolean };
    expect(conversation.telegramBlocked).toBe(false);
    const created = (await (await reply(conversationId, { type: 'text', content: 'Yes, in *3* days.' })).json()) as Msg;
    expect(created.telegram).toEqual({ delivery: 'sending' });
    expect(sendJobs()).toHaveLength(1);
    const { calls } = fakeTelegram();
    await runTelegramSendJob(sendJobs()[0]!, withKey);
    await runTelegramSendJob(sendJobs()[0]!, withKey);
    expect(calls).toEqual([{ method: 'sendMessage', token: TOKEN, params: { chat_id: String(USER), text: 'Yes, in *3* days.', link_preview_options: { is_disabled: true } } }]);
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'sent' });
    expect(await env.DB.prepare(`SELECT telegram_id FROM telegram_sent`).first('telegram_id')).toBe(`${BOT_ID}:${USER}:901`);
  });

  it("splits a long reply at Telegram's 4,096 characters and sends its files after it, a photo as a photo", async () => {
    const conversationId = await customerWrote();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await env.ATTACHMENTS.put('w/work_1/test/photo', png);
    await env.ATTACHMENTS.put('w/work_1/test/doc', new TextEncoder().encode('%PDF-1.4'));
    await env.DB.prepare(
      `INSERT INTO attachments (id, workspace_id, conversation_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
       VALUES ('att_photo', 'work_1', ?1, 'w/work_1/test/photo', 'label.png', 'image/png', 12, 'ready', 'member', 'mem_lead', ?2),
              ('att_doc', 'work_1', ?1, 'w/work_1/test/doc', 'invoice.pdf', 'application/pdf', 8, 'ready', 'member', 'mem_lead', ?2 + 1)`,
    )
      .bind(conversationId, Date.now())
      .run();
    const words = 'word '.repeat(1000).trim();
    expect((await reply(conversationId, { type: 'text', content: words, attachmentIds: ['att_photo', 'att_doc'] })).status).toBe(201);
    const { calls } = fakeTelegram();
    await runTelegramSendJob(sendJobs()[0]!, withKey);
    expect(calls.map((c) => c.method)).toEqual(['sendMessage', 'sendMessage', 'sendPhoto', 'sendDocument']);
    expect(String(calls[0]!.params.text).length).toBeLessThanOrEqual(4096);
    expect(`${String(calls[0]!.params.text)} ${String(calls[1]!.params.text)}`).toBe(words);
    expect(calls[2]!.params).toEqual({ chat_id: String(USER), photo: 'label.png image/png 12' });
    expect(calls[3]!.params).toEqual({ chat_id: String(USER), document: 'invoice.pdf application/pdf 8' });
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'sent' });
    expect(await count('telegram_sent')).toBe(4);
  });

  it('says the customer blocked the bot, refuses replies while they have, and takes them again once they start it', async () => {
    const connection = await connect();
    await deliver(connection, message(1, { text: 'Hello' }));
    const conversationId = (await inbox())[0]!.id;
    await reply(conversationId, { type: 'text', content: 'Hi Ana' });
    fakeTelegram({ send: { code: 403, description: 'Forbidden: bot was blocked by the user' } });
    await runTelegramSendJob(sendJobs()[0]!, withKey);
    vi.restoreAllMocks();
    const failed = await latest(conversationId);
    expect(failed.telegram).toEqual({ delivery: 'failed', error: { reason: 'blocked' } });

    const change = (before: string, after: string, date: number) => ({ update_id: ++update, my_chat_member: { chat, from: sender, date, old_chat_member: { status: before, user: { id: 1 } }, new_chat_member: { status: after, user: { id: 1 } } } });
    await deliver(connection, change('member', 'kicked', 1765800300));
    const blocked = (await (await call('GET', `/api/v1/workspaces/work_1/conversations/${conversationId}`, { token: tokens.lead })).json()) as { telegramBlocked?: boolean };
    expect(blocked.telegramBlocked).toBe(true);
    const refused = await reply(conversationId, { type: 'text', content: 'Still there?' });
    expect(refused.status).toBe(409);
    expect(await code(refused)).toBe('telegram_blocked');
    expect(await code(await retry(conversationId, failed.id))).toBe('telegram_blocked');
    expect((await reply(conversationId, { type: 'internal_note', content: 'Blocked us' })).status).toBe(201);

    await deliver(connection, change('kicked', 'member', 1765800400));
    expect((await retry(conversationId, failed.id)).status).toBe(200);
    const { calls } = fakeTelegram();
    await runTelegramSendJob(sendJobs().at(-1)!, withKey);
    expect(calls.map((c) => c.method)).toEqual(['sendMessage']);
    expect((await thread(conversationId)).find((m) => m.id === failed.id)!.telegram).toEqual({ delivery: 'sent' });
  });

  it("fails a reply to a customer marked blocked without asking Telegram, and shows Telegram's own reason with Try again", async () => {
    const conversationId = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    await env.DB.prepare(`UPDATE telegram_identities SET blocked = 1`).run();
    const quiet = fakeTelegram();
    await runTelegramSendJob(sendJobs()[0]!, withKey);
    expect(quiet.calls).toHaveLength(0);
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'failed', error: { reason: 'blocked' } });
    vi.restoreAllMocks();
    await env.DB.prepare(`UPDATE telegram_identities SET blocked = 0`).run();

    await reply(conversationId, { type: 'text', content: 'Hello again' });
    fakeTelegram({ send: { code: 400, description: 'Bad Request: chat not found' } });
    await runTelegramSendJob(sendJobs()[1]!, withKey);
    vi.restoreAllMocks();
    const failed = await latest(conversationId);
    expect(failed.telegram).toEqual({ delivery: 'failed', error: { reason: 'telegram', code: 400, description: 'Bad Request: chat not found' } });
    const again = await retry(conversationId, failed.id);
    expect(((await again.json()) as Msg).telegram).toEqual({ delivery: 'sending' });
    expect(await code(await retry(conversationId, failed.id))).toBe('not_failed');
    expect(sendJobs()[2]!.idempotencyKey).not.toBe(sendJobs()[1]!.idempotencyKey);
    fakeTelegram();
    await runTelegramSendJob(sendJobs()[2]!, withKey);
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'sent' });
  });

  it("waits as long as Telegram asks when it is busy, and gives up with a reason when the queue does", async () => {
    const conversationId = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'One moment' });
    fakeTelegram({ send: { code: 429, description: 'Too Many Requests: retry after 7', retryAfter: 7 } });
    await expect(runTelegramSendJob(sendJobs()[0]!, withKey)).rejects.toMatchObject({ code: 'telegram_unavailable', retryAfterSeconds: 7 });
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'sending' });
    await giveUpTelegramJob(sendJobs()[0]!, withKey);
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'failed', error: { reason: 'unavailable' } });
  });

  it('fails when the bot is no longer connected', async () => {
    const conversationId = await customerWrote();
    await reply(conversationId, { type: 'text', content: 'Hello' });
    await env.DB.prepare(`UPDATE telegram_connections SET enabled = 0`).run();
    const { calls } = fakeTelegram();
    await runTelegramSendJob(sendJobs()[0]!, withKey);
    expect(calls).toHaveLength(0);
    expect((await latest(conversationId)).telegram).toEqual({ delivery: 'failed', error: { reason: 'not_connected' } });
  });

  it('keeps notes off Telegram, and the retry route for Telegram replies only', async () => {
    const conversationId = await customerWrote();
    const note = (await (await reply(conversationId, { type: 'internal_note', content: 'VIP' })).json()) as Msg;
    expect(note.telegram).toBeUndefined();
    expect(sendJobs()).toHaveLength(0);
    expect(await code(await retry(conversationId, note.id))).toBe('not_failed');
  });
  it("asks a flow's question with a keyboard under it, and takes the words a button sends (ADR-0042 step 3)", async () => {
    await env.DB.batch(['flow_run_steps', 'flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    const steps = [
      { id: 'which', parent: null, type: 'question', content: 'Where to?', choices: [{ id: 'pt', label: 'Portugal' }, { id: 'es', label: 'Spain' }] },
      { id: 'pt-words', parent: { stepId: 'which', branch: 'pt' }, type: 'message', content: 'Three days to Portugal.' },
    ];
    const flow = (await (await call('POST', '/api/v1/workspaces/work_1/flows', { token: tokens.lead, body: { name: 'Shipping', steps } })).json()) as { id: string };
    const rule = await call('POST', '/api/v1/workspaces/work_1/automation-rules', { token: tokens.lead, body: { name: 'Start', trigger: 'conversation_started', conditions: [], actions: [{ type: 'start_flow', flowId: flow.id }] } });
    expect(rule.status, await rule.clone().text()).toBe(201);

    const connection = await connect();
    await deliver(connection, message(1, { text: 'Do you ship to Lisbon?' }));
    const conversationId = (await inbox())[0]!.id;
    await runFlows();
    const { calls } = fakeTelegram();
    for (const job of sendJobs()) await runTelegramSendJob(job, withKey);
    expect(calls.at(-1)).toEqual({
      method: 'sendMessage',
      token: TOKEN,
      params: { chat_id: String(USER), text: 'Where to?', link_preview_options: { is_disabled: true }, reply_markup: { keyboard: [[{ text: 'Portugal' }], [{ text: 'Spain' }]], one_time_keyboard: true, resize_keyboard: true } },
    });
    vi.restoreAllMocks();

    await deliver(connection, message(2, { text: 'Portugal' }));
    await runFlows();
    expect((await thread(conversationId)).map((m) => m.content).slice(-2)).toEqual(['Portugal', 'Three days to Portugal.']);
  });

  /** Runs the rules' and flows' jobs caught so far, and those they queue. */
  async function runFlows() {
    for (let round = 0; round < 10; round++) {
      const due = queued.filter((j) => j.type === AUTOMATION_RUN_JOB || j.type === FLOW_RUN_JOB);
      if (due.length === 0) return;
      queued.splice(0, queued.length, ...queued.filter((j) => !due.includes(j)));
      for (const job of due) await (job.type === FLOW_RUN_JOB ? runFlowJob(job, catching) : runAutomationJob(job, catching));
    }
  }
});
