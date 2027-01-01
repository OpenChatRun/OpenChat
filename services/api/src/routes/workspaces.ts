import { createApiKeyRoute, listApiKeysRoute, revokeApiKeyRoute, getInboxSummaryRoute, getSetupProgressRoute, getWorkspaceRoute, listMembersRoute, listWebsitesRoute, updateMyMembershipRoute } from '@openchat/api-contracts';
import { createApiKey, listApiKeys, revokeApiKey, getWorkspace, inboxSummary, listMembers, listWebsites, setMyAway, setupProgress, widgetCreditFor, workspaceContext } from '@openchat/core';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { shareOutWaiting } from '../auto-assign';
import { dispatchOutboxRows } from '../dispatch';
import { refuseApiKey, requireWorkspaceAuth } from './auth';
import { AppError } from '@openchat/shared';

/** Deps plus proof of membership. Every route under a workspace ID starts here. */
async function scoped(c: Context<AppEnv>, workspaceId: string) {
  const deps = await authDeps(c.env);
  return { deps, ctx: await workspaceContext(deps.db, c.get('principal'), workspaceId) };
}

export function registerWorkspaceRoutes(app: App) {
  // By prefix, so a route added here later cannot forget authentication.
  app.use('/api/v1/workspaces', requireWorkspaceAuth);
  app.use('/api/v1/workspaces/*', requireWorkspaceAuth);

  // API keys (ADR-0033). The middleware refuses these routes to a key, and each route checks again.
  app.openapi(listApiKeysRoute, async (c) => {
    refuseApiKey(c);
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json({ available: c.env.API_KEYS !== 'off', mcp: c.env.MCP !== 'off', ...(await listApiKeys(deps.db, ctx, { everyone: c.req.valid('query').everyone })) }, 200);
  });

  app.openapi(createApiKeyRoute, async (c) => {
    refuseApiKey(c);
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    if (c.env.API_KEYS === 'off') throw new AppError(404, 'api_keys_off', 'API keys are turned off on this installation');
    return c.json(await createApiKey(deps.db, ctx, { ...c.req.valid('json'), sessionId: c.get('principal').sessionId }), 201);
  });

  app.openapi(revokeApiKeyRoute, async (c) => {
    refuseApiKey(c);
    const { workspaceId, apiKeyId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    await revokeApiKey(deps.db, ctx, apiKeyId);
    return c.body(null, 204);
  });

  app.openapi(getWorkspaceRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await getWorkspace(deps.db, ctx), 200);
  });

  app.openapi(listMembersRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listMembers(deps.db, ctx, c.req.valid('query')), 200);
  });

  app.openapi(updateMyMembershipRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    const away = c.req.valid('json').away;
    const result = await setMyAway(deps.db, ctx, away);
    // Back from Away: the conversations waiting in their teams are shared out (ADR-0031).
    if (!away) c.executionCtx.waitUntil(shareOutWaiting(c.env, ctx.workspaceId, [ctx.memberId], (rows) => dispatchOutboxRows(c.env, rows)));
    return c.json(result, 200);
  });

  app.openapi(getInboxSummaryRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await inboxSummary(deps.db, ctx), 200);
  });

  app.openapi(getSetupProgressRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await setupProgress(deps.db, ctx), 200);
  });

  app.openapi(listWebsitesRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json({ ...(await listWebsites(deps.db, ctx)), widgetCredit: await widgetCreditFor(deps.db, ctx.workspaceId, c.env.WIDGET_CREDIT) }, 200);
  });
}
