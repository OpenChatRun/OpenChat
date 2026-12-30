import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { OLD_CONVERSATION_ID, OWNER, PASSWORD, WORKSPACE_ID } from './fixtures';
import { nextIp, openSettings, signIn } from './helpers';

// Each of these changes a setting of the one workspace, and puts it back.
test.describe.configure({ mode: 'serial' });

test('an installation admin sets how long a workspace keeps closed conversations', async ({ page }) => {
  page.on('dialog', (dialog) => void dialog.accept());
  await signIn(page, OWNER);
  await openSettings(page, 'Workspaces');
  const retention = page.getByRole('region', { name: 'Retention' });
  const select = retention.getByLabel('Keep closed conversations');
  await expect(select).toHaveValue('');
  await select.selectOption('90');
  await retention.getByRole('button', { name: 'Save retention' }).click();
  await expect(retention.getByRole('button', { name: 'Save retention' })).toBeDisabled();

  // The page is in the address, so a reload keeps it open.
  await page.reload();
  await expect(select).toHaveValue('90');

  // Back to keeping everything, so that no other test meets a sweep.
  await select.selectOption('');
  await retention.getByRole('button', { name: 'Save retention' }).click();
  await expect(retention.getByRole('button', { name: 'Save retention' })).toBeDisabled();
  await expect(select).toHaveValue('');
});

test('an installation admin sets when a workspace moves old messages to storage', async ({ page }) => {
  await signIn(page, OWNER);
  await openSettings(page, 'Workspaces');
  const storage = page.getByRole('region', { name: 'Storage' });
  const select = storage.getByLabel('Move the messages of closed conversations to storage');
  const save = storage.getByRole('button', { name: 'Save storage' });
  await expect(select).toHaveValue('');
  await expect(save).toBeDisabled();
  await select.selectOption('365');
  await save.click();
  await expect(save).toBeDisabled();

  await page.reload();
  await expect(select).toHaveValue('365');
  // Retention was not touched by it.
  await expect(page.getByRole('region', { name: 'Retention' }).getByLabel('Keep closed conversations')).toHaveValue('');

  // Back to never, so that no other test meets a sweep.
  await select.selectOption('');
  await save.click();
  await expect(save).toBeDisabled();
  await expect(select).toHaveValue('');
});

test('messages moved to storage are still read, with a note, and cannot be translated', async ({ page }) => {
  const login = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({ email: OWNER.email, password: PASSWORD, clientType: 'mobile' }),
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` };
  const setStorage = async (storageDays: number | null) => {
    const response = await fetch(`${BASE_URL}/api/v1/admin/workspaces/${WORKSPACE_ID}/retention`, { method: 'PUT', headers: { ...headers, 'cf-connecting-ip': nextIp() }, body: JSON.stringify({ retentionDays: null, storageDays }) });
    expect(response.status).toBe(200);
  };
  const messages = async () => {
    const response = await fetch(`${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/conversations/${OLD_CONVERSATION_ID}/messages?limit=10`, { headers: { ...headers, 'cf-connecting-ip': nextIp() } });
    return ((await response.json()) as { data: { content: string; inStorage?: true }[] }).data;
  };

  // Only the seeded conversation is 30 days old. The sweep runs with the hour's cron. On a second run of this test its messages are already stored.
  await setStorage(30);
  try {
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    expect((await fetch(`${BASE_URL}/cdn-cgi/handler/scheduled?time=${hour}`)).status).toBe(200);
    await expect.poll(async () => (await messages()).map((m) => m.inStorage), { timeout: 30_000 }).toEqual([true, true]);
  } finally {
    await setStorage(null);
  }
  expect((await messages()).map((m) => m.content)).toEqual(['Do you ship to Iceland?', 'We do, in about a week.']);

  await signIn(page, OWNER);
  await page.getByRole('navigation').getByRole('button', { name: 'Contacts' }).click();
  const contacts = page.getByRole('region', { name: 'Contacts' });
  await contacts.getByLabel('Search by name or email').fill('Olga Oldtimer');
  await contacts.getByRole('button', { name: /Olga Oldtimer/ }).click();
  await expect(page).toHaveURL(new RegExp(`/inbox/${OLD_CONVERSATION_ID}$`));
  const thread = page.getByRole('list', { name: 'Messages' });
  await expect(thread).toContainText('Do you ship to Iceland?');
  await expect(thread).toContainText('We do, in about a week.');
  await expect(thread).toContainText('The messages above are in storage. They can be read, but not translated or sent again.');
  await expect(thread.getByRole('button', { name: 'Translate' })).toHaveCount(0);

  // The audit log says what the sweep did.
  await openSettings(page, 'Audit log');
  await expect(page.getByText('moved 2 messages of 1 closed conversations to storage, after 30 days').first()).toBeVisible();
});

test('an installation that does not offer storage shows no setting for it', async ({ page }) => {
  // As a server with its own route for this setting answers, when it has not taken up storage.
  await page.route('**/api/v1/admin/workspaces/*/retention', async (route) => {
    const response = await route.fetch();
    const { retentionDays } = (await response.json()) as { retentionDays: number | null };
    await route.fulfill({ response, json: { retentionDays } });
  });
  await signIn(page, OWNER);
  await openSettings(page, 'Workspaces');
  await expect(page.getByRole('region', { name: 'Retention' }).getByLabel('Keep closed conversations')).toHaveValue('');
  await expect(page.getByRole('region', { name: 'Storage' })).toHaveCount(0);
});
