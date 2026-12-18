/**
 * Automatic assignment (ADR-0031 step 3). Called by the Worker with the members `WorkspaceHub` has a socket for.
 *
 * The choice and the write are one statement, which D1 runs one at a time with every other write. So two
 * conversations arriving together are counted one after the other, and the second does not go to the member who had
 * the fewest before the first was given. The statement writes only where nobody has the conversation yet, so a member
 * who took it by hand in the meantime keeps it.
 */
import { newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';

/**
 * Why the conversation is being given now: decides who is told. See services/api/src/auto-assign.ts. 'automation': an
 * automation rule asked for it (ADR-0040), and the member chosen is told, as for anyone else's assignment.
 */
export type AutoAssignReason = 'start' | 'handover' | 'waiting' | 'automation';

/** Open and pending conversations a member has: what the limit counts. Uses conversations_assignee_idx. */
const LOAD = `(SELECT COUNT(*) FROM conversations o WHERE o.workspace_id = tm.workspace_id AND o.assigned_member_id = tm.member_id AND o.status IN ('open', 'pending'))`;

/**
 * The member to give a conversation of team ?T to, from the connected members ?C (a JSON array): in the team, active,
 * not Away, below the team's limit; the fewest conversations first, then whoever was given one least recently.
 */
const CHOICE = `SELECT member_id FROM (
    SELECT tm.member_id, ${LOAD} AS load, t.assign_limit AS cap, wm.last_auto_assigned_at AS last_at
      FROM team_members tm
      JOIN teams t ON t.workspace_id = tm.workspace_id AND t.id = tm.team_id AND t.auto_assign = 1
      JOIN workspace_members wm ON wm.workspace_id = tm.workspace_id AND wm.id = tm.member_id
           AND wm.status = 'active' AND wm.removed_at IS NULL AND wm.away = 0
      JOIN users u ON u.id = wm.user_id AND u.disabled_at IS NULL
     WHERE tm.workspace_id = ?1 AND tm.team_id = ?T AND tm.member_id IN (SELECT value FROM json_each(?C))
  ) WHERE load < cap ORDER BY load, last_at IS NOT NULL, last_at, member_id LIMIT 1`;

/**
 * What a conversation needs to be given automatically: open, not spam, nobody has it, and the AI assistant is not
 * answering it. The assistant answers only where it is on for the website, so a stopped or handed-over state, or an
 * assistant that is off, counts as not answering.
 */
const NEEDS_A_PERSON = `c.status = 'open' AND c.spam_at IS NULL AND c.assigned_member_id IS NULL
  AND NOT (?A AND (c.assistant_state IS NULL OR c.assistant_state = 'answering')
           AND EXISTS (SELECT 1 FROM assistant_settings s WHERE s.workspace_id = c.workspace_id AND s.website_id = c.website_id AND s.enabled = 1))`;

export interface AutoAssignCandidate {
  id: string;
  teamId: string;
}

/**
 * Gives one conversation to a member, or to nobody. `assistantOn` says whether this installation's assistant can
 * answer at all; when it cannot, a conversation is never left waiting for it. Returns the member, or null.
 */
export async function autoAssignConversation(
  database: Database,
  input: { workspaceId: string; conversationId: string; connectedMemberIds: string[]; assistantOn: boolean; reason: AutoAssignReason; rule?: { id: string; name: string } | undefined },
): Promise<string | null> {
  if (input.connectedMemberIds.length === 0) return null;
  const rule = JSON.stringify(input.rule ? { automationRuleId: input.rule.id, ruleName: input.rule.name } : {});
  const d1 = rawHandle(database);
  const team = await d1
    .prepare(`SELECT c.team_id AS teamId FROM conversations c JOIN teams t ON t.workspace_id = c.workspace_id AND t.id = c.team_id AND t.auto_assign = 1 WHERE c.workspace_id = ?1 AND c.id = ?2`)
    .bind(input.workspaceId, input.conversationId)
    .first<{ teamId: string }>();
  if (!team) return null;
  const mutation = newId('mutation');
  const connected = JSON.stringify([...new Set(input.connectedMemberIds)]);
  // ?1 workspace, ?2 conversation, ?3 mutation, ?4 team, ?5 connected, ?6 assistant on. Named once, numbered here.
  const choice = CHOICE.replaceAll('?T', '?4').replaceAll('?C', '?5');
  const needs = NEEDS_A_PERSON.replaceAll('?A', '?6');
  const mine = `FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND last_mutation_id = ?3`;
  const [update] = await d1.batch([
    d1
      .prepare(
        `UPDATE conversations AS c
            SET assigned_member_id = (${choice}), version = version + 1, last_mutation_id = ?3, updated_at = ${DB_NOW_MS}
          WHERE c.workspace_id = ?1 AND c.id = ?2 AND c.team_id = ?4 AND ${needs} AND (${choice}) IS NOT NULL
          RETURNING assigned_member_id AS memberId`,
      )
      .bind(input.workspaceId, input.conversationId, mutation, team.teamId, connected, input.assistantOn ? 1 : 0),
    d1
      .prepare(`UPDATE workspace_members SET last_auto_assigned_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = (SELECT assigned_member_id ${mine})`)
      .bind(input.workspaceId, input.conversationId, mutation),
    // By OpenChat, not by a member: actor 'system', marked automatic.
    d1
      .prepare(
        `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
         SELECT ?4, workspace_id, id, 'assigned', 'system', NULL, json_patch(json_object('assignedMemberId', assigned_member_id, 'automatic', json('true'), 'teamId', team_id), ?5), ${DB_NOW_MS} ${mine}`,
      )
      .bind(input.workspaceId, input.conversationId, mutation, newId('event'), rule),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?4, workspace_id, 'conversation.updated', id,
                json_object('conversationId', id, 'version', version, 'assignedTo', assigned_member_id, 'actorId', NULL, 'automatic', ?5), ${DB_NOW_MS} ${mine}`,
      )
      .bind(input.workspaceId, input.conversationId, mutation, newId('outbox'), input.reason),
  ]);
  return (update?.results[0] as { memberId?: string } | undefined)?.memberId ?? null;
}

/**
 * Conversations of automatically assigned teams that wait for a person, oldest first, in the teams of these members.
 * For sharing them out when a member becomes available.
 */
export async function conversationsWaitingFor(database: Database, workspaceId: string, memberIds: string[], assistantOn: boolean, limit: number): Promise<AutoAssignCandidate[]> {
  if (memberIds.length === 0) return [];
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT c.id, c.team_id AS teamId FROM conversations c
         JOIN teams t ON t.workspace_id = c.workspace_id AND t.id = c.team_id AND t.auto_assign = 1
        WHERE c.workspace_id = ?1 AND ${NEEDS_A_PERSON.replaceAll('?A', '?3')}
          AND EXISTS (SELECT 1 FROM team_members tm WHERE tm.workspace_id = c.workspace_id AND tm.team_id = c.team_id AND tm.member_id IN (SELECT value FROM json_each(?2)))
        ORDER BY c.created_at, c.id LIMIT ?4`,
    )
    .bind(workspaceId, JSON.stringify(memberIds), assistantOn ? 1 : 0, limit)
    .all<AutoAssignCandidate>();
  return results;
}

/** Whether the workspace has any team that assigns automatically. Most have none, and then nothing else is asked. */
export async function workspaceAssignsAutomatically(database: Database, workspaceId: string): Promise<boolean> {
  return (await rawHandle(database).prepare(`SELECT 1 AS yes FROM teams WHERE workspace_id = ?1 AND auto_assign = 1 LIMIT 1`).bind(workspaceId).first()) !== null;
}
