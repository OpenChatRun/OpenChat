import { expect, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { PASSWORD, SITE_ORIGIN, WEBSITE_KEY } from './fixtures';

let ips = 0;
/** Its own address each time, so that sign-in limits never decide a result here. */
export const nextIp = () => `198.51.100.${++ips % 250}`;

export async function signIn(page: Page, who: { email: string }) {
  await page.context().setExtraHTTPHeaders({ 'cf-connecting-ip': nextIp() });
  await page.goto('/');
  // A code by email comes first (ADR-0025); the fixtures sign in with a password.
  await page.getByRole('button', { name: 'Use a password instead' }).click();
  await page.getByLabel('Email').fill(who.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('region', { name: 'Conversations' })).toBeVisible();
}

/** A page under Settings, by its name in the settings menu, which a narrow screen keeps behind a button. */
export async function openSettings(page: Page, name: string) {
  const menu = page.getByRole('navigation', { name: 'Settings', exact: true });
  const folded = page.getByRole('button', { name: 'Settings menu' });
  const rail = page.getByRole('navigation', { name: 'Sections' });
  // Just after a load, the rail has no sections until the account is known, and the menu is not there yet.
  await expect(rail.getByRole('button', { name: 'Inbox', exact: true })).toBeVisible();
  const settings = rail.getByRole('button', { name: 'Settings', exact: true });
  if ((await settings.getAttribute('aria-current')) !== 'page') await settings.click();
  await expect(menu.or(folded).first()).toBeVisible();
  if (!(await menu.isVisible())) await folded.click();
  await menu.getByRole('button', { name, exact: true }).click();
}

/** One of the inbox's folders, by name. A window narrower than 1400px keeps them behind a button that names the open one. */
export async function openFolder(page: Page, name: string) {
  const menu = page.getByRole('navigation', { name: 'Folders', exact: true });
  if (!(await menu.isVisible())) await page.getByRole('button', { name: /^Folders:/ }).click();
  await menu.getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( ?\\d+)?$`) }).click();
}

/** A visitor's conversation, made through the API: this file is about how the team hears of it. */
export async function newConversation(content: string): Promise<string> {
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
