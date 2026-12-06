/** A website's address for email forwarded from its support address (ADR-0030). Installation admins only, as Messenger's. */
import { deleteEmailChannelRoute, getEmailChannelRoute, newEmailChannelAddressRoute, saveEmailChannelRoute } from '@openchat/api-contracts';
import { adminContext, deleteEmailChannel, getEmailChannel, newEmailChannelAddress, saveEmailChannel } from '@openchat/core';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { inboxBase } from '../email/channel';

export function registerEmailChannelRoutes(app: App) {
  async function admin(c: Context<AppEnv>) {
    const { db } = await authDeps(c.env);
    return { deps: { db, inbox: inboxBase(c.env) }, ctx: await adminContext(db, c.get('principal')) };
  }

  app.openapi(getEmailChannelRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await getEmailChannel(deps, ctx, workspaceId, websiteId), 200);
  });

  app.openapi(saveEmailChannelRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await saveEmailChannel(deps, ctx, workspaceId, websiteId, c.req.valid('json')), 200);
  });

  app.openapi(newEmailChannelAddressRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    return c.json(await newEmailChannelAddress(deps, ctx, workspaceId, websiteId), 200);
  });

  app.openapi(deleteEmailChannelRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await admin(c);
    await deleteEmailChannel(deps, ctx, workspaceId, websiteId);
    return c.body(null, 204);
  });
}
