/**
 * Telegram bots connected to websites (ADR-0036), kept as Messenger's Pages are (see messenger-repository): each change
 * writes its audit row first, under the rule that the actor is still an admin, and the sealed values are handed back
 * only to the code that opens them, never to the API.
 */
import { newId } from '@openchat/shared';
import type { AdminContext } from './admin-repository';
import { actorIsAdmin } from './internal/admin-sql';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

/** The bot token and the webhook's secret, sealed together with one key version. */
export interface SealedTelegramSecrets {
  token: string;
  secret: string;
  keyVersion: number;
}

export interface TelegramConnectionRow {
  id: string;
  workspaceId: string;
  websiteId: string;
  botId: string;
  botUsername: string;
  botName: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export type TelegramConnectionWithSecrets = TelegramConnectionRow & { sealed: SealedTelegramSecrets };

const COLUMNS = `id, workspace_id AS workspaceId, website_id AS websiteId, bot_id AS botId, bot_username AS botUsername, bot_name AS botName,
  enabled, created_at AS createdAt, updated_at AS updatedAt, token_sealed AS token, secret_sealed AS secret, key_version AS keyVersion`;

type Raw = Omit<TelegramConnectionRow, 'enabled'> & { enabled: number } & SealedTelegramSecrets;

const toRow = (raw: Raw): TelegramConnectionWithSecrets => ({
  id: raw.id,
  workspaceId: raw.workspaceId,
  websiteId: raw.websiteId,
  botId: raw.botId,
  botUsername: raw.botUsername,
  botName: raw.botName,
  enabled: raw.enabled === 1,
  createdAt: raw.createdAt,
  updatedAt: raw.updatedAt,
  sealed: { token: raw.token, secret: raw.secret, keyVersion: raw.keyVersion },
});

const isDuplicate = (error: unknown) => error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
/** The bot is connected to another website, or this website already has one. */
const takenBy = (error: unknown): 'bot_taken' | 'exists' => (error instanceof Error && /bot_id/.test(error.message) ? 'bot_taken' : 'exists');

export interface TelegramBotDetails {
  botId: string;
  botUsername: string;
  botName: string | null;
}

export interface TelegramConnectionChange {
  /** What Telegram said of the bot just now, given whenever it was asked again. */
  bot?: TelegramBotDetails | undefined;
  enabled?: boolean | undefined;
  /** Both, sealed again together, or neither. */
  sealed?: SealedTelegramSecrets | undefined;
}

export function telegramAdminRepository(database: Database, ctx: AdminContext) {
  const d1 = rawHandle(database);
  const actor = ctx.userId;

  const audit = (action: string, workspaceId: string, websiteId: string, id: string) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
         SELECT ?1, s.workspace_id, 'user', ?2, ?5, 'website', s.id, ${DB_NOW_MS}
           FROM websites s WHERE s.workspace_id = ?3 AND s.id = ?4 AND ${actorIsAdmin('?2')}`,
      )
      .bind(id, actor, workspaceId, websiteId, action);

  return {
    /** Null when the website has none, or is not in this workspace. */
    async get(workspaceId: string, websiteId: string): Promise<TelegramConnectionWithSecrets | null> {
      const raw = await d1.prepare(`SELECT ${COLUMNS} FROM telegram_connections WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
      return raw ? toRow(raw) : null;
    },

    async create(workspaceId: string, websiteId: string, input: { id: string; bot: TelegramBotDetails; sealed: SealedTelegramSecrets }): Promise<TelegramConnectionWithSecrets | 'not_found' | 'bot_taken' | 'exists'> {
      const auditId = newId('audit');
      try {
        const [allowed] = await d1.batch([
          audit('telegram.connected', workspaceId, websiteId, auditId),
          d1
            .prepare(
              `INSERT INTO telegram_connections (id, workspace_id, website_id, bot_id, bot_username, bot_name, token_sealed, secret_sealed, key_version, enabled, created_at, updated_at)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM audit_log WHERE id = ?10)`,
            )
            .bind(input.id, workspaceId, websiteId, input.bot.botId, input.bot.botUsername, input.bot.botName, input.sealed.token, input.sealed.secret, input.sealed.keyVersion, auditId),
        ]);
        if (allowed?.meta.changes !== 1) return 'not_found';
      } catch (error) {
        if (isDuplicate(error)) return takenBy(error);
        throw error;
      }
      return (await this.get(workspaceId, websiteId)) ?? 'not_found';
    },

    async update(workspaceId: string, websiteId: string, change: TelegramConnectionChange): Promise<TelegramConnectionWithSecrets | 'not_found' | 'bot_taken'> {
      const auditId = newId('audit');
      const { bot, sealed } = change;
      try {
        const [allowed] = await d1.batch([
          audit('telegram.updated', workspaceId, websiteId, auditId),
          d1
            .prepare(
              `UPDATE telegram_connections SET
                 bot_id = COALESCE(?3, bot_id), bot_username = COALESCE(?4, bot_username),
                 bot_name = CASE WHEN ?5 THEN ?6 ELSE bot_name END,
                 enabled = COALESCE(?7, enabled),
                 token_sealed = COALESCE(?8, token_sealed), secret_sealed = COALESCE(?9, secret_sealed), key_version = COALESCE(?10, key_version),
                 updated_at = ${DB_NOW_MS}
               WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?11)`,
            )
            .bind(
              workspaceId,
              websiteId,
              bot?.botId ?? null,
              bot?.botUsername ?? null,
              bot ? 1 : 0,
              bot?.botName ?? null,
              change.enabled === undefined ? null : change.enabled ? 1 : 0,
              sealed?.token ?? null,
              sealed?.secret ?? null,
              sealed?.keyVersion ?? null,
              auditId,
            ),
        ]);
        if (allowed?.meta.changes !== 1) return 'not_found';
      } catch (error) {
        if (isDuplicate(error)) return 'bot_taken';
        throw error;
      }
      return (await this.get(workspaceId, websiteId)) ?? 'not_found';
    },

    /** The audit row is written only if there is a connection to remove, so a repeat leaves no trace. */
    async remove(workspaceId: string, websiteId: string): Promise<boolean> {
      const auditId = newId('audit');
      const [, removed] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, created_at)
             SELECT ?1, c.workspace_id, 'user', ?2, 'telegram.disconnected', 'website', c.website_id, ${DB_NOW_MS}
               FROM telegram_connections c WHERE c.workspace_id = ?3 AND c.website_id = ?4 AND ${actorIsAdmin('?2')}`,
          )
          .bind(auditId, actor, workspaceId, websiteId),
        d1.prepare(`DELETE FROM telegram_connections WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`).bind(workspaceId, websiteId, auditId),
      ]);
      return removed?.meta.changes === 1;
    },
  };
}

/** For Telegram's webhook, which has no signed-in user: the connection named in its address. The caller checks the secret header first. */
export async function findTelegramConnection(database: Database, connectionId: string): Promise<TelegramConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM telegram_connections WHERE id = ?1`).bind(connectionId).first<Raw>();
  return raw ? toRow(raw) : null;
}

/** For background jobs, which act for a website rather than a person: its bot, if it still has one. */
export async function telegramConnectionForWebsite(database: Database, workspaceId: string, websiteId: string): Promise<TelegramConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM telegram_connections WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
  return raw ? toRow(raw) : null;
}
