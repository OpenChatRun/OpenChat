/**
 * Tells a workspace's supervisors that a website's chat stopped for the day, because its visitors' messages reached the
 * daily limit. Without this nobody on the team would know: the inbox only goes quiet. See docs/operations/abuse-limits.md.
 */
import { websiteLimitEmail, type WebsiteLimitPayload } from '@openchat/core';
import { websiteLimitNotice, type Database } from '@openchat/database';
import type { EmailProvider } from '@openchat/email';
import { createLogger, type JobEnvelope } from '@openchat/shared';
import { deliverOnce } from './delivery';

export async function sendWebsiteLimitNotice(
  deps: { db: Database; email: EmailProvider; publicBaseUrl: string; installationName: string; fromEmail: string },
  job: JobEnvelope,
): Promise<void> {
  const { websiteId, until, limit } = job.payload as WebsiteLimitPayload;
  if (!job.workspaceId) return;
  const notice = await websiteLimitNotice(deps.db, job.workspaceId, websiteId);
  if (!notice) return;
  const message = websiteLimitEmail({ ...notice, limit, until: new Date(until), dashboardUrl: `${deps.publicBaseUrl.replace(/\/+$/, '')}/` });
  let sent = 0;
  let failure: unknown;
  for (const to of notice.recipients) {
    try {
      const result = await deliverOnce(deps.db, deps.email, {
        workspaceId: job.workspaceId,
        dedupeKey: `${job.idempotencyKey}:${to.userId}`,
        template: 'website_limit',
        to: to.email,
        message: () => ({ to: to.email, from: { name: deps.installationName, email: deps.fromEmail }, ...message }),
      });
      if (result.outcome === 'sent') sent++;
    } catch (error) {
      // One address that fails must not keep the news from the others. The retry sends only to those not yet told.
      failure ??= error;
    }
  }
  createLogger({ workspaceId: job.workspaceId, websiteId }).info('website_limit_notice_sent', { count: sent });
  if (failure) throw failure;
}
