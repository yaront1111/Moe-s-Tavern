import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { authenticateRunner, ensureRunnerKey } from '../server/runnerChannel.js';
import { MoeErrorCode } from '../util/errors.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { createPatchExecutor, createToolExecutor } from './host.js';
import type { ToolExecution } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';

let root: string, install: string, project: string, modulePath: string, controller: string;
vi.mock('node:url', async importOriginal => ({
  ...await importOriginal<typeof import('node:url')>(), fileURLToPath: () => modulePath,
}));
const write = (file: string, data = '') => {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const locate = (layout = 'daemon') => write(modulePath = join(install, layout, 'toolbox/host.js'));
const refusal = (codeName = 'TOOL_RUNNER_UNAVAILABLE') =>
  expect.objectContaining({ name: 'MoeError', code: MoeErrorCode.INVALID_STATE, codeName, context: undefined });
function unsafe() {
  for (const create of [createToolExecutor, createPatchExecutor]) expect(() => create(project)).toThrow(refusal());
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
  environment = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { checkEnvironment } from './check-evidence.mjs'; import { GUEST_RESOURCES } from './guest-bootstrap.mjs';
    const h = '1'.repeat(64);
    console.log(checkEnvironment({ sourceImageSha256:h, providerImageHash:h, supervisorSha256:h, toolchainSha256:h,
      resources:GUEST_RESOURCES, dependencyDigest:null }));`], { cwd: scripts, encoding: 'utf8' }).trim();
}, slow.timeout);
afterAll(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

const data = Buffer.from([0, 255, 128]), entry = { path: 'bin/tool', sha256: createHash('sha256').update(data).digest('hex') };
const [tool] = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [{
  id: 'lint', version: '1', entry, args: ['a b'], arguments: [{ name: 'text', type: 'string' }],
  scope: { read: ['src'], write: [] }, triggers: ['on-demand'], outcomes: ['summary'], environments: ['linux-x64'],
  limits: { maxOutputBytes: 1024, timeoutMs: 1000, maxCpuSeconds: 1 },
}] })).tools;
const args = { text: '" -- $(touch file) ;' }, owner = { taskId: 'task-a', attemptId: 'attempt-b', generation: 3 };
function input(): ToolExecution {
  return { projectPath: project, workspace: repo, owner, commit, candidateTree: tree, args, environments: [environment],
    pin: { tool, projectId: 'p', entry: { ...entry, data }, configs: [] } };
}
const state = (file: string) => join(root, 'ledger', file);
const read = (file: string) => fs.readFileSync(state(file), 'utf8');
function installRunner() {
  fs.mkdirSync(state(''));
  vi.stubEnv('MOE_RUNNER_STATE_DIR', state(''));
  fs.cpSync(scripts, dirname(controller), { recursive: true });
}
function fixture() {
  installRunner();
  const dir = dirname(controller), adapter = join(dir, 'tool-run.mjs');
  fs.renameSync(adapter, join(dir, 'real.mjs'));
  write(adapter, `
    import fs from 'node:fs'; import { join } from 'node:path';
    import { runTool as run } from './real.mjs';
    import { deleteOwned } from './lifecycle.mjs';
    const state = file => join(process.env.MOE_RUNNER_STATE_DIR, file);
    const log = (key, value) => fs.appendFileSync(state(key), JSON.stringify(value));
    const h = '1'.repeat(64);
    export const runTool = input => run(input, {
      async provision({ledger, owner}) {
        const record = await ledger.reserve(owner);
        await ledger.update(record, {phase:'owned', launchTries:1});
        log('runner', {owner, pid:process.pid});
        if (fs.existsSync(state('hold'))) await new Promise(resolve => {
          const timer = setTimeout(resolve, 3000);
          input.signal.addEventListener('abort', () => {clearTimeout(timer); resolve();});
        });
        return {provisioned:true, instance:record.instance, bootstrapReady:true, failures:[], supervisorSha256:h,
          image:{source:{arch:'x64', sha256:h}, provider:{imageHash:h}}};
      },
      toolchain: () => ({sha256:h}), installToolchain() {}, verify: () => 'intact',
      materialize({snapshot}) {
        const get = path => Buffer.from(snapshot.base.entries.find(e => e.path === path).data);
        log('job', {binary:Buffer.isBuffer(input.pin.entry.data), bytes:[...get('tool/bin/tool')], src:String(get('source/src/data')),
          argv:JSON.parse(String(get('request.json'))).argv, flags:process.execArgv, cwd:process.cwd(),
          leaked:Object.keys(process.env).filter(k => /^(NODE|SECRET|GIT_|MOE_RUNNER_KEY_DIR)/i.test(k)), path:process.env.PATH});
      },
      session({onOutput}) {
        log('session', 1);
        onOutput('stdout', Buffer.from('advice'));
        return {outcome:'passed', exitCode:0, signal:null, outputTail:'host secret'};
      },
      async remove(job) {
        const result = await deleteOwned({...job, provider:{keyDir:state('keys'), run() {
          if (fs.existsSync(state('fail'))) throw new Error('host secret');
          throw {code:2, stderr:'instance "' + job.name + '" does not exist'};
        }}});
        log('removed', await job.ledger.read(job.name));
        return result;
      },
    });`);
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
it.each([true, false])('no advisory bytes on failed removal (%s) or unapproved VM', slow, async fail => {
  const execute = fixture();
  if (fail) write(state('fail'));
  const result = await execute({ ...input(), environments: fail ? [environment] : ['other'] });
  expect(result).toEqual({ outcome: fail ? 'failed' : 'unavailable', source: { commit, tree }, environment: null, exitCode: null, stdout: null });
  expect(fs.existsSync(state('session'))).toBe(fail);
});

it.each(['process.exit(0)', 'process.send({})', 'send({stdout:"x"})', 'send({stdout:Buffer.alloc(1025)})', 'send({exitCode:256})',
  'send({outcome:"failed"})', 'send({source:{commit,tree,path:"private"}})', 'send({outcome:"other"})',
  'send({source:{commit,tree:commit}})', 'send({source:{commit:tree,tree}})', 'send({outputTail:"secret"})',
  'send({environment:"other"})', 'send(); send()', 'send(); process.exitCode=1'])('fails closed: %s', slow, async body => {
  write(controller, `process.once('message', ({commit, candidateTree:tree, environments:[environment]}) => {
    const send = extra => process.send({outcome:'completed', source:{commit,tree}, environment, exitCode:0, stdout:Buffer.alloc(1), ...extra});
    ${body};
  })`);
  expect(await createToolExecutor(project)(input())).toEqual({
    outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null,
  });
});
it('one-hour deadline disconnects during provisioning and allows owned cleanup', slow, async () => {
  project = repo;
  const execute = fixture();
  write(state('hold'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const result = execute({ ...input(), owner: null, candidateTree: null });
  const wait = (file: string) => vi.waitFor(() => expect(fs.existsSync(state(file))).toBe(true), { timeout: 30_000 });
  await wait('runner');
  vi.advanceTimersByTime(3_600_000);
  await wait('removed');
  const runner = JSON.parse(read('runner'));
  expect(JSON.parse(read('removed'))).toMatchObject({ phase: 'deleted', runner: expect.stringMatching('^' + runner.pid + '@') });
  expect(fs.existsSync(state('session'))).toBe(false);
  expect((await result).outcome).toBe('timeout');
});

const guide = 'guide.md', recipe = '.moe/recipes.json', script = 'scripts/check.sh';
function patchFixture() {
  installRunner();
  const git = gitAt(project), path = join(project, '.worktrees', owner.taskId);
  const workspace = { mode: 'worktree' as const, path, branch: 'moe/task/' + owner.taskId, target: 'main' };
  const original = '\ufeffold π\r\n', bytes = Buffer.from('\ufeffnew π\r\n');
  const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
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
  const workspace = { mode: 'shared' as const, path: project, branch: null, target: null };
  await expect(executor.stage({ ...basis, workspace, edit })).rejects.toEqual(refusal('PATCH_STAGE_REFUSED'));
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
  const ready = () => vi.waitFor(() => expect(fs.existsSync(state('ready'))).toBe(true), { timeout: 30_000 });
  if (cause === 'disconnect') {
    const child = fork(controller, ['check'], { execArgv: [], serialization: 'advanced', timeout: 60_000 });
    child.send({ ...job, projectPath: project });
    await ready();
    child.disconnect();
  } else {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const result = expect(executor.check(job)).rejects.toEqual(refusal());
    const delay = timer.mock.calls[0][1];
    timer.mockRestore();
    await ready();
    vi.advanceTimersByTime(24 * 3_600_000);
    await result;
    vi.useRealTimers();
    expect(delay).toBe(24 * 3_600_000);
  }
  const pid = Number(read('ready'));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })), { timeout: 5000 });
  expect(fs.existsSync(state('vm'))).toBe(false);
  expect(read('deleted')).toBe('1');
  expect(calls.filter(call => call.name !== contextRead).map(c => c.name)).toEqual([dispatch]);
});
