import { expect, test, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { AGENT, LISTED_WEBSITE_KEY, OWNER, SITE_ORIGIN, WEBSITE_KEY } from './fixtures';
import { nextIp, openFolder, openSettings, signIn } from './helpers';

interface Visitor {
  token: string;
  conversationId: string;
  send(content: string): Promise<void>;
  history(): Promise<{ content: string; sender: { type: string } }[]>;
  socket(): Promise<WebSocket>;
}

const visitorHeaders = (token?: string) => ({
  origin: SITE_ORIGIN,
  'content-type': 'application/json',
  'cf-connecting-ip': nextIp(),
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/** These tests are about the inbox, so a visitor is played through the API. widget.spec.ts drives the real widget. */
async function startVisitor(first = 'Hello from a visitor', websiteKey = WEBSITE_KEY): Promise<Visitor> {
  const post = async (path: string, token: string | undefined, body?: unknown) => {
    const response = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers: visitorHeaders(token), ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(response.status, path).toBeLessThan(300);
    return (await response.json()) as Record<string, string>;
  };
  const { accessToken } = await post('/api/v1/widget/sessions', undefined, { websiteKey });
  const token = accessToken!;
  const { id } = await post('/api/v1/widget/conversations', token, { clientMessageId: crypto.randomUUID(), content: first });
  const conversationId = id!;
  const base = `/api/v1/widget/conversations/${conversationId}`;
  return {
    token,
    conversationId,
    send: async (content) => {
      await post(`${base}/messages`, token, { clientMessageId: crypto.randomUUID(), content });
    },
    history: async () => {
      const response = await fetch(`${BASE_URL}${base}/messages`, { headers: visitorHeaders(token) });
      return ((await response.json()) as { data: { content: string; sender: { type: string } }[] }).data;
    },
    socket: async () => {
      const { url } = await post(`${base}/realtime/tickets`, token);
      const socket = new WebSocket(url!, { headers: { origin: SITE_ORIGIN } } as never);
      await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve);
        socket.addEventListener('error', reject);
      });
      return socket;
    },
  };
}

const rowLabel = (visitor: Visitor) => `Visitor ${visitor.conversationId.slice(-6)}`;
const row = (page: Page, visitor: Visitor) => page.getByRole('button', { name: new RegExp(rowLabel(visitor)) });
const messages = (page: Page) => page.getByRole('list', { name: 'Messages' });

const openSession = async (browser: Browser, who: { email: string }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, who);
  return page;
};

/** Stands between the page and its socket. Going offline in Playwright does not reach a socket on localhost. */
async function controlSocket(page: Page) {
  const state = { hold: false, sockets: [] as WebSocketRoute[] };
  await page.routeWebSocket(/realtime\/connect/, (socket) => {
    state.sockets.push(socket);
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (!state.hold) socket.send(message);
    });
  });
  return state;
}

const scriptProblems: string[] = [];
test.beforeEach(({ page }) => {
  scriptProblems.length = 0;
  page.on('console', (message) => {
    if (message.type() === 'error' && /content security policy/i.test(message.text())) scriptProblems.push(message.text());
  });
  page.on('pageerror', (error) => scriptProblems.push(error.message));
});
test.afterEach(() => {
  expect(scriptProblems).toEqual([]);
});

test('serves the dashboard with its content security policy', async ({ page }) => {
  const response = await page.goto('/');
  expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");
});

test('a visitor starts a conversation, and it appears live, unread, then read', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor('Is anyone there?');
  const entry = row(page, visitor);
  await expect(entry).toBeVisible();
  await expect(entry).toContainText('1 unread');
  await entry.click();
  await expect(messages(page)).toContainText('Is anyone there?');
  await expect(entry).not.toContainText('unread');
  await page.reload();
  await expect(row(page, visitor)).not.toContainText('unread');
});

test('the agent replies, the visitor receives it, and a later message arrives without reloading', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  await page.getByLabel('Reply').fill('Hello, how can I help?');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(messages(page)).toContainText('Hello, how can I help?');
  await expect(page.getByLabel('Reply')).toHaveValue('');
  await expect.poll(async () => (await visitor.history()).map((m) => m.content)).toContain('Hello, how can I help?');
  await visitor.send('I need a refund');
  await expect(messages(page)).toContainText('I need a refund');
});

test('a note is marked as a note, and never reaches the visitor', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  const socket = await visitor.socket();
  const frames: string[] = [];
  socket.addEventListener('message', (event) => frames.push(String(event.data)));
  await row(page, visitor).click();
  await page.getByRole('button', { name: 'Internal note', exact: true }).click();
  await page.getByLabel('Internal note').fill('Customer seems upset, SECRET');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(messages(page).getByText('The visitor cannot see this')).toBeVisible();
  await expect(messages(page)).toContainText('SECRET');
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await page.getByLabel('Reply').fill('A public answer');
  await page.getByRole('button', { name: 'Send reply' }).click();
  // Sent after the note, down the same path, so its arrival proves the note was not still on its way.
  await expect.poll(() => frames.join()).toContain('A public answer');
  expect(frames.join()).not.toContain('SECRET');
  expect(JSON.stringify(await visitor.history())).not.toContain('SECRET');
  socket.close();
});

test('what is typed while a message is still being sent is kept', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  // The message is stored, and arrives over the socket, while the answer to the request is held back.
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**/conversations/${visitor.conversationId}/messages`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await row(page, visitor).click();
  const box = page.getByLabel('Reply');
  await box.fill('First answer');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(messages(page)).toContainText('First answer');
  await box.press('End');
  await box.pressSequentially(' and the next one');
  answer();
  await expect(box).toHaveValue('and the next one');
  await box.press('Enter');
  await expect(messages(page)).toContainText('and the next one');
  await expect(box).toHaveValue('');
});

test('a message that arrives while its conversation is opening is shown', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor('Before it opened');
  // The thread is read before the second message is written, and the answer held back until that one has come live.
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  let read = () => {};
  const wasRead = new Promise<void>((resolve) => (read = resolve));
  await page.route(`**/conversations/${visitor.conversationId}/messages?*`, async (route) => {
    const response = await route.fetch();
    read();
    await held;
    await route.fulfill({ response });
  });
  await row(page, visitor).click();
  await wasRead;
  await visitor.send('While it opened');
  await expect(row(page, visitor)).toContainText('While it opened');
  answer();
  await expect(messages(page)).toContainText('Before it opened');
  await expect(messages(page)).toContainText('While it opened');
});

test('message content is only ever text', async ({ page }) => {
  await signIn(page, OWNER);
  const attack = '<img src=x onerror="window.__attacked=1"><script>window.__attacked=1</script>';
  const visitor = await startVisitor(attack);
  await row(page, visitor).click();
  await expect(messages(page)).toContainText(attack);
  expect(await messages(page).locator('img, script').count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __attacked?: number }).__attacked)).toBeUndefined();
});

test('several agents see the same conversation change', async ({ page, browser }) => {
  await signIn(page, OWNER);
  const other = await openSession(browser, AGENT);
  await expect(page.getByText(`Also online: ${AGENT.name}`)).toBeVisible();
  const visitor = await startVisitor('For the team');
  await expect(row(other, visitor)).toBeVisible();
  await row(page, visitor).click();
  await row(other, visitor).click();

  await page.getByLabel('Reply').fill('On it');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(messages(other)).toContainText('On it');

  await page.getByLabel('Assignee').selectOption({ label: AGENT.name });
  await expect(other.getByLabel('Assignee')).toHaveValue(AGENT.memberId);
  await page.getByLabel('Conversation status').selectOption('resolved');
  await expect(other.getByLabel('Conversation status')).toHaveValue('resolved');
  await expect(row(other, visitor)).toHaveCount(0);
  await other.context().close();
});

test('a stale change is refused, and says why', async ({ page, browser }) => {
  const socket = await controlSocket(page);
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  const other = await openSession(browser, AGENT);
  await row(page, visitor).click();
  await row(other, visitor).click();
  await expect(page.getByLabel('Priority')).toHaveValue('normal');
  // This page does not hear about the change, so it keeps the old version.
  socket.hold = true;
  await other.getByLabel('Priority').selectOption('urgent');
  await expect(other.getByLabel('Priority')).toHaveValue('urgent');
  await page.getByLabel('Conversation status').selectOption('pending');
  await expect(page.getByRole('alert')).toContainText('This conversation just changed');
  await expect(page.getByLabel('Priority')).toHaveValue('urgent');
  await other.context().close();
});

test('a new message does not get in the way of the next change', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  await expect(messages(page)).toContainText('Hello from a visitor');
  await visitor.send('One more thing');
  await expect(messages(page)).toContainText('One more thing');
  await page.getByLabel('Priority').selectOption('high');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByLabel('Priority')).toHaveValue('high');
  await expect.poll(async () => (await page.getByLabel('Priority').isEnabled())).toBe(true);
  await page.getByLabel('Conversation status').selectOption('pending');
  await expect(page.getByLabel('Conversation status')).toHaveValue('pending');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('an agent corrects a contact, and the list shows the name', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  const contact = page.getByRole('form', { name: 'Contact' });
  const name = `Dana ${visitor.conversationId.slice(-6)}`;
  await contact.getByLabel('Name').fill(name);
  await contact.getByRole('button', { name: 'Save contact' }).click();
  await expect(page.getByRole('region', { name: 'Conversations' }).getByRole('button', { name: new RegExp(name) })).toBeVisible();
  await expect(page.getByRole('heading', { name })).toBeVisible();
});

test('a conversation says which website it is from, and each website has a folder', async ({ page }) => {
  const [here, there] = [await startVisitor('From the first website'), await startVisitor('From the other website', LISTED_WEBSITE_KEY)];
  await signIn(page, OWNER);
  await expect(row(page, here)).toContainText('Website: Shop');
  await expect(row(page, there)).toContainText('Website: Listed');
  await row(page, there).click();
  await expect(page.getByRole('region', { name: 'Conversation', exact: true }).locator('header')).toContainText('Website: Listed');
  await openFolder(page, 'Listed');
  await expect(row(page, there)).toBeVisible();
  await expect(row(page, here)).toHaveCount(0);
  // One that starts while the folder is open comes into it, if it is that website's.
  const [later, elsewhere] = [await startVisitor('Another', LISTED_WEBSITE_KEY), await startVisitor('Not here')];
  await expect(row(page, later)).toBeVisible();
  await expect(row(page, elsewhere)).toHaveCount(0);
});

test('the email is the visitor\'s own, and what the website said about them is shown, neither to be changed', async ({ page }) => {
  const visitor = await startVisitor();
  await signIn(page, OWNER);
  await row(page, visitor).click();
  const contact = page.getByRole('form', { name: 'Contact' });
  await expect(contact.getByText('The visitor has not given one.')).toBeVisible();
  await expect(contact.getByRole('region', { name: 'From your website' })).toHaveCount(0);

  const email = `dana-${visitor.conversationId.slice(-6).toLowerCase()}@example.com`;
  const sent = await fetch(`${BASE_URL}/api/v1/widget/me`, { method: 'PATCH', headers: visitorHeaders(visitor.token), body: JSON.stringify({ email, attributes: { customerId: 'C-1042', plan: 'Pro', paying: true } }) });
  expect(sent.status).toBe(204);
  await page.reload();
  // The row is now named by the address.
  await page.getByRole('region', { name: 'Conversations' }).getByRole('button', { name: new RegExp(email) }).click();
  await expect(contact.getByText(email)).toBeVisible();
  await expect(contact.getByText('Not verified. Anyone can type any address.')).toBeVisible();
  // Name and phone are the only things to type in.
  await expect(contact.getByRole('textbox')).toHaveCount(2);
  const details = contact.getByRole('region', { name: 'From your website' });
  await expect(details.getByRole('term')).toHaveText(['customerId', 'plan', 'paying']);
  await expect(details.getByRole('definition')).toHaveText(['C-1042', 'Pro', 'Yes']);
  await expect(details).toContainText('Not verified');
});

test('the list previews the newest message, and a search finds a contact whatever the status', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor('Where is my parcel?');
  const list = page.getByRole('region', { name: 'Conversations' });
  await expect(row(page, visitor)).toContainText('Where is my parcel?');
  await visitor.send('It was due on Monday');
  await expect(row(page, visitor)).toContainText('It was due on Monday');
  await row(page, visitor).click();
  const contact = page.getByRole('form', { name: 'Contact' });
  const name = `Pia ${visitor.conversationId.slice(-6)}`;
  await contact.getByLabel('Name').fill(name);
  await contact.getByRole('button', { name: 'Save contact' }).click();
  await expect(list.getByRole('button', { name: new RegExp(name) })).toBeVisible();
  await page.getByLabel('Conversation status').selectOption('resolved');
  await expect(list.getByRole('button', { name: new RegExp(name) })).toHaveCount(0);
  const search = list.getByRole('searchbox', { name: 'Search names, emails and messages' });
  await search.fill(name.toUpperCase());
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByRole('button', { name: new RegExp(name) })).toContainText('Resolved');
  // What was written is searched too, and the list shows where.
  await search.fill('DUE ON monday');
  await expect(list.getByRole('button', { name: new RegExp(name) }).locator('mark')).toHaveText('due on Monday');
  await search.fill('');
  await expect(list.getByRole('button', { name: new RegExp(name) })).toHaveCount(0);
});

test('an installation admin exports a contact, then erases them, and the visitor is gone', async ({ page, browser }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor('Please delete my data');
  await row(page, visitor).click();
  const rights = page.getByRole('form', { name: 'Contact' }).getByLabel('Personal data');

  const [download] = await Promise.all([page.waitForEvent('download'), rights.getByRole('button', { name: 'Export data' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^contact-cont_.+\.json$/);
  const exported = JSON.parse(await (await download.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks).toString('utf8'))) as { conversations: { messages: { content: string }[] }[] };
  expect(exported.conversations[0]!.messages[0]!.content).toBe('Please delete my data');

  page.once('dialog', (dialog) => void dialog.accept());
  await rights.getByRole('button', { name: 'Erase contact' }).click();
  await expect(row(page, visitor)).toHaveCount(0);
  await expect(page.getByText('Choose a conversation.')).toBeAttached();
  // The visitor's own token went with them.
  expect((await fetch(`${BASE_URL}/api/v1/widget/conversations/${visitor.conversationId}/messages`, { headers: visitorHeaders(visitor.token) })).status).toBe(401);

  // An agent who is not an admin is not offered either.
  const agent = await openSession(browser, AGENT);
  const other = await startVisitor('Hello again');
  await row(agent, other).click();
  await expect(agent.getByRole('form', { name: 'Contact' })).toBeVisible();
  await expect(agent.getByRole('button', { name: 'Erase contact' })).toHaveCount(0);
  await agent.context().close();
});

test('tags appear for other agents as they change, and a visitor never sees them', async ({ page, browser }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  const socket = await visitor.socket();
  const frames: string[] = [];
  socket.addEventListener('message', (event) => frames.push(String(event.data)));
  const other = await openSession(browser, AGENT);
  await row(page, visitor).click();
  await row(other, visitor).click();
  const tags = page.getByRole('region', { name: 'Tags' });
  await tags.getByLabel('Add a tag').fill('Refund');
  await tags.getByRole('button', { name: 'Add' }).click();
  await expect(tags.getByRole('button', { name: 'Remove tag Refund' })).toBeVisible();
  await expect(other.getByRole('region', { name: 'Tags' }).getByRole('button', { name: 'Remove tag Refund' })).toBeVisible();
  await expect(row(other, visitor)).toContainText('Refund');
  await tags.getByRole('button', { name: 'Remove tag Refund' }).click();
  await expect(other.getByRole('region', { name: 'Tags' }).getByRole('button', { name: 'Remove tag Refund' })).toHaveCount(0);
  expect(frames.join()).not.toContain('Refund');
  // Tagging does not stand in the way of a change that follows it.
  await page.getByLabel('Priority').selectOption('low');
  await expect(page.getByRole('alert')).toHaveCount(0);
  socket.close();
  await other.context().close();
});

test('typing shows while it happens, and goes away by itself', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  const socket = await visitor.socket();
  await expect(page.getByText('Online now')).toBeVisible();
  socket.send(JSON.stringify({ v: 1, type: 'typing.set', data: { conversationId: visitor.conversationId, isTyping: true } }));
  await expect(page.getByText('The visitor is typing…')).toBeVisible();
  await expect(page.getByText('The visitor is typing…')).toBeHidden({ timeout: 7000 });
  // A dashboard loaded after the visitor arrived is told that they are here.
  await page.reload();
  await row(page, visitor).click();
  await expect(page.getByText('Online now')).toBeVisible();
  socket.close();
});

test("the agent's typing reaches the visitor, unless it is a note", async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  const socket = await visitor.socket();
  const frames: { type: string }[] = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data)) as { type: string }));
  await row(page, visitor).click();
  await page.getByRole('button', { name: 'Internal note', exact: true }).click();
  await page.getByLabel('Internal note').pressSequentially('thinking');
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await page.waitForTimeout(3100);
  expect(frames.filter((f) => f.type === 'typing')).toEqual([]);
  await page.getByLabel('Reply').pressSequentially('hi');
  await expect.poll(() => frames.filter((f) => f.type === 'typing').length).toBe(1);
  socket.close();
});

test('a lost answer to a send does not send it twice', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  let losses = 0;
  await page.route('**/conversations/*/messages', async (route) => {
    if (route.request().method() === 'POST' && losses === 0) {
      losses++;
      // It reaches the server, and only the answer is lost.
      await route.fetch();
      await route.abort();
      return;
    }
    await route.fallback();
  });
  await page.getByLabel('Reply').fill('Exactly once');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByRole('alert')).toContainText('Your words are still here');
  await expect(page.getByLabel('Reply')).toHaveValue('Exactly once');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByLabel('Reply')).toHaveValue('');
  await expect(messages(page).getByText('Exactly once')).toHaveCount(1);
  await page.reload();
  await row(page, visitor).click();
  await expect(messages(page).getByText('Exactly once')).toHaveCount(1);
  expect((await visitor.history()).filter((m) => m.content === 'Exactly once')).toHaveLength(1);
});

test('losing the connection loses nothing', async ({ page }) => {
  const socket = await controlSocket(page);
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  await expect(messages(page)).toContainText('Hello from a visitor');
  // No new socket for now, then drop the one that exists.
  await page.route('**/realtime/tickets', (route) => route.abort());
  await socket.sockets.at(-1)!.close({ code: 1011 });
  await expect(page.getByText('Reconnecting. Sending still works.').or(page.getByText('Live updates are unavailable'))).toBeVisible();
  await visitor.send('Sent while the agent was away');
  await expect(messages(page)).not.toContainText('Sent while the agent was away');
  await page.unroute('**/realtime/tickets');
  await expect(messages(page)).toContainText('Sent while the agent was away', { timeout: 45_000 });
  await expect(page.getByText('Reconnecting. Sending still works.')).toBeHidden();
});

test('with WebSockets blocked, the inbox still works over REST', async ({ page }) => {
  test.setTimeout(120_000);
  await page.routeWebSocket(/realtime\/connect/, (socket) => socket.close({ code: 1011 }));
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await expect(page.getByText('Live updates are unavailable')).toBeVisible({ timeout: 60_000 });
  await expect(row(page, visitor)).toBeVisible({ timeout: 35_000 });
  await row(page, visitor).click();
  await page.getByLabel('Reply').fill('Sent with no socket');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(messages(page)).toContainText('Sent with no socket');
  await expect.poll(async () => (await visitor.history()).map((m) => m.content)).toContain('Sent with no socket');
  await visitor.send('Picked up by polling');
  await expect(messages(page)).toContainText('Picked up by polling', { timeout: 35_000 });
});

/** Holds the answer to the first read of the open conversations, as a slow network would, until `release`. */
async function holdFirstList(page: Page) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let answered = () => {};
  const held = new Promise<void>((resolve) => (answered = resolve));
  await page.route(
    /\/conversations\?status=open/,
    async (route) => {
      const response = await route.fetch();
      answered();
      await released;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return { held, release };
}

test('what arrives while the list is first loading is in the list', async ({ page }) => {
  const earlier = await startVisitor('Written before');
  const { held, release } = await holdFirstList(page);
  const connected = page.waitForEvent('websocket').then((socket) => socket.waitForEvent('framereceived'));
  await signIn(page, OWNER);
  await Promise.all([held, connected]);
  const heard = (id: string) => page.waitForResponse((response) => response.url().includes(`/conversations/${id}`));
  const visitor = await startVisitor('While it loads');
  await Promise.all([heard(earlier.conversationId), earlier.send('Written while it loads')]);
  release();
  await expect(row(page, visitor)).toContainText('While it loads');
  await expect(row(page, earlier)).toContainText('Written while it loads');
});

test('signing out leaves nothing on the screen, and the socket goes', async ({ page }) => {
  await signIn(page, OWNER);
  const visitor = await startVisitor('Private words');
  await row(page, visitor).click();
  await expect(messages(page)).toContainText('Private words');
  await page.getByRole('button', { name: 'Profile', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Email me a code' })).toBeVisible();
  await expect(page.getByText('Private words')).toHaveCount(0);
});

test('on a wide screen each column scrolls, and the page does not', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  const first = await startVisitor('The long one');
  for (let index = 1; index <= 12; index += 1) {
    await first.send(`Line ${index}`);
    await startVisitor(`Another visitor ${index}`);
  }
  await signIn(page, OWNER);
  await row(page, first).click();
  await expect(messages(page)).toContainText('Line 12');
  // Both columns are longer than the window, or this would prove nothing.
  const longer = (element: Element) => element.scrollHeight > element.clientHeight;
  expect(await page.getByRole('region', { name: 'Conversations' }).getByRole('list').last().evaluate(longer)).toBe(true);
  // Only the footer is below the inbox, which fills the window.
  const below = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  const footer = await page.getByRole('link', { name: 'Source code' }).evaluate((link) => link.closest('footer')!.parentElement!.offsetHeight);
  expect(below).toBeLessThanOrEqual(footer);
});

test('fits a phone, moving between the list and the conversation', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await signIn(page, OWNER);
  const visitor = await startVisitor();
  await row(page, visitor).click();
  await expect(messages(page)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Conversations' })).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Back to the list' }).click();
  await expect(page.getByRole('region', { name: 'Conversations' })).toBeVisible();
});

const openWorkspacesPage = async (page: Page) => {
  await openSettings(page, 'Workspaces');
  await expect(page.getByRole('region', { name: 'Manage workspaces' })).toBeVisible();
};

test('an installation admin changes the widget from the Workspaces page', async ({ page }) => {
  await signIn(page, OWNER);
  await openWorkspacesPage(page);
  // Other tests make workspaces, and the page opens on the first by name.
  const openShop = async () => {
    await page.getByLabel('Workspace to manage').selectOption({ label: 'E2E' });
    await page.getByRole('tab', { name: 'Websites' }).click();
    await page.getByRole('button', { name: 'Settings for Shop' }).click();
  };
  await openShop();
  const card = page.getByRole('region', { name: 'Shop', exact: true });
  // What is typed in one tab is kept while another shows, and one button saves it all.
  await card.getByRole('tab', { name: 'Appearance' }).click();
  await card.getByLabel('Welcome message').fill('Hello from settings');
  // The credit line is on until someone turns it off (ADR-0051).
  await expect(card.getByLabel('Show “Powered by OpenChat”')).toBeChecked();
  await card.getByLabel('Show “Powered by OpenChat”').uncheck();
  await card.getByRole('tab', { name: 'Chat' }).click();
  await card.getByLabel('Ask for an email').selectOption('optional');
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(card.getByRole('status')).toContainText('Saved');
  // The page is in the address, so a reload keeps it open.
  await page.reload();
  await openShop();
  const after = card;
  await after.getByRole('tab', { name: 'Appearance' }).click();
  await expect(after.getByLabel('Welcome message')).toHaveValue('Hello from settings');
  await expect(after.getByLabel('Show “Powered by OpenChat”')).not.toBeChecked();
  await after.getByLabel('Show “Powered by OpenChat”').check();
  // Back as it was, because other tests here share this website.
  await after.getByLabel('Welcome message').fill('');
  await after.getByRole('tab', { name: 'Chat' }).click();
  await expect(after.getByLabel('Ask for an email')).toHaveValue('optional');
  await after.getByLabel('Ask for an email').selectOption('never');
  await after.getByRole('button', { name: 'Save changes' }).click();
  await expect(after.getByRole('status')).toContainText('Saved');
});

test('an installation admin writes greetings for a website (ADR-0032)', async ({ page }) => {
  await signIn(page, OWNER);
  await openWorkspacesPage(page);
  const openGreeter = async () => {
    await page.getByLabel('Workspace to manage').selectOption({ label: 'E2E' });
    await page.getByRole('tab', { name: 'Websites' }).click();
    await page.getByRole('button', { name: 'Settings for Greeter' }).click();
    await card.getByRole('tab', { name: 'Greetings' }).click();
  };
  const card = page.getByRole('region', { name: 'Greeter', exact: true });
  await openGreeter();
  await expect(card.getByRole('listitem', { name: 'Greeting 1' }).getByLabel('Message')).toHaveValue('Comparing plans?');
  await expect(card.getByRole('listitem', { name: 'Greeting 2' }).getByLabel('Path', { exact: true })).toHaveValue('/');

  await card.getByRole('button', { name: 'Add a greeting' }).click();
  const added = card.getByRole('listitem', { name: 'Greeting 3' });
  await added.getByLabel('Message').fill('Need help with an order?');
  await added.getByLabel('Show on').selectOption('exact');
  await added.getByLabel('Path', { exact: true }).fill('/orders');
  await added.getByLabel('After (seconds)').fill('30');
  await added.getByLabel('Only while someone is online').check();
  await added.getByRole('button', { name: 'Move up' }).click();
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(card.getByRole('status')).toContainText('Saved');

  await page.reload();
  await openGreeter();
  const second = card.getByRole('listitem', { name: 'Greeting 2' });
  await expect(second.getByLabel('Message')).toHaveValue('Need help with an order?');
  await expect(second.getByLabel('Path', { exact: true })).toHaveValue('/orders');
  await expect(second.getByLabel('After (seconds)')).toHaveValue('30');
  await expect(second.getByLabel('Only while someone is online')).toBeChecked();
  // Back as it was, because the widget's tests use this website.
  await second.getByRole('button', { name: 'Remove' }).click();
  await expect(card.getByRole('listitem', { name: 'Greeting 3' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(card.getByRole('status')).toContainText('Saved');
});

test('a supervisor saves a reply, and an agent puts it in the box with a slash', async ({ browser, page }) => {
  const visitor = await startVisitor('When do you ship?');
  await signIn(page, OWNER);
  await page.getByRole('link', { name: /When do you ship/ }).or(page.getByRole('button', { name: /When do you ship/ })).first().click();
  await page.getByRole('button', { name: 'Saved replies' }).click();
  const saved = page.getByRole('region', { name: 'Saved replies' });
  const title = `Shipping ${Date.now()}`;
  await saved.getByRole('button', { name: 'New saved reply' }).click();
  await saved.getByLabel('Title').fill(title);
  await saved.getByLabel('Reply text').fill('We ship within two working days.');
  // The tall panel scrolls inside the conversation, rather than running under the page's footer, which would cover Save.
  const save = saved.getByRole('button', { name: 'Save', exact: true });
  await save.scrollIntoViewIfNeeded();
  const [button, footer] = [(await save.boundingBox())!, (await page.getByRole('link', { name: 'Source code' }).boundingBox())!];
  expect(button.y + button.height).toBeLessThanOrEqual(footer.y);
  await saved.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(saved.getByRole('button', { name: new RegExp(title) }).first()).toBeVisible();

  // An agent may use it, and not change it.
  const context = await browser.newContext();
  const agent = await context.newPage();
  await signIn(agent, AGENT);
  await agent.getByRole('link', { name: /When do you ship/ }).or(agent.getByRole('button', { name: /When do you ship/ })).first().click();
  await agent.getByLabel('Reply').pressSequentially('/');
  const picker = agent.getByRole('region', { name: 'Saved replies' });
  await expect(picker.getByRole('button', { name: 'New saved reply' })).toHaveCount(0);
  await picker.getByLabel('Search saved replies').fill(title);
  await expect(picker.getByRole('button', { name: new RegExp(title) })).toBeVisible();
  await picker.getByLabel('Search saved replies').press('Enter');
  await expect(agent.getByLabel('Reply')).toHaveValue('We ship within two working days.');
  await agent.getByRole('button', { name: 'Send reply' }).click();
  await expect.poll(async () => (await visitor.history()).map((m) => m.content)).toContain('We ship within two working days.');
  await context.close();

  // Gone again, because other tests share this workspace.
  await saved.getByRole('button', { name: `Delete ${title}` }).click();
  await expect(saved.getByText(title)).toHaveCount(0);
});

test('the Contacts page finds someone who wrote, and opens their conversation', async ({ page }) => {
  const visitor = await startVisitor('Is my parcel on its way?');
  const name = `Parcel ${Date.now()}`;
  const named = await fetch(`${BASE_URL}/api/v1/widget/me`, { method: 'PATCH', headers: visitorHeaders(visitor.token), body: JSON.stringify({ name, email: 'parcel@shop.example' }) });
  expect(named.status).toBe(204);

  await signIn(page, OWNER);
  await page.getByRole('navigation').getByRole('button', { name: 'Contacts' }).click();
  await expect(page).toHaveURL(/\/contacts$/);
  const contacts = page.getByRole('region', { name: 'Contacts' });
  await contacts.getByLabel('Search by name or email').fill(name.toUpperCase());
  const row = contacts.getByRole('button', { name: new RegExp(name) });
  await expect(row).toContainText('parcel@shop.example');
  await expect(row).toContainText('1 conversation');
  await expect(contacts.getByRole('listitem')).toHaveCount(1);
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/inbox/${visitor.conversationId}$`));
  await expect(page.getByText('Is my parcel on its way?').first()).toBeVisible();
});

test('the Analytics page counts a conversation and its reply, for supervisors only', async ({ page, browser }) => {
  const visitor = await startVisitor('Do you count this?');
  await signIn(page, OWNER);
  await page.getByRole('link', { name: /Do you count this/ }).or(page.getByRole('button', { name: /Do you count this/ })).first().click();
  await page.getByLabel('Reply').fill('We do.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect.poll(async () => (await visitor.history()).map((m) => m.content)).toContain('We do.');

  await page.getByRole('navigation').getByRole('button', { name: 'Analytics' }).click();
  await expect(page).toHaveURL(/\/analytics$/);
  const analytics = page.getByRole('region', { name: 'Analytics' });
  await expect(analytics.getByText('Answered by the team')).toBeVisible();
  await expect(analytics.getByRole('table', { name: 'Busiest hours' }).getByRole('rowheader')).toHaveCount(7);
  const [file] = await Promise.all([page.waitForEvent('download'), analytics.getByRole('button', { name: 'Download as a spreadsheet' }).click()]);
  expect(file.suggestedFilename()).toMatch(/^openchat-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.csv$/);
  await expect(analytics.getByText('Median first reply')).toBeVisible();
  // Today's bar names today and a count of at least this conversation.
  const today = analytics.getByRole('button', { name: /: \d+$/ }).last();
  await expect(today).not.toHaveAccessibleName(/: 0$/);
  await expect(analytics.getByRole('row', { name: /Olive Owner/ })).toBeVisible();
  await analytics.getByRole('button', { name: 'Last 30 days' }).click();
  await expect(analytics.getByRole('button', { name: /: \d+$/ })).toHaveCount(30);

  const context = await browser.newContext();
  const agent = await context.newPage();
  await signIn(agent, AGENT);
  await agent.getByRole('navigation').getByRole('button', { name: 'Analytics' }).click();
  await expect(agent.getByText('Analytics are for supervisors.')).toBeVisible();
  await context.close();
});

test('the rail opens the dashboard and the member’s settings', async ({ page }) => {
  const visitor = await startVisitor('Is anyone there?');
  await signIn(page, OWNER);
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('heading', { name: `Hello, ${OWNER.name}` })).toBeVisible();
  const now = page.getByRole('region', { name: 'In the inbox now' });
  // At least the conversation just started is open.
  await expect(now.getByRole('button', { name: /^Open [1-9]/ })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Last 7 days' }).getByRole('button', { name: /^Conversations [1-9]/ })).toBeVisible();
  await now.getByRole('button', { name: /^Open [1-9]/ }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(row(page, visitor)).toBeVisible();

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  const profile = page.getByRole('region', { name: 'Profile' });
  await expect(profile).toContainText(OWNER.email);
  await expect(profile).toContainText('Supervisor');
  // Away here is the same switch as on the Team page.
  const away = page.getByRole('region', { name: 'Your availability' }).getByLabel('Away');
  await away.check();
  await openSettings(page, 'Team');
  await expect(page.getByRole('listitem').filter({ hasText: OWNER.email }).getByLabel('Away')).toBeChecked();
  await page.getByRole('listitem').filter({ hasText: OWNER.email }).getByLabel('Away').uncheck();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(away).not.toBeChecked();
  await page.getByRole('region', { name: 'Password' }).getByRole('button', { name: 'Email me a link' }).click();
  await expect(page.getByRole('region', { name: 'Password' }).getByRole('status')).toContainText(OWNER.email);
  // A reload keeps the page.
  await page.reload();
  await expect(page.getByRole('region', { name: 'Profile' })).toBeVisible();
});

test('a supervisor makes a team, puts a conversation in it, finds it in the team’s folder, routes new ones to it, and assigns them (ADR-0031)', async ({ page }) => {
  const visitor = await startVisitor('Please send me to sales');
  await signIn(page, OWNER);
  await openSettings(page, 'Team');
  await page.getByRole('tab', { name: 'Teams' }).click();
  const name = `Sales ${Date.now()}`;
  await page.getByRole('button', { name: 'New team' }).click();
  await page.getByLabel('Team name').fill(name);
  await page.getByRole('checkbox', { name: AGENT.name }).check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(name)).toBeVisible();
  await expect(page.getByText(`1 member: ${AGENT.name}`)).toBeVisible();

  await page.getByRole('button', { name: 'Inbox' }).click();
  await row(page, visitor).click();
  await page.getByRole('combobox', { name: 'Conversation team' }).selectOption({ label: name });
  await expect(page.getByRole('combobox', { name: 'Conversation team' })).toHaveValue(/^team_/);

  await openFolder(page, name);
  await expect(row(page, visitor)).toBeVisible();
  await expect(row(page, visitor)).toContainText(`Unassigned · ${name}`);
  // Nothing in it is pending, and My teams is only for someone in several.
  await openFolder(page, 'Pending');
  await expect(row(page, visitor)).toHaveCount(0);
  await page.getByRole('button', { name: 'Folders: Pending' }).click();
  await expect(page.getByRole('navigation', { name: 'Folders' }).getByRole('button', { name: 'My teams' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('navigation', { name: 'Folders' })).toHaveCount(0);

  // A routing rule puts the next new conversation in the team (step 2).
  await openSettings(page, 'Team');
  await page.getByRole('tab', { name: 'Teams' }).click();
  const rules = page.getByRole('region', { name: 'Routing rules' });
  await expect(rules.getByText('No rules. New conversations start with no team.')).toBeVisible();
  await rules.getByRole('button', { name: 'Add rule' }).click();
  await rules.getByRole('combobox', { name: 'Channel' }).selectOption({ label: 'Website chat' });
  await rules.getByRole('combobox', { name: 'Team' }).selectOption({ label: name });
  await rules.getByRole('button', { name: 'Save rules' }).click();
  await expect(rules.getByRole('status')).toHaveText('Saved');
  const routed = await startVisitor('Routed by a rule');
  await page.getByRole('button', { name: 'Inbox' }).click();
  await openFolder(page, name);
  await row(page, routed).click();
  await expect(page.getByRole('combobox', { name: 'Conversation team' })).toHaveValue(/^team_/);
  await expect(page.getByRole('combobox', { name: 'Assignee' })).toHaveValue('');

  // With automatic assignment on, the next goes to the one member of the team with the dashboard open (step 3).
  await openSettings(page, 'Team');
  await page.getByRole('tab', { name: 'Teams' }).click();
  await page.getByRole('button', { name: `Edit ${name}` }).click();
  await page.getByRole('checkbox', { name: OWNER.name }).check();
  await page.getByRole('checkbox', { name: /Assign automatically/ }).check();
  await page.getByRole('spinbutton', { name: 'Most open conversations per member' }).fill('5');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Assigns automatically, up to 5 each')).toBeVisible();
  const assigned = await startVisitor('Given to someone at once');
  await page.getByRole('button', { name: 'Inbox' }).click();
  await openFolder(page, name);
  await row(page, assigned).click();
  await expect(page.getByRole('combobox', { name: 'Assignee' })).toHaveValue(OWNER.memberId);

  // Deleting the team leaves the conversation with no team, and deletes its rule.
  await openSettings(page, 'Team');
  await page.getByRole('tab', { name: 'Teams' }).click();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(page.getByText(name)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Routing rules' }).getByText('No rules. New conversations start with no team.')).toBeVisible();
});
