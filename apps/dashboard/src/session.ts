/**
 * The access token lives only in this module's memory. The refresh token is an HttpOnly cookie that scripts
 * cannot read. A refresh token presented twice revokes the session, so refreshes must never overlap: one
 * promise within this tab, and a Web Lock across tabs. See docs/architecture/security.md.
 */
export interface SessionDeps {
  fetch: typeof globalThis.fetch;
  /** Absent in browsers without Web Locks, where only this tab's refreshes are serialised. */
  locks?: Pick<LockManager, 'request'> | undefined;
}

const LOCK_NAME = 'openchat-refresh';
// Tokens are refreshed a little before they expire, so another tab's fresh token is not wasted.
const EXPIRY_MARGIN_MS = 30_000;

export function createSession(deps: SessionDeps) {
  let accessToken: string | null = null;
  let expiresAt = 0;
  let inFlight: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();

  const set = (token: string | null, expiry: number) => {
    const changed = (token === null) !== (accessToken === null);
    accessToken = token;
    expiresAt = expiry;
    if (changed) for (const listener of listeners) listener();
  };

  async function callRefresh(): Promise<boolean> {
    let response: Response;
    try {
      response = await deps.fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // Offline is not signed out. The next request tries again.
      return false;
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) set(null, 0);
      return false;
    }
    const body = (await response.json()) as { accessToken: string; accessTokenExpiresAt: string };
    set(body.accessToken, Date.parse(body.accessTokenExpiresAt));
    return true;
  }

  function refresh(): Promise<boolean> {
    inFlight ??= (deps.locks ? (deps.locks.request(LOCK_NAME, callRefresh) as Promise<boolean>) : callRefresh()).finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    refresh,
    getAccessToken: async (): Promise<string | null> => {
      if (accessToken && Date.now() > expiresAt - EXPIRY_MARGIN_MS) await refresh();
      return accessToken;
    },
    signedIn: (token: string, expiry: string) => set(token, Date.parse(expiry)),
    signedOut: () => set(null, 0),
    isSignedIn: () => accessToken !== null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type Session = ReturnType<typeof createSession>;

/**
 * Ends the session at the server, then here. If the server was not told, the cookie still holds a working session, so
 * this throws and the person stays signed in: showing the sign-in page would say that they are out when they are not.
 */
export async function endSession(session: Pick<Session, 'isSignedIn' | 'signedOut'>, logout: () => Promise<void>, clear: () => void): Promise<void> {
  try {
    await logout();
  } catch (error) {
    // Signed out meanwhile: the session had ended already.
    if (session.isSignedIn()) throw error;
  }
  // Nothing from this account may remain for whoever signs in next.
  clear();
  session.signedOut();
}

/**
 * The HTTPS address of a page opened over plain HTTP, or null. Cloudflare serves the dashboard's files before the
 * Worker can redirect, unless the operator turned on Always Use HTTPS, and a password must not go out in the clear.
 */
export function secureAddress(location: Pick<Location, 'protocol' | 'hostname' | 'href'>): string | null {
  const local = location.hostname === 'localhost' || location.hostname.endsWith('.localhost') || location.hostname === '127.0.0.1' || location.hostname === '[::1]';
  return location.protocol === 'http:' && !local ? location.href.replace(/^http:/, 'https:') : null;
}

/** Reads a token from the URL fragment, then removes it so it stays out of history and screenshots. */
export function takeTokenFromUrl(location: Pick<Location, 'hash' | 'pathname'>, history: Pick<History, 'replaceState'>): string | null {
  const token = new URLSearchParams(location.hash.replace(/^#/, '')).get('token');
  if (token) history.replaceState(null, '', location.pathname);
  return token;
}

/** Where an AI tool sends the browser to be allowed (ADR-0047). */
export const AUTHORIZE_PATH = '/oauth/authorize';
const WAITING_KEY = 'openchat-authorize';
const WAITING_MS = 10 * 60 * 1000;

/** Kept for this tab only, and not for long, so that an old request does not come up at a later sign-in. */
export function keepAuthorizeAddress(location: Pick<Location, 'pathname' | 'search'>, storage: Pick<Storage, 'setItem'> = sessionStorage, now = Date.now()) {
  try {
    storage.setItem(WAITING_KEY, JSON.stringify({ to: location.pathname + location.search, until: now + WAITING_MS }));
  } catch {
    // Without storage, the person starts again from the tool after signing in with Google.
  }
}

/** Read once. Only ever the consent page's own address. */
export function takeAuthorizeAddress(storage: Pick<Storage, 'getItem' | 'removeItem'> = sessionStorage, now = Date.now()): string | null {
  try {
    const { to, until } = JSON.parse(storage.getItem(WAITING_KEY) ?? '{}') as { to?: unknown; until?: unknown };
    storage.removeItem(WAITING_KEY);
    return typeof to === 'string' && to.startsWith(`${AUTHORIZE_PATH}?`) && typeof until === 'number' && until > now ? to : null;
  } catch {
    return null;
  }
}
