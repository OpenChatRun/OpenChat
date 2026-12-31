/**
 * The first defence against floods: a cap on request bodies, and limits checked before a request costs a database read.
 *
 * AuthGuard keeps the counts. Cloudflare's rate limiting binding was tried and lags too far behind: on real Cloudflare
 * thousands of requests in ten seconds passed it. To keep AuthGuard cheap, an isolate takes several requests' worth at a
 * time and hands them out from memory, and remembers a refusal until it ends. See docs/operations/abuse-limits.md.
 */
import { enforce, ipLimitValue, limitKey } from '@openchat/core';
import { AppError, createLogger, readAbuseLimits, readBodyUpTo } from '@openchat/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { limiterFor, type AppEnv } from './context';
import type { Env } from './env';

/**
 * Over ten seconds rather than a minute, so that a burst is cut short and a refused client is soon let back in. `lease`
 * is how many one isolate takes at a time: small, because a burst spreads over dozens of isolates, and what they hold unused is lost from the limit.
 */
const REQUEST_LIMITS = {
  open: { limit: 100, lease: 2 },
  key: { limit: 500, lease: 5 },
  person: { limit: 300, lease: 3 },
} as const;
const WINDOW_SECONDS = 10;
/** More keys than this at once means an attack from many addresses. Starting again keeps memory bounded. */
const MAX_KEYS = 10_000;
/** A lease not back by now is not coming, for example because its request was cancelled. */
const LEASE_WAIT_MS = 2_000;

interface Held {
  /** Requests this isolate may still let through, until `until`. */
  left: number;
  until: number;
  refused: boolean;
  leasingUntil: number;
}
const held = new Map<string, Held>();

/** For tests, which share one isolate. */
export const forgetRequestCounts = () => held.clear();

async function enforceRequestLimit(env: Env, name: keyof typeof REQUEST_LIMITS, value: string): Promise<void> {
  if (env.ENVIRONMENT === 'development' && env.REQUEST_LIMITS === 'off') return;
  const { limit, lease } = REQUEST_LIMITS[name];
  const id = `${name}:${value}`;
  const now = Date.now();
  if (held.size >= MAX_KEYS && !held.has(id)) held.clear();
  const mine = held.get(id) ?? { left: 0, until: 0, refused: false, leasingUntil: 0 };
  held.set(id, mine);

  const refuse = (): never => {
    throw new AppError(429, 'rate_limited', 'Too many requests. Try again in a few seconds', { retryAfterSeconds: Math.max(1, Math.ceil((mine.until - Date.now()) / 1000)) });
  };
  if (mine.until > now) {
    if (mine.refused) refuse();
    if (mine.left > 0) {
      mine.left--;
      return;
    }
  }

  // One request takes the lease. Others that arrive before it is back count only themselves: a page's requests come
  // together, and one request cannot wait for another's answer.
  const leasing = mine.leasingUntil <= now;
  if (leasing) mine.leasingUntil = now + LEASE_WAIT_MS;
  const cost = leasing ? lease : 1;
  let answer: { allowed: boolean; retryAfterSeconds: number };
  try {
    answer = await limiterFor(env).consume(await limitKey(`requests-${name}`, value), limit, WINDOW_SECONDS, cost);
  } catch (error) {
    // Too busy to count means that this key is flooding. Any other failure must not close the API.
    if ((error as { overloaded?: boolean }).overloaded !== true) return;
    answer = { allowed: false, retryAfterSeconds: WINDOW_SECONDS };
  } finally {
    if (leasing) mine.leasingUntil = 0;
  }
  const until = Date.now() + answer.retryAfterSeconds * 1000;
  if (answer.allowed) {
    if (leasing) Object.assign(mine, { left: cost - 1, until, refused: false });
    return;
  }
  // Logged once an isolate and window, so that a flood does not fill the logs.
  if (!mine.refused || mine.until <= Date.now()) createLogger().warn('request_limit_reached', { errorCode: name });
  Object.assign(mine, { left: 0, until, refused: true });
  refuse();
}

const address = (c: Context<AppEnv>) => ipLimitValue(c.req.header('cf-connecting-ip') ?? 'unknown', readAbuseLimits(c.env).ipv6Prefix);

/** For what anyone can ask without signing in, and which reads the database. */
export const limitOpenRequests = (c: Context<AppEnv>) => enforceRequestLimit(c.env, 'open', address(c));

/**
 * Before an API key or an AI tool's token is looked up, so that made-up ones cannot reach the database without end.
 * High, because services such as Zapier call for many customers from few addresses. Each real key has its own limit too.
 */
export const limitKeyLookups = (c: Context<AppEnv>) => enforceRequestLimit(c.env, 'key', address(c));

/** Everything one signed-in person asks for, on all their devices. */
export const limitPerson = (env: Env, userId: string) => enforceRequestLimit(env, 'person', userId);

const HEAVY_READS = { limit: 60, windowSeconds: 60 };
/**
 * The reads that cost the shared database most, each counted by itself, for a person and their API keys together. Few,
 * so each is counted as it comes.
 */
export const limitHeavyRead = async (c: Context<AppEnv>, kind: 'conversation-search' | 'contact-search' | 'analytics' | 'contact-export') =>
  enforce(limiterFor(c.env), await limitKey(`heavy-${kind}`, c.get('principal').userId), HEAVY_READS);

/** Far above the largest real body, a help article of 20,000 characters, and what the channels' webhooks allow themselves. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** Files have their own limits, checked after sign-in and against the declared length, which these routes require. */
const FILE_ROUTES = /\/(attachments|help\/assets|help\/drafts\/[^/]+\/files)$/;

/**
 * Refuses a body that is too large before anything reads it. With no Content-Length, the body is read here up to the
 * cap and passed on. `skip` is for requests this Worker made itself.
 */
export const capBody = (skip: (request: Request) => boolean): MiddlewareHandler<AppEnv> => async (c, next) => {
  const request = c.req.raw;
  if (!request.body || FILE_ROUTES.test(c.req.path) || skip(request)) return next();
  const tooLarge = () => new AppError(413, 'too_large', 'The request is too large');
  const declared = c.req.header('content-length');
  if (declared !== undefined) {
    if (!(Number(declared) <= MAX_BODY_BYTES)) throw tooLarge();
    return next();
  }
  const bytes = await readBodyUpTo(new Response(request.body), MAX_BODY_BYTES);
  if (bytes === null) throw tooLarge();
  c.req.raw = new Request(request, { body: bytes });
  return next();
};
