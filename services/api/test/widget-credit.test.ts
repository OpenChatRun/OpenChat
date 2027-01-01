/** The widget's "Powered by OpenChat" line (ADR-0051): who decides, and what the bootstrap and the dashboard are told. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { widgetCreditMode, widgetCreditShown } from '@openchat/core';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const testEnv = env as unknown as Env;
const offEnv = { ...testEnv, WIDGET_CREDIT: 'off' } as Env;

let counter = 0;
async function call(path: string, options: { token?: string; origin?: string; env?: Env } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { headers: { 'cf-connecting-ip': `198.51.100.${++counter % 250}`, ...(options.origin ? { origin: options.origin } : {}), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) } }),
    options.env ?? testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;
const bootstrap = async (key: string, options: { env?: Env } = {}) => {
  const response = await call(`/api/v1/widget/bootstrap?websiteKey=${key}`, { origin: SITE, ...options });
  expect(response.status).toBe(200);
  return json<{ credit?: boolean; settings: Record<string, unknown> }>(response);
};

let free = '';
let required = '';

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(['outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  const origins = JSON.stringify([SITE]);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    // Only the installation writes credit_required, as OpenChat Cloud does for a free plan.
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, credit_required, created_at, updated_at) VALUES ('work_1', 'One', 'one', NULL, 1, 1), ('work_2', 'Two', 'two', 1, 1, 1), ('work_3', 'Three', 'three', 0, 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1), ('user_b', 'other@example.com', 'Bo Other', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1), ('mem_b', 'work_2', 'user_b', 'agent', 'active', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES
        ('site_shown', 'work_1', 'Shown', 'key_credit_shown', ?1, '{}', 1, 1),
        ('site_hidden', 'work_1', 'Hidden', 'key_credit_hidden', ?1, '{"hideCredit":true}', 1, 1),
        ('site_required', 'work_2', 'Required', 'key_credit_required', ?1, '{"hideCredit":true}', 1, 1),
        ('site_zero', 'work_3', 'Zero', 'key_credit_zero', ?1, '{"hideCredit":true}', 1, 1)`,
    ).bind(origins),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await worker.fetch(new Request(`${ORIGIN}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.251' }, body: JSON.stringify({ email, password: PASSWORD, clientType: 'mobile' }) }), testEnv, createExecutionContext()))).accessToken;
  free = await login('agent@example.com');
  required = await login('other@example.com');
});

describe('the rule', () => {
  it('is the installation first, then what it requires, then the website', () => {
    expect(widgetCreditMode('off', true)).toBe('off');
    expect(widgetCreditMode(undefined, true)).toBe('required');
    expect(widgetCreditMode('on', false)).toBe('optional');
    expect(widgetCreditShown({ hideCredit: true }, 'required')).toBe(true);
    expect(widgetCreditShown({ hideCredit: true }, 'optional')).toBe(false);
    expect(widgetCreditShown({}, 'optional')).toBe(true);
    expect(widgetCreditShown(undefined, 'optional')).toBe(true);
    expect(widgetCreditShown({}, 'off')).toBe(false);
    // Only true hides it: a value that is not a boolean does not.
    expect(widgetCreditShown({ hideCredit: 'yes' }, 'optional')).toBe(true);
  });
});

describe('the bootstrap', () => {
  it('asks for the line unless the website hid it', async () => {
    expect((await bootstrap('key_credit_shown')).credit).toBe(true);
    expect('credit' in (await bootstrap('key_credit_hidden'))).toBe(false);
  });

  it('asks for it whatever the website says when the installation requires it, and keeps the website’s choice', async () => {
    const body = await bootstrap('key_credit_required');
    expect(body.credit).toBe(true);
    expect(body.settings.hideCredit).toBe(true);
  });

  it('treats 0 as not required', async () => {
    expect('credit' in (await bootstrap('key_credit_zero'))).toBe(false);
  });

  it('never asks for it with WIDGET_CREDIT=off, required or not', async () => {
    for (const key of ['key_credit_shown', 'key_credit_hidden', 'key_credit_required']) expect('credit' in (await bootstrap(key, { env: offEnv }))).toBe(false);
  });
});

describe('the dashboard', () => {
  const mode = async (workspace: string, token: string, options: { env?: Env } = {}) => (await json<{ widgetCredit?: string; data: unknown[] }>(await call(`/api/v1/workspaces/${workspace}/websites`, { token, ...options }))).widgetCredit;

  it('is told who decides', async () => {
    expect(await mode('work_1', free)).toBe('optional');
    expect(await mode('work_2', required)).toBe('required');
    expect(await mode('work_1', free, { env: offEnv })).toBe('off');
    expect(await mode('work_2', required, { env: offEnv })).toBe('off');
  });

  it('says nothing of another workspace', async () => {
    expect((await call('/api/v1/workspaces/work_2/websites', { token: free })).status).toBe(404);
  });
});
