import type { AuditEntry } from '@openchat/api-client';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../app-context';
import { intlLocale, t, tn, tNode, type MessageKey } from '../i18n';

function Failure({ error }: { error: unknown }) {
  return error ? <p className="error" role="alert">{errorMessage(error)}</p> : null;
}

/** A name where the log has one, otherwise the kind of thing and its ID. A contact never has a name here. */
function targetLabel(entry: AuditEntry): string {
  const target = entry.target;
  if (!target) return t('something');
  if (target.name) return target.name;
  const kind: Record<string, MessageKey> = { contact: 'kindContact', relay: 'kindRelay', failed_job: 'kindFailedJob', user: 'kindUser', member: 'kindMember', workspace: 'kindWorkspace', website: 'kindWebsite', team: 'kindTeam' };
  const known = kind[target.type];
  return `${known ? t(known) : target.type} ${target.id}`;
}

const period = (value: unknown) => {
  if (typeof value !== 'number') return t('foreverLower');
  if (value % 365 === 0) return tn('years', value / 365);
  return t('days', { count: value });
};

/** When messages move to storage: a period, or never. */
const after = (value: unknown) => (typeof value === 'number' ? period(value) : t('neverLower'));

const roleName = (role: string) => (role === 'supervisor' ? t('roleSupervisor') : role === 'agent' ? t('roleAgent') : role).toLowerCase();

/** What happened, in words, as the key of its sentence and the words that go in it, apart from who did it. */
export function describeAudit(entry: AuditEntry): [MessageKey, Record<string, string>] {
  const target = targetLabel(entry);
  const m = entry.metadata;
  const job = typeof m.jobType === 'string' ? ` (${m.jobType})` : '';
  switch (entry.action) {
    case 'installation.created':
      return ['auditInstallationCreated', {}];
    case 'person.created':
      return ['auditPersonCreated', { target }];
    case 'person.admin_changed':
      return [m.isInstallationAdmin === 1 || m.isInstallationAdmin === true ? 'auditMadeAdmin' : 'auditRemovedAdmin', { target }];
    case 'person.deactivated':
      return ['auditDeactivated', { target }];
    case 'person.reactivated':
      return ['auditReactivated', { target }];
    case 'person.sso_linked':
      return ['auditSsoLinked', {}];
    case 'person.sso_unlinked':
      return ['auditSsoUnlinked', { target }];
    case 'person.assigned':
      return typeof m.role === 'string' ? ['auditGaveRole', { target, role: roleName(m.role) }] : ['auditAssigned', { target }];
    case 'person.unassigned':
      return ['auditUnassigned', { target }];
    case 'workspace.created':
      return ['auditWorkspaceCreated', { target }];
    case 'workspace.updated':
      return ['auditWorkspaceUpdated', { target }];
    case 'workspace.retention_changed':
      return ['auditRetention', { target, from: period(m.from), to: period(m.to) }];
    case 'workspace.storage_changed':
      return ['auditStorage', { target, from: after(m.from), to: after(m.to) }];
    case 'website.created':
      return ['auditWebsiteCreated', { target }];
    case 'website.updated':
      return ['auditWebsiteUpdated', { target }];
    case 'whatsapp.connected':
      return ['auditWhatsAppConnected', { target }];
    case 'whatsapp.updated':
      return ['auditWhatsAppUpdated', { target }];
    case 'whatsapp.disconnected':
      return ['auditWhatsAppDisconnected', { target }];
    case 'messenger.connected':
      return ['auditMessengerConnected', { target }];
    case 'messenger.updated':
      return ['auditMessengerUpdated', { target }];
    case 'messenger.disconnected':
      return ['auditMessengerDisconnected', { target }];
    case 'telegram.connected':
      return ['auditTelegramConnected', { target }];
    case 'telegram.updated':
      return ['auditTelegramUpdated', { target }];
    case 'telegram.disconnected':
      return ['auditTelegramDisconnected', { target }];
    case 'relay.disconnected':
      return ['auditRelayDisconnected', {}];
    case 'relay.reconnected':
      return ['auditRelayReconnected', {}];
    case 'failed_job.replayed':
      return ['auditJobReplayed', { job }];
    case 'failed_job.dismissed':
      return ['auditJobDismissed', { job }];
    case 'team.auto_assign_changed':
      return m.autoAssign === true || m.autoAssign === 1 ? ['auditAutoAssignOn', { target, n: String(m.assignLimit) }] : ['auditAutoAssignOff', { target }];
    case 'assistant.auto_approve_changed':
      return [m.autoApprove === 1 || m.autoApprove === true ? 'auditAutoApproveOn' : 'auditAutoApproveOff', { target }];
    case 'help.article_published':
      return ['auditHelpPublished', { title: String(m.title ?? '') }];
    case 'help.article_unpublished':
      return ['auditHelpUnpublished', { title: String(m.title ?? '') }];
    case 'help.article_deleted':
      return ['auditHelpDeleted', { title: String(m.title ?? '') }];
    case 'help.address_changed':
      return ['auditHelpAddress', { target, to: typeof m.to === 'string' ? `/help/${m.to}` : t('helpAddressNone') }];
    case 'api_key.created':
      return [m.scope === 'read' ? 'auditApiKeyCreatedRead' : 'auditApiKeyCreated', { name: String(m.name ?? '') }];
    case 'mcp.connected':
      return [m.scope === 'read' ? 'auditMcpConnectedRead' : 'auditMcpConnected', { name: String(m.name ?? '') }];
    case 'webhook.created':
      return ['auditWebhookCreated', { url: String(m.url ?? '') }];
    case 'webhook.updated':
      return ['auditWebhookUpdated', { url: String(m.url ?? '') }];
    case 'webhook.deleted':
      return ['auditWebhookDeleted', { url: String(m.url ?? '') }];
    case 'webhook.secret_rolled':
      return ['auditWebhookSecretRolled', { url: String(m.url ?? '') }];
    case 'webhook.disabled':
      return ['auditWebhookDisabled', { url: String(m.url ?? '') }];
    case 'automation.created':
      return ['auditAutomationCreated', { name: String(m.name ?? '') }];
    case 'automation.updated':
      return ['auditAutomationUpdated', { name: String(m.name ?? '') }];
    case 'automation.enabled':
      return ['auditAutomationEnabled', { name: String(m.name ?? '') }];
    case 'automation.disabled':
      return ['auditAutomationDisabled', { name: String(m.name ?? '') }];
    case 'automation.deleted':
      return ['auditAutomationDeleted', { name: String(m.name ?? '') }];
    case 'flow.created':
      return ['auditFlowCreated', { name: String(m.name ?? '') }];
    case 'flow.updated':
      return ['auditFlowUpdated', { name: String(m.name ?? '') }];
    case 'flow.enabled':
      return ['auditFlowEnabled', { name: String(m.name ?? '') }];
    case 'flow.disabled':
      return ['auditFlowDisabled', { name: String(m.name ?? '') }];
    case 'flow.deleted':
      return ['auditFlowDeleted', { name: String(m.name ?? '') }];
    case 'automation.reordered':
      return ['auditAutomationReordered', {}];
    case 'response_target.created':
      return ['auditTargetCreated', { name: String(m.name ?? '') }];
    case 'response_target.updated':
      return ['auditTargetUpdated', { name: String(m.name ?? '') }];
    case 'response_target.enabled':
      return ['auditTargetEnabled', { name: String(m.name ?? '') }];
    case 'response_target.disabled':
      return ['auditTargetDisabled', { name: String(m.name ?? '') }];
    case 'response_target.deleted':
      return ['auditTargetDeleted', { name: String(m.name ?? '') }];
    case 'response_target.reordered':
      return ['auditTargetReordered', {}];
    case 'slack.connected':
      return ['auditSlackConnected', { team: String(m.team ?? '') }];
    case 'slack.disconnected':
      return ['auditSlackDisconnected', { team: String(m.team ?? '') }];
    case 'slack.channel_set':
      return ['auditSlackChannelSet', { channel: String(m.channel ?? '') }];
    case 'slack.channel_cleared':
      return ['auditSlackChannelCleared', {}];
    case 'slack.removed_in_slack':
      return ['auditSlackRemovedInSlack', { team: String(m.team ?? '') }];
    case 'slack.replied':
      return ['auditSlackReplied', {}];
    case 'slack.noted':
      return ['auditSlackNoted', {}];
    case 'slack.assigned':
      return ['auditSlackAssigned', {}];
    case 'slack.resolved':
      return ['auditSlackResolved', {}];
    case 'api_key.revoked':
      return ['auditApiKeyRevoked', { name: String(m.name ?? '') }];
    case 'contact.erased':
      return ['auditContactErased', { target }];
    case 'contact.blocked':
      return ['auditContactBlocked', { target }];
    case 'contact.unblocked':
      return ['auditContactUnblocked', { target }];
    case 'contact.merged':
      return ['auditContactMerged', { target }];
    case 'contact.not_duplicate':
      return ['auditContactNotDuplicate', { target }];
    case 'conversations.expired':
      return ['auditConversationsExpired', { count: String(m.conversations ?? t('some')), period: period(m.retentionDays) }];
    case 'conversations.stored':
      return ['auditConversationsStored', { count: String(m.conversations ?? t('some')), messages: String(m.messages ?? t('some')), period: period(m.storageDays) }];
    case 'contacts.expired':
      return ['auditContactsExpired', { count: String(m.contacts ?? t('some')) }];
    default:
      return ['auditOther', { action: entry.action, target }];
  }
}

const actorName = (entry: AuditEntry) => (entry.actor.type === 'system' ? t('theSystem') : (entry.actor.name ?? t('deletedAccount')));

function AuditSentence({ entry }: { entry: AuditEntry }) {
  const [key, values] = describeAudit(entry);
  return <>{tNode(key, { ...values, actor: <span className="font-medium">{actorName(entry)}</span> })}</>;
}

/**
 * What admins, members, and the system changed. Entries hold IDs and names of what changed, never message content,
 * and a contact is never named. The API answers 404 to anyone but an installation admin.
 */
export function AuditLogPage() {
  const [workspaceId, setWorkspaceId] = useState('');
  const workspaces = useQuery({ queryKey: ['admin-workspaces'], queryFn: () => api.listAdminWorkspaces({ limit: 100 }) });
  const log = useInfiniteQuery({
    queryKey: ['audit-log', workspaceId],
    queryFn: ({ pageParam }) => api.listAuditLog({ cursor: pageParam, limit: 50, workspaceId: workspaceId || undefined }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const entries = log.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <section className="space-y-4" aria-label={t('adminAudit')}>
      <label className="block text-sm font-medium">
        {t('show')}
        <select className="field mt-1 font-normal" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
          <option value="">{t('everything')}</option>
          {workspaces.data?.data.map((w) => <option key={w.id} value={w.id}>{t('workspaceNamed', { name: w.name })}</option>)}
        </select>
      </label>
      <Failure error={log.error ?? workspaces.error} />
      {log.data && entries.length === 0 && <p className="card text-sm">{t('nothingRecorded')}</p>}
      <ol className="space-y-2">
        {entries.map((entry) => (
          <li key={entry.id} className="card space-y-1">
            <p className="text-sm">
              <AuditSentence entry={entry} />
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString(intlLocale())}</time>
              {entry.workspace && <> · {t('workspaceNamed', { name: entry.workspace.name })}</>} · <code>{entry.action}</code>
            </p>
          </li>
        ))}
      </ol>
      {log.hasNextPage && (
        <button className="button-quiet" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
          {t('showOlder')}
        </button>
      )}
    </section>
  );
}
