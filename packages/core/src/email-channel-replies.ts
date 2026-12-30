/**
 * A reply in an email conversation, as the email the customer gets (ADR-0030). One email per message, from the team's
 * name at OpenChat's address. It quotes the customer's last message only when Cloudflare proved who sent it and it was
 * the customer: an unproven address was never shown to be the sender's, and a quote would let anyone send words of
 * their choice to it from our domain, as ADR-0029 says.
 */
import { repositories, retryEmailChannelSend, type Database, type WorkspaceContext } from '@openchat/database';
import { AppError, notFound } from '@openchat/shared';
import { messageNotFound, toMessage } from './messaging';
import { requireCapability } from './workspaces';
import { escapeHtml } from './auth-flows';
import { assistantLabel, intlLanguage, rightToLeft } from './reply-emails';

const WROTE: Record<string, string> = {
  en: 'On {date}, {name} wrote:',
  es: 'El {date}, {name} escribió:',
  fr: 'Le {date}, {name} a écrit :',
  de: 'Am {date} schrieb {name}:',
  it: 'Il {date} {name} ha scritto:',
  pt: 'Em {date}, {name} escreveu:',
  nl: 'Op {date} schreef {name}:',
  ja: '{date}、{name} さんが書きました:',
  ko: '{date}에 {name}님이 작성:',
  'zh-Hans': '{name} 于 {date} 写道：',
  'zh-Hant': '{name} 於 {date} 寫道：',
  ar: 'في {date}، كتب {name}:',
  he: 'ב־{date}, {name} כתב/ה:',
};

function wroteFor(language: string | null): string {
  const lower = (language ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (lower.startsWith('zh')) return WROTE[/^zh-(hant|tw|hk|mo)\b/.test(lower) ? 'zh-Hant' : 'zh-Hans']!;
  return WROTE[lower.split('-')[0]!] ?? WROTE.en!;
}

const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();

function when(at: number, language: string | null): string {
  try {
    return `${new Intl.DateTimeFormat(intlLanguage(language), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(at))} UTC`;
  } catch {
    return new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

/** "Re:" and the customer's subject, so that their mail app keeps one thread. The team's name when there was none. */
export function channelReplySubject(subject: string | null, teamName: string): string {
  return subject ? `Re: ${oneLine(subject)}` : oneLine(teamName);
}

export interface ChannelReplyInput {
  /** The member's or the assistant's name, or null when the website does not show members' names. */
  senderName: string | null;
  teamName: string;
  fromAssistant: boolean;
  content: string;
  language: string | null;
  /** The customer's last message before this reply, only when it may be quoted. */
  quote: { name: string | null; address: string; at: number; content: string } | null;
}

/** Everything written by a person is escaped. Nothing in it is a link. */
export function channelReplyEmail(input: ChannelReplyInput): { text: string; html: string } {
  const team = oneLine(input.teamName);
  const name = oneLine(input.senderName ?? '') || team;
  const signature = input.fromAssistant ? `${name} (${assistantLabel(input.language)})` : input.senderName ? `${name}, ${team}` : team;
  const content = input.content.trim();
  const quote = input.quote
    ? {
        heading: wroteFor(input.language).replace('{date}', when(input.quote.at, input.language)).replace('{name}', oneLine(input.quote.name ?? '') || input.quote.address),
        lines: input.quote.content.trim().split(/\r?\n/),
      }
    : null;
  const text = [content, `-- \n${signature}`, quote ? `${quote.heading}\n${quote.lines.map((l) => `> ${l}`).join('\n')}` : null].filter(Boolean).join('\n\n');
  const paragraph = (value: string) => escapeHtml(value).replace(/\r?\n/g, '<br>');
  const rtl = rightToLeft(input.language);
  const html = [
    content ? `<div dir="auto">${paragraph(content)}</div>` : '',
    `<p style="color:#666">${escapeHtml(signature)}</p>`,
    quote
      ? `<div style="margin-top:16px"><p style="margin:0 0 4px;color:#666">${escapeHtml(quote.heading)}</p>` +
        `<blockquote dir="auto" style="margin:0;${rtl ? 'padding:0 12px 0 0;border-right' : 'padding:0 0 0 12px;border-left'}:3px solid #ccc;color:#444">${paragraph(quote.lines.join('\n'))}</blockquote></div>`
      : '',
  ].join('');
  return { text, html: rtl ? `<div dir="rtl">${html}</div>` : html };
}

// ---------- Try again ----------


/** Sends a failed reply's email again. Email has no window: a reply can go as long as the conversation exists. */
export async function retryEmailMessage(db: Database, ctx: WorkspaceContext, conversationId: string, messageId: string) {
  requireCapability(ctx, 'conversation.reply');
  const repos = repositories(db, ctx);
  const conversation = await repos.conversations.get(conversationId);
  if (!conversation) throw notFound();
  const notFailed = () => new AppError(409, 'not_failed', 'This message is not a reply whose email failed');
  if (conversation.channel !== 'email') throw notFailed();
  if (!(await retryEmailChannelSend(db, ctx.workspaceId, conversationId, messageId))) {
    if (!(await repos.messages.byId(conversationId, messageId))) throw await messageNotFound(db, ctx, conversationId);
    throw notFailed();
  }
  const message = await repos.messages.byId(conversationId, messageId);
  if (!message) throw notFound();
  return toMessage(message);
}
