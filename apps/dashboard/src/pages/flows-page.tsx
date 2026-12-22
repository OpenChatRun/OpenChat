/**
 * Chatbot flows (ADR-0042), for supervisors: the Flows tab of the Automations page. A flow is an outline of steps; a
 * question's buttons and a check's two ways each hold their own steps, indented under it, each collapsible, moved with
 * ↑ and ↓. Beside it, Try it plays the flow as a visitor would see it, writing nothing. A rule's "Start a flow" starts
 * one in a conversation.
 */
import type { AutomationAction, AutomationCondition, Flow, FlowStats, FlowStep } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, tn, type MessageKey } from '../i18n';
import { navigate } from '../routes';
import { ActionFields, ConditionFields, flowsKey, type Vocabulary } from './automations-page';

type StepType = FlowStep['type'];
type Parent = FlowStep['parent'];
type Question = Extract<FlowStep, { type: 'question' }>;

const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
const MAX_STEPS = 50;
const MAX_DEPTH = 6;

const STEP_TYPES: [StepType, MessageKey][] = [
  ['message', 'flowStepMessage'],
  ['question', 'flowStepQuestion'],
  ['ask', 'flowStepAsk'],
  ['check', 'flowStepCheck'],
  ['do', 'flowStepDo'],
  ['handover', 'flowStepHandover'],
];
const stepName = (type: StepType) => t(STEP_TYPES.find(([value]) => value === type)![1]);
/** The conditions a check can use: not the words of a message, nor a response-time clock. */
const CHECK_CONDITIONS: [AutomationCondition['type'], MessageKey][] = [
  ['opening_hours', 'autoCondHours'],
  ['website', 'autoCondWebsite'],
  ['language', 'autoCondLanguage'],
  ['attribute', 'autoCondAttribute'],
  ['tag', 'autoCondTag'],
  ['team', 'autoCondTeam'],
  ['assigned', 'autoCondAssigned'],
];
/** The actions a Do step can use: it changes the conversation, and the flow speaks with its Message steps. */
const DO_ACTIONS: [AutomationAction['type'], MessageKey][] = [
  ['add_tag', 'autoActAddTag'],
  ['remove_tag', 'autoActRemoveTag'],
  ['set_team', 'autoActTeam'],
  ['assign', 'autoActAssign'],
  ['assign_automatically', 'autoActAssignAuto'],
  ['add_note', 'autoActNote'],
  ['set_status', 'autoActStatus'],
];
const FIELDS = [
  ['email', 'flowAskEmail'],
  ['phone', 'flowAskPhone'],
  ['name', 'flowAskName'],
  ['attribute', 'flowAskAttribute'],
] as const;
const HANDOVERS = [
  ['team', 'flowHandoverTeam'],
  ['assistant', 'flowHandoverAssistant'],
  ['resolve', 'flowHandoverResolve'],
] as const;

const newId = () => (crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);

const blankCondition = (type: AutomationCondition['type']): AutomationCondition => {
  switch (type) {
    case 'website':
      return { type, websiteIds: [] };
    case 'language':
      return { type, languages: [] };
    case 'team':
      return { type, teamIds: [] };
    case 'tag':
      return { type, tagId: '', has: true };
    case 'attribute':
      return { type, key: '', value: '' };
    case 'assigned':
      return { type, assigned: false };
    default:
      return { type: 'opening_hours', inside: false };
  }
};
const blankAction = (type: AutomationAction['type']): AutomationAction => {
  switch (type) {
    case 'set_team':
      return { type, teamId: '' };
    case 'assign':
      return { type, memberId: '' };
    case 'remove_tag':
      return { type, tagId: '' };
    case 'add_note':
      return { type, content: '' };
    case 'set_status':
      return { type, status: 'pending' };
    case 'assign_automatically':
      return { type };
    default:
      return { type: 'add_tag', tagId: '' };
  }
};
function blankStep(type: StepType, parent: Parent): FlowStep {
  const id = newId();
  switch (type) {
    case 'message':
      return { id, parent, type, content: '' };
    case 'question':
      return { id, parent, type, content: '', choices: [{ id: newId(), label: '' }, { id: newId(), label: '' }] };
    case 'ask':
      return { id, parent, type, content: '', field: 'email' };
    case 'check':
      return { id, parent, type, conditions: [blankCondition('opening_hours')] };
    case 'do':
      return { id, parent, type, actions: [blankAction('add_tag')] };
    case 'handover':
      return { id, parent, type, to: 'team' };
  }
}

// ---------- The tree ----------

const sameParent = (a: Parent, b: Parent) => (a === null ? b === null : b !== null && a.stepId === b.stepId && a.branch === b.branch);
export const branchSteps = (steps: readonly FlowStep[], parent: Parent) => steps.filter((s) => sameParent(s.parent, parent));
const branchesOf = (step: FlowStep): string[] => (step.type === 'question' ? [...step.choices.map((c) => c.id), 'other'] : step.type === 'check' ? ['yes', 'no'] : []);
const depthOf = (steps: readonly FlowStep[], parent: Parent): number => {
  let depth = 0;
  let at = parent;
  while (at) {
    depth++;
    const stepId: string = at.stepId;
    at = steps.find((s) => s.id === stepId)?.parent ?? null;
  }
  return depth;
};
/** A step and everything under it. */
const subtree = (steps: readonly FlowStep[], id: string): Set<string> => {
  const ids = new Set([id]);
  for (const step of steps) if (step.parent && ids.has(step.parent.stepId)) ids.add(step.id);
  return ids;
};
/** The step after this one: the next in its branch, or else the one after its parent's. */
export function stepAfter(steps: readonly FlowStep[], id: string): string | null {
  const step = steps.find((s) => s.id === id);
  if (!step) return null;
  const siblings = branchSteps(steps, step.parent);
  const next = siblings[siblings.indexOf(step) + 1];
  if (next) return next.id;
  return step.parent ? stepAfter(steps, step.parent.stepId) : null;
}
export const enterBranch = (steps: readonly FlowStep[], id: string, branch: string): string | null => branchSteps(steps, { stepId: id, branch })[0]?.id ?? stepAfter(steps, id);

/**
 * A new list with `step` put last in its branch. Each step stays after its parent: the new one goes after everything
 * under its parent, which includes the branch's steps so far, or last at the top.
 */
function insertStep(steps: readonly FlowStep[], step: FlowStep): FlowStep[] {
  if (!step.parent) return [...steps, step];
  const tree = subtree(steps, step.parent.stepId);
  let at = -1;
  steps.forEach((s, i) => {
    if (tree.has(s.id)) at = i;
  });
  return [...steps.slice(0, at + 1), step, ...steps.slice(at + 1)];
}

/** Swaps a step with its neighbour in its branch, keeping each subtree together. */
function moveStep(steps: readonly FlowStep[], id: string, by: -1 | 1): FlowStep[] {
  const step = steps.find((s) => s.id === id)!;
  const siblings = branchSteps(steps, step.parent);
  const index = siblings.indexOf(step);
  const other = siblings[index + by];
  if (!other) return [...steps];
  const [first, second] = by === -1 ? [other, step] : [step, other];
  const firstTree = subtree(steps, first.id);
  const secondTree = subtree(steps, second.id);
  const start = steps.findIndex((s) => firstTree.has(s.id) || secondTree.has(s.id));
  const block = steps.filter((s) => firstTree.has(s.id) || secondTree.has(s.id));
  const rest = steps.filter((s) => !firstTree.has(s.id) && !secondTree.has(s.id));
  const reordered = [...block.filter((s) => secondTree.has(s.id)), ...block.filter((s) => firstTree.has(s.id))];
  return [...rest.slice(0, start), ...reordered, ...rest.slice(start)];
}

/** What the server refuses, checked here first so that Save is off until the flow is whole. */
function stepComplete(step: FlowStep): boolean {
  switch (step.type) {
    case 'message':
      return step.savedReplyId !== undefined ? step.savedReplyId !== '' : (step.content ?? '').trim() !== '';
    case 'question':
      return step.content.trim() !== '' && step.choices.length >= 2 && step.choices.every((c) => c.label.trim() !== '');
    case 'ask':
      return step.content.trim() !== '' && (step.field !== 'attribute' || (step.attribute ?? '').trim() !== '');
    case 'check':
      return step.conditions.length > 0 && step.conditions.every((c) => (c.type === 'website' ? c.websiteIds.length > 0 : c.type === 'language' ? c.languages.length > 0 : c.type === 'team' ? c.teamIds.length > 0 : c.type === 'tag' ? c.tagId !== '' : c.type === 'attribute' ? c.key.trim() !== '' : true));
    case 'do':
      return step.actions.length > 0 && step.actions.every((a) => (a.type === 'set_team' ? a.teamId !== '' : a.type === 'assign' ? a.memberId !== '' : a.type === 'add_tag' || a.type === 'remove_tag' ? a.tagId !== '' : a.type === 'add_note' ? a.content.trim() !== '' : true));
    case 'handover':
      return true;
  }
}
/** A hand-over ends its branch: nothing may follow it there. */
const endsBranch = (steps: readonly FlowStep[], parent: Parent) => branchSteps(steps, parent).some((s) => s.type === 'handover');

/** As saved: trimmed, and the words or the saved reply of a message, not both. */
const cleaned = (steps: FlowStep[]): FlowStep[] =>
  steps.map((s) => {
    switch (s.type) {
      case 'message':
        return s.savedReplyId !== undefined ? { id: s.id, parent: s.parent, type: s.type, savedReplyId: s.savedReplyId } : { id: s.id, parent: s.parent, type: s.type, content: (s.content ?? '').trim() };
      case 'question':
        return { ...s, content: s.content.trim(), choices: s.choices.map((c) => ({ id: c.id, label: c.label.trim() })) };
      case 'ask':
        return s.field === 'attribute' ? { ...s, content: s.content.trim(), attribute: (s.attribute ?? '').trim() } : { id: s.id, parent: s.parent, type: s.type, content: s.content.trim(), field: s.field };
      default:
        return s;
    }
  });

// ---------- The page ----------

interface Draft {
  /** '' for a new flow. */
  id: string;
  name: string;
  enabled: boolean;
  steps: FlowStep[];
}

/**
 * Ready-made flows (ADR-0042 step 2). Each opens the editor filled in, in the dashboard's language, to read and change
 * before saving, as ready-made rules do.
 */
const messageStep = (content: string, parent: Parent = null): FlowStep => ({ id: newId(), parent, type: 'message', content });
const askStep = (field: 'email' | 'phone' | 'name', content: string, parent: Parent = null): FlowStep => ({ id: newId(), parent, type: 'ask', field, content });
/** An answer kept on the contact under a name of its own, where the team sees it. */
const askFor = (attribute: string, content: string, parent: Parent = null): FlowStep => ({ id: newId(), parent, type: 'ask', field: 'attribute', attribute, content });
const handover = (parent: Parent = null): FlowStep => ({ id: newId(), parent, type: 'handover', to: 'team' });
/** Puts the conversation in the team of that name. With other teams only, the supervisor chooses; with none, there is no step. */
function teamStep(teams: readonly { id: string; name: string }[], name: string, parent: Parent = null): FlowStep[] {
  if (teams.length === 0) return [];
  const teamId = teams.find((team) => team.name.trim().toLowerCase() === name.toLowerCase())?.id ?? '';
  return [{ id: newId(), parent, type: 'do', actions: [{ type: 'set_team', teamId }] }];
}
function questionWith(content: string, answers: [string, (parent: Parent) => FlowStep[]][]): FlowStep[] {
  const id = newId();
  const choices = answers.map(([label]) => ({ id: newId(), label }));
  return [{ id, parent: null, type: 'question', content, choices }, ...answers.flatMap(([, steps], index) => steps({ stepId: id, branch: choices[index]!.id }))];
}
const FLOW_STARTERS: { label: MessageKey; help: MessageKey; steps: (teams: readonly { id: string; name: string }[]) => FlowStep[] }[] = [
  {
    label: 'flowAway',
    help: 'flowAwayHelp',
    steps: () => {
      const closed: FlowStep = { id: newId(), parent: null, type: 'check', conditions: [{ type: 'opening_hours', inside: false }] };
      const yes = { stepId: closed.id, branch: 'yes' };
      return [closed, messageStep(t('flowStarterDetailsIntro'), yes), askStep('email', t('flowStarterDetailsEmail'), yes), askFor(t('flowAwayTopicName'), t('flowAwayTopic'), yes), messageStep(t('flowStarterDetailsThanks'), yes), handover()];
    },
  },
  {
    label: 'flowTeam',
    help: 'flowTeamHelp',
    steps: (teams) => [
      ...questionWith(t('flowStarterWelcomeQuestion'), [
        [t('flowStarterSales'), (at) => [...teamStep(teams, t('flowStarterSales'), at), messageStep(t('flowStarterSalesReply'), at)]],
        [t('flowStarterSupport'), (at) => [...teamStep(teams, t('flowStarterSupport'), at), messageStep(t('flowStarterSupportReply'), at)]],
        [t('flowStarterElse'), (at) => [messageStep(t('flowStarterElseReply'), at)]],
      ]),
    ],
  },
  {
    label: 'flowFaq',
    help: 'flowFaqHelp',
    steps: () => questionWith(t('flowFaqQuestion'), (['flowFaqDelivery', 'flowFaqReturns', 'flowFaqPayment'] as const).map((topic) => [t(topic), (at) => [messageStep(t('flowFaqWrite', { topic: t(topic) }), at)]])),
  },
  {
    label: 'flowBuy',
    help: 'flowBuyHelp',
    steps: (teams) => [askFor(t('flowBuyNeedName'), t('flowBuyNeed')), askFor(t('flowBuyBudgetName'), t('flowBuyBudget')), ...teamStep(teams, t('flowStarterSales')), messageStep(t('flowStarterSalesReply')), handover()],
  },
  {
    label: 'flowOrder',
    help: 'flowOrderHelp',
    steps: () => [askFor(t('flowOrderName'), t('flowOrderAsk')), messageStep(t('flowOrderThanks')), handover()],
  },
  {
    label: 'flowCall',
    help: 'flowCallHelp',
    steps: () => [askFor(t('flowCallTimeName'), t('flowCallTime')), askStep('phone', t('flowCallPhone')), messageStep(t('flowCallThanks')), handover()],
  },
];

export function FlowsPanel({ workspaceId, vocabulary }: { workspaceId: string; vocabulary: Omit<Vocabulary, 'flows'> }) {
  const client = useQueryClient();
  const flows = useQuery({ queryKey: flowsKey(workspaceId), queryFn: () => api.listFlows(workspaceId) });
  const [editing, setEditing] = useState<Draft | null>(null);
  const [showingRuns, setShowingRuns] = useState<string | null>(null);
  const [showingStats, setShowingStats] = useState<string | null>(null);
  const done = () => client.invalidateQueries({ queryKey: flowsKey(workspaceId) });
  const save = useMutation({
    mutationFn: (draft: Draft) => {
      const body = { name: draft.name.trim(), enabled: draft.enabled, steps: cleaned(draft.steps) };
      return draft.id ? api.updateFlow(workspaceId, draft.id, body) : api.createFlow(workspaceId, body);
    },
    onSuccess: () => setEditing(null),
    onSettled: done,
  });
  const switchFlow = useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.updateFlow(workspaceId, id, { enabled }), onSettled: done });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteFlow(workspaceId, id), onSettled: done });
  const list = flows.data?.data ?? [];
  const limit = flows.data?.limit ?? 50;
  const open = (draft: Draft) => {
    save.reset();
    setEditing(draft);
  };
  const error = flows.error ?? switchFlow.error ?? remove.error;

  return (
    <div className="space-y-4">
      <p className={quiet}>{t('flowIntro')}</p>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      {flows.isPending && <p className="text-sm" role="status">{t('loading')}</p>}
      {flows.data && list.length === 0 && !editing && <p className="card text-sm text-slate-600 dark:text-slate-400">{t('flowNone')}</p>}
      {list.length > 0 && (
        <ul className="card divide-y divide-slate-200 dark:divide-slate-800" aria-label={t('flowListLabel')}>
          {list.map((flow) => (
            <li key={flow.id} className="space-y-2 py-3">
              <div className="flex flex-wrap items-start gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" role="switch" checked={flow.enabled} disabled={switchFlow.isPending} aria-label={t('autoOnNamed', { name: flow.name })} onChange={(e) => switchFlow.mutate({ id: flow.id, enabled: e.target.checked })} />
                </label>
                <div className="min-w-0 flex-1 basis-48">
                  <div className="text-sm font-medium">{flow.name}</div>
                  <p className={quiet}>{tn('flowSummary', flow.steps.length, { first: firstWords(flow) })}</p>
                </div>
                <div className="flex flex-wrap gap-1">
                  <button type="button" className="button-quiet" aria-expanded={showingStats === flow.id} aria-label={t('flowStatsNamed', { name: flow.name })} onClick={() => setShowingStats(showingStats === flow.id ? null : flow.id)}>{t('flowStats')}</button>
                  <button type="button" className="button-quiet" aria-expanded={showingRuns === flow.id} aria-label={t('autoRunsNamed', { name: flow.name })} onClick={() => setShowingRuns(showingRuns === flow.id ? null : flow.id)}>{t('autoRuns')}</button>
                  <button type="button" className="button-quiet" aria-label={t('editNamed', { name: flow.name })} onClick={() => open({ id: flow.id, name: flow.name, enabled: flow.enabled, steps: flow.steps })}>{t('edit')}</button>
                  <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: flow.name })} disabled={remove.isPending} onClick={() => window.confirm(t('flowDeleteConfirm', { name: flow.name })) && remove.mutate(flow.id)}>{t('delete')}</button>
                </div>
              </div>
              {showingStats === flow.id && <Stats workspaceId={workspaceId} flow={flow} />}
              {showingRuns === flow.id && <Runs workspaceId={workspaceId} flowId={flow.id} />}
            </li>
          ))}
        </ul>
      )}
      {!editing && (
        <div className="space-y-2">
          <button type="button" className="button-quiet" disabled={list.length >= limit} onClick={() => open({ id: '', name: '', enabled: true, steps: [blankStep('question', null)] })}>
            {t('flowNew')}
          </button>
          <section className="space-y-3 pt-2" aria-labelledby="flow-starters">
            <h2 id="flow-starters" className="font-semibold">{t('flowStarters')}</h2>
            <p className={quiet}>{t('flowStartersHelp')}</p>
            <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {FLOW_STARTERS.map((starter) => (
                <li key={starter.label} className="card flex flex-col items-start gap-2">
                  <h3 className="text-sm font-medium">{t(starter.label)}</h3>
                  <p className={`${quiet} flex-1`}>{t(starter.help)}</p>
                  <button type="button" className="button-quiet" aria-label={t('flowUseNamed', { name: t(starter.label) })} disabled={list.length >= limit} onClick={() => open({ id: '', name: t(starter.label), enabled: false, steps: starter.steps(vocabulary.teams) })}>
                    {t('improveUse')}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
      {list.length >= limit && <p className={quiet}>{t('flowLimit', { n: limit })}</p>}
      {editing && <Editor draft={editing} setDraft={setEditing} v={{ ...vocabulary, flows: [] }} pending={save.isPending} error={save.error} onSave={() => save.mutate(editing)} onCancel={() => setEditing(null)} />}
    </div>
  );
}

const firstWords = (flow: Flow) => {
  const first = branchSteps(flow.steps, null)[0];
  const text = first && 'content' in first ? (first.content ?? '') : '';
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

const RUN_STATES: Record<FlowStep['type'] | string, MessageKey> = {
  running: 'flowRunRunning',
  waiting: 'flowRunWaiting',
  handed_over: 'flowRunHandedOver',
  ended: 'flowRunEnded',
  taken_over: 'flowRunTakenOver',
  timed_out: 'flowRunTimedOut',
  failed: 'flowRunFailed',
};

/** A flow's numbers (ADR-0042 step 2): how its runs ended, and how many reached each step and chose each button. */
function Stats({ workspaceId, flow }: { workspaceId: string; flow: Flow }) {
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const stats = useQuery({ queryKey: ['flow-stats', workspaceId, flow.id, days], queryFn: () => api.getFlowStats(workspaceId, flow.id, days) });
  const period = (
    <label className="flex items-center gap-2 text-sm">
      {t('flowStatsPeriod')}
      <select className="field w-auto" value={days} onChange={(e) => setDays(e.target.value as typeof days)}>
        {(['7', '30', '90'] as const).map((n) => <option key={n} value={n}>{t('flowStatsDays', { n })}</option>)}
      </select>
    </label>
  );
  if (stats.error) return <p className="error" role="alert">{errorMessage(stats.error)}</p>;
  if (!stats.data) return <p className="text-sm" role="status">{t('loading')}</p>;
  const data: FlowStats = stats.data;
  if (data.started === 0) return <div className="space-y-2">{period}<p className={quiet}>{t('flowStatsNone')}</p></div>;
  const byStep = new Map(data.steps.map((s) => [s.stepId, s]));
  const outcomes: [MessageKey, number][] = [
    ['flowStatsRunning', data.running],
    ['flowStatsTeam', data.outcomes.team],
    ['flowStatsAssistant', data.outcomes.assistant],
    ['flowStatsResolved', data.outcomes.resolved],
    ['flowStatsTakenOver', data.outcomes.takenOver],
    ['flowStatsTimedOut', data.outcomes.timedOut],
    ['flowStatsFailed', data.outcomes.failed],
  ];
  const outline = (parent: Parent): FlowStep[] => branchSteps(flow.steps, parent).flatMap((step) => [step, ...branchesOfStep(step).flatMap((branch) => outline({ stepId: step.id, branch }))]);
  const depthIn = (step: FlowStep) => {
    let depth = 0;
    let at = step.parent;
    while (at) {
      depth++;
      const id: string = at.stepId;
      at = flow.steps.find((s) => s.id === id)?.parent ?? null;
    }
    return depth;
  };
  return (
    <div className="space-y-3 text-sm">
      {period}
      <p>{t('flowStatsStarted', { n: data.started })}</p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1">
        {outcomes.filter(([, n]) => n > 0).map(([key, n]) => <li key={key}>{t(key, { n })}</li>)}
      </ul>
      <ol className="space-y-1" aria-label={t('flowSteps')}>
        {outline(null).map((step) => {
          const counted = byStep.get(step.id);
          const words = 'content' in step && step.content ? step.content : '';
          return (
            <li key={step.id} style={{ paddingInlineStart: `${depthIn(step) * 1.25}rem` }}>
              <span className="font-medium">{stepName(step.type)}</span>
              {words && <span className={quiet}> · {words.length > 50 ? `${words.slice(0, 50)}…` : words}</span>}
              <span> · {t('flowStatsReached', { n: counted?.reached ?? 0 })}</span>
              {step.type === 'question' && (
                <ul className={`${quiet} ms-4`}>
                  {[...step.choices.map((c) => ({ id: c.id, label: c.label })), { id: 'other', label: t('flowWhenOther') }].map((choice) => (
                    <li key={choice.id}>{t('flowStatsChosen', { label: choice.label, n: counted?.choices.find((c) => c.choiceId === choice.id)?.chosen ?? 0 })}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
const branchesOfStep = (step: FlowStep): string[] => (step.type === 'question' ? [...step.choices.map((c) => c.id), 'other'] : step.type === 'check' ? ['yes', 'no'] : []);

function Runs({ workspaceId, flowId }: { workspaceId: string; flowId: string }) {
  const runs = useQuery({ queryKey: ['flow-runs', workspaceId, flowId], queryFn: () => api.listFlowRuns(workspaceId, flowId) });
  if (runs.error) return <p className="error" role="alert">{errorMessage(runs.error)}</p>;
  if (!runs.data) return <p className="text-sm" role="status">{t('loading')}</p>;
  if (runs.data.data.length === 0) return <p className={quiet}>{t('flowRunsNone')}</p>;
  return (
    <ul className="space-y-1 text-sm">
      {runs.data.data.map((run) => (
        <li key={`${run.conversationId}-${run.startedAt}`} className="flex flex-wrap gap-x-2">
          <time className={quiet} dateTime={run.startedAt}>{when(run.startedAt)}</time>
          <span>{RUN_STATES[run.state] ? t(RUN_STATES[run.state]!) : run.state}</span>
          <button type="button" className="text-sm underline" onClick={() => navigate({ section: 'inbox', adminPage: null, conversationId: run.conversationId })}>{t('autoRunOpen')}</button>
        </li>
      ))}
    </ul>
  );
}

function Editor({ draft, setDraft, v, pending, error, onSave, onCancel }: { draft: Draft; setDraft: (draft: Draft) => void; v: Vocabulary; pending: boolean; error: unknown; onSave: () => void; onCancel: () => void }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [wordsText, setWordsText] = useState<Record<string, string>>({});
  const steps = draft.steps;
  const setSteps = (next: FlowStep[]) => setDraft({ ...draft, steps: next });
  const setStep = (step: FlowStep) => setSteps(steps.map((s) => (s.id === step.id ? step : s)));
  const removeStep = (id: string) => {
    const gone = subtree(steps, id);
    setSteps(steps.filter((s) => !gone.has(s.id)));
  };
  const complete = draft.name.trim() !== '' && steps.length > 0 && steps.length <= MAX_STEPS && steps.every(stepComplete);

  const addStep = (parent: Parent) => (
    <select
      className="field text-sm"
      aria-label={t('flowAddStep')}
      value=""
      disabled={steps.length >= MAX_STEPS}
      onChange={(e) => {
        const type = STEP_TYPES.find(([value]) => value === e.target.value)?.[0];
        if (type) setSteps(insertStep(steps, blankStep(type, parent)));
      }}
    >
      <option value="">{t('flowAddStep')}</option>
      {STEP_TYPES.filter(([type]) => depthOf(steps, parent) < MAX_DEPTH || (type !== 'question' && type !== 'check')).map(([type, key]) => <option key={type} value={type}>{t(key)}</option>)}
    </select>
  );

  const branch = (parent: Parent, label: string | null) => {
    const list = branchSteps(steps, parent);
    return (
      <div role="group" aria-label={label ?? t('flowSteps')} className={parent ? 'space-y-2 border-s-2 border-slate-200 ps-3 dark:border-slate-700' : 'space-y-2'}>
        {label && <p className="text-xs font-medium text-slate-700 dark:text-slate-300">{label}</p>}
        {list.length === 0 && parent && <p className={quiet}>{t('flowBranchEmpty')}</p>}
        <ol className="space-y-2">
          {list.map((step, index) => (
            <li key={step.id}>{row(step, index, list.length)}</li>
          ))}
        </ol>
        {!endsBranch(steps, parent) && addStep(parent)}
      </div>
    );
  };

  const row = (step: FlowStep, index: number, count: number) => {
    const branches = branchesOf(step);
    const isCollapsed = collapsed.has(step.id);
    return (
      <div className="space-y-2 rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          {branches.length > 0 && (
            <button type="button" className="button-quiet" aria-expanded={!isCollapsed} aria-label={t(isCollapsed ? 'flowExpand' : 'flowCollapse', { step: stepName(step.type) })} onClick={() => setCollapsed((c) => { const next = new Set(c); if (next.has(step.id)) next.delete(step.id); else next.add(step.id); return next; })}>
              {isCollapsed ? '▸' : '▾'}
            </button>
          )}
          <span className="font-medium">{stepName(step.type)}</span>
          <span className="flex-1" />
          <button type="button" className="button-quiet" aria-label={t('flowMoveUp', { step: stepName(step.type) })} disabled={index === 0} onClick={() => setSteps(moveStep(steps, step.id, -1))}>↑</button>
          <button type="button" className="button-quiet" aria-label={t('flowMoveDown', { step: stepName(step.type) })} disabled={index === count - 1 || step.type === 'handover'} onClick={() => setSteps(moveStep(steps, step.id, 1))}>↓</button>
          <button type="button" className="button-quiet" aria-label={t('flowRemoveStep', { step: stepName(step.type) })} onClick={() => removeStep(step.id)}>{t('remove')}</button>
        </div>
        {fields(step)}
        {!isCollapsed && step.type === 'question' && (
          <div className="space-y-3">
            {step.choices.map((choice) => <div key={choice.id}>{branch({ stepId: step.id, branch: choice.id }, t('flowWhenChosen', { label: choice.label || '…' }))}</div>)}
            {branch({ stepId: step.id, branch: 'other' }, t('flowWhenOther'))}
          </div>
        )}
        {!isCollapsed && step.type === 'check' && (
          <div className="space-y-3">
            {branch({ stepId: step.id, branch: 'yes' }, t('flowWhenYes'))}
            {branch({ stepId: step.id, branch: 'no' }, t('flowWhenNo'))}
          </div>
        )}
      </div>
    );
  };

  const text = (step: { id: string; content?: string | undefined }, label: MessageKey, onChange: (content: string) => void) => (
    <textarea className="field w-full" rows={2} maxLength={1000} aria-label={t(label)} placeholder={t(label)} value={step.content ?? ''} onChange={(e) => onChange(e.target.value)} />
  );

  const fields = (step: FlowStep) => {
    switch (step.type) {
      case 'message': {
        const saved = step.savedReplyId !== undefined;
        return (
          <div className="space-y-2">
            <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
              <legend className="sr-only">{stepName('message')}</legend>
              <label className="flex items-center gap-1.5">
                <input type="radio" name={`m-${step.id}`} checked={!saved} onChange={() => setStep({ id: step.id, parent: step.parent, type: 'message', content: '' })} />
                {t('autoMessageWrite')}
              </label>
              <label className="flex items-center gap-1.5">
                <input type="radio" name={`m-${step.id}`} checked={saved} onChange={() => setStep({ id: step.id, parent: step.parent, type: 'message', savedReplyId: '' })} />
                {t('autoMessageSaved')}
              </label>
            </fieldset>
            {saved ? (
              <select className="field" aria-label={t('autoSavedReply')} value={step.savedReplyId} onChange={(e) => setStep({ ...step, savedReplyId: e.target.value })}>
                <option value="">{t('autoChoose')}</option>
                {v.savedReplies.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}
              </select>
            ) : (
              text(step, 'autoMessageText', (content) => setStep({ ...step, content }))
            )}
          </div>
        );
      }
      case 'question':
        return (
          <div className="space-y-2">
            {text(step, 'flowQuestionText', (content) => setStep({ ...step, content }))}
            <ul className="flex flex-wrap gap-2" aria-label={t('flowButtons')}>
              {step.choices.map((choice, i) => (
                <li key={choice.id} className="flex items-center gap-1">
                  <input className="field w-36" maxLength={40} aria-label={t('flowButtonLabel', { n: i + 1 })} placeholder={t('flowButtonLabel', { n: i + 1 })} value={choice.label} onChange={(e) => setStep({ ...step, choices: step.choices.map((c) => (c.id === choice.id ? { ...c, label: e.target.value } : c)) })} />
                  {step.choices.length > 2 && (
                    <button type="button" className="button-quiet" aria-label={t('flowRemoveButton', { n: i + 1 })} onClick={() => { const gone = new Set(steps.filter((s) => s.parent?.stepId === step.id && s.parent.branch === choice.id).flatMap((s) => [...subtree(steps, s.id)])); setSteps(steps.filter((s) => !gone.has(s.id)).map((s) => (s.id === step.id ? { ...step, choices: step.choices.filter((c) => c.id !== choice.id) } : s))); }}>×</button>
                  )}
                </li>
              ))}
            </ul>
            {step.choices.length < 10 && <button type="button" className="button-quiet" onClick={() => setStep({ ...step, choices: [...step.choices, { id: newId(), label: '' }] })}>{t('flowAddButton')}</button>}
            <p className={quiet}>{t('flowQuestionHelp')}</p>
          </div>
        );
      case 'ask':
        return (
          <div className="space-y-2">
            {text(step, 'flowAskText', (content) => setStep({ ...step, content }))}
            <div className="flex flex-wrap items-center gap-2">
              <select className="field" aria-label={t('flowAskWhat')} value={step.field} onChange={(e) => { const field = FIELDS.find(([value]) => value === e.target.value)?.[0] ?? 'email'; setStep(field === 'attribute' ? { ...step, field, attribute: step.attribute ?? '' } : { id: step.id, parent: step.parent, type: 'ask', content: step.content, field }); }}>
                {FIELDS.map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}
              </select>
              {step.field === 'attribute' && <input className="field w-40" maxLength={40} aria-label={t('autoAttributeKey')} placeholder={t('autoAttributeKey')} value={step.attribute ?? ''} onChange={(e) => setStep({ ...step, attribute: e.target.value })} />}
            </div>
            <p className={quiet}>{t('flowAskHelp')}</p>
          </div>
        );
      case 'check':
        return (
          <div className="space-y-2">
            <p className={quiet}>{t('flowCheckHelp')}</p>
            <ul className="space-y-2">
              {step.conditions.map((c, i) => (
                <li key={i} className="space-y-1 rounded border border-slate-200 p-2 dark:border-slate-800">
                  <div className="flex items-center justify-between gap-2">
                    <select className="field" aria-label={t('flowConditionKind', { n: i + 1 })} value={c.type} onChange={(e) => setStep({ ...step, conditions: step.conditions.map((x, j) => (j === i ? blankCondition(e.target.value as AutomationCondition['type']) : x)) })}>
                      {CHECK_CONDITIONS.map(([type, key]) => <option key={type} value={type}>{t(key)}</option>)}
                    </select>
                    {step.conditions.length > 1 && <button type="button" className="button-quiet" onClick={() => setStep({ ...step, conditions: step.conditions.filter((_, j) => j !== i) })}>{t('remove')}</button>}
                  </div>
                  <ConditionFields condition={c} v={v} wordsText={wordsText[`${step.id}:${i}`]} onChange={(next) => setStep({ ...step, conditions: step.conditions.map((x, j) => (j === i ? next : x)) })} onWordsText={(value, next) => { setWordsText({ ...wordsText, [`${step.id}:${i}`]: value }); setStep({ ...step, conditions: step.conditions.map((x, j) => (j === i ? next : x)) }); }} />
                </li>
              ))}
            </ul>
            {step.conditions.length < 20 && <button type="button" className="button-quiet" onClick={() => setStep({ ...step, conditions: [...step.conditions, blankCondition('opening_hours')] })}>{t('autoAddCondition')}</button>}
          </div>
        );
      case 'do':
        return (
          <div className="space-y-2">
            <ol className="space-y-2">
              {step.actions.map((a, i) => (
                <li key={i} className="space-y-1 rounded border border-slate-200 p-2 dark:border-slate-800">
                  <div className="flex items-center justify-between gap-2">
                    <select className="field" aria-label={t('autoActionKind', { n: i + 1 })} value={a.type} onChange={(e) => setStep({ ...step, actions: step.actions.map((x, j) => (j === i ? blankAction(e.target.value as AutomationAction['type']) : x)) })}>
                      {DO_ACTIONS.map(([type, key]) => <option key={type} value={type}>{t(key)}</option>)}
                    </select>
                    {step.actions.length > 1 && <button type="button" className="button-quiet" onClick={() => setStep({ ...step, actions: step.actions.filter((_, j) => j !== i) })}>{t('remove')}</button>}
                  </div>
                  <ActionFields action={a} v={v} index={`${step.id}-${i}`} onChange={(next) => setStep({ ...step, actions: step.actions.map((x, j) => (j === i ? next : x)) })} />
                </li>
              ))}
            </ol>
            {step.actions.length < 5 && <button type="button" className="button-quiet" onClick={() => setStep({ ...step, actions: [...step.actions, blankAction('add_tag')] })}>{t('autoAddAction')}</button>}
          </div>
        );
      case 'handover':
        return (
          <select className="field" aria-label={t('flowHandoverTo')} value={step.to} onChange={(e) => setStep({ ...step, to: HANDOVERS.find(([value]) => value === e.target.value)?.[0] ?? 'team' })}>
            {HANDOVERS.map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}
          </select>
        );
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <form
        className="card space-y-4"
        aria-label={draft.id ? t('editNamed', { name: draft.name }) : t('flowNew')}
        onSubmit={(event) => {
          event.preventDefault();
          if (complete) onSave();
        }}
      >
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{t('flowName')}</span>
          <input className="field w-full" maxLength={100} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
        </label>
        <fieldset className="space-y-2 text-sm">
          <legend className="font-medium">{t('flowSteps')}</legend>
          {branch(null, null)}
          <p className={quiet}>{t('flowEndHelp')}</p>
        </fieldset>
        <p className={quiet}>{t('flowStartHelp')}</p>
        {steps.length >= MAX_STEPS && <p className={quiet}>{t('flowStepLimit', { n: MAX_STEPS })}</p>}
        {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
        <div className="flex gap-2">
          <button className="button" disabled={pending || !complete}>{t('save')}</button>
          <button type="button" className="button-quiet" onClick={onCancel}>{t('cancel')}</button>
        </div>
      </form>
      <TryIt steps={steps} v={v} />
    </div>
  );
}

// ---------- Try it ----------

interface Said {
  from: 'flow' | 'visitor' | 'note';
  text: string;
}

/** Where a pretend run is: waiting at a question or an Ask, at a check (the supervisor says which way), or ended. */
type Waiting = { kind: 'question'; step: Question; attempts: number } | { kind: 'ask'; stepId: string; attempts: number } | { kind: 'check'; stepId: string } | { kind: 'ended'; how: MessageKey } | null;

/** The flow as a visitor sees it, in a widget-shaped panel. Nothing is sent or written. */
function TryIt({ steps, v }: { steps: FlowStep[]; v: Vocabulary }) {
  const [said, setSaid] = useState<Said[]>([]);
  const [waiting, setWaiting] = useState<Waiting>(null);
  const [typed, setTyped] = useState('');

  /** Plays the steps from `id` until one waits or the flow ends. */
  const play = (from: string | null, before: Said[], attempts = 0) => {
    const out = [...before];
    let at = from;
    for (let guard = 0; guard < 60; guard++) {
      if (at === null) {
        setSaid([...out]);
        setWaiting({ kind: 'ended', how: 'flowTryEndTeam' });
        return;
      }
      const step = steps.find((s) => s.id === at);
      if (!step) break;
      switch (step.type) {
        case 'message': {
          const content = step.savedReplyId !== undefined ? (v.savedReplies.find((r) => r.id === step.savedReplyId)?.content ?? '') : (step.content ?? '');
          if (content.trim()) out.push({ from: 'flow', text: content });
          at = stepAfter(steps, step.id);
          break;
        }
        case 'question':
          out.push({ from: 'flow', text: step.content || '…' });
          setSaid(out);
          setWaiting({ kind: 'question', step, attempts });
          return;
        case 'ask':
          out.push({ from: 'flow', text: step.content || '…' });
          setSaid(out);
          setWaiting({ kind: 'ask', stepId: step.id, attempts });
          return;
        case 'check':
          setSaid(out);
          setWaiting({ kind: 'check', stepId: step.id });
          return;
        case 'do':
          out.push({ from: 'note', text: t('flowTryDid') });
          at = stepAfter(steps, step.id);
          break;
        case 'handover':
          setSaid(out);
          setWaiting({ kind: 'ended', how: step.to === 'assistant' ? 'flowTryEndAssistant' : step.to === 'resolve' ? 'flowTryEndResolve' : 'flowTryEndTeam' });
          return;
      }
    }
    setSaid(out);
    setWaiting(null);
  };
  const restart = () => play(branchSteps(steps, null)[0]?.id ?? null, []);
  const answer = (text: string, choiceId?: string) => {
    const next = [...said, { from: 'visitor' as const, text }];
    if (waiting?.kind === 'question') {
      const step = waiting.step;
      const choice = choiceId ?? step.choices.find((c) => c.label.trim().toLowerCase() === text.trim().toLowerCase())?.id;
      if (choice) play(enterBranch(steps, step.id, choice), next);
      else if (branchSteps(steps, { stepId: step.id, branch: 'other' }).length > 0) play(enterBranch(steps, step.id, 'other'), next);
      else if (waiting.attempts < 1) play(step.id, next, waiting.attempts + 1);
      else play(null, next);
    } else if (waiting?.kind === 'ask') {
      play(stepAfter(steps, waiting.stepId), next);
    }
  };

  return (
    <section className="card flex h-[32rem] flex-col gap-2" aria-label={t('flowTryIt')}>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium">{t('flowTryIt')}</h3>
        <button type="button" className="button-quiet" onClick={restart}>{said.length ? t('flowTryAgain') : t('flowTryStart')}</button>
      </div>
      <ol className="flex flex-1 flex-col gap-2 overflow-y-auto text-sm" aria-live="polite">
        {said.length === 0 && <li className={quiet}>{t('flowTryHelp')}</li>}
        {said.map((line, i) => (
          <li key={i} className={line.from === 'visitor' ? 'self-end rounded-2xl bg-brand-600 px-3 py-2 text-white' : line.from === 'note' ? `self-center ${quiet}` : 'self-start rounded-2xl bg-slate-100 px-3 py-2 dark:bg-slate-800'}>
            {line.text}
          </li>
        ))}
        {waiting?.kind === 'ended' && <li className={`self-center ${quiet}`}>{t(waiting.how)}</li>}
      </ol>
      {waiting?.kind === 'question' && (
        <div className="flex flex-wrap justify-end gap-1.5" role="group" aria-label={t('flowButtons')}>
          {waiting.step.choices.map((c) => <button key={c.id} type="button" className="rounded-full border border-brand-600 px-3 py-1 text-sm" onClick={() => answer(c.label || '…', c.id)}>{c.label || '…'}</button>)}
        </div>
      )}
      {waiting?.kind === 'check' && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('flowStepCheck')}>
          <button type="button" className="button-quiet" onClick={() => play(enterBranch(steps, waiting.stepId, 'yes'), said)}>{t('flowWhenYes')}</button>
          <button type="button" className="button-quiet" onClick={() => play(enterBranch(steps, waiting.stepId, 'no'), said)}>{t('flowWhenNo')}</button>
        </div>
      )}
      {(waiting?.kind === 'question' || waiting?.kind === 'ask') && (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!typed.trim()) return;
            answer(typed.trim());
            setTyped('');
          }}
        >
          <input className="field flex-1" aria-label={t('flowTryType')} placeholder={t('flowTryType')} value={typed} onChange={(e) => setTyped(e.target.value)} />
          <button className="button-quiet">{t('flowTrySend')}</button>
        </form>
      )}
    </section>
  );
}
