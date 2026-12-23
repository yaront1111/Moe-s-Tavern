import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The trap: a seat's MOE_WORKER_ID (qa-...) role-trimmed get_context and failed
// 4 getContext.test.ts cases. vitest.config.ts blanks the seat identity.
describe('vitest env isolation', () => {
  it.each(['MOE_WORKER_ID', 'MOE_TASK_ID', 'MOE_PROJECT_PATH'])('%s is blanked', (name) => {
    expect(process.env[name]).toBe('');
  });

  it('points MOE_ACCOUNTS_FILE at a file that does not exist', () => {
    expect(process.env.MOE_ACCOUNTS_FILE).toBe(
      path.join(os.tmpdir(), 'moe-vitest-no-accounts', 'claude-accounts.json'),
    );
  });
});

describe('vitest worker default', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[NodeJS.Platform, number, number | undefined]>([
    ['win32', 8, 4],
    ['win32', 32, 4],
    ['win32', 2, undefined],
    ['win32', 7, undefined],
    ['linux', 32, undefined],
    ['darwin', 32, undefined],
  ])('on %s with %i available CPUs sets maxWorkers to %s', async (platform, cpus, expected) => {
    vi.resetModules();
    vi.spyOn(os, 'platform').mockReturnValue(platform);
    vi.spyOn(os, 'availableParallelism').mockReturnValue(cpus);

    const { default: config } = await import('../vitest.config.js');
    expect(config.test?.maxWorkers).toBe(expected);
  });
});
