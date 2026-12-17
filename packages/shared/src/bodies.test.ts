import { describe, expect, it } from 'vitest';
import { fetchCheckingRedirects, readBodyUpTo } from './bodies';

/** A body that arrives in pieces, with no Content-Length, and counts how many pieces were asked for. */
function streamed(pieces: number, size: number) {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === pieces) return controller.close();
      pulled += 1;
      controller.enqueue(new Uint8Array(size).fill(pulled));
    },
  });
  return { response: new Response(body), pulled: () => pulled };
}

describe('readBodyUpTo', () => {
  it('gives the whole body within the limit', async () => {
    const { response } = streamed(3, 4);
    const bytes = await readBodyUpTo(response, 12);
    expect(bytes).toEqual(new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]));
  });

  it('stops reading once a body with no length passes the limit', async () => {
    const { response, pulled } = streamed(1000, 1024);
    expect(await readBodyUpTo(response, 4096)).toBeNull();
    expect(pulled()).toBeLessThan(10);
  });

  it('refuses a declared length over the limit without reading', async () => {
    const { response, pulled } = streamed(5, 10);
    const declared = new Response(response.body, { headers: { 'content-length': '50' } });
    expect(await readBodyUpTo(declared, 49)).toBeNull();
    expect(pulled()).toBeLessThanOrEqual(1);
  });

  it('gives an empty body as no bytes', async () => {
    expect(await readBodyUpTo(new Response(null), 10)).toEqual(new Uint8Array(0));
  });
});

describe('fetchCheckingRedirects', () => {
  const hops = (routes: Record<string, string | null>) => {
    const asked: { url: string; auth: string | null }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      asked.push({ url, auth: new Headers(init.headers).get('authorization') });
      const to = routes[url];
      return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response('done');
    }) as unknown as typeof fetch;
    return { fetcher, asked };
  };
  const meta = (next: URL) => next.protocol === 'https:' && next.hostname.endsWith('.fbcdn.net');

  it('follows allowed hops, and sends the authorization to the first host only', async () => {
    const { fetcher, asked } = hops({ 'https://a.fbcdn.net/x': 'https://a.fbcdn.net/y', 'https://a.fbcdn.net/y': 'https://b.fbcdn.net/z' });
    const result = await fetchCheckingRedirects(fetcher, 'https://a.fbcdn.net/x', { headers: { authorization: 'Bearer t' } }, meta);
    expect(result?.url).toBe('https://b.fbcdn.net/z');
    expect(await result?.response.text()).toBe('done');
    expect(asked).toEqual([
      { url: 'https://a.fbcdn.net/x', auth: 'Bearer t' },
      { url: 'https://a.fbcdn.net/y', auth: 'Bearer t' },
      { url: 'https://b.fbcdn.net/z', auth: null },
    ]);
  });

  it('asks nothing of a hop that is not allowed', async () => {
    const { fetcher, asked } = hops({ 'https://a.fbcdn.net/x': 'https://evil.example/steal' });
    expect(await fetchCheckingRedirects(fetcher, 'https://a.fbcdn.net/x', {}, meta)).toBeNull();
    expect(asked.map((a) => a.url)).toEqual(['https://a.fbcdn.net/x']);
  });

  it('stops after too many hops', async () => {
    const { fetcher } = hops({ 'https://a.fbcdn.net/1': 'https://a.fbcdn.net/2', 'https://a.fbcdn.net/2': 'https://a.fbcdn.net/1' });
    expect(await fetchCheckingRedirects(fetcher, 'https://a.fbcdn.net/1', {}, meta, 3)).toBeNull();
  });
});
