/**
 * A workspace's webhooks (ADR-0033 step 2), for supervisors, in Settings beside API keys. The signing secret is
 * shown once, when it is made or rolled. Each endpoint shows its last attempts, and can send one again.
 */
import type { Me, Webhook, WebhookAttempt, WebhookInput } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, type MessageKey } from '../i18n';

type Membership = Me['memberships'][number];
type Event = WebhookInput['events'][number];
const EVENTS: [Event, MessageKey][] = [
  ['conversation.created', 'webhookEventConversationCreated'],
  ['conversation.updated', 'webhookEventConversationUpdated'],
  ['message.created', 'webhookEventMessageCreated'],
  ['contact.merged', 'webhookEventContactMerged'],
  ['conversation.target_missed', 'webhookEventTargetMissed'],
];
const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });

interface Draft {
  url: string;
  events: Event[];
  websiteIds: string[] | null;
  includeNotes: boolean;
  enabled: boolean;
}
const EMPTY: Draft = { url: '', events: ['conversation.created', 'message.created'], websiteIds: null, includeNotes: false, enabled: true };

/** The secret, once, with Copy. */
function Secret({ text, value, onDone }: { text: string; value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="notice space-y-2" role="status">
      <p className="text-sm">{text}</p>
      <code className="block rounded bg-slate-100 p-2 font-mono text-xs break-all dark:bg-neutral-900">{value}</code>
      <div className="flex gap-2">
        <button type="button" className="button" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>{copied ? t('apiKeyCopied') : t('apiKeyCopy')}</button>
        <button type="button" className="button-quiet" onClick={onDone}>{t('apiKeyDone')}</button>
      </div>
    </div>
  );
}

function WebhookForm({ workspaceId, initial, editing, busy, onSave, onCancel }: { workspaceId: string; initial: Draft; editing: boolean; busy: boolean; onSave: (draft: Draft) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(initial);
  const websites = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId) });
  const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...list, item] : list.filter((x) => x !== item));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft.url.trim() && draft.events.length > 0) onSave(draft);
  };
  return (
    <form className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800" onSubmit={submit}>
      <label className="block text-sm">{t('webhookUrl')}
        <input className="field mt-1 block w-full" type="url" maxLength={2000} required value={draft.url} placeholder="https://" onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
      </label>
      <fieldset className="space-y-1">
        <legend className="text-sm">{t('webhookEvents')}</legend>
        {EVENTS.map(([event, label]) => (
          <label key={event} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={draft.events.includes(event)} onChange={(e) => setDraft({ ...draft, events: toggle(draft.events, event, e.target.checked) })} />
            {t(label)} <span className="font-mono text-xs text-slate-500">{event}</span>
          </label>
        ))}
        {draft.events.length === 0 && <p className="error text-xs">{t('webhookChooseEvent')}</p>}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.includeNotes} disabled={!draft.events.includes('message.created')} onChange={(e) => setDraft({ ...draft, includeNotes: e.target.checked })} />
          {t('webhookIncludeNotes')}
        </label>
      </fieldset>
      <fieldset className="space-y-1">
        <legend className="text-sm">{t('webhookWebsites')}</legend>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.websiteIds === null} onChange={(e) => setDraft({ ...draft, websiteIds: e.target.checked ? null : [] })} />
          {t('webhookAllWebsites')}
        </label>
        {draft.websiteIds !== null &&
          (websites.data?.data ?? []).map((site) => (
            <label key={site.id} className="ms-6 flex items-center gap-2 text-sm">
              <input type="checkbox" checked={draft.websiteIds?.includes(site.id) ?? false} onChange={(e) => setDraft({ ...draft, websiteIds: toggle(draft.websiteIds ?? [], site.id, e.target.checked) })} />
              {site.name}
            </label>
          ))}
      </fieldset>
      {editing && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
          {t('webhookSendEvents')}
        </label>
      )}
      <div className="flex gap-2">
        <button className="button" disabled={busy || !draft.url.trim() || draft.events.length === 0 || (draft.websiteIds !== null && draft.websiteIds.length === 0)}>{t('webhookSave')}</button>
        <button type="button" className="button-quiet" onClick={onCancel}>{t('webhookCancel')}</button>
      </div>
    </form>
  );
}

function outcome(attempt: WebhookAttempt): string {
  const code = String(attempt.statusCode ?? '');
  if (attempt.error === 'timeout') return t('webhookErrorTimeout');
  if (attempt.error === 'network') return t('webhookErrorNetwork');
  if (attempt.error === 'redirect') return t('webhookErrorRedirect', { code });
  if (attempt.error === 'http') return t('webhookErrorHttp', { code });
  return t('webhookOk', { code });
}

function Attempts({ workspaceId, webhook }: { workspaceId: string; webhook: Webhook }) {
  const attempts = useQuery({ queryKey: ['webhook-attempts', webhook.id], queryFn: () => api.listWebhookAttempts(workspaceId, webhook.id), refetchInterval: 5000 });
  const [resent, setResent] = useState<string | null>(null);
  const resend = useMutation({ mutationFn: (attemptId: string) => api.resendWebhookAttempt(workspaceId, webhook.id, attemptId), onSuccess: (_, id) => setResent(id) });
  if (attempts.error) return <p className="error" role="alert">{errorMessage(attempts.error)}</p>;
  const rows = attempts.data?.data ?? [];
  return (
    <div className="space-y-1" aria-label={t('webhookAttempts')} role="region">
      <h4 className="text-sm font-medium">{t('webhookAttempts')}</h4>
      {resend.error ? <p className="error" role="alert">{errorMessage(resend.error)}</p> : null}
      {attempts.data && rows.length === 0 && <p className={quiet}>{t('webhookAttemptsNone')}</p>}
      <ul className="divide-y divide-slate-100 text-xs dark:divide-neutral-900">
        {rows.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1">
            <time dateTime={a.createdAt} className="text-slate-600 dark:text-slate-400">{when(a.createdAt)}</time>
            <span className="font-mono">{a.eventType}</span>
            <span>{t('webhookAttemptNumber', { n: String(a.attempt) })}</span>
            <span className={a.error ? 'text-red-700 dark:text-red-400' : 'text-green-700 dark:text-green-400'}>{outcome(a)}</span>
            <span className="text-slate-500">{a.durationMs} ms</span>
            {a.canResend && (resent === a.id ? <span>{t('webhookResent')}</span> : <button type="button" className="button-quiet ms-auto" disabled={resend.isPending} onClick={() => resend.mutate(a.id)}>{t('webhookResend')}</button>)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function WebhookRow({ workspaceId, webhook }: { workspaceId: string; webhook: Webhook }) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['webhooks', workspaceId] });
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [tested, setTested] = useState(false);
  const save = useMutation({ mutationFn: (draft: Draft) => api.updateWebhook(workspaceId, webhook.id, draft), onSuccess: () => { setEditing(false); void refresh(); } });
  const remove = useMutation({ mutationFn: () => api.deleteWebhook(workspaceId, webhook.id), onSettled: refresh });
  const ping = useMutation({ mutationFn: () => api.pingWebhook(workspaceId, webhook.id), onSuccess: () => { setTested(true); setOpen(true); } });
  const roll = useMutation({ mutationFn: () => api.rollWebhookSecret(workspaceId, webhook.id), onSettled: refresh });
  const error = save.error ?? remove.error ?? ping.error ?? roll.error;
  const status = !webhook.enabled
    ? webhook.disabledAt ? t('webhookDisabledFailing', { date: when(webhook.disabledAt) }) : t('webhookOff')
    : webhook.failingSince ? t('webhookFailingSince', { date: when(webhook.failingSince) }) : t('webhookOn');
  return (
    <li className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="min-w-48 flex-1">
          <div className="text-sm font-medium break-all">{webhook.url}</div>
          <div className={quiet}>
            {[status, webhook.events.map((e) => t(EVENTS.find(([event]) => event === e)![1])).join(', '), webhook.includeNotes ? t('webhookIncludeNotes') : null].filter(Boolean).join(' · ')}
          </div>
        </div>
        <button type="button" className="button-quiet" onClick={() => setEditing(!editing)}>{t('webhookEdit')}</button>
        <button type="button" className="button-quiet" disabled={!webhook.enabled || ping.isPending} onClick={() => ping.mutate()}>{t('webhookTest')}</button>
        <button type="button" className="button-quiet" aria-expanded={open} onClick={() => setOpen(!open)}>{t('webhookAttempts')}</button>
        <button type="button" className="button-quiet" disabled={roll.isPending} onClick={() => window.confirm(t('webhookRollConfirm')) && roll.mutate()}>{t('webhookRoll')}</button>
        <button type="button" className="button-quiet" aria-label={t('deleteNamed', { name: webhook.url })} disabled={remove.isPending} onClick={() => window.confirm(t('webhookDeleteConfirm', { url: webhook.url })) && remove.mutate()}>{t('delete')}</button>
      </div>
      {error ? <p className="error" role="alert">{errorMessage(error)}</p> : null}
      {tested && <p className="notice" role="status">{t('webhookTestSent')}</p>}
      {roll.data && <Secret text={t('webhookRolled', { date: when(roll.data.previousSecretUntil) })} value={roll.data.secret} onDone={() => roll.reset()} />}
      {editing && <WebhookForm workspaceId={workspaceId} editing initial={{ url: webhook.url, events: webhook.events, websiteIds: webhook.websiteIds, includeNotes: webhook.includeNotes, enabled: webhook.enabled }} busy={save.isPending} onSave={(draft) => save.mutate(draft)} onCancel={() => setEditing(false)} />}
      {open && <Attempts workspaceId={workspaceId} webhook={webhook} />}
    </li>
  );
}

export function WebhooksSetting({ membership }: { membership: Membership }) {
  const client = useQueryClient();
  const workspaceId = membership.workspace.id;
  const webhooks = useQuery({ queryKey: ['webhooks', workspaceId], queryFn: () => api.listWebhooks(workspaceId), enabled: membership.role === 'supervisor' });
  const [adding, setAdding] = useState(false);
  const create = useMutation({
    mutationFn: (draft: Draft) => api.createWebhook(workspaceId, { url: draft.url.trim(), events: draft.events, websiteIds: draft.websiteIds, includeNotes: draft.includeNotes }),
    onSuccess: () => { setAdding(false); void client.invalidateQueries({ queryKey: ['webhooks', workspaceId] }); },
  });
  if (membership.role !== 'supervisor' || (webhooks.data && !webhooks.data.available)) return null;
  return (
    <section className="card space-y-3" aria-label={t('webhooks')}>
      <h2 className="font-medium">{t('webhooks')}</h2>
      <p className={quiet}>{t('webhooksHelp', { workspace: membership.workspace.name })}</p>
      {create.data && <Secret text={t('webhookSecretOnce')} value={create.data.secret} onDone={() => create.reset()} />}
      {create.error ? <p className="error" role="alert">{errorMessage(create.error)}</p> : null}
      {adding ? (
        <WebhookForm workspaceId={workspaceId} editing={false} initial={EMPTY} busy={create.isPending} onSave={(draft) => create.mutate(draft)} onCancel={() => setAdding(false)} />
      ) : (
        <button type="button" className="button" onClick={() => { setAdding(true); create.reset(); }}>{t('webhookAdd')}</button>
      )}
      {webhooks.error ? <p className="error" role="alert">{errorMessage(webhooks.error)}</p> : null}
      {webhooks.data && (webhooks.data.data.length === 0 ? <p className={quiet}>{t('webhooksNone')}</p> : <ul className="divide-y divide-slate-200 dark:divide-neutral-800">{webhooks.data.data.map((w) => <WebhookRow key={w.id} workspaceId={workspaceId} webhook={w} />)}</ul>)}
    </section>
  );
}
