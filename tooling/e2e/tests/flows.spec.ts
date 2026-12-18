import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { FLOWS_WEBSITE_KEY, OWNER, SITE_ORIGIN } from './fixtures';
import { nextIp, signIn } from './helpers';

/**
 * ADR-0042 step 1: a supervisor writes a chatbot flow as an outline, tries it as a visitor would, and starts it with a
 * rule. The rule's condition matches no conversation, so that other tests' conversations are left alone.
 */
test('a supervisor builds a flow, tries it, and starts it with a rule', async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('tab', { name: 'Flows' }).click();
  await page.getByRole('button', { name: 'New flow' }).click();
  const name = `Welcome ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New flow' });
  await form.getByLabel('Flow name').fill(name);
  await form.getByRole('textbox', { name: 'The question' }).fill('What can we help with?');
  await form.getByRole('textbox', { name: 'Button 1' }).fill('Sales');
  await form.getByRole('textbox', { name: 'Button 2' }).fill('Support');
  const sales = form.getByRole('group', { name: 'When they choose “Sales”' });
  await sales.getByRole('combobox', { name: 'Add a step…' }).selectOption('message');
  await sales.getByRole('textbox', { name: 'Message to the customer' }).fill('Our sales team will be with you.');

  // Try it: nothing is saved or sent.
  const trial = page.getByRole('region', { name: 'Try it' });
  await trial.getByRole('button', { name: 'Start' }).click();
  await expect(trial).toContainText('What can we help with?');
  await trial.getByRole('group', { name: 'Buttons' }).getByRole('button', { name: 'Sales' }).click();
  await expect(trial).toContainText('Our sales team will be with you.');
  await expect(trial).toContainText('Handed over to the team');

  await form.getByRole('button', { name: 'Save' }).click();
  const row = page.getByRole('list', { name: 'Flows' }).getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('2 steps · What can we help with?');
  await expect(row.getByRole('switch', { name: `Run ${name}` })).toBeChecked();

  // A rule starts it.
  await page.getByRole('tab', { name: 'Rules' }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  const rule = page.getByRole('form', { name: 'New rule' });
  const ruleName = `Start ${name}`;
  await rule.getByLabel('Rule name').fill(ruleName);
  await rule.getByRole('combobox', { name: 'Add a condition…' }).selectOption('attribute');
  await rule.getByRole('textbox', { name: 'Attribute' }).fill('e2e-never');
  await rule.getByRole('textbox', { name: 'Value' }).fill('never');
  await rule.getByRole('combobox', { name: 'Action 1' }).selectOption('start_flow');
  await rule.getByRole('combobox', { name: 'Start a flow' }).selectOption({ label: name });
  await rule.getByRole('button', { name: 'Save' }).click();
  const ruleRow = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem').filter({ hasText: ruleName });
  await expect(ruleRow).toContainText(`start the flow “${name}”`);

  page.on('dialog', (dialog) => void dialog.accept());
  await ruleRow.getByRole('button', { name: `Delete ${ruleName}` }).click();
  await expect(ruleRow).toHaveCount(0);
  await page.getByRole('tab', { name: 'Flows' }).click();
  await row.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(row).toHaveCount(0);
});

/**
 * ADR-0042 step 1, end to end: a rule starts a flow when a conversation starts on its website; the real widget shows
 * the question's buttons, and a tap gets the branch's answer.
 */
test('a visitor taps a button of a flow in the widget', async ({ page, browser }) => {
  await signIn(page, OWNER);
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Automations', exact: true }).click();
  await page.getByRole('tab', { name: 'Flows' }).click();
  await page.getByRole('button', { name: 'New flow' }).click();
  const name = `Choices ${Date.now()}`;
  const form = page.getByRole('form', { name: 'New flow' });
  await form.getByLabel('Flow name').fill(name);
  await form.getByRole('textbox', { name: 'The question' }).fill('Sales or support?');
  await form.getByRole('textbox', { name: 'Button 1' }).fill('Sales');
  await form.getByRole('textbox', { name: 'Button 2' }).fill('Support');
  const sales = form.getByRole('group', { name: 'When they choose “Sales”' });
  await sales.getByRole('combobox', { name: 'Add a step…' }).selectOption('message');
  await sales.getByRole('textbox', { name: 'Message to the customer' }).fill('Sales will be with you shortly.');
  await form.getByRole('button', { name: 'Save' }).click();
  const row = page.getByRole('list', { name: 'Flows' }).getByRole('listitem').filter({ hasText: name });
  await expect(row).toBeVisible();

  await page.getByRole('tab', { name: 'Rules' }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  const rule = page.getByRole('form', { name: 'New rule' });
  const ruleName = `Start ${name}`;
  await rule.getByLabel('Rule name').fill(ruleName);
  await rule.getByRole('combobox', { name: 'Add a condition…' }).selectOption('website');
  await rule.getByRole('checkbox', { name: 'Flows' }).check();
  await rule.getByRole('combobox', { name: 'Action 1' }).selectOption('start_flow');
  await rule.getByRole('combobox', { name: 'Start a flow' }).selectOption({ label: name });
  await rule.getByRole('button', { name: 'Save' }).click();
  const ruleRow = page.getByRole('list', { name: 'Automation rules, in the order they run' }).getByRole('listitem').filter({ hasText: ruleName });
  await expect(ruleRow).toBeVisible();

  try {
    const context = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': nextIp() } });
    await context.route(`${SITE_ORIGIN}/**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shop</title></head><body><script src="${BASE_URL}/widget/widget.js" data-website-key="${FLOWS_WEBSITE_KEY}" async></script></body></html>` }),
    );
    const visitor = await context.newPage();
    await visitor.goto(`${SITE_ORIGIN}/`);
    await visitor.locator('#openchat-widget .oc-launcher').click();
    await visitor.getByRole('textbox', { name: 'Your message' }).fill('Hello there');
    await visitor.getByRole('button', { name: 'Send', exact: true }).click();
    const log = visitor.getByRole('log', { name: 'Messages' });
    await expect(log).toContainText('Sales or support?', { timeout: 15_000 });
    const choices = visitor.getByRole('group', { name: 'Choose an answer' });
    await choices.getByRole('button', { name: 'Sales' }).click();
    await expect(log).toContainText('Sales will be with you shortly.', { timeout: 15_000 });
    await expect(choices).toHaveCount(0);
    await context.close();
  } finally {
    page.on('dialog', (dialog) => void dialog.accept());
    await ruleRow.getByRole('button', { name: `Delete ${ruleName}` }).click();
    await expect(ruleRow).toHaveCount(0);
    await page.getByRole('tab', { name: 'Flows' }).click();
    await row.getByRole('button', { name: `Delete ${name}` }).click();
    await expect(row).toHaveCount(0);
  }
});
