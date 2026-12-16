import type { Member, RoutingRuleInput, Team } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, tn } from '../i18n';
import { VISITOR_LANGUAGES } from '../i18n/locales';
import { teamsKey } from '../inbox/inbox-panel';

interface Draft {
  /** '' for a new team. */
  id: string;
  name: string;
  memberIds: string[];
  autoAssign: boolean;
  /** As typed, so the field can be empty while it is edited. */
  assignLimit: string;
}

const validLimit = (value: string) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100;

/** Teams of the workspace's members (ADR-0031). Every member sees them; supervisors change them. */
export function TeamsPanel({ workspaceId, members, isSupervisor }: { workspaceId: string; members: Member[]; isSupervisor: boolean }) {
  const client = useQueryClient();
  const teams = useQuery({ queryKey: teamsKey(workspaceId), queryFn: () => api.listTeams(workspaceId) });
  const [editing, setEditing] = useState<Draft | null>(null);
  const done = () => client.invalidateQueries({ queryKey: teamsKey(workspaceId) });
  const save = useMutation({
    mutationFn: (draft: Draft) => {
      const body = { name: draft.name, memberIds: draft.memberIds, autoAssign: draft.autoAssign, assignLimit: Number(draft.assignLimit) };
      return draft.id ? api.updateTeam(workspaceId, draft.id, body) : api.createTeam(workspaceId, body);
    },
    onSuccess: () => setEditing(null),
    onSettled: done,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteTeam(workspaceId, id),
    // Its conversations have no team now, and its rules are gone.
    onSettled: () =>
      Promise.all([
        done(),
        client.invalidateQueries({ queryKey: ['conversations', workspaceId] }),
        client.invalidateQueries({ queryKey: ['conversation', workspaceId] }),
        client.invalidateQueries({ queryKey: ['routing-rules', workspaceId] }),
      ]),
  });
  const nameOf = new Map(members.map((m) => [m.id, m.name]));
  // Removed members cannot be in a team.
  const choosable = members.filter((m) => m.status !== 'removed');
  const open = (draft: Draft) => {
    save.reset();
    setEditing(draft);
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('teamsIntro')}</p>
      {teams.error ? <p className="error" role="alert">{errorMessage(teams.error)}</p> : null}
      {remove.error ? <p className="error" role="alert">{errorMessage(remove.error)}</p> : null}
      {teams.isPending && <p className="text-sm" role="status">{t('loading')}</p>}
      {teams.data && teams.data.data.length === 0 && !editing && <p className="card text-sm text-slate-600 dark:text-slate-400">{t('noTeams')}</p>}
      {teams.data && teams.data.data.length > 0 && (
        <ul className="card divide-y divide-slate-200 dark:divide-slate-800">
          {teams.data.data.map((team: Team) => (
            <li key={team.id} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-40 flex-1">
                <div className="text-sm font-medium">{team.name}</div>
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  {team.memberIds.length === 0 ? t('teamNoMembers') : `${tn('teamMembers', team.memberIds.length)}: ${team.memberIds.map((id) => nameOf.get(id) ?? '…').join(', ')}`}
                </div>
                {team.autoAssign && <div className="text-xs text-slate-600 dark:text-slate-400">{t('teamAssignsAutomatically', { n: team.assignLimit })}</div>}
              </div>
              {isSupervisor && (
                <>
                  <button type="button" className="button-quiet" aria-label={t('editNamed', { name: team.name })} onClick={() => open({ id: team.id, name: team.name, memberIds: team.memberIds, autoAssign: team.autoAssign, assignLimit: String(team.assignLimit) })}>{t('edit')}</button>
                  <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: team.name })} disabled={remove.isPending} onClick={() => window.confirm(t('teamDeleteConfirm', { name: team.name })) && remove.mutate(team.id)}>{t('delete')}</button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {isSupervisor && !editing && <button type="button" className="button-quiet" onClick={() => open({ id: '', name: '', memberIds: [], autoAssign: false, assignLimit: '10' })}>{t('newTeam')}</button>}
      {isSupervisor && editing && (
        <form
          className="card space-y-3"
          aria-label={editing.id ? t('editNamed', { name: editing.name }) : t('newTeam')}
          onSubmit={(event) => {
            event.preventDefault();
            if (editing.name.trim() && validLimit(editing.assignLimit)) save.mutate({ ...editing, name: editing.name.trim() });
          }}
        >
          <label className="block space-y-1 text-sm">
            <span className="font-medium">{t('teamName')}</span>
            <input className="field w-full" maxLength={100} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} autoFocus />
          </label>
          <fieldset className="space-y-1 text-sm">
            <legend className="font-medium">{t('sectionMembers')}</legend>
            {choosable.map((member) => (
              <label key={member.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={editing.memberIds.includes(member.id)}
                  onChange={(e) => setEditing({ ...editing, memberIds: e.target.checked ? [...editing.memberIds, member.id] : editing.memberIds.filter((id) => id !== member.id) })}
                />
                {member.name}
                {member.status === 'suspended' && <span className="text-xs text-amber-700 dark:text-amber-400">{t('suspended')}</span>}
              </label>
            ))}
          </fieldset>
          <div className="space-y-2 text-sm">
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={editing.autoAssign} onChange={(e) => setEditing({ ...editing, autoAssign: e.target.checked })} />
              <span>
                <span className="font-medium">{t('autoAssign')}</span>
                <span className="block text-xs text-slate-600 dark:text-slate-400">{t('autoAssignHelp')}</span>
              </span>
            </label>
            {editing.autoAssign && (
              <label className="flex items-center gap-2 ps-6">
                <span>{t('assignLimit')}</span>
                <input
                  className="field w-20"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={100}
                  value={editing.assignLimit}
                  aria-invalid={!validLimit(editing.assignLimit)}
                  onChange={(e) => setEditing({ ...editing, assignLimit: e.target.value })}
                />
              </label>
            )}
          </div>
          {save.error ? <p className="error" role="alert">{errorMessage(save.error)}</p> : null}
          <div className="flex gap-2">
            <button className="button" disabled={save.isPending || !editing.name.trim() || !validLimit(editing.assignLimit)}>{t('save')}</button>
            <button type="button" className="button-quiet" onClick={() => setEditing(null)}>{t('cancel')}</button>
          </div>
        </form>
      )}
      {!isSupervisor && <p className="text-xs text-slate-600 dark:text-slate-400">{t('teamsSupervisorOnly')}</p>}
      {teams.data && <RoutingRulesPanel workspaceId={workspaceId} teams={teams.data.data} isSupervisor={isSupervisor} />}
    </div>
  );
}

const CHANNELS = ['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram'] as const;
type Channel = (typeof CHANNELS)[number];
const channelName = (channel: Channel) =>
  channel === 'web' ? t('channelWeb') : channel === 'email' ? t('sectionEmail') : channel === 'whatsapp' ? 'WhatsApp' : channel === 'messenger' ? 'Messenger' : channel === 'telegram' ? 'Telegram' : 'Instagram';

interface RuleDraft {
  key: string;
  websiteId: string;
  channel: Channel | '';
  language: string;
  teamId: string;
}

/**
 * Routing rules (ADR-0031 step 2): in order, the first a new conversation matches puts it in a team. Edited as a
 * whole list and saved at once. Every member sees them; supervisors change them.
 */
export function RoutingRulesPanel({ workspaceId, teams, isSupervisor }: { workspaceId: string; teams: Team[]; isSupervisor: boolean }) {
  const client = useQueryClient();
  const key = ['routing-rules', workspaceId];
  const rules = useQuery({ queryKey: key, queryFn: () => api.listRoutingRules(workspaceId) });
  const websites = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId) });
  const [draft, setDraft] = useState<RuleDraft[] | null>(null);
  const [saved, setSaved] = useState(false);
  const shown: RuleDraft[] = draft ?? (rules.data?.data ?? []).map((rule) => ({ key: rule.id, websiteId: rule.websiteId ?? '', channel: (rule.channel ?? '') as Channel | '', language: rule.language ?? '', teamId: rule.teamId }));
  const save = useMutation({
    mutationFn: (list: RuleDraft[]) =>
      api.replaceRoutingRules(
        workspaceId,
        list.map((rule): RoutingRuleInput => ({ websiteId: rule.websiteId || null, channel: rule.channel || null, language: rule.language || null, teamId: rule.teamId })),
      ),
    onSuccess: (data) => {
      client.setQueryData(key, data);
      setDraft(null);
      setSaved(true);
    },
  });
  const change = (next: RuleDraft[]) => {
    setSaved(false);
    setDraft(next);
  };
  const update = (index: number, patch: Partial<RuleDraft>) => change(shown.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));
  const move = (index: number, by: -1 | 1) => {
    const next = [...shown];
    const [rule] = next.splice(index, 1);
    next.splice(index + by, 0, rule!);
    change(next);
  };
  const disabled = !isSupervisor || save.isPending;

  return (
    <section className="space-y-3" aria-label={t('routingTitle')}>
      <h2 className="text-base font-semibold">{t('routingTitle')}</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('routingIntro')}</p>
      {rules.error ? <p className="error" role="alert">{errorMessage(rules.error)}</p> : null}
      {rules.data && shown.length === 0 && <p className="card text-sm text-slate-600 dark:text-slate-400">{t('routingNone')}</p>}
      {shown.length > 0 && (
        <ol className="card divide-y divide-slate-200 dark:divide-slate-800">
          {shown.map((rule, index) => (
            <li key={rule.key} className="flex flex-wrap items-center gap-2 py-3" aria-label={t('routingRuleNumber', { n: index + 1 })}>
              <span className="w-6 text-sm font-medium text-slate-600 dark:text-slate-400">{index + 1}.</span>
              <select className="field w-auto" aria-label={t('routingWebsite')} value={rule.websiteId} disabled={disabled} onChange={(e) => update(index, { websiteId: e.target.value })}>
                <option value="">{t('routingAnyWebsite')}</option>
                {websites.data?.data.map((site) => <option key={site.id} value={site.id}>{site.name}</option>)}
              </select>
              <select className="field w-auto" aria-label={t('routingChannel')} value={rule.channel} disabled={disabled} onChange={(e) => update(index, { channel: e.target.value as Channel | '' })}>
                <option value="">{t('routingAnyChannel')}</option>
                {CHANNELS.map((channel) => <option key={channel} value={channel}>{channelName(channel)}</option>)}
              </select>
              <select className="field w-auto" aria-label={t('routingLanguage')} value={rule.language} disabled={disabled} onChange={(e) => update(index, { language: e.target.value })}>
                <option value="">{t('routingAnyLanguage')}</option>
                {rule.language && !VISITOR_LANGUAGES.some(([code]) => code === rule.language) && <option value={rule.language}>{rule.language}</option>}
                {VISITOR_LANGUAGES.map(([code, name]) => <option key={code} value={code} lang={code}>{name}</option>)}
              </select>
              <span className="text-sm rtl:-scale-x-100 inline-block" aria-hidden="true">→</span>
              <select className="field w-auto" aria-label={t('routingTeam')} value={rule.teamId} disabled={disabled} onChange={(e) => update(index, { teamId: e.target.value })}>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </select>
              {isSupervisor && (
                <span className="ms-auto flex gap-1">
                  <button type="button" className="button-quiet" aria-label={t('routingMoveUp', { n: index + 1 })} disabled={disabled || index === 0} onClick={() => move(index, -1)}>↑</button>
                  <button type="button" className="button-quiet" aria-label={t('routingMoveDown', { n: index + 1 })} disabled={disabled || index === shown.length - 1} onClick={() => move(index, 1)}>↓</button>
                  <button type="button" className="button-quiet" aria-label={t('routingRemove', { n: index + 1 })} disabled={disabled} onClick={() => change(shown.filter((_, i) => i !== index))}>{t('remove')}</button>
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {isSupervisor && (
        <div className="flex flex-wrap items-center gap-2">
          {teams.length === 0 ? (
            <p className="text-sm text-slate-600 dark:text-slate-400">{t('routingNeedsTeam')}</p>
          ) : (
            <button type="button" className="button-quiet" disabled={disabled || shown.length >= 50} onClick={() => change([...shown, { key: crypto.randomUUID(), websiteId: '', channel: '', language: '', teamId: teams[0]!.id }])}>
              {t('routingAdd')}
            </button>
          )}
          {draft && (
            <>
              <button type="button" className="button" disabled={disabled} onClick={() => save.mutate(draft)}>{t('routingSave')}</button>
              <button type="button" className="button-quiet" disabled={save.isPending} onClick={() => { setDraft(null); save.reset(); }}>{t('cancel')}</button>
            </>
          )}
          {saved && !draft && <span className="text-sm" role="status">{t('routingSaved')}</span>}
        </div>
      )}
      {save.error ? <p className="error" role="alert">{errorMessage(save.error)}</p> : null}
    </section>
  );
}
