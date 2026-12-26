/**
 * Chatbot flows, step 1 (ADR-0042): saving them, starting one by a rule, buttons and typed answers, details kept on
 * the contact, checks and Do steps, hand-overs, a member taking over, time-outs, and versions. Jobs are run by hand,
 * as the queues would run them.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import type { JobEnvelope } from '@openchat/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AUTOMATION_RUN_JOB, runAutomationJob } from '../src/automation';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import { openDatabase } from '@openchat/database';
import { FLOW_RUN_JOB, runFlowJob, startFlow } from '../src/flows';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const W2 = '/api/v1/workspaces/work_2';

const jobs: JobEnvelope[] = [];
const queue = (into: JobEnvelope[]) => ({ send: async (job: JobEnvelope) => void into.push(job), sendBatch: async (messages: { body: JobEnvelope }[]) => void into.push(...messages.map((m) => m.body)) });
const testEnv = { ...env, JOBS_QUEUE: queue(jobs), NOTIFICATIONS_QUEUE: queue([]), EMAIL_QUEUE: queue([]), EMAIL_PROVIDER: 'console', SYSTEM_EMAIL_FROM: 'no-reply@mail.example.com' } as unknown as Env;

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
const statusAndCode = async (response: Response) => [response.status, response.status >= 400 ? (await json(response)).code : null];

let boss = '';
let agent = '';
let other = '';

type Step = Record<string, unknown> & { id: string; parent: { stepId: string; branch: string } | null; type: string };
interface Flow {
  id: string;
  name: string;
  enabled: boolean;
  versionId: string;
  steps: Step[];
}

const top = (step: Omit<Step, 'parent'>): Step => ({ parent: null, ...step }) as Step;
const under = (stepId: string, branch: string, step: Omit<Step, 'parent'>): Step => ({ parent: { stepId, branch }, ...step }) as Step;

/** Sales or Support, each with its own words; then the team. */
const SALES_OR_SUPPORT: Step[] = [
  top({ id: 'hello', type: 'message', content: 'Hi! Happy to help.' }),
  top({ id: 'which', type: 'question', content: 'What can we help with?', choices: [{ id: 'sales', label: 'Sales' }, { id: 'support', label: 'Support' }] }),
  under('which', 'sales', { id: 'sales-tag', type: 'do', actions: [{ type: 'add_tag', tagId: 'tag_sales' }] }),
  under('which', 'sales', { id: 'sales-words', type: 'message', content: 'Our sales team will be with you.' }),
  under('which', 'support', { id: 'support-words', type: 'message', content: 'Tell us what went wrong.' }),
];

const postFlow = (body: { name?: string; steps: Step[]; enabled?: boolean }, token = boss) => call('POST', `${W}/flows`, { token, body: { name: 'Welcome', ...body } });
async function createFlow(steps: Step[], name = 'Welcome'): Promise<Flow> {
  const response = await postFlow({ name, steps });
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
  return json<Flow>(response);
}
async function startedBy(flow: Flow, rule: Record<string, unknown> = {}): Promise<string> {
  const response = await call('POST', `${W}/automation-rules`, { token: boss, body: { name: `Start ${flow.name}`, trigger: 'conversation_started', conditions: [], actions: [{ type: 'start_flow', flowId: flow.id }], ...rule } });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await json<{ id: string }>(response)).id;
}

/** Runs the automation and flow jobs queued so far, and those they queue, until none are left. */
async function drain(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    const queued = jobs.filter((j) => j.type === AUTOMATION_RUN_JOB || j.type === FLOW_RUN_JOB);
    if (queued.length === 0) return;
    jobs.splice(0, jobs.length, ...jobs.filter((j) => j.type !== AUTOMATION_RUN_JOB && j.type !== FLOW_RUN_JOB));
    for (const job of queued) await (job.type === FLOW_RUN_JOB ? runFlowJob(job, testEnv) : runAutomationJob(job, testEnv));
  }
}

let visitorToken = '';
async function startConversation(content = 'Hello'): Promise<string> {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: SITE }));
  visitorToken = session.accessToken;
  const response = await call('POST', '/api/v1/widget/conversations', { token: visitorToken, origin: SITE, body: { clientMessageId: `flow-message-${++counter}`, content, language: 'en-GB' } });
  expect(response.status, await response.clone().text()).toBe(201);
  const id = (await json<{ id: string }>(response)).id;
  await drain();
  return id;
}
async function customerWrites(id: string, content: string, flowChoice?: { stepId: string; choiceId: string }) {
  const response = await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token: visitorToken, origin: SITE, body: { clientMessageId: `flow-message-${++counter}`, content, ...(flowChoice ? { flowChoice } : {}) } });
  expect(response.status, await response.clone().text()).toBe(201);
  await drain();
}
const memberWrites = async (id: string, content = 'Ana here') =>
  expect((await call('POST', `${W}/conversations/${id}/messages`, { token: agent, body: { clientMessageId: `flow-message-${++counter}`, type: 'text', content } })).status).toBe(201);

/** What the customer sees, as the widget reads it. */
const widgetMessages = async (id: string) =>
  (await json<{ data: { content: string; sender: { type: string }; greeting?: boolean; flow?: { stepId: string; choices: { id: string; label: string }[] } }[] }>(await call('GET', `/api/v1/widget/conversations/${id}/messages`, { token: visitorToken, origin: SITE }))).data;
const said = async (id: string) => (await widgetMessages(id)).map((m) => `${m.sender.type}: ${m.content}`);
const runOf = async (id: string) =>
  env.DB.prepare(`SELECT id, state, step_id AS stepId, attempts, outcome, version_id AS versionId FROM flow_runs WHERE conversation_id = ?1 ORDER BY started_at DESC LIMIT 1`)
    .bind(id)
    .first<{ id: string; state: string; stepId: string | null; attempts: number; outcome: string | null; versionId: string }>();
const tagsOf = async (id: string) => (await env.DB.prepare(`SELECT tag_id AS t FROM conversation_tags WHERE conversation_id = ?1`).bind(id).all<{ t: string }>()).results.map((r) => r.t);
const conversation = async (id: string) => env.DB.prepare(`SELECT assistant_state AS assistantState, status, contact_id AS contactId FROM conversations WHERE id = ?1`).bind(id).first<{ assistantState: string | null; status: string; contactId: string }>();

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(
    ['flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules', 'saved_replies', 'conversation_tags', 'tags', 'api_keys', 'team_members', 'routing_rules', 'teams', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) =>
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
    env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_sales', 'work_1', 'sales', 1), ('tag_echo', 'work_1', 'echo', 1), ('tag_theirs', 'work_2', 'theirs', 1)`),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
  other = await login('other@example.com');
});

beforeEach(async () => {
  await env.DB.batch(['flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  jobs.length = 0;
});

describe('saving a flow', () => {
  it('refuses steps that do not make one tree, and what flows do not use', async () => {
    const question = top({ id: 'q', type: 'question', content: 'Which?', choices: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
    const deep = (n: number): Step[] => {
      const steps: Step[] = [top({ id: 'c0', type: 'check', conditions: [{ type: 'assigned', assigned: false }] })];
      for (let i = 1; i < n; i++) steps.push(under(`c${i - 1}`, 'yes', { id: `c${i}`, type: 'check', conditions: [{ type: 'assigned', assigned: false }] }));
      return steps;
    };
    const cases: [string, Step[], unknown[]][] = [
      ['parent later', [under('q', 'a', { id: 'm', type: 'message', content: 'Hi' }), question], [400, 'validation_failed']],
      ['no such branch', [question, under('q', 'c', { id: 'm', type: 'message', content: 'Hi' })], [400, 'validation_failed']],
      ['a message has no branches', [top({ id: 'm', type: 'message', content: 'Hi' }), under('m', 'yes', { id: 'n', type: 'message', content: 'Hi' })], [400, 'validation_failed']],
      ['an ID twice', [top({ id: 'm', type: 'message', content: 'Hi' }), top({ id: 'm', type: 'message', content: 'Again' })], [400, 'validation_failed']],
      ['after a hand-over', [top({ id: 'h', type: 'handover', to: 'team' }), top({ id: 'm', type: 'message', content: 'Hi' })], [400, 'validation_failed']],
      ['7 deep', deep(7), [400, 'validation_failed']],
      ['a Do step that speaks', [top({ id: 'd', type: 'do', actions: [{ type: 'send_message', content: 'Hi' }] })], [400, 'validation_failed']],
      ['a check on words', [top({ id: 'c', type: 'check', conditions: [{ type: 'message_contains', words: ['hi'] }] })], [400, 'validation_failed']],
      ['an attribute with no name', [top({ id: 'a', type: 'ask', content: 'Order?', field: 'attribute' })], [400, 'validation_failed']],
      ['a button called other', [top({ id: 'q', type: 'question', content: 'Which?', choices: [{ id: 'other', label: 'A' }, { id: 'b', label: 'B' }] })], [400, 'validation_failed']],
      ['one button', [top({ id: 'q', type: 'question', content: 'Which?', choices: [{ id: 'a', label: 'A' }] })], [400, 'validation_failed']],
      ['no steps', [], [400, 'validation_failed']],
      ['another workspace’s tag', [top({ id: 'd', type: 'do', actions: [{ type: 'add_tag', tagId: 'tag_theirs' }] })], [400, 'invalid_flow']],
    ];
    for (const [why, steps, expected] of cases) expect([why, await statusAndCode(await postFlow({ steps }))]).toEqual([why, expected]);
    // Six deep is fine, as is a hand-over in each branch.
    expect((await postFlow({ steps: deep(6) })).status).toBe(201);
    expect((await postFlow({ steps: [question, under('q', 'a', { id: 'h1', type: 'handover', to: 'team' }), under('q', 'b', { id: 'h2', type: 'handover', to: 'resolve' })] })).status).toBe(201);
  });

  it('keeps each save of the steps as a version, is for supervisors, and stays in its workspace', async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    expect(flow).toMatchObject({ name: 'Welcome', enabled: true, steps: SALES_OR_SUPPORT });
    const renamed = await json<Flow>(await call('PATCH', `${W}/flows/${flow.id}`, { token: boss, body: { name: 'Hello' } }));
    expect(renamed.versionId).toBe(flow.versionId);
    const changed = await json<Flow>(await call('PATCH', `${W}/flows/${flow.id}`, { token: boss, body: { steps: SALES_OR_SUPPORT.slice(0, 2) } }));
    expect(changed.versionId).not.toBe(flow.versionId);
    expect(changed.steps).toHaveLength(2);
    expect((await call('GET', `${W}/flows`, { token: agent })).status).toBe(403);
    expect((await postFlow({ steps: SALES_OR_SUPPORT }, agent)).status).toBe(403);
    expect((await call('GET', `${W2}/flows/${flow.id}/runs`, { token: other })).status).toBe(404);
    expect((await call('PATCH', `${W2}/flows/${flow.id}`, { token: other, body: { name: 'Mine' } })).status).toBe(404);
    expect((await call('DELETE', `${W2}/flows/${flow.id}`, { token: other })).status).toBe(404);
    // A rule cannot start another workspace's flow.
    expect(await statusAndCode(await call('POST', `${W2}/automation-rules`, { token: other, body: { name: 'Theirs', trigger: 'conversation_started', conditions: [], actions: [{ type: 'start_flow', flowId: flow.id }] } }))).toEqual([400, 'invalid_rule']);
    const audit = await env.DB.prepare(`SELECT action FROM audit_log WHERE target_id = ?1 ORDER BY created_at, rowid`).bind(flow.id).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(['flow.created', 'flow.updated', 'flow.updated']);
    expect((await call('DELETE', `${W}/flows/${flow.id}`, { token: boss })).status).toBe(204);
    expect((await call('GET', `${W}/flows`, { token: boss }).then((r) => json<{ data: Flow[] }>(r))).data).toEqual([]);
  });
});

describe('a flow in a conversation', () => {
  it('asks with buttons, follows the one tapped, and hands over to the team', async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    const ruleId = await startedBy(flow);
    // A rule for the customer's words, which must not run on their answers.
    await call('POST', `${W}/automation-rules`, { token: boss, body: { name: 'Echo', trigger: 'customer_message', conditions: [{ type: 'message_contains', words: ['sales'] }], actions: [{ type: 'add_tag', tagId: 'tag_echo' }] } });
    const id = await startConversation('Hi there');
    const shown = await widgetMessages(id);
    expect(shown.map((m) => m.content)).toEqual(['Hi there', 'Hi! Happy to help.', 'What can we help with?']);
    expect(shown[2]).toMatchObject({ sender: { type: 'system' }, greeting: true, flow: { stepId: 'which', choices: [{ id: 'sales', label: 'Sales' }, { id: 'support', label: 'Support' }] } });
    expect(shown[1]!.flow).toBeUndefined();
    expect(await runOf(id)).toMatchObject({ state: 'waiting', stepId: 'which' });

    await customerWrites(id, 'Sales', { stepId: 'which', choiceId: 'sales' });
    expect((await said(id)).slice(3)).toEqual(['visitor: Sales', 'system: Our sales team will be with you.']);
    expect(await tagsOf(id)).toEqual(['tag_sales']);
    expect(await runOf(id)).toMatchObject({ state: 'handed_over', outcome: 'team' });
    expect((await conversation(id))!.assistantState).toBe('handed_over');

    // Members see the flow's messages as the flow's; the timeline names it for its Do step.
    const messages = await json<{ data: { content: string; flow?: { flowName: string } }[] }>(await call('GET', `${W}/conversations/${id}/messages`, { token: agent }));
    expect(messages.data.find((m) => m.content === 'What can we help with?')!.flow).toMatchObject({ flowId: flow.id, flowName: 'Welcome', choices: [{ id: 'sales', label: 'Sales' }, { id: 'support', label: 'Support' }] });
    const events = await json<{ data: { type: string; automation: { ruleId: string; ruleName: string } | null }[] }>(await call('GET', `${W}/conversations/${id}/events`, { token: agent }));
    expect(events.data.find((e) => e.type === 'tags_changed')!.automation).toEqual({ ruleId: flow.id, ruleName: 'Welcome' });
    const runs = await json<{ data: { outcome: string }[] }>(await call('GET', `${W}/automation-rules/${ruleId}/runs`, { token: boss }));
    expect(runs.data.map((r) => r.outcome)).toEqual(['done']);
    expect((await json<{ data: { state: string }[] }>(await call('GET', `${W}/flows/${flow.id}/runs`, { token: boss }))).data.map((r) => r.state)).toEqual(['handed_over']);

    // After the hand-over, the customer's words are theirs again: rules run.
    await customerWrites(id, 'More about sales please');
    expect((await tagsOf(id)).sort()).toEqual(['tag_echo', 'tag_sales']);
  });

  it('takes a typed label as the button, asks once more for anything else, then hands over', async () => {
    await startedBy(await createFlow(SALES_OR_SUPPORT));
    const typed = await startConversation();
    await customerWrites(typed, '  support ');
    expect((await said(typed)).at(-1)).toBe('system: Tell us what went wrong.');

    const id = await startConversation();
    await customerWrites(id, 'I have a question about my order');
    expect((await said(id)).slice(-2)).toEqual(['visitor: I have a question about my order', 'system: What can we help with?']);
    expect(await runOf(id)).toMatchObject({ state: 'waiting', stepId: 'which', attempts: 1 });
    await customerWrites(id, 'Still my order');
    expect(await runOf(id)).toMatchObject({ state: 'handed_over', outcome: 'team' });
    expect((await said(id)).at(-1)).toBe('visitor: Still my order');
  });

  it('follows Anything else when it has steps, and a button that only taps on', async () => {
    const steps: Step[] = [
      top({ id: 'q', type: 'question', content: 'Order or not?', choices: [{ id: 'order', label: 'My order' }, { id: 'no', label: 'No' }] }),
      under('q', 'other', { id: 'free', type: 'message', content: 'Thanks, someone will read that.' }),
      top({ id: 'bye', type: 'handover', to: 'resolve' }),
    ];
    await startedBy(await createFlow(steps));
    const id = await startConversation();
    await customerWrites(id, 'Something else entirely');
    expect((await said(id)).slice(-2)).toEqual(['visitor: Something else entirely', 'system: Thanks, someone will read that.']);
    expect(await runOf(id)).toMatchObject({ state: 'handed_over', outcome: 'resolve' });
    expect((await conversation(id))!.status).toBe('resolved');

    const tapped = await startConversation();
    await customerWrites(tapped, 'No', { stepId: 'q', choiceId: 'no' });
    expect((await said(tapped)).at(-1)).toBe('visitor: No');
    expect(await runOf(tapped)).toMatchObject({ state: 'handed_over', outcome: 'resolve' });
  });

  it('keeps an email address asked for on the contact, asking again once if it does not look like one', async () => {
    await startedBy(await createFlow([top({ id: 'email', type: 'ask', content: 'Your email?', field: 'email' }), top({ id: 'order', type: 'ask', content: 'Order number?', field: 'attribute', attribute: 'order' }), top({ id: 'thanks', type: 'message', content: 'Thanks!' })]));
    const id = await startConversation();
    await customerWrites(id, 'not an address');
    expect(await runOf(id)).toMatchObject({ state: 'waiting', stepId: 'email', attempts: 1 });
    await customerWrites(id, 'Pat@Example.com');
    await customerWrites(id, 'A-1042');
    const { contactId } = (await conversation(id))!;
    const contact = await env.DB.prepare(`SELECT email, attributes_json AS attributes FROM contacts WHERE id = ?1`).bind(contactId).first<{ email: string; attributes: string }>();
    expect(contact).toEqual({ email: 'pat@example.com', attributes: JSON.stringify({ order: 'A-1042' }) });
    expect((await said(id)).at(-1)).toBe('system: Thanks!');
    expect(await runOf(id)).toMatchObject({ state: 'handed_over', outcome: 'team' });
  });

  it('goes the way a check says, and hands over to the AI assistant when told to', async () => {
    await startedBy(
      await createFlow([
        top({ id: 'c', type: 'check', conditions: [{ type: 'language', languages: ['fr'] }] }),
        under('c', 'yes', { id: 'fr', type: 'message', content: 'Bonjour' }),
        under('c', 'no', { id: 'en', type: 'message', content: 'Hello' }),
        top({ id: 'ai', type: 'handover', to: 'assistant' }),
      ]),
    );
    const id = await startConversation();
    expect((await said(id)).at(-1)).toBe('system: Hello');
    expect(await runOf(id)).toMatchObject({ state: 'handed_over', outcome: 'assistant' });
    expect((await conversation(id))!.assistantState).toBe('answering');
  });

  it('stops when a member writes, saying nothing more', async () => {
    await startedBy(await createFlow(SALES_OR_SUPPORT));
    const id = await startConversation();
    await memberWrites(id);
    expect(await runOf(id)).toMatchObject({ state: 'taken_over' });
    await customerWrites(id, 'Sales', { stepId: 'which', choiceId: 'sales' });
    expect((await said(id)).slice(-2)).toEqual(['member: Ana here', 'visitor: Sales']);
    expect(await tagsOf(id)).toEqual([]);
  });

  it('ends a question unanswered for 30 minutes, and carries on a run that stopped part way', async () => {
    await startedBy(await createFlow(SALES_OR_SUPPORT));
    const id = await startConversation();
    await env.DB.prepare(`UPDATE flow_runs SET due_at = 1 WHERE conversation_id = ?1`).bind(id).run();
    await sweepOutbox(testEnv, Date.now());
    expect(await runOf(id)).toMatchObject({ state: 'timed_out' });
    expect((await conversation(id))!.assistantState).toBe('handed_over');

    // As if its Worker died after the tap moved it: running at the branch, with nothing said there yet.
    const stalled = await startConversation();
    await env.DB.prepare(`UPDATE flow_runs SET state = 'running', step_id = 'support-words', attempts = 0, due_at = 1 WHERE conversation_id = ?1`).bind(stalled).run();
    await sweepOutbox(testEnv, Date.now());
    expect((await said(stalled)).at(-1)).toBe('system: Tell us what went wrong.');
    expect(await runOf(stalled)).toMatchObject({ state: 'handed_over' });
  });

  it('ends when its contact is blocked, starts nothing for them, and holds up no other run', async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    await startedBy(flow);
    const block = async (id: string, blocked: boolean) => expect((await call('PUT', `${W}/contacts/${(await conversation(id))!.contactId}/block`, { token: agent, body: { blocked } })).status).toBe(200);
    const id = await startConversation();
    await block(id, true);
    expect(await runOf(id)).toMatchObject({ state: 'ended', outcome: 'blocked' });
    expect(await startFlow(testEnv, openDatabase(env.DB), { workspaceId: 'work_1', conversationId: id, flowId: flow.id, channel: 'web', startKey: 'test:blocked' })).toBe('done');
    expect(await env.DB.prepare(`SELECT count(*) AS n FROM flow_runs WHERE conversation_id = ?1`).bind(id).first('n')).toBe(1);

    // One left running by an older version, or caught by a block part way, ends at its next look.
    await env.DB.prepare(`UPDATE flow_runs SET state = 'running', outcome = NULL, step_id = 'support-words', due_at = 1 WHERE conversation_id = ?1`).bind(id).run();
    await sweepOutbox(testEnv, Date.now());
    expect(await runOf(id)).toMatchObject({ state: 'ended', outcome: 'blocked' });

    // One that throws each time goes to the back, and the run after it is still served.
    const broken = await startConversation();
    const next = await startConversation();
    await env.DB.prepare(`UPDATE flow_runs SET state = 'running', step_id = 'support-words', due_at = 1 WHERE conversation_id = ?1`).bind(broken).run();
    await env.DB.prepare(`UPDATE flow_runs SET due_at = 2 WHERE conversation_id = ?1`).bind(next).run();
    await env.DB.prepare(`CREATE TRIGGER broken_flow BEFORE INSERT ON messages WHEN NEW.conversation_id = '${broken}' BEGIN SELECT RAISE(ABORT, 'broken'); END`).run();
    await sweepOutbox(testEnv, Date.now());
    await env.DB.prepare(`DROP TRIGGER broken_flow`).run();
    expect(await runOf(next)).toMatchObject({ state: 'timed_out' });
    expect(await env.DB.prepare(`SELECT due_at > ?2 AS later FROM flow_runs WHERE conversation_id = ?1`).bind(broken, Date.now()).first('later')).toBe(1);
  });

  it('runs one flow at a time, not when off, and finishes on the version it started with', async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    const first = await startedBy(flow);
    const second = await startedBy(await createFlow([top({ id: 'x', type: 'message', content: 'Second' })], 'Second'));
    const id = await startConversation();
    const outcomes = async (ruleId: string) => (await json<{ data: { outcome: string }[] }>(await call('GET', `${W}/automation-rules/${ruleId}/runs`, { token: boss }))).data.map((r) => r.outcome);
    expect(await outcomes(first)).toEqual(['done']);
    expect(await outcomes(second)).toEqual(['flow_running']);

    const run = await runOf(id);
    await call('PATCH', `${W}/flows/${flow.id}`, { token: boss, body: { steps: [top({ id: 'which', type: 'question', content: 'Changed?', choices: [{ id: 'sales', label: 'Sales' }, { id: 'x', label: 'X' }] })] } });
    await customerWrites(id, 'Support', { stepId: 'which', choiceId: 'support' });
    expect((await said(id)).at(-1)).toBe('system: Tell us what went wrong.');
    expect((await runOf(id))!.versionId).toBe(run!.versionId);

    // At most 5 flows start in a conversation in 24 hours.
    await env.DB.prepare(`UPDATE flow_runs SET state = 'ended' WHERE conversation_id = ?1`).bind(id).run();
    const createFlowRun = (n: number) => env.DB.prepare(`INSERT INTO flow_runs (id, workspace_id, conversation_id, flow_id, version_id, start_key, state, started_at, updated_at) VALUES (?1, 'work_1', ?2, ?3, ?4, ?1, 'ended', ?5, ?5)`).bind(`frun_old${n}`, id, flow.id, run!.versionId, Date.now());
    await env.DB.batch([1, 2, 3, 4].map(createFlowRun));
    expect(await startFlow(testEnv, openDatabase(env.DB), { workspaceId: 'work_1', conversationId: id, flowId: flow.id, channel: 'web', startKey: 'test:again' })).toBe('limit_reached');
    expect(await startFlow(testEnv, openDatabase(env.DB), { workspaceId: 'work_1', conversationId: id, flowId: flow.id, channel: 'sms', startKey: 'test:other' })).toBe('channel_unsupported');

    await call('PATCH', `${W}/flows/${flow.id}`, { token: boss, body: { enabled: false } });
    await call('DELETE', `${W}/automation-rules/${second}`, { token: boss });
    await startConversation();
    expect((await outcomes(first))[0]).toBe('flow_off');
  });
});

describe('before the conversation (step 2)', () => {
  let site = 0;
  /** A website of its own for each test, as the bootstrap is cached by website key. */
  async function website(settings: Record<string, unknown>): Promise<string> {
    const key = `key_open_${++site}`;
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES (?1, 'work_1', 'Open', ?2, ?3, ?4, 1, 1)`)
      .bind(`site_open_${site}`, key, JSON.stringify([SITE]), JSON.stringify(settings))
      .run();
    const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: key }, origin: SITE }));
    visitorToken = session.accessToken;
    return key;
  }
  const bootstrap = async (key: string) => json<{ flowOpenings?: { flowId: string; steps: { stepId: string; content: string; choices?: { id: string; label: string }[] }[] }[] }>(await call('GET', `/api/v1/widget/bootstrap?websiteKey=${key}`, { origin: SITE }));
  async function opens(body: Record<string, unknown>, status = 201): Promise<string> {
    const response = await call('POST', '/api/v1/widget/conversations', { token: visitorToken, origin: SITE, body: { clientMessageId: `flow-open-${++counter}`, content: 'Sales', ...body } });
    expect(response.status, await response.clone().text()).toBe(status);
    return (await json<{ id: string }>(response)).id;
  }
  const conversationsNow = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversations`).first<{ n: number }>())!.n;

  it("shows the welcome flow's opening in the bootstrap, stores nothing until the visitor answers, then runs from the button", async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    const key = await website({ welcomeFlowId: flow.id });
    const before = await conversationsNow();
    const [opening] = (await bootstrap(key)).flowOpenings ?? [];
    expect(opening).toEqual({
      flowId: flow.id,
      steps: [
        { stepId: 'hello', content: 'Hi! Happy to help.' },
        { stepId: 'which', content: 'What can we help with?', choices: [{ id: 'sales', label: 'Sales' }, { id: 'support', label: 'Support' }] },
      ],
    });
    expect(await conversationsNow()).toBe(before);

    const id = await opens({ welcomeFlow: true, flowChoice: { stepId: 'which', choiceId: 'sales' } });
    await drain();
    expect(await said(id)).toEqual(['system: Hi! Happy to help.', 'system: What can we help with?', 'visitor: Sales', 'system: Our sales team will be with you.']);
    expect(await tagsOf(id)).toEqual(['tag_sales']);
    expect(await runOf(id)).toMatchObject({ state: 'handed_over', outcome: 'team' });

    const stats = await json<{ started: number; outcomes: { team: number }; steps: { stepId: string; reached: number; choices: { choiceId: string; chosen: number }[] }[] }>(await call('GET', `${W}/flows/${flow.id}/stats?days=7`, { token: boss }));
    expect(stats.started).toBe(1);
    expect(stats.outcomes.team).toBe(1);
    expect(Object.fromEntries(stats.steps.map((s) => [s.stepId, [s.reached, s.choices]]))).toEqual({
      hello: [1, []],
      which: [1, [{ choiceId: 'sales', chosen: 1 }]],
      'sales-tag': [1, []],
      'sales-words': [1, []],
    });
    expect(await statusAndCode(await call('GET', `${W}/flows/${flow.id}/stats`, { token: agent }))).toEqual([403, 'forbidden']);
    expect((await call('GET', `${W2}/flows/${flow.id}/stats`, { token: other })).status).toBe(404);
  });

  it("runs a greeting's flow after the greeting, and takes typed words; a retry stores nothing twice", async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    const key = await website({ greetings: [{ id: 'pricing', message: 'Looking at prices?', pages: 'all', delaySeconds: 0, flowId: flow.id }] });
    expect((await bootstrap(key)).flowOpenings?.map((o) => o.flowId)).toEqual([flow.id]);
    const clientMessageId = `flow-open-${++counter}`;
    const send = () => call('POST', '/api/v1/widget/conversations', { token: visitorToken, origin: SITE, body: { clientMessageId, content: 'support', greetingId: 'pricing' } });
    const first = await send();
    expect(first.status).toBe(201);
    const id = (await json<{ id: string }>(first)).id;
    expect((await send()).status).toBe(200);
    await drain();
    expect(await said(id)).toEqual(['system: Looking at prices?', 'system: Hi! Happy to help.', 'system: What can we help with?', 'visitor: support', 'system: Tell us what went wrong.']);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM flow_runs WHERE conversation_id = ?1`).bind(id).first<{ n: number }>())!.n).toBe(1);
  });

  it('starts nothing for a flow that is off, and ignores the welcome flow in a conversation in progress', async () => {
    const flow = await createFlow(SALES_OR_SUPPORT);
    await call('PATCH', `${W}/flows/${flow.id}`, { token: boss, body: { enabled: false } });
    const key = await website({ welcomeFlowId: flow.id });
    expect((await bootstrap(key)).flowOpenings).toBeUndefined();
    const id = await opens({ welcomeFlow: true });
    await drain();
    expect(await said(id)).toEqual(['visitor: Sales']);
    expect(await runOf(id)).toBeNull();

    await call('PATCH', `${W}/flows/${flow.id}`, { token: boss, body: { enabled: true } });
    const response = await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token: visitorToken, origin: SITE, body: { clientMessageId: `flow-open-${++counter}`, content: 'Again', welcomeFlow: true } });
    expect(response.status).toBe(201);
    await drain();
    expect(await said(id)).toEqual(['visitor: Sales', 'visitor: Again']);
    expect(await runOf(id)).toBeNull();
  });

  it('carries on at once from an opening with no question, after the visitor writes', async () => {
    const flow = await createFlow([top({ id: 'hi', type: 'message', content: 'Hello there.' }), top({ id: 'mail', type: 'ask', field: 'email', content: 'Your email?' })]);
    const key = await website({ welcomeFlowId: flow.id });
    expect((await bootstrap(key)).flowOpenings?.[0]?.steps).toEqual([{ stepId: 'hi', content: 'Hello there.' }]);
    const id = await opens({ welcomeFlow: true, content: 'I need help' });
    await drain();
    expect(await said(id)).toEqual(['system: Hello there.', 'visitor: I need help', 'system: Your email?']);
    expect(await runOf(id)).toMatchObject({ state: 'waiting', stepId: 'mail' });
  });
});
