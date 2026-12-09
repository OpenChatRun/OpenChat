/** Automatic assignment (ADR-0031 step 3), with real sockets to the workspace's hub. */
import { generateSerializedKey, hashPassword } from '@openchat/auth';
import { autoAssignConversation, openDatabase } from '@openchat/database';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { pushJobsFor } from '../src/push/fanout';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const testEnv = env as unknown as Env;

let counter = 0;
/** A fresh workspace for each test, so that no hub hears sockets from another. */
let w = '';
const W = () => `/api/v1/workspaces/${w}`;

/** Waits for waitUntil, so that a test sees what dispatch, and sharing out, did. */
async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `203.0.113.${(++counter % 250) + 1}`,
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

const open: WebSocket[] = [];
const tokens: Record<string, string> = {};

/** Connects a member, and waits for what connecting started, such as sharing out. */
async function connect(member: string): Promise<WebSocket> {
  const ticket = new URL((await json<{ url: string }>(await call('POST', `${W()}/realtime/tickets`, { token: tokens[member]! }))).url).searchParams.get('ticket')!;
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}/api/v1/realtime/connect?ticket=${encodeURIComponent(ticket)}`, { headers: { upgrade: 'websocket' } }), testEnv, ctx);
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  open.push(socket);
  await waitOnExecutionContext(ctx);
  return socket;
}

let visitors = 0;
async function startConversation(): Promise<string> {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: `key_${w}` }, origin: SITE }));
  const response = await call('POST', '/api/v1/widget/conversations', { token: session.accessToken, origin: SITE, body: { clientMessageId: `first-message-${++visitors}`, content: 'Hello', language: 'en' } });
  expect(response.status).toBe(201);
  return (await json<{ id: string }>(response)).id;
}

const assigneeOf = async (id: string) => (await env.DB.prepare(`SELECT assigned_member_id AS a FROM conversations WHERE id = ?1`).bind(id).first<{ a: string | null }>())!.a;
const setTeam = (sql: string) => env.DB.prepare(`UPDATE teams SET ${sql} WHERE id = 'team_1'`).run();

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.prepare(`DELETE FROM users`).run();
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES
       ('user_lead', 'lead@example.com', 'Lea Lead', ?1, 1, 1), ('user_a', 'a@example.com', 'Ana', ?1, 1, 1),
       ('user_b', 'b@example.com', 'Bo', ?1, 1, 1), ('user_c', 'c@example.com', 'Cy', ?1, 1, 1)`,
  )
    .bind(hash)
    .run();
});

beforeEach(async () => {
  w = `work_aa${++counter}`;
  await env.DB.batch(
    ['assistant_settings', 'routing_rules', 'team_members', 'teams', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'installation'].map(
      (t) => env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (?1, 'One', ?1, 1, 1)`).bind(w),
    env.DB.prepare(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES
         ('mem_lead', ?1, 'user_lead', 'supervisor', 'active', 1, 1), ('mem_a', ?1, 'user_a', 'agent', 'active', 1, 1),
         ('mem_b', ?1, 'user_b', 'agent', 'active', 1, 1), ('mem_c', ?1, 'user_c', 'agent', 'active', 1, 1)`,
    ).bind(w),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES ('site_1', ?1, 'Shop', ?2, ?3, 1, 1)`).bind(w, `key_${w}`, JSON.stringify([SITE])),
    // Team 1 has A and B, and assigns automatically. C is in no team. Every new conversation goes to team 1.
    env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, auto_assign, created_at, updated_at) VALUES ('team_1', ?1, 'Support', 1, 1, 1)`).bind(w),
    env.DB.prepare(`INSERT INTO team_members (workspace_id, team_id, member_id, created_at) VALUES (?1, 'team_1', 'mem_a', 1), (?1, 'team_1', 'mem_b', 1)`).bind(w),
    env.DB.prepare(`INSERT INTO routing_rules (id, workspace_id, position, team_id, created_at) VALUES ('rrul_1', ?1, 0, 'team_1', 1)`).bind(w),
  ]);
  for (const [member, email] of [['lead', 'lead@example.com'], ['a', 'a@example.com'], ['b', 'b@example.com'], ['c', 'c@example.com']] as const) {
    tokens[member] = (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  }
});

afterEach(async () => {
  for (const socket of open.splice(0)) {
    try {
      socket.close(1000);
    } catch {
      // Already closed.
    }
  }
});

describe('automatic assignment (ADR-0031 step 3)', () => {
  it('gives a new conversation to a connected member of the team, taking turns, and records it as by OpenChat', async () => {
    await connect('a');
    await connect('b');
    await connect('c');
    const first = await startConversation();
    const second = await startConversation();
    const third = await startConversation();
    const given = [await assigneeOf(first), await assigneeOf(second), await assigneeOf(third)];
    // The fewest first; on a tie, whoever was given one least recently. C is in no team.
    expect(given[0]).not.toBe(given[1]);
    expect(new Set(given)).toEqual(new Set(['mem_a', 'mem_b']));
    expect(given[2]).toBe(given[0]);

    expect(await env.DB.prepare(`SELECT actor_type AS actor, actor_id AS actorId, json_extract(metadata_json, '$.automatic') AS automatic FROM conversation_events WHERE conversation_id = ?1 AND event_type = 'assigned'`).bind(first).first()).toEqual({ actor: 'system', actorId: null, automatic: 1 });
    expect(await env.DB.prepare(`SELECT json_extract(payload_json, '$.automatic') AS reason, dispatched_at IS NOT NULL AS sent FROM outbox WHERE aggregate_id = ?1 AND topic = 'conversation.updated'`).bind(first).first()).toEqual({ reason: 'start', sent: 1 });
    const shown = await json<{ assignedMemberId: string; version: number }>(await call('GET', `${W()}/conversations/${first}`, { token: tokens.lead! }));
    expect(shown).toMatchObject({ assignedMemberId: given[0], version: 3 });
    expect(await env.DB.prepare(`SELECT last_auto_assigned_at IS NOT NULL AS set_ FROM workspace_members WHERE id = ?1`).bind(given[0]).first('set_')).toBe(1);
  });

  it('skips members who are not connected, Away, or at the team’s limit, and leaves it unassigned when nobody is left', async () => {
    await connect('a');
    expect(await assigneeOf(await startConversation())).toBe('mem_a');
    // B is not connected. A is at a limit of 1.
    await setTeam('assign_limit = 1');
    expect(await assigneeOf(await startConversation())).toBeNull();
    await setTeam('assign_limit = 10');
    expect((await call('PATCH', `${W()}/members/me`, { token: tokens.a!, body: { away: true } })).status).toBe(200);
    expect(await assigneeOf(await startConversation())).toBeNull();
  });

  it('does nothing for a team that does not assign automatically, or a conversation with no team', async () => {
    await connect('a');
    await setTeam('auto_assign = 0');
    expect(await assigneeOf(await startConversation())).toBeNull();
    await setTeam('auto_assign = 1');
    await env.DB.prepare(`DELETE FROM routing_rules`).run();
    expect(await assigneeOf(await startConversation())).toBeNull();
  });

  it('shares out waiting conversations, oldest first, when a member connects or turns Away off', async () => {
    const [one, two, three] = [await startConversation(), await startConversation(), await startConversation()];
    expect([await assigneeOf(one), await assigneeOf(two), await assigneeOf(three)]).toEqual([null, null, null]);
    await setTeam('assign_limit = 2');
    await connect('a');
    expect([await assigneeOf(one), await assigneeOf(two), await assigneeOf(three)]).toEqual(['mem_a', 'mem_a', null]);
    expect(await env.DB.prepare(`SELECT json_extract(payload_json, '$.automatic') AS reason FROM outbox WHERE aggregate_id = ?1 AND topic = 'conversation.updated'`).bind(one).first('reason')).toBe('waiting');

    // B was Away when they connected, so nothing came to them until they came back.
    await call('PATCH', `${W()}/members/me`, { token: tokens.b!, body: { away: true } });
    await connect('b');
    expect(await assigneeOf(three)).toBeNull();
    expect((await call('PATCH', `${W()}/members/me`, { token: tokens.b!, body: { away: false } })).status).toBe(200);
    expect(await assigneeOf(three)).toBe('mem_b');
  });

  it('shares out a waiting conversation when a member resolves or passes one on and has room again', async () => {
    await setTeam('assign_limit = 1');
    await connect('a');
    const first = await startConversation();
    const waiting = await startConversation();
    expect([await assigneeOf(first), await assigneeOf(waiting)]).toEqual(['mem_a', null]);

    const resolve = async (id: string, version: number) => call('PATCH', `${W()}/conversations/${id}`, { token: tokens.a!, body: { expectedVersion: version, status: 'resolved' } });
    const versionOf = async (id: string) => (await json<{ version: number }>(await call('GET', `${W()}/conversations/${id}`, { token: tokens.a! }))).version;
    // Changing the priority frees nothing.
    expect((await call('PATCH', `${W()}/conversations/${first}`, { token: tokens.a!, body: { expectedVersion: await versionOf(first), priority: 'high' } })).status).toBe(200);
    expect(await assigneeOf(waiting)).toBeNull();
    expect((await resolve(first, await versionOf(first))).status).toBe(200);
    expect(await assigneeOf(waiting)).toBe('mem_a');

    // Put down, given to nobody: it is not handed straight back to A.
    expect((await call('PATCH', `${W()}/conversations/${waiting}`, { token: tokens.a!, body: { expectedVersion: await versionOf(waiting), assignedMemberId: null } })).status).toBe(200);
    expect(await assigneeOf(waiting)).toBeNull();

    // Passed on to C, who is in no team: the oldest one waiting comes to A.
    const mine = await startConversation();
    await env.DB.prepare(`UPDATE conversations SET assigned_member_id = 'mem_a' WHERE id = ?1`).bind(mine).run();
    expect((await call('PATCH', `${W()}/conversations/${mine}`, { token: tokens.lead!, body: { expectedVersion: await versionOf(mine), assignedMemberId: 'mem_c' } })).status).toBe(200);
    expect(await assigneeOf(waiting)).toBe('mem_a');
  });

  it('shares out waiting conversations when a supervisor raises the limit or turns the team on', async () => {
    await setTeam('auto_assign = 0');
    await connect('a');
    const [one, two] = [await startConversation(), await startConversation()];
    const team = (body: unknown) => call('PATCH', `${W()}/teams/team_1`, { token: tokens.lead!, body });
    expect((await team({ autoAssign: true, assignLimit: 1 })).status).toBe(200);
    expect([await assigneeOf(one), await assigneeOf(two)]).toEqual(['mem_a', null]);
    expect((await team({ assignLimit: 2 })).status).toBe(200);
    expect(await assigneeOf(two)).toBe('mem_a');
  });

  it('never takes a conversation someone already has, nor one that is not open', async () => {
    const id = await startConversation();
    await env.DB.prepare(`UPDATE conversations SET assigned_member_id = 'mem_c' WHERE id = ?1`).bind(id).run();
    const db = openDatabase(env.DB);
    const input = { workspaceId: w, conversationId: id, connectedMemberIds: ['mem_a', 'mem_b'], assistantOn: false, reason: 'waiting' as const };
    expect(await autoAssignConversation(db, input)).toBeNull();
    expect(await assigneeOf(id)).toBe('mem_c');
    await env.DB.prepare(`UPDATE conversations SET assigned_member_id = NULL, status = 'resolved' WHERE id = ?1`).bind(id).run();
    expect(await autoAssignConversation(db, input)).toBeNull();
    await env.DB.prepare(`UPDATE conversations SET status = 'open' WHERE id = ?1`).bind(id).run();
    expect(await autoAssignConversation(db, input)).toBe('mem_a');
    // Given once: a repeat finds it taken.
    expect(await autoAssignConversation(db, input)).toBeNull();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM conversation_events WHERE conversation_id = ?1 AND event_type = 'assigned'`).bind(id).first('n')).toBe(1);
  });

  it('waits while the AI assistant is answering, and not when the assistant cannot run', async () => {
    const id = await startConversation();
    await env.DB.prepare(`INSERT INTO assistant_settings (id, workspace_id, website_id, name, enabled, created_at, updated_at) VALUES ('asst_1', ?1, 'site_1', 'Helper', 1, 1, 1)`).bind(w).run();
    const db = openDatabase(env.DB);
    const input = { workspaceId: w, conversationId: id, connectedMemberIds: ['mem_a'], reason: 'start' as const };
    expect(await autoAssignConversation(db, { ...input, assistantOn: true })).toBeNull();
    // Handed over: a person is needed.
    await env.DB.prepare(`UPDATE conversations SET assistant_state = 'handed_over' WHERE id = ?1`).bind(id).run();
    expect(await autoAssignConversation(db, { ...input, assistantOn: true })).toBe('mem_a');
  });

  it('spreads conversations that start together', async () => {
    await connect('a');
    await connect('b');
    const ids = await Promise.all([startConversation(), startConversation(), startConversation(), startConversation()]);
    const given = await Promise.all(ids.map(assigneeOf));
    expect(given.filter((m) => m === 'mem_a')).toHaveLength(2);
    expect(given.filter((m) => m === 'mem_b')).toHaveLength(2);
  });
});

describe('the team settings (ADR-0031 step 3)', () => {
  it('are set by supervisors, checked, and recorded in the audit log when they change', async () => {
    const created = await json<{ id: string; autoAssign: boolean; assignLimit: number }>(await call('POST', `${W()}/teams`, { token: tokens.lead!, body: { name: 'Sales' } }));
    expect(created).toMatchObject({ autoAssign: false, assignLimit: 10 });
    expect((await call('PATCH', `${W()}/teams/${created.id}`, { token: tokens.a!, body: { autoAssign: true } })).status).toBe(403);
    for (const assignLimit of [0, 101, 2.5]) expect((await call('PATCH', `${W()}/teams/${created.id}`, { token: tokens.lead!, body: { assignLimit } })).status).toBe(400);
    const changed = await call('PATCH', `${W()}/teams/${created.id}`, { token: tokens.lead!, body: { autoAssign: true, assignLimit: 3 } });
    expect(await json(changed)).toMatchObject({ autoAssign: true, assignLimit: 3 });
    // The same again, and a rename, change nothing to record.
    await call('PATCH', `${W()}/teams/${created.id}`, { token: tokens.lead!, body: { autoAssign: true, name: 'Sales team' } });
    const audit = await env.DB.prepare(`SELECT actor_id AS actor, target_id AS target, metadata_json AS m FROM audit_log WHERE action = 'team.auto_assign_changed'`).all();
    expect(audit.results).toEqual([{ actor: 'user_lead', target: created.id, m: JSON.stringify({ autoAssign: true, assignLimit: 3 }) }]);
    const listed = await json<{ data: { id: string; autoAssign: boolean }[] }>(await call('GET', `${W()}/teams`, { token: tokens.c! }));
    expect(listed.data.find((t) => t.id === created.id)).toMatchObject({ autoAssign: true, assignLimit: 3 });
  });

  it('give analytics for one team', async () => {
    await startConversation();
    await env.DB.prepare(`DELETE FROM routing_rules`).run();
    await startConversation();
    const all = await json<{ started: number }>(await call('GET', `${W()}/analytics`, { token: tokens.lead! }));
    const team = await json<{ started: number }>(await call('GET', `${W()}/analytics?team=team_1`, { token: tokens.lead! }));
    expect([all.started, team.started]).toEqual([2, 1]);
  });
});

describe('pushes (ADR-0031 step 3)', () => {
  it('send no "assigned to you" for a conversation given as it starts or is handed over, and send one for one that waited', async () => {
    const queued: { type: string; payload: Record<string, unknown> }[] = [];
    const queue = { send: async (job: (typeof queued)[number]) => void queued.push(job) } as unknown as Queue;
    const relayEnv = { ...env, NOTIFICATIONS_QUEUE: queue, RELAY_URL: 'https://relay.example.org', RELAY_ID: 'managed', RELAY_BUNDLE_IDS: 'org.example.app', RELAY_SIGNING_KEY: JSON.stringify({ active: await generateSerializedKey('k1') }) } as unknown as Env;
    const row = (automatic: string) => ({
      id: `outbox_${automatic}`,
      workspaceId: w,
      topic: 'conversation.updated',
      aggregateId: 'conv_1',
      payloadJson: JSON.stringify({ conversationId: 'conv_1', assignedTo: 'mem_a', actorId: null, automatic }),
      createdAt: 1,
      attempts: 0,
    });
    for (const reason of ['start', 'handover']) await pushJobsFor(relayEnv, row(reason) as never);
    expect(queued).toEqual([]);
    await pushJobsFor(relayEnv, row('waiting') as never);
    expect(queued.map((job) => job.payload)).toEqual([{ kind: 'assigned', conversationId: 'conv_1', memberId: 'mem_a', actorId: null, eventId: 'outbox_waiting' }]);
  });
});

