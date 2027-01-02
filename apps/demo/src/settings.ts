/** What the demo's other pages show (ADR-0052 step 2): invented, read only, and the same on every visit. */
import type {
  Analytics, ApiKeyList, Assistant, AssistantAnswer, AutomationRule, AutomationRun, EmailSuppressionPage, Flow, FlowRun, FlowStats, HelpArticle, HelpArticleSummary, HelpCentre,
  LearnedAnswer, ReplyEmailSettings, ResponseTarget, RoutingRule, SiteVisitorList, SlackState, UnansweredQuestion, WebhookAttempt, WebhookList,
} from '@openchat/api-client';
import type { Conversation } from '@openchat/api-client';

export interface Names {
  id: (prefix: string, number: number) => string;
  /** The time so many minutes before the demo was opened. */
  at: (ago: number) => string;
  member: (key: string) => string;
  memberName: (key: string) => string;
  team: (key: string) => string;
  tag: (name: string) => string;
  /** The shop, then the trade shop. */
  websites: string[];
  conversationOf: (name: string) => Conversation;
}

const HOUR = 60;
const DAY = 24 * HOUR;
/** On every prepared answer, because no model is called. */
const PREPARED = '(A prepared example: this demo runs no AI model.)';

/** Questions the assistant's test page has an answer for, by a word in them. */
const ANSWERS: { words: string[]; answer: string; source: string }[] = [
  { words: ['deliver', 'shipping', 'arrive', 'post'], answer: 'Orders leave our workshop within two working days, and delivery takes two to four days. It is free above 40.', source: 'Delivery and returns' },
  { words: ['return', 'refund', 'exchange', 'money back'], answer: 'You can return anything unused within 30 days. The refund goes to the card you paid with, within five working days of the parcel reaching us.', source: 'Delivery and returns' },
  { words: ['burn', 'wick', 'safe', 'tunnel', 'first time'], answer: 'For the first burn, let the whole top melt to the edge, about two to three hours. Never burn a candle for more than four hours at a time.', source: 'Burning a candle safely' },
];

const ARTICLES = [
  { slug: 'your-first-burn', title: 'Your first burn', summary: 'Two or three hours now give you an even candle for its whole life.', collection: 0, views: 412, helpful: 61, notHelpful: 4, paragraphs: ['A candle remembers its first burn. Let the whole top melt to the edge before you blow it out. For a small candle that takes about two hours, and for a large jar about three.', 'Trim the wick to half a centimetre before each burn, and keep the flame away from draughts.'] },
  { slug: 'tunnelling', title: 'My candle burns down the middle', summary: 'How to level out a tunnel with a piece of foil.', collection: 0, views: 268, helpful: 39, notHelpful: 6, paragraphs: ['This happens when the first burn was too short. Wrap foil round the rim, leave a gap in the middle, and burn the candle for two hours.', 'Do not leave it alone while the foil is on.'] },
  { slug: 'delivery-times', title: 'When will my order arrive?', summary: 'How long we need to pack, and how long the post needs.', collection: 1, views: 903, helpful: 120, notHelpful: 17, paragraphs: ['We pack every order by hand within two working days. After that the post needs two to four days.', 'The tracking link is in your dispatch email.'] },
  { slug: 'returns', title: 'Returning something', summary: 'Thirty days, unused, and how the refund reaches you.', collection: 1, views: 377, helpful: 44, notHelpful: 9, paragraphs: ['You can return anything unused within 30 days. Write to us in the chat and we send you a label.', 'Refunds go to the card you paid with, within five working days of the parcel reaching us.'] },
  { slug: 'refills', title: 'Refilling a glass jar', summary: 'How to clean a jar, and which refills fit.', collection: 0, draft: true, views: 0, helpful: 0, notHelpful: 0, paragraphs: ['Loosen what is left of the wax with hot water, lift out the wick, and wash the jar.', 'Refills for the large jar arrive this spring.'] },
];
const COLLECTIONS = [{ name: 'Candle care', slug: 'candle-care' }, { name: 'Orders and delivery', slug: 'orders-and-delivery' }];

export function createSettings({ id, at, member, memberName, team, tag, websites, conversationOf }: Names) {
  const [shop, trade] = websites as [string, string];
  const made = { createdAt: at(50 * DAY), updatedAt: at(12 * DAY) };
  const step = (number: number) => `step-${number}`;
  const choice = (number: number) => `choice-${number}`;

  const flows: Flow[] = [
    {
      id: id('flow', 1), name: 'Help me choose a scent', enabled: true, versionId: id('flowv', 1), ...made,
      steps: [
        { id: step(1), parent: null, type: 'message', content: 'Happy to help you find one!' },
        { id: step(2), parent: { stepId: step(1), branch: 'next' }, type: 'question', content: 'What is it for?', choices: [{ id: choice(1), label: 'A present' }, { id: choice(2), label: 'My home' }] },
        { id: step(3), parent: { stepId: step(2), branch: choice(1) }, type: 'do', actions: [{ type: 'add_tag', tagId: tag('Gift') }] },
        { id: step(4), parent: { stepId: step(3), branch: 'next' }, type: 'ask', content: 'Where shall we send our gift guide?', field: 'email' },
        { id: step(5), parent: { stepId: step(4), branch: 'next' }, type: 'handover', to: 'team' },
        { id: step(6), parent: { stepId: step(2), branch: choice(2) }, type: 'message', content: 'Linen is our lightest, and Cedar & Smoke our warmest.' },
        { id: step(7), parent: { stepId: step(6), branch: 'next' }, type: 'handover', to: 'assistant' },
      ],
    },
  ];
  const flowStats: FlowStats = {
    days: 30, started: 86, running: 2,
    outcomes: { team: 41, assistant: 32, resolved: 0, takenOver: 3, timedOut: 8, failed: 0 },
    steps: [
      { stepId: step(1), reached: 86, choices: [] },
      { stepId: step(2), reached: 86, choices: [{ choiceId: choice(1), chosen: 46 }, { choiceId: choice(2), chosen: 33 }] },
      { stepId: step(3), reached: 46, choices: [] },
      { stepId: step(4), reached: 46, choices: [] },
      { stepId: step(5), reached: 41, choices: [] },
      { stepId: step(6), reached: 33, choices: [] },
      { stepId: step(7), reached: 33, choices: [] },
    ],
  };
  const flowRuns: FlowRun[] = [
    { conversationId: conversationOf('Ruth Adler').id, state: 'handed_over', stepId: step(5), outcome: 'team', startedAt: at(75), endedAt: at(72) },
    { conversationId: conversationOf('Oliver Grant').id, state: 'handed_over', stepId: step(7), outcome: 'assistant', startedAt: at(2950), endedAt: at(2949) },
  ];

  const rule = (number: number, input: Pick<AutomationRule, 'name' | 'trigger' | 'conditions' | 'actions'> & Partial<AutomationRule>): AutomationRule => ({ id: id('rule', number), enabled: true, position: number, includeFirstMessage: true, afterMinutes: null, warningMinutes: null, ...made, ...input });
  const automationRules: AutomationRule[] = [
    rule(1, { name: 'Broken parcels go to Orders', trigger: 'customer_message', conditions: [{ type: 'message_contains', words: ['broken', 'crack', 'damaged'] }], actions: [{ type: 'set_team', teamId: team('orders') }, { type: 'add_tag', tagId: tag('Damaged') }] }),
    rule(2, { name: 'Trade shop to Trade customers', trigger: 'conversation_started', conditions: [{ type: 'website', websiteIds: [trade] }], actions: [{ type: 'set_team', teamId: team('trade') }, { type: 'assign', memberId: member('theo') }] }),
    rule(3, { name: 'Say when we are back', trigger: 'conversation_started', conditions: [{ type: 'opening_hours', inside: false }], actions: [{ type: 'send_message', content: 'Thanks for writing! The workshop is closed now. We answer from nine in the morning.' }] }),
    rule(4, { name: 'Close after three quiet days', trigger: 'waiting_for_customer', afterMinutes: 3 * DAY, conditions: [], actions: [{ type: 'set_status', status: 'resolved' }] }),
  ];
  const automationRuns: AutomationRun[] = [
    { conversationId: conversationOf('Jonas Weber').id, outcome: 'done', createdAt: at(9) },
    { conversationId: conversationOf('Peter Novak').id, outcome: 'done', createdAt: at(1290) },
  ];
  const routingRules: RoutingRule[] = [{ id: id('route', 1), websiteId: null, channel: 'instagram', language: null, teamId: team('products') }];
  const replyEmails: ReplyEmailSettings = { available: true, enabled: true, waitMinutes: 10 };
  const suppressions: EmailSuppressionPage = { data: [{ email: 'former-customer@lane.example', reason: 'unsubscribe', createdAt: Date.parse(at(20 * DAY)) }], nextCursor: null };
  const responseTarget: ResponseTarget = { id: id('target', 1), name: 'Answer within an hour', enabled: true, position: 1, conditions: [], firstReplyMinutes: HOUR, nextReplyMinutes: HOUR, resolutionMinutes: null, ...made };

  const sources: Assistant['sources'] = [
    { id: id('src', 1), kind: 'page', title: 'Delivery and returns', url: 'https://willowandwick.example/delivery', status: 'ready', errorCode: null, chunkCount: 14, pageCount: 3, indexedAt: at(2 * DAY), createdAt: at(60 * DAY), updatedAt: at(2 * DAY) },
    { id: id('src', 2), kind: 'text', title: 'Burning a candle safely', url: null, status: 'ready', errorCode: null, chunkCount: 5, pageCount: 1, indexedAt: at(9 * DAY), createdAt: at(40 * DAY), updatedAt: at(9 * DAY) },
  ];
  const unanswered: UnansweredQuestion[] = [{ id: id('q', 1), conversationId: conversationOf('Diego Morales').id, question: 'She has asthma though. Would you still say that?', reason: 'unsure', askedAt: at(40) }];
  const learned: LearnedAnswer[] = [
    { id: id('learn', 1), conversationId: conversationOf('Hannah Fischer').id, question: 'Can the glass jars be used again?', answer: 'Yes. Loosen the rest of the wax with hot water, remove the wick and wash the jar.', status: 'pending', inUse: false, decidedAt: null, createdAt: at(1690), updatedAt: at(1690) },
    { id: id('learn', 2), conversationId: conversationOf('Grace Mwangi').id, question: 'Do you deliver on Saturdays?', answer: 'Yes, if you order before noon on Thursday and choose Saturday at the checkout.', status: 'approved', inUse: true, decidedAt: at(7000), createdAt: at(7280), updatedAt: at(7000) },
  ];
  const published = ARTICLES.filter((article) => !article.draft).length;
  const assistant = (websiteId: string): Assistant => {
    const own = websiteId === shop;
    return {
      available: true,
      canReply: true,
      models: [{ id: 'demo', label: 'Prepared examples' }],
      defaultModel: 'demo',
      settings: { name: 'Wick', model: null, enabled: true, learn: true, instructions: 'Be warm and brief.', handoverMessage: null },
      sources,
      helpArticles: { published: own ? published : 0, inUse: own ? published : 0 },
      learning: { autoApprove: false, pending: own ? 1 : 0, approved: own ? 1 : 0, rejected: 0 },
      unanswered: own ? unanswered.length : 0,
      limits: { sourcesPerWebsite: 20, pagesPerSource: 50, textSourceChars: 20_000, turnsPerConversation: 20, instructionsChars: 1000, handoverMessageChars: 500 },
    };
  };
  function testAnswer(question: string): AssistantAnswer {
    const asked = question.toLowerCase();
    const found = ANSWERS.find(({ words }) => words.some((word) => asked.includes(word)));
    if (!found) return { outcome: 'no_sources', answer: null, model: 'demo', sources: [] };
    const source = sources.find((one) => one.title === found.source)!;
    return { outcome: 'answered', answer: `${found.answer}\n\n${PREPARED}`, model: 'demo', sources: [{ title: source.title, url: source.url, excerpt: found.answer, score: 0.82 }] };
  }

  const collections = COLLECTIONS.map((one, index) => ({ id: id('col', index + 1), language: 'en', ...one, position: index + 1, ...made }));
  const articles: HelpArticle[] = ARTICLES.map(({ collection, draft, paragraphs, ...article }, index) => ({
    id: id('art', index + 1), collectionId: collections[collection]!.id, translationGroupId: id('artgroup', index + 1), language: 'en', ...article, status: draft ? 'draft' : 'published', position: index + 1, version: 1, publishedAt: draft ? null : at(30 * DAY), aiDrafted: false, ...made,
    bodyMarkdown: paragraphs.join('\n\n'), bodyHtml: paragraphs.map((text) => `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`).join(''), aiSources: [],
  }));
  const summaryOf = ({ id: articleId, collectionId, translationGroupId, language, slug, title, summary, status, position, version, publishedAt, aiDrafted, views, helpful, notHelpful, createdAt, updatedAt }: HelpArticle): HelpArticleSummary => ({ id: articleId, collectionId, translationGroupId, language, slug, title, summary, status, position, version, publishedAt, aiDrafted, views, helpful, notHelpful, createdAt, updatedAt });
  const helpCentre = (websiteId: string, websiteName: string): HelpCentre => {
    const own = websiteId === shop;
    return {
      websiteId, websiteName, slug: own ? 'willow-and-wick' : null, noindex: false, languages: ['en'],
      collections: own ? collections : [],
      articles: own ? articles.map(summaryOf) : [],
      assets: [],
      drafting: { available: false, runs: [] },
      limits: { articlesPerWebsite: 200, titleChars: 160, summaryChars: 300, bodyChars: 50_000, collectionNameChars: 80, assetBytes: 2_000_000 },
    };
  };

  const visitor = (number: number, country: string, language: string, page: string, minutes: number, pages: number, from: string | null, more: object = {}) => ({
    id: id('tab', number), page: `https://willowandwick.example${page}`, onSiteSince: at(minutes), onPageSince: at(Math.min(minutes, 1)), pages, referrer: from, country, language, mobile: number % 2 === 0, visitorId: null, conversationId: null, canWrite: false, contactName: null, ...more,
  });
  const siteVisitors: SiteVisitorList = {
    available: true,
    websites: [
      { websiteId: shop, name: 'Willow & Wick', total: 4, visitors: [
        visitor(1, 'US', 'en', '/products/cedar-and-smoke', 12, 7, null, { conversationId: conversationOf('Diego Morales').id, contactName: 'Diego Morales' }),
        visitor(2, 'FR', 'fr', '/gift-sets', 5, 3, 'https://search.example/'),
        visitor(3, 'GB', 'en', '/basket', 9, 6, null, { conversationId: conversationOf('Yusuf Demir').id, contactName: 'Yusuf Demir' }),
        visitor(4, 'DE', 'de', '/', 1, 1, 'https://blog.example/candles'),
      ] },
    ],
  };

  const apiKeys: ApiKeyList = { available: true, mcp: true, data: [{ id: id('key', 1), name: 'Weekly report', prefix: 'demo', scope: 'read', member: { id: member('alex'), name: memberName('alex') }, createdAt: at(33 * DAY), expiresAt: null, lastUsedAt: at(2 * DAY), connection: null }] };
  const webhooks: WebhookList = { available: true, data: [{ id: id('hook', 1), url: 'https://orders.willowandwick.example/openchat', events: ['conversation.created', 'message.created'], websiteIds: null, includeNotes: false, enabled: true, disabledAt: null, failingSince: null, previousSecretUntil: null, ...made }] };
  const webhookAttempts: WebhookAttempt[] = [
    { id: id('try', 1), eventId: id('evt', 900), eventType: 'message.created', attempt: 1, statusCode: 200, error: null, durationMs: 142, createdAt: at(4), canResend: true },
    { id: id('try', 2), eventId: id('evt', 901), eventType: 'conversation.created', attempt: 1, statusCode: 200, error: null, durationMs: 128, createdAt: at(9), canResend: true },
  ];
  const slack: SlackState = { available: true, connection: null };

  /** The parts of Analytics that compare and break down, in step with its totals. */
  const analyticsDetail = (started: number, days: { date: string; started: number }[]): Pick<Analytics, 'previous' | 'hours' | 'responseTargets'> => {
    const share = (part: number) => Math.round(started * part);
    const weekdays = Array.from({ length: 7 }, (_, weekday) => days.filter((day) => new Date(`${day.date}T00:00:00Z`).getUTCDay() === weekday).reduce((sum, day) => sum + day.started, 0));
    return {
      previous: { started: share(0.9), replied: share(0.68), resolved: share(0.74), medianFirstReplySeconds: 318, assistantAnswered: share(0.43), ratedGood: share(0.26), ratedBad: share(0.04) },
      // Every conversation of a weekday, spread over its hours so that the table adds up to the total.
      hours: weekdays.flatMap((total, weekday) => {
        const open = [14, 11, 16, 10, 15, 19, 9, 13];
        return open.map((hour, index) => ({ weekday, hour, started: Math.floor(total / open.length) + (index < total % open.length ? 1 : 0) })).filter((slot) => slot.started > 0).sort((a, b) => a.hour - b.hour);
      }),
      responseTargets: {
        kinds: [{ kind: 'first_reply', met: share(0.66), missed: share(0.08) }, { kind: 'next_reply', met: share(0.9), missed: share(0.11) }],
        targets: [{ targetId: responseTarget.id, targetName: responseTarget.name, met: share(0.66) + share(0.9), missed: share(0.08) + share(0.11) }],
        teams: [{ teamId: team('orders'), met: share(0.66) + share(0.9), missed: share(0.08) + share(0.11) }],
      },
    };
  };

  return { flows, flowStats, flowRuns, automationRules, automationRuns, routingRules, replyEmails, suppressions, responseTarget, assistant, unanswered, learned, testAnswer, articles, helpCentre, siteVisitors, apiKeys, webhooks, webhookAttempts, slack, analyticsDetail };
}
