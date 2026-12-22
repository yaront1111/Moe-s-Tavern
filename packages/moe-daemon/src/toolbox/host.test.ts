import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MoeErrorCode } from '../util/errors.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { createToolExecutor } from './host.js';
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
const unsafe = () => expect(() => createToolExecutor(project)).toThrow(
  expect.objectContaining({ code: MoeErrorCode.INVALID_STATE, codeName: 'TOOL_RUNNER_UNAVAILABLE' }));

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
beforeAll(() => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'user.name=T', '-c', 'user.email=t@x.test', ...args],
    { cwd: repo, encoding: 'utf8', env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } });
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
function fixture() {
  fs.mkdirSync(state(''));
  vi.stubEnv('MOE_RUNNER_STATE_DIR', state(''));
  const dir = dirname(controller), adapter = join(dir, 'tool-run.mjs');
  fs.cpSync(scripts, dir, { recursive: true });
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
          leaked:Object.keys(process.env).filter(k => /^(NODE|SECRET|GIT_)/i.test(k)), path:process.env.PATH});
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
    .stubEnv('NODE_V8_COVERAGE', project).stubEnv('PATH', [project, '.', repo, process.env.PATH].join(delimiter));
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
