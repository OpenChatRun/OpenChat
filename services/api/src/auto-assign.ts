/**
 * Automatic assignment (ADR-0031 step 3): when a conversation of a team that assigns automatically needs a person,
 * give it to one of the team's connected members. `WorkspaceHub` says who is connected; the choice and the write are
 * one statement in D1 (packages/database/src/auto-assign.ts).
 *
 * Everything here may run twice, like the dispatch that calls it: a conversation someone has is never given again.
 * A hub that cannot be reached leaves the conversation unassigned, and everyone is told about it as before.
 */
import {
  autoAssignConversation,
  conversationsWaitingFor,
  openDatabase,
  pendingOutboxFor,
  workspaceAssignsAutomatically,
  type AutoAssignReason,
  type Database,
} from '@openchat/database';
import { hubName } from '@openchat/realtime';
import { createLogger } from '@openchat/shared';
import type { Env } from './env';
import { assistantCanReply } from './assistant/reply';

/** Conversations shared out at once when a member becomes available. More wait for the next one. */
const SHARE_OUT_LIMIT = 50;

async function connectedMembers(env: Env, workspaceId: string): Promise<string[] | null> {
  // principalIds came after connectionCount: an older hub, during a deploy, may not have it.
  return env.WORKSPACE_HUB.getByName(hubName(workspaceId))
    .principalIds()
    .catch(() => null);
}

/** The assignment's own outbox row: published at once, so the inbox shows the assignee now, not at the next sweep. */
async function publishAssignment(env: Env, db: Database, workspaceId: string, conversationIds: string[], dispatch: (rows: Awaited<ReturnType<typeof pendingOutboxFor>>) => Promise<void>) {
  if (conversationIds.length === 0) return;
  const rows = (await pendingOutboxFor(db, workspaceId, conversationIds)).filter((row) => row.topic === 'conversation.updated');
  await dispatch(rows);
}

/**
 * For one conversation that has just started, that the assistant has just handed over, or that an automation rule
 * asks to be given (with the rule, for its timeline). Returns the member it went to, or null.
 */
export async function assignConversation(
  env: Env,
  db: Database,
  workspaceId: string,
  conversationId: string,
  reason: Exclude<AutoAssignReason, 'waiting'>,
  dispatch: (rows: Awaited<ReturnType<typeof pendingOutboxFor>>) => Promise<void>,
  rule?: { id: string; name: string },
): Promise<string | null> {
  if (!(await workspaceAssignsAutomatically(db, workspaceId))) return null;
  const connected = await connectedMembers(env, workspaceId);
  if (!connected || connected.length === 0) return null;
  const memberId = await autoAssignConversation(db, { workspaceId, conversationId, connectedMemberIds: connected, assistantOn: assistantCanReply(env), reason, rule });
  if (memberId) await publishAssignment(env, db, workspaceId, [conversationId], dispatch);
  return memberId;
}

/**
 * Members gained room: they connected, turned Away off, resolved or passed on a conversation, or their team's
 * settings changed. The conversations waiting in their teams are given out, oldest first, to whoever of those teams is
 * connected and below the limit. A team whose next conversation found nobody is not tried again this time.
 */
export async function shareOutWaiting(env: Env, workspaceId: string, memberIds: string[], dispatch: (rows: Awaited<ReturnType<typeof pendingOutboxFor>>) => Promise<void>): Promise<number> {
  const db = openDatabase(env.DB);
  try {
    if (memberIds.length === 0 || !(await workspaceAssignsAutomatically(db, workspaceId))) return 0;
    const connected = await connectedMembers(env, workspaceId);
    // Only a connected member can take one: the waiting conversations of teams with nobody here stay where they are.
    const present = memberIds.filter((id) => connected?.includes(id));
    if (!connected || present.length === 0) return 0;
    const assistantOn = assistantCanReply(env);
    const waiting = await conversationsWaitingFor(db, workspaceId, present, assistantOn, SHARE_OUT_LIMIT);
    const full = new Set<string>();
    const given: string[] = [];
    for (const conversation of waiting) {
      if (full.has(conversation.teamId)) continue;
      const to = await autoAssignConversation(db, { workspaceId, conversationId: conversation.id, connectedMemberIds: connected, assistantOn, reason: 'waiting' });
      if (to) given.push(conversation.id);
      else full.add(conversation.teamId);
    }
    await publishAssignment(env, db, workspaceId, given, dispatch);
    return given.length;
  } catch (error) {
    createLogger({ workspaceId }).warn('auto_assign_failed', { errorName: (error as Error).name });
    return 0;
  }
}
