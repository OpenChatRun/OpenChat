// Merging contacts (ADR-0037 step 1). See docs/architecture/data-model.md#merging-contacts.
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { hashPassword } from '@openchat/auth';
import { eraseContactAsInstallationAdmin } from '@openchat/core';
import { authorizeInstallationAdmin, emailCustomer, expireContacts, openDatabase, purgeHousekeeping, receiveChannelMessage, saveFlowDetail, visitorRepositories, webhookEndpointsForContact } from '@openchat/database';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';

const ORIGIN = 'https://chat.example.com';
const SITE = 'https://shop.example';
const PASSWORD = 'correct horse battery';
const W = '/api/v1/workspaces/work_1';
const testEnv = env as unknown as Env;

let counter = 0;
async function call(method: string, path: string, token: string | null, body?: unknown, origin?: string) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'cf-connecting-ip': `203.0.113.${++counter}`,
        ...(origin ? { origin } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;
const one = <T = Record<string, unknown>>(sql: string) => env.DB.prepare(sql).first<T>();
const count = async (sql: string) => (await env.DB.prepare(`SELECT count(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;
const merge = (kept: string, duplicate: string, token = tokens.supervisor) => call('POST', `${W}/contacts/${kept}/merge`, token, { contactId: duplicate });

let hash = '';
const tokens = { supervisor: '', agent: '', admin: '' };
const login = async (email: string) => (await json<{ accessToken: string }>(await call('POST', '/api/v1/auth/login', null, { email, password: PASSWORD, clientType: 'mobile' }))).accessToken;

const TABLES = [
  'webhook_endpoints', 'audit_log', 'outbox', 'conversation_read_cursors', 'attachments', 'messages', 'conversation_events', 'contact_tags', 'tags', 'conversations',
  'visitors', 'whatsapp_identities', 'messenger_identities', 'telegram_identities', 'contact_not_duplicates', 'contacts', 'websites', 'workspace_members', 'auth_sessions', 'workspaces', 'users', 'installation',
];

beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

// Ann is three contacts: a browser on the shop (cont_web), a Telegram user (cont_tg) and an email sender (cont_mail).
beforeEach(async () => {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_test', 'Test', '${ORIGIN}', 1, 1)`),
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('work_1', 'One', 'one', 1, 1), ('work_2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES
       ('user_sup', 'sup@example.com', 'Sue', ?1, 0, 1, 1), ('user_agent', 'agent@example.com', 'Al', ?1, 0, 1, 1), ('user_admin', 'admin@example.com', 'Ad', ?1, 1, 1, 1)`,
    ).bind(hash),
    env.DB.prepare(
      `INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES
       ('mem_sup', 'work_1', 'user_sup', 'supervisor', 'active', 1, 1), ('mem_agent', 'work_1', 'user_agent', 'agent', 'active', 1, 1), ('mem_admin', 'work_1', 'user_admin', 'agent', 'active', 1, 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES
       ('site_1', 'work_1', 'Shop', 'key_shop', '["${SITE}"]', 1, 1), ('site_2', 'work_1', 'Blog', 'key_blog', '["https://blog.example"]', 1, 1),
       ('site_x', 'work_2', 'Other', 'key_x', '[]', 1, 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO contacts (id, workspace_id, name, email, phone, attributes_json, follow_up_consent_at, follow_up_consent_source, email_trusted_at, first_seen_at, last_seen_at, created_at, updated_at) VALUES
       ('cont_web', 'work_1', NULL, NULL, NULL, '{"plan":"pro","city":"Leeds"}', NULL, NULL, NULL, 3000, 9000, 1, 1),
       ('cont_tg', 'work_1', 'Ann T', NULL, '+447700900123', '{}', NULL, NULL, NULL, 2000, 5000, 1, 1),
       ('cont_mail', 'work_1', 'Ann Mail', 'ann@example.com', NULL, '{"plan":"free","vip":true}', 7000, 'email', 8000, 1000, 4000, 1, 1),
       ('cont_bob', 'work_1', 'Bob', 'bob@example.com', NULL, '{}', NULL, NULL, NULL, 1000, 2000, 1, 1),
       ('cont_tg2', 'work_1', 'Other Telegram', NULL, NULL, '{}', NULL, NULL, NULL, 1000, 2000, 1, 1),
       ('cont_x', 'work_2', 'Elsewhere', NULL, NULL, '{}', NULL, NULL, NULL, 1000, 2000, 1, 1)`,
    ),
    env.DB.prepare(`INSERT INTO visitors (id, workspace_id, website_id, contact_id, refresh_token_hash, created_at, last_seen_at) VALUES ('vis_web', 'work_1', 'site_1', 'cont_web', 'h_web', 3000, 9000)`),
    env.DB.prepare(
      `INSERT INTO telegram_identities (id, workspace_id, contact_id, bot_id, user_id, created_at, updated_at) VALUES
       ('tgi_ann', 'work_1', 'cont_tg', 'bot_1', '111', 1, 1), ('tgi_two', 'work_1', 'cont_tg2', 'bot_1', '222', 1, 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel, channel_kind, last_message_at, created_at, updated_at) VALUES
       ('conv_web', 'work_1', 'site_1', 'cont_web', 'web', NULL, 9000, 3000, 9000),
       ('conv_tg', 'work_1', 'site_1', 'cont_tg', 'web', 'telegram', 5000, 2000, 5000),
       ('conv_mail', 'work_1', 'site_1', 'cont_mail', 'web', 'email', 4000, 1000, 4000),
       ('conv_tg_blog', 'work_1', 'site_2', 'cont_tg', 'web', NULL, 4500, 2000, 4500),
       ('conv_bob', 'work_1', 'site_1', 'cont_bob', 'web', NULL, 2000, 1000, 2000)`,
    ),
    env.DB.prepare(
      `INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, sender_type, sender_id, message_type, visibility, content, created_at) VALUES
       ('msg_web', 'work_1', 'conv_web', 1, 1, 'visitor', 'vis_web', 'text', 'public', 'Hello from the shop', 9000),
       ('msg_tg', 'work_1', 'conv_tg', 1, 1, 'visitor', 'tgi_ann', 'text', 'public', 'Hello from Telegram', 5000),
       ('msg_mail', 'work_1', 'conv_mail', 1, 1, 'visitor', 'cont_mail', 'text', 'public', 'Hello by email', 4000)`,
    ),
    env.DB.prepare(`UPDATE conversations SET last_message_seq = 1, last_public_seq = 1 WHERE id IN ('conv_web', 'conv_tg', 'conv_mail')`),
    env.DB.prepare(`INSERT INTO tags (id, workspace_id, name, created_at) VALUES ('tag_vip', 'work_1', 'vip', 1), ('tag_new', 'work_1', 'new', 1)`),
    env.DB.prepare(`INSERT INTO contact_tags (workspace_id, contact_id, tag_id, created_at) VALUES ('work_1', 'cont_web', 'tag_new', 1), ('work_1', 'cont_mail', 'tag_vip', 1), ('work_1', 'cont_mail', 'tag_new', 1)`),
  ]);
  tokens.supervisor = await login('sup@example.com');
  tokens.agent = await login('agent@example.com');
  tokens.admin = await login('admin@example.com');
});

describe('merging (ADR-0037)', () => {
  it('moves conversations, browsers and identities, fills empty fields, and leaves a pointer', async () => {
    const response = await merge('cont_web', 'cont_tg');
    expect(response.status).toBe(200);
    const body = await json<{ contact: Record<string, unknown>; movedConversations: number }>(response);
    expect(body.movedConversations).toBe(2);
    expect(body.contact).toMatchObject({ id: 'cont_web', name: 'Ann T', phone: '+447700900123', email: null, mergedIntoContactId: null, firstSeenAt: new Date(2000).toISOString(), lastSeenAt: new Date(9000).toISOString() });

    expect(await count(`conversations WHERE contact_id = 'cont_web'`)).toBe(3);
    expect(await count(`conversations WHERE contact_id = 'cont_tg'`)).toBe(0);
    expect(await one(`SELECT contact_id AS c FROM telegram_identities WHERE id = 'tgi_ann'`)).toEqual({ c: 'cont_web' });
    // The duplicate keeps its own fields, and points at the kept contact.
    expect(await one(`SELECT name, phone, merged_into_contact_id AS m FROM contacts WHERE id = 'cont_tg'`)).toEqual({ name: 'Ann T', phone: '+447700900123', m: 'cont_web' });
    // Moved conversations' versions moved, so members' clients read them again.
    expect(await one(`SELECT version FROM conversations WHERE id = 'conv_tg'`)).toEqual({ version: 2 });

    const audit = await one<{ action: string; target_id: string; metadata_json: string; actor_id: string }>(`SELECT action, target_id, metadata_json, actor_id FROM audit_log`);
    expect(audit).toMatchObject({ action: 'contact.merged', target_id: 'cont_web', actor_id: 'user_sup' });
    expect(JSON.parse(audit!.metadata_json)).toEqual({ mergedContactId: 'cont_tg', conversations: 2 });
    const outbox = await one<{ topic: string; aggregate_id: string }>(`SELECT topic, aggregate_id FROM outbox WHERE topic = 'contact.merged'`);
    expect(outbox).toEqual({ topic: 'contact.merged', aggregate_id: 'cont_web' });

    // The duplicate answers for itself, saying where it went, and leaves the Contacts page.
    expect(await json(await call('GET', `${W}/contacts/cont_tg`, tokens.agent))).toMatchObject({ id: 'cont_tg', mergedIntoContactId: 'cont_web' });
    const listed = await json<{ data: { id: string; conversationCount: number }[] }>(await call('GET', `${W}/contacts`, tokens.agent));
    expect(listed.data.map((c) => c.id).sort()).toEqual(['cont_bob', 'cont_mail', 'cont_web']);
    expect(listed.data.find((c) => c.id === 'cont_web')?.conversationCount).toBe(3);
  });

  it('takes an email with its consent and Not spam mark, adds tags, and lets the kept contact\'s attributes win', async () => {
    expect((await merge('cont_web', 'cont_mail')).status).toBe(200);
    const kept = await one<Record<string, unknown>>(
      `SELECT name, email, follow_up_consent_at AS consent, follow_up_consent_source AS source, email_trusted_at AS trusted, attributes_json AS attributes FROM contacts WHERE id = 'cont_web'`,
    );
    expect(kept).toMatchObject({ name: 'Ann Mail', email: 'ann@example.com', consent: 7000, source: 'email', trusted: 8000 });
    expect(JSON.parse(kept!.attributes as string)).toEqual({ plan: 'pro', city: 'Leeds', vip: true });
    const tags = await env.DB.prepare(`SELECT contact_id, tag_id FROM contact_tags ORDER BY contact_id, tag_id`).all();
    expect(tags.results).toEqual([
      { contact_id: 'cont_web', tag_id: 'tag_new' },
      { contact_id: 'cont_web', tag_id: 'tag_vip' },
    ]);
  });

  it('stays blocked, whichever of the two was (ADR-0045)', async () => {
    await env.DB.prepare(`UPDATE contacts SET blocked_at = 5 WHERE id = 'cont_mail'`).run();
    expect((await merge('cont_web', 'cont_mail')).status).toBe(200);
    expect(await one(`SELECT blocked_at AS at FROM contacts WHERE id = 'cont_web'`)).toEqual({ at: 5 });
  });

  it("keeps the team's notes about both", async () => {
    await env.DB.batch([env.DB.prepare(`UPDATE contacts SET notes = 'Prefers email' WHERE id = 'cont_web'`), env.DB.prepare(`UPDATE contacts SET notes = 'Broken jar' WHERE id = 'cont_mail'`)]);
    expect((await merge('cont_web', 'cont_mail')).status).toBe(200);
    expect(await one(`SELECT notes FROM contacts WHERE id = 'cont_web'`)).toEqual({ notes: 'Prefers email\nBroken jar' });
  });

  it('keeps an email the kept contact already has, and its consent', async () => {
    await env.DB.prepare(`UPDATE contacts SET email = 'ANN@example.com', follow_up_consent_at = NULL, email_trusted_at = NULL WHERE id = 'cont_web'`).run();
    expect((await merge('cont_web', 'cont_mail')).status).toBe(200);
    expect(await one(`SELECT email, follow_up_consent_at AS consent, email_trusted_at AS trusted FROM contacts WHERE id = 'cont_web'`)).toEqual({ email: 'ANN@example.com', consent: null, trusted: null });
  });

  it('points earlier duplicates at the new kept contact, so a pointer never leads to another', async () => {
    expect((await merge('cont_tg', 'cont_mail')).status).toBe(200);
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    expect(await one(`SELECT merged_into_contact_id AS m FROM contacts WHERE id = 'cont_mail'`)).toEqual({ m: 'cont_web' });
    expect(await count(`conversations WHERE contact_id = 'cont_web'`)).toBe(4);
  });

  it('refuses agents, and changes nothing', async () => {
    expect((await merge('cont_web', 'cont_tg', tokens.agent)).status).toBe(403);
    expect(await count(`conversations WHERE contact_id = 'cont_tg'`)).toBe(2);
    expect(await count('audit_log')).toBe(0);
  });

  it('refuses what would lose or misdirect something, with a reason', async () => {
    const reason = async (kept: string, duplicate: string) => {
      const response = await merge(kept, duplicate);
      return [response.status, (await json<{ code?: string }>(response)).code];
    };
    expect(await reason('cont_web', 'cont_web')).toEqual([409, 'contact_merge_same']);
    expect(await reason('cont_mail', 'cont_bob')).toEqual([409, 'contact_merge_email_conflict']);
    expect(await reason('cont_tg', 'cont_tg2')).toEqual([409, 'contact_merge_channel_conflict']);
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    expect(await reason('cont_bob', 'cont_tg')).toEqual([409, 'contact_merged']);
    expect(await reason('cont_tg', 'cont_bob')).toEqual([409, 'contact_merged']);
    // Another workspace's contact is not here at all.
    expect((await merge('cont_web', 'cont_x')).status).toBe(404);
    expect((await merge('cont_none', 'cont_tg2')).status).toBe(404);
    expect(await count(`audit_log`)).toBe(1);
  });
});

describe('after a merge', () => {
  it("shows a browser only its own website's chats, and lets it write only there", async () => {
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    expect((await merge('cont_web', 'cont_mail')).status).toBe(200);
    // A fresh browser of the shop, then merged in too: it sees the shop's website chats of the person, nothing else.
    const session = await json<{ accessToken: string }>(await call('POST', '/api/v1/widget/sessions', null, { websiteKey: 'key_shop' }, SITE));
    const visitorContact = (await one<{ c: string }>(`SELECT contact_id AS c FROM visitors WHERE id <> 'vis_web'`))!.c;
    expect((await merge('cont_web', visitorContact)).status).toBe(200);
    const listed = await json<{ data: { id: string }[] }>(await call('GET', '/api/v1/widget/conversations', session.accessToken, undefined, SITE));
    expect(listed.data.map((c) => c.id)).toEqual(['conv_web']);
    for (const id of ['conv_tg', 'conv_mail', 'conv_tg_blog']) {
      expect((await call('GET', `/api/v1/widget/conversations/${id}/messages`, session.accessToken, undefined, SITE)).status).toBe(404);
      const sent = await call('POST', `/api/v1/widget/conversations/${id}/messages`, session.accessToken, { clientMessageId: `try-${id}`, content: 'Hi' }, SITE);
      expect(sent.status).toBe(404);
    }
    expect(await count(`messages WHERE client_message_id LIKE 'try-%'`)).toBe(0);
    const own = await call('POST', '/api/v1/widget/conversations/conv_web/messages', session.accessToken, { clientMessageId: 'mine-message', content: 'Hi again' }, SITE);
    expect(own.status).toBe(201);
  });

  it('keeps the address email threads reply to, whatever the merged browser or a flow says', async () => {
    const db = openDatabase(env.DB);
    const contact = () => one(`SELECT name, email, follow_up_consent_at AS consent FROM contacts WHERE id = 'cont_web'`);
    const visitor = visitorRepositories(db, { workspaceId: 'work_1', websiteId: 'site_1', contactId: 'cont_web', visitorId: 'vis_web' } as Parameters<typeof visitorRepositories>[1]);
    // A browser alone may say any address, and change it.
    await visitor.profile.update({ email: 'other@example.com' });
    await visitor.profile.update({ email: 'ann@example.com' });
    expect(await contact()).toMatchObject({ email: 'ann@example.com' });

    expect((await merge('cont_web', 'cont_mail')).status).toBe(200);
    const before = (await contact())!.consent;
    await visitor.profile.update({ name: 'Mallory', email: 'mallory@evil.example', followUpConsent: true });
    expect(await contact()).toEqual({ name: 'Mallory', email: 'ann@example.com', consent: before });
    expect(await saveFlowDetail(db, 'work_1', 'conv_mail', 'email', 'mallory@evil.example')).toBe(false);
    expect(await contact()).toMatchObject({ email: 'ann@example.com' });
    // Their own address again, with consent, and everything else a flow asks for, are still kept.
    await visitor.profile.update({ email: 'ann@example.com', followUpConsent: true });
    expect((await contact())!.consent).not.toBeNull();
    expect(await saveFlowDetail(db, 'work_1', 'conv_mail', 'phone', '+441234567890')).toBe(true);
  });

  it('puts a new email from a merged address into the merged history', async () => {
    const db = openDatabase(env.DB);
    // An email contact's ID comes from its address, so each new email finds it by ID.
    const sender = await emailCustomer(db, 'work_1', 'Carol@Example.com', 'Carol');
    expect(await emailCustomer(db, 'work_1', 'carol@example.com', null)).toBe(sender);
    expect((await merge('cont_web', sender)).status).toBe(200);
    expect(await emailCustomer(db, 'work_1', 'carol@example.com', null)).toBe('cont_web');
    expect(await one(`SELECT email FROM contacts WHERE id = 'cont_web'`)).toEqual({ email: 'carol@example.com' });
  });

  it('files a message read before the merge under the kept contact', async () => {
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    // A webhook that read the identity just before the merge committed.
    const result = await receiveChannelMessage(openDatabase(env.DB), {
      workspaceId: 'work_1',
      websiteId: 'site_2',
      channel: 'telegram',
      contactId: 'cont_tg',
      identityId: 'tgi_ann',
      clientMessageId: 'tg:late',
      content: 'Late',
    });
    expect(result).toBeTruthy();
    expect(await one(`SELECT c.contact_id AS c FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.client_message_id = 'tg:late'`)).toEqual({ c: 'cont_web' });
  });
});

describe('export and erasure after a merge', () => {
  it('exports the duplicates as they were', async () => {
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    const exported = await json<{ mergedFrom: Record<string, unknown>[]; conversations: unknown[] }>(await call('GET', `${W}/contacts/cont_web/export`, tokens.admin));
    expect(exported.conversations).toHaveLength(3);
    expect(exported.mergedFrom).toEqual([expect.objectContaining({ id: 'cont_tg', name: 'Ann T', phone: '+447700900123' })]);
    expect((await call('GET', `${W}/contacts/cont_tg/export`, tokens.admin)).status).toBe(409);
  });

  it('erases the duplicates with the kept contact, and refuses to erase a duplicate alone', async () => {
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    const refused = await call('DELETE', `${W}/contacts/cont_tg`, tokens.admin);
    expect([refused.status, (await json<{ code: string }>(refused)).code]).toEqual([409, 'contact_merged']);
    expect((await call('DELETE', `${W}/contacts/cont_web`, tokens.admin)).status).toBe(204);
    expect(await count(`contacts WHERE id IN ('cont_web', 'cont_tg')`)).toBe(0);
    expect(await count(`telegram_identities WHERE id = 'tgi_ann'`)).toBe(0);
    expect(await count(`conversations WHERE id IN ('conv_web', 'conv_tg', 'conv_tg_blog')`)).toBe(0);
  });

  it('erases the kept contact when an installation admin is asked to erase a duplicate', async () => {
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    const admin = await authorizeInstallationAdmin(openDatabase(env.DB), 'user_admin');
    await eraseContactAsInstallationAdmin(openDatabase(env.DB), admin!, 'work_1', 'cont_tg');
    expect(await count(`contacts WHERE id IN ('cont_web', 'cont_tg')`)).toBe(0);
  });
});

describe('retention after a merge', () => {
  it('keeps a duplicate while its kept contact stays, and removes both together', async () => {
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    const db = openDatabase(env.DB);
    await env.DB.prepare(`UPDATE workspaces SET retention_days = 30 WHERE id = 'work_1'`).run();
    // Old and without conversations, the duplicate is not removed on its own.
    await env.DB.prepare(`UPDATE contacts SET last_seen_at = 1 WHERE id = 'cont_tg'`).run();
    await purgeHousekeeping(db, 100);
    await expireContacts(db, { id: 'work_1', retentionDays: 30 }, 100);
    expect(await count(`contacts WHERE id = 'cont_tg'`)).toBe(1);
    // The kept contact is due: both go.
    await env.DB.batch([env.DB.prepare(`DELETE FROM conversations WHERE contact_id = 'cont_web'`), env.DB.prepare(`DELETE FROM visitors`), env.DB.prepare(`UPDATE contacts SET last_seen_at = 1 WHERE id = 'cont_web'`)]);
    expect(await expireContacts(db, { id: 'work_1', retentionDays: 30 }, 100)).toBeGreaterThanOrEqual(1);
    expect(await count(`contacts WHERE id IN ('cont_web', 'cont_tg')`)).toBe(0);
  });
});

describe('the contact.merged webhook', () => {
  it('goes to endpoints that chose it, for every website or one the contact wrote on', async () => {
    await env.DB.prepare(
      `INSERT INTO webhook_endpoints (id, workspace_id, url, events_json, website_ids_json, include_notes, enabled, secret_ciphertext, secret_key_version, created_at, updated_at) VALUES
       ('wh_all', 'work_1', 'https://h.example/a', '["contact.merged"]', NULL, 0, 1, 'x', 1, 1, 1),
       ('wh_shop', 'work_1', 'https://h.example/b', '["contact.merged"]', '["site_2"]', 0, 1, 'x', 1, 1, 1),
       ('wh_other', 'work_1', 'https://h.example/c', '["message.created"]', NULL, 0, 1, 'x', 1, 1, 1)`,
    ).run();
    expect((await merge('cont_bob', 'cont_tg2')).status).toBe(200);
    expect(await webhookEndpointsForContact(openDatabase(env.DB), { workspaceId: 'work_1', contactId: 'cont_bob', type: 'contact.merged' })).toEqual(['wh_all']);
    expect((await merge('cont_web', 'cont_tg')).status).toBe(200);
    expect((await webhookEndpointsForContact(openDatabase(env.DB), { workspaceId: 'work_1', contactId: 'cont_web', type: 'contact.merged' })).sort()).toEqual(['wh_all', 'wh_shop']);
  });
});

describe('possible duplicates (ADR-0037 step 2)', () => {
  type Pair = { kept: { id: string; conversationCount: number }; other: { id: string }; reason: string; refusal: string | null };
  const list = async (token = tokens.supervisor) => {
    const response = await call('GET', `${W}/contact-duplicates`, token);
    return { status: response.status, pairs: response.status === 200 ? (await json<{ data: Pair[] }>(response)).data : [] };
  };
  const ids = (pairs: Pair[]) => pairs.map((p) => `${p.kept.id}+${p.other.id}:${p.reason}:${p.refusal ?? 'ok'}`).sort();
  const notDuplicate = (a: string, b: string, token = tokens.supervisor) => call('POST', `${W}/contacts/${a}/not-duplicate`, token, { contactId: b });

  beforeEach(async () => {
    // Ann again, by email in another case, and by phone written another way; Ann's Telegram twin shares her number;
    // a short number; and a merged contact and one with no conversation, which are never listed.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO contacts (id, workspace_id, name, email, phone, attributes_json, first_seen_at, last_seen_at, created_at, updated_at) VALUES
         ('cont_mail2', 'work_1', NULL, 'ANN@example.com', NULL, '{}', 500, 9500, 1, 1),
         ('cont_ph', 'work_1', 'Ann P', 'ann.p@example.com', '+44 (7700) 900-123', '{}', 2500, 6000, 1, 1),
         ('cont_short1', 'work_1', NULL, NULL, '123', '{}', 1, 1, 1, 1),
         ('cont_short2', 'work_1', NULL, NULL, '1-2-3', '{}', 1, 1, 1, 1),
         ('cont_silent', 'work_1', NULL, 'ann@example.com', NULL, '{}', 1, 1, 1, 1),
         ('cont_x2', 'work_2', NULL, 'ann@example.com', NULL, '{}', 1, 1, 1, 1)`,
      ),
      env.DB.prepare(`UPDATE contacts SET phone = '447700900123' WHERE id = 'cont_tg2'`),
      env.DB.prepare(`INSERT INTO contacts (id, workspace_id, email, attributes_json, merged_into_contact_id, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_bobm', 'work_1', 'bob@example.com', '{}', 'cont_bob', 1, 1, 1, 1)`),
      env.DB.prepare(
        `INSERT INTO conversations (id, workspace_id, website_id, contact_id, channel, channel_kind, last_message_at, created_at, updated_at) VALUES
         ('conv_mail2', 'work_1', 'site_1', 'cont_mail2', 'web', NULL, 9500, 9500, 9500),
         ('conv_ph', 'work_1', 'site_1', 'cont_ph', 'web', NULL, 6000, 6000, 6000),
         ('conv_tg2', 'work_1', 'site_1', 'cont_tg2', 'web', 'telegram', 2000, 2000, 2000),
         ('conv_s1', 'work_1', 'site_1', 'cont_short1', 'web', NULL, 1, 1, 1),
         ('conv_s2', 'work_1', 'site_1', 'cont_short2', 'web', NULL, 1, 1, 1),
         ('conv_x2', 'work_2', 'site_x', 'cont_x2', 'web', NULL, 1, 1, 1),
         ('conv_bobm', 'work_1', 'site_1', 'cont_bobm', 'web', NULL, 1, 1, 1)`,
      ),
    ]);
  });

  it('pairs a shared email or phone number, says which is kept, and names what a merge would refuse', async () => {
    const { status, pairs } = await list();
    expect(status).toBe(200);
    // The one with more conversations is kept, then the one seen first. Ann T has no email, so Ann P's is no conflict.
    expect(ids(pairs)).toEqual([
      'cont_mail2+cont_mail:email:ok',
      'cont_tg+cont_ph:phone:ok',
      'cont_tg+cont_tg2:phone:contact_merge_channel_conflict',
      'cont_tg2+cont_ph:phone:ok',
    ]);
    // Most recently seen first.
    expect(pairs[0]!.kept.id).toBe('cont_mail2');
  });

  it('names an email conflict on a pair sharing only a phone', async () => {
    await env.DB.prepare(`UPDATE contacts SET email = 'tg@example.com' WHERE id = 'cont_tg'`).run();
    expect(ids((await list()).pairs)).toContain('cont_tg+cont_ph:phone:contact_merge_email_conflict');
  });

  it('leaves out pairs said not to be duplicates, once, and pairs already merged', async () => {
    expect((await notDuplicate('cont_ph', 'cont_tg')).status).toBe(204);
    expect((await notDuplicate('cont_tg', 'cont_ph')).status).toBe(204);
    expect(await count(`contact_not_duplicates`)).toBe(1);
    expect(await count(`audit_log WHERE action = 'contact.not_duplicate'`)).toBe(1);
    expect((await merge('cont_mail2', 'cont_mail')).status).toBe(200);
    expect(ids((await list()).pairs)).toEqual(['cont_tg+cont_tg2:phone:contact_merge_channel_conflict', 'cont_tg2+cont_ph:phone:ok']);
    // Merging by hand is still allowed.
    expect((await merge('cont_tg', 'cont_ph')).status).toBe(200);
  });

  it('is for supervisors, and only in their workspace', async () => {
    expect((await list(tokens.agent)).status).toBe(403);
    expect((await notDuplicate('cont_ph', 'cont_tg', tokens.agent)).status).toBe(403);
    expect((await notDuplicate('cont_ph', 'cont_x2')).status).toBe(404);
    expect((await notDuplicate('cont_ph', 'cont_ph')).status).toBe(409);
    expect(await count(`contact_not_duplicates`)).toBe(0);
  });

  it('goes when either contact is erased', async () => {
    expect((await notDuplicate('cont_ph', 'cont_tg')).status).toBe(204);
    await env.DB.prepare(`DELETE FROM conversations WHERE contact_id = 'cont_ph'`).run();
    await env.DB.prepare(`DELETE FROM contacts WHERE id = 'cont_ph'`).run();
    expect(await count(`contact_not_duplicates`)).toBe(0);
  });
});
