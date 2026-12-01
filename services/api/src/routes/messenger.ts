/**
 * Messenger (ADR-0027). The admin routes connect a website's Facebook Page; the webhook is where Meta sends what
 * happens on it. The webhook has no signed-in user: a request is trusted only once Meta's signature over its body is
 * checked with the connection's app secret.
 */
import { deleteMessengerRoute, getMessengerRoute, receiveMessengerWebhookRoute, saveMessengerRoute, verifyMessengerWebhookRoute } from '@openchat/api-contracts';
import { acceptsMessengerChallenge, adminContext, countMessengerWebhook, deleteMessenger, getMessenger, hasValidSignature, openMessengerSecret, saveMessenger } from '@openchat/core';
import { createLogger } from '@openchat/shared';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { messengerDeps, messengerWebhookConnection } from '../messenger';

/** Meta's webhook bodies are small. Anything larger is not from Meta. */
const MAX_WEBHOOK_BYTES = 1024 * 1024;

const notFound = (c: Context<AppEnv>) => c.text('Not found', 404);

export function registerMessengerRoutes(app: App) {
  async function admin(c: Context<AppEnv>) {
    const { db } = await authDeps(c.env);
    return { deps: await messengerDeps(c.env), ctx: await adminContext(db, c.get('principal')) };
  }

  app.openapi(getMessengerRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await getMessenger(deps, ctx, workspaceId, websiteId), 200);
  });

  app.openapi(saveMessengerRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await saveMessenger(deps, ctx, workspaceId, websiteId, c.req.valid('json')), 200);
  });

  app.openapi(deleteMessengerRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    await deleteMessenger(deps, ctx, workspaceId, websiteId);
    return c.body(null, 204);
  });

  // Meta's subscription check, when the admin saves the webhook in the Meta app.
  app.openapi(verifyMessengerWebhookRoute, async (c) => {
    const found = await messengerWebhookConnection(c.env, c.req.valid('param').connectionId);
    if (!found) return notFound(c);
    const { keys, connection } = found;
    if (!(await acceptsMessengerChallenge(keys, connection, c.req.query('hub.mode'), c.req.query('hub.verify_token')))) return c.text('Forbidden', 403);
    // Meta's challenge is a number. Nothing else is echoed back.
    const challenge = c.req.query('hub.challenge') ?? '';
    if (!/^\d{1,64}$/.test(challenge)) return c.text('Bad request', 400);
    c.get('log').info('messenger_webhook_verified', { workspaceId: connection.workspaceId });
    return c.text(challenge, 200);
  });

  // Messages and receipts. Nothing is parsed until the signature is checked.
  // The body is read as bytes, never through the contract's validator, so the signature covers exactly what arrived.
  app.openapi(receiveMessengerWebhookRoute, async (c) => {
    const declared = Number(c.req.header('content-length') ?? '0');
    if (declared > MAX_WEBHOOK_BYTES) return c.text('Too large', 413);
    const found = await messengerWebhookConnection(c.env, c.req.valid('param').connectionId);
    if (!found || !found.connection.enabled) return notFound(c);
    const { keys, connection } = found;
    const body = await c.req.arrayBuffer();
    if (body.byteLength > MAX_WEBHOOK_BYTES) return c.text('Too large', 413);
    if (!(await hasValidSignature(await openMessengerSecret(keys, connection, 'appSecret'), body, c.req.header('x-hub-signature-256')))) {
      createLogger().warn('messenger_webhook_bad_signature', { workspaceId: connection.workspaceId });
      return c.text('Forbidden', 403);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      // Signed by Meta but not JSON: sending it again would not help.
      c.get('log').warn('messenger_webhook_malformed', { workspaceId: connection.workspaceId });
      return c.text('OK', 200);
    }
    // Step 1 keeps nothing: it records what reached the webhook, as counts only (ADR-0027).
    const counts = countMessengerWebhook(connection.pageId, parsed);
    for (const [kind, count] of Object.entries(counts)) {
      if (count > 0) c.get('log').info(`messenger_webhook_${kind}`, { workspaceId: connection.workspaceId, count });
    }
    return c.text('OK', 200);
  });
}
