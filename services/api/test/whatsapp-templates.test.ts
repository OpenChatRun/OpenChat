/** WhatsApp message templates (ADR-0034 step 1): reading them from Meta, and which can be sent. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';
const withKey = { ...env, DATA_ENCRYPTION_KEY: JSON.stringify({ active: generateDataKey(1) }) } as unknown as Env;
const ADMIN = '/api/v1/admin/workspaces/work_1/websites/site_1/whatsapp';
const LIST = '/api/v1/workspaces/work_1/websites/site_1/whatsapp/templates';
const KEYS = { phoneNumberId: '1065550001', businessAccountId: '2045550002', accessToken: 'EAAG-first-token', appSecret: 'first-app-secret' };

let counter = 0;
async function call(method: string, path: string, options: { token?: string | undefined; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'cf-connecting-ip': `198.51.100.${++counter % 250}` };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }), withKey, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const template = (name: string, components: unknown[], extra: Record<string, unknown> = {}) => ({ id: `meta_${name}`, name, language: 'en_US', status: 'APPROVED', category: 'UTILITY', components, ...extra });
const body = (text: string) => ({ type: 'BODY', text });

const TEMPLATES = [
  template('answer_ready', [{ type: 'HEADER', format: 'TEXT', text: 'About {{1}}' }, body('Hi {{1}}, we have an answer to {{2}}. Reply to read it.'), { type: 'FOOTER', text: 'Shop Ltd' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Show me' }, { type: 'URL', text: 'Help', url: 'https://shop.example/help' }] }]),
  template('order_named', [body('Your order {{order}} is on its way, {{name}}. {{order}} again.')], { parameter_format: 'NAMED' }),
  template('photo_header', [{ type: 'HEADER', format: 'IMAGE' }, body('Look')]),
  template('track_link', [body('Track it'), { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Track', url: 'https://shop.example/t/{{1}}' }] }]),
  template('copy_code', [body('Your code'), { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: 'ABC' }] }]),
  template('summer_sale', [body('20% off')], { category: 'MARKETING' }),
  template('waiting', [body('Pending one')], { status: 'PENDING' }),
];

/** Meta's Graph API: what connecting asks, and the templates, two to a page. */
function fakeMeta(options: { templates?: () => unknown[]; down?: () => boolean; refuse?: boolean } = {}) {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'graph.facebook.com') return realFetch(input, init);
    const [, , id, edge] = url.pathname.split('/');
    calls.push(`${edge ?? id}${url.searchParams.get('after') ? `@${url.searchParams.get('after')}` : ''}`);
    if (edge === 'message_templates') {
      if (options.down?.()) throw new TypeError('network');
      if (options.refuse) return Response.json({ error: { code: 190 } }, { status: 401 });
      const all = (options.templates ?? (() => TEMPLATES))();
      const start = Number(url.searchParams.get('after') ?? 0);
      const next = start + 2 < all.length;
      return Response.json({ data: all.slice(start, start + 2), paging: { cursors: { after: String(start + 2) }, ...(next ? { next: 'https://graph.facebook.com/next' } : {}) } });
    }
    if (!edge) return Response.json({ display_phone_number: '+44 7700 900123', verified_name: 'Shop Ltd', id });
    if (edge === 'phone_numbers') return Response.json({ data: [{ id: KEYS.phoneNumberId }] });
    if (edge === 'subscribed_apps') return Response.json({ success: true });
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
  await env.DB.batch(['audit_log', 'whatsapp_templates', 'whatsapp_connections', 'websites', 'workspace_members', 'auth_sessions', 'auth_tokens', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', 'https://chat.example.com/', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    ...['boss', 'agent', 'other'].map((u) => env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 1)`).bind(`user_${u}`, `${u}@example.com`, u, hash, u === 'boss' ? 1 : 0)),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_agent', 'work_1', 'user_agent', 'agent', 'active', 1, 1), ('mem_other', 'work_2', 'user_other', 'supervisor', 'active', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_1', 'work_1', 'Shop', 'key_1', 1, 1), ('site_2', 'work_2', 'Other', 'key_2', 1, 1)`),
  ]);
  for (const u of ['boss', 'agent', 'other']) {
    const response = await call('POST', '/api/v1/auth/login', { body: { email: `${u}@example.com`, password: PASSWORD, clientType: 'mobile' } });
    tokens[u] = ((await response.json()) as { accessToken: string }).accessToken;
  }
  fakeMeta();
  expect((await call('PUT', ADMIN, { token: tokens.boss, body: KEYS })).status).toBe(200);
  vi.restoreAllMocks();
});
afterEach(() => vi.restoreAllMocks());

interface Template {
  id: string;
  name: string;
  category: string;
  status: string;
  offered: boolean;
  reason: string | null;
  header: string | null;
  body: string;
  footer: string | null;
  buttons: { type: string; text: string }[];
  headerVariables: string[];
  bodyVariables: string[];
}
interface Listed {
  syncedAt: string | null;
  stale: boolean;
  templates: Template[];
}
const list = async (query = '', token = tokens.agent) => call('GET', `${LIST}${query}`, { token });
const listed = async (query = '') => (await (await list(query)).json()) as Listed;

describe('WhatsApp templates (ADR-0034 step 1)', () => {
  it('reads every page from Meta, and says which can be sent and why the others cannot', async () => {
    const calls = fakeMeta();
    const result = await listed();
    expect(calls).toEqual(['message_templates', 'message_templates@2', 'message_templates@4', 'message_templates@6']);
    expect(result.stale).toBe(false);
    expect(result.syncedAt).not.toBeNull();
    const byName = Object.fromEntries(result.templates.map((t) => [t.name, t]));
    expect(byName.answer_ready).toMatchObject({
      category: 'utility',
      status: 'approved',
      offered: true,
      reason: null,
      header: 'About {{1}}',
      footer: 'Shop Ltd',
      buttons: [{ type: 'quick_reply', text: 'Show me' }, { type: 'url', text: 'Help' }],
      headerVariables: ['1'],
      bodyVariables: ['1', '2'],
    });
    expect(byName.order_named).toMatchObject({ offered: true, bodyVariables: ['order', 'name'] });
    expect(Object.fromEntries(result.templates.map((t) => [t.name, t.reason]))).toEqual({
      answer_ready: null,
      copy_code: 'button',
      order_named: null,
      photo_header: 'media_header',
      summer_sale: 'category',
      track_link: 'link_variable',
      waiting: 'not_approved',
    });
  });

  it('keeps a copy for five minutes, and reads Meta again when asked', async () => {
    const calls = fakeMeta();
    const first = await listed();
    calls.length = 0;
    const again = await listed();
    expect(calls).toEqual([]);
    expect(again.templates.map((t) => t.id)).toEqual(first.templates.map((t) => t.id));
    await listed('?refresh=true');
    expect(calls).toHaveLength(4);
  });

  it('follows what Meta has now, keeping the ID of a template that stays', async () => {
    let current = TEMPLATES;
    fakeMeta({ templates: () => current });
    const before = (await listed()).templates.find((t) => t.name === 'answer_ready')!;
    current = [TEMPLATES[0]!, template('new_one', [body('New')])];
    const after = await listed('?refresh=true');
    expect(after.templates.map((t) => t.name)).toEqual(['answer_ready', 'new_one']);
    expect(after.templates[0]!.id).toBe(before.id);
  });

  it('shows the copy, marked stale, when Meta cannot be reached, and says so when there is no copy', async () => {
    let down = true;
    fakeMeta({ down: () => down });
    const none = await list();
    expect(none.status).toBe(503);
    down = false;
    const fresh = await listed();
    down = true;
    const stale = await listed('?refresh=true');
    expect(stale.stale).toBe(true);
    expect(stale.syncedAt).toBe(fresh.syncedAt);
    expect(stale.templates).toHaveLength(TEMPLATES.length);
  });

  it('says when Meta refuses the token, rather than showing an old copy', async () => {
    fakeMeta();
    await listed();
    vi.restoreAllMocks();
    fakeMeta({ refuse: true });
    const response = await list('?refresh=true');
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe('whatsapp_token_invalid');
  });

  it('is for members of the workspace, and 404 for a website without WhatsApp turned on', async () => {
    fakeMeta();
    expect((await list('', tokens.other)).status).toBe(404);
    expect((await call('GET', '/api/v1/workspaces/work_2/websites/site_1/whatsapp/templates', { token: tokens.other })).status).toBe(404);
    expect((await call('GET', '/api/v1/workspaces/work_1/websites/site_2/whatsapp/templates', { token: tokens.agent })).status).toBe(404);
    expect((await call('PUT', ADMIN, { token: tokens.boss, body: { phoneNumberId: KEYS.phoneNumberId, businessAccountId: KEYS.businessAccountId, enabled: false } })).status).toBe(200);
    expect((await list()).status).toBe(404);
  });

  it('forgets the copy when the connection moves to another business account', async () => {
    fakeMeta();
    await listed();
    expect(((await env.DB.prepare(`SELECT COUNT(*) AS n FROM whatsapp_templates`).first<{ n: number }>())!.n)).toBe(TEMPLATES.length);
    vi.restoreAllMocks();
    fakeMeta();
    expect((await call('PUT', ADMIN, { token: tokens.boss, body: { phoneNumberId: KEYS.phoneNumberId, businessAccountId: '2045550003' } })).status).toBe(200);
    expect(((await env.DB.prepare(`SELECT COUNT(*) AS n FROM whatsapp_templates`).first<{ n: number }>())!.n)).toBe(0);
    expect(await env.DB.prepare(`SELECT templates_synced_at AS at FROM whatsapp_connections`).first()).toEqual({ at: null });
  });

  it('limits asking Meta again to 6 a minute for a website', async () => {
    fakeMeta();
    // Earlier tests in this minute share the website's count, so seven in a row reach it whatever came before.
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await list('?refresh=true')).status);
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(6);
    // The copy is still there without asking.
    expect((await list()).status).toBe(200);
  });
});
