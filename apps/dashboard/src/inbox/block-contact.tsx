/** Under a person's card: any member can stop their messages reaching the team, and undo it (ADR-0045). */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../app-context';
import { t } from '../i18n';

export function BlockContact({ workspaceId, contactId }: { workspaceId: string; contactId: string }) {
  const client = useQueryClient();
  const key = ['contact', workspaceId, contactId];
  const contact = useQuery({ queryKey: key, queryFn: () => api.getContact(workspaceId, contactId) });
  const change = useMutation({
    mutationFn: (blocked: boolean) => api.blockContact(workspaceId, contactId, blocked),
    onSuccess: (saved) => client.setQueryData(key, saved),
  });
  // An older server cannot block.
  if (contact.data?.blockedAt === undefined) return null;
  const blocked = contact.data.blockedAt !== null;
  return (
    <section className={`card space-y-2 ${blocked ? 'border-red-300 dark:border-red-900' : ''}`} aria-label={t('blocking')}>
      <p className="text-xs text-slate-600 dark:text-slate-400" role="status">
        {blocked && <strong className="block text-sm text-red-700 dark:text-red-400">{t('blocked')}</strong>}
        {t(blocked ? 'blockedHelp' : 'blockHelp')}
      </p>
      {change.error ? <p className="error" role="alert">{errorMessage(change.error)}</p> : null}
      <button type="button" className={`button-quiet ${blocked ? '' : 'text-red-700 dark:text-red-400'}`} disabled={change.isPending} onClick={() => change.mutate(!blocked)}>
        {t(blocked ? 'unblock' : 'blockPerson')}
      </button>
    </section>
  );
}
