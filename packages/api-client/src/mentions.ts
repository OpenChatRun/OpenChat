/**
 * @mentions in internal notes (ADR-0044), for the dashboard and the app: who a note's words name, and the name being
 * typed. No imports, so that it runs anywhere.
 */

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
