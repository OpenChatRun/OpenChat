/**
 * Automation rules, step 2 (ADR-0040): messages to the customer, the time triggers, and the follow-up email as an
 * automation rule. Jobs are run by hand, as the queues would run them.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import type { EmailMessage } from '@openchat/email';
import type { JobEnvelope } from '@openchat/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOMATION_RUN_JOB, runAutomationJob } from '../src/automation';
import { handleQueue } from '../src/background';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const W2 = '/api/v1/workspaces/work_2';
const LONG_AGO = 1_000;

const jobs: JobEnvelope[] = [];
const emailJobs: JobEnvelope[] = [];
const queue = (into: JobEnvelope[]) => ({ send: async (job: JobEnvelope) => void into.push(job), sendBatch: async (messages: { body: JobEnvelope }[]) => void into.push(...messages.map((m) => m.body)) });
const testEnv = { ...env, JOBS_QUEUE: queue(jobs), NOTIFICATIONS_QUEUE: queue([]), EMAIL_QUEUE: queue(emailJobs), EMAIL_PROVIDER: 'console', SYSTEM_EMAIL_FROM: 'no-reply@mail.example.com' } as unknown as Env;

let sent: EmailMessage[] = [];
const provider = { send: async (m: EmailMessage) => (sent.push(m), { messageId: `id-${sent.length}` }) };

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

interface Rule { id: string; name: string; trigger: string; afterMinutes: number | null; conditions: unknown[]; actions: unknown[] }
type RuleBody = { name?: string; trigger?: string; includeFirstMessage?: boolean; afterMinutes?: number; enabled?: boolean; conditions?: unknown[]; actions?: unknown[] };

const postRule = (body: RuleBody) => call('POST', `${W}/automation-rules`, { token: boss, body: { name: 'Rule', trigger: 'conversation_started', conditions: [], ...body } });
async function createRule(body: RuleBody): Promise<Rule> {
  const response = await postRule(body);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
  return json<Rule>(response);
}

/** Runs the automation jobs queued so far. */
async function drain(): Promise<JobEnvelope[]> {
  const queued = jobs.filter((j) => j.type === AUTOMATION_RUN_JOB);
  jobs.splice(0, jobs.length, ...jobs.filter((j) => j.type !== AUTOMATION_RUN_JOB));
  for (const job of queued) await runAutomationJob(job, testEnv);
  return queued;
}

async function deliver(queueName: string, list: JobEnvelope[]) {
  const messages = list.map((body) => ({ id: crypto.randomUUID(), body, attempts: 1, ack: () => undefined, retry: () => undefined }));
  await handleQueue({ queue: queueName, messages } as unknown as MessageBatch, testEnv, { email: provider });
}

/** The minute's sweep, then the jobs it queued: time rules and follow-up emails. */
async function sweep() {
  await sweepOutbox(testEnv, Date.now());
  const evaluate = jobs.filter((j) => j.type === 'automation.evaluate');
  jobs.splice(0, jobs.length, ...jobs.filter((j) => j.type !== 'automation.evaluate'));
  if (evaluate.length) await deliver('oc-local-jobs', evaluate);
  const mail = emailJobs.filter((j) => j.type === 'email.follow_up');
  emailJobs.length = 0;
  if (mail.length) await deliver('oc-local-email', mail);
}

let visitorToken = '';
async function startConversation(content = 'Hello', contact: { email?: string; consent?: boolean } = {}): Promise<string> {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: SITE }));
  visitorToken = session.accessToken;
  if (contact.email) await call('PATCH', '/api/v1/widget/me', { origin: SITE, token: visitorToken, body: { email: contact.email, followUpConsent: contact.consent ?? true } });
  const response = await call('POST', '/api/v1/widget/conversations', { token: visitorToken, origin: SITE, body: { clientMessageId: `step2-${++counter}`, content, language: 'en-GB' } });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await json<{ id: string }>(response)).id;
}
const customerWrites = async (id: string, content: string) =>
  expect((await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token: visitorToken, origin: SITE, body: { clientMessageId: `step2-${++counter}`, content } })).status).toBe(201);
const memberWrites = async (id: string, content = 'We are on it') =>
  expect((await call('POST', `${W}/conversations/${id}/messages`, { token: agent, body: { clientMessageId: `step2-${++counter}`, type: 'text', content } })).status).toBe(201);

const ruleMessages = async (id: string) =>
  (
    await env.DB.prepare(`SELECT content, sender_type AS sender, metadata_json AS metadata FROM messages WHERE conversation_id = ?1 AND json_extract(metadata_json, '$.automation.ruleId') IS NOT NULL AND visibility = 'public' ORDER BY seq`)
      .bind(id)
      .all<{ content: string; sender: string; metadata: string }>()
  ).results;
const runsOf = async (ruleId: string) => (await json<{ data: { conversationId: string; outcome: string }[] }>(await call('GET', `${W}/automation-rules/${ruleId}/runs`, { token: boss }))).data;
const tagsOf = async (id: string) => (await env.DB.prepare(`SELECT tag_id AS t FROM conversation_tags WHERE conversation_id = ?1`).bind(id).all<{ t: string }>()).results.map((r) => r.t);
const dueAt = async (id: string) => (await env.DB.prepare(`SELECT next_automation_at AS at FROM conversations WHERE id = ?1`).bind(id).first<{ at: number | null }>())!.at;

/** As if everything in the conversation, and every rule, were long ago, with the sweep due. */
async function goQuiet(id: string) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE messages SET created_at = ?2 WHERE conversation_id = ?1`).bind(id, LONG_AGO),
    env.DB.prepare(`UPDATE conversations SET next_automation_at = ?2, last_visitor_message_at = CASE WHEN last_visitor_message_at IS NULL THEN NULL ELSE ?2 END, last_agent_message_at = CASE WHEN last_agent_message_at IS NULL THEN NULL ELSE ?2 END WHERE id = ?1`).bind(id, LONG_AGO),
    env.DB.prepare(`UPDATE automation_rules SET updated_at = ?1`).bind(LONG_AGO),
  ]);
}

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(
    ['automation_runs', 'automation_rules', 'saved_replies', 'conversation_tags', 'tags', 'api_keys', 'team_members', 'routing_rules', 'teams', 'email_unsubscribe_links', 'email_suppressions', 'email_deliveries', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) =>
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
    env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_quiet', 'work_1', 'quiet', 1)`),
    env.DB.prepare(`INSERT INTO saved_replies (id, workspace_id, title, content, created_at, updated_at) VALUES ('srep_theirs', 'work_2', 'Theirs', 'Not yours', 1, 1)`),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
  other = await login('other@example.com');
});

beforeEach(async () => {
  await env.DB.batch(['automation_runs', 'automation_rules', 'email_deliveries', 'email_suppressions'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare(`DELETE FROM saved_replies WHERE workspace_id = 'work_1'`).run();
  jobs.length = 0;
  emailJobs.length = 0;
  sent = [];
});
afterEach(() => vi.restoreAllMocks());

describe('saving a rule', () => {
  it('refuses what does not go together, and what another workspace owns', async () => {
    const send = [{ type: 'send_message', content: 'Hi' }];
    const cases: [RuleBody, unknown[]][] = [
      // Answering every customer message is refused: it needs words or opening hours.
      [{ trigger: 'customer_message', actions: send }, [400, 'validation_failed']],
      [{ trigger: 'customer_message', conditions: [{ type: 'channel', channels: ['web'] }], actions: send }, [400, 'validation_failed']],
      [{ trigger: 'conversation_quiet', actions: send }, [400, 'validation_failed']],
      [{ trigger: 'conversation_started', afterMinutes: 30, actions: send }, [400, 'validation_failed']],
      [{ trigger: 'conversation_quiet', afterMinutes: 4, actions: send }, [400, 'validation_failed']],
      [{ trigger: 'conversation_quiet', afterMinutes: 43_201, actions: send }, [400, 'validation_failed']],
      [{ trigger: 'waiting_for_customer', afterMinutes: 30, conditions: [{ type: 'message_contains', words: ['hi'] }], actions: send }, [400, 'validation_failed']],
      [{ trigger: 'waiting_for_customer', afterMinutes: 30, actions: [{ type: 'send_follow_up_email' }] }, [400, 'validation_failed']],
      [{ actions: [{ type: 'send_follow_up_email' }] }, [400, 'validation_failed']],
      [{ actions: [{ type: 'send_message', content: 'Hi', savedReplyId: 'srep_x' }] }, [400, 'validation_failed']],
      [{ actions: [{ type: 'send_message' }] }, [400, 'validation_failed']],
      [{ actions: [{ type: 'send_message', savedReplyId: 'srep_theirs' }] }, [400, 'invalid_rule']],
    ];
    for (const [body, expected] of cases) expect([body, await statusAndCode(await postRule(body))]).toEqual([body, expected]);
    // Words, or opening hours, make it fine.
    expect((await postRule({ trigger: 'customer_message', conditions: [{ type: 'message_contains', words: ['price'] }], actions: send })).status).toBe(201);
    expect((await postRule({ trigger: 'customer_message', conditions: [{ type: 'opening_hours', inside: false }], actions: send })).status).toBe(201);
    const quiet = await createRule({ trigger: 'conversation_quiet', afterMinutes: 90, actions: [{ type: 'send_follow_up_email' }] });
    expect(quiet).toMatchObject({ trigger: 'conversation_quiet', afterMinutes: 90 });
    // Changing the trigger checks the whole rule again, and a trigger that does not wait drops the wait.
    expect(await statusAndCode(await call('PATCH', `${W}/automation-rules/${quiet.id}`, { token: boss, body: { trigger: 'waiting_for_customer' } }))).toEqual([400, 'validation_failed']);
    const started = await json<Rule>(await call('PATCH', `${W}/automation-rules/${quiet.id}`, { token: boss, body: { trigger: 'conversation_started', actions: send } }));
    expect(started).toMatchObject({ trigger: 'conversation_started', afterMinutes: null });
    const timed = await json<Rule>(await call('PATCH', `${W}/automation-rules/${quiet.id}`, { token: boss, body: { trigger: 'waiting_for_customer', afterMinutes: 1440 } }));
    expect(timed.afterMinutes).toBe(1440);
  });
});

describe('a message from a rule', () => {
  it('reaches the customer from the website, is marked as the rule’s, and starts no rule', async () => {
    const rule = await createRule({ name: 'Welcome', actions: [{ type: 'send_message', content: 'Thanks, we reply within the hour.' }] });
    await createRule({ name: 'Echo', trigger: 'customer_message', includeFirstMessage: true, conditions: [{ type: 'message_contains', words: ['hour'] }], actions: [{ type: 'add_tag', tagId: 'tag_quiet' }] });
    const id = await startConversation();
    await drain();
    expect((await ruleMessages(id)).map((m) => [m.content, m.sender])).toEqual([['Thanks, we reply within the hour.', 'system']]);
    expect((await runsOf(rule.id)).map((r) => r.outcome)).toEqual(['done']);
    // Its words contain "hour", but it is not the customer's: no rule runs on it.
    expect(jobs.filter((j) => j.type === AUTOMATION_RUN_JOB)).toEqual([]);
    expect(await tagsOf(id)).toEqual([]);

    const team = await json<{ data: { sender: { type: string }; automation?: { ruleName: string }; content: string }[] }>(await call('GET', `${W}/conversations/${id}/messages`, { token: agent }));
    expect(team.data.find((m) => m.automation)).toMatchObject({ sender: { type: 'system' }, automation: { ruleName: 'Welcome' }, content: 'Thanks, we reply within the hour.' });
    const visitor = await json<{ data: Record<string, unknown>[] }>(await call('GET', `/api/v1/widget/conversations/${id}/messages`, { token: visitorToken, origin: SITE }));
    const shown = visitor.data.find((m) => m.content === 'Thanks, we reply within the hour.')!;
    // From the website, as a greeting is; which rule is the team's business.
    expect(shown).toMatchObject({ sender: { type: 'system' }, greeting: true });
    expect(JSON.stringify(shown)).not.toContain(rule.id);
  });

  it('reads a saved reply when it runs, and records a deleted one', async () => {
    const saved = await json<{ id: string }>(await call('POST', `${W}/saved-replies`, { token: boss, body: { title: 'Hours', content: 'Old words' } }));
    const rule = await createRule({ name: 'Saved', actions: [{ type: 'send_message', savedReplyId: saved.id }] });
    expect((await call('PATCH', `${W}/saved-replies/${saved.id}`, { token: boss, body: { content: 'New words' } })).status).toBe(200);
    const first = await startConversation();
    await drain();
    expect((await ruleMessages(first)).map((m) => m.content)).toEqual(['New words']);

    expect((await call('DELETE', `${W}/saved-replies/${saved.id}`, { token: boss })).status).toBe(204);
    const second = await startConversation();
    await drain();
    expect(await ruleMessages(second)).toEqual([]);
    expect((await runsOf(rule.id)).map((r) => [r.conversationId, r.outcome])).toContainEqual([second, 'no_saved_reply']);
  });

  it('sends nothing twice when its job runs again, or after a crash part way', async () => {
    const rule = await createRule({ actions: [{ type: 'send_message', content: 'Once only' }] });
    const id = await startConversation();
    const queued = await drain();
    for (const job of queued) await runAutomationJob(job, testEnv);
    // As if the worker died after sending, before the run was marked done.
    await env.DB.prepare(`UPDATE automation_runs SET outcome = 'running' WHERE rule_id = ?1`).bind(rule.id).run();
    for (const job of queued) await runAutomationJob(job, testEnv);
    expect((await ruleMessages(id)).length).toBe(1);
    expect((await runsOf(rule.id)).map((r) => r.outcome)).toEqual(['done']);
  });

  it('stops at 3 a conversation in 24 hours, also when two runs come at once', async () => {
    const ask = await createRule({ name: 'Prices', trigger: 'customer_message', includeFirstMessage: true, conditions: [{ type: 'message_contains', words: ['price'] }], actions: [{ type: 'send_message', content: 'See our prices page.' }] });
    const id = await startConversation('price?');
    await drain();
    await customerWrites(id, 'price again');
    await drain();
    expect((await ruleMessages(id)).length).toBe(2);
    // Two messages, and their runs at the same time: one more fits.
    await customerWrites(id, 'price 3');
    await customerWrites(id, 'price 4');
    const queued = jobs.filter((j) => j.type === AUTOMATION_RUN_JOB);
    jobs.length = 0;
    expect(queued).toHaveLength(2);
    await Promise.all(queued.map((job) => runAutomationJob(job, testEnv)));
    expect((await ruleMessages(id)).length).toBe(3);
    expect((await runsOf(ask.id)).map((r) => r.outcome).sort()).toEqual(['done', 'done', 'done', 'limit_reached']);
    // A day later, there is room again.
    await env.DB.prepare(`UPDATE messages SET created_at = created_at - 86400001 WHERE conversation_id = ?1`).bind(id).run();
    await customerWrites(id, 'price 5');
    await drain();
    expect((await ruleMessages(id)).length).toBe(4);
  });

  it("follows WhatsApp's 24 hours: refused after, sent by WhatsApp's job within", async () => {
    const graph: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'graph.facebook.com') {
        graph.push(url.pathname);
        return Response.json({ messages: [{ id: 'wamid.x' }] });
      }
      return realFetch(input, init);
    });
    const rule = await createRule({ name: 'WhatsApp', actions: [{ type: 'send_message', content: 'Hello from the shop' }] });
    const late = await startConversation();
    // A WhatsApp conversation whose customer last wrote two days ago.
    await env.DB.prepare(`UPDATE conversations SET channel = 'whatsapp', last_visitor_message_at = ?2 WHERE id = ?1`).bind(late, Date.now() - 2 * 86_400_000).run();
    await drain();
    expect(await ruleMessages(late)).toEqual([]);
    expect((await runsOf(rule.id))[0]).toMatchObject({ conversationId: late, outcome: 'whatsapp_window_closed' });
    expect(jobs.filter((j) => j.type === 'whatsapp.send')).toEqual([]);

    const fresh = await startConversation();
    await env.DB.prepare(`UPDATE conversations SET channel = 'whatsapp' WHERE id = ?1`).bind(fresh).run();
    await drain();
    const [message] = await ruleMessages(fresh);
    expect(JSON.parse(message!.metadata)).toMatchObject({ whatsapp: { delivery: 'sending' }, automation: { ruleId: rule.id } });
    expect(jobs.filter((j) => j.type === 'whatsapp.send')).toHaveLength(1);
    // Nothing reached Meta from the run itself: the send job does that, and checks the window again.
    expect(graph).toEqual([]);
  });

  it('is refused on Telegram when the customer blocked the bot', async () => {
    const rule = await createRule({ actions: [{ type: 'send_message', content: 'Hi' }] });
    const id = await startConversation();
    const contact = await env.DB.prepare(`SELECT contact_id AS c FROM conversations WHERE id = ?1`).bind(id).first<{ c: string }>();
    await env.DB.batch([
      env.DB.prepare(`UPDATE conversations SET channel_kind = 'telegram' WHERE id = ?1`).bind(id),
      env.DB.prepare(`INSERT INTO telegram_identities (id, workspace_id, contact_id, bot_id, user_id, blocked, created_at, updated_at) VALUES ('tgid_1', 'work_1', ?1, 'bot_1', '42', 1, 1, 1)`).bind(contact!.c),
    ]);
    await drain();
    expect(await ruleMessages(id)).toEqual([]);
    expect((await runsOf(rule.id))[0]!.outcome).toBe('telegram_blocked');
    await env.DB.prepare(`DELETE FROM telegram_identities`).run();
  });
});

describe('the time triggers', () => {
  it('quiet: runs once a quiet period, not again for its own message, and again after new activity', async () => {
    const rule = await createRule({ name: 'Nudge', trigger: 'conversation_quiet', afterMinutes: 30, actions: [{ type: 'send_message', content: 'Still there?' }, { type: 'add_tag', tagId: 'tag_quiet' }] });
    const id = await startConversation();
    await goQuiet(id);
    await sweep();
    expect((await ruleMessages(id)).map((m) => m.content)).toEqual(['Still there?']);
    expect(await tagsOf(id)).toEqual(['tag_quiet']);
    // The rule's own message set the clock again, but is no new quiet period.
    expect(await dueAt(id)).not.toBeNull();
    await goQuiet(id);
    await sweep();
    expect((await ruleMessages(id)).length).toBe(1);
    // The customer writes: a new period.
    await customerWrites(id, 'Yes');
    await drain();
    await goQuiet(id);
    await sweep();
    expect((await ruleMessages(id)).length).toBe(2);
    expect((await runsOf(rule.id)).length).toBe(2);
  });

  it('waiting for the customer: only when the team spoke last', async () => {
    const rule = await createRule({ name: 'Waiting', trigger: 'waiting_for_customer', afterMinutes: 60, actions: [{ type: 'add_tag', tagId: 'tag_quiet' }] });
    const id = await startConversation();
    await goQuiet(id);
    await sweep();
    expect(await runsOf(rule.id)).toEqual([]);
    await memberWrites(id);
    await goQuiet(id);
    await sweep();
    expect((await runsOf(rule.id)).map((r) => r.outcome)).toEqual(['done']);
    await goQuiet(id);
    await sweep();
    expect((await runsOf(rule.id)).length).toBe(1);
    await customerWrites(id, 'Thanks');
    await drain();
    await goQuiet(id);
    await sweep();
    expect((await runsOf(rule.id)).length).toBe(1);
  });

  it('waits from the last message, and from when the rule was saved; ignores resolved conversations', async () => {
    const rule = await createRule({ trigger: 'conversation_quiet', afterMinutes: 30, actions: [{ type: 'add_tag', tagId: 'tag_quiet' }] });
    const id = await startConversation();
    await memberWrites(id);
    // Due by the clock, but the last message is a minute old.
    await env.DB.prepare(`UPDATE conversations SET next_automation_at = 1 WHERE id = ?1`).bind(id).run();
    await sweep();
    expect(await runsOf(rule.id)).toEqual([]);
    const later = (await dueAt(id))!;
    expect(later).toBeGreaterThan(Date.now() + 28 * 60_000);
    // Old messages, but the rule was saved just now: not yet.
    await goQuiet(id);
    await env.DB.prepare(`UPDATE automation_rules SET updated_at = ?1`).bind(Date.now()).run();
    await sweep();
    expect(await runsOf(rule.id)).toEqual([]);

    const resolved = await startConversation();
    await goQuiet(resolved);
    await goQuiet(id);
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved' WHERE id = ?1`).bind(resolved).run();
    await sweep();
    expect((await runsOf(rule.id)).map((r) => r.conversationId)).toEqual([id]);
  });

  it('sets the clock on every channel, from every time rule, and when a rule is saved', async () => {
    const id = await startConversation();
    await env.DB.prepare(`UPDATE conversations SET channel_kind = 'messenger', next_automation_at = NULL WHERE id = ?1`).bind(id).run();
    // No time rule yet.
    await env.DB.prepare(`UPDATE conversations SET last_visitor_message_at = ?2 WHERE id = ?1`).bind(id, Date.now()).run();
    await memberWrites(id);
    expect(await dueAt(id)).toBeNull();
    // Saving one schedules open conversations.
    await createRule({ trigger: 'waiting_for_customer', afterMinutes: 120, actions: [{ type: 'add_tag', tagId: 'tag_quiet' }] });
    const scheduled = (await dueAt(id))!;
    expect(scheduled).toBeGreaterThan(Date.now() + 119 * 60_000);
    expect(scheduled).toBeLessThan(Date.now() + 121 * 60_000);
    // A message sets it to the shortest wait.
    await createRule({ trigger: 'conversation_quiet', afterMinutes: 45, actions: [{ type: 'add_tag', tagId: 'tag_quiet' }] });
    await memberWrites(id);
    const next = (await dueAt(id))!;
    expect(next).toBeGreaterThan(Date.now() + 44 * 60_000);
    expect(next).toBeLessThan(Date.now() + 46 * 60_000);
  });
});

describe('the follow-up email as an automation rule', () => {
  it('sends it once a quiet period, with consent, and records why not without', async () => {
    const rule = await createRule({ name: 'Follow up', trigger: 'conversation_quiet', afterMinutes: 30, actions: [{ type: 'send_follow_up_email' }] });
    const id = await startConversation('private words', { email: 'vera@example.com' });
    await goQuiet(id);
    await sweep();
    expect(sent.map((m) => m.to)).toEqual(['vera@example.com']);
    expect(`${sent[0]!.text}`).not.toContain('private words');
    await goQuiet(id);
    await sweep();
    expect(sent).toHaveLength(1);

    const refused = await startConversation('hi', { email: 'nope@example.com', consent: false });
    await goQuiet(refused);
    await sweep();
    expect(sent).toHaveLength(1);
    expect((await runsOf(rule.id)).find((r) => r.conversationId === refused)?.outcome).toBe('no_consent');
  });
});

describe('the older follow-up rules', () => {
  const OLD = `${W}/follow-up-rules`;

  it('still work, and move to automation rules keeping their quiet periods', async () => {
    const old = await json<{ id: string }>(await call('POST', OLD, { token: boss, body: { name: 'Old', inactiveMinutes: 30 } }));
    expect((await call('PATCH', `${OLD}/${old.id}`, { token: boss, body: { inactiveMinutes: 45 } })).status).toBe(200);
    expect((await json<{ data: unknown[] }>(await call('GET', OLD, { token: boss }))).data).toHaveLength(1);
    const id = await startConversation('hello', { email: 'vera@example.com' });
    await goQuiet(id);
    await sweep();
    expect(sent).toHaveLength(1);

    // Moving: supervisors only, never an API key, never another workspace's.
    expect((await call('POST', `${OLD}/${old.id}/move`, { token: agent })).status).toBe(403);
    expect((await call('POST', `${W2}/follow-up-rules/${old.id}/move`, { token: other })).status).toBe(404);
    expect((await call('POST', `${W}/follow-up-rules/${old.id}/move`, { token: other })).status).toBe(404);
    const key = (await json<{ key: string }>(await call('POST', `${W}/api-keys`, { token: boss, body: { name: 'Script', scope: 'write' } }))).key;
    expect(await statusAndCode(await call('POST', `${OLD}/${old.id}/move`, { token: key }))).toEqual([403, 'api_key_not_allowed']);

    const moved = await json<Rule>(await call('POST', `${OLD}/${old.id}/move`, { token: boss }));
    expect(moved).toMatchObject({ id: old.id, name: 'Old', trigger: 'conversation_quiet', afterMinutes: 45, conditions: [{ type: 'channel', channels: ['web'] }], actions: [{ type: 'send_follow_up_email' }] });
    expect((await json<{ data: unknown[] }>(await call('GET', OLD, { token: boss }))).data).toEqual([]);
    expect((await call('POST', `${OLD}/${old.id}/move`, { token: boss })).status).toBe(404);
    expect((await call('PATCH', `${OLD}/${old.id}`, { token: boss, body: { enabled: false } })).status).toBe(404);
    // The quiet period it followed up on already is not followed up again.
    await goQuiet(id);
    await sweep();
    expect(sent).toHaveLength(1);
    // A new one is.
    await customerWrites(id, 'back again');
    await drain();
    await goQuiet(id);
    await sweep();
    expect(sent).toHaveLength(2);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'automation.created' AND target_id = ?1`).bind(old.id).first('n')).toBe(1);
  });
});
