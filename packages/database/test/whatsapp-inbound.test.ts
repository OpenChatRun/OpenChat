import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachWhatsAppMedia, failWhatsAppMedia, openDatabase, pendingWhatsAppMedia, receiveWhatsAppMessage, whatsappCustomer, whatsappMediaStorage } from '../src/index';

const db = () => openDatabase(env.DB);
const NUMBER = { workspaceId: 'w1', websiteId: 's1', phoneNumberId: 'pn1' };
const ANA = { userId: 'GB.ana', waId: '447700900456', profileName: 'Ana' };
const count = (sql: string) => env.DB.prepare(sql).first<number>('n');

beforeEach(async () => {
  await env.DB.batch(['outbox', 'attachments', 'contacts', 'websites', 'workspaces'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('w1', 'One', 'one', 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('s1', 'w1', 'Shop', 'k1', 1, 1)`),
  ]);
});
afterEach(async () => {
  await env.DB.prepare(`DROP TRIGGER IF EXISTS refuse_whatsapp`).run();
});

describe('WhatsApp customers', () => {
  it('are one contact however they are named, filling in what was missing', async () => {
    const first = await whatsappCustomer(db(), NUMBER, { userId: null, waId: ANA.waId, profileName: null });
    const again = await whatsappCustomer(db(), NUMBER, ANA);
    const byUser = await whatsappCustomer(db(), NUMBER, { userId: ANA.userId, waId: null, profileName: 'Someone else' });
    expect(again).toEqual(first);
    expect(byUser).toEqual(first);
    expect(await env.DB.prepare(`SELECT name, phone FROM contacts`).first()).toEqual({ name: 'Ana', phone: '+447700900456' });
    expect(await env.DB.prepare(`SELECT user_id AS userId, wa_id AS waId FROM whatsapp_identities`).first()).toEqual({ userId: ANA.userId, waId: ANA.waId });
  });

  it('agree on one contact when two first messages arrive together', async () => {
    const [a, b] = await Promise.all([whatsappCustomer(db(), NUMBER, ANA), whatsappCustomer(db(), NUMBER, ANA)]);
    expect(a).toEqual(b);
    expect(await count(`SELECT COUNT(*) AS n FROM contacts`)).toBe(1);
  });

  it('are kept apart on another number', async () => {
    const a = await whatsappCustomer(db(), NUMBER, ANA);
    const b = await whatsappCustomer(db(), { ...NUMBER, phoneNumberId: 'pn2' }, ANA);
    expect(a.contactId).not.toBe(b.contactId);
  });
});

describe('WhatsApp messages', () => {
  it('agree on one new conversation when two arrive together', async () => {
    const customer = await whatsappCustomer(db(), NUMBER, ANA);
    const [a, b] = await Promise.all([
      receiveWhatsAppMessage(db(), NUMBER, customer, { wamid: 'm1', content: 'One' }),
      receiveWhatsAppMessage(db(), NUMBER, customer, { wamid: 'm2', content: 'Two' }),
    ]);
    expect(a.outcome).toBe('created');
    expect(b.outcome).toBe('created');
    expect(await count(`SELECT COUNT(*) AS n FROM conversations`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM outbox WHERE topic = 'conversation.created'`)).toBe(1);
  });

  it('write nothing when the installation refuses a new conversation, as Cloud does past its allowance', async () => {
    const customer = await whatsappCustomer(db(), NUMBER, ANA);
    await env.DB.prepare(`CREATE TRIGGER refuse_whatsapp BEFORE INSERT ON conversations WHEN NEW.channel = 'whatsapp' BEGIN SELECT RAISE(IGNORE); END`).run();
    expect(await receiveWhatsAppMessage(db(), NUMBER, customer, { wamid: 'm1', content: 'One' })).toEqual({ outcome: 'refused' });
    expect(await count(`SELECT COUNT(*) AS n FROM messages`)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM outbox`)).toBe(0);
  });

  it('get their file once, and not after the message has gone', async () => {
    const customer = await whatsappCustomer(db(), NUMBER, ANA);
    const media = { status: 'pending' as const, id: '99', kind: 'document', mimeType: 'application/pdf', filename: 'a.pdf' };
    const received = await receiveWhatsAppMessage(db(), NUMBER, customer, { wamid: 'm1', content: '', whatsapp: { media } });
    if (received.outcome === 'refused' || received.outcome === 'blocked') throw new Error(received.outcome);
    const pending = (await pendingWhatsAppMedia(db(), 'w1', received.messageId))!;
    expect(pending).toMatchObject({ conversationId: received.conversationId, senderId: customer.identityId, media });
    const storage = await whatsappMediaStorage(pending);
    const file = { ...storage, filename: 'a.pdf', contentType: 'application/pdf', size: 10 };
    expect(await attachWhatsAppMedia(db(), pending, file)).toBe(true);
    // A second run of the same job finds it attached, and keeps the file.
    expect(await attachWhatsAppMedia(db(), pending, file)).toBe(true);
    expect(await pendingWhatsAppMedia(db(), 'w1', received.messageId)).toBeNull();
    expect(await env.DB.prepare(`SELECT message_type AS type, metadata_json AS metadata FROM messages`).first()).toEqual({ type: 'file', metadata: '{"whatsapp":{}}' });
    expect(await failWhatsAppMedia(db(), 'w1', received.messageId)).toBe(false);

    const later = await receiveWhatsAppMessage(db(), NUMBER, customer, { wamid: 'm2', content: '', whatsapp: { media: { ...media, id: '100' } } });
    if (later.outcome === 'refused' || later.outcome === 'blocked') throw new Error(later.outcome);
    const waiting = (await pendingWhatsAppMedia(db(), 'w1', later.messageId))!;
    await env.DB.prepare(`DELETE FROM contacts`).run();
    expect(await attachWhatsAppMedia(db(), waiting, { ...(await whatsappMediaStorage(waiting)), filename: 'a.pdf', contentType: 'application/pdf', size: 10 })).toBe(false);
  });
});
