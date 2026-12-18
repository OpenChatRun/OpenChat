/**
 * Automation rules (ADR-0040 step 1), for supervisors: the list in the order rules run, an on/off switch and ↑/↓ for
 * each, an editor in plain sentences ("When … if … then …"), and each rule's recent runs. Follow-up email rules stay on
 * the Email page until step 2.
 */
import type { AutomationAction, AutomationCondition, AutomationRule, AutomationRuleInput, Member } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, type MessageKey } from '../i18n';
import { VISITOR_LANGUAGES } from '../i18n/locales';
import { navigate } from '../routes';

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
];
const ACTION_TYPES: [ActionType, MessageKey][] = [
  ['set_team', 'autoActTeam'],
  ['assign', 'autoActAssign'],
  ['assign_automatically', 'autoActAssignAuto'],
  ['add_tag', 'autoActAddTag'],
  ['remove_tag', 'autoActRemoveTag'],
  ['add_note', 'autoActNote'],
  ['set_status', 'autoActStatus'],
];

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
    default:
      return true;
  }
};
const actionComplete = (a: AutomationAction) =>
  a.type === 'set_team' ? a.teamId !== '' : a.type === 'assign' ? a.memberId !== '' : a.type === 'add_tag' || a.type === 'remove_tag' ? a.tagId !== '' : a.type === 'add_note' ? a.content.trim() !== '' : true;

interface Draft {
  /** '' for a new rule. */
  id: string;
  name: string;
  trigger: Trigger;
  includeFirstMessage: boolean;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  /** The words of each words condition as typed, by its place in the list. */
  wordsText: Record<number, string>;
}

const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
const rulesKey = (workspaceId: string) => ['automation-rules', workspaceId];
const toggle = <T,>(list: readonly T[], value: T, on: boolean): T[] => (on ? [...list, value] : list.filter((v) => v !== value));

interface Names {
  website: (id: string) => string;
  team: (id: string) => string;
  member: (id: string) => string;
  tag: (id: string) => string;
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
  }
}

/** "When …, if … and …, then … and …". */
export function describeRule(rule: Pick<AutomationRule, 'trigger' | 'includeFirstMessage' | 'conditions' | 'actions'>, n: Names): string {
  const trigger = rule.trigger === 'conversation_started' ? t('autoWhenStarted') : rule.includeFirstMessage ? t('autoWhenMessageAny') : t('autoWhenMessage');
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
  const [editing, setEditing] = useState<Draft | null>(null);
  const [showingRuns, setShowingRuns] = useState<string | null>(null);
  const done = () => client.invalidateQueries({ queryKey: rulesKey(workspaceId) });

  const save = useMutation({
    mutationFn: (draft: Draft) => {
      const body: AutomationRuleInput = { name: draft.name.trim(), trigger: draft.trigger, includeFirstMessage: draft.includeFirstMessage, conditions: draft.conditions, actions: draft.actions };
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

  return (
    <div className="space-y-4">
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
                  <button type="button" className="button-quiet" aria-label={t('editNamed', { name: rule.name })} onClick={() => open({ id: rule.id, name: rule.name, trigger: rule.trigger, includeFirstMessage: rule.includeFirstMessage, conditions: rule.conditions, actions: rule.actions, wordsText: {} })}>{t('edit')}</button>
                  <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: rule.name })} disabled={remove.isPending} onClick={() => window.confirm(t('autoDeleteConfirm', { name: rule.name })) && remove.mutate(rule.id)}>{t('delete')}</button>
                </div>
              </div>
              {showingRuns === rule.id && <Runs workspaceId={workspaceId} ruleId={rule.id} />}
            </li>
          ))}
        </ol>
      )}
      {!editing && (
        <button type="button" className="button-quiet" disabled={list.length >= limit} onClick={() => open({ id: '', name: '', trigger: 'conversation_started', includeFirstMessage: false, conditions: [], actions: [blankAction('add_tag')], wordsText: {} })}>
          {t('autoNew')}
        </button>
      )}
      {list.length >= limit && <p className={quiet}>{t('autoLimit', { n: limit })}</p>}
      {editing && (
        <Editor
          draft={editing}
          setDraft={setEditing}
          websites={websites.data?.data ?? []}
          teams={teams.data?.data ?? []}
          members={memberList.filter((m) => m.status === 'active')}
          tags={tags.data?.data ?? []}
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

function Editor({
  draft,
  setDraft,
  websites,
  teams,
  members,
  tags,
  pending,
  error,
  onSave,
  onCancel,
}: {
  draft: Draft;
  setDraft: (draft: Draft) => void;
  websites: Named[];
  teams: Named[];
  members: Named[];
  tags: Named[];
  pending: boolean;
  error: unknown;
  onSave: () => void;
  onCancel: () => void;
}) {
  const setCondition = (index: number, c: AutomationCondition) => setDraft({ ...draft, conditions: draft.conditions.map((x, i) => (i === index ? c : x)) });
  const setAction = (index: number, a: AutomationAction) => setDraft({ ...draft, actions: draft.actions.map((x, i) => (i === index ? a : x)) });
  const conditionTypes = CONDITION_TYPES.filter(([type]) => type !== 'message_contains' || draft.trigger === 'customer_message');
  const complete = draft.name.trim() !== '' && draft.actions.length > 0 && draft.conditions.every(conditionComplete) && draft.actions.every(actionComplete);
  const select = (label: string, value: string, options: Named[], onChange: (id: string) => void) => (
    <select className="field" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('autoChoose')}</option>
      {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  );

  const conditionFields = (c: AutomationCondition, index: number) => {
    const label = t(CONDITION_TYPES.find(([type]) => type === c.type)![1]);
    switch (c.type) {
      case 'website':
        return <Checks legend={label} options={websites.map((w) => w.id)} chosen={c.websiteIds} label={(id) => websites.find((w) => w.id === id)?.name ?? id} onChange={(websiteIds) => setCondition(index, { ...c, websiteIds })} />;
      case 'channel':
        return <Checks legend={label} options={CHANNELS} chosen={c.channels} label={channelName} onChange={(channels) => setCondition(index, { ...c, channels })} />;
      case 'language':
        return <Checks legend={label} options={VISITOR_LANGUAGES.map(([code]) => code)} chosen={c.languages} label={languageName} onChange={(languages) => setCondition(index, { ...c, languages })} />;
      case 'team':
        return <Checks legend={label} options={teams.map((x) => x.id)} chosen={c.teamIds} label={(id) => teams.find((x) => x.id === id)?.name ?? id} onChange={(teamIds) => setCondition(index, { ...c, teamIds })} />;
      case 'status':
        return <Checks legend={label} options={STATUSES} chosen={c.statuses} label={statusName} onChange={(statuses) => setCondition(index, { ...c, statuses })} />;
      case 'assigned':
        return (
          <select className="field" aria-label={label} value={c.assigned ? 'yes' : 'no'} onChange={(e) => setCondition(index, { ...c, assigned: e.target.value === 'yes' })}>
            <option value="no">{t('autoDescUnassigned')}</option>
            <option value="yes">{t('autoDescAssigned')}</option>
          </select>
        );
      case 'tag':
        return (
          <div className="flex flex-wrap gap-2">
            <select className="field" aria-label={t('autoTagHasOrLacks')} value={c.has ? 'has' : 'lacks'} onChange={(e) => setCondition(index, { ...c, has: e.target.value === 'has' })}>
              <option value="has">{t('autoHas')}</option>
              <option value="lacks">{t('autoLacks')}</option>
            </select>
            {select(label, c.tagId, tags, (tagId) => setCondition(index, { ...c, tagId }))}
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
              value={draft.wordsText[index] ?? c.words.join(', ')}
              onChange={(e) => {
                const words = e.target.value.split(',').map((w) => w.trim()).filter(Boolean).slice(0, 20).map((w) => w.slice(0, 50));
                setDraft({ ...draft, wordsText: { ...draft.wordsText, [index]: e.target.value }, conditions: draft.conditions.map((x, i) => (i === index ? { ...c, words } : x)) });
              }}
            />
          </label>
        );
      case 'opening_hours':
        return (
          <select className="field" aria-label={label} value={c.inside ? 'inside' : 'outside'} onChange={(e) => setCondition(index, { ...c, inside: e.target.value === 'inside' })}>
            <option value="outside">{t('autoDescOutsideHours')}</option>
            <option value="inside">{t('autoDescInsideHours')}</option>
          </select>
        );
      case 'attribute':
        return (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <input className="field w-36" aria-label={t('autoAttributeKey')} placeholder={t('autoAttributeKey')} maxLength={40} value={c.key} onChange={(e) => setCondition(index, { ...c, key: e.target.value })} />
            <span>=</span>
            <input className="field w-36" aria-label={t('autoAttributeValue')} placeholder={t('autoAttributeValue')} maxLength={255} value={c.value} onChange={(e) => setCondition(index, { ...c, value: e.target.value })} />
          </div>
        );
    }
  };

  const actionFields = (a: AutomationAction, index: number) => {
    const label = t(ACTION_TYPES.find(([type]) => type === a.type)![1]);
    switch (a.type) {
      case 'set_team':
        return select(label, a.teamId, teams, (teamId) => setAction(index, { ...a, teamId }));
      case 'assign':
        return select(label, a.memberId, members, (memberId) => setAction(index, { ...a, memberId }));
      case 'assign_automatically':
        return <p className={quiet}>{t('autoAssignAutoHelp')}</p>;
      case 'add_tag':
      case 'remove_tag':
        return select(label, a.tagId, tags, (tagId) => setAction(index, { ...a, tagId }));
      case 'add_note':
        return <textarea className="field w-full" rows={2} aria-label={label} maxLength={2000} value={a.content} onChange={(e) => setAction(index, { ...a, content: e.target.value })} />;
      case 'set_status':
        return (
          <select className="field" aria-label={label} value={a.status} onChange={(e) => setAction(index, { ...a, status: e.target.value === 'resolved' ? 'resolved' : 'pending' })}>
            <option value="pending">{statusName('pending')}</option>
            <option value="resolved">{statusName('resolved')}</option>
          </select>
        );
    }
  };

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
            const trigger = e.target.value === 'customer_message' ? 'customer_message' : 'conversation_started';
            // Words are for messages only.
            setDraft({ ...draft, trigger, conditions: trigger === 'customer_message' ? draft.conditions : draft.conditions.filter((c) => c.type !== 'message_contains') });
          }}
        >
          <option value="conversation_started">{t('autoWhenStarted')}</option>
          <option value="customer_message">{t('autoWhenMessage')}</option>
        </select>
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
              {conditionFields(c, index)}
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
                  {ACTION_TYPES.map(([type, key]) => <option key={type} value={type}>{t(key)}</option>)}
                </select>
                {draft.actions.length > 1 && <button type="button" className="button-quiet" onClick={() => setDraft({ ...draft, actions: draft.actions.filter((_, i) => i !== index) })}>{t('remove')}</button>}
              </div>
              {actionFields(a, index)}
            </li>
          ))}
        </ol>
        {draft.actions.length < 5 && <button type="button" className="button-quiet" onClick={() => setDraft({ ...draft, actions: [...draft.actions, blankAction('add_tag')] })}>{t('autoAddAction')}</button>}
      </fieldset>

      <p className={quiet}>{t('autoNoChains')}</p>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      <div className="flex gap-2">
        <button className="button" disabled={pending || !complete}>{t('save')}</button>
        <button type="button" className="button-quiet" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </form>
  );
}
