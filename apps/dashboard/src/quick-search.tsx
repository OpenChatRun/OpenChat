/**
 * Search or go to: people, conversations, pages, and what can be done with the open conversation, from the keyboard.
 * ⌘K on a Mac, Ctrl K elsewhere, or the button in the header.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from './app-context';
import { t, type MessageKey } from './i18n';
import { Icon } from './icons';
import { navigate } from './routes';

export interface QuickAction {
  label: string;
  run: () => void;
}

/** What the open conversation offers. One is open at a time, so there is one list. */
let conversationActions: QuickAction[] = [];
export function useConversationActions(actions: QuickAction[]) {
  useEffect(() => {
    conversationActions = actions;
    return () => {
      conversationActions = [];
    };
  });
}

const isMac = /Mac|iP/.test(navigator.platform);
const PER_GROUP = 5;

export function QuickSearch({ workspaceId, pages }: { workspaceId: string; pages: QuickAction[] }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      // On a Mac, Ctrl K deletes to the end of the line.
      if (event.key.toLowerCase() !== 'k' || event.shiftKey || event.altKey || !(isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <>
      <button type="button" className="button-quiet text-slate-600 dark:text-slate-400" aria-keyshortcuts={isMac ? 'Meta+K' : 'Control+K'} onClick={() => setOpen(true)}>
        <Icon name="search" className="size-4" />
        <span className="max-sm:sr-only">{t('quickSearch')}</span>
        <kbd className="rounded border border-slate-300 px-1 font-sans text-xs max-md:hidden dark:border-slate-700" aria-hidden="true">{isMac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      {open && <QuickDialog workspaceId={workspaceId} pages={pages} onClose={() => setOpen(false)} />}
    </>
  );
}

function QuickDialog({ workspaceId, pages, onClose }: { workspaceId: string; pages: QuickAction[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closed = useRef(false);
  const [text, setText] = useState('');
  const [asked, setAsked] = useState('');
  const [picked, setPicked] = useState(0);
  // As it was when this opened: the dialog covers the conversation, which cannot change its offer meanwhile.
  const [actions] = useState(conversationActions);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);
  const people = useQuery({ queryKey: ['quick-people', workspaceId, asked], queryFn: () => api.listContacts(workspaceId, { q: asked, limit: PER_GROUP }), enabled: asked !== '' });
  const conversations = useQuery({ queryKey: ['quick-conversations', workspaceId, asked], queryFn: () => api.listConversations(workspaceId, { status: 'open', q: asked }), enabled: asked !== '' });

  const words = text.trim().toLowerCase();
  const matching = (list: QuickAction[]) => (words ? list.filter((item) => item.label.toLowerCase().includes(words)) : list);
  const toConversation = (conversationId: string) => () => navigate({ section: 'inbox', adminPage: null, conversationId });
  const groups: { id: string; title: MessageKey; items: (QuickAction & { key: string; more?: string | undefined })[] }[] = [
    { id: 'this', title: 'quickThis', items: matching(actions).map((item) => ({ ...item, key: item.label })) },
    { id: 'people', title: 'quickPeople', items: words && people.data ? people.data.data.map((row) => ({ key: row.id, label: row.name ?? row.email ?? row.phone ?? t('theVisitor'), more: row.name ? (row.email ?? undefined) : undefined, run: toConversation(row.lastConversationId) })) : [] },
    {
      id: 'conversations',
      title: 'conversations',
      items: words && conversations.data ? conversations.data.data.slice(0, PER_GROUP).map((row) => ({ key: row.id, label: row.contactName ?? row.contactEmail ?? t('theVisitor'), more: row.searchMatch?.text ?? row.subject ?? undefined, run: toConversation(row.id) })) : [],
    },
    { id: 'pages', title: 'quickGoTo', items: matching(pages).map((item) => ({ ...item, key: item.label })) },
  ];
  const all = groups.flatMap((group) => group.items);
  const at = Math.min(picked, all.length - 1);
  const loading = words !== '' && (asked !== text.trim() || people.isFetching || conversations.isFetching);
  // Its close event comes later, when this may already be open again, so it is not waited for, and then not heard.
  const shut = () => {
    closed.current = true;
    dialog.current?.close();
    onClose();
  };
  const choose = (item: QuickAction | undefined) => {
    if (!item) return;
    // Closed first, so that the focus it gives back does not undo where the action puts it.
    shut();
    item.run();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (all.length > 0) setPicked((at + (event.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(all[at]);
    }
  };
  useEffect(() => {
    document.getElementById(`quick-${at}`)?.scrollIntoView({ block: 'nearest' });
  }, [at]);
  let index = -1;
  return (
    <dialog
      ref={dialog}
      aria-label={t('quickSearch')}
      className="mx-auto mt-[12vh] w-[min(36rem,calc(100vw-2rem))] rounded-xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-black/40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
      // Escape, or a phone's back gesture.
      onCancel={(event) => {
        event.preventDefault();
        shut();
      }}
      onClose={() => {
        if (!closed.current) onClose();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) shut();
      }}
    >
      <div className="p-3">
        <input
          className="field"
          type="text"
          role="combobox"
          autoFocus
          autoComplete="off"
          aria-expanded={all.length > 0}
          aria-controls="quick-results"
          aria-autocomplete="list"
          aria-activedescendant={at >= 0 ? `quick-${at}` : undefined}
          aria-label={t('quickSearch')}
          placeholder={t('quickPlaceholder')}
          maxLength={100}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setPicked(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div id="quick-results" role="listbox" aria-label={t('quickSearch')} className="max-h-[55vh] overflow-y-auto px-2 pb-2">
        {groups.map((group) =>
          group.items.length === 0 ? null : (
            <div key={group.id} role="group" aria-labelledby={`quick-group-${group.id}`}>
              <p id={`quick-group-${group.id}`} className="px-3 pt-2 pb-1 text-xs font-semibold text-slate-600 dark:text-slate-400">{t(group.title)}</p>
              {group.items.map((item) => {
                index += 1;
                const mine = index;
                return (
                  <div key={item.key} id={`quick-${mine}`} role="option" aria-selected={mine === at} className={`cursor-pointer rounded-lg px-3 py-2 text-sm ${mine === at ? 'bg-brand-50 dark:bg-slate-800' : ''}`} onMouseMove={() => mine !== at && setPicked(mine)} onClick={() => choose(item)}>
                    <span className="block truncate" dir="auto">{item.label}</span>
                    {item.more && <span className="block truncate text-xs text-slate-600 dark:text-slate-400" dir="auto">{item.more}</span>}
                  </div>
                );
              })}
            </div>
          ),
        )}
      </div>
      <p className="px-5 pb-3 text-sm text-slate-600 empty:hidden dark:text-slate-400" role="status">{all.length === 0 ? t(loading ? 'loading' : 'quickNothing') : ''}</p>
    </dialog>
  );
}
