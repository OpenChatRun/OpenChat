import type { Analytics, AssistantAnswer, Conversation, ConversationPage, ContactPage, InboxSummary, Message } from '@openchat/api-client';
import { beforeEach, describe, expect, it } from 'vitest';
import { demoFetch, demoSocket } from '../src/install';
import { createDemoServer, SOCKET_URL, type DemoServer, type Frame } from '../src/server';
import { CASES, NEWCOMER } from '../src/shop';
import { checkAnswer, checkFrame } from './contract';

let server: DemoServer;
let frames: Frame[];
let waiting: (() => void)[];
let clock: number;
const base = () => `/api/v1/workspaces/${server.workspaceId}`;

/** Asks as the dashboard does, and checks the answer against the API's contract. */
function ask<T>(method: string, path: string, body?: unknown): T {
  const url = path.startsWith('~') ? base() + path.slice(1) : path;
  const answer = server.handle(method, url, body);
  if (answer.status < 400) checkAnswer(method, url, answer.status, answer.body);
  return structuredClone(answer.body) as T;
}
const runWaiting = () => {
  while (waiting.length > 0) waiting.shift()!();
};
const list = (query = '') => ask<ConversationPage>('GET', `~/conversations${query}`).data;
const byName = (name: string) => list(`?q=${encodeURIComponent(name)}`)[0]!;
const messages = (id: string) => ask<{ data: Message[] }>('GET', `~/conversations/${id}/messages?beforeSeq=2147483647`).data;
const reply = (id: string, content = 'On its way', extra: object = {}) => ask<Message>('POST', `~/conversations/${id}/messages`, { clientMessageId: `c-${Math.random()}`, type: 'text', content, ...extra });

beforeEach(() => {
  frames = [];
  waiting = [];
  clock = Date.parse('2027-01-02T10:00:00Z');
  server = createDemoServer({ version: '1.2.3', now: () => (clock += 10), later: (run) => void waiting.push(run) });
});

describe('the sample data', () => {
  it('answers everything the inbox and contacts read, as the API describes it', () => {
    for (const path of ['/health', '/.well-known/openchat.json', '/api/v1/setup', '/api/v1/me']) ask('GET', path);
    ask('POST', '/api/v1/auth/refresh');
    for (const path of ['members', 'websites', 'teams', 'tags', 'saved-replies', 'inbox-summary', 'translation', 'contact-duplicates', 'notification-preferences', 'contacts', 'analytics?days=7&utcOffsetMinutes=480', 'analytics?days=90'])
      ask('GET', `~/${path}`);
    for (const { id } of ask<{ data: { id: string }[] }>('GET', '~/websites').data) ask('GET', `~/websites/${id}/assistant`);
    ask('POST', '~/realtime/tickets');
    for (const status of ['open', 'pending', 'resolved', 'archived']) {
      const found = list(`?status=${status}`);
      expect(found.length).toBeGreaterThan(0);
      for (const conversation of found) {
        ask('GET', `~/conversations/${conversation.id}`);
        ask('GET', `~/conversations/${conversation.id}/events`);
        expect(messages(conversation.id).length).toBeGreaterThan(0);
        ask('GET', `~/contacts/${conversation.contactId}`);
        expect(ask<{ data: unknown[] }>('GET', `~/contacts/${conversation.contactId}/conversations`).data.length).toBeGreaterThan(0);
      }
    }
  });

  it('uses only addresses and phone numbers that can belong to nobody', () => {
    const phones = /^(\+1 \d{3}-555-01\d{2}|\+44 7700 900\d{3})$/;
    for (const item of [...CASES, NEWCOMER]) {
      if (item.email) expect(item.email).toMatch(/@[a-z]+\.example$/);
      if (item.phone) expect(item.phone).toMatch(phones);
    }
    const all = JSON.stringify([...list(), ask('GET', '~/members'), ask('GET', '~/websites')]);
    for (const [, host] of all.matchAll(/(?:@|https?:\/\/)([a-z0-9.-]+)/g)) expect(host).toMatch(/\.example$/);
  });

  it('gives every conversation an address the dashboard can open, and no two the same', () => {
    const ids = ['open', 'pending', 'resolved', 'archived'].flatMap((status) => list(`?status=${status}`)).map((one) => one.id);
    expect(new Set(ids).size).toBe(CASES.length);
    for (const id of ids) expect(id).toMatch(/^conv_[0-9A-Za-z]{26}$/);
  });

  it('leaves Meta and WhatsApp conversations that are open answerable', () => {
    for (const one of list()) {
      const ends = one.channel === 'whatsapp' ? one.whatsappWindowEndsAt : one.channel === 'messenger' || one.channel === 'instagram' ? one.messengerWindowEndsAt : undefined;
      if (ends !== undefined) expect(Date.parse(ends!)).toBeGreaterThan(clock);
    }
  });

  it('counts what the folders show', () => {
    const summary = ask<InboxSummary>('GET', '~/inbox-summary');
    expect(summary.open).toBe(list().length);
    expect(summary.mine).toBe(list('?assignee=me').length);
    expect(summary.unassigned).toBe(list('?assignee=none').length);
    expect(summary.pending).toBe(list('?status=pending').length);
    for (const team of summary.teams) expect(team.open).toBe(list(`?team=${team.teamId}`).length);
  });
});

describe('the inbox', () => {
  beforeEach(() => {
    server.connect((frame) => {
      checkFrame(frame);
      frames.push(structuredClone(frame));
    });
  });

  it('keeps a reply, and the customer reads it and answers', () => {
    const { id } = byName('Jonas Weber');
    const before = messages(id).length;
    expect(reply(id).seq).toBe(before + 1);
    runWaiting();
    const after = messages(id);
    expect(after).toHaveLength(before + 2);
    expect(after.at(-1)!.sender.type).toBe('visitor');
    expect(frames.map((frame) => frame.type)).toEqual(expect.arrayContaining(['message.created', 'conversation.read', 'typing']));
  });

  it('brings one answer for two quick replies, and none once the script ends', () => {
    const { id } = byName('Camille Laurent');
    reply(id);
    reply(id);
    runWaiting();
    reply(id);
    runWaiting();
    expect(messages(id).filter((message) => message.sender.type === 'visitor')).toHaveLength(2);
  });

  it('answers the same message once, as a retry needs', () => {
    const { id } = byName('Nadia Farouk');
    const first = reply(id, 'Once', { clientMessageId: 'same' });
    expect(reply(id, 'Once', { clientMessageId: 'same' }).id).toBe(first.id);
  });

  it('keeps a note from the customer, who does not answer it', () => {
    const { id } = byName('Jonas Weber');
    const note = reply(id, 'Check the stock', { type: 'internal_note' });
    expect(note).toMatchObject({ visibility: 'internal', publicSeq: null });
    runWaiting();
    expect(messages(id).at(-1)!.id).toBe(note.id);
  });

  it('opens a resolved conversation again when the customer writes', () => {
    const { id } = list('?status=resolved').find((one) => one.contactName === 'Hannah Fischer')!;
    reply(id);
    runWaiting();
    expect(ask<Conversation>('GET', `~/conversations/${id}`).status).toBe('open');
  });

  it('changes a conversation, and refuses a change made from an old version', () => {
    const one = byName('Yusuf Demir');
    const changed = ask<Conversation>('PATCH', `~/conversations/${one.id}`, { expectedVersion: one.version, status: 'resolved', priority: 'low' });
    expect(changed).toMatchObject({ status: 'resolved', priority: 'low', version: one.version + 1 });
    expect(list().some((row) => row.id === one.id)).toBe(false);
    expect(server.handle('PATCH', `${base()}/conversations/${one.id}`, { expectedVersion: one.version, status: 'open' }).status).toBe(409);
  });

  it('tags, makes a tag, and marks as read', () => {
    const { id } = byName('Yusuf Demir');
    const tag = ask<{ id: string; name: string }>('POST', '~/tags', { name: 'Voucher' });
    ask('PUT', `~/conversations/${id}/tags`, { tagIds: [tag.id] });
    ask('POST', `~/conversations/${id}/read`, { deliveredSeq: 1, readSeq: 1 });
    expect(ask<Conversation>('GET', `~/conversations/${id}`)).toMatchObject({ tags: [tag], lastReadSeq: 1 });
  });

  it('keeps a file in memory and gives it back', () => {
    const { id } = byName('Nadia Farouk');
    const file = ask<Message['attachments'][number]>('POST', `~/conversations/${id}/attachments?filename=card.png`, new Blob(['x'], { type: 'image/png' }));
    expect(reply(id, '', { attachmentIds: [file.id] })).toMatchObject({ type: 'image', attachments: [{ filename: 'card.png' }] });
    expect(server.handle('GET', file.url).file!.type).toBe('image/png');
  });

  it('shows one new conversation arriving, once', () => {
    const before = list().length;
    server.connect(() => undefined);
    runWaiting();
    expect(list()).toHaveLength(before + 1);
    expect(frames.some((frame) => frame.type === 'conversation.created')).toBe(true);
  });
});

describe('contacts', () => {
  it('finds, changes and blocks one', () => {
    const found = ask<ContactPage>('GET', '~/contacts?q=ruth').data;
    expect(found).toHaveLength(1);
    ask('PATCH', `~/contacts/${found[0]!.id}`, { name: 'Ruth A.' });
    ask('PUT', `~/contacts/${found[0]!.id}/block`, { blocked: true });
    expect(ask<ContactPage>('GET', '~/contacts?q=ruth').data[0]).toMatchObject({ name: 'Ruth A.', blocked: true });
  });

  it('has one contact for a customer who wrote twice', () => {
    expect(ask<ContactPage>('GET', '~/contacts?q=nadia').data).toMatchObject([{ conversationCount: 2 }]);
  });
});

describe('the other pages', () => {
  it('open with sample data, as the API describes it', () => {
    for (const path of ['automation-rules', 'flows', 'routing-rules', 'response-targets', 'follow-up-rules', 'reply-emails', 'email-suppressions', 'site-visitors', 'api-keys', 'webhooks', 'slack', 'push/subscriptions']) ask('GET', `~/${path}`);
    for (const { id } of ask<{ data: { id: string }[] }>('GET', '~/automation-rules').data) ask('GET', `~/automation-rules/${id}/runs`);
    for (const { id } of ask<{ data: { id: string }[] }>('GET', '~/flows').data) for (const part of ['stats', 'runs']) ask('GET', `~/flows/${id}/${part}`);
    for (const { id } of ask<{ data: { id: string }[] }>('GET', '~/webhooks').data) ask('GET', `~/webhooks/${id}/attempts`);
    for (const { id } of ask<{ data: { id: string }[] }>('GET', '~/websites').data) {
      for (const part of ['learned', 'unanswered']) ask('GET', `~/websites/${id}/assistant/${part}`);
      for (const article of ask<{ articles: { id: string }[] }>('GET', `~/websites/${id}/help`).articles) ask('GET', `~/help/articles/${article.id}`);
    }
  });

  it('name only members, teams, tags and conversations that exist', () => {
    const known = JSON.stringify([...['open', 'pending', 'resolved', 'archived'].map((status) => list(`?status=${status}`)), ...['members', 'teams', 'tags', 'websites', 'flows'].map((path) => ask('GET', `~/${path}`))]);
    const named = JSON.stringify(['automation-rules', 'routing-rules', 'site-visitors', 'api-keys'].map((path) => ask('GET', `~/${path}`)));
    const ids = [...named.matchAll(/"((?:mem|team|tag|conv|site|flow)_[0-9A-Z]{26})"/g)].map((match) => match[1]!);
    expect(ids.length).toBeGreaterThan(5);
    for (const one of ids) expect(known).toContain(one);
  });

  it('has analytics that add up', () => {
    for (const days of [7, 30, 90]) {
      const week = ask<Analytics>('GET', `~/analytics?days=${days}`);
      expect(week.days).toHaveLength(days);
      expect(week.hours!.reduce((sum, slot) => sum + slot.started, 0)).toBe(week.started);
    }
  });
});

describe('the AI pages', () => {
  const askAssistant = (question: string) => {
    const site = ask<{ data: { id: string }[] }>('GET', '~/websites').data[0]!;
    return ask<AssistantAnswer>('POST', `~/websites/${site.id}/assistant/test`, { question });
  };
  it('say that an answer was prepared, and hand over what was not', () => {
    expect(askAssistant('How long does delivery take?')).toMatchObject({ outcome: 'answered', answer: expect.stringContaining('no AI model') });
    expect(askAssistant('Who won the cup?')).toMatchObject({ outcome: 'no_sources', answer: null });
  });

  it('show prepared translations, and refuse to translate or rewrite anything else', () => {
    const { id } = byName('Camille Laurent');
    expect(messages(id)[0]!.translations).toMatchObject([{ language: 'en' }]);
    const path = `${base()}/conversations/${id}/messages`;
    expect(server.handle('POST', path, { clientMessageId: 'x', type: 'text', content: 'Soon', translate: true }).body).toMatchObject({ code: 'translation_unavailable' });
    expect(messages(id)).toHaveLength(1);
    expect(server.handle('POST', `${base()}/rewrite`, { content: 'hi', style: 'formal' }).status).toBe(503);
  });
});

describe('response times', () => {
  it('run while a customer waits, and stop with the reply', () => {
    const late = list('?overdue=true');
    expect(late.length).toBeGreaterThan(0);
    expect(ask<InboxSummary>('GET', '~/inbox-summary').overdue).toBe(late.length);
    expect(list('?sort=due').length).toBeGreaterThan(late.length);
    const { id } = late[0]!;
    reply(id);
    expect(ask<Conversation>('GET', `~/conversations/${id}`).responseTargets).toBeNull();
    expect(list('?overdue=true')).toHaveLength(late.length - 1);
  });
});

describe('everything else', () => {
  it('is refused in words, and never looks saved', () => {
    for (const [method, path] of [['POST', 'saved-replies'], ['POST', 'teams'], ['POST', 'webhooks'], ['DELETE', 'contacts/x'], ['PUT', 'translation'], ['POST', 'rewrite']] as const) {
      const answer = server.handle(method, `${base()}/${path}`, {});
      expect(answer.status).toBeGreaterThanOrEqual(403);
    }
    expect(server.handle('POST', `${base()}/teams`, {}).body).toMatchObject({ title: 'This is a demo, so this is not saved.' });
    expect(server.handle('POST', '/api/v1/admin/people', {}).status).toBe(403);
  });
});

describe('the browser side', () => {
  const origin = 'https://demo.example';
  it('lets nothing reach another address', async () => {
    let reached = 0;
    const own = () => (reached++, Promise.resolve(new Response('ok')));
    const fetch = demoFetch(server, origin, own as typeof globalThis.fetch);
    await expect(fetch('https://app.example/api/v1/me')).rejects.toThrow('does not reach');
    expect((await fetch('/health')).status).toBe(200);
    expect(reached).toBe(0);
    await fetch('/third-party-licenses.txt');
    expect(reached).toBe(1);
  });

  it('passes typed words and files to the stand-in', async () => {
    const fetch = demoFetch(server, origin, () => Promise.reject(new Error('reached the network')));
    const { id } = byName('Nadia Farouk');
    const sent = await fetch(`${origin}${base()}/conversations/${id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientMessageId: 'a', type: 'text', content: 'Hello' }) });
    expect(sent.status).toBe(201);
    const file = await fetch(`${origin}${base()}/conversations/${id}/attachments?filename=a.txt`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: new Blob(['abc']) });
    expect(((await file.json()) as { size: number }).size).toBe(3);
  });

  it('opens only its own connection', () => {
    const Socket = demoSocket(server);
    expect(() => new Socket('wss://app.example/realtime')).toThrow('opens no connection');
    new Socket(SOCKET_URL).close();
  });
});
