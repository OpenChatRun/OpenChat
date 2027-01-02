/** The public demo (ADR-0052): the real dashboard with a stand-in for its server. It has files of its own, and no Worker. */
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const dist = fileURLToPath(new URL('../../../apps/demo/dist/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.txt': 'text/plain' };
let server: Server;
let origin: string;
/** Every address the page asked for over the network. */
let asked: string[];
let errors: string[];

test.beforeAll(async () => {
  // As the demo's host does: a file where there is one, the page for every other address, and the headers in _headers.
  const files = new Map(readdirSync(dist, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).map((file) => [`/${file.slice(dist.length)}`, file]));
  const headers = Object.fromEntries(
    readFileSync(files.get('/_headers')!, 'utf8')
      .split(/^\/\*$/m)[1]!
      .split(/^\S/m)[0]!
      .split('\n')
      .filter((line) => line.includes(': '))
      .map((line) => [line.slice(0, line.indexOf(': ')).trim(), line.slice(line.indexOf(': ') + 2)]),
  ) as Record<string, string>;
  if (!headers['Content-Security-Policy']?.includes("connect-src 'self'")) throw new Error('The demo has lost the rule that lets it reach nothing else');
  server = createServer((request, response) => {
    const file = files.get(request.url!.split('?')[0]!) ?? files.get('/index.html')!;
    response.writeHead(200, { ...headers, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => void server.close());

test.beforeEach(({ page }) => {
  asked = [];
  errors = [];
  page.on('request', (request) => asked.push(request.url()));
  page.on('websocket', (socket) => asked.push(socket.url()));
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  page.on('pageerror', (error) => errors.push(String(error)));
});
test.afterEach(() => {
  expect(errors).toEqual([]);
  // The promise in the bar: only the demo's own files are asked for, and never an API.
  expect(asked.filter((url) => !url.startsWith(`${origin}/`) && !url.startsWith('blob:') && !url.startsWith('data:'))).toEqual([]);
  expect(asked.filter((url) => new URL(url).pathname.startsWith('/api/'))).toEqual([]);
});

/** In the list of conversations and in the open one. */
const inBoth = (page: Page, text: string) => expect(page.getByText(text)).toHaveCount(2, { timeout: 15_000 });

const open = async (page: Page, path = '/') => {
  await page.goto(origin + path);
  await expect(page.getByText('Demo with made-up data. Nothing you type is sent anywhere.')).toBeVisible();
};

test('opens the inbox without signing in, and a reply is answered', async ({ page }) => {
  await open(page);
  await page.getByText('Can I get a new one?').click();
  const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
  await reply.fill('A new jar is on its way to you today.');
  await reply.press('Enter');
  await inBoth(page, 'A new jar is on its way to you today.');
  await inBoth(page, 'That was quick, thank you! Should I send the broken one back?');
});

test('a reload starts again', async ({ page }) => {
  await open(page);
  await page.getByText('Can I get a new one?').click();
  const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
  await reply.fill('Gone after a reload');
  await reply.press('Enter');
  await inBoth(page, 'Gone after a reload');
  await page.reload();
  await inBoth(page, 'Order WW-20397. Can I get a new one?');
  await expect(page.getByText('Gone after a reload')).toHaveCount(0);
});

test('shows the contacts and the dashboard', async ({ page }) => {
  await open(page, '/contacts');
  await expect(page.getByText('Priscilla Okonkwo')).toBeVisible();
  await page.getByRole('searchbox').first().fill('ruth');
  await expect(page.getByText('Priscilla Okonkwo')).toHaveCount(0);
  await expect(page.getByText('Ruth Adler')).toBeVisible();
  await open(page, '/dashboard');
  await expect(page.getByRole('heading', { name: /Alex/ })).toBeVisible();
});

test('every page a supervisor can open has something on it', async ({ page }) => {
  const pages = {
    '/assistant': 'Assistant', '/automations': 'Automations', '/analytics': 'Analytics', '/visitors': 'Contacts', '/help-centre': 'Help centre', '/websites': 'Websites', '/members': 'Team',
    '/integrations': 'Integrations', '/email': 'Reply emails', '/settings': 'Profile', '/settings/notifications': 'Notifications', '/settings/response-times': 'Response times',
  };
  for (const [path, title] of Object.entries(pages)) {
    await open(page, path);
    await expect(page.getByRole('heading', { level: 1, name: title, exact: true }), path).toBeVisible();
    await expect(page.getByText(/^(Loading|Not found|Something went wrong)/), path).toHaveCount(0);
    await expect(page.getByRole('alert'), path).toHaveCount(0);
  }
  await page.goto(`${origin}/third-party-licenses.txt`);
  await expect(page.getByText(/react-dom/).first()).toBeVisible();
});

test('saving a setting says that it is not saved', async ({ page }) => {
  await open(page, '/settings/response-times');
  await page.getByRole('switch').first().click();
  await expect(page.getByText('This is a demo, so this is not saved.')).toBeVisible();
});

test('leaves room for its bar', async ({ page }) => {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await open(page);
    await expect(page.getByText('Can I get a new one?')).toBeVisible();
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(over).toBeLessThanOrEqual(0);
  }
});

test('is no part of the dashboard that installations get', () => {
  const dashboard = fileURLToPath(new URL('../../../apps/dashboard/dist/', import.meta.url));
  const files = readdirSync(dashboard, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && /\.(js|css|html)$/.test(entry.name));
  expect(files.length).toBeGreaterThan(0);
  for (const entry of files) {
    const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    for (const mark of ['openchatDemo', 'willowandwick', 'demo-bar', 'demo.invalid']) expect(text, `${entry.name} has ${mark}`).not.toContain(mark);
  }
});
