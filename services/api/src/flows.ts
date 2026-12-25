/**
 * Chatbot flows running (ADR-0042). A rule's `start_flow` makes a run, `running` at the flow's first step, and does
 * its steps at once: messages, checks and Do steps one after another, until a question or an Ask for details, where
 * the run waits for the customer, or a hand-over, where it ends.
 *
 * The customer's next message, from dispatch, is the answer (`flow.run` with the message). It moves the run from the
 * step it waits at, by compare-and-set, so a message counted twice, or two at once, move it once; then the steps carry
 * on. While a run is running or waiting, the AI assistant does not answer, rules for the customer's messages do not
 * run, the time rules wait, and response-time clocks wait. A member's public reply ends it (`taken_over`), in the same
 * batch as the reply, and its messages are inserted only while it is running, so it says nothing more.
 *
 * Every step is safe to do twice: a message's client ID is made from the run, the step and the attempt, and Do steps
 * are the rules' guarded actions. A run that stopped part way is due again after two minutes, and the minute's sweep
 * carries it on; a question unanswered for 30 minutes ends it (`timed_out`), and the conversation goes on with the team.
 *
 * The website chat and, since step 3, WhatsApp, Messenger, Instagram, Telegram and email, each showing a question's
 * buttons its own way (flow-channels.ts in core). A channel added later records `channel_unsupported` until it has its
 * own. On email the first line of an answer counts too, as a reply carries a signature, and a question waits a day.
 */
import { automationConditionsHold, branchSteps, detailAnswer, enterBranch, firstFlowStep, matchChoice, parseFlowSteps, stepAfter, type FlowStep } from '@openchat/core';
import {
  activeFlowRun,
  automationFacts,
  automationSetStatus,
  currentFlowSteps,
  dueFlowRuns,
  firstCustomerMessageAfter,
  flowAnswerMessage,
  flowHandOver,
  flowRun,
  moveFlowRun,
  openDatabase,
  recordFlowChoice,
  recordFlowStep,
  savedReplyContent,
  saveFlowDetail,
  sendFlowMessage,
  startFlowRun,
  type AutomationActor,
  type Database,
  type FlowRunFacts,
  type FlowRunPosition,
} from '@openchat/database';
import { createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';
import { shareOutWaiting } from './auto-assign';
import { doAutomationAction } from './automation';
import { dispatchNow, dispatchOutboxRows } from './dispatch';

export const FLOW_RUN_JOB = 'flow.run';

/** A run to carry on, or a customer's message that may answer one. */
export type FlowPayload = { runId: string } | { messageId: string };

/** Steps done in one go at most. A flow has at most 50, and no loops, so this is only a guard. */
const STEPS_AT_ONCE = 60;
/** Runs the sweep looks at a minute. */
const SWEEP_LIMIT = 200;

function flowJob(workspaceId: string, payload: FlowPayload): JobEnvelope<FlowPayload> {
  return {
    v: 1,
    type: FLOW_RUN_JOB,
    id: newId('job'),
    idempotencyKey: `${FLOW_RUN_JOB}:${'runId' in payload ? payload.runId : payload.messageId}`,
    workspaceId,
    occurredAt: new Date().toISOString(),
    payload,
  };
}

/**
 * From dispatch, for a customer's message: whether a flow runs or waits in the conversation, and so has the message.
 * If so, the message is queued for it, and the caller leaves it to the flow: no assistant, no rules.
 */
export async function flowTakesMessage(env: Env, db: Database, workspaceId: string, conversationId: string, messageId: string): Promise<boolean> {
  if (!(await activeFlowRun(db, workspaceId, conversationId))) return false;
  await env.JOBS_QUEUE.send(flowJob(workspaceId, { messageId }));
  return true;
}

export async function runFlowJob(job: JobEnvelope, env: Env): Promise<void> {
  const workspaceId = job.workspaceId;
  if (!workspaceId) return;
  const db = openDatabase(env.DB);
  const payload = job.payload as FlowPayload;
  if ('messageId' in payload) {
    await answer(env, db, workspaceId, payload.messageId);
    return;
  }
  const run = await flowRun(db, workspaceId, payload.runId);
  if (run?.state === 'running') await carryOn(env, db, run);
}

/** The channels a flow runs on. */
const FLOW_CHANNELS: ReadonlySet<string> = new Set(['web', 'whatsapp', 'messenger', 'instagram', 'telegram', 'email']);

/** A rule's `start_flow`. Returns the rule's outcome. */
export async function startFlow(env: Env, db: Database, input: { workspaceId: string; conversationId: string; flowId: string; channel: string; startKey: string }): Promise<string> {
  if (!FLOW_CHANNELS.has(input.channel)) return 'channel_unsupported';
  const steps = await flowSteps(db, input.workspaceId, input.flowId);
  const started = await startFlowRun(db, { workspaceId: input.workspaceId, conversationId: input.conversationId, flowId: input.flowId, startKey: input.startKey, firstStepId: steps ? firstFlowStep(steps) : null });
  // As a rule's message to someone the team blocked (ADR-0045): nothing happens, and nothing went wrong.
  if (started.result === 'blocked') return 'done';
  if (started.result !== 'started' && started.result !== 'again') return started.result;
  const run = await flowRun(db, input.workspaceId, started.runId);
  if (run?.state === 'running') await carryOn(env, db, run);
  return 'done';
}

async function flowSteps(db: Database, workspaceId: string, flowId: string): Promise<FlowStep[] | null> {
  const json = await currentFlowSteps(db, workspaceId, flowId);
  return json === null ? null : parseFlowSteps(json);
}

/**
 * Every 60 seconds: questions unanswered for too long end, and runs that stopped part way carry on. One look serves
 * every workspace, oldest first, so a run is put to the back before it is tried: one that never gets anywhere, or
 * throws, cannot keep the others waiting.
 */
export async function sweepFlows(env: Env, db: Database, now = Date.now()): Promise<void> {
  for (const due of await dueFlowRuns(db, now, SWEEP_LIMIT)) {
    try {
      await sweepFlow(env, db, due, now);
    } catch (error) {
      createLogger({ workspaceId: due.workspaceId }).error('flow_sweep_failed', { errorName: (error as Error).name });
    }
  }
}

async function sweepFlow(env: Env, db: Database, due: { id: string; workspaceId: string }, now: number): Promise<void> {
  const run = await flowRun(db, due.workspaceId, due.id);
  if (!run) return;
  if (run.state === 'running') {
    if (await moveFlowRun(db, run.workspaceId, run.id, position(run), position(run))) await carryOn(env, db, run);
  } else if (run.state === 'waiting' && (run.dueAt ?? 0) <= now) {
    if (await moveFlowRun(db, run.workspaceId, run.id, position(run), { state: 'timed_out', stepId: run.stepId, attempts: run.attempts })) {
      await flowHandOver(db, run.workspaceId, run.conversationId, 'team');
      await dispatchNow(env, run.workspaceId, [run.conversationId]);
    }
  }
}

const position = (run: Pick<FlowRunFacts, 'state' | 'stepId' | 'attempts'>): FlowRunPosition => ({ state: run.state, stepId: run.stepId, attempts: run.attempts });

/** The customer's message, for the run waiting in its conversation. */
async function answer(env: Env, db: Database, workspaceId: string, messageId: string): Promise<void> {
  const message = await flowAnswerMessage(db, workspaceId, messageId);
  if (!message) return;
  const run = await activeFlowRun(db, workspaceId, message.conversationId);
  // A run that started from an opening with no question goes on now, from the step after it (ADR-0042 step 2). One
  // still running otherwise takes the message when it reaches its question.
  if (run?.state === 'running') {
    await carryOn(env, db, run);
    return;
  }
  if (!run || run.state !== 'waiting' || run.waitingSeq === null || message.seq <= run.waitingSeq) return;
  const steps = parseFlowSteps(run.stepsJson);
  const step = steps?.find((s) => s.id === run.stepId);
  if (!steps || !step) {
    await fail(env, db, run, 'unreadable');
    return;
  }
  const from = position(run);
  // Asked once more: the same step, running again, with its next attempt.
  const askAgain = { state: 'running' as const, stepId: step.id, attempts: run.attempts + 1 };
  let to: FlowRunPosition;
  // An email's answer is often followed by a signature: its first line counts too.
  const firstLine = message.channel === 'email' ? (message.content.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? '') : null;
  let choice: string | null = null;
  if (step.type === 'question') {
    const tapped = message.flowAnswerJson ? (JSON.parse(message.flowAnswerJson) as { stepId?: unknown; choiceId?: unknown }) : null;
    choice = matchChoice(step, message.content, tapped) ?? (firstLine === null ? null : matchChoice(step, firstLine, null));
    if (choice) to = { state: 'running', stepId: enterBranch(steps, step.id, choice), attempts: 0 };
    else if (branchSteps(steps, { stepId: step.id, branch: 'other' }).length > 0) to = { state: 'running', stepId: enterBranch(steps, step.id, 'other'), attempts: 0 };
    // Nothing for Anything else: asked once more, then the team takes it (the end of the flow).
    else if (run.attempts < 1) to = askAgain;
    else to = { state: 'running', stepId: null, attempts: 0 };
  } else if (step.type === 'ask') {
    const value = detailAnswer(step.field, message.content) ?? (firstLine === null ? null : detailAnswer(step.field, firstLine));
    if (value === null && run.attempts < 1) to = askAgain;
    else {
      // Kept before the move: a repeat keeps the same value again.
      if (value !== null) await saveFlowDetail(db, workspaceId, run.conversationId, step.field, value, step.attribute);
      to = { state: 'running', stepId: stepAfter(steps, step.id), attempts: 0 };
    }
  } else {
    // Only questions wait. A run waiting elsewhere was written by something else: it goes on.
    to = { state: 'running', stepId: stepAfter(steps, step.id), attempts: 0 };
  }
  if (!(await moveFlowRun(db, workspaceId, run.id, from, to))) return;
  // For the flow's numbers: the button, or `other` for words that matched none.
  if (step.type === 'question' && to !== askAgain) await recordFlowChoice(db, workspaceId, run.id, step.id, choice ?? 'other');
  await carryOn(env, db, { ...run, ...to });
}

/**
 * Does a running run's steps from where it is, until it waits, ends, or someone else moved it. Each step's work is
 * done before the run moves past it, so that a run that stops part way does the step again, which changes nothing.
 */
async function carryOn(env: Env, db: Database, start: FlowRunFacts): Promise<void> {
  const run = start;
  const steps = parseFlowSteps(run.stepsJson);
  if (!steps) {
    await fail(env, db, run, 'unreadable');
    return;
  }
  const changed: string[] = [run.conversationId];
  const freed = new Set<string>();
  const actor: AutomationActor = { workspaceId: run.workspaceId, conversationId: run.conversationId, ruleId: run.flowId, ruleName: run.flowName };
  let at = position(run);
  try {
    for (let done = 0; done < STEPS_AT_ONCE; done++) {
      if (at.stepId === null) {
        await handOver(db, run, at, 'team', freed, actor);
        return;
      }
      const step = steps.find((s) => s.id === at.stepId);
      if (!step) {
        await fail(env, db, run, 'unreadable');
        return;
      }
      // For the flow's numbers only (ADR-0042 step 2): once a step, whatever happens next.
      if (at.attempts === 0) await recordFlowStep(db, run.workspaceId, run.id, step.id);
      const flow = { flowId: run.flowId, flowName: run.flowName, stepId: step.id };
      const clientMessageId = `flow:${run.id}:${step.id}:${at.attempts}`;
      let next: string | null;
      switch (step.type) {
        case 'message': {
          const content = step.savedReplyId === undefined ? (step.content ?? '') : ((await savedReplyContent(db, run.workspaceId, step.savedReplyId)) ?? '');
          // A saved reply deleted since: the step says nothing, and the flow goes on.
          if (content.trim() !== '') {
            const sent = await sendFlowMessage(db, { workspaceId: run.workspaceId, conversationId: run.conversationId, runId: run.id, id: newId('message'), clientMessageId, content, flow });
            if (sent.result === 'stopped') return await stop(db, run, at, 'blocked');
            changed.push(sent.id);
          }
          next = stepAfter(steps, step.id);
          break;
        }
        case 'question':
        case 'ask': {
          const sent = await sendFlowMessage(db, {
            workspaceId: run.workspaceId,
            conversationId: run.conversationId,
            runId: run.id,
            id: newId('message'),
            clientMessageId,
            content: step.content,
            flow: step.type === 'question' ? { ...flow, choices: step.choices.map((c) => ({ id: c.id, label: c.label })) } : flow,
          });
          if (sent.result === 'stopped') return await stop(db, run, at, 'blocked');
          changed.push(sent.id);
          const waiting = { state: 'waiting' as const, stepId: step.id, attempts: at.attempts };
          if (!(await moveFlowRun(db, run.workspaceId, run.id, at, { ...waiting, waitingSeq: sent.seq }))) return;
          await dispatchNow(env, run.workspaceId, changed);
          // An answer that came before the run was waiting was left by its job: it is taken now.
          const early = await firstCustomerMessageAfter(db, run.workspaceId, run.conversationId, sent.seq);
          if (early) await answer(env, db, run.workspaceId, early.id);
          return;
        }
        case 'check': {
          const facts = await automationFacts(db, run.workspaceId, run.conversationId);
          if (!facts) return await stop(db, run, at, 'gone');
          next = enterBranch(steps, step.id, automationConditionsHold(step.conditions, facts, null, Date.now()) ? 'yes' : 'no');
          break;
        }
        case 'do': {
          const facts = await automationFacts(db, run.workspaceId, run.conversationId);
          if (!facts) return await stop(db, run, at, 'gone');
          for (const [index, action] of step.actions.entries()) {
            await doAutomationAction(env, db, actor, action, { clientMessageId: `${clientMessageId}:${index}`, authorMemberId: run.authorMemberId, facts, triggerKey: run.id, changed, freed });
          }
          next = stepAfter(steps, step.id);
          break;
        }
        case 'handover':
          await handOver(db, run, at, step.to, freed, actor);
          return;
      }
      const to = { state: 'running' as const, stepId: next, attempts: 0 };
      if (!(await moveFlowRun(db, run.workspaceId, run.id, at, to))) return;
      at = to;
    }
  } finally {
    await dispatchNow(env, run.workspaceId, changed);
    if (freed.size > 0) await shareOutWaiting(env, run.workspaceId, [...freed], (rows) => dispatchOutboxRows(env, rows));
  }
}

/** The end of a run: to the team, the AI assistant, or resolved. What it does to the conversation comes first. */
async function handOver(db: Database, run: FlowRunFacts, at: FlowRunPosition, to: 'team' | 'assistant' | 'resolve', freed: Set<string>, actor: AutomationActor): Promise<void> {
  if (to === 'resolve') {
    const status = await automationSetStatus(db, actor, 'resolved');
    if (status.result === 'done' && status.assignee) freed.add(status.assignee);
  }
  if (!(await moveFlowRun(db, run.workspaceId, run.id, at, { state: 'handed_over', stepId: at.stepId, attempts: at.attempts, outcome: to }))) return;
  await flowHandOver(db, run.workspaceId, run.conversationId, to === 'assistant' ? 'assistant' : 'team');
}

/**
 * A run that can say nothing more: its contact is blocked (ADR-0045), or its conversation is gone. Without an end it
 * would stay `running`, and be swept, for ever. One a member took over has ended already, and stays as it is.
 */
async function stop(db: Database, run: FlowRunFacts, at: FlowRunPosition, why: 'blocked' | 'gone'): Promise<void> {
  await moveFlowRun(db, run.workspaceId, run.id, at, { state: 'ended', stepId: at.stepId, attempts: at.attempts, outcome: why });
}

/** A run that cannot go on, as when its version cannot be read by this server: the team takes the conversation. */
async function fail(env: Env, db: Database, run: FlowRunFacts, why: string): Promise<void> {
  if (await moveFlowRun(db, run.workspaceId, run.id, position(run), { state: 'failed', stepId: run.stepId, attempts: run.attempts, outcome: why })) {
    await flowHandOver(db, run.workspaceId, run.conversationId, 'team');
    await dispatchNow(env, run.workspaceId, [run.conversationId]);
  }
}
