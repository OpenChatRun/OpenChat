/**
 * Response-time targets (ADR-0041). `targets.update` is queued from dispatch after a message or a change to a
 * conversation, in a workspace that has targets. It reads the conversation as it is, works out its clocks again
 * (packages/core/src/targets.ts), and writes them back, compare-and-set on what it read. The minute's sweep does the
 * same for conversations whose next due time has come, which is how a miss is noticed with no message to start it.
 *
 * Everything here is safe to repeat: the clocks are worked out from what is stored, and each outcome is written once,
 * under an ID made from its clock. The team's clients are told through the workspace's hub, a hint they may miss: the
 * conversation's REST read carries the same clocks.
 *
 * Step 2: each look also runs the `target_missed` automation rules now due (services/api/src/automation.ts), and makes
 * the next look no later than the next rule's time; a miss recorded for the first time goes to webhooks.
 */
import { OpeningHoursSchema } from '@openchat/api-contracts';
import { chooseTarget, clocksChanged, clocksForApi, computeClocks, parseResponseTarget, targetOutcomeId, type ClockState, type ParsedTarget } from '@openchat/core';
import {
  dueTargetConversations,
  enabledResponseTargets,
  openDatabase,
  postponeTargetLook,
  targetFacts,
  workspaceHasTargets,
  writeTargetClocks,
  type Database,
  type TargetFactsRow,
} from '@openchat/database';
import { hubName } from '@openchat/realtime';
import { createLogger, newId, toIso, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';
import { nextTargetRuleAt, runTargetRules, targetRules, type RunningClock } from './automation';
import { queueTargetWebhooks } from './webhooks';

export const TARGETS_UPDATE_JOB = 'targets.update';

/** Conversations the minute's sweep looks at. More wait a minute. */
const SWEEP_LIMIT = 100;

export interface TargetsPayload {
  conversationId: string;
}

/** Keyed by what caused it, so the same outbox row queues one. */
export function targetsJob(workspaceId: string, conversationId: string, cause: string): JobEnvelope<TargetsPayload> {
  return {
    v: 1,
    type: TARGETS_UPDATE_JOB,
    id: newId('job'),
    idempotencyKey: `${TARGETS_UPDATE_JOB}:${cause}`,
    workspaceId,
    occurredAt: new Date().toISOString(),
    payload: { conversationId },
  };
}

/** From dispatch. Most workspaces have no targets: then nothing is queued. */
export async function queueTargets(env: Env, db: Database, workspaceId: string, conversationId: string, cause: string): Promise<void> {
  if (!(await workspaceHasTargets(db, workspaceId))) return;
  await env.JOBS_QUEUE.send(targetsJob(workspaceId, conversationId, cause));
}

export async function runTargetsJob(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  const { conversationId } = job.payload as TargetsPayload;
  await updateTargets(env, openDatabase(env.DB), job.workspaceId, conversationId);
}

const hoursOf = (settingsJson: string | null) => {
  try {
    const settings = settingsJson ? (JSON.parse(settingsJson) as Record<string, unknown>) : {};
    const hours = OpeningHoursSchema.safeParse(settings.openingHours);
    return hours.success ? hours.data : null;
  } catch {
    return null;
  }
};

const stateOf = (row: TargetFactsRow): ClockState => ({
  targetId: row.targetId,
  replyKind: row.targetReplyKind,
  replyStartedAt: row.targetReplyStartedAt,
  replyDueAt: row.targetReplyDueAt,
  resolveStartedAt: row.targetResolveStartedAt,
  resolvePausedAt: row.targetResolvePausedAt,
  resolvePausedMinutes: row.targetResolvePausedMinutes,
  resolveDueAt: row.targetResolveDueAt,
  resolvedAt: row.targetResolvedAt,
});

/**
 * Works out one conversation's clocks and writes them. Returns whether it wrote: false when the conversation is gone,
 * or changed while this ran, in which case that change looks again.
 */
export async function updateTargets(env: Env, db: Database, workspaceId: string, conversationId: string, now = Date.now()): Promise<boolean> {
  const facts = await targetFacts(db, workspaceId, conversationId);
  if (!facts) return false;
  const targets = (await enabledResponseTargets(db, workspaceId)).map(parseResponseTarget).filter((t): t is ParsedTarget => t !== null);
  const conversation = {
    websiteId: facts.websiteId,
    channel: facts.channel,
    teamId: facts.teamId,
    priority: facts.priority,
    status: facts.status,
    spam: facts.spam === 1,
    createdAt: facts.createdAt,
    assistantState: facts.assistantState,
    flowActive: facts.flowActive === 1,
  };
  const target = chooseTarget(targets, conversation);
  const previous = stateOf(facts);
  const result = computeClocks({
    now,
    conversation,
    target,
    hours: hoursOf(facts.websiteSettingsJson),
    previous,
    replies: { waitingSince: facts.waitingSince, everReplied: facts.lastReplySeq !== null, handoverAt: facts.handoverAt, replyAfterStart: facts.replyAfterStart },
  });
  // An outcome is the target's that ran the clock: the one stored, or the one chosen now.
  const owner = targets.find((t) => t.id === previous.targetId) ?? target;
  const outcomes = owner
    ? result.outcomes.map((o) => ({ ...o, id: targetOutcomeId(conversationId, o.kind, o.startedAt), targetId: owner.id, targetName: owner.name }))
    : [];
  // Running clocks, and the rules that act on them: the next look is no later than the next rule's time.
  const running: RunningClock[] = clocksForApi(result.state).flatMap((c) => (c.dueAt === null ? [] : [{ kind: c.kind, startedAt: c.startedAt, dueAt: c.dueAt }]));
  const rules = running.length > 0 ? await targetRules(db, workspaceId) : [];
  const ruleAt = nextTargetRuleAt(rules, running, now);
  const nextAt = ruleAt === null ? result.nextAt : result.nextAt === null ? ruleAt : Math.min(result.nextAt, ruleAt);
  const unchanged = !clocksChanged(previous, result.state) && outcomes.length === 0 && facts.targetDueAt === result.dueAt && facts.nextTargetAt === nextAt && previous.resolvePausedMinutes === result.state.resolvePausedMinutes && previous.resolvedAt === result.state.resolvedAt;
  if (!unchanged) {
    const { written, recorded } = await writeTargetClocks(db, workspaceId, conversationId, facts, { ...result.state, dueAt: result.dueAt, nextAt }, outcomes);
    if (!written) return false;
    const missed = outcomes.filter((o) => o.outcome === 'missed' && recorded.includes(o.id));
    if (missed.length > 0) await queueTargetWebhooks(env, db, workspaceId, conversationId, missed.map((o) => o.id));
    if (clocksChanged(previous, result.state)) await publishTargets(env, workspaceId, conversationId, result.state, target);
  }
  // Each rule runs once per clock, whichever look finds it due.
  if (rules.length > 0) await runTargetRules(env, db, workspaceId, conversationId, rules, running, now);
  return true;
}

async function publishTargets(env: Env, workspaceId: string, conversationId: string, state: ClockState, target: ParsedTarget | null): Promise<void> {
  await env.WORKSPACE_HUB.getByName(hubName(workspaceId))
    .publish({
      v: 1,
      kind: 'conversation.targets',
      workspaceId,
      conversationId,
      responseTargets:
        state.targetId && target
          ? { targetId: target.id, targetName: target.name, clocks: clocksForApi(state).map((c) => ({ kind: c.kind, startedAt: toIso(c.startedAt), dueAt: c.dueAt === null ? null : toIso(c.dueAt) })) }
          : null,
    })
    .catch((error: unknown) => createLogger({ workspaceId }).warn('targets_publish_failed', { errorName: (error as Error).name }));
}

/** The minute's sweep: conversations whose next due time has come. One that changed meanwhile is looked at again later. */
export async function sweepTargets(env: Env, db: Database): Promise<void> {
  for (const { workspaceId, id } of await dueTargetConversations(db, SWEEP_LIMIT)) {
    const done = await updateTargets(env, db, workspaceId, id).catch((error: unknown) => {
      createLogger({ workspaceId }).warn('targets_sweep_failed', { errorName: (error as Error).name });
      return false;
    });
    if (!done) await postponeTargetLook(db, workspaceId, id);
  }
}
