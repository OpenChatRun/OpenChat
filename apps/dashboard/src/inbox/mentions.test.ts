import { describe, expect, it, vi } from 'vitest';

vi.mock('../icons', () => ({ Icon: () => null, Initials: () => null }));
const { matchMentions, mentionBeingTyped, mentionParts, mentionsIn } = await import('./mentions');

const people = [
  { kind: 'member', id: 'ann', name: 'Ann' },
  { kind: 'member', id: 'lee', name: 'Ann Lee' },
  { kind: 'team', id: 'support', name: 'Support' },
] as const;

describe('mentions in a note', () => {
  it('takes the longest name, whatever the capitals', () => {
    expect(mentionsIn('Hi @ann lee, and @Support!', people)).toEqual({ memberIds: ['lee'], teamIds: ['support'] });
    expect(mentionsIn('@Ann', people)).toEqual({ memberIds: ['ann'], teamIds: [] });
  });
  it('is not in an address, part of a longer word, or a name without its @', () => {
    expect(mentionsIn('write to x@Ann or @Annabel or Ann', people)).toBeUndefined();
  });
  it('keeps every character of the note', () => {
    const note = 'Hi @Ann Lee,\n@nobody @Ann.';
    expect(mentionParts(note, people).map((p) => p.text).join('')).toBe(note);
  });
  it('knows what is being typed, up to the cursor', () => {
    expect(mentionBeingTyped('ask @An about', 7)).toEqual({ at: 4, query: 'An' });
    expect(mentionBeingTyped('ask @', 5)).toEqual({ at: 4, query: '' });
    expect(mentionBeingTyped('x@An', 4)).toBeNull();
    expect(matchMentions(people, 'le').map((p) => p.id)).toEqual(['lee']);
    expect(matchMentions(people, 'ann about it')).toEqual([]);
  });
});
