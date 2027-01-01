import { createRoute, z } from '@hono/zod-openapi';
import { NOTIFICATION_EVENTS } from '@openchat/notification-protocol';
import { page, PaginationQuery, problemResponse } from './common';
import { AssistantMessageSchema, AssistantStateSchema, ConversationPrioritySchema, ConversationStatusSchema, GreetingRefSchema, MentionsSchema, OriginalSchema, ResponseTargetsStateSchema, VisitorWireMessageSchema } from './realtime';

export const HealthSchema = z.object({ status: z.literal('ok') }).openapi('Health');

export const getHealthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['discovery'],
  security: [], // Deliberately public.
  operationId: 'getHealth',
  summary: 'Liveness only. Exposes no configuration.',
  responses: {
    200: { description: 'Healthy', content: { 'application/json': { schema: HealthSchema } } },
    default: problemResponse,
  },
});

export const DiscoverySchema = z
  .object({
    installationId: z.string(),
    name: z.string(),
    api: z.object({ versions: z.array(z.string()), minor: z.number().int() }),
    realtime: z.object({ protocolVersions: z.array(z.number().int()) }),
    relay: z
      .object({
        id: z.string(),
        url: z.string(),
        bundleIds: z.array(z.string()),
        publicKeys: z.array(z.object({ id: z.string(), alg: z.literal('Ed25519'), key: z.string() })),
      })
      .nullable()
      .openapi({ description: 'Compared by the app with its build-time allowlist, and read by the relay to prove domain control.' }),
    auth: z.object({
      signup: z.enum(['invite_only', 'open']),
      methods: z
        .object({
          password: z.boolean(),
          emailCode: z.boolean().openapi({ description: 'A code sent by email, with POST /auth/code/request and /auth/code/verify. Only where the installation sends email.' }),
          google: z.boolean().openapi({ description: 'Continue with Google, from GET /auth/google/start. Only where the operator set up a Google client.' }),
          sso: z
            .object({ name: z.string() })
            .nullable()
            .optional()
            .openapi({ description: "Single sign-on with the operator's identity provider (ADR-0050), from GET /auth/sso/start. `name` is what its button says after \"Continue with\". Null where there is none. When it is the only way in, the others are false. From API minor 48." }),
        })
        .optional()
        .openapi({ description: 'Ways to sign in (ADR-0025). Absent before API minor 4, where only passwords exist.' }),
    }),
    software: z
      .object({
        name: z.literal('OpenChat'),
        version: z.string().nullable().openapi({ description: 'The release deployed with oc deploy. Null if unknown.' }),
        license: z.literal('AGPL-3.0-or-later'),
        source: z.string().openapi({ description: "Where users can get this installation's source code, as the AGPL asks. The operator's own, or the project's at this release." }),
      })
      .optional()
      .openapi({ description: 'What this installation runs, and where its source is. Absent from installations older than 0.3.0. See docs/operations/licensing.md.' }),
  })
  .openapi('Discovery');

export const getDiscoveryRoute = createRoute({
  method: 'get',
  path: '/.well-known/openchat.json',
  tags: ['discovery'],
  security: [], // Deliberately public.
  operationId: 'getDiscovery',
  summary: 'Describe this installation and its compatibility',
  responses: {
    200: { description: 'Discovery document', content: { 'application/json': { schema: DiscoverySchema } } },
    default: problemResponse,
  },
});

export const getSecurityTxtRoute = createRoute({
  method: 'get',
  path: '/.well-known/security.txt',
  tags: ['discovery'],
  security: [], // Deliberately public.
  operationId: 'getSecurityTxt',
  summary: "The operator's contact for security reports, per RFC 9116. 404 until the operator sets one",
  responses: {
    200: { description: 'security.txt', content: { 'text/plain': { schema: z.string() } } },
    404: { description: 'The operator has not set a security contact' },
  },
});

/**
 * Raised when the API gains something a client must know is there before using it. An unknown query parameter is
 * ignored, so a client cannot tell from the answer alone.
 *
 * - 1: `q` on listConversations, and `lastMessage` and `visitorReadSeq` on a conversation.
 * - 2: `away` on a member with updateMyMembership, and getInboxSummary.
 * - 3: saved replies.
 * - 4: `auth.methods` in discovery, sign-in codes and Google (ADR-0025).
 * - 5: WhatsApp connections on websites (ADR-0026).
 * - 6: `channel` on a conversation, and `whatsapp` on a message (ADR-0026).
 * - 7: replies on WhatsApp: `whatsappWindowEndsAt` on a conversation, `whatsapp.delivery` and `whatsapp.error` on a
 *   message, and retrying a failed reply (ADR-0026 step 3).
 * - 8: Messenger connections on websites (ADR-0027).
 * - 9: `messenger` as a conversation's `channel`, and `messenger` on a message (ADR-0027 step 2).
 * - 10: replies on Messenger: `messengerWindowEndsAt` on a conversation, `messenger.delivery`, `messenger.error` and
 *   `messenger.echo` on a message, and retryMessengerMessage (ADR-0027 step 3).
 * - 11: `instagram` on a Messenger connection, to turn on Instagram direct messages (ADR-0028).
 * - 12: `instagram` as a conversation's `channel`, `messenger` on its messages, and `instagram` in contact export
 *   (ADR-0028 step 2).
 * - 13: replies on Instagram: `messengerWindowEndsAt` and `messenger.delivery` on Instagram conversations, 409
 *   `instagram_window_closed`, and retryMessengerMessage for them (ADR-0028 step 3).
 * - 14: email channels on websites, `email` as a conversation's `channel`, and `cc` and `proven` on a message's
 *   `email` (ADR-0030 step 2).
 * - 15: spam and replies by email (ADR-0030 step 3): `spamAt` on email conversations, `spam` in listConversations and
 *   updateConversation, `delivery` and `error` on a message's `email`, and retryEmailMessage.
 * - 16: teams (ADR-0031 step 1): the team routes, `teamId` on a conversation and in updateConversation, and `team`
 *   in listConversations.
 * - 17: routing rules (ADR-0031 step 2): listRoutingRules and replaceRoutingRules. New conversations may start with a
 *   `teamId`.
 * - 18: automatic assignment (ADR-0031 step 3): teams carry `autoAssign` and `assignLimit`, and getAnalytics takes
 *   `team`. A conversation may be assigned by OpenChat, with no member as the actor.
 * - 19: greetings (ADR-0032 part 1): `greetings` in a website's settings, `greetingId` in createVisitorConversation
 *   and sendVisitorMessage, `greeting` on a message, and `greetings` in getAnalytics.
 * - 20: visitors on the site (ADR-0032 part 2): `showVisitors` in a website's settings, `siteVisitors` in the
 *   bootstrap, connectSiteVisitors, listSiteVisitors, and the hub's `site_visitor.*` frames.
 * - 21: writing to a visitor (ADR-0032 part 3): writeToSiteVisitor, `canWrite` on a site visitor, `invites` in
 *   connectSiteVisitors, its `invite` frame, and `invite` in createVisitorConversation and sendVisitorMessage.
 * - 22: API keys (ADR-0033 step 1): listApiKeys, createApiKey and revokeApiKey. A key in `Authorization: Bearer`
 *   works on its workspace's routes.
 * - 23: webhooks (ADR-0033 step 2): listWebhooks, createWebhook, updateWebhook, deleteWebhook, rollWebhookSecret,
 *   pingWebhook, listWebhookAttempts and resendWebhookAttempt.
 * - 24: WhatsApp templates (ADR-0034): listWhatsAppTemplates, sendWhatsAppTemplate, startWhatsAppTemplate, `template` in a message's
 *   `whatsapp`, and `whatsappTemplates` in getAnalytics.
 * - 25: invitations (OpenChat Cloud's private ADR-0003): listInvitations, createInvitation, withdrawInvitation,
 *   resendInvitation, assignInvitation, unassignInvitation and acceptInvitation. A self-hosted installation answers
 *   listInvitations with `available: false`, and the others with 404.
 * - 26: Arabic and Hebrew (ADR-0035): `ar` and `he` in a website's `language`, in AppLanguage, and as help centre
 *   languages.
 * - 27: Telegram (ADR-0036 step 1): getTelegram, saveTelegram and deleteTelegram, `telegram` as a conversation's
 *   `channel` and in routing rules, `telegram` on a message, and `telegram` in contact export.
 * - 28: replies on Telegram (ADR-0036 step 2): `telegramBlocked` on a conversation, `telegram.delivery` and
 *   `telegram.error` on a message, 409 `telegram_blocked`, and retryTelegramMessage.
 * - 29: merging contacts (ADR-0037 step 1): mergeContact, `mergedIntoContactId` on a contact, `mergedFrom` in contact
 *   export, 409 `contact_merged`, `contact_merge_same`, `contact_merge_email_conflict` and
 *   `contact_merge_channel_conflict`, `q` in listContacts also matching phone numbers, and the `contact.merged`
 *   webhook event.
 * - 30: possible duplicates (ADR-0037 step 2): listContactDuplicates and markContactsNotDuplicate.
 * - 31: Slack (ADR-0039 step 2): getSlack, startSlackConnect, listSlackChannels, setSlackChannel, disconnectSlack, and
 *   Add to Slack's return address, slackOAuthCallback.
 * - 32: answering from Slack (ADR-0039 step 3): receiveSlackEvents and receiveSlackInteractions, Slack's own
 *   addresses for events and button presses, checked with the app's signing secret.
 * - 33: automation rules (ADR-0040 step 1): listAutomationRules, createAutomationRule, updateAutomationRule,
 *   deleteAutomationRule, reorderAutomationRules and listAutomationRuns; listConversationEvents; and `automation` on
 *   an internal note a rule wrote.
 * - 34: automation rules, step 2 (ADR-0040): the `conversation_quiet` and `waiting_for_customer` triggers with
 *   `afterMinutes`; the `send_message` and `send_follow_up_email` actions; `automation` on a message a rule sent;
 *   moveFollowUpRule. The follow-up rule routes are deprecated, and keep working.
 * - 35: response-time targets (ADR-0041 step 1): listResponseTargets, createResponseTarget, updateResponseTarget,
 *   deleteResponseTarget and reorderResponseTargets; `responseTargets` on a conversation; `sort=due` and
 *   `overdue=true` in listConversations; the `target_met` and `target_missed` conversation events; and the
 *   `conversation.targets` realtime frame.
 * - 36: response-time targets, step 2 (ADR-0041): the `target_missed` automation trigger with `warningMinutes` and the
 *   `target_kind` condition; the `conversation.target_missed` webhook event; and `responseTargets` in getAnalytics.
 * - 37: chatbot flows (ADR-0042 step 1): listFlows, createFlow, updateFlow, deleteFlow and listFlowRuns; the
 *   `start_flow` automation action; `flow` on a message; `flowChoice` in sendVisitorMessage.
 * - 38: chatbot flows before the conversation (ADR-0042 step 2): `flowId` on a greeting, `welcomeFlowId` in a
 *   website's settings, `flowOpenings` in the widget's bootstrap, `welcomeFlow` and `flowChoice` in
 *   createVisitorConversation, `welcomeFlow` in sendVisitorMessage, and getFlowStats.
 * - 39: `overdue`, `spam` and `teams` in getInboxSummary.
 * - 40: getSetupProgress; rewriteReply; listContactConversations; `notes` and `repliesByEmail` on a contact; `hours` and `previous` in getAnalytics; `mentions` on an internal note; blockContact, `blockedAt` on a contact, and `blocked` in listContacts.
 * - 41: a note's `mentions` are also sent to phones, as the `mention` event of the notification preferences.
 * - 42: `website` in listConversations, and `websites` in getInboxSummary.
 * - 43: `phone` in updateVisitorProfile.
 * - 44: AI assistants (ADR-0047): the MCP server at /mcp, with its OAuth routes; and `connection` on an API key.
 * - 45: `storageDays` in getRetention and setRetention (ADR-0049): old conversations' messages move to file storage.
 * - 46: `inStorage` on a message in listMessages (ADR-0049).
 * - 47: `storageDays` may be absent from getRetention and setRetention, when the installation does not offer it.
 * - 48: single sign-on (ADR-0050): `sso` in discovery's sign-in methods, `ssoLinked` on a person, and unlinkPersonSso.
 * - 49: single sign-on in the phone app: `client`, `app_redirect` and `app_challenge` in startSso, and exchangeSsoCode.
 * - 50: the widget's "Powered by OpenChat" line (ADR-0051): `hideCredit` in a website's settings, `credit` in the
 *   bootstrap, and `widgetCredit` in listWebsites and listAdminWebsites.
 */
export const API_MINOR_VERSION = 50;

// ---------- Authentication ----------

export const SafeName = z.string().trim().min(1).max(100).regex(/^\P{Cc}*$/u, 'Must not contain control characters');
const Email = z.string().trim().max(320).pipe(z.email());

/** What a website says about its visitor, such as a customer number or a plan. See docs/architecture/widget.md. */
export const VISITOR_ATTRIBUTE_LIMITS = { entries: 20, keyChars: 40, valueChars: 255 } as const;
const NoControl = /^\P{Cc}*$/u;
export const VisitorAttributesSchema = z
  .record(
    z.string().min(1).max(VISITOR_ATTRIBUTE_LIMITS.keyChars).regex(NoControl, 'Must not contain control characters'),
    z.union([z.string().max(VISITOR_ATTRIBUTE_LIMITS.valueChars).regex(NoControl, 'Must not contain control characters'), z.number(), z.boolean()]),
  )
  .refine((value) => Object.keys(value).length <= VISITOR_ATTRIBUTE_LIMITS.entries, `At most ${VISITOR_ATTRIBUTE_LIMITS.entries} entries`)
  .openapi('VisitorAttributes', { description: 'Up to 20 entries. A name has up to 40 characters, and a value is text of up to 255 characters, a number, or true or false.', example: { customerId: 'C-1042', plan: 'Pro', paying: true } });
const bearer = [{ bearerAuth: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });

export const TokenPairSchema = z
  .object({
    accessToken: z.string(),
    accessTokenExpiresAt: z.string(),
    refreshToken: z.string().optional().openapi({ description: 'Mobile only. Dashboard clients receive an HttpOnly cookie instead.' }),
  })
  .openapi('TokenPair');

export const RoleSchema = z.enum(['supervisor', 'agent']).openapi('Role');

export const WorkspaceSchema = z.object({ id: z.string(), name: z.string(), slug: z.string(), createdAt: z.string() }).openapi('Workspace');

/** The languages OpenChat itself speaks: the dashboard's, the apps' and the widget's. */
export const AppLanguageSchema = z.enum(['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'ar', 'he']).openapi('AppLanguage');
/** A BCP 47 language tag, such as `de`, `pt-BR` or `zh-Hant`. */
export const LanguageTagSchema = z
  .string()
  .max(35)
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,4}$/, 'A language tag, such as de or pt-BR')
  .openapi('LanguageTag', { example: 'pt-BR' });

export const MeSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    language: AppLanguageSchema.nullable().openapi({ description: 'The language they read (ADR-0024), the same in every workspace. Null until a client sets it.' }),
    isInstallationAdmin: z.boolean(),
    memberships: z.array(z.object({ memberId: z.string(), role: RoleSchema, workspace: WorkspaceSchema })),
  })
  .openapi('Me');

export const loginRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/login',
  tags: ['auth'],
  operationId: 'login',
  summary: 'Sign in with email and password',
  security: [],
  request: {
    body: {
      required: true,
      ...json(
        z.strictObject({
          email: Email,
          password: z.string().min(1).max(1024),
          clientType: z.enum(['dashboard', 'mobile']),
          clientLabel: z.string().max(100).optional(),
        }),
      ),
    },
  },
  responses: { 200: { description: 'Session created', ...json(TokenPairSchema) }, default: problemResponse },
});

export const refreshRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/refresh',
  tags: ['auth'],
  operationId: 'refreshSession',
  summary: 'Rotate a refresh token. Reuse of an old token revokes the session.',
  security: [],
  request: {
    body: { required: false, ...json(z.strictObject({ refreshToken: z.string().max(256).optional() })) },
  },
  responses: { 200: { description: 'New tokens', ...json(TokenPairSchema) }, default: problemResponse },
});

export const logoutRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/logout',
  tags: ['auth'],
  operationId: 'logout',
  summary: 'Revoke the current session',
  security: bearer,
  responses: { 204: { description: 'Revoked' }, default: problemResponse },
});

export const requestLoginCodeRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/code/request',
  tags: ['auth'],
  operationId: 'requestLoginCode',
  summary: 'Email a sign-in code. Always returns 202, whether or not the account exists. 409 where the installation sends no email',
  security: [],
  request: { body: { required: true, ...json(z.strictObject({ email: Email })) } },
  responses: { 202: { description: 'Accepted' }, default: problemResponse },
});

export const loginWithCodeRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/code/verify',
  tags: ['auth'],
  operationId: 'loginWithCode',
  summary: 'Sign in with the code that was emailed. A code works once, for 10 minutes, and stops after 5 wrong tries',
  security: [],
  request: {
    body: {
      required: true,
      ...json(
        z.strictObject({
          email: Email,
          code: z.string().trim().regex(/^\d{6}$/, 'Six digits'),
          clientType: z.enum(['dashboard', 'mobile']),
          clientLabel: z.string().max(100).optional(),
        }),
      ),
    },
  },
  responses: { 200: { description: 'Session created', ...json(TokenPairSchema) }, default: problemResponse },
});

/** What the phone app adds to a sign-in through the browser. */
const AppReturnQuery = {
  app_redirect: z.string().max(200).optional().openapi({ description: 'For client=mobile: the app\'s verified return address, https://www.openchat.run/app/google-return (ADR-0038). Nothing else is accepted' }),
  app_challenge: z.string().regex(/^[\w-]{43}$/).optional().openapi({ description: 'For client=mobile: base64url SHA-256 of the app\'s verifier' }),
};

const AppCodeBody = z.strictObject({ code: z.string().min(1).max(200), verifier: z.string().min(43).max(128), clientLabel: z.string().max(100).optional() });

export const googleStartRoute = createRoute({
  method: 'get',
  path: '/api/v1/auth/google/start',
  tags: ['auth'],
  operationId: 'startGoogleSignIn',
  summary: 'Open in a browser to continue with Google. The phone app passes its return address and its own PKCE challenge',
  security: [],
  request: {
    query: z.object({
      client: z.enum(['dashboard', 'mobile']),
      ...AppReturnQuery,
    }),
  },
  responses: { 302: { description: 'To Google' }, default: problemResponse },
});

export const googleCallbackRoute = createRoute({
  method: 'get',
  path: '/api/v1/auth/google/callback',
  tags: ['auth'],
  operationId: 'googleSignInCallback',
  summary: 'Where Google returns. The dashboard is signed in and sent to /; the phone app gets ?code=, or ?error= on failure',
  security: [],
  request: { query: z.object({ code: z.string().max(2048).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional() }) },
  responses: { 302: { description: 'To the dashboard or the app' } },
});

export const ssoStartRoute = createRoute({
  method: 'get',
  path: '/api/v1/auth/sso/start',
  tags: ['auth'],
  operationId: 'startSso',
  summary: "Open in a browser to sign in with the operator's identity provider. From API minor 49 the phone app passes its return address and its own PKCE challenge",
  security: [],
  request: { query: z.object({ client: z.enum(['dashboard', 'mobile']).optional().openapi({ description: 'The dashboard when absent' }), ...AppReturnQuery }) },
  responses: { 302: { description: 'To the identity provider, or back where it started, with ?signin= or to the app with ?error=, if it cannot be reached' }, default: problemResponse },
});

export const ssoCallbackRoute = createRoute({
  method: 'get',
  path: '/api/v1/auth/sso/callback',
  tags: ['auth'],
  operationId: 'ssoCallback',
  summary: 'Where the identity provider returns. The dashboard is signed in and sent to /; the phone app gets ?code=, or ?error= on failure',
  security: [],
  request: { query: z.object({ code: z.string().max(8192).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional() }) },
  responses: { 302: { description: 'To the dashboard or the app' } },
});

export const ssoExchangeRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/sso/exchange',
  tags: ['auth'],
  operationId: 'exchangeSsoCode',
  summary: 'For the phone app: trade the code from its return address, with its PKCE verifier, for tokens. A code works once, for 60 seconds',
  security: [],
  request: { body: { required: true, ...json(AppCodeBody) } },
  responses: { 200: { description: 'Session created', ...json(TokenPairSchema) }, default: problemResponse },
});

export const googleExchangeRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/google/exchange',
  tags: ['auth'],
  operationId: 'exchangeGoogleCode',
  summary: 'For the phone app: trade the code from its return address, with its PKCE verifier, for tokens. A code works once, for 60 seconds',
  security: [],
  request: {
    body: {
      required: true,
      ...json(AppCodeBody),
    },
  },
  responses: { 200: { description: 'Session created', ...json(TokenPairSchema) }, default: problemResponse },
});

export const requestPasswordResetRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/password-reset/request',
  tags: ['auth'],
  operationId: 'requestPasswordReset',
  summary: 'Always returns 202, whether or not the account exists',
  security: [],
  request: { body: { required: true, ...json(z.strictObject({ email: Email })) } },
  responses: { 202: { description: 'Accepted' }, default: problemResponse },
});

export const confirmPasswordResetRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/password-reset/confirm',
  tags: ['auth'],
  operationId: 'confirmPasswordReset',
  summary: 'Set a new password. Revokes all sessions for the user.',
  security: [],
  request: { body: { required: true, ...json(z.strictObject({ token: z.string().max(256), password: z.string().min(10).max(1024) })) } },
  responses: { 204: { description: 'Password changed' }, default: problemResponse },
});

// ---------- First-time setup (ADR-0020) ----------

export const SetupStatusSchema = z
  .object({
    status: z.enum(['ready', 'needed', 'unconfigured']).openapi({
      description: '`ready` once the installation exists. `needed` while it waits for its first admin. `unconfigured` when it has no installation and no SETUP_CODE secret, so only `oc deploy` can set it up.',
    }),
  })
  .openapi('SetupStatus');

export const getSetupRoute = createRoute({
  method: 'get',
  path: '/api/v1/setup',
  tags: ['setup'],
  security: [], // Deliberately public.
  operationId: 'getSetup',
  summary: 'Whether this installation still needs its first admin',
  responses: { 200: { description: 'Setup status', ...json(SetupStatusSchema) }, default: problemResponse },
});

export const completeSetupRoute = createRoute({
  method: 'post',
  path: '/api/v1/setup',
  tags: ['setup'],
  security: [], // Deliberately public. Guarded by the setup code, and gone once it has been used.
  operationId: 'completeSetup',
  summary: 'Create the installation and its first admin, once, with the setup code chosen at deploy. 404 afterwards',
  request: {
    body: {
      required: true,
      ...json(
        z.strictObject({
          setupCode: z.string().min(1).max(256),
          name: SafeName.openapi({ description: 'The company. Names the installation and its first workspace.' }),
          ownerName: SafeName,
          email: Email,
          password: z.string().min(10).max(1024),
        }),
      ),
    },
  },
  responses: { 204: { description: 'Set up. Sign in with the email and password' }, default: problemResponse },
});

export const confirmEmailVerificationRoute = createRoute({
  method: 'post',
  path: '/api/v1/auth/email-verification/confirm',
  tags: ['auth'],
  operationId: 'confirmEmailVerification',
  summary: 'Confirm an email address',
  security: [],
  request: { body: { required: true, ...json(z.strictObject({ token: z.string().max(256) })) } },
  responses: { 204: { description: 'Verified' }, default: problemResponse },
});

export const getMeRoute = createRoute({
  method: 'get',
  path: '/api/v1/me',
  tags: ['auth'],
  operationId: 'getMe',
  summary: 'The current user and their workspace memberships',
  security: bearer,
  responses: { 200: { description: 'Current user', ...json(MeSchema) }, default: problemResponse },
});

export const updateMeRoute = createRoute({
  method: 'patch',
  path: '/api/v1/me',
  tags: ['auth'],
  operationId: 'updateMe',
  summary: 'Change the language the current user reads',
  description: 'Clients write it when the user chooses a language, and use it as the default on a new device. Translation is into this language (ADR-0024).',
  security: bearer,
  request: { body: { required: true, ...json(z.strictObject({ language: AppLanguageSchema })) } },
  responses: { 200: { description: 'Current user', ...json(MeSchema) }, default: problemResponse },
});

// ---------- Workspaces ----------

const workspaceParams = z.object({ workspaceId: z.string() });
const websiteParams = workspaceParams.extend({ websiteId: z.string() });

export const MemberStatusSchema = z.enum(['active', 'suspended', 'removed']);
export const MemberSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    role: RoleSchema,
    status: MemberStatusSchema,
    away: z.boolean().openapi({ description: 'Their own choice. An away member does not make the widget say the team is online, even with the dashboard or app open. Notifications still arrive.' }),
  })
  .openapi('Member');

export const getWorkspaceRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}',
  tags: ['workspaces'],
  operationId: 'getWorkspace',
  summary: 'Get a workspace',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Workspace', ...json(WorkspaceSchema) }, default: problemResponse },
});

export const listMembersRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/members',
  tags: ['workspaces'],
  operationId: 'listMembers',
  summary: 'List members. People are changed by an installation admin, under /api/v1/admin.',
  security: bearer,
  request: { params: workspaceParams, query: PaginationQuery },
  responses: { 200: { description: 'Members', ...json(page(MemberSchema)) }, default: problemResponse },
});

export const updateMyMembershipRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/members/me',
  tags: ['workspaces'],
  operationId: 'updateMyMembership',
  summary: 'Set yourself away, or back. A member changes only their own.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ away: z.boolean() })) } },
  responses: { 200: { description: 'The member, as changed', ...json(MemberSchema) }, default: problemResponse },
});

export const InboxSummarySchema = z
  .object({
    open: z.number().int().openapi({ description: 'Open conversations.' }),
    unassigned: z.number().int().openapi({ description: 'Open conversations with no assignee.' }),
    mine: z.number().int().openapi({ description: 'Open conversations assigned to the caller.' }),
    pending: z.number().int().openapi({ description: 'Pending conversations.' }),
    unread: z.number().int().openapi({ description: 'Open conversations with a message the caller has not read.' }),
    overdue: z.number().int().nullable().openapi({ description: 'Open conversations with a response-time clock past due (ADR-0041). Null while no target is switched on. From API minor 39.' }),
    spam: z.number().int().openapi({ description: 'Conversations marked as spam, in every status. From API minor 39.' }),
    teams: z.array(z.object({ teamId: z.string(), open: z.number().int() })).openapi({ description: "Open conversations in each team that has any (ADR-0031). From API minor 39." }),
    websites: z.array(z.object({ websiteId: z.string(), open: z.number().int() })).openapi({ description: 'Open conversations of each website that has any, whatever their channel. From API minor 42.' }),
  })
  .openapi('InboxSummary');

export const SetupProgressSchema = z
  .object({
    installed: z.boolean().openapi({ description: "A page on one of the workspace's websites has loaded the widget." }),
    appearance: z.boolean().openapi({ description: 'A website has its own colour or welcome message.' }),
    conversation: z.boolean().openapi({ description: 'There has been a conversation.' }),
    team: z.boolean().openapi({ description: 'There are at least two active members.' }),
    openingHours: z.boolean().openapi({ description: 'A website has opening hours.' }),
    channel: z.boolean().openapi({ description: 'WhatsApp, Messenger, Telegram or an email address is connected and on. Instagram goes with Messenger.' }),
  })
  .openapi('SetupProgress');

export const getSetupProgressRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/setup-progress',
  tags: ['workspaces'],
  operationId: 'getSetupProgress',
  summary: 'What the workspace has set up so far. From API minor 40.',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Each step, done or not', ...json(SetupProgressSchema) }, default: problemResponse },
});

export const getInboxSummaryRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/inbox-summary',
  tags: ['conversations'],
  operationId: 'getInboxSummary',
  summary: "Counts for the caller's view of the inbox",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Counts', ...json(InboxSummarySchema) }, default: problemResponse },
});

// ---------- Websites ----------

/** An exact origin. No wildcards, paths, or plain HTTP, except on the local machine. */
const isOrigin = (value: string) => {
  if (!URL.canParse(value) || value.includes('*')) return false;
  const url = new URL(value);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  return url.origin === value && (url.protocol === 'https:' || (url.protocol === 'http:' && local));
};
const Origin = z.string().max(300).refine(isOrigin, 'Must be an exact origin, such as https://example.com');

const isTimeZone = (value: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};
const ClockTime = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Must be a time such as 09:00');

export const OpeningHoursSchema = z
  .strictObject({
    timeZone: z.string().max(64).refine(isTimeZone, 'Must be a time zone, such as Europe/London').openapi({ description: 'The IANA time zone the hours are in, such as Europe/London.' }),
    days: z
      .array(z.strictObject({ open: ClockTime, close: ClockTime }).refine((day) => day.open < day.close, 'Must close after it opens').nullable())
      .length(7)
      .openapi({ description: 'Monday first. One period a day, from `open` until `close`, which may be 24:00. null is a closed day.' }),
  })
  .openapi('OpeningHours');

/** A website's greetings (ADR-0032 part 1). The widget shows them; nothing is stored until a visitor answers one. */
export const GREETING_LIMITS = { greetings: 10, idChars: 40, messageChars: 300, pathChars: 200, delaySeconds: 600 } as const;

export const GreetingSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Letters, digits, _ and - only').openapi({ description: 'Chosen by whoever writes it. A greeting with a new ID, or new words, is shown again to visitors who saw the old one.' }),
    message: z
      .string()
      .trim()
      .min(1)
      .max(GREETING_LIMITS.messageChars)
      .regex(/^(?:\P{Cc}|\n)*$/u, 'Must not contain control characters')
      .openapi({ description: 'What the visitor reads, from the website. Line breaks are kept.' }),
    pages: z.enum(['all', 'prefix', 'exact']).openapi({ description: 'Every page, pages whose path starts with `path`, or the page whose path is `path`. The query and fragment are not compared.' }),
    path: z
      .string()
      .max(GREETING_LIMITS.pathChars)
      .regex(/^\/[^\s?#]*$/, 'Must be a path such as /pricing, with no query or fragment')
      .optional(),
    delaySeconds: z.number().int().min(0).max(GREETING_LIMITS.delaySeconds).openapi({ description: 'How long the visitor is on the page before it shows.' }),
    onlyWhenOnline: z.boolean().optional().openapi({ description: 'Shown only while the widget says the team is online.' }),
    flowId: z.string().regex(/^flow_[A-Za-z0-9_-]{1,60}$/, 'A flow ID').optional().openapi({ description: "A chatbot flow of this workspace that the greeting starts (ADR-0042 step 2): its opening shows after the greeting's words, and runs once the visitor answers. Ignored while the flow is off or deleted. From API minor 38." }),
  })
  .refine((greeting) => greeting.pages === 'all' || greeting.path !== undefined, { message: 'Give a path, or show it on every page', path: ['path'] })
  .openapi('Greeting');

export const WidgetSettingsSchema = z
  .strictObject({
    welcomeMessage: z.string().max(500).optional(),
    primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    availabilityMode: z.enum(['auto', 'online', 'offline']).optional(),
    collectEmail: z.enum(['never', 'optional', 'required']).optional().openapi({ description: 'Whether the widget asks the visitor for an email: never, offered after the first message, or required before it. A website created without it gets required. Absent on an older website: never.' }),
    requireTurnstile: z.boolean().optional(),
    askForRating: z.boolean().optional().openapi({ description: 'Whether the widget asks the visitor to rate a conversation once it is resolved. On unless false.' }),
    showAgentNames: z.boolean().optional(),
    openingHours: OpeningHoursSchema.optional().openapi({ description: 'When the team answers. Outside these hours the widget says the team is away, whoever is connected, and when it is back. Absent: no hours, so only `availabilityMode` decides.' }),
    language: z
      .enum(['auto', 'en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'ar', 'he'])
      .optional()
      .openapi({ description: "The widget's language. auto, the default, follows the page and then the visitor's browser. A page can still ask for another with data-locale." }),
    greetings: z
      .array(GreetingSchema)
      .max(GREETING_LIMITS.greetings)
      .refine((list) => new Set(list.map((greeting) => greeting.id)).size === list.length, 'Each greeting needs its own ID')
      .optional()
      .openapi({ description: 'Messages the widget shows above its button, the first that matches the page (ADR-0032). From API minor 19.' }),
    welcomeFlowId: z.string().regex(/^flow_[A-Za-z0-9_-]{1,60}$/, 'A flow ID').optional().openapi({ description: "A chatbot flow of this workspace that greets a visitor with no conversation in progress when they open the chat (ADR-0042 step 2), in place of the welcome message's buttons. Nothing is stored until they answer. Ignored while the flow is off or deleted. From API minor 38." }),
    showVisitors: z.boolean().optional().openapi({ description: "Whether the team sees who has the website open now, on the Visitors page (ADR-0032 part 2). Off unless true. Nothing about a visitor who has not written is stored. From API minor 20." }),
    hideCredit: z.boolean().optional().openapi({ description: 'Whether the widget leaves out its "Powered by OpenChat" line (ADR-0051). Shown unless true. Kept but without effect while the list\'s `widgetCredit` is `required` or `off`. From API minor 50.' }),
  })
  .openapi('WidgetSettings');

/** Who decides whether a website's widget shows "Powered by OpenChat" (ADR-0051). */
const WidgetCreditSchema = z
  .enum(['optional', 'required', 'off'])
  .optional()
  .openapi({ description: 'Who decides whether the widget shows "Powered by OpenChat" (ADR-0051): `optional`, each website with `hideCredit`; `required`, the installation requires it for this workspace; `off`, the installation turned it off. Absent from a server before API minor 50, which shows none.' });

const websiteFields = { allowedOrigins: z.array(Origin).max(50), settings: WidgetSettingsSchema.optional() };

export const WebsiteSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    websiteKey: z.string().openapi({ description: 'Public identifier embedded in page source. Not a credential.' }),
    allowedOrigins: z.array(z.string()),
    settings: WidgetSettingsSchema,
  })
  .openapi('Website');

export const listWebsitesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/websites',
  tags: ['websites'],
  operationId: 'listWebsites',
  summary: 'List websites. They are changed by an installation admin, under /api/v1/admin.',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Websites', ...json(z.object({ data: z.array(WebsiteSchema), widgetCredit: WidgetCreditSchema })) }, default: problemResponse },
});

// ---------- Push ----------

export const PushSubscriptionSchema = z
  .object({ id: z.string(), relaySubscriptionId: z.string(), platform: z.enum(['ios', 'android']), deviceLabel: z.string().nullable(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime() })
  .openapi('PushSubscription');

/** Only `push`. Members are not emailed about conversations (amendment A15). Adding a value is an additive change. */
export const NotificationPreferencesSchema = z
  .object({ preferences: z.array(z.object({ eventType: z.enum(NOTIFICATION_EVENTS), channel: z.enum(['push']), enabled: z.boolean() })).max(NOTIFICATION_EVENTS.length) })
  .openapi('NotificationPreferences');

export const createPushGrantRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/push/grants',
  tags: ['push'],
  operationId: 'createPushGrant',
  summary: 'Issue a short-lived, single-use grant for the device to present to the relay',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 201: { description: 'Grant', ...json(z.object({ grant: z.string(), relayUrl: z.string(), expiresAt: z.iso.datetime() })) }, default: problemResponse },
});

export const listPushSubscriptionsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/push/subscriptions',
  tags: ['push'],
  operationId: 'listMyPushSubscriptions',
  summary: "The caller's registered devices",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Subscriptions', ...json(z.object({ data: z.array(PushSubscriptionSchema) })) }, default: problemResponse },
});

export const recordPushSubscriptionRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/push/subscriptions',
  tags: ['push'],
  operationId: 'recordPushSubscription',
  summary: 'Store the opaque handle returned by the relay, and the public key this phone made for it. No device token is sent here.',
  security: bearer,
  request: {
    params: workspaceParams,
    body: {
      required: true,
      ...json(
        z.object({
          relaySubscriptionId: z.string().regex(/^sub_[A-Za-z0-9_-]{1,64}$/),
          // X25519, 32 bytes, base64url. Each notification is encrypted to it, so the relay cannot read it (ADR-0017).
          previewKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          // Which kind of phone. Shown to the member only; it changes nothing about delivery (ADR-0021).
          platform: z.enum(['ios', 'android']).default('ios'),
          deviceLabel: z.string().max(100).optional(),
        }),
      ),
    },
  },
  responses: { 201: { description: 'Recorded', ...json(PushSubscriptionSchema) }, default: problemResponse },
});

export const removePushSubscriptionRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/push/subscriptions/{subscriptionId}',
  tags: ['push'],
  operationId: 'removePushSubscription',
  summary: 'Remove a device, and unregister it at the relay',
  security: bearer,
  request: { params: workspaceParams.extend({ subscriptionId: z.string() }) },
  responses: { 204: { description: 'Removed' }, default: problemResponse },
});

export const getNotificationPreferencesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/notification-preferences',
  tags: ['push'],
  operationId: 'getNotificationPreferences',
  summary: "The caller's preferences. An event with no choice made is on.",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Preferences', ...json(NotificationPreferencesSchema) }, default: problemResponse },
});

export const setNotificationPreferencesRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/notification-preferences',
  tags: ['push'],
  operationId: 'setNotificationPreferences',
  summary: "Replace the caller's preferences",
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(NotificationPreferencesSchema) } },
  responses: { 204: { description: 'Updated' }, default: problemResponse },
});

// ---------- Email consent ----------

const UnsubscribeQuery = z.object({
  token: z.string().max(200).optional(),
  report: z.enum(['1']).optional().openapi({ description: 'From "Didn\'t start this chat?" in an email: the address is listed as reported, not only unsubscribed.' }),
});
const unsubscribePage = { content: { 'text/html': { schema: z.string() } } };

export const showUnsubscribeRoute = createRoute({
  method: 'get',
  path: '/api/v1/unsubscribe',
  tags: ['email'],
  security: [],
  operationId: 'showUnsubscribe',
  summary: 'A page that asks to confirm',
  description: 'Changes nothing, because mail scanners open links on their own. No sign-in. The token in the link is the only authority.',
  request: { query: UnsubscribeQuery },
  responses: { 200: { description: 'Page', ...unsubscribePage }, 404: { description: 'No such link', ...unsubscribePage }, default: problemResponse },
});

export const confirmUnsubscribeRoute = createRoute({
  method: 'post',
  path: '/api/v1/unsubscribe',
  tags: ['email'],
  security: [],
  operationId: 'confirmUnsubscribe',
  summary: 'Unsubscribe, from the page or by one click in a mail app (RFC 8058)',
  description: 'Adds the address to the workspace suppression list and clears its consent. Repeating it changes nothing more.',
  request: { query: UnsubscribeQuery },
  responses: { 200: { description: 'Page', ...unsubscribePage }, 404: { description: 'No such link', ...unsubscribePage }, default: problemResponse },
});

// ---------- Replies by email (ADR-0029) ----------

export const ReplyEmailSettingsSchema = z
  .object({
    available: z.boolean().openapi({ description: 'False when the installation cannot send email. Nothing is emailed then, whatever `enabled` says.' }),
    enabled: z.boolean(),
    waitMinutes: z.number().int().openapi({ description: 'The longest a reply waits unread before it is emailed. A visitor with no connection to the chat gets it sooner, after about a minute.' }),
  })
  .openapi('ReplyEmailSettings');

export const getReplyEmailSettingsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/reply-emails',
  tags: ['email'],
  operationId: 'getReplyEmailSettings',
  summary: "Whether the team's replies are emailed to website visitors who have not read them. For supervisors.",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Settings', ...json(ReplyEmailSettingsSchema) }, default: problemResponse },
});

export const updateReplyEmailSettingsRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/reply-emails',
  tags: ['email'],
  operationId: 'updateReplyEmailSettings',
  summary: 'Turn reply emails on or off, or change the wait. For supervisors.',
  description: 'Audited. On by default. The email carries public messages from the team and the assistant only, to a visitor who gave an email address, and never an internal note or what the visitor wrote.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ enabled: z.boolean(), waitMinutes: z.number().int().min(1).max(1440) })) } },
  responses: { 200: { description: 'Settings', ...json(ReplyEmailSettingsSchema) }, default: problemResponse },
});

export const FollowUpRuleSchema = z
  .object({ id: z.string(), name: z.string(), enabled: z.boolean(), inactiveMinutes: z.number().int(), createdAt: z.number(), updatedAt: z.number() })
  .openapi('FollowUpRule');

/** Long enough that it is not a reply to someone still typing, and within what a conversation still means after a while. */
const InactiveMinutes = z.number().int().min(5).max(43_200);
const followUpRuleParams = workspaceParams.extend({ ruleId: z.string() });

export const listFollowUpRulesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/follow-up-rules',
  tags: ['email'],
  operationId: 'listFollowUpRules',
  deprecated: true,
  summary: 'Rules for following up on quiet conversations. For supervisors. Deprecated from API minor 34: use automation rules with `send_follow_up_email`, and moveFollowUpRule.',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Rules', ...json(z.object({ data: z.array(FollowUpRuleSchema) })) }, default: problemResponse },
});

export const createFollowUpRuleRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/follow-up-rules',
  tags: ['email'],
  operationId: 'createFollowUpRule',
  deprecated: true,
  summary: 'Add a rule. For supervisors.',
  description: 'A rule only ever emails an open conversation whose visitor gave an address and consent. It first applies after the next public message in a conversation.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ name: SafeName, enabled: z.boolean().default(true), inactiveMinutes: InactiveMinutes })) } },
  responses: { 201: { description: 'Rule', ...json(FollowUpRuleSchema) }, default: problemResponse },
});

export const updateFollowUpRuleRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/follow-up-rules/{ruleId}',
  tags: ['email'],
  operationId: 'updateFollowUpRule',
  deprecated: true,
  summary: 'Change a rule. For supervisors.',
  security: bearer,
  request: {
    params: followUpRuleParams,
    body: {
      required: true,
      ...json(
        z
          .strictObject({ name: SafeName.optional(), enabled: z.boolean().optional(), inactiveMinutes: InactiveMinutes.optional() })
          .refine((b) => b.name !== undefined || b.enabled !== undefined || b.inactiveMinutes !== undefined, 'Nothing to change'),
      ),
    },
  },
  responses: { 200: { description: 'Rule', ...json(FollowUpRuleSchema) }, default: problemResponse },
});

export const deleteFollowUpRuleRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/follow-up-rules/{ruleId}',
  tags: ['email'],
  operationId: 'deleteFollowUpRule',
  deprecated: true,
  summary: 'Delete a rule. For supervisors.',
  security: bearer,
  request: { params: followUpRuleParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

// ---------- Saved replies ----------

export const SavedReplySchema = z.object({ id: z.string(), title: z.string(), content: z.string(), createdAt: z.string(), updatedAt: z.string() }).openapi('SavedReply');

/** As long as a message may be on an installation with the default limit. A longer limit does not lengthen these. */
const SavedReplyContent = z.string().trim().min(1).max(4000);
const savedReplyParams = workspaceParams.extend({ savedReplyId: z.string() });

export const listSavedRepliesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/saved-replies',
  tags: ['conversations'],
  operationId: 'listSavedReplies',
  summary: "The workspace's saved replies, by title. For every member.",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Saved replies', ...json(z.object({ data: z.array(SavedReplySchema) })) }, default: problemResponse },
});

export const createSavedReplyRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/saved-replies',
  tags: ['conversations'],
  operationId: 'createSavedReply',
  summary: 'Add a saved reply. For supervisors.',
  description: 'A title is unique in its workspace, whatever its case: `saved_reply_exists`. A workspace holds 200: `too_many_saved_replies`.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ title: SafeName, content: SavedReplyContent })) } },
  responses: { 201: { description: 'Saved reply', ...json(SavedReplySchema) }, default: problemResponse },
});

export const updateSavedReplyRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/saved-replies/{savedReplyId}',
  tags: ['conversations'],
  operationId: 'updateSavedReply',
  summary: 'Change a saved reply. For supervisors.',
  security: bearer,
  request: {
    params: savedReplyParams,
    body: { required: true, ...json(z.strictObject({ title: SafeName.optional(), content: SavedReplyContent.optional() }).refine((b) => b.title !== undefined || b.content !== undefined, 'Nothing to change')) },
  },
  responses: { 200: { description: 'Saved reply', ...json(SavedReplySchema) }, default: problemResponse },
});

export const deleteSavedReplyRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/saved-replies/{savedReplyId}',
  tags: ['conversations'],
  operationId: 'deleteSavedReply',
  summary: 'Delete a saved reply. For supervisors.',
  security: bearer,
  request: { params: savedReplyParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

// ---------- Teams (ADR-0031) ----------

export const TeamSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    memberIds: z.array(z.string()),
    autoAssign: z.boolean().openapi({ description: "Whether the team's conversations are given to its connected members (ADR-0031). From API minor 18; older servers leave it out." }),
    assignLimit: z.number().int().openapi({ description: 'Open and pending conversations a member may have before automatic assignment skips them. From API minor 18.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Team');

const AutoAssign = z.boolean().openapi({ description: 'Give the team\'s conversations to its connected members who are not Away, the fewest open first. Off when omitted on create. From API minor 18.' });
const AssignLimit = z.number().int().min(1).max(100).openapi({ description: 'At most this many open and pending conversations per member before automatic assignment skips them. 10 when omitted on create. From API minor 18.' });

const TeamMemberIds = z.array(z.string().max(64)).max(500).openapi({ description: "Members' IDs. Each must be a member of the workspace who was not removed: `invalid_member`." });
const teamParams = workspaceParams.extend({ teamId: z.string() });

export const listTeamsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/teams',
  tags: ['conversations'],
  operationId: 'listTeams',
  summary: "The workspace's teams, by name, with their members. For every member. From API minor 16.",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Teams', ...json(z.object({ data: z.array(TeamSchema) })) }, default: problemResponse },
});

export const createTeamRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/teams',
  tags: ['conversations'],
  operationId: 'createTeam',
  summary: 'Add a team. For supervisors.',
  description: 'A name is unique in its workspace, whatever its case: `team_exists`. A workspace holds 50: `too_many_teams`.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ name: SafeName, memberIds: TeamMemberIds.optional(), autoAssign: AutoAssign.optional(), assignLimit: AssignLimit.optional() })) } },
  responses: { 201: { description: 'Team', ...json(TeamSchema) }, default: problemResponse },
});

export const updateTeamRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/teams/{teamId}',
  tags: ['conversations'],
  operationId: 'updateTeam',
  summary: 'Rename a team, or replace its members. For supervisors.',
  security: bearer,
  request: {
    params: teamParams,
    body: { required: true, ...json(
          z
            .strictObject({ name: SafeName.optional(), memberIds: TeamMemberIds.optional(), autoAssign: AutoAssign.optional(), assignLimit: AssignLimit.optional() })
            .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change'),
        ) },
  },
  responses: { 200: { description: 'Team', ...json(TeamSchema) }, default: problemResponse },
});

export const deleteTeamRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/teams/{teamId}',
  tags: ['conversations'],
  operationId: 'deleteTeam',
  summary: 'Delete a team. Its conversations are left with no team, and keep their assignee. For supervisors.',
  security: bearer,
  request: { params: teamParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const RoutingRuleSchema = z
  .object({
    id: z.string(),
    websiteId: z.string().nullable().openapi({ description: 'Only conversations of this website. Null for any.' }),
    channel: z.enum(['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram']).nullable().openapi({ description: 'Only conversations from this channel. Null for any.' }),
    language: z.string().nullable().openapi({ description: "Only conversations whose visitor's language is this one or a regional form of it, so `en` matches `en-GB`. Null for any. A conversation whose language is not known when it starts matches only rules without one." }),
    teamId: z.string(),
  })
  .openapi('RoutingRule');

const RoutingRuleInput = z.strictObject({
  websiteId: z.string().max(64).nullable().optional(),
  channel: z.enum(['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram']).nullable().optional(),
  language: LanguageTagSchema.nullable().optional(),
  teamId: z.string().max(64),
});

export const listRoutingRulesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/routing-rules',
  tags: ['conversations'],
  operationId: 'listRoutingRules',
  summary: "The workspace's routing rules, in order. For every member. From API minor 17.",
  description: 'When a conversation starts, the first rule it matches puts it in that rule\'s team (ADR-0031). A rule matches when each condition it has matches. They apply once, when the conversation starts.',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Routing rules', ...json(z.object({ data: z.array(RoutingRuleSchema) })) }, default: problemResponse },
});

export const replaceRoutingRulesRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/routing-rules',
  tags: ['conversations'],
  operationId: 'replaceRoutingRules',
  summary: 'Replace the routing rules, in order. For supervisors. From API minor 17.',
  description: 'At most 50. A website or team that is not in this workspace: `invalid_rule`. Deleting a team or website deletes its rules.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ rules: z.array(RoutingRuleInput).max(50) })) } },
  responses: { 200: { description: 'Routing rules', ...json(z.object({ data: z.array(RoutingRuleSchema) })) }, default: problemResponse },
});

// ---------- Automation rules (ADR-0040) ----------

const AutomationId = z.string().min(1).max(64);
const AutomationIds = z.array(AutomationId).min(1).max(50);
export const AutomationTriggerSchema = z
  .enum(['conversation_started', 'customer_message', 'conversation_quiet', 'waiting_for_customer', 'target_missed'])
  .openapi('AutomationTrigger', {
    description:
      "`conversation_started`: once, when a conversation starts, after routing has chosen its team. `customer_message`: each message the customer sends; the one that started the conversation only with `includeFirstMessage`. From API minor 34, for open and pending conversations, once per quiet period, `afterMinutes` after the last public message no rule sent, and not before `afterMinutes` from when the rule was last saved: `conversation_quiet`, whoever wrote that message; `waiting_for_customer`, when it was the team's (a member, the AI assistant or the website). From API minor 36, `target_missed`: once per response-time clock (ADR-0041), when it is missed, or `warningMinutes` before it is due; not for a time before the rule was last saved.",
  });

/** A warning before a response-time target is due: from one minute to thirty days. */
export const AutomationWarningMinutes = z.number().int().min(1).max(43_200);

/** From five minutes to thirty days. */
export const AutomationAfterMinutes = z.number().int().min(5).max(43_200);

export const AutomationConditionSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('website'), websiteIds: AutomationIds }),
    z.strictObject({ type: z.literal('channel'), channels: z.array(z.enum(['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram'])).min(1).max(6) }),
    z.strictObject({ type: z.literal('language'), languages: z.array(LanguageTagSchema).min(1).max(20).openapi({ description: 'Each matches its regional forms too: `en` matches `en-GB`. A conversation whose language is not known matches none.' }) }),
    z.strictObject({ type: z.literal('team'), teamIds: AutomationIds }),
    z.strictObject({ type: z.literal('status'), statuses: z.array(z.enum(['open', 'pending', 'resolved'])).min(1).max(3) }),
    z.strictObject({ type: z.literal('assigned'), assigned: z.boolean() }),
    z.strictObject({ type: z.literal('tag'), tagId: AutomationId, has: z.boolean() }),
    z.strictObject({
      type: z.literal('message_contains'),
      words: z.array(z.string().trim().min(1).max(50).regex(/^\P{Cc}*$/u, 'Must not contain control characters')).min(1).max(20).openapi({ description: 'Any of these, as whole words, whatever their case. For `customer_message` only.' }),
    }),
    z.strictObject({
      type: z.literal('target_kind'),
      kinds: z
        .array(z.enum(['first_reply', 'next_reply', 'resolution']))
        .min(1)
        .max(3)
        .openapi({ description: 'From API minor 36, for `target_missed` only: which response-time clocks.' }),
    }),
    z.strictObject({ type: z.literal('opening_hours'), inside: z.boolean().openapi({ description: "Inside or outside the website's opening hours. A website with none is always inside." }) }),
    z.strictObject({
      type: z.literal('attribute'),
      key: z.string().min(1).max(40),
      value: z.string().max(255).openapi({ description: 'Matches when the visitor attribute, written as text (`true`, `42`), is this, whatever its case.' }),
    }),
  ])
  .openapi('AutomationCondition');

export const AutomationActionSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('set_team'), teamId: AutomationId }),
    z.strictObject({ type: z.literal('assign'), memberId: AutomationId }),
    z.strictObject({ type: z.literal('assign_automatically').openapi({ description: "Give it to someone in its team, as the team's automatic assignment would (ADR-0031). Nothing happens if the team does not assign automatically, or nobody is free." }) }),
    z.strictObject({ type: z.literal('add_tag'), tagId: AutomationId }),
    z.strictObject({ type: z.literal('remove_tag'), tagId: AutomationId }),
    z.strictObject({ type: z.literal('add_note'), content: z.string().trim().min(1).max(2000) }),
    z.strictObject({ type: z.literal('set_status'), status: z.enum(['pending', 'resolved']) }),
    z
      .strictObject({
        type: z.literal('send_message'),
        content: z.string().trim().min(1).max(2000).optional().openapi({ description: 'The words, written in the rule.' }),
        savedReplyId: AutomationId.optional().openapi({ description: 'Or a saved reply, whose words are read when the rule runs.' }),
      })
      .refine((a) => (a.content === undefined) !== (a.savedReplyId === undefined), 'Give the words or a saved reply, not both')
      .openapi({
        description:
          "From API minor 34. To the customer, from the website, on the conversation's own channel, with its rules: WhatsApp's, Messenger's and Instagram's 24 hours, a Telegram bot the customer blocked. At most 3 messages from rules in a conversation in 24 hours. With `customer_message`, the rule needs a `message_contains` or `opening_hours` condition.",
      }),
    z.strictObject({ type: z.literal('start_flow'), flowId: AutomationId }).openapi({
      description:
        "From API minor 37 (ADR-0042). Starts a chatbot flow in the conversation, on the website widget only for now. Nothing happens while another flow runs in it. With `customer_message`, the rule needs a `message_contains` or `opening_hours` condition.",
    }),
    z.strictObject({ type: z.literal('send_follow_up_email') }).openapi({
      description:
        'From API minor 34, with `conversation_quiet` only. The follow-up email: to a website visitor who gave an email address and agreed to follow-ups, with a fixed text and a link to unsubscribe, when the installation can send email.',
    }),
  ])
  .openapi('AutomationAction');

export const AutomationRuleSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    position: z.number().int().openapi({ description: 'Its place in the list, from 0. Rules run in this order.' }),
    trigger: AutomationTriggerSchema,
    includeFirstMessage: z.boolean().openapi({ description: 'For `customer_message`: whether the message that started the conversation counts.' }),
    afterMinutes: z.number().int().nullable().openapi({ description: 'For `conversation_quiet` and `waiting_for_customer`: how long. Null for the others. From API minor 34.' }),
    warningMinutes: z.number().int().nullable().openapi({ description: 'For `target_missed`: how long before the clock is due it runs. Null for when it is missed, and for the other triggers. From API minor 36.' }),
    conditions: z.array(AutomationConditionSchema).openapi({ description: 'All must hold. None means always.' }),
    actions: z.array(AutomationActionSchema).openapi({ description: 'Done in order.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('AutomationRule');

const automationRuleFields = {
  name: SafeName,
  enabled: z.boolean().optional().openapi({ description: 'On when omitted on create.' }),
  trigger: AutomationTriggerSchema,
  includeFirstMessage: z.boolean().optional().openapi({ description: 'Off when omitted on create.' }),
  afterMinutes: AutomationAfterMinutes.optional().openapi({ description: 'Needed by `conversation_quiet` and `waiting_for_customer`, and refused by the others.' }),
  warningMinutes: AutomationWarningMinutes.nullable().optional().openapi({ description: 'For `target_missed` only. Omitted or null: when the clock is missed.' }),
  conditions: z.array(AutomationConditionSchema).max(20),
  actions: z.array(AutomationActionSchema).min(1).max(5),
};
const automationRuleParams = workspaceParams.extend({ automationRuleId: z.string() });
const automationErrors =
  'A website, team, active member, tag, saved reply or flow the rule names that is not in this workspace: `invalid_rule`. More than one `start_flow`: `validation_failed`. `message_contains` with any trigger but `customer_message`, `target_kind` or `warningMinutes` with any trigger but `target_missed`, `afterMinutes` missing or not wanted, `send_follow_up_email` with any trigger but `conversation_quiet`, or `send_message` or `start_flow` with `customer_message` and neither a `message_contains` nor an `opening_hours` condition: `validation_failed`.';

export const listAutomationRulesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/automation-rules',
  tags: ['conversations'],
  operationId: 'listAutomationRules',
  summary: "The workspace's automation rules, in order. For supervisors, and API keys. From API minor 33.",
  description: 'Every enabled rule whose trigger happens and whose conditions all hold runs, in this order, once per event. What a rule does never triggers another. Follow-up email rules are not listed: see listFollowUpRules.',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Rules', ...json(z.object({ data: z.array(AutomationRuleSchema), limit: z.number().int() })) }, default: problemResponse },
});

export const createAutomationRuleRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/automation-rules',
  tags: ['conversations'],
  operationId: 'createAutomationRule',
  summary: 'Add an automation rule, last in the list. For supervisors; not with an API key. From API minor 33.',
  description: `A workspace holds 50: \`too_many_rules\`. ${automationErrors}`,
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject(automationRuleFields)) } },
  responses: { 201: { description: 'Rule', ...json(AutomationRuleSchema) }, default: problemResponse },
});

export const updateAutomationRuleRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/automation-rules/{automationRuleId}',
  tags: ['conversations'],
  operationId: 'updateAutomationRule',
  summary: 'Change an automation rule, or turn it on or off. For supervisors; not with an API key. From API minor 33.',
  description: automationErrors,
  security: bearer,
  request: {
    params: automationRuleParams,
    body: {
      required: true,
      ...json(
        z
          .strictObject({
            name: SafeName.optional(),
            enabled: z.boolean().optional(),
            trigger: AutomationTriggerSchema.optional(),
            includeFirstMessage: z.boolean().optional(),
            afterMinutes: AutomationAfterMinutes.optional(),
            warningMinutes: AutomationWarningMinutes.nullable().optional().openapi({ description: 'For `target_missed` only. Null takes the warning away.' }),
            conditions: automationRuleFields.conditions.optional(),
            actions: automationRuleFields.actions.optional(),
          })
          .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change'),
      ),
    },
  },
  responses: { 200: { description: 'Rule', ...json(AutomationRuleSchema) }, default: problemResponse },
});

export const deleteAutomationRuleRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/automation-rules/{automationRuleId}',
  tags: ['conversations'],
  operationId: 'deleteAutomationRule',
  summary: 'Delete an automation rule, with its runs. What it did stays done. For supervisors; not with an API key. From API minor 33.',
  security: bearer,
  request: { params: automationRuleParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const reorderAutomationRulesRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/automation-rules/order',
  tags: ['conversations'],
  operationId: 'reorderAutomationRules',
  summary: 'Put the automation rules in a new order. For supervisors; not with an API key. From API minor 33.',
  description: 'Names every rule of the workspace once, first to last. Otherwise, as when a rule was added or deleted meanwhile: `order_mismatch`.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ ruleIds: z.array(AutomationId).max(50) })) } },
  responses: { 200: { description: 'Rules', ...json(z.object({ data: z.array(AutomationRuleSchema), limit: z.number().int() })) }, default: problemResponse },
});

export const AutomationRunSchema = z
  .object({
    conversationId: z.string(),
    outcome: z.string().openapi({
      description:
        "`done`; `running` while its actions are under way; `assistant_answering` when it matched but the AI assistant was still answering, so it did nothing; or what refused an action: `gone` when what it names was deleted, `not_assigned` when automatic assignment found nobody, `no_author` when the member who last saved the rule, in whose name its notes are written, is no longer active. From API minor 34: `limit_reached` when the conversation had 3 messages from rules in 24 hours; `whatsapp_window_closed`, `messenger_window_closed`, `instagram_window_closed` or `telegram_blocked` when the channel would refuse a message; `no_saved_reply` when the saved reply was deleted; `no_consent` when the visitor gave no email address or no agreement to follow-ups; `email_off` when the installation sends no email. From API minor 37, for `start_flow`: `flow_running` when another flow runs in the conversation, `flow_off` when the flow is off or deleted, `limit_reached` when 5 flows started in the conversation in 24 hours, `channel_unsupported` when the conversation is not on the website widget. Others may come.",
    }),
    createdAt: z.string(),
  })
  .openapi('AutomationRun');

export const listAutomationRunsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/automation-rules/{automationRuleId}/runs',
  tags: ['conversations'],
  operationId: 'listAutomationRuns',
  summary: "A rule's latest 50 runs, newest first: each time it matched. For supervisors, and API keys. From API minor 33.",
  security: bearer,
  request: { params: automationRuleParams },
  responses: { 200: { description: 'Runs', ...json(z.object({ data: z.array(AutomationRunSchema) })) }, default: problemResponse },
});

export const moveFollowUpRuleRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/follow-up-rules/{ruleId}/move',
  tags: ['conversations'],
  operationId: 'moveFollowUpRule',
  summary: 'Turn a follow-up rule into an automation rule, last in the list, keeping its ID, name, wait and switch. For supervisors; not with an API key. From API minor 34.',
  description:
    'The rule becomes `conversation_quiet`, with its wait as `afterMinutes`, a `channel` condition for websites, and `send_follow_up_email`. It counts from now, so no follow-up goes twice. A workspace holds 50 automation rules: `too_many_rules`.',
  security: bearer,
  request: { params: followUpRuleParams },
  responses: { 200: { description: 'Rule', ...json(AutomationRuleSchema) }, default: problemResponse },
});

// ---------- Chatbot flows (ADR-0042) ----------

const FlowStepId = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, 'Letters, digits, - and _ only, at most 32');
const FlowText = z.string().trim().min(1).max(1000);

/** Where a step sits: at the top (null), or in a branch of a question (a choice's ID, or `other`) or of a check (`yes`, `no`). */
export const FlowParentSchema = z.object({ stepId: FlowStepId, branch: FlowStepId }).openapi('FlowParent');

const flowStepBase = { id: FlowStepId, parent: FlowParentSchema.nullable() };

export const FlowStepSchema = z
  .discriminatedUnion('type', [
    z
      .strictObject({
        ...flowStepBase,
        type: z.literal('message'),
        content: FlowText.optional().openapi({ description: 'The words, written in the flow.' }),
        savedReplyId: AutomationId.optional().openapi({ description: 'Or a saved reply, whose words are read when the step runs.' }),
      })
      .refine((a) => (a.content === undefined) !== (a.savedReplyId === undefined), 'Give the words or a saved reply, not both'),
    z.strictObject({
      ...flowStepBase,
      type: z.literal('question'),
      content: FlowText,
      choices: z
        .array(z.strictObject({ id: FlowStepId, label: z.string().trim().min(1).max(40).regex(/^\P{Cc}*$/u, 'Must not contain control characters') }))
        .min(2)
        .max(10)
        .openapi({ description: 'The buttons. Each has a branch of steps, by its ID; `other`, when the customer writes instead, has one too.' }),
    }),
    z.strictObject({
      ...flowStepBase,
      type: z.literal('ask'),
      content: FlowText,
      field: z.enum(['email', 'phone', 'name', 'attribute']),
      attribute: z.string().min(1).max(40).optional().openapi({ description: 'For `attribute`: the contact attribute the answer is kept in.' }),
    }),
    z.strictObject({ ...flowStepBase, type: z.literal('check'), conditions: z.array(AutomationConditionSchema).min(1).max(20).openapi({ description: 'All must hold for the `yes` branch. Not `message_contains` or `target_kind`.' }) }),
    z.strictObject({ ...flowStepBase, type: z.literal('do'), actions: z.array(AutomationActionSchema).min(1).max(5).openapi({ description: 'Not `send_message`, `send_follow_up_email` or `start_flow`: a flow speaks with its Message steps.' }) }),
    z.strictObject({ ...flowStepBase, type: z.literal('handover'), to: z.enum(['team', 'assistant', 'resolve']) }),
  ])
  .openapi('FlowStep');

export const FlowSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    versionId: z.string().openapi({ description: 'The version new runs use. A run finishes on the version it started with.' }),
    steps: z.array(FlowStepSchema).openapi({ description: 'In order: a step comes after its parent, and the steps of one branch are done in the order listed.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Flow');

const flowSteps = z.array(FlowStepSchema).min(1).max(50);
const flowParams = workspaceParams.extend({ flowId: z.string() });
const flowErrors =
  'Steps that do not make one tree (a parent that is not an earlier question or check, a branch it does not have, an ID used twice), more than 6 deep, a step after a hand-over in its branch, or a Do or Check step with what flows do not use: `validation_failed`. A website, team, active member, tag or saved reply that is not in this workspace: `invalid_flow`.';

export const listFlowsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/flows',
  tags: ['conversations'],
  operationId: 'listFlows',
  summary: "The workspace's chatbot flows, by name. For supervisors, and API keys. From API minor 37.",
  description: 'A flow starts in a conversation by an automation rule\'s `start_flow` action. It talks with the customer, waits for their answers, and hands over.',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Flows', ...json(z.object({ data: z.array(FlowSchema), limit: z.number().int() })) }, default: problemResponse },
});

export const createFlowRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/flows',
  tags: ['conversations'],
  operationId: 'createFlow',
  summary: 'Add a chatbot flow. For supervisors; not with an API key. From API minor 37.',
  description: `A workspace holds 50: \`too_many_flows\`. ${flowErrors}`,
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ name: SafeName, enabled: z.boolean().optional().openapi({ description: 'On when omitted.' }), steps: flowSteps })) } },
  responses: { 201: { description: 'Flow', ...json(FlowSchema) }, default: problemResponse },
});

export const updateFlowRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/flows/{flowId}',
  tags: ['conversations'],
  operationId: 'updateFlow',
  summary: 'Change a chatbot flow, or turn it on or off. New steps are a new version, for runs that start from now. For supervisors; not with an API key. From API minor 37.',
  description: flowErrors,
  security: bearer,
  request: {
    params: flowParams,
    body: {
      required: true,
      ...json(z.strictObject({ name: SafeName.optional(), enabled: z.boolean().optional(), steps: flowSteps.optional() }).refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change')),
    },
  },
  responses: { 200: { description: 'Flow', ...json(FlowSchema) }, default: problemResponse },
});

export const deleteFlowRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/flows/{flowId}',
  tags: ['conversations'],
  operationId: 'deleteFlow',
  summary: 'Delete a chatbot flow, with its runs. A run under way ends, and its conversation goes on with the team. Rules that start it do nothing more. For supervisors; not with an API key. From API minor 37.',
  security: bearer,
  request: { params: flowParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const FlowRunSchema = z
  .object({
    conversationId: z.string(),
    state: z.enum(['running', 'waiting', 'handed_over', 'ended', 'taken_over', 'timed_out', 'failed']).openapi({
      description:
        '`running` while its steps are done; `waiting` for the customer\'s answer; `handed_over` by a Hand over step, or at the end of its steps; `taken_over` when a member wrote; `timed_out` when a question went unanswered for 30 minutes; `ended` when the flow was turned off, the conversation closed, or a member blocked the contact; `failed` when it could not go on, as when its version cannot be read.',
    }),
    stepId: z.string().nullable().openapi({ description: 'The step it waits at, or is at.' }),
    outcome: z.string().nullable().openapi({ description: 'How it was handed over (`team`, `assistant`, `resolve`), or why it failed or ended. Others may come.' }),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
  })
  .openapi('FlowRun');

export const listFlowRunsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/flows/{flowId}/runs',
  tags: ['conversations'],
  operationId: 'listFlowRuns',
  summary: "A flow's latest 50 runs, newest first. For supervisors, and API keys. From API minor 37.",
  security: bearer,
  request: { params: flowParams },
  responses: { 200: { description: 'Runs', ...json(z.object({ data: z.array(FlowRunSchema) })) }, default: problemResponse },
});

export const FlowStatsSchema = z
  .object({
    days: z.number().int(),
    started: z.number().int().openapi({ description: 'Runs of this flow started in the period.' }),
    running: z.number().int().openapi({ description: 'Of those, still running or waiting for an answer.' }),
    outcomes: z
      .object({ team: z.number().int(), assistant: z.number().int(), resolved: z.number().int(), takenOver: z.number().int(), timedOut: z.number().int(), failed: z.number().int() })
      .openapi({ description: 'How those that ended did: handed to the team (or reached the end of their steps), to the AI assistant, resolved, taken over by a member, left unanswered for 30 minutes, or failed.' }),
    steps: z
      .array(z.object({ stepId: z.string(), reached: z.number().int(), choices: z.array(z.object({ choiceId: z.string(), chosen: z.number().int() })) }))
      .openapi({ description: 'Each step those runs reached, with how many reached it, and for a question how many chose each button, `other` being an answer typed that matched none. Steps of earlier versions keep their IDs.' }),
  })
  .openapi('FlowStats');

export const getFlowStatsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/flows/{flowId}/stats',
  tags: ['conversations'],
  operationId: 'getFlowStats',
  summary: "A flow's numbers for runs started in the last 7, 30 or 90 days (ADR-0042 step 2). For supervisors, and API keys. From API minor 38.",
  security: bearer,
  request: { params: flowParams, query: z.object({ days: z.enum(['7', '30', '90']).default('30') }) },
  responses: { 200: { description: 'Numbers', ...json(FlowStatsSchema) }, default: problemResponse },
});

export const ConversationEventSchema = z
  .object({
    id: z.string(),
    type: z.string().openapi({ description: '`assigned`, `team_changed`, `status_changed`, `tags_changed`, `priority_changed`, `language_changed`, `spam_changed`, `reopened`; from API minor 35, `target_met` and `target_missed`, with `kind` and `targetName` in `details` (ADR-0041). Others may come.' }),
    actor: z.object({
      type: z.enum(['visitor', 'member', 'system']),
      id: z.string().nullable(),
      name: z.string().nullable().openapi({ description: "A member's name. Null for the visitor and the system." }),
    }),
    automation: z.object({ ruleId: z.string(), ruleName: z.string() }).nullable().openapi({ description: 'The automation rule that did it (ADR-0040), and its name at the time. Null when no rule did.' }),
    details: z.record(z.string(), z.unknown()).openapi({ description: 'What changed, such as `teamId`, `assignedMemberId`, `status` or `tagIds`.' }),
    createdAt: z.string(),
  })
  .openapi('ConversationEvent');

export const listConversationEventsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/events',
  tags: ['conversations'],
  operationId: 'listConversationEvents',
  summary: "A conversation's latest 100 changes, oldest first: who assigned it, moved it, changed its status or tags, by hand or by an automation rule. For every member. From API minor 33.",
  security: bearer,
  request: { params: workspaceParams.extend({ conversationId: z.string() }) },
  responses: { 200: { description: 'Events', ...json(z.object({ data: z.array(ConversationEventSchema) })) }, default: problemResponse },
});

export const EmailSuppressionSchema = z
  .object({ email: z.string(), reason: z.enum(['unsubscribe', 'bounce', 'complaint', 'manual']), createdAt: z.number() })
  .openapi('EmailSuppression');

const SuppressionBody = z.strictObject({ email: z.email().max(254) });

export const listEmailSuppressionsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/email-suppressions',
  tags: ['email'],
  operationId: 'listEmailSuppressions',
  summary: 'Addresses this workspace must not email. For supervisors.',
  security: bearer,
  request: { params: workspaceParams, query: PaginationQuery },
  responses: { 200: { description: 'Addresses', ...json(page(EmailSuppressionSchema)) }, default: problemResponse },
});

export const addEmailSuppressionRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/email-suppressions',
  tags: ['email'],
  operationId: 'addEmailSuppression',
  summary: 'Add an address by hand. For supervisors.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(SuppressionBody) } },
  responses: { 204: { description: 'Listed' }, default: problemResponse },
});

/** A POST with a body, because a path would put the address in request logs. */
export const removeEmailSuppressionRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/email-suppressions/remove',
  tags: ['email'],
  operationId: 'removeEmailSuppression',
  summary: 'Remove an address added by hand. For supervisors.',
  description: 'Refuses with 409 for anyone who unsubscribed, whose bounce or complaint is on record.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(SuppressionBody) } },
  responses: { 204: { description: 'Removed' }, default: problemResponse },
});


// ---------- Conversations and messages, for agents ----------

const conversationParams = workspaceParams.extend({ conversationId: z.string() });


export const TagSchema = z.object({ id: z.string(), name: z.string() }).openapi('Tag');

const VisitorPageSchema = z.object({ url: z.string(), at: z.string().openapi({ description: 'When the widget reported it.' }) });

export const ConversationRatingSchema = z
  .object({ value: z.enum(['good', 'bad']), comment: z.string().nullable(), at: z.string() })
  .openapi('ConversationRating');

export const ConversationChannelSchema = z
  .enum(['web', 'whatsapp', 'messenger', 'instagram', 'email', 'telegram'])
  .openapi('ConversationChannel', {
    description:
      'Where the customer writes from: `web`, the website widget, `whatsapp` (ADR-0026), `messenger`, Facebook Messenger (ADR-0027, from API minor 9), `instagram`, Instagram direct messages (ADR-0028, from API minor 12), `email`, email forwarded from a support address (ADR-0030, from API minor 14), or `telegram`, a Telegram bot (ADR-0036, from API minor 27).',
  });

// ---------- Response-time targets (ADR-0041) ----------

const TargetMinutes = z.number().int().min(1).max(43_200);

export const ResponseTargetConditionSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('website'), websiteIds: AutomationIds }),
    z.strictObject({ type: z.literal('channel'), channels: z.array(ConversationChannelSchema).min(1).max(6) }),
    z.strictObject({ type: z.literal('team'), teamIds: AutomationIds }),
    z.strictObject({ type: z.literal('priority'), priorities: z.array(z.enum(['low', 'normal', 'high', 'urgent'])).min(1).max(4) }),
  ])
  .openapi('ResponseTargetCondition');

export const ResponseTargetSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    position: z.number().int().openapi({ description: 'Its place in the list, from 0. A conversation takes the first enabled target whose conditions all hold.' }),
    conditions: z.array(ResponseTargetConditionSchema).openapi({ description: 'All must hold. None means every conversation.' }),
    firstReplyMinutes: z.number().int().nullable().openapi({ description: "From the customer's first message to the team's first public reply. Null: no first-reply target." }),
    nextReplyMinutes: z.number().int().nullable().openapi({ description: "From a customer's message after a team reply to the team's next public reply. Null: none." }),
    resolutionMinutes: z.number().int().nullable().openapi({ description: 'From the start of the conversation, or its reopening, to its being resolved, leaving out time pending. Null: none.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('ResponseTarget', { description: "Times count only inside the website's opening hours when it has them, and all hours when it does not." });

const responseTargetFields = {
  name: SafeName,
  enabled: z.boolean().optional().openapi({ description: 'On when omitted on create.' }),
  conditions: z.array(ResponseTargetConditionSchema).max(10),
  firstReplyMinutes: TargetMinutes.nullable().optional(),
  nextReplyMinutes: TargetMinutes.nullable().optional(),
  resolutionMinutes: TargetMinutes.nullable().optional(),
};
const responseTargetParams = workspaceParams.extend({ responseTargetId: z.string() });
const responseTargetErrors = 'A website or team it names that is not in this workspace: `invalid_target`. No time at all: `validation_failed`.';

export const listResponseTargetsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/response-targets',
  tags: ['conversations'],
  operationId: 'listResponseTargets',
  summary: "The workspace's response-time targets, in order. For supervisors, and API keys. From API minor 35.",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Targets', ...json(z.object({ data: z.array(ResponseTargetSchema), limit: z.number().int() })) }, default: problemResponse },
});

export const createResponseTargetRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/response-targets',
  tags: ['conversations'],
  operationId: 'createResponseTarget',
  summary: 'Add a response-time target, last in the list. For supervisors; not with an API key. From API minor 35.',
  description: `A workspace holds 20: \`too_many_targets\`. ${responseTargetErrors} Open and pending conversations are looked at again within minutes; a target's clocks start no earlier than when it was added.`,
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject(responseTargetFields)) } },
  responses: { 201: { description: 'Target', ...json(ResponseTargetSchema) }, default: problemResponse },
});

export const updateResponseTargetRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/response-targets/{responseTargetId}',
  tags: ['conversations'],
  operationId: 'updateResponseTarget',
  summary: 'Change a response-time target, or turn it on or off. For supervisors; not with an API key. From API minor 35.',
  description: `${responseTargetErrors} Clocks already running keep their start, and take the new times.`,
  security: bearer,
  request: {
    params: responseTargetParams,
    body: {
      required: true,
      ...json(
        z
          .strictObject({
            name: SafeName.optional(),
            enabled: z.boolean().optional(),
            conditions: responseTargetFields.conditions.optional(),
            firstReplyMinutes: responseTargetFields.firstReplyMinutes,
            nextReplyMinutes: responseTargetFields.nextReplyMinutes,
            resolutionMinutes: responseTargetFields.resolutionMinutes,
          })
          .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change'),
      ),
    },
  },
  responses: { 200: { description: 'Target', ...json(ResponseTargetSchema) }, default: problemResponse },
});

export const deleteResponseTargetRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/response-targets/{responseTargetId}',
  tags: ['conversations'],
  operationId: 'deleteResponseTarget',
  summary: 'Delete a response-time target. Its clocks stop; what was met or missed stays on record. For supervisors; not with an API key. From API minor 35.',
  security: bearer,
  request: { params: responseTargetParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const reorderResponseTargetsRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/response-targets/order',
  tags: ['conversations'],
  operationId: 'reorderResponseTargets',
  summary: 'Put the response-time targets in a new order. For supervisors; not with an API key. From API minor 35.',
  description: 'Names every target of the workspace once, first to last. Otherwise: `order_mismatch`.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ targetIds: z.array(AutomationId).max(20) })) } },
  responses: { 200: { description: 'Targets', ...json(z.object({ data: z.array(ResponseTargetSchema), limit: z.number().int() })) }, default: problemResponse },
});

export const ConversationSchema = z
  .object({
    id: z.string(),
    websiteId: z.string(),
    contactId: z.string(),
    contactName: z.string().nullable(),
    contactEmail: z.string().nullable().openapi({ description: 'Given by the visitor. Never verified.' }),
    tags: z.array(TagSchema),
    assignedMemberId: z.string().nullable(),
    teamId: z.string().nullable().openapi({ description: 'Its team (ADR-0031), or null. From API minor 16.' }),
    status: ConversationStatusSchema,
    priority: ConversationPrioritySchema,
    subject: z.string().nullable(),
    spamAt: z.string().nullable().optional().openapi({ description: 'Only for an email conversation: when it was put in Spam, or null if it is not spam.' }),
    version: z.number().int(),
    lastMessageSeq: z.number().int(),
    lastMessageAt: z.string().nullable(),
    lastReadSeq: z.number().int().openapi({ description: "The caller's read position, for unread counts." }),
    createdAt: z.string(),
    updatedAt: z.string(),
    assistantState: AssistantStateSchema.nullable().openapi({ description: 'The AI assistant here: `answering`, `handed_over` to the team, `stopped` because a member stepped in, or null if it never took part.' }),
    helpArticleId: z.string().nullable().openapi({ description: 'The help article the visitor was reading when they started it, from "Still need help?" in the widget. It may since have been deleted.' }),
    visitorLanguage: LanguageTagSchema.nullable().openapi({ description: "The visitor's language, as their widget or browser gave it. Null for conversations started before it was recorded, until the visitor writes again." }),
    lastMessage: z
      .object({
        text: z.string().openapi({ description: 'The start of the message, at most 140 characters. Empty for a message that is only files.' }),
        senderType: z.enum(['visitor', 'member', 'assistant', 'system']),
        senderId: z.string().nullable().openapi({ description: 'The member who wrote it, or null for anyone else.' }),
        type: z.enum(['text', 'image', 'file', 'system', 'internal_note']),
      })
      .nullable()
      .openapi({ description: 'The newest message, cut short, for a line in the inbox. It may be an internal note. Null when that message has been removed, as retention does.' }),
    searchMatch: z
      .object({
        text: z.string().openapi({ description: 'At most 140 characters of the message, starting up to 40 before the words.' }),
        seq: z.number().int(),
        type: z.enum(['text', 'image', 'file', 'system', 'internal_note']),
      })
      .optional()
      .openapi({ description: 'Only in a search with `q`: the newest message of the conversation that contains the words, which may be an internal note. Absent when only the contact matched.' }),
    visitorPage: VisitorPageSchema.nullable().openapi({ description: "The page the visitor's widget last reported, without its query or fragment. Only the current one is kept. Null when none was reported, or the installation has it turned off." }),
    rating: ConversationRatingSchema.nullable().openapi({ description: 'What the visitor said of the conversation once it was resolved. Null when they have not rated it. A new rating replaces the last.' }),
    visitorReadSeq: z.number().int().openapi({ description: 'How far the visitor has read, as a public sequence number: compare it with a message\'s `publicSeq`. 0 when they have read nothing.' }),
    channel: ConversationChannelSchema,
    whatsappWindowEndsAt: z.string().nullable().optional().openapi({
      description:
        "On WhatsApp: when Meta's 24-hour window for replies ends, 24 hours after the customer last wrote. Past it a reply is refused with 409 `whatsapp_window_closed`; internal notes are not affected. Null when the customer has not written; absent for the website.",
    }),
    messengerWindowEndsAt: z.string().nullable().optional().openapi({
      description:
        "On Messenger, the same as `whatsappWindowEndsAt`: past it a reply is refused with 409 `messenger_window_closed`. On Instagram, the same window, refused with 409 `instagram_window_closed` (from API minor 13). Absent for other channels. From API minor 10.",
    }),
    telegramBlocked: z.boolean().optional().openapi({
      description: 'On Telegram: whether the customer has blocked the bot. While they have, a reply is refused with 409 `telegram_blocked`; internal notes are not affected. Absent for other channels. From API minor 28.',
    }),
    responseTargets: ResponseTargetsStateSchema.nullable().optional().openapi({
      description: 'The response-time target that applies (ADR-0041), and its running clocks. Null when none applies. Worked out in the background a few seconds after a change. From API minor 35.',
    }),
  })
  .openapi('Conversation');

export const AttachmentSchema = z
  .object({ id: z.string(), filename: z.string(), contentType: z.string(), size: z.number().int(), status: z.enum(['pending', 'ready', 'rejected']), url: z.string() })
  .openapi('Attachment');

export const MessageTranslationSchema = z.object({ language: z.string(), content: z.string() }).openapi('MessageTranslation');

export const MessageSchema = z
  .object({
    id: z.string(),
    conversationId: z.string(),
    seq: z.number().int(),
    publicSeq: z.number().int().nullable().openapi({ description: 'Null for internal notes.' }),
    clientMessageId: z.string().nullable(),
    sender: z.object({ type: z.enum(['visitor', 'member', 'system']), id: z.string().nullable(), displayName: z.string().nullable(), removed: z.boolean().optional() }),
    type: z.enum(['text', 'image', 'file', 'system', 'internal_note']),
    visibility: z.enum(['public', 'internal']),
    content: z.string(),
    attachments: z.array(AttachmentSchema),
    createdAt: z.string(),
    metadata: z.record(z.string(), z.unknown()),
    assistant: AssistantMessageSchema.optional().openapi({ description: 'Present when the AI assistant wrote it, as a system message. `sender.displayName` is its name.' }),
    greeting: GreetingRefSchema.optional().openapi({ description: "A website's greeting that the visitor answered (ADR-0032), as a system message. From API minor 19." }),
    automation: z.object({ ruleId: z.string(), ruleName: z.string() }).optional().openapi({ description: 'An internal note an automation rule wrote (ADR-0040): the rule, and its name at the time. Its sender is the member who last saved the rule. From API minor 33. From API minor 34, also a message a rule sent to the customer, as a system message.' }),
    mentions: MentionsSchema.optional().openapi({ description: 'On an internal note, whom it mentions (ADR-0044). From API minor 40.' }),
    flow: z
      .object({ flowId: z.string(), flowName: z.string(), stepId: z.string(), choices: z.array(z.object({ id: z.string(), label: z.string() })).optional() })
      .optional()
      .openapi({ description: "From API minor 37: a chatbot flow's message to the customer (ADR-0042), as a system message: the flow, its name at the time, its step, and a question's buttons." }),
    inStorage: z.literal(true).optional().openapi({ description: 'From API minor 46: the message is in file storage (ADR-0049). It reads as any other, but translating it or sending it again answers 409 `message_in_storage`. Absent otherwise. Only in a list of messages.' }),
    translations: z.array(MessageTranslationSchema).optional().openapi({ description: "Machine translations of a visitor's message for the team (ADR-0024), one per language. Absent when there are none." }),
    original: OriginalSchema.optional().openapi({ description: 'A reply sent translated (ADR-0024): `content` is what the visitor received, and this is what the member wrote, in their language.' }),
    email: z
      .object({
        from: z.string().optional().openapi({ description: "The address it was sent from, when that is not the contact's own. The address is whatever the email claimed: it is not proven." }),
        filesNotKept: z.number().int().optional().openapi({ description: 'How many of its attachments were not kept: of a kind OpenChat does not store, or more than five.' }),
        cc: z.array(z.string()).optional().openapi({ description: 'On an email conversation, the addresses the email was copied to. They get nothing from OpenChat. From API minor 14.' }),
        proven: z.boolean().optional().openapi({ description: "On an email conversation, whether the sender's mail server proved the address in `From`, by DKIM or DMARC. From API minor 14." }),
        delivery: z.enum(['sending', 'sent', 'failed']).optional().openapi({ description: 'On a reply in an email conversation, by a member or the assistant: whether its email went. `failed` can be tried again. From API minor 15.' }),
        error: z
          .object({ reason: z.enum(['suppressed', 'no_address', 'too_large', 'unavailable']) })
          .optional()
          .openapi({ description: "Why a reply's email was not sent: the address asked for no more email, the contact has no address, its files were too large, or the email could not be sent." }),
      })
      .optional()
      .openapi({ description: 'Present when the visitor sent this by answering a reply email (ADR-0029), not in the widget, on every customer message in an email conversation (ADR-0030), and on every reply there.' }),
    whatsapp: z
      .object({
        media: z.enum(['pending', 'failed']).optional().openapi({ description: '`pending` while the file is fetched from WhatsApp, and `failed` when it could not be kept, as for a file too large or of a type OpenChat does not store. Absent once the file is among `attachments`.' }),
        unsupported: z.string().optional().openapi({ description: "WhatsApp's name for what was sent, such as `order`, when OpenChat cannot show it. It can be seen in WhatsApp." }),
        delivery: z.enum(['sending', 'sent', 'delivered', 'read', 'failed']).optional().openapi({
          description: "A reply on WhatsApp, by a member or the assistant: `sending` until Meta has taken all of it, then Meta's status, the least advanced of its parts (its text, and each file). `failed` if any part failed: see `error`.",
        }),
        error: z
          .object({
            reason: z.enum(['window_closed', 'not_connected', 'unavailable', 'meta']).openapi({
              description: "`window_closed`: 24 hours had passed since the customer last wrote. `not_connected`: the website's WhatsApp number is off or gone, or the customer's identity is. `unavailable`: Meta could not be reached for too long, or a file was gone. `meta`: Meta refused it, with its error `code`.",
            }),
            code: z.number().int().optional().openapi({ description: "Meta's error code, such as 131026 for a number that cannot receive it." }),
          })
          .optional()
          .openapi({ description: 'Why a reply failed. It can be sent again with retryWhatsAppMessage.' }),
        template: z
          .object({ name: z.string(), language: z.string(), category: z.enum(['utility', 'marketing', 'authentication', 'other']) })
          .optional()
          .openapi({ description: 'A message template a member sent (ADR-0034, from API minor 24): `content` is its text as filled in.' }),
      })
      .optional()
      .openapi({ description: 'For a message on WhatsApp: what is not in `content` or `attachments`, and the delivery of a reply (ADR-0026). Absent otherwise.' }),
    messenger: z
      .object({
        media: z.enum(['pending', 'failed']).optional().openapi({ description: '`pending` while the file is fetched from Messenger, and `failed` when it could not be kept. Absent once the file is among `attachments`.' }),
        unsupported: z.string().optional().openapi({ description: 'What was sent, such as `reaction` or `template`, when OpenChat cannot show it. It can be seen in Messenger.' }),
        delivery: z.enum(['sending', 'sent', 'delivered', 'read', 'failed']).optional().openapi({
          description: "A reply on Messenger, by a member or the assistant (from API minor 10): `sending` until Meta has taken all of it, then Meta's status, the least advanced of its parts (its text, and each file). `failed` if any part failed: see `error`.",
        }),
        error: z
          .object({
            reason: z.enum(['window_closed', 'not_connected', 'unavailable', 'meta']).openapi({
              description: "`window_closed`: 24 hours had passed since the customer last wrote. `not_connected`: the website's Page is off or gone, or the customer's identity is. `unavailable`: Meta could not be reached for too long, or a file was gone. `meta`: Meta refused it, with its error `code`.",
            }),
            code: z.number().int().optional().openapi({ description: "Meta's error code, such as 551 for a person who cannot be reached." }),
          })
          .optional()
          .openapi({ description: 'Why a reply failed. It can be sent again with retryMessengerMessage.' }),
        echo: z.literal(true).optional().openapi({ description: "A reply the Page sent from outside OpenChat, such as Meta Business Suite, shown so that the team sees the whole conversation. A system message with no member as its author (from API minor 10)." }),
      })
      .optional()
      .openapi({
        description:
          "For a message on Messenger: what is not in `content` or `attachments`, the delivery of a reply, and whether it was sent from Messenger itself (ADR-0027, from API minor 9). Also on Instagram conversations (ADR-0028, from API minor 12), where `unsupported` can also be `story_mention`, `story_reply`, `share`, `ephemeral` (view-once media), `unsent` (the customer unsent a message) or `unsupported` (Meta does not say what). Absent otherwise.",
      }),
    telegram: z
      .object({
        media: z.enum(['pending', 'failed']).optional().openapi({ description: '`pending` while the file is fetched from Telegram, and `failed` when it could not be kept. Absent once the file is among `attachments`.' }),
        unsupported: z.string().optional().openapi({
          description: 'What was sent when OpenChat cannot show it, such as `location`, `venue`, `contact`, `poll`, `dice`, `sticker` (an animated one, whose emoji is the content), `large_file` (over the 20 MB a bot may download) or `unsupported`. It can be seen in Telegram.',
        }),
        edited: z.literal(true).optional().openapi({ description: 'The customer edited an earlier message, and `content` is its new text. The original is kept as it was.' }),
        reaction: z.literal(true).optional().openapi({ description: 'The customer reacted to a message, and `content` is the emoji.' }),
        started: z.literal(true).optional().openapi({ description: 'The customer tapped Start, which begins a chat with a bot. `content` is empty.' }),
        start: z.string().optional().openapi({ description: "The payload of the t.me link they came by (`t.me/<bot>?start=<payload>`), so a business can tell where they came from." }),
        event: z.enum(['blocked', 'unblocked']).optional().openapi({ description: 'On a system message: the customer blocked the bot, or started it again.' }),
        delivery: z.enum(['sending', 'sent', 'failed']).optional().openapi({
          description: "A reply on Telegram, by a member or the assistant (from API minor 28): `sending` until Telegram has taken all of it (its text, and each file), then `sent`. Telegram sends no receipts, so there is no delivered or read. `failed` if any part failed: see `error`.",
        }),
        error: z
          .object({
            reason: z.enum(['blocked', 'not_connected', 'unavailable', 'telegram']).openapi({
              description: "`blocked`: the customer has blocked the bot. `not_connected`: the website's bot is off or gone, or the customer's identity is. `unavailable`: Telegram could not be reached for too long, or a file was gone. `telegram`: Telegram refused it, with its `code` and `description`.",
            }),
            code: z.number().int().optional().openapi({ description: "Telegram's error code, such as 400." }),
            description: z.string().optional().openapi({ description: "Telegram's words for what was wrong, in English, such as `Bad Request: chat not found`." }),
          })
          .optional()
          .openapi({ description: 'Why a reply failed. It can be sent again with retryTelegramMessage.' }),
      })
      .optional()
      .openapi({ description: 'For a message on Telegram (ADR-0036, from API minor 27): what is not in `content` or `attachments`. Absent otherwise.' }),
  })
  .openapi('Message');

const SeqQuery = z.coerce.number().int().min(0);

export const listConversationsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/conversations',
  tags: ['conversations'],
  operationId: 'listConversations',
  summary: 'An inbox view, most recent first',
  security: bearer,
  request: {
    params: workspaceParams,
    query: PaginationQuery.extend({
      status: ConversationStatusSchema.default('open'),
      assignee: z.string().max(64).optional().openapi({ description: 'A member ID, `me`, or `none`.' }),
      team: z.string().max(64).optional().openapi({ description: "A team's ID, or `mine` for the teams the caller is in. Ignored with `q` or `spam`. From API minor 16." }),
      website: z.string().max(64).optional().openapi({ description: "A website's ID, for its conversations on every channel. Ignored with `q` or `spam`. From API minor 42." }),
      q: z.string().trim().min(1).max(254).optional().openapi({ description: "Only conversations whose contact's name or email, or one of whose messages or internal notes, contains this, ignoring case for the letters A to Z. A search looks in every status and for every assignee: `status` and `assignee` are ignored. A row whose message matched carries `searchMatch`." }),
      spam: z.enum(['true', 'false']).optional().transform((v) => v === 'true').openapi({ description: 'Only email conversations marked as spam, in every status and for every assignee: `status` and `assignee` are ignored. Without it, spam is left out of every view, search and sync (ADR-0030).' }),
      updatedAfter: z.string().max(512).optional().openapi({ description: 'A `syncCursor` from an earlier response. Returns everything changed since, in any status, oldest change first. Spam is left out. Other filters are ignored.' }),
      sort: z.enum(['recent', 'due']).default('recent').openapi({ description: '`due`: only conversations with a running response-time clock, the soonest due first (ADR-0041). Ignored with `q`, `spam` or `updatedAfter`. From API minor 35.' }),
      overdue: z.enum(['true', 'false']).optional().transform((v) => v === 'true').openapi({ description: 'Only conversations with a response-time clock past due, the longest overdue first. Ignored with `q`, `spam` or `updatedAfter`. From API minor 35.' }),
    }),
  },
  responses: { 200: { description: 'Conversations', ...json(page(ConversationSchema).extend({ syncCursor: z.string().openapi({ description: 'Pass as `updatedAfter` to catch up later.' }) })) }, default: problemResponse },
});

export const getConversationRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}',
  tags: ['conversations'],
  operationId: 'getConversation',
  summary: 'Get a conversation',
  security: bearer,
  request: { params: conversationParams },
  responses: { 200: { description: 'Conversation', ...json(ConversationSchema) }, default: problemResponse },
});

export const updateConversationRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}',
  tags: ['conversations'],
  operationId: 'updateConversation',
  summary: 'Assign, transfer, change team, resolve, reopen, archive, reprioritise, or mark as spam',
  description: 'Compare-and-set on `expectedVersion`. A stale version answers 409 with the current version.',
  security: bearer,
  request: {
    params: conversationParams,
    body: {
      required: true,
      ...json(
        z
          .strictObject({
            expectedVersion: z.number().int().min(1),
            assignedMemberId: z.string().max(64).nullable().optional(),
            teamId: z.string().max(64).nullable().optional().openapi({ description: 'Puts it in a team, or none with null (ADR-0031). For a supervisor, or an agent while it is theirs or nobody\'s. An unknown team: `invalid_team`. From API minor 16.' }),
            status: ConversationStatusSchema.optional(),
            priority: ConversationPrioritySchema.optional(),
            visitorLanguage: LanguageTagSchema.optional().openapi({ description: "Corrects the visitor's language. Supervisors only." }),
            spam: z.boolean().optional().openapi({ description: 'Email conversations only (ADR-0030). `false` is Not spam: it leaves Spam, and the sender is trusted, so their unproven email goes to the inbox. `true` is Mark as spam, which also takes that trust away.' }),
          })
          .refine((b) => b.assignedMemberId !== undefined || b.teamId !== undefined || b.status !== undefined || b.priority !== undefined || b.visitorLanguage !== undefined || b.spam !== undefined, 'Nothing to change'),
      ),
    },
  },
  responses: { 200: { description: 'Updated', ...json(ConversationSchema) }, default: problemResponse },
});

export const listMessagesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages',
  tags: ['conversations'],
  operationId: 'listMessages',
  summary: 'Messages, including internal notes, oldest first',
  security: bearer,
  request: {
    params: conversationParams,
    query: z.object({
      afterSeq: SeqQuery.optional().openapi({ description: 'Forward from this sequence number, for catch-up.' }),
      beforeSeq: SeqQuery.optional().openapi({ description: 'Backward from this sequence number, for history.' }),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }),
  },
  responses: { 200: { description: 'Messages', ...json(z.object({ data: z.array(MessageSchema) })) }, default: problemResponse },
});

// ---------- Automatic translation (ADR-0024) ----------

export const TranslationSettingsSchema = z
  .object({
    available: z.boolean().openapi({ description: 'False when the installation has no Workers AI or no assistant queue. Nothing is translated then.' }),
    enabled: z.boolean(),
    model: z.string().openapi({ description: "The model for visitors' messages." }),
    models: z.array(z.object({ id: z.string(), label: z.string() })),
    usage: z.object({ day: z.string(), characters: z.number().int(), limit: z.number().int() }).openapi({ description: 'Characters translated today (UTC), and the daily limit.' }),
  })
  .openapi('TranslationSettings');

export const getTranslationSettingsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/translation',
  tags: ['conversations'],
  operationId: 'getTranslationSettings',
  summary: "Whether visitors' messages are translated for the team, and with which model",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Settings', ...json(TranslationSettingsSchema) }, default: problemResponse },
});

export const updateTranslationSettingsRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/translation',
  tags: ['conversations'],
  operationId: 'updateTranslationSettings',
  summary: 'Turn translation on or off, or choose its model. For supervisors.',
  description: 'Audited. Refused with 409 `translation_unavailable` on an installation without Workers AI.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ enabled: z.boolean(), model: z.string().max(128) })) } },
  responses: { 200: { description: 'Settings', ...json(TranslationSettingsSchema) }, default: problemResponse },
});

export const translateMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages/{messageId}/translation',
  tags: ['conversations'],
  operationId: 'translateMessage',
  summary: "Translate a visitor's message into the caller's language, or another of OpenChat's",
  description: 'Returns the stored translation if there is one. Counts against the daily limit; 429 `translation_limit` past it, 502 `translation_failed` if the model fails.',
  security: bearer,
  request: { params: conversationParams.extend({ messageId: z.string() }), body: { required: true, ...json(z.strictObject({ language: AppLanguageSchema.optional() })) } },
  responses: { 200: { description: 'Translation', ...json(MessageTranslationSchema) }, default: problemResponse },
});

export const rewriteReplyRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/rewrite',
  tags: ['conversations'],
  operationId: 'rewriteReply',
  summary: "Improve the wording of the caller's own draft with AI (ADR-0043). From API minor 40.",
  description:
    "Returns a suggestion. Nothing is sent, stored or logged. Counts as one answer against the assistant's daily limit: 429 `rewrite_limit` past it, 502 `rewrite_failed` if the model fails, 409 `rewrite_unavailable` without Workers AI, which `available` in getTranslationSettings also tells.",
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ content: z.string().trim().min(1).max(4000), style: z.enum(['correct', 'shorter', 'friendlier', 'formal']) })) } },
  responses: { 200: { description: 'The suggestion', ...json(z.object({ content: z.string() })) }, default: problemResponse },
});

export const sendMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages',
  tags: ['conversations'],
  operationId: 'sendMessage',
  summary: 'Send a reply or an internal note',
  description:
    "On WhatsApp (ADR-0026), a reply is committed, then sent by a job: follow `whatsapp.delivery` on the message. Past Meta's 24-hour window it is refused with 409 `whatsapp_window_closed`; see the conversation's `whatsappWindowEndsAt`. On Messenger (ADR-0027), the same: follow `messenger.delivery`; past the window a reply is refused with 409 `messenger_window_closed`; see `messengerWindowEndsAt`. On Instagram (ADR-0028), the same as Messenger, with 409 `instagram_window_closed` and a text limit of 1,000 bytes per part. On Telegram (ADR-0036, from API minor 28), follow `telegram.delivery`; there is no window, but while the customer has blocked the bot a reply is refused with 409 `telegram_blocked`.",
  security: bearer,
  request: {
    params: conversationParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          clientMessageId: z.string().min(8).max(64),
          type: z.enum(['text', 'internal_note']),
          content: z.string().trim().max(16000),
          attachmentIds: z.array(z.string().max(64)).max(10).optional().openapi({ description: 'Files uploaded to this conversation by this member. Content may be empty if there is at least one.' }),
          translate: z.boolean().optional().openapi({
            description:
              "Send a reply translated into the visitor's language when the workspace translates and they read another (ADR-0024). If it cannot be translated, nothing is sent: 409 `translation_unavailable`, 429 `translation_limit`, or 502 `translation_failed`. Send again without it to send the words as written.",
          }),
          mentions: z
            .strictObject({ memberIds: z.array(z.string().max(64)).max(50).default([]), teamIds: z.array(z.string().max(64)).max(20).default([]) })
            .optional()
            .openapi({ description: 'Only on an internal note: the members and teams it mentions, who are told of it. The words are in `content`. An ID that is not of this workspace is left out. From API minor 40.' }),
        }).refine((body) => body.content.length > 0 || (body.attachmentIds?.length ?? 0) > 0, { message: 'Write something or attach a file' }),
      ),
    },
  },
  responses: {
    201: { description: 'Committed', ...json(MessageSchema) },
    200: { description: 'A replay of an existing clientMessageId. Returns the original.', ...json(MessageSchema) },
    default: problemResponse,
  },
});

const TemplateSendSchema = z.strictObject({
  clientMessageId: z.string().min(8).max(64),
  templateId: z.string().max(64),
  header: z.record(z.string().max(40), z.string().trim().min(1).max(60)).optional().openapi({ description: "A value for each of the template's `headerVariables`, by name." }),
  body: z.record(z.string().max(40), z.string().trim().min(1).max(1000)).optional().openapi({ description: "A value for each of its `bodyVariables`, by name." }),
});

export const sendWhatsAppTemplateRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/whatsapp/template',
  tags: ['conversations'],
  operationId: 'sendWhatsAppTemplate',
  summary: 'Send a WhatsApp message template (ADR-0034)',
  description:
    "For writing to a WhatsApp customer after Meta's 24-hour window, or at any time. The template must be one listWhatsAppTemplates offers, for the conversation's website, with a value for each of its variables: 400 `template_not_offered` or `template_variables`. The message is committed as the member's, with the template's text filled in, then sent by a job, as a reply is: follow `whatsapp.delivery`. A resolved conversation is opened again, so that the customer's answer comes back to it. Meta charges the business for each template it delivers. 30 a minute for a member: 429 `rate_limited`; a workspace's daily allowance: 429 `whatsapp_template_limit`. Needs the right to reply.",
  security: bearer,
  request: {
    params: conversationParams,
    body: {
      required: true,
      ...json(
        TemplateSendSchema,
      ),
    },
  },
  responses: {
    201: { description: 'Committed', ...json(MessageSchema) },
    200: { description: 'A replay of an existing clientMessageId. Returns the original.', ...json(MessageSchema) },
    default: problemResponse,
  },
});

export const startWhatsAppTemplateRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}/whatsapp/template',
  tags: ['contacts'],
  operationId: 'startWhatsAppTemplate',
  summary: 'Write first to a WhatsApp contact with a template (ADR-0034)',
  description:
    "Starts a new WhatsApp conversation with a contact, assigned to the member, whose first message is the template; then as sendWhatsAppTemplate. Only for a contact who wrote to the business on WhatsApp, through the number they wrote to, while it is connected and on: 409 `no_whatsapp` otherwise. OpenChat never writes to a number typed in. The answer is the message; its `conversationId` is the new conversation. 409 `conversation_refused` when the installation allows no new conversation, as a Cloud plan's monthly allowance. Needs the right to reply.",
  security: bearer,
  request: { params: workspaceParams.extend({ contactId: z.string() }), body: { required: true, ...json(TemplateSendSchema) } },
  responses: {
    201: { description: 'Started', ...json(MessageSchema) },
    200: { description: 'A replay of an existing clientMessageId. Returns the original.', ...json(MessageSchema) },
    default: problemResponse,
  },
});

export const retryWhatsAppMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages/{messageId}/whatsapp-retry',
  tags: ['conversations'],
  operationId: 'retryWhatsAppMessage',
  summary: 'Send a failed WhatsApp reply again',
  description:
    "The parts that failed are sent again, and those after them; parts Meta took are not sent twice. 409 `whatsapp_window_closed` when Meta's 24-hour window has ended, and 409 `not_failed` when the message is not a failed WhatsApp reply. Needs the right to reply.",
  security: bearer,
  request: { params: conversationParams.extend({ messageId: z.string().max(64) }) },
  responses: { 200: { description: 'Sending again', ...json(MessageSchema) }, default: problemResponse },
});

export const WhatsAppTemplateSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    language: z.string().openapi({ description: "Meta's language code, such as `en_US`." }),
    category: z.enum(['utility', 'marketing', 'authentication', 'other']),
    status: z.string().openapi({ description: "Meta's status in lower case: `approved`, `pending`, `rejected`, `paused`, `disabled`, and others Meta may add." }),
    offered: z.boolean().openapi({ description: 'Whether OpenChat can send it: an approved utility template it can fill in.' }),
    reason: z
      .enum(['not_approved', 'category', 'media_header', 'link_variable', 'button', 'other'])
      .nullable()
      .openapi({ description: 'Why it is not offered: not approved by Meta; not a utility template; a header with media; a link with a variable; a button that needs a value; or something else OpenChat cannot fill in. Null when offered.' }),
    header: z.string().nullable(),
    body: z.string(),
    footer: z.string().nullable(),
    buttons: z.array(z.object({ type: z.enum(['quick_reply', 'url', 'phone_number', 'other']), text: z.string() })),
    headerVariables: z.array(z.string()).openapi({ description: 'The variables in the header, such as `1` for `{{1}}` or `order` for `{{order}}`, in order.' }),
    bodyVariables: z.array(z.string()),
  })
  .openapi('WhatsAppTemplate');

export const listWhatsAppTemplatesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/whatsapp/templates',
  tags: ['conversations'],
  operationId: 'listWhatsAppTemplates',
  summary: "The website's WhatsApp message templates (ADR-0034)",
  description:
    "A copy of the templates Meta lists for the connected WhatsApp Business Account, read again when it is more than 5 minutes old or with `refresh=true`. Templates are made in WhatsApp Manager. When Meta cannot be reached, the copy is returned with `stale: true`. 404 when the website has no WhatsApp connection turned on. Needs the right to reply.",
  security: bearer,
  request: { params: websiteParams, query: z.object({ refresh: z.enum(['true', 'false']).optional() }) },
  responses: {
    200: {
      description: 'Templates, by name and language',
      ...json(z.object({ syncedAt: z.string().nullable().openapi({ description: 'When the copy was read from Meta.' }), stale: z.boolean(), templates: z.array(WhatsAppTemplateSchema) })),
    },
    default: problemResponse,
  },
});

export const retryMessengerMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages/{messageId}/messenger-retry',
  tags: ['conversations'],
  operationId: 'retryMessengerMessage',
  summary: 'Send a failed Messenger reply again',
  description:
    "The parts that failed are sent again, and those after them; parts Meta took are not sent twice. 409 `messenger_window_closed` when Meta's 24-hour window has ended, and 409 `not_failed` when the message is not a failed Messenger reply. Needs the right to reply. From API minor 10.",
  security: bearer,
  request: { params: conversationParams.extend({ messageId: z.string().max(64) }) },
  responses: { 200: { description: 'Sending again', ...json(MessageSchema) }, default: problemResponse },
});

export const retryTelegramMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages/{messageId}/telegram-retry',
  tags: ['conversations'],
  operationId: 'retryTelegramMessage',
  summary: 'Send a failed Telegram reply again',
  description:
    "The parts that failed are sent again, and those after them; parts Telegram took are not sent twice. 409 `telegram_blocked` while the customer has blocked the bot, and 409 `not_failed` when the message is not a failed Telegram reply. Needs the right to reply. From API minor 28.",
  security: bearer,
  request: { params: conversationParams.extend({ messageId: z.string().max(64) }) },
  responses: { 200: { description: 'Sending again', ...json(MessageSchema) }, default: problemResponse },
});

export const retryEmailMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/messages/{messageId}/email-retry',
  tags: ['conversations'],
  operationId: 'retryEmailMessage',
  summary: "Send a failed reply's email again",
  description: '409 `not_failed` when the message is not a reply in an email conversation whose email failed. Needs the right to reply. From API minor 15.',
  security: bearer,
  request: { params: conversationParams.extend({ messageId: z.string().max(64) }) },
  responses: { 200: { description: 'Sending again', ...json(MessageSchema) }, default: problemResponse },
});

export const markConversationReadRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/read',
  tags: ['conversations'],
  operationId: 'markConversationRead',
  summary: "Move the caller's delivered and read positions forward",
  security: bearer,
  request: {
    params: conversationParams,
    body: { required: true, ...json(z.strictObject({ deliveredSeq: z.number().int().min(0), readSeq: z.number().int().min(0) })) },
  },
  responses: { 204: { description: 'Recorded' }, default: problemResponse },
});

// ---------- The widget, for visitors ----------

const visitor = [{ visitorAuth: [] }];
const ClientMessageId = z.string().min(8).max(64);
const GreetingId = z
  .string()
  .max(GREETING_LIMITS.idChars)
  .optional()
  .openapi({ description: "The greeting the visitor answered (ADR-0032). Its words, read from the website's settings, go before the visitor's message. Ignored if the website has no such greeting, or in a conversation that is open or pending. From API minor 19." });
const InviteToken = z
  .string()
  .max(4096)
  .optional()
  .openapi({ description: "A member's message the visitor answered, as the `invite` frame of connectSiteVisitors gave it (ADR-0032 part 3). It goes before the visitor's message, from that member, who is given the conversation if nobody has it. Ignored if it is not valid for this website or has expired. From API minor 21." });
/** The most that an installation can allow. Its own limit, 4,000 by default, is checked later and given in the bootstrap. */
const VISITOR_CONTENT_MAX = 16000;
const VisitorContent = z.string().trim().min(1).max(VISITOR_CONTENT_MAX);
const visitorConversationParams = z.object({ conversationId: z.string() });

export const WidgetBootstrapSchema = z
  .object({
    websiteId: z.string(),
    settings: WidgetSettingsSchema,
    availability: z.enum(['online', 'offline']),
    opensAt: z.string().optional().openapi({ description: "When the website next opens, if it has opening hours and is closed now. Up to 30 seconds old, as the rest is." }),
    turnstileSiteKey: z.string().optional().openapi({ description: 'Present when this website requires Turnstile for a new visitor.' }),
    reportPage: z.boolean().openapi({ description: 'Whether the widget should say which page the visitor is on, with setVisitorPage. False when the operator turned it off.' }),
    messageMaxChars: z.number().int().openapi({ description: "The longest message this installation accepts from a visitor. A longer one is refused with `message_too_long`." }),
    helpLanguages: z.array(z.string()).openapi({ description: 'Languages with published help articles, most articles first. Empty: the widget shows no Help tab.' }),
    replyEmails: z.boolean().optional().openapi({ description: "Whether a reply the visitor has not read is emailed to them (ADR-0029). The widget then says so under its email field. Absent or false: it is not." }),
    flowOpenings: z
      .array(
        z.object({
          flowId: z.string(),
          steps: z.array(z.object({ stepId: z.string(), content: z.string(), choices: z.array(z.object({ id: z.string(), label: z.string() })).optional() })),
        }),
      )
      .optional()
      .openapi({ description: "The openings of the flows the greetings and the welcome flow start (ADR-0042 step 2): the flow's first messages, and its first question with its buttons, if it starts with one. Only flows that are on. The widget shows them; nothing is stored until the visitor answers. From API minor 38." }),
    credit: z.boolean().optional().openapi({ description: 'Whether the widget shows its "Powered by OpenChat" line (ADR-0051). Absent or false: it must not. From API minor 50.' }),
    siteVisitors: z.boolean().optional().openapi({ description: 'Whether the widget should connect to connectSiteVisitors, so that the team sees this visitor on the Visitors page (ADR-0032 part 2). Absent or false: it must not. From API minor 20.' }),
  })
  .openapi('WidgetBootstrap');

export const VisitorSessionSchema = z
  .object({ visitorId: z.string(), accessToken: z.string(), accessTokenExpiresAt: z.string(), refreshToken: z.string() })
  .openapi('VisitorSession');

export const VisitorConversationSchema = z
  .object({ id: z.string(), status: ConversationStatusSchema, lastSeq: z.number().int().openapi({ description: 'The latest public sequence number.' }), readSeq: z.number().int().openapi({ description: "This visitor's own read position." }), agentReadSeq: z.number().int().openapi({ description: 'How far any agent has read, as a public sequence number.' }), rating: z.enum(['good', 'bad']).nullable().openapi({ description: "This visitor's rating of it, if they gave one." }), createdAt: z.string() })
  .openapi('VisitorConversation', { description: 'A deliberately reduced view, with no assignee, priority, or internal counters.' });

const VisitorConversationStartedSchema = VisitorConversationSchema.extend({ message: VisitorWireMessageSchema }).openapi('VisitorConversationStarted', {
  description: 'The conversation, and the message that started it, so that a client knows it is committed without asking again.',
});

export const widgetBootstrapRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/bootstrap',
  tags: ['widget'],
  operationId: 'widgetBootstrap',
  summary: 'Public configuration. Cached for 30 seconds. The Origin must be allowed for the website.',
  security: [],
  request: { query: z.object({ websiteKey: z.string().max(128) }) },
  responses: { 200: { description: 'Widget configuration', ...json(WidgetBootstrapSchema) }, default: problemResponse },
});

export const createVisitorSessionRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/sessions',
  tags: ['widget'],
  operationId: 'createVisitorSession',
  summary: 'Create or resume an anonymous visitor session. The Origin must be allowed for the website.',
  description: 'A refresh token that is unknown or belongs to another website starts a new visitor, with no history.',
  security: [],
  request: { body: { required: true, ...json(z.strictObject({ websiteKey: z.string().max(128), refreshToken: z.string().max(256).optional(), turnstileToken: z.string().max(2048).optional().openapi({ description: 'Needed to start a new visitor on a website that requires Turnstile. Not needed to resume one.' }) })) } },
  responses: { 200: { description: 'Visitor session', ...json(VisitorSessionSchema) }, default: problemResponse },
});

export const updateVisitorProfileRoute = createRoute({
  method: 'patch',
  path: '/api/v1/widget/me',
  tags: ['widget'],
  operationId: 'updateVisitorProfile',
  summary: 'Provide a name, email, phone number, follow-up consent, or what the website knows about the visitor',
  description: 'A name, email or phone number is typed by the visitor, or given by the page the widget is on, through `OpenChatConfig.user` or `OpenChat.identify()`. An email is unverified, and never merges with an existing contact automatically. `attributes` comes from the page the widget is on, through `OpenChatConfig.attributes` or `OpenChat.setAttributes()`. It is unverified too, and replaces what was there: an empty object clears it.',
  security: visitor,
  request: {
    body: {
      required: true,
      ...json(
        z
          .strictObject({ name: SafeName.optional(), email: z.email().max(254).optional(), phone: z.string().trim().min(1).max(40).regex(NoControl, 'Must not contain control characters').optional(), followUpConsent: z.boolean().optional(), attributes: VisitorAttributesSchema.optional() })
          .refine((b) => b.name !== undefined || b.email !== undefined || b.phone !== undefined || b.followUpConsent !== undefined || b.attributes !== undefined, 'Nothing to change'),
      ),
    },
  },
  responses: { 204: { description: 'Updated' }, default: problemResponse },
});

export const listVisitorConversationsRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/conversations',
  tags: ['widget'],
  operationId: 'listVisitorConversations',
  summary: "The visitor's own conversations",
  security: visitor,
  responses: { 200: { description: 'Conversations', ...json(z.object({ data: z.array(VisitorConversationSchema) })) }, default: problemResponse },
});

export const createVisitorConversationRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/conversations',
  tags: ['widget'],
  operationId: 'createVisitorConversation',
  summary: 'Start a conversation with a first message',
  security: visitor,
  request: {
    body: {
      required: true,
      ...json(
        z.strictObject({
          clientMessageId: ClientMessageId,
          content: VisitorContent,
          helpArticleId: z.string().max(64).optional().openapi({ description: 'The help article the visitor came from. Kept only if it is a published article of this website.' }),
          greetingId: GreetingId,
          invite: InviteToken,
          language: LanguageTagSchema.optional().openapi({ description: "The visitor's language: the widget's, or the browser's when the widget does not speak it." }),
          welcomeFlow: z.literal(true).optional().openapi({ description: "The visitor answered the website's welcome flow (ADR-0042 step 2): its opening goes in before their words, and the flow runs. Ignored when a greeting or a member's message is answered, in a conversation in progress, or when the flow is off. From API minor 38." }),
          flowChoice: z.strictObject({ stepId: z.string().max(32), choiceId: z.string().max(32) }).optional().openapi({ description: "A button of a chatbot flow's question tapped (ADR-0042), with the button's label as `content`. From API minor 38." }),
        }),
      ),
    },
  },
  responses: {
    201: { description: 'Created', ...json(VisitorConversationStartedSchema) },
    200: { description: 'A replay of an existing clientMessageId. Returns the same conversation.', ...json(VisitorConversationStartedSchema) },
    default: problemResponse,
  },
});

export const listVisitorMessagesRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/conversations/{conversationId}/messages',
  tags: ['widget'],
  operationId: 'listVisitorMessages',
  summary: 'Public messages only, oldest first. Here seq is the public sequence.',
  security: visitor,
  request: {
    params: visitorConversationParams,
    query: z.object({ afterSeq: SeqQuery.optional(), beforeSeq: SeqQuery.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
  },
  responses: { 200: { description: 'Messages', ...json(z.object({ data: z.array(VisitorWireMessageSchema) })) }, default: problemResponse },
});

export const sendVisitorMessageRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/conversations/{conversationId}/messages',
  tags: ['widget'],
  operationId: 'sendVisitorMessage',
  summary: 'Send a message. Rate limited per visitor and per website.',
  security: visitor,
  request: { params: visitorConversationParams, body: { required: true, ...json(z.strictObject({ clientMessageId: ClientMessageId, content: z.string().trim().max(VISITOR_CONTENT_MAX), attachmentIds: z.array(z.string().max(64)).max(5).optional(), language: LanguageTagSchema.optional().openapi({ description: "The visitor's language. Kept only if the conversation has none yet." }), greetingId: GreetingId, invite: InviteToken, flowChoice: z.strictObject({ stepId: z.string().max(32), choiceId: z.string().max(32) }).optional().openapi({ description: "A button of a chatbot flow's question tapped (ADR-0042), with the button's label as `content`. From API minor 37." }), welcomeFlow: z.literal(true).optional().openapi({ description: "The visitor answered the website's welcome flow (ADR-0042 step 2): its opening goes in before their words, and the flow runs. Ignored when a greeting or a member's message is answered, in a conversation in progress, or when the flow is off. From API minor 38." }) }).refine((body) => body.content.length > 0 || (body.attachmentIds?.length ?? 0) > 0, { message: 'Write something or attach a file' })) } },
  responses: {
    201: { description: 'Committed', ...json(VisitorWireMessageSchema) },
    200: { description: 'A replay of an existing clientMessageId', ...json(VisitorWireMessageSchema) },
    default: problemResponse,
  },
});

export const setVisitorPageRoute = createRoute({
  method: 'put',
  path: '/api/v1/widget/conversations/{conversationId}/page',
  tags: ['widget'],
  operationId: 'setVisitorPage',
  summary: 'Say which page the visitor is on. The query and fragment are dropped, and it replaces the last page.',
  security: visitor,
  request: { params: visitorConversationParams, body: { required: true, ...json(z.strictObject({ url: z.string().min(1).max(4096) })) } },
  responses: { 204: { description: 'Recorded, or ignored because the installation has it turned off' }, default: problemResponse },
});

export const rateVisitorConversationRoute = createRoute({
  method: 'put',
  path: '/api/v1/widget/conversations/{conversationId}/rating',
  tags: ['widget'],
  operationId: 'rateVisitorConversation',
  summary: 'Rate a resolved conversation good or bad, with a comment if wanted. It replaces an earlier rating.',
  security: visitor,
  request: {
    params: visitorConversationParams,
    body: { required: true, ...json(z.strictObject({ rating: z.enum(['good', 'bad']), comment: z.string().trim().max(500).optional() })) },
  },
  responses: { 204: { description: 'Recorded' }, default: problemResponse },
});

export const markVisitorConversationReadRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/conversations/{conversationId}/read',
  tags: ['widget'],
  operationId: 'markVisitorConversationRead',
  summary: "Move the visitor's delivered and read positions forward, in public sequence numbers",
  security: visitor,
  request: { params: visitorConversationParams, body: { required: true, ...json(z.strictObject({ deliveredSeq: z.number().int().min(0), readSeq: z.number().int().min(0) })) } },
  responses: { 204: { description: 'Recorded' }, default: problemResponse },
});

// ---------- Realtime ----------

export const RealtimeTicketSchema = z
  .object({ ticket: z.string(), url: z.string(), expiresAt: z.string() })
  .openapi('RealtimeTicket', { description: 'Connect to `url` within 30 seconds. The ticket is good for one purpose only, and grants nothing over REST.' });

export const createAgentTicketRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/realtime/tickets',
  tags: ['realtime'],
  operationId: 'createAgentTicket',
  summary: 'A ticket for a socket that receives everything in this workspace',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 201: { description: 'Ticket', ...json(RealtimeTicketSchema) }, default: problemResponse },
});

export const createVisitorTicketRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/conversations/{conversationId}/realtime/tickets',
  tags: ['widget'],
  operationId: 'createVisitorTicket',
  summary: "A ticket for a socket that receives this conversation's public events",
  security: visitor,
  request: { params: visitorConversationParams },
  responses: { 201: { description: 'Ticket', ...json(RealtimeTicketSchema) }, default: problemResponse },
});

export const connectRealtimeRoute = createRoute({
  method: 'get',
  path: '/api/v1/realtime/connect',
  tags: ['realtime'],
  operationId: 'connectRealtime',
  summary: 'Upgrade to a WebSocket',
  description: 'Frames are published as AgentServerFrame, AgentClientFrame, VisitorServerFrame, and VisitorClientFrame.',
  security: [],
  request: { query: z.object({ ticket: z.string().max(4096) }) },
  responses: { 101: { description: 'Switching protocols' }, default: problemResponse },
});

// ---------- Visitors on the site (ADR-0032 part 2) ----------

export const SITE_VISITOR_LIMITS = { listed: 500, sockets: 5000, socketsPerNetwork: 50, pageChars: 500, tabChars: 40, referrerChars: 253, languageChars: 35, inviteChars: 1000 } as const;

/** What SiteVisitors sends a tab that connected with `invites=1`: a member's message written from the Visitors page. */
export interface SiteInviteFrame {
  v: 1;
  type: 'invite';
  data: { token: string; content: string; name: string | null };
}

export const SiteVisitorSchema = z
  .object({
    id: z.string().openapi({ description: 'The browser tab. Two tabs are two visitors, unless both carry the same visitorId.' }),
    page: z.string().openapi({ description: "The page's path, without query or fragment." }),
    onSiteSince: z.string().openapi({ description: 'When this visit to the site began, as the browser says. A visit ends after 30 minutes without a page.' }),
    onPageSince: z.string(),
    pages: z.number().int().openapi({ description: 'Pages seen in this visit, as the browser counts them.' }),
    referrer: z.string().nullable().openapi({ description: 'The host of the site the visit came from, never its path.' }),
    country: z.string().nullable().openapi({ description: 'Two letters, from Cloudflare. The IP address is not kept.' }),
    language: z.string().nullable().openapi({ description: "The browser's language." }),
    mobile: z.boolean(),
    visitorId: z.string().nullable().openapi({ description: 'Present when the browser holds a visitor from an earlier conversation, proven with a ticket.' }),
    conversationId: z.string().nullable(),
    canWrite: z.boolean().optional().openapi({ description: "Whether this tab's widget can show a message from writeToSiteVisitor. False for a widget too old to (ADR-0032 part 3)." }),
    contactName: z.string().nullable().optional().openapi({ description: "The contact's name, when they have a conversation and gave one. listSiteVisitors only." }),
  })
  .openapi('SiteVisitor');

export const connectSiteVisitorsRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/site-visitors',
  tags: ['widget'],
  operationId: 'connectSiteVisitors',
  summary: 'Upgrade to a WebSocket that puts this tab on the Visitors page while it is open',
  description:
    "Only for a website with `showVisitors`, when the bootstrap says `siteVisitors`. The Origin must be allowed. The client sends `{\"v\":1,\"type\":\"page\",\"data\":{\"page\":\"/path\"}}` when the page changes without loading, and `ping` every 30 seconds. Nothing is stored: the tab's row goes when the socket closes (ADR-0032 part 2). With `invites=1`, the server may send `{\"v\":1,\"type\":\"invite\",\"data\":{\"token\":\"...\",\"content\":\"...\",\"name\":\"...\"}}`, a member's message written from the Visitors page; the widget passes `token` as `invite` with the visitor's answer (ADR-0032 part 3).",
  security: [],
  request: {
    query: z.object({
      websiteKey: z.string().max(128),
      tab: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/),
      page: z.string().max(SITE_VISITOR_LIMITS.pageChars).regex(/^\/[^\s?#]*$/),
      since: z.coerce.number().int().min(0).openapi({ description: 'When the visit began, in milliseconds since 1970.' }),
      pages: z.coerce.number().int().min(1).max(100_000),
      ref: z.string().max(SITE_VISITOR_LIMITS.referrerChars).regex(/^[A-Za-z0-9.-]+$/).optional().openapi({ description: "The referring site's host only." }),
      lang: z.string().max(SITE_VISITOR_LIMITS.languageChars).regex(/^[A-Za-z0-9-]+$/).optional(),
      mobile: z.enum(['0', '1']).optional(),
      ticket: z.string().max(4096).optional().openapi({ description: "A visitor's realtime ticket, from createVisitorRealtimeTicket, so that the team sees who this is. Without one the tab is anonymous." }),
      invites: z.enum(['0', '1']).optional().openapi({ description: 'Set to 1 by a widget that can show a message written to it from the Visitors page.' }),
    }),
  },
  responses: { 101: { description: 'Switching protocols' }, default: problemResponse },
});

export const listSiteVisitorsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/site-visitors',
  tags: ['conversations'],
  operationId: 'listSiteVisitors',
  summary: "Who has the workspace's websites open now, for those with `showVisitors`",
  description: "Changes arrive on the workspace's socket as `site_visitor.joined`, `site_visitor.updated` and `site_visitor.left`, after `site_visitors.watch`, for two minutes after this was last read. Read it again every minute while the page is open.",
  security: bearer,
  request: { params: workspaceParams },
  responses: {
    200: {
      description: 'Visitors by website, the most recent page first',
      ...json(
        z
          .object({
            available: z.boolean().openapi({ description: 'False when the installation turned the list off for every website (`VISITOR_LIST=off` or `VISITOR_PAGE=off`). `websites` is then empty.' }),
            websites: z.array(z.object({ websiteId: z.string(), name: z.string(), total: z.number().int().openapi({ description: `All the open tabs. At most ${SITE_VISITOR_LIMITS.listed} are listed.` }), visitors: z.array(SiteVisitorSchema) })),
          })
          .openapi('SiteVisitorList'),
      ),
    },
    default: problemResponse,
  },
});

export const writeToSiteVisitorRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/site-visitors/{websiteId}/{tabId}/messages',
  tags: ['conversations'],
  operationId: 'writeToSiteVisitor',
  summary: 'Write to a visitor who has the website open now',
  description:
    "Shows the message in the visitor's widget, from the member who wrote it. Nothing is stored until the visitor answers: the conversation then starts with this message, assigned to its writer. `gone` when the tab has closed, `unsupported` when its widget is too old to show it. Needs `conversation.reply` (ADR-0032 part 3).",
  security: bearer,
  request: {
    params: workspaceParams.extend({ websiteId: z.string(), tabId: z.string().max(64) }),
    body: { required: true, ...json(z.strictObject({ content: z.string().trim().min(1).max(SITE_VISITOR_LIMITS.inviteChars) })) },
  },
  responses: {
    200: { description: 'Whether it reached the tab', ...json(z.object({ status: z.enum(['sent', 'gone', 'unsupported']) }).openapi('SiteVisitorWritten')) },
    default: problemResponse,
  },
});

// ---------- Contacts and tags ----------

const contactParams = workspaceParams.extend({ contactId: z.string() });
const tagParams = workspaceParams.extend({ tagId: z.string() });

export const ContactSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable().openapi({ description: 'Given by the visitor in the widget. Never verified, so it proves nothing about who this is. A member cannot change it.' }),
    phone: z.string().nullable(),
    attributes: VisitorAttributesSchema.openapi({ description: "What the website's page said about this visitor, through the widget. Never verified: a visitor can send anything from their own browser. Empty when the page sent nothing." }),
    firstSeenAt: z.string(),
    lastSeenAt: z.string(),
    mergedIntoContactId: z.string().nullable().openapi({ description: 'The contact this one was merged into (ADR-0037, from API minor 29), which holds its conversations now. Null for a contact that was not merged.' }),
  })
  .openapi('Contact');

export const AnalyticsSchema = z
  .object({
    from: z.string().openapi({ description: 'The start of the first day, in the viewer\'s time.' }),
    to: z.string(),
    truncated: z.boolean().openapi({ description: 'True when the period started more than 10,000 conversations. Only the first 10,000 are counted.' }),
    started: z.number().int().openapi({ description: 'Conversations started in the period. Every other number is about these.' }),
    replied: z.number().int().openapi({ description: 'Those a person has answered. The AI assistant and internal notes do not count.' }),
    resolved: z.number().int().openapi({ description: 'Those resolved or archived now.' }),
    medianFirstReplySeconds: z.number().int().nullable().openapi({ description: 'From the start of a conversation to a person\'s first answer, over those answered. Null when none was.' }),
    assistantAnswered: z.number().int().openapi({ description: 'Those the AI assistant wrote in.' }),
    assistantOnly: z.number().int().openapi({ description: 'Those the AI assistant wrote in and no person has answered.' }),
    ratedGood: z.number().int().openapi({ description: 'Those their visitor rated good.' }),
    ratedBad: z.number().int().openapi({ description: 'Those their visitor rated bad.' }),
    days: z.array(z.object({ date: z.string().openapi({ example: '2026-11-24' }), started: z.number().int() })),
    hours: z
      .array(z.object({ weekday: z.number().int().min(0).max(6), hour: z.number().int().min(0).max(23), started: z.number().int() }))
      .optional()
      .openapi({ description: "Conversations started by weekday (0 is Sunday) and hour, in the viewer's time. An hour with none is left out. From API minor 40." }),
    previous: z
      .object({
        started: z.number().int(),
        replied: z.number().int(),
        resolved: z.number().int(),
        medianFirstReplySeconds: z.number().int().nullable(),
        assistantAnswered: z.number().int(),
        ratedGood: z.number().int(),
        ratedBad: z.number().int(),
      })
      .optional()
      .openapi({ description: 'The same numbers for as many days just before, up to the same time of day. Left out when either period is `truncated`. From API minor 40.' }),
    members: z.array(z.object({ memberId: z.string(), replies: z.number().int(), conversations: z.number().int() })).openapi({ description: 'Public replies by each member in these conversations, most first. A member who has left keeps their ID.' }),
    greetings: z
      .array(z.object({ id: z.string(), started: z.number().int(), replied: z.number().int() }))
      .openapi({ description: "Those that opened with a website's greeting the visitor answered (ADR-0032), by greeting ID, most first. How often a greeting was shown is not recorded. From API minor 19." }),
    whatsappTemplates: z
      .object({ utility: z.number().int(), marketing: z.number().int(), authentication: z.number().int(), other: z.number().int() })
      .optional()
      .openapi({ description: "WhatsApp message templates members sent in the period (ADR-0034), whichever conversation they went in, by Meta's category, to compare with Meta's bill. Failed ones are not counted. From API minor 24." }),
    responseTargets: z
      .object({
        kinds: z.array(z.object({ kind: z.enum(['first_reply', 'next_reply', 'resolution']), met: z.number().int(), missed: z.number().int() })),
        targets: z.array(z.object({ targetId: z.string(), targetName: z.string(), met: z.number().int(), missed: z.number().int() })).openapi({ description: 'Most clocks first. A deleted target keeps the name it had.' }),
        teams: z.array(z.object({ teamId: z.string().nullable(), met: z.number().int(), missed: z.number().int() })).openapi({ description: 'By the team the conversation is in now; null for none.' }),
      })
      .optional()
      .openapi({ description: "Response-time clocks of these conversations that were met or missed (ADR-0041). A clock still running and not yet due is not counted. From API minor 36." }),
  })
  .openapi('Analytics');

export const getAnalyticsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/analytics',
  tags: ['conversations'],
  operationId: 'getAnalytics',
  summary: 'What happened to the conversations started in the last days. Supervisors only',
  security: bearer,
  request: {
    params: workspaceParams,
    query: z.object({
      days: z.coerce.number().int().min(1).max(90).default(7),
      utcOffsetMinutes: z.coerce.number().int().min(-840).max(840).default(0).openapi({ description: "How far the viewer's clock is ahead of UTC, so that days are theirs." }),
      team: z.string().max(64).optional().openapi({ description: 'Only conversations in this team now (ADR-0031). From API minor 18.' }),
    }),
  },
  responses: { 200: { description: 'Analytics', ...json(AnalyticsSchema) }, default: problemResponse },
});

export const listContactsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/contacts',
  tags: ['conversations'],
  operationId: 'listContacts',
  summary: 'Contacts who have a conversation, the most recently active first',
  security: bearer,
  request: {
    params: workspaceParams,
    query: PaginationQuery.extend({
      q: z.string().trim().min(1).max(254).optional().openapi({ description: 'Only contacts whose name, email or phone number contains this, ignoring case for the letters A to Z. Phone numbers from API minor 29.' }),
    }),
  },
  responses: {
    200: {
      description: 'Contacts',
      ...json(
        page(
          ContactSchema.extend({
            blocked: z.boolean().optional().openapi({ description: 'A member blocked them (ADR-0045). From API minor 40.' }),
            conversationCount: z.number().int(),
            lastConversationId: z.string().openapi({ description: 'The conversation of theirs that changed last.' }),
            lastActivityAt: z.string().openapi({ description: 'When that conversation last changed, by a message or otherwise.' }),
          }).openapi('ContactListItem'),
        ),
      ),
    },
    default: problemResponse,
  },
});

/** A contact as a member opens it. The list, webhooks and automatic exports carry the plain Contact, without the notes. */
export const ContactDetailSchema = ContactSchema.extend({
  notes: z.string().nullable().optional().openapi({ description: "What the team wrote about this person. Only members see it. From API minor 40." }),
  repliesByEmail: z.boolean().optional().openapi({ description: 'True when a reply they do not read on the website is emailed to them: the workspace emails replies, and they gave an address that has not opted out. From API minor 40.' }),
  blockedAt: z.string().nullable().optional().openapi({ description: 'When a member blocked them: their new messages are dropped (ADR-0045). From API minor 40.' }),
}).openapi('ContactDetail');

export const listContactConversationsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}/conversations',
  tags: ['conversations'],
  operationId: 'listContactConversations',
  summary: "A contact's 20 newest conversations. From API minor 40.",
  description: 'Spam is left out.',
  security: bearer,
  request: { params: contactParams },
  responses: {
    200: {
      description: 'Conversations, the most recently active first',
      ...json(
        z.object({
          data: z.array(
            z.object({
              id: z.string(),
              status: ConversationStatusSchema,
              channel: ConversationChannelSchema,
              title: z.string().nullable().openapi({ description: "An email's subject, or the start of the first thing they wrote." }),
              createdAt: z.string(),
              lastMessageAt: z.string(),
            }),
          ),
        }),
      ),
    },
    default: problemResponse,
  },
});

export const getContactRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}',
  tags: ['conversations'],
  operationId: 'getContact',
  summary: 'Get a contact',
  security: bearer,
  request: { params: contactParams },
  responses: { 200: { description: 'Contact', ...json(ContactDetailSchema) }, default: problemResponse },
});

export const blockContactRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}/block',
  tags: ['conversations'],
  operationId: 'blockContact',
  summary: 'Block or unblock a contact. From API minor 40.',
  description:
    'While a contact is blocked, their new messages are dropped on every channel, and neither the assistant, a rule nor a flow writes to them (ADR-0045). They are not told, and what was dropped does not come back when they are unblocked. Any member may; it is in the audit log.',
  security: bearer,
  request: { params: contactParams, body: { required: true, ...json(z.strictObject({ blocked: z.boolean() })) } },
  responses: { 200: { description: 'The contact as it is now', ...json(ContactDetailSchema) }, default: problemResponse },
});

export const updateContactRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}',
  tags: ['conversations'],
  operationId: 'updateContact',
  summary: 'Correct a name or phone number, or write notes',
  description: "The email is the visitor's to give, in the widget, with their consent to follow-ups. A member cannot set or change it, and a body that names it is refused with 400.",
  security: bearer,
  request: {
    params: contactParams,
    body: {
      required: true,
      ...json(
        z
          .strictObject({
            name: SafeName.nullable().optional(),
            phone: z.string().trim().max(40).regex(/^\P{Cc}*$/u, 'Must not contain control characters').nullable().optional(),
            notes: z.string().trim().max(4000).nullable().optional().openapi({ description: 'For members only. Null or empty clears them. From API minor 40.' }),
          })
          .refine((b) => b.name !== undefined || b.phone !== undefined || b.notes !== undefined, 'Nothing to change'),
      ),
    },
  },
  responses: { 200: { description: 'Updated', ...json(ContactDetailSchema) }, default: problemResponse },
});

export const ContactExportSchema = z
  .object({
    exportedAt: z.string(),
    includesInternalNotes: z.boolean(),
    contact: ContactSchema.extend({
      followUpConsentAt: z.string().nullable(),
      followUpConsentSource: z.string().nullable(),
      createdAt: z.string(),
      blockedAt: z.string().nullable().optional().openapi({ description: 'When the team blocked them (ADR-0045), only with `include=notes`. From API minor 40.' }),
      notes: z.string().nullable().optional().openapi({ description: "The team's notes about them, only with `include=notes`. From API minor 40." }),
    }),
    tags: z.array(z.string()),
    browsers: z.array(z.object({ id: z.string(), websiteId: z.string(), firstSeenAt: z.string(), lastSeenAt: z.string() })),
    whatsapp: z
      .array(z.object({ phoneNumberId: z.string(), userId: z.string().nullable(), phone: z.string().nullable(), firstSeenAt: z.string() }))
      .openapi({ description: "How WhatsApp knows them, per connected number: Meta's business-scoped user ID and their phone number, either of which may be missing." }),
    messenger: z
      .array(z.object({ pageId: z.string(), psid: z.string(), firstSeenAt: z.string() }))
      .openapi({ description: "How Messenger knows them, per connected Facebook Page: Meta's page-scoped ID (ADR-0027)." }),
    instagram: z
      .array(z.object({ accountId: z.string(), igsid: z.string(), firstSeenAt: z.string() }))
      .optional()
      .openapi({ description: "How Instagram knows them, per connected Instagram account: Meta's Instagram-scoped ID (ADR-0028, from API minor 12)." }),
    telegram: z
      .array(z.object({ botId: z.string(), userId: z.string(), username: z.string().nullable(), firstSeenAt: z.string() }))
      .optional()
      .openapi({ description: 'How Telegram knows them, per bot: their Telegram user ID and @username (ADR-0036, from API minor 27).' }),
    conversations: z.array(
      z.object({
        id: z.string(),
        websiteId: z.string(),
        channel: ConversationChannelSchema,
        status: z.string(),
        subject: z.string().nullable(),
        createdAt: z.string(),
        visitorPage: VisitorPageSchema.nullable(),
        rating: ConversationRatingSchema.nullable(),
        messages: z.array(
          z.object({
            id: z.string(),
            from: z.enum(['visitor', 'member', 'system']).openapi({ description: 'Who wrote it, without naming colleagues.' }),
            type: z.string(),
            internal: z.boolean(),
            content: z.string(),
            createdAt: z.string(),
            attachments: z.array(z.object({ filename: z.string(), contentType: z.string(), size: z.number().int() })),
            machineTranslations: z.array(MessageTranslationSchema).openapi({ description: 'Machine translations for the team (ADR-0024). Written by a model, not by anyone in the conversation.' }),
            original: OriginalSchema.optional().openapi({ description: 'A team reply sent translated: what the team member wrote. `content` is the machine translation the visitor received.' }),
          }),
        ),
      }),
    ),
    emailSuppressions: z.array(z.object({ email: z.string(), reason: z.string(), createdAt: z.string() })),
    mergedFrom: z
      .array(
        z.object({
          id: z.string(),
          name: z.string().nullable(),
          email: z.string().nullable(),
          phone: z.string().nullable(),
          notes: z.string().nullable().optional(),
          attributes: VisitorAttributesSchema,
          firstSeenAt: z.string(),
          lastSeenAt: z.string(),
          mergedAt: z.string(),
        }),
      )
      .optional()
      .openapi({ description: 'Contacts merged into this one, with their own details as they were when merged (ADR-0037, from API minor 29). Their conversations are listed with this contact\'s.' }),
  })
  .openapi('ContactExport', { description: 'Everything this workspace holds about one contact, for a request from that person. Files are listed, not included.' });

const contactAdminDescription =
  'For an installation admin who is a member of this workspace. Another member gets 403, and anyone else 404. Recorded in the audit log.';

export const exportContactRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}/export',
  tags: ['conversations'],
  operationId: 'exportContact',
  summary: 'Export what this workspace holds about a contact',
  description: `${contactAdminDescription} Internal notes are left out unless \`include=notes\`, because the export is usually given to the person it is about.`,
  security: bearer,
  request: { params: contactParams, query: z.object({ include: z.enum(['notes']).optional() }) },
  responses: { 200: { description: 'Export', ...json(ContactExportSchema) }, default: problemResponse },
});

export const eraseContactRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}',
  tags: ['conversations'],
  operationId: 'eraseContact',
  summary: 'Erase a contact, with their conversations, messages, and files',
  description: `${contactAdminDescription} Cannot be undone. Email suppressions for their address stay, so that an address that opted out stays out.`,
  security: bearer,
  request: { params: contactParams },
  responses: { 204: { description: 'Erased' }, default: problemResponse },
});

export const mergeContactRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}/merge',
  tags: ['conversations'],
  operationId: 'mergeContact',
  summary: 'Merge another contact into this one',
  description:
    "For supervisors (ADR-0037, from API minor 29). The other contact's conversations, browsers and WhatsApp, Messenger, Instagram and Telegram identities move to this one, and its tags are added. This contact's name, email, phone and attributes win; empty ones are filled from the other. The other contact stays, with `mergedIntoContactId` set, and leaves every list. Cannot be undone. Recorded in the audit log. 409 `contact_merge_same` for the same contact, `contact_merged` if either was already merged, `contact_merge_email_conflict` if both have an email and they differ, and `contact_merge_channel_conflict` if both write from the same channel.",
  security: bearer,
  request: {
    params: contactParams,
    body: { required: true, ...json(z.strictObject({ contactId: z.string().min(1).max(64).openapi({ description: 'The contact to merge into this one.' }) })) },
  },
  responses: {
    200: {
      description: 'Merged',
      ...json(z.object({ contact: ContactSchema, movedConversations: z.number().int().openapi({ description: 'How many conversations moved to this contact.' }) }).openapi('ContactMerge')),
    },
    default: problemResponse,
  },
});

const DuplicateSideSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    firstSeenAt: z.string().datetime(),
    lastSeenAt: z.string().datetime(),
    conversationCount: z.number().int(),
  })
  .openapi('ContactDuplicateSide');

export const listContactDuplicatesRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/contact-duplicates',
  tags: ['conversations'],
  operationId: 'listContactDuplicates',
  summary: 'List possible duplicate contacts',
  description:
    "For supervisors (ADR-0037 step 2, from API minor 30). Pairs of contacts with a conversation that share an email, or a phone number of at least seven digits once spaces, dashes, brackets, dots and a plus are left out, most recently seen first, at most 50. Pairs marked not duplicates are left out. `kept` is the contact a merge would keep: the one with more conversations, then the older. `refusal` names why merging them would be refused, or is null. Nothing is merged automatically.",
  security: bearer,
  request: { params: workspaceParams },
  responses: {
    200: {
      description: 'Possible duplicates',
      ...json(
        z
          .object({
            data: z.array(
              z
                .object({
                  kept: DuplicateSideSchema,
                  other: DuplicateSideSchema,
                  reason: z.enum(['email', 'phone']).openapi({ description: 'What they share. A pair sharing both is listed by email.' }),
                  refusal: z.enum(['contact_merge_email_conflict', 'contact_merge_channel_conflict']).nullable(),
                })
                .openapi('ContactDuplicate'),
            ),
          })
          .openapi('ContactDuplicateList'),
      ),
    },
    default: problemResponse,
  },
});

export const markContactsNotDuplicateRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/contacts/{contactId}/not-duplicate',
  tags: ['conversations'],
  operationId: 'markContactsNotDuplicate',
  summary: 'Say two contacts are not one person',
  description:
    'For supervisors (ADR-0037 step 2, from API minor 30). The pair leaves the possible duplicates list for good. It can still be merged by hand. Saying it again changes nothing. Recorded in the audit log.',
  security: bearer,
  request: {
    params: contactParams,
    body: { required: true, ...json(z.strictObject({ contactId: z.string().min(1).max(64).openapi({ description: 'The other contact.' }) })) },
  },
  responses: { 204: { description: 'Recorded' }, default: problemResponse },
});

export const listTagsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/tags',
  tags: ['conversations'],
  operationId: 'listTags',
  summary: "The workspace's tags, by name",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Tags', ...json(z.object({ data: z.array(TagSchema) })) }, default: problemResponse },
});

export const createTagRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/tags',
  tags: ['conversations'],
  operationId: 'createTag',
  summary: 'Create a tag, or return the one with this name',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ name: SafeName.max(50) })) } },
  responses: {
    201: { description: 'Created', ...json(TagSchema) },
    200: { description: 'A tag with this name already exists, whatever its capitals.', ...json(TagSchema) },
    default: problemResponse,
  },
});

// ---------- API keys (ADR-0033 step 1) ----------

const apiKeyParams = workspaceParams.extend({ apiKeyId: z.string().max(64) });

export const ApiKeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    prefix: z.string().openapi({ description: 'The first characters of the key, to recognise it. The key itself is never shown again.' }),
    scope: z.enum(['read', 'write']).openapi({ description: '`read` is refused on anything but GET. `write` can do whatever its member can.' }),
    member: z.object({ id: z.string(), name: z.string() }).openapi({ description: 'Whose key it is. It acts as them, with their role.' }),
    createdAt: z.string(),
    expiresAt: z.string().nullable(),
    lastUsedAt: z.string().nullable().openapi({ description: 'To the hour.' }),
    connection: z
      .object({ host: z.string() })
      .nullable()
      .openapi({ description: 'Set for an AI assistant the member connected (ADR-0047), with the host it returns to; `name` is what the assistant calls itself. It works at /mcp only. Null for a key a person made. From API minor 44.' }),
  })
  .openapi('ApiKey');

export const listApiKeysRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/api-keys',
  tags: ['workspaces'],
  operationId: 'listApiKeys',
  summary: "The caller's API keys and connected AI assistants in this workspace, or with everyone=true, every member's, for a supervisor",
  description: 'Refused to an API key: keys are managed only by a signed-in person.',
  security: bearer,
  request: { params: workspaceParams, query: z.object({ everyone: z.enum(['true', 'false']).optional().transform((v) => v === 'true') }) },
  responses: {
    200: {
      description: 'Live keys, newest first',
      ...json(z.object({ available: z.boolean().openapi({ description: 'False when the installation turned API keys off (API_KEYS=off).' }), mcp: z.boolean().openapi({ description: 'False when the installation turned the MCP server for AI assistants off (MCP=off). From API minor 44.' }), data: z.array(ApiKeySchema) })),
    },
    default: problemResponse,
  },
});

export const createApiKeyRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/api-keys',
  tags: ['workspaces'],
  operationId: 'createApiKey',
  summary: 'Make an API key for the caller in this workspace',
  description: 'The response holds the key, which starts `ock_`, once: only its hash is kept. Up to 10 live keys a member. Refused to an API key.',
  security: bearer,
  request: {
    params: workspaceParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          name: z.string().trim().min(1).max(60),
          scope: z.enum(['read', 'write']),
          expiresAt: z.string().datetime({ offset: true }).optional().openapi({ description: 'Within five years. Without it, the key lasts until revoked.' }),
        }),
      ),
    },
  },
  responses: { 201: { description: 'Made', ...json(ApiKeySchema.extend({ key: z.string() }).openapi('NewApiKey')) }, default: problemResponse },
});

export const revokeApiKeyRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/api-keys/{apiKeyId}',
  tags: ['workspaces'],
  operationId: 'revokeApiKey',
  summary: "Revoke one of the caller's keys, or a supervisor any member's. It stops working at once",
  security: bearer,
  request: { params: apiKeyParams },
  responses: { 204: { description: 'Revoked' }, default: problemResponse },
});

// ---------- Webhooks (ADR-0033 step 2) ----------

export const WEBHOOK_EVENTS = ['conversation.created', 'conversation.updated', 'message.created', 'contact.merged', 'conversation.target_missed'] as const;
export const WEBHOOK_LIMITS = { endpoints: 10, urlChars: 2000 } as const;
const webhookParams = workspaceParams.extend({ webhookId: z.string().max(64) });
const webhookAttemptParams = webhookParams.extend({ attemptId: z.string().max(64) });

export const WebhookSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    events: z.array(z.enum(WEBHOOK_EVENTS)),
    websiteIds: z.array(z.string()).nullable().openapi({ description: 'Null for every website of the workspace.' }),
    includeNotes: z.boolean().openapi({ description: 'Whether message.created is also sent for internal notes.' }),
    enabled: z.boolean(),
    disabledAt: z.string().nullable().openapi({ description: 'When it was turned off for failing for 3 days. Null if it is on, or a person turned it off.' }),
    failingSince: z.string().nullable().openapi({ description: 'The first failure since the last success.' }),
    previousSecretUntil: z.string().nullable().openapi({ description: 'After a roll, until when the old secret also signs.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Webhook');

const WebhookInput = z.strictObject({
  url: z.string().trim().min(1).max(WEBHOOK_LIMITS.urlChars).openapi({ description: 'HTTPS, port 443, a host name. Not localhost, .local, .internal or this installation.' }),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length),
  websiteIds: z.array(z.string().max(64)).min(1).max(100).nullable().default(null),
  includeNotes: z.boolean().default(false),
});

export const WebhookAttemptSchema = z
  .object({
    id: z.string(),
    eventId: z.string(),
    eventType: z.string(),
    attempt: z.number().int(),
    statusCode: z.number().int().nullable(),
    error: z.enum(['timeout', 'network', 'redirect', 'http']).nullable(),
    durationMs: z.number().int(),
    createdAt: z.string(),
    canResend: z.boolean().openapi({ description: 'False for a test event.' }),
  })
  .openapi('WebhookAttempt');

export const listWebhooksRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/webhooks',
  tags: ['webhooks'],
  operationId: 'listWebhooks',
  summary: "The workspace's webhook endpoints. Supervisors only",
  security: bearer,
  request: { params: workspaceParams },
  responses: {
    200: {
      description: 'Oldest first',
      ...json(z.object({ available: z.boolean().openapi({ description: 'False when the installation turned webhooks off (WEBHOOKS=off), or has no DATA_ENCRYPTION_KEY.' }), data: z.array(WebhookSchema) })),
    },
    default: problemResponse,
  },
});

export const createWebhookRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/webhooks',
  tags: ['webhooks'],
  operationId: 'createWebhook',
  summary: 'Add a webhook endpoint. Supervisors only',
  description: 'The response holds the signing secret, which starts `ocw_`, once. Up to 10 endpoints a workspace.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(WebhookInput) } },
  responses: { 201: { description: 'Added', ...json(WebhookSchema.extend({ secret: z.string() }).openapi('NewWebhook')) }, default: problemResponse },
});

export const updateWebhookRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/webhooks/{webhookId}',
  tags: ['webhooks'],
  operationId: 'updateWebhook',
  summary: 'Change an endpoint, or turn it off or on. Supervisors only',
  description: 'Turning it on sends new events only.',
  security: bearer,
  request: { params: webhookParams, body: { required: true, ...json(WebhookInput.extend({ enabled: z.boolean() })) } },
  responses: { 200: { description: 'Saved', ...json(WebhookSchema) }, default: problemResponse },
});

export const deleteWebhookRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/webhooks/{webhookId}',
  tags: ['webhooks'],
  operationId: 'deleteWebhook',
  summary: 'Remove an endpoint and its attempts. Supervisors only',
  security: bearer,
  request: { params: webhookParams },
  responses: { 204: { description: 'Removed' }, default: problemResponse },
});

export const rollWebhookSecretRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/webhooks/{webhookId}/secret',
  tags: ['webhooks'],
  operationId: 'rollWebhookSecret',
  summary: 'Make a new signing secret. The old one also signs for 24 hours. Supervisors only',
  security: bearer,
  request: { params: webhookParams },
  responses: { 200: { description: 'The new secret, once', ...json(z.object({ secret: z.string(), previousSecretUntil: z.string() })) }, default: problemResponse },
});

export const pingWebhookRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/webhooks/{webhookId}/ping',
  tags: ['webhooks'],
  operationId: 'pingWebhook',
  summary: 'Send a test event, `ping`, now. Supervisors only',
  security: bearer,
  request: { params: webhookParams },
  responses: { 202: { description: 'Queued; its attempt appears in the list' }, default: problemResponse },
});

export const listWebhookAttemptsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/webhooks/{webhookId}/attempts',
  tags: ['webhooks'],
  operationId: 'listWebhookAttempts',
  summary: 'The last 100 attempts of the last 7 days, newest first, without bodies. Supervisors only',
  security: bearer,
  request: { params: webhookParams },
  responses: { 200: { description: 'Attempts', ...json(z.object({ data: z.array(WebhookAttemptSchema) })) }, default: problemResponse },
});

export const resendWebhookAttemptRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/webhooks/{webhookId}/attempts/{attemptId}/resend',
  tags: ['webhooks'],
  operationId: 'resendWebhookAttempt',
  summary: "Send an attempt's event again, built from what the installation holds now, once. Supervisors only",
  security: bearer,
  request: { params: webhookAttemptParams },
  responses: { 202: { description: 'Queued' }, default: problemResponse },
});

export const deleteTagRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/tags/{tagId}',
  tags: ['conversations'],
  operationId: 'deleteTag',
  summary: 'Delete a tag, and take it off everything',
  security: bearer,
  request: { params: tagParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const setConversationTagsRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/tags',
  tags: ['conversations'],
  operationId: 'setConversationTags',
  summary: 'Replace the tags on a conversation',
  description: "Does not move the conversation's version, so tagging never conflicts with a reply or an assignment. The last write wins.",
  security: bearer,
  request: { params: conversationParams, body: { required: true, ...json(z.strictObject({ tagIds: z.array(z.string().max(64)).max(50) })) } },
  responses: { 204: { description: 'Updated' }, default: problemResponse },
});

const BinaryBody = { required: true, content: { 'application/octet-stream': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } } } as const;
const BinaryFile = { description: 'The file, with safe headers', content: { 'application/octet-stream': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } } } as const;
const FilenameQuery = z.object({ filename: z.string().min(1).max(1024) });
const UPLOAD_NOTE = 'The body is the file, as a stream, with its type in Content-Type and its size in Content-Length. Name its ID on a later message. A file that no message claims within a day is deleted.';

export const uploadAttachmentRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/attachments',
  tags: ['attachments'],
  operationId: 'uploadAttachment',
  summary: 'Upload a file',
  description: UPLOAD_NOTE,
  security: bearer,
  request: { params: conversationParams, query: FilenameQuery, body: BinaryBody },
  responses: { 201: { description: 'Stored', ...json(AttachmentSchema) }, default: problemResponse },
});

export const downloadAttachmentRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/attachments/{attachmentId}',
  tags: ['attachments'],
  operationId: 'downloadAttachment',
  summary: 'Download a file',
  security: bearer,
  request: { params: z.object({ workspaceId: z.string(), attachmentId: z.string() }) },
  responses: { 200: BinaryFile, default: problemResponse },
});

export const uploadVisitorAttachmentRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/conversations/{conversationId}/attachments',
  tags: ['widget'],
  operationId: 'uploadVisitorAttachment',
  summary: 'Upload a file to a conversation of this visitor',
  description: UPLOAD_NOTE,
  security: visitor,
  request: { params: visitorConversationParams, query: FilenameQuery, body: BinaryBody },
  responses: { 201: { description: 'Stored', ...json(AttachmentSchema) }, default: problemResponse },
});

export const downloadVisitorAttachmentRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/attachments/{attachmentId}',
  tags: ['widget'],
  operationId: 'downloadVisitorAttachment',
  summary: 'Download a file on a public message in a conversation of this visitor',
  security: visitor,
  request: { params: z.object({ attachmentId: z.string() }) },
  responses: { 200: BinaryFile, default: problemResponse },
});

// ---------- Installation admin ----------

const personParams = z.object({ userId: z.string() });
const personWorkspaceParams = personParams.extend({ workspaceId: z.string() });

export const PersonSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    isInstallationAdmin: z.boolean(),
    deactivated: z.boolean(),
    ssoLinked: z.boolean().openapi({ description: 'Linked to an account at the identity provider (ADR-0050). From API minor 48.' }),
    memberships: z.array(z.object({ memberId: z.string(), workspaceId: z.string(), workspaceName: z.string(), role: RoleSchema, status: MemberStatusSchema })),
  })
  .openapi('Person');

export const AdminWorkspaceSchema = z.object({ id: z.string(), name: z.string() }).openapi('AdminWorkspace');

/**
 * Someone asked to join, before they have an account (OpenChat Cloud's private ADR-0003). It looks the same whatever
 * the address, so that it does not tell whether the address already has an account.
 */
export const InvitationSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    invitedAt: z.string(),
    expiresAt: z.string(),
    /** How many more times it can be sent again. */
    resendsLeft: z.number().int(),
    workspaces: z.array(z.object({ workspaceId: z.string(), workspaceName: z.string(), role: RoleSchema })),
  })
  .openapi('Invitation');

const adminRoute = { tags: ['admin'], security: bearer };

export const listPeopleRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/people',
  operationId: 'listPeople',
  summary: 'List every account on the installation. Anyone but an installation admin gets 404.',
  request: {
    query: PaginationQuery.extend({
      q: z.string().trim().max(254).optional().describe('Only people whose name or email contains this, ignoring case for the letters A to Z.'),
    }),
  },
  responses: { 200: { description: 'People', ...json(page(PersonSchema)) }, default: problemResponse },
});

export const createPersonRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/people',
  operationId: 'createPerson',
  summary: 'Create an account and email a link that lasts seven days to choose a password. 409 if the address has an account.',
  request: { body: { required: true, ...json(z.strictObject({ name: SafeName, email: Email })) } },
  responses: { 201: { description: 'Created', ...json(PersonSchema) }, default: problemResponse },
});

const invitationParams = z.object({ invitationId: z.string() });
const invitationWorkspaceParams = invitationParams.extend({ workspaceId: z.string() });

export const listInvitationsRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/invitations',
  operationId: 'listInvitations',
  summary: 'Invitations not yet accepted, withdrawn or expired. `available` is false where adding a person makes the account at once.',
  responses: { 200: { description: 'Invitations', ...json(z.object({ available: z.boolean(), data: z.array(InvitationSchema) })) }, default: problemResponse },
});

export const createInvitationRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/invitations',
  operationId: 'createInvitation',
  summary: 'Invite someone. The answer is the same whether or not the address has an account; only its owner is told. 409 if they are already a person here or invited.',
  request: { body: { required: true, ...json(z.strictObject({ name: SafeName, email: Email })) } },
  responses: { 201: { description: 'Invited', ...json(InvitationSchema) }, default: problemResponse },
});

export const withdrawInvitationRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/invitations/{invitationId}',
  operationId: 'withdrawInvitation',
  summary: 'Withdraw an invitation. Its link stops working.',
  request: { params: invitationParams },
  responses: { 204: { description: 'Withdrawn' }, default: problemResponse },
});

export const resendInvitationRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/invitations/{invitationId}/resend',
  operationId: 'resendInvitation',
  summary: 'Send the invitation again, with a new link that lasts seven days. The old link stops working. 409 resend_limit after 3.',
  request: { params: invitationParams },
  responses: { 200: { description: 'Sent again', ...json(InvitationSchema) }, default: problemResponse },
});

export const assignInvitationRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/invitations/{invitationId}/workspaces/{workspaceId}',
  operationId: 'assignInvitation',
  summary: 'Choose a workspace and role for someone invited. They join it when they accept.',
  request: { params: invitationWorkspaceParams, body: { required: true, ...json(z.strictObject({ role: RoleSchema })) } },
  responses: { 200: { description: 'Assigned', ...json(InvitationSchema) }, default: problemResponse },
});

export const unassignInvitationRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/invitations/{invitationId}/workspaces/{workspaceId}',
  operationId: 'unassignInvitation',
  summary: 'Take a workspace off an invitation.',
  request: { params: invitationWorkspaceParams },
  responses: { 200: { description: 'Removed', ...json(InvitationSchema) }, default: problemResponse },
});

export const acceptInvitationRoute = createRoute({
  method: 'post',
  path: '/api/v1/invitations/accept',
  tags: ['auth'],
  operationId: 'acceptInvitation',
  summary: 'Accept an invitation from its email link: makes the account with this password, in the workspaces chosen. 400 invalid_token for a link that is wrong, used, withdrawn or expired.',
  security: [],
  request: { body: { required: true, ...json(z.strictObject({ token: z.string().max(256), password: z.string().min(10).max(1024) })) } },
  responses: { 200: { description: 'Accepted', ...json(z.object({ email: z.string() })) }, default: problemResponse },
});

export const updatePersonRoute = createRoute({
  ...adminRoute,
  method: 'patch',
  path: '/api/v1/admin/people/{userId}',
  operationId: 'updatePerson',
  summary: 'Grant or take away installation admin. The installation must keep one active admin.',
  request: { params: personParams, body: { required: true, ...json(z.strictObject({ isInstallationAdmin: z.boolean() })) } },
  responses: { 200: { description: 'Updated', ...json(PersonSchema) }, default: problemResponse },
});

export const deactivatePersonRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/people/{userId}/deactivate',
  operationId: 'deactivatePerson',
  summary: 'End all access, keeping the account and its memberships. Refused for yourself.',
  request: { params: personParams },
  responses: { 200: { description: 'Deactivated', ...json(PersonSchema) }, default: problemResponse },
});

export const unlinkPersonSsoRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/people/{userId}/sso',
  operationId: 'unlinkPersonSso',
  summary: 'Remove the link to the identity provider, and end the sessions it made. Their next single sign-on finds the account by email again.',
  request: { params: personParams },
  responses: { 200: { description: 'Removed, or there was none', ...json(PersonSchema) }, default: problemResponse },
});

export const reactivatePersonRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/people/{userId}/reactivate',
  operationId: 'reactivatePerson',
  summary: 'Restore a deactivated account, with its password and memberships as they were.',
  request: { params: personParams },
  responses: { 200: { description: 'Reactivated', ...json(PersonSchema) }, default: problemResponse },
});

export const assignPersonRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/people/{userId}/workspaces/{workspaceId}',
  operationId: 'assignPerson',
  summary: 'Put someone in a workspace with a role, or change their role there. Brings back a removed or suspended member. An admin who adds themselves can then read the workspace, and this is audited.',
  request: { params: personWorkspaceParams, body: { required: true, ...json(z.strictObject({ role: RoleSchema })) } },
  responses: { 200: { description: 'Assigned', ...json(PersonSchema) }, default: problemResponse },
});

export const unassignPersonRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/people/{userId}/workspaces/{workspaceId}',
  operationId: 'unassignPerson',
  summary: 'Remove someone from a workspace. Their messages keep their name.',
  request: { params: personWorkspaceParams },
  responses: { 200: { description: 'Removed', ...json(PersonSchema) }, default: problemResponse },
});

export const listAdminWorkspacesRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces',
  operationId: 'listAdminWorkspaces',
  summary: 'List every workspace by name. Gives no access to its conversations.',
  request: { query: PaginationQuery },
  responses: { 200: { description: 'Workspaces', ...json(page(AdminWorkspaceSchema)) }, default: problemResponse },
});

export const createWorkspaceRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/workspaces',
  operationId: 'createWorkspace',
  summary: 'Create a workspace. Nobody joins it by creating it, so assign people to it afterwards.',
  request: { body: { required: true, ...json(z.strictObject({ name: SafeName })) } },
  responses: { 201: { description: 'Created', ...json(WorkspaceSchema) }, default: problemResponse },
});

export const updateWorkspaceRoute = createRoute({
  ...adminRoute,
  method: 'patch',
  path: '/api/v1/admin/workspaces/{workspaceId}',
  operationId: 'updateWorkspace',
  summary: 'Update workspace settings',
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ name: SafeName.optional() })) } },
  responses: { 200: { description: 'Updated', ...json(WorkspaceSchema) }, default: problemResponse },
});

export const listAdminWebsitesRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites',
  operationId: 'listAdminWebsites',
  summary: 'List the websites of any workspace, without being a member of it',
  request: { params: workspaceParams },
  responses: { 200: { description: 'Websites', ...json(z.object({ data: z.array(WebsiteSchema), widgetCredit: WidgetCreditSchema })) }, default: problemResponse },
});

export const createWebsiteRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites',
  operationId: 'createWebsite',
  summary: 'Register a website and obtain its public key',
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ name: SafeName, ...websiteFields })) } },
  responses: { 201: { description: 'Created', ...json(WebsiteSchema) }, default: problemResponse },
});

export const updateWebsiteRoute = createRoute({
  ...adminRoute,
  method: 'patch',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}',
  operationId: 'updateWebsite',
  summary: 'Update a website',
  request: {
    params: websiteParams,
    body: { required: true, ...json(z.strictObject({ name: SafeName.optional(), allowedOrigins: websiteFields.allowedOrigins.optional(), settings: websiteFields.settings })) },
  },
  responses: { 200: { description: 'Updated', ...json(WebsiteSchema) }, default: problemResponse },
});

// ---------- WhatsApp (ADR-0026) ----------

export const WhatsAppConnectionSchema = z
  .object({
    id: z.string(),
    phoneNumberId: z.string(),
    businessAccountId: z.string(),
    displayPhoneNumber: z.string().nullable().openapi({ description: 'What Meta said of the number when it was last checked.' }),
    verifiedName: z.string().nullable(),
    enabled: z.boolean(),
    webhookUrl: z.string().openapi({ description: "The callback URL to paste into the Meta app's WhatsApp webhook settings." }),
    verifyToken: z.string().openapi({ description: 'The verify token to paste with it. It only proves the webhook address to Meta.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('WhatsAppConnection', { description: 'A WhatsApp Business number connected to a website. The access token and the app secret are never returned.' });

const GraphId = z.string().trim().regex(/^\d{1,32}$/);
const MetaSecret = z.string().trim().min(1).max(1024);

export const getWhatsAppRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/whatsapp',
  operationId: 'getWhatsApp',
  summary: "A website's WhatsApp number. 404 when it has none",
  request: { params: websiteParams },
  responses: { 200: { description: 'Connected', ...json(WhatsAppConnectionSchema) }, default: problemResponse },
});

export const saveWhatsAppRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/whatsapp',
  operationId: 'saveWhatsApp',
  summary: "Connect a website's WhatsApp number, or change it",
  description:
    'The keys are checked with Meta, which must answer, before anything is kept. To connect, accessToken and appSecret are required; afterwards they are given only to replace them. The Meta app is subscribed to the account\'s webhooks.',
  request: {
    params: websiteParams,
    body: {
      required: true,
      ...json(z.strictObject({ phoneNumberId: GraphId, businessAccountId: GraphId, accessToken: MetaSecret.optional(), appSecret: MetaSecret.optional(), enabled: z.boolean().optional() })),
    },
  },
  responses: { 200: { description: 'Saved', ...json(WhatsAppConnectionSchema) }, default: problemResponse },
});

export const deleteWhatsAppRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/whatsapp',
  operationId: 'deleteWhatsApp',
  summary: "Disconnect a website's WhatsApp number. Its keys are deleted",
  request: { params: websiteParams },
  responses: { 204: { description: 'Disconnected' }, default: problemResponse },
});

/**
 * Meta's webhook for a WhatsApp connection. Public: Meta signs each POST with the connection's app secret
 * (`X-Hub-Signature-256`), which is checked over the raw body before it is read. Not for other clients.
 */
export const verifyWhatsAppWebhookRoute = createRoute({
  method: 'get',
  path: '/api/v1/whatsapp/webhook/{connectionId}',
  tags: ['whatsapp'],
  operationId: 'verifyWhatsAppWebhook',
  summary: "Meta's subscription check for a WhatsApp connection",
  security: [],
  request: {
    params: z.object({ connectionId: z.string() }),
    query: z.object({ 'hub.mode': z.string().optional(), 'hub.verify_token': z.string().optional(), 'hub.challenge': z.string().optional() }),
  },
  responses: {
    200: { description: 'The challenge, echoed', content: { 'text/plain': { schema: z.string() } } },
    400: { description: 'The challenge is not a number' },
    403: { description: 'Not subscribe, or the wrong verify token' },
    404: { description: 'No such connection, or no DATA_ENCRYPTION_KEY' },
  },
});

export const receiveWhatsAppWebhookRoute = createRoute({
  method: 'post',
  path: '/api/v1/whatsapp/webhook/{connectionId}',
  tags: ['whatsapp'],
  operationId: 'receiveWhatsAppWebhook',
  summary: "Messages and statuses from Meta for a WhatsApp connection",
  description: "The body is Meta's JSON, at most 1 MB, signed with the Meta app's secret in `X-Hub-Signature-256`. It is not described here, because it is read only after the signature over the raw bytes is checked.",
  security: [],
  request: { params: z.object({ connectionId: z.string() }), headers: z.object({ 'x-hub-signature-256': z.string().optional() }) },
  responses: {
    200: { description: 'Accepted', content: { 'text/plain': { schema: z.string() } } },
    403: { description: 'The signature does not match' },
    404: { description: 'No such connection, or it is turned off' },
    413: { description: 'Over 1 MB' },
  },
});

// ---------- Email (ADR-0030) ----------

export const EmailChannelSchema = z
  .object({
    address: z.string().openapi({ description: "The address to forward the support address to. Email to it becomes the website's conversations." }),
    supportAddress: z.string().nullable().openapi({ description: "The company's own address, which it forwards from. Shown to members. Never verified, and never sent from." }),
    enabled: z.boolean(),
    lastReceivedAt: z.string().nullable().openapi({ description: 'When an email last reached the address, so that a forward can be checked by sending one.' }),
    gmailConfirmation: z
      .object({ url: z.string(), at: z.string() })
      .nullable()
      .openapi({ description: "The link in Gmail's latest forwarding confirmation to this address, for a day after it arrived. Opening it while signed in to that Gmail account confirms the forward." }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('EmailChannel', { description: "A website's address for email forwarded from its support address (ADR-0030)." });

const EmailChannelInputSchema = z.strictObject({
  supportAddress: Email.nullable().optional(),
  enabled: z.boolean().optional(),
});

export const getEmailChannelRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/email',
  operationId: 'getEmailChannel',
  summary: "A website's address for forwarded email. 404 when it has none",
  description: '400 `email_channel_unavailable` when this installation does not receive email. From API minor 14.',
  request: { params: websiteParams },
  responses: { 200: { description: 'Set up', ...json(EmailChannelSchema) }, default: problemResponse },
});

export const saveEmailChannelRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/email',
  operationId: 'saveEmailChannel',
  summary: 'Turn on email for a website, or change it',
  description: 'The first call makes the address. 400 `email_channel_unavailable` when this installation does not receive email. From API minor 14.',
  request: { params: websiteParams, body: { required: true, ...json(EmailChannelInputSchema) } },
  responses: { 200: { description: 'Saved', ...json(EmailChannelSchema) }, default: problemResponse },
});

export const newEmailChannelAddressRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/email/new-address',
  operationId: 'newEmailChannelAddress',
  summary: 'Give a website a new address for forwarded email',
  description: 'The old address stops at once: email to it is refused. The forward must be changed to the new one. From API minor 14.',
  request: { params: websiteParams },
  responses: { 200: { description: 'Changed', ...json(EmailChannelSchema) }, default: problemResponse },
});

export const deleteEmailChannelRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/email',
  operationId: 'deleteEmailChannel',
  summary: "Remove a website's address for forwarded email",
  description: 'Email to it is refused from now on. The conversations it brought stay. From API minor 14.',
  request: { params: websiteParams },
  responses: { 204: { description: 'Removed' }, default: problemResponse },
});

// ---------- Messenger (ADR-0027) ----------

export const MessengerConnectionSchema = z
  .object({
    id: z.string(),
    pageId: z.string(),
    pageName: z.string().nullable().openapi({ description: "The Page's name, as Meta gave it when it was last checked." }),
    enabled: z.boolean(),
    webhookUrl: z.string().openapi({ description: "The callback URL to paste into the Meta app's Messenger webhook settings." }),
    verifyToken: z.string().openapi({ description: 'The verify token to paste with it. It only proves the webhook address to Meta.' }),
    instagram: z
      .object({
        accountId: z.string(),
        username: z.string().nullable().openapi({ description: "The account's username, as Meta gave it when it was last checked." }),
        enabled: z.boolean(),
      })
      .nullable()
      .openapi({
        description:
          "The Instagram professional account linked to the Page, once Instagram has been turned on (ADR-0028, from API minor 11). Null until then. Its webhook uses the same `webhookUrl` and `verifyToken`, pasted into the Meta app's Instagram webhook settings.",
      }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('MessengerConnection', { description: 'A Facebook Page connected to a website for Messenger. The Page access token and the app secret are never returned.' });

export const getMessengerRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/messenger',
  operationId: 'getMessenger',
  summary: "A website's Facebook Page for Messenger. 404 when it has none",
  request: { params: websiteParams },
  responses: { 200: { description: 'Connected', ...json(MessengerConnectionSchema) }, default: problemResponse },
});

export const saveMessengerRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/messenger',
  operationId: 'saveMessenger',
  summary: "Connect a website's Facebook Page for Messenger, or change it",
  description:
    "The token is checked with Meta, which must answer, before anything is kept: it must be a Page access token for that Page. To connect, accessToken and appSecret are required; afterwards they are given only to replace them. The Page is subscribed to the Meta app's webhook fields for messages, deliveries, reads and echoes. `instagram: true` (from API minor 11) asks Meta for the Instagram account linked to the Page and turns on its direct messages: 400 `instagram_not_linked` when the Page has none, 400 `instagram_permission_missing` when Meta will not let the token read its messages, and 409 `instagram_account_taken` when another website has it. It is refused with 400 `validation_failed` until the Page is connected. Messenger cannot be turned off while Instagram is on: 400 `instagram_needs_messenger`.",
  request: {
    params: websiteParams,
    body: {
      required: true,
      ...json(z.strictObject({ pageId: GraphId, accessToken: MetaSecret.optional(), appSecret: MetaSecret.optional(), enabled: z.boolean().optional(), instagram: z.boolean().optional() })),
    },
  },
  responses: { 200: { description: 'Saved', ...json(MessengerConnectionSchema) }, default: problemResponse },
});

export const deleteMessengerRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/messenger',
  operationId: 'deleteMessenger',
  summary: "Disconnect a website's Facebook Page. Its keys are deleted",
  description: 'The Page is unsubscribed from the Meta app first, when Meta allows it. The keys are deleted either way.',
  request: { params: websiteParams },
  responses: { 204: { description: 'Disconnected' }, default: problemResponse },
});

/**
 * Meta's webhook for a Messenger connection. Public: Meta signs each POST with the connection's app secret
 * (`X-Hub-Signature-256`), which is checked over the raw body before it is read. Not for other clients.
 */
export const verifyMessengerWebhookRoute = createRoute({
  method: 'get',
  path: '/api/v1/messenger/webhook/{connectionId}',
  tags: ['messenger'],
  operationId: 'verifyMessengerWebhook',
  summary: "Meta's subscription check for a Messenger connection",
  security: [],
  request: {
    params: z.object({ connectionId: z.string() }),
    query: z.object({ 'hub.mode': z.string().optional(), 'hub.verify_token': z.string().optional(), 'hub.challenge': z.string().optional() }),
  },
  responses: {
    200: { description: 'The challenge, echoed', content: { 'text/plain': { schema: z.string() } } },
    400: { description: 'The challenge is not a number' },
    403: { description: 'Not subscribe, or the wrong verify token' },
    404: { description: 'No such connection, or no DATA_ENCRYPTION_KEY' },
  },
});

export const receiveMessengerWebhookRoute = createRoute({
  method: 'post',
  path: '/api/v1/messenger/webhook/{connectionId}',
  tags: ['messenger'],
  operationId: 'receiveMessengerWebhook',
  summary: 'Messages and receipts from Meta for a Messenger connection, and for its Instagram account',
  description: "The body is Meta's JSON, at most 1 MB, signed with the Meta app's secret in `X-Hub-Signature-256`. It is not described here, because it is read only after the signature over the raw bytes is checked.",
  security: [],
  request: { params: z.object({ connectionId: z.string() }), headers: z.object({ 'x-hub-signature-256': z.string().optional() }) },
  responses: {
    200: { description: 'Accepted', content: { 'text/plain': { schema: z.string() } } },
    403: { description: 'The signature does not match' },
    404: { description: 'No such connection, or it is turned off' },
    413: { description: 'Over 1 MB' },
  },
});

// ---------- Telegram (ADR-0036) ----------

export const TelegramConnectionSchema = z
  .object({
    id: z.string(),
    botId: z.string(),
    botUsername: z.string().openapi({ description: "The bot's username, without the @, as Telegram gave it when it was last checked." }),
    botName: z.string().nullable(),
    link: z.string().openapi({ description: 'The link customers open to write to the bot, `https://t.me/<username>`.' }),
    enabled: z.boolean(),
    webhook: z
      .object({
        connected: z.boolean().openapi({ description: "Whether the bot's webhook points at this connection. False if it was changed elsewhere: saving again sets it back." }),
        pendingUpdates: z.number().int().openapi({ description: 'Updates Telegram holds, not yet delivered.' }),
        lastErrorAt: z.string().nullable().openapi({ description: 'When Telegram last failed to deliver one, if it did.' }),
      })
      .nullable()
      .openapi({ description: 'What Telegram says of the webhook just now. Null when the bot is off, or Telegram did not answer.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('TelegramConnection', { description: 'A Telegram bot connected to a website. Its token is never returned.' });

export const getTelegramRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/telegram',
  operationId: 'getTelegram',
  summary: "A website's Telegram bot. 404 when it has none",
  description: 'From API minor 27.',
  request: { params: websiteParams },
  responses: { 200: { description: 'Connected', ...json(TelegramConnectionSchema) }, default: problemResponse },
});

export const saveTelegramRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/telegram',
  operationId: 'saveTelegram',
  summary: "Connect a website's Telegram bot, or change it",
  description:
    "The token, from @BotFather, is checked with Telegram before anything is kept: 400 `telegram_token_invalid` when Telegram does not accept it. OpenChat then sets the bot's webhook itself. A bot has one webhook: when it already points elsewhere, connecting is refused with 409 `telegram_webhook_in_use` unless `replaceWebhook` is true. To connect, `token` is required; afterwards it is given only to replace it, with a new token for the same bot (400 `telegram_other_bot` otherwise). Turning the bot off removes its webhook. 409 `telegram_bot_taken` when another website has the bot. From API minor 27.",
  request: {
    params: websiteParams,
    body: {
      required: true,
      ...json(z.strictObject({ token: z.string().max(120).optional(), enabled: z.boolean().optional(), replaceWebhook: z.boolean().optional() })),
    },
  },
  responses: { 200: { description: 'Saved', ...json(TelegramConnectionSchema) }, default: problemResponse },
});

export const deleteTelegramRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/workspaces/{workspaceId}/websites/{websiteId}/telegram',
  operationId: 'deleteTelegram',
  summary: "Disconnect a website's Telegram bot. Its token is deleted",
  description: "The bot's webhook is removed first, when Telegram answers. The token is deleted either way. The conversations it brought stay. From API minor 27.",
  request: { params: websiteParams },
  responses: { 204: { description: 'Disconnected' }, default: problemResponse },
});

/**
 * Telegram's webhook for a connection. Public: Telegram sends the connection's secret in
 * `X-Telegram-Bot-Api-Secret-Token`, which is checked before the body is read. Not for other clients.
 */
export const receiveTelegramWebhookRoute = createRoute({
  method: 'post',
  path: '/api/v1/telegram/webhook/{connectionId}',
  tags: ['telegram'],
  operationId: 'receiveTelegramWebhook',
  summary: 'An update from Telegram for a connected bot',
  description: "The body is one of Telegram's updates, at most 1 MB. It is not described here, because it is read only after the secret is checked.",
  security: [],
  request: { params: z.object({ connectionId: z.string() }), headers: z.object({ 'x-telegram-bot-api-secret-token': z.string().optional() }) },
  responses: {
    200: { description: 'Accepted', content: { 'text/plain': { schema: z.string() } } },
    403: { description: 'The secret does not match' },
    404: { description: 'No such connection, or it is turned off' },
    413: { description: 'Over 1 MB' },
  },
});

export const RelayStatusSchema = z
  .object({
    state: z.enum(['not_configured', 'connected', 'disconnected']).openapi({
      description: 'not_configured: no relay in this deployment. disconnected: an admin disconnected from the configured relay, which erased what it held, and push is off.',
    }),
    relay: z.object({ id: z.string(), url: z.string() }).nullable(),
    /** Whether the relay has accepted this installation. It registers when a phone first asks for push. */
    registered: z.boolean(),
    subscriptions: z.number().int().openapi({ description: 'Phones registered for push, across every workspace.' }),
  })
  .openapi('RelayStatus');

export const getRelayStatusRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/push',
  operationId: 'getRelayStatus',
  summary: 'The notification relay this installation uses, and whether push is on',
  responses: { 200: { description: 'Relay status', ...json(RelayStatusSchema) }, default: problemResponse },
});

export const SoftwareUpdateSchema = z
  .object({
    current: z.string().nullable().openapi({ description: 'The release this installation runs. Null when it was not deployed from a release.' }),
    latest: z.string().nullable().openapi({ description: "The project's newest release. Null when the check is turned off, could not be made, or there is no current version to compare." }),
    updateAvailable: z.boolean(),
    releaseUrl: z.string().nullable().openapi({ description: "The newest release's notes. Null with `latest`." }),
  })
  .openapi('SoftwareUpdate');

export const getSoftwareUpdateRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/software-update',
  operationId: 'getSoftwareUpdate',
  summary: 'Whether a newer release of OpenChat exists',
  description: "Asks the project's repository for its newest release, unless the installation has `UPDATE_CHECK` set to `off`. Nothing about the installation is sent.",
  responses: { 200: { description: 'The running and the newest release', ...json(SoftwareUpdateSchema) }, default: problemResponse },
});

export const disconnectRelayRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/push/disconnect',
  operationId: 'disconnectRelay',
  summary: 'Turn push off, and have the relay erase everything it holds about this installation. Push stays off until reconnected.',
  description: 'Repeat it if it answers 503: push is already off, and only the erasure at the relay is left.',
  responses: { 200: { description: 'Disconnected, and erased at the relay', ...json(RelayStatusSchema) }, default: problemResponse },
});

export const reconnectRelayRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/push/reconnect',
  operationId: 'reconnectRelay',
  summary: 'Turn push back on. Phones register again the next time the app starts.',
  responses: { 200: { description: 'Reconnected', ...json(RelayStatusSchema) }, default: problemResponse },
});

export const FailedJobSchema = z
  .object({
    id: z.string(),
    jobType: z.string(),
    queue: z.string(),
    workspace: z.object({ id: z.string(), name: z.string() }).nullable().openapi({ description: 'Null for an installation job, or one whose workspace is gone.' }),
    attempts: z.number().int(),
    failedAt: z.iso.datetime(),
    replayedAt: z.iso.datetime().nullable(),
    replayable: z.boolean().openapi({ description: 'False once replayed, past the time the job had to run by, or when this Worker has nowhere to send it.' }),
  })
  .openapi('FailedJob');

const failedJobParams = z.object({ failedJobId: z.string() });

export const listFailedJobsRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/failed-jobs',
  operationId: 'listFailedJobs',
  summary: 'Background jobs that failed for good, newest first. Shows no job contents.',
  request: { query: PaginationQuery },
  responses: { 200: { description: 'Failed jobs', ...json(page(FailedJobSchema)) }, default: problemResponse },
});

export const replayFailedJobRoute = createRoute({
  ...adminRoute,
  method: 'post',
  path: '/api/v1/admin/failed-jobs/{failedJobId}/replay',
  operationId: 'replayFailedJob',
  summary: 'Queue a failed job again, with the same idempotency key, so that work already done is not repeated. Each record replays once; a job that fails again is recorded anew.',
  request: { params: failedJobParams },
  responses: { 200: { description: 'Queued again', ...json(FailedJobSchema) }, default: problemResponse },
});

export const dismissFailedJobRoute = createRoute({
  ...adminRoute,
  method: 'delete',
  path: '/api/v1/admin/failed-jobs/{failedJobId}',
  operationId: 'dismissFailedJob',
  summary: 'Delete the record of a failed job',
  request: { params: failedJobParams },
  responses: { 204: { description: 'Dismissed' }, default: problemResponse },
});

export const RetentionSchema = z
  .object({
    retentionDays: z.number().int().min(30).max(3650).nullable().openapi({
      description: 'Resolved and archived conversations whose last message is older than this many days are deleted, with their messages and files, by an hourly sweep. Contacts left with no conversations, and not seen for as long, go too. Null keeps everything.',
    }),
    storageDays: z.number().int().min(30).max(3650).nullable().optional().openapi({
      description:
        'From API minor 47, absent when this installation does not offer file storage for messages: the dashboard then shows no setting for it. Otherwise: The messages of resolved and archived conversations whose last message is older than this many days move from the database to file storage, by an hourly sweep. The conversation stays and shows them as before; search by words in a message no longer finds them. Null, the default, moves none. Open and pending conversations are never touched.',
    }),
  })
  .openapi('Retention');

export const SetRetentionSchema = z
  .object({
    retentionDays: z.number().int().min(30).max(3650).nullable().openapi({
      description: 'Resolved and archived conversations whose last message is older than this many days are deleted, with their messages and files, by an hourly sweep. Contacts left with no conversations, and not seen for as long, go too. Null keeps everything.',
    }),
    storageDays: z.number().int().min(30).max(3650).nullable().optional().openapi({
      description:
        'The messages of resolved and archived conversations whose last message is older than this many days move from the database to file storage, by an hourly sweep. The conversation stays and shows them as before; search by words in a message no longer finds them. Null, the default, moves none. Left out, the setting stays as it is. Open and pending conversations are never touched.',
    }),
  })
  .openapi('SetRetention');

export const getRetentionRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/workspaces/{workspaceId}/retention',
  operationId: 'getRetention',
  summary: 'How long a workspace keeps closed conversations',
  request: { params: workspaceParams },
  responses: { 200: { description: 'Retention', ...json(RetentionSchema) }, default: problemResponse },
});

export const setRetentionRoute = createRoute({
  ...adminRoute,
  method: 'put',
  path: '/api/v1/admin/workspaces/{workspaceId}/retention',
  operationId: 'setRetention',
  summary: 'Set how long a workspace keeps closed conversations. Deletion starts within the hour and cannot be undone.',
  request: { params: workspaceParams, body: { required: true, ...json(SetRetentionSchema.strict()) } },
  responses: { 200: { description: 'Set', ...json(RetentionSchema) }, default: problemResponse },
});

export const AuditEntrySchema = z
  .object({
    id: z.string(),
    createdAt: z.iso.datetime(),
    action: z.string().openapi({ description: 'Such as person.created or contact.erased. New actions may appear.' }),
    actor: z.object({ type: z.string().openapi({ description: 'user, or system for the retention sweep.' }), id: z.string().nullable(), name: z.string().nullable() }),
    workspace: z.object({ id: z.string(), name: z.string() }).nullable().openapi({ description: 'Null for an installation action, or a workspace that is gone.' }),
    target: z
      .object({ type: z.string(), id: z.string(), name: z.string().nullable().openapi({ description: 'For a person, member, workspace, or website only. A contact is never named.' }) })
      .nullable(),
    metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  })
  .openapi('AuditEntry');

export const listAuditLogRoute = createRoute({
  ...adminRoute,
  method: 'get',
  path: '/api/v1/admin/audit-log',
  operationId: 'listAuditLog',
  summary: 'What admins, members, and the system changed, newest first. IDs and names of what was changed only, never content.',
  request: { query: PaginationQuery.extend({ workspaceId: z.string().optional() }) },
  responses: { 200: { description: 'Audit entries', ...json(page(AuditEntrySchema)) }, default: problemResponse },
});

// Operator health checks. Each answers 200 when it is ok or only a warning, and 503 when it fails, so that a
// monitor can watch the status code alone. Anyone without the operator token gets 404.
// See docs/operations/monitoring.md.

const operator = [{ operatorAuth: [] }];
const HealthStatusSchema = z.enum(['ok', 'warn', 'fail']);
/** Short codes, such as `heartbeat_stale`, for what made the status worse than ok. */
const HealthProblemsSchema = z.array(z.string());
const healthResponses = (schema: z.ZodType, name: string) => ({
  200: { description: `${name} is ok, or only warns`, ...json(schema) },
  503: { description: `${name} is failing`, ...json(schema) },
  default: problemResponse,
});

export const DatabaseHealthSchema = z
  .object({
    status: HealthStatusSchema,
    problems: HealthProblemsSchema,
    latencyMs: z.number().int(),
    sizeBytes: z.number().int().nullable(),
    sizeLimitBytes: z.number().int(),
    migration: z.string().nullable(),
  })
  .openapi('DatabaseHealth');

export const QueueHealthSchema = z
  .object({
    status: HealthStatusSchema,
    problems: HealthProblemsSchema,
    heartbeatAgeSeconds: z.number().int().nullable(),
    oldestPendingOutboxSeconds: z.number().int().nullable(),
    unreviewedFailedJobs: z.number().int(),
  })
  .openapi('QueueHealth');

export const RealtimeHealthSchema = z
  .object({ status: HealthStatusSchema, problems: HealthProblemsSchema, roundTripMs: z.number().int().nullable() })
  .openapi('RealtimeHealth');

export const NotificationHealthSchema = z
  .object({
    status: HealthStatusSchema,
    problems: HealthProblemsSchema,
    relay: z.enum(['off', 'disconnected', 'unregistered', 'ok', 'unreachable', 'rejected']),
    roundTripMs: z.number().int().nullable(),
  })
  .openapi('NotificationHealth');

const healthRoute = { method: 'get' as const, tags: ['health'], security: operator };

export const getDatabaseHealthRoute = createRoute({
  ...healthRoute,
  path: '/health/database',
  operationId: 'getDatabaseHealth',
  summary: 'Query latency, the latest migration, and size against the D1 limit.',
  responses: healthResponses(DatabaseHealthSchema, 'The database'),
});

export const getQueueHealthRoute = createRoute({
  ...healthRoute,
  path: '/health/queues',
  operationId: 'getQueueHealth',
  summary: 'Age of the last cron heartbeat to pass through the jobs queue, the oldest undispatched outbox row, and unreviewed failed jobs.',
  responses: healthResponses(QueueHealthSchema, 'Background work'),
});

export const getRealtimeHealthRoute = createRoute({
  ...healthRoute,
  path: '/health/realtime',
  operationId: 'getRealtimeHealth',
  summary: 'Round trip to a Durable Object that holds no data.',
  responses: healthResponses(RealtimeHealthSchema, 'Realtime'),
});

export const getNotificationHealthRoute = createRoute({
  ...healthRoute,
  path: '/health/notifications',
  operationId: 'getNotificationHealth',
  summary: 'Whether the relay answers and accepts this installation\'s signature. A problem here only warns: messaging works without push.',
  responses: { 200: { description: 'Push is ok, off, or only warns', ...json(NotificationHealthSchema) }, default: problemResponse },
});

// ---------- The AI assistant (ADR-0022) ----------

const assistantParams = workspaceParams.extend({ websiteId: z.string() });
const assistantSourceParams = workspaceParams.extend({ sourceId: z.string() });
const AssistantName = SafeName.max(60);
const SourceTitle = z.string().trim().min(1).max(200).regex(/^\P{Cc}*$/u, 'Must not contain control characters');
const SourceText = z.string().max(20_000);
/** The team's own words for the assistant. Line breaks are kept; other control characters are refused. */
const OwnWords = (max: number) => z.string().max(max).regex(/^[^\p{Cc}]*(?:[\n\r\t][^\p{Cc}]*)*$/u, 'Must not contain control characters');
const AssistantSettingsSchema = z.object({
  name: z.string(),
  model: z.string().nullable(),
  enabled: z.boolean(),
  learn: z.boolean(),
  instructions: z.string().nullable().openapi({ description: 'How the team wants it to write, such as "Be formal". It changes its tone, never what it may answer from. Null when nothing was asked.' }),
  handoverMessage: z.string().nullable().openapi({ description: "What a visitor reads when it hands over to the team. Null means the widget's own words, in the visitor's language." }),
});

export const AssistantSourceSchema = z
  .object({
    id: z.string(),
    kind: z.enum(['page', 'text']),
    title: z.string(),
    url: z.string().nullable(),
    status: z.enum(['pending', 'indexing', 'ready', 'failed']),
    errorCode: z.string().nullable().openapi({ description: 'Why the last reading failed: unreachable, blocked_by_robots, not_html, empty, too_large, or password_protected (a Shopify store’s password page).' }),
    chunkCount: z.number().int(),
    pageCount: z.number().int(),
    indexedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('AssistantSource');

export const AssistantSchema = z
  .object({
    available: z.boolean().openapi({ description: 'False when the installation has no Workers AI and Vectorize bindings. Sources cannot be added then.' }),
    canReply: z.boolean().openapi({ description: "True when it can also answer visitors: the assistant's queue is bound as well. It can be turned on only then." }),
    models: z.array(z.object({ id: z.string(), label: z.string() })),
    defaultModel: z.string(),
    settings: AssistantSettingsSchema.nullable(),
    sources: z.array(AssistantSourceSchema),
    helpArticles: z
      .object({ published: z.number().int(), inUse: z.number().int().openapi({ description: 'Published articles the assistant answers from, at their current version. The rest are being read.' }) })
      .openapi({ description: "The website's published help articles, which are a source as soon as the assistant is set up (ADR-0023)." }),
    learning: z
      .object({
        autoApprove: z.boolean().openapi({ description: 'For the whole workspace: learned answers are used without waiting for approval.' }),
        pending: z.number().int(),
        approved: z.number().int(),
        rejected: z.number().int(),
      })
      .openapi({ description: "Answers learned from this website's resolved conversations, by status." }),
    unanswered: z.number().int().openapi({ description: 'Questions it handed to the team for want of an answer, which no supervisor has dealt with. Counted up to 100.' }),
    limits: z.object({
      sourcesPerWebsite: z.number().int(),
      pagesPerSource: z.number().int(),
      textSourceChars: z.number().int(),
      turnsPerConversation: z.number().int(),
      instructionsChars: z.number().int(),
      handoverMessageChars: z.number().int(),
    }),
  })
  .openapi('Assistant');

export const AssistantAnswerSchema = z
  .object({
    outcome: z.enum(['answered', 'no_sources', 'unsure', 'limit_reached', 'asked', 'turns']).openapi({
      description: 'Anything but `answered` is a handover to the team: nothing answers it, it was not sure, the daily limit is reached, the visitor asked for a person, or it has answered as often as it may in one conversation.',
    }),
    answer: z.string().nullable(),
    model: z.string(),
    sources: z.array(z.object({ title: z.string(), url: z.string().nullable(), excerpt: z.string(), score: z.number() })),
  })
  .openapi('AssistantAnswer');

export const getAssistantRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/assistant',
  tags: ['assistant'],
  operationId: 'getAssistant',
  summary: "A website's AI assistant: its settings and sources. For supervisors.",
  security: bearer,
  request: { params: assistantParams },
  responses: { 200: { description: 'Assistant', ...json(AssistantSchema) }, default: problemResponse },
});

export const saveAssistantSettingsRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/assistant/settings',
  tags: ['assistant'],
  operationId: 'saveAssistantSettings',
  summary: 'Name the assistant, choose its model, say how it writes and what it says when it hands over, and turn answering visitors and learning on or off. For supervisors.',
  security: bearer,
  request: {
    params: assistantParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          name: AssistantName,
          model: z.string().max(100).nullable(),
          enabled: z.boolean().optional().openapi({ description: 'Answer visitors in conversations nobody has. Left out, it stays as it was; a new assistant starts off.' }),
          learn: z.boolean().optional().openapi({ description: 'Learn a question and answer from each resolved conversation. Left out, it stays as it was; a new assistant starts off.' }),
          instructions: OwnWords(500).nullable().optional().openapi({ description: 'How it should write. Left out, it stays as it was; null or empty clears it.' }),
          handoverMessage: OwnWords(300).nullable().optional().openapi({ description: "What a visitor reads when it hands over. Left out, it stays as it was; null or empty goes back to the widget's own words, in the visitor's language." }),
        }),
      ),
    },
  },
  responses: { 200: { description: 'Settings', ...json(AssistantSettingsSchema) }, default: problemResponse },
});

export const addAssistantSourceRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/assistant/sources',
  tags: ['assistant'],
  operationId: 'addAssistantSource',
  summary: 'Add a page or text for the assistant to answer from. For supervisors.',
  description: "A page must be https and on one of the website's allowed origins. Pages it links to on the same host, under the same path, are read too, up to the installation's limit, respecting robots.txt. Reading happens in the background.",
  security: bearer,
  request: {
    params: assistantParams,
    body: {
      required: true,
      ...json(
        z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('page'), url: z.string().max(2000), title: SourceTitle.optional() }),
          z.strictObject({ kind: z.literal('text'), title: SourceTitle, content: SourceText }),
        ]),
      ),
    },
  },
  responses: { 201: { description: 'Source', ...json(AssistantSourceSchema) }, default: problemResponse },
});

export const updateAssistantSourceRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/assistant/sources/{sourceId}',
  tags: ['assistant'],
  operationId: 'updateAssistantSource',
  summary: 'Read a source again, or change its title or text. For supervisors.',
  description: 'An empty body reads it again. The answers it gave stay in use until the new reading is ready.',
  security: bearer,
  request: { params: assistantSourceParams, body: { required: true, ...json(z.strictObject({ title: SourceTitle.optional(), content: SourceText.optional() })) } },
  responses: { 200: { description: 'Source', ...json(AssistantSourceSchema) }, default: problemResponse },
});

export const deleteAssistantSourceRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/assistant/sources/{sourceId}',
  tags: ['assistant'],
  operationId: 'deleteAssistantSource',
  summary: 'Delete a source, and everything read from it. For supervisors.',
  security: bearer,
  request: { params: assistantSourceParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const testAssistantRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/assistant/test',
  tags: ['assistant'],
  operationId: 'testAssistant',
  summary: 'Ask the assistant a question, as a visitor would. For supervisors.',
  description: 'No visitor sees this, and nothing of it is stored. It counts against the daily limit on answers. Send the test conversation so far as `history` to ask a follow-up question.',
  security: bearer,
  request: {
    params: assistantParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          question: z.string().trim().min(1).max(1000),
          history: z
            .array(z.strictObject({ role: z.enum(['visitor', 'assistant']), content: z.string().min(1).max(2000) }))
            .max(20)
            .optional()
            .openapi({ description: 'What was said before this question, oldest first. The assistant reads the last few.' }),
        }),
      ),
    },
  },
  responses: { 200: { description: 'Answer', ...json(AssistantAnswerSchema) }, default: problemResponse },
});

const learnedParams = workspaceParams.extend({ learnedId: z.string() });
const LearnedText = (max: number) => z.string().trim().min(1).max(max);

export const AssistantLearnedSchema = z
  .object({
    id: z.string(),
    conversationId: z.string(),
    question: z.string(),
    answer: z.string(),
    status: z.enum(['pending', 'approved', 'rejected']),
    inUse: z.boolean().openapi({ description: 'Approved, and indexed, so the assistant answers from it now.' }),
    decidedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('AssistantLearned');

export const listLearnedAnswersRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/assistant/learned',
  tags: ['assistant'],
  operationId: 'listLearnedAnswers',
  summary: "Questions and answers learned from the website's resolved conversations, newest first, up to 200. For supervisors.",
  security: bearer,
  request: { params: assistantParams, query: z.object({ status: z.enum(['pending', 'approved', 'rejected']).default('pending') }) },
  responses: { 200: { description: 'Learned answers', ...json(z.object({ data: z.array(AssistantLearnedSchema) })) }, default: problemResponse },
});

export const decideLearnedAnswerRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/assistant/learned/{learnedId}',
  tags: ['assistant'],
  operationId: 'decideLearnedAnswer',
  summary: 'Approve a learned answer, optionally with changed words, or reject it. For supervisors.',
  description: 'An approved answer is used once it is indexed, within a minute or so. Rejecting one stops it being used.',
  security: bearer,
  request: {
    params: learnedParams,
    body: { required: true, ...json(z.strictObject({ status: z.enum(['approved', 'rejected']), question: LearnedText(300).optional(), answer: LearnedText(1200).optional() })) },
  },
  responses: { 200: { description: 'Learned answer', ...json(AssistantLearnedSchema) }, default: problemResponse },
});

export const deleteLearnedAnswerRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/assistant/learned/{learnedId}',
  tags: ['assistant'],
  operationId: 'deleteLearnedAnswer',
  summary: 'Delete a learned answer. For supervisors.',
  description: 'The conversation is not read again unless it gets new messages and is resolved again.',
  security: bearer,
  request: { params: learnedParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

const unansweredParams = workspaceParams.extend({ questionId: z.string() });

export const UnansweredQuestionSchema = z
  .object({
    id: z.string().openapi({ description: "The ID of the assistant's handover message." }),
    conversationId: z.string(),
    question: z.string().openapi({ description: "The visitor's message, as they wrote it." }),
    reason: z.enum(['no_sources', 'unsure']).openapi({ description: '`no_sources`: nothing it has was relevant. `unsure`: it had something, and no answer it trusted.' }),
    askedAt: z.string(),
  })
  .openapi('UnansweredQuestion');

export const listUnansweredQuestionsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/assistant/unanswered',
  tags: ['assistant'],
  operationId: 'listUnansweredQuestions',
  summary: 'Questions the assistant handed to the team because it had no answer, newest first, up to 100. For supervisors.',
  description: 'Only those no supervisor has answered or dismissed. One goes when its conversation does, by erasure or retention.',
  security: bearer,
  request: { params: assistantParams },
  responses: { 200: { description: 'Unanswered questions', ...json(z.object({ data: z.array(UnansweredQuestionSchema) })) }, default: problemResponse },
});

export const answerUnansweredQuestionRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/assistant/unanswered/{questionId}/answer',
  tags: ['assistant'],
  operationId: 'answerUnansweredQuestion',
  summary: 'Answer a question the assistant could not, for it to use from now on. For supervisors.',
  description: "Saved as the conversation's learned answer, already approved, and used once it is indexed, within a minute or two. 409 `learned_exists` if the conversation already has a learned answer: change that one instead.",
  security: bearer,
  request: { params: unansweredParams, body: { required: true, ...json(z.strictObject({ question: LearnedText(300), answer: LearnedText(1200) })) } },
  responses: { 201: { description: 'The learned answer', ...json(AssistantLearnedSchema) }, default: problemResponse },
});

export const dismissUnansweredQuestionRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/assistant/unanswered/{questionId}',
  tags: ['assistant'],
  operationId: 'dismissUnansweredQuestion',
  summary: 'Take a question off the list without answering it. For supervisors.',
  security: bearer,
  request: { params: unansweredParams },
  responses: { 204: { description: 'Dismissed' }, default: problemResponse },
});

export const setLearnedAutoApproveRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/assistant/learning',
  tags: ['assistant'],
  operationId: 'setLearnedAutoApprove',
  summary: "Whether learned answers are used without a supervisor's approval, for every website in the workspace. For supervisors.",
  description: 'Off by default. A change is recorded in the audit log.',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ autoApprove: z.boolean() })) } },
  responses: { 200: { description: 'Setting', ...json(z.object({ autoApprove: z.boolean() })) }, default: problemResponse },
});

// ---------- Help centre (ADR-0023) ----------

const HELP_LANGUAGE = z.enum(['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'ar', 'he']);
const helpCollectionParams = workspaceParams.extend({ collectionId: z.string() });
const helpArticleParams = workspaceParams.extend({ articleId: z.string() });
const helpAssetParams = workspaceParams.extend({ assetId: z.string() });
const HelpSlug = z.string().min(1).max(80).openapi({ description: 'Letters and digits in any script, joined by hyphens.' });

export const HelpCollectionSchema = z
  .object({ id: z.string(), language: z.string(), name: z.string(), slug: z.string(), position: z.number().int(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime() })
  .openapi('HelpCollection');

const helpArticleSummaryFields = {
  id: z.string(),
  collectionId: z.string().nullable(),
  translationGroupId: z.string().openapi({ description: 'Shared by the same article in other languages.' }),
  language: z.string(),
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  status: z.enum(['draft', 'published']),
  position: z.number().int(),
  version: z.number().int(),
  publishedAt: z.iso.datetime().nullable(),
  aiDrafted: z.boolean().openapi({ description: 'Written by Draft with AI and not changed by a person since.' }),
  views: z.number().int().openapi({ description: 'Times it was opened while published, on the help centre or in the widget. Not unique readers; known crawlers are left out.' }),
  helpful: z.number().int().openapi({ description: 'Readers who answered yes to "Was this helpful?".' }),
  notHelpful: z.number().int().openapi({ description: 'Readers who answered no.' }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
};
export const HelpArticleSummarySchema = z.object(helpArticleSummaryFields).openapi('HelpArticleSummary');
export const HelpArticleSchema = z
  .object({ ...helpArticleSummaryFields, bodyMarkdown: z.string(), bodyHtml: z.string().openapi({ description: 'Rendered by the server from an allow-list. What visitors are sent.' }),
    aiSources: z.array(z.object({ title: z.string(), url: z.string().nullable() })).openapi({ description: 'For an article Draft with AI wrote: the pages (with url) and files (url null) it came from.' }),
  })
  .openapi('HelpArticle');

export const HelpAssetSchema = z
  .object({ id: z.string(), contentType: z.string(), sizeBytes: z.number().int(), filename: z.string(), url: z.string().openapi({ description: 'Where it is served, for use in Markdown: ![text](url)' }), createdAt: z.iso.datetime() })
  .openapi('HelpAsset');

export const HelpDraftRunSchema = z
  .object({
    id: z.string(),
    language: z.string(),
    collectionId: z.string().nullable(),
    readWebsite: z.boolean(),
    links: z.array(z.string()),
    files: z.array(z.object({ name: z.string(), sizeBytes: z.number().int() })),
    status: z.enum(['uploading', 'queued', 'reading', 'writing', 'done', 'failed']).openapi({ description: 'uploading takes files until it is started.' }),
    errorCode: z.string().nullable().openapi({ description: 'For failed: no_material, no_outline or timed_out.' }),
    planned: z.number().int().openapi({ description: 'Articles in the outline.' }),
    written: z.number().int(),
    failed: z.number().int().openapi({ description: 'Outlined articles the model could not write from the material.' }),
    createdAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable(),
  })
  .openapi('HelpDraftRun');

export const HelpCentreSchema = z
  .object({
    websiteId: z.string(),
    websiteName: z.string(),
    slug: z.string().nullable().openapi({ description: 'The public address is /help/<slug>. Null while the help centre is off.' }),
    noindex: z.boolean(),
    languages: z.array(z.string()),
    collections: z.array(HelpCollectionSchema),
    articles: z.array(HelpArticleSummarySchema),
    assets: z.array(HelpAssetSchema),
    drafting: z.object({
      available: z.boolean().openapi({ description: 'False on an installation without Workers AI: Draft with AI is not offered.' }),
      runs: z.array(HelpDraftRunSchema).openapi({ description: 'The latest, newest first.' }),
    }),
    limits: z.object({ articlesPerWebsite: z.number().int(), titleChars: z.number().int(), summaryChars: z.number().int(), bodyChars: z.number().int(), collectionNameChars: z.number().int(), assetBytes: z.number().int() }),
  })
  .openapi('HelpCentre');

export const getHelpCentreRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/help',
  tags: ['help'],
  operationId: 'getHelpCentre',
  summary: "A website's help centre: its address, collections, articles and images. For every member.",
  security: bearer,
  request: { params: websiteParams },
  responses: { 200: { description: 'Help centre', ...json(HelpCentreSchema) }, default: problemResponse },
});

export const saveHelpSettingsRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/help/settings',
  tags: ['help'],
  operationId: 'saveHelpSettings',
  summary: 'Turn the public help centre on with an address, move it, or turn it off. For supervisors.',
  description: 'A change of address is recorded in the audit log.',
  security: bearer,
  request: {
    params: websiteParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          slug: z.string().max(50).nullable().openapi({ description: 'Lower-case letters, digits and hyphens. Null turns the public help centre off.' }),
          noindex: z.boolean().optional().openapi({ description: 'Ask search engines not to list it. Left out, it stays as it was.' }),
        }),
      ),
    },
  },
  responses: { 200: { description: 'Settings', ...json(z.object({ slug: z.string().nullable(), noindex: z.boolean() })) }, default: problemResponse },
});

export const createHelpCollectionRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/help/collections',
  tags: ['help'],
  operationId: 'createHelpCollection',
  summary: 'Add a collection of articles, in one language. For supervisors.',
  security: bearer,
  request: { params: websiteParams, body: { required: true, ...json(z.strictObject({ language: HELP_LANGUAGE, name: z.string().min(1).max(100) })) } },
  responses: { 201: { description: 'Collection', ...json(HelpCollectionSchema) }, default: problemResponse },
});

export const updateHelpCollectionRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/help/collections/{collectionId}',
  tags: ['help'],
  operationId: 'updateHelpCollection',
  summary: 'Rename or move a collection. For supervisors.',
  security: bearer,
  request: {
    params: helpCollectionParams,
    body: { required: true, ...json(z.strictObject({ name: z.string().min(1).max(100).optional(), slug: HelpSlug.optional(), position: z.number().int().min(0).max(10_000).optional() })) },
  },
  responses: { 200: { description: 'Collection', ...json(HelpCollectionSchema) }, default: problemResponse },
});

export const deleteHelpCollectionRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/help/collections/{collectionId}',
  tags: ['help'],
  operationId: 'deleteHelpCollection',
  summary: 'Delete a collection. Its articles stay, outside any collection. For supervisors.',
  security: bearer,
  request: { params: helpCollectionParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const createHelpArticleRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/help/articles',
  tags: ['help'],
  operationId: 'createHelpArticle',
  summary: 'Write an article, as a draft. For supervisors.',
  security: bearer,
  request: {
    params: websiteParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          language: HELP_LANGUAGE,
          title: z.string().min(1).max(200),
          summary: z.string().max(500).optional(),
          bodyMarkdown: z.string().max(20_000).optional().openapi({ description: 'Markdown: headings, paragraphs, bold, italic, lists, links, code, quotes and images. No HTML.' }),
          collectionId: z.string().nullable().optional(),
          translationOf: z.string().optional().openapi({ description: 'An article this one translates. They are then offered as each other in other languages.' }),
        }),
      ),
    },
  },
  responses: { 201: { description: 'Article', ...json(HelpArticleSchema) }, default: problemResponse },
});

export const getHelpArticleRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/help/articles/{articleId}',
  tags: ['help'],
  operationId: 'getHelpArticle',
  summary: 'An article, with its Markdown. For every member.',
  security: bearer,
  request: { params: helpArticleParams },
  responses: { 200: { description: 'Article', ...json(HelpArticleSchema) }, default: problemResponse },
});

export const updateHelpArticleRoute = createRoute({
  method: 'patch',
  path: '/api/v1/workspaces/{workspaceId}/help/articles/{articleId}',
  tags: ['help'],
  operationId: 'updateHelpArticle',
  summary: 'Change an article. For supervisors.',
  description: 'A published article changes for visitors at once.',
  security: bearer,
  request: {
    params: helpArticleParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          expectedVersion: z.number().int(),
          title: z.string().min(1).max(200).optional(),
          summary: z.string().max(500).optional(),
          bodyMarkdown: z.string().max(20_000).optional(),
          slug: HelpSlug.optional(),
          collectionId: z.string().nullable().optional(),
          position: z.number().int().min(0).max(100_000).optional(),
        }),
      ),
    },
  },
  responses: { 200: { description: 'Article', ...json(HelpArticleSchema) }, default: problemResponse },
});

export const setHelpArticleStatusRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/help/articles/{articleId}/status',
  tags: ['help'],
  operationId: 'setHelpArticleStatus',
  summary: 'Publish an article, or take it back to a draft. For supervisors.',
  description: 'Recorded in the audit log.',
  security: bearer,
  request: { params: helpArticleParams, body: { required: true, ...json(z.strictObject({ status: z.enum(['draft', 'published']) })) } },
  responses: { 200: { description: 'Article', ...json(HelpArticleSchema) }, default: problemResponse },
});

export const deleteHelpArticleRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/help/articles/{articleId}',
  tags: ['help'],
  operationId: 'deleteHelpArticle',
  summary: 'Delete an article. For supervisors.',
  description: 'Recorded in the audit log.',
  security: bearer,
  request: { params: helpArticleParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

export const uploadHelpAssetRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/help/assets',
  tags: ['help'],
  operationId: 'uploadHelpAsset',
  summary: 'Upload an image for articles: PNG, JPEG, GIF or WebP, up to 5 MB. For supervisors.',
  description: 'The body is the image, with its type in Content-Type and its size in Content-Length. It is public at its url, which cannot be guessed.',
  security: bearer,
  request: { params: websiteParams, query: FilenameQuery, body: BinaryBody },
  responses: { 201: { description: 'Stored', ...json(HelpAssetSchema) }, default: problemResponse },
});

export const deleteHelpAssetRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/help/assets/{assetId}',
  tags: ['help'],
  operationId: 'deleteHelpAsset',
  summary: 'Delete an image. Articles that show it show nothing there. For supervisors.',
  security: bearer,
  request: { params: helpAssetParams },
  responses: { 204: { description: 'Deleted' }, default: problemResponse },
});

const helpDraftParams = workspaceParams.extend({ runId: z.string() });

export const createHelpDraftRunRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/websites/{websiteId}/help/drafts',
  tags: ['help'],
  operationId: 'createHelpDraftRun',
  summary: 'Begin a Draft with AI: the website, links on it, or files, in one language. For supervisors.',
  description:
    'Links must be https, on the host of one of the website\'s allowed origins. The run takes files (uploadHelpDraftFile) until it is started (startHelpDraftRun). One run at a time per website, and a daily limit per workspace (429 draft_limit_reached). 409 drafting_unavailable on an installation without Workers AI.',
  security: bearer,
  request: {
    params: websiteParams,
    body: {
      required: true,
      ...json(
        z.strictObject({
          language: HELP_LANGUAGE,
          collectionId: z.string().nullable().optional().openapi({ description: 'All its articles go in this collection. Otherwise the model groups them, in collections it finds or makes.' }),
          readWebsite: z.boolean().optional().openapi({ description: "Read the website from its first allowed origin, following links, as the assistant does." }),
          links: z.array(z.string().max(2000)).max(10).optional(),
        }),
      ),
    },
  },
  responses: { 201: { description: 'Run', ...json(HelpDraftRunSchema) }, default: problemResponse },
});

export const uploadHelpDraftFileRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/help/drafts/{runId}/files',
  tags: ['help'],
  operationId: 'uploadHelpDraftFile',
  summary: 'Add a file to a Draft with AI before it starts: PDF, Word, OpenDocument, HTML, Markdown or text, up to 10 MB. For supervisors.',
  description: 'The body is the file, with its size in Content-Length; its kind is told by the extension in filename and checked against its first bytes. At most 10. It is deleted when the run ends.',
  security: bearer,
  request: { params: helpDraftParams, query: FilenameQuery, body: BinaryBody },
  responses: { 201: { description: 'Run', ...json(HelpDraftRunSchema) }, default: problemResponse },
});

export const startHelpDraftRunRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/help/drafts/{runId}/start',
  tags: ['help'],
  operationId: 'startHelpDraftRun',
  summary: 'Start a Draft with AI. Its articles appear as drafts as they are written. For supervisors.',
  security: bearer,
  request: { params: helpDraftParams },
  responses: { 200: { description: 'Run', ...json(HelpDraftRunSchema) }, default: problemResponse },
});

// ---------- The widget's Help tab (ADR-0023, step 3) ----------

const WidgetHelpArticleSummarySchema = z.object({ id: z.string(), title: z.string(), summary: z.string(), collectionId: z.string().nullable() }).openapi('WidgetHelpArticleSummary');

export const WidgetHelpSchema = z
  .object({
    language: z.string().nullable().openapi({ description: 'The language shown: the one asked for if it has articles, else English, else the language with most. Null if there are none.' }),
    collections: z.array(z.object({ id: z.string(), name: z.string() })).openapi({ description: 'Empty for search results.' }),
    articles: z.array(WidgetHelpArticleSummarySchema),
  })
  .openapi('WidgetHelp');

export const WidgetHelpArticleSchema = z
  .object({
    id: z.string(),
    language: z.string(),
    title: z.string(),
    summary: z.string(),
    bodyHtml: z.string().openapi({ description: "Rendered on save from an allow-list. Images and help-centre links are absolute, on the installation's address." }),
    url: z.string().nullable().openapi({ description: 'The article on the public help centre, if the website has one.' }),
  })
  .openapi('WidgetHelpArticle');

export const widgetHelpRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/help',
  tags: ['widget'],
  operationId: 'widgetHelp',
  summary: "A website's published help articles in a language, or those matching a search. No session needed; the Origin must be allowed.",
  security: [],
  request: { query: z.object({ websiteKey: z.string().max(128), language: z.string().max(16).optional(), q: z.string().max(200).optional() }) },
  responses: { 200: { description: 'Articles', ...json(WidgetHelpSchema) }, default: problemResponse },
});

export const widgetHelpArticleRoute = createRoute({
  method: 'get',
  path: '/api/v1/widget/help/articles/{articleId}',
  tags: ['widget'],
  operationId: 'widgetHelpArticle',
  summary: 'One published help article, to read in the widget. No session needed; the Origin must be allowed.',
  security: [],
  request: { params: z.object({ articleId: z.string() }), query: z.object({ websiteKey: z.string().max(128) }) },
  responses: { 200: { description: 'Article', ...json(WidgetHelpArticleSchema) }, default: problemResponse },
});

export const widgetHelpFeedbackRoute = createRoute({
  method: 'post',
  path: '/api/v1/widget/help/articles/{articleId}/feedback',
  tags: ['widget'],
  operationId: 'widgetHelpFeedback',
  summary: 'Answer "Was this helpful?" for a published help article. Counted once per address and article in a day; nothing about the reader is stored. No session needed; the Origin must be allowed.',
  security: [],
  request: { params: z.object({ articleId: z.string().max(64) }), body: { required: true, ...json(z.strictObject({ websiteKey: z.string().max(128), helpful: z.boolean() })) } },
  responses: { 204: { description: 'Thanked, whether or not it was counted' }, default: problemResponse },
});

// ---------- Slack (ADR-0039 step 2) ----------

export const SlackSchema = z
  .object({
    available: z.boolean().openapi({ description: 'False when the installation has not set up a Slack app (SLACK_CLIENT_ID and SLACK_CLIENT_SECRET), or has no DATA_ENCRYPTION_KEY.' }),
    connection: z
      .object({
        teamName: z.string().openapi({ description: 'The Slack workspace connected.' }),
        connectedAt: z.string(),
        channels: z.array(z.object({ websiteId: z.string(), channelId: z.string(), channelName: z.string() })).openapi({ description: 'The channel each website is posted to. A website not listed is not posted.' }),
      })
      .nullable(),
  })
  .openapi('Slack');

export const getSlackRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/slack',
  tags: ['slack'],
  operationId: 'getSlack',
  summary: "The workspace's Slack connection and channels. Supervisors only",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'The connection, or null', ...json(SlackSchema) }, default: problemResponse },
});

export const startSlackConnectRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/slack/connect',
  tags: ['slack'],
  operationId: 'startSlackConnect',
  summary: "Add to Slack: the address of Slack's page to approve the app, valid for ten minutes. Supervisors only, signed in",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'Send the browser here', ...json(z.object({ url: z.string() })) }, default: problemResponse },
});

export const slackOAuthCallbackRoute = createRoute({
  method: 'get',
  path: '/api/v1/slack/oauth/callback',
  tags: ['slack'],
  operationId: 'slackOAuthCallback',
  summary: 'Where Slack returns after Add to Slack. Sends the browser to /integrations?slack=connected, or ?slack=<what went wrong>',
  security: [],
  request: { query: z.object({ code: z.string().max(2048).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional() }) },
  responses: { 302: { description: 'To the Integrations page' } },
});

/** Slack's own requests carry no bearer token: each is checked against the app's signing secret before it is read. */
const slackSigned = {
  headers: z.object({ 'x-slack-signature': z.string().optional(), 'x-slack-request-timestamp': z.string().optional() }),
};

export const receiveSlackEventsRoute = createRoute({
  method: 'post',
  path: '/api/v1/slack/events',
  tags: ['slack'],
  operationId: 'receiveSlackEvents',
  summary: "Slack's Events API: replies in a conversation's thread, and the app's removal",
  description:
    "Signed by Slack with the installation app's signing secret, and refused if more than five minutes old. Answers Slack's `url_verification` with its challenge. Each event is acted on once, by its ID, in a background job. The body, at most 1 MB, is not described here, because it is read only after the signature is checked.",
  security: [],
  request: slackSigned,
  responses: {
    200: { description: 'Accepted, or the challenge' },
    401: { description: 'The signature is wrong or missing, or the request is too old' },
    404: { description: 'This installation has not set up Slack' },
    413: { description: 'Over 1 MB' },
  },
});

export const receiveSlackInteractionsRoute = createRoute({
  method: 'post',
  path: '/api/v1/slack/interactions',
  tags: ['slack'],
  operationId: 'receiveSlackInteractions',
  summary: 'A button pressed on a conversation\'s message in Slack: Assign to me, or Resolve',
  description: 'Form-encoded, as Slack sends it, and signed in the same way as events. The press is acted on in a background job, as the member whose account has the presser\'s email address.',
  security: [],
  request: slackSigned,
  responses: {
    200: { description: 'Accepted' },
    401: { description: 'The signature is wrong or missing, or the request is too old' },
    404: { description: 'This installation has not set up Slack' },
    413: { description: 'Over 1 MB' },
  },
});

export const listSlackChannelsRoute = createRoute({
  method: 'get',
  path: '/api/v1/workspaces/{workspaceId}/slack/channels',
  tags: ['slack'],
  operationId: 'listSlackChannels',
  summary: "The connected Slack workspace's public channels that are not archived, by name, at most 1,000. Supervisors only",
  security: bearer,
  request: { params: workspaceParams },
  responses: { 200: { description: 'By name', ...json(z.object({ data: z.array(z.object({ id: z.string(), name: z.string() })) })) }, default: problemResponse },
});

export const setSlackChannelRoute = createRoute({
  method: 'put',
  path: '/api/v1/workspaces/{workspaceId}/slack/websites/{websiteId}',
  tags: ['slack'],
  operationId: 'setSlackChannel',
  summary: "Post a website's conversations to a public channel, which OpenChat joins, or stop with null. Supervisors only, signed in",
  security: bearer,
  request: { params: websiteParams, body: { required: true, ...json(z.strictObject({ channelId: z.string().min(1).max(64).nullable() })) } },
  responses: { 200: { description: 'The connection as it is now', ...json(SlackSchema) }, default: problemResponse },
});

export const disconnectSlackRoute = createRoute({
  method: 'delete',
  path: '/api/v1/workspaces/{workspaceId}/slack',
  tags: ['slack'],
  operationId: 'disconnectSlack',
  summary: 'Disconnect Slack: its token is revoked and deleted, with its channels and threads. Messages already in Slack stay there. Supervisors only, signed in',
  security: bearer,
  request: { params: workspaceParams },
  responses: { 204: { description: 'Disconnected' }, default: problemResponse },
});

// ---------- AI assistants: the MCP server and its OAuth (ADR-0047) ----------

const OAuthErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() }).openapi('OAuthError', { description: 'RFC 6749, section 5.2.' });
const oauthError = { description: 'An OAuth error', ...json(OAuthErrorSchema) };

export const getProtectedResourceRoute = createRoute({
  method: 'get',
  path: '/.well-known/oauth-protected-resource/mcp',
  tags: ['mcp'],
  operationId: 'getProtectedResource',
  summary: 'Which authorization server the MCP server uses: this one (RFC 9728). 404 where MCP is off',
  security: [],
  responses: {
    200: { description: 'The metadata', ...json(z.object({ resource: z.string(), authorization_servers: z.array(z.string()), scopes_supported: z.array(z.string()), bearer_methods_supported: z.array(z.string()), resource_name: z.string() })) },
    default: problemResponse,
  },
});

/** The same, where a client looks that does not try the path first. */
export const getProtectedResourceRootRoute = createRoute({ ...getProtectedResourceRoute, path: '/.well-known/oauth-protected-resource', operationId: 'getProtectedResourceRoot' });

export const getAuthorizationServerRoute = createRoute({
  method: 'get',
  path: '/.well-known/oauth-authorization-server',
  tags: ['mcp'],
  operationId: 'getAuthorizationServer',
  summary: 'The addresses an AI assistant signs in with (RFC 8414). 404 where MCP is off',
  security: [],
  responses: {
    200: {
      description: 'The metadata',
      ...json(
        z.object({
          issuer: z.string(),
          authorization_endpoint: z.string(),
          token_endpoint: z.string(),
          registration_endpoint: z.string(),
          scopes_supported: z.array(z.string()),
          response_types_supported: z.array(z.string()),
          grant_types_supported: z.array(z.string()),
          code_challenge_methods_supported: z.array(z.string()),
          token_endpoint_auth_methods_supported: z.array(z.string()),
          authorization_response_iss_parameter_supported: z.boolean(),
        }),
      ),
    },
    default: problemResponse,
  },
});

export const registerOAuthClientRoute = createRoute({
  method: 'post',
  path: '/api/v1/oauth/register',
  tags: ['mcp'],
  operationId: 'registerOAuthClient',
  summary: 'An AI assistant registers itself (RFC 7591). Nothing is stored: the client_id is what it registered, signed',
  security: [],
  request: { body: { required: true, ...json(z.object({ client_name: z.string().optional(), redirect_uris: z.array(z.string()) })) } },
  responses: {
    201: { description: 'Registered, as a public client', ...json(z.object({ client_id: z.string(), client_id_issued_at: z.number(), client_name: z.string(), redirect_uris: z.array(z.string()), grant_types: z.array(z.string()), response_types: z.array(z.string()), token_endpoint_auth_method: z.string() })) },
    400: oauthError,
    default: problemResponse,
  },
});

export const issueOAuthTokenRoute = createRoute({
  method: 'post',
  path: '/api/v1/oauth/token',
  tags: ['mcp'],
  operationId: 'issueOAuthToken',
  summary: 'Exchange a code, with its PKCE verifier, or a refresh token. The access token works at /mcp only, for an hour',
  security: [],
  request: {
    body: {
      required: true,
      content: {
        'application/x-www-form-urlencoded': {
          schema: z.object({ grant_type: z.string(), client_id: z.string(), code: z.string().optional(), code_verifier: z.string().optional(), redirect_uri: z.string().optional(), refresh_token: z.string().optional(), resource: z.string().optional() }),
        },
      },
    },
  },
  responses: {
    200: { description: 'New tokens. The refresh token replaces the one used', ...json(z.object({ access_token: z.string(), token_type: z.literal('Bearer'), expires_in: z.number(), refresh_token: z.string(), scope: z.string() })) },
    400: oauthError,
    default: problemResponse,
  },
});

/** As the client sent it to /oauth/authorize, and named as OAuth names it. */
const AuthorizationRequestSchema = z.object({
  client_id: z.string().min(1).max(4096),
  redirect_uri: z.string().min(1).max(300),
  response_type: z.string().max(32),
  code_challenge: z.string().max(128),
  code_challenge_method: z.string().max(16),
  scope: z.string().max(500).optional(),
  state: z.string().max(4096).optional(),
  resource: z.string().max(500).optional(),
});

export const describeAuthorizationRoute = createRoute({
  method: 'get',
  path: '/api/v1/oauth/authorization',
  tags: ['mcp'],
  operationId: 'describeAuthorization',
  summary: 'For the consent page at /oauth/authorize: which app is asking, and where Cancel returns. 400 if the request is not valid',
  security: [],
  request: { query: AuthorizationRequestSchema },
  responses: {
    200: {
      description: 'The app, as it named itself, and the host it returns to, which is all that is known about it',
      ...json(z.object({ client: z.object({ name: z.string(), host: z.string() }), cancelTo: z.string() }).openapi('AuthorizationDetails')),
    },
    default: problemResponse,
  },
});

export const approveAuthorizationRoute = createRoute({
  method: 'post',
  path: '/api/v1/workspaces/{workspaceId}/oauth-approvals',
  tags: ['mcp'],
  operationId: 'approveAuthorization',
  summary: 'Allow an AI assistant to use this workspace as the caller. The answer is where to send the browser, with a code that lasts a minute. Signed in only',
  security: bearer,
  request: { params: workspaceParams, body: { required: true, ...json(z.strictObject({ access: z.enum(['read', 'write']), request: AuthorizationRequestSchema })) } },
  responses: { 200: { description: 'Where to go', ...json(z.object({ redirectTo: z.string() })) }, default: problemResponse },
});

export const mcpRoute = createRoute({
  method: 'post',
  path: '/mcp',
  tags: ['mcp'],
  operationId: 'mcp',
  summary: 'The MCP server (Streamable HTTP, without sessions): JSON-RPC, one message a request, answered in JSON',
  description: 'Takes the access token of a connected AI assistant, or an API key. Without one, 401 says where to sign in. See docs/guide/ai-tools.md for the tools.',
  security: bearer,
  request: { body: { required: true, ...json(z.object({ jsonrpc: z.literal('2.0'), method: z.string() }).passthrough()) } },
  responses: {
    200: { description: 'The answer', ...json(z.object({ jsonrpc: z.literal('2.0') }).passthrough()) },
    202: { description: 'A notification, taken' },
    default: problemResponse,
  },
});
