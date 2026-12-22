import { intlLocale } from '../i18n';

const DAY_MS = 86_400_000;

/** Whole days between two moments by this device's calendar, so that late last night is yesterday. */
function daysAgo(at: Date, now: Date): number {
  const midnight = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((midnight(now) - midnight(at)) / DAY_MS);
}

const relativeDay = (days: number) => {
  const text = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' }).format(-days, 'day');
  return text.charAt(0).toLocaleUpperCase(intlLocale()) + text.slice(1);
};

/** For a line in the list: the time today, then Yesterday, a weekday within the week, and a date before that. */
export function listTime(iso: string, nowMs: number): string {
  const at = new Date(iso);
  const now = new Date(nowMs);
  const days = daysAgo(at, now);
  // A clock a little behind the server's puts a new message in the future.
  if (days <= 0) return at.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' });
  if (days === 1) return relativeDay(1);
  if (days < 7) return at.toLocaleDateString(intlLocale(), { weekday: 'short' });
  return at.toLocaleDateString(intlLocale(), at.getFullYear() === now.getFullYear() ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

/** The heading over a day's messages in a conversation. */
export function dayOf(iso: string, nowMs: number): string {
  const at = new Date(iso);
  const now = new Date(nowMs);
  const days = daysAgo(at, now);
  if (days <= 1) return relativeDay(Math.max(0, days));
  return at.toLocaleDateString(intlLocale(), { weekday: 'long', day: 'numeric', month: 'long', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }) });
}

/** On pointing at a time. */
export const fullTime = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: 'full', timeStyle: 'short' });
