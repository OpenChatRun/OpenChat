import { newId } from '@openchat/shared';
import { DB_NOW_MS } from './handle';
import { contactBlockedSql, liveContactSql } from '../contact-merge';

/**
 * The shortest wait of the workspace's rules that look at quiet conversations, in the update below: follow-up email
 * rules for website conversations, and automation rules' time triggers (ADR-0040 step 2) for every channel. NULL with
 * no such rule enabled, which clears the time.
 */
const SHORTEST_FOLLOW_UP_WAIT_MS = `(SELECT MIN(json_extract(r.conditions_json, '$.inactiveMinutes')) * 60000 FROM automation_rules r
     WHERE r.workspace_id = ?4 AND r.enabled = 1
       AND (r.trigger_type IN ('conversation_quiet', 'waiting_for_customer')
            OR (r.trigger_type = 'conversation_inactive' AND COALESCE(conversations.channel_kind, conversations.channel) = 'web')))`;

/** Whether the workspace emails unread replies (ADR-0029), in the update below. */
const REPLY_EMAILS_ON = `(SELECT w.reply_email_enabled FROM workspaces w WHERE w.id = ?4) = 1`;
/** A reply is first looked at this long after it is sent. An earlier time already set is kept. */
const REPLY_EMAIL_FIRST_CHECK_MS = 60_000;

export interface MessageStatementsInput {
  id: string;
  workspaceId: string;
  conversationId: string;
  clientMessageId: string;
  sender: { type: 'visitor' | 'member' | 'system'; id: string | null };
  type: 'text' | 'image' | 'file' | 'system' | 'internal_note';
  content: string;
  /** Set for a visitor, so that the insert only applies to a conversation of theirs. */
  ownerContactId?: string;
  /**
   * Set for a widget visitor with `ownerContactId`: the insert also needs a website conversation of this website, so
   * that a merged contact's other channels and websites stay out of reach of their browser (ADR-0037).
   */
  ownerWebsiteId?: string;
  /** Unique. Files this sender uploaded to this conversation, and not yet on a message. */
  attachmentIds?: string[];
  /**
   * The AI assistant writing, as a system message (ADR-0022). The insert applies only if, at commit, the message it
   * answers is still the conversation's last, nobody has it, the assistant is still answering in it, and the
   * website's assistant is still on. `state` is what the conversation's assistant_state becomes.
   */
  assistant?: { id: string; answersSeq: number; state: 'answering' | 'handed_over'; metadata: Record<string, unknown> };
  /** The visitor's language (ADR-0024), kept only if the conversation has none yet. */
  visitorLanguage?: string | undefined;
  /** What a member wrote, when `content` is its translation for the visitor (ADR-0024). Kept as a translation. */
  original?: { language: string; content: string } | undefined;
  /** Stored on the message, such as a WhatsApp message's file still to fetch (ADR-0026). Not with `assistant`. */
  metadata?: Record<string, unknown> | undefined;
  /** Only into a conversation that is neither open nor pending at commit, as a greeting the visitor answered (ADR-0032). */
  onlyWhenClosed?: boolean;
  /** A widget visitor past their share of the AI today: carried on the outbox row, so dispatch leaves the AI out. */
  overShare?: OverShare | undefined;
  /**
   * A message an automation rule sends the customer (ADR-0040 step 2), as a system message: sent on the
   * conversation's channel as a member's reply is, and inserted only while the conversation has had fewer than
   * `perDay` messages from rules in the last 24 hours, counted in the same statement.
   */
  automationSend?: { perDay: number };
  /**
   * A chatbot flow's message (ADR-0042), as a system message: inserted only while the run is `running`, so that a
   * member who took over, or a time-out, stops what the flow still had to say. Sent on the conversation's channel.
   */
  flowRunId?: string;
}

/** A chatbot flow running or waiting in the conversation (ADR-0042), for a query with conversations as c. */
export const FLOW_ACTIVE = `EXISTS (SELECT 1 FROM flow_runs fr WHERE fr.workspace_id = c.workspace_id AND fr.conversation_id = c.id AND fr.state IN ('running', 'waiting'))`;

/** Messages from automation rules, for a query with conversations as c: the last 24 hours'. */
const AUTOMATION_SENT_TODAY = `(SELECT COUNT(*) FROM messages r WHERE r.workspace_id = c.workspace_id AND r.conversation_id = c.id AND r.sender_type = 'system'
      AND r.created_at > ${DB_NOW_MS} - 86400000 AND json_extract(r.metadata_json, '$.automation.ruleId') IS NOT NULL)`;

/** What a visitor's message may not have, being past the visitor's or their address's share of it today. */
export interface OverShare {
  assistant?: true;
  translation?: true;
}

/** The share flags on a `message.created` outbox row's payload, of a Worker that knows them or one that does not. */
export function overShareOf(payloadJson: string): OverShare {
  const payload = JSON.parse(payloadJson) as { overShare?: OverShare };
  return { ...(payload.overShare?.assistant === true ? { assistant: true } : {}), ...(payload.overShare?.translation === true ? { translation: true } : {}) };
}

/** Older than this and the sweep may be deleting it, so that a message can no longer claim it. */
export const ATTACHMENT_CLAIM_MS = 23 * 60 * 60 * 1000;

/** The files on a message, as JSON, for a query with messages as m. */
export const ATTACHMENTS_JSON = `(SELECT COALESCE(json_group_array(json_object('id', a.id, 'filename', a.filename, 'contentType', a.content_type, 'size', a.size)), '[]')
       FROM attachments a WHERE a.workspace_id = m.workspace_id AND a.message_id = m.id AND a.status = 'ready')`;

export interface AttachmentJson {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}


/**
 * Pattern 1 from docs/architecture/data-model.md: an idempotent insert. Later statements are guarded by the
 * fresh message ID, which exists only if the insert took effect, so a replay or a wrong owner changes
 * nothing. The insert is always first, so that callers can read whether it happened. A visitor's message
 * reopens a conversation, because someone has to see it. The insert also requires every named file to be
 * claimable, in SQL: a wrong ID means no message, rather than a message that lost its file. Nothing goes in from a
 * contact a member blocked (ADR-0045), nor to them from the assistant, a rule or a flow. A member can still write.
 */
export function messageStatements(d1: D1Database, input: MessageStatementsInput): D1PreparedStatement[] {
  const { id, workspaceId: w, conversationId: c } = input;
  const visibility = input.type === 'internal_note' ? 'internal' : 'public';
  const inserted = `EXISTS (SELECT 1 FROM messages m WHERE m.id = ?1)`;
  const attachmentIds = JSON.stringify(input.attachmentIds ?? []);
  const claimable = `a.workspace_id = c.workspace_id AND a.conversation_id = c.id AND a.message_id IS NULL AND a.status = 'ready'
                 AND a.uploaded_by_type = ?4 AND a.uploaded_by_id = ?5 AND a.created_at > ${DB_NOW_MS} - ${ATTACHMENT_CLAIM_MS}
                 AND a.id IN (SELECT value FROM json_each(?11))`;
  return [
    d1
      .prepare(
        `INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, client_message_id,
                               sender_type, sender_id, message_type, visibility, content, created_at, assistant_id, metadata_json, original_language)
         SELECT ?1, c.workspace_id, c.id, c.last_message_seq + 1,
                CASE WHEN ?2 = 'public' THEN c.last_public_seq + 1 END,
                ?3, ?4, ?5,
                CASE WHEN ?6 <> 'text' OR json_array_length(?11) = 0 THEN ?6
                     WHEN NOT EXISTS (SELECT 1 FROM attachments a WHERE ${claimable} AND a.content_type NOT LIKE 'image/%') THEN 'image'
                     ELSE 'file' END,
                ?2, ?7, ${DB_NOW_MS}, ?12,
                -- A reply on WhatsApp, Messenger or Instagram, by a member or the assistant, waits for the send job (ADR-0026 to 0028).
                CASE WHEN ?2 <> 'public' OR NOT (?4 = 'member' OR ?12 IS NOT NULL OR ?18 IS NOT NULL OR ?19 IS NOT NULL) THEN COALESCE(?13, '{}')
                     WHEN c.channel = 'whatsapp' THEN json_set(COALESCE(?13, '{}'), '$.whatsapp.delivery', 'sending')
                     WHEN c.channel_kind IN ('messenger', 'instagram') THEN json_set(COALESCE(?13, '{}'), '$.messenger.delivery', 'sending')
                     -- And on Telegram (ADR-0036 step 2).
                     WHEN c.channel_kind = 'telegram' THEN json_set(COALESCE(?13, '{}'), '$.telegram.delivery', 'sending')
                     -- And by email, in an email conversation (ADR-0030).
                     WHEN c.channel_kind = 'email' THEN json_set(COALESCE(?13, '{}'), '$.email.delivery', 'sending')
                     ELSE COALESCE(?13, '{}') END, ?15
           FROM conversations c WHERE c.workspace_id = ?8 AND c.id = ?9 AND (?10 IS NULL OR c.contact_id = ${liveContactSql('?8', '?10')})
            AND (?17 IS NULL OR (c.website_id = ?17 AND COALESCE(c.channel_kind, c.channel) = 'web'))
            AND (SELECT COUNT(*) FROM attachments a WHERE ${claimable}) = json_array_length(?11)
            AND (?12 IS NULL OR (c.last_message_seq = ?14 AND c.assigned_member_id IS NULL
                 AND (c.assistant_state IS NULL OR c.assistant_state = 'answering') AND NOT ${FLOW_ACTIVE}
                 AND EXISTS (SELECT 1 FROM assistant_settings s WHERE s.workspace_id = c.workspace_id AND s.id = ?12 AND s.website_id = c.website_id AND s.enabled = 1)))
            AND NOT ((?4 = 'visitor' OR ?12 IS NOT NULL OR ?18 IS NOT NULL OR ?19 IS NOT NULL) AND ${contactBlockedSql('c.workspace_id', 'c.contact_id')})
            AND (?16 IS NULL OR c.status NOT IN ('open', 'pending'))
            AND (?18 IS NULL OR ${AUTOMATION_SENT_TODAY} < ?18)
            AND (?19 IS NULL OR EXISTS (SELECT 1 FROM flow_runs fr WHERE fr.workspace_id = c.workspace_id AND fr.id = ?19 AND fr.conversation_id = c.id AND fr.state = 'running'))
         ON CONFLICT (workspace_id, conversation_id, client_message_id) DO NOTHING`,
      )
      .bind(
        id,
        visibility,
        input.clientMessageId,
        input.sender.type,
        input.sender.id,
        input.type,
        input.content,
        w,
        c,
        input.ownerContactId ?? null,
        attachmentIds,
        input.assistant?.id ?? null,
        input.assistant ? JSON.stringify(input.assistant.metadata) : input.metadata ? JSON.stringify(input.metadata) : null,
        input.assistant?.answersSeq ?? null,
        input.original?.language ?? null,
        input.onlyWhenClosed ? 1 : null,
        input.ownerWebsiteId ?? null,
        input.automationSend?.perDay ?? null,
        input.flowRunId ?? null,
      ),
    // Only with the message just inserted: a replay's ID matches nothing.
    d1
      .prepare(
        `INSERT INTO message_translations (workspace_id, message_id, language, content, model, created_at)
         SELECT workspace_id, id, ?2, ?3, 'original', ${DB_NOW_MS} FROM messages WHERE id = ?1 AND ?2 IS NOT NULL`,
      )
      .bind(id, input.original?.language ?? null, input.original?.content ?? null),
    d1
      .prepare(
        `UPDATE attachments SET message_id = ?1
          WHERE workspace_id = ?2 AND conversation_id = ?3 AND message_id IS NULL
            AND id IN (SELECT value FROM json_each(?4)) AND ${inserted}`,
      )
      .bind(id, w, c, attachmentIds),
    d1
      .prepare(
        `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, created_at)
         SELECT ?2, workspace_id, id, 'reopened', 'visitor', ?3, ${DB_NOW_MS} FROM conversations
          WHERE workspace_id = ?4 AND id = ?5 AND status <> 'open' AND ?6 = 'visitor' AND ${inserted}`,
      )
      .bind(id, newId('event'), input.sender.id, w, c, input.sender.type),
    // A member's reply ends a chatbot flow (ADR-0042), as it ends the assistant's part: the flow says nothing more.
    d1
      .prepare(
        `UPDATE flow_runs SET state = 'taken_over', due_at = NULL, ended_at = ${DB_NOW_MS}, updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?2 AND conversation_id = ?3 AND state IN ('running', 'waiting') AND ?4 = 'member' AND ?5 = 'public' AND ${inserted}`,
      )
      .bind(id, w, c, input.sender.type, visibility),
    // Before the update below changes it: a colleague stepping in ends the assistant's part, and the inbox hears.
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?2, workspace_id, 'conversation.updated', id, json_object('conversationId', id), ${DB_NOW_MS} FROM conversations
          WHERE workspace_id = ?3 AND id = ?4 AND assistant_state = 'answering' AND ?5 = 'member' AND ${inserted}`,
      )
      .bind(id, newId('outbox'), w, c, input.sender.type),
    d1
      .prepare(
        `UPDATE conversations
            SET last_message_seq = last_message_seq + 1,
                last_public_seq = last_public_seq + CASE WHEN ?2 = 'public' THEN 1 ELSE 0 END,
                last_message_at = ${DB_NOW_MS},
                last_visitor_message_at = CASE WHEN ?3 = 'visitor' THEN ${DB_NOW_MS} ELSE last_visitor_message_at END,
                last_agent_message_at = CASE WHEN ?3 = 'member' AND ?2 = 'public' THEN ${DB_NOW_MS} ELSE last_agent_message_at END,
                next_automation_at = CASE WHEN ?2 = 'public' THEN ${DB_NOW_MS} + ${SHORTEST_FOLLOW_UP_WAIT_MS} ELSE next_automation_at END,
                next_reply_email_at = CASE WHEN ?2 = 'public' AND ?3 <> 'visitor' AND COALESCE(channel_kind, channel) = 'web' AND ${REPLY_EMAILS_ON}
                                           THEN COALESCE(next_reply_email_at, ${DB_NOW_MS} + ${REPLY_EMAIL_FIRST_CHECK_MS}) ELSE next_reply_email_at END,
                status = CASE WHEN ?3 = 'visitor' THEN 'open' ELSE status END,
                assistant_state = CASE WHEN ?6 IS NOT NULL THEN ?6
                                       WHEN ?3 = 'member' AND (assistant_state IS NULL OR assistant_state = 'answering') THEN 'stopped'
                                       ELSE assistant_state END,
                visitor_language = COALESCE(visitor_language, ?7),
                version = version + 1,
                updated_at = ${DB_NOW_MS}
          WHERE workspace_id = ?4 AND id = ?5 AND ${inserted}`,
      )
      .bind(id, visibility, input.sender.type, w, c, input.assistant?.state ?? null, input.visitorLanguage ?? null),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?2, m.workspace_id, 'message.created', m.id,
                json_patch(json_object('messageId', m.id, 'conversationId', m.conversation_id), ?3), ${DB_NOW_MS}
           FROM messages m WHERE m.id = ?1`,
      )
      .bind(id, newId('outbox'), input.overShare && (input.overShare.assistant || input.overShare.translation) ? JSON.stringify({ overShare: input.overShare }) : '{}'),
  ];
}
