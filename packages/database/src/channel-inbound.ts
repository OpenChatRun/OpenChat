/**
 * A customer's message from a channel whose conversations live in `channel_kind`: Messenger and Instagram (ADR-0027,
 * ADR-0028) and Telegram (ADR-0036). The channel delivers at least once and may deliver at the same time, so the write
 * converges: a new conversation's ID is derived from the one before it, and the channel's own message ID is the
 * client message ID.
 */
import { deterministicId, newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';
import { routeNewConversationStatement } from './internal/routing';
import { contactBlockedSql, isContactBlocked, liveContactSql } from './contact-merge';

export type InboundChannelKind = 'messenger' | 'instagram' | 'telegram';

export interface ChannelMessageInput {
  workspaceId: string;
  websiteId: string;
  channel: InboundChannelKind;
  contactId: string;
  /** The channel identity that sent it. */
  identityId: string;
  /** The channel's message ID, the idempotency key within the contact's conversations. */
  clientMessageId: string;
  content: string;
  /** Stored on the message, under the channel's own key. */
  metadata?: Record<string, unknown> | undefined;
  /** The customer's language, kept only if the conversation has none yet (ADR-0024). */
  visitorLanguage?: string | undefined;
}

export type ChannelReceiveResult =
  | { outcome: 'created' | 'replayed'; conversationId: string; messageId: string; conversationCreated: boolean }
  /** No new conversation could be made, because the installation refused it in SQL, as Cloud's free allowance does. */
  | { outcome: 'refused' }
  /** A member blocked them (ADR-0045): the message is dropped, and nobody is told. */
  | { outcome: 'blocked' };

/** Into the customer's newest open or pending conversation on this channel and website, or a new one. A resolved one is not reopened. */
export async function receiveChannelMessage(database: Database, input: ChannelMessageInput): Promise<ChannelReceiveResult> {
  const d1 = rawHandle(database);
  const w = input.workspaceId;
  const { channel } = input;

  const seen = await d1
    .prepare(
      `SELECT m.id, m.conversation_id AS conversationId FROM messages m
        WHERE m.workspace_id = ?1 AND m.conversation_id IN (SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2) AND m.client_message_id = ?3 LIMIT 1`,
    )
    .bind(w, input.contactId, input.clientMessageId)
    .first<{ id: string; conversationId: string }>();
  if (seen) return { outcome: 'replayed', conversationId: seen.conversationId, messageId: seen.id, conversationCreated: false };

  const [open, newest] = await d1.batch<{ id: string }>([
    d1
      .prepare(
        `SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel_kind = ?4 AND status IN ('open', 'pending')
          ORDER BY last_message_at DESC, id DESC LIMIT 1`,
      )
      .bind(w, input.contactId, input.websiteId, channel),
    d1.prepare(`SELECT id FROM conversations WHERE workspace_id = ?1 AND contact_id = ?2 AND website_id = ?3 AND channel_kind = ?4 ORDER BY created_at DESC, id DESC LIMIT 1`).bind(w, input.contactId, input.websiteId, channel),
  ]);
  const current = open?.results[0]?.id;
  const conversationId = current ?? (await deterministicId('conversation', `${channel}|${input.websiteId}|${input.contactId}|${newest?.results[0]?.id ?? '-'}`));
  const messageId = newId('message');
  const createdOutboxId = newId('outbox');

  const statements = [
    ...(current
      ? []
      : [
          d1
            .prepare(
              `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel_kind, last_message_at, created_at, updated_at)
               SELECT ?1, ?2, ?3, ${liveContactSql('?2', '?4')}, ?5, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}
                WHERE NOT ${contactBlockedSql('?2', liveContactSql('?2', '?4'))} ON CONFLICT (id) DO NOTHING`,
            )
            .bind(conversationId, w, input.websiteId, input.contactId, channel),
        ]),
    ...messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId,
      clientMessageId: input.clientMessageId,
      sender: { type: 'visitor', id: input.identityId },
      type: 'text',
      content: input.content,
      ownerContactId: input.contactId,
      ...(input.visitorLanguage ? { visitorLanguage: input.visitorLanguage } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }),
    ...(current
      ? []
      : [
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?1, c.workspace_id, 'conversation.created', c.id, json_object('conversationId', c.id), ${DB_NOW_MS}
                 FROM conversations c WHERE c.workspace_id = ?2 AND c.id = ?3 AND c.last_message_seq = 1 AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ?4)`,
            )
            .bind(createdOutboxId, w, conversationId, messageId),
          // Last, so that the outbox row, which says whether the conversation was created, is the one before it.
          routeNewConversationStatement(d1, w, conversationId, createdOutboxId),
        ]),
  ];
  const results = await d1.batch(statements);
  const inserted = results[current ? 0 : 1]?.meta.changes === 1;
  if (inserted) return { outcome: 'created', conversationId, messageId, conversationCreated: !current && results[results.length - 2]?.meta.changes === 1 };
  const again = await d1.prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, conversationId, input.clientMessageId).first<{ id: string }>();
  if (!again) {
    if (await isContactBlocked(d1, w, input.contactId)) return { outcome: 'blocked' };
    if (!current && !(await d1.prepare(`SELECT 1 AS found FROM conversations WHERE workspace_id = ?1 AND id = ?2`).bind(w, conversationId).first())) return { outcome: 'refused' };
    throw new Error(`A ${channel} message was neither written nor found`);
  }
  return { outcome: 'replayed', conversationId, messageId: again.id, conversationCreated: false };
}
