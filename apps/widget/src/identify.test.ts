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

describe('a shared browser', () => {
  const key = 'openchat:k';
  const session = { token: 'anna' } as never;
  const setupAreas = () => {
    const areas = { local: memoryArea(), session: memoryArea() };
    return { ...areas, open: (pending: boolean) => createStorage('k', pending, { local: () => areas.local, session: () => areas.session }) };
  };
  const isNot = (named: string) => (known: string | undefined) => known !== undefined && known !== named;

  it('drops the last person’s chat when consent makes it readable and the page names someone else', () => {
    const { local, open } = setupAreas();
    local.setItem(key, JSON.stringify({ session, userId: 'anna' }));
    const storage = open(true);
    storage.grantConsent(isNot('ben'));
    expect(storage.get()).toEqual({});
    expect(local.getItem(key)).not.toContain('anna');
  });

  it('still brings back the chat of the same person at consent', () => {
    const { local, open } = setupAreas();
    local.setItem(key, JSON.stringify({ session, userId: 'anna' }));
    const storage = open(true);
    storage.grantConsent(isNot('anna'));
    expect(storage.get()).toEqual({ session, userId: 'anna' });
  });

  it('does not lend a chat begun before consent the owner of an earlier one', () => {
    const { local, open } = setupAreas();
    local.setItem(key, JSON.stringify({ session, userId: 'anna', profileDone: true, greetingsSeen: ['g'] }));
    const storage = open(true);
    storage.set({ session: { token: 'new' } as never });
    storage.grantConsent();
    expect(storage.get()).toEqual({ session: { token: 'new' }, greetingsSeen: ['g'] });
  });

  it('forgets this tab’s own copy when another tab signs out, and leaves the next person’s chat', () => {
    const { local, session: tab, open } = setupAreas();
    const storage = open(true);
    storage.set({ session, userId: 'anna' });
    local.setItem(key, JSON.stringify({ userId: 'ben' }));
    storage.forget(true);
    expect(tab.getItem(key)).toBeNull();
    expect(open(true).get()).toEqual({});
    expect(local.getItem(key)).toContain('ben');
  });

  it('moves a copy from before consent, so that a later sign-out in any tab removes it', () => {
    const { local, session: tab, open } = setupAreas();
    open(true).set({ session, userId: 'anna' });
    expect(open(false).get()).toEqual({ session, userId: 'anna' });
    expect(tab.getItem(key)).toBeNull();
    expect(local.getItem(key)).toContain('anna');
  });

  it('knows whose chat it is even when telling the installation failed, and tells it again on the next page', async () => {
    const { page, calls, updateProfile } = setup();
    updateProfile.mockRejectedValueOnce(new ApiError(429, null, null));
    const first = await page();
    first.controller.identify({ userId: 'C-1' });
    await first.controller.send('Hello');
    expect(first.storage.get()).toMatchObject({ userId: 'C-1', idUntold: true });
    const second = await page();
    second.controller.identify({ userId: 'C-1' });
    await second.controller.send('Hello again');
    expect(calls).toContainEqual({ attributes: { userId: 'C-1' } });
    expect(second.storage.get().idUntold).toBe(false);
  });
});
