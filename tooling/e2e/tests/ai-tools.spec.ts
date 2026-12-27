import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { AGENT, PASSWORD } from './fixtures';
import { nextIp, openSettings, signIn } from './helpers';

const VERIFIER = 'a-verifier-that-is-long-enough-to-be-allowed-1234567890';
const RETURN = 'https://assistant.example.com/callback';

/** ADR-0047: an AI tool registers, the member signs in and allows it, it reads, and the member disconnects it. */
test('a member connects an AI tool from its sign-in page, and disconnects it', async ({ page }) => {
  const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) => fetch(`${BASE_URL}${path}`, { method: 'POST', body, headers: { 'cf-connecting-ip': nextIp(), ...headers } });
  const name = `Test tool ${Date.now()}`;
  const { client_id: clientId } = (await (await post('/api/v1/oauth/register', JSON.stringify({ client_name: name, redirect_uris: [RETURN] }))).json()) as { client_id: string };
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: RETURN, response_type: 'code', code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'), code_challenge_method: 'S256', state: 'xyz' });
  await page.route(`${RETURN}**`, (route) => route.fulfill({ contentType: 'text/html', body: '<p>Back at the tool</p>' }));

  // Signing in stays on the page, and leads to the question.
  await page.context().setExtraHTTPHeaders({ 'cf-connecting-ip': nextIp() });
  await page.goto(`/oauth/authorize?${query}`);
  await page.getByRole('button', { name: 'Use a password instead' }).click();
  await page.getByLabel('Email').fill(AGENT.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText(`“${name}” wants to use OpenChat as you.`)).toBeVisible();
  await expect(page.getByText('assistant.example.com')).toBeVisible();
  await expect(page.getByRole('radio', { name: /Read only/ })).toBeChecked();
  await page.screenshot({ path: 'test-results/ai-tools-consent.png', fullPage: true });
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect(page.getByText('Back at the tool')).toBeVisible();
  const back = new URL(page.url()).searchParams;
  expect(back.get('state')).toBe('xyz');

  const form = new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code: back.get('code')!, code_verifier: VERIFIER, redirect_uri: RETURN });
  const tokens = (await (await post('/api/v1/oauth/token', form)).json()) as { access_token: string; scope: string };
  expect(tokens.scope).toBe('openchat:read');
  const use = () => post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_conversations' } }), { authorization: `Bearer ${tokens.access_token}` });
  expect(((await (await use()).json()) as { result: { isError: boolean } }).result.isError).toBe(false);

  await page.goto('/inbox');
  await openSettings(page, 'Integrations');
  const tools = page.getByRole('region', { name: 'AI tools' });
  await expect(tools.locator('code')).toHaveText(`${BASE_URL}/mcp`);
  const row = tools.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('assistant.example.com');
  // Not among the API keys.
  await expect(page.getByRole('region', { name: 'API keys' })).not.toContainText(name);
  await tools.screenshot({ path: 'test-results/ai-tools-section.png' });
  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: `Disconnect ${name}` }).click();
  await expect(row).toHaveCount(0);
  expect((await use()).status).toBe(401);
});

test('a request that is not valid is refused on the page, and goes nowhere', async ({ page }) => {
  await signIn(page, AGENT);
  await page.goto(`/oauth/authorize?${new URLSearchParams({ client_id: 'made-up', redirect_uri: 'https://evil.example.com/', response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256' })}`);
  await expect(page.getByRole('alert')).toContainText('does not know this app');
  await expect(page.getByRole('button', { name: 'Allow' })).toHaveCount(0);
});
