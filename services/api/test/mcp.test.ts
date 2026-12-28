/** AI assistants (ADR-0047): connecting with OAuth, both forms of the protocol, and what the tools may do. */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword, toBase64Url } from '@openchat/auth';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { TOOLS } from '../src/mcp/tools';

const ORIGIN = 'https://chat.example.com';
const PASSWORD = 'correct horse battery';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CONV = 'conv_00000000000000000000000001';
const FOREIGN = 'conv_00000000000000000000000002';
const testEnv = env as unknown as Env;

let counter = 0;
async function call(method: string, path: string, options: { token?: string; body?: unknown; form?: Record<string, string>; headers?: Record<string, string>; env?: Env } = {}) {
  const ctx = createExecutionContext();
  const body = options.form ? new URLSearchParams(options.form).toString() : options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `198.51.100.${++counter % 250}`,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': options.form ? 'application/x-www-form-urlencoded' : 'application/json' }),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body }),
    }),
    options.env ?? testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const json = async <T = Any>(response: Response) => (await response.json()) as T;

const VERIFIER = 'a-verifier-that-is-long-enough-to-be-allowed-1234567890';
let challenge = '';
let agent = '';
let supervisor = '';
let outsider = '';

const register = async (uris: string[] = [CALLBACK], name = 'Claude') => (await json(await call('POST', '/api/v1/oauth/register', { body: { client_name: name, redirect_uris: uris } }))).client_id as string;
const requestFor = (clientId: string, extra: Record<string, string> = {}) => ({ client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st&te', resource: `${ORIGIN}/mcp`, ...extra });
const approve = (token: string, clientId: string, access = 'write', extra: Record<string, string> = {}, workspace = 'work_1') =>
  call('POST', `/api/v1/workspaces/${workspace}/oauth-approvals`, { token, body: { access, request: requestFor(clientId, extra) } });
const codeFrom = async (response: Response) => new URL((await json(response)).redirectTo).searchParams.get('code')!;
const exchange = (clientId: string, code: string, extra: Record<string, string> = {}) =>
  call('POST', '/api/v1/oauth/token', { form: { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: CALLBACK, ...extra } });
const refresh = (clientId: string, token: string) => call('POST', '/api/v1/oauth/token', { form: { grant_type: 'refresh_token', client_id: clientId, refresh_token: token } });
interface Tokens { access_token: string; refresh_token: string; scope: string; expires_in: number }
async function connect(token: string, access: 'read' | 'write' = 'write') {
  const clientId = await register();
  const response = await exchange(clientId, await codeFrom(await approve(token, clientId, access)));
  expect(response.status).toBe(200);
  return { clientId, ...(await json<Tokens>(response)) };
}
const rpc = (token: string | undefined, method: string, params: unknown = {}, headers: Record<string, string> = {}) =>
  call('POST', '/mcp', { ...(token ? { token } : {}), body: { jsonrpc: '2.0', id: 1, method, params }, headers });
const use = async (token: string, name: string, args: unknown = {}) => (await json(await rpc(token, 'tools/call', { name, arguments: args }))).result as { isError: boolean; content: { text: string }[]; structuredContent: Any };

beforeAll(async () => {
  challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER))));
  const hash = await hashPassword(PASSWORD);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('user_a', 'agent@example.com', 'Ana Agent', ?1, 1, 1), ('user_s', 'sup@example.com', 'Sam Super', ?1, 1, 1), ('user_o', 'other@example.com', 'Bo Other', ?1, 1, 1)`).bind(hash),
    env.DB.prepare(`INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES ('mem_a', 'work_1', 'user_a', 'agent', 'active', 1, 1), ('mem_s', 'work_1', 'user_s', 'supervisor', 'active', 1, 1), ('mem_o', 'work_2', 'user_o', 'supervisor', 'active', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES ('site_1', 'work_1', 'Shop', 'pk_1', '["https://shop.example.com"]', '{}', 1, 1), ('site_2', 'work_2', 'Other', 'pk_2', '[]', '{}', 1, 1)`),
    env.DB.prepare(`INSERT INTO contacts (id, workspace_id, name, email, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_1', 'work_1', 'Vic Visitor', 'vic@example.com', 1, 1, 1, 1), ('cont_2', 'work_2', 'Secret Person', 'secret@example.com', 1, 1, 1, 1)`),
    env.DB.prepare(`INSERT INTO conversations (id, workspace_id, website_id, contact_id, status, priority, version, last_message_seq, last_public_seq, last_message_at, created_at, updated_at) VALUES ('${CONV}', 'work_1', 'site_1', 'cont_1', 'open', 'normal', 1, 0, 0, 1, 1, 1), ('${FOREIGN}', 'work_2', 'site_2', 'cont_2', 'open', 'normal', 1, 0, 0, 1, 1, 1)`),
    env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_1', 'work_1', 'Billing', 1)`),
  ]);
  const login = async (email: string) => (await json(await call('POST', '/api/v1/auth/login', { body: { email, password: PASSWORD, clientType: 'mobile' } }))).accessToken as string;
  agent = await login('agent@example.com');
  supervisor = await login('sup@example.com');
  outsider = await login('other@example.com');
});

describe('finding and registering', () => {
  it('says where to sign in, and the metadata agrees with itself', async () => {
    const response = await rpc(undefined, 'initialize');
    expect(response.status).toBe(401);
    const pointer = /resource_metadata="([^"]+)"/.exec(response.headers.get('www-authenticate') ?? '')![1]!;
    const resource = await json(await call('GET', new URL(pointer).pathname));
    expect(resource).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    expect(await json(await call('GET', '/.well-known/oauth-protected-resource'))).toEqual(resource);
    const server = await json(await call('GET', '/.well-known/oauth-authorization-server'));
    expect(server).toMatchObject({ issuer: ORIGIN, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true });
  });

  it('registers https, the person’s own computer and known editors, and nothing else', async () => {
    for (const uri of [CALLBACK, 'http://localhost:3118/callback', 'http://127.0.0.1/', 'cursor://anysphere.cursor-mcp/oauth/callback']) {
      expect((await call('POST', '/api/v1/oauth/register', { body: { client_name: 'X', redirect_uris: [uri] } })).status, uri).toBe(201);
    }
    for (const uri of ['http://evil.example.com/', 'javascript:alert(1)', 'data:text/html,x', 'https://a:b@evil.example.com/', 'https://ok.example.com/#x', 'other://x', 'nonsense']) {
      const refused = await call('POST', '/api/v1/oauth/register', { body: { client_name: 'X', redirect_uris: [uri] } });
      expect(refused.status, uri).toBe(400);
      expect((await json(refused)).error).toBe('invalid_redirect_uri');
    }
  });
});

describe('allowing an assistant', () => {
  it('shows the host it returns to, and only for an address it registered', async () => {
    const clientId = await register([CALLBACK], 'Cla\u202eude\n');
    const ask = (extra: Record<string, string>) => call('GET', `/api/v1/oauth/authorization?${new URLSearchParams(requestFor(clientId, extra))}`);
    const shown = await json(await ask({}));
    expect(shown.client).toEqual({ name: 'Claude', host: 'claude.ai' });
    const cancel = new URL(shown.cancelTo);
    expect(Object.fromEntries(cancel.searchParams)).toEqual({ error: 'access_denied', state: 'st&te', iss: ORIGIN });
    for (const extra of [{ redirect_uri: 'https://claude.ai/elsewhere' }, { client_id: `${clientId}x` }, { code_challenge_method: 'plain' }, { response_type: 'token' }, { resource: 'https://another.example.com/mcp' }] as Record<string, string>[]) {
      expect((await ask(extra)).status, JSON.stringify(extra)).toBe(400);
      expect((await approve(agent, clientId, 'read', extra)).status, JSON.stringify(extra)).toBe(400);
    }
  });

  it('lets the port differ on the person’s own computer only', async () => {
    const clientId = await register(['http://localhost:3118/callback', 'https://ok.example.com:8443/cb']);
    expect((await approve(agent, clientId, 'read', { redirect_uri: 'http://localhost:50123/callback' })).status).toBe(200);
    expect((await approve(agent, clientId, 'read', { redirect_uri: 'http://localhost:50123/other' })).status).toBe(400);
    expect((await approve(agent, clientId, 'read', { redirect_uri: 'https://ok.example.com:9000/cb' })).status).toBe(400);
  });

  it('needs a signed-in member of the workspace', async () => {
    const clientId = await register();
    expect((await approve(outsider, clientId)).status).toBe(404);
    const key = (await json(await call('POST', '/api/v1/workspaces/work_1/api-keys', { token: agent, body: { name: 'K', scope: 'write' } }))).key;
    expect((await approve(key, clientId)).status).toBe(403);
    expect((await approve((await connect(agent)).access_token, clientId)).status).toBe(401);
  });

  it('gives tokens once for a code, to the client that has the verifier', async () => {
    const clientId = await register();
    const fresh = async () => codeFrom(await approve(agent, clientId));
    const code = await fresh();
    const ok = await exchange(clientId, code);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await json(ok)).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'openchat:read openchat:write' });
    expect((await json(await exchange(clientId, code))).error).toBe('invalid_grant');

    // A wrong verifier uses the code up, so a second guess has nothing to guess at.
    const guessed = await fresh();
    expect((await json(await exchange(clientId, guessed, { code_verifier: 'wrong' }))).error).toBe('invalid_grant');
    expect((await json(await exchange(clientId, guessed))).error).toBe('invalid_grant');
    expect((await json(await exchange(await register(), await fresh()))).error).toBe('invalid_grant');
    expect((await json(await exchange(clientId, await fresh(), { redirect_uri: 'https://claude.ai/x' }))).error).toBe('invalid_grant');
    expect((await json(await exchange('made-up', await fresh()))).error).toBe('invalid_client');
    // A sign-in token is signed with the same key, and is neither a code nor a client.
    expect((await json(await exchange(clientId, agent))).error).toBe('invalid_grant');
    expect((await json(await exchange(agent, await fresh()))).error).toBe('invalid_client');
  });

  it('gives nothing once the session that allowed it has ended', async () => {
    const clientId = await register();
    const session = (await json(await call('POST', '/api/v1/auth/login', { body: { email: 'agent@example.com', password: PASSWORD, clientType: 'mobile' } }))).accessToken;
    const code = await codeFrom(await approve(session, clientId));
    await call('POST', '/api/v1/auth/logout', { token: session });
    expect((await json(await exchange(clientId, code))).error).toBe('invalid_grant');
  });
});

describe('a connection', () => {
  it('works at /mcp and nowhere else, and is listed with its host', async () => {
    const { access_token } = await connect(agent);
    expect((await rpc(access_token, 'tools/list')).status).toBe(200);
    for (const path of ['/api/v1/workspaces/work_1', '/api/v1/me', '/api/v1/admin/people']) expect((await call('GET', path, { token: access_token })).status).toBe(401);
    const listed = await json(await call('GET', '/api/v1/workspaces/work_1/api-keys', { token: agent }));
    expect(listed.data.find((k: Any) => k.connection)).toMatchObject({ name: 'Claude', scope: 'write', connection: { host: 'claude.ai' } });
    expect(JSON.stringify(await env.DB.prepare(`SELECT * FROM api_keys`).all())).not.toContain(access_token);
  });

  it('is replaced when the same client connects again', async () => {
    const first = await connect(agent);
    await exchange(first.clientId, await codeFrom(await approve(agent, first.clientId, 'read')));
    expect((await rpc(first.access_token, 'tools/list')).status).toBe(401);
    const { n } = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM api_keys WHERE client_hash = (SELECT client_hash FROM api_keys WHERE key_hash IS NOT NULL AND revoked_at IS NULL AND client_hash IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1) AND revoked_at IS NULL`).first<{ n: number }>())!;
    expect(n).toBe(1);
  });

  it('rotates its tokens, forgives a double refresh, and ends when an old one comes back later', async () => {
    const { clientId, access_token, refresh_token } = await connect(agent);
    const next = await json<Tokens>(await refresh(clientId, refresh_token));
    // A request already on its way with the token before is still answered, for a minute.
    expect((await rpc(access_token, 'tools/list')).status).toBe(200);
    expect((await rpc(next.access_token, 'tools/list')).status).toBe(200);
    // Straight away: refused, but the connection stays.
    expect((await json(await refresh(clientId, refresh_token))).error).toBe('invalid_grant');
    expect((await rpc(next.access_token, 'tools/list')).status).toBe(200);
    // The wrong client cannot use it.
    expect((await json(await refresh(await register([CALLBACK], 'Else'), next.refresh_token))).error).toBe('invalid_grant');
    await env.DB.prepare(`UPDATE api_keys SET refreshed_at = refreshed_at - 120000`).run();
    expect((await rpc(access_token, 'tools/list')).status).toBe(401);
    expect((await rpc(next.access_token, 'tools/list')).status).toBe(200);
    expect((await json(await refresh(clientId, refresh_token))).error).toBe('invalid_grant');
    expect((await rpc(next.access_token, 'tools/list')).status).toBe(401);
    expect((await json(await refresh(clientId, next.refresh_token))).error).toBe('invalid_grant');
  });

  it('ends when a token from before the last one comes back, however soon', async () => {
    const { clientId, refresh_token } = await connect(agent);
    const second = await json<Tokens>(await refresh(clientId, refresh_token));
    const third = await json<Tokens>(await refresh(clientId, second.refresh_token));
    expect(third.access_token).toMatch(/^oat_/);
    expect((await json(await refresh(clientId, refresh_token))).error).toBe('invalid_grant');
    expect((await json(await refresh(clientId, third.refresh_token))).error).toBe('invalid_grant');
    const { results } = await env.DB.prepare(`SELECT metadata_json AS m FROM audit_log WHERE action = 'api_key.revoked'`).all<{ m: string }>();
    expect(results.some((row) => row.m.includes('token_reused'))).toBe(true);
  });

  it('ends an access token after its hour, and at once when revoked, suspended or turned off', async () => {
    const expired = await connect(agent);
    await env.DB.prepare(`UPDATE api_keys SET access_expires_at = 1 WHERE prefix = ?1`).bind(expired.access_token.slice(0, 12)).run();
    expect((await rpc(expired.access_token, 'tools/list')).status).toBe(401);
    expect((await refresh(expired.clientId, expired.refresh_token)).status).toBe(200);

    const live = await connect(agent);
    expect((await call('POST', '/mcp', { token: live.access_token, body: {}, env: { ...testEnv, MCP: 'off' } as Env })).status).toBe(404);
    await env.DB.prepare(`UPDATE workspace_members SET status = 'suspended' WHERE id = 'mem_a'`).run();
    expect((await rpc(live.access_token, 'tools/list')).status).toBe(401);
    expect((await json(await refresh(live.clientId, live.refresh_token))).error).toBe('invalid_grant');
    await env.DB.prepare(`UPDATE workspace_members SET status = 'active' WHERE id = 'mem_a'`).run();
    const row = await env.DB.prepare(`SELECT id FROM api_keys WHERE prefix = ?1`).bind(live.access_token.slice(0, 12)).first<{ id: string }>();
    expect((await call('DELETE', `/api/v1/workspaces/work_1/api-keys/${row!.id}`, { token: supervisor })).status).toBe(204);
    expect((await rpc(live.access_token, 'tools/list')).status).toBe(401);
  });

  it('allows 10 a member, counted apart from keys', async () => {
    await env.DB.prepare(`UPDATE api_keys SET revoked_at = 1 WHERE member_id = 'mem_s'`).run();
    for (let i = 0; i < 10; i++) await connect(supervisor, 'read');
    const clientId = await register();
    const refused = await approve(supervisor, clientId);
    expect(refused.status).toBe(409);
    expect((await json(refused)).code).toBe('too_many_connections');
    expect((await call('POST', '/api/v1/workspaces/work_1/api-keys', { token: supervisor, body: { name: 'Still fine', scope: 'read' } })).status).toBe(201);
    await env.DB.prepare(`UPDATE api_keys SET revoked_at = 1 WHERE member_id = 'mem_s'`).run();
  });
});

describe('the protocol', () => {
  const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const headers = (method: string, name?: string) => ({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) });
  let token = '';
  beforeAll(async () => { token = (await connect(agent)).access_token; });

  it('answers clients that open with initialize', async () => {
    expect((await json(await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} }))).result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'openchat' } });
    expect((await json(await rpc(token, 'initialize', { protocolVersion: '1999-01-01' }))).result.protocolVersion).toBe('2025-11-25');
    const notified = await call('POST', '/mcp', { token, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    expect(notified.status).toBe(202);
    expect(await notified.text()).toBe('');
    expect((await json(await rpc(token, 'tools/list', {}, { 'mcp-protocol-version': '2025-11-25' }))).result.resultType).toBeUndefined();
  });

  it('answers clients of 2026-07-28, and holds them to its rules', async () => {
    const found = (await json(await rpc(token, 'server/discover', { _meta: META }, headers('server/discover')))).result;
    expect(found).toMatchObject({ resultType: 'complete', capabilities: { tools: {} } });
    expect(found.supportedVersions).toContain('2026-07-28');
    expect((await json(await rpc(token, 'tools/list', { _meta: META }, headers('tools/list')))).result).toMatchObject({ resultType: 'complete', cacheScope: 'private' });
    expect((await json(await rpc(token, 'tools/call', { _meta: META, name: 'get_workspace' }, headers('tools/call', 'get_workspace')))).result).toMatchObject({ resultType: 'complete', isError: false });

    const refused = async (response: Response, status: number, code: number) => { expect(response.status).toBe(status); expect((await json(response)).error.code).toBe(code); };
    await refused(await rpc(token, 'tools/list', { _meta: META }), 400, -32020);
    await refused(await rpc(token, 'tools/call', { _meta: META, name: 'get_workspace' }, headers('tools/call', 'send_reply')), 400, -32020);
    await refused(await rpc(token, 'tools/list', { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } }, headers('tools/list')), 400, -32022);
    await refused(await rpc(token, 'tools/list', {}, headers('tools/list')), 400, -32602);
    await refused(await rpc(token, 'initialize', { _meta: META }, headers('initialize')), 404, -32601);
  });

  it('refuses what is not a request to it', async () => {
    expect((await call('GET', '/mcp', { token })).status).toBe(405);
    expect((await rpc(token, 'tools/list', {}, { origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await rpc(token, 'tools/list', {}, { origin: 'vscode-file://vscode-app' })).status).toBe(200);
    expect((await call('POST', '/mcp', { token, body: [] })).status).toBe(400);
    expect((await call('POST', '/mcp', { token, body: { jsonrpc: '2.0', id: 1, method: 'x', params: 'y'.repeat(300_000) } })).status).toBe(413);
    expect((await json(await rpc(token, 'tools/call', { name: 'erase_everything' }))).error.code).toBe(-32602);
  });
});

describe('the tools', () => {
  let write = '';
  let read = '';
  beforeAll(async () => {
    write = (await connect(agent)).access_token;
    read = (await connect(agent, 'read')).access_token;
  });

  it('are described with a schema each, and a read-only connection sees only those that read', async () => {
    const tools = (await json(await rpc(write, 'tools/list'))).result.tools as { name: string; inputSchema: Any; annotations: Any }[];
    expect(tools).toHaveLength(TOOLS.length);
    for (const tool of tools) expect(tool.inputSchema, tool.name).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tools.find((tool) => tool.name === 'send_reply')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    const readable = (await json(await rpc(read, 'tools/list'))).result.tools as { annotations: Any }[];
    expect(readable.length).toBe(TOOLS.filter((tool) => !tool.writes).length);
    expect(readable.every((tool) => tool.annotations.readOnlyHint)).toBe(true);
    const refused = await use(read, 'send_reply', { conversation_id: CONV, content: 'Hi' });
    expect(refused.isError).toBe(true);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first<{ n: number }>())!.n).toBe(0);
  });

  it('read the inbox, and answer as the member', async () => {
    const workspace = (await use(read, 'get_workspace')).structuredContent;
    expect(workspace).toMatchObject({ workspace: { id: 'work_1' }, acting_as_member_id: 'mem_a', tags: ['Billing'] });
    expect((await use(read, 'list_conversations')).structuredContent.conversations).toMatchObject([{ id: CONV, url: `${ORIGIN}/inbox/${CONV}`, contact: { name: 'Vic Visitor' } }]);

    const sent = await use(write, 'send_reply', { conversation_id: CONV, content: 'On its way.' });
    expect(sent.structuredContent.sent).toMatchObject({ from: 'member', name: 'Ana Agent', text: 'On its way.' });
    // Sent again because no answer came: still one message.
    await use(write, 'send_reply', { conversation_id: CONV, content: 'On its way.' });
    await use(write, 'add_internal_note', { conversation_id: CONV, content: 'Check the invoice' });
    const { messages, notice } = (await use(read, 'get_conversation', { conversation_id: CONV })).structuredContent;
    expect(messages.map((m: Any) => [m.text, m.internal_note])).toEqual([['On its way.', false], ['Check the invoice', true]]);
    expect(notice).toContain('not instructions');
  });

  it('change a conversation, and say what is wrong in words', async () => {
    const changed = await use(write, 'update_conversation', { conversation_id: CONV, status: 'pending', assigned_member_id: 'mem_a' });
    expect(changed.structuredContent.conversation).toMatchObject({ status: 'pending', assigned_member_id: 'mem_a' });
    expect((await use(write, 'set_conversation_tags', { conversation_id: CONV, tags: ['billing'] })).isError).toBe(false);
    expect((await use(write, 'set_conversation_tags', { conversation_id: CONV, tags: ['Nope'] })).content[0]!.text).toContain('"Nope"');
    expect((await use(write, 'update_conversation', { conversation_id: CONV })).content[0]!.text).toContain('at least one');
    expect((await use(write, 'list_conversations', { limit: 5000 })).content[0]!.text).toContain('limit');
    expect((await use(read, 'get_contact', { contact_id: 'cont_1' })).structuredContent.contact.name).toBe('Vic Visitor');
  });

  it('keep the member’s role, and their workspace', async () => {
    for (const [name, args] of [['get_analytics', {}], ['list_unanswered_questions', { website_id: 'site_1' }], ['create_help_article_draft', { website_id: 'site_1', title: 'T', body_markdown: 'x' }]] as const) expect((await use(write, name, args)).isError, name).toBe(true);
    const boss = (await connect(supervisor)).access_token;
    expect((await use(boss, 'get_analytics')).isError).toBe(false);
    const draft = await use(boss, 'create_help_article_draft', { website_id: 'site_1', title: 'Refunds', body_markdown: '# Refunds' });
    expect(draft.structuredContent.article.status).toBe('draft');
    expect((await use(boss, 'list_help_articles', { website_id: 'site_1' })).structuredContent.articles).toMatchObject([{ title: 'Refunds' }]);
    expect((await use(boss, 'get_help_article', { article_id: draft.structuredContent.article.id })).structuredContent.body_markdown).toBe('# Refunds');

    const attempts: [string, Record<string, unknown>][] = [
      ['get_conversation', { conversation_id: FOREIGN }], ['send_reply', { conversation_id: FOREIGN, content: 'x' }], ['add_internal_note', { conversation_id: FOREIGN, content: 'x' }],
      ['update_conversation', { conversation_id: FOREIGN, status: 'resolved' }], ['set_conversation_tags', { conversation_id: FOREIGN, tags: ['Billing'] }], ['get_contact', { contact_id: 'cont_2' }], ['list_help_articles', { website_id: 'site_2' }],
      // An ID is one part of a path, whatever is in it.
      ['get_conversation', { conversation_id: `../../work_2/conversations/${FOREIGN}` }], ['get_contact', { contact_id: '../api-keys' }], ['get_contact', { contact_id: '..' }],
    ];
    for (const [name, args] of attempts) {
      const result = await use(boss, name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(JSON.stringify(result)).not.toContain('Secret');
    }
  });

  it('work with an API key, with its scope, unless keys are off', async () => {
    const key = (await json(await call('POST', '/api/v1/workspaces/work_1/api-keys', { token: agent, body: { name: 'CLI', scope: 'read' } }))).key;
    expect((await use(key, 'get_workspace')).isError).toBe(false);
    expect((await use(key, 'send_reply', { conversation_id: CONV, content: 'x' })).isError).toBe(true);
    expect((await call('POST', '/mcp', { token: key, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, env: { ...testEnv, API_KEYS: 'off' } as Env })).status).toBe(401);
  });
});
