import { expect, test } from '@playwright/test';
import { OWNER } from './fixtures';
import { signIn } from './helpers';

/** ADR-0040 step 1: a supervisor writes a rule in plain sentences, turns it off, and deletes it. */
test('a supervisor creates an automation rule, turns it off, and deletes it', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  const name = `Refunds ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New rule' });
  await form.getByLabel('Rule name').fill(name);
  await form.getByRole('combobox', { name: 'When' }).selectOption('customer_message');
  await form.getByRole('combobox', { name: 'Add a condition…' }).selectOption('message_contains');
  await form.getByRole('textbox', { name: 'Message contains' }).fill('refund, money back');
  await form.getByRole('combobox', { name: 'Action 1' }).selectOption('set_status');
  await form.getByRole('combobox', { name: 'Set the status' }).selectOption('pending');
  await form.getByRole('button', { name: 'Save' }).click();

  const row = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('When the customer sends a message, if the message contains refund, money back, then set it to Pending.');
  const toggle = row.getByRole('switch', { name: `Run ${name}` });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await row.getByRole('button', { name: `Recent runs of ${name}` }).click();
  await expect(row).toContainText('It has not run yet.');

  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(row).toHaveCount(0);
});

/** ADR-0040 step 2: a rule that waits, sends the customer a message, and explains the limits. */
test('a supervisor creates a rule that messages a quiet conversation', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  const name = `Nudge ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New rule' });
  await form.getByLabel('Rule name').fill(name);
  await form.getByRole('combobox', { name: 'When' }).selectOption('waiting_for_customer');
  await form.getByRole('spinbutton', { name: 'How long' }).fill('2');
  await form.getByRole('combobox', { name: 'Unit' }).selectOption('hours');
  await form.getByRole('combobox', { name: 'Action 1' }).selectOption('send_message');
  await expect(form).toContainText('at most 3 per conversation in 24 hours');
  // Not whole until it has words.
  await expect(form.getByRole('button', { name: 'Save' })).toBeDisabled();
  await form.getByRole('textbox', { name: 'Message to the customer' }).fill('Is there anything else we can help with?');
  await form.getByRole('button', { name: 'Save' }).click();

  const row = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('When the customer has not answered the team for 2 hours, then send the customer a message.');
  await row.getByRole('button', { name: `Edit ${name}` }).click();
  const editor = page.getByRole('form', { name: `Edit ${name}` });
  await expect(editor.getByRole('spinbutton', { name: 'How long' })).toHaveValue('2');
  await expect(editor.getByRole('combobox', { name: 'Unit' })).toHaveValue('hours');
  await editor.getByRole('button', { name: 'Cancel' }).click();

  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(row).toHaveCount(0);
});

/** ADR-0040 step 2: the follow-up email, as an action of a rule for a quiet conversation. */
test('a supervisor creates a follow-up email rule on the Automations page', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  const name = `Follow-up ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New rule' });
  await form.getByLabel('Rule name').fill(name);
  await form.getByRole('combobox', { name: 'When' }).selectOption('conversation_quiet');
  await form.getByRole('spinbutton', { name: 'How long' }).fill('2');
  await form.getByRole('combobox', { name: 'Unit' }).selectOption('hours');
  await form.getByRole('combobox', { name: 'Action 1' }).selectOption('send_follow_up_email');
  await form.getByRole('button', { name: 'Save' }).click();

  const row = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem').filter({ hasText: name });
  await expect(row.getByRole('switch', { name: `Run ${name}` })).toBeChecked();
  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(row).toHaveCount(0);
});

/** ADR-0040 step 3: ready-made rules open the editor filled in, and are saved only on Save. */
test('a supervisor starts from ready-made rules', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  const starters = page.getByRole('group', { name: 'Or start from a ready-made rule:' });
  const rules = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem');

  await starters.getByRole('button', { name: 'Resolve after 7 days without an answer' }).click();
  const form = page.getByRole('form', { name: 'New rule' });
  const name = `Resolve ${Date.now()}`;
  await expect(form.getByRole('combobox', { name: 'When' })).toHaveValue('waiting_for_customer');
  await expect(form.getByRole('spinbutton', { name: 'How long' })).toHaveValue('7');
  await expect(form.getByRole('combobox', { name: 'Unit' })).toHaveValue('days');
  await form.getByLabel('Rule name').fill(name);
  await form.getByRole('button', { name: 'Save' }).click();
  const row = rules.filter({ hasText: name });
  await expect(row).toContainText('then set it to Resolved.');
  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(row).toHaveCount(0);

  await starters.getByRole('button', { name: 'Tag billing questions' }).click();
  await expect(form.getByRole('textbox', { name: 'Message contains' })).toHaveValue('refund, invoice, billing, payment, receipt, charge');
  await expect(form.getByRole('button', { name: 'Save' })).toBeEnabled();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);
});

/** ADR-0041 step 2: a rule for a response-time target, with a warning and a kind of clock. */
test('a supervisor creates a rule for a response-time target about to be missed', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  const name = `Late ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New rule' });
  await form.getByLabel('Rule name').fill(name);
  await form.getByRole('combobox', { name: 'When' }).selectOption('target_missed');
  await form.getByRole('spinbutton', { name: 'Warn before it is due' }).fill('15');
  await form.getByRole('combobox', { name: 'Add a condition…' }).selectOption('target_kind');
  await form.getByRole('checkbox', { name: 'First reply' }).check();
  await form.getByRole('combobox', { name: 'Action 1' }).selectOption('add_note');
  await form.getByRole('textbox', { name: 'Add an internal note' }).fill('Due in 15 minutes');
  await form.getByRole('button', { name: 'Save' }).click();

  const row = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('When a response-time target is due in 15 minutes, if the target is for First reply, then add an internal note.');
  await row.getByRole('button', { name: `Edit ${name}` }).click();
  await expect(page.getByRole('form', { name: `Edit ${name}` }).getByRole('spinbutton', { name: 'Warn before it is due' })).toHaveValue('15');
  await page.getByRole('form', { name: `Edit ${name}` }).getByRole('button', { name: 'Cancel' }).click();

  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(row).toHaveCount(0);
});
