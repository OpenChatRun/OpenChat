/**
 * Who has a website open now (ADR-0032 part 2). One object per website. Each tab's details live in its socket's
 * attachment and nowhere else: when the socket closes, the row is gone. Nothing here is written to D1, and storage
 * holds only the workspace and until when someone is watching. The Worker checks the website, its switch and the
 * Origin before anything reaches this object, which has no route of its own.
 */
import { SITE_VISITOR_LIMITS } from '@openchat/api-contracts';
import { DurableObject } from 'cloudflare:workers';
import { hubName } from './visitor-events';
import type { RealtimeEnv } from './objects';

/** One tab. Survives hibernation with the socket. */
export interface SiteTab {
  id: string;
  page: string;
  onSiteSince: number;
  onPageSince: number;
  pages: number;
  referrer: string | null;
  country: string | null;
  language: string | null;
  mobile: boolean;
  visitorId: string | null;
  conversationId: string | null;
  /** The widget can show a member's message (ADR-0032 part 3). Absent on tabs that connected before it could. */
  canInvite?: boolean;
  /**
   * The hashed address (an IPv6 /64 counts as one), as the rate limiter keys it, so that one network cannot hold
   * the website's every socket. Never shown in the list. Absent on tabs from a Worker before it was sent.
   */
  net?: string;
  windowStart?: number;
  windowCount?: number;
}

/** What the Worker hands over with the upgrade. */
export interface SiteTabClaims extends Omit<SiteTab, 'windowStart' | 'windowCount'> {
  workspaceId: string;
  websiteId: string;
}

export const SITE_CLAIMS_HEADER = 'x-openchat-site-tab';

export interface SiteVisitorRow {
  id: string;
  page: string;
  onSiteSince: string;
  onPageSince: string;
  pages: number;
  referrer: string | null;
  country: string | null;
  language: string | null;
  mobile: boolean;
  visitorId: string | null;
  conversationId: string | null;
  canWrite: boolean;
}

export type SiteVisitorChange = { type: 'site_visitor.joined' | 'site_visitor.updated'; visitor: SiteVisitorRow } | { type: 'site_visitor.left'; id: string };

const SCOPE_KEY = 'scope';
const WATCHED_KEY = 'watchedUntil';
/** How long one read of the list keeps changes flowing to the hub. The page reads it again every minute. */
export const SITE_WATCH_MS = 120_000;
const SWEEP_MS = 60_000;
/** Three missed pings. */
const STALE_AFTER_MS = 90_000;
const MAX_FRAME_BYTES = 1024;
const FRAME_WINDOW_MS = 10_000;
const MAX_FRAMES_PER_WINDOW = 20;
/**
 * Page changes passed to the hub, for the whole website, in a window. The cap per address bounds one script; this
 * bounds many. Past it changes are dropped: the list is advisory, and the page reads it again every minute.
 */
const HUB_UPDATES_WINDOW_MS = 10_000;
export const HUB_UPDATES_PER_WINDOW = 50;
const PAGE = /^\/[^\s?#]*$/;

const tabOf = (socket: WebSocket) => socket.deserializeAttachment() as SiteTab | null;
const isOpen = (socket: WebSocket) => socket.readyState === WebSocket.OPEN;

export function siteVisitorsName(websiteId: string): string {
  return `site:${websiteId}`;
}

export function toRow(tab: SiteTab): SiteVisitorRow {
  return {
    id: tab.id,
    page: tab.page,
    onSiteSince: new Date(tab.onSiteSince).toISOString(),
    onPageSince: new Date(tab.onPageSince).toISOString(),
    pages: tab.pages,
    referrer: tab.referrer,
    country: tab.country,
    language: tab.language,
    mobile: tab.mobile,
    visitorId: tab.visitorId,
    conversationId: tab.conversationId,
    canWrite: tab.canInvite === true,
  };
}

export class SiteVisitors extends DurableObject<RealtimeEnv> {
  /** Read from storage once after each wake, so that most changes cost no storage read. */
  private watchedUntil: number | undefined;
  /** In memory: lost when the object sleeps, which starts a new window. */
  private updatesWindowStart = 0;
  private updatesInWindow = 0;

  constructor(ctx: DurableObjectState, env: RealtimeEnv) {
    super(ctx, env);
    // Answered by the runtime, without waking this object or billing duration.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter(isOpen);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket upgrade', { status: 426 });
    const raw = request.headers.get(SITE_CLAIMS_HEADER);
    if (!raw) return new Response('Missing claims', { status: 401 });
    const claims = JSON.parse(raw) as SiteTabClaims;
    const open = this.openSockets();
    // The widget works as before without this socket.
    if (open.length >= SITE_VISITOR_LIMITS.sockets) return new Response('Too many visitors', { status: 429 });
    // An office or a school can share one address, so this is generous; a script holding sockets open is not.
    if (claims.net && open.filter((socket) => tabOf(socket)?.net === claims.net).length >= SITE_VISITOR_LIMITS.socketsPerNetwork) return new Response('Too many tabs from one network', { status: 429 });
    if (!(await this.ctx.storage.get(SCOPE_KEY))) await this.ctx.storage.put(SCOPE_KEY, { workspaceId: claims.workspaceId, websiteId: claims.websiteId });

    const tab: SiteTab = { id: claims.id, page: claims.page, onSiteSince: claims.onSiteSince, onPageSince: claims.onPageSince, pages: claims.pages, referrer: claims.referrer, country: claims.country, language: claims.language, mobile: claims.mobile, visitorId: claims.visitorId, conversationId: claims.conversationId, ...(claims.canInvite ? { canInvite: true } : {}), ...(claims.net ? { net: claims.net } : {}) };
    // A duplicated tab copies its session storage, and with it the tab's ID.
    if (open.some((socket) => tabOf(socket)?.id === tab.id)) tab.id = `${tab.id.slice(0, 31)}.${crypto.randomUUID().slice(0, 8)}`;

    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(tab);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
    await this.tell({ type: 'site_visitor.joined', visitor: toRow(tab) });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tab = tabOf(socket);
    if (!tab) return;
    if (typeof message !== 'string' || message.length > MAX_FRAME_BYTES) {
      socket.close(1009, 'Frame too large');
      return;
    }
    const now = Date.now();
    const inWindow = tab.windowStart !== undefined && now - tab.windowStart < FRAME_WINDOW_MS;
    tab.windowStart = inWindow ? tab.windowStart! : now;
    tab.windowCount = (inWindow ? (tab.windowCount ?? 0) : 0) + 1;
    if (tab.windowCount > MAX_FRAMES_PER_WINDOW) {
      socket.close(4429, 'Too many frames');
      return;
    }
    const page = pageOf(message);
    if (page === null || page === tab.page) {
      socket.serializeAttachment(tab);
      return;
    }
    tab.page = page;
    tab.onPageSince = now;
    tab.pages = Math.min(tab.pages + 1, 100_000);
    socket.serializeAttachment(tab);
    if (now - this.updatesWindowStart >= HUB_UPDATES_WINDOW_MS) {
      this.updatesWindowStart = now;
      this.updatesInWindow = 0;
    }
    if (++this.updatesInWindow > HUB_UPDATES_PER_WINDOW) return;
    await this.tell({ type: 'site_visitor.updated', visitor: toRow(tab) });
  }

  override async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // Already complete.
    }
    await this.gone(socket);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    await this.gone(socket);
  }

  private async gone(socket: WebSocket): Promise<void> {
    const tab = tabOf(socket);
    if (tab) await this.tell({ type: 'site_visitor.left', id: tab.id });
  }

  /** Runs only while a socket is here, and drops tabs that stopped answering, which may never close by themselves. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const socket of this.openSockets()) {
      const lastSeen = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? tabOf(socket)?.onPageSince ?? 0;
      if (now - lastSeen <= STALE_AFTER_MS) continue;
      socket.close(1001, 'No ping');
      await this.gone(socket);
    }
    if (this.openSockets().length > 0) await this.ctx.storage.setAlarm(now + SWEEP_MS);
  }

  /** Changes go to the workspace's hub only while someone has the list open, so an unwatched site costs no more. */
  private async tell(change: SiteVisitorChange): Promise<void> {
    this.watchedUntil ??= (await this.ctx.storage.get<number>(WATCHED_KEY)) ?? 0;
    if (this.watchedUntil < Date.now()) return;
    const scope = await this.ctx.storage.get<{ workspaceId: string; websiteId: string }>(SCOPE_KEY);
    if (!scope) return;
    // Advisory: a lost change is mended when the page reads the list again.
    await this.env.WORKSPACE_HUB.getByName(hubName(scope.workspaceId))
      .siteVisitorChange(scope.websiteId, change)
      .catch(() => undefined);
  }

  /**
   * RPC (ADR-0032 part 3). Hands a member's message to one tab. The Worker built and signed the frame; this object
   * only finds the socket, and keeps nothing of it.
   */
  async invite(tabId: string, frame: string): Promise<'sent' | 'gone' | 'unsupported'> {
    const socket = this.openSockets().find((candidate) => tabOf(candidate)?.id === tabId);
    const tab = socket && tabOf(socket);
    if (!socket || !tab) return 'gone';
    if (tab.canInvite !== true) return 'unsupported';
    try {
      socket.send(frame);
      return 'sent';
    } catch {
      return 'gone';
    }
  }

  /** RPC. The list, the most recent page first, and keeps changes flowing to the hub for a while. */
  async snapshot(options: { watch: boolean }): Promise<{ total: number; visitors: SiteVisitorRow[] }> {
    if (options.watch) {
      this.watchedUntil = Date.now() + SITE_WATCH_MS;
      await this.ctx.storage.put(WATCHED_KEY, this.watchedUntil);
    }
    const tabs = this.openSockets().flatMap((socket) => tabOf(socket) ?? []);
    tabs.sort((a, b) => b.onPageSince - a.onPageSince);
    return { total: tabs.length, visitors: tabs.slice(0, SITE_VISITOR_LIMITS.listed).map(toRow) };
  }
}

function pageOf(message: string): string | null {
  try {
    const frame = JSON.parse(message) as { type?: unknown; data?: { page?: unknown } } | null;
    const page = frame?.type === 'page' ? frame.data?.page : undefined;
    return typeof page === 'string' && page.length <= SITE_VISITOR_LIMITS.pageChars && PAGE.test(page) ? page : null;
  } catch {
    return null;
  }
}
