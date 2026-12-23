/** @mentions in internal notes (ADR-0044): the list to pick from, and how a note shows whom it names. */
import type { Message } from '@openchat/api-client';
import { mentionParts, type Mentionable } from '@openchat/api-client/mentions';
import { Icon, Initials } from '../icons';
import { intlLocale, t } from '../i18n';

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
