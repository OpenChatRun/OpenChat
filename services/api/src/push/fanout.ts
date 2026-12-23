/**
 * From a committed event to the relay, in two queue jobs, so that a relay that is down costs a retry and nothing else.
 * Every step may run twice: the relay drops a repeated notificationId. See docs/architecture/background-jobs.md.
 */
import {
  assistantAnswersIn,
  conversationAssignee,
  deleteMemberSubscriptions,
  getInstallation,
  hasClientMessage,
  opensWithInvite,
  memberStillReachable,
  messageForDispatch,
  openDatabase,
  pushRecipients,
  relayRegistration,
  type OutboxRow,
} from '@openchat/database';
import { toBase64Url, type NotificationEvent } from '@openchat/notification-protocol';
import { newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from '../env';
import { assistantCanReply } from '../assistant/reply';
import { relayConfig, relayRequest, sendNotifications, type NotificationText, type RelayConfig, type UnsealedNotification } from './relay-client';

export const FANOUT_JOB = 'notification.fanout';
export const DISPATCH_JOB = 'notification.dispatch';
export const UNREGISTER_JOB = 'notification.unregister';

/** A push about something this old is noise. The inbox has it anyway. */
const PUSH_LIFETIME_MS = 60 * 60_000;
/** The relay takes up to 100. Fewer here means a retry repeats less, and a failure costs fewer people. */
const DISPATCH_CHUNK = 50;

type FanoutPayload = { kind: 'message'; messageId: string } | { kind: 'assigned'; conversationId: string; memberId: string; actorId: string | null; eventId: string };
/** `text` is message content, held only in this installation's own queue. The relay receives it encrypted. */
type DispatchPayload = { notifications: UnsealedNotification[]; text?: NotificationText };
type UnregisterPayload = { relaySubscriptionId: string } | { memberId: string };

function envelope<T>(type: string, idempotencyKey: string, workspaceId: string, payload: T, notAfter?: string): JobEnvelope<T> {
  return { v: 1, type, id: newId('job'), idempotencyKey, workspaceId, occurredAt: new Date().toISOString(), ...(notAfter ? { notAfter } : {}), payload };
}

/** Called from dispatch, for rows of any topic. Without a relay, nothing is queued. */
export async function pushJobsFor(env: Env, row: OutboxRow): Promise<void> {
  if (!relayConfig(env)) return;
  const send = (type: string, payload: FanoutPayload | UnregisterPayload, notAfter?: string) => env.NOTIFICATIONS_QUEUE.send(envelope(type, `${type}:${row.id}`, row.workspaceId, payload, notAfter));
  const notAfter = new Date(Date.now() + PUSH_LIFETIME_MS).toISOString();
  switch (row.topic) {
    case 'message.created':
      await send(FANOUT_JOB, { kind: 'message', messageId: row.aggregateId }, notAfter);
      return;
    case 'conversation.updated': {
      const { assignedTo, actorId, automatic } = JSON.parse(row.payloadJson) as { assignedTo?: string | null; actorId?: string | null; automatic?: string };
      // Given automatically as it started, or as the assistant handed over (ADR-0031): the new-conversation push, sent
      // after this, already goes to the member alone. One that waited and is given now is news, like a colleague's.
      if (automatic === 'start' || automatic === 'handover') return;
      if (assignedTo) await send(FANOUT_JOB, { kind: 'assigned', conversationId: row.aggregateId, memberId: assignedTo, actorId: actorId ?? null, eventId: row.id }, notAfter);
      return;
    }
    case 'member.access_changed':
      await send(UNREGISTER_JOB, { memberId: row.aggregateId });
      return;
    case 'push.subscription_removed':
      await send(UNREGISTER_JOB, { relaySubscriptionId: (JSON.parse(row.payloadJson) as { relaySubscriptionId: string }).relaySubscriptionId });
      return;
  }
}

/** Stable across retries and repeated dispatch, and one per person, as the relay requires. */
async function notificationIdFor(eventId: string, event: string, memberId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${eventId}\n${event}\n${memberId}`));
  return `ntf_${toBase64Url(new Uint8Array(digest).slice(0, 18))}`;
}

/** Shown under the workspace's name, after the phone decrypts it. Cut to size when it is encrypted. */
function messageText(message: { senderType: string; senderName: string | null; type: string; content: string }): NotificationText {
  const sender = message.senderName ?? (message.senderType === 'visitor' ? 'Visitor' : 'Team member');
  const content = message.content.trim();
  const text = content || (message.type === 'image' ? 'Photo' : message.type === 'file' ? 'File' : '');
  return { sender, text: message.type === 'internal_note' ? `Note: ${text}` : text };
}

const ASSIGNED_TEXT: NotificationText = { sender: '', text: 'Conversation assigned to you' };

interface Decision {
  event: NotificationEvent;
  eventId: string;
  conversationId: string;
  onlyMemberIds: string[] | null;
  exceptMemberIds: string[];
  text: NotificationText;
}

/**
 * Whom a note mentions (ADR-0044) hears of it, whoever has the conversation, and in spam too, as in the dashboard. The
 * server chose them when the note was written. The writer is not among them.
 */
async function mentionIn(env: Env, workspaceId: string, payload: FanoutPayload): Promise<Decision | null> {
  if (payload.kind !== 'message') return null;
  const message = await messageForDispatch(openDatabase(env.DB), workspaceId, payload.messageId);
  if (!message?.mentionsJson || message.type !== 'internal_note') return null;
  const { notified } = JSON.parse(message.mentionsJson) as { notified: string[] };
  if (notified.length === 0) return null;
  const { sender, text } = messageText(message);
  return { event: 'mention', eventId: message.id, conversationId: message.conversationId, onlyMemberIds: notified, exceptMemberIds: [], text: { sender, text: text.replace(/^Note: /, 'Mentioned you: ') } };
}

/**
 * Decided from what is true now. A visitor's message goes to whoever has the conversation, or to everyone if nobody
 * does, unless the AI assistant is answering it (ADR-0022): then nobody hears until it hands over, and the handover
 * goes out as a new conversation, with the visitor's last message. A colleague's reply or note goes only to the
 * person who has it. Any other system message, including the assistant's answers, goes to nobody.
 */
async function decide(
  env: Env,
  workspaceId: string,
  payload: FanoutPayload,
): Promise<Decision | null> {
  const db = openDatabase(env.DB);
  if (payload.kind === 'assigned') {
    const current = await conversationAssignee(db, workspaceId, payload.conversationId);
    if (current?.assignedMemberId !== payload.memberId || payload.actorId === payload.memberId) return null;
    return { event: 'conversation_assigned', eventId: payload.eventId, conversationId: payload.conversationId, onlyMemberIds: [payload.memberId], exceptMemberIds: [], text: ASSIGNED_TEXT };
  }
  const message = await messageForDispatch(db, workspaceId, payload.messageId);
  // Spam (ADR-0030) announces nothing but a mention.
  if (!message || message.spam) return null;
  const conversation = await conversationAssignee(db, workspaceId, message.conversationId);
  if (!conversation) return null;
  const base = { eventId: message.id, conversationId: message.conversationId, onlyMemberIds: conversation.assignedMemberId ? [conversation.assignedMemberId] : null, exceptMemberIds: [], text: messageText(message) };
  if (message.senderType === 'visitor') {
    if (assistantCanReply(env) && (await assistantAnswersIn(db, workspaceId, message.conversationId))) return null;
    // A conversation can open with the website's greeting, which the visitor answered (ADR-0032).
    // Or with a member's message to the visitor on the site (ADR-0032 part 3), which goes to that member as a new conversation.
    const opening =
      message.seq === 1 ||
      (message.seq === 2 && message.clientMessageId !== null && ((await hasClientMessage(db, workspaceId, message.conversationId, `greeting:${message.clientMessageId}`)) || (await opensWithInvite(db, workspaceId, message.conversationId))));
    return { ...base, event: opening ? 'new_conversation' : 'new_message' };
  }
  if (message.assistantKind === 'handover') {
    // The client message ID names the visitor's message it followed.
    const answered = message.clientMessageId?.startsWith('assistant:') ? await messageForDispatch(db, workspaceId, message.clientMessageId.slice('assistant:'.length)) : null;
    return { ...base, event: 'new_conversation', text: answered ? messageText(answered) : base.text };
  }
  if (message.senderType !== 'member' || !conversation.assignedMemberId) return null;
  return { ...base, event: 'new_message', exceptMemberIds: message.senderId ? [message.senderId] : [] };
}

async function handleFanout(job: JobEnvelope, env: Env): Promise<void> {
  const payload = job.payload as FanoutPayload;
  const mention = await mentionIn(env, job.workspaceId!, payload);
  const told = mention ? await fanOut(job, env, mention, `${job.idempotencyKey}:mention`) : [];
  const decision = await decide(env, job.workspaceId!, payload);
  // One push for a note, not two. Someone who turned mentions off still hears of it as a message, if it is theirs.
  if (decision) await fanOut(job, env, { ...decision, exceptMemberIds: [...decision.exceptMemberIds, ...told] }, job.idempotencyKey);
}

/** Queues the pushes for one decision, and answers who gets one. */
async function fanOut(job: JobEnvelope, env: Env, decision: Decision, key: string): Promise<string[]> {
  const workspaceId = job.workspaceId!;
  const recipients = await pushRecipients(openDatabase(env.DB), { workspaceId, eventType: decision.event, onlyMemberIds: decision.onlyMemberIds, exceptMemberIds: decision.exceptMemberIds });
  const notifications: UnsealedNotification[] = await Promise.all(
    recipients.map(async (recipientId) => ({
      workspaceId,
      event: decision.event,
      recipientId,
      conversationId: decision.conversationId,
      notificationId: await notificationIdFor(decision.eventId, decision.event, recipientId),
      ...(job.notAfter ? { expiresAt: job.notAfter } : {}),
    })),
  );
  const jobs: { body: JobEnvelope<DispatchPayload> }[] = [];
  for (let i = 0; i < notifications.length; i += DISPATCH_CHUNK) {
    jobs.push({ body: envelope(DISPATCH_JOB, `${key}:${i}`, workspaceId, { notifications: notifications.slice(i, i + DISPATCH_CHUNK), text: decision.text }, job.notAfter) });
  }
  // Queues takes at most 100 messages in a batch, and that is 5,000 people in one workspace.
  for (let i = 0; i < jobs.length; i += 100) await env.NOTIFICATIONS_QUEUE.sendBatch(jobs.slice(i, i + 100));
  return recipients;
}

async function handleDispatch(job: JobEnvelope, env: Env, relay: RelayConfig): Promise<void> {
  const payload = job.payload as DispatchPayload;
  // Queued by an earlier version, with nothing to encrypt. Messaging does not depend on it.
  if (!payload.text) return;
  await sendNotifications(openDatabase(env.DB), relay, job.workspaceId!, payload.notifications, payload.text);
}

/** The local rows go first. If the relay is down, nothing more goes out from here, and the retry finishes the job. */
async function handleUnregister(job: JobEnvelope, env: Env, relay: RelayConfig): Promise<void> {
  const db = openDatabase(env.DB);
  const workspaceId = job.workspaceId!;
  const payload = job.payload as UnregisterPayload;
  let body: { subscriptionId: string } | { workspaceId: string; recipientId: string };
  if ('memberId' in payload) {
    if (await memberStillReachable(db, workspaceId, payload.memberId)) return;
    await deleteMemberSubscriptions(db, workspaceId, payload.memberId);
    body = { workspaceId, recipientId: payload.memberId };
  } else {
    body = { subscriptionId: payload.relaySubscriptionId };
  }
  // A relay that never heard of this installation has nothing to remove.
  const known = await relayRegistration(db, workspaceId);
  if (known?.installationRelayId !== relay.id) return;
  const installation = await getInstallation(db);
  await relayRequest(relay, installation!.id, '/v1/devices/unregister', body);
}

function withRelay(handler: (job: JobEnvelope, env: Env, relay: RelayConfig) => Promise<void>) {
  return async (job: JobEnvelope, env: Env) => {
    const relay = relayConfig(env);
    // Queued before the relay was taken out of the configuration. Nothing can be done with it now.
    if (relay) await handler(job, env, relay);
  };
}

export const NOTIFICATION_HANDLERS = {
  [FANOUT_JOB]: handleFanout,
  [DISPATCH_JOB]: withRelay(handleDispatch),
  [UNREGISTER_JOB]: withRelay(handleUnregister),
};
