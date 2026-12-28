import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { AGENT, OWNER, WORKSPACE_ID } from './fixtures';
import { nextIp, openSettings, signIn } from './helpers';

/** ADR-0033 step 1: a member makes a key on the Integrations page, sees it once, uses it, and revokes it. */
test('a member makes an API key, uses it once shown, and revokes it', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await signIn(page, AGENT);
  await openSettings(page, 'Integrations');
  const keys = page.getByRole('region', { name: 'API keys' });
  const name = `Browser test ${Date.now()}`;
  await keys.getByLabel('Name').fill(name);
  await keys.getByLabel('Access').selectOption({ label: 'Read only' });
  await keys.getByRole('button', { name: 'Make a key' }).click();

  const secret = (await keys.locator('code').textContent()) ?? '';
  expect(secret).toMatch(/^ock_/);
  await keys.getByRole('button', { name: 'Copy' }).click();
  await expect(keys.getByRole('button', { name: 'Copied' })).toBeVisible();
  await keys.getByRole('button', { name: 'Done' }).click();
  await expect(keys.locator('code')).toHaveCount(0);
  const row = keys.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText(secret.slice(0, 12));
  await expect(row).toContainText('Read only');
  await expect(row).not.toContainText(secret);

  const use = () => fetch(`${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}`, { headers: { authorization: `Bearer ${secret}`, 'cf-connecting-ip': nextIp() } });
  expect((await use()).status).toBe(200);

  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Revoke ${name}` }).click();
  await expect(row).toHaveCount(0);
  expect((await use()).status).toBe(401);
});

test('lists a key made before the list had loaded', async ({ page }) => {
  // The first answer was read before the key was made, and arrives after it.
  let first = true;
  await page.route(/\/api-keys(\?|$)/, async (route) => {
    if (!first || route.request().method() !== 'GET') return route.fallback();
    first = false;
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.fulfill({ response }).catch(() => undefined);
  });
  await signIn(page, AGENT);
  await openSettings(page, 'Integrations');
  const keys = page.getByRole('region', { name: 'API keys' });
  const name = `Early key ${Date.now()}`;
  await keys.getByLabel('Name').fill(name);
  await keys.getByRole('button', { name: 'Make a key' }).click();
  await keys.getByRole('button', { name: 'Done' }).click();
  expect(first).toBe(false);
  const row = keys.getByRole('listitem').filter({ hasText: name });
  await expect(row).toBeVisible();
  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Revoke ${name}` }).click();
  await expect(row).toHaveCount(0);
});

test('says that a new password ends API keys, before and after it is chosen', async ({ page }) => {
  const warning = 'If you have made API keys, they stop working too.';
  await signIn(page, OWNER);
  await page.goto('/settings');
  await expect(page.getByRole('region', { name: 'Password' })).toContainText(warning);
  // The link itself comes by email, so the answer to it is the test's own.
  await page.route('**/api/v1/auth/password-reset/confirm', (route) => route.fulfill({ status: 204 }));
  await page.goto('/reset-password#token=from-the-email');
  await expect(page.getByText(warning)).toBeVisible();
  await page.getByLabel('New password').fill('a brand new password');
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByRole('status')).toContainText('API keys you had made no longer work.');
});
