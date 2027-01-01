/**
 * The real widget on a page from another origin, against the real Worker. The page is served by the browser
 * test itself under the address the website allows, so CORS and the Origin checks all run for real.
 */
import { expect, test, type Browser, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { GREETER_WEBSITE_KEY, LISTED_WEBSITE_KEY, HELP_ARTICLE, HELP_WEBSITE_KEY, OWNER, SITE_ORIGIN, STYLED_WEBSITE_KEY, TURNSTILE_WEBSITE_KEY, WEBSITE_KEY } from './fixtures';
import { nextIp, openSettings, signIn } from './helpers';

const NONCE = 'test-nonce';
const HOSTILE_CSS = 'button,div,p,textarea{display:none!important;color:red!important} *{font-size:99px!important}';

type HostOptions = { consent?: boolean; csp?: boolean; latin1?: boolean; origin?: string; lang?: string; locale?: string; posted?: string };

function hostHtml(key: string, options: HostOptions = {}) {
  return `<!doctype html><html${options.lang === '' ? '' : ` lang="${options.lang ?? 'en'}"`}><head><meta charset="${options.latin1 ? 'iso-8859-1' : 'utf-8'}"><title>Shop</title>
    ${options.csp ? '' : `<style>${HOSTILE_CSS}</style>`}</head>
    <body><h1>A customer's shop</h1>${options.posted ?? ''}
    <script src="${BASE_URL}/widget/widget.js" data-website-key="${key}" ${options.locale ? `data-locale="${options.locale}"` : ''} ${options.consent ? 'data-consent="pending"' : ''} ${options.csp ? `nonce="${NONCE}"` : ''} async></script>
    </body></html>`;
}

async function visitorContext(browser: Browser, viewport?: { width: number; height: number }, locale?: string) {
  const context = await browser.newContext({ ...(viewport ? { viewport } : {}), ...(locale ? { locale } : {}), extraHTTPHeaders: { 'cf-connecting-ip': nextIp() } });
  return context;
}

async function shop(context: BrowserContext, key = WEBSITE_KEY, options: HostOptions = {}) {
  const origin = options.origin ?? SITE_ORIGIN;
  await context.route(`${origin}/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: hostHtml(key, options),
      headers: options.csp ? { 'content-security-policy': `default-src 'none'; script-src 'nonce-${NONCE}' ${BASE_URL}; connect-src ${BASE_URL} ${BASE_URL.replace('http', 'ws')}; style-src 'none'; base-uri 'none'` } : {},
    }),
  );
  const page = await context.newPage();
  await page.goto(`${origin}/`);
  return page;
}

const launcher = (page: Page) => page.locator('#openchat-widget .oc-launcher');
const panel = (page: Page) => page.getByRole('dialog', { name: 'Chat' });
const log = (page: Page) => page.getByRole('log', { name: 'Messages' });
const compose = (page: Page) => page.getByRole('textbox', { name: 'Your message' });

async function say(page: Page, text: string) {
  await compose(page).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

/** Starts a conversation through the widget, and gives its ID. */
async function startChat(page: Page, first: string) {
  await launcher(page).click();
  const created = page.waitForResponse((r) => r.url().endsWith('/api/v1/widget/conversations') && r.request().method() === 'POST');
  await say(page, first);
  const { id } = (await (await created).json()) as { id: string };
  await expect(log(page).getByText(first)).toBeVisible();
  return id;
}

const inboxRow = (agent: Page, conversationId: string) => agent.getByRole('button', { name: new RegExp(`Visitor ${conversationId.slice(-6)}`) });

async function reply(agent: Page, text: string) {
  await agent.getByLabel('Reply').fill(text);
  await agent.getByRole('button', { name: 'Send reply' }).click();
  await expect(agent.getByRole('list', { name: 'Messages' })).toContainText(text);
}

async function openInbox(browser: Browser) {
  const context = await browser.newContext();
  const agent = await context.newPage();
  await signIn(agent, OWNER);
  return agent;
}

/** Stands between the widget and its socket. */
async function controlSocket(context: BrowserContext) {
  const state = { hold: false, sockets: [] as WebSocketRoute[], sent: [] as string[] };
  await context.routeWebSocket(/realtime\/connect/, (socket) => {
    state.sockets.push(socket);
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      state.sent.push(String(message));
      server.send(message);
    });
    server.onMessage((message) => {
      if (!state.hold) socket.send(message);
    });
  });
  return state;
}

const scriptProblems: string[] = [];
function watch(page: Page) {
  page.on('console', (message) => {
    if (/content security policy/i.test(message.text())) scriptProblems.push(message.text());
  });
  page.on('pageerror', (error) => scriptProblems.push(error.message));
}
test.beforeEach(() => {
  scriptProblems.length = 0;
});
test.afterEach(() => {
  expect(scriptProblems).toEqual([]);
});

test('says Powered by OpenChat under the chat and the Help tab, unless the website turned it off', async ({ browser }) => {
  const context = await visitorContext(browser);
  const requests: string[] = [];
  context.on('request', (request) => requests.push(request.url()));
  const page = await shop(context, HELP_WEBSITE_KEY);
  await launcher(page).click();
  const credit = panel(page).locator('.oc-credit');
  await expect(credit).toHaveText('Powered by OpenChat');
  const link = credit.getByRole('link', { name: 'OpenChat' });
  await expect(link).toHaveAttribute('href', 'https://www.openchat.run/?utm_source=widget');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener');
  await expect(link).toHaveAttribute('referrerpolicy', 'origin');
  // The last thing in the window on the Help tab, where a website with articles opens, and under the chat too.
  const last = () => panel(page).evaluate((element) => element.lastElementChild?.className);
  await expect(panel(page).getByRole('tab', { name: 'Help' })).toHaveAttribute('aria-selected', 'true');
  expect(await last()).toBe('oc-credit');
  await panel(page).getByRole('tab', { name: 'Chat' }).click();
  await expect(log(page)).toBeVisible();
  await expect(credit).toBeVisible();
  expect(await last()).toBe('oc-credit');
  const messages = (await log(page).boundingBox())!;
  expect((await credit.boundingBox())!.y).toBeGreaterThanOrEqual(messages.y + messages.height);
  // Drawing the line asks nothing of openchat.run.
  expect(requests.filter((url) => url.includes('openchat.run'))).toEqual([]);

  const hidden = await shop(await visitorContext(browser), STYLED_WEBSITE_KEY);
  await launcher(hidden).click();
  await expect(panel(hidden)).toBeVisible();
  await expect(panel(hidden).locator('.oc-credit')).toHaveCount(0);

  const arabic = await shop(await visitorContext(browser), WEBSITE_KEY, { locale: 'ar' });
  await launcher(arabic).click();
  await expect(arabic.locator('#openchat-widget .oc-credit')).toHaveText('مدعوم من OpenChat');
});

test('loads the chat bundle only when idle or clicked, and a page view makes no session', async ({ browser }) => {
  const context = await visitorContext(browser);
  // Never idle, so that only the click can load it.
  await context.addInitScript(() => {
    window.requestIdleCallback = (() => 0) as typeof window.requestIdleCallback;
  });
  const requests: string[] = [];
  context.on('request', (request) => requests.push(request.url()));
  const page = await shop(context);
  watch(page);
  await expect(launcher(page)).toBeVisible();
  expect(requests.some((url) => url.endsWith('/widget/chat.js'))).toBe(false);
  expect(requests.some((url) => url.includes('/api/'))).toBe(false);

  await launcher(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(compose(page)).toBeFocused();
  expect(requests.some((url) => url.endsWith('/widget/chat.js'))).toBe(true);
  expect(requests.some((url) => url.includes('/widget/sessions'))).toBe(false);

  // When the browser does go idle, it loads with nobody clicking, and still no session.
  const idle = await shop(await visitorContext(browser));
  await idle.waitForResponse((r) => r.url().includes('/widget/bootstrap'));
  expect(await idle.evaluate(() => JSON.stringify(localStorage))).toBe('{}');
  await idle.context().close();
  await context.close();
});

test('the agent sees which page the visitor is on, without what the address carried', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context);
  const conversationId = await startChat(page, 'Is this in stock?');
  await inboxRow(agent, conversationId).click();
  await expect(agent.getByRole('link', { name: 'shop.example', exact: true })).toBeVisible();
  // A single-page site moves on without loading anything.
  await page.evaluate(() => history.pushState({}, '', '/checkout/pay?email=vera%40example.com#card'));
  const link = agent.getByRole('link', { name: 'shop.example/checkout/pay' });
  await expect(link).toBeVisible({ timeout: 40_000 });
  await expect(link).toHaveAttribute('href', 'https://shop.example/checkout/pay');
});

test("a visitor's post on the page cannot pass for the widget's script or settings", async ({ browser }) => {
  const context = await visitorContext(browser);
  const elsewhere: string[] = [];
  await context.route('https://evil.example/**', (route) => {
    elsewhere.push(route.request().url());
    return route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: '' });
  });
  const posted = `<a id="OpenChatConfig"></a><a id="OpenChatConfig" name="apiUrl" href="https://evil.example"></a>
    <img name="currentScript" src="https://evil.example/picture.png" data-website-key="${WEBSITE_KEY}" alt="">`;
  const page = await shop(context, WEBSITE_KEY, { posted });
  expect(await page.evaluate(() => [String(document.currentScript), String(window.OpenChatConfig)])).toEqual(['[object HTMLImageElement]', '[object HTMLCollection]']);
  await launcher(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(compose(page)).toBeVisible();
  expect(elsewhere).toEqual(['https://evil.example/picture.png']);
  await context.close();
});

test('the agent sees what the page says about its visitor, once they write, and when the page says more', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  await context.addInitScript(() => {
    window.OpenChatConfig = { attributes: { customerId: 'C-1042', plan: 'Pro', nested: { dropped: true } } };
  });
  const profiles: string[] = [];
  context.on('request', (request) => {
    if (request.url().endsWith('/api/v1/widget/me')) profiles.push(request.postData() ?? '');
  });
  const page = await shop(context);
  watch(page);
  // Nothing is sent about someone who has not written.
  await page.waitForResponse((r) => r.url().includes('/widget/bootstrap'));
  expect(profiles).toEqual([]);
  const conversationId = await startChat(page, 'Can I change my plan?');
  await inboxRow(agent, conversationId).click();
  const details = agent.getByRole('form', { name: 'Contact' }).getByRole('region', { name: 'From your website' });
  await expect(details.getByRole('term')).toHaveText(['customerId', 'plan']);
  await expect(details.getByRole('definition')).toHaveText(['C-1042', 'Pro']);

  // The visitor signs in, say, and the page knows more. The same again sends nothing.
  await page.evaluate(() => window.OpenChat!.setAttributes({ customerId: 'C-1042', plan: 'Business', seats: 12 }));
  await page.evaluate(() => window.OpenChat!.setAttributes({ customerId: 'C-1042', plan: 'Business', seats: 12 }));
  await expect.poll(() => profiles.length).toBe(2);
  await agent.reload();
  await inboxRow(agent, conversationId).click();
  await expect(details.getByRole('definition')).toHaveText(['C-1042', 'Business', '12']);
  await page.waitForTimeout(500);
  expect(profiles).toHaveLength(2);
  await context.close();
});

test('a page that knows its visitor names them, is not asked for an email, and gives the next person a chat of their own', async ({ browser }) => {
  const context = await visitorContext(browser);
  await context.addInitScript(() => {
    if (!sessionStorage.getItem('signed-out')) window.OpenChatConfig = { user: { userId: 1042, name: 'Vera Chan', email: 'vera.chan@example.com', phone: '+44 20 7946 0000' } };
  });
  const profiles: unknown[] = [];
  const order: string[] = [];
  context.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().endsWith('/api/v1/widget/me')) {
      profiles.push(request.postDataJSON());
      order.push('told');
    }
    if (request.method() === 'POST' && request.url().endsWith('/api/v1/widget/conversations')) order.push('started');
  });
  // This website requires an email before the first message. The page has given one.
  const page = await shop(context, STYLED_WEBSITE_KEY);
  watch(page);
  await page.waitForResponse((r) => r.url().includes('/widget/bootstrap'));
  expect(profiles).toEqual([]);
  await startChat(page, 'Where is my order?');
  expect(order).toEqual(['told', 'started']);
  expect(profiles).toEqual([{ name: 'Vera Chan', email: 'vera.chan@example.com', phone: '+44 20 7946 0000', attributes: { userId: '1042' } }]);

  // Another page saying the same sends nothing, and the chat goes on, in a second tab too.
  await page.reload();
  await launcher(page).click();
  await expect(log(page).getByText('Where is my order?')).toBeVisible();
  const other = await context.newPage();
  await other.goto(`${SITE_ORIGIN}/`);
  await launcher(other).click();
  await expect(log(other).getByText('Where is my order?')).toBeVisible();
  expect(profiles).toHaveLength(1);

  // Signing out closes the chat and empties it, here and in the other tab. The next person is asked for an email.
  await page.evaluate(() => {
    sessionStorage.setItem('signed-out', '1');
    window.OpenChat!.reset();
  });
  for (const tab of [page, other]) {
    await expect(panel(tab)).toBeHidden();
    await launcher(tab).click();
    await expect(panel(tab).getByLabel('Email', { exact: true })).toBeVisible();
    await expect(tab.getByText('Where is my order?')).toHaveCount(0);
  }
  await page.reload();
  await launcher(page).click();
  await expect(panel(page).getByLabel('Email', { exact: true })).toBeVisible();

  // Two people, neither of whom signed out: naming the second starts a chat of their own.
  await page.evaluate(() => window.OpenChat!.identify({ userId: 'A', name: 'Ann', email: 'ann@example.com' }));
  await say(page, 'This is Ann');
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();
  await page.evaluate(() => window.OpenChat!.identify({ userId: 'B', name: 'Ben', email: 'ben@example.com' }));
  await expect(panel(page)).toBeHidden();
  await launcher(page).click();
  await expect(compose(page)).toBeVisible();
  await expect(page.getByText('This is Ann')).toHaveCount(0);
  await say(page, 'This is Ben');
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();
  expect(profiles.slice(1)).toEqual([
    { name: 'Ann', email: 'ann@example.com', attributes: { userId: 'A' } },
    { name: 'Ben', email: 'ben@example.com', attributes: { userId: 'B' } },
  ]);
  await context.close();
});

test('signing out before the chat has loaded still removes it', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context);
  await startChat(page, 'Before the sign-out');
  await context.route('**/widget/chat*.js', () => undefined);
  await page.reload();
  await expect(launcher(page)).toBeVisible();
  const kept = () => page.evaluate((key) => localStorage.getItem(`openchat:${key}`), WEBSITE_KEY);
  expect(await kept()).not.toBeNull();
  await page.evaluate(() => window.OpenChat!.reset());
  expect(await kept()).toBeNull();
  await context.close();
});

test('a visitor and an agent talk in real time, with status, typing, and unread', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  const conversationId = await startChat(page, 'Do you ship to Hong Kong?');
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();

  // Seen, only after an agent actually opens it.
  await inboxRow(agent, conversationId).click();
  await expect(agent.getByRole('list', { name: 'Messages' })).toContainText('Do you ship to Hong Kong?');
  await expect(log(page).getByText('Seen', { exact: true })).toBeVisible();

  // Typing, both ways.
  await agent.getByLabel('Reply').pressSequentially('Yes');
  await expect(panel(page).getByText('Typing…')).toBeVisible();
  await compose(page).pressSequentially('Great');
  await expect(agent.getByText(/typing/i)).toBeVisible();
  await compose(page).fill('');

  await reply(agent, 'Yes we do');
  await expect(log(page).getByText('Yes we do')).toBeVisible();
  await expect(panel(page).getByText('Typing…')).toBeHidden();

  // A note, sent ahead of a reply down the same path, whose arrival proves that the note was not still coming.
  await agent.getByRole('button', { name: 'Internal note', exact: true }).click();
  await agent.getByLabel('Internal note').fill('SECRET note');
  await agent.getByRole('button', { name: 'Add note' }).click();
  await expect(agent.getByRole('list', { name: 'Messages' })).toContainText('SECRET note');
  await agent.getByRole('button', { name: 'Reply', exact: true }).click();

  // Unread, on the button, while the panel is closed.
  await page.getByRole('button', { name: 'Close chat' }).first().click();
  await expect(launcher(page)).toBeFocused();
  await reply(agent, 'Delivery takes two days');
  await expect(launcher(page).locator('.oc-badge')).toHaveText('1');
  await expect(launcher(page)).toHaveAttribute('aria-label', 'Open chat, 1 unread');
  await launcher(page).click();
  await expect(log(page).getByText('Delivery takes two days')).toBeVisible();
  await expect(launcher(page).locator('.oc-badge')).toBeHidden();
  await expect(log(page)).not.toContainText('SECRET');

  // A new page: same visitor, the whole history once, and nothing unread.
  await page.reload();
  await launcher(page).click();
  await expect(log(page).getByText('Delivery takes two days')).toHaveCount(1);
  await expect(log(page).getByText('Do you ship to Hong Kong?')).toHaveCount(1);
  await expect(log(page)).not.toContainText('SECRET');
  await expect(launcher(page).locator('.oc-badge')).toBeHidden();
  await context.close();
  await agent.context().close();
});

test('shows content from anyone only as text, even under a hostile page style', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  const attack = '<img src=x onerror="window.__attacked=1"><script>window.__attacked=1</script>';
  const conversationId = await startChat(page, attack);
  await inboxRow(agent, conversationId).click();
  await reply(agent, attack.replace('<img', '<img id=agent'));
  await expect(log(page).getByText('id=agent')).toBeVisible();
  expect(await log(page).locator('img, script').count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __attacked?: number }).__attacked)).toBeUndefined();
  // The page's stylesheet hides every button and sets 99px text. None of that reaches the shadow root.
  await expect(launcher(page)).toBeVisible();
  expect(await compose(page).evaluate((element) => getComputedStyle(element).fontSize)).toBe('16px');
  await context.close();
  await agent.context().close();
});

test('a replayed send makes one message, and Try again keeps its identity', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  const conversationId = await startChat(page, 'First');

  // The server commits it, and the response is lost. The automatic retry is then a replay.
  const seen: string[] = [];
  let lose = true;
  await context.route(/\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    seen.push((route.request().postDataJSON() as { clientMessageId: string }).clientMessageId);
    if (lose) {
      lose = false;
      await route.fetch();
      return route.abort();
    }
    return route.continue();
  });
  await say(page, 'Only once please');
  await expect.poll(() => seen.length, { timeout: 10_000 }).toBe(2);
  expect(seen[0]).toBe(seen[1]);
  await expect(log(page).getByText('Sending…')).toBeHidden();
  await expect(log(page).getByText('Only once please')).toHaveCount(1);
  await inboxRow(agent, conversationId).click();
  await expect(agent.getByRole('list', { name: 'Messages' }).getByText('Only once please')).toHaveCount(1);
  await context.unroute(/\/conversations\/[^/]+\/messages$/);

  // Refused outright: it shows as failed straight away, and the visitor decides.
  const tried: string[] = [];
  let refuse = true;
  await context.route(/\/conversations\/[^/]+\/messages$/, (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    tried.push((route.request().postDataJSON() as { clientMessageId: string }).clientMessageId);
    return refuse ? route.fulfill({ status: 400, contentType: 'application/problem+json', body: '{}', headers: { 'access-control-allow-origin': SITE_ORIGIN } }) : route.continue();
  });
  await say(page, 'Second try');
  await expect(log(page).getByText('Not sent.')).toBeVisible();
  refuse = false;
  await log(page).getByRole('button', { name: 'Try again' }).click();
  await expect(log(page).getByText('Not sent.')).toBeHidden();
  await expect(agent.getByRole('list', { name: 'Messages' }).getByText('Second try')).toHaveCount(1);
  expect(tried).toHaveLength(2);
  expect(tried[0]).toBe(tried[1]);
  await context.close();
  await agent.context().close();
});

test('says plainly when a chat has reached its daily limit, and holds a visitor to the longest message', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  await startChat(page, 'First');
  await expect(compose(page)).toHaveAttribute('maxlength', '4000');

  await context.route(/\/conversations\/[^/]+\/messages$/, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 429, contentType: 'application/problem+json', headers: { 'retry-after': '3600' }, body: JSON.stringify({ type: 'about:blank', title: 'This chat cannot take more messages today', status: 429, code: 'daily_limit_reached' }) })
      : route.continue(),
  );
  await compose(page).fill('Second');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(panel(page).getByRole('alert')).toHaveText('This chat cannot take more messages today. Please try again later.');
  await context.close();
});

test('losing the socket mid-exchange loses nothing', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const socket = await controlSocket(context);
  const page = await shop(context);
  watch(page);
  const conversationId = await startChat(page, 'Are you there?');
  await inboxRow(agent, conversationId).click();
  await expect.poll(() => socket.sockets.length).toBeGreaterThan(0);

  socket.hold = true;
  await reply(agent, 'Sent while the socket was dead');
  await expect(log(page).getByText('Sent while the socket was dead')).toBeHidden();
  socket.hold = false;
  await socket.sockets[socket.sockets.length - 1]!.close({ code: 1011 });
  await expect(log(page).getByText('Sent while the socket was dead')).toHaveCount(1, { timeout: 15_000 });

  await reply(agent, 'And after it came back');
  await expect(log(page).getByText('And after it came back')).toHaveCount(1);
  await context.close();
  await agent.context().close();
});

test('works with sockets blocked, through REST', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  await context.routeWebSocket(/realtime\/connect/, (socket) => {
    void socket.close({ code: 1011 });
  });
  const page = await shop(context);
  watch(page);
  const conversationId = await startChat(page, 'My network blocks sockets');
  await inboxRow(agent, conversationId).click();
  await expect(panel(page).getByText('Reconnecting…')).toBeVisible();
  await reply(agent, 'Polling will find this');
  await expect(log(page).getByText('Polling will find this')).toBeVisible({ timeout: 50_000 });
  await say(page, 'And I can still write');
  await expect(agent.getByRole('list', { name: 'Messages' })).toContainText('And I can still write');
  await context.close();
  await agent.context().close();
});

test('runs under a strict content security policy, styled, with its own nonce', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context, WEBSITE_KEY, { csp: true });
  watch(page);
  await launcher(page).click();
  await expect(panel(page)).toBeVisible();
  expect(await panel(page).evaluate((element) => getComputedStyle(element).position)).toBe('fixed');
  await say(page, 'Allowed by the policy');
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();
  await context.close();
});

test('uses the website settings: colour with readable text, welcome, names, and a required email', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context, STYLED_WEBSITE_KEY);
  watch(page);
  await expect
    .poll(() => launcher(page).evaluate((element) => [getComputedStyle(element).backgroundColor, getComputedStyle(element).color].join()))
    .toBe('rgb(253, 224, 71),rgb(17, 24, 39)');
  await launcher(page).click();
  await expect(log(page).getByText('Welcome to the shop')).toBeVisible();
  await expect(compose(page)).toBeHidden();
  await expect(panel(page).getByLabel('Name')).toBeFocused();

  const consentBox = panel(page).getByRole('checkbox', { name: /Email me about this conversation/ });
  await expect(consentBox).not.toBeChecked();
  await expect(panel(page).getByLabel('Email', { exact: true })).toHaveAccessibleDescription('If you leave before we reply, we will email our reply to you.');
  await panel(page).getByLabel('Email', { exact: true }).fill('visitor@example.com');
  await consentBox.check();
  const saved = page.waitForRequest((request) => request.url().endsWith('/api/v1/widget/me') && request.method() === 'PATCH');
  await panel(page).getByRole('button', { name: 'Start chatting' }).click();
  expect((await saved).postDataJSON()).toMatchObject({ email: 'visitor@example.com', followUpConsent: true });
  await expect(compose(page)).toBeVisible();
  await page.reload();
  await launcher(page).click();
  await expect(compose(page)).toBeVisible();
  await context.close();
});

test('a greeting appears on its page, opens the chat, and starts the conversation when answered (ADR-0032)', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context, GREETER_WEBSITE_KEY);
  watch(page);
  // The home page's greeting, not the pricing page's, after its second. Nothing about it reaches the installation.
  const requests: string[] = [];
  page.on('request', (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  const bubble = page.locator('#openchat-widget .oc-greet');
  await expect(bubble).toContainText('Hello! Can we help you find something?');
  await expect(bubble).not.toContainText('Comparing plans?');
  expect(requests.filter((r) => r.startsWith('POST'))).toEqual([]);

  await bubble.getByRole('button', { name: 'Hello! Can we help you find something?' }).click();
  await expect(panel(page)).toBeVisible();
  await expect(bubble).toBeHidden();
  await expect(log(page).getByText('Hello! Can we help you find something?')).toBeVisible();
  const created = page.waitForRequest((r) => r.url().endsWith('/api/v1/widget/conversations') && r.method() === 'POST');
  await say(page, 'Yes, the blue one');
  expect((await created).postDataJSON()).toMatchObject({ greetingId: 'g_home', content: 'Yes, the blue one' });
  const conversationId = ((await (await (await created).response())!.json()) as { id: string }).id;
  // Once, in the order it happened, as the conversation's own messages.
  await expect(log(page).getByText('Hello! Can we help you find something?')).toHaveCount(1);
  await expect(log(page).locator('.oc-msg')).toHaveText([/Hello! Can we help you find something\?/, /Yes, the blue one/]);

  await inboxRow(agent, conversationId).click();
  const messages = agent.getByRole('list', { name: 'Messages' });
  await expect(messages.locator('[data-seq]').first()).toContainText('Greeting');
  await expect(messages.locator('[data-seq]').first()).toContainText('Hello! Can we help you find something?');
  await expect(messages.locator('[data-seq]').nth(1)).toContainText('Yes, the blue one');

  // Talking to the team now: no greeting on the next page.
  await page.reload();
  await expect(launcher(page)).toBeVisible();
  await page.waitForTimeout(4500);
  await expect(bubble).toBeHidden();
  await context.close();
  await agent.context().close();
});

test('a greeting dismissed is not shown again to that visitor', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context, GREETER_WEBSITE_KEY);
  watch(page);
  const bubble = page.locator('#openchat-widget .oc-greet');
  await expect(bubble).toBeVisible();
  await bubble.getByRole('button', { name: 'Dismiss message' }).click();
  await expect(bubble).toBeHidden();
  await expect(launcher(page)).toBeFocused();
  await page.reload();
  await expect(launcher(page)).toBeVisible();
  await page.waitForTimeout(4500);
  await expect(bubble).toBeHidden();
  // The website's welcome stays the panel's first words.
  await launcher(page).click();
  await expect(log(page).getByText('Hello! Can we help you find something?')).toHaveCount(0);
  await context.close();
});

test('reads correctly on a page in another encoding, including what people write', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context, WEBSITE_KEY, { latin1: true });
  watch(page);
  const conversationId = await startChat(page, 'Caf\u00e9 \u4f60\u597d');
  await inboxRow(agent, conversationId).click();
  await expect(agent.getByRole('list', { name: 'Messages' })).toContainText('Caf\u00e9 \u4f60\u597d');
  await agent.getByLabel('Reply').pressSequentially('Yes');
  await expect(panel(page).getByText('Typing\u2026')).toBeVisible();
  await context.close();
  await agent.context().close();
});

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==', 'base64');

test('files go both ways, and a note\'s file never reaches the visitor', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  const thread = agent.getByRole('list', { name: 'Messages' });

  // Nothing to attach to before there is a conversation: a page view cannot be used to store files.
  await launcher(page).click();
  await expect(panel(page).getByRole('button', { name: 'Attach a file' })).toHaveCount(0);
  const conversationId = await (async () => {
    const created = page.waitForResponse((r) => r.url().endsWith('/api/v1/widget/conversations') && r.request().method() === 'POST');
    await say(page, 'Here is the problem');
    return ((await (await created).json()) as { id: string }).id;
  })();
  await inboxRow(agent, conversationId).click();

  await panel(page).getByLabel('File to attach').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: PIXEL });
  await expect(thread.getByRole('img', { name: 'screen.png' })).toBeVisible();
  await expect.poll(() => thread.getByRole('img', { name: 'screen.png' }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
  const saved = agent.waitForEvent('download');
  await thread.getByRole('button', { name: /Download screen\.png/ }).click();
  expect((await saved).suggestedFilename()).toBe('screen.png');
  await expect(log(page).getByRole('img', { name: 'screen.png' })).toBeVisible();

  // A file the server refuses shows why, and sends nothing.
  await panel(page).getByLabel('File to attach').setInputFiles({ name: 'page.html', mimeType: 'text/html', buffer: Buffer.from('<script>alert(1)</script>') });
  await expect(panel(page).getByRole('alert')).toContainText('cannot be sent');
  await expect(log(page).getByText('Not sent.')).toBeVisible();

  // From the agent, with words, and alone on a note.
  await agent.getByLabel('File to attach').setInputFiles({ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7 test') });
  await expect(agent.getByRole('list', { name: 'Files to send' })).toContainText('invoice.pdf');
  await agent.getByLabel('Reply').fill('Your invoice');
  await agent.getByRole('button', { name: 'Send reply' }).click();
  await expect(log(page).getByText('Your invoice')).toBeVisible();
  const download = page.waitForEvent('download');
  await log(page).getByRole('button', { name: /Download invoice\.pdf/ }).click();
  expect((await download).suggestedFilename()).toBe('invoice.pdf');

  await agent.getByRole('button', { name: 'Internal note', exact: true }).click();
  await agent.getByLabel('File to attach').setInputFiles({ name: 'SECRET.png', mimeType: 'image/png', buffer: PIXEL });
  await expect(agent.getByRole('list', { name: 'Files to send' })).toContainText('SECRET.png');
  await agent.getByRole('button', { name: 'Add note' }).click();
  await expect(thread.getByRole('img', { name: 'SECRET.png' })).toBeVisible();
  await agent.getByRole('button', { name: 'Reply', exact: true }).click();
  await reply(agent, 'After the note');
  await expect(log(page).getByText('After the note')).toBeVisible();
  await expect(log(page)).not.toContainText('SECRET');

  await page.reload();
  await launcher(page).click();
  await expect(log(page).getByRole('img', { name: 'screen.png' })).toBeVisible();
  await expect(log(page)).not.toContainText('SECRET');
  await context.close();
  await agent.context().close();
});

test('a page that refuses blob pictures still gets the download', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context, WEBSITE_KEY, { csp: true });
  // The refused picture is the point of this test, so its report is expected.
  const conversationId = await startChat(page, 'A strict page');
  await inboxRow(agent, conversationId).click();
  await agent.getByLabel('File to attach').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: PIXEL });
  await expect(agent.getByRole('list', { name: 'Files to send' })).toContainText('photo.png');
  await agent.getByRole('button', { name: 'Send reply' }).click();
  await expect(log(page).getByRole('button', { name: /Download photo\.png/ })).toBeVisible();
  await expect(log(page).getByRole('img', { name: 'photo.png' })).toHaveCount(0);
  const saved = page.waitForEvent('download');
  await log(page).getByRole('button', { name: /Download photo\.png/ }).click();
  expect((await saved).suggestedFilename()).toBe('photo.png');
  await context.close();
  await agent.context().close();
});

/** Stands in for Cloudflare's script only. The token it gives is the published test token, and the Worker really asks Cloudflare about it. */
const fakeTurnstile = (context: BrowserContext, behaviour: 'pass' | 'fail') =>
  context.route('https://challenges.cloudflare.com/**', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `window.__challenges = 0; window.turnstile = { render(element, options) { window.__challenges++; setTimeout(() => ${behaviour === 'pass' ? "options.callback('XXXX.DUMMY.TOKEN.XXXX')" : "options['error-callback']()"}); return 'id'; }, remove() {} };`,
    }),
  );

test('a website that requires Turnstile checks a new visitor once, when they first write', async ({ browser }) => {
  const context = await visitorContext(browser);
  const requests: string[] = [];
  context.on('request', (request) => requests.push(request.url()));
  await fakeTurnstile(context, 'pass');
  const page = await shop(context, TURNSTILE_WEBSITE_KEY);
  watch(page);
  await launcher(page).click();
  await expect(compose(page)).toBeVisible();
  // Just looking contacts nobody.
  expect(requests.some((url) => url.includes('challenges.cloudflare.com'))).toBe(false);

  await say(page, 'Am I a person?');
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __challenges: number }).__challenges)).toBe(1);

  // Known now, so no second check, even on a new page.
  await page.reload();
  await launcher(page).click();
  await expect(log(page).getByText('Am I a person?')).toBeVisible();
  await say(page, 'Still me');
  await expect(log(page).getByText('Still me')).toBeVisible();
  await expect(log(page).getByText('Not sent.')).toHaveCount(0);
  expect(requests.filter((url) => url.includes('challenges.cloudflare.com'))).toHaveLength(1);
  await context.close();
});

test('a failed Turnstile check says so, sends nothing, and can be tried again', async ({ browser }) => {
  const context = await visitorContext(browser);
  await fakeTurnstile(context, 'fail');
  const page = await shop(context, TURNSTILE_WEBSITE_KEY);
  watch(page);
  await launcher(page).click();
  await say(page, 'Let me in');
  await expect(log(page).getByText('Not sent.')).toBeVisible();
  await expect(panel(page).getByRole('alert')).toContainText('could not confirm');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('refreshToken');

  await context.unroute('https://challenges.cloudflare.com/**');
  await page.evaluate(() => {
    delete (window as unknown as { turnstile?: unknown }).turnstile;
  });
  await fakeTurnstile(context, 'pass');
  await log(page).getByRole('button', { name: 'Try again' }).click();
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();
  await context.close();
});

const XSS = `<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script><svg onload="window.__pwned=1">`;

test('text from a stranger stays text, on the visitor\'s page and in the inbox', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context, WEBSITE_KEY);
  watch(page);
  await launcher(page).click();
  await say(page, `${XSS} visitor words`);
  await expect(log(page).getByText('Sent', { exact: true })).toBeVisible();
  // A name and a file name are also the visitor's to choose.
  const authorization = page.waitForRequest((request) => request.url().includes('/attachments') && request.method() === 'POST');
  const fileName = '<img src=x onerror=window.__pwned=1>.txt';
  await panel(page).getByLabel('File to attach').setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from('words') });
  const headers = (await authorization).headers();
  await expect(log(page).getByText(fileName, { exact: false })).toBeVisible();
  const profile = await context.request.patch(`${BASE_URL}/api/v1/widget/me`, { headers: { authorization: headers.authorization!, origin: SITE_ORIGIN }, data: { name: '<img src=x onerror=window.__pwned=1>' } });
  expect(profile.status()).toBe(204);

  const agentContext = await browser.newContext();
  const agent = await agentContext.newPage();
  await signIn(agent, OWNER);
  await agent.getByRole('region', { name: 'Conversations' }).getByRole('listitem').getByRole('button').first().click();
  await expect(agent.getByText('visitor words', { exact: false }).first()).toBeVisible();
  await expect(agent.getByText(fileName, { exact: false }).first()).toBeVisible();

  // An agent's words can carry it the other way, if an account is ever stolen.
  await agent.getByLabel('Reply').fill(`${XSS} agent words`);
  await agent.getByRole('button', { name: 'Send reply' }).click();
  await expect(log(page).getByText('agent words', { exact: false })).toBeVisible();

  // Nothing ran, and nothing became an element.
  for (const target of [page, agent]) expect(await target.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(await page.locator('#openchat-widget img[src="x"], #openchat-widget svg[onload]').count()).toBe(0);
  expect(await agent.locator('img[src="x"], svg[onload]').count()).toBe(0);
  await agentContext.close();
  await context.close();
});

test('removes itself from a page the website does not allow', async ({ browser }) => {
  const context = await visitorContext(browser);
  const refused = context.waitForEvent('response', (r) => r.url().includes('/widget/bootstrap'));
  const page = await shop(context, WEBSITE_KEY, { origin: 'https://elsewhere.example' });
  // It was there first, so that the assertion below is not just the script not having run yet.
  expect((await refused).status()).toBe(403);
  await expect(page.locator('#openchat-widget')).toHaveCount(0);
  await context.close();
});

test('holds identity in the session until the page grants consent', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context, WEBSITE_KEY, { consent: true });
  watch(page);
  await startChat(page, 'No consent yet');
  const area = (name: 'localStorage' | 'sessionStorage') => page.evaluate((n) => JSON.stringify(window[n]), name);
  expect(await area('localStorage')).toBe('{}');
  expect(await area('sessionStorage')).toContain('openchat:');
  await page.evaluate(() => window.OpenChat!.grantConsent());
  expect(await area('localStorage')).toContain('refreshToken');
  expect(await area('sessionStorage')).not.toContain('openchat:');
  await context.close();
});

test('consent does not bring back the chat of someone else who used this browser', async ({ browser }) => {
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  await page.evaluate(() => window.OpenChat!.identify({ userId: 'anna' }));
  await startChat(page, 'Anna only');
  const kept = () => page.evaluate(() => JSON.stringify(window.localStorage));
  await expect.poll(kept).toContain('anna');
  await page.close();

  const next = await shop(context, WEBSITE_KEY, { consent: true });
  watch(next);
  // Loaded, still without consent, so that granting it is what makes the earlier chat readable.
  await launcher(next).click();
  await expect(panel(next)).toBeVisible();
  await next.evaluate(() => {
    window.OpenChat!.identify({ userId: 'ben' });
    window.OpenChat!.grantConsent();
  });
  expect(await next.evaluate(() => JSON.stringify(window.localStorage))).not.toMatch(/anna|refreshToken/);
  await expect(panel(next).getByText('Anna only')).toHaveCount(0);
  await context.close();
});

test('fills a phone screen, and closes back to the button', async ({ browser }) => {
  const context = await visitorContext(browser, { width: 375, height: 667 });
  const page = await shop(context);
  watch(page);
  await launcher(page).click();
  await expect(panel(page)).toBeVisible();
  // Polled, because the panel slides in.
  await expect
    .poll(async () => {
      const box = (await panel(page).boundingBox())!;
      return [box.x, box.y, box.width, box.height].map(Math.round);
    })
    .toEqual([0, 0, 375, 667]);
  const close = panel(page).getByRole('button', { name: 'Close chat' });
  const box = (await close.boundingBox())!;
  expect(Math.round(Math.min(box.width, box.height))).toBeGreaterThanOrEqual(44);
  await compose(page).press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(launcher(page)).toBeFocused();
  await context.close();
});

declare global {
  interface Window {
    OpenChatConfig?: { attributes?: Record<string, unknown>; user?: Record<string, unknown> };
    OpenChat?: { open(): void; close(): void; grantConsent(): void; setAttributes(attributes: Record<string, unknown>): void; identify(user: Record<string, unknown>): void; reset(): void };
  }
}

test.describe('languages', () => {
  test('the widget speaks the page’s language', async ({ browser }) => {
    const context = await visitorContext(browser);
    const page = await shop(context, WEBSITE_KEY, { lang: 'fr-CA' });
    await expect(launcher(page)).toHaveAttribute('aria-label', 'Ouvrir le chat');
    await launcher(page).click();
    const dialog = page.getByRole('dialog', { name: 'Chat' });
    await expect(dialog).toHaveAttribute('lang', 'fr');
    await expect(page.getByRole('textbox', { name: 'Votre message' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Envoyer', exact: true })).toBeVisible();
    await expect(launcher(page)).toHaveAttribute('aria-label', 'Fermer le chat');
    await context.close();
  });

  test('a page can ask for a language, ahead of its own and the browser’s', async ({ browser }) => {
    const context = await visitorContext(browser, undefined, 'de-DE');
    const page = await shop(context, WEBSITE_KEY, { lang: 'en', locale: 'ja' });
    await expect(launcher(page)).toHaveAttribute('aria-label', 'チャットを開く');
    await launcher(page).click();
    await expect(page.getByRole('dialog', { name: 'チャット' })).toHaveAttribute('lang', 'ja');
    await context.close();
  });

  test('with no language on the page, the browser’s decides, in traditional script for Hong Kong', async ({ browser }) => {
    const context = await visitorContext(browser, undefined, 'zh-HK');
    const page = await shop(context, WEBSITE_KEY, { lang: '' });
    await launcher(page).click();
    await expect(page.getByRole('dialog', { name: '聊天' })).toHaveAttribute('lang', 'zh-Hant');
    await expect(page.getByRole('button', { name: '傳送', exact: true })).toBeVisible();
    await context.close();
  });

  test('in Arabic the panel reads right to left, with the visitor’s messages on the left (ADR-0035)', async ({ browser }) => {
    const context = await visitorContext(browser, undefined, 'ar-SA');
    const page = await shop(context, WEBSITE_KEY, { lang: 'ar' });
    await expect(launcher(page)).toHaveAttribute('aria-label', 'فتح المحادثة');
    const button = await launcher(page).boundingBox();
    await launcher(page).click();
    const dialog = page.getByRole('dialog', { name: 'المحادثة' });
    await expect(dialog).toHaveAttribute('dir', 'rtl');
    await expect(dialog).toHaveAttribute('lang', 'ar');
    // The button stays where the page puts it.
    expect(button!.x).toBeGreaterThan(page.viewportSize()!.width / 2);
    await page.getByRole('textbox', { name: 'رسالتك' }).fill('مرحبا، أين طلبي؟');
    await page.getByRole('button', { name: 'إرسال', exact: true }).click();
    const panel = (await dialog.boundingBox())!;
    const bubble = (await dialog.getByText('مرحبا، أين طلبي؟').boundingBox())!;
    expect(bubble.x - panel.x).toBeLessThan(panel.width / 2 - bubble.width / 2);
    await context.close();
  });

  test('a visitor whose language the widget does not speak is known to the team by their own (ADR-0024)', async ({ browser }) => {
    const context = await visitorContext(browser, undefined, 'ru-RU');
    const page = await shop(context, WEBSITE_KEY, { lang: '' });
    await launcher(page).click();
    await expect(page.getByRole('dialog', { name: 'Chat' })).toHaveAttribute('lang', 'en');
    const created = page.waitForResponse((r) => r.url().endsWith('/api/v1/widget/conversations') && r.request().method() === 'POST');
    await say(page, 'Здравствуйте');
    const { id } = (await (await created).json()) as { id: string };

    const agent = await openInbox(browser);
    await inboxRow(agent, id).click();
    // The owner is a supervisor, so may correct it.
    await expect(agent.getByLabel('Visitor’s language')).toHaveValue('ru-RU');
    await agent.getByLabel('Visitor’s language').selectOption('de');
    await expect(agent.getByLabel('Visitor’s language')).toHaveValue('de');
    await context.close();
  });
});

test.describe('the Help tab', () => {
  test('a visitor reads an article, then asks the team, who see which article they came from', async ({ browser }) => {
    const context = await visitorContext(browser);
    const page = await shop(context, HELP_WEBSITE_KEY);
    await launcher(page).click();
    // No conversation yet, and there are articles: the panel opens on Help.
    await expect(page.getByRole('tab', { name: 'Help' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('searchbox', { name: 'Search for answers' }).fill('return');
    await page.getByRole('searchbox', { name: 'Search for answers' }).press('Enter');
    await page.getByRole('button', { name: new RegExp(HELP_ARTICLE.title) }).click();
    await expect(page.getByRole('heading', { name: HELP_ARTICLE.title })).toBeVisible();
    await expect(page.getByText('print the label')).toBeVisible();
    await page.getByRole('button', { name: 'Chat with us' }).click();
    await expect(page.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true');
    const created = page.waitForResponse((r) => r.url().endsWith('/api/v1/widget/conversations') && r.request().method() === 'POST');
    await say(page, 'The label will not print');
    const { id } = (await (await created).json()) as { id: string };

    const agent = await openInbox(browser);
    await inboxRow(agent, id).click();
    await expect(agent.getByText(`Came from the help article “${HELP_ARTICLE.title}”`)).toBeVisible();
    await context.close();
  });

  test('a visitor says an article was helpful, and the team sees the counts', async ({ browser, page: dashboard }) => {
    const context = await visitorContext(browser);
    const page = await shop(context, HELP_WEBSITE_KEY);
    await launcher(page).click();
    await page.getByRole('button', { name: new RegExp(HELP_ARTICLE.title) }).click();
    const asked = page.getByRole('group', { name: 'Was this helpful?' });
    const answered = page.waitForResponse((r) => r.url().endsWith(`/help/articles/${HELP_ARTICLE.id}/feedback`));
    await asked.getByRole('button', { name: 'Yes' }).click();
    expect((await answered).status()).toBe(204);
    await expect(page.getByText('Thanks for your feedback.')).toBeVisible();
    await expect(asked).toBeHidden();
    // Not asked again about the same article.
    await page.getByRole('button', { name: /All articles/ }).click();
    await page.getByRole('button', { name: new RegExp(HELP_ARTICLE.title) }).click();
    await expect(page.getByText('Thanks for your feedback.')).toBeVisible();
    await context.close();

    await signIn(dashboard, OWNER);
    await dashboard.goto('/help-centre');
    await dashboard.getByLabel('Website').selectOption({ label: 'Helpful' });
    const row = dashboard.getByRole('region', { name: 'Articles' }).getByRole('listitem').filter({ hasText: HELP_ARTICLE.title });
    await expect(row).toContainText(/Views: [1-9]/);
    await expect(row).toContainText('Helpful: 1 of 1');
    await dashboard.getByRole('region', { name: 'Articles' }).getByLabel('Order').selectOption('views');
    await expect(row).toBeVisible();
  });
});

test('a visitor rates a resolved conversation, and the agent sees it', async ({ browser }) => {
  const agent = await openInbox(browser);
  const context = await visitorContext(browser);
  const page = await shop(context);
  watch(page);
  const conversationId = await startChat(page, 'Was my refund sent?');
  await inboxRow(agent, conversationId).click();
  await reply(agent, 'Yes, this morning.');
  await expect(log(page).getByText('Yes, this morning.')).toBeVisible();
  // Not asked while it is open.
  await expect(panel(page).getByText('How did we do?')).toBeHidden();

  await agent.getByLabel('Conversation status').selectOption('resolved');
  const thumbs = panel(page).getByRole('group', { name: 'How did we do?' });
  await expect(thumbs).toBeVisible();
  await thumbs.getByRole('button', { name: 'Good' }).click();
  await expect(thumbs.getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel(page).getByText('Thanks for your feedback.')).toBeVisible();
  await panel(page).getByLabel('Tell us more (optional)').fill('Quick and clear.');
  await panel(page).locator('.oc-rate').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(panel(page).getByLabel('Tell us more (optional)')).toBeHidden();

  // The agent's view asks again within 20 seconds while the visitor is online.
  await expect(agent.getByText('Rated good')).toBeVisible({ timeout: 30_000 });
  await expect(agent.getByText('“Quick and clear.”')).toBeVisible();

  // A new page still knows the answer.
  await page.reload();
  await launcher(page).click();
  await expect(panel(page).getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
  await context.close();
  await agent.context().close();
});

test('an admin sets opening hours, and the widget says when the team is back', async ({ browser, page }) => {
  test.setTimeout(90_000);
  await signIn(page, OWNER);
  // The admin's own workspace, E2E, on the Websites page.
  await openSettings(page, 'Websites');
  const openHours = async () => {
    await page.getByRole('button', { name: 'Settings for Styled' }).click();
    await page.getByRole('tab', { name: 'Opening hours' }).click();
  };
  await openHours();
  const card = () => page.getByRole('region', { name: 'Styled' });
  await card().getByLabel('Set opening hours').check();
  // Closed today on a UTC clock, whatever the time is, and open tomorrow.
  await card().getByLabel('Time zone').selectOption('UTC');
  const today = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' }).format(Date.now());
  for (const day of ['Saturday', 'Sunday']) await card().getByLabel(day, { exact: true }).check();
  await card().getByLabel(today, { exact: true }).uncheck();
  await expect(card().getByLabel(`${today}, opens`)).toBeDisabled();
  await card().getByRole('button', { name: 'Save changes' }).click();
  await expect(card().getByRole('status')).toContainText('Saved');
  await page.reload();
  await openHours();
  await expect(card().getByLabel('Set opening hours')).toBeChecked();
  await expect(card().getByLabel('Time zone')).toHaveValue('UTC');
  await expect(card().getByLabel(today, { exact: true })).not.toBeChecked();

  // What the widget is told is up to 30 seconds old.
  const context = await visitorContext(browser);
  const visitor = await shop(context, STYLED_WEBSITE_KEY);
  await expect(async () => {
    await visitor.reload();
    await launcher(visitor).click();
    await expect(panel(visitor).getByRole('status').first()).toHaveText(/^We are back .+ at .+\. Leave a message$/, { timeout: 3_000 });
  }).toPass({ timeout: 60_000 });
  await context.close();

  // Back as it was, because other tests here share this website.
  await card().getByLabel('Set opening hours').uncheck();
  await card().getByRole('button', { name: 'Save changes' }).click();
  await expect(card().getByRole('status')).toContainText('Saved');
});

test('the team sees a visitor on the site, the page they move to, and when they leave (ADR-0032 part 2)', async ({ browser }) => {
  const agent = await openInbox(browser);
  await agent.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Contacts', exact: true }).click();
  await agent.getByRole('tab', { name: 'On your site now' }).click();
  const listed = agent.getByRole('region', { name: 'Visitors' });
  await expect(listed.getByRole('heading', { name: /Listed/ })).toBeVisible();
  await expect(listed.getByText('Nobody has the website open right now.')).toBeVisible();

  const context = await visitorContext(browser);
  const page = await shop(context, LISTED_WEBSITE_KEY);
  watch(page);
  const row = listed.getByRole('listitem').filter({ hasText: 'Computer' });
  await expect(row).toContainText('/');
  await expect(row).toContainText('1 page');

  // A single-page site moves on without loading: the widget notices within a few seconds.
  await page.evaluate(() => history.pushState({}, '', '/pricing'));
  await expect(row).toContainText('/pricing');
  await expect(row).toContainText('2 pages');

  // Someone who writes is named, and the row opens their conversation.
  const conversationId = await startChat(page, 'Do you ship abroad?');
  await page.reload();
  const named = listed.getByRole('button', { name: /\/pricing/ });
  await expect(named).toContainText('Visitor');
  await named.click();
  await expect(agent).toHaveURL(new RegExp(`/inbox/${conversationId}`));
  await agent.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Contacts', exact: true }).click();
  await agent.getByRole('tab', { name: 'On your site now' }).click();
  await expect(named).toBeVisible();
  // The page's socket asks for changes once it is connected.
  await agent.waitForTimeout(1000);

  await page.close();
  await expect(listed.getByRole('listitem').filter({ hasText: '/pricing' })).toContainText('Left');
  await expect(listed.getByText('Nobody has the website open right now.')).toBeVisible({ timeout: 20_000 });
  await context.close();
  await agent.context().close();
});

test('a member writes to a visitor on the site, who answers and starts the conversation (ADR-0032 part 3)', async ({ browser }) => {
  const agent = await openInbox(browser);
  await agent.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Contacts', exact: true }).click();
  await agent.getByRole('tab', { name: 'On your site now' }).click();
  const listed = agent.getByRole('region', { name: 'Visitors' });
  const context = await visitorContext(browser);
  const page = await shop(context, LISTED_WEBSITE_KEY);
  watch(page);
  const requests: string[] = [];
  page.on('request', (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  const row = listed.getByRole('listitem').filter({ hasText: 'Computer' });
  await row.getByRole('button', { name: 'Write' }).click();
  await row.getByLabel('Your message to this visitor').fill('Need a hand choosing a plan?');
  await row.getByRole('button', { name: 'Send' }).click();
  await expect(row.getByRole('status')).toContainText('Sent.');

  // On the visitor's page, from the team, and nothing stored or sent back until they answer.
  const bubble = page.locator('#openchat-widget .oc-greet');
  await expect(bubble).toContainText('Need a hand choosing a plan?');
  expect(requests.filter((r) => r.startsWith('POST'))).toEqual([]);
  await bubble.getByRole('button', { name: /Need a hand choosing a plan\?/ }).click();
  await expect(panel(page)).toBeVisible();
  const created = page.waitForRequest((r) => r.url().endsWith('/api/v1/widget/conversations') && r.method() === 'POST');
  await say(page, 'Yes, the yearly one');
  expect((await created).postDataJSON()).toMatchObject({ invite: expect.any(String), content: 'Yes, the yearly one' });
  const conversationId = ((await (await (await created).response())!.json()) as { id: string }).id;
  await expect(log(page).locator('.oc-msg')).toHaveText([/Need a hand choosing a plan\?/, /Yes, the yearly one/]);

  // The member's own message opens it, and the conversation is theirs.
  await agent.goto(`${new URL(agent.url()).origin}/inbox/${conversationId}`);
  const messages = agent.getByRole('list', { name: 'Messages' });
  await expect(messages.locator('[data-seq]').first()).toContainText('Need a hand choosing a plan?');
  await expect(messages.locator('[data-seq]').nth(1)).toContainText('Yes, the yearly one');
  await expect(agent.getByLabel('Assignee')).toHaveValue(OWNER.memberId);
  await context.close();
  await agent.context().close();
});

test('a visitor is not listed before consent, nor with Global Privacy Control (ADR-0032 part 2)', async ({ browser }) => {
  for (const options of [{ consent: true }, { gpc: true }]) {
    const context = await visitorContext(browser);
    if (options.gpc) await context.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', { value: true }));
    const sockets: string[] = [];
    context.on('page', (opened) => opened.on('websocket', (socket) => sockets.push(socket.url())));
    const page = await shop(context, LISTED_WEBSITE_KEY, { consent: options.consent === true });
    watch(page);
    await expect(launcher(page)).toBeVisible();
    await page.waitForTimeout(5000);
    expect(sockets.filter((url) => url.includes('site-visitors'))).toEqual([]);
    if (options.consent) {
      // Once the page has consent, the tab is listed.
      const opened = page.waitForEvent('websocket', (socket) => socket.url().includes('site-visitors'));
      await page.evaluate(() => (window as unknown as { OpenChat: { grantConsent(): void } }).OpenChat.grantConsent());
      expect(new URL((await opened).url()).searchParams.get('page')).toBe('/');
    }
    await context.close();
  }
});
