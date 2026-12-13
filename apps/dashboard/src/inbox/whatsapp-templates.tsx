/**
 * WhatsApp message templates (ADR-0034): the website's templates, as Meta approved them, with the variables to fill
 * in and the message as the customer will see it. Templates are made in WhatsApp Manager, not here. Those OpenChat
 * cannot send are listed apart, each with the reason.
 */
import type { Message, WhatsAppTemplate } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, type MessageKey } from '../i18n';

export const whatsappTemplatesKey = (workspaceId: string, websiteId: string) => ['whatsapp-templates', workspaceId, websiteId] as const;

const REASON: Record<NonNullable<WhatsAppTemplate['reason']>, MessageKey> = {
  not_approved: 'templateNotApproved',
  category: 'templateNotUtility',
  media_header: 'templateMediaHeader',
  link_variable: 'templateLinkVariable',
  button: 'templateButton',
  other: 'templateOther',
};

/** The text with each variable replaced by what was typed, or left as `{{name}}` until it is. */
export function fillTemplate(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => (values[name]?.trim() ? values[name]!.trim() : whole));
}

export function WhatsAppTemplates(props: { workspaceId: string; websiteId: string; conversationId: string; contactName: string | null; onSent: (message: Message) => void; onClose: () => void }) {
  const { workspaceId, websiteId } = props;
  const client = useQueryClient();
  const key = whatsappTemplatesKey(workspaceId, websiteId);
  const templates = useQuery({ queryKey: key, queryFn: () => api.listWhatsAppTemplates(workspaceId, websiteId), staleTime: 60_000 });
  const refresh = useMutation({ mutationFn: () => api.listWhatsAppTemplates(workspaceId, websiteId, true), onSuccess: (data) => client.setQueryData(key, data) });
  const [chosen, setChosen] = useState<string | null>(null);
  const [header, setHeader] = useState<Record<string, string>>({});
  const [body, setBody] = useState<Record<string, string>>({});
  const all = templates.data?.templates ?? [];
  const offered = all.filter((template) => template.offered);
  const others = all.filter((template) => !template.offered);
  const picked = offered.find((template) => template.id === chosen) ?? null;
  // Kept across failures, so that sending the same words again cannot send them twice.
  const attempt = useRef<{ id: string; key: string } | null>(null);
  const send = useMutation({
    mutationFn: (template: WhatsAppTemplate) => {
      const key = JSON.stringify([template.id, header, body]);
      if (attempt.current?.key !== key) attempt.current = { id: crypto.randomUUID(), key };
      const pick = (names: string[], values: Record<string, string>) => Object.fromEntries(names.map((name) => [name, values[name]?.trim() ?? '']));
      return api.sendWhatsAppTemplate(workspaceId, props.conversationId, {
        clientMessageId: attempt.current.id,
        templateId: template.id,
        ...(template.headerVariables.length > 0 ? { header: pick(template.headerVariables, header) } : {}),
        ...(template.bodyVariables.length > 0 ? { body: pick(template.bodyVariables, body) } : {}),
      });
    },
    onSuccess: (message) => {
      attempt.current = null;
      props.onSent(message);
    },
  });
  const complete = picked !== null && [...picked.headerVariables.map((name) => header[name]), ...picked.bodyVariables.map((name) => body[name])].every((value) => value?.trim());
  const failure = templates.error ?? refresh.error ?? send.error;

  return (
    <section className="space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-700 dark:bg-slate-900" aria-label={t('whatsappTemplates')}>
      <div className="flex items-center gap-2">
        <h3 className="flex-1 font-semibold">{t('whatsappTemplates')}</h3>
        <button type="button" className="button-quiet" disabled={refresh.isPending} onClick={() => refresh.mutate()}>{t('refreshTemplates')}</button>
        <button type="button" className="button-quiet" onClick={props.onClose}>{t('close')}</button>
      </div>
      {failure ? <p className="error" role="alert">{errorMessage(failure)}</p> : null}
      {templates.data?.stale && <p className="text-xs text-slate-600 dark:text-slate-400" role="status">{t('templatesStale')}</p>}
      {templates.data && offered.length === 0 && <p className="text-slate-600 dark:text-slate-400">{t('noTemplatesOffered')}</p>}
      {offered.length > 0 && (
        <ul className="max-h-48 divide-y divide-slate-200 overflow-y-auto dark:divide-slate-800">
          {offered.map((template) => (
            <li key={template.id}>
              <button
                type="button"
                className="w-full py-1.5 text-start"
                aria-pressed={template.id === chosen}
                onClick={() => {
                  setChosen(template.id);
                  setHeader({});
                  setBody({});
                }}
              >
                <span className="block truncate font-medium">{template.name} <span className="text-xs font-normal text-slate-600 dark:text-slate-400">{template.language}</span></span>
                <span className="block truncate text-xs text-slate-600 dark:text-slate-400">{template.body}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {picked && (
        <div className="space-y-2 border-t border-slate-200 pt-2 dark:border-slate-800" role="group" aria-label={t('fillTemplate', { name: picked.name })}>
          {picked.headerVariables.map((name) => (
            <label key={`h-${name}`} className="block">{t('templateHeaderVariable', { name })}
              <input className="field" maxLength={60} value={header[name] ?? ''} onChange={(event) => setHeader({ ...header, [name]: event.target.value })} />
            </label>
          ))}
          {picked.bodyVariables.map((name) => (
            <div key={`b-${name}`}>
              <label className="block">{t('templateBodyVariable', { name })}
                <input className="field" maxLength={1000} value={body[name] ?? ''} onChange={(event) => setBody({ ...body, [name]: event.target.value })} />
              </label>
              {/* Offered, never filled in on its own: the member knows which variable is the name. */}
              {props.contactName && !body[name] && !Object.values(body).includes(props.contactName) && <button type="button" className="button-quiet text-xs" onClick={() => setBody({ ...body, [name]: props.contactName! })}>{t('useContactName', { name: props.contactName })}</button>}
            </div>
          ))}
          <figure className="rounded-lg bg-emerald-50 p-2 dark:bg-emerald-950" aria-label={t('templatePreview')}>
            {picked.header && <p className="font-semibold">{fillTemplate(picked.header, header)}</p>}
            <p dir="auto" className="whitespace-pre-wrap">{fillTemplate(picked.body, body)}</p>
            {picked.footer && <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{picked.footer}</p>}
            {picked.buttons.length > 0 && <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{picked.buttons.map((button) => button.text).join(' · ')}</p>}
          </figure>
          <div className="flex items-center gap-2">
            <button type="button" className="button" disabled={!complete || send.isPending} onClick={() => send.mutate(picked)}>{t('sendTemplate')}</button>
            <span className="text-xs text-slate-600 dark:text-slate-400">{t('templateCharged')}</span>
          </div>
        </div>
      )}
      {others.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-slate-600 dark:text-slate-400">{t('templatesNotOffered', { count: others.length })}</summary>
          <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-xs">
            {others.map((template) => (
              <li key={template.id}>
                <span className="font-medium">{template.name}</span> <span className="text-slate-600 dark:text-slate-400">{template.language} · {t(REASON[template.reason ?? 'other'])}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
