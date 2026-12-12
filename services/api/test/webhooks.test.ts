/** Webhooks (ADR-0033 step 2): managing endpoints, what dispatch queues, and delivery with its retries. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import type { JobEnvelope } from '@openchat/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { runWebhookJob, WEBHOOK_DELIVER_JOB, WEBHOOK_DISABLED_EMAIL_JOB, type WebhookJobPayload } from '../src/webhooks';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const DATA_ENCRYPTION_KEY = JSON.stringify({ active: generateDataKey(1) });

const jobs: { job: JobEnvelope; delaySeconds?: number }[] = [];
const emails: JobEnvelope[] = [];
const testEnv = {
  ...env,
  DATA_ENCRYPTION_KEY,
  JOBS_QUEUE: {
    send: async (job: JobEnvelope, options?: { delaySeconds?: number }) => void jobs.push({ job, ...(options?.delaySeconds === undefined ? {} : { delaySeconds: options.delaySeconds }) }),
    sendBatch: async (messages: { body: JobEnvelope }[]) => void jobs.push(...messages.map((m) => ({ job: m.body }))),
  },
  EMAIL_QUEUE: { send: async (job: JobEnvelope) => void emails.push(job), sendBatch: async () => undefined },
} as unknown as Env;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string; env?: Env; base?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${options.base ?? ORIGIN}${path}`, {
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

interface Received { url: string; headers: Headers; body: string }
/** A receiver that answers each request with the next of `answers`, or 200. */
function receiver(answers: (number | Error)[] = []) {
  const received: Received[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    received.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
    const answer = answers.shift() ?? 200;
    if (answer instanceof Error) throw answer;
    return new Response(answer === 204 ? null : 'ok', { status: answer, ...(answer >= 300 && answer < 400 ? { headers: { location: 'https://elsewhere.example/' } } : {}) });
  }) as typeof fetch;
  return { received, fetcher };
}

const hmac = async (secret: string, text: string) => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
};

let boss = '';
let agent = '';
const deliveries = () => jobs.filter((j) => j.job.type === WEBHOOK_DELIVER_JOB);
const add = async (body: Record<string, unknown>, options: { token?: string; env?: Env } = {}) => call('POST', `${W}/webhooks`, { token: options.token ?? boss, body, ...(options.env ? { env: options.env } : {}) });
async function startConversation(content = 'Hello') {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: SITE }));
  const conversation = await json<{ id: string }>(await call('POST', '/api/v1/widget/conversations', { token: session.accessToken, origin: SITE, body: { clientMessageId: `wh-${++counter}-first`, content } }));
  return { id: conversation.id, visitor: session.accessToken };
}

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(['api_keys', 'webhook_attempts', 'webhook_endpoints', 'job_receipts', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_s', 'boss@example.com', 'Sam Boss', ?1, 1, 1), ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1), ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_shop', 'work_1', 'Shop', 'key_shop', ?1, '{}', 1, 1), ('site_blog', 'work_1', 'Blog', 'key_blog', ?1, '{}', 1, 1), ('site_two', 'work_2', 'Theirs', 'key_two', ?1, '{}', 1, 1)`,
    ).bind(JSON.stringify([SITE])),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
});

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare(`DELETE FROM webhook_attempts`), env.DB.prepare(`DELETE FROM webhook_endpoints`)]);
  jobs.length = 0;
  emails.length = 0;
});

describe('endpoints', () => {
  it('a supervisor adds one and sees its secret once; an agent cannot', async () => {
    const response = await add({ url: 'https://hooks.example.com/openchat', events: ['message.created'] });
    expect(response.status).toBe(201);
    const made = await json<{ id: string; secret: string; events: string[]; websiteIds: null; includeNotes: boolean; enabled: boolean }>(response);
    expect(made.secret).toMatch(/^ocw_[A-Za-z0-9_-]{43}$/);
    expect(made).toMatchObject({ events: ['message.created'], websiteIds: null, includeNotes: false, enabled: true });
    expect(JSON.stringify(await env.DB.prepare(`SELECT * FROM webhook_endpoints`).all())).not.toContain(made.secret);
    const list = await json<{ available: boolean; data: unknown[] }>(await call('GET', `${W}/webhooks`, { token: boss }));
    expect(list.available).toBe(true);
    expect(JSON.stringify(list)).not.toContain(made.secret);
    expect((await call('GET', `${W}/webhooks`, { token: agent })).status).toBe(403);
    expect((await add({ url: 'https://hooks.example.com/x', events: ['message.created'] }, { token: agent })).status).toBe(403);
    expect((await env.DB.prepare(`SELECT action FROM audit_log WHERE target_id = ?1`).bind(made.id).first<{ action: string }>())?.action).toBe('webhook.created');
  });

  it('refuses an address that is not HTTPS on 443 to a host name on the internet, or is this installation', async () => {
    for (const url of ['http://hooks.example.com/', 'https://hooks.example.com:8443/', 'https://192.0.2.1/', 'https://[2001:db8::1]/', 'https://localhost/', 'https://printer.local/', 'https://api.internal/', 'https://chat.example.com/x', 'https://user:pw@hooks.example.com/', 'https://intranet/', 'not a url']) {
      const response = await add({ url, events: ['message.created'] });
      expect([url, response.status, (await json(response)).code]).toEqual([url, 400, 'invalid_webhook_url']);
    }
  });

  it('refuses the address the installation was reached by, such as its workers.dev address', async () => {
    const base = 'https://openchat.someone.workers.dev';
    const response = await call('POST', `${W}/webhooks`, { token: boss, base, body: { url: `${base}/api/v1/auth/login`, events: ['message.created'] } });
    expect([response.status, (await json(response)).code]).toEqual([400, 'invalid_webhook_url']);
    expect((await call('POST', `${W}/webhooks`, { token: boss, base, body: { url: 'https://hooks.example.com/', events: ['message.created'] } })).status).toBe(201);
  });

  it('an API key cannot add, change or roll the secret of a webhook, so none outlives the key', async () => {
    const key = (await json<{ key: string }>(await call('POST', `${W}/api-keys`, { token: boss, body: { name: 'Script', scope: 'write' } }))).key;
    const made = await json<{ id: string }>(await add({ url: 'https://hooks.example.com/', events: ['message.created'] }));
    const refused = [
      await add({ url: 'https://hooks.example.com/key', events: ['message.created'], includeNotes: true }, { token: key }),
      await call('PUT', `${W}/webhooks/${made.id}`, { token: key, body: { url: 'https://hooks.example.com/key', events: ['message.created'], websiteIds: null, includeNotes: true, enabled: true } }),
      await call('POST', `${W}/webhooks/${made.id}/secret`, { token: key }),
    ];
    for (const response of refused) expect([response.status, (await json(response)).code]).toEqual([403, 'api_key_not_allowed']);
    expect((await call('GET', `${W}/webhooks`, { token: key })).status).toBe(200);
    expect((await call('DELETE', `${W}/webhooks/${made.id}`, { token: key })).status).toBe(204);
  });

  it('takes only its own websites, and at most 10 endpoints', async () => {
    expect((await json(await add({ url: 'https://hooks.example.com/', events: ['message.created'], websiteIds: ['site_two'] }))).code).toBe('unknown_website');
    for (let i = 0; i < 10; i++) expect((await add({ url: `https://hooks.example.com/${i}`, events: ['message.created'] })).status).toBe(201);
    const full = await add({ url: 'https://hooks.example.com/11', events: ['message.created'] });
    expect([full.status, (await json(full)).code]).toEqual([409, 'webhook_limit']);
  });

  it('is off without DATA_ENCRYPTION_KEY or with WEBHOOKS=off', async () => {
    for (const off of [{ ...testEnv, WEBHOOKS: 'off' }, { ...testEnv, DATA_ENCRYPTION_KEY: undefined }] as Env[]) {
      expect((await json(await call('GET', `${W}/webhooks`, { token: boss, env: off }))).available).toBe(false);
      expect((await add({ url: 'https://hooks.example.com/', events: ['message.created'] }, { env: off })).status).toBe(404);
    }
  });
});

describe('delivery', () => {
  async function endpoint(body: Record<string, unknown> = {}) {
    return json<{ id: string; secret: string }>(await add({ url: 'https://hooks.example.com/in', events: ['conversation.created', 'conversation.updated', 'message.created'], ...body }));
  }

  it('sends each event signed, in the API’s shapes, once however often it is queued', async () => {
    const hook = await endpoint();
    const { id } = await startConversation('Where is my order?');
    const types = deliveries().map((j) => (j.job.payload as WebhookJobPayload).eventType).sort();
    expect(types).toEqual(['conversation.created', 'message.created']);
    const { received, fetcher } = receiver();
    for (const { job } of deliveries()) {
      await runWebhookJob(job, testEnv, fetcher);
      // A second copy of the same job sends nothing.
      await runWebhookJob(job, testEnv, fetcher);
    }
    expect(received).toHaveLength(2);
    const message = received.find((r) => r.headers.get('openchat-event') === 'message.created')!;
    const body = JSON.parse(message.body) as { id: string; type: string; workspaceId: string; data: { conversation: Record<string, unknown>; message: { content: string; visibility: string } } };
    expect(body).toMatchObject({ type: 'message.created', workspaceId: 'work_1', data: { conversation: { id, websiteId: 'site_shop' }, message: { content: 'Where is my order?', visibility: 'public' } } });
    expect(body.data.conversation).not.toHaveProperty('lastReadSeq');
    expect(message.headers.get('openchat-delivery')).toBe(body.id);
    const [t, v1] = message.headers.get('openchat-signature')!.split(',');
    expect(v1).toBe(`v1=${await hmac(hook.secret, `${t!.slice(2)}.${message.body}`)}`);
    const attempts = await json<{ data: { statusCode: number; error: null; attempt: number }[] }>(await call('GET', `${W}/webhooks/${hook.id}/attempts`, { token: boss }));
    expect(attempts.data.map((a) => [a.statusCode, a.error, a.attempt])).toEqual([[200, null, 1], [200, null, 1]]);
  });

  it('sends a note only to endpoints that include notes, and only for their websites and events', async () => {
    await endpoint({ events: ['message.created'] });
    const notes = await endpoint({ events: ['message.created'], includeNotes: true });
    await endpoint({ websiteIds: ['site_blog'] });
    const { id } = await startConversation();
    // The blog's endpoint heard nothing of the shop's conversation.
    expect(deliveries()).toHaveLength(2);
    jobs.length = 0;
    await call('POST', `${W}/conversations/${id}/messages`, { token: boss, body: { clientMessageId: `note-${++counter}-x`, type: 'internal_note', content: 'VIP' } });
    expect(deliveries().map((j) => (j.job.payload as WebhookJobPayload).endpointId)).toEqual([notes.id]);
  });

  it('leaves a note out of the conversation preview unless the endpoint includes notes', async () => {
    const plain = await endpoint({ events: ['conversation.updated'] });
    const notes = await endpoint({ events: ['conversation.updated'], includeNotes: true });
    const { id } = await startConversation();
    await call('POST', `${W}/conversations/${id}/messages`, { token: boss, body: { clientMessageId: `note-${++counter}-x`, type: 'internal_note', content: 'VIP customer' } });
    jobs.length = 0;
    const { version } = await json<{ version: number }>(await call('GET', `${W}/conversations/${id}`, { token: boss }));
    expect((await call('PATCH', `${W}/conversations/${id}`, { token: boss, body: { expectedVersion: version, priority: 'high' } })).status).toBe(200);
    const sent: Record<string, { lastMessage: { text: string } | null }> = {};
    for (const { job } of deliveries()) {
      const { fetcher, received } = receiver([200]);
      await runWebhookJob(job, testEnv, fetcher);
      sent[(job.payload as WebhookJobPayload).endpointId] = JSON.parse(received[0]!.body).data.conversation;
    }
    expect(sent[plain.id]!.lastMessage).toBeNull();
    expect(sent[notes.id]!.lastMessage?.text).toBe('VIP customer');
  });

  it('tries again with growing delays, and records why each attempt failed', async () => {
    const hook = await endpoint({ events: ['conversation.created'] });
    await startConversation();
    const first = deliveries()[0]!.job;
    jobs.length = 0;
    const { fetcher } = receiver([500]);
    await runWebhookJob(first, testEnv, fetcher);
    expect(jobs.map((j) => [(j.job.payload as WebhookJobPayload).attempt, j.delaySeconds])).toEqual([[2, 60]]);
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    for (const [answer, expected] of [[302, 'redirect'], [timeout, 'timeout'], [new TypeError('refused'), 'network']] as const) {
      const next = jobs.at(-1)!.job;
      await runWebhookJob(next, testEnv, receiver([answer]).fetcher);
      expect((await env.DB.prepare(`SELECT error FROM webhook_attempts ORDER BY created_at DESC, id DESC LIMIT 1`).first<{ error: string }>())?.error).toBe(expected);
    }
    expect(jobs.map((j) => j.delaySeconds)).toEqual([60, 300, 1800, 7200]);
    // After the seventh, nothing more.
    const seventh = { ...first, idempotencyKey: `${first.idempotencyKey}:7`, payload: { ...(first.payload as WebhookJobPayload), attempt: 7 } };
    jobs.length = 0;
    await runWebhookJob(seventh, testEnv, receiver([500]).fetcher);
    expect(jobs).toEqual([]);
    const endpointRow = await env.DB.prepare(`SELECT failing_since AS failing, enabled FROM webhook_endpoints WHERE id = ?1`).bind(hook.id).first<{ failing: number; enabled: number }>();
    expect(endpointRow?.failing).toBeGreaterThan(0);
    expect(endpointRow?.enabled).toBe(1);
    // A success clears the failing time.
    await runWebhookJob({ ...first, idempotencyKey: `${first.idempotencyKey}:ok` }, testEnv, receiver([204]).fetcher);
    expect((await env.DB.prepare(`SELECT failing_since AS failing FROM webhook_endpoints WHERE id = ?1`).bind(hook.id).first<{ failing: number | null }>())?.failing).toBeNull();
  });

  it('turns off an endpoint that has failed for 3 days, tells its supervisors once, and sends no more', async () => {
    const hook = await endpoint({ events: ['conversation.created'] });
    await startConversation();
    const job = deliveries()[0]!.job;
    jobs.length = 0;
    await env.DB.prepare(`UPDATE webhook_endpoints SET failing_since = ?1 WHERE id = ?2`).bind(Date.now() - 3 * 24 * 60 * 60 * 1000 - 1000, hook.id).run();
    await runWebhookJob(job, testEnv, receiver([503]).fetcher);
    const row = await env.DB.prepare(`SELECT enabled, disabled_at AS disabledAt FROM webhook_endpoints WHERE id = ?1`).bind(hook.id).first<{ enabled: number; disabledAt: number }>();
    expect(row?.enabled).toBe(0);
    expect(row?.disabledAt).toBeGreaterThan(0);
    expect(jobs).toEqual([]);
    expect(emails.map((e) => e.type)).toEqual([WEBHOOK_DISABLED_EMAIL_JOB]);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'webhook.disabled' AND target_id = ?1`).bind(hook.id).first<{ n: number }>())?.n).toBe(1);
    const { received, fetcher } = receiver();
    await runWebhookJob({ ...job, idempotencyKey: `${job.idempotencyKey}:later` }, testEnv, fetcher);
    expect(received).toEqual([]);
    // Turned on again by a supervisor, it starts afresh.
    const on = await json<{ enabled: boolean; disabledAt: null; failingSince: null }>(await call('PUT', `${W}/webhooks/${hook.id}`, { token: boss, body: { url: 'https://hooks.example.com/in', events: ['conversation.created'], enabled: true } }));
    expect(on).toMatchObject({ enabled: true, disabledAt: null, failingSince: null });
  });

  it('sends nothing for what was erased before delivery', async () => {
    await endpoint({ events: ['message.created'] });
    const { id } = await startConversation();
    await env.DB.prepare(`DELETE FROM messages WHERE conversation_id = ?1`).bind(id).run();
    const { received, fetcher } = receiver();
    for (const { job } of deliveries()) await runWebhookJob(job, testEnv, fetcher);
    expect(received).toEqual([]);
  });

  it('a rating is a conversation.updated event', async () => {
    await endpoint({ events: ['conversation.updated'] });
    const { id, visitor } = await startConversation();
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved' WHERE id = ?1`).bind(id).run();
    jobs.length = 0;
    expect((await call('PUT', `/api/v1/widget/conversations/${id}/rating`, { token: visitor, origin: SITE, body: { rating: 'good', comment: 'Quick' } })).status).toBe(204);
    expect(deliveries().map((j) => (j.job.payload as WebhookJobPayload).eventType)).toEqual(['conversation.updated']);
    const { received, fetcher } = receiver();
    await runWebhookJob(deliveries()[0]!.job, testEnv, fetcher);
    expect(JSON.parse(received[0]!.body).data.conversation.rating).toMatchObject({ value: 'good', comment: 'Quick' });
  });

  it('a test event and Send again go once, and a rolled secret signs beside the new one for a day', async () => {
    const hook = await endpoint({ events: ['conversation.created'] });
    expect((await call('POST', `${W}/webhooks/${hook.id}/ping`, { token: boss })).status).toBe(202);
    const ping = deliveries()[0]!.job;
    expect(ping.payload).toMatchObject({ eventType: 'ping', aggregateId: null, once: true });
    jobs.length = 0;
    const failed = receiver([500]);
    await runWebhookJob(ping, testEnv, failed.fetcher);
    expect(JSON.parse(failed.received[0]!.body)).toMatchObject({ type: 'ping', data: {} });
    expect(jobs).toEqual([]);
    const attempts = await json<{ data: { id: string; canResend: boolean }[] }>(await call('GET', `${W}/webhooks/${hook.id}/attempts`, { token: boss }));
    expect(attempts.data[0]?.canResend).toBe(false);
    expect((await call('POST', `${W}/webhooks/${hook.id}/attempts/${attempts.data[0]!.id}/resend`, { token: boss })).status).toBe(409);

    await startConversation();
    const created = deliveries()[0]!.job;
    await runWebhookJob(created, testEnv, receiver().fetcher);
    const sent = (await json<{ data: { id: string; eventType: string }[] }>(await call('GET', `${W}/webhooks/${hook.id}/attempts`, { token: boss }))).data.find((a) => a.eventType === 'conversation.created')!;
    jobs.length = 0;
    expect((await call('POST', `${W}/webhooks/${hook.id}/attempts/${sent.id}/resend`, { token: boss })).status).toBe(202);
    const again = deliveries()[0]!.job;
    expect(again.payload).toMatchObject({ eventId: (created.payload as WebhookJobPayload).eventId, once: true });

    const rolled = await json<{ secret: string; previousSecretUntil: string }>(await call('POST', `${W}/webhooks/${hook.id}/secret`, { token: boss }));
    expect(rolled.secret).not.toBe(hook.secret);
    const { received, fetcher } = receiver();
    await runWebhookJob(again, testEnv, fetcher);
    const [t, ...signatures] = received[0]!.headers.get('openchat-signature')!.split(',');
    const signed = `${t!.slice(2)}.${received[0]!.body}`;
    expect(signatures).toEqual([`v1=${await hmac(rolled.secret, signed)}`, `v1=${await hmac(hook.secret, signed)}`]);
  });

  it('sends at most 10 test events a minute to one webhook', async () => {
    const hook = await json<{ id: string }>(await add({ url: 'https://hooks.example.com/', events: ['message.created'] }));
    for (let i = 0; i < 10; i++) expect((await call('POST', `${W}/webhooks/${hook.id}/ping`, { token: boss })).status).toBe(202);
    const limited = await call('POST', `${W}/webhooks/${hook.id}/ping`, { token: boss });
    expect(limited.status).toBe(429);
    expect(deliveries()).toHaveLength(10);
  });

  it('WEBHOOKS=off sends nothing, even what was queued before', async () => {
    await endpoint({ events: ['conversation.created'] });
    await startConversation();
    const job = deliveries()[0]!.job;
    const { received, fetcher } = receiver();
    await runWebhookJob(job, { ...testEnv, WEBHOOKS: 'off' } as Env, fetcher);
    expect(received).toEqual([]);
  });
});
