/**
 * Email forwarded from a website's support address (ADR-0030). As for answers to reply emails (inbound.ts), the
 * handler does as little as it can while the sending server waits: it knows the address, refuses what it will not
 * take, and stores the rest for a job, which reads the email and writes the message.
 */
import {
  answerText,
  emailSubject,
  fitMessage,
  gmailConfirmLink,
  htmlToText,
  inboxCodeFrom,
  isAutomaticEmail,
  isGmailConfirmation,
  isProvenSender,
  messageIdHash,
  normalMessageId,
  parseInboxBase,
  referencedMessageIds,
  type InboxBase,
} from '@openchat/core';
import {
  emailChannelById,
  emailConversationContact,
  emailConversationId,
  emailCustomer,
  emailThreadConversation,
  findEmailChannel,
  markEmailReceived,
  openDatabase,
  receiveChannelEmail,
  saveGmailConfirmation,
} from '@openchat/database';
import { createLogger, newId, readAbuseLimits, type JobEnvelope } from '@openchat/shared';
import PostalMime, { type Email } from 'postal-mime';
import { limiterFor } from '../context';
import type { Env } from '../env';
import { INBOUND_PREFIX, keepEmailFiles, MAX_INBOUND_BYTES, type IncomingEmail } from './inbound';

export const EMAIL_CHANNEL_JOB = 'email.channel';

/** A website takes this many emails a day, and one sender this many an hour, so that a flood cannot fill the inbox. */
const WEBSITE_LIMIT = { limit: 500, windowSeconds: 24 * 60 * 60 };
const SENDER_LIMIT = { limit: 30, windowSeconds: 60 * 60 };
const MAX_CC = 20;

/** Where this installation receives forwarded email, or null: then no website can turn email on. */
export const inboxBase = (env: Pick<Env, 'INBOX_EMAIL_ADDRESS'>): InboxBase | null => parseInboxBase(env.INBOX_EMAIL_ADDRESS);

interface ChannelPayload {
  key: string;
  channelId: string;
}

/** The address in a `From` header, lower case, or ''. */
const headerAddress = (value: string | null) => (/<([^<>\s]+@[^<>\s]+)>/.exec(value ?? '')?.[1] ?? /([^\s<>"]+@[^\s<>"]+)/.exec(value ?? '')?.[1] ?? '').toLowerCase();

/** True when the address is the inbox's, so that the handler took the email. */
export function isInboxAddress(env: Env, to: string): boolean {
  const base = inboxBase(env);
  return base !== null && to.trim().toLowerCase().startsWith(`${base.name}+`) && to.trim().toLowerCase().endsWith(`@${base.domain}`);
}

/**
 * Refuses, drops, or stores and queues. It returns only after both of those, so an accepted email is not lost: if
 * either throws, the sending server is told to try again.
 */
export async function handleChannelEmail(message: IncomingEmail, env: Env): Promise<void> {
  const log = createLogger({});
  const base = inboxBase(env);
  const code = base ? inboxCodeFrom(message.to, base) : null;
  const channel = code ? await findEmailChannel(openDatabase(env.DB), code) : null;
  // The same words as for an address never made, so that nothing is learnt by trying.
  if (!channel) return message.setReject('Address not in use');
  const from = headerAddress(message.headers.get('from'));
  // Gmail's forwarding confirmation is let through to the job, which shows its link to the admin.
  if (!isGmailConfirmation(from)) {
    if (isAutomaticEmail(message.from, (name) => message.headers.get(name))) {
      log.info('email_channel_automatic_dropped', { workspaceId: channel.workspaceId });
      return;
    }
    // OpenChat's own email, sent back by a forward or an autoresponder: never a conversation with itself.
    const own = [env.SYSTEM_EMAIL_FROM, env.REPLY_EMAIL_ADDRESS].map((a) => a?.trim().toLowerCase()).filter(Boolean);
    if (!from || own.includes(from)) {
      log.info('email_channel_own_dropped', { workspaceId: channel.workspaceId });
      return;
    }
  }
  if (message.rawSize > MAX_INBOUND_BYTES) return message.setReject('Message too large');
  const limiter = limiterFor(env);
  if (!(await limiter.consume(`email-channel:${channel.id}`, WEBSITE_LIMIT.limit, WEBSITE_LIMIT.windowSeconds)).allowed) {
    log.warn('email_channel_rate_limited', { workspaceId: channel.workspaceId });
    return message.setReject('Too many messages. Try again later');
  }
  if (!(await limiter.consume(`email-sender:${channel.id}:${await messageIdHash(from)}`, SENDER_LIMIT.limit, SENDER_LIMIT.windowSeconds)).allowed) {
    log.warn('email_channel_sender_limited', { workspaceId: channel.workspaceId });
    return message.setReject('Too many messages. Try again later');
  }
  const key = `${INBOUND_PREFIX}${newId('job')}`;
  await env.ATTACHMENTS.put(key, await new Response(message.raw).arrayBuffer());
  const job: JobEnvelope<ChannelPayload> = { v: 1, type: EMAIL_CHANNEL_JOB, id: newId('job'), idempotencyKey: `${EMAIL_CHANNEL_JOB}:${key}`, workspaceId: channel.workspaceId, occurredAt: new Date().toISOString(), payload: { key, channelId: channel.id } };
  await env.JOBS_QUEUE.send(job);
  log.info('email_channel_accepted', { workspaceId: channel.workspaceId });
}

/** The first `Authentication-Results` header, the one Cloudflare's server added on top. */
const authResults = (email: Email) => email.headers.find((h) => h.key.toLowerCase() === 'authentication-results')?.value ?? null;

const hex = async (text: string) => (await messageIdHash(text)).slice(0, 40);

/**
 * Reads the stored email and writes it as the customer's message: in the conversation whose emails it answers, or in a
 * new one. Safe to run twice: the message's client ID, a new conversation's ID and each file's ID come from the
 * email's Message-ID. The stored email is deleted last, so a job that fails finds it again.
 */
export async function runChannelEmailJob(job: JobEnvelope, env: Env, dispatch: (workspaceId: string, aggregateIds: string[]) => Promise<void>): Promise<void> {
  const { key, channelId } = job.payload as ChannelPayload;
  if (!key.startsWith(INBOUND_PREFIX)) return;
  const stored = await env.ATTACHMENTS.get(key);
  if (!stored) return;
  const db = openDatabase(env.DB);
  const log = createLogger(job.workspaceId ? { workspaceId: job.workspaceId } : {});
  const done = async (event: string, count?: number) => {
    await env.ATTACHMENTS.delete(key);
    log.info(event, { jobType: job.type, ...(count === undefined ? {} : { count }) });
  };

  const channel = await emailChannelById(db, channelId);
  if (!channel) return done('email_channel_gone');
  const w = channel.workspaceId;

  const email = await PostalMime.parse(await stored.arrayBuffer());
  const sender = email.from?.address?.trim().toLowerCase() ?? '';
  if (!sender) return done('email_channel_no_sender_dropped');
  const proven = isProvenSender(authResults(email), sender);

  if (isGmailConfirmation(sender)) {
    const link = proven ? gmailConfirmLink(`${email.text ?? ''}\n${email.html ?? ''}`) : null;
    if (link) await saveGmailConfirmation(db, channel.id, link);
    return done(link ? 'email_channel_gmail_confirmation' : 'email_channel_gmail_confirmation_dropped');
  }
  await markEmailReceived(db, channel.id);

  const ownId = normalMessageId(email.messageId);
  const clientMessageId = `email:${await hex(`${channel.id}|${ownId ?? key}`)}`;
  const answers = await Promise.all(referencedMessageIds(email.inReplyTo, email.references).map(messageIdHash));
  const thread = await emailThreadConversation(db, w, channel.websiteId, answers);
  const contact = thread ? await emailConversationContact(db, w, thread) : null;
  const contactId = contact?.contactId ?? (await emailCustomer(db, w, sender, email.from?.name?.trim().slice(0, 100) || null));
  const conversationId = thread ?? (await emailConversationId(w, channel.websiteId, clientMessageId));

  const { files, filesNotKept } = await keepEmailFiles(env, email, { workspaceId: w, conversationId, clientMessageId });
  const raw = email.text?.trim() ? email.text : htmlToText(email.html ?? '');
  // An answer's quote is what OpenChat already shows. A first email's is not, so it is kept.
  const content = fitMessage(thread ? answerText(raw) : raw.trim(), readAbuseLimits(env).messageMaxChars);
  if (!content && files.length === 0 && filesNotKept === 0) {
    await Promise.all(files.map((file) => env.ATTACHMENTS.delete(file.storageKey)));
    return done('email_channel_empty_dropped');
  }

  const cc = (email.cc ?? []).flatMap((a) => (a.address ? [a.address.toLowerCase().slice(0, 320)] : [])).slice(0, MAX_CC);
  const otherSender = contact && sender !== contact.email?.toLowerCase() ? sender.slice(0, 320) : null;
  const result = await receiveChannelEmail(db, {
    workspaceId: w,
    websiteId: channel.websiteId,
    contactId,
    conversationId: thread,
    clientMessageId,
    subject: emailSubject(email.subject),
    content,
    // The Message-ID is kept whole, for the References of replies. The API never shows it.
    metadata: { proven, ...(ownId ? { messageId: ownId } : {}), ...(otherSender ? { from: otherSender } : {}), ...(cc.length ? { cc } : {}), ...(filesNotKept > 0 ? { filesNotKept } : {}) },
    files,
    messageIdHash: ownId ? await messageIdHash(ownId) : null,
    proven,
  });
  if (result.outcome === 'refused') {
    await Promise.all(files.map((file) => env.ATTACHMENTS.delete(file.storageKey)));
    return done('email_channel_refused');
  }
  // By the message's ID, which its outbox row is filed under, and the conversation's for a new one; on a second run too.
  await dispatch(w, [result.messageId, result.conversationId]);
  await done(result.outcome === 'created' ? (result.conversationCreated ? 'email_channel_conversation_started' : 'email_channel_stored') : 'email_channel_replayed', files.length);
}
