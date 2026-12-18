/**
 * Response-time targets (ADR-0041): which target a conversation takes, and its clocks. Pure, so that the job that
 * writes them and the tests read the same rules. Times are milliseconds; target times are minutes of open time,
 * counted in the website's opening hours when it has them.
 *
 * A clock is worked out again from the conversation as it is now each time, rather than moved step by step, so a job
 * that runs twice, or late, comes to the same answer. Only the resolution clock's pauses for pending are carried
 * from one run to the next, as nothing else records them.
 */
import { ResponseTargetConditionSchema } from '@openchat/api-contracts';

export type ResponseTargetCondition = ReturnType<typeof ResponseTargetConditionSchema.parse>;
import { MAX_RESPONSE_TARGETS, responseTargetRepository, type Database, type ResponseTargetRecord, type WorkspaceContext } from '@openchat/database';
import { addOpenMinutes, AppError, notFound, openMinutesBetween, toIso, type OpeningHours } from '@openchat/shared';
import { requireCapability } from './workspaces';

export type ReplyKind = 'first_reply' | 'next_reply';
export type ClockKind = ReplyKind | 'resolution';

export interface ResponseTargetRow {
  id: string;
  name: string;
  enabled: number | boolean;
  position: number;
  conditionsJson: string;
  firstReplyMinutes: number | null;
  nextReplyMinutes: number | null;
  resolutionMinutes: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ParsedTarget {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  conditions: ResponseTargetCondition[];
  firstReplyMinutes: number | null;
  nextReplyMinutes: number | null;
  resolutionMinutes: number | null;
  createdAt: number;
  updatedAt: number;
}

/** A row whose conditions no longer read is left out, rather than applied to everything. */
export function parseResponseTarget(row: ResponseTargetRow): ParsedTarget | null {
  let conditions: unknown;
  try {
    conditions = JSON.parse(row.conditionsJson);
  } catch {
    return null;
  }
  const parsed = ResponseTargetConditionSchema.array().safeParse(conditions);
  if (!parsed.success) return null;
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === true || row.enabled === 1,
    position: row.position,
    conditions: parsed.data,
    firstReplyMinutes: row.firstReplyMinutes,
    nextReplyMinutes: row.nextReplyMinutes,
    resolutionMinutes: row.resolutionMinutes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The websites and teams a target names, which must be the workspace's. */
export function targetReferences(conditions: ResponseTargetCondition[]): { websiteIds: string[]; teamIds: string[] } {
  const websiteIds = new Set<string>();
  const teamIds = new Set<string>();
  for (const c of conditions) {
    if (c.type === 'website') c.websiteIds.forEach((id) => websiteIds.add(id));
    if (c.type === 'team') c.teamIds.forEach((id) => teamIds.add(id));
  }
  return { websiteIds: [...websiteIds], teamIds: [...teamIds] };
}

export interface TargetConversation {
  websiteId: string;
  channel: string;
  teamId: string | null;
  priority: string;
  status: string;
  spam: boolean;
  createdAt: number;
  assistantState: string | null;
  /** A chatbot flow runs or waits in it (ADR-0042): reply clocks wait, as for the assistant. */
  flowActive?: boolean;
}

export function targetMatches(conditions: ResponseTargetCondition[], c: TargetConversation): boolean {
  return conditions.every((condition) => {
    switch (condition.type) {
      case 'website':
        return condition.websiteIds.includes(c.websiteId);
      case 'channel':
        return (condition.channels as string[]).includes(c.channel);
      case 'team':
        return c.teamId !== null && condition.teamIds.includes(c.teamId);
      case 'priority':
        return (condition.priorities as string[]).includes(c.priority);
    }
  });
}

/** The first enabled target, in order, whose conditions hold. */
export function chooseTarget(targets: ParsedTarget[], c: TargetConversation): ParsedTarget | null {
  return [...targets].sort((a, b) => a.position - b.position).find((t) => t.enabled && targetMatches(t.conditions, c)) ?? null;
}

/** What the conversation holds now, as the last run left it. */
export interface ClockState {
  targetId: string | null;
  replyKind: ReplyKind | null;
  replyStartedAt: number | null;
  replyDueAt: number | null;
  resolveStartedAt: number | null;
  resolvePausedAt: number | null;
  resolvePausedMinutes: number;
  resolveDueAt: number | null;
  resolvedAt: number | null;
}

export const NO_CLOCKS: ClockState = {
  targetId: null,
  replyKind: null,
  replyStartedAt: null,
  replyDueAt: null,
  resolveStartedAt: null,
  resolvePausedAt: null,
  resolvePausedMinutes: 0,
  resolveDueAt: null,
  resolvedAt: null,
};

/** What the messages say, read by the job. */
export interface ReplyFacts {
  /** The first public message from the customer after the team's last public reply, or null when the team spoke last. */
  waitingSince: number | null;
  /** Whether a member ever replied in public. */
  everReplied: boolean;
  /** The assistant's last hand-over to the team, or null. */
  handoverAt: number | null;
  /** The team's first public reply at or after the running reply clock's start, or null. Read for the stored clock. */
  replyAfterStart: number | null;
}

export interface ClockOutcome {
  kind: ClockKind;
  outcome: 'met' | 'missed';
  startedAt: number;
  dueAt: number;
  /** When it ended: the reply, or the resolution. Null for a miss still running. */
  endedAt: number | null;
}

export interface TargetsResult {
  state: ClockState;
  /** Outcomes to record, each once: a met clock, a missed one at its miss, or a missed one that has now ended. */
  outcomes: ClockOutcome[];
  /** The soonest due time of a running clock, for the inbox, or null. */
  dueAt: number | null;
  /** When to look again: the next due time still to come, or null. */
  nextAt: number | null;
}

/**
 * The clocks now. `hours` are the website's opening hours, or null for all hours. A clock starts no earlier than
 * its target was added, so a new target does not find every old conversation overdue at once.
 */
export function computeClocks(input: {
  now: number;
  conversation: TargetConversation;
  target: ParsedTarget | null;
  hours: OpeningHours | null;
  previous: ClockState;
  replies: ReplyFacts;
}): TargetsResult {
  const { now, conversation: c, target, hours, previous, replies } = input;
  const outcomes: ClockOutcome[] = [];
  const closed = c.spam || c.status === 'resolved' || c.status === 'archived';

  // The reply clock this conversation should have now.
  let reply: { kind: ReplyKind; startedAt: number; dueAt: number | null } | null = null;
  if (target && !closed && replies.waitingSince !== null && c.assistantState !== 'answering' && c.flowActive !== true) {
    const kind: ReplyKind = replies.everReplied ? 'next_reply' : 'first_reply';
    const minutes = kind === 'first_reply' ? target.firstReplyMinutes : target.nextReplyMinutes;
    if (minutes !== null) {
      const startedAt = Math.max(replies.waitingSince, replies.handoverAt ?? 0, target.createdAt);
      reply = { kind, startedAt, dueAt: addOpenMinutes(hours, startedAt, minutes) };
    }
  }
  // The stored reply clock ends when it is not this one. It was met, or missed, if the team replied; otherwise it just
  // stops, as when the conversation is resolved without a reply or the assistant took it back.
  if (previous.replyKind !== null && previous.replyStartedAt !== null && (reply === null || reply.startedAt !== previous.replyStartedAt || reply.kind !== previous.replyKind)) {
    if (previous.replyDueAt !== null && replies.replyAfterStart !== null) {
      const met = replies.replyAfterStart <= previous.replyDueAt;
      outcomes.push({ kind: previous.replyKind, outcome: met ? 'met' : 'missed', startedAt: previous.replyStartedAt, dueAt: previous.replyDueAt, endedAt: replies.replyAfterStart });
    }
  }

  // The resolution clock.
  let resolve = { startedAt: null as number | null, pausedAt: null as number | null, pausedMinutes: 0, dueAt: null as number | null };
  let resolvedAt = previous.resolvedAt;
  const running = previous.resolveStartedAt !== null;
  if (closed) {
    if (running && c.status === 'resolved' && !c.spam && previous.resolveDueAt !== null) {
      // Paused when it was resolved: pending, then resolved, ends it at the time it was paused.
      const endedAt = previous.resolvePausedAt ?? now;
      outcomes.push({ kind: 'resolution', outcome: endedAt <= previous.resolveDueAt ? 'met' : 'missed', startedAt: previous.resolveStartedAt!, dueAt: previous.resolveDueAt, endedAt });
    }
    if (running && c.status === 'resolved') resolvedAt = now;
  } else if (target && target.resolutionMinutes !== null) {
    const startedAt = previous.resolveStartedAt ?? Math.max(c.createdAt, target.createdAt, previous.resolvedAt ?? 0);
    let pausedMinutes = previous.resolveStartedAt === null ? 0 : previous.resolvePausedMinutes;
    let pausedAt = previous.resolveStartedAt === null ? null : previous.resolvePausedAt;
    if (c.status === 'pending' && pausedAt === null) pausedAt = now;
    if (c.status !== 'pending' && pausedAt !== null) {
      pausedMinutes += openMinutesBetween(hours, pausedAt, now);
      pausedAt = null;
    }
    // Kept while paused, as it stood when the pause began, so that resolving a pending conversation can be judged.
    const dueAt = addOpenMinutes(hours, startedAt, target.resolutionMinutes + pausedMinutes);
    resolve = { startedAt, pausedAt, pausedMinutes, dueAt };
  }

  // A clock past due is missed, once: the outcome's ID is made from its start, so a later run writes nothing new.
  if (reply?.dueAt != null && reply.dueAt <= now) outcomes.push({ kind: reply.kind, outcome: 'missed', startedAt: reply.startedAt, dueAt: reply.dueAt, endedAt: null });
  if (resolve.startedAt !== null && resolve.pausedAt === null && resolve.dueAt !== null && resolve.dueAt <= now) outcomes.push({ kind: 'resolution', outcome: 'missed', startedAt: resolve.startedAt, dueAt: resolve.dueAt, endedAt: null });

  const state: ClockState = {
    targetId: target && !closed ? target.id : null,
    replyKind: reply?.kind ?? null,
    replyStartedAt: reply?.startedAt ?? null,
    replyDueAt: reply?.dueAt ?? null,
    resolveStartedAt: resolve.startedAt,
    resolvePausedAt: resolve.pausedAt,
    resolvePausedMinutes: resolve.pausedMinutes,
    resolveDueAt: resolve.dueAt,
    resolvedAt,
  };
  const dues = [state.replyDueAt, state.resolvePausedAt === null ? state.resolveDueAt : null].filter((d): d is number => d !== null);
  const dueAt = dues.length > 0 ? Math.min(...dues) : null;
  const ahead = dues.filter((d) => d > now);
  return { state, outcomes, dueAt, nextAt: ahead.length > 0 ? Math.min(...ahead) : null };
}

/** Whether two states differ in anything a member sees. */
export function clocksChanged(a: ClockState, b: ClockState): boolean {
  return (
    a.targetId !== b.targetId ||
    a.replyKind !== b.replyKind ||
    a.replyStartedAt !== b.replyStartedAt ||
    a.replyDueAt !== b.replyDueAt ||
    a.resolveStartedAt !== b.resolveStartedAt ||
    a.resolveDueAt !== b.resolveDueAt ||
    (a.resolvePausedAt === null) !== (b.resolvePausedAt === null)
  );
}

/** The ID of a clock's outcome: one per conversation, kind and start. */
export const targetOutcomeId = (conversationId: string, kind: ClockKind, startedAt: number): string => `rte_${conversationId}_${kind}_${startedAt}`;

/** The clocks as the API shows them: a paused resolution clock has no due time. */
export function clocksForApi(state: ClockState): { kind: ClockKind; startedAt: number; dueAt: number | null }[] {
  const clocks: { kind: ClockKind; startedAt: number; dueAt: number | null }[] = [];
  if (state.replyKind !== null && state.replyStartedAt !== null) clocks.push({ kind: state.replyKind, startedAt: state.replyStartedAt, dueAt: state.replyDueAt });
  if (state.resolveStartedAt !== null) clocks.push({ kind: 'resolution', startedAt: state.resolveStartedAt, dueAt: state.resolvePausedAt === null ? state.resolveDueAt : null });
  return clocks;
}

// ---------- The list, for supervisors ----------

export interface ResponseTargetInputBody {
  name: string;
  enabled?: boolean | undefined;
  conditions: ResponseTargetCondition[];
  firstReplyMinutes?: number | null | undefined;
  nextReplyMinutes?: number | null | undefined;
  resolutionMinutes?: number | null | undefined;
}

function toTarget(row: ResponseTargetRecord) {
  const parsed = parseResponseTarget(row);
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    position: row.position,
    conditions: parsed?.conditions ?? [],
    firstReplyMinutes: row.firstReplyMinutes,
    nextReplyMinutes: row.nextReplyMinutes,
    resolutionMinutes: row.resolutionMinutes,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

const invalidTarget = () => new AppError(400, 'invalid_target', 'The target names a website or team that is not in this workspace');
const noTime = () => new AppError(400, 'validation_failed', 'A target needs a first reply, next reply or resolution time');

export async function listResponseTargets(db: Database, ctx: WorkspaceContext) {
  requireCapability(ctx, 'automation.manage');
  return { data: (await responseTargetRepository(db, ctx).list()).map(toTarget), limit: MAX_RESPONSE_TARGETS };
}

export async function createResponseTarget(db: Database, ctx: WorkspaceContext, input: ResponseTargetInputBody) {
  requireCapability(ctx, 'automation.manage');
  const times = { firstReplyMinutes: input.firstReplyMinutes ?? null, nextReplyMinutes: input.nextReplyMinutes ?? null, resolutionMinutes: input.resolutionMinutes ?? null };
  if (Object.values(times).every((v) => v === null)) throw noTime();
  const repo = responseTargetRepository(db, ctx);
  if (!(await repo.referencesExist(targetReferences(input.conditions)))) throw invalidTarget();
  const row = await repo.create({ name: input.name, enabled: input.enabled ?? true, conditionsJson: JSON.stringify(input.conditions), ...times });
  if (row === 'full') throw new AppError(409, 'too_many_targets', `A workspace can have ${MAX_RESPONSE_TARGETS} response-time targets`);
  return toTarget(row);
}

export async function updateResponseTarget(db: Database, ctx: WorkspaceContext, targetId: string, change: { [K in keyof ResponseTargetInputBody]?: ResponseTargetInputBody[K] | undefined }) {
  requireCapability(ctx, 'automation.manage');
  const repo = responseTargetRepository(db, ctx);
  const current = await repo.get(targetId);
  if (!current) throw notFound();
  const parsed = parseResponseTarget(current);
  if (!parsed && change.conditions === undefined) throw new AppError(409, 'target_unreadable', 'This target was written by a newer version of OpenChat. Give its conditions to replace them');
  const pick = (value: number | null | undefined, was: number | null) => (value === undefined ? was : value);
  const next = {
    name: change.name ?? current.name,
    enabled: change.enabled ?? current.enabled === 1,
    conditionsJson: change.conditions === undefined ? current.conditionsJson : JSON.stringify(change.conditions),
    firstReplyMinutes: pick(change.firstReplyMinutes, current.firstReplyMinutes),
    nextReplyMinutes: pick(change.nextReplyMinutes, current.nextReplyMinutes),
    resolutionMinutes: pick(change.resolutionMinutes, current.resolutionMinutes),
  };
  if (next.firstReplyMinutes === null && next.nextReplyMinutes === null && next.resolutionMinutes === null) throw noTime();
  if (change.conditions !== undefined && !(await repo.referencesExist(targetReferences(change.conditions)))) throw invalidTarget();
  const onlySwitch = change.enabled !== undefined && Object.values(change).filter((v) => v !== undefined).length === 1;
  const row = await repo.update(targetId, next, onlySwitch ? (change.enabled ? 'response_target.enabled' : 'response_target.disabled') : 'response_target.updated');
  if (!row) throw notFound();
  return toTarget(row);
}

export async function deleteResponseTarget(db: Database, ctx: WorkspaceContext, targetId: string) {
  requireCapability(ctx, 'automation.manage');
  if (!(await responseTargetRepository(db, ctx).remove(targetId))) throw notFound();
}

export async function reorderResponseTargets(db: Database, ctx: WorkspaceContext, targetIds: string[]) {
  requireCapability(ctx, 'automation.manage');
  const rows = await responseTargetRepository(db, ctx).reorder(targetIds);
  if (rows === 'mismatch') throw new AppError(409, 'order_mismatch', 'The order must name every target of this workspace once');
  return { data: rows.map(toTarget), limit: MAX_RESPONSE_TARGETS };
}

/** A conversation's target and clocks, as the API shows them. Null when no target applies or it was deleted. */
export function responseTargetsOf(row: { targetId: string | null; targetName: string | null; targetReplyKind: string | null; targetReplyStartedAt: number | null; targetReplyDueAt: number | null; targetResolveStartedAt: number | null; targetResolvePausedAt: number | null; targetResolveDueAt: number | null }) {
  if (!row.targetId || !row.targetName) return null;
  const state: ClockState = {
    ...NO_CLOCKS,
    targetId: row.targetId,
    replyKind: row.targetReplyKind === 'first_reply' || row.targetReplyKind === 'next_reply' ? row.targetReplyKind : null,
    replyStartedAt: row.targetReplyStartedAt,
    replyDueAt: row.targetReplyDueAt,
    resolveStartedAt: row.targetResolveStartedAt,
    resolvePausedAt: row.targetResolvePausedAt,
    resolveDueAt: row.targetResolveDueAt,
  };
  return {
    targetId: row.targetId,
    targetName: row.targetName,
    clocks: clocksForApi(state).map((c) => ({ kind: c.kind, startedAt: toIso(c.startedAt), dueAt: c.dueAt === null ? null : toIso(c.dueAt) })),
  };
}
