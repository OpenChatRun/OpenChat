/**
 * AI tools, such as Claude and ChatGPT, that a member connects through the MCP server (ADR-0047): its address, the
 * ones connected, and disconnecting them. Supervisors can also see and disconnect every member's. Called AI tools
 * here because Assistant is OpenChat's own, which answers visitors.
 */
import type { ApiKey, Me } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t } from '../i18n';

type Membership = Me['memberships'][number];
const quiet = 'text-xs text-slate-600 dark:text-slate-400';
const GUIDE = 'https://www.openchat.run/guide/ai-tools';
const day = (iso: string) => new Date(iso).toLocaleDateString(intlLocale(), { dateStyle: 'medium' });

export function AiToolsSetting({ membership }: { membership: Membership }) {
  const client = useQueryClient();
  const workspaceId = membership.workspace.id;
  const [everyone, setEveryone] = useState(false);
  const [copied, setCopied] = useState(false);
  // The same list as API keys, which a connection is one kind of.
  const keys = useQuery({ queryKey: ['api-keys', workspaceId, everyone], queryFn: () => api.listApiKeys(workspaceId, everyone) });
  const disconnect = useMutation({ mutationFn: (id: string) => api.revokeApiKey(workspaceId, id), onSettled: () => client.invalidateQueries({ queryKey: ['api-keys', workspaceId] }) });
  if (keys.data && !keys.data.mcp) return null;

  const address = `${window.location.origin}/mcp`;
  const copy = async () => {
    await navigator.clipboard.writeText(address);
    setCopied(true);
  };
  const connected = keys.data?.data.filter((key) => key.connection !== null);
  const row = (key: ApiKey) => (
    <li key={key.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <div className="min-w-40 flex-1">
        <div className="text-sm font-medium">{key.name} <span className="font-normal text-slate-600 dark:text-slate-400">{key.connection?.host}</span></div>
        <div className={quiet}>
          {[
            t(key.scope === 'read' ? 'apiKeyRead' : 'aiToolsWrite'),
            everyone ? key.member.name : null,
            t('apiKeyMade', { date: day(key.createdAt) }),
            key.lastUsedAt ? t('apiKeyUsed', { date: day(key.lastUsedAt) }) : t('apiKeyNeverUsed'),
          ].filter(Boolean).join(' · ')}
        </div>
      </div>
      <button type="button" className="button-quiet" aria-label={t('aiToolsDisconnectNamed', { name: key.name })} disabled={disconnect.isPending} onClick={() => window.confirm(t('aiToolsDisconnectConfirm', { name: key.name })) && disconnect.mutate(key.id)}>
        {t('aiToolsDisconnect')}
      </button>
    </li>
  );

  return (
    <section className="card space-y-3" aria-label={t('aiTools')}>
      <h2 className="font-medium">{t('aiTools')}</h2>
      <p className={quiet}>{t('aiToolsHelp', { workspace: membership.workspace.name })}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code dir="ltr" className="rounded bg-slate-100 p-2 font-mono text-xs break-all dark:bg-neutral-900">{address}</code>
        <button type="button" className="button" onClick={() => void copy()}>{copied ? t('apiKeyCopied') : t('apiKeyCopy')}</button>
      </div>
      <p className="text-sm"><a className="link" href={GUIDE} target="_blank" rel="noreferrer">{t('aiToolsGuide')}</a></p>
      {membership.role === 'supervisor' && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
          {t('aiToolsEveryone')}
        </label>
      )}
      {disconnect.error ? <p className="error" role="alert">{errorMessage(disconnect.error)}</p> : null}
      {keys.error ? <p className="error" role="alert">{errorMessage(keys.error)}</p> : null}
      {connected && (connected.length === 0 ? <p className={quiet}>{t('aiToolsNone')}</p> : <ul className="divide-y divide-slate-200 dark:divide-neutral-800">{connected.map(row)}</ul>)}
    </section>
  );
}
