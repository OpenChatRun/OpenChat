/**
 * What connects this workspace to other tools (ADR-0039): AI tools (ADR-0047), Slack, from step 2, then webhooks and API keys, which were in
 * Settings. Every member comes here for their own API keys; webhooks are for supervisors.
 */
import type { Me } from '@openchat/api-client';
import { t } from '../i18n';
import { AiToolsSetting } from './ai-tools';
import { ApiKeysSetting } from './api-keys';
import { SlackSetting } from './slack';
import { WebhooksSetting } from './webhooks';

type Membership = Me['memberships'][number];
const quiet = 'text-xs text-slate-600 dark:text-slate-400';

export function IntegrationsPage({ membership }: { membership: Membership }) {
  return (
    <div className="space-y-6">
      <p className={quiet}>{t('integrationsIntro', { workspace: membership.workspace.name })}</p>
      <AiToolsSetting membership={membership} />
      <SlackSetting membership={membership} />
      <WebhooksSetting membership={membership} />
      <ApiKeysSetting membership={membership} />
    </div>
  );
}
