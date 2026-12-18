/**
 * Slack (ADR-0039): Add to Slack, a channel per website, and the messages OpenChat posts. The app belongs to the
 * installation, whose operator gives its client ID and secret; a supervisor connects their workspace with OAuth. The
 * bot token is sealed with DATA_ENCRYPTION_KEY and never returned. Posting itself is a queue job in the Worker; this
 * holds the calls and the words it uses.
 *
 * Slack's Web API answers 200 with `{ ok: false, error }` for a refusal. Neither tokens nor message text are logged.
 */
import { hashOpaqueToken, generateOpaqueToken, open, seal, type DataKeys } from '@openchat/auth';
import {
  consumeSlackState,
  isWorkspaceSupervisor,
  saveSlackConnection,
  slackRepository,
  slackTokenContext,
  type Database,
  type SlackConnectionWithToken,
  type SlackMessage,
  type WorkspaceContext,
} from '@openchat/database';
import { AppError, createLogger, notFound, toIso } from '@openchat/shared';
import type { Fetcher } from './meta';
import { requireCapability } from './workspaces';

export const SLACK_API_BASE = 'https://slack.com/api';
export const SLACK_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize';
/** What the bot may do: post, see and join public channels, read its own threads (step 3), and match people by email. */
export const SLACK_BOT_SCOPES = ['chat:write', 'channels:read', 'channels:join', 'channels:history', 'users:read', 'users:read.email'] as const;
const SLACK_TIMEOUT_MS = 10_000;
/** An Add to Slack has this long to come back. */
export const SLACK_STATE_MS = 10 * 60 * 1000;
/** A Slack section's text may be 3,000 characters. */
export const SLACK_TEXT_MAX = 3000;
const CHANNELS_MAX = 1000;

export interface SlackApp {
  clientId: string;
  clientSecret: string;
}

export interface SlackDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
  /** Null when the installation has not set up a Slack app. */
  app: SlackApp | null;
  publicBaseUrl: string;
}

/** Slack's refusal of a call: its error code, such as `not_in_channel`, and how long to wait after a 429. */
export class SlackApiError extends Error {
  constructor(
    readonly error: string,
    readonly retryAfter: number | null,
  ) {
    super(`Slack refused the call (${error})`);
    this.name = 'SlackApiError';
  }
}

export const slackUnavailable = () => new AppError(503, 'slack_unavailable', 'Slack could not be reached just now. Try again');
const slackOff = () => new AppError(404, 'slack_unavailable', 'This installation has not set up Slack');

/** Errors that mean the token is gone for good: the app was removed from Slack, or the Slack workspace closed. */
export const SLACK_TOKEN_GONE = new Set(['token_revoked', 'account_inactive', 'invalid_auth', 'not_authed', 'team_access_not_granted']);

/** A Web API call, as a form, which every method accepts. A refusal throws SlackApiError; no answer, 503. */
export async function callSlack(fetcher: Fetcher, method: string, params: Record<string, string>, token?: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(`${SLACK_API_BASE}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (error) {
    createLogger().warn('slack_api_unreachable', { method, errorName: (error as Error).name });
    throw slackUnavailable();
  }
  if (response.status === 429) {
    const wait = Number(response.headers.get('retry-after'));
    throw new SlackApiError('ratelimited', Number.isFinite(wait) && wait > 0 ? wait : 30);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (body?.ok === true) return body;
  if (response.status >= 500 || !body) {
    createLogger().warn('slack_api_failed', { method, status: response.status });
    throw slackUnavailable();
  }
  const error = typeof body.error === 'string' ? body.error.slice(0, 64) : 'unknown';
  createLogger().warn('slack_api_refused', { method, errorCode: error });
  throw new SlackApiError(error, null);
}

const requireApp = (deps: SlackDeps): { app: SlackApp; keys: DataKeys } => {
  if (!deps.app || !deps.keys) throw slackOff();
  return { app: deps.app, keys: deps.keys };
};

export const slackRedirectUri = (publicBaseUrl: string) => `${publicBaseUrl.replace(/\/$/, '')}/api/v1/slack/oauth/callback`;

export async function openSlackToken(keys: DataKeys, connection: Pick<SlackConnectionWithToken, 'workspaceId' | 'teamId' | 'sealed'>): Promise<string> {
  return open(keys, { ciphertext: connection.sealed.token, keyVersion: connection.sealed.keyVersion }, slackTokenContext(connection.workspaceId, connection.teamId));
}

// ---------- A supervisor's routes ----------

export async function getSlack(deps: SlackDeps, ctx: WorkspaceContext) {
  requireCapability(ctx, 'slack.manage');
  const available = deps.app !== null && deps.keys !== null;
  const repository = slackRepository(deps.db, ctx);
  const connection = available ? await repository.connection() : null;
  return {
    available,
    connection: connection
      ? { teamName: connection.teamName, connectedAt: toIso(connection.createdAt), channels: await repository.channels() }
      : null,
  };
}

/** Where to send the supervisor: Slack's page to approve the app, with a state only this request knows. The route puts it in a cookie too. */
export async function startSlackConnect(deps: SlackDeps, ctx: WorkspaceContext, userId: string) {
  requireCapability(ctx, 'slack.manage');
  const { app } = requireApp(deps);
  const state = generateOpaqueToken();
  await slackRepository(deps.db, ctx).saveState(await hashOpaqueToken(state), userId, Date.now() + SLACK_STATE_MS);
  const url = new URL(SLACK_AUTHORIZE_URL);
  url.searchParams.set('client_id', app.clientId);
  url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','));
  url.searchParams.set('redirect_uri', slackRedirectUri(deps.publicBaseUrl));
  url.searchParams.set('state', state);
  return { url: url.toString(), state };
}

/**
 * Slack's answer to Add to Slack. The state must be one this installation made, in the last ten minutes, for a person
 * who is still a supervisor there, and the browser must be the one that started it. Returns a word for the dashboard: `connected`, or what went wrong.
 */
export async function finishSlackConnect(
  deps: SlackDeps,
  query: { code?: string | undefined; state?: string | undefined; error?: string | undefined },
  browserState: string | null,
): Promise<string> {
  if (!deps.app || !deps.keys) return 'unavailable';
  // The state must also be this browser's own, from its cookie: a link to someone else's Add to Slack, opened here,
  // must not put this person's Slack workspace in theirs.
  if (!query.state || query.state !== browserState) return 'failed';
  const pending = await consumeSlackState(deps.db, await hashOpaqueToken(query.state));
  if (!pending) return 'expired';
  if (query.error) return query.error === 'access_denied' ? 'cancelled' : 'failed';
  if (!query.code) return 'failed';
  if (!(await isWorkspaceSupervisor(deps.db, pending.workspaceId, pending.userId))) return 'failed';
  let answer: Record<string, unknown>;
  try {
    answer = await callSlack(deps.fetcher, 'oauth.v2.access', {
      client_id: deps.app.clientId,
      client_secret: deps.app.clientSecret,
      code: query.code,
      redirect_uri: slackRedirectUri(deps.publicBaseUrl),
    });
  } catch {
    return 'failed';
  }
  const token = answer.access_token;
  const team = answer.team as { id?: unknown; name?: unknown } | undefined;
  const botUserId = answer.bot_user_id;
  if (answer.token_type !== 'bot' || typeof token !== 'string' || typeof team?.id !== 'string' || typeof botUserId !== 'string') return 'failed';
  const teamName = typeof team.name === 'string' && team.name.trim() ? team.name.trim().slice(0, 200) : team.id;
  const sealed = await seal(deps.keys, token, slackTokenContext(pending.workspaceId, team.id));
  await saveSlackConnection(deps.db, { workspaceId: pending.workspaceId, teamId: team.id, teamName, botUserId, token: sealed.ciphertext, keyVersion: sealed.keyVersion, userId: pending.userId });
  createLogger().info('slack_connected', { workspaceId: pending.workspaceId });
  return 'connected';
}

async function connectedToken(deps: SlackDeps, ctx: WorkspaceContext): Promise<{ token: string; connection: SlackConnectionWithToken }> {
  const { keys } = requireApp(deps);
  const connection = await slackRepository(deps.db, ctx).connection();
  if (!connection) throw new AppError(409, 'slack_not_connected', 'Connect Slack first');
  return { token: await openSlackToken(keys, connection), connection };
}

/** What a refusal means for the supervisor. */
function supervisorFailure(error: unknown): unknown {
  if (!(error instanceof SlackApiError)) return error;
  if (SLACK_TOKEN_GONE.has(error.error)) return new AppError(409, 'slack_disconnected', 'Slack no longer accepts this connection. Disconnect, then add OpenChat to Slack again');
  if (error.error === 'ratelimited') return new AppError(503, 'slack_unavailable', 'Slack asked OpenChat to wait. Try again in a minute');
  return new AppError(400, 'slack_refused', `Slack refused the change (${error.error})`);
}

/** The Slack workspace's public channels, by name, that are not archived. */
export async function listSlackChannels(deps: SlackDeps, ctx: WorkspaceContext) {
  requireCapability(ctx, 'slack.manage');
  const { token } = await connectedToken(deps, ctx);
  const channels: { id: string; name: string }[] = [];
  let cursor = '';
  try {
    do {
      const page = await callSlack(deps.fetcher, 'conversations.list', { types: 'public_channel', exclude_archived: 'true', limit: '200', ...(cursor ? { cursor } : {}) }, token);
      for (const channel of (page.channels as { id?: unknown; name?: unknown }[] | undefined) ?? []) {
        if (typeof channel.id === 'string' && typeof channel.name === 'string') channels.push({ id: channel.id, name: channel.name });
      }
      const next = (page.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
      cursor = typeof next === 'string' ? next : '';
    } while (cursor && channels.length < CHANNELS_MAX);
  } catch (error) {
    throw supervisorFailure(error);
  }
  channels.sort((a, b) => a.name.localeCompare(b.name));
  return { data: channels.slice(0, CHANNELS_MAX) };
}

/** Where a website's conversations go. The bot joins the channel, so that it may post there. Null stops posting. */
export async function setSlackChannel(deps: SlackDeps, ctx: WorkspaceContext, websiteId: string, channelId: string | null) {
  requireCapability(ctx, 'slack.manage');
  const repository = slackRepository(deps.db, ctx);
  if (!(await repository.websiteExists(websiteId))) throw notFound();
  if (channelId === null) {
    await repository.setChannel(websiteId, null);
    return getSlack(deps, ctx);
  }
  const { token } = await connectedToken(deps, ctx);
  let name: string;
  try {
    const joined = await callSlack(deps.fetcher, 'conversations.join', { channel: channelId }, token);
    const channel = joined.channel as { id?: unknown; name?: unknown; is_archived?: unknown } | undefined;
    if (channel?.id !== channelId || typeof channel.name !== 'string') throw new AppError(400, 'slack_refused', 'Slack did not describe that channel');
    name = channel.name;
  } catch (error) {
    if (error instanceof SlackApiError && (error.error === 'channel_not_found' || error.error === 'is_archived' || error.error === 'method_not_supported_for_channel_type')) {
      throw new AppError(400, 'slack_channel_unusable', 'OpenChat can post only to a public channel that is not archived');
    }
    throw supervisorFailure(error);
  }
  if (!(await repository.setChannel(websiteId, { id: channelId, name }))) throw new AppError(409, 'slack_not_connected', 'Connect Slack first');
  return getSlack(deps, ctx);
}

/** Removes the connection here, and asks Slack to forget the token. Messages already in Slack stay there. */
export async function disconnectSlack(deps: SlackDeps, ctx: WorkspaceContext): Promise<void> {
  requireCapability(ctx, 'slack.manage');
  const repository = slackRepository(deps.db, ctx);
  const connection = await repository.connection();
  if (!connection) return;
  if (deps.keys) {
    try {
      await callSlack(deps.fetcher, 'auth.revoke', {}, await openSlackToken(deps.keys, connection));
    } catch {
      // Already revoked, or Slack is down: the token is deleted here either way.
    }
  }
  await repository.remove();
}

// ---------- What is posted ----------

/** Slack reads `&`, `<` and `>` as markup: escaped, a customer's text cannot mention @channel or hide a link. */
export const slackEscape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const clip = (text: string, max = SLACK_TEXT_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const CHANNEL_WORDS: Record<string, string> = {
  web: 'the website',
  whatsapp: 'WhatsApp',
  messenger: 'Messenger',
  instagram: 'Instagram',
  email: 'email',
  telegram: 'Telegram',
};

/** The conversation in the dashboard, in its own workspace whichever one the browser had open. */
export const conversationLink = (publicBaseUrl: string, conversationId: string, workspaceId: string) =>
  `${publicBaseUrl.replace(/\/$/, '')}/inbox/${conversationId}?workspace=${encodeURIComponent(workspaceId)}`;

function body(message: SlackMessage, link: string): string {
  const files = message.filenames.map((name) => `📎 <${link}|${slackEscape(name).replaceAll('|', '¦')}>`);
  const text = message.content.trim() ? slackEscape(message.content.trim()) : '';
  return [text, ...files].filter(Boolean).join('\n') || '_(no text)_';
}

function sender(message: SlackMessage): string {
  if (message.assistant) return 'AI assistant';
  if (message.senderType === 'visitor') return message.senderName?.trim() || 'Customer';
  if (message.senderType === 'member') return message.senderName?.trim() || 'A member of the team';
  return 'OpenChat';
}

/** The conversation's own message, which starts its thread. */
export function slackParentMessage(input: { contactName: string | null; channel: string; first: SlackMessage | null; link: string }): Record<string, string> {
  const who = slackEscape(input.contactName?.trim() || 'a visitor');
  const by = CHANNEL_WORDS[input.channel] ?? slackEscape(input.channel);
  const headline = `New conversation with *${who}* on ${by}`;
  const first = input.first ? clip(body(input.first, input.link)) : '';
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: clip([headline, first].filter(Boolean).join('\n')) } },
    // Pressed in Slack, each comes to /api/v1/slack/interactions and acts as the member with the presser's email address.
    {
      type: 'actions',
      elements: [
        { type: 'button', action_id: SLACK_ACTIONS.assign, text: { type: 'plain_text', text: 'Assign to me' } },
        { type: 'button', action_id: SLACK_ACTIONS.resolve, text: { type: 'plain_text', text: 'Resolve' } },
      ],
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `<${input.link}|Open in OpenChat>` }] },
  ];
  return { text: clip(`${headline}${first ? `: ${first}` : ''}`), blocks: JSON.stringify(blocks), unfurl_links: 'false', unfurl_media: 'false' };
}

/** A message in the thread: who wrote it, and what. A note says so. */
export function slackThreadMessage(message: SlackMessage, link: string): Record<string, string> {
  const note = message.visibility === 'internal' ? '🔒 Note · ' : '';
  return { text: clip(`*${note}${slackEscape(sender(message))}*\n${body(message, link)}`), unfurl_links: 'false', unfurl_media: 'false' };
}

// ---------- Step 3: what Slack sends ----------

/** The buttons on a conversation's message in Slack. */
export const SLACK_ACTIONS = { assign: 'openchat_assign', resolve: 'openchat_resolve' } as const;

/** A request from Slack older than this is refused, so that a recorded one cannot be sent again later. */
export const SLACK_REQUEST_MAX_AGE_SECONDS = 5 * 60;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Compares in time that does not depend on where the strings differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/**
 * Slack signs each request with the app's signing secret: `v0=` and the HMAC-SHA256 of `v0:<timestamp>:<body>`, in hex.
 * False for a wrong or missing signature, or a timestamp more than five minutes from now.
 */
export async function verifySlackSignature(input: { secret: string; timestamp: string | undefined; signature: string | undefined; body: string; nowSeconds: number }): Promise<boolean> {
  const { secret, timestamp, signature, body, nowSeconds } = input;
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SLACK_REQUEST_MAX_AGE_SECONDS) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = `v0=${hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${timestamp}:${body}`)))}`;
  return sameText(expected, signature);
}

/**
 * What a person wrote in Slack, as plain words for the customer: links as their text and address, mentions as names
 * Slack gave or a word, and Slack's escapes undone.
 */
export function slackTextToPlain(text: string): string {
  return text
    .replace(/<([^<>|]+)\|([^<>]*)>/g, (_, target: string, label: string) => {
      if (target.startsWith('#') || target.startsWith('@') || target.startsWith('!')) return `${target.startsWith('#') ? '#' : '@'}${label}`;
      const address = target.replace(/^mailto:/, '');
      return label === address || address.endsWith(`//${label}`) || !label ? address : `${label} (${address})`;
    })
    .replace(/<([^<>]+)>/g, (_, target: string) => {
      if (target.startsWith('@')) return '@someone';
      if (target.startsWith('#')) return '#channel';
      if (target.startsWith('!')) return `@${target.slice(1).split('^')[0]}`;
      return target.replace(/^mailto:/, '');
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim();
}

/** `note:` at the start, in any case, makes a reply in Slack an internal note. */
export function slackReply(text: string): { type: 'text' | 'internal_note'; content: string } {
  const plain = slackTextToPlain(text);
  const note = /^note:\s*/i.exec(plain);
  return note ? { type: 'internal_note', content: plain.slice(note[0].length).trim() } : { type: 'text', content: plain };
}

export interface SlackLineEvent {
  type: 'assigned' | 'status_changed';
  actorType: 'visitor' | 'member' | 'system';
  actorName: string | null;
  assigned: boolean;
  assigneeName: string | null;
  status: string | null;
}

/** An assignment or a change of status, as one short line in the thread. */
export function slackEventLine(event: SlackLineEvent): string {
  const actor = event.actorType === 'member' ? slackEscape(event.actorName?.trim() || 'a member of the team') : null;
  const by = actor ? ` by ${actor}` : event.actorType === 'visitor' ? ' by the customer' : '';
  if (event.type === 'assigned') {
    if (!event.assigned) return `👤 Unassigned${by}`;
    const who = slackEscape(event.assigneeName?.trim() || 'a member of the team');
    if (event.actorType === 'system') return `👤 Assigned to *${who}* automatically`;
    if (actor && event.actorName === event.assigneeName) return `👤 *${who}* took the conversation`;
    return `👤 Assigned to *${who}*${by}`;
  }
  switch (event.status) {
    case 'resolved':
      return `✅ Resolved${by}`;
    case 'open':
      return `↩️ Reopened${by}`;
    case 'pending':
      return `⏸️ Marked pending${by}`;
    case 'archived':
      return `🗄️ Archived${by}`;
    default:
      return `Status changed${by}`;
  }
}
