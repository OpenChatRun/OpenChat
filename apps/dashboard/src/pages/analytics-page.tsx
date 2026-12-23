import type { Analytics } from '@openchat/api-client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { csv, saveFile } from '../csv';
import { Initials } from '../icons';
import { intlLocale, t, tn } from '../i18n';
import { teamsKey } from '../inbox/inbox-panel';

const PERIODS = [7, 30, 90] as const;
type Period = (typeof PERIODS)[number];

/** A wait as people say it: seconds under a minute, then minutes, hours, and days from two days on. */
export function duration(seconds: number): string {
  const [value, unit] = seconds < 60 ? [seconds, 'second'] : seconds < 3600 ? [seconds / 60, 'minute'] : seconds < 172_800 ? [seconds / 3600, 'hour'] : [seconds / 86_400, 'day'];
  return new Intl.NumberFormat(intlLocale(), { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: value < 10 && unit !== 'second' ? 1 : 0 }).format(value);
}

export const percent = (part: number, whole: number) => new Intl.NumberFormat(intlLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(whole === 0 ? 0 : part / whole);
// A date with no time is read as UTC, and shown as UTC, so that it stays the day the server named.
const dayLabel = (date: string, style: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlLocale(), { ...style, timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

/** How a number moved since the period before, or nothing if there was none to compare with. */
function versus(now: number | null, before: number | null | undefined, show: (value: number) => string): string | undefined {
  if (before === undefined || before === null) return undefined;
  const moved = now === null || before === 0 ? '' : `${new Intl.NumberFormat(intlLocale(), { style: 'percent', maximumFractionDigits: 0, signDisplay: 'exceptZero' }).format((now - before) / before)} · `;
  return `${moved}${t('analyticsBefore', { value: show(before) })}`;
}

function Tile({ label, value, detail, before }: { label: string; value: string; detail?: string | undefined; before?: string | undefined }) {
  return (
    <div className="card">
      <div className="text-xs font-medium text-slate-600 dark:text-slate-400">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {detail && <div className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">{detail}</div>}
      {before && <div className="mt-0.5 text-xs text-slate-600 tabular-nums dark:text-slate-400">{before}</div>}
    </div>
  );
}

/** One bar a day. The whole column is the target, and the day under the pointer, or in focus, is named above. */
function DailyChart({ days }: { days: Analytics['days'] }) {
  const [active, setActive] = useState<number | null>(null);
  const top = Math.max(1, ...days.map((day) => day.started));
  const shown = active === null ? null : days[active];
  const number = new Intl.NumberFormat(intlLocale());
  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">{t('analyticsPerDay')}</h2>
        <p className="text-xs text-slate-600 tabular-nums dark:text-slate-400" aria-live="polite">
          {shown ? `${dayLabel(shown.date, { dateStyle: 'full' })}: ${number.format(shown.started)}` : ' '}
        </p>
      </div>
      <div className="flex gap-2">
        <div className="flex h-40 flex-col justify-between text-end text-xs text-slate-500 tabular-nums dark:text-slate-400" aria-hidden="true">
          <span>{number.format(top)}</span>
          <span>0</span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex h-40 items-stretch border-b border-slate-200 dark:border-slate-800" onMouseLeave={() => setActive(null)}>
            {days.map((day, index) => (
              <button
                key={day.date}
                type="button"
                className={`group flex min-w-0 flex-1 cursor-default items-end justify-center px-px focus:outline-none ${active === index ? 'bg-slate-100 dark:bg-slate-900' : ''}`}
                aria-label={`${dayLabel(day.date, { dateStyle: 'long' })}: ${number.format(day.started)}`}
                onMouseEnter={() => setActive(index)}
                onFocus={() => setActive(index)}
                onBlur={() => setActive(null)}
              >
                <span
                  className={`w-full max-w-6 bg-brand-500 ${days.length > 31 ? 'rounded-t-xs' : 'rounded-t'} ${active === index ? 'opacity-100' : 'opacity-90'}`}
                  // A day with something always shows, however tall the tallest day is.
                  style={{ height: day.started === 0 ? 0 : `max(2px, ${(day.started / top) * 100}%)` }}
                />
              </button>
            ))}
          </div>
          <div className="mt-1 flex justify-between text-xs text-slate-500 dark:text-slate-400" aria-hidden="true">
            <span>{dayLabel(days[0]!.date, { month: 'short', day: 'numeric' })}</span>
            <span>{dayLabel(days[days.length - 1]!.date, { month: 'short', day: 'numeric' })}</span>
          </div>
        </div>
      </div>
      <details className="text-sm">
        <summary className="link cursor-pointer text-xs">{t('analyticsShowTable')}</summary>
        <table className="mt-2 w-full max-w-sm text-start text-xs tabular-nums">
          <thead>
            <tr className="text-slate-600 dark:text-slate-400">
              <th scope="col" className="py-1 font-medium">{t('analyticsDate')}</th>
              <th scope="col" className="py-1 text-end font-medium">{t('analyticsStarted')}</th>
            </tr>
          </thead>
          <tbody>
            {days.map((day) => (
              <tr key={day.date} className="border-t border-slate-200 dark:border-slate-800">
                <td className="py-1">{dayLabel(day.date, { dateStyle: 'medium' })}</td>
                <td className="py-1 text-end">{number.format(day.started)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/** When conversations start: a row a weekday, a column an hour, darker for more. The one under the pointer is named above. */
function BusiestHours({ hours }: { hours: NonNullable<Analytics['hours']> }) {
  const [active, setActive] = useState<[number, number] | null>(null);
  const counts = new Map(hours.map((row) => [row.weekday * 24 + row.hour, row.started]));
  const at = (weekday: number, hour: number) => counts.get(weekday * 24 + hour) ?? 0;
  const busiest = hours.reduce((most, row) => (row.started > most.started ? row : most), hours[0]!);
  // 4 January 1970 was a Sunday.
  const day = (weekday: number, style: 'long' | 'short') => new Intl.DateTimeFormat(intlLocale(), { weekday: style, timeZone: 'UTC' }).format(new Date(Date.UTC(1970, 0, 4 + weekday)));
  const time = (hour: number) => new Intl.DateTimeFormat(intlLocale(), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(Date.UTC(1970, 0, 1, hour)));
  const number = new Intl.NumberFormat(intlLocale());
  const shown = active ?? [busiest.weekday, busiest.hour];
  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="busiest-hours" className="text-sm font-semibold">{t('analyticsBusiest')}</h2>
        <p className="text-xs text-slate-600 tabular-nums dark:text-slate-400">{day(shown[0], 'long')}, {time(shown[1])}: {number.format(at(shown[0], shown[1]))}</p>
      </div>
      <table className="w-full table-fixed border-separate border-spacing-0.5 text-xs" aria-labelledby="busiest-hours" aria-describedby="busiest-hours-help" onMouseLeave={() => setActive(null)}>
        <thead>
          <tr className="text-slate-600 dark:text-slate-400">
            <td className="w-10" />
            {Array.from({ length: 24 }, (_, hour) => (
              <th key={hour} scope="col" className="overflow-visible p-0 text-start font-normal whitespace-nowrap">
                {hour % 6 === 0 ? <span aria-hidden="true">{time(hour)}</span> : null}
                <span className="sr-only">{time(hour)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[1, 2, 3, 4, 5, 6, 0].map((weekday) => (
            <tr key={weekday}>
              <th scope="row" className="truncate p-0 text-start font-normal text-slate-600 dark:text-slate-400">{day(weekday, 'short')}</th>
              {Array.from({ length: 24 }, (_, hour) => {
                const count = at(weekday, hour);
                return (
                  <td key={hour} className="relative h-6 rounded-sm bg-slate-100 p-0 dark:bg-slate-800" onMouseEnter={() => setActive([weekday, hour])}>
                    {count > 0 && <span className="absolute inset-0 rounded-sm bg-brand-500" style={{ opacity: 0.2 + 0.8 * (count / busiest.started) }} aria-hidden="true" />}
                    <span className="sr-only">{count}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p id="busiest-hours-help" className="text-xs text-slate-600 dark:text-slate-400">{t('analyticsBusiestHelp')}</p>
    </div>
  );
}

/** For supervisors: it names each member's replies. The API refuses anyone else. */
export function AnalyticsPage({ workspaceId, isSupervisor }: { workspaceId: string; isSupervisor: boolean }) {
  const [days, setDays] = useState<Period>(7);
  const [team, setTeam] = useState('');
  const [comparing, setComparing] = useState(true);
  const teams = useQuery({ queryKey: teamsKey(workspaceId), queryFn: () => api.listTeams(workspaceId), enabled: isSupervisor });
  const analytics = useQuery({
    queryKey: ['analytics', workspaceId, days, team],
    queryFn: () => api.getAnalytics(workspaceId, { days, utcOffsetMinutes: -new Date().getTimezoneOffset(), ...(team ? { team } : {}) }),
    enabled: isSupervisor,
    placeholderData: keepPreviousData,
  });
  const members = useQuery({ queryKey: ['members', workspaceId], queryFn: () => api.listMembers(workspaceId), enabled: isSupervisor });
  // A greeting is named by its words, from the website's settings. One since removed keeps only its count.
  const websites = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId), enabled: isSupervisor && (analytics.data?.greetings.length ?? 0) > 0 });
  if (!isSupervisor) return <p className="card text-sm">{t('supervisorAnalytics')}</p>;

  const data = analytics.data;
  const number = new Intl.NumberFormat(intlLocale());
  const nameOf = (memberId: string) => members.data?.data.find((member) => member.id === memberId)?.name ?? null;
  const previous = comparing && (data?.previous?.started ?? 0) > 0 ? data?.previous : undefined;
  const download = (shown: Analytics) => {
    const past = shown.previous;
    const seconds = `${t('analyticsFirstReply')} (s)`;
    const rows = [
      ['', t('analyticsThisPeriod'), t('analyticsPeriodBefore')],
      [t('analyticsStarted'), shown.started, past?.started ?? null],
      [t('analyticsReplied'), shown.replied, past?.replied ?? null],
      [seconds, shown.medianFirstReplySeconds, past?.medianFirstReplySeconds ?? null],
      [t('analyticsResolved'), shown.resolved, past?.resolved ?? null],
      [t('ratedGood'), shown.ratedGood, past?.ratedGood ?? null],
      [t('ratedBad'), shown.ratedBad, past?.ratedBad ?? null],
      [t('analyticsAssistant'), shown.assistantAnswered, past?.assistantAnswered ?? null],
      [],
      [t('analyticsDate'), t('analyticsStarted')],
      ...shown.days.map((day) => [day.date, day.started]),
      [],
      [t('name'), t('analyticsReplies'), t('analyticsStarted')],
      ...shown.members.map((row) => [nameOf(row.memberId) ?? t('analyticsFormerMember'), row.replies, row.conversations]),
    ];
    saveFile(new Blob([csv(rows)], { type: 'text/csv;charset=utf-8' }), `openchat-${shown.days[0]!.date}-${shown.days.at(-1)!.date}.csv`);
  };
  const greetingText = (id: string) => websites.data?.data.flatMap((website) => website.settings.greetings ?? []).find((greeting) => greeting.id === id)?.message ?? null;
  return (
    <section className="space-y-4" aria-label={t('sectionAnalytics')}>
      {analytics.error && <p className="error" role="alert">{errorMessage(analytics.error)}</p>}
      <div className="tabs" role="group" aria-label={t('analyticsPeriod')}>
        {PERIODS.map((period) => (
          <button key={period} type="button" className="tab" aria-pressed={days === period} onClick={() => setDays(period)}>
            {tn('analyticsLastDays', period)}
          </button>
        ))}
      </div>
      {/* By the team a conversation has now (ADR-0031). Only offered once there are teams. */}
      {(teams.data?.data.length ?? 0) > 0 && (
        <label className="flex items-center gap-2 text-sm">
          <span>{t('teamFilter')}</span>
          <select className="field w-auto" value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">{t('allTeams')}</option>
            {teams.data!.data.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={comparing} onChange={(e) => setComparing(e.target.checked)} />
          {t('analyticsCompare')}
        </label>
        <button type="button" className="button-quiet ms-auto" disabled={!data || analytics.isPlaceholderData || members.isPending} onClick={() => data && download(data)}>{t('analyticsDownload')}</button>
      </div>
      {analytics.isPending && <p className="text-sm" role="status">{t('loading')}</p>}
      {data && (
        <>
          {data.truncated && <p className="error">{t('analyticsTruncated')}</p>}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile label={t('analyticsStarted')} value={number.format(data.started)} before={versus(data.started, previous?.started, number.format)} />
            <Tile label={t('analyticsReplied')} value={number.format(data.replied)} detail={t('analyticsOfStarted', { percent: percent(data.replied, data.started) })} before={versus(data.replied, previous?.replied, number.format)} />
            <Tile label={t('analyticsFirstReply')} value={data.medianFirstReplySeconds === null ? '–' : duration(data.medianFirstReplySeconds)} before={versus(data.medianFirstReplySeconds, previous?.medianFirstReplySeconds, duration)} />
            <Tile label={t('analyticsResolved')} value={number.format(data.resolved)} detail={t('analyticsOfStarted', { percent: percent(data.resolved, data.started) })} before={versus(data.resolved, previous?.resolved, number.format)} />
            {data.ratedGood + data.ratedBad > 0 && (
              <Tile label={t('analyticsRatings')} value={percent(data.ratedGood, data.ratedGood + data.ratedBad)} detail={t('analyticsRatingsDetail', { good: number.format(data.ratedGood), bad: number.format(data.ratedBad) })} />
            )}
            {data.assistantAnswered > 0 && (
              <Tile label={t('analyticsAssistant')} value={number.format(data.assistantAnswered)} detail={t('analyticsAssistantOnly', { count: number.format(data.assistantOnly) })} />
            )}
            {templatesSent(data.whatsappTemplates) > 0 && (
              <Tile
                label={t('analyticsWhatsAppTemplates')}
                value={number.format(templatesSent(data.whatsappTemplates))}
                detail={t('analyticsWhatsAppTemplatesDetail', { utility: number.format(data.whatsappTemplates!.utility), other: number.format(templatesSent(data.whatsappTemplates) - data.whatsappTemplates!.utility) })}
              />
            )}
          </div>
          <DailyChart days={data.days} />
          {data.hours && data.hours.length > 0 && <BusiestHours hours={data.hours} />}
          <div className="card space-y-2">
            <h2 className="text-sm font-semibold">{t('analyticsByMember')}</h2>
            {data.members.length === 0 ? (
              <p className="text-sm text-slate-600 dark:text-slate-400">{t('analyticsNoReplies')}</p>
            ) : (
              <table className="w-full text-start text-sm">
                <thead>
                  <tr className="text-xs text-slate-600 dark:text-slate-400">
                    <th scope="col" className="py-1 font-medium">{t('name')}</th>
                    <th scope="col" className="py-1 text-end font-medium">{t('analyticsReplies')}</th>
                    <th scope="col" className="py-1 text-end font-medium">{t('analyticsStarted')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.members.map((row) => (
                    <tr key={row.memberId} className="border-t border-slate-200 dark:border-slate-800">
                      <td className="py-2">
                        <span className="flex items-center gap-2">
                          <span className="avatar size-7" aria-hidden="true"><Initials name={nameOf(row.memberId)} /></span>
                          {nameOf(row.memberId) ?? t('analyticsFormerMember')}
                        </span>
                      </td>
                      <td className="py-2 text-end tabular-nums">{number.format(row.replies)}</td>
                      <td className="py-2 text-end tabular-nums">{number.format(row.conversations)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {data.greetings.length > 0 && (
            <div className="card space-y-2">
              <h2 className="text-sm font-semibold">{t('analyticsGreetings')}</h2>
              <table className="w-full text-start text-sm">
                <thead>
                  <tr className="text-xs text-slate-600 dark:text-slate-400">
                    <th scope="col" className="py-1 font-medium">{t('greetingMessage')}</th>
                    <th scope="col" className="py-1 text-end font-medium">{t('analyticsStarted')}</th>
                    <th scope="col" className="py-1 text-end font-medium">{t('analyticsReplied')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.greetings.map((row) => (
                    <tr key={row.id} className="border-t border-slate-200 dark:border-slate-800">
                      <td className="max-w-md py-2 break-words">{greetingText(row.id) ?? <span className="text-slate-600 dark:text-slate-400">{t('analyticsGreetingRemoved')}</span>}</td>
                      <td className="py-2 text-end tabular-nums">{number.format(row.started)}</td>
                      <td className="py-2 text-end tabular-nums">{number.format(row.replied)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.responseTargets && data.responseTargets.targets.length > 0 && (
            <ResponseTimes counts={data.responseTargets} teamName={(id) => teams.data?.data.find((item) => item.id === id)?.name ?? null} number={number} />
          )}
          <p className="text-xs text-slate-600 dark:text-slate-400">{t('analyticsBasis')}</p>
        </>
      )}
    </section>
  );
}

/** WhatsApp templates sent in the period (ADR-0034), whatever Meta's category. An older server sends none. */
function templatesSent(counts: { utility: number; marketing: number; authentication: number; other: number } | undefined): number {
  return counts ? counts.utility + counts.marketing + counts.authentication + counts.other : 0;
}

type TargetCounts = NonNullable<Analytics['responseTargets']>;

/** Response-time clocks met and missed (ADR-0041), by kind, by target and by team. Shown once a target has a clock. */
function ResponseTimes({ counts, teamName, number }: { counts: TargetCounts; teamName: (id: string) => string | null; number: Intl.NumberFormat }) {
  const kindName = (kind: string) => t(kind === 'first_reply' ? 'targetFirstReply' : kind === 'next_reply' ? 'targetNextReply' : 'targetResolution');
  const table = (rows: { key: string; name: string; met: number; missed: number }[], heading: string) => (
    <table className="w-full text-start text-sm">
      <thead>
        <tr className="text-xs text-slate-600 dark:text-slate-400">
          <th scope="col" className="py-1 font-medium">{heading}</th>
          <th scope="col" className="py-1 text-end font-medium">{t('analyticsTargetsMet')}</th>
          <th scope="col" className="py-1 text-end font-medium">{t('analyticsTargetsMissed')}</th>
          <th scope="col" className="py-1 text-end font-medium">{t('analyticsTargetsRate')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key} className="border-t border-slate-200 dark:border-slate-800">
            <td className="py-2 break-words">{row.name}</td>
            <td className="py-2 text-end tabular-nums">{number.format(row.met)}</td>
            <td className="py-2 text-end tabular-nums">{number.format(row.missed)}</td>
            <td className="py-2 text-end tabular-nums">{row.met + row.missed > 0 ? percent(row.met, row.met + row.missed) : '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <div className="card space-y-3">
      <h2 className="text-sm font-semibold">{t('analyticsTargets')}</h2>
      {table(counts.kinds.filter((k) => k.met + k.missed > 0).map((k) => ({ key: k.kind, name: kindName(k.kind), met: k.met, missed: k.missed })), t('analyticsTargetsKind'))}
      {counts.targets.length > 1 && table(counts.targets.map((row) => ({ key: row.targetId, name: row.targetName, met: row.met, missed: row.missed })), t('analyticsTargetsTarget'))}
      {counts.teams.some((row) => row.teamId !== null) &&
        table(counts.teams.map((row) => ({ key: row.teamId ?? '', name: row.teamId === null ? t('analyticsTargetsNoTeam') : (teamName(row.teamId) ?? '…'), met: row.met, missed: row.missed })), t('analyticsTargetsTeam'))}
    </div>
  );
}
