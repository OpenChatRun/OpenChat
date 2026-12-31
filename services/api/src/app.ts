import { sendsEmail } from './background';
import { googleClient, registerGoogleRoutes } from './routes/google';
import { registerSsoRoutes } from './routes/sso';
import { signInMethods } from './sso-settings';
import { OpenAPIHono } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { matchedRoutes } from 'hono/route';
import { getDiscoveryRoute, getHealthRoute, getSecurityTxtRoute, API_MINOR_VERSION, REALTIME_PROTOCOL_VERSION } from '@openchat/api-contracts';
import openapi from '@openchat/api-contracts/openapi.json';
import { getInstallation, openDatabase } from '@openchat/database';
import { AppError, createLogger, newId, securityTxt, software, toProblem } from '@openchat/shared';
import type { AppEnv } from './context';
import { registerAuthRoutes } from './routes/auth';
import { registerSetupRoutes } from './routes/setup';
import { registerConversationRoutes } from './routes/conversations';
import { registerRealtimeRoutes } from './routes/realtime';
import { registerWidgetRoutes } from './routes/widget';
import { registerAdminRoutes } from './routes/admin';
import { registerHealthRoutes } from './routes/health';
import { registerEmailRoutes } from './routes/email';
import { registerSavedReplyRoutes } from './routes/saved-replies';
import { registerTeamRoutes } from './routes/teams';
import { registerAutomationRoutes } from './routes/automation';
import { registerTargetRoutes } from './routes/targets';
import { registerPushRoutes } from './routes/push';
import { registerWorkspaceRoutes } from './routes/workspaces';
import { registerWebhookRoutes } from './routes/webhooks';
import { registerSlackRoutes } from './routes/slack';
import { registerAssistantRoutes } from './routes/assistant';
import { registerHelpRoutes } from './routes/help';
import { registerHelpPublicRoutes } from './routes/help-public';
import { registerEmailChannelRoutes } from './routes/email-channel';
import { registerMcpRoutes } from './routes/mcp';
import { registerMessengerRoutes } from './routes/messenger';
import { registerTelegramRoutes } from './routes/telegram';
import { registerWhatsAppRoutes } from './routes/whatsapp';
import { discoveryRelay } from './push/relay-client';
import { HSTS, isLocalHost } from './app-headers';
import { capBody, limitOpenRequests } from './request-limits';
import { requireAccess } from './access';
import { isInternal } from './routes/auth';
import type { FaultReporter } from './faults';

const OVERLOAD_RETRY_SECONDS = 2;

/** D1's message is the only signal it gives. Seen on real D1, and listed in cloudflare-validation.md. */
function isDatabaseOverload(error: Error): boolean {
  return /D1.*overloaded/i.test(error.message);
}

export { HSTS };

/** Hono throws this, before our own checks, for a body that cannot be read at all, such as broken JSON. The sender's mistake, not a fault. */
const malformed = (error: Error) => error instanceof HTTPException && error.status === 400;

/** `onFault` hears of each error nothing expected, for a deployment built on this one. Nothing here sends them anywhere. */
export function createApp({ onFault }: { onFault?: FaultReporter } = {}) {
  const app = new OpenAPIHono<AppEnv>({
    // A contract violation in a request is a client error with a stable shape.
    defaultHook: (result) => {
      if (!result.success) {
        throw new AppError(400, 'validation_failed', 'The request is invalid', {
          fields: result.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
        });
      }
      return undefined;
    },
  });

  // Passwords, tokens and messages never travel in the clear: a request over plain HTTP is sent to HTTPS before
  // anything reads it. 308 keeps the method. The operator should also turn on "Always Use HTTPS" at Cloudflare,
  // which covers the dashboard's static files too, since those never reach this Worker.
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    if (url.protocol === 'http:' && !isLocalHost(url.hostname)) {
      url.protocol = 'https:';
      return c.redirect(url.toString(), 308);
    }
    return next();
  });

  app.use('*', async (c, next) => {
    const supplied = c.req.header('x-request-id');
    // A client-supplied ID ends up in logs, so it is constrained rather than trusted.
    const requestId = supplied && /^[A-Za-z0-9_-]{1,64}$/.test(supplied) ? supplied : newId('request');
    const log = createLogger({ requestId, method: c.req.method, route: new URL(c.req.url).pathname });
    c.set('requestId', requestId);
    c.set('log', log);
    await next();
    c.header('x-request-id', requestId);
    log.info('request', { status: c.res.status });
  });

  // Before anything reads the request: with the lock on, a staff route answers only what Cloudflare Access let through (ADR-0048).
  app.use('*', requireAccess(isInternal));

  app.use('*', capBody(isInternal));

  app.onError((error, c) => {
    const requestId = c.get('requestId') ?? 'unknown';
    // D1 rolled the batch back, or a later read failed after it committed. Either way a retry with the same
    // clientMessageId gets the right answer, so tell clients to retry rather than report a fault.
    const overloaded = isDatabaseOverload(error);
    const known = overloaded ? new AppError(503, 'overloaded', 'Too busy just now. Please try again', { retryAfterSeconds: OVERLOAD_RETRY_SECONDS }) : malformed(error) ? new AppError(400, 'validation_failed', 'The request is invalid') : error;
    const problem = toProblem(known, requestId);
    // An AppError is a decision the code made. Only surprises are logged as errors.
    if (overloaded) createLogger({ requestId }).warn('database_overloaded', { status: problem.status });
    else if (!(known instanceof AppError)) {
      createLogger({ requestId }).error('unhandled_error', { errorName: error.name, status: problem.status });
      // The route as it is written, such as /conversations/{id}: an address can name a person or hold a token.
      onFault?.(error, { area: 'request', name: `${c.req.method} ${matchedRoutes(c).findLast((route) => !route.path.endsWith('*'))?.path ?? 'unknown'}` });
    }
    const retryAfter = known instanceof AppError ? known.details?.retryAfterSeconds : undefined;
    return c.newResponse(JSON.stringify(problem), problem.status as 500, {
      'content-type': 'application/problem+json',
      'x-request-id': requestId,
      ...(typeof retryAfter === 'number' ? { 'retry-after': String(retryAfter) } : {}),
    });
  });

  app.notFound((c) => {
    const problem = toProblem(new AppError(404, 'not_found', 'Not found'), c.get('requestId') ?? 'unknown');
    return c.newResponse(JSON.stringify(problem), 404, { 'content-type': 'application/problem+json' });
  });

  app.openapi(getHealthRoute, (c) => c.json({ status: 'ok' as const }, 200));

  app.openapi(getDiscoveryRoute, async (c) => {
    await limitOpenRequests(c);
    const installation = await getInstallation(openDatabase(c.env.DB));
    if (!installation) throw new AppError(503, 'not_initialized', 'This installation has not been initialised');
    return c.json(
      {
        installationId: installation.id,
        name: installation.name,
        api: { versions: ['v1'], minor: API_MINOR_VERSION },
        realtime: { protocolVersions: [REALTIME_PROTOCOL_VERSION] },
        relay: discoveryRelay(c.env, installation.relayDisconnectedId),
        // Accounts come only from an installation admin. See ADR-0016. Ways to sign in: ADR-0025.
        auth: { signup: 'invite_only' as const, methods: signInMethods(c.env, { emailCode: sendsEmail(c.env), google: googleClient(c.env) !== null }) },
        software: software({ version: c.env.OPENCHAT_VERSION, sourceUrl: c.env.SOURCE_URL }),
      },
      200,
    );
  });

  // Set after the handler, so that it also covers error responses. These can carry tokens or personal data.
  app.use('/api/*', async (c, next) => {
    await next();
    // The headers of an upgrade answer belong to the socket, and cannot be changed.
    if (c.res.status === 101) return;
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
    c.header('strict-transport-security', HSTS);
  });

  registerSetupRoutes(app);
  registerAuthRoutes(app);
  registerGoogleRoutes(app);
  registerSsoRoutes(app);
  registerWorkspaceRoutes(app);
  registerWebhookRoutes(app);
  registerSlackRoutes(app);
  registerAssistantRoutes(app);
  registerHelpRoutes(app);
  registerPushRoutes(app);
  registerEmailRoutes(app);
  registerSavedReplyRoutes(app);
  registerTeamRoutes(app);
  registerAutomationRoutes(app);
  registerTargetRoutes(app);
  registerAdminRoutes(app);
  registerWhatsAppRoutes(app);
  registerMessengerRoutes(app);
  registerTelegramRoutes(app);
  registerEmailChannelRoutes(app);
  registerHealthRoutes(app);
  registerConversationRoutes(app);
  registerWidgetRoutes(app);
  registerRealtimeRoutes(app);
  registerHelpPublicRoutes(app);
  registerMcpRoutes(app);

  app.get('/api/v1/openapi.json', (c) => c.json(openapi));

  // RFC 9116. Only when the operator has set a contact, with oc deploy --security-contact.
  app.openapi(getSecurityTxtRoute, (c) => {
    const body = securityTxt({ contact: c.env.SECURITY_CONTACT, policy: c.env.SECURITY_POLICY, canonical: `${new URL(c.req.url).origin}/.well-known/security.txt`, now: new Date(), subject: 'installation' });
    if (!body) return c.text('Not found', 404);
    return c.text(body, 200, { 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
  });

  return app;
}
