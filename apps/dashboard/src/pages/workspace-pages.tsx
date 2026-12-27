import type { Me } from '@openchat/api-client';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { api, errorMessage, preference, queryClient, session } from '../app-context';
import { DEFAULT_FOLDER, type Folder } from '../inbox/folders';
import { InboxPanel } from '../inbox/inbox-panel';
import { AlertsSetting } from '../inbox/alerts-setting';
import { LiveProvider, summaryKey } from '../inbox/live';
import { FollowUpRulesPanel, ReplyEmailsPanel, SuppressionsPanel } from './email-panels';
import { AnalyticsPage } from './analytics-page';
import { IntegrationsPage } from './integrations-page';
import { AutomationsPage } from './automations-page';
import { AssistantPage } from './assistant-page';
import { ContactsPage } from './contacts-page';
import { VisitorsPage } from './visitors-page';
import { HelpPage } from './help-page';
import { HomePage } from './home-page';
import { QuickSearch } from '../quick-search';
import { SettingsPage } from './settings-page';
import { hideSetup, SetupChecklist, setupHidden, stepsLeft, useSetup, type SetupStep } from './setup-checklist';
import { AuditLogPage } from './audit-log-page';
import { FailedJobsPage } from './failed-jobs-page';
import { PeoplePage } from './people-page';
import { TargetsPanel } from './targets-panel';
import { TeamsPanel } from './teams-panel';
import { ChannelPage, WebsitesManager, type ChannelName, type WebsiteTab } from './websites';
import { WorkspacesAdminPage } from './workspaces-admin-page';
import { SoftwareFooter } from '../software-footer';
import { UpdateNotice } from '../update-notice';
import { Icon, Initials, type IconName } from '../icons';
import { endSession } from '../session';
import { t, type MessageKey } from '../i18n';
import { useServerLanguage } from '../language-picker';
import { navigate, useRoute, type AdminPage, type Route, type Section } from '../routes';

type Membership = Me['memberships'][number];

const signOut = () => endSession(session, () => api.logout(), () => queryClient.clear());

function Failure({ error }: { error: unknown }) {
  return error ? <p className="error" role="alert">{errorMessage(error)}</p> : null;
}

/** The list of members changes rarely, and the inbox needs names and assignees. */
function InboxWithMembers({ membership, conversationId, folder }: { membership: Membership; conversationId: string | null; folder: Folder }) {
  const members = useQuery({ queryKey: ['members', membership.workspace.id], queryFn: () => api.listMembers(membership.workspace.id) });
  return (
    <InboxPanel
      membership={membership}
      members={members.data?.data ?? []}
      selected={conversationId}
      initialFolder={folder}
      onSelect={(id) => navigate({ section: 'inbox', adminPage: null, conversationId: id })}
    />
  );
}

function MembersPanel({ membership }: { membership: Membership }) {
  const client = useQueryClient();
  const members = useQuery({ queryKey: ['members', membership.workspace.id], queryFn: () => api.listMembers(membership.workspace.id) });
  const setAway = useMutation({
    mutationFn: (away: boolean) => api.setAway(membership.workspace.id, away),
    onSettled: () => client.invalidateQueries({ queryKey: ['members', membership.workspace.id] }),
  });
  // What was just chosen, shown at once, until the list has been asked for again.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [tab, setTab] = useState<'members' | 'teams'>('members');
  return (
    <section className="space-y-4" aria-label={t('sectionTeam')}>
      <div role="tablist" aria-label={t('sectionTeam')} className="flex flex-wrap gap-1 border-b border-slate-200 dark:border-slate-800">
        {(['members', 'teams'] as const).map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={tab === item}
            className={`-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium ${tab === item ? 'border-brand-600 text-brand-700 dark:border-brand-400 dark:text-brand-300' : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'}`}
            onClick={() => setTab(item)}
          >
            {t(item === 'members' ? 'sectionMembers' : 'teamsTab')}
          </button>
        ))}
      </div>
      {tab === 'teams' ? (
        <TeamsPanel workspaceId={membership.workspace.id} members={members.data?.data ?? []} isSupervisor={membership.role === 'supervisor'} />
      ) : (
      <>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('membersIntro')}</p>
      <Failure error={members.error ?? setAway.error} />
      <ul className="card divide-y divide-slate-200 dark:divide-slate-800">
        {members.data?.data.map((member) => (
          <li key={member.id} className="flex flex-wrap items-center gap-3 py-3">
            <span className="avatar" aria-hidden="true"><Initials name={member.name} /></span>
            <div className="min-w-40 flex-1">
              <div className="text-sm font-medium">{member.name}</div>
              <div className="text-xs break-all text-slate-600 dark:text-slate-400">{member.email}</div>
            </div>
            {member.status === 'suspended' && <span className="text-xs font-medium text-amber-700 dark:text-amber-400">{t('suspended')}</span>}
            {member.status === 'removed' && <span className="text-xs font-medium text-amber-700 dark:text-amber-400">{t('removed')}</span>}
            {member.id === membership.memberId ? (
              <label className="flex items-center gap-2 text-sm" title={t('awayHelp')}>
                <input type="checkbox" checked={wanted ?? member.away} disabled={setAway.isPending} onChange={(e) => { setWanted(e.target.checked); void setAway.mutateAsync(e.target.checked).catch(() => undefined).then(() => client.invalidateQueries({ queryKey: ['members', membership.workspace.id] })).finally(() => setWanted(null)); }} />
                {t('away')}
              </label>
            ) : (
              member.away && <span className="text-xs font-medium text-slate-600 dark:text-slate-400">{t('away')}</span>
            )}
            <span className="text-sm">{t(member.role === 'supervisor' ? 'roleSupervisor' : 'roleAgent')}</span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-slate-600 dark:text-slate-400">{t('awayHelp')}</p>
      <p className="text-xs text-slate-600 dark:text-slate-400">{t('membersManagedBy')}</p>
      </>
      )}
    </section>
  );
}

function EmailPanels({ workspaceId, isSupervisor }: { workspaceId: string; isSupervisor: boolean }) {
  if (!isSupervisor) return <p className="card text-sm">{t('supervisorEmail')}</p>;
  return (
    <div className="space-y-6">
      <ReplyEmailsPanel workspaceId={workspaceId} />
      <FollowUpRulesPanel workspaceId={workspaceId} />
      <SuppressionsPanel workspaceId={workspaceId} />
    </div>
  );
}

const WORKSPACE_PREFERENCE = 'openchat.workspace';

/**
 * A link from outside, such as Open in OpenChat in Slack (ADR-0039), may name the conversation's workspace as
 * `?workspace=`. It becomes the remembered one, and leaves the address. One that is not the person's own is ignored below.
 */
function linkedWorkspace(): string | null {
  const params = new URLSearchParams(window.location.search);
  const id = params.get('workspace');
  if (id === null) return null;
  params.delete('workspace');
  const rest = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  preference.set(WORKSPACE_PREFERENCE, id);
  return id;
}

type Access = { isAdmin: boolean; role: Membership['role'] | undefined };
const mayOpen = (item: SettingsItem, { isAdmin, role }: Access) =>
  item.admin ? isAdmin : item.page === 'settings' || item.page === 'notifications' || (role !== undefined && (!item.who || (item.who === 'admin' ? isAdmin : role === 'supervisor')));
const openItem = (item: SettingsItem) => navigate(item.admin ? { section: null, adminPage: item.admin, conversationId: null } : { section: item.page, adminPage: null, conversationId: null });

const isChannel = (section: Section): section is ChannelName => section === 'whatsapp' || section === 'messenger' || section === 'telegram' || section === 'emailChannel';

/** Daily work, at the top of the rail. */
const DAILY = [
  ['home', 'sectionHome', 'home'],
  ['inbox', 'sectionInbox', 'inbox'],
  ['assistant', 'sectionAssistant', 'assistant'],
  ['automations', 'sectionAutomations', 'automations'],
  ['contacts', 'sectionContacts', 'contacts'],
  ['analytics', 'sectionAnalytics', 'analytics'],
] as const satisfies readonly (readonly [Section, MessageKey, IconName])[];

type SettingsItem = { page: Section; admin?: undefined; label: MessageKey; who?: 'supervisor' | 'admin' } | { page?: undefined; admin: AdminPage; label: MessageKey; who?: undefined };
/** Everything set up once, under Settings. `who` may see it, or everyone. */
const SETTINGS: { id: string; label: MessageKey; items: SettingsItem[] }[] = [
  { id: 'you', label: 'settingsGroupYou', items: [{ page: 'settings', label: 'settingsProfile' }, { page: 'notifications', label: 'alertsTitle' }] },
  {
    id: 'channels',
    label: 'settingsGroupChannels',
    items: [
      { page: 'websites', label: 'sectionWebsites' },
      { page: 'whatsapp', label: 'whatsappTab', who: 'admin' },
      { page: 'messenger', label: 'messengerTab', who: 'admin' },
      { page: 'telegram', label: 'telegramTab', who: 'admin' },
      { page: 'emailChannel', label: 'emailTab', who: 'admin' },
    ],
  },
  {
    id: 'workspace',
    label: 'settingsGroupWorkspace',
    items: [
      { page: 'members', label: 'sectionTeam' },
      { page: 'targets', label: 'targetsTab', who: 'supervisor' },
      { page: 'email', label: 'sectionReplyEmails', who: 'supervisor' },
      { page: 'integrations', label: 'sectionIntegrations' },
    ],
  },
  {
    id: 'administration',
    label: 'navAdministration',
    items: [
      { admin: 'people', label: 'adminPeople' },
      { admin: 'workspaces', label: 'adminWorkspaces' },
      { admin: 'jobs', label: 'adminJobs' },
      { admin: 'audit', label: 'adminAudit' },
    ],
  },
];
const SETTINGS_ITEMS = SETTINGS.flatMap((group) => group.items);

function RailButton({ label, icon, current, badge = 0, badgeText = '', onClick }: { label: string; icon: IconName; current: boolean; badge?: number; badgeText?: string; onClick: () => void }) {
  const id = `rail-${icon}-badge`;
  return (
    <button type="button" className="rail-item shrink-0" aria-current={current ? 'page' : undefined} aria-describedby={badge > 0 ? id : undefined} onClick={onClick}>
      <Icon name={icon} />
      <span className="rail-label">{label}</span>
      {badge > 0 && (
        <span className="absolute start-[calc(50%+0.25rem)] top-1 min-w-4.5 rounded-full bg-brand-600 px-1 text-center text-[0.6875rem] leading-4.5 font-semibold text-white" aria-hidden="true">
          {capped(badge)}
          <span id={id} className="hidden">{badgeText}</span>
        </span>
      )}
    </button>
  );
}

/** The menu beside every settings page. On a phone it opens from a button. */
function SettingsMenu({ route, isAdmin, role }: { route: Route; isAdmin: boolean; role: Membership['role'] | undefined }) {
  const [open, setOpen] = useState(false);
  const isCurrent = (item: SettingsItem) => (item.admin ? route.adminPage === item.admin : route.section === item.page);
  return (
    <div className="shrink-0 border-slate-200 bg-white max-md:border-b md:w-60 md:border-e dark:border-slate-800 dark:bg-slate-900">
      <button type="button" className="flex min-h-12 w-full cursor-pointer items-center justify-between px-4 text-sm font-medium md:hidden" aria-expanded={open} aria-controls="settings-menu" onClick={() => setOpen(!open)}>
        {t('settingsMenu')}
        <span aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      <nav id="settings-menu" aria-label={t('sectionSettings')} className={`space-y-4 p-3 md:sticky md:top-0 md:block md:max-h-dvh md:overflow-y-auto ${open ? '' : 'hidden'}`}>
        {SETTINGS.map((group) => {
          const items = group.items.filter((item) => mayOpen(item, { isAdmin, role }));
          if (items.length === 0) return null;
          return (
            // OpenChat Cloud adds its billing link to the group named "workspace".
            <div key={group.id} role="group" aria-labelledby={`settings-${group.id}`} data-settings-group={group.id}>
              <p id={`settings-${group.id}`} className="px-3 py-1 text-xs font-semibold text-slate-600 dark:text-slate-400">{t(group.label)}</p>
              {items.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="settings-item"
                  aria-current={isCurrent(item) ? 'page' : undefined}
                  onClick={() => {
                    setOpen(false);
                    openItem(item);
                  }}
                >
                  {t(item.label)}
                </button>
              ))}
            </div>
          );
        })}
      </nav>
    </div>
  );
}

/**
 * Who has written, and, once a website shows its visitors (ADR-0032 part 2), who is on it now. `shown` is known only
 * after the page is up, so the page keeps its place here without the tabs, or a search already typed would be lost.
 */
function ContactsTabs({ visitors, shown, children }: { visitors: boolean; shown: boolean; children: ReactNode }) {
  return (
    <div className="space-y-4">
      {shown && (
        <div role="tablist" aria-label={t('sectionContacts')} className="flex flex-wrap gap-1 border-b border-slate-200 dark:border-slate-800">
          {(['contacts', 'visitors'] as const).map((section) => {
            const selected = (section === 'visitors') === visitors;
            return (
              <button
                key={section}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium ${selected ? 'border-brand-600 text-brand-700 dark:border-brand-400 dark:text-brand-300' : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'}`}
                onClick={() => navigate({ section, adminPage: null, conversationId: null })}
              >
                {t(section === 'visitors' ? 'contactsOnSite' : 'contactsAll')}
              </button>
            );
          })}
        </div>
      )}
      {children}
    </div>
  );
}

/** Questions the AI assistant could not answer, over the workspace's websites, for whoever can answer them. */
function useUnanswered(workspaceId: string | undefined, websiteIds: string[]): number {
  return useQueries({
    queries: websiteIds.map((id) => ({ queryKey: ['assistant', workspaceId, id], queryFn: () => api.getAssistant(workspaceId!, id), retry: false, staleTime: 300_000 })),
    combine: (results) => results.reduce((total, result) => total + (result.data?.unanswered ?? 0), 0),
  });
}

const OTHERS_POLL_MS = 60_000;
const NO_UNREAD: ReadonlyMap<string, number> = new Map();

/**
 * Unread conversations in the person's other workspaces, by workspace, for those that have any. The socket is only
 * for the workspace on screen, so these are asked for again every minute.
 */
function useUnreadElsewhere(workspaceIds: string[]): ReadonlyMap<string, number> {
  const counts = useQueries({
    queries: workspaceIds.map((id) => ({ queryKey: summaryKey(id), queryFn: () => api.getInboxSummary(id), refetchInterval: OTHERS_POLL_MS })),
    combine: (results) => results.map((result) => result.data?.unread ?? 0),
  });
  return counts.some((count) => count > 0) ? new Map(workspaceIds.map((id, index) => [id, counts[index] ?? 0] as const).filter(([, count]) => count > 0)) : NO_UNREAD;
}

const capped = (count: number) => (count > 99 ? '99+' : String(count));

/** Which workspace is on screen. The badge is what waits in the others, and each of them says its own share. */
function WorkspaceSwitcher({ memberships, currentId, onSelect }: { memberships: Membership[]; currentId: string; onSelect: (id: string) => void }) {
  const elsewhere = useUnreadElsewhere(memberships.map((m) => m.workspace.id).filter((id) => id !== currentId));
  const total = [...elsewhere.values()].reduce((sum, count) => sum + count, 0);
  const summary = t('unreadElsewhere', { count: String(total) });
  return (
    <div className="relative" title={total > 0 ? summary : undefined}>
      <select className="field w-auto max-w-56" aria-label={t('workspace')} aria-describedby={total > 0 ? 'unread-elsewhere' : undefined} value={currentId} onChange={(e) => onSelect(e.target.value)}>
        {memberships.map(({ workspace }) => {
          const unread = elsewhere.get(workspace.id);
          return <option key={workspace.id} value={workspace.id}>{unread ? `${workspace.name} (${capped(unread)} ${t('unread')})` : workspace.name}</option>;
        })}
      </select>
      {total > 0 && (
        <span className="pointer-events-none absolute -end-1.5 -top-1.5 min-w-4.5 rounded-full bg-brand-600 px-1 text-center text-[0.6875rem] leading-4.5 font-semibold text-white" aria-hidden="true">
          {capped(total)}
          <span id="unread-elsewhere" className="hidden">{summary}</span>
        </span>
      )}
    </div>
  );
}

export function WorkspaceApp() {
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  useServerLanguage(me.data);
  const [selectedId, setSelectedId] = useState(() => linkedWorkspace() ?? preference.get(WORKSPACE_PREFERENCE));
  const route = useRoute();
  const isAdmin = me.data?.isInstallationAdmin === true;
  // The address is the page. Someone who is not an admin, given an admin page's address, sees the inbox.
  const adminPage = me.data && !isAdmin ? null : route.adminPage;
  // Which conversations the inbox shows first: all the open ones, unless a number on the Dashboard was chosen.
  const [folder, setFolder] = useState<Folder>(DEFAULT_FOLDER);
  const openInbox = (next: Folder) => {
    setFolder(next);
    navigate({ section: 'inbox', adminPage: null, conversationId: null });
  };
  const openSection = (section: Section) => section === 'inbox' ? openInbox(DEFAULT_FOLDER) : navigate({ section, adminPage: null, conversationId: null });

  const memberships = me.data?.memberships ?? [];
  // A remembered workspace may be gone, or belong to someone else who used this browser.
  const current = memberships.find((m) => m.workspace.id === selectedId) ?? memberships[0];
  const isSupervisor = current?.role === 'supervisor';
  // A settings page someone may not open shows them their own settings.
  const asked: Section = route.section ?? 'inbox';
  const needs = SETTINGS_ITEMS.find((item) => item.page === asked)?.who;
  const tab: Section = me.data && ((needs === 'admin' && !isAdmin) || (asked === 'targets' && !isSupervisor)) ? 'settings' : asked;
  const inSettings = adminPage !== null || SETTINGS_ITEMS.some((item) => item.page === tab);
  const own = tab === 'settings' || tab === 'notifications';
  const websites = useQuery({ queryKey: ['websites', current?.workspace.id], queryFn: () => api.listWebsites(current!.workspace.id), enabled: current !== undefined });
  const showsVisitors = websites.data?.data.some((website) => website.settings?.showVisitors === true) ?? false;
  const currentId = current?.workspace.id;
  const summary = useQuery({ queryKey: summaryKey(currentId ?? ''), queryFn: () => api.getInboxSummary(currentId!), enabled: currentId !== undefined, refetchInterval: 60_000 });
  const unread = summary.data?.unread ?? 0;
  useEffect(() => {
    document.title = unread > 0 ? `(${unread}) OpenChat` : 'OpenChat';
    return () => {
      document.title = 'OpenChat';
    };
  }, [unread]);
  const select = (id: string) => {
    preference.set(WORKSPACE_PREFERENCE, id);
    setSelectedId(id);
    // An open conversation belongs to the workspace being left.
    if (route.conversationId) navigate({ section: 'inbox', adminPage: null, conversationId: null }, { replace: true });
  };
  const setup = useSetup(currentId, isAdmin);
  const [, setSetupChanged] = useState(0);
  const setSetupHidden = (hidden: boolean) => {
    if (currentId) hideSetup(currentId, hidden);
    setSetupChanged((count) => count + 1);
  };
  const unfinished = isAdmin && setup !== undefined && stepsLeft(setup) > 0;
  const showSetup = unfinished && currentId !== undefined && !setupHidden(currentId);
  // The tab the checklist asked for, until another page is opened.
  const [websiteTab, setWebsiteTab] = useState<WebsiteTab>();
  useEffect(() => {
    if (tab !== 'websites') setWebsiteTab(undefined);
  }, [tab]);
  const openStep = (step: SetupStep) => {
    if (step === 'team') return navigate({ section: null, adminPage: 'people', conversationId: null });
    if (step === 'channel') return openSection('whatsapp');
    setWebsiteTab(step === 'appearance' ? 'appearance' : step === 'openingHours' ? 'hours' : 'install');
    openSection('websites');
  };
  const unanswered = useUnanswered(currentId, isSupervisor ? (websites.data?.data ?? []).map((website) => website.id) : []);
  const members = useQuery({ queryKey: ['members', currentId], queryFn: () => api.listMembers(currentId!), enabled: currentId !== undefined });
  const away = members.data?.data.find((member) => member.id === current?.memberId)?.away === true;
  const named = SETTINGS_ITEMS.find((item) => (adminPage ? item.admin === adminPage : item.page === tab))?.label ?? (tab === 'help' ? 'sectionHelp' : DAILY.find(([name]) => name === (tab === 'visitors' ? 'contacts' : tab))?.[1]);
  const quickPages = [
    ...DAILY.filter(([name]) => name !== 'automations' || isSupervisor).map(([name, label]) => ({ label: t(label), run: () => openSection(name) })),
    { label: t('sectionHelp'), run: () => openSection('help') },
    ...SETTINGS_ITEMS.filter((item) => mayOpen(item, { isAdmin, role: current?.role })).map((item) => ({ label: t(item.label), run: () => openItem(item) })),
  ];
  const title = named && (current || inSettings) ? t(named) : 'OpenChat';
  const wide = tab === 'inbox' && !adminPage;

  return (
    <LiveProvider workspaceId={currentId} memberId={current?.memberId} selected={route.conversationId}>
    <div className="flex min-h-dvh flex-col md:flex-row">
      <aside className="flex shrink-0 items-center gap-2 bg-navy-deep px-2 py-1.5 dark:border-b dark:border-white/10 md:sticky md:top-0 md:h-dvh md:w-23 md:flex-col md:overflow-y-auto md:px-1.5 md:py-4 md:dark:border-e md:dark:border-b-0">
        <img className="size-9 shrink-0 md:mb-2 md:size-10" src="/brand/mark-96.png" width={40} height={40} alt="" />
        <nav className="flex min-w-0 flex-1 gap-1 overflow-x-auto md:w-full md:flex-col md:overflow-visible" aria-label={t('navSections')}>
          {current &&
            DAILY.filter(([name]) => name !== 'automations' || isSupervisor).map(([name, label, icon]) => (
              <RailButton
                key={name}
                label={t(label)}
                icon={icon}
                current={!adminPage && (tab === name || (name === 'contacts' && tab === 'visitors'))}
                badge={name === 'inbox' ? unread : name === 'assistant' ? unanswered : name === 'home' && showSetup ? stepsLeft(setup) : 0}
                badgeText={name === 'inbox' ? `${unread} ${t('unread')}` : name === 'home' && setup ? t('checklistLeft', { count: String(stepsLeft(setup)) }) : `${t('unansweredTitle')}: ${unanswered}`}
                onClick={() => openSection(name)}
              />
            ))}
          <span className="hidden flex-1 md:block" aria-hidden="true" />
          {current && <RailButton label={t('sectionHelp')} icon="help" current={!adminPage && tab === 'help'} onClick={() => openSection('help')} />}
          <RailButton label={t('sectionSettings')} icon="settings" current={inSettings} onClick={() => openSection('settings')} />
        </nav>
        <button type="button" className="avatar relative shrink-0 cursor-pointer ring-2 ring-white/20 hover:ring-white/60 md:mt-2" onClick={() => openSection('settings')}>
          <span aria-hidden="true"><Initials name={me.data?.name} /></span>
          <span className="sr-only">{t('settingsProfile')}</span>
          {current && <span className={`absolute -end-0.5 -bottom-0.5 size-3 rounded-full border-2 border-navy-deep ${away ? 'bg-slate-400' : 'bg-green-500'}`} title={away ? t('away') : undefined} aria-hidden="true" />}
        </button>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-16 flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 md:px-6 dark:border-slate-800 dark:bg-slate-900">
          <h1 className="flex-1 text-lg font-semibold tracking-tight">{title}</h1>
          {current && <QuickSearch key={current.workspace.id} workspaceId={current.workspace.id} pages={quickPages} />}
          {current && <WorkspaceSwitcher memberships={memberships} currentId={current.workspace.id} onSelect={select} />}
        </header>
        <div className="flex min-w-0 flex-1 flex-col md:flex-row">
        {inSettings && me.data && <SettingsMenu route={adminPage ? route : { section: tab, adminPage: null, conversationId: null }} isAdmin={isAdmin} role={current?.role} />}
        {/* Every page fills the room beside the rail. The inbox goes to its edges; the others keep a margin. */}
        <main className={`min-w-0 flex-1 ${wide ? '' : 'page space-y-6 px-4 py-6 md:px-6'}`}>
          <Failure error={me.error} />
          {isAdmin && <UpdateNotice />}
          {isAdmin && adminPage === 'people' && <PeoplePage myId={me.data?.id} />}
          {isAdmin && adminPage === 'workspaces' && <WorkspacesAdminPage />}
          {isAdmin && adminPage === 'jobs' && <FailedJobsPage />}
          {isAdmin && adminPage === 'audit' && <AuditLogPage />}
          {me.data && !adminPage && tab === 'notifications' && <AlertsSetting />}
          {me.data && !adminPage && tab === 'settings' && <SettingsPage me={me.data} membership={current} onShowSetup={unfinished && !showSetup ? () => { setSetupHidden(false); openSection('home'); } : undefined} onSignOut={signOut} />}
          {me.data && !current && !adminPage && !own && (
            <p className="card text-sm">{t(isAdmin ? 'notInWorkspaceAdmin' : 'notInWorkspace')}</p>
          )}
          {current && !adminPage && !own && (
            // The key gives each workspace fresh component state, so nothing typed in one appears in another.
            <div key={current.workspace.id}>
              {tab === 'home' ? <HomePage membership={current} name={me.data?.name ?? ''} setup={showSetup && <SetupChecklist progress={setup} siteUrl={websites.data?.data.flatMap((website) => website.allowedOrigins)[0]} onStep={openStep} onHide={() => setSetupHidden(true)} />} onOpenInbox={openInbox} onOpenAnalytics={() => openSection('analytics')} /> : tab === 'inbox' ? <InboxWithMembers membership={current} conversationId={route.conversationId} folder={folder} /> : tab === 'contacts' ? <ContactsTabs visitors={false} shown={showsVisitors}><ContactsPage workspaceId={current.workspace.id} isSupervisor={isSupervisor} /></ContactsTabs> : tab === 'visitors' ? <ContactsTabs visitors shown><VisitorsPage workspaceId={current.workspace.id} /></ContactsTabs> : isChannel(tab) ? <ChannelPage key={tab} workspaceId={current.workspace.id} channel={tab} /> : tab === 'targets' ? <TargetsPanel workspaceId={current.workspace.id} /> : tab === 'analytics' ? <AnalyticsPage workspaceId={current.workspace.id} isSupervisor={current.role === 'supervisor'} /> : tab === 'websites' ? <section aria-label={t('sectionWebsites')}><WebsitesManager key={current.workspace.id} workspaceId={current.workspace.id} canEdit={isAdmin} start={websiteTab} /></section> : tab === 'email' ? <EmailPanels workspaceId={current.workspace.id} isSupervisor={current.role === 'supervisor'} /> : tab === 'assistant' ? <AssistantPage workspaceId={current.workspace.id} isSupervisor={current.role === 'supervisor'} /> : tab === 'help' ? <HelpPage workspaceId={current.workspace.id} isSupervisor={current.role === 'supervisor'} /> : tab === 'integrations' ? <IntegrationsPage membership={current} /> : tab === 'automations' ? <AutomationsPage workspaceId={current.workspace.id} isSupervisor={current.role === 'supervisor'} /> : <MembersPanel membership={current} />}
            </div>
          )}
        </main>
        </div>
        <div className={`px-4 pb-4 md:px-6 ${wide ? 'border-t border-slate-200 dark:border-slate-800' : ''}`}>
          <SoftwareFooter />
        </div>
      </div>
    </div>
    </LiveProvider>
  );
}
