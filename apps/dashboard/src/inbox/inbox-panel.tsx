/**
 * The team inbox. D1 is the record and REST the only way to write, so the socket here only keeps the screen
 * fresh, and everything still works without it. Content is rendered as text, never as HTML.
 */
import { ApiError, type Conversation, type Me, type Member, type Message } from '@openchat/api-client';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../app-context';
import { saveFile } from '../csv';
import { Icon, Initials } from '../icons';
import { AlertsPrompt } from './alerts-setting';
import { BlockContact } from './block-contact';
import { ContactMerge } from './contact-merge';
import { ContactNotes, PastConversations } from './contact-history';
import { EmojiPicker } from './emoji';
import { DEFAULT_FOLDER, FolderColumn, folderFilter, folderGroups, FolderMenu, type Folder } from './folders';
import { applyConversationPatch, detailKey, eachList, listKey, summaryKey, threadKey, useLiveInbox, type TypingEntry } from './live';
import { DueMark, TargetsCard, useNow } from './response-targets';
import { refresh } from './refresh';
import { ImproveReply } from './improve';
import { MentionList, NoteContent } from './mentions';
import { useConversationActions } from '../quick-search';
import { SavedReplies } from './saved-replies';
import { WhatsAppTemplates } from './whatsapp-templates';
import { dayOf, fullTime, listTime } from './when';
import { getLocale, intlLocale, t, type MessageKey } from '../i18n';
import { VISITOR_LANGUAGES } from '../i18n/locales';
import type { Realtime, RealtimeStatus } from '@openchat/api-client/realtime';
import { sameLanguage } from '@openchat/shared';
import { highestSeq, markReadInPages, mergeMessages, shouldSendTyping, unreadCount } from '@openchat/api-client/inbox-state';
import { matchMentions, mentionBeingTyped, mentionsIn, type Mentionable } from '@openchat/api-client/mentions';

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
/** Larger than any position, to ask for the newest page. */
const NEWEST = 2_147_483_647;

const TRANSLATION_WAIT_MS = 20_000;
/** The workspace's teams (ADR-0031), which change rarely. The Members page changes them, and drops this cache. */
export const teamsKey = (workspaceId: string) => ['teams', workspaceId];
function useTeams(workspaceId: string) {
  const query = useQuery({ queryKey: teamsKey(workspaceId), queryFn: () => api.listTeams(workspaceId), staleTime: 60_000 });
  return { teams: query.data?.data ?? [], known: query.data !== undefined };
}

/** The workspace's websites, and the name of a conversation's, which only tells something once there are two. */
function useWebsites(workspaceId: string) {
  const query = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId), staleTime: 60_000 });
  const websites = query.data?.data ?? [];
  const nameOf = (websiteId: string) => (websites.length > 1 ? websites.find((site) => site.id === websiteId)?.name : undefined);
  return { websites, nameOf, known: query.data !== undefined };
}

const label = (conversation: Pick<Conversation, 'id' | 'contactName' | 'contactEmail'>) => conversation.contactName ?? conversation.contactEmail ?? t('visitorNumber', { id: conversation.id.slice(-6) });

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

function ConnectionNotice({ status }: { status: RealtimeStatus }) {
  if (status === 'connected' || status === 'connecting') return null;
  return (
    <p className="bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200" role="status">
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

function ConversationList(props: { initialFolder: Folder; workspaceId: string; memberId: string; members: Member[]; selected: string | null; onSelect: (id: string) => void; visitorsOnline: ReadonlySet<string>; hidden: boolean }) {
  const { workspaceId, memberId, selected, onSelect, visitorsOnline } = props;
  const [chosen, setChosen] = useState<Folder>(props.initialFolder);
  // Response-time targets (ADR-0041): newest first, or the soonest due first.
  const [byDue, setByDue] = useState(false);
  const now = useNow();
  const { teams, known: teamsKnown } = useTeams(workspaceId);
  const summary = useQuery({ queryKey: summaryKey(workspaceId), queryFn: () => api.getInboxSummary(workspaceId) }).data;
  const { websites, nameOf, known: websitesKnown } = useWebsites(workspaceId);
  const groups = folderGroups(summary, teams, memberId, websites);
  const entries = groups.flatMap((group) => group.entries);
  // A team may be deleted, or the last target, while its folder is open. Until all are known, the choice stands.
  const gone = teamsKnown && websitesKnown && summary !== undefined && !entries.some((entry) => entry.folder === chosen);
  const folder = gone ? DEFAULT_FOLDER : chosen;
  const shown = entries.find((entry) => entry.folder === folder);
  // The Spam folder (ADR-0030) is email whose sender was not proven, in every status.
  const spam = folder === 'spam';
  const order = folder === 'overdue' ? 'overdue' : byDue && !spam ? 'due' : 'recent';
  const filter = folderFilter(folder, teams, memberId);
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
            : { status: filter.status, assignee: filter.assignee, team: folder === 'myTeams' ? 'mine' : filter.team, website: filter.website, cursor: pageParam, ...(order === 'due' ? { sort: 'due' as const } : order === 'overdue' ? { overdue: true } : {}) },
      ),
    ...(q || spam ? { staleTime: 0 } : {}),
    ...(order !== 'recent' && !q && !spam ? { staleTime: 0, refetchInterval: 60_000 } : {}),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = list.data?.pages.flatMap((page) => page.data) ?? [];
  // The order is offered once a conversation here has a clock, so a workspace without targets sees nothing new.
  const hasClocks = byDue || rows.some((row) => row.responseTargets);
  const open = (next: Folder) => {
    setChosen(next);
    setWords('');
    setQ('');
  };
  /** Who has it, and its team, so that a folder of everyone's conversations says whose each is. */
  const holder = (row: Conversation) => {
    const member = props.members.find((m) => m.id === row.assignedMemberId);
    const who = row.assignedMemberId === memberId ? t('rowYours') : row.assignedMemberId ? member?.name : row.assistantState === 'answering' ? undefined : t('unassigned');
    return [who, teams.find((team) => team.id === row.teamId)?.name].filter(Boolean).join(' · ');
  };
  return (
    <>
    <FolderColumn groups={groups} current={q ? null : folder} onOpen={open} />
    <section aria-label={t('conversations')} className={`min-w-0 flex-1 flex-col md:flex md:w-80 md:flex-none md:border-e md:border-slate-200 md:dark:border-slate-800 ${props.hidden ? 'hidden' : 'flex'}`}>
      <div className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
        <FolderMenu groups={groups} current={folder} name={shown?.name ?? t('folderAllOpen')} onOpen={open} />
        <div className="hidden items-baseline gap-2 px-1 min-[1400px]:flex">
          <h2 className="min-w-0 flex-1 truncate font-semibold">{shown?.name}</h2>
          {shown?.count ? <span className="text-xs text-slate-600 tabular-nums dark:text-slate-400" aria-hidden="true">{shown.count.toLocaleString(intlLocale())}</span> : null}
        </div>
        <input className="field w-full" type="search" aria-label={t('inboxSearch')} placeholder={t('inboxSearch')} maxLength={254} value={words} onChange={(e) => setWords(e.target.value)} />
        {hasClocks && !q && !spam && folder !== 'overdue' && (
          <select className="field" aria-label={t('inboxOrder')} value={byDue ? 'due' : 'recent'} onChange={(e) => setByDue(e.target.value === 'due')}>
            <option value="recent">{t('inboxOrderRecent')}</option>
            <option value="due">{t('inboxOrderDue')}</option>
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
      <ul className="relative min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
        {rows.map((row) => {
          const unread = unreadCount(row);
          const website = nameOf(row.websiteId);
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
                  <span className="flex items-baseline gap-2">
                    <span className={`min-w-0 flex-1 truncate ${unread > 0 ? 'font-semibold' : ''}`}>{label(row)}</span>
                    {row.lastMessageAt && <time className="shrink-0 text-xs text-slate-600 dark:text-slate-400" dateTime={row.lastMessageAt} title={fullTime(row.lastMessageAt)}>{listTime(row.lastMessageAt, now)}</time>}
                  </span>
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
                  {holder(row) && <span className="block truncate text-xs text-slate-600 dark:text-slate-400">{holder(row)}</span>}
                  {row.tags.length > 0 && <span className="block truncate text-xs text-slate-600 dark:text-slate-400">{row.tags.map((tag) => tag.name).join(', ')}</span>}
                  {/* On a line of their own, so that a long one never takes the contact's name. */}
                  <span className="mt-1 flex flex-wrap gap-1 empty:hidden">
                    {website && <span className="max-w-full truncate rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300"><span className="sr-only">{t('routingWebsite')}: </span>{website}</span>}
                    {row.channel === 'whatsapp' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">WhatsApp</span>}
                    {row.channel === 'messenger' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">Messenger</span>}
                    {row.channel === 'instagram' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">Instagram</span>}
                    {row.channel === 'telegram' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">Telegram</span>}
                    {row.channel === 'email' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">{t('channelEmail')}</span>}
                    {row.assistantState === 'answering' && <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">{t('assistantAnswering')}</span>}
                    <DueMark targets={row.responseTargets} now={now} />
                    {row.priority === 'urgent' || row.priority === 'high' ? <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-950 dark:text-red-300">{t(PRIORITY_LABEL[row.priority])}</span> : null}
                  </span>
                </span>
                {unread > 0 && <span className="min-w-5 rounded-full bg-brand-600 px-1.5 text-center text-xs leading-5 font-semibold text-white">{unread}<span className="sr-only"> {t('unread')}</span></span>}
              </button>
            </li>
          );
        })}
      </ul>
      {list.hasNextPage && <button className="button-quiet m-2" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{t('loadMore')}</button>}
    </section>
    </>
  );
}

const PREVIEW_LIMIT_BYTES = 5 * 1024 * 1024;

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
          api.downloadAttachment(file.url).then((blob) => saveFile(blob, file.filename)).catch(() => setFailed(true));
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
  // A message in storage cannot be translated (ADR-0049): its words, and nothing to ask for.
  if (message.inStorage) return <div dir="auto" className="break-words whitespace-pre-wrap" lang={from}>{message.content}</div>;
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

function MessageBubble({ workspaceId, message, people, translation, instagram = false }: { workspaceId: string; message: Message; people: readonly Mentionable[]; translation?: { workspaceId: string; reader: string; from: string } | null; instagram?: boolean }) {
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
      <div className={`max-w-[min(85%,40rem)] rounded-2xl px-3.5 py-2.5 text-sm shadow-sm ${look}`}>
        <div className="mb-1 text-xs opacity-85">
          {ai && <span className="me-1.5 rounded border border-current px-1 font-semibold">{t('aiLabel')}</span>}
          {message.whatsapp?.template && <span className="me-1.5 rounded border border-current px-1 font-semibold" title={message.whatsapp.template.name}>{t('templateLabel')}</span>}
          {note ? t('internalNoteFrom', { name: sender }) : sender} · <time dateTime={message.createdAt} title={fullTime(message.createdAt)}>{new Date(message.createdAt).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' })}</time>
        </div>
        {message.content && translation && message.sender.type === 'visitor' && message.type === 'text' ? (
          <TranslatedContent workspaceId={translation.workspaceId} message={message} reader={translation.reader} from={translation.from} />
        ) : message.original ? (
          <SentTranslated message={message} original={message.original} />
        ) : message.mentions ? (
          <NoteContent message={message} people={people} />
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
      {/* A message in storage cannot be sent again (ADR-0049). */}
      {!message.inStorage && <button type="button" className="mt-1 underline" disabled={retry.isPending} onClick={() => retry.mutate()}>{t('tryAgain')}</button>}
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
      {/* A message in storage cannot be sent again (ADR-0049). */}
      {!message.inStorage && <button type="button" className="mt-1 underline" disabled={retry.isPending} onClick={() => retry.mutate()}>{t('tryAgain')}</button>}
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

function Composer(props: { people: readonly Mentionable[]; workspaceId: string; conversationId: string; drafts: Map<string, string>; realtime: { current: Realtime | null }; translateTo: string | null; away: MessageKey | null; canImprove: boolean; startNote: { current: () => void }; replyWindow?: { channel: 'whatsapp' | 'messenger' | 'instagram' | 'telegram'; endsAt: string | null; websiteId?: string; contactName?: string | null } | undefined }) {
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
  const [emoji, setEmoji] = useState(false);
  const [improving, setImproving] = useState(false);
  // The @name being typed in a note, and which of the names found is picked with Enter.
  const [mention, setMention] = useState<{ at: number; query: string; active: number } | null>(null);
  const mentionId = useId();
  useEffect(() => {
    props.startNote.current = () => {
      setMode('internal_note');
      box.current?.focus();
    };
  }, [props.startNote]);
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
  // Where text put in leaves the cursor. Set as soon as the text is in the box, which itself puts the cursor at the end,
  // and before another key can arrive: a frame later, what was typed meanwhile went in the wrong place.
  const cursor = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (cursor.current === null) return;
    const at = cursor.current;
    cursor.current = null;
    box.current?.focus();
    box.current?.setSelectionRange(at, at);
  }, [draft]);
  const send = useMutation({
    mutationFn: (input: { id: string; content: string; type: 'text' | 'internal_note'; attachmentIds: string[]; translate: boolean; mentions: ReturnType<typeof mentionsIn> }) =>
      api.sendMessage(workspaceId, conversationId, { clientMessageId: input.id, type: input.type, content: input.content, ...(input.attachmentIds.length > 0 ? { attachmentIds: input.attachmentIds } : {}), ...(input.translate ? { translate: true } : {}), ...(input.mentions ? { mentions: input.mentions } : {}) }),
    onSuccess: (message, input) => {
      attempt.current = null;
      client.setQueryData<Message[]>(threadKey(workspaceId, conversationId), (known) => mergeMessages(known ?? [], [message]));
      // This send moved the conversation's version, and the socket may be down.
      void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) });
      // Only what was sent goes: the message can show in the thread before this answer, and the next one be begun.
      const typed = (drafts.get(conversationId) ?? '').trimStart();
      if (typed.startsWith(input.content)) setDraft(typed.slice(input.content.length).trimStart());
      setFiles((known) => known.filter((file) => !input.attachmentIds.includes(file.id)));
      setImproving(false);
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
    send.mutate({ id: attempt.current.id, content, type: mode, attachmentIds, translate: mode === 'text' && translateTo !== null && !untranslated, mentions: mode === 'internal_note' ? mentionsIn(content, props.people) : undefined });
    setMention(null);
  };
  const note = mode === 'internal_note';
  const found = note && mention ? matchMentions(props.people, mention.query) : [];
  /** Puts text where the cursor is, from `from` on, and the cursor after it. */
  const insert = (text: string, from = box.current?.selectionStart ?? draft.length) => {
    const next = draft.slice(0, from) + text + draft.slice(box.current?.selectionEnd ?? from);
    setDraft(next);
    cursor.current = from + text.length;
  };
  const pickMention = (who: Mentionable) => {
    insert(`@${who.name} `, mention!.at);
    setMention(null);
  };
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
      {emoji && (
        <EmojiPicker
          onClose={() => {
            setEmoji(false);
            box.current?.focus();
          }}
          onPick={(picked) => {
            insert(picked);
            setEmoji(false);
          }}
        />
      )}
      {improving && !note && (
        <ImproveReply
          workspaceId={workspaceId}
          draft={draft}
          onClose={() => {
            setImproving(false);
            box.current?.focus();
          }}
          onUse={(content) => {
            setDraft(content);
            setImproving(false);
            box.current?.focus();
          }}
        />
      )}
      {found.length > 0 && <MentionList id={mentionId} found={found} active={Math.min(mention!.active, found.length - 1)} onPick={pickMention} />}
      <textarea dir="auto"
        ref={box}
        aria-controls={found.length > 0 ? mentionId : undefined}
        aria-activedescendant={found.length > 0 ? `${mentionId}-${Math.min(mention!.active, found.length - 1)}` : undefined}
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
          const typed = note ? mentionBeingTyped(event.target.value, event.target.selectionStart) : null;
          setMention(typed && { ...typed, active: 0 });
          const now = Date.now();
          if (event.target.value && shouldSendTyping(lastTyping.current, now)) {
            lastTyping.current = now;
            realtime.current?.send('typing.set', { conversationId, isTyping: true, internal: note });
          }
        }}
        onBlur={() => setMention(null)}
        onKeyDown={(event) => {
          if (found.length > 0 && !event.nativeEvent.isComposing) {
            const active = Math.min(mention!.active, found.length - 1);
            const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
            if (move || event.key === 'Enter' || event.key === 'Tab' || event.key === 'Escape') {
              event.preventDefault();
              if (move) setMention({ ...mention!, active: (active + move + found.length) % found.length });
              else if (event.key === 'Escape') setMention(null);
              else pickMention(found[active]!);
              return;
            }
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {!note && props.away && <p className="text-xs text-slate-600 dark:text-slate-400">{t(props.away)}</p>}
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
      <div className="flex gap-2 max-sm:flex-col sm:items-end">
        <div className="-ms-2 flex min-w-0 flex-1 flex-wrap items-center">
          <button type="button" className="composer-tool" title={t('emoji')} aria-expanded={emoji} onClick={() => setEmoji(!emoji)}>
            <Icon name="emoji" />
            <span className="sr-only">{t('emoji')}</span>
          </button>
          <button type="button" className="composer-tool" title={t('attachFile')} onClick={() => picker.current?.click()}>
            <Icon name="attach" />
            <span className="sr-only">{t('attachFile')}</span>
          </button>
          <button type="button" className="composer-tool" aria-expanded={saved !== null} onClick={() => setSaved(saved === null ? '' : null)}>
            <Icon name="savedReply" className="size-4" />
            {t('savedReplies')}
          </button>
          {note && props.people.length > 0 && (
            <button
              type="button"
              className="composer-tool"
              onClick={() => {
                const at = box.current?.selectionStart ?? draft.length;
                const space = at > 0 && !/\s/.test(draft[at - 1]!) ? ' ' : '';
                insert(`${space}@`);
                setMention({ at: at + space.length, query: '', active: 0 });
              }}
            >
              <span aria-hidden="true" className="text-base leading-none font-semibold">@</span>
              {t('mention')}
            </button>
          )}
          {props.canImprove && !note && (
            <button type="button" className="composer-tool" aria-expanded={improving} disabled={!draft.trim() && !improving} onClick={() => setImproving(!improving)}>
              <Icon name="assistant" className="size-4" />
              {t('improve')}
            </button>
          )}
        </div>
        <button className="button shrink-0 self-end" disabled={send.isPending || uploading > 0 || (!draft.trim() && files.length === 0)}>
          <Icon name="send" className="size-4" />
          {t(note ? 'addNote' : 'sendReply')}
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
      refresh(client, listKey(workspaceId));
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
    onSuccess: (data) => saveFile(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `contact-${contactId}.json`),
  });
  const erased = useMutation({
    mutationFn: () => api.eraseContact(workspaceId, contactId),
    onSuccess: () => {
      client.removeQueries({ queryKey: ['contact', workspaceId, contactId] });
      refresh(client, listKey(workspaceId));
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
  const { teams: teams } = useTeams(workspaceId);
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
  const { teams: teams } = useTeams(workspaceId);
  const key = threadKey(workspaceId, conversationId);
  const now = useNow();
  // No event says that the visitor moved to another page, so while they are online the conversation is read again.
  const conversation = useQuery({ queryKey: detailKey(workspaceId, conversationId), queryFn: () => api.getConversation(workspaceId, conversationId), refetchInterval: props.visitorOnline ? 20_000 : false });
  const messages = useQuery({
    queryKey: key,
    // Merged, so that reading the newest page again keeps earlier pages already loaded, and what came live meanwhile:
    // hence what is known is looked up after the read, not before.
    queryFn: async () => {
      const { data } = await api.listMessages(workspaceId, conversationId, { beforeSeq: NEWEST });
      return mergeMessages(client.getQueryData<Message[]>(key) ?? [], data);
    },
  });
  const rows = messages.data ?? [];
  // The newest message that is in file storage (ADR-0049): the note goes under it.
  const lastStoredId = [...rows].reverse().find((m) => m.inStorage)?.id;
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
        refresh(client, summaryKey(workspaceId));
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

  // Whom a note can name (ADR-0044). A note that named a colleague since removed still shows who it was.
  const people: Mentionable[] = [...members.map((m) => ({ kind: 'member' as const, id: m.id, name: m.name })), ...teams.map((team) => ({ kind: 'team' as const, id: team.id, name: team.name }))];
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
  // Only the website's chat can be left. On the other channels a reply always arrives where they wrote.
  const contact = useQuery({ queryKey: ['contact', workspaceId, data?.contactId], queryFn: () => api.getContact(workspaceId, data!.contactId), enabled: data?.channel === 'web' });
  const away: MessageKey | null = data?.channel !== 'web' || props.visitorOnline || contact.data?.repliesByEmail === undefined ? null : contact.data.repliesByEmail ? 'awayByEmail' : 'awayInChat';
  const startNote = useRef(() => undefined as void);
  const myId = me.data?.memberships.find((m) => m.workspace.id === workspaceId)?.memberId;
  const active = new Set(members.filter((m) => m.status === 'active' && m.id !== myId).map((m) => m.id));
  const mentionable = people.filter((who) => (who.kind === 'member' ? active.has(who.id) : teams.some((team) => team.id === who.id && team.memberIds.some((id) => active.has(id)))));
  const live = data?.status === 'open' || data?.status === 'pending';
  const { nameOf } = useWebsites(workspaceId);
  const website = data && nameOf(data.websiteId);
  useConversationActions(
    data
      ? [
          { label: t(live ? 'resolveConversation' : 'reopenConversation'), run: () => update.mutate({ status: live ? 'resolved' : 'open' }) },
          ...(myId && data.assignedMemberId !== myId ? [{ label: t('assignToMe'), run: () => update.mutate({ assignedMemberId: myId }) }] : []),
          { label: t('quickNote'), run: () => startNote.current() },
        ]
      : [],
  );
  const conflict = update.error instanceof ApiError && update.error.status === 409;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
    <section aria-label={t('conversation')} className="relative flex min-h-0 min-w-0 flex-1 flex-col lg:overflow-y-auto">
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
              {website && <span className="block truncate text-xs font-normal text-slate-600 dark:text-slate-400">{t('routingWebsite')}: {website}</span>}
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
            <button type="button" className={`${data.status === 'open' || data.status === 'pending' ? 'button' : 'button-quiet'} ms-auto shrink-0 self-start`} disabled={update.isPending} onClick={() => update.mutate({ status: data.status === 'open' || data.status === 'pending' ? 'resolved' : 'open' })}>
              {t(data.status === 'open' || data.status === 'pending' ? 'resolveConversation' : 'reopenConversation')}
            </button>
          </div>
          {data.assistantState === 'answering' && <p className="text-xs text-slate-600 dark:text-slate-400" role="status">{t('assistantAnsweringHelp')}</p>}
          {data.helpArticleId && <FromArticle workspaceId={workspaceId} articleId={data.helpArticleId} />}
          <VisitorLanguage workspaceId={workspaceId} language={data.visitorLanguage} disabled={update.isPending} onChange={(visitorLanguage) => update.mutate({ visitorLanguage })} />
          <div className="flex flex-wrap gap-2">
            {data.channel === 'email' && (
              <button type="button" className="button-quiet" disabled={update.isPending} onClick={() => update.mutate({ spam: !data.spamAt }, { onSuccess: () => { void client.invalidateQueries({ queryKey: ['conversation-spam', workspaceId] }); refresh(client, listKey(workspaceId)); } })}>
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
        className="relative max-h-[60vh] min-h-64 flex-1 overflow-y-auto bg-slate-50 p-4 lg:max-h-none lg:min-h-40 dark:bg-slate-950"
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        }}
      >
        {rows.length > 0 && (rows[0]?.seq ?? 1) > 1 && !noMoreHistory && <button className="button-quiet mx-auto mb-3 flex" disabled={older.isPending} onClick={() => older.mutate()}>{t('loadEarlier')}</button>}
        {/* Polite, so a screen reader reads a new message once it finishes what it is saying, as the widget does. */}
        <ol className="space-y-3" aria-label={t('messages')} aria-live="polite">
          {rows.map((message, index) => {
            const day = dayOf(message.createdAt, now);
            return (
              <Fragment key={message.id}>
                {(index === 0 || day !== dayOf(rows[index - 1]!.createdAt, now)) && <li className="py-1 text-center text-xs font-medium text-slate-600 dark:text-slate-400">{day}</li>}
                <MessageBubble workspaceId={workspaceId} message={message} people={people} translation={translation} instagram={conversation.data?.channel === 'instagram'} />
                {message.id === lastStoredId && <li className="py-1 text-center text-xs text-slate-600 dark:text-slate-400">{t('inStorageNote')}</li>}
              </Fragment>
            );
          })}
        </ol>
      </div>
      <p className="min-h-6 bg-slate-50 px-4 py-1 text-xs text-slate-600 dark:bg-slate-950 dark:text-slate-400" aria-live="polite">{typists.length > 0 ? t(typists.length > 1 ? 'typingMany' : 'typingOne', { names: typists.join(', ') }) : ''}</p>
      <Composer key={conversationId} people={mentionable} workspaceId={workspaceId} conversationId={conversationId} drafts={drafts} realtime={realtime} translateTo={translateTo} away={away} canImprove={translationSettings.data?.available === true} startNote={startNote} replyWindow={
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
      <aside className="relative space-y-4 border-t border-slate-200 bg-slate-50/60 p-4 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:border-t-0 lg:border-s dark:border-slate-800 dark:bg-slate-900/40">
        <ContactCard key={data.contactId} workspaceId={workspaceId} contactId={data.contactId} byEmail={data.channel === 'email'} shownAs={label(data)} onErased={props.onBack} />
        <ContactNotes key={`notes-${data.contactId}`} workspaceId={workspaceId} contactId={data.contactId} />
        <PastConversations workspaceId={workspaceId} conversation={data} statusLabel={STATUS_LABEL} />
        <BlockContact key={`block-${data.contactId}`} workspaceId={workspaceId} contactId={data.contactId} />
        <TagPicker workspaceId={workspaceId} conversation={data} />
        <TargetsCard workspaceId={workspaceId} conversation={data} />
        <AutomationHistory workspaceId={workspaceId} conversation={data} members={props.members} />
      </aside>
    )}
    </div>
  );
}

/** The open conversation is in the page's address, so the caller holds it. */
export function InboxPanel({ membership, members, selected, initialFolder, onSelect }: { membership: Membership; members: Member[]; initialFolder: Folder; selected: string | null; onSelect: (id: string | null) => void }) {
  const workspaceId = membership.workspace.id;
  const drafts = useRef(new Map<string, string>());
  const { status, typing, visitorsOnline, membersOnline, realtime } = useLiveInbox();
  const online = members.filter((m) => m.id !== membership.memberId && membersOnline.has(m.id));
  return (
    // The inbox takes all the room beside the rail and under the header, which is 4rem. Wide enough for three columns,
    // it fills the window and each column scrolls on its own. A column that scrolls is `relative`, or the labels only screen
    // readers see, which are placed absolutely, would make the whole page longer.
    <div className="flex min-h-[calc(100dvh-11rem)] flex-col bg-white md:min-h-[calc(100dvh-4rem)] lg:h-[calc(100dvh-4rem)] lg:min-h-[30rem] dark:bg-slate-900">
      <ConnectionNotice status={status} />
      <AlertsPrompt />
      {online.length > 0 && <p className="border-b border-slate-200 px-4 py-1.5 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">{t('alsoOnline', { names: online.map((m) => m.name).join(', ') })}</p>}
      <div className="flex min-h-0 flex-1">
        <ConversationList initialFolder={initialFolder} workspaceId={workspaceId} memberId={membership.memberId} members={members} selected={selected} onSelect={onSelect} visitorsOnline={visitorsOnline} hidden={selected !== null} />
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
