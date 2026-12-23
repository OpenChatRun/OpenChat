/**
 * The visitor API, written by hand because Zod does not fit the budget. Contracts are imported as types only,
 * so the compiler still checks these shapes against the server's.
 */
import type {
  VisitorConversationSchema,
  VisitorWireMessageSchema,
  WidgetBootstrapSchema,
  WidgetHelpArticleSchema,
  WidgetHelpSchema,
} from '@openchat/api-contracts';

export type Bootstrap = (typeof WidgetBootstrapSchema)['_output'];
export type VisitorConversation = (typeof VisitorConversationSchema)['_output'];
export type VisitorMessage = (typeof VisitorWireMessageSchema)['_output'];
export type HelpList = (typeof WidgetHelpSchema)['_output'];
export type HelpArticle = (typeof WidgetHelpArticleSchema)['_output'];

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly retryAfterSeconds: number | null,
  ) {
    super(`Request failed with ${status}`);
  }
}

export interface Session {
  refreshToken: string;
  accessToken: string;
  /** Milliseconds. */
  expiresAt: number;
}

export interface ApiDeps {
  apiUrl: string;
  websiteKey: string;
  loadSession(): Session | null;
  saveSession(session: Session): void;
  /** A token for a website that requires Turnstile, or null for one that does not. */
  solveChallenge?(): Promise<string | null>;
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** Earlier than expiry, so that a token does not run out on its way to the server. */
const EXPIRY_MARGIN_MS = 30_000;

export function createApi(deps: ApiDeps) {
  const request = async (method: string, path: string, token: string | null, body?: unknown, file?: File): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), file ? UPLOAD_TIMEOUT_MS : TIMEOUT_MS);
    try {
      // Called through the global, so that a host page wrapping fetch still gets a correct `this`.
      const send = deps.fetch ?? fetch;
      return await send(`${deps.apiUrl}${path}`, {
        method,
        // Bearer tokens only: nothing ambient goes with a cross-origin call.
        credentials: 'omit',
        signal: controller.signal,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(file ? { 'content-type': file.type || 'application/octet-stream' } : {}),
        },
        ...(file ? { body: file } : body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const failure = async (response: Response) => {
    const problem = (await response.json().catch(() => null)) as { code?: string } | null;
    const retryAfter = Number(response.headers.get('retry-after'));
    return new ApiError(response.status, problem?.code ?? null, retryAfter > 0 ? retryAfter : null);
  };

  /** One at a time, so that a burst of calls does not make a burst of sessions. */
  let starting: Promise<Session> | null = null;
  const startSession = (): Promise<Session> => {
    starting ??= (async () => {
      const refreshToken = deps.loadSession()?.refreshToken;
      const start = (turnstileToken: string | null) =>
        request('POST', '/api/v1/widget/sessions', null, { websiteKey: deps.websiteKey, ...(refreshToken ? { refreshToken } : {}), ...(turnstileToken ? { turnstileToken } : {}) });
      // Someone new needs one now. Someone known needs one only if the server no longer knows them.
      const solved = refreshToken ? null : ((await deps.solveChallenge?.()) ?? null);
      let response = await start(solved);
      if (!response.ok) {
        const refused = await failure(response);
        const token = refused.code === 'turnstile_required' && !solved ? await deps.solveChallenge?.() : null;
        if (!token) throw refused;
        response = await start(token);
        if (!response.ok) throw await failure(response);
      }
      const body = (await response.json()) as { accessToken: string; accessTokenExpiresAt: string; refreshToken: string };
      const session = { refreshToken: body.refreshToken, accessToken: body.accessToken, expiresAt: Date.parse(body.accessTokenExpiresAt) };
      deps.saveSession(session);
      return session;
    })().finally(() => {
      starting = null;
    });
    return starting;
  };

  const token = async () => {
    const session = deps.loadSession();
    return session && session.expiresAt - EXPIRY_MARGIN_MS > Date.now() ? session.accessToken : (await startSession()).accessToken;
  };

  const authed = async (method: string, path: string, body?: unknown, file?: File): Promise<Response> => {
    let response = await request(method, path, await token(), body, file);
    if (response.status === 401) response = await request(method, path, (await startSession()).accessToken, body, file);
    if (!response.ok) throw await failure(response);
    return response;
  };

  const conversationPath = (id: string) => `/api/v1/widget/conversations/${encodeURIComponent(id)}`;

  return {
    hasSession: () => deps.loadSession() !== null,
    ensureSession: () => token().then(() => undefined),
    async bootstrap(): Promise<Bootstrap> {
      const response = await request('GET', `/api/v1/widget/bootstrap?websiteKey=${encodeURIComponent(deps.websiteKey)}`, null);
      if (!response.ok) throw await failure(response);
      return (await response.json()) as Bootstrap;
    },
    async updateProfile(input: { name?: string; email?: string; phone?: string; followUpConsent?: boolean; attributes?: Record<string, string | number | boolean> }): Promise<void> {
      await authed('PATCH', '/api/v1/widget/me', input);
    },
    async listConversations(): Promise<VisitorConversation[]> {
      return ((await (await authed('GET', '/api/v1/widget/conversations')).json()) as { data: VisitorConversation[] }).data;
    },
    /** No session: a visitor who only reads articles never becomes one. */
    async help(language: string, q: string): Promise<HelpList> {
      const params = new URLSearchParams({ websiteKey: deps.websiteKey, language, ...(q ? { q } : {}) });
      const response = await request('GET', `/api/v1/widget/help?${params}`, null);
      if (!response.ok) throw await failure(response);
      return (await response.json()) as HelpList;
    },
    async helpArticle(id: string): Promise<HelpArticle> {
      const response = await request('GET', `/api/v1/widget/help/articles/${encodeURIComponent(id)}?websiteKey=${encodeURIComponent(deps.websiteKey)}`, null);
      if (!response.ok) throw await failure(response);
      return (await response.json()) as HelpArticle;
    },
    /** "Was this helpful?" under an article. Nothing about the visitor goes with it. */
    async helpFeedback(id: string, helpful: boolean): Promise<void> {
      const response = await request('POST', `/api/v1/widget/help/articles/${encodeURIComponent(id)}/feedback`, null, { websiteKey: deps.websiteKey, helpful });
      if (!response.ok) throw new Error('help feedback failed');
    },
    async createConversation(input: { clientMessageId: string; content: string; helpArticleId?: string; language?: string; greetingId?: string; invite?: string; welcomeFlow?: true; flowChoice?: { stepId: string; choiceId: string } }): Promise<VisitorConversation & { message: VisitorMessage }> {
      return (await (await authed('POST', '/api/v1/widget/conversations', input)).json()) as VisitorConversation & { message: VisitorMessage };
    },
    async uploadAttachment(conversationId: string, file: File): Promise<{ id: string }> {
      return (await (await authed('POST', `${conversationPath(conversationId)}/attachments?filename=${encodeURIComponent(file.name)}`, undefined, file)).json()) as { id: string };
    },
    /** `url` is the path from an attachment. It needs the token, so a file is fetched, not linked. */
    async fetchAttachment(url: string): Promise<Blob> {
      return (await authed('GET', url)).blob();
    },
    async sendMessage(conversationId: string, input: { clientMessageId: string; content: string; attachmentIds?: string[]; language?: string; greetingId?: string; invite?: string; flowChoice?: { stepId: string; choiceId: string }; welcomeFlow?: true }): Promise<VisitorMessage> {
      return (await (await authed('POST', `${conversationPath(conversationId)}/messages`, input)).json()) as VisitorMessage;
    },
    async listMessages(conversationId: string, query: { afterSeq?: number; beforeSeq?: number; limit: number }): Promise<VisitorMessage[]> {
      const params = new URLSearchParams({ limit: String(query.limit) });
      if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq));
      if (query.beforeSeq !== undefined) params.set('beforeSeq', String(query.beforeSeq));
      return ((await (await authed('GET', `${conversationPath(conversationId)}/messages?${params}`)).json()) as { data: VisitorMessage[] }).data;
    },
    async markRead(conversationId: string, seq: number): Promise<void> {
      await authed('POST', `${conversationPath(conversationId)}/read`, { deliveredSeq: seq, readSeq: seq });
    },
    /** Where the visitor is. The caller passes no query or fragment, and the installation would drop them anyway. */
    async setPage(conversationId: string, url: string): Promise<void> {
      await authed('PUT', `${conversationPath(conversationId)}/page`, { url });
    },
    async rate(conversationId: string, rating: 'good' | 'bad', comment?: string): Promise<void> {
      await authed('PUT', `${conversationPath(conversationId)}/rating`, { rating, ...(comment ? { comment } : {}) });
    },
    async ticket(conversationId: string): Promise<{ ticket: string; url: string }> {
      return (await (await authed('POST', `${conversationPath(conversationId)}/realtime/tickets`)).json()) as { ticket: string; url: string };
    },
  };
}

export type Api = ReturnType<typeof createApi>;
