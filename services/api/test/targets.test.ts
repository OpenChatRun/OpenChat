/**
 * Response-time targets (ADR-0041 steps 1 and 2): the list, the clocks a conversation gets, met and missed, the inbox's
 * Due soonest and Overdue, tenancy, and acting on a miss: automation rules, webhooks and Analytics. Jobs are run by
 * hand, as the queue would run them.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import type { JobEnvelope } from '@openchat/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import worker from '../src/index';
import { runTargetsJob, TARGETS_UPDATE_JOB } from '../src/targets';
import { runWebhookJob, WEBHOOK_DELIVER_JOB } from '../src/webhooks';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const W2 = '/api/v1/workspaces/work_2';
const MIN = 60_000;
const LONG_AGO = 1_000;

const jobs: JobEnvelope[] = [];
const queue = (into: JobEnvelope[]) => ({ send: async (job: JobEnvelope) => void into.push(job), sendBatch: async (messages: { body: JobEnvelope }[]) => void into.push(...messages.map((m) => m.body)) });
const testEnv = { ...env, DATA_ENCRYPTION_KEY: JSON.stringify({ active: generateDataKey(1) }), JOBS_QUEUE: queue(jobs), NOTIFICATIONS_QUEUE: queue([]), EMAIL_QUEUE: queue([]), EMAIL_PROVIDER: 'console', SYSTEM_EMAIL_FROM: 'no-reply@mail.example.com' } as unknown as Env;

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

interface Target { id: string; name: string; position: number; firstReplyMinutes: number | null; nextReplyMinutes: number | null; resolutionMinutes: number | null }
type TargetBody = { name?: string; enabled?: boolean; conditions?: unknown[]; firstReplyMinutes?: number | null; nextReplyMinutes?: number | null; resolutionMinutes?: number | null };
interface Clocks { targetId: string; targetName: string; clocks: { kind: string; startedAt: string; dueAt: string | null }[] }

const postTarget = (body: TargetBody, token = boss, w = W) => call('POST', `${w}/response-targets`, { token, body: { name: 'Standard', conditions: [], ...body } });
async function createTarget(body: TargetBody): Promise<Target> {
  const response = await postTarget(body);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
  return json<Target>(response);
}

/** Runs the targets jobs queued so far. */
async function drain() {
  const queued = jobs.filter((j) => j.type === TARGETS_UPDATE_JOB);
  jobs.splice(0, jobs.length, ...jobs.filter((j) => j.type !== TARGETS_UPDATE_JOB));
  for (const job of queued) await runTargetsJob(job, testEnv);
  return queued;
}

let visitorToken = '';
async function startConversation(content = 'Hello'): Promise<string> {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: SITE }));
  visitorToken = session.accessToken;
  const response = await call('POST', '/api/v1/widget/conversations', { token: visitorToken, origin: SITE, body: { clientMessageId: `targets-message-${++counter}`, content, language: 'en-GB' } });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await json<{ id: string }>(response)).id;
}
const memberWrites = async (id: string, content = 'We are on it', type = 'text') =>
  expect((await call('POST', `${W}/conversations/${id}/messages`, { token: agent, body: { clientMessageId: `targets-message-${++counter}`, type, content } })).status).toBe(201);
const conversation = async (id: string) => json<{ version: number; responseTargets: Clocks | null }>(await call('GET', `${W}/conversations/${id}`, { token: agent }));
const setStatus = async (id: string, status: string) => {
  const { version } = await conversation(id);
  expect((await call('PATCH', `${W}/conversations/${id}`, { token: agent, body: { status, expectedVersion: version } })).status).toBe(200);
};
const outcomes = async (id: string) =>
  (await env.DB.prepare(`SELECT kind, outcome, ended_at IS NOT NULL AS ended FROM response_target_events WHERE conversation_id = ?1 ORDER BY created_at, kind`).bind(id).all<{ kind: string; outcome: string; ended: number }>()).results;
const timeline = async (id: string) =>
  (await json<{ data: { type: string; details: Record<string, unknown> }[] }>(await call('GET', `${W}/conversations/${id}/events`, { token: agent }))).data.filter((e) => e.type.startsWith('target_'));

/** As if the conversation and every target began long ago, with the sweep due now. */
async function longAgo(id: string, minutesAgo: number) {
  const at = Date.now() - minutesAgo * MIN;
  await env.DB.batch([
    env.DB.prepare(`UPDATE messages SET created_at = ?2 WHERE conversation_id = ?1`).bind(id, at),
    env.DB.prepare(`UPDATE conversations SET created_at = ?2, next_target_at = ?3, target_reply_started_at = CASE WHEN target_reply_started_at IS NULL THEN NULL ELSE ?2 END,
                      target_reply_due_at = CASE WHEN target_reply_due_at IS NULL THEN NULL ELSE ?2 + 60 * ${MIN} END,
                      target_resolve_started_at = CASE WHEN target_resolve_started_at IS NULL THEN NULL ELSE ?2 END,
                      target_resolve_due_at = CASE WHEN target_resolve_due_at IS NULL THEN NULL ELSE ?2 + 2880 * ${MIN} END WHERE id = ?1`).bind(id, at, Date.now() - 1),
    env.DB.prepare(`UPDATE response_targets SET created_at = ?1`).bind(LONG_AGO),
  ]);
}

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(
    ['webhook_attempts', 'webhook_endpoints', 'response_target_events', 'response_targets', 'automation_runs', 'automation_rules', 'conversation_tags', 'tags', 'api_keys', 'team_members', 'routing_rules', 'teams', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) =>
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
    env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_two', 'work_2', 'Theirs', 1, 1)`),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
  other = await login('other@example.com');
});

beforeEach(async () => {
  await env.DB.batch(['webhook_attempts', 'webhook_endpoints', 'automation_runs', 'automation_rules', 'response_target_events', 'response_targets'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare(`UPDATE conversations SET status = 'resolved', target_id = NULL, target_reply_kind = NULL, target_reply_started_at = NULL, target_reply_due_at = NULL, target_resolve_started_at = NULL, target_resolve_paused_at = NULL, target_resolve_paused_minutes = 0, target_resolve_due_at = NULL, target_resolved_at = NULL, target_due_at = NULL, next_target_at = NULL`).run();
  jobs.length = 0;
});

describe('the list of targets', () => {
  it('is for supervisors, checks what it names, and keeps its order', async () => {
    expect(await statusAndCode(await postTarget({ firstReplyMinutes: 60 }, agent))).toEqual([403, 'forbidden']);
    expect(await statusAndCode(await postTarget({}))).toEqual([400, 'validation_failed']);
    expect(await statusAndCode(await postTarget({ firstReplyMinutes: 0 }))).toEqual([400, 'validation_failed']);
    expect(await statusAndCode(await postTarget({ firstReplyMinutes: 60, conditions: [{ type: 'website', websiteIds: ['site_two'] }] }))).toEqual([400, 'invalid_target']);
    expect(await statusAndCode(await postTarget({ firstReplyMinutes: 60, conditions: [{ type: 'team', teamIds: ['team_two'] }] }))).toEqual([400, 'invalid_target']);

    const a = await createTarget({ name: 'A', firstReplyMinutes: 60 });
    const b = await createTarget({ name: 'B', resolutionMinutes: 1440, conditions: [{ type: 'priority', priorities: ['urgent'] }] });
    expect([a.position, b.position]).toEqual([0, 1]);
    // Taking away its only time is refused.
    expect(await statusAndCode(await call('PATCH', `${W}/response-targets/${a.id}`, { token: boss, body: { firstReplyMinutes: null } }))).toEqual([400, 'validation_failed']);
    const changed = await json<Target>(await call('PATCH', `${W}/response-targets/${a.id}`, { token: boss, body: { nextReplyMinutes: 240 } }));
    expect(changed).toMatchObject({ firstReplyMinutes: 60, nextReplyMinutes: 240 });

    expect(await statusAndCode(await call('PUT', `${W}/response-targets/order`, { token: boss, body: { targetIds: [b.id] } }))).toEqual([409, 'order_mismatch']);
    const reordered = await json<{ data: Target[] }>(await call('PUT', `${W}/response-targets/order`, { token: boss, body: { targetIds: [b.id, a.id] } }));
    expect(reordered.data.map((t) => t.name)).toEqual(['B', 'A']);

    // Another workspace sees none of it, and cannot change it.
    expect((await json<{ data: Target[] }>(await call('GET', `${W2}/response-targets`, { token: other }))).data).toEqual([]);
    expect((await call('PATCH', `${W}/response-targets/${a.id}`, { token: other, body: { name: 'Mine' } })).status).toBe(404);
    expect((await call('PATCH', `${W2}/response-targets/${a.id}`, { token: other, body: { name: 'Mine' } })).status).toBe(404);
    expect((await call('DELETE', `${W2}/response-targets/${a.id}`, { token: other })).status).toBe(404);

    const audit = await env.DB.prepare(`SELECT action FROM audit_log WHERE target_type IN ('response_target', 'workspace') AND action LIKE 'response_target.%' ORDER BY created_at`).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(['response_target.created', 'response_target.created', 'response_target.updated', 'response_target.reordered']);
    expect((await call('DELETE', `${W}/response-targets/${a.id}`, { token: boss })).status).toBe(204);
  });

  it('holds 20', async () => {
    for (let n = 0; n < 20; n += 1) await createTarget({ name: `T${n}`, firstReplyMinutes: 60 });
    expect(await statusAndCode(await postTarget({ firstReplyMinutes: 60 }))).toEqual([409, 'too_many_targets']);
  });
});

describe('a conversation’s clocks', () => {
  it('queue no job in a workspace without targets', async () => {
    await startConversation();
    expect(jobs.filter((j) => j.type === TARGETS_UPDATE_JOB)).toEqual([]);
  });

  it('start when the customer writes, and record a reply in time as met', async () => {
    const target = await createTarget({ name: 'Standard', firstReplyMinutes: 60, nextReplyMinutes: 240, resolutionMinutes: 2880 });
    const id = await startConversation();
    await drain();
    const started = (await conversation(id)).responseTargets!;
    expect(started).toMatchObject({ targetId: target.id, targetName: 'Standard' });
    expect(started.clocks.map((c) => c.kind)).toEqual(['first_reply', 'resolution']);
    const reply = started.clocks[0]!;
    expect(Date.parse(reply.dueAt!) - Date.parse(reply.startedAt)).toBe(60 * MIN);

    // A note is not a reply.
    await memberWrites(id, 'Looking into it', 'internal_note');
    await drain();
    expect((await conversation(id)).responseTargets!.clocks.map((c) => c.kind)).toEqual(['first_reply', 'resolution']);

    await memberWrites(id);
    await drain();
    expect((await conversation(id)).responseTargets!.clocks.map((c) => c.kind)).toEqual(['resolution']);
    expect(await outcomes(id)).toEqual([{ kind: 'first_reply', outcome: 'met', ended: 1 }]);
    expect(await timeline(id)).toMatchObject([{ type: 'target_met', details: { kind: 'first_reply', targetName: 'Standard' } }]);

    // Run again: nothing is recorded twice.
    await runTargetsJob({ v: 1, type: TARGETS_UPDATE_JOB, id: 'job_x', idempotencyKey: 'x', workspaceId: 'work_1', occurredAt: new Date().toISOString(), payload: { conversationId: id } }, testEnv);
    expect((await outcomes(id)).length).toBe(1);

    // The customer writes again: a next-reply clock.
    await call('POST', `/api/v1/widget/conversations/${id}/messages`, { token: visitorToken, origin: SITE, body: { clientMessageId: `targets-message-${++counter}`, content: 'Any news?' } });
    await drain();
    expect((await conversation(id)).responseTargets!.clocks.map((c) => c.kind)).toEqual(['next_reply', 'resolution']);
  });

  it('are missed by the sweep when due passes, and show in Overdue and Due soonest', async () => {
    await createTarget({ firstReplyMinutes: 60, resolutionMinutes: 2880 });
    const late = await startConversation('Hello?');
    const fresh = await startConversation('Hi');
    await drain();
    await longAgo(late, 90);
    await sweepOutbox(testEnv, Date.now());
    expect(await outcomes(late)).toEqual([{ kind: 'first_reply', outcome: 'missed', ended: 0 }]);
    expect(await timeline(late)).toMatchObject([{ type: 'target_missed', details: { kind: 'first_reply' } }]);
    // Swept again, nothing new.
    await env.DB.prepare(`UPDATE conversations SET next_target_at = ?2 WHERE id = ?1`).bind(late, Date.now() - 1).run();
    await sweepOutbox(testEnv, Date.now());
    expect((await outcomes(late)).length).toBe(1);

    const ids = async (query: string) => (await json<{ data: { id: string }[] }>(await call('GET', `${W}/conversations?${query}`, { token: agent }))).data.map((c) => c.id);
    expect(await ids('overdue=true')).toEqual([late]);
    expect(await ids('sort=due')).toEqual([late, fresh]);
    const page = await json<{ data: { id: string }[]; nextCursor: string | null }>(await call('GET', `${W}/conversations?sort=due&limit=1`, { token: agent }));
    expect(page.data.map((c) => c.id)).toEqual([late]);
    expect((await json<{ data: { id: string }[] }>(await call('GET', `${W}/conversations?sort=due&limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`, { token: agent }))).data.map((c) => c.id)).toEqual([fresh]);

    // The late reply ends the miss; it stays missed.
    await memberWrites(late);
    await drain();
    expect(await outcomes(late)).toEqual([{ kind: 'first_reply', outcome: 'missed', ended: 1 }]);
    expect(await ids('overdue=true')).toEqual([]);
  });

  it('pause resolution while pending, and stop when resolved', async () => {
    await createTarget({ resolutionMinutes: 2880 });
    const id = await startConversation();
    await drain();
    await setStatus(id, 'pending');
    await drain();
    expect((await conversation(id)).responseTargets!.clocks).toMatchObject([{ kind: 'resolution', dueAt: null }]);
    await setStatus(id, 'open');
    await drain();
    expect((await conversation(id)).responseTargets!.clocks[0]!.dueAt).not.toBeNull();
    await setStatus(id, 'resolved');
    await drain();
    expect((await conversation(id)).responseTargets).toBeNull();
    expect(await outcomes(id)).toEqual([{ kind: 'resolution', outcome: 'met', ended: 1 }]);
  });

  it('follow the target’s conditions, and stop when it is deleted', async () => {
    const urgent = await createTarget({ name: 'Urgent', firstReplyMinutes: 15, conditions: [{ type: 'priority', priorities: ['urgent'] }] });
    const id = await startConversation();
    await drain();
    expect((await conversation(id)).responseTargets).toBeNull();
    const { version } = await conversation(id);
    expect((await call('PATCH', `${W}/conversations/${id}`, { token: agent, body: { priority: 'urgent', expectedVersion: version } })).status).toBe(200);
    await drain();
    expect((await conversation(id)).responseTargets).toMatchObject({ targetName: 'Urgent' });
    expect((await call('DELETE', `${W}/response-targets/${urgent.id}`, { token: boss })).status).toBe(204);
    // Deleting asks the sweep to look again.
    await sweepOutbox(testEnv, Date.now());
    expect((await conversation(id)).responseTargets).toBeNull();
  });
});

describe('acting on a miss (step 2)', () => {
  const postRule = (body: Record<string, unknown>) =>
    call('POST', `${W}/automation-rules`, { token: boss, body: { name: 'Late', trigger: 'target_missed', conditions: [], actions: [{ type: 'add_note', content: 'This one is late' }], ...body } });
  /** As if saved long ago, so that it acts on clocks due before now. */
  const savedLongAgo = () => env.DB.prepare(`UPDATE automation_rules SET updated_at = ?1`).bind(LONG_AGO).run();
  const runs = async () => (await env.DB.prepare(`SELECT trigger_key AS triggerKey, outcome FROM automation_runs ORDER BY created_at`).all<{ triggerKey: string; outcome: string }>()).results;
  const notes = async (id: string) =>
    (await env.DB.prepare(`SELECT content FROM messages WHERE conversation_id = ?1 AND visibility = 'internal'`).bind(id).all<{ content: string }>()).results.map((r) => r.content);

  it('takes a warning and a kind only for target_missed', async () => {
    expect(await statusAndCode(await postRule({ trigger: 'conversation_started', warningMinutes: 15 }))).toEqual([400, 'validation_failed']);
    expect(await statusAndCode(await postRule({ trigger: 'conversation_started', conditions: [{ type: 'target_kind', kinds: ['first_reply'] }] }))).toEqual([400, 'validation_failed']);
    const made = await json<{ id: string; trigger: string; warningMinutes: number | null; conditions: unknown[] }>(
      await postRule({ warningMinutes: 15, conditions: [{ type: 'target_kind', kinds: ['first_reply'] }] }),
    );
    expect(made).toMatchObject({ trigger: 'target_missed', warningMinutes: 15, conditions: [{ type: 'target_kind', kinds: ['first_reply'] }] });
    // Null takes the warning away; the trigger stays.
    const changed = await json<{ warningMinutes: number | null }>(await call('PATCH', `${W}/automation-rules/${made.id}`, { token: boss, body: { warningMinutes: null } }));
    expect(changed.warningMinutes).toBeNull();
  });

  it('runs a rule once when a clock is missed, for its kind only', async () => {
    await createTarget({ firstReplyMinutes: 60, resolutionMinutes: 2880 });
    expect((await postRule({ conditions: [{ type: 'target_kind', kinds: ['first_reply'] }] })).status).toBe(201);
    expect((await postRule({ name: 'Resolve late', conditions: [{ type: 'target_kind', kinds: ['resolution'] }] })).status).toBe(201);
    await savedLongAgo();
    const id = await startConversation('Hello?');
    await drain();
    await longAgo(id, 90);
    await sweepOutbox(testEnv, Date.now());
    const done = await runs();
    expect(done).toEqual([{ triggerKey: expect.stringMatching(/^target:first_reply:\d+$/) as unknown as string, outcome: 'done' }]);
    expect(await notes(id)).toEqual(['This one is late']);
    // Looked at again, the rule does not run again.
    await env.DB.prepare(`UPDATE conversations SET next_target_at = ?2 WHERE id = ?1`).bind(id, Date.now() - 1).run();
    await sweepOutbox(testEnv, Date.now());
    await memberWrites(id, 'Sorry for the wait');
    await drain();
    expect((await runs()).length).toBe(1);
  });

  it('does nothing for a clock due before the rule was saved', async () => {
    await createTarget({ firstReplyMinutes: 60 });
    const id = await startConversation('Hello?');
    await drain();
    await longAgo(id, 90);
    expect((await postRule({})).status).toBe(201);
    await sweepOutbox(testEnv, Date.now());
    expect(await outcomes(id)).toEqual([{ kind: 'first_reply', outcome: 'missed', ended: 0 }]);
    expect(await runs()).toEqual([]);
  });

  it('runs a rule with a warning before the clock is due, and wakes the sweep for it', async () => {
    await createTarget({ firstReplyMinutes: 60 });
    expect((await postRule({ warningMinutes: 30 })).status).toBe(201);
    await savedLongAgo();
    const id = await startConversation('Hello?');
    await drain();
    // Due in an hour, so the next look is in half an hour, for the warning.
    const row = await env.DB.prepare(`SELECT target_reply_due_at AS due, next_target_at AS next FROM conversations WHERE id = ?1`).bind(id).first<{ due: number; next: number }>();
    expect(row!.due - row!.next).toBe(30 * MIN);
    expect(await runs()).toEqual([]);
    // 40 minutes in: due in 20, inside the warning.
    await longAgo(id, 40);
    await sweepOutbox(testEnv, Date.now());
    expect(await runs()).toMatchObject([{ outcome: 'done' }]);
    expect(await outcomes(id)).toEqual([]);
  });

  it('tells webhooks of each miss once, without message content', async () => {
    await createTarget({ name: 'Standard', firstReplyMinutes: 60 });
    const added = await call('POST', `${W}/webhooks`, { token: boss, body: { url: 'https://hooks.example.com/openchat', events: ['conversation.target_missed'] } });
    expect(added.status, await added.clone().text()).toBe(201);
    const id = await startConversation('My secret order number is 1234');
    await drain();
    await longAgo(id, 90);
    await sweepOutbox(testEnv, Date.now());
    await env.DB.prepare(`UPDATE conversations SET next_target_at = ?2 WHERE id = ?1`).bind(id, Date.now() - 1).run();
    await sweepOutbox(testEnv, Date.now());
    const deliveries = jobs.filter((j) => j.type === WEBHOOK_DELIVER_JOB && (j.payload as { eventType: string }).eventType === 'conversation.target_missed');
    expect(deliveries.length).toBe(1);

    const received: string[] = [];
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      received.push(String(init?.body));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await runWebhookJob(deliveries[0]!, testEnv, fetcher);
    expect(received.length).toBe(1);
    const body = JSON.parse(received[0]!) as { type: string; data: { conversation: { id: string }; target: Record<string, unknown> } };
    expect(body.type).toBe('conversation.target_missed');
    expect(body.data.conversation.id).toBe(id);
    expect(body.data.target).toMatchObject({ targetName: 'Standard', kind: 'first_reply' });
    expect(received[0]).not.toContain('1234');
  });

  it('counts met and missed clocks in Analytics', async () => {
    const target = await createTarget({ name: 'Standard', firstReplyMinutes: 60 });
    const late = await startConversation('Hello?');
    const quick = await startConversation('Hi');
    await drain();
    await memberWrites(quick);
    await drain();
    await longAgo(late, 90);
    await sweepOutbox(testEnv, Date.now());
    const analytics = await json<{ responseTargets: { kinds: { kind: string; met: number; missed: number }[]; targets: unknown[]; teams: unknown[] } }>(
      await call('GET', `${W}/analytics?days=7`, { token: boss }),
    );
    expect(analytics.responseTargets.kinds).toEqual([
      { kind: 'first_reply', met: 1, missed: 1 },
      { kind: 'next_reply', met: 0, missed: 0 },
      { kind: 'resolution', met: 0, missed: 0 },
    ]);
    expect(analytics.responseTargets.targets).toEqual([{ targetId: target.id, targetName: 'Standard', met: 1, missed: 1 }]);
    expect(analytics.responseTargets.teams).toEqual([{ teamId: null, met: 1, missed: 1 }]);
  });
});
