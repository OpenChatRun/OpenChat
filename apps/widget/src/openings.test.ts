import { describe, expect, it } from 'vitest';
import { openingOf, type ChatState } from './controller';

const welcome = { flowId: 'flow_w', steps: [{ stepId: 'q', content: 'What can we help with?', choices: [{ id: 'a', label: 'Sales' }] }] };
const greeted = { flowId: 'flow_g', steps: [{ stepId: 'm', content: 'Prices are here.' }] };
const state = (change: Partial<ChatState> = {}): ChatState =>
  ({
    settings: { welcomeFlowId: 'flow_w', greetings: [{ id: 'pricing', message: 'Hi', pages: 'all', delaySeconds: 0, flowId: 'flow_g' }, { id: 'plain', message: 'Hello', pages: 'all', delaySeconds: 0 }] },
    flowOpenings: [welcome, greeted],
    conversation: null,
    greeting: null,
    messages: [],
    ...change,
  }) as ChatState;

describe('the flow opening on show (ADR-0042 step 2)', () => {
  it("is the welcome flow's with no conversation, or after a resolved one", () => {
    expect(openingOf(state())).toEqual({ source: 'welcome', opening: welcome });
    expect(openingOf(state({ conversation: { status: 'resolved' } as ChatState['conversation'] }))?.source).toBe('welcome');
  });

  it('is none while a conversation is in progress, or for a flow the bootstrap did not carry', () => {
    expect(openingOf(state({ conversation: { status: 'open' } as ChatState['conversation'] }))).toBeNull();
    expect(openingOf(state({ conversation: { status: 'pending' } as ChatState['conversation'] }))).toBeNull();
    expect(openingOf(state({ flowOpenings: [] }))).toBeNull();
  });

  it("is the greeting's flow while its greeting is on show, and none for a greeting without one or a member's message", () => {
    expect(openingOf(state({ greeting: { id: 'pricing', message: 'Hi', floating: false } }))).toEqual({ source: 'greeting', opening: greeted });
    expect(openingOf(state({ greeting: { id: 'plain', message: 'Hello', floating: false } }))).toBeNull();
    expect(openingOf(state({ greeting: { id: 'invite', message: 'Hi', floating: false, invite: { token: 't', name: null } } }))).toBeNull();
  });
});
