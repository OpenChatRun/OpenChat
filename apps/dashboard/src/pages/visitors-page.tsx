import type { SiteVisitor, SiteVisitorWritten } from '@openchat/api-client';
import { createRealtime } from '@openchat/api-client/realtime';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, tn } from '../i18n';
import { navigate } from '../routes';
import { applyChange, dropLeft, groupTabs, type Row, type Sites } from './visitors-list';

/** The list asks each website for changes for two minutes, so it is read again well within that. */
const REFRESH_MS = 60_000;

function since(iso: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
  return minutes < 1 ? t('visitorsJustNow') : minutes < 60 ? tn('visitorsMinutes', minutes) : tn('visitorsHours', Math.floor(minutes / 60));
}

/** Up to SITE_VISITOR_LIMITS.inviteChars. */
const WRITE_MAX = 1000;

/**
 * A member's message to a visitor on the site (ADR-0032 part 3). It goes to their tab, and is stored only if they
 * answer, when the conversation starts with it and is assigned to its writer.
 */
function WriteToVisitor({ workspaceId, websiteId, tabId, onClose }: { workspaceId: string; websiteId: string; tabId: string; onClose: () => void }) {
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SiteVisitorWritten['status'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = `write-${tabId}`;
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const written = await api.writeToSiteVisitor(workspaceId, websiteId, tabId, content.trim());
      setResult(written.status);
      if (written.status === 'sent') setContent('');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-2 px-4 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (content.trim()) void send();
      }}
    >
      <label htmlFor={id} className="sr-only">{t('visitorsWriteLabel')}</label>
      <textarea dir="auto" id={id} className="field min-h-20" autoFocus maxLength={WRITE_MAX} placeholder={t('visitorsWriteLabel')} value={content} onChange={(event) => setContent(event.target.value)} aria-describedby={`${id}-help`} />
      <p id={`${id}-help`} className="text-xs text-slate-600 dark:text-slate-400">{t('visitorsWriteHint')}</p>
      {result && (
        <p className={result === 'sent' ? 'text-sm' : 'error'} role="status">
          {t(result === 'sent' ? 'visitorsSent' : result === 'gone' ? 'visitorsGone' : 'visitorsCannotWrite')}
        </p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" className="button" disabled={busy || !content.trim()}>{t('visitorsSend')}</button>
        <button type="button" className="button-quiet" onClick={onClose}>{t('cancel')}</button>
      </div>
    </form>
  );
}

/**
 * Who has the workspace's websites open now (ADR-0032 part 2), for those that turned it on. Nothing here is stored:
 * the list comes from each website's object, and changes from this page's own socket to the workspace.
 */
export function VisitorsPage({ workspaceId }: { workspaceId: string }) {
  const list = useQuery({ queryKey: ['site-visitors', workspaceId], queryFn: () => api.listSiteVisitors(workspaceId), refetchInterval: REFRESH_MS });
  const [sites, setSites] = useState<Sites>([]);
  const [now, setNow] = useState(() => Date.now());
  /** The row whose message is being written, by website and tab. */
  const [writing, setWriting] = useState<string | null>(null);
  const refetch = useRef(list.refetch);
  refetch.current = list.refetch;

  useEffect(() => {
    if (list.data) setSites(list.data.websites);
  }, [list.data]);

  useEffect(() => {
    const tick = setInterval(() => {
      setNow(Date.now());
      setSites((current) => dropLeft(current, Date.now()));
    }, 5000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    let nameTimer: ReturnType<typeof setTimeout> | undefined;
    const connection = createRealtime(
      { getTicket: () => api.createRealtimeTicket(workspaceId), openSocket: (url) => new WebSocket(url) as never },
      {
        onStatus: () => undefined,
        onConnected: () => {
          connection.send('site_visitors.watch', {});
          void refetch.current();
        },
        onRevoked: () => undefined,
        onFrame: (frame) => {
          if (!frame.type.startsWith('site_visitor.')) return;
          setSites((current) => applyChange(current, frame, Date.now()));
          // A name comes only from the list, so read it again for someone who has a conversation.
          const visitor = frame.data.visitor as SiteVisitor | undefined;
          if (visitor?.conversationId && nameTimer === undefined) nameTimer = setTimeout(() => {
            nameTimer = undefined;
            void refetch.current();
          }, 1000);
        },
      },
    );
    connection.start();
    const watch = setInterval(() => connection.send('site_visitors.watch', {}), REFRESH_MS);
    return () => {
      clearInterval(watch);
      clearTimeout(nameTimer);
      connection.stop();
    };
  }, [workspaceId]);

  const names = useMemo(() => {
    const make = <T,>(build: () => T) => {
      try {
        return build();
      } catch {
        return null;
      }
    };
    return { country: make(() => new Intl.DisplayNames([intlLocale()], { type: 'region' })), language: make(() => new Intl.DisplayNames([intlLocale()], { type: 'language' })) };
  }, []);
  const label = (display: Intl.DisplayNames | null, code: string) => {
    try {
      return display?.of(code) ?? code;
    } catch {
      return code;
    }
  };

  const quiet = 'text-xs text-slate-600 dark:text-slate-400';
  return (
    <section className="space-y-4" aria-label={t('sectionVisitors')}>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('visitorsIntro')}</p>
      {list.error && <p className="error" role="alert">{errorMessage(list.error)}</p>}
      {list.isPending && <p className="text-sm" role="status">{t('loading')}</p>}
      {list.data && !list.data.available && <p className="card text-center text-sm text-slate-600 dark:text-slate-400">{t('visitorsUnavailable')}</p>}
      {list.data?.available && sites.length === 0 && (
        <p className="card text-center text-sm text-slate-600 dark:text-slate-400">
          {t('visitorsNoWebsite')}{' '}
          <button type="button" className="link" onClick={() => navigate({ section: 'websites', adminPage: null, conversationId: null })}>{t('sectionWebsites')}</button>
        </p>
      )}
      {sites.map((site) => {
        const groups = groupTabs(site.visitors as Row[]);
        return (
          <div key={site.websiteId} className="space-y-2">
            <h2 className="text-sm font-semibold">
              {site.name} <span className={`font-normal ${quiet}`} aria-live="polite">{tn('visitorsNow', site.total)}</span>
            </h2>
            {groups.length === 0 ? (
              <p className="card text-center text-sm text-slate-600 dark:text-slate-400">{t('visitorsNobody')}</p>
            ) : (
              <ul className="card divide-y divide-slate-200 p-0 dark:divide-slate-800">
                {groups.map(({ key, tabs }) => {
                  const tab = tabs[0]!;
                  const gone = tabs.every((row) => row.leaving !== undefined);
                  const name = tab.contactName ?? (tab.conversationId ? t('visitor') : null);
                  const details = [
                    tab.country ? label(names.country, tab.country) : null,
                    tab.language ? label(names.language, tab.language) : null,
                    t(tab.mobile ? 'visitorsPhone' : 'visitorsComputer'),
                    tab.referrer ? t('visitorsFrom', { host: tab.referrer }) : null,
                  ].filter(Boolean);
                  const body = (
                    <>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          <span className="font-mono">{tab.page}</span>
                          {tabs.length > 1 && <span className={`ms-2 font-normal ${quiet}`}>{tn('visitorsTabs', tabs.length)}</span>}
                        </span>
                        <span className={`block truncate ${quiet}`}>{[name, ...details].filter(Boolean).join(' · ')}</span>
                      </span>
                      <span className={`shrink-0 text-end tabular-nums ${quiet}`}>
                        <span className="block">{t('visitorsOnSite', { time: since(tab.onSiteSince, now) })}</span>
                        <span className="block">{gone ? t('visitorsLeft') : tn('visitorsPages', tab.pages)}</span>
                      </span>
                    </>
                  );
                  // Someone with a conversation is answered there. Anyone else can be written to (ADR-0032 part 3).
                  const rowKey = `${site.websiteId}/${tab.id}`;
                  const canWrite = !tab.conversationId && tab.canWrite === true && !gone;
                  return (
                    <li key={key} className={gone ? 'opacity-50' : undefined}>
                      {tab.conversationId ? (
                        <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-start hover:bg-slate-50 dark:hover:bg-neutral-900" onClick={() => navigate({ section: 'inbox', adminPage: null, conversationId: tab.conversationId })}>
                          {body}
                        </button>
                      ) : (
                        <div className="flex items-center gap-3 px-4 py-3">
                          {body}
                          {canWrite && writing !== rowKey && (
                            <button type="button" className="button-quiet shrink-0" onClick={() => setWriting(rowKey)}>{t('visitorsWrite')}</button>
                          )}
                        </div>
                      )}
                      {writing === rowKey && <WriteToVisitor workspaceId={workspaceId} websiteId={site.websiteId} tabId={tab.id} onClose={() => setWriting(null)} />}
                    </li>
                  );
                })}
              </ul>
            )}
            {site.total > site.visitors.length && <p className={quiet}>{t('visitorsMore', { shown: String(site.visitors.length), total: String(site.total) })}</p>}
          </div>
        );
      })}
    </section>
  );
}
