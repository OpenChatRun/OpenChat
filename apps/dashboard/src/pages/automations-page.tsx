/**
 * Automation rules (ADR-0040), and the Flows tab (ADR-0042, in flows-page.tsx), for supervisors: the list in the order rules run, an on/off switch and ↑/↓ for each, an
 * editor in plain sentences ("When … if … then …"), and each rule's recent runs. Step 2 added messages to the customer,
 * the time triggers and the follow-up email, which moved here from the Email page.
 */
import type { AutomationAction, AutomationCondition, AutomationRule, AutomationRuleInput, Member, SavedReply } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, tn, type MessageKey } from '../i18n';
import { VISITOR_LANGUAGES } from '../i18n/locales';
import { navigate } from '../routes';
import { FlowsPanel } from './flows-page';

type Trigger = AutomationRule['trigger'];
type ConditionType = AutomationCondition['type'];
type ActionType = AutomationAction['type'];

const CHANNELS = ['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram'] as const;
const channelName = (channel: string) =>
  channel === 'web' ? t('channelWeb') : channel === 'email' ? t('sectionEmail') : channel === 'whatsapp' ? 'WhatsApp' : channel === 'messenger' ? 'Messenger' : channel === 'telegram' ? 'Telegram' : 'Instagram';
const STATUSES = ['open', 'pending', 'resolved'] as const;
const statusName = (status: string) => t(status === 'open' ? 'statusOpen' : status === 'pending' ? 'statusPending' : 'statusResolved');
const languageName = (code: string) => VISITOR_LANGUAGES.find(([c]) => c === code)?.[1] ?? code;

const CONDITION_TYPES: [ConditionType, MessageKey][] = [
  ['website', 'autoCondWebsite'],
  ['channel', 'autoCondChannel'],
  ['language', 'autoCondLanguage'],
  ['team', 'autoCondTeam'],
  ['status', 'autoCondStatus'],
  ['assigned', 'autoCondAssigned'],
  ['tag', 'autoCondTag'],
  ['message_contains', 'autoCondWords'],
  ['opening_hours', 'autoCondHours'],
  ['attribute', 'autoCondAttribute'],
  ['target_kind', 'autoCondTargetKind'],
];
/** Response-time clocks (ADR-0041), for `target_missed`. */
const CLOCK_KINDS = ['first_reply', 'next_reply', 'resolution'] as const;
const clockName = (kind: string) => t(kind === 'first_reply' ? 'targetFirstReply' : kind === 'next_reply' ? 'targetNextReply' : 'targetResolution');
const ACTION_TYPES: [ActionType, MessageKey][] = [
  ['set_team', 'autoActTeam'],
  ['assign', 'autoActAssign'],
  ['assign_automatically', 'autoActAssignAuto'],
  ['add_tag', 'autoActAddTag'],
  ['remove_tag', 'autoActRemoveTag'],
  ['add_note', 'autoActNote'],
  ['set_status', 'autoActStatus'],
  ['send_message', 'autoActMessage'],
  ['send_follow_up_email', 'autoActFollowUp'],
  ['start_flow', 'autoActStartFlow'],
];

const TRIGGERS: [Trigger, MessageKey][] = [
  ['conversation_started', 'autoWhenStarted'],
  ['customer_message', 'autoWhenMessage'],
  ['conversation_quiet', 'autoWhenQuiet'],
  ['waiting_for_customer', 'autoWhenWaiting'],
  ['target_missed', 'autoWhenTargetMissed'],
];
const isTimed = (trigger: Trigger) => trigger === 'conversation_quiet' || trigger === 'waiting_for_customer';

/** A wait, from five minutes to thirty days, as minutes, hours or days. */
type Unit = 'minutes' | 'hours' | 'days';
const UNIT_MINUTES: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };
const MIN_WAIT = 5;
const MAX_WAIT = 43_200;
const unitOf = (minutes: number): Unit => (minutes % 1440 === 0 ? 'days' : minutes % 60 === 0 ? 'hours' : 'minutes');
const describeWait = (minutes: number) => {
  const unit = unitOf(minutes);
  return unit === 'days' ? tn('autoWaitDays', minutes / 1440) : unit === 'hours' ? tn('autoWaitHours', minutes / 60) : tn('autoWaitMinutes', minutes);
};

const blankCondition = (type: ConditionType): AutomationCondition => {
  switch (type) {
    case 'website':
      return { type, websiteIds: [] };
    case 'channel':
      return { type, channels: [] };
    case 'language':
      return { type, languages: [] };
    case 'team':
      return { type, teamIds: [] };
    case 'status':
      return { type, statuses: [] };
    case 'assigned':
      return { type, assigned: false };
    case 'tag':
      return { type, tagId: '', has: true };
    case 'message_contains':
      return { type, words: [] };
    case 'opening_hours':
      return { type, inside: false };
    case 'attribute':
      return { type, key: '', value: '' };
    case 'target_kind':
      return { type, kinds: [] };
  }
};
const blankAction = (type: ActionType): AutomationAction => {
  switch (type) {
    case 'set_team':
      return { type, teamId: '' };
    case 'assign':
      return { type, memberId: '' };
    case 'assign_automatically':
      return { type };
    case 'add_tag':
    case 'remove_tag':
      return { type, tagId: '' };
    case 'add_note':
      return { type, content: '' };
    case 'set_status':
      return { type, status: 'pending' };
    case 'send_message':
      return { type, content: '' };
    case 'send_follow_up_email':
      return { type };
    case 'start_flow':
      return { type, flowId: '' };
  }
};

/** What the server refuses, checked here first so that Save is off until the rule is whole. */
const conditionComplete = (c: AutomationCondition) => {
  switch (c.type) {
    case 'website':
      return c.websiteIds.length > 0;
    case 'channel':
      return c.channels.length > 0;
    case 'language':
      return c.languages.length > 0;
    case 'team':
      return c.teamIds.length > 0;
    case 'status':
      return c.statuses.length > 0;
    case 'tag':
      return c.tagId !== '';
    case 'message_contains':
      return c.words.length > 0;
    case 'attribute':
      return c.key.trim() !== '';
    case 'target_kind':
      return c.kinds.length > 0;
    default:
      return true;
  }
};
const actionComplete = (a: AutomationAction) => {
  switch (a.type) {
    case 'set_team':
      return a.teamId !== '';
    case 'assign':
      return a.memberId !== '';
    case 'add_tag':
    case 'remove_tag':
      return a.tagId !== '';
    case 'add_note':
      return a.content.trim() !== '';
    case 'send_message':
      return a.savedReplyId !== undefined ? a.savedReplyId !== '' : (a.content ?? '').trim() !== '';
    case 'start_flow':
      return a.flowId !== '';
    default:
      return true;
  }
};

/** What the server refuses as a whole rule, checked here too. */
const ruleShapeOk = (draft: Draft) => {
  const minutes = draftMinutes(draft);
  if (isTimed(draft.trigger) && (minutes === null || minutes < MIN_WAIT || minutes > MAX_WAIT)) return false;
  if (draft.trigger === 'target_missed' && draftWarning(draft) === 'bad') return false;
  if (draft.trigger !== 'conversation_quiet' && draft.actions.some((a) => a.type === 'send_follow_up_email')) return false;
  if (draft.actions.filter((a) => a.type === 'start_flow').length > 1) return false;
  if (draft.trigger === 'customer_message' && draft.actions.some((a) => a.type === 'send_message' || a.type === 'start_flow') && !draft.conditions.some((c) => c.type === 'message_contains' || c.type === 'opening_hours')) return false;
  return true;
};
/** The warning of a `target_missed` rule: null when left empty (when it is missed), or 'bad'. */
const draftWarning = (draft: Draft): number | null | 'bad' => {
  if (draft.warnValue.trim() === '') return null;
  const value = Number(draft.warnValue);
  const minutes = value * UNIT_MINUTES[draft.warnUnit];
  return Number.isInteger(value) && value > 0 && minutes <= MAX_WAIT ? minutes : 'bad';
};
const draftMinutes = (draft: Draft) => {
  const value = Number(draft.waitValue);
  return Number.isInteger(value) && value > 0 ? value * UNIT_MINUTES[draft.waitUnit] : null;
};

interface Draft {
  /** '' for a new rule. */
  id: string;
  name: string;
  trigger: Trigger;
  includeFirstMessage: boolean;
  /** The wait of a time trigger, as typed, and its unit. */
  waitValue: string;
  waitUnit: Unit;
  /** The warning of a `target_missed` rule, as typed ('' for when it is missed), and its unit. */
  warnValue: string;
  warnUnit: Unit;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  /** The words of each words condition as typed, by its place in the list. */
  wordsText: Record<number, string>;
  /** A tag a ready-made rule names that the workspace lacks: made on Save, for an "add a tag" action left unchosen. */
  newTag?: string;
}

const draftOf = (rule: AutomationRule): Draft => {
  const minutes = rule.afterMinutes ?? 60;
  const unit = unitOf(minutes);
  const warning = rule.warningMinutes;
  const warnUnit = warning === null ? 'minutes' : unitOf(warning);
  return {
    id: rule.id,
    name: rule.name,
    trigger: rule.trigger,
    includeFirstMessage: rule.includeFirstMessage,
    waitValue: String(minutes / UNIT_MINUTES[unit]),
    waitUnit: unit,
    warnValue: warning === null ? '' : String(warning / UNIT_MINUTES[warnUnit]),
    warnUnit,
    conditions: rule.conditions,
    actions: rule.actions,
    wordsText: {},
  };
};

const blankDraft = (): Draft => ({ id: '', name: '', trigger: 'conversation_started', includeFirstMessage: false, waitValue: '1', waitUnit: 'hours', warnValue: '', warnUnit: 'minutes', conditions: [], actions: [blankAction('add_tag')], wordsText: {} });

/**
 * Ready-made rules (ADR-0040 step 3). Each opens the editor filled in, to read and change before saving; nothing is
 * saved until the supervisor chooses Save. Their names, words and message are in the dashboard's language.
 */
const STARTERS = [
  {
    label: 'autoStarterHours',
    draft: (): Draft => ({ ...blankDraft(), name: t('autoStarterHours'), conditions: [{ type: 'opening_hours', inside: false }], actions: [{ type: 'send_message', content: t('autoStarterHoursMessage') }] }),
  },
  {
    label: 'autoStarterBilling',
    draft: (tags: readonly { id: string; name: string }[]): Draft => {
      const words = t('autoStarterBillingWords').split(',').map((w) => w.trim()).filter(Boolean);
      const tag = tags.find((x) => x.name.trim().toLowerCase() === t('autoStarterBillingTag').toLowerCase());
      return { ...blankDraft(), name: t('autoStarterBilling'), trigger: 'customer_message', includeFirstMessage: true, conditions: [{ type: 'message_contains', words }], actions: [{ type: 'add_tag', tagId: tag?.id ?? '' }], ...(tag ? {} : { newTag: t('autoStarterBillingTag') }) };
    },
  },
  {
    label: 'autoStarterResolve',
    draft: (): Draft => ({ ...blankDraft(), name: t('autoStarterResolve'), trigger: 'waiting_for_customer', waitValue: '7', waitUnit: 'days', actions: [{ type: 'set_status', status: 'resolved' }] }),
  },
] as const;

const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
const rulesKey = (workspaceId: string) => ['automation-rules', workspaceId];
export const flowsKey = (workspaceId: string) => ['flows', workspaceId];
const toggle = <T,>(list: readonly T[], value: T, on: boolean): T[] => (on ? [...list, value] : list.filter((v) => v !== value));

interface Names {
  website: (id: string) => string;
  team: (id: string) => string;
  member: (id: string) => string;
  tag: (id: string) => string;
  savedReply: (id: string) => string;
  flow: (id: string) => string;
}

/** One condition, as the end of "if …". */
function describeCondition(c: AutomationCondition, n: Names): string {
  switch (c.type) {
    case 'website':
      return t('autoDescWebsite', { list: c.websiteIds.map(n.website).join(', ') });
    case 'channel':
      return t('autoDescChannel', { list: c.channels.map(channelName).join(', ') });
    case 'language':
      return t('autoDescLanguage', { list: c.languages.map(languageName).join(', ') });
    case 'team':
      return t('autoDescTeam', { list: c.teamIds.map(n.team).join(', ') });
    case 'status':
      return t('autoDescStatus', { list: c.statuses.map(statusName).join(', ') });
    case 'assigned':
      return t(c.assigned ? 'autoDescAssigned' : 'autoDescUnassigned');
    case 'tag':
      return t(c.has ? 'autoDescHasTag' : 'autoDescLacksTag', { tag: n.tag(c.tagId) });
    case 'message_contains':
      return t('autoDescWords', { list: c.words.join(', ') });
    case 'opening_hours':
      return t(c.inside ? 'autoDescInsideHours' : 'autoDescOutsideHours');
    case 'attribute':
      return t('autoDescAttribute', { key: c.key, value: c.value });
    case 'target_kind':
      return t('autoDescTargetKind', { list: c.kinds.map(clockName).join(', ') });
  }
}

function describeAction(a: AutomationAction, n: Names): string {
  switch (a.type) {
    case 'set_team':
      return t('autoDescSetTeam', { team: n.team(a.teamId) });
    case 'assign':
      return t('autoDescAssign', { member: n.member(a.memberId) });
    case 'assign_automatically':
      return t('autoDescAssignAuto');
    case 'add_tag':
      return t('autoDescAddTag', { tag: n.tag(a.tagId) });
    case 'remove_tag':
      return t('autoDescRemoveTag', { tag: n.tag(a.tagId) });
    case 'add_note':
      return t('autoDescNote');
    case 'set_status':
      return t('autoDescSetStatus', { status: statusName(a.status) });
    case 'send_message':
      return a.savedReplyId !== undefined ? t('autoDescSavedReply', { title: n.savedReply(a.savedReplyId) }) : t('autoDescMessage');
    case 'send_follow_up_email':
      return t('autoDescFollowUp');
    case 'start_flow':
      return t('autoDescStartFlow', { flow: n.flow(a.flowId) });
  }
}

function describeTrigger(rule: Pick<AutomationRule, 'trigger' | 'includeFirstMessage' | 'afterMinutes' | 'warningMinutes'>): string {
  switch (rule.trigger) {
    case 'conversation_started':
      return t('autoWhenStarted');
    case 'customer_message':
      return rule.includeFirstMessage ? t('autoWhenMessageAny') : t('autoWhenMessage');
    case 'conversation_quiet':
      return t('autoWhenQuietFor', { wait: describeWait(rule.afterMinutes ?? 0) });
    case 'waiting_for_customer':
      return t('autoWhenWaitingFor', { wait: describeWait(rule.afterMinutes ?? 0) });
    case 'target_missed':
      return rule.warningMinutes ? t('autoWhenTargetWarning', { wait: describeWait(rule.warningMinutes) }) : t('autoWhenTargetMissed');
  }
}

/** "When …, if … and …, then … and …". */
export function describeRule(rule: Pick<AutomationRule, 'trigger' | 'includeFirstMessage' | 'afterMinutes' | 'warningMinutes' | 'conditions' | 'actions'>, n: Names): string {
  const trigger = describeTrigger(rule);
  const conditions = rule.conditions.map((c) => describeCondition(c, n));
  const actions = rule.actions.map((a) => describeAction(a, n));
  return [t('autoSentenceWhen', { trigger }), conditions.length > 0 ? t('autoSentenceIf', { conditions: conditions.join(t('autoAnd')) }) : null, t('autoSentenceThen', { actions: actions.join(t('autoAnd')) })].filter(Boolean).join(' ');
}

const OUTCOMES: Record<string, MessageKey> = {
  done: 'autoRunDone',
  running: 'autoRunRunning',
  assistant_answering: 'autoRunAssistant',
  gone: 'autoRunGone',
  not_assigned: 'autoRunNotAssigned',
  no_author: 'autoRunNoAuthor',
  limit_reached: 'autoRunLimit',
  whatsapp_window_closed: 'autoRunWhatsappWindow',
  messenger_window_closed: 'autoRunMessengerWindow',
  instagram_window_closed: 'autoRunInstagramWindow',
  telegram_blocked: 'autoRunTelegramBlocked',
  no_saved_reply: 'autoRunNoSavedReply',
  no_consent: 'autoRunNoConsent',
  email_off: 'autoRunEmailOff',
  not_web: 'autoRunNotWeb',
  flow_running: 'autoRunFlowRunning',
  flow_off: 'autoRunFlowOff',
  channel_unsupported: 'autoRunChannelUnsupported',
};

function Runs({ workspaceId, ruleId }: { workspaceId: string; ruleId: string }) {
  const runs = useQuery({ queryKey: ['automation-runs', workspaceId, ruleId], queryFn: () => api.listAutomationRuns(workspaceId, ruleId) });
  if (runs.error) return <p className="error" role="alert">{errorMessage(runs.error)}</p>;
  if (!runs.data) return <p className="text-sm" role="status">{t('loading')}</p>;
  if (runs.data.data.length === 0) return <p className={quiet}>{t('autoRunsNone')}</p>;
  return (
    <ul className="space-y-1 text-sm">
      {runs.data.data.map((run) => (
        <li key={`${run.conversationId}-${run.createdAt}`} className="flex flex-wrap gap-x-2">
          <time className={quiet} dateTime={run.createdAt}>{when(run.createdAt)}</time>
          <span>{OUTCOMES[run.outcome] ? t(OUTCOMES[run.outcome]!) : run.outcome}</span>
          <button type="button" className="text-sm underline" onClick={() => navigate({ section: 'inbox', adminPage: null, conversationId: run.conversationId })}>{t('autoRunOpen')}</button>
        </li>
      ))}
    </ul>
  );
}

function Checks<T extends string>({ legend, options, chosen, label, onChange }: { legend: string; options: readonly T[]; chosen: readonly T[]; label: (value: T) => string; onChange: (next: T[]) => void }) {
  return (
    <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <legend className="sr-only">{legend}</legend>
      {options.map((value) => (
        <label key={value} className="flex items-center gap-1.5">
          <input type="checkbox" checked={chosen.includes(value)} onChange={(e) => onChange(toggle(chosen, value, e.target.checked))} />
          {label(value)}
        </label>
      ))}
    </fieldset>
  );
}

export function AutomationsPage({ workspaceId, isSupervisor }: { workspaceId: string; isSupervisor: boolean }) {
  const client = useQueryClient();
  const rules = useQuery({ queryKey: rulesKey(workspaceId), queryFn: () => api.listAutomationRules(workspaceId), enabled: isSupervisor });
  const websites = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId), enabled: isSupervisor });
  const teams = useQuery({ queryKey: ['teams', workspaceId], queryFn: () => api.listTeams(workspaceId), enabled: isSupervisor });
  const members = useQuery({ queryKey: ['members', workspaceId], queryFn: () => api.listMembers(workspaceId), enabled: isSupervisor });
  const tags = useQuery({ queryKey: ['tags', workspaceId], queryFn: () => api.listTags(workspaceId), enabled: isSupervisor });
  const savedReplies = useQuery({ queryKey: ['saved-replies', workspaceId], queryFn: () => api.listSavedReplies(workspaceId), enabled: isSupervisor });
  const flows = useQuery({ queryKey: flowsKey(workspaceId), queryFn: () => api.listFlows(workspaceId), enabled: isSupervisor });
  const [editing, setEditing] = useState<Draft | null>(null);
  const [showingRuns, setShowingRuns] = useState<string | null>(null);
  // Rules work behind the scenes; flows talk with the customer (ADR-0042).
  const [tab, setTab] = useState<'rules' | 'flows'>('rules');
  const done = () => client.invalidateQueries({ queryKey: rulesKey(workspaceId) });

  const save = useMutation({
    mutationFn: async (draft: Draft) => {
      const minutes = draftMinutes(draft);
      const warning = draftWarning(draft);
      // A ready-made rule's tag the workspace lacks is made now, only if an action still wants it.
      let actions = draft.actions;
      if (draft.newTag && actions.some((a) => a.type === 'add_tag' && a.tagId === '')) {
        const tag = await api.createTag(workspaceId, draft.newTag);
        actions = actions.map((a) => (a.type === 'add_tag' && a.tagId === '' ? { ...a, tagId: tag.id } : a));
        void client.invalidateQueries({ queryKey: ['tags', workspaceId] });
      }
      const body: AutomationRuleInput = {
        name: draft.name.trim(),
        trigger: draft.trigger,
        includeFirstMessage: draft.includeFirstMessage,
        ...(isTimed(draft.trigger) && minutes !== null ? { afterMinutes: minutes } : {}),
        ...(draft.trigger === 'target_missed' ? { warningMinutes: warning === 'bad' ? null : warning } : {}),
        conditions: draft.conditions,
        actions: actions.map((a) => (a.type === 'send_message' && a.content !== undefined ? { type: a.type, content: a.content.trim() } : a)),
      };
      return draft.id ? api.updateAutomationRule(workspaceId, draft.id, body) : api.createAutomationRule(workspaceId, body);
    },
    onSuccess: () => setEditing(null),
    onSettled: done,
  });
  // What was just chosen, shown at once, until the saved rule is in the list.
  const [wanted, setWanted] = useState<Record<string, boolean>>({});
  const switchRule = useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.updateAutomationRule(workspaceId, id, { enabled }), onSettled: done });
  const reorder = useMutation({ mutationFn: (ids: string[]) => api.reorderAutomationRules(workspaceId, ids), onSettled: done });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteAutomationRule(workspaceId, id), onSettled: done });

  if (!isSupervisor) return <p className="card text-sm">{t('autoSupervisorsOnly')}</p>;

  const list = rules.data?.data ?? [];
  const limit = rules.data?.limit ?? 50;
  const memberList: Member[] = members.data?.data ?? [];
  const names: Names = {
    website: (id) => websites.data?.data.find((w) => w.id === id)?.name ?? '…',
    team: (id) => teams.data?.data.find((x) => x.id === id)?.name ?? '…',
    member: (id) => memberList.find((m) => m.id === id)?.name ?? '…',
    tag: (id) => tags.data?.data.find((x) => x.id === id)?.name ?? '…',
    savedReply: (id) => savedReplies.data?.data.find((x) => x.id === id)?.title ?? '…',
    flow: (id) => flows.data?.data.find((x) => x.id === id)?.name ?? '…',
  };
  const move = (index: number, by: -1 | 1) => {
    const ids = list.map((r) => r.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(index + by, 0, moved!);
    reorder.mutate(ids);
  };
  const open = (draft: Draft) => {
    save.reset();
    setEditing(draft);
  };
  const error = rules.error ?? switchRule.error ?? reorder.error ?? remove.error;
  const tabs = (
    <div role="tablist" aria-label={t('sectionAutomations')} className="flex flex-wrap gap-1 border-b border-slate-200 dark:border-slate-800">
      {(['rules', 'flows'] as const).map((item) => (
        <button
          key={item}
          type="button"
          role="tab"
          aria-selected={tab === item}
          className={`-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium ${tab === item ? 'border-brand-600 text-brand-700 dark:border-brand-400 dark:text-brand-300' : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'}`}
          onClick={() => setTab(item)}
        >
          {t(item === 'rules' ? 'autoRulesTab' : 'flowsTab')}
        </button>
      ))}
    </div>
  );
  if (tab === 'flows') {
    return (
      <div className="space-y-4">
        {tabs}
        <FlowsPanel workspaceId={workspaceId} vocabulary={{ websites: websites.data?.data ?? [], teams: teams.data?.data ?? [], members: memberList.filter((m) => m.status === 'active'), tags: tags.data?.data ?? [], savedReplies: savedReplies.data?.data ?? [] }} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {tabs}
      <p className={quiet}>{t('autoIntro')}</p>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      {rules.isPending && <p className="text-sm" role="status">{t('loading')}</p>}
      {rules.data && list.length === 0 && !editing && <p className="card text-sm text-slate-600 dark:text-slate-400">{t('autoNone')}</p>}
      {list.length > 0 && (
        <ol className="card divide-y divide-slate-200 dark:divide-slate-800" aria-label={t('autoListLabel')}>
          {list.map((rule, index) => (
            <li key={rule.id} className="space-y-2 py-3">
              <div className="flex flex-wrap items-start gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" role="switch" checked={wanted[rule.id] ?? rule.enabled} disabled={switchRule.isPending} aria-label={t('autoOnNamed', { name: rule.name })} onChange={(e) => { const enabled = e.target.checked; setWanted({ ...wanted, [rule.id]: enabled }); switchRule.mutate({ id: rule.id, enabled }, { onSettled: () => setWanted((w) => Object.fromEntries(Object.entries(w).filter(([id]) => id !== rule.id))) }); }} />
                </label>
                <div className="min-w-0 flex-1 basis-48">
                  <div className="text-sm font-medium">{rule.name}</div>
                  <p className={`${quiet} break-words`}>{describeRule(rule, names)}</p>
                </div>
                <div className="flex flex-wrap gap-1">
                  <button type="button" className="button-quiet" aria-label={t('autoMoveUp', { name: rule.name })} disabled={index === 0 || reorder.isPending} onClick={() => move(index, -1)}>↑</button>
                  <button type="button" className="button-quiet" aria-label={t('autoMoveDown', { name: rule.name })} disabled={index === list.length - 1 || reorder.isPending} onClick={() => move(index, 1)}>↓</button>
                  <button type="button" className="button-quiet" aria-expanded={showingRuns === rule.id} aria-label={t('autoRunsNamed', { name: rule.name })} onClick={() => setShowingRuns(showingRuns === rule.id ? null : rule.id)}>{t('autoRuns')}</button>
                  <button type="button" className="button-quiet" aria-label={t('editNamed', { name: rule.name })} onClick={() => open(draftOf(rule))}>{t('edit')}</button>
                  <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: rule.name })} disabled={remove.isPending} onClick={() => window.confirm(t('autoDeleteConfirm', { name: rule.name })) && remove.mutate(rule.id)}>{t('delete')}</button>
                </div>
              </div>
              {showingRuns === rule.id && <Runs workspaceId={workspaceId} ruleId={rule.id} />}
            </li>
          ))}
        </ol>
      )}
      {!editing && (
        <div className="space-y-2">
          <button type="button" className="button-quiet" disabled={list.length >= limit} onClick={() => open(blankDraft())}>
            {t('autoNew')}
          </button>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('autoStarters')}>
            <span className={quiet}>{t('autoStarters')}</span>
            {STARTERS.map((starter) => (
              <button key={starter.label} type="button" className="button-quiet" disabled={list.length >= limit} onClick={() => open(starter.draft(tags.data?.data ?? []))}>
                {t(starter.label)}
              </button>
            ))}
          </div>
        </div>
      )}
      {list.length >= limit && <p className={quiet}>{t('autoLimit', { n: limit })}</p>}
      {editing && (
        <Editor
          draft={editing}
          setDraft={setEditing}
          vocabulary={{ websites: websites.data?.data ?? [], teams: teams.data?.data ?? [], members: memberList.filter((m) => m.status === 'active'), tags: tags.data?.data ?? [], savedReplies: savedReplies.data?.data ?? [], flows: flows.data?.data ?? [] }}
          pending={save.isPending}
          error={save.error}
          onSave={() => save.mutate(editing)}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
}

interface Named {
  id: string;
  name: string;
}

/** The rules' vocabulary (ADR-0042): what conditions and actions can name, for rules and for flows' steps. */
export interface Vocabulary {
  websites: Named[];
  teams: Named[];
  members: Named[];
  tags: Named[];
  savedReplies: SavedReply[];
  flows: Named[];
}

function select(label: string, value: string, options: Named[], onChange: (id: string) => void) {
  return (
    <select className="field" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('autoChoose')}</option>
      {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  );
}

/** One condition's fields. `wordsText` is the words as typed, kept apart so that a comma can be typed. */
export function ConditionFields({ condition: c, onChange, v, wordsText, onWordsText }: { condition: AutomationCondition; onChange: (c: AutomationCondition) => void; v: Vocabulary; wordsText?: string | undefined; onWordsText: (text: string, c: AutomationCondition) => void }) {
    const label = t(CONDITION_TYPES.find(([type]) => type === c.type)![1]);
    switch (c.type) {
      case 'website':
        return <Checks legend={label} options={v.websites.map((w) => w.id)} chosen={c.websiteIds} label={(id) => v.websites.find((w) => w.id === id)?.name ?? id} onChange={(websiteIds) => onChange({ ...c, websiteIds })} />;
      case 'channel':
        return <Checks legend={label} options={CHANNELS} chosen={c.channels} label={channelName} onChange={(channels) => onChange({ ...c, channels })} />;
      case 'language':
        return <Checks legend={label} options={VISITOR_LANGUAGES.map(([code]) => code)} chosen={c.languages} label={languageName} onChange={(languages) => onChange({ ...c, languages })} />;
      case 'team':
        return <Checks legend={label} options={v.teams.map((x) => x.id)} chosen={c.teamIds} label={(id) => v.teams.find((x) => x.id === id)?.name ?? id} onChange={(teamIds) => onChange({ ...c, teamIds })} />;
      case 'status':
        return <Checks legend={label} options={STATUSES} chosen={c.statuses} label={statusName} onChange={(statuses) => onChange({ ...c, statuses })} />;
      case 'assigned':
        return (
          <select className="field" aria-label={label} value={c.assigned ? 'yes' : 'no'} onChange={(e) => onChange({ ...c, assigned: e.target.value === 'yes' })}>
            <option value="no">{t('autoDescUnassigned')}</option>
            <option value="yes">{t('autoDescAssigned')}</option>
          </select>
        );
      case 'tag':
        return (
          <div className="flex flex-wrap gap-2">
            <select className="field" aria-label={t('autoTagHasOrLacks')} value={c.has ? 'has' : 'lacks'} onChange={(e) => onChange({ ...c, has: e.target.value === 'has' })}>
              <option value="has">{t('autoHas')}</option>
              <option value="lacks">{t('autoLacks')}</option>
            </select>
            {select(label, c.tagId, v.tags, (tagId) => onChange({ ...c, tagId }))}
          </div>
        );
      case 'message_contains':
        return (
          <label className="block space-y-1 text-sm">
            <span className={quiet}>{t('autoWordsHelp')}</span>
            <input
              className="field w-full"
              aria-label={label}
              maxLength={1000}
              value={wordsText ?? c.words.join(', ')}
              onChange={(e) => {
                const words = e.target.value.split(',').map((w) => w.trim()).filter(Boolean).slice(0, 20).map((w) => w.slice(0, 50));
                onWordsText(e.target.value, { ...c, words });
              }}
            />
          </label>
        );
      case 'opening_hours':
        return (
          <select className="field" aria-label={label} value={c.inside ? 'inside' : 'outside'} onChange={(e) => onChange({ ...c, inside: e.target.value === 'inside' })}>
            <option value="outside">{t('autoDescOutsideHours')}</option>
            <option value="inside">{t('autoDescInsideHours')}</option>
          </select>
        );
      case 'attribute':
        return (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <input className="field w-36" aria-label={t('autoAttributeKey')} placeholder={t('autoAttributeKey')} maxLength={40} value={c.key} onChange={(e) => onChange({ ...c, key: e.target.value })} />
            <span>=</span>
            <input className="field w-36" aria-label={t('autoAttributeValue')} placeholder={t('autoAttributeValue')} maxLength={255} value={c.value} onChange={(e) => onChange({ ...c, value: e.target.value })} />
          </div>
        );
      case 'target_kind':
        return <Checks legend={label} options={CLOCK_KINDS} chosen={c.kinds} label={clockName} onChange={(kinds) => onChange({ ...c, kinds })} />;
    }
  
}

/** One action's fields. `newTag` names a tag a ready-made rule will make on Save. `index` keeps radio groups apart. */
export function ActionFields({ action: a, onChange, v, index, newTag }: { action: AutomationAction; onChange: (a: AutomationAction) => void; v: Vocabulary; index: number | string; newTag?: string | undefined }) {
    const label = t(ACTION_TYPES.find(([type]) => type === a.type)![1]);
    switch (a.type) {
      case 'set_team':
        return select(label, a.teamId, v.teams, (teamId) => onChange({ ...a, teamId }));
      case 'assign':
        return select(label, a.memberId, v.members, (memberId) => onChange({ ...a, memberId }));
      case 'assign_automatically':
        return <p className={quiet}>{t('autoAssignAutoHelp')}</p>;
      case 'add_tag':
      case 'remove_tag':
        return (
          <div className="space-y-1">
            {select(label, a.tagId, v.tags, (tagId) => onChange({ ...a, tagId }))}
            {newTag && <p className={quiet}>{t('autoNewTagOnSave', { name: newTag })}</p>}
          </div>
        );
      case 'add_note':
        return <textarea className="field w-full" rows={2} aria-label={label} maxLength={2000} value={a.content} onChange={(e) => onChange({ ...a, content: e.target.value })} />;
      case 'set_status':
        return (
          <select className="field" aria-label={label} value={a.status} onChange={(e) => onChange({ ...a, status: e.target.value === 'resolved' ? 'resolved' : 'pending' })}>
            <option value="pending">{statusName('pending')}</option>
            <option value="resolved">{statusName('resolved')}</option>
          </select>
        );
      case 'send_message': {
        const saved = a.savedReplyId !== undefined;
        return (
          <div className="space-y-2">
            <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
              <legend className="sr-only">{label}</legend>
              <label className="flex items-center gap-1.5">
                <input type="radio" name={`message-${index}`} checked={!saved} onChange={() => onChange({ type: 'send_message', content: '' })} />
                {t('autoMessageWrite')}
              </label>
              <label className="flex items-center gap-1.5">
                <input type="radio" name={`message-${index}`} checked={saved} onChange={() => onChange({ type: 'send_message', savedReplyId: '' })} />
                {t('autoMessageSaved')}
              </label>
            </fieldset>
            {saved
              ? select(t('autoSavedReply'), a.savedReplyId ?? '', v.savedReplies.map((r) => ({ id: r.id, name: r.title })), (savedReplyId) => onChange({ type: 'send_message', savedReplyId }))
              : <textarea className="field w-full" rows={3} aria-label={t('autoMessageText')} maxLength={2000} value={a.content ?? ''} onChange={(e) => onChange({ type: 'send_message', content: e.target.value })} />}
          </div>
        );
      }
      case 'send_follow_up_email':
        return <p className={quiet}>{t('autoFollowUpHelp')}</p>;
      case 'start_flow':
        return (
          <div className="space-y-1">
            {select(label, a.flowId, v.flows, (flowId) => onChange({ ...a, flowId }))}
            <p className={quiet}>{t('autoStartFlowHelp')}</p>
          </div>
        );
    }
  
}

function Editor({
  draft,
  setDraft,
  vocabulary,
  pending,
  error,
  onSave,
  onCancel,
}: {
  draft: Draft;
  setDraft: (draft: Draft) => void;
  vocabulary: Vocabulary;
  pending: boolean;
  error: unknown;
  onSave: () => void;
  onCancel: () => void;
}) {
  const setCondition = (index: number, c: AutomationCondition) => setDraft({ ...draft, conditions: draft.conditions.map((x, i) => (i === index ? c : x)) });
  const setAction = (index: number, a: AutomationAction) => setDraft({ ...draft, actions: draft.actions.map((x, i) => (i === index ? a : x)) });
  const conditionTypes = CONDITION_TYPES.filter(([type]) => (type !== 'message_contains' || draft.trigger === 'customer_message') && (type !== 'target_kind' || draft.trigger === 'target_missed'));
  const actionTypes = ACTION_TYPES.filter(([type]) => type !== 'send_follow_up_email' || draft.trigger === 'conversation_quiet');
  const tagMadeOnSave = (a: AutomationAction) => a.type === 'add_tag' && a.tagId === '' && !!draft.newTag;
  const complete = draft.name.trim() !== '' && draft.actions.length > 0 && draft.conditions.every(conditionComplete) && draft.actions.every((a) => actionComplete(a) || tagMadeOnSave(a)) && ruleShapeOk(draft);
  const needsWordsOrHours = draft.trigger === 'customer_message' && draft.actions.some((a) => a.type === 'send_message' || a.type === 'start_flow') && !draft.conditions.some((c) => c.type === 'message_contains' || c.type === 'opening_hours');
  return (
    <form
      className="card space-y-4"
      aria-label={draft.id ? t('editNamed', { name: draft.name }) : t('autoNew')}
      onSubmit={(event) => {
        event.preventDefault();
        if (complete) onSave();
      }}
    >
      <label className="block space-y-1 text-sm">
        <span className="font-medium">{t('autoName')}</span>
        <input className="field w-full" maxLength={100} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
      </label>

      <fieldset className="space-y-2 text-sm">
        <legend className="font-medium">{t('autoWhen')}</legend>
        <select
          className="field"
          aria-label={t('autoWhen')}
          value={draft.trigger}
          onChange={(e) => {
            const trigger = TRIGGERS.find(([value]) => value === e.target.value)?.[0] ?? 'conversation_started';
            // Words are for messages only, and the follow-up email for quiet conversations only.
            setDraft({
              ...draft,
              trigger,
              conditions: draft.conditions.filter((c) => (c.type !== 'message_contains' || trigger === 'customer_message') && (c.type !== 'target_kind' || trigger === 'target_missed')),
              actions: trigger === 'conversation_quiet' ? draft.actions : draft.actions.map((a) => (a.type === 'send_follow_up_email' ? blankAction('add_tag') : a)),
              wordsText: {},
            });
          }}
        >
          {TRIGGERS.map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}
        </select>
        {isTimed(draft.trigger) && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <input className="field w-24" type="number" min={1} max={MAX_WAIT} aria-label={t('autoWait')} value={draft.waitValue} onChange={(e) => setDraft({ ...draft, waitValue: e.target.value })} />
              <select className="field" aria-label={t('autoWaitUnit')} value={draft.waitUnit} onChange={(e) => setDraft({ ...draft, waitUnit: e.target.value === 'minutes' ? 'minutes' : e.target.value === 'days' ? 'days' : 'hours' })}>
                <option value="minutes">{t('autoUnitMinutes')}</option>
                <option value="hours">{t('autoUnitHours')}</option>
                <option value="days">{t('autoUnitDays')}</option>
              </select>
            </div>
            <p className={quiet}>{t('autoWaitHelp')}</p>
          </div>
        )}
        {draft.trigger === 'target_missed' && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span>{t('autoWarning')}</span>
              <input className="field w-24" type="number" min={1} max={MAX_WAIT} aria-label={t('autoWarning')} placeholder={t('targetNone')} value={draft.warnValue} onChange={(e) => setDraft({ ...draft, warnValue: e.target.value })} />
              <select className="field" aria-label={t('autoWarningUnit')} value={draft.warnUnit} onChange={(e) => setDraft({ ...draft, warnUnit: e.target.value === 'hours' ? 'hours' : e.target.value === 'days' ? 'days' : 'minutes' })}>
                <option value="minutes">{t('autoUnitMinutes')}</option>
                <option value="hours">{t('autoUnitHours')}</option>
                <option value="days">{t('autoUnitDays')}</option>
              </select>
            </div>
            <p className={quiet}>{t('autoWarningHelp')}</p>
          </div>
        )}
        {draft.trigger === 'customer_message' && (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={draft.includeFirstMessage} onChange={(e) => setDraft({ ...draft, includeFirstMessage: e.target.checked })} />
            {t('autoIncludeFirst')}
          </label>
        )}
      </fieldset>

      <fieldset className="space-y-2 text-sm">
        <legend className="font-medium">{t('autoIf')}</legend>
        {draft.conditions.length === 0 && <p className={quiet}>{t('autoAlways')}</p>}
        <ul className="space-y-2">
          {draft.conditions.map((c, index) => (
            <li key={index} className="space-y-1 rounded-lg border border-slate-200 p-2 dark:border-slate-800">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{t(CONDITION_TYPES.find(([type]) => type === c.type)![1])}</span>
                <button type="button" className="button-quiet" onClick={() => setDraft({ ...draft, conditions: draft.conditions.filter((_, i) => i !== index), wordsText: {} })}>{t('remove')}</button>
              </div>
              <ConditionFields condition={c} v={vocabulary} wordsText={draft.wordsText[index]} onChange={(next) => setCondition(index, next)} onWordsText={(text, next) => setDraft({ ...draft, wordsText: { ...draft.wordsText, [index]: text }, conditions: draft.conditions.map((x, i) => (i === index ? next : x)) })} />
            </li>
          ))}
        </ul>
        {draft.conditions.length < 20 && (
          <select className="field" aria-label={t('autoAddCondition')} value="" onChange={(e) => e.target.value && setDraft({ ...draft, conditions: [...draft.conditions, blankCondition(e.target.value as ConditionType)] })}>
            <option value="">{t('autoAddCondition')}</option>
            {conditionTypes.map(([type, key]) => <option key={type} value={type}>{t(key)}</option>)}
          </select>
        )}
      </fieldset>

      <fieldset className="space-y-2 text-sm">
        <legend className="font-medium">{t('autoThen')}</legend>
        <ol className="space-y-2">
          {draft.actions.map((a, index) => (
            <li key={index} className="space-y-1 rounded-lg border border-slate-200 p-2 dark:border-slate-800">
              <div className="flex items-center justify-between gap-2">
                <select className="field" aria-label={t('autoActionKind', { n: index + 1 })} value={a.type} onChange={(e) => setAction(index, blankAction(e.target.value as ActionType))}>
                  {actionTypes.map(([type, key]) => <option key={type} value={type}>{t(key)}</option>)}
                </select>
                {draft.actions.length > 1 && <button type="button" className="button-quiet" onClick={() => setDraft({ ...draft, actions: draft.actions.filter((_, i) => i !== index) })}>{t('remove')}</button>}
              </div>
              <ActionFields action={a} v={vocabulary} index={index} newTag={tagMadeOnSave(a) ? draft.newTag : undefined} onChange={(next) => setAction(index, next)} />
            </li>
          ))}
        </ol>
        {draft.actions.length < 5 && <button type="button" className="button-quiet" onClick={() => setDraft({ ...draft, actions: [...draft.actions, blankAction('add_tag')] })}>{t('autoAddAction')}</button>}
      </fieldset>

      {needsWordsOrHours && <p className="text-sm text-amber-800 dark:text-amber-300" role="status">{t('autoNeedsWordsOrHours')}</p>}
      <p className={quiet}>{t('autoMessageLimits')}</p>
      <p className={quiet}>{t('autoNoChains')}</p>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      <div className="flex gap-2">
        <button className="button" disabled={pending || !complete}>{t('save')}</button>
        <button type="button" className="button-quiet" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </form>
  );
}
