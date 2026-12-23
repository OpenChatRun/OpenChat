import type { Conversation, Message } from '@openchat/api-client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../app-context', () => ({ api: {}, preference: { get: () => null, set: () => undefined } }));
const { concerns } = await import('./alerts');

const about = (over: Partial<Conversation> = {}) => ({ assignedMemberId: null, assistantState: null, spamAt: null, ...over });
const from = (type: 'visitor' | 'member' | 'system', id: string | null, over: Partial<Message> = {}) => ({ sender: { type, id, displayName: null }, ...over }) as Message;

describe('who a new message is announced to', () => {
  const visitor = from('visitor', 'cont_1');

  it('tells everyone of a visitor nobody has, and otherwise only whoever has them', () => {
    expect(concerns(visitor, about(), 'me')).toBe(true);
    expect(concerns(visitor, about({ assignedMemberId: 'me' }), 'me')).toBe(true);
    expect(concerns(visitor, about({ assignedMemberId: 'other' }), 'me')).toBe(false);
  });

  it('is quiet while the assistant answers, until it hands over', () => {
    expect(concerns(visitor, about({ assistantState: 'answering' }), 'me')).toBe(false);
    const handover = from('system', null, { assistant: { kind: 'handover' } as never });
    expect(concerns(handover, about({ assistantState: 'handed_over' }), 'me')).toBe(true);
    expect(concerns(from('system', null, { assistant: { kind: 'answer' } as never }), about(), 'me')).toBe(false);
  });

  it('is quiet about spam', () => {
    expect(concerns(visitor, about({ spamAt: '2026-12-22T00:00:00.000Z' }), 'me')).toBe(false);
  });

  it('tells only the person who has a conversation of a colleague, and nobody of themselves', () => {
    const colleague = from('member', 'other');
    expect(concerns(colleague, about({ assignedMemberId: 'me' }), 'me')).toBe(true);
    expect(concerns(colleague, about(), 'me')).toBe(false);
    expect(concerns(from('member', 'me'), about({ assignedMemberId: 'me' }), 'me')).toBe(false);
  });

  it('tells whoever a note mentions, whoever has the conversation', () => {
    const note = from('member', 'other', { mentions: { memberIds: ['me'], teamIds: [], notified: ['me'] } });
    expect(concerns(note, about({ assignedMemberId: 'other' }), 'me')).toBe(true);
    expect(concerns(note, about({ assignedMemberId: 'other' }), 'third')).toBe(false);
  });
});
