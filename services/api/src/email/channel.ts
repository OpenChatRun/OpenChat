/**
 * Email forwarded from a website's support address (ADR-0030). As for answers to reply emails (inbound.ts), the
 * handler does as little as it can while the sending server waits: it knows the address, refuses what it will not
 * take, and stores the rest for a job, which reads the email and writes the message.
 */
import {
  answerText,
  emailDomain,
  emailSubject,
  firstAuthenticationResults,
  fitMessage,
  gmailConfirmLink,
  gmailConfirmationIsFor,
  headerAddress,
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
  emailChannelLimitNotice,
  emailCustomer,
  emailMessageExists,
  emailThreadConversation,
  findEmailChannel,
  markEmailReceived,
  openDatabase,
  receiveChannelEmail,
  saveGmailConfirmation,
} from '@openchat/database';
import type { EmailProvider } from '@openchat/email';
import { createLogger, escapeHtml, newId, readAbuseLimits, type JobEnvelope } from '@openchat/shared';
import PostalMime, { type Email } from 'postal-mime';
import { limiterFor } from '../context';
import type { Env } from '../env';
import { INBOUND_PREFIX, keepEmailFiles, MAX_INBOUND_BYTES, type IncomingEmail } from './inbound';

export const EMAIL_CHANNEL_JOB = 'email.channel';
export const EMAIL_CHANNEL_LIMIT_JOB = 'email.channel_limit';

/**
 * A website takes this many emails a day, and one sender this many an hour and a day, so that a flood cannot fill the
 * inbox, nor one sender use up the website's day.
 * Email whose sender Cloudflare did not prove has an allowance of its own, so that forged senders cannot use up the
 * one real customers need. One proven domain also has a daily limit, since a domain's owner can send from any
 * number of addresses; shared mail services such as Gmail are limited by address only.
 */
const WEBSITE_LIMIT = { limit: 500, windowSeconds: 24 * 60 * 60 };
const UNPROVEN_LIMIT = { limit: 100, windowSeconds: 24 * 60 * 60 };
const SENDER_LIMIT = { limit: 30, windowSeconds: 60 * 60 };
const SENDER_DAY_LIMIT = { limit: 100, windowSeconds: 24 * 60 * 60 };
const DOMAIN_LIMIT = { limit: 100, windowSeconds: 24 * 60 * 60 };

/** Mail services that many people share: their customers are limited by address only, not by domain. */
const SHARED_MAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'zoho.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'naver.com']);

/**
 * The domain a proven sender's limit is counted under: about its registrable domain, without the public suffix list,
 * so that one owner's subdomains count as one. Null for a shared mail service.
 */
export function senderDomainKey(address: string): string | null {
  const labels = emailDomain(address).split('.').filter(Boolean);
  const short = labels.length >= 3 && /^(co|com|org|net|ac|gov|edu|ne|or|go)$/.test(labels[labels.length - 2]!);
  const key = labels.slice(short ? -3 : -2).join('.');
  return key && !SHARED_MAIL_DOMAINS.has(key) ? key : null;
}
const MAX_CC = 20;

/** Where this installation receives forwarded email, or null: then no website can turn email on. */
export const inboxBase = (env: Pick<Env, 'INBOX_EMAIL_ADDRESS'>): InboxBase | null => parseInboxBase(env.INBOX_EMAIL_ADDRESS);

interface ChannelPayload {
  key: string;
  channelId: string;
}

/** True when the address is the inbox's, so that the handler took the email. */
export function isInboxAddress(env: Env, to: string): boolean {
  const base = inboxBase(env);
  return base !== null && to.trim().toLowerCase().startsWith(`${base.name}+`) && to.trim().toLowerCase().endsWith(`@${base.domain}`);
}

/** The sender, as the parser reads it: '' when the header does not name one address without doubt. */
const senderOf = (email: Email) => email.from?.address?.trim().toLowerCase() ?? '';

/**
 * False when the job would find no sender, and so drop an email its sender believes was delivered. Only the header
 * section is parsed. One over 64 KiB, or that the parser refuses, is left to the job.
 */
async function hasReadableSender(raw: ArrayBuffer): Promise<boolean> {
  const end = new TextDecoder('latin1').decode(raw.slice(0, 64 * 1024)).search(/\r?\n\r?\n/);
  if (end < 0) return true;
  try {
    return senderOf(await PostalMime.parse(raw.slice(0, end))) !== '';
  } catch {
    return true;
  }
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
  const raw = await new Response(message.raw).arrayBuffer();
  if (!(await hasReadableSender(raw))) {
    log.info('email_channel_no_sender_refused', { workspaceId: channel.workspaceId });
    return message.setReject('The From address could not be read');
  }
  const proven = isProvenSender(firstAuthenticationResults(new Uint8Array(raw)), from);
  const limiter = limiterFor(env);
  const sender = await messageIdHash(from);
  const tooMany = (event: string) => {
    log.warn(event, { workspaceId: channel.workspaceId });
    return message.setReject('Too many messages. Try again later');
  };
  if (!proven) {
    // Anyone can write any address here, so these are counted apart: they must not use up what its real owner may send.
    if (!(await limiter.consume(`email-channel-unproven:${channel.id}`, UNPROVEN_LIMIT.limit, UNPROVEN_LIMIT.windowSeconds)).allowed) return tooMany('email_channel_unproven_limited');
    if (!(await limiter.consume(`email-sender-unproven:${channel.id}:${sender}`, SENDER_LIMIT.limit, SENDER_LIMIT.windowSeconds)).allowed) return tooMany('email_channel_sender_limited');
  } else {
    // The sender's own limits come first, so that what is refused for them does not use up the website's day.
    if (!(await limiter.consume(`email-sender:${channel.id}:${sender}`, SENDER_LIMIT.limit, SENDER_LIMIT.windowSeconds)).allowed) return tooMany('email_channel_sender_limited');
    if (!(await limiter.consume(`email-sender-day:${channel.id}:${sender}`, SENDER_DAY_LIMIT.limit, SENDER_DAY_LIMIT.windowSeconds)).allowed) return tooMany('email_channel_sender_limited');
    const domain = senderDomainKey(from);
    if (domain !== null && !(await limiter.consume(`email-domain:${channel.id}:${await messageIdHash(domain)}`, DOMAIN_LIMIT.limit, DOMAIN_LIMIT.windowSeconds)).allowed) return tooMany('email_channel_sender_limited');
    if (!(await limiter.consume(`email-channel:${channel.id}`, WEBSITE_LIMIT.limit, WEBSITE_LIMIT.windowSeconds)).allowed) {
      // The supervisors are told once a day, not for each email refused.
      if ((await limiter.consume(`email-channel-notice:${channel.id}`, 1, WEBSITE_LIMIT.windowSeconds)).allowed) {
        const day = new Date().toISOString().slice(0, 10);
        const notice: JobEnvelope<{ channelId: string; day: string }> = { v: 1, type: EMAIL_CHANNEL_LIMIT_JOB, id: newId('job'), idempotencyKey: `${EMAIL_CHANNEL_LIMIT_JOB}:${channel.id}:${day}`, workspaceId: channel.workspaceId, occurredAt: new Date().toISOString(), payload: { channelId: channel.id, day } };
        await env.JOBS_QUEUE.send(notice);
      }
      return tooMany('email_channel_rate_limited');
    }
  }
  const key = `${INBOUND_PREFIX}${newId('job')}`;
  await env.ATTACHMENTS.put(key, raw);
  const job: JobEnvelope<ChannelPayload> = { v: 1, type: EMAIL_CHANNEL_JOB, id: newId('job'), idempotencyKey: `${EMAIL_CHANNEL_JOB}:${key}`, workspaceId: channel.workspaceId, occurredAt: new Date().toISOString(), payload: { key, channelId: channel.id } };
  await env.JOBS_QUEUE.send(job);
  log.info('email_channel_accepted', { workspaceId: channel.workspaceId });
}

export interface LimitNoticeDeps {
  db: ReturnType<typeof openDatabase>;
  email: EmailProvider;
  publicBaseUrl: string;
  installationName: string;
  fromEmail: string;
}

/**
 * Tells the workspace's supervisors that a website's address took its 500 emails for the day, and that more are
 * refused until the next day. One email each, once a day: the provider's idempotency key holds that on a retry.
 */
export async function sendChannelLimitNotice(deps: LimitNoticeDeps, payload: { channelId: string; day: string }): Promise<void> {
  const notice = await emailChannelLimitNotice(deps.db, payload.channelId);
  if (!notice) return;
  const dashboard = `${deps.publicBaseUrl.replace(/\/+$/, '')}/`;
  const what = `The email address for ${notice.websiteName}, in ${notice.workspaceName}, received ${WEBSITE_LIMIT.limit} emails today, the most it takes in a day.`;
  const after = `Until tomorrow, email sent to it is refused, and the sender's mail server tells them it was not delivered. Nothing that arrived before is lost.`;
  const why = `If this was not a flood of spam, your customers may need another way to reach you today, such as the chat on your website.`;
  for (const to of notice.recipients) {
    await deps.email.send({
      to: to.email,
      from: { name: deps.installationName, email: deps.fromEmail },
      subject: `Email to ${notice.websiteName} is paused until tomorrow`,
      text: `${what}\n\n${after}\n\n${why}\n\n${dashboard}`,
      html: `<p>Hello ${escapeHtml(to.name)},</p><p>${escapeHtml(what)}</p><p>${escapeHtml(after)}</p><p>${escapeHtml(why)}</p><p><a href="${escapeHtml(dashboard)}">${escapeHtml(dashboard)}</a></p>`,
      idempotencyKey: `email-channel-limit:${payload.channelId}:${payload.day}:${to.userId}`,
    });
  }
  createLogger({ workspaceId: notice.workspaceId }).info('email_channel_limit_notice_sent', { count: notice.recipients.length });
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
  const sender = senderOf(email);
  if (!sender) return done('email_channel_no_sender_dropped');
  const proven = isProvenSender(authResults(email), sender);

  if (isGmailConfirmation(sender)) {
    const link = proven && gmailConfirmationIsFor(email.subject, channel.supportAddress) ? gmailConfirmLink(`${email.text ?? ''}\n${email.html ?? ''}`) : null;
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
  // Sent again with the same Message-ID: nothing is stored, so its files cannot replace the first email's.
  if (await emailMessageExists(db, w, conversationId, clientMessageId)) return done('email_channel_replayed');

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
  if (result.outcome === 'refused' || result.outcome === 'blocked') {
    await Promise.all(files.map((file) => env.ATTACHMENTS.delete(file.storageKey)));
    return done(result.outcome === 'blocked' ? 'email_channel_blocked_dropped' : 'email_channel_refused');
  }
  // By the message's ID, which its outbox row is filed under, and the conversation's for a new one; on a second run too.
  await dispatch(w, [result.messageId, result.conversationId]);
  await done(result.outcome === 'created' ? (result.conversationCreated ? 'email_channel_conversation_started' : 'email_channel_stored') : 'email_channel_replayed', files.length);
}
