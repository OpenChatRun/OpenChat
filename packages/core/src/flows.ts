/**
 * Chatbot flows (ADR-0042): the list supervisors write, the checks on a flow's steps, and the walk through them that
 * services/api/src/flows.ts does. Steps are a flat list: each names its parent (a question's choice or `other`, a
 * check's `yes` or `no`) or none, and comes after it, so the steps make a tree with no loops by construction.
 */
import { FlowStepSchema } from '@openchat/api-contracts';
import {
  automationRuleRepository,
  flowRepository,
  MAX_FLOWS,
  type AutomationReferences,
  type Database,
  type FlowRow,
  type FlowRunRow,
  type WorkspaceContext,
} from '@openchat/database';
import { AppError, notFound, toIso } from '@openchat/shared';
import { requireCapability } from './workspaces';

export type FlowStep = ReturnType<typeof FlowStepSchema.parse>;

/** How deep steps nest: a question in a question, six times. */
export const FLOW_MAX_DEPTH = 6;
export const FLOW_MAX_STEPS = 50;

const StoredSteps = FlowStepSchema.array();

/** The steps of a stored version, or null if this server cannot read them. */
export function parseFlowSteps(json: string): FlowStep[] | null {
  try {
    const parsed = StoredSteps.safeParse((JSON.parse(json) as { steps?: unknown }).steps);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const refused = (detail: string) => new AppError(400, 'validation_failed', detail);

const branchesOf = (step: FlowStep): string[] => (step.type === 'question' ? [...step.choices.map((c) => c.id), 'other'] : step.type === 'check' ? ['yes', 'no'] : []);

/** What the API's schema cannot say alone: that the steps make one tree, and what each kind of step may hold. */
export function checkFlowSteps(steps: FlowStep[]): void {
  if (steps.length > FLOW_MAX_STEPS) throw refused(`A flow has at most ${FLOW_MAX_STEPS} steps`);
  const seen = new Map<string, { step: FlowStep; depth: number }>();
  const ended = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id)) throw refused(`The step ID ${step.id} is used twice`);
    let depth = 1;
    const key = step.parent ? `${step.parent.stepId}/${step.parent.branch}` : '';
    if (step.parent) {
      const parent = seen.get(step.parent.stepId);
      if (!parent) throw refused(`The step ${step.id} names a parent that is not an earlier step`);
      if (!branchesOf(parent.step).includes(step.parent.branch)) throw refused(`The step ${step.id} names a branch its parent does not have`);
      depth = parent.depth + 1;
      if (depth > FLOW_MAX_DEPTH) throw refused(`Steps nest at most ${FLOW_MAX_DEPTH} deep`);
    }
    if (ended.has(key)) throw refused(`Nothing can follow a hand-over in its branch: ${step.id}`);
    if (step.type === 'handover') ended.add(key);
    if (step.type === 'question') {
      const ids = step.choices.map((c) => c.id);
      if (new Set(ids).size !== ids.length || ids.includes('other')) throw refused('Each button needs its own ID, and not `other`');
    }
    if (step.type === 'ask' && (step.field === 'attribute') !== (step.attribute !== undefined)) throw refused('Name the attribute for an attribute, and only then');
    if (step.type === 'check' && step.conditions.some((c) => c.type === 'message_contains' || c.type === 'target_kind')) throw refused('A check cannot look at what a message contains, or at a clock');
    if (step.type === 'do' && step.actions.some((a) => a.type === 'send_message' || a.type === 'send_follow_up_email' || a.type === 'start_flow')) throw refused('A Do step changes the conversation; a flow speaks with its Message steps');
    seen.set(step.id, { step, depth });
  }
}

function referencesOf(steps: FlowStep[]): AutomationReferences {
  const refs: AutomationReferences = { websiteIds: [], teamIds: [], memberIds: [], tagIds: [], savedReplyIds: [] };
  for (const step of steps) {
    if (step.type === 'message' && step.savedReplyId !== undefined) refs.savedReplyIds.push(step.savedReplyId);
    if (step.type === 'check') {
      for (const c of step.conditions) {
        if (c.type === 'website') refs.websiteIds.push(...c.websiteIds);
        if (c.type === 'team') refs.teamIds.push(...c.teamIds);
        if (c.type === 'tag') refs.tagIds.push(c.tagId);
      }
    }
    if (step.type === 'do') {
      for (const a of step.actions) {
        if (a.type === 'set_team') refs.teamIds.push(a.teamId);
        if (a.type === 'assign') refs.memberIds.push(a.memberId);
        if (a.type === 'add_tag' || a.type === 'remove_tag') refs.tagIds.push(a.tagId);
      }
    }
  }
  return refs;
}

const invalidFlow = () => new AppError(400, 'invalid_flow', 'The flow names a website, team, member, tag or saved reply that is not in this workspace');
const tooManyFlows = () => new AppError(409, 'too_many_flows', `A workspace can have ${MAX_FLOWS} flows`);

const toFlow = (row: FlowRow) => ({
  id: row.id,
  name: row.name,
  enabled: row.enabled,
  versionId: row.versionId,
  steps: parseFlowSteps(row.stepsJson) ?? [],
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
});

async function checkSteps(db: Database, ctx: WorkspaceContext, steps: FlowStep[]) {
  checkFlowSteps(steps);
  if (!(await automationRuleRepository(db, ctx).referencesExist(referencesOf(steps)))) throw invalidFlow();
}

export async function listFlows(db: Database, ctx: WorkspaceContext) {
  requireCapability(ctx, 'automation.manage');
  return { data: (await flowRepository(db, ctx).list()).map(toFlow), limit: MAX_FLOWS };
}

export async function createFlow(db: Database, ctx: WorkspaceContext, input: { name: string; enabled?: boolean | undefined; steps: FlowStep[] }) {
  requireCapability(ctx, 'automation.manage');
  await checkSteps(db, ctx, input.steps);
  const row = await flowRepository(db, ctx).create({ name: input.name, enabled: input.enabled ?? true, stepsJson: JSON.stringify({ steps: input.steps }) });
  if (row === 'full') throw tooManyFlows();
  return toFlow(row);
}

export async function updateFlow(db: Database, ctx: WorkspaceContext, flowId: string, change: { name?: string | undefined; enabled?: boolean | undefined; steps?: FlowStep[] | undefined }) {
  requireCapability(ctx, 'automation.manage');
  if (change.steps) await checkSteps(db, ctx, change.steps);
  const row = await flowRepository(db, ctx).update(flowId, { name: change.name, enabled: change.enabled, stepsJson: change.steps ? JSON.stringify({ steps: change.steps }) : undefined });
  if (!row) throw notFound();
  return toFlow(row);
}

export async function deleteFlow(db: Database, ctx: WorkspaceContext, flowId: string) {
  requireCapability(ctx, 'automation.manage');
  if (!(await flowRepository(db, ctx).remove(flowId))) throw notFound();
}

const toRun = (row: FlowRunRow) => ({
  conversationId: row.conversationId,
  state: row.state,
  stepId: row.stepId,
  outcome: row.outcome,
  startedAt: toIso(row.startedAt),
  endedAt: row.endedAt === null ? null : toIso(row.endedAt),
});

export async function listFlowRuns(db: Database, ctx: WorkspaceContext, flowId: string) {
  requireCapability(ctx, 'automation.manage');
  const repo = flowRepository(db, ctx);
  if (!(await repo.get(flowId))) throw notFound();
  return { data: (await repo.runs(flowId)).map(toRun) };
}

/** For a rule's `start_flow`: every flow it names is this workspace's. */
export async function flowsExist(db: Database, ctx: WorkspaceContext, flowIds: string[]): Promise<boolean> {
  return flowIds.length === 0 || flowRepository(db, ctx).flowsExist(flowIds);
}

// ---------- The walk ----------

/** The steps of one branch, in order; `null` for the top. */
export function branchSteps(steps: FlowStep[], parent: { stepId: string; branch: string } | null): FlowStep[] {
  return steps.filter((s) => (parent === null ? s.parent === null : s.parent?.stepId === parent.stepId && s.parent.branch === parent.branch));
}

/** The step after this one: the next in its branch, or else the one after its parent's. Null at the end of the flow. */
export function stepAfter(steps: FlowStep[], stepId: string): string | null {
  const step = steps.find((s) => s.id === stepId);
  if (!step) return null;
  const siblings = branchSteps(steps, step.parent);
  const next = siblings[siblings.indexOf(step) + 1];
  if (next) return next.id;
  return step.parent ? stepAfter(steps, step.parent.stepId) : null;
}

/** Where a branch leads: its first step, or, when it has none, the step after the one it belongs to. */
export function enterBranch(steps: FlowStep[], stepId: string, branch: string): string | null {
  return branchSteps(steps, { stepId, branch })[0]?.id ?? stepAfter(steps, stepId);
}

export const firstFlowStep = (steps: FlowStep[]): string | null => branchSteps(steps, null)[0]?.id ?? null;

const normalise = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Which button an answer is: the one the widget says was tapped, if it is this question's; else one whose label is
 * what the customer typed, as an older widget or another channel sends it. Null for anything else.
 */
export function matchChoice(step: Extract<FlowStep, { type: 'question' }>, content: string, tapped: { stepId?: unknown; choiceId?: unknown } | null): string | null {
  if (tapped && tapped.stepId === step.id && typeof tapped.choiceId === 'string' && step.choices.some((c) => c.id === tapped.choiceId)) return tapped.choiceId;
  const typed = normalise(content);
  const byLabel = step.choices.find((c) => normalise(c.label) === typed);
  if (byLabel) return byLabel.id;
  // A number, as email (step 3) will ask for: "2" is the second button.
  const number = /^\d{1,2}$/.test(typed) ? Number(typed) : 0;
  return number >= 1 && number <= step.choices.length ? step.choices[number - 1]!.id : null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ().-]{6,20}$/;

/** An Ask for details answer, as it is kept, or null if it does not look like what was asked. */
export function detailAnswer(field: 'email' | 'phone' | 'name' | 'attribute', content: string): string | null {
  const text = content.trim();
  if (text === '' || /\p{Cc}/u.test(text)) return null;
  switch (field) {
    case 'email':
      return text.length <= 254 && EMAIL.test(text) ? text.toLowerCase() : null;
    case 'phone':
      return PHONE.test(text) && (text.match(/\d/g)?.length ?? 0) >= 6 ? text : null;
    case 'name':
      return text.length <= 100 ? text : null;
    case 'attribute':
      return text.length <= 255 ? text : null;
  }
}
