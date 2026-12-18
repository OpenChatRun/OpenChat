/**
 * Slack (ADR-0039 step 2), for supervisors, at the top of Integrations. Add to Slack goes to Slack and comes back here
 * with ?slack= saying how it went. Once connected, each website can post its conversations to a public channel.
 */
import type { Me, SlackState } from '@openchat/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { t, type MessageKey } from '../i18n';

type Membership = Me['memberships'][number];
const quiet = 'text-xs text-slate-600 dark:text-slate-400';

const OUTCOMES: Record<string, MessageKey> = {
  connected: 'slackConnected',
  cancelled: 'slackCancelled',
  expired: 'slackExpired',
  unavailable: 'slackUnavailable',
};

/** Set by the server when Add to Slack comes back. Read once, then taken out of the address. */
function readOutcome(): { ok: boolean; text: string } | null {
  const outcome = new URLSearchParams(window.location.search).get('slack');
  if (!outcome) return null;
  window.history.replaceState(null, '', window.location.pathname);
  return { ok: outcome === 'connected', text: t(OUTCOMES[outcome] ?? 'slackFailed') };
}

function ChannelPicker({ workspaceId, state }: { workspaceId: string; state: NonNullable<SlackState['connection']> }) {
  const client = useQueryClient();
  const websites = useQuery({ queryKey: ['websites', workspaceId], queryFn: () => api.listWebsites(workspaceId) });
  const channels = useQuery({ queryKey: ['slack-channels', workspaceId], queryFn: () => api.listSlackChannels(workspaceId) });
  const set = useMutation({
    mutationFn: ({ websiteId, channelId }: { websiteId: string; channelId: string | null }) => api.setSlackChannel(workspaceId, websiteId, channelId),
    onSuccess: (data) => client.setQueryData(['slack', workspaceId], data),
  });
  const chosen = new Map(state.channels.map((c) => [c.websiteId, c]));
  return (
    <div className="space-y-2">
      <p className={quiet}>{t('slackChannelsHelp')}</p>
      <p className={quiet}>{t('slackAnswerHelp')}</p>
      {channels.error ? <p className="error" role="alert">{errorMessage(channels.error)}</p> : null}
      {set.error ? <p className="error" role="alert">{errorMessage(set.error)}</p> : null}
      <ul className="space-y-2">
        {(websites.data?.data ?? []).map((site) => {
          const current = chosen.get(site.id);
          const list = channels.data?.data ?? [];
          // A channel chosen before, which the list no longer shows (archived, or past the first thousand), stays shown.
          const options = current && !list.some((c) => c.id === current.channelId) ? [{ id: current.channelId, name: current.channelName }, ...list] : list;
          return (
            <li key={site.id} className="flex flex-wrap items-center gap-2 text-sm">
              <label className="min-w-40" htmlFor={`slack-${site.id}`}>{site.name}</label>
              <select
                id={`slack-${site.id}`}
                className="field"
                value={current?.channelId ?? ''}
                disabled={set.isPending || channels.isLoading}
                onChange={(e) => set.mutate({ websiteId: site.id, channelId: e.target.value || null })}
              >
                <option value="">{t('slackNotPosted')}</option>
                {options.map((c) => <option key={c.id} value={c.id}>#{c.name}</option>)}
              </select>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function SlackSetting({ membership }: { membership: Membership }) {
  const client = useQueryClient();
  const workspaceId = membership.workspace.id;
  const supervisor = membership.role === 'supervisor';
  const [outcome] = useState(readOutcome);
  const slack = useQuery({ queryKey: ['slack', workspaceId], queryFn: () => api.getSlack(workspaceId), enabled: supervisor });
  const connect = useMutation({
    mutationFn: () => api.startSlackConnect(workspaceId),
    onSuccess: ({ url }) => { window.location.assign(url); },
  });
  const disconnect = useMutation({
    mutationFn: () => api.disconnectSlack(workspaceId),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['slack', workspaceId] }); },
  });
  if (!supervisor) return null;
  const connection = slack.data?.connection ?? null;
  return (
    <section className="card space-y-3" aria-label="Slack">
      <h2 className="font-medium">Slack</h2>
      <p className={quiet}>{t('slackHelp')}</p>
      {outcome && <p className={outcome.ok ? 'notice' : 'error'} role="status">{outcome.text}</p>}
      {slack.error ? <p className="error" role="alert">{errorMessage(slack.error)}</p> : null}
      {connect.error ? <p className="error" role="alert">{errorMessage(connect.error)}</p> : null}
      {disconnect.error ? <p className="error" role="alert">{errorMessage(disconnect.error)}</p> : null}
      {slack.data && !slack.data.available && <p className={quiet}>{t('slackNotSetUp')}</p>}
      {slack.data?.available && !connection && (
        <button type="button" className="button" disabled={connect.isPending} onClick={() => connect.mutate()}>{t('slackAdd')}</button>
      )}
      {connection && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm">{t('slackConnectedTo', { team: connection.teamName })}</p>
            <button type="button" className="button-quiet" disabled={disconnect.isPending} onClick={() => window.confirm(t('slackDisconnectConfirm', { team: connection.teamName })) && disconnect.mutate()}>
              {t('slackDisconnect')}
            </button>
          </div>
          <ChannelPicker workspaceId={workspaceId} state={connection} />
        </>
      )}
    </section>
  );
}
