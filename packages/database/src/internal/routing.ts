import { DB_NOW_MS } from './handle';

/**
 * Puts a conversation that has just started in the team of the first routing rule it matches (ADR-0031 step 2). It
 * runs in the batch that creates the conversation, after its first message, and only if that batch wrote the
 * `conversation.created` outbox row `outboxId`, so a retry or a later message never routes it again. A language
 * rule matches the language and its regional forms: `en` matches `en-GB`.
 */
export function routeNewConversationStatement(d1: D1Database, workspaceId: string, conversationId: string, outboxId: string): D1PreparedStatement {
  return d1
    .prepare(
      `UPDATE conversations
          SET team_id = (SELECT r.team_id FROM routing_rules r
                          WHERE r.workspace_id = conversations.workspace_id
                            AND (r.website_id IS NULL OR r.website_id = conversations.website_id)
                            AND (r.channel IS NULL OR r.channel = COALESCE(conversations.channel_kind, conversations.channel))
                            AND (r.language IS NULL OR lower(conversations.visitor_language) = lower(r.language)
                                 OR lower(conversations.visitor_language) LIKE lower(r.language) || '-%')
                          ORDER BY r.position LIMIT 1),
              updated_at = ${DB_NOW_MS}
        WHERE workspace_id = ?1 AND id = ?2 AND team_id IS NULL
          AND EXISTS (SELECT 1 FROM outbox WHERE id = ?3)
          AND EXISTS (SELECT 1 FROM routing_rules WHERE workspace_id = ?1)`,
    )
    .bind(workspaceId, conversationId, outboxId);
}
