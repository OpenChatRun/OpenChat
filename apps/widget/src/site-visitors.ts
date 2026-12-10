/**
 * Puts this tab on the website's Visitors page while it is open (ADR-0032 part 2), when the website turned that on.
 * Never before consent, never with Global Privacy Control, and only after a few seconds on the page. The server keeps
 * nothing: the row goes when this socket closes. The visit's start, page count and referring host are counted here,
 * in session storage, which ends with the tab.
 */

/** A visit ends after this long without a page, as web analytics count one. */
export const VISIT_GAP_MS = 30 * 60 * 1000;
export const CONNECT_AFTER_MS = 3000;
const PING_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
/** Attempts in a row that did not stay open, after which this page stops trying. */
const MAX_FAILURES = 6;
/** A socket that stayed open this long was not a failure. */
const STEADY_MS = 30_000;

export interface Visit {
  tab: string;
  since: number;
  pages: number;
  last: number;
  page: string;
  ref?: string;
}

/** The visit after a page: the same one, a page further on, unless the last page was long ago. */
export function nextVisit(previous: Visit | null, input: { now: number; page: string; referrerHost: string | null; newTab: () => string }): Visit {
  const { now, page } = input;
  if (previous && now - previous.last <= VISIT_GAP_MS) {
    return { ...previous, last: now, page, pages: previous.page === page ? previous.pages : previous.pages + 1 };
  }
  return { tab: previous?.tab ?? input.newTab(), since: now, pages: 1, last: now, page, ...(input.referrerHost ? { ref: input.referrerHost } : {}) };
}

/** Another site's host, never its path. Nothing for the site itself or a link without one. */
export function referrerHost(referrer: string, ownHost: string): string | null {
  try {
    const host = new URL(referrer).hostname.toLowerCase();
    return host && host !== ownHost.toLowerCase() && /^[a-z0-9.-]{1,253}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

export function siteVisitorsUrl(apiUrl: string, websiteKey: string, visit: Visit, extra: { language: string | null; mobile: boolean; ticket: string | null }): string {
  const url = new URL('/api/v1/widget/site-visitors', apiUrl);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  const query = url.searchParams;
  query.set('websiteKey', websiteKey);
  query.set('tab', visit.tab);
  query.set('page', visit.page.slice(0, 500));
  query.set('since', String(visit.since));
  query.set('pages', String(Math.min(visit.pages, 100_000)));
  if (visit.ref) query.set('ref', visit.ref);
  if (extra.language && /^[A-Za-z0-9-]{1,35}$/.test(extra.language)) query.set('lang', extra.language);
  query.set('mobile', extra.mobile ? '1' : '0');
  if (extra.ticket) query.set('ticket', extra.ticket);
  // This widget can show a member's message written from the Visitors page (ADR-0032 part 3).
  query.set('invites', '1');
  return url.href;
}

interface SocketLike {
  send(data: string): void;
  close(): void;
  readyState: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** A member's message, from the Visitors page (ADR-0032 part 3). The token goes back with the visitor's answer. */
export interface Invite {
  token: string;
  content: string;
  name: string | null;
}

/** The invite in a frame from the server, or null for anything else. */
export function inviteOf(data: unknown): Invite | null {
  if (typeof data !== 'string' || data === 'pong') return null;
  try {
    const frame = JSON.parse(data) as { type?: unknown; data?: { token?: unknown; content?: unknown; name?: unknown } } | null;
    const invite = frame?.type === 'invite' ? frame.data : undefined;
    if (!invite || typeof invite.token !== 'string' || typeof invite.content !== 'string' || !invite.content) return null;
    return { token: invite.token, content: invite.content, name: typeof invite.name === 'string' && invite.name ? invite.name : null };
  } catch {
    return null;
  }
}

export interface SiteVisitorsDeps {
  url: (ticket: string | null) => string;
  /** A realtime ticket for the visitor's conversation, if they have one, so that the team sees who this is. */
  ticket: () => Promise<string | null>;
  openSocket: (url: string) => SocketLike;
  onInvite?: (invite: Invite) => void;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export function createSiteVisitors(deps: SiteVisitorsDeps) {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let socket: SocketLike | null = null;
  let started = false;
  let stopped = false;
  let failures = 0;
  let timer: unknown = null;
  let ping: unknown = null;

  const schedule = (run: () => void, ms: number) => {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      run();
    }, ms);
  };

  const keepPinging = () => {
    ping = setTimer(() => {
      if (socket?.readyState === 1) socket.send('ping');
      keepPinging();
    }, PING_MS);
  };

  const connect = async () => {
    if (stopped) return;
    const ticket = await deps.ticket().catch(() => null);
    if (stopped) return;
    let opened: SocketLike;
    try {
      opened = deps.openSocket(deps.url(ticket));
    } catch {
      return;
    }
    socket = opened;
    opened.onmessage = (event) => {
      const invite = inviteOf(event.data);
      if (invite) deps.onInvite?.(invite);
    };
    const openedAt = now();
    opened.onclose = () => {
      if (socket !== opened) return;
      socket = null;
      if (stopped) return;
      failures = now() - openedAt >= STEADY_MS ? 1 : failures + 1;
      if (failures >= MAX_FAILURES) return;
      schedule(() => void connect(), Math.min(MAX_BACKOFF_MS, 5000 * 2 ** (failures - 1)));
    };
  };

  return {
    /** Connects after a few seconds on the page. Calling it again does nothing. */
    start() {
      if (started || stopped) return;
      started = true;
      schedule(() => void connect(), CONNECT_AFTER_MS);
      keepPinging();
    },
    /** A page changed without loading. */
    page(path: string) {
      if (socket?.readyState === 1) socket.send(JSON.stringify({ v: 1, type: 'page', data: { page: path.slice(0, 500) } }));
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      if (ping !== null) clearTimer(ping);
      socket?.close();
      socket = null;
    },
  };
}
