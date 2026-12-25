import { describe, expect, it, vi } from 'vitest';
import { createSession, endSession, secureAddress, takeTokenFromUrl } from './session';

const ok = (minutes = 15) => new Response(JSON.stringify({ accessToken: 'new', accessTokenExpiresAt: new Date(Date.now() + minutes * 60_000).toISOString() }));

describe('session', () => {
  it('starts signed out, and a refresh with a valid cookie signs in', async () => {
    const session = createSession({ fetch: vi.fn<typeof fetch>(() => Promise.resolve(ok())) });
    expect(session.isSignedIn()).toBe(false);
    expect(await session.refresh()).toBe(true);
    expect(await session.getAccessToken()).toBe('new');
  });

  it('sends one refresh when several requests need one, because a repeat would revoke the session', async () => {
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(ok()));
    const session = createSession({ fetch: fetcher });
    await Promise.all([session.refresh(), session.refresh(), session.refresh()]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('holds a lock across tabs while refreshing', async () => {
    const order: string[] = [];
    const locks = {
      request: vi.fn(async (name: string, callback: () => Promise<boolean>) => {
        order.push(`lock:${name}`);
        const result = await callback();
        order.push('unlock');
        return result;
      }),
    };
    const fetcher = vi.fn<typeof fetch>(() => {
      order.push('fetch');
      return Promise.resolve(ok());
    });
    await createSession({ fetch: fetcher, locks: locks as never }).refresh();
    expect(order).toEqual(['lock:openchat-refresh', 'fetch', 'unlock']);
  });

  it('signs out on 401, and tells listeners', async () => {
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(ok()));
    const session = createSession({ fetch: fetcher });
    await session.refresh();
    const listener = vi.fn();
    session.subscribe(listener);
    fetcher.mockImplementation(() => Promise.resolve(new Response('{}', { status: 401 })));
    expect(await session.refresh()).toBe(false);
    expect(session.isSignedIn()).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('stays signed in through a network failure or a server error', async () => {
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(ok()));
    const session = createSession({ fetch: fetcher });
    await session.refresh();
    fetcher.mockImplementation(() => Promise.reject(new Error('offline')));
    expect(await session.refresh()).toBe(false);
    expect(session.isSignedIn()).toBe(true);
    fetcher.mockImplementation(() => Promise.resolve(new Response('{}', { status: 503 })));
    expect(await session.refresh()).toBe(false);
    expect(session.isSignedIn()).toBe(true);
  });

  it('refreshes before a nearly expired token is used', async () => {
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(ok()));
    const session = createSession({ fetch: fetcher });
    session.signedIn('old', new Date(Date.now() + 1_000).toISOString());
    expect(await session.getAccessToken()).toBe('new');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe('endSession', () => {
  const signedIn = () => {
    const session = createSession({ fetch: vi.fn<typeof fetch>() });
    session.signedIn('token', new Date(Date.now() + 60_000).toISOString());
    return session;
  };

  it('clears everything once the server ended the session', async () => {
    const session = signedIn();
    const clear = vi.fn();
    await endSession(session, () => Promise.resolve(), clear);
    expect(clear).toHaveBeenCalledOnce();
    expect(session.isSignedIn()).toBe(false);
  });

  it('stays signed in, and says so, when the server was not told', async () => {
    const session = signedIn();
    const clear = vi.fn();
    await expect(endSession(session, () => Promise.reject(new TypeError('offline')), clear)).rejects.toThrow('offline');
    expect(clear).not.toHaveBeenCalled();
    expect(session.isSignedIn()).toBe(true);
  });

  it('signs out when the session had ended already', async () => {
    const session = signedIn();
    const clear = vi.fn();
    await endSession(session, () => { session.signedOut(); return Promise.reject(new Error('401')); }, clear);
    expect(clear).toHaveBeenCalledOnce();
    expect(session.isSignedIn()).toBe(false);
  });
});

describe('secureAddress', () => {
  it('sends a page opened over plain HTTP to HTTPS, except on this machine', () => {
    const at = (href: string) => secureAddress(new URL(href));
    expect(at('http://chat.example/reset-password?x=1#token=abc')).toBe('https://chat.example/reset-password?x=1#token=abc');
    expect(at('https://chat.example/')).toBeNull();
    expect(at('http://localhost:8787/')).toBeNull();
    expect(at('http://127.0.0.1:8799/')).toBeNull();
  });
});

describe('takeTokenFromUrl', () => {
  it('reads the token and removes it from the address bar', () => {
    const history = { replaceState: vi.fn() };
    expect(takeTokenFromUrl({ hash: '#token=abc', pathname: '/reset-password' }, history)).toBe('abc');
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/reset-password');
  });

  it('touches nothing when there is no token', () => {
    const history = { replaceState: vi.fn() };
    expect(takeTokenFromUrl({ hash: '', pathname: '/x' }, history)).toBeNull();
    expect(history.replaceState).not.toHaveBeenCalled();
  });
});
