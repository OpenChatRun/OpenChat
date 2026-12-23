/** @mentions in internal notes (ADR-0044): who can be named, finding the names in the words, and the list to pick from. */
import type { Message } from '@openchat/api-client';
import { Icon, Initials } from '../icons';
import { intlLocale, t } from '../i18n';

export interface Mentionable {
  kind: 'member' | 'team';
  id: string;
  name: string;
}

const WORD = /[\p{L}\p{N}_]/u;

/**
 * A note in pieces, each plain or a mention. The longest name wins, so that "@Ann Lee" is not Ann. Two people of one
 * name are both meant: nothing in the words tells them apart.
 */
export function mentionParts(content: string, people: readonly Mentionable[]): { text: string; who: Mentionable[] }[] {
  const longest = people.filter((p) => p.name.trim()).sort((a, b) => b.name.length - a.name.length);
  const parts: { text: string; who: Mentionable[] }[] = [];
  let plain = '';
  for (let at = 0; at < content.length; ) {
    // An address, such as ann@example.com, mentions nobody.
    const starts = content[at] === '@' && (at === 0 || !WORD.test(content[at - 1]!));
    const found = starts
      ? longest.find((p) => content.slice(at + 1, at + 1 + p.name.length).toLowerCase() === p.name.toLowerCase() && !WORD.test(content[at + 1 + p.name.length] ?? ''))
      : undefined;
    if (!found) {
      plain += content[at];
      at += 1;
      continue;
    }
    if (plain) parts.push({ text: plain, who: [] });
    plain = '';
    parts.push({ text: content.slice(at, at + 1 + found.name.length), who: longest.filter((p) => p.name.toLowerCase() === found.name.toLowerCase()) });
    at += 1 + found.name.length;
  }
  if (plain) parts.push({ text: plain, who: [] });
  return parts;
}

/** Whom a note names, as the API takes them. Undefined when nobody. */
export function mentionsIn(content: string, people: readonly Mentionable[]): { memberIds: string[]; teamIds: string[] } | undefined {
  const who = new Set(mentionParts(content, people).flatMap((part) => part.who));
  if (who.size === 0) return undefined;
  const ids = (kind: Mentionable['kind']) => [...who].filter((p) => p.kind === kind).map((p) => p.id);
  return { memberIds: ids('member'), teamIds: ids('team') };
}

/** The name being typed after an @, up to the cursor, and where its @ is. */
export function mentionBeingTyped(content: string, cursor: number): { at: number; query: string } | null {
  const found = /(?:^|[^\p{L}\p{N}_])@([^@\n]{0,40})$/u.exec(content.slice(0, cursor));
  return found ? { at: cursor - found[1]!.length - 1, query: found[1]! } : null;
}

export const matchMentions = (people: readonly Mentionable[], query: string) => people.filter((p) => p.name.toLowerCase().split(/\s+/).some((word) => word.startsWith(query.toLowerCase())) || p.name.toLowerCase().startsWith(query.toLowerCase())).slice(0, 8);

export function MentionList({ id, found, active, onPick }: { id: string; found: readonly Mentionable[]; active: number; onPick: (who: Mentionable) => void }) {
  return (
    <ul id={id} role="listbox" aria-label={t('mentionWho')} className="max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-white p-1 text-sm dark:border-slate-700 dark:bg-slate-900">
      {found.map((who, index) => (
        <li
          key={who.id}
          id={`${id}-${index}`}
          role="option"
          aria-selected={index === active}
          className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 ${index === active ? 'bg-slate-100 dark:bg-slate-800' : ''}`}
          // Before the box loses its focus, and with it the cursor.
          onMouseDown={(event) => {
            event.preventDefault();
            onPick(who);
          }}
        >
          {who.kind === 'team' ? <span className="flex size-7 items-center justify-center"><Icon name="contacts" className="size-4" /></span> : <span className="avatar size-7" aria-hidden="true"><Initials name={who.name} /></span>}
          <span className="truncate">{who.kind === 'team' ? t('mentionTeam', { team: who.name }) : who.name}</span>
        </li>
      ))}
    </ul>
  );
}

/** A note's words with the people it told marked, and their names under it. */
export function NoteContent({ message, people }: { message: Message; people: readonly Mentionable[] }) {
  const { memberIds = [], teamIds = [], notified = [] } = message.mentions ?? {};
  const named = people.filter((p) => (p.kind === 'team' ? teamIds : memberIds).includes(p.id));
  const told = people.filter((p) => p.kind === 'member' && notified.includes(p.id)).map((p) => p.name);
  return (
    <>
      <div dir="auto" className="break-words whitespace-pre-wrap">
        {mentionParts(message.content, named).map((part, index) => (part.who.length > 0 ? <strong key={index} className="rounded bg-amber-200 px-0.5 font-semibold dark:bg-amber-800">{part.text}</strong> : part.text))}
      </div>
      {told.length > 0 && <p className="mt-1 text-xs opacity-85">{t('noteNotified', { names: new Intl.ListFormat(intlLocale(), { type: 'conjunction' }).format(told) })}</p>}
    </>
  );
}
