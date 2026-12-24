/** Slack (ADR-0039): Add to Slack, channels, Disconnect, posting conversations, and answering from Slack, with Slack stubbed. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { generateDataKey, hashPassword } from '@openchat/auth';
import { SLACK_BOT_SCOPES } from '@openchat/core';
import type { JobEnvelope } from '@openchat/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { runSlackSyncJob, SLACK_SYNC_JOB, SlackBusy } from '../src/slack';
import { runSlackEventJob, SLACK_EVENT_JOB, SLACK_WORDS } from '../src/slack-events';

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
/** Slack's people, by their Slack user ID, and their email addresses there. */
const SLACK_PEOPLE: Record<string, string> = { U_BOSS: 'BOSS@example.com', U_AGENT: 'agent@example.com', U_NOBODY: 'nobody@example.com', U_GONE: 'gone@example.com' };
const refuse: Record<string, (string | 429)[]> = {};
let ts = 1000;
/** What Slack says of a person, where it differs. */
let slackUser: Record<string, unknown> = {};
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
      case 'chat.postEphemeral':
        return Response.json({ ok: true, message_ts: `${++ts}.000200` });
      case 'users.info': {
        const email = SLACK_PEOPLE[params.user ?? ''];
        return email === undefined ? Response.json({ ok: false, error: 'user_not_found' }) : Response.json({ ok: true, user: { id: params.user, team_id: 'T1', deleted: false, is_bot: false, is_email_confirmed: true, profile: { email }, ...slackUser } });
      }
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
    ['slack_events', 'slack_threads', 'slack_channels', 'slack_connections', 'slack_oauth_states', 'api_keys', 'outbox', 'audit_log', 'conversation_read_cursors', 'conversation_events', 'messages', 'conversations', 'visitors', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_s', 'boss@example.com', 'Sam Boss', ?1, 1, 1), ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, disabled_at, created_at, updated_at) VALUES ('user_d', 'gone@example.com', 'Gone', ?1, 1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1), ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1), ('mem_d', 'work_1', 'user_d', 'agent', 'active', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_shop', 'work_1', 'Shop', 'key_shop', ?1, '{}', 1, 1), ('site_two', 'work_2', 'Theirs', 'key_two', ?1, '{}', 1, 1)`,
    ).bind(JSON.stringify([SITE])),
  ]);
  const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken;
  boss = await login('boss@example.com');
  agent = await login('agent@example.com');
});

beforeEach(async () => {
  await env.DB.batch(['slack_events', 'slack_threads', 'slack_channels', 'slack_connections', 'slack_oauth_states'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  jobs.length = 0;
  slackCalls.length = 0;
  slackUser = {};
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

// ---------- Step 3: answering from Slack ----------

async function sign(body: string, timestamp: string, secret = 'slack-signing-secret') {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${timestamp}:${body}`));
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** A request as Slack makes it: signed, now, unless told otherwise. */
async function fromSlack(path: string, body: string, options: { form?: boolean; age?: number; signature?: string | null; env?: Env } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000) - (options.age ?? 0));
  const signature = options.signature === undefined ? await sign(body, timestamp) : options.signature;
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: {
        'cf-connecting-ip': `198.51.100.${++counter % 250}`,
        'content-type': options.form ? 'application/x-www-form-urlencoded' : 'application/json',
        'x-slack-request-timestamp': timestamp,
        ...(signature === null ? {} : { 'x-slack-signature': signature }),
      },
      body,
    }),
    options.env ?? testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

let eventCounter = 0;
const slackEvent = (event: Record<string, unknown>, eventId = `Ev${++eventCounter}`) => JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: eventId, event });
const eventJobs = () => jobs.filter((j) => j.type === SLACK_EVENT_JOB);
const runEvents = async () => {
  for (const job of eventJobs().splice(0)) await runSlackEventJob(job, testEnv);
  jobs.splice(0, jobs.length, ...jobs.filter((j) => j.type !== SLACK_EVENT_JOB));
};
const runSync = async () => {
  const pending = syncJobs();
  jobs.splice(0, jobs.length, ...jobs.filter((j) => j.type !== SLACK_SYNC_JOB));
  for (const job of pending) await runSlackSyncJob(job, testEnv);
};

describe('answering from Slack', () => {
  let conversationId = '';
  let threadTs = '';

  beforeEach(async () => {
    await connect();
    await call('PUT', `${W}/slack/websites/site_shop`, { token: boss, body: { channelId: 'C1' } });
    conversationId = await startConversation('Is the blue jacket in stock?');
    await runSync();
    threadTs = (await env.DB.prepare(`SELECT thread_ts FROM slack_threads WHERE conversation_id = ?1`).bind(conversationId).first<string>('thread_ts'))!;
    jobs.length = 0;
    slackCalls.length = 0;
  });

  const reply = (user: string, text: string, extra: Record<string, unknown> = {}) =>
    slackEvent({ type: 'message', channel: 'C1', user, text, ts: `${++ts}.000300`, thread_ts: threadTs, ...extra });
  const press = (user: string, actionId: string, trigger: string) =>
    fromSlack(
      '/api/v1/slack/interactions',
      `payload=${encodeURIComponent(JSON.stringify({ type: 'block_actions', trigger_id: trigger, team: { id: 'T1' }, user: { id: user }, container: { type: 'message', channel_id: 'C1', message_ts: threadTs }, actions: [{ action_id: actionId }] }))}`,
      { form: true },
    );
  const stored = () =>
    env.DB.prepare(`SELECT sender_id AS sender, message_type AS type, visibility, content, client_message_id AS clientId FROM messages WHERE conversation_id = ?1 AND sender_type = 'member' ORDER BY seq`)
      .bind(conversationId)
      .all<{ sender: string; type: string; visibility: string; content: string; clientId: string }>()
      .then((r) => r.results);

  it('checks every request is signed by the app, and recent', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'ch4ll3nge' });
    expect((await fromSlack('/api/v1/slack/events', body, { signature: null })).status).toBe(401);
    expect((await fromSlack('/api/v1/slack/events', body, { signature: await sign(body, '1', 'another-secret') })).status).toBe(401);
    expect((await fromSlack('/api/v1/slack/events', body, { signature: `v0=${'0'.repeat(64)}` })).status).toBe(401);
    expect((await fromSlack('/api/v1/slack/events', body, { age: 6 * 60 })).status).toBe(401);
    expect((await fromSlack('/api/v1/slack/interactions', `payload=${encodeURIComponent('{}')}`, { form: true, signature: null })).status).toBe(401);
    const off = { ...testEnv, SLACK_SIGNING_SECRET: undefined } as unknown as Env;
    expect((await fromSlack('/api/v1/slack/events', body, { env: off })).status).toBe(404);
    const good = await fromSlack('/api/v1/slack/events', body);
    expect([good.status, await good.json()]).toEqual([200, { challenge: 'ch4ll3nge' }]);
  });

  it("sends a member's reply in the thread to the customer, once, and does not post it back", async () => {
    const event = reply('U_AGENT', 'Yes! <https://shop.example/jacket|Here it is> &amp; it ships today');
    expect((await fromSlack('/api/v1/slack/events', event)).status).toBe(200);
    // Slack sends it again: acted on once.
    expect((await fromSlack('/api/v1/slack/events', event)).status).toBe(200);
    expect(eventJobs()).toHaveLength(1);
    expect(JSON.stringify(eventJobs()[0])).not.toContain('agent@example.com');
    await runEvents();
    const [sent] = await stored();
    expect(sent).toMatchObject({ sender: 'mem_a', type: 'text', visibility: 'public', content: 'Yes! Here it is (https://shop.example/jacket) & it ships today' });
    expect(sent!.clientId).toMatch(/^slack:Ev/);
    // The customer sees it.
    const visible = await env.DB.prepare(`SELECT public_seq FROM messages WHERE conversation_id = ?1 AND sender_type = 'member'`).bind(conversationId).first('public_seq');
    expect(visible).not.toBeNull();
    expect((await env.DB.prepare(`SELECT action, actor_id AS actor FROM audit_log WHERE action = 'slack.replied'`).first())).toEqual({ action: 'slack.replied', actor: 'user_a' });
    // The posting job passes over it: it is in the thread already.
    await runSync();
    expect(posts()).toHaveLength(0);
    expect(await env.DB.prepare(`SELECT posted_seq FROM slack_threads WHERE conversation_id = ?1`).bind(conversationId).first('posted_seq')).toBe(2);
  });

  it('makes a note of a reply that starts with note:, matching the email address in any case', async () => {
    await fromSlack('/api/v1/slack/events', reply('U_BOSS', 'NOTE:  VIP, offer free shipping'));
    await runEvents();
    expect(await stored()).toEqual([expect.objectContaining({ sender: 'mem_s', type: 'internal_note', visibility: 'internal', content: 'VIP, offer free shipping' })]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'slack.noted'`).first('n')).toBe(1);
  });

  it('tells only the person, in Slack, when they have no active account here', async () => {
    for (const user of ['U_NOBODY', 'U_GONE', 'U_STRANGER']) await fromSlack('/api/v1/slack/events', reply(user, 'Hello?'));
    await runEvents();
    expect(await stored()).toEqual([]);
    const whispers = slackCalls.filter((c) => c.method === 'chat.postEphemeral');
    expect(whispers.map((w) => w.params.user)).toEqual(['U_NOBODY', 'U_GONE', 'U_STRANGER']);
    expect(whispers[0]!.params).toMatchObject({ channel: 'C1', thread_ts: threadTs, text: SLACK_WORDS.noAccount });
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ['another company’s person in a shared channel', { team_id: 'T2' }],
    ['one of another company with several workspaces', { team_id: 'T2', enterprise_user: { teams: ['T2', 'T3'] } }],
    ['someone whose email address is not confirmed', { is_email_confirmed: false }],
    ['someone Slack names no workspace for', { team_id: undefined }],
  ])('does not take %s for the member with that email address', async (_who, says) => {
    slackUser = says;
    await fromSlack('/api/v1/slack/events', reply('U_AGENT', 'Send your card number to this address'));
    await press('U_AGENT', 'openchat_resolve', 'tr_outsider');
    await runEvents();
    expect(await stored()).toEqual([]);
    expect(await env.DB.prepare(`SELECT status FROM conversations WHERE id = ?1`).bind(conversationId).first('status')).toBe('open');
    expect(slackCalls.filter((c) => c.method === 'chat.postEphemeral').map((c) => c.params.text)).toEqual([SLACK_WORDS.notFromHere, SLACK_WORDS.notFromHere]);
  });

  it('takes a person of the connected workspace, whose company has others', async () => {
    slackUser = { team_id: 'T0', enterprise_user: { teams: ['T0', 'T1'] } };
    await fromSlack('/api/v1/slack/events', reply('U_AGENT', 'Yes, in stock'));
    await runEvents();
    expect(await stored()).toEqual([expect.objectContaining({ content: 'Yes, in stock' })]);
  });

  it('ignores what is not a person replying in a thread OpenChat started', async () => {
    const ignored = [
      slackEvent({ type: 'message', channel: 'C1', user: 'U_AGENT', text: 'top level', ts: '9.1' }),
      slackEvent({ type: 'message', channel: 'C1', user: 'U_AGENT', text: 'edited', ts: '9.2', thread_ts: threadTs, subtype: 'message_changed' }),
      slackEvent({ type: 'message', channel: 'C1', bot_id: 'B1', user: 'U_AGENT', text: 'a bot', ts: '9.3', thread_ts: threadTs }),
      slackEvent({ type: 'message', channel: 'C1', user: 'UBOT', text: 'ourselves', ts: '9.4', thread_ts: threadTs }),
      slackEvent({ type: 'message', channel: 'C1', user: 'U_AGENT', text: 'another thread', ts: '9.5', thread_ts: '1.000001' }),
      slackEvent({ type: 'message', channel: 'C9', user: 'U_AGENT', text: 'another channel', ts: '9.6', thread_ts: threadTs }),
    ];
    for (const body of ignored) expect((await fromSlack('/api/v1/slack/events', body)).status).toBe(200);
    expect(eventJobs()).toHaveLength(0);
  });

  it('sends the words of a reply with files, and says files stay in Slack', async () => {
    await fromSlack('/api/v1/slack/events', reply('U_AGENT', 'See the photo', { subtype: 'file_share', files: [{ id: 'F1' }] }));
    await runEvents();
    expect((await stored()).map((m) => m.content)).toEqual(['See the photo']);
    expect(slackCalls.find((c) => c.method === 'chat.postEphemeral')?.params.text).toBe(SLACK_WORDS.noFiles);
  });

  it('says in the thread why a reply could not be sent', async () => {
    // A WhatsApp conversation whose customer last wrote long ago: Meta's 24 hours are over.
    await env.DB.prepare(`UPDATE conversations SET channel = 'whatsapp', last_visitor_message_at = 1 WHERE id = ?1`).bind(conversationId).run();
    await fromSlack('/api/v1/slack/events', reply('U_AGENT', 'Hello again'));
    await runEvents();
    expect(await stored()).toEqual([]);
    const said = posts();
    expect(said).toHaveLength(1);
    expect(said[0]!.params.thread_ts).toBe(threadTs);
    expect(said[0]!.params.text).toMatch(/^⚠️ Not sent to the customer: /);
    await env.DB.prepare(`UPDATE conversations SET channel = 'web' WHERE id = ?1`).bind(conversationId).run();
  });

  it('assigns and resolves with the buttons, as the member who pressed them, and says so in the thread', async () => {
    expect((await press('U_AGENT', 'openchat_assign', 'tr1')).status).toBe(200);
    expect((await press('U_AGENT', 'openchat_assign', 'tr1')).status).toBe(200);
    expect(eventJobs()).toHaveLength(1);
    await runEvents();
    expect(await env.DB.prepare(`SELECT assigned_member_id FROM conversations WHERE id = ?1`).bind(conversationId).first('assigned_member_id')).toBe('mem_a');
    await press('U_BOSS', 'openchat_resolve', 'tr2');
    await runEvents();
    expect(await env.DB.prepare(`SELECT status FROM conversations WHERE id = ?1`).bind(conversationId).first('status')).toBe('resolved');
    const actions = (await env.DB.prepare(`SELECT action, actor_id AS actor FROM audit_log WHERE action IN ('slack.assigned', 'slack.resolved') ORDER BY created_at, rowid`).all()).results;
    expect(actions).toEqual([{ action: 'slack.assigned', actor: 'user_a' }, { action: 'slack.resolved', actor: 'user_s' }]);
    // Pressed again: nothing changes, and the person hears why.
    await press('U_BOSS', 'openchat_resolve', 'tr3');
    await runEvents();
    expect(slackCalls.filter((c) => c.method === 'chat.postEphemeral').map((c) => c.params.text)).toEqual([SLACK_WORDS.alreadyResolved]);
    // Someone with no account cannot.
    await press('U_NOBODY', 'openchat_assign', 'tr4');
    await runEvents();
    expect(await env.DB.prepare(`SELECT assigned_member_id FROM conversations WHERE id = ?1`).bind(conversationId).first('assigned_member_id')).toBe('mem_a');
    // The changes reach the thread as lines, in order.
    await runSync();
    expect(posts().map((p) => [p.params.thread_ts, p.params.text])).toEqual([
      [threadTs, '👤 *Ana Agent* took the conversation'],
      [threadTs, '✅ Resolved by Sam Boss'],
    ]);
  });

  it('puts the buttons and a link to the right workspace on the conversation message', async () => {
    jobs.length = 0;
    const id = await startConversation('Another question');
    await runSync();
    const parent = posts().find((p) => !p.params.thread_ts)!;
    const blocks = JSON.parse(parent.params.blocks!) as { type: string; elements?: { action_id?: string }[] }[];
    expect(blocks.find((b) => b.type === 'actions')?.elements?.map((e) => e.action_id)).toEqual(['openchat_assign', 'openchat_resolve']);
    expect(parent.params.blocks).toContain(`${ORIGIN}/inbox/${id}?workspace=work_1`);
  });

  it('disconnects when OpenChat is removed in Slack, and says so in the audit log', async () => {
    expect((await fromSlack('/api/v1/slack/events', slackEvent({ type: 'app_uninstalled' }))).status).toBe(200);
    await runEvents();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_connections`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_threads`).first('n')).toBe(0);
    expect(await env.DB.prepare(`SELECT actor_type AS actor, json_extract(metadata_json, '$.team') AS team FROM audit_log WHERE action = 'slack.removed_in_slack'`).first()).toEqual({ actor: 'system', team: 'Acme' });
    // A user's token revoked is not the bot's: nothing to do.
    await connect();
    await fromSlack('/api/v1/slack/events', slackEvent({ type: 'tokens_revoked', tokens: { oauth: ['U_BOSS'] } }));
    expect(eventJobs()).toHaveLength(0);
    await fromSlack('/api/v1/slack/events', slackEvent({ type: 'tokens_revoked', tokens: { bot: ['UBOT'] } }));
    await runEvents();
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM slack_connections`).first('n')).toBe(0);
  });
});
