import type { Member, Team } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, tn } from '../i18n';
import { teamsKey } from '../inbox/inbox-panel';

interface Draft {
  /** '' for a new team. */
  id: string;
  name: string;
  memberIds: string[];
}

/** Teams of the workspace's members (ADR-0031). Every member sees them; supervisors change them. */
export function TeamsPanel({ workspaceId, members, isSupervisor }: { workspaceId: string; members: Member[]; isSupervisor: boolean }) {
  const client = useQueryClient();
  const teams = useQuery({ queryKey: teamsKey(workspaceId), queryFn: () => api.listTeams(workspaceId) });
  const [editing, setEditing] = useState<Draft | null>(null);
  const done = () => client.invalidateQueries({ queryKey: teamsKey(workspaceId) });
  const save = useMutation({
    mutationFn: (draft: Draft) => (draft.id ? api.updateTeam(workspaceId, draft.id, { name: draft.name, memberIds: draft.memberIds }) : api.createTeam(workspaceId, { name: draft.name, memberIds: draft.memberIds })),
    onSuccess: () => setEditing(null),
    onSettled: done,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteTeam(workspaceId, id),
    // Its conversations have no team now.
    onSettled: () => Promise.all([done(), client.invalidateQueries({ queryKey: ['conversations', workspaceId] }), client.invalidateQueries({ queryKey: ['conversation', workspaceId] })]),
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
              </div>
              {isSupervisor && (
                <>
                  <button type="button" className="button-quiet" aria-label={t('editNamed', { name: team.name })} onClick={() => open({ id: team.id, name: team.name, memberIds: team.memberIds })}>{t('edit')}</button>
                  <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: team.name })} disabled={remove.isPending} onClick={() => window.confirm(t('teamDeleteConfirm', { name: team.name })) && remove.mutate(team.id)}>{t('delete')}</button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {isSupervisor && !editing && <button type="button" className="button-quiet" onClick={() => open({ id: '', name: '', memberIds: [] })}>{t('newTeam')}</button>}
      {isSupervisor && editing && (
        <form
          className="card space-y-3"
          aria-label={editing.id ? t('editNamed', { name: editing.name }) : t('newTeam')}
          onSubmit={(event) => {
            event.preventDefault();
            if (editing.name.trim()) save.mutate({ ...editing, name: editing.name.trim() });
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
          {save.error ? <p className="error" role="alert">{errorMessage(save.error)}</p> : null}
          <div className="flex gap-2">
            <button className="button" disabled={save.isPending || !editing.name.trim()}>{t('save')}</button>
            <button type="button" className="button-quiet" onClick={() => setEditing(null)}>{t('cancel')}</button>
          </div>
        </form>
      )}
      {!isSupervisor && <p className="text-xs text-slate-600 dark:text-slate-400">{t('teamsSupervisorOnly')}</p>}
    </div>
  );
}
