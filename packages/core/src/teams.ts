/** Teams (ADR-0031). Every member reads them; supervisors write them. */
import { teamRepository, type Database, type TeamRow, type WorkspaceContext } from '@openchat/database';
import { AppError, notFound, toIso } from '@openchat/shared';
import { requireCapability } from './workspaces';

const toTeam = (row: TeamRow) => ({
  id: row.id,
  name: row.name,
  memberIds: (JSON.parse(row.memberIdsJson) as string[]).sort(),
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
});
const duplicate = () => new AppError(409, 'team_exists', 'A team with this name already exists');
const unknownMember = () => new AppError(400, 'invalid_member', 'Someone in this team is not a member of this workspace');

export async function listTeams(db: Database, ctx: WorkspaceContext) {
  return { data: (await teamRepository(db, ctx).list()).map(toTeam) };
}

export async function createTeam(db: Database, ctx: WorkspaceContext, input: { name: string; memberIds?: string[] | undefined }) {
  requireCapability(ctx, 'team.manage');
  const row = await teamRepository(db, ctx).create({ name: input.name, memberIds: input.memberIds ?? [] });
  if (row === 'full') throw new AppError(409, 'too_many_teams', 'This workspace has as many teams as it can have');
  if (row === 'duplicate') throw duplicate();
  if (row === 'unknown_member') throw unknownMember();
  return toTeam(row);
}

export async function updateTeam(db: Database, ctx: WorkspaceContext, id: string, change: { name?: string | undefined; memberIds?: string[] | undefined }) {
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
