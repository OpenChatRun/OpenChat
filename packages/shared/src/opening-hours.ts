/**
 * A website's opening hours: one period a day, in the website's own time zone. `days` starts on Monday. A day
 * that is null is closed. `close` may be 24:00.
 */
export interface OpeningHours {
  timeZone: string;
  days: ({ open: string; close: string } | null)[];
}

const MINUTE = 60_000;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const clockMinutes = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The day, Monday being 0, and the minute of that day, on a clock in this time zone. */
function localClock(timeZone: string, at: number): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { day: WEEKDAYS.indexOf(part('weekday')), minute: Number(part('hour')) * 60 + Number(part('minute')) };
}

/**
 * Whether the website is open now, and if not, when it next opens. With no hours it is always open. `opensAt` is
 * null when it is open, and when no day has hours.
 */
export function openingState(hours: OpeningHours | null | undefined, now: number): { open: boolean; opensAt: number | null } {
  if (!hours || !isTimeZone(hours.timeZone)) return { open: true, opensAt: null };
  const local = localClock(hours.timeZone, now);
  const today = hours.days[local.day];
  if (today && clockMinutes(today.open) <= local.minute && local.minute < clockMinutes(today.close)) return { open: true, opensAt: null };
  // Today again at the end, for a website open one day a week whose hours have passed.
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const day = hours.days[(local.day + ahead) % 7];
    if (!day) continue;
    const opens = clockMinutes(day.open);
    if (ahead === 0 && opens <= local.minute) continue;
    let at = Math.floor(now / MINUTE) * MINUTE + (ahead * 1440 + opens - local.minute) * MINUTE;
    // The clocks may change before then, which moves that moment by the size of the change.
    const drift = (((opens - localClock(hours.timeZone, at).minute) % 1440) + 1440) % 1440;
    at += (drift > 720 ? drift - 1440 : drift) * MINUTE;
    return { open: false, opensAt: at };
  }
  return { open: false, opensAt: null };
}

/**
 * The open period that holds `at`, or the next one: [start, end). Null when no day has hours. A period that ends at
 * 24:00 and one that starts at 00:00 the next day are two periods, which the callers below join by walking on.
 */
function openPeriod(hours: OpeningHours, at: number): { start: number; end: number } | null {
  const state = openingState(hours, at);
  const start = state.open ? at : state.opensAt;
  if (start === null) return null;
  const local = localClock(hours.timeZone, start);
  const day = hours.days[local.day];
  if (!day) return null;
  let end = Math.floor(start / MINUTE) * MINUTE + (clockMinutes(day.close) - local.minute) * MINUTE;
  const closeMinute = clockMinutes(day.close) % 1440;
  const drift = (((closeMinute - localClock(hours.timeZone, end).minute) % 1440) + 1440) % 1440;
  end += (drift > 720 ? drift - 1440 : drift) * MINUTE;
  return { start, end: Math.max(end, start + MINUTE) };
}

/** Periods looked at before giving up: a year of a website open one hour a week, and more. */
const PERIOD_LIMIT = 4000;

/**
 * The moment `minutes` of open time after `from` (ADR-0041). With no hours, every minute is open. Null when the
 * website has hours but none on any day, or too few to reach the end.
 */
export function addOpenMinutes(hours: OpeningHours | null | undefined, from: number, minutes: number): number | null {
  if (!hours || !isTimeZone(hours.timeZone)) return from + minutes * MINUTE;
  let left = minutes * MINUTE;
  let at = from;
  for (let n = 0; n < PERIOD_LIMIT; n += 1) {
    const period = openPeriod(hours, at);
    if (!period) return null;
    if (period.end - period.start >= left) return period.start + left;
    left -= period.end - period.start;
    at = period.end;
  }
  return null;
}

/** How many minutes of open time lie between two moments. With no hours, all of them. */
export function openMinutesBetween(hours: OpeningHours | null | undefined, from: number, to: number): number {
  if (to <= from) return 0;
  if (!hours || !isTimeZone(hours.timeZone)) return Math.floor((to - from) / MINUTE);
  let total = 0;
  let at = from;
  for (let n = 0; n < PERIOD_LIMIT && at < to; n += 1) {
    const period = openPeriod(hours, at);
    if (!period || period.start >= to) break;
    total += Math.min(period.end, to) - period.start;
    at = period.end;
  }
  return Math.floor(total / MINUTE);
}
