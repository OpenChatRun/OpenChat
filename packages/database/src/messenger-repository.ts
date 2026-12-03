/**
 * Facebook Pages connected to websites (ADR-0027), kept as WhatsApp's numbers are (see whatsapp-repository): each
 * change writes its audit row first, under the rule that the actor is still an admin, and the sealed values are handed
 * back only to the code that opens them, never to the API.
 */
import { newId } from '@openchat/shared';
import type { AdminContext } from './admin-repository';
import { actorIsAdmin } from './internal/admin-sql';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import type { SealedMetaSecrets } from './whatsapp-repository';

export interface MessengerConnectionRow {
  id: string;
  workspaceId: string;
  websiteId: string;
  pageId: string;
  pageName: string | null;
  enabled: boolean;
  /** The Instagram account linked to the Page (ADR-0028): null until Instagram is first turned on. */
  instagram: { accountId: string; username: string | null; enabled: boolean } | null;
  createdAt: number;
  updatedAt: number;
}

export type MessengerConnectionWithSecrets = MessengerConnectionRow & { sealed: SealedMetaSecrets };

const COLUMNS = `id, workspace_id AS workspaceId, website_id AS websiteId, page_id AS pageId, page_name AS pageName,
  enabled, instagram_account_id AS instagramAccountId, instagram_username AS instagramUsername, instagram_enabled AS instagramEnabled,
  created_at AS createdAt, updated_at AS updatedAt,
  access_token_sealed AS accessToken, app_secret_sealed AS appSecret, verify_token_sealed AS verifyToken, key_version AS keyVersion`;

type Raw = Omit<MessengerConnectionRow, 'enabled' | 'instagram'> & {
  enabled: number;
  instagramAccountId: string | null;
  instagramUsername: string | null;
  instagramEnabled: number;
} & SealedMetaSecrets;

const toRow = (raw: Raw): MessengerConnectionWithSecrets => ({
  id: raw.id,
  workspaceId: raw.workspaceId,
  websiteId: raw.websiteId,
  pageId: raw.pageId,
  pageName: raw.pageName,
  enabled: raw.enabled === 1,
  instagram: raw.instagramAccountId ? { accountId: raw.instagramAccountId, username: raw.instagramUsername, enabled: raw.instagramEnabled === 1 } : null,
  createdAt: raw.createdAt,
  updatedAt: raw.updatedAt,
  sealed: { accessToken: raw.accessToken, appSecret: raw.appSecret, verifyToken: raw.verifyToken, keyVersion: raw.keyVersion },
});

/** The Page or its Instagram account is connected elsewhere, or this website already has one. */
const isDuplicate = (error: unknown) => error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
const takenBy = (error: unknown): 'page_taken' | 'exists' => (error instanceof Error && /page_id/.test(error.message) ? 'page_taken' : 'exists');
const updateTakenBy = (error: unknown): 'page_taken' | 'instagram_taken' => (error instanceof Error && /instagram_account_id/.test(error.message) ? 'instagram_taken' : 'page_taken');

export interface NewMessengerConnection {
  id: string;
  pageId: string;
  pageName: string | null;
  sealed: SealedMetaSecrets;
}

export interface MessengerConnectionChange {
  pageId?: string | undefined;
  pageName?: string | null | undefined;
  enabled?: boolean | undefined;
  /** Instagram turned on, with the account Meta named just now, or off. The account is kept when it is turned off. */
  instagram?: { accountId: string; username: string | null; enabled: true } | { enabled: false } | undefined;
  /** All three, sealed again together, or none. */
  sealed?: SealedMetaSecrets | undefined;
}

export function messengerAdminRepository(database: Database, ctx: AdminContext) {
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
    async get(workspaceId: string, websiteId: string): Promise<MessengerConnectionWithSecrets | null> {
      const raw = await d1.prepare(`SELECT ${COLUMNS} FROM messenger_connections WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
      return raw ? toRow(raw) : null;
    },

    async create(workspaceId: string, websiteId: string, input: NewMessengerConnection): Promise<MessengerConnectionWithSecrets | 'not_found' | 'page_taken' | 'exists'> {
      const auditId = newId('audit');
      try {
        const [allowed] = await d1.batch([
          audit('messenger.connected', workspaceId, websiteId, auditId),
          d1
            .prepare(
              `INSERT INTO messenger_connections (id, workspace_id, website_id, page_id, page_name,
                 access_token_sealed, app_secret_sealed, verify_token_sealed, key_version, enabled, created_at, updated_at)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM audit_log WHERE id = ?10)`,
            )
            .bind(
              input.id,
              workspaceId,
              websiteId,
              input.pageId,
              input.pageName,
              input.sealed.accessToken,
              input.sealed.appSecret,
              input.sealed.verifyToken,
              input.sealed.keyVersion,
              auditId,
            ),
        ]);
        if (allowed?.meta.changes !== 1) return 'not_found';
      } catch (error) {
        if (isDuplicate(error)) return takenBy(error);
        throw error;
      }
      return (await this.get(workspaceId, websiteId)) ?? 'not_found';
    },

    async update(workspaceId: string, websiteId: string, change: MessengerConnectionChange): Promise<MessengerConnectionWithSecrets | 'not_found' | 'page_taken' | 'instagram_taken'> {
      const auditId = newId('audit');
      const sealed = change.sealed;
      // The Page's name is replaced whenever given, NULL included, since it is what Meta said at the last check.
      const display = change.pageName !== undefined;
      const instagram = change.instagram;
      const linked = instagram?.enabled ? instagram : null;
      try {
        const [allowed] = await d1.batch([
          audit('messenger.updated', workspaceId, websiteId, auditId),
          d1
            .prepare(
              `UPDATE messenger_connections SET
                 page_id = COALESCE(?3, page_id),
                 page_name = CASE WHEN ?4 THEN ?5 ELSE page_name END,
                 enabled = COALESCE(?6, enabled),
                 access_token_sealed = COALESCE(?7, access_token_sealed), app_secret_sealed = COALESCE(?8, app_secret_sealed),
                 verify_token_sealed = COALESCE(?9, verify_token_sealed), key_version = COALESCE(?10, key_version),
                 instagram_account_id = CASE WHEN ?12 THEN ?13 ELSE instagram_account_id END,
                 instagram_username = CASE WHEN ?12 THEN ?14 ELSE instagram_username END,
                 instagram_enabled = COALESCE(?15, instagram_enabled),
                 updated_at = ${DB_NOW_MS}
               WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?11)`,
            )
            .bind(
              workspaceId,
              websiteId,
              change.pageId ?? null,
              display ? 1 : 0,
              change.pageName ?? null,
              change.enabled === undefined ? null : change.enabled ? 1 : 0,
              sealed?.accessToken ?? null,
              sealed?.appSecret ?? null,
              sealed?.verifyToken ?? null,
              sealed?.keyVersion ?? null,
              auditId,
              linked ? 1 : 0,
              linked?.accountId ?? null,
              linked?.username ?? null,
              instagram === undefined ? null : instagram.enabled ? 1 : 0,
            ),
        ]);
        if (allowed?.meta.changes !== 1) return 'not_found';
      } catch (error) {
        if (isDuplicate(error)) return updateTakenBy(error);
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
             SELECT ?1, c.workspace_id, 'user', ?2, 'messenger.disconnected', 'website', c.website_id, ${DB_NOW_MS}
               FROM messenger_connections c WHERE c.workspace_id = ?3 AND c.website_id = ?4 AND ${actorIsAdmin('?2')}`,
          )
          .bind(auditId, actor, workspaceId, websiteId),
        d1.prepare(`DELETE FROM messenger_connections WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`).bind(workspaceId, websiteId, auditId),
      ]);
      return removed?.meta.changes === 1;
    },
  };
}

/**
 * For Meta's webhook, which has no signed-in user: the connection named in its address. The caller must check
 * Meta's signature with the app secret before trusting anything else in the request.
 */
export async function findMessengerConnection(database: Database, connectionId: string): Promise<MessengerConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM messenger_connections WHERE id = ?1`).bind(connectionId).first<Raw>();
  return raw ? toRow(raw) : null;
}

/** For background jobs, which act for a website rather than a person: its Page connection, if it still has one. */
export async function messengerConnectionForWebsite(database: Database, workspaceId: string, websiteId: string): Promise<MessengerConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM messenger_connections WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
  return raw ? toRow(raw) : null;
}
