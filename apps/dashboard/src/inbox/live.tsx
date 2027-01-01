/**
 * The live connection to the workspace, open on every page of the dashboard and not only in the inbox, so that a new
 * message is heard of wherever the member is. D1 is the record and REST the only way to write: the socket only keeps
 * what is on screen fresh, and everything still works without it.
 */
import type { Conversation, Message } from '@openchat/api-client';
import { applyPatch, hasGap, highestSeq, matchesFilter, mergeMessages, patchPages, recordNewMessage, TYPING_EXPIRES_MS, type ConversationPages, type ConversationPatch, type InboxFilter } from '@openchat/api-client/inbox-state';
import { createRealtime, type Realtime, type RealtimeStatus, type ServerFrame } from '@openchat/api-client/realtime';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../app-context';
import { announce } from './alerts';
import { refresh, rereadLoading } from './refresh';
import { applyTargets } from './response-targets';

const POLL_MS = 30_000;
/** Several events often arrive together, and one count answers them all. */
const SUMMARY_DELAY_MS = 400;

export const listKey = (workspaceId: string) => ['conversations', workspaceId];
export const threadKey = (workspaceId: string, id: string) => ['messages', workspaceId, id];
export const detailKey = (workspaceId: string, id: string) => ['conversation', workspaceId, id];
/** The counts on the Dashboard, the unread one also on the rail and in the browser tab's title. */
export const summaryKey = (workspaceId: string) => ['inbox-summary', workspaceId];

export function eachList(client: QueryClient, workspaceId: string, change: (data: ConversationPages, filter: InboxFilter) => ConversationPages) {
  for (const query of client.getQueryCache().findAll({ queryKey: listKey(workspaceId) })) {
    const filter = query.queryKey[2] as InboxFilter;
    const data = query.state.data as ConversationPages | undefined;
    if (data) client.setQueryData(query.queryKey, change(data, filter));
  }
}

export function applyConversationPatch(client: QueryClient, workspaceId: string, patch: ConversationPatch) {
  client.setQueryData<Conversation>(detailKey(workspaceId, patch.id), (current) => (current ? applyPatch(current, patch) : current));
  rereadLoading(client, listKey(workspaceId));
  let missing = false;
  eachList(client, workspaceId, (data, filter) => {
    const result = patchPages(data, patch, filter);
    // It may have just entered this view, and a patch does not hold a whole row, nor say which website it is on.
    if (!result.found && patch.status !== undefined && matchesFilter({ status: patch.status, assignedMemberId: patch.assignedMemberId ?? null, websiteId: filter.website }, filter)) missing = true;
    return result.data;
  });
  if (missing) refresh(client, listKey(workspaceId));
}

async function catchUp(client: QueryClient, workspaceId: string, conversationId: string) {
  const key = threadKey(workspaceId, conversationId);
  void client.invalidateQueries({ queryKey: detailKey(workspaceId, conversationId) });
  // One page per pass, and a page shorter than full means that this is the end.
  for (let pass = 0; pass < 20; pass++) {
    const known = client.getQueryData<Message[]>(key);
    if (!known) return;
    const { data } = await api.listMessages(workspaceId, conversationId, { afterSeq: highestSeq(known) });
    if (data.length === 0) return;
    client.setQueryData<Message[]>(key, mergeMessages(client.getQueryData<Message[]>(key) ?? [], data));
    if (data.length < 50) return;
  }
}

export interface TypingEntry {
  conversationId: string;
  actorType: string;
  actorId: string;
}

function useLive(workspaceId: string | undefined, memberId: string | undefined, selected: string | null) {
  const client = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>('connecting');
  const [typing, setTyping] = useState<TypingEntry[]>([]);
  const [visitorsOnline, setVisitorsOnline] = useState<ReadonlySet<string>>(new Set());
  const [membersOnline, setMembersOnline] = useState<ReadonlySet<string>>(new Set());
  const realtime = useRef<Realtime | null>(null);
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  useEffect(() => {
    if (!workspaceId || !memberId) return;
    let counting: ReturnType<typeof setTimeout> | undefined;
    const recount = () => {
      clearTimeout(counting);
      counting = setTimeout(() => refresh(client, summaryKey(workspaceId)), SUMMARY_DELAY_MS);
    };
    const setOnline = (set: typeof setMembersOnline, id: string, online: boolean) =>
      set((current) => {
        const next = new Set(current);
        if (online) next.add(id);
        else next.delete(id);
        return next;
      });

    const onFrame = ({ type, data }: ServerFrame) => {
      switch (type) {
        case 'message.created': {
          const message = data.message as Message;
          recount();
          void announce({ workspaceId, memberId, message, openConversationId: selectedRef.current });
          rereadLoading(client, listKey(workspaceId));
          let missing = false;
          eachList(client, workspaceId, (pages, filter) => {
            const result = recordNewMessage(pages, message);
            // A row beyond what is loaded should come to the top. Other views would refetch for no gain.
            if (!result.found && filter.status === 'open' && filter.assignee === undefined && filter.team === undefined && filter.teams === undefined && filter.website === undefined) missing = true;
            return result.data;
          });
          if (missing) refresh(client, listKey(workspaceId));
          const detail = detailKey(workspaceId, message.conversationId);
          // Every message moves the version. Without the new one, the next change here would be refused.
          if (typeof data.conversationVersion === 'number') {
            const version = data.conversationVersion;
            client.setQueryData<Conversation>(detail, (current) => (current && current.version < version ? { ...current, version } : current));
          } else {
            void client.invalidateQueries({ queryKey: detail });
          }
          client.setQueryData<Conversation>(detail, (current) => (current && current.lastMessageSeq < message.seq ? { ...current, lastMessageSeq: message.seq, lastMessageAt: message.createdAt } : current));
          const key = threadKey(workspaceId, message.conversationId);
          const known = client.getQueryData<Message[]>(key);
          if (known) {
            client.setQueryData<Message[]>(key, mergeMessages(known, [message]));
            if (hasGap(known, message)) void catchUp(client, workspaceId, message.conversationId).catch(() => undefined);
          } else if (client.getQueryState(key)?.fetchStatus === 'fetching') {
            // The thread is being read for the first time, perhaps from before this message. The read merges with it.
            client.setQueryData<Message[]>(key, [message]);
          }
          break;
        }
        case 'conversation.created':
          recount();
          refresh(client, listKey(workspaceId));
          break;
        case 'conversation.updated':
          recount();
          applyConversationPatch(client, workspaceId, data.conversation as ConversationPatch);
          break;
        case 'conversation.targets':
          // Its response-time clocks moved (ADR-0041), and with them what is overdue.
          recount();
          rereadLoading(client, listKey(workspaceId));
          applyTargets(client, workspaceId, String(data.conversationId), (data.responseTargets ?? null) as Conversation['responseTargets'] & object);
          break;
        case 'conversation.read':
          // Read by this member in another tab, or on their phone.
          if ((data.reader as { id?: string } | undefined)?.id === memberId) recount();
          break;
        case 'typing': {
          const actor = data.actor as { type: string; id: string };
          const entry = { conversationId: String(data.conversationId), actorType: actor.type, actorId: actor.id };
          setTyping((current) => [...current.filter((t) => t.actorId !== entry.actorId), entry]);
          setTimeout(() => setTyping((current) => current.filter((t) => t !== entry)), TYPING_EXPIRES_MS);
          break;
        }
        case 'presence.member':
          setOnline(setMembersOnline, String(data.memberId), data.online === true);
          break;
        case 'presence.visitor':
          setOnline(setVisitorsOnline, String(data.conversationId), data.online === true);
          break;
        case 'message.updated':
        case 'message.translated': {
          // A hint without the text: the message comes through REST, from that message on (ADR-0024, ADR-0026).
          const conversationId = String(data.conversationId);
          const key = threadKey(workspaceId, conversationId);
          const seq = client.getQueryData<Message[]>(key)?.find((m) => m.id === data.messageId)?.seq;
          if (seq !== undefined) {
            void api
              .listMessages(workspaceId, conversationId, { afterSeq: seq - 1 })
              .then(({ data: fresh }) => client.setQueryData<Message[]>(key, (known) => (known ? mergeMessages(known, fresh.filter((m) => known.some((k) => k.id === m.id))) : known)))
              .catch(() => undefined);
          }
          break;
        }
        default:
        // Clients ignore what they do not know, because clients and servers upgrade independently.
      }
    };

    const connection = createRealtime(
      { getTicket: () => api.createRealtimeTicket(workspaceId), openSocket: (url) => new WebSocket(url) as never },
      {
        onStatus: setStatus,
        onFrame,
        onConnected: () => {
          // Anything may have happened while this was away. The hub says again who is online, right after this.
          setVisitorsOnline(new Set());
          setMembersOnline(new Set());
          recount();
          refresh(client, listKey(workspaceId));
          if (selectedRef.current) void catchUp(client, workspaceId, selectedRef.current).catch(() => undefined);
        },
        onRevoked: () => void client.invalidateQueries({ queryKey: ['me'] }),
      },
    );
    realtime.current = connection;
    connection.start();
    return () => {
      connection.stop();
      realtime.current = null;
      clearTimeout(counting);
      // Who is online and typing belongs to the workspace being left.
      setTyping([]);
      setVisitorsOnline(new Set());
      setMembersOnline(new Set());
    };
  }, [client, workspaceId, memberId]);

  const polling = status === 'polling';
  useEffect(() => {
    if (!polling || !workspaceId) return;
    const timer = setInterval(() => {
      refresh(client, summaryKey(workspaceId));
      refresh(client, listKey(workspaceId));
      if (selectedRef.current) void catchUp(client, workspaceId, selectedRef.current).catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [client, workspaceId, polling]);

  return { status, typing, visitorsOnline, membersOnline, realtime };
}

type Live = ReturnType<typeof useLive>;
const LiveContext = createContext<Live | null>(null);

/** `selected` is the conversation open on screen, if any: what arrives in it is caught up, and needs no alert. */
export function LiveProvider({ workspaceId, memberId, selected, children }: { workspaceId: string | undefined; memberId: string | undefined; selected: string | null; children: ReactNode }) {
  return <LiveContext value={useLive(workspaceId, memberId, selected)}>{children}</LiveContext>;
}

export function useLiveInbox(): Live {
  const live = useContext(LiveContext);
  if (!live) throw new Error('useLiveInbox is used outside LiveProvider');
  return live;
}
