import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { AppError, type JobEnvelope } from '@openchat/shared';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { handleQueue } from '../src/background';
import type { Env } from '../src/env';
import type { FaultSource } from '../src/faults';

const broken = { ...env, DB: { prepare: () => { throw new Error('no such table: secret of a@example.com'); }, batch: () => Promise.reject(new Error('broken')) } } as unknown as Env;

async function request(path: string, bindings: Env) {
  const faults: [string, FaultSource][] = [];
  const context = createExecutionContext();
  const response = await createApp({ onFault: (error, source) => faults.push([error.name, source]) }).fetch(new Request(`https://example.com${path}`, { headers: { 'cf-connecting-ip': '203.0.113.9' } }), bindings, context);
  await waitOnExecutionContext(context);
  return { response, faults };
}

describe('faults, for a deployment built on this one', () => {
  it('names the route as it is written, never the address', async () => {
    const { response, faults } = await request('/help/a-customer/articles', broken);
    expect(response.status).toBe(500);
    expect(faults).toHaveLength(1);
    expect(faults[0]![1].area).toBe('request');
    expect(faults[0]![1].name).toMatch(/^GET \/help\/:/);
    expect(JSON.stringify(faults)).not.toContain('a-customer');
  });

  it('says nothing of an answer the code chose', async () => {
    const { response, faults } = await request('/api/v1/me', env as unknown as Env);
    expect(response.status).toBe(401);
    expect(faults).toEqual([]);
  });

  it('hears of a job once, when it has failed three times, and never of a decision', async () => {
    const job: JobEnvelope = { v: 1, type: 'test.job', id: 'job_1', idempotencyKey: 'k', workspaceId: null, occurredAt: new Date().toISOString(), payload: {} };
    const told = async (attempts: number, error: Error) => {
      const onFault = vi.fn();
      const message = { id: 'm', body: job, attempts, ack: vi.fn(), retry: vi.fn() };
      await handleQueue({ queue: 'oc-local-jobs', messages: [message] } as unknown as MessageBatch, env as unknown as Env, undefined, { 'test.job': () => Promise.reject(error) }, onFault);
      return onFault.mock.calls;
    };
    expect(await told(1, new Error('x'))).toEqual([]);
    expect(await told(3, new TypeError('x'))).toEqual([[expect.any(TypeError), { area: 'job', name: 'test.job' }]]);
    expect(await told(4, new Error('x'))).toEqual([]);
    expect(await told(3, new AppError(404, 'not_found', 'Gone'))).toEqual([]);
  });
});
