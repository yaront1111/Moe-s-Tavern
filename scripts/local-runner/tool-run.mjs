// Advisory toolbox jobs. The controller supplies an approved EX-02 ToolPin, never a path to a host executable.
// Tool authors: cwd is source/ (only scope.read and scope.write). Import only pinned files: the entry and its
// configs live separately at ../tool/<path>. Literal args precede one --name=value per supplied argument in
// manifest order. Writes disappear with the VM; return data on stdout. stdout and outputTail are untrusted.
// RLIMIT_CPU is per process; timeoutMs bounds the whole job tree (not VM provisioning).
// For offline npm dependencies, name each package-lock.json in configs and list it and its package.json in scope.read.
// Packages install in source/<dir>/node_modules, so the entry in ../tool cannot import them by bare name.
// Installation counts toward timeoutMs. The directory is part of the digest, so the environment ID differs from a
// required check's for the same lockfile.
import { createHash, randomBytes } from 'node:crypto';
import { cleanupOf, landedRunCheck, lockfileDirs, under } from './check-dispatch.mjs';
import { runCheckSession } from './check-session.mjs';
import { checkFrame } from './guest-bridge.mjs';
import { validOwner, validSeatOwner } from './lifecycle.mjs';
import { workspaceEntries } from './snapshot-transfer.mjs';
import { validateImport, validateImportPath } from './source-snapshot.mjs';
import { fetchNodeToolchain } from './toolchain-cache.mjs';
import { localRunnerHost } from './vm-control.mjs';

const LAUNCH = `import os
try:
    import json, resource
    with open('request.json', encoding='utf-8') as f:
        request = json.load(f)
    os.makedirs('source', exist_ok=True)
    os.chdir('source')
    argv, cpu = request['argv'], request['cpuSeconds']
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
    os.execv(argv[0], argv)
except BaseException:
    os.abort()
`;
const refuse = code => { throw Object.assign(new Error(code), { code }); };
const file = (path, data, executable = false) => ({ kind: 'file', path, data, executable });

function pinnedFiles(pin) {
  try {
    const { tool, entry, configs } = pin;
    const declared = [tool.entry, ...tool.configs];
    if (configs.length !== tool.configs.length || ![undefined, 'node', 'python3'].includes(tool.entry.runtime)) refuse('TOOL_PIN_INVALID');
    return [entry, ...configs].map(({ path, sha256, data }, i) => {
      const bytes = Buffer.from(data);
      if (path !== declared[i].path || sha256 !== declared[i].sha256 || createHash('sha256').update(bytes).digest('hex') !== sha256)
        refuse('TOOL_PIN_INVALID');
      return file(`tool/${validateImportPath(path)}`, bytes, i === 0 && !tool.entry.runtime);
    });
  } catch { refuse('TOOL_PIN_INVALID'); }
}

function validArgument(type, value) {
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  return (type === 'string' || type === 'path') && typeof value === 'string' && /^[^\p{Cc}\p{Cs}]{0,4096}$/u.test(value);
}

function argvOf(tool, args, roots) {
  const invalid = () => refuse('TOOL_ARGUMENT_INVALID');
  if (!args || typeof args !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(args))
    || Reflect.ownKeys(args).some(key => !tool.arguments.some(arg => arg.name === key))) invalid();
  const argv = [`../tool/${tool.entry.path}`, ...tool.args];
  if (tool.entry.runtime) argv.unshift(tool.entry.runtime === 'node' ? '/opt/moe/toolchain/bin/node' : '/usr/bin/python3');
  for (const { name, type, required } of tool.arguments) {
    if (!Object.hasOwn(args, name)) {
      if (required) invalid();
      continue;
    }
    const value = args[name];
    if (!validArgument(type, value)) invalid();
    if (type === 'path') {
      try { validateImportPath(value); } catch { refuse('TOOL_PATH_REFUSED'); }
      if (!under(value, roots)) refuse('TOOL_PATH_REFUSED');
    }
    argv.push(`--${name}=${value}`);
  }
  return argv;
}

function dependenciesOf(configs, entries) {
  const dirs = lockfileDirs(configs.map(({ path }) => path));
  if (dirs.length === 0) return dirs;
  const bytes = new Map(entries.map(({ path, data }) => [path, data]));
  return dirs.map(dir => {
    const prefix = dir === '.' ? '' : `${dir}/`;
    const lockfile = `${prefix}package-lock.json`;
    const scoped = bytes.get(`source/${lockfile}`), pinned = bytes.get(`tool/${lockfile}`);
    if (!bytes.has(`source/${prefix}package.json`) || !scoped || !pinned || Buffer.compare(scoped, pinned) !== 0)
      refuse('TOOL_SOURCE_INVALID');
    return `source${prefix ? `/${dir}` : ''}`;
  });
}

function buildJob(pin, args, snapshot) {
  const files = pinnedFiles(pin);
  const { scope, limits } = pin.tool, roots = [...scope.read, ...scope.write];
  const request = { argv: argvOf(pin.tool, args, roots), cpuSeconds: limits.maxCpuSeconds };
  files.push(file('launch.py', Buffer.from(LAUNCH)), file('request.json', Buffer.from(JSON.stringify(request))));
  let base;
  try {
    // workspaceEntries assumes a sealed overlay and treats every non-delete as a file.
    for (const entry of snapshot.overlay.entries) {
      if (entry.kind === 'delete') validateImportPath(entry.path);
      else if (entry.kind !== 'file') refuse('TOOL_SOURCE_INVALID');
    }
    for (const { path, data, executable } of workspaceEntries(snapshot).entries) {
      if (under(path, roots)) files.push(file(`source/${path}`, data, executable));
    }
    base = validateImport(files);
  } catch { refuse('TOOL_SOURCE_INVALID'); }
  const check = { id: pin.tool.id, command: 'exec /usr/bin/python3 -I launch.py',
    protected: base.entries.filter(e => !e.path.startsWith('source/')).map(({ path, data }) =>
      ({ path, oid: createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex') })) };
  try { checkFrame(check); } catch { refuse('TOOL_PIN_INVALID'); }
  const dependencies = dependenciesOf(pin.tool.configs, base.entries);
  return { check, dependencies, snapshot: { version: 1, base, overlay: validateImport([]) } };
}

function toolOwner(owner) {
  try {
    if (owner === null) {
      const seat = { workerId: `toolbox-${randomBytes(16).toString('hex')}`, runner: `${process.pid}@${randomBytes(8).toString('hex')}`,
        host: localRunnerHost() };
      if (validSeatOwner(seat)) return Object.freeze(seat);
    } else if (owner && typeof owner === 'object' && !Array.isArray(owner) && !['workerId', 'runner', 'host'].some(key => key in owner)) {
      const { taskId, attemptId, generation } = owner;
      const attempt = { taskId, attemptId, generation };
      if (validOwner(attempt)) return Object.freeze(attempt);
    }
  } catch { /* refuse below */ }
  refuse('TOOL_OWNER_INVALID');
}

// No dispatch, observation or check run. environments comes from approvedCheckEnvironments(settings) at pin time.
// Only literal null from the host requests a standalone run; a caller cannot supply a seat identity.
export async function runTool({ projectPath, pin, args = {}, snapshot, owner, environments, signal },
  { load = landedRunCheck, toolchain = fetchNodeToolchain, session = runCheckSession, ...steps } = {}) {
  const who = toolOwner(owner);
  const job = buildJob(pin, args, snapshot);
  const { limits, environments: platforms } = pin.tool;
  const approved = new Set(Array.isArray(environments) ? environments : []);
  const stdout = Buffer.alloc(limits.maxOutputBytes);
  let environment = null, started = false, total = 0, length = 0, cleanup, result;
  const onReady = id => {
    environment = id;
    if (!approved.has(id)) refuse('TOOL_ENVIRONMENT_NOT_APPROVED');
  };
  const onOutput = (stream, data) => {
    total += data.length;
    if (total > stdout.length) refuse('TOOL_OUTPUT_LIMIT');
    if (stream === 'stdout') length += data.copy(stdout, length);
  };
  try {
    const run = await load(projectPath, { ...steps, toolchain(input) {
      if (!platforms.includes(`linux-${input.arch}`)) refuse('TOOLCHAIN_ARCH_UNSUPPORTED');
      return toolchain(input);
    }, session(input) {
      started = true;
      return session({ ...input, onOutput });
    } });
    if (run) result = await run({ ...job, budgetMs: limits.timeoutMs, owner: who, signal, onReady,
      onCleanup: report => { cleanup = report; } });
  } catch { /* A loader or lifecycle rejection carries no trusted text. Cleanup still wins below. */ }
  const { failure, vm } = cleanupOf([cleanup, result]);
  const { exitCode = null, signal: ended = null, outputTail = '', outcome } = result ?? {};
  const finish = (outcome, failure) => Object.freeze({ outcome, exitCode, signal: ended, environment, failure,
    stdout: outcome === 'completed' ? Buffer.from(stdout.subarray(0, length)) : null,
    outputTail: typeof outputTail === 'string' && Buffer.byteLength(outputTail) <= stdout.length ? outputTail : '' });
  if (failure === 'CHECK_VM_DELETE_FAILED') return finish('failed', failure);
  if (signal?.aborted) return finish('cancelled', 'CHECK_ABORTED');
  if (!started) return finish('unavailable', environment && !approved.has(environment) ? 'TOOL_ENVIRONMENT_NOT_APPROVED' : failure ?? 'TOOL_UNAVAILABLE');
  if (total > stdout.length) return finish('output-limit', 'TOOL_OUTPUT_LIMIT');
  if (outcome === 'timeout') return finish('timeout', 'TOOL_TIMEOUT');
  // The supervisor's no-frame refusal (82) is also code-failure, but only it has a tail without any output frames.
  if (typeof outputTail !== 'string' || (total === 0 && outputTail !== '')) return finish('failed', 'TOOL_FAILED');
  if (vm === 'deleted' && !failure && (outcome === 'passed' || outcome === 'code-failure')) {
    if (ended === 'SIGXCPU') return finish('cpu-limit', 'TOOL_CPU_LIMIT');
    if (ended === null && Number.isInteger(exitCode)) return finish('completed', null);
  }
  return finish('failed', failure ?? 'TOOL_FAILED');
}
