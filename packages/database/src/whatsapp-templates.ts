/**
 * The copy of a WhatsApp connection's message templates (ADR-0034). Read by members of the connection's workspace,
 * replaced whole when it is read again from Meta. Every statement is bound to the workspace.
 */
import { newId } from '@openchat/shared';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import type { WhatsAppConnectionWithSecrets } from './whatsapp-repository';
import { whatsappConnectionForWebsite } from './whatsapp-repository';

export interface WhatsAppTemplateRow {
  id: string;
  metaId: string;
  name: string;
  language: string;
  category: string;
  status: string;
  parameterFormat: string;
  componentsJson: string;
  syncedAt: number;
}

/** What Meta lists, before it is stored. */
export type WhatsAppTemplateInput = Omit<WhatsAppTemplateRow, 'id' | 'syncedAt'>;

const COLUMNS = `id, meta_id AS metaId, name, language, category, status, parameter_format AS parameterFormat,
  components_json AS componentsJson, synced_at AS syncedAt`;

export function whatsappTemplatesRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  return {
    /** The website's connection, when it is in this workspace and turned on. */
    async connection(websiteId: string): Promise<(WhatsAppConnectionWithSecrets & { templatesSyncedAt: number | null }) | null> {
      const connection = await whatsappConnectionForWebsite(database, w, websiteId);
      if (!connection?.enabled) return null;
      const synced = await d1.prepare(`SELECT templates_synced_at AS at FROM whatsapp_connections WHERE workspace_id = ?1 AND id = ?2`).bind(w, connection.id).first<{ at: number | null }>();
      return { ...connection, templatesSyncedAt: synced?.at ?? null };
    },

    async list(connectionId: string): Promise<WhatsAppTemplateRow[]> {
      const { results } = await d1.prepare(`SELECT ${COLUMNS} FROM whatsapp_templates WHERE workspace_id = ?1 AND connection_id = ?2 ORDER BY name, language`).bind(w, connectionId).all<WhatsAppTemplateRow>();
      return results;
    },

    async get(templateId: string): Promise<(WhatsAppTemplateRow & { connectionId: string }) | null> {
      return d1.prepare(`SELECT ${COLUMNS}, connection_id AS connectionId FROM whatsapp_templates WHERE workspace_id = ?1 AND id = ?2`).bind(w, templateId).first();
    },

    /**
     * Replaces the copy in one batch, so a reader sees the old list or the new one. A template keeps its ID while
     * its name and language stay, so a picker open across a refresh still names it.
     */
    async replace(connectionId: string, templates: WhatsAppTemplateInput[]): Promise<void> {
      const now = Date.now();
      const keep = JSON.stringify(templates.map((t) => [t.name, t.language]));
      await d1.batch([
        d1
          .prepare(
            `DELETE FROM whatsapp_templates WHERE workspace_id = ?1 AND connection_id = ?2
               AND NOT EXISTS (SELECT 1 FROM json_each(?3) k WHERE json_extract(k.value, '$[0]') = name AND json_extract(k.value, '$[1]') = language)`,
          )
          .bind(w, connectionId, keep),
        ...templates.map((t) =>
          d1
            .prepare(
              `INSERT INTO whatsapp_templates (id, workspace_id, connection_id, meta_id, name, language, category, status, parameter_format, components_json, synced_at)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE EXISTS (SELECT 1 FROM whatsapp_connections WHERE workspace_id = ?2 AND id = ?3)
               ON CONFLICT (workspace_id, connection_id, name, language) DO UPDATE SET
                 meta_id = excluded.meta_id, category = excluded.category, status = excluded.status,
                 parameter_format = excluded.parameter_format, components_json = excluded.components_json, synced_at = excluded.synced_at`,
            )
            .bind(newId('whatsappTemplate'), w, connectionId, t.metaId, t.name, t.language, t.category, t.status, t.parameterFormat, t.componentsJson, now),
        ),
        d1.prepare(`UPDATE whatsapp_connections SET templates_synced_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`).bind(w, connectionId),
      ]);
    },
  };
}
