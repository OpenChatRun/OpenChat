/**
 * Automated accessibility checks: axe-core against WCAG 2.2 A and AA on each screen, in light and dark. Axe finds
 * about a third of real problems, so docs/architecture/accessibility.md lists what was checked by hand too.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { HELP_ARTICLE, HELP_WEBSITE_KEY, OWNER, SITE_ORIGIN, STYLED_WEBSITE_KEY, WEBSITE_KEY } from './fixtures';
import { newConversation, nextIp, openSettings, signIn } from './helpers';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function violations(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(TAGS);
  if (include) builder.include(include);
  const { violations } = await builder.analyze();
  return violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target.join(' ')).slice(0, 5), help: v.help }));
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} mode`, () => {
    test.use({ colorScheme: scheme });

    test('the sign-in and password pages', async ({ page }) => {
      await page.context().setExtraHTTPHeaders({ 'cf-connecting-ip': nextIp() });
      await page.goto('/');
      await expect(page.getByRole('button', { name: 'Email me a code' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.getByRole('button', { name: 'Use a password instead' }).click();
      await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.goto('/forgot-password');
      await expect(page.getByRole('heading').first()).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test('the inbox, with a conversation open', async ({ page }) => {
      await signIn(page, OWNER);
      const id = await newConversation('Can everyone read this?');
      await page.getByRole('button', { name: new RegExp(`Visitor ${id.slice(-6)}`) }).click();
      await expect(page.getByRole('list', { name: 'Messages' })).toContainText('Can everyone read this?');
      expect(await violations(page)).toEqual([]);
      await page.getByRole('button', { name: 'Folders: All open' }).click();
      await expect(page.getByRole('navigation', { name: 'Folders' })).toBeVisible();
      // Only the menu: it covers part of the list behind it, as a menu does.
      expect(await violations(page, '#inbox-folders')).toEqual([]);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Emoji' }).click();
      expect(await violations(page)).toEqual([]);
      await page.getByRole('button', { name: 'Search or go to' }).click();
      await page.getByRole('combobox', { name: 'Search or go to' }).fill('a');
      await expect(page.getByRole('option').first()).toBeVisible();
      expect(await violations(page, 'dialog')).toEqual([]);
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1500, height: 900 });
      await expect(page.getByRole('navigation', { name: 'Folders' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    // Each waits for something only the loaded screen has. The dashboard keeps a socket open, so the network is never idle.
    const sections = { Websites: (p: Page) => p.getByRole('heading', { name: 'Shop' }), Team: (p: Page) => p.getByRole('listitem').filter({ hasText: OWNER.email }), Notifications: (p: Page) => p.getByRole('region', { name: 'Notifications' }), WhatsApp: (p: Page) => p.getByRole('button', { name: 'Settings for Shop' }), 'Reply emails': (p: Page) => p.getByRole('region', { name: 'Follow-up emails' }) };
    for (const [section, loaded] of Object.entries(sections)) {
      test(`the ${section} section`, async ({ page }) => {
        await signIn(page, OWNER);
        await openSettings(page, section);
        await expect(loaded(page).first()).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });
    }

    test('the dashboard', async ({ page }) => {
      await signIn(page, OWNER);
      await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
      await expect(page.getByRole('region', { name: 'In the inbox now' }).getByRole('button', { name: /^Open \d/ })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Last 7 days' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    test('a member’s settings', async ({ page }) => {
      await signIn(page, OWNER);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Your availability' })).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    const admin = { Accounts: (p: Page) => p.getByRole('listitem').filter({ hasText: OWNER.email }), Workspaces: (p: Page) => p.getByRole('region', { name: 'Retention' }), 'Failed jobs': (p: Page) => p.getByRole('region', { name: 'Failed jobs' }).getByRole('listitem').or(p.getByText('No failed jobs.')), 'Audit log': (p: Page) => p.getByRole('region', { name: 'Audit log' }).getByRole('listitem').or(p.getByText('Nothing recorded yet.')) };
    for (const [name, loaded] of Object.entries(admin)) {
      test(`the ${name} page`, async ({ page }) => {
        await signIn(page, OWNER);
        await openSettings(page, name);
        await expect(loaded(page).first()).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });
    }

    test('the Accounts page, with a person open', async ({ page }) => {
      await signIn(page, OWNER);
      await openSettings(page, 'Accounts');
      const row = page.getByRole('listitem').filter({ hasText: OWNER.email }).locator('button[aria-expanded]');
      await row.click();
      await expect(row).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator(`[id="${await row.getAttribute('aria-controls')}"]`).getByRole('combobox').first()).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });

    for (const [name, key] of [['plain', WEBSITE_KEY], ['styled, asking for an email first', STYLED_WEBSITE_KEY], ['with a Help tab', HELP_WEBSITE_KEY]] as const) {
      test(`the widget, ${name}`, async ({ browser }) => {
        const context = await browser.newContext({ colorScheme: scheme, extraHTTPHeaders: { 'cf-connecting-ip': nextIp() } });
        await context.route(`${SITE_ORIGIN}/**`, (route) =>
          route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><title>Shop</title></head><body><main><h1>Shop</h1></main><script src="${BASE_URL}/widget/widget.js" data-website-key="${key}" async></script></body></html>` }),
        );
        const page = await context.newPage();
        await page.goto(`${SITE_ORIGIN}/`);
        const launcher = page.locator('#openchat-widget .oc-launcher');
        await expect(launcher).toBeVisible();
        expect(await violations(page, '#openchat-widget')).toEqual([]);
        await launcher.click();
        await expect(page.getByRole('dialog', { name: 'Chat' })).toBeVisible();
        // Contrast is only meaningful once the panel has faded in.
        await page.waitForFunction(() => (document.getElementById('openchat-widget')?.shadowRoot?.getAnimations() ?? []).every((a) => a.playState === 'finished'));
        expect(await violations(page, '#openchat-widget')).toEqual([]);
        if (key === HELP_WEBSITE_KEY) {
          await page.getByRole('button', { name: new RegExp(HELP_ARTICLE.title) }).click();
          await expect(page.getByRole('heading', { name: HELP_ARTICLE.title })).toBeVisible();
          expect(await violations(page, '#openchat-widget')).toEqual([]);
        }
        await context.close();
      });
    }
  });
}

// The widget is a guest on a page that has landmarks of its own. A second banner there is one too many, and this is
// a best practice rather than a WCAG rule, so the checks above do not look for it.
test('the open widget adds no second banner to the page it is on', async ({ browser }) => {
  const context = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': nextIp() } });
  await context.route(`${SITE_ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><title>Shop</title></head><body><header>Shop</header><main><h1>Shop</h1></main><footer>Shop</footer><script src="${BASE_URL}/widget/widget.js" data-website-key="${HELP_WEBSITE_KEY}" async></script></body></html>` }),
  );
  const page = await context.newPage();
  await page.goto(`${SITE_ORIGIN}/`);
  await page.locator('#openchat-widget .oc-launcher').click();
  await expect(page.getByRole('dialog', { name: 'Chat' })).toBeVisible();
  const { violations: found } = await new AxeBuilder({ page }).withRules(['landmark-no-duplicate-banner', 'landmark-no-duplicate-contentinfo', 'landmark-no-duplicate-main', 'landmark-unique']).analyze();
  expect(found.map(({ id, nodes }) => ({ id, at: nodes.map((node) => node.target.join(' ')) }))).toEqual([]);
  await context.close();
});

// WCAG 1.4.10: at 320 CSS pixels wide, which is 1280 at 400% zoom, nothing scrolls sideways.
test('every dashboard screen fits 320 pixels without scrolling sideways', async ({ page }) => {
  await signIn(page, OWNER);
  await page.setViewportSize({ width: 320, height: 700 });
  const fits = async (screen: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth), screen).toBeLessThanOrEqual(320);
  await expect(page.getByRole('main')).toBeVisible();
  await fits('inbox');
  for (const section of ['Dashboard', 'Assistant', 'Automations', 'Contacts', 'Analytics', 'Help centre']) {
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: section, exact: true }).click();
    await page.waitForTimeout(400);
    await fits(section);
  }
  for (const name of ['Profile', 'Notifications', 'Websites', 'WhatsApp', 'Team', 'Response times', 'Reply emails', 'Integrations', 'Accounts', 'Workspaces', 'Failed jobs', 'Audit log']) {
    await openSettings(page, name);
    await page.waitForTimeout(400);
    await fits(name);
  }
});

test('a chosen theme wins over the device’s, and is remembered', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await signIn(page, OWNER);
  const body = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(await body()).not.toBe('rgb(0, 0, 0)');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('combobox', { name: 'Theme' }).selectOption('dark');
  await expect.poll(body).toBe('rgb(0, 0, 0)');
  // Buttons and boxes fade to their new colours for a moment. What they settle on is what is checked.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((animation) => animation.finished)));
  expect(await violations(page)).toEqual([]);
  await page.reload();
  await expect.poll(body).toBe('rgb(0, 0, 0)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption('light');
  await expect.poll(body).not.toBe('rgb(0, 0, 0)');
  await page.getByRole('combobox', { name: 'Theme' }).selectOption('system');
  await expect.poll(body).toBe('rgb(0, 0, 0)');
});
