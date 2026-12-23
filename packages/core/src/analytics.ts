/**
 * The Analytics page: what happened to the conversations started in the last days. Everything is counted from those
 * conversations, so the numbers agree with each other. For supervisors, because it shows each member's replies.
 */
import { analyticsRepository, type AnalyticsConversationRow, type AnalyticsTargetRow, type Database, type WorkspaceContext } from '@openchat/database';
import { requireCapability } from './workspaces';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const median = (sorted: number[]) => (sorted.length === 0 ? null : sorted.length % 2 === 1 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2);

/**
 * `days` whole days ending today, where a day is the viewer's: `utcOffsetMinutes` is how far their clock is ahead of
 * UTC now. One offset for the whole period, so a clock change inside it moves that boundary by an hour.
 */
export async function getAnalytics(db: Database, ctx: WorkspaceContext, input: { days: number; utcOffsetMinutes: number; team?: string | undefined }, now = Date.now()) {
  requireCapability(ctx, 'analytics.view');
  const offset = input.utcOffsetMinutes * MINUTE_MS;
  const firstDay = Math.floor((now + offset) / DAY_MS) * DAY_MS - (input.days - 1) * DAY_MS;
  const from = firstDay - offset;
  const repository = analyticsRepository(db, ctx);
  const span = input.days * DAY_MS;
  // The period before ends as far into its last day as this one is into today, so that both had the same time.
  const [{ conversations, members, truncated, templates, targets }, before] = await Promise.all([repository.period(from, now + 1, input.team ?? null), repository.conversations(from - span, now + 1 - span, input.team ?? null)]);
  const hours = new Map<number, number>();

  const days = Array.from({ length: input.days }, (_, n) => ({ date: new Date(firstDay + n * DAY_MS).toISOString().slice(0, 10), started: 0 }));
  const waits: number[] = [];
  let replied = 0;
  let resolved = 0;
  let assistantAnswered = 0;
  let assistantOnly = 0;
  let ratedGood = 0;
  let ratedBad = 0;
  const greetings = new Map<string, { started: number; replied: number }>();
  for (const row of conversations) {
    if (typeof row.greetingId === 'string') {
      const greeting = greetings.get(row.greetingId) ?? { started: 0, replied: 0 };
      greeting.started += 1;
      if (row.firstReplyAt !== null) greeting.replied += 1;
      greetings.set(row.greetingId, greeting);
    }
    const day = days[Math.floor((row.createdAt + offset - firstDay) / DAY_MS)];
    if (day) day.started += 1;
    // Of the week, from Sunday at midnight. 1 January 1970 was a Thursday.
    const hour = (Math.floor((row.createdAt + offset) / HOUR_MS) + 4 * 24) % (7 * 24);
    hours.set(hour, (hours.get(hour) ?? 0) + 1);
    if (row.firstReplyAt !== null) {
      replied += 1;
      waits.push(Math.max(0, row.firstReplyAt - row.createdAt));
    }
    if (row.status === 'resolved' || row.status === 'archived') resolved += 1;
    if (row.rating === 'good') ratedGood += 1;
    else if (row.rating === 'bad') ratedBad += 1;
    if (row.assistant) {
      assistantAnswered += 1;
      if (row.firstReplyAt === null) assistantOnly += 1;
    }
  }
  const wait = median(waits.sort((a, b) => a - b));
  return {
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
    truncated,
    started: conversations.length,
    replied,
    resolved,
    medianFirstReplySeconds: wait === null ? null : Math.round(wait / 1000),
    assistantAnswered,
    assistantOnly,
    ratedGood,
    ratedBad,
    days,
    hours: [...hours].sort(([a], [b]) => a - b).map(([hour, started]) => ({ weekday: Math.floor(hour / 24), hour: hour % 24, started })),
    // Counted up to a limit, two periods cannot be compared.
    ...(truncated || before.truncated ? {} : { previous: summary(before.rows) }),
    members,
    greetings: [...greetings].map(([id, counts]) => ({ id, ...counts })).sort((a, b) => b.started - a.started || (a.id < b.id ? -1 : 1)),
    whatsappTemplates: templateCounts(templates),
    responseTargets: targetCounts(targets),
  };
}

function summary(rows: AnalyticsConversationRow[]) {
  const answered = rows.filter((row) => row.firstReplyAt !== null);
  const wait = median(answered.map((row) => Math.max(0, row.firstReplyAt! - row.createdAt)).sort((a, b) => a - b));
  return {
    started: rows.length,
    replied: answered.length,
    resolved: rows.filter((row) => row.status === 'resolved' || row.status === 'archived').length,
    medianFirstReplySeconds: wait === null ? null : Math.round(wait / 1000),
    assistantAnswered: rows.filter((row) => row.assistant).length,
    ratedGood: rows.filter((row) => row.rating === 'good').length,
    ratedBad: rows.filter((row) => row.rating === 'bad').length,
  };
}

/** Response-time outcomes (ADR-0041 step 2), added up by kind, by target and by team. */
function targetCounts(rows: AnalyticsTargetRow[]) {
  const kinds = (['first_reply', 'next_reply', 'resolution'] as const).map((kind) => ({ kind, met: 0, missed: 0 }));
  const targets = new Map<string, { targetId: string; targetName: string; met: number; missed: number }>();
  const teams = new Map<string | null, { teamId: string | null; met: number; missed: number }>();
  for (const row of rows) {
    const kind = kinds.find((k) => k.kind === row.kind);
    if (kind) {
      kind.met += row.met;
      kind.missed += row.missed;
    }
    const target = targets.get(row.targetId) ?? { targetId: row.targetId, targetName: row.targetName, met: 0, missed: 0 };
    target.met += row.met;
    target.missed += row.missed;
    targets.set(row.targetId, target);
    const team = teams.get(row.teamId) ?? { teamId: row.teamId, met: 0, missed: 0 };
    team.met += row.met;
    team.missed += row.missed;
    teams.set(row.teamId, team);
  }
  const most = <T extends { met: number; missed: number }>(a: T, b: T) => b.met + b.missed - (a.met + a.missed);
  return { kinds, targets: [...targets.values()].sort(most), teams: [...teams.values()].sort(most) };
}

/** Meta's categories as stored with each template message, in the API's words. Anything else is `other`. */
function templateCounts(rows: { category: string; sent: number }[]) {
  const counts = { utility: 0, marketing: 0, authentication: 0, other: 0 };
  for (const row of rows) {
    const key = row.category === 'utility' || row.category === 'marketing' || row.category === 'authentication' ? row.category : 'other';
    counts[key] += row.sent;
  }
  return counts;
}
