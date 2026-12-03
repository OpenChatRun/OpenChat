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
export const MESSENGER_WEBHOOK_FIELDS = ['messages', 'message_deliveries', 'message_reads', 'message_echoes', 'messaging_postbacks', 'message_reactions'] as const;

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

// ---------- Instagram (ADR-0028) ----------

const instagramPermissionMissing = () =>
  new AppError(
    400,
    'instagram_permission_missing',
    'Meta did not let this token read Instagram messages. Give it instagram_basic and instagram_manage_messages, give the system user the Instagram account, and turn on "Allow access to messages" in the Instagram app',
  );

/** Meta's refusals of the Instagram calls. A bad token is still the token's fault; anything else the admin fixes in Meta. */
async function instagramGraphFailure(response: Response): Promise<AppError> {
  if (response.status >= 500) return messengerGraphFailure(response);
  const code = await graphErrorCode(response.clone());
  if (response.status === 401 || code === 190 || code === 102) return messengerGraphFailure(response);
  createLogger().warn('instagram_graph_refused', { status: response.status, ...(code !== undefined ? { errorCode: String(code) } : {}) });
  return instagramPermissionMissing();
}

const instagramGraph = (fetcher: Fetcher, accessToken: string, path: string): Promise<unknown> =>
  callGraph(fetcher, accessToken, path, {}, instagramGraphFailure, () => new AppError(503, 'messenger_unavailable', 'Meta could not be reached just now. Try again'), 'messenger');

/**
 * The Instagram professional account linked to the Page, proved able to read direct messages: the Conversations API is
 * asked for one conversation, which needs instagram_manage_messages and "Allow access to messages". Meta also asks a
 * creator account to make that request once before it sends webhooks.
 */
async function linkedInstagram(fetcher: Fetcher, accessToken: string, pageId: string): Promise<{ accountId: string; username: string | null }> {
  const page = (await instagramGraph(fetcher, accessToken, `${pageId}?fields=instagram_business_account%7Bid,username%7D`)) as { instagram_business_account?: { id?: unknown; username?: unknown } };
  const account = page.instagram_business_account;
  const accountId = typeof account?.id === 'string' && GRAPH_ID.test(account.id) ? account.id : null;
  if (!accountId) {
    throw new AppError(400, 'instagram_not_linked', 'Meta named no Instagram professional account linked to this Page. Link one in the Page settings, and check that the token has instagram_basic');
  }
  await instagramGraph(fetcher, accessToken, `${pageId}/conversations?platform=instagram&limit=1`);
  const username = typeof account?.username === 'string' && account.username.length > 0 ? account.username.slice(0, 100) : null;
  return { accountId, username };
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
    instagram: row.instagram,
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
  /** Instagram direct messages through the account linked to the Page (ADR-0028). */
  instagram?: boolean | undefined;
}

const pageTaken = () => new AppError(409, 'messenger_page_taken', 'This Page is already connected to a website');
const instagramTaken = () => new AppError(409, 'instagram_account_taken', 'This Instagram account is already connected to a website');
const instagramNeedsMessenger = () => new AppError(400, 'instagram_needs_messenger', 'Instagram uses the Page connection, so turn Instagram off before turning Messenger off');

/** Connects the website's Page, or changes it. Meta is asked again whenever the Page or its token change. */
export async function saveMessenger(deps: MessengerDeps, ctx: AdminContext, workspaceId: string, websiteId: string, input: MessengerInput) {
  const keys = requireKeys(deps.keys);
  if (!GRAPH_ID.test(input.pageId)) throw new AppError(400, 'validation_failed', 'The Page ID is a number, as Meta shows it');
  const repo = messengerAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);

  if (!existing) {
    // Instagram is turned on once the Page is connected, so that a refusal from Meta does not lose the Page.
    if (input.instagram) throw new AppError(400, 'validation_failed', 'Connect the Page first, then turn on Instagram');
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

  // Instagram stays on unless turned off, and is asked about again whenever it is turned on or the Page or token change.
  const instagramOn = input.instagram ?? existing.instagram?.enabled ?? false;
  if (instagramOn && (input.enabled ?? existing.enabled) === false) throw instagramNeedsMessenger();
  const askInstagram = instagramOn && (recheck || existing.instagram?.enabled !== true);
  const instagram = askInstagram
    ? ({ ...(await linkedInstagram(deps.fetcher, next.accessToken, input.pageId)), enabled: true } as const)
    : input.instagram === false && existing.instagram?.enabled
      ? ({ enabled: false } as const)
      : undefined;

  const row = await repo.update(workspaceId, websiteId, {
    pageId: input.pageId,
    enabled: input.enabled,
    ...display,
    instagram,
    sealed: reseal ? await sealAll(keys, workspaceId, existing.id, next) : undefined,
  });
  if (row === 'not_found') throw notFound();
  if (row === 'page_taken') throw pageTaken();
  if (row === 'instagram_taken') throw instagramTaken();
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

/**
 * What an Instagram webhook body for this connection carries, counted by kind for the log (ADR-0028 step 1: nothing is
 * stored yet). Null when it is not for this connection's Instagram account, or Instagram is off.
 */
export function countInstagramWebhook(connection: Pick<MessengerConnectionWithSecrets, 'instagram'>, body: unknown): Record<string, number> | null {
  const root = typeof body === 'object' && body !== null ? (body as { object?: unknown; entry?: unknown }) : null;
  const account = connection.instagram;
  if (root?.object !== 'instagram' || !account?.enabled) return null;
  const counts: Record<string, number> = {};
  let matched = false;
  for (const entry of Array.isArray(root.entry) ? root.entry : []) {
    const e = typeof entry === 'object' && entry !== null ? (entry as { id?: unknown; messaging?: unknown }) : null;
    if (e?.id !== account.accountId) continue;
    matched = true;
    for (const raw of Array.isArray(e.messaging) ? e.messaging.slice(0, 1000) : []) {
      const event = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const message = typeof event.message === 'object' && event.message !== null ? (event.message as Record<string, unknown>) : null;
      const kind = message ? (message.is_echo === true ? 'echo' : 'message') : (['read', 'reaction', 'postback', 'referral'].find((k) => k in event) ?? 'other');
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
  }
  return matched ? counts : null;
}

/** Meta's subscription check: `hub.mode=subscribe` with the verify token the admin pasted. */
export async function acceptsMessengerChallenge(keys: DataKeys, connection: MessengerConnectionWithSecrets, mode: string | undefined, token: string | undefined): Promise<boolean> {
  if (mode !== 'subscribe' || !token) return false;
  return matchesVerifyToken(await openMessengerSecret(keys, connection, 'verifyToken'), mode, token);
}
