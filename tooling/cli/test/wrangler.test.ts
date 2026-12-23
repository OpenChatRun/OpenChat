import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wranglerIn } from '../src/wrangler';

describe('running Wrangler', () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes more output than Node's default of 1 MiB, as a new installation's migrations print", () => {
    const bin = mkdtempSync(join(tmpdir(), 'oc-wrangler-'));
    try {
      writeFileSync(join(bin, 'pnpm'), "#!/usr/bin/env node\nprocess.stdout.write('x'.repeat(5 * 1024 * 1024));\n");
      chmodSync(join(bin, 'pnpm'), 0o755);
      vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
      expect(wranglerIn(bin, '@openchat/api')(['d1', 'migrations', 'apply'])).toHaveLength(5 * 1024 * 1024);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
