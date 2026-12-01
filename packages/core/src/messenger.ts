/**
 * Facebook Messenger as a channel of a website (ADR-0027), step 1: connecting a Page and checking Meta's webhook
 * requests.
 *
 * The installation admin pastes the Page ID, a Page access token and the Meta app's secret. They are checked against
 * the Graph API, sealed with DATA_ENCRYPTION_KEY, and never returned. OpenChat subscribes the Page to the app's webhook
 * fields itself. The verify token is made here and shown to the admin, to paste into the Meta app with the webhook
 * address.
 */
import { generateOpaqueToken, open, seal, type DataKeys } from '@openchat/auth';
import { messengerAdminRepository, type AdminContext, type Database, type MessengerConnectionWithSecrets, type SealedMetaSecrets } from '@openchat/database';
import { AppError, createLogger, newId, notFound, toIso } from '@openchat/shared';
import { callGraph, graphErrorCode, matchesVerifyToken, type Fetcher } from './meta';

type SecretField = 'accessToken' | 'appSecret' | 'verifyToken';
/** The associated data: a sealed value opens only for the workspace, the connection and the field it was sealed for. */
const sealContext = (workspaceId: string, connectionId: string, field: SecretField) => `messenger\n${workspaceId}\n${connectionId}\n${field}`;

interface MessengerSecrets {
  accessToken: string;
  appSecret: string;
  verifyToken: string;
}

async function sealAll(keys: DataKeys, workspaceId: string, connectionId: string, secrets: MessengerSecrets): Promise<SealedMetaSecrets> {
  const [accessToken, appSecret, verifyToken] = await Promise.all(
    (['accessToken', 'appSecret', 'verifyToken'] as const).map((field) => seal(keys, secrets[field], sealContext(workspaceId, connectionId, field))),
  );
  return { accessToken: accessToken!.ciphertext, appSecret: appSecret!.ciphertext, verifyToken: verifyToken!.ciphertext, keyVersion: keys.active.version };
}

export async function openMessengerSecret(keys: DataKeys, connection: Pick<MessengerConnectionWithSecrets, 'workspaceId' | 'id' | 'sealed'>, field: SecretField): Promise<string> {
  return open(keys, { ciphertext: connection.sealed[field], keyVersion: connection.sealed.keyVersion }, sealContext(connection.workspaceId, connection.id, field));
}

const requireKeys = (keys: DataKeys | null): DataKeys => {
  if (!keys) throw new AppError(400, 'data_encryption_key_missing', 'This installation has no DATA_ENCRYPTION_KEY, which Messenger needs. Deploy it again to add one');
  return keys;
};

// ---------- The Graph API ----------

/** What Meta's answer means for the admin. Meta's own message is not passed on: it can name the app or the token. */
export async function messengerGraphFailure(response: Response): Promise<AppError> {
  const code = await graphErrorCode(response);
  createLogger().warn('messenger_graph_refused', { status: response.status, ...(code !== undefined ? { errorCode: String(code) } : {}) });
  // 190: the token is invalid or has expired. 102 is another token failure.
  if (response.status === 401 || code === 190 || code === 102) return new AppError(400, 'messenger_token_invalid', 'Meta did not accept the Page access token. Check it, and that it has not expired');
  // 10 and 200-299: the token lacks a permission.
  if (code === 10 || (code !== undefined && code >= 200 && code < 300)) {
    return new AppError(400, 'messenger_permission_missing', 'The Page access token lacks a permission. Give it pages_messaging, pages_manage_metadata, pages_read_engagement and pages_show_list');
  }
  // 100: the object does not exist, or this token cannot see it.
  if (code === 100 || response.status === 404) return new AppError(400, 'messenger_not_found', 'Meta found no such Page for this token');
  return new AppError(503, 'messenger_unavailable', 'Meta could not be reached just now. Try again');
}

/** A Graph API call with the Page's token. Meta's refusals become AppErrors: 4xx for the admin to fix, 503 to try again. */
export function messengerGraph(fetcher: Fetcher, accessToken: string, path: string, init: RequestInit = {}): Promise<unknown> {
  return callGraph(fetcher, accessToken, path, init, messengerGraphFailure, () => new AppError(503, 'messenger_unavailable', 'Meta could not be reached just now. Try again'), 'messenger');
}

const GRAPH_ID = /^\d{1,32}$/;

/** What the webhook needs: messages, delivery and read receipts, and replies typed in Meta's own inbox (echoes). */
export const MESSENGER_WEBHOOK_FIELDS = ['messages', 'message_deliveries', 'message_reads', 'message_echoes'] as const;

/**
 * Proves the keys before they are kept: the token is a Page token for this very Page, and the Page is subscribed to
 * the Meta app's webhook fields, which it must be for messages to arrive. Subscribing again is harmless.
 */
async function checkWithMeta(fetcher: Fetcher, input: { accessToken: string; pageId: string }) {
  const me = (await messengerGraph(fetcher, input.accessToken, 'me?fields=id,name')) as { id?: unknown; name?: unknown };
  if (me.id !== input.pageId) {
    throw new AppError(400, 'messenger_not_page_token', "This is not a Page access token for that Page. Use the Page's own token, not a user's");
  }
  const fields = MESSENGER_WEBHOOK_FIELDS.join(',');
  await messengerGraph(fetcher, input.accessToken, `${input.pageId}/subscribed_apps?subscribed_fields=${fields}`, { method: 'POST' });
  return { pageName: typeof me.name === 'string' && me.name.length > 0 ? me.name.slice(0, 200) : null };
}

// ---------- What the admin sees ----------

export const messengerWebhookUrl = (publicBaseUrl: string, connectionId: string) => `${publicBaseUrl.replace(/\/+$/, '')}/api/v1/messenger/webhook/${connectionId}`;

async function toView(keys: DataKeys, row: MessengerConnectionWithSecrets, publicBaseUrl: string) {
  return {
    id: row.id,
    pageId: row.pageId,
    pageName: row.pageName,
    enabled: row.enabled,
    webhookUrl: messengerWebhookUrl(publicBaseUrl, row.id),
    // Shown again so the admin can paste it into Meta at any time. It only proves the webhook address to Meta.
    verifyToken: await openMessengerSecret(keys, row, 'verifyToken'),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export interface MessengerDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  publicBaseUrl: string;
}

export async function getMessenger(deps: MessengerDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const row = await messengerAdminRepository(deps.db, ctx).get(workspaceId, websiteId);
  if (!row) throw notFound();
  return toView(requireKeys(deps.keys), row, deps.publicBaseUrl);
}

export interface MessengerInput {
  pageId: string;
  /** Required to connect. Afterwards, given only to replace it. */
  accessToken?: string | undefined;
  appSecret?: string | undefined;
  enabled?: boolean | undefined;
}

const pageTaken = () => new AppError(409, 'messenger_page_taken', 'This Page is already connected to a website');

/** Connects the website's Page, or changes it. Meta is asked again whenever the Page or its token change. */
export async function saveMessenger(deps: MessengerDeps, ctx: AdminContext, workspaceId: string, websiteId: string, input: MessengerInput) {
  const keys = requireKeys(deps.keys);
  if (!GRAPH_ID.test(input.pageId)) throw new AppError(400, 'validation_failed', 'The Page ID is a number, as Meta shows it');
  const repo = messengerAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);

  if (!existing) {
    if (!input.accessToken || !input.appSecret) throw new AppError(400, 'messenger_keys_required', 'A Page access token and the app secret are needed to connect');
    const id = newId('messengerConnection');
    const display = await checkWithMeta(deps.fetcher, { accessToken: input.accessToken, pageId: input.pageId });
    const sealed = await sealAll(keys, workspaceId, id, { accessToken: input.accessToken, appSecret: input.appSecret, verifyToken: generateOpaqueToken() });
    const row = await repo.create(workspaceId, websiteId, { id, pageId: input.pageId, ...display, sealed });
    if (row === 'not_found') throw notFound();
    if (row === 'page_taken') throw pageTaken();
    if (row === 'exists') throw new AppError(409, 'messenger_exists', 'This website was connected to Messenger just now. Reload to see it');
    return toView(keys, row, deps.publicBaseUrl);
  }

  const current = {
    accessToken: await openMessengerSecret(keys, existing, 'accessToken'),
    appSecret: await openMessengerSecret(keys, existing, 'appSecret'),
    verifyToken: await openMessengerSecret(keys, existing, 'verifyToken'),
  };
  const next = { ...current, ...(input.accessToken ? { accessToken: input.accessToken } : {}), ...(input.appSecret ? { appSecret: input.appSecret } : {}) };
  const recheck = input.pageId !== existing.pageId || next.accessToken !== current.accessToken;
  const display = recheck ? await checkWithMeta(deps.fetcher, { accessToken: next.accessToken, pageId: input.pageId }) : {};
  // Sealed again with the active key when anything secret changed, or the row predates the active key.
  const reseal = next.accessToken !== current.accessToken || next.appSecret !== current.appSecret || existing.sealed.keyVersion !== keys.active.version;
  const row = await repo.update(workspaceId, websiteId, {
    pageId: input.pageId,
    enabled: input.enabled,
    ...display,
    sealed: reseal ? await sealAll(keys, workspaceId, existing.id, next) : undefined,
  });
  if (row === 'not_found') throw notFound();
  if (row === 'page_taken') throw pageTaken();
  return toView(keys, row, deps.publicBaseUrl);
}

/**
 * Disconnects the website's Page and deletes its keys. The Page is first unsubscribed from the Meta app, so Meta stops
 * calling a webhook that no longer exists; if Meta refuses or cannot be reached, the keys are deleted all the same.
 */
export async function deleteMessenger(deps: MessengerDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const repo = messengerAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);
  if (!existing) throw notFound();
  if (deps.keys) {
    try {
      const token = await openMessengerSecret(deps.keys, existing, 'accessToken');
      await messengerGraph(deps.fetcher, token, `${existing.pageId}/subscribed_apps`, { method: 'DELETE' });
    } catch (error) {
      createLogger({ workspaceId }).info('messenger_unsubscribe_skipped', { errorName: (error as Error).name });
    }
  }
  if (!(await repo.remove(workspaceId, websiteId))) throw notFound();
}

// ---------- Meta's webhook ----------

/** Meta's subscription check: `hub.mode=subscribe` with the verify token the admin pasted. */
export async function acceptsMessengerChallenge(keys: DataKeys, connection: MessengerConnectionWithSecrets, mode: string | undefined, token: string | undefined): Promise<boolean> {
  if (mode !== 'subscribe' || !token) return false;
  return matchesVerifyToken(await openMessengerSecret(keys, connection, 'verifyToken'), mode, token);
}

export interface MessengerWebhookCounts {
  messages: number;
  echoes: number;
  deliveries: number;
  reads: number;
  other: number;
  /** Entries for a Page other than the connection's, which are ignored. */
  otherPages: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What a signed webhook body carries, counted without keeping anything: step 1 records only that Meta reached the
 * webhook, and with what, to learn whether customers without a role on the Meta app get through (ADR-0027).
 * No IDs or content are read into the counts.
 */
export function countMessengerWebhook(pageId: string, body: unknown): MessengerWebhookCounts {
  const counts: MessengerWebhookCounts = { messages: 0, echoes: 0, deliveries: 0, reads: 0, other: 0, otherPages: 0 };
  if (!isObject(body) || body.object !== 'page' || !Array.isArray(body.entry)) return counts;
  for (const entry of body.entry) {
    if (!isObject(entry)) continue;
    if (entry.id !== pageId) {
      counts.otherPages += 1;
      continue;
    }
    for (const event of Array.isArray(entry.messaging) ? entry.messaging : []) {
      if (!isObject(event)) continue;
      if (isObject(event.message)) {
        if (event.message.is_echo === true) counts.echoes += 1;
        else counts.messages += 1;
      } else if (isObject(event.delivery)) counts.deliveries += 1;
      else if (isObject(event.read)) counts.reads += 1;
      else counts.other += 1;
    }
  }
  return counts;
}
