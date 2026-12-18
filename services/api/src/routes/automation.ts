import {
  createAutomationRuleRoute,
  deleteAutomationRuleRoute,
  listAutomationRulesRoute,
  listAutomationRunsRoute,
  listConversationEventsRoute,
  moveFollowUpRuleRoute,
  reorderAutomationRulesRoute,
  updateAutomationRuleRoute,
} from '@openchat/api-contracts';
import {
  createAutomationRule,
  deleteAutomationRule,
  listAutomationRules,
  listAutomationRuns,
  listConversationEvents,
  moveFollowUpRule,
  reorderAutomationRules,
  updateAutomationRule,
  workspaceContext,
} from '@openchat/core';
import type { Context } from 'hono';
import { authDeps, type App, type AppEnv } from '../context';
import { refuseApiKey } from './auth';

const WRITE_REFUSED = 'Automation rules are changed by a signed-in person';

/** Automation rules (ADR-0040), and a conversation's timeline. API keys read rules; only people change them. */
export function registerAutomationRoutes(app: App) {
  const scoped = async (c: Context<AppEnv>, workspaceId: string) => {
    const { db } = await authDeps(c.env);
    return { db, ctx: await workspaceContext(db, c.get('principal'), workspaceId) };
  };

  app.openapi(listAutomationRulesRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listAutomationRules(db, ctx), 200);
  });

  app.openapi(createAutomationRuleRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await createAutomationRule(db, ctx, c.req.valid('json')), 201);
  });

  app.openapi(reorderAutomationRulesRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await reorderAutomationRules(db, ctx, c.req.valid('json').ruleIds), 200);
  });

  app.openapi(updateAutomationRuleRoute, async (c) => {
    const { workspaceId, automationRuleId: ruleId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await updateAutomationRule(db, ctx, ruleId, c.req.valid('json')), 200);
  });

  app.openapi(deleteAutomationRuleRoute, async (c) => {
    const { workspaceId, automationRuleId: ruleId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    await deleteAutomationRule(db, ctx, ruleId);
    return c.body(null, 204);
  });

  app.openapi(moveFollowUpRuleRoute, async (c) => {
    const { workspaceId, ruleId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    refuseApiKey(c, WRITE_REFUSED);
    return c.json(await moveFollowUpRule(db, ctx, ruleId), 200);
  });

  app.openapi(listAutomationRunsRoute, async (c) => {
    const { workspaceId, automationRuleId: ruleId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await listAutomationRuns(db, ctx, ruleId), 200);
  });

  app.openapi(listConversationEventsRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await listConversationEvents(db, ctx, conversationId), 200);
  });
}
