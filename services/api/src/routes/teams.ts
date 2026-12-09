import { createTeamRoute, deleteTeamRoute, listRoutingRulesRoute, listTeamsRoute, replaceRoutingRulesRoute, updateTeamRoute } from '@openchat/api-contracts';
import { createTeam, deleteTeam, listRoutingRules, listTeams, replaceRoutingRules, updateTeam, workspaceContext } from '@openchat/core';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';

/** Teams (ADR-0031). */
export function registerTeamRoutes(app: App) {
  const scoped = async (c: Context<AppEnv>, workspaceId: string) => {
    const { db } = await authDeps(c.env);
    return { db, ctx: await workspaceContext(db, c.get('principal'), workspaceId) };
  };

  app.openapi(listTeamsRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listTeams(db, ctx), 200);
  });

  app.openapi(createTeamRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await createTeam(db, ctx, c.req.valid('json')), 201);
  });

  app.openapi(updateTeamRoute, async (c) => {
    const { workspaceId, teamId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await updateTeam(db, ctx, teamId, c.req.valid('json')), 200);
  });

  app.openapi(deleteTeamRoute, async (c) => {
    const { workspaceId, teamId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    await deleteTeam(db, ctx, teamId);
    return c.body(null, 204);
  });

  app.openapi(listRoutingRulesRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listRoutingRules(db, ctx), 200);
  });

  app.openapi(replaceRoutingRulesRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await replaceRoutingRules(db, ctx, c.req.valid('json')), 200);
  });
}
