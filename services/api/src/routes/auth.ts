import {
  confirmEmailVerificationRoute,
  confirmPasswordResetRoute,
  getMeRoute,
  updateMeRoute,
  loginRoute,
  loginWithCodeRoute,
  logoutRoute,
  requestLoginCodeRoute,
  refreshRoute,
  requestPasswordResetRoute,
} from '@openchat/api-contracts';
import { authenticate, authenticateApiKey, isApiKey, completeEmailVerification, completePasswordReset, getMe, login, loginWithCode, logout, passwordChangedJob, refresh, refuseIfSsoOnly, requestLoginCode, requestPasswordReset, updateMe, type IssuedTokens } from '@openchat/core';
import { sendsEmail } from '../background';
import { dispatchSoon } from '../dispatch';
import { AppError } from '@openchat/shared';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { authDeps, type App, type AppEnv } from '../context';
import { limitKeyLookups, limitOpenRequests, limitPerson } from '../request-limits';

/**
 * `__Host-` makes the browser refuse the cookie unless it is Secure, has Path=/ and names no Domain, so a sibling
 * subdomain cannot set or shadow it. The prefix needs Path=/; the cookie is HttpOnly and SameSite=Strict, and only the
 * refresh route reads it.
 */
const REFRESH_COOKIE = '__Host-oc_refresh';
const COOKIE_PATH = '/';
/** The name and path before 1.9.6. Still read, so nobody is signed out by the rename, and cleared on the next refresh. */
const OLD_REFRESH_COOKIE = 'oc_refresh';
const OLD_COOKIE_PATH = '/api/v1/auth';
const DASHBOARD_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

function clearRefreshCookies(c: Context<AppEnv>) {
  deleteCookie(c, REFRESH_COOKIE, { path: COOKIE_PATH, secure: true });
  deleteCookie(c, OLD_REFRESH_COOKIE, { path: OLD_COOKIE_PATH, secure: true });
}

export const clientIp = (c: Context<AppEnv>) => c.req.header('cf-connecting-ip') ?? 'unknown';

/** The dashboard keeps its refresh token in a cookie that scripts cannot read. Mobile holds it directly. */
export function tokenResponse(c: Context<AppEnv>, tokens: IssuedTokens) {
  const { accessToken, accessTokenExpiresAt, refreshToken, clientType } = tokens;
  if (clientType === 'mobile') return { accessToken, accessTokenExpiresAt, refreshToken };
  setCookie(c, REFRESH_COOKIE, refreshToken, { httpOnly: true, secure: true, sameSite: 'Strict', path: COOKIE_PATH, maxAge: DASHBOARD_COOKIE_MAX_AGE });
  if (getCookie(c, OLD_REFRESH_COOKIE)) deleteCookie(c, OLD_REFRESH_COOKIE, { path: OLD_COOKIE_PATH, secure: true });
  return { accessToken, accessTokenExpiresAt };
}

/** Sets `principal`. Everything behind this has a live session and an enabled user. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
  if (!token) throw new AppError(401, 'unauthorized', 'Sign in again');
  c.set('principal', await authenticate(await authDeps(c.env), token, (userId) => limitPerson(c.env, userId)));
  await next();
};

type KeyHolder = Awaited<ReturnType<typeof authenticateApiKey>>;
/**
 * Requests the MCP server makes to this app itself (ADR-0047), with who they act as. Known by the object, which only
 * code in this Worker can hold, so nothing sent from outside can be one.
 */
const internalRequests = new WeakMap<Request, KeyHolder>();
export const actAs = (request: Request, who: KeyHolder) => void internalRequests.set(request, who);
export const isInternal = (request: Request) => internalRequests.has(request);

/**
 * For /api/v1/workspaces: a person's access token, or an API key (ADR-0033). A key works only under its own
 * workspace, never on the API keys routes, and a read key only with GET. Another workspace's path is a 404, as
 * for a person who is not a member.
 */
export const requireWorkspaceAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const internal = internalRequests.get(c.req.raw);
  if (internal) return withKey(c, next, internal);
  const header = c.req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
  if (!token) throw new AppError(401, 'unauthorized', 'Sign in again');
  if (!isApiKey(token)) {
    c.set('principal', await authenticate(await authDeps(c.env), token, (userId) => limitPerson(c.env, userId)));
    return next();
  }
  if (c.env.API_KEYS === 'off') throw new AppError(401, 'unauthorized', 'API keys are turned off on this installation');
  await limitKeyLookups(c);
  return withKey(c, next, await authenticateApiKey(await authDeps(c.env), token, (work) => c.executionCtx.waitUntil(work)));
};

/** What a key may reach, whether it came with the request or an AI assistant's connection stands behind it. */
async function withKey(c: Context<AppEnv>, next: Next, { principal, key }: KeyHolder) {
  // The path as the router matched it: decoded, so `api%2Dkeys` is `api-keys` here too.
  const [, workspaceId, ...rest] = c.req.path.slice('/api/v1/workspaces'.length).split('/');
  if (!workspaceId) throw new AppError(403, 'api_key_not_allowed', 'An API key works only on its own workspace');
  if (workspaceId !== key.workspaceId) throw new AppError(404, 'not_found', 'Not found');
  if (rest[0] === 'api-keys') throw new AppError(403, 'api_key_not_allowed', 'API keys are managed by a signed-in person');
  if (key.scope === 'read' && c.req.method !== 'GET' && c.req.method !== 'HEAD') throw new AppError(403, 'api_key_read_only', 'This API key can only read');
  c.set('principal', principal);
  c.set('apiKeyId', key.keyId);
  await next();
}

/** The API keys routes check this themselves as well, so no spelling of the path lets a key make or revoke keys. */
export function refuseApiKey(c: Context<AppEnv>, title = 'API keys are managed by a signed-in person') {
  if (c.get('apiKeyId')) throw new AppError(403, 'api_key_not_allowed', title);
}

/** The cookie is sent automatically, so a cookie-based refresh must also prove it came from our own pages. */
function assertSameOrigin(c: Context<AppEnv>) {
  const origin = c.req.header('origin');
  if (!origin || origin !== new URL(c.req.url).origin) throw new AppError(403, 'bad_origin', 'Request origin is not allowed');
}

export function registerAuthRoutes(app: App) {
  app.openapi(loginRoute, async (c) => {
    const body = c.req.valid('json');
    const tokens = await login(await authDeps(c.env), {
      email: body.email,
      password: body.password,
      clientType: body.clientType,
      clientLabel: body.clientLabel ?? null,
      ip: clientIp(c),
    });
    return c.json(tokenResponse(c, tokens), 200);
  });

  app.openapi(requestLoginCodeRoute, async (c) => {
    if (!sendsEmail(c.env)) throw new AppError(409, 'email_codes_unavailable', 'This server cannot send email, so sign in with your password');
    const { email } = c.req.valid('json');
    const deps = await authDeps(c.env);
    refuseIfSsoOnly(deps);
    // As for a reset: answered before any account lookup, so that timing does not reveal whether the account exists.
    c.executionCtx.waitUntil(
      requestLoginCode(deps, { email, ip: clientIp(c) }).catch((error: unknown) => {
        c.get('log').error('login_code_request_failed', { errorName: (error as Error).name });
      }),
    );
    return c.body(null, 202);
  });

  app.openapi(loginWithCodeRoute, async (c) => {
    const body = c.req.valid('json');
    const tokens = await loginWithCode(await authDeps(c.env), { email: body.email, code: body.code, clientType: body.clientType, clientLabel: body.clientLabel ?? null, ip: clientIp(c) });
    return c.json(tokenResponse(c, tokens), 200);
  });

  app.openapi(refreshRoute, async (c) => {
    const bodyToken = c.req.valid('json')?.refreshToken;
    const cookieToken = getCookie(c, REFRESH_COOKIE) ?? getCookie(c, OLD_REFRESH_COOKIE);
    const presented = bodyToken ?? cookieToken;
    if (!presented) throw new AppError(401, 'unauthorized', 'Sign in again');
    if (!bodyToken) assertSameOrigin(c);
    // Outside the try: being asked to wait must not clear the cookie.
    await limitOpenRequests(c);
    const deps = await authDeps(c.env);
    try {
      return c.json(tokenResponse(c, await refresh(deps, presented)), 200);
    } catch (error) {
      // Only when the cookie was what failed. A bad body token says nothing about the cookie. Kept with SSO_ONLY
      // (ADR-0050), which may only be refusing it for now.
      if (!bodyToken && !deps.signIn?.only) clearRefreshCookies(c);
      throw error;
    }
  });

  app.use(logoutRoute.path, requireAuth);
  app.openapi(logoutRoute, async (c) => {
    // The session's open sockets close now, or at the next sweep if this isolate dies first.
    const ended = await logout(await authDeps(c.env), c.get('principal').sessionId);
    for (const workspaceId of new Set(ended.map((row) => row.workspaceId))) {
      dispatchSoon(c, workspaceId, ended.filter((row) => row.workspaceId === workspaceId).map((row) => row.memberId));
    }
    clearRefreshCookies(c);
    return c.body(null, 204);
  });

  app.openapi(requestPasswordResetRoute, async (c) => {
    const { email } = c.req.valid('json');
    const deps = await authDeps(c.env);
    refuseIfSsoOnly(deps);
    // Answered before any account lookup, so that timing does not reveal whether the account exists.
    c.executionCtx.waitUntil(
      requestPasswordReset(deps, { email, ip: clientIp(c) }).catch((error: unknown) => {
        c.get('log').error('password_reset_request_failed', { errorName: (error as Error).name });
      }),
    );
    return c.body(null, 202);
  });

  app.openapi(confirmPasswordResetRoute, async (c) => {
    const { token, password } = c.req.valid('json');
    const deps = await authDeps(c.env);
    const userId = await completePasswordReset(deps, { token, password, ip: clientIp(c) });
    // The password has changed by now, so a queue that fails must not say otherwise.
    if (sendsEmail(c.env)) {
      c.executionCtx.waitUntil(
        deps.emailJobs.send(passwordChangedJob(userId)).catch((error: unknown) => {
          c.get('log').error('password_changed_email_failed', { errorName: (error as Error).name });
        }),
      );
    }
    return c.body(null, 204);
  });

  app.openapi(confirmEmailVerificationRoute, async (c) => {
    const { token } = c.req.valid('json');
    await completeEmailVerification(await authDeps(c.env), { token, ip: clientIp(c) });
    return c.body(null, 204);
  });

  app.use(getMeRoute.path, requireAuth);
  app.openapi(getMeRoute, async (c) => c.json(await getMe(await authDeps(c.env), c.get('principal')), 200));
  app.openapi(updateMeRoute, async (c) => c.json(await updateMe(await authDeps(c.env), c.get('principal'), c.req.valid('json')), 200));
}
