/** The dashboard's languages. See docs/architecture/dashboard.md#languages. */
import { expect, test } from '@playwright/test';
import { nextIp, signIn } from './helpers';
import { OWNER } from './fixtures';

test.describe('languages', () => {
  test.use({ locale: 'de-DE' });

  test('speaks the browser’s language, and keeps the one chosen instead', async ({ page }) => {
    await page.context().setExtraHTTPHeaders({ 'cf-connecting-ip': nextIp() });
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    await expect(page.getByRole('button', { name: 'Code per E-Mail senden' })).toBeVisible();

    await page.getByRole('combobox', { name: 'Sprache' }).selectOption('ja');
    await expect(page.getByRole('button', { name: 'コードをメールで受け取る' })).toBeVisible();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');

    await page.getByRole('combobox', { name: '言語' }).selectOption('en');
    await signIn(page, OWNER);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Language' })).toHaveValue('en');
  });

  test('in Arabic the whole dashboard reads right to left, with the sections down the right (ADR-0035)', async ({ page }) => {
    await page.context().setExtraHTTPHeaders({ 'cf-connecting-ip': nextIp() });
    await page.goto('/');
    await page.getByRole('combobox', { name: 'Sprache' }).selectOption('en');
    await signIn(page, OWNER);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('combobox', { name: 'Language' }).selectOption('ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    const rail = (await page.locator('aside').first().boundingBox())!;
    expect(rail.x).toBeGreaterThan(page.viewportSize()!.width / 2);

    // Back to English, which the server keeps for the owner, as the other tests expect.
    await page.locator('select:has(option[value="ar"])').first().selectOption('en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });
});
