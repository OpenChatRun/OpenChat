/**
 * Answers to reply emails (ADR-0029). An email has no signed-in user: the token in the address it was sent to names
 * the conversation, and these take what that token found.
 *
 * A mail server may deliver twice and a job may run twice, so the message's client ID comes from the email, and the
 * files' IDs from the message and their place in it.
 */
import { newId } from '@openchat/shared';
import { isContactBlocked } from './contact-merge';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { messageStatements } from './internal/message-statements';
import { HOUSEKEEPING } from './retention-repository';

/** One for each reply email. Only the hash of the token is kept. */
export async function createReplyAddress(database: Database, input: { workspaceId: string; conversationId: string; tokenHash: string }): Promise<void> {
  await rawHandle(database)
    .prepare(`INSERT INTO conversation_reply_addresses (token_hash, workspace_id, conversation_id, created_at) VALUES (?1, ?2, ?3, ${DB_NOW_MS}) ON CONFLICT (token_hash) DO NOTHING`)
    .bind(input.tokenHash, input.workspaceId, input.conversationId)
    .run();
}

export interface ReplyAddressTarget {
  workspaceId: string;
  conversationId: string;
}

/** The conversation a token was made for, or null: never made, expired, or gone with its conversation. */
export function replyAddressTarget(database: Database, tokenHash: string): Promise<ReplyAddressTarget | null> {
  return rawHandle(database)
    .prepare(
      `SELECT a.workspace_id AS workspaceId, a.conversation_id AS conversationId
         FROM conversation_reply_addresses a JOIN conversations c ON c.workspace_id = a.workspace_id AND c.id = a.conversation_id
        WHERE a.token_hash = ?1 AND c.status <> 'archived' AND a.created_at > ${DB_NOW_MS} - ?2`,
    )
    .bind(tokenHash, HOUSEKEEPING.replyAddressDays * 86_400_000)
    .first<ReplyAddressTarget>();
}

export interface EmailAnswerFile {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface EmailAnswerContext {
  contactId: string;
  /** The browser that last wrote in the conversation. The answer is written as theirs, since a message needs a sender. */
  visitorId: string;
  contactEmail: string | null;
}

/** Null if the conversation is gone, or was never a visitor's. */
export function emailAnswerContext(database: Database, target: ReplyAddressTarget): Promise<EmailAnswerContext | null> {
  return rawHandle(database)
    .prepare(
      `SELECT c.contact_id AS contactId, ct.email AS contactEmail,
              (SELECT m.sender_id FROM messages m WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.sender_type = 'visitor' ORDER BY m.seq DESC LIMIT 1) AS visitorId
         FROM conversations c JOIN contacts ct ON ct.workspace_id = c.workspace_id AND ct.id = c.contact_id
        WHERE c.workspace_id = ?1 AND c.id = ?2 AND COALESCE(c.channel_kind, c.channel) = 'web'`,
    )
    .bind(target.workspaceId, target.conversationId)
    .first<{ contactId: string; contactEmail: string | null; visitorId: string | null }>()
    .then((row) => (row?.visitorId ? { contactId: row.contactId, contactEmail: row.contactEmail, visitorId: row.visitorId } : null));
}

export interface EmailAnswerInput {
  /** From the token and the email's Message-ID: the idempotency key. */
  clientMessageId: string;
  content: string;
  /** The address it came from, when it is not the contact's. Shown to the team. */
  otherSender: string | null;
  /** Attachments that were refused: too many, or of a kind OpenChat does not store. */
  filesNotKept: number;
  /** Already in R2, under these keys. */
  files: EmailAnswerFile[];
}

/**
 * The answer, as a visitor's message in the conversation, with its files, in one batch. A resolved conversation
 * opens again, as for a message from the widget. `replayed` when this email is already there.
 */
export async function receiveEmailAnswer(database: Database, target: ReplyAddressTarget, context: EmailAnswerContext, input: EmailAnswerInput): Promise<{ outcome: 'created' | 'replayed' | 'gone' | 'blocked'; messageId?: string }> {
  const d1 = rawHandle(database);
  const { workspaceId: w, conversationId: c } = target;
  const find = () => d1.prepare(`SELECT id FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, c, input.clientMessageId).first<{ id: string }>();
  const seen = await find();
  if (seen) return { outcome: 'replayed', messageId: seen.id };

  const messageId = newId('message');
  const file = d1.prepare(
    `INSERT INTO attachments (id, workspace_id, conversation_id, message_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
     SELECT ?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, 'ready', 'visitor', ?8, ${DB_NOW_MS}
      WHERE EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?2 AND id = ?3)
     ON CONFLICT (id) DO NOTHING`,
  );
  const results = await d1.batch([
    ...input.files.map((f) => file.bind(f.id, w, c, f.storageKey, f.filename, f.contentType, f.size, context.visitorId)),
    ...messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId: c,
      clientMessageId: input.clientMessageId,
      sender: { type: 'visitor', id: context.visitorId },
      type: 'text',
      content: input.content,
      ownerContactId: context.contactId,
      metadata: { email: { ...(input.otherSender ? { from: input.otherSender } : {}), ...(input.filesNotKept > 0 ? { filesNotKept: input.filesNotKept } : {}) } },
      ...(input.files.length ? { attachmentIds: input.files.map((f) => f.id) } : {}),
    }),
  ]);
  if (results[input.files.length]?.meta.changes === 1) return { outcome: 'created', messageId };
  const again = await find();
  if (again) return { outcome: 'replayed', messageId: again.id };
  // Dropped quietly, since a member blocked them (ADR-0045), or the conversation has gone.
  return { outcome: (await isContactBlocked(d1, w, context.contactId)) ? 'blocked' : 'gone' };
}
