/**
 * Chatbot flows (ADR-0042): written by a workspace's supervisors, started in a conversation by an automation rule's
 * `start_flow`, and run by services/api/src/flows.ts.
 *
 * Each save of a flow's steps is a new row of `flow_versions`, never changed afterwards, and a run keeps the version it
 * started with. A run moves by compare-and-set on its state, step and `attempts`: an answer counted twice, or two
 * answers at once, move it once. Its messages are inserted only while it is `running`, so a member who takes over
 * stops it at once (see messageStatements).
 */
import { newId } from '@openchat/shared';
import { contactBlockedSql, writesByEmailSql } from './contact-merge';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';

/** A workspace's flows. */
export const MAX_FLOWS = 50;
/** A flow's runs shown on its page. */
export const FLOW_RUNS_SHOWN = 50;
/** A question unanswered this long ends the flow (ADR-0042, open question 4). */
export const FLOW_ANSWER_WAIT_MS = 30 * 60_000;
/** An email customer answers by email, which takes longer (ADR-0042 step 3): a question there waits a day. */
export const FLOW_EMAIL_ANSWER_WAIT_MS = 24 * 60 * 60_000;
/** Flows started in one conversation in 24 hours, so that a customer cannot start one again and again. */
export const FLOW_STARTS_PER_DAY = 5;
/** A run that stopped part way, as when its Worker died, is picked up by the sweep after this. */
export const FLOW_STALL_MS = 2 * 60_000;

export type FlowRunState = 'running' | 'waiting' | 'handed_over' | 'ended' | 'taken_over' | 'timed_out' | 'failed';

export interface FlowRow {
  id: string;
  name: string;
  enabled: boolean;
  versionId: string;
  stepsJson: string;
  editedByMemberId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface FlowRunRow {
  id: string;
  conversationId: string;
  state: FlowRunState;
  stepId: string | null;
  outcome: string | null;
  startedAt: number;
  endedAt: number | null;
}

type RawFlow = Omit<FlowRow, 'enabled'> & { enabled: number };

const FLOW_SELECT = `SELECT f.id, f.name, f.enabled, f.version_id AS versionId, v.steps_json AS stepsJson, f.edited_by_member_id AS editedByMemberId,
       f.created_at AS createdAt, f.updated_at AS updatedAt
  FROM flows f JOIN flow_versions v ON v.workspace_id = f.workspace_id AND v.id = f.version_id`;

const toFlow = (row: RawFlow): FlowRow => ({ ...row, enabled: row.enabled === 1 });

export function flowRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const audit = (action: string, flowId: string, guard: string) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?1, ?2, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), ?4, 'flow', ?5,
                json_object('name', (SELECT name FROM flows WHERE workspace_id = ?2 AND id = ?5)), ${DB_NOW_MS}
          WHERE ${guard}`,
      )
      .bind(newId('audit'), w, ctx.memberId, action, flowId);

  return {
    async list(): Promise<FlowRow[]> {
      const { results } = await d1.prepare(`${FLOW_SELECT} WHERE f.workspace_id = ?1 ORDER BY f.name COLLATE NOCASE, f.id LIMIT ${MAX_FLOWS}`).bind(w).all<RawFlow>();
      return results.map(toFlow);
    },

    async get(flowId: string): Promise<FlowRow | null> {
      const row = await d1.prepare(`${FLOW_SELECT} WHERE f.workspace_id = ?1 AND f.id = ?2`).bind(w, flowId).first<RawFlow>();
      return row ? toFlow(row) : null;
    },

    /** 'full' at the limit, decided in SQL so that two at once cannot pass it. */
    async create(input: { name: string; enabled: boolean; stepsJson: string }): Promise<FlowRow | 'full'> {
      const id = newId('flow');
      const versionId = newId('flowVersion');
      const [insert] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO flows (id, workspace_id, name, enabled, version_id, edited_by_member_id, created_at, updated_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ${DB_NOW_MS}, ${DB_NOW_MS}
              WHERE (SELECT COUNT(*) FROM flows WHERE workspace_id = ?2) < ${MAX_FLOWS}`,
          )
          .bind(id, w, input.name, input.enabled ? 1 : 0, versionId, ctx.memberId),
        d1
          .prepare(`INSERT INTO flow_versions (id, workspace_id, flow_id, steps_json, created_at) SELECT ?1, ?2, ?3, ?4, ${DB_NOW_MS} WHERE EXISTS (SELECT 1 FROM flows WHERE workspace_id = ?2 AND id = ?3)`)
          .bind(versionId, w, id, input.stepsJson),
        audit('flow.created', id, `EXISTS (SELECT 1 FROM flows WHERE workspace_id = ?2 AND id = ?5)`),
      ]);
      if (insert?.meta.changes !== 1) return 'full';
      return (await this.get(id))!;
    },

    /** New steps are a new version, for runs that start from now. */
    async update(flowId: string, change: { name?: string | undefined; enabled?: boolean | undefined; stepsJson?: string | undefined }): Promise<FlowRow | null> {
      const versionId = change.stepsJson === undefined ? null : newId('flowVersion');
      const [version, update] = await d1.batch([
        d1
          .prepare(`INSERT INTO flow_versions (id, workspace_id, flow_id, steps_json, created_at) SELECT ?1, ?2, ?3, ?4, ${DB_NOW_MS} WHERE ?1 IS NOT NULL AND EXISTS (SELECT 1 FROM flows WHERE workspace_id = ?2 AND id = ?3)`)
          .bind(versionId, w, flowId, change.stepsJson ?? null),
        d1
          .prepare(
            `UPDATE flows SET name = COALESCE(?3, name), enabled = COALESCE(?4, enabled), version_id = COALESCE(?5, version_id), edited_by_member_id = ?6, updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?1 AND id = ?2`,
          )
          .bind(w, flowId, change.name ?? null, change.enabled === undefined ? null : change.enabled ? 1 : 0, versionId, ctx.memberId),
        audit(
          change.enabled !== undefined && change.name === undefined && change.stepsJson === undefined ? (change.enabled ? 'flow.enabled' : 'flow.disabled') : 'flow.updated',
          flowId,
          'changes() = 1',
        ),
      ]);
      void version;
      if (update?.meta.changes !== 1) return null;
      return this.get(flowId);
    },

    /** With its versions and runs. A run that was waiting simply stops: the conversation goes on with the team. */
    async remove(flowId: string): Promise<boolean> {
      const [, removed] = await d1.batch([
        audit('flow.deleted', flowId, `EXISTS (SELECT 1 FROM flows WHERE workspace_id = ?2 AND id = ?5)`),
        d1.prepare(`DELETE FROM flows WHERE workspace_id = ?1 AND id = ?2`).bind(w, flowId),
      ]);
      return (removed?.meta.changes ?? 0) > 0;
    },

    async runs(flowId: string): Promise<FlowRunRow[]> {
      const { results } = await d1
        .prepare(
          `SELECT id, conversation_id AS conversationId, state, step_id AS stepId, outcome, started_at AS startedAt, ended_at AS endedAt
             FROM flow_runs WHERE workspace_id = ?1 AND flow_id = ?2 ORDER BY started_at DESC, id DESC LIMIT ${FLOW_RUNS_SHOWN}`,
        )
        .bind(w, flowId)
        .all<FlowRunRow>();
      return results;
    },

    /** Whether every flow named is this workspace's, for a rule's `start_flow`. */
    async flowsExist(flowIds: string[]): Promise<boolean> {
      const ids = JSON.stringify([...new Set(flowIds)]);
      const row = await d1.prepare(`SELECT (SELECT COUNT(*) FROM flows WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))) = json_array_length(?2) AS ok`).bind(w, ids).first<{ ok: number }>();
      return row?.ok === 1;
    },
  };
}

// ---------- Running (services/api/src/flows.ts) ----------

/** A run, with what doing its steps needs. */
export interface FlowRunFacts {
  id: string;
  workspaceId: string;
  conversationId: string;
  flowId: string;
  flowName: string;
  stepsJson: string;
  authorMemberId: string | null;
  state: FlowRunState;
  stepId: string | null;
  attempts: number;
  waitingSeq: number | null;
  dueAt: number | null;
}

const RUN_SELECT = `SELECT r.id, r.workspace_id AS workspaceId, r.conversation_id AS conversationId, r.flow_id AS flowId, f.name AS flowName,
       v.steps_json AS stepsJson, f.edited_by_member_id AS authorMemberId, r.state, r.step_id AS stepId, r.attempts, r.waiting_seq AS waitingSeq, r.due_at AS dueAt
  FROM flow_runs r
  JOIN flows f ON f.workspace_id = r.workspace_id AND f.id = r.flow_id
  JOIN flow_versions v ON v.workspace_id = r.workspace_id AND v.id = r.version_id`;

export function flowRun(database: Database, workspaceId: string, runId: string): Promise<FlowRunFacts | null> {
  return rawHandle(database).prepare(`${RUN_SELECT} WHERE r.workspace_id = ?1 AND r.id = ?2`).bind(workspaceId, runId).first<FlowRunFacts>();
}

/** The steps of a flow's version in use, as JSON, or null if there is no such flow. */
export async function currentFlowSteps(database: Database, workspaceId: string, flowId: string): Promise<string | null> {
  const row = await rawHandle(database)
    .prepare(`SELECT v.steps_json AS stepsJson FROM flows f JOIN flow_versions v ON v.workspace_id = f.workspace_id AND v.id = f.version_id WHERE f.workspace_id = ?1 AND f.id = ?2`)
    .bind(workspaceId, flowId)
    .first<{ stepsJson: string }>();
  return row?.stepsJson ?? null;
}

/** The run running or waiting in a conversation, if one is. */
export function activeFlowRun(database: Database, workspaceId: string, conversationId: string): Promise<FlowRunFacts | null> {
  return rawHandle(database).prepare(`${RUN_SELECT} WHERE r.workspace_id = ?1 AND r.conversation_id = ?2 AND r.state IN ('running', 'waiting')`).bind(workspaceId, conversationId).first<FlowRunFacts>();
}

/**
 * Starts a flow in a conversation, at its first step, if it is on, no flow runs there, and fewer than
 * FLOW_STARTS_PER_DAY started there in 24 hours, and never with someone a member blocked (ADR-0045). `startKey` names what
 * started it, so that the same start twice makes one run: 'again' then, with the run, for the caller to carry on.
 */
export async function startFlowRun(
  database: Database,
  input: { workspaceId: string; conversationId: string; flowId: string; startKey: string; firstStepId: string | null },
): Promise<{ result: 'started' | 'again'; runId: string } | { result: 'flow_running' | 'flow_off' | 'limit_reached' | 'blocked' | 'gone' }> {
  const d1 = rawHandle(database);
  const id = newId('flowRun');
  const inserted = await d1
    .prepare(
      `INSERT INTO flow_runs (id, workspace_id, conversation_id, flow_id, version_id, start_key, state, step_id, attempts, due_at, started_at, updated_at)
       SELECT ?1, f.workspace_id, c.id, f.id, f.version_id, ?5, 'running', ?6, 0, ${DB_NOW_MS} + ${FLOW_STALL_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}
         FROM flows f JOIN conversations c ON c.workspace_id = f.workspace_id AND c.id = ?3
        WHERE f.workspace_id = ?2 AND f.id = ?4 AND f.enabled = 1 AND NOT ${contactBlockedSql('c.workspace_id', 'c.contact_id')}
          AND (SELECT COUNT(*) FROM flow_runs p WHERE p.workspace_id = ?2 AND p.conversation_id = ?3 AND p.started_at > ${DB_NOW_MS} - 86400000) < ${FLOW_STARTS_PER_DAY}
       ON CONFLICT DO NOTHING`,
    )
    .bind(id, input.workspaceId, input.conversationId, input.flowId, input.startKey, input.firstStepId)
    .run();
  if (inserted.meta.changes === 1) return { result: 'started', runId: id };
  const row = await d1
    .prepare(
      `SELECT (SELECT id FROM flow_runs WHERE workspace_id = ?1 AND conversation_id = ?2 AND start_key = ?4) AS mine,
              EXISTS (SELECT 1 FROM flows WHERE workspace_id = ?1 AND id = ?3 AND enabled = 1) AS usable,
              EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?1 AND id = ?2) AS present,
              EXISTS (SELECT 1 FROM conversations c WHERE c.workspace_id = ?1 AND c.id = ?2 AND ${contactBlockedSql('c.workspace_id', 'c.contact_id')}) AS blocked,
              EXISTS (SELECT 1 FROM flow_runs WHERE workspace_id = ?1 AND conversation_id = ?2 AND state IN ('running', 'waiting')) AS busy`,
    )
    .bind(input.workspaceId, input.conversationId, input.flowId, input.startKey)
    .first<{ mine: string | null; usable: number; present: number; blocked: number; busy: number }>();
  if (row?.mine) return { result: 'again', runId: row.mine };
  if (row?.present !== 1) return { result: 'gone' };
  if (row.blocked === 1) return { result: 'blocked' };
  if (row.usable !== 1) return { result: 'flow_off' };
  return { result: row.busy === 1 ? 'flow_running' : 'limit_reached' };
}

/** The state a run is in, for a compare-and-set. */
export interface FlowRunPosition {
  state: FlowRunState;
  stepId: string | null;
  attempts: number;
}

/**
 * Moves a run, only from where it was: true if this call moved it. A run that goes on waiting or running is due
 * again, for the sweep: when its question times out, or if it stops part way. One that ends is due no more.
 */
export async function moveFlowRun(
  database: Database,
  workspaceId: string,
  runId: string,
  from: FlowRunPosition,
  to: FlowRunPosition & { waitingSeq?: number | null; outcome?: string | null },
): Promise<boolean> {
  const active = to.state === 'running' || to.state === 'waiting';
  const dueMs = to.state === 'waiting' ? FLOW_ANSWER_WAIT_MS : FLOW_STALL_MS;
  const result = await rawHandle(database)
    .prepare(
      `UPDATE flow_runs SET state = ?6, step_id = ?7, attempts = ?8,
              waiting_seq = CASE WHEN ?9 = 1 THEN ?10 ELSE waiting_seq END,
              outcome = COALESCE(?11, outcome),
              due_at = CASE WHEN ?12 = 1 THEN ${DB_NOW_MS} + CASE
                WHEN ?6 = 'waiting' AND EXISTS (SELECT 1 FROM conversations c WHERE c.workspace_id = flow_runs.workspace_id AND c.id = flow_runs.conversation_id AND c.channel_kind = 'email')
                THEN ${FLOW_EMAIL_ANSWER_WAIT_MS} ELSE ?13 END END,
              ended_at = CASE WHEN ?12 = 1 THEN NULL ELSE ${DB_NOW_MS} END,
              updated_at = ${DB_NOW_MS}
        WHERE workspace_id = ?1 AND id = ?2 AND state = ?3 AND step_id IS ?4 AND attempts = ?5`,
    )
    .bind(
      workspaceId,
      runId,
      from.state,
      from.stepId,
      from.attempts,
      to.state,
      to.stepId,
      to.attempts,
      to.waitingSeq === undefined ? 0 : 1,
      to.waitingSeq ?? null,
      to.outcome ?? null,
      active ? 1 : 0,
      dueMs,
    )
    .run();
  return result.meta.changes === 1;
}

/** The conversation's newest message, for a question's `waiting_seq`: the answer is what comes after it. */
export async function lastMessageSeq(database: Database, workspaceId: string, conversationId: string): Promise<number | null> {
  const row = await rawHandle(database).prepare(`SELECT last_message_seq AS seq FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(workspaceId, conversationId).first<{ seq: number }>();
  return row?.seq ?? null;
}

/**
 * A message in an email conversation that the customer surely wrote: its sender was proven, and is not someone else in
 * the thread (ADR-0030). Another's must not answer for them. Every other channel's messages are theirs.
 */
const customersOwn = (m: string, c: string) =>
  `(COALESCE(${c}.channel_kind, ${c}.channel) <> 'email' OR (COALESCE(json_extract(${m}.metadata_json, '$.email.proven'), 0) = 1 AND json_extract(${m}.metadata_json, '$.email.from') IS NULL))`;

/** The customer's message that may answer a waiting run: theirs, public, in the conversation. */
export interface FlowAnswerMessage {
  conversationId: string;
  seq: number;
  content: string;
  /** The `flowAnswer` the widget sent with a tapped button, as JSON. */
  flowAnswerJson: string | null;
  /** The conversation's channel, as COALESCE(channel_kind, channel). */
  channel: string;
}

export function flowAnswerMessage(database: Database, workspaceId: string, messageId: string): Promise<FlowAnswerMessage | null> {
  return rawHandle(database)
    .prepare(
      `SELECT m.conversation_id AS conversationId, m.seq, m.content, json_extract(m.metadata_json, '$.flowAnswer') AS flowAnswerJson,
              COALESCE(c.channel_kind, c.channel) AS channel
         FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
        WHERE m.workspace_id = ?1 AND m.id = ?2 AND m.sender_type = 'visitor' AND m.visibility = 'public' AND ${customersOwn('m', 'c')}`,
    )
    .bind(workspaceId, messageId)
    .first<FlowAnswerMessage>();
}

/**
 * A flow's message to the customer, as a system message marked as the flow's: only while its run is running. 'done'
 * if this call wrote it, 'unchanged' if it was written already, with its ID and sequence; 'stopped' if the run is no
 * longer running.
 */
export async function sendFlowMessage(
  database: Database,
  input: { workspaceId: string; conversationId: string; runId: string; id: string; clientMessageId: string; content: string; flow: { flowId: string; flowName: string; stepId: string; choices?: { id: string; label: string }[] } },
): Promise<{ result: 'done' | 'unchanged'; id: string; seq: number } | { result: 'stopped' }> {
  const d1 = rawHandle(database);
  const [insert] = await d1.batch(
    messageStatements(d1, {
      id: input.id,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      clientMessageId: input.clientMessageId,
      sender: { type: 'system', id: null },
      type: 'text',
      content: input.content,
      metadata: { flow: { ...input.flow, runId: input.runId } },
      flowRunId: input.runId,
    }),
  );
  const sent = await d1
    .prepare(`SELECT id, seq FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`)
    .bind(input.workspaceId, input.conversationId, input.clientMessageId)
    .first<{ id: string; seq: number }>();
  if (!sent) return { result: 'stopped' };
  return { result: insert?.meta.changes === 1 ? 'done' : 'unchanged', id: sent.id, seq: sent.seq };
}

/** The customer's first public message after `seq`, as when they answered before the run was waiting. */
export function firstCustomerMessageAfter(database: Database, workspaceId: string, conversationId: string, seq: number): Promise<{ id: string } | null> {
  return rawHandle(database)
    .prepare(
      `SELECT m.id FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
        WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.seq > ?3 AND m.sender_type = 'visitor' AND m.visibility = 'public' AND ${customersOwn('m', 'c')}
        ORDER BY m.seq LIMIT 1`,
    )
    .bind(workspaceId, conversationId, seq)
    .first<{ id: string }>();
}

/**
 * An answer to an Ask for details step, kept on the conversation's contact. A new email address needs consent to
 * follow-ups again, as in the widget. A contact who writes by email keeps the address they write from: replies to those
 * emails go there, and the answer stays in the conversation for the team. An attribute is kept only while the contact has fewer than 20, or already has it.
 */
export async function saveFlowDetail(database: Database, workspaceId: string, conversationId: string, field: 'email' | 'phone' | 'name' | 'attribute', value: string, attribute?: string): Promise<boolean> {
  const set =
    field === 'email'
      ? `email = ?3, follow_up_consent_at = CASE WHEN email IS ?3 THEN follow_up_consent_at END, follow_up_consent_source = CASE WHEN email IS ?3 THEN follow_up_consent_source END`
      : field === 'phone'
        ? 'phone = ?3'
        : field === 'name'
          ? 'name = ?3'
          : `attributes_json = json_set(COALESCE(attributes_json, '{}'), '$.' || json_quote(?4), ?3)`;
  const guard = field === 'email' ? `AND (email IS ?3 OR NOT ${writesByEmailSql('contacts.workspace_id', 'contacts.id')})` : field === 'attribute' ? `AND (json_type(COALESCE(attributes_json, '{}'), '$.' || json_quote(?4)) IS NOT NULL OR (SELECT COUNT(*) FROM json_each(COALESCE(attributes_json, '{}'))) < 20)` : '';
  const result = await rawHandle(database)
    .prepare(
      `UPDATE contacts SET ${set}, updated_at = ${DB_NOW_MS}
        WHERE workspace_id = ?1 AND id = (SELECT contact_id FROM conversations WHERE workspace_id = ?1 AND id = ?2) ${guard}`,
    )
    .bind(...(field === 'attribute' ? [workspaceId, conversationId, value, attribute ?? ''] : [workspaceId, conversationId, value]))
    .run();
  return result.meta.changes === 1;
}

/**
 * What a hand-over does to the conversation (ADR-0042): to the team, the AI assistant answers no more in it; to the
 * assistant, it may answer the customer's next message. In both, the inbox hears, and response-time clocks look again.
 */
export async function flowHandOver(database: Database, workspaceId: string, conversationId: string, to: 'team' | 'assistant'): Promise<void> {
  const d1 = rawHandle(database);
  await d1.batch([
    d1
      .prepare(
        `UPDATE conversations SET assistant_state = CASE WHEN ?3 = 'team' AND (assistant_state IS NULL OR assistant_state = 'answering') THEN 'handed_over'
                                                         WHEN ?3 = 'assistant' AND assistant_state IS NULL THEN 'answering' ELSE assistant_state END,
                version = version + 1, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id = ?2`,
      )
      .bind(workspaceId, conversationId, to),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?3, workspace_id, 'conversation.updated', id, json_object('conversationId', id), ${DB_NOW_MS} FROM conversations WHERE workspace_id = ?1 AND id = ?2`,
      )
      .bind(workspaceId, conversationId, newId('outbox')),
  ]);
}

/** Runs the sweep looks at: a question unanswered for too long, or a run that stopped part way. */
export async function dueFlowRuns(database: Database, now: number, limit: number): Promise<{ id: string; workspaceId: string }[]> {
  const { results } = await rawHandle(database)
    .prepare(`SELECT id, workspace_id AS workspaceId FROM flow_runs WHERE state IN ('running', 'waiting') AND due_at <= ?1 ORDER BY due_at LIMIT ?2`)
    .bind(now, limit)
    .all<{ id: string; workspaceId: string }>();
  return results;
}

// ---------- Before the conversation (ADR-0042 step 2) ----------

/** A flow that is on, with the steps of the version in use, for a greeting's or the welcome flow's opening. */
export interface EnabledFlowVersion {
  flowId: string;
  name: string;
  versionId: string;
  stepsJson: string;
}

export async function enabledFlowVersions(database: Database, workspaceId: string, flowIds: string[]): Promise<EnabledFlowVersion[]> {
  if (flowIds.length === 0) return [];
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT f.id AS flowId, f.name, f.version_id AS versionId, v.steps_json AS stepsJson
         FROM flows f JOIN flow_versions v ON v.workspace_id = f.workspace_id AND v.id = f.version_id
        WHERE f.workspace_id = ?1 AND f.enabled = 1 AND f.id IN (SELECT value FROM json_each(?2))`,
    )
    .bind(workspaceId, JSON.stringify([...new Set(flowIds)].slice(0, 20)))
    .all<EnabledFlowVersion>();
  return results;
}

/** A flow's opening, which the visitor answered: what it showed, and where its run goes on. */
export interface AnsweredFlowOpening {
  runId: string;
  flowId: string;
  flowName: string;
  versionId: string;
  steps: { stepId: string; content: string; choices?: { id: string; label: string }[] }[];
  /** The question the run waits at, the last of `steps`; null when the opening has none. */
  waitAt: string | null;
  /** Where the run carries on when it does not wait; null for the end of the flow. */
  next: string | null;
}

/**
 * The opening goes in before the visitor's words, in the batch that stores them, with the run, so that nothing is
 * stored before they answer and the run waits at the question they answer. Only if the flow is still on at that
 * version, no flow runs in the conversation, and, into an existing conversation, it is resolved. A retry inserts
 * nothing again: the run's start key is the visitor's client ID, and its messages' client IDs are the run's.
 */
export function flowOpeningStatements(
  d1: D1Database,
  input: { workspaceId: string; conversationId: string; contactId: string; websiteId: string; clientMessageId: string; onlyWhenClosed: boolean; opening: AnsweredFlowOpening },
): D1PreparedStatement[] {
  const { opening } = input;
  const w = input.workspaceId;
  const first = opening.steps[0]?.stepId ?? opening.next;
  const question = opening.waitAt === null ? null : `flow:${opening.runId}:${opening.waitAt}:0`;
  return [
    d1
      .prepare(
        `INSERT INTO flow_runs (id, workspace_id, conversation_id, flow_id, version_id, start_key, state, step_id, attempts, due_at, started_at, updated_at)
         SELECT ?1, f.workspace_id, c.id, f.id, f.version_id, ?5, 'running', ?6, 0, ${DB_NOW_MS} + ${FLOW_STALL_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}
           FROM flows f JOIN conversations c ON c.workspace_id = f.workspace_id AND c.id = ?3
          WHERE f.workspace_id = ?2 AND f.id = ?4 AND f.enabled = 1 AND f.version_id = ?7
            AND (?8 IS NULL OR c.status NOT IN ('open', 'pending'))
            AND NOT ${contactBlockedSql('c.workspace_id', 'c.contact_id')}
            AND (SELECT COUNT(*) FROM flow_runs p WHERE p.workspace_id = ?2 AND p.conversation_id = ?3 AND p.started_at > ${DB_NOW_MS} - 86400000) < ${FLOW_STARTS_PER_DAY}
         ON CONFLICT DO NOTHING`,
      )
      .bind(opening.runId, w, input.conversationId, opening.flowId, `open:${input.clientMessageId}`, first, opening.versionId, input.onlyWhenClosed ? 1 : null),
    ...opening.steps.flatMap((step) => [
      ...messageStatements(d1, {
        id: newId('message'),
        workspaceId: w,
        conversationId: input.conversationId,
        clientMessageId: `flow:${opening.runId}:${step.stepId}:0`,
        sender: { type: 'system', id: null },
        type: 'text',
        content: step.content,
        ownerContactId: input.contactId,
        ownerWebsiteId: input.websiteId,
        metadata: { flow: { flowId: opening.flowId, flowName: opening.flowName, stepId: step.stepId, ...(step.choices ? { choices: step.choices } : {}), runId: opening.runId } },
        flowRunId: opening.runId,
      }),
      reachStatement(d1, w, opening.runId, step.stepId),
    ]),
    d1
      .prepare(
        `UPDATE flow_runs SET state = CASE WHEN ?3 IS NULL THEN 'running' ELSE 'waiting' END, step_id = ?4,
                waiting_seq = (SELECT seq FROM messages WHERE workspace_id = ?1 AND conversation_id = ?5 AND client_message_id = ?3),
                due_at = ${DB_NOW_MS} + CASE WHEN ?3 IS NULL THEN ${FLOW_STALL_MS} ELSE ${FLOW_ANSWER_WAIT_MS} END, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?1 AND id = ?2 AND state = 'running' AND waiting_seq IS NULL AND attempts = 0`,
      )
      .bind(w, opening.runId, question, opening.waitAt ?? opening.next, input.conversationId),
  ];
}

const reachStatement = (d1: D1Database, workspaceId: string, runId: string, stepId: string) =>
  d1
    .prepare(`INSERT INTO flow_run_steps (workspace_id, run_id, step_id, reached_at) SELECT workspace_id, id, ?3, ${DB_NOW_MS} FROM flow_runs WHERE workspace_id = ?1 AND id = ?2 ON CONFLICT DO NOTHING`)
    .bind(workspaceId, runId, stepId);

/** For a flow's numbers: the run reached this step. Once, however often. */
export async function recordFlowStep(database: Database, workspaceId: string, runId: string, stepId: string): Promise<void> {
  await reachStatement(rawHandle(database), workspaceId, runId, stepId).run();
}

/** For a flow's numbers: the button chosen at a question, or `other`. The first answer that moved the run counts. */
export async function recordFlowChoice(database: Database, workspaceId: string, runId: string, stepId: string, choiceId: string): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE flow_run_steps SET choice_id = ?4 WHERE workspace_id = ?1 AND run_id = ?2 AND step_id = ?3 AND choice_id IS NULL`)
    .bind(workspaceId, runId, stepId, choiceId)
    .run();
}

export interface FlowStatsRow {
  started: number;
  running: number;
  team: number;
  assistant: number;
  resolved: number;
  takenOver: number;
  timedOut: number;
  failed: number;
  steps: { stepId: string; reached: number; choices: { choiceId: string; chosen: number }[] }[];
}

/** Runs of a flow started in the last `days` days, at most the latest 10,000. */
export async function flowStats(database: Database, ctx: WorkspaceContext, flowId: string, days: number, now = Date.now()): Promise<FlowStatsRow> {
  const d1 = rawHandle(database);
  const since = now - days * 86_400_000;
  const runs = `SELECT id, state, outcome FROM flow_runs WHERE workspace_id = ?1 AND flow_id = ?2 AND started_at >= ?3 ORDER BY started_at DESC LIMIT 10000`;
  const [totals, steps] = await d1.batch([
    d1
      .prepare(
        `SELECT COUNT(*) AS started,
                COALESCE(SUM(state IN ('running', 'waiting')), 0) AS running,
                COALESCE(SUM(state = 'handed_over' AND outcome = 'team'), 0) AS team,
                COALESCE(SUM(state = 'handed_over' AND outcome = 'assistant'), 0) AS assistant,
                COALESCE(SUM((state = 'handed_over' AND outcome = 'resolve') OR state = 'ended'), 0) AS resolved,
                COALESCE(SUM(state = 'taken_over'), 0) AS takenOver,
                COALESCE(SUM(state = 'timed_out'), 0) AS timedOut,
                COALESCE(SUM(state = 'failed'), 0) AS failed
           FROM (${runs})`,
      )
      .bind(ctx.workspaceId, flowId, since),
    d1
      .prepare(
        `SELECT s.step_id AS stepId, s.choice_id AS choiceId, COUNT(*) AS n
           FROM flow_run_steps s JOIN (${runs}) r ON r.id = s.run_id
          WHERE s.workspace_id = ?1 GROUP BY s.step_id, s.choice_id`,
      )
      .bind(ctx.workspaceId, flowId, since),
  ]);
  const total = (totals?.results[0] ?? {}) as Omit<FlowStatsRow, 'steps'>;
  const byStep = new Map<string, { stepId: string; reached: number; choices: { choiceId: string; chosen: number }[] }>();
  for (const row of (steps?.results ?? []) as { stepId: string; choiceId: string | null; n: number }[]) {
    const step = byStep.get(row.stepId) ?? { stepId: row.stepId, reached: 0, choices: [] };
    step.reached += row.n;
    if (row.choiceId !== null) step.choices.push({ choiceId: row.choiceId, chosen: row.n });
    byStep.set(row.stepId, step);
  }
  return {
    started: total.started ?? 0,
    running: total.running ?? 0,
    team: total.team ?? 0,
    assistant: total.assistant ?? 0,
    resolved: total.resolved ?? 0,
    takenOver: total.takenOver ?? 0,
    timedOut: total.timedOut ?? 0,
    failed: total.failed ?? 0,
    steps: [...byStep.values()],
  };
}
