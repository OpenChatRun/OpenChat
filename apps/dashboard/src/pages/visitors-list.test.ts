import { describe, expect, it } from 'vitest';
import { applyChange, dropLeft, groupTabs } from './visitors-list';

const row = (id: string, at: string, extra: Record<string, unknown> = {}) => ({ id, page: '/', onSiteSince: at, onPageSince: at, pages: 1, referrer: null, country: null, language: null, mobile: false, visitorId: null, conversationId: null, contactName: null, ...extra });
const sites = () => [{ websiteId: 's1', name: 'Shop', total: 1, visitors: [row('a', '2026-12-10T10:00:00.000Z', { contactName: 'Ana', conversationId: 'conv_1' })] }];

describe('the Visitors page', () => {
  it('adds a tab that joined, and counts it', () => {
    const next = applyChange(sites(), { type: 'site_visitor.joined', data: { websiteId: 's1', visitor: row('b', '2026-12-10T10:01:00.000Z') } }, 0);
    expect(next[0]!.total).toBe(2);
    expect(next[0]!.visitors.map((v) => v.id)).toEqual(['b', 'a']);
  });

  it('moves a tab to its new page and keeps its name', () => {
    const next = applyChange(sites(), { type: 'site_visitor.updated', data: { websiteId: 's1', visitor: row('a', '2026-12-10T10:02:00.000Z', { page: '/cart', conversationId: 'conv_1' }) } }, 0);
    expect(next[0]!.visitors[0]).toMatchObject({ page: '/cart', contactName: 'Ana' });
    expect(next[0]!.total).toBe(1);
  });

  it('keeps a tab that left for a few seconds, in case the next page brings it back', () => {
    const left = applyChange(sites(), { type: 'site_visitor.left', data: { websiteId: 's1', id: 'a' } }, 1000);
    expect(dropLeft(left, 5000)[0]!.visitors).toHaveLength(1);
    const back = applyChange(left, { type: 'site_visitor.joined', data: { websiteId: 's1', visitor: row('a', '2026-12-10T10:03:00.000Z') } }, 6000);
    expect(dropLeft(back, 20_000)[0]!.visitors).toHaveLength(1);
    expect(dropLeft(left, 11_001)[0]).toMatchObject({ total: 0, visitors: [] });
  });

  it('ignores another website and frames it does not understand', () => {
    expect(applyChange(sites(), { type: 'site_visitor.joined', data: { websiteId: 's2', visitor: row('z', 'x') } }, 0)).toEqual(sites());
    expect(applyChange(sites(), { type: 'site_visitor.joined', data: {} }, 0)).toEqual(sites());
  });

  it('puts one visitor’s tabs together, most recent first', () => {
    const groups = groupTabs([row('a', '2026-12-10T10:00:00.000Z', { visitorId: 'v1' }), row('b', '2026-12-10T10:05:00.000Z'), row('c', '2026-12-10T10:09:00.000Z', { visitorId: 'v1' })]);
    expect(groups.map((g) => [g.key, g.tabs.map((t) => t.id)])).toEqual([['v1', ['c', 'a']], ['b', ['b']]]);
  });
});
