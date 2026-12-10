/** The Visitors page's list, kept up to date from the socket's changes (ADR-0032 part 2). */
import type { SiteVisitor, SiteVisitorList } from '@openchat/api-client';

/** Moving to another page closes one socket and opens the next a few seconds later: not leaving. */
const LEAVING_MS = 10_000;

export type Sites = SiteVisitorList['websites'];
export type Row = SiteVisitor & { leaving?: number };

/** A tab's changes, applied to the last list read. */
export function applyChange(sites: Sites, frame: { type: string; data: Record<string, unknown> }, now: number): Sites {
  const websiteId = frame.data.websiteId;
  if (typeof websiteId !== 'string') return sites;
  return sites.map((site) => {
    if (site.websiteId !== websiteId) return site;
    const visitors = site.visitors as Row[];
    if (frame.type === 'site_visitor.left') {
      return { ...site, visitors: visitors.map((row) => (row.id === frame.data.id ? { ...row, leaving: now } : row)) };
    }
    const visitor = frame.data.visitor as SiteVisitor | undefined;
    if (!visitor || typeof visitor.id !== 'string') return site;
    const known = visitors.find((row) => row.id === visitor.id);
    const next: Row = { ...visitor, contactName: known?.contactName ?? null };
    const rest = visitors.filter((row) => row.id !== visitor.id);
    return { ...site, total: known ? site.total : site.total + 1, visitors: [next, ...rest] };
  });
}

/** Rows gone long enough to count as left. */
export function dropLeft(sites: Sites, now: number): Sites {
  return sites.map((site) => {
    const visitors = site.visitors as Row[];
    const kept = visitors.filter((row) => row.leaving === undefined || now - row.leaving < LEAVING_MS);
    return kept.length === visitors.length ? site : { ...site, total: Math.max(kept.length, site.total - (visitors.length - kept.length)), visitors: kept };
  });
}

/** One person's tabs together, when the browser proved who they are. Their most recent page first. */
export function groupTabs(visitors: Row[]): { key: string; tabs: Row[] }[] {
  const groups = new Map<string, Row[]>();
  for (const row of visitors) {
    const key = row.visitorId ?? row.id;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups].map(([key, tabs]) => ({ key, tabs: tabs.sort((a, b) => b.onPageSince.localeCompare(a.onPageSince)) })).sort((a, b) => b.tabs[0]!.onPageSince.localeCompare(a.tabs[0]!.onPageSince));
}

