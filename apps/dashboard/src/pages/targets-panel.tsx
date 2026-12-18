/**
 * Response-time targets (ADR-0041), on the Members page's Targets tab, for supervisors: the list in order, an on/off
 * switch and ↑/↓ for each, and an editor for its times and the conversations it covers.
 */
import type { ResponseTarget, ResponseTargetCondition, ResponseTargetInput } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, tn, type MessageKey } from '../i18n';

const CHANNELS = ['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram'] as const;
type Channel = (typeof CHANNELS)[number];
const channelName = (channel: string) =>
  channel === 'web' ? t('channelWeb') : channel === 'email' ? t('sectionEmail') : channel === 'whatsapp' ? 'WhatsApp' : channel === 'messenger' ? 'Messenger' : channel === 'telegram' ? 'Telegram' : 'Instagram';
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
type Priority = (typeof PRIORITIES)[number];
const priorityName = (p: string) => t(p === 'low' ? 'priorityLow' : p === 'high' ? 'priorityHigh' : p === 'urgent' ? 'priorityUrgent' : 'priorityNormal');

type Unit = 'minutes' | 'hours' | 'days';
const UNIT_MINUTES: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };
const MAX_MINUTES = 43_200;
const unitOf = (minutes: number): Unit => (minutes % 1440 === 0 ? 'days' : minutes % 60 === 0 ? 'hours' : 'minutes');

/** A length of time in words: "1 hour", "2 days". */
export function describeMinutes(minutes: number): string {
  const unit = unitOf(minutes);
  return unit === 'days' ? tn('autoWaitDays', minutes / 1440) : unit === 'hours' ? tn('autoWaitHours', minutes / 60) : tn('autoWaitMinutes', minutes);
}

const TIMES = [
  ['firstReplyMinutes', 'targetFirstReply'],
  ['nextReplyMinutes', 'targetNextReply'],
  ['resolutionMinutes', 'targetResolution'],
] as const satisfies readonly (readonly [keyof Pick<ResponseTarget, 'firstReplyMinutes' | 'nextReplyMinutes' | 'resolutionMinutes'>, MessageKey])[];
type TimeKey = (typeof TIMES)[number][0];

interface TimeDraft {
  /** Empty: no target for this. */
  value: string;
  unit: Unit;
}

interface Draft {
  id: string;
  name: string;
  times: Record<TimeKey, TimeDraft>;
  websiteIds: string[];
  channels: Channel[];
  teamIds: string[];
  priorities: Priority[];
}

const timeDraft = (minutes: number | null, unit: Unit): TimeDraft => (minutes === null ? { value: '', unit } : { value: String(minutes / UNIT_MINUTES[unitOf(minutes)]), unit: unitOf(minutes) });
const blankDraft = (): Draft => ({
  id: '',
  name: '',
  times: { firstReplyMinutes: { value: '1', unit: 'hours' }, nextReplyMinutes: { value: '4', unit: 'hours' }, resolutionMinutes: { value: '', unit: 'days' } },
  websiteIds: [],
  channels: [],
  teamIds: [],
  priorities: [],
});
const draftOf = (target: ResponseTarget): Draft => {
  const of = <T extends ResponseTargetCondition['type']>(type: T) => target.conditions.find((c) => c.type === type) as Extract<ResponseTargetCondition, { type: T }> | undefined;
  return {
    id: target.id,
    name: target.name,
    times: {
      firstReplyMinutes: timeDraft(target.firstReplyMinutes, 'hours'),
      nextReplyMinutes: timeDraft(target.nextReplyMinutes, 'hours'),
      resolutionMinutes: timeDraft(target.resolutionMinutes, 'days'),
    },
    websiteIds: of('website')?.websiteIds ?? [],
    channels: (of('channel')?.channels ?? []) as Channel[],
    teamIds: of('team')?.teamIds ?? [],
    priorities: (of('priority')?.priorities ?? []) as Priority[],
  };
};
/** The minutes typed, null when left empty, or 'bad' when not a whole number from 1 minute to 30 days. */
const minutesOf = (time: TimeDraft): number | null | 'bad' => {
  if (time.value.trim() === '') return null;
  const value = Number(time.value);
  const minutes = value * UNIT_MINUTES[time.unit];
  return Number.isInteger(value) && value > 0 && minutes <= MAX_MINUTES ? minutes : 'bad';
};
const conditionsOf = (draft: Draft): ResponseTargetCondition[] => [
  ...(draft.websiteIds.length ? [{ type: 'website' as const, websiteIds: draft.websiteIds }] : []),
  ...(draft.channels.length ? [{ type: 'channel' as const, channels: draft.channels }] : []),
  ...(draft.teamIds.length ? [{ type: 'team' as const, teamIds: draft.teamIds }] : []),
  ...(draft.priorities.length ? [{ type: 'priority' as const, priorities: draft.priorities }] : []),
];

interface Named {
  id: string;
  name: string;
}

/** "First reply within 1 hour, next reply within 4 hours. For team Billing, urgent." */
export function describeTarget(target: Pick<ResponseTarget, 'firstReplyMinutes' | 'nextReplyMinutes' | 'resolutionMinutes' | 'conditions'>, names: { website: (id: string) => string; team: (id: string) => string }): string {
  const times = TIMES.filter(([key]) => target[key] !== null).map(([key, label]) => t('targetWithin', { what: t(label), time: describeMinutes(target[key]!) }));
  const scope = target.conditions.map((c) => {
    switch (c.type) {
      case 'website':
        return c.websiteIds.map(names.website).join(', ');
      case 'channel':
        return c.channels.map(channelName).join(', ');
      case 'team':
        return c.teamIds.map(names.team).join(', ');
      case 'priority':
        return c.priorities.map(priorityName).join(', ');
    }
  });
  return `${times.join(', ')}. ${scope.length ? t('targetFor', { scope: scope.join('; ') }) : t('targetForAll')}`;
}

const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const targetsKey = (workspaceId: string) => ['response-targets', workspaceId];
const toggle = <T,>(list: readonly T[], value: T, on: boolean): T[] => (on ? [...list, value] : list.filter((v) => v !== value));

function Checks<T extends string>({ legend, options, chosen, label, onChange }: { legend: string; options: readonly T[]; chosen: readonly T[]; label: (value: T) => string; onChange: (next: T[]) => void }) {
  return (
    <fieldset className="space-y-1 text-sm">
      <legend className="font-medium">{legend}</legend>
      {options.length === 0 ? null : (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {options.map((value) => (
            <label key={value} className="flex items-center gap-1.5">
              <input type="checkbox" checked={chosen.includes(value)} onChange={(e) => onChange(toggle(chosen, value, e.target.checked))} />
              {label(value)}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}

export function TargetsPanel({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const targets = useQuery({ queryKey: targetsKey(workspaceId), queryFn: () => api.listResponseTargets(workspaceId) });
  const websites = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId) });
  const teams = useQuery({ queryKey: ['teams', workspaceId], queryFn: () => api.listTeams(workspaceId) });
  const [editing, setEditing] = useState<Draft | null>(null);
  const [wanted, setWanted] = useState<Record<string, boolean>>({});
  const done = () => client.invalidateQueries({ queryKey: targetsKey(workspaceId) });

  const save = useMutation({
    mutationFn: (draft: Draft) => {
      const minutes = (key: TimeKey) => {
        const m = minutesOf(draft.times[key]);
        return m === 'bad' ? null : m;
      };
      const body: ResponseTargetInput = {
        name: draft.name.trim(),
        conditions: conditionsOf(draft),
        firstReplyMinutes: minutes('firstReplyMinutes'),
        nextReplyMinutes: minutes('nextReplyMinutes'),
        resolutionMinutes: minutes('resolutionMinutes'),
      };
      return draft.id ? api.updateResponseTarget(workspaceId, draft.id, body) : api.createResponseTarget(workspaceId, body);
    },
    onSuccess: () => setEditing(null),
    onSettled: done,
  });
  const switchTarget = useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.updateResponseTarget(workspaceId, id, { enabled }), onSettled: done });
  const reorder = useMutation({ mutationFn: (ids: string[]) => api.reorderResponseTargets(workspaceId, ids), onSettled: done });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteResponseTarget(workspaceId, id), onSettled: done });

  const list = targets.data?.data ?? [];
  const limit = targets.data?.limit ?? 20;
  const websiteList: Named[] = websites.data?.data ?? [];
  const teamList: Named[] = teams.data?.data ?? [];
  const names = {
    website: (id: string) => websiteList.find((w) => w.id === id)?.name ?? '…',
    team: (id: string) => teamList.find((x) => x.id === id)?.name ?? '…',
  };
  const move = (index: number, by: -1 | 1) => {
    const ids = list.map((x) => x.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(index + by, 0, moved!);
    reorder.mutate(ids);
  };
  const open = (draft: Draft) => {
    save.reset();
    setEditing(draft);
  };
  const error = targets.error ?? switchTarget.error ?? reorder.error ?? remove.error;

  return (
    <section className="space-y-4" aria-label={t('targetsTab')}>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('targetsIntro')}</p>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      {targets.isPending && <p className="text-sm" role="status">{t('loading')}</p>}
      {targets.data && list.length === 0 && !editing && <p className="card text-sm text-slate-600 dark:text-slate-400">{t('targetsNone')}</p>}
      {list.length > 0 && (
        <ol className="card divide-y divide-slate-200 dark:divide-slate-800" aria-label={t('targetsListLabel')}>
          {list.map((target, index) => (
            <li key={target.id} className="flex flex-wrap items-start gap-3 py-3">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  role="switch"
                  checked={wanted[target.id] ?? target.enabled}
                  disabled={switchTarget.isPending}
                  aria-label={t('targetOnNamed', { name: target.name })}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    setWanted({ ...wanted, [target.id]: enabled });
                    switchTarget.mutate({ id: target.id, enabled }, { onSettled: () => setWanted((w) => Object.fromEntries(Object.entries(w).filter(([id]) => id !== target.id))) });
                  }}
                />
              </label>
              <div className="min-w-0 flex-1 basis-48">
                <div className="text-sm font-medium">{target.name}</div>
                <p className={`${quiet} break-words`}>{describeTarget(target, names)}</p>
              </div>
              <div className="flex flex-wrap gap-1">
                <button type="button" className="button-quiet" aria-label={t('autoMoveUp', { name: target.name })} disabled={index === 0 || reorder.isPending} onClick={() => move(index, -1)}>↑</button>
                <button type="button" className="button-quiet" aria-label={t('autoMoveDown', { name: target.name })} disabled={index === list.length - 1 || reorder.isPending} onClick={() => move(index, 1)}>↓</button>
                <button type="button" className="button-quiet" aria-label={t('editNamed', { name: target.name })} onClick={() => open(draftOf(target))}>{t('edit')}</button>
                <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: target.name })} disabled={remove.isPending} onClick={() => window.confirm(t('targetDeleteConfirm', { name: target.name })) && remove.mutate(target.id)}>{t('delete')}</button>
              </div>
            </li>
          ))}
        </ol>
      )}
      {!editing && (
        <button type="button" className="button-quiet" disabled={list.length >= limit} onClick={() => open(blankDraft())}>
          {t('targetNew')}
        </button>
      )}
      {list.length >= limit && <p className={quiet}>{t('targetLimit', { n: limit })}</p>}
      {editing && <Editor draft={editing} setDraft={setEditing} websites={websiteList} teams={teamList} pending={save.isPending} error={save.error} onSave={() => save.mutate(editing)} onCancel={() => setEditing(null)} />}
      <p className={quiet}>{t('targetsHoursNote')}</p>
    </section>
  );
}

function Editor({
  draft,
  setDraft,
  websites,
  teams,
  pending,
  error,
  onSave,
  onCancel,
}: {
  draft: Draft;
  setDraft: (draft: Draft) => void;
  websites: Named[];
  teams: Named[];
  pending: boolean;
  error: unknown;
  onSave: () => void;
  onCancel: () => void;
}) {
  const minutes = TIMES.map(([key]) => minutesOf(draft.times[key]));
  const complete = draft.name.trim() !== '' && minutes.every((m) => m !== 'bad') && minutes.some((m) => m !== null);
  const setTime = (key: TimeKey, time: TimeDraft) => setDraft({ ...draft, times: { ...draft.times, [key]: time } });
  return (
    <form
      className="card space-y-4"
      aria-label={draft.id ? t('editNamed', { name: draft.name }) : t('targetNew')}
      onSubmit={(event) => {
        event.preventDefault();
        if (complete) onSave();
      }}
    >
      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('targetName')}</span>
        <input className="field w-full" maxLength={100} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
      </label>
      <fieldset className="space-y-2 text-sm">
        <legend className="font-medium">{t('targetTimes')}</legend>
        <p className={quiet}>{t('targetTimesHelp')}</p>
        {TIMES.map(([key, label]) => (
          <div key={key} className="flex flex-wrap items-center gap-2">
            <span className="w-40">{t(label)}</span>
            <input className="field w-24" type="number" min={1} aria-label={t(label)} placeholder={t('targetNone')} value={draft.times[key].value} onChange={(e) => setTime(key, { ...draft.times[key], value: e.target.value })} />
            <select className="field" aria-label={t('targetUnitOf', { what: t(label) })} value={draft.times[key].unit} onChange={(e) => setTime(key, { ...draft.times[key], unit: e.target.value === 'minutes' ? 'minutes' : e.target.value === 'days' ? 'days' : 'hours' })}>
              <option value="minutes">{t('autoUnitMinutes')}</option>
              <option value="hours">{t('autoUnitHours')}</option>
              <option value="days">{t('autoUnitDays')}</option>
            </select>
          </div>
        ))}
        {minutes.some((m) => m === 'bad') && <p className="text-xs text-amber-700 dark:text-amber-400">{t('targetTimeRange')}</p>}
      </fieldset>
      <div className="space-y-3">
        <p className="text-sm font-medium">{t('targetCovers')}</p>
        <p className={quiet}>{t('targetCoversHelp')}</p>
        {websites.length > 1 && <Checks legend={t('autoCondWebsite')} options={websites.map((w) => w.id)} chosen={draft.websiteIds} label={(id) => websites.find((w) => w.id === id)?.name ?? id} onChange={(websiteIds) => setDraft({ ...draft, websiteIds })} />}
        <Checks legend={t('autoCondChannel')} options={CHANNELS} chosen={draft.channels} label={channelName} onChange={(channels) => setDraft({ ...draft, channels })} />
        {teams.length > 0 && <Checks legend={t('autoCondTeam')} options={teams.map((x) => x.id)} chosen={draft.teamIds} label={(id) => teams.find((x) => x.id === id)?.name ?? id} onChange={(teamIds) => setDraft({ ...draft, teamIds })} />}
        <Checks legend={t('targetPriority')} options={PRIORITIES} chosen={draft.priorities} label={priorityName} onChange={(priorities) => setDraft({ ...draft, priorities })} />
      </div>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      <div className="flex gap-2">
        <button className="button" disabled={pending || !complete}>{t('save')}</button>
        <button type="button" className="button-quiet" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </form>
  );
}
