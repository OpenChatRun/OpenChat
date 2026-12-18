/**
 * Slack (ADR-0039), for supervisors: Add to Slack, a channel per website, and Disconnect. Each is for a
 * signed-in person, never an API key: a connection made with a key would outlive the key. Add to Slack's return
 * address has no bearer token; its state, used once, says whose it is, and must match this browser's cookie.
 * Slack's own addresses, for events and button presses (step 3), are in ../slack-events.ts.
 */
import {
  disconnectSlackRoute,
  getSlackRoute,
  listSlackChannelsRoute,
  receiveSlackEventsRoute,
  receiveSlackInteractionsRoute,
  setSlackChannelRoute,
  slackOAuthCallbackRoute,
  startSlackConnectRoute,
} from '@openchat/api-contracts';
import { disconnectSlack, finishSlackConnect, getSlack, listSlackChannels, setSlackChannel, SLACK_STATE_MS, startSlackConnect, workspaceContext } from '@openchat/core';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { App, AppEnv } from '../context';
import { slackDeps } from '../slack';
import { receiveSlackEvents, receiveSlackInteractions } from '../slack-events';
import { refuseApiKey } from './auth';

const SLACK_BY_PEOPLE = 'Slack is connected and changed by a signed-in person';
/** `__Host-`: no other host, such as a sibling subdomain, can plant its own state. */
const STATE_COOKIE = '__Host-oc_slack';

async function scoped(c: Context<AppEnv>, workspaceId: string) {
  refuseApiKey(c, SLACK_BY_PEOPLE);
  const deps = await slackDeps(c.env);
  return { deps, ctx: await workspaceContext(deps.db, c.get('principal'), workspaceId) };
}

export function registerSlackRoutes(app: App) {
  app.openapi(getSlackRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await getSlack(deps, ctx), 200);
  });

  app.openapi(startSlackConnectRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    const { url, state } = await startSlackConnect(deps, ctx, c.get('principal').userId);
    // Lax, not Strict: it must come back with Slack's top-level redirect to the callback.
    setCookie(c, STATE_COOKIE, state, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: SLACK_STATE_MS / 1000 });
    return c.json({ url }, 200);
  });

  app.openapi(slackOAuthCallbackRoute, async (c) => {
    const browserState = getCookie(c, STATE_COOKIE) ?? null;
    deleteCookie(c, STATE_COOKIE, { path: '/', secure: true });
    let outcome: string;
    try {
      outcome = await finishSlackConnect(await slackDeps(c.env), c.req.valid('query'), browserState);
    } catch (error) {
      c.get('log').warn('slack_connect_failed', { errorName: (error as Error).name });
      outcome = 'failed';
    }
    return c.redirect(`/integrations?slack=${outcome}`, 302) as never;
  });

  // Nothing is read until the signature is checked.
  app.openapi(receiveSlackEventsRoute, (c) => receiveSlackEvents(c) as never);
  app.openapi(receiveSlackInteractionsRoute, (c) => receiveSlackInteractions(c) as never);

  app.openapi(listSlackChannelsRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listSlackChannels(deps, ctx), 200);
  });

  app.openapi(setSlackChannelRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { deps, ctx } = await scoped(c, workspaceId);
    return c.json(await setSlackChannel(deps, ctx, websiteId, c.req.valid('json').channelId), 200);
  });

  app.openapi(disconnectSlackRoute, async (c) => {
    const { deps, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    await disconnectSlack(deps, ctx);
    return c.body(null, 204);
  });
}
