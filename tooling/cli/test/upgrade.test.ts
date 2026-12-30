import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeployer, type State } from '../src/deploy';
import { compareVersions } from '../src/releases';

const template = readFileSync(new URL('../../../services/api/wrangler.template.jsonc', import.meta.url), 'utf8');
const BASE = 'https://oc-acme.acme.workers.dev';
const OLD_VERSION = 'aaaaaaaa-0000-0000-0000-000000000000';
const BOOKMARK = '00000003-00000000-0000511b-15233f10c52b5ad69bdbbcdb0d1708a4';

interface Options {
  release?: string;
  state?: Partial<State>;
  failMigration?: boolean;
  /** The new Worker answers 500 to everything. */
  unhealthyAfterDeploy?: boolean;
  /** What sign-in answers the deploy's check. A 401 unless given. */
  login?: () => Response;
  defaultLog?: boolean;
  /** Whether the checkout is the tagged release, unchanged. */
  releaseCheckout?: boolean;
}

function setup(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'oc-upgrade-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: options.release ?? '0.2.0' }));
  mkdirSync(join(root, 'services/api'), { recursive: true });
  writeFileSync(join(root, 'services/api/wrangler.template.jsonc'), template);
  mkdirSync(join(root, '.openchat/acme'), { recursive: true });
  const initial: State = { name: 'acme', d1DatabaseId: '11111111-2222-3333-4444-555555555555', deployed: true, initialized: true, secretsSet: true, publicBaseUrl: BASE, ...options.state };
  writeFileSync(join(root, '.openchat/acme/state.json'), JSON.stringify(initial));

  let deployed = false;
  let rolledBack = false;
  const calls: string[] = [];
  const wrangler = (args: string[]) => {
    const key = args.filter((a) => !a.startsWith('../')).join(' ').replace(/ -c$/, '');
    calls.push(key);
    if (key === 'whoami --json') return JSON.stringify({ loggedIn: true, accounts: [{ name: 'Acme' }] });
    if (key.startsWith('deployments status')) return JSON.stringify({ versions: [{ version_id: 'canary', percentage: 10 }, { version_id: OLD_VERSION, percentage: 90 }] });
    if (key.startsWith('d1 time-travel info')) return JSON.stringify({ bookmark: BOOKMARK });
    if (key.startsWith('d1 migrations apply') && options.failMigration) throw Object.assign(new Error('failed'), { stderr: 'Migration 0009 failed' });
    if (key === 'deploy') deployed = true;
    if (key.startsWith('rollback')) rolledBack = true;
    return '';
  };
  const fakeFetch = (async (url: string) => {
    if (deployed && !rolledBack && options.unhealthyAfterDeploy) return new Response('', { status: 500 });
    if (url.endsWith('/auth/login')) return options.login?.() ?? new Response('', { status: 401 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const lines: string[] = [];
  let builds = 0;
  const deployer = createDeployer(root, { wrangler, fetch: fakeFetch, wait: async () => undefined, build: () => void builds++, isReleaseCheckout: () => options.releaseCheckout ?? true, ...(options.defaultLog ? {} : { log: (line: string) => void lines.push(line) }) });
  const state = () => JSON.parse(readFileSync(join(root, '.openchat/acme/state.json'), 'utf8')) as State;
  return { deployer, calls, lines, state, root, builds: () => builds };
}

const steps = (calls: string[]) => calls.filter((c) => !/^(whoami|d1 list|r2 bucket list|queues list)/.test(c)).map((c) => c.split(' ').slice(0, 2).join(' '));

describe('compareVersions', () => {
  it('orders releases, with a prerelease before its release', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBe(1);
    expect(compareVersions('0.1.9', '0.1.10')).toBe(-1);
    expect(compareVersions('0.2.0-dev', '0.2.0')).toBe(-1);
    expect(compareVersions('0.2.0-dev', '0.1.0')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(() => compareVersions('latest', '1.0.0')).toThrow(/Not a version/);
  });
});

describe('oc upgrade', () => {
  it('records how to undo it, then migrates before deploying', async () => {
    const { deployer, calls, state, builds } = setup();
    await deployer.upgrade('acme');
    expect(steps(calls)).toEqual(['deployments status', 'd1 time-travel', 'd1 migrations', 'deploy']);
    expect(builds()).toBe(1);
    expect(state()).toMatchObject({ version: '0.2.0', lastUpgrade: { from: '0.1.0', to: '0.2.0', previousVersionId: OLD_VERSION, bookmark: BOOKMARK } });
  });

  it('stops before changing anything if a migration fails, and the old Worker keeps running', async () => {
    const { deployer, calls, state } = setup({ failMigration: true });
    await expect(deployer.upgrade('acme')).rejects.toThrow(/A migration failed. The old Worker is still running[\s\S]*oc restore --env acme --bookmark/);
    expect(steps(calls)).not.toContain('deploy');
    expect(state().version).toBeUndefined();
  });

  it('rolls the Worker back by itself when the new one is unhealthy', async () => {
    const { deployer, calls, state } = setup({ unhealthyAfterDeploy: true });
    await expect(deployer.upgrade('acme')).rejects.toThrow(/rolled back, and 0.1.0 is running again/);
    expect(calls).toContain(`rollback ${OLD_VERSION} --name oc-acme --message oc upgrade: 0.2.0 was unhealthy --yes`);
    expect(calls.some((c) => c.includes('time-travel restore'))).toBe(false);
    expect(state().version).toBeUndefined();
    expect(state().lastUpgrade?.rolledBackAt).toBeDefined();
  });

  it('refuses an older checkout, and a jump past a required release', async () => {
    const older = setup({ release: '0.1.5', state: { version: '0.2.0' } });
    await expect(older.deployer.upgrade('acme')).rejects.toThrow(/older than the deployed 0.2.0/);
    await expect(older.deployer.deploy({ name: 'acme' })).rejects.toThrow(/older than the deployed 0.2.0/);
    expect(older.calls).toEqual([]);
    const ancient = setup({ state: { version: '0.0.9' } });
    await expect(ancient.deployer.upgrade('acme')).rejects.toThrow(/Upgrade to 0.1.0 first/);
    expect(ancient.calls).toEqual([]);
  });

  it('deploys the release version, and asks for the source of a changed checkout', async () => {
    const tagged = setup();
    await tagged.deployer.upgrade('acme');
    const rendered = JSON.parse(readFileSync(join(tagged.root, '.openchat/acme/api.wrangler.jsonc'), 'utf8')) as { vars: Record<string, string> };
    expect(rendered.vars.OPENCHAT_VERSION).toBe('0.2.0');
    expect(rendered.vars.SOURCE_URL).toBeUndefined();
    expect(tagged.lines.join('\n')).not.toContain('--source-url');

    const changed = setup({ releaseCheckout: false });
    await changed.deployer.upgrade('acme');
    expect(changed.lines.join('\n')).toMatch(/not release v0.2.0 unchanged[\s\S]*--source-url/);

    const offered = setup({ releaseCheckout: false, state: { sourceUrl: 'https://git.example.com/ours' } });
    await offered.deployer.upgrade('acme');
    expect(offered.lines.join('\n')).not.toContain('--source-url');
    expect((JSON.parse(readFileSync(join(offered.root, '.openchat/acme/api.wrangler.jsonc'), 'utf8')) as { vars: Record<string, string> }).vars.SOURCE_URL).toBe('https://git.example.com/ours');
  });

  it('needs an existing deployment', async () => {
    const { deployer } = setup({ state: { initialized: false } });
    await expect(deployer.upgrade('acme')).rejects.toThrow(/use oc deploy/);
  });
});

describe('the default output', () => {
  it('prints to the console when no log is given', async () => {
    const { deployer } = setup({ defaultLog: true });
    const printed: unknown[] = [];
    const original = console.log;
    console.log = (line: unknown) => void printed.push(line);
    try {
      await deployer.upgrade('acme');
    } finally {
      console.log = original;
    }
    expect(printed).toContain('Upgrading acme from 0.1.0 to 0.2.0');
  });
});

describe('oc rollback', () => {
  it('puts back the previous Worker and leaves the database alone', async () => {
    const { deployer, calls, lines, state } = setup();
    await deployer.upgrade('acme');
    calls.length = 0;
    await deployer.rollback('acme');
    expect(calls).toEqual([`rollback ${OLD_VERSION} --name oc-acme --message oc rollback to 0.1.0 --yes`]);
    expect(state().version).toBe('0.1.0');
    expect(lines.join('\n')).toContain(`--bookmark ${BOOKMARK}`);
    await expect(deployer.rollback('acme')).rejects.toThrow(/No upgrade of acme to roll back/);
  });
});

describe('oc deploy --no-relay', () => {
  const relay = { url: 'https://relay.example.org', id: 'managed', bundleIds: 'com.example.app' };

  it('takes the relay out, and says to disconnect in the dashboard first', async () => {
    const { deployer, state, lines } = setup({ state: { version: '0.2.0', relay, relayKeySet: true } });
    await deployer.deploy({ name: 'acme', noRelay: true });
    expect(state().relay).toBeUndefined();
    expect(lines.join('\n')).toContain('disconnect in the dashboard first');
  });

  it('cannot go with a new relay', async () => {
    const { deployer, calls } = setup({ state: { version: '0.2.0', relay } });
    await expect(deployer.deploy({ name: 'acme', noRelay: true, relayUrl: relay.url, relayId: 'x', relayBundleIds: 'y' })).rejects.toThrow(/--no-relay cannot go with/);
    expect(calls).toEqual([]);
  });
});

describe('oc deploy --access-team --access-aud', () => {
  const ready = { version: '0.2.0', r2Created: true, queuesCreated: ['notifications', 'email', 'jobs'].flatMap((q) => [`oc-acme-${q}-dlq`, `oc-acme-${q}`]) };
  const aud = 'a'.repeat(64);
  const problem = (status: number, code: string) => new Response(JSON.stringify({ code }), { status, headers: { 'content-type': 'application/problem+json' } });

  it('remembers both, renders them, and takes being turned away as healthy', async () => {
    const { deployer, state, root, lines } = setup({ state: ready, login: () => new Response('', { status: 302, headers: { location: 'https://acme.cloudflareaccess.com/cdn-cgi/access/login' } }) });
    await deployer.deploy({ name: 'acme', accessTeam: 'Acme.cloudflareaccess.com', accessAud: aud });
    expect(state().access).toEqual({ team: 'acme', audience: aud });
    expect(readFileSync(join(root, '.openchat/acme/api.wrangler.jsonc'), 'utf8')).toContain('"ACCESS_TEAM": "acme"');
    expect(lines.join('\n')).toContain('behind Cloudflare Access');
    // A later deploy keeps it without being told again.
    await deployer.deploy({ name: 'acme' });
    expect(state().access).toEqual({ team: 'acme', audience: aud });
  });

  it("takes the Worker's own refusal as healthy too, at an address Access does not cover", async () => {
    const { deployer } = setup({ state: { ...ready, access: { team: 'acme', audience: aud } }, login: () => problem(403, 'access_required') });
    await expect(deployer.deploy({ name: 'acme' })).resolves.toBeUndefined();
  });

  it('fails when sign-in answers a stranger although the lock is set', async () => {
    const { deployer } = setup({ state: { ...ready, access: { team: 'acme', audience: aud } }, login: () => problem(401, 'invalid_credentials') });
    await expect(deployer.deploy({ name: 'acme' })).rejects.toThrow(/should have turned away/);
  });

  it('comes off with --no-access, and says what that opens', async () => {
    const { deployer, state, lines } = setup({ state: { ...ready, access: { team: 'acme', audience: aud } } });
    await deployer.deploy({ name: 'acme', noAccess: true });
    expect(state().access).toBeUndefined();
    expect(lines.join('\n')).toContain('answer the whole internet again');
  });

  it('needs both, well formed, and not with --no-access', async () => {
    const { deployer, calls } = setup({ state: ready });
    await expect(deployer.deploy({ name: 'acme', accessTeam: 'acme' })).rejects.toThrow(/together/);
    await expect(deployer.deploy({ name: 'acme', accessTeam: 'acme', accessAud: 'tag' })).rejects.toThrow(/audience tag/);
    await expect(deployer.deploy({ name: 'acme', accessTeam: 'not a team', accessAud: aud })).rejects.toThrow(/team name/);
    await expect(deployer.deploy({ name: 'acme', noAccess: true, accessTeam: 'acme' })).rejects.toThrow(/--no-access cannot go with/);
    expect(calls).toEqual([]);
  });
});

describe('oc deploy --assistant', () => {
  it('creates the index and its websiteId filter once, and binds both', async () => {
    const { deployer, calls, state, root } = setup({ state: { version: '0.2.0', r2Created: true, queuesCreated: ['notifications', 'email', 'jobs'].flatMap((q) => [`oc-acme-${q}-dlq`, `oc-acme-${q}`]) } });
    await deployer.deploy({ name: 'acme', assistant: true });
    expect(calls).toContain('queues create oc-acme-assistant-dlq');
    expect(calls).toContain('queues create oc-acme-assistant');
    expect(calls).toContain('vectorize create oc-acme-assistant --dimensions 1024 --metric cosine');
    expect(calls).toContain('vectorize create-metadata-index oc-acme-assistant --propertyName websiteId --type string');
    expect(state()).toMatchObject({ assistant: true, vectorizeCreated: true, vectorizeFilterCreated: true });
    const config = JSON.parse(readFileSync(join(root, '.openchat/acme/api.wrangler.jsonc'), 'utf8')) as { ai?: unknown; vectorize?: unknown };
    expect(config.ai).toEqual({ binding: 'AI' });
    expect(config.vectorize).toEqual([{ binding: 'VECTORIZE', index_name: 'oc-acme-assistant' }]);

    calls.length = 0;
    await deployer.deploy({ name: 'acme' });
    expect(calls.filter((c) => c.startsWith('vectorize') || c.startsWith('queues create'))).toEqual([]);
  });

  it('can be taken out again, keeping the index', async () => {
    const { deployer, state, lines, root } = setup({ state: { version: '0.2.0', assistant: true, vectorizeCreated: true, vectorizeFilterCreated: true } });
    await deployer.deploy({ name: 'acme', noAssistant: true });
    expect(state().assistant).toBeUndefined();
    expect(lines.join('\n')).toContain('is kept');
    expect(JSON.parse(readFileSync(join(root, '.openchat/acme/api.wrangler.jsonc'), 'utf8'))).not.toHaveProperty('vectorize');
  });
});

describe('oc deploy --sso-issuer --sso-client-id', () => {
  const ready = { version: '0.2.0', r2Created: true, queuesCreated: ['notifications', 'email', 'jobs'].flatMap((q) => [`oc-acme-${q}-dlq`, `oc-acme-${q}`]) };
  const issuer = 'https://acme.okta.com';
  const sso = { issuer, clientId: 'client-1' };
  const refused = () => new Response(JSON.stringify({ code: 'sso_only' }), { status: 403, headers: { 'content-type': 'application/problem+json' } });
  const rendered = (root: string) => readFileSync(join(root, '.openchat/acme/api.wrangler.jsonc'), 'utf8');
  afterEach(() => vi.unstubAllEnvs());

  it('remembers them, and sends the secret to the Worker and nowhere else', async () => {
    vi.stubEnv('SSO_CLIENT_SECRET', 'very-secret');
    const { deployer, state, root, calls } = setup({ state: ready });
    await deployer.deploy({ name: 'acme', sso: { ...sso, name: ' Acme ', off: false } });
    expect(state().sso).toEqual({ ...sso, name: 'Acme' });
    expect(rendered(root)).toContain(`"SSO_ISSUER": "${issuer}"`);
    expect(rendered(root)).not.toContain('SSO_ONLY');
    expect(rendered(root) + JSON.stringify(state())).not.toContain('very-secret');
    expect(calls.some((call) => call.startsWith('secret bulk'))).toBe(true);
    vi.unstubAllEnvs();
    await deployer.deploy({ name: 'acme' });
    expect(state().sso).toEqual({ ...sso, name: 'Acme' });
  });

  it('makes it the only way in, and takes the refused password as healthy', async () => {
    const { deployer, state, root, lines } = setup({ state: { ...ready, sso }, login: refused });
    await deployer.deploy({ name: 'acme', sso: { only: 'on', off: false } });
    expect(state().sso).toEqual({ ...sso, only: true });
    expect(rendered(root)).toContain('"SSO_ONLY": "on"');
    expect(lines.join('\n')).toContain('only way in');
  });

  it('fails when a password is still answered although it should not be', async () => {
    const { deployer } = setup({ state: { ...ready, sso: { ...sso, only: true } } });
    await expect(deployer.deploy({ name: 'acme' })).rejects.toThrow(/should have been refused/);
  });

  it('goes back with --sso-only off, and out with --no-sso', async () => {
    const { deployer, state, root } = setup({ state: { ...ready, sso: { ...sso, only: true } } });
    await deployer.deploy({ name: 'acme', sso: { only: 'off', off: false } });
    expect(state().sso).toEqual(sso);
    await deployer.deploy({ name: 'acme', sso: { off: true } });
    expect(state().sso).toBeUndefined();
    expect(rendered(root)).not.toContain('SSO_');
  });

  it('refuses half a setting before doing anything', async () => {
    const { deployer, calls } = setup({ state: ready });
    const deploy = (flags: object) => deployer.deploy({ name: 'acme', sso: { off: false, ...flags } });
    await expect(deploy({ issuer })).rejects.toThrow(/together/);
    await expect(deploy({ only: 'on' })).rejects.toThrow(/together/);
    await expect(deploy(sso)).rejects.toThrow(/SSO_CLIENT_SECRET in the environment/);
    vi.stubEnv('SSO_CLIENT_SECRET', 's');
    await expect(deploy({ ...sso, issuer: 'http://acme.okta.com' })).rejects.toThrow(/https address/);
    await expect(deploy({ ...sso, issuer: 'https://accounts.google.com' })).rejects.toThrow(/--google-client-id/);
    await expect(deploy({ ...sso, only: 'yes' })).rejects.toThrow(/on or off/);
    await expect(deploy({ ...sso, off: true })).rejects.toThrow(/--no-sso cannot go with/);
    expect(calls).toEqual([]);
  });
});
