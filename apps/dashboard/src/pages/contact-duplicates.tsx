/**
 * Possible duplicates on the Contacts page (ADR-0037 step 2), for supervisors: pairs sharing an email or a phone
 * number, each with Merge and Not a duplicate. Nothing is merged without a supervisor confirming it.
 */
import type { ContactDuplicate } from '@openchat/api-client';
import { ApiError } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, tn, type MessageKey } from '../i18n';

const REFUSALS: Record<string, MessageKey> = {
  contact_merge_email_conflict: 'mergeRefusedEmail',
  contact_merge_channel_conflict: 'mergeRefusedChannel',
  contact_merged: 'mergeRefusedMerged',
};
type Side = ContactDuplicate['kept'];
const labelOf = (side: Side) => side.name ?? side.email ?? side.phone ?? t('visitor');
const keyOf = (pair: ContactDuplicate) => `${pair.kept.id}+${pair.other.id}`;

export function ContactDuplicates({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const duplicates = useQuery({ queryKey: ['contacts', workspaceId, 'duplicates'], queryFn: () => api.listContactDuplicates(workspaceId) });
  // The pair whose Merge was pressed, waiting for confirmation.
  const [confirming, setConfirming] = useState<string | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: ['contacts', workspaceId] });
  const merge = useMutation({
    mutationFn: (pair: ContactDuplicate) => api.mergeContact(workspaceId, pair.kept.id, pair.other.id),
    onSuccess: () => {
      setConfirming(null);
      refresh();
      void client.invalidateQueries({ queryKey: ['contact', workspaceId] });
      void client.invalidateQueries({ queryKey: ['conversation', workspaceId] });
      void client.invalidateQueries({ queryKey: ['conversations', workspaceId] });
    },
  });
  const dismiss = useMutation({ mutationFn: (pair: ContactDuplicate) => api.markContactsNotDuplicate(workspaceId, pair.kept.id, pair.other.id), onSuccess: refresh });

  const pairs = duplicates.data?.data ?? [];
  if (pairs.length === 0 && !duplicates.error) return null;
  const mergeError = merge.error;
  const refusalOf = (code: string | null) => (code && REFUSALS[code] ? t(REFUSALS[code]) : null);

  return (
    <section className="card space-y-3" aria-label={t('duplicatesTitle')}>
      <h2 className="text-sm font-semibold">{t('duplicatesTitle')}</h2>
      <p className="text-xs text-slate-600 dark:text-slate-400">{t('duplicatesIntro')}</p>
      {duplicates.error && <p className="error" role="alert">{errorMessage(duplicates.error)}</p>}
      {dismiss.error && <p className="error" role="alert">{errorMessage(dismiss.error)}</p>}
      <ul className="divide-y divide-slate-200 dark:divide-slate-800">
        {pairs.map((pair) => {
          const key = keyOf(pair);
          const refused = refusalOf(pair.refusal);
          const failed = merge.variables && keyOf(merge.variables) === key && mergeError
            ? (mergeError instanceof ApiError && REFUSALS[mergeError.code] ? t(REFUSALS[mergeError.code]!) : errorMessage(mergeError))
            : null;
          return (
            <li key={key} className="space-y-2 py-3">
              <div className="grid grid-cols-2 gap-2 text-sm">
                {([['mergeKept', pair.kept], ['mergeMovesIn', pair.other]] as const).map(([heading, side]) => (
                  <div key={side.id} className="rounded-md border border-slate-200 p-2 dark:border-slate-800">
                    <span className="block text-xs text-slate-600 dark:text-slate-400">{t(heading)}</span>
                    <span className="block truncate font-medium">{labelOf(side)}</span>
                    {side.email && <span className="block truncate text-xs">{side.email}</span>}
                    {side.phone && <span className="block truncate text-xs">{side.phone}</span>}
                    <span className="block text-xs text-slate-600 dark:text-slate-400">{tn('contactConversations', side.conversationCount)}</span>
                  </div>
                ))}
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400">{t(pair.reason === 'email' ? 'duplicateSameEmail' : 'duplicateSamePhone')}</p>
              {refused && <p className="text-xs text-slate-700 dark:text-slate-300">{refused}</p>}
              {confirming === key && (
                <>
                  <p className="text-xs font-medium">{t('mergeUnverified')}</p>
                  <p className="text-xs">{t('mergeExplain')}</p>
                </>
              )}
              {failed && <p className="error" role="alert">{failed}</p>}
              <div className="flex flex-wrap gap-2">
                {!refused && confirming !== key && (
                  <button type="button" className="button-quiet" onClick={() => setConfirming(key)}>
                    {t('mergeConfirm')}
                  </button>
                )}
                {confirming === key && (
                  <>
                    <button type="button" className="button" disabled={merge.isPending} onClick={() => merge.mutate(pair)}>
                      {t('mergeConfirm')}
                    </button>
                    <button type="button" className="button-quiet" onClick={() => setConfirming(null)}>
                      {t('cancel')}
                    </button>
                  </>
                )}
                {confirming !== key && (
                  <button type="button" className="button-quiet" disabled={dismiss.isPending} onClick={() => dismiss.mutate(pair)}>
                    {t('duplicateNot')}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
