/**
 * What WhatsApp (ADR-0026) and Messenger (ADR-0027) share: Meta's Graph API, and the checks on Meta's webhooks. Each
 * channel turns Meta's refusals into its own errors, since what the admin must fix differs.
 */
import type { AppError} from '@openchat/shared';
import { createLogger } from '@openchat/shared';

/** Meta retires a Graph API version two years after its release. Moved forward deliberately, never by default. */
export const GRAPH_API_VERSION = 'v26.0';
export const GRAPH_BASE_URL = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
export const GRAPH_TIMEOUT_MS = 10_000;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** A Graph API call with a business's token. A refusal goes through `failure`; no answer at all is `unreachable`. */
export async function callGraph(
  fetcher: Fetcher,
  accessToken: string,
  path: string,
  init: RequestInit,
  failure: (response: Response) => Promise<AppError>,
  unreachable: () => AppError,
  channel: 'whatsapp' | 'messenger',
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`${GRAPH_BASE_URL}/${path}`, { ...init, headers: { authorization: `Bearer ${accessToken}`, ...init.headers }, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
  } catch (error) {
    createLogger().warn(`${channel}_graph_unreachable`, { errorName: (error as Error).name });
    throw unreachable();
  }
  if (!response.ok) throw await failure(response);
  return response.json();
}

/** Meta's error code, read from a refusal's body. */
export async function graphErrorCode(response: Response): Promise<number | undefined> {
  const body = (await response.json().catch(() => ({}))) as { error?: { code?: number } };
  return body.error?.code;
}

const encoder = new TextEncoder();

/** Constant time, whatever the lengths: equal-length digests are compared. */
export async function sameText(a: string, b: string): Promise<boolean> {
  const digest = (value: string) => crypto.subtle.digest('SHA-256', encoder.encode(value));
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b));
}

/** `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw body with the Meta app's secret. */
export async function hasValidSignature(appSecret: string, body: ArrayBuffer, header: string | undefined): Promise<boolean> {
  const presented = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1]?.toLowerCase();
  if (!presented) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, body))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return sameText(presented, expected);
}

/** Meta's subscription check: `hub.mode=subscribe` with the verify token the admin pasted. */
export async function matchesVerifyToken(expected: string, mode: string | undefined, token: string | undefined): Promise<boolean> {
  if (mode !== 'subscribe' || !token) return false;
  return sameText(token, expected);
}
