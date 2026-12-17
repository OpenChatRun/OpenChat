/** Slack (ADR-0039 step 2): Add to Slack, channels, Disconnect, and posting conversations one way, with Slack stubbed. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import { SLACK_BOT_SCOPES } from '@openchat/core';
import type { JobEnvelope } from '@openchat/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { runSlackSyncJob, SLACK_SYNC_JOB, SlackBusy } from '../src/slack';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const TOKEN = 'xoxb-test-bot-token-1234';

const jobs: JobEnvelope[] = [];
const testEnv = {
  ...env,
  DATA_ENCRYPTION_KEY: JSON.stringify({ active: generateDataKey(1) }),
  SLACK_CLIENT_ID: '111.222',
  SLACK_CLIENT_SECRET: 'slack-client-secret',
  SLACK_SIGNING_SECRET: 'slack-signing-secret',
  JOBS_QUEUE: { send: async (job: JobEnvelope) => void jobs.push(job), sendBatch: async (messages: { body: JobEnvelope }[]) => void jobs.push(...messages.map((m) => m.body)) },
  EMAIL_QUEUE: { send: async () => undefined, sendBatch: async () => undefined },
} as unknown as Env;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string; env?: Env; cookie?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        'cf-connecting-ip': `198.51.100.${++counter % 250}`,
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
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

/** Slack, as far as OpenChat uses it. `refuse` answers the next calls of a method with an error, or a 429. */
interface SlackCall { method: string; params: Record<string, string>; token: string | null }
const slackCalls: SlackCall[] = [];
const refuse: Record<string, (string | 429)[]> = {};
let ts = 1000;
function stubSlack() {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://slack.com') throw new Error(`unexpected fetch to ${url.origin}`);
    const method = url.pathname.replace('/api/', '');
    const params = Object.fromEntries(new URLSearchParams(String(init?.body)));
    const auth = new Headers(init?.headers).get('authorization');
    slackCalls.push({ method, params, token: auth?.replace('Bearer ', '') ?? null });
    const refusal = refuse[method]?.shift();
    if (refusal === 429) return new Response('', { status: 429, headers: { 'retry-after': '7' } });
    if (refusal) return Response.json({ ok: false, error: refusal });
    switch (method) {
      case 'oauth.v2.access':
        return Response.json({ ok: true, token_type: 'bot', access_token: TOKEN, bot_user_id: 'UBOT', team: { id: 'T1', name: 'Acme' } });
      case 'conversations.list':
        return params.cursor
          ? Response.json({ ok: true, channels: [{ id: 'C2', name: 'alpha' }], response_metadata: { next_cursor: '' } })
          : Response.json({ ok: true, channels: [{ id: 'C1', name: 'support' }], response_metadata: { next_cursor: 'next' } });
      case 'conversations.join':
        return Response.json({ ok: true, channel: { id: params.channel, name: params.channel === 'C1' ? 'support' : 'alpha' } });
      case 'chat.postMessage':
        return Response.json({ ok: true, ts: `${++ts}.000100`, channel: params.channel });
      case 'auth.revoke':
        return Response.json({ ok: true, revoked: true });
      default:
        return Response.json({ ok: false, error: 'unknown_method' });
    }
  });
}

let boss = '';
let agent = '';

async function connect(): Promise<void> {
  const started = await call('POST', `${W}/slack/connect`, { token: boss });
  const { url } = await json<{ url: string }>(started);
  const state = new URL(url).searchParams.get('state')!;
  const back = await call('GET', `/api/v1/slack/oauth/callback?code=c0de&state=${encodeURIComponent(state)}`, { cookie: `__Host-oc_slack=${state}` });
  expect(back.headers.get('location')).toBe('/integrations?slack=connected');
}

async function startConversation(content: string) {
  const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', { body: { websiteKey: 'key_shop' }, origin: SITE }));
  const conversation = await json<{ id: string }>(await call('POST', '/api/v1/widget/conversations', { token: session.accessToken, origin: SITE, body: { clientMessageId: `sl-${++counter}-first`, content } }));
  return conversation.id;
}
const syncJobs = () => jobs.filter((j) => j.type === SLACK_SYNC_JOB);
const posts = () => slackCalls.filter((c) => c.method === 'chat.postMessage');

beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch(
    ['slack_threads', 'slack_channels', 'slack_connections', 'slack_oauth_states', 'api_keys', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_s', 'boss@example.com', 'Sam Boss', ?1, 1, 1), ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1), ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_shop', 'work_1', 'Shop', 'key_shop', ?1, '{}', 1, 1), ('site_two', 'work_2', 'Theirs', 'key_two', ?1, '{}', 1, 1)`,
    ).bind(JSON.stringify([SITE])),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
});

beforeEach(async () => {
  await env.DB.batch(['slack_threads', 'slack_channels', 'slack_connections', 'slack_oauth_states'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  jobs.length = 0;
  slackCalls.length = 0;
  for (const key of Object.keys(refuse)) delete refuse[key];
  stubSlack();
});
afterEach(() => vi.unstubAllGlobals());

describe('connecting', () => {
  it('is for supervisors, never an API key, and unavailable without the app', async () => {
    expect((await call('GET', `${W}/slack`, { token: agent })).status).toBe(403);
    expect((await call('POST', `${W}/slack/connect`, { token: agent })).status).toBe(403);
    const key = (await json<{ key: string }>(await call('POST', `${W}/api-keys`, { token: boss, body: { name: 'Script', scope: 'write' } }))).key;
    for (const [method, path] of [['GET', `${W}/slack`], ['POST', `${W}/slack/connect`], ['DELETE', `${W}/slack`]] as const) {
      const response = await call(method, path, { token: key });
      expect([response.status, (await json(response)).code]).toEqual([403, 'api_key_not_allowed']);
    }
    const off = { ...testEnv, SLACK_CLIENT_SECRET: undefined } as unknown as Env;
    expect(await json(await call('GET', `${W}/slack`, { token: boss, env: off }))).toEqual({ available: false, connection: null });
    expect((await call('POST', `${W}/slack/connect`, { token: boss, env: off })).status).toBe(404);
    expect(await json(await call('GET', `${W}/slack`, { token: boss }))).toEqual({ available: true, connection: null });
  });

  it('sends the supervisor to Slack with the scopes and a state for this browser', async () => {
    const started = await call('POST', `${W}/slack/connect`, { token: boss });
    const url = new URL((await json<{ url: string }>(started)).url);
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('client_id')).toBe('111.222');
    expect(url.searchParams.get('scope')!.split(',')).toEqual([...SLACK_BOT_SCOPES]);
    expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/v1/slack/oauth/callback`);
    const state = url.searchParams.get('state')!;
    expect(started.headers.get('set-cookie')).toContain(`__Host-oc_slack=${state}`);
    // Only its hash is kept.
    expect(JSON.stringify(await env.DB.prepare(`SELECT * FROM slack_oauth_states`).all())).not.toContain(state);
  });

  it('connects once per state, keeps the token sealed, and audits it', async () => {
    const { url } = await json<{ url: string }>(await call('POST', `${W}/slack/connect`, { token: boss }));
    const state = new URL(url).searchParams.get('state')!;
    const back = (cookie?: string, s = state) => call('GET', `/api/v1/slack/oauth/callback?code=c0de&state=${encodeURIComponent(s)}`, cookie ? { cookie } : {});
    // Another browser, without the cookie, or a state nobody made: refused, and the state is not used up.
    expect((await back()).headers.get('location')).toBe('/integrations?slack=failed');
    expect((await back(`__Host-oc_slack=forged`, 'forged')).headers.get('location')).toBe('/integrations?slack=expired');
    expect((await back(`__Host-oc_slack=${state}`)).headers.get('location')).toBe('/integrations?slack=connected');
    expect((await back(`__Host-oc_slack=${state}`)).headers.get('location')).toBe('/integrations?slack=expired');
    const exchange = slackCalls.find((c) => c.method === 'oauth.v2.access')!;
    expect(exchange.params).toMatchObject({ client_id: '111.222', client_secret: 'slack-client-secret', code: 'c0de', redirect_uri: `${ORIGIN}/api/v1/slack/oauth/callback` });
    expect(slackCalls.filter((c) => c.method === 'oauth.v2.access')).toHaveLength(1);
    expect(JSON.stringify(await env.DB.prepare(`SELECT * FROM slack_connections`).all())).not.toContain(TOKEN);
    const got = await json<{ connection: { teamName: string; channels: unknown[] } }>(await call('GET', `${W}/slack`, { token: boss }));
    expect(got.connection).toMatchObject({ teamName: 'Acme', channels: [] });
    expect(JSON.stringify(got)).not.toContain(TOKEN);
    expect((await env.DB.prepare(`SELECT actor_id AS actor FROM audit_log WHERE action = 'slack.connected'`).first<{ actor: string }>())?.actor).toBe('user_s');
  });

  it('says cancelled when the supervisor says no in Slack, and refuses a state that is out of time', async () => {
    const { url } = await json<{ url: string }>(await call('POST', `${W}/slack/connect`, { token: boss }));
    const state = new URL(url).searchParams.get('state')!;
    expect((await call('GET', `/api/v1/slack/oauth/callback?error=access_denied&state=${state}`, { cookie: `__Host-oc_slack=${state}` })).headers.get('location')).toBe('/integrations?slack=cancelled');
    const late = await json<{ url: string }>(await call('POST', `${W}/slack/connect`, { token: boss }));
    const lateState = new URL(late.url).searchParams.get('state')!;
    await env.DB.prepare(`UPDATE slack_oauth_states SET expires_at = 1`).run();
    expect((await call('GET', `/api/v1/slack/oauth/callback?code=x&state=${lateState}`, { cookie: `__Host-oc_slack=${lateState}` })).headers.get('location')).toBe('/integrations?slack=expired');
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_connections`).first('n')).toBe(0);
  });

  it('lists public channels, joins the one chosen, and disconnects', async () => {
    await connect();
    const channels = await json<{ data: { id: string; name: string }[] }>(await call('GET', `${W}/slack/channels`, { token: boss }));
    expect(channels.data).toEqual([{ id: 'C2', name: 'alpha' }, { id: 'C1', name: 'support' }]);
    expect(slackCalls.find((c) => c.method === 'conversations.list')).toMatchObject({ params: { types: 'public_channel', exclude_archived: 'true' }, token: TOKEN });
    const set = await call('PUT', `${W}/slack/websites/site_shop`, { token: boss, body: { channelId: 'C1' } });
    expect((await json<{ connection: { channels: unknown[] } }>(set)).connection.channels).toEqual([{ websiteId: 'site_shop', channelId: 'C1', channelName: 'support' }]);
    expect(slackCalls.find((c) => c.method === 'conversations.join')?.params.channel).toBe('C1');
    // Another workspace's website is not found.
    expect((await call('PUT', `${W}/slack/websites/site_two`, { token: boss, body: { channelId: 'C1' } })).status).toBe(404);
    refuse['conversations.join'] = ['is_archived'];
    expect((await json(await call('PUT', `${W}/slack/websites/site_shop`, { token: boss, body: { channelId: 'C9' } }))).code).toBe('slack_channel_unusable');
    expect((await json<{ connection: { channels: unknown[] } }>(await call('PUT', `${W}/slack/websites/site_shop`, { token: boss, body: { channelId: null } }))).connection.channels).toEqual([]);
    expect((await call('DELETE', `${W}/slack`, { token: boss })).status).toBe(204);
    expect(slackCalls.find((c) => c.method === 'auth.revoke')?.token).toBe(TOKEN);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_connections`).first('n')).toBe(0);
    const actions = (await env.DB.prepare(`SELECT action FROM audit_log WHERE action LIKE 'slack.%' ORDER BY created_at, rowid`).all<{ action: string }>()).results.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['slack.connected', 'slack.channel_set', 'slack.channel_cleared', 'slack.disconnected']));
  });
});

describe('posting', () => {
  async function connectedWithChannel() {
    await connect();
    await call('PUT', `${W}/slack/websites/site_shop`, { token: boss, body: { channelId: 'C1' } });
    slackCalls.length = 0;
  }
  const runAll = async () => {
    for (const job of syncJobs()) await runSlackSyncJob(job, testEnv);
  };

  it('queues nothing for a website without a channel', async () => {
    await connect();
    await startConversation('Hello');
    expect(syncJobs()).toHaveLength(0);
  });

  it('posts the conversation, then its replies and notes in its thread, in order and once however often it runs', async () => {
    await connectedWithChannel();
    const id = await startConversation('Hi <!channel> & <https://evil.example|click>');
    await call('POST', `${W}/conversations/${id}/messages`, { token: boss, body: { clientMessageId: `reply-${++counter}-slack`, type: 'text', content: 'Happy to help' } });
    await call('POST', `${W}/conversations/${id}/messages`, { token: boss, body: { clientMessageId: `note-${++counter}-slack`, type: 'internal_note', content: 'VIP customer' } });
    expect(syncJobs().length).toBeGreaterThanOrEqual(3);
    await runAll();
    await runAll();
    const sent = posts();
    expect(sent).toHaveLength(3);
    const [parent, reply, note] = sent as [SlackCall, SlackCall, SlackCall];
    expect(parent.params.channel).toBe('C1');
    expect(parent.params.thread_ts).toBeUndefined();
    expect(parent.params.text).toContain('Hi &lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;');
    expect(parent.params.text).not.toContain('<!channel>');
    expect(parent.params.blocks).toContain(`${ORIGIN}/inbox/${id}`);
    const threadTs = (await env.DB.prepare(`SELECT thread_ts FROM slack_threads WHERE conversation_id = ?1`).bind(id).first<string>('thread_ts'))!;
    expect(reply.params).toMatchObject({ channel: 'C1', thread_ts: threadTs });
    expect(reply.params.text).toBe('*Sam Boss*\nHappy to help');
    expect(note.params.text).toBe('*🔒 Note · Sam Boss*\nVIP customer');
    expect(await env.DB.prepare(`SELECT lease_until FROM slack_threads WHERE conversation_id = ?1`).bind(id).first('lease_until')).toBeNull();
  });

  it('waits while another job posts the conversation', async () => {
    await connectedWithChannel();
    const id = await startConversation('Hello');
    await env.DB.prepare(`INSERT INTO slack_threads (workspace_id, conversation_id, channel_id, lease_until, created_at) VALUES ('work_1', ?1, 'C1', ?2, 1)`).bind(id, Date.now() + 60_000).run();
    await expect(runSlackSyncJob(syncJobs()[0]!, testEnv)).rejects.toBeInstanceOf(SlackBusy);
    expect(posts()).toHaveLength(0);
  });

  it('comes back when Slack says, and posts nothing twice', async () => {
    await connectedWithChannel();
    await startConversation('Hello');
    refuse['chat.postMessage'] = [429];
    const error = await runSlackSyncJob(syncJobs()[0]!, testEnv).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SlackBusy);
    expect((error as SlackBusy).retryAfterSeconds).toBe(7);
    await runAll();
    expect(posts().filter((p) => !p.params.thread_ts)).toHaveLength(2);
    // The first was refused; one parent message reached the channel.
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_threads WHERE thread_ts IS NOT NULL`).first('n')).toBe(1);
  });

  it('forgets the connection when Slack says the token was revoked', async () => {
    await connectedWithChannel();
    await startConversation('Hello');
    refuse['chat.postMessage'] = ['token_revoked'];
    await runSlackSyncJob(syncJobs()[0]!, testEnv);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_connections`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_channels`).first('n')).toBe(0);
  });

  it('stops quietly when removed from the channel', async () => {
    await connectedWithChannel();
    await startConversation('Hello');
    refuse['chat.postMessage'] = ['not_in_channel'];
    await runSlackSyncJob(syncJobs()[0]!, testEnv);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_connections`).first('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT lease_until FROM slack_threads`).first('lease_until')).toBeNull();
  });
});
