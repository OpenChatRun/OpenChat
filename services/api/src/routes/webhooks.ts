/** Webhook endpoints (ADR-0033 step 2), for supervisors. Authentication comes from the /api/v1/workspaces prefix. */
import {
  createWebhookRoute,
  deleteWebhookRoute,
  listWebhookAttemptsRoute,
  listWebhooksRoute,
  pingWebhookRoute,
  resendWebhookAttemptRoute,
  rollWebhookSecretRoute,
  updateWebhookRoute,
} from '@openchat/api-contracts';
import {
  createWebhook,
  deleteWebhook,
  listWebhookAttempts,
  listWebhooks,
  PING_EVENT,
  rollWebhookSecret,
  updateWebhook,
  webhookAttemptForResend,
  webhookForPing,
  workspaceContext,
  enforce,
  limitKey,
} from '@openchat/core';
import { AppError, newId } from '@openchat/shared';
import type { Context } from 'hono';
import { limiterFor, type App, type AppEnv } from '../context';
import { refuseApiKey } from './auth';
import { queueWebhookNow, webhookDeps, webhooksOff } from '../webhooks';

const off = () => new AppError(404, 'webhooks_off', 'Webhooks are turned off on this installation');

const WEBHOOKS_BY_PEOPLE = 'Webhooks are made and changed by a signed-in person';

/** Test events and deliveries sent again, a minute for one webhook: each is a request from this installation. */
const SENDS_PER_MINUTE = 10;
const limitSends = async (c: Context<AppEnv>, workspaceId: string, webhookId: string) =>
  enforce(limiterFor(c.env), await limitKey('webhook-send-now', `${workspaceId}:${webhookId}`), { limit: SENDS_PER_MINUTE, windowSeconds: 60 });

async function scoped(c: Context<AppEnv>, workspaceId: string) {
  const deps = await webhookDeps(c.env, new URL(c.req.url).hostname);
  return { deps, ctx: await workspaceContext(deps.db, c.get('principal'), workspaceId) };
}

export function registerWebhookRoutes(app: App) {
  app.openapi(listWebhooksRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json({ available: !webhooksOff(c.env), ...(await listWebhooks(deps, ctx)) }, 200);
  });

  // Where events go, and with what, is set by a signed-in person: a webhook made with a key would outlive the key.
  app.openapi(createWebhookRoute, async (c) => {
    refuseApiKey(c, WEBHOOKS_BY_PEOPLE);
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    if (webhooksOff(c.env)) throw off();
    return c.json(await createWebhook(deps, ctx, c.req.valid('json')), 201);
  });

  app.openapi(updateWebhookRoute, async (c) => {
    refuseApiKey(c, WEBHOOKS_BY_PEOPLE);
    const { workspaceId, webhookId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    return c.json(await updateWebhook(deps, ctx, webhookId, c.req.valid('json')), 200);
  });

  app.openapi(deleteWebhookRoute, async (c) => {
    const { workspaceId, webhookId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    await deleteWebhook(deps, ctx, webhookId);
    return c.body(null, 204);
  });

  app.openapi(rollWebhookSecretRoute, async (c) => {
    refuseApiKey(c, WEBHOOKS_BY_PEOPLE);
    const { workspaceId, webhookId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    return c.json(await rollWebhookSecret(deps, ctx, webhookId), 200);
  });

  app.openapi(pingWebhookRoute, async (c) => {
    const { workspaceId, webhookId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    const endpoint = await webhookForPing(deps, ctx, webhookId);
    if (webhooksOff(c.env)) throw off();
    if (endpoint.enabled !== 1) throw new AppError(409, 'webhook_off', 'Turn this webhook on to send it a test event');
    await limitSends(c, ctx.workspaceId, endpoint.id);
    await queueWebhookNow(c.env, ctx.workspaceId, { endpointId: endpoint.id, eventId: newId('event'), eventType: PING_EVENT, aggregateId: null });
    return c.body(null, 202);
  });

  app.openapi(listWebhookAttemptsRoute, async (c) => {
    const { workspaceId, webhookId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    return c.json(await listWebhookAttempts(deps, ctx, webhookId), 200);
  });

  app.openapi(resendWebhookAttemptRoute, async (c) => {
    const { workspaceId, webhookId, attemptId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    const attempt = await webhookAttemptForResend(deps, ctx, webhookId, attemptId);
    if (webhooksOff(c.env)) throw off();
    await limitSends(c, ctx.workspaceId, webhookId);
    await queueWebhookNow(c.env, ctx.workspaceId, { endpointId: webhookId, eventId: attempt.eventId, eventType: attempt.eventType, aggregateId: attempt.aggregateId });
    return c.body(null, 202);
  });
}
