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

/** Whether a member blocked this contact (ADR-0045). `w` and `contact` are SQL. */
export const contactBlockedSql = (w: string, contact: string) => `EXISTS (SELECT 1 FROM contacts bk WHERE bk.workspace_id = ${w} AND bk.id = ${contact} AND bk.blocked_at IS NOT NULL)`;

/**
 * Whether a contact has an email conversation (ADR-0030). Replies in it go to the contact's `email`, so nothing a visitor
 * types may change that address: after a merge (ADR-0037), a browser that only typed it is on the same contact. `w` and
 * `contact` are SQL.
 */
export const writesByEmailSql = (w: string, contact: string) => `EXISTS (SELECT 1 FROM conversations ec WHERE ec.workspace_id = ${w} AND ec.contact_id = ${contact} AND ec.channel_kind = 'email')`;

/** Read after a message was not written, to say why. The insert itself decided. */
export async function isContactBlocked(d1: D1Database, workspaceId: string, contactId: string): Promise<boolean> {
  return (await d1.prepare(`SELECT ${contactBlockedSql('?1', liveContactSql('?1', '?2'))} AS blocked`).bind(workspaceId, contactId).first<number>('blocked')) === 1;
}

/** Why a merge is refused. Checked in this order, the same as the batch's guard. */
export type ContactMergeRefusal = 'not_found' | 'same' | 'already_merged' | 'email_conflict' | 'channel_conflict' | 'changed';
export type ContactMergeResult = { outcome: 'merged'; conversations: number } | { outcome: ContactMergeRefusal };

/** Both contacts have an identity on one channel. `w` is the workspace, `x` and `y` the two contacts: SQL. */
const sharedChannel = (w: string, x: string, y: string) => `(
  (EXISTS (SELECT 1 FROM whatsapp_identities WHERE workspace_id = ${w} AND contact_id = ${x}) AND EXISTS (SELECT 1 FROM whatsapp_identities WHERE workspace_id = ${w} AND contact_id = ${y}))
  OR (EXISTS (SELECT 1 FROM telegram_identities WHERE workspace_id = ${w} AND contact_id = ${x}) AND EXISTS (SELECT 1 FROM telegram_identities WHERE workspace_id = ${w} AND contact_id = ${y}))
  OR EXISTS (SELECT 1 FROM messenger_identities mx JOIN messenger_identities my ON my.workspace_id = mx.workspace_id AND my.channel = mx.channel
              WHERE mx.workspace_id = ${w} AND mx.contact_id = ${x} AND my.contact_id = ${y}))`;
/** ?1 is the workspace, ?2 the kept contact and ?3 the duplicate. */
const SHARED_CHANNEL = sharedChannel('?1', '?2', '?3');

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
              -- Both teams' notes are kept, one under the other.
              notes = CASE WHEN contacts.notes IS NULL THEN d.notes WHEN d.notes IS NULL OR d.notes = contacts.notes THEN contacts.notes ELSE contacts.notes || char(10) || d.notes END,
              follow_up_consent_at = CASE WHEN contacts.email IS NULL AND d.email IS NOT NULL THEN d.follow_up_consent_at ELSE contacts.follow_up_consent_at END,
              follow_up_consent_source = CASE WHEN contacts.email IS NULL AND d.email IS NOT NULL THEN d.follow_up_consent_source ELSE contacts.follow_up_consent_source END,
              -- Someone blocked stays blocked, whichever of the two it was.
              blocked_at = COALESCE(contacts.blocked_at, d.blocked_at),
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

/**
 * A phone number as possible duplicates compare it (ADR-0037 step 2): without spaces, dashes, brackets, dots or a plus.
 * The expression is the one in contacts_phone_key_idx, character for character, so that SQLite uses that index.
 */
const phoneKey = (column: string) => `replace(replace(replace(replace(replace(replace(${column}, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', '')`;

export interface PossibleDuplicateSide {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  conversationCount: number;
}
export interface PossibleDuplicateRow {
  /** The smaller ID of the two. */
  a: PossibleDuplicateSide;
  b: PossibleDuplicateSide;
  /** What they share. A pair with both an email and a phone in common is listed once, by email. */
  reason: 'email' | 'phone';
  /** Why merging them would be refused, or null. */
  refusal: 'email_conflict' | 'channel_conflict' | null;
}

/** A listed contact: not merged, and with a conversation not marked spam, as on the Contacts page. */
const listed = (k: string) =>
  `${k}.merged_into_contact_id IS NULL AND EXISTS (SELECT 1 FROM conversations v WHERE v.workspace_id = ${k}.workspace_id AND v.contact_id = ${k}.id AND v.spam_at IS NULL)`;
const side = (k: string) =>
  `${k}.id AS ${k}Id, ${k}.name AS ${k}Name, ${k}.email AS ${k}Email, ${k}.phone AS ${k}Phone, ${k}.first_seen_at AS ${k}FirstSeenAt, ${k}.last_seen_at AS ${k}LastSeenAt,
   (SELECT COUNT(*) FROM conversations n WHERE n.workspace_id = ${k}.workspace_id AND n.contact_id = ${k}.id) AS ${k}Conversations`;

/**
 * Pairs of listed contacts with the same email, or the same phone number of at least seven digits once compared
 * (ADR-0037 step 2), that nobody said are not one person. Most recently seen first. Each contact's lookup of the other
 * goes through contacts_email_idx or contacts_phone_key_idx: the + on the IDs keeps SQLite from walking every
 * contact with a greater ID instead.
 */
export async function possibleDuplicates(database: Database, ctx: WorkspaceContext, limit: number): Promise<PossibleDuplicateRow[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `WITH pairs AS (
         SELECT a.id AS aId, b.id AS bId, 'email' AS reason
           FROM contacts a JOIN contacts b ON b.workspace_id = a.workspace_id AND b.email = a.email AND +b.id > +a.id
          WHERE a.workspace_id = ?1 AND a.email IS NOT NULL
         UNION ALL
         SELECT a.id, b.id, 'phone'
           FROM contacts a JOIN contacts b ON b.workspace_id = a.workspace_id AND ${phoneKey('b.phone')} = ${phoneKey('a.phone')} AND b.phone IS NOT NULL AND +b.id > +a.id
          WHERE a.workspace_id = ?1 AND a.phone IS NOT NULL AND length(${phoneKey('a.phone')}) >= 7
            AND NOT (a.email IS NOT NULL AND b.email IS NOT NULL AND a.email = b.email))
       SELECT p.reason, ${side('a')}, ${side('b')},
              CASE WHEN a.email IS NOT NULL AND b.email IS NOT NULL AND a.email <> b.email THEN 'email_conflict'
                   WHEN ${sharedChannel('?1', 'a.id', 'b.id')} THEN 'channel_conflict' END AS refusal
         FROM pairs p
         JOIN contacts a ON a.workspace_id = ?1 AND a.id = p.aId
         JOIN contacts b ON b.workspace_id = ?1 AND b.id = p.bId
        WHERE ${listed('a')} AND ${listed('b')}
          AND NOT EXISTS (SELECT 1 FROM contact_not_duplicates x WHERE x.workspace_id = ?1 AND x.contact_id = p.aId AND x.other_contact_id = p.bId)
        ORDER BY MAX(a.last_seen_at, b.last_seen_at) DESC, p.aId, p.bId
        LIMIT ?2`,
    )
    .bind(ctx.workspaceId, limit)
    .all<Record<string, unknown>>();
  const pick = (r: Record<string, unknown>, k: 'a' | 'b'): PossibleDuplicateSide => ({
    id: r[`${k}Id`] as string,
    name: r[`${k}Name`] as string | null,
    email: r[`${k}Email`] as string | null,
    phone: r[`${k}Phone`] as string | null,
    firstSeenAt: r[`${k}FirstSeenAt`] as number,
    lastSeenAt: r[`${k}LastSeenAt`] as number,
    conversationCount: r[`${k}Conversations`] as number,
  });
  return results.map((r) => ({ a: pick(r, 'a'), b: pick(r, 'b'), reason: r.reason as 'email' | 'phone', refusal: (r.refusal as PossibleDuplicateRow['refusal']) ?? null }));
}

/**
 * Records that two contacts are not one person, so the pair is not listed again. Audited once; saying it again changes
 * nothing. False when either contact is not in this workspace.
 */
export async function markNotDuplicates(database: Database, ctx: WorkspaceContext, contactId: string, otherId: string): Promise<boolean> {
  const d1 = rawHandle(database);
  const [x, y] = contactId < otherId ? [contactId, otherId] : [otherId, contactId];
  const audit = newId('audit');
  const both = `(SELECT COUNT(*) FROM contacts WHERE workspace_id = ?1 AND id IN (?2, ?3)) = 2`;
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?4, ?1, 'user', (SELECT user_id FROM workspace_members WHERE id = ?5), 'contact.not_duplicate', 'contact', ?2, json_object('otherContactId', ?3), ${DB_NOW_MS}
          WHERE ${both} AND NOT EXISTS (SELECT 1 FROM contact_not_duplicates WHERE workspace_id = ?1 AND contact_id = ?2 AND other_contact_id = ?3)`,
      )
      .bind(ctx.workspaceId, x, y, audit, ctx.memberId),
    d1
      .prepare(
        `INSERT INTO contact_not_duplicates (workspace_id, contact_id, other_contact_id, created_at)
         SELECT ?1, ?2, ?3, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM audit_log WHERE id = ?4) ON CONFLICT DO NOTHING`,
      )
      .bind(ctx.workspaceId, x, y, audit),
  ]);
  const row = await d1.prepare(`SELECT ${both} AS found`).bind(ctx.workspaceId, x, y).first<{ found: number }>();
  return row?.found === 1;
}
