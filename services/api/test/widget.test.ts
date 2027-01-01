import { createVisitorConversation, markVisitorConversationRead, updateVisitorProfile } from '@openchat/core';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import type { EmailMessage } from '@openchat/email';
import { DEFAULT_ABUSE_LIMITS, readAbuseLimits, type JobEnvelope } from '@openchat/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleQueue } from '../src/background';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const testEnv = env as unknown as Env;

let counter = 0;
const nextIp = () => `203.0.113.${++counter}`;

interface Options {
  token?: string | undefined;
  body?: unknown;
  origin?: string | null;
  ip?: string;
  vars?: Env;
}
const call = (method: string, path: string, options: Options = {}) => {
  const origin = options.origin === undefined ? SITE : options.origin;
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': options.ip ?? nextIp(),
        ...(origin ? { origin } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    options.vars ?? testEnv,
    createExecutionContext(),
  );
};
const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;
const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

interface Session { visitorId: string; accessToken: string; refreshToken: string }
const session = async (websiteKey = 'key_shop', extra: Record<string, unknown> = {}, origin: string = SITE) => {
  const response = await call('POST', '/api/v1/widget/sessions', { body: { websiteKey, ...extra }, origin });
  expect(response.status).toBe(200);
  return json<Session>(response);
};
const start = async (token: string, clientMessageId = 'first-message', content = 'Hello') => {
  const response = await call('POST', '/api/v1/widget/conversations', { token, body: { clientMessageId, content } });
  expect(response.status).toBe(201);
  return json<{ id: string; status: string; lastSeq: number }>(response);
};
const messagesOf = async (token: string, conversationId: string, query = '') =>
  (await json<{ data: Record<string, unknown>[] }>(await call('GET', `/api/v1/widget/conversations/${conversationId}/messages${query}`, { token }))).data;

let hash = '';
let agent = '';
const agentCall = (method: string, path: string, body?: unknown) =>
  worker.fetch(
    new Request(`${ORIGIN}/api/v1/workspaces/work_1${path}`, {
      method,
      headers: { 'cf-connecting-ip': nextIp(), authorization: `Bearer ${agent}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    testEnv,
    createExecutionContext(),
  );

beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

beforeEach(async () => {
  await env.DB.batch(['routing_rules', 'team_members', 'teams', 'outbox', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_a', 'work_1', 'user_a', 'supervisor', 'active', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_1', 'work_1', 'Shop', 'key_shop', ?1, '{"welcomeMessage":"Hi"}', 1, 1)`).bind(JSON.stringify([SITE])),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES ('site_2', 'work_1', 'Blog', 'key_blog', ?1, 1, 1)`).bind(JSON.stringify(['https://blog.example'])),
  ]);
  const login = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() }, body: JSON.stringify({ email: 'agent@example.com', password: PASSWORD, clientType: 'mobile' }) }),
    testEnv,
    createExecutionContext(),
  );
  expect(login.status).toBe(200);
  agent = (await json<{ accessToken: string }>(login)).accessToken;
});

describe('sessions', () => {
  it('creates an anonymous visitor who is a new contact', async () => {
    const created = await session();
    expect(created.visitorId).toMatch(/^vis_/);
    expect(await count('contacts')).toBe(1);
    expect(await rows(`SELECT refresh_token_hash = '${created.refreshToken}' AS stored_plain FROM visitors`)).toEqual([{ stored_plain: 0 }]);
  });

  it('refuses an origin the website does not allow, or none, and creates nothing', async () => {
    expect((await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: null })).status).toBe(403);
    expect(await count('visitors')).toBe(0);
  });

  it('answers 404 for an unknown website', async () => {
    expect((await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_none' } })).status).toBe(404);
  });

  it('resumes with the refresh token, keeping the same visitor', async () => {
    const first = await session();
    const resumed = await session('key_shop', { refreshToken: first.refreshToken });
    expect(resumed.visitorId).toBe(first.visitorId);
    expect(await count('visitors')).toBe(1);
  });

  it('starts a new visitor once the refresh token has gone unused for 180 days', async () => {
    const first = await session();
    await env.DB.prepare('UPDATE visitors SET last_seen_at = ?1').bind(Date.now() - 181 * 24 * 60 * 60 * 1000).run();
    const later = await session('key_shop', { refreshToken: first.refreshToken });
    expect(later.visitorId).not.toBe(first.visitorId);
    expect(later.refreshToken).not.toBe(first.refreshToken);
  });

  it('starts a new visitor for an unknown token, or one from another website, with no history', async () => {
    const first = await session();
    await start(first.accessToken);
    expect((await session('key_shop', { refreshToken: 'not-a-real-token' })).visitorId).not.toBe(first.visitorId);
    const other = await session('key_blog', { refreshToken: first.refreshToken }, 'https://blog.example');
    expect(other.visitorId).not.toBe(first.visitorId);
    expect((await json<{ data: unknown[] }>(await call('GET', '/api/v1/widget/conversations', { token: other.accessToken, origin: 'https://blog.example' }))).data).toEqual([]);
  });

  it('limits new sessions per address', async () => {
    const ip = '198.51.100.77';
    for (let i = 0; i < 30; i++) expect((await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, ip })).status).toBe(200);
    const limited = await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, ip });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
  });

  it('stops working once the visitor is gone', async () => {
    const { accessToken } = await session();
    await env.DB.prepare(`DELETE FROM visitors`).run();
    expect((await call('GET', '/api/v1/widget/conversations', { token: accessToken })).status).toBe(401);
  });

  it('refuses a token used from an origin its website does not allow, but not a non-browser client', async () => {
    const { accessToken } = await session();
    expect((await call('GET', '/api/v1/widget/conversations', { token: accessToken, origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('GET', '/api/v1/widget/conversations', { token: accessToken, origin: null })).status).toBe(200);
  });
});

describe('starting a conversation', () => {
  it('commits the conversation and first message together, with outbox rows', async () => {
    const { accessToken } = await session();
    const conversation = await start(accessToken);
    expect(conversation).toMatchObject({ status: 'open', lastSeq: 1 });
    expect(Object.keys(conversation).sort()).toEqual(['agentReadSeq', 'createdAt', 'id', 'lastSeq', 'message', 'rating', 'readSeq', 'status']);
    expect((await rows(`SELECT topic FROM outbox ORDER BY topic`))).toEqual([{ topic: 'conversation.created' }, { topic: 'message.created' }]);
  });

  it('reaches the same conversation on a retry, and creates no second one', async () => {
    const { accessToken } = await session();
    const first = await start(accessToken);
    const retry = await call('POST', '/api/v1/widget/conversations', { token: accessToken, body: { clientMessageId: 'first-message', content: 'Hello' } });
    expect(retry.status).toBe(200);
    expect((await json<{ id: string }>(retry)).id).toBe(first.id);
    expect(await count('conversations')).toBe(1);
    expect(await count('messages')).toBe(1);
    expect(await count('outbox')).toBe(2);
  });

  it('keeps visitors apart even with the same client ID', async () => {
    const one = await start((await session()).accessToken);
    const two = await start((await session()).accessToken);
    expect(one.id).not.toBe(two.id);
  });

  it('appears in the agent inbox with the visitor as sender', async () => {
    const { accessToken } = await session();
    const { id } = await start(accessToken);
    const inbox = await json<{ data: { id: string }[] }>(await agentCall('GET', '/conversations'));
    expect(inbox.data.map((c) => c.id)).toEqual([id]);
    await call('PATCH', '/api/v1/widget/me', { token: accessToken, body: { name: 'Vera' } });
    const messages = await json<{ data: { sender: unknown }[] }>(await agentCall('GET', `/conversations/${id}/messages`));
    expect(messages.data[0]?.sender).toMatchObject({ type: 'visitor', displayName: 'Vera' });
  });
});

describe('a blocked visitor (ADR-0045)', () => {
  const contactOf = async (visitorId: string) => (await env.DB.prepare(`SELECT contact_id FROM visitors WHERE id = ?1`).bind(visitorId).first<string>('contact_id'))!;
  const setBlocked = (contactId: string, blocked: boolean) => agentCall('PUT', `/contacts/${contactId}/block`, { blocked });
  const say = (token: string, id: string, content: string) => call('POST', `/api/v1/widget/conversations/${id}/messages`, { token, body: { clientMessageId: crypto.randomUUID(), content } });

  it('is answered as anyone is, while what they send is dropped, and reads what the team writes', async () => {
    const { accessToken: token, visitorId } = await session();
    const conversation = await start(token);
    const contactId = await contactOf(visitorId);
    expect(await json(await setBlocked(contactId, true))).toMatchObject({ id: contactId, blockedAt: expect.any(String) });
    const before = await count('outbox');

    const response = await say(token, conversation.id, 'Buy this');
    expect(response.status).toBe(201);
    const dropped = await json<Record<string, unknown>>(response);
    expect(dropped).toMatchObject({ conversationId: conversation.id, seq: 1, content: 'Buy this', sender: { type: 'visitor' }, type: 'text', attachments: [] });
    expect(await count('messages')).toBe(1);
    expect(await count('outbox')).toBe(before);

    // The team can still write, and it counts as new in the widget.
    expect((await agentCall('POST', `/conversations/${conversation.id}/messages`, { clientMessageId: crypto.randomUUID(), type: 'text', content: 'Please stop' })).status).toBe(201);
    expect((await messagesOf(token, conversation.id, '?afterSeq=1')).map((m) => m.content)).toEqual(['Please stop']);

    // Unblocked, new messages arrive. The dropped one does not come back.
    expect(await json(await setBlocked(contactId, false))).toMatchObject({ blockedAt: null });
    expect((await say(token, conversation.id, 'Sorry')).status).toBe(201);
    expect((await messagesOf(token, conversation.id)).map((m) => m.content)).toEqual(['Hello', 'Please stop', 'Sorry']);
  });

  it('starts nothing, and leaves no name, rating or page', async () => {
    const { accessToken: token, visitorId } = await session();
    const conversation = await start(token);
    const contactId = await contactOf(visitorId);
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved'`).run();
    await setBlocked(contactId, true);
    const started = await call('POST', '/api/v1/widget/conversations', { token, body: { clientMessageId: 'second-message', content: 'Buy this' } });
    expect(started.status).toBe(201);
    expect(await json(started)).toMatchObject({ status: 'open', lastSeq: 1, message: { content: 'Buy this', seq: 1 } });
    expect((await call('PATCH', '/api/v1/widget/me', { token, body: { name: 'Buy this' } })).status).toBeLessThan(300);
    expect((await call('PUT', `/api/v1/widget/conversations/${conversation.id}/rating`, { token, body: { rating: 'bad', comment: 'Buy this' } })).status).toBeLessThan(300);
    expect(await count('conversations')).toBe(1);
    expect(await rows(`SELECT k.name, c.status, c.visitor_rating AS rating, c.visitor_rating_comment AS comment FROM contacts k JOIN conversations c ON c.contact_id = k.id`)).toEqual([{ name: null, status: 'resolved', rating: null, comment: null }]);
  });

  it('is in the audit log once, however often it is asked for, and shows in the list of contacts', async () => {
    const { accessToken: token, visitorId } = await session();
    await start(token);
    const contactId = await contactOf(visitorId);
    await setBlocked(contactId, true);
    await setBlocked(contactId, true);
    expect((await json<{ data: { blocked: boolean }[] }>(await agentCall('GET', '/contacts'))).data.map((c) => c.blocked)).toEqual([true]);
    await setBlocked(contactId, false);
    expect(await rows(`SELECT action, target_id AS target, actor_id AS actor FROM audit_log WHERE action LIKE 'contact.%' ORDER BY rowid`)).toEqual([
      { action: 'contact.blocked', target: contactId, actor: 'user_a' },
      { action: 'contact.unblocked', target: contactId, actor: 'user_a' },
    ]);
    expect((await setBlocked('cont_nope', true)).status).toBe(404);
  });
});

describe('greetings (ADR-0032 part 1)', () => {
  const GREETINGS = [
    { id: 'pricing', message: 'Questions about plans?\nAsk us.', pages: 'prefix', path: '/pricing', delaySeconds: 5 },
    { id: 'hello', message: 'Hello from the shop', pages: 'all', delaySeconds: 10 },
  ];
  beforeEach(async () => {
    await env.DB.prepare(`UPDATE websites SET settings_json = ?1 WHERE id = 'site_1'`).bind(JSON.stringify({ welcomeMessage: 'Hi', greetings: GREETINGS })).run();
  });
  const startWith = async (token: string, body: Record<string, unknown>) => {
    const response = await call('POST', '/api/v1/widget/conversations', { token, body: { clientMessageId: 'first-message', content: 'Hello', ...body } });
    expect(response.status).toBe(201);
    return json<{ id: string; lastSeq: number; message: { seq: number } }>(response);
  };

  it('are in the bootstrap, with the rest of the settings', async () => {
    // A website of its own: the bootstrap is cached by website key, and other tests read the shop's.
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_3', 'work_1', 'Greeter', 'key_greeter', ?1, ?2, 1, 1)`).bind(JSON.stringify([SITE]), JSON.stringify({ greetings: GREETINGS })).run();
    const bootstrap = await json<{ settings: { greetings: unknown } }>(await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_greeter'));
    expect(bootstrap.settings.greetings).toEqual(GREETINGS);
  });

  it("open the conversation with the website's words, not the visitor's, before what the visitor wrote", async () => {
    const { accessToken } = await session();
    const started = await startWith(accessToken, { greetingId: 'pricing' });
    expect(started).toMatchObject({ lastSeq: 2, message: { seq: 2 } });
    const seen = await messagesOf(accessToken, started.id);
    expect(seen).toEqual([
      expect.objectContaining({ seq: 1, sender: { type: 'system', displayName: null }, content: 'Questions about plans?\nAsk us.', greeting: true, clientMessageId: null }),
      expect.objectContaining({ seq: 2, sender: expect.objectContaining({ type: 'visitor' }), content: 'Hello' }),
    ]);
    expect(Object.keys(seen[0]!).sort()).toEqual(['attachments', 'clientMessageId', 'content', 'conversationId', 'createdAt', 'greeting', 'id', 'sender', 'seq', 'type']);
    const team = await json<{ data: Record<string, unknown>[] }>(await agentCall('GET', `/conversations/${started.id}/messages`));
    expect(team.data[0]).toMatchObject({ seq: 1, sender: { type: 'system', id: null }, type: 'text', greeting: { id: 'pricing' } });
    expect(team.data[1]).not.toHaveProperty('greeting');
  });

  it('ignore an unknown greeting, and a retry adds nothing', async () => {
    const { accessToken } = await session();
    const started = await startWith(accessToken, { greetingId: 'nope' });
    expect(started.lastSeq).toBe(1);
    const other = (await session()).accessToken;
    await startWith(other, { greetingId: 'hello' });
    const retry = await call('POST', '/api/v1/widget/conversations', { token: other, body: { clientMessageId: 'first-message', content: 'Hello', greetingId: 'hello' } });
    expect(retry.status).toBe(200);
    expect(await count('messages')).toBe(3);
    expect(await rows(`SELECT COUNT(*) AS n FROM outbox WHERE topic = 'conversation.created'`)).toEqual([{ n: 2 }]);
  });

  it('go into a resolved conversation when answered, but not one in progress', async () => {
    const { accessToken } = await session();
    const { id } = await start(accessToken);
    const send = (clientMessageId: string) => call('POST', `/api/v1/widget/conversations/${id}/messages`, { token: accessToken, body: { clientMessageId, content: 'More', greetingId: 'hello' } });
    expect((await send('while-open')).status).toBe(201);
    expect((await messagesOf(accessToken, id)).map((m) => m.content)).toEqual(['Hello', 'More']);
    const version = (await json<{ version: number }>(await agentCall('GET', `/conversations/${id}`))).version;
    await agentCall('PATCH', `/conversations/${id}`, { expectedVersion: version, status: 'resolved' });
    expect((await send('after-resolved')).status).toBe(201);
    expect((await messagesOf(accessToken, id)).map((m) => [m.content, m.greeting ?? false])).toEqual([['Hello', false], ['More', false], ['Hello from the shop', true], ['More', false]]);
  });

  it('are counted in analytics by the conversations that answered them', async () => {
    await startWith((await session()).accessToken, { greetingId: 'pricing' });
    await startWith((await session()).accessToken, { greetingId: 'pricing' });
    await startWith((await session()).accessToken, { greetingId: 'hello' });
    await start((await session()).accessToken);
    const analytics = await json<{ started: number; greetings: unknown }>(await agentCall('GET', '/analytics?days=1'));
    expect(analytics.started).toBe(4);
    expect(analytics.greetings).toEqual([{ id: 'pricing', started: 2, replied: 0 }, { id: 'hello', started: 1, replied: 0 }]);
  });

  it('are refused in settings when they break the rules', async () => {
    const { WidgetSettingsSchema } = await import('@openchat/api-contracts');
    const ok = { greetings: GREETINGS };
    expect(WidgetSettingsSchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { greetings: [{ ...GREETINGS[0], path: undefined }] },
      { greetings: [{ ...GREETINGS[0], path: '/pricing?x=1' }] },
      { greetings: [{ ...GREETINGS[1], message: 'x'.repeat(301) }] },
      { greetings: [{ ...GREETINGS[1], delaySeconds: 601 }] },
      { greetings: [GREETINGS[1], GREETINGS[1]] },
      { greetings: Array.from({ length: 11 }, (_, n) => ({ ...GREETINGS[1], id: `g${n}` })) },
      { greetings: [{ ...GREETINGS[1], id: 'has space' }] },
    ]) {
      expect(WidgetSettingsSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('routing rules (ADR-0031 step 2)', () => {
  const rule = (position: number, team: string, where: { website?: string; channel?: string; language?: string }) =>
    env.DB.prepare(`INSERT INTO routing_rules (id, workspace_id, position, website_id, channel, language, team_id, created_at) VALUES (?1, 'work_1', ?2, ?3, ?4, ?5, ?6, 1)`).bind(
      `rrul_${position}`,
      position,
      where.website ?? null,
      where.channel ?? null,
      where.language ?? null,
      team,
    );
  beforeEach(async () => {
    await env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_blog', 'work_1', 'Blog', 1, 1), ('team_de', 'work_1', 'German', 1, 1), ('team_web', 'work_1', 'Web', 1, 1), ('team_mail', 'work_1', 'Mail', 1, 1)`).run();
  });
  const startIn = async (websiteKey: string, origin: string, language: string, clientMessageId = 'first-message') => {
    const { accessToken } = await session(websiteKey, {}, origin);
    const response = await call('POST', '/api/v1/widget/conversations', { token: accessToken, origin, body: { clientMessageId, content: 'Hello', language } });
    expect(response.status).toBe(201);
    return { token: accessToken, id: (await json<{ id: string }>(response)).id };
  };
  const teamOf = async (id: string) => (await json<{ teamId: string | null; version: number }>(await agentCall('GET', `/conversations/${id}`))).teamId;

  it('puts a new conversation in the team of the first rule it matches', async () => {
    await env.DB.batch([rule(0, 'team_mail', { channel: 'email' }), rule(1, 'team_blog', { website: 'site_2' }), rule(2, 'team_de', { language: 'de' }), rule(3, 'team_web', { channel: 'web' })]);
    // A regional form matches its language, in any case.
    expect(await teamOf((await startIn('key_shop', SITE, 'de-AT')).id)).toBe('team_de');
    expect(await teamOf((await startIn('key_shop', SITE, 'fr')).id)).toBe('team_web');
    // The website's rule comes first, so a German visitor on the blog goes to the blog's team.
    expect(await teamOf((await startIn('key_blog', 'https://blog.example', 'de')).id)).toBe('team_blog');
    // de does not match a language that only starts with the same letters.
    await env.DB.batch([env.DB.prepare(`DELETE FROM routing_rules WHERE id IN ('rrul_1', 'rrul_3')`)]);
    expect(await teamOf((await startIn('key_shop', SITE, 'del')).id)).toBeNull();
  });

  it('leaves a conversation with no team when no rule matches, or there are none', async () => {
    expect(await teamOf((await startIn('key_shop', SITE, 'en')).id)).toBeNull();
    await rule(0, 'team_mail', { channel: 'email' }).run();
    const { id } = await startIn('key_shop', SITE, 'en');
    expect(await teamOf(id)).toBeNull();
  });

  it('applies once, when the conversation starts', async () => {
    await rule(0, 'team_web', {}).run();
    const { token, id } = await startIn('key_shop', SITE, 'en');
    expect(await teamOf(id)).toBe('team_web');
    // Taken out of its team, it stays out when the visitor writes again, or the first message is sent again.
    const current = await json<{ version: number }>(await agentCall('GET', `/conversations/${id}`));
    expect((await agentCall('PATCH', `/conversations/${id}`, { expectedVersion: current.version, teamId: null })).status).toBe(200);
    expect((await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token, body: { clientMessageId: 'second-message', content: 'Still there?' } })).status).toBe(201);
    expect((await call('POST', '/api/v1/widget/conversations', { token, body: { clientMessageId: 'first-message', content: 'Hello', language: 'en' } })).status).toBe(200);
    expect(await teamOf(id)).toBeNull();
  });

  it('carries the team in the conversation.created event', async () => {
    await rule(0, 'team_web', {}).run();
    await startIn('key_shop', SITE, 'en');
    expect(await rows(`SELECT c.team_id AS team FROM outbox o JOIN conversations c ON c.id = o.aggregate_id WHERE o.topic = 'conversation.created'`)).toEqual([{ team: 'team_web' }]);
  });
});

describe('internal notes never reach a visitor', () => {
  let token = '';
  let conversationId = '';
  const note = (clientMessageId: string, content = 'SECRET note') => agentCall('POST', `/conversations/${conversationId}/messages`, { clientMessageId, type: 'internal_note', content });
  const reply = (clientMessageId: string, content = 'Public reply') => agentCall('POST', `/conversations/${conversationId}/messages`, { clientMessageId, type: 'text', content });

  beforeEach(async () => {
    token = (await session()).accessToken;
    conversationId = (await start(token)).id;
  });

  it('leaves them out of history, with no gap in the sequence', async () => {
    expect((await note('note-0001')).status).toBe(201);
    expect((await reply('reply-0001')).status).toBe(201);
    expect((await note('note-0002')).status).toBe(201);
    expect((await reply('reply-0002')).status).toBe(201);
    const messages = await messagesOf(token, conversationId);
    expect(messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(JSON.stringify(messages)).not.toContain('SECRET');
    const conversation = (await json<{ data: { lastSeq: number }[] }>(await call('GET', '/api/v1/widget/conversations', { token }))).data[0];
    expect(conversation?.lastSeq).toBe(3);
  });

  it('never returns one through a replay of its client ID', async () => {
    expect((await note('stolen-client-id')).status).toBe(201);
    const replay = await call('POST', `/api/v1/widget/conversations/${conversationId}/messages`, { token, body: { clientMessageId: 'stolen-client-id', content: 'Give me the note' } });
    expect(replay.status).toBe(409);
    expect(await replay.text()).not.toContain('SECRET');
    expect(await count('messages')).toBe(2);
  });

  it('never returns an agent reply through a replay either', async () => {
    await reply('stolen-reply-id');
    expect((await call('POST', `/api/v1/widget/conversations/${conversationId}/messages`, { token, body: { clientMessageId: 'stolen-reply-id', content: 'x' } })).status).toBe(409);
  });

  it('exposes only the agreed fields, and no agent identity by default', async () => {
    await reply('reply-0001');
    const [own, answer] = await messagesOf(token, conversationId);
    const fields = ['attachments', 'clientMessageId', 'content', 'conversationId', 'createdAt', 'id', 'sender', 'seq', 'type'];
    expect(Object.keys(own!).sort()).toEqual(fields);
    expect(Object.keys(answer!).sort()).toEqual(fields);
    expect(answer!.sender).toEqual({ type: 'member', displayName: null });
    expect(answer!.clientMessageId).toBeNull();
  });

  it('shows agent names only when the website chooses to', async () => {
    await reply('reply-0001');
    await env.DB.prepare(`UPDATE websites SET settings_json = '{"showAgentNames":true}' WHERE id = 'site_1'`).run();
    expect((await messagesOf(token, conversationId))[1]!.sender).toEqual({ type: 'member', displayName: 'Ana Agent' });
  });
});

describe('sending', () => {
  let token = '';
  let conversationId = '';
  const send = (clientMessageId: string, content = 'More') => call('POST', `/api/v1/widget/conversations/${conversationId}/messages`, { token, body: { clientMessageId, content } });

  beforeEach(async () => {
    token = (await session()).accessToken;
    conversationId = (await start(token)).id;
  });

  it('answers a replay with the original', async () => {
    const first = await send('second-message');
    expect(first.status).toBe(201);
    const original = await json(first);
    const replay = await send('second-message', 'Changed');
    expect(replay.status).toBe(200);
    expect(await json(replay)).toEqual(original);
    expect(await count('messages')).toBe(2);
  });

  it('reopens a resolved conversation, and records that', async () => {
    await agentCall('PATCH', `/conversations/${conversationId}`, { expectedVersion: 2, status: 'resolved' });
    expect((await send('second-message')).status).toBe(201);
    expect((await json<{ data: { status: string }[] }>(await call('GET', '/api/v1/widget/conversations', { token }))).data[0]?.status).toBe('open');
    expect(await rows(`SELECT event_type, actor_type FROM conversation_events WHERE event_type = 'reopened'`)).toEqual([{ event_type: 'reopened', actor_type: 'visitor' }]);
  });

  it('does not reopen for a replay', async () => {
    expect((await send('second-message')).status).toBe(201);
    const current = (await json<{ version: number }>(await agentCall('GET', `/conversations/${conversationId}`))).version;
    await agentCall('PATCH', `/conversations/${conversationId}`, { expectedVersion: current, status: 'resolved' });
    expect((await send('second-message')).status).toBe(200);
    expect((await json<{ status: string }>(await agentCall('GET', `/conversations/${conversationId}`))).status).toBe('resolved');
  });

  it('limits messages per visitor, without blocking another visitor', async () => {
    for (let i = 0; i < 19; i++) expect((await send(`message-${i}-x`)).status).toBe(201);
    expect((await send('one-too-many')).status).toBe(429);
    await start((await session()).accessToken);
  }, 60_000);

  it('refuses what the contract does not allow', async () => {
    expect((await send('short')).status).toBe(400);
    expect((await send('blank-content', '   ')).status).toBe(400);
    expect((await call('POST', `/api/v1/widget/conversations/${conversationId}/messages`, { token, body: { clientMessageId: 'typed-message', content: 'x', type: 'internal_note' } })).status).toBe(400);
  });

  it('pages in the visitor sequence', async () => {
    await send('second-message');
    await send('third-message');
    expect((await messagesOf(token, conversationId, '?afterSeq=1')).map((m) => m.seq)).toEqual([2, 3]);
    expect((await messagesOf(token, conversationId, '?beforeSeq=3&limit=1')).map((m) => m.seq)).toEqual([2]);
  });
});

describe('read positions', () => {
  it('stop at the last public message, so they cannot reveal notes', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    await agentCall('POST', `/conversations/${id}/messages`, { clientMessageId: 'note-0001', type: 'internal_note', content: 'x' });
    expect((await call('POST', `/api/v1/widget/conversations/${id}/read`, { token, body: { deliveredSeq: 99, readSeq: 99 } })).status).toBe(204);
    expect(await rows(`SELECT reader_type, delivered_seq, read_seq FROM conversation_read_cursors`)).toEqual([{ reader_type: 'visitor', delivered_seq: 1, read_seq: 1 }]);
  });
});

describe('the page a visitor is on', () => {
  const page = (id: string, token: string, url: string, extra: Options = {}) => call('PUT', `/api/v1/widget/conversations/${id}/page`, { token, body: { url }, ...extra });
  const kept = () => rows(`SELECT visitor_page_url AS url, version FROM conversations`);

  it('keeps where, and nothing typed or passed along: no query, no fragment, and only the newest', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    const version = ((await kept()) as { version: number }[])[0]!.version;
    expect((await page(id, token, `${SITE}/orders/123?email=vera%40example.com&token=abc#pay`)).status).toBe(204);
    expect(await kept()).toEqual([{ url: `${SITE}/orders/123`, version }]);
    expect((await page(id, token, `https://vera:secret@shop.example/pricing`)).status).toBe(204);
    expect(await kept()).toEqual([{ url: `${SITE}/pricing`, version }]);
    const seen = await json<{ visitorPage: { url: string; at: string } }>(await agentCall('GET', `/conversations/${id}`));
    expect(seen.visitorPage.url).toBe(`${SITE}/pricing`);
    expect(Date.parse(seen.visitorPage.at)).toBeGreaterThan(0);
  });

  it('refuses a page on another website, or something that is not a web page', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    for (const url of ['https://elsewhere.example/', 'javascript:alert(1)', 'not a url', 'file:///etc/passwd']) expect((await page(id, token, url)).status).toBe(400);
    expect(await kept()).toMatchObject([{ url: null }]);
  });

  it('belongs to the visitor whose conversation it is', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    const { accessToken: other } = await session();
    expect((await page(id, other, `${SITE}/x`)).status).toBe(404);
    expect((await call('PUT', `/api/v1/widget/conversations/${id}/page`, { body: { url: `${SITE}/x` } })).status).toBe(401);
    expect(await kept()).toMatchObject([{ url: null }]);
  });

  it('keeps nothing when the operator turned it off, and tells the widget not to send', async () => {
    const off = { ...testEnv, VISITOR_PAGE: 'off' } as Env;
    const { accessToken: token } = await session();
    const { id } = await start(token);
    expect((await page(id, token, `${SITE}/pricing`, { vars: off })).status).toBe(204);
    expect(await kept()).toMatchObject([{ url: null }]);
    expect(await json(await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_shop', { vars: off }))).toMatchObject({ reportPage: false });
  });
});

describe('rating a conversation', () => {
  const rate = (id: string, token: string | undefined, body: unknown) => call('PUT', `/api/v1/widget/conversations/${id}/rating`, { ...(token ? { token } : {}), body });
  const kept = () => rows(`SELECT visitor_rating AS rating, visitor_rating_comment AS comment, version FROM conversations`);
  const resolve = (id: string) => env.DB.prepare(`UPDATE conversations SET status = 'resolved' WHERE id = ?1`).bind(id).run();

  it('takes a rating once the conversation is resolved, and the newest replaces the last', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    const refused = await rate(id, token, { rating: 'good' });
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({ code: 'rating_not_open' });
    await resolve(id);
    const version = ((await kept()) as { version: number }[])[0]!.version;
    expect((await rate(id, token, { rating: 'bad', comment: '  Too slow.  ' })).status).toBe(204);
    expect(await kept()).toEqual([{ rating: 'bad', comment: 'Too slow.', version }]);
    const seen = await json<{ rating: { value: string; comment: string | null; at: string } }>(await agentCall('GET', `/conversations/${id}`));
    expect(seen.rating).toMatchObject({ value: 'bad', comment: 'Too slow.' });
    expect(Date.parse(seen.rating.at)).toBeGreaterThan(0);
    expect((await rate(id, token, { rating: 'good' })).status).toBe(204);
    expect(await kept()).toEqual([{ rating: 'good', comment: null, version }]);
    const mine = await json<{ data: { id: string; rating: string | null }[] }>(await call('GET', '/api/v1/widget/conversations', { token }));
    expect(mine.data[0]).toMatchObject({ id, rating: 'good' });
  });

  it('refuses anything but good or bad, and a comment that is too long', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    await resolve(id);
    for (const body of [{ rating: 'great' }, {}, { rating: 'good', comment: 'x'.repeat(501) }, { rating: 'good', stars: 5 }]) expect((await rate(id, token, body)).status).toBe(400);
    expect(await kept()).toMatchObject([{ rating: null }]);
  });

  it('belongs to the visitor whose conversation it is', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    await resolve(id);
    const { accessToken: other } = await session();
    expect((await rate(id, other, { rating: 'bad' })).status).toBe(404);
    expect((await rate(id, undefined, { rating: 'bad' })).status).toBe(401);
    expect(await kept()).toMatchObject([{ rating: null }]);
  });

  it('keeps nothing for a website that does not ask', async () => {
    const { accessToken: token } = await session();
    const { id } = await start(token);
    await resolve(id);
    await env.DB.prepare(`UPDATE websites SET settings_json = json_set(COALESCE(settings_json, '{}'), '$.askForRating', json('false'))`).run();
    expect((await rate(id, token, { rating: 'good' })).status).toBe(409);
    expect(await kept()).toMatchObject([{ rating: null }]);
  });
});

describe('limits on what a visitor can ask for', () => {
  it('stops one visitor at 120 requests a minute', async () => {
    const { accessToken: token } = await session();
    for (let i = 0; i < 120; i++) expect((await call('GET', '/api/v1/widget/conversations', { token })).status).toBe(200);
    const refused = await call('PATCH', '/api/v1/widget/me', { token, body: { name: 'Flood' } });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    expect((await rows(`SELECT name FROM contacts`))[0]).not.toMatchObject({ name: 'Flood' });
    // Another visitor is unaffected.
    const other = await session();
    expect((await call('GET', '/api/v1/widget/conversations', { token: other.accessToken })).status).toBe(200);
  });

  it.each([
    ['the profile', (deps: never, ctx: never) => updateVisitorProfile(deps, ctx, { name: 'Flood' })],
    ['a read position', (deps: never, ctx: never) => markVisitorConversationRead(deps, ctx, 'conv_x', { deliveredSeq: 0, readSeq: 0 })],
  ])('has a limit per website on writes to %s, across all its visitors', async (_name, write) => {
    const keys: string[] = [];
    const limiter = { consume: async (key: string, limit: number) => (keys.push(`${limit}`), { allowed: false, retryAfterSeconds: 5, key }) };
    await expect(write({ limiter } as never, { websiteId: 'site_x' } as never)).rejects.toMatchObject({ status: 429 });
    expect(keys).toEqual(['1200']);
  });

  it('caps a visitor message at 4,000 characters by default, on both routes, and an agent stays at 16,000', async () => {
    const { accessToken: token } = await session();
    const tooLong = 'x'.repeat(4001);
    expect((await call('POST', '/api/v1/widget/conversations', { token, body: { clientMessageId: 'too-long-1', content: tooLong } })).status).toBe(400);
    const { id } = await start(token, 'longest-1', 'x'.repeat(4000));
    expect((await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token, body: { clientMessageId: 'too-long-2', content: tooLong } })).status).toBe(400);
    expect((await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token, body: { clientMessageId: 'longest-2', content: 'x'.repeat(4000) } })).status).toBe(201);
    expect((await agentCall('POST', `/conversations/${id}/messages`, { clientMessageId: 'agent-long', type: 'text', content: 'x'.repeat(16000) })).status).toBe(201);
  });

  /** Sixty messages from enough visitors that no visitor's own limit applies. Each comes from `ipFor(n)`. */
  async function sixtyMessages(ipFor: (n: number) => string) {
    let n = 0;
    for (let v = 0; v < 3; v++) {
      const { accessToken: token } = await session();
      for (let i = 0; i < 20; i++) {
        const response = await call('POST', '/api/v1/widget/conversations', { token, ip: ipFor(n++), body: { clientMessageId: `message-${v}-${i}`, content: 'Hi' } });
        expect(response.status).toBe(201);
      }
    }
    const { accessToken: token } = await session();
    return (ip: string, id: string) => call('POST', '/api/v1/widget/conversations', { token, ip, body: { clientMessageId: id, content: 'Hi' } });
  }

  it('stops one address at 60 messages a minute, across visitors', async () => {
    const send = await sixtyMessages(() => '198.51.100.7');
    const refused = await send('198.51.100.7', 'one-too-many');
    expect(refused.status).toBe(429);
    expect(await json(refused)).toMatchObject({ code: 'rate_limited' });
    expect(refused.headers.get('retry-after')).toBeTruthy();
    expect((await send('198.51.100.8', 'another-address')).status).toBe(201);
  });

  it('counts a whole IPv6 /64 as one address, however it is written', async () => {
    const send = await sixtyMessages((n) => `2001:db8:1:2::${(n + 1).toString(16)}`);
    expect((await send('2001:0db8:0001:0002:ffff:ffff:ffff:ffff', 'same-network')).status).toBe(429);
    expect((await send('2001:db8:1:3::1', 'next-network')).status).toBe(201);
  });

  it('counts a whole IPv6 /64 as one address when making sessions', async () => {
    const make = (n: number) => call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, ip: `2001:db8:5:6::${n.toString(16)}` });
    for (let n = 1; n <= 30; n++) expect((await make(n)).status).toBe(200);
    expect((await make(31)).status).toBe(429);
  });
});

describe('the settings an operator can change', () => {
  const settings = (variables: Partial<Env>) => ({ ...testEnv, ...variables });

  it('applies a daily limit to each website, refusing with its own code, and agents and other websites keep working', async () => {
    const vars = settings({ LIMIT_MESSAGES_PER_WEBSITE_PER_DAY: '2' });
    // Limit counts outlive a test, so these websites have to be new.
    const newWebsite = async () => {
      const key = `key_${crypto.randomUUID()}`;
      await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES (?1, 'work_1', 'New', ?1, ?2, 1, 1)`).bind(key, JSON.stringify([SITE])).run();
      return key;
    };
    const { accessToken: token } = await session(await newWebsite());
    const send = (path: string, clientMessageId: string, sessionToken = token) => call('POST', path, { token: sessionToken, vars, body: { clientMessageId, content: 'Hello' } });
    const first = await send('/api/v1/widget/conversations', 'message-1');
    expect(first.status).toBe(201);
    const { id } = await json<{ id: string }>(first);
    const path = `/api/v1/widget/conversations/${id}/messages`;
    expect((await send(path, 'message-2')).status).toBe(201);
    const refused = await send(path, 'message-3');
    expect(refused.status).toBe(429);
    expect(await json(refused)).toMatchObject({ code: 'daily_limit_reached' });
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(60 * 60);
    expect(await count('messages')).toBe(2);

    expect((await agentCall('POST', `/conversations/${id}/messages`, { clientMessageId: 'agent-reply', type: 'text', content: 'Still here' })).status).toBe(201);
    const { accessToken: elsewhere } = await session(await newWebsite());
    expect((await send('/api/v1/widget/conversations', 'message-other', elsewhere)).status).toBe(201);
  });

  describe('telling the team that a website stopped', () => {
    /** A new website with a limit of one message, already reached. `refused` sends another. */
    async function stoppedWebsite(sendJob: (job: JobEnvelope) => Promise<void>) {
      const id = `key_${crypto.randomUUID()}`;
      await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES (?1, 'work_1', 'Shop <b>', ?1, ?2, 1, 1)`).bind(id, JSON.stringify([SITE])).run();
      const vars = settings({ LIMIT_MESSAGES_PER_WEBSITE_PER_DAY: '1', EMAIL_QUEUE: { send: sendJob } as never });
      const { accessToken: token } = await session(id);
      let n = 0;
      const send = () => call('POST', '/api/v1/widget/conversations', { token, vars, body: { clientMessageId: `message-${++n}`, content: 'Hello' } });
      expect((await send()).status).toBe(201);
      const refused = async () => {
        const response = await send();
        expect(response.status).toBe(429);
        expect(await json(response)).toMatchObject({ code: 'daily_limit_reached' });
      };
      return { id, refused };
    }
    const run = async (job: JobEnvelope, send: (message: EmailMessage) => Promise<{ messageId: string }>, vars: Partial<Env> = { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'test' }) => {
      const outcome = { acked: 0, retried: 0 };
      const message = { id: '1', body: job, attempts: 1, ack: () => void outcome.acked++, retry: () => void outcome.retried++ };
      await handleQueue({ queue: 'oc-local-email', messages: [message] } as unknown as MessageBatch, settings(vars), { email: { send } });
      return outcome;
    };
    const addMember = async (name: string, role: string, status = 'active', disabledAt: number | null = null) => {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, disabled_at, created_at, updated_at) VALUES (?1, ?1 || '@example.com', ?1, 'x', ?2, 1, 1)`).bind(name, disabledAt),
        env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_' || ?1, 'work_1', ?1, ?2, ?3, 1, 1)`).bind(name, role, status),
      ]);
    };

    it('queues one job however many messages are refused, and emails each active supervisor once', async () => {
      await addMember('second', 'supervisor');
      await addMember('plain', 'agent');
      await addMember('removed', 'supervisor', 'suspended');
      await addMember('disabled', 'supervisor', 'active', 1);
      const jobs: JobEnvelope[] = [];
      const { id, refused } = await stoppedWebsite(async (job) => void jobs.push(job));
      expect(jobs).toEqual([]);
      for (let i = 0; i < 3; i++) await refused();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ type: 'email.website_limit', workspaceId: 'work_1', payload: { websiteId: id, limit: 1 } });
      const hoursLeft = (Date.parse(jobs[0]!.notAfter!) - Date.now()) / 3_600_000;
      expect(hoursLeft).toBeGreaterThan(23);
      expect(hoursLeft).toBeLessThanOrEqual(24.01);

      const sent: EmailMessage[] = [];
      const provider = async (message: EmailMessage) => (sent.push(message), { messageId: 'm' });
      // The queue may deliver twice.
      expect(await run(jobs[0]!, provider)).toEqual({ acked: 1, retried: 0 });
      expect(await run(jobs[0]!, provider)).toEqual({ acked: 1, retried: 0 });
      expect(sent.map((m) => m.to).sort()).toEqual(['agent@example.com', 'second@example.com']);
      expect(sent[0]!.subject).toMatch(/^The chat on Shop <b> has stopped until \d+ \w+.* \d\d:\d\d UTC$/);
      expect(sent[0]!.text).toContain('in One, has received 1 messages');
      expect(sent[0]!.html).toContain('Shop &lt;b&gt;');
      expect(sent[0]!.html).not.toContain('<b>');
    });

    it('tells the others when one address fails, and the retry sends only what is missing', async () => {
      await addMember('second', 'supervisor');
      const jobs: JobEnvelope[] = [];
      const { refused } = await stoppedWebsite(async (job) => void jobs.push(job));
      await refused();
      const sent: string[] = [];
      let failing = true;
      const provider = async (message: EmailMessage) => {
        if (failing && message.to === 'second@example.com') throw new Error('down');
        sent.push(message.to);
        return { messageId: 'm' };
      };
      expect(await run(jobs[0]!, provider)).toEqual({ acked: 0, retried: 1 });
      expect(sent).toEqual(['agent@example.com']);
      failing = false;
      expect(await run(jobs[0]!, provider)).toEqual({ acked: 1, retried: 0 });
      expect(sent).toEqual(['agent@example.com', 'second@example.com']);
    });

    it('refuses the visitor in the same way when the job cannot be queued, and tries again on the next message', async () => {
      let tries = 0;
      const { refused } = await stoppedWebsite(async () => {
        if (++tries === 1) throw new Error('queue down');
      });
      for (let i = 0; i < 3; i++) await refused();
      expect(tries).toBe(2);
    });

    it('sends nothing for an installation without email, a website since removed, or a day that has ended', async () => {
      const jobs: JobEnvelope[] = [];
      const { id, refused } = await stoppedWebsite(async (job) => void jobs.push(job));
      await refused();
      const never = async () => Promise.reject(new Error('sent'));
      expect(await run(jobs[0]!, never, { EMAIL_PROVIDER: '' })).toEqual({ acked: 1, retried: 0 });
      expect(await run({ ...jobs[0]!, notAfter: new Date(Date.now() - 1000).toISOString() }, never)).toEqual({ acked: 1, retried: 0 });
      await env.DB.prepare(`DELETE FROM messages`).run();
      await env.DB.batch(['outbox', 'conversation_events', 'conversations', 'visitors'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
      await env.DB.prepare(`DELETE FROM websites WHERE id = ?1`).bind(id).run();
      expect(await run(jobs[0]!, never)).toEqual({ acked: 1, retried: 0 });
    });
  });

  it('defaults to 20,000 messages a day, and does not use up the day on a message a speed limit refused', async () => {
    const seen: { limit: number; windowSeconds: number }[] = [];
    const limiter = (refused: number) => ({
      consume: async (_key: string, limit: number, windowSeconds: number) => (seen.push({ limit, windowSeconds }), { allowed: limit !== refused, retryAfterSeconds: 5 }),
    });
    const visitor = { websiteId: 'site_x', visitorId: 'vis_x', workspaceId: 'work_x' };
    const input = { clientMessageId: 'message-1', content: 'Hello' };
    await expect(createVisitorConversation({ limiter: limiter(60), limits: DEFAULT_ABUSE_LIMITS } as never, visitor as never, input, '198.51.100.1')).rejects.toMatchObject({ code: 'rate_limited' });
    expect(seen.some((c) => c.windowSeconds === 24 * 60 * 60)).toBe(false);
    await expect(createVisitorConversation({ limiter: limiter(20000), limits: DEFAULT_ABUSE_LIMITS } as never, visitor as never, input, '198.51.100.1')).rejects.toMatchObject({ code: 'daily_limit_reached' });
    expect(seen).toContainEqual({ limit: 20000, windowSeconds: 24 * 60 * 60 });
  });

  it('changes the limit per address', async () => {
    const vars = settings({ LIMIT_MESSAGES_PER_IP_PER_MINUTE: '1' });
    const { accessToken: token } = await session();
    const send = (clientMessageId: string, ip: string) => call('POST', '/api/v1/widget/conversations', { token, ip, vars, body: { clientMessageId, content: 'Hi' } });
    expect((await send('message-1', '198.51.100.20')).status).toBe(201);
    expect((await send('message-2', '198.51.100.20')).status).toBe(429);
    expect((await send('message-3', '198.51.100.21')).status).toBe(201);
  });

  it('changes the longest message, tells the widget, and cannot pass what the API accepts', async () => {
    const vars = settings({ LIMIT_MESSAGE_MAX_CHARS: '10' });
    const { accessToken: token } = await session();
    const send = (content: string, clientMessageId: string, variables = vars) => call('POST', '/api/v1/widget/conversations', { token, vars: variables, body: { clientMessageId, content } });
    const refused = await send('x'.repeat(11), 'message-1');
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({ code: 'message_too_long' });
    expect((await send('x'.repeat(10), 'message-2')).status).toBe(201);
    expect(await json(await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_shop', { vars }))).toMatchObject({ messageMaxChars: 10 });
    const widest = settings({ LIMIT_MESSAGE_MAX_CHARS: '16000' });
    expect((await send('x'.repeat(16000), 'message-3', widest)).status).toBe(201);
    expect((await send('x'.repeat(16001), 'message-4', widest)).status).toBe(400);
  });

  it('changes how much of an IPv6 address is one address', async () => {
    const vars = settings({ LIMIT_IPV6_PREFIX: '48', LIMIT_MESSAGES_PER_IP_PER_MINUTE: '1' });
    const { accessToken: token } = await session();
    const send = (clientMessageId: string, ip: string) => call('POST', '/api/v1/widget/conversations', { token, ip, vars, body: { clientMessageId, content: 'Hi' } });
    expect((await send('message-1', '2001:db8:7:1::1')).status).toBe(201);
    expect((await send('message-2', '2001:db8:7:2::1')).status).toBe(429);
    expect((await send('message-3', '2001:db8:8:1::1')).status).toBe(201);
  });

  it.each(['abc', '0', '-5', '1.5', '', '99999999999'])('ignores %j for a setting, rather than turning the limit off', async (value) => {
    expect(readAbuseLimits({ LIMIT_MESSAGES_PER_WEBSITE_PER_DAY: value }).messagesPerWebsitePerDay).toBe(20000);
  });
});

describe('the profile', () => {
  const contact = async () => (await rows(`SELECT name, email, follow_up_consent_at IS NOT NULL AS consented, follow_up_consent_source AS source FROM contacts`))[0];

  it('records consent with its source, and withdrawing clears it', async () => {
    const { accessToken: token } = await session();
    expect((await call('PATCH', '/api/v1/widget/me', { token, body: { name: 'Vera', email: 'vera@example.com', followUpConsent: true } })).status).toBe(204);
    expect(await contact()).toEqual({ name: 'Vera', email: 'vera@example.com', consented: 1, source: 'widget' });
    await call('PATCH', '/api/v1/widget/me', { token, body: { followUpConsent: false } });
    expect(await contact()).toMatchObject({ name: 'Vera', consented: 0, source: null });
  });

  it('never joins a visitor to someone else through a typed email', async () => {
    const victim = await session();
    const { id } = await start(victim.accessToken, 'first-message', 'Private');
    await call('PATCH', '/api/v1/widget/me', { token: victim.accessToken, body: { email: 'victim@example.com' } });
    const attacker = await session();
    await call('PATCH', '/api/v1/widget/me', { token: attacker.accessToken, body: { email: 'victim@example.com' } });
    expect(await count('contacts')).toBe(2);
    expect((await json<{ data: unknown[] }>(await call('GET', '/api/v1/widget/conversations', { token: attacker.accessToken }))).data).toEqual([]);
    expect((await call('GET', `/api/v1/widget/conversations/${id}/messages`, { token: attacker.accessToken })).status).toBe(404);
  });

  it('keeps what the website says about the visitor, and a later call replaces it', async () => {
    const { accessToken: token } = await session();
    const attributes = async () => JSON.parse(String((await rows(`SELECT attributes_json AS json FROM contacts`))[0]!.json)) as unknown;
    const save = (body: unknown) => call('PATCH', '/api/v1/widget/me', { token, body });
    expect((await save({ attributes: { customerId: 'C-1042', seats: 3, paying: true } })).status).toBe(204);
    expect(await attributes()).toEqual({ customerId: 'C-1042', seats: 3, paying: true });
    // A name alone leaves it as it was.
    await save({ name: 'Vera' });
    expect(await attributes()).toEqual({ customerId: 'C-1042', seats: 3, paying: true });
    await save({ attributes: { plan: 'Pro' } });
    expect(await attributes()).toEqual({ plan: 'Pro' });
    expect((await save({ attributes: {} })).status).toBe(204);
    expect(await attributes()).toEqual({});
    expect(await contact()).toMatchObject({ name: 'Vera', email: null });
  });

  it('refuses attributes that is too much, or not text, a number, or true or false', async () => {
    const { accessToken: token } = await session();
    const save = (attributes: unknown) => call('PATCH', '/api/v1/widget/me', { token, body: { attributes } });
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, index]));
    expect((await save(many(20))).status).toBe(204);
    for (const bad of [many(21), { ['k'.repeat(41)]: 1 }, { '': 1 }, { k: 'v'.repeat(256) }, { k: 'a\u0000b' }, { k: null }, { k: { nested: 1 } }, { k: [1] }, 'text', [1]]) {
      expect((await save(bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
    expect((await save({ ['k'.repeat(40)]: 'v'.repeat(255) })).status).toBe(204);
  });

  it('takes a phone number the page gives, alone or with a name, and gives no consent by it', async () => {
    const { accessToken: token } = await session();
    const save = (body: unknown) => call('PATCH', '/api/v1/widget/me', { token, body });
    const phone = async () => (await rows(`SELECT phone FROM contacts`))[0]!.phone;
    expect((await save({ name: 'Vera', email: 'vera@example.com', phone: ' +44 20 7946 0000 ' })).status).toBe(204);
    expect(await phone()).toBe('+44 20 7946 0000');
    expect(await contact()).toEqual({ name: 'Vera', email: 'vera@example.com', consented: 0, source: null });
    await save({ name: 'Vera V' });
    expect(await phone()).toBe('+44 20 7946 0000');
    expect((await save({ phone: '+1 555 0100' })).status).toBe(204);
    expect(await phone()).toBe('+1 555 0100');
    for (const bad of ['', '1'.repeat(41), '1\u00002', 5]) expect((await save({ phone: bad })).status).toBe(400);
  });

  it('refuses an invalid email or an empty change', async () => {
    const { accessToken: token } = await session();
    expect((await call('PATCH', '/api/v1/widget/me', { token, body: { email: 'nope' } })).status).toBe(400);
    expect((await call('PATCH', '/api/v1/widget/me', { token, body: {} })).status).toBe(400);
  });
});

describe('bootstrap', () => {
  const bootstrap = (key: string, origin: string | null = SITE) => call('GET', `/api/v1/widget/bootstrap?websiteKey=${key}`, { origin });

  it('returns public settings only', async () => {
    const response = await bootstrap('key_shop');
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ websiteId: 'site_1', settings: { welcomeMessage: 'Hi' }, availability: 'offline', reportPage: true, messageMaxChars: 4000, helpLanguages: [], replyEmails: expect.any(Boolean), credit: true });
  });

  it('refuses an origin the website does not allow, even from the cache', async () => {
    expect((await bootstrap('key_blog', 'https://blog.example')).status).toBe(200);
    expect((await bootstrap('key_blog', 'https://evil.example')).status).toBe(403);
  });

  it('is served from the cache, including for a key that does not exist', async () => {
    const key = `key_${crypto.randomUUID()}`;
    expect((await bootstrap(key)).status).toBe(404);
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES ('site_3', 'work_1', 'New', ?1, ?2, 1, 1)`).bind(key, JSON.stringify([SITE])).run();
    expect((await bootstrap(key)).status).toBe(404);
  });
});

describe('the setup checklist', () => {
  const progress = async () => json(await agentCall('GET', '/setup-progress'));
  const none = { installed: false, appearance: false, conversation: false, team: false, openingHours: false, channel: false };

  it('counts the widget as installed once one of the website’s own pages has loaded it', async () => {
    const key = `key_${crypto.randomUUID()}`;
    await env.DB.prepare(`UPDATE websites SET website_key = ?1, settings_json = '{}' WHERE id = 'site_1'`).bind(key).run();
    expect(await progress()).toEqual(none);
    const load = async (origin: string | null) => {
      const context = createExecutionContext();
      const response = await worker.fetch(new Request(`${ORIGIN}/api/v1/widget/bootstrap?websiteKey=${key}`, { headers: { 'cf-connecting-ip': nextIp(), ...(origin ? { origin } : {}) } }), testEnv, context);
      await waitOnExecutionContext(context);
      return response.status;
    };
    // Neither a tool with no origin nor someone else's page is an installation.
    expect([await load(null), await load('https://evil.example')]).toEqual([200, 403]);
    expect(await progress()).toEqual(none);
    expect(await load(SITE)).toBe(200);
    expect(await progress()).toEqual({ ...none, installed: true });
    const seen = await rows(`SELECT widget_seen_at FROM websites WHERE id = 'site_1'`);
    await load(SITE);
    expect(await rows(`SELECT widget_seen_at FROM websites WHERE id = 'site_1'`)).toEqual(seen);
  });

  it('ticks each other step from what is there, and only for this workspace', async () => {
    await start((await session()).accessToken);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_b', 'b@example.com', 'Bo', 'x', 1, 1)`),
      env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_b', 'work_1', 'user_b', 'agent', 'suspended', 1, 1)`),
    ]);
    expect(await progress()).toEqual({ ...none, appearance: true, conversation: true });
    await env.DB.batch([
      env.DB.prepare(`UPDATE workspace_members SET status = 'active' WHERE id = 'mem_b'`),
      env.DB.prepare(`UPDATE websites SET settings_json = '{"openingHours":{"timeZone":"UTC","days":[]}}' WHERE id = 'site_1'`),
      env.DB.prepare(`INSERT INTO website_email_channels (id, workspace_id, website_id, code, enabled, created_at, updated_at) VALUES ('wec_1', 'work_1', 'site_1', 'abc', 1, 1, 1)`),
    ]);
    expect(await progress()).toEqual({ ...none, conversation: true, team: true, openingHours: true, channel: true });
    await env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_2', 'Two', 'two', 1, 1)`).run();
    await env.DB.prepare(`UPDATE workspace_members SET workspace_id = 'work_2' WHERE id = 'mem_b'`).run();
    expect(await progress()).toMatchObject({ team: false });
    expect((await agentCall('GET', '/../work_2/setup-progress')).status).toBe(404);
  });
});

describe('cross-origin requests', () => {
  it('answers a preflight with no database work', async () => {
    const response = await call('OPTIONS', '/api/v1/widget/conversations', { origin: SITE });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(response.headers.get('access-control-allow-headers')).toContain('authorization');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    // Every method the widget sends: PUT is how it sets the current page and a rating.
    const methods = response.headers.get('access-control-allow-methods')!.split(',').map((m) => m.trim());
    expect(methods).toEqual(expect.arrayContaining(['GET', 'POST', 'PUT', 'PATCH']));
  });

  it('lets a page read errors, so that the widget can react to them', async () => {
    const response = await call('GET', '/api/v1/widget/conversations', {});
    expect(response.status).toBe(401);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
  });

  it('adds nothing on agent routes', async () => {
    const response = await call('GET', '/api/v1/me', { origin: SITE });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});
