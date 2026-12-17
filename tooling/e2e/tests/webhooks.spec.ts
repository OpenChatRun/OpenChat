import { expect, test } from '@playwright/test';
import { OWNER } from './fixtures';
import { signIn } from './helpers';

/** ADR-0033 step 2: a supervisor adds a webhook, sees its secret once, sends a test event and reads the attempt. */
test('a supervisor adds a webhook, sends it a test event, reads the attempt, and deletes it', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Integrations', exact: true }).click();
  const hooks = page.getByRole('region', { name: 'Webhooks' });
  await hooks.getByRole('button', { name: 'Add a webhook' }).click();
  // Not HTTPS: refused with a reason.
  await hooks.getByLabel('Address (https)').fill('https://localhost/in');
  await hooks.getByRole('button', { name: 'Save' }).click();
  await expect(hooks.getByRole('alert')).toContainText('must be on the internet');

  const url = `https://hooks.example.net/e2e-${Date.now()}`;
  await hooks.getByLabel('Address (https)').fill(url);
  await hooks.getByLabel('Include internal notes').check();
  await hooks.getByRole('button', { name: 'Save' }).click();
  const secret = (await hooks.locator('code').textContent()) ?? '';
  expect(secret).toMatch(/^ocw_/);
  await hooks.getByRole('button', { name: 'Done' }).click();

  const row = hooks.getByRole('listitem').filter({ hasText: url });
  await expect(row).toContainText('On');
  await expect(row).toContainText('New conversation, New message');
  await row.getByRole('button', { name: 'Send a test event' }).click();
  await expect(row.getByRole('status')).toContainText('Test event sent');
  const attempts = row.getByRole('region', { name: 'Recent attempts' });
  // The local Worker cannot reach the address, so the attempt is recorded as failed, with why.
  await expect(attempts.getByRole('listitem').filter({ hasText: 'ping' })).toBeVisible({ timeout: 30_000 });

  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Delete ${url}` }).click();
  await expect(row).toHaveCount(0);
});
