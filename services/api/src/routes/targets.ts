import { createResponseTargetRoute, deleteResponseTargetRoute, listResponseTargetsRoute, reorderResponseTargetsRoute, updateResponseTargetRoute } from '@openchat/api-contracts';
import { createResponseTarget, deleteResponseTarget, listResponseTargets, reorderResponseTargets, updateResponseTarget, workspaceContext } from '@openchat/core';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { refuseApiKey } from './auth';

const WRITE_REFUSED = 'Response-time targets are changed by a signed-in person';

/** Response-time targets (ADR-0041). API keys read them; only people change them. */
export function registerTargetRoutes(app: App) {
  const scoped = async (c: Context<AppEnv>, workspaceId: string) => {
    const { db } = await authDeps(c.env);
    return { db, ctx: await workspaceContext(db, c.get('principal'), workspaceId) };
  };

  app.openapi(listResponseTargetsRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listResponseTargets(db, ctx), 200);
  });

  app.openapi(createResponseTargetRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await createResponseTarget(db, ctx, c.req.valid('json')), 201);
  });

  app.openapi(reorderResponseTargetsRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await reorderResponseTargets(db, ctx, c.req.valid('json').targetIds), 200);
  });

  app.openapi(updateResponseTargetRoute, async (c) => {
    const { workspaceId, responseTargetId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await updateResponseTarget(db, ctx, responseTargetId, c.req.valid('json')), 200);
  });

  app.openapi(deleteResponseTargetRoute, async (c) => {
    const { workspaceId, responseTargetId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    await deleteResponseTarget(db, ctx, responseTargetId);
    return c.body(null, 204);
  });
}
