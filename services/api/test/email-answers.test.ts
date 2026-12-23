import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { replyTokenHash } from '@openchat/core';
import { openDatabase, purgeHousekeeping } from '@openchat/database';
import type { EmailMessage } from '@openchat/email';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleQueue } from '../src/background';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import { handleEmail, INBOUND_PREFIX } from '../src/email/inbound';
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
const configured = { ...env, EMAIL_QUEUE: emailQueue, JOBS_QUEUE: jobsQueue, NOTIFICATIONS_QUEUE: jobsQueue, EMAIL_PROVIDER: 'console', SYSTEM_EMAIL_FROM: 'no-reply@mail.example.com', REPLY_EMAIL_ADDRESS: 'reply@mail.example.com' } as unknown as Env;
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
  const tables = ['conversation_reply_addresses', 'attachments', 'automation_runs', 'automation_rules', 'email_unsubscribe_links', 'email_suppressions', 'email_deliveries', 'notification_preferences', 'outbox', 'audit_log', 'conversation_events', 'messages', 'conversation_read_cursors', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_tokens', 'auth_sessions', 'workspaces', 'users', 'installation'];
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


const say = (id: string, content: string, type = 'text') => call('POST', `/api/v1/workspaces/${W}/conversations/${id}/messages`, { token: tokens.boss!, body: { clientMessageId: crypto.randomUUID(), type, content } });
/** As if every message so far had been sent this long ago, and the check were due. */
const age = (id: string, minutes: number) =>
  env.DB.batch([
    env.DB.prepare(`UPDATE messages SET created_at = created_at - ?2 WHERE conversation_id = ?1`).bind(id, minutes * 60_000),
    env.DB.prepare(`UPDATE conversations SET next_reply_email_at = ?2 WHERE id = ?1`).bind(id, LONG_AGO),
  ]);


/** A reply is emailed, and the address it can be answered at comes back. */
async function emailedReply(options: { email?: string } = {}) {
  const v = await visitor(options);
  await say(v.id, 'Hello Vera');
  await age(v.id, 10);
  await runSweep();
  const replyTo = sent.at(-1)!.replyTo!;
  return { ...v, replyTo };
}

const CRLF = '\r\n';
function mime(input: { from?: string; messageId?: string; text?: string; html?: string; headers?: Record<string, string>; files?: { name: string; type: string; bytes: Uint8Array; inline?: boolean }[] }) {
  const b = 'b0undary';
  const head = [`From: Vera <${input.from ?? 'vera@example.com'}>`, 'To: reply@mail.example.com', 'Subject: Re: New reply from Acme', `Message-ID: ${input.messageId ?? `<${crypto.randomUUID()}@mail.test>`}`, 'MIME-Version: 1.0', ...Object.entries(input.headers ?? {}).map(([k, v]) => `${k}: ${v}`)];
  const parts = [
    ...(input.text === undefined ? [] : [`Content-Type: text/plain; charset=utf-8${CRLF}${CRLF}${input.text}`]),
    ...(input.html === undefined ? [] : [`Content-Type: text/html; charset=utf-8${CRLF}${CRLF}${input.html}`]),
    ...(input.files ?? []).map((f) => `Content-Type: ${f.type}; name="${f.name}"${CRLF}Content-Disposition: ${f.inline ? 'inline' : 'attachment'}; filename="${f.name}"${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}${btoa(String.fromCharCode(...f.bytes))}`),
  ];
  return [...head, `Content-Type: multipart/mixed; boundary="${b}"`, '', ...parts.map((p) => `--${b}${CRLF}${p}`), `--${b}--`, ''].join(CRLF);
}

/** As Email Routing would hand it over. Then the job runs, as the queue would run it. */
async function receive(to: string, raw: string, options: { from?: string; headers?: Record<string, string>; rawSize?: number; run?: boolean } = {}) {
  const bytes = new TextEncoder().encode(raw);
  let rejected: string | null = null;
  await handleEmail(
    { from: options.from ?? 'vera@example.com', to, headers: new Headers(options.headers ?? {}), raw: new Response(bytes).body!, rawSize: options.rawSize ?? bytes.byteLength, setReject: (reason: string) => void (rejected = reason) },
    configured,
  );
  const queued = otherJobs.filter((j) => j.type === 'email.inbound');
  if (options.run !== false) await runSweep();
  return { rejected: rejected as string | null, queued };
}

const messagesOf = async (id: string) =>
  (await env.DB.prepare(`SELECT m.content, m.sender_type AS senderType, m.message_type AS type, m.metadata_json AS metadata, (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS files FROM messages m WHERE m.conversation_id = ?1 ORDER BY m.seq`).bind(id).all<{ content: string; senderType: string; type: string; metadata: string; files: number }>()).results;
const storedEmails = async () => (await env.ATTACHMENTS.list({ prefix: INBOUND_PREFIX })).objects.length;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(1)]);

describe('the reply email', () => {
  it('can be answered at an address of its own, of which only a hash is kept', async () => {
    const first = await emailedReply();
    expect(first.replyTo).toMatch(/^reply\+[a-z2-7]{52}@mail\.example\.com$/);
    expect(sent.at(-1)!.text).toContain('You can also answer by replying to this email.');
    await say(first.id, 'And another thing');
    await age(first.id, 10);
    await runSweep();
    expect(sent.at(-1)!.replyTo).not.toBe(first.replyTo);
    const rows = await env.DB.prepare(`SELECT token_hash AS h, conversation_id AS c FROM conversation_reply_addresses`).all<{ h: string; c: string }>();
    expect(rows.results.map((r) => r.c)).toEqual([first.id, first.id]);
    const token = first.replyTo.slice('reply+'.length, first.replyTo.indexOf('@'));
    expect(rows.results.map((r) => r.h)).toContain(await replyTokenHash(token));
    expect(JSON.stringify(rows.results)).not.toContain(token);
  });

  it('has no Reply-To on an installation that receives no email', async () => {
    queueEnv = { ...configured, REPLY_EMAIL_ADDRESS: undefined } as unknown as Env;
    const v = await visitor();
    await say(v.id, 'Hello Vera');
    await age(v.id, 10);
    await runSweep();
    expect(sent.at(-1)!.replyTo).toBeUndefined();
    expect(sent.at(-1)!.text).toContain('Answers to this email are not read.');
  });
});

describe('an answer by email', () => {
  it('is announced to the team at once, without waiting for the sweep', async () => {
    const v = await emailedReply();
    const { queued } = await receive(v.replyTo, mime({ text: 'Blue, please.' }), { run: false });
    otherJobs = [];
    await deliver('oc-local-jobs', queued);
    const waiting = await env.DB.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE topic = 'message.created' AND dispatched_at IS NULL AND aggregate_id IN (SELECT id FROM messages WHERE conversation_id = ?1)`).bind(v.id).first<{ n: number }>();
    expect((await messagesOf(v.id)).at(-1)!.content).toBe('Blue, please.');
    expect(waiting!.n).toBe(0);
  });

  it('becomes the visitor\'s message, without what their mail app quoted, and the stored email goes', async () => {
    const { id, replyTo } = await emailedReply();
    const result = await receive(replyTo.toUpperCase().replace('REPLY+', 'Reply+'), mime({ text: 'Thanks, that works!\n\nOn Fri, 4 Dec 2026 at 10:00, Acme <no-reply@mail.example.com> wrote:\n> Acme replied in your chat:\n> Hello Vera\n' }));
    expect(result.rejected).toBeNull();
    expect(result.queued).toHaveLength(1);
    expect(JSON.stringify(result.queued[0]!.payload)).not.toContain('Thanks');
    const messages = await messagesOf(id);
    expect(messages.at(-1)).toMatchObject({ content: 'Thanks, that works!', senderType: 'visitor', type: 'text' });
    expect(JSON.parse(messages.at(-1)!.metadata)).toEqual({ email: {} });
    expect(await storedEmails()).toBe(0);
    const listed = await call('GET', `/api/v1/workspaces/${W}/conversations/${id}/messages`, { token: tokens.agent! });
    const items = ((await listed.json()) as { data: { content: string; email?: object }[] }).data;
    expect(items.at(-1)).toMatchObject({ content: 'Thanks, that works!', email: {} });
    expect(items.at(-2)!.email).toBeUndefined();
  });

  it('is dropped from someone the team blocked, and its files go too (ADR-0045)', async () => {
    const { id, replyTo } = await emailedReply();
    const before = (await messagesOf(id)).length;
    await env.DB.prepare(`UPDATE contacts SET blocked_at = 1`).run();
    expect((await receive(replyTo, mime({ text: 'Buy this' }))).rejected).toBeNull();
    expect(await messagesOf(id)).toHaveLength(before);
    expect(await storedEmails()).toBe(0);
  });

  it('opens a resolved conversation again', async () => {
    const { id, replyTo } = await emailedReply();
    await call('PATCH', `/api/v1/workspaces/${W}/conversations/${id}`, { token: tokens.boss!, body: { status: 'resolved' } });
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved' WHERE id = ?1`).bind(id).run();
    await receive(replyTo, mime({ text: 'One more question' }));
    expect((await env.DB.prepare(`SELECT status FROM conversations WHERE id = ?1`).bind(id).first<{ status: string }>())!.status).toBe('open');
  });

  it('is written once, however often the email or its job arrives', async () => {
    const { id, replyTo } = await emailedReply();
    const raw = mime({ text: 'Only once', messageId: '<same@mail.test>' });
    const first = await receive(replyTo, raw, { run: false });
    await deliver('oc-local-jobs', first.queued);
    await deliver('oc-local-jobs', first.queued);
    otherJobs = [];
    await receive(replyTo, raw);
    expect((await messagesOf(id)).filter((m) => m.content === 'Only once')).toHaveLength(1);
    expect(await storedEmails()).toBe(0);
  });

  it('shows the address it came from when that is not the contact\'s', async () => {
    const { id, replyTo } = await emailedReply();
    await receive(replyTo, mime({ text: 'From my work address', from: 'Vera.Work@Corp.example' }), { from: 'vera.work@corp.example' });
    expect(JSON.parse((await messagesOf(id)).at(-1)!.metadata)).toEqual({ email: { from: 'vera.work@corp.example' } });
    // Later reply emails still go only to the contact's own address.
    await say(id, 'Noted');
    await age(id, 10);
    await runSweep();
    expect(sent.at(-1)!.to).toBe('vera@example.com');
  });

  it('keeps the files the widget would take, and counts the rest', async () => {
    const { id, replyTo } = await emailedReply();
    await receive(replyTo, mime({ text: 'See attached', files: [{ name: 'shot.png', type: 'image/png', bytes: PNG }, { name: 'page.html', type: 'text/html', bytes: new TextEncoder().encode('<script>1</script>') }, { name: 'fake.png', type: 'image/png', bytes: new TextEncoder().encode('<html>') }, { name: 'logo.png', type: 'image/png', bytes: PNG, inline: true }] }));
    const last = (await messagesOf(id)).at(-1)!;
    expect(last).toMatchObject({ content: 'See attached', type: 'image', files: 1 });
    expect(JSON.parse(last.metadata)).toEqual({ email: { filesNotKept: 2 } });
    const file = await env.DB.prepare(`SELECT storage_key AS k, filename, content_type AS t, uploaded_by_type AS by FROM attachments WHERE conversation_id = ?1`).bind(id).first<{ k: string; filename: string; t: string; by: string }>();
    expect(file).toMatchObject({ filename: 'shot.png', t: 'image/png', by: 'visitor' });
    expect(await env.ATTACHMENTS.head(file!.k)).not.toBeNull();
  });

  it('reads an email that has only HTML, and cuts a message that is too long', async () => {
    const { id, replyTo } = await emailedReply();
    await receive(replyTo, mime({ html: '<div>Yes &amp; thanks<br>Vera</div><blockquote>Hello Vera</blockquote>' }));
    expect((await messagesOf(id)).at(-1)!.content).toBe('Yes & thanks\nVera');
    await receive(replyTo, mime({ text: 'x'.repeat(9000) }));
    const long = (await messagesOf(id)).at(-1)!.content;
    expect(long).toHaveLength(4000);
    expect(long.endsWith('…')).toBe(true);
  });

  it('never reaches the visitor as an internal note, and never touches another conversation', async () => {
    const one = await emailedReply();
    const two = await emailedReply({ email: 'otto@example.com' });
    await receive(two.replyTo, mime({ text: 'For conversation two', from: 'vera@example.com' }));
    expect((await messagesOf(one.id)).map((m) => m.content)).not.toContain('For conversation two');
    const seen = await call('GET', `/api/v1/widget/conversations/${two.id}/messages`, { origin: SITE, token: two.token });
    expect(JSON.stringify(await seen.json())).toContain('For conversation two');
  });
});

describe('what is refused or dropped', () => {
  it('refuses an address with no token, a made-up token, and a deleted conversation, in the same words', async () => {
    const { id, replyTo } = await emailedReply();
    const unknown = `reply+${'a'.repeat(52)}@mail.example.com`;
    for (const to of ['reply@mail.example.com', 'reply+short@mail.example.com', unknown, replyTo.replace('@mail.example.com', '@other.example')]) {
      expect((await receive(to, mime({ text: 'hi' }))).rejected).toBe('Address not in use');
    }
    await env.DB.prepare(`UPDATE conversations SET status = 'archived' WHERE id = ?1`).bind(id).run();
    expect((await receive(replyTo, mime({ text: 'hi' }))).rejected).toBe('Address not in use');
    expect(await storedEmails()).toBe(0);
  });

  it('refuses an address 90 days after its email, in the same words, and housekeeping deletes it', async () => {
    const { replyTo } = await emailedReply();
    await env.DB.prepare('UPDATE conversation_reply_addresses SET created_at = created_at - 89 * 86400000').run();
    expect((await receive(replyTo, mime({ text: 'still fine' }))).rejected).toBeNull();
    await env.DB.prepare('UPDATE conversation_reply_addresses SET created_at = created_at - 2 * 86400000').run();
    expect((await receive(replyTo, mime({ text: 'too late' }))).rejected).toBe('Address not in use');
    await purgeHousekeeping(openDatabase(env.DB), 100);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM conversation_reply_addresses').first('n')).toBe(0);
  });

  it('takes nothing on an installation without a reply address', async () => {
    const { replyTo } = await emailedReply();
    let rejected: string | null = null;
    await handleEmail({ from: 'vera@example.com', to: replyTo, headers: new Headers(), raw: new Response('x').body!, rawSize: 1, setReject: (r: string) => void (rejected = r) }, { ...configured, REPLY_EMAIL_ADDRESS: undefined } as unknown as Env);
    expect(rejected).toBe('Address not in use');
  });

  it('drops automatic email without an answer, so that two systems do not write to each other for ever', async () => {
    const { id, replyTo } = await emailedReply();
    const before = (await messagesOf(id)).length;
    for (const [from, headers] of [
      ['vera@example.com', { 'Auto-Submitted': 'auto-replied' }],
      ['vera@example.com', { Precedence: 'bulk' }],
      ['vera@example.com', { 'X-Autoreply': 'yes' }],
      ['', {}],
      ['MAILER-DAEMON@mx.example.com', {}],
    ] as [string, Record<string, string>][]) {
      const result = await receive(replyTo, mime({ text: 'I am out of the office' }), { from, headers });
      expect(result.rejected).toBeNull();
      expect(result.queued).toHaveLength(0);
    }
    expect((await receive(replyTo, mime({ text: 'A person' }), { headers: { 'Auto-Submitted': 'no' } })).queued).toHaveLength(1);
    expect(await messagesOf(id)).toHaveLength(before + 1);
  });

  it('refuses an email over 10 MiB, and more than 30 an hour to one address', async () => {
    const { id, replyTo } = await emailedReply();
    expect((await receive(replyTo, mime({ text: 'big' }), { rawSize: 10 * 1024 * 1024 + 1 })).rejected).toBe('Message too large');
    for (let i = 0; i < 30; i++) expect((await receive(replyTo, mime({ text: `n${i}` }), { run: false })).rejected).toBeNull();
    expect((await receive(replyTo, mime({ text: 'one too many' }), { run: false })).rejected).toBe('Too many messages. Try again later');
    await runSweep();
    expect((await messagesOf(id)).map((m) => m.content)).not.toContain('one too many');
  });

  it('drops an email with nothing in it but a quote', async () => {
    const { id, replyTo } = await emailedReply();
    const before = (await messagesOf(id)).length;
    await receive(replyTo, mime({ text: '\n\nOn Fri, 4 Dec 2026, Acme wrote:\n> Hello Vera\n' }));
    expect(await messagesOf(id)).toHaveLength(before);
    expect(await storedEmails()).toBe(0);
  });

  it('goes with its conversation', async () => {
    const { id, replyTo } = await emailedReply();
    const queued = (await receive(replyTo, mime({ text: 'Too late' }), { run: false })).queued;
    otherJobs = [];
    await env.DB.batch(['conversation_reply_addresses', 'outbox', 'conversation_events', 'messages', 'conversation_read_cursors'].map((t) => env.DB.prepare(t === 'outbox' ? `DELETE FROM outbox` : `DELETE FROM ${t} WHERE conversation_id = ?1`).bind(...(t === 'outbox' ? [] : [id]))));
    await deliver('oc-local-jobs', queued);
    expect(await storedEmails()).toBe(0);
  });
});
