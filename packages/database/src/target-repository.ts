/**
 * Response-time targets (ADR-0041). Supervisors write the list; the targets job reads what a conversation's clocks
 * need, and writes them back without touching `version`, so no member's change is refused because a clock moved.
 *
 * The job's write is compare-and-set on what it read: the conversation's version and the clock columns. A change
 * meanwhile, a message or a status, makes it write nothing, and that change queues its own job, which reads afresh.
 * Outcomes have IDs made from the clock, so a job run twice records each once.
 */
import { newId } from '@openchat/shared';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { FLOW_ACTIVE } from './internal/message-statements';

/** A workspace's targets. */
export const MAX_RESPONSE_TARGETS = 20;
/** Open and pending conversations looked at again when a target is saved. More wait for their next change. */
const SCHEDULED_ON_SAVE = 10_000;

export interface ResponseTargetRecord {
  id: string;
  name: string;
  enabled: number;
  position: number;
  conditionsJson: string;
  firstReplyMinutes: number | null;
  nextReplyMinutes: number | null;
  resolutionMinutes: number | null;
  createdAt: number;
  updatedAt: number;
}

const TARGET_COLUMNS = `id, name, enabled, position, conditions_json AS conditionsJson, first_reply_minutes AS firstReplyMinutes,
  next_reply_minutes AS nextReplyMinutes, resolution_minutes AS resolutionMinutes, created_at AS createdAt, updated_at AS updatedAt`;

export interface ResponseTargetInput {
  name: string;
  enabled: boolean;
  conditionsJson: string;
  firstReplyMinutes: number | null;
  nextReplyMinutes: number | null;
  resolutionMinutes: number | null;
}

/** Supervisors' side: the list, in order. Every write is audited in the same batch. */
export function responseTargetRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const audit = (action: string, targetId: string, guard: string) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?1, ?2, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), ?4, 'response_target', ?5,
                json_object('name', (SELECT name FROM response_targets WHERE workspace_id = ?2 AND id = ?5)), ${DB_NOW_MS}
          WHERE ${guard}`,
      )
      .bind(newId('audit'), w, ctx.memberId, action, targetId);
  // The sweep looks at them within a minute, and works out their clocks with the new list.
  const reschedule = () =>
    d1
      .prepare(
        `UPDATE conversations SET next_target_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id IN (SELECT id FROM conversations WHERE workspace_id = ?1 AND status IN ('open', 'pending') AND spam_at IS NULL LIMIT ${SCHEDULED_ON_SAVE})`,
      )
      .bind(w);

  return {
    async list(): Promise<ResponseTargetRecord[]> {
      const { results } = await d1.prepare(`SELECT ${TARGET_COLUMNS} FROM response_targets WHERE workspace_id = ?1 ORDER BY position, id LIMIT ${MAX_RESPONSE_TARGETS}`).bind(w).all<ResponseTargetRecord>();
      return results;
    },

    get(targetId: string): Promise<ResponseTargetRecord | null> {
      return d1.prepare(`SELECT ${TARGET_COLUMNS} FROM response_targets WHERE workspace_id = ?1 AND id = ?2`).bind(w, targetId).first<ResponseTargetRecord>();
    },

    /** Last in the list. 'full' at the limit, decided in SQL so that two at once cannot pass it. */
    async create(input: ResponseTargetInput): Promise<ResponseTargetRecord | 'full'> {
      const id = newId('responseTarget');
      const [insert] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO response_targets (id, workspace_id, name, enabled, position, conditions_json, first_reply_minutes, next_reply_minutes, resolution_minutes, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(position) + 1, 0) FROM response_targets WHERE workspace_id = ?2), ?5, ?6, ?7, ?8, ${DB_NOW_MS}, ${DB_NOW_MS}
              WHERE (SELECT COUNT(*) FROM response_targets WHERE workspace_id = ?2) < ${MAX_RESPONSE_TARGETS}`,
          )
          .bind(id, w, input.name, input.enabled ? 1 : 0, input.conditionsJson, input.firstReplyMinutes, input.nextReplyMinutes, input.resolutionMinutes),
        audit('response_target.created', id, `EXISTS (SELECT 1 FROM response_targets WHERE workspace_id = ?2 AND id = ?5)`),
      ]);
      if (insert?.meta.changes !== 1) return 'full';
      await reschedule().run();
      return (await this.get(id))!;
    },

    /** Every field is written: the caller merges the change into what was there. */
    async update(targetId: string, next: ResponseTargetInput, action: string): Promise<ResponseTargetRecord | null> {
      const [update] = await d1.batch([
        d1
          .prepare(
            `UPDATE response_targets SET name = ?3, enabled = ?4, conditions_json = ?5, first_reply_minutes = ?6, next_reply_minutes = ?7, resolution_minutes = ?8, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?1 AND id = ?2`,
          )
          .bind(w, targetId, next.name, next.enabled ? 1 : 0, next.conditionsJson, next.firstReplyMinutes, next.nextReplyMinutes, next.resolutionMinutes),
        audit(action, targetId, 'changes() = 1'),
      ]);
      if (update?.meta.changes !== 1) return null;
      await reschedule().run();
      return this.get(targetId);
    },

    async remove(targetId: string): Promise<boolean> {
      const [, removed] = await d1.batch([
        audit('response_target.deleted', targetId, `EXISTS (SELECT 1 FROM response_targets WHERE workspace_id = ?2 AND id = ?5)`),
        d1.prepare(`DELETE FROM response_targets WHERE workspace_id = ?1 AND id = ?2`).bind(w, targetId),
      ]);
      if ((removed?.meta.changes ?? 0) === 0) return false;
      await reschedule().run();
      return true;
    },

    /** A new order, naming every target once; 'mismatch' otherwise, checked in the statement that writes. */
    async reorder(targetIds: string[]): Promise<ResponseTargetRecord[] | 'mismatch'> {
      const ids = JSON.stringify(targetIds);
      const exact = `(SELECT COUNT(*) FROM response_targets WHERE workspace_id = ?1) = json_array_length(?2)
        AND (SELECT COUNT(DISTINCT value) FROM json_each(?2)) = json_array_length(?2)
        AND NOT EXISTS (SELECT 1 FROM json_each(?2) j WHERE NOT EXISTS (SELECT 1 FROM response_targets r WHERE r.workspace_id = ?1 AND r.id = j.value))`;
      const [update] = await d1.batch([
        d1
          .prepare(`UPDATE response_targets SET position = (SELECT j.key FROM json_each(?2) j WHERE j.value = response_targets.id), updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND ${exact}`)
          .bind(w, ids),
        d1
          .prepare(
            `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
             SELECT ?3, ?1, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?1 AND id = ?4), 'response_target.reordered', 'workspace', ?1, '{}', ${DB_NOW_MS}
              WHERE changes() > 0`,
          )
          .bind(w, ids, newId('audit'), ctx.memberId),
      ]);
      if ((update?.meta.changes ?? 0) === 0 && targetIds.length > 0) return 'mismatch';
      if (targetIds.length === 0 && (await this.list()).length > 0) return 'mismatch';
      await reschedule().run();
      return this.list();
    },

    async referencesExist(refs: { websiteIds: string[]; teamIds: string[] }): Promise<boolean> {
      const row = await d1
        .prepare(
          `SELECT (SELECT COUNT(*) FROM websites WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))) = json_array_length(?2)
              AND (SELECT COUNT(*) FROM teams WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?3))) = json_array_length(?3) AS ok`,
        )
        .bind(w, JSON.stringify([...new Set(refs.websiteIds)]), JSON.stringify([...new Set(refs.teamIds)]))
        .first<{ ok: number }>();
      return row?.ok === 1;
    },
  };
}

// ---------- The job's side: no member, so it takes the workspace from the job ----------

/** Whether the workspace has any target, so that most dispatches queue nothing. */
export async function workspaceHasTargets(database: Database, workspaceId: string): Promise<boolean> {
  return (await rawHandle(database).prepare(`SELECT 1 AS one FROM response_targets WHERE workspace_id = ?1 LIMIT 1`).bind(workspaceId).first()) !== null;
}

export async function enabledResponseTargets(database: Database, workspaceId: string): Promise<ResponseTargetRecord[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT ${TARGET_COLUMNS} FROM response_targets WHERE workspace_id = ?1 AND enabled = 1 ORDER BY position, id LIMIT ${MAX_RESPONSE_TARGETS}`)
    .bind(workspaceId)
    .all<ResponseTargetRecord>();
  return results;
}

/** What the targets job reads of a conversation: what decides its target, its clocks as stored, and its messages' times. */
export interface TargetFactsRow {
  version: number;
  websiteId: string;
  channel: string;
  teamId: string | null;
  priority: string;
  status: string;
  spam: number;
  createdAt: number;
  assistantState: string | null;
  websiteSettingsJson: string | null;
  targetId: string | null;
  targetReplyKind: 'first_reply' | 'next_reply' | null;
  targetReplyStartedAt: number | null;
  targetReplyDueAt: number | null;
  targetResolveStartedAt: number | null;
  targetResolvePausedAt: number | null;
  targetResolvePausedMinutes: number;
  targetResolveDueAt: number | null;
  targetResolvedAt: number | null;
  targetDueAt: number | null;
  nextTargetAt: number | null;
  /** The newest public reply a member wrote, not the assistant. */
  lastReplySeq: number | null;
  waitingSince: number | null;
  handoverAt: number | null;
  /** A chatbot flow runs or waits (ADR-0042): reply clocks wait for it, as for the assistant. */
  flowActive?: number;
  /** The first member reply at or after the stored reply clock's start. */
  replyAfterStart: number | null;
}

/** A member's public reply: not a note, not the assistant's, not a greeting's or a rule's, which are `system`. */
const MEMBER_REPLY = `m.sender_type = 'member' AND m.assistant_id IS NULL AND m.visibility = 'public'`;

export function targetFacts(database: Database, workspaceId: string, conversationId: string): Promise<TargetFactsRow | null> {
  return rawHandle(database)
    .prepare(
      `SELECT c.version, c.website_id AS websiteId, COALESCE(c.channel_kind, c.channel) AS channel, c.team_id AS teamId, c.priority, c.status,
              c.spam_at IS NOT NULL AS spam, c.created_at AS createdAt, c.assistant_state AS assistantState, s.settings_json AS websiteSettingsJson,
              c.target_id AS targetId, c.target_reply_kind AS targetReplyKind, c.target_reply_started_at AS targetReplyStartedAt,
              c.target_reply_due_at AS targetReplyDueAt, c.target_resolve_started_at AS targetResolveStartedAt,
              c.target_resolve_paused_at AS targetResolvePausedAt, c.target_resolve_paused_minutes AS targetResolvePausedMinutes,
              c.target_resolve_due_at AS targetResolveDueAt, c.target_resolved_at AS targetResolvedAt, c.target_due_at AS targetDueAt,
              c.next_target_at AS nextTargetAt,
              -- A member's reply may be in file storage (ADR-0049): then the newest is no later than what was stored.
              COALESCE(r.seq, (SELECT cs.through_seq FROM conversation_storage cs WHERE cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id AND cs.first_reply_at IS NOT NULL)) AS lastReplySeq,
              (SELECT MIN(v.created_at) FROM messages v WHERE v.workspace_id = c.workspace_id AND v.conversation_id = c.id
                  AND v.sender_type = 'visitor' AND v.visibility = 'public' AND v.seq > COALESCE(r.seq, (SELECT cs.through_seq FROM conversation_storage cs WHERE cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id AND cs.first_reply_at IS NOT NULL), 0)) AS waitingSince,
              -- The assistant's last hand-over, or a chatbot flow's end (ADR-0042): a reply clock starts no sooner.
              MAX(COALESCE((SELECT MAX(h.created_at) FROM messages h WHERE h.workspace_id = c.workspace_id AND h.conversation_id = c.id
                  AND h.assistant_id IS NOT NULL AND json_extract(h.metadata_json, '$.assistant') = 'handover'), 0),
                  COALESCE((SELECT MAX(fr.ended_at) FROM flow_runs fr WHERE fr.workspace_id = c.workspace_id AND fr.conversation_id = c.id), 0)) AS handoverAt,
              ${FLOW_ACTIVE} AS flowActive,
              (SELECT MIN(m.created_at) FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id
                  AND ${MEMBER_REPLY} AND m.created_at >= c.target_reply_started_at) AS replyAfterStart
         FROM conversations c
         JOIN websites s ON s.workspace_id = c.workspace_id AND s.id = c.website_id
         LEFT JOIN (SELECT m.seq, m.created_at FROM messages m WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND ${MEMBER_REPLY} ORDER BY m.seq DESC LIMIT 1) r ON 1
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<TargetFactsRow>();
}

export interface TargetClockWrite {
  targetId: string | null;
  replyKind: 'first_reply' | 'next_reply' | null;
  replyStartedAt: number | null;
  replyDueAt: number | null;
  resolveStartedAt: number | null;
  resolvePausedAt: number | null;
  resolvePausedMinutes: number;
  resolveDueAt: number | null;
  resolvedAt: number | null;
  dueAt: number | null;
  nextAt: number | null;
}

export interface TargetOutcomeWrite {
  id: string;
  targetId: string;
  targetName: string;
  kind: 'first_reply' | 'next_reply' | 'resolution';
  outcome: 'met' | 'missed';
  startedAt: number;
  dueAt: number;
  endedAt: number | null;
}

/**
 * Writes the clocks if nothing changed since `read`: the version, and the clock columns, which only this job and the
 * sweep write. Then each outcome, once, with a line on the timeline. False when something changed: that change has
 * queued its own look.
 */
/**
 * Returns whether it wrote, and the outcomes recorded now for the first time (by ID): those are told to webhooks
 * (ADR-0041 step 2). A miss still running is offered on every run, but recorded once.
 */
export async function writeTargetClocks(database: Database, workspaceId: string, conversationId: string, read: TargetFactsRow, next: TargetClockWrite, outcomes: TargetOutcomeWrite[]): Promise<{ written: boolean; recorded: string[] }> {
  const d1 = rawHandle(database);
  const mutation = newId('mutation');
  const mine = `EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND last_mutation_id = ?3)`;
  const statements = [
    d1
      .prepare(
        `UPDATE conversations
            SET target_id = ?4, target_reply_kind = ?5, target_reply_started_at = ?6, target_reply_due_at = ?7, target_resolve_started_at = ?8,
                target_resolve_paused_at = ?9, target_resolve_paused_minutes = ?10, target_resolve_due_at = ?11, target_resolved_at = ?12,
                target_due_at = ?13, next_target_at = ?14, last_mutation_id = ?3
          WHERE workspace_id = ?1 AND id = ?2 AND version = ?15
            AND target_reply_started_at IS ?16 AND target_resolve_started_at IS ?17 AND target_resolve_paused_at IS ?18
            AND target_resolve_paused_minutes = ?19 AND target_id IS ?20 AND target_resolved_at IS ?21 AND next_target_at IS ?22`,
      )
      .bind(
        workspaceId, conversationId, mutation,
        next.targetId, next.replyKind, next.replyStartedAt, next.replyDueAt, next.resolveStartedAt,
        next.resolvePausedAt, next.resolvePausedMinutes, next.resolveDueAt, next.resolvedAt, next.dueAt, next.nextAt,
        read.version, read.targetReplyStartedAt, read.targetResolveStartedAt, read.targetResolvePausedAt,
        read.targetResolvePausedMinutes, read.targetId, read.targetResolvedAt, read.nextTargetAt,
      ),
  ];
  for (const o of outcomes) {
    statements.push(
      d1
        .prepare(
          `INSERT OR IGNORE INTO response_target_events (id, workspace_id, conversation_id, target_id, target_name, kind, outcome, started_at, due_at, ended_at, created_at)
           SELECT ?4, ?1, ?2, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ${DB_NOW_MS} WHERE ${mine}`,
        )
        .bind(workspaceId, conversationId, mutation, o.id, o.targetId, o.targetName, o.kind, o.outcome, o.startedAt, o.dueAt, o.endedAt),
      // A miss written earlier ends now.
      d1.prepare(`UPDATE response_target_events SET ended_at = ?4 WHERE id = ?5 AND workspace_id = ?1 AND ended_at IS NULL AND ?4 IS NOT NULL AND ${mine}`).bind(workspaceId, conversationId, mutation, o.endedAt, o.id),
      // One line on the timeline per outcome: its ID is the outcome's.
      d1
        .prepare(
          `INSERT OR IGNORE INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
           SELECT ?4, ?1, ?2, ?5, 'system', NULL, json_object('kind', ?6, 'targetId', ?7, 'targetName', ?8), COALESCE(?9, ${DB_NOW_MS}) WHERE ${mine}`,
        )
        .bind(workspaceId, conversationId, mutation, `${o.id}_${o.outcome}`, o.outcome === 'met' ? 'target_met' : 'target_missed', o.kind, o.targetId, o.targetName, o.outcome === 'met' ? o.endedAt : o.dueAt),
    );
  }
  const results = await d1.batch(statements);
  const written = results[0]?.meta.changes === 1;
  // Each outcome is three statements after the update; the first inserts it.
  const recorded = written ? outcomes.filter((_, i) => results[1 + i * 3]?.meta.changes === 1).map((o) => o.id) : [];
  return { written, recorded };
}

/** A recorded outcome, for its webhook (ADR-0041 step 2). Null when gone, as by erasure. */
export interface TargetOutcomeRow {
  id: string;
  conversationId: string;
  targetId: string;
  targetName: string;
  kind: 'first_reply' | 'next_reply' | 'resolution';
  outcome: 'met' | 'missed';
  startedAt: number;
  dueAt: number;
  endedAt: number | null;
}

export async function targetOutcome(database: Database, workspaceId: string, outcomeId: string): Promise<TargetOutcomeRow | null> {
  return rawHandle(database)
    .prepare(
      `SELECT id, conversation_id AS conversationId, target_id AS targetId, target_name AS targetName, kind, outcome, started_at AS startedAt, due_at AS dueAt, ended_at AS endedAt
         FROM response_target_events WHERE workspace_id = ?1 AND id = ?2`,
    )
    .bind(workspaceId, outcomeId)
    .first<TargetOutcomeRow>();
}

/** Conversations whose next look is due, for the minute's sweep. */
export async function dueTargetConversations(database: Database, limit: number): Promise<{ workspaceId: string; id: string }[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT workspace_id AS workspaceId, id FROM conversations WHERE next_target_at IS NOT NULL AND next_target_at <= ${DB_NOW_MS} ORDER BY next_target_at LIMIT ?1`)
    .bind(limit)
    .all<{ workspaceId: string; id: string }>();
  return results;
}

/** For a conversation the sweep looked at but could not write, as when it changed meanwhile: it tries again a minute later. */
export async function postponeTargetLook(database: Database, workspaceId: string, conversationId: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE conversations SET next_target_at = ${DB_NOW_MS} + 60000 WHERE workspace_id = ?1 AND id = ?2 AND next_target_at <= ${DB_NOW_MS}`).bind(workspaceId, conversationId).run();
}
