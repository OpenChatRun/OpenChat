/** Visitors on the site (ADR-0032 part 2): the widget's socket, the list, and changes through the hub. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { SITE_VISITOR_LIMITS } from '@openchat/api-contracts';
import { HUB_UPDATES_PER_WINDOW } from '@openchat/realtime';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const testEnv = env as unknown as Env;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string; env?: Env } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `198.51.100.${++counter % 250}`,
        ...(options.origin ? { origin: options.origin } : {}),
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

interface Frame { type: string; data: Record<string, never> }
const open: WebSocket[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(test: () => boolean | Promise<boolean>, what: string) {
  for (const started = Date.now(); !(await test()); ) {
    if (Date.now() - started > 3000) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

let tabs = 0;
/** A page of the shop, as the widget connects. */
function tabRequest(query: Record<string, string> = {}, options: { origin?: string | null; key?: string; env?: Env; ip?: string } = {}) {
  const params = new URLSearchParams({ websiteKey: options.key ?? 'key_listed', tab: `tab${String(++tabs).padStart(8, '0')}`, page: '/products/shoe', since: String(Date.now() - 60_000), pages: '3', ref: 'search.example', lang: 'de-DE', mobile: '1', ...query });
  const origin = options.origin === undefined ? SITE : options.origin;
  return worker.fetch(
    new Request(`${ORIGIN}/api/v1/widget/site-visitors?${params}`, { headers: { upgrade: 'websocket', 'cf-connecting-ip': options.ip ?? '192.0.2.7', ...(origin ? { origin } : {}) } }),
    options.env ?? testEnv,
    createExecutionContext(),
  );
}
async function openTab(query: Record<string, string> = {}, ip?: string) {
  const response = await tabRequest(query, ip ? { ip } : {});
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  open.push(socket);
  return socket;
}

async function agentSocket(token: string) {
  const ticket = await json<{ url: string }>(await call('POST', `${W}/realtime/tickets`, { token }));
  const t = new URL(ticket.url).searchParams.get('ticket')!;
  const response = await worker.fetch(new Request(`${ORIGIN}/api/v1/realtime/connect?ticket=${encodeURIComponent(t)}`, { headers: { upgrade: 'websocket' } }), testEnv, createExecutionContext());
  const socket = response.webSocket!;
  socket.accept();
  open.push(socket);
  const frames: Frame[] = [];
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(event.data as string) as Frame);
  });
  await until(() => frames.some((f) => f.type === 'hello'), 'hello');
  return { socket, frames };
}

let agent = '';
let other = '';
const list = async (token = agent) => json<{ available: boolean; websites: { websiteId: string; name: string; total: number; visitors: Record<string, unknown>[] }[] }>(await call('GET', `${W}/site-visitors`, { token }));
const listed = async () => (await list()).websites.find((w) => w.websiteId === 'site_listed')!;

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(['outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1), ('user_b', 'other@example.com', 'Bo Other', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1), ('mem_b', 'work_2', 'user_b', 'supervisor', 'active', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_listed', 'work_1', 'Shop', 'key_listed', ?1, '{"showVisitors":true}', 1, 1), ('site_quiet', 'work_1', 'Blog', 'key_quiet', ?1, '{}', 1, 1), ('site_two', 'work_2', 'Theirs', 'key_two', ?1, '{"showVisitors":true}', 1, 1)`).bind(JSON.stringify([SITE])),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  agent = await login('agent@example.com');
  other = await login('other@example.com');
});

afterEach(async () => {
  for (const socket of open.splice(0)) {
    try {
      socket.close(1000);
    } catch {
      // Already closed.
    }
  }
  await until(async () => (await listed()).total === 0, 'the tabs to go');
});

describe('the bootstrap', () => {
  it('tells the widget to connect only for a website that lists its visitors', async () => {
    const on = await json(await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_listed', { origin: SITE }));
    expect(on.siteVisitors).toBe(true);
    const quiet = await json(await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_quiet', { origin: SITE }));
    expect(quiet.siteVisitors).toBeUndefined();
  });

  it('says no when the installation turned it off', async () => {
    for (const off of [{ VISITOR_LIST: 'off' }, { VISITOR_PAGE: 'off' }, { SITE_VISITORS: undefined }]) {
      const body = await json(await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_listed', { origin: SITE, env: { ...testEnv, ...off } as Env }));
      expect(body.siteVisitors).toBeUndefined();
    }
  });
});

describe('the widget socket', () => {
  it('refuses a page the website does not allow, or a request without an Origin', async () => {
    expect((await tabRequest({}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await tabRequest({}, { origin: null })).status).toBe(403);
  });

  it('refuses a website that does not list its visitors, or an installation that turned it off', async () => {
    expect((await tabRequest({}, { key: 'key_quiet' })).status).toBe(404);
    expect((await tabRequest({}, { env: { ...testEnv, VISITOR_LIST: 'off' } as Env })).status).toBe(404);
    expect((await tabRequest({}, { key: 'key_nope' })).status).toBe(404);
  });

  it('refuses a page with its query, or a made-up tab', async () => {
    expect((await tabRequest({ page: '/a?b=c' })).status).toBe(400);
    expect((await tabRequest({ tab: 'x' })).status).toBe(400);
  });
});

describe('the list', () => {
  it('shows each open tab, follows its pages, and forgets it when it closes', async () => {
    const socket = await openTab();
    let site = await listed();
    expect(site).toMatchObject({ name: 'Shop', total: 1 });
    expect(site.visitors[0]).toMatchObject({ page: '/products/shoe', pages: 3, referrer: 'search.example', language: 'de-DE', mobile: true, country: null, visitorId: null, conversationId: null, contactName: null });
    expect(Date.now() - new Date(site.visitors[0]!.onSiteSince as string).getTime()).toBeGreaterThanOrEqual(59_000);

    socket.send(JSON.stringify({ v: 1, type: 'page', data: { page: '/cart' } }));
    await until(async () => (await listed()).visitors[0]?.page === '/cart', 'the new page');
    site = await listed();
    expect(site.visitors[0]!.pages).toBe(4);

    // Not a path: ignored.
    socket.send(JSON.stringify({ v: 1, type: 'page', data: { page: 'https://evil.example/x' } }));
    await sleep(100);
    expect((await listed()).visitors[0]!.page).toBe('/cart');

    socket.close(1000);
    await until(async () => (await listed()).total === 0, 'the tab to go');
  });

  it('lists only websites with the switch on, and only to their own workspace', async () => {
    await openTab();
    expect((await list()).websites.map((w) => w.websiteId)).toEqual(['site_listed']);
    expect((await list()).available).toBe(true);
    const off = await json<{ available: boolean; websites: unknown[] }>(await call('GET', `${W}/site-visitors`, { token: agent, env: { ...testEnv, VISITOR_LIST: 'off' } as Env }));
    expect(off).toEqual({ available: false, websites: [] });
    expect((await call('GET', `${W}/site-visitors`, { token: other })).status).toBe(404);
  });

  it('names a visitor who has a conversation, proven by a ticket', async () => {
    const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_listed' }, origin: SITE }));
    await call('PATCH', '/api/v1/widget/me', { token: session.accessToken, origin: SITE, body: { name: 'Vera Visitor' } });
    const conversation = await json<{ id: string }>(await call('POST', '/api/v1/widget/conversations', { token: session.accessToken, origin: SITE, body: { clientMessageId: 'sv-first', content: 'Hello' } }));
    const { ticket } = await json<{ ticket: string }>(await call('POST', `/api/v1/widget/conversations/${conversation.id}/realtime/tickets`, { token: session.accessToken, origin: SITE }));
    await openTab({ ticket });
    await openTab({ ticket: 'not.a.ticket' });
    const visitors = (await listed()).visitors;
    expect(visitors.find((v) => v.conversationId === conversation.id)).toMatchObject({ contactName: 'Vera Visitor' });
    expect(visitors.filter((v) => v.visitorId === null)).toHaveLength(1);
  });

  it('turns two tabs with the same ID into two rows', async () => {
    await openTab({ tab: 'sametab0001' });
    await openTab({ tab: 'sametab0001' });
    const ids = (await listed()).visitors.map((v) => v.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('lets one network hold only so many tabs, so a script cannot fill the list', async () => {
    for (let i = 0; i < SITE_VISITOR_LIMITS.socketsPerNetwork; i++) await openTab({}, '203.0.113.9');
    expect((await tabRequest({}, { ip: '203.0.113.9' })).status).toBe(429);
    // An IPv6 /64 is one network too, and another network is not affected.
    await openTab({}, '2001:db8:1:2::1');
    expect((await listed()).total).toBe(SITE_VISITOR_LIMITS.socketsPerNetwork + 1);
  });
});

describe('changes through the hub', () => {
  it('reach a member socket that asked, after the list was read, and no other', async () => {
    const watcher = await agentSocket(agent);
    const bystander = await agentSocket(agent);
    watcher.socket.send(JSON.stringify({ v: 1, type: 'site_visitors.watch', data: {} }));
    await list();
    await sleep(50);

    const tab = await openTab({ tab: 'watched00001' });
    await until(() => watcher.frames.some((f) => f.type === 'site_visitor.joined'), 'joined');
    const joined = watcher.frames.find((f) => f.type === 'site_visitor.joined')!;
    expect(joined.data).toMatchObject({ websiteId: 'site_listed', visitor: { id: 'watched00001', page: '/products/shoe' } });

    tab.send(JSON.stringify({ v: 1, type: 'page', data: { page: '/checkout' } }));
    await until(() => watcher.frames.some((f) => f.type === 'site_visitor.updated'), 'updated');
    tab.close(1000);
    await until(() => watcher.frames.some((f) => f.type === 'site_visitor.left'), 'left');
    expect(watcher.frames.find((f) => f.type === 'site_visitor.left')!.data).toEqual({ websiteId: 'site_listed', id: 'watched00001' });

    expect(bystander.frames.filter((f) => f.type.startsWith('site_visitor'))).toEqual([]);
  });

  it('pass on only so many page changes for one website, however many tabs send them', async () => {
    const watcher = await agentSocket(agent);
    watcher.socket.send(JSON.stringify({ v: 1, type: 'site_visitors.watch', data: {} }));
    await list();
    await sleep(50);
    const tabs = [];
    for (let i = 0; i < 4; i++) tabs.push(await openTab({ tab: `flood0000${i}0` }, `198.51.100.${200 + i}`));
    for (let n = 0; n < 15; n++) for (const tab of tabs) tab.send(JSON.stringify({ v: 1, type: 'page', data: { page: `/p${n}` } }));
    await until(() => watcher.frames.some((f) => f.type === 'site_visitor.updated'), 'updates');
    await sleep(1500);
    // 60 changes were sent. Earlier tests may have used some of this website's window, so it is at most the cap.
    const passed = watcher.frames.filter((f) => f.type === 'site_visitor.updated').length;
    expect(passed).toBeGreaterThan(0);
    expect(passed).toBeLessThanOrEqual(HUB_UPDATES_PER_WINDOW);
    // The list itself is not capped: a read shows every tab's latest page.
    await until(async () => (await listed()).visitors.every((v) => v.page === '/p14'), 'latest pages');
  });
});

describe('writing to a visitor (ADR-0032 part 3)', () => {
  const tabIdOf = async () => String((await listed()).visitors[0]!.id);
  async function invitedTab() {
    const socket = await openTab({ invites: '1' });
    const frames: { type: string; data: { token: string; content: string; name: string | null } }[] = [];
    socket.addEventListener('message', (event) => {
      if (event.data !== 'pong') frames.push(JSON.parse(event.data as string));
    });
    await until(async () => (await listed()).total === 1, 'the tab');
    return { socket, frames, tab: await tabIdOf() };
  }
  const write = (tab: string, content: string, options: { token?: string; site?: string } = {}) =>
    call('POST', `${W}/site-visitors/${options.site ?? 'site_listed'}/${tab}/messages`, { token: options.token ?? agent, body: { content } });
  const visitorSession = async () => (await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_listed' }, origin: SITE }))).accessToken;

  it('reaches the tab, stores nothing, and starts the conversation from the member once answered', async () => {
    const { frames, tab } = await invitedTab();
    expect((await listed()).visitors[0]!.canWrite).toBe(true);
    const before = await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>();
    expect(await json(await write(tab, '  Need a hand choosing a size?  '))).toEqual({ status: 'sent' });
    await until(() => frames.length === 1, 'the invite');
    expect(frames[0]!.type).toBe('invite');
    expect(frames[0]!.data.content).toBe('Need a hand choosing a size?');
    // The website does not show its team's names.
    expect(frames[0]!.data.name).toBeNull();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>()).toEqual(before);

    const token = await visitorSession();
    const body = { clientMessageId: 'invite-answer-1', content: 'Yes please', invite: frames[0]!.data.token };
    const started = await json<{ id: string }>(await call('POST', '/api/v1/widget/conversations', { token, origin: SITE, body }));
    const rows = await env.DB.prepare(`SELECT seq, sender_type AS type, sender_id AS sender, content FROM messages WHERE conversation_id = ?1 ORDER BY seq`).bind(started.id).all();
    expect(rows.results).toEqual([
      { seq: 1, type: 'member', sender: 'mem_a', content: 'Need a hand choosing a size?' },
      { seq: 2, type: 'visitor', sender: expect.any(String), content: 'Yes please' },
    ]);
    expect(await env.DB.prepare(`SELECT assigned_member_id AS a FROM conversations WHERE id = ?1`).bind(started.id).first()).toEqual({ a: 'mem_a' });
    // A retry, and the same invite answered again, add nothing.
    await call('POST', '/api/v1/widget/conversations', { token, origin: SITE, body });
    await call('POST', `/api/v1/widget/conversations/${started.id}/messages`, { token, origin: SITE, body: { clientMessageId: 'invite-answer-2', content: 'Hello?', invite: frames[0]!.data.token } });
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?1 AND sender_type = 'member'`).bind(started.id).first<{ n: number }>();
    expect(count!.n).toBe(1);
    // The visitor sees it as the team's.
    const seen = await json<{ data: { sender: { type: string } }[] }>(await call('GET', `/api/v1/widget/conversations/${started.id}/messages`, { token, origin: SITE }));
    expect(seen.data.map((m) => m.sender.type)).toEqual(['member', 'visitor', 'visitor']);
  });

  it('lets one invite start only a few conversations, so it cannot be used again and again in the member’s name', async () => {
    const { frames, tab } = await invitedTab();
    await write(tab, 'Can I help?');
    await until(() => frames.length === 1, 'the invite');
    const invite = frames[0]!.data.token;
    const fromMember: number[] = [];
    for (let i = 0; i < 4; i++) {
      const started = await json<{ id: string }>(await call('POST', '/api/v1/widget/conversations', { token: await visitorSession(), origin: SITE, body: { clientMessageId: `invite-reuse-${i}`, content: 'Hi', invite } }));
      fromMember.push((await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?1 AND sender_type = 'member'`).bind(started.id).first<{ n: number }>())!.n);
    }
    // Three uses allow for retries; after that the visitor's own words still go in, without the member's.
    expect(fromMember).toEqual([1, 1, 1, 0]);
  });

  it('names the member where the website shows its team names', async () => {
    await env.DB.prepare(`UPDATE websites SET settings_json = '{"showVisitors":true,"showAgentNames":true}' WHERE id = 'site_listed'`).run();
    try {
      const { frames, tab } = await invitedTab();
      await write(tab, 'Hi there');
      await until(() => frames.length === 1, 'the invite');
      expect(frames[0]!.data.name).toBe('Ana Agent');
    } finally {
      await env.DB.prepare(`UPDATE websites SET settings_json = '{"showVisitors":true}' WHERE id = 'site_listed'`).run();
    }
  });

  it('says when the tab is gone, or its widget too old to show it', async () => {
    expect(await json(await write('tab_not_here', 'Hi'))).toEqual({ status: 'gone' });
    await openTab();
    await until(async () => (await listed()).total === 1, 'the tab');
    expect((await listed()).visitors[0]!.canWrite).toBe(false);
    expect(await json(await write(await tabIdOf(), 'Hi'))).toEqual({ status: 'unsupported' });
  });

  it('refuses another workspace, a website without the list, and empty words', async () => {
    const { tab } = await invitedTab();
    expect((await write(tab, 'Hi', { token: other })).status).toBe(404);
    expect((await write(tab, 'Hi', { site: 'site_two' })).status).toBe(404);
    expect((await write(tab, 'Hi', { site: 'site_quiet' })).status).toBe(404);
    expect((await write(tab, '   ')).status).toBe(400);
  });

  it('ignores a token that is not a member message for this website', async () => {
    const token = await visitorSession();
    const started = await json<{ id: string }>(await call('POST', '/api/v1/widget/conversations', { token, origin: SITE, body: { clientMessageId: 'invite-forged-1', content: 'Hi', invite: token } }));
    const rows = await env.DB.prepare(`SELECT sender_type AS type FROM messages WHERE conversation_id = ?1`).bind(started.id).all();
    expect(rows.results).toEqual([{ type: 'visitor' }]);
    expect(await env.DB.prepare(`SELECT assigned_member_id AS a FROM conversations WHERE id = ?1`).bind(started.id).first()).toEqual({ a: null });
  });
});
