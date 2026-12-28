/** The MCP server at /mcp and the OAuth that AI assistants sign in with (ADR-0047). */
import { approveAuthorizationRoute, describeAuthorizationRoute, getAuthorizationServerRoute, getProtectedResourceRootRoute, getProtectedResourceRoute } from '@openchat/api-contracts';
import { approveAuthorization, authenticateApiKey, authenticateMcp, describeAuthorization, isApiKey, issueMcpTokens, MCP_ACCESS_PREFIX, MCP_SCOPES, OAuthError, registerMcpClient, workspaceContext } from '@openchat/core';
import { AppError, readBodyUpTo } from '@openchat/shared';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { answer } from '../mcp/protocol';
import { ToolError, type CallApi } from '../mcp/tools';
import { limitKeyLookups } from '../request-limits';
import { actAs, refuseApiKey } from './auth';

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_OAUTH_BYTES = 16 * 1024;
const originOf = (c: Context<AppEnv>) => new URL(c.req.url).origin;

function requireOn(c: Context<AppEnv>) {
  if (c.env.MCP === 'off') throw new AppError(404, 'mcp_off', 'AI assistants cannot connect to this installation');
}

async function bodyText(c: Context<AppEnv>, maxBytes: number): Promise<string> {
  const bytes = await readBodyUpTo(new Response(c.req.raw.body, { headers: { 'content-length': c.req.header('content-length') ?? '0' } }), maxBytes);
  if (bytes === null) throw new AppError(413, 'too_large', 'The request is too large');
  return new TextDecoder().decode(bytes);
}

/** OAuth clients read `error`, not our problem documents. Anything else is a fault, or a limit, and answered as usual. */
async function oauth(c: Context<AppEnv>, status: 200 | 201, work: () => Promise<object>) {
  try {
    return c.json(await work(), status);
  } catch (error) {
    if (error instanceof OAuthError) return c.json({ error: error.code, error_description: error.message }, 400);
    throw error;
  }
}

export function registerMcpRoutes(app: App) {
  for (const route of [getProtectedResourceRoute, getProtectedResourceRootRoute]) {
    app.openapi(route, (c) => {
      requireOn(c);
      const origin = originOf(c);
      return c.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: Object.values(MCP_SCOPES), bearer_methods_supported: ['header'], resource_name: 'OpenChat' }, 200);
    });
  }

  app.openapi(getAuthorizationServerRoute, (c) => {
    requireOn(c);
    const origin = originOf(c);
    return c.json(
      {
        issuer: origin,
        // The dashboard's consent page, not a route of the Worker.
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/api/v1/oauth/token`,
        registration_endpoint: `${origin}/api/v1/oauth/register`,
        scopes_supported: Object.values(MCP_SCOPES),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
      },
      200,
    );
  });

  // Read by hand rather than by the contract's validation, whose errors are not in the form OAuth clients read.
  app.post('/api/v1/oauth/register', async (c) => {
    requireOn(c);
    const text = await bodyText(c, MAX_OAUTH_BYTES);
    return oauth(c, 201, async () => {
      let metadata: unknown;
      try {
        metadata = JSON.parse(text);
      } catch {
        throw new OAuthError('invalid_client_metadata', 'Send the client metadata as JSON');
      }
      return registerMcpClient(await authDeps(c.env), metadata);
    });
  });

  app.post('/api/v1/oauth/token', async (c) => {
    requireOn(c);
    const form = new URLSearchParams(await bodyText(c, MAX_OAUTH_BYTES));
    return oauth(c, 200, async () => issueMcpTokens(await authDeps(c.env), form, originOf(c), c.req.header('cf-connecting-ip') ?? 'unknown'));
  });

  app.openapi(describeAuthorizationRoute, async (c) => {
    requireOn(c);
    return c.json(await describeAuthorization(await authDeps(c.env), c.req.valid('query'), originOf(c)), 200);
  });

  // Under a workspace, so that requireWorkspaceAuth and the membership check cover it.
  app.openapi(approveAuthorizationRoute, async (c) => {
    requireOn(c);
    refuseApiKey(c, 'Only a signed-in person can connect an app');
    const deps = await authDeps(c.env);
    const ctx = await workspaceContext(deps.db, c.get('principal'), c.req.valid('param').workspaceId);
    const { access, request } = c.req.valid('json');
    return c.json(await approveAuthorization(deps, ctx, { sessionId: c.get('principal').sessionId, scope: access, request }, originOf(c)), 200);
  });

  // With the slash too, as people paste it.
  app.on('POST', ['/mcp', '/mcp/'], async (c) => {
    requireOn(c);
    c.header('cache-control', 'no-store');
    const origin = originOf(c);
    // The specification asks for this against DNS rebinding. Editors send an origin that is not a website's.
    const from = c.req.header('origin');
    if (from && /^https?:/i.test(from) && from !== origin) throw new AppError(403, 'bad_origin', 'Request origin is not allowed');

    const unauthorized = (invalid: boolean) =>
      c.json({ error: invalid ? 'invalid_token' : 'unauthorized', error_description: 'Connect to OpenChat first' }, 401, {
        'www-authenticate': `Bearer ${invalid ? 'error="invalid_token", ' : ''}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${Object.values(MCP_SCOPES).join(' ')}"`,
      });
    const header = c.req.header('authorization');
    const token = header && /^bearer /i.test(header) ? header.slice('Bearer '.length).trim() : '';
    if (!token) return unauthorized(false);
    const keyAllowed = isApiKey(token) && c.env.API_KEYS !== 'off';
    if (!keyAllowed && !token.startsWith(MCP_ACCESS_PREFIX)) return unauthorized(true);

    await limitKeyLookups(c);
    const deps = await authDeps(c.env);
    const waitUntil = (work: Promise<unknown>) => c.executionCtx.waitUntil(work);
    let who: Awaited<ReturnType<typeof authenticateMcp>>;
    try {
      who = await (keyAllowed ? authenticateApiKey : authenticateMcp)(deps, token, waitUntil);
    } catch (error) {
      if (error instanceof AppError && error.status === 401) return unauthorized(true);
      throw error;
    }

    let message: unknown;
    try {
      message = JSON.parse(await bodyText(c, MAX_MESSAGE_BYTES));
    } catch (error) {
      if (error instanceof AppError) throw error;
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }

    const api: CallApi = async (method, path, options = {}) => {
      const url = new URL(`/api/v1/workspaces/${encodeURIComponent(who.key.workspaceId)}${path}`, origin);
      for (const [name, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
      const request = new Request(url, {
        method,
        headers: { 'x-request-id': c.get('requestId'), 'cf-connecting-ip': c.req.header('cf-connecting-ip') ?? 'unknown', ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      actAs(request, who);
      const response = await app.fetch(request, c.env, c.executionCtx);
      const body = response.status === 204 ? {} : ((await response.json()) as Record<string, unknown>);
      if (response.ok) return body;
      // The API's own words: they are written for people, and say what to do.
      if (response.status < 500 || response.status === 503) throw new ToolError(response.status === 404 ? 'Not found in this workspace. Check the ID.' : `${String(body.title)} (${String(body.code)})`);
      throw new Error(`API answered ${response.status}`);
    };
    const { status, body } = await answer(message, c.req.raw.headers, { api, origin, memberId: who.key.memberId, keyId: who.key.keyId }, who.key.scope, c.env.OPENCHAT_VERSION ?? 'unknown');
    // The method is the client's own word, so it is not logged; the tool is one of ours.
    return body === null ? c.body(null, 202) : c.json(body, status as 200);
  });

  // No stream to open and no session to end.
  app.on(['GET', 'DELETE'], ['/mcp', '/mcp/'], (c) => {
    requireOn(c);
    return c.json({ error: 'Use POST' }, 405, { allow: 'POST' });
  });
}
