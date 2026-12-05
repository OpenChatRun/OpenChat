/**
 * Emailing the team's replies to a visitor who has left (ADR-0029). The visitor's read cursor decides whether an email
 * is sent. Whether they have a socket open only decides when: sooner without one, at the end of the workspace's wait
 * with one. See docs/architecture/background-jobs.md.
 */
import { emailRecipientHash, newReplyToken, newUnsubscribeHeaders, replyAddress, replyEmail, replyTokenHash } from '@openchat/core';
import {
  clearReplyEmailDue,
  createReplyAddress,
  dueReplyEmailConversations,
  getInstallation,
  markRepliesEmailed,
  openDatabase,
  repliesForEmail,
  replyEmailMessageIds,
  replyEmailFacts,
  replyEmailsToday,
  scheduleReplyEmailCheck,
  type Database,
} from '@openchat/database';
import type { EmailProvider } from '@openchat/email';
import { roomName } from '@openchat/realtime';
import { createLogger, type JobEnvelope } from '@openchat/shared';
import type { Env } from '../env';
import { deliverOnce, emailConfigured, envelope, systemFrom } from './delivery';
import { replyBase } from './inbound';

export const REPLY_CHECK_JOB = 'email.reply_check';

const SWEEP_LIMIT = 200;
/** A reply this new may be the first of several, so it waits to share an email with the rest. */
const SETTLE_MS = 60_000;
/** One email carries at most this many replies, the newest. */
const MAX_REPLIES = 20;
/** In a day. A mistake or an abuser cannot flood a mailbox. */
const MAX_PER_CONVERSATION = 20;
/** Shared with follow-ups, which count towards the same limits. */
export const MAX_PER_ADDRESS = 50;
export const MAX_PER_WORKSPACE = 2000;
/** Earlier emails named in `References`. Mail apps need only the last few to keep a thread together. */
const MAX_REFERENCES = 10;

/** As for follow-ups: queue, then clear only the time read, so a crash between them queues twice and sends once. */
export async function sweepReplyEmails(env: Env, db: Database): Promise<void> {
  const due = await dueReplyEmailConversations(db, SWEEP_LIMIT);
  if (emailConfigured(env)) {
    const jobs = due.map((row) => ({ body: envelope(REPLY_CHECK_JOB, `${REPLY_CHECK_JOB}:${row.id}:${row.dueAt}`, row.workspaceId, { conversationId: row.id }) }));
    for (let i = 0; i < jobs.length; i += 100) await env.EMAIL_QUEUE.sendBatch(jobs.slice(i, i + 100));
  }
  await clearReplyEmailDue(db, due);
}

/** A hint, not a fact: a locked phone drops its socket and a forgotten tab keeps one. Unknown counts as connected, which only waits. */
async function visitorConnected(env: Env, workspaceId: string, conversationId: string): Promise<boolean> {
  try {
    return (await env.CONVERSATION_ROOM.getByName(roomName(workspaceId, conversationId)).connectionCount()) > 0;
  } catch {
    return true;
  }
}

async function handleReplyCheck(job: JobEnvelope, env: Env, email: EmailProvider): Promise<void> {
  const db = openDatabase(env.DB);
  const workspaceId = job.workspaceId!;
  const { conversationId } = job.payload as { conversationId: string };
  const [facts, installation] = await Promise.all([replyEmailFacts(db, { workspaceId, conversationId }), getInstallation(db)]);
  if (!facts || !installation) return;
  if (facts.enabled !== 1 || facts.channel !== 'web' || facts.status === 'archived' || !facts.email || facts.suppressed !== 0) return;

  const replies = await repliesForEmail(db, { workspaceId, conversationId, afterSeq: Math.max(facts.visitorReadSeq, facts.replyEmailedSeq), limit: MAX_REPLIES });
  const oldest = replies[0];
  const newest = replies.at(-1);
  if (!oldest || !newest) return;

  const deadline = oldest.createdAt + facts.waitMinutes * 60_000;
  if (facts.now < deadline) {
    const settled = newest.createdAt + SETTLE_MS;
    const later = facts.now < settled ? Math.min(settled, deadline) : (await visitorConnected(env, workspaceId, conversationId)) ? deadline : null;
    if (later !== null) {
      await scheduleReplyEmailCheck(db, { workspaceId, conversationId, at: later });
      return;
    }
  }

  const to = facts.email;
  const today = await replyEmailsToday(db, { workspaceId, conversationId, recipientHash: await emailRecipientHash(to) });
  if (today.conversation >= MAX_PER_CONVERSATION || today.address >= MAX_PER_ADDRESS || today.workspace >= MAX_PER_WORKSPACE) {
    createLogger({ workspaceId }).warn('reply_email_limit_reached');
    return;
  }

  const origins = JSON.parse(facts.originsJson) as string[];
  const showAgentNames = (facts.websiteSettingsJson ? (JSON.parse(facts.websiteSettingsJson) as { showAgentNames?: boolean }) : {}).showAgentNames === true;
  await deliverOnce(db, email, {
    workspaceId,
    dedupeKey: `reply:${conversationId}:${newest.publicSeq}`,
    template: 'reply',
    to,
    message: async () => {
      const { url, headers } = await newUnsubscribeHeaders(db, { workspaceId, email: to, publicBaseUrl: installation.publicBaseUrl });
      // So that a mail app keeps a conversation's emails in one thread. The provider sets each Message-ID itself.
      const earlier = await replyEmailMessageIds(db, { workspaceId, conversationId, limit: MAX_REFERENCES });
      const thread = earlier.length ? { 'In-Reply-To': earlier.at(-1)!, References: earlier.join(' ') } : {};
      // An address of its own for each email, as each has an unsubscribe link of its own: only the hash is kept.
      const base = replyBase(env);
      const token = base ? newReplyToken() : null;
      if (token) await createReplyAddress(db, { workspaceId, conversationId, tokenHash: await replyTokenHash(token) });
      return {
        to,
        from: { name: facts.workspaceName, email: systemFrom(env, installation.publicBaseUrl) },
        ...(base && token ? { replyTo: replyAddress(base, token) } : {}),
        // Asks mail servers not to answer with an out-of-office reply.
        headers: { ...headers, ...thread, 'X-Auto-Response-Suppress': 'OOF, AutoReply' },
        ...replyEmail({
          workspaceName: facts.workspaceName,
          language: facts.visitorLanguage,
          websiteUrl: origins[0] ?? null,
          unsubscribeUrl: url,
          answerable: token !== null,
          replies: replies.map((reply) => ({
            senderName: reply.fromAssistant === 1 || showAgentNames ? reply.senderName : null,
            fromAssistant: reply.fromAssistant === 1,
            content: reply.content,
            attachmentNames: JSON.parse(reply.attachmentNamesJson) as string[],
          })),
        }),
      };
    },
  });
  await markRepliesEmailed(db, { workspaceId, conversationId, publicSeq: newest.publicSeq });
}

export const REPLY_EMAIL_HANDLERS = {
  [REPLY_CHECK_JOB]: (job: JobEnvelope, env: Env, deps: { email: EmailProvider }) => handleReplyCheck(job, env, deps.email),
};
