import { type ChildProcess, execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { authenticateRunner, ensureRunnerKey } from '../server/runnerChannel.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { MoeErrorCode } from '../util/errors.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { createMilestoneExecutor, createPatchExecutor, createToolExecutor } from './host.js';
import type { ToolExecution } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';

let root: string, install: string, project: string, modulePath: string, controller: string;
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: vi.fn(actual.fork) };
});
vi.mock('node:url', async importOriginal => ({
  ...await importOriginal<typeof import('node:url')>(), fileURLToPath: () => modulePath,
}));
const write = (file: string, data: string | Buffer = '') => {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const locate = (layout = 'daemon') => write(modulePath = join(install, layout, 'toolbox/host.js'));
const refusal = (codeName = 'TOOL_RUNNER_UNAVAILABLE') =>
  expect.objectContaining({ name: 'MoeError', code: MoeErrorCode.INVALID_STATE, codeName, context: undefined });
function unsafe() {
  for (const create of [createToolExecutor, createPatchExecutor, createMilestoneExecutor]) expect(() => create(project)).toThrow(refusal());
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tool-host-')));
  install = join(root, 'install');
  fs.mkdirSync(project = join(root, 'project'));
  controller = join(install, 'scripts/local-runner/tool-host.mjs');
  locate();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

it.each(['daemon', 'packages/moe-daemon/dist'])('requires the installed child on every call: %s', layout => {
  locate(layout);
  write(join(project, 'scripts/local-runner/tool-host.mjs'));
  unsafe();
  write(controller);
  expect(typeof createToolExecutor(project)).toBe('function');
  const patch = createPatchExecutor(project);
  expect(Object.isFrozen(patch)).toBe(true);
  expect(Object.keys(patch).sort()).toEqual(['check', 'stage']);
  const milestone = createMilestoneExecutor(project);
  expect(Object.isFrozen(milestone)).toBe(true);
  expect(Object.keys(milestone).sort()).toEqual(['measure', 'run']);
});
it.each(['packages/moe-daemon/src', 'node_modules/moe-daemon/dist', 'node_modules/daemon'])('rejects %s', layout => {
  locate(layout);
  write(controller);
  write(join(install, 'node_modules/scripts/local-runner/tool-host.mjs'));
  unsafe();
});
it('rejects install overlap in either direction including a redirected .moe', () => {
  write(controller);
  fs.symlinkSync(install, join(project, '.moe'), 'junction');
  unsafe();
  project = dirname(controller);
  unsafe();
  project = root;
  unsafe();
});
it('rejects a linked file or redirected parent', () => {
  const planted = join(project, 'tool-host.mjs');
  write(planted);
  fs.mkdirSync(dirname(controller), { recursive: true });
  fs.linkSync(planted, controller);
  unsafe();
  fs.rmSync(dirname(controller), { recursive: true });
  fs.symlinkSync(project, dirname(controller), 'junction');
  unsafe();
});

const scripts = join(import.meta.dirname, '../../../../scripts/local-runner');
const repo = fs.mkdtempSync(join(tmpdir(), 'tool-git-'));
const slow = { timeout: 90_000 };
let commit: string, tree: string, environment: string;
function gitAt(cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'user.name=T', '-c', 'user.email=t@x.test', ...args],
    { cwd, encoding: 'utf8', env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } });
}
beforeAll(() => {
  const git = gitAt(repo);
  git('init', '-q');
  write(join(repo, 'src/data'), 'base');
  git('add', 'src'); git('commit', '-qm', 'base');
  [commit, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').trim().split(/\s+/);
  write(join(repo, 'src/data'), 'moved');
  git('commit', '-qam', 'next');
  write(join(repo, 'src/data'), 'dirty');
  environment = vmEnvironment(null);
}, slow.timeout);
afterAll(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

function vmEnvironment(dependencyDigest: string | null) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { checkEnvironment } from './check-evidence.mjs'; import { GUEST_RESOURCES } from './guest-bootstrap.mjs';
    const h = '1'.repeat(64);
    console.log(checkEnvironment({ sourceImageSha256:h, providerImageHash:h, supervisorSha256:h, toolchainSha256:h,
      resources:GUEST_RESOURCES, dependencyDigest:JSON.parse(process.argv[1]) }));`, JSON.stringify(dependencyDigest)],
  { cwd: scripts, encoding: 'utf8' }).trim();
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const data = Buffer.from([0, 255, 128]), entry = { path: 'bin/tool', sha256: sha(data) };
const spec = {
  id: 'lint', version: '1', entry, args: ['a b'], arguments: [{ name: 'text', type: 'string' }],
  scope: { read: ['src'], write: [] }, triggers: ['on-demand'], outcomes: ['summary'], environments: ['linux-x64'],
  limits: { maxOutputBytes: 1024, timeoutMs: 1000, maxCpuSeconds: 1 },
};
const [tool] = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [spec] })).tools;
const args = { text: '" -- $(touch file) ;' }, owner = { taskId: 'task-a', attemptId: 'attempt-b', generation: 3 };
function input(): ToolExecution {
  return { projectPath: project, workspace: repo, owner, commit, candidateTree: tree, args, environments: [environment],
    pin: { tool, projectId: 'p', entry: { ...entry, data }, configs: [] } };
}
const state = (file: string) => join(root, 'ledger', file);
const read = (file: string) => fs.readFileSync(state(file), 'utf8');
const waitFile = (file: string) => vi.waitFor(() => expect(fs.existsSync(state(file))).toBe(true), { timeout: 30_000 });
const exited = (pid: number) => vi.waitFor(() =>
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })), { timeout: 5000 });
function installRunner() {
  fs.mkdirSync(state(''));
  vi.stubEnv('MOE_RUNNER_STATE_DIR', state(''));
  fs.cpSync(scripts, dirname(controller), { recursive: true });
}
const dependencyDigest = '2'.repeat(64);
const simulatedVM = `
    import fs from 'node:fs'; import { join } from 'node:path';
    import { runTool as run } from './real.mjs';
    import { deleteOwned } from './lifecycle.mjs';
    const state = file => join(process.env.MOE_RUNNER_STATE_DIR, file);
    const log = (key, value) => fs.appendFileSync(state(key), JSON.stringify(value));
    if (process.argv[2] === 'measure') log('loaded', true);
    const hold = (file, signal) => fs.existsSync(state(file)) && new Promise(resolve => {
      const timer = setTimeout(resolve, 15000);
      signal.addEventListener('abort', () => {clearTimeout(timer); resolve();});
    });
    const h = '1'.repeat(64), digest = '${dependencyDigest}';
    export const runTool = input => run(input, {
      async provision({ledger, owner}) {
        const record = await ledger.reserve(owner);
        await ledger.update(record, {phase:'owned', launchTries:1});
        log('runner', {owner, pid:process.pid});
        await hold('hold', input.signal);
        return {provisioned:true, instance:record.instance, bootstrapReady:true, failures:[], supervisorSha256:h,
          image:{source:{arch:'x64', sha256:h}, provider:{imageHash:h}}};
      },
      toolchain: () => ({sha256:h}), installToolchain() {}, verify: () => 'intact',
      dependencies: () => ({digest, tree:{digest}}), installDependencies() {},
      materialize({snapshot}) {
        const get = path => Buffer.from(snapshot.base.entries.find(e => e.path === path).data);
        log('files', Object.fromEntries(snapshot.base.entries.filter(e => e.path.startsWith('source/'))
          .map(e => [e.path.slice(7), String(get(e.path))])));
        log('job', {binary:Buffer.isBuffer(input.pin.entry.data), bytes:[...get('tool/bin/tool')], src:String(get('source/src/data')),
          argv:JSON.parse(String(get('request.json'))).argv, flags:process.execArgv, cwd:process.cwd(),
          leaked:Object.keys(process.env).filter(k => /^(NODE|SECRET|GIT_|MOE_RUNNER_KEY_DIR)/i.test(k)), path:process.env.PATH});
      },
      async session({onOutput, signal}) {
        log('session', 1);
        onOutput('stdout', Buffer.from('advice'));
        await hold('running', signal);
        return {outcome:'passed', exitCode:0, signal:null, outputTail:'host secret'};
      },
      async remove(job) {
        if (fs.existsSync(state('delay'))) {
          log('cleaning', input.signal.aborted);
          const until = Date.now() + 15000;
          while (!fs.existsSync(state('release')) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
        }
        const result = await deleteOwned({...job, provider:{keyDir:state('keys'), run() {
          if (fs.existsSync(state('fail'))) throw new Error('host secret');
          throw {code:2, stderr:'instance "' + job.name + '" does not exist'};
        }}});
        log('removed', await job.ledger.read(job.name));
        return result;
      },
    });`;
function fixture() {
  installRunner();
  const dir = dirname(controller), adapter = join(dir, 'tool-run.mjs');
  fs.renameSync(adapter, join(dir, 'real.mjs'));
  write(adapter, simulatedVM);
  return createToolExecutor(project);
}

it('forks with only pinned bytes, literal argv, the captured commit and a clean host environment', slow, async () => {
  const execute = fixture();
  vi.stubEnv('SECRET', 'host').stubEnv('GIT_DIR', project).stubEnv('NODE_OPTIONS', '--invalid')
    .stubEnv('NODE_V8_COVERAGE', project).stubEnv('MOE_RUNNER_KEY_DIR', state('keys'))
    .stubEnv('PATH', [project, '.', repo, process.env.PATH].join(delimiter));
  const result = await execute(input());
  expect(result).toEqual({ outcome: 'completed', source: { commit, tree }, environment, exitCode: 0, stdout: Buffer.from('advice') });
  expect(JSON.parse(read('runner')).owner).toEqual(owner);
  expect(JSON.parse(read('removed'))).toMatchObject({ ...owner, phase: 'deleted' });
  expect(fs.readdirSync(project)).toEqual([]);
  const { path, ...job } = JSON.parse(read('job'));
  expect(job).toEqual({ binary: true, bytes: [...data], src: 'base', flags: [], cwd: install, leaked: [],
    argv: ['../tool/bin/tool', 'a b', '--text=' + args.text] });
  for (const dir of [project, '.', repo]) expect(path.split(delimiter)).not.toContain(dir);
});
it('never provisions for an invalid commit or different tree', slow, async () => {
  const execute = fixture();
  for (const wrong of [{ commit: tree }, { candidateTree: commit }])
    expect((await execute({ ...input(), ...wrong })).outcome).toBe('unavailable');
  expect(fs.readdirSync(state(''))).toEqual([]);
});
it('checks both paths and controller again at launch', slow, async () => {
  const tripwire = "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(join(root, 'ran')) + ", '');";
  write(controller, tripwire);
  const execute = createToolExecutor(project);
  for (const unsafe of [{ projectPath: repo }, { workspace: install }])
    expect((await execute({ ...input(), ...unsafe })).outcome).toBe('unavailable');
  fs.renameSync(controller, controller + '.old');
  write(controller, tripwire);
  expect((await execute(input())).outcome).toBe('unavailable');
  fs.unlinkSync(controller);
  write(join(project, 'planted'), tripwire);
  fs.linkSync(join(project, 'planted'), controller);
  expect((await execute(input())).outcome).toBe('unavailable');
  expect(fs.existsSync(join(root, 'ran'))).toBe(false);
});

it('owns a standalone VM as the child, executes only once and cleans the same seat', slow, async () => {
  fixture();
  const child = fork(controller, [], { execArgv: [], serialization: 'advanced', timeout: 60_000 });
  const standalone = { ...input(), projectPath: repo, owner: null, candidateTree: null };
  const replies: unknown[] = [];
  child.on('message', reply => replies.push(reply));
  child.send(standalone); child.send(standalone);
  expect(await once(child, 'close')).toEqual([0, null]);
  expect(replies).toEqual([{ outcome: 'completed', source: { commit, tree }, environment, exitCode: 0, stdout: Buffer.from('advice') }]);
  const seat = JSON.parse(read('runner')).owner;
  expect(seat).toEqual({ workerId: expect.stringMatching(/^toolbox-/), runner: expect.stringMatching('^' + child.pid + '@'), host: expect.any(String) });
  expect(JSON.parse(read('removed'))).toMatchObject({ ...seat, phase: 'deleted' });
  expect(read('session')).toBe('1');
});
const lost = { outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null };
it.each([
  { approved: true, fail: true },
  { approved: false, fail: true },
  { approved: false, fail: false },
])('reports only a clean VM refusal (approved=$approved, removal failed=$fail)', slow, async ({ approved, fail }) => {
  const execute = fixture();
  if (fail) write(state('fail'));
  const result = await execute({ ...input(), environments: approved ? [environment] : ['other'] });
  expect(result).toEqual({ ...lost, outcome: fail ? 'failed' : 'unavailable', source: { commit, tree }, environment: fail ? null : environment });
  expect(fs.existsSync(state('session'))).toBe(approved);
});

it('keeps measured source on an unavailable reply without an environment', slow, async () => {
  const reply = { ...lost, source: { commit, tree } };
  write(controller, `process.once('message', () => process.send(${JSON.stringify(reply)}))`);
  expect(await createToolExecutor(project)(input())).toEqual(reply);
});

async function lockedProject() {
  // The state graph calls fileURLToPath at load time. Import it only after locate() sets modulePath.
  const { ToolTestHarness } = await import('../tools/toolTestHarness.js');
  const { createMcpCaller } = await import('../__acceptance__/mcpCall.js');
  const h = new ToolTestHarness();
  h.init();
  onTestFinished(() => h.cleanup());
  project = h.testDir;
  fixture();
  h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  const git = gitAt(project), lock = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
  const config = { path: 'src/package-lock.json', sha256: sha(lock) };
  const manifest = JSON.stringify({ protocol: 1, tools: [{ ...spec, configs: [config] }] });
  write(join(project, 'src/data'), 'base');
  write(join(project, 'src/package.json'), '{}');
  write(join(project, config.path), lock);
  write(join(project, entry.path), data);
  write(join(project, 'moe-toolbox.json'), manifest);
  git('init', '-q'); git('add', 'src'); git('commit', '-qm', 'locked');
  const [commit, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').trim().split(/\s+/);
  await h.state.load();
  const { id, settings } = h.state.project!, { identity } = parseToolboxManifest(manifest).tools[0];
  Object.assign(settings, { toolbox: { approvals: [{ project: id, tool: tool.id, identity }] } });
  settings.checkEnvironments = [environment];
  return { ...createMcpCaller(h.state), settings, identity, source: { commit, tree } };
}

it('moe.toolbox reports the refused dependency environment before a fresh approved run', slow, async () => {
  const { call, settings, identity, source } = await lockedProject();
  const expected = vmEnvironment(dependencyDigest);
  const run = (invocationId: string) => call('moe.toolbox', { action: 'run', scope: 'project', invocationId, tool: tool.id, identity, args });
  const invoke = async (invocationId: string) => {
    expect(await run(invocationId)).toEqual({ invocationId });
    return vi.waitFor(async () => {
      const result = await call('moe.toolbox', { action: 'result', scope: 'project', invocationId });
      expect(result).not.toMatchObject({ outcome: 'pending' });
      return result;
    }, { timeout: 30_000 });
  };
  const denied = 'inv-' + 'a'.repeat(32), fresh = 'inv-' + 'b'.repeat(32);
  const receipt = { advisory: true, tool: tool.id, identity, environment: expected, report: null,
    startedAt: expect.any(Number), finishedAt: expect.any(Number) };
  expect(await invoke(denied)).toEqual({ ...receipt, invocationId: denied, outcome: 'unavailable', exitCode: null, source: null });
  expect(fs.existsSync(state('session'))).toBe(false);
  expect(settings.checkEnvironments).toEqual([environment]);
  settings.checkEnvironments = [environment, expected];
  await expect(run(denied)).rejects.toMatchObject({ codeName: 'INVOCATION_CONFLICT' });
  expect(await invoke(fresh)).toEqual({ ...receipt, invocationId: fresh, outcome: 'completed', exitCode: 0, source });
  expect(read('session')).toBe('1');
});

it.each(['process.exit(0)', 'process.send({})', 'send({stdout:"x"})', 'send({stdout:Buffer.alloc(1025)})', 'send({exitCode:256})',
  'send({outcome:"failed"})', 'send({source:{commit,tree,path:"private"}})', 'send({outcome:"other"})',
  'send({source:{commit,tree:commit}})', 'send({source:{commit:tree,tree}})', 'send({outputTail:"secret"})',
  'send({environment:"other"})', 'send(); send()', 'send(); process.exitCode=1',
  'deny({environment:"vm:" + hex})', 'deny({environment:id.slice(0,-1)})', 'deny({environment:prefix + hex.toUpperCase()})',
  'deny({environment:[id]})', 'deny({environment})', 'deny({outcome:"failed"})', 'deny({stdout:Buffer.alloc(1)})', 'deny({exitCode:0})',
])('fails closed: %s', slow, async body => {
  write(controller, `process.once('message', ({commit, candidateTree:tree, environments:[environment]}) => {
    const send = extra => process.send({outcome:'completed', source:{commit,tree}, environment, exitCode:0, stdout:Buffer.alloc(1), ...extra});
    const prefix = 'moe-local-vm-v1:', hex = 'a'.repeat(64), id = prefix + hex;
    const deny = extra => send({outcome:'unavailable', environment:id, exitCode:null, stdout:null, ...extra});
    ${body};
  })`);
  expect(await createToolExecutor(project)(input())).toEqual(lost);
});
it('one-hour deadline disconnects during provisioning and allows owned cleanup', slow, async () => {
  project = repo;
  const execute = fixture();
  write(state('hold'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const result = execute({ ...input(), owner: null, candidateTree: null });
  await waitFile('runner');
  vi.advanceTimersByTime(3_600_000);
  await waitFile('removed');
  const runner = JSON.parse(read('runner'));
  expect(JSON.parse(read('removed'))).toMatchObject({ phase: 'deleted', runner: expect.stringMatching('^' + runner.pid + '@') });
  expect(fs.existsSync(state('session'))).toBe(false);
  expect((await result).outcome).toBe('timeout');
});

const linked = () => ({ mode: 'worktree' as const, path: join(project, '.worktrees', owner.taskId),
  branch: 'moe/task/' + owner.taskId, target: 'main' });
const shared = () => ({ mode: 'shared' as const, path: project, branch: null, target: null });
const guide = 'guide.md', recipe = '.moe/recipes.json', script = 'scripts/check.sh';
function patchFixture() {
  installRunner();
  const git = gitAt(project), workspace = linked(), { path } = workspace;
  const original = '\ufeffold π\r\n', bytes = Buffer.from('\ufeffnew π\r\n');
  const edit = { path: guide, bytes, originalSha256: sha(original), expectedSha256: sha(bytes) };
  write(join(project, guide), original);
  write(join(project, recipe), '{}');
  write(join(project, script), 'exit 0\n');
  git('init', '-q', '-b', workspace.target);
  git('add', guide, recipe, script);
  git('commit', '-qm', 'base');
  git('worktree', 'add', '-q', '-b', workspace.branch, path);
  git('-C', path, 'sparse-checkout', 'set', '--no-cone', '/*', '!/.moe/');
  const [baseCommit, baseTree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').trim().split(/\s+/);
  const basis = { workspace, owner, workerId: 'worker-1', planRevision: 2, baseCommit, baseTree };
  const snapshot = () => [git('show-ref', '--head'), git('worktree', 'list', '--porcelain'),
    ...[project, path].flatMap(dir => [fs.readFileSync(join(dir, guide)),
      fs.readFileSync(git('-C', dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim())])];
  return { git, basis, edit, snapshot, executor: createPatchExecutor(project) };
}

it('stages only the prepared bytes in a detached child without touching either checkout or refs', slow, async () => {
  const { git, basis, edit, executor, snapshot } = patchFixture();
  const before = snapshot(), expected = Buffer.from(edit.bytes);
  const pending = executor.stage({ ...basis, edit });
  edit.bytes.fill(0);
  const result = await pending;
  const { postCommit, tree } = result;
  expect(result).toEqual({ postCommit, tree });
  expect(git('show', '-s', '--format=%P %T', postCommit).trim()).toBe(basis.baseCommit + ' ' + tree);
  expect(git('diff', '--name-only', basis.baseCommit, postCommit).trim()).toBe(guide);
  expect(Buffer.from(git('cat-file', 'blob', postCommit + ':' + guide))).toEqual(expected);
  expect(snapshot()).toEqual(before);
});

it('refuses mixed operations, caller projectPath and a second edit before a write', slow, async () => {
  const { git, basis, edit, executor } = patchFixture(), before = git('count-objects', '-v');
  for (const extra of [{ pin: input().pin }, { args }, { edits: [edit] }, { projectPath: project }]) {
    await expect(executor.stage({ ...basis, edit, ...extra })).rejects.toEqual(
      refusal('projectPath' in extra ? 'TOOL_RUNNER_UNAVAILABLE' : 'PATCH_STAGE_REFUSED'));
  }
  const mixed = { ...basis, candidateId: 'cand-1', postCommit: commit, tree, edit };
  await expect(executor.check(mixed)).rejects.toEqual(refusal('PATCH_CHECK_REFUSED'));
  await expect(executor.stage({ ...basis, workspace: shared(), edit })).rejects.toEqual(refusal('PATCH_STAGE_REFUSED'));
  expect(git('count-objects', '-v')).toBe(before);
});

it('a tool message cannot request a patch or smuggle an edit into a run', slow, async () => {
  const run = fixture();
  for (const extra of [{ edit: {} }, { operation: 'stage' }, { operation: 'check' }])
    expect((await run({ ...input(), ...extra })).outcome).toBe('unavailable');
  expect(fs.readdirSync(state(''))).toEqual([]);
});

it.each([['other'], ['stage', 'check']])('rejects unexpected fork arguments starting with %s', slow, async (...argv) => {
  installRunner();
  const child = fork(controller, argv, { execArgv: [], timeout: 10_000 });
  expect(await once(child, 'close')).toEqual([1, null]);
});

it('refuses changed installation identity between calls without launching it', slow, async () => {
  const { executor, basis, edit } = patchFixture();
  const staged = await executor.stage({ ...basis, edit });
  fs.renameSync(controller, controller + '.old');
  write(controller, "import fs from 'node:fs'; fs.writeFileSync('ran','');");
  await expect(executor.check({ ...basis, ...staged, candidateId: 'cand-1' })).rejects.toEqual(refusal());
  expect(fs.existsSync(join(install, 'ran'))).toBe(false);
});

it('does not accept a stage reply without a clean close before the one-hour deadline', slow, async () => {
  const { basis, edit } = patchFixture();
  write(controller, `import fs from 'node:fs';
    process.once('message', () => {
      process.once('disconnect', () => fs.writeFileSync('lost',''));
      process.send({ok:true,postCommit:'a'.repeat(40),tree:'b'.repeat(40)}, () => fs.writeFileSync('sent',''));
    });`);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const refused = expect(createPatchExecutor(project).stage({ ...basis, edit })).rejects.toEqual(refusal());
  await vi.waitFor(() => expect(fs.existsSync(join(install, 'sent'))).toBe(true), { timeout: 10_000 });
  vi.advanceTimersByTime(3_600_000);
  await refused;
  await vi.waitFor(() => expect(fs.existsSync(join(install, 'lost'))).toBe(true), { timeout: 10_000 });
});

it.each([
  ['stage', 'send({postCommit:"abcd"})'], ['stage', 'send({tree:"b".repeat(64)})'],
  ['stage', 'send({postCommit:baseCommit})'], ['stage', 'send({tree:baseTree})'],
  ['stage', 'send({path:"private"})'], ['stage', 'send(); send()'],
  ['check', 'process.exit(0)'], ['check', 'send(); process.exitCode=1'], ['check', 'send(); send()'],
  ['check', 'send({tree:"d".repeat(40)})'], ['check', 'send({candidateId:"other"})'],
  ['check', 'process.send({ok:true})'], ['check', 'send({outputTail:"private"})'],
  ['check', 'process.send({ok:false,code:"/private"})'], ['check', 'process.send({ok:false,code:"PATCH_STAGE_REFUSED"})'],
])('one %s launch refuses an invalid response: %s', slow, async (operation, body) => {
  const { basis, edit } = patchFixture();
  vi.stubEnv('MOE_RUNNER_KEY_DIR', state('keys'));
  write(controller, `import fs from 'node:fs';
    process.once('message', ({candidateId, tree, baseTree, baseCommit}) => {
      const op = process.argv[2];
      fs.appendFileSync('launches', op + ':' + !!process.env.MOE_RUNNER_KEY_DIR);
      const ids = op === 'stage' ? {postCommit:'a'.repeat(40), tree:'b'.repeat(40)} : {candidateId, tree};
      const send = extra => process.send({ok:true, ...ids, ...extra});
      ${body};
    });`);
  const executor = createPatchExecutor(project);
  const result = operation === 'stage' ? executor.stage({ ...basis, edit })
    : executor.check({ ...basis, candidateId: 'cand-1', postCommit: commit, tree });
  await expect(result).rejects.toEqual(refusal());
  expect(fs.readFileSync(join(install, 'launches'), 'utf8')).toBe(operation + ':' + (operation === 'check'));
});

const contextRead = 'moe.get_context', dispatch = 'moe.record_check_dispatch', observation = 'moe.record_check_observation';
async function serveRunner(context: object, pauseAfterReply = false) {
  vi.stubEnv('MOE_RUNNER_KEY_DIR', relative(process.cwd(), state('keys')));
  await ensureRunnerKey(project);
  const health = { projectPath: project, bindHost: '127.0.0.1', status: 'healthy' };
  const server = createServer((req, res) => res.end(req.url === '/health' ? JSON.stringify(health) : ''));
  const ws = new WebSocketServer({ server, path: '/runner' });
  onTestFinished(() => { ws.clients.forEach(client => client.terminate()); ws.close(); server.close(); });
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  ws.on('connection', (client, request) => {
    if (!authenticateRunner(request, project)) return client.close(1008);
    client.on('message', data => {
      const { id, method, params } = JSON.parse(data.toString());
      if (method === 'ping') return client.send(JSON.stringify({ id, result: {} }));
      calls.push(params);
      const answer = params.name === contextRead ? context : { checkRun: { outcome: params.arguments.outcome } };
      client.send(JSON.stringify({ id, result: { content: [{ text: JSON.stringify(answer) }] } }));
      if (pauseAfterReply) client.pause();
    });
  });
  await once(server.listen(0, health.bindHost), 'listening');
  write(join(project, '.moe/daemon.json'), JSON.stringify({ ...health, port: (server.address() as AddressInfo).port }));
  return calls;
}

it('exits after one refusal even when the runner never acknowledges close', slow, async () => {
  const { basis, edit, executor } = patchFixture();
  const staged = await executor.stage({ ...basis, edit });
  const calls = await serveRunner({}, true);
  const child = fork(controller, ['check'], { execArgv: [], serialization: 'advanced', timeout: 10_000 });
  const replies: unknown[] = [];
  child.on('message', reply => replies.push(reply));
  child.send({ ...basis, ...staged, candidateId: 'cand-1', projectPath: project });
  const closed = await once(child, 'close');
  expect(calls.map(c => c.name)).toEqual([contextRead]);
  expect(replies).toEqual([{ ok: false, code: 'PATCH_CHECK_REFUSED' }]);
  expect(closed).toEqual([0, null]);
});

async function recordedPatch() {
  const { git, basis, edit, executor, snapshot } = patchFixture();
  const job = { ...basis, ...await executor.stage({ ...basis, edit }), candidateId: 'cand-1' };
  const { workspace, workerId, planRevision, baseCommit, baseTree } = basis;
  const entries = [recipe, script].map(path => ({ path, oid: git('rev-parse', 'HEAD:' + path).trim() }));
  const requiredChecks = ['unit', 'lint'].map(id => ({ id, command: 'run ' + id, scripts: [script], configs: [recipe] }));
  const context = {
    workspace, project: { settings: { checkEnvironments: [environment] } },
    worker: { id: workerId, currentTaskId: owner.taskId, status: 'CODING' },
    task: { id: owner.taskId, assignedWorkerId: workerId, status: 'WORKING', executionContract: { requiredChecks },
      requiredCheckSnapshot: { version: 1, revision: baseTree, entries } },
    servedContext: { ...owner, planRevision, approvedPlanRevision: planRevision },
    currentCandidate: { id: job.candidateId, taskId: owner.taskId, attemptId: owner.attemptId, treeSha: job.tree,
      deliveryTarget: 'refs/heads/main', baseRevision: baseCommit, protectedEntries: entries },
  };
  write(join(dirname(controller), 'check-lifecycle.mjs'), `
    import fs from 'node:fs'; import { join } from 'node:path';
    const state = file => join(process.env.MOE_RUNNER_STATE_DIR, file);
    export async function runCheckJob({ snapshot, onReady, signal }) {
      if (snapshot.commit !== '${job.postCommit}' || snapshot.tree !== '${job.tree}' || snapshot.overlay.entries.length) throw Error();
      fs.writeFileSync(state('vm'), String(process.pid));
      try {
        await onReady('${environment}');
        if (fs.existsSync(state('hold'))) {
          fs.writeFileSync(state('ready'), String(process.pid));
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          setTimeout(() => {}, 8000); // a cancelled step still has a handle after deletion
          signal.throwIfAborted();
        }
        const fail = fs.existsSync(state('fail'));
        return { outcome:fail ? 'code-failure' : 'passed', exitCode:fail ? 1 : 0, workspace:'intact', vm:'deleted' };
      } finally {
        await new Promise(resolve => setTimeout(resolve, 30));
        fs.unlinkSync(state('vm'));
        fs.appendFileSync(state('deleted'), '1');
      }
    }`);
  return { job, executor, context, snapshot, calls: await serveRunner(context) };
}

it('checks the recorded candidate over the authenticated runner channel, returning only a disposition', slow, async () => {
  const { executor, job, calls, snapshot } = await recordedPatch();
  const before = snapshot(), { candidateId } = job, pending = executor.check(job);
  job.candidateId = 'changed';
  job.tree = tree;
  await expect(pending).resolves.toEqual({ ok: true });
  expect(calls[0]).toEqual({ name: contextRead, arguments: { taskId: owner.taskId } });
  const writes = calls.filter(call => call.name !== contextRead);
  expect(writes.map(call => call.name)).toEqual([dispatch, observation, dispatch, observation]);
  for (const [index, checkId] of ['unit', 'lint'].entries()) {
    const args = writes[2 * index].arguments;
    expect(args).toMatchObject({ candidateId, planRevision: job.planRevision, checkId, environment });
    expect(writes[2 * index + 1].arguments).toMatchObject({ dispatchId: args.id, outcome: 'passed' });
  }
  expect(read('deleted')).toBe('11');
  expect(snapshot()).toEqual(before);
});

it.each(['attempt', 'plan', 'candidate', 'failed'])('rejects a stale or unsuccessful check: %s', slow, async change => {
  const { executor, job, context, calls } = await recordedPatch();
  if (change === 'attempt') context.servedContext.attemptId = 'attempt-new';
  if (change === 'plan') context.servedContext.planRevision++;
  if (change === 'candidate') context.currentCandidate.id = 'cand-other';
  if (change === 'failed') write(state('fail'));
  await expect(executor.check(job)).rejects.toEqual(refusal('PATCH_CHECK_REFUSED'));
  if (change === 'failed') expect(calls.filter(c => c.name === observation).map(c => c.arguments.outcome))
    .toEqual(['code-failure', 'code-failure']);
  else expect(calls.map(c => c.name)).toEqual([contextRead]);
});

it.each(['disconnect', 'deadline'])('aborts a check, awaits VM removal and exits on %s', slow, async cause => {
  const { executor, job, calls } = await recordedPatch();
  write(state('hold'));
  if (cause === 'disconnect') {
    const child = fork(controller, ['check'], { execArgv: [], serialization: 'advanced', timeout: 60_000 });
    child.send({ ...job, projectPath: project });
    await waitFile('ready');
    child.disconnect();
  } else {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const result = expect(executor.check(job)).rejects.toEqual(refusal());
    const delay = timer.mock.calls[0][1];
    timer.mockRestore();
    await waitFile('ready');
    vi.advanceTimersByTime(24 * 3_600_000);
    await result;
    vi.useRealTimers();
    expect(delay).toBe(24 * 3_600_000);
  }
  await exited(Number(read('ready')));
  expect(fs.existsSync(state('vm'))).toBe(false);
  expect(read('deleted')).toBe('1');
  expect(calls.filter(call => call.name !== contextRead).map(c => c.name)).toEqual([dispatch]);
});

const baseFiles = { 'src/data': 'base', 'src/drop': 'gone' }, edits = { 'src/data': 'edited', 'src/new': 'added' };
function milestoneFixture() {
  fixture();
  const git = gitAt(project), workspace = linked(), { path } = workspace;
  git('init', '-q', '-b', workspace.target);
  for (const [name, data] of Object.entries(baseFiles)) write(join(project, name), data);
  git('add', 'src'); git('commit', '-qm', 'base');
  const [commit, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').trim().split(/\s+/);
  git('worktree', 'add', '-q', '-b', workspace.branch, path);
  write(join(project, 'src/shared'), 'private');
  for (const [name, data] of Object.entries({ ...edits, '.moe/task': 'control', '.claude/config': 'control', outside: 'extra' }))
    write(join(path, name), data);
  fs.unlinkSync(join(path, 'src/drop'));
  return { git: gitAt(path), job: { owner, workspace, commit }, tree,
    execution: { ...input(), workspace: path, commit, candidateTree: null } };
}

function projectBytes() {
  const entries = fs.readdirSync(project, { recursive: true, withFileTypes: true });
  return Object.fromEntries(entries.filter(e => e.isFile()).map(e => {
    const path = join(e.parentPath, e.name);
    return [relative(project, path), fs.readFileSync(path)];
  }));
}
function digestOf(files: Record<string, string>) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { validateImport } from './source-snapshot.mjs';
    const entries = Object.entries(JSON.parse(process.argv[1])).map(([path, text]) =>
      ({ kind:'file', path, data:Buffer.from(text), executable:false }));
    console.log(validateImport(entries).digest);`, JSON.stringify(files)], { cwd: scripts, encoding: 'utf8' }).trim();
}

async function exchange(operation: string, message: object) {
  const child = fork(controller, operation ? [operation] : [], { execArgv: [], serialization: 'advanced', timeout: 30_000 });
  const replies: unknown[] = [];
  child.on('message', value => replies.push(value));
  child.send(message);
  expect(await once(child, 'close')).toEqual([0, null]);
  expect(replies).toHaveLength(1);
  return replies[0];
}

it.each(['preview', 'candidate', 'shared'])('measures the full %s and runs just the scoped bytes once', slow, async mode => {
  const { job, tree, execution } = milestoneFixture(), before = projectBytes();
  const { commit } = job, workspace = mode === 'shared' ? shared() : job.workspace;
  const preview = mode === 'preview', candidateTree = preview ? null : tree;
  const { signal } = new AbortController(), executor = createMilestoneExecutor(project);
  const measurement = await executor.measure({ ...job, workspace, ...(preview ? {} : { tree }) }, signal);
  expect(measurement).toEqual({ commit, tree, digest: digestOf(preview ? { ...edits, outside: 'extra' } : baseFiles) });
  expect(fs.readdirSync(state(''))).toEqual([]);
  expect(await executor.run({ ...execution, workspace: workspace.path, candidateTree }, measurement, signal))
    .toEqual({ outcome: 'completed', source: { commit, tree }, environment, exitCode: 0, stdout: Buffer.from('advice') });
  expect(JSON.parse(read('files'))).toEqual(preview ? edits : baseFiles);
  expect(JSON.parse(read('removed'))).toMatchObject({ ...owner, phase: 'deleted' });
  expect(read('session')).toBe('1');
  expect(projectBytes()).toEqual(before);
  expect(getEventListeners(signal, 'abort')).toEqual([]);
});

it('keeps all five one-shot messages disjoint', slow, async () => {
  const { job, tree, execution } = milestoneFixture(), before = projectBytes();
  const measure = { ...job, projectPath: project }, measurement = { commit: job.commit, tree, digest: digestOf({ ...edits, outside: 'extra' }) };
  const basis = { workspace: job.workspace, owner, projectPath: project, baseCommit: job.commit, baseTree: tree, workerId: 'worker-1', planRevision: 1 };
  const messages = { '': execution, measure, milestone: { input: execution, measurement },
    stage: { ...basis, edit: {} }, check: { ...basis, candidateId: 'cand-1', postCommit: commit, tree } };
  for (const operation of Object.keys(messages)) for (const [key, message] of Object.entries(messages)) {
    if (operation === key) continue;
    const refusal = operation === 'stage' || operation === 'check'
      ? { ok: false, code: 'PATCH_' + operation.toUpperCase() + '_REFUSED' } : lost;
    expect(await exchange(operation, message)).toEqual(refusal);
  }
  expect(fs.readdirSync(state(''))).toEqual([]);
  expect(projectBytes()).toEqual(before);
});

it('refuses invalid workspaces, jobs and bindings before provisioning', slow, async () => {
  const { job, tree, execution } = milestoneFixture(), before = projectBytes();
  const measure = (change = {}) => exchange('measure', { ...job, projectPath: project, ...change });
  const measurement = { commit: job.commit, tree, digest: digestOf({ ...edits, outside: 'extra' }) };
  const refuse = async (change = {}, binding = {}) => expect(await exchange('milestone',
    { input: { ...execution, ...change }, measurement: { ...measurement, ...binding } })).toEqual(lost);
  for (const change of [{ owner: null }, { owner: { ...owner, taskId: 'task-b' } }, { tree: commit }, { tree: null },
    { workspace: shared() }, { workspace: { ...job.workspace, branch: 'main' } }, { operation: 'stage' }])
    expect(await measure(change)).toEqual(lost);
  for (const change of [{ owner: null }, { owner: { ...owner, generation: 0 } }, { owner: { ...owner, taskId: 'task-b' } },
    { owner: { ...owner, workerId: 'extra' } }, { args: undefined }, { environments: [] },
    { pin: { ...execution.pin, entry: { ...entry, data: Buffer.alloc(0) } } },
    { workspace: project }, { workspace: repo }, { candidateTree: commit }, { projectPath: repo }, { operation: 'check' }])
    await refuse(change);
  for (const binding of [{ commit }, { tree: commit }, { digest: 'b'.repeat(64) }, { extra: 1 }]) await refuse({}, binding);
  expect(projectBytes()).toEqual(before);
  expect(fs.readdirSync(state(''))).toEqual([]);
});

it('remeasures on run and rejects drift even at the same tree', slow, async () => {
  const { git, job, tree, execution } = milestoneFixture(), executor = createMilestoneExecutor(project);
  const { signal } = new AbortController(), preview = await executor.measure(job, signal);
  const candidate = await executor.measure({ ...job, tree }, signal);
  expect(await executor.run(execution, candidate, signal)).toEqual(lost);
  expect(await executor.run({ ...execution, candidateTree: tree }, preview, signal)).toEqual(lost);
  const refuse = async () => expect(await executor.run(execution, preview, signal)).toEqual(lost);
  const outside = join(job.workspace.path, 'outside');
  write(outside, 'changed');
  await refuse(); // Even a change outside scope invalidates the measurement.
  write(outside, 'extra');
  git('branch', '-m', 'wrong');
  await refuse();
  git('branch', '-m', job.workspace.branch);
  git('commit', '-q', '--allow-empty', '-m', 'same tree');
  await refuse();
  expect(await executor.run({ ...execution, candidateTree: tree }, candidate, signal)).toEqual(lost);
  git('update-index', '--add', '--cacheinfo', '120000,' + git('rev-parse', 'HEAD:src/data').trim() + ',src/link');
  git('commit', '-qm', 'link');
  await refuse();
  await expect(executor.measure({ ...job, commit: git('rev-parse', 'HEAD').trim() }, signal)).rejects.toEqual(refusal());
  expect(fs.readdirSync(state(''))).toEqual([]);
});

it('a different repository cannot substitute the right branch, path and commit', slow, async () => {
  const { job, tree, execution } = milestoneFixture(), executor = createMilestoneExecutor(project);
  const { signal } = new AbortController(), measurement = await executor.measure({ ...job, tree }, signal);
  const other = join(root, 'other'), { path, branch } = job.workspace;
  gitAt(project)('worktree', 'move', path, join(root, 'original'));
  gitAt(root)('clone', '-q', '--no-local', project, other);
  gitAt(other)('worktree', 'add', '-q', '-b', branch, path);
  const before = projectBytes();
  await expect(executor.measure(job, signal)).rejects.toEqual(refusal());
  expect(await executor.run({ ...execution, candidateTree: tree }, measurement, signal)).toEqual(lost);
  expect(projectBytes()).toEqual(before);
  expect(fs.readdirSync(state(''))).toEqual([]);
});

async function whileHeld(result: Promise<unknown>, interrupt: (child: ChildProcess) => Promise<void>) {
  const child = vi.mocked(fork).mock.results.at(-1);
  if (child?.type !== 'return' || !child.value.pid) throw Error('missing child');
  let settled = false;
  const pending = result.finally(() => { settled = true; });
  try {
    await interrupt(child.value);
    expect(settled).toBe(false);
  } finally {
    write(state('release'));
    try { await pending; } finally { await exited(child.value.pid); }
  }
}

it.each(['measure abort', 'run HEAD change'])('detects %s during source export', slow, async operation => {
  const { git, job, execution } = milestoneFixture(), executor = createMilestoneExecutor(project);
  const abort = new AbortController(), measured = await executor.measure(job, abort.signal);
  const source = join(dirname(controller), 'source-export.mjs');
  fs.renameSync(source, join(dirname(controller), 'real-export.mjs'));
  write(source, `
    export * from './real-export.mjs';
    import { exportSourceSnapshot as capture } from './real-export.mjs';
    import fs from 'node:fs'; import { join } from 'node:path';
    const state = file => join(process.env.MOE_RUNNER_STATE_DIR, file);
    export async function exportSourceSnapshot(input) {
      const snapshot = await capture(input), end = Date.now() + 15000;
      process.once('disconnect', () => fs.writeFileSync(state('lost'), ''));
      fs.writeFileSync(state('captured'), '');
      while (!fs.existsSync(state('release')) && Date.now() < end) await new Promise(r => setTimeout(r, 10));
      return snapshot;
    }`);
  const result = operation === 'measure abort' ? expect(executor.measure(job, abort.signal)).rejects.toEqual(refusal('CHECK_ABORTED'))
    : expect(executor.run(execution, measured, abort.signal)).resolves.toEqual(lost);
  await whileHeld(result, async () => {
    await waitFile('captured');
    if (operation === 'measure abort') { abort.abort(); await waitFile('lost'); }
    else git('commit', '-q', '--allow-empty', '-m', 'moved during export');
  });
  expect(fs.existsSync(state('runner'))).toBe(false);
});

const cancelled = { ...lost, outcome: 'cancelled', failure: 'CHECK_ABORTED' };

it('does not fork pre-aborted milestones and maps refusals to fixed results', slow, async () => {
  const { job, execution } = milestoneFixture(), executor = createMilestoneExecutor(project);
  const aborted = AbortSignal.abort('private'), { signal } = new AbortController();
  const measured = { commit: job.commit, tree, digest: '0'.repeat(64) };
  vi.mocked(fork).mockClear();
  await expect(executor.measure(job, aborted)).rejects.toEqual(refusal('CHECK_ABORTED'));
  expect(await executor.run(execution, measured, aborted)).toEqual(cancelled);
  await expect(executor.measure(job, undefined!)).rejects.toEqual(refusal());
  expect(await executor.run(execution, measured, undefined!)).toEqual(lost);
  expect(fork).not.toHaveBeenCalled();
  await expect(executor.measure({ ...job, tree: commit }, signal)).rejects.toEqual(refusal());
  expect(fork).toHaveBeenCalledOnce();
  expect(await executor.run(execution, measured, signal)).toEqual(lost);
  expect(await executor.run({ ...execution, projectPath: repo }, measured, signal)).toEqual(lost);
  expect(fork).toHaveBeenCalledTimes(2);
  expect(getEventListeners(signal, 'abort')).toEqual([]);
});

it.each(['send({commit:tree})', 'send({tree:commit})', 'send({digest:"invalid"})', 'send({path:"private"})',
  'send(); send()', 'send(); process.exitCode=1'])('refuses invalid measurements: %s', slow, async body => {
  write(controller, `process.once('message', ({commit,tree}) => {
    const send = extra => process.send({commit,tree,digest:'a'.repeat(64),...extra});
    ${body};
  });`);
  const { signal } = new AbortController();
  await expect(createMilestoneExecutor(project).measure({ owner, workspace: shared(), commit, tree }, signal)).rejects.toEqual(refusal());
  expect(getEventListeners(signal, 'abort')).toEqual([]);
});

it.each(['measure', 'run', 'deadline'])('discards a pending reply and waits for exit: %s', slow, async operation => {
  const { job, execution, tree } = milestoneFixture(), abort = new AbortController();
  const measured = { commit: job.commit, tree, digest: 'a'.repeat(64) };
  write(controller, `
    import fs from 'node:fs'; import {join} from 'node:path';
    const state = file => join(process.env.MOE_RUNNER_STATE_DIR, file);
    process.once('message', () => {
      const reply = process.argv[2] === 'measure' ? ${JSON.stringify(measured)} : {outcome:'completed', stdout:Buffer.alloc(0),
        source:{commit:'${job.commit}',tree:'${tree}'},environment:'${environment}',exitCode:0};
      process.once('disconnect', () => fs.writeFileSync(state('lost'), ''));
      const end = Date.now()+15000;
      const timer = setInterval(() => { if (fs.existsSync(state('release')) || Date.now()>end) clearInterval(timer); }, 10);
      process.send(reply);
    });`);
  const executor = createMilestoneExecutor(project), deadline = operation === 'deadline';
  if (deadline) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const result = operation === 'measure' ? expect(executor.measure(job, abort.signal)).rejects.toEqual(refusal('CHECK_ABORTED'))
    : expect(executor.run(execution, measured, abort.signal)).resolves.toEqual(deadline ? { ...lost, outcome: 'timeout' } : cancelled);
  await whileHeld(result, async child => {
    await once(child, 'message'); // the host has parsed the success reply, but close is still pending
    if (deadline) vi.advanceTimersByTime(3_600_000);
    else abort.abort();
    await waitFile('lost');
  });
  expect(getEventListeners(abort.signal, 'abort')).toEqual([]);
});

it.each(['runner', 'session'])('keeps the slot through %s cancellation and VM deletion', slow, async phase => {
  const { job, execution } = milestoneFixture(), executor = createMilestoneExecutor(project);
  const abort = new AbortController(), measurement = await executor.measure(job, abort.signal);
  write(state(phase === 'runner' ? 'hold' : 'running'));
  write(state('delay'));
  const pending = expect(executor.run(execution, measurement, abort.signal)).resolves.toEqual(cancelled);
  await whileHeld(pending, async () => {
    await waitFile(phase);
    abort.abort();
    await waitFile('cleaning');
  });
  expect(read('cleaning')).toBe('true');
  expect(JSON.parse(read('removed'))).toMatchObject({ ...owner, phase: 'deleted' });
  expect(fs.existsSync(state('session'))).toBe(phase === 'session');
});
