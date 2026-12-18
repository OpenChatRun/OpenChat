import { expect, test } from '@playwright/test';
import { OWNER } from './fixtures';
import { signIn } from './helpers';

test('a supervisor can keep an address from being emailed', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Email', exact: true }).click();
  const address = `blocked-${Date.now()}@example.com`;
  const list = page.getByRole('region', { name: 'Addresses not to email' });
  await list.getByLabel('Email address').fill(address);
  await list.getByRole('button', { name: 'Add' }).click();
  const row = list.getByRole('listitem').filter({ hasText: address });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Remove' }).click();
  await expect(row).toBeHidden();
});

/** ADR-0040 step 2: follow-up emails are automation rules now; the Email tab points there. */
test('the Email tab points follow-up emails to Automations', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Email', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Follow-up emails' });
  await expect(panel).toContainText('Follow-up emails are automation rules now');
  await panel.getByRole('button', { name: 'Open Automations' }).click();
  await expect(page.getByRole('button', { name: 'New rule' })).toBeVisible();
});

test('a supervisor can turn replies by email off and change the wait', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Email', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Replies by email' });
  const toggle = panel.getByRole('checkbox', { name: /Email replies to visitors who have left/ });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await panel.getByLabel('Longest wait, in minutes').fill('15');
  await panel.getByRole('button', { name: 'Save' }).click();
  await page.reload();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Email', exact: true }).click();
  await expect(panel.getByLabel('Longest wait, in minutes')).toHaveValue('15');
  await expect(toggle).not.toBeChecked();
  // Back as it was, for the tests that share this workspace.
  await toggle.click();
  await expect(toggle).toBeChecked();
  await panel.getByLabel('Longest wait, in minutes').fill('5');
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel.getByRole('button', { name: 'Save' })).toBeDisabled();
});
