/**
 * Telegram as a channel of a website (ADR-0036): connecting a bot, and checking Telegram's webhook requests.
 *
 * The admin pastes the bot's token from @BotFather. It is checked with getMe, sealed with DATA_ENCRYPTION_KEY with a
 * secret made here, and never returned. OpenChat sets the bot's webhook itself, with that secret, which Telegram sends
 * back on every request. A bot has one webhook, so one that already points elsewhere is replaced only when the admin
 * says so.
 *
 * The token is part of every Bot API address, so no address is ever logged.
 */
import { generateOpaqueToken, open, seal, type DataKeys } from '@openchat/auth';
import { telegramAdminRepository, type AdminContext, type Database, type SealedTelegramSecrets, type TelegramBotDetails, type TelegramConnectionWithSecrets } from '@openchat/database';
import { AppError, createLogger, newId, notFound, toIso } from '@openchat/shared';
import { sameText, type Fetcher } from './meta';

type SecretField = 'token' | 'secret';
/** The associated data: a sealed value opens only for the workspace, the connection and the field it was sealed for. */
const sealContext = (workspaceId: string, connectionId: string, field: SecretField) => `telegram\n${workspaceId}\n${connectionId}\n${field}`;

async function sealBoth(keys: DataKeys, workspaceId: string, connectionId: string, secrets: Record<SecretField, string>): Promise<SealedTelegramSecrets> {
  const [token, secret] = await Promise.all((['token', 'secret'] as const).map((field) => seal(keys, secrets[field], sealContext(workspaceId, connectionId, field))));
  return { token: token!.ciphertext, secret: secret!.ciphertext, keyVersion: keys.active.version };
}

export async function openTelegramSecret(keys: DataKeys, connection: Pick<TelegramConnectionWithSecrets, 'workspaceId' | 'id' | 'sealed'>, field: SecretField): Promise<string> {
  return open(keys, { ciphertext: connection.sealed[field], keyVersion: connection.sealed.keyVersion }, sealContext(connection.workspaceId, connection.id, field));
}

const requireKeys = (keys: DataKeys | null): DataKeys => {
  if (!keys) throw new AppError(400, 'data_encryption_key_missing', 'This installation has no DATA_ENCRYPTION_KEY, which Telegram needs. Deploy it again to add one');
  return keys;
};

// ---------- The Bot API ----------

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
const TELEGRAM_TIMEOUT_MS = 10_000;
/** What @BotFather gives: the bot's ID, a colon, and a secret part. */
export const TELEGRAM_TOKEN = /^(\d{1,20}):[A-Za-z0-9_-]{30,80}$/;

/** Telegram's refusal of a call: its HTTP-like code, its description, and how long to wait after a 429. */
export class TelegramApiError extends Error {
  constructor(
    readonly code: number,
    readonly description: string,
    readonly retryAfter: number | null,
  ) {
    super(`Telegram refused the call (${code})`);
    this.name = 'TelegramApiError';
  }
}

export const telegramUnavailable = () => new AppError(503, 'telegram_unavailable', 'Telegram could not be reached just now. Try again');

/**
 * A Bot API call. Telegram's refusals throw TelegramApiError; no answer at all throws 503 telegram_unavailable. The
 * address holds the token, so neither it nor Telegram's description is logged.
 */
export async function callTelegram(fetcher: Fetcher, token: string, method: string, params: Record<string, unknown> | FormData = {}, timeoutMs = TELEGRAM_TIMEOUT_MS): Promise<unknown> {
  let response: Response;
  try {
    // A file goes as multipart form data, whose boundary fetch sets.
    const form = params instanceof FormData;
    response = await fetcher(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
      method: 'POST',
      ...(form ? {} : { headers: { 'content-type': 'application/json' } }),
      body: form ? params : JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    createLogger().warn('telegram_api_unreachable', { method, errorName: (error as Error).name });
    throw telegramUnavailable();
  }
  const body = (await response.json().catch(() => null)) as { ok?: unknown; result?: unknown; error_code?: unknown; description?: unknown; parameters?: { retry_after?: unknown } } | null;
  if (body?.ok === true) return body.result;
  if (response.status >= 500 || !body) {
    createLogger().warn('telegram_api_failed', { method, status: response.status });
    throw telegramUnavailable();
  }
  const code = typeof body.error_code === 'number' ? body.error_code : response.status;
  const retryAfter = typeof body.parameters?.retry_after === 'number' ? body.parameters.retry_after : null;
  createLogger().warn('telegram_api_refused', { method, status: code });
  throw new TelegramApiError(code, typeof body.description === 'string' ? body.description.slice(0, 300) : '', retryAfter);
}

/** What a refusal means for the admin, while connecting. */
function adminFailure(error: unknown): unknown {
  if (!(error instanceof TelegramApiError)) return error;
  // 401: the token is wrong or was revoked. 404: the address, so the token, is malformed.
  if (error.code === 401 || error.code === 404) return new AppError(400, 'telegram_token_invalid', 'Telegram did not accept the bot token. Copy it again from @BotFather');
  if (error.code === 429) return new AppError(503, 'telegram_unavailable', 'Telegram asked OpenChat to wait. Try again in a minute');
  return new AppError(400, 'telegram_refused', `Telegram refused the change (${error.code})`);
}

async function asAdmin<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw adminFailure(error);
  }
}

/** The bot behind a token, as getMe describes it. */
async function botFor(fetcher: Fetcher, token: string): Promise<TelegramBotDetails> {
  const me = (await asAdmin(() => callTelegram(fetcher, token, 'getMe'))) as { id?: unknown; is_bot?: unknown; username?: unknown; first_name?: unknown; last_name?: unknown };
  const botId = typeof me.id === 'number' ? String(me.id) : null;
  if (!botId || me.is_bot !== true || typeof me.username !== 'string' || botId !== TELEGRAM_TOKEN.exec(token)?.[1]) {
    throw new AppError(400, 'telegram_token_invalid', 'Telegram did not describe a bot for this token. Copy it again from @BotFather');
  }
  const name = [me.first_name, me.last_name].filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ');
  return { botId, botUsername: me.username.slice(0, 64), botName: name ? name.slice(0, 200) : null };
}

/** The updates OpenChat reads. Everything else is not sent. */
export const TELEGRAM_ALLOWED_UPDATES = ['message', 'edited_message', 'message_reaction', 'my_chat_member'] as const;

export const telegramWebhookUrl = (publicBaseUrl: string, connectionId: string) => `${publicBaseUrl.replace(/\/+$/, '')}/api/v1/telegram/webhook/${connectionId}`;

/** Where the bot sends its updates now, if anywhere. */
async function currentWebhook(fetcher: Fetcher, token: string): Promise<{ url: string; pending: number; lastErrorAt: number | null } | null> {
  const info = (await callTelegram(fetcher, token, 'getWebhookInfo')) as { url?: unknown; pending_update_count?: unknown; last_error_date?: unknown };
  return {
    url: typeof info.url === 'string' ? info.url : '',
    pending: typeof info.pending_update_count === 'number' ? info.pending_update_count : 0,
    lastErrorAt: typeof info.last_error_date === 'number' ? info.last_error_date * 1000 : null,
  };
}

const setWebhook = (fetcher: Fetcher, token: string, url: string, secret: string) =>
  asAdmin(() => callTelegram(fetcher, token, 'setWebhook', { url, secret_token: secret, allowed_updates: TELEGRAM_ALLOWED_UPDATES, max_connections: 10 }));

/** Best effort: Telegram stops sending. A failure is logged, and what the admin asked for goes ahead. */
async function dropWebhook(fetcher: Fetcher, token: string, workspaceId: string) {
  try {
    await callTelegram(fetcher, token, 'deleteWebhook');
  } catch (error) {
    createLogger({ workspaceId }).info('telegram_webhook_delete_skipped', { errorName: (error as Error).name });
  }
}

/** Refuses to take a bot whose webhook points elsewhere, unless the admin said to. */
async function mayTakeWebhook(fetcher: Fetcher, token: string, ours: string, replace: boolean) {
  if (replace) return;
  const current = await asAdmin(() => currentWebhook(fetcher, token));
  if (!current?.url || current.url === ours) return;
  let host = 'another address';
  try {
    host = new URL(current.url).host;
  } catch {
    // Not an address Telegram would keep; named generically.
  }
  throw new AppError(409, 'telegram_webhook_in_use', `This bot already sends its messages to ${host}. A bot has one webhook: connect it anyway to move it to OpenChat, or make a new bot`);
}

// ---------- What the admin sees ----------

async function toView(deps: TelegramDeps, keys: DataKeys, row: TelegramConnectionWithSecrets) {
  const url = telegramWebhookUrl(deps.publicBaseUrl, row.id);
  // Read from Telegram each time, so the admin sees whether messages are arriving. Null if it does not answer.
  let webhook: { connected: boolean; pendingUpdates: number; lastErrorAt: string | null } | null = null;
  if (row.enabled) {
    try {
      const current = await currentWebhook(deps.fetcher, await openTelegramSecret(keys, row, 'token'));
      if (current) webhook = { connected: current.url === url, pendingUpdates: current.pending, lastErrorAt: current.lastErrorAt === null ? null : toIso(current.lastErrorAt) };
    } catch {
      webhook = null;
    }
  }
  return {
    id: row.id,
    botId: row.botId,
    botUsername: row.botUsername,
    botName: row.botName,
    link: `https://t.me/${row.botUsername}`,
    enabled: row.enabled,
    webhook,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export interface TelegramDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  publicBaseUrl: string;
}

export async function getTelegram(deps: TelegramDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const row = await telegramAdminRepository(deps.db, ctx).get(workspaceId, websiteId);
  if (!row) throw notFound();
  return toView(deps, requireKeys(deps.keys), row);
}

export interface TelegramInput {
  /** Required to connect. Afterwards, given only to replace it, with a new token for the same bot. */
  token?: string | undefined;
  enabled?: boolean | undefined;
  /** The bot's webhook may be moved from wherever it points now. */
  replaceWebhook?: boolean | undefined;
}

const botTaken = () => new AppError(409, 'telegram_bot_taken', 'This bot is already connected to a website');

/**
 * Connects the website's bot, or changes it. The webhook is set again on every save while the bot is on, which also
 * mends one changed by hand, and removed when it is turned off.
 */
export async function saveTelegram(deps: TelegramDeps, ctx: AdminContext, workspaceId: string, websiteId: string, input: TelegramInput) {
  const keys = requireKeys(deps.keys);
  if (input.token !== undefined && !TELEGRAM_TOKEN.test(input.token)) throw new AppError(400, 'validation_failed', 'A bot token looks like 123456789:AA…, as @BotFather gives it');
  const repo = telegramAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);

  if (!existing) {
    if (!input.token) throw new AppError(400, 'telegram_token_required', 'The bot token is needed to connect');
    const bot = await botFor(deps.fetcher, input.token);
    const id = newId('telegramConnection');
    const url = telegramWebhookUrl(deps.publicBaseUrl, id);
    await mayTakeWebhook(deps.fetcher, input.token, url, input.replaceWebhook === true);
    const secret = generateOpaqueToken();
    // Kept first, so that the webhook never points at a connection that does not exist. Removed again if Telegram refuses.
    const row = await repo.create(workspaceId, websiteId, { id, bot, sealed: await sealBoth(keys, workspaceId, id, { token: input.token, secret }) });
    if (row === 'not_found') throw notFound();
    if (row === 'bot_taken') throw botTaken();
    if (row === 'exists') throw new AppError(409, 'telegram_exists', 'This website was connected to Telegram just now. Reload to see it');
    try {
      await setWebhook(deps.fetcher, input.token, url, secret);
    } catch (error) {
      await repo.remove(workspaceId, websiteId);
      throw error;
    }
    return toView(deps, keys, row);
  }

  const current = { token: await openTelegramSecret(keys, existing, 'token'), secret: await openTelegramSecret(keys, existing, 'secret') };
  const token = input.token ?? current.token;
  const bot = token !== current.token ? await botFor(deps.fetcher, token) : undefined;
  if (bot && bot.botId !== existing.botId) throw new AppError(400, 'telegram_other_bot', 'This token is for another bot. Disconnect this one first, then connect the other');
  const enabled = input.enabled ?? existing.enabled;
  const url = telegramWebhookUrl(deps.publicBaseUrl, existing.id);
  if (enabled && !existing.enabled) await mayTakeWebhook(deps.fetcher, token, url, input.replaceWebhook === true);
  // Sealed again when the token changed, or the row predates the active key.
  const reseal = token !== current.token || existing.sealed.keyVersion !== keys.active.version;
  const row = await repo.update(workspaceId, websiteId, { bot, enabled: input.enabled, sealed: reseal ? await sealBoth(keys, workspaceId, existing.id, { token, secret: current.secret }) : undefined });
  if (row === 'not_found') throw notFound();
  if (row === 'bot_taken') throw botTaken();
  if (enabled) await setWebhook(deps.fetcher, token, url, current.secret);
  else if (existing.enabled) await dropWebhook(deps.fetcher, token, workspaceId);
  return toView(deps, keys, row);
}

/** Disconnects the website's bot and deletes its token. Its webhook is removed first, when Telegram answers. */
export async function deleteTelegram(deps: TelegramDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const repo = telegramAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);
  if (!existing) throw notFound();
  if (deps.keys) await dropWebhook(deps.fetcher, await openTelegramSecret(deps.keys, existing, 'token'), workspaceId);
  if (!(await repo.remove(workspaceId, websiteId))) throw notFound();
}

// ---------- Telegram's webhook ----------

/** `X-Telegram-Bot-Api-Secret-Token`, compared in constant time with the connection's secret. */
export async function hasTelegramSecret(keys: DataKeys, connection: TelegramConnectionWithSecrets, header: string | undefined): Promise<boolean> {
  if (!header) return false;
  return sameText(header, await openTelegramSecret(keys, connection, 'secret'));
}
