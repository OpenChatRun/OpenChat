/**
 * The stand-in for an OpenChat server (ADR-0052): it answers the dashboard's requests from memory, and sends the frames
 * a server would. It holds only the invented shop of `shop.ts`, and everything is gone when the page is closed.
 * The tests check every answer and frame against the API's own contracts.
 */
import type { Analytics, Contact, ContactListItem, Conversation, ConversationEvent, ConversationUpdate, DiscoveryResponse, InboxSummary, Me, Member, Message, MessageInput, SavedReply, Tag, Team, Website } from '@openchat/api-client';
import { matchesFilter, previewOf } from '@openchat/api-client/inbox-state';
import { createSettings } from './settings';
import { CASES, COLLEAGUES, NEWCOMER, SAVED_REPLIES, SITES, TAGS, TEAMS, WORKSPACE, YOU, type Case, type Line } from './shop';

export interface Answer {
  status: number;
  body?: unknown;
  file?: Blob;
}
export interface Frame {
  v: 1;
  type: string;
  data: Record<string, unknown>;
}
export interface DemoDeps {
  version: string;
  now: () => number;
  /** Runs something later. The tests run it at once. */
  later: (run: () => void, ms: number) => void;
}

export const SOCKET_URL = 'wss://demo.invalid/realtime';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOT_SAVED = 'This is a demo, so this is not saved.';
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** IDs look like a server's, because the dashboard reads them from its address. They are the same on every visit. */
function id(prefix: string, number: number): string {
  let text = '';
  for (let rest = number * 7919 + 104_729; rest > 0; rest = Math.floor(rest / 32)) text = LETTERS[rest % 32]! + text;
  return `${prefix}_${text.padStart(26, '01DEM0')}`.slice(0, prefix.length + 27);
}

const problem = (status: number, code: string, title: string): Answer => ({ status, body: { type: 'about:blank', title, status, code, requestId: 'demo' } });
const notFound = () => problem(404, 'not_found', 'Not found');
const noModel = (code: string) => problem(503, code, 'This demo runs no AI model, so it cannot translate or rewrite your own words.');
const notSaved = () => problem(403, 'demo_not_saved', NOT_SAVED);
const ok = (body: unknown): Answer => ({ status: 200, body });
const done: Answer = { status: 204 };

interface Thread {
  conversation: Conversation;
  messages: Message[];
  events: ConversationEvent[];
  answers: NonNullable<Case['answers']>;
  /** An answer is on its way, so a second reply does not bring another at the same moment. */
  answering: boolean;
}

export function createDemoServer(deps: DemoDeps) {
  const opened = deps.now();
  const at = (ago: number) => new Date(opened - ago * MINUTE).toISOString();
  const present = () => new Date(deps.now()).toISOString();
  let count = 0;
  const nextId = (prefix: string) => id(prefix, ++count);

  const workspace: Me['memberships'][number]['workspace'] = { id: id('ws', 1), ...WORKSPACE, createdAt: at(200 * 24 * 60) };
  const memberIds = new Map(Object.keys(COLLEAGUES).map((key, index) => [key, id('mem', index + 1)]));
  const member = (key: string) => memberIds.get(key)!;
  const emailOf = (name: string) => `${name.split(' ')[0]!.toLowerCase()}@willowandwick.example`;
  const members: Member[] = Object.entries(COLLEAGUES).map(([key, person]) => ({ id: member(key), name: person.name, email: emailOf(person.name), role: person.role, status: 'active', away: person.away ?? false }));
  const you = members.find((one) => one.id === member(YOU))!;
  const me: Me = { id: id('usr', 1), email: you.email, name: you.name, language: null, isInstallationAdmin: false, memberships: [{ memberId: you.id, role: you.role, workspace }] };
  const teams: Team[] = Object.values(TEAMS).map((team, index) => ({ id: id('team', index + 1), name: team.name, memberIds: team.members.map(member), autoAssign: false, assignLimit: 10, createdAt: at(90 * 24 * 60), updatedAt: at(90 * 24 * 60) }));
  const teamId = new Map(Object.keys(TEAMS).map((key, index) => [key, teams[index]!.id]));
  const tags: Tag[] = TAGS.map((name, index) => ({ id: id('tag', index + 1), name }));
  const websites: Website[] = Object.values(SITES).map((site, index) => ({
    id: id('site', index + 1),
    name: site.name,
    websiteKey: `wk_demo_${index + 1}`,
    allowedOrigins: [`https://${site.host}`],
    settings: { welcomeMessage: 'Hello! How can we help?', primaryColor: '#8a4b2a', availabilityMode: 'auto', collectEmail: 'optional', askForRating: true, showAgentNames: true, showVisitors: index === 0 },
  }));
  const savedReplies: SavedReply[] = SAVED_REPLIES.map((reply, index) => ({ id: id('reply', index + 1), ...reply, createdAt: at(60 * 24 * 60), updatedAt: at(60 * 24 * 60) }));
  const contacts = new Map<string, Contact>();
  const threads = new Map<string, Thread>();
  const files = new Map<string, Blob>();
  const uploaded = new Map<string, Message['attachments'][number]>();
  const online = new Set<string>();
  const all = () => [...threads.values()].map((thread) => thread.conversation);
  const listeners = new Set<(frame: Frame) => void>();
  const emit = (type: string, data: Record<string, unknown>) => {
    const frame: Frame = { v: 1, type, data };
    for (const listener of listeners) listener(frame);
  };

  function keepFile(file: Blob, filename: string): Message['attachments'][number] {
    const fileId = nextId('att');
    files.set(fileId, file);
    const attachment = { id: fileId, filename, contentType: file.type || 'application/octet-stream', size: file.size, status: 'ready' as const, url: `/api/v1/workspaces/${workspace.id}/attachments/${fileId}` };
    uploaded.set(fileId, attachment);
    return attachment;
  }

  /** Puts a message at the end of a thread, with what a server moves along with it. */
  function append(thread: Thread, input: Pick<Message, 'sender' | 'content' | 'createdAt'> & Partial<Message>): Message {
    const { conversation, messages } = thread;
    const visible = input.visibility !== 'internal';
    const message: Message = {
      id: nextId('msg'),
      conversationId: conversation.id,
      seq: messages.length + 1,
      publicSeq: visible ? messages.filter((one) => one.visibility === 'public').length + 1 : null,
      clientMessageId: null,
      type: visible ? 'text' : 'internal_note',
      visibility: 'public',
      attachments: [],
      metadata: {},
      ...input,
    };
    messages.push(message);
    Object.assign(conversation, { lastMessageSeq: message.seq, lastMessageAt: message.createdAt, updatedAt: message.createdAt, lastMessage: previewOf(message), version: conversation.version + 1 });
    if (message.sender.type === 'visitor') {
      const ends = new Date(Date.parse(message.createdAt) + DAY).toISOString();
      if (conversation.channel === 'whatsapp') conversation.whatsappWindowEndsAt = ends;
      if (conversation.channel === 'messenger' || conversation.channel === 'instagram') conversation.messengerWindowEndsAt = ends;
    }
    return message;
  }

  function said(line: Line): Pick<Message, 'sender'> & Partial<Message> {
    if (line.from === 'customer') return { sender: { type: 'visitor', id: null, displayName: null } };
    if (line.from === 'ai') return { sender: { type: 'system', id: null, displayName: null }, assistant: { kind: 'answer' } };
    if (line.from === 'handover') return { sender: { type: 'system', id: null, displayName: null }, assistant: { kind: 'handover', reason: 'unsure', custom: true } };
    const internal = line.from.startsWith('note:');
    const key = internal ? line.from.slice(5) : line.from;
    const sender: Message['sender'] = { type: 'member', id: member(key), displayName: COLLEAGUES[key]!.name };
    return internal ? { sender, visibility: 'internal', type: 'internal_note' } : { sender };
  }

  function addCase(item: Case, ago = (line: Line) => at(line.ago)): Thread {
    const first = item.lines[0]!;
    const last = item.lines.at(-1)!;
    let contact = [...contacts.values()].find((one) => one.name === item.name);
    if (!contact) {
      contact = { id: id('con', contacts.size + 1), name: item.name, email: item.email ?? null, phone: item.phone ?? null, attributes: {}, firstSeenAt: ago(first), lastSeenAt: ago(last), mergedIntoContactId: null, notes: item.notes ?? null, repliesByEmail: true, blockedAt: null };
      contacts.set(contact.id, contact);
    } else if (ago(first) < contact.firstSeenAt) contact.firstSeenAt = ago(first);
    const site = SITES[item.site];
    const handedOver = item.lines.some((line) => line.from === 'handover');
    const conversation: Conversation = {
      id: id('conv', threads.size + 1),
      websiteId: websites[Object.keys(SITES).indexOf(item.site)]!.id,
      contactId: contact.id,
      contactName: item.name,
      contactEmail: item.email ?? null,
      tags: (item.tags ?? []).map((name) => tags.find((tag) => tag.name === name)!),
      assignedMemberId: item.assignee ? member(item.assignee) : null,
      teamId: item.team ? teamId.get(item.team)! : null,
      status: item.status ?? 'open',
      priority: item.priority ?? 'normal',
      subject: null,
      version: 1,
      lastMessageSeq: 0,
      lastMessageAt: null,
      lastReadSeq: 0,
      createdAt: ago(first),
      updatedAt: ago(last),
      assistantState: handedOver ? 'handed_over' : item.lines.some((line) => line.from === 'ai') ? 'answering' : null,
      helpArticleId: null,
      visitorLanguage: item.language ?? 'en',
      lastMessage: null,
      visitorPage: item.channel === 'web' ? { url: `https://${site.host}${item.page ?? '/'}`, at: ago(last) } : null,
      rating: item.rating ? { value: item.rating, comment: null, at: ago(last) } : null,
      visitorReadSeq: 0,
      channel: item.channel,
    };
    const thread: Thread = { conversation, messages: [], events: [], answers: [...(item.answers ?? [])], answering: false };
    threads.set(conversation.id, thread);
    for (const line of item.lines) {
      append(thread, { ...said(line), content: line.text, createdAt: ago(line), ...(line.english ? { translations: [{ language: 'en', content: line.english }] } : {}), ...(line.file ? { attachments: [keepFile(new Blob([line.file.text], { type: 'text/plain' }), line.file.name)], type: 'file' as const } : {}) });
    }
    conversation.visitorReadSeq = conversation.lastMessageSeq;
    conversation.lastReadSeq = conversation.lastMessageSeq - (item.unread ?? 0);
    if (item.online) online.add(conversation.id);
    if (item.rule) {
      const automation = { ruleId: id('rule', 1), ruleName: item.rule };
      const actor: ConversationEvent['actor'] = { type: 'system', id: null, name: null };
      for (const [type, details] of [['team_changed', { teamId: conversation.teamId }], ['tags_changed', { addedTagId: conversation.tags[0]!.id }]] as const) thread.events.push({ id: nextId('evt'), type, actor, automation, details, createdAt: ago(first) });
    }
    return thread;
  }
  for (const item of CASES) addCase(item);

  const settings = createSettings({
    id,
    at,
    member,
    memberName: (key) => COLLEAGUES[key]!.name,
    team: (key) => teamId.get(key)!,
    tag: (name) => tags.find((tag) => tag.name === name)!.id,
    websites: websites.map((site) => site.id),
    conversationOf: (name) => all().find((one) => one.contactName === name)!,
  });

  /** The one response-time target's clock: it runs from the first message of the customer's that waits for the team. */
  function clockOf({ conversation, messages }: Thread): Conversation['responseTargets'] {
    if (conversation.status !== 'open' || conversation.assistantState === 'answering') return null;
    const visible = messages.filter((message) => message.visibility === 'public' && !message.assistant);
    const answered = visible.findLastIndex((message) => message.sender.type === 'member');
    const waiting = visible.slice(answered + 1).find((message) => message.sender.type === 'visitor');
    if (!waiting) return null;
    const { id: targetId, name: targetName, firstReplyMinutes } = settings.responseTarget;
    return { targetId, targetName, clocks: [{ kind: answered < 0 ? 'first_reply' : 'next_reply', startedAt: waiting.createdAt, dueAt: new Date(Date.parse(waiting.createdAt) + firstReplyMinutes! * MINUTE).toISOString() }] };
  }
  const shown = (conversation: Conversation): Conversation => ({ ...conversation, responseTargets: clockOf(threads.get(conversation.id)!) });
  const dueAt = (conversation: Conversation) => clockOf(threads.get(conversation.id)!)?.clocks[0]?.dueAt ?? null;
  const overdue = () => all().filter((one) => !one.spamAt && (dueAt(one) ?? '~') <= present());
  const byDue = (a: Conversation, b: Conversation) => dueAt(a)!.localeCompare(dueAt(b)!);
  const clocksMoved = (thread: Thread) => emit('conversation.targets', { conversationId: thread.conversation.id, responseTargets: clockOf(thread) });

  const patchOf = (conversation: Conversation) => {
    const { id: conversationId, version, status, priority, assignedMemberId, teamId: team, tags: its, updatedAt } = conversation;
    return { id: conversationId, version, status, priority, assignedMemberId, teamId: team, tags: its, updatedAt };
  };
  const withoutTranslations = (message: Message) => Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'translations')) as Message;
  /** A frame has no translations, and its attachments no status, because only a file that is ready is sent. */
  const created = (thread: Thread, message: Message) => {
    emit('message.created', { workspaceId: workspace.id, message: { ...withoutTranslations(message), attachments: message.attachments.map(({ status: _status, ...file }) => file) }, conversationVersion: thread.conversation.version });
    clocksMoved(thread);
    if (message.translations) emit('message.translated', { conversationId: message.conversationId, messageId: message.id, languages: message.translations.map((one) => one.language) });
  };

  function record(thread: Thread, type: string, details: Record<string, unknown>, actor: ConversationEvent['actor'] = { type: 'member', id: you.id, name: you.name }) {
    thread.events.push({ id: nextId('evt'), type, actor, automation: null, details, createdAt: present() });
  }

  /** The customer reads the reply, types, and answers, if the script has anything left for them to say. */
  function customerAnswers(thread: Thread) {
    const { conversation } = thread;
    deps.later(() => {
      conversation.visitorReadSeq = conversation.lastMessageSeq;
      emit('conversation.read', { conversationId: conversation.id, reader: { type: 'visitor', id: conversation.contactId }, deliveredSeq: conversation.visitorReadSeq, readSeq: conversation.visitorReadSeq });
    }, 1200);
    if (thread.answering || thread.answers.length === 0) return;
    thread.answering = true;
    deps.later(() => emit('typing', { conversationId: conversation.id, actor: { type: 'visitor', id: conversation.contactId, displayName: conversation.contactName } }), 2500);
    deps.later(() => {
      thread.answering = false;
      const next = thread.answers.shift()!;
      const said = typeof next === 'string' ? { content: next } : { content: next.text, translations: [{ language: 'en', content: next.english }] };
      const message = append(thread, { sender: { type: 'visitor', id: null, displayName: null }, ...said, createdAt: present() });
      created(thread, message);
      if (conversation.status === 'resolved' || conversation.status === 'archived' || conversation.status === 'pending') {
        conversation.status = 'open';
        conversation.version++;
        record(thread, 'reopened', { status: 'open' }, { type: 'visitor', id: null, name: null });
        emit('conversation.updated', { workspaceId: workspace.id, conversation: patchOf(conversation) });
      }
    }, 5500);
  }

  let newcomerSent = false;
  function newcomer() {
    if (newcomerSent) return;
    newcomerSent = true;
    deps.later(() => {
      const thread = addCase(NEWCOMER, present);
      emit('conversation.created', { workspaceId: workspace.id, conversation: patchOf(thread.conversation) });
      created(thread, thread.messages[0]!);
      emit('presence.visitor', { conversationId: thread.conversation.id, online: true });
    }, 12_000);
  }

  function send(thread: Thread, input: MessageInput): Answer {
    const sent = thread.messages.find((message) => message.clientMessageId === input.clientMessageId);
    if (sent) return ok(sent);
    if (input.translate) return noModel('translation_unavailable');
    const internal = input.type === 'internal_note';
    const attachments = (input.attachmentIds ?? []).flatMap((fileId) => uploaded.get(fileId) ?? []);
    const { memberIds: named = [], teamIds: namedTeams = [] } = input.mentions ?? {};
    const message = append(thread, {
      sender: { type: 'member', id: you.id, displayName: you.name },
      content: input.content,
      createdAt: present(),
      clientMessageId: input.clientMessageId,
      attachments,
      ...(internal ? { visibility: 'internal', type: 'internal_note' } : attachments.length > 0 ? { type: attachments.every((file) => file.contentType.startsWith('image/')) ? 'image' : 'file' } : {}),
      ...(internal && named.length + namedTeams.length > 0
        ? { mentions: { memberIds: named, teamIds: namedTeams, notified: [...new Set([...named, ...teams.filter((team) => namedTeams.includes(team.id)).flatMap((team) => team.memberIds)])] } }
        : {}),
    });
    thread.conversation.lastReadSeq = message.seq;
    if (!internal && thread.conversation.assistantState === 'answering') thread.conversation.assistantState = 'stopped';
    created(thread, message);
    if (!internal) customerAnswers(thread);
    return { status: 201, body: message };
  }

  function update(thread: Thread, input: ConversationUpdate): Answer {
    const { conversation } = thread;
    if (input.expectedVersion !== conversation.version) return problem(409, 'version_conflict', 'Someone else changed this conversation');
    const { assignedMemberId, teamId: team, status, priority, visitorLanguage, spam } = input;
    const change = Object.fromEntries(Object.entries({ assignedMemberId, teamId: team, status, priority, visitorLanguage }).filter(([, value]) => value !== undefined)) as Partial<Conversation>;
    if (change.assignedMemberId !== undefined) record(thread, 'assigned', { assignedMemberId: change.assignedMemberId });
    if (change.teamId !== undefined) record(thread, 'team_changed', { teamId: change.teamId });
    if (change.status !== undefined) record(thread, 'status_changed', { status: change.status });
    if (change.priority !== undefined) record(thread, 'priority_changed', { priority: change.priority });
    Object.assign(conversation, change, spam === undefined ? {} : { spamAt: spam ? present() : null }, { version: conversation.version + 1, updatedAt: present() });
    emit('conversation.updated', { workspaceId: workspace.id, conversation: patchOf(conversation) });
    clocksMoved(thread);
    return ok(shown(conversation));
  }

  const newestFirst = (a: Conversation, b: Conversation) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || b.id.localeCompare(a.id);

  function listConversations(query: URLSearchParams): Answer {
    const words = query.get('q')?.toLowerCase();
    const page = (data: Conversation[]) => ok({ data: data.map(shown), nextCursor: null, syncCursor: 'demo' });
    if (words) {
      return page(
        [...threads.values()]
          .flatMap(({ conversation, messages }) => {
            const found = messages.findLast((message) => message.content.toLowerCase().includes(words));
            if (found) return { ...conversation, searchMatch: { text: found.content.slice(0, 140), seq: found.seq, type: found.type } };
            return [conversation.contactName, conversation.contactEmail].some((text) => text?.toLowerCase().includes(words)) ? conversation : [];
          })
          .sort(newestFirst),
      );
    }
    if (query.get('spam') === 'true') return page(all().filter((one) => one.spamAt));
    if (query.get('overdue') === 'true') return page(overdue().sort(byDue));
    const dueFirst = query.get('sort') === 'due';
    const assignee = query.get('assignee') ?? undefined;
    const team = query.get('team') ?? undefined;
    return page(
      all()
        .filter((one) => !one.spamAt)
        .filter((one) =>
          matchesFilter(one, {
            status: (query.get('status') ?? 'open') as Conversation['status'],
            assignee: assignee === 'me' ? you.id : assignee,
            ...(team === 'mine' ? { teams: teams.filter((its) => its.memberIds.includes(you.id)).map((its) => its.id) } : { team }),
            website: query.get('website') ?? undefined,
          }),
        )
        .filter((one) => !dueFirst || dueAt(one) !== null)
        .sort(dueFirst ? byDue : newestFirst),
    );
  }

  function summary(): InboxSummary {
    const open = all().filter((one) => one.status === 'open' && !one.spamAt);
    return {
      open: open.length,
      unassigned: open.filter((one) => one.assignedMemberId === null).length,
      mine: open.filter((one) => one.assignedMemberId === you.id).length,
      pending: all().filter((one) => one.status === 'pending').length,
      unread: open.filter((one) => one.lastMessageSeq > one.lastReadSeq).length,
      overdue: overdue().length,
      spam: all().filter((one) => one.spamAt).length,
      teams: teams.map((team) => ({ teamId: team.id, open: open.filter((one) => one.teamId === team.id).length })),
      websites: websites.map((site) => ({ websiteId: site.id, open: open.filter((one) => one.websiteId === site.id).length })),
    };
  }

  function listContacts(query: URLSearchParams): Answer {
    const words = query.get('q')?.toLowerCase();
    const data = [...contacts.values()]
      .filter((contact) => !words || [contact.name, contact.email, contact.phone].some((text) => text?.toLowerCase().includes(words)))
      .map((contact): ContactListItem => {
        const theirs = all().filter((one) => one.contactId === contact.id).sort(newestFirst);
        const { id: contactId, name, email, phone, attributes, firstSeenAt, lastSeenAt, mergedIntoContactId, blockedAt } = contact;
        return { id: contactId, name, email, phone, attributes, firstSeenAt, lastSeenAt, mergedIntoContactId, blocked: blockedAt != null, conversationCount: theirs.length, lastConversationId: theirs[0]!.id, lastActivityAt: theirs[0]!.lastMessageAt! };
      })
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    return ok({ data, nextCursor: null });
  }

  /** Invented figures for the period, the same on every visit: busier on weekdays and in the afternoon. */
  function analytics(query: URLSearchParams): Analytics {
    const length = Math.min(90, Math.max(1, Number(query.get('days') ?? 7)));
    const offset = Number(query.get('utcOffsetMinutes') ?? 0) * MINUTE;
    const start = Math.floor((opened + offset) / DAY) * DAY - (length - 1) * DAY;
    const days = Array.from({ length }, (_, index) => {
      const day = new Date(start + index * DAY);
      return { date: day.toISOString().slice(0, 10), started: [3, 11, 9, 12, 10, 8, 4][day.getUTCDay()]! + (index % 3) };
    });
    const started = days.reduce((sum, day) => sum + day.started, 0);
    const share = (part: number) => Math.round(started * part);
    return {
      from: new Date(start - offset).toISOString(),
      to: new Date(opened).toISOString(),
      truncated: false,
      started,
      replied: share(0.78),
      resolved: share(0.84),
      medianFirstReplySeconds: 252,
      assistantAnswered: share(0.52),
      assistantOnly: share(0.19),
      ratedGood: share(0.31),
      ratedBad: share(0.03),
      days,
      members: [['mara', 0.34], ['theo', 0.27], ['alex', 0.21], ['sana', 0.12]].map(([key, part]) => ({ memberId: member(key as string), replies: share((part as number) * 2.2), conversations: share(part as number) })),
      greetings: [],
      ...settings.analyticsDetail(started, days),
    };
  }

  const discovery: DiscoveryResponse = {
    installationId: 'demo',
    name: WORKSPACE.name,
    api: { versions: ['v1'], minor: 50 },
    realtime: { protocolVersions: [1] },
    relay: null,
    auth: { signup: 'invite_only', methods: { password: true, emailCode: false, google: false } },
    software: { name: 'OpenChat', version: deps.version, license: 'AGPL-3.0-or-later', source: 'https://github.com/OpenChatRun/OpenChat' },
  };

  function inWorkspace(method: string, parts: string[], query: URLSearchParams, body: unknown): Answer {
    const [area, itemId, action] = parts;
    const route = `${method} ${[area, itemId && '*', action].filter(Boolean).join('/')}`;
    const thread = area === 'conversations' && itemId ? threads.get(itemId) : undefined;
    const contact = area === 'contacts' && itemId ? contacts.get(itemId) : undefined;
    if (area === 'conversations' && itemId && !thread) return notFound();
    if (area === 'contacts' && itemId && !contact) return notFound();
    switch (route) {
      case 'GET members':
        return ok({ data: members, nextCursor: null });
      case 'PATCH members/*':
        if (itemId !== 'me') return notSaved();
        you.away = (body as { away: boolean }).away;
        return ok(you);
      case 'GET websites':
        return ok({ data: websites, widgetCredit: 'optional' });
      case 'GET websites/*/assistant':
        return websites.some((site) => site.id === itemId) ? ok(parts[3] === 'learned' ? { data: itemId === websites[0]!.id ? settings.learned : [] } : parts[3] === 'unanswered' ? { data: itemId === websites[0]!.id ? settings.unanswered : [] } : settings.assistant(itemId!)) : notFound();
      case 'POST websites/*/assistant':
        return parts[3] === 'test' ? ok(settings.testAnswer((body as { question: string }).question)) : notSaved();
      case 'GET websites/*/help': {
        const site = websites.find((one) => one.id === itemId);
        return site ? ok(settings.helpCentre(site.id, site.name)) : notFound();
      }
      case 'GET help/*/*': {
        const article = settings.articles.find((one) => one.id === action);
        return article ? ok(article) : notFound();
      }
      case 'GET automation-rules':
        return ok({ data: settings.automationRules, limit: 50 });
      case 'GET automation-rules/*/runs':
        return ok({ data: itemId === settings.automationRules[0]!.id ? settings.automationRuns : [] });
      case 'GET flows':
        return ok({ data: settings.flows, limit: 20 });
      case 'GET flows/*/stats':
        return ok(settings.flowStats);
      case 'GET flows/*/runs':
        return ok({ data: settings.flowRuns });
      case 'GET routing-rules':
        return ok({ data: settings.routingRules });
      case 'GET response-targets':
        return ok({ data: [settings.responseTarget], limit: 20 });
      case 'GET follow-up-rules':
        return ok({ data: [] });
      case 'GET reply-emails':
        return ok(settings.replyEmails);
      case 'GET email-suppressions':
        return ok(settings.suppressions);
      case 'GET site-visitors':
        return ok(settings.siteVisitors);
      case 'GET api-keys':
        return ok(settings.apiKeys);
      case 'GET webhooks':
        return ok(settings.webhooks);
      case 'GET webhooks/*/attempts':
        return ok({ data: settings.webhookAttempts });
      case 'GET slack':
        return ok(settings.slack);
      case 'GET push/*':
        return ok({ data: [] });
      case 'POST rewrite':
        return noModel('rewrite_unavailable');
      case 'GET teams':
        return ok({ data: teams });
      case 'GET tags':
        return ok({ data: tags });
      case 'POST tags': {
        const name = (body as { name: string }).name.trim();
        const known = tags.find((tag) => tag.name.toLowerCase() === name.toLowerCase());
        if (known) return ok(known);
        const tag = { id: nextId('tag'), name };
        tags.push(tag);
        return { status: 201, body: tag };
      }
      case 'GET saved-replies':
        return ok({ data: savedReplies });
      case 'GET inbox-summary':
        return ok(summary());
      case 'GET analytics':
        return ok(analytics(query));
      case 'GET translation':
        return ok({ available: true, enabled: true, model: 'demo', models: [{ id: 'demo', label: 'Prepared examples' }], usage: { day: present().slice(0, 10), characters: 0, limit: 0 } });
      case 'GET contact-duplicates':
        return ok({ data: [] });
      case 'GET notification-preferences':
        return ok({ preferences: [] });
      case 'GET attachments/*': {
        const file = files.get(itemId!);
        return file ? { status: 200, file } : notFound();
      }
      case 'POST realtime/*':
        return { status: 201, body: { ticket: 'demo', url: SOCKET_URL, expiresAt: new Date(deps.now() + 30_000).toISOString() } };

      case 'GET conversations':
        return listConversations(query);
      case 'GET conversations/*':
        return ok(shown(thread!.conversation));
      case 'PATCH conversations/*':
        return update(thread!, body as ConversationUpdate);
      case 'GET conversations/*/messages': {
        const limit = Number(query.get('limit') ?? 50);
        const after = query.get('afterSeq');
        const before = Number(query.get('beforeSeq') ?? Infinity);
        return ok({ data: after === null && query.has('beforeSeq') ? thread!.messages.filter((message) => message.seq < before).slice(-limit) : thread!.messages.filter((message) => message.seq > Number(after ?? 0)).slice(0, limit) });
      }
      case 'POST conversations/*/messages':
        return parts.at(-1) === 'translation' ? noModel('translation_unavailable') : parts.length > 3 ? notSaved() : send(thread!, body as MessageInput);
      case 'GET conversations/*/events':
        return ok({ data: thread!.events });
      case 'POST conversations/*/read':
        thread!.conversation.lastReadSeq = Math.max(thread!.conversation.lastReadSeq, Math.min((body as { readSeq: number }).readSeq, thread!.conversation.lastMessageSeq));
        return done;
      case 'PUT conversations/*/tags': {
        const { tagIds } = body as { tagIds: string[] };
        const { conversation } = thread!;
        conversation.tags = tags.filter((tag) => tagIds.includes(tag.id));
        record(thread!, 'tags_changed', { tagIds });
        emit('conversation.updated', { workspaceId: workspace.id, conversation: patchOf(conversation) });
        return done;
      }
      case 'POST conversations/*/attachments':
        return { status: 201, body: keepFile(body as Blob, query.get('filename') ?? 'file') };

      case 'GET contacts':
        return listContacts(query);
      case 'GET contacts/*':
        return ok(contact);
      case 'PATCH contacts/*':
        Object.assign(contact!, body);
        for (const one of all()) if (one.contactId === contact!.id) one.contactName = contact!.name;
        return ok(contact);
      case 'PUT contacts/*/block':
        contact!.blockedAt = (body as { blocked: boolean }).blocked ? present() : null;
        return ok(contact);
      case 'GET contacts/*/conversations':
        return ok({
          data: all()
            .filter((one) => one.contactId === contact!.id)
            .sort(newestFirst)
            .map((one) => ({ id: one.id, status: one.status, channel: one.channel, title: threads.get(one.id)!.messages[0]!.content.slice(0, 140), createdAt: one.createdAt, lastMessageAt: one.lastMessageAt! })),
        });
      default:
        return method === 'GET' ? notFound() : notSaved();
    }
  }

  return {
    workspaceId: workspace.id,
    /** What a server would answer. `url` is the address after the host. */
    handle(method: string, url: string, body?: unknown): Answer {
      const { pathname, searchParams } = new URL(url, 'https://demo.invalid');
      const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
      switch (`${method} ${pathname}`) {
        case 'GET /health':
          return ok({ status: 'ok' });
        case 'GET /.well-known/openchat.json':
          return ok(discovery);
        case 'GET /api/v1/setup':
          return ok({ status: 'ready' });
        case 'POST /api/v1/auth/refresh':
          return ok({ accessToken: 'demo', accessTokenExpiresAt: new Date(deps.now() + DAY).toISOString() });
        case 'POST /api/v1/auth/logout':
          return done;
        case 'GET /api/v1/me':
          return ok(me);
        case 'PATCH /api/v1/me':
          Object.assign(me, body);
          return ok(me);
      }
      if (parts[2] === 'workspaces' && parts[3] === workspace.id) return inWorkspace(method, parts.slice(4), searchParams, body);
      return method === 'GET' ? notFound() : notSaved();
    },
    /** Opens the live connection: the frames a server sends first, and then whatever happens. Answers with how to close it. */
    connect(listener: (frame: Frame) => void): () => void {
      const say = (type: string, data: Record<string, unknown>) => listener({ v: 1, type, data });
      say('hello', { connectionId: nextId('ws'), protocolVersion: 1, serverTime: present(), heartbeatIntervalSeconds: 30, authExpiresAt: new Date(deps.now() + DAY).toISOString() });
      for (const [key, person] of Object.entries(COLLEAGUES)) if (person.online) say('presence.member', { memberId: member(key), online: true });
      for (const conversationId of online) say('presence.visitor', { conversationId, online: true });
      listeners.add(listener);
      newcomer();
      return () => void listeners.delete(listener);
    },
  };
}

export type DemoServer = ReturnType<typeof createDemoServer>;
