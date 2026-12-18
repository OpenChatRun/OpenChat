/**
 * Webhook delivery (ADR-0033 step 2). Dispatch queues one `webhook.deliver` job for each endpoint that wants an
 * outbox row's event. The job builds the body from D1 as it is then, signs it, and sends it. A failure queues the
 * next attempt itself, after a longer wait each time, so the queue's own retries are left for the installation's
 * failures. See docs/architecture/background-jobs.md.
 */
import { toContact, toConversation, toMessage, webhookSecrets, webhookSignature, PING_EVENT } from '@openchat/core';
import {
  claimJob,
  contactForWebhook,
  conversationForWebhook,
  getInstallation,
  messageForDispatch,
  openDatabase,
  targetOutcome,
  recordWebhookAttempt,
  releaseJob,
  webhookDisabledNotice,
  webhookEndpointForDelivery,
  webhookEndpointsFor,
  webhookEndpointsForContact,
  type Database,
  type OutboxRow,
} from '@openchat/database';
import type { EmailProvider } from '@openchat/email';
import { createLogger, escapeHtml, newId, type JobEnvelope } from '@openchat/shared';
import { dataKeysFor } from './whatsapp';
import type { Env } from './env';

export const WEBHOOK_DELIVER_JOB = 'webhook.deliver';
export const WEBHOOK_DISABLED_EMAIL_JOB = 'webhook.disabled_email';
/** Seconds to wait after attempt 1, 2, ... fails. Seven attempts over about 21 hours. Queues allow up to 24 h. */
export const WEBHOOK_RETRY_DELAYS = [60, 300, 1800, 7200, 21_600, 43_200] as const;
export const WEBHOOK_TIMEOUT_MS = 10_000;
const USER_AGENT = 'OpenChat-Webhooks/1';

export interface WebhookJobPayload {
  endpointId: string;
  eventId: string;
  eventType: string;
  /** The conversation, message, or contact (`contact.merged`). Null for a test event. */
  aggregateId: string | null;
  attempt: number;
  /** A test event or Send again: tried once, at once. */
  once?: boolean;
}

/** Off for the installation, or with nothing to seal secrets with. */
export const webhooksOff = (env: Pick<Env, 'WEBHOOKS' | 'DATA_ENCRYPTION_KEY'>) => env.WEBHOOKS === 'off' || !env.DATA_ENCRYPTION_KEY;

export function webhookJob(workspaceId: string, payload: WebhookJobPayload, occurredAt: string, nonce?: string): JobEnvelope<WebhookJobPayload> {
  return {
    v: 1,
    type: WEBHOOK_DELIVER_JOB,
    id: newId('job'),
    idempotencyKey: `webhook:${payload.endpointId}:${payload.eventId}:${payload.attempt}${nonce ? `:${nonce}` : ''}`,
    workspaceId,
    occurredAt,
    payload,
  };
}

/**
 * From an outbox row, a job for each endpoint that wants it. Keyed by endpoint and row, so a row dispatched twice
 * delivers once. An internal note goes only to endpoints that include notes.
 */
export async function queueWebhooks(env: Env, db: Database, row: OutboxRow, input: { conversationId: string; type: 'conversation.created' | 'conversation.updated' | 'message.created'; internal?: boolean }): Promise<void> {
  if (webhooksOff(env)) return;
  const endpoints = await webhookEndpointsFor(db, { workspaceId: row.workspaceId, conversationId: input.conversationId, type: input.type, internal: input.internal === true });
  if (endpoints.length === 0) return;
  const occurredAt = new Date().toISOString();
  const aggregateId = input.type === 'message.created' ? row.aggregateId : input.conversationId;
  await env.JOBS_QUEUE.sendBatch(endpoints.map((endpointId) => ({ body: webhookJob(row.workspaceId, { endpointId, eventId: row.id, eventType: input.type, aggregateId, attempt: 1 }, occurredAt) })));
}

/** For a merge (ADR-0037): a job for each endpoint that wants it, keyed by endpoint and row as for the others. */
export async function queueContactWebhooks(env: Env, db: Database, row: OutboxRow): Promise<void> {
  if (webhooksOff(env)) return;
  const endpoints = await webhookEndpointsForContact(db, { workspaceId: row.workspaceId, contactId: row.aggregateId, type: 'contact.merged' });
  if (endpoints.length === 0) return;
  const occurredAt = new Date().toISOString();
  await env.JOBS_QUEUE.sendBatch(endpoints.map((endpointId) => ({ body: webhookJob(row.workspaceId, { endpointId, eventId: row.id, eventType: 'contact.merged', aggregateId: row.aggregateId, attempt: 1 }, occurredAt) })));
}

/**
 * For response-time misses recorded now (ADR-0041 step 2): a job for each endpoint that wants
 * `conversation.target_missed`, for the conversation's website. The event's ID is the outcome's, so each miss is sent
 * once to each endpoint.
 */
export async function queueTargetWebhooks(env: Env, db: Database, workspaceId: string, conversationId: string, outcomeIds: string[]): Promise<void> {
  if (webhooksOff(env)) return;
  const endpoints = await webhookEndpointsFor(db, { workspaceId, conversationId, type: 'conversation.target_missed', internal: false });
  if (endpoints.length === 0) return;
  const occurredAt = new Date().toISOString();
  await env.JOBS_QUEUE.sendBatch(
    outcomeIds.flatMap((eventId) => endpoints.map((endpointId) => ({ body: webhookJob(workspaceId, { endpointId, eventId, eventType: 'conversation.target_missed', aggregateId: conversationId, attempt: 1 }, occurredAt) }))),
  );
}

/** The body, from what D1 holds now. Null if what it is about is gone, such as by erasure, and so is not sent. */
async function eventData(db: Database, workspaceId: string, payload: WebhookJobPayload, includeNotes: boolean): Promise<Record<string, unknown> | null> {
  if (payload.eventType === PING_EVENT || payload.aggregateId === null) return {};
  if (payload.eventType === 'contact.merged') {
    const found = await contactForWebhook(db, workspaceId, payload.aggregateId);
    return found ? { contact: toContact(found.contact), mergedContactIds: found.mergedContactIds } : null;
  }
  let conversationId = payload.aggregateId;
  let message: ReturnType<typeof toMessage> | undefined;
  // The miss: which target, which clock, and when it was due. No message content.
  let target: Record<string, unknown> | undefined;
  if (payload.eventType === 'conversation.target_missed') {
    const outcome = await targetOutcome(db, workspaceId, payload.eventId);
    if (!outcome || outcome.conversationId !== conversationId) return null;
    target = { targetId: outcome.targetId, targetName: outcome.targetName, kind: outcome.kind, startedAt: new Date(outcome.startedAt).toISOString(), dueAt: new Date(outcome.dueAt).toISOString() };
  }
  if (payload.eventType === 'message.created') {
    const stored = await messageForDispatch(db, workspaceId, payload.aggregateId);
    if (!stored) return null;
    message = toMessage(stored);
    // The endpoint stopped including notes since.
    if (message.visibility === 'internal' && !includeNotes) return null;
    conversationId = stored.conversationId;
  }
  const row = await conversationForWebhook(db, workspaceId, conversationId);
  if (!row) return null;
  // A member's read position means nothing to another system.
  const conversation: Partial<ReturnType<typeof toConversation>> = toConversation(row);
  delete conversation.lastReadSeq;
  // The inbox preview of the newest message may be the start of a note.
  if (!includeNotes && conversation.lastMessage?.type === 'internal_note') conversation.lastMessage = null;
  // A miss says which conversation and clock, and nothing anyone wrote (ADR-0041).
  if (target) conversation.lastMessage = null;
  return message ? { conversation, message } : target ? { conversation, target } : { conversation };
}

type Outcome = { ok: true; statusCode: number } | { ok: false; statusCode: number | null; error: 'timeout' | 'network' | 'redirect' | 'http' };

async function send(fetcher: typeof fetch, url: string, body: string, signature: string, payload: WebhookJobPayload): Promise<Outcome> {
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, 'openchat-signature': signature, 'openchat-event': payload.eventType, 'openchat-delivery': payload.eventId },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    // Nothing of the answer is read or kept.
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) return { ok: true, statusCode: response.status };
    return { ok: false, statusCode: response.status, error: response.status >= 300 && response.status < 400 ? 'redirect' : 'http' };
  } catch (error) {
    const name = (error as Error).name;
    return { ok: false, statusCode: null, error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network' };
  }
}

/**
 * One attempt. Claimed first, so that a job queued twice sends once; the claim is given back if the installation
 * fails before the request, so that the queue's retry does it. The receiver's answer never throws.
 */
export async function runWebhookJob(job: JobEnvelope, env: Env, fetcher: typeof fetch = fetch): Promise<void> {
  const payload = job.payload as WebhookJobPayload;
  const workspaceId = job.workspaceId;
  if (!workspaceId || webhooksOff(env)) return;
  const db = openDatabase(env.DB);
  const endpoint = await webhookEndpointForDelivery(db, workspaceId, payload.endpointId);
  // Removed, or turned off: what happened meanwhile is not sent when it is turned on again.
  if (!endpoint || endpoint.enabled !== 1) return;
  if (!(await claimJob(db, job.idempotencyKey, job.type))) return;
  let body: string;
  let signature: string;
  try {
    const keys = await dataKeysFor(env);
    if (!keys) return;
    const data = await eventData(db, workspaceId, payload, endpoint.includeNotes === 1);
    if (!data) return;
    body = JSON.stringify({ id: payload.eventId, type: payload.eventType, createdAt: job.occurredAt, workspaceId, data });
    signature = await webhookSignature(body, await webhookSecrets(keys, endpoint));
  } catch (error) {
    await releaseJob(db, job.idempotencyKey);
    throw error;
  }

  const started = Date.now();
  const outcome = await send(fetcher, endpoint.url, body, signature, payload);
  const durationMs = Date.now() - started;
  const state = await recordWebhookAttempt(db, {
    workspaceId,
    endpointId: endpoint.id,
    eventId: payload.eventId,
    eventType: payload.eventType,
    aggregateId: payload.aggregateId,
    attempt: payload.attempt,
    statusCode: outcome.statusCode,
    error: outcome.ok ? null : outcome.error,
    durationMs,
    ok: outcome.ok,
  });
  const log = createLogger({ workspaceId });
  log.info(outcome.ok ? 'webhook_delivered' : 'webhook_failed', { jobType: job.type, attempts: payload.attempt, ...(outcome.statusCode === null ? {} : { status: outcome.statusCode }), ...(outcome.ok ? {} : { errorCode: outcome.error }), durationMs });
  if (state === 'disabled') {
    await env.EMAIL_QUEUE.send({ v: 1, type: WEBHOOK_DISABLED_EMAIL_JOB, id: newId('job'), idempotencyKey: `webhook-disabled:${endpoint.id}:${payload.eventId}`, workspaceId, occurredAt: new Date().toISOString(), payload: { endpointId: endpoint.id } });
    return;
  }
  const delay = WEBHOOK_RETRY_DELAYS[payload.attempt - 1];
  if (!outcome.ok && !payload.once && delay !== undefined) {
    await env.JOBS_QUEUE.send(webhookJob(workspaceId, { ...payload, attempt: payload.attempt + 1 }, job.occurredAt), { delaySeconds: delay });
  }
}

/** A test event, or an attempt's event again: once, now. */
export async function queueWebhookNow(env: Env, workspaceId: string, payload: Omit<WebhookJobPayload, 'attempt' | 'once'>): Promise<void> {
  await env.JOBS_QUEUE.send(webhookJob(workspaceId, { ...payload, attempt: 1, once: true }, new Date().toISOString(), newId('job')));
}

export interface DisabledNoticeDeps {
  db: Database;
  email: EmailProvider;
  publicBaseUrl: string;
  installationName: string;
  fromEmail: string;
}

/** Tells the workspace's supervisors that an endpoint was turned off, and how to turn it on again. */
export async function sendWebhookDisabledEmail(deps: DisabledNoticeDeps, job: JobEnvelope): Promise<void> {
  const { endpointId } = job.payload as { endpointId: string };
  if (!job.workspaceId) return;
  const notice = await webhookDisabledNotice(deps.db, job.workspaceId, endpointId);
  if (!notice) return;
  const settings = `${deps.publicBaseUrl.replace(/\/+$/, '')}/settings`;
  const what = `The webhook to ${notice.url}, in ${notice.workspaceName}, has failed for 3 days, so it has been turned off.`;
  const after = `Events from now on are not sent to it. To start again, fix the address or the system behind it, then turn it on in Settings, under Webhooks. Its recent attempts there say what went wrong.`;
  for (const to of notice.recipients) {
    await deps.email.send({
      to: to.email,
      from: { name: deps.installationName, email: deps.fromEmail },
      subject: `A webhook in ${notice.workspaceName} was turned off`,
      text: `${what}\n\n${after}\n\n${settings}`,
      html: `<p>Hello ${escapeHtml(to.name)},</p><p>${escapeHtml(what)}</p><p>${escapeHtml(after)}</p><p><a href="${escapeHtml(settings)}">${escapeHtml(settings)}</a></p>`,
      idempotencyKey: `${job.idempotencyKey}:${to.userId}`,
    });
  }
}

/** For the routes: the database, the data keys and the installation's own host. */
export async function webhookDeps(env: Env, requestHost?: string) {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  const publicHost = new URL(installation?.publicBaseUrl ?? 'https://localhost').hostname;
  return { db, keys: await dataKeysFor(env), installationHost: requestHost && requestHost !== publicHost ? [publicHost, requestHost] : publicHost };
}
