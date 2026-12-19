/**
 * The automation engine (ADR-0040). `automation.run` is queued from dispatch, after commit, when a conversation
 * starts and when the customer sends a message. It reads the workspace's enabled rules for that trigger, in order,
 * and runs each whose conditions hold, once per event: `automation_runs` is unique on the rule, the conversation and
 * the event (`start`, or `message:<seq>`), so a job run twice does nothing twice.
 *
 * No chains: what a rule does is marked as the rule's, and never starts a conversation or writes as the customer, so
 * it reaches no trigger. A later rule in the list sees what an earlier one changed, as its conditions read the
 * conversation as it is.
 *
 * The time triggers (step 2) are looked at by the minute's sweep of `conversations.next_automation_at`, as follow-up
 * email rules are: see runTimeRules. Their event is the quiet period, named by the last public message no rule sent.
 *
 * `target_missed` (ADR-0041 step 2) is looked at whenever a conversation's response-time clocks are worked out, by the
 * targets job and its sweep: see runTargetRules. Its event is the clock, named by its kind and start.
 *
 * A rule's message to the customer is a system message marked as the rule's. It is not the customer's, so it reaches no
 * trigger, and it starts no quiet period.
 *
 * `start_flow` (ADR-0042) starts a chatbot flow, done by flows.ts. A rule that starts one does not wait for the AI
 * assistant: the flow goes first, and the assistant answers only after it hands over. The time triggers wait while a
 * flow runs.
 *
 * Every action is safe to repeat. A run that died part way is on record as 'running', and its retry does its actions
 * again: those already done change nothing, and its note has a client message ID of its own.
 */
import { automationConditionsHold, automationSendRefusal, parseAutomationRule, type AutomationAction, type ParsedRule } from '@openchat/core';
import {
  automationAssign,
  automationFacts,
  automationMessage,
  automationNote,
  automationSendMessage,
  automationSetStatus,
  automationSetTeam,
  automationTag,
  claimAutomationRun,
  conversationForFollowUp,
  enabledAutomationRules,
  enabledTimeRules,
  finishAutomationRun,
  openDatabase,
  quietPeriod,
  savedReplyContent,
  workspaceHasAutomation,
  type AutomationActor,
  type AutomationFacts,
  type AutomationRuleRow,
  type AutomationTrigger,
  type Database,
} from '@openchat/database';
import { newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';
import { assignConversation, shareOutWaiting } from './auto-assign';
import { assistantCanReply } from './assistant/reply';
import { dispatchNow, dispatchOutboxRows } from './dispatch';
import { emailConfigured, envelope } from './email/delivery';
import { startFlow } from './flows';

/** The follow-up email's job (ADR-0029's sender), which `send_follow_up_email` queues. */
export const FOLLOW_UP_JOB = 'email.follow_up';

/** What the follow-up email's job is given. `quiet` marks one a rule queued, whose quiet period is named as rules name it. */
export type FollowUpPayload = { ruleId: string; conversationId: string; triggerKey: string; quiet?: true };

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
  const parsed = rules.map((row) => ({ row, rule: parseAutomationRule(row) })).filter((r): r is { row: AutomationRuleRow; rule: ParsedRule } => r.rule !== null && !(message?.first && !r.rule.includeFirstMessage));
  await runRules(env, db, { workspaceId, conversationId, triggerKey, message: message?.content ?? null, timed: false }, parsed);
}

/**
 * The time triggers for one conversation, from the sweep (ADR-0040 step 2): each enabled rule whose wait is up runs
 * once in the quiet period. Open and pending conversations only. Returns when the next rule's wait is up, if one is
 * still to come, for the sweep to look again then.
 */
export async function runTimeRules(env: Env, db: Database, workspaceId: string, conversationId: string): Promise<{ later: number | null; lastPublicSeq: number } | null> {
  const rules = await enabledTimeRules(db, workspaceId);
  if (rules.length === 0) return null;
  const period = await quietPeriod(db, workspaceId, conversationId);
  if (!period || period.periodSeq === null || (period.status !== 'open' && period.status !== 'pending')) return null;
  const now = Date.now();
  let later: number | null = null;
  const due: { row: AutomationRuleRow; rule: ParsedRule }[] = [];
  for (const row of rules) {
    const rule = parseAutomationRule(row);
    if (!rule || rule.afterMinutes === null) continue;
    // Waiting for the customer: the team spoke last, whether a member, the assistant, the website or a rule.
    if (rule.trigger === 'waiting_for_customer' && period.lastSender === 'visitor') continue;
    // From the last message, and never sooner than the wait after the rule was saved: a new rule does not fire at once on every old conversation.
    const at = Math.max(period.lastAt, rule.updatedAt) + rule.afterMinutes * 60_000;
    if (at > now) {
      later = later === null ? at : Math.min(later, at);
      continue;
    }
    due.push({ row, rule });
  }
  // The key is the bare public sequence number, as follow-up email rules have always had it: a rule moved from the
  // Email tab keeps its ID, and so finds the quiet periods it followed up on already.
  if (due.length > 0) await runRules(env, db, { workspaceId, conversationId, triggerKey: String(period.periodSeq), message: null, timed: true }, due);
  return { later, lastPublicSeq: period.lastPublicSeq };
}

/** A running response-time clock, as the targets job has just worked it out. */
export interface RunningClock {
  kind: 'first_reply' | 'next_reply' | 'resolution';
  startedAt: number;
  dueAt: number;
}

export type TargetRule = { row: AutomationRuleRow; rule: ParsedRule };

/** The enabled `target_missed` rules, read once for a conversation's look. */
export async function targetRules(db: Database, workspaceId: string): Promise<TargetRule[]> {
  return (await enabledAutomationRules(db, workspaceId, 'target_missed')).flatMap((row) => {
    const rule = parseAutomationRule(row);
    return rule ? [{ row, rule }] : [];
  });
}

/** When the rule is due for this clock, or null if its kind condition leaves the clock out. */
function targetRuleAt(rule: ParsedRule, clock: RunningClock): number | null {
  const kinds = rule.conditions.find((c) => c.type === 'target_kind');
  if (kinds && !(kinds.kinds as string[]).includes(clock.kind)) return null;
  const at = clock.dueAt - (rule.warningMinutes ?? 0) * 60_000;
  // Never for a moment before the rule was saved: a new rule does not act at once on every late conversation.
  return at < rule.updatedAt ? null : at;
}

/** The soonest time a `target_missed` rule is still to run for these clocks: the targets sweep looks again then. */
export function nextTargetRuleAt(rules: TargetRule[], clocks: RunningClock[], now: number): number | null {
  let next: number | null = null;
  for (const { rule } of rules) {
    for (const clock of clocks) {
      const at = targetRuleAt(rule, clock);
      if (at !== null && at > now) next = next === null ? at : Math.min(next, at);
    }
  }
  return next;
}

/**
 * Runs the `target_missed` rules due for a conversation's clocks (ADR-0041 step 2), once per rule and clock: the run's
 * key is the clock, so a clock looked at again finds its run done. Open and pending conversations only, as the time
 * triggers; nor does a rule wait for the AI assistant, as reply clocks already do.
 */
export async function runTargetRules(env: Env, db: Database, workspaceId: string, conversationId: string, rules: TargetRule[], clocks: RunningClock[], now: number): Promise<void> {
  for (const clock of clocks) {
    const due = rules.filter(({ rule }) => {
      const at = targetRuleAt(rule, clock);
      return at !== null && at <= now;
    });
    if (due.length > 0) await runRules(env, db, { workspaceId, conversationId, triggerKey: `target:${clock.kind}:${clock.startedAt}`, message: null, timed: true, clockKind: clock.kind }, due);
  }
}

type RunEvent = { workspaceId: string; conversationId: string; triggerKey: string; message: string | null; timed: boolean; clockKind?: string };

async function runRules(env: Env, db: Database, event: RunEvent, rules: { row: AutomationRuleRow; rule: ParsedRule }[]): Promise<void> {
  const { workspaceId, conversationId, triggerKey } = event;
  const changed: string[] = [conversationId];
  const freed = new Set<string>();
  for (const { row, rule } of rules) {
    const facts = await automationFacts(db, workspaceId, conversationId);
    // Gone, or spam: spam is in the Spam view only, and no rule touches it.
    if (!facts || facts.spam === 1) return;
    // A time rule is for open and pending conversations, as they are now: an earlier rule may have resolved it.
    if (event.timed && facts.status !== 'open' && facts.status !== 'pending') return;
    // A conversation waiting on a flow's question is not quiet: the time rules look again after the flow (ADR-0042).
    if (event.timed && facts.flowActive === 1) return;
    if (!automationConditionsHold(rule.conditions, facts, event.message, Date.now(), event.clockKind ?? null)) continue;

    const run = { workspaceId, ruleId: rule.id, conversationId, triggerKey };
    if ((await claimAutomationRun(db, run)) === 'done') continue;
    // The assistant answers first (ADR-0040): a rule does nothing to a conversation it may still be answering. A quiet
    // period has no answer coming, so the time triggers do not wait for one.
    if (!event.timed && facts.assistantMayAnswer === 1 && assistantCanReply(env) && !rule.actions.some((a) => a.type === 'start_flow')) {
      await finishAutomationRun(db, { ...run, outcome: 'assistant_answering' });
      continue;
    }

    const actor: AutomationActor = { workspaceId, conversationId, ruleId: rule.id, ruleName: rule.name };
    let outcome = 'done';
    for (const [index, action] of rule.actions.entries()) {
      // Made from the run, so a repeat of it writes nothing twice.
      const result = await doAutomationAction(env, db, actor, action, { clientMessageId: `automation:${rule.id}:${triggerKey}:${index}`, authorMemberId: row.editedByMemberId, facts, triggerKey, changed, freed });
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

/**
 * One action of a rule, or of a flow's Do step (ADR-0042), whose actor names the flow. Safe to repeat. Returns
 * 'done', 'unchanged', or what refused it. Messages it wrote go in `changed`, and members a resolve freed in `freed`.
 */
export async function doAutomationAction(
  env: Env,
  db: Database,
  actor: AutomationActor,
  action: AutomationAction,
  context: { clientMessageId: string; authorMemberId: string | null; facts: AutomationFacts; triggerKey: string; changed: string[]; freed: Set<string> },
): Promise<string> {
  const { workspaceId, conversationId } = actor;
  const { facts, changed, freed, clientMessageId } = context;
  switch (action.type) {
    case 'set_team':
      return automationSetTeam(db, actor, action.teamId);
    case 'assign':
      return automationAssign(db, actor, action.memberId);
    case 'assign_automatically': {
      const to = await assignConversation(env, db, workspaceId, conversationId, 'automation', (rows) => dispatchOutboxRows(env, rows), { id: actor.ruleId, name: actor.ruleName });
      return to ? 'done' : 'not_assigned';
    }
    case 'add_tag':
    case 'remove_tag':
      return automationTag(db, actor, action.tagId, action.type === 'add_tag');
    case 'add_note': {
      const id = newId('message');
      const result = await automationNote(db, actor, { id, clientMessageId, content: action.content, authorMemberId: context.authorMemberId });
      if (result === 'done') changed.push(id);
      return result;
    }
    case 'set_status': {
      const status = await automationSetStatus(db, actor, action.status);
      if (status.result === 'done' && action.status === 'resolved' && status.assignee) freed.add(status.assignee);
      return status.result;
    }
    case 'send_message': {
      // A saved reply's words as they are now. Deleted since: nothing is sent.
      const content = action.savedReplyId === undefined ? (action.content ?? null) : await savedReplyContent(db, workspaceId, action.savedReplyId);
      if (content === null || content.trim() === '') return 'no_saved_reply';
      // What the channel would refuse a member's reply for. Not retried: the run records it.
      const refusal = automationSendRefusal(facts);
      if (refusal) return refusal;
      const id = newId('message');
      const result = await automationSendMessage(db, actor, { id, clientMessageId, content });
      if (result === 'done') changed.push(id);
      return result;
    }
    case 'send_follow_up_email':
      return queueFollowUp(env, db, { workspaceId, conversationId, ruleId: actor.ruleId, triggerKey: context.triggerKey, channel: facts.channel });
    case 'start_flow': {
      // A channel that would refuse the flow's messages now, as WhatsApp after its 24 hours, starts nothing (ADR-0042 step 3).
      const refusal = automationSendRefusal(facts);
      if (refusal) return refusal;
      // Keyed by the rule's run, so that a run done twice starts the flow once (ADR-0042).
      return startFlow(env, db, { workspaceId, conversationId, flowId: action.flowId, channel: facts.channel, startKey: `rule:${actor.ruleId}:${context.triggerKey}` });
    }
  }
}

/**
 * The follow-up email, with its own rules (ADR-0029 and M4): a website visitor who gave an address and agreed to
 * follow-ups, an installation that sends email. Its job checks again just before sending, with suppression and the
 * daily limits, and sends it once.
 */
async function queueFollowUp(env: Env, db: Database, input: { workspaceId: string; conversationId: string; ruleId: string; triggerKey: string; channel: string }): Promise<string> {
  if (input.channel !== 'web') return 'not_web';
  if (!emailConfigured(env)) return 'email_off';
  const conversation = await conversationForFollowUp(db, input.workspaceId, input.conversationId);
  if (!conversation) return 'gone';
  if (conversation.hasEmail !== 1 || conversation.hasConsent !== 1) return 'no_consent';
  const payload: FollowUpPayload = { ruleId: input.ruleId, conversationId: input.conversationId, triggerKey: input.triggerKey, quiet: true };
  await env.EMAIL_QUEUE.send(envelope(FOLLOW_UP_JOB, `${FOLLOW_UP_JOB}:${input.ruleId}:${input.conversationId}:${input.triggerKey}`, input.workspaceId, payload));
  return 'done';
}
