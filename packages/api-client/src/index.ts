/**
 * Typed client for the dashboard and mobile app. Response types are derived from the route definitions,
 * so changing a contract without updating a caller fails to compile. Contracts are imported as types
 * only, which keeps Zod out of client bundles.
 */
import type {
  createAgentTicketRoute,
  createTagRoute,
  getContactRoute,
  listContactConversationsRoute,
  updateContactRoute,
  exportContactRoute,
  createWebsiteRoute,
  createWorkspaceRoute,
  getDiscoveryRoute,
  getHealthRoute,
  getConversationRoute,
  getInboxSummaryRoute,
  getSetupProgressRoute,
  getMeRoute,
  listConversationsRoute,
  listContactsRoute,
  mergeContactRoute,
  listContactDuplicatesRoute,
  listSiteVisitorsRoute,
  writeToSiteVisitorRoute,
  listApiKeysRoute,
  createApiKeyRoute,
  describeAuthorizationRoute,
  approveAuthorizationRoute,
  listWebhooksRoute,
  getSlackRoute,
  startSlackConnectRoute,
  listSlackChannelsRoute,
  createWebhookRoute,
  updateWebhookRoute,
  rollWebhookSecretRoute,
  listWebhookAttemptsRoute,
  getAnalyticsRoute,
  listMembersRoute,
  listMessagesRoute,
  listWebsitesRoute,
  createPushGrantRoute,
  listPushSubscriptionsRoute,
  listEmailSuppressionsRoute,
  listFollowUpRulesRoute,
  getReplyEmailSettingsRoute,
  listSavedRepliesRoute,
  listWhatsAppTemplatesRoute,
  listTeamsRoute,
  listRoutingRulesRoute,
  replaceRoutingRulesRoute,
  listAutomationRulesRoute,
  listResponseTargetsRoute,
  createResponseTargetRoute,
  createAutomationRuleRoute,
  listAutomationRunsRoute,
  listFlowsRoute,
  createFlowRoute,
  listFlowRunsRoute,
  getFlowStatsRoute,
  listConversationEventsRoute,
  recordPushSubscriptionRoute,
  getNotificationPreferencesRoute,
  loginRoute,
  loginWithCodeRoute,
  sendMessageRoute,
  AttachmentSchema,
  updateConversationRoute,
  assignPersonRoute,
  createPersonRoute,
  createInvitationRoute,
  listInvitationsRoute,
  listAdminWorkspacesRoute,
  getRelayStatusRoute,
  getSoftwareUpdateRoute,
  listFailedJobsRoute,
  getRetentionRoute,
  listAuditLogRoute,
  listPeopleRoute,
  updateWebsiteRoute,
  getWhatsAppRoute,
  saveWhatsAppRoute,
  getMessengerRoute,
  getTelegramRoute,
  saveTelegramRoute,
  getEmailChannelRoute,
  saveEmailChannelRoute,
  saveMessengerRoute,
  updateWorkspaceRoute,
  getAssistantRoute,
  getTranslationSettingsRoute,
  translateMessageRoute,
  rewriteReplyRoute,
  addAssistantSourceRoute,
  testAssistantRoute,
  listLearnedAnswersRoute,
  listUnansweredQuestionsRoute,
  getHelpCentreRoute,
  getHelpArticleRoute,
  createHelpDraftRunRoute,
  createHelpArticleRoute,
  updateHelpArticleRoute,
} from '@openchat/api-contracts';
import type { z } from 'zod';

type Schema<R, Status extends number> = R extends { responses: Record<Status, { content: { 'application/json': { schema: infer S extends z.ZodType } } }> } ? S : never;
type Json200<R> = z.output<Schema<R, 200>>;
type Json201<R> = z.output<Schema<R, 201>>;
type BodyOf<R> = R extends { request: { body: { content: { 'application/json': { schema: infer S extends z.ZodType } } } } } ? z.input<S> : never;

export type HealthResponse = Json200<typeof getHealthRoute>;
export type DiscoveryResponse = Json200<typeof getDiscoveryRoute>;
export type TokenPair = Json200<typeof loginRoute>;
export type Me = Json200<typeof getMeRoute>;
export type Workspace = Json200<typeof updateWorkspaceRoute>;
export type MemberPage = Json200<typeof listMembersRoute>;
export type Member = MemberPage['data'][number];
export type Website = Json200<typeof listWebsitesRoute>['data'][number];
/** Who decides whether the widget shows "Powered by OpenChat" (ADR-0051). Absent from a server before API minor 50. */
export type WidgetCredit = NonNullable<Json200<typeof listWebsitesRoute>['widgetCredit']>;
export type PushGrant = Json201<typeof createPushGrantRoute>;
export type PushSubscription = Json200<typeof listPushSubscriptionsRoute>['data'][number];
export type PushSubscriptionInput = BodyOf<typeof recordPushSubscriptionRoute>;
export type SavedReply = Json200<typeof listSavedRepliesRoute>['data'][number];
export type WhatsAppTemplates = Json200<typeof listWhatsAppTemplatesRoute>;
export type WhatsAppTemplate = WhatsAppTemplates['templates'][number];
export type Team = Json200<typeof listTeamsRoute>['data'][number];
export type RoutingRule = Json200<typeof listRoutingRulesRoute>['data'][number];
export type RoutingRuleInput = BodyOf<typeof replaceRoutingRulesRoute>['rules'][number];
export type AutomationRule = Json200<typeof listAutomationRulesRoute>['data'][number];
export type AutomationRuleInput = BodyOf<typeof createAutomationRuleRoute>;
export type AutomationCondition = AutomationRule['conditions'][number];
export type AutomationAction = AutomationRule['actions'][number];
export type AutomationRun = Json200<typeof listAutomationRunsRoute>['data'][number];
export type Flow = Json200<typeof listFlowsRoute>['data'][number];
export type FlowInput = BodyOf<typeof createFlowRoute>;
export type FlowStep = Flow['steps'][number];
export type FlowRun = Json200<typeof listFlowRunsRoute>['data'][number];
export type FlowStats = Json200<typeof getFlowStatsRoute>;
export type ResponseTarget = Json200<typeof listResponseTargetsRoute>['data'][number];
export type ResponseTargetInput = BodyOf<typeof createResponseTargetRoute>;
export type ResponseTargetCondition = ResponseTarget['conditions'][number];
export type ResponseTargetsState = NonNullable<Conversation['responseTargets']>;
export type ConversationEvent = Json200<typeof listConversationEventsRoute>['data'][number];
export type FollowUpRule = Json200<typeof listFollowUpRulesRoute>['data'][number];
export type ReplyEmailSettings = Json200<typeof getReplyEmailSettingsRoute>;
export type EmailSuppressionPage = Json200<typeof listEmailSuppressionsRoute>;
export type NotificationPreferences = Json200<typeof getNotificationPreferencesRoute>;
export type WebsiteInput = BodyOf<typeof createWebsiteRoute>;
export type WebsiteUpdate = BodyOf<typeof updateWebsiteRoute>;
export type WhatsAppConnection = Json200<typeof getWhatsAppRoute>;
export type WhatsAppInput = BodyOf<typeof saveWhatsAppRoute>;
export type MessengerConnection = Json200<typeof getMessengerRoute>;
export type MessengerInput = BodyOf<typeof saveMessengerRoute>;
export type TelegramConnection = Json200<typeof getTelegramRoute>;
export type TelegramInput = BodyOf<typeof saveTelegramRoute>;
export type EmailChannel = Json200<typeof getEmailChannelRoute>;
export type EmailChannelInput = BodyOf<typeof saveEmailChannelRoute>;
export type Person = Json201<typeof createPersonRoute>;
export type PersonInput = BodyOf<typeof createPersonRoute>;
export type PersonAssignment = BodyOf<typeof assignPersonRoute>;
export type People = Json200<typeof listPeopleRoute>;
export type Invitation = Json201<typeof createInvitationRoute>;
export type Invitations = Json200<typeof listInvitationsRoute>;
export type AdminWorkspaces = Json200<typeof listAdminWorkspacesRoute>;
export type RelayStatus = Json200<typeof getRelayStatusRoute>;
export type SoftwareUpdate = Json200<typeof getSoftwareUpdateRoute>;
export type FailedJobPage = Json200<typeof listFailedJobsRoute>;
export type FailedJob = FailedJobPage['data'][number];
export type Retention = Json200<typeof getRetentionRoute>;
export type AuditLogPage = Json200<typeof listAuditLogRoute>;
export type AuditEntry = AuditLogPage['data'][number];
export type LoginInput = BodyOf<typeof loginRoute>;
export type CodeLoginInput = BodyOf<typeof loginWithCodeRoute>;
export type Assistant = Json200<typeof getAssistantRoute>;
export type TranslationSettings = Json200<typeof getTranslationSettingsRoute>;
export type ContactConversation = Json200<typeof listContactConversationsRoute>['data'][number];
export type RewriteStyle = 'correct' | 'shorter' | 'friendlier' | 'formal';
export type MessageTranslation = Json200<typeof translateMessageRoute>;
export type AssistantSource = Assistant['sources'][number];
export type AssistantSourceInput = BodyOf<typeof addAssistantSourceRoute>;
export type AssistantAnswer = Json200<typeof testAssistantRoute>;
export type LearnedAnswer = Json200<typeof listLearnedAnswersRoute>['data'][number];
export type UnansweredQuestion = Json200<typeof listUnansweredQuestionsRoute>['data'][number];
export type HelpCentre = Json200<typeof getHelpCentreRoute>;
export type HelpCollection = HelpCentre['collections'][number];
export type HelpArticleSummary = HelpCentre['articles'][number];
export type HelpAsset = HelpCentre['assets'][number];
export type HelpArticle = Json200<typeof getHelpArticleRoute>;
export type HelpArticleInput = BodyOf<typeof createHelpArticleRoute>;
export type HelpArticleUpdate = BodyOf<typeof updateHelpArticleRoute>;
export type HelpDraftRun = HelpCentre['drafting']['runs'][number];
export type HelpDraftInput = BodyOf<typeof createHelpDraftRunRoute>;
export type CreatedWorkspace = Json201<typeof createWorkspaceRoute>;
export type Conversation = Json200<typeof getConversationRoute>;
export type SetupProgress = Json200<typeof getSetupProgressRoute>;
export type InboxSummary = Json200<typeof getInboxSummaryRoute>;
export type ConversationPage = Json200<typeof listConversationsRoute>;
export type ConversationUpdate = BodyOf<typeof updateConversationRoute>;
export type Message = Json200<typeof listMessagesRoute>['data'][number];
export type MessageInput = BodyOf<typeof sendMessageRoute>;
export type Attachment = z.infer<typeof AttachmentSchema>;
export type RealtimeTicket = Json201<typeof createAgentTicketRoute>;
export type Tag = Json201<typeof createTagRoute>;
export type Contact = Json200<typeof getContactRoute>;
export type Analytics = Json200<typeof getAnalyticsRoute>;
export type ContactPage = Json200<typeof listContactsRoute>;
export type SiteVisitorList = Json200<typeof listSiteVisitorsRoute>;
export type SiteVisitor = SiteVisitorList['websites'][number]['visitors'][number];
export type SiteVisitorWritten = Json200<typeof writeToSiteVisitorRoute>;
export type ApiKeyList = Json200<typeof listApiKeysRoute>;
export type ApiKey = ApiKeyList['data'][number];
export type NewApiKey = Json201<typeof createApiKeyRoute>;
export type ApiKeyInput = BodyOf<typeof createApiKeyRoute>;
export type AuthorizationInput = BodyOf<typeof approveAuthorizationRoute>;
export type SlackState = Json200<typeof getSlackRoute>;
export type SlackChannel = Json200<typeof listSlackChannelsRoute>['data'][number];
export type WebhookList = Json200<typeof listWebhooksRoute>;
export type Webhook = WebhookList['data'][number];
export type NewWebhook = Json201<typeof createWebhookRoute>;
export type WebhookInput = BodyOf<typeof createWebhookRoute>;
export type WebhookUpdate = BodyOf<typeof updateWebhookRoute>;
export type WebhookSecret = Json200<typeof rollWebhookSecretRoute>;
export type WebhookAttempt = Json200<typeof listWebhookAttemptsRoute>['data'][number];
export type ContactListItem = ContactPage['data'][number];
export type ContactUpdate = BodyOf<typeof updateContactRoute>;
export type ContactExport = Json200<typeof exportContactRoute>;
export type ContactMerge = Json200<typeof mergeContactRoute>;
export type ContactDuplicate = Json200<typeof listContactDuplicatesRoute>['data'][number];

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;

  constructor(status: number, code: string, title: string, requestId?: string) {
    super(title);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/** A browser has a Blob. React Native has only bytes that it can send. */
type FileBody = { data: Blob | Uint8Array<ArrayBuffer>; type: string };

export interface ClientOptions {
  baseUrl: string;
  getAccessToken?: () => string | null | Promise<string | null>;
  /** Called once when a request answers 401. Return true if a new access token is now available. */
  onUnauthorized?: () => Promise<boolean>;
  fetch?: typeof globalThis.fetch;
}

/** There is deliberately no global client: one instance is bound to one installation. See ADR-0010. */
export function createClient(options: ClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const baseUrl = options.baseUrl.replace(/\/+$/, '');

  async function send(method: string, path: string, body: unknown, file?: FileBody): Promise<Response> {
    const headers = new Headers({ accept: 'application/json' });
    const token = await options.getAccessToken?.();
    if (token) headers.set('authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (file) headers.set('content-type', file.type);
    const payload = file ? { body: file.data } : body === undefined ? {} : { body: JSON.stringify(body) };
    return doFetch(`${baseUrl}${path}`, { method, headers, ...payload });
  }

  async function checked(method: string, path: string, body?: unknown, file?: FileBody): Promise<Response> {
    let response = await send(method, path, body, file);
    if (response.status === 401 && options.onUnauthorized && (await options.onUnauthorized())) {
      response = await send(method, path, body, file);
    }
    if (!response.ok) {
      const problem = (await response.json().catch(() => null)) as { code?: string; title?: string; requestId?: string } | null;
      throw new ApiError(response.status, problem?.code ?? 'unknown', problem?.title ?? 'Request failed', problem?.requestId);
    }
    return response;
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await checked(method, path, body);
    if (response.status === 202 || response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  const get = <T>(path: string) => request<T>('GET', path);
  const person = (id: string) => `/api/v1/admin/people/${encodeURIComponent(id)}`;
  const invitation = (id: string) => `/api/v1/admin/invitations/${encodeURIComponent(id)}`;
  const workspace = (id: string) => `/api/v1/workspaces/${encodeURIComponent(id)}`;
  const adminWorkspace = (id: string) => `/api/v1/admin/workspaces/${encodeURIComponent(id)}`;
  const conversation = (workspaceId: string, id: string) => `${workspace(workspaceId)}/conversations/${encodeURIComponent(id)}`;
  const query = (values: Record<string, string | number | undefined>) => {
    // By hand, because React Native's URLSearchParams has no `size`, which would silently drop the query.
    const params = Object.entries(values).flatMap(([key, value]) => (value === undefined ? [] : [`${encodeURIComponent(key)}=${encodeURIComponent(value)}`]));
    return params.length > 0 ? `?${params.join('&')}` : '';
  };

  return {
    getHealth: () => get<HealthResponse>('/health'),
    getDiscovery: () => get<DiscoveryResponse>('/.well-known/openchat.json'),

    getSetup: () => get<{ status: 'ready' | 'needed' | 'unconfigured' }>('/api/v1/setup'),
    completeSetup: (input: { setupCode: string; name: string; ownerName: string; email: string; password: string }) => request<void>('POST', '/api/v1/setup', input),
    login: (input: LoginInput) => request<TokenPair>('POST', '/api/v1/auth/login', input),
    requestLoginCode: (email: string) => request<void>('POST', '/api/v1/auth/code/request', { email }),
    loginWithCode: (input: CodeLoginInput) => request<TokenPair>('POST', '/api/v1/auth/code/verify', input),
    logout: () => request<void>('POST', '/api/v1/auth/logout'),
    requestPasswordReset: (email: string) => request<void>('POST', '/api/v1/auth/password-reset/request', { email }),
    confirmPasswordReset: (token: string, password: string) => request<void>('POST', '/api/v1/auth/password-reset/confirm', { token, password }),
    getMe: () => get<Me>('/api/v1/me'),
    updateMe: (input: { language: NonNullable<Me['language']> }) => request<Me>('PATCH', '/api/v1/me', input),

    setAway: (workspaceId: string, away: boolean) => request<Member>('PATCH', `${workspace(workspaceId)}/members/me`, { away }),
    getSetupProgress: (workspaceId: string) => get<SetupProgress>(`${workspace(workspaceId)}/setup-progress`),
    getInboxSummary: (workspaceId: string) => get<InboxSummary>(`${workspace(workspaceId)}/inbox-summary`),
    listMembers: (workspaceId: string, cursor?: string) => get<MemberPage>(`${workspace(workspaceId)}/members?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
    listPeople: (input: { cursor?: string | undefined; limit?: number; q?: string } = {}) => get<People>(`/api/v1/admin/people${query(input)}`),
    createPerson: (input: PersonInput) => request<Person>('POST', '/api/v1/admin/people', input),
    updatePerson: (userId: string, input: { isInstallationAdmin: boolean }) => request<Person>('PATCH', person(userId), input),
    deactivatePerson: (userId: string) => request<Person>('POST', `${person(userId)}/deactivate`),
    reactivatePerson: (userId: string) => request<Person>('POST', `${person(userId)}/reactivate`),
    unlinkPersonSso: (userId: string) => request<Person>('DELETE', `${person(userId)}/sso`),
    listInvitations: () => get<Invitations>('/api/v1/admin/invitations'),
    createInvitation: (input: PersonInput) => request<Invitation>('POST', '/api/v1/admin/invitations', input),
    withdrawInvitation: (invitationId: string) => request<void>('DELETE', invitation(invitationId)),
    resendInvitation: (invitationId: string) => request<Invitation>('POST', `${invitation(invitationId)}/resend`),
    assignInvitation: (invitationId: string, workspaceId: string, input: PersonAssignment) => request<Invitation>('PUT', `${invitation(invitationId)}/workspaces/${encodeURIComponent(workspaceId)}`, input),
    unassignInvitation: (invitationId: string, workspaceId: string) => request<Invitation>('DELETE', `${invitation(invitationId)}/workspaces/${encodeURIComponent(workspaceId)}`),
    acceptInvitation: (token: string, password: string) => request<{ email: string }>('POST', '/api/v1/invitations/accept', { token, password }),
    assignPerson: (userId: string, workspaceId: string, input: PersonAssignment) => request<Person>('PUT', `${person(userId)}/workspaces/${encodeURIComponent(workspaceId)}`, input),
    unassignPerson: (userId: string, workspaceId: string) => request<Person>('DELETE', `${person(userId)}/workspaces/${encodeURIComponent(workspaceId)}`),
    listAdminWorkspaces: (input: { cursor?: string; limit?: number } = {}) => get<AdminWorkspaces>(`/api/v1/admin/workspaces${query(input)}`),
    createWorkspace: (name: string) => request<CreatedWorkspace>('POST', '/api/v1/admin/workspaces', { name }),
    updateWorkspace: (workspaceId: string, input: { name: string }) => request<Workspace>('PATCH', adminWorkspace(workspaceId), input),
    listAdminWebsites: (workspaceId: string) => get<{ data: Website[]; widgetCredit?: WidgetCredit }>(`${adminWorkspace(workspaceId)}/websites`),
    createWebsite: (workspaceId: string, input: WebsiteInput) => request<Website>('POST', `${adminWorkspace(workspaceId)}/websites`, input),
    updateWebsite: (workspaceId: string, websiteId: string, input: WebsiteUpdate) => request<Website>('PATCH', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}`, input),
    /** Null when the website has no WhatsApp number (ADR-0026). */
    getWhatsApp: async (workspaceId: string, websiteId: string) => {
      try {
        return await get<WhatsAppConnection>(`${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/whatsapp`);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    saveWhatsApp: (workspaceId: string, websiteId: string, input: WhatsAppInput) => request<WhatsAppConnection>('PUT', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/whatsapp`, input),
    deleteWhatsApp: (workspaceId: string, websiteId: string) => request<void>('DELETE', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/whatsapp`),
    /** Null when the website has no Facebook Page (ADR-0027). */
    getMessenger: async (workspaceId: string, websiteId: string) => {
      try {
        return await get<MessengerConnection>(`${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/messenger`);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    saveMessenger: (workspaceId: string, websiteId: string, input: MessengerInput) => request<MessengerConnection>('PUT', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/messenger`, input),
    deleteMessenger: (workspaceId: string, websiteId: string) => request<void>('DELETE', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/messenger`),
    /** Null when the website has no Telegram bot (ADR-0036). */
    getTelegram: async (workspaceId: string, websiteId: string) => {
      try {
        return await get<TelegramConnection>(`${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/telegram`);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    saveTelegram: (workspaceId: string, websiteId: string, input: TelegramInput) => request<TelegramConnection>('PUT', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/telegram`, input),
    deleteTelegram: (workspaceId: string, websiteId: string) => request<void>('DELETE', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/telegram`),
    /** Null when the website has no address for forwarded email (ADR-0030). */
    getEmailChannel: async (workspaceId: string, websiteId: string) => {
      try {
        return await get<EmailChannel>(`${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/email`);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    saveEmailChannel: (workspaceId: string, websiteId: string, input: EmailChannelInput) => request<EmailChannel>('PUT', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/email`, input),
    newEmailChannelAddress: (workspaceId: string, websiteId: string) => request<EmailChannel>('POST', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/email/new-address`),
    deleteEmailChannel: (workspaceId: string, websiteId: string) => request<void>('DELETE', `${adminWorkspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/email`),
    getRelayStatus: () => get<RelayStatus>('/api/v1/admin/push'),
    getSoftwareUpdate: () => get<SoftwareUpdate>('/api/v1/admin/software-update'),
    disconnectRelay: () => request<RelayStatus>('POST', '/api/v1/admin/push/disconnect'),
    reconnectRelay: () => request<RelayStatus>('POST', '/api/v1/admin/push/reconnect'),
    listFailedJobs: (input: { cursor?: string | undefined; limit?: number } = {}) => get<FailedJobPage>(`/api/v1/admin/failed-jobs${query(input)}`),
    replayFailedJob: (id: string) => request<FailedJob>('POST', `/api/v1/admin/failed-jobs/${encodeURIComponent(id)}/replay`),
    listAuditLog: (input: { cursor?: string | undefined; limit?: number; workspaceId?: string | undefined } = {}) => get<AuditLogPage>(`/api/v1/admin/audit-log${query(input)}`),
    getRetention: (workspaceId: string) => get<Retention>(`/api/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/retention`),
    setRetention: (workspaceId: string, retentionDays: number | null, storageDays?: number | null) =>
      request<Retention>('PUT', `/api/v1/admin/workspaces/${encodeURIComponent(workspaceId)}/retention`, { retentionDays, ...(storageDays === undefined ? {} : { storageDays }) }),
    dismissFailedJob: (id: string) => request<void>('DELETE', `/api/v1/admin/failed-jobs/${encodeURIComponent(id)}`),
    listWebsites: (workspaceId: string) => get<{ data: Website[]; widgetCredit?: WidgetCredit }>(`${workspace(workspaceId)}/websites`),

    /** `spam` lists only email conversations in Spam (ADR-0030), whatever the status and assignee. */
    /** `sort: 'due'` and `overdue` order by response-time clocks (ADR-0041). */
    listConversations: (
      workspaceId: string,
      input: { status: Conversation['status']; assignee?: string | undefined; team?: string | undefined; website?: string | undefined; q?: string | undefined; spam?: boolean | undefined; cursor?: string | undefined; sort?: 'recent' | 'due' | undefined; overdue?: boolean | undefined },
    ) => get<ConversationPage>(`${workspace(workspaceId)}/conversations${query({ ...input, spam: input.spam ? 'true' : undefined, overdue: input.overdue ? 'true' : undefined, limit: 50 })}`),
    getAnalytics: (workspaceId: string, input: { days: number; utcOffsetMinutes: number; team?: string | undefined }) => get<Analytics>(`${workspace(workspaceId)}/analytics${query(input)}`),
    listSiteVisitors: (workspaceId: string) => get<SiteVisitorList>(`${workspace(workspaceId)}/site-visitors`),
    /** Shown in the visitor's widget; stored only if they answer (ADR-0032 part 3). */
    writeToSiteVisitor: (workspaceId: string, websiteId: string, tabId: string, content: string) =>
      request<SiteVisitorWritten>('POST', `${workspace(workspaceId)}/site-visitors/${encodeURIComponent(websiteId)}/${encodeURIComponent(tabId)}/messages`, { content }),
    /** The caller's keys, or with everyone, the workspace's for a supervisor (ADR-0033). */
    listApiKeys: (workspaceId: string, everyone = false) => get<ApiKeyList>(`${workspace(workspaceId)}/api-keys${everyone ? '?everyone=true' : ''}`),
    /** The response holds the key, once. */
    createApiKey: (workspaceId: string, input: ApiKeyInput) => request<NewApiKey>('POST', `${workspace(workspaceId)}/api-keys`, input),
    revokeApiKey: (workspaceId: string, apiKeyId: string) => request<void>('DELETE', `${workspace(workspaceId)}/api-keys/${encodeURIComponent(apiKeyId)}`),
    /** For the consent page an AI tool opens (ADR-0047): who asks, then allowing it. */
    describeAuthorization: (request: AuthorizationInput['request']) => get<Json200<typeof describeAuthorizationRoute>>(`/api/v1/oauth/authorization?${new URLSearchParams(Object.entries(request).filter((entry): entry is [string, string] => entry[1] !== undefined))}`),
    approveAuthorization: (workspaceId: string, input: AuthorizationInput) => request<Json200<typeof approveAuthorizationRoute>>('POST', `${workspace(workspaceId)}/oauth-approvals`, input),
    /** Webhook endpoints (ADR-0033), for supervisors. */
    getSlack: (workspaceId: string) => get<SlackState>(`${workspace(workspaceId)}/slack`),
    startSlackConnect: (workspaceId: string) => request<Json200<typeof startSlackConnectRoute>>('POST', `${workspace(workspaceId)}/slack/connect`),
    listSlackChannels: (workspaceId: string) => get<Json200<typeof listSlackChannelsRoute>>(`${workspace(workspaceId)}/slack/channels`),
    setSlackChannel: (workspaceId: string, websiteId: string, channelId: string | null) => request<SlackState>('PUT', `${workspace(workspaceId)}/slack/websites/${encodeURIComponent(websiteId)}`, { channelId }),
    disconnectSlack: (workspaceId: string) => request<void>('DELETE', `${workspace(workspaceId)}/slack`),
    listWebhooks: (workspaceId: string) => get<WebhookList>(`${workspace(workspaceId)}/webhooks`),
    createWebhook: (workspaceId: string, input: WebhookInput) => request<NewWebhook>('POST', `${workspace(workspaceId)}/webhooks`, input),
    updateWebhook: (workspaceId: string, webhookId: string, input: WebhookUpdate) => request<Webhook>('PUT', `${workspace(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}`, input),
    deleteWebhook: (workspaceId: string, webhookId: string) => request<void>('DELETE', `${workspace(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}`),
    rollWebhookSecret: (workspaceId: string, webhookId: string) => request<WebhookSecret>('POST', `${workspace(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/secret`),
    pingWebhook: (workspaceId: string, webhookId: string) => request<void>('POST', `${workspace(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/ping`),
    listWebhookAttempts: (workspaceId: string, webhookId: string) => get<{ data: WebhookAttempt[] }>(`${workspace(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/attempts`),
    resendWebhookAttempt: (workspaceId: string, webhookId: string, attemptId: string) =>
      request<void>('POST', `${workspace(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/attempts/${encodeURIComponent(attemptId)}/resend`),
    listContacts: (workspaceId: string, input: { q?: string | undefined; cursor?: string | undefined; limit?: number | undefined } = {}) =>
      get<ContactPage>(`${workspace(workspaceId)}/contacts${query({ limit: 50, ...input })}`),
    getConversation: (workspaceId: string, id: string) => get<Conversation>(conversation(workspaceId, id)),
    updateConversation: (workspaceId: string, id: string, input: ConversationUpdate) => request<Conversation>('PATCH', conversation(workspaceId, id), input),
    listMessages: (workspaceId: string, id: string, input: { afterSeq?: number | undefined; beforeSeq?: number | undefined } = {}) =>
      get<{ data: Message[] }>(`${conversation(workspaceId, id)}/messages${query({ ...input, limit: 50 })}`),
    /** The file's own type decides whether it is allowed. A browser reports none for some files, which are refused. */
    uploadAttachment: async (workspaceId: string, id: string, file: File): Promise<Attachment> =>
      (await (await checked('POST', `${conversation(workspaceId, id)}/attachments?filename=${encodeURIComponent(file.name)}`, undefined, { data: file, type: file.type || 'application/octet-stream' })).json()) as Attachment,
    /** For React Native, where a picked file is bytes and not a File. The same rules apply on the server. */
    uploadAttachmentBytes: async (workspaceId: string, id: string, file: { filename: string; contentType: string; data: Uint8Array<ArrayBuffer> }): Promise<Attachment> =>
      (await (await checked('POST', `${conversation(workspaceId, id)}/attachments?filename=${encodeURIComponent(file.filename)}`, undefined, { data: file.data, type: file.contentType })).json()) as Attachment,
    /** `url` is the path from an attachment. It needs the token, so a file is fetched, not linked. */
    downloadAttachment: async (url: string): Promise<Blob> => (await checked('GET', url)).blob(),
    downloadAttachmentBytes: async (url: string): Promise<ArrayBuffer> => (await checked('GET', url)).arrayBuffer(),
    sendMessage: (workspaceId: string, id: string, input: MessageInput) => request<Message>('POST', `${conversation(workspaceId, id)}/messages`, input),
    /** Sends a failed WhatsApp reply again (ADR-0026). */
    sendWhatsAppTemplate: (workspaceId: string, id: string, body: { clientMessageId: string; templateId: string; header?: Record<string, string>; body?: Record<string, string> }) => request<Message>('POST', `${conversation(workspaceId, id)}/whatsapp/template`, body),
    startWhatsAppTemplate: (workspaceId: string, contactId: string, body: { clientMessageId: string; templateId: string; header?: Record<string, string>; body?: Record<string, string> }) =>
      request<Message>('POST', `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/contacts/${encodeURIComponent(contactId)}/whatsapp/template`, body),
    listWhatsAppTemplates: (workspaceId: string, websiteId: string, refresh = false) => get<WhatsAppTemplates>(`${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/whatsapp/templates${refresh ? '?refresh=true' : ''}`),
    retryWhatsAppMessage: (workspaceId: string, id: string, messageId: string) => request<Message>('POST', `${conversation(workspaceId, id)}/messages/${encodeURIComponent(messageId)}/whatsapp-retry`),
    retryMessengerMessage: (workspaceId: string, id: string, messageId: string) => request<Message>('POST', `${conversation(workspaceId, id)}/messages/${encodeURIComponent(messageId)}/messenger-retry`),
    retryTelegramMessage: (workspaceId: string, id: string, messageId: string) => request<Message>('POST', `${conversation(workspaceId, id)}/messages/${encodeURIComponent(messageId)}/telegram-retry`),
    retryEmailMessage: (workspaceId: string, id: string, messageId: string) => request<Message>('POST', `${conversation(workspaceId, id)}/messages/${encodeURIComponent(messageId)}/email-retry`),
    markConversationRead: (workspaceId: string, id: string, seq: number) => request<void>('POST', `${conversation(workspaceId, id)}/read`, { deliveredSeq: seq, readSeq: seq }),
    getContact: (workspaceId: string, id: string) => get<Contact>(`${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}`),
    listContactConversations: (workspaceId: string, id: string) => get<{ data: ContactConversation[] }>(`${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}/conversations`),
    updateContact: (workspaceId: string, id: string, input: ContactUpdate) => request<Contact>('PATCH', `${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}`, input),
    /** Drops their new messages, without telling them (ADR-0045). */
    blockContact: (workspaceId: string, id: string, blocked: boolean) => request<Contact>('PUT', `${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}/block`, { blocked }),
    exportContact: (workspaceId: string, id: string, includeNotes = false) => get<ContactExport>(`${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}/export${includeNotes ? '?include=notes' : ''}`),
    eraseContact: (workspaceId: string, id: string) => request<void>('DELETE', `${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}`),
    /** Merges `duplicateId` into `id`, which is kept (ADR-0037). Supervisors only. */
    mergeContact: (workspaceId: string, id: string, duplicateId: string) => request<ContactMerge>('POST', `${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}/merge`, { contactId: duplicateId }),
    listContactDuplicates: (workspaceId: string) => request<{ data: ContactDuplicate[] }>('GET', `${workspace(workspaceId)}/contact-duplicates`),
    markContactsNotDuplicate: (workspaceId: string, id: string, otherId: string) => request<void>('POST', `${workspace(workspaceId)}/contacts/${encodeURIComponent(id)}/not-duplicate`, { contactId: otherId }),
    listTags: (workspaceId: string) => get<{ data: Tag[] }>(`${workspace(workspaceId)}/tags`),
    createTag: (workspaceId: string, name: string) => request<Tag>('POST', `${workspace(workspaceId)}/tags`, { name }),
    setConversationTags: (workspaceId: string, id: string, tagIds: string[]) => request<void>('PUT', `${conversation(workspaceId, id)}/tags`, { tagIds }),
    createPushGrant: (workspaceId: string) => request<PushGrant>('POST', `${workspace(workspaceId)}/push/grants`),
    listPushSubscriptions: (workspaceId: string) => get<{ data: PushSubscription[] }>(`${workspace(workspaceId)}/push/subscriptions`),
    recordPushSubscription: (workspaceId: string, input: PushSubscriptionInput) => request<PushSubscription>('POST', `${workspace(workspaceId)}/push/subscriptions`, input),
    removePushSubscription: (workspaceId: string, id: string) => request<void>('DELETE', `${workspace(workspaceId)}/push/subscriptions/${encodeURIComponent(id)}`),
    getNotificationPreferences: (workspaceId: string) => get<NotificationPreferences>(`${workspace(workspaceId)}/notification-preferences`),
    setNotificationPreferences: (workspaceId: string, input: NotificationPreferences) => request<void>('PUT', `${workspace(workspaceId)}/notification-preferences`, input),
    listEmailSuppressions: (workspaceId: string, cursor?: string) => get<EmailSuppressionPage>(`${workspace(workspaceId)}/email-suppressions?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
    addEmailSuppression: (workspaceId: string, email: string) => request<void>('POST', `${workspace(workspaceId)}/email-suppressions`, { email }),
    removeEmailSuppression: (workspaceId: string, email: string) => request<void>('POST', `${workspace(workspaceId)}/email-suppressions/remove`, { email }),
    listSavedReplies: (workspaceId: string) => get<{ data: SavedReply[] }>(`${workspace(workspaceId)}/saved-replies`),
    createSavedReply: (workspaceId: string, input: { title: string; content: string }) => request<SavedReply>('POST', `${workspace(workspaceId)}/saved-replies`, input),
    updateSavedReply: (workspaceId: string, savedReplyId: string, change: { title?: string; content?: string }) => request<SavedReply>('PATCH', `${workspace(workspaceId)}/saved-replies/${savedReplyId}`, change),
    deleteSavedReply: (workspaceId: string, savedReplyId: string) => request<void>('DELETE', `${workspace(workspaceId)}/saved-replies/${savedReplyId}`),
    listTeams: (workspaceId: string) => get<{ data: Team[] }>(`${workspace(workspaceId)}/teams`),
    createTeam: (workspaceId: string, input: { name: string; memberIds?: string[] }) => request<Team>('POST', `${workspace(workspaceId)}/teams`, input),
    updateTeam: (workspaceId: string, teamId: string, change: { name?: string; memberIds?: string[] }) => request<Team>('PATCH', `${workspace(workspaceId)}/teams/${encodeURIComponent(teamId)}`, change),
    deleteTeam: (workspaceId: string, teamId: string) => request<void>('DELETE', `${workspace(workspaceId)}/teams/${encodeURIComponent(teamId)}`),
    listRoutingRules: (workspaceId: string) => get<{ data: RoutingRule[] }>(`${workspace(workspaceId)}/routing-rules`),
    replaceRoutingRules: (workspaceId: string, rules: RoutingRuleInput[]) => request<{ data: RoutingRule[] }>('PUT', `${workspace(workspaceId)}/routing-rules`, { rules }),
    listAutomationRules: (workspaceId: string) => get<{ data: AutomationRule[]; limit: number }>(`${workspace(workspaceId)}/automation-rules`),
    createAutomationRule: (workspaceId: string, input: AutomationRuleInput) => request<AutomationRule>('POST', `${workspace(workspaceId)}/automation-rules`, input),
    updateAutomationRule: (workspaceId: string, ruleId: string, change: Partial<AutomationRuleInput>) => request<AutomationRule>('PATCH', `${workspace(workspaceId)}/automation-rules/${encodeURIComponent(ruleId)}`, change),
    deleteAutomationRule: (workspaceId: string, ruleId: string) => request<void>('DELETE', `${workspace(workspaceId)}/automation-rules/${encodeURIComponent(ruleId)}`),
    reorderAutomationRules: (workspaceId: string, ruleIds: string[]) => request<{ data: AutomationRule[]; limit: number }>('PUT', `${workspace(workspaceId)}/automation-rules/order`, { ruleIds }),
    listResponseTargets: (workspaceId: string) => get<{ data: ResponseTarget[]; limit: number }>(`${workspace(workspaceId)}/response-targets`),
    createResponseTarget: (workspaceId: string, input: ResponseTargetInput) => request<ResponseTarget>('POST', `${workspace(workspaceId)}/response-targets`, input),
    updateResponseTarget: (workspaceId: string, targetId: string, change: Partial<ResponseTargetInput>) => request<ResponseTarget>('PATCH', `${workspace(workspaceId)}/response-targets/${encodeURIComponent(targetId)}`, change),
    deleteResponseTarget: (workspaceId: string, targetId: string) => request<void>('DELETE', `${workspace(workspaceId)}/response-targets/${encodeURIComponent(targetId)}`),
    reorderResponseTargets: (workspaceId: string, targetIds: string[]) => request<{ data: ResponseTarget[]; limit: number }>('PUT', `${workspace(workspaceId)}/response-targets/order`, { targetIds }),
    listFlows: (workspaceId: string) => get<{ data: Flow[]; limit: number }>(`${workspace(workspaceId)}/flows`),
    createFlow: (workspaceId: string, input: FlowInput) => request<Flow>('POST', `${workspace(workspaceId)}/flows`, input),
    updateFlow: (workspaceId: string, flowId: string, change: Partial<FlowInput>) => request<Flow>('PATCH', `${workspace(workspaceId)}/flows/${encodeURIComponent(flowId)}`, change),
    deleteFlow: (workspaceId: string, flowId: string) => request<void>('DELETE', `${workspace(workspaceId)}/flows/${encodeURIComponent(flowId)}`),
    listFlowRuns: (workspaceId: string, flowId: string) => get<{ data: FlowRun[] }>(`${workspace(workspaceId)}/flows/${encodeURIComponent(flowId)}/runs`),
    getFlowStats: (workspaceId: string, flowId: string, days: '7' | '30' | '90') => get<FlowStats>(`${workspace(workspaceId)}/flows/${encodeURIComponent(flowId)}/stats?days=${days}`),
    listAutomationRuns: (workspaceId: string, ruleId: string) => get<{ data: AutomationRun[] }>(`${workspace(workspaceId)}/automation-rules/${encodeURIComponent(ruleId)}/runs`),
    listConversationEvents: (workspaceId: string, conversationId: string) => get<{ data: ConversationEvent[] }>(`${workspace(workspaceId)}/conversations/${encodeURIComponent(conversationId)}/events`),
    getReplyEmailSettings: (workspaceId: string) => get<ReplyEmailSettings>(`${workspace(workspaceId)}/reply-emails`),
    updateReplyEmailSettings: (workspaceId: string, input: { enabled: boolean; waitMinutes: number }) => request<ReplyEmailSettings>('PUT', `${workspace(workspaceId)}/reply-emails`, input),
    listFollowUpRules: (workspaceId: string) => get<{ data: FollowUpRule[] }>(`${workspace(workspaceId)}/follow-up-rules`),
    createFollowUpRule: (workspaceId: string, input: { name: string; inactiveMinutes: number }) => request<FollowUpRule>('POST', `${workspace(workspaceId)}/follow-up-rules`, input),
    updateFollowUpRule: (workspaceId: string, ruleId: string, change: { name?: string; enabled?: boolean; inactiveMinutes?: number }) => request<FollowUpRule>('PATCH', `${workspace(workspaceId)}/follow-up-rules/${encodeURIComponent(ruleId)}`, change),
    deleteFollowUpRule: (workspaceId: string, ruleId: string) => request<void>('DELETE', `${workspace(workspaceId)}/follow-up-rules/${encodeURIComponent(ruleId)}`),
    moveFollowUpRule: (workspaceId: string, ruleId: string) => request<AutomationRule>('POST', `${workspace(workspaceId)}/follow-up-rules/${encodeURIComponent(ruleId)}/move`),
    getTranslationSettings: (workspaceId: string) => get<TranslationSettings>(`${workspace(workspaceId)}/translation`),
    updateTranslationSettings: (workspaceId: string, input: { enabled: boolean; model: string }) => request<TranslationSettings>('PUT', `${workspace(workspaceId)}/translation`, input),
    translateMessage: (workspaceId: string, conversationId: string, messageId: string, language?: string) =>
      request<MessageTranslation>('POST', `${conversation(workspaceId, conversationId)}/messages/${encodeURIComponent(messageId)}/translation`, language ? { language } : {}),
    /** Improve with AI (ADR-0043): a suggestion for the caller's own draft. */
    rewriteReply: (workspaceId: string, content: string, style: RewriteStyle) => request<Json200<typeof rewriteReplyRoute>>('POST', `${workspace(workspaceId)}/rewrite`, { content, style }),
    getAssistant: (workspaceId: string, websiteId: string) => get<Assistant>(`${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/assistant`),
    saveAssistantSettings: (workspaceId: string, websiteId: string, input: { name: string; model: string | null; enabled?: boolean; learn?: boolean; instructions?: string | null; handoverMessage?: string | null }) =>
      request<NonNullable<Assistant['settings']>>('PUT', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/assistant/settings`, input),
    addAssistantSource: (workspaceId: string, websiteId: string, input: AssistantSourceInput) => request<AssistantSource>('POST', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/assistant/sources`, input),
    updateAssistantSource: (workspaceId: string, sourceId: string, change: { title?: string; content?: string } = {}) =>
      request<AssistantSource>('PATCH', `${workspace(workspaceId)}/assistant/sources/${encodeURIComponent(sourceId)}`, change),
    deleteAssistantSource: (workspaceId: string, sourceId: string) => request<void>('DELETE', `${workspace(workspaceId)}/assistant/sources/${encodeURIComponent(sourceId)}`),
    testAssistant: (workspaceId: string, websiteId: string, question: string, history: { role: 'visitor' | 'assistant'; content: string }[] = []) =>
      request<AssistantAnswer>('POST', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/assistant/test`, history.length > 0 ? { question, history } : { question }),
    listLearnedAnswers: (workspaceId: string, websiteId: string, status: LearnedAnswer['status']) =>
      get<{ data: LearnedAnswer[] }>(`${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/assistant/learned?status=${status}`),
    decideLearnedAnswer: (workspaceId: string, learnedId: string, input: { status: 'approved' | 'rejected'; question?: string; answer?: string }) =>
      request<LearnedAnswer>('PATCH', `${workspace(workspaceId)}/assistant/learned/${encodeURIComponent(learnedId)}`, input),
    deleteLearnedAnswer: (workspaceId: string, learnedId: string) => request<void>('DELETE', `${workspace(workspaceId)}/assistant/learned/${encodeURIComponent(learnedId)}`),
    listUnansweredQuestions: (workspaceId: string, websiteId: string) => get<{ data: UnansweredQuestion[] }>(`${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/assistant/unanswered`),
    answerUnansweredQuestion: (workspaceId: string, questionId: string, input: { question: string; answer: string }) =>
      request<LearnedAnswer>('POST', `${workspace(workspaceId)}/assistant/unanswered/${encodeURIComponent(questionId)}/answer`, input),
    dismissUnansweredQuestion: (workspaceId: string, questionId: string) => request<void>('DELETE', `${workspace(workspaceId)}/assistant/unanswered/${encodeURIComponent(questionId)}`),
    setLearnedAutoApprove: (workspaceId: string, autoApprove: boolean) => request<{ autoApprove: boolean }>('PUT', `${workspace(workspaceId)}/assistant/learning`, { autoApprove }),
    getHelpCentre: (workspaceId: string, websiteId: string) => get<HelpCentre>(`${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/help`),
    saveHelpSettings: (workspaceId: string, websiteId: string, input: { slug: string | null; noindex?: boolean }) =>
      request<{ slug: string | null; noindex: boolean }>('PUT', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/help/settings`, input),
    createHelpCollection: (workspaceId: string, websiteId: string, input: { language: string; name: string }) =>
      request<HelpCollection>('POST', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/help/collections`, input),
    updateHelpCollection: (workspaceId: string, collectionId: string, change: { name?: string; slug?: string; position?: number }) =>
      request<HelpCollection>('PATCH', `${workspace(workspaceId)}/help/collections/${encodeURIComponent(collectionId)}`, change),
    deleteHelpCollection: (workspaceId: string, collectionId: string) => request<void>('DELETE', `${workspace(workspaceId)}/help/collections/${encodeURIComponent(collectionId)}`),
    getHelpArticle: (workspaceId: string, articleId: string) => get<HelpArticle>(`${workspace(workspaceId)}/help/articles/${encodeURIComponent(articleId)}`),
    createHelpArticle: (workspaceId: string, websiteId: string, input: HelpArticleInput) =>
      request<HelpArticle>('POST', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/help/articles`, input),
    updateHelpArticle: (workspaceId: string, articleId: string, change: HelpArticleUpdate) => request<HelpArticle>('PATCH', `${workspace(workspaceId)}/help/articles/${encodeURIComponent(articleId)}`, change),
    setHelpArticleStatus: (workspaceId: string, articleId: string, status: 'draft' | 'published') =>
      request<HelpArticle>('PUT', `${workspace(workspaceId)}/help/articles/${encodeURIComponent(articleId)}/status`, { status }),
    deleteHelpArticle: (workspaceId: string, articleId: string) => request<void>('DELETE', `${workspace(workspaceId)}/help/articles/${encodeURIComponent(articleId)}`),
    uploadHelpAsset: async (workspaceId: string, websiteId: string, file: File): Promise<HelpAsset> =>
      (await (
        await checked('POST', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/help/assets?filename=${encodeURIComponent(file.name)}`, undefined, {
          data: file,
          type: file.type || 'application/octet-stream',
        })
      ).json()) as HelpAsset,
    deleteHelpAsset: (workspaceId: string, assetId: string) => request<void>('DELETE', `${workspace(workspaceId)}/help/assets/${encodeURIComponent(assetId)}`),
    createHelpDraftRun: (workspaceId: string, websiteId: string, input: HelpDraftInput) =>
      request<HelpDraftRun>('POST', `${workspace(workspaceId)}/websites/${encodeURIComponent(websiteId)}/help/drafts`, input),
    uploadHelpDraftFile: async (workspaceId: string, runId: string, file: File): Promise<HelpDraftRun> =>
      (await (
        await checked('POST', `${workspace(workspaceId)}/help/drafts/${encodeURIComponent(runId)}/files?filename=${encodeURIComponent(file.name)}`, undefined, {
          data: file,
          type: file.type || 'application/octet-stream',
        })
      ).json()) as HelpDraftRun,
    startHelpDraftRun: (workspaceId: string, runId: string) => request<HelpDraftRun>('POST', `${workspace(workspaceId)}/help/drafts/${encodeURIComponent(runId)}/start`),
    createRealtimeTicket: (workspaceId: string) => request<RealtimeTicket>('POST', `${workspace(workspaceId)}/realtime/tickets`),
  };
}

export type ApiClient = ReturnType<typeof createClient>;
