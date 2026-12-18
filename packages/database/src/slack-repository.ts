/**
 * Slack (ADR-0039): a workspace's connection, a channel per website, and each conversation's thread. Supervisors manage
 * the connection through the scoped repository, whose changes write their audit rows in the same batch; Add to Slack's
 * callback and the posting job read by workspace ID, as dispatch does. The sealed token goes only to the code that
 * opens it, never to the API.
 */
import { newId } from '@openchat/shared';
import type { WorkspaceContext } from './context';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { effectiveRole } from './internal/roles';

export interface SlackConnectionRow {
  workspaceId: string;
  teamId: string;
  teamName: string;
  botUserId: string;
  createdAt: number;
}

export type SlackConnectionWithToken = SlackConnectionRow & { sealed: { token: string; keyVersion: number } };

export interface SlackChannelRow {
  websiteId: string;
  channelId: string;
  channelName: string;
}

const CONNECTION = `workspace_id AS workspaceId, team_id AS teamId, team_name AS teamName, bot_user_id AS botUserId, created_at AS createdAt,
  token_sealed AS token, key_version AS keyVersion`;
type RawConnection = SlackConnectionRow & { token: string; keyVersion: number };
const toConnection = (raw: RawConnection): SlackConnectionWithToken => ({
  workspaceId: raw.workspaceId,
  teamId: raw.teamId,
  teamName: raw.teamName,
  botUserId: raw.botUserId,
  createdAt: raw.createdAt,
  sealed: { token: raw.token, keyVersion: raw.keyVersion },
});

/** The context a bot token is sealed for, so that one copied to another workspace or team does not open. */
export const slackTokenContext = (workspaceId: string, teamId: string) => `slack\n${workspaceId}\n${teamId}\ntoken`;

const auditRow = (workspaceId: string, actor: { memberId: string } | { userId: string | null }, action: string, metadata: Record<string, unknown>) => ({
  sql: `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
        VALUES (?1, ?2, 'user', ${'memberId' in actor ? '(SELECT user_id FROM workspace_members WHERE workspace_id = ?2 AND id = ?3)' : '?3'}, ?4, 'slack', ?2, ?5, ${DB_NOW_MS})`,
  binds: [newId('audit'), workspaceId, 'memberId' in actor ? actor.memberId : actor.userId, action, JSON.stringify(metadata)],
});

/**
 * A reply or note written in Slack has a client message ID that starts with this, made from Slack's event ID, so that
 * Slack sending the event again stores nothing twice, and the posting job knows not to post it back to the thread.
 */
export const SLACK_CLIENT_PREFIX = 'slack:';

export function slackRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;
  const audit = (action: string, metadata: Record<string, unknown>) => {
    const row = auditRow(w, { memberId: ctx.memberId }, action, metadata);
    return d1.prepare(row.sql).bind(...row.binds);
  };

  return {
    async connection(): Promise<SlackConnectionWithToken | null> {
      const raw = await d1.prepare(`SELECT ${CONNECTION} FROM slack_connections WHERE workspace_id = ?1`).bind(w).first<RawConnection>();
      return raw ? toConnection(raw) : null;
    },

    async channels(): Promise<SlackChannelRow[]> {
      const { results } = await d1
        .prepare(`SELECT website_id AS websiteId, channel_id AS channelId, channel_name AS channelName FROM slack_channels WHERE workspace_id = ?1 ORDER BY website_id`)
        .bind(w)
        .all<SlackChannelRow>();
      return results;
    },

    /** An Add to Slack under way, for the person asking. Only the state's hash is kept. */
    async saveState(stateHash: string, userId: string, expiresAt: number): Promise<void> {
      await d1.prepare(`INSERT INTO slack_oauth_states (state_hash, workspace_id, user_id, expires_at) VALUES (?1, ?2, ?3, ?4)`).bind(stateHash, w, userId, expiresAt).run();
    },

    websiteExists(websiteId: string): Promise<boolean> {
      return d1
        .prepare(`SELECT 1 AS ok FROM websites WHERE workspace_id = ?1 AND id = ?2`)
        .bind(w, websiteId)
        .first<{ ok: number }>()
        .then((row) => row !== null);
    },

    /** False if the website is not this workspace's, or the workspace has no connection. */
    async setChannel(websiteId: string, channel: { id: string; name: string } | null): Promise<boolean> {
      if (channel === null) {
        await d1.batch([
          audit('slack.channel_cleared', { websiteId }),
          d1.prepare(`DELETE FROM slack_channels WHERE workspace_id = ?1 AND website_id = ?2`).bind(w, websiteId),
        ]);
        return true;
      }
      const [written] = await d1.batch([
        d1
          .prepare(
            `INSERT INTO slack_channels (workspace_id, website_id, channel_id, channel_name, created_at)
             SELECT ?1, ?2, ?3, ?4, ${DB_NOW_MS}
              WHERE EXISTS (SELECT 1 FROM websites WHERE workspace_id = ?1 AND id = ?2)
                AND EXISTS (SELECT 1 FROM slack_connections WHERE workspace_id = ?1)
             ON CONFLICT (workspace_id, website_id) DO UPDATE SET channel_id = excluded.channel_id, channel_name = excluded.channel_name`,
          )
          .bind(w, websiteId, channel.id, channel.name),
        audit('slack.channel_set', { websiteId, channel: channel.name }),
      ]);
      return written?.meta.changes === 1;
    },

    /** Everything Slack: the connection, its channels and threads. Returns the team's name, or null if none was connected. */
    async remove(): Promise<string | null> {
      const current = await this.connection();
      if (!current) return null;
      await d1.batch([
        audit('slack.disconnected', { team: current.teamName }),
        d1.prepare(`DELETE FROM slack_threads WHERE workspace_id = ?1`).bind(w),
        d1.prepare(`DELETE FROM slack_channels WHERE workspace_id = ?1`).bind(w),
        d1.prepare(`DELETE FROM slack_connections WHERE workspace_id = ?1`).bind(w),
      ]);
      return current.teamName;
    },
  };
}

/** Uses an Add to Slack state once: it is gone whether or not it was still in time. */
export async function consumeSlackState(database: Database, stateHash: string): Promise<{ workspaceId: string; userId: string } | null> {
  const row = await rawHandle(database)
    .prepare(`DELETE FROM slack_oauth_states WHERE state_hash = ?1 RETURNING workspace_id AS workspaceId, user_id AS userId, expires_at AS expiresAt`)
    .bind(stateHash)
    .first<{ workspaceId: string; userId: string; expiresAt: number }>();
  return row && row.expiresAt > Date.now() ? { workspaceId: row.workspaceId, userId: row.userId } : null;
}

/** Whether the person is still a supervisor of the workspace, as when they started Add to Slack. */
export async function isWorkspaceSupervisor(database: Database, workspaceId: string, userId: string): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT 1 AS ok FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ?1 AND m.user_id = ?2 AND ${effectiveRole('m')} = 'supervisor' AND m.status = 'active' AND m.removed_at IS NULL AND u.disabled_at IS NULL`,
    )
    .bind(workspaceId, userId)
    .first<{ ok: number }>();
  return row !== null;
}

/**
 * The workspace's connection, made or replaced. Another Slack workspace's channels and threads mean nothing in this
 * one, so they go when the team changes.
 */
export async function saveSlackConnection(
  database: Database,
  input: { workspaceId: string; teamId: string; teamName: string; botUserId: string; token: string; keyVersion: number; userId: string },
): Promise<void> {
  const d1 = rawHandle(database);
  const w = input.workspaceId;
  const row = auditRow(w, { userId: input.userId }, 'slack.connected', { team: input.teamName });
  const otherTeam = `EXISTS (SELECT 1 FROM slack_connections WHERE workspace_id = ?1 AND team_id <> ?2)`;
  await d1.batch([
    d1.prepare(`DELETE FROM slack_threads WHERE workspace_id = ?1 AND ${otherTeam}`).bind(w, input.teamId),
    d1.prepare(`DELETE FROM slack_channels WHERE workspace_id = ?1 AND ${otherTeam}`).bind(w, input.teamId),
    d1
      .prepare(
        `INSERT INTO slack_connections (workspace_id, team_id, team_name, bot_user_id, token_sealed, key_version, connected_by_user_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ${DB_NOW_MS})
         ON CONFLICT (workspace_id) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name, bot_user_id = excluded.bot_user_id,
           token_sealed = excluded.token_sealed, key_version = excluded.key_version, connected_by_user_id = excluded.connected_by_user_id, created_at = excluded.created_at`,
      )
      .bind(w, input.teamId, input.teamName, input.botUserId, input.token, input.keyVersion, input.userId),
    d1.prepare(row.sql).bind(...row.binds),
  ]);
}

/** Slack said the token is no good any more: the app was removed there, or the workspace closed. */
export async function forgetSlackConnection(database: Database, workspaceId: string, teamId: string): Promise<void> {
  const d1 = rawHandle(database);
  const same = `EXISTS (SELECT 1 FROM slack_connections WHERE workspace_id = ?1 AND team_id = ?2)`;
  await d1.batch([
    d1.prepare(`DELETE FROM slack_threads WHERE workspace_id = ?1 AND ${same}`).bind(workspaceId, teamId),
    d1.prepare(`DELETE FROM slack_channels WHERE workspace_id = ?1 AND ${same}`).bind(workspaceId, teamId),
    d1.prepare(`DELETE FROM slack_connections WHERE workspace_id = ?1 AND team_id = ?2`).bind(workspaceId, teamId),
  ]);
}

export async function slackConnectionFor(database: Database, workspaceId: string): Promise<SlackConnectionWithToken | null> {
  const raw = await rawHandle(database).prepare(`SELECT ${CONNECTION} FROM slack_connections WHERE workspace_id = ?1`).bind(workspaceId).first<RawConnection>();
  return raw ? toConnection(raw) : null;
}

/** The channel a conversation is posted to: null without a connection, a channel for its website, or if it is spam. */
export async function slackChannelForConversation(database: Database, workspaceId: string, conversationId: string): Promise<string | null> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT sc.channel_id AS channelId FROM conversations c
         JOIN slack_channels sc ON sc.workspace_id = c.workspace_id AND sc.website_id = c.website_id
         JOIN slack_connections k ON k.workspace_id = c.workspace_id
        WHERE c.workspace_id = ?1 AND c.id = ?2 AND c.spam_at IS NULL`,
    )
    .bind(workspaceId, conversationId)
    .first<{ channelId: string }>();
  return row?.channelId ?? null;
}

export interface SlackThreadLease {
  channelId: string;
  threadTs: string | null;
  postedSeq: number;
}

/**
 * One job at a time posts a conversation's thread. The lease is taken in one statement, so two jobs cannot both have
 * it; one that dies holding it lets it lapse after `leaseMs`. Null while another job has it.
 */
export async function leaseSlackThread(database: Database, workspaceId: string, conversationId: string, channelId: string, leaseMs: number): Promise<SlackThreadLease | null> {
  const d1 = rawHandle(database);
  const [, leased] = await d1.batch([
    d1
      .prepare(`INSERT INTO slack_threads (workspace_id, conversation_id, channel_id, created_at) VALUES (?1, ?2, ?3, ${DB_NOW_MS}) ON CONFLICT (workspace_id, conversation_id) DO NOTHING`)
      .bind(workspaceId, conversationId, channelId),
    d1
      .prepare(
        `UPDATE slack_threads SET lease_until = ${DB_NOW_MS} + ?3
          WHERE workspace_id = ?1 AND conversation_id = ?2 AND (lease_until IS NULL OR lease_until < ${DB_NOW_MS})
        RETURNING channel_id AS channelId, thread_ts AS threadTs, posted_seq AS postedSeq`,
      )
      .bind(workspaceId, conversationId, leaseMs),
  ]);
  return (leased?.results[0] as SlackThreadLease | undefined) ?? null;
}

/** After each post: how far the thread is, and its timestamp once the conversation's message is in Slack. */
export async function advanceSlackThread(database: Database, workspaceId: string, conversationId: string, input: { postedSeq: number; threadTs?: string }): Promise<void> {
  await rawHandle(database)
    .prepare(`UPDATE slack_threads SET posted_seq = MAX(posted_seq, ?3), thread_ts = COALESCE(thread_ts, ?4) WHERE workspace_id = ?1 AND conversation_id = ?2`)
    .bind(workspaceId, conversationId, input.postedSeq, input.threadTs ?? null)
    .run();
}

export async function releaseSlackThread(database: Database, workspaceId: string, conversationId: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE slack_threads SET lease_until = NULL WHERE workspace_id = ?1 AND conversation_id = ?2`).bind(workspaceId, conversationId).run();
}

export interface SlackConversation {
  contactName: string | null;
  channel: string;
}

export interface SlackMessage {
  seq: number;
  createdAt: number;
  /** Written in Slack (step 3): it is in the thread already, so it is not posted again. */
  fromSlack: boolean;
  senderType: 'visitor' | 'member' | 'system';
  senderName: string | null;
  assistant: boolean;
  visibility: 'public' | 'internal';
  type: string;
  content: string;
  filenames: string[];
}

export async function slackConversation(database: Database, workspaceId: string, conversationId: string): Promise<SlackConversation | null> {
  return rawHandle(database)
    .prepare(
      `SELECT ct.name AS contactName, COALESCE(c.channel_kind, c.channel) AS channel FROM conversations c
         LEFT JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
        WHERE c.workspace_id = ?1 AND c.id = ?2`,
    )
    .bind(workspaceId, conversationId)
    .first<SlackConversation>();
}

/** The conversation's messages after `afterSeq`, in order, with who wrote each and its files' names. */
export async function slackMessagesAfter(database: Database, workspaceId: string, conversationId: string, afterSeq: number, limit: number): Promise<SlackMessage[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT m.seq, m.created_at AS createdAt, m.sender_type AS senderType,
              (m.sender_type = 'member' AND m.client_message_id LIKE '${SLACK_CLIENT_PREFIX}%') AS fromSlack, m.visibility, m.message_type AS type, m.content,
              CASE WHEN m.sender_type = 'member' THEN u.name WHEN m.sender_type = 'visitor' THEN ct.name END AS senderName,
              m.assistant_id IS NOT NULL AS assistant,
              (SELECT json_group_array(a.filename) FROM attachments a WHERE a.workspace_id = m.workspace_id AND a.message_id = m.id) AS filenames
         FROM messages m
         JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
         LEFT JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
         LEFT JOIN workspace_members sm ON m.sender_type = 'member' AND sm.workspace_id = m.workspace_id AND sm.id = m.sender_id
         LEFT JOIN users u ON u.id = sm.user_id
        WHERE m.workspace_id = ?1 AND m.conversation_id = ?2 AND m.seq > ?3
        ORDER BY m.seq LIMIT ?4`,
    )
    .bind(workspaceId, conversationId, afterSeq, limit)
    .all<Omit<SlackMessage, 'assistant' | 'filenames' | 'fromSlack'> & { assistant: number; fromSlack: number; filenames: string | null }>();
  return results.map((row) => ({ ...row, assistant: row.assistant === 1, fromSlack: row.fromSlack === 1, filenames: row.filenames ? (JSON.parse(row.filenames) as (string | null)[]).filter((name): name is string => typeof name === 'string') : [] }));
}

// ---------- Step 3: what Slack sends ----------

/** Keeps a key for an event Slack sent. False if it was kept before: Slack sent it again, and it was acted on once. */
export async function recordSlackEvent(database: Database, key: string): Promise<boolean> {
  const result = await rawHandle(database).prepare(`INSERT INTO slack_events (event_id, created_at) VALUES (?1, ${DB_NOW_MS}) ON CONFLICT (event_id) DO NOTHING`).bind(key).run();
  return result.meta.changes === 1;
}

/** The conversation a Slack thread belongs to, with its workspace's connection to that Slack team. */
export async function slackThreadFor(
  database: Database,
  input: { teamId: string; channelId: string; threadTs: string },
): Promise<{ conversationId: string; connection: SlackConnectionWithToken } | null> {
  const raw = await rawHandle(database)
    .prepare(
      `SELECT t.conversation_id AS conversationId, k.workspace_id AS workspaceId, k.team_id AS teamId, k.team_name AS teamName, k.bot_user_id AS botUserId,
              k.created_at AS createdAt, k.token_sealed AS token, k.key_version AS keyVersion
         FROM slack_threads t JOIN slack_connections k ON k.workspace_id = t.workspace_id
        WHERE t.channel_id = ?2 AND t.thread_ts = ?3 AND k.team_id = ?1
        LIMIT 1`,
    )
    .bind(input.teamId, input.channelId, input.threadTs)
    .first<RawConnection & { conversationId: string }>();
  return raw ? { conversationId: raw.conversationId, connection: toConnection(raw) } : null;
}

/** Every workspace connected to a Slack team, which removing the app from that team disconnects. */
export async function slackConnectionsForTeam(database: Database, teamId: string): Promise<SlackConnectionWithToken[]> {
  const { results } = await rawHandle(database).prepare(`SELECT ${CONNECTION} FROM slack_connections WHERE team_id = ?1`).bind(teamId).all<RawConnection>();
  return results.map(toConnection);
}

/** Slack said OpenChat was removed from the team, or its tokens revoked: each connection goes, with an audit row by the system. */
export async function forgetSlackTeam(database: Database, teamId: string, reason: string): Promise<number> {
  const d1 = rawHandle(database);
  const connections = await slackConnectionsForTeam(database, teamId);
  for (const connection of connections) {
    const w = connection.workspaceId;
    const same = `EXISTS (SELECT 1 FROM slack_connections WHERE workspace_id = ?1 AND team_id = ?2)`;
    await d1.batch([
      d1
        .prepare(
          `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
           SELECT ?3, ?1, 'system', NULL, 'slack.removed_in_slack', 'slack', ?1, json_object('team', ?4, 'reason', ?5), ${DB_NOW_MS} WHERE ${same}`,
        )
        .bind(w, teamId, newId('audit'), connection.teamName, reason),
      d1.prepare(`DELETE FROM slack_threads WHERE workspace_id = ?1 AND ${same}`).bind(w, teamId),
      d1.prepare(`DELETE FROM slack_channels WHERE workspace_id = ?1 AND ${same}`).bind(w, teamId),
      d1.prepare(`DELETE FROM slack_connections WHERE workspace_id = ?1 AND team_id = ?2`).bind(w, teamId),
    ]);
  }
  return connections.length;
}

/**
 * The member of the workspace whose account has this email address, if they may act: an active member, not removed,
 * whose account is not disabled. The context is theirs, so whatever they do from Slack meets their role's rules.
 */
export async function slackMemberByEmail(database: Database, workspaceId: string, email: string): Promise<{ ctx: WorkspaceContext; userId: string; name: string } | null> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT m.id AS memberId, ${effectiveRole('m')} AS role, u.id AS userId, u.name AS name
         FROM users u JOIN workspace_members m ON m.user_id = u.id
        WHERE u.email = ?2 AND m.workspace_id = ?1 AND m.status = 'active' AND m.removed_at IS NULL AND u.disabled_at IS NULL`,
    )
    .bind(workspaceId, email)
    .first<{ memberId: string; role: WorkspaceContext['role']; userId: string; name: string }>();
  return row ? { ctx: { workspaceId, memberId: row.memberId, role: row.role } as WorkspaceContext, userId: row.userId, name: row.name } : null;
}

/** What a member did from Slack, in the audit log as theirs, from Slack. */
export async function auditFromSlack(database: Database, workspaceId: string, userId: string, action: string, conversationId: string): Promise<void> {
  await rawHandle(database)
    .prepare(
      `INSERT INTO audit_log (id, workspace_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
       VALUES (?1, ?2, 'user', ?3, ?4, 'conversation', ?5, json_object('via', 'slack'), ${DB_NOW_MS})`,
    )
    .bind(newId('audit'), workspaceId, userId, action, conversationId)
    .run();
}

export interface SlackConversationEvent {
  id: string;
  createdAt: number;
  type: 'assigned' | 'status_changed';
  actorType: 'visitor' | 'member' | 'system';
  actorName: string | null;
  /** For `assigned`: who, by name, or null for nobody. */
  assigneeName: string | null;
  assigned: boolean;
  /** For `status_changed`. */
  status: string | null;
}

/** Assignment and status changes after the last one posted, oldest first. */
export async function slackEventsAfter(database: Database, workspaceId: string, conversationId: string, limit: number): Promise<SlackConversationEvent[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT e.id, e.created_at AS createdAt, e.event_type AS type, e.actor_type AS actorType,
              CASE WHEN e.actor_type = 'member' THEN au.name END AS actorName,
              json_extract(e.metadata_json, '$.assignedMemberId') IS NOT NULL AS assigned,
              tu.name AS assigneeName,
              json_extract(e.metadata_json, '$.status') AS status
         FROM conversation_events e
         JOIN slack_threads t ON t.workspace_id = e.workspace_id AND t.conversation_id = e.conversation_id
         LEFT JOIN workspace_members am ON e.actor_type = 'member' AND am.workspace_id = e.workspace_id AND am.id = e.actor_id
         LEFT JOIN users au ON au.id = am.user_id
         LEFT JOIN workspace_members tm ON tm.workspace_id = e.workspace_id AND tm.id = json_extract(e.metadata_json, '$.assignedMemberId')
         LEFT JOIN users tu ON tu.id = tm.user_id
        WHERE e.workspace_id = ?1 AND e.conversation_id = ?2 AND e.event_type IN ('assigned', 'status_changed')
          AND (t.events_at IS NULL OR (e.created_at, e.id) > (t.events_at, t.events_id))
        ORDER BY e.created_at, e.id LIMIT ?3`,
    )
    .bind(workspaceId, conversationId, limit)
    .all<Omit<SlackConversationEvent, 'assigned'> & { assigned: number }>();
  return results.map((row) => ({ ...row, assigned: row.assigned === 1 }));
}

export async function advanceSlackEvents(database: Database, workspaceId: string, conversationId: string, event: { createdAt: number; id: string }): Promise<void> {
  await rawHandle(database)
    .prepare(
      `UPDATE slack_threads SET events_at = ?3, events_id = ?4
        WHERE workspace_id = ?1 AND conversation_id = ?2 AND (events_at IS NULL OR (events_at, events_id) < (?3, ?4))`,
    )
    .bind(workspaceId, conversationId, event.createdAt, event.id)
    .run();
}

/** Whether the conversation's message is in Slack already. */
export async function slackThreadPosted(database: Database, workspaceId: string, conversationId: string): Promise<boolean> {
  const row = await rawHandle(database)
    .prepare(`SELECT 1 AS ok FROM slack_threads WHERE workspace_id = ?1 AND conversation_id = ?2 AND thread_ts IS NOT NULL`)
    .bind(workspaceId, conversationId)
    .first<{ ok: number }>();
  return row !== null;
}

/** Forgets an event key, when it could not be queued: Slack sends it again, and it is taken then. */
export async function forgetSlackEvent(database: Database, key: string): Promise<void> {
  await rawHandle(database).prepare(`DELETE FROM slack_events WHERE event_id = ?1`).bind(key).run();
}
