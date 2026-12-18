/**
 * Webhooks (ADR-0033 step 2): endpoints a supervisor adds, their signing secrets, and the request each event makes.
 * Delivery itself is a queue job in the Worker; this holds what it and the routes share.
 */
import { open, seal, toBase64Url, type DataKeys } from '@openchat/auth';
import { webhookRepository, webhookSecretContext, type WebhookAttemptRow, type WebhookEndpointInput, type WebhookEndpointRow, type Database, type WorkspaceContext } from '@openchat/database';
import { AppError, newId, notFound, toIso } from '@openchat/shared';
import { requireCapability } from './workspaces';

export const WEBHOOK_SECRET_PREFIX = 'ocw_';
export const PING_EVENT = 'ping';
export type WebhookEvent = 'conversation.created' | 'conversation.updated' | 'message.created' | 'contact.merged' | 'conversation.target_missed';

const notConfigured = () => new AppError(503, 'not_configured', 'Webhooks need DATA_ENCRYPTION_KEY, which this installation does not have');

/** Host names that name this network or the installation itself. A Worker cannot reach a private network, so the rest is the internet. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * HTTPS on port 443 to a host name, without a user name or password in it, and not this installation, which would
 * let an endpoint call the installation from inside. Returns the address as it will be used.
 */
export function checkWebhookUrl(raw: string, installationHost: string | string[]): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw invalidUrl('This is not a web address');
  }
  if (url.protocol !== 'https:') throw invalidUrl('The address must start with https://');
  if (url.port !== '' && url.port !== '443') throw invalidUrl('The address must use port 443');
  if (url.username || url.password) throw invalidUrl('The address must not hold a user name or password');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') || IPV4.test(host)) throw invalidUrl('The address must use a host name, not an IP address');
  // A name without a dot, such as localhost or intranet, is one only a local network knows.
  if (!host.includes('.') || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) throw invalidUrl('The address must be on the internet');
  // Its public address, and the one it was reached by, such as its workers.dev address.
  const own = (Array.isArray(installationHost) ? installationHost : [installationHost]).map((name) => name.toLowerCase().replace(/\.$/, ''));
  if (own.some((name) => host === name || host.endsWith(`.${name}`))) throw invalidUrl('The address must not be this installation');
  url.hash = '';
  return url.toString();
}
const invalidUrl = (title: string) => new AppError(400, 'invalid_webhook_url', title);

const toWebhook = (row: WebhookEndpointRow) => ({
  id: row.id,
  url: row.url,
  events: JSON.parse(row.eventsJson) as WebhookEvent[],
  websiteIds: row.websiteIdsJson === null ? null : (JSON.parse(row.websiteIdsJson) as string[]),
  includeNotes: row.includeNotes === 1,
  enabled: row.enabled === 1,
  disabledAt: row.disabledAt === null ? null : toIso(row.disabledAt),
  failingSince: row.failingSince === null ? null : toIso(row.failingSince),
  previousSecretUntil: row.previousSecretUntil !== null && row.previousSecretUntil > Date.now() ? toIso(row.previousSecretUntil) : null,
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
});

const toAttempt = (row: WebhookAttemptRow) => ({
  id: row.id,
  eventId: row.eventId,
  eventType: row.eventType,
  attempt: row.attempt,
  statusCode: row.statusCode,
  error: row.error as 'timeout' | 'network' | 'redirect' | 'http' | null,
  durationMs: row.durationMs,
  createdAt: toIso(row.createdAt),
  canResend: row.aggregateId !== null,
});

const newSecret = () => `${WEBHOOK_SECRET_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;

export interface WebhookDeps {
  db: Database;
  keys: DataKeys | null;
  /** The installation's own host names: its public address, and the one this request came in on. */
  installationHost: string | string[];
}

/** Events in a fixed order and once each, website IDs once each. */
function normalise(input: WebhookEndpointInput, installationHost: string | string[]): WebhookEndpointInput {
  const events = (['conversation.created', 'conversation.updated', 'message.created', 'contact.merged', 'conversation.target_missed'] as const).filter((e) => input.events.includes(e));
  return { url: checkWebhookUrl(input.url, installationHost), events, websiteIds: input.websiteIds === null ? null : [...new Set(input.websiteIds)], includeNotes: input.includeNotes };
}

export async function listWebhooks(deps: Pick<WebhookDeps, 'db'>, ctx: WorkspaceContext) {
  requireCapability(ctx, 'webhook.manage');
  return { data: (await webhookRepository(deps.db, ctx).list()).map(toWebhook) };
}

/** The secret is in this response and nowhere else in the clear, ever. */
export async function createWebhook(deps: WebhookDeps, ctx: WorkspaceContext, input: WebhookEndpointInput) {
  requireCapability(ctx, 'webhook.manage');
  if (!deps.keys) throw notConfigured();
  const clean = normalise(input, deps.installationHost);
  const id = newId('webhookEndpoint');
  const secret = newSecret();
  const created = await webhookRepository(deps.db, ctx).create(id, clean, await seal(deps.keys, secret, webhookSecretContext(ctx.workspaceId, id)));
  if (created === 'full') throw new AppError(409, 'webhook_limit', 'This workspace has the most webhook endpoints allowed. Remove one first');
  if (created === 'unknown_website') throw new AppError(400, 'unknown_website', 'One of the websites is not in this workspace');
  return { ...toWebhook(created), secret };
}

export async function updateWebhook(deps: WebhookDeps, ctx: WorkspaceContext, webhookId: string, input: WebhookEndpointInput & { enabled: boolean }) {
  requireCapability(ctx, 'webhook.manage');
  const updated = await webhookRepository(deps.db, ctx).update(webhookId, { ...normalise(input, deps.installationHost), enabled: input.enabled });
  if (updated === 'unknown_website') throw new AppError(400, 'unknown_website', 'One of the websites is not in this workspace');
  if (!updated) throw notFound();
  return toWebhook(updated);
}

export async function deleteWebhook(deps: Pick<WebhookDeps, 'db'>, ctx: WorkspaceContext, webhookId: string): Promise<void> {
  requireCapability(ctx, 'webhook.manage');
  if (!(await webhookRepository(deps.db, ctx).remove(webhookId))) throw notFound();
}

export async function rollWebhookSecret(deps: WebhookDeps, ctx: WorkspaceContext, webhookId: string) {
  requireCapability(ctx, 'webhook.manage');
  if (!deps.keys) throw notConfigured();
  const secret = newSecret();
  const repository = webhookRepository(deps.db, ctx);
  if (!(await repository.rollSecret(webhookId, await seal(deps.keys, secret, webhookSecretContext(ctx.workspaceId, webhookId))))) throw notFound();
  const row = await repository.get(webhookId);
  return { secret, previousSecretUntil: toIso(row?.previousSecretUntil ?? Date.now()) };
}

export async function listWebhookAttempts(deps: Pick<WebhookDeps, 'db'>, ctx: WorkspaceContext, webhookId: string) {
  requireCapability(ctx, 'webhook.manage');
  const repository = webhookRepository(deps.db, ctx);
  if (!(await repository.get(webhookId))) throw notFound();
  return { data: (await repository.attempts(webhookId)).map(toAttempt) };
}

/** The endpoint, for a test event, after checking the caller may send one. */
export async function webhookForPing(deps: Pick<WebhookDeps, 'db'>, ctx: WorkspaceContext, webhookId: string) {
  requireCapability(ctx, 'webhook.manage');
  const row = await webhookRepository(deps.db, ctx).get(webhookId);
  if (!row) throw notFound();
  return row;
}

/** The event an attempt was for, to send again. A test event cannot be. */
export async function webhookAttemptForResend(deps: Pick<WebhookDeps, 'db'>, ctx: WorkspaceContext, webhookId: string, attemptId: string) {
  requireCapability(ctx, 'webhook.manage');
  const attempt = await webhookRepository(deps.db, ctx).attempt(webhookId, attemptId);
  if (!attempt) throw notFound();
  if (attempt.aggregateId === null) throw new AppError(409, 'webhook_not_resendable', 'A test event cannot be sent again. Send a new one');
  return attempt;
}

// ---------- The request ----------

const encoder = new TextEncoder();

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
  return [...signature].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `t=<unix seconds>,v1=<hex>`, and a second v1 for the previous secret while it still signs. As Stripe's. */
export async function webhookSignature(body: string, secrets: string[], nowMs = Date.now()): Promise<string> {
  const t = Math.floor(nowMs / 1000);
  const parts = [`t=${t}`];
  for (const secret of secrets) parts.push(`v1=${await hmacHex(secret, `${t}.${body}`)}`);
  return parts.join(',');
}

/** The secrets to sign with, opened. */
export async function webhookSecrets(keys: DataKeys, endpoint: { id: string; workspaceId: string; secret: { ciphertext: string; keyVersion: number }; previous: { ciphertext: string; keyVersion: number } | null }): Promise<string[]> {
  const context = webhookSecretContext(endpoint.workspaceId, endpoint.id);
  const secrets = [await open(keys, endpoint.secret, context)];
  if (endpoint.previous) secrets.push(await open(keys, endpoint.previous, context));
  return secrets;
}
