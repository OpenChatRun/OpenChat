/**
 * A workspace's websites: the list, and one website's settings in tabs. Every member sees the list and the code to
 * install; an installation admin also adds websites and changes them, here for their own workspace and on the
 * Workspaces page for any workspace.
 */
import { ApiError, type EmailChannel, type MessengerConnection, type TelegramConnection, type Website, type WhatsAppConnection, type WidgetCredit } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, tNode, type MessageKey } from '../i18n';
import { VISITOR_LANGUAGES } from '../i18n/locales';
import { flowsKey } from './automations-page';

const parseOrigins = (text: string) => text.split(/[\s,]+/).filter(Boolean);
const quiet = 'text-xs text-slate-600 dark:text-slate-400';

function Failure({ error }: { error: unknown }) {
  return error ? <p className="error" role="alert">{errorMessage(error)}</p> : null;
}

// Members and admins read the same websites through different routes, so both lists are refreshed.
const refreshWebsites = (client: QueryClient, workspaceId: string) =>
  Promise.all([client.invalidateQueries({ queryKey: ['admin-websites', workspaceId] }), client.invalidateQueries({ queryKey: ['websites', workspaceId] })]);

/** Always https, except on the developer's own machine: a snippet copied from a page opened over plain HTTP must not load the widget insecurely. */
function widgetOrigin(): string {
  const { hostname, host, protocol } = window.location;
  const local = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]';
  return local ? `${protocol}//${host}` : `https://${host}`;
}

const snippetOf = (website: Website) => `<script src="${widgetOrigin()}/widget/widget.js" data-website-key="${website.websiteKey}" async></script>`;

export function CopyableSnippet({ website }: { website: Website }) {
  // It scrolls sideways, so it takes focus: a keyboard user can then scroll it with the arrow keys.
  return (
    <pre className="overflow-x-auto rounded-md bg-slate-100 p-3 text-xs focus-visible:outline-2 focus-visible:outline-offset-2 dark:bg-slate-800" tabIndex={0}>
      {snippetOf(website)}
    </pre>
  );
}

function CopyCode({ website, primary = false }: { website: Website; primary?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(snippetOf(website));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard here: the code is on the page to be selected by hand.
    }
  };
  return (
    <>
      <button type="button" className={primary ? 'button' : 'button-quiet'} onClick={() => void copy()}>{t(copied ? 'websiteCopied' : 'websiteCopyCode')}</button>
      <span className="sr-only" aria-live="polite">{copied ? t('websiteCopied') : ''}</span>
    </>
  );
}

/** The widget's languages are the dashboard's, each named in itself, as a visitor would look for it. */
const WIDGET_LANGUAGES = VISITOR_LANGUAGES;

/** What a colour input must show when nothing has been chosen. Saved only if someone chooses it. */
const DEFAULT_WIDGET_COLOR = '#0a57f5';

type OpeningHours = NonNullable<Website['settings']['openingHours']>;
type OpeningDay = { on: boolean; open: string; close: string };

/** The browser's list leaves out UTC, and may not know the zone this browser is in. */
const timeZones = (extra: string): string[] => {
  const all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [...new Set(['UTC', Intl.DateTimeFormat().resolvedOptions().timeZone, extra, ...all])].sort();
};
/** 5 January 2026 is a Monday, and the days are kept Monday first. */
const dayName = (index: number) => new Intl.DateTimeFormat(intlLocale(), { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, 0, 5 + index));
/** A time field cannot show 24:00, so the end of the day is 00:00 there. */
const daysOf = (hours: OpeningHours | undefined): OpeningDay[] =>
  Array.from({ length: 7 }, (_, index) => {
    const day = hours?.days[index];
    if (hours) return day ? { on: true, open: day.open, close: day.close === '24:00' ? '00:00' : day.close } : { on: false, open: '09:00', close: '17:00' };
    return { on: index < 5, open: '09:00', close: '17:00' };
  });

function OpeningHoursFields({ zone, setZone, days, setDays }: { zone: string; setZone: (zone: string) => void; days: OpeningDay[]; setDays: (days: OpeningDay[]) => void }) {
  const change = (index: number, patch: Partial<OpeningDay>) => setDays(days.map((day, at) => (at === index ? { ...day, ...patch } : day)));
  return (
    <div className="space-y-3">
      <label className="block text-sm font-medium">
        {t('timeZone')}
        <select className="field mt-1 w-auto font-normal" value={zone} onChange={(e) => setZone(e.target.value)}>
          {timeZones(zone).map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      <ul className="space-y-1">
        {days.map((day, index) => {
          const name = dayName(index);
          return (
            <li key={index} className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex w-36 items-center gap-2">
                <input type="checkbox" checked={day.on} onChange={(e) => change(index, { on: e.target.checked })} />
                {name}
              </label>
              <input className="field w-auto py-1" type="time" required={day.on} disabled={!day.on} value={day.open} aria-label={t('dayOpens', { day: name })} onChange={(e) => change(index, { open: e.target.value })} />
              <span aria-hidden="true">–</span>
              <input className="field w-auto py-1" type="time" required={day.on} disabled={!day.on} value={day.close} aria-label={t('dayCloses', { day: name })} onChange={(e) => change(index, { close: e.target.value })} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type Greeting = NonNullable<Website['settings']['greetings']>[number];
const MAX_GREETINGS = 10;
/** Kept when the words change, so that analytics still counts it as one greeting. A visitor sees new words again. */
const newGreetingId = () => `g${Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => (byte % 36).toString(36)).join('')}`;

/** A website's greetings, in the order the widget tries them (ADR-0032). */
function GreetingsFields({ greetings, setGreetings, flows }: { greetings: Greeting[]; setGreetings: (next: Greeting[]) => void; flows: FlowChoice[] }) {
  const change = (index: number, patch: Partial<Greeting>) => setGreetings(greetings.map((item, at) => (at === index ? { ...item, ...patch } : item)));
  const move = (index: number, by: number) => {
    const next = [...greetings];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    setGreetings(next);
  };
  return (
    <div className="space-y-3">
      <p className={quiet}>{t('greetingsIntro')}</p>
      {greetings.length === 0 && <p className="text-sm">{t('greetingsNone')}</p>}
      <ol className="space-y-3">
        {greetings.map((greeting, index) => {
          const label = t('greetingNumber', { number: String(index + 1) });
          return (
            <li key={greeting.id} className="space-y-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800" aria-label={label}>
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="flex-1 text-sm font-semibold">{label}</h4>
                <button type="button" className="button-quiet" disabled={index === 0} onClick={() => move(index, -1)}>{t('greetingUp')}</button>
                <button type="button" className="button-quiet" disabled={index === greetings.length - 1} onClick={() => move(index, 1)}>{t('greetingDown')}</button>
                <button type="button" className="button-quiet" onClick={() => setGreetings(greetings.filter((_, at) => at !== index))}>{t('greetingRemove')}</button>
              </div>
              <label className="block text-sm font-medium">
                {t('greetingMessage')}
                <textarea dir="auto" className="field mt-1 font-normal" rows={2} required maxLength={300} value={greeting.message} onChange={(e) => change(index, { message: e.target.value })} />
              </label>
              <div className="flex flex-wrap items-end gap-3">
                <label className="block text-sm font-medium">
                  {t('greetingPages')}
                  <select
                    className="field mt-1 w-auto font-normal"
                    value={greeting.pages}
                    onChange={(e) => {
                      const pages = e.target.value as Greeting['pages'];
                      change(index, pages === 'all' ? { pages, path: undefined } : { pages, path: greeting.path ?? '/' });
                    }}
                  >
                    <option value="all">{t('greetingPagesAll')}</option>
                    <option value="prefix">{t('greetingPagesPrefix')}</option>
                    <option value="exact">{t('greetingPagesExact')}</option>
                  </select>
                </label>
                {greeting.pages !== 'all' && (
                  <label className="block text-sm font-medium">
                    {t('greetingPath')}
                    <input className="field mt-1 w-56 font-normal" required maxLength={200} pattern="/[^\s?#]*" placeholder="/pricing" value={greeting.path ?? ''} onChange={(e) => change(index, { path: e.target.value })} />
                  </label>
                )}
                <label className="block text-sm font-medium">
                  {t('greetingDelay')}
                  <input className="field mt-1 w-24 font-normal" type="number" required min={0} max={600} value={greeting.delaySeconds} onChange={(e) => change(index, { delaySeconds: Math.max(0, Math.min(600, Math.round(Number(e.target.value) || 0))) })} />
                </label>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={greeting.onlyWhenOnline === true} onChange={(e) => change(index, { onlyWhenOnline: e.target.checked || undefined })} />
                {t('greetingOnlyOnline')}
              </label>
              <FlowSelect label={t('greetingFlow')} value={greeting.flowId} flows={flows} onChange={(flowId) => change(index, { flowId })} />
            </li>
          );
        })}
      </ol>
      <button
        type="button"
        className="button-quiet"
        disabled={greetings.length >= MAX_GREETINGS}
        onClick={() => setGreetings([...greetings, { id: newGreetingId(), message: '', pages: 'all', delaySeconds: 10 }])}
      >
        {t('greetingAdd')}
      </button>
    </div>
  );
}

/** Roughly what a visitor sees, from what is in the form now. Decoration: the fields beside it say the same. */
function WidgetPreview({ name, color, welcome, credit }: { name: string; color: string; welcome: string; credit: boolean }) {
  return (
    <div aria-hidden="true" className="flex flex-col items-end gap-3">
      <div className="w-full max-w-64 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-lg dark:border-slate-800 dark:bg-slate-900">
        <div className="px-4 py-3 text-sm font-semibold text-white" style={{ background: color }}>{name}</div>
        <div className="min-h-32 space-y-2 p-3">
          {welcome.trim() && <p dir="auto" className="w-fit max-w-[90%] rounded-2xl rounded-ss-sm bg-slate-100 px-3 py-2 text-sm whitespace-pre-wrap break-words dark:bg-slate-800">{welcome.trim()}</p>}
        </div>
        <div className={`mx-3 h-9 rounded-full border border-slate-200 dark:border-slate-800 ${credit ? 'mb-1.5' : 'mb-3'}`} />
        {credit && <p className="mb-2 text-center text-[11px] text-slate-500 dark:text-slate-400">Powered by <span className="font-semibold">OpenChat</span></p>}
      </div>
      <div className="size-12 rounded-full shadow-lg" style={{ background: color }} />
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard here: the value is in the field to be selected by hand.
    }
  };
  return (
    <div className="space-y-1">
      <span className="block text-sm font-medium">{label}</span>
      <div className="flex flex-wrap items-center gap-2">
        <input className="field min-w-0 flex-1 font-mono text-xs" readOnly value={value} aria-label={label} onFocus={(e) => e.target.select()} />
        <button type="button" className="button-quiet" onClick={() => void copy()}>{t(copied ? 'websiteCopied' : 'whatsappCopy')}</button>
      </div>
      <span className="sr-only" aria-live="polite">{copied ? t('websiteCopied') : ''}</span>
    </div>
  );
}

/**
 * The website's WhatsApp number (ADR-0026), saved on its own, apart from the website's form. The keys go to the
 * server, which checks them with Meta, and never come back: a saved key shows as an empty field to replace it.
 */
function WhatsAppSettings({ website, workspaceId }: { website: Website; workspaceId: string }) {
  const client = useQueryClient();
  const key = ['whatsapp', workspaceId, website.id];
  const current = useQuery({ queryKey: key, queryFn: () => api.getWhatsApp(workspaceId, website.id) });
  if (current.isPending) return <p className={quiet}>{t('loading')}</p>;
  if (current.error) return <Failure error={current.error} />;
  return <WhatsAppForm key={current.data?.id ?? 'new'} website={website} workspaceId={workspaceId} connection={current.data} onChange={(next) => client.setQueryData(key, next)} />;
}

function WhatsAppForm({ website, workspaceId, connection, onChange }: { website: Website; workspaceId: string; connection: WhatsAppConnection | null; onChange: (next: WhatsAppConnection | null) => void }) {
  const [phoneNumberId, setPhoneNumberId] = useState(connection?.phoneNumberId ?? '');
  const [businessAccountId, setBusinessAccountId] = useState(connection?.businessAccountId ?? '');
  const [accessToken, setAccessToken] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [enabled, setEnabled] = useState(connection?.enabled ?? true);
  const save = useMutation({
    mutationFn: () =>
      api.saveWhatsApp(workspaceId, website.id, {
        phoneNumberId: phoneNumberId.trim(),
        businessAccountId: businessAccountId.trim(),
        ...(accessToken.trim() ? { accessToken: accessToken.trim() } : {}),
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
        ...(connection ? { enabled } : {}),
      }),
    onSuccess: (next) => {
      // Saved keys are never shown again, so the fields go back to empty.
      setAccessToken('');
      setAppSecret('');
      onChange(next);
    },
  });
  const remove = useMutation({ mutationFn: () => api.deleteWhatsApp(workspaceId, website.id), onSuccess: () => onChange(null) });
  const kept = connection ? t('whatsappSecretKept') : undefined;
  return (
    <div className="space-y-4">
      <p className="text-sm">{t('whatsappIntro')}</p>
      <p className="notice">{t('whatsappPreview')}</p>
      {connection && (
        <p className="text-sm font-medium" role="status">
          {t('whatsappConnectedTo', { number: [connection.verifiedName, connection.displayPhoneNumber].filter(Boolean).join(', ') || connection.phoneNumberId })}
        </p>
      )}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <p className={quiet}>{t('whatsappKeysHelp')}</p>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="block text-sm font-medium">
            {t('whatsappPhoneNumberId')}
            <input className="field mt-1 font-normal" inputMode="numeric" pattern="\d{1,32}" required value={phoneNumberId} onChange={(e) => setPhoneNumberId(e.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t('whatsappBusinessAccountId')}
            <input className="field mt-1 font-normal" inputMode="numeric" pattern="\d{1,32}" required value={businessAccountId} onChange={(e) => setBusinessAccountId(e.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t('whatsappAccessToken')}
            <input className="field mt-1 font-normal" type="password" autoComplete="off" required={!connection} placeholder={kept} value={accessToken} onChange={(e) => setAccessToken(e.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t('whatsappAppSecret')}
            <input className="field mt-1 font-normal" type="password" autoComplete="off" required={!connection} placeholder={kept} value={appSecret} onChange={(e) => setAppSecret(e.target.value)} />
          </label>
        </div>
        {connection && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            {t('whatsappEnabled')}
          </label>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button className="button" disabled={save.isPending}>{t(connection ? 'saveChanges' : 'whatsappConnect')}</button>
          {save.isPending && <p className={quiet} role="status">{t('whatsappChecking')}</p>}
          {save.isSuccess && <p className={quiet} role="status">{t('widgetSaved')}</p>}
          <Failure error={save.error} />
        </div>
      </form>
      {connection && (
        <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <h4 className="font-medium">{t('whatsappWebhookTitle')}</h4>
          <p className={quiet}>{t('whatsappWebhookHelp')}</p>
          <CopyField label={t('whatsappCallbackUrl')} value={connection.webhookUrl} />
          <CopyField label={t('whatsappVerifyToken')} value={connection.verifyToken} />
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button type="button" className="button-quiet" disabled={remove.isPending} onClick={() => window.confirm(t('whatsappDisconnectConfirm')) && remove.mutate()}>
              {t('whatsappDisconnect')}
            </button>
            <Failure error={remove.error} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The website's Facebook Page for Messenger (ADR-0027), saved on its own like WhatsApp's number. The keys go to the
 * server, which checks them with Meta and subscribes the Page, and never come back.
 */
function MessengerSettings({ website, workspaceId }: { website: Website; workspaceId: string }) {
  const client = useQueryClient();
  const key = ['messenger', workspaceId, website.id];
  const current = useQuery({ queryKey: key, queryFn: () => api.getMessenger(workspaceId, website.id) });
  if (current.isPending) return <p className={quiet}>{t('loading')}</p>;
  if (current.error) return <Failure error={current.error} />;
  return <MessengerForm key={current.data?.id ?? 'new'} website={website} workspaceId={workspaceId} connection={current.data} onChange={(next) => client.setQueryData(key, next)} />;
}

function MessengerForm({ website, workspaceId, connection, onChange }: { website: Website; workspaceId: string; connection: MessengerConnection | null; onChange: (next: MessengerConnection | null) => void }) {
  const [pageId, setPageId] = useState(connection?.pageId ?? '');
  const [accessToken, setAccessToken] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [enabled, setEnabled] = useState(connection?.enabled ?? true);
  const save = useMutation({
    mutationFn: () =>
      api.saveMessenger(workspaceId, website.id, {
        pageId: pageId.trim(),
        ...(accessToken.trim() ? { accessToken: accessToken.trim() } : {}),
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
        ...(connection ? { enabled } : {}),
      }),
    onSuccess: (next) => {
      // Saved keys are never shown again, so the fields go back to empty.
      setAccessToken('');
      setAppSecret('');
      onChange(next);
    },
  });
  const remove = useMutation({ mutationFn: () => api.deleteMessenger(workspaceId, website.id), onSuccess: () => onChange(null) });
  const kept = connection ? t('whatsappSecretKept') : undefined;
  return (
    <div className="space-y-4">
      <p className="text-sm">{t('messengerIntro')}</p>
      <p className="notice">{t('messengerPreview')}</p>
      {connection && (
        <p className="text-sm font-medium" role="status">
          {t('messengerConnectedTo', { page: connection.pageName ?? connection.pageId })}
        </p>
      )}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <p className={quiet}>{t('messengerKeysHelp')}</p>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="block text-sm font-medium">
            {t('messengerPageId')}
            <input className="field mt-1 font-normal" inputMode="numeric" pattern="\d{1,32}" required value={pageId} onChange={(e) => setPageId(e.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t('messengerPageToken')}
            <input className="field mt-1 font-normal" type="password" autoComplete="off" required={!connection} placeholder={kept} value={accessToken} onChange={(e) => setAccessToken(e.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t('whatsappAppSecret')}
            <input className="field mt-1 font-normal" type="password" autoComplete="off" required={!connection} placeholder={kept} value={appSecret} onChange={(e) => setAppSecret(e.target.value)} />
          </label>
        </div>
        {connection && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            {t('messengerEnabled')}
          </label>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button className="button" disabled={save.isPending}>{t(connection ? 'saveChanges' : 'whatsappConnect')}</button>
          {save.isPending && <p className={quiet} role="status">{t('whatsappChecking')}</p>}
          {save.isSuccess && <p className={quiet} role="status">{t('widgetSaved')}</p>}
          <Failure error={save.error} />
        </div>
      </form>
      {connection && (
        <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <h4 className="font-medium">{t('whatsappWebhookTitle')}</h4>
          <p className={quiet}>{t('messengerWebhookHelp')}</p>
          <CopyField label={t('whatsappCallbackUrl')} value={connection.webhookUrl} />
          <CopyField label={t('whatsappVerifyToken')} value={connection.verifyToken} />
          <InstagramSettings website={website} workspaceId={workspaceId} connection={connection} onChange={onChange} />
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button type="button" className="button-quiet" disabled={remove.isPending} onClick={() => window.confirm(t('messengerDisconnectConfirm')) && remove.mutate()}>
              {t('whatsappDisconnect')}
            </button>
            <Failure error={remove.error} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The website's Telegram bot (ADR-0036), saved on its own like Messenger's Page. The token goes to the server, which
 * checks it with Telegram and sets the bot's webhook, and never comes back.
 */
function TelegramSettings({ website, workspaceId }: { website: Website; workspaceId: string }) {
  const client = useQueryClient();
  const key = ['telegram', workspaceId, website.id];
  const current = useQuery({ queryKey: key, queryFn: () => api.getTelegram(workspaceId, website.id) });
  if (current.isPending) return <p className={quiet}>{t('loading')}</p>;
  if (current.error) return <Failure error={current.error} />;
  return <TelegramForm key={current.data?.id ?? 'new'} website={website} workspaceId={workspaceId} connection={current.data} onChange={(next) => client.setQueryData(key, next)} />;
}

function TelegramForm({ website, workspaceId, connection, onChange }: { website: Website; workspaceId: string; connection: TelegramConnection | null; onChange: (next: TelegramConnection | null) => void }) {
  const [token, setToken] = useState('');
  const [enabled, setEnabled] = useState(connection?.enabled ?? true);
  const save = useMutation({
    mutationFn: (replaceWebhook: boolean) =>
      api.saveTelegram(workspaceId, website.id, {
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(connection ? { enabled } : {}),
        ...(replaceWebhook ? { replaceWebhook: true } : {}),
      }),
    onSuccess: (next) => {
      // A saved token is never shown again, so the field goes back to empty.
      setToken('');
      onChange(next);
    },
  });
  const remove = useMutation({ mutationFn: () => api.deleteTelegram(workspaceId, website.id), onSuccess: () => onChange(null) });
  // A bot has one webhook. The admin chooses whether to take it from wherever it points now.
  const inUse = save.error instanceof ApiError && save.error.code === 'telegram_webhook_in_use';
  const webhook = connection?.webhook;
  return (
    <div className="space-y-4">
      <p className="text-sm">{t('telegramIntro')}</p>
      {connection && (
        <p className="text-sm font-medium" role="status">
          {t('telegramConnectedTo', { bot: connection.botName ? `${connection.botName} (@${connection.botUsername})` : `@${connection.botUsername}` })}
        </p>
      )}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate(false);
        }}
      >
        <p className={quiet}>{t('telegramKeysHelp')}</p>
        <label className="block text-sm font-medium md:w-1/2">
          {t('telegramToken')}
          <input className="field mt-1 font-normal" type="password" autoComplete="off" required={!connection} placeholder={connection ? t('whatsappSecretKept') : '123456789:AA…'} value={token} onChange={(e) => setToken(e.target.value)} />
        </label>
        {connection && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            {t('telegramEnabled')}
          </label>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button className="button" disabled={save.isPending}>{t(connection ? 'saveChanges' : 'whatsappConnect')}</button>
          {save.isPending && <p className={quiet} role="status">{t('telegramChecking')}</p>}
          {save.isSuccess && <p className={quiet} role="status">{t('widgetSaved')}</p>}
          {!inUse && <Failure error={save.error} />}
        </div>
        {inUse && (
          <div className="notice space-y-2" role="alert">
            <p>{t('telegramInUse')}</p>
            <button type="button" className="button-quiet" disabled={save.isPending} onClick={() => save.mutate(true)}>
              {t('telegramReplace')}
            </button>
          </div>
        )}
      </form>
      {connection && (
        <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <CopyField label={t('telegramLinkLabel')} value={connection.link} />
          {connection.enabled && (
            <p className={quiet} role="status">
              {!webhook
                ? t('telegramWebhookUnknown')
                : !webhook.connected
                  ? t('telegramWebhookMoved')
                  : webhook.lastErrorAt
                    ? t('telegramWebhookError', { time: new Date(webhook.lastErrorAt).toLocaleString(intlLocale()) })
                    : t('telegramWebhookOk')}
              {webhook && webhook.pendingUpdates > 0 ? ` ${t('telegramWebhookPending', { count: String(webhook.pendingUpdates) })}` : ''}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button type="button" className="button-quiet" disabled={remove.isPending} onClick={() => window.confirm(t('telegramDisconnectConfirm')) && remove.mutate()}>
              {t('whatsappDisconnect')}
            </button>
            <Failure error={remove.error} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The website's address for email forwarded from its support address (ADR-0030). It has no keys: turning it on makes an
 * address, which the company forwards its support address to.
 */
function EmailSettings({ website, workspaceId }: { website: Website; workspaceId: string }) {
  const client = useQueryClient();
  const key = ['email-channel', workspaceId, website.id];
  const current = useQuery({ queryKey: key, queryFn: () => api.getEmailChannel(workspaceId, website.id), retry: false });
  if (current.error instanceof ApiError && current.error.code === 'email_channel_unavailable') return <p className="notice">{t('emailUnavailable')}</p>;
  if (current.isPending) return <p className={quiet}>{t('loading')}</p>;
  if (current.error) return <Failure error={current.error} />;
  return <EmailForm key={current.data?.address ?? 'new'} website={website} workspaceId={workspaceId} channel={current.data} onChange={(next) => client.setQueryData(key, next)} />;
}

function EmailForm({ website, workspaceId, channel, onChange }: { website: Website; workspaceId: string; channel: EmailChannel | null; onChange: (next: EmailChannel | null) => void }) {
  const [supportAddress, setSupportAddress] = useState(channel?.supportAddress ?? '');
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const save = useMutation({
    mutationFn: () => api.saveEmailChannel(workspaceId, website.id, { supportAddress: supportAddress.trim() || null, ...(channel ? { enabled } : {}) }),
    onSuccess: onChange,
  });
  const renew = useMutation({ mutationFn: () => api.newEmailChannelAddress(workspaceId, website.id), onSuccess: onChange });
  const remove = useMutation({ mutationFn: () => api.deleteEmailChannel(workspaceId, website.id), onSuccess: () => onChange(null) });
  const when = (iso: string) => new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  return (
    <div className="space-y-4">
      <p className="text-sm">{t('emailIntro')}</p>
      <p className="notice">{t('emailPreview')}</p>
      {channel && (
        <div className="space-y-3">
          <CopyField label={t('emailAddressLabel')} value={channel.address} />
          <p className={quiet} role="status">{channel.lastReceivedAt ? t('emailLastReceived', { time: when(channel.lastReceivedAt) }) : t('emailNoneYet')}</p>
          {channel.gmailConfirmation && (
            <div className="notice space-y-2">
              <p>{t('emailGmailConfirm')}</p>
              <a className="button inline-block" href={channel.gmailConfirmation.url} target="_blank" rel="noopener noreferrer">{t('emailGmailConfirmOpen')}</a>
            </div>
          )}
          <details className="text-sm">
            <summary className="cursor-pointer font-medium">{t('emailStepsTitle')}</summary>
            <ul className="mt-2 list-disc space-y-1 ps-5">
              <li>{t('emailStepsGmail')}</li>
              <li>{t('emailStepsOutlook')}</li>
              <li>{t('emailStepsOther')}</li>
            </ul>
          </details>
        </div>
      )}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <label className="block text-sm font-medium">
          {t('emailSupportAddress')}
          <input className="field mt-1 font-normal" type="email" autoComplete="off" placeholder="support@example.com" value={supportAddress} onChange={(e) => setSupportAddress(e.target.value)} />
          <span className={`mt-1 block font-normal ${quiet}`}>{t('emailSupportHelp')}</span>
        </label>
        {channel && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            {t('emailEnabled')}
          </label>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button className="button" disabled={save.isPending}>{t(channel ? 'saveChanges' : 'emailTurnOn')}</button>
          {save.isSuccess && <p className={quiet} role="status">{t('widgetSaved')}</p>}
          <Failure error={save.error} />
        </div>
      </form>
      {channel && (
        <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <button type="button" className="button-quiet" disabled={renew.isPending} onClick={() => window.confirm(t('emailNewAddressConfirm')) && renew.mutate()}>
            {t('emailNewAddress')}
          </button>
          <button type="button" className="button-quiet" disabled={remove.isPending} onClick={() => window.confirm(t('emailRemoveConfirm')) && remove.mutate()}>
            {t('emailRemove')}
          </button>
          <Failure error={renew.error ?? remove.error} />
        </div>
      )}
    </div>
  );
}

/**
 * Instagram direct messages through the account linked to the Page (ADR-0028). Turning it on asks Meta for the account,
 * with the Page's saved token; the webhook is the Page's own.
 */
function InstagramSettings({ website, workspaceId, connection, onChange }: { website: Website; workspaceId: string; connection: MessengerConnection; onChange: (next: MessengerConnection) => void }) {
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.saveMessenger(workspaceId, website.id, { pageId: connection.pageId, instagram: on }),
    onSuccess: onChange,
  });
  const instagram = connection.instagram;
  const account = instagram ? (instagram.username ? `@${instagram.username}` : instagram.accountId) : '';
  return (
    <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
      <h4 className="font-medium">{t('instagramTitle')}</h4>
      <p className={quiet}>{t('instagramHelp')}</p>
      {instagram && (
        <p className="text-sm font-medium" role="status">
          {t(instagram.enabled ? 'instagramOn' : 'instagramOff', { account })}
        </p>
      )}
      {instagram?.enabled && <p className={quiet}>{t('instagramWebhookHelp')}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={instagram?.enabled ? 'button-quiet' : 'button'} disabled={toggle.isPending} onClick={() => toggle.mutate(!instagram?.enabled)}>
          {t(instagram?.enabled ? 'instagramTurnOff' : 'instagramTurnOn')}
        </button>
        {toggle.isPending && (
          <p className={quiet} role="status">
            {t('whatsappChecking')}
          </p>
        )}
        <Failure error={toggle.error} />
      </div>
    </div>
  );
}

export type WebsiteTab = 'install' | 'appearance' | 'chat' | 'greetings' | 'hours' | 'whatsapp' | 'messenger' | 'telegram' | 'email' | 'details';
const TABS: { tab: WebsiteTab; label: MessageKey }[] = [
  { tab: 'install', label: 'websiteTabInstall' },
  { tab: 'appearance', label: 'websiteTabAppearance' },
  { tab: 'chat', label: 'websiteTabChat' },
  { tab: 'greetings', label: 'greetingsTab' },
  { tab: 'hours', label: 'openingHours' },
  { tab: 'whatsapp', label: 'whatsappTab' },
  { tab: 'messenger', label: 'messengerTab' },
  { tab: 'telegram', label: 'telegramTab' },
  { tab: 'email', label: 'emailTab' },
  { tab: 'details', label: 'websiteTabDetails' },
];

type FlowChoice = { id: string; name: string; enabled: boolean };

/**
 * A chatbot flow to start (ADR-0042 step 2), for a greeting or the welcome. Only supervisors can list flows: anyone
 * else sees the choice already made, by ID, and cannot change it.
 */
function FlowSelect({ label, value, flows, onChange, help }: { label: string; value: string | undefined; flows: FlowChoice[]; onChange: (flowId: string | undefined) => void; help?: string }) {
  if (flows.length === 0 && !value) return null;
  const known = flows.some((flow) => flow.id === value);
  return (
    <label className="block text-sm font-medium">
      {label}
      <select className="field mt-1 font-normal" value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">{t('flowNoneChosen')}</option>
        {flows.map((flow) => <option key={flow.id} value={flow.id}>{flow.enabled ? flow.name : t('flowOffNamed', { name: flow.name })}</option>)}
        {value && !known && <option value={value}>{t('flowGone')}</option>}
      </select>
      {help && <span className={`mt-1 block font-normal ${quiet}`}>{help}</span>}
    </label>
  );
}

/** One website. Everything is one form, saved together, whichever tab is showing. */
function WebsiteEditor({ website, workspaceId, credit, start = 'install', onClose }: { website: Website; workspaceId: string; credit?: WidgetCredit | undefined; start?: WebsiteTab; onClose: () => void }) {
  const client = useQueryClient();
  const initial = website.settings;
  const [tab, setTab] = useState<WebsiteTab>(start);
  const [name, setName] = useState(website.name);
  const [origins, setOrigins] = useState(website.allowedOrigins.join('\n'));
  const [welcomeMessage, setWelcome] = useState(initial.welcomeMessage ?? '');
  const [primaryColor, setColor] = useState(initial.primaryColor ?? DEFAULT_WIDGET_COLOR);
  const [collectEmail, setCollectEmail] = useState(initial.collectEmail ?? 'never');
  const [showAgentNames, setShowNames] = useState(initial.showAgentNames ?? false);
  const [requireTurnstile, setTurnstile] = useState(initial.requireTurnstile ?? false);
  const [askForRating, setAskForRating] = useState(initial.askForRating ?? true);
  const [showVisitors, setShowVisitors] = useState(initial.showVisitors === true);
  // The website's own choice. It is kept, and sent back as it was, while the installation requires the line (ADR-0051).
  const [showCredit, setShowCredit] = useState(initial.hideCredit !== true);
  const creditShown = credit === 'required' || (credit === 'optional' && showCredit);
  const [language, setLanguage] = useState(initial.language ?? 'auto');
  const [hasHours, setHasHours] = useState(initial.openingHours !== undefined);
  const [zone, setZone] = useState(initial.openingHours?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [days, setDays] = useState(() => daysOf(initial.openingHours));
  const [greetings, setGreetings] = useState<Greeting[]>(initial.greetings ?? []);
  const [welcomeFlowId, setWelcomeFlow] = useState(initial.welcomeFlowId);
  const flowList = useQuery({ queryKey: flowsKey(workspaceId), queryFn: () => api.listFlows(workspaceId), retry: false });
  const flows: FlowChoice[] = flowList.data?.data ?? [];
  const openingHours = hasHours ? { timeZone: zone, days: days.map((day) => (day.on ? { open: day.open, close: day.close === '00:00' ? '24:00' : day.close } : null)) } : undefined;
  const save = useMutation({
    mutationFn: () =>
      api.updateWebsite(workspaceId, website.id, {
        name,
        allowedOrigins: parseOrigins(origins),
        settings: { ...initial, ...(primaryColor === DEFAULT_WIDGET_COLOR && !initial.primaryColor ? {} : { primaryColor }), collectEmail, showAgentNames, requireTurnstile, askForRating, showVisitors: showVisitors || undefined, hideCredit: showCredit ? undefined : true, language, openingHours, greetings: greetings.length > 0 ? greetings.map((greeting) => ({ ...greeting, message: greeting.message.trim() })) : undefined, welcomeFlowId, ...(welcomeMessage.trim() ? { welcomeMessage: welcomeMessage.trim() } : { welcomeMessage: undefined }) },
      }),
    onSuccess: () => refreshWebsites(client, workspaceId),
  });
  return (
    <section className="card space-y-4" aria-label={website.name}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="button-quiet" onClick={onClose}><span className="inline-block rtl:-scale-x-100" aria-hidden="true">←</span> {t('websiteAll')}</button>
        <h3 className="min-w-0 flex-1 truncate text-lg font-semibold">{website.name}</h3>
      </div>
      <div role="tablist" aria-label={website.name} className="flex flex-wrap gap-1 border-b border-slate-200 dark:border-slate-800">
        {TABS.map((item) => (
          <button
            key={item.tab}
            type="button"
            role="tab"
            aria-selected={tab === item.tab}
            className={`-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium ${tab === item.tab ? 'border-brand-600 text-brand-700 dark:border-brand-400 dark:text-brand-300' : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'}`}
            onClick={() => { setTab(item.tab); save.reset(); }}
          >
            {t(item.label)}
          </button>
        ))}
      </div>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        {tab === 'install' && (
          <div className="space-y-3">
            <p className="text-sm">{t('websiteInstallStep')}</p>
            <CopyableSnippet website={website} />
            <CopyCode website={website} primary />
            <p className={quiet}>{t('snippetHelp')}</p>
          </div>
        )}
        {tab === 'appearance' && (
          <div className="grid gap-6 md:grid-cols-[1fr_16rem]">
            <div className="space-y-4">
              <label className="block text-sm font-medium">
                {t('colour')}
                <input className="field mt-1 block h-10 w-20 p-1" type="color" value={primaryColor} onChange={(e) => setColor(e.target.value)} />
              </label>
              <label className="block text-sm font-medium">
                {t('welcomeMessage')}
                <textarea dir="auto" className="field mt-1 font-normal" rows={3} maxLength={500} value={welcomeMessage} onChange={(e) => setWelcome(e.target.value)} />
              </label>
              <FlowSelect label={t('welcomeFlow')} value={welcomeFlowId} flows={flows} onChange={setWelcomeFlow} help={t('welcomeFlowHelp')} />
              <label className="block text-sm font-medium">
                {t('widgetLanguage')}
                <select className="field mt-1 font-normal" value={language} onChange={(e) => setLanguage(e.target.value as typeof language)} aria-describedby={`${website.id}-language-help`}>
                  <option value="auto">{t('widgetLanguageAuto')}</option>
                  {WIDGET_LANGUAGES.map(([code, label]) => <option key={code} value={code} lang={code}>{label}</option>)}
                </select>
              </label>
              <p id={`${website.id}-language-help`} className={`-mt-3 ${quiet}`}>{tNode('widgetLanguageHint', { attribute: <code>data-locale</code> })}</p>
              {(credit === 'optional' || credit === 'required') && (
                <>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={creditShown} disabled={credit === 'required'} onChange={(e) => setShowCredit(e.target.checked)} aria-describedby={`${website.id}-credit-help`} />
                    {t('showCredit')}
                  </label>
                  <p id={`${website.id}-credit-help`} className={`-mt-3 ${quiet}`}>{t('showCreditHint')}{credit === 'required' ? ` ${t('creditRequired')}` : ''}</p>
                </>
              )}
            </div>
            <WidgetPreview name={name} color={primaryColor} welcome={welcomeMessage} credit={creditShown} />
          </div>
        )}
        {tab === 'chat' && (
          <div className="space-y-4">
            <label className="block text-sm font-medium">
              {t('askEmail')}
              <select className="field mt-1 w-auto font-normal" value={collectEmail} onChange={(e) => setCollectEmail(e.target.value as typeof collectEmail)}>
                <option value="never">{t('askNever')}</option>
                <option value="optional">{t('askOptional')}</option>
                <option value="required">{t('askRequired')}</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={showAgentNames} onChange={(e) => setShowNames(e.target.checked)} />
              {t('showAgentNames')}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={askForRating} onChange={(e) => setAskForRating(e.target.checked)} />
              {t('askForRating')}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={requireTurnstile} onChange={(e) => setTurnstile(e.target.checked)} />
              {t('turnstile')}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={showVisitors} onChange={(e) => setShowVisitors(e.target.checked)} aria-describedby={`${website.id}-visitors-help`} />
              {t('showVisitors')}
            </label>
            <p id={`${website.id}-visitors-help`} className={`-mt-2 ${quiet}`}>{t('showVisitorsHint')}</p>
          </div>
        )}
        {tab === 'greetings' && <GreetingsFields greetings={greetings} setGreetings={setGreetings} flows={flows} />}
        {tab === 'hours' && (
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={hasHours} onChange={(e) => setHasHours(e.target.checked)} />
              {t('openingHoursSet')}
            </label>
            {hasHours && <OpeningHoursFields zone={zone} setZone={setZone} days={days} setDays={setDays} />}
            <p className={quiet}>{t('openingHoursHint')}</p>
          </div>
        )}
        {tab === 'details' && (
          <div className="space-y-4">
            <label className="block text-sm font-medium">
              {t('name')}
              <input className="field mt-1 font-normal" value={name} required maxLength={100} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="block text-sm font-medium">
              {t('allowedOrigins')}
              <textarea dir="auto" className="field mt-1 font-normal" rows={3} value={origins} onChange={(e) => setOrigins(e.target.value)} />
            </label>
          </div>
        )}
        {tab !== 'install' && tab !== 'whatsapp' && tab !== 'messenger' && tab !== 'telegram' && tab !== 'email' && (
          <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            <button className="button" disabled={save.isPending}>{t('saveChanges')}</button>
            {save.isSuccess && <p className="text-sm text-slate-600 dark:text-slate-400" role="status">{t('widgetSaved')}</p>}
            <Failure error={save.error} />
          </div>
        )}
      </form>
      {tab === 'whatsapp' && <WhatsAppSettings website={website} workspaceId={workspaceId} />}
      {tab === 'messenger' && <MessengerSettings website={website} workspaceId={workspaceId} />}
      {tab === 'telegram' && <TelegramSettings website={website} workspaceId={workspaceId} />}
      {tab === 'email' && <EmailSettings website={website} workspaceId={workspaceId} />}
    </section>
  );
}

function AddWebsite({ workspaceId, onDone }: { workspaceId: string; onDone: (id: string | null) => void }) {
  const client = useQueryClient();
  const [name, setName] = useState('');
  const [origins, setOrigins] = useState('');
  const create = useMutation({
    mutationFn: () => api.createWebsite(workspaceId, { name, allowedOrigins: parseOrigins(origins) }),
    onSuccess: async (website) => {
      await refreshWebsites(client, workspaceId);
      onDone(website.id);
    },
  });
  return (
    <form
      className="card space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        create.mutate();
      }}
    >
      <h3 className="font-medium">{t('addWebsiteTitle')}</h3>
      <label className="block text-sm font-medium">
        {t('name')}
        <input className="field mt-1 font-normal" autoFocus value={name} required maxLength={100} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="block text-sm font-medium">
        {t('allowedOrigins')}
        <textarea dir="auto" className="field mt-1 font-normal" rows={2} placeholder="https://www.example.com" value={origins} onChange={(e) => setOrigins(e.target.value)} />
      </label>
      <Failure error={create.error} />
      <div className="flex flex-wrap gap-2">
        <button className="button" disabled={create.isPending}>{t('addWebsite')}</button>
        <button type="button" className="button-quiet" onClick={() => onDone(null)}>{t('cancel')}</button>
      </div>
    </form>
  );
}

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/**
 * `canEdit` is for installation admins: they read through the admin route, which needs no membership, and can add
 * and change. Everyone else reads their own workspace's websites and copies the code.
 */
/** `start` opens the first website on that tab, or the form for a first website: the setup checklist leads here. */
export function WebsitesManager({ workspaceId, canEdit, start }: { workspaceId: string; canEdit: boolean; start?: WebsiteTab | undefined }) {
  const websites = useQuery({
    queryKey: [canEdit ? 'admin-websites' : 'websites', workspaceId],
    queryFn: () => (canEdit ? api.listAdminWebsites(workspaceId) : api.listWebsites(workspaceId)),
  });
  const [open, setOpen] = useState<string | null>(null);
  const [started, setStarted] = useState(start);
  const [adding, setAdding] = useState(false);
  const list = websites.data?.data ?? [];
  const current = canEdit ? (list.find((website) => website.id === open) ?? (started ? list[0] : undefined)) : undefined;
  if (current) return <WebsiteEditor key={current.id} website={current} workspaceId={workspaceId} credit={websites.data?.widgetCredit} {...(started ? { start: started } : {})} onClose={() => { setOpen(null); setStarted(undefined); }} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-48 flex-1 text-sm text-slate-600 dark:text-slate-400">{t(canEdit ? 'websitesIntroAdmin' : 'websitesIntro')}</p>
        {canEdit && !adding && <button type="button" className="button ms-auto" onClick={() => setAdding(true)}>{t('addWebsite')}</button>}
      </div>
      <Failure error={websites.error} />
      {adding && <AddWebsite workspaceId={workspaceId} onDone={(id) => { setAdding(false); if (id) setOpen(id); }} />}
      {websites.data && list.length === 0 && !adding && <p className="card text-sm text-slate-600 dark:text-slate-400">{t(canEdit ? 'noWebsites' : 'noWebsitesMember')}</p>}
      <ul className="space-y-3">
        {list.map((website) => (
          <li key={website.id} className="card space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-xl text-base font-semibold text-white" style={{ background: website.settings.primaryColor ?? DEFAULT_WIDGET_COLOR }}>
                {website.name.trim().charAt(0).toUpperCase()}
              </span>
              <div className="min-w-40 flex-1">
                <h3 className="font-medium break-words">{website.name}</h3>
                <p className={`${quiet} break-words`}>{website.allowedOrigins.length > 0 ? website.allowedOrigins.map(hostOf).join(', ') : t('websiteNoOrigins')}</p>
              </div>
              <CopyCode website={website} />
              {canEdit && <button type="button" className="button-quiet" aria-label={t('websiteSettingsFor', { name: website.name })} onClick={() => setOpen(website.id)}>{t('sectionSettings')}</button>}
            </div>
            {!canEdit && <CopyableSnippet website={website} />}
          </li>
        ))}
      </ul>
    </div>
  );
}

export type ChannelName = 'whatsapp' | 'messenger' | 'telegram' | 'emailChannel';
/** The same reads as the forms below them make, so that saving a form changes the line above it. */
const CHANNELS = {
  whatsapp: { key: 'whatsapp', read: api.getWhatsApp, Form: WhatsAppSettings },
  messenger: { key: 'messenger', read: api.getMessenger, Form: MessengerSettings },
  telegram: { key: 'telegram', read: api.getTelegram, Form: TelegramSettings },
  emailChannel: { key: 'email-channel', read: api.getEmailChannel, Form: EmailSettings },
} as const;

function ChannelWebsite({ website, workspaceId, channel, only }: { website: Website; workspaceId: string; channel: ChannelName; only: boolean }) {
  const { key, read, Form } = CHANNELS[channel];
  const current = useQuery<{ enabled?: boolean } | null>({ queryKey: [key, workspaceId, website.id], queryFn: () => read(workspaceId, website.id), retry: false });
  const [open, setOpen] = useState(only);
  const id = `${channel}-${website.id}`;
  return (
    <li className="card space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-40 flex-1">
          <h2 className="font-medium break-words">{website.name}</h2>
          {current.isSuccess && <p className={quiet}>{t(current.data === null ? 'channelNotConnected' : current.data.enabled === false ? 'channelOff' : 'channelConnected')}</p>}
        </div>
        {!only && (
          <button type="button" className="button-quiet" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={t('websiteSettingsFor', { name: website.name })} onClick={() => setOpen(!open)}>
            {t('sectionSettings')}
          </button>
        )}
      </div>
      {open && <div id={id}><Form website={website} workspaceId={workspaceId} /></div>}
    </li>
  );
}

/** One channel across the workspace's websites. The same settings are in each website's own tabs. For installation admins. */
export function ChannelPage({ workspaceId, channel }: { workspaceId: string; channel: ChannelName }) {
  const websites = useQuery({ queryKey: ['admin-websites', workspaceId], queryFn: () => api.listAdminWebsites(workspaceId) });
  const list = websites.data?.data ?? [];
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('channelHelp')}</p>
      <Failure error={websites.error} />
      {websites.data && list.length === 0 && <p className="card text-sm">{t('noWebsites')}</p>}
      <ul className="space-y-3">
        {list.map((website) => <ChannelWebsite key={website.id} website={website} workspaceId={workspaceId} channel={channel} only={list.length === 1} />)}
      </ul>
    </div>
  );
}
