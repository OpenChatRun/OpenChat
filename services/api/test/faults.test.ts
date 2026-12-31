import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { AppError, type JobEnvelope } from '@openchat/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { handleQueue, handleScheduled } from '../src/background';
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

  describe('in the cron', () => {
    const minute = { scheduledTime: Date.UTC(2026, 0, 1, 10, 5) } as ScheduledController;
    const refused = new TypeError('refused for a@example.com');
    const queue = (send: () => Promise<unknown>) => ({ JOBS_QUEUE: { send, sendBatch: async () => undefined } });
    const dispatched = async () => (await env.DB.prepare(`SELECT attempts FROM outbox WHERE id = 'obx_waiting'`).first<{ attempts: number }>())?.attempts;

    beforeEach(async () => {
      await env.DB.prepare(`DELETE FROM outbox`).run();
      await env.DB.prepare(`INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at) VALUES ('obx_waiting', 'work_1', 'from.the.future', 'x', '{}', 1)`).run();
    });
    afterEach(() => vi.restoreAllMocks());

    it('hears of a heartbeat that was not sent, by a name of its own, and the sweep still runs', async () => {
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...line) => void lines.push(...line));
      const onFault = vi.fn();
      await handleScheduled(minute, { ...env, ...queue(() => Promise.reject(refused)) } as unknown as Env, onFault);
      expect(onFault.mock.calls).toEqual([[refused, { area: 'job', name: 'cron.heartbeat' }]]);
      expect(await dispatched()).toBe(1);
      const log = JSON.stringify(lines);
      expect(log).toContain('cron_heartbeat_failed');
      expect(log).not.toMatch(/refused|example\.com/);
    });

    it('needs nobody listening for the sweep to run', async () => {
      await handleScheduled(minute, { ...env, ...queue(() => Promise.reject(refused)) } as unknown as Env);
      expect(await dispatched()).toBe(1);
    });

    it('still throws what a sweep throws, whether or not the heartbeat was sent', async () => {
      const onFault = vi.fn();
      await expect(handleScheduled(minute, { ...broken, ...queue(async () => undefined) } as unknown as Env, onFault)).rejects.toThrow('no such table');
      expect(onFault).not.toHaveBeenCalled();
      await expect(handleScheduled(minute, { ...broken, ...queue(() => Promise.reject(refused)) } as unknown as Env, onFault)).rejects.toThrow('no such table');
      expect(onFault).toHaveBeenCalledExactlyOnceWith(refused, { area: 'job', name: 'cron.heartbeat' });
    });
  });
});
