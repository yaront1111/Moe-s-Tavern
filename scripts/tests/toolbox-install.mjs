// A disposable toolbox install for moe-proxy's toolbox.integration.test.ts and moe-daemon's baselineRun.test.ts.
// The daemon, its host and runTool are the real ones; only the VM is not. Never ship it: it would be a host fallback.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

// Test-only VM boundary for trusted Node fixtures. The host exports Git and runTool verifies the pin,
// filters source, builds argv and captures output before/after this stand-in. No isolation is tested here.
const vmStandIn = `
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { runTool as real } from './tool-run-real.mjs';

const session = ({ job, onOutput }) => {
  const [, ...argv] = JSON.parse(readFileSync(join(job, 'request.json'), 'utf8')).argv;
  const { status, signal, stdout, stderr, error } = spawnSync(process.execPath, argv, {
    cwd: join(job, 'source'), env: {}, timeout: 5000, windowsHide: true,
  });
  if (error) throw error;
  onOutput('stderr', stderr);
  onOutput('stdout', stdout);
  return { outcome: status === 0 ? 'passed' : 'code-failure', exitCode: status, signal };
};

export const runTool = input => real(input, {
  session,
  load: async (_project, { session }) => async ({ snapshot, onReady, onCleanup, signal }) => {
    onReady('vm');
    const { id, version } = input.pin.tool, hold = 'hold-' + id;
    if (existsSync(hold)) {
      writeFileSync('waiting-' + id + '-' + version, '');
      while (existsSync(hold)) await wait(25, undefined, { signal });
    }
    signal.throwIfAborted();
    const job = mkdtempSync(join(import.meta.dirname, 'job-'));
    try {
      for (const { path, data } of snapshot.base.entries) {
        const dest = join(job, path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data);
      }
      return await session({ job });
    } finally {
      rmSync(job, { recursive: true, force: true });
      onCleanup({ vm: 'deleted', failure: null });
    }
  },
});`;

/** Compiles the daemon into root/daemon. The host checks the canonical path of the compiled module: tsx does not qualify. */
export function buildDaemon(root) {
  const cwd = join(repoRoot, 'packages/moe-daemon'), out = join(root, 'daemon');
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noCheck', '--outDir', out,
    '--declaration', 'false', '--declarationMap', 'false'], { cwd });
  copyFileSync(join(cwd, 'package.json'), join(out, 'package.json'));
  symlinkSync(join(cwd, 'node_modules'), join(out, 'node_modules'), 'junction');
}

/**
 * Adds the runner, which reports the check environment 'vm'. While root holds a file named hold-<tool id>, a run of
 * that tool writes waiting-<tool id>-<version> there and waits.
 */
export function installRunner(root) {
  const runner = join(root, 'scripts/local-runner');
  cpSync(join(repoRoot, 'scripts/local-runner'), runner, { recursive: true });
  renameSync(join(runner, 'tool-run.mjs'), join(runner, 'tool-run-real.mjs'));
  writeFileSync(join(runner, 'tool-run.mjs'), vmStandIn);
}
