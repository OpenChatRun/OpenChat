/**
 * After a commit: tell the Durable Objects. Fast from waitUntil, and swept by cron if the isolate dies, so
 * everything here may run twice. Sockets are a hint: a lost publish costs a client some catch-up through REST,
 * and never loses a message. See docs/architecture/background-jobs.md.
 */
import { toMessage } from '@openchat/core';
import {
  MESSENGER_SEND_TOPIC,
  TELEGRAM_SEND_TOPIC,
  WHATSAPP_SEND_TOPIC,
  EMAIL_CHANNEL_SEND_TOPIC,
  conversationForDispatch,
  deleteUnclaimedAttachments,
  staleAttachments,
  markOutboxDispatched,
  messageForDispatch,
  openDatabase,
  pendingOutboxFor,
  SOURCE_CHANGED_TOPIC,
  VECTORS_REMOVED_TOPIC,
  LEARNED_CHANGED_TOPIC,
  HELP_DRAFT_TOPIC,
  CONVERSATION_RATED_TOPIC,
  CONTACT_MERGED_TOPIC,
  SESSION_ENDED_TOPIC,
  overShareOf,
  HELP_ASSISTANT_SYNC_TOPIC,
  HELP_DRAFT_LIMITS,
  stopStaleHelpDraftRuns,
  purgeDispatchedOutbox,
  recordOutboxFailure,
  staleOutbox,
  type Database,
  type OutboxRow,
} from '@openchat/database';
import { hubName, roomName, type DomainEvent } from '@openchat/realtime';
import { createLogger, toIso } from '@openchat/shared';
import type { Context } from 'hono';
import type { AppEnv } from './context';
import type { Env } from './env';
import { queueSlackSync } from './slack';
import { queueAutomation } from './automation';
import { queueTargets, sweepTargets } from './targets';
import { flowTakesMessage, sweepFlows } from './flows';
import { sweepFollowUps } from './email/follow-ups';
import { sweepReplyEmails } from './email/replies';
import { sweepRetention } from './retention';
import { sweepStorage } from './storage';
import { pushJobsFor } from './push/fanout';
import { indexJob, refreshAssistantPages, removeVectors } from './assistant/jobs';
import { learnedIndexJob, queueAssistantLearning } from './assistant/learning';
import { syncHelpArticles } from './assistant/help-articles';
import { queueAssistantReply } from './assistant/reply';
import { queueTranslation } from './translation';
import { deleteHelpDraftFiles, helpDraftJob } from './help/drafting';
import { sendJob } from './whatsapp';
import { messengerSendJob } from './messenger';
import { telegramSendJob } from './telegram';
import { emailChannelReplyJob } from './email/channel-replies';
import { isLocalHost } from './app-headers';
import { assignConversation } from './auto-assign';
import { queueContactWebhooks, queueWebhooks } from './webhooks';

const SWEEP_AGE_MS = 60_000;
const SWEEP_LIMIT = 200;
const PURGE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PURGE_LIMIT = 1000;
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const ORPHAN_LIMIT = 200;

async function conversationEvent(db: Database, row: OutboxRow, kind: 'conversation.created' | 'conversation.updated'): Promise<{ event: DomainEvent; learnDue: boolean; lastMessageSeq: number; spam: boolean } | null> {
  const c = await conversationForDispatch(db, row.workspaceId, row.aggregateId);
  if (!c) return null;
  const event: DomainEvent = {
    v: 1,
    kind,
    workspaceId: row.workspaceId,
    conversation: {
      id: c.id,
      version: c.version,
      status: c.status,
      priority: c.priority,
      assignedMemberId: c.assignedMemberId,
      teamId: c.teamId,
      lastMessageSeq: c.lastMessageSeq,
      ...(c.lastMessageAt === null ? {} : { lastMessageAt: toIso(c.lastMessageAt) }),
      tags: JSON.parse(c.tagsJson) as { id: string; name: string }[],
      assistantState: c.assistantState,
      updatedAt: toIso(c.updatedAt),
    },
  };
  return { event, learnDue: c.assistantLearnDue === 1, lastMessageSeq: c.lastMessageSeq, spam: c.spam === 1 };
}

async function dispatchRow(env: Env, db: Database, row: OutboxRow): Promise<void> {
  const hub = env.WORKSPACE_HUB.getByName(hubName(row.workspaceId));
  switch (row.topic) {
    case 'message.created': {
      const message = await messageForDispatch(db, row.workspaceId, row.aggregateId);
      // Gone since, such as by erasure. Nothing is left to announce.
      if (!message) return;
      const event: DomainEvent = {
        v: 1,
        kind: 'message.created',
        workspaceId: row.workspaceId,
        message: toMessage(message),
        ...(message.conversationVersion === null ? {} : { conversationVersion: message.conversationVersion }),
      };
      const room = env.CONVERSATION_ROOM.getByName(roomName(row.workspaceId, message.conversationId));
      await Promise.all([hub.publish(event), room.publishDomainEvent(event, { showAgentNames: message.showAgentNames })]);
      const shown = toMessage(message);
      // The assistant handed over: a person is needed now (ADR-0031). Before the push, so it reaches the one chosen.
      if (message.assistantKind === 'handover' && !message.spam) await autoAssign(env, db, row.workspaceId, message.conversationId, 'handover');
      // Spam (ADR-0030) is in the inbox's Spam view only: no push but to a colleague a note mentions (ADR-0044), no assistant, no translation. A member's reply there is still sent.
      if (message.spam) {
        if (shown.mentions?.notified.length) await pushJobsFor(env, row);
        if (message.channel === 'email' && shown.email?.delivery === 'sending') await env.EMAIL_QUEUE.send(emailChannelReplyJob(row.workspaceId, message.id, 'first'));
        return;
      }
      await pushJobsFor(env, row);
      // A customer waiting, or a reply that ends their wait, moves the response-time clocks (ADR-0041). Notes do not.
      if (shown.visibility === 'public') await queueTargets(env, db, row.workspaceId, message.conversationId, row.id);
      await queueWebhooks(env, db, row, { conversationId: message.conversationId, type: 'message.created', internal: shown.visibility === 'internal' });
      // Into the website's Slack channel, if it has one (ADR-0039). Notes too: Slack is the team's, not the customer's.
      await queueSlackSync(env, db, row, message.conversationId);
      // A reaction on Messenger or Instagram is not a question, nor is a message unsent on Instagram: the assistant leaves them.
      // On Telegram (ADR-0036) neither is a reaction, nor Start, which carries no words.
      const notAQuestion = shown.messenger?.unsupported === 'reaction' || shown.messenger?.unsupported === 'unsent' || shown.telegram?.reaction === true || shown.telegram?.started === true;
      // A widget visitor past their share of the AI today (see abuse-limits.md) is handed over, and not translated by itself.
      const overShare = overShareOf(row.payloadJson);
      // An email nothing proves the customer wrote is for the team only: no flow, assistant or rule acts on it.
      const fromCustomer = isCustomersEmail(message.channel, shown.email);
      // A chatbot flow running in the conversation has the customer's message (ADR-0042): no assistant, no rules for it.
      const toFlow = fromCustomer && message.senderType === 'visitor' && shown.visibility === 'public' && (await flowTakesMessage(env, db, row.workspaceId, message.conversationId, message.id));
      if (!toFlow && !notAQuestion && fromCustomer) await queueAssistantReply(env, row, message.senderType, overShare.assistant === true);
      // A reply on WhatsApp, Messenger or Instagram goes to the customer by a job (ADR-0026 to 0028). It checks the message, so a repeat sends nothing twice.
      if (message.channel === 'whatsapp' && shown.whatsapp?.delivery === 'sending') await env.JOBS_QUEUE.send(sendJob(row.workspaceId, message.id, 'first'));
      if ((message.channel === 'messenger' || message.channel === 'instagram') && shown.messenger?.delivery === 'sending') await env.JOBS_QUEUE.send(messengerSendJob(row.workspaceId, message.id, 'first'));
      if (message.channel === 'telegram' && shown.telegram?.delivery === 'sending') await env.JOBS_QUEUE.send(telegramSendJob(row.workspaceId, message.id, 'first'));
      // An email conversation's reply goes by email (ADR-0030), keyed by the message, so a repeat sends nothing twice.
      if (message.channel === 'email' && shown.email?.delivery === 'sending') await env.EMAIL_QUEUE.send(emailChannelReplyJob(row.workspaceId, message.id, 'first'));
      if (!overShare.translation) await queueTranslation(env, row, message);
      // The customer's own words start automation rules (ADR-0040); a reaction, an unsent message or Start carries none.
      if (message.senderType === 'visitor' && !notAQuestion && !toFlow && fromCustomer) await queueAutomation(env, db, row.workspaceId, { trigger: 'customer_message', conversationId: message.conversationId, messageId: message.id });
      return;
    }
    case 'conversation.created':
    case 'conversation.updated': {
      const found = await conversationEvent(db, row, row.topic);
      if (!found) return;
      const { event, learnDue, lastMessageSeq, spam } = found;
      const room = env.CONVERSATION_ROOM.getByName(roomName(row.workspaceId, row.aggregateId));
      await Promise.all([hub.publish(event), room.publishDomainEvent(event)]);
      // Its status, team, priority or spam may have moved its response-time clocks (ADR-0041); marked as spam, they stop.
      await queueTargets(env, db, row.workspaceId, row.aggregateId, row.id);
      if (spam) return;
      // A new conversation of a team that assigns automatically (ADR-0031). Its first message is dispatched after
      // this row, so the new-conversation push goes to the member chosen, or to everyone when nobody was.
      if (row.topic === 'conversation.created') await autoAssign(env, db, row.workspaceId, row.aggregateId, 'start');
      // Rules for a new conversation (ADR-0040), after routing chose its team and automatic assignment had its turn.
      if (row.topic === 'conversation.created') await queueAutomation(env, db, row.workspaceId, { trigger: 'conversation_started', conversationId: row.aggregateId });
      await pushJobsFor(env, row);
      await queueWebhooks(env, db, row, { conversationId: row.aggregateId, type: row.topic });
      // Its message in Slack, or a line in its thread for a new assignee or status (ADR-0039).
      await queueSlackSync(env, db, row, row.aggregateId, { posted: row.topic === 'conversation.updated' });
      // Resolved, on a website whose assistant learns (ADR-0022 step 3). The job checks again when it runs.
      if (learnDue) await queueAssistantLearning(env, row, lastMessageSeq);
      return;
    }
    case CONVERSATION_RATED_TOPIC:
      // Only webhooks hear of a rating (ADR-0033); members' clients read it when they open the conversation.
      await queueWebhooks(env, db, row, { conversationId: row.aggregateId, type: 'conversation.updated' });
      return;
    case CONTACT_MERGED_TOPIC:
      // Only webhooks hear of a merge (ADR-0037). Members' clients read the moved conversations, whose versions moved.
      await queueContactWebhooks(env, db, row);
      return;
    case 'member.access_changed':
      // The member reconnects with fresh permissions, or fails to.
      await hub.revokeMember(row.aggregateId);
      await pushJobsFor(env, row);
      return;
    case SESSION_ENDED_TOPIC:
      // Signed out: the sockets that session opened close. Its tickets are refused already, since the session has ended.
      await hub.closeSession((JSON.parse(row.payloadJson) as { sessionId: string }).sessionId);
      return;
    case 'push.subscription_removed':
      await pushJobsFor(env, row);
      return;
    case 'contact.erased':
    case 'conversations.expired':
      // The rows went with the erasure, or the retention sweep. Their files are named under each conversation, so a repeat finds fewer.
      for (const conversationId of (JSON.parse(row.payloadJson) as { conversationIds: string[] }).conversationIds) {
        await deleteStoredFiles(env, `w/${row.workspaceId}/c/${conversationId}/`);
      }
      return;
    case MESSENGER_SEND_TOPIC:
      await env.JOBS_QUEUE.send(messengerSendJob(row.workspaceId, row.aggregateId, row.id));
      return;
    case TELEGRAM_SEND_TOPIC:
      await env.JOBS_QUEUE.send(telegramSendJob(row.workspaceId, row.aggregateId, row.id));
      return;
    case EMAIL_CHANNEL_SEND_TOPIC:
      await env.EMAIL_QUEUE.send(emailChannelReplyJob(row.workspaceId, row.aggregateId, row.id));
      return;
    case WHATSAPP_SEND_TOPIC:
      // Try again, committed: the outbox row's ID tells this round from others.
      await env.JOBS_QUEUE.send(sendJob(row.workspaceId, row.aggregateId, row.id));
      return;
        case SOURCE_CHANGED_TOPIC:
      // The job checks the generation, so a source changed again since is not read twice.
      await env.JOBS_QUEUE.send(indexJob(row));
      return;
    case LEARNED_CHANGED_TOPIC:
      await env.JOBS_QUEUE.send(learnedIndexJob(row));
      return;
    case HELP_DRAFT_TOPIC:
      // The job looks at the run's status, so a second send reads nothing twice once it has an outline.
      await env.JOBS_QUEUE.send(helpDraftJob(row.workspaceId, row.aggregateId));
      return;
    case HELP_ASSISTANT_SYNC_TOPIC:
      // The articles' versions say what is behind, so a repeat sends the same jobs.
      await syncHelpArticles(env, row);
      return;
    case VECTORS_REMOVED_TOPIC:
      await removeVectors(env, row);
      return;
    default:
      // A newer Worker's row, read by an older one during a deploy. It stays for a Worker that knows it.
      throw new Error('Unknown outbox topic');
  }
}

/** Never fails the row it is called from: a conversation nobody was given waits, and everyone is told about it. */
async function autoAssign(env: Env, db: Database, workspaceId: string, conversationId: string, reason: 'start' | 'handover'): Promise<void> {
  await assignConversation(env, db, workspaceId, conversationId, reason, (rows) => dispatchRows(env, db, rows)).catch((error: unknown) =>
    createLogger({ workspaceId }).warn('auto_assign_failed', { errorName: (error as Error).name }),
  );
}

/** For rows found outside a dispatch, such as an assignment made when a member connects. */
export async function dispatchOutboxRows(env: Env, rows: OutboxRow[]): Promise<void> {
  await dispatchRows(env, openDatabase(env.DB), rows);
}

async function dispatchRows(env: Env, db: Database, rows: OutboxRow[]): Promise<void> {
  for (const row of rows) {
    try {
      await dispatchRow(env, db, row);
      await markOutboxDispatched(db, row.id);
    } catch (error) {
      createLogger({ workspaceId: row.workspaceId }).warn('outbox_dispatch_failed', { errorName: (error as Error).name });
      await recordOutboxFailure(db, row.id).catch(() => undefined);
    }
  }
}

/** Finds rows by the ID of what was written, so that a replay also finishes a dispatch that died. */
export function dispatchSoon(c: Context<AppEnv>, workspaceId: string, aggregateIds: string[]): void {
  const db = openDatabase(c.env.DB);
  c.executionCtx.waitUntil(
    pendingOutboxFor(db, workspaceId, aggregateIds)
      .then((rows) => dispatchRows(c.env, db, rows))
      .catch((error: unknown) => createLogger({ workspaceId }).warn('outbox_dispatch_failed', { errorName: (error as Error).name })),
  );
}

/**
 * Whether a message is surely the customer's, as far as email goes (ADR-0030): not one whose sender was not proven, nor
 * one from someone else in the thread. Whatever acts by itself on what the customer said, the assistant, flows and
 * rules, leaves the others to the team. A member's trust in the address does not count: anyone can forge it. The same
 * rule is in SQL in the flow repository, for a flow that looks for its answer.
 */
export function isCustomersEmail(channel: string, email: { proven?: boolean; from?: string } | undefined): boolean {
  return channel !== 'email' || (email?.proven === true && email.from === undefined);
}

/** For a job that wrote outbox rows: dispatches them now, rather than at the next sweep. */
export async function dispatchNow(env: Env, workspaceId: string, aggregateIds: string[]): Promise<void> {
  const db = openDatabase(env.DB);
  await dispatchRows(env, db, await pendingOutboxFor(db, workspaceId, aggregateIds));
}

/**
 * A read position is a hint with no outbox row: it is already in D1, a later read supersedes it, and a client
 * that misses one gets the position again from REST when it catches up.
 */
export function publishRead(c: Context<AppEnv>, event: Extract<DomainEvent, { kind: 'conversation.read' }>): void {
  c.executionCtx.waitUntil(
    Promise.all([
      c.env.WORKSPACE_HUB.getByName(hubName(event.workspaceId)).publish(event),
      ...(event.reader.type === 'member' ? [c.env.CONVERSATION_ROOM.getByName(roomName(event.workspaceId, event.conversationId)).publishDomainEvent(event)] : []),
    ]).catch((error: unknown) => createLogger({ workspaceId: event.workspaceId }).warn('read_publish_failed', { errorName: (error as Error).name })),
  );
}

/** R2 lists at most 1,000 keys at a time, and deletes as many in one call. */
async function deleteStoredFiles(env: Env, prefix: string): Promise<void> {
  for (;;) {
    const listed = await env.ATTACHMENTS.list({ prefix, limit: 1000 });
    if (listed.objects.length === 0) return;
    await env.ATTACHMENTS.delete(listed.objects.map((object) => object.key));
    if (!listed.truncated) return;
  }
}

/** Storage first: if the row went first and this died, nothing would ever find the file again. */
async function sweepAttachments(env: Env, db: Database): Promise<void> {
  // Files first, then rows, as before: a failure leaves a row pointing at nothing, which the next sweep clears,
  // rather than a file nothing points at. R2 takes up to 1,000 keys in one call, and the limit is below that.
  const files = await staleAttachments(db, ORPHAN_AGE_MS, ORPHAN_LIMIT);
  if (files.length === 0) return;
  await env.ATTACHMENTS.delete(files.map((file) => file.storageKey));
  await deleteUnclaimedAttachments(db, files.map((file) => file.id));
}

export async function sweepOutbox(env: Env, scheduledTime: number): Promise<void> {
  const db = openDatabase(env.DB);
  await dispatchRows(env, db, await staleOutbox(db, SWEEP_AGE_MS, SWEEP_LIMIT));
  await sweepFollowUps(env, db);
  await sweepReplyEmails(env, db);
  await sweepTargets(env, db);
  await sweepFlows(env, db);
  if (new Date(scheduledTime).getUTCMinutes() === 0) {
    await purgeDispatchedOutbox(db, PURGE_AGE_MS, PURGE_LIMIT);
    await sweepAttachments(env, db);
    await sweepRetention(db);
    // After retention, so that nothing is moved to a file in the hour it is deleted (ADR-0049).
    await sweepStorage(env, db, scheduledTime);
    // Draft with AI runs that stopped moving: failed, and their files removed (ADR-0023).
    for (const run of await stopStaleHelpDraftRuns(db, HELP_DRAFT_LIMITS.openMs, ORPHAN_LIMIT)) await deleteHelpDraftFiles(env, run.id);
    const refreshed = await refreshAssistantPages(env, db);
    for (const source of refreshed) await dispatchNow(env, source.workspaceId, [source.id]);
  }
}

export function socketUrl(c: Context<AppEnv>, ticket: string): string {
  const url = new URL(c.req.url);
  return `${url.protocol === 'http:' && isLocalHost(url.hostname) ? 'ws:' : 'wss:'}//${url.host}/api/v1/realtime/connect?ticket=${encodeURIComponent(ticket)}`;
}
