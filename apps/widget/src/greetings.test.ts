import { describe, expect, it } from 'vitest';
import { greetingKey, matchesPage, pickGreeting, type Greeting } from './greetings';

const greeting = (id: string, overrides: Partial<Greeting> = {}): Greeting => ({ id, message: `Hello ${id}`, pages: 'all', delaySeconds: 10, ...overrides });
const base = { path: '/', talking: false, online: true, seen: [] as string[] };

describe('matchesPage', () => {
  it('matches every page, a path and what is under it, or one page', () => {
    expect(matchesPage({ pages: 'all' }, '/anything')).toBe(true);
    expect(matchesPage({ pages: 'prefix', path: '/pricing' }, '/pricing')).toBe(true);
    expect(matchesPage({ pages: 'prefix', path: '/pricing' }, '/pricing/team')).toBe(true);
    expect(matchesPage({ pages: 'prefix', path: '/pricing' }, '/about')).toBe(false);
    expect(matchesPage({ pages: 'exact', path: '/pricing' }, '/pricing/')).toBe(true);
    expect(matchesPage({ pages: 'exact', path: '/pricing' }, '/pricing/team')).toBe(false);
    expect(matchesPage({ pages: 'exact' }, '/')).toBe(false);
  });
});

describe('pickGreeting', () => {
  const list = [greeting('pricing', { pages: 'prefix', path: '/pricing' }), greeting('everywhere')];

  it("takes the first that matches, in the website's order", () => {
    expect(pickGreeting(list, { ...base, path: '/pricing' })?.id).toBe('pricing');
    expect(pickGreeting(list, { ...base, path: '/about' })?.id).toBe('everywhere');
    expect(pickGreeting(undefined, base)).toBeNull();
  });

  it('shows nothing to a visitor already talking to the team', () => {
    expect(pickGreeting(list, { ...base, talking: true })).toBeNull();
  });

  it('skips one already seen, until its words change', () => {
    const seen = [greetingKey(list[0]!)];
    expect(pickGreeting(list, { ...base, path: '/pricing', seen })?.id).toBe('everywhere');
    const reworded = [greeting('pricing', { pages: 'prefix', path: '/pricing', message: 'New words' }), list[1]!];
    expect(pickGreeting(reworded, { ...base, path: '/pricing', seen })?.id).toBe('pricing');
  });

  it('skips one only for when someone is online, while nobody is', () => {
    const online = [greeting('live', { onlyWhenOnline: true }), greeting('later')];
    expect(pickGreeting(online, base)?.id).toBe('live');
    expect(pickGreeting(online, { ...base, online: false })?.id).toBe('later');
  });
});
