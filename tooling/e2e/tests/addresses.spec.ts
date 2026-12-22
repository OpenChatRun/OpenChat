import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { AGENT, OWNER, SITE_ORIGIN, WEBSITE_KEY } from './fixtures';
import { nextIp, openSettings, signIn } from './helpers';

/** A visitor's conversation, made through the API: this file is about the dashboard's addresses. */
async function newConversation(): Promise<string> {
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
  const { id } = await post('/api/v1/widget/conversations', { clientMessageId: crypto.randomUUID(), content: 'Where is my order?' }, accessToken);
  return id!;
}

test('each page has its own address, which a refresh and the back button keep', async ({ page }) => {
  await signIn(page, OWNER);

  await openSettings(page, 'Websites');
  await expect(page).toHaveURL(/\/websites$/);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Websites' })).toBeVisible();

  await openSettings(page, 'Workspaces');
  await expect(page).toHaveURL(/\/admin\/workspaces$/);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();

  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: 'Websites' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();

  // The help centre's own pages are at /help/, so the dashboard's Help page is elsewhere.
  await page.goto('/help-centre');
  await expect(page.getByRole('heading', { level: 1, name: 'Help centre' })).toBeVisible();
});

test('settings are one menu, whose pages keep the addresses they had', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Settings', exact: true }).click();
  const menu = page.getByRole('navigation', { name: 'Settings', exact: true });
  await expect(menu.getByRole('group')).toHaveCount(4);
  await expect(menu.getByRole('button', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
  for (const [name, path] of [['Team', '/members'], ['Reply emails', '/email'], ['Integrations', '/integrations'], ['Accounts', '/admin/people'], ['WhatsApp', '/settings/whatsapp'], ['Response times', '/settings/response-times']] as const) {
    await openSettings(page, name);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(menu.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
  }
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Response times' })).toBeVisible();
});

test('a channel has one page for every website', async ({ page }) => {
  await signIn(page, OWNER);
  await openSettings(page, 'Telegram');
  const shop = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Shop', exact: true }) });
  await expect(shop).toContainText('Not connected');
  await shop.getByRole('button', { name: 'Settings for Shop' }).click();
  await expect(shop.getByRole('textbox').first()).toBeVisible();
});

test('a search typed on Contacts stays when its tabs appear', async ({ page }) => {
  await signIn(page, OWNER);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/v1\/workspaces\/[^/]+\/websites$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/contacts');
  const search = page.getByRole('region', { name: 'Contacts' }).getByRole('searchbox');
  await search.fill('parcel');
  await expect(page.getByRole('tab', { name: 'On your site now' })).toHaveCount(0);
  release();
  await expect(page.getByRole('tab', { name: 'On your site now' })).toBeVisible();
  await expect(search).toHaveValue('parcel');
});

test('a settings address shows someone who may not open it their own settings', async ({ page }) => {
  await signIn(page, AGENT);
  for (const path of ['/settings/whatsapp', '/settings/response-times']) {
    await page.goto(path);
    await expect(page.getByRole('region', { name: 'Profile' })).toBeVisible();
  }
});

test('an open conversation has its own address', async ({ page }) => {
  const conversationId = await newConversation();
  await signIn(page, OWNER);
  await page.getByRole('button', { name: new RegExp(`Visitor ${conversationId.slice(-6)}`) }).click();
  await expect(page).toHaveURL(new RegExp(`/inbox/${conversationId}$`));
  await page.reload();
  await expect(page.getByRole('list', { name: 'Messages' }).getByText('Where is my order?')).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('list', { name: 'Messages' })).toHaveCount(0);
});

test('an admin page address shows someone who is not an admin the inbox', async ({ page }) => {
  await signIn(page, AGENT);
  await page.goto('/admin/people');
  await expect(page.getByRole('region', { name: 'Conversations' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toHaveCount(0);
});
