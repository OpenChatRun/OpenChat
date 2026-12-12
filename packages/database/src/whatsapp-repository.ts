/**
 * WhatsApp numbers connected to websites (ADR-0026). Websites are the installation admin's (ADR-0016), so connecting
 * one is too: each change writes its audit row first, under the rule that the actor is still an admin, and the change
 * itself checks that the row exists. The sealed values are handed back only to the code that opens them, never to the
 * API.
 */
import { newId } from '@openchat/shared';
import type { AdminContext } from './admin-repository';
import { actorIsAdmin } from './internal/admin-sql';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

export interface WhatsAppConnectionRow {
  id: string;
  workspaceId: string;
  websiteId: string;
  phoneNumberId: string;
  businessAccountId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Ciphertexts, all sealed with one key version. See @openchat/auth's data encryption. */
export interface SealedWhatsAppSecrets {
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  keyVersion: number;
}

/** The same shape seals a Messenger connection's keys (ADR-0027). */
export type SealedMetaSecrets = SealedWhatsAppSecrets;

export type WhatsAppConnectionWithSecrets = WhatsAppConnectionRow & { sealed: SealedWhatsAppSecrets };

const COLUMNS = `id, workspace_id AS workspaceId, website_id AS websiteId, phone_number_id AS phoneNumberId,
  business_account_id AS businessAccountId, display_phone_number AS displayPhoneNumber, verified_name AS verifiedName,
  enabled, created_at AS createdAt, updated_at AS updatedAt,
  access_token_sealed AS accessToken, app_secret_sealed AS appSecret, verify_token_sealed AS verifyToken, key_version AS keyVersion`;

type Raw = Omit<WhatsAppConnectionRow, 'enabled'> & { enabled: number } & SealedWhatsAppSecrets;

const toRow = (raw: Raw): WhatsAppConnectionWithSecrets => ({
  id: raw.id,
  workspaceId: raw.workspaceId,
  websiteId: raw.websiteId,
  phoneNumberId: raw.phoneNumberId,
  businessAccountId: raw.businessAccountId,
  displayPhoneNumber: raw.displayPhoneNumber,
  verifiedName: raw.verifiedName,
  enabled: raw.enabled === 1,
  createdAt: raw.createdAt,
  updatedAt: raw.updatedAt,
  sealed: { accessToken: raw.accessToken, appSecret: raw.appSecret, verifyToken: raw.verifyToken, keyVersion: raw.keyVersion },
});

/** The number is connected elsewhere, or this website already has one. */
const isDuplicate = (error: unknown) => error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
const takenBy = (error: unknown): 'number_taken' | 'exists' => (error instanceof Error && /phone_number_id/.test(error.message) ? 'number_taken' : 'exists');

export interface NewWhatsAppConnection {
  id: string;
  phoneNumberId: string;
  businessAccountId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  sealed: SealedWhatsAppSecrets;
}

export interface WhatsAppConnectionChange {
  phoneNumberId?: string | undefined;
  businessAccountId?: string | undefined;
  displayPhoneNumber?: string | null | undefined;
  verifiedName?: string | null | undefined;
  enabled?: boolean | undefined;
  /** All three, sealed again together, or none. */
  sealed?: SealedWhatsAppSecrets | undefined;
}

export function whatsappAdminRepository(database: Database, ctx: AdminContext) {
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
    async get(workspaceId: string, websiteId: string): Promise<WhatsAppConnectionWithSecrets | null> {
      const raw = await d1.prepare(`SELECT ${COLUMNS} FROM whatsapp_connections WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
      return raw ? toRow(raw) : null;
    },

    async create(workspaceId: string, websiteId: string, input: NewWhatsAppConnection): Promise<WhatsAppConnectionWithSecrets | 'not_found' | 'number_taken' | 'exists'> {
      const auditId = newId('audit');
      try {
        const [allowed] = await d1.batch([
          audit('whatsapp.connected', workspaceId, websiteId, auditId),
          d1
            .prepare(
              `INSERT INTO whatsapp_connections (id, workspace_id, website_id, phone_number_id, business_account_id, display_phone_number, verified_name,
                 access_token_sealed, app_secret_sealed, verify_token_sealed, key_version, enabled, created_at, updated_at)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM audit_log WHERE id = ?12)`,
            )
            .bind(
              input.id,
              workspaceId,
              websiteId,
              input.phoneNumberId,
              input.businessAccountId,
              input.displayPhoneNumber,
              input.verifiedName,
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

    async update(workspaceId: string, websiteId: string, change: WhatsAppConnectionChange): Promise<WhatsAppConnectionWithSecrets | 'not_found' | 'number_taken'> {
      const auditId = newId('audit');
      const sealed = change.sealed;
      // The display fields are replaced whenever given, NULL included, since they are what Meta said at the last check.
      const display = change.displayPhoneNumber !== undefined || change.verifiedName !== undefined;
      try {
        const [allowed] = await d1.batch([
          audit('whatsapp.updated', workspaceId, websiteId, auditId),
          d1
            .prepare(
              `UPDATE whatsapp_connections SET
                 phone_number_id = COALESCE(?3, phone_number_id), business_account_id = COALESCE(?4, business_account_id),
                 templates_synced_at = CASE WHEN ?4 IS NOT NULL AND ?4 <> business_account_id THEN NULL ELSE templates_synced_at END,
                 display_phone_number = CASE WHEN ?5 THEN ?6 ELSE display_phone_number END,
                 verified_name = CASE WHEN ?5 THEN ?7 ELSE verified_name END,
                 enabled = COALESCE(?8, enabled),
                 access_token_sealed = COALESCE(?9, access_token_sealed), app_secret_sealed = COALESCE(?10, app_secret_sealed),
                 verify_token_sealed = COALESCE(?11, verify_token_sealed), key_version = COALESCE(?12, key_version),
                 updated_at = ${DB_NOW_MS}
               WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?13)`,
            )
            .bind(
              workspaceId,
              websiteId,
              change.phoneNumberId ?? null,
              change.businessAccountId ?? null,
              display ? 1 : 0,
              change.displayPhoneNumber ?? null,
              change.verifiedName ?? null,
              change.enabled === undefined ? null : change.enabled ? 1 : 0,
              sealed?.accessToken ?? null,
              sealed?.appSecret ?? null,
              sealed?.verifyToken ?? null,
              sealed?.keyVersion ?? null,
              auditId,
            ),
          // Another business account has other templates (ADR-0034): the copy goes, and is read again when next asked for.
          d1
            .prepare(
              `DELETE FROM whatsapp_templates WHERE workspace_id = ?1 AND connection_id IN
                 (SELECT id FROM whatsapp_connections WHERE workspace_id = ?1 AND website_id = ?2 AND templates_synced_at IS NULL)`,
            )
            .bind(workspaceId, websiteId),
        ]);
        if (allowed?.meta.changes !== 1) return 'not_found';
      } catch (error) {
        if (isDuplicate(error)) return 'number_taken';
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
             SELECT ?1, c.workspace_id, 'user', ?2, 'whatsapp.disconnected', 'website', c.website_id, ${DB_NOW_MS}
               FROM whatsapp_connections c WHERE c.workspace_id = ?3 AND c.website_id = ?4 AND ${actorIsAdmin('?2')}`,
          )
          .bind(auditId, actor, workspaceId, websiteId),
        d1.prepare(`DELETE FROM whatsapp_connections WHERE workspace_id = ?1 AND website_id = ?2 AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?3)`).bind(workspaceId, websiteId, auditId),
      ]);
      return removed?.meta.changes === 1;
    },
  };
}

/**
 * For Meta's webhook, which has no signed-in user: the connection named in its address. The caller must check
 * Meta's signature with the app secret before trusting anything else in the request.
 */
export async function findWhatsAppConnection(database: Database, connectionId: string): Promise<WhatsAppConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM whatsapp_connections WHERE id = ?1`).bind(connectionId).first<Raw>();
  return raw ? toRow(raw) : null;
}

/** For background jobs, which act for a website rather than a person: its connection, if it still has one. */
export async function whatsappConnectionForWebsite(database: Database, workspaceId: string, websiteId: string): Promise<WhatsAppConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM whatsapp_connections WHERE workspace_id = ?1 AND website_id = ?2`).bind(workspaceId, websiteId).first<Raw>();
  return raw ? toRow(raw) : null;
}

/** The connection of a number, for a webhook that carries another number of the same Meta app. */
export async function findWhatsAppConnectionByNumber(database: Database, phoneNumberId: string): Promise<WhatsAppConnectionWithSecrets | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${COLUMNS} FROM whatsapp_connections WHERE phone_number_id = ?1`).bind(phoneNumberId).first<Raw>();
  return raw ? toRow(raw) : null;
}
