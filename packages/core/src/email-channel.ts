/**
 * Email forwarded from a support address, as a channel of a website (ADR-0030). An installation admin turns it on for
 * a website and gets an address, `inbox+<code>@<inbox domain>`, to forward the company's support address to. The
 * Worker's handler and job are in services/api/src/email/channel.ts. The pure parts here are tested with real headers.
 */
import { emailChannelAdminRepository, type AdminContext, type Database, type EmailChannelRow } from '@openchat/database';
import { AppError, notFound, toIso } from '@openchat/shared';

// ---------- The address ----------

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const CODE = /^[a-z2-7]{32}$/;
/** A local part is at most 64 characters: the name, a plus, and the 32 of a code. */
const MAX_NAME = 31;

/** 20 random bytes in lower-case base32, because mail servers may change the case of an address. */
export function newInboxCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

export interface InboxBase {
  name: string;
  domain: string;
}

/** The installation's inbox address, such as `inbox@mail.example.com`, or null if it cannot carry a code. */
export function parseInboxBase(address: string | undefined): InboxBase | null {
  const match = /^([a-z0-9][a-z0-9._-]*)@([a-z0-9.-]+\.[a-z]{2,})$/.exec((address ?? '').trim().toLowerCase());
  return match && match[1]!.length <= MAX_NAME ? { name: match[1]!, domain: match[2]! } : null;
}

export const inboxAddress = (base: InboxBase, code: string) => `${base.name}+${code}@${base.domain}`;

/** The code in the address an email was sent to, or null. */
export function inboxCodeFrom(to: string, base: InboxBase): string | null {
  const lower = to.trim().toLowerCase();
  const prefix = `${base.name}+`;
  const suffix = `@${base.domain}`;
  if (!lower.startsWith(prefix) || !lower.endsWith(suffix)) return null;
  const code = lower.slice(prefix.length, lower.length - suffix.length);
  return CODE.test(code) ? code : null;
}

// ---------- Who sent it ----------

const domainOf = (address: string) => address.trim().toLowerCase().split('@').pop() ?? '';

/** Relaxed DMARC alignment, without the public suffix list: one domain is the other, or under it. */
const aligned = (signer: string, from: string) => signer === from || from.endsWith(`.${signer}`) || signer.endsWith(`.${from}`);

/**
 * Whether Cloudflare proved the sender in the `From` header (ADR-0030): DMARC passed, or a DKIM signature that passed
 * belongs to that domain. SPF alone is not enough, since forwarding breaks it. `authResults` is the first
 * `Authentication-Results` header, the one Cloudflare adds; one written by anyone else proves nothing.
 */
export function isProvenSender(authResults: string | null, fromAddress: string): boolean {
  if (!authResults) return false;
  // The envelope sender (`smtp.mailfrom`) is the sender's own text, and a quoted one may hold anything, `; dmarc=pass`
  // too. Cloudflare writes DKIM and DMARC before it, so nothing is read from the first property or character that can
  // carry such text, whatever quoting follows it. The clause it cuts is dropped whole.
  const end = authResults.search(/["'(\\]|\bsmtp\./i);
  const clauses = (end < 0 ? authResults : authResults.slice(0, end)).split(';');
  if (end >= 0) clauses.pop();
  const [authserv, ...rest] = clauses;
  if (authserv?.trim().toLowerCase() !== 'mx.cloudflare.net') return false;
  const from = domainOf(fromAddress);
  if (!from) return false;
  for (const part of rest) {
    const clause = part.trim().toLowerCase();
    const dmarc = /^dmarc=pass\s(?:.*?\s)?header\.from=([a-z0-9.-]+)(?=\s|$)/.exec(clause);
    if (dmarc && dmarc[1] === from) return true;
    const dkim = /^dkim=pass\s(?:.*?\s)?header\.d=([a-z0-9.-]+)(?=\s|$)/.exec(clause);
    if (dkim && aligned(dkim[1]!, from)) return true;
  }
  return false;
}

/**
 * The first `Authentication-Results` header of a raw email, unfolded, or null. For the email handler, which has only
 * `Headers`, whose `get` joins every header of a name with commas: a sender's own header after Cloudflare's would then
 * read as part of it. Only the header section is read, and at most 64 KiB of it.
 */
export function firstAuthenticationResults(raw: Uint8Array): string | null {
  const head = new TextDecoder('latin1').decode(raw.subarray(0, 64 * 1024));
  const end = head.search(/\r?\n\r?\n/);
  const lines = (end >= 0 ? head.slice(0, end) : head).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = /^authentication-results:(.*)$/i.exec(lines[i]!);
    if (!match) continue;
    let value = match[1]!;
    for (let j = i + 1; j < lines.length && /^[ \t]/.test(lines[j]!); j++) value += ` ${lines[j]!.trim()}`;
    return value.trim();
  }
  return null;
}

/** The domain of an address, lower case, or ''. */
export const emailDomain = domainOf;

// ---------- Threads ----------

/** A Message-ID without its angle brackets, or null if it is not one. */
export function normalMessageId(value: string | null | undefined): string | null {
  const id = (value ?? '').trim().replace(/^<|>$/g, '').trim();
  return id.length > 0 && id.length <= 998 && id.includes('@') && !/\s/.test(id) ? id : null;
}

/** The address in a `From` header, lower case, or ''. The local part stops at its first @, so that a long header is read once. */
export function headerAddress(value: string | null): string {
  const header = value ?? '';
  return (/<([^<>\s@]+@[^<>\s]+)>/.exec(header)?.[1] ?? /(?<![^\s<>"@])[^\s<>"@]+@[^\s<>"]+/.exec(header)?.[0] ?? '').toLowerCase();
}

/** The Message-IDs an email answers, from In-Reply-To and References, newest first. At most 50. */
export function referencedMessageIds(inReplyTo: string | null | undefined, references: string | null | undefined): string[] {
  const ids = [...`${inReplyTo ?? ''} ${references ?? ''}`.matchAll(/<([^<>\s@]+@[^<>\s]+)>/g)].map((m) => m[1]!);
  return [...new Set(ids.reverse())].slice(0, 50);
}

export async function messageIdHash(id: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A subject is read this far at most. What is shown of it is shorter still. */
const MAX_SUBJECT_CHARS = 2000;

/** A subject fit to show: one line, no control characters, and "Re:" and "Fwd:" taken off the front. */
export function emailSubject(subject: string | null | undefined): string | null {
  // eslint-disable-next-line no-control-regex -- Removing them is the point.
  let clean = (subject ?? '').slice(0, MAX_SUBJECT_CHARS).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  while (/^(re|fw|fwd|aw|sv|vs|antw|rif|r)\s*:\s*/i.test(clean)) clean = clean.replace(/^(re|fw|fwd|aw|sv|vs|antw|rif|r)\s*:\s*/i, '');
  return clean ? clean.slice(0, 300) : null;
}

// ---------- Gmail's forwarding confirmation ----------

const GMAIL_CONFIRM_FROM = 'forwarding-noreply@google.com';

export const isGmailConfirmation = (fromAddress: string) => fromAddress.trim().toLowerCase() === GMAIL_CONFIRM_FROM;

/**
 * Whether Gmail's confirmation is for the website's own support address. Anyone can ask Gmail to forward to a
 * website's address, so a confirmation for another account is not shown: the admin could confirm a stranger's
 * forward, thinking it their own. Gmail names the account in the subject, in the account's language, so any
 * address in the subject counts. Without a support address nothing is shown.
 */
export function gmailConfirmationIsFor(subject: string | null | undefined, supportAddress: string | null): boolean {
  if (!supportAddress) return false;
  const wanted = supportAddress.trim().toLowerCase();
  return (subject ?? '').slice(0, MAX_SUBJECT_CHARS).match(/[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}/gi)?.some((address) => address.toLowerCase() === wanted) ?? false;
}

/** The link that confirms the forward, from the email's text, or null. Only a link to Gmail itself is taken. */
export function gmailConfirmLink(text: string): string | null {
  const match = /https:\/\/mail(?:-settings)?\.google\.com\/mail\/vf-[A-Za-z0-9%_\-[\].~]+/.exec(text);
  return match ? match[0].slice(0, 2000) : null;
}

// ---------- What the admin sees ----------

const CONFIRMATION_SHOWN_MS = 24 * 60 * 60 * 1000;

export interface EmailChannelDeps {
  db: Database;
  /** Null when this installation does not receive email: then nothing can be set up. */
  inbox: InboxBase | null;
}

function toView(base: InboxBase, row: EmailChannelRow, now = Date.now()) {
  const confirmation = row.gmailConfirmUrl && row.gmailConfirmAt !== null && now - row.gmailConfirmAt < CONFIRMATION_SHOWN_MS ? { url: row.gmailConfirmUrl, at: toIso(row.gmailConfirmAt) } : null;
  return {
    address: inboxAddress(base, row.code),
    supportAddress: row.supportAddress,
    enabled: row.enabled,
    lastReceivedAt: row.lastReceivedAt === null ? null : toIso(row.lastReceivedAt),
    gmailConfirmation: confirmation,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

const requireInbox = (inbox: InboxBase | null): InboxBase => {
  if (!inbox) throw new AppError(400, 'email_channel_unavailable', 'This installation does not receive email. Deploy it with an inbox address to turn this on');
  return inbox;
};

export async function getEmailChannel(deps: EmailChannelDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const base = requireInbox(deps.inbox);
  const row = await emailChannelAdminRepository(deps.db, ctx).get(workspaceId, websiteId);
  if (!row) throw notFound();
  return toView(base, row);
}

export interface EmailChannelInput {
  supportAddress?: string | null | undefined;
  enabled?: boolean | undefined;
}

/** Turns email on for the website, with a new address, or changes it. */
export async function saveEmailChannel(deps: EmailChannelDeps, ctx: AdminContext, workspaceId: string, websiteId: string, input: EmailChannelInput) {
  const base = requireInbox(deps.inbox);
  const supportAddress = input.supportAddress === undefined ? undefined : input.supportAddress?.trim().toLowerCase() || null;
  const repo = emailChannelAdminRepository(deps.db, ctx);
  const existing = await repo.get(workspaceId, websiteId);
  const row = existing
    ? await repo.update(workspaceId, websiteId, { supportAddress, enabled: input.enabled })
    : await repo.create(workspaceId, websiteId, { code: newInboxCode(), supportAddress: supportAddress ?? null }).then(async (made) =>
        made !== 'not_found' && input.enabled === false ? repo.update(workspaceId, websiteId, { enabled: false }) : made,
      );
  if (row === 'not_found') throw notFound();
  return toView(base, row);
}

/** A new address for the website. The old one stops at once, and email to it is refused. */
export async function newEmailChannelAddress(deps: EmailChannelDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  const base = requireInbox(deps.inbox);
  const row = await emailChannelAdminRepository(deps.db, ctx).update(workspaceId, websiteId, { code: newInboxCode() });
  if (row === 'not_found') throw notFound();
  return toView(base, row);
}

/** Email to the address is refused from now on. Conversations it brought stay. */
export async function deleteEmailChannel(deps: EmailChannelDeps, ctx: AdminContext, workspaceId: string, websiteId: string) {
  if (!(await emailChannelAdminRepository(deps.db, ctx).remove(workspaceId, websiteId))) throw notFound();
}
