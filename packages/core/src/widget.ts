/**
 * Everything a visitor can do. Anyone can reach this code, so it uses only visitor repositories, which cannot
 * read internal notes. See docs/architecture/security.md#visitor-authentication.
 */
import { generateOpaqueToken, hashOpaqueToken, INVITE_TTL_SECONDS, signVisitorToken, verifyInvite, verifyVisitorToken, VISITOR_TOKEN_TTL_SECONDS } from '@openchat/auth';
import {
  authorizeVisitor,
  createVisitor,
  findWebsiteByKey,
  markWidgetSeen,
  countAvailableMembers,
  resumeVisitor,
  visitorRepositories,
  workspaceCreditRequired,
  type Database,
  type PublicWebsite,
  type VisitorContext,
  type VisitorConversationRow,
  type VisitorMessageRow,
  type AttachmentJson,
  type AnsweredGreeting,
  type AnsweredInvite,
  type OverShare,
  type StoredMessageFiles,
} from '@openchat/database';
import { AppError, canonicalLanguage, createLogger, newId, notFound, toIso, type JobEnvelope } from '@openchat/shared';
import { enforce, limitKey, limitKeyForIp, LIMITS, type AuthDeps } from './auth-flows';
import { issueTicket, parseFlowJson, visitorSocketUntil } from './messaging';
import { answeredFlowOpening } from './flows';

export type { VisitorContext };

const badOrigin = () => new AppError(403, 'bad_origin', 'This website does not allow requests from this origin');
const unauthorized = () => new AppError(401, 'unauthorized', 'Start a new visitor session');

/**
 * Stops other websites embedding this widget. It is not authentication, since any script can forge the header.
 * A request with no Origin is not from a browser page, so it has nothing here to protect it from.
 */
export function assertVisitorOrigin(ctx: Pick<VisitorContext, 'allowedOrigins'>, origin: string | undefined): void {
  if (origin !== undefined && !ctx.allowedOrigins.includes(origin)) throw badOrigin();
}

const toConversation = (row: VisitorConversationRow) => ({
  id: row.id,
  status: row.status as 'open' | 'pending' | 'resolved' | 'archived',
  lastSeq: row.lastSeq,
  readSeq: row.readSeq,
  agentReadSeq: row.agentReadSeq,
  rating: row.rating,
  createdAt: toIso(row.createdAt),
});

/** Copied field by field, so that a new column cannot reach a visitor by default. */
const toMessage = (row: VisitorMessageRow, ctx: VisitorContext) => ({
  id: row.id,
  conversationId: row.conversationId,
  seq: row.seq,
  // As on the socket: another person's client ID is no business of a visitor's.
  clientMessageId: row.senderType === 'visitor' ? row.clientMessageId : null,
  sender: { type: row.senderType, displayName: row.senderType === 'member' && !ctx.showAgentNames ? null : row.senderName },
  type: row.type,
  content: row.content,
  attachments: (JSON.parse(row.attachmentsJson) as AttachmentJson[]).map((file) => ({ id: file.id, filename: file.filename, contentType: file.contentType, size: file.size, url: `/api/v1/widget/attachments/${file.id}` })),
  createdAt: toIso(row.createdAt),
  // The kind only: why it handed over is for the team.
  ...(row.assistantKind ? { assistant: { kind: row.assistantKind, ...(row.assistantCustom ? { custom: true } : {}) } } : {}),
  // A member's reply, translated for the visitor (ADR-0024): what the member wrote, for Show original.
  ...(row.senderType === 'member' && row.originalLanguage && row.originalContent !== null ? { original: { language: row.originalLanguage, content: row.originalContent } } : {}),
  // Which greeting is for the team's analytics. The visitor only needs to know it came from the website.
  ...(row.greeting ? { greeting: true } : {}),
  // A flow's question: its step and buttons only. Which flow is for the team.
  ...visitorFlow(row.flowJson ?? null),
});

function visitorFlow(json: string | null): { flow?: { stepId: string; choices: { id: string; label: string }[] } } {
  const flow = parseFlowJson(json);
  return flow?.choices ? { flow: { stepId: flow.stepId, choices: flow.choices.map((c) => ({ id: c.id, label: c.label })) } } : {};
}

/** Of the members with an open socket, how many have not set themselves away. */
export const availableMembers = (db: Database, workspaceId: string, memberIds: string[]): Promise<number> => countAvailableMembers(db, workspaceId, memberIds);

/** For the setup checklist. */
export const widgetSeen = (deps: Pick<AuthDeps, 'db'>, websiteId: string): Promise<void> => markWidgetSeen(deps.db, websiteId);

export const websiteForWidget = (deps: Pick<AuthDeps, 'db'>, websiteKey: string): Promise<PublicWebsite | null> => findWebsiteByKey(deps.db, websiteKey);

/**
 * Fails closed: a website that asked for this keeps new visitors out while the check cannot run, because the
 * alternative is that an outage opens the door. Visitors it already knows carry on.
 */
async function assertHuman(deps: Pick<AuthDeps, 'turnstile'>, token: string | undefined, ip: string, origin: string): Promise<void> {
  const unavailable = () => new AppError(503, 'turnstile_unavailable', 'New chats cannot start just now. Please try again soon');
  if (!deps.turnstile) throw unavailable();
  if (!token) throw new AppError(403, 'turnstile_required', 'This website asks new visitors to pass a check first');
  // A token solved on another site, even one with our site key, does not count here.
  const passed = await deps.turnstile.verify(token, ip, new URL(origin).hostname).catch(() => {
    throw unavailable();
  });
  if (!passed) throw new AppError(403, 'turnstile_failed', 'That check did not pass. Please try again');
}

export async function createVisitorSession(deps: AuthDeps, input: { websiteKey: string; refreshToken?: string | undefined; turnstileToken?: string | undefined; origin: string | undefined; ip: string }) {
  await enforce(deps.limiter, await limitKeyForIp(deps, 'visitor-session-ip', input.ip), LIMITS.visitorSessionIp);
  const website = await findWebsiteByKey(deps.db, input.websiteKey);
  if (!website) throw notFound();
  // Required here, unlike later requests: this is the check that stops other sites starting sessions.
  if (!input.origin || !website.allowedOrigins.includes(input.origin)) throw badOrigin();
  await enforce(deps.limiter, await limitKey('visitor-session-website', website.id), LIMITS.visitorSessionWebsite);

  let refreshToken = input.refreshToken;
  let visitorId = refreshToken ? await resumeVisitor(deps.db, website.id, await hashOpaqueToken(refreshToken)) : null;
  if (!visitorId) {
    if (website.settings.requireTurnstile === true) await assertHuman(deps, input.turnstileToken, input.ip, input.origin);
    refreshToken = generateOpaqueToken();
    visitorId = await createVisitor(deps.db, website, await hashOpaqueToken(refreshToken));
  }

  const now = Math.floor(Date.now() / 1000);
  const accessToken = await signVisitorToken(deps.signingKey, { visitorId, workspaceId: website.workspaceId, websiteId: website.id, installationId: deps.installationId }, now);
  return { visitorId, accessToken, accessTokenExpiresAt: toIso((now + VISITOR_TOKEN_TTL_SECONDS) * 1000), refreshToken: refreshToken! };
}

export async function authenticateVisitor(deps: Pick<AuthDeps, 'db' | 'limiter' | 'verificationKeys' | 'installationId'>, token: string): Promise<VisitorContext> {
  const verified = await verifyVisitorToken(token, deps.verificationKeys, deps.installationId);
  if (!verified.ok) throw unauthorized();
  // Before the database, because protecting it is the point.
  await enforce(deps.limiter, await limitKey('visitor-requests', verified.claims.sub), LIMITS.visitorRequests);
  const ctx = await authorizeVisitor(deps.db, { visitorId: verified.claims.sub, workspaceId: verified.claims.wid, websiteId: verified.claims.site });
  if (!ctx) throw unauthorized();
  return ctx;
}

const DAY_SECONDS = 24 * 60 * 60;

export const WEBSITE_LIMIT_JOB = 'email.website_limit';
export interface WebsiteLimitPayload {
  websiteId: string;
  /** When the website's day ends and visitors can write again. */
  until: string;
  limit: number;
}

/**
 * One email job for each day that reaches the limit, not for each message refused: the count that allows it ends when
 * the website's day does. The visitor is refused in the same way whether or not this works.
 */
async function tellSupervisors(deps: Pick<AuthDeps, 'limiter' | 'limits' | 'emailJobs'>, ctx: VisitorContext, secondsLeft: number): Promise<void> {
  const key = await limitKey('website-limit-notice', ctx.websiteId);
  try {
    if (!(await deps.limiter.consume(key, 1, secondsLeft)).allowed) return;
    const until = new Date(Date.now() + secondsLeft * 1000).toISOString();
    const job: JobEnvelope<WebsiteLimitPayload> = {
      v: 1,
      type: WEBSITE_LIMIT_JOB,
      id: newId('job'),
      idempotencyKey: `${WEBSITE_LIMIT_JOB}:${ctx.websiteId}:${until}`,
      workspaceId: ctx.workspaceId,
      occurredAt: new Date().toISOString(),
      // Later than this, the chat works again and the news would be wrong.
      notAfter: until,
      payload: { websiteId: ctx.websiteId, until, limit: deps.limits.messagesPerWebsitePerDay },
    };
    try {
      await deps.emailJobs.send(job);
    } catch (error) {
      // Not queued, so the next refused message tries again.
      await deps.limiter.reset(key);
      throw error;
    }
  } catch (error) {
    createLogger({ workspaceId: ctx.workspaceId, websiteId: ctx.websiteId }).error('website_limit_notice_failed', { errorName: (error as Error).name });
  }
}

/**
 * The speed limits come first, per visitor, per address because a visitor is free to replace, and per website.
 * The daily limit is what stops messages piling up, because a full database stops every tenant on it. It comes
 * last, so that a message another limit refused does not use up the day. See docs/operations/abuse-limits.md.
 */
async function limitMessage(deps: Pick<AuthDeps, 'limiter' | 'limits' | 'emailJobs'>, ctx: VisitorContext, ip: string, content: string) {
  if (content.length > deps.limits.messageMaxChars) throw new AppError(400, 'message_too_long', `A message can have up to ${deps.limits.messageMaxChars} characters`);
  await enforce(deps.limiter, await limitKey('visitor-message', ctx.visitorId), LIMITS.visitorMessage);
  await enforce(deps.limiter, await limitKeyForIp(deps, 'visitor-message-ip', ip), { limit: deps.limits.messagesPerIpPerMinute, windowSeconds: 60 });
  await enforce(deps.limiter, await limitKey('website-messages', ctx.websiteId), LIMITS.websiteVisitorMessages);
  const today = await deps.limiter.consume(await limitKey('website-messages-day', ctx.websiteId), deps.limits.messagesPerWebsitePerDay, DAY_SECONDS);
  if (!today.allowed) {
    createLogger({ workspaceId: ctx.workspaceId, websiteId: ctx.websiteId }).warn('website_daily_limit_reached');
    await tellSupervisors(deps, ctx, today.retryAfterSeconds);
    throw new AppError(429, 'daily_limit_reached', 'This chat cannot take more messages today', { retryAfterSeconds: today.retryAfterSeconds });
  }
}

/**
 * A visitor's share of the AI today, and their address's, so that one visitor cannot use up the workspace's day for
 * everyone (see docs/operations/abuse-limits.md). Counted after the other limits, so a refused message costs nothing.
 * Past a share the message is still sent: the assistant hands it over, and it is not translated by itself. Each share
 * is counted whether or not the AI would have run, which keeps the count in the limiter and nothing in the database.
 */
async function aiShare(deps: Pick<AuthDeps, 'limiter' | 'limits'>, ctx: VisitorContext, ip: string, content: string): Promise<OverShare | undefined> {
  const { limits, limiter } = deps;
  const [visitorAnswers, ipAnswers, visitorChars, ipChars] = await Promise.all([
    limiter.consume(await limitKey('ai-share-assistant-visitor', ctx.visitorId), limits.assistantMessagesPerVisitorPerDay, DAY_SECONDS),
    limiter.consume(await limitKeyForIp(deps, 'ai-share-assistant-ip', ip), limits.assistantMessagesPerIpPerDay, DAY_SECONDS),
    limiter.consume(await limitKey('ai-share-translation-visitor', ctx.visitorId), limits.translationCharsPerVisitorPerDay, DAY_SECONDS, Math.max(1, content.length)),
    limiter.consume(await limitKeyForIp(deps, 'ai-share-translation-ip', ip), limits.translationCharsPerIpPerDay, DAY_SECONDS, Math.max(1, content.length)),
  ]);
  const assistant = !visitorAnswers.allowed || !ipAnswers.allowed;
  const translation = !visitorChars.allowed || !ipChars.allowed;
  if (!assistant && !translation) return undefined;
  const log = createLogger({ workspaceId: ctx.workspaceId, websiteId: ctx.websiteId });
  if (assistant) log.info('visitor_assistant_share_reached');
  if (translation) log.info('visitor_translation_share_reached');
  return { ...(assistant ? { assistant: true } : {}), ...(translation ? { translation: true } : {}) };
}

export async function updateVisitorProfile(deps: Pick<AuthDeps, 'db' | 'limiter'>, ctx: VisitorContext, input: { name?: string | undefined; email?: string | undefined; phone?: string | undefined; followUpConsent?: boolean | undefined; attributes?: Record<string, string | number | boolean> | undefined }) {
  // Attributes alone is what the widget sends by itself on each page, as it does the page's address, so it shares that bucket.
  const fromThePage = input.attributes !== undefined && input.name === undefined && input.email === undefined && input.phone === undefined && input.followUpConsent === undefined;
  if (fromThePage) await enforce(deps.limiter, await limitKey('website-visitor-pages', ctx.websiteId), LIMITS.websiteVisitorPages);
  else await enforce(deps.limiter, await limitKey('website-visitor-writes', ctx.websiteId), LIMITS.websiteVisitorWrites);
  // A blocked visitor's name and rating are words to the team too (ADR-0045).
  if (ctx.blocked) return;
  await visitorRepositories(deps.db, ctx).profile.update(input);
}

export async function listVisitorConversations(deps: Pick<AuthDeps, 'db'>, ctx: VisitorContext) {
  return { data: (await visitorRepositories(deps.db, ctx).conversations.list()).map(toConversation) };
}

/** A tag that is not one is dropped, not refused: a message matters more than its language (ADR-0024). */
const visitorLanguage = (tag: string | undefined) => (tag === undefined ? undefined : (canonicalLanguage(tag) ?? undefined));

/** The words of the greeting a visitor answered, from the website's settings: never what the visitor sent. An unknown one is ignored. */
const answeredGreeting = async (repos: ReturnType<typeof visitorRepositories>, greetingId: string | undefined) => (greetingId ? ((await repos.greeting(greetingId)) ?? undefined) : undefined);

/**
 * The chatbot flow whose opening the visitor answered (ADR-0042 step 2): the greeting's, or the website's welcome flow
 * when they answered it. Always from the website's settings, never from what the visitor sent.
 */
async function answeredOpening(db: AuthDeps['db'], ctx: VisitorContext, repos: ReturnType<typeof visitorRepositories>, input: { greeting: AnsweredGreeting | undefined; welcomeFlow: boolean | undefined; clientMessageId: string }) {
  const flowId = input.greeting ? input.greeting.flowId : input.welcomeFlow ? await repos.welcomeFlowId() : null;
  return answeredFlowOpening(db, { workspaceId: ctx.workspaceId, flowId, visitorId: ctx.visitorId, clientMessageId: input.clientMessageId });
}

/**
 * A member's message the visitor answered (ADR-0032 part 3), from the token the website's SiteVisitors object gave
 * their tab. Only its signature makes it the member's. One for another website, or expired, is ignored, as an
 * unknown greeting is: the visitor's own words matter more. So is one used up: the token is not tied to the tab it
 * was sent to, so without a count it could start any number of conversations in the member's name for an hour.
 * A few uses allow for the widget sending again after a failure.
 */
const INVITE_USES = { limit: 3, windowSeconds: INVITE_TTL_SECONDS } as const;

async function answeredInvite(deps: Pick<AuthDeps, 'verificationKeys' | 'installationId' | 'limiter'>, ctx: VisitorContext, token: string | undefined): Promise<AnsweredInvite | undefined> {
  if (!token) return undefined;
  const verified = await verifyInvite(token, deps.verificationKeys, deps.installationId);
  if (!verified.ok || verified.claims.wid !== ctx.workspaceId || verified.claims.site !== ctx.websiteId) return undefined;
  const uses = await deps.limiter.consume(await limitKey('invite-uses', verified.claims.jti), INVITE_USES.limit, INVITE_USES.windowSeconds);
  if (!uses.allowed) return undefined;
  return { id: verified.claims.jti, memberId: verified.claims.sub, content: verified.claims.msg };
}

/**
 * What a blocked visitor's widget is told (ADR-0045): that the message arrived. It is stored nowhere. Its place is the
 * conversation's last, so that the team's next message, which has the next, still counts as new.
 */
const droppedMessage = (ctx: VisitorContext, input: { clientMessageId: string; content: string }, at: { conversationId: string; seq: number }, attachmentsJson = '[]') =>
  toMessage(
    { id: newId('message'), conversationId: at.conversationId, seq: at.seq, clientMessageId: input.clientMessageId, senderType: 'visitor', senderName: null, type: attachmentsJson === '[]' ? 'text' : 'file', content: input.content, createdAt: Date.now(), attachmentsJson, assistantKind: null, assistantCustom: null, originalLanguage: null, originalContent: null, greeting: null },
    ctx,
  );

export async function createVisitorConversation(deps: Pick<AuthDeps, 'db' | 'limiter' | 'limits' | 'emailJobs' | 'verificationKeys' | 'installationId'>, ctx: VisitorContext, input: { clientMessageId: string; content: string; helpArticleId?: string | undefined; language?: string | undefined; greetingId?: string | undefined; invite?: string | undefined; welcomeFlow?: true | undefined; flowChoice?: { stepId: string; choiceId: string } | undefined }, ip: string) {
  await limitMessage(deps, ctx, ip, input.content);
  if (ctx.blocked) {
    const id = newId('conversation');
    const message = droppedMessage(ctx, input, { conversationId: id, seq: 1 });
    return { created: true, messageId: message.id, conversation: { id, status: 'open' as const, lastSeq: 1, readSeq: 0, agentReadSeq: 0, rating: null, createdAt: message.createdAt, message } };
  }
  const overShare = await aiShare(deps, ctx, ip, input.content);
  const repos = visitorRepositories(deps.db, ctx);
  const { greetingId, invite, welcomeFlow, ...rest } = input;
  const answered = await answeredInvite(deps, ctx, invite);
  const greeting = answered ? undefined : await answeredGreeting(repos, greetingId);
  const flowOpening = answered ? undefined : await answeredOpening(deps.db, ctx, repos, { greeting, welcomeFlow, clientMessageId: input.clientMessageId });
  const { created, conversation, message } = await repos.conversations.create({ ...rest, language: visitorLanguage(input.language), ...(answered ? { invite: answered } : { greeting, flowOpening }), overShare });
  return { created, messageId: message.id, conversation: { ...toConversation(conversation), message: toMessage(message, ctx) } };
}

/** `files` is where messages in file storage are read from (ADR-0049). The visitor gets the public ones only. */
export async function listVisitorMessages(deps: Pick<AuthDeps, 'db'>, ctx: VisitorContext, conversationId: string, input: { afterSeq?: number | undefined; beforeSeq?: number | undefined; limit: number }, files: StoredMessageFiles) {
  if (input.afterSeq !== undefined && input.beforeSeq !== undefined) throw new AppError(400, 'validation_failed', 'Use afterSeq or beforeSeq, not both');
  const repos = visitorRepositories(deps.db, ctx);
  if (!(await repos.conversations.get(conversationId))) throw notFound();
  return { data: (await repos.messages.list(conversationId, input, files)).map((row) => toMessage(row, ctx)) };
}

export async function sendVisitorMessage(deps: Pick<AuthDeps, 'db' | 'limiter' | 'limits' | 'emailJobs' | 'verificationKeys' | 'installationId'>, ctx: VisitorContext, conversationId: string, input: { clientMessageId: string; content: string; attachmentIds?: string[] | undefined; language?: string | undefined; greetingId?: string | undefined; invite?: string | undefined; flowChoice?: { stepId: string; choiceId: string } | undefined; welcomeFlow?: true | undefined }, ip: string) {
  await limitMessage(deps, ctx, ip, input.content);
  if (ctx.blocked) {
    const repos = visitorRepositories(deps.db, ctx);
    const conversation = await repos.conversations.get(conversationId);
    if (!conversation) throw notFound();
    return { created: true, message: droppedMessage(ctx, input, { conversationId, seq: conversation.lastSeq }, input.attachmentIds?.length ? await repos.attachments.waiting(input.attachmentIds) : '[]') };
  }
  const overShare = await aiShare(deps, ctx, ip, input.content);
  const repos = visitorRepositories(deps.db, ctx);
  const { attachmentIds, language, greetingId, invite, welcomeFlow, ...rest } = input;
  const answered = await answeredInvite(deps, ctx, invite);
  const greeting = answered ? undefined : await answeredGreeting(repos, greetingId);
  const flowOpening = answered ? undefined : await answeredOpening(deps.db, ctx, repos, { greeting, welcomeFlow, clientMessageId: input.clientMessageId });
  const result = await repos.messages.send(conversationId, { ...rest, language: visitorLanguage(language), ...(answered ? { invite: answered } : { greeting, flowOpening }), ...(attachmentIds?.length ? { attachmentIds: [...new Set(attachmentIds)] } : {}), overShare });
  if (result.outcome === 'not_found') throw notFound();
  if (result.outcome === 'invalid_attachments') throw new AppError(400, 'invalid_attachments', 'A file on this message was not uploaded by you to this conversation, or has already been sent');
  if (result.outcome === 'conflict') throw new AppError(409, 'client_message_id_taken', 'Send this message again with a new clientMessageId');
  return { created: result.outcome === 'created', message: toMessage(result.message, ctx) };
}

export async function markVisitorConversationRead(deps: Pick<AuthDeps, 'db' | 'limiter'>, ctx: VisitorContext, conversationId: string, input: { deliveredSeq: number; readSeq: number }) {
  await enforce(deps.limiter, await limitKey('website-visitor-writes', ctx.websiteId), LIMITS.websiteVisitorWrites);
  const position = await visitorRepositories(deps.db, ctx).messages.markRead(conversationId, input);
  if (!position) throw notFound();
  return position;
}

export const VISITOR_PAGE_MAX_CHARS = 500;

/**
 * What is kept of a page's address: where it is, and nothing of what was typed or passed along. A query or
 * fragment often carries a name, an email address, a token or a search, so both go. Null for anything that is
 * not a web page.
 */
export function pageToKeep(url: string): { url: string; origin: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return { url: `${parsed.origin}${parsed.pathname}`.slice(0, VISITOR_PAGE_MAX_CHARS), origin: parsed.origin };
}

/** Over the limit, a page view is dropped without complaint: the widget has nothing useful to do with an error. */
export async function setVisitorPage(deps: Pick<AuthDeps, 'db' | 'limiter'>, ctx: VisitorContext, conversationId: string, url: string): Promise<void> {
  await enforce(deps.limiter, await limitKey('website-visitor-pages', ctx.websiteId), LIMITS.websiteVisitorPages);
  const repos = visitorRepositories(deps.db, ctx);
  // Whose conversation it is comes first, so that someone else's answers 404 whatever they send.
  if (!(await repos.conversations.get(conversationId))) throw notFound();
  if (ctx.blocked) return;
  const invalid = () => new AppError(400, 'invalid_page', 'The page must be an address on the website the widget is on');
  const page = pageToKeep(url);
  if (!page) throw invalid();
  if (!(await repos.page.set(conversationId, page.url, page.origin))) throw invalid();
}

/** A thumbs up or down for a resolved conversation, with a comment if the visitor leaves one. It replaces the last. */
export async function rateVisitorConversation(deps: Pick<AuthDeps, 'db' | 'limiter'>, ctx: VisitorContext, conversationId: string, input: { rating: 'good' | 'bad'; comment?: string | undefined }): Promise<void> {
  await enforce(deps.limiter, await limitKey('website-visitor-ratings', ctx.websiteId), LIMITS.websiteVisitorRatings);
  const repos = visitorRepositories(deps.db, ctx);
  // Whose conversation it is comes first, so that someone else's answers 404 whatever they send.
  if (!(await repos.conversations.get(conversationId))) throw notFound();
  if (ctx.blocked) return;
  if (!(await repos.rating.set(conversationId, input.rating, input.comment || null))) {
    throw new AppError(409, 'rating_not_open', 'A conversation can be rated while it is resolved, on a website that asks for ratings');
  }
}

export async function createVisitorTicket(deps: Pick<AuthDeps, 'db' | 'signingKey' | 'installationId'>, ctx: VisitorContext, conversationId: string, origin: string | undefined) {
  if (!(await visitorRepositories(deps.db, ctx).conversations.get(conversationId))) throw notFound();
  return issueTicket(deps, { kind: 'visitor', sub: ctx.visitorId, wid: ctx.workspaceId, conv: conversationId, until: visitorSocketUntil(), ...(origin ? { org: origin } : {}), iss: deps.installationId });
}

/**
 * Who decides whether the widget shows "Powered by OpenChat" (ADR-0051): `off`, the installation turned it off for
 * everyone; `required`, the installation requires it for this workspace; `optional`, each website decides.
 */
export type WidgetCreditMode = 'off' | 'required' | 'optional';

export function widgetCreditMode(installation: string | undefined, required: boolean): WidgetCreditMode {
  if (installation === 'off') return 'off';
  return required ? 'required' : 'optional';
}

/** Whether a website's widget shows the line. */
export function widgetCreditShown(settings: Record<string, unknown> | undefined, mode: WidgetCreditMode): boolean {
  if (mode === 'off') return false;
  return mode === 'required' || settings?.hideCredit !== true;
}

/** For the dashboard, which offers the switch only when the website decides. */
export const widgetCreditFor = async (db: Database, workspaceId: string, installation: string | undefined): Promise<WidgetCreditMode> =>
  installation === 'off' ? 'off' : widgetCreditMode(installation, await workspaceCreditRequired(db, workspaceId));
