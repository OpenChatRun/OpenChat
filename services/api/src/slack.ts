/**
 * Slack (ADR-0039): what the routes and the posting job need from the environment, and the job itself.
 * `slack.sync` posts a conversation to its website's channel: the conversation's own message first, then every message
 * after it in its thread, in order, with a line for each assignment and change of status. One job at a time holds a
 * conversation's lease, and how far it got is kept after each post, so a job run twice posts nothing twice. What was
 * written in Slack is not posted back. See docs/architecture/background-jobs.md.
 */
import {
  callSlack,
  conversationLink,
  openSlackToken,
  SLACK_TOKEN_GONE,
  SlackApiError,
  slackEventLine,
  slackParentMessage,
  slackThreadMessage,
  type SlackApp,
  type SlackDeps,
} from '@openchat/core';
import {
  advanceSlackEvents,
  advanceSlackThread,
  forgetSlackConnection,
  getInstallation,
  leaseSlackThread,
  openDatabase,
  releaseSlackThread,
  slackChannelForConversation,
  slackConnectionFor,
  slackConversation,
  slackEventsAfter,
  slackMessagesAfter,
  slackThreadPosted,
  type Database,
  type OutboxRow,
} from '@openchat/database';
import { AppError, createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';
import { dataKeysFor } from './whatsapp';

export const SLACK_SYNC_JOB = 'slack.sync';
/** Long enough for a run of posts; a job that dies holding it lets it lapse. */
const LEASE_MS = 60_000;
/** Messages a run posts before it hands over to a new job. */
const POSTS_PER_RUN = 30;
/** How long a job waits while another posts the same conversation. */
const BUSY_SECONDS = 5;

/** Refusals about the channel, which every later message would meet too. */
const STOPS = new Set(['not_in_channel', 'channel_not_found', 'is_archived', 'restricted_action']);

const fetcher = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);

/** The installation's Slack app: both halves of it, or none. */
export function slackApp(env: Pick<Env, 'SLACK_CLIENT_ID' | 'SLACK_CLIENT_SECRET'>): SlackApp | null {
  return env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET ? { clientId: env.SLACK_CLIENT_ID, clientSecret: env.SLACK_CLIENT_SECRET } : null;
}

export const slackOff = (env: Pick<Env, 'SLACK_CLIENT_ID' | 'SLACK_CLIENT_SECRET' | 'DATA_ENCRYPTION_KEY'>) => !slackApp(env) || !env.DATA_ENCRYPTION_KEY;

export async function slackDeps(env: Env): Promise<SlackDeps> {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  if (!installation) throw new AppError(503, 'not_initialized', 'This installation has not been initialised');
  return { db, keys: await dataKeysFor(env), fetcher, app: slackApp(env), publicBaseUrl: installation.publicBaseUrl };
}

/** Another job is posting the conversation, or Slack asked OpenChat to wait: come back later. */
export class SlackBusy extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Slack posting must wait');
    this.name = 'SlackBusy';
  }
}

interface SlackSyncPayload {
  conversationId: string;
}

const syncJob = (workspaceId: string, key: string, conversationId: string): JobEnvelope<SlackSyncPayload> => ({
  v: 1,
  type: SLACK_SYNC_JOB,
  id: newId('job'),
  idempotencyKey: `${SLACK_SYNC_JOB}:${key}`,
  workspaceId,
  occurredAt: new Date().toISOString(),
  payload: { conversationId },
});

/**
 * From dispatch: a conversation with something new, whose website has a channel. Spam is never posted. `posted` is for
 * a change to the conversation, such as its assignee: worth a line in a thread that exists, but no reason to start one.
 */
export async function queueSlackSync(env: Env, db: Database, row: OutboxRow, conversationId: string, { posted = false } = {}): Promise<void> {
  if (slackOff(env)) return;
  if (!(await slackChannelForConversation(db, row.workspaceId, conversationId))) return;
  if (posted && !(await slackThreadPosted(db, row.workspaceId, conversationId))) return;
  await env.JOBS_QUEUE.send(syncJob(row.workspaceId, row.id, conversationId));
}

export async function runSlackSyncJob(job: JobEnvelope, env: Env): Promise<void> {
  const { conversationId } = job.payload as SlackSyncPayload;
  const workspaceId = job.workspaceId;
  if (slackOff(env) || !workspaceId) return;
  const db = openDatabase(env.DB);
  const keys = await dataKeysFor(env);
  const channelId = await slackChannelForConversation(db, workspaceId, conversationId);
  const connection = channelId ? await slackConnectionFor(db, workspaceId) : null;
  if (!keys || !channelId || !connection) return;
  const lease = await leaseSlackThread(db, workspaceId, conversationId, channelId, LEASE_MS);
  if (!lease) throw new SlackBusy(BUSY_SECONDS);
  const log = createLogger({ workspaceId, jobType: SLACK_SYNC_JOB });
  try {
    const installation = await getInstallation(db);
    if (!installation) return;
    const link = conversationLink(installation.publicBaseUrl, conversationId, workspaceId);
    const token = await openSlackToken(keys, connection);
    // A thread stays in the channel it started in, even if the website's channel changes since.
    const post = (params: Record<string, string>) => callSlack(fetcher, 'chat.postMessage', { channel: lease.channelId, ...params }, token);
    const read = await slackMessagesAfter(db, workspaceId, conversationId, lease.postedSeq, POSTS_PER_RUN);
    const events = await slackEventsAfter(db, workspaceId, conversationId, POSTS_PER_RUN);
    const messages = read.filter((m) => m.type !== 'system');
    let threadTs = lease.threadTs;
    let next = messages;
    if (!threadTs) {
      const conversation = await slackConversation(db, workspaceId, conversationId);
      if (!conversation) return;
      // The customer's first words go in the conversation's own message; anything else starts the thread.
      const first = messages[0]?.senderType === 'visitor' && messages[0].visibility === 'public' ? messages[0] : null;
      const answer = await post(slackParentMessage({ contactName: conversation.contactName, channel: conversation.channel, first, link }));
      if (typeof answer.ts !== 'string') throw new AppError(502, 'slack_unavailable', 'Slack did not say where it posted');
      threadTs = answer.ts;
      await advanceSlackThread(db, workspaceId, conversationId, { postedSeq: first?.seq ?? lease.postedSeq, threadTs });
      if (first) next = messages.slice(1);
    }
    // Messages and changes, in the order they happened. A full page of either stops the other at its last, so that
    // nothing later is posted before what the next job reads.
    const until = Math.min(read.length === POSTS_PER_RUN ? read.at(-1)!.createdAt : Infinity, events.length === POSTS_PER_RUN ? events.at(-1)!.createdAt : Infinity);
    const items = [
      ...next.filter((m) => m.createdAt <= until).map((message) => ({ at: message.createdAt, order: 0, message, event: null })),
      ...events.filter((e) => e.createdAt <= until).map((event) => ({ at: event.createdAt, order: 1, message: null, event })),
    ].sort((a, b) => a.at - b.at || a.order - b.order);
    for (const item of items) {
      // Written in Slack: it is in the thread already.
      if (item.message?.fromSlack) {
        await advanceSlackThread(db, workspaceId, conversationId, { postedSeq: item.message.seq });
        continue;
      }
      try {
        await post({ ...(item.message ? slackThreadMessage(item.message, link) : { text: slackEventLine(item.event!) }), thread_ts: threadTs });
      } catch (error) {
        // One message Slack will never take, such as one it finds malformed, is passed over, not tried for ever.
        if (!(error instanceof SlackApiError) || error.error === 'ratelimited' || SLACK_TOKEN_GONE.has(error.error) || STOPS.has(error.error)) throw error;
        log.warn('slack_message_skipped', { errorCode: error.error });
      }
      if (item.message) await advanceSlackThread(db, workspaceId, conversationId, { postedSeq: item.message.seq });
      else await advanceSlackEvents(db, workspaceId, conversationId, item.event!);
    }
    // System messages read past are passed over too.
    const lastRead = read.at(-1);
    if (lastRead && lastRead.createdAt <= until) await advanceSlackThread(db, workspaceId, conversationId, { postedSeq: lastRead.seq });
    if (read.length === POSTS_PER_RUN || events.length === POSTS_PER_RUN) {
      await env.JOBS_QUEUE.send(syncJob(workspaceId, `${conversationId}:${lastRead?.seq ?? 0}:${events.at(-1)?.id ?? ''}`, conversationId));
    }
  } catch (error) {
    if (!(error instanceof SlackApiError)) throw error;
    if (error.error === 'ratelimited') throw new SlackBusy(error.retryAfter ?? 30);
    if (SLACK_TOKEN_GONE.has(error.error)) {
      // The app was removed from Slack, or the Slack workspace closed: the connection is no use, and is shown as gone.
      await forgetSlackConnection(db, workspaceId, connection.teamId);
      log.warn('slack_connection_lost', { errorCode: error.error });
      return;
    }
    // Removed from the channel, or the channel archived: a supervisor sees it in Slack and chooses another.
    log.warn('slack_post_stopped', { errorCode: error.error });
  } finally {
    await releaseSlackThread(db, workspaceId, conversationId);
  }
}

