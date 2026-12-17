import { describe, expect, it } from 'vitest';
import { readBodyUpTo } from './bodies';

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
