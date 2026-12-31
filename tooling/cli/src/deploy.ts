/**
 * `oc deploy` and `oc recover`. See docs/operations/deployment.md. Each step is recorded in state.json as it
 * finishes, so a failed run can be resumed. A resource name that already exists but is not recorded stops the
 * run, so that a deployment never adopts something it did not create.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { generateDataKey, generateOpaqueToken, generateSerializedKey, hashOpaqueToken } from '@openchat/auth';
import { ASSISTANT_EMBEDDING_DIMENSIONS } from '@openchat/shared';
import { createBackups, databaseName, type RestoreRecord } from './backup';
import { assertEmail, assertPublicUrl, bootstrapSql, recoverySql, resetLink } from './bootstrap';
import { formatChecks, hasFailure, isMissingWorkersDev, runPreflight, WORKERS_DEV_HELP } from './preflight';
import { assistantIndexName, assistantQueueNames, renderConfig, type DeploymentState, mergeLimitFlags, mergeAccessFlags, mergeSsoFlags, type SsoFlags, mergeSecurityFlags, mergeSourceFlag } from './render-config';
import { compareVersions, releaseCheckout, releaseVersion, UNRECORDED_VERSION, UPGRADE_FROM_AT_LEAST } from './releases';
import { createResource, describeFailure, type RunWrangler, sleep, UUID, wranglerIn } from './wrangler';

export interface State extends Omit<DeploymentState, 'd1DatabaseId'> {
  d1DatabaseId?: string;
  r2Created?: boolean;
  /** Answers by email (ADR-0029): the address its Email Routing rule was made for, and whether stored emails expire. */
  replyRoutingFor?: string | undefined;
  inboxRoutingFor?: string | undefined;
  replyLifecycleSet?: boolean;
  queuesCreated?: string[];
  /** The assistant's Vectorize index, and its metadata index on websiteId, which must exist before any vector. */
  vectorizeCreated?: boolean;
  vectorizeFilterCreated?: boolean;
  deployed?: boolean;
  secretsSet?: boolean;
  relayKeySet?: boolean;
  /** OPERATOR_TOKEN, for the health checks under /health/*. Its only copy is .openchat/<name>/operator-token. */
  operatorTokenSet?: boolean;
  /** DATA_ENCRYPTION_KEY, which seals credentials such as WhatsApp keys (ADR-0026). Its only copy is the Worker's. */
  dataKeySet?: boolean;
  initialized?: boolean;
  publicBaseUrl?: string;
  /** The release last deployed. Missing for deployments made before it was recorded. */
  version?: string;
  /** What `oc rollback` needs, recorded before the upgrade changed anything. */
  lastUpgrade?: { from: string; to: string; at: string; previousVersionId: string; bookmark: string; rolledBackAt?: string };
  /** The last `oc restore`, and what undoes it. */
  lastRestore?: RestoreRecord;
}

export interface DeployerDeps {
  wrangler?: RunWrangler;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<unknown>;
  /** Builds the dashboard and widget, and collects them as the Worker's assets. */
  build?: () => void;
  log?: (line: string) => void;
  /** For names and records that carry the time, such as a backup's. */
  now?: () => Date;
  /** Whether the checkout is the tagged release, unchanged. Without git, it is taken not to be. */
  isReleaseCheckout?: (release: string) => boolean;
}

export interface DeployOptions {
  name: string;
  ownerEmail?: string | undefined;
  ownerName?: string | undefined;
  workspaceName?: string | undefined;
  publicUrl?: string | undefined;
  location?: string | undefined;
  analytics?: boolean;
  emailFrom?: string | undefined;
  turnstileSiteKey?: string | undefined;
  googleClientId?: string | undefined;
  /** Slack (ADR-0039): with SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET from the environment. */
  slackClientId?: string | undefined;
  cloudflareEmail?: boolean;
  /** Where visitors' answers to reply emails arrive (ADR-0029). Remembered; `none` removes it. */
  replyEmail?: string | undefined;
  inboxEmail?: string | undefined;
  limitFlag?: (name: string) => string | undefined;
  relayUrl?: string | undefined;
  relayId?: string | undefined;
  relayBundleIds?: string | undefined;
  /** For /.well-known/security.txt. Remembered for later deploys; `none` removes it. */
  securityContact?: string | undefined;
  securityPolicy?: string | undefined;
  /** Where users can get the source, for a changed release. Remembered; `none` goes back to the project's. */
  sourceUrl?: string | undefined;
  /** `off` or `on`. Remembered. */
  updateCheck?: string | undefined;
  /** The staff side behind Cloudflare Access (ADR-0048). Both together, remembered; `noAccess` takes the lock off. */
  accessTeam?: string | undefined;
  accessAud?: string | undefined;
  noAccess?: boolean;
  /** Single sign-on (ADR-0050), with SSO_CLIENT_SECRET from the environment. Remembered; `off` takes it out. */
  sso?: SsoFlags | undefined;
  /** Adds the AI assistant: Workers AI and a Vectorize index. Remembered for later deploys. */
  assistant?: boolean;
  /** Takes the assistant's bindings out. Its index is kept, so that turning it back on finds its sources. */
  noAssistant?: boolean;
  /** Takes the relay out of the deployment. Disconnect in the dashboard first, so that the relay erases its records. */
  noRelay?: boolean;
}

export function createDeployer(root: string, deps: DeployerDeps = {}) {
  const fetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const wait = deps.wait ?? sleep;
  const log = deps.log ?? ((line: string) => console.log(line));
  const build =
    deps.build ??
    (() => {
      execFileSync('pnpm', ['build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
      execFileSync('node', ['scripts/collect-assets.mjs'], { cwd: join(root, 'services/api'), stdio: 'inherit' });
    });
  const release = releaseVersion(root);
  const isReleaseCheckout = deps.isReleaseCheckout ?? ((version: string) => releaseCheckout(root, version));
  const dirOf = (name: string) => join(root, '.openchat', name);
  const statePath = (name: string) => join(dirOf(name), 'state.json');
  const operatorTokenPath = (name: string) => join(dirOf(name), 'operator-token');
  const configPath = (name: string) => `../../.openchat/${name}/api.wrangler.jsonc`;

  const wrangler = deps.wrangler ?? wranglerIn(root, '@openchat/api');

  const load = (name: string): State => (existsSync(statePath(name)) ? (JSON.parse(readFileSync(statePath(name), 'utf8')) as State) : { name });
  const save = (state: State) => {
    mkdirSync(dirOf(state.name), { recursive: true });
    writeFileSync(statePath(state.name), `${JSON.stringify(state, null, 2)}\n`);
  };

  /** The AGPL asks that users of a changed version be offered its source. A hint, because only the operator knows where it is. */
  function sourceHint(state: State) {
    if (state.sourceUrl || isReleaseCheckout(release)) return;
    log(`\nThis checkout is not release v${release} unchanged, but the installation offers its users the source of v${release}.`);
    log('If you changed the code, the AGPL asks that they be offered the source you deployed: publish it, then deploy with --source-url <https://...>. See docs/operations/licensing.md.');
  }

  const create = (label: string, args: string[]) => createResource(wrangler, label, args, wait);

  function render(state: State) {
    if (!state.d1DatabaseId) throw new Error('The database has not been created yet');
    const serviceDir = join(root, 'services/api');
    const out = join(dirOf(state.name), 'api.wrangler.jsonc');
    const rendered = renderConfig(readFileSync(join(serviceDir, 'wrangler.template.jsonc'), 'utf8'), { ...state, d1DatabaseId: state.d1DatabaseId }, relative(dirname(out), serviceDir), release);
    writeFileSync(out, `${JSON.stringify(rendered, null, 2)}\n`);
  }

  async function createResources(state: State, location: string | undefined) {
    const prefix = `oc-${state.name}`;
    if (!state.d1DatabaseId) {
      log(`Creating database ${prefix}`);
      const output = await create(`Database ${prefix}`, ['d1', 'create', prefix, ...(location ? ['--location', location] : [])]);
      const id = UUID.exec(output)?.[0];
      if (!id) throw new Error('Could not find the new database ID');
      state.d1DatabaseId = id;
      save(state);
    }
    if (!state.r2Created) {
      log(`Creating bucket ${prefix}-attachments`);
      await create(`Bucket ${prefix}-attachments`, ['r2', 'bucket', 'create', `${prefix}-attachments`]);
      state.r2Created = true;
      save(state);
    }
    state.queuesCreated ??= [];
    for (const queue of ['notifications', 'email', 'jobs'].flatMap((q) => [`${prefix}-${q}-dlq`, `${prefix}-${q}`])) {
      if (state.queuesCreated.includes(queue)) continue;
      log(`Creating queue ${queue}`);
      await create(`Queue ${queue}`, ['queues', 'create', queue]);
      state.queuesCreated.push(queue);
      save(state);
    }
    if (state.assistant) {
      for (const queue of assistantQueueNames(state.name)) {
        if (state.queuesCreated.includes(queue)) continue;
        log(`Creating queue ${queue}`);
        await create(`Queue ${queue}`, ['queues', 'create', queue]);
        state.queuesCreated.push(queue);
        save(state);
      }
      const index = assistantIndexName(state.name);
      if (!state.vectorizeCreated) {
        log(`Creating Vectorize index ${index}`);
        // bge-m3, the assistant's embedding model, gives 1,024 dimensions. See ASSISTANT_EMBEDDING_DIMENSIONS.
        await create(`Vectorize index ${index}`, ['vectorize', 'create', index, '--dimensions', String(ASSISTANT_EMBEDDING_DIMENSIONS), '--metric', 'cosine']);
        state.vectorizeCreated = true;
        save(state);
      }
      if (!state.vectorizeFilterCreated) {
        log(`Indexing websiteId in ${index}`);
        await create(`Metadata index on ${index}`, ['vectorize', 'create-metadata-index', index, '--propertyName', 'websiteId', '--type', 'string']);
        state.vectorizeFilterCreated = true;
        save(state);
      }
    }
  }

  function buildAndDeploy(state: State) {
    log('Building');
    build();
    render(state);
    migrate(state);
    deployWorker(state);
  }

  function migrate(state: State) {
    log('Applying migrations');
    wrangler(['d1', 'migrations', 'apply', databaseName(state), '--remote', '-c', configPath(state.name)], { ci: true });
  }

  function deployWorker(state: State) {
    log('Deploying the Worker');
    let output: string;
    try {
      output = wrangler(['deploy', '-c', configPath(state.name)]);
    } catch (error) {
      if (isMissingWorkersDev(describeFailure(error))) throw new Error(WORKERS_DEV_HELP, { cause: error });
      throw error;
    }
    const url = /https:\/\/\S+\.workers\.dev/.exec(output)?.[0];
    if (url) state.publicBaseUrl ??= url;
    state.deployed = true;
    save(state);
    if (!state.publicBaseUrl) throw new Error('Could not find the deployed URL. Pass --public-url.');
  }

  /** Sent on stdin, so secrets touch neither the disk nor the process list. */
  const putSecrets = (state: State, secrets: Record<string, string>) => {
    wrangler(['secret', 'bulk', '-c', configPath(state.name)], { input: JSON.stringify(secrets) });
  };

  async function setSecrets(state: State, emailFrom: string | undefined) {
    if (!state.secretsSet) {
      // Only once: a new signing key would sign everyone out.
      log('Generating secrets');
      const active = await generateSerializedKey(`key-${Date.now().toString(36)}`);
      putSecrets(state, { AUTH_SIGNING_KEY: JSON.stringify({ active }) });
      state.secretsSet = true;
      save(state);
    }
    if (state.relay && !state.relayKeySet) {
      // Only once: the relay holds the public half, and a new key would need rotation, which is not built yet.
      log('Generating the relay signing key');
      const active = await generateSerializedKey(`relay-${Date.now().toString(36)}`);
      putSecrets(state, { RELAY_SIGNING_KEY: JSON.stringify({ active }) });
      state.relayKeySet = true;
      save(state);
    }
    if (!state.operatorTokenSet) {
      // Kept on this computer only, readable by this user, for `oc health` and for a monitor.
      log('Generating the operator token for health checks');
      const token = generateOpaqueToken();
      mkdirSync(dirOf(state.name), { recursive: true });
      writeFileSync(operatorTokenPath(state.name), `${token}\n`, { mode: 0o600 });
      chmodSync(operatorTokenPath(state.name), 0o600);
      putSecrets(state, { OPERATOR_TOKEN: token });
      state.operatorTokenSet = true;
      save(state);
    }
    if (!state.dataKeySet) {
      // Only if the Worker has none, whatever this computer remembers: a new key would lose every sealed credential.
      const present = (JSON.parse(wrangler(['secret', 'list', '-c', configPath(state.name)], { ci: true }) || '[]') as { name: string }[]).some((s) => s.name === 'DATA_ENCRYPTION_KEY');
      if (!present) {
        log('Generating the data encryption key');
        putSecrets(state, { DATA_ENCRYPTION_KEY: JSON.stringify({ active: generateDataKey(1) }) });
      }
      state.dataKeySet = true;
      save(state);
    }
    const resendKey = process.env.RESEND_API_KEY;
    if (state.cloudflareEmailFrom) {
      // Not secret, but set the same way as the Resend settings, so that switching needs no other change.
      putSecrets(state, { EMAIL_PROVIDER: 'cloudflare', SYSTEM_EMAIL_FROM: state.cloudflareEmailFrom });
      log('Configured Cloudflare Email Sending');
    } else if (resendKey) {
      if (!emailFrom) throw new Error('RESEND_API_KEY needs --email-from, an address on a domain verified with Resend');
      assertEmail(emailFrom);
      putSecrets(state, { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: resendKey, SYSTEM_EMAIL_FROM: emailFrom });
      log('Configured Resend');
    }
  }

  /**
   * Answers by email (ADR-0029), after the Worker exists: stored emails expire, and the address leads to the Worker.
   * One rule is added and no other is touched, since the domain may have the company's own addresses. Neither step
   * stops a deploy: what could not be done is said, with how to do it by hand.
   */
  function receiveReplies(state: State) {
    const address = state.replyEmailAddress;
    const inbox = state.inboxEmailAddress;
    if (!address && !inbox) return;
    const prefix = `oc-${state.name}`;
    if (!state.replyLifecycleSet) {
      try {
        wrangler(['r2', 'bucket', 'lifecycle', 'add', `${prefix}-attachments`, 'oc-email-in', 'email-in/', '--expire-days', '7', '--force']);
        state.replyLifecycleSet = true;
        save(state);
      } catch {
        log(`Could not set the rule that deletes stored emails after 7 days. Add it by hand: bucket ${prefix}-attachments, prefix email-in/, expire after 7 days.`);
      }
    }
    // Email forwarded from websites' support addresses (ADR-0030), to an address of its own, in the same way.
    if (inbox && state.inboxRoutingFor !== inbox) {
      try {
        wrangler(['email', 'routing', 'rules', 'create', inbox.split('@')[1]!, '--name', `OpenChat inbox (${state.name})`, '--match-type', 'literal', '--match-field', 'to', '--match-value', inbox, '--action-type', 'worker', '--action-value', prefix]);
        state.inboxRoutingFor = inbox;
        save(state);
        log(`Email to ${inbox} now goes to this installation.`);
      } catch {
        log(`\nCould not add the Email Routing rule for ${inbox}. In the Cloudflare dashboard, under Email Routing for its domain, add a custom address ${inbox} with the action "Send to a Worker", ${prefix}.`);
      }
    }
    if (address && state.replyRoutingFor !== address) {
      const domain = address.split('@')[1]!;
      try {
        wrangler(['email', 'routing', 'rules', 'create', domain, '--name', `OpenChat answers (${state.name})`, '--match-type', 'literal', '--match-field', 'to', '--match-value', address, '--action-type', 'worker', '--action-value', prefix]);
        state.replyRoutingFor = address;
        save(state);
        log(`Email to ${address} now goes to this installation.`);
      } catch {
        log(`\nCould not add the Email Routing rule for ${address}. In the Cloudflare dashboard, under Email Routing for its domain, add a custom address ${address} with the action "Send to a Worker", ${prefix}.`);
      }
    }
    log(`Email to ${[address, inbox].filter(Boolean).join(' and ')} also needs subaddressing: in the Cloudflare dashboard, Email Routing for its domain, Settings, turn on "Subaddressing". Without it every email is refused. See docs/guide/admin.md.`);
  }

  async function initialize(state: State, options: DeployOptions): Promise<string | null> {
    if (state.initialized) return null;
    if (!options.ownerEmail) throw new Error('A first deploy needs --owner-email');
    const token = generateOpaqueToken();
    const sql = bootstrapSql({
      installationName: options.name,
      publicBaseUrl: state.publicBaseUrl!,
      ownerEmail: options.ownerEmail,
      ownerName: options.ownerName ?? 'Owner',
      workspaceName: options.workspaceName ?? 'My workspace',
      ownerTokenHash: await hashOpaqueToken(token),
    });
    log('Creating the first owner');
    wrangler(['d1', 'execute', databaseName(state), '--remote', '--yes', '-c', configPath(state.name), '--command', sql], { ci: true });
    state.initialized = true;
    save(state);
    return resetLink(state.publicBaseUrl!, token);
  }

  /**
   * A 401 for made-up credentials proves the Worker, D1, the Durable Object, and the signing key all work. Behind
   * Cloudflare Access (ADR-0048) this computer is a stranger, so being turned away is the proof instead: by Access
   * itself, with a redirect to the team's sign-in or a 401 or 403, or by the Worker's own 403 at an address Access
   * does not cover.
   */
  async function verify(state: State) {
    const base = state.publicBaseUrl!;
    log('Verifying');
    let last = 'no answer';
    let loginFailing = false;
    for (let attempt = 0; attempt < 24; attempt++) {
      if (attempt > 0) await wait(5000);
      try {
        const health = await fetch(`${base}/health`);
        const discovery = await fetch(`${base}/.well-known/openchat.json`);
        const login = await fetch(`${base}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'deploy-check@example.invalid', password: 'not a real password', clientType: 'mobile' }),
          ...(state.access ? { redirect: 'manual' as const } : {}),
        });
        last = `health ${health.status}, discovery ${discovery.status}, login ${login.status}`;
        loginFailing = login.status >= 500;
        if (health.status === 200 && discovery.status === 200) {
          // 429 counts too: the signing key loads before the limiter, and this address may just be busy.
          if (!state.access && state.sso?.only) {
            // Being refused for the right reason also proves D1 and the signing key, which are read before it.
            if (login.status === 403 && ((await login.json().catch(() => null)) as { code?: string } | null)?.code === 'sso_only') return;
            last += '. A password should have been refused, because single sign-on is the only way in';
          } else if (!state.access && (login.status === 401 || login.status === 429)) return;
          if (state.access && [301, 302, 303, 307, 401, 403].includes(login.status)) {
            // The Worker's own answers are problem documents. Any but its refusal means sign-in itself answered a stranger.
            const problem = login.headers.get('content-type')?.includes('application/problem+json') ? ((await login.json().catch(() => null)) as { code?: string } | null) : null;
            if (!problem || problem.code === 'access_required') {
              log('Sign-in is behind Cloudflare Access, as set. This computer was turned away, which is right. Open the dashboard from an enrolled device to check it.');
              return;
            }
            last += '. Sign-in answered a computer that Cloudflare Access should have turned away';
          }
        }
      } catch (error) {
        last = (error as Error).message;
      }
    }
    // On the Free plan, scrypt runs past the CPU limit, so the first sign of it is a login that errors.
    const hint = loginFailing ? '\nLogin is erroring. Check that this account is on Workers Paid: the Free plan cannot run password hashing.' : '';
    throw new Error(`The deployment did not become healthy: ${last}${hint}`);
  }

  /** Prints every check and returns false if any failed. Creates nothing. */
  function preflight(options: Pick<DeployOptions, 'analytics' | 'emailFrom' | 'publicUrl' | 'cloudflareEmail'>): boolean {
    const checks = runPreflight((args) => wrangler(args), {
      nodeVersion: process.version,
      accountIdFromEnv: process.env.CLOUDFLARE_ACCOUNT_ID,
      resendKey: Boolean(process.env.RESEND_API_KEY),
      ...(options.cloudflareEmail === undefined ? {} : { cloudflareEmail: options.cloudflareEmail }),
      ...(options.analytics === undefined ? {} : { analytics: options.analytics }),
      emailFrom: options.emailFrom,
      publicUrl: options.publicUrl,
    });
    log(formatChecks(checks));
    return !hasFailure(checks);
  }

  /** Deploying an older release over a newer one could run code that does not know the schema. */
  function refuseOlder(state: State) {
    if (state.version && compareVersions(release, state.version) < 0) {
      throw new Error(`This checkout is ${release}, older than the deployed ${state.version}. Check out ${state.version} or newer. To undo an upgrade, use oc rollback.`);
    }
  }

  const currentVersionId = (state: State): string => {
    const status = JSON.parse(wrangler(['deployments', 'status', '--json', '-c', configPath(state.name)])) as { versions?: { version_id: string; percentage: number }[] };
    const id = [...(status.versions ?? [])].sort((a, b) => b.percentage - a.percentage)[0]?.version_id;
    if (!id) throw new Error('Could not find the version of the Worker that is running now');
    return id;
  };

  const restoreHelp = (state: State, bookmark: string) =>
    `Only if data is damaged, restore the database to how it was before the upgrade. This sets aside every write since then, and prints how to undo it:\n  pnpm oc restore --env ${state.name} --bookmark ${bookmark} --confirm ${state.name}`;

  async function rollBackWorker(state: State, versionId: string, message: string) {
    wrangler(['rollback', versionId, '--name', `oc-${state.name}`, '--message', message, '--yes'], { ci: true });
    await verify(state);
  }

  const backups = createBackups<State>({ wrangler, log, load, save, render, migrate, deployWorker, verify, configPath, dirOf, release, ...(deps.now ? { now: deps.now } : {}) });

  return {
    preflight,
    backup: backups.backup,
    restore: backups.restore,

    /**
     * Upgrades a deployment to this checkout. The old Worker runs against the new schema until the new
     * one is live, which the expand/contract rule makes safe. See docs/operations/deployment.md#upgrades.
     */
    async upgrade(name: string) {
      const state = load(name);
      if (!state.initialized || !state.publicBaseUrl) throw new Error(`No deployment named ${name} in .openchat. To make one, use oc deploy.`);
      const from = state.version ?? UNRECORDED_VERSION;
      refuseOlder(state);
      if (compareVersions(from, UPGRADE_FROM_AT_LEAST) < 0) throw new Error(`${release} cannot upgrade ${from} directly. Upgrade to ${UPGRADE_FROM_AT_LEAST} first.`);
      if (!preflight({})) throw new Error('\nFix the items marked FAIL, then run this again. Nothing was changed.');

      log(`Upgrading ${name} from ${from} to ${release}`);
      build();
      render(state);
      const previousVersionId = currentVersionId(state);
      const bookmark = (JSON.parse(wrangler(['d1', 'time-travel', 'info', databaseName(state), '--json', '-c', configPath(name)], { ci: true })) as { bookmark?: string }).bookmark;
      if (!bookmark) throw new Error('Could not record a Time Travel bookmark, so nothing was changed');
      state.lastUpgrade = { from, to: release, at: new Date().toISOString(), previousVersionId, bookmark };
      save(state);
      log(`Recorded the Worker version ${previousVersionId} and the database bookmark ${bookmark}`);

      try {
        migrate(state);
      } catch (error) {
        throw new Error(`A migration failed. The old Worker is still running and was not changed.\n${describeFailure(error)}\n\n${restoreHelp(state, bookmark)}`, { cause: error });
      }
      deployWorker(state);
      try {
        await verify(state);
      } catch (error) {
        log(`${(error as Error).message}\nRolling the Worker back to ${previousVersionId}`);
        await rollBackWorker(state, previousVersionId, `oc upgrade: ${release} was unhealthy`);
        state.lastUpgrade.rolledBackAt = new Date().toISOString();
        save(state);
        throw new Error(`The upgrade to ${release} was rolled back, and ${from} is running again. The database keeps the new schema, which ${from} can use.\n\n${restoreHelp(state, bookmark)}`, { cause: error });
      }
      state.version = release;
      save(state);
      log(`\nUpgraded ${name} to ${release}: ${state.publicBaseUrl}`);
      sourceHint(state);
      log(`To undo it: pnpm oc rollback --env ${name}`);
    },

    /** Puts back the Worker from before the last upgrade. The database is left alone. */
    async rollback(name: string) {
      const state = load(name);
      const last = state.lastUpgrade;
      if (!last || last.rolledBackAt) throw new Error(`No upgrade of ${name} to roll back`);
      render(state);
      log(`Rolling ${name} back from ${last.to} to ${last.from}`);
      await rollBackWorker(state, last.previousVersionId, `oc rollback to ${last.from}`);
      last.rolledBackAt = new Date().toISOString();
      state.version = last.from;
      save(state);
      log(`\n${last.from} is running again. The database keeps the new schema, which ${last.from} can use.`);
      log(restoreHelp(state, last.bookmark));
    },

    async deploy(options: DeployOptions) {
      if (options.publicUrl) assertPublicUrl(options.publicUrl);
      if (options.ownerEmail) assertEmail(options.ownerEmail);
      const state = load(options.name);
      refuseOlder(state);
      if (options.limitFlag) state.limits = mergeLimitFlags(state.limits, options.limitFlag);
      state.security = mergeSecurityFlags(state.security, options.securityContact, options.securityPolicy);
      if (!state.security) delete state.security;
      state.sourceUrl = mergeSourceFlag(state.sourceUrl, options.sourceUrl);
      if (!state.sourceUrl) delete state.sourceUrl;
      const hadAccess = Boolean(state.access);
      state.access = mergeAccessFlags(state.access, options.accessTeam, options.accessAud, options.noAccess === true);
      if (!state.access) delete state.access;
      if (hadAccess && !state.access) log('Taking the Cloudflare Access check out of this deployment. The dashboard and the API answer the whole internet again, unless your Access application still stands in front.');
      const hadSso = state.sso;
      state.sso = mergeSsoFlags(state.sso, options.sso ?? { off: false }, Boolean(process.env.SSO_CLIENT_SECRET));
      if (!state.sso) delete state.sso;
      if (hadSso && !state.sso) log('Taking single sign-on out of this deployment. Sessions made with it end, and people sign in with a code or their password again.');
      if (state.sso?.only && !hadSso?.only) log('From this deploy, single sign-on is the only way in. Everyone signed in another way has to sign in again. To undo it: --sso-only off');
      if (options.updateCheck !== undefined) {
        if (options.updateCheck !== 'off' && options.updateCheck !== 'on') throw new Error('--update-check takes off or on');
        if (options.updateCheck === 'off') state.updateCheck = false;
        else delete state.updateCheck;
      }
      if (!state.initialized && !options.ownerEmail) throw new Error('A first deploy needs --owner-email');
      if (options.analytics) state.analyticsEngine = true;
      if (options.assistant && options.noAssistant) throw new Error('--assistant cannot go with --no-assistant');
      if (options.assistant) state.assistant = true;
      if (options.noAssistant) {
        if (state.assistant) log(`Taking the AI assistant out of this deployment. Its index, ${assistantIndexName(state.name)}, is kept. Delete it with wrangler vectorize delete if you no longer want it.`);
        delete state.assistant;
      }
      if (options.noRelay) {
        if (options.relayUrl || options.relayId || options.relayBundleIds) throw new Error('--no-relay cannot go with --relay-url, --relay-id, or --relay-bundle-ids');
        if (state.relay) log(`Taking ${state.relay.url} out of this deployment. If you have not yet, disconnect in the dashboard first (Workspaces, Push notifications), so that the relay erases what it holds.`);
        delete state.relay;
      }
      if (options.relayUrl || options.relayId || options.relayBundleIds) {
        if (!options.relayUrl || !options.relayId || !options.relayBundleIds) throw new Error('A relay needs --relay-url, --relay-id, and --relay-bundle-ids together');
        assertPublicUrl(options.relayUrl);
        state.relay = { url: options.relayUrl.replace(/\/+$/, ''), id: options.relayId, bundleIds: options.relayBundleIds };
      }
      if (options.publicUrl) state.publicBaseUrl = options.publicUrl;

      if (!preflight(options)) throw new Error('\nFix the items marked FAIL, then run this again. Nothing was created by this check.');
      if (options.cloudflareEmail) {
        assertEmail(options.emailFrom ?? '');
        state.cloudflareEmailFrom = options.emailFrom!;
      } else if (process.env.RESEND_API_KEY) {
        delete state.cloudflareEmailFrom;
      }
      if (options.replyEmail === 'none') {
        if (state.replyEmailAddress) log(`Answers by email are off from this deploy. The Email Routing rule for ${state.replyEmailAddress} is kept: delete it in the Cloudflare dashboard if you no longer want it.`);
        delete state.replyEmailAddress;
        delete state.replyRoutingFor;
      } else if (options.replyEmail) {
        const address = options.replyEmail.trim().toLowerCase();
        assertEmail(address);
        // A local part is at most 64 characters, and the code after the plus takes 53 of them.
        if (address.split('@')[0]!.length > 11 || address.includes('+')) throw new Error('--reply-email needs a name of at most 11 characters before the @, without a plus, such as reply@mail.example.com');
        state.replyEmailAddress = address;
      }
      if (state.replyEmailAddress && !state.cloudflareEmailFrom) throw new Error('--reply-email needs --cloudflare-email: answers arrive through Cloudflare Email Routing');
      if (options.inboxEmail === 'none') {
        if (state.inboxEmailAddress) log(`Email to support addresses is off from this deploy. The Email Routing rule for ${state.inboxEmailAddress} is kept: delete it in the Cloudflare dashboard if you no longer want it.`);
        delete state.inboxEmailAddress;
        delete state.inboxRoutingFor;
      } else if (options.inboxEmail) {
        const address = options.inboxEmail.trim().toLowerCase();
        assertEmail(address);
        // A local part is at most 64 characters, and the code after the plus takes 33 of them.
        if (address.split('@')[0]!.length > 31 || address.includes('+')) throw new Error('--inbox-email needs a name of at most 31 characters before the @, without a plus, such as inbox@mail.example.com');
        if (address === state.replyEmailAddress) throw new Error('--inbox-email must not be the same address as --reply-email');
        state.inboxEmailAddress = address;
      }
      if (state.inboxEmailAddress && !state.cloudflareEmailFrom) throw new Error('--inbox-email needs --cloudflare-email: email arrives through Cloudflare Email Routing');
      await createResources(state, options.location);
      buildAndDeploy(state);
      receiveReplies(state);
      await setSecrets(state, options.emailFrom);
      if (Boolean(process.env.TURNSTILE_SECRET_KEY) !== Boolean(options.turnstileSiteKey)) throw new Error('TURNSTILE_SECRET_KEY and --turnstile-site-key go together');
      if (options.turnstileSiteKey) putSecrets(state, { TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY!, TURNSTILE_SITE_KEY: options.turnstileSiteKey });
      // Continue with Google (ADR-0025). Secrets, like Turnstile's, so that later deploys keep them.
      if (Boolean(process.env.GOOGLE_CLIENT_SECRET) !== Boolean(options.googleClientId)) throw new Error('GOOGLE_CLIENT_SECRET and --google-client-id go together');
      if (options.googleClientId) putSecrets(state, { GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET!, GOOGLE_CLIENT_ID: options.googleClientId });
      if (process.env.SSO_CLIENT_SECRET && state.sso) putSecrets(state, { SSO_CLIENT_SECRET: process.env.SSO_CLIENT_SECRET });
      // Slack (ADR-0039), the operator's own app. Secrets too, so that later deploys keep them.
      const slackGiven = [options.slackClientId, process.env.SLACK_CLIENT_SECRET, process.env.SLACK_SIGNING_SECRET].filter(Boolean).length;
      if (slackGiven !== 0 && slackGiven !== 3) throw new Error('--slack-client-id, SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET go together');
      if (options.slackClientId) putSecrets(state, { SLACK_CLIENT_ID: options.slackClientId, SLACK_CLIENT_SECRET: process.env.SLACK_CLIENT_SECRET!, SLACK_SIGNING_SECRET: process.env.SLACK_SIGNING_SECRET! });
      const ownerLink = await initialize(state, options);
      await verify(state);
      state.version = release;
      save(state);

      log(`\nDeployed ${release}: ${state.publicBaseUrl}`);
      if (ownerLink) {
        if (state.sso?.only) log(`\nThe owner signs in through ${state.sso.name ?? 'single sign-on'}, with the address given as --owner-email.`);
        else log(`\nSet the owner's password within one hour. This link is shown only once:\n${ownerLink}`);
      }
      sourceHint(state);
      if (!state.security) log(`\nNo security contact is set, so /.well-known/security.txt answers 404. To publish one: --security-contact mailto:security@example.com`);
      if (!process.env.RESEND_API_KEY && !state.cloudflareEmailFrom) {
        log('\nNo email provider was set in this run. Without one, resets and new account links are not delivered.');
        log(`Use --cloudflare-email, or RESEND_API_KEY, with --email-from, then deploy again. Until then: pnpm oc recover --env ${options.name} --email <address>`);
      }
    },

    /** Reads the four operator health checks. True unless one of them fails. */
    async health(name: string): Promise<boolean> {
      const state = load(name);
      if (!state.publicBaseUrl) throw new Error(`No deployment named ${name} in .openchat`);
      if (!state.operatorTokenSet || !existsSync(operatorTokenPath(name))) {
        throw new Error(`${name} has no operator token on this computer. Run pnpm oc deploy --env ${name} once to create one.`);
      }
      const token = readFileSync(operatorTokenPath(name), 'utf8').trim();
      let healthy = true;
      for (const check of HEALTH_CHECKS) {
        let line: string;
        try {
          const response = await fetch(`${state.publicBaseUrl}/health/${check}`, { headers: { authorization: `Bearer ${token}` } });
          const result = (await response.json().catch(() => null)) as HealthResult | null;
          if (!result || typeof result.status !== 'string') {
            healthy = false;
            line = `FAIL ${check}: answered ${response.status}`;
          } else {
            if (result.status === 'fail') healthy = false;
            const problems = result.problems.length > 0 ? ` (${result.problems.join(', ')})` : '';
            line = `${result.status.toUpperCase().padEnd(4)} ${check}${problems}: ${describeHealth(check, result)}`;
          }
        } catch (error) {
          healthy = false;
          line = `FAIL ${check}: ${(error as Error).message}`;
        }
        log(line);
      }
      return healthy;
    },

    /** Works with no email provider. Holding Cloudflare access is the proof of authority. */
    async recover(name: string, email: string) {
      assertEmail(email);
      const state = load(name);
      if (!state.initialized || !state.publicBaseUrl) throw new Error(`No initialised deployment named ${name} in .openchat`);
      render(state);
      const token = generateOpaqueToken();
      const output = wrangler(['d1', 'execute', databaseName(state), '--remote', '--yes', '--json', '-c', configPath(name), '--command', recoverySql(email, await hashOpaqueToken(token))], { ci: true });
      const changes = (JSON.parse(output) as { meta?: { changes?: number } }[])[0]?.meta?.changes ?? 0;
      if (changes !== 1) throw new Error(`No active account for ${email}`);
      log(`Set a new password within one hour. Using this link signs the account out everywhere:\n${resetLink(state.publicBaseUrl, token)}`);
    },
  };
}

export const HEALTH_CHECKS = ['database', 'queues', 'realtime', 'notifications'] as const;
type HealthResult = { status: 'ok' | 'warn' | 'fail'; problems: string[] } & Record<string, unknown>;

const megabytes = (bytes: unknown) => (typeof bytes === 'number' ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : 'unknown size');
const secondsAgo = (value: unknown) => (typeof value === 'number' ? `${value} s ago` : 'never');

/** One line for each check, from the fields its contract defines. */
export function describeHealth(check: (typeof HEALTH_CHECKS)[number], r: HealthResult): string {
  if (check === 'database') return `${String(r.latencyMs)} ms, ${megabytes(r.sizeBytes)} of ${megabytes(r.sizeLimitBytes)}, migration ${String(r.migration ?? 'unknown')}`;
  if (check === 'queues') return `heartbeat ${secondsAgo(r.heartbeatAgeSeconds)}, oldest outbox row ${r.oldestPendingOutboxSeconds === null ? 'none' : secondsAgo(r.oldestPendingOutboxSeconds)}, ${String(r.unreviewedFailedJobs)} failed jobs to review`;
  if (check === 'realtime') return r.roundTripMs === null ? 'no answer' : `${String(r.roundTripMs)} ms round trip`;
  return `relay ${String(r.relay)}${typeof r.roundTripMs === 'number' ? `, ${r.roundTripMs} ms` : ''}`;
}
