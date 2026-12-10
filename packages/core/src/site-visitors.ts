/** Visitors on the site (ADR-0032 part 2). The list itself lives in each website's SiteVisitors object, never in D1. */
import { SITE_VISITOR_LIMITS, type SiteInviteFrame } from '@openchat/api-contracts';
import { signInvite } from '@openchat/auth';
import { repositories, type Database, type WorkspaceContext } from '@openchat/database';
import { AppError, notFound } from '@openchat/shared';
import { enforce, limitKey, type AuthDeps } from './auth-flows';
import { requireCapability } from './workspaces';

export interface SiteVisitorSnapshotRow {
  id: string;
  page: string;
  onSiteSince: string;
  onPageSince: string;
  pages: number;
  referrer: string | null;
  country: string | null;
  language: string | null;
  mobile: boolean;
  visitorId: string | null;
  conversationId: string | null;
  canWrite?: boolean;
}

export type ReadSiteVisitors = (websiteId: string) => Promise<{ total: number; visitors: SiteVisitorSnapshotRow[] }>;

/** Whether a website's widget should connect, given the installation's switches. */
export function siteVisitorsOn(settings: Record<string, unknown> | undefined, installation: { visitorPage?: string | undefined; visitorList?: string | undefined; bound: boolean }): boolean {
  return settings?.showVisitors === true && installation.bound && installation.visitorPage !== 'off' && installation.visitorList !== 'off';
}

/** Every website of the workspace with the switch on, each with its list and the names of those who have a conversation. */
export async function listSiteVisitors(db: Database, ctx: WorkspaceContext, read: ReadSiteVisitors, installation: { visitorPage?: string | undefined; visitorList?: string | undefined; bound: boolean }) {
  requireCapability(ctx, 'conversation.view');
  const available = siteVisitorsOn({ showVisitors: true }, installation);
  if (!available) return { available, websites: [] };
  const repos = repositories(db, ctx);
  const websites = (await repos.websites.list()).filter((website) => siteVisitorsOn(website.settings, installation));
  const lists = await Promise.all(websites.map(async (website) => ({ website, list: await read(website.id).catch(() => ({ total: 0, visitors: [] })) })));
  const conversationIds = [...new Set(lists.flatMap(({ list }) => list.visitors.flatMap((visitor) => visitor.conversationId ?? [])))];
  const names = conversationIds.length > 0 ? await repos.conversations.contactNames(conversationIds) : new Map<string, string | null>();
  return {
    available,
    websites: lists.map(({ website, list }) => ({
      websiteId: website.id,
      name: website.name,
      total: list.total,
      // A conversation from another workspace, which a ticket cannot name, would have no name here, and is not linked.
      visitors: list.visitors.map((visitor) => {
        const known = visitor.conversationId !== null && names.has(visitor.conversationId);
        return { ...visitor, conversationId: known ? visitor.conversationId : null, contactName: known ? (names.get(visitor.conversationId!) ?? null) : null };
      }),
    })),
  };
}

/** Whether a member's message reached the tab: gone if it closed, unsupported if its widget cannot show one. */
export type SiteVisitorWriteStatus = 'sent' | 'gone' | 'unsupported';
export type SendToSiteTab = (websiteId: string, tabId: string, frame: string) => Promise<SiteVisitorWriteStatus>;

/** Per member: enough for a busy afternoon, too few to message every visitor on a big site. */
export const SITE_VISITOR_WRITES = { limit: 30, windowSeconds: 60 };

/**
 * A member writes to a visitor who has the site open (ADR-0032 part 3). Nothing is stored: the tab receives the
 * words and a signed token, and the conversation starts, with these words from this member, only if the visitor
 * answers. The member's name goes only where the website shows its team's names.
 */
export async function writeToSiteVisitor(
  deps: Pick<AuthDeps, 'db' | 'limiter' | 'signingKey' | 'installationId'>,
  ctx: WorkspaceContext,
  input: { websiteId: string; tabId: string; content: string },
  send: SendToSiteTab,
  installation: { visitorPage?: string | undefined; visitorList?: string | undefined; bound: boolean },
): Promise<{ status: SiteVisitorWriteStatus }> {
  requireCapability(ctx, 'conversation.reply');
  const repos = repositories(deps.db, ctx);
  const website = (await repos.websites.list()).find((candidate) => candidate.id === input.websiteId);
  if (!website) throw notFound();
  if (!siteVisitorsOn(website.settings, installation)) throw new AppError(404, 'site_visitors_off', 'This website does not show its visitors');
  const content = input.content.trim();
  if (content.length === 0 || content.length > SITE_VISITOR_LIMITS.inviteChars) throw new AppError(400, 'validation_failed', `Write 1 to ${SITE_VISITOR_LIMITS.inviteChars} characters`);
  await enforce(deps.limiter, await limitKey('site-visitor-write', ctx.memberId), SITE_VISITOR_WRITES);
  const member = await repos.members.get(ctx.memberId);
  const showName = (website.settings as { showAgentNames?: unknown } | undefined)?.showAgentNames === true;
  const token = await signInvite(deps.signingKey, { sub: ctx.memberId, wid: ctx.workspaceId, site: website.id, msg: content, iss: deps.installationId });
  const frame: SiteInviteFrame = { v: 1, type: 'invite', data: { token, content, name: showName ? (member?.name ?? null) : null } };
  return { status: await send(website.id, input.tabId, JSON.stringify(frame)) };
}
