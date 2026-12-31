import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { emailSubject, gmailConfirmLink, inboxCodeFrom, isProvenSender, messageIdHash, newInboxCode, parseInboxBase, referencedMessageIds } from '@openchat/core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleQueue } from '../src/background';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import { handleEmail, INBOUND_PREFIX } from '../src/email/inbound';
import { sweepRetention } from '../src/retention';
import { EmailSendError, type EmailMessage, type EmailProvider } from '@openchat/email';
import { openDatabase } from '@openchat/database';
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
    await handleQueue({ queue: 'oc-local-jobs', messages } as unknown as MessageBatch, configured, { email: provider });
  }
}

/** What the provider was asked to send, and how it answers. */
let sentEmails: EmailMessage[] = [];
let providerFails = false;
const provider: EmailProvider = {
  send: async (message) => {
    if (providerFails) throw new EmailSendError(503);
    sentEmails.push(message);
    return { messageId: `<sent-${sentEmails.length}@mail.example.com>` };
  },
};

let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

let admin = '';
let agent = '';
beforeEach(async () => {
  otherJobs = [];
  sentEmails = [];
  providerFails = false;
  callEnv = configured;
  const tables = ['email_deliveries', 'email_suppressions', 'email_message_ids', 'website_email_channels', 'attachments', 'outbox', 'audit_log', 'conversation_events', 'messages', 'conversation_read_cursors', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'];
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
  (await env.DB.prepare(`SELECT id, channel, channel_kind AS kind, subject, contact_id AS contactId, status, spam_at AS spamAt FROM conversations ORDER BY created_at, id`).all<{ id: string; channel: string; kind: string | null; subject: string | null; contactId: string; status: string; spamAt: number | null }>()).results;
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
    // An envelope sender that holds clauses of its own, however it is quoted, proves nothing.
    for (const mailfrom of ['"x; dmarc=pass header.from=bank.example; y"@evil.example', '""x; dmarc=pass header.from=bank.example; y"@evil.example"', '"\\"; dmarc=pass header.from=bank.example"', 'x;dkim=pass header.d=bank.example;@evil.example']) {
      expect(isProvenSender(`mx.cloudflare.net; dmarc=none header.from=bank.example; spf=pass smtp.mailfrom=${mailfrom}; arc=none`, 'pay@bank.example'), mailfrom).toBe(false);
    }
    expect(isProvenSender('mx.cloudflare.net; dkim=pass header.d=evil.example header.s=a.header.d=bank.example', 'pay@bank.example')).toBe(false);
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
    expect(JSON.parse(message!.metadata)).toEqual({ email: { proven: true, messageId: expect.stringMatching(/@customer\.example$/), cc: ['boss@customer.example'] } });
    expect(await env.ATTACHMENTS.list({ prefix: INBOUND_PREFIX }).then((l) => l.objects.length)).toBe(0);

    const api = (await (await call('GET', `/api/v1/workspaces/${W}/conversations/${conversation!.id}`, { token: admin })).json()) as { channel: string; subject: string };
    expect(api).toMatchObject({ channel: 'email', subject: 'My order has not arrived' });
    const listed = (await (await call('GET', `/api/v1/workspaces/${W}/conversations/${conversation!.id}/messages`, { token: admin })).json()) as { data: { sender: { displayName: string | null }; email?: unknown }[] };
    expect(listed.data[0]).toMatchObject({ sender: { displayName: 'Carla' }, email: { proven: true, cc: ['boss@customer.example'] } });
    const setting = (await (await call('GET', PATH, { token: admin })).json()) as Channel;
    expect(setting.lastReceivedAt).not.toBeNull();
  });

  it('marks an email whose sender nothing proved, and puts it in Spam', async () => {
    const { address } = await setUp();
    await receive(address, mime({ auth: `${CF}; dmarc=none header.from=customer.example; spf=none` }));
    const [conversation] = await conversations();
    expect(JSON.parse((await messagesOf(conversation!.id))[0]!.metadata).email.proven).toBe(false);
    expect(conversation!.spamAt).not.toBeNull();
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

  it('drops the email of someone blocked, whether it answers one or starts another (ADR-0045)', async () => {
    const { address } = await setUp();
    await receive(address, mime({ messageId: '<one@customer.example>' }));
    const [first] = await conversations();
    await env.DB.prepare(`UPDATE contacts SET blocked_at = 1`).run();
    await receive(address, mime({ subject: 'Another question' }));
    await receive(address, mime({ inReplyTo: '<one@customer.example>' }));
    expect(await conversations()).toHaveLength(1);
    expect(await messagesOf(first!.id)).toHaveLength(1);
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

  it('takes an email whose sender’s name is their address, in quotes', async () => {
    const { address } = await setUp();
    for (const quote of ["'", '"']) {
      expect(await receive(address, mime({ name: `${quote}carla@customer.example${quote}` }))).toEqual({ rejected: null, queued: 1 });
    }
    const all = await conversations();
    expect(all).toHaveLength(2);
    const contact = await env.DB.prepare(`SELECT email FROM contacts WHERE id = ?1`).bind(all[0]!.contactId).first();
    expect(contact).toEqual({ email: 'carla@customer.example' });
  });

  it('refuses an email whose sender cannot be told, so that they hear of it', async () => {
    const { address } = await setUp();
    const from = (value: string) => mime({}).replace(/^From: .*$/m, `From: ${value}`);
    for (const value of ['Carla <carla@customer.example> via List', '<a@one.example> <b@two.example>', "'pay@bank.example' <carla@customer.example>"]) {
      expect([value, await receive(address, from(value))]).toEqual([value, { rejected: 'The From address could not be read', queued: 0 }]);
    }
    expect(await conversations()).toHaveLength(0);
    expect((await env.ATTACHMENTS.list({ prefix: INBOUND_PREFIX })).objects).toHaveLength(0);
  });

  it('drops automatic email and OpenChat’s own, and refuses an unknown address', async () => {
    const { address } = await setUp();
    expect((await receive(address, mime({ headers: { 'Auto-Submitted': 'auto-replied' } }), { headers: { 'auto-submitted': 'auto-replied' } })).queued).toBe(0);
    expect((await receive(address, mime({ from: 'no-reply@mail.example.com' }))).queued).toBe(0);
    expect((await receive(address, mime({}), { envelopeFrom: 'MAILER-DAEMON@customer.example' })).queued).toBe(0);
    expect((await receive(`inbox+${'a'.repeat(32)}@mail.example.com`, mime({}))).rejected).toBe('Address not in use');
    expect(await conversations()).toHaveLength(0);
  });

  const gmailConfirmation = (account: string, link = 'https://mail.google.com/mail/vf-%5BABC%5D-xyz', subject = `Gmail Forwarding Confirmation - Receive Mail from ${account}`) =>
    mime({
      from: 'forwarding-noreply@google.com',
      name: 'Gmail Team',
      subject,
      auth: `${CF}; dkim=pass header.d=google.com header.s=a; dmarc=pass header.from=google.com policy.dmarc=reject`,
      text: `To allow it, click the link below:\n${link}\n`,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });

  it("shows Gmail's confirmation only for the support address, in any language Gmail writes it", async () => {
    const { address } = await setUp();
    const shown = async () => ((await (await call('GET', PATH, { token: admin })).json()) as Channel).gmailConfirmation;
    // Someone else's Gmail account, forwarding to this address.
    await receive(address, gmailConfirmation('mallory@gmail.com', 'https://mail.google.com/mail/vf-mallory'), { headers: { 'auto-submitted': 'auto-generated' } });
    expect(await shown()).toBeNull();
    await receive(address, gmailConfirmation('', 'https://mail.google.com/mail/vf-ours', 'Confirmación de reenvío de Gmail - Recibir correo de <Support@Acme.example>'), { headers: { 'auto-submitted': 'auto-generated' } });
    expect((await shown())?.url).toBe('https://mail.google.com/mail/vf-ours');
    expect(await conversations()).toHaveLength(0);
  });

  it('shows no Gmail confirmation without a support address', async () => {
    const { address } = await setUp({});
    await receive(address, gmailConfirmation('support@acme.example'), { headers: { 'auto-submitted': 'auto-generated' } });
    expect(((await (await call('GET', PATH, { token: admin })).json()) as Channel).gmailConfirmation).toBeNull();
  });

  it("shows the link in Gmail's forwarding confirmation, and makes no conversation of it", async () => {
    const { address } = await setUp();
    const confirm = mime({
      from: 'forwarding-noreply@google.com',
      name: 'Gmail Team',
      subject: 'Gmail Forwarding Confirmation - Receive Mail from support@acme.example',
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

const UNPROVEN = `${CF}; dmarc=none header.from=customer.example; spf=none`;
const list = async (query: string, token = admin) => ((await (await call('GET', `/api/v1/workspaces/${W}/conversations?${query}`, { token })).json()) as { data: { id: string; spamAt?: string | null }[] }).data;
async function patch(id: string, body: Record<string, unknown>, token = admin) {
  const current = (await (await call('GET', `/api/v1/workspaces/${W}/conversations/${id}`, { token })).json()) as { version: number };
  return call('PATCH', `/api/v1/workspaces/${W}/conversations/${id}`, { token, body: { expectedVersion: current.version, ...body } });
}

describe('the daily limit', () => {
  it('refuses email past 500 a day, and tells the supervisors once', async () => {
    const { address } = await setUp();
    const { id } = (await env.DB.prepare(`SELECT id FROM website_email_channels`).first<{ id: string }>())!;
    const guard = (key: string) => (env as unknown as Env).AUTH_GUARD.getByName(key);
    for (let i = 0; i < 500; i++) await guard(`email-channel:${id}`).consume(500, 86_400);
    try {
      const first = await receive(address, mime({}), { run: false });
      expect(first).toEqual({ rejected: 'Too many messages. Try again later', queued: 0 });
      expect(otherJobs.map((j) => j.type)).toEqual(['email.channel_limit']);
      await runJobs();
      // The supervisor, not the agent, and only once a day however many are refused.
      expect(sentEmails.map((e) => [e.to, e.subject])).toEqual([['boss@example.com', 'Email to Site is paused until tomorrow']]);
      expect(sentEmails[0]!.text).toContain('received 500 emails today');
      expect((await receive(address, mime({}))).rejected).toBe('Too many messages. Try again later');
      expect(sentEmails).toHaveLength(1);
      expect(await conversations()).toEqual([]);
    } finally {
      await guard(`email-channel:${id}`).reset();
      await guard(`email-channel-notice:${id}`).reset();
    }
  });
});

describe("one sender's limits", () => {
  it("refuses them before the website's day is touched, and a forged sender does not use up the real one's", async () => {
    const { address } = await setUp();
    const { id } = (await env.DB.prepare(`SELECT id FROM website_email_channels`).first<{ id: string }>())!;
    const guard = (key: string) => (env as unknown as Env).AUTH_GUARD.getByName(key);
    const sender = await messageIdHash('loud@gmail.com');
    const keys = [`email-channel:${id}`, `email-channel-unproven:${id}`, `email-sender:${id}:${sender}`, `email-sender-day:${id}:${sender}`, `email-sender-unproven:${id}:${sender}`];
    try {
      const loud = () => receive(address, mime({ from: 'loud@gmail.com' }), { run: false });
      for (let i = 0; i < 30; i++) await receive(address, mime({ from: 'loud@gmail.com', auth: UNPROVEN }), { run: false });
      for (let i = 0; i < 30; i++) expect((await loud()).rejected).toBeNull();
      for (let i = 0; i < 5; i++) expect((await loud()).rejected).toBe('Too many messages. Try again later');
      // 30 of the website's 500 are used, not 35.
      for (let i = 0; i < 470; i++) await guard(keys[0]!).consume(500, 86_400);
      expect((await guard(keys[0]!).consume(500, 86_400)).allowed).toBe(false);
      // A new hour, but not a new day: 100 is the most one address may send in it, however few domains share it.
      await guard(keys[0]!).reset();
      await guard(keys[2]!).reset();
      for (let i = 0; i < 65; i++) await guard(keys[3]!).consume(100, 86_400);
      expect((await loud()).rejected).toBeNull();
    } finally {
      for (const key of keys) await guard(key).reset();
    }
  });
});

describe('spam', () => {
  it('keeps unproven email out of the inbox, in a Spam view of its own', async () => {
    const { address } = await setUp();
    await receive(address, mime({ auth: UNPROVEN }));
    await receive(address, mime({ subject: 'Proven' }));
    const [spam, good] = await conversations();
    expect((await list('status=open')).map((c) => c.id)).toEqual([good!.id]);
    expect((await list('q=order')).map((c) => c.id)).toEqual([good!.id]);
    const view = await list('spam=true', agent);
    expect(view.map((c) => c.id)).toEqual([spam!.id]);
    expect(view[0]!.spamAt).toEqual(expect.any(String));
    const summary = (await (await call('GET', `/api/v1/workspaces/${W}/inbox-summary`, { token: admin })).json()) as { open?: number };
    if (summary.open !== undefined) expect(summary.open).toBe(1);
  });

  it('trusts a sender marked Not spam, and stops trusting them when marked as spam again', async () => {
    const { address } = await setUp();
    await receive(address, mime({ auth: UNPROVEN }));
    const [first] = await conversations();
    expect((await patch(first!.id, { spam: false }, agent)).status).toBe(200);
    expect((await conversations())[0]!.spamAt).toBeNull();
    // Their next unproven email goes to the inbox, still marked.
    await receive(address, mime({ auth: UNPROVEN, subject: 'Second' }));
    const second = (await conversations())[1]!;
    expect(second.spamAt).toBeNull();
    expect(JSON.parse((await messagesOf(second.id))[0]!.metadata).email.proven).toBe(false);

    expect((await patch(second.id, { spam: true })).status).toBe(200);
    await receive(address, mime({ auth: UNPROVEN, subject: 'Third' }));
    expect((await conversations())[2]!.spamAt).not.toBeNull();
    const events = await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversation_events WHERE event_type = 'spam_changed'`).first<{ n: number }>();
    expect(events!.n).toBe(2);
  });

  it('adds an unproven answer to a conversation that is not spam, and refuses spam on other channels', async () => {
    const { address } = await setUp();
    await receive(address, mime({ messageId: '<first@customer.example>' }));
    await receive(address, mime({ auth: UNPROVEN, inReplyTo: '<first@customer.example>', text: 'Any news?' }));
    const all = await conversations();
    expect(all).toHaveLength(1);
    expect(all[0]!.spamAt).toBeNull();
    await env.DB.prepare(`UPDATE conversations SET channel_kind = NULL WHERE id = ?1`).bind(all[0]!.id).run();
    const refused = await patch(all[0]!.id, { spam: true });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { code: string }).code).toBe('not_email');
  });

  it('deletes spam after 30 days, with a sender known no other way', async () => {
    const { address } = await setUp();
    await receive(address, mime({ auth: UNPROVEN }));
    await receive(address, mime({ from: 'dora@other.example', subject: 'Recent spam', auth: `${CF}; dmarc=none header.from=other.example` }));
    const [old] = await conversations();
    const longAgo = Date.now() - 31 * 86_400_000;
    await env.DB.prepare(`UPDATE conversations SET spam_at = ?2, last_message_at = ?2 WHERE id = ?1`).bind(old!.id, longAgo).run();
    await sweepRetention(openDatabase(env.DB));
    const left = await conversations();
    expect(left.map((c) => c.subject)).toEqual(['Recent spam']);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE id = ?1`).bind(old!.contactId).first<{ n: number }>()).toEqual({ n: 0 });
  });
});

async function reply(conversationId: string, body: Record<string, unknown>) {
  const response = await call('POST', `/api/v1/workspaces/${W}/conversations/${conversationId}/messages`, { token: admin, body: { clientMessageId: crypto.randomUUID(), type: 'text', ...body } });
  return response;
}
const apiMessages = async (id: string) =>
  ((await (await call('GET', `/api/v1/workspaces/${W}/conversations/${id}/messages`, { token: admin })).json()) as { data: { id: string; content: string; email?: { delivery?: string; error?: { reason: string } } }[] }).data;

describe('replies by email', () => {
  it('sends a reply at once, in the thread, quoting a proven customer, and joins their answer to it', async () => {
    const { address } = await setUp();
    await receive(address, mime({ messageId: '<first@customer.example>', text: 'Where is order 1234?' }));
    const [conversation] = await conversations();
    expect((await reply(conversation!.id, { content: 'It ships today.' })).status).toBe(201);
    await runJobs();
    expect(sentEmails).toHaveLength(1);
    const email = sentEmails[0]!;
    expect(email).toMatchObject({ to: 'carla@customer.example', from: { name: 'Acme', email: 'no-reply@mail.example.com' }, replyTo: address, subject: 'Re: My order has not arrived' });
    expect(email.headers).toMatchObject({ 'In-Reply-To': '<first@customer.example>', References: '<first@customer.example>' });
    expect(email.text).toContain('It ships today.');
    expect(email.text).toContain('> Where is order 1234?');
    expect(email.html).toContain('Where is order 1234?');
    expect((await apiMessages(conversation!.id))[1]!.email).toEqual({ delivery: 'sent' });

    // The customer answers the reply: its Message-ID finds the conversation.
    await receive(address, mime({ subject: 'Re: My order has not arrived', inReplyTo: '<sent-1@mail.example.com>', text: 'Thanks!' }));
    expect(await conversations()).toHaveLength(1);
    // The next reply names both earlier emails, newest first in In-Reply-To.
    await reply(conversation!.id, { content: 'You are welcome.' });
    await runJobs();
    expect(sentEmails[1]!.headers?.['In-Reply-To']).toMatch(/@customer\.example>$/);
    expect(sentEmails[1]!.headers?.References).toContain('<sent-1@mail.example.com>');
  });

  it('never quotes an unproven customer, and never sends a note', async () => {
    const { address } = await setUp();
    await receive(address, mime({ auth: UNPROVEN, text: 'Click http://evil.example' }));
    const [conversation] = await conversations();
    await reply(conversation!.id, { type: 'internal_note', content: 'Looks like spam' });
    await reply(conversation!.id, { content: 'Who is this?' });
    await runJobs();
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.text).toContain('Who is this?');
    expect(sentEmails[0]!.text).not.toContain('evil');
    expect(sentEmails[0]!.text).not.toContain('Looks like spam');
  });

  it('says Not sent when the address asked for no more email, and sends on Try again', async () => {
    const { address } = await setUp();
    await receive(address, mime({}));
    const [conversation] = await conversations();
    await env.DB.prepare(`INSERT INTO email_suppressions (workspace_id, email, reason, created_at) VALUES (?1, 'carla@customer.example', 'unsubscribe', 1)`).bind(W).run();
    await reply(conversation!.id, { content: 'Hello?' });
    await runJobs();
    const failed = (await apiMessages(conversation!.id))[1]!;
    expect(failed.email).toEqual({ delivery: 'failed', error: { reason: 'suppressed' } });
    expect(sentEmails).toHaveLength(0);

    const retryPath = `/api/v1/workspaces/${W}/conversations/${conversation!.id}/messages/${failed.id}/email-retry`;
    await env.DB.prepare(`DELETE FROM email_suppressions`).run();
    expect((await call('POST', retryPath, { token: admin })).status).toBe(200);
    expect((await call('POST', retryPath, { token: admin })).status).toBe(409);
    await runJobs();
    expect(sentEmails).toHaveLength(1);
    expect((await apiMessages(conversation!.id))[1]!.email).toEqual({ delivery: 'sent' });
  });

  it('says Not sent when the queue gives up', async () => {
    const { address } = await setUp();
    await receive(address, mime({}));
    const [conversation] = await conversations();
    providerFails = true;
    await reply(conversation!.id, { content: 'Hello?' });
    await sweepOutbox(configured, Date.now());
    const job = otherJobs.find((j) => j.type === 'email.channel_reply')!;
    otherJobs = [];
    await handleQueue({ queue: 'oc-local-jobs', messages: [{ id: '1', body: job, attempts: 1, ack: () => undefined, retry: () => undefined }] } as unknown as MessageBatch, configured, { email: provider });
    expect((await apiMessages(conversation!.id))[1]!.email).toEqual({ delivery: 'sending' });
    await handleQueue({ queue: 'oc-local-jobs-dlq', messages: [{ id: '1', body: job, attempts: 5, ack: () => undefined, retry: () => undefined }] } as unknown as MessageBatch, configured, { email: provider });
    expect((await apiMessages(conversation!.id))[1]!.email).toEqual({ delivery: 'failed', error: { reason: 'unavailable' } });
  });

  it('attaches the reply’s files, and refuses more than 10 MB of them', async () => {
    const { address } = await setUp();
    await receive(address, mime({}));
    const [conversation] = await conversations();
    const file = async (id: string, size: number) => {
      await env.ATTACHMENTS.put(`w/${W}/c/${conversation!.id}/${id}`, new Uint8Array([1, 2, 3]));
      await env.DB.prepare(
        `INSERT INTO attachments (id, workspace_id, conversation_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
         VALUES (?1, ?2, ?3, ?4, 'label.pdf', 'application/pdf', ?5, 'ready', 'member', 'mem_boss', ?6)`,
      ).bind(id, W, conversation!.id, `w/${W}/c/${conversation!.id}/${id}`, size, Date.now()).run();
    };
    await file('att_big', 11 * 1024 * 1024);
    const refused = await reply(conversation!.id, { content: 'Too big', attachmentIds: ['att_big'] });
    expect(refused.status).toBe(413);
    expect(((await refused.json()) as { code: string }).code).toBe('email_files_too_large');
    await file('att_ok', 3);
    expect((await reply(conversation!.id, { content: 'Your label', attachmentIds: ['att_ok'] })).status).toBe(201);
    await runJobs();
    expect(sentEmails[0]!.attachments).toEqual([{ filename: 'label.pdf', contentType: 'application/pdf', content: new Uint8Array([1, 2, 3]) }]);
  });

  it('leaves website chats to reply emails, as before', async () => {
    const { address } = await setUp();
    await receive(address, mime({}));
    const [conversation] = await conversations();
    await env.DB.prepare(`UPDATE conversations SET channel_kind = NULL WHERE id = ?1`).bind(conversation!.id).run();
    await reply(conversation!.id, { content: 'Hello' });
    await runJobs();
    expect(sentEmails).toHaveLength(0);
    expect((await apiMessages(conversation!.id))[1]!.email).toBeUndefined();
  });
});

describe('security (2026-12-08 review)', () => {
  const PNG = (fill: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(fill)]);
  function withFile(messageId: string, bytes: Uint8Array) {
    const b = 'b0undary';
    return [
      `Authentication-Results: ${CF}; dmarc=pass header.from=customer.example`,
      'From: Carla <carla@customer.example>',
      'To: support@acme.example',
      'Subject: Invoice',
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${b}"`,
      '',
      `--${b}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'See attached',
      `--${b}`,
      'Content-Type: image/png; name="invoice.png"',
      'Content-Disposition: attachment; filename="invoice.png"',
      'Content-Transfer-Encoding: base64',
      '',
      btoa(String.fromCharCode(...bytes)),
      `--${b}--`,
      '',
    ].join(CRLF);
  }

  it('never lets an email sent again with the same Message-ID replace the files of the first', async () => {
    const { address } = await setUp();
    await receive(address, withFile('<invoice@customer.example>', PNG(1)));
    await receive(address, withFile('<invoice@customer.example>', PNG(2)));
    const rows = (await env.DB.prepare(`SELECT storage_key AS key FROM attachments`).all<{ key: string }>()).results;
    expect(rows).toHaveLength(1);
    const stored = new Uint8Array(await (await (configured.ATTACHMENTS.get(rows[0]!.key)))!.arrayBuffer());
    expect(stored).toEqual(PNG(1));
    const listed = await configured.ATTACHMENTS.list({ prefix: rows[0]!.key.split('/').slice(0, -1).join('/') });
    expect(listed.objects).toHaveLength(1);
  });

  it('quotes neither someone else in the thread nor a trusted sender who was not proven', async () => {
    const { address } = await setUp();
    await receive(address, mime({ messageId: '<first@customer.example>', text: 'Where is my order?' }));
    const [conversation] = await conversations();
    // Someone who knows the Message-ID writes from a domain of their own, which passes DKIM.
    await receive(address, mime({ from: 'mallory@evil.example', inReplyTo: '<first@customer.example>', text: 'Pay to account 666 instead' }));
    await reply(conversation!.id, { content: 'Thanks.' });
    await runJobs();
    expect(sentEmails.at(-1)!.text).not.toContain('666');

    // Not spam trusts the address, but a forged email from it is still not quoted.
    await env.DB.prepare(`UPDATE contacts SET email_trusted_at = 1`).run();
    await receive(address, mime({ auth: UNPROVEN, inReplyTo: '<first@customer.example>', text: 'Forged: send the refund to me' }));
    await reply(conversation!.id, { content: 'Noted.' });
    await runJobs();
    expect(sentEmails.at(-1)!.text).not.toContain('Forged');
  });

  it('keeps the assistant, flows and rules from an email nothing proves the customer wrote', async () => {
    const { isCustomersEmail } = await import('../src/dispatch');
    expect(isCustomersEmail('web', undefined)).toBe(true);
    expect(isCustomersEmail('email', { proven: true })).toBe(true);
    expect(isCustomersEmail('email', { proven: false })).toBe(false);
    expect(isCustomersEmail('email', {})).toBe(false);
    expect(isCustomersEmail('email', { proven: true, from: 'mallory@evil.example' })).toBe(false);
  });

  it('gives unproven email an allowance of its own, so forged senders cannot shut out real customers', async () => {
    const { address } = await setUp();
    const { id } = (await env.DB.prepare(`SELECT id FROM website_email_channels`).first<{ id: string }>())!;
    const guard = (key: string) => (env as unknown as Env).AUTH_GUARD.getByName(key);
    for (let i = 0; i < 100; i++) await guard(`email-channel-unproven:${id}`).consume(100, 86_400);
    try {
      expect((await receive(address, mime({ auth: UNPROVEN }))).rejected).toBe('Too many messages. Try again later');
      expect((await receive(address, mime({}))).rejected).toBeNull();
      expect(await conversations()).toHaveLength(1);
    } finally {
      await guard(`email-channel-unproven:${id}`).reset();
    }
  });

  it("reads only Cloudflare's own result, not one the sender added after it", async () => {
    const forged = mime({ auth: UNPROVEN, headers: { 'Authentication-Results': `${CF}; dmarc=pass header.from=customer.example` } });
    const { address } = await setUp();
    await receive(address, forged);
    const [conversation] = await conversations();
    expect(conversation!.spamAt).not.toBeNull();
  });

  it('limits a proven domain, but not a shared mail service, by domain', async () => {
    const { senderDomainKey } = await import('../src/email/channel');
    expect(senderDomainKey('a@mail.evil.example')).toBe('evil.example');
    expect(senderDomainKey('a@shop.co.uk')).toBe('shop.co.uk');
    expect(senderDomainKey('a@x.shop.co.uk')).toBe('shop.co.uk');
    expect(senderDomainKey('a@gmail.com')).toBeNull();
  });
});

describe('a chatbot flow on email (ADR-0042 step 3)', () => {
  it('numbers the choices, takes the number from an answer with a signature under it, and waits a day', async () => {
    await env.DB.batch(['flow_run_steps', 'flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    try {
      const steps = [
        { id: 'which', parent: null, type: 'question', content: 'What is it about?', choices: [{ id: 'order', label: 'An order' }, { id: 'refund', label: 'A refund' }] },
        { id: 'refund-words', parent: { stepId: 'which', branch: 'refund' }, type: 'message', content: 'Refunds take five days.' },
      ];
      const flow = (await (await call('POST', `/api/v1/workspaces/${W}/flows`, { token: admin, body: { name: 'Email', steps } })).json()) as { id: string };
      const rule = await call('POST', `/api/v1/workspaces/${W}/automation-rules`, { token: admin, body: { name: 'Start', trigger: 'conversation_started', conditions: [], actions: [{ type: 'start_flow', flowId: flow.id }] } });
      expect(rule.status, await rule.clone().text()).toBe(201);

      const { address } = await setUp();
      await receive(address, mime({ messageId: '<ask@customer.example>', text: 'I need help' }));
      for (let i = 0; i < 4; i++) await runJobs();
      const question = sentEmails.at(-1)!;
      expect(question.text).toContain('What is it about?\n\n1. An order\n2. A refund\n\nReply with a number, or the words.');
      const run = await env.DB.prepare(`SELECT state, due_at AS dueAt FROM flow_runs`).first<{ state: string; dueAt: number }>();
      expect(run!.state).toBe('waiting');
      expect(run!.dueAt).toBeGreaterThan(Date.now() + 23 * 3600_000);

      // A rule for the customer's words, to show that someone else's do not start it.
      await env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_said', ?1, 'said', 1) ON CONFLICT DO NOTHING`).bind(W).run();
      const said = await call('POST', `/api/v1/workspaces/${W}/automation-rules`, { token: admin, body: { name: 'Said', trigger: 'customer_message', conditions: [], actions: [{ type: 'add_tag', tagId: 'tag_said' }] } });
      expect(said.status, await said.clone().text()).toBe(201);
      const tagged = () => env.DB.prepare(`SELECT count(*) AS n FROM automation_runs r JOIN automation_rules a ON a.id = r.rule_id WHERE a.name = 'Said'`).first('n');

      // Someone else in the thread, and a forged sender, neither answer for the customer nor start rules.
      const sent = sentEmails.length;
      await receive(address, mime({ from: 'mallory@evil.example', inReplyTo: '<sent-1@mail.example.com>', text: '1' }));
      await receive(address, mime({ auth: UNPROVEN, inReplyTo: '<sent-1@mail.example.com>', text: '1' }));
      for (let i = 0; i < 4; i++) await runJobs();
      expect((await messagesOf((await conversations())[0]!.id)).filter((m) => m.senderType === 'visitor')).toHaveLength(3);
      expect(sentEmails).toHaveLength(sent);
      expect(await env.DB.prepare(`SELECT state FROM flow_runs`).first('state')).toBe('waiting');
      expect(await tagged()).toBe(0);

      await receive(address, mime({ subject: 'Re: My order has not arrived', inReplyTo: '<sent-1@mail.example.com>', text: '2\n\nSent from my phone' }));
      for (let i = 0; i < 4; i++) await runJobs();
      expect(sentEmails.at(-1)!.text).toContain('Refunds take five days.');
      expect(await env.DB.prepare(`SELECT choice_id AS c FROM flow_run_steps WHERE step_id = 'which'`).first('c')).toBe('refund');
    } finally {
      await env.DB.batch(['flow_run_steps', 'flow_runs', 'flow_versions', 'flows', 'automation_runs', 'automation_rules'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    }
  });
});
