/**
 * The automation engine (ADR-0040 step 1). `automation.run` is queued from dispatch, after commit, when a conversation
 * starts and when the customer sends a message. It reads the workspace's enabled rules for that trigger, in order,
 * and runs each whose conditions hold, once per event: `automation_runs` is unique on the rule, the conversation and
 * the event (`start`, or `message:<seq>`), so a job run twice does nothing twice.
 *
 * No chains: what a rule does is marked as the rule's, and never starts a conversation or writes as the customer, so
 * it reaches no trigger. A later rule in the list sees what an earlier one changed, as its conditions read the
 * conversation as it is.
 *
 * Every action is safe to repeat. A run that died part way is on record as 'running', and its retry does its actions
 * again: those already done change nothing, and its note has a client message ID of its own.
 */
import { automationConditionsHold, parseAutomationRule } from '@openchat/core';
import {
  automationAssign,
  automationFacts,
  automationMessage,
  automationNote,
  automationSetStatus,
  automationSetTeam,
  automationTag,
  claimAutomationRun,
  enabledAutomationRules,
  finishAutomationRun,
  openDatabase,
  workspaceHasAutomation,
  type AutomationActionResult,
  type AutomationActor,
  type AutomationTrigger,
  type Database,
} from '@openchat/database';
import { newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';
import { assignConversation, shareOutWaiting } from './auto-assign';
import { assistantCanReply } from './assistant/reply';
import { dispatchNow, dispatchOutboxRows } from './dispatch';

export const AUTOMATION_RUN_JOB = 'automation.run';

export interface AutomationPayload {
  trigger: AutomationTrigger;
  conversationId: string;
  /** The customer's message, for `customer_message`. */
  messageId?: string;
}

export function automationJob(workspaceId: string, payload: AutomationPayload): JobEnvelope<AutomationPayload> {
  return {
    v: 1,
    type: AUTOMATION_RUN_JOB,
    id: newId('job'),
    idempotencyKey: `${AUTOMATION_RUN_JOB}:${payload.trigger}:${payload.messageId ?? payload.conversationId}`,
    workspaceId,
    occurredAt: new Date().toISOString(),
    payload,
  };
}

/** From dispatch. Most workspaces have no rules: then nothing is queued. */
export async function queueAutomation(env: Env, db: Database, workspaceId: string, payload: AutomationPayload): Promise<void> {
  if (!(await workspaceHasAutomation(db, workspaceId, payload.trigger))) return;
  await env.JOBS_QUEUE.send(automationJob(workspaceId, payload));
}

export async function runAutomationJob(job: JobEnvelope, env: Env): Promise<void> {
  const workspaceId = job.workspaceId;
  if (!workspaceId) return;
  const payload = job.payload as AutomationPayload;
  const db = openDatabase(env.DB);
  const rules = await enabledAutomationRules(db, workspaceId, payload.trigger);
  if (rules.length === 0) return;

  let conversationId = payload.conversationId;
  let triggerKey = 'start';
  let message: { content: string; first: boolean } | null = null;
  if (payload.trigger === 'customer_message') {
    const found = payload.messageId ? await automationMessage(db, workspaceId, payload.messageId) : null;
    // Gone since, such as by erasure.
    if (!found) return;
    conversationId = found.conversationId;
    triggerKey = `message:${found.seq}`;
    message = { content: found.content, first: found.first === 1 };
  }

  const changed: string[] = [conversationId];
  const freed = new Set<string>();
  for (const row of rules) {
    const rule = parseAutomationRule(row);
    // Written by a newer server, or by hand: it never runs here.
    if (!rule) continue;
    if (message?.first && !rule.includeFirstMessage) continue;
    const facts = await automationFacts(db, workspaceId, conversationId);
    // Gone, or spam: spam is in the Spam view only, and no rule touches it.
    if (!facts || facts.spam === 1) return;
    if (!automationConditionsHold(rule.conditions, facts, message?.content ?? null, Date.now())) continue;

    const run = { workspaceId, ruleId: rule.id, conversationId, triggerKey };
    if ((await claimAutomationRun(db, run)) === 'done') continue;
    // The assistant answers first (ADR-0040): a rule does nothing to a conversation it may still be answering.
    if (facts.assistantMayAnswer === 1 && assistantCanReply(env)) {
      await finishAutomationRun(db, { ...run, outcome: 'assistant_answering' });
      continue;
    }

    const actor: AutomationActor = { workspaceId, conversationId, ruleId: rule.id, ruleName: rule.name };
    let outcome = 'done';
    for (const [index, action] of rule.actions.entries()) {
      let result: AutomationActionResult | 'not_assigned' | 'no_author' = 'done';
      switch (action.type) {
        case 'set_team':
          result = await automationSetTeam(db, actor, action.teamId);
          break;
        case 'assign':
          result = await automationAssign(db, actor, action.memberId);
          break;
        case 'assign_automatically': {
          const to = await assignConversation(env, db, workspaceId, conversationId, 'automation', (rows) => dispatchOutboxRows(env, rows), { id: rule.id, name: rule.name });
          result = to ? 'done' : 'not_assigned';
          break;
        }
        case 'add_tag':
        case 'remove_tag':
          result = await automationTag(db, actor, action.tagId, action.type === 'add_tag');
          break;
        case 'add_note': {
          const id = newId('message');
          result = await automationNote(db, actor, { id, clientMessageId: `automation:${rule.id}:${triggerKey}:${index}`, content: action.content, authorMemberId: row.editedByMemberId });
          if (result === 'done') changed.push(id);
          break;
        }
        case 'set_status': {
          const status = await automationSetStatus(db, actor, action.status);
          result = status.result;
          if (result === 'done' && action.status === 'resolved' && status.assignee) freed.add(status.assignee);
          break;
        }
      }
      // The first refusal is the run's outcome; the other actions still run.
      if (result !== 'done' && result !== 'unchanged' && outcome === 'done') outcome = result;
    }
    await finishAutomationRun(db, { ...run, outcome });
  }

  // Published now, rather than at the next sweep.
  await dispatchNow(env, workspaceId, changed);
  // A resolved conversation frees its member's place for one waiting (ADR-0031).
  if (freed.size > 0) await shareOutWaiting(env, workspaceId, [...freed], (rows) => dispatchOutboxRows(env, rows));
}
