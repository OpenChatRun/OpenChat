/** Teams (ADR-0031). Every member reads them; supervisors write them. */
import { routingRuleRepository, teamRepository, type Database, type RoutingRuleRow, type TeamRow, type WorkspaceContext } from '@openchat/database';
import { AppError, canonicalLanguage, notFound, toIso } from '@openchat/shared';
import { requireCapability } from './workspaces';

const toTeam = (row: TeamRow) => ({
  id: row.id,
  name: row.name,
  memberIds: (JSON.parse(row.memberIdsJson) as string[]).sort(),
  autoAssign: row.autoAssign === 1,
  assignLimit: row.assignLimit,
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
});
const duplicate = () => new AppError(409, 'team_exists', 'A team with this name already exists');
const unknownMember = () => new AppError(400, 'invalid_member', 'Someone in this team is not a member of this workspace');

export async function listTeams(db: Database, ctx: WorkspaceContext) {
  return { data: (await teamRepository(db, ctx).list()).map(toTeam) };
}

type AssignmentSettings = { autoAssign?: boolean | undefined; assignLimit?: number | undefined };

export async function createTeam(db: Database, ctx: WorkspaceContext, input: { name: string; memberIds?: string[] | undefined } & AssignmentSettings) {
  requireCapability(ctx, 'team.manage');
  const row = await teamRepository(db, ctx).create({ name: input.name, memberIds: input.memberIds ?? [], autoAssign: input.autoAssign, assignLimit: input.assignLimit });
  if (row === 'full') throw new AppError(409, 'too_many_teams', 'This workspace has as many teams as it can have');
  if (row === 'duplicate') throw duplicate();
  if (row === 'unknown_member') throw unknownMember();
  return toTeam(row);
}

export async function updateTeam(db: Database, ctx: WorkspaceContext, id: string, change: { name?: string | undefined; memberIds?: string[] | undefined } & AssignmentSettings) {
  requireCapability(ctx, 'team.manage');
  const row = await teamRepository(db, ctx).update(id, change);
  if (row === 'duplicate') throw duplicate();
  if (row === 'unknown_member') throw unknownMember();
  if (!row) throw notFound();
  return toTeam(row);
}

export async function deleteTeam(db: Database, ctx: WorkspaceContext, id: string) {
  requireCapability(ctx, 'team.manage');
  if (!(await teamRepository(db, ctx).remove(id))) throw notFound();
}

const toRule = (row: RoutingRuleRow) => ({ id: row.id, websiteId: row.websiteId, channel: row.channel as RoutingChannel | null, language: row.language, teamId: row.teamId });
type RoutingChannel = 'web' | 'whatsapp' | 'messenger' | 'instagram' | 'email' | 'telegram';

/** Routing rules (ADR-0031 step 2). Every member reads them; supervisors replace them. */
export async function listRoutingRules(db: Database, ctx: WorkspaceContext) {
  return { data: (await routingRuleRepository(db, ctx).list()).map(toRule) };
}

export async function replaceRoutingRules(
  db: Database,
  ctx: WorkspaceContext,
  input: { rules: { websiteId?: string | null | undefined; channel?: RoutingChannel | null | undefined; language?: string | null | undefined; teamId: string }[] },
) {
  requireCapability(ctx, 'team.manage');
  const rules = input.rules.map((rule) => {
    const language = rule.language ? canonicalLanguage(rule.language) : null;
    if (rule.language && !language) throw new AppError(400, 'validation_failed', 'That is not a language tag');
    return { websiteId: rule.websiteId ?? null, channel: rule.channel ?? null, language, teamId: rule.teamId };
  });
  const rows = await routingRuleRepository(db, ctx).replace(rules);
  if (rows === 'invalid') throw new AppError(400, 'invalid_rule', 'A rule names a website or team that is not in this workspace');
  return { data: rows.map(toRule) };
}
