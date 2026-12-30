/** What the Analytics page counts: the conversations a workspace started in a period, and the team's replies in them. */
import { rawHandle, type Database } from './internal/handle';
import type { WorkspaceContext } from './context';

export interface AnalyticsConversationRow {
  createdAt: number;
  status: 'open' | 'pending' | 'resolved' | 'archived';
  /** When a person first answered the visitor. Not the AI assistant, and not a note. */
  firstReplyAt: number | null;
  /** 1 when the AI assistant wrote in it. */
  assistant: number;
  rating: 'good' | 'bad' | null;
  /** The website's greeting it opened with, which the visitor answered (ADR-0032). */
  greetingId: string | null;
}

/** Response-time outcomes (ADR-0041) of the period's conversations, by target, team and kind. */
export interface AnalyticsTargetRow {
  targetId: string;
  targetName: string;
  teamId: string | null;
  kind: 'first_reply' | 'next_reply' | 'resolution';
  met: number;
  missed: number;
}

export interface AnalyticsMemberRow {
  memberId: string;
  replies: number;
  conversations: number;
}

/** A period with more than this is counted up to here, oldest first, and says so. */
export const ANALYTICS_MAX_CONVERSATIONS = 10_000;

/** ?5 is a team, or null for every conversation: by the team they have now, not the one they started in (ADR-0031). */
const COHORT = `SELECT id, workspace_id, created_at, status, visitor_rating, team_id FROM conversations WHERE workspace_id = ?1 AND spam_at IS NULL AND created_at >= ?2 AND created_at < ?3 AND (?5 IS NULL OR team_id = ?5) ORDER BY created_at LIMIT`;
const BY_A_PERSON = `m.sender_type = 'member' AND m.visibility = 'public' AND m.assistant_id IS NULL`;

/** A conversation's row of what moved to file storage (ADR-0049), for a query with conversations as c. Its messages are not in D1, so each number is put together from both. */
const STORED = (column: string) => `(SELECT cs.${column} FROM conversation_storage cs WHERE cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id)`;

const CONVERSATIONS = `SELECT c.created_at AS createdAt, c.status, c.visitor_rating AS rating,
  (SELECT MIN(at) FROM (SELECT MIN(m.created_at) AS at FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND ${BY_A_PERSON}
                        UNION ALL SELECT ${STORED('first_reply_at')})) AS firstReplyAt,
  (EXISTS (SELECT 1 FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.assistant_id IS NOT NULL) OR COALESCE(${STORED('assistant')}, 0) = 1) AS assistant,
  COALESCE((SELECT json_extract(m.metadata_json, '$.greeting.id') FROM messages m
  WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.seq = 1 AND m.sender_type = 'system'), ${STORED('greeting_id')}) AS greetingId
  FROM`;

export function analyticsRepository(database: Database, ctx: WorkspaceContext) {
  const d1 = rawHandle(database);
  return {
    /** The same conversations' own numbers for another period, to compare with. */
    async conversations(from: number, to: number, team: string | null = null): Promise<{ rows: AnalyticsConversationRow[]; truncated: boolean }> {
      const { results } = await d1.prepare(`${CONVERSATIONS} (${COHORT} ?4) c`).bind(ctx.workspaceId, from, to, ANALYTICS_MAX_CONVERSATIONS + 1, team).all<AnalyticsConversationRow>();
      return { rows: results.slice(0, ANALYTICS_MAX_CONVERSATIONS), truncated: results.length > ANALYTICS_MAX_CONVERSATIONS };
    },

    /** One batch, so both answers are of the same moment. */
    async period(
      from: number,
      to: number,
      team: string | null = null,
    ): Promise<{ conversations: AnalyticsConversationRow[]; members: AnalyticsMemberRow[]; truncated: boolean; templates: { category: string; sent: number }[]; targets: AnalyticsTargetRow[] }> {
      const [conversations, members, templates, targets] = await d1.batch([
        d1
          .prepare(
            `${CONVERSATIONS} (${COHORT} ?4) c`,
          )
          .bind(ctx.workspaceId, from, to, ANALYTICS_MAX_CONVERSATIONS + 1, team),
        d1
          .prepare(
            // Replies still in D1, and those counted when their messages moved to file storage (ADR-0049).
            `SELECT memberId, SUM(replies) AS replies, COUNT(DISTINCT conversationId) AS conversations FROM (
               SELECT m.sender_id AS memberId, 1 AS replies, m.conversation_id AS conversationId
                 FROM (${COHORT} ?4) c
                 JOIN messages m ON m.workspace_id = c.workspace_id AND m.conversation_id = c.id
                WHERE ${BY_A_PERSON} AND m.sender_id IS NOT NULL
               UNION ALL
               SELECT r.key, r.value, cs.conversation_id
                 FROM (${COHORT} ?4) c
                 JOIN conversation_storage cs ON cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id, json_each(cs.member_replies_json) r)
              GROUP BY memberId ORDER BY replies DESC, memberId`,
          )
          .bind(ctx.workspaceId, from, to, ANALYTICS_MAX_CONVERSATIONS, team),
        // WhatsApp templates sent in the period (ADR-0034), whichever conversation: what Meta bills for. Failed ones are not.
        d1
          .prepare(
            `SELECT json_extract(m.metadata_json, '$.whatsapp.template.category') AS category, COUNT(*) AS sent
               FROM messages m
              WHERE m.workspace_id = ?1 AND m.created_at >= ?2 AND m.created_at < ?3
                AND json_extract(m.metadata_json, '$.whatsapp.template.name') IS NOT NULL
                AND COALESCE(json_extract(m.metadata_json, '$.whatsapp.delivery'), '') <> 'failed'
                AND (?4 IS NULL OR EXISTS (SELECT 1 FROM conversations c WHERE c.workspace_id = m.workspace_id AND c.id = m.conversation_id AND c.team_id = ?4))
              GROUP BY category`,
          )
          .bind(ctx.workspaceId, from, to, team),
        // Each clock's outcome once (response_target_events_conversation_idx). A deleted target keeps its name here.
        d1
          .prepare(
            `SELECT e.target_id AS targetId, MAX(e.target_name) AS targetName, c.team_id AS teamId, e.kind,
                    SUM(e.outcome = 'met') AS met, SUM(e.outcome = 'missed') AS missed
               FROM (${COHORT} ?4) c
               JOIN response_target_events e ON e.workspace_id = c.workspace_id AND e.conversation_id = c.id
              GROUP BY e.target_id, c.team_id, e.kind`,
          )
          .bind(ctx.workspaceId, from, to, ANALYTICS_MAX_CONVERSATIONS, team),
      ]);
      const rows = conversations!.results as unknown as AnalyticsConversationRow[];
      return {
        conversations: rows.slice(0, ANALYTICS_MAX_CONVERSATIONS),
        members: members!.results as unknown as AnalyticsMemberRow[],
        truncated: rows.length > ANALYTICS_MAX_CONVERSATIONS,
        templates: templates!.results as unknown as { category: string; sent: number }[],
        targets: targets!.results as unknown as AnalyticsTargetRow[],
      };
    },
  };
}
