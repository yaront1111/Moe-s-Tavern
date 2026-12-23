import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inside } from '../delivery/executionReadiness.js';
import type { AttemptWorkspace } from '../types/schema.js';
import { pathKey } from '../util/affectedFiles.js';
import { MoeError, MoeErrorCode } from '../util/errors.js';
import { validateEntityId } from '../util/sanitize.js';
import type { ToolExecution, ToolExecutionResult, ToolExecutor } from './invocation.js';
import { fields, integer, oneOf, text } from './manifest.js';

// invocation.ts checks each result against these again before it writes a receipt.
export const OUTCOMES = ['completed', 'timeout', 'cpu-limit', 'output-limit', 'cancelled', 'unavailable', 'failed'] as const;
export const TREE_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unavailable: ToolExecutionResult = Object.freeze({ outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null });
type PatchOperation = 'stage' | 'check';
type Operation = PatchOperation | 'measure' | 'milestone';
const hostError = (code = 'TOOL_RUNNER_UNAVAILABLE', message = 'Trusted toolbox host unavailable or refused the job') =>
  new MoeError(MoeErrorCode.INVALID_STATE, message, undefined, code);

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

function hostEnv(bases: string[], operation?: Operation) {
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
  const keys = ['HOME', 'USERPROFILE', 'SystemRoot', 'ProgramFiles', 'MOE_RUNNER_STATE_DIR'];
  if (operation === 'check') keys.push('MOE_RUNNER_KEY_DIR');
  for (const key of keys) {
    let value = process.env[key];
    // runnerKeyPath resolves a configured relative directory against the daemon's cwd, not the install.
    if (key === 'MOE_RUNNER_KEY_DIR') value = value?.trim() ? path.resolve(value.trim()) : undefined;
    if (!value) continue;
    if (!path.isAbsolute(value) || local(value) || (fs.existsSync(value) && local(fs.realpathSync.native(value)))) throw new Error();
    env[key] = value;
  }
  if (process.platform === 'win32') env.COMPUTERNAME = process.env.COMPUTERNAME;
  return env;
}

// Only a refusal reports a newly measured ID. Completed runs can still use opaque approved IDs.
export function refusedEnvironment(value: unknown, approved: readonly string[]) {
  if (value === null) return null;
  const id = text('environment', value, /^moe-local-vm-v1:[0-9a-f]{64}$/);
  if (approved.includes(id)) throw new Error();
  return id;
}

function parseReply(value: unknown, input: ToolExecution, expectedTree: string | null): ToolExecutionResult {
  const raw = fields('reply', value, ['outcome', 'source', 'environment', 'stdout', 'exitCode']);
  const outcome = oneOf('outcome', raw.outcome, OUTCOMES);
  const { stdout, environment, exitCode } = raw;
  let source = null;
  if (raw.source !== null) {
    const measured = fields('source', raw.source, ['commit', 'tree']);
    const tree = text('tree', measured.tree, TREE_ID);
    if (measured.commit !== input.commit || (expectedTree !== null && tree !== expectedTree)) throw new Error();
    source = { commit: input.commit, tree };
  }
  if (outcome !== 'completed') {
    if (stdout !== null || exitCode !== null || (outcome !== 'unavailable' && environment !== null)) throw new Error();
    return { outcome, source, environment: refusedEnvironment(environment, input.environments), stdout, exitCode };
  }
  if (!source || typeof environment !== 'string' || !input.environments.includes(environment)
    || !Buffer.isBuffer(stdout) || stdout.length > input.pin.tool.limits.maxOutputBytes) throw new Error();
  return { outcome, source, environment, stdout, exitCode: integer('exitCode', exitCode, 0, 255) };
}

// Only a clean close commits the single reply. A null result denotes the watchdog.
function launch<T extends object>(input: object, { root, child, bases }: ReturnType<typeof installation>,
  parse: (message: unknown) => T, operation?: Operation, signal?: AbortSignal) {
  return new Promise<T | null>((resolve, reject) => {
    if ((operation === 'measure' || operation === 'milestone') && !(signal instanceof AbortSignal)) throw hostError();
    signal?.throwIfAborted();
    const host = fork(child, operation ? [operation] : [], { cwd: root, execPath: process.execPath, execArgv: [], env: hostEnv(bases, operation),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    let reply: T | undefined, sent = false, settled = false;
    const timer = setTimeout(() => finish(null), operation === 'check' ? 86_400_000 : 3_600_000);
    const close = (code: number | null) => finish(sent && code === 0 ? reply : undefined);
    const refuse = () => finish();
    function finish(result?: T | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      host.off('message', receive).off('close', close);
      const release = () => {
        signal?.removeEventListener('abort', refuse);
        host.off('error', refuse).unref();
        if (result === undefined) reject(hostError());
        else resolve(result);
      };
      // Disconnect can suppress close. Milestones hold capacity until exit, including abort and timeout cleanup.
      const wait = signal && host.pid !== undefined && host.exitCode === null && host.signalCode === null;
      if (wait) host.once('exit', release);
      if (host.connected) host.disconnect();
      if (!wait) release();
    }
    function receive(message: unknown) {
      if (reply !== undefined) return refuse();
      try { reply = parse(message); } catch { refuse(); }
    }
    host.on('message', receive).on('error', refuse).once('close', close);
    signal?.addEventListener('abort', refuse, { once: true });
    try { host.send(input, error => { if (error) refuse(); else sent = true; }); }
    catch { refuse(); }
  });
}

function installedHost(projectPath: string) {
  let stamp: string;
  try { stamp = installation(projectPath).stamp; } catch { throw hostError(undefined, 'No trusted toolbox host installed'); }
  return (workspace: string) => {
    const current = installation(projectPath, workspace);
    if (current.stamp !== stamp) throw hostError();
    return current;
  };
}

interface TaskWorkspace {
  workspace: AttemptWorkspace; owner: NonNullable<ToolExecution['owner']>;
}
type Measurement = { commit: string; tree: string; digest: string };
type MeasureJob = TaskWorkspace & { commit: string; tree?: string };

async function execute(projectPath: string, installed: ReturnType<typeof installedHost>, input: ToolExecution,
  milestone?: { measurement: Measurement; signal: AbortSignal }): Promise<ToolExecutionResult & { failure?: 'CHECK_ABORTED' }> {
  let result: ToolExecutionResult | null;
  try {
    const job = { ...input };
    if (job.projectPath !== projectPath || !Array.isArray(job.environments)) throw hostError();
    job.environments = [...job.environments];
    const measurement = milestone?.measurement;
    if (milestone && (!measurement || measurement.commit !== job.commit
      || (job.candidateTree !== null && job.candidateTree !== measurement.tree))) throw hostError();
    const message = milestone ? { input: job, measurement } : job;
    const tree = measurement?.tree ?? job.candidateTree;
    result = await launch(message, installed(job.workspace), value => parseReply(value, job, tree),
      milestone ? 'milestone' : undefined, milestone?.signal);
  } catch { result = unavailable; }
  if (milestone?.signal?.aborted) return { ...unavailable, outcome: 'cancelled', failure: 'CHECK_ABORTED' };
  return result ?? { ...unavailable, outcome: 'timeout' };
}

export function createToolExecutor(projectPath: string): ToolExecutor {
  const installed = installedHost(projectPath);
  return input => execute(projectPath, installed, input);
}

/** Private advisory transport. The caller authorizes the current attempt and candidate, if any. */
export function createMilestoneExecutor(projectPath: string) {
  const installed = installedHost(projectPath);
  async function measure(job: MeasureJob, signal: AbortSignal) {
    let result: Measurement | null;
    try {
      if ('projectPath' in job) throw hostError();
      const request = { ...job, projectPath };
      result = await launch(request, installed(request.workspace.path), value => {
        const raw = fields('measurement', value, ['commit', 'tree', 'digest']);
        const commit = text('commit', raw.commit, TREE_ID), tree = text('tree', raw.tree, TREE_ID);
        if (commit !== request.commit || tree.length !== commit.length || ('tree' in request && tree !== request.tree)) throw hostError();
        return { commit, tree, digest: text('digest', raw.digest, /^[0-9a-f]{64}$/) };
      }, 'measure', signal);
    } catch { result = null; }
    if (signal?.aborted) throw hostError('CHECK_ABORTED');
    if (!result) throw hostError();
    return result;
  }
  const run = (input: ToolExecution, measurement: Measurement, signal: AbortSignal) =>
    execute(projectPath, installed, input, { measurement, signal });
  return Object.freeze({ measure, run });
}

interface PatchBasis extends TaskWorkspace {
  workerId: string; planRevision: number; baseCommit: string; baseTree: string;
}
type StageJob = PatchBasis & { edit: { path: string; originalSha256: string; expectedSha256: string; bytes: Uint8Array } };
type CheckJob = PatchBasis & { candidateId: string; postCommit: string; tree: string };

/** Private transport only. The caller authorizes, records the candidate between calls and verifies the recorded runs. */
export function createPatchExecutor(projectPath: string) {
  const installed = installedHost(projectPath);
  async function run<J extends PatchBasis, T extends object>(
    operation: PatchOperation, job: J, read: (id: unknown, tree: string, job: J) => T,
  ) {
    const code = operation === 'stage' ? 'PATCH_STAGE_REFUSED' : 'PATCH_CHECK_REFUSED';
    const key = operation === 'stage' ? 'postCommit' : 'candidateId';
    let result: T | MoeError | null;
    try {
      if ('projectPath' in job) throw hostError();
      const request = { ...job, projectPath };
      result = await launch(request, installed(request.workspace.path), value => {
        const raw = fields('reply', value, ['ok', 'code', key, 'tree']);
        // Even the exact operation-specific refusal is provisional until a clean close.
        if (raw.ok === false && raw.code === code && Object.keys(raw).length === 2) return hostError(code);
        const tree = text('tree', raw.tree, TREE_ID);
        if (raw.ok !== true || 'code' in raw || tree.length !== request.baseTree.length || tree === request.baseTree) throw hostError();
        return read(raw[key], tree, request);
      }, operation);
    } catch { throw hostError(); }
    if (result instanceof MoeError) throw result;
    if (result === null) throw hostError();
    return result;
  }
  return Object.freeze({
    stage: (job: StageJob) => run('stage', job, (id, tree, request) => {
      const postCommit = text('postCommit', id, TREE_ID);
      if (postCommit.length !== tree.length || postCommit === request.baseCommit) throw hostError();
      return { postCommit, tree };
    }),
    check: (job: CheckJob) => run('check', job, (id, tree, request) => {
      if (validateEntityId(id) !== request.candidateId || tree !== request.tree) throw hostError();
      return { ok: true } as const;
    }),
  });
}
