import { expect, test, type Page } from '@playwright/test';
import { OWNER } from './fixtures';
import { newConversation, signIn } from './helpers';

const contactCard = (page: Page) => page.getByRole('form', { name: 'Contact' });

test('search or go to: from the keyboard to a page, a conversation, and an action on it', async ({ page }) => {
  const id = await newConversation('Do you sell quicksilver kettles?');
  await signIn(page, OWNER);
  // The emulated browser may not be on this computer's system, and the page goes by the browser.
  const keys = await page.getByRole('button', { name: 'Search or go to' }).getAttribute('aria-keyshortcuts');
  const find = async (words: string) => {
    await page.keyboard.press(keys!);
    const box = page.getByRole('combobox', { name: 'Search or go to' });
    await expect(box).toBeFocused();
    await box.fill(words);
    return box;
  };

  await find('opening nothing at all');
  await expect(page.getByRole('status').filter({ hasText: 'Nothing found.' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await find('contac');
  await expect(page.getByRole('option', { name: 'Contacts' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/contacts$/);

  await find('quicksilver');
  await expect(page.getByRole('option').filter({ hasText: 'quicksilver kettles' }).first()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/inbox/${id}$`));
  await expect(contactCard(page)).toBeVisible();

  // The open conversation's own actions come first.
  await find('internal note');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Internal note' })).toBeFocused();
  await find('');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('option', { name: 'Assign to me' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('combobox', { name: 'Assignee' })).toHaveValue(/^mem_/);
});

test('search or go to opens again straight after Escape, before the browser has said that it closed', async ({ page }) => {
  await signIn(page, OWNER);
  const keys = (await page.getByRole('button', { name: 'Search or go to' }).getAttribute('aria-keyshortcuts'))!;
  const box = page.getByRole('combobox', { name: 'Search or go to' });
  await page.keyboard.press(keys);
  await expect(box).toBeFocused();
  for (let round = 0; round < 10; round++) {
    await Promise.all([page.keyboard.press('Escape'), page.keyboard.press(keys)]);
    // Long enough for a late close to be heard.
    await page.waitForTimeout(50);
    await expect(box).toBeFocused();
  }
});

test('what is typed straight after a name is put in a note goes after it', async ({ page }) => {
  // A slow computer's next frame.
  await page.addInitScript(() => {
    const later = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (run) => window.setTimeout(() => later(run), 150);
  });
  const id = await newConversation('Do you have small lids?');
  await signIn(page, OWNER);
  await page.goto(`/inbox/${id}`);
  await page.getByRole('button', { name: 'Internal note', exact: true }).click();
  const note = page.getByRole('textbox', { name: 'Internal note' });
  await page.getByRole('button', { name: 'Mention' }).click();
  await page.keyboard.type('and', { delay: 60 });
  await note.press('Enter');
  await page.keyboard.type('small lids?', { delay: 20 });
  await expect(note).toHaveValue('@Andy Agent small lids?');
});

test('an emoji goes in where the cursor is, and the member hears how the reply will arrive', async ({ page }) => {
  const id = await newConversation('Is anyone there?');
  await signIn(page, OWNER);
  await page.goto(`/inbox/${id}`);
  const box = page.getByRole('textbox', { name: 'Reply' });
  await expect(page.getByText('This person is offline. They see your reply when they next open the chat.')).toBeVisible();
  await box.fill('Hello there');
  await box.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(5, 5));
  await page.getByRole('button', { name: 'Emoji' }).click();
  await page.getByRole('button', { name: '👋' }).click();
  await expect(box).toHaveValue('Hello👋 there');
  await expect(box).toBeFocused();
  // Without Workers AI there is nothing to improve with.
  await expect(page.getByRole('button', { name: 'Improve with AI' })).toHaveCount(0);
});

test('Improve with AI suggests, and changes the draft only when asked', async ({ page }) => {
  const id = await newConversation('My lid does not close');
  await page.route('**/api/v1/workspaces/*/translation', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), available: true } });
  });
  const asked: unknown[] = [];
  await page.route('**/api/v1/workspaces/*/rewrite', (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { content: 'Sorry for the wait.' } });
  });
  await signIn(page, OWNER);
  await page.goto(`/inbox/${id}`);
  const box = page.getByRole('textbox', { name: 'Reply' });
  const improve = page.getByRole('button', { name: 'Improve with AI' });
  await expect(improve).toBeDisabled();
  await box.fill('sory for wait');
  await improve.click();
  await page.getByRole('button', { name: 'Fix spelling and grammar' }).click();
  await expect(page.getByRole('region', { name: 'Improve with AI' })).toContainText('Sorry for the wait.');
  await expect(box).toHaveValue('sory for wait');
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expect(box).toHaveValue('sory for wait');
  await improve.click();
  await page.getByRole('button', { name: 'Make it shorter' }).click();
  await page.getByRole('button', { name: 'Use this' }).click();
  await expect(box).toHaveValue('Sorry for the wait.');
  expect(asked).toEqual([{ content: 'sory for wait', style: 'correct' }, { content: 'sory for wait', style: 'shorter' }]);
});

test('notes about a person are kept', async ({ page }) => {
  const id = await newConversation('Hello from someone with notes');
  await signIn(page, OWNER);
  await page.goto(`/inbox/${id}`);
  const notes = page.getByRole('textbox', { name: 'Notes about this person' });
  await notes.fill('Prefers email');
  await page.getByRole('button', { name: 'Save notes' }).click();
  await expect(page.getByRole('button', { name: 'Save notes' })).toHaveCount(0);
  await page.reload();
  await expect(notes).toHaveValue('Prefers email');
});

test('a person is blocked and unblocked beside their conversation', async ({ page }) => {
  const id = await newConversation('Buy my followers');
  await signIn(page, OWNER);
  await page.goto(`/inbox/${id}`);
  const blocking = page.getByRole('region', { name: 'Blocking' });
  await blocking.getByRole('button', { name: 'Block this person' }).click();
  await expect(blocking.getByRole('status')).toContainText('New messages from this person are not delivered.');
  await page.reload();
  await expect(blocking.getByRole('button', { name: 'Unblock' })).toBeVisible();
  await page.goto('/contacts');
  await expect(page.getByRole('region', { name: 'Contacts' }).getByRole('listitem').first()).toContainText('Blocked');
  await page.goto(`/inbox/${id}`);
  await blocking.getByRole('button', { name: 'Unblock' }).click();
  await expect(blocking.getByRole('button', { name: 'Block this person' })).toBeVisible();
});
