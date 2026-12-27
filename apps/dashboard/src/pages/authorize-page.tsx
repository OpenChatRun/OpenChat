/**
 * Allowing an AI tool to use OpenChat as the person signed in (ADR-0047), at /oauth/authorize, where the tool sends
 * the browser. The tool named itself, so the page also shows the one thing known about it: the host it returns to.
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage } from '../app-context';
import { t } from '../i18n';
import { takeAuthorizeAddress } from '../session';
import { Frame } from './account-pages';

const quiet = 'text-sm text-slate-600 dark:text-slate-400';
const FIELDS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'scope', 'state', 'resource'] as const;

export function AuthorizePage() {
  // What the tool sent, as it sent it: the server checks it, and says what is wrong.
  const [request] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    const sent = Object.fromEntries(FIELDS.flatMap((name) => (query.get(name) === null ? [] : [[name, query.get(name)!]])));
    return { client_id: '', redirect_uri: '', response_type: '', code_challenge: '', code_challenge_method: '', ...sent };
  });
  // Signed in, so nothing has to wait for Google any more.
  useEffect(() => void takeAuthorizeAddress(), []);
  const details = useQuery({ queryKey: ['authorization', request], queryFn: () => api.describeAuthorization(request) });
  const me = useQuery({ queryKey: ['me'], queryFn: api.getMe });
  const [chosen, setChosen] = useState<string | null>(null);
  const [access, setAccess] = useState<'read' | 'write'>('read');
  const memberships = me.data?.memberships ?? [];
  const workspaceId = chosen ?? memberships[0]?.workspace.id;
  const allow = useMutation({
    mutationFn: () => api.approveAuthorization(workspaceId!, { access, request }),
    onSuccess: ({ redirectTo }) => window.location.assign(redirectTo),
  });
  const failed = details.error ?? me.error;
  if (failed) return <Frame title={t('authorizeTitle')}><p className="error" role="alert">{errorMessage(failed)}</p></Frame>;
  if (!details.data || !me.data) return <Frame title={t('authorizeTitle')}><p className={quiet} role="status">{t('loading')}</p></Frame>;

  const { client, cancelTo } = details.data;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (workspaceId) allow.mutate();
  };
  const option = (value: 'read' | 'write', label: string, help: string) => (
    <label className="flex items-start gap-2 text-sm">
      <input className="mt-1" type="radio" name="access" value={value} checked={access === value} onChange={() => setAccess(value)} />
      <span><span className="font-medium">{label}</span><span className={`block ${quiet}`}>{help}</span></span>
    </label>
  );
  return (
    <Frame title={t('authorizeTitle')}>
      <form className="space-y-4" onSubmit={submit}>
        <p className="font-medium">{t('authorizeAsk', { name: client.name })}</p>
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">{t('authorizeHost', { host: client.host === 'localhost' ? t('authorizeLocal') : client.host })}</p>
        {memberships.length === 0 && <p className="error" role="alert">{t('authorizeNoWorkspace')}</p>}
        {memberships.length === 1 && <p className="text-sm">{t('workspaceNamed', { name: memberships[0]!.workspace.name })}</p>}
        {memberships.length > 1 && (
          <label className="block text-sm font-medium">{t('workspace')}
            <select className="field mt-1 font-normal" value={workspaceId} onChange={(event) => setChosen(event.target.value)}>
              {memberships.map(({ workspace }) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
            </select>
          </label>
        )}
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">{t('authorizeAccess')}</legend>
          {option('read', t('apiKeyRead'), t('authorizeReadHelp'))}
          {option('write', t('aiToolsWrite'), t('authorizeWriteHelp'))}
        </fieldset>
        <p className={quiet}>{t('authorizePrivacy')}</p>
        {allow.error && <p className="error" role="alert">{errorMessage(allow.error)}</p>}
        <div className="flex gap-2">
          <button className="button flex-1" disabled={!workspaceId || allow.isPending || allow.isSuccess}>{t('authorizeAllow')}</button>
          <button type="button" className="button-quiet flex-1" onClick={() => window.location.assign(cancelTo)}>{t('cancel')}</button>
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-400">{t('authorizeSignedInAs', { email: me.data.email })}</p>
      </form>
    </Frame>
  );
}
