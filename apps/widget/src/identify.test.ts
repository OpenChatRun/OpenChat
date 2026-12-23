import { describe, expect, it, vi } from 'vitest';
import { ApiError, type Api } from './api';
import { createController } from './controller';
import { createStorage } from './storage';

const memoryArea = () => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) } as unknown as Storage;
};

function setup(collectEmail = 'required') {
  const local = memoryArea();
  const session = memoryArea();
  const calls: unknown[] = [];
  const updateProfile = vi.fn(async (input: unknown): Promise<void> => void calls.push(input));
  let conversations = 0;
  const createConversation = vi.fn(async (input: { content: string }) => {
    calls.push('conversation');
    return { id: `c${++conversations}`, status: 'open', lastSeq: 1, readSeq: 1, agentReadSeq: 0, message: { id: 'm1', seq: 1, conversationId: `c${conversations}`, content: input.content, sender: { type: 'visitor' } } };
  });
  const sendMessage = vi.fn(async (): Promise<never> => {
    throw new ApiError(404, null, null);
  });
  const api = { bootstrap: async () => ({ settings: { collectEmail }, availability: 'online', messageMaxChars: 4000 }), hasSession: () => false, ensureSession: async () => undefined, listMessages: async () => [], listConversations: async () => [], updateProfile, createConversation, sendMessage } as unknown as Api;
  // A page: its own controller, over the same browser's storage.
  const page = async () => {
    const storage = createStorage('k', false, { local: () => local, session: () => session });
    const controller = createController({ api, storage, openSocket: () => ({}) as never, isVisible: () => true, realtime: (() => ({ start() {}, stop() {}, send() {} })) as never });
    await controller.start();
    return { controller, storage };
  };
  return { page, calls, updateProfile, local };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('identify', () => {
  it('spares the visitor the form only when the page gives an address', async () => {
    const { controller } = await setup().page();
    expect(controller.getState().profile).toBe('required');
    controller.identify({ name: 'Vera' });
    expect(controller.getState().profile).toBe('required');
    controller.identify({ email: 'vera@example.com' });
    expect(controller.getState().profile).toBe('none');
  });

  it('says nothing until the first message, then who it is, then starts the conversation', async () => {
    const { page, calls } = setup();
    const { controller } = await page();
    controller.setAttributes({ plan: 'Pro', userId: 'not this' });
    controller.identify({ userId: 'C-1', name: 'Vera' });
    await settle();
    expect(calls).toEqual([]);
    await controller.send('Hello');
    expect(calls).toEqual([{ name: 'Vera', attributes: { userId: 'C-1', plan: 'Pro' } }, 'conversation']);
  });

  it('sends a page nothing new, and only what changed after that', async () => {
    const { page, calls } = setup();
    const first = await page();
    first.controller.identify({ userId: 'C-1', name: 'Vera' });
    await first.controller.send('Hello');
    calls.length = 0;
    first.controller.identify({ userId: 'C-1', name: 'Vera' });
    first.controller.identify({ userId: 'C-1', name: 'Vera Chan' });
    await settle();
    expect(calls).toEqual([{ name: 'Vera Chan' }]);
    // Remembered for the next page, without keeping the name.
    expect(first.storage.get()).toMatchObject({ userId: 'C-1' });
    expect(JSON.stringify(first.storage.get())).not.toContain('Vera');
  });

  it('starts the conversation even if saying who it is fails', async () => {
    const { page, calls, updateProfile } = setup();
    updateProfile.mockRejectedValue(new ApiError(429, null, null));
    const { controller } = await page();
    controller.identify({ userId: 'C-1', name: 'Vera' });
    await controller.send('Hello');
    expect(calls).toEqual(['conversation']);
    expect(controller.getState().conversation?.id).toBe('c1');
  });

  it('tells the installation again when it no longer knows this visitor', async () => {
    const { page, calls } = setup();
    const { controller } = await page();
    controller.identify({ userId: 'C-1', name: 'Vera' });
    await controller.send('Hello');
    calls.length = 0;
    // Every send into the old conversation is a 404, so this starts another.
    await controller.send('Still there?');
    expect(calls).toEqual([{ name: 'Vera', attributes: { userId: 'C-1' } }, 'conversation']);
  });
});

describe('forgetting', () => {
  it('keeps nothing of someone who signed out, even what arrives late', async () => {
    const { page, local } = setup();
    const { controller, storage } = await page();
    controller.identify({ userId: 'C-1', name: 'Vera' });
    await controller.send('Hello');
    expect(local.getItem('openchat:k')).not.toBeNull();
    storage.forget();
    storage.set({ profileDone: true });
    storage.grantConsent();
    expect(local.getItem('openchat:k')).toBeNull();
  });
});
