/**
 * Old conversations' messages in files (ADR-0049): the file's format, and reading it back as the rows the message
 * queries give. A conversation's `conversation_storage` row names its files. See
 * docs/architecture/data-model.md#messages-in-file-storage.
 */
import type { AssistantMessageKind, StoredMessage } from './repositories';
import type { VisitorMessageRow } from './visitor-repository';

/** Where stored messages are read from: the installation's bucket. Null when there is no such object. */
export interface StoredMessageFiles {
  read(key: string): Promise<ArrayBuffer | null>;
}

/** A message as its row was, with its translations. Names are not kept: they are looked up when it is read. */
export interface StoredFileMessage {
  id: string;
  seq: number;
  publicSeq: number | null;
  clientMessageId: string | null;
  senderType: 'visitor' | 'member' | 'system';
  senderId: string | null;
  type: 'text' | 'image' | 'file' | 'system' | 'internal_note';
  visibility: 'public' | 'internal';
  content: string;
  /** As stored, a JSON object or null. */
  metadataJson: string | null;
  createdAt: number;
  assistantId: string | null;
  originalLanguage: string | null;
  /** Every row of message_translations, what a member wrote before it was translated included. */
  translations: { language: string; content: string; model: string; createdAt: number }[];
}

export const STORED_FILE_VERSION = 1;

export interface StoredFile {
  v: typeof STORED_FILE_VERSION;
  workspaceId: string;
  conversationId: string;
  messages: StoredFileMessage[];
}

/** One file of a conversation, as `conversation_storage.parts_json` lists it. */
export interface StoredPart {
  key: string;
  firstSeq: number;
  lastSeq: number;
  /** Null when no message in it is public. */
  firstPublicSeq: number | null;
  lastPublicSeq: number | null;
  messages: number;
}

/** Under the conversation's prefix, which erasure and retention delete whole. Fixed by the range, so a repeat writes over it. */
export function storedPartKey(workspaceId: string, conversationId: string, firstSeq: number, lastSeq: number): string {
  return `w/${workspaceId}/c/${conversationId}/messages.${firstSeq}-${lastSeq}.json.gz`;
}

export async function encodeStoredFile(file: StoredFile): Promise<ArrayBuffer> {
  return new Response(new Blob([JSON.stringify(file)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}

/** A stored file could not be read, or is not this conversation's. The messages are not shown as missing: the request fails. */
export class StoredMessagesUnavailable extends Error {
  constructor(
    readonly key: string,
    reason: string,
  ) {
    super(`stored messages unavailable: ${reason}`);
    this.name = 'StoredMessagesUnavailable';
  }
}

export async function decodeStoredFile(bytes: ArrayBuffer, expected: { key: string; workspaceId: string; conversationId: string }): Promise<StoredFileMessage[]> {
  let file: StoredFile;
  try {
    file = (await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json()) as StoredFile;
  } catch {
    throw new StoredMessagesUnavailable(expected.key, 'unreadable');
  }
  if (file.v !== STORED_FILE_VERSION) throw new StoredMessagesUnavailable(expected.key, 'version');
  // The key already names both. Checked again, so that a file in the wrong place shows nothing of another tenant.
  if (file.workspaceId !== expected.workspaceId || file.conversationId !== expected.conversationId) throw new StoredMessagesUnavailable(expected.key, 'owner');
  return file.messages;
}

export function partsOf(partsJson: string): StoredPart[] {
  return JSON.parse(partsJson) as StoredPart[];
}

/**
 * Up to `limit` stored messages next to `bound` in the direction asked, oldest first: by `seq` for members, or by
 * `publicSeq` for visitors, who get public messages only. Reads only the files the page reaches into.
 */
export async function storedPage(input: {
  files: StoredMessageFiles;
  workspaceId: string;
  conversationId: string;
  parts: StoredPart[];
  by: 'seq' | 'publicSeq';
  backward: boolean;
  bound: number;
  limit: number;
}): Promise<StoredFileMessage[]> {
  const { by, backward, bound, limit } = input;
  const position = (m: StoredFileMessage) => (by === 'seq' ? m.seq : m.publicSeq);
  const reach = input.parts.filter((part) => {
    const first = by === 'seq' ? part.firstSeq : part.firstPublicSeq;
    const last = by === 'seq' ? part.lastSeq : part.lastPublicSeq;
    if (first === null || last === null) return false;
    return backward ? first < bound : last > bound;
  });
  if (backward) reach.reverse();
  const found: StoredFileMessage[] = [];
  for (const part of reach) {
    if (found.length >= limit) break;
    const bytes = await input.files.read(part.key);
    if (!bytes) throw new StoredMessagesUnavailable(part.key, 'missing');
    const messages = await decodeStoredFile(bytes, { key: part.key, workspaceId: input.workspaceId, conversationId: input.conversationId });
    const wanted = messages.filter((m) => {
      // Rule 4: a visitor's page is built from public messages only.
      if (by === 'publicSeq' && (m.visibility !== 'public' || m.publicSeq === null)) return false;
      const at = position(m) as number;
      return backward ? at < bound : at > bound;
    });
    wanted.sort((a, b) => (position(a) as number) - (position(b) as number));
    found.push(...(backward ? wanted.reverse() : wanted));
  }
  const page = found.slice(0, limit);
  return backward ? page.reverse() : page;
}

/** The page of `limit` from rows of two sources that hold different messages, each already the nearest of its own. */
export function mergePage<T extends { seq: number }>(a: T[], b: T[], backward: boolean, limit: number): T[] {
  const all = [...a, ...b].sort((x, y) => x.seq - y.seq);
  return backward ? all.slice(Math.max(0, all.length - limit)) : all.slice(0, limit);
}

/** What `json_extract(metadata_json, '$.a.b')` gives: text for an object or array, 1 or 0 for true or false. */
function extract(metadata: Record<string, unknown> | null, ...path: string[]): string | number | null {
  let value: unknown = metadata;
  for (const key of path) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    value = (value as Record<string, unknown>)[key];
  }
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'object') return JSON.stringify(value);
  return value as string | number;
}

function metadataOf(message: StoredFileMessage): Record<string, unknown> | null {
  return message.metadataJson === null ? null : (JSON.parse(message.metadataJson) as Record<string, unknown>);
}

const text = (value: string | number | null): string | null => (value === null ? null : String(value));

/** Who wrote a stored message, as the message queries' joins find them. */
export interface StoredSender {
  senderName: string | null;
  senderRemoved: number | null;
}

/** One key per author, for looking names up once a page. */
export function senderKey(message: Pick<StoredFileMessage, 'senderType' | 'senderId' | 'assistantId'>): string {
  return `${message.senderType}:${message.senderId ?? ''}:${message.assistantId ?? ''}`;
}

function originalOf(message: StoredFileMessage): string | null {
  if (message.originalLanguage === null) return null;
  return message.translations.find((t) => t.language === message.originalLanguage)?.content ?? null;
}

/** A stored message as MESSAGE_SELECT in repositories.ts gives a message in D1. Agents only: it includes internal notes. */
export function storedMessageRow(message: StoredFileMessage, at: { workspaceId: string; conversationId: string }, sender: StoredSender | undefined): StoredMessage & { translationsJson: string } {
  const metadata = metadataOf(message);
  const byAssistant = message.assistantId !== null;
  const system = message.senderType === 'system';
  const note = message.type === 'internal_note';
  return {
    id: message.id,
    workspaceId: at.workspaceId,
    // A message with files stays in D1.
    attachmentsJson: '[]',
    conversationId: at.conversationId,
    seq: message.seq,
    publicSeq: message.publicSeq,
    clientMessageId: message.clientMessageId,
    senderType: message.senderType,
    senderId: message.senderId,
    type: message.type,
    visibility: message.visibility,
    content: message.content,
    createdAt: message.createdAt,
    senderName: sender?.senderName ?? null,
    senderRemoved: sender?.senderRemoved ?? 0,
    assistantKind: byAssistant ? ((extract(metadata, 'assistant') ?? 'answer') as AssistantMessageKind) : null,
    assistantReason: byAssistant ? text(extract(metadata, 'reason')) : null,
    assistantCustom: byAssistant ? (extract(metadata, 'custom') as number | null) : null,
    translationsJson: JSON.stringify(message.translations.filter((t) => t.language !== message.originalLanguage).map(({ language, content }) => ({ language, content }))),
    originalLanguage: message.originalLanguage,
    originalContent: originalOf(message),
    whatsappJson: text(extract(metadata, 'whatsapp')),
    messengerJson: text(extract(metadata, 'messenger')),
    telegramJson: text(extract(metadata, 'telegram')),
    emailJson: text(extract(metadata, 'email')),
    greetingId: system ? text(extract(metadata, 'greeting', 'id')) : null,
    automationRuleId: note || system ? text(extract(metadata, 'automation', 'ruleId')) : null,
    automationRuleName: note || system ? text(extract(metadata, 'automation', 'ruleName')) : null,
    flowJson: system ? text(extract(metadata, 'flow')) : null,
    mentionsJson: note ? text(extract(metadata, 'mentions')) : null,
  };
}

/**
 * A stored message as MESSAGE_SELECT in visitor-repository.ts gives one, in the visitor's own numbering. Null for
 * anything that is not public, which a visitor never gets (rule 4).
 */
export function storedVisitorRow(message: StoredFileMessage, conversationId: string, sender: StoredSender | undefined): VisitorMessageRow | null {
  if (message.visibility !== 'public' || message.publicSeq === null || message.type === 'internal_note') return null;
  const metadata = metadataOf(message);
  const byAssistant = message.assistantId !== null;
  const system = message.senderType === 'system';
  const member = message.senderType === 'member';
  const greeting = system && (extract(metadata, 'greeting', 'id') !== null || extract(metadata, 'automation', 'ruleId') !== null || extract(metadata, 'flow', 'flowId') !== null);
  return {
    id: message.id,
    attachmentsJson: '[]',
    conversationId,
    seq: message.publicSeq,
    clientMessageId: message.senderType === 'visitor' ? message.clientMessageId : null,
    senderType: message.senderType,
    type: message.type,
    content: message.content,
    createdAt: message.createdAt,
    senderName: sender?.senderName ?? null,
    assistantKind: byAssistant ? ((extract(metadata, 'assistant') ?? 'answer') as AssistantMessageKind) : null,
    assistantCustom: byAssistant ? (extract(metadata, 'custom') as number | null) : null,
    originalLanguage: member ? message.originalLanguage : null,
    originalContent: member ? originalOf(message) : null,
    greeting: greeting ? 1 : null,
    flowJson: system ? text(extract(metadata, 'flow')) : null,
  };
}

/**
 * The authors of stored messages, by `senderKey`: the joins of MESSAGE_SELECT, over a list instead of `messages`.
 * ?1 is the workspace and ?2 a JSON array of `{ k, t, s, a }`: key, sender type, sender ID, assistant ID.
 */
export const STORED_SENDERS_SQL = `SELECT e.value ->> 'k' AS k, COALESCE(u.name, ct.name, asst.name) AS senderName,
    (sm.removed_at IS NOT NULL OR u.disabled_at IS NOT NULL) AS senderRemoved
  FROM json_each(?2) e
  LEFT JOIN workspace_members sm ON e.value ->> 't' = 'member' AND sm.workspace_id = ?1 AND sm.id = e.value ->> 's'
  LEFT JOIN users u ON u.id = sm.user_id
  LEFT JOIN visitors sv ON e.value ->> 't' = 'visitor' AND sv.workspace_id = ?1 AND sv.id = e.value ->> 's'
  LEFT JOIN whatsapp_identities wi ON e.value ->> 't' = 'visitor' AND wi.workspace_id = ?1 AND wi.id = e.value ->> 's'
  LEFT JOIN contacts ct ON ct.workspace_id = ?1
    AND ct.id = COALESCE(sv.contact_id, wi.contact_id, CASE WHEN e.value ->> 't' = 'visitor' AND substr(e.value ->> 's', 1, 5) = 'cont_' THEN e.value ->> 's' END)
  LEFT JOIN assistant_settings asst ON e.value ->> 'a' IS NOT NULL AND asst.workspace_id = ?1 AND asst.id = e.value ->> 'a'`;

export async function storedSenders(d1: D1Database, workspaceId: string, messages: StoredFileMessage[]): Promise<Map<string, StoredSender>> {
  const authors = new Map<string, { k: string; t: string; s: string | null; a: string | null }>();
  for (const m of messages) authors.set(senderKey(m), { k: senderKey(m), t: m.senderType, s: m.senderId, a: m.assistantId });
  if (authors.size === 0) return new Map();
  const { results } = await d1
    .prepare(STORED_SENDERS_SQL)
    .bind(workspaceId, JSON.stringify([...authors.values()]))
    .all<{ k: string } & StoredSender>();
  return new Map(results.map((row) => [row.k, { senderName: row.senderName, senderRemoved: row.senderRemoved }]));
}
