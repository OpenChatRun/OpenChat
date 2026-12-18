/**
 * Following up when a conversation goes quiet, and the time triggers of automation rules (ADR-0040 step 2), which the
 * same sweep looks at. Only the time since the last public message counts: nothing here hears
 * about browsers or sockets, so closing a tab decides nothing. See docs/architecture/background-jobs.md.
 */
import { emailRecipientHash, followUpEmail, newUnsubscribeHeaders } from '@openchat/core';
import {
  claimFollowUpRun,
  clearFollowUpDue,
  conversationForFollowUp,
  dueFollowUpConversations,
  enabledFollowUpRules,
  followUpFactsForSend,
  getInstallation,
  openDatabase,
  quietPeriod,
  replyEmailsToday,
  scheduleFollowUpCheck,
  type Database,
} from '@openchat/database';
import type { EmailProvider } from '@openchat/email';
import { createLogger, type JobEnvelope } from '@openchat/shared';
import { FOLLOW_UP_JOB, runTimeRules, type FollowUpPayload } from '../automation';
import type { Env } from '../env';
import { deliverOnce, emailConfigured, envelope, systemFrom } from './delivery';
import { MAX_PER_ADDRESS, MAX_PER_WORKSPACE } from './replies';

export const EVALUATE_JOB = 'automation.evaluate';
export { FOLLOW_UP_JOB };

const SWEEP_LIMIT = 200;

/**
 * Clearing after queueing means a crash between them queues twice, which the claim below absorbs. Batched, because
 * this runs every minute: a queue batch holds at most 100 messages, and the clearing is one D1 batch.
 */
export async function sweepFollowUps(env: Env, db: Database): Promise<void> {
  const due = await dueFollowUpConversations(db, SWEEP_LIMIT);
  // With no email too, where automation rules' time triggers (ADR-0040) need none.
  const email = emailConfigured(env);
  const jobs = due.filter((row) => email || row.timed === 1).map((row) => ({ body: envelope(EVALUATE_JOB, `${EVALUATE_JOB}:${row.id}:${row.dueAt}`, row.workspaceId, { conversationId: row.id }) }));
  for (let i = 0; i < jobs.length; i += 100) await env.JOBS_QUEUE.sendBatch(jobs.slice(i, i + 100));
  await clearFollowUpDue(db, due);
}

async function handleEvaluate(job: JobEnvelope, env: Env): Promise<void> {
  const db = openDatabase(env.DB);
  const workspaceId = job.workspaceId!;
  const { conversationId } = job.payload as { conversationId: string };
  const timed = await runTimeRules(env, db, workspaceId, conversationId);
  if (timed?.later != null) await scheduleFollowUpCheck(db, { workspaceId, conversationId, lastPublicSeq: timed.lastPublicSeq, at: timed.later });
  if (!emailConfigured(env)) return;
  const conversation = await conversationForFollowUp(db, workspaceId, conversationId);
  if (!conversation || conversation.status !== 'open' || !conversation.lastPublicAt) return;
  const triggerKey = String(conversation.lastPublicSeq);
  const now = Date.now();
  let later: number | null = null;
  for (const rule of await enabledFollowUpRules(db, workspaceId)) {
    const dueAt = conversation.lastPublicAt + rule.inactiveMinutes * 60_000;
    if (dueAt > now) {
      later = later === null ? dueAt : Math.min(later, dueAt);
      continue;
    }
    const allowed = conversation.hasEmail === 1 && conversation.hasConsent === 1;
    const outcome = await claimFollowUpRun(db, { workspaceId, ruleId: rule.id, conversationId, triggerKey, outcome: allowed ? 'queued' : 'skipped_no_consent' });
    // Queued again on a repeat, in case a crash came before it. Sending checks that it happens once.
    if (outcome === 'queued') {
      const payload: FollowUpPayload = { ruleId: rule.id, conversationId, triggerKey };
      await env.EMAIL_QUEUE.send(envelope(FOLLOW_UP_JOB, `${FOLLOW_UP_JOB}:${rule.id}:${conversationId}:${triggerKey}`, workspaceId, payload));
    }
  }
  if (later !== null) await scheduleFollowUpCheck(db, { workspaceId, conversationId, lastPublicSeq: conversation.lastPublicSeq, at: later });
}

async function handleFollowUp(job: JobEnvelope, env: Env, email: EmailProvider): Promise<void> {
  const db = openDatabase(env.DB);
  const workspaceId = job.workspaceId!;
  const { ruleId, conversationId, triggerKey, quiet } = job.payload as FollowUpPayload;
  const [facts, installation] = await Promise.all([followUpFactsForSend(db, { workspaceId, conversationId, ruleId }), getInstallation(db)]);
  if (!facts || !installation) return;
  // From an automation rule (ADR-0040 step 2): open or pending, and the quiet period it was for, as rules name it.
  const stillQuiet = quiet
    ? (facts.status === 'open' || facts.status === 'pending') && String((await quietPeriod(db, workspaceId, conversationId))?.periodSeq) === triggerKey
    : facts.status === 'open' && String(facts.lastPublicSeq) === triggerKey;
  if (!stillQuiet || facts.ruleEnabled !== 1 || !facts.email || facts.hasConsent !== 1 || facts.suppressed !== 0) return;
  // The visitor already has this last message by email (ADR-0029). Two emails about one reply is one too many.
  if (facts.replyEmailedSeq >= facts.lastPublicSeq) return;
  const to = facts.email;
  // The same daily limits as reply emails: the address was typed into the widget, and nothing proved it.
  const today = await replyEmailsToday(db, { workspaceId, conversationId, recipientHash: await emailRecipientHash(to) });
  if (today.address >= MAX_PER_ADDRESS || today.workspace >= MAX_PER_WORKSPACE) {
    createLogger({ workspaceId }).warn('follow_up_limit_reached');
    return;
  }
  const origins = JSON.parse(facts.originsJson) as string[];
  await deliverOnce(db, email, {
    workspaceId,
    dedupeKey: `follow_up:${ruleId}:${conversationId}:${triggerKey}`,
    template: 'follow_up',
    to,
    message: async () => {
      const { url, headers } = await newUnsubscribeHeaders(db, { workspaceId, email: to, publicBaseUrl: installation.publicBaseUrl });
      return { to, from: { name: facts.workspaceName, email: systemFrom(env, installation.publicBaseUrl) }, headers, ...followUpEmail({ workspaceName: facts.workspaceName, websiteUrl: origins[0] ?? null, unsubscribeUrl: url }) };
    },
  });
}

export const FOLLOW_UP_HANDLERS = {
  [EVALUATE_JOB]: (job: JobEnvelope, env: Env) => handleEvaluate(job, env),
  [FOLLOW_UP_JOB]: (job: JobEnvelope, env: Env, deps: { email: EmailProvider }) => handleFollowUp(job, env, deps.email),
};
