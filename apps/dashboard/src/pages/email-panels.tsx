/** Email settings for supervisors: reply emails, older follow-up rules, and addresses not to email. */
import type { FollowUpRule, ReplyEmailSettings } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, tn, type MessageKey } from '../i18n';
import { navigate } from '../routes';

const REASONS: Record<'unsubscribe' | 'bounce' | 'complaint' | 'manual', MessageKey> = { unsubscribe: 'reasonUnsubscribe', bounce: 'reasonBounce', complaint: 'reasonComplaint', manual: 'reasonManual' };

/** For supervisors. Someone who asked not to be emailed stays on the list. */
export function SuppressionsPanel({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const key = ['email-suppressions', workspaceId];
  const [email, setEmail] = useState('');
  const list = useQuery({ queryKey: key, queryFn: () => api.listEmailSuppressions(workspaceId) });
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const add = useMutation({ mutationFn: (address: string) => api.addEmailSuppression(workspaceId, address), onSuccess: () => { setEmail(''); void refresh(); } });
  const remove = useMutation({ mutationFn: (address: string) => api.removeEmailSuppression(workspaceId, address), onSuccess: refresh });
  const failure = list.error ?? add.error ?? remove.error;
  return (
    <section className="card space-y-3" aria-label={t('notToEmail')}>
      <h2 className="font-medium">{t('notToEmail')}</h2>
      {failure ? <p className="error" role="alert">{errorMessage(failure)}</p> : null}
      <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); add.mutate(email.trim()); }}>
        <input className="field min-w-48 flex-1" type="email" required maxLength={254} aria-label={t('emailAddress')} value={email} onChange={(event) => setEmail(event.target.value)} />
        {/* Off while the list first loads: React Query skips the refresh after an add if that load is still under way,
            and the address, though saved, would seem not to be. */}
        <button className="button" disabled={list.isPending || add.isPending}>{t('add')}</button>
      </form>
      {list.data?.data.length === 0 && <p className="text-sm text-slate-600 dark:text-slate-400">{t('noneYet')}</p>}
      <ul className="divide-y divide-slate-200 dark:divide-slate-800">
        {list.data?.data.map((row) => (
          <li key={row.email} className="flex flex-wrap items-center gap-3 py-2 text-sm">
            <span className="min-w-48 flex-1 break-all">{row.email}</span>
            <span className="text-xs text-slate-600 dark:text-slate-400">{t(REASONS[row.reason])}</span>
            {row.reason === 'manual' && <button className="button-quiet" disabled={remove.isPending} onClick={() => remove.mutate(row.email)}>{t('remove')}</button>}
          </li>
        ))}
      </ul>
      {list.data?.nextCursor ? <p className="text-xs text-slate-600 dark:text-slate-400">{t('showingFirst100')}</p> : null}
    </section>
  );
}

/** For supervisors. The team's unread replies, emailed to visitors who have left (ADR-0029). */
export function ReplyEmailsPanel({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const key = ['reply-emails', workspaceId];
  const settings = useQuery({ queryKey: key, queryFn: () => api.getReplyEmailSettings(workspaceId) });
  const save = useMutation({
    mutationFn: (input: { enabled: boolean; waitMinutes: number }) => api.updateReplyEmailSettings(workspaceId, input),
    // What is typed stays until it is what was saved: turning the switch saves too, and must not wipe a wait typed meanwhile.
    onSuccess: (data: ReplyEmailSettings) => { client.setQueryData(key, data); setWait((typed) => (typed !== null && Number(typed) === data.waitMinutes ? null : typed)); },
  });
  const [wait, setWait] = useState<string | null>(null);
  const data = settings.data;
  const failure = settings.error ?? save.error;
  return (
    <section className="card space-y-3" aria-label={t('replyEmails')}>
      <h2 className="font-medium">{t('replyEmails')}</h2>
      <p className="text-xs text-slate-600 dark:text-slate-400">{t('replyEmailsHelp')}</p>
      {failure ? <p className="error" role="alert">{errorMessage(failure)}</p> : null}
      {data && !data.available ? <p className="text-sm">{t('replyEmailsUnavailable')}</p> : null}
      {data ? (
        <>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={save.isPending ? save.variables.enabled : data.enabled} disabled={save.isPending} onChange={(event) => save.mutate({ enabled: event.target.checked, waitMinutes: data.waitMinutes })} aria-describedby="reply-emails-privacy" />
            <span>
              <span className="font-medium">{t('replyEmailsEnable')}</span>
              <span id="reply-emails-privacy" className="block text-xs text-slate-600 dark:text-slate-400">{t('replyEmailsPrivacy')}</span>
            </span>
          </label>
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); save.mutate({ enabled: data.enabled, waitMinutes: Number(wait ?? data.waitMinutes) }); }}>
            <label className="w-48 text-sm">{t('replyEmailsWait')}
              <input className="field" type="number" required min={1} max={1440} value={wait ?? String(data.waitMinutes)} onChange={(event) => setWait(event.target.value)} />
            </label>
            <button className="button" disabled={save.isPending || wait === null || Number(wait) === data.waitMinutes}>{t('save')}</button>
          </form>
        </>
      ) : null}
    </section>
  );
}

const describeWait = (minutes: number) => (minutes % 60 === 0 ? tn('hours', minutes / 60) : t('minutes', { count: minutes }));

/**
 * For supervisors. Follow-up emails are automation rules now (ADR-0040 step 2): this points there, and lists the
 * older rules made here, which still run, each with a switch and a button to move it to the Automations page.
 */
export function FollowUpRulesPanel({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const key = ['follow-up-rules', workspaceId];
  const rules = useQuery({ queryKey: key, queryFn: () => api.listFollowUpRules(workspaceId) });
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: key }), client.invalidateQueries({ queryKey: ['automation-rules', workspaceId] })]);
  const toggle = useMutation({ mutationFn: (rule: FollowUpRule) => api.updateFollowUpRule(workspaceId, rule.id, { enabled: !rule.enabled }), onSuccess: refresh });
  const moveRule = useMutation({ mutationFn: (rule: FollowUpRule) => api.moveFollowUpRule(workspaceId, rule.id), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (rule: FollowUpRule) => api.deleteFollowUpRule(workspaceId, rule.id), onSuccess: refresh });
  const failure = rules.error ?? toggle.error ?? moveRule.error ?? remove.error;
  const list = rules.data?.data ?? [];
  return (
    <section className="card space-y-3" aria-label={t('followUps')}>
      <h2 className="font-medium">{t('followUps')}</h2>
      <p className="text-sm">
        {t('followUpsMoved')}{' '}
        <button type="button" className="link" onClick={() => navigate({ section: 'automations', adminPage: null, conversationId: null })}>{t('followUpsOpenAutomations')}</button>
      </p>
      {failure ? <p className="error" role="alert">{errorMessage(failure)}</p> : null}
      {list.length > 0 && (
        <>
          <p className="text-xs text-slate-600 dark:text-slate-400">{t('followUpsOld')}</p>
          <ul className="divide-y divide-slate-200 dark:divide-slate-800">
            {list.map((rule) => (
              <li key={rule.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <label className="flex min-w-48 flex-1 items-center gap-3">
                  <input type="checkbox" checked={rule.enabled} disabled={toggle.isPending} onChange={() => toggle.mutate(rule)} />
                  <span>{t('ruleAfter', { name: rule.name, wait: describeWait(rule.inactiveMinutes) })}</span>
                </label>
                <button className="button-quiet" aria-label={t('followUpMoveNamed', { name: rule.name })} disabled={moveRule.isPending} onClick={() => moveRule.mutate(rule)}>{t('followUpMove')}</button>
                <button className="button-quiet" disabled={remove.isPending} onClick={() => remove.mutate(rule)}>{t('delete')}</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
