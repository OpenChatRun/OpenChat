/**
 * WebSocket frames, shared by the Worker, dashboard, mobile app, and widget.
 *
 * - Sockets never carry message sends. REST is the only write path.
 * - Any event can arrive more than once or out of order. Merge by id, seq, or version.
 * - Clients must ignore unknown frame types, because clients and servers upgrade independently.
 * - The literal text frames "ping" and "pong" sit outside this schema. The runtime answers them
 *   without waking the Durable Object.
 */
import { z } from '@hono/zod-openapi';

export const REALTIME_PROTOCOL_VERSION = 1;

const frame = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  z.object({ v: z.literal(1), type: z.literal(type), data });

const Iso = z.string();

export const MessageTypeSchema = z.enum(['text', 'image', 'file', 'system', 'internal_note']);
export const ConversationStatusSchema = z.enum(['open', 'pending', 'resolved', 'archived']);
export const ConversationPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);

export const ResponseClockSchema = z
  .object({
    kind: z.enum(['first_reply', 'next_reply', 'resolution']),
    startedAt: z.string(),
    dueAt: z.string().nullable().openapi({ description: 'When it is due. Null while it is paused: a resolution clock while the conversation is pending, or when the website has opening hours on no day.' }),
  })
  .openapi('ResponseClock');

export const ResponseTargetsStateSchema = z
  .object({
    targetId: z.string(),
    targetName: z.string(),
    clocks: z.array(ResponseClockSchema).openapi({ description: 'The clocks running now. A clock past `dueAt` is overdue: it was missed.' }),
  })
  .openapi('ResponseTargetsState');

export const AttachmentRefSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int(),
  url: z.string(),
});

/** ADR-0022. Every assistant message carries this, so that each client can label it as AI. */
export const AssistantStateSchema = z.enum(['answering', 'handed_over', 'stopped']);
export const AssistantMessageSchema = z.object({
  kind: z.enum(['answer', 'handover']),
  /** Why it handed over. Agents only. */
  reason: z.enum(['asked', 'no_sources', 'unsure', 'turns', 'limit', 'error']).optional(),
  /** A handover in the team's own words, which the widget shows as they are. */
  custom: z.boolean().optional(),
});

/** A website's greeting, stored when the visitor answered it (ADR-0032). The ID is the one in the website's settings. */
export const GreetingRefSchema = z.object({ id: z.string() }).openapi('GreetingRef');

/** What a member wrote, when a reply was sent translated (ADR-0024). */
export const OriginalSchema = z.object({ language: z.string(), content: z.string() }).openapi('MessageOriginal');

/** Whom an internal note mentions (ADR-0044): those named, and everyone told, who are also those teams' members then. */
export const MentionsSchema = z.object({ memberIds: z.array(z.string()), teamIds: z.array(z.string()), notified: z.array(z.string()) }).openapi('Mentions');

export const WireMessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  seq: z.number().int(),
  /** Null for internal notes. */
  publicSeq: z.number().int().nullable(),
  clientMessageId: z.string().nullable(),
  sender: z.object({ type: z.enum(['visitor', 'member', 'system']), id: z.string().nullable(), displayName: z.string().nullable(), removed: z.boolean().optional() }),
  type: MessageTypeSchema,
  visibility: z.enum(['public', 'internal']),
  content: z.string(),
  attachments: z.array(AttachmentRefSchema),
  createdAt: Iso,
  metadata: z.record(z.string(), z.unknown()),
  assistant: AssistantMessageSchema.optional(),
  /** A member's reply sent translated (ADR-0024): `content` is what the visitor received, and this is what the member wrote. */
  original: OriginalSchema.optional(),
  /** A greeting the visitor answered (ADR-0032), as a system message. */
  greeting: GreetingRefSchema.optional(),
  /** A note an automation rule wrote, or a message it sent (ADR-0040). */
  automation: z.object({ ruleId: z.string(), ruleName: z.string() }).optional(),
  /** Internal notes only, so never sent to a visitor. */
  mentions: MentionsSchema.optional(),
  /** A chatbot flow's message (ADR-0042), as a system message: the flow, its name at the time, the step, and a question's buttons. */
  flow: z.object({ flowId: z.string(), flowName: z.string(), stepId: z.string(), choices: z.array(z.object({ id: z.string(), label: z.string() })).optional() }).optional(),
});

/** Not a subtype of WireMessage by design: no visibility, no member IDs, no internal_note type. */
export const VisitorWireMessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  /** The gapless public sequence, so that visitors cannot infer internal notes. */
  seq: z.number().int(),
  clientMessageId: z.string().nullable(),
  sender: z.object({ type: z.enum(['visitor', 'member', 'system']), displayName: z.string().nullable() }),
  type: z.enum(['text', 'image', 'file', 'system']),
  content: z.string(),
  attachments: z.array(AttachmentRefSchema),
  createdAt: Iso,
  /** Written by the AI assistant: shown with an AI label. A handover is shown in the visitor's own language, unless it is `custom`: the team's own words. */
  assistant: z.object({ kind: z.enum(['answer', 'handover']), custom: z.boolean().optional() }).optional(),
  /** A team member's reply, translated automatically for the visitor (ADR-0024): what the member wrote, for Show original. */
  original: OriginalSchema.optional(),
  /**
   * The website's greeting the visitor answered (ADR-0032), or a message an automation rule sent (ADR-0040 step 2):
   * shown as from the website, not as a notice.
   */
  greeting: z.boolean().optional(),
  /** A chatbot flow's question (ADR-0042): the buttons to show under it while it is the last message. Tapping one sends its label with `flowChoice`. */
  flow: z.object({ stepId: z.string(), choices: z.array(z.object({ id: z.string(), label: z.string() })) }).optional(),
});

export const ConversationPatchSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  status: ConversationStatusSchema.optional(),
  priority: ConversationPrioritySchema.optional(),
  assignedMemberId: z.string().nullable().optional(),
  /** From API minor 16 (ADR-0031). */
  teamId: z.string().nullable().optional(),
  lastMessageSeq: z.number().int().optional(),
  lastMessageAt: Iso.optional(),
  tags: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  assistantState: AssistantStateSchema.nullable().optional(),
  updatedAt: Iso,
});

const HelloFrame = frame(
  'hello',
  z.object({
    connectionId: z.string(),
    protocolVersion: z.number().int(),
    serverTime: Iso,
    heartbeatIntervalSeconds: z.number().int(),
    authExpiresAt: Iso,
  }),
);
const SyncRequiredFrame = frame('sync.required', z.object({ reason: z.enum(['overflow', 'upgrade', 'unknown']) }));
const AuthExpiringFrame = frame('auth.expiring', z.object({ expiresAt: Iso }));
const ErrorFrame = frame(
  'error',
  z.object({ code: z.enum(['invalid_frame', 'unsupported', 'rate_limited', 'forbidden']), requestId: z.string().optional() }),
);
const AuthRefreshFrame = frame('auth.refresh', z.object({ ticket: z.string() }));
/** Sent at most every 3 seconds while typing. Receivers expire the indicator after 5 seconds. Set `internal` while writing a note, which keeps it from visitors. */
const TypingSetFrame = frame('typing.set', z.object({ conversationId: z.string(), isTyping: z.boolean(), internal: z.boolean().optional() }));

const Reader = z.object({ type: z.enum(['visitor', 'member']), id: z.string() });

export const AgentServerFrameSchema = z
  .discriminatedUnion('type', [
    HelloFrame,
    SyncRequiredFrame,
    AuthExpiringFrame,
    ErrorFrame,
    frame(
      'message.created',
      z.object({
        workspaceId: z.string(),
        message: WireMessageSchema,
        /** Every message moves the conversation's version, and a client needs it to change the conversation. */
        conversationVersion: z.number().int().optional(),
      }),
    ),
    frame('conversation.created', z.object({ workspaceId: z.string(), conversation: ConversationPatchSchema })),
    frame('conversation.updated', z.object({ workspaceId: z.string(), conversation: ConversationPatchSchema })),
    frame('conversation.read', z.object({ conversationId: z.string(), reader: Reader, deliveredSeq: z.number().int(), readSeq: z.number().int() })),
    frame(
      'typing',
      z.object({ conversationId: z.string(), actor: z.object({ type: z.enum(['visitor', 'member']), id: z.string(), displayName: z.string().nullable() }) }),
    ),
    frame('presence.member', z.object({ memberId: z.string(), online: z.boolean() })),
    /** Machine translations of a visitor's message are stored (ADR-0024). Read them through REST. */
    frame('message.translated', z.object({ conversationId: z.string(), messageId: z.string(), languages: z.array(z.string()) })),
    frame('presence.visitor', z.object({ conversationId: z.string(), online: z.boolean() })),
    /** A conversation's response-time clocks changed (ADR-0041, from API minor 35). Null when no target applies now. */
    frame('conversation.targets', z.object({ conversationId: z.string(), responseTargets: ResponseTargetsStateSchema.nullable() })),
    /** Visitors on the site (ADR-0032 part 2), only to a socket that sent `site_visitors.watch`. The visitor is a SiteVisitor, without contactName. */
    frame('site_visitor.joined', z.object({ websiteId: z.string(), visitor: z.record(z.string(), z.unknown()) })),
    frame('site_visitor.updated', z.object({ websiteId: z.string(), visitor: z.record(z.string(), z.unknown()) })),
    frame('site_visitor.left', z.object({ websiteId: z.string(), id: z.string() })),
  ])
  .openapi('AgentServerFrame');

/** Asks for `site_visitor.*` frames for the next two minutes. Send it again every minute while the Visitors page is open. */
const SiteVisitorsWatchFrame = frame('site_visitors.watch', z.object({}));

export const AgentClientFrameSchema = z.discriminatedUnion('type', [AuthRefreshFrame, TypingSetFrame, SiteVisitorsWatchFrame]).openapi('AgentClientFrame');

export const VisitorEventSchema = z.discriminatedUnion('type', [
  frame('message.created', z.object({ message: VisitorWireMessageSchema })),
  frame('conversation.status', z.object({ conversationId: z.string(), status: ConversationStatusSchema })),
  frame('conversation.read', z.object({ conversationId: z.string(), readSeq: z.number().int() })),
  frame('typing', z.object({ conversationId: z.string(), displayName: z.string().nullable() })),
  frame('availability', z.object({ availability: z.enum(['online', 'offline']) })),
]);

export const VisitorServerFrameSchema = z
  .union([HelloFrame, SyncRequiredFrame, AuthExpiringFrame, ErrorFrame, VisitorEventSchema])
  .openapi('VisitorServerFrame');

export const VisitorClientFrameSchema = z.discriminatedUnion('type', [AuthRefreshFrame, TypingSetFrame]).openapi('VisitorClientFrame');

export type WireMessage = z.infer<typeof WireMessageSchema>;
export type VisitorWireMessage = z.infer<typeof VisitorWireMessageSchema>;
export type ConversationPatch = z.infer<typeof ConversationPatchSchema>;
export type AgentServerFrame = z.infer<typeof AgentServerFrameSchema>;
export type AgentClientFrame = z.infer<typeof AgentClientFrameSchema>;
export type VisitorEvent = z.infer<typeof VisitorEventSchema>;
export type VisitorServerFrame = z.infer<typeof VisitorServerFrameSchema>;
export type VisitorClientFrame = z.infer<typeof VisitorClientFrameSchema>;

/** Close codes. See docs/api/conventions.md. */
export const CLOSE_CODES = {
  invalidFrame: 4400,
  authExpired: 4401,
  revoked: 4403,
  unsupportedProtocol: 4409,
  rateLimited: 4429,
} as const;
