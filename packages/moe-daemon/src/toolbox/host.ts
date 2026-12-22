import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inside } from '../delivery/executionReadiness.js';
import { pathKey } from '../util/affectedFiles.js';
import { MoeError, MoeErrorCode } from '../util/errors.js';
import type { ToolExecution, ToolExecutionResult, ToolExecutor } from './invocation.js';
import { fields, integer, oneOf, text } from './manifest.js';

// invocation.ts checks each result against these again before it writes a receipt.
export const OUTCOMES = ['completed', 'timeout', 'cpu-limit', 'output-limit', 'cancelled', 'unavailable', 'failed'] as const;
export const TREE_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unavailable: ToolExecutionResult = Object.freeze({ outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null });

function projectRoots(dir: string) {
  if (!path.isAbsolute(dir)) throw new Error();
  const root = fs.realpathSync.native(dir), moe = path.join(root, '.moe');
  return fs.lstatSync(moe, { throwIfNoEntry: false }) ? [root, fs.realpathSync.native(moe)] : [root];
}

// Only a bundled daemon or the full distribution. Never walk up looking for scripts.
function installation(project: string, workspace = project) {
  const module = fileURLToPath(import.meta.url), real = fs.realpathSync.native(module);
  const suffix = ['daemon', 'packages/moe-daemon/dist'].map(dir => path.join(path.sep, dir, 'toolbox/host.js'))
    .find(end => pathKey(real).endsWith(end));
  if (!suffix || pathKey(module) !== pathKey(real) || pathKey(real).split(path.sep).includes('node_modules')) throw new Error();
  const root = real.slice(0, -suffix.length);
  const child = path.join(root, 'scripts/local-runner/tool-host.mjs');
  const stat = fs.lstatSync(child, { bigint: true });
  const bases = [...new Set([project, workspace])].flatMap(projectRoots);
  if (!path.isAbsolute(root) || !stat.isFile() || stat.nlink !== 1n || pathKey(fs.realpathSync.native(child)) !== pathKey(child)
    || bases.some(base => inside(root, base) || inside(base, root))) throw new Error();
  return { root, child, bases, stamp: `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}` };
}

function hostEnv(bases: string[]) {
  const local = (dir: string) => bases.some(base => inside(base, dir));
  if (local(fs.realpathSync.native(process.execPath))) throw new Error();
  const dirs = (process.env.PATH ?? '').split(path.delimiter).flatMap(dir => {
    if (!path.isAbsolute(dir) || local(dir)) return [];
    try {
      const real = fs.realpathSync.native(dir);
      return local(real) || real.includes(path.delimiter) ? [] : [real];
    } catch { return []; }
  });
  // Node otherwise propagates its coverage directory even with an explicit env.
  const env: NodeJS.ProcessEnv = { PATH: dirs.join(path.delimiter), NODE_V8_COVERAGE: undefined };
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'ProgramFiles', 'MOE_RUNNER_STATE_DIR']) {
    const value = process.env[key];
    if (!value) continue;
    if (!path.isAbsolute(value) || local(value) || (fs.existsSync(value) && local(fs.realpathSync.native(value)))) throw new Error();
    env[key] = value;
  }
  if (process.platform === 'win32') env.COMPUTERNAME = process.env.COMPUTERNAME;
  return env;
}

function parseReply(value: unknown, input: ToolExecution): ToolExecutionResult {
  const raw = fields('reply', value, ['outcome', 'source', 'environment', 'stdout', 'exitCode']);
  const outcome = oneOf('outcome', raw.outcome, OUTCOMES);
  const { stdout, environment, exitCode } = raw;
  let source = null;
  if (raw.source !== null) {
    const measured = fields('source', raw.source, ['commit', 'tree']);
    const tree = text('tree', measured.tree, TREE_ID);
    if (measured.commit !== input.commit || (input.candidateTree !== null && tree !== input.candidateTree)) throw new Error();
    source = { commit: input.commit, tree };
  }
  if (outcome !== 'completed') {
    if (environment !== null || stdout !== null || exitCode !== null) throw new Error();
    return { outcome, source, environment, stdout, exitCode };
  }
  if (!source || typeof environment !== 'string' || !input.environments.includes(environment)
    || !Buffer.isBuffer(stdout) || stdout.length > input.pin.tool.limits.maxOutputBytes) throw new Error();
  return { outcome, source, environment, stdout, exitCode: integer('exitCode', exitCode, 0, 255) };
}

function launch(input: ToolExecution, { root, child, bases }: ReturnType<typeof installation>) {
  return new Promise<ToolExecutionResult>(resolve => {
    const host = fork(child, [], { cwd: root, execPath: process.execPath, execArgv: [], env: hostEnv(bases),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    let reply: ToolExecutionResult | undefined, sent = false, settled = false;
    const timer = setTimeout(() => finish({ ...unavailable, outcome: 'timeout' }), 3_600_000);
    const close = (code: number | null) => finish(sent && code === 0 ? reply : unavailable);
    const refuse = () => finish();
    function finish(result = unavailable) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      host.off('message', receive).off('close', close).off('error', refuse);
      // On rejection don't wait for close: a parent disconnect can suppress it. The child owns cleanup.
      if (host.connected) host.disconnect();
      host.unref();
      resolve(result);
    }
    function receive(message: unknown) {
      if (reply) return refuse();
      try { reply = parseReply(message, input); } catch { refuse(); }
    }
    host.on('message', receive).on('error', refuse).once('close', close);
    try { host.send(input, error => { if (error) refuse(); else sent = true; }); }
    catch { refuse(); }
  });
}

export function createToolExecutor(projectPath: string): ToolExecutor {
  let stamp: string;
  try { stamp = installation(projectPath).stamp; } catch {
    throw new MoeError(MoeErrorCode.INVALID_STATE, 'No trusted toolbox host installed', undefined, 'TOOL_RUNNER_UNAVAILABLE');
  }
  return async input => {
    if (input.projectPath !== projectPath) return unavailable;
    try {
      const current = installation(projectPath, input.workspace);
      if (current.stamp !== stamp) return unavailable;
      return await launch({ ...input, environments: [...input.environments] }, current);
    } catch { return unavailable; }
  };
}
