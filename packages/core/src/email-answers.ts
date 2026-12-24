/**
 * Answers to reply emails (ADR-0029): the address a visitor answers at, which email is a person's and which a
 * machine's, and what in an email is the answer itself. Everything here is pure, so that it can be tested with real
 * emails' text. The Worker's handler and job are in services/api/src/email/inbound.ts.
 */

// ---------- The address ----------

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const TOKEN = /^[a-z2-7]{52}$/;
/** A local part is at most 64 characters: the name, a plus, and the 52 of a token. */
const MAX_NAME = 11;

/** 32 random bytes in lower-case base32, because mail servers may change the case of an address. */
export function newReplyToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out + BASE32[(value << (5 - bits)) & 31];
}

/** Only this is stored. */
export async function replyTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The installation's reply address, such as `reply@mail.example.com`, or null if it cannot carry a token. */
export function parseReplyBase(address: string | undefined): { name: string; domain: string } | null {
  const match = /^([a-z0-9][a-z0-9._-]*)@([a-z0-9.-]+\.[a-z]{2,})$/.exec((address ?? '').trim().toLowerCase());
  return match && match[1]!.length <= MAX_NAME ? { name: match[1]!, domain: match[2]! } : null;
}

export const replyAddress = (base: { name: string; domain: string }, token: string) => `${base.name}+${token}@${base.domain}`;

/** The token in the address an email was sent to, or null. Capitals are the sender's server's doing. */
export function replyTokenFrom(to: string, base: { name: string; domain: string }): string | null {
  const lower = to.trim().toLowerCase();
  const prefix = `${base.name}+`;
  const suffix = `@${base.domain}`;
  if (!lower.startsWith(prefix) || !lower.endsWith(suffix)) return null;
  const token = lower.slice(prefix.length, lower.length - suffix.length);
  return TOKEN.test(token) ? token : null;
}

// ---------- A person's email, or a machine's ----------

/**
 * An out-of-office reply, a bounce, a newsletter. They are dropped without an answer, which is what stops two systems
 * writing to each other for ever (RFC 3834). `header` reads one by its name, in any case.
 */
export function isAutomaticEmail(envelopeFrom: string, header: (name: string) => string | null): boolean {
  const sender = envelopeFrom.trim().toLowerCase();
  if (sender === '' || sender === '<>' || /^(mailer-daemon|postmaster)@/.test(sender)) return true;
  const auto = header('auto-submitted')?.trim().toLowerCase();
  if (auto && auto !== 'no') return true;
  if (/^(bulk|list|junk|auto_reply)\b/.test(header('precedence')?.trim().toLowerCase() ?? '')) return true;
  return ['x-autoreply', 'x-autorespond', 'x-autoresponder', 'list-id', 'list-unsubscribe'].some((name) => header(name) !== null);
}

// ---------- The answer in the email ----------

/**
 * The line a mail app writes above what it quotes, in the languages the reply email is written in: its word for
 * "wrote" at the end, or in German and Dutch before the name, or as in Japanese only an address and a colon.
 */
const WROTE_LAST = /(?:(?:wrote|escribió|a écrit|schrieb|ha scritto|escreveu|schreef|geschreven|写道|寫道|のメッセージ|書きました|작성)\s*[:：]?|<[^<>\s@]+@[^<>\s]+>\s*[:：])$/i;
const WROTE_FIRST = /\b(?:schrieb|schreef)\b/i;
/** Written so that its time grows with the line's length and no faster, since a stranger chooses the line. */
function introducesQuote(line: string): boolean {
  const trimmed = line.trimEnd();
  return WROTE_LAST.test(trimmed) || (/[:：]$/.test(trimmed) && WROTE_FIRST.test(trimmed));
}
const ORIGINAL = /^\s*-{2,}\s*(original message|forwarded message|mensaje original|message d'origine|ursprüngliche nachricht|messaggio originale|mensagem original|oorspronkelijk bericht)\s*-{2,}\s*$/i;
const QUOTED = /^\s*>/;
const blank = (line: string | undefined) => line === undefined || line.trim() === '';

/** An email's text or HTML is read this far at most: far more than any message keeps, and quick to read even when hostile. */
const MAX_EMAIL_CHARS = 512 * 1024;

/**
 * What the visitor wrote, without what their mail app quoted beneath it. Everything from the line that introduces the
 * quote is cut. A line counts as that only with proof beside it, so when it is not certain, more is kept, not less:
 * a long message is a better mistake than a lost one.
 *
 * Whoever sent the email chose its text, and the job that reads it is shared by every workspace. So only the start of
 * a very long one is read, and the work grows with its length, never with its square.
 */
export function answerText(text: string): string {
  const lines = text.slice(0, MAX_EMAIL_CHARS).replace(/\r\n?/g, '\n').split('\n');
  let cut = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (ORIGINAL.test(line)) {
      cut = i;
      break;
    }
    // Outlook: a block of From, Sent and Subject, often under a rule of underscores.
    if (/^\s*(from|von|de|da|van)\s*:\s*\S/i.test(line) && lines.slice(i + 1, i + 6).filter((l) => /^\s*[\p{L} -]{2,20}:\s*\S/u.test(l)).length >= 2 && (i === 0 || blank(lines[i - 1]) || /^\s*_{5,}\s*$/.test(lines[i - 1]!))) {
      cut = i > 0 && /^\s*_{5,}\s*$/.test(lines[i - 1]!) ? i - 1 : i;
      break;
    }
    // "On … wrote:", which mail apps wrap onto a second line, with quoted lines after it.
    const wrote = introducesQuote(line) ? i : !blank(line) && !QUOTED.test(line) && introducesQuote(lines[i + 1] ?? '') && !QUOTED.test(lines[i + 1]!) ? i + 1 : -1;
    if (wrote >= 0) {
      let next = wrote + 1;
      while (next < lines.length && blank(lines[next])) next += 1;
      if (next < lines.length && QUOTED.test(lines[next]!)) {
        cut = i;
        break;
      }
    }
  }
  const kept = lines.slice(0, cut);
  // Quoted lines at the very end, with no line to introduce them.
  while (kept.length > 0 && (blank(kept.at(-1)) || QUOTED.test(kept.at(-1)!))) kept.pop();
  const answer = kept.join('\n').trim();
  if (answer) return tidy(answer);
  // Nothing above the quote: the visitor may have written beneath it, or between its lines. Read from the end, so that
  // whether the next line with words is a quoted one is known without looking ahead.
  const between: string[] = [];
  let nextIsQuoted = false;
  for (const line of lines.toReversed()) {
    const quoted = QUOTED.test(line);
    if (!quoted && !ORIGINAL.test(line) && !(nextIsQuoted && introducesQuote(line))) between.push(line);
    if (!blank(line)) nextIsQuoted = quoted;
  }
  return tidy(between.reverse().join('\n').trim());
}

/** The look behind starts each match where its spaces start, so a long run of them is read once. */
const tidy = (text: string) => text.replace(/(?<![ \t])[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/**
 * Takes out comments and the elements whose text is never shown, in one pass. An element or comment left open hides
 * everything after it, as in a browser. Patterns that search on to a closing tag would take time growing with the
 * square of the length on an email full of opening tags, so each opening is matched to its closing once.
 */
function dropHidden(html: string): string {
  const lower = html.toLowerCase();
  const open = /<!--|<(script|style|head|title)\b/gi;
  let out = '';
  let at = 0;
  for (let match = open.exec(html); match; match = open.exec(html)) {
    out += html.slice(at, match.index);
    const close = match[1] ? lower.indexOf(`</${match[1].toLowerCase()}`, open.lastIndex) : html.indexOf('-->', open.lastIndex);
    if (close < 0) return out;
    const end = match[1] ? html.indexOf('>', close) : close + 2;
    if (end < 0) return out;
    at = end + 1;
    open.lastIndex = at;
  }
  return out + html.slice(at);
}

/**
 * For an email with no plain part. The mail app's quote is an element of its own, so it is cut here, before the tags
 * go. The result is only ever shown as text.
 */
export function htmlToText(html: string): string {
  let body = dropHidden(html.slice(0, MAX_EMAIL_CHARS));
  const quote = body.search(/<blockquote\b|<div[^<>]+class\s*=\s*["'][^"'<>]*(gmail_quote|yahoo_quoted|moz-cite-prefix)|<div[^<>]+id\s*=\s*["'](divRplyFwdMsg|appendonsend)["']/i);
  if (quote >= 0) body = body.slice(0, quote);
  return body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^<>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      const lower = name.toLowerCase();
      if (lower[0] !== '#') return ENTITIES[lower] ?? whole;
      const code = lower[1] === 'x' ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .trim();
}

/** A message's length limit holds for an answer by email too. The end is cut, and says so. */
export function fitMessage(content: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex -- Removing them is the point.
  const clean = content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}
