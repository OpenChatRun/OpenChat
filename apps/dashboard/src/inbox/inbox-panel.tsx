/**
 * The team inbox. D1 is the record and REST the only way to write, so the socket here only keeps the screen
 * fresh, and everything still works without it. Content is rendered as text, never as HTML.
 */
import { ApiError, type Conversation, type Me, type Member, type Message } from '@openchat/api-client';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../app-context';
import { Icon, Initials } from '../icons';
import { ContactMerge } from './contact-merge';
import { applyTargets, DueMark, TargetsCard, useNow } from './response-targets';
import { SavedReplies } from './saved-replies';
import { WhatsAppTemplates } from './whatsapp-templates';
import { getLocale, intlLocale, t, type MessageKey } from '../i18n';
import { VISITOR_LANGUAGES } from '../i18n/locales';
import { createRealtime, type Realtime, type RealtimeStatus, type ServerFrame } from '@openchat/api-client/realtime';
import { sameLanguage } from '@openchat/shared';
import {
  applyPatch,
  hasGap,
  highestSeq,
  markReadInPages,
  matchesFilter,
  mergeMessages,
  patchPages,
  recordNewMessage,
  shouldSendTyping,
  TYPING_EXPIRES_MS,
  unreadCount,
  type ConversationPages,
  type ConversationPatch,
  type InboxFilter,
} from '@openchat/api-client/inbox-state';

type Membership = Me['memberships'][number];

const STATUSES: Conversation['status'][] = ['open', 'pending', 'resolved', 'archived'];
const PRIORITIES: Conversation['priority'][] = ['low', 'normal', 'high', 'urgent'];
/** The host and path, which is what tells one page from another. The address was checked to be http or https. */
function pageLabel(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    return `${host}${pathname === '/' ? '' : pathname}`;
  } catch {
    return url;
  }
}

const STATUS_LABEL: Record<Conversation['status'], MessageKey> = { open: 'statusOpen', pending: 'statusPending', resolved: 'statusResolved', archived: 'statusArchived' };
const PRIORITY_LABEL: Record<Conversation['priority'], MessageKey> = { low: 'priorityLow', normal: 'priorityNormal', high: 'priorityHigh', urgent: 'priorityUrgent' };
const POLL_MS = 30_000;
/** Larger than any position, to ask for the newest page. */
const NEWEST = 2_147_483_647;

const listKey = (workspaceId: string) => ['conversations', workspaceId];
const threadKey = (workspaceId: string, id: string) => ['messages', workspaceId, id];
const TRANSLATION_WAIT_MS = 20_000;
const detailKey = (workspaceId: string, id: string) => ['conversation', workspaceId, id];
/** The workspace's teams (ADR-0031), which change rarely. The Members page changes them, and drops this cache. */
export const teamsKey = (workspaceId: string) => ['teams', workspaceId];
function useTeams(workspaceId: string) {
  return useQuery({ queryKey: teamsKey(workspaceId), queryFn: () => api.listTeams(workspaceId), staleTime: 60_000 }).data?.data ?? [];
}

const label = (conversation: Pick<Conversation, 'id' | 'contactName' | 'contactEmail'>) => conversation.contactName ?? conversation.contactEmail ?? t('visitorNumber', { id: conversation.id.slice(-6) });

function eachList(client: QueryClient, workspaceId: string, change: (data: ConversationPages, filter: InboxFilter) => ConversationPages) {
  for (const query of client.getQueryCache().findAll({ queryKey: listKey(workspaceId) })) {
    const filter = query.queryKey[2] as InboxFilter;
    const data = query.state.data as ConversationPages | undefined;
    if (data) client.setQueryData(query.queryKey, change(data, filter));
  }
}

function applyConversationPatch(client: QueryClient, workspaceId: string, patch: ConversationPatch) {
  client.setQueryData<Conversation>(detailKey(workspaceId, patch.id), (current) => (current ? applyPatch(current, patch) : current));
  let missing = false;
  eachList(client, workspaceId, (data, filter) => {
    const result = patchPages(data, patch, filter);
    // It may have just entered this view, and a patch does not hold a whole row.
    if (!result.found && patch.status !== undefined && matchesFilter({ status: patch.status, assignedMemberId: patch.assignedMemberId ?? null }, filter)) missing = true;
    return result.data;
  });
  if (missing) void client.invalidateQueries({ queryKey: listKey(workspaceId) });
}

async function catchUp(client: QueryClient, workspaceId: string, conversationId: string) {
  const key = threadKey(workspaceId, conversationId);
  void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) });
  // One page per pass, and a page shorter than full means that this is the end.
  for (let pass = 0; pass < 20; pass++) {
    const known = client.getQueryData<Message[]>(key);
    if (!known) return;
    const { data } = await api.listMessages(workspaceId, conversationId, { afterSeq: highestSeq(known) });
    if (data.length === 0) return;
    client.setQueryData<Message[]>(key, mergeMessages(client.getQueryData<Message[]>(key) ?? [], data));
    if (data.length < 50) return;
  }
}

interface TypingEntry {
  conversationId: string;
  actorType: string;
  actorId: string;
}


/** "Still need help?" in the widget: the help article the visitor was reading when they wrote (ADR-0023). */
function FromArticle({ workspaceId, articleId }: { workspaceId: string; articleId: string }) {
  const article = useQuery({ queryKey: ['help-article', workspaceId, articleId], queryFn: () => api.getHelpArticle(workspaceId, articleId), retry: false, staleTime: 60_000 });
  if (article.isPending) return null;
  return (
    <p className="text-xs text-slate-600 dark:text-slate-400">
      {article.data ? t('fromHelpArticle', { title: article.data.title }) : t('fromHelpArticleGone')}
    </p>
  );
}

/** A language tag by its name in the dashboard's language, such as Deutsch's "German" in English. */
function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames([intlLocale()], { type: 'language' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** The visitor's language, as their widget gave it (ADR-0024). A supervisor can correct it. */
function VisitorLanguage({ workspaceId, language, disabled, onChange }: { workspaceId: string; language: string | null; disabled: boolean; onChange: (language: string) => void }) {
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  const supervisor = me.data?.memberships.some((m) => m.workspace.id === workspaceId && m.role === 'supervisor') === true;
  if (!supervisor) return language ? <p className="text-xs text-slate-600 dark:text-slate-400">{t('visitorLanguage', { language: languageName(language) })}</p> : null;
  const known = VISITOR_LANGUAGES.some(([code]) => code === language);
  return (
    <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
      {t('visitorLanguageLabel')}
      <select className="field w-auto py-1 text-xs" value={language ?? ''} disabled={disabled} onChange={(e) => e.target.value && onChange(e.target.value)}>
        {!language && <option value="">{t('visitorLanguageUnknown')}</option>}
        {language && !known && <option value={language}>{languageName(language)}</option>}
        {VISITOR_LANGUAGES.map(([code, name]) => <option key={code} value={code} lang={code}>{name}</option>)}
      </select>
    </label>
  );
}

function useInboxSocket(workspaceId: string, selectedRef: { current: string | null }) {
  const client = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>('connecting');
  const [typing, setTyping] = useState<TypingEntry[]>([]);
  const [visitorsOnline, setVisitorsOnline] = useState<ReadonlySet<string>>(new Set());
  const [membersOnline, setMembersOnline] = useState<ReadonlySet<string>>(new Set());
  const realtime = useRef<Realtime | null>(null);

  useEffect(() => {
    const setOnline = (set: typeof setMembersOnline, id: string, online: boolean) =>
      set((current) => {
        const next = new Set(current);
        if (online) next.add(id);
        else next.delete(id);
        return next;
      });

    const onFrame = ({ type, data }: ServerFrame) => {
      switch (type) {
        case 'message.created': {
          const message = data.message as Message;
          let missing = false;
          eachList(client, workspaceId, (pages, filter) => {
            const result = recordNewMessage(pages, message);
            // A row beyond what is loaded should come to the top. Other views would refetch for no gain.
            if (!result.found && filter.status === 'open' && filter.assignee === undefined && filter.team === undefined && filter.teams === undefined) missing = true;
            return result.data;
          });
          if (missing) void client.invalidateQueries({ queryKey: listKey(workspaceId) });
          const detail = detailKey(workspaceId, message.conversationId);
          // Every message moves the version. Without the new one, the next change here would be refused.
          if (typeof data.conversationVersion === 'number') {
            const version = data.conversationVersion;
            client.setQueryData<Conversation>(detail, (current) => (current && current.version < version ? { ...current, version } : current));
          } else {
            void client.invalidateQueries({ queryKey: detail });
          }
          client.setQueryData<Conversation>(detail, (current) => (current && current.lastMessageSeq < message.seq ? { ...current, lastMessageSeq: message.seq, lastMessageAt: message.createdAt } : current));
          const key = threadKey(workspaceId, message.conversationId);
          const known = client.getQueryData<Message[]>(key);
          if (known) {
            client.setQueryData<Message[]>(key, mergeMessages(known, [message]));
            if (hasGap(known, message)) void catchUp(client, workspaceId, message.conversationId).catch(() => undefined);
          }
          break;
        }
        case 'conversation.created':
          void client.invalidateQueries({ queryKey: listKey(workspaceId) });
          break;
        case 'conversation.updated':
          applyConversationPatch(client, workspaceId, data.conversation as ConversationPatch);
          break;
        case 'conversation.targets':
          // Its response-time clocks moved (ADR-0041).
          applyTargets(client, workspaceId, String(data.conversationId), (data.responseTargets ?? null) as Conversation['responseTargets'] & object);
          break;
        case 'typing': {
          const actor = data.actor as { type: string; id: string };
          const entry = { conversationId: String(data.conversationId), actorType: actor.type, actorId: actor.id };
          setTyping((current) => [...current.filter((t) => t.actorId !== entry.actorId), entry]);
          setTimeout(() => setTyping((current) => current.filter((t) => t !== entry)), TYPING_EXPIRES_MS);
          break;
        }
        case 'presence.member':
          setOnline(setMembersOnline, String(data.memberId), data.online === true);
          break;
        case 'presence.visitor':
          setOnline(setVisitorsOnline, String(data.conversationId), data.online === true);
          break;
        case 'message.updated':
        case 'message.translated': {
          // A hint without the text: the message comes through REST, from that message on (ADR-0024, ADR-0026).
          const conversationId = String(data.conversationId);
          const key = threadKey(workspaceId, conversationId);
          const seq = client.getQueryData<Message[]>(key)?.find((m) => m.id === data.messageId)?.seq;
          if (seq !== undefined) {
            void api
              .listMessages(workspaceId, conversationId, { afterSeq: seq - 1 })
              .then(({ data: fresh }) => client.setQueryData<Message[]>(key, (known) => (known ? mergeMessages(known, fresh.filter((m) => known.some((k) => k.id === m.id))) : known)))
              .catch(() => undefined);
          }
          break;
        }
        default:
        // Clients ignore what they do not know, because clients and servers upgrade independently.
      }
    };

    const connection = createRealtime(
      { getTicket: () => api.createRealtimeTicket(workspaceId), openSocket: (url) => new WebSocket(url) as never },
      {
        onStatus: setStatus,
        onFrame,
        onConnected: () => {
          // Anything may have happened while this was away.
          void client.invalidateQueries({ queryKey: listKey(workspaceId) });
          if (selectedRef.current) void catchUp(client, workspaceId, selectedRef.current).catch(() => undefined);
        },
        onRevoked: () => void client.invalidateQueries({ queryKey: ['me'] }),
      },
    );
    realtime.current = connection;
    connection.start();
    return () => {
      connection.stop();
      realtime.current = null;
    };
  }, [client, workspaceId, selectedRef]);

  const polling = status === 'polling';
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      void client.invalidateQueries({ queryKey: listKey(workspaceId) });
      if (selectedRef.current) void catchUp(client, workspaceId, selectedRef.current).catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [client, workspaceId, polling, selectedRef]);

  return { status, typing, visitorsOnline, membersOnline, realtime };
}

function ConnectionNotice({ status }: { status: RealtimeStatus }) {
  if (status === 'connected' || status === 'connecting') return null;
  return (
    <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200" role="status">
      {t(status === 'polling' ? 'liveUnavailable' : 'reconnecting')}
    </p>
  );
}

/** The piece of a message a search found, with the words marked. The server matched ignoring case for A to Z. */
function Marked({ text, words }: { text: string; words: string }) {
  const at = words ? text.toLowerCase().indexOf(words.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-brand-100 text-inherit dark:bg-brand-900">{text.slice(at, at + words.length)}</mark>
      {text.slice(at + words.length)}
    </>
  );
}

function ConversationList(props: { workspaceId: string; memberId: string; selected: string | null; onSelect: (id: string) => void; visitorsOnline: ReadonlySet<string>; hidden: boolean }) {
  const { workspaceId, memberId, selected, onSelect, visitorsOnline } = props;
  // 'spam' is the Spam view (ADR-0030): email whose sender was not proven, in every status.
  const [view, setView] = useState<Conversation['status'] | 'spam'>('open');
  const spam = view === 'spam';
  const status: Conversation['status'] = spam ? 'open' : view;
  const [assignee, setAssignee] = useState<'all' | 'me' | 'none'>('all');
  // '' is every team, 'mine' the member's own teams, otherwise a team's ID (ADR-0031).
  const [team, setTeam] = useState('');
  // Response-time targets (ADR-0041): newest first, the soonest due first, or only those overdue.
  const [order, setOrder] = useState<'recent' | 'due' | 'overdue'>('recent');
  const now = useNow();
  const teams = useTeams(workspaceId);
  const myTeams = teams.filter((row) => row.memberIds.includes(memberId)).map((row) => row.id);
  const filter: InboxFilter = {
    status,
    assignee: assignee === 'all' ? undefined : assignee === 'me' ? memberId : 'none',
    ...(team === 'mine' ? { teams: myTeams } : team ? { team } : {}),
  };
  // A search is in every status and for everyone. It has its own cache key, so that live updates, which keep a
  // list to its filter, leave what was found alone. The words are sent once typing has paused.
  const [words, setWords] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(words.trim()), 300);
    return () => clearTimeout(timer);
  }, [words]);
  const list = useInfiniteQuery({
    // Spam has its own key too, so that live updates, which know nothing of spam, leave it alone.
    // Due soonest and Overdue have their own key too: live updates keep a list newest first, which they are not.
    queryKey: q ? ['conversation-search', workspaceId, q] : spam ? ['conversation-spam', workspaceId] : order !== 'recent' ? ['conversation-due', workspaceId, order, filter] : [...listKey(workspaceId), filter],
    queryFn: ({ pageParam }) =>
      api.listConversations(
        workspaceId,
        q
          ? { status: filter.status, q, cursor: pageParam }
          : spam
            ? { status: 'open', spam: true, cursor: pageParam }
            : { status: filter.status, assignee: filter.assignee, team: team || undefined, cursor: pageParam, ...(order === 'due' ? { sort: 'due' as const } : order === 'overdue' ? { overdue: true } : {}) },
      ),
    ...(q || spam ? { staleTime: 0 } : {}),
    ...(order !== 'recent' && !q && !spam ? { staleTime: 0, refetchInterval: 60_000 } : {}),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = list.data?.pages.flatMap((page) => page.data) ?? [];
  // The order is offered once a conversation here has a clock, so a workspace without targets sees nothing new.
  const hasClocks = order !== 'recent' || rows.some((row) => row.responseTargets);
  return (
    <section aria-label={t('conversations')} className={`min-w-0 flex-1 flex-col md:flex md:w-80 md:flex-none md:border-e md:border-slate-200 md:dark:border-slate-800 ${props.hidden ? 'hidden' : 'flex'}`}>
      <div className="px-3 pt-3">
        <input className="field w-full" type="search" aria-label={t('inboxSearch')} placeholder={t('inboxSearch')} maxLength={254} value={words} onChange={(e) => setWords(e.target.value)} />
      </div>
      <div className={`flex flex-wrap gap-2 border-b border-slate-200 p-3 dark:border-slate-800 ${q ? 'hidden' : ''}`}>
        <select className="field" aria-label={t('status')} value={view} onChange={(e) => setView(e.target.value as typeof view)}>
          {STATUSES.map((option) => <option key={option} value={option}>{t(STATUS_LABEL[option])}</option>)}
          <option value="spam">{t('spamView')}</option>
        </select>
        <select className={`field ${spam ? 'hidden' : ''}`} aria-label={t('assignedTo')} value={assignee} onChange={(e) => setAssignee(e.target.value as typeof assignee)}>
          <option value="all">{t('everyone')}</option>
          <option value="me">{t('me')}</option>
          <option value="none">{t('unassigned')}</option>
        </select>
        {(teams.length > 0 || team) && (
          <select className={`field ${spam ? 'hidden' : ''}`} aria-label={t('teamFilter')} value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">{t('allTeams')}</option>
            <option value="mine">{t('myTeams')}</option>
            {teams.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select>
        )}
        {hasClocks && (
          <select className={`field ${spam ? 'hidden' : ''}`} aria-label={t('inboxOrder')} value={order} onChange={(e) => setOrder(e.target.value === 'due' ? 'due' : e.target.value === 'overdue' ? 'overdue' : 'recent')}>
            <option value="recent">{t('inboxOrderRecent')}</option>
            <option value="due">{t('inboxOrderDue')}</option>
            <option value="overdue">{t('inboxOrderOverdue')}</option>
          </select>
        )}
      </div>
      {list.error ? <p className="error m-3" role="alert">{errorMessage(list.error)}</p> : null}
      {spam && !q && <p className="border-b border-slate-200 px-3 py-2 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">{t('spamHelp')}</p>}
      {list.isPending && <p className="p-4 text-sm" role="status">{t('loading')}</p>}
      {list.data && rows.length === 0 && (
        <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-slate-600 dark:text-slate-400">
          <Icon name="chat" className="size-8 text-slate-300 dark:text-slate-700" />
          {t('noConversations')}
        </div>
      )}
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
        {rows.map((row) => {
          const unread = unreadCount(row);
          return (
            <li key={row.id}>
              <button
                className={`flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-start text-sm transition-colors ${selected === row.id ? 'bg-brand-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'}`}
                aria-current={selected === row.id ? 'true' : undefined}
                onClick={() => onSelect(row.id)}
              >
                <span className="relative" aria-hidden="true">
                  <span className="avatar"><Initials name={row.contactName ?? row.contactEmail} /></span>
                  {visitorsOnline.has(row.id) && <span className="absolute -end-0.5 -bottom-0.5 size-3 rounded-full border-2 border-white bg-green-500 dark:border-slate-900" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate ${unread > 0 ? 'font-semibold' : ''}`}>{label(row)}</span>
                  {row.subject && <span className="block truncate text-xs text-slate-600 dark:text-slate-400">{row.subject}</span>}
                  {q && <span className="block truncate text-xs text-slate-600 dark:text-slate-400">{t(STATUS_LABEL[row.status])}</span>}
                  {row.searchMatch ? (
                    <span className="block truncate text-xs text-slate-600 dark:text-slate-400">
                      {row.searchMatch.type === 'internal_note' ? `${t('internalNote')}: ` : ''}
                      <Marked text={row.searchMatch.text} words={q} />
                    </span>
                  ) : row.lastMessage?.text ? (
                    <span className={`block truncate text-xs ${unread > 0 ? 'text-slate-900 dark:text-slate-100' : 'text-slate-600 dark:text-slate-400'}`}>
                      {row.lastMessage.type === 'internal_note' ? `${t('internalNote')}: ` : row.lastMessage.senderType === 'assistant' ? `${t('aiLabel')}: ` : ''}
                      {row.lastMessage.text}
                    </span>
                  ) : null}
                  {row.tags.length > 0 && <span className="block truncate text-xs text-slate-600 dark:text-slate-400">{row.tags.map((tag) => tag.name).join(', ')}</span>}
                </span>
                {row.channel === 'whatsapp' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">WhatsApp</span>}
                {row.channel === 'messenger' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">Messenger</span>}
                {row.channel === 'instagram' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">Instagram</span>}
                {row.channel === 'telegram' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">Telegram</span>}
                {row.channel === 'email' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">{t('channelEmail')}</span>}
                {row.assistantState === 'answering' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">{t('assistantAnswering')}</span>}
                <DueMark targets={row.responseTargets} now={now} />
                {row.priority === 'urgent' || row.priority === 'high' ? <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-950 dark:text-red-300">{t(PRIORITY_LABEL[row.priority])}</span> : null}
                {unread > 0 && <span className="min-w-5 rounded-full bg-brand-600 px-1.5 text-center text-xs leading-5 font-semibold text-white">{unread}<span className="sr-only"> {t('unread')}</span></span>}
              </button>
            </li>
          );
        })}
      </ul>
      {list.hasNextPage && <button className="button-quiet m-2" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{t('loadMore')}</button>}
    </section>
  );
}

const PREVIEW_LIMIT_BYTES = 5 * 1024 * 1024;

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const formatSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

function AttachmentView({ file }: { file: Message['attachments'][number] }) {
  const [preview, setPreview] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const previewable = file.contentType.startsWith('image/') && file.size <= PREVIEW_LIMIT_BYTES;
  useEffect(() => {
    if (!previewable) return;
    let url: string | null = null;
    let gone = false;
    api
      .downloadAttachment(file.url)
      .then((blob) => {
        if (gone) return;
        url = URL.createObjectURL(blob);
        setPreview(url);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file.url, previewable]);
  return (
    <div className="mt-1">
      {preview && <img className="mb-1 max-h-60 max-w-full rounded" src={preview} alt={file.filename} />}
      <button
        type="button"
        className="break-all underline"
        onClick={() => {
          setFailed(false);
          api.downloadAttachment(file.url).then((blob) => saveBlob(blob, file.filename)).catch(() => setFailed(true));
        }}
      >
        {t('download', { name: file.filename, size: formatSize(file.size) })}
      </button>
      {failed && <span role="alert"> {t('downloadFailed')}</span>}
    </div>
  );
}

const HANDOVER_REASON: Record<NonNullable<NonNullable<Message['assistant']>['reason']>, MessageKey> = {
  asked: 'handoverAsked',
  no_sources: 'handoverNoSources',
  unsure: 'handoverUnsure',
  turns: 'handoverTurns',
  limit: 'handoverLimit',
  error: 'handoverError',
};

/** A visitor's message with its translation for this member, or the means to get one (ADR-0024). */
function TranslatedContent({ workspaceId, message, reader, from }: { workspaceId: string; message: Message; reader: string; from: string }) {
  const client = useQueryClient();
  const [original, setOriginal] = useState(false);
  const translated = message.translations?.find((x) => x.language === reader);
  // The job usually takes about a second. After this, offer to try.
  const waitUntil = Date.parse(message.createdAt) + TRANSLATION_WAIT_MS;
  const [waiting, setWaiting] = useState(() => Date.now() < waitUntil);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setWaiting(false), Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waiting, waitUntil]);
  const ask = useMutation({
    mutationFn: () => api.translateMessage(workspaceId, message.conversationId, message.id, reader),
    onSuccess: (done) =>
      client.setQueryData<Message[]>(threadKey(workspaceId, message.conversationId), (list) =>
        list?.map((m) => (m.id === message.id ? { ...m, translations: [...(m.translations ?? []).filter((x) => x.language !== done.language), done] } : m)),
      ),
  });
  if (translated) {
    return (
      <>
        <div dir="auto" className="break-words whitespace-pre-wrap" lang={original ? from : reader}>{original ? message.content : translated.content}</div>
        <p className="mt-1.5 text-xs opacity-75">
          {t('translatedFrom', { language: languageName(from) })} ·{' '}
          <button type="button" className="underline" onClick={() => setOriginal(!original)}>{t(original ? 'showTranslation' : 'showOriginal')}</button>
        </p>
      </>
    );
  }
  return (
    <>
      <div dir="auto" className="break-words whitespace-pre-wrap" lang={from}>{message.content}</div>
      <p className="mt-1.5 text-xs opacity-75">
        {waiting || ask.isPending ? (
          <span role="status">{t('translating')}</span>
        ) : (
          <button type="button" className="underline" onClick={() => ask.mutate()}>{t('translate')}</button>
        )}
        {ask.error ? <span role="alert"> {errorMessage(ask.error)}</span> : null}
      </p>
    </>
  );
}

/** A member's reply sent translated (ADR-0024): their own words, and what the visitor received a tap away. */
function SentTranslated({ message, original }: { message: Message; original: { language: string; content: string } }) {
  const [sent, setSent] = useState(false);
  return (
    <>
      <div dir="auto" className="break-words whitespace-pre-wrap" lang={sent ? undefined : original.language}>{sent ? message.content : original.content}</div>
      <p className="mt-1.5 text-xs opacity-75">
        {t('sentTranslated')} ·{' '}
        <button type="button" className="underline" onClick={() => setSent(!sent)}>{t(sent ? 'showYourWords' : 'showSent')}</button>
      </p>
    </>
  );
}

function MessageBubble({ workspaceId, message, translation, instagram = false }: { workspaceId: string; message: Message; translation?: { workspaceId: string; reader: string; from: string } | null; instagram?: boolean }) {
  const shown = message.sender.displayName ?? t('agent');
  if (message.assistant?.kind === 'handover') {
    return (
      <li className="text-center text-xs text-slate-600 dark:text-slate-400" data-seq={message.seq}>
        <span className="me-1.5 rounded border border-slate-400 px-1 font-semibold dark:border-slate-500">{t('aiLabel')}</span>
        {t('assistantHandedOver', { name: shown, reason: t(HANDOVER_REASON[message.assistant.reason ?? 'unsure']) })}
      </li>
    );
  }
  const note = message.visibility === 'internal';
  // The assistant speaks for the team, so it sits on the team's side, set apart from people by its colour and label.
  const ai = message.assistant?.kind === 'answer';
  // A reply typed in Meta's own inbox (ADR-0027) is the team's too, though no member wrote it here.
  const echo = message.messenger?.echo === true;
  // A website's greeting the visitor answered (ADR-0032) is the team's words too, written in advance.
  // So is a message an automation rule sent the customer (ADR-0040 step 2): from the website, marked as the rule's.
  const greeting = message.greeting !== undefined || ((message.automation !== undefined || message.flow !== undefined) && message.sender.type === 'system');
  const fromTeam = message.sender.type === 'member' || ai || echo || greeting;
  // A note an automation rule wrote (ADR-0040) is the rule's, though it is in the name of whoever last saved it.
  const sender = message.automation ? t('automationRuleNamed', { name: message.automation.ruleName }) : message.flow && message.sender.type === 'system' ? t('flowNamed', { name: message.flow.flowName }) : ai ? shown : greeting ? t('messageGreeting') : echo ? t(instagram ? 'sentFromInstagram' : 'sentFromMessenger') : message.sender.type === 'visitor' ? t('visitor') : message.sender.type === 'system' ? t('system') : message.sender.removed ? t('removedPerson', { name: shown }) : shown;
  const look = note
    ? 'border border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100'
    : ai || greeting
      ? 'rounded-ee-md border border-slate-300 bg-slate-100 text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
      : fromTeam
        ? 'rounded-ee-md bg-brand-600 text-white'
        : 'rounded-es-md bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100';
  return (
    <li className={`flex ${fromTeam ? 'justify-end' : 'justify-start'}`} data-seq={message.seq}>
      <div className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm shadow-sm ${look}`}>
        <div className="mb-1 text-xs opacity-85">
          {ai && <span className="me-1.5 rounded border border-current px-1 font-semibold">{t('aiLabel')}</span>}
          {message.whatsapp?.template && <span className="me-1.5 rounded border border-current px-1 font-semibold" title={message.whatsapp.template.name}>{t('templateLabel')}</span>}
          {note ? t('internalNoteFrom', { name: sender }) : sender} · <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' })}</time>
        </div>
        {message.content && translation && message.sender.type === 'visitor' && message.type === 'text' ? (
          <TranslatedContent workspaceId={translation.workspaceId} message={message} reader={translation.reader} from={translation.from} />
        ) : message.original ? (
          <SentTranslated message={message} original={message.original} />
        ) : (
          message.content && <div dir="auto" className="break-words whitespace-pre-wrap">{message.content}</div>
        )}
        {message.attachments.map((file) => <AttachmentView key={file.id} file={file} />)}
        {message.flow?.choices && <p className="mt-1 text-xs opacity-80">{t('flowButtonsShown', { list: message.flow.choices.map((c) => c.label).join(' · ') })}</p>}
        {message.email && !message.email.delivery && <EmailNote state={message.email} />}
        {message.email?.delivery && <EmailDelivery workspaceId={workspaceId} message={message} />}
        {message.whatsapp && <WhatsAppNote state={message.whatsapp} />}
        {message.messenger && (instagram ? <InstagramNote state={message.messenger} /> : <MessengerNote state={message.messenger} />)}
        {message.telegram && <TelegramNote state={message.telegram} />}
        {message.whatsapp?.delivery && <ReplyDelivery workspaceId={workspaceId} message={message} channel="whatsapp" />}
        {message.messenger?.delivery && <ReplyDelivery workspaceId={workspaceId} message={message} channel="messenger" instagram={instagram} />}
        {message.telegram?.delivery && <ReplyDelivery workspaceId={workspaceId} message={message} channel="telegram" />}
      </div>
    </li>
  );
}

/**
 * A visitor's answer to a reply email (ADR-0029), or a customer's email in an email conversation (ADR-0030). The
 * address is shown only when it is not the contact's own.
 */
function EmailNote({ state }: { state: NonNullable<Message['email']> }) {
  return (
    <p className="mt-1 text-xs italic opacity-85">
      {state.from ? t('byEmailFrom', { address: state.from }) : t('byEmail')}
      {state.proven === false ? ` · ${t('emailNotProven')}` : ''}
      {state.cc?.length ? ` · ${t('emailCc', { addresses: state.cc.join(', ') })}` : ''}
      {state.filesNotKept ? ` · ${t('emailFilesNotKept', { count: state.filesNotKept })}` : ''}
    </p>
  );
}

/** What a WhatsApp message holds that is not shown here (ADR-0026): a file on its way or not kept, or something only WhatsApp shows. */
function WhatsAppNote({ state }: { state: NonNullable<Message['whatsapp']> }) {
  const text =
    state.media === 'pending'
      ? t('whatsappMediaPending')
      : state.media === 'failed'
        ? t('whatsappMediaFailed')
        : state.unsupported === 'reaction'
          ? t('whatsappReaction')
          : state.unsupported
            ? t('whatsappUnsupported', { kind: state.unsupported })
            : null;
  return text ? <p className="mt-1 text-xs italic opacity-85">{text}</p> : null;
}

/** The same for a Messenger message (ADR-0027). */
function MessengerNote({ state }: { state: NonNullable<Message['messenger']> }) {
  const text =
    state.media === 'pending'
      ? t('messengerMediaPending')
      : state.media === 'failed'
        ? t('messengerMediaFailed')
        : state.unsupported === 'reaction'
          ? t('messengerReaction')
          : state.unsupported && state.echo
            ? t('messengerEchoUnsupported', { kind: state.unsupported })
            : state.unsupported
              ? t('messengerUnsupported', { kind: state.unsupported })
              : null;
  return text ? <p className="mt-1 text-xs italic opacity-85">{text}</p> : null;
}

/** The same for an Instagram message (ADR-0028), which shares Messenger's fields and adds what only Instagram sends. */
const INSTAGRAM_KINDS = {
  reaction: 'messengerReaction',
  story_reply: 'instagramStoryReply',
  story_mention: 'instagramStoryMention',
  share: 'instagramShare',
  ephemeral: 'instagramEphemeral',
  unsent: 'instagramUnsent',
} as const;
function InstagramNote({ state }: { state: NonNullable<Message['messenger']> }) {
  const kind = state.unsupported;
  const text =
    state.media === 'pending'
      ? t('instagramMediaPending')
      : state.media === 'failed'
        ? t('instagramMediaFailed')
        : kind && state.echo
          ? t('instagramEchoUnsupported', { kind })
          : kind && kind in INSTAGRAM_KINDS
            ? t(INSTAGRAM_KINDS[kind as keyof typeof INSTAGRAM_KINDS])
            : kind
              ? t('instagramUnsupported')
              : null;
  return text ? <p className="mt-1 text-xs italic opacity-85">{text}</p> : null;
}

/** The same for a Telegram message (ADR-0036): a file, an edit, a reaction, Start, a block, or what only Telegram shows. */
function TelegramNote({ state }: { state: NonNullable<Message['telegram']> }) {
  const text =
    state.media === 'pending'
      ? t('telegramMediaPending')
      : state.media === 'failed'
        ? t('telegramMediaFailed')
        : state.started
          ? state.start
            ? t('telegramStartedFrom', { payload: state.start })
            : t('telegramStarted')
          : state.event
            ? t(state.event === 'blocked' ? 'telegramBlocked' : 'telegramUnblocked')
            : state.edited
              ? t('telegramEdited')
              : state.reaction
                ? t('telegramReaction')
                : state.unsupported === 'large_file'
                  ? t('telegramLargeFile')
                  : state.unsupported
                    ? t('telegramUnsupported', { kind: state.unsupported })
                    : null;
  return text ? <p className="mt-1 text-xs italic opacity-85">{text}</p> : null;
}

const DELIVERY_TEXT = { sending: 'whatsappSending', sent: 'whatsappSent', delivered: 'whatsappDelivered', read: 'whatsappRead' } as const;

/** Why a reply did not reach the customer, in the member's words. Meta's codes for the common cases, its number otherwise. */
function whatsappFailure(error: NonNullable<Message['whatsapp']>['error']): string {
  if (!error || error.reason === 'unavailable') return t('whatsappErrorUnavailable');
  if (error.reason === 'window_closed') return t('whatsappErrorWindow');
  if (error.reason === 'not_connected') return t('whatsappErrorNotConnected');
  if (error.code === 190) return t('whatsappErrorToken');
  if (error.code === 131026) return t('whatsappErrorUndeliverable');
  return t('whatsappErrorMeta', { code: String(error.code ?? '?') });
}

/** The same for Messenger, and Instagram (ADR-0028). 551: the person cannot be reached; 190: the Page token is no longer valid. */
function messengerFailure(error: NonNullable<Message['messenger']>['error'], instagram: boolean): string {
  if (!error || error.reason === 'unavailable') return t(instagram ? 'instagramErrorUnavailable' : 'messengerErrorUnavailable');
  if (error.reason === 'window_closed') return t('whatsappErrorWindow');
  if (error.reason === 'not_connected') return t(instagram ? 'instagramErrorNotConnected' : 'messengerErrorNotConnected');
  if (error.code === 190) return t('messengerErrorToken');
  if (error.code === 551) return t(instagram ? 'instagramErrorUndeliverable' : 'messengerErrorUndeliverable');
  return t(instagram ? 'instagramErrorMeta' : 'messengerErrorMeta', { code: String(error.code ?? '?') });
}

/**
 * The same for Telegram (ADR-0036 step 2). 401: the bot's token was revoked. Otherwise Telegram's own words, which are
 * in English and say what was wrong.
 */
function telegramFailure(error: NonNullable<Message['telegram']>['error']): string {
  if (!error || error.reason === 'unavailable') return t('telegramErrorUnavailable');
  if (error.reason === 'blocked') return t('telegramErrorBlocked');
  if (error.reason === 'not_connected') return t('telegramErrorNotConnected');
  if (error.code === 401) return t('telegramErrorToken');
  return t('telegramErrorTelegram', { code: String(error.code ?? '?'), description: error.description ?? '' });
}

const RETRY = { whatsapp: api.retryWhatsAppMessage, messenger: api.retryMessengerMessage, telegram: api.retryTelegramMessage } as const;

/** A reply on WhatsApp (ADR-0026), Messenger (ADR-0027) or Telegram (ADR-0036): its status, or why it failed, with Try again. */
function ReplyDelivery({ workspaceId, message, channel, instagram = false }: { workspaceId: string; message: Message; channel: 'whatsapp' | 'messenger' | 'telegram'; instagram?: boolean }) {
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: () => RETRY[channel](workspaceId, message.conversationId, message.id),
    onSuccess: (updated) => client.setQueryData<Message[]>(threadKey(workspaceId, message.conversationId), (known) => mergeMessages(known ?? [], [updated])),
    // The window may have closed since: the composer hears it from the conversation.
    onError: () => void client.invalidateQueries({ queryKey: detailKey(workspaceId, message.conversationId) }),
  });
  const delivery = message[channel]?.delivery;
  if (!delivery) return null;
  if (delivery !== 'failed') return <p className="mt-1 text-end text-xs opacity-85">{t(DELIVERY_TEXT[delivery])}</p>;
  const reason = channel === 'whatsapp' ? whatsappFailure(message.whatsapp?.error) : channel === 'telegram' ? telegramFailure(message.telegram?.error) : messengerFailure(message.messenger?.error, instagram);
  return (
    <div className="mt-1.5 text-xs" role="status">
      <p className="font-semibold">{t('whatsappNotDelivered', { reason })}</p>
      <button type="button" className="mt-1 underline" disabled={retry.isPending} onClick={() => retry.mutate()}>{t('tryAgain')}</button>
      {retry.error ? <p role="alert">{errorMessage(retry.error)}</p> : null}
    </div>
  );
}

const EMAIL_FAILURE = { suppressed: 'emailErrorSuppressed', no_address: 'emailErrorNoAddress', too_large: 'emailErrorTooLarge', unavailable: 'emailErrorUnavailable' } as const;

/** A reply in an email conversation (ADR-0030): whether its email went, or why not, with Try again. */
function EmailDelivery({ workspaceId, message }: { workspaceId: string; message: Message }) {
  const client = useQueryClient();
  const retry = useMutation({
    mutationFn: () => api.retryEmailMessage(workspaceId, message.conversationId, message.id),
    onSuccess: (updated) => client.setQueryData<Message[]>(threadKey(workspaceId, message.conversationId), (known) => mergeMessages(known ?? [], [updated])),
  });
  const delivery = message.email?.delivery;
  if (!delivery) return null;
  if (delivery !== 'failed') return <p className="mt-1 text-end text-xs opacity-85">{t(delivery === 'sending' ? 'whatsappSending' : 'emailSent')}</p>;
  return (
    <div className="mt-1.5 text-xs" role="status">
      <p className="font-semibold">{t('emailNotSent', { reason: t(EMAIL_FAILURE[message.email?.error?.reason ?? 'unavailable']) })}</p>
      <button type="button" className="mt-1 underline" disabled={retry.isPending} onClick={() => retry.mutate()}>{t('tryAgain')}</button>
      {retry.error ? <p role="alert">{errorMessage(retry.error)}</p> : null}
    </div>
  );
}

/** What the composer says about Meta's 24-hour window, by channel. */
const WINDOW_TEXT = {
  whatsapp: { open: 'whatsappWindowOpen', closed: 'whatsappWindowClosed' },
  messenger: { open: 'messengerWindowOpen', closed: 'messengerWindowClosed' },
  instagram: { open: 'instagramWindowOpen', closed: 'instagramWindowClosed' },
  // Telegram has no window (ADR-0036): the composer closes only while the customer has blocked the bot.
  telegram: { open: 'telegramBlockedComposer', closed: 'telegramBlockedComposer' },
} as const;

/** A reply that could not be translated is not sent (ADR-0024): the member chooses what happens. */
const TRANSLATION_REFUSALS = new Set(['translation_failed', 'translation_limit', 'translation_unavailable']);

/** Whether Meta's 24-hour window for replies is open now, looked at again each minute. Undefined for the website. */
function useReplyWindow(endsAt: string | null | undefined): { open: boolean; until: Date | null } | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endsAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [endsAt]);
  if (endsAt === undefined) return undefined;
  const until = endsAt === null ? null : new Date(endsAt);
  return { open: until !== null && until.getTime() > now, until };
}

function Composer(props: { workspaceId: string; conversationId: string; drafts: Map<string, string>; realtime: { current: Realtime | null }; translateTo: string | null; replyWindow?: { channel: 'whatsapp' | 'messenger' | 'instagram' | 'telegram'; endsAt: string | null; websiteId?: string; contactName?: string | null } | undefined }) {
  const { workspaceId, conversationId, drafts, realtime, translateTo } = props;
  const channel = props.replyWindow?.channel;
  const replyWindow = useReplyWindow(props.replyWindow ? props.replyWindow.endsAt : undefined);
  // Past Meta's window only notes can be written (ADR-0026, ADR-0027). The conversation may load after this.
  const notesOnly = replyWindow?.open === false;
  const client = useQueryClient();
  const [draft, setDraftState] = useState(() => drafts.get(conversationId) ?? '');
  const [mode, setMode] = useState<'text' | 'internal_note'>('text');
  useEffect(() => {
    if (notesOnly) setMode('internal_note');
  }, [notesOnly]);
  const lastTyping = useRef(0);
  // Kept across failures, so that a retry of the same words cannot send them twice.
  const attempt = useRef<{ id: string; content: string; type: string; files: string } | null>(null);
  const [files, setFiles] = useState<{ id: string; filename: string }[]>([]);
  const [uploading, setUploading] = useState(0);
  const [uploadError, setUploadError] = useState<unknown>(null);
  const picker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  // Null: closed. Otherwise what is being searched for.
  const [saved, setSaved] = useState<string | null>(null);
  // WhatsApp templates (ADR-0034), offered once Meta's window has closed.
  const [templates, setTemplates] = useState(false);
  const templateWebsite = channel === 'whatsapp' && notesOnly ? props.replyWindow?.websiteId : undefined;
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  const supervisor = me.data?.memberships.some((m) => m.workspace.id === workspaceId && m.role === 'supervisor') === true;
  const upload = (picked: File[]) => {
    setUploadError(null);
    setUploading((count) => count + picked.length);
    for (const file of picked) {
      api
        .uploadAttachment(workspaceId, conversationId, file)
        .then((stored) => setFiles((known) => [...known, { id: stored.id, filename: stored.filename }]))
        .catch((error: unknown) => setUploadError(error))
        .finally(() => setUploading((count) => count - 1));
    }
  };
  const setDraft = (value: string) => {
    drafts.set(conversationId, value);
    setDraftState(value);
  };
  const send = useMutation({
    mutationFn: (input: { id: string; content: string; type: 'text' | 'internal_note'; attachmentIds: string[]; translate: boolean }) =>
      api.sendMessage(workspaceId, conversationId, { clientMessageId: input.id, type: input.type, content: input.content, ...(input.attachmentIds.length > 0 ? { attachmentIds: input.attachmentIds } : {}), ...(input.translate ? { translate: true } : {}) }),
    onSuccess: (message) => {
      attempt.current = null;
      client.setQueryData<Message[]>(threadKey(workspaceId, conversationId), (known) => mergeMessages(known ?? [], [message]));
      // This send moved the conversation's version, and the socket may be down.
      void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) });
      setDraft('');
      setFiles([]);
    },
    // Meta's window closed while the member wrote: the conversation says so, and the composer follows.
    onError: (error) => {
      if (error instanceof ApiError && (error.code === 'whatsapp_window_closed' || error.code === 'messenger_window_closed' || error.code === 'instagram_window_closed' || error.code === 'telegram_blocked')) void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) });
    },
  });
  const submit = (untranslated = false) => {
    const content = draft.trim();
    if ((!content && files.length === 0) || send.isPending || uploading > 0) return;
    const attachmentIds = files.map((file) => file.id);
    const fileKey = attachmentIds.join();
    if (attempt.current?.content !== content || attempt.current.type !== mode || attempt.current.files !== fileKey) attempt.current = { id: crypto.randomUUID(), content, type: mode, files: fileKey };
    send.mutate({ id: attempt.current.id, content, type: mode, attachmentIds, translate: mode === 'text' && translateTo !== null && !untranslated });
  };
  const note = mode === 'internal_note';
  const refused = send.error instanceof ApiError && TRANSLATION_REFUSALS.has(send.error.code);
  return (
    <form
      className={`space-y-2 border-t p-3 ${note ? 'border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950' : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="tabs" role="group" aria-label={t('kindOfMessage')}>
        <button type="button" className="tab" aria-pressed={!note} disabled={notesOnly} onClick={() => setMode('text')}>{t('reply')}</button>
        <button type="button" className="tab" aria-pressed={note} onClick={() => setMode('internal_note')}>{t('internalNote')}</button>
      </div>
      {replyWindow && channel && (
        <p className="text-xs text-slate-600 dark:text-slate-400">
          {replyWindow.open && replyWindow.until
            ? t(WINDOW_TEXT[channel].open, { time: replyWindow.until.toLocaleString(intlLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }) })
            : t(WINDOW_TEXT[channel].closed)}
          {templateWebsite && !templates && (
            <button type="button" className="ms-2 underline" onClick={() => setTemplates(true)}>{t('showTemplates')}</button>
          )}
        </p>
      )}
      {templateWebsite && templates && (
        <WhatsAppTemplates
          workspaceId={workspaceId}
          websiteId={templateWebsite}
          conversationId={conversationId}
          contactName={props.replyWindow?.contactName ?? null}
          onSent={(message) => {
            client.setQueryData<Message[]>(threadKey(workspaceId, conversationId), (known) => mergeMessages(known ?? [], [message]));
            void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) });
            setTemplates(false);
          }}
          onClose={() => setTemplates(false)}
        />
      )}
      {saved !== null && (
        <SavedReplies
          workspaceId={workspaceId}
          supervisor={supervisor}
          query={saved}
          onQuery={setSaved}
          onClose={() => {
            setSaved(null);
            box.current?.focus();
          }}
          onPick={(content) => {
            setDraft(draft.trim() ? `${draft.replace(/\s+$/, '')} ${content}` : content);
            setSaved(null);
            box.current?.focus();
          }}
        />
      )}
      <textarea dir="auto"
        ref={box}
        className="field resize-none"
        rows={3}
        maxLength={16000}
        aria-label={t(note ? 'internalNote' : 'reply')}
        placeholder={t(note ? 'notePlaceholder' : 'replyPlaceholder')}
        value={draft}
        onChange={(event) => {
          // A slash in an empty box asks for a saved reply, as in other inboxes.
          if (event.target.value === '/' && draft === '') {
            setSaved('');
            return;
          }
          setDraft(event.target.value);
          const now = Date.now();
          if (event.target.value && shouldSendTyping(lastTyping.current, now)) {
            lastTyping.current = now;
            realtime.current?.send('typing.set', { conversationId, isTyping: true, internal: note });
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {!note && translateTo && <p className="text-xs text-slate-600 dark:text-slate-400">{t('replyTranslatedInto', { language: languageName(translateTo) })}</p>}
      {send.error ? <p className="error" role="alert">{t('notSent', { error: errorMessage(send.error) })}</p> : null}
      {refused && !send.isPending && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="button-quiet" onClick={() => submit()}>{t('tryAgain')}</button>
          <button type="button" className="button-quiet" onClick={() => submit(true)}>{t('sendUntranslated')}</button>
        </div>
      )}
      {uploadError ? <p className="error" role="alert">{t('fileNotAdded', { error: errorMessage(uploadError) })}</p> : null}
      {(files.length > 0 || uploading > 0) && (
        <ul className="flex flex-wrap gap-2 text-xs" aria-label={t('filesToSend')}>
          {files.map((file) => (
            <li key={file.id} className="flex items-center gap-1 rounded bg-slate-100 px-2 py-1 dark:bg-slate-800">
              <span className="break-all">{file.filename}</span>
              <button type="button" aria-label={t('removeFile', { name: file.filename })} onClick={() => setFiles((known) => known.filter((other) => other.id !== file.id))}>×</button>
            </li>
          ))}
          {uploading > 0 && <li className="px-2 py-1" role="status">{t('uploading')}</li>}
        </ul>
      )}
      <div className="flex flex-row-reverse items-center gap-2">
        <button className="button" disabled={send.isPending || uploading > 0 || (!draft.trim() && files.length === 0)}>
          <Icon name="send" className="size-4" />
          {t(note ? 'addNote' : 'sendReply')}
        </button>
        <button type="button" className="button-quiet me-auto border-transparent bg-transparent dark:bg-transparent" onClick={() => picker.current?.click()}>
          <Icon name="attach" className="size-4" />
          {t('attachFile')}
        </button>
        <button type="button" className="button-quiet border-transparent bg-transparent dark:bg-transparent" aria-expanded={saved !== null} onClick={() => setSaved(saved === null ? '' : null)}>
          <Icon name="savedReply" className="size-4" />
          {t('savedReplies')}
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label={t('fileToAttach')}
          onChange={(event) => {
            upload([...(event.target.files ?? [])]);
            event.target.value = '';
          }}
        />
      </div>
    </form>
  );
}

function ContactCard({ workspaceId, contactId, byEmail = false, shownAs, onErased }: { workspaceId: string; contactId: string; byEmail?: boolean; shownAs: string; onErased: () => void }) {
  const client = useQueryClient();
  const contact = useQuery({ queryKey: ['contact', workspaceId, contactId], queryFn: () => api.getContact(workspaceId, contactId) });
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  // Merging is for supervisors (ADR-0037); the server checks again.
  const supervisor = me.data?.memberships.some((m) => m.workspace.id === workspaceId && m.role === 'supervisor') === true;
  const [edits, setEdits] = useState<{ name?: string; phone?: string }>({});
  const save = useMutation({
    // An emptied field clears it. Only what was touched is sent.
    mutationFn: () => api.updateContact(workspaceId, contactId, Object.fromEntries(Object.entries(edits).map(([key, value]) => [key, value.trim() || null]))),
    onSuccess: (saved) => {
      client.setQueryData(['contact', workspaceId, contactId], saved);
      setEdits({});
      void client.invalidateQueries({ queryKey: listKey(workspaceId) });
      void client.invalidateQueries({ queryKey: ['conversation', workspaceId] });
    },
  });
  const data = contact.data;
  const field = (name: 'name' | 'phone', title: MessageKey, type: string) => (
    <label className="block text-xs font-medium">
      {t(title)}
      <input className="field mt-1 font-normal" type={type} value={edits[name] ?? data?.[name] ?? ''} maxLength={name === 'phone' ? 40 : 100} onChange={(e) => setEdits({ ...edits, [name]: e.target.value })} />
    </label>
  );
  const attributes = Object.entries(data?.attributes ?? {});
  const muted = 'text-xs text-slate-600 dark:text-slate-400';
  return (
    <form
      className="card space-y-2"
      aria-label={t('contact')}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <h3 className="text-sm font-medium">{t('contact')}</h3>
      {contact.error ? <p className="error" role="alert">{errorMessage(contact.error)}</p> : null}
      {field('name', 'name', 'text')}
      {/* The email is the visitor's to give, in the widget, with their consent to follow-ups. Nobody here can change it. */}
      {data && (
        <dl className="text-xs">
          <dt className="font-medium">{t('email')}</dt>
          <dd className="mt-1 text-sm break-all select-all">{data.email ?? <span className={`${muted} select-none`}>{t('emailNotGiven')}</span>}</dd>
        </dl>
      )}
      {data?.email && <p className={muted}>{t(byEmail ? 'emailFromHeader' : 'emailNotVerified')}</p>}
      {field('phone', 'phone', 'tel')}
      {save.error ? <p className="error" role="alert">{errorMessage(save.error)}</p> : null}
      {Object.keys(edits).length > 0 && <button className="button-quiet" disabled={save.isPending}>{t('saveContact')}</button>}
      {attributes.length > 0 && (
        <section className="space-y-1 border-t border-slate-200 pt-2 dark:border-slate-800" aria-label={t('websiteDetails')}>
          <h4 className="text-xs font-medium">{t('websiteDetails')}</h4>
          <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1 text-xs">
            {attributes.map(([name, value]) => (
              <Fragment key={name}>
                <dt className="break-words text-slate-600 dark:text-slate-400">{name}</dt>
                <dd className="break-words">{typeof value === 'boolean' ? t(value ? 'attributeYes' : 'attributeNo') : typeof value === 'number' ? value.toLocaleString(intlLocale()) : value}</dd>
              </Fragment>
            ))}
          </dl>
          <p className={muted}>{t('websiteDetailsNote')}</p>
        </section>
      )}
      {data && <p className={muted}>{t('firstSeen', { date: new Date(data.firstSeenAt).toLocaleDateString(intlLocale()) })}</p>}
      {data && supervisor && <ContactMerge workspaceId={workspaceId} contact={data} shownAs={shownAs} />}
      {data && <ContactRights workspaceId={workspaceId} contactId={contactId} label={data.name ?? data.email ?? t('thisVisitor')} onErased={onErased} />}
    </form>
  );
}

/** For a person asking for their data, or for it to be deleted. Only an installation admin may (ADR-0016). */
function ContactRights({ workspaceId, contactId, label, onErased }: { workspaceId: string; contactId: string; label: string; onErased: () => void }) {
  const client = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  const [notes, setNotes] = useState(false);
  const exported = useMutation({
    mutationFn: () => api.exportContact(workspaceId, contactId, notes),
    onSuccess: (data) => saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `contact-${contactId}.json`),
  });
  const erased = useMutation({
    mutationFn: () => api.eraseContact(workspaceId, contactId),
    onSuccess: () => {
      client.removeQueries({ queryKey: ['contact', workspaceId, contactId] });
      void client.invalidateQueries({ queryKey: listKey(workspaceId) });
      onErased();
    },
  });
  if (me.data?.isInstallationAdmin !== true) return null;
  return (
    <div className="space-y-2 border-t border-slate-200 pt-2 dark:border-slate-700" aria-label={t('personalData')}>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={notes} onChange={(e) => setNotes(e.target.checked)} />
        {t('exportWithNotes')}
      </label>
      <button type="button" className="button-quiet" disabled={exported.isPending} onClick={() => exported.mutate()}>{t('exportData')}</button>
      <button
        type="button"
        className="button-quiet text-red-700 dark:text-red-400"
        disabled={erased.isPending}
        onClick={() => {
          if (window.confirm(t('eraseConfirm', { name: label }))) erased.mutate();
        }}
      >
        {t('eraseContact')}
      </button>
      {exported.error ? <p className="error" role="alert">{errorMessage(exported.error)}</p> : null}
      {erased.error ? <p className="error" role="alert">{errorMessage(erased.error)}</p> : null}
    </div>
  );
}

/**
 * What automation rules did to the conversation (ADR-0040), one line per action, oldest first. Asked for again when
 * the conversation or its tags change.
 */
function AutomationHistory({ workspaceId, conversation, members }: { workspaceId: string; conversation: Conversation; members: Member[] }) {
  const teams = useTeams(workspaceId);
  const tags = useQuery({ queryKey: ['tags', workspaceId], queryFn: () => api.listTags(workspaceId) });
  const events = useQuery({
    queryKey: ['conversation-events', workspaceId, conversation.id, conversation.version, conversation.tags.map((tag) => tag.id).join(',')],
    queryFn: () => api.listConversationEvents(workspaceId, conversation.id),
  });
  const byRules = events.data?.data.filter((event) => event.automation) ?? [];
  if (byRules.length === 0) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const tagName = (id: string) => tags.data?.data.find((tag) => tag.id === id)?.name ?? '…';
  const what = (event: (typeof byRules)[number]): string => {
    const d = event.details;
    switch (event.type) {
      case 'team_changed':
        return t('autoDescSetTeam', { team: teams.find((team) => team.id === d.teamId)?.name ?? '…' });
      case 'assigned':
        return t('autoDescAssign', { member: members.find((m) => m.id === d.assignedMemberId)?.name ?? '…' });
      case 'status_changed':
        return t('autoDescSetStatus', { status: t(d.status === 'resolved' ? 'statusResolved' : d.status === 'pending' ? 'statusPending' : 'statusOpen') });
      case 'tags_changed':
        return d.addedTagId ? t('autoDescAddTag', { tag: tagName(text(d.addedTagId)) }) : t('autoDescRemoveTag', { tag: tagName(text(d.removedTagId)) });
      default:
        return event.type;
    }
  };
  return (
    <section className="space-y-1" aria-label={t('automationHistory')}>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-400">{t('automationHistory')}</h3>
      <ul className="space-y-1 text-xs text-slate-600 dark:text-slate-400">
        {byRules.map((event) => (
          <li key={event.id}>{t('automationDid', { rule: event.automation!.ruleName, what: what(event) })}</li>
        ))}
      </ul>
    </section>
  );
}

function TagPicker({ workspaceId, conversation }: { workspaceId: string; conversation: Conversation }) {
  const client = useQueryClient();
  const available = useQuery({ queryKey: ['tags', workspaceId], queryFn: () => api.listTags(workspaceId) });
  const [name, setName] = useState('');
  const set = useMutation({
    mutationFn: async (next: Conversation['tags']) => {
      await api.setConversationTags(workspaceId, conversation.id, next.map((tag) => tag.id));
      return next;
    },
    onSuccess: (tags) => applyConversationPatch(client, workspaceId, { id: conversation.id, version: conversation.version, tags }),
  });
  const add = useMutation({
    mutationFn: () => api.createTag(workspaceId, name.trim()),
    onSuccess: (tag) => {
      setName('');
      void client.invalidateQueries({ queryKey: ['tags', workspaceId] });
      if (!conversation.tags.some((t) => t.id === tag.id)) set.mutate([...conversation.tags, tag]);
    },
  });
  const failure = add.error ?? set.error;
  const listId = `tags-${conversation.id}`;
  return (
    <section className="card space-y-2" aria-label={t('tags')}>
      <h3 className="text-sm font-medium">{t('tags')}</h3>
      <ul className="flex flex-wrap gap-1">
        {conversation.tags.map((tag) => (
          <li key={tag.id} className="flex items-center gap-1 rounded-full bg-slate-200 px-2 py-0.5 text-xs dark:bg-slate-800">
            {tag.name}
            <button type="button" className="cursor-pointer font-bold" aria-label={t('removeTag', { name: tag.name })} disabled={set.isPending} onClick={() => set.mutate(conversation.tags.filter((t) => t.id !== tag.id))}>×</button>
          </li>
        ))}
      </ul>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) add.mutate();
        }}
      >
        <input className="field" aria-label={t('addTag')} list={listId} maxLength={50} placeholder={t('addTag')} value={name} onChange={(e) => setName(e.target.value)} />
        <datalist id={listId}>{available.data?.data.map((tag) => <option key={tag.id} value={tag.name} />)}</datalist>
        <button className="button-quiet" disabled={add.isPending || set.isPending || !name.trim()}>{t('add')}</button>
      </form>
      {failure ? <p className="error" role="alert">{errorMessage(failure)}</p> : null}
    </section>
  );
}

function Thread(props: { workspaceId: string; conversationId: string; members: Member[]; typing: TypingEntry[]; visitorOnline: boolean; drafts: Map<string, string>; realtime: { current: Realtime | null }; onBack: () => void }) {
  const { workspaceId, conversationId, members, typing, drafts, realtime } = props;
  const client = useQueryClient();
  const teams = useTeams(workspaceId);
  const key = threadKey(workspaceId, conversationId);
  // No event says that the visitor moved to another page, so while they are online the conversation is read again.
  const conversation = useQuery({ queryKey: detailKey(workspaceId, conversationId), queryFn: () => api.getConversation(workspaceId, conversationId), refetchInterval: props.visitorOnline ? 20_000 : false });
  const messages = useQuery({
    queryKey: key,
    // Merged, so that reading the newest page again keeps earlier pages already loaded.
    queryFn: async () => mergeMessages(client.getQueryData<Message[]>(key) ?? [], (await api.listMessages(workspaceId, conversationId, { beforeSeq: NEWEST })).data),
  });
  const rows = messages.data ?? [];
  const [noMoreHistory, setNoMoreHistory] = useState(false);
  const older = useMutation({
    mutationFn: () => api.listMessages(workspaceId, conversationId, { beforeSeq: rows[0]!.seq }),
    onSuccess: ({ data }) => {
      if (data.length === 0) setNoMoreHistory(true);
      client.setQueryData<Message[]>(key, (known) => mergeMessages(known ?? [], data));
    },
  });
  const update = useMutation({
    mutationFn: (change: Omit<Parameters<typeof api.updateConversation>[2], 'expectedVersion'>) => api.updateConversation(workspaceId, conversationId, { ...change, expectedVersion: conversation.data!.version }),
    onSuccess: (updated) => applyConversationPatch(client, workspaceId, updated),
    onError: () => void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) }),
  });

  // Stay at the newest message if already there, and never pull someone away from reading history.
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const newest = highestSeq(rows);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  }, [newest]);

  const last = conversation.data?.lastMessageSeq ?? 0;
  const reported = useRef(0);
  const markRead = useCallback(() => {
    if (document.visibilityState !== 'visible' || newest === 0 || newest <= reported.current || (conversation.data?.lastReadSeq ?? 0) >= newest) return;
    reported.current = newest;
    api
      .markConversationRead(workspaceId, conversationId, newest)
      .then(() => {
        eachList(client, workspaceId, (data) => markReadInPages(data, conversationId, newest));
        client.setQueryData<Conversation>(detailKey(workspaceId, conversationId), (current) => (current ? { ...current, lastReadSeq: Math.max(current.lastReadSeq, newest) } : current));
      })
      .catch(() => {
        // It stays unread, and the next look tries again.
        reported.current = 0;
      });
  }, [client, conversation.data?.lastReadSeq, conversationId, newest, workspaceId]);
  useEffect(() => {
    markRead();
    document.addEventListener('visibilitychange', markRead);
    return () => document.removeEventListener('visibilitychange', markRead);
  }, [markRead, last]);

  const memberName = (id: string) => members.find((m) => m.id === id)?.name ?? t('teammate');
  const typists = typing.filter((entry) => entry.conversationId === conversationId).map((entry) => (entry.actorType === 'visitor' ? t('theVisitor') : memberName(entry.actorId)));
  const data = conversation.data;
  // Translated for this member when the workspace translates and the visitor writes in another language (ADR-0024).
  const translationSettings = useQuery({ queryKey: ['translation', workspaceId], queryFn: () => api.getTranslationSettings(workspaceId), staleTime: 60_000 });
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  const reader = me.data?.language ?? getLocale();
  const from = data?.visitorLanguage ?? null;
  const translation = translationSettings.data?.enabled && from && !sameLanguage(from, reader) ? { workspaceId, reader, from } : null;
  // Replies go out translated only for a member whose account has a language: the server translates from it.
  const translateTo = translationSettings.data?.enabled && from && me.data?.language && !sameLanguage(from, me.data.language) ? from : null;
  const conflict = update.error instanceof ApiError && update.error.status === 409;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
    <section aria-label={t('conversation')} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <button className="button-quiet m-3 mb-0 self-start md:hidden" onClick={props.onBack}>
        <Icon name="back" className="size-4" />
        {t('backToList')}
      </button>
      {data && (
        <header className="space-y-3 border-b border-slate-200 p-4 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <span className="avatar size-10 text-sm" aria-hidden="true"><Initials name={data.contactName ?? data.contactEmail} /></span>
            <h2 className="min-w-0 font-semibold">
              <span className="block truncate">{label(data)}</span>
              {data.channel === 'whatsapp' || data.channel === 'messenger' || data.channel === 'instagram' || data.channel === 'email' || data.channel === 'telegram' ? (
                <span className="block text-xs font-normal text-slate-600 dark:text-slate-400">
                  {t(data.channel === 'whatsapp' ? 'onWhatsApp' : data.channel === 'instagram' ? 'onInstagram' : data.channel === 'email' ? 'onEmail' : data.channel === 'telegram' ? 'onTelegram' : 'onMessenger')}
                  {data.channel === 'email' && data.subject ? ` · ${data.subject}` : ''}
                  {data.channel === 'email' && data.spamAt ? <span className="ms-2 rounded-full border border-red-300 px-2 py-0.5 font-medium text-red-700 dark:border-red-800 dark:text-red-400">{t('inSpam')}</span> : null}
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-xs font-normal text-slate-600 dark:text-slate-400">
                  <span className={`size-2 rounded-full ${props.visitorOnline ? 'bg-green-500' : 'bg-slate-300 dark:bg-slate-600'}`} aria-hidden="true" />
                  {t(props.visitorOnline ? 'onlineNow' : 'offline')}
                </span>
              )}
              {data.visitorPage && (
                <span className="block truncate text-xs font-normal text-slate-600 dark:text-slate-400">
                  {t(props.visitorOnline ? 'viewingPage' : 'lastViewedPage')}{' '}
                  <a className="underline" href={data.visitorPage.url} target="_blank" rel="noopener noreferrer">{pageLabel(data.visitorPage.url)}</a>
                </span>
              )}
              {data.rating && (
                <span className="block text-xs font-normal text-slate-600 dark:text-slate-400">
                  <span className={`font-medium ${data.rating.value === 'good' ? 'text-green-700 dark:text-green-400' : 'text-red-700 dark:text-red-400'}`}>{t(data.rating.value === 'good' ? 'ratedGood' : 'ratedBad')}</span>
                  {data.rating.comment && <span className="ms-1 break-words">“{data.rating.comment}”</span>}
                </span>
              )}
            </h2>
          </div>
          {data.assistantState === 'answering' && <p className="text-xs text-slate-600 dark:text-slate-400" role="status">{t('assistantAnsweringHelp')}</p>}
          {data.helpArticleId && <FromArticle workspaceId={workspaceId} articleId={data.helpArticleId} />}
          <VisitorLanguage workspaceId={workspaceId} language={data.visitorLanguage} disabled={update.isPending} onChange={(visitorLanguage) => update.mutate({ visitorLanguage })} />
          <div className="flex flex-wrap gap-2">
            {data.channel === 'email' && (
              <button type="button" className="button-quiet" disabled={update.isPending} onClick={() => update.mutate({ spam: !data.spamAt }, { onSuccess: () => { void client.invalidateQueries({ queryKey: ['conversation-spam', workspaceId] }); void client.invalidateQueries({ queryKey: listKey(workspaceId) }); } })}>
                {t(data.spamAt ? 'notSpam' : 'markSpam')}
              </button>
            )}
            <select className="field w-auto" aria-label={t('conversationStatus')} value={data.status} disabled={update.isPending} onChange={(e) => update.mutate({ status: e.target.value as Conversation['status'] })}>
              {STATUSES.map((option) => <option key={option} value={option}>{t(STATUS_LABEL[option])}</option>)}
            </select>
            <select className="field w-auto" aria-label={t('priority')} value={data.priority} disabled={update.isPending} onChange={(e) => update.mutate({ priority: e.target.value as Conversation['priority'] })}>
              {PRIORITIES.map((option) => <option key={option} value={option}>{t(PRIORITY_LABEL[option])}</option>)}
            </select>
            <select className="field w-auto" aria-label={t('assignee')} value={data.assignedMemberId ?? ''} disabled={update.isPending} onChange={(e) => update.mutate({ assignedMemberId: e.target.value || null })}>
              <option value="">{t('unassigned')}</option>
              {members.filter((m) => m.status === 'active' || m.id === data.assignedMemberId).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            {(teams.length > 0 || data.teamId) && (
              <select className="field w-auto" aria-label={t('conversationTeam')} value={data.teamId ?? ''} disabled={update.isPending} onChange={(e) => update.mutate({ teamId: e.target.value || null })}>
                <option value="">{t('noTeam')}</option>
                {data.teamId && !teams.some((row) => row.id === data.teamId) && <option value={data.teamId}>{t('teamGone')}</option>}
                {teams.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
            )}
          </div>
          {update.error ? <p className="error" role="alert">{conflict ? t('changeConflict') : errorMessage(update.error)}</p> : null}
        </header>
      )}
      {conversation.error ? <p className="error m-3" role="alert">{errorMessage(conversation.error)}</p> : null}
      {messages.error ? <p className="error m-3" role="alert">{errorMessage(messages.error)}</p> : null}
      <div
        ref={scroller}
        className="max-h-[60vh] min-h-64 flex-1 overflow-y-auto bg-slate-50 p-4 lg:max-h-none lg:min-h-40 dark:bg-slate-950"
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        }}
      >
        {rows.length > 0 && (rows[0]?.seq ?? 1) > 1 && !noMoreHistory && <button className="button-quiet mx-auto mb-3 flex" disabled={older.isPending} onClick={() => older.mutate()}>{t('loadEarlier')}</button>}
        {/* Polite, so a screen reader reads a new message once it finishes what it is saying, as the widget does. */}
        <ol className="space-y-3" aria-label={t('messages')} aria-live="polite">
          {rows.map((message) => <MessageBubble key={message.id} workspaceId={workspaceId} message={message} translation={translation} instagram={conversation.data?.channel === 'instagram'} />)}
        </ol>
      </div>
      <p className="min-h-6 bg-slate-50 px-4 py-1 text-xs text-slate-600 dark:bg-slate-950 dark:text-slate-400" aria-live="polite">{typists.length > 0 ? t(typists.length > 1 ? 'typingMany' : 'typingOne', { names: typists.join(', ') }) : ''}</p>
      <Composer key={conversationId} workspaceId={workspaceId} conversationId={conversationId} drafts={drafts} realtime={realtime} translateTo={translateTo} replyWindow={
          conversation.data?.channel === 'whatsapp'
            ? { channel: 'whatsapp', endsAt: conversation.data.whatsappWindowEndsAt ?? null, websiteId: conversation.data.websiteId, contactName: conversation.data.contactName ?? null }
            : conversation.data?.channel === 'messenger'
              ? { channel: 'messenger', endsAt: conversation.data.messengerWindowEndsAt ?? null }
              : conversation.data?.channel === 'instagram'
                ? { channel: 'instagram', endsAt: conversation.data.messengerWindowEndsAt ?? null }
                : conversation.data?.channel === 'telegram' && conversation.data.telegramBlocked === true
                  ? { channel: 'telegram', endsAt: null }
                  : undefined
        } />
    </section>
    {data && (
      <aside className="space-y-4 border-t border-slate-200 bg-slate-50/60 p-4 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-t-0 lg:border-s dark:border-slate-800 dark:bg-slate-900/40">
        <ContactCard key={data.contactId} workspaceId={workspaceId} contactId={data.contactId} byEmail={data.channel === 'email'} shownAs={label(data)} onErased={props.onBack} />
        <TagPicker workspaceId={workspaceId} conversation={data} />
        <TargetsCard workspaceId={workspaceId} conversation={data} />
        <AutomationHistory workspaceId={workspaceId} conversation={data} members={props.members} />
      </aside>
    )}
    </div>
  );
}

/** The open conversation is in the page's address, so the caller holds it. */
export function InboxPanel({ membership, members, selected, onSelect }: { membership: Membership; members: Member[]; selected: string | null; onSelect: (id: string | null) => void }) {
  const workspaceId = membership.workspace.id;
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;
  const drafts = useRef(new Map<string, string>());
  const { status, typing, visitorsOnline, membersOnline, realtime } = useInboxSocket(workspaceId, selectedRef);
  const online = members.filter((m) => m.id !== membership.memberId && membersOnline.has(m.id));
  return (
    <div className="space-y-3">
      <ConnectionNotice status={status} />
      {online.length > 0 && <p className="text-xs text-slate-600 dark:text-slate-400">{t('alsoOnline', { names: online.map((m) => m.name).join(', ') })}</p>}
      {/* Wide enough for three columns, the inbox fills the window and each column scrolls on its own. The header and padding above it are about 7.5rem. */}
      <div className="flex min-h-[min(720px,calc(100dvh-11rem))] overflow-hidden rounded-2xl lg:h-[calc(100dvh-7.5rem)] lg:min-h-[30rem] border border-slate-200 bg-white shadow-sm shadow-slate-900/5 dark:border-slate-800 dark:bg-slate-900">
        <ConversationList workspaceId={workspaceId} memberId={membership.memberId} selected={selected} onSelect={onSelect} visitorsOnline={visitorsOnline} hidden={selected !== null} />
        {selected ? (
          <Thread
            key={selected}
            workspaceId={workspaceId}
            conversationId={selected}
            members={members}
            typing={typing}
            visitorOnline={visitorsOnline.has(selected)}
            drafts={drafts.current}
            realtime={realtime}
            onBack={() => onSelect(null)}
          />
        ) : (
          <div className="hidden flex-1 flex-col items-center justify-center gap-3 bg-slate-50 p-8 text-center text-sm text-slate-600 md:flex dark:bg-slate-950 dark:text-slate-400">
            <img className="size-16 opacity-90" src="/brand/mark-128.png" width={64} height={64} alt="" />
            {t('chooseConversation')}
          </div>
        )}
      </div>
    </div>
  );
}
