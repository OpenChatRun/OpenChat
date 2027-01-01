/**
 * Everything a visitor can reach. It is separate from the agent repositories so that notes are out of reach
 * by construction: no query here can return an internal message, and no type here has a visibility field,
 * a member ID, an assignee, or a raw sequence. See docs/architecture/security.md#visitor-authentication.
 */
import { deterministicId, newId } from '@openchat/shared';
import { DB_NOW_MS, rawHandle, type Database } from './internal/handle';
import { ATTACHMENTS_JSON, messageStatements, type OverShare } from './internal/message-statements';
import { ATTACHMENT_SELECT, attachmentKey, type AttachmentRow, type NewAttachment } from './repositories';
import { routeNewConversationStatement } from './internal/routing';
import { contactBlockedSql, liveContactSql, writesByEmailSql } from './contact-merge';
import { flowOpeningStatements, type AnsweredFlowOpening } from './flow-repository';
import { mergePage, partsOf, senderKey, storedPage, storedSenders, storedVisitorRow, type StoredMessageFiles } from './message-storage';

declare const visitorBrand: unique symbol;

/** Proof that a signed token names a visitor that still exists. Cannot be constructed outside this file. */
/** A visitor rated a conversation. Read only by webhooks (ADR-0033). */
export const CONVERSATION_RATED_TOPIC = 'conversation.rated';

export interface VisitorContext {
  readonly workspaceId: string;
  readonly websiteId: string;
  readonly visitorId: string;
  readonly contactId: string;
  readonly allowedOrigins: readonly string[];
  /** A workspace's choice. Off unless it says otherwise, so agents stay anonymous by default. */
  readonly showAgentNames: boolean;
  /** A member blocked them (ADR-0045). They are not told: what they send is answered as if it arrived, and dropped. */
  readonly blocked: boolean;
  readonly [visitorBrand]: true;
}

export interface PublicWebsite {
  id: string;
  workspaceId: string;
  allowedOrigins: string[];
  settings: Record<string, unknown>;
  /** Whether a page on one of its origins has loaded the widget yet. */
  widgetSeen: boolean;
  /** The installation requires the widget's credit line for this website's workspace (ADR-0051). */
  creditRequired: boolean;
}

export interface VisitorConversationRow {
  id: string;
  status: string;
  lastSeq: number;
  createdAt: number;
  /** This visitor's own read position. */
  readSeq: number;
  /** How far any agent has read, as a public sequence number, so that it says nothing about notes. */
  agentReadSeq: number;
  /** What this visitor said of it, once resolved. */
  rating: 'good' | 'bad' | null;
}

export interface VisitorMessageRow {
  id: string;
  conversationId: string;
  seq: number;
  clientMessageId: string | null;
  senderType: 'visitor' | 'member' | 'system';
  senderName: string | null;
  type: 'text' | 'image' | 'file' | 'system';
  content: string;
  createdAt: number;
  attachmentsJson: string;
  /** Written by the AI assistant: an answer, or handing over to the team. */
  assistantKind: 'answer' | 'handover' | null;
  /** 1 when a handover carries the team's own words, to be shown as they are. */
  assistantCustom: number | null;
  /** A member's reply sent translated (ADR-0024): the language they wrote in, and what they wrote. */
  originalLanguage: string | null;
  originalContent: string | null;
  /** 1 for the website's greeting that the visitor answered (ADR-0032), or a message an automation rule sent (ADR-0040). */
  greeting: number | null;
  /** A chatbot flow's message (ADR-0042): its `flow` metadata, as JSON. */
  flowJson?: string | null;
}

/** A website's greeting that the visitor answered (ADR-0032): its words come from the website's settings, never from the visitor. */
export interface AnsweredGreeting {
  id: string;
  message: string;
  /** The chatbot flow it starts (ADR-0042 step 2), as the website's settings say, if any. */
  flowId?: string | undefined;
}

/** The greeting goes in first, under a client ID made from the visitor's, so that a retry repeats neither. */
const greetingStatements = (d1: D1Database, ctx: VisitorContext, conversationId: string, clientMessageId: string, greeting: AnsweredGreeting, onlyWhenClosed: boolean) =>
  messageStatements(d1, {
    id: newId('message'),
    workspaceId: ctx.workspaceId,
    conversationId,
    clientMessageId: `greeting:${clientMessageId}`,
    sender: { type: 'system', id: null },
    type: 'text',
    content: greeting.message,
    ownerContactId: ctx.contactId,
    ownerWebsiteId: ctx.websiteId,
    metadata: { greeting: { id: greeting.id } },
    onlyWhenClosed,
  });

/**
 * A member's message to a visitor on the site, which the visitor answered (ADR-0032 part 3). The Worker checked its
 * signature: the words and the writer are the member's, never the visitor's.
 */
export interface AnsweredInvite {
  id: string;
  memberId: string;
  content: string;
}

/**
 * The member's message goes in first, once per invite whatever the retries, and the conversation goes to them if
 * nobody has it and they are still an active member. Every statement after the insert needs the message it inserted.
 */
const inviteStatements = (d1: D1Database, ctx: VisitorContext, conversationId: string, invite: AnsweredInvite) => {
  const messageId = newId('message');
  const w = ctx.workspaceId;
  const inserted = `EXISTS (SELECT 1 FROM messages WHERE id = ?3)`;
  const free = `assigned_member_id IS NULL AND EXISTS (SELECT 1 FROM workspace_members wm JOIN users u ON u.id = wm.user_id
                  WHERE wm.workspace_id = ?1 AND wm.id = ?4 AND wm.status = 'active' AND u.disabled_at IS NULL)`;
  return [
    ...messageStatements(d1, {
      id: messageId,
      workspaceId: w,
      conversationId,
      clientMessageId: `invite:${invite.id}`,
      sender: { type: 'member', id: invite.memberId },
      type: 'text',
      content: invite.content,
      ownerContactId: ctx.contactId,
      ownerWebsiteId: ctx.websiteId,
      metadata: { invite: { id: invite.id } },
    }),
    d1
      .prepare(
        `INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, actor_type, actor_id, metadata_json, created_at)
         SELECT ?5, workspace_id, id, 'assigned', 'member', ?4, json_object('assignedMemberId', ?4), ${DB_NOW_MS}
           FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND ${free} AND ${inserted}`,
      )
      .bind(w, conversationId, messageId, invite.memberId, newId('event')),
    d1
      .prepare(`UPDATE conversations SET assigned_member_id = ?4, version = version + 1, updated_at = ${DB_NOW_MS} WHERE workspace_id = ?1 AND id = ?2 AND ${free} AND ${inserted}`)
      .bind(w, conversationId, messageId, invite.memberId),
    d1
      .prepare(
        `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
         SELECT ?5, workspace_id, 'conversation.updated', id, json_object('conversationId', id, 'version', version, 'assignedTo', assigned_member_id, 'actorId', ?4), ${DB_NOW_MS}
           FROM conversations WHERE workspace_id = ?1 AND id = ?2 AND assigned_member_id = ?4 AND ${inserted}`,
      )
      .bind(w, conversationId, messageId, invite.memberId, newId('outbox')),
  ];
};

export type VisitorSendResult =
  | { outcome: 'created' | 'replayed'; message: VisitorMessageRow }
  | { outcome: 'not_found' }
  /** The client ID is taken by a message this visitor did not send, which must not be returned. */
  | { outcome: 'conflict' }
  /** A named file is not one this visitor can put on a message. */
  | { outcome: 'invalid_attachments' };

/**
 * A website conversation of this contact on this website: what a browser may see and change. A merged contact
 * (ADR-0037) can hold conversations of other channels and websites, which their browser must never reach.
 */
const own = (c: string, contact: string, website: string) => `${c}contact_id = ${contact} AND ${c}website_id = ${website} AND COALESCE(${c}channel_kind, ${c}channel) = 'web'`;

/** Public rows only, in the visitor's own sequence, for conversations of this contact. ?1 is the contact and ?6 the website. */
const MESSAGE_SELECT = `SELECT m.id, ${ATTACHMENTS_JSON} AS attachmentsJson, m.conversation_id AS conversationId, m.public_seq AS seq,
    CASE WHEN m.sender_type = 'visitor' THEN m.client_message_id END AS clientMessageId,
    m.sender_type AS senderType, m.message_type AS type, m.content, m.created_at AS createdAt, COALESCE(u.name, ct.name, asst.name) AS senderName,
    CASE WHEN m.assistant_id IS NOT NULL THEN COALESCE(json_extract(m.metadata_json, '$.assistant'), 'answer') END AS assistantKind,
    CASE WHEN m.assistant_id IS NOT NULL THEN json_extract(m.metadata_json, '$.custom') END AS assistantCustom,
    CASE WHEN m.sender_type = 'member' THEN m.original_language END AS originalLanguage,
    CASE WHEN m.sender_type = 'member' AND m.original_language IS NOT NULL THEN (SELECT o.content FROM message_translations o
      WHERE o.workspace_id = m.workspace_id AND o.message_id = m.id AND o.language = m.original_language) END AS originalContent,
    CASE WHEN m.sender_type = 'system' AND (json_extract(m.metadata_json, '$.greeting.id') IS NOT NULL OR json_extract(m.metadata_json, '$.automation.ruleId') IS NOT NULL
                                      OR json_extract(m.metadata_json, '$.flow.flowId') IS NOT NULL) THEN 1 END AS greeting,
    CASE WHEN m.sender_type = 'system' THEN json_extract(m.metadata_json, '$.flow') END AS flowJson
  FROM messages m
  JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id AND ${own('c.', '?1', '?6')}
  LEFT JOIN workspace_members sm ON m.sender_type = 'member' AND sm.workspace_id = m.workspace_id AND sm.id = m.sender_id
  LEFT JOIN users u ON u.id = sm.user_id
  LEFT JOIN visitors sv ON m.sender_type = 'visitor' AND sv.workspace_id = m.workspace_id AND sv.id = m.sender_id
  LEFT JOIN contacts ct ON ct.workspace_id = sv.workspace_id AND ct.id = sv.contact_id
  LEFT JOIN assistant_settings asst ON m.assistant_id IS NOT NULL AND asst.workspace_id = m.workspace_id AND asst.id = m.assistant_id`;

export async function findWebsiteByKey(database: Database, websiteKey: string): Promise<PublicWebsite | null> {
  const row = await rawHandle(database)
    .prepare(`SELECT id, workspace_id AS workspaceId, allowed_origins_json AS origins, settings_json AS settings, widget_seen_at IS NOT NULL AS widgetSeen,
              (SELECT w.credit_required FROM workspaces w WHERE w.id = websites.workspace_id) AS creditRequired
         FROM websites WHERE website_key = ?1`)
    .bind(websiteKey)
    .first<{ id: string; workspaceId: string; origins: string; settings: string | null; widgetSeen: number; creditRequired: number | null }>();
  if (!row) return null;
  return { widgetSeen: row.widgetSeen === 1, creditRequired: row.creditRequired === 1, id: row.id, workspaceId: row.workspaceId, allowedOrigins: JSON.parse(row.origins) as string[], settings: row.settings ? (JSON.parse(row.settings) as Record<string, unknown>) : {} };
}

/** Whether the installation requires the widget's credit line for this workspace (ADR-0051). */
export async function workspaceCreditRequired(database: Database, workspaceId: string): Promise<boolean> {
  const row = await rawHandle(database).prepare(`SELECT credit_required AS required FROM workspaces WHERE id = ?1`).bind(workspaceId).first<{ required: number | null }>();
  return row?.required === 1;
}

/** The first time a website's own page loads its widget, for the setup checklist. Later calls change nothing. */
export async function markWidgetSeen(database: Database, websiteId: string): Promise<void> {
  await rawHandle(database).prepare(`UPDATE websites SET widget_seen_at = ${DB_NOW_MS} WHERE id = ?1 AND widget_seen_at IS NULL`).bind(websiteId).run();
}

/**
 * How many of these members can answer now: active, and not away by their own choice. The IDs are those with an
 * open socket, from the workspace's hub.
 */
export async function countAvailableMembers(database: Database, workspaceId: string, memberIds: string[]): Promise<number> {
  if (memberIds.length === 0) return 0;
  const row = await rawHandle(database)
    .prepare(`SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ?1 AND status = 'active' AND removed_at IS NULL AND away = 0 AND id IN (SELECT value FROM json_each(?2))`)
    .bind(workspaceId, JSON.stringify(memberIds))
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** A new visitor is always a new contact. An email typed later never joins them to an existing one. */
export async function createVisitor(database: Database, website: Pick<PublicWebsite, 'id' | 'workspaceId'>, refreshTokenHash: string): Promise<string> {
  const d1 = rawHandle(database);
  const visitorId = newId('visitor');
  const contactId = newId('contact');
  await d1.batch([
    d1
      .prepare(`INSERT INTO contacts (id, workspace_id, first_seen_at, last_seen_at, created_at, updated_at) VALUES (?1, ?2, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS})`)
      .bind(contactId, website.workspaceId),
    d1
      .prepare(`INSERT INTO visitors (id, workspace_id, website_id, contact_id, refresh_token_hash, created_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ${DB_NOW_MS}, ${DB_NOW_MS})`)
      .bind(visitorId, website.workspaceId, website.id, contactId, refreshTokenHash),
  ]);
  return visitorId;
}

/** A visitor's refresh token stops working after this long unused. They come back as a new visitor. */
export const VISITOR_IDLE_MS = 180 * 24 * 60 * 60 * 1000;

/** Null unless the token belongs to a visitor of this website who was seen within VISITOR_IDLE_MS. */
export async function resumeVisitor(database: Database, websiteId: string, refreshTokenHash: string): Promise<string | null> {
  const row = await rawHandle(database)
    .prepare(
      `UPDATE visitors SET last_seen_at = ${DB_NOW_MS}
        WHERE refresh_token_hash = ?1 AND website_id = ?2 AND last_seen_at > ${DB_NOW_MS} - ?3
       RETURNING id`,
    )
    .bind(refreshTokenHash, websiteId, VISITOR_IDLE_MS)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** Null if the visitor is gone, or if the claims do not all describe the same visitor. */
export async function authorizeVisitor(database: Database, claims: { visitorId: string; workspaceId: string; websiteId: string }): Promise<VisitorContext | null> {
  const row = await rawHandle(database)
    .prepare(
      `SELECT v.contact_id AS contactId, s.allowed_origins_json AS origins, s.settings_json AS settings, ${contactBlockedSql('v.workspace_id', 'v.contact_id')} AS blocked
         FROM visitors v JOIN websites s ON s.workspace_id = v.workspace_id AND s.id = v.website_id
        WHERE v.id = ?1 AND v.workspace_id = ?2 AND v.website_id = ?3`,
    )
    .bind(claims.visitorId, claims.workspaceId, claims.websiteId)
    .first<{ contactId: string; origins: string; settings: string | null; blocked: number }>();
  if (!row) return null;
  const settings = row.settings ? (JSON.parse(row.settings) as { showAgentNames?: boolean }) : {};
  return { ...claims, contactId: row.contactId, allowedOrigins: JSON.parse(row.origins) as string[], showAgentNames: settings.showAgentNames === true, blocked: row.blocked === 1 } as unknown as VisitorContext;
}

export function visitorRepositories(database: Database, ctx: VisitorContext) {
  const d1 = rawHandle(database);
  const w = ctx.workspaceId;

  /** Takes the visitor's ID as ?3. */
  const CONVERSATION_COLUMNS = `c.id, c.status, c.last_public_seq AS lastSeq, c.created_at AS createdAt, c.visitor_rating AS rating,
    COALESCE((SELECT r.read_seq FROM conversation_read_cursors r
               WHERE r.workspace_id = c.workspace_id AND r.conversation_id = c.id AND r.reader_type = 'visitor' AND r.reader_id = ?3), 0) AS readSeq,
    MAX(COALESCE((SELECT m.public_seq FROM messages m
               WHERE m.workspace_id = c.workspace_id AND m.conversation_id = c.id AND m.public_seq IS NOT NULL
                 AND m.seq <= (SELECT MAX(r.read_seq) FROM conversation_read_cursors r
                                WHERE r.workspace_id = c.workspace_id AND r.conversation_id = c.id AND r.reader_type = 'member')
               ORDER BY m.seq DESC LIMIT 1), 0),
        -- Messages in file storage (ADR-0049) that the team read: by whole files, which is exact once all of one was read.
        COALESCE(CASE WHEN c.stored_seq > 0 THEN (SELECT MAX(p.value ->> 'lastPublicSeq') FROM conversation_storage cs, json_each(cs.parts_json) p
               WHERE cs.workspace_id = c.workspace_id AND cs.conversation_id = c.id
                 AND p.value ->> 'lastSeq' <= (SELECT MAX(r.read_seq) FROM conversation_read_cursors r
                                WHERE r.workspace_id = c.workspace_id AND r.conversation_id = c.id AND r.reader_type = 'member')) END, 0)) AS agentReadSeq`;

  const findOwn = (conversationId: string) =>
    d1
      .prepare(`SELECT ${CONVERSATION_COLUMNS} FROM conversations c WHERE c.workspace_id = ?1 AND c.id = ?2 AND ${own('c.', '?4', '?5')}`)
      .bind(w, conversationId, ctx.visitorId, ctx.contactId, ctx.websiteId)
      .first<VisitorConversationRow>();

  /** Only their own message, so that a client ID cannot be used to read anything else. */
  const findSent = (conversationId: string, clientMessageId: string) =>
    d1
      .prepare(`${MESSAGE_SELECT} WHERE m.workspace_id = ?2 AND m.conversation_id = ?3 AND m.client_message_id = ?4 AND m.visibility = 'public' AND m.sender_type = 'visitor' AND m.sender_id = ?5`)
      .bind(ctx.contactId, w, conversationId, clientMessageId, ctx.visitorId, ctx.websiteId)
      .first<VisitorMessageRow>();

  return {
    /** One of this website's greetings, as its settings say now (ADR-0032). Null if it has none by that ID. */
    async greeting(id: string): Promise<AnsweredGreeting | null> {
      const row = await d1
        .prepare(
          `SELECT json_extract(g.value, '$.message') AS message, json_extract(g.value, '$.flowId') AS flowId FROM websites s, json_each(s.settings_json, '$.greetings') g
            WHERE s.workspace_id = ?1 AND s.id = ?2 AND json_valid(s.settings_json) AND json_extract(g.value, '$.id') = ?3 LIMIT 1`,
        )
        .bind(w, ctx.websiteId, id)
        .first<{ message: unknown; flowId: unknown }>();
      return typeof row?.message === 'string' && row.message.length > 0 ? { id, message: row.message, ...(typeof row.flowId === 'string' ? { flowId: row.flowId } : {}) } : null;
    },

    /** The website's welcome flow (ADR-0042 step 2), as its settings say now. */
    async welcomeFlowId(): Promise<string | null> {
      const row = await d1
        .prepare(`SELECT json_extract(settings_json, '$.welcomeFlowId') AS flowId FROM websites WHERE workspace_id = ?1 AND id = ?2 AND json_valid(settings_json)`)
        .bind(w, ctx.websiteId)
        .first<{ flowId: unknown }>();
      return typeof row?.flowId === 'string' ? row.flowId : null;
    },

    conversations: {
      get: findOwn,

      async list(): Promise<VisitorConversationRow[]> {
        const { results } = await d1
          .prepare(`SELECT ${CONVERSATION_COLUMNS} FROM conversations c WHERE c.workspace_id = ?1 AND ${own('c.', '?2', '?4')} ORDER BY c.last_message_at DESC LIMIT 50`)
          .bind(w, ctx.contactId, ctx.visitorId, ctx.websiteId)
          .all<VisitorConversationRow>();
        return results;
      },

      /**
       * The conversation's ID comes from the visitor and the client ID, so a retry reaches the same row and
       * the message insert becomes a replay. The first statement after the insert only runs for a new message.
       */
      /** `helpArticleId` is kept only if it names a published article of this website. A greeting goes in before the visitor's words. */
      async create(input: { clientMessageId: string; content: string; helpArticleId?: string | undefined; language?: string | undefined; greeting?: AnsweredGreeting | undefined; invite?: AnsweredInvite | undefined; overShare?: OverShare | undefined; flowOpening?: AnsweredFlowOpening | undefined; flowChoice?: { stepId: string; choiceId: string } | undefined }): Promise<{ created: boolean; conversation: VisitorConversationRow; message: VisitorMessageRow }> {
        const id = await deterministicId('conversation', `${ctx.visitorId}|${input.clientMessageId}`);
        const messageId = newId('message');
        const createdOutboxId = newId('outbox');
        // A member's message is answered instead of a greeting, never as well as one.
        const greeting = [
          ...(input.invite ? inviteStatements(d1, ctx, id, input.invite) : input.greeting ? greetingStatements(d1, ctx, id, input.clientMessageId, input.greeting, false) : []),
          // A flow's opening that the visitor answered, after any greeting (ADR-0042 step 2).
          ...(input.flowOpening && !input.invite ? flowOpeningStatements(d1, { workspaceId: w, conversationId: id, contactId: ctx.contactId, websiteId: ctx.websiteId, clientMessageId: input.clientMessageId, onlyWhenClosed: false, opening: input.flowOpening }) : []),
        ];
        const results = await d1.batch([
          d1
            .prepare(
              `INSERT INTO conversations (id, workspace_id, website_id, contact_id, help_article_id, last_message_at, created_at, updated_at)
               SELECT ?1, ?2, ?3, ${liveContactSql('?2', '?4')},
                       (SELECT id FROM help_articles WHERE workspace_id = ?2 AND website_id = ?3 AND id = ?5 AND status = 'published'),
                       ${DB_NOW_MS}, ${DB_NOW_MS}, ${DB_NOW_MS}
                WHERE NOT ${contactBlockedSql('?2', liveContactSql('?2', '?4'))} ON CONFLICT (id) DO NOTHING`,
            )
            .bind(id, w, ctx.websiteId, ctx.contactId, input.helpArticleId ?? null),
          ...greeting,
          ...messageStatements(d1, {
            id: messageId,
            workspaceId: w,
            conversationId: id,
            clientMessageId: input.clientMessageId,
            sender: { type: 'visitor', id: ctx.visitorId },
            type: 'text',
            content: input.content,
            ownerContactId: ctx.contactId,
            ownerWebsiteId: ctx.websiteId,
            visitorLanguage: input.language,
            overShare: input.overShare,
            ...(input.flowChoice ? { metadata: { flowAnswer: input.flowChoice } } : {}),
          }),
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?1, c.workspace_id, 'conversation.created', c.id, json_object('conversationId', c.id), ${DB_NOW_MS}
                 FROM conversations c WHERE c.workspace_id = ?2 AND c.id = ?3 AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ?4)`,
            )
            .bind(createdOutboxId, w, id, messageId),
          routeNewConversationStatement(d1, w, id, createdOutboxId),
        ]);
        const insert = results[1 + greeting.length];
        const [conversation, message] = await Promise.all([findOwn(id), findSent(id, input.clientMessageId)]);
        if (!conversation || !message) throw new Error('A conversation was not readable after its batch');
        return { created: insert?.meta.changes === 1, conversation, message };
      },
    },

    attachments: {
      /** Files of theirs not yet on a message, for answering a message that is dropped (ADR-0045). */
      async waiting(ids: string[]): Promise<string> {
        const row = await d1
          .prepare(
            `SELECT COALESCE(json_group_array(json_object('id', id, 'filename', filename, 'contentType', content_type, 'size', size)), '[]') AS files FROM attachments
              WHERE workspace_id = ?1 AND uploaded_by_type = 'visitor' AND uploaded_by_id = ?2 AND message_id IS NULL AND id IN (SELECT value FROM json_each(?3))`,
          )
          .bind(w, ctx.visitorId, JSON.stringify(ids))
          .first<{ files: string }>();
        return row?.files ?? '[]';
      },

      /** False unless this is a conversation of theirs. Pending until its bytes are stored. */
      async begin(input: NewAttachment): Promise<boolean> {
        const result = await d1
          .prepare(
            `INSERT INTO attachments (id, workspace_id, conversation_id, storage_key, filename, content_type, size, status, uploaded_by_type, uploaded_by_id, created_at)
             SELECT ?1, workspace_id, id, ?2, ?3, ?4, ?5, 'pending', 'visitor', ?6, ${DB_NOW_MS} FROM conversations WHERE workspace_id = ?7 AND id = ?8 AND ${own('', '?9', '?10')}`,
          )
          .bind(input.id, attachmentKey(w, input.conversationId, input.id), input.filename, input.contentType, input.size, ctx.visitorId, w, input.conversationId, ctx.contactId, ctx.websiteId)
          .run();
        return result.meta.changes === 1;
      },

      async finish(id: string): Promise<void> {
        await d1.prepare(`UPDATE attachments SET status = 'ready' WHERE workspace_id = ?1 AND id = ?2 AND uploaded_by_type = 'visitor' AND uploaded_by_id = ?3`).bind(w, id, ctx.visitorId).run();
      },

      async abandon(id: string): Promise<void> {
        await d1.prepare(`DELETE FROM attachments WHERE workspace_id = ?1 AND id = ?2 AND message_id IS NULL AND uploaded_by_type = 'visitor' AND uploaded_by_id = ?3`).bind(w, id, ctx.visitorId).run();
      },

      /** A file on a public message in a conversation of theirs. A note's file, or one an agent has not sent yet, does not exist here. */
      get(id: string): Promise<AttachmentRow | null> {
        return d1
          .prepare(
            `${ATTACHMENT_SELECT} WHERE workspace_id = ?1 AND id = ?2 AND status = 'ready' AND EXISTS (
               SELECT 1 FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
                WHERE m.workspace_id = attachments.workspace_id AND m.id = attachments.message_id AND m.visibility = 'public' AND ${own('c.', '?3', '?4')})`,
          )
          .bind(w, id, ctx.contactId, ctx.websiteId)
          .first<AttachmentRow>();
      },
    },

    messages: {
      /** A greeting goes in first, and only if the conversation is resolved: in one that is open or pending, the visitor is already talking. A member's message goes in first in any. */
      async send(conversationId: string, input: { clientMessageId: string; content: string; attachmentIds?: string[]; language?: string | undefined; greeting?: AnsweredGreeting | undefined; invite?: AnsweredInvite | undefined; overShare?: OverShare | undefined; flowChoice?: { stepId: string; choiceId: string } | undefined; flowOpening?: AnsweredFlowOpening | undefined }): Promise<VisitorSendResult> {
        // A member's message goes in whatever the conversation's state: unlike a greeting, someone chose to write it.
        const greeting = [
          ...(input.invite ? inviteStatements(d1, ctx, conversationId, input.invite) : input.greeting ? greetingStatements(d1, ctx, conversationId, input.clientMessageId, input.greeting, true) : []),
          // A flow's opening goes in, as a greeting does, only into a resolved conversation (ADR-0042 step 2).
          ...(input.flowOpening && !input.invite ? flowOpeningStatements(d1, { workspaceId: w, conversationId, contactId: ctx.contactId, websiteId: ctx.websiteId, clientMessageId: input.clientMessageId, onlyWhenClosed: true, opening: input.flowOpening }) : []),
        ];
        const results = await d1.batch([
          ...greeting,
          ...messageStatements(d1, {
            id: newId('message'),
            workspaceId: w,
            conversationId,
            clientMessageId: input.clientMessageId,
            sender: { type: 'visitor', id: ctx.visitorId },
            type: 'text',
            content: input.content,
            ownerContactId: ctx.contactId,
            ownerWebsiteId: ctx.websiteId,
            visitorLanguage: input.language,
            overShare: input.overShare,
            // A tapped button of a flow's question (ADR-0042). The flow checks it against the step it waits at.
            ...(input.flowChoice ? { metadata: { flowAnswer: input.flowChoice } } : {}),
            ...(input.attachmentIds ? { attachmentIds: input.attachmentIds } : {}),
          }),
        ]);
        const insert = results[greeting.length];
        const message = await findSent(conversationId, input.clientMessageId);
        if (message) return { outcome: insert?.meta.changes === 1 ? 'created' : 'replayed', message };
        if (!(await findOwn(conversationId))) return { outcome: 'not_found' };
        // A taken client ID comes first: what is sent with it may never have been this visitor's.
        const taken = await d1.prepare(`SELECT 1 AS found FROM messages WHERE workspace_id = ?1 AND conversation_id = ?2 AND client_message_id = ?3`).bind(w, conversationId, input.clientMessageId).first();
        return taken || !input.attachmentIds?.length ? { outcome: 'conflict' } : { outcome: 'invalid_attachments' };
      },

      /**
       * Oldest first. An unknown or foreign conversation simply has no rows. With `files`, public messages that moved
       * to file storage (ADR-0049) are part of the page.
       */
      async list(conversationId: string, input: { afterSeq?: number | undefined; beforeSeq?: number | undefined; limit: number }, files?: StoredMessageFiles): Promise<VisitorMessageRow[]> {
        const backward = input.beforeSeq !== undefined;
        const bound = backward ? (input.beforeSeq as number) : (input.afterSeq ?? 0);
        const limit = Math.min(input.limit, 100);
        const [page, storage] = await d1.batch([
          d1
            .prepare(
              `${MESSAGE_SELECT} WHERE m.workspace_id = ?2 AND m.conversation_id = ?3 AND m.visibility = 'public'
                 AND ${backward ? 'm.public_seq < ?4 ORDER BY m.public_seq DESC' : 'm.public_seq > ?4 ORDER BY m.public_seq'} LIMIT ?5`,
            )
            .bind(ctx.contactId, w, conversationId, bound, limit, ctx.websiteId),
          // Only of a conversation that is this visitor's, as the rows above are.
          d1
            .prepare(
              `SELECT s.parts_json AS partsJson FROM conversation_storage s
                 JOIN conversations c ON c.workspace_id = s.workspace_id AND c.id = s.conversation_id AND ${own('c.', '?1', '?4')}
                WHERE s.workspace_id = ?2 AND s.conversation_id = ?3 AND s.public_messages > 0`,
            )
            .bind(ctx.contactId, w, conversationId, ctx.websiteId),
        ]);
        const results = page?.results as VisitorMessageRow[];
        const rows = backward ? results.reverse() : results;
        const stored = storage?.results[0] as { partsJson: string } | undefined;
        if (!stored || !files) return rows;
        const parts = partsOf(stored.partsJson);
        const through = Math.max(0, ...parts.map((part) => part.lastPublicSeq ?? 0));
        const first = rows[0];
        if (backward ? rows.length >= limit && first !== undefined && first.seq > through : bound >= through) return rows;
        const fromFiles = await storedPage({ files, workspaceId: w, conversationId, parts, by: 'publicSeq', backward, bound, limit });
        if (fromFiles.length === 0) return rows;
        const senders = await storedSenders(d1, w, fromFiles);
        const visible = fromFiles.map((m) => storedVisitorRow(m, conversationId, senders.get(senderKey(m)))).filter((row): row is VisitorMessageRow => row !== null);
        return mergePage(rows, visible, backward, limit);
      },

      /** In the visitor's own sequence. Positions only move forward, and stop at the last public message. */
      async markRead(conversationId: string, input: { deliveredSeq: number; readSeq: number }): Promise<{ deliveredSeq: number; readSeq: number } | null> {
        return d1
          .prepare(
            `INSERT INTO conversation_read_cursors (workspace_id, conversation_id, reader_type, reader_id, delivered_seq, read_seq, updated_at)
             SELECT c.workspace_id, c.id, 'visitor', ?1, MIN(MAX(?2, ?3), c.last_public_seq), MIN(?3, c.last_public_seq), ${DB_NOW_MS}
               FROM conversations c WHERE c.workspace_id = ?4 AND c.id = ?5 AND ${own('c.', '?6', '?7')}
             ON CONFLICT (workspace_id, conversation_id, reader_type, reader_id) DO UPDATE
               SET delivered_seq = MAX(delivered_seq, excluded.delivered_seq), read_seq = MAX(read_seq, excluded.read_seq), updated_at = excluded.updated_at
             RETURNING delivered_seq AS deliveredSeq, read_seq AS readSeq`,
          )
          .bind(ctx.visitorId, input.deliveredSeq, input.readSeq, w, conversationId, ctx.contactId, ctx.websiteId)
          .first<{ deliveredSeq: number; readSeq: number }>();
      },
    },

    page: {
      /**
       * The page this visitor is on, for their own conversation. It replaces the last one: no history is kept.
       * The conversation's version and updated_at stay, so that a page view is not a change for anyone to sync.
       * Only a page on one of the website's own origins is kept, decided in the same statement.
       */
      async set(conversationId: string, url: string, origin: string): Promise<boolean> {
        const result = await d1
          .prepare(
            `UPDATE conversations SET visitor_page_url = ?1, visitor_page_at = ${DB_NOW_MS}
              WHERE workspace_id = ?2 AND id = ?3 AND ${own('', '?4', '?6')}
                AND EXISTS (SELECT 1 FROM websites s, json_each(s.allowed_origins_json) o WHERE s.workspace_id = ?2 AND s.id = conversations.website_id AND o.value = ?5)`,
          )
          .bind(url, w, conversationId, ctx.contactId, origin, ctx.websiteId)
          .run();
        return result.meta.changes > 0;
      },
    },

    rating: {
      /**
       * The visitor's rating of their own conversation, replacing any earlier one. Only while it is resolved, and
       * only if its website asks for ratings, both decided in the same statement. Like a page view, it leaves the
       * conversation's version and updated_at alone: it is not a change a member's client has to merge.
       */
      async set(conversationId: string, rating: 'good' | 'bad', comment: string | null): Promise<boolean> {
        const mutation = newId('mutation');
        const [result] = await d1.batch([
          d1
            .prepare(
              `UPDATE conversations SET visitor_rating = ?1, visitor_rating_comment = ?2, visitor_rated_at = ${DB_NOW_MS}, last_mutation_id = ?6
                WHERE workspace_id = ?3 AND id = ?4 AND ${own('', '?5', '?7')} AND status = 'resolved'
                  AND EXISTS (SELECT 1 FROM websites s WHERE s.workspace_id = ?3 AND s.id = conversations.website_id
                               AND COALESCE(json_extract(s.settings_json, '$.askForRating'), 1) <> 0)`,
            )
            .bind(rating, comment, w, conversationId, ctx.contactId, mutation, ctx.websiteId),
          // For webhooks only (ADR-0033): members' clients read the rating when they open the conversation.
          d1
            .prepare(
              `INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
               SELECT ?1, ?2, '${CONVERSATION_RATED_TOPIC}', ?3, json_object('conversationId', ?3), ${DB_NOW_MS}
                WHERE EXISTS (SELECT 1 FROM conversations WHERE workspace_id = ?2 AND id = ?3 AND last_mutation_id = ?4)`,
            )
            .bind(newId('outbox'), w, conversationId, mutation),
        ]);
        return (result?.meta.changes ?? 0) > 0;
      },
    },

    profile: {
      /**
       * Consent keeps its first timestamp while it stays on, and withdrawing clears it. It was given for one address, so a new address needs it again.
       * A contact who writes by email keeps the address they write from, since replies to those emails go there and nothing
       * proves the one typed here. Consent sent with an address that was not kept was for that address, so it changes nothing.
       * `attributes` is what the website's page says about the visitor, and replaces what it said before.
       */
      async update(input: { name?: string | undefined; email?: string | undefined; phone?: string | undefined; followUpConsent?: boolean | undefined; attributes?: Record<string, string | number | boolean> | undefined }): Promise<void> {
        const consent = input.followUpConsent === undefined ? null : input.followUpConsent ? 1 : 0;
        const notKept = `(?2 IS NOT NULL AND email IS NOT ?2 AND ${writesByEmailSql('contacts.workspace_id', 'contacts.id')})`;
        await d1
          .prepare(
            `UPDATE contacts SET name = COALESCE(?1, name), email = CASE WHEN ${notKept} THEN email ELSE COALESCE(?2, email) END, phone = COALESCE(?7, phone),
                    follow_up_consent_at = CASE WHEN ?3 = 0 THEN NULL
                                                WHEN ${notKept} THEN follow_up_consent_at
                                                WHEN ?2 IS NOT NULL AND email IS NOT ?2 THEN CASE WHEN ?3 = 1 THEN ${DB_NOW_MS} END
                                                WHEN ?3 = 1 THEN COALESCE(follow_up_consent_at, ${DB_NOW_MS}) ELSE follow_up_consent_at END,
                    follow_up_consent_source = CASE WHEN ?3 = 0 THEN NULL
                                                    WHEN ${notKept} THEN follow_up_consent_source
                                                    WHEN ?2 IS NOT NULL AND email IS NOT ?2 THEN CASE WHEN ?3 = 1 THEN 'widget' END
                                                    WHEN ?3 = 1 THEN COALESCE(follow_up_consent_source, 'widget') ELSE follow_up_consent_source END,
                    attributes_json = COALESCE(?6, attributes_json),
                    updated_at = ${DB_NOW_MS}
              WHERE workspace_id = ?4 AND id = ?5`,
          )
          .bind(input.name ?? null, input.email ?? null, consent, w, ctx.contactId, input.attributes === undefined ? null : JSON.stringify(input.attributes), input.phone ?? null)
          .run();
      },
    },
  };
}
