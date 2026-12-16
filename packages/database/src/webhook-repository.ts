/**
 * Webhook endpoints and their attempts (ADR-0033 step 2). Supervisors manage endpoints through the scoped
 * repository; delivery reads them by workspace ID, as dispatch reads conversations.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import type { WorkspaceContext } from './context';
import type { ContactRow } from './repositories';

export const MAX_WEBHOOK_ENDPOINTS = 10;
export const WEBHOOK_ATTEMPTS_KEPT = 100;
export const WEBHOOK_ATTEMPTS_DAYS = 7;
/** An endpoint that has only failed for this long is turned off. */
export const WEBHOOK_FAILING_MS = 3 * 24 * 60 * 60 * 1000;
/** A rolled secret keeps signing for this long. */
export const WEBHOOK_PREVIOUS_SECRET_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WebhookEndpointRow {
  id: string;
  url: string;
  eventsJson: string;
  websiteIdsJson: string | null;
  includeNotes: number;
  enabled: number;
  disabledAt: number | null;
  failingSince: number | null;
  previousSecretUntil: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SealedSecret {
  ciphertext: string;
  keyVersion: number;
}

/** What delivery needs: where, and the secrets to sign with. */
export interface WebhookDeliveryEndpoint {
  id: string;
  workspaceId: string;
  url: string;
  enabled: number;
  includeNotes: number;
  secret: SealedSecret;
  previous: SealedSecret | null;
}

export interface WebhookAttemptRow {
  id: string;
  eventId: string;
  eventType: string;
  aggregateId: string | null;
  attempt: number;
  statusCode: number | null;
  error: string | null;
  durationMs: number;
  createdAt: number;
}

export interface WebhookEndpointInput {
  url: string;
  events: string[];
  websiteIds: string[] | null;
  includeNotes: boolean;
}

const COLUMNS = `id, url, events_json AS eventsJson, website_ids_json AS websiteIdsJson, include_notes AS includeNotes, enabled,
  disabled_at AS disabledAt, failing_since AS failingSince, previous_secret_until AS previousSecretUntil, created_at AS createdAt, updated_at AS updatedAt`;

/** The context a secret is sealed for, so that one copied to another endpoint or workspace does not open. */
export const webhookSecretContext = (workspaceId: string, endpointId: string) => `webhook:${workspaceId}:${endpointId}`;

/** Every website ID given must be this workspace's. */
const WEBSITES_OK = `(?W IS NULL OR (SELECT COUNT(*) FROM websites WHERE workspace_id = ?2 AND id IN (SELECT value FROM json_each(?W))) = json_array_length(?W))`;

export function webhookRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const audit = (action: string, endpointId: string, metadata: string) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?1, ?2, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), ?4, 'webhook', ?5,
                json_patch(?6, json_object('url', (SELECT url FROM webhook_endpoints WHERE workspace_id = ?2 AND id = ?5))), ${DB_NOW_MS}
          WHERE EXISTS (SELECT 1 FROM webhook_endpoints WHERE workspace_id = ?2 AND id = ?5)`,
      )
      .bind(newId('audit'), w, ctx.memberId, action, endpointId, metadata);

  return {
    async list(): Promise<WebhookEndpointRow[]> {
      const { results } = await d1.prepare(`SELECT ${COLUMNS} FROM webhook_endpoints WHERE workspace_id = ?1 ORDER BY created_at, id`).bind(w).all<WebhookEndpointRow>();
      return results;
    },

    get(endpointId: string): Promise<WebhookEndpointRow | null> {
      return d1.prepare(`SELECT ${COLUMNS} FROM webhook_endpoints WHERE workspace_id = ?1 AND id = ?2`).bind(w, endpointId).first<WebhookEndpointRow>();
    },

    /** Refused past the limit, or for a website of another workspace, both decided in the statement. */
    async create(id: string, input: WebhookEndpointInput, secret: SealedSecret): Promise<WebhookEndpointRow | 'full' | 'unknown_website'> {
      const websites = input.websiteIds === null ? null : JSON.stringify(input.websiteIds);
      const [insert] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO webhook_endpoints (id, workspace_id, url, events_json, website_ids_json, include_notes, secret_ciphertext, secret_key_version, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?W, ?5, ?6, ?7, ${DB_NOW_MS}, ${DB_NOW_MS}
              WHERE (SELECT COUNT(*) FROM webhook_endpoints WHERE workspace_id = ?2) < ?8 AND ${WEBSITES_OK}`.replaceAll('?W', '?9'),
          )
          .bind(id, w, input.url, JSON.stringify(input.events), input.includeNotes ? 1 : 0, secret.ciphertext, secret.keyVersion, MAX_WEBHOOK_ENDPOINTS, websites),
        audit('webhook.created', id, JSON.stringify({ url: input.url })),
      ]);
      if (insert?.meta.changes !== 1) {
        if (websites === null) return 'full';
        const count = await d1.prepare(`SELECT COUNT(*) AS n FROM webhook_endpoints WHERE workspace_id = ?1`).bind(w).first<{ n: number }>();
        return (count?.n ?? 0) >= MAX_WEBHOOK_ENDPOINTS ? 'full' : 'unknown_website';
      }
      const row = await this.get(id);
      if (!row) throw new Error('A webhook endpoint was not readable after it was made');
      return row;
    },

    /**
     * Turning it on starts afresh: no failing time is carried over, and events from while it was off are not sent.
     * Null for no such endpoint, 'unknown_website' for a website of another workspace.
     */
    async update(endpointId: string, input: WebhookEndpointInput & { enabled: boolean }): Promise<WebhookEndpointRow | null | 'unknown_website'> {
      const websites = input.websiteIds === null ? null : JSON.stringify(input.websiteIds);
      const [update] = await d1.batch([
        d1
          .prepare(
            `UPDATE webhook_endpoints SET url = ?3, events_json = ?4, website_ids_json = ?9, include_notes = ?5,
                    failing_since = CASE WHEN ?6 = 1 AND enabled = 0 THEN NULL ELSE failing_since END,
                    disabled_at = CASE WHEN ?6 = 1 THEN NULL ELSE disabled_at END,
                    enabled = ?6, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?2 AND id = ?1 AND ${WEBSITES_OK.replaceAll('?W', '?9')}`,
          )
          .bind(endpointId, w, input.url, JSON.stringify(input.events), input.includeNotes ? 1 : 0, input.enabled ? 1 : 0, null, null, websites),
        audit('webhook.updated', endpointId, JSON.stringify({ url: input.url, enabled: input.enabled })),
      ]);
      if (update?.meta.changes !== 1) return (await this.get(endpointId)) ? 'unknown_website' : null;
      return this.get(endpointId);
    },

    async remove(endpointId: string): Promise<boolean> {
      // The record first, while the row is there to name its address.
      const [, removed] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
             SELECT ?1, workspace_id, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), 'webhook.deleted', 'webhook', id, json_object('url', url), ${DB_NOW_MS}
               FROM webhook_endpoints WHERE workspace_id = ?2 AND id = ?4`,
          )
          .bind(newId('audit'), w, ctx.memberId, endpointId),
        d1.prepare(`DELETE FROM webhook_endpoints WHERE workspace_id = ?1 AND id = ?2`).bind(w, endpointId),
      ]);
      // More than 1 when its attempts went with it: D1 counts the rows a cascade deletes too.
      return (removed?.meta.changes ?? 0) > 0;
    },

    /** The new secret signs from now; the old one beside it for a day. False for no such endpoint. */
    async rollSecret(endpointId: string, secret: SealedSecret): Promise<boolean> {
      const [update] = await d1.batch([
        d1
          .prepare(
            `UPDATE webhook_endpoints SET previous_secret_ciphertext = secret_ciphertext, previous_secret_key_version = secret_key_version,
                    previous_secret_until = ${DB_NOW_MS} + ${WEBHOOK_PREVIOUS_SECRET_MS}, secret_ciphertext = ?3, secret_key_version = ?4, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?1 AND id = ?2`,
          )
          .bind(w, endpointId, secret.ciphertext, secret.keyVersion),
        audit('webhook.secret_rolled', endpointId, '{}'),
      ]);
      return update?.meta.changes === 1;
    },

    /** The last attempts, newest first, within the days kept. */
    async attempts(endpointId: string): Promise<WebhookAttemptRow[]> {
      const { results } = await d1
        .prepare(
          `SELECT id, event_id AS eventId, event_type AS eventType, aggregate_id AS aggregateId, attempt, status_code AS statusCode, error, duration_ms AS durationMs, created_at AS createdAt
             FROM webhook_attempts WHERE workspace_id = ?1 AND endpoint_id = ?2 AND created_at > ${DB_NOW_MS} - ${WEBHOOK_ATTEMPTS_DAYS * DAY_MS}
            ORDER BY created_at DESC, id DESC LIMIT ${WEBHOOK_ATTEMPTS_KEPT}`,
        )
        .bind(w, endpointId)
        .all<WebhookAttemptRow>();
      return results;
    },

    attempt(endpointId: string, attemptId: string): Promise<WebhookAttemptRow | null> {
      return d1
        .prepare(
          `SELECT id, event_id AS eventId, event_type AS eventType, aggregate_id AS aggregateId, attempt, status_code AS statusCode, error, duration_ms AS durationMs, created_at AS createdAt
             FROM webhook_attempts WHERE workspace_id = ?1 AND endpoint_id = ?2 AND id = ?3`,
        )
        .bind(w, endpointId, attemptId)
        .first<WebhookAttemptRow>();
    },
  };
}

// ---------- Delivery, which runs without a person ----------

/**
 * The endpoints that want this event of this conversation: on, asking for the type, for its website or every one,
 * and for an internal note only if they include notes.
 */
export async function webhookEndpointsFor(database: Database, input: { workspaceId: string; conversationId: string; type: string; internal: boolean }): Promise<string[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT e.id FROM webhook_endpoints e JOIN conversations c ON c.workspace_id = e.workspace_id AND c.id = ?2
        WHERE e.workspace_id = ?1 AND e.enabled = 1
          AND EXISTS (SELECT 1 FROM json_each(e.events_json) WHERE value = ?3)
          AND (e.website_ids_json IS NULL OR EXISTS (SELECT 1 FROM json_each(e.website_ids_json) WHERE value = c.website_id))
          AND (?4 = 0 OR e.include_notes = 1)`,
    )
    .bind(input.workspaceId, input.conversationId, input.type, input.internal ? 1 : 0)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/**
 * For a contact's event (ADR-0037): endpoints that want it, for every website or for one where the contact has a
 * conversation.
 */
export async function webhookEndpointsForContact(database: Database, input: { workspaceId: string; contactId: string; type: string }): Promise<string[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT e.id FROM webhook_endpoints e
        WHERE e.workspace_id = ?1 AND e.enabled = 1
          AND EXISTS (SELECT 1 FROM json_each(e.events_json) WHERE value = ?3)
          AND (e.website_ids_json IS NULL OR EXISTS (SELECT 1 FROM json_each(e.website_ids_json) w JOIN conversations c ON c.workspace_id = e.workspace_id AND c.website_id = w.value
                                                      WHERE c.contact_id = ?2))`,
    )
    .bind(input.workspaceId, input.contactId, input.type)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** A contact as a webhook sends it, with the contacts merged into it (ADR-0037). Null if it is gone. */
export async function contactForWebhook(database: Database, workspaceId: string, contactId: string) {
  const d1 = rawHandle(database);
  const [contact, merged] = await d1.batch([
    d1
      .prepare(
        `SELECT id, name, email, phone, attributes_json AS attributesJson, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, merged_into_contact_id AS mergedIntoContactId
           FROM contacts WHERE workspace_id = ?1 AND id = ?2`,
      )
      .bind(workspaceId, contactId),
    d1.prepare(`SELECT id FROM contacts WHERE workspace_id = ?1 AND merged_into_contact_id = ?2 ORDER BY updated_at, id`).bind(workspaceId, contactId),
  ]);
  const row = contact?.results[0] as ContactRow | undefined;
  if (!row) return null;
  return { contact: row, mergedContactIds: (merged?.results as { id: string }[]).map((r) => r.id) };
}

export async function webhookEndpointForDelivery(database: Database, workspaceId: string, endpointId: string): Promise<WebhookDeliveryEndpoint | null> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT id, workspace_id AS workspaceId, url, enabled, include_notes AS includeNotes, secret_ciphertext AS secretCiphertext, secret_key_version AS secretKeyVersion,
              CASE WHEN previous_secret_until > ${DB_NOW_MS} THEN previous_secret_ciphertext END AS previousCiphertext, previous_secret_key_version AS previousKeyVersion
         FROM webhook_endpoints WHERE workspace_id = ?1 AND id = ?2`,
    )
    .bind(workspaceId, endpointId)
    .first<{ id: string; workspaceId: string; url: string; enabled: number; includeNotes: number; secretCiphertext: string; secretKeyVersion: number; previousCiphertext: string | null; previousKeyVersion: number | null }>();
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    url: row.url,
    enabled: row.enabled,
    includeNotes: row.includeNotes,
    secret: { ciphertext: row.secretCiphertext, keyVersion: row.secretKeyVersion },
    previous: row.previousCiphertext !== null && row.previousKeyVersion !== null ? { ciphertext: row.previousCiphertext, keyVersion: row.previousKeyVersion } : null,
  };
}

export interface WebhookAttemptRecord {
  workspaceId: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  aggregateId: string | null;
  attempt: number;
  statusCode: number | null;
  error: string | null;
  durationMs: number;
  ok: boolean;
}

/**
 * Records an attempt, keeps the endpoint's list short, and keeps its failing state: a success clears it, a failure
 * starts it, and a failure 3 days after the first turns the endpoint off. Returns 'disabled' only for the attempt
 * that turned it off, so that one email is sent.
 */
export async function recordWebhookAttempt(database: Database, record: WebhookAttemptRecord): Promise<'ok' | 'failing' | 'disabled'> {
  const d1 = rawHandle(database);
  const { workspaceId: w, endpointId: e } = record;
  const statements = [
    d1
      .prepare(
        `INSERT INTO webhook_attempts (id, workspace_id, endpoint_id, event_id, event_type, aggregate_id, attempt, status_code, error, duration_ms, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM webhook_endpoints WHERE workspace_id = ?2 AND id = ?3)`,
      )
      .bind(newId('webhookAttempt'), w, e, record.eventId, record.eventType, record.aggregateId, record.attempt, record.statusCode, record.error, record.durationMs),
    d1
      .prepare(
        `DELETE FROM webhook_attempts WHERE workspace_id = ?1 AND endpoint_id = ?2
            AND (created_at <= ${DB_NOW_MS} - ${WEBHOOK_ATTEMPTS_DAYS * DAY_MS}
                 OR id NOT IN (SELECT id FROM webhook_attempts WHERE workspace_id = ?1 AND endpoint_id = ?2 ORDER BY created_at DESC, id DESC LIMIT ${WEBHOOK_ATTEMPTS_KEPT}))`,
      )
      .bind(w, e),
  ];
  if (record.ok) {
    statements.push(d1.prepare(`UPDATE webhook_endpoints SET failing_since = NULL WHERE workspace_id = ?1 AND id = ?2 AND failing_since IS NOT NULL`).bind(w, e));
    await d1.batch(statements);
    return 'ok';
  }
  const disableId = newId('audit');
  statements.push(
    d1.prepare(`UPDATE webhook_endpoints SET failing_since = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND failing_since IS NULL`).bind(w, e),
    // The record first, then the change, on the same condition, so that the record is written only by the attempt that turns it off.
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?3, workspace_id, 'system', NULL, 'webhook.disabled', 'webhook', id, json_object('url', url), ${DB_NOW_MS}
           FROM webhook_endpoints WHERE workspace_id = ?1 AND id = ?2 AND enabled = 1 AND failing_since <= ${DB_NOW_MS} - ${WEBHOOK_FAILING_MS}`,
      )
      .bind(w, e, disableId),
    d1
      .prepare(
        `UPDATE webhook_endpoints SET enabled = 0, disabled_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id = ?2 AND enabled = 1 AND failing_since <= ${DB_NOW_MS} - ${WEBHOOK_FAILING_MS}`,
      )
      .bind(w, e),
  );
  const results = await d1.batch(statements);
  return results.at(-1)?.meta.changes === 1 ? 'disabled' : 'failing';
}

/** Who is told when an endpoint is turned off: the workspace's active supervisors. */
export async function webhookDisabledNotice(database: Database, workspaceId: string, endpointId: string) {
  const d1 = rawHandle(database);
  const endpoint = await d1
    .prepare(`SELECT e.url, w.name AS workspaceName FROM webhook_endpoints e JOIN workspaces w ON w.id = e.workspace_id WHERE e.workspace_id = ?1 AND e.id = ?2 AND e.enabled = 0`)
    .bind(workspaceId, endpointId)
    .first<{ url: string; workspaceName: string }>();
  if (!endpoint) return null;
  const { results } = await d1
    .prepare(
      `SELECT u.id AS userId, u.email, u.name FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ?1 AND m.role = 'supervisor' AND m.status = 'active' AND u.disabled_at IS NULL`,
    )
    .bind(workspaceId)
    .all<{ userId: string; email: string; name: string }>();
  return { ...endpoint, recipients: results };
}
