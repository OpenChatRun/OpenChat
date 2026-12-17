/**
 * The abuse limits an operator can change for a whole installation. They apply to every website. Workspaces cannot
 * change them, because a full database stops every tenant on it. See docs/operations/abuse-limits.md.
 */
export const ABUSE_LIMITS = {
  /** Visitor messages one website can receive in a day. Agents are never counted. */
  messagesPerWebsitePerDay: { variable: 'LIMIT_MESSAGES_PER_WEBSITE_PER_DAY', flag: 'messages-per-website-per-day', default: 20_000, min: 1, max: 10_000_000 },
  /** Visitor messages from one address in a minute. Well above one person, because many people can share an address. */
  messagesPerIpPerMinute: { variable: 'LIMIT_MESSAGES_PER_IP_PER_MINUTE', flag: 'messages-per-ip-per-minute', default: 60, min: 1, max: 100_000 },
  /** The longest visitor message. The ceiling is the longest message the API accepts from anyone. */
  messageMaxChars: { variable: 'LIMIT_MESSAGE_MAX_CHARS', flag: 'message-max-chars', default: 4_000, min: 1, max: 16_000 },
  /** How much of an IPv6 address counts as one address, because one connection usually holds a whole /64. */
  ipv6Prefix: { variable: 'LIMIT_IPV6_PREFIX', flag: 'ipv6-prefix', default: 64, min: 32, max: 128 },
  /** Questions the AI assistant answers for one workspace in a day (UTC), test questions included. See ADR-0022. */
  assistantAnswersPerWorkspacePerDay: { variable: 'LIMIT_ASSISTANT_ANSWERS_PER_WORKSPACE_PER_DAY', flag: 'assistant-answers-per-workspace-per-day', default: 500, min: 1, max: 1_000_000 },
  /** Pages the assistant reads from one website address given as a source. */
  assistantPagesPerSource: { variable: 'LIMIT_ASSISTANT_PAGES_PER_SOURCE', flag: 'assistant-pages-per-source', default: 50, min: 1, max: 500 },
  /** Draft with AI runs one workspace can start in a day (UTC), across its websites. See ADR-0023. */
  helpDraftRunsPerWorkspacePerDay: { variable: 'LIMIT_HELP_DRAFT_RUNS_PER_WORKSPACE_PER_DAY', flag: 'help-draft-runs-per-workspace-per-day', default: 5, min: 1, max: 1_000 },
  /** Tabs one address can put on a website's Visitors page in a minute: one each page view (ADR-0032 part 2). */
  siteVisitorsPerIpPerMinute: { variable: 'LIMIT_SITE_VISITORS_PER_IP_PER_MINUTE', flag: 'site-visitors-per-ip-per-minute', default: 120, min: 1, max: 100_000 },
  /** WhatsApp message templates members of one workspace can send in a day (ADR-0034). Meta charges for each. */
  whatsappTemplatesPerWorkspacePerDay: { variable: 'LIMIT_WHATSAPP_TEMPLATES_PER_WORKSPACE_PER_DAY', flag: 'whatsapp-templates-per-workspace-per-day', default: 500, min: 1, max: 100_000 },
  /** Characters one workspace can have translated in a day (UTC), counted per language translated into. See ADR-0024. */
  translationCharsPerWorkspacePerDay: { variable: 'LIMIT_TRANSLATION_CHARS_PER_WORKSPACE_PER_DAY', flag: 'translation-chars-per-workspace-per-day', default: 200_000, min: 1, max: 100_000_000 },
  /**
   * One widget visitor's share of the assistant and of automatic translation in a day, and one address's, so that a
   * visitor cannot use up the workspace's day. Counted as messages are sent; past a share, the message still reaches
   * the team, but the assistant hands it over and it is not translated by itself.
   */
  assistantMessagesPerVisitorPerDay: { variable: 'LIMIT_ASSISTANT_MESSAGES_PER_VISITOR_PER_DAY', flag: 'assistant-messages-per-visitor-per-day', default: 20, min: 1, max: 1_000_000 },
  assistantMessagesPerIpPerDay: { variable: 'LIMIT_ASSISTANT_MESSAGES_PER_IP_PER_DAY', flag: 'assistant-messages-per-ip-per-day', default: 50, min: 1, max: 1_000_000 },
  translationCharsPerVisitorPerDay: { variable: 'LIMIT_TRANSLATION_CHARS_PER_VISITOR_PER_DAY', flag: 'translation-chars-per-visitor-per-day', default: 20_000, min: 1, max: 100_000_000 },
  translationCharsPerIpPerDay: { variable: 'LIMIT_TRANSLATION_CHARS_PER_IP_PER_DAY', flag: 'translation-chars-per-ip-per-day', default: 50_000, min: 1, max: 100_000_000 },
} as const;

export type AbuseLimitName = keyof typeof ABUSE_LIMITS;
export type AbuseLimits = Record<AbuseLimitName, number>;
const NAMES = Object.keys(ABUSE_LIMITS) as AbuseLimitName[];

/** The whole number the setting means, or null if it is not one that this setting can take. */
export function parseAbuseLimit(name: AbuseLimitName, value: unknown): number | null {
  const { min, max } = ABUSE_LIMITS[name];
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const number = typeof value === 'number' ? value : /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

/** Anything unset or unusable takes its default, so that a bad value cannot turn a limit off. `oc deploy` refuses one. */
export function readAbuseLimits(variables: object): AbuseLimits {
  const source = variables as Record<string, unknown>;
  return Object.fromEntries(NAMES.map((name) => [name, parseAbuseLimit(name, source[ABUSE_LIMITS[name].variable]) ?? ABUSE_LIMITS[name].default])) as AbuseLimits;
}

export const DEFAULT_ABUSE_LIMITS: AbuseLimits = readAbuseLimits({});

/**
 * The assistant's embedding model and its output size. The Vectorize index is created for this size, by `oc deploy`,
 * so changing the model means a new index.
 */
export const ASSISTANT_EMBEDDING_MODEL = '@cf/baai/bge-m3';
export const ASSISTANT_EMBEDDING_DIMENSIONS = 1024;

/**
 * How long an agent's socket is authorised for, from the moment its ticket is issued. A ticket's `until` is that moment
 * plus this, which gives its issue time to the millisecond, where the JWT's `iat` has only whole seconds.
 */
export const AGENT_SOCKET_MS = 15 * 60 * 1000;

/**
 * A socket opened with an API key (ADR-0033) is authorised for this long, and renewed with a new ticket as any other
 * is. A revoked key gets no new ticket, so its sockets end within this time.
 */
export const API_KEY_SOCKET_MS = 2 * 60 * 1000;

/** When a realtime ticket was issued, in milliseconds. */
export const ticketIssuedAt = (claims: { kind: string; until: number; iat: number; key?: boolean }) =>
  claims.kind === 'agent' ? claims.until - (claims.key ? API_KEY_SOCKET_MS : AGENT_SOCKET_MS) : claims.iat * 1000;
