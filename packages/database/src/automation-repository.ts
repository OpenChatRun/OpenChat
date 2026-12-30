/**
 * Automation rules (ADR-0040): "when this happens, if this is true, do that", written by a workspace's supervisors.
 * They share `automation_rules` with follow-up email rules, which keep `trigger_type = 'conversation_inactive'` and
 * no position, and are read and written only by `followUpRuleRepository`.
 *
 * What a rule does is written here with the same guards as a member's change: compare-and-set on the conversation,
 * with the event and the outbox row in the same batch. The event's actor is `system`, and its metadata names the rule,
 * so the timeline says which rule did it, and no trigger counts it as a person's.
 */
import { newId } from '@openchat/shared';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { FLOW_ACTIVE, messageStatements } from './internal/message-statements';
import { MESSENGER_LAST_CUSTOMER_MESSAGE } from './messenger-outbound';
import { TELEGRAM_BLOCKED } from './telegram-outbound';
import { WHATSAPP_LAST_CUSTOMER_MESSAGE } from './whatsapp-outbound';

export const AUTOMATION_TRIGGERS = ['conversation_started', 'customer_message', 'conversation_quiet', 'waiting_for_customer', 'target_missed'] as const;
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number];
/** The triggers that look at time passing (ADR-0040 step 2), checked by the sweep of `next_automation_at`. */
export const AUTOMATION_TIME_TRIGGERS = ['conversation_quiet', 'waiting_for_customer'] as const;
export type AutomationTimeTrigger = (typeof AUTOMATION_TIME_TRIGGERS)[number];
/** Messages rules may send one conversation in 24 hours (ADR-0040). */
export const AUTOMATION_MESSAGES_PER_DAY = 3;
/** Open and pending conversations a time rule schedules a look at when it is saved. More wait for their next message. */
const SCHEDULED_ON_SAVE = 10_000;
/** A workspace's automation rules, follow-up email rules not counted. */
export const MAX_AUTOMATION_RULES = 50;
/** A rule's runs shown on its page. */
export const AUTOMATION_RUNS_SHOWN = 50;
/** A run whose actions are under way. A retry finds it, and does them again: every action is safe to repeat. */
export const RUN_UNDER_WAY = 'running';

const TRIGGER_LIST = AUTOMATION_TRIGGERS.map((t) => `'${t}'`).join(', ');

export interface AutomationRuleRow {
  id: string;
  name: string;
  editedByMemberId: string | null;
  enabled: boolean;
  position: number;
  triggerType: AutomationTrigger;
  /** For the time triggers: the wait, kept as `conditions_json.inactiveMinutes`, as follow-up email rules keep it. */
  afterMinutes: number | null;
  conditionsJson: string;
  actionsJson: string;
  createdAt: number;
  updatedAt: number;
}

type RawRule = Omit<AutomationRuleRow, 'enabled'> & { enabled: number };
const RULE_COLUMNS = `id, name, edited_by_member_id AS editedByMemberId, enabled, COALESCE(position, 0) AS position, trigger_type AS triggerType,
  json_extract(conditions_json, '$.inactiveMinutes') AS afterMinutes, conditions_json AS conditionsJson,
  actions_json AS actionsJson, created_at AS createdAt, updated_at AS updatedAt`;
const toRule = (row: RawRule): AutomationRuleRow => ({ ...row, enabled: row.enabled === 1 });

export interface AutomationRunRow {
  id: string;
  conversationId: string;
  triggerKey: string;
  outcome: string;
  createdAt: number;
}

/** What a rule names, each to be in the workspace. */
export interface AutomationReferences {
  websiteIds: string[];
  teamIds: string[];
  memberIds: string[];
  tagIds: string[];
  savedReplyIds: string[];
}

/** Supervisors' side: the list, in order. Every write is audited in the same batch. */
export function automationRuleRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const audit = (action: string, ruleId: string, guard: string) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?1, ?2, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), ?4, 'automation_rule', ?5,
                json_object('name', (SELECT name FROM automation_rules WHERE workspace_id = ?2 AND id = ?5)), ${DB_NOW_MS}
          WHERE ${guard}`,
      )
      .bind(newId('audit'), w, ctx.memberId, action, ruleId);

  return {
    async list(): Promise<AutomationRuleRow[]> {
      const { results } = await d1
        .prepare(`SELECT ${RULE_COLUMNS} FROM automation_rules WHERE workspace_id = ?1 AND trigger_type IN (${TRIGGER_LIST}) ORDER BY position, id LIMIT ${MAX_AUTOMATION_RULES}`)
        .bind(w)
        .all<RawRule>();
      return results.map(toRule);
    },

    async get(ruleId: string): Promise<AutomationRuleRow | null> {
      const row = await d1.prepare(`SELECT ${RULE_COLUMNS} FROM automation_rules WHERE workspace_id = ?1 AND id = ?2 AND trigger_type IN (${TRIGGER_LIST})`).bind(w, ruleId).first<RawRule>();
      return row ? toRule(row) : null;
    },

    /** Last in the list. 'full' at the limit, decided in SQL so that two at once cannot pass it. */
    async create(input: { name: string; enabled: boolean; triggerType: AutomationTrigger; conditionsJson: string; actionsJson: string }): Promise<AutomationRuleRow | 'full'> {
      const id = newId('automationRule');
      const [insert] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO automation_rules (id, workspace_id, name, trigger_type, conditions_json, actions_json, enabled, edited_by_member_id, position, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                    (SELECT COALESCE(MAX(position) + 1, 0) FROM automation_rules WHERE workspace_id = ?2 AND trigger_type IN (${TRIGGER_LIST})),
                    ${DB_NOW_MS}, ${DB_NOW_MS}
              WHERE (SELECT COUNT(*) FROM automation_rules WHERE workspace_id = ?2 AND trigger_type IN (${TRIGGER_LIST})) < ${MAX_AUTOMATION_RULES}`,
          )
          .bind(id, w, input.name, input.triggerType, input.conditionsJson, input.actionsJson, input.enabled ? 1 : 0, ctx.memberId),
        audit('automation.created', id, `EXISTS (SELECT 1 FROM automation_rules WHERE workspace_id = ?2 AND id = ?5)`),
      ]);
      if (insert?.meta.changes !== 1) return 'full';
      return (await this.get(id))!;
    },

    async update(
      ruleId: string,
      change: { name?: string | undefined; enabled?: boolean | undefined; triggerType?: AutomationTrigger | undefined; conditionsJson?: string | undefined; actionsJson?: string | undefined },
    ): Promise<AutomationRuleRow | null> {
      const [update] = await d1.batch([
        d1
          .prepare(
            `UPDATE automation_rules
                SET name = COALESCE(?3, name), enabled = COALESCE(?4, enabled), trigger_type = COALESCE(?5, trigger_type),
                    conditions_json = COALESCE(?6, conditions_json), actions_json = COALESCE(?7, actions_json), edited_by_member_id = ?8, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?1 AND id = ?2 AND trigger_type IN (${TRIGGER_LIST})`,
          )
          .bind(w, ruleId, change.name ?? null, change.enabled === undefined ? null : change.enabled ? 1 : 0, change.triggerType ?? null, change.conditionsJson ?? null, change.actionsJson ?? null, ctx.memberId),
        audit(change.enabled !== undefined && Object.values(change).filter((v) => v !== undefined).length === 1 ? (change.enabled ? 'automation.enabled' : 'automation.disabled') : 'automation.updated', ruleId, 'changes() = 1'),
      ]);
      if (update?.meta.changes !== 1) return null;
      return this.get(ruleId);
    },

    async remove(ruleId: string): Promise<boolean> {
      const [, removed] = await d1.batch([
        audit('automation.deleted', ruleId, `EXISTS (SELECT 1 FROM automation_rules WHERE workspace_id = ?2 AND id = ?5 AND trigger_type IN (${TRIGGER_LIST}))`),
        d1.prepare(`DELETE FROM automation_rules WHERE workspace_id = ?1 AND id = ?2 AND trigger_type IN (${TRIGGER_LIST})`).bind(w, ruleId),
      ]);
      // D1 counts the cascaded runs too.
      return (removed?.meta.changes ?? 0) > 0;
    },

    /**
     * A new order, naming every rule once. 'mismatch' if the list is not exactly the workspace's rules, checked in the
     * same statement that writes, so a rule added or deleted meanwhile refuses it.
     */
    async reorder(ruleIds: string[]): Promise<AutomationRuleRow[] | 'mismatch'> {
      const ids = JSON.stringify(ruleIds);
      const exact = `(SELECT COUNT(*) FROM automation_rules WHERE workspace_id = ?1 AND trigger_type IN (${TRIGGER_LIST})) = json_array_length(?2)
        AND (SELECT COUNT(DISTINCT value) FROM json_each(?2)) = json_array_length(?2)
        AND NOT EXISTS (SELECT 1 FROM json_each(?2) j WHERE NOT EXISTS (SELECT 1 FROM automation_rules r WHERE r.workspace_id = ?1 AND r.id = j.value AND r.trigger_type IN (${TRIGGER_LIST})))`;
      const [update] = await d1.batch([
        d1
          .prepare(
            `UPDATE automation_rules SET position = (SELECT j.key FROM json_each(?2) j WHERE j.value = automation_rules.id), updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?1 AND trigger_type IN (${TRIGGER_LIST}) AND ${exact}`,
          )
          .bind(w, ids),
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
             SELECT ?3, ?1, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?1 AND id = ?4), 'automation.reordered', 'workspace', ?1, '{}', ${DB_NOW_MS}
              WHERE changes() > 0`,
          )
          .bind(w, ids, newId('audit'), ctx.memberId),
      ]);
      if ((update?.meta.changes ?? 0) === 0 && ruleIds.length > 0) return 'mismatch';
      if (ruleIds.length === 0 && (await this.list()).length > 0) return 'mismatch';
      return this.list();
    },

    /**
     * A time rule just saved looks at the workspace's open and pending conversations `afterMinutes` from now, at the
     * latest: it counts from when it was saved, so this is the soonest any of them can be due. Capped: the rest are
     * looked at after their next message, as every conversation is.
     */
    async scheduleTimeRule(afterMinutes: number): Promise<void> {
      await d1
        .prepare(
          `UPDATE conversations SET next_automation_at = MIN(COALESCE(next_automation_at, ${DB_NOW_MS} + ?2 * 60000), ${DB_NOW_MS} + ?2 * 60000)
            WHERE workspace_id = ?1 AND id IN (SELECT id FROM conversations WHERE workspace_id = ?1 AND status IN ('open', 'pending') LIMIT ${SCHEDULED_ON_SAVE})`,
        )
        .bind(w, afterMinutes)
        .run();
    },

    /**
     * A follow-up email rule (the Email tab's) becomes an automation rule, last in the list, keeping its ID, name, wait
     * and switch: `conversation_quiet` for website conversations, with `send_follow_up_email`. 'full' at the limit,
     * null if there is no such follow-up rule.
     */
    async moveFollowUp(ruleId: string): Promise<AutomationRuleRow | 'full' | null> {
      const [update] = await d1.batch([
        d1
          .prepare(
            `UPDATE automation_rules
                SET trigger_type = 'conversation_quiet',
                    conditions_json = json_object('includeFirstMessage', json('false'), 'all', json_array(json_object('type', 'channel', 'channels', json_array('web'))),
                                                  'inactiveMinutes', json_extract(conditions_json, '$.inactiveMinutes')),
                    actions_json = json_array(json_object('type', 'send_follow_up_email')),
                    position = (SELECT COALESCE(MAX(position) + 1, 0) FROM automation_rules WHERE workspace_id = ?1 AND trigger_type IN (${TRIGGER_LIST})),
                    edited_by_member_id = ?3, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?1 AND id = ?2 AND trigger_type = 'conversation_inactive'
                AND (SELECT COUNT(*) FROM automation_rules WHERE workspace_id = ?1 AND trigger_type IN (${TRIGGER_LIST})) < ${MAX_AUTOMATION_RULES}`,
          )
          .bind(w, ruleId, ctx.memberId),
        audit('automation.created', ruleId, 'changes() = 1'),
      ]);
      if (update?.meta.changes === 1) return this.get(ruleId);
      const exists = await d1.prepare(`SELECT 1 AS ok FROM automation_rules WHERE workspace_id = ?1 AND id = ?2 AND trigger_type = 'conversation_inactive'`).bind(w, ruleId).first();
      return exists ? 'full' : null;
    },

    async runs(ruleId: string): Promise<AutomationRunRow[]> {
      const { results } = await d1
        .prepare(
          `SELECT id, conversation_id AS conversationId, trigger_key AS triggerKey, outcome, created_at AS createdAt
             FROM automation_runs WHERE workspace_id = ?1 AND rule_id = ?2 ORDER BY created_at DESC, id DESC LIMIT ${AUTOMATION_RUNS_SHOWN}`,
        )
        .bind(w, ruleId)
        .all<AutomationRunRow>();
      return results;
    },

    /** Whether every website, team, active member and tag named is this workspace's. */
    async referencesExist(refs: AutomationReferences): Promise<boolean> {
      const row = await d1
        .prepare(
          `SELECT (SELECT COUNT(*) FROM websites WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))) = json_array_length(?2)
              AND (SELECT COUNT(*) FROM teams WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?3))) = json_array_length(?3)
              AND (SELECT COUNT(*) FROM workspace_members m JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL
                    WHERE m.workspace_id = ?1 AND m.status = 'active' AND m.id IN (SELECT value FROM json_each(?4))) = json_array_length(?4)
              AND (SELECT COUNT(*) FROM tags WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?5))) = json_array_length(?5)
              AND (SELECT COUNT(*) FROM saved_replies WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?6))) = json_array_length(?6) AS ok`,
        )
        .bind(
          w,
          JSON.stringify([...new Set(refs.websiteIds)]),
          JSON.stringify([...new Set(refs.teamIds)]),
          JSON.stringify([...new Set(refs.memberIds)]),
          JSON.stringify([...new Set(refs.tagIds)]),
          JSON.stringify([...new Set(refs.savedReplyIds)]),
        )
        .first<{ ok: number }>();
      return row?.ok === 1;
    },
  };
}

/** A conversation's events, oldest first: who changed what, by hand, by OpenChat or by an automation rule. */
export interface ConversationEventRow {
  id: string;
  type: string;
  actorType: 'visitor' | 'member' | 'system';
  actorId: string | null;
  actorName: string | null;
  metadataJson: string | null;
  createdAt: number;
}

/** The latest `limit` of a conversation's events, oldest first. Null if the conversation is not this workspace's. */
export async function conversationEvents(database: Database, ctx: WorkspaceContext, conversationId: string, limit: number): Promise<ConversationEventRow[] | null> {
  const d1 = rawHandle(database);
  const exists = await d1.prepare(`SELECT 1 AS ok FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(ctx.workspaceId, conversationId).first();
  if (!exists) return null;
  const { results } = await d1
    .prepare(
      `SELECT * FROM (
         SELECT e.id, e.event_type AS type, e.actor_type AS actorType, e.actor_id AS actorId,
                CASE WHEN e.actor_type = 'member' THEN u.name END AS actorName, e.metadata_json AS metadataJson, e.created_at AS createdAt
           FROM conversation_events e
           LEFT JOIN workspace_members m ON e.actor_type = 'member' AND m.workspace_id = e.workspace_id AND m.id = e.actor_id
           LEFT JOIN users u ON u.id = m.user_id
          WHERE e.workspace_id = ?1 AND e.conversation_id = ?2
          ORDER BY e.created_at DESC, e.id DESC LIMIT ?3)
        ORDER BY createdAt, id`,
    )
    .bind(ctx.workspaceId, conversationId, limit)
    .all<ConversationEventRow>();
  return results;
}

// ---------- The engine's side: no member, by workspace ----------

/** Whether the workspace has an enabled rule for this trigger. Most have none, and then nothing is queued. */
export async function workspaceHasAutomation(database: Database, workspaceId: string, trigger: AutomationTrigger): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(`SELECT 1 AS yes FROM automation_rules WHERE workspace_id = ?1 AND trigger_type = ?2 AND enabled = 1 LIMIT 1`)
    .bind(workspaceId, trigger)
    .first();
  return row !== null;
}

export async function enabledAutomationRules(database: Database, workspaceId: string, trigger: AutomationTrigger): Promise<AutomationRuleRow[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT ${RULE_COLUMNS} FROM automation_rules WHERE workspace_id = ?1 AND trigger_type = ?2 AND enabled = 1 ORDER BY position, id LIMIT ${MAX_AUTOMATION_RULES}`)
    .bind(workspaceId, trigger)
    .all<RawRule>();
  return results.map(toRule);
}

/** What the conditions read, as the conversation is now. */
export interface AutomationFacts {
  id: string;
  websiteId: string;
  channel: string;
  visitorLanguage: string | null;
  teamId: string | null;
  status: string;
  assignedMemberId: string | null;
  spam: number;
  tagIdsJson: string;
  attributesJson: string | null;
  websiteSettingsJson: string | null;
  /** The AI assistant may still be answering: its state allows it, the website's assistant is on, and no flow runs. */
  assistantMayAnswer: number;
  /** What a channel's rules for a reply read (ADR-0026 to 0028, 0036), for a rule's message. */
  whatsappLastCustomerMessageAt: number | null;
  messengerLastCustomerMessageAt: number | null;
  telegramBlocked: number | null;
  /** A chatbot flow runs or waits in the conversation (ADR-0042). */
  flowActive: number;
}

export function automationFacts(database: Database, workspaceId: string, conversationId: string): Promise<AutomationFacts | null> {
  return rawHandle(database)
    .prepare(
      `SELECT c.id, c.website_id AS websiteId, COALESCE(c.channel_kind, c.channel) AS channel, c.visitor_language AS visitorLanguage,
              c.team_id AS teamId, c.status, c.assigned_member_id AS assignedMemberId, c.spam_at IS NOT NULL AS spam,
              (SELECT COALESCE(json_group_array(t.tag_id), '[]') FROM conversation_tags t WHERE t.workspace_id = c.workspace_id AND t.conversation_id = c.id) AS tagIdsJson,
              k.attributes_json AS attributesJson, s.settings_json AS websiteSettingsJson,
              ((c.assistant_state IS NULL OR c.assistant_state = 'answering') AND c.assigned_member_id IS NULL
               AND EXISTS (SELECT 1 FROM assistant_settings a WHERE a.workspace_id = c.workspace_id AND a.website_id = c.website_id AND a.enabled = 1)
               AND NOT ${FLOW_ACTIVE}) AS assistantMayAnswer,
              ${FLOW_ACTIVE} AS flowActive,
              CASE WHEN c.channel = 'whatsapp' THEN ${WHATSAPP_LAST_CUSTOMER_MESSAGE} END AS whatsappLastCustomerMessageAt,
              CASE WHEN c.channel_kind IN ('messenger', 'instagram') THEN ${MESSENGER_LAST_CUSTOMER_MESSAGE} END AS messengerLastCustomerMessageAt,
              CASE WHEN c.channel_kind = 'telegram' THEN ${TELEGRAM_BLOCKED} END AS telegramBlocked
         FROM conversations c
         LEFT JOIN contacts k ON k.workspace_id = c.workspace_id AND k.id = c.contact_id
         LEFT JOIN websites s ON s.workspace_id = c.workspace_id AND s.id = c.website_id
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<AutomationFacts>();
}

/** The customer's message a `customer_message` rule reads. Null if it is gone, or not the customer's. */
export function automationMessage(database: Database, workspaceId: string, messageId: string): Promise<{ conversationId: string; seq: number; content: string; first: number } | null> {
  return rawHandle(database)
    .prepare(
      `SELECT m.conversation_id AS conversationId, m.seq, m.content,
              (NOT EXISTS (SELECT 1 FROM messages p WHERE p.workspace_id = m.workspace_id AND p.conversation_id = m.conversation_id AND p.seq < m.seq)
                -- Earlier messages may be in file storage (ADR-0049).
                AND NOT EXISTS (SELECT 1 FROM conversation_storage cs WHERE cs.workspace_id = m.workspace_id AND cs.conversation_id = m.conversation_id AND cs.messages > 0)) AS first
         FROM messages m WHERE m.workspace_id = ?1 AND m.id = ?2 AND m.sender_type = 'visitor'`,
    )
    .bind(workspaceId, messageId)
    .first<{ conversationId: string; seq: number; content: string; first: number }>();
}

/**
 * One run of a rule for one event. 'new' if this call made it, 'again' if a run is on record but its actions may not
 * all have been done, and 'done' if it finished.
 */
export async function claimAutomationRun(database: Database, input: { workspaceId: string; ruleId: string; conversationId: string; triggerKey: string }): Promise<'new' | 'again' | 'done'> {
  const d1 = rawHandle(database);
  const id = newId('automationRun');
  const row = await d1
    .prepare(
      `INSERT INTO automation_runs (id, workspace_id, rule_id, conversation_id, trigger_key, outcome, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, '${RUN_UNDER_WAY}', ${DB_NOW_MS}
        WHERE EXISTS (SELECT 1 FROM automation_rules WHERE workspace_id = ?2 AND id = ?3)
       ON CONFLICT (workspace_id, rule_id, conversation_id, trigger_key) DO UPDATE SET trigger_key = excluded.trigger_key
       RETURNING id, outcome`,
    )
    .bind(id, input.workspaceId, input.ruleId, input.conversationId, input.triggerKey)
    .first<{ id: string; outcome: string }>();
  if (!row) return 'done';
  if (row.id === id) return 'new';
  return row.outcome === RUN_UNDER_WAY ? 'again' : 'done';
}

export async function finishAutomationRun(database: Database, input: { workspaceId: string; ruleId: string; conversationId: string; triggerKey: string; outcome: string }): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE automation_runs SET outcome = ?5 WHERE workspace_id = ?1 AND rule_id = ?2 AND conversation_id = ?3 AND trigger_key = ?4`)
    .bind(input.workspaceId, input.ruleId, input.conversationId, input.triggerKey, input.outcome)
    .run();
}

/** Which rule, for the event and the outbox row. */
export interface AutomationActor {
  workspaceId: string;
  conversationId: string;
  ruleId: string;
  ruleName: string;
}

/** 'done' if it changed, 'unchanged' if it already was so, 'gone' if what it names, or the conversation, is not there. */
export type AutomationActionResult = 'done' | 'unchanged' | 'gone';

/**
 * One change to the conversation by a rule: a compare-and-set marked by a fresh mutation ID, then its event and an
 * outbox row, only where the mark is. `set` is the SET clause; `differs` says the change is not already made; `valid`
 * that what it names still exists. ?1 workspace, ?2 conversation, ?3 mutation, ?4 the value.
 */
async function change(
  database: Database,
  actor: AutomationActor,
  input: { set: string; differs: string; valid: string; value: string; eventType: string; field: string; assignedTo?: boolean },
): Promise<AutomationActionResult> {
  const d1 = rawHandle(database);
  const mutation = newId('mutation');
  const mine = `FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND last_mutation_id = ?3`;
  const [update] = await d1.batch([
    d1
      .prepare(
        `UPDATE conversations SET ${input.set}, version = version + 1, last_mutation_id = ?3, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id = ?2 AND ${input.differs} AND ${input.valid}`,
      )
      .bind(actor.workspaceId, actor.conversationId, mutation, input.value),
    d1
      .prepare(
        `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
         SELECT ?4, workspace_id, id, ?5, 'system', NULL, json_object(?6, ?7, 'automationRuleId', ?8, 'ruleName', ?9), ${DB_NOW_MS} ${mine}`,
      )
      .bind(actor.workspaceId, actor.conversationId, mutation, newId('event'), input.eventType, input.field, input.value, actor.ruleId, actor.ruleName),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?4, workspace_id, 'conversation.updated', id,
                json_object('conversationId', id, 'version', version, 'assignedTo', ?5, 'actorId', NULL, 'automationRuleId', ?6), ${DB_NOW_MS} ${mine}`,
      )
      .bind(actor.workspaceId, actor.conversationId, mutation, newId('outbox'), input.assignedTo ? input.value : null, actor.ruleId),
  ]);
  if (update?.meta.changes === 1) return 'done';
  const row = await d1.prepare(`SELECT 1 AS ok FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND ${input.valid}`).bind(actor.workspaceId, actor.conversationId, mutation, input.value).first();
  return row ? 'unchanged' : 'gone';
}

export function automationSetTeam(database: Database, actor: AutomationActor, teamId: string): Promise<AutomationActionResult> {
  return change(database, actor, {
    set: 'team_id = ?4',
    differs: 'team_id IS NOT ?4',
    valid: 'EXISTS (SELECT 1 FROM teams t WHERE t.workspace_id = ?1 AND t.id = ?4)',
    value: teamId,
    eventType: 'team_changed',
    field: 'teamId',
  });
}

/** To an active member. As a member's assignment does, it ends the AI assistant's part. */
export function automationAssign(database: Database, actor: AutomationActor, memberId: string): Promise<AutomationActionResult> {
  return change(database, actor, {
    set: `assigned_member_id = ?4, assistant_state = CASE WHEN assistant_state IS NULL OR assistant_state = 'answering' THEN 'stopped' ELSE assistant_state END`,
    differs: 'assigned_member_id IS NOT ?4',
    valid: `EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL WHERE m.workspace_id = ?1 AND m.id = ?4 AND m.status = 'active')`,
    value: memberId,
    eventType: 'assigned',
    field: 'assignedMemberId',
    assignedTo: true,
  });
}

/** Pending or resolved. Returns the member it was assigned to before, whose place it may free, with the result. */
export async function automationSetStatus(database: Database, actor: AutomationActor, status: 'pending' | 'resolved'): Promise<{ result: AutomationActionResult; assignee: string | null }> {
  const before = await rawHandle(database)
    .prepare(`SELECT assigned_member_id AS assignee FROM conversations WHERE workspace_id = ?1 AND id = ?2`)
    .bind(actor.workspaceId, actor.conversationId)
    .first<{ assignee: string | null }>();
  const result = await change(database, actor, { set: 'status = ?4', differs: 'status <> ?4', valid: `status <> 'archived' AND ?4 IS NOT NULL`, value: status, eventType: 'status_changed', field: 'status' });
  return { result, assignee: before?.assignee ?? null };
}

/** Adds or removes one tag. Tagging, as a member's, does not change the conversation's version. */
export async function automationTag(database: Database, actor: AutomationActor, tagId: string, add: boolean): Promise<AutomationActionResult> {
  const d1 = rawHandle(database);
  const mutation = newId('mutation');
  const present = `EXISTS (SELECT 1 FROM conversation_tags ct WHERE ct.workspace_id = ?1 AND ct.conversation_id = ?2 AND ct.tag_id = ?4)`;
  const mine = `EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND last_mutation_id = ?3)`;
  const [update] = await d1.batch([
    d1
      .prepare(
        `UPDATE conversations SET last_mutation_id = ?3, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id = ?2 AND EXISTS (SELECT 1 FROM tags WHERE workspace_id = ?1 AND id = ?4) AND ${add ? 'NOT ' : ''}${present}`,
      )
      .bind(actor.workspaceId, actor.conversationId, mutation, tagId),
    add
      ? d1
          .prepare(`INSERT INTO conversation_tags (workspace_id, conversation_id, tag_id, created_at) SELECT ?1, ?2, ?4, ${DB_NOW_MS} WHERE ${mine} ON CONFLICT DO NOTHING`)
          .bind(actor.workspaceId, actor.conversationId, mutation, tagId)
      : d1.prepare(`DELETE FROM conversation_tags WHERE workspace_id = ?1 AND conversation_id = ?2 AND tag_id = ?4 AND ${mine}`).bind(actor.workspaceId, actor.conversationId, mutation, tagId),
    d1
      .prepare(
        `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
         SELECT ?5, ?1, ?2, 'tags_changed', 'system', NULL,
                json_object('tagIds', (SELECT json_group_array(tag_id) FROM conversation_tags WHERE workspace_id = ?1 AND conversation_id = ?2),
                            ?6, ?4, 'automationRuleId', ?7, 'ruleName', ?8), ${DB_NOW_MS}
          WHERE ${mine}`,
      )
      .bind(actor.workspaceId, actor.conversationId, mutation, tagId, newId('event'), add ? 'addedTagId' : 'removedTagId', actor.ruleId, actor.ruleName),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?4, ?1, 'conversation.updated', ?2, json_object('conversationId', ?2, 'automationRuleId', ?5), ${DB_NOW_MS} WHERE ${mine}`,
      )
      .bind(actor.workspaceId, actor.conversationId, mutation, newId('outbox'), actor.ruleId),
  ]);
  if (update?.meta.changes === 1) return 'done';
  const tag = await d1.prepare(`SELECT 1 AS ok FROM tags WHERE workspace_id = ?1 AND id = ?2`).bind(actor.workspaceId, tagId).first();
  const conversation = await d1.prepare(`SELECT 1 AS ok FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(actor.workspaceId, actor.conversationId).first();
  return tag && conversation ? 'unchanged' : 'gone';
}

/**
 * An internal note, marked as the rule's, in the name of the member who last saved the rule: a note is always a
 * member's. 'no_author' if they are no longer an active member. `clientMessageId` comes from the run, so a repeat
 * writes nothing twice. A note never reaches the customer, and no trigger reads it: it is not the customer's.
 */
export async function automationNote(database: Database, actor: AutomationActor, input: { id: string; clientMessageId: string; content: string; authorMemberId: string | null }): Promise<AutomationActionResult | 'no_author'> {
  const d1 = rawHandle(database);
  const author = input.authorMemberId
    ? await d1
        .prepare(`SELECT 1 AS ok FROM workspace_members m JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL WHERE m.workspace_id = ?1 AND m.id = ?2 AND m.status = 'active' AND m.removed_at IS NULL`)
        .bind(actor.workspaceId, input.authorMemberId)
        .first()
    : null;
  if (!author || !input.authorMemberId) return 'no_author';
  const [insert] = await d1.batch(
    messageStatements(d1, {
      id: input.id,
      workspaceId: actor.workspaceId,
      conversationId: actor.conversationId,
      clientMessageId: input.clientMessageId,
      sender: { type: 'member', id: input.authorMemberId },
      type: 'internal_note',
      content: input.content,
      metadata: { automation: { ruleId: actor.ruleId, ruleName: actor.ruleName } },
    }),
  );
  if (insert?.meta.changes === 1) return 'done';
  const conversation = await d1.prepare(`SELECT 1 AS ok FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(actor.workspaceId, actor.conversationId).first();
  return conversation ? 'unchanged' : 'gone';
}

/** The workspace's enabled time rules (ADR-0040 step 2), in order. */
export async function enabledTimeRules(database: Database, workspaceId: string): Promise<AutomationRuleRow[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT ${RULE_COLUMNS} FROM automation_rules WHERE workspace_id = ?1 AND trigger_type IN ('conversation_quiet', 'waiting_for_customer') AND enabled = 1
        ORDER BY position, id LIMIT ${MAX_AUTOMATION_RULES}`,
    )
    .bind(workspaceId)
    .all<RawRule>();
  return results.map(toRule);
}

/**
 * A conversation's quiet period, for the time triggers (ADR-0040 step 2). Messages are its public ones that are not
 * notices. The time and the last sender come from the last of them; the period is named by the last that no rule sent,
 * so that a rule's own message never starts a new one, and no rule can set off a rule.
 */
export interface QuietPeriod {
  status: string;
  /** The conversation's last public message, which a later look is scheduled against. */
  lastPublicSeq: number;
  lastAt: number;
  lastSender: 'visitor' | 'member' | 'system';
  /** The public sequence number of the last message no rule sent: the run's trigger key. Null if there is none. */
  periodSeq: number | null;
}

export async function quietPeriod(database: Database, workspaceId: string, conversationId: string): Promise<QuietPeriod | null> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT c.status, c.last_public_seq AS lastPublicSeq,
              (SELECT json_object('at', m.created_at, 'sender', m.sender_type) FROM messages m
                WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.visibility = 'public' AND m.message_type <> 'system'
                ORDER BY m.seq DESC LIMIT 1) AS lastJson,
              (SELECT m.public_seq FROM messages m
                WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.visibility = 'public' AND m.message_type <> 'system'
                  AND json_extract(m.metadata_json, '$.automation.ruleId') IS NULL
                ORDER BY m.seq DESC LIMIT 1) AS periodSeq
         FROM conversations c WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<{ status: string; lastPublicSeq: number; lastJson: string | null; periodSeq: number | null }>();
  if (!row?.lastJson) return null;
  const last = JSON.parse(row.lastJson) as { at: number; sender: QuietPeriod['lastSender'] };
  return { status: row.status, lastPublicSeq: row.lastPublicSeq, lastAt: last.at, lastSender: last.sender, periodSeq: row.periodSeq };
}

/** A saved reply's words, read when a rule runs. Null if it was deleted. */
export async function savedReplyContent(database: Database, workspaceId: string, savedReplyId: string): Promise<string | null> {
  const row = await rawHandle(database).prepare(`SELECT content FROM saved_replies WHERE workspace_id = ?1 AND id = ?2`).bind(workspaceId, savedReplyId).first<{ content: string }>();
  return row?.content ?? null;
}

/**
 * A message to the customer from a rule (ADR-0040 step 2): a system message, from the website, marked as the rule's,
 * sent on the conversation's channel as a reply is. `clientMessageId` comes from the run, so a repeat sends nothing
 * twice. 'limit_reached' when the conversation had its 3 messages from rules in 24 hours, decided in the insert.
 */
export async function automationSendMessage(database: Database, actor: AutomationActor, input: { id: string; clientMessageId: string; content: string }): Promise<AutomationActionResult | 'limit_reached'> {
  const d1 = rawHandle(database);
  const [insert] = await d1.batch(
    messageStatements(d1, {
      id: input.id,
      workspaceId: actor.workspaceId,
      conversationId: actor.conversationId,
      clientMessageId: input.clientMessageId,
      sender: { type: 'system', id: null },
      type: 'text',
      content: input.content,
      metadata: { automation: { ruleId: actor.ruleId, ruleName: actor.ruleName } },
      automationSend: { perDay: AUTOMATION_MESSAGES_PER_DAY },
    }),
  );
  if (insert?.meta.changes === 1) return 'done';
  const row = await d1
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3) AS sent,
              EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?1 AND id = ?2) AS present,
              EXISTS (SELECT 1 FROM conversations c JOIN contacts k ON k.workspace_id = c.workspace_id AND k.id = c.contact_id
                       WHERE c.workspace_id = ?1 AND c.id = ?2 AND k.blocked_at IS NOT NULL) AS blocked`,
    )
    .bind(actor.workspaceId, actor.conversationId, input.clientMessageId)
    .first<{ sent: number; present: number; blocked: number }>();
  // Nothing goes to someone the team blocked (ADR-0045).
  if (row?.sent === 1 || row?.blocked === 1) return 'unchanged';
  return row?.present === 1 ? 'limit_reached' : 'gone';
}
