import { describe, expect, it } from 'vitest';
import { CONNECT_AFTER_MS, createSiteVisitors, inviteOf, nextVisit, referrerHost, siteVisitorsUrl, VISIT_GAP_MS, type Invite } from './site-visitors';

describe('nextVisit', () => {
  const newTab = () => 'tab123456789';
  it('starts a visit with the referring host', () => {
    expect(nextVisit(null, { now: 1000, page: '/a', referrerHost: 'search.example', newTab })).toEqual({ tab: 'tab123456789', since: 1000, pages: 1, last: 1000, page: '/a', ref: 'search.example' });
  });
  it('counts a new page, not the same page again, and keeps the start and referrer', () => {
    const first = nextVisit(null, { now: 1000, page: '/a', referrerHost: 'search.example', newTab });
    const second = nextVisit(first, { now: 2000, page: '/b', referrerHost: null, newTab });
    expect(second).toMatchObject({ since: 1000, pages: 2, page: '/b', ref: 'search.example', last: 2000 });
    expect(nextVisit(second, { now: 3000, page: '/b', referrerHost: null, newTab }).pages).toBe(2);
  });
  it('starts again after half an hour without a page, in the same tab', () => {
    const first = nextVisit(null, { now: 1000, page: '/a', referrerHost: null, newTab });
    const later = nextVisit(first, { now: 1000 + VISIT_GAP_MS + 1, page: '/b', referrerHost: null, newTab: () => 'other' });
    expect(later).toMatchObject({ tab: 'tab123456789', since: 1000 + VISIT_GAP_MS + 1, pages: 1 });
  });
});

describe('referrerHost', () => {
  it('keeps another site host only', () => {
    expect(referrerHost('https://Search.Example/q?term=shoes', 'shop.example')).toBe('search.example');
    expect(referrerHost('https://shop.example/cart', 'shop.example')).toBeNull();
    expect(referrerHost('', 'shop.example')).toBeNull();
  });
});

describe('siteVisitorsUrl', () => {
  it('speaks WebSocket to the API, with no query of the page', () => {
    const url = new URL(siteVisitorsUrl('https://chat.example', 'key_1', { tab: 'tab123456789', since: 5, pages: 2, last: 5, page: '/p' }, { language: 'en-GB', mobile: true, ticket: null }));
    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toBe('/api/v1/widget/site-visitors');
    expect(Object.fromEntries(url.searchParams)).toEqual({ websiteKey: 'key_1', tab: 'tab123456789', page: '/p', since: '5', pages: '2', lang: 'en-GB', mobile: '1', invites: '1' });
  });
});

describe('inviteOf', () => {
  it('reads an invite frame, and refuses anything incomplete', () => {
    expect(inviteOf(JSON.stringify({ v: 1, type: 'invite', data: { token: 't', content: 'Hi', name: null } }))).toEqual({ token: 't', content: 'Hi', name: null });
    expect(inviteOf(JSON.stringify({ v: 1, type: 'invite', data: { token: 't', content: '' } }))).toBeNull();
    expect(inviteOf(JSON.stringify({ v: 1, type: 'invite', data: { content: 'Hi' } }))).toBeNull();
    expect(inviteOf('not json')).toBeNull();
    expect(inviteOf(new ArrayBuffer(2))).toBeNull();
  });
});

describe('createSiteVisitors', () => {
  function harness() {
    let clock = 0;
    const timers: { at: number; run: () => void; id: number }[] = [];
    let id = 0;
    const sockets: { url: string; sent: string[]; readyState: number; onopen: (() => void) | null; onclose: (() => void) | null; onmessage: ((event: { data: unknown }) => void) | null; send(d: string): void; close(): void }[] = [];
    const invites: Invite[] = [];
    const visitors = createSiteVisitors({
      url: (ticket) => `wss://x/?t=${ticket ?? ''}`,
      ticket: async () => 'tk',
      openSocket: (url) => {
        const socket = { url, sent: [] as string[], readyState: 1, onopen: null, onclose: null as (() => void) | null, onmessage: null as ((event: { data: unknown }) => void) | null, send(d: string) { this.sent.push(d); }, close() { this.readyState = 3; } };
        sockets.push(socket);
        return socket;
      },
      onInvite: (invite) => invites.push(invite),
      now: () => clock,
      setTimer: (run, ms) => { timers.push({ at: clock + ms, run, id: ++id }); return id; },
      clearTimer: (t) => { const i = timers.findIndex((x) => x.id === t); if (i >= 0) timers.splice(i, 1); },
    });
    const advance = async (ms: number) => {
      clock += ms;
      for (let due = timers.filter((t) => t.at <= clock); due.length > 0; due = timers.filter((t) => t.at <= clock)) {
        for (const t of due) { timers.splice(timers.indexOf(t), 1); t.run(); }
        await Promise.resolve(); await Promise.resolve();
      }
    };
    return { visitors, sockets, advance, invites };
  }

  it('waits a few seconds, connects with the ticket, sends pages and pings', async () => {
    const { visitors, sockets, advance } = harness();
    visitors.start();
    await advance(CONNECT_AFTER_MS - 1);
    expect(sockets).toHaveLength(0);
    await advance(1);
    expect(sockets[0]!.url).toBe('wss://x/?t=tk');
    visitors.page('/next');
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({ v: 1, type: 'page', data: { page: '/next' } });
    await advance(30_000);
    expect(sockets[0]!.sent).toContain('ping');
  });

  it('hands on a member message, and nothing else the server says', async () => {
    const { visitors, sockets, advance, invites } = harness();
    visitors.start();
    await advance(CONNECT_AFTER_MS);
    const socket = sockets[0]!;
    socket.onmessage!({ data: 'pong' });
    socket.onmessage!({ data: JSON.stringify({ v: 1, type: 'other', data: {} }) });
    socket.onmessage!({ data: JSON.stringify({ v: 1, type: 'invite', data: { token: 't', content: 'Need a hand?', name: 'Ana' } }) });
    expect(invites).toEqual([{ token: 't', content: 'Need a hand?', name: 'Ana' }]);
  });

  it('tries again with growing waits, and gives up after six quick failures', async () => {
    const { visitors, sockets, advance } = harness();
    visitors.start();
    await advance(CONNECT_AFTER_MS);
    for (let i = 0; i < 10; i++) {
      sockets.at(-1)!.onclose!();
      await advance(60_000);
    }
    expect(sockets).toHaveLength(6);
  });

  it('stops for good', async () => {
    const { visitors, sockets, advance } = harness();
    visitors.start();
    visitors.stop();
    await advance(10_000);
    expect(sockets).toHaveLength(0);
  });
});
