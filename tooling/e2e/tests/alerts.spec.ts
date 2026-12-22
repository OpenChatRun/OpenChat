import { expect, test, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { AGENT, OWNER, SITE_ORIGIN, WEBSITE_KEY } from './fixtures';
import { nextIp, openSettings, signIn } from './helpers';

/** A visitor's conversation, made through the API: this file is about how the team hears of it. */
async function newConversation(content: string): Promise<string> {
  const post = async (path: string, body: unknown, token?: string) => {
    const response = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { origin: SITE_ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': nextIp(), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    expect(response.status, path).toBeLessThan(300);
    return (await response.json()) as Record<string, string>;
  };
  const { accessToken } = await post('/api/v1/widget/sessions', { websiteKey: WEBSITE_KEY });
  const { id } = await post('/api/v1/widget/conversations', { clientMessageId: crypto.randomUUID(), content }, accessToken);
  return id!;
}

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
  await signIn(page, OWNER);
  await openSettings(page, 'Websites');
  await expect(page.getByRole('heading', { level: 1, name: 'Websites' })).toBeVisible();
  const id = await newConversation('Is my order on its way?');
  await expect.poll(() => shown(page)).toEqual([{ title: `Visitor ${id.slice(-6)}`, body: 'Is my order on its way?' }]);
  await expect(page).toHaveTitle(/^\(\d+\) OpenChat$/);
  await expect(page.getByRole('button', { name: 'Inbox', exact: true })).toHaveAccessibleDescription(/\d+ unread/);
  const before = Number(/\d+/.exec(await page.title())![0]);
  await page.evaluate(() => (window as unknown as { __last: { onclick: () => void } }).__last.onclick());
  await expect(page).toHaveURL(new RegExp(`/inbox/${id}$`));
  await expect(page.getByRole('list', { name: 'Messages' })).toContainText('Is my order on its way?');
  // Opened, so it is read, and no longer counted.
  await expect.poll(async () => Number(/\d+/.exec(await page.title())?.[0] ?? 0)).toBe(before - 1);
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
  await expect(page.getByLabel('Assigned to')).toHaveValue('none');
  await expect(entry).toBeVisible();
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('button', { name: /^Pending/ }).click();
  await expect(page.getByLabel('Status', { exact: true })).toHaveValue('pending');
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
