/**
 * A fetched body, read up to a limit. Reading a body whole and then checking its size lets a server that sends more,
 * or one that sends no Content-Length, fill the Worker's memory first; this stops reading once the limit is passed.
 */

/** The body's bytes, or null if it is longer than `maxBytes`, by its Content-Length or by what arrives. */
export async function readBodyUpTo(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches `url`, following redirects one at a time, so that each new address is checked by `allowed` before it is
 * asked for. Following them all in one fetch would only let the last address be checked, after every hop on the way
 * had been asked, with the request's headers. Headers such as `authorization` go to the first host only. Null if a
 * hop is not allowed, or there are too many; `url` is where the response came from.
 */
export async function fetchCheckingRedirects(
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  init: RequestInit,
  allowed: (next: URL) => boolean,
  maxRedirects = 5,
): Promise<{ response: Response; url: string } | null> {
  let current = new URL(url);
  const first = current.host;
  for (let hop = 0; ; hop++) {
    const headers = new Headers(init.headers);
    if (current.host !== first) headers.delete('authorization');
    const response = await fetcher(current.href, { ...init, headers, redirect: 'manual' });
    const location = response.headers.get('location');
    if (!REDIRECTS.has(response.status) || !location) return { response, url: response.url || current.href };
    await response.body?.cancel().catch(() => undefined);
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return null;
    }
    if (hop >= maxRedirects || !allowed(next)) return null;
    current = next;
  }
}
