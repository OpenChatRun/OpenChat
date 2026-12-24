/**
 * Slack (ADR-0039 step 3): what Slack sends back. Events (a reply in a conversation's thread, the app removed) and
 * button presses come to two addresses with no bearer token; each request is trusted only once its signature, made with
 * the app's signing secret, matches and it is under five minutes old. Slack wants an answer within three seconds, so
 * the request only checks, keeps the event's ID so that Slack sending it again does nothing, and queues `slack.event`.
 *
 * The job acts as the OpenChat member whose account has the Slack user's email address, through the same code as the
 * dashboard, so the conversation's channel and the member's role set the rules. Someone with no such account hears so
 * in Slack, and only they see it. Neither message text nor email addresses are logged.
 */
import {
  callSlack,
  getConversation,
  openSlackToken,
  SLACK_ACTIONS,
  SLACK_TOKEN_GONE,
  SlackApiError,
  slackReply,
  sendMessage,
  updateConversation,
  verifySlackSignature,
} from '@openchat/core';
import {
  auditFromSlack,
  forgetSlackConnection,
  forgetSlackEvent,
  forgetSlackTeam,
  openDatabase,
  recordSlackEvent,
  SLACK_CLIENT_PREFIX,
  slackMemberByEmail,
  slackThreadFor,
  type Database,
} from '@openchat/database';
import { AppError, createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Context } from 'hono';
import { shareOutWaiting } from './auto-assign';
import type { AppEnv } from './context';
import { dispatchNow, dispatchOutboxRows } from './dispatch';
import type { Env } from './env';
import { SlackBusy, slackOff } from './slack';
import { dataKeysFor } from './whatsapp';

export const SLACK_EVENT_JOB = 'slack.event';
/** An event or a button press is small. Anything larger is not from Slack. */
const MAX_BYTES = 1024 * 1024;
/** The most of one reply that is kept, as the dashboard's own limit. */
const REPLY_MAX = 16_000;

/** Said in Slack, to the person only. */
export const SLACK_WORDS = {
  noAccount:
    'OpenChat did not act on this: no active member of the OpenChat workspace has the email address of your Slack account. Ask an OpenChat supervisor to add you with that address.',
  notFromHere:
    'OpenChat did not act on this: only people of the Slack workspace it is connected to, with a confirmed email address there, can answer from Slack.',
  noFiles: 'Files added in Slack are not sent to the customer. To send a file, attach it in OpenChat.',
  alreadyMine: 'This conversation is assigned to you already.',
  alreadyResolved: 'This conversation is resolved already.',
} as const;

type SlackEventPayload =
  | { kind: 'reply'; teamId: string; channelId: string; threadTs: string; userId: string; text: string; files: boolean; eventId: string }
  | { kind: 'button'; teamId: string; channelId: string; messageTs: string; userId: string; action: 'assign' | 'resolve' }
  | { kind: 'removed'; teamId: string; reason: string };

const fetcher = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);
const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null);

const eventJob = (key: string, workspaceId: string | null, payload: SlackEventPayload): JobEnvelope<SlackEventPayload> => ({
  v: 1,
  type: SLACK_EVENT_JOB,
  id: newId('job'),
  idempotencyKey: `${SLACK_EVENT_JOB}:${key}`,
  workspaceId,
  occurredAt: new Date().toISOString(),
  payload,
});

/** The body, once its signature is right. Otherwise the answer to give Slack. */
async function signedBody(c: Context<AppEnv>): Promise<string | Response> {
  const secret = c.env.SLACK_SIGNING_SECRET;
  if (slackOff(c.env) || !secret) return c.text('Not found', 404);
  if (Number(c.req.header('content-length') ?? '0') > MAX_BYTES) return c.text('Too large', 413);
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) return c.text('Too large', 413);
  const body = new TextDecoder().decode(bytes);
  const signed = await verifySlackSignature({
    secret,
    timestamp: c.req.header('x-slack-request-timestamp'),
    signature: c.req.header('x-slack-signature'),
    body,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!signed) {
    c.get('log').warn('slack_request_unsigned');
    return c.text('Unauthorized', 401);
  }
  return body;
}

/** Kept, then queued. If it cannot be queued, the key is let go, so that Slack's next try is taken. */
async function queue(c: Context<AppEnv>, db: Database, key: string, workspaceId: string | null, payload: SlackEventPayload): Promise<void> {
  if (!(await recordSlackEvent(db, key))) return;
  try {
    await c.env.JOBS_QUEUE.send(eventJob(key, workspaceId, payload));
  } catch (error) {
    await forgetSlackEvent(db, key);
    throw error;
  }
}

/** POST /api/v1/slack/events */
export async function receiveSlackEvents(c: Context<AppEnv>): Promise<Response> {
  const body = await signedBody(c);
  if (body instanceof Response) return body;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    c.get('log').warn('slack_event_malformed');
    return c.text('OK', 200);
  }
  // Slack checks the address when the app is saved.
  if (parsed.type === 'url_verification' && typeof parsed.challenge === 'string') return c.json({ challenge: parsed.challenge }, 200);
  if (parsed.type !== 'event_callback') return c.text('OK', 200);
  const teamId = str(parsed.team_id);
  const eventId = str(parsed.event_id);
  const event = (parsed.event ?? {}) as Record<string, unknown>;
  if (!teamId || !eventId) return c.text('OK', 200);
  const db = openDatabase(c.env.DB);

  if (event.type === 'app_uninstalled' || (event.type === 'tokens_revoked' && Array.isArray((event.tokens as { bot?: unknown } | undefined)?.bot))) {
    await queue(c, db, `event:${eventId}`, null, { kind: 'removed', teamId, reason: String(event.type) });
    return c.text('OK', 200);
  }
  if (event.type !== 'message') return c.text('OK', 200);
  // A person's reply in a thread: not an edit or a deletion, not a bot's, and not a message of the channel itself.
  const channelId = str(event.channel);
  const threadTs = str(event.thread_ts);
  const userId = str(event.user);
  if ((event.subtype !== undefined && event.subtype !== 'file_share') || event.bot_id !== undefined || !channelId || !threadTs || !userId || threadTs === event.ts) {
    return c.text('OK', 200);
  }
  const found = await slackThreadFor(db, { teamId, channelId, threadTs });
  // Only threads OpenChat started. The bot's own messages come back as events too.
  if (!found || userId === found.connection.botUserId) return c.text('OK', 200);
  const files = Array.isArray(event.files) && event.files.length > 0;
  await queue(c, db, `event:${eventId}`, found.connection.workspaceId, { kind: 'reply', teamId, channelId, threadTs, userId, text: String(event.text ?? '').slice(0, REPLY_MAX * 2), files, eventId });
  return c.text('OK', 200);
}

/** POST /api/v1/slack/interactions */
export async function receiveSlackInteractions(c: Context<AppEnv>): Promise<Response> {
  const body = await signedBody(c);
  if (body instanceof Response) return body;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(new URLSearchParams(body).get('payload') ?? '') as Record<string, unknown>;
  } catch {
    c.get('log').warn('slack_interaction_malformed');
    return c.body(null, 200);
  }
  if (parsed.type !== 'block_actions') return c.body(null, 200);
  const actionId = (parsed.actions as { action_id?: unknown }[] | undefined)?.[0]?.action_id;
  const action = actionId === SLACK_ACTIONS.assign ? 'assign' : actionId === SLACK_ACTIONS.resolve ? 'resolve' : null;
  const teamId = str((parsed.team as { id?: unknown } | undefined)?.id);
  const container = (parsed.container ?? {}) as { channel_id?: unknown; message_ts?: unknown };
  const channelId = str(container.channel_id) ?? str((parsed.channel as { id?: unknown } | undefined)?.id);
  const messageTs = str(container.message_ts) ?? str((parsed.message as { ts?: unknown } | undefined)?.ts);
  const userId = str((parsed.user as { id?: unknown } | undefined)?.id);
  const triggerId = str(parsed.trigger_id);
  if (!action || !teamId || !channelId || !messageTs || !userId || !triggerId) return c.body(null, 200);
  const db = openDatabase(c.env.DB);
  // The button is on the conversation's own message, whose timestamp names its thread.
  const found = await slackThreadFor(db, { teamId, channelId, threadTs: messageTs });
  if (!found) return c.body(null, 200);
  await queue(c, db, `action:${teamId}:${triggerId}`, found.connection.workspaceId, { kind: 'button', teamId, channelId, messageTs, userId, action });
  return c.body(null, 200);
}

// ---------- The job ----------

type SlackPerson = { email: string } | { refused: 'no_account' | 'not_from_here' };

/**
 * Who a Slack user is: their email address, from Slack, which decides whose name a reply goes out in. So it counts
 * only when the connected Slack workspace vouches for it. In a channel shared with another company, that company's
 * people are found too, with whatever address their own Slack gives them.
 */
async function slackPerson(token: string, teamId: string, userId: string): Promise<SlackPerson> {
  let answer: Record<string, unknown>;
  try {
    answer = await callSlack(fetcher, 'users.info', { user: userId }, token);
  } catch (error) {
    if (error instanceof SlackApiError && error.error === 'user_not_found') return { refused: 'no_account' };
    throw error;
  }
  const user = answer.user as
    | { deleted?: unknown; is_bot?: unknown; team_id?: unknown; is_email_confirmed?: unknown; enterprise_user?: { teams?: unknown }; profile?: { email?: unknown } }
    | undefined;
  if (!user || user.deleted === true || user.is_bot === true) return { refused: 'no_account' };
  // In a company with several Slack workspaces, a person can belong to more than the one named in `team_id`.
  const teams = user.enterprise_user?.teams;
  const fromHere = user.team_id === teamId || (Array.isArray(teams) && teams.includes(teamId));
  // Slack leaves out fields it has nothing to say about, so only a plain "not confirmed" refuses.
  if (!fromHere || user.is_email_confirmed === false) return { refused: 'not_from_here' };
  const email = user.profile?.email;
  return typeof email === 'string' && email.includes('@') && email.length <= 320 ? { email } : { refused: 'no_account' };
}

export async function runSlackEventJob(job: JobEnvelope, env: Env): Promise<void> {
  const payload = job.payload as SlackEventPayload;
  if (slackOff(env)) return;
  const db = openDatabase(env.DB);
  const log = createLogger({ jobType: SLACK_EVENT_JOB, ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}) });

  if (payload.kind === 'removed') {
    // Removed from Slack, or its tokens revoked there: whatever was connected to that Slack workspace is disconnected.
    const count = await forgetSlackTeam(db, payload.teamId, payload.reason);
    log.info('slack_removed_in_slack', { count });
    return;
  }

  const keys = await dataKeysFor(env);
  const threadTs = payload.kind === 'reply' ? payload.threadTs : payload.messageTs;
  const found = keys ? await slackThreadFor(db, { teamId: payload.teamId, channelId: payload.channelId, threadTs }) : null;
  if (!keys || !found) return;
  const { conversationId, connection } = found;
  const workspaceId = connection.workspaceId;
  try {
    const token = await openSlackToken(keys, connection);
    const whisper = (text: string) =>
      callSlack(fetcher, 'chat.postEphemeral', { channel: payload.channelId, user: payload.userId, text, ...(payload.kind === 'reply' ? { thread_ts: threadTs } : {}) }, token);
    const person = await slackPerson(token, connection.teamId, payload.userId);
    const member = 'email' in person ? await slackMemberByEmail(db, workspaceId, person.email) : null;
    if (!member) {
      const outsider = 'refused' in person && person.refused === 'not_from_here';
      await whisper(outsider ? SLACK_WORDS.notFromHere : SLACK_WORDS.noAccount);
      log.info(outsider ? 'slack_person_not_from_here' : 'slack_person_unknown');
      return;
    }

    if (payload.kind === 'reply') {
      if (payload.files) await whisper(SLACK_WORDS.noFiles);
      const reply = slackReply(payload.text);
      const content = reply.content.slice(0, REPLY_MAX);
      if (!content) return;
      try {
        const clientMessageId = `${SLACK_CLIENT_PREFIX}${payload.eventId}`.slice(0, 64);
        const { created, message } = await sendMessage(db, member.ctx, conversationId, { clientMessageId, type: reply.type, content });
        if (created) await auditFromSlack(db, workspaceId, member.userId, reply.type === 'internal_note' ? 'slack.noted' : 'slack.replied', conversationId);
        await dispatchNow(env, workspaceId, [message.id]);
      } catch (error) {
        if (!(error instanceof AppError) || error.status >= 500) throw error;
        // In the thread, for the team: the customer did not get it, and why.
        const what = reply.type === 'internal_note' ? 'Note not saved' : 'Not sent to the customer';
        await callSlack(fetcher, 'chat.postMessage', { channel: payload.channelId, thread_ts: threadTs, text: `⚠️ ${what}: ${error.message}`, unfurl_links: 'false' }, token);
        log.info('slack_reply_refused', { errorCode: error.code });
      }
      return;
    }

    // A button: Assign to me, or Resolve, as the member, by the rules of their role.
    let freed = null as string | null;
    const act = async (): Promise<'done' | 'already'> => {
      const current = await getConversation(db, member.ctx, conversationId);
      if (payload.action === 'assign' && current.assignedMemberId === member.ctx.memberId) return 'already';
      if (payload.action === 'resolve' && current.status === 'resolved') return 'already';
      const change = payload.action === 'assign' ? { assignedMemberId: member.ctx.memberId } : { status: 'resolved' as const };
      await updateConversation(db, member.ctx, conversationId, { ...change, expectedVersion: current.version }, (memberId) => (freed = memberId));
      return 'done';
    };
    let outcome: 'done' | 'already';
    try {
      // Someone changed it at the same moment: read it again, once.
      outcome = await act().catch((error: unknown) => {
        if (error instanceof AppError && error.code === 'version_conflict') return act();
        throw error;
      });
    } catch (error) {
      if (!(error instanceof AppError) || error.status >= 500) throw error;
      await whisper(`Not done: ${error.message}`);
      log.info('slack_action_refused', { errorCode: error.code });
      return;
    }
    if (outcome === 'already') {
      await whisper(payload.action === 'assign' ? SLACK_WORDS.alreadyMine : SLACK_WORDS.alreadyResolved);
      return;
    }
    await auditFromSlack(db, workspaceId, member.userId, payload.action === 'assign' ? 'slack.assigned' : 'slack.resolved', conversationId);
    // The thread hears of it from the posting job, as a line like any other change.
    await dispatchNow(env, workspaceId, [conversationId]);
    if (freed) await shareOutWaiting(env, workspaceId, [freed], (rows) => dispatchOutboxRows(env, rows));
  } catch (error) {
    if (!(error instanceof SlackApiError)) throw error;
    if (error.error === 'ratelimited') throw new SlackBusy(error.retryAfter ?? 30);
    if (SLACK_TOKEN_GONE.has(error.error)) {
      await forgetSlackConnection(db, workspaceId, connection.teamId);
      log.warn('slack_connection_lost', { errorCode: error.error });
      return;
    }
    log.warn('slack_answer_failed', { errorCode: error.error });
  }
}
