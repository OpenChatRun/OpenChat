import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { emailSubject, gmailConfirmLink, inboxCodeFrom, isProvenSender, newInboxCode, parseInboxBase, referencedMessageIds } from '@openchat/core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleQueue } from '../src/background';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import { handleEmail, INBOUND_PREFIX } from '../src/email/inbound';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const PASSWORD = 'correct horse battery';
const W = 'work_a';
const CF = 'mx.cloudflare.net';

type Job = { type: string; workspaceId: string; idempotencyKey: string; payload: Record<string, unknown> };
let otherJobs: Job[] = [];
const jobsQueue = { send: async (job: Job) => void otherJobs.push(job), sendBatch: async (jobs: { body: Job }[]) => void otherJobs.push(...jobs.map((j) => j.body)) } as unknown as Queue;
const configured = {
  ...env,
  EMAIL_QUEUE: jobsQueue,
  JOBS_QUEUE: jobsQueue,
  NOTIFICATIONS_QUEUE: jobsQueue,
  EMAIL_PROVIDER: 'console',
  SYSTEM_EMAIL_FROM: 'no-reply@mail.example.com',
  REPLY_EMAIL_ADDRESS: 'reply@mail.example.com',
  INBOX_EMAIL_ADDRESS: 'inbox@mail.example.com',
} as unknown as Env;
let callEnv = configured;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { 'cf-connecting-ip': `203.0.113.${++counter % 250}`, ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    callEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function runJobs() {
  await sweepOutbox(configured, Date.now());
  for (let round = 0; round < 2; round++) {
    const jobs = otherJobs;
    otherJobs = [];
    if (!jobs.length) continue;
    const messages = jobs.map((body) => ({ id: crypto.randomUUID(), body, attempts: 1, ack: () => undefined, retry: () => undefined }));
    await handleQueue({ queue: 'oc-local-jobs', messages } as unknown as MessageBatch, configured, { email: { send: async () => ({ messageId: 'x' }) } });
  }
}

let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

let admin = '';
let agent = '';
beforeEach(async () => {
  otherJobs = [];
  callEnv = configured;
  const tables = ['email_message_ids', 'website_email_channels', 'attachments', 'outbox', 'audit_log', 'conversation_events', 'messages', 'conversation_read_cursors', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', ?1, 1, 1)`).bind(ORIGIN),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (?1, 'Acme', 'acme', 1, 1)`).bind(W),
    ...[['boss', 'supervisor', 1], ['agent', 'agent', 0]].flatMap(([name, role, isAdmin]) => [
      env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 1)`).bind(`user_${name}`, `${name}@example.com`, name, hash, isAdmin),
      env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'active', 1, 1)`).bind(`mem_${name}`, W, `user_${name}`, role),
    ]),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES ('site_a', ?1, 'Site', 'key_a', '[]', 1, 1)`).bind(W),
  ]);
  const login = async (name: string) => ((await (await call('POST', '/api/v1/auth/login', { body: { email: `${name}@example.com`, password: PASSWORD, clientType: 'dashboard' } })).json()) as { accessToken: string }).accessToken;
  admin = await login('boss');
  agent = await login('agent');
});

const PATH = `/api/v1/admin/workspaces/${W}/websites/site_a/email`;
type Channel = { address: string; supportAddress: string | null; enabled: boolean; lastReceivedAt: string | null; gmailConfirmation: { url: string; at: string } | null };

async function setUp(body: Record<string, unknown> = { supportAddress: 'support@acme.example' }): Promise<Channel> {
  const response = await call('PUT', PATH, { token: admin, body });
  expect(response.status).toBe(200);
  return (await response.json()) as Channel;
}

const CRLF = '\r\n';
function mime(input: { from?: string; name?: string; subject?: string; messageId?: string; inReplyTo?: string; references?: string; cc?: string; text?: string; auth?: string | null; headers?: Record<string, string> }) {
  const from = input.from ?? 'carla@customer.example';
  const auth = input.auth === undefined ? `${CF}; dkim=pass header.d=${from.split('@')[1]} header.s=s1; dmarc=pass header.from=${from.split('@')[1]} policy.dmarc=none; spf=none` : input.auth;
  return [
    ...(auth === null ? [] : [`Authentication-Results: ${auth}`]),
    `From: ${input.name ?? 'Carla'} <${from}>`,
    'To: support@acme.example',
    ...(input.cc ? [`Cc: ${input.cc}`] : []),
    `Subject: ${input.subject ?? 'My order has not arrived'}`,
    `Message-ID: ${input.messageId ?? `<${crypto.randomUUID()}@customer.example>`}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    ...Object.entries(input.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    input.text ?? 'Hello, order 1234 has not arrived.\n\n> an old quote\n',
    '',
  ].join(CRLF);
}

async function receive(to: string, raw: string, options: { envelopeFrom?: string; headers?: Record<string, string>; run?: boolean } = {}) {
  const bytes = new TextEncoder().encode(raw);
  const headers = new Headers(options.headers ?? {});
  const from = /^From: (.*)$/m.exec(raw)?.[1];
  if (from && !headers.has('from')) headers.set('from', from.trim());
  let rejected: string | null = null;
  await handleEmail({ from: options.envelopeFrom ?? 'bounce@customer.example', to, headers, raw: new Response(bytes).body!, rawSize: bytes.byteLength, setReject: (reason: string) => void (rejected = reason) }, configured);
  const queued = otherJobs.filter((j) => j.type === 'email.channel').length;
  if (options.run !== false) await runJobs();
  return { rejected: rejected as string | null, queued };
}

const conversations = async () =>
  (await env.DB.prepare(`SELECT id, channel, channel_kind AS kind, subject, contact_id AS contactId, status FROM conversations ORDER BY created_at, id`).all<{ id: string; channel: string; kind: string | null; subject: string | null; contactId: string; status: string }>()).results;
const messagesOf = async (id: string) =>
  (await env.DB.prepare(`SELECT content, sender_type AS senderType, sender_id AS senderId, metadata_json AS metadata FROM messages WHERE conversation_id = ?1 ORDER BY seq`).bind(id).all<{ content: string; senderType: string; senderId: string; metadata: string }>()).results;

describe('the pure parts', () => {
  it('makes codes of 32 base32 characters, and reads them back from an address in any case', () => {
    const code = newInboxCode();
    expect(code).toMatch(/^[a-z2-7]{32}$/);
    expect(newInboxCode()).not.toBe(code);
    const base = parseInboxBase('Inbox@Mail.Example.com')!;
    expect(inboxCodeFrom(`INBOX+${code.toUpperCase()}@MAIL.EXAMPLE.COM`, base)).toBe(code);
    expect(inboxCodeFrom(`inbox+${code}x@mail.example.com`, base)).toBeNull();
    expect(inboxCodeFrom(`reply+${code}@mail.example.com`, base)).toBeNull();
    expect(parseInboxBase('a'.repeat(32) + '@example.com')).toBeNull();
  });

  it("trusts only Cloudflare's own result, and only for the From header's domain", () => {
    // As seen on 2026-12-06: forwarded by Gmail from a domain with p=reject.
    const forwarded =
      'mx.cloudflare.net; dkim=pass header.d=openchat.run header.s=cf-bounce header.b=x; dkim=pass header.d=cloudflare-email.net header.s=cf2024-1 header.b=y; dmarc=pass header.from=openchat.run policy.dmarc=reject; spf=pass smtp.mailfrom="a+caf_=b=openchat.run@gmail.com"; arc=pass';
    expect(isProvenSender(forwarded, 'noreply@openchat.run')).toBe(true);
    expect(isProvenSender(forwarded, 'someone@other.example')).toBe(false);
    expect(isProvenSender('mx.cloudflare.net; dkim=pass header.d=mail.shop.example header.s=a', 'a@shop.example')).toBe(true);
    expect(isProvenSender('mx.cloudflare.net; dmarc=none header.from=x.example; spf=pass smtp.mailfrom=a@x.example', 'a@x.example')).toBe(false);
    expect(isProvenSender('mx.evil.example; dmarc=pass header.from=x.example', 'a@x.example')).toBe(false);
    expect(isProvenSender(null, 'a@x.example')).toBe(false);
  });

  it('reads the Message-IDs an email answers, newest first', () => {
    expect(referencedMessageIds('<c@x>', '<a@x> <b@x>\r\n <c@x>')).toEqual(['c@x', 'b@x', 'a@x']);
    expect(referencedMessageIds(null, 'not-an-id')).toEqual([]);
  });

  it('takes Re: and Fwd: off a subject', () => {
    expect(emailSubject('Re: Fwd: RE: Where is my order?')).toBe('Where is my order?');
    expect(emailSubject('   ')).toBeNull();
  });

  it("finds the link in Gmail's confirmation, and nothing else", () => {
    const text = 'please click the link below to confirm the request:\nhttps://mail.google.com/mail/vf-%5BANGjdJ-E5Eud%5D-DxcLpTRNq5i_9uh8\n\nIf you click';
    expect(gmailConfirmLink(text)).toBe('https://mail.google.com/mail/vf-%5BANGjdJ-E5Eud%5D-DxcLpTRNq5i_9uh8');
    expect(gmailConfirmLink('https://evil.example/mail/vf-abc')).toBeNull();
  });
});

describe('setting up', () => {
  it('gives an installation admin an address, and nobody else', async () => {
    expect((await call('GET', PATH, { token: admin })).status).toBe(404);
    expect((await call('PUT', PATH, { token: agent, body: {} })).status).toBe(404);
    const made = await setUp();
    expect(made.address).toMatch(/^inbox\+[a-z2-7]{32}@mail\.example\.com$/);
    expect(made).toMatchObject({ supportAddress: 'support@acme.example', enabled: true, lastReceivedAt: null, gmailConfirmation: null });
    const again = await setUp({ supportAddress: null });
    expect(again.address).toBe(made.address);
    expect(again.supportAddress).toBeNull();
    const audit = await env.DB.prepare(`SELECT action FROM audit_log ORDER BY created_at, id`).all<{ action: string }>();
    expect(audit.results.map((r) => r.action)).toEqual(['email_channel.created', 'email_channel.updated']);
  });

  it('says so on an installation that does not receive email', async () => {
    callEnv = { ...configured, INBOX_EMAIL_ADDRESS: undefined } as unknown as Env;
    const response = await call('PUT', PATH, { token: admin, body: {} });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe('email_channel_unavailable');
  });

  it('refuses email to an old address once a new one is made, and to a removed one', async () => {
    const old = await setUp();
    const fresh = (await (await call('POST', `${PATH}/new-address`, { token: admin })).json()) as Channel;
    expect(fresh.address).not.toBe(old.address);
    expect((await receive(old.address, mime({}))).rejected).toBe('Address not in use');
    expect((await receive(fresh.address, mime({}))).rejected).toBeNull();
    expect((await call('DELETE', PATH, { token: admin })).status).toBe(204);
    expect((await receive(fresh.address, mime({}))).rejected).toBe('Address not in use');
    expect(await conversations()).toHaveLength(1);
  });

  it('refuses email while turned off', async () => {
    const channel = await setUp();
    await setUp({ enabled: false });
    expect((await receive(channel.address, mime({}))).rejected).toBe('Address not in use');
  });
});

describe('an email to the address', () => {
  it('starts a conversation on the email channel, with its subject, from a contact of its own', async () => {
    const { address } = await setUp();
    // A widget visitor typed the same address: nothing proved it, so the email does not join their contact.
    await env.DB.prepare(`INSERT INTO contacts (id, workspace_id, email, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_typed', ?1, 'carla@customer.example', 1, 1, 1, 1)`).bind(W).run();
    const { rejected } = await receive(address, mime({ cc: 'Boss <boss@customer.example>' }));
    expect(rejected).toBeNull();
    const [conversation] = await conversations();
    expect(conversation).toMatchObject({ channel: 'web', kind: 'email', subject: 'My order has not arrived', status: 'open' });
    expect(conversation!.contactId).not.toBe('cont_typed');
    const contact = await env.DB.prepare(`SELECT name, email FROM contacts WHERE id = ?1`).bind(conversation!.contactId).first();
    expect(contact).toEqual({ name: 'Carla', email: 'carla@customer.example' });
    const [message] = await messagesOf(conversation!.id);
    // A first email keeps its quote: what it quotes was never in OpenChat.
    expect(message!.content).toBe('Hello, order 1234 has not arrived.\n\n> an old quote');
    expect(message!.senderType).toBe('visitor');
    expect(JSON.parse(message!.metadata)).toEqual({ email: { proven: true, cc: ['boss@customer.example'] } });
    expect(await env.ATTACHMENTS.list({ prefix: INBOUND_PREFIX }).then((l) => l.objects.length)).toBe(0);

    const api = (await (await call('GET', `/api/v1/workspaces/${W}/conversations/${conversation!.id}`, { token: admin })).json()) as { channel: string; subject: string };
    expect(api).toMatchObject({ channel: 'email', subject: 'My order has not arrived' });
    const listed = (await (await call('GET', `/api/v1/workspaces/${W}/conversations/${conversation!.id}/messages`, { token: admin })).json()) as { data: { sender: { displayName: string | null }; email?: unknown }[] };
    expect(listed.data[0]).toMatchObject({ sender: { displayName: 'Carla' }, email: { proven: true, cc: ['boss@customer.example'] } });
    const setting = (await (await call('GET', PATH, { token: admin })).json()) as Channel;
    expect(setting.lastReceivedAt).not.toBeNull();
  });

  it('marks an email whose sender nothing proved', async () => {
    const { address } = await setUp();
    await receive(address, mime({ auth: `${CF}; dmarc=none header.from=customer.example; spf=none` }));
    const [conversation] = await conversations();
    expect(JSON.parse((await messagesOf(conversation!.id))[0]!.metadata).email.proven).toBe(false);
  });

  it('joins the conversation whose email it answers, without the quote, and opens it again', async () => {
    const { address } = await setUp();
    await receive(address, mime({ messageId: '<first@customer.example>' }));
    const [conversation] = await conversations();
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved' WHERE id = ?1`).bind(conversation!.id).run();
    await receive(address, mime({ subject: 'Re: My order has not arrived', inReplyTo: '<first@customer.example>', references: '<first@customer.example>', text: 'Any news?\n\nOn Mon, Carla wrote:\n> Hello, order 1234\n' }));
    // A colleague answers too, from another address.
    await receive(address, mime({ from: 'dan@customer.example', name: 'Dan', references: '<first@customer.example>', text: 'Me too.' }));
    const all = await conversations();
    expect(all).toHaveLength(1);
    expect(all[0]!.status).toBe('open');
    const messages = await messagesOf(conversation!.id);
    expect(messages.map((m) => m.content)).toEqual(['Hello, order 1234 has not arrived.\n\n> an old quote', 'Any news?', 'Me too.']);
    expect(JSON.parse(messages[2]!.metadata).email.from).toBe('dan@customer.example');
    expect(new Set(messages.map((m) => m.senderId)).size).toBe(1);
  });

  it('starts another conversation for a new email from the same customer', async () => {
    const { address } = await setUp();
    await receive(address, mime({}));
    await receive(address, mime({ subject: 'Another question' }));
    const all = await conversations();
    expect(all.map((c) => c.subject)).toEqual(['My order has not arrived', 'Another question']);
    expect(all[0]!.contactId).toBe(all[1]!.contactId);
  });

  it('is written once, however often it arrives or its job runs', async () => {
    const { address } = await setUp();
    const raw = mime({ messageId: '<same@customer.example>' });
    await receive(address, raw, { run: false });
    const jobs = [...otherJobs];
    await runJobs();
    otherJobs = jobs;
    await receive(address, raw);
    await runJobs();
    const all = await conversations();
    expect(all).toHaveLength(1);
    expect(await messagesOf(all[0]!.id)).toHaveLength(1);
  });

  it('drops automatic email and OpenChat’s own, and refuses an unknown address', async () => {
    const { address } = await setUp();
    expect((await receive(address, mime({ headers: { 'Auto-Submitted': 'auto-replied' } }), { headers: { 'auto-submitted': 'auto-replied' } })).queued).toBe(0);
    expect((await receive(address, mime({ from: 'no-reply@mail.example.com' }))).queued).toBe(0);
    expect((await receive(address, mime({}), { envelopeFrom: 'MAILER-DAEMON@customer.example' })).queued).toBe(0);
    expect((await receive(`inbox+${'a'.repeat(32)}@mail.example.com`, mime({}))).rejected).toBe('Address not in use');
    expect(await conversations()).toHaveLength(0);
  });

  it("shows the link in Gmail's forwarding confirmation, and makes no conversation of it", async () => {
    const { address } = await setUp();
    const confirm = mime({
      from: 'forwarding-noreply@google.com',
      name: 'Gmail Team',
      subject: 'Gmail Forwarding Confirmation - Receive Mail from carla@customer.example',
      auth: `${CF}; dkim=pass header.d=google.com header.s=a; dmarc=pass header.from=google.com policy.dmarc=reject`,
      text: 'To allow it, click the link below:\nhttps://mail.google.com/mail/vf-%5BABC%5D-xyz\n',
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    await receive(address, confirm, { headers: { 'auto-submitted': 'auto-generated' } });
    expect(await conversations()).toHaveLength(0);
    const setting = (await (await call('GET', PATH, { token: admin })).json()) as Channel;
    expect(setting.gmailConfirmation?.url).toBe('https://mail.google.com/mail/vf-%5BABC%5D-xyz');
  });

  it("ignores a claimed Gmail confirmation that Cloudflare did not prove", async () => {
    const { address } = await setUp();
    await receive(address, mime({ from: 'forwarding-noreply@google.com', auth: `${CF}; dmarc=none header.from=google.com`, text: 'https://mail.google.com/mail/vf-evil' }));
    const setting = (await (await call('GET', PATH, { token: admin })).json()) as Channel;
    expect(setting.gmailConfirmation).toBeNull();
    expect(await conversations()).toHaveLength(0);
  });

  it('does not reach answers to reply emails, which keep their own address', async () => {
    await setUp();
    expect((await receive(`reply+${'a'.repeat(52)}@mail.example.com`, mime({}))).rejected).toBe('Address not in use');
  });
});
