/**
 * Telegram (ADR-0036). The admin routes connect a website's bot; the webhook is where Telegram sends what customers do.
 * The webhook has no signed-in user: a request is trusted only once the secret it carries matches the connection's.
 */
import { deleteTelegramRoute, getTelegramRoute, receiveTelegramWebhookRoute, saveTelegramRoute } from '@openchat/api-contracts';
import { adminContext, deleteTelegram, getTelegram, hasTelegramSecret, saveTelegram } from '@openchat/core';
import { createLogger } from '@openchat/shared';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { storeTelegramUpdate, telegramDeps, telegramWebhookConnection } from '../telegram';

/** One update is small. Anything larger is not from Telegram. */
const MAX_WEBHOOK_BYTES = 1024 * 1024;

const notFound = (c: Context<AppEnv>) => c.text('Not found', 404);

export function registerTelegramRoutes(app: App) {
  async function admin(c: Context<AppEnv>) {
    const { db } = await authDeps(c.env);
    return { deps: await telegramDeps(c.env), ctx: await adminContext(db, c.get('principal')) };
  }

  app.openapi(getTelegramRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await getTelegram(deps, ctx, workspaceId, websiteId), 200);
  });

  app.openapi(saveTelegramRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await saveTelegram(deps, ctx, workspaceId, websiteId, c.req.valid('json')), 200);
  });

  app.openapi(deleteTelegramRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    await deleteTelegram(deps, ctx, workspaceId, websiteId);
    return c.body(null, 204);
  });

  // One update. Nothing is parsed until the secret is checked.
  app.openapi(receiveTelegramWebhookRoute, async (c) => {
    const declared = Number(c.req.header('content-length') ?? '0');
    if (declared > MAX_WEBHOOK_BYTES) return c.text('Too large', 413);
    const found = await telegramWebhookConnection(c.env, c.req.valid('param').connectionId);
    if (!found || !found.connection.enabled) return notFound(c);
    const { keys, connection } = found;
    if (!(await hasTelegramSecret(keys, connection, c.req.header('x-telegram-bot-api-secret-token')))) {
      createLogger().warn('telegram_webhook_bad_secret', { workspaceId: connection.workspaceId });
      return c.text('Forbidden', 403);
    }
    const body = await c.req.arrayBuffer();
    if (body.byteLength > MAX_WEBHOOK_BYTES) return c.text('Too large', 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      // From Telegram but not JSON: sending it again would not help.
      c.get('log').warn('telegram_webhook_malformed', { workspaceId: connection.workspaceId });
      return c.text('OK', 200);
    }
    await storeTelegramUpdate(c, connection, parsed);
    return c.text('OK', 200);
  });
}
