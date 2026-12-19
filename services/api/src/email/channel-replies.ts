/**
 * Replies in an email conversation go to the customer by email (ADR-0030 step 3): one email per message, at once,
 * through deliverOnce keyed by the message and the round, so a repeated job sends nothing twice and Try again sends
 * once more. Internal notes are never among them: only public messages are marked `sending` (rule 4).
 */
import { channelReplyEmail, channelReplySubject, inboxAddress, messageIdHash, normalMessageId, numberedChoices, parseFlowChoices } from '@openchat/core';
import { emailChannelReplyToSend, getInstallation, openDatabase, settleEmailChannelReply, type EmailChannelSendError } from '@openchat/database';
import type { EmailAttachment, EmailProvider } from '@openchat/email';
import { createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from '../env';
import { announceUpdated } from '../whatsapp';
import { inboxBase } from './channel';
import { deliverOnce, emailConfigured, systemFrom } from './delivery';

export const EMAIL_CHANNEL_REPLY_JOB = 'email.channel_reply';

/** The files of one reply together. The composer refuses more, so this catches only what changed since. */
const MAX_FILES_BYTES = 10 * 1024 * 1024;

interface ReplyPayload {
  messageId: string;
  round: string;
}

/** `round` tells a Try again's job from the first. No expiry: a reply must end sent or failed, not wait for ever. */
export const emailChannelReplyJob = (workspaceId: string, messageId: string, round: string): JobEnvelope<ReplyPayload> => ({
  v: 1,
  type: EMAIL_CHANNEL_REPLY_JOB,
  id: newId('job'),
  idempotencyKey: `${EMAIL_CHANNEL_REPLY_JOB}:${messageId}:${round}`,
  workspaceId,
  occurredAt: new Date().toISOString(),
  payload: { messageId, round },
});

/** A Message-ID as mail headers name it. */
const bracketed = (id: string) => `<${id}>`;

async function settle(env: Env, workspaceId: string, messageId: string, outcome: Parameters<typeof settleEmailChannelReply>[3]): Promise<void> {
  const settled = await settleEmailChannelReply(openDatabase(env.DB), workspaceId, messageId, outcome);
  if (settled) await announceUpdated(env, [{ workspaceId, conversationId: settled.conversationId, messageId }]);
}

async function sendReply(job: JobEnvelope, env: Env, email: EmailProvider): Promise<void> {
  if (!job.workspaceId) return;
  const workspaceId = job.workspaceId;
  const { messageId, round } = job.payload as ReplyPayload;
  const db = openDatabase(env.DB);
  const log = createLogger({ workspaceId });
  const reply = await emailChannelReplyToSend(db, workspaceId, messageId);
  if (!reply) return;
  const fail = async (error: EmailChannelSendError) => {
    log.info('email_channel_reply_failed', { jobType: job.type, errorCode: error });
    await settle(env, workspaceId, messageId, { sent: false, error });
  };
  const installation = await getInstallation(db);
  if (!installation || !emailConfigured(env)) return fail('unavailable');
  const to = reply.contactEmail;
  if (!to) return fail('no_address');
  if (reply.suppressed === 1) return fail('suppressed');
  if (reply.files.reduce((sum, f) => sum + f.size, 0) > MAX_FILES_BYTES) return fail('too_large');

  const attachments: EmailAttachment[] = [];
  for (const file of reply.files) {
    const stored = await env.ATTACHMENTS.get(file.storageKey);
    if (!stored) return fail('unavailable');
    attachments.push({ filename: file.filename, contentType: file.contentType, content: new Uint8Array(await stored.arrayBuffer()) });
  }

  // Quoted only when its sender was proven and is the contact (ADR-0030). A member's trust does not count: it moves an
  // unproven email out of Spam, but a forged one must never be quoted to the real customer under their name. Nor does
  // someone else in the thread, who could otherwise put words above the customer's name.
  const last = reply.lastCustomerJson ? (JSON.parse(reply.lastCustomerJson) as { content: string; at: number; proven: number | boolean | null; from?: string | null }) : null;
  const quotable = last && last.content.trim() && (last.proven === true || last.proven === 1) && !last.from;
  const showAgentNames = (reply.websiteSettingsJson ? (JSON.parse(reply.websiteSettingsJson) as { showAgentNames?: boolean }) : {}).showAgentNames === true;
  const thread = (JSON.parse(reply.threadJson) as string[]).flatMap((id) => (normalMessageId(id) ? [bracketed(normalMessageId(id)!)] : []));
  const base = inboxBase(env);
  const choices = parseFlowChoices(reply.choicesJson);

  const result = await deliverOnce(db, email, {
    workspaceId,
    dedupeKey: `email-channel:${messageId}:${round}`,
    template: 'email_channel_reply',
    to,
    message: () => ({
      to,
      from: { name: reply.workspaceName, email: systemFrom(env, installation.publicBaseUrl) },
      // An answer comes back to the website's address, and finds this conversation by its In-Reply-To.
      ...(base && reply.inboxCode ? { replyTo: inboxAddress(base, reply.inboxCode) } : {}),
      subject: channelReplySubject(reply.subject, reply.workspaceName),
      headers: {
        ...(thread.length ? { 'In-Reply-To': thread[0]!, References: [...thread].reverse().join(' ') } : {}),
        // Asks mail servers not to answer with an out-of-office reply.
        'X-Auto-Response-Suppress': 'OOF, AutoReply',
      },
      ...(attachments.length ? { attachments } : {}),
      ...channelReplyEmail({
        senderName: reply.fromAssistant === 1 || showAgentNames ? reply.senderName : null,
        teamName: reply.workspaceName,
        fromAssistant: reply.fromAssistant === 1,
        // A flow's question (ADR-0042 step 3): numbered choices, answered by number or words.
        content: choices ? numberedChoices(reply.content, choices, reply.language) : reply.content,
        language: reply.language,
        quote: quotable && last ? { name: reply.contactName, address: to, at: last.at, content: last.content } : null,
      }),
    }),
  });
  if (result.outcome === 'suppressed') return fail('suppressed');
  // Claimed by an earlier run that may have sent it: a missed email is better than a duplicate.
  const sentId = result.outcome === 'sent' ? normalMessageId(result.messageId) : null;
  await settle(env, workspaceId, messageId, { sent: true, messageId: sentId, messageIdHash: sentId ? await messageIdHash(sentId) : null });
  log.info('email_channel_reply_sent', { jobType: job.type });
}

/** The queue gave up: the reply says it was not sent, and can be tried again. Safe to repeat. */
export async function giveUpEmailChannelReply(job: JobEnvelope, env: Env): Promise<void> {
  if (!job.workspaceId) return;
  await settle(env, job.workspaceId, (job.payload as ReplyPayload).messageId, { sent: false, error: 'unavailable' });
}

export const EMAIL_CHANNEL_REPLY_HANDLERS = {
  [EMAIL_CHANNEL_REPLY_JOB]: (job: JobEnvelope, env: Env, deps: { email: EmailProvider }) => sendReply(job, env, deps.email),
};
