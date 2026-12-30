// ADR-0049: old conversations' messages move to file storage, and the conversation reads as before.
import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { commitStored, openDatabase, readForStorage, storageCandidates, storedPartKey } from '@openchat/database';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepOutbox } from '../src/dispatch';
import type { Env } from '../src/env';
import worker from '../src/index';
import { sweepRetention } from '../src/retention';
import { runStorageSweepJob, storageSweepJob, storeConversation } from '../src/storage';

const ORIGIN = 'https://chat.example.com';
const PASSWORD = 'correct horse battery';
const testEnv = env as unknown as Env;
const db = openDatabase(env.DB);
const DAY = 86_400_000;
const WORK = '/api/v1/workspaces/work_1';
const RETENTION = '/api/v1/admin/workspaces/work_1/retention';
const ONE = { id: 'work_1', storageDays: 90 };

let counter = 0;
const call = (method: string, path: string, token: string, body?: unknown) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { 'cf-connecting-ip': `203.0.113.${++counter % 250}`, authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    testEnv,
    createExecutionContext(),
  );
const read = async <T = unknown>(path: string, token: string) => {
  const response = await call('GET', path, token);
  expect([path, response.status]).toEqual([path, 200]);
  return (await response.json()) as T;
};

async function signIn(email: string): Promise<string> {
  const response = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `203.0.113.${++counter % 250}` }, body: JSON.stringify({ email, password: PASSWORD, clientType: 'mobile' }) }),
    testEnv,
    createExecutionContext(),
  );
  return ((await response.json()) as { accessToken: string }).accessToken;
}

const TABLES = ['failed_jobs', 'job_receipts', 'audit_log', 'outbox', 'attachments', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'users', 'workspaces', 'installation'];
const count = async (sql: string) => (await env.DB.prepare(`SELECT count(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;
const run = (workspaceId = 'work_1') => runStorageSweepJob(storageSweepJob(workspaceId, 1, 0), testEnv);

let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

interface Line {
  from: 'visitor' | 'member' | 'assistant' | 'greeting' | 'note';
  content: string;
  file?: boolean;
  template?: boolean;
}

/** A conversation with these messages, its last one `daysAgo` days old. */
function conversation(id: string, workspace: string, contact: string, status: string, daysAgo: number, lines: Line[]) {
  const at = Date.now() - daysAgo * DAY;
  let publicSeq = 0;
  const statements = [
    env.DB.prepare(
      `INSERT INTO conversations (id, workspace_id, website_id, contact_id, status, last_message_seq, last_public_seq, last_message_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?8)`,
    ).bind(id, workspace, workspace === 'work_1' ? 'site_1' : 'site_2', contact, status, lines.length, lines.filter((l) => l.from !== 'note').length, at, at - 3_600_000),
  ];
  lines.forEach((line, index) => {
    const seq = index + 1;
    const note = line.from === 'note';
    if (!note) publicSeq += 1;
    const system = line.from === 'assistant' || line.from === 'greeting';
    const metadata = line.from === 'greeting' ? { greeting: { id: 'greet_1' } } : line.template ? { whatsapp: { template: { name: 'hello', category: 'utility' }, delivery: 'sent' } } : {};
    statements.push(
      env.DB.prepare(
        `INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, client_message_id, sender_type, sender_id, message_type, visibility, content, metadata_json, created_at, assistant_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      ).bind(
        `msg_${id}_${seq}`,
        workspace,
        id,
        seq,
        note ? null : publicSeq,
        `client_${seq}`,
        system ? 'system' : note ? 'member' : line.from,
        system ? null : line.from === 'visitor' ? 'vis_1' : 'mem_owner',
        note ? 'internal_note' : line.from === 'greeting' ? 'system' : 'text',
        note ? 'internal' : 'public',
        line.content,
        JSON.stringify(metadata),
        at - (lines.length - seq) * 60_000,
        line.from === 'assistant' ? 'asst_1' : null,
      ),
    );
    if (line.file) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO attachments (id, workspace_id, conversation_id, message_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'a.png', 'image/png', 11, 'ready', 'visitor', 'vis_1', ?6)`,
        ).bind(`att_${id}_${seq}`, workspace, id, `msg_${id}_${seq}`, `w/${workspace}/c/${id}/att_${id}_${seq}`, at),
      );
    }
  });
  return statements;
}

const CHAT: Line[] = [
  { from: 'greeting', content: 'Hello! How can we help?' },
  { from: 'visitor', content: 'Where is my order?' },
  { from: 'assistant', content: 'Let me find a colleague.' },
  { from: 'note', content: 'Checked: it left on Monday.' },
  { from: 'member', content: 'It left on Monday.' },
  { from: 'visitor', content: 'Here is the label', file: true },
  { from: 'member', content: 'Thanks, all good.' },
];

/** work_1 moves messages after 90 days. work_2 has the setting off. */
async function seed() {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  const listed = await testEnv.ATTACHMENTS.list();
  if (listed.objects.length > 0) await testEnv.ATTACHMENTS.delete(listed.objects.map((o) => o.key));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, storage_days, created_at, updated_at) VALUES ('work_1', 'One', 'one', 90, 1, 1), ('work_2', 'Two', 'two', NULL, 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES ('user_admin', 'admin@example.com', 'Admin', ?1, 1, 1, 1), ('user_owner', 'owner@example.com', 'Owner', ?1, 0, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_owner', 'work_1', 'user_owner', 'supervisor', 'active', 1, 1), ('mem_admin', 'work_1', 'user_admin', 'supervisor', 'active', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_1', 'work_1', 'Shop', 'key_1', 1, 1), ('site_2', 'work_2', 'Shop', 'key_2', 1, 1)`),
    env.DB.prepare(`INSERT INTO assistant_settings (id, workspace_id, website_id, name, created_at, updated_at) VALUES ('asst_1', 'work_1', 'site_1', 'Robo', 1, 1)`),
    env.DB.prepare(`INSERT INTO contacts (id, workspace_id, name, email, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_1', 'work_1', 'Pat', 'pat@example.com', 1, 1, 1, 1), ('cont_2', 'work_2', 'Sam', 'sam@example.com', 1, 1, 1, 1)`),
    env.DB.prepare(`INSERT INTO visitors (id, workspace_id, website_id, contact_id, refresh_token_hash, created_at, last_seen_at) VALUES ('vis_1', 'work_1', 'site_1', 'cont_1', 'h1', 1, 1)`),
    ...conversation('conv_old', 'work_1', 'cont_1', 'resolved', 120, CHAT),
    ...conversation('conv_archived', 'work_1', 'cont_1', 'archived', 91, [{ from: 'visitor', content: 'Hi' }, { from: 'member', content: 'Hello' }]),
    ...conversation('conv_open', 'work_1', 'cont_1', 'open', 400, [{ from: 'visitor', content: 'Still waiting' }]),
    ...conversation('conv_recent', 'work_1', 'cont_1', 'resolved', 60, [{ from: 'visitor', content: 'Recent' }]),
    ...conversation('conv_spam', 'work_1', 'cont_1', 'resolved', 200, [{ from: 'visitor', content: 'Buy now' }]),
    ...conversation('conv_template', 'work_1', 'cont_1', 'resolved', 100, [{ from: 'member', content: 'Your parcel', template: true }, { from: 'visitor', content: 'Thanks' }]),
    ...conversation('conv_other', 'work_2', 'cont_2', 'resolved', 400, [{ from: 'visitor', content: 'Other workspace' }]),
    env.DB.prepare(`UPDATE conversations SET spam_at = 5 WHERE id = 'conv_spam'`),
  ]);
}

beforeEach(seed);

describe('the storage setting', () => {
  it('is read and changed by an installation admin, beside retention, and audited', async () => {
    const admin = await signIn('admin@example.com');
    expect(await read(RETENTION, admin)).toEqual({ retentionDays: null, storageDays: 90 });
    const set = await call('PUT', RETENTION, admin, { retentionDays: 365, storageDays: 180 });
    expect([set.status, await set.json()]).toEqual([200, { retentionDays: 365, storageDays: 180 }]);
    // Left out, as a dashboard from before this setting does: it stays.
    expect(await (await call('PUT', RETENTION, admin, { retentionDays: null })).json()).toEqual({ retentionDays: null, storageDays: 180 });
    // Saved unchanged: no audit row.
    await call('PUT', RETENTION, admin, { retentionDays: null, storageDays: 180 });
    expect(await (await call('PUT', RETENTION, admin, { retentionDays: null, storageDays: null })).json()).toEqual({ retentionDays: null, storageDays: null });
    const audit = await env.DB.prepare(`SELECT actor_id AS actor, metadata_json AS metadata FROM audit_log WHERE action = 'workspace.storage_changed' ORDER BY created_at, id`).all();
    expect(audit.results).toEqual([
      { actor: 'user_admin', metadata: '{"from":90,"to":180}' },
      { actor: 'user_admin', metadata: '{"from":180,"to":null}' },
    ]);
  });

  it('refuses less than 30 days and more than ten years, and is not there for a supervisor', async () => {
    const admin = await signIn('admin@example.com');
    for (const storageDays of [7, 29, 3651, 30.5]) expect([storageDays, (await call('PUT', RETENTION, admin, { retentionDays: null, storageDays })).status]).toEqual([storageDays, 400]);
    const owner = await signIn('owner@example.com');
    expect((await call('PUT', RETENTION, owner, { retentionDays: null, storageDays: 30 })).status).toBe(404);
    expect(await env.DB.prepare(`SELECT storage_days AS d FROM workspaces WHERE id = 'work_1'`).first('d')).toBe(90);
  });
});

describe('the storage sweep', () => {
  it('moves the messages of old closed conversations to a file, and leaves the rest', async () => {
    await run();
    // conv_old keeps its message with a file; conv_template keeps the template.
    const left = await env.DB.prepare(`SELECT id FROM messages ORDER BY id`).all<{ id: string }>();
    expect(left.results.map((r) => r.id)).toEqual(['msg_conv_old_6', 'msg_conv_open_1', 'msg_conv_other_1', 'msg_conv_recent_1', 'msg_conv_spam_1', 'msg_conv_template_1']);
    const files = (await testEnv.ATTACHMENTS.list()).objects.map((o) => o.key).sort();
    expect(files).toEqual([storedPartKey('work_1', 'conv_archived', 1, 2), storedPartKey('work_1', 'conv_old', 1, 7), storedPartKey('work_1', 'conv_template', 1, 2)]);
    const stored = await env.DB.prepare(`SELECT conversation_id AS id, through_seq AS through, messages, public_messages AS publicMessages FROM conversation_storage ORDER BY conversation_id`).all();
    expect(stored.results).toEqual([
      { id: 'conv_archived', through: 2, messages: 2, publicMessages: 2 },
      { id: 'conv_old', through: 7, messages: 6, publicMessages: 5 },
      { id: 'conv_template', through: 2, messages: 1, publicMessages: 1 },
    ]);
    expect(await env.DB.prepare(`SELECT metadata_json AS m FROM audit_log WHERE action = 'conversations.stored'`).first('m')).toBe('{"conversations":3,"messages":9,"storageDays":90}');
    // Nothing is left to look at, so a second run does nothing.
    expect(await storageCandidates(db, ONE, 50)).toEqual([]);
    await run();
    expect(await count(`audit_log WHERE action = 'conversations.stored'`)).toBe(1);
  });

  it('does nothing in a workspace with the setting off', async () => {
    await run('work_2');
    expect(await count(`messages WHERE workspace_id = 'work_2'`)).toBe(1);
    expect(await count('conversation_storage')).toBe(0);
  });

  it('leaves what the team sees unchanged: messages, the inbox line, the contact page and Analytics', async () => {
    const owner = await signIn('owner@example.com');
    const from = new Date(Date.now() - 130 * DAY).toISOString();
    const to = new Date().toISOString();
    // A stored message says that it is one, and nothing else about it differs.
    const marked: number[] = [];
    const list = async (query: string) => {
      const page = await read<{ data: { seq: number; inStorage?: true }[] }>(`${WORK}/conversations/conv_old/messages?${query}`, owner);
      return { ...page, data: page.data.map(({ inStorage, ...message }) => (inStorage && marked.push(message.seq), message)) };
    };
    const views = async () => ({
      messages: await list('limit=100'),
      newest: await list('beforeSeq=6&limit=3'),
      conversation: await read<{ lastMessage: unknown; version: number }>(`${WORK}/conversations/conv_old`, owner),
      archived: await read(`${WORK}/conversations/conv_archived`, owner),
      contact: await read(`${WORK}/contacts/cont_1/conversations`, owner),
      // `to` is answered as the moment of asking.
      analytics: { ...(await read<Record<string, unknown>>(`${WORK}/analytics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, owner)), to: null },
    });
    const before = await views();
    expect((before.messages as { data: unknown[] }).data).toHaveLength(7);
    expect(before.conversation.lastMessage).toMatchObject({ text: 'Thanks, all good.' });
    await run();
    expect(await count(`messages WHERE conversation_id = 'conv_old'`)).toBe(1);
    expect(marked).toEqual([]);
    expect(await views()).toEqual(before);
    // The message with a file stayed in D1.
    expect(marked).toEqual([1, 2, 3, 4, 5, 7, 3, 4, 5]);
  });

  it('includes stored messages in a contact export, and refuses to translate one', async () => {
    const admin = await signIn('admin@example.com');
    const exported = async () => ((await read<{ conversations: { id: string; messages: unknown[] }[] }>(`${WORK}/contacts/cont_1/export?include=notes`, admin)).conversations.find((c) => c.id === 'conv_old')!.messages);
    const before = await exported();
    await run();
    expect(await exported()).toEqual(before);
    const translate = await call('POST', `${WORK}/conversations/conv_old/messages/msg_conv_old_2/translation`, admin, { language: 'fr' });
    expect([translate.status, ((await translate.json()) as { code: string }).code]).toEqual([409, 'message_in_storage']);
    // In a conversation with nothing in storage, an unknown message is still not found.
    expect((await call('POST', `${WORK}/conversations/conv_recent/messages/msg_nope/translation`, admin, { language: 'fr' })).status).toBe(404);
  });

  it('carries on in a conversation that gets new messages, with a second file when it is old again', async () => {
    const owner = await signIn('owner@example.com');
    await run();
    const sent = await call('POST', `${WORK}/conversations/conv_archived/messages`, owner, { clientMessageId: 'c0a80101-0000-4000-8000-000000000001', type: 'text', content: 'One more thing' });
    expect(sent.status).toBe(201);
    const list = await read<{ data: { seq: number; content: string }[] }>(`${WORK}/conversations/conv_archived/messages?limit=100`, owner);
    expect(list.data.map((m) => [m.seq, m.content])).toEqual([[1, 'Hi'], [2, 'Hello'], [3, 'One more thing']]);
    // Not old enough yet: it stays in D1.
    await run();
    expect(await count(`messages WHERE conversation_id = 'conv_archived'`)).toBe(1);
    await env.DB.prepare(`UPDATE conversations SET status = 'resolved', last_message_at = ?1 WHERE id = 'conv_archived'`).bind(Date.now() - 95 * DAY).run();
    await run();
    expect(await count(`messages WHERE conversation_id = 'conv_archived'`)).toBe(0);
    expect((await testEnv.ATTACHMENTS.list({ prefix: 'w/work_1/c/conv_archived/' })).objects.map((o) => o.key).sort()).toEqual([storedPartKey('work_1', 'conv_archived', 1, 2), storedPartKey('work_1', 'conv_archived', 3, 3)]);
    expect((await read<{ data: { seq: number }[] }>(`${WORK}/conversations/conv_archived/messages?limit=100`, owner)).data.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect((await read<{ lastMessage: { text: string } }>(`${WORK}/conversations/conv_archived`, owner)).lastMessage.text).toBe('One more thing');
  });
});

describe('moving, safely', () => {
  it('does nothing when a message arrives between the read and the batch, and removes the file it wrote', async () => {
    const readBefore = await readForStorage(db, ONE, 'conv_archived');
    expect(readBefore?.messages).toHaveLength(2);
    // A member writes in the closed conversation.
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, sender_type, sender_id, message_type, visibility, content, created_at) VALUES ('msg_late', 'work_1', 'conv_archived', 3, 3, 'member', 'mem_owner', 'text', 'public', 'Late', 5)`),
      env.DB.prepare(`UPDATE conversations SET last_message_seq = 3, last_public_seq = 3 WHERE id = 'conv_archived'`),
    ]);
    const committed = await commitStored(db, ONE, 'conv_archived', readBefore!, { throughSeq: 2, movedIds: ['msg_conv_archived_1', 'msg_conv_archived_2'], summary: { partsJson: '[]', messages: 2, publicMessages: 2, lastMessageJson: null, opening: null, firstReplyAt: null, assistant: 0, greetingId: null, memberRepliesJson: '{}' } });
    expect(committed).toBe(false);
    expect(await count(`messages WHERE conversation_id = 'conv_archived'`)).toBe(3);
    expect(await count('conversation_storage')).toBe(0);
  });

  it('does nothing once the conversation is reopened, the setting changes, or it is turned off', async () => {
    const at = await readForStorage(db, ONE, 'conv_archived');
    const attempt = () => commitStored(db, ONE, 'conv_archived', at!, { throughSeq: 2, movedIds: ['msg_conv_archived_1', 'msg_conv_archived_2'], summary: null });
    await env.DB.prepare(`UPDATE conversations SET status = 'open' WHERE id = 'conv_archived'`).run();
    expect(await attempt()).toBe(false);
    await env.DB.prepare(`UPDATE conversations SET status = 'archived' WHERE id = 'conv_archived'`).run();
    await env.DB.prepare(`UPDATE workspaces SET storage_days = 365 WHERE id = 'work_1'`).run();
    expect(await attempt()).toBe(false);
    await env.DB.prepare(`UPDATE workspaces SET storage_days = NULL WHERE id = 'work_1'`).run();
    expect(await attempt()).toBe(false);
    // A run that read the old setting writes its file, is refused at the batch, and takes the file away again.
    expect(await storeConversation(testEnv, db, ONE, 'conv_archived')).toBe('changed');
    expect(await count(`messages WHERE conversation_id = 'conv_archived'`)).toBe(2);
    expect((await testEnv.ATTACHMENTS.list()).objects).toEqual([]);
  });

  it('never works on another workspace\'s conversation', async () => {
    expect(await readForStorage(db, ONE, 'conv_other')).toBeNull();
    expect(await storeConversation(testEnv, db, ONE, 'conv_other')).toBe('not_due');
    expect(await count(`messages WHERE conversation_id = 'conv_other'`)).toBe(1);
  });

  it('splits a long conversation into files of a size, over several runs', async () => {
    await env.DB.batch(conversation('conv_long', 'work_1', 'cont_1', 'resolved', 150, Array.from({ length: 2300 }, (_, i): Line => ({ from: i % 2 ? 'member' : 'visitor', content: `line ${i + 1}` }))));
    const owner = await signIn('owner@example.com');
    for (let i = 0; i < 3; i++) expect(await storeConversation(testEnv, db, ONE, 'conv_long')).toEqual({ moved: i < 2 ? 1000 : 300 });
    expect(await storeConversation(testEnv, db, ONE, 'conv_long')).toBe('not_due');
    expect((await testEnv.ATTACHMENTS.list({ prefix: 'w/work_1/c/conv_long/' })).objects.map((o) => o.key).sort()).toEqual([1, 1001, 2001].map((first) => storedPartKey('work_1', 'conv_long', first, Math.min(first + 999, 2300))).sort());
    const newest = await read<{ data: { seq: number; content: string }[] }>(`${WORK}/conversations/conv_long/messages?beforeSeq=2301&limit=50`, owner);
    expect(newest.data.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => 2251 + i));
    const across = await read<{ data: { seq: number; content: string }[] }>(`${WORK}/conversations/conv_long/messages?afterSeq=990&limit=20`, owner);
    expect(across.data.map((m) => m.content)).toEqual(Array.from({ length: 20 }, (_, i) => `line ${991 + i}`));
  });
});

describe('deleting a conversation deletes its files', () => {
  it('by retention', async () => {
    await run();
    await env.DB.prepare(`UPDATE workspaces SET retention_days = 100 WHERE id = 'work_1'`).run();
    await sweepRetention(db);
    expect(await count(`conversations WHERE id = 'conv_old'`)).toBe(0);
    expect(await count(`conversation_storage WHERE conversation_id = 'conv_old'`)).toBe(0);
    await env.DB.prepare(`UPDATE outbox SET created_at = created_at - 120000`).run();
    await sweepOutbox(testEnv, Date.UTC(2026, 0, 1, 0, 30));
    expect((await testEnv.ATTACHMENTS.list({ prefix: 'w/work_1/c/conv_old/' })).objects).toEqual([]);
    // Younger than the retention: kept, with its file.
    expect(await testEnv.ATTACHMENTS.head(storedPartKey('work_1', 'conv_archived', 1, 2))).not.toBeNull();
  });

  it('by erasing the contact', async () => {
    const admin = await signIn('admin@example.com');
    await run();
    expect((await call('DELETE', `${WORK}/contacts/cont_1`, admin)).status).toBe(204);
    expect(await count('conversation_storage')).toBe(0);
    await env.DB.prepare(`UPDATE outbox SET created_at = created_at - 120000`).run();
    await sweepOutbox(testEnv, Date.UTC(2026, 0, 1, 0, 30));
    expect((await testEnv.ATTACHMENTS.list({ prefix: 'w/work_1/' })).objects).toEqual([]);
  });
});
