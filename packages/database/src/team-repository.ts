/** Teams of a workspace's members (ADR-0031). Every member reads them; supervisors write them. */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import type { WorkspaceContext } from './context';

export interface TeamRow {
  id: string;
  name: string;
  /** A JSON array of member IDs, in no particular order. */
  memberIdsJson: string;
  /** 1 when the team's conversations are given to its connected members (ADR-0031 step 3). */
  autoAssign: number;
  assignLimit: number;
  createdAt: number;
  updatedAt: number;
}

export const MAX_TEAMS = 50;
export const DEFAULT_ASSIGN_LIMIT = 10;
const COLUMNS = `t.id, t.name, t.auto_assign AS autoAssign, t.assign_limit AS assignLimit, t.created_at AS createdAt, t.updated_at AS updatedAt,
  (SELECT COALESCE(json_group_array(tm.member_id), '[]') FROM team_members tm WHERE tm.workspace_id = t.workspace_id AND tm.team_id = t.id) AS memberIdsJson`;

/** A name is unique in its workspace, whatever its case. */
const isDuplicate = (error: unknown) => error instanceof Error && /UNIQUE constraint failed/i.test(error.message);

/**
 * Members that can be in a team: this workspace's, and not removed. A suspended member may stay in one, so that
 * saving a team does not fail while an admin has someone suspended; nothing is ever assigned to them.
 */
const ACTIVE_MEMBERS = (workspace: string, ids: string) =>
  `SELECT m.id FROM workspace_members m WHERE m.workspace_id = ${workspace} AND m.removed_at IS NULL AND m.id IN (SELECT value FROM json_each(${ids}))`;

export function teamRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;

  /** False when any of them is not a member of this workspace, or was removed. */
  const allActive = async (memberIds: string[]): Promise<boolean> => {
    if (memberIds.length === 0) return true;
    const row = await d1.prepare(`SELECT COUNT(*) AS n FROM (${ACTIVE_MEMBERS('?1', '?2')})`).bind(w, JSON.stringify(memberIds)).first<{ n: number }>();
    return row?.n === memberIds.length;
  };

  /** Turning automatic assignment on or off, or changing its limit, goes in the audit log. Who has which conversation does not. */
  const assignmentAudit = (teamId: string, changed: boolean, on: boolean, limit: number) =>
    d1
      .prepare(
        `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
         SELECT ?1, ?2, 'user', (SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3), 'team.auto_assign_changed', 'team', ?4, json_object('autoAssign', json(?5), 'assignLimit', CAST(?6 AS INTEGER)), ${DB_NOW_MS}
          WHERE ?7 AND EXISTS (SELECT 1 FROM teams WHERE workspace_id = ?2 AND id = ?4)`,
      )
      .bind(newId('audit'), w, ctx.memberId, teamId, on ? 'true' : 'false', limit, changed ? 1 : 0);

  const get = (id: string) => d1.prepare(`SELECT ${COLUMNS} FROM teams t WHERE t.workspace_id = ?1 AND t.id = ?2`).bind(w, id).first<TeamRow>();

  return {
    get,

    async list(): Promise<TeamRow[]> {
      const { results } = await d1.prepare(`SELECT ${COLUMNS} FROM teams t WHERE t.workspace_id = ?1 ORDER BY t.name LIMIT ${MAX_TEAMS}`).bind(w).all<TeamRow>();
      return results;
    },

    /** The IDs of the teams the calling member is in. */
    async mine(): Promise<string[]> {
      const { results } = await d1.prepare(`SELECT team_id AS id FROM team_members WHERE workspace_id = ?1 AND member_id = ?2`).bind(w, ctx.memberId).all<{ id: string }>();
      return results.map((r) => r.id);
    },

    /**
     * 'full' at the limit, 'duplicate' when the name is taken, 'unknown_member' when a member is not this
     * workspace's. The limit is checked in the statement that inserts, and members are added only with the team.
     */
    async create(input: { name: string; memberIds: string[]; autoAssign?: boolean | undefined; assignLimit?: number | undefined }): Promise<TeamRow | 'full' | 'duplicate' | 'unknown_member'> {
      const memberIds = [...new Set(input.memberIds)];
      if (!(await allActive(memberIds))) return 'unknown_member';
      const id = newId('team');
      try {
        const [insert] = await d1.batch([
          d1
            .prepare(
              `INSERT INTO teams (id, workspace_id, name, auto_assign, assign_limit, created_at, updated_at)
               SELECT ?1, ?2, ?3, ?4, ?5, ${DB_NOW_MS}, ${DB_NOW_MS} WHERE (SELECT COUNT(*) FROM teams WHERE workspace_id = ?2) < ${MAX_TEAMS}`,
            )
            .bind(id, w, input.name, input.autoAssign ? 1 : 0, input.assignLimit ?? DEFAULT_ASSIGN_LIMIT),
          assignmentAudit(id, input.autoAssign === true || input.assignLimit !== undefined, input.autoAssign ?? false, input.assignLimit ?? DEFAULT_ASSIGN_LIMIT),
          d1
            .prepare(
              `INSERT INTO team_members (workspace_id, team_id, member_id, created_at)
               SELECT ?1, ?2, a.id, ${DB_NOW_MS} FROM (${ACTIVE_MEMBERS('?1', '?3')}) a WHERE EXISTS (SELECT 1 FROM teams WHERE workspace_id = ?1 AND id = ?2)`,
            )
            .bind(w, id, JSON.stringify(memberIds)),
        ]);
        if (insert?.meta.changes !== 1) return 'full';
      } catch (error) {
        if (isDuplicate(error)) return 'duplicate';
        throw error;
      }
      const row = await get(id);
      if (!row) throw new Error('A team just created was not found');
      return row;
    },

    /** Members given replace the team's members. Null when there is no such team. */
    async update(
      id: string,
      change: { name?: string | undefined; memberIds?: string[] | undefined; autoAssign?: boolean | undefined; assignLimit?: number | undefined },
    ): Promise<TeamRow | 'duplicate' | 'unknown_member' | null> {
      const memberIds = change.memberIds === undefined ? undefined : [...new Set(change.memberIds)];
      // Another workspace's team is not found, whatever else is wrong with the request.
      const before = await get(id);
      if (!before) return null;
      if (memberIds && !(await allActive(memberIds))) return 'unknown_member';
      const ids = JSON.stringify(memberIds ?? []);
      const replacing = memberIds === undefined ? 0 : 1;
      try {
        const [update] = await d1.batch([
          d1
            .prepare(`UPDATE teams SET name = COALESCE(?3, name), auto_assign = COALESCE(?4, auto_assign), assign_limit = COALESCE(?5, assign_limit), updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2`)
            .bind(w, id, change.name ?? null, change.autoAssign === undefined ? null : change.autoAssign ? 1 : 0, change.assignLimit ?? null),
          assignmentAudit(
            id,
            (change.autoAssign !== undefined && (change.autoAssign ? 1 : 0) !== before.autoAssign) || (change.assignLimit !== undefined && change.assignLimit !== before.assignLimit),
            change.autoAssign ?? before.autoAssign === 1,
            change.assignLimit ?? before.assignLimit,
          ),
          d1
            .prepare(`DELETE FROM team_members WHERE workspace_id = ?1 AND team_id = ?2 AND ?4 AND member_id NOT IN (SELECT value FROM json_each(?3))`)
            .bind(w, id, ids, replacing),
          d1
            .prepare(
              `INSERT INTO team_members (workspace_id, team_id, member_id, created_at)
               SELECT ?1, ?2, a.id, ${DB_NOW_MS} FROM (${ACTIVE_MEMBERS('?1', '?3')}) a
                WHERE ?4 AND EXISTS (SELECT 1 FROM teams WHERE workspace_id = ?1 AND id = ?2)
               ON CONFLICT DO NOTHING`,
            )
            .bind(w, id, ids, replacing),
        ]);
        if (update?.meta.changes !== 1) return null;
      } catch (error) {
        if (isDuplicate(error)) return 'duplicate';
        throw error;
      }
      return get(id);
    },

    /**
     * Its conversations are left with no team, as a new version, so that clients catching up see the change. Its
     * members cascade. Assignments are not changed.
     */
    async remove(id: string): Promise<boolean> {
      const [, remove] = await d1.batch([
        d1.prepare(`UPDATE conversations SET team_id = NULL, version = version + 1, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND team_id = ?2`).bind(w, id),
        d1.prepare(`DELETE FROM teams WHERE workspace_id = ?1 AND id = ?2`).bind(w, id),
      ]);
      // D1 counts cascaded rows here too, so this cannot compare with 1.
      return (remove?.meta.changes ?? 0) > 0;
    },
  };
}

export interface RoutingRuleRow {
  id: string;
  websiteId: string | null;
  channel: string | null;
  language: string | null;
  teamId: string;
}

export interface RoutingRuleInput {
  websiteId: string | null;
  channel: string | null;
  language: string | null;
  teamId: string;
}

export const MAX_ROUTING_RULES = 50;

/** Routing rules (ADR-0031 step 2): an ordered list, read whole and replaced whole. */
export function routingRuleRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  return {
    async list(): Promise<RoutingRuleRow[]> {
      const { results } = await d1
        .prepare(`SELECT id, website_id AS websiteId, channel, language, team_id AS teamId FROM routing_rules WHERE workspace_id = ?1 ORDER BY position LIMIT ${MAX_ROUTING_RULES}`)
        .bind(w)
        .all<RoutingRuleRow>();
      return results;
    },

    /**
     * One batch: the old list goes and the new one takes its place, or nothing changes. A website or team that is
     * not this workspace's fails the batch on its foreign key, answered as 'invalid'.
     */
    async replace(rules: RoutingRuleInput[]): Promise<RoutingRuleRow[] | 'invalid'> {
      try {
        await d1.batch([
          d1.prepare(`DELETE FROM routing_rules WHERE workspace_id = ?1`).bind(w),
          ...rules.map((rule, position) =>
            d1
              .prepare(`INSERT INTO routing_rules (id, workspace_id, position, website_id, channel, language, team_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ${DB_NOW_MS})`)
              .bind(newId('routingRule'), w, position, rule.websiteId, rule.channel, rule.language, rule.teamId),
          ),
        ]);
      } catch (error) {
        if (error instanceof Error && /FOREIGN KEY constraint failed/i.test(error.message)) return 'invalid';
        throw error;
      }
      return this.list();
    },
  };
}
