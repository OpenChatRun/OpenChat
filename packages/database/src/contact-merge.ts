/**
 * Merging one contact, the duplicate, into another, the kept contact (ADR-0037). One batch, guarded by its audit row
 * (Pattern 2a): every condition is decided in SQL at commit, and nothing moves unless the audit row went in.
 */
import { newId } from '@openchat/shared';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

export const CONTACT_MERGED_TOPIC = 'contact.merged';

/**
 * The contact a conversation or message should belong to: the kept contact if this one was merged, else itself. For
 * a write that read its contact before a merge committed. `workspace` and `contact` are SQL parameters.
 */
export const liveContactSql = (workspace: string, contact: string) =>
  `COALESCE((SELECT merged_into_contact_id FROM contacts WHERE workspace_id = ${workspace} AND id = ${contact}), ${contact})`;

/** Why a merge is refused. Checked in this order, the same as the batch's guard. */
export type ContactMergeRefusal = 'not_found' | 'same' | 'already_merged' | 'email_conflict' | 'channel_conflict' | 'changed';
export type ContactMergeResult = { outcome: 'merged'; conversations: number } | { outcome: ContactMergeRefusal };

/** Both contacts have an identity on one channel. ?1 is the workspace, ?2 the kept contact and ?3 the duplicate. */
const SHARED_CHANNEL = `(
  (EXISTS (SELECT 1 FROM whatsapp_identities WHERE workspace_id = ?1 AND contact_id = ?2) AND EXISTS (SELECT 1 FROM whatsapp_identities WHERE workspace_id = ?1 AND contact_id = ?3))
  OR (EXISTS (SELECT 1 FROM telegram_identities WHERE workspace_id = ?1 AND contact_id = ?2) AND EXISTS (SELECT 1 FROM telegram_identities WHERE workspace_id = ?1 AND contact_id = ?3))
  OR EXISTS (SELECT 1 FROM messenger_identities a JOIN messenger_identities b ON b.workspace_id = a.workspace_id AND b.channel = a.channel
              WHERE a.workspace_id = ?1 AND a.contact_id = ?2 AND b.contact_id = ?3))`;

/** The two rows, read in one statement. ?1 is the workspace, ?2 the kept contact and ?3 the duplicate. */
const PAIR = `(SELECT * FROM contacts WHERE workspace_id = ?1 AND id = ?2) k, (SELECT * FROM contacts WHERE workspace_id = ?1 AND id = ?3) d`;
const ALLOWED = `?2 <> ?3 AND k.merged_into_contact_id IS NULL AND d.merged_into_contact_id IS NULL
  AND NOT (k.email IS NOT NULL AND d.email IS NOT NULL AND k.email <> d.email) AND NOT ${SHARED_CHANNEL}`;

export async function mergeContacts(database: Database, ctx: WorkspaceContext, keptId: string, duplicateId: string): Promise<ContactMergeResult> {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const audit = newId('audit');
  // ?1 workspace, ?2 kept, ?3 duplicate, ?4 audit row. Every statement after the first holds only if that row went in.
  const done = `EXISTS (SELECT 1 FROM audit_log WHERE id = ?4)`;
  const bind = <T extends unknown[]>(sql: string, ...more: T) => d1.prepare(sql).bind(w, keptId, duplicateId, audit, ...more);
  const results = await d1.batch([
    bind(
      `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
       SELECT ?4, ?1, 'user', (SELECT user_id FROM workspace_members WHERE id = ?5), 'contact.merged', 'contact', ?2,
              json_object('mergedContactId', ?3, 'conversations', (SELECT COUNT(*) FROM conversations WHERE workspace_id = ?1 AND contact_id = ?3)), ${DB_NOW_MS}
         FROM ${PAIR} WHERE ${ALLOWED}`,
      ctx.memberId,
    ),
    // The kept contact's own values win. An email taken from the duplicate brings the consent and the Not spam mark
    // that belong to that address with it.
    bind(
      `UPDATE contacts SET
              name = COALESCE(contacts.name, d.name),
              phone = COALESCE(contacts.phone, d.phone),
              follow_up_consent_at = CASE WHEN contacts.email IS NULL AND d.email IS NOT NULL THEN d.follow_up_consent_at ELSE contacts.follow_up_consent_at END,
              follow_up_consent_source = CASE WHEN contacts.email IS NULL AND d.email IS NOT NULL THEN d.follow_up_consent_source ELSE contacts.follow_up_consent_source END,
              email_trusted_at = CASE WHEN contacts.email IS NULL AND d.email IS NOT NULL THEN d.email_trusted_at ELSE contacts.email_trusted_at END,
              email = COALESCE(contacts.email, d.email),
              attributes_json = CASE WHEN json_valid(d.attributes_json) AND json_type(d.attributes_json) = 'object'
                                     THEN json_patch(d.attributes_json, CASE WHEN json_valid(contacts.attributes_json) AND json_type(contacts.attributes_json) = 'object' THEN contacts.attributes_json ELSE '{}' END)
                                     ELSE contacts.attributes_json END,
              first_seen_at = MIN(contacts.first_seen_at, d.first_seen_at),
              last_seen_at = MAX(contacts.last_seen_at, d.last_seen_at),
              updated_at = ${DB_NOW_MS}
         FROM (SELECT * FROM contacts WHERE workspace_id = ?1 AND id = ?3) d
        WHERE contacts.workspace_id = ?1 AND contacts.id = ?2 AND ${done}`,
    ),
    // Their version moves, so that members' clients read them again, with the kept contact's name.
    bind(`UPDATE conversations SET contact_id = ?2, version = version + 1, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done}`),
    bind(`UPDATE visitors SET contact_id = ?2 WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done}`),
    bind(`UPDATE whatsapp_identities SET contact_id = ?2 WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done}`),
    bind(`UPDATE messenger_identities SET contact_id = ?2 WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done}`),
    bind(`UPDATE telegram_identities SET contact_id = ?2 WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done}`),
    bind(`INSERT INTO contact_tags (workspace_id, contact_id, tag_id, created_at) SELECT workspace_id, ?2, tag_id, created_at FROM contact_tags WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done} ON CONFLICT DO NOTHING`),
    bind(`DELETE FROM contact_tags WHERE workspace_id = ?1 AND contact_id = ?3 AND ${done}`),
    // Contacts merged into the duplicate before now point at the kept contact, so a pointer never leads to another.
    bind(`UPDATE contacts SET merged_into_contact_id = ?2, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND merged_into_contact_id = ?3 AND ${done}`),
    bind(`UPDATE contacts SET merged_into_contact_id = ?2, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?3 AND ${done}`),
    bind(
      `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
       SELECT ?5, ?1, '${CONTACT_MERGED_TOPIC}', ?2, json_object('contactId', ?2, 'mergedContactId', ?3,
              'conversationIds', (SELECT json_group_array(id) FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2)), ${DB_NOW_MS}
        WHERE ${done}`,
      newId('outbox'),
    ),
  ]);
  if (results[0]?.meta.changes === 1) {
    const row = await d1.prepare(`SELECT json_extract(metadata_json, '$.conversations') AS n FROM audit_log WHERE id = ?1`).bind(audit).first<{ n: number }>();
    return { outcome: 'merged', conversations: row?.n ?? 0 };
  }
  return { outcome: await refusal(database, w, keptId, duplicateId) };
}

/** Why the batch did nothing, read afterwards. The batch itself decided; this only names the reason. */
async function refusal(database: Database, w: string, keptId: string, duplicateId: string): Promise<ContactMergeRefusal> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT k.id IS NOT NULL AS kept, d.id IS NOT NULL AS duplicate,
              (k.merged_into_contact_id IS NOT NULL OR d.merged_into_contact_id IS NOT NULL) AS merged,
              (k.email IS NOT NULL AND d.email IS NOT NULL AND k.email <> d.email) AS emailConflict,
              ${SHARED_CHANNEL} AS channelConflict
         FROM (SELECT 1) one
         LEFT JOIN contacts k ON k.workspace_id = ?1 AND k.id = ?2
         LEFT JOIN contacts d ON d.workspace_id = ?1 AND d.id = ?3`,
    )
    .bind(w, keptId, duplicateId)
    .first<{ kept: number; duplicate: number; merged: number | null; emailConflict: number | null; channelConflict: number }>();
  if (!row || !row.kept || !row.duplicate) return 'not_found';
  if (keptId === duplicateId) return 'same';
  if (row.merged) return 'already_merged';
  if (row.emailConflict) return 'email_conflict';
  if (row.channelConflict) return 'channel_conflict';
  // Allowed now: something changed between the batch and this read. Asking again will do.
  return 'changed';
}
