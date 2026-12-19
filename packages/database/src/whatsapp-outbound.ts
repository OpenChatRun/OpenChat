/**
 * What goes out to WhatsApp (ADR-0026 step 3): replies by members and the AI assistant, and Meta's statuses for them.
 *
 * A reply is sent part by part: its text, in WhatsApp's 4,096 characters at most, then each file. How parts are
 * recorded and settled is shared with Messenger, in channel-outbound.
 *
 * These take the workspace ID from the caller: a job's envelope, a webhook whose signature was checked, or a member's
 * request whose workspace context was checked in core.
 */
import { rawHandle, type Database } from './internal/handle';
import { applyChannelStatus, failChannelPart, finishChannelSend, recordChannelSent, retryChannelSend, sendTopic, sentPartsStatement, type ChannelDelivery, type ChannelSendError, type ChannelStatus } from './channel-outbound';

/** An outbox row asking for a reply to be sent again, after Try again. The dispatcher queues the send job. */
export const WHATSAPP_SEND_TOPIC = sendTopic('whatsapp');

/** Meta's rule: anything may be sent within 24 hours of the customer's last message to the business. */
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When the customer last wrote on this website's WhatsApp, for a query with conversations as c: across their
 * conversations, since a reply may go in an older one. The contact is theirs alone, made from their WhatsApp identity.
 */
export const WHATSAPP_LAST_CUSTOMER_MESSAGE = `(SELECT MAX(o.last_visitor_message_at) FROM conversations o
    WHERE o.workspace_id = c.workspace_id AND o.contact_id = c.contact_id AND o.website_id = c.website_id AND o.channel = 'whatsapp')`;

export type WhatsAppDelivery = ChannelDelivery;
export type WhatsAppSendError = ChannelSendError;

export interface WhatsAppReplyFile {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface WhatsAppReply {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  websiteId: string;
  content: string;
  files: WhatsAppReplyFile[];
  /** Who it goes to: the customer's identity, with the number it hangs from. Null if there is none, as after erasure. */
  recipient: { phoneNumberId: string; userId: string | null; waId: string | null } | null;
  lastCustomerMessageAt: number | null;
  /** Parts Meta accepted already, by an earlier run of the job. */
  sent: number[];
  /** A message template (ADR-0034), sent as one part whatever the window. Null for a reply. */
  template: WhatsAppTemplateSend | null;
  /** A flow question's choices (ADR-0042 step 3), as JSON. Null for anything else. */
  choicesJson: string | null;
  /** The customer's language, if known, for the words around the choices. */
  language: string | null;
}

/** What a template's message keeps in `metadata_json.whatsapp.template`, to send it and show it. */
export interface WhatsAppTemplateSend {
  id: string;
  name: string;
  language: string;
  category: string;
  parameterFormat: 'POSITIONAL' | 'NAMED';
  header: { name: string; value: string }[];
  body: { name: string; value: string }[];
}

/** A reply still to send. Null once it is sent or failed, or if it is not one, or is gone. */
export async function whatsappReplyToSend(database: Database, workspaceId: string, messageId: string): Promise<WhatsAppReply | null> {
  const d1 = rawHandle(database);
  const [main, files, sent] = await d1.batch([
    d1
      .prepare(
        `SELECT m.workspace_id AS workspaceId, m.conversation_id AS conversationId, m.id AS messageId, c.website_id AS websiteId, m.content,
                json_extract(m.metadata_json, '$.whatsapp.template') AS template,
                json_extract(m.metadata_json, '$.flow.choices') AS choicesJson, c.visitor_language AS language,
                ${WHATSAPP_LAST_CUSTOMER_MESSAGE} AS lastCustomerMessageAt,
                (SELECT json_object('phoneNumberId', wi.phone_number_id, 'userId', wi.user_id, 'waId', wi.wa_id) FROM whatsapp_identities wi
                  WHERE wi.workspace_id = c.workspace_id AND wi.contact_id = c.contact_id ORDER BY wi.updated_at DESC LIMIT 1) AS recipient
           FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
          WHERE m.workspace_id = ?1 AND m.id = ?2 AND c.channel = 'whatsapp' AND m.visibility = 'public'
            AND json_extract(m.metadata_json, '$.whatsapp.delivery') = 'sending'`,
      )
      .bind(workspaceId, messageId),
    d1
      .prepare(
        `SELECT id, storage_key AS storageKey, filename, content_type AS contentType, size FROM attachments
          WHERE workspace_id = ?1 AND message_id = ?2 AND status = 'ready' ORDER BY created_at, id`,
      )
      .bind(workspaceId, messageId),
    sentPartsStatement(d1, 'whatsapp', workspaceId, messageId),
  ]);
  const row = main?.results[0] as (Omit<WhatsAppReply, 'files' | 'recipient' | 'sent' | 'template'> & { recipient: string | null; template: string | null }) | undefined;
  if (!row) return null;
  return {
    ...row,
    template: row.template ? (JSON.parse(row.template) as WhatsAppTemplateSend) : null,
    recipient: row.recipient ? (JSON.parse(row.recipient) as WhatsAppReply['recipient']) : null,
    files: (files?.results ?? []) as unknown as WhatsAppReplyFile[],
    sent: ((sent?.results ?? []) as { part: number }[]).map((r) => r.part),
  };
}

export const recordWhatsAppSent = (database: Database, workspaceId: string, messageId: string, part: number, wamid: string) => recordChannelSent(database, 'whatsapp', workspaceId, messageId, part, wamid);
export const failWhatsAppPart = (database: Database, workspaceId: string, messageId: string, error: WhatsAppSendError, part?: number) => failChannelPart(database, 'whatsapp', workspaceId, messageId, error, part);
export const finishWhatsAppSend = (database: Database, workspaceId: string, messageId: string) => finishChannelSend(database, 'whatsapp', workspaceId, messageId);
export const applyWhatsAppStatus = (database: Database, workspaceId: string, wamid: string, status: ChannelStatus, errorCode: number | null) => applyChannelStatus(database, 'whatsapp', workspaceId, wamid, status, errorCode);
export const retryWhatsAppSend = (database: Database, workspaceId: string, conversationId: string, messageId: string) => retryChannelSend(database, 'whatsapp', workspaceId, conversationId, messageId);
