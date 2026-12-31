/**
 * A local Worker for browser tests, with its own state and a throwaway key, so that it neither reads nor
 * changes anything from pnpm dev. Expects the dashboard to be built.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDataKey, generateSerializedKey, hashPassword } from '@openchat/auth';
import { AGENT, OLD_CONVERSATION_ID, OWNER, PASSWORD, SITE_ORIGIN, STYLED_WEBSITE_KEY, STYLED_WEBSITE_SETTINGS, HELP_ARTICLE, HELP_WEBSITE_KEY, TURNSTILE_TEST_SECRET, TURNSTILE_TEST_SITE_KEY, TURNSTILE_WEBSITE_KEY, WEBSITE_KEY, WORKSPACE_ID, GREETER_WEBSITE_KEY, GREETER_SETTINGS, LISTED_WEBSITE_KEY, FLOWS_WEBSITE_KEY, WELCOME_WEBSITE_KEY } from './tests/fixtures';

const api = resolve(dirname(fileURLToPath(import.meta.url)), '../../services/api');
const state = '.wrangler/e2e';
rmSync(join(api, state), { recursive: true, force: true });
mkdirSync(join(api, state), { recursive: true });

const key = await generateSerializedKey(`e2e-${Date.now().toString(36)}`);
const envFile = `${state}/vars`;
writeFileSync(join(api, envFile), `ENVIRONMENT=development\nREQUEST_LIMITS=off\nEMAIL_PROVIDER=console\nTURNSTILE_SITE_KEY=${TURNSTILE_TEST_SITE_KEY}\nTURNSTILE_SECRET_KEY=${TURNSTILE_TEST_SECRET}\nAUTH_SIGNING_KEY=${JSON.stringify({ active: key })}\nDATA_ENCRYPTION_KEY=${JSON.stringify({ active: generateDataKey(1) })}\n`);

const hash = await hashPassword(PASSWORD);
// An archived conversation of 100 days ago, for the test that moves its messages to file storage (ADR-0049).
const OLD_AT = Date.now() - 100 * 86_400_000;
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const seed = `
INSERT INTO installation (id, name, public_base_url, created_at, updated_at) VALUES ('inst_e2e', 'E2E', 'http://localhost:8799', 1, 1);
INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES (${quote(WORKSPACE_ID)}, 'E2E', 'e2e', 1, 1);
INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES
  ('user_owner', ${quote(OWNER.email)}, ${quote(OWNER.name)}, ${quote(hash)}, 1, 1, 1),
  ('user_agent', ${quote(AGENT.email)}, ${quote(AGENT.name)}, ${quote(hash)}, 0, 1, 1);
INSERT INTO workspace_members (id, workspace_id, user_id, role, status, created_at, updated_at) VALUES
  (${quote(OWNER.memberId)}, ${quote(WORKSPACE_ID)}, 'user_owner', 'supervisor', 'active', 1, 1),
  (${quote(AGENT.memberId)}, ${quote(WORKSPACE_ID)}, 'user_agent', 'agent', 'active', 1, 1);
INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, created_at, updated_at) VALUES
  ('site_e2e', ${quote(WORKSPACE_ID)}, 'Shop', ${quote(WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, 1, 1);
INSERT INTO websites (id, workspace_id, name, website_key, allowed_origins_json, settings_json, created_at, updated_at) VALUES
  ('site_styled', ${quote(WORKSPACE_ID)}, 'Styled', ${quote(STYLED_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, ${quote(JSON.stringify(STYLED_WEBSITE_SETTINGS))}, 1, 1),
  ('site_turnstile', ${quote(WORKSPACE_ID)}, 'Checked', ${quote(TURNSTILE_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, '{"requireTurnstile":true}', 1, 1),
  ('site_help', ${quote(WORKSPACE_ID)}, 'Helpful', ${quote(HELP_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, '{}', 1, 1),
  ('site_greeter', ${quote(WORKSPACE_ID)}, 'Greeter', ${quote(GREETER_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, ${quote(JSON.stringify(GREETER_SETTINGS))}, 1, 1),
  ('site_listed', ${quote(WORKSPACE_ID)}, 'Listed', ${quote(LISTED_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, '{"showVisitors":true,"collectEmail":"never"}', 1, 1),
  ('site_flows', ${quote(WORKSPACE_ID)}, 'Flows', ${quote(FLOWS_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, '{"collectEmail":"never"}', 1, 1),
  ('site_welcome', ${quote(WORKSPACE_ID)}, 'Welcomer', ${quote(WELCOME_WEBSITE_KEY)}, ${quote(JSON.stringify([SITE_ORIGIN]))}, '{"collectEmail":"never"}', 1, 1);
INSERT INTO help_articles (id, workspace_id, website_id, translation_group_id, language, slug, title, summary, body_html, search_title, search_text, status, published_at, created_at, updated_at) VALUES
  (${quote(HELP_ARTICLE.id)}, ${quote(WORKSPACE_ID)}, 'site_help', ${quote(HELP_ARTICLE.id)}, 'en', 'returns', ${quote(HELP_ARTICLE.title)}, ${quote(HELP_ARTICLE.summary)}, ${quote(HELP_ARTICLE.bodyHtml)}, 'how returns work', 'how returns work send it back within 30 days pack the item', 'published', 1, 1, 1);
INSERT INTO contacts (id, workspace_id, name, first_seen_at, last_seen_at, created_at, updated_at) VALUES ('cont_e2e_old', ${quote(WORKSPACE_ID)}, 'Olga Oldtimer', 1, 1, 1, 1);
INSERT INTO visitors (id, workspace_id, website_id, contact_id, refresh_token_hash, created_at, last_seen_at) VALUES ('vis_e2e_old', ${quote(WORKSPACE_ID)}, 'site_e2e', 'cont_e2e_old', 'never-used', 1, 1);
INSERT INTO conversations (id, workspace_id, website_id, contact_id, status, last_message_seq, last_public_seq, last_message_at, created_at, updated_at) VALUES
  (${quote(OLD_CONVERSATION_ID)}, ${quote(WORKSPACE_ID)}, 'site_e2e', 'cont_e2e_old', 'archived', 2, 2, ${OLD_AT}, ${OLD_AT - 60_000}, ${OLD_AT});
INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, client_message_id, sender_type, sender_id, message_type, visibility, content, metadata_json, created_at) VALUES
  ('msg_e2e_old_1', ${quote(WORKSPACE_ID)}, ${quote(OLD_CONVERSATION_ID)}, 1, 1, 'old-1', 'visitor', 'vis_e2e_old', 'text', 'public', 'Do you ship to Iceland?', '{}', ${OLD_AT - 60_000}),
  ('msg_e2e_old_2', ${quote(WORKSPACE_ID)}, ${quote(OLD_CONVERSATION_ID)}, 2, 2, 'old-2', 'member', ${quote(OWNER.memberId)}, 'text', 'public', 'We do, in about a week.', '{}', ${OLD_AT});
INSERT INTO failed_jobs (id, workspace_id, queue, job_type, idempotency_key, attempts, envelope_json, failed_at) VALUES
  ('fjob_e2e_check', ${quote(WORKSPACE_ID)}, 'oc-local-jobs-dlq', 'automation.evaluate', 'automation.evaluate:conv_gone:1', 5,
   ${quote(JSON.stringify({ v: 1, type: 'automation.evaluate', id: 'job_e2e_check', idempotencyKey: 'automation.evaluate:conv_gone:1', workspaceId: WORKSPACE_ID, occurredAt: '2026-01-01T00:00:00.000Z', payload: { conversationId: 'conv_gone' } }))}, 2),
  ('fjob_e2e_stale', ${quote(WORKSPACE_ID)}, 'oc-local-email', 'email.follow_up', 'email.follow_up:stale', 8,
   ${quote(JSON.stringify({ v: 1, type: 'email.follow_up', id: 'job_e2e_stale', idempotencyKey: 'email.follow_up:stale', workspaceId: WORKSPACE_ID, occurredAt: '2026-01-01T00:00:00.000Z', notAfter: '2026-01-02T00:00:00.000Z', payload: {} }))}, 1);
`;
const seedFile = `${state}/seed.sql`;
writeFileSync(join(api, seedFile), seed);

const wrangler = (...args: string[]) => ['exec', 'wrangler', ...args, '-c', 'wrangler.template.jsonc', '--persist-to', state];
const quiet = { cwd: api, stdio: 'ignore', env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' } } as const;
execFileSync('pnpm', wrangler('d1', 'migrations', 'apply', 'DB', '--local'), quiet);
execFileSync('pnpm', wrangler('d1', 'execute', 'DB', '--local', '--file', seedFile), quiet);
execFileSync('node', ['scripts/collect-assets.mjs'], quiet);

const server = spawn('pnpm', wrangler('dev', '--port', '8799', '--env-file', envFile, '--test-scheduled'), { ...quiet, stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.kill(signal));
server.on('exit', (code) => process.exit(code ?? 0));
