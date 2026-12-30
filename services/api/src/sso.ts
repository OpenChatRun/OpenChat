/** The hourly question to the identity provider (ADR-0050): is each person who signed in through it still there? */
import { checkSsoPerson } from '@openchat/core';
import { openDatabase, ssoChecksDue } from '@openchat/database';
import { createLogger, newId, type JobEnvelope } from '@openchat/shared';
import type { Env } from './env';
import { ssoClient } from './sso-settings';
import { dataKeysFor } from './whatsapp';

export const SSO_CHECK_JOB = 'auth.sso_check';
/** Each minute, so 6,000 people an hour. Also the most one sendBatch takes. */
const CHECKS_PER_MINUTE = 100;
const JOB_LIFE_MS = 10 * 60 * 1000;

/** From the cron. Someone still waiting in the queue may be sent again: the check itself is taken only once. */
export async function sweepSso(env: Env): Promise<void> {
  const client = ssoClient(env);
  if (!client) return;
  const people = await ssoChecksDue(openDatabase(env.DB), client.issuer, CHECKS_PER_MINUTE);
  if (people.length === 0) return;
  await env.JOBS_QUEUE.sendBatch(
    people.map((userId) => {
      const id = newId('job');
      const body: JobEnvelope<{ userId: string }> = {
        v: 1,
        type: SSO_CHECK_JOB,
        id,
        idempotencyKey: id,
        workspaceId: null,
        occurredAt: new Date().toISOString(),
        notAfter: new Date(Date.now() + JOB_LIFE_MS).toISOString(),
        payload: { userId },
      };
      return { body };
    }),
  );
}

export async function runSsoCheckJob(job: JobEnvelope, env: Env, dispatch: (workspaceId: string, aggregateIds: string[]) => Promise<void>): Promise<void> {
  const client = ssoClient(env);
  if (!client) return;
  const log = createLogger({ jobId: job.id });
  const { userId } = job.payload as { userId: string };
  const outcome = await checkSsoPerson(
    { db: openDatabase(env.DB), client, keys: await dataKeysFor(env).catch(() => null), onTrouble: (reason) => log.warn('sso_check_unanswered', { reason }) },
    userId,
  );
  if (outcome.result !== 'ended') return;
  log.info('sso_access_ended', { reason: outcome.why });
  // Closes their sockets now. The outbox sweep does it if this fails.
  for (const workspaceId of new Set(outcome.told.map((row) => row.workspaceId))) {
    await dispatch(workspaceId, outcome.told.filter((row) => row.workspaceId === workspaceId).map((row) => row.memberId));
  }
}
