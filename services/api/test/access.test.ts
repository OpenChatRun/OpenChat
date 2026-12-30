import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetAccessKeys, isStaffPath, verifyAccessToken } from '../src/access';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const TEAM = 'acme';
const AUD = 'a'.repeat(64);
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const locked = { ...env, ACCESS_TEAM: TEAM, ACCESS_AUD: AUD } as unknown as Env;
const open = env as unknown as Env;

const encode = (value: object | ArrayBuffer) => {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
};

interface Signer {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string };
}
async function newSigner(kid: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  return { kid, privateKey: pair.privateKey, jwk: { ...((await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey), kid } };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
async function token(signer: Signer, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const head = encode({ alg: 'RS256', kid: signer.kid, typ: 'JWT', ...header });
  const body = encode({ iss: ISSUER, aud: [AUD], exp: nowSeconds() + 600, nbf: nowSeconds() - 5, iat: nowSeconds() - 5, email: 'ana@example.com', type: 'app', ...claims });
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signer.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${encode(signature)}`;
}

let cloudflare: Signer;
let stranger: Signer;
/** What Cloudflare's certs address answers, and how often it was asked. */
let certs: () => Response;
let asked = 0;

async function call(path: string, options: { env?: Env; token?: string; method?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method: options.method ?? 'GET', headers: { 'cf-connecting-ip': '203.0.113.9', ...(options.token ? { 'cf-access-jwt-assertion': options.token } : {}) } }),
    options.env ?? locked,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

beforeAll(async () => {
  cloudflare = await newSigner('key-1');
  stranger = await newSigner('key-1');
});

beforeEach(() => {
  forgetAccessKeys();
  asked = 0;
  certs = () => new Response(JSON.stringify({ keys: [cloudflare.jwk] }));
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `${ISSUER}/cdn-cgi/access/certs`) {
      asked++;
      // As the Workers runtime answers without the fetch_redirect_error flag. The first real test met exactly this.
      if (init?.redirect === 'error') throw new TypeError('Invalid redirect value. Use "follow" or "manual".');
      return certs();
    }
    return real(input, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('which paths are the staff side', () => {
  it('is everything under /api and /mcp, except what visitors and channels call', () => {
    for (const path of ['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/me', '/api/v1/admin/people', '/api/v1/workspaces/work_1/conversations', '/api/v1/workspaces/work_1/realtime/tickets', '/api/v1/oauth/token', '/api/v1/setup', '/api/v1/slack/oauth/callback', '/api/v1/auth/google/callback', '/api/v1/openapi.json', '/api/v1/something-new', '/api/v1/widgets', '/mcp', '/mcp/']) {
      expect(isStaffPath(path), path).toBe(true);
    }
    for (const path of ['/health', '/.well-known/openchat.json', '/help/acme/en', '/help-assets/1', '/api/v1/widget/bootstrap', '/api/v1/widget/conversations/c1/messages', '/api/v1/whatsapp/webhook/conn_1', '/api/v1/messenger/webhook/conn_1', '/api/v1/telegram/webhook/conn_1', '/api/v1/slack/events', '/api/v1/slack/interactions', '/api/v1/unsubscribe', '/api/v1/realtime/connect']) {
      expect(isStaffPath(path), path).toBe(false);
    }
  });
});

describe('the staff side behind Cloudflare Access', () => {
  it('checks nothing when the lock is off', async () => {
    expect((await call('/api/v1/openapi.json', { env: open })).status).toBe(200);
    expect(asked).toBe(0);
  });

  it('refuses a staff route without a token, and says why', async () => {
    const response = await call('/api/v1/openapi.json');
    expect(response.status).toBe(403);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(((await response.json()) as { code: string }).code).toBe('access_required');
    expect((await call('/mcp', { method: 'POST' })).status).toBe(403);
    expect((await call('/api/v1/auth/login', { method: 'POST' })).status).toBe(403);
  });

  it('lets a staff route through with a token Access signed for this application', async () => {
    expect((await call('/api/v1/openapi.json', { token: await token(cloudflare) })).status).toBe(200);
    expect((await call('/api/v1/openapi.json', { token: await token(cloudflare, { aud: AUD }) })).status).toBe(200);
    // The keys are read once for the isolate.
    expect(asked).toBe(1);
  });

  it('leaves visitors, channels and health alone', async () => {
    expect((await call('/health')).status).toBe(200);
    expect((await call('/api/v1/widget/bootstrap')).status).not.toBe(403);
    expect((await call('/api/v1/telegram/webhook/conn_none', { method: 'POST' })).status).not.toBe(403);
    expect(asked).toBe(0);
  });

  it('refuses a token for another application, another team, out of date, or signed by someone else', async () => {
    const refused = async (made: string) => expect((await call('/api/v1/openapi.json', { token: made })).status).toBe(403);
    await refused(await token(cloudflare, { aud: ['b'.repeat(64)] }));
    await refused(await token(cloudflare, { iss: 'https://other.cloudflareaccess.com' }));
    await refused(await token(cloudflare, { exp: nowSeconds() - 3600 }));
    await refused(await token(cloudflare, { nbf: nowSeconds() + 3600 }));
    await refused(await token(cloudflare, { exp: undefined }));
    await refused(await token(stranger));
    await refused('not.a.token');
    await refused('x'.repeat(9000));
  });

  it('refuses a token that names no algorithm, or another', async () => {
    const [head, body] = (await token(cloudflare, {}, { alg: 'none' })).split('.');
    expect((await call('/api/v1/openapi.json', { token: `${head}.${body}.` })).status).toBe(403);
    expect((await call('/api/v1/openapi.json', { token: await token(cloudflare, {}, { alg: 'HS256' }) })).status).toBe(403);
  });

  it('asks for the keys again for a key it does not know, but not for every made-up one', async () => {
    const settings = { team: TEAM, audience: AUD };
    expect(await verifyAccessToken(settings, await token(cloudflare))).toBe(true);
    const rotated = await newSigner('key-2');
    // Unknown straight after a read: not asked again.
    expect(await verifyAccessToken(settings, await token(rotated))).toBe(false);
    expect(asked).toBe(1);
    certs = () => new Response(JSON.stringify({ keys: [cloudflare.jwk, rotated.jwk] }));
    expect(await verifyAccessToken(settings, await token(rotated), Date.now() + 61_000)).toBe(true);
    expect(asked).toBe(2);
  });

  it('answers 503, not an open door, when the keys cannot be read or the setting is half made', async () => {
    certs = () => new Response('down', { status: 500 });
    const response = await call('/api/v1/openapi.json', { token: await token(cloudflare) });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { code: string }).code).toBe('access_unavailable');
    expect((await call('/api/v1/openapi.json', { env: { ...env, ACCESS_TEAM: TEAM } as unknown as Env })).status).toBe(503);
    expect((await call('/api/v1/openapi.json', { env: { ...env, ACCESS_TEAM: TEAM, ACCESS_AUD: 'short' } as unknown as Env })).status).toBe(503);
    expect((await call('/health', { env: { ...env, ACCESS_TEAM: TEAM } as unknown as Env })).status).toBe(200);
  });

  it('keeps working on the keys it has when Cloudflare cannot be reached later', async () => {
    const settings = { team: TEAM, audience: AUD };
    expect(await verifyAccessToken(settings, await token(cloudflare))).toBe(true);
    certs = () => new Response('down', { status: 500 });
    const later = Date.now() + 25 * 60 * 60 * 1000;
    expect(await verifyAccessToken(settings, await token(cloudflare, { exp: Math.floor(later / 1000) + 600 }), later)).toBe(true);
    expect(asked).toBe(2);
  });
});
