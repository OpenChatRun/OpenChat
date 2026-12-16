/**
 * The copy of a WhatsApp connection's message templates (ADR-0034). Read by members of the connection's workspace,
 * replaced whole when it is read again from Meta. Every statement is bound to the workspace.
 */
import { deterministicId, newId } from '@openchat/shared';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';
import { MESSAGE_SELECT, type StoredMessage } from './repositories';
import type { WhatsAppConnectionWithSecrets } from './whatsapp-repository';
import { whatsappConnectionForWebsite } from './whatsapp-repository';
import { liveContactSql } from './contact-merge';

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
     * A template's message, by this member, to go out by the send job as a reply does (`whatsapp.delivery`). A
     * resolved conversation opens again, so the customer's answer comes back to it: its event and the inbox's notice
     * are written only with the message, before the status changes. A replay of the client ID inserts nothing.
     */
    async sendTemplate(conversationId: string, input: { clientMessageId: string; content: string; metadata: Record<string, unknown> }): Promise<{ created: boolean; message: StoredMessage } | null> {
      const id = newId('message');
      const inserted = `EXISTS (SELECT 1 FROM messages WHERE id = ?3)`;
      const [insert] = await d1.batch([
        ...messageStatements(d1, { id, workspaceId: w, conversationId, clientMessageId: input.clientMessageId, sender: { type: 'member', id: ctx.memberId }, type: 'text', content: input.content, metadata: input.metadata }),
        d1
          .prepare(
            `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
             SELECT ?4, workspace_id, id, 'status_changed', 'member', ?5, json_object('status', 'open'), ${DB_NOW_MS}
               FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND status <> 'open' AND ${inserted}`,
          )
          .bind(w, conversationId, id, newId('event'), ctx.memberId),
        d1
          .prepare(
            `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
             SELECT ?4, workspace_id, 'conversation.updated', id, json_object('conversationId', id, 'version', version + 1, 'actorId', ?5), ${DB_NOW_MS}
               FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND status <> 'open' AND ${inserted}`,
          )
          .bind(w, conversationId, id, newId('outbox'), ctx.memberId),
        d1
          .prepare(`UPDATE conversations SET status = 'open', version = version + 1, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND status <> 'open' AND ${inserted}`)
          .bind(w, conversationId, id),
      ]);
      const message = await d1.prepare(`${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.client_message_id = ?3`).bind(w, conversationId, input.clientMessageId).first<StoredMessage>();
      return message ? { created: insert?.meta.changes === 1, message } : null;
    },

    /**
     * The website through which a member may write first to a contact (ADR-0034): the one whose WhatsApp number, still
     * on, the contact wrote to. A contact who never wrote on WhatsApp has none, so OpenChat never writes to a typed number.
     * With several, the newest identity.
     */
    async websiteForContact(contactId: string): Promise<string | null> {
      const row = await d1
        .prepare(
          `SELECT c.website_id AS websiteId FROM whatsapp_identities i
             JOIN whatsapp_connections c ON c.workspace_id = i.workspace_id AND c.phone_number_id = i.phone_number_id AND c.enabled = 1
            WHERE i.workspace_id = ?1 AND i.contact_id = ?2 ORDER BY i.updated_at DESC, i.id LIMIT 1`,
        )
        .bind(w, contactId)
        .first<{ websiteId: string }>();
      return row?.websiteId ?? null;
    },

    /** A message this member sent to the contact before with this client ID, in whichever conversation: a replay. */
    async sentToContact(contactId: string, clientMessageId: string): Promise<StoredMessage | null> {
      return d1
        .prepare(
          `${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.client_message_id = ?3 AND m.sender_type = 'member' AND m.sender_id = ?4
             AND m.conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2)`,
        )
        .bind(w, contactId, clientMessageId, ctx.memberId)
        .first<StoredMessage>();
    },

    /**
     * A new WhatsApp conversation with the contact, assigned to this member, whose first message is the template. Its ID
     * comes from the client ID, so a retry finds the same one. No routing rule applies: the member chose to write. Null
     * when the installation refused the conversation in SQL, as Cloud's plan allowance does, and nothing was written.
     */
    async startWithTemplate(contactId: string, websiteId: string, input: { clientMessageId: string; content: string; metadata: Record<string, unknown> }): Promise<{ created: boolean; message: StoredMessage } | null> {
      const conversationId = await deterministicId('conversation', `whatsapp-template|${w}|${contactId}|${ctx.memberId}|${input.clientMessageId}`);
      const id = newId('message');
      const results = await d1.batch([
        d1
          .prepare(
            `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel, assigned_member_id, last_message_at, created_at, updated_at)
             SELECT ?1, ?2, ?3, ${liveContactSql('?2', '?4')}, 'whatsapp', ?5, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}
              WHERE EXISTS (SELECT 1 FROM contacts WHERE workspace_id = ?2 AND id = ?4)
             ON CONFLICT (id) DO NOTHING`,
          )
          .bind(conversationId, w, websiteId, contactId, ctx.memberId),
        ...messageStatements(d1, { id, workspaceId: w, conversationId, clientMessageId: input.clientMessageId, sender: { type: 'member', id: ctx.memberId }, type: 'text', content: input.content, metadata: input.metadata }),
        d1
          .prepare(
            `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
             SELECT ?1, c.workspace_id, 'conversation.created', c.id, json_object('conversationId', c.id), ${DB_NOW_MS}
               FROM conversations c WHERE c.workspace_id = ?2 AND c.id = ?3 AND c.last_message_seq = 1 AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ?4)`,
          )
          .bind(newId('outbox'), w, conversationId, id),
      ]);
      const message = await d1.prepare(`${MESSAGE_SELECT} WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.client_message_id = ?3`).bind(w, conversationId, input.clientMessageId).first<StoredMessage>();
      return message ? { created: results[1]?.meta.changes === 1, message } : null;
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
