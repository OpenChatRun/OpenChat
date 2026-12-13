import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { replyEmail } from '@openchat/core';
import type { EmailMessage } from '@openchat/email';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleQueue } from '../src/background';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = 'work_a';
const LONG_AGO = 1_000;

type Job = { type: string; workspaceId: string; idempotencyKey: string; notAfter?: string; payload: Record<string, unknown> };
let emailJobs: Job[] = [];
let otherJobs: Job[] = [];
const emailQueue = { send: async (job: Job) => void emailJobs.push(job), sendBatch: async (jobs: { body: Job }[]) => void emailJobs.push(...jobs.map((j) => j.body)) } as unknown as Queue;
const jobsQueue = { send: async (job: Job) => void otherJobs.push(job), sendBatch: async (jobs: { body: Job }[]) => void otherJobs.push(...jobs.map((j) => j.body)) } as unknown as Queue;
const configured = { ...env, EMAIL_QUEUE: emailQueue, JOBS_QUEUE: jobsQueue, NOTIFICATIONS_QUEUE: jobsQueue, EMAIL_PROVIDER: 'console', SYSTEM_EMAIL_FROM: 'no-reply@mail.example.com' } as unknown as Env;
/** As if the visitor had a socket open, which the test runtime cannot hold between calls. */
const withVisitorConnected = { ...configured, CONVERSATION_ROOM: { getByName: () => ({ connectionCount: async () => 1 }) } } as unknown as Env;
let queueEnv = configured;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { 'cf-connecting-ip': `203.0.113.${++counter % 250}`, ...(options.origin ? { origin: options.origin } : {}), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    configured,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

let sent: EmailMessage[] = [];
let sendImpl: (m: EmailMessage) => Promise<{ messageId: string }>;
const provider = { send: (m: EmailMessage) => sendImpl(m) };

async function deliver(queue: string, jobs: Job[]) {
  const outcomes: { job: Job; acked: boolean }[] = [];
  const messages = jobs.map((body) => {
    const outcome = { job: body, acked: false };
    outcomes.push(outcome);
    return { id: crypto.randomUUID(), body, attempts: 1, ack: () => { outcome.acked = true; }, retry: () => undefined };
  });
  await handleQueue({ queue, messages } as unknown as MessageBatch, queueEnv, { email: provider });
  return outcomes;
}


/** Sweeps, then runs whatever was queued, as cron and the queues would. Twice, since a follow-up takes two jobs. */
async function runSweep() {
  await sweepOutbox(configured, Date.now());
  for (let round = 0; round < 2; round++) {
    const jobs = otherJobs;
    const mail = emailJobs;
    otherJobs = [];
    emailJobs = [];
    if (jobs.length) await deliver('oc-local-jobs', jobs);
    if (mail.length) await deliver('oc-local-email', mail);
  }
}
let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

const tokens: Record<string, string> = {};
beforeEach(async () => {
  emailJobs = [];
  otherJobs = [];
  sent = [];
  queueEnv = configured;
  sendImpl = async (m) => {
    sent.push(m);
    return { messageId: `id-${sent.length}` };
  };
  const tables = ['automation_runs', 'automation_rules', 'email_unsubscribe_links', 'email_suppressions', 'email_deliveries', 'notification_preferences', 'outbox', 'audit_log', 'conversation_events', 'messages', 'conversation_read_cursors', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_tokens', 'auth_sessions', 'workspaces', 'users', 'installation'];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', ?1, 1, 1)`).bind(ORIGIN),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (?1, 'Acme', 'acme', 1, 1)`).bind(W),
    ...[['boss', 'supervisor'], ['agent', 'agent']].flatMap(([name, role]) => [
      env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)`).bind(`user_${name}`, `${name}@example.com`, name, hash),
      env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'active', 1, 1)`).bind(`mem_${name}`, W, `user_${name}`, role),
    ]),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES ('site_a', ?1, 'Site', 'key_a', json_array(?2), 1, 1)`).bind(W, SITE),
  ]);
  for (const name of ['boss', 'agent']) {
    const login = await call('POST', '/api/v1/auth/login', { body: { email: `${name}@example.com`, password: PASSWORD, clientType: 'dashboard' } });
    tokens[name] = ((await login.json()) as { accessToken: string }).accessToken;
  }
});


async function visitor(options: { email?: string | null; consent?: boolean } = {}) {
  const session = await call('POST', '/api/v1/widget/sessions', { origin: SITE, body: { websiteKey: 'key_a' } });
  const token = ((await session.json()) as { accessToken: string }).accessToken;
  const email = options.email === undefined ? 'vera@example.com' : options.email;
  if (email) await call('PATCH', '/api/v1/widget/me', { origin: SITE, token, body: { email, followUpConsent: options.consent ?? true } });
  const created = await call('POST', '/api/v1/widget/conversations', { origin: SITE, token, body: { clientMessageId: crypto.randomUUID(), content: 'private words' } });
  expect(created.status).toBe(201);
  return { token, id: ((await created.json()) as { id: string }).id };
}


const settings = `/api/v1/workspaces/${W}/reply-emails`;
const say = (id: string, content: string, type = 'text') => call('POST', `/api/v1/workspaces/${W}/conversations/${id}/messages`, { token: tokens.boss!, body: { clientMessageId: crypto.randomUUID(), type, content } });
const dueAt = async (id: string) => (await env.DB.prepare(`SELECT next_reply_email_at AS at FROM conversations WHERE id = ?1`).bind(id).first<{ at: number | null }>())!.at;
const emailedSeq = async (id: string) => (await env.DB.prepare(`SELECT reply_emailed_seq AS seq FROM conversations WHERE id = ?1`).bind(id).first<{ seq: number }>())!.seq;
/** As if every message so far had been sent this long ago, and the check were due. */
const age = (id: string, minutes: number) =>
  env.DB.batch([
    env.DB.prepare(`UPDATE messages SET created_at = created_at - ?2 WHERE conversation_id = ?1`).bind(id, minutes * 60_000),
    env.DB.prepare(`UPDATE conversations SET next_reply_email_at = ?2 WHERE id = ?1`).bind(id, LONG_AGO),
  ]);

describe('the setting', () => {
  it('is for supervisors, on by default, and audited when changed', async () => {
    expect((await call('GET', settings, { token: tokens.agent! })).status).toBe(403);
    expect((await call('PUT', settings, { token: tokens.agent!, body: { enabled: false, waitMinutes: 5 } })).status).toBe(403);
    expect(await (await call('GET', settings, { token: tokens.boss! })).json()).toEqual({ available: true, enabled: true, waitMinutes: 5 });
    const changed = await call('PUT', settings, { token: tokens.boss!, body: { enabled: false, waitMinutes: 30 } });
    expect(await changed.json()).toEqual({ available: true, enabled: false, waitMinutes: 30 });
    await call('PUT', settings, { token: tokens.boss!, body: { enabled: false, waitMinutes: 30 } });
    const audit = await env.DB.prepare(`SELECT metadata_json AS m FROM audit_log WHERE action = 'email.reply_settings_changed'`).all<{ m: string }>();
    expect(audit.results.map((r) => JSON.parse(r.m))).toEqual([{ enabled: 0, waitMinutes: 30 }]);
  });

  it('refuses a wait outside a minute to a day', async () => {
    for (const waitMinutes of [0, 1441, 2.5]) expect((await call('PUT', settings, { token: tokens.boss!, body: { enabled: true, waitMinutes } })).status).toBe(400);
  });
});

describe('the widget', () => {
  it('is told that replies are emailed, so that it can say so under its email field', async () => {
    const response = await call('GET', '/api/v1/widget/bootstrap?websiteKey=key_a', { origin: SITE });
    expect(((await response.json()) as { replyEmails?: boolean }).replyEmails).toBe(true);
  });
});

describe('scheduling', () => {
  it('looks a minute after a public reply, and not after a note or what the visitor says', async () => {
    const { id, token } = await visitor();
    expect(await dueAt(id)).toBeNull();
    await say(id, 'between us', 'internal_note');
    await call('POST', `/api/v1/widget/conversations/${id}/messages`, { origin: SITE, token, body: { clientMessageId: crypto.randomUUID(), content: 'more' } });
    expect(await dueAt(id)).toBeNull();
    const before = Date.now();
    await say(id, 'Hello Vera');
    const first = (await dueAt(id))!;
    expect(first).toBeGreaterThanOrEqual(before + 60_000 - 5_000);
    expect(first).toBeLessThanOrEqual(Date.now() + 60_000 + 5_000);
    await say(id, 'One more thing');
    expect(await dueAt(id)).toBe(first);
  });

  it('does not look when the workspace has turned it off', async () => {
    await call('PUT', settings, { token: tokens.boss!, body: { enabled: false, waitMinutes: 5 } });
    const { id } = await visitor();
    await say(id, 'Hello Vera');
    expect(await dueAt(id)).toBeNull();
  });
});

describe('sending', () => {
  it('emails an unread reply to a visitor who is not connected, once, without their words or a note', async () => {
    const { id } = await visitor({ consent: false });
    await say(id, 'between us', 'internal_note');
    await say(id, 'Your order ships <today>\nThanks');
    await age(id, 2);
    await runSweep();
    expect(sent).toHaveLength(1);
    const mail = sent[0]!;
    expect(mail.to).toBe('vera@example.com');
    expect(mail.from).toEqual({ name: 'Acme', email: 'no-reply@mail.example.com' });
    expect(mail.subject).toBe('New reply from Acme');
    expect(mail.text).toContain('Your order ships <today>\nThanks');
    expect(mail.html).toContain('Your order ships &lt;today&gt;<br>Thanks');
    for (const part of [mail.text!, mail.html]) {
      expect(part).not.toContain('private words');
      expect(part).not.toContain('between us');
      expect(part).toContain(SITE);
    }
    expect(mail.replyTo).toBeUndefined();
    expect(mail.headers).toMatchObject({ 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'X-Auto-Response-Suppress': 'OOF, AutoReply' });
    expect(await emailedSeq(id)).toBe(2);
    expect(await env.DB.prepare(`SELECT template, status, dedupe_key AS k FROM email_deliveries`).first()).toEqual({ template: 'reply', status: 'sent', k: `reply:${id}:2` });

    await age(id, 0);
    await runSweep();
    expect(sent).toHaveLength(1);
  });

  it('waits for a reply that is under a minute old, so that quick replies share an email', async () => {
    const { id } = await visitor();
    await say(id, 'Hello Vera');
    await env.DB.prepare(`UPDATE conversations SET next_reply_email_at = ?2 WHERE id = ?1`).bind(id, LONG_AGO).run();
    await runSweep();
    expect(sent).toHaveLength(0);
    expect(await dueAt(id)).toBeGreaterThan(Date.now());
    await say(id, 'And another');
    await age(id, 2);
    await runSweep();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Hello Vera');
    expect(sent[0]!.text).toContain('And another');

    await say(id, 'A third');
    await age(id, 2);
    await runSweep();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('A third');
    expect(sent[1]!.text).not.toContain('Hello Vera');
    expect(sent[1]!.subject).toBe(sent[0]!.subject);
  });

  it('names the earlier emails of a conversation, so that mail apps keep them in one thread', async () => {
    let n = 0;
    sendImpl = async (m) => {
      sent.push(m);
      return { messageId: `<id-${++n}@mail.example.com>` };
    };
    const { id } = await visitor();
    for (const text of ['One', 'Two', 'Three']) {
      await say(id, text);
      await age(id, 2);
      await runSweep();
    }
    expect(sent[0]!.headers).not.toHaveProperty('References');
    expect(sent[1]!.headers).toMatchObject({ 'In-Reply-To': '<id-1@mail.example.com>', References: '<id-1@mail.example.com>' });
    expect(sent[2]!.headers).toMatchObject({ 'In-Reply-To': '<id-2@mail.example.com>', References: '<id-1@mail.example.com> <id-2@mail.example.com>' });

    // A provider that answers with some other kind of ID gives nothing to refer to.
    const other = await visitor();
    sendImpl = async (m) => {
      sent.push(m);
      return { messageId: 'abc-123' };
    };
    for (const text of ['One', 'Two']) {
      await say(other.id, text);
      await age(other.id, 2);
      await runSweep();
    }
    expect(sent[4]!.headers).not.toHaveProperty('References');
  });

  it('waits out the workspace wait while the visitor is still connected, then sends', async () => {
    queueEnv = withVisitorConnected;
    const { id } = await visitor();
    await say(id, 'Hello Vera');
    await age(id, 2);
    await runSweep();
    expect(sent).toHaveLength(0);
    const again = (await dueAt(id))!;
    expect(again).toBeGreaterThan(Date.now() + 2 * 60_000);
    expect(again).toBeLessThan(Date.now() + 4 * 60_000);
    await age(id, 4);
    await runSweep();
    expect(sent).toHaveLength(1);
  });

  it('sends nothing once the visitor has read the reply', async () => {
    const { id, token } = await visitor();
    await say(id, 'Hello Vera');
    expect((await call('POST', `/api/v1/widget/conversations/${id}/read`, { origin: SITE, token, body: { deliveredSeq: 2, readSeq: 2 } })).status).toBeLessThan(300);
    await age(id, 10);
    await runSweep();
    expect(sent).toHaveLength(0);
    expect(await dueAt(id)).toBeNull();
  });

  it('sends nothing without an address, to an address not to email, or when turned off since', async () => {
    const none = await visitor({ email: null });
    await say(none.id, 'Hello');
    const listed = await visitor({ email: 'no@example.com' });
    await call('POST', `/api/v1/workspaces/${W}/email-suppressions`, { token: tokens.boss!, body: { email: 'no@example.com' } });
    await say(listed.id, 'Hello');
    for (const c of [none, listed]) await age(c.id, 10);
    await runSweep();
    expect(sent).toHaveLength(0);

    const late = await visitor();
    await say(late.id, 'Hello');
    await call('PUT', settings, { token: tokens.boss!, body: { enabled: false, waitMinutes: 5 } });
    await age(late.id, 10);
    await runSweep();
    expect(sent).toHaveLength(0);
  });

  it('names the member only when the website shows names', async () => {
    const { id } = await visitor();
    await say(id, 'Hello Vera');
    await age(id, 2);
    await runSweep();
    expect(sent[0]!.text).toContain('Acme:\nHello Vera');
    expect(sent[0]!.text).not.toContain('boss');

    await env.DB.prepare(`UPDATE websites SET settings_json = json_object('showAgentNames', json('true'))`).run();
    await say(id, 'Me again');
    await age(id, 2);
    await runSweep();
    expect(sent[1]!.text).toContain('boss:\nMe again');
  });

  it('stops at 20 emails a day for one conversation', async () => {
    const { id } = await visitor();
    await env.DB.batch(
      Array.from({ length: 20 }, (_, i) =>
        env.DB.prepare(`INSERT INTO email_deliveries (id, workspace_id, dedupe_key, template, recipient_hash, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'reply', 'h', 'sent', ?4, ?4)`).bind(`ed_${i}`, W, `reply:${id}:${100 + i}`, Date.now()),
      ),
    );
    await say(id, 'Hello Vera');
    await age(id, 2);
    await runSweep();
    expect(sent).toHaveLength(0);
  });

  it('is retried when the provider fails, and then sends once', async () => {
    const { id } = await visitor();
    await say(id, 'Hello Vera');
    await age(id, 2);
    sendImpl = async () => {
      throw new Error('down');
    };
    await sweepOutbox(configured, Date.now());
    const jobs = emailJobs;
    emailJobs = [];
    expect((await deliver('oc-local-email', jobs))[0]!.acked).toBe(false);
    expect(await emailedSeq(id)).toBe(0);
    sendImpl = async (m) => {
      sent.push(m);
      return { messageId: 'ok' };
    };
    expect((await deliver('oc-local-email', jobs))[0]!.acked).toBe(true);
    await deliver('oc-local-email', jobs);
    expect(sent).toHaveLength(1);
  });
});

describe('follow-ups', () => {
  it('are skipped for a last message the visitor already has by email', async () => {
    await call('POST', `/api/v1/workspaces/${W}/follow-up-rules`, { token: tokens.boss!, body: { name: 'Quiet', inactiveMinutes: 30 } });
    const { id } = await visitor();
    await say(id, 'Hello Vera');
    await age(id, 2);
    await runSweep();
    expect(sent).toHaveLength(1);
    await env.DB.prepare(`UPDATE conversations SET next_automation_at = ?2, last_visitor_message_at = ?2, last_agent_message_at = ?2 WHERE id = ?1`).bind(id, LONG_AGO).run();
    await runSweep();
    expect(sent).toHaveLength(1);
  });
});

describe('the email', () => {
  const base = { workspaceName: 'Acme', websiteUrl: 'https://shop.example', unsubscribeUrl: 'https://chat.example.com/u?token=t' };

  it('marks the assistant, lists files by name, and escapes everything written', () => {
    const mail = replyEmail({ ...base, language: null, replies: [{ senderName: 'Ava <b>', fromAssistant: true, content: '<script>x</script>', attachmentNames: ['bill.pdf', 'a\nb.png'] }] });
    expect(mail.text).toContain('Ava <b> (AI assistant):');
    expect(mail.text).toContain('bill.pdf, a b.png');
    expect(mail.html).toContain('Ava &lt;b&gt; (AI assistant)');
    expect(mail.html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(mail.html).not.toContain('<script>');
    expect(mail.text).toContain('Answers to this email are not read.');
  });

  it('says it may not be theirs, with a report link, in every language', () => {
    const mail = replyEmail({ ...base, language: null, replies: [] });
    expect(mail.text).toContain("Didn't start this chat? Someone may have typed your email address. Report it and stop these emails: https://chat.example.com/u?token=t&report=1");
    expect(mail.html).toContain('href="https://chat.example.com/u?token=t&amp;report=1"');
    for (const language of ['es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'ar', 'he']) {
      const translated = replyEmail({ ...base, language, replies: [] });
      expect(translated.text).toContain('&report=1');
      expect(translated.text).not.toContain("Didn't start this chat?");
    }
  });

  it("speaks the visitor's language when the widget has it, and English otherwise", () => {
    const subject = (language: string | null) => replyEmail({ ...base, language, replies: [] }).subject;
    expect(subject('fr-CA')).toBe('Nouvelle réponse de Acme');
    expect(subject('zh-HK')).toBe('Acme 有新回覆');
    expect(subject('zh')).toBe('Acme 有新回复');
    expect(subject('ru')).toBe('New reply from Acme');
    expect(subject('ar-EG')).toBe('رد جديد من Acme');
    expect(subject('he')).toBe('תשובה חדשה מ־Acme');
  });

  it('is laid out right to left in Arabic and Hebrew, with each reply in its own direction (ADR-0035)', () => {
    const reply = { senderName: 'Ava', fromAssistant: false, content: 'Your order is on its way.', attachmentNames: [] };
    const arabic = replyEmail({ ...base, language: 'ar', replies: [reply] });
    expect(arabic.html.startsWith('<div dir="rtl"')).toBe(true);
    expect(arabic.html).toContain('border-right:3px');
    expect(arabic.html).toContain('<p style="margin:0" dir="auto">Your order is on its way.</p>');
    const english = replyEmail({ ...base, language: 'en', replies: [reply] });
    expect(english.html).not.toContain('dir="rtl"');
    expect(english.html).toContain('border-left:3px');
  });
});
