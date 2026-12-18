import { describe, expect, it } from 'vitest';
import { addOpenMinutes, isTimeZone, openMinutesBetween, openingState, type OpeningHours } from './opening-hours';

const weekdays = (open: string, close: string, timeZone = 'Europe/London'): OpeningHours => ({ timeZone, days: [0, 1, 2, 3, 4].map(() => ({ open, close })).concat([null, null] as never) });
const at = (iso: string) => Date.parse(iso);
const state = (hours: OpeningHours | null, iso: string) => {
  const { open, opensAt } = openingState(hours, at(iso));
  return { open, opensAt: opensAt === null ? null : new Date(opensAt).toISOString() };
};

describe('opening hours', () => {
  it('is always open with no hours, or a time zone nobody knows', () => {
    expect(state(null, '2026-11-24T03:00:00Z')).toEqual({ open: true, opensAt: null });
    expect(state({ timeZone: 'Mars/Olympus', days: [] }, '2026-11-24T03:00:00Z')).toEqual({ open: true, opensAt: null });
    expect(isTimeZone('Europe/London')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
  });

  it('is open from the opening minute to the minute before closing', () => {
    const hours = weekdays('09:00', '17:00');
    // 24 November 2026 is a Tuesday, and London is on UTC.
    expect(state(hours, '2026-11-24T09:00:00Z').open).toBe(true);
    expect(state(hours, '2026-11-24T16:59:59Z').open).toBe(true);
    expect(state(hours, '2026-11-24T17:00:00Z')).toEqual({ open: false, opensAt: '2026-11-25T09:00:00.000Z' });
    expect(state(hours, '2026-11-24T08:59:30Z')).toEqual({ open: false, opensAt: '2026-11-24T09:00:00.000Z' });
  });

  it('skips closed days', () => {
    expect(state(weekdays('09:00', '17:00'), '2026-11-27T18:00:00Z')).toEqual({ open: false, opensAt: '2026-11-30T09:00:00.000Z' });
  });

  it("reads the clock in the website's time zone", () => {
    const hours = weekdays('09:00', '17:00', 'Asia/Tokyo');
    expect(state(hours, '2026-11-24T00:00:00Z').open).toBe(true);
    expect(state(hours, '2026-11-24T08:00:00Z')).toEqual({ open: false, opensAt: '2026-11-25T00:00:00.000Z' });
    // Friday evening in London is already Saturday in Tokyo.
    expect(state(hours, '2026-11-27T16:00:00Z')).toEqual({ open: false, opensAt: '2026-11-30T00:00:00.000Z' });
  });

  it('opens at the right hour after the clocks change', () => {
    // London goes forward on Sunday 28 March 2027, so Monday 09:00 is 08:00 UTC.
    expect(state(weekdays('09:00', '17:00'), '2027-03-26T18:00:00Z')).toEqual({ open: false, opensAt: '2027-03-29T08:00:00.000Z' });
    // And back on Sunday 31 October 2027.
    expect(state(weekdays('09:00', '17:00'), '2027-10-29T18:00:00Z')).toEqual({ open: false, opensAt: '2027-11-01T09:00:00.000Z' });
  });

  it('comes back to the same day a week later, and to nothing when no day has hours', () => {
    const monday: OpeningHours = { timeZone: 'Europe/London', days: [{ open: '09:00', close: '10:00' }, null, null, null, null, null, null] };
    expect(state(monday, '2026-11-23T11:00:00Z')).toEqual({ open: false, opensAt: '2026-11-30T09:00:00.000Z' });
    expect(state({ timeZone: 'Europe/London', days: [null, null, null, null, null, null, null] }, '2026-11-23T11:00:00Z')).toEqual({ open: false, opensAt: null });
  });

  it('stays open through midnight when one day closes at 24:00 and the next opens at 00:00', () => {
    const always: OpeningHours = { timeZone: 'Europe/London', days: Array.from({ length: 7 }, () => ({ open: '00:00', close: '24:00' })) };
    expect(state(always, '2026-11-24T00:00:00Z').open).toBe(true);
    expect(state(always, '2026-11-24T23:59:59Z').open).toBe(true);
  });
});

describe('open time (ADR-0041)', () => {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

  it('counts every minute with no hours', () => {
    expect(iso(addOpenMinutes(null, at('2026-12-18T16:30:00Z'), 60))).toBe('2026-12-18T17:30:00.000Z');
    expect(openMinutesBetween(null, at('2026-12-18T16:30:00Z'), at('2026-12-18T17:30:00Z'))).toBe(60);
  });

  it('carries what is left of a target to the next open day', () => {
    // Friday 18 December 2026, 16:30 in London, open 09:00 to 17:00 on weekdays: 30 minutes on Friday, 30 on Monday.
    const hours = weekdays('09:00', '17:00');
    expect(iso(addOpenMinutes(hours, at('2026-12-18T16:30:00Z'), 60))).toBe('2026-12-21T09:30:00.000Z');
    expect(openMinutesBetween(hours, at('2026-12-18T16:30:00Z'), at('2026-12-21T09:30:00Z'))).toBe(60);
  });

  it('starts at opening for a message sent while closed', () => {
    const hours = weekdays('09:00', '17:00');
    expect(iso(addOpenMinutes(hours, at('2026-12-19T12:00:00Z'), 15))).toBe('2026-12-21T09:15:00.000Z');
    expect(openMinutesBetween(hours, at('2026-12-19T12:00:00Z'), at('2026-12-20T12:00:00Z'))).toBe(0);
  });

  it('follows the time zone and its clock changes', () => {
    // New York, 09:00 to 17:00: Saturday 7 March 2026 16:00 local is 21:00 UTC; clocks go forward on Sunday 8 March.
    const hours = weekdays('09:00', '17:00', 'America/New_York');
    expect(iso(addOpenMinutes(hours, at('2026-03-06T21:00:00Z'), 120))).toBe('2026-03-09T14:00:00.000Z');
  });

  it('runs through days open all day', () => {
    const always: OpeningHours = { timeZone: 'Europe/London', days: Array.from({ length: 7 }, () => ({ open: '00:00', close: '24:00' })) };
    expect(iso(addOpenMinutes(always, at('2026-12-18T23:00:00Z'), 3 * 1440))).toBe('2026-12-21T23:00:00.000Z');
    expect(openMinutesBetween(always, at('2026-12-18T23:00:00Z'), at('2026-12-19T01:00:00Z'))).toBe(120);
  });

  it('gives no time when no day has hours', () => {
    const never: OpeningHours = { timeZone: 'Europe/London', days: [null, null, null, null, null, null, null] };
    expect(addOpenMinutes(never, at('2026-12-18T12:00:00Z'), 10)).toBeNull();
    expect(openMinutesBetween(never, at('2026-12-18T12:00:00Z'), at('2026-12-25T12:00:00Z'))).toBe(0);
  });
});
