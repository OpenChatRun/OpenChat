/** Puts the stand-in where the browser's own `fetch` and `WebSocket` were, before the dashboard starts. */
import { SOCKET_URL, type DemoServer } from './server';

const isApi = (path: string) => path.startsWith('/api/') || path.startsWith('/.well-known/') || path === '/health';

/** Long enough that the screen behaves as it does with a server, and short enough to feel like a near one. */
const ANSWER_MS = 60;

export function demoFetch(server: DemoServer, origin: string, ownFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input instanceof Request ? input : new URL(String(input), origin), init);
    const url = new URL(request.url);
    // Nothing typed in the demo may leave the browser, whatever a later version of the dashboard tries.
    if (url.origin !== origin) throw new TypeError(`The demo does not reach ${url.origin}`);
    if (!isApi(url.pathname)) return ownFetch(request);
    const type = request.headers.get('content-type') ?? '';
    const body = request.method === 'GET' ? undefined : type.startsWith('application/json') ? ((await request.json()) as unknown) : type ? await request.blob() : undefined;
    await new Promise((resolve) => setTimeout(resolve, ANSWER_MS));
    const answer = server.handle(request.method, url.pathname + url.search, body);
    if (answer.file) return new Response(answer.file, { status: answer.status, headers: { 'content-type': answer.file.type } });
    // A copy, as from a real server: the screen must not see later changes before it is told of them.
    return answer.body === undefined ? new Response(null, { status: answer.status }) : Response.json(answer.body, { status: answer.status });
  };
}

export function demoSocket(server: DemoServer) {
  return class DemoSocket extends EventTarget {
    readyState = 0;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    private leave: (() => void) | undefined;

    constructor(url: string | URL) {
      super();
      if (String(url) !== SOCKET_URL) throw new TypeError('The demo opens no connection');
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.leave = server.connect((frame) => this.onmessage?.({ data: JSON.stringify(frame) }));
      }, ANSWER_MS);
    }
    send(data: string) {
      if (data === 'ping') setTimeout(() => this.onmessage?.({ data: 'pong' }), 0);
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.leave?.();
      this.onclose?.({ code });
    }
  };
}
