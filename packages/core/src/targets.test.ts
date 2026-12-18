import { describe, expect, it } from 'vitest';
import { chooseTarget, computeClocks, NO_CLOCKS, type ClockState, type ParsedTarget, type ReplyFacts, type TargetConversation } from './targets';

const MIN = 60_000;
const T0 = Date.parse('2026-12-18T10:00:00Z');

const target = (over: Partial<ParsedTarget> = {}): ParsedTarget => ({
  id: 'tgt_1',
  name: 'Standard',
  enabled: true,
  position: 0,
  conditions: [],
  firstReplyMinutes: 60,
  nextReplyMinutes: 240,
  resolutionMinutes: 2880,
  createdAt: T0 - 1000 * MIN,
  updatedAt: T0 - 1000 * MIN,
  ...over,
});
const conversation = (over: Partial<TargetConversation> = {}): TargetConversation => ({
  websiteId: 'web_1',
  channel: 'web',
  teamId: null,
  priority: 'normal',
  status: 'open',
  spam: false,
  createdAt: T0,
  assistantState: null,
  ...over,
});
const waiting = (over: Partial<ReplyFacts> = {}): ReplyFacts => ({ waitingSince: T0, everReplied: false, handoverAt: null, replyAfterStart: null, ...over });
const run = (input: { now?: number; c?: Partial<TargetConversation>; t?: ParsedTarget | null; previous?: ClockState; replies?: Partial<ReplyFacts> }) =>
  computeClocks({ now: input.now ?? T0 + MIN, conversation: conversation(input.c), target: input.t === undefined ? target() : input.t, hours: null, previous: input.previous ?? NO_CLOCKS, replies: waiting(input.replies) });

describe('response-time targets (ADR-0041)', () => {
  it('takes the first enabled target whose conditions hold', () => {
    const billing = target({ id: 'tgt_b', position: 0, conditions: [{ type: 'team', teamIds: ['team_billing'] }] });
    const off = target({ id: 'tgt_off', position: 1, enabled: false });
    const all = target({ id: 'tgt_all', position: 2 });
    expect(chooseTarget([all, off, billing], conversation({ teamId: 'team_billing' }))?.id).toBe('tgt_b');
    expect(chooseTarget([all, off, billing], conversation())?.id).toBe('tgt_all');
    expect(chooseTarget([billing], conversation({ priority: 'urgent' }))).toBeNull();
  });

  it('starts a first-reply clock and a resolution clock for a waiting customer', () => {
    const result = run({});
    expect(result.state.replyKind).toBe('first_reply');
    expect(result.state.replyDueAt).toBe(T0 + 60 * MIN);
    expect(result.state.resolveDueAt).toBe(T0 + 2880 * MIN);
    expect(result.dueAt).toBe(T0 + 60 * MIN);
    expect(result.nextAt).toBe(T0 + 60 * MIN);
    expect(result.outcomes).toEqual([]);
  });

  it('records a reply in time as met, and starts no new reply clock while the team spoke last', () => {
    const first = run({});
    const after = run({ now: T0 + 30 * MIN, previous: first.state, replies: { waitingSince: null, everReplied: true, replyAfterStart: T0 + 20 * MIN } });
    expect(after.outcomes).toEqual([{ kind: 'first_reply', outcome: 'met', startedAt: T0, dueAt: T0 + 60 * MIN, endedAt: T0 + 20 * MIN }]);
    expect(after.state.replyKind).toBeNull();
    expect(after.state.resolveStartedAt).toBe(T0);
  });

  it('records a miss once due, and ends it when the reply comes', () => {
    const first = run({});
    const late = run({ now: T0 + 61 * MIN, previous: first.state });
    expect(late.outcomes).toEqual([{ kind: 'first_reply', outcome: 'missed', startedAt: T0, dueAt: T0 + 60 * MIN, endedAt: null }]);
    expect(late.nextAt).toBe(T0 + 2880 * MIN);
    const replied = run({ now: T0 + 90 * MIN, previous: late.state, replies: { waitingSince: null, everReplied: true, replyAfterStart: T0 + 80 * MIN } });
    expect(replied.outcomes).toEqual([{ kind: 'first_reply', outcome: 'missed', startedAt: T0, dueAt: T0 + 60 * MIN, endedAt: T0 + 80 * MIN }]);
  });

  it('uses the next-reply time once the team has replied', () => {
    const result = run({ replies: { waitingSince: T0 + 10 * MIN, everReplied: true } });
    expect(result.state.replyKind).toBe('next_reply');
    expect(result.state.replyDueAt).toBe(T0 + 250 * MIN);
  });

  it('pauses reply clocks while the assistant answers, and starts at its hand-over', () => {
    expect(run({ c: { assistantState: 'answering' } }).state.replyKind).toBeNull();
    const handed = run({ c: { assistantState: 'handed_over' }, replies: { handoverAt: T0 + 5 * MIN } });
    expect(handed.state.replyStartedAt).toBe(T0 + 5 * MIN);
  });

  it('starts no clock before the target was added', () => {
    const result = run({ t: target({ createdAt: T0 + 30 * MIN }), now: T0 + 31 * MIN });
    expect(result.state.replyStartedAt).toBe(T0 + 30 * MIN);
    expect(result.state.resolveStartedAt).toBe(T0 + 30 * MIN);
  });

  it('leaves time pending out of the resolution clock', () => {
    const open = run({ replies: { waitingSince: null } });
    const pending = run({ now: T0 + 100 * MIN, previous: open.state, c: { status: 'pending' }, replies: { waitingSince: null } });
    expect(pending.state.resolvePausedAt).toBe(T0 + 100 * MIN);
    expect(pending.dueAt).toBeNull();
    expect(pending.nextAt).toBeNull();
    const reopened = run({ now: T0 + 400 * MIN, previous: pending.state, replies: { waitingSince: null } });
    expect(reopened.state.resolvePausedMinutes).toBe(300);
    expect(reopened.state.resolveDueAt).toBe(T0 + (2880 + 300) * MIN);
  });

  it('records resolving in time as met, and starts again after a reopening', () => {
    const open = run({ replies: { waitingSince: null } });
    const resolved = run({ now: T0 + 500 * MIN, previous: open.state, c: { status: 'resolved' }, replies: { waitingSince: null } });
    expect(resolved.outcomes).toEqual([{ kind: 'resolution', outcome: 'met', startedAt: T0, dueAt: T0 + 2880 * MIN, endedAt: T0 + 500 * MIN }]);
    expect(resolved.state.resolveStartedAt).toBeNull();
    expect(resolved.state.targetId).toBeNull();
    expect(resolved.dueAt).toBeNull();
    const reopened = run({ now: T0 + 600 * MIN, previous: resolved.state, replies: { waitingSince: T0 + 590 * MIN } });
    expect(reopened.state.resolveStartedAt).toBe(T0 + 500 * MIN);
    expect(reopened.state.replyStartedAt).toBe(T0 + 590 * MIN);
  });

  it('judges a pending conversation resolved by when it was paused', () => {
    const open = run({ replies: { waitingSince: null } });
    const pending = run({ now: T0 + 100 * MIN, previous: open.state, c: { status: 'pending' }, replies: { waitingSince: null } });
    const resolved = run({ now: T0 + 5000 * MIN, previous: pending.state, c: { status: 'resolved' }, replies: { waitingSince: null } });
    expect(resolved.outcomes).toEqual([{ kind: 'resolution', outcome: 'met', startedAt: T0, dueAt: T0 + 2880 * MIN, endedAt: T0 + 100 * MIN }]);
  });

  it('stops every clock with no outcome when no target applies or the conversation is spam', () => {
    const first = run({});
    expect(run({ previous: first.state, t: null })).toMatchObject({ outcomes: [], dueAt: null, state: { targetId: null, replyKind: null, resolveStartedAt: null } });
    expect(run({ previous: first.state, c: { spam: true } })).toMatchObject({ outcomes: [], dueAt: null });
  });

  it('keeps a target with only some times to those clocks', () => {
    const result = run({ t: target({ firstReplyMinutes: null, resolutionMinutes: null }) });
    expect(result.state.replyKind).toBeNull();
    expect(result.state.resolveStartedAt).toBeNull();
    expect(result.dueAt).toBeNull();
  });
});
