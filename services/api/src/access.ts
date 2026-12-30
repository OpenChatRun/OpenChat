/**
 * The staff side behind Cloudflare Access (ADR-0048). An operator who wants the dashboard and the staff API reached
 * only from devices enrolled in their Zero Trust organisation, through Cloudflare's client (WARP), puts an Access
 * application in front of the installation. Access then signs every request it lets through. This checks that
 * signature in the Worker, so that an address Access does not cover, such as workers.dev, opens nothing.
 */
import type { MiddlewareHandler } from 'hono';
import { AppError } from '@openchat/shared';
import type { AppEnv } from './context';
import type { Env } from './env';

/** Cloudflare's header. It replaces whatever a client sent under this name, but only on a hostname Access covers. */
const ASSERTION_HEADER = 'cf-access-jwt-assertion';
const TEAM = /^[a-z0-9][a-z0-9-]{0,62}$/;
const AUDIENCE = /^[a-f0-9]{64}$/;
/** Clocks differ a little. Cloudflare's tokens last minutes to weeks, so a minute either way changes nothing. */
const CLOCK_SKEW_SECONDS = 60;
/** An unknown key is asked for again at most this often, so that made-up key IDs cannot make the Worker fetch for each. */
const REFETCH_AFTER_MS = 60_000;
/** Access rotates its key every six weeks and keeps the old one a week. A day keeps a removed key from being trusted for long. */
const KEYS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_TOKEN_CHARS = 8192;

export interface AccessSettings {
  /** The Zero Trust team name: `acme` of acme.cloudflareaccess.com. */
  team: string;
  /** The Access application's audience tag. A token for another application of the same team is refused. */
  audience: string;
}

/** Null when the lock is off. Half a setting, or a malformed one, is a fault that refuses staff requests, not an open door. */
export function accessSettings(env: Pick<Env, 'ACCESS_TEAM' | 'ACCESS_AUD'>): AccessSettings | null {
  if (!env.ACCESS_TEAM && !env.ACCESS_AUD) return null;
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD || !TEAM.test(env.ACCESS_TEAM) || !AUDIENCE.test(env.ACCESS_AUD)) {
    throw new AppError(503, 'not_configured', 'Cloudflare Access is not set up correctly on this installation');
  }
  return { team: env.ACCESS_TEAM, audience: env.ACCESS_AUD };
}

/**
 * What visitors, and the services that call in, must reach without Cloudflare's client: the widget, the channels'
 * webhooks, the unsubscribe link, and the socket, whose ticket is its proof (a staff ticket is only given behind the
 * lock). Everything else under /api, and /mcp, is the staff side. Compared with the path as the router reads it.
 */
const PUBLIC_API = [/^\/api\/v1\/widget\//, /^\/api\/v1\/(whatsapp|messenger|telegram)\/webhook\//, /^\/api\/v1\/slack\/(events|interactions)$/, /^\/api\/v1\/unsubscribe$/, /^\/api\/v1\/realtime\/connect$/];

export function isStaffPath(path: string): boolean {
  if (path !== '/mcp' && !path.startsWith('/mcp/') && path !== '/api' && !path.startsWith('/api/')) return false;
  return !PUBLIC_API.some((pattern) => pattern.test(path));
}

interface Jwk extends JsonWebKey {
  kid?: string;
}
interface LoadedKeys {
  team: string;
  keys: Map<string, CryptoKey>;
  loadedAt: number;
}
let loaded: LoadedKeys | undefined;
let lastFetchAt = 0;

/** For tests: one isolate runs them all. */
export function forgetAccessKeys() {
  loaded = undefined;
  lastFetchAt = 0;
}

async function fetchKeys(team: string, now: number): Promise<LoadedKeys> {
  lastFetchAt = now;
  // 'manual', not 'error': Workers refuses 'error' without a compatibility flag, and a redirect is not `ok`, so it is refused below.
  const response = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'manual' });
  if (!response.ok) throw new Error(`certs answered ${response.status}`);
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid || jwk.kty !== 'RSA') continue;
    keys.set(jwk.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n!, e: jwk.e!, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  if (keys.size === 0) throw new Error('certs held no key');
  loaded = { team, keys, loadedAt: now };
  return loaded;
}

async function keyFor(team: string, kid: string, now: number): Promise<CryptoKey | undefined> {
  const fresh = loaded && loaded.team === team && now - loaded.loadedAt < KEYS_MAX_AGE_MS ? loaded : undefined;
  const known = fresh?.keys.get(kid);
  if (known) return known;
  // Not known, or the keys are old: ask, unless we just did.
  if (fresh && now - lastFetchAt < REFETCH_AFTER_MS) return undefined;
  try {
    return (await fetchKeys(team, now)).keys.get(kid);
  } catch {
    // Old keys are better than none while Cloudflare's address is unreachable, and a removed key is one it retired on schedule.
    if (loaded && loaded.team === team) return loaded.keys.get(kid);
    throw new AppError(503, 'access_unavailable', "Cloudflare Access's keys could not be read. Please try again", { retryAfterSeconds: 5 });
  }
}

const decodeSegment = (segment: string) => Uint8Array.from(atob(segment.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));

function parseJson(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(decodeSegment(segment)));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** True only for a token Cloudflare Access signed, for this team and this application, that is in date. */
export async function verifyAccessToken(settings: AccessSettings, token: string, now = Date.now()): Promise<boolean> {
  if (token.length > MAX_TOKEN_CHARS) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  const [head, body, signature] = parts as [string, string, string];
  const header = parseJson(head);
  const claims = parseJson(body);
  // Only the algorithm Access uses. A token that names another, or none, is not looked at further.
  if (!header || !claims || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 128) return false;

  const seconds = now / 1000;
  if (claims.iss !== `https://${settings.team}.cloudflareaccess.com`) return false;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(settings.audience)) return false;
  if (typeof claims.exp !== 'number' || claims.exp <= seconds - CLOCK_SKEW_SECONDS) return false;
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > seconds + CLOCK_SKEW_SECONDS)) return false;

  const key = await keyFor(settings.team, header.kid, now);
  if (!key) return false;
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decodeSegment(signature), new TextEncoder().encode(`${head}.${body}`));
}

/**
 * Refuses a staff request that Cloudflare Access did not let through. Who the person is, and what they may do, is
 * still decided by their OpenChat sign-in afterwards: this is a second lock, not a second account.
 * `isInternal` names the requests the Worker makes to itself, which never left it.
 */
export function requireAccess(isInternal: (request: Request) => boolean): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.env.ACCESS_TEAM && !c.env.ACCESS_AUD) return next();
    if (isInternal(c.req.raw) || !isStaffPath(c.req.path)) return next();
    const settings = accessSettings(c.env)!;
    const token = c.req.header(ASSERTION_HEADER);
    if (!token || !(await verifyAccessToken(settings, token))) {
      throw new AppError(403, 'access_required', "This installation's team side is reached through Cloudflare Access. Connect Cloudflare's client on this device, then open the address your team uses");
    }
    return next();
  };
}
