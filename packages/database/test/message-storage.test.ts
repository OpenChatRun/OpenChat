// ADR-0049: messages in file storage read back as the messages in D1 did.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  authorizeWorkspaceMember,
  encodeStoredFile,
  openDatabase,
  repositories,
  storedPartKey,
  visitorRepositories,
  STORED_FILE_VERSION,
  type StoredFileMessage,
  type StoredMessageFiles,
  type StoredPart,
  type VisitorContext,
  type WorkspaceContext,
} from '../src/index';

const db = openDatabase(env.DB);
const d1 = env.DB;

/** A bucket in memory, which counts its reads. */
function bucket() {
  const objects = new Map<string, ArrayBuffer>();
  const read: string[] = [];
  const files: StoredMessageFiles = {
    read: async (key) => {
      read.push(key);
      return objects.get(key) ?? null;
    },
  };
  return { objects, read, files };
}

async function seed() {
  await d1.batch(
    [
      `DELETE FROM workspaces`,
      `DELETE FROM users`,
      `DELETE FROM outbox`,
      `INSERT INTO users (id,email,name,password_hash,created_at,updated_at) VALUES ('u1','one@x.test','One','!',1,1),('u2','two@x.test','Two','!',1,1)`,
      `INSERT INTO workspaces (id,name,slug,created_at,updated_at) VALUES ('w1','A','a',1,1),('w2','B','b',1,1)`,
      `INSERT INTO workspace_members (id,workspace_id,user_id,role,created_at,updated_at) VALUES ('m1','w1','u1','supervisor',1,1),('m2','w2','u2','supervisor',1,1)`,
      `INSERT INTO websites (id,workspace_id,name,website_key,created_at,updated_at) VALUES ('s1','w1','s','k1',1,1),('s2','w2','s','k2',1,1)`,
      `INSERT INTO contacts (id,workspace_id,name,first_seen_at,last_seen_at,created_at,updated_at) VALUES ('p1','w1','Pat',1,1,1,1),('p9','w1','Other',1,1,1,1),('p2','w2',NULL,1,1,1,1)`,
      `INSERT INTO visitors (id,workspace_id,website_id,contact_id,refresh_token_hash,created_at,last_seen_at) VALUES ('v1','w1','s1','p1','h1',1,1),('v9','w1','s1','p9','h9',1,1)`,
      `INSERT INTO assistant_settings (id,workspace_id,website_id,name,created_at,updated_at) VALUES ('a1','w1','s1','Robo',1,1)`,
      `INSERT INTO conversations (id,workspace_id,website_id,contact_id,status,created_at,updated_at) VALUES ('c1','w1','s1','p1','resolved',1,1),('c2','w2','s2','p2','resolved',1,1)`,
    ].map((s) => d1.prepare(s)),
  );
}

interface Seeded {
  sender: 'visitor' | 'member' | 'system';
  senderId?: string | null;
  type?: 'text' | 'system' | 'internal_note';
  content?: string;
  metadata?: Record<string, unknown>;
  assistantId?: string;
  originalLanguage?: string;
  translations?: Record<string, string>;
}

/** Messages straight into the table, numbered as sending numbers them. */
async function insertMessages(conversationId: string, list: Seeded[]) {
  let seq = (await d1.prepare(`SELECT last_message_seq AS n FROM conversations WHERE id = ?1`).bind(conversationId).first<{ n: number }>())!.n;
  let publicSeq = (await d1.prepare(`SELECT last_public_seq AS n FROM conversations WHERE id = ?1`).bind(conversationId).first<{ n: number }>())!.n;
  const statements: D1PreparedStatement[] = [];
  for (const m of list) {
    seq += 1;
    const type = m.type ?? 'text';
    const internal = type === 'internal_note';
    if (!internal) publicSeq += 1;
    const id = `${conversationId}-m${seq}`;
    const senderId = m.senderId === undefined ? (m.sender === 'member' ? 'm1' : m.sender === 'visitor' ? 'v1' : null) : m.senderId;
    statements.push(
      d1
        .prepare(
          `INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, client_message_id, sender_type, sender_id, message_type, visibility, content, metadata_json, created_at, assistant_id, original_language)
           VALUES (?1, 'w1', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
        )
        .bind(id, conversationId, seq, internal ? null : publicSeq, `client-${seq}`, m.sender, senderId, type, internal ? 'internal' : 'public', m.content ?? `message ${seq}`, JSON.stringify(m.metadata ?? {}), 1000 + seq, m.assistantId ?? null, m.originalLanguage ?? null),
    );
    for (const [language, content] of Object.entries(m.translations ?? {})) {
      statements.push(d1.prepare(`INSERT INTO message_translations (workspace_id, message_id, language, content, model, created_at) VALUES ('w1', ?1, ?2, ?3, 'model', 5)`).bind(id, language, content));
    }
  }
  statements.push(d1.prepare(`UPDATE conversations SET last_message_seq = ?2, last_public_seq = ?3 WHERE id = ?1`).bind(conversationId, seq, publicSeq));
  await d1.batch(statements);
}

/**
 * What the sweep of step 2 will do, by hand: the messages from `firstSeq` to `lastSeq`, except `keep`, go to one file,
 * the conversation's storage row gains the part, and the rows are deleted.
 */
async function moveToStorage(objects: Map<string, ArrayBuffer>, conversationId: string, firstSeq: number, lastSeq: number, keep: number[] = []) {
  const { results } = await d1
    .prepare(
      `SELECT m.id, m.seq, m.public_seq AS publicSeq, m.client_message_id AS clientMessageId, m.sender_type AS senderType, m.sender_id AS senderId, m.message_type AS type, m.visibility,
              m.content, m.metadata_json AS metadataJson, m.created_at AS createdAt, m.assistant_id AS assistantId, m.original_language AS originalLanguage,
              (SELECT COALESCE(json_group_array(json_object('language', t.language, 'content', t.content, 'model', t.model, 'createdAt', t.created_at)), '[]')
                 FROM message_translations t WHERE t.workspace_id = m.workspace_id AND t.message_id = m.id) AS translationsJson
         FROM messages m WHERE m.workspace_id = 'w1' AND m.conversation_id = ?1 AND m.seq BETWEEN ?2 AND ?3 ORDER BY m.seq`,
    )
    .bind(conversationId, firstSeq, lastSeq)
    .all<Omit<StoredFileMessage, 'translations'> & { translationsJson: string }>();
  const messages: StoredFileMessage[] = results.filter((row) => !keep.includes(row.seq)).map(({ translationsJson, ...row }) => ({ ...row, translations: JSON.parse(translationsJson) as StoredFileMessage['translations'] }));
  const key = storedPartKey('w1', conversationId, firstSeq, lastSeq);
  objects.set(key, await encodeStoredFile({ v: STORED_FILE_VERSION, workspaceId: 'w1', conversationId, messages }));
  const publicSeqs = messages.map((m) => m.publicSeq).filter((n): n is number => n !== null);
  const part: StoredPart = { key, firstSeq, lastSeq, firstPublicSeq: publicSeqs[0] ?? null, lastPublicSeq: publicSeqs.at(-1) ?? null, messages: messages.length };
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO conversation_storage (workspace_id, conversation_id, through_seq, parts_json, messages, public_messages, stored_at) VALUES ('w1', ?1, ?2, json_array(json(?3)), ?4, ?5, 9)
         ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET through_seq = excluded.through_seq, parts_json = json_insert(parts_json, '$[#]', json(?3)),
           messages = messages + excluded.messages, public_messages = public_messages + excluded.public_messages`,
      )
      .bind(conversationId, lastSeq, JSON.stringify(part), messages.length, publicSeqs.length),
    d1.prepare(`DELETE FROM messages WHERE workspace_id = 'w1' AND id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(messages.map((m) => m.id))),
  ]);
  return key;
}

async function member(): Promise<WorkspaceContext> {
  const ctx = await authorizeWorkspaceMember(db, 'u1', 'w1');
  if (!ctx) throw new Error('expected a context');
  return ctx;
}

const visitor = (overrides: Partial<VisitorContext> = {}): VisitorContext => ({ workspaceId: 'w1', websiteId: 's1', visitorId: 'v1', contactId: 'p1', allowedOrigins: [], showAgentNames: true, blocked: false, ...overrides }) as VisitorContext;

/** JSON columns compared as values: SQLite and JavaScript may order or space them differently. */
function comparable<T extends object>(rows: T[]) {
  // `inStorage` is the one thing a stored message says that it did not say in D1.
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'inStorage').map(([key, value]) => [key, key.endsWith('Json') && typeof value === 'string' ? JSON.parse(value) : value])));
}

const EVERY_KIND: Seeded[] = [
  { sender: 'system', type: 'system', content: 'Hello! How can we help?', metadata: { greeting: { id: 'g1' } } },
  { sender: 'visitor', content: 'Where is my order?' },
  { sender: 'system', content: 'It is on its way.', assistantId: 'a1', metadata: { sources: ['x'] } },
  { sender: 'system', content: 'A colleague will answer.', assistantId: 'a1', metadata: { assistant: 'handover', reason: 'asked', custom: true } },
  { sender: 'member', type: 'internal_note', content: 'Check with @Two', metadata: { mentions: { memberIds: ['m2'], teamIds: [] } } },
  { sender: 'member', content: 'Votre commande arrive demain.', originalLanguage: 'en', translations: { en: 'Your order arrives tomorrow.' } },
  { sender: 'visitor', content: 'Merci', translations: { en: 'Thanks' } },
  { sender: 'system', type: 'system', content: 'Anything else?', metadata: { automation: { ruleId: 'r1', ruleName: 'Nudge' } } },
  { sender: 'system', type: 'system', content: 'Pick one', metadata: { flow: { flowId: 'f1', buttons: [{ id: 'b', label: 'Yes' }] } } },
  { sender: 'visitor', content: 'By email', metadata: { email: { from: 'pat@x.test' } } },
  { sender: 'member', content: 'On WhatsApp', metadata: { whatsapp: { delivery: 'read' }, messenger: { delivery: 'sent' }, telegram: { delivery: 'sent' } } },
  { sender: 'member', senderId: 'gone', content: 'From someone who left' },
];

beforeEach(seed);

describe('a stored message reads as it did in D1', () => {
  it('for members, every kind of message', async () => {
    const { objects, files } = bucket();
    await insertMessages('c1', EVERY_KIND);
    const repos = repositories(db, await member());
    const before = await repos.messages.list('c1', { limit: 100 }, files);
    expect(before).toHaveLength(EVERY_KIND.length);
    await moveToStorage(objects, 'c1', 1, EVERY_KIND.length);
    expect((await d1.prepare(`SELECT count(*) AS n FROM messages WHERE conversation_id = 'c1'`).first<{ n: number }>())!.n).toBe(0);
    expect(comparable(await repos.messages.list('c1', { limit: 100 }, files))).toEqual(comparable(before));
  });

  it('for visitors, in their own numbering', async () => {
    const { objects, files } = bucket();
    await insertMessages('c1', EVERY_KIND);
    const repos = visitorRepositories(db, visitor());
    const before = await repos.messages.list('c1', { limit: 100 }, files);
    expect(before).toHaveLength(EVERY_KIND.length - 1);
    await moveToStorage(objects, 'c1', 1, EVERY_KIND.length);
    expect(comparable(await repos.messages.list('c1', { limit: 100 }, files))).toEqual(comparable(before));
  });
});

describe('pages across D1 and files', () => {
  /** 250 messages: 1 to 100 and 101 to 150 in two files, except 40 and 120, which stay as messages with files do. */
  async function long() {
    const store = bucket();
    await insertMessages('c1', Array.from({ length: 250 }, (_, i): Seeded => (i % 10 === 3 ? { sender: 'member', type: 'internal_note' } : { sender: i % 2 ? 'member' : 'visitor' })));
    await moveToStorage(store.objects, 'c1', 1, 100, [40]);
    await moveToStorage(store.objects, 'c1', 101, 150, [120]);
    return store;
  }
  const everySeq = Array.from({ length: 250 }, (_, i) => i + 1);

  it('walks backward from the newest without a gap or a repeat', async () => {
    const { files } = await long();
    const repos = repositories(db, await member());
    const seen: number[] = [];
    let beforeSeq: number | undefined = 1_000_000;
    for (;;) {
      const page = await repos.messages.list('c1', { beforeSeq, limit: 30 }, files);
      if (page.length === 0) break;
      expect(page.map((m) => m.seq)).toEqual([...page.map((m) => m.seq)].sort((a, b) => a - b));
      seen.unshift(...page.map((m) => m.seq));
      beforeSeq = page[0]!.seq;
    }
    expect(seen).toEqual(everySeq);
  });

  it('walks forward from the oldest without a gap or a repeat', async () => {
    const { files } = await long();
    const repos = repositories(db, await member());
    const seen: number[] = [];
    let afterSeq = 0;
    for (;;) {
      const page = await repos.messages.list('c1', { afterSeq, limit: 45 }, files);
      if (page.length === 0) break;
      seen.push(...page.map((m) => m.seq));
      afterSeq = page.at(-1)!.seq;
    }
    expect(seen).toEqual(everySeq);
  });

  it('walks a visitor through public messages only, both ways', async () => {
    const { files } = await long();
    const repos = visitorRepositories(db, visitor());
    const forward: number[] = [];
    for (let afterSeq = 0; ; ) {
      const page = await repos.messages.list('c1', { afterSeq, limit: 40 }, files);
      if (page.length === 0) break;
      expect(page.every((m) => (m.type as string) !== 'internal_note')).toBe(true);
      forward.push(...page.map((m) => m.seq));
      afterSeq = page.at(-1)!.seq;
    }
    const publicCount = 250 - 25;
    expect(forward).toEqual(Array.from({ length: publicCount }, (_, i) => i + 1));
    const backward: number[] = [];
    for (let beforeSeq = 1_000_000; ; ) {
      const page = await repos.messages.list('c1', { beforeSeq, limit: 40 }, files);
      if (page.length === 0) break;
      backward.unshift(...page.map((m) => m.seq));
      beforeSeq = page[0]!.seq;
    }
    expect(backward).toEqual(forward);
  });

  it('reads no file for a page that D1 fills with newer messages, and only the files a page reaches', async () => {
    const { files, read } = await long();
    const repos = repositories(db, await member());
    await repos.messages.list('c1', { beforeSeq: 1_000_000, limit: 50 }, files);
    await repos.messages.list('c1', { afterSeq: 150, limit: 50 }, files);
    expect(read).toEqual([]);
    await repos.messages.list('c1', { beforeSeq: 160, limit: 20 }, files);
    expect(read).toEqual([storedPartKey('w1', 'c1', 101, 150)]);
    read.length = 0;
    await repos.messages.list('c1', { afterSeq: 0, limit: 20 }, files);
    expect(read).toEqual([storedPartKey('w1', 'c1', 1, 100)]);
  });

  it('continues after a new message, which needs nothing restored', async () => {
    const { files } = await long();
    await insertMessages('c1', [{ sender: 'visitor', content: 'I am back' }]);
    const repos = repositories(db, await member());
    const page = await repos.messages.list('c1', { afterSeq: 248, limit: 10 }, files);
    expect(page.map((m) => m.seq)).toEqual([249, 250, 251]);
  });
});

describe('who may read stored messages', () => {
  async function stored() {
    const store = bucket();
    await insertMessages('c1', EVERY_KIND);
    await moveToStorage(store.objects, 'c1', 1, EVERY_KIND.length);
    return store;
  }

  it('never gives a visitor an internal note', async () => {
    const { files } = await stored();
    const page = await visitorRepositories(db, visitor()).messages.list('c1', { limit: 100 }, files);
    expect(page.some((m) => m.content.includes('Check with'))).toBe(false);
    expect(JSON.stringify(page)).not.toContain('mentions');
  });

  it('gives another visitor, another website and another workspace nothing, and reads no file for them', async () => {
    const { files, read } = await stored();
    expect(await visitorRepositories(db, visitor({ visitorId: 'v9', contactId: 'p9' })).messages.list('c1', { limit: 100 }, files)).toEqual([]);
    expect(await visitorRepositories(db, visitor({ websiteId: 's2' })).messages.list('c1', { limit: 100 }, files)).toEqual([]);
    const other = await authorizeWorkspaceMember(db, 'u2', 'w2');
    expect(await repositories(db, other!).messages.list('c1', { limit: 100 }, files)).toEqual([]);
    expect(read).toEqual([]);
  });

  it('fails, and does not show a gap, when a file is missing or is not this conversation\'s', async () => {
    const { objects, files } = await stored();
    const key = storedPartKey('w1', 'c1', 1, EVERY_KIND.length);
    const repos = repositories(db, await member());
    objects.set(key, await encodeStoredFile({ v: STORED_FILE_VERSION, workspaceId: 'w2', conversationId: 'c2', messages: [] }));
    await expect(repos.messages.list('c1', { limit: 100 }, files)).rejects.toThrow(/owner/);
    objects.delete(key);
    await expect(repos.messages.list('c1', { limit: 100 }, files)).rejects.toThrow(/missing/);
  });
});

describe('contact export', () => {
  it('includes stored messages in order, with notes only when asked', async () => {
    const { objects, files } = bucket();
    await insertMessages('c1', EVERY_KIND);
    const contacts = repositories(db, await member()).contacts;
    const before = await contacts.exportData('p1', true, files);
    await moveToStorage(objects, 'c1', 1, 6);
    const after = await contacts.exportData('p1', true, files);
    expect(comparable(after!.messages)).toEqual(comparable(before!.messages));
    const withoutNotes = await contacts.exportData('p1', false, files);
    expect(withoutNotes!.messages).toHaveLength(EVERY_KIND.length - 1);
    expect(withoutNotes!.messages.some((m) => m.visibility === 'internal')).toBe(false);
  });
});
