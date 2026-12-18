/** Automation rules (ADR-0040 step 1): the rules API, and the engine, run by hand from the jobs dispatch queued. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { containsAnyWord } from '@openchat/core';
import type { JobEnvelope } from '@openchat/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { AUTOMATION_RUN_JOB, runAutomationJob } from '../src/automation';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const W2 = '/api/v1/workspaces/work_2';

const jobs: JobEnvelope[] = [];
const testEnv = {
  ...env,
  JOBS_QUEUE: { send: async (job: JobEnvelope) => void jobs.push(job), sendBatch: async (messages: { body: JobEnvelope }[]) => void jobs.push(...messages.map((m) => m.body)) },
  EMAIL_QUEUE: { send: async () => undefined, sendBatch: async () => undefined },
} as unknown as Env;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `198.51.100.${(++counter % 250) + 1}`,
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;

let boss = '';
let agent = '';
let other = '';

interface Rule { id: string; name: string; enabled: boolean; position: number; trigger: string; conditions: unknown[]; actions: unknown[] }
type RuleBody = { name?: string; trigger?: string; includeFirstMessage?: boolean; enabled?: boolean; conditions?: unknown[]; actions?: unknown[] };

async function createRule(body: RuleBody): Promise<Rule> {
  const response = await call('POST', `${W}/automation-rules`, { token: boss, body: { name: 'Rule', trigger: 'conversation_started', conditions: [], ...body } });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
  return json<Rule>(response);
}

/** Runs the automation jobs queued so far, as the queue would. */
async function drain(): Promise<JobEnvelope[]> {
  const queued = jobs.filter((j) => j.type === AUTOMATION_RUN_JOB);
  jobs.length = 0;
  for (const job of queued) await runAutomationJob(job, testEnv);
  return queued;
}

let visitorToken = '';
async function startConversation(content = 'Hello'): Promise<string> {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: SITE }));
  visitorToken = session.accessToken;
  const response = await call('POST', '/api/v1/widget/conversations', { token: visitorToken, origin: SITE, body: { clientMessageId: `automation-message-${++counter}`, content, language: 'en-GB' } });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await json<{ id: string }>(response)).id;
}
async function customerWrites(conversationId: string, content: string) {
  const response = await call('POST', `/api/v1/widget/conversations/${conversationId}/messages`, { token: visitorToken, origin: SITE, body: { clientMessageId: `automation-message-${++counter}`, content } });
  expect(response.status).toBe(201);
}

const conversation = (id: string) => env.DB.prepare(`SELECT team_id AS teamId, assigned_member_id AS assignee, status FROM conversations WHERE id = ?1`).bind(id).first<{ teamId: string | null; assignee: string | null; status: string }>();
const tagsOf = async (id: string) => (await env.DB.prepare(`SELECT tag_id AS t FROM conversation_tags WHERE conversation_id = ?1 ORDER BY tag_id`).bind(id).all<{ t: string }>()).results.map((r) => r.t);
const notesOf = async (id: string) =>
  (await env.DB.prepare(`SELECT content, sender_type || ':' || sender_id AS sender, visibility FROM messages WHERE conversation_id = ?1 AND message_type = 'internal_note' ORDER BY seq`).bind(id).all<{ content: string; sender: string; visibility: string }>()).results;
const runsOf = async (ruleId: string) => (await json<{ data: { conversationId: string; outcome: string }[] }>(await call('GET', `${W}/automation-rules/${ruleId}/runs`, { token: boss }))).data;

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(
    ['automation_runs', 'automation_rules', 'conversation_tags', 'tags', 'api_keys', 'team_members', 'routing_rules', 'teams', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_s', 'boss@example.com', 'Sam Boss', ?1, 1, 1), ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1), ('user_o', 'other@example.com', 'Oz Other', ?1, 1, 1)`,
    ).bind(hash),
    env.DB.prepare(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1), ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1), ('mem_o', 'work_2', 'user_o', 'supervisor', 'active', 1, 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_shop', 'work_1', 'Shop', 'key_shop', ?1, '{}', 1, 1), ('site_two', 'work_2', 'Theirs', 'key_two', ?1, '{}', 1, 1)`,
    ).bind(JSON.stringify([SITE])),
    env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, auto_assign, created_at, updated_at) VALUES ('team_billing', 'work_1', 'Billing', 0, 1, 1), ('team_sales', 'work_1', 'Sales', 0, 1, 1), ('team_theirs', 'work_2', 'Theirs', 0, 1, 1)`),
    env.DB.prepare(`INSERT INTO team_members (workspace_id, team_id, member_id, created_at) VALUES ('work_1', 'team_sales', 'mem_a', 1)`),
    env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_billing', 'work_1', 'billing', 1), ('tag_vip', 'work_1', 'vip', 1), ('tag_theirs', 'work_2', 'theirs', 1)`),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
  other = await login('other@example.com');
});

beforeEach(async () => {
  await env.DB.batch(['automation_runs', 'automation_rules', 'routing_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare(`UPDATE websites SET settings_json = '{}' WHERE id = 'site_shop'`).run();
  await env.DB.prepare(`UPDATE teams SET auto_assign = 0`).run();
  jobs.length = 0;
});

describe('the rules API', () => {
  it('is for supervisors, adds rules last, reorders them, and audits every change', async () => {
    expect((await call('GET', `${W}/automation-rules`, { token: agent })).status).toBe(403);
    expect((await call('POST', `${W}/automation-rules`, { token: agent, body: { name: 'No', trigger: 'conversation_started', conditions: [], actions: [{ type: 'set_status', status: 'pending' }] } })).status).toBe(403);
    const first = await createRule({ name: 'First', actions: [{ type: 'add_tag', tagId: 'tag_vip' }] });
    const second = await createRule({ name: 'Second', trigger: 'customer_message', includeFirstMessage: true, conditions: [{ type: 'message_contains', words: ['refund'] }], actions: [{ type: 'set_team', teamId: 'team_billing' }] });
    expect([first.position, second.position]).toEqual([0, 1]);
    expect(second).toMatchObject({ enabled: true, trigger: 'customer_message', includeFirstMessage: true });

    const reordered = await json<{ data: Rule[] }>(await call('PUT', `${W}/automation-rules/order`, { token: boss, body: { ruleIds: [second.id, first.id] } }));
    expect(reordered.data.map((r) => r.name)).toEqual(['Second', 'First']);
    // Every rule, once.
    for (const ruleIds of [[second.id], [second.id, second.id], [second.id, first.id, 'arul_nope']]) {
      const refused = await call('PUT', `${W}/automation-rules/order`, { token: boss, body: { ruleIds } });
      expect([refused.status, (await json(refused)).code]).toEqual([409, 'order_mismatch']);
    }

    const off = await json<Rule>(await call('PATCH', `${W}/automation-rules/${first.id}`, { token: boss, body: { enabled: false } }));
    expect(off.enabled).toBe(false);
    const renamed = await json<Rule>(await call('PATCH', `${W}/automation-rules/${first.id}`, { token: boss, body: { name: 'Renamed', actions: [{ type: 'remove_tag', tagId: 'tag_vip' }] } }));
    expect(renamed).toMatchObject({ name: 'Renamed', actions: [{ type: 'remove_tag', tagId: 'tag_vip' }], conditions: [] });
    expect((await call('DELETE', `${W}/automation-rules/${first.id}`, { token: boss })).status).toBe(204);
    expect((await call('DELETE', `${W}/automation-rules/${first.id}`, { token: boss })).status).toBe(404);

    const actions = (await env.DB.prepare(`SELECT action FROM audit_log WHERE workspace_id = 'work_1' AND action LIKE 'automation.%' ORDER BY created_at, rowid`).all<{ action: string }>()).results.map((r) => r.action);
    expect(actions).toEqual(['automation.created', 'automation.created', 'automation.reordered', 'automation.disabled', 'automation.updated', 'automation.deleted']);
  });

  it('refuses unknown kinds, old follow-up actions, words on the start trigger, and what another workspace owns', async () => {
    const post = (body: RuleBody) => call('POST', `${W}/automation-rules`, { token: boss, body: { name: 'Bad', trigger: 'conversation_started', conditions: [], actions: [{ type: 'set_status', status: 'pending' }], ...body } });
    const status = async (body: RuleBody) => {
      const r = await post(body);
      return [r.status, (await json(r)).code];
    };
    expect(await status({ trigger: 'conversation_inactive' })).toEqual([400, 'validation_failed']);
    expect(await status({ actions: [{ type: 'send_message', content: 'Hi', savedReplyId: 'srep_1' }] })).toEqual([400, 'validation_failed']);
    expect(await status({ actions: [{ type: 'send_email', template: 'follow_up' }] })).toEqual([400, 'validation_failed']);
    expect(await status({ actions: [{ type: 'set_status', status: 'open' }] })).toEqual([400, 'validation_failed']);
    expect(await status({ conditions: [{ type: 'mood', is: 'happy' }] })).toEqual([400, 'validation_failed']);
    expect(await status({ conditions: [{ type: 'team', teamIds: ['team_billing'], extra: 1 }] })).toEqual([400, 'validation_failed']);
    expect(await status({ actions: [] })).toEqual([400, 'validation_failed']);
    expect(await status({ actions: Array.from({ length: 6 }, () => ({ type: 'set_status', status: 'pending' })) })).toEqual([400, 'validation_failed']);
    expect(await status({ conditions: [{ type: 'message_contains', words: ['refund'] }] })).toEqual([400, 'validation_failed']);
    expect(await status({ actions: [{ type: 'set_team', teamId: 'team_theirs' }] })).toEqual([400, 'invalid_rule']);
    expect(await status({ actions: [{ type: 'add_tag', tagId: 'tag_theirs' }] })).toEqual([400, 'invalid_rule']);
    expect(await status({ actions: [{ type: 'assign', memberId: 'mem_o' }] })).toEqual([400, 'invalid_rule']);
    expect(await status({ conditions: [{ type: 'website', websiteIds: ['site_two'] }] })).toEqual([400, 'invalid_rule']);
    expect((await json<{ data: unknown[] }>(await call('GET', `${W}/automation-rules`, { token: boss }))).data).toEqual([]);
  });

  it('holds 50 rules a workspace, not counting follow-up email rules, which keep their own 10', async () => {
    await env.DB.prepare(
      `INSERT INTO automation_rules (id, workspace_id, name, trigger_type, conditions_json, actions_json, enabled, created_at, updated_at)
       VALUES ('arul_follow', 'work_1', 'Follow-up', 'conversation_inactive', '{"inactiveMinutes":60}', '[{"type":"send_email","template":"follow_up"}]', 1, 1, 1)`,
    ).run();
    await env.DB.batch(
      Array.from({ length: 50 }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO automation_rules (id, workspace_id, name, trigger_type, conditions_json, actions_json, enabled, position, created_at, updated_at)
           VALUES (?1, 'work_1', 'Full', 'conversation_started', '{"includeFirstMessage":false,"all":[]}', '[{"type":"add_tag","tagId":"tag_vip"}]', 0, ?2, 1, 1)`,
        ).bind(`arul_full${i}`, i),
      ),
    );
    const full = await call('POST', `${W}/automation-rules`, { token: boss, body: { name: 'One more', trigger: 'conversation_started', conditions: [], actions: [{ type: 'add_tag', tagId: 'tag_vip' }] } });
    expect([full.status, (await json(full)).code]).toEqual([409, 'too_many_rules']);
    const listed = await json<{ data: Rule[]; limit: number }>(await call('GET', `${W}/automation-rules`, { token: boss }));
    expect([listed.data.length, listed.limit, listed.data.some((r) => r.id === 'arul_follow')]).toEqual([50, 50, false]);
    // The follow-up rules are their own: still listed, still changeable, not reachable here.
    expect((await call('GET', `${W}/follow-up-rules`, { token: boss })).status).toBe(200);
    expect((await call('PATCH', `${W}/automation-rules/arul_follow`, { token: boss, body: { name: 'Mine now' } })).status).toBe(404);
    expect((await call('DELETE', `${W}/automation-rules/arul_follow`, { token: boss })).status).toBe(404);
    const followUp = await call('POST', `${W}/follow-up-rules`, { token: boss, body: { name: 'Another', inactiveMinutes: 120, enabled: true } });
    expect(followUp.status).toBe(201);
  });

  it('lets API keys read rules and runs, never change them', async () => {
    const rule = await createRule({ actions: [{ type: 'add_tag', tagId: 'tag_vip' }] });
    const key = (await json<{ key: string }>(await call('POST', `${W}/api-keys`, { token: boss, body: { name: 'Script', scope: 'write' } }))).key;
    expect((await call('GET', `${W}/automation-rules`, { token: key })).status).toBe(200);
    expect((await call('GET', `${W}/automation-rules/${rule.id}/runs`, { token: key })).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', `${W}/automation-rules`, { name: 'Key', trigger: 'conversation_started', conditions: [], actions: [{ type: 'add_tag', tagId: 'tag_vip' }] }],
      ['PATCH', `${W}/automation-rules/${rule.id}`, { enabled: false }],
      ['PUT', `${W}/automation-rules/order`, { ruleIds: [rule.id] }],
      ['DELETE', `${W}/automation-rules/${rule.id}`, undefined],
    ] as const) {
      const response = await call(method, path, { token: key, body });
      expect([method, response.status, (await json(response)).code]).toEqual([method, 403, 'api_key_not_allowed']);
    }
  });

  it("is a 404 for another workspace's rules, runs and timeline", async () => {
    const rule = await createRule({ actions: [{ type: 'add_tag', tagId: 'tag_vip' }] });
    const id = await startConversation();
    await drain();
    // Their own workspace's path, with our IDs.
    expect((await call('PATCH', `${W2}/automation-rules/${rule.id}`, { token: other, body: { enabled: false } })).status).toBe(404);
    expect((await call('DELETE', `${W2}/automation-rules/${rule.id}`, { token: other })).status).toBe(404);
    expect((await call('GET', `${W2}/automation-rules/${rule.id}/runs`, { token: other })).status).toBe(404);
    expect((await call('GET', `${W2}/conversations/${id}/events`, { token: other })).status).toBe(404);
    const theirOrder = await call('PUT', `${W2}/automation-rules/order`, { token: other, body: { ruleIds: [rule.id] } });
    expect(theirOrder.status).toBe(409);
    expect((await json<{ data: unknown[] }>(await call('GET', `${W2}/automation-rules`, { token: other }))).data).toEqual([]);
    // Our workspace's path: they are not a member.
    for (const [method, path] of [
      ['GET', `${W}/automation-rules`],
      ['GET', `${W}/automation-rules/${rule.id}/runs`],
      ['DELETE', `${W}/automation-rules/${rule.id}`],
      ['GET', `${W}/conversations/${id}/events`],
    ] as const) {
      expect([path, (await call(method, path, { token: other })).status]).toEqual([path, 404]);
    }
    expect((await call('GET', `${W}/automation-rules`, { token: boss }).then((r) => json<{ data: Rule[] }>(r))).data[0]!.enabled).toBe(true);
  });
});

describe('the engine', () => {
  it('runs every matching rule when a conversation starts, in order, and the timeline names the rule', async () => {
    await createRule({ name: 'To billing', actions: [{ type: 'set_team', teamId: 'team_billing' }, { type: 'add_tag', tagId: 'tag_billing' }] });
    // Sees what the first did: the team is Billing by now.
    await createRule({ name: 'Billing note', conditions: [{ type: 'team', teamIds: ['team_billing'] }], actions: [{ type: 'add_note', content: 'Check the invoice' }, { type: 'assign', memberId: 'mem_a' }, { type: 'set_status', status: 'pending' }] });
    await createRule({ name: 'Off', enabled: false, actions: [{ type: 'add_tag', tagId: 'tag_vip' }] });
    await createRule({ name: 'Not met', conditions: [{ type: 'status', statuses: ['resolved'] }], actions: [{ type: 'add_tag', tagId: 'tag_vip' }] });
    const id = await startConversation();
    const queued = await drain();
    expect(queued.map((j) => j.payload)).toEqual([{ trigger: 'conversation_started', conversationId: id }]);
    expect(await conversation(id)).toEqual({ teamId: 'team_billing', assignee: 'mem_a', status: 'pending' });
    expect(await tagsOf(id)).toEqual(['tag_billing']);
    expect(await notesOf(id)).toEqual([{ content: 'Check the invoice', sender: 'member:mem_s', visibility: 'internal' }]);

    const events = await json<{ data: { type: string; actor: { type: string }; automation: { ruleName: string } | null; details: Record<string, unknown> }[] }>(await call('GET', `${W}/conversations/${id}/events`, { token: agent }));
    const byRule = events.data.filter((e) => e.automation).map((e) => [e.type, e.automation!.ruleName, e.actor.type]);
    expect(byRule).toEqual([
      ['team_changed', 'To billing', 'system'],
      ['tags_changed', 'To billing', 'system'],
      ['assigned', 'Billing note', 'system'],
      ['status_changed', 'Billing note', 'system'],
    ]);
    const messages = await json<{ data: { type: string; automation?: { ruleName: string } }[] }>(await call('GET', `${W}/conversations/${id}/messages`, { token: agent }));
    expect(messages.data.find((m) => m.type === 'internal_note')?.automation?.ruleName).toBe('Billing note');
    // Published: nothing waits for the sweep.
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE workspace_id = 'work_1' AND dispatched_at IS NULL`).first('n')).toBe(0);
  });

  it('does nothing twice for the same event, and starts no rule by what a rule did', async () => {
    const tagger = await createRule({ name: 'Tag', actions: [{ type: 'add_tag', tagId: 'tag_vip' }, { type: 'add_note', content: 'Once' }] });
    const onMessage = await createRule({ name: 'On message', trigger: 'customer_message', includeFirstMessage: true, actions: [{ type: 'add_note', content: 'Customer wrote' }] });
    const id = await startConversation();
    const queued = jobs.filter((j) => j.type === AUTOMATION_RUN_JOB);
    await drain();
    // The same jobs again, as a queue may deliver them.
    for (const job of queued) await runAutomationJob(job, testEnv);
    expect((await notesOf(id)).map((n) => n.content).sort()).toEqual(['Customer wrote', 'Once']);
    expect(await runsOf(tagger.id)).toEqual([expect.objectContaining({ conversationId: id, outcome: 'done' })]);
    expect((await runsOf(onMessage.id)).length).toBe(1);
    // The rule's note and changes queued no new automation: only the customer starts rules.
    expect(jobs.filter((j) => j.type === AUTOMATION_RUN_JOB)).toEqual([]);
  });

  it('runs on each customer message, the first only when the rule says so, and matches whole words', async () => {
    const words = await createRule({ name: 'Refunds', trigger: 'customer_message', conditions: [{ type: 'message_contains', words: ['refund', 'Money back'] }], actions: [{ type: 'add_tag', tagId: 'tag_billing' }] });
    const id = await startConversation('I want a refund');
    await drain();
    // The first message does not count for this rule.
    expect(await tagsOf(id)).toEqual([]);
    await customerWrites(id, 'Refunded already?');
    await drain();
    expect(await tagsOf(id)).toEqual([]);
    await customerWrites(id, 'I want my MONEY BACK!');
    await drain();
    expect(await tagsOf(id)).toEqual(['tag_billing']);
    expect((await runsOf(words.id)).length).toBe(1);
    // A member's reply starts nothing.
    await call('POST', `${W}/conversations/${id}/messages`, { token: agent, body: { clientMessageId: `automation-message-${++counter}`, content: 'refund' } });
    expect(jobs.filter((j) => j.type === AUTOMATION_RUN_JOB)).toEqual([]);

    expect(containsAnyWord('Rückerstattung bitte', ['rückerstattung'])).toBe(true);
    expect(containsAnyWord('a refund.', ['refund'])).toBe(true);
    expect(containsAnyWord('refunding', ['refund'])).toBe(false);
    expect(containsAnyWord('price (USD)?', ['(usd)'])).toBe(true);
  });

  it('checks the website, channel, language, status, tags and contact attributes', async () => {
    const tag = (tagId: string, conditions: unknown[]) => ({ trigger: 'customer_message', includeFirstMessage: true, conditions, actions: [{ type: 'add_tag', tagId }] });
    await createRule(tag('tag_vip', [{ type: 'website', websiteIds: ['site_shop'] }, { type: 'channel', channels: ['web'] }, { type: 'language', languages: ['en'] }, { type: 'status', statuses: ['open'] }, { type: 'attribute', key: 'plan', value: 'pro' }]));
    // Each fails one condition.
    await createRule(tag('tag_billing', [{ type: 'channel', channels: ['whatsapp'] }]));
    await createRule(tag('tag_billing', [{ type: 'language', languages: ['de'] }]));
    await createRule(tag('tag_billing', [{ type: 'tag', tagId: 'tag_billing', has: true }]));
    await createRule(tag('tag_billing', [{ type: 'attribute', key: 'plan', value: 'free' }]));
    await createRule(tag('tag_billing', [{ type: 'team', teamIds: ['team_sales'] }]));
    const id = await startConversation();
    await env.DB.prepare(`UPDATE contacts SET attributes_json = '{"plan":"Pro"}' WHERE id = (SELECT contact_id FROM conversations WHERE id = ?1)`).bind(id).run();
    // conversation_started ran too, with no rules for it.
    await drain();
    await customerWrites(id, 'Hi again');
    await drain();
    expect(await tagsOf(id)).toEqual(['tag_vip']);
  });

  it('checks opening hours, inside and outside', async () => {
    await createRule({ name: 'Closed', conditions: [{ type: 'opening_hours', inside: false }], actions: [{ type: 'add_tag', tagId: 'tag_billing' }] });
    await createRule({ name: 'Open', conditions: [{ type: 'opening_hours', inside: true }], actions: [{ type: 'add_tag', tagId: 'tag_vip' }] });
    // No hours: always open.
    const always = await startConversation();
    await drain();
    expect(await tagsOf(always)).toEqual(['tag_vip']);
    await env.DB.prepare(`UPDATE websites SET settings_json = ?1 WHERE id = 'site_shop'`).bind(JSON.stringify({ openingHours: { timeZone: 'Europe/London', days: [null, null, null, null, null, null, null] } })).run();
    const closed = await startConversation();
    await drain();
    expect(await tagsOf(closed)).toEqual(['tag_billing']);
    const day = { open: '00:00', close: '24:00' };
    await env.DB.prepare(`UPDATE websites SET settings_json = ?1 WHERE id = 'site_shop'`).bind(JSON.stringify({ openingHours: { timeZone: 'Asia/Tokyo', days: [day, day, day, day, day, day, day] } })).run();
    const open = await startConversation();
    await drain();
    expect(await tagsOf(open)).toEqual(['tag_vip']);
  });

  it("assigns to the team's automatic assignment, removes tags and resolves, recording refusals", async () => {
    await createRule({ name: 'Sales', actions: [{ type: 'set_team', teamId: 'team_sales' }, { type: 'assign_automatically' }, { type: 'add_tag', tagId: 'tag_vip' }] });
    const removing = await createRule({ name: 'Untag', trigger: 'customer_message', conditions: [{ type: 'tag', tagId: 'tag_vip', has: true }], actions: [{ type: 'remove_tag', tagId: 'tag_vip' }, { type: 'set_status', status: 'resolved' }] });
    const id = await startConversation();
    await drain();
    // The team does not assign automatically, and nobody is connected: it waits, and the run says so.
    const [sales] = (await json<{ data: Rule[] }>(await call('GET', `${W}/automation-rules`, { token: boss }))).data;
    expect((await runsOf(sales!.id))[0]!.outcome).toBe('not_assigned');
    expect(await conversation(id)).toEqual({ teamId: 'team_sales', assignee: null, status: 'open' });
    expect(await tagsOf(id)).toEqual(['tag_vip']);
    await customerWrites(id, 'Thanks, all good');
    await drain();
    expect(await tagsOf(id)).toEqual([]);
    expect((await conversation(id))!.status).toBe('resolved');
    expect((await runsOf(removing.id))[0]!.outcome).toBe('done');
  });

  it('records a deleted team or tag as a refusal, and leaves spam alone', async () => {
    await env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_gone', 'work_1', 'gone', 1)`).run();
    const rule = await createRule({ name: 'Gone', actions: [{ type: 'add_tag', tagId: 'tag_gone' }, { type: 'set_status', status: 'pending' }] });
    await env.DB.prepare(`DELETE FROM tags WHERE id = 'tag_gone'`).run();
    const id = await startConversation();
    await drain();
    expect((await runsOf(rule.id))[0]!.outcome).toBe('gone');
    // The other action still ran.
    expect((await conversation(id))!.status).toBe('pending');

    const spam = await startConversation();
    await env.DB.prepare(`UPDATE conversations SET spam_at = 1 WHERE id = ?1`).bind(spam).run();
    await drain();
    expect((await runsOf(rule.id)).map((r) => r.conversationId)).toEqual([id]);
  });

  it("refuses a note when the member who last saved the rule is gone, and does the rest", async () => {
    const rule = await createRule({ name: 'Orphan', actions: [{ type: 'add_note', content: 'Nobody to write it' }, { type: 'add_tag', tagId: 'tag_vip' }] });
    await env.DB.prepare(`UPDATE automation_rules SET edited_by_member_id = 'mem_gone' WHERE id = ?1`).bind(rule.id).run();
    const id = await startConversation();
    await drain();
    expect((await runsOf(rule.id))[0]!.outcome).toBe('no_author');
    expect(await notesOf(id)).toEqual([]);
    expect(await tagsOf(id)).toEqual(['tag_vip']);
  });
});
