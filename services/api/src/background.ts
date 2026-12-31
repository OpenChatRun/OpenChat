/**
 * Queue consumers and cron. Phase 0 proves the pipeline end to end with one job. Rules are in
 * docs/architecture/background-jobs.md: acknowledge per message, classify errors, check notAfter.
 */
import { LOGIN_CODE_JOB, NEW_ACCOUNT_EMAIL_JOB, PASSWORD_CHANGED_JOB, PASSWORD_RESET_JOB, sendLoginCodeEmail, sendNewAccountEmail, sendPasswordChangedEmail, sendPasswordResetEmail, TelegramBusy, WEBSITE_LIMIT_JOB } from '@openchat/core';
import { claimJob, getInstallation, openDatabase, recordFailedJob } from '@openchat/database';
import { CloudflareEmailProvider, ConsoleEmailProvider, EmailSendError, ResendEmailProvider, type EmailProvider } from '@openchat/email';
import { AppError, createLogger, newId, retryDelaySeconds, type JobEnvelope } from '@openchat/shared';
import { dispatchNow, sweepOutbox } from './dispatch';
import { RETIRED_HANDLERS } from './email/delivery';
import { FOLLOW_UP_HANDLERS } from './email/follow-ups';
import { REPLY_EMAIL_HANDLERS } from './email/replies';
import { EMAIL_CHANNEL_REPLY_HANDLERS, EMAIL_CHANNEL_REPLY_JOB, giveUpEmailChannelReply } from './email/channel-replies';
import { EMAIL_CHANNEL_JOB, EMAIL_CHANNEL_LIMIT_JOB, runChannelEmailJob, sendChannelLimitNotice } from './email/channel';
import { EMAIL_INBOUND_JOB, runEmailInboundJob } from './email/inbound';
import { sendWebsiteLimitNotice } from './email/website-limit';
import { DISPATCH_JOB, NOTIFICATION_HANDLERS } from './push/fanout';
import { ASSISTANT_INDEX_JOB, runIndexJob } from './assistant/jobs';
import { HELP_INDEX_ARTICLE_JOB, runIndexHelpArticleJob } from './assistant/help-articles';
import { HELP_DRAFT_ARTICLE_JOB, HELP_DRAFT_JOB, runHelpDraftArticleJob, runHelpDraftJob } from './help/drafting';
import { ASSISTANT_INDEX_LEARNED_JOB, ASSISTANT_LEARN_JOB, runIndexLearnedJob, runLearnJob } from './assistant/learning';
import { ASSISTANT_REPLY_JOB, runReplyJob } from './assistant/reply';
import { runSsoCheckJob, SSO_CHECK_JOB, sweepSso } from './sso';
import { ssoOnlyName } from './sso-settings';
import { runTranslationJob, TRANSLATE_MESSAGE_JOB } from './translation';
import { giveUpMessengerJob, MESSENGER_MEDIA_JOB, MESSENGER_PROFILE_JOB, MESSENGER_SEND_JOB, runMessengerMediaJob, runMessengerProfileJob, runMessengerSendJob } from './messenger';
import { giveUpTelegramJob, runTelegramMediaJob, runTelegramSendJob, TELEGRAM_MEDIA_JOB, TELEGRAM_SEND_JOB } from './telegram';
import { giveUpWhatsAppJob, runWhatsAppMediaJob, runWhatsAppSendJob, WHATSAPP_MEDIA_JOB, WHATSAPP_SEND_JOB } from './whatsapp';
import { RelayError } from './push/relay-client';
import { runWebhookJob, sendWebhookDisabledEmail, WEBHOOK_DELIVER_JOB, WEBHOOK_DISABLED_EMAIL_JOB } from './webhooks';
import { runSlackSyncJob, SLACK_SYNC_JOB, SlackBusy } from './slack';
import { runSlackEventJob, SLACK_EVENT_JOB } from './slack-events';
import { AUTOMATION_RUN_JOB, runAutomationJob } from './automation';
import { FLOW_RUN_JOB, runFlowJob } from './flows';
import { runTargetsJob, TARGETS_UPDATE_JOB } from './targets';
import { runStorageSweepJob, STORAGE_SWEEP_JOB } from './storage';
import type { Env } from './env';
import type { FaultReporter } from './faults';

/**
 * What `failed_jobs` keeps of a job: everything but a notification's text, which is message content. A replayed
 * notification without it is dropped, as one from before encrypted notifications is.
 */
function storedEnvelope(job: JobEnvelope): string {
  // What was written, here or in Slack, is not kept with a failed job.
  if ((job.type !== DISPATCH_JOB && job.type !== SLACK_EVENT_JOB) || typeof job.payload !== 'object' || job.payload === null) return JSON.stringify(job);
  const payload = { ...(job.payload as Record<string, unknown>) };
  delete payload.text;
  return JSON.stringify({ ...job, payload });
}

export const HEARTBEAT_JOB = 'system.heartbeat';

/**
 * The console provider writes each email, sign-in codes and password links included, to the Worker's log. That is for a
 * developer's machine only: anywhere else it would let whoever reads the logs sign in as anyone, so it counts as no provider.
 */
const consoleEmailAllowed = (env: Env): boolean => env.EMAIL_PROVIDER === 'console' && env.ENVIRONMENT === 'development';

/** Whether this installation can send email at all, which sign-in codes need (ADR-0025). */
export const sendsEmail = (env: Env): boolean =>
  consoleEmailAllowed(env) || (env.EMAIL_PROVIDER === 'resend' && Boolean(env.RESEND_API_KEY)) || (env.EMAIL_PROVIDER === 'cloudflare' && Boolean(env.EMAIL));

/** Fails closed: with no provider configured, jobs retry rather than dropping an email silently. */
function emailProviderFor(env: Env): EmailProvider {
  if (consoleEmailAllowed(env)) return new ConsoleEmailProvider();
  if (env.EMAIL_PROVIDER === 'resend' && env.RESEND_API_KEY) return new ResendEmailProvider(env.RESEND_API_KEY);
  if (env.EMAIL_PROVIDER === 'cloudflare' && env.EMAIL) return new CloudflareEmailProvider(env.EMAIL);
  return { send: () => Promise.reject(new Error('No email provider is configured')) };
}

export function heartbeatJob(scheduledTime: number): JobEnvelope<Record<string, never>> {
  const minute = Math.floor(scheduledTime / 60_000);
  return {
    v: 1,
    type: HEARTBEAT_JOB,
    id: newId('job'),
    idempotencyKey: `heartbeat:${minute}`,
    workspaceId: null,
    occurredAt: new Date(scheduledTime).toISOString(),
    payload: {},
  };
}

/** `onFault` hears of a heartbeat that could not be sent, which does not stop the sweeps. Their own errors are thrown. */
export async function handleScheduled(controller: ScheduledController, env: Env, onFault?: FaultReporter): Promise<void> {
  try {
    await env.JOBS_QUEUE.send(heartbeatJob(controller.scheduledTime));
  } catch (error) {
    createLogger({}).error('cron_heartbeat_failed', { errorName: (error as Error).name });
    onFault?.(error as Error, { area: 'job', name: 'cron.heartbeat' });
  }
  // Each sweep is bounded, and overlapping runs are harmless. Automation arrives with follow-ups.
  await sweepOutbox(env, controller.scheduledTime);
  await sweepSso(env);
}

export interface BackgroundDeps {
  email: EmailProvider;
}

export async function systemEmailDeps(env: Env, deps: BackgroundDeps) {
  const db = openDatabase(env.DB);
  const installation = await getInstallation(db);
  if (!installation) throw new Error('Installation is not initialised');
  return {
    db,
    email: deps.email,
    publicBaseUrl: installation.publicBaseUrl,
    installationName: installation.name,
    fromEmail: env.SYSTEM_EMAIL_FROM ?? `no-reply@${new URL(installation.publicBaseUrl).hostname}`,
  };
}

export type Handler = (job: JobEnvelope, env: Env, deps: BackgroundDeps) => Promise<void>;

const HANDLERS: Record<string, Handler> = {
  [HEARTBEAT_JOB]: async (job, env) => {
    await claimJob(openDatabase(env.DB), job.idempotencyKey, job.type);
  },
  [PASSWORD_RESET_JOB]: async (job, env, deps) => {
    await sendPasswordResetEmail(await systemEmailDeps(env, deps), (job.payload as { userId: string }).userId);
  },
  [PASSWORD_CHANGED_JOB]: async (job, env, deps) => {
    await sendPasswordChangedEmail(await systemEmailDeps(env, deps), { userId: (job.payload as { userId: string }).userId, idempotencyKey: job.idempotencyKey });
  },
  [LOGIN_CODE_JOB]: async (job, env, deps) => {
    await sendLoginCodeEmail(await systemEmailDeps(env, deps), (job.payload as { userId: string }).userId);
  },
  [EMAIL_CHANNEL_LIMIT_JOB]: async (job, env, deps) => {
    await sendChannelLimitNotice(await systemEmailDeps(env, deps), job.payload as { channelId: string; day: string });
  },
  [WEBSITE_LIMIT_JOB]: async (job, env, deps) => {
    // An installation with no email has nothing to retry. Its log still says that the limit was reached.
    if (sendsEmail(env)) await sendWebsiteLimitNotice(await systemEmailDeps(env, deps), job);
  },
  [NEW_ACCOUNT_EMAIL_JOB]: async (job, env, deps) => {
    await sendNewAccountEmail({ ...(await systemEmailDeps(env, deps)), ssoOnly: ssoOnlyName(env) }, (job.payload as { userId: string }).userId);
  },
  [SSO_CHECK_JOB]: (job, env) => runSsoCheckJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  ...NOTIFICATION_HANDLERS,
  ...RETIRED_HANDLERS,
  ...FOLLOW_UP_HANDLERS,
  ...REPLY_EMAIL_HANDLERS,
  ...EMAIL_CHANNEL_REPLY_HANDLERS,
  [ASSISTANT_INDEX_JOB]: (job, env) => runIndexJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  [ASSISTANT_REPLY_JOB]: (job, env) => runReplyJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  [ASSISTANT_LEARN_JOB]: (job, env) => runLearnJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  [ASSISTANT_INDEX_LEARNED_JOB]: (job, env) => runIndexLearnedJob(job, env),
  [HELP_DRAFT_JOB]: (job, env) => runHelpDraftJob(job, env, openDatabase(env.DB)),
  [HELP_DRAFT_ARTICLE_JOB]: (job, env) => runHelpDraftArticleJob(job, env, openDatabase(env.DB)),
  [HELP_INDEX_ARTICLE_JOB]: (job, env) => runIndexHelpArticleJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  [EMAIL_INBOUND_JOB]: (job, env) => runEmailInboundJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  [EMAIL_CHANNEL_JOB]: (job, env) => runChannelEmailJob(job, env, (workspaceId, ids) => dispatchNow(env, workspaceId, ids)),
  [TRANSLATE_MESSAGE_JOB]: (job, env) => runTranslationJob(job, env),
  [WHATSAPP_MEDIA_JOB]: (job, env) => runWhatsAppMediaJob(job, env),
  [WHATSAPP_SEND_JOB]: (job, env) => runWhatsAppSendJob(job, env),
  [MESSENGER_MEDIA_JOB]: (job, env) => runMessengerMediaJob(job, env),
  [MESSENGER_PROFILE_JOB]: (job, env) => runMessengerProfileJob(job, env),
  [MESSENGER_SEND_JOB]: (job, env) => runMessengerSendJob(job, env),
  [TELEGRAM_MEDIA_JOB]: (job, env) => runTelegramMediaJob(job, env),
  [TELEGRAM_SEND_JOB]: (job, env) => runTelegramSendJob(job, env),
  [WEBHOOK_DELIVER_JOB]: (job, env) => runWebhookJob(job, env),
  [SLACK_SYNC_JOB]: (job, env) => runSlackSyncJob(job, env),
  [AUTOMATION_RUN_JOB]: (job, env) => runAutomationJob(job, env),
  [FLOW_RUN_JOB]: (job, env) => runFlowJob(job, env),
  [TARGETS_UPDATE_JOB]: (job, env) => runTargetsJob(job, env),
  [STORAGE_SWEEP_JOB]: (job, env) => runStorageSweepJob(job, env),
  [SLACK_EVENT_JOB]: (job, env) => runSlackEventJob(job, env),
  [WEBHOOK_DISABLED_EMAIL_JOB]: async (job, env, deps) => sendWebhookDisabledEmail(await systemEmailDeps(env, deps), job),
  // Queued by a Worker from before ADR-0016. Its link would lead nowhere, so it is acknowledged and dropped. Remove after one release.
  'workspace.invitation_email': async () => undefined,
};

const isDeadLetterQueue = (queue: string) => queue.endsWith('-dlq');

/** Errors that a retry cannot fix. Everything else is treated as transient. */
/** How long the service that refused asked to be left, capped at the queue's own longest wait. */
const retryAfter = (error: unknown): number | null => {
  const seconds = error instanceof RelayError || error instanceof TelegramBusy || error instanceof SlackBusy ? error.retryAfterSeconds : null;
  return seconds !== null && seconds > 0 ? Math.min(Math.ceil(seconds), 43_200) : null;
};
const isPermanent = (error: unknown) => (error instanceof AppError && error.status >= 400 && error.status < 500) || (error instanceof RelayError && error.permanent);

function isEnvelope(body: unknown): body is JobEnvelope {
  const job = body as Partial<JobEnvelope> | null;
  return job?.v === 1 && typeof job.type === 'string' && typeof job.idempotencyKey === 'string';
}

/** An error that has lasted this many attempts is not passing. Once per job, so that a long outage is not told of again and again. */
const FAULT_AT_ATTEMPT = 3;

/** `extra` adds job types of a deployment built on this one, such as OpenChat Cloud's, and `onFault` hears of its lasting errors. */
export async function handleQueue(batch: MessageBatch, env: Env, deps: BackgroundDeps = { email: emailProviderFor(env) }, extra: Record<string, Handler> = {}, onFault?: FaultReporter): Promise<void> {
  const log = createLogger({ queue: batch.queue });
  const database = openDatabase(env.DB);

  for (const message of batch.messages) {
    const body: unknown = message.body;
    const job = isEnvelope(body) ? body : null;

    if (isDeadLetterQueue(batch.queue)) {
      // Written to D1 because a DLQ message lasts only as long as queue retention. IDs only, by the
      // envelope's rule that payloads never hold content.
      try {
        // A WhatsApp message would otherwise wait for ever: it says it failed, and can be tried again. Safe to repeat.
        if (job && (job.type === WHATSAPP_SEND_JOB || job.type === WHATSAPP_MEDIA_JOB)) await giveUpWhatsAppJob(job, env);
        if (job && (job.type === MESSENGER_SEND_JOB || job.type === MESSENGER_MEDIA_JOB)) await giveUpMessengerJob(job, env);
        if (job && (job.type === TELEGRAM_SEND_JOB || job.type === TELEGRAM_MEDIA_JOB)) await giveUpTelegramJob(job, env);
        if (job?.type === EMAIL_CHANNEL_REPLY_JOB) await giveUpEmailChannelReply(job, env);
        await recordFailedJob(database, {
          queue: batch.queue,
          jobType: job?.type ?? 'unknown',
          idempotencyKey: job?.idempotencyKey ?? message.id,
          workspaceId: job?.workspaceId ?? null,
          attempts: message.attempts,
          envelopeJson: job ? storedEnvelope(job) : '{}',
        });
        log.error('job_dead_lettered', { jobType: job?.type ?? 'unknown', attempts: message.attempts });
        message.ack();
      } catch (error) {
        log.error('dead_letter_record_failed', { errorName: (error as Error).name });
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      }
      continue;
    }

    if (!job) {
      log.error('job_malformed', { jobId: message.id });
      message.ack();
      continue;
    }
    if (job.notAfter && Date.parse(job.notAfter) < Date.now()) {
      log.info('job_expired', { jobType: job.type, jobId: job.id });
      message.ack();
      continue;
    }
    const handler = extra[job.type] ?? HANDLERS[job.type];
    if (!handler) {
      // Possibly from a newer Worker during a deploy, so retry rather than discard.
      log.warn('job_unknown_type', { jobType: job.type, attempts: message.attempts });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      continue;
    }
    try {
      await handler(job, env, deps);
      message.ack();
    } catch (error) {
      if (isPermanent(error)) {
        log.error('job_failed_permanently', { jobType: job.type, jobId: job.id, errorName: (error as Error).name });
        await recordFailedJob(database, {
          queue: batch.queue,
          jobType: job.type,
          idempotencyKey: job.idempotencyKey,
          workspaceId: job.workspaceId,
          attempts: message.attempts,
          envelopeJson: storedEnvelope(job),
        });
        message.ack();
      } else {
        log.warn('job_retrying', {
          jobType: job.type,
          jobId: job.id,
          attempts: message.attempts,
          errorName: (error as Error).name,
          ...(error instanceof EmailSendError && error.status !== null ? { status: error.status } : {}),
          ...(error instanceof EmailSendError && error.code !== null ? { errorCode: error.code } : {}),
        });
        if (message.attempts === FAULT_AT_ATTEMPT) onFault?.(error as Error, { area: 'job', name: job.type });
        // A relay, Telegram or Slack, that says when to come back knows better than the backoff.
        message.retry({ delaySeconds: retryAfter(error) ?? retryDelaySeconds(message.attempts) });
      }
    }
  }
}
