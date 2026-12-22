import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { OWNER, SITE_ORIGIN, WEBSITE_KEY } from './fixtures';
import { nextIp, openFolder, openSettings, signIn } from './helpers';

const headers = (token?: string) => ({ origin: SITE_ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': nextIp(), ...(token ? { authorization: `Bearer ${token}` } : {}) });

/** A visitor's conversation, played through the API. Returns its ID. */
async function startVisitor(): Promise<string> {
  const post = async (path: string, token: string | undefined, body: unknown) => {
    const response = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers: headers(token), body: JSON.stringify(body) });
    expect(response.status, path).toBeLessThan(300);
    return (await response.json()) as Record<string, string>;
  };
  const { accessToken } = await post('/api/v1/widget/sessions', undefined, { websiteKey: WEBSITE_KEY });
  const { id } = await post('/api/v1/widget/conversations', accessToken, { clientMessageId: crypto.randomUUID(), content: 'When will my order arrive?' });
  return id!;
}

/**
 * ADR-0041 step 1: a supervisor adds an urgent-only target on the Targets tab; an urgent conversation then shows its
 * first reply due, in the list, beside it, and under Due soonest. The target is deleted at the end, so no other test
 * sees clocks.
 */
test('a supervisor sets a response-time target and the inbox shows the conversation due', async ({ page }) => {
  await signIn(page, OWNER);
  await openSettings(page, 'Response times');
  await page.getByRole('button', { name: 'New target' }).click();
  const name = `Urgent ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New target' });
  await form.getByLabel('Target name').fill(name);
  await form.getByRole('spinbutton', { name: 'First reply' }).fill('2');
  await form.getByRole('combobox', { name: 'Unit for First reply' }).selectOption('hours');
  await form.getByRole('spinbutton', { name: 'Next reply' }).fill('');
  await form.getByRole('checkbox', { name: 'Urgent' }).check();
  await form.getByRole('button', { name: 'Save' }).click();
  const row = page.getByRole('list', { name: 'Response-time targets, in the order they apply' }).getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('First reply within 2 hours. For Urgent.');

  try {
    // With no name, the inbox calls it by the end of its ID.
    const contact = `Visitor ${(await startVisitor()).slice(-6)}`;
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Inbox', exact: true }).click();
    const list = page.getByRole('region', { name: 'Conversations' });
    await list.getByRole('button', { name: new RegExp(contact) }).click();
    // Not urgent yet: no target covers it.
    await expect(page.getByRole('region', { name: 'Response times' })).toHaveCount(0);
    await page.getByLabel('Priority').selectOption('urgent');
    const card = page.getByRole('region', { name: 'Response times' });
    await expect(card).toContainText(name, { timeout: 15_000 });
    await expect(card).toContainText(/First reply\s*Due in 2 hours/);
    await expect(list.getByRole('button', { name: new RegExp(contact) })).toContainText('Due in 2 hours');
    // The mark is under the name, which stays whole.
    expect(await list.getByText(contact, { exact: true }).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await list.getByRole('combobox', { name: 'Order' }).selectOption('due');
    await expect(list.getByRole('button', { name: new RegExp(contact) })).toBeVisible();
    await openFolder(page, 'Overdue');
    await expect(list.getByRole('button', { name: new RegExp(contact) })).toHaveCount(0);
    await openFolder(page, 'All open');
    await list.getByRole('combobox', { name: 'Order' }).selectOption('recent');
  } finally {
    await openSettings(page, 'Response times');
    page.once('dialog', (dialog) => void dialog.accept());
    await row.getByRole('button', { name: `Delete ${name}` }).click();
    await expect(row).toHaveCount(0);
  }
});
