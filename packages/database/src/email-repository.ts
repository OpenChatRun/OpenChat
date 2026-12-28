/**
 * Email, run from queue jobs with no user, so each query filters on an ID from the job. The delivery log holds a hash
 * and never an address. See docs/architecture/background-jobs.md.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { supervisorsToTell, type NoticeRecipient } from './internal/supervisors';
import type { WorkspaceContext } from './context';

/**
 * True if this caller may send. A row left `failed` may be claimed again. One left `claimed` is not: it may be in
 * flight, or may have died after sending, and a provider with no idempotency key could then send twice.
 */
export async function claimEmailDelivery(database: Database, input: { workspaceId: string; dedupeKey: string; template: string; recipientHash: string }): Promise<boolean> {
  const result = await rawHandle(database)
    .prepare(
      `INSERT INTO email_deliveries (id, workspace_id, dedupe_key, template, recipient_hash, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'claimed', ${DB_NOW_MS}, ${DB_NOW_MS})
       ON CONFLICT (workspace_id, dedupe_key) DO UPDATE SET status = 'claimed', updated_at = ${DB_NOW_MS} WHERE email_deliveries.status = 'failed'`,
    )
    .bind(newId('emailDelivery'), input.workspaceId, input.dedupeKey, input.template, input.recipientHash)
    .run();
  return result.meta.changes === 1;
}

export async function finishEmailDelivery(database: Database, input: { workspaceId: string; dedupeKey: string; status: 'sent' | 'failed' | 'suppressed'; providerMessageId?: string }): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE email_deliveries SET status = ?3, provider_message_id = ?4, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND dedupe_key = ?2`)
    .bind(input.workspaceId, input.dedupeKey, input.status, input.providerMessageId ?? null)
    .run();
}

/** Who to tell that a website's chat stopped for the day, or null if the website is gone. */
export async function websiteLimitNotice(database: Database, workspaceId: string, websiteId: string): Promise<{ workspaceName: string; websiteName: string; recipients: NoticeRecipient[] } | null> {
  const site = await rawHandle(database)
    .prepare(`SELECT w.name AS workspaceName, s.name AS websiteName FROM websites s JOIN workspaces w ON w.id = s.workspace_id WHERE s.workspace_id = ?1 AND s.id = ?2`)
    .bind(workspaceId, websiteId)
    .first<{ workspaceName: string; websiteName: string }>();
  return site ? { ...site, recipients: await supervisorsToTell(database, workspaceId) } : null;
}

/** Kept so that a link in an old email goes on working. Only a hash of its token is stored. */
export async function createUnsubscribeLink(database: Database, input: { workspaceId: string; email: string; tokenHash: string }): Promise<void> {
  await rawHandle(database)
    .prepare(`INSERT INTO email_unsubscribe_links (token_hash, workspace_id, email, created_at) VALUES (?1, ?2, ?3, ${DB_NOW_MS})`)
    .bind(input.tokenHash, input.workspaceId, input.email)
    .run();
}

export async function unsubscribeLinkExists(database: Database, tokenHash: string): Promise<boolean> {
  const row = await rawHandle(database).prepare(`SELECT 1 AS found FROM email_unsubscribe_links WHERE token_hash = ?1`).bind(tokenHash).first<{ found: number }>();
  return row !== null;
}

/**
 * The address goes on the list and loses its consent together. Pressing it twice changes nothing more. A report
 * ("I did not start this chat") is kept as `complaint`, and a later plain unsubscribe does not hide it.
 */
export async function unsubscribeByLink(database: Database, tokenHash: string, reason: 'unsubscribe' | 'complaint' = 'unsubscribe'): Promise<void> {
  const d1 = rawHandle(database);
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO email_suppressions (workspace_id, email, reason, created_at)
         SELECT workspace_id, email, ?2, ${DB_NOW_MS} FROM email_unsubscribe_links WHERE token_hash = ?1
         ON CONFLICT (workspace_id, email) DO UPDATE SET reason = CASE WHEN email_suppressions.reason = 'complaint' THEN 'complaint' ELSE excluded.reason END`,
      )
      .bind(tokenHash, reason),
    d1
      .prepare(
        `UPDATE contacts SET follow_up_consent_at = NULL, follow_up_consent_source = NULL, updated_at = ${DB_NOW_MS}
          WHERE EXISTS (SELECT 1 FROM email_unsubscribe_links l WHERE l.token_hash = ?1 AND l.workspace_id = contacts.workspace_id AND l.email = contacts.email)`,
      )
      .bind(tokenHash),
  ]);
}

export interface SuppressionRow {
  email: string;
  reason: 'unsubscribe' | 'bounce' | 'complaint' | 'manual';
  createdAt: number;
}

export function suppressionRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  return {
    async list(input: { cursor?: string | undefined; limit: number }): Promise<{ data: SuppressionRow[]; nextCursor: string | null }> {
      const { results } = await d1
        .prepare(`SELECT email, reason, created_at AS createdAt FROM email_suppressions WHERE workspace_id = ?1 AND (?2 IS NULL OR email > ?2) ORDER BY email LIMIT ?3`)
        .bind(w, input.cursor ?? null, input.limit + 1)
        .all<SuppressionRow>();
      const data = results.slice(0, input.limit);
      return { data, nextCursor: results.length > input.limit ? (data.at(-1)?.email ?? null) : null };
    },
    /** Never replaces a reason already there, so that adding by hand cannot turn an unsubscribe into something removable. */
    async add(email: string): Promise<void> {
      await d1.prepare(`INSERT OR IGNORE INTO email_suppressions (workspace_id, email, reason, created_at) VALUES (?1, ?2, 'manual', ${DB_NOW_MS})`).bind(w, email).run();
    },
    /** False if the address is listed for a reason that is not ours to undo. */
    async removeManual(email: string): Promise<boolean> {
      await d1.prepare(`DELETE FROM email_suppressions WHERE workspace_id = ?1 AND email = ?2 AND reason = 'manual'`).bind(w, email).run();
      const left = await d1.prepare(`SELECT 1 AS found FROM email_suppressions WHERE workspace_id = ?1 AND email = ?2`).bind(w, email).first<{ found: number }>();
      return left === null;
    },
  };
}

export interface FollowUpRuleRow {
  id: string;
  name: string;
  enabled: boolean;
  inactiveMinutes: number;
  createdAt: number;
  updatedAt: number;
}

interface RawRule {
  id: string;
  name: string;
  enabled: number;
  inactiveMinutes: number;
  createdAt: number;
  updatedAt: number;
}

const RULE_COLUMNS = `id, name, enabled, json_extract(conditions_json, '$.inactiveMinutes') AS inactiveMinutes, created_at AS createdAt, updated_at AS updatedAt`;
const toRule = (row: RawRule): FollowUpRuleRow => ({ ...row, enabled: row.enabled === 1 });
const MAX_RULES = 10;

export function followUpRuleRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  return {
    async list(): Promise<FollowUpRuleRow[]> {
      const { results } = await d1.prepare(`SELECT ${RULE_COLUMNS} FROM automation_rules WHERE workspace_id = ?1 AND trigger_type = 'conversation_inactive' ORDER BY id LIMIT ${MAX_RULES}`).bind(w).all<RawRule>();
      return results.map(toRule);
    },
    /** Null at the limit, which counts follow-up rules only: automation rules (ADR-0040) have their own. The conditions are fixed, in the shape the specification gives. */
    async create(input: { name: string; enabled: boolean; inactiveMinutes: number }): Promise<FollowUpRuleRow | null> {
      const row = await d1
        .prepare(
          `INSERT INTO automation_rules (id, workspace_id, name, trigger_type, conditions_json, actions_json, enabled, created_at, updated_at)
           SELECT ?1, ?2, ?3, 'conversation_inactive',
                  json_object('inactiveMinutes', ?4, 'visitorEmailExists', json('true'), 'conversationStatus', 'open', 'followUpConsent', json('true')),
                  json_array(json_object('type', 'send_email', 'template', 'follow_up')), ?5, ${DB_NOW_MS}, ${DB_NOW_MS}
            WHERE (SELECT COUNT(*) FROM automation_rules WHERE workspace_id = ?2 AND trigger_type = 'conversation_inactive') < ${MAX_RULES}
           RETURNING ${RULE_COLUMNS}`,
        )
        .bind(newId('automationRule'), w, input.name, input.inactiveMinutes, input.enabled ? 1 : 0)
        .first<RawRule>();
      return row ? toRule(row) : null;
    },
    async update(ruleId: string, change: { name?: string | undefined; enabled?: boolean | undefined; inactiveMinutes?: number | undefined }): Promise<FollowUpRuleRow | null> {
      const row = await d1
        .prepare(
          `UPDATE automation_rules
              SET name = COALESCE(?3, name), enabled = COALESCE(?4, enabled),
                  conditions_json = CASE WHEN ?5 IS NULL THEN conditions_json ELSE json_set(conditions_json, '$.inactiveMinutes', ?5) END,
                  updated_at = ${DB_NOW_MS}
            WHERE workspace_id = ?1 AND id = ?2 AND trigger_type = 'conversation_inactive' RETURNING ${RULE_COLUMNS}`,
        )
        .bind(w, ruleId, change.name ?? null, change.enabled === undefined ? null : change.enabled ? 1 : 0, change.inactiveMinutes ?? null)
        .first<RawRule>();
      return row ? toRule(row) : null;
    },
    async remove(ruleId: string): Promise<boolean> {
      // Follow-up rules only: an automation rule (ADR-0040) is deleted on its own page. D1 counts cascaded runs too.
      const result = await d1.prepare(`DELETE FROM automation_rules WHERE workspace_id = ?1 AND id = ?2 AND trigger_type = 'conversation_inactive'`).bind(w, ruleId).run();
      return result.meta.changes > 0;
    },
  };
}

/** `timed` when the workspace has an enabled automation rule with a time trigger (ADR-0040 step 2), which needs no email. */
export async function dueFollowUpConversations(database: Database, limit: number): Promise<{ workspaceId: string; id: string; dueAt: number; timed: number }[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT c.workspace_id AS workspaceId, c.id, c.next_automation_at AS dueAt,
              EXISTS (SELECT 1 FROM automation_rules r WHERE r.workspace_id = c.workspace_id AND r.enabled = 1
                         AND r.trigger_type IN ('conversation_quiet', 'waiting_for_customer')) AS timed
         FROM conversations c WHERE c.next_automation_at IS NOT NULL AND c.next_automation_at <= ${DB_NOW_MS} ORDER BY c.next_automation_at LIMIT ?1`,
    )
    .bind(limit)
    .all<{ workspaceId: string; id: string; dueAt: number; timed: number }>();
  return results;
}

/** Only the time it read, so that a message since then keeps the time it set. One batch, so one round trip. */
export async function clearFollowUpDue(database: Database, due: { workspaceId: string; id: string; dueAt: number }[]): Promise<void> {
  if (due.length === 0) return;
  const d1 = rawHandle(database);
  const statement = d1.prepare(`UPDATE conversations SET next_automation_at = NULL WHERE workspace_id = ?1 AND id = ?2 AND next_automation_at = ?3`);
  await d1.batch(due.map((row) => statement.bind(row.workspaceId, row.id, row.dueAt)));
}

/** A rule with a longer wait comes back later, unless a message has started a new quiet period. */
export async function scheduleFollowUpCheck(database: Database, input: { workspaceId: string; conversationId: string; lastPublicSeq: number; at: number }): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE conversations SET next_automation_at = MIN(COALESCE(next_automation_at, ?4), ?4) WHERE workspace_id = ?1 AND id = ?2 AND last_public_seq = ?3`)
    .bind(input.workspaceId, input.conversationId, input.lastPublicSeq, input.at)
    .run();
}

export interface QuietConversation {
  status: string;
  lastPublicSeq: number;
  /** The last thing either side said to the other. An internal note is not that. */
  lastPublicAt: number | null;
  hasEmail: number;
  hasConsent: number;
}

export function conversationForFollowUp(database: Database, workspaceId: string, conversationId: string): Promise<QuietConversation | null> {
  return rawHandle(database)
    .prepare(
      `SELECT c.status, c.last_public_seq AS lastPublicSeq, MAX(COALESCE(c.last_visitor_message_at, 0), COALESCE(c.last_agent_message_at, 0)) AS lastPublicAt,
              ct.email IS NOT NULL AS hasEmail, ct.follow_up_consent_at IS NOT NULL AS hasConsent
         FROM conversations c JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<QuietConversation>();
}

export async function enabledFollowUpRules(database: Database, workspaceId: string): Promise<{ id: string; inactiveMinutes: number }[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT id, json_extract(conditions_json, '$.inactiveMinutes') AS inactiveMinutes FROM automation_rules WHERE workspace_id = ?1 AND trigger_type = 'conversation_inactive' AND enabled = 1`)
    .bind(workspaceId)
    .all<{ id: string; inactiveMinutes: number }>();
  return results;
}

/** One row for each rule in each quiet period. Returns the outcome on record, which a repeated job then follows. */
export async function claimFollowUpRun(database: Database, input: { workspaceId: string; ruleId: string; conversationId: string; triggerKey: string; outcome: string }): Promise<string> {
  const row = await rawHandle(database)
    .prepare(
      `INSERT INTO automation_runs (id, workspace_id, rule_id, conversation_id, trigger_key, outcome, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ${DB_NOW_MS})
       ON CONFLICT (workspace_id, rule_id, conversation_id, trigger_key) DO UPDATE SET trigger_key = excluded.trigger_key
       RETURNING outcome`,
    )
    .bind(newId('automationRun'), input.workspaceId, input.ruleId, input.conversationId, input.triggerKey, input.outcome)
    .first<{ outcome: string }>();
  return row!.outcome;
}

export interface FollowUpFacts {
  workspaceName: string;
  /** The last public message a reply email carried (ADR-0029). At `lastPublicSeq`, the visitor has had it by email. */
  replyEmailedSeq: number;
  ruleEnabled: number;
  status: string;
  lastPublicSeq: number;
  email: string | null;
  hasConsent: number;
  suppressed: number;
  originsJson: string;
}

/** Everything that decides a follow-up, read together just before sending. */
export function followUpFactsForSend(database: Database, input: { workspaceId: string; conversationId: string; ruleId: string }): Promise<FollowUpFacts | null> {
  return rawHandle(database)
    .prepare(
      `SELECT w.name AS workspaceName, r.enabled AS ruleEnabled, c.status, c.last_public_seq AS lastPublicSeq, c.reply_emailed_seq AS replyEmailedSeq, ct.email,
              ct.follow_up_consent_at IS NOT NULL AS hasConsent,
              EXISTS (SELECT 1 FROM email_suppressions s WHERE s.workspace_id = c.workspace_id AND s.email = ct.email) AS suppressed,
              site.allowed_origins_json AS originsJson
         FROM conversations c
         JOIN workspaces w ON w.id = c.workspace_id
         JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
         JOIN websites site ON site.workspace_id = c.workspace_id AND site.id = c.website_id
         JOIN automation_rules r ON r.workspace_id = c.workspace_id AND r.id = ?3
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(input.workspaceId, input.conversationId, input.ruleId)
    .first<FollowUpFacts>();
}

// ---------- Replies by email (ADR-0029) ----------

export interface ReplyEmailSettingsRow {
  enabled: boolean;
  waitMinutes: number;
}

/** For supervisors: whether unread replies are emailed, and the longest they wait. */
export function replyEmailSettingsRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  return {
    async get(): Promise<ReplyEmailSettingsRow> {
      const row = await d1.prepare(`SELECT reply_email_enabled AS enabled, reply_email_wait_minutes AS waitMinutes FROM workspaces WHERE id = ?1`).bind(w).first<{ enabled: number; waitMinutes: number }>();
      return { enabled: row?.enabled === 1, waitMinutes: row?.waitMinutes ?? 5 };
    },

    /** Audited when anything changes. */
    async set(input: ReplyEmailSettingsRow): Promise<void> {
      const differs = `EXISTS (SELECT 1 FROM workspaces WHERE id = ?1 AND (reply_email_enabled <> ?2 OR reply_email_wait_minutes <> ?3))`;
      await d1.batch([
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
             SELECT ?4, ?1, 'user', (SELECT user_id FROM workspace_members WHERE id = ?5), 'email.reply_settings_changed', 'workspace', ?1,
                    json_object('enabled', CAST(?2 AS INTEGER), 'waitMinutes', CAST(?3 AS INTEGER)), ${DB_NOW_MS}
              WHERE ${differs}`,
          )
          .bind(w, input.enabled ? 1 : 0, input.waitMinutes, newId('audit'), ctx.memberId),
        d1.prepare(`UPDATE workspaces SET reply_email_enabled = ?2, reply_email_wait_minutes = ?3, updated_at = ${DB_NOW_MS} WHERE id = ?1 AND ${differs}`).bind(w, input.enabled ? 1 : 0, input.waitMinutes),
      ]);
    },
  };
}

export async function dueReplyEmailConversations(database: Database, limit: number): Promise<{ workspaceId: string; id: string; dueAt: number }[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT workspace_id AS workspaceId, id, next_reply_email_at AS dueAt
         FROM conversations WHERE next_reply_email_at IS NOT NULL AND next_reply_email_at <= ${DB_NOW_MS} ORDER BY next_reply_email_at LIMIT ?1`,
    )
    .bind(limit)
    .all<{ workspaceId: string; id: string; dueAt: number }>();
  return results;
}

/** Only the time it read, so that a check asked for since then is kept. */
export async function clearReplyEmailDue(database: Database, due: { workspaceId: string; id: string; dueAt: number }[]): Promise<void> {
  if (due.length === 0) return;
  const d1 = rawHandle(database);
  const statement = d1.prepare(`UPDATE conversations SET next_reply_email_at = NULL WHERE workspace_id = ?1 AND id = ?2 AND next_reply_email_at = ?3`);
  await d1.batch(due.map((row) => statement.bind(row.workspaceId, row.id, row.dueAt)));
}

/** Look again at this time, or sooner if a sooner look is already set. */
export async function scheduleReplyEmailCheck(database: Database, input: { workspaceId: string; conversationId: string; at: number }): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE conversations SET next_reply_email_at = MIN(COALESCE(next_reply_email_at, ?3), ?3) WHERE workspace_id = ?1 AND id = ?2`)
    .bind(input.workspaceId, input.conversationId, input.at)
    .run();
}

export interface ReplyEmailFacts {
  workspaceName: string;
  enabled: number;
  waitMinutes: number;
  status: string;
  channel: string;
  email: string | null;
  suppressed: number;
  originsJson: string;
  websiteSettingsJson: string | null;
  visitorLanguage: string | null;
  replyEmailedSeq: number;
  /** The furthest any of the visitor's browsers has read. */
  visitorReadSeq: number;
  now: number;
}

/** Everything that decides a reply email, read together just before sending. */
export function replyEmailFacts(database: Database, input: { workspaceId: string; conversationId: string }): Promise<ReplyEmailFacts | null> {
  return rawHandle(database)
    .prepare(
      `SELECT w.name AS workspaceName, w.reply_email_enabled AS enabled, w.reply_email_wait_minutes AS waitMinutes, c.status,
              COALESCE(c.channel_kind, c.channel) AS channel, ct.email,
              EXISTS (SELECT 1 FROM email_suppressions s WHERE s.workspace_id = c.workspace_id AND s.email = ct.email) AS suppressed,
              site.allowed_origins_json AS originsJson, site.settings_json AS websiteSettingsJson, c.visitor_language AS visitorLanguage,
              c.reply_emailed_seq AS replyEmailedSeq,
              COALESCE((SELECT MAX(vr.read_seq) FROM conversation_read_cursors vr
                 WHERE vr.workspace_id = c.workspace_id AND vr.conversation_id = c.id AND vr.reader_type = 'visitor'), 0) AS visitorReadSeq,
              ${DB_NOW_MS} AS now
         FROM conversations c
         JOIN workspaces w ON w.id = c.workspace_id
         JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
         JOIN websites site ON site.workspace_id = c.workspace_id AND site.id = c.website_id
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(input.workspaceId, input.conversationId)
    .first<ReplyEmailFacts>();
}

export interface ReplyForEmail {
  publicSeq: number;
  createdAt: number;
  content: string;
  /** A member's name, or the assistant's. */
  senderName: string | null;
  fromAssistant: number;
  attachmentNamesJson: string;
}

/**
 * The newest public messages from the team and the assistant after a position, oldest first. Public only, by the
 * column every visitor-facing query filters on, so an internal note cannot be among them (rule 4).
 */
export async function repliesForEmail(database: Database, input: { workspaceId: string; conversationId: string; afterSeq: number; limit: number }): Promise<ReplyForEmail[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT m.public_seq AS publicSeq, m.created_at AS createdAt, m.content, COALESCE(u.name, asst.name) AS senderName, m.assistant_id IS NOT NULL AS fromAssistant,
              (SELECT COALESCE(json_group_array(a.filename), '[]') FROM attachments a
                WHERE a.workspace_id = m.workspace_id AND a.message_id = m.id AND a.status = 'ready') AS attachmentNamesJson
         FROM messages m
         LEFT JOIN workspace_members sm ON m.sender_type = 'member' AND sm.workspace_id = m.workspace_id AND sm.id = m.sender_id
         LEFT JOIN users u ON u.id = sm.user_id
         LEFT JOIN assistant_settings asst ON m.assistant_id IS NOT NULL AND asst.workspace_id = m.workspace_id AND asst.id = m.assistant_id
        WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.visibility = 'public' AND m.public_seq > ?3
          AND (m.sender_type = 'member' OR m.assistant_id IS NOT NULL)
        ORDER BY m.public_seq DESC LIMIT ?4`,
    )
    .bind(input.workspaceId, input.conversationId, input.afterSeq, input.limit)
    .all<ReplyForEmail>();
  return results.reverse();
}

/** Never backwards, so that a late job cannot make an old reply new again. */
export async function markRepliesEmailed(database: Database, input: { workspaceId: string; conversationId: string; publicSeq: number }): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE conversations SET reply_emailed_seq = MAX(reply_emailed_seq, ?3) WHERE workspace_id = ?1 AND id = ?2`)
    .bind(input.workspaceId, input.conversationId, input.publicSeq)
    .run();
}

/**
 * Emails sent to visitors in the last day: in this conversation, to this address, and from the whole workspace.
 * Visitor addresses are typed into the widget and never proven, so these counts are what keep someone from turning a
 * workspace into a way to email any address they like. Both kinds count towards the address and workspace limits.
 */
export async function replyEmailsToday(
  database: Database,
  input: { workspaceId: string; conversationId: string; recipientHash: string },
): Promise<{ conversation: number; address: number; workspace: number }> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT COALESCE(SUM(template = 'reply' AND substr(dedupe_key, 1, length(?2)) = ?2), 0) AS conversation,
              COALESCE(SUM(recipient_hash = ?3), 0) AS address, COUNT(*) AS workspace
         FROM email_deliveries WHERE workspace_id = ?1 AND template IN ('reply', 'follow_up') AND created_at > ${DB_NOW_MS} - 86400000`,
    )
    .bind(input.workspaceId, `reply:${input.conversationId}:`, input.recipientHash)
    .first<{ conversation: number; address: number; workspace: number }>();
  return row ?? { conversation: 0, address: 0, workspace: 0 };
}

/** For the widget, which says under its email field that replies are emailed, only where they are. */
export async function replyEmailsEnabledFor(database: Database, workspaceId: string): Promise<boolean> {
  const row = await rawHandle(database).prepare(`SELECT reply_email_enabled AS enabled FROM workspaces WHERE id = ?1`).bind(workspaceId).first<{ enabled: number }>();
  return row?.enabled === 1;
}

/**
 * The Message-IDs of the reply emails already sent in a conversation, oldest first, for the next one's `References`.
 * Only values shaped like a Message-ID: a provider that answers with some other ID gives none.
 */
export async function replyEmailMessageIds(database: Database, input: { workspaceId: string; conversationId: string; limit: number }): Promise<string[]> {
  const prefix = `reply:${input.conversationId}:`;
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT provider_message_id AS id FROM email_deliveries
        WHERE workspace_id = ?1 AND dedupe_key >= ?2 AND dedupe_key < ?3 AND status = 'sent' AND provider_message_id LIKE '<%@%>'
        ORDER BY created_at DESC LIMIT ?4`,
    )
    .bind(input.workspaceId, prefix, `${prefix}\uffff`, input.limit)
    .all<{ id: string }>();
  return results.map((row) => row.id).filter((id) => /^<[^<>\s]+@[^<>\s]+>$/.test(id)).reverse();
}
