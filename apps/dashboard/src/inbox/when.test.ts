import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '../i18n';
import { dayOf, listTime } from './when';

// Local times throughout, as the member's own calendar is what counts.
const now = new Date(2026, 11, 22, 9, 0).getTime();
const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();

describe('when a message was written', () => {
  afterEach(() => setLocale('en'));

  it('shortens as it goes back', () => {
    expect(listTime(at(2026, 11, 22, 8, 5), now)).toMatch(/08:05/);
    expect(listTime(at(2026, 11, 21, 23, 59), now)).toBe('Yesterday');
    expect(listTime(at(2026, 11, 18, 12, 0), now)).toBe('Fri');
    expect(listTime(at(2026, 11, 1, 12, 0), now)).toBe('Dec 1');
    expect(listTime(at(2025, 11, 1, 12, 0), now)).toBe('Dec 1, 2025');
  });

  it('treats a moment ahead of this clock as today', () => {
    expect(dayOf(at(2026, 11, 23, 0, 1), now)).toBe('Today');
  });

  it('names the day over its messages, in the language chosen', () => {
    expect(dayOf(at(2026, 11, 21, 23, 59), now)).toBe('Yesterday');
    expect(dayOf(at(2026, 11, 18, 12, 0), now)).toBe('Friday, December 18');
    setLocale('de');
    expect(dayOf(at(2026, 11, 22, 1, 0), now)).toBe('Heute');
  });
});
