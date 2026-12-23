import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const C = `${W}/conversations/conv_1`;
const testEnv = env as unknown as Env;

let counter = 0;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `203.0.113.${++counter}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    testEnv,
    createExecutionContext(),
  );

const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

let hash = '';
const tokens: Record<string, string> = {};

beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

beforeEach(async () => {
  await env.DB.batch(['team_members', 'teams', 'outbox', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1)`),
    ...['owner', 'agent', 'other'].flatMap((u) => [
      env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)`).bind(`user_${u}`, `${u}@example.com`, `The ${u}`, hash),
      env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES (?1, 'work_1', ?2, ?3, 'active', 1, 1)`).bind(`mem_${u}`, `user_${u}`, u === 'owner' ? 'owner' : 'agent'),
    ]),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_1', 'work_1', 'Site', 'key_1', 1, 1)`),
    env.DB.prepare(`INSERT INTO contacts (id, workspace_id, name, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_1', 'work_1', 'Vera', 1, 1, 1, 1)`),
    env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, last_message_at, created_at, updated_at) VALUES ('conv_1', 'work_1', 'site_1', 'cont_1', 100, 1, 1)`),
  ]);
  for (const u of ['owner', 'agent', 'other']) {
    const response = await call('POST', '/api/v1/auth/login', undefined, { email: `${u}@example.com`, password: PASSWORD, clientType: 'mobile' });
    expect(response.status).toBe(200);
    tokens[u] = (await json<{ accessToken: string }>(response)).accessToken;
  }
});

const send = (body: Record<string, unknown>, token = tokens.agent) => call('POST', `${C}/messages`, token, { type: 'text', content: 'Hello', ...body });

describe('sending', () => {
  it('commits a reply with its outbox row, and names the sender', async () => {
    const response = await send({ clientMessageId: 'client-0001' });
    expect(response.status).toBe(201);
    expect(await json(response)).toMatchObject({ seq: 1, publicSeq: 1, visibility: 'public', type: 'text', sender: { type: 'member', id: 'mem_agent', displayName: 'The agent' }, attachments: [] });
    expect(await count('outbox')).toBe(1);
    const conversation = await json(await call('GET', C, tokens.agent));
    expect(conversation).toMatchObject({ lastMessageSeq: 1, version: 2 });
  });

  it('answers a replay with the original and 200, and writes nothing', async () => {
    const first = await json(await send({ clientMessageId: 'client-0001' }));
    const replay = await send({ clientMessageId: 'client-0001', content: 'Different' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toEqual(first);
    expect(await count('messages')).toBe(1);
    expect(await count('outbox')).toBe(1);
  });

  it('gives a note no public sequence, so that a visitor cannot count notes', async () => {
    await send({ clientMessageId: 'client-0001' });
    expect(await json(await send({ clientMessageId: 'client-0002', type: 'internal_note' }))).toMatchObject({ seq: 2, publicSeq: null, visibility: 'internal' });
    expect(await json(await send({ clientMessageId: 'client-0003' }))).toMatchObject({ seq: 3, publicSeq: 2 });
  });

  it('refuses what the contract does not allow', async () => {
    expect((await send({ clientMessageId: 'short' })).status).toBe(400);
    expect((await send({ clientMessageId: 'client-0001', content: '   ' })).status).toBe(400);
    expect((await send({ clientMessageId: 'client-0001', content: 'x'.repeat(16001) })).status).toBe(400);
    expect((await send({ clientMessageId: 'client-0001', type: 'system' })).status).toBe(400);
    expect((await send({ clientMessageId: 'client-0001', visibility: 'public' })).status).toBe(400);
    expect(await count('messages')).toBe(0);
  });
});

describe('reading messages', () => {
  beforeEach(async () => {
    for (let i = 1; i <= 5; i++) await send({ clientMessageId: `client-000${i}` });
  });
  const seqs = async (query: string) => (await json<{ data: { seq: number }[] }>(await call('GET', `${C}/messages${query}`, tokens.agent))).data.map((m) => m.seq);

  it('goes forward for catch-up and backward for history, always oldest first', async () => {
    expect(await seqs('?afterSeq=3')).toEqual([4, 5]);
    expect(await seqs('?beforeSeq=4&limit=2')).toEqual([2, 3]);
    expect(await seqs('')).toEqual([1, 2, 3, 4, 5]);
  });

  it('refuses both directions at once', async () => {
    expect((await call('GET', `${C}/messages?afterSeq=1&beforeSeq=3`, tokens.agent)).status).toBe(400);
  });

  it('answers 404 for a conversation that does not exist', async () => {
    expect((await call('GET', `${W}/conversations/conv_none/messages`, tokens.agent)).status).toBe(404);
  });
});

describe('updating', () => {
  const patch = (body: Record<string, unknown>, token = tokens.agent) => call('PATCH', C, token, { expectedVersion: 1, ...body });

  it('changes status and priority, with one event each and one outbox row', async () => {
    const response = await patch({ status: 'resolved', priority: 'high' });
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ status: 'resolved', priority: 'high', version: 2 });
    expect((await env.DB.prepare(`SELECT event_type FROM conversation_events ORDER BY event_type`).all()).results).toEqual([{ event_type: 'priority_changed' }, { event_type: 'status_changed' }]);
    expect(await count('outbox')).toBe(1);
  });

  it('answers a stale version with 409 and the current one, and writes no event', async () => {
    await patch({ status: 'pending' });
    const stale = await patch({ status: 'resolved' });
    expect(stale.status).toBe(409);
    expect(await json(stale)).toMatchObject({ code: 'version_conflict', details: { currentVersion: 2 } });
    expect(await count('conversation_events')).toBe(1);
  });

  it('applies the assignment rules for an agent', async () => {
    expect((await patch({ assignedMemberId: 'mem_other' })).status).toBe(403);
    expect((await patch({ assignedMemberId: 'mem_agent' })).status).toBe(200);
    expect((await patch({ expectedVersion: 2, assignedMemberId: 'mem_other' }, tokens.other)).status).toBe(403);
    expect((await patch({ expectedVersion: 2, assignedMemberId: 'mem_other' })).status).toBe(200);
  });

  it('lets a lead assign anyone, but only to an active member', async () => {
    await env.DB.prepare(`UPDATE workspace_members SET status = 'suspended' WHERE id = 'mem_other'`).run();
    const suspended = await patch({ assignedMemberId: 'mem_other' }, tokens.owner);
    expect(suspended.status).toBe(400);
    expect(await json(suspended)).toMatchObject({ code: 'invalid_assignee' });
    expect((await patch({ assignedMemberId: 'mem_none' }, tokens.owner)).status).toBe(400);
    expect((await patch({ assignedMemberId: 'mem_agent' }, tokens.owner)).status).toBe(200);
    expect(await json(await patch({ expectedVersion: 2, assignedMemberId: null }, tokens.owner))).toMatchObject({ assignedMemberId: null, version: 3 });
  });

  it('refuses an empty change', async () => {
    expect((await patch({})).status).toBe(400);
  });
});

describe('the inbox', () => {
  beforeEach(async () => {
    await env.DB.batch(
      [2, 3, 4, 5].map((n) =>
        env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, assigned_member_id, last_message_at, created_at, updated_at) VALUES (?1, 'work_1', 'site_1', 'cont_1', ?2, ?3, 1, 1)`).bind(`conv_${n}`, n % 2 ? 'mem_agent' : null, n * 100),
      ),
    );
  });
  type Page = { data: { id: string }[]; nextCursor: string | null };
  const list = async (query = '') => json<Page>(await call('GET', `${W}/conversations${query}`, tokens.agent));
  const ids = (page: Page) => page.data.map((c) => c.id);

  it('pages through newest first with no gaps or repeats', async () => {
    const first = await list('?limit=2');
    expect(ids(first)).toEqual(['conv_5', 'conv_4']);
    const second = await list(`?limit=2&cursor=${first.nextCursor}`);
    expect(ids(second)).toEqual(['conv_3', 'conv_2']);
    const third = await list(`?limit=2&cursor=${second.nextCursor}`);
    expect(ids(third)).toEqual(['conv_1']);
    expect(third.nextCursor).toBeNull();
  });

  it('filters by assignee and status', async () => {
    expect(ids(await list('?assignee=me'))).toEqual(['conv_5', 'conv_3']);
    expect(ids(await list('?assignee=none'))).toEqual(['conv_4', 'conv_2', 'conv_1']);
    expect(ids(await list('?assignee=mem_agent&limit=1'))).toEqual(['conv_5']);
    expect(ids(await list('?status=resolved'))).toEqual([]);
  });

  it('refuses a cursor from other filters, or one that is not a cursor', async () => {
    const { nextCursor } = await list('?limit=1');
    expect((await call('GET', `${W}/conversations?assignee=me&cursor=${nextCursor}`, tokens.agent)).status).toBe(400);
    expect((await call('GET', `${W}/conversations?cursor=not-a-cursor`, tokens.agent)).status).toBe(400);
  });

  it('searches by part of the contact’s name or email, in every status and for every assignee', async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO contacts (id, workspace_id, name, email, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_2', 'work_1', 'Otto 100%', 'OTTO@Example.org', 1, 1, 1, 1)`),
      env.DB.prepare(`UPDATE conversations SET contact_id = 'cont_2', status = 'resolved' WHERE id = 'conv_5'`),
      env.DB.prepare(`UPDATE conversations SET contact_id = 'cont_2' WHERE id = 'conv_2'`),
    ]);
    expect(ids(await list('?q=otto'))).toEqual(['conv_5', 'conv_2']);
    expect(ids(await list('?q=example.ORG&status=open&assignee=me'))).toEqual(['conv_5', 'conv_2']);
    expect(ids(await list('?q=ver'))).toEqual(['conv_4', 'conv_3', 'conv_1']);
    // A percent sign is a character to look for, not a wildcard.
    expect(ids(await list(`?q=${encodeURIComponent('0%')}`))).toEqual(['conv_5', 'conv_2']);
    expect(ids(await list(`?q=${encodeURIComponent('t%o')}`))).toEqual([]);
    const first = await list('?q=otto&limit=1');
    expect(ids(await list(`?q=otto&limit=1&cursor=${first.nextCursor}`))).toEqual(['conv_2']);
    expect((await call('GET', `${W}/conversations?limit=1&cursor=${first.nextCursor}`, tokens.agent)).status).toBe(400);
    expect((await call('GET', `${W}/conversations?q=`, tokens.agent)).status).toBe(400);
  });
  it('searches inside messages and notes, and shows the newest that matched', async () => {
    const message = (id: string, conversation: string, seq: number, type: string, content: string, workspace = 'work_1') =>
      env.DB.prepare(`INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, sender_type, sender_id, message_type, visibility, content, created_at) VALUES (?1, ?6, ?2, ?3, ?4, ?9, ?10, ?5, ?7, ?8, 1)`)
        .bind(id, conversation, seq, type === 'internal_note' ? null : seq, type, workspace, type === 'internal_note' ? 'internal' : 'public', content, type === 'internal_note' ? 'member' : 'visitor', type === 'internal_note' ? 'mem_agent' : 'vis');
    const long = `${'a'.repeat(100)} the Zebra-Crossing 50% deal ${'b'.repeat(200)}`;
    await env.DB.batch([
      message('msg_s1', 'conv_2', 1001, 'text', 'My ZEBRA order is late'),
      message('msg_s2', 'conv_2', 1002, 'text', 'Thanks'),
      message('msg_s3', 'conv_4', 1001, 'text', 'zebra first'),
      message('msg_s4', 'conv_4', 1002, 'internal_note', 'Customer asked about the zebra twice'),
      message('msg_s5', 'conv_3', 1001, 'text', long),
    ]);
    const found = await list('?q=Zebra');
    expect(ids(found)).toEqual(['conv_4', 'conv_3', 'conv_2']);
    const match = (id: string) => (found.data as unknown as { id: string; searchMatch?: { text: string; seq: number; type: string } }[]).find((row) => row.id === id)?.searchMatch;
    expect(match('conv_2')).toEqual({ text: 'My ZEBRA order is late', seq: 1001, type: 'text' });
    // The newest message with the words, which here is a note.
    expect(match('conv_4')).toEqual({ text: 'Customer asked about the zebra twice', seq: 1002, type: 'internal_note' });
    // A long message is cut to 140 characters, starting 40 before the words.
    expect(match('conv_3')).toMatchObject({ text: long.slice(65, 205) });
    expect(match('conv_3')!.text.indexOf('Zebra')).toBe(40);
    // A percent sign is a character here too, and words must be together.
    expect(ids(await list(`?q=${encodeURIComponent('50% deal')}`))).toEqual(['conv_3']);
    expect(ids(await list(`?q=${encodeURIComponent('5% deal')}`))).toEqual([]);
    expect(ids(await list('?q=zebra%20late'))).toEqual([]);
    // Pages as any search does.
    const first = await list('?q=zebra&limit=2');
    expect(ids(first)).toEqual(['conv_4', 'conv_3']);
    expect(ids(await list(`?q=zebra&limit=2&cursor=${first.nextCursor}`))).toEqual(['conv_2']);
    // With no search, and when only the contact matched, there is nothing to show.
    expect((await list('')).data.every((row) => !('searchMatch' in row))).toBe(true);
    expect((await list('?q=ver')).data.every((row) => !('searchMatch' in row))).toBe(true);
  });
});

describe('teams (ADR-0031)', () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_a', 'work_1', 'Sales', 1, 1), ('team_b', 'work_1', 'Support', 1, 1)`),
      env.DB.prepare(`INSERT INTO team_members (workspace_id, team_id, member_id, created_at) VALUES ('work_1', 'team_a', 'mem_agent', 1)`),
      ...[2, 3, 4].map((n) =>
        env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, team_id, assigned_member_id, last_message_at, created_at, updated_at) VALUES (?1, 'work_1', 'site_1', 'cont_1', ?2, ?3, ?4, 1, 1)`).bind(
          `conv_${n}`,
          n === 4 ? 'team_b' : 'team_a',
          n === 3 ? 'mem_agent' : null,
          n * 100,
        ),
      ),
    ]);
  });
  const patch = (body: Record<string, unknown>, token = tokens.agent, path = C) => call('PATCH', path, token, { expectedVersion: 1, ...body });
  type Page = { data: { id: string; teamId: string | null }[]; nextCursor: string | null };
  const list = async (query = '') => json<Page>(await call('GET', `${W}/conversations${query}`, tokens.agent));
  const ids = (page: Page) => page.data.map((c) => c.id);

  it('puts a conversation in a team, and takes it out, with an event each time', async () => {
    expect(await json(await patch({ teamId: 'team_b' }))).toMatchObject({ teamId: 'team_b', version: 2 });
    expect(await json(await patch({ expectedVersion: 2, teamId: null }))).toMatchObject({ teamId: null, version: 3 });
    const events = (await env.DB.prepare(`SELECT event_type, metadata_json FROM conversation_events ORDER BY created_at, metadata_json DESC`).all()).results;
    expect(events).toEqual([
      { event_type: 'team_changed', metadata_json: '{"teamId":"team_b"}' },
      { event_type: 'team_changed', metadata_json: '{"teamId":null}' },
    ]);
  });

  it('refuses a team that is not this workspace’s, and changes nothing', async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_2', 'Two', 'two', 1, 1)`),
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_x', 'work_2', 'Theirs', 1, 1)`),
    ]);
    for (const teamId of ['team_x', 'team_none']) {
      const refused = await patch({ teamId }, tokens.owner);
      expect(refused.status).toBe(400);
      expect(await json(refused)).toMatchObject({ code: 'invalid_team' });
    }
    expect(await json(await call('GET', C, tokens.owner))).toMatchObject({ teamId: null, version: 1 });
  });

  it('lets an agent change the team of a conversation that is theirs or nobody’s, and a supervisor any', async () => {
    const theirs = `${W}/conversations/conv_3`;
    expect((await patch({ teamId: 'team_b' }, tokens.other, theirs)).status).toBe(403);
    expect((await patch({ teamId: 'team_b' }, tokens.agent, theirs)).status).toBe(200);
    expect((await patch({ expectedVersion: 2, teamId: null }, tokens.owner, theirs)).status).toBe(200);
    expect((await patch({ teamId: 'team_a' }, tokens.other)).status).toBe(200);
  });

  it('filters the inbox by a team, or by the caller’s teams, with its own cursors', async () => {
    expect(ids(await list('?team=team_a'))).toEqual(['conv_3', 'conv_2']);
    expect(ids(await list('?team=team_b'))).toEqual(['conv_4']);
    expect(ids(await list('?team=mine'))).toEqual(['conv_3', 'conv_2']);
    expect(ids(await list('?team=mine&assignee=none'))).toEqual(['conv_2']);
    expect(ids(await json<Page>(await call('GET', `${W}/conversations?team=mine`, tokens.other)))).toEqual([]);
    expect(ids(await list('?team=team_none'))).toEqual([]);
    expect((await list('?team=team_a')).data[0]).toMatchObject({ teamId: 'team_a' });
    // A search ignores the team.
    expect(ids(await list('?team=team_b&q=vera'))).toEqual(['conv_4', 'conv_3', 'conv_2', 'conv_1']);
    const first = await list('?team=team_a&limit=1');
    expect(ids(await list(`?team=team_a&limit=1&cursor=${first.nextCursor}`))).toEqual(['conv_2']);
    expect((await call('GET', `${W}/conversations?team=team_b&limit=1&cursor=${first.nextCursor}`, tokens.agent)).status).toBe(400);
    expect((await call('GET', `${W}/conversations?limit=1&cursor=${first.nextCursor}`, tokens.agent)).status).toBe(400);
  });

  it('leaves conversations with no team, as a new version, when their team is deleted', async () => {
    expect((await call('DELETE', `${W}/teams/team_a`, tokens.owner)).status).toBe(204);
    const rows = (await env.DB.prepare(`SELECT id, team_id AS teamId, version, assigned_member_id AS assignee FROM conversations WHERE id IN ('conv_2', 'conv_3', 'conv_4') ORDER BY id`).all()).results;
    expect(rows).toEqual([
      { id: 'conv_2', teamId: null, version: 2, assignee: null },
      { id: 'conv_3', teamId: null, version: 2, assignee: 'mem_agent' },
      { id: 'conv_4', teamId: 'team_b', version: 1, assignee: null },
    ]);
    expect(await count('team_members')).toBe(0);
  });
});

describe('the inbox by website', () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_2', 'work_1', 'Shop', 'key_2', 1, 1)`),
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_a', 'work_1', 'Sales', 1, 1)`),
      env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, team_id, assigned_member_id, status, last_message_at, created_at, updated_at) VALUES
        ('conv_2', 'work_1', 'site_2', 'cont_1', NULL, NULL, 'open', 200, 1, 1), ('conv_3', 'work_1', 'site_2', 'cont_1', 'team_a', 'mem_agent', 'open', 300, 1, 1),
        ('conv_4', 'work_1', 'site_1', 'cont_1', 'team_a', NULL, 'open', 400, 1, 1), ('conv_5', 'work_1', 'site_2', 'cont_1', NULL, NULL, 'resolved', 500, 1, 1)`),
    ]);
  });
  type Page = { data: { id: string; websiteId: string }[]; nextCursor: string | null };
  const list = async (query: string) => json<Page>(await call('GET', `${W}/conversations${query}`, tokens.agent));
  const ids = (page: Page) => page.data.map((c) => c.id);

  it('shows one website, also with an assignee or team, with its own cursors', async () => {
    expect(ids(await list('?website=site_2'))).toEqual(['conv_3', 'conv_2']);
    expect(ids(await list('?website=site_2&status=resolved'))).toEqual(['conv_5']);
    expect(ids(await list('?website=site_2&assignee=none'))).toEqual(['conv_2']);
    expect(ids(await list('?website=site_2&team=team_a'))).toEqual(['conv_3']);
    expect(ids(await list('?website=site_2&team=mine'))).toEqual([]);
    expect(ids(await list('?website=site_none'))).toEqual([]);
    // A search ignores the website.
    expect(ids(await list('?website=site_none&q=vera'))).toHaveLength(5);
    const first = await list('?website=site_2&limit=1');
    expect(ids(await list(`?website=site_2&limit=1&cursor=${first.nextCursor}`))).toEqual(['conv_2']);
    expect((await call('GET', `${W}/conversations?website=site_1&limit=1&cursor=${first.nextCursor}`, tokens.agent)).status).toBe(400);
  });

  it('counts each website and team once, however they mix', async () => {
    const summary = await json<{ teams: unknown[]; websites: { websiteId: string; open: number }[] }>(await call('GET', `${W}/inbox-summary`, tokens.agent));
    expect(summary).toMatchObject({ open: 4, teams: [{ teamId: 'team_a', open: 2 }] });
    expect(summary.websites.toSorted((a, b) => a.websiteId.localeCompare(b.websiteId))).toEqual([{ websiteId: 'site_1', open: 2 }, { websiteId: 'site_2', open: 2 }]);
  });
});

describe('the inbox summary', () => {
  it('counts what this member sees: open, unassigned, theirs, pending and unread', async () => {
    const summary = async (token = tokens.agent) => json(await call('GET', `${W}/inbox-summary`, token));
    expect(await summary()).toEqual({ open: 1, unassigned: 1, mine: 0, pending: 0, unread: 0, overdue: null, spam: 0, teams: [], websites: [{ websiteId: 'site_1', open: 1 }] });
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, assigned_member_id, status, last_message_seq, last_message_at, created_at, updated_at) VALUES
        ('conv_2', 'work_1', 'site_1', 'cont_1', 'mem_agent', 'open', 3, 200, 1, 1), ('conv_3', 'work_1', 'site_1', 'cont_1', 'mem_other', 'open', 2, 300, 1, 1),
        ('conv_4', 'work_1', 'site_1', 'cont_1', NULL, 'pending', 5, 400, 1, 1), ('conv_5', 'work_1', 'site_1', 'cont_1', 'mem_agent', 'resolved', 9, 500, 1, 1)`),
      env.DB.prepare(`INSERT INTO conversation_read_cursors (workspace_id, conversation_id, reader_type, reader_id, delivered_seq, read_seq, updated_at) VALUES
        ('work_1', 'conv_2', 'member', 'mem_agent', 3, 3, 1), ('work_1', 'conv_3', 'member', 'mem_agent', 1, 1, 1), ('work_1', 'conv_3', 'member', 'mem_other', 2, 2, 1)`),
    ]);
    expect(await summary()).toEqual({ open: 3, unassigned: 1, mine: 1, pending: 1, unread: 1, overdue: null, spam: 0, teams: [], websites: [{ websiteId: 'site_1', open: 3 }] });
    expect(await summary(tokens.other)).toEqual({ open: 3, unassigned: 1, mine: 1, pending: 1, unread: 1, overdue: null, spam: 0, teams: [], websites: [{ websiteId: 'site_1', open: 3 }] });
    expect((await call('GET', `${W}/inbox-summary`)).status).toBe(401);
  });

  it('counts each team, what is overdue and spam, as the inbox folders show them', async () => {
    const summary = async () => json(await call('GET', `${W}/inbox-summary`, tokens.agent));
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_a', 'work_1', 'Sales', 1, 1), ('team_b', 'work_1', 'Support', 1, 1)`),
      env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, team_id, status, spam_at, target_due_at, last_message_seq, last_message_at, created_at, updated_at) VALUES
        ('conv_2', 'work_1', 'site_1', 'cont_1', 'team_a', 'open', NULL, 1, 1, 200, 1, 1), ('conv_3', 'work_1', 'site_1', 'cont_1', 'team_a', 'open', NULL, 99999999999999, 1, 300, 1, 1),
        ('conv_4', 'work_1', 'site_1', 'cont_1', 'team_b', 'resolved', NULL, NULL, 1, 400, 1, 1), ('conv_5', 'work_1', 'site_1', 'cont_1', 'team_b', 'pending', NULL, 1, 1, 500, 1, 1),
        ('conv_6', 'work_1', 'site_1', 'cont_1', 'team_a', 'open', 5, 1, 1, 600, 1, 1), ('conv_7', 'work_1', 'site_1', 'cont_1', NULL, 'resolved', 5, NULL, 1, 700, 1, 1)`),
    ]);
    // Spam is in no other count, and a team with nothing open is left out.
    expect(await summary()).toMatchObject({ open: 3, pending: 1, overdue: null, spam: 2, teams: [{ teamId: 'team_a', open: 2 }] });
    await env.DB.prepare(`INSERT INTO response_targets (id, workspace_id, name, enabled, position, conditions_json, first_reply_minutes, created_at, updated_at) VALUES ('rt_1', 'work_1', 'All', 1, 0, '[]', 60, 1, 1)`).run();
    expect(await summary()).toMatchObject({ overdue: 1 });
    await env.DB.prepare(`UPDATE response_targets SET enabled = 0`).run();
    expect(await summary()).toMatchObject({ overdue: null });
  });
});

describe('the newest message, for the inbox', () => {
  type Row = { lastMessage: { text: string; senderType: string; senderId: string | null; type: string } | null; visitorReadSeq: number };
  const row = async () => json<Row>(await call('GET', C, tokens.agent));

  it('is null before any message, then the start of the newest one, with who wrote it', async () => {
    expect((await row()).lastMessage).toBeNull();
    await send({ clientMessageId: 'client-0001', content: 'x'.repeat(300) });
    expect((await row()).lastMessage).toEqual({ text: 'x'.repeat(140), senderType: 'member', senderId: 'mem_agent', type: 'text' });
    await send({ clientMessageId: 'client-0002', type: 'internal_note', content: 'Call them' });
    const listed = await json<{ data: Row[] }>(await call('GET', `${W}/conversations`, tokens.agent));
    expect(listed.data[0]!.lastMessage).toEqual({ text: 'Call them', senderType: 'member', senderId: 'mem_agent', type: 'internal_note' });
  });

  it('says how far the visitor has read, from whichever of their browsers has read most', async () => {
    expect((await row()).visitorReadSeq).toBe(0);
    await env.DB.batch(
      [['vis_1', 2], ['vis_2', 1]].map(([visitor, seq]) =>
        env.DB.prepare(`INSERT INTO conversation_read_cursors (workspace_id, conversation_id, reader_type, reader_id, delivered_seq, read_seq, updated_at) VALUES ('work_1', 'conv_1', 'visitor', ?1, ?2, ?2, 1)`).bind(visitor, seq),
      ),
    );
    expect((await row()).visitorReadSeq).toBe(2);
  });
});

describe('read positions', () => {
  const read = (deliveredSeq: number, readSeq: number, token = tokens.agent) => call('POST', `${C}/read`, token, { deliveredSeq, readSeq });
  const lastRead = async (token = tokens.agent) => (await json<{ lastReadSeq: number }>(await call('GET', C, token))).lastReadSeq;

  beforeEach(async () => {
    for (let i = 1; i <= 3; i++) await send({ clientMessageId: `client-000${i}` });
  });

  it('moves forward only, and belongs to the reader', async () => {
    expect((await read(2, 2)).status).toBe(204);
    expect(await lastRead()).toBe(2);
    await read(1, 1);
    expect(await lastRead()).toBe(2);
    expect(await lastRead(tokens.other)).toBe(0);
  });

  it('stops at the last message, so that a wrong client cannot hide new ones', async () => {
    await read(999, 999);
    expect(await lastRead()).toBe(3);
  });

  it('answers 404 for a conversation that does not exist', async () => {
    expect((await call('POST', `${W}/conversations/conv_none/read`, tokens.agent, { deliveredSeq: 0, readSeq: 0 })).status).toBe(404);
  });
});
