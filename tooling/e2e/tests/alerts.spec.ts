import { expect, test, type Page } from '@playwright/test';
import { AGENT, OWNER } from './fixtures';
import { newConversation, openFolder, openSettings, signIn } from './helpers';


type Shown = { title: string; body: string };
const shown = (page: Page) => page.evaluate(() => (window as unknown as { __shown: Shown[] }).__shown);

/** Records notifications instead of showing them, for a window that is or is not the one in front. */
async function watchNotifications(page: Page, { focused, permission = 'granted' }: { focused: boolean; permission?: string }) {
  await page.addInitScript(
    ([focus, granted]) => {
      const record: Shown[] = [];
      class Fake {
        static permission = granted;
        static requestPermission = () => Promise.resolve((Fake.permission = 'granted'));
        onclick: (() => void) | null = null;
        constructor(title: string, options: { body: string }) {
          record.push({ title, body: options.body });
          (window as unknown as { __last: Fake }).__last = this;
        }
        close() {}
      }
      Object.assign(window, { Notification: Fake, __shown: record });
      document.hasFocus = () => focus as boolean;
    },
    [focused, permission] as const,
  );
}

test('a new message is announced on any page, counted on the rail and in the title, and opens from the notification', async ({ page }) => {
  await watchNotifications(page, { focused: false });
  // Other tests may have left some unread, so the title's first number need not include the new one yet.
  const counted = page.waitForResponse((response) => response.url().endsWith('/inbox-summary') && response.ok());
  await signIn(page, OWNER);
  const { unread } = (await (await counted).json()) as { unread: number };
  const titled = (count: number) => (count > 0 ? `(${count}) OpenChat` : 'OpenChat');
  await openSettings(page, 'Websites');
  await expect(page.getByRole('heading', { level: 1, name: 'Websites' })).toBeVisible();
  const id = await newConversation('Is my order on its way?');
  await expect.poll(() => shown(page)).toEqual([{ title: `Visitor ${id.slice(-6)}`, body: 'Is my order on its way?' }]);
  await expect(page).toHaveTitle(titled(unread + 1));
  await expect(page.getByRole('button', { name: 'Inbox', exact: true })).toHaveAccessibleDescription(/\d+ unread/);
  await page.evaluate(() => (window as unknown as { __last: { onclick: () => void } }).__last.onclick());
  await expect(page).toHaveURL(new RegExp(`/inbox/${id}$`));
  await expect(page.getByRole('list', { name: 'Messages' })).toContainText('Is my order on its way?');
  // Opened, so it is read, and no longer counted.
  await expect(page).toHaveTitle(titled(unread));
});

test('nothing is shown over the dashboard while it is the window in front', async ({ page }) => {
  await watchNotifications(page, { focused: true });
  await signIn(page, OWNER);
  const id = await newConversation('Hello there');
  await expect(page.getByRole('button', { name: new RegExp(`Visitor ${id.slice(-6)}`) })).toBeVisible();
  await expect(page).toHaveTitle(/^\(\d+\)/);
  expect(await shown(page)).toEqual([]);
});

test('the inbox offers notifications once, and Settings turns them off', async ({ page }) => {
  await watchNotifications(page, { focused: false, permission: 'default' });
  await signIn(page, AGENT);
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0);
  await openSettings(page, 'Notifications');
  const section = page.getByRole('region', { name: 'Notifications' });
  const browser = section.getByLabel('Show browser notifications');
  await expect(browser).toBeChecked();
  await section.getByRole('button', { name: 'Try it' }).click();
  expect(await shown(page)).toEqual([{ title: 'OpenChat', body: 'Notifications are working.' }]);
  await browser.uncheck();
  const id = await newConversation('Quietly');
  await page.getByRole('button', { name: 'Inbox', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(`Visitor ${id.slice(-6)}`) })).toBeVisible();
  expect(await shown(page)).toHaveLength(1);
});

test('one click resolves and reopens, and a number on the Dashboard opens what it counted', async ({ page }) => {
  await signIn(page, OWNER);
  const id = await newConversation('Please close this');
  const entry = page.getByRole('button', { name: new RegExp(`Visitor ${id.slice(-6)}`) });
  await entry.click();
  await expect(page.getByRole('list', { name: 'Messages' })).toContainText('Today');
  await page.getByRole('button', { name: 'Resolve', exact: true }).click();
  await expect(page.getByLabel('Conversation status')).toHaveValue('resolved');
  await expect(entry).toHaveCount(0);
  await page.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(page.getByLabel('Conversation status')).toHaveValue('open');

  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('button', { name: /^Unassigned/ }).click();
  await expect(page.getByRole('button', { name: 'Folders: Unassigned' })).toBeVisible();
  await expect(entry).toBeVisible();
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('button', { name: /^Pending/ }).click();
  await expect(page.getByRole('button', { name: 'Folders: Pending' })).toBeVisible();
});

test('pages fill the window beside the rail', async ({ page }) => {
  await page.setViewportSize({ width: 1720, height: 1000 });
  await signIn(page, OWNER);
  const rail = (await page.locator('aside').first().boundingBox())!;
  const fills = async (name: string, start: number) => {
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    const main = (await page.getByRole('main').boundingBox())!;
    expect(Math.round(main.x), name).toBe(Math.round(start));
    expect(Math.round(main.x + main.width), name).toBe(1720);
  };
  for (const name of ['Inbox', 'Analytics', 'Contacts']) {
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name, exact: true }).click();
    await fills(name, rail.width);
  }
  for (const name of ['Team', 'Websites', 'Accounts']) {
    await openSettings(page, name);
    const menu = (await page.getByRole('navigation', { name: 'Settings', exact: true }).locator('..').boundingBox())!;
    await fills(name, menu.x + menu.width);
  }
});

test('the folders count what is in them, beside the list on a wide screen and in a menu on a narrower one', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 900 });
  await signIn(page, OWNER);
  const folders = page.getByRole('navigation', { name: 'Folders' });
  const count = async (name: string) => Number((await folders.getByRole('button', { name: new RegExp(`^${name}`) }).innerText()).replace(/\D/g, '') || 0);
  await expect(folders.getByRole('button', { name: /^All open/ })).toHaveAttribute('aria-current', 'true');
  const colour = (name: RegExp) => folders.getByRole('button', { name }).evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await colour(/^All open/)).not.toBe(await colour(/^Resolved/));
  // No target is set, so there is no Overdue.
  await expect(folders.getByRole('button', { name: /^Overdue/ })).toHaveCount(0);
  await expect.poll(() => count('All open')).toBeGreaterThan(0);
  const [mine, unassigned] = [await count('Assigned to you'), await count('Unassigned')];

  const id = await newConversation('Which folder am I in?');
  const entry = page.getByRole('button', { name: new RegExp(`Visitor ${id.slice(-6)}`) });
  await expect.poll(() => count('Unassigned')).toBe(unassigned + 1);
  await expect(entry).toContainText('Unassigned');
  await entry.click();
  await page.getByLabel('Assignee').selectOption({ label: OWNER.name });
  await expect.poll(() => count('Assigned to you')).toBe(mine + 1);
  await expect(entry).toContainText('You');
  await openFolder(page, 'Unassigned');
  await expect(entry).toHaveCount(0);
  await openFolder(page, 'Assigned to you');
  await expect(entry).toBeVisible();

  // A search is in every folder, so none is marked, and choosing one ends the search.
  const search = page.getByRole('searchbox', { name: 'Search names, emails and messages' });
  await search.fill('Which folder');
  await expect(folders.locator('[aria-current]')).toHaveCount(0);
  await openFolder(page, 'Resolved');
  await expect(search).toHaveValue('');
  await expect(entry).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(folders).toBeHidden();
  await page.getByRole('button', { name: 'Folders: Resolved' }).click();
  await expect(folders).toBeVisible();
  await page.mouse.click(1000, 400);
  await expect(folders).toHaveCount(0);
});

test('the setup checklist ticks itself, leads to each setting, and can be hidden and shown again', async ({ page }) => {
  await signIn(page, OWNER);
  await newConversation('A first conversation');
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  const list = page.getByRole('region', { name: 'Get OpenChat ready' });
  const step = (name: string) => list.getByRole('listitem').filter({ hasText: name });
  await expect(step('Invite your team')).toContainText('Done');
  await expect(step('Connect another channel')).toContainText('Optional');
  await expect(page.getByRole('button', { name: 'Dashboard', exact: true })).toHaveAccessibleDescription(/steps left: \d/);

  await step('Set your opening hours').getByRole('button', { name: 'Set hours' }).click();
  await expect(page.getByRole('tab', { name: 'Opening hours' })).toHaveAttribute('aria-selected', 'true');
  // Back in the list of websites, the checklist's choice is over.
  await page.getByRole('button', { name: 'All websites' }).click();
  await expect(page.getByRole('button', { name: /^Settings for / }).first()).toBeVisible();

  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await list.getByRole('button', { name: 'Hide' }).click();
  await expect(list).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dashboard', exact: true })).not.toHaveAccessibleDescription(/left/);
  await page.reload();
  await expect(page.getByRole('region', { name: 'In the inbox now' })).toBeVisible();
  await expect(list).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Show the checklist' }).click();
  await expect(list).toBeVisible();
});

test('someone who cannot set anything up sees no checklist', async ({ page }) => {
  await signIn(page, AGENT);
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await expect(page.getByRole('region', { name: 'In the inbox now' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Get OpenChat ready' })).toHaveCount(0);
});

test('a colleague named in an internal note is told, though the conversation is not theirs', async ({ page, browser }) => {
  const id = await newConversation('Do you have spare lids?');
  await signIn(page, OWNER);
  await page.goto(`/inbox/${id}`);
  const context = await browser.newContext();
  const colleague = await context.newPage();
  try {
    await watchNotifications(colleague, { focused: false });
    const socket = colleague.waitForEvent('websocket');
    await signIn(colleague, AGENT);
    await (await socket).waitForEvent('framereceived');

    await page.getByRole('button', { name: 'Internal note', exact: true }).click();
    const note = page.getByRole('textbox', { name: 'Internal note' });
    await page.getByRole('button', { name: 'Mention' }).click();
    await expect(page.getByRole('listbox', { name: 'Who to mention' }).getByRole('option').first()).toBeVisible();
    await note.pressSequentially('and');
    await expect(page.getByRole('listbox', { name: 'Who to mention' }).getByRole('option', { name: 'Andy Agent' })).toHaveAttribute('aria-selected', 'true');
    // Picks the name, and does not send.
    await note.press('Enter');
    await expect(note).toHaveValue('@Andy Agent ');
    await note.pressSequentially('do we have spare lids?');
    await note.press('Enter');
    const log = page.getByRole('list', { name: 'Messages' });
    await expect(log.locator('strong', { hasText: '@Andy Agent' })).toBeVisible();
    await expect(log.getByText('Notified: Andy Agent')).toBeVisible();
    await expect.poll(async () => (await shown(colleague)).map((n) => n.title)).toContain('Olive Owner mentioned you');
  } finally {
    await context.close();
  }
});

test('what waits in another workspace is counted on the workspace switcher, and is gone once that one is opened', async ({ page }) => {
  // A second workspace only in the answers, because a real one would stay for the tests that follow.
  await page.route('**/api/v1/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const me = (await response.json()) as { memberships: { memberId: string; workspace: { id: string; name: string } }[] };
    const [first] = me.memberships;
    await route.fulfill({ response, json: { ...me, memberships: [first, { ...first, memberId: 'mem_other', workspace: { ...first!.workspace, id: 'wsp_other', name: 'Other' } }] } });
  });
  await page.route('**/api/v1/workspaces/wsp_other/inbox-summary', (route) => route.fulfill({ json: { open: 4, unassigned: 0, mine: 0, pending: 0, unread: 3, overdue: null, spam: 0, teams: [], websites: [] } }));
  await signIn(page, OWNER);
  const switcher = page.getByRole('combobox', { name: 'Workspace', exact: true });
  await expect(switcher).toHaveAccessibleDescription('Unread in your other workspaces: 3');
  await expect(switcher.getByRole('option')).toHaveText(['E2E', 'Other (3 unread)']);
  await switcher.selectOption('wsp_other');
  // It is the one on screen now, so its count is the inbox's.
  await expect(page.getByRole('button', { name: 'Inbox', exact: true })).toHaveAccessibleDescription('3 unread');
  await expect(switcher.getByRole('option').nth(1)).toHaveText('Other');
});
