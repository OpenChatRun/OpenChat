/** What Continue with Google (ADR-0025) and single sign-on (ADR-0050) share: the browser's half of the flow, and reading an ID token. */
import { generateOpaqueToken } from '@openchat/auth';

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/** What the browser carries, in an HttpOnly cookie, from the start of a sign-in to the provider's return. */
export interface PendingSignIn {
  state: string;
  verifier: string;
  nonce: string;
}

export const newPendingSignIn = (): PendingSignIn => ({ state: generateOpaqueToken(), verifier: generateOpaqueToken(), nonce: generateOpaqueToken() });

/** The cookie's value, or null if it is not one of ours. */
export function parsePendingSignIn<T extends PendingSignIn>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as T | null;
    return typeof value?.state === 'string' && typeof value.verifier === 'string' && typeof value.nonce === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** The provider's page for an authorisation code with PKCE, state and nonce. */
export async function authorizeUrl(endpoint: string, input: { clientId: string; redirectUri: string; scope: string; pending: PendingSignIn; prompt?: string }): Promise<string> {
  const url = new URL(endpoint);
  const params = {
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: input.scope,
    state: input.pending.state,
    nonce: input.pending.nonce,
    code_challenge: await s256(input.pending.verifier),
    code_challenge_method: 'S256',
    ...(input.prompt ? { prompt: input.prompt } : {}),
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.toString();
}

export type Claims = Record<string, unknown>;

function decodeJwtPayload(token: string): Claims | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const value: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
    return typeof value === 'object' && value !== null ? (value as Claims) : null;
  } catch {
    return null;
  }
}

/**
 * The claims of an ID token that came straight from the provider's token endpoint over TLS. They are trusted without
 * checking its signature (OpenID Connect Core 3.1.3.7), but who issued it, which client it is for, its nonce and its
 * expiry are all checked. Null if any is wrong. Never for a token that a browser or an app brought.
 */
export function idTokenClaims(token: unknown, expected: { issuers: string[]; clientId: string; nonce?: string }): Claims | null {
  const claims = typeof token === 'string' ? decodeJwtPayload(token) : null;
  if (!claims) return null;
  const audience: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!expected.issuers.includes(claims.iss as string) || !audience.includes(expected.clientId)) return null;
  // Made for several clients: this one must be who asked for it.
  if (audience.length > 1 && claims.azp !== expected.clientId) return null;
  if (expected.nonce !== undefined && claims.nonce !== expected.nonce) return null;
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now()) return null;
  return claims;
}
