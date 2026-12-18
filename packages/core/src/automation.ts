/**
 * Automation rules (ADR-0040 step 1): the list supervisors write, and the conditions the engine checks. What the
 * actions do is in services/api/src/automation.ts, which has the queues and the hub that automatic assignment needs.
 *
 * Stored rules are read with the same closed schemas the API validates with. A rule that no longer parses, such as one
 * written by a newer server, is listed with what can be read and never runs.
 */
import {
  AutomationActionSchema,
  AutomationConditionSchema,
  OpeningHoursSchema,
} from '@openchat/api-contracts';
import {
  automationRuleRepository,
  MAX_AUTOMATION_RULES,
  type AutomationFacts,
  type AutomationReferences,
  type AutomationRuleRow,
  type AutomationRunRow,
  type AutomationTrigger,
  type ConversationEventRow,
  conversationEvents,
  type Database,
  type WorkspaceContext,
} from '@openchat/database';
import { AppError, notFound, openingState, toIso } from '@openchat/shared';
import { requireCapability } from './workspaces';

export type AutomationCondition = ReturnType<typeof AutomationConditionSchema.parse>;
export type AutomationAction = ReturnType<typeof AutomationActionSchema.parse>;

/** `conditions_json` is `{ includeFirstMessage, all: [conditions] }`; `actions_json` the actions, in order. */
const StoredConditionList = AutomationConditionSchema.array();
const StoredActions = AutomationActionSchema.array().min(1);

export interface ParsedRule {
  id: string;
  name: string;
  trigger: AutomationTrigger;
  includeFirstMessage: boolean;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
}

/** Null when the stored rule cannot be read by this server. */
export function parseAutomationRule(row: AutomationRuleRow): ParsedRule | null {
  try {
    const stored = JSON.parse(row.conditionsJson) as { includeFirstMessage?: unknown; all?: unknown };
    const conditions = StoredConditionList.safeParse(stored.all);
    const actions = StoredActions.safeParse(JSON.parse(row.actionsJson));
    if (!conditions.success || !actions.success) return null;
    return { id: row.id, name: row.name, trigger: row.triggerType, includeFirstMessage: stored.includeFirstMessage === true, conditions: conditions.data, actions: actions.data };
  } catch {
    return null;
  }
}

const toRule = (row: AutomationRuleRow) => {
  const parsed = parseAutomationRule(row);
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    position: row.position,
    trigger: row.triggerType,
    includeFirstMessage: parsed?.includeFirstMessage ?? false,
    conditions: parsed?.conditions ?? [],
    actions: parsed?.actions ?? [],
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
};

const invalidRule = () => new AppError(400, 'invalid_rule', 'The rule names a website, team, member or tag that is not in this workspace');

function referencesOf(conditions: AutomationCondition[], actions: AutomationAction[]): AutomationReferences {
  const refs: AutomationReferences = { websiteIds: [], teamIds: [], memberIds: [], tagIds: [] };
  for (const c of conditions) {
    if (c.type === 'website') refs.websiteIds.push(...c.websiteIds);
    if (c.type === 'team') refs.teamIds.push(...c.teamIds);
    if (c.type === 'tag') refs.tagIds.push(c.tagId);
  }
  for (const a of actions) {
    if (a.type === 'set_team') refs.teamIds.push(a.teamId);
    if (a.type === 'assign') refs.memberIds.push(a.memberId);
    if (a.type === 'add_tag' || a.type === 'remove_tag') refs.tagIds.push(a.tagId);
  }
  return refs;
}

/** What the API's schema cannot say alone: the words condition is for the message trigger only. */
function checkShape(trigger: AutomationTrigger, conditions: AutomationCondition[]) {
  if (trigger !== 'customer_message' && conditions.some((c) => c.type === 'message_contains')) {
    throw new AppError(400, 'validation_failed', 'Only a rule for the customer\'s messages can look at what a message contains');
  }
}

type RuleInput = {
  name: string;
  enabled?: boolean | undefined;
  trigger: AutomationTrigger;
  includeFirstMessage?: boolean | undefined;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
};

const storedConditions = (includeFirstMessage: boolean, conditions: AutomationCondition[]) => JSON.stringify({ includeFirstMessage, all: conditions });

export async function listAutomationRules(db: Database, ctx: WorkspaceContext) {
  requireCapability(ctx, 'automation.manage');
  return { data: (await automationRuleRepository(db, ctx).list()).map(toRule), limit: MAX_AUTOMATION_RULES };
}

export async function createAutomationRule(db: Database, ctx: WorkspaceContext, input: RuleInput) {
  requireCapability(ctx, 'automation.manage');
  checkShape(input.trigger, input.conditions);
  const repo = automationRuleRepository(db, ctx);
  if (!(await repo.referencesExist(referencesOf(input.conditions, input.actions)))) throw invalidRule();
  const row = await repo.create({
    name: input.name,
    enabled: input.enabled ?? true,
    triggerType: input.trigger,
    conditionsJson: storedConditions(input.includeFirstMessage ?? false, input.conditions),
    actionsJson: JSON.stringify(input.actions),
  });
  if (row === 'full') throw new AppError(409, 'too_many_rules', `A workspace can have ${MAX_AUTOMATION_RULES} automation rules`);
  return toRule(row);
}

export async function updateAutomationRule(db: Database, ctx: WorkspaceContext, ruleId: string, change: { [K in keyof RuleInput]?: RuleInput[K] | undefined }) {
  requireCapability(ctx, 'automation.manage');
  const repo = automationRuleRepository(db, ctx);
  const current = await repo.get(ruleId);
  if (!current) throw notFound();
  const parsed = parseAutomationRule(current);
  const trigger = change.trigger ?? current.triggerType;
  const conditions = change.conditions ?? parsed?.conditions ?? [];
  const actions = change.actions ?? parsed?.actions ?? [];
  if (!parsed && (change.conditions === undefined || change.actions === undefined) && (change.trigger !== undefined || change.includeFirstMessage !== undefined || change.conditions !== undefined || change.actions !== undefined)) {
    throw new AppError(409, 'rule_unreadable', 'This rule was written by a newer version of OpenChat. Give its conditions and actions together to replace them');
  }
  checkShape(trigger, conditions);
  if (change.conditions !== undefined || change.actions !== undefined) {
    if (!(await repo.referencesExist(referencesOf(change.conditions ?? [], change.actions ?? [])))) throw invalidRule();
  }
  const rewritesConditions = change.conditions !== undefined || change.includeFirstMessage !== undefined;
  const row = await repo.update(ruleId, {
    name: change.name,
    enabled: change.enabled,
    triggerType: change.trigger,
    conditionsJson: rewritesConditions ? storedConditions(change.includeFirstMessage ?? parsed?.includeFirstMessage ?? false, conditions) : undefined,
    actionsJson: change.actions === undefined ? undefined : JSON.stringify(actions),
  });
  if (!row) throw notFound();
  return toRule(row);
}

export async function deleteAutomationRule(db: Database, ctx: WorkspaceContext, ruleId: string) {
  requireCapability(ctx, 'automation.manage');
  if (!(await automationRuleRepository(db, ctx).remove(ruleId))) throw notFound();
}

export async function reorderAutomationRules(db: Database, ctx: WorkspaceContext, ruleIds: string[]) {
  requireCapability(ctx, 'automation.manage');
  const rows = await automationRuleRepository(db, ctx).reorder(ruleIds);
  if (rows === 'mismatch') throw new AppError(409, 'order_mismatch', 'The order must name every rule of this workspace once');
  return { data: rows.map(toRule), limit: MAX_AUTOMATION_RULES };
}

const toRun = (row: AutomationRunRow) => ({ conversationId: row.conversationId, outcome: row.outcome, createdAt: toIso(row.createdAt) });

export async function listAutomationRuns(db: Database, ctx: WorkspaceContext, ruleId: string) {
  requireCapability(ctx, 'automation.manage');
  const repo = automationRuleRepository(db, ctx);
  if (!(await repo.get(ruleId))) throw notFound();
  return { data: (await repo.runs(ruleId)).map(toRun) };
}

/** Changes a conversation's timeline shows. */
export const CONVERSATION_EVENTS_SHOWN = 100;

const toEvent = (row: ConversationEventRow) => {
  const metadata = (row.metadataJson ? JSON.parse(row.metadataJson) : {}) as Record<string, unknown>;
  const { automationRuleId, ruleName, ...details } = metadata;
  return {
    id: row.id,
    type: row.type,
    actor: { type: row.actorType, id: row.actorId, name: row.actorName },
    automation: typeof automationRuleId === 'string' ? { ruleId: automationRuleId, ruleName: typeof ruleName === 'string' ? ruleName : '' } : null,
    details,
    createdAt: toIso(row.createdAt),
  };
};

/** For every member who can see the conversation, as its messages are. */
export async function listConversationEvents(db: Database, ctx: WorkspaceContext, conversationId: string) {
  const rows = await conversationEvents(db, ctx, conversationId, CONVERSATION_EVENTS_SHOWN);
  if (!rows) throw notFound();
  return { data: rows.map(toEvent) };
}

// ---------- The engine's conditions ----------

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Any of the words, whole, whatever their case. A word is letters and digits: "refund" is not in "refunded". */
export function containsAnyWord(text: string, words: string[]): boolean {
  return words.some((word) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(word.trim())}(?![\\p{L}\\p{N}_])`, 'iu').test(text));
}

/** `en` matches `en` and `en-GB`. */
const languageMatches = (language: string | null, wanted: string[]) => {
  if (!language) return false;
  const lower = language.toLowerCase();
  return wanted.some((w) => lower === w.toLowerCase() || lower.startsWith(`${w.toLowerCase()}-`));
};

function attributeText(attributesJson: string | null, key: string): string | null {
  if (!attributesJson) return null;
  try {
    const value = (JSON.parse(attributesJson) as Record<string, unknown>)[key];
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : null;
  } catch {
    return null;
  }
}

function websiteOpen(settingsJson: string | null, now: number): boolean {
  let settings: Record<string, unknown>;
  try {
    settings = settingsJson ? (JSON.parse(settingsJson) as Record<string, unknown>) : {};
  } catch {
    settings = {};
  }
  const hours = OpeningHoursSchema.safeParse(settings.openingHours);
  return openingState(hours.success ? hours.data : null, now).open;
}

/** Whether every condition holds. `message` is the customer's message, for the message trigger. */
export function automationConditionsHold(conditions: AutomationCondition[], facts: AutomationFacts, message: string | null, now: number): boolean {
  const tagIds = JSON.parse(facts.tagIdsJson) as string[];
  return conditions.every((c) => {
    switch (c.type) {
      case 'website':
        return c.websiteIds.includes(facts.websiteId);
      case 'channel':
        return (c.channels as string[]).includes(facts.channel);
      case 'language':
        return languageMatches(facts.visitorLanguage, c.languages);
      case 'team':
        return facts.teamId !== null && c.teamIds.includes(facts.teamId);
      case 'status':
        return (c.statuses as string[]).includes(facts.status);
      case 'assigned':
        return (facts.assignedMemberId !== null) === c.assigned;
      case 'tag':
        return tagIds.includes(c.tagId) === c.has;
      case 'message_contains':
        return message !== null && containsAnyWord(message, c.words);
      case 'opening_hours':
        return websiteOpen(facts.websiteSettingsJson, now) === c.inside;
      case 'attribute': {
        const value = attributeText(facts.attributesJson, c.key);
        return value !== null && value.toLowerCase() === c.value.toLowerCase();
      }
    }
  });
}
