/** Beside an open conversation: what the team wrote about the person, and their other conversations. */
import type { Conversation } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, type MessageKey } from '../i18n';
import { navigate } from '../routes';

const muted = 'text-xs text-slate-600 dark:text-slate-400';

export function ContactNotes({ workspaceId, contactId }: { workspaceId: string; contactId: string }) {
  const client = useQueryClient();
  const key = ['contact', workspaceId, contactId];
  const contact = useQuery({ queryKey: key, queryFn: () => api.getContact(workspaceId, contactId) });
  // Null: nothing written since the last save.
  const [edited, setEdited] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (notes: string) => api.updateContact(workspaceId, contactId, { notes: notes.trim() || null }),
    onSuccess: (saved, notes) => {
      client.setQueryData(key, saved);
      // What was typed while it was being saved stays.
      setEdited((current) => (current === notes ? null : current));
    },
  });
  // An older server has no notes.
  if (contact.data?.notes === undefined) return null;
  return (
    <form
      className="card space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (edited !== null) save.mutate(edited);
      }}
    >
      <label className="block text-sm font-medium">
        {t('contactNotes')}
        <textarea dir="auto" className="field mt-2 font-normal" rows={3} maxLength={4000} aria-describedby="contact-notes-help" value={edited ?? contact.data.notes ?? ''} onChange={(event) => setEdited(event.target.value)} />
      </label>
      <p id="contact-notes-help" className={muted}>{t('contactNotesHelp')}</p>
      {save.error ? <p className="error" role="alert">{errorMessage(save.error)}</p> : null}
      {edited !== null && <button className="button-quiet" disabled={save.isPending}>{t('saveNotes')}</button>}
    </form>
  );
}

export function PastConversations({ workspaceId, conversation, statusLabel }: { workspaceId: string; conversation: Conversation; statusLabel: Record<Conversation['status'], MessageKey> }) {
  const past = useQuery({ queryKey: ['contact-conversations', workspaceId, conversation.contactId], queryFn: () => api.listContactConversations(workspaceId, conversation.contactId), retry: false });
  const others = past.data?.data.filter((row) => row.id !== conversation.id) ?? [];
  if (others.length === 0) return null;
  return (
    <section className="card space-y-1" aria-labelledby="past-conversations">
      <h3 id="past-conversations" className="text-sm font-medium">{t('pastConversations')}</h3>
      <ul className="-mx-2 max-h-72 overflow-y-auto">
        {others.map((row) => (
          <li key={row.id}>
            <button type="button" className="w-full cursor-pointer rounded-lg px-2 py-1.5 text-start hover:bg-slate-100 dark:hover:bg-slate-800" onClick={() => navigate({ section: 'inbox', adminPage: null, conversationId: row.id })}>
              <span className="block truncate text-sm" dir="auto">{row.title ?? t('conversation')}</span>
              <span className={`block ${muted}`}>{t(statusLabel[row.status])} · {new Date(row.lastMessageAt).toLocaleDateString(intlLocale())}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
