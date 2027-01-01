/**
 * Everything the chat does, with no UI, so that tests can drive it. D1 is the record: a socket only says that
 * something may have changed, and every path that could have missed something goes back through REST.
 * Rules are in docs/architecture/realtime.md.
 */
import { createRealtime, type Realtime, type RealtimeDeps, type RealtimeStatus, type ServerFrame } from '@openchat/api-client/realtime';
import { ChallengeFailed } from './turnstile';
import { ApiError, type Api, type Bootstrap, type VisitorConversation, type VisitorMessage } from './api';
import { hasOlder, lastSeq, mergeMessages, newClientMessageId, pendingMessage, retryDelayMs, unreadCount, type ChatMessage } from './state';
import { ATTRIBUTE_ENTRIES, type Attributes } from './attributes';
import { fingerprint, type User } from './identity';
import { greetingKey, pickGreeting, SEEN_GREETINGS_KEPT } from './greetings';
import type { WidgetStorage } from './storage';

const PAGE_SIZE = 50;
const POLL_MS = 15_000;
const TYPING_SEND_MS = 3000;
const TYPING_SHOW_MS = 5000;
const AUTOMATIC_RETRIES = 3;
const STALE_BOOTSTRAP_MS = 60_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export type Settings = Bootstrap['settings'];

export interface ChatState {
  /** Hidden: this page may not use this website key, and the widget removes itself. */
  phase: 'loading' | 'ready' | 'hidden';
  settings: Settings | null;
  availability: 'online' | 'offline' | null;
  /** When a website that is closed now next opens, by its opening hours. */
  opensAt: string | null;
  open: boolean;
  conversation: Pick<VisitorConversation, 'id' | 'status'> | null;
  messages: ChatMessage[];
  /** How far this visitor has read. */
  readSeq: number;
  /** How far any agent has read. */
  agentReadSeq: number;
  connection: RealtimeStatus | null;
  typing: { displayName: string | null } | null;
  loadingOlder: boolean;
  profile: 'none' | 'required' | 'offered';
  notice: 'rate_limited' | 'daily_limit' | 'unavailable' | 'bad_file' | 'challenge' | null;
  turnstileSiteKey: string | null;
  messageMaxChars: number;
  /** Languages with help articles. Empty: no Help tab. */
  helpLanguages: string[];
  /** Whether a reply the visitor has not read is emailed to them, which the email field then says. */
  replyEmails: boolean;
  /** Chosen by the visitor. Null: Help while there is no conversation and there are articles, else Chat. */
  view: 'chat' | 'help' | null;
  /** The article the visitor left for the chat with "Still need help?", recorded on the conversation they start. */
  fromArticle: string | null;
  /** What this visitor said of the conversation, once it was resolved. */
  rating: 'good' | 'bad' | null;
  /**
   * The website's greeting on show (ADR-0032), until the visitor answers or closes it. `floating` while it is above
   * the button; once the panel opens it is in the conversation instead.
   */
  greeting: { id: string; message: string; floating: boolean; invite?: { token: string; name: string | null } } | null;
  /** Whether the website lists who has it open (ADR-0032 part 2), so this tab may connect to say it is here. */
  siteVisitors: boolean;
  /** Whether the server asked for the "Powered by OpenChat" line (ADR-0051). Only ever shown when it did. */
  credit: boolean;
  /** The openings of the flows the greetings and the welcome flow start (ADR-0042 step 2), from the bootstrap. */
  flowOpenings: FlowOpening[];
}

export interface FlowOpening {
  flowId: string;
  steps: { stepId: string; content: string; choices?: { id: string; label: string }[] | undefined }[];
}

/**
 * The flow opening on show (ADR-0042 step 2): the greeting's flow while its greeting is, or else the website's welcome
 * flow while no conversation is in progress. Nothing is stored until the visitor answers, with their first message.
 */
export function openingOf(state: ChatState): { source: 'greeting' | 'welcome'; opening: FlowOpening } | null {
  if (state.conversation?.status === 'open' || state.conversation?.status === 'pending') return null;
  const find = (flowId: unknown) => (typeof flowId === 'string' ? state.flowOpenings.find((o) => o.flowId === flowId && o.steps.length > 0) : undefined);
  if (state.greeting) {
    if (state.greeting.invite) return null;
    const opening = find(state.settings?.greetings?.find((g) => g.id === state.greeting!.id)?.flowId);
    return opening ? { source: 'greeting', opening } : null;
  }
  const opening = find(state.settings?.welcomeFlowId);
  return opening ? { source: 'welcome', opening } : null;
}

export interface ControllerDeps {
  api: Api;
  storage: WidgetStorage;
  openSocket: RealtimeDeps['openSocket'];
  isVisible: () => boolean;
  /** The page's address without query or fragment, or null when it must not be reported, as before consent. */
  currentPage?: () => string | null;
  /** The page's path, which never leaves the browser: for choosing a greeting. */
  currentPath?: () => string;
  now?: () => number;
  crypto?: Parameters<typeof newClientMessageId>[0];
  realtime?: typeof createRealtime;
}

export function createController(deps: ControllerDeps) {
  const now = deps.now ?? Date.now;
  const listeners = new Set<() => void>();
  let state: ChatState = {
    phase: 'loading',
    settings: null,
    availability: null,
    opensAt: null,
    open: false,
    conversation: null,
    messages: [],
    readSeq: 0,
    agentReadSeq: 0,
    connection: null,
    typing: null,
    loadingOlder: false,
    profile: 'none',
    notice: null,
    turnstileSiteKey: null,
    messageMaxChars: 4000,
    helpLanguages: [],
    replyEmails: false,
    siteVisitors: false,
    credit: false,
    flowOpenings: [],
    view: null,
    fromArticle: null,
    rating: null,
    greeting: null,
  };
  // Which page the visitor is on, for the team, once there is a conversation to show it on. Sent when it changes,
  // if the installation wants it. A failure is not retried: the next page says where they are.
  let reportPage = false;
  let reportedPage: string | null = null;
  const pageMaybeChanged = () => {
    const conversationId = state.conversation?.id;
    if (!reportPage || !conversationId || !deps.currentPage) return;
    const page = deps.currentPage();
    if (!page || page === reportedPage) return;
    reportedPage = page;
    deps.api.setPage(conversationId, page).catch(() => undefined);
  };

  // What the page says about its visitor, for the team. Like the page, it waits for a conversation, so that a page
  // view alone never makes a visitor on the installation, and it is sent again only when it changes.
  let attributes: Attributes | null = null;
  let sentAttributes: string | null = null;
  // Who the page says they are. Sent only when that is not what it said last, on any page, so that a name the team
  // has corrected stays corrected. The website's own ID for them goes with the attributes, where the team sees it.
  let user: User | null = null;
  let sentDetails: string | null = null;
  /** Kept before anything is sent, and whether or not it arrives, so that a chat is never without its owner. */
  const rememberOwner = () => {
    const userId = user?.userId;
    if (userId && userId !== deps.storage.get().userId) deps.storage.set({ userId, idUntold: true });
  };
  /** `first`: before a conversation starts, when the installation may not know this visitor yet, whatever was said before. */
  const tell = async (first = false) => {
    rememberOwner();
    const stored = deps.storage.get();
    const { userId = stored.userId, ...details } = user ?? {};
    const said = fingerprint(JSON.stringify(details));
    const newDetails = Object.keys(details).length > 0 && said !== sentDetails && (first || said !== stored.told);
    // A page that gives no attributes leaves those of another page alone, unless the team has not been given the ID.
    const id = userId ? { userId } : {};
    const say = attributes || (userId && (first || stored.idUntold)) ? Object.fromEntries(Object.entries({ ...id, ...attributes, ...id }).slice(0, ATTRIBUTE_ENTRIES)) : null;
    const json = say && JSON.stringify(say);
    const newAttributes = say !== null && json !== sentAttributes;
    if (!newDetails && !newAttributes) return;
    // Marked before it is known to have arrived: a failure is not tried again until the page says something new, or another page.
    if (newDetails) sentDetails = said;
    if (newAttributes) sentAttributes = json;
    await deps.api.updateProfile({ ...(newDetails ? details : {}), ...(newAttributes ? { attributes: say } : {}) }).then(
      () => deps.storage.set({ ...(newDetails ? { told: said } : {}), ...(newAttributes && userId ? { idUntold: false } : {}) }),
      () => undefined,
    );
  };
  /** One at a time, so that what the page said last is what stays. */
  let telling: Promise<void> = Promise.resolve();
  const pageSaysMaybeChanged = () => {
    if (state.conversation) telling = telling.then(() => tell());
  };

  // A greeting: at most one a page view, and only the first that matches it. Nothing is sent until the visitor answers.
  let greetingTimer: ReturnType<typeof setTimeout> | null = null;
  let greetedPath: string | null = null;
  const talking = () => state.conversation?.status === 'open' || state.conversation?.status === 'pending' || state.messages.some((m) => m.mine && m.seq === null);
  const greetingMaybeDue = () => {
    if (!deps.currentPath || state.phase !== 'ready' || state.greeting) return;
    const path = deps.currentPath();
    if (path === greetedPath) return;
    greetedPath = path;
    if (greetingTimer) clearTimeout(greetingTimer);
    greetingTimer = null;
    const candidate = () => pickGreeting(state.settings?.greetings, { path, talking: talking(), online: state.availability === 'online', seen: deps.storage.get().greetingsSeen ?? [] });
    const chosen = candidate();
    if (!chosen) return;
    greetingTimer = setTimeout(() => {
      greetingTimer = null;
      // Whatever changed while it waited: another page, the panel opened, a conversation started, nobody online.
      if (state.open || state.greeting || deps.currentPath!() !== path || candidate()?.id !== chosen.id) return;
      const seen = deps.storage.get().greetingsSeen ?? [];
      deps.storage.set({ greetingsSeen: [...seen.filter((key) => key !== greetingKey(chosen)), greetingKey(chosen)].slice(-SEEN_GREETINGS_KEPT) });
      update({ greeting: { id: chosen.id, message: chosen.message, floating: true } });
    }, chosen.delaySeconds * 1000);
  };

  const update = (change: Partial<ChatState>) => {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
    if (change.conversation) {
      pageMaybeChanged();
      pageSaysMaybeChanged();
    }
  };

  /** Another person uses this browser now, and has a controller of their own. */
  let stopped = false;
  let realtime: Realtime | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let typingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTypingSent = 0;
  let reportedRead = 0;
  let bootstrappedAt = 0;
  /** Sends run one at a time: order matters, and the first one may be creating the conversation. */
  let sendQueue: Promise<void> = Promise.resolve();
  let syncing: Promise<void> | null = null;
  let syncAgain = false;
  /** Files on their way, by message key, so that Try again neither loses one nor uploads it twice. */
  const outgoing = new Map<string, { file: File; attachmentId: string | null }>();

  const profileNeed = (settings: Settings | null): ChatState['profile'] => {
    const stored = deps.storage.get();
    // The page has said how to reach them, so there is nothing to ask.
    if (stored.profileDone || user?.email || !settings) return 'none';
    if (settings.collectEmail === 'required') return 'required';
    return settings.collectEmail === 'optional' && !stored.profileDismissed ? 'offered' : 'none';
  };

  const applyMessages = (incoming: VisitorMessage[]) => {
    if (incoming.length > 0) update({ messages: mergeMessages(state.messages, incoming) });
  };

  const reportRead = () => {
    const seq = lastSeq(state.messages);
    if (!state.open || !deps.isVisible() || !state.conversation || seq <= state.readSeq) return;
    // A visitor's own message needs no write: nothing new was read, and it cannot count as unread.
    const anythingNew = unreadCount(state.messages, state.readSeq) > 0;
    update({ readSeq: seq });
    if (!anythingNew || seq <= reportedRead) return;
    reportedRead = seq;
    deps.api.markRead(state.conversation.id, seq).catch(() => {
      // The next look tries again.
      reportedRead = 0;
    });
  };

  /** Fetches everything after what is held, and also what agents have read. Concurrent callers share one pass, plus one more if asked. */
  const sync = (): Promise<void> => {
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        syncAgain = false;
        const conversation = state.conversation;
        if (!conversation) return;
        for (;;) {
          const page = await deps.api.listMessages(conversation.id, { afterSeq: lastSeq(state.messages), limit: PAGE_SIZE });
          applyMessages(page);
          if (page.length < PAGE_SIZE) break;
        }
        const fresh = (await deps.api.listConversations()).find((c) => c.id === conversation.id);
        if (fresh) update({ conversation: { id: fresh.id, status: fresh.status }, rating: fresh.rating ?? state.rating, agentReadSeq: Math.max(state.agentReadSeq, fresh.agentReadSeq) });
      } while (syncAgain);
    })()
      .catch(() => {
        // Polling or the next reconnection comes back to this.
      })
      .finally(() => {
        syncing = null;
        reportRead();
      });
    return syncing;
  };

  const stopTyping = () => {
    if (typingTimer) clearTimeout(typingTimer);
    typingTimer = null;
    if (state.typing) update({ typing: null });
  };

  const onFrame = (frame: ServerFrame) => {
    const data = frame.data;
    const conversationId = state.conversation?.id;
    switch (frame.type) {
      case 'message.created': {
        const message = data.message as VisitorMessage;
        if (message.conversationId !== conversationId) return;
        const missed = message.seq > lastSeq(state.messages) + 1;
        if (message.sender.type !== 'visitor') stopTyping();
        applyMessages([message]);
        // Gapless, so a jump means a frame was lost. REST has it.
        if (missed) void sync();
        else reportRead();
        return;
      }
      case 'conversation.status':
        if (data.conversationId === conversationId && state.conversation) update({ conversation: { id: state.conversation.id, status: data.status as VisitorConversation['status'] } });
        return;
      case 'conversation.read':
        if (data.conversationId === conversationId) update({ agentReadSeq: Math.max(state.agentReadSeq, Number(data.readSeq) || 0) });
        return;
      case 'typing':
        if (data.conversationId !== conversationId) return;
        update({ typing: { displayName: typeof data.displayName === 'string' ? data.displayName : null } });
        if (typingTimer) clearTimeout(typingTimer);
        typingTimer = setTimeout(stopTyping, TYPING_SHOW_MS);
        return;
      case 'availability':
        update({ availability: data.availability === 'online' ? 'online' : 'offline', opensAt: null });
        return;
      case 'sync.required':
        void sync();
        return;
      default:
        // A newer server may send more than this version knows.
        return;
    }
  };

  const setPolling = (on: boolean) => {
    if (on && !pollTimer) pollTimer = setInterval(() => void sync(), POLL_MS);
    if (!on && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const connect = () => {
    const conversationId = state.conversation?.id;
    if (!conversationId || realtime || stopped) return;
    realtime = (deps.realtime ?? createRealtime)(
      { getTicket: () => deps.api.ticket(conversationId), openSocket: deps.openSocket },
      {
        onStatus(connection) {
          update({ connection });
          setPolling(connection === 'polling');
        },
        onFrame,
        onConnected: () => void sync(),
        onRevoked: () => undefined,
      },
    );
    realtime.start();
  };

  /** A socket for a conversation still in progress, or for anyone looking at an old one. */
  const connectIfWanted = () => {
    const status = state.conversation?.status;
    if (status && (state.open || status === 'open' || status === 'pending')) connect();
  };

  const adoptConversation = (conversation: VisitorConversation) => {
    reportedRead = conversation.readSeq;
    update({ conversation: { id: conversation.id, status: conversation.status }, rating: conversation.rating ?? null, readSeq: conversation.readSeq, agentReadSeq: conversation.agentReadSeq });
  };

  /** A returning visitor. A first-time visitor gets no session, and costs no rows, until they say something. */
  const resume = async () => {
    if (!deps.api.hasSession()) return;
    const conversation = (await deps.api.listConversations()).find((c) => c.status !== 'archived');
    if (!conversation) return;
    adoptConversation(conversation);
    if (conversation.lastSeq > 0) {
      applyMessages(await deps.api.listMessages(conversation.id, { beforeSeq: conversation.lastSeq + 1, limit: PAGE_SIZE }));
    }
    connectIfWanted();
    reportRead();
  };

  const markMessage = (key: string, change: Partial<ChatMessage>) => {
    update({ messages: state.messages.map((m) => (m.key === key && m.status !== 'sent' ? { ...m, ...change } : m)) });
  };

  const isTransient = (error: unknown) => !(error instanceof ChallengeFailed) && (!(error instanceof ApiError) || error.status >= 500);
  const isChallengeRefusal = (error: unknown) => error instanceof ChallengeFailed || (error instanceof ApiError && error.code === 'turnstile_failed');

  /** What the visitor reads, for translation (ADR-0024). The app sets it once it knows the widget's language. */
  let language: string | undefined;

  /** Brings in the greeting the installation stored with the visitor's answer, then lets go of the one on show. */
  const answered = async (conversationId: string, afterSeq: number) => {
    await deps.api
      .listMessages(conversationId, { afterSeq, limit: PAGE_SIZE })
      .then(applyMessages)
      .catch(() => undefined);
    update({ greeting: null });
  };

  /** What the installation needs to put the greeting, or the member's message, before the visitor's words. */
  const answering = (greeting: NonNullable<ChatState['greeting']>) => (greeting.invite ? { invite: greeting.invite.token } : { greetingId: greeting.id });

  const deliver = async (message: ChatMessage) => {
    // The welcome flow the visitor answered goes in before their words (ADR-0042 step 2); a greeting's flow comes with the greeting.
    const welcome = openingOf(state)?.source === 'welcome' ? { welcomeFlow: true as const } : {};
    const input = { ...welcome, clientMessageId: message.clientMessageId!, content: message.content, ...(language ? { language } : {}), ...(message.flowChoice ? { flowChoice: message.flowChoice } : {}) };
    const upload = outgoing.get(message.key);
    for (let attempt = 0; ; attempt++) {
      try {
        if (upload) {
          // The widget only offers a file once there is a conversation. It can only be gone after that.
          if (!state.conversation) throw new ApiError(404, null, null);
          upload.attachmentId ??= (await deps.api.uploadAttachment(state.conversation.id, upload.file)).id;
          applyMessages([await deps.api.sendMessage(state.conversation.id, { ...input, attachmentIds: [upload.attachmentId] })]);
          outgoing.delete(message.key);
        } else if (state.conversation) {
          // Into a resolved conversation, the greeting goes first; the installation ignores it in one in progress. A member's message goes first in any.
          const greeting = state.greeting;
          const before = lastSeq(state.messages);
          applyMessages([await deps.api.sendMessage(state.conversation.id, greeting ? { ...input, ...answering(greeting) } : input)]);
          if (greeting || 'welcomeFlow' in welcome) await answered(state.conversation.id, before);
        } else {
          // The same client ID reaches the same conversation, so a retry after a lost response cannot start a second.
          const greeting = state.greeting;
          // Before their first words, so that whoever is told of the conversation is told who it is.
          if (user) {
            rememberOwner();
            await deps.api.ensureSession();
            await (telling = telling.then(() => tell(true)));
          }
          const started = await deps.api.createConversation({ ...input, ...(state.fromArticle ? { helpArticleId: state.fromArticle } : {}), ...(greeting ? answering(greeting) : {}) });
          adoptConversation(started);
          if (state.fromArticle) update({ fromArticle: null });
          applyMessages([started.message]);
          // The greeting went in before the visitor's words, as the conversation's first message.
          if (greeting || 'welcomeFlow' in welcome) await answered(started.id, 0);
          // Connecting catches up too, and the visitor need not wait for it.
          connectIfWanted();
        }
        if (state.notice) update({ notice: null });
        return;
      } catch (error) {
        if (upload && error instanceof ApiError && !isTransient(error) && error.status !== 429) {
          markMessage(message.key, { status: 'failed' });
          update({ notice: 'bad_file' });
          return;
        }
        if (error instanceof ApiError && error.status === 404 && state.conversation) {
          // The conversation is gone, or this is a new identity. The words go into a new one.
          realtime?.stop();
          realtime = null;
          update({ conversation: null, connection: null });
          // Someone new to the installation, who has to be told of again.
          sentDetails = sentAttributes = null;
          continue;
        }
        if (isTransient(error) && attempt < AUTOMATIC_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
          continue;
        }
        markMessage(message.key, { status: 'failed' });
        update({ notice: isChallengeRefusal(error) ? 'challenge' : error instanceof ApiError && error.code === 'daily_limit_reached' ? 'daily_limit' : error instanceof ApiError && error.status === 429 ? 'rate_limited' : null });
        return;
      }
    }
  };

  const enqueue = (message: ChatMessage) => {
    sendQueue = sendQueue.then(() => deliver(message));
    return sendQueue;
  };

  return {
    getState: () => state,
    /** Call when the page's address may have changed, as a single-page site does without loading anything. */
    pageMaybeChanged() {
      pageMaybeChanged();
      greetingMaybeDue();
    },
    /** Null is a page that said nothing, or nothing usable, and changes nothing. */
    setAttributes(next: Attributes | null) {
      if (!next) return;
      attributes = next;
      pageSaysMaybeChanged();
    },
    /** Whose chat this is, by the website's own ID: said by this page, or remembered. */
    userId: () => user?.userId ?? deps.storage.get().userId,
    identify(next: User) {
      user = next;
      if (state.settings) update({ profile: profileNeed(state.settings) });
      pageSaysMaybeChanged();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Resolves to false when this page may not use this website, so that the widget can remove itself. */
    async start(): Promise<boolean> {
      // Now, so that opening the panel during this does not ask a second time.
      bootstrappedAt = now();
      try {
        const bootstrap = await deps.api.bootstrap();
        reportPage = bootstrap.reportPage === true;
        update({ phase: 'ready', settings: bootstrap.settings, availability: bootstrap.availability, opensAt: bootstrap.opensAt ?? null, profile: profileNeed(bootstrap.settings), turnstileSiteKey: bootstrap.turnstileSiteKey ?? null, messageMaxChars: bootstrap.messageMaxChars, helpLanguages: bootstrap.helpLanguages ?? [], replyEmails: bootstrap.replyEmails === true, siteVisitors: bootstrap.siteVisitors === true, credit: bootstrap.credit === true, flowOpenings: bootstrap.flowOpenings ?? [] });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          update({ phase: 'hidden' });
          return false;
        }
        // A bad moment for the network. Opening the panel tries again.
        bootstrappedAt = 0;
        update({ phase: 'ready', notice: 'unavailable' });
        return true;
      }
      await resume().catch(() => undefined);
      greetingMaybeDue();
      return true;
    },

    setOpen(open: boolean) {
      if (open === state.open) return;
      // An open panel shows the greeting in the conversation, where the visitor can answer it.
      update({ open, ...(open && state.greeting?.floating ? { greeting: { ...state.greeting, floating: false } } : {}) });
      if (!open) return;
      if (now() - bootstrappedAt > STALE_BOOTSTRAP_MS) {
        deps.api
          .bootstrap()
          .then((bootstrap) => {
            bootstrappedAt = now();
            update({ settings: bootstrap.settings, availability: bootstrap.availability, opensAt: bootstrap.opensAt ?? null, profile: profileNeed(bootstrap.settings), notice: null, turnstileSiteKey: bootstrap.turnstileSiteKey ?? null, messageMaxChars: bootstrap.messageMaxChars, helpLanguages: bootstrap.helpLanguages ?? [], replyEmails: bootstrap.replyEmails === true, siteVisitors: bootstrap.siteVisitors === true, credit: bootstrap.credit === true, flowOpenings: bootstrap.flowOpenings ?? [] });
            // Loading failed earlier, so nothing was restored either.
            return state.conversation ? undefined : resume();
          })
          .catch(() => undefined);
      }
      connectIfWanted();
      reportRead();
    },

    onVisible() {
      reportRead();
      // A phone may have frozen this tab, with its timers, for as long as it liked.
      if (state.conversation) void sync();
    },

    send(content: string) {
      const text = content.trim();
      if (!text) return Promise.resolve();
      const message = pendingMessage(newClientMessageId(deps.crypto ?? crypto), text);
      update({ messages: [...state.messages, message] });
      return enqueue(message);
    },

    /** A button of a chatbot flow's question (ADR-0042): its label, sent as the visitor's message, with which button it was. */
    choose(stepId: string, choiceId: string, label: string) {
      // Before the conversation, only an opening's buttons (ADR-0042 step 2): its first message starts the conversation.
      if (!state.conversation && !openingOf(state)) return Promise.resolve();
      const message = pendingMessage(newClientMessageId(deps.crypto ?? crypto), label, null, { stepId, choiceId });
      update({ messages: [...state.messages, message] });
      return enqueue(message);
    },

    /** Offered only once there is a conversation, which also means that a page view cannot be used to store files. */
    sendFile(file: File) {
      if (!state.conversation) return Promise.resolve();
      if (file.size > MAX_FILE_BYTES || file.size === 0) {
        update({ notice: 'bad_file' });
        return Promise.resolve();
      }
      const message = pendingMessage(newClientMessageId(deps.crypto ?? crypto), '', file.name);
      outgoing.set(message.key, { file, attachmentId: null });
      update({ messages: [...state.messages, message], notice: null });
      return enqueue(message);
    },

    fetchAttachment: (url: string) => deps.api.fetchAttachment(url),

    /** The same client ID, so a message that did arrive is not sent twice. */
    retry(key: string) {
      const message = state.messages.find((m) => m.key === key && m.status === 'failed');
      if (!message) return Promise.resolve();
      markMessage(key, { status: 'sending' });
      return enqueue({ ...message, status: 'sending' });
    },

    typed() {
      const conversationId = state.conversation?.id;
      if (!conversationId || !realtime || now() - lastTypingSent < TYPING_SEND_MS) return;
      lastTypingSent = now();
      realtime.send('typing.set', { conversationId, isTyping: true });
    },

    async loadOlder() {
      const conversation = state.conversation;
      const first = state.messages.find((m) => m.seq !== null);
      if (!conversation || !first || state.loadingOlder || !hasOlder(state.messages)) return;
      update({ loadingOlder: true });
      try {
        applyMessages(await deps.api.listMessages(conversation.id, { beforeSeq: first.seq!, limit: PAGE_SIZE }));
      } finally {
        update({ loadingOlder: false });
      }
    },

    /** Shown at once, and taken back if it did not save. A comment goes with the rating it belongs to. */
    async rate(rating: 'good' | 'bad', comment?: string) {
      const conversationId = state.conversation?.id;
      if (!conversationId) return;
      const before = state.rating;
      update({ rating });
      try {
        await deps.api.rate(conversationId, rating, comment);
      } catch (error) {
        update({ rating: before });
        throw error;
      }
    },

    async saveProfile(input: { name?: string; email?: string; followUpConsent?: boolean }) {
      await deps.api.updateProfile(input);
      deps.storage.set({ profileDone: true });
      update({ profile: 'none' });
    },

    setLanguage(tag: string) {
      language = tag;
    },
    setView(view: 'chat' | 'help') {
      update({ view });
    },

    /** "Still need help?" from an article: to the chat, remembering the article for a conversation started now. */
    needHelp(articleId: string) {
      update({ view: 'chat', fromArticle: state.conversation ? null : articleId });
    },

    help: (language: string, q: string) => deps.api.help(language, q),
    helpArticle: (id: string) => deps.api.helpArticle(id),
    helpFeedback: (id: string, helpful: boolean) => deps.api.helpFeedback(id, helpful),

    /**
     * A member wrote from the Visitors page (ADR-0032 part 3). It takes the place of any greeting on show, and is
     * stored, from that member, only if the visitor answers.
     */
    showInvite(invite: { token: string; content: string; name: string | null }) {
      if (greetingTimer) clearTimeout(greetingTimer);
      greetingTimer = null;
      update({ greeting: { id: 'invite', message: invite.content, floating: !state.open, invite: { token: invite.token, name: invite.name } } });
    },
    /** The visitor closed the greeting. It stays seen. */
    dismissGreeting() {
      update({ greeting: null });
    },

    dismissProfile() {
      deps.storage.set({ profileDismissed: true });
      update({ profile: 'none' });
    },

    stop() {
      stopped = true;
      if (greetingTimer) clearTimeout(greetingTimer);
      greetingTimer = null;
      realtime?.stop();
      realtime = null;
      setPolling(false);
      stopTyping();
    },
  };
}

export type Controller = ReturnType<typeof createController>;
