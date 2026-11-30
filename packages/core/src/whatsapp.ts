/**
 * WhatsApp as a channel of a website (ADR-0026), step 1: connecting a number and checking Meta's webhook requests.
 *
 * The installation admin pastes the business's own Meta keys. They are checked against the Graph API, sealed with
 * DATA_ENCRYPTION_KEY, and never returned. The webhook's verify token is made here and shown to the admin, to paste
 * into the Meta app with the webhook address.
 */
import { generateOpaqueToken, open, seal, type DataKeys } from '@openchat/auth';
import { whatsappAdminRepository, type AdminContext, type Database, type SealedWhatsAppSecrets, type WhatsAppConnectionWithSecrets } from '@openchat/database';
import { AppError, createLogger, newId, notFound, toIso } from '@openchat/shared';

/** Meta retires a Graph API version two years after its release. Moved forward deliberately, never by default. */
export const GRAPH_API_VERSION = 'v26.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
export const GRAPH_TIMEOUT_MS = 10_000;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

type SecretField = 'accessToken' | 'appSecret' | 'verifyToken';
/** The associated data: a sealed value opens only for the workspace, the connection and the field it was sealed for. */
const sealContext = (workspaceId: string, connectionId: string, field: SecretField) => `whatsapp\n${workspaceId}\n${connectionId}\n${field}`;

export interface WhatsAppSecrets {
  accessToken: string;
  appSecret: string;
  verifyToken: string;
}

async function sealAll(keys: DataKeys, workspaceId: string, connectionId: string, secrets: WhatsAppSecrets): Promise<SealedWhatsAppSecrets> {
  const [accessToken, appSecret, verifyToken] = await Promise.all(
    (['accessToken', 'appSecret', 'verifyToken'] as const).map((field) => seal(keys, secrets[field], sealContext(workspaceId, connectionId, field))),
  );
  return { accessToken: accessToken!.ciphertext, appSecret: appSecret!.ciphertext, verifyToken: verifyToken!.ciphertext, keyVersion: keys.active.version };
}

export async function openWhatsAppSecret(keys: DataKeys, connection: Pick<WhatsAppConnectionWithSecrets, 'workspaceId' | 'id' | 'sealed'>, field: SecretField): Promise<string> {
  return open(keys, { ciphertext: connection.sealed[field], keyVersion: connection.sealed.keyVersion }, sealContext(connection.workspaceId, connection.id, field));
}

const requireKeys = (keys: DataKeys | null): DataKeys => {
  if (!keys) throw new AppError(400, 'data_encryption_key_missing', 'This installation has no DATA_ENCRYPTION_KEY, which WhatsApp needs. Deploy it again to add one');
  return keys;
};

// ---------- The Graph API ----------

interface GraphError {
  error?: { code?: number; error_subcode?: number; type?: string };
}

/** What Meta's answer means for the admin. Meta's own message is not passed on: it can name the app or the token. */
/** A Graph API call with the business's token. Meta's refusals become AppErrors: 4xx for the admin to fix, 503 to try again. */
export async function graphFailure(response: Response): Promise<AppError> {
  const body = (await response.json().catch(() => ({}))) as GraphError;
  const code = body.error?.code;
  createLogger().warn('whatsapp_graph_refused', { status: response.status, ...(code !== undefined ? { errorCode: String(code) } : {}) });
  // 190: the token is invalid or has expired. 102 and 2500 are other token failures.
  if (response.status === 401 || code === 190 || code === 102) return new AppError(400, 'whatsapp_token_invalid', 'Meta did not accept the access token. Check it, and that it has not expired');
  // 10 and 200-299: the token lacks a permission.
  if (code === 10 || (code !== undefined && code >= 200 && code < 300)) {
    return new AppError(400, 'whatsapp_permission_missing', 'The access token lacks a permission. Give it whatsapp_business_messaging and whatsapp_business_management');
  }
  // 100: the object does not exist, or this token cannot see it.
  if (code === 100 || response.status === 404) return new AppError(400, 'whatsapp_not_found', 'Meta found no such phone number ID or WhatsApp Business Account for this token');
  return new AppError(503, 'whatsapp_unavailable', 'Meta could not be reached just now. Try again');
}

/** A Graph API call with the business's token. Meta's refusals become AppErrors: 4xx for the admin to fix, 503 to try again. */
export async function graph(fetcher: Fetcher, accessToken: string, path: string, init: RequestInit = {}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`${GRAPH}/${path}`, { ...init, headers: { authorization: `Bearer ${accessToken}`, ...init.headers }, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
  } catch (error) {
    createLogger().warn('whatsapp_graph_unreachable', { errorName: (error as Error).name });
    throw new AppError(503, 'whatsapp_unavailable', 'Meta could not be reached just now. Try again');
  }
  if (!response.ok) throw await graphFailure(response);
  return response.json();
}

const GRAPH_ID = /^\d{1,32}$/;

/**
 * Proves the keys before they are kept: the number exists for this token and belongs to this business account, and
 * the Meta app is subscribed to the account's webhooks, which it must be for messages to arrive. Subscribing again
 * is harmless.
 */
async function checkWithMeta(fetcher: Fetcher, input: { accessToken: string; phoneNumberId: string; businessAccountId: string }) {
  const number = (await graph(fetcher, input.accessToken, `${input.phoneNumberId}?fields=display_phone_number,verified_name`)) as { display_phone_number?: unknown; verified_name?: unknown };
  const numbers = (await graph(fetcher, input.accessToken, `${input.businessAccountId}/phone_numbers?fields=id&limit=100`)) as { data?: { id?: unknown }[] };
  if (!numbers.data?.some((entry) => entry.id === input.phoneNumberId)) {
    throw new AppError(400, 'whatsapp_number_not_in_account', 'This phone number is not in that WhatsApp Business Account');
  }
  await graph(fetcher, input.accessToken, `${input.businessAccountId}/subscribed_apps`, { method: 'POST' });
  const text = (value: unknown, max: number) => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null);
  return { displayPhoneNumber: text(number.display_phone_number, 40), verifiedName: text(number.verified_name, 200) };
}

// ---------- What the admin sees ----------

export const whatsappWebhookUrl = (publicBaseUrl: string, connectionId: string) => `${publicBaseUrl.replace(/\/+$/, '')}/api/v1/whatsapp/webhook/${connectionId}`;

async function toView(keys: DataKeys, row: WhatsAppConnectionWithSecrets, publicBaseUrl: string) {
  return {
    id: row.id,
    phoneNumberId: row.phoneNumberId,
    businessAccountId: row.businessAccountId,
    displayPhoneNumber: row.displayPhoneNumber,
    verifiedName: row.verifiedName,
    enabled: row.enabled,
    webhookUrl: whatsappWebhookUrl(publicBaseUrl, row.id),
    // Shown again so the admin can paste it into Meta at any time. It only proves the webhook address to Meta.
    verifyToken: await openWhatsAppSecret(keys, row, 'verifyToken'),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export interface WhatsAppDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  publicBaseUrl: string;
}

export async function getWhatsApp(deps: WhatsAppDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const row = await whatsappAdminRepository(deps.db, ctx).get(workspaceId, websiteId);
  if (!row) throw notFound();
  return toView(requireKeys(deps.keys), row, deps.publicBaseUrl);
}

export interface WhatsAppInput {
  phoneNumberId: string;
  businessAccountId: string;
  /** Required to connect. Afterwards, given only to replace it. */
  accessToken?: string | undefined;
  appSecret?: string | undefined;
  enabled?: boolean | undefined;
}

const numberTaken = () => new AppError(409, 'whatsapp_number_taken', 'This number is already connected to a website');

/** Connects the website's number, or changes it. Meta is asked again whenever the number or its keys change. */
export async function saveWhatsApp(deps: WhatsAppDeps, ctx: AdminContext, workspaceId: string, websiteId: string, input: WhatsAppInput) {
  const keys = requireKeys(deps.keys);
  if (!GRAPH_ID.test(input.phoneNumberId) || !GRAPH_ID.test(input.businessAccountId)) {
    throw new AppError(400, 'validation_failed', 'The phone number ID and the WhatsApp Business Account ID are numbers, as Meta shows them');
  }
  const repo = whatsappAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);

  if (!existing) {
    if (!input.accessToken || !input.appSecret) throw new AppError(400, 'whatsapp_keys_required', 'An access token and the app secret are needed to connect');
    const id = newId('whatsappConnection');
    const display = await checkWithMeta(deps.fetcher, { accessToken: input.accessToken, phoneNumberId: input.phoneNumberId, businessAccountId: input.businessAccountId });
    const sealed = await sealAll(keys, workspaceId, id, { accessToken: input.accessToken, appSecret: input.appSecret, verifyToken: generateOpaqueToken() });
    const row = await repo.create(workspaceId, websiteId, { id, phoneNumberId: input.phoneNumberId, businessAccountId: input.businessAccountId, ...display, sealed });
    if (row === 'not_found') throw notFound();
    if (row === 'number_taken') throw numberTaken();
    if (row === 'exists') throw new AppError(409, 'whatsapp_exists', 'This website was connected to WhatsApp just now. Reload to see it');
    return toView(keys, row, deps.publicBaseUrl);
  }

  const current = {
    accessToken: await openWhatsAppSecret(keys, existing, 'accessToken'),
    appSecret: await openWhatsAppSecret(keys, existing, 'appSecret'),
    verifyToken: await openWhatsAppSecret(keys, existing, 'verifyToken'),
  };
  const next = { ...current, ...(input.accessToken ? { accessToken: input.accessToken } : {}), ...(input.appSecret ? { appSecret: input.appSecret } : {}) };
  const recheck = input.phoneNumberId !== existing.phoneNumberId || input.businessAccountId !== existing.businessAccountId || next.accessToken !== current.accessToken;
  const display = recheck ? await checkWithMeta(deps.fetcher, { accessToken: next.accessToken, phoneNumberId: input.phoneNumberId, businessAccountId: input.businessAccountId }) : {};
  // Sealed again with the active key when anything secret changed, or the row predates the active key.
  const reseal = next.accessToken !== current.accessToken || next.appSecret !== current.appSecret || existing.sealed.keyVersion !== keys.active.version;
  const row = await repo.update(workspaceId, websiteId, {
    phoneNumberId: input.phoneNumberId,
    businessAccountId: input.businessAccountId,
    enabled: input.enabled,
    ...display,
    sealed: reseal ? await sealAll(keys, workspaceId, existing.id, next) : undefined,
  });
  if (row === 'not_found') throw notFound();
  if (row === 'number_taken') throw numberTaken();
  return toView(keys, row, deps.publicBaseUrl);
}

export async function deleteWhatsApp(deps: Pick<WhatsAppDeps, 'db'>, ctx: AdminContext, workspaceId: string, websiteId: string) {
  if (!(await whatsappAdminRepository(deps.db, ctx).remove(workspaceId, websiteId))) throw notFound();
}

// ---------- Meta's webhook ----------

const encoder = new TextEncoder();

/** Equal-length digests, so the comparison takes the same time whatever the input. */
/** Constant time, whatever the lengths. */
export async function sameText(a: string, b: string): Promise<boolean> {
  const digest = (value: string) => crypto.subtle.digest('SHA-256', encoder.encode(value));
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b));
}

/** Meta's subscription check: `hub.mode=subscribe` with the verify token the admin pasted. */
export async function acceptsWebhookChallenge(keys: DataKeys, connection: WhatsAppConnectionWithSecrets, mode: string | undefined, token: string | undefined): Promise<boolean> {
  if (mode !== 'subscribe' || !token) return false;
  return sameText(token, await openWhatsAppSecret(keys, connection, 'verifyToken'));
}

/** `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw body with the Meta app's secret. */
export async function hasValidSignature(appSecret: string, body: ArrayBuffer, header: string | undefined): Promise<boolean> {
  const presented = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1]?.toLowerCase();
  if (!presented) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, body))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return sameText(presented, expected);
}
