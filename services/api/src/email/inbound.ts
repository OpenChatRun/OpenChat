/**
 * A visitor's answer to a reply email, back into its conversation (ADR-0029). The `email` handler does as little as it
 * can while the sending server waits: it knows the address, refuses what it will not take, and stores the rest for a
 * job. The job reads the email and writes the message. See docs/architecture/background-jobs.md.
 */
import { answerText, ATTACHMENT_HEAD_BYTES, emailAnswerFile, fitMessage, htmlToText, isAutomaticEmail, parseReplyBase, replyTokenFrom, replyTokenHash } from '@openchat/core';
import { attachmentKey, emailAnswerContext, emailMessageExists, openDatabase, receiveEmailAnswer, replyAddressTarget, type EmailAnswerFile } from '@openchat/database';
import { createLogger, deterministicId, newId, readAbuseLimits, type JobEnvelope } from '@openchat/shared';
import PostalMime, { type Email } from 'postal-mime';
import { limiterFor } from '../context';
import type { Env } from '../env';
import { handleChannelEmail, isInboxAddress } from './channel';

export const EMAIL_INBOUND_JOB = 'email.inbound';

/** Larger than this is refused. A message's files are the widget's kinds, which are rarely this large. */
export const MAX_INBOUND_BYTES = 10 * 1024 * 1024;
/** A token takes this many emails an hour. */
const TOKEN_LIMIT = { limit: 30, windowSeconds: 60 * 60 };
const MAX_FILES = 5;
/** An inline picture smaller than this is a signature's logo, not something the visitor meant to send. */
const INLINE_MIN_BYTES = 20 * 1024;
/** Stored emails wait for their job under this prefix, which a lifecycle rule empties after 7 days. */
export const INBOUND_PREFIX = 'email-in/';

/** Where this installation receives answers, or null: then reply emails carry no Reply-To and no email is taken. */
export const replyBase = (env: Pick<Env, 'REPLY_EMAIL_ADDRESS'>) => parseReplyBase(env.REPLY_EMAIL_ADDRESS);

interface InboundPayload {
  key: string;
  tokenHash: string;
}

/** What the handler needs of Cloudflare's ForwardableEmailMessage, so that a test can stand in for it. */
export interface IncomingEmail {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

/**
 * Refuses, drops, or stores and queues. It returns only after both of those, so an accepted email is not lost: if
 * either throws, the sending server is told to try again.
 */
export async function handleEmail(message: IncomingEmail, env: Env): Promise<void> {
  // Email forwarded from a website's support address (ADR-0030) has a handler of its own.
  if (isInboxAddress(env, message.to)) return handleChannelEmail(message, env);
  const log = createLogger({});
  const base = replyBase(env);
  const token = base ? replyTokenFrom(message.to, base) : null;
  if (!token) return message.setReject('Address not in use');
  const tokenHash = await replyTokenHash(token);
  const target = await replyAddressTarget(openDatabase(env.DB), tokenHash);
  // The same words as for an address never made, so that nothing is learnt by trying.
  if (!target) return message.setReject('Address not in use');
  if (isAutomaticEmail(message.from, (name) => message.headers.get(name))) {
    log.info('email_inbound_automatic_dropped', { workspaceId: target.workspaceId });
    return;
  }
  if (message.rawSize > MAX_INBOUND_BYTES) return message.setReject('Message too large');
  if (!(await limiterFor(env).consume(`email-in:${tokenHash}`, TOKEN_LIMIT.limit, TOKEN_LIMIT.windowSeconds)).allowed) {
    log.warn('email_inbound_rate_limited', { workspaceId: target.workspaceId });
    return message.setReject('Too many messages. Try again later');
  }
  const key = `${INBOUND_PREFIX}${newId('job')}`;
  await env.ATTACHMENTS.put(key, await new Response(message.raw).arrayBuffer());
  const job: JobEnvelope<InboundPayload> = { v: 1, type: EMAIL_INBOUND_JOB, id: newId('job'), idempotencyKey: `${EMAIL_INBOUND_JOB}:${key}`, workspaceId: target.workspaceId, occurredAt: new Date().toISOString(), payload: { key, tokenHash } };
  await env.JOBS_QUEUE.send(job);
  log.info('email_inbound_accepted', { workspaceId: target.workspaceId });
}

/**
 * An email's attachments, stored in R2 under the conversation, as the widget's files are: its kinds and sizes, five
 * at most. A small picture inside the email is taken for a signature's logo and dropped. Each file's ID comes from the
 * message's client ID, its place and its bytes, so a job that runs twice stores each once.
 */
export async function keepEmailFiles(env: Env, email: Email, at: { workspaceId: string; conversationId: string; clientMessageId: string }): Promise<{ files: EmailAnswerFile[]; filesNotKept: number }> {
  const files: EmailAnswerFile[] = [];
  let filesNotKept = 0;
  for (const [index, part] of email.attachments.entries()) {
    const bytes = typeof part.content === 'string' ? new TextEncoder().encode(part.content) : new Uint8Array(part.content);
    if (part.disposition !== 'attachment' && bytes.byteLength < INLINE_MIN_BYTES) continue;
    const file = bytes.byteLength > 0 && files.length < MAX_FILES ? emailAnswerFile(part.mimeType, part.filename ?? 'file', bytes.subarray(0, ATTACHMENT_HEAD_BYTES)) : null;
    if (!file) {
      filesNotKept += 1;
      continue;
    }
    // The file's bytes are part of its ID, so a key only ever holds those bytes: two emails with one Message-ID, run at
    // once, cannot leave one email's row naming the other's file.
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const id = await deterministicId('attachment', `email|${at.clientMessageId}|${index}|${digest}`);
    const storageKey = attachmentKey(at.workspaceId, at.conversationId, id);
    await env.ATTACHMENTS.put(storageKey, bytes, { httpMetadata: { contentType: file.contentType } });
    files.push({ id, storageKey, ...file, size: bytes.byteLength });
  }
  return { files, filesNotKept };
}

const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Reads the stored email and writes it as the visitor's message. Safe to run twice: the message's client ID comes
 * from the token and the email's Message-ID, and each file's ID from that and its place. The stored email is deleted
 * last, so a job that fails finds it again.
 */
export async function runEmailInboundJob(job: JobEnvelope, env: Env, dispatch: (workspaceId: string, aggregateIds: string[]) => Promise<void>): Promise<void> {
  const { key, tokenHash } = job.payload as InboundPayload;
  if (!key.startsWith(INBOUND_PREFIX)) return;
  const stored = await env.ATTACHMENTS.get(key);
  if (!stored) return;
  const db = openDatabase(env.DB);
  const log = createLogger(job.workspaceId ? { workspaceId: job.workspaceId } : {});
  const done = async (event: string, count?: number) => {
    await env.ATTACHMENTS.delete(key);
    log.info(event, { jobType: job.type, ...(count === undefined ? {} : { count }) });
  };

  const target = await replyAddressTarget(db, tokenHash);
  const context = target ? await emailAnswerContext(db, target) : null;
  if (!target || !context) return done('email_inbound_conversation_gone');

  const email = await PostalMime.parse(await stored.arrayBuffer());
  const clientMessageId = `email:${(await hex(`${tokenHash}|${email.messageId ?? key}`)).slice(0, 40)}`;

  // Sent again with the same Message-ID: nothing is stored, so its files cannot replace the first email's.
  if (await emailMessageExists(db, target.workspaceId, target.conversationId, clientMessageId)) return done('email_inbound_replayed');

  const { files, filesNotKept } = await keepEmailFiles(env, email, { workspaceId: target.workspaceId, conversationId: target.conversationId, clientMessageId });

  const content = fitMessage(answerText(email.text?.trim() ? email.text : htmlToText(email.html ?? '')), readAbuseLimits(env).messageMaxChars);
  if (!content && files.length === 0 && filesNotKept === 0) return done('email_inbound_empty_dropped');

  const sender = email.from?.address?.trim().toLowerCase() ?? '';
  const otherSender = sender && sender !== context.contactEmail?.toLowerCase() ? sender.slice(0, 320) : null;
  const result = await receiveEmailAnswer(db, target, context, { clientMessageId, content, otherSender, filesNotKept, files });
  if (result.outcome === 'gone' || result.outcome === 'blocked') {
    // The conversation went while this ran, as by erasure, or the team blocked them (ADR-0045). Its files go too.
    await Promise.all(files.map((file) => env.ATTACHMENTS.delete(file.storageKey)));
    return done(result.outcome === 'blocked' ? 'email_inbound_blocked_dropped' : 'email_inbound_conversation_gone');
  }
  // By the message's ID, which is what its outbox row is filed under, and on a second run too: that finishes a dispatch that died.
  if (result.messageId) await dispatch(target.workspaceId, [result.messageId, target.conversationId]);
  await done(result.outcome === 'created' ? 'email_inbound_stored' : 'email_inbound_replayed', files.length);
}
