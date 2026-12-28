/**
 * A member's API keys for the workspace they are in (ADR-0033). A key is shown once, when it is made. Supervisors
 * can also see and revoke every member's.
 */
import type { ApiKey, Me, NewApiKey } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t } from '../i18n';

type Membership = Me['memberships'][number];
const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const day = (iso: string) => new Date(iso).toLocaleDateString(intlLocale(), { dateStyle: 'medium' });

export function ApiKeysSetting({ membership }: { membership: Membership }) {
  const client = useQueryClient();
  const workspaceId = membership.workspace.id;
  const supervisor = membership.role === 'supervisor';
  const [everyone, setEveryone] = useState(false);
  const key = ['api-keys', workspaceId, everyone];
  const keys = useQuery({ queryKey: key, queryFn: () => api.listApiKeys(workspaceId, everyone) });
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'read' | 'write'>('read');
  const [made, setMade] = useState<NewApiKey | null>(null);
  const [copied, setCopied] = useState(false);
  // A first read still on its way was made before the change, and invalidating alone would wait for it and keep it.
  const refresh = async () => {
    await client.cancelQueries({ queryKey: ['api-keys', workspaceId] });
    await client.invalidateQueries({ queryKey: ['api-keys', workspaceId] });
  };
  const create = useMutation({
    mutationFn: () => api.createApiKey(workspaceId, { name: name.trim(), scope }),
    onSuccess: (result) => { setMade(result); setCopied(false); setName(''); void refresh(); },
  });
  const revoke = useMutation({ mutationFn: (id: string) => api.revokeApiKey(workspaceId, id), onSettled: refresh });
  if (keys.data && !keys.data.available) return null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) create.mutate();
  };
  const copy = async (secret: string) => {
    await navigator.clipboard.writeText(secret);
    setCopied(true);
  };
  // AI tools' connections have their own section.
  const ownKeys = keys.data?.data.filter((k) => k.connection === null);
  const row = (k: ApiKey) => (
    <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <div className="min-w-40 flex-1">
        <div className="text-sm font-medium">{k.name} <span className="font-mono text-xs text-slate-600 dark:text-slate-400">{k.prefix}…</span></div>
        <div className={quiet}>
          {[
            t(k.scope === 'read' ? 'apiKeyRead' : 'apiKeyWrite'),
            everyone ? k.member.name : null,
            t('apiKeyMade', { date: day(k.createdAt) }),
            k.lastUsedAt ? t('apiKeyUsed', { date: day(k.lastUsedAt) }) : t('apiKeyNeverUsed'),
            k.expiresAt ? t('apiKeyExpires', { date: day(k.expiresAt) }) : null,
          ].filter(Boolean).join(' · ')}
        </div>
      </div>
      <button type="button" className="button-quiet" aria-label={t('apiKeyRevokeNamed', { name: k.name })} disabled={revoke.isPending} onClick={() => window.confirm(t('apiKeyRevokeConfirm', { name: k.name })) && revoke.mutate(k.id)}>
        {t('apiKeyRevoke')}
      </button>
    </li>
  );

  return (
    <section className="card space-y-3" aria-label={t('apiKeys')}>
      <h2 className="font-medium">{t('apiKeys')}</h2>
      <p className={quiet}>{t('apiKeysHelp', { workspace: membership.workspace.name })}</p>
      {made ? (
        <div className="notice space-y-2" role="status">
          <p className="text-sm">{t('apiKeyShownOnce', { name: made.name })}</p>
          <code className="block rounded bg-slate-100 p-2 font-mono text-xs break-all dark:bg-neutral-900">{made.key}</code>
          <div className="flex gap-2">
            <button type="button" className="button" onClick={() => void copy(made.key)}>{copied ? t('apiKeyCopied') : t('apiKeyCopy')}</button>
            <button type="button" className="button-quiet" onClick={() => setMade(null)}>{t('apiKeyDone')}</button>
          </div>
        </div>
      ) : (
        <form className="flex flex-wrap items-end gap-3" onSubmit={submit}>
          <label className="block text-sm">{t('apiKeyName')}
            <input className="field mt-1 block w-56" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder={t('apiKeyNamePlaceholder')} />
          </label>
          <label className="block text-sm">{t('apiKeyAccess')}
            <select className="field mt-1 block" value={scope} onChange={(e) => setScope(e.target.value === 'write' ? 'write' : 'read')}>
              <option value="read">{t('apiKeyRead')}</option>
              <option value="write">{t('apiKeyWrite')}</option>
            </select>
          </label>
          <button className="button" disabled={create.isPending || !name.trim()}>{t('apiKeyCreate')}</button>
        </form>
      )}
      {create.error ? <p className="error" role="alert">{errorMessage(create.error)}</p> : null}
      {revoke.error ? <p className="error" role="alert">{errorMessage(revoke.error)}</p> : null}
      {supervisor && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
          {t('apiKeysEveryone')}
        </label>
      )}
      {keys.error ? <p className="error" role="alert">{errorMessage(keys.error)}</p> : null}
      {ownKeys && (ownKeys.length === 0 ? <p className={quiet}>{t('apiKeysNone')}</p> : <ul className="divide-y divide-slate-200 dark:divide-neutral-800">{ownKeys.map(row)}</ul>)}
    </section>
  );
}
