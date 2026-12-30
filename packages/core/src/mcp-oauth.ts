/**
 * Connecting an AI assistant (ADR-0047): the installation is the OAuth authorization server for its own MCP server.
 * A client registers itself, a signed-in member allows it on the consent page, and it exchanges a code for tokens that
 * act as that member, on one workspace, at /mcp and nowhere else.
 */
import { generateOpaqueToken, hashOpaqueToken, signOAuthClient, signOAuthCode, toBase64Url, verifyOAuthClient, verifyOAuthCode, type OAuthClientClaims } from '@openchat/auth';
import { createMcpConnection, findMcpConnection, hasRoomForConnection, MAX_CONNECTIONS_PER_MEMBER, MCP_ACCESS_TTL_MS, rotateMcpTokens, touchApiKey, type ApiKeyPrincipal, type Principal, type WorkspaceContext } from '@openchat/database';
import { AppError } from '@openchat/shared';
import { API_KEY_REQUESTS } from './api-keys';
import { enforce, limitKey, limitKeyForIp, type AuthDeps } from './auth-flows';

export const MCP_ACCESS_PREFIX = 'oat_';
const MCP_REFRESH_PREFIX = 'ort_';
const SHOWN_CHARS = MCP_ACCESS_PREFIX.length + 8;
export const MCP_SCOPES = { read: 'openchat:read', write: 'openchat:write' } as const;

const MAX_CLIENT_NAME_CHARS = 60;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_CHARS = 300;
/** All of them together, so that a client_id still fits in an address and in a token. */
const MAX_REDIRECT_TOTAL_CHARS = 1500;
/** Editors that return to an address of their own. PKCE means that a code another app picked up is of no use to it. */
const EDITOR_SCHEMES = new Set(['cursor:', 'vscode:', 'vscode-insiders:', 'windsurf:']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An error in the form OAuth clients read (RFC 6749, section 5.2). */
export class OAuthError extends Error {
  constructor(readonly code: 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'unsupported_grant_type' | 'invalid_target' | 'invalid_redirect_uri' | 'invalid_client_metadata', message: string) {
    super(message);
    this.name = 'OAuthError';
  }
}

function parseRedirect(uri: string): URL | null {
  if (uri.length > MAX_REDIRECT_CHARS || !URL.canParse(uri)) return null;
  const url = new URL(uri);
  if (url.hash !== '' || uri.includes('#') || url.username !== '' || url.password !== '') return null;
  return url.protocol === 'https:' || EDITOR_SCHEMES.has(url.protocol) || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) ? url : null;
}

/** Exactly one that was registered. On the person's own computer the port may differ, as it is chosen at the time (RFC 8252). */
export function redirectMatches(registered: readonly string[], presented: string): boolean {
  if (registered.includes(presented)) return parseRedirect(presented) !== null;
  const url = parseRedirect(presented);
  if (!url || url.protocol !== 'http:') return false;
  return registered.some((uri) => {
    const known = parseRedirect(uri);
    return known?.protocol === 'http:' && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
  });
}

/** What the consent page and the list of connections show: the only thing known about a client. */
function hostOf(uri: string): string {
  const url = new URL(uri);
  if (EDITOR_SCHEMES.has(url.protocol)) return `${url.protocol}//`;
  return url.protocol === 'http:' ? 'localhost' : url.host;
}

/** Without characters that are invisible or change how the rest of a line reads. */
const cleanName = (name: unknown) => (typeof name === 'string' ? name.replace(/\p{C}/gu, '').trim().slice(0, MAX_CLIENT_NAME_CHARS).trim() : '');

/** RFC 7591. Nothing is stored: the client_id is what was registered, signed. */
export async function registerMcpClient(deps: Pick<AuthDeps, 'signingKey' | 'installationId'>, metadata: unknown) {
  const input = metadata !== null && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) throw new OAuthError('invalid_redirect_uri', `Give 1 to ${MAX_REDIRECT_URIS} redirect_uris`);
  if (!uris.every((uri): uri is string => typeof uri === 'string' && parseRedirect(uri) !== null)) throw new OAuthError('invalid_redirect_uri', 'A redirect URI must be https, or http on localhost');
  if (uris.join('').length > MAX_REDIRECT_TOTAL_CHARS) throw new OAuthError('invalid_redirect_uri', 'The redirect_uris are too long');
  const name = cleanName(input.client_name) || hostOf(uris[0]!);
  return {
    client_id: await signOAuthClient(deps.signingKey, { name, uris, installationId: deps.installationId }),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

export interface AuthorizationRequest {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  code_challenge: string;
  code_challenge_method: string;
  scope?: string | undefined;
  state?: string | undefined;
  resource?: string | undefined;
}

/** The MCP server's address, or the installation's, with or without a slash at the end. */
export function isOurResource(resource: string, origin: string): boolean {
  const bare = resource.replace(/\/+$/, '');
  return bare === origin || bare === `${origin}/mcp`;
}

/**
 * Refused with an error for the page rather than sent back to the client: until the address is known to be one that was
 * registered, nothing may be sent to it, and past that a client that gets these wrong cannot be helped by an answer.
 */
async function checkRequest(deps: Pick<AuthDeps, 'verificationKeys' | 'installationId'>, request: AuthorizationRequest, origin: string): Promise<OAuthClientClaims> {
  const client = await verifyOAuthClient(request.client_id, deps.verificationKeys, deps.installationId);
  if (!client) throw new AppError(400, 'unknown_client', 'This server does not know this app. Remove OpenChat from the app and add it again');
  if (!redirectMatches(client.uris, request.redirect_uri)) throw new AppError(400, 'invalid_redirect', 'The app asked to return to an address it did not register');
  if (request.response_type !== 'code' || request.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(request.code_challenge)) {
    throw new AppError(400, 'invalid_authorization_request', 'The app asked to connect in a way this server does not support');
  }
  if (request.resource !== undefined && !isOurResource(request.resource, origin)) throw new AppError(400, 'invalid_target', 'The app asked to connect to a different server');
  return client;
}

function answerTo(request: AuthorizationRequest, origin: string, params: Record<string, string>): string {
  const url = new URL(request.redirect_uri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (request.state !== undefined) url.searchParams.set('state', request.state);
  url.searchParams.set('iss', origin);
  return url.toString();
}

/** For the consent page: who is asking, and where Cancel goes. */
export async function describeAuthorization(deps: Pick<AuthDeps, 'verificationKeys' | 'installationId'>, request: AuthorizationRequest, origin: string) {
  const client = await checkRequest(deps, request, origin);
  return { client: { name: client.name, host: hostOf(request.redirect_uri) }, cancelTo: answerTo(request, origin, { error: 'access_denied' }) };
}

/** The member allowed it. The code goes to the client in the browser's next address. */
export async function approveAuthorization(deps: AuthDeps, ctx: WorkspaceContext, input: { sessionId: string; scope: 'read' | 'write'; request: AuthorizationRequest }, origin: string) {
  await checkRequest(deps, input.request, origin);
  const client = await hashOpaqueToken(input.request.client_id);
  if (!(await hasRoomForConnection(deps.db, ctx, client))) {
    throw new AppError(409, 'too_many_connections', `You can connect ${MAX_CONNECTIONS_PER_MEMBER} AI tools to a workspace. Disconnect one under Settings, Integrations`);
  }
  const code = await signOAuthCode(deps.signingKey, {
    sub: ctx.memberId,
    wid: ctx.workspaceId,
    sid: input.sessionId,
    scope: input.scope,
    client,
    uri: input.request.redirect_uri,
    challenge: input.request.code_challenge,
    iss: deps.installationId,
  });
  return { redirectTo: answerTo(input.request, origin, { code }) };
}

/** High, because the servers of Claude or ChatGPT ask for everyone who uses them. */
const TOKEN_REQUESTS_PER_IP = { limit: 600, windowSeconds: 60 };

/** `ort_<family>.<secret>`: the family stays for as long as the connection does, and the secret changes each time. */
const REFRESH_TOKEN = /^ort_([\w-]{43})\.([\w-]{43})$/;

async function newTokens(family = generateOpaqueToken()) {
  const access = `${MCP_ACCESS_PREFIX}${generateOpaqueToken()}`;
  const refresh = `${MCP_REFRESH_PREFIX}${family}.${generateOpaqueToken()}`;
  return { access, refresh, hashes: { accessHash: await hashOpaqueToken(access), refreshHash: await hashOpaqueToken(refresh), familyHash: await hashOpaqueToken(family) }, prefix: access.slice(0, SHOWN_CHARS) };
}

const tokenAnswer = (tokens: { access: string; refresh: string }, scope: 'read' | 'write') => ({
  access_token: tokens.access,
  token_type: 'Bearer' as const,
  expires_in: MCP_ACCESS_TTL_MS / 1000,
  refresh_token: tokens.refresh,
  scope: scope === 'write' ? `${MCP_SCOPES.read} ${MCP_SCOPES.write}` : MCP_SCOPES.read,
});

async function exchangeCode(deps: AuthDeps, form: URLSearchParams) {
  const badCode = () => new OAuthError('invalid_grant', 'The code is not valid, or has expired or been used');
  const clientId = form.get('client_id') ?? '';
  const client = await verifyOAuthClient(clientId, deps.verificationKeys, deps.installationId);
  // Claude and others register again on this, which is what a client from before a key rotation needs.
  if (!client) throw new OAuthError('invalid_client', 'Unknown client. Register again');
  const code = await verifyOAuthCode(form.get('code') ?? '', deps.verificationKeys, deps.installationId);
  if (!code) throw badCode();
  // Used up before anything else is checked, right or wrong. Longer than the code lasts, so it cannot come back.
  if (!(await deps.limiter.consume(await limitKey('oauth-code', code.jti), 1, 5 * 60)).allowed) throw badCode();
  const clientHash = await hashOpaqueToken(clientId);
  const verifier = form.get('code_verifier') ?? '';
  const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  if (code.client !== clientHash || code.uri !== form.get('redirect_uri') || code.challenge !== challenge) throw badCode();
  const tokens = await newTokens();
  const made = await createMcpConnection(
    deps.db,
    { workspaceId: code.wid, memberId: code.sub, sessionId: code.sid },
    { ...tokens.hashes, prefix: tokens.prefix, name: client.name, clientHash, clientHost: hostOf(code.uri), scope: code.scope },
  );
  if (made === 'refused') throw new OAuthError('invalid_grant', 'Not connected. You may have the most connections allowed: remove one in OpenChat, under Integrations');
  return tokenAnswer(tokens, code.scope);
}

/** The client is known by its hash alone, so rotating the signing key does not end connections. */
async function refreshTokens(deps: AuthDeps, form: URLSearchParams) {
  const presented = form.get('refresh_token') ?? '';
  const family = REFRESH_TOKEN.exec(presented)?.[1];
  if (!family) throw new OAuthError('invalid_grant', 'The refresh token is not valid. Connect again');
  const { hashes, prefix, ...tokens } = await newTokens(family);
  const rotated = await rotateMcpTokens(
    deps.db,
    { refreshHash: await hashOpaqueToken(presented), familyHash: hashes.familyHash, clientHash: await hashOpaqueToken(form.get('client_id') ?? '') },
    { accessHash: hashes.accessHash, refreshHash: hashes.refreshHash, prefix },
  );
  if (!rotated) throw new OAuthError('invalid_grant', 'The refresh token is not valid. Connect again');
  return tokenAnswer(tokens, rotated.scope);
}

export async function issueMcpTokens(deps: AuthDeps, form: URLSearchParams, origin: string, ip: string) {
  await enforce(deps.limiter, await limitKeyForIp(deps, 'oauth-token', ip), TOKEN_REQUESTS_PER_IP);
  const resource = form.get('resource');
  if (resource !== null && !isOurResource(resource, origin)) throw new OAuthError('invalid_target', 'This server issues tokens only for its own MCP server');
  switch (form.get('grant_type')) {
    case 'authorization_code':
      return exchangeCode(deps, form);
    case 'refresh_token':
      return refreshTokens(deps, form);
    default:
      throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }
}

/** The member behind a connection's access token. The limit is a key's, counted after the lookup, as for a key. */
export async function authenticateMcp(deps: Pick<AuthDeps, 'db' | 'limiter' | 'signIn'>, token: string, waitUntil: (work: Promise<unknown>) => void): Promise<{ principal: Principal; key: ApiKeyPrincipal }> {
  const key = token.length <= 200 ? await findMcpConnection(deps.db, await hashOpaqueToken(token), deps.signIn) : null;
  if (!key) throw new AppError(401, 'unauthorized', 'This connection has ended. Connect again');
  await enforce(deps.limiter, await limitKey('api-key', key.keyId), API_KEY_REQUESTS);
  waitUntil(touchApiKey(deps.db, key.keyId).catch(() => undefined));
  return { principal: { userId: key.userId, sessionId: `apikey:${key.keyId}`, email: key.email, name: key.name }, key };
}
