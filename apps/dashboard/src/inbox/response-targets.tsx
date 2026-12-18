/**
 * Response-time targets in the inbox (ADR-0041): the mark on a row, the card beside a conversation, and the live hint
 * that moves them. The clocks come from the server; this only counts down to their due times.
 */
import type { Conversation, ResponseTargetsState } from '@openchat/api-client';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../app-context';
import { t, tn, type MessageKey } from '../i18n';

const KIND_LABEL: Record<ResponseTargetsState['clocks'][number]['kind'], MessageKey> = { first_reply: 'targetFirstReply', next_reply: 'targetNextReply', resolution: 'targetResolution' };
/** The last quarter of a clock's time is shown as close. */
const CLOSE_SHARE = 0.25;

/** Now, moved on every half minute, so that marks count down. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** "12 minutes", "3 hours", "2 days", rounded as a person would say it. */
export function roughly(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return tn('autoWaitMinutes', minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 48) return tn('autoWaitHours', hours);
  return tn('autoWaitDays', Math.round(hours / 24));
}

type Clock = ResponseTargetsState['clocks'][number];
type Due = { clock: Clock; dueAt: number; state: 'overdue' | 'close' | 'running' };

function dueOf(clock: Clock, now: number): Due | null {
  if (clock.dueAt === null) return null;
  const dueAt = Date.parse(clock.dueAt);
  const total = dueAt - Date.parse(clock.startedAt);
  const state = dueAt <= now ? 'overdue' : dueAt - now <= total * CLOSE_SHARE ? 'close' : 'running';
  return { clock, dueAt, state };
}

/** The clock due soonest, or null when none is running. */
export function soonest(targets: ResponseTargetsState | null | undefined, now: number): Due | null {
  const dues = (targets?.clocks ?? []).map((c) => dueOf(c, now)).filter((d): d is Due => d !== null);
  return dues.sort((a, b) => a.dueAt - b.dueAt)[0] ?? null;
}

const TONE = {
  overdue: 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300',
  close: 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  running: 'border border-slate-300 text-slate-700 dark:border-slate-700 dark:text-slate-300',
};

const dueText = (due: Due, now: number) =>
  due.state === 'overdue' ? t('targetOverdueBy', { time: roughly(now - due.dueAt) }) : t('targetDueIn', { time: roughly(due.dueAt - now) });

/** On an inbox row: the clock due soonest. */
export function DueMark({ targets, now }: { targets: Conversation['responseTargets']; now: number }) {
  const due = soonest(targets, now);
  if (!due) return null;
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${TONE[due.state]}`} title={`${t(KIND_LABEL[due.clock.kind])}: ${dueText(due, now)}`}>
      {dueText(due, now)}
    </span>
  );
}

/** Beside the conversation: its target, each clock, and what was met or missed. */
export function TargetsCard({ workspaceId, conversation }: { workspaceId: string; conversation: Conversation }) {
  const now = useNow();
  const targets = conversation.responseTargets ?? null;
  const events = useQuery({
    queryKey: ['conversation-events', workspaceId, conversation.id, conversation.version, 'targets', JSON.stringify(targets)],
    queryFn: () => api.listConversationEvents(workspaceId, conversation.id),
  });
  const outcomes = events.data?.data.filter((e) => e.type === 'target_met' || e.type === 'target_missed') ?? [];
  if (!targets && outcomes.length === 0) return null;
  return (
    <section className="space-y-1" aria-label={t('targetsCard')}>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-400">{t('targetsCard')}</h3>
      {targets && <p className="text-xs text-slate-600 dark:text-slate-400">{targets.targetName}</p>}
      <ul className="space-y-1 text-xs">
        {targets?.clocks.map((clock) => {
          const due = dueOf(clock, now);
          return (
            <li key={clock.kind} className="flex flex-wrap items-center gap-2">
              <span>{t(KIND_LABEL[clock.kind])}</span>
              {due ? <span className={`rounded-full px-2 py-0.5 font-medium ${TONE[due.state]}`}>{dueText(due, now)}</span> : <span className="text-slate-600 dark:text-slate-400">{t('targetPaused')}</span>}
            </li>
          );
        })}
        {outcomes.map((event) => {
          const kind = event.details.kind === 'first_reply' || event.details.kind === 'next_reply' || event.details.kind === 'resolution' ? event.details.kind : 'first_reply';
          return (
            <li key={event.id} className="text-slate-600 dark:text-slate-400">
              {t(event.type === 'target_met' ? 'targetMetLine' : 'targetMissedLine', { what: t(KIND_LABEL[kind]) })}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The live hint: the conversation's clocks, put into every cached copy of it. */
export function applyTargets(client: QueryClient, workspaceId: string, conversationId: string, responseTargets: ResponseTargetsState | null) {
  client.setQueryData<Conversation>(['conversation', workspaceId, conversationId], (current) => (current ? { ...current, responseTargets } : current));
  for (const query of client.getQueryCache().findAll({ queryKey: ['conversations', workspaceId] })) {
    const data = query.state.data as { pages: { data: Conversation[] }[] } | undefined;
    if (!data) continue;
    client.setQueryData(query.queryKey, { ...data, pages: data.pages.map((page) => ({ ...page, data: page.data.map((row) => (row.id === conversationId ? { ...row, responseTargets } : row)) })) });
  }
  // Due soonest and Overdue are in due order, which a patch cannot keep: they are asked for again.
  void client.invalidateQueries({ queryKey: ['conversation-due', workspaceId] });
}
