import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';

const testEnv = env;
const ORIGIN = 'https://example.com';
const PASSWORD = 'correct horse battery';

let hash = '';
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

let counter = 0;
const ip = () => `198.51.100.${++counter % 250}-${counter}`;

const call = (method: string, path: string, token?: string, body?: unknown) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': ip(),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    testEnv,
    createExecutionContext(),
  );

async function signIn(email: string, password = PASSWORD): Promise<string> {
  const response = await call('POST', '/api/v1/auth/login', undefined, { email, password, clientType: 'mobile' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

const tokens: Record<string, string> = {};
const W1 = '/api/v1/workspaces/work_1';
const W2 = '/api/v1/workspaces/work_2';

beforeEach(async () => {
  await env.DB.batch(['routing_rules', 'team_members', 'teams', 'audit_log', 'websites', 'workspace_members', 'auth_sessions', 'auth_tokens', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  const users = ['supervisor', 'agent', 'teammate', 'outsider'];
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 2, 2)`),
    ...users.map((u) => env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)`).bind(`user_${u}`, `${u}@example.com`, u, hash)),
    env.DB.prepare(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES
       ('mem_supervisor', 'work_1', 'user_supervisor', 'supervisor', 'active', 1, 1), ('mem_agent', 'work_1', 'user_agent', 'agent', 'active', 1, 1),
       ('mem_teammate', 'work_1', 'user_teammate', 'agent', 'active', 1, 1), ('mem_outsider', 'work_2', 'user_outsider', 'supervisor', 'active', 1, 1)`,
    ),
  ]);
  for (const u of users) tokens[u] = await signIn(`${u}@example.com`);
});

describe('access', () => {
  it('requires a token on every workspace route', async () => {
    for (const [method, path] of [['GET', W1], ['GET', `${W1}/members`], ['GET', `${W1}/websites`]] as const) {
      expect((await call(method, path)).status).toBe(401);
    }
  });

  it('answers a non-member exactly as for a workspace that does not exist', async () => {
    const other = await call('GET', W1, tokens.outsider);
    const missing = await call('GET', '/api/v1/workspaces/work_missing', tokens.outsider);
    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    const strip = async (r: Response) => {
      const body = (await r.json()) as Record<string, unknown>;
      delete body.requestId;
      return body;
    };
    expect(await strip(other)).toEqual(await strip(missing));
  });

  it('stops a suspended member at once', async () => {
    expect((await call('GET', W1, tokens.agent)).status).toBe(200);
    await env.DB.prepare(`UPDATE workspace_members SET status = 'suspended' WHERE id = 'mem_agent'`).run();
    expect((await call('GET', W1, tokens.agent)).status).toBe(404);
  });
});

describe('workspaces', () => {
  it('shows a member their workspace, and has no way to change it from inside', async () => {
    expect(await (await call('GET', W1, tokens.agent)).json()).toMatchObject({ id: 'work_1', name: 'One' });
    expect((await call('PATCH', W1, tokens.supervisor, { name: 'x' })).status).toBe(404);
  });
});

describe('members', () => {
  it('lists this workspace only, with pagination', async () => {
    const first = (await (await call('GET', `${W1}/members?limit=2`, tokens.agent)).json()) as { data: { id: string }[]; nextCursor: string };
    expect(first.data).toHaveLength(2);
    const second = (await (await call('GET', `${W1}/members?limit=2&cursor=${first.nextCursor}`, tokens.agent)).json()) as { data: { id: string }[]; nextCursor: null };
    expect(second.nextCursor).toBeNull();
    const ids = [...first.data, ...second.data].map((m) => m.id).sort();
    expect(ids).toEqual(['mem_agent', 'mem_supervisor', 'mem_teammate']);
  });

  it('lets a member set themselves away, and nobody else', async () => {
    const away = async () => ((await (await call('GET', `${W1}/members`, tokens.supervisor)).json()) as { data: { id: string; away: boolean }[] }).data.filter((m) => m.away).map((m) => m.id);
    expect(await away()).toEqual([]);
    const changed = await call('PATCH', `${W1}/members/me`, tokens.agent, { away: true });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ id: 'mem_agent', away: true });
    expect(await away()).toEqual(['mem_agent']);
    await call('PATCH', `${W1}/members/me`, tokens.agent, { away: false });
    expect(await away()).toEqual([]);
    // No member ID in the address, so there is nobody else to name. Other fields are refused.
    expect((await call('PATCH', `${W1}/members/me`, tokens.agent, { away: true, role: 'owner' })).status).toBe(400);
    expect((await call('PATCH', `${W1}/members/me`, tokens.outsider, { away: true })).status).toBe(404);
    expect((await call('PATCH', `${W1}/members/me`, undefined, { away: true })).status).toBe(401);
  });
});

describe('websites', () => {
  it('lists them to any member, and to nobody else', async () => {
    await env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES ('site_1', 'work_1', 'Main', 'key_1', '["https://example.org"]', 1, 1)`).run();
    const list = (await (await call('GET', `${W1}/websites`, tokens.agent)).json()) as { data: { id: string; allowedOrigins: string[] }[] };
    expect(list.data).toEqual([expect.objectContaining({ id: 'site_1', allowedOrigins: ['https://example.org'] })]);
    expect((await call('GET', `${W1}/websites`, tokens.outsider)).status).toBe(404);
    expect(((await (await call('GET', `${W2}/websites`, tokens.outsider)).json()) as { data: unknown[] }).data).toEqual([]);
  });
});

describe('saved replies', () => {
  const path = `${W1}/saved-replies`;
  type Saved = { id: string; title: string; content: string };
  const list = async (token = tokens.agent) => ((await (await call('GET', path, token)).json()) as { data: Saved[] }).data;

  it('are read by every member and written by supervisors', async () => {
    expect((await call('POST', path, tokens.agent, { title: 'Hello', content: 'Hi' })).status).toBe(403);
    const created = await call('POST', path, tokens.supervisor, { title: 'Shipping', content: '  We ship in two days.  ' });
    expect(created.status).toBe(201);
    const saved = (await created.json()) as Saved;
    expect(saved).toMatchObject({ title: 'Shipping', content: 'We ship in two days.' });
    expect(await list()).toMatchObject([{ id: saved.id, title: 'Shipping' }]);
    expect((await call('PATCH', `${path}/${saved.id}`, tokens.agent, { content: 'x' })).status).toBe(403);
    expect((await call('DELETE', `${path}/${saved.id}`, tokens.agent)).status).toBe(403);
    expect(await (await call('PATCH', `${path}/${saved.id}`, tokens.supervisor, { content: 'We ship tomorrow.' })).json()).toMatchObject({ title: 'Shipping', content: 'We ship tomorrow.' });
    expect((await call('DELETE', `${path}/${saved.id}`, tokens.supervisor)).status).toBe(204);
    expect((await call('DELETE', `${path}/${saved.id}`, tokens.supervisor)).status).toBe(404);
    expect(await list()).toEqual([]);
  });

  it('keep titles apart whatever their case, in order, and refuse an empty one', async () => {
    for (const title of ['Refund', 'Address']) expect((await call('POST', path, tokens.supervisor, { title, content: 'x' })).status).toBe(201);
    const again = await call('POST', path, tokens.supervisor, { title: 'refund', content: 'y' });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe('saved_reply_exists');
    const rows = await list();
    expect(rows.map((r) => r.title)).toEqual(['Address', 'Refund']);
    expect((await call('PATCH', `${path}/${rows[0]!.id}`, tokens.supervisor, { title: 'REFUND' })).status).toBe(409);
    expect((await call('POST', path, tokens.supervisor, { title: 'Empty', content: '   ' })).status).toBe(400);
    expect((await call('PATCH', `${path}/${rows[0]!.id}`, tokens.supervisor, {})).status).toBe(400);
  });

  it('stop at 200 for a workspace', async () => {
    await env.DB.batch(Array.from({ length: 200 }, (_, i) => env.DB.prepare(`INSERT INTO saved_replies (id, workspace_id, title, content, created_at, updated_at) VALUES (?1, 'work_1', ?2, 'x', 1, 1)`).bind(`srep_${i}`, `Title ${i}`)));
    const full = await call('POST', path, tokens.supervisor, { title: 'One more', content: 'x' });
    expect(full.status).toBe(409);
    expect(((await full.json()) as { code: string }).code).toBe('too_many_saved_replies');
  });
});

describe('teams (ADR-0031)', () => {
  const path = `${W1}/teams`;
  type Team = { id: string; name: string; memberIds: string[] };
  const list = async (token = tokens.agent) => ((await (await call('GET', path, token)).json()) as { data: Team[] }).data;
  const code = async (response: Response) => ((await response.json()) as { code: string }).code;

  it('are read by every member and written by supervisors', async () => {
    expect((await call('POST', path, tokens.agent, { name: 'Sales' })).status).toBe(403);
    const created = await call('POST', path, tokens.supervisor, { name: '  Sales ', memberIds: ['mem_teammate', 'mem_agent', 'mem_agent'] });
    expect(created.status).toBe(201);
    const team = (await created.json()) as Team;
    expect(team).toMatchObject({ name: 'Sales', memberIds: ['mem_agent', 'mem_teammate'] });
    expect(await list()).toMatchObject([{ id: team.id, name: 'Sales', memberIds: ['mem_agent', 'mem_teammate'] }]);
    expect((await call('PATCH', `${path}/${team.id}`, tokens.agent, { name: 'x' })).status).toBe(403);
    expect((await call('DELETE', `${path}/${team.id}`, tokens.agent)).status).toBe(403);
    expect(await (await call('PATCH', `${path}/${team.id}`, tokens.supervisor, { memberIds: ['mem_teammate', 'mem_supervisor'] })).json()).toMatchObject({ name: 'Sales', memberIds: ['mem_supervisor', 'mem_teammate'] });
    expect(await (await call('PATCH', `${path}/${team.id}`, tokens.supervisor, { name: 'Sales EU' })).json()).toMatchObject({ name: 'Sales EU', memberIds: ['mem_supervisor', 'mem_teammate'] });
    expect(await (await call('PATCH', `${path}/${team.id}`, tokens.supervisor, { memberIds: [] })).json()).toMatchObject({ memberIds: [] });
    expect((await call('DELETE', `${path}/${team.id}`, tokens.supervisor)).status).toBe(204);
    expect((await call('DELETE', `${path}/${team.id}`, tokens.supervisor)).status).toBe(404);
    expect((await call('PATCH', `${path}/${team.id}`, tokens.supervisor, { name: 'Gone' })).status).toBe(404);
    expect(await list()).toEqual([]);
  });

  it('keep names apart whatever their case, in order, and refuse an empty one', async () => {
    for (const name of ['Support', 'Billing']) expect((await call('POST', path, tokens.supervisor, { name })).status).toBe(201);
    const again = await call('POST', path, tokens.supervisor, { name: 'support' });
    expect(again.status).toBe(409);
    expect(await code(again)).toBe('team_exists');
    const rows = await list();
    expect(rows.map((r) => r.name)).toEqual(['Billing', 'Support']);
    expect((await call('PATCH', `${path}/${rows[0]!.id}`, tokens.supervisor, { name: 'SUPPORT' })).status).toBe(409);
    expect((await call('POST', path, tokens.supervisor, { name: '   ' })).status).toBe(400);
    expect((await call('PATCH', `${path}/${rows[0]!.id}`, tokens.supervisor, {})).status).toBe(400);
  });

  it('take only members of the same workspace who were not removed, and change nothing otherwise', async () => {
    await env.DB.prepare(`UPDATE workspace_members SET status = 'suspended', removed_at = 5 WHERE id = 'mem_teammate'`).run();
    for (const memberIds of [['mem_outsider'], ['mem_teammate'], ['mem_agent', 'mem_nobody']]) {
      const refused = await call('POST', path, tokens.supervisor, { name: 'Sales', memberIds });
      expect(refused.status).toBe(400);
      expect(await code(refused)).toBe('invalid_member');
    }
    expect(await list()).toEqual([]);
    const team = (await (await call('POST', path, tokens.supervisor, { name: 'Sales', memberIds: ['mem_agent'] })).json()) as Team;
    expect((await call('PATCH', `${path}/${team.id}`, tokens.supervisor, { memberIds: ['mem_outsider'] })).status).toBe(400);
    expect(await list()).toMatchObject([{ memberIds: ['mem_agent'] }]);
    // Suspended, but not removed, a member stays in a team.
    await env.DB.prepare(`UPDATE workspace_members SET status = 'suspended' WHERE id = 'mem_agent'`).run();
    expect((await call('PATCH', `${path}/${team.id}`, tokens.supervisor, { name: 'Sales EU', memberIds: ['mem_agent'] })).status).toBe(200);
  });

  it('are not seen or changed from another workspace', async () => {
    const team = (await (await call('POST', path, tokens.supervisor, { name: 'Sales' })).json()) as Team;
    expect(((await (await call('GET', `${W2}/teams`, tokens.outsider)).json()) as { data: Team[] }).data).toEqual([]);
    expect((await call('PATCH', `${W2}/teams/${team.id}`, tokens.outsider, { name: 'Mine' })).status).toBe(404);
    expect((await call('DELETE', `${W2}/teams/${team.id}`, tokens.outsider)).status).toBe(404);
    expect((await call('GET', path, tokens.outsider)).status).toBe(404);
    expect(await list()).toMatchObject([{ name: 'Sales' }]);
  });

  it('stop at 50 for a workspace', async () => {
    await env.DB.batch(Array.from({ length: 50 }, (_, i) => env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES (?1, 'work_1', ?2, 1, 1)`).bind(`team_${i}`, `Team ${i}`)));
    const full = await call('POST', path, tokens.supervisor, { name: 'One more', memberIds: ['mem_agent'] });
    expect(full.status).toBe(409);
    expect(await code(full)).toBe('too_many_teams');
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM team_members`).first<{ n: number }>())!.n).toBe(0);
  });
});

describe('routing rules (ADR-0031 step 2)', () => {
  const path = `${W1}/routing-rules`;
  type Rule = { id: string; websiteId: string | null; channel: string | null; language: string | null; teamId: string };
  const list = async (token = tokens.agent) => ((await (await call('GET', path, token)).json()) as { data: Rule[] }).data;
  const code = async (response: Response) => ((await response.json()) as { code: string }).code;
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO teams (id, workspace_id, name, created_at, updated_at) VALUES ('team_a', 'work_1', 'Sales', 1, 1), ('team_b', 'work_1', 'Support', 1, 1), ('team_x', 'work_2', 'Theirs', 1, 1)`),
      env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('site_1', 'work_1', 'Shop', 'key_1', 1, 1), ('site_x', 'work_2', 'Theirs', 'key_x', 1, 1)`),
    ]);
  });

  it('are read by every member and replaced whole, in order, by supervisors', async () => {
    expect(await list()).toEqual([]);
    const rules = [
      { websiteId: 'site_1', channel: 'web', language: 'PT-br', teamId: 'team_b' },
      { teamId: 'team_a' },
    ];
    expect((await call('PUT', path, tokens.agent, { rules })).status).toBe(403);
    const saved = await call('PUT', path, tokens.supervisor, { rules });
    expect(saved.status).toBe(200);
    const expected = [
      { websiteId: 'site_1', channel: 'web', language: 'pt-BR', teamId: 'team_b' },
      { websiteId: null, channel: null, language: null, teamId: 'team_a' },
    ];
    expect(((await saved.json()) as { data: Rule[] }).data).toMatchObject(expected);
    expect(await list()).toMatchObject(expected);
    expect((await call('PUT', path, tokens.supervisor, { rules: [{ teamId: 'team_a' }, { channel: 'email', teamId: 'team_b' }] })).status).toBe(200);
    expect((await list()).map((r) => r.teamId)).toEqual(['team_a', 'team_b']);
    expect((await call('PUT', path, tokens.supervisor, { rules: [] })).status).toBe(200);
    expect(await list()).toEqual([]);
  });

  it('refuse another workspace’s team or website, a bad channel or language, and more than 50, changing nothing', async () => {
    await call('PUT', path, tokens.supervisor, { rules: [{ teamId: 'team_a' }] });
    for (const rule of [{ teamId: 'team_x' }, { teamId: 'team_none' }, { websiteId: 'site_x', teamId: 'team_a' }]) {
      const refused = await call('PUT', path, tokens.supervisor, { rules: [{ teamId: 'team_b' }, rule] });
      expect(refused.status).toBe(400);
      expect(await code(refused)).toBe('invalid_rule');
    }
    for (const rule of [{ channel: 'sms', teamId: 'team_a' }, { language: 'not a tag', teamId: 'team_a' }, { teamId: 'team_a', extra: 1 }]) {
      expect((await call('PUT', path, tokens.supervisor, { rules: [rule] })).status).toBe(400);
    }
    expect((await call('PUT', path, tokens.supervisor, { rules: Array.from({ length: 51 }, () => ({ teamId: 'team_a' })) })).status).toBe(400);
    expect(await list()).toMatchObject([{ teamId: 'team_a' }]);
  });

  it('go with their team or website when it is deleted', async () => {
    await call('PUT', path, tokens.supervisor, { rules: [{ teamId: 'team_a' }, { websiteId: 'site_1', teamId: 'team_b' }, { teamId: 'team_b' }] });
    expect((await call('DELETE', `${W1}/teams/team_a`, tokens.supervisor)).status).toBe(204);
    expect(await list()).toMatchObject([{ websiteId: 'site_1', teamId: 'team_b' }, { websiteId: null, teamId: 'team_b' }]);
    await env.DB.prepare(`DELETE FROM websites WHERE id = 'site_1'`).run();
    expect(await list()).toMatchObject([{ websiteId: null, teamId: 'team_b' }]);
  });

  it('are not seen or changed from another workspace', async () => {
    await call('PUT', path, tokens.supervisor, { rules: [{ teamId: 'team_a' }] });
    expect((await call('GET', path, tokens.outsider)).status).toBe(404);
    expect((await call('PUT', path, tokens.outsider, { rules: [] })).status).toBe(404);
    expect(((await (await call('GET', `${W2}/routing-rules`, tokens.outsider)).json()) as { data: Rule[] }).data).toEqual([]);
    // Their own list cannot name this workspace's team.
    expect((await call('PUT', `${W2}/routing-rules`, tokens.outsider, { rules: [{ teamId: 'team_a' }] })).status).toBe(400);
    expect(await list()).toMatchObject([{ teamId: 'team_a' }]);
  });
});

