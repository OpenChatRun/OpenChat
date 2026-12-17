/**
 * A strict counter per key, for login and recovery throttling. The rate limiting binding is approximate
 * and per location, which is not enough here. See docs/architecture/security.md. One object per hashed key,
 * and an alarm deletes its storage once the window ends, so idle keys cost nothing.
 */
import { DurableObject } from 'cloudflare:workers';

interface Window {
  count: number;
  resetAt: number;
}

export class AuthGuard extends DurableObject {
  /** `cost` is how much this use counts, such as a message's characters. Added later, so a caller may leave it out. */
  async consume(limit: number, windowSeconds: number, cost = 1): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const now = Date.now();
    const stored = this.ctx.storage.kv.get<Window>('window');
    const fresh = !(stored && stored.resetAt > now);
    const window: Window = fresh ? { count: cost, resetAt: now + windowSeconds * 1000 } : { ...stored, count: stored.count + cost };
    this.ctx.storage.kv.put('window', window);
    if (fresh) await this.ctx.storage.setAlarm(window.resetAt);
    return { allowed: window.count <= limit, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)) };
  }

  async reset(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.ctx.storage.kv.delete('window');
  }

  override async alarm(): Promise<void> {
    this.ctx.storage.kv.delete('window');
  }
}
