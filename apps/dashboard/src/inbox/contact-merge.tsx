/**
 * Merge with… on a contact card (ADR-0037): for supervisors, to join a customer's contacts from different channels.
 * The contact whose card it is stays, unless the supervisor swaps them. It cannot be undone, so it asks first.
 */
import { ApiError, type Contact, type ContactPage } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, tn, type MessageKey } from '../i18n';

const SEARCH_DELAY_MS = 250;
type Other = ContactPage['data'][number];

const REFUSALS: Record<string, MessageKey> = {
  contact_merge_email_conflict: 'mergeRefusedEmail',
  contact_merge_channel_conflict: 'mergeRefusedChannel',
  contact_merged: 'mergeRefusedMerged',
};

const labelOf = (contact: Pick<Contact, 'name' | 'email' | 'phone'>) => contact.name ?? contact.email ?? contact.phone ?? t('visitor');

/** `shownAs` is how the inbox names this contact, for one with no name, email or phone. */
export function ContactMerge({ workspaceId, contact, shownAs }: { workspaceId: string; contact: Contact; shownAs: string }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [other, setOther] = useState<Other | null>(null);
  // The card's own contact is kept, unless swapped.
  const [swapped, setSwapped] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const found = useQuery({
    queryKey: ['contacts', workspaceId, 'merge', q],
    queryFn: () => api.listContacts(workspaceId, { q, limit: 8 }),
    enabled: open && q.length > 0,
  });
  const merge = useMutation({
    mutationFn: (pair: { kept: string; duplicate: string }) => api.mergeContact(workspaceId, pair.kept, pair.duplicate),
    onSuccess: () => {
      setOpen(false);
      setOther(null);
      setSearch('');
      setSwapped(false);
      void client.invalidateQueries({ queryKey: ['contact', workspaceId] });
      void client.invalidateQueries({ queryKey: ['contacts', workspaceId] });
      // Moved conversations show the kept contact, and this one may now belong to the other.
      void client.invalidateQueries({ queryKey: ['conversation', workspaceId] });
      void client.invalidateQueries({ queryKey: ['conversations', workspaceId] });
    },
  });

  if (!open) {
    return (
      <button type="button" className="button-quiet" onClick={() => setOpen(true)}>
        {t('mergeContact')}
      </button>
    );
  }

  const muted = 'text-xs text-slate-600 dark:text-slate-400';
  const refusal = merge.error instanceof ApiError ? REFUSALS[merge.error.code] : undefined;
  const cancel = (
    <button
      type="button"
      className="button-quiet"
      onClick={() => {
        setOpen(false);
        setOther(null);
        setSwapped(false);
        merge.reset();
      }}
    >
      {t('cancel')}
    </button>
  );

  if (other) {
    const mine = { label: contact.name ?? contact.email ?? contact.phone ?? shownAs, email: contact.email, phone: contact.phone };
    const theirs = { label: labelOf(other), email: other.email, phone: other.phone, count: other.conversationCount };
    const kept = swapped ? theirs : mine;
    const merged = swapped ? mine : theirs;
    const side = (title: MessageKey, who: { label: string; email: string | null; phone: string | null; count?: number }) => (
      <div className="rounded border border-slate-200 p-2 text-xs dark:border-slate-700">
        <p className="font-medium">{t(title)}</p>
        <p className="mt-1 break-words text-sm">{who.label}</p>
        {who.email && <p className="break-all">{who.email}</p>}
        {who.phone && <p>{who.phone}</p>}
        {who.count !== undefined && <p className={muted}>{tn('contactConversations', who.count)}</p>}
      </div>
    );
    return (
      <section className="space-y-2 border-t border-slate-200 pt-2 dark:border-slate-700" aria-label={t('mergeTitle')}>
        <h4 className="text-xs font-medium">{t('mergeTitle')}</h4>
        <div className="grid grid-cols-2 gap-2">
          {side('mergeKept', kept)}
          {side('mergeMovesIn', merged)}
        </div>
        <p className="text-xs font-medium">{t('mergeUnverified')}</p>
        <p className={muted}>{t('mergeExplain')}</p>
        {merge.error ? <p className="error" role="alert">{refusal ? t(refusal) : errorMessage(merge.error)}</p> : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="button"
            disabled={merge.isPending}
            onClick={() => merge.mutate(swapped ? { kept: other.id, duplicate: contact.id } : { kept: contact.id, duplicate: other.id })}
          >
            {t('mergeConfirm')}
          </button>
          <button type="button" className="button-quiet" disabled={merge.isPending} onClick={() => setSwapped(!swapped)}>
            {t('mergeSwap')}
          </button>
          {cancel}
        </div>
      </section>
    );
  }

  const rows = (found.data?.data ?? []).filter((row) => row.id !== contact.id);
  return (
    <section className="space-y-2 border-t border-slate-200 pt-2 dark:border-slate-700" aria-label={t('mergeTitle')}>
      <h4 className="text-xs font-medium">{t('mergeTitle')}</h4>
      <input
        className="field"
        type="search"
        aria-label={t('mergeFind')}
        placeholder={t('mergeFind')}
        value={search}
        autoFocus
        onChange={(e) => setSearch(e.target.value)}
        // The card around this is a form: Enter here must not save it.
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.preventDefault();
        }}
      />
      {found.error ? <p className="error" role="alert">{errorMessage(found.error)}</p> : null}
      {q && found.data && rows.length === 0 && <p className={muted}>{t('mergeNone')}</p>}
      {rows.length > 0 && (
        <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-800">
          {rows.map((row) => (
            <li key={row.id}>
              <button type="button" className="w-full py-1.5 text-start hover:underline" onClick={() => setOther(row)}>
                <span className="block break-words">{labelOf(row)}</span>
                <span className={`block ${muted}`}>{[row.email, row.phone, tn('contactConversations', row.conversationCount)].filter(Boolean).join(' · ')}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {cancel}
    </section>
  );
}
