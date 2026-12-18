import type { ConversationPatch, VisitorEvent, WireMessage } from '@openchat/api-contracts';

/** Domain events the Worker publishes after commit. Additive only: old objects may receive new kinds. */
export type DomainEvent =
  | { v: 1; kind: 'message.created'; workspaceId: string; message: WireMessage; conversationVersion?: number }
  | { v: 1; kind: 'conversation.created'; workspaceId: string; conversation: ConversationPatch }
  | { v: 1; kind: 'conversation.updated'; workspaceId: string; conversation: ConversationPatch }
  | {
      v: 1;
      kind: 'conversation.read';
      workspaceId: string;
      conversationId: string;
      reader: { type: 'visitor' | 'member'; id: string };
      /** For a member reader these are in seq space. For a visitor reader, public_seq space. */
      deliveredSeq: number;
      readSeq: number;
      /**
       * For a member reader: the highest public_seq at or below readSeq, computed on the server.
       * This is the only read position a visitor may see, because readSeq would reveal internal notes.
       */
      publicReadSeq: number | null;
    }
  /** Machine translations for members are stored (ADR-0024). A hint: members read them through REST. */
  | { v: 1; kind: 'message.translated'; workspaceId: string; conversationId: string; messageId: string; languages: string[] }
  /** A message changed after it was sent, such as a WhatsApp file now attached (ADR-0026). A hint: members read it through REST. */
  | { v: 1; kind: 'message.updated'; workspaceId: string; conversationId: string; messageId: string }
  /** A conversation's response-time clocks changed (ADR-0041). For the team only. */
  | { v: 1; kind: 'conversation.targets'; workspaceId: string; conversationId: string; responseTargets: ResponseTargetsHint | null };

/** What the team's clients are told of a conversation's response-time target: the API's `responseTargets`. */
export interface ResponseTargetsHint {
  targetId: string;
  targetName: string;
  clocks: { kind: 'first_reply' | 'next_reply' | 'resolution'; startedAt: string; dueAt: string | null }[];
}

/**
 * The allowlist from agent events to visitor events. A new DomainEvent kind fails to compile here
 * until someone decides what visitors may see. Fields are copied one by one, never spread, so a new
 * field on an agent type cannot leak by default.
 */
export function toVisitorEvent(event: DomainEvent, options: { showAgentNames?: boolean } = {}): VisitorEvent | null {
  switch (event.kind) {
    case 'message.created': {
      const { message } = event;
      if (message.visibility !== 'public' || message.type === 'internal_note' || message.publicSeq === null) return null;
      return {
        v: 1,
        type: 'message.created',
        data: {
          message: {
            id: message.id,
            conversationId: message.conversationId,
            seq: message.publicSeq,
            clientMessageId: message.sender.type === 'visitor' ? message.clientMessageId : null,
            sender: { type: message.sender.type, displayName: message.sender.type === 'member' && !options.showAgentNames ? null : message.sender.displayName },
            type: message.type,
            content: message.content,
            // Field by field, and with the visitor's own route: an agent's URL means nothing to them.
            attachments: message.attachments.map((file) => ({ id: file.id, filename: file.filename, contentType: file.contentType, size: file.size, url: `/api/v1/widget/attachments/${file.id}` })),
            createdAt: message.createdAt,
            ...(message.assistant ? { assistant: { kind: message.assistant.kind, ...(message.assistant.custom ? { custom: true } : {}) } } : {}),
            // A member's reply sent translated: what they wrote, field by field.
            ...(message.sender.type === 'member' && message.original ? { original: { language: message.original.language, content: message.original.content } } : {}),
            // A greeting, or a rule's message (ADR-0040): from the website. Which rule is for the team.
            ...(message.sender.type === 'system' && (message.greeting || message.automation || message.flow) ? { greeting: true } : {}),
            // A flow's question (ADR-0042): its step and buttons, field by field. Which flow is for the team.
            ...(message.sender.type === 'system' && message.flow?.choices ? { flow: { stepId: message.flow.stepId, choices: message.flow.choices.map((c) => ({ id: c.id, label: c.label })) } } : {}),
          },
        },
      };
    }
    case 'conversation.updated':
      return event.conversation.status === undefined
        ? null
        : { v: 1, type: 'conversation.status', data: { conversationId: event.conversation.id, status: event.conversation.status } };
    case 'conversation.read':
      return event.reader.type === 'member' && event.publicReadSeq !== null
        ? { v: 1, type: 'conversation.read', data: { conversationId: event.conversationId, readSeq: event.publicReadSeq } }
        : null;
    case 'conversation.created':
      return null;
    case 'message.translated':
      // For the team only. A visitor reads what they wrote.
      return null;
    case 'message.updated':
      // Only WhatsApp messages change so far, and nobody reads those through the widget.
      return null;
    case 'conversation.targets':
      // The team's own promise to answer: nothing a visitor sees.
      return null;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

/** Rooms are named under their workspace, so that an ID from another tenant reaches an empty room. */
export const hubName = (workspaceId: string) => `workspace:${workspaceId}`;
export const roomName = (workspaceId: string, conversationId: string) => `conversation:${workspaceId}:${conversationId}`;
