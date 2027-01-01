import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { refresh, rereadLoading } from './refresh';

/** A query on screen, whose answers the test gives one at a time. */
function onScreen() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const asked: { answer: (value: string) => void; fail: () => void }[] = [];
  const observer = new QueryObserver(client, { queryKey: ['list', 'a'], queryFn: () => new Promise<string>((resolve, reject) => void asked.push({ answer: resolve, fail: () => reject(new Error('x')) })) });
  observer.subscribe(() => undefined);
  return { client, asked, shown: () => observer.getCurrentResult().data };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('refreshing a query', () => {
  it('reads it once more after its first load, however much happened meanwhile', async () => {
    const { client, asked, shown } = onScreen();
    for (let i = 0; i < 3; i++) refresh(client, ['list']);
    await settle();
    expect(asked).toHaveLength(1);
    asked[0]!.answer('old');
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(shown()).toBe('old');
    asked[1]!.answer('new');
    await vi.waitFor(() => expect(shown()).toBe('new'));
    await settle();
    expect(asked).toHaveLength(2);
  });

  it('reads it again at once when it has loaded, unless only loading ones were asked for', async () => {
    const { client, asked, shown } = onScreen();
    asked[0]!.answer('old');
    await vi.waitFor(() => expect(shown()).toBe('old'));
    rereadLoading(client, ['list']);
    await settle();
    expect(asked).toHaveLength(1);
    refresh(client, ['list']);
    await settle();
    expect(asked).toHaveLength(2);
  });

  it('leaves a first load that failed to be tried again as usual', async () => {
    const { client, asked } = onScreen();
    refresh(client, ['list']);
    asked[0]!.fail();
    await settle();
    expect(asked).toHaveLength(1);
  });
});
