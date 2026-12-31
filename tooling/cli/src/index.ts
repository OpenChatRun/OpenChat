/** The operator CLI. `deploy` is the basic form from Milestone 1a, and `upgrade` and the polish arrive in Milestone 5. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createButtonDeployer } from './button';
import { createDeployer } from './deploy';
import { renderConfig, type DeploymentState } from './render-config';
import { releaseVersion } from './releases';
import { slackManifest } from './slack-manifest';
import { ABUSE_LIMITS } from '@openchat/shared';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function usage(): never {
  console.error(`Usage:
  pnpm oc preflight [--analytics] [--public-url <https origin>] [--cloudflare-email] [--email-from <address>]
  pnpm oc deploy --env <name> --owner-email <address> [--owner-name <name>] [--workspace <name>]
                 [--public-url <https origin>] [--location <hint>] [--analytics] [--cloudflare-email] [--email-from <address>]
                 [--reply-email <address> | none]      where visitors' answers to reply emails arrive (ADR-0029)
                 [--inbox-email <address> | none]      where email forwarded from support addresses arrives (ADR-0030)
                 [--security-contact <mailto:...|https://...>[,...] | none] [--security-policy <https://...>]
                 [--source-url <https://...> | none]   where users get your source, if you changed the code
                 [--update-check off | on]             whether admins are told of a newer release; on unless turned off
                 [--access-team <team> --access-aud <tag> | --no-access]
                                                       the dashboard and staff API only through Cloudflare Access,
                                                       for teams on Cloudflare's client, WARP (ADR-0048)
                 [--sso-issuer <https://...> --sso-client-id <id> | --no-sso]
                 [--sso-name <name>] [--sso-only on | off]
                                                       sign-in with your own identity provider, such as Okta or
                                                       Microsoft Entra, and whether it is the only way in (ADR-0050)
                 [--assistant | --no-assistant]   the AI assistant, on Workers AI and Vectorize (ADR-0022)
  pnpm oc upgrade --env <name>      after checking out a newer release
  pnpm oc rollback --env <name>     puts back the Worker from before the last upgrade
  pnpm oc recover --env <name> --email <address>
  pnpm oc health --env <name>       the operator health checks, with the token oc deploy kept
  pnpm oc backup --env <name> [--out <directory>]
                                    exports the database to this computer, and checks the export loads
  pnpm oc restore --env <name> --confirm <name> (--bookmark <bookmark> | --timestamp <time>)
                                    Time Travel, in place, within 30 days. Prints how to undo it
  pnpm oc restore --env <name> --confirm <name> --from <backup.sql>
                                    into a new database, which the Worker then uses. The old one is kept
  pnpm oc restore --env <name> --confirm <name> --database <name>
                                    back to a database kept by an earlier restore
  pnpm oc render --env <name>
  pnpm oc button-config             writes the root wrangler.jsonc, which the Deploy to Cloudflare button reads
  pnpm oc button-deploy [--config <file>]
                                    what that button runs: migrations, signing keys on the first run, the Worker
  pnpm oc slack-manifest --url <https origin>
                                    prints the Slack app to create for this installation (ADR-0039)

RESEND_API_KEY, TURNSTILE_SECRET_KEY and GOOGLE_CLIENT_SECRET are read from the environment, so that they stay out of shell history.
TURNSTILE_SECRET_KEY needs --turnstile-site-key. Websites can then require Turnstile for new visitors.
GOOGLE_CLIENT_SECRET needs --google-client-id, from your own Google OAuth client. Then the sign-in page offers
Continue with Google, for people whose account email is their Google address.
SSO_CLIENT_SECRET, also from the environment, goes with --sso-issuer and --sso-client-id. Alone, it replaces the last one.
SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET, also from the environment, need --slack-client-id, from the Slack app
made with pnpm oc slack-manifest. Then supervisors can connect Slack under Integrations.

Push to the iPhone app, on deploy, through a notification relay such as the managed one. All three together, and
remembered for later deploys. The signing key is generated once:
  --relay-url <https://...> --relay-id <id> --relay-bundle-ids <a,b>
  --no-relay   takes it out again. Disconnect in the dashboard first, so that the relay erases its records.

Limits for every website, on deploy. Each is remembered for later deploys, and "default" goes back to its default:
${Object.values(ABUSE_LIMITS).map((limit) => `  --${limit.flag} <${limit.min} to ${limit.max}>, default ${limit.default}`).join('\n')}`);
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2).filter((a) => a !== '--');
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const env = flag('env');
/** pnpm runs this from tooling/cli, so a relative path is taken from where the command was typed. */
const userPath = (value: string | undefined) => (value === undefined ? undefined : resolve(process.env.INIT_CWD ?? process.cwd(), value));

if (command === 'preflight') {
  const ready = createDeployer(root).preflight({ analytics: rest.includes('--analytics'), emailFrom: flag('email-from'), publicUrl: flag('public-url'), cloudflareEmail: rest.includes('--cloudflare-email') });
  process.exit(ready ? 0 : 1);
}
if (command === 'slack-manifest') {
  const url = flag('url');
  if (!url) usage();
  try {
    console.log(JSON.stringify(slackManifest(url), null, 2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  process.exit(0);
}
if (command === 'button-config') {
  createButtonDeployer(root).writeConfig();
  console.log('Wrote wrangler.jsonc');
  process.exit(0);
}
if (command === 'button-deploy') {
  await createButtonDeployer(root)
    .deploy({ configPath: userPath(flag('config')) })
    .catch((error: unknown) => {
      console.error((error as Error).message);
      process.exit(1);
    });
  process.exit(0);
}
if (!env) usage();

async function main(name: string) {
  const deployer = createDeployer(root);
  if (command === 'deploy') {
    await deployer.deploy({
      name,
      ownerEmail: flag('owner-email'),
      ownerName: flag('owner-name'),
      workspaceName: flag('workspace'),
      publicUrl: flag('public-url'),
      location: flag('location'),
      analytics: rest.includes('--analytics'),
      emailFrom: flag('email-from'),
      turnstileSiteKey: flag('turnstile-site-key'),
      googleClientId: flag('google-client-id'),
      slackClientId: flag('slack-client-id'),
      limitFlag: flag,
      relayUrl: flag('relay-url'),
      relayId: flag('relay-id'),
      relayBundleIds: flag('relay-bundle-ids'),
      noRelay: rest.includes('--no-relay'),
      assistant: rest.includes('--assistant'),
      noAssistant: rest.includes('--no-assistant'),
      securityContact: flag('security-contact'),
      securityPolicy: flag('security-policy'),
      sourceUrl: flag('source-url'),
      updateCheck: flag('update-check'),
      accessTeam: flag('access-team'),
      accessAud: flag('access-aud'),
      noAccess: rest.includes('--no-access'),
      sso: { issuer: flag('sso-issuer'), clientId: flag('sso-client-id'), name: flag('sso-name'), only: flag('sso-only'), off: rest.includes('--no-sso') },
      cloudflareEmail: rest.includes('--cloudflare-email'),
      replyEmail: flag('reply-email'),
      inboxEmail: flag('inbox-email'),
    });
    return;
  }
  if (command === 'upgrade') return deployer.upgrade(name);
  if (command === 'rollback') return deployer.rollback(name);
  if (command === 'health') {
    if (!(await deployer.health(name))) process.exitCode = 1;
    return;
  }
  if (command === 'backup') {
    await deployer.backup(name, { out: userPath(flag('out')) });
    return;
  }
  if (command === 'restore') {
    const confirm = flag('confirm');
    const [bookmark, timestamp, from, database] = [flag('bookmark'), flag('timestamp'), userPath(flag('from')), flag('database')];
    const given = [bookmark, timestamp, from, database].filter((v) => v !== undefined);
    if (given.length !== 1) usage();
    if (bookmark) await deployer.restore(name, { confirm, bookmark });
    else if (timestamp) await deployer.restore(name, { confirm, timestamp });
    else if (from) await deployer.restore(name, { confirm, from });
    else await deployer.restore(name, { confirm, database: database! });
    return;
  }
  if (command === 'recover') {
    const email = flag('email');
    if (!email) usage();
    await deployer.recover(name, email);
    return;
  }
  if (command !== 'render') usage();
  const dir = join(root, '.openchat', name);
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as DeploymentState;
  const serviceDir = join(root, 'services', 'api');
  const out = join(dir, 'api.wrangler.jsonc');
  const rendered = renderConfig(readFileSync(join(serviceDir, 'wrangler.template.jsonc'), 'utf8'), state, relative(dirname(out), serviceDir), releaseVersion(root));
  mkdirSync(dir, { recursive: true });
  writeFileSync(out, `${JSON.stringify(rendered, null, 2)}\n`);
  console.log(`Rendered ${relative(root, out)}`);
}

main(env).catch((error: unknown) => {
  console.error((error as Error).message);
  process.exit(1);
});
