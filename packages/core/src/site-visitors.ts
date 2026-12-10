/** Visitors on the site (ADR-0032 part 2). The list itself lives in each website's SiteVisitors object, never in D1. */
import { repositories, type Database, type WorkspaceContext } from '@openchat/database';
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
