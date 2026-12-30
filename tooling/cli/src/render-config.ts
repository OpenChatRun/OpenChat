/**
 * Renders a Worker's committed template into a deployment's own config. Wrangler can write generated
 * IDs back into its config, which would dirty a checkout, so real IDs live in .openchat/<env>/ instead.
 * See docs/operations/deployment.md.
 */
import { ABUSE_LIMITS, type AbuseLimitName, type AbuseLimits, isHttpsUrl, parseAbuseLimit, parseSecurityContacts } from '@openchat/shared';
import { parse, type ParseError } from 'jsonc-parser';

export interface DeploymentState {
  /** Short deployment name, used as a prefix for every resource. */
  name: string;
  d1DatabaseId: string;
  /** Set only after `oc restore` moved the deployment to a new database. Otherwise oc-<name>. */
  d1DatabaseName?: string | undefined;
  /**
   * Analytics Engine must be enabled once per account in the Cloudflare dashboard, and a deploy that
   * binds it fails until then. So it is opt-in, and the Worker treats the binding as optional.
   */
  analyticsEngine?: boolean;
  /** The sending address, for a deployment using Cloudflare Email Service. The binding can send from nothing else. */
  cloudflareEmailFrom?: string;
  /** Where visitors' answers to reply emails arrive (ADR-0029), such as reply@mail.example.com. Needs Cloudflare email. */
  replyEmailAddress?: string | undefined;
  /** Where email forwarded from websites' support addresses arrives (ADR-0030), such as inbox@mail.example.com. Needs Cloudflare email. */
  inboxEmailAddress?: string | undefined;
  /** Only what the operator chose. Anything left out takes its default in the Worker. */
  limits?: Partial<AbuseLimits> | undefined;
  /** For /.well-known/security.txt. Without it, that answers 404. */
  security?: SecuritySettings | undefined;
  /** Where users can get this installation's source, for an operator who changed it. See docs/operations/licensing.md. */
  sourceUrl?: string | undefined;
  /** False when the operator turned off the dashboard's notice of a newer release, with --update-check off. */
  updateCheck?: boolean | undefined;
  /** The staff side behind Cloudflare Access (ADR-0048): the Zero Trust team name and the Access application's audience tag. */
  access?: AccessSettings | undefined;
  /** Single sign-on (ADR-0050). Its client secret is a Worker secret, set separately. */
  sso?: SsoSettings | undefined;
  /** The AI assistant (ADR-0022): Workers AI and a Vectorize index, oc-<name>-assistant. Opt-in, because both are billed. */
  assistant?: boolean;
  /** Push is opt-in until a managed relay exists. Its signing key is a secret, set separately. */
  relay?: { url: string; id: string; bundleIds: string } | undefined;
}

interface Template {
  name: string;
  main: string;
  assets?: { directory: string };
  d1_databases?: { binding: string; database_name: string; database_id: string; migrations_dir?: string }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
  queues?: {
    producers?: { binding: string; queue: string }[];
    consumers?: { queue: string; dead_letter_queue?: string; [setting: string]: unknown }[];
  };
  analytics_engine_datasets?: { binding: string; dataset: string }[];
  [key: string]: unknown;
}

const NAME = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * Applies what `flag` finds to what the deployment already chose, which is kept for later deploys. The word
 * `default` goes back to the default. A value outside what a setting can take stops the deploy.
 */
export function mergeLimitFlags(current: Partial<AbuseLimits> | undefined, flag: (name: string) => string | undefined): Partial<AbuseLimits> {
  const merged = { ...current };
  for (const name of Object.keys(ABUSE_LIMITS) as AbuseLimitName[]) {
    const setting = ABUSE_LIMITS[name];
    const value = flag(setting.flag);
    if (value === undefined) continue;
    if (value === 'default') {
      delete merged[name];
      continue;
    }
    const parsed = parseAbuseLimit(name, value);
    if (parsed === null) throw new Error(`--${setting.flag} must be a whole number from ${setting.min} to ${setting.max}, or "default"`);
    merged[name] = parsed;
  }
  return merged;
}

export interface SecuritySettings {
  /** mailto: or https: contacts, comma separated. */
  contact: string;
  /** An https: URL of a disclosure policy. */
  policy?: string | undefined;
}

/**
 * Applies --security-contact and --security-policy to what the deployment already has. `none` removes the
 * contact, and with it the file. A contact must be mailto: or https:, so that a mistake is not published.
 */
export function mergeSecurityFlags(current: SecuritySettings | undefined, contact: string | undefined, policy: string | undefined): SecuritySettings | undefined {
  if (contact === 'none') {
    if (policy !== undefined) throw new Error('--security-policy needs a contact');
    return undefined;
  }
  const next = contact === undefined ? current : { ...current, contact };
  if (policy !== undefined) {
    if (!next) throw new Error('--security-policy needs --security-contact too');
    if (policy === 'none') delete next.policy;
    else if (!isHttpsUrl(policy)) throw new Error('--security-policy must be an https:// URL');
    else next.policy = policy;
  }
  if (next && !parseSecurityContacts(next.contact)) {
    throw new Error('--security-contact takes up to five mailto: addresses or https:// URLs, separated by commas, such as mailto:security@example.com');
  }
  return next;
}

/** The Worker variables that /.well-known/security.txt reads. */
export const securityVars = (security: SecuritySettings | undefined) =>
  security ? { SECURITY_CONTACT: security.contact, ...(security.policy ? { SECURITY_POLICY: security.policy } : {}) } : {};

/**
 * Applies --source-url. `none` goes back to the project's source at the deployed release, which is right only
 * for an unchanged release. The AGPL asks that users of a changed one be offered its source.
 */
export function mergeSourceFlag(current: string | undefined, value: string | undefined): string | undefined {
  if (value === undefined) return current;
  if (value === 'none') return undefined;
  if (!isHttpsUrl(value)) throw new Error('--source-url must be an https:// URL where your users can get the source you deploy');
  return value;
}

export interface AccessSettings {
  team: string;
  audience: string;
}

/**
 * Applies --access-team and --access-aud, which go together and are remembered, and --no-access, which opens the
 * staff side to the internet again. The team is given as its name or as <name>.cloudflareaccess.com.
 */
export function mergeAccessFlags(current: AccessSettings | undefined, team: string | undefined, audience: string | undefined, off: boolean): AccessSettings | undefined {
  if (off) {
    if (team !== undefined || audience !== undefined) throw new Error('--no-access cannot go with --access-team or --access-aud');
    return undefined;
  }
  if (team === undefined && audience === undefined) return current;
  const next = { team: (team ?? current?.team ?? '').toLowerCase().replace(/^https:\/\//, '').replace(/\.cloudflareaccess\.com\/?$/, ''), audience: (audience ?? current?.audience ?? '').toLowerCase() };
  if (!next.team || !next.audience) throw new Error('Cloudflare Access needs --access-team and --access-aud together');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(next.team)) throw new Error('--access-team is your Zero Trust team name, such as acme for acme.cloudflareaccess.com');
  if (!/^[a-f0-9]{64}$/.test(next.audience)) throw new Error("--access-aud is the Access application's audience tag: 64 letters and digits, shown on the application's page in Zero Trust");
  return next;
}

export interface SsoSettings {
  issuer: string;
  clientId: string;
  name?: string;
  only?: true;
}

export interface SsoFlags {
  issuer?: string | undefined;
  clientId?: string | undefined;
  name?: string | undefined;
  only?: string | undefined;
  off: boolean;
}

/**
 * Applies --sso-issuer, --sso-client-id, --sso-name and --sso-only, which are remembered, and --no-sso. `hasSecret`
 * says whether SSO_CLIENT_SECRET is set for this run, which the first one needs, and so does another issuer or client.
 */
export function mergeSsoFlags(current: SsoSettings | undefined, flags: SsoFlags, hasSecret: boolean): SsoSettings | undefined {
  const { issuer, clientId, name, only, off } = flags;
  const given = [issuer, clientId, name, only].some((value) => value !== undefined);
  if (off) {
    if (given || hasSecret) throw new Error('--no-sso cannot go with SSO_CLIENT_SECRET or another --sso option');
    return undefined;
  }
  if (!given && !hasSecret) return current;
  const next: SsoSettings = { issuer: (issuer ?? current?.issuer ?? '').trim(), clientId: (clientId ?? current?.clientId ?? '').trim() };
  if (!next.issuer || !next.clientId) throw new Error('Single sign-on needs --sso-issuer, --sso-client-id and SSO_CLIENT_SECRET together');
  if ((next.issuer !== current?.issuer || next.clientId !== current?.clientId) && !hasSecret) throw new Error('Set SSO_CLIENT_SECRET in the environment too, for this --sso-issuer and --sso-client-id');
  if (/^(https:\/\/)?accounts\.google\.com\/?$/i.test(next.issuer)) throw new Error('Google signs in every Google account. Use --google-client-id and GOOGLE_CLIENT_SECRET instead');
  if (!URL.canParse(next.issuer) || new URL(next.issuer).protocol !== 'https:' || /[?#]/.test(next.issuer)) throw new Error("--sso-issuer is an https address, exactly as your provider's discovery document names it");
  const label = name?.trim() ?? current?.name;
  if (label && label.length > 60) throw new Error('--sso-name takes up to 60 characters');
  if (label) next.name = label;
  if (only !== undefined && only !== 'on' && only !== 'off') throw new Error('--sso-only takes on or off');
  if (only === undefined ? current?.only : only === 'on') next.only = true;
  return next;
}

export function parseTemplate(source: string): Template {
  const errors: ParseError[] = [];
  const template = parse(source, errors, { allowTrailingComma: true }) as Template;
  if (errors.length > 0) throw new Error(`Invalid template: ${errors.length} parse error(s)`);
  return template;
}

export const assistantIndexName = (name: string) => `oc-${name}-assistant`;
/** The assistant's replies, and its dead letters. Created by `--assistant` alone, like the index. */
export const assistantQueueNames = (name: string) => [`oc-${name}-assistant-dlq`, `oc-${name}-assistant`];

const renameResource = (value: string, name: string) => value.replace(/^oc-local/, `oc-${name}`);

/**
 * `relativeRoot` is the path from the rendered file back to the Worker's directory. `release` is the version
 * being deployed, which the discovery document publishes.
 */
export function renderConfig(templateSource: string, state: DeploymentState, relativeRoot: string, release?: string): Template {
  if (!NAME.test(state.name)) throw new Error('Deployment names must be lowercase letters, numbers, and hyphens');
  const t = structuredClone(parseTemplate(templateSource));
  const rebase = (path: string) => `${relativeRoot}/${path.replace(/^\.\//, '')}`;

  t.name = `oc-${state.name}`;
  t.main = rebase(t.main);
  delete t.$schema;
  if (t.assets) t.assets.directory = rebase(t.assets.directory);
  for (const db of t.d1_databases ?? []) {
    db.database_name = state.d1DatabaseName ?? renameResource(db.database_name, state.name);
    db.database_id = state.d1DatabaseId;
    if (db.migrations_dir) db.migrations_dir = rebase(db.migrations_dir);
  }
  for (const bucket of t.r2_buckets ?? []) bucket.bucket_name = renameResource(bucket.bucket_name, state.name);
  for (const producer of t.queues?.producers ?? []) producer.queue = renameResource(producer.queue, state.name);
  for (const consumer of t.queues?.consumers ?? []) {
    consumer.queue = renameResource(consumer.queue, state.name);
    if (consumer.dead_letter_queue) consumer.dead_letter_queue = renameResource(consumer.dead_letter_queue, state.name);
  }
  if (state.analyticsEngine) {
    for (const dataset of t.analytics_engine_datasets ?? []) dataset.dataset = dataset.dataset.replace(/^oc_local/, `oc_${state.name.replaceAll('-', '_')}`);
  } else {
    delete t.analytics_engine_datasets;
  }
  const limits = Object.entries(state.limits ?? {}).map(([name, value]) => [ABUSE_LIMITS[name as AbuseLimitName].variable, String(value)]);
  if (limits.length > 0) t.vars = { ...(t.vars as object | undefined), ...Object.fromEntries(limits) };
  if (state.relay) t.vars = { ...(t.vars as object | undefined), RELAY_URL: state.relay.url, RELAY_ID: state.relay.id, RELAY_BUNDLE_IDS: state.relay.bundleIds };
  if (state.security) t.vars = { ...(t.vars as object | undefined), ...securityVars(state.security) };
  if (release) t.vars = { ...(t.vars as object | undefined), OPENCHAT_VERSION: release };
  if (state.sourceUrl) t.vars = { ...(t.vars as object | undefined), SOURCE_URL: state.sourceUrl };
  if (state.replyEmailAddress && state.cloudflareEmailFrom) t.vars = { ...(t.vars as object | undefined), REPLY_EMAIL_ADDRESS: state.replyEmailAddress };
  if (state.inboxEmailAddress && state.cloudflareEmailFrom) t.vars = { ...(t.vars as object | undefined), INBOX_EMAIL_ADDRESS: state.inboxEmailAddress };
  if (state.access) t.vars = { ...(t.vars as object | undefined), ACCESS_TEAM: state.access.team, ACCESS_AUD: state.access.audience };
  if (state.sso) t.vars = { ...(t.vars as object | undefined), SSO_ISSUER: state.sso.issuer, SSO_CLIENT_ID: state.sso.clientId, ...(state.sso.name ? { SSO_NAME: state.sso.name } : {}), ...(state.sso.only ? { SSO_ONLY: 'on' } : {}) };
  if (state.updateCheck === false) t.vars = { ...(t.vars as object | undefined), UPDATE_CHECK: 'off' };
  if (state.assistant) {
    t.ai = { binding: 'AI' };
    t.vectorize = [{ binding: 'VECTORIZE', index_name: assistantIndexName(state.name) }];
    const [dlq, queue] = assistantQueueNames(state.name) as [string, string];
    t.queues ??= {};
    (t.queues.producers ??= []).push({ binding: 'ASSISTANT_QUEUE', queue });
    // One reply at a time per invocation, many at once: a model call takes seconds, and a batch would queue behind it.
    (t.queues.consumers ??= []).push(
      { queue, max_batch_size: 1, max_batch_timeout: 1, max_retries: 3, max_concurrency: 20, dead_letter_queue: dlq },
      { queue: dlq, max_batch_size: 25, max_batch_timeout: 30, max_retries: 3, max_concurrency: 1 },
    );
  }
  if (state.cloudflareEmailFrom) t.send_email = [{ name: 'EMAIL', allowed_sender_addresses: [state.cloudflareEmailFrom] }];
  return t;
}
