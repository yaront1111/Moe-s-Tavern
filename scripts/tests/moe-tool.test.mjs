import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../moe-tool.mjs', import.meta.url));
const windows = process.platform === 'win32';
const read = file => fs.readFileSync(file, 'utf8');
const put = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const command = { id: 'job', purpose: 'Report arguments', run: 'node job.cjs' };
const manifest = entry => ({ protocol: 1, commands: [entry] });

test('the bundle ships the shared command runner', () => {
  const { copies } = JSON.parse(read(new URL('../bundle-manifest.json', import.meta.url)));
  assert.ok(copies.find(c => c.from === 'scripts' && c.into === 'scripts').files.includes('moe-tool.mjs'));
});

function fixture(t, prefix = '') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moe tool-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(base, 'repo');
  const control = path.join(repo, prefix);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MOE_|GIT_)/i.test(key)));
  Object.assign(env, { MOE_PROJECT_PATH: control, GIT_CEILING_DIRECTORIES: base,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig') });
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Moe', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.error?.message ?? r.stderr);
    return r.stdout.trim();
  };
  const run = (args = ['job'], cwd = control) => spawnSync(process.execPath, [cli, ...args],
    { cwd, env, encoding: 'utf8', timeout: 30000 });
  const config = path.join(control, '.moe/project.json');
  const toolbox = path.join(control, 'moe-toolbox.json');
  const job = path.join(control, 'job.cjs');
  const ran = path.join(base, 'ran'); // outside the worktree, where a new file changes the source
  fs.mkdirSync(path.dirname(config), { recursive: true });
  put(config, { settings: {} });
  put(toolbox, manifest(command));
  fs.writeFileSync(job, countRun(ran) + 'console.log(JSON.stringify(process.argv.slice(2)))');
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored\n');
  git('add', '.gitignore', prefix + 'job.cjs', prefix + 'moe-toolbox.json');
  git('commit', '-qm', 'initial');
  return { base, repo, control, config, toolbox, job, ran, env, git, run, logs: path.join(control, 'logs/moe-tools') };
}

const countRun = ran => "const fs = require('fs'); fs.appendFileSync(" + JSON.stringify(ran) + ", 'x'); ";

function output(r, exitCode = 0) {
  assert.equal(r.status, exitCode, r.error?.message ?? r.stderr);
  assert.equal(r.stderr, '');
  const [verdict, ...lines] = r.stdout.trimEnd().split(/\r?\n/);
  assert.match(verdict, new RegExp('^' + (exitCode ? 'failed' : 'passed') + ' .*exit ' + exitCode + '.*\\d+ ms'));
  const log = lines.pop();
  assert.ok(path.isAbsolute(log));
  return { lines, log };
}

for (const [exitCode, lines] of [[0, undefined], [17, 2]]) {
  test('prints the tail of both streams and keeps the whole log: exit ' + exitCode, t => {
    const f = fixture(t);
    put(f.toolbox, manifest({ ...command, lines }));
    fs.writeFileSync(f.job, "for (let i = 1; i <= 60; i++) require('fs').writeSync(1 + i % 2, i + '\\n'); process.exitCode = " + exitCode);
    const result = output(f.run(), exitCode);
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1));
    assert.deepEqual(result.lines, all.slice(-(lines ?? 40)));
    assert.equal(read(result.log), all.join('\n') + '\n');
    const saved = record(result);
    assert.equal(saved.exitCode, exitCode);
    assert.equal(saved.text, result.lines.join('\n'));
    assert.equal(saved.workerId, null);
    assert.equal(saved.taskId, null);
    assert.deepEqual(output(f.run(), exitCode), result); // the saved result, with its exit code
  });
}

test('limits the tail to a MiB and each printed line to 500 characters', t => {
  const f = fixture(t);
  fs.writeFileSync(f.job, "console.log('old'); console.log('x'.repeat(2 ** 20)); console.log('a' + '\\u{1f600}'.repeat(500))");
  const { lines, log } = output(f.run());
  assert.deepEqual(lines, ['x'.repeat(500), 'a' + '\u{1f600}'.repeat(499)]);
  assert.ok(fs.statSync(log).size > 2 ** 20);
});

test('fills named and quoted placeholders once in order, then appends literal arguments', t => {
  const f = fixture(t);
  put(f.toolbox, manifest({ ...command, run: 'node job.cjs "<source tree>" <dest-2> \'<source tree>\' --to=<dest-2> src/<dest-2>.ts "the end"' }));
  const args = ["a & b | c > d < e ' $USER", 'tree with spaces\\', '', '$(echo hi)', '& echo wrong', '^^', 'a!b'];
  if (!windows) args.push('"hi"\n%HOME%');
  const { lines, log } = output(f.run(['job', ...args], path.dirname(f.config)));
  assert.deepEqual(JSON.parse(lines[0]),
    [args[0], args[1], args[0], '--to=' + args[1], 'src/' + args[1] + '.ts', 'the end', ...args.slice(2)]);
  assert.equal(read(f.ran), 'x');
  const saved = record({ log });
  assert.equal(saved.run, JSON.parse(read(f.toolbox)).commands[0].run);
  assert.deepEqual(saved.args, args);
});

test('returns the shell signal as 128 + its number', { skip: windows }, t => {
  const f = fixture(t);
  put(f.toolbox, manifest({ ...command, run: 'kill -TERM $$' }));
  assert.deepEqual(output(f.run(), 143).lines, []);
});

function refused(f, args, reason, cwd) {
  const r = f.run(args, cwd);
  assert.equal(r.status, 64, r.error?.message ?? r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, reason);
  assert.equal(r.stderr.trim().split(/\r?\n/).length, 1);
  assert.equal(fs.existsSync(f.ran), false);
  assert.equal(fs.existsSync(f.logs), false);
}

test('rejects invalid calls before creating a log or running the job', t => {
  const f = fixture(t);
  for (const [entry, args, reason] of [
    [command, [], /usage/i],
    [command, ['other'], /unknown/i],
    [{ ...command, run: 'node job.cjs <first> <next>' }, ['job', 'one'], /missing.*next/i],
    [{ ...command, run: 'node job.cjs\n' }, ['job'], /run/],
    [{ ...command, lines: 0 }, ['job'], /lines/],
    [{ ...command, lines: null }, ['job'], /lines/],
    [{ ...command, lines: 1001 }, ['job'], /lines/],
    [{ ...command, id: '../job' }, ['../job'], /id/],
  ]) {
    put(f.toolbox, manifest(entry));
    refused(f, args, reason);
  }
  fs.writeFileSync(f.toolbox, '{broken');
  refused(f, ['job'], /moe-toolbox.json/);
  put(f.toolbox, { ...manifest(command), protocol: 2 });
  refused(f, ['job'], /protocol/);
  put(f.toolbox, manifest(command));
  f.env.MOE_TOOL_WAIT_SECONDS = 'soon';
  refused(f, ['job'], /MOE_TOOL_WAIT_SECONDS/);
  delete f.env.MOE_TOOL_WAIT_SECONDS;
  put(f.config, { settings: { toolbox: { disabled: ['job'] } } });
  refused(f, ['job'], /disabled/i);
});

test('requires a control checkout and a Git work tree with a commit', t => {
  const f = fixture(t);
  const empty = path.join(f.base, 'empty');
  fs.mkdirSync(empty);
  refused(f, ['job'], /git/i, empty);
  f.git('init', '-q', empty);
  refused(f, ['job'], /commit|HEAD/i, empty);
  delete f.env.MOE_PROJECT_PATH;
  refused(f, ['job'], /MOE_PROJECT_PATH/);
});

test('rejects arguments cmd.exe cannot safely quote', { skip: !windows }, t => {
  const f = fixture(t);
  for (const arg of ['"', '%PATH%', '\n', '\r']) refused(f, ['job', arg], /cmd.exe/);
});

test('does not insert arguments where the shell or the program would misread the quotes', t => {
  const f = fixture(t);
  const beside = windows ? ['^<value>', '"my dir/"<value>', '<value>" x"', '<value><value>'] : [];
  for (const suffix of ['"--flag=<value>"', 'src\\<value>', ...beside]) {
    put(f.toolbox, manifest({ ...command, run: 'node job.cjs ' + suffix }));
    refused(f, ['job', '& echo wrong'], /quote/i);
  }
});

function record({ log }) {
  return JSON.parse(read(log.replace(/\.log$/, '.json')));
}

test('a nested project shares results across checkouts and ignores mtimes without refreshing the index', t => {
  const f = fixture(t, 'project/');
  const work = path.join(f.base, 'work');
  f.git('worktree', 'add', '-q', '--detach', work);
  f.env.MOE_WORKER_ID = 'worker-test';
  fs.mkdirSync(path.join(f.control, '.moe/workers'));
  put(path.join(f.control, '.moe/workers/worker-test.json'), { currentTaskId: 'task-example' });
  const status = () => [f.repo, work].map(dir => f.git('-C', dir, 'status', '--porcelain', '-uall'));
  const index = () => fs.readFileSync(path.join(f.repo, '.git/index'));
  const before = { status: status(), index: index() };
  const start = Date.now();
  const { log } = output(f.run(['job', 'arg'], f.repo));
  const first = record({ log });
  assert.equal(path.dirname(log), f.logs);
  assert.match(path.basename(log), /^job\.[a-f0-9]{64}\.1\.log$/);
  assert.match(first.source, /^[a-f0-9]{64}$/);
  assert.ok(Date.parse(first.startedAt) >= start && Date.parse(first.startedAt) <= Date.now());
  assert.ok(Number.isInteger(first.durationMs) && first.durationMs >= 0);
  assert.deepEqual(first, {
    id: 'job', run: command.run, args: ['arg'], platform: process.platform, source: first.source,
    commit: f.git('rev-parse', 'HEAD'), localChanges: false, exitCode: 0, startedAt: first.startedAt,
    durationMs: first.durationMs, workerId: 'worker-test', taskId: 'task-example', text: '["arg"]', log,
  });
  const second = record(output(f.run(['job'], work)));
  assert.equal(path.dirname(second.log), f.logs);
  assert.equal(second.source, first.source);
  assert.equal(second.taskId, first.taskId);
  fs.utimesSync(f.job, 1, 1);
  const touched = record(output(f.run(['job', 'arg'], f.repo)));
  assert.deepEqual([touched.source, touched.localChanges, index()], [first.source, first.localChanges, before.index]);
  assert.deepEqual(status(), before.status);
  assert.equal(read(path.join(f.logs, '.gitignore')).trim(), '*');
  assert.equal(fs.readdirSync(f.logs).length, 7);
  const file = 'new file';
  for (const root of [work, f.repo]) fs.writeFileSync(path.join(root, file), 'new');
  f.git('add', file);
  const staged = record(output(f.run()));
  assert.equal(staged.localChanges, true);
  assert.notEqual(staged.source, first.source);
  assert.equal(record(output(f.run(['job'], work))).source, staged.source);
  put(path.join(work, 'project/moe-toolbox.json'), manifest({ ...command, run: 'node job.cjs local' }));
  assert.equal(record(output(f.run(['job'], work))).text, '["local"]');
});

test('detects a same-size edit with the same timestamp as the Git index', t => {
  const f = fixture(t);
  const file = path.join(f.repo, 'input');
  const write = value => { put(file, value); fs.utimesSync(file, 1, 1); };
  f.git('config', 'core.trustctime', 'false');
  write('one');
  f.git('add', 'input');
  f.git('commit', '-qm', 'input');
  fs.utimesSync(path.join(f.repo, '.git/index'), 1, 1);
  const before = record(output(f.run()));
  write('two');
  const after = record(output(f.run()));
  assert.equal(after.localChanges, true);
  assert.notEqual(after.source, before.source);
});

test('fingerprints worktree bytes before the job; ignores Moe and Git-ignored files', t => {
  const f = fixture(t);
  const source = () => record(output(f.run())).source;
  const original = source();
  fs.writeFileSync(path.join(f.repo, 'ignored'), 'ignored');
  put(f.config, { settings: { toolbox: { disabled: [] } } });
  assert.equal(source(), original);
  fs.appendFileSync(f.job, "; require('fs').writeFileSync('created', 'during job')");
  const changed = source();
  assert.notEqual(changed, original);
  const created = source();
  assert.notEqual(created, changed);
  fs.writeFileSync(path.join(f.repo, 'created'), 'other content');
  assert.notEqual(source(), created);
  fs.unlinkSync(path.join(f.repo, '.gitignore'));
  assert.notEqual(source(), created);
});

test('fingerprints link targets and executable bits', { skip: windows }, t => {
  const f = fixture(t);
  const file = path.join(f.repo, 'file');
  const source = () => record(output(f.run())).source;
  // Linux allows targets that are not valid UTF-8; these two decode to the same text.
  const [one, two] = process.platform === 'linux' ? [Buffer.from([0xfe]), Buffer.from([0xff])] : ['one', 'two'];
  fs.symlinkSync(one, file);
  const first = source();
  fs.unlinkSync(file);
  fs.symlinkSync(two, file);
  assert.notEqual(source(), first);
  fs.unlinkSync(file);
  fs.writeFileSync(file, 'same');
  fs.chmodSync(file, 0o644);
  const plain = source();
  const mode = fs.statSync(file).mode;
  fs.chmodSync(file, 0o755);
  if (fs.statSync(file).mode !== mode) assert.notEqual(source(), plain);
});

test('saved text keeps the last whole lines fitting in 4096 UTF-8 bytes', t => {
  const f = fixture(t);
  fs.writeFileSync(f.job, "for (let i=0; i<8; i++) console.log(i + '\\u00e9'.repeat(499))");
  const result = output(f.run());
  assert.equal(result.lines.length, 8);
  assert.equal(record(result).text, result.lines.slice(-4).join('\n'));
});

// In a job: the path of its run without the suffix, and a wait that ends in any case.
const ownRun = "const run = 'logs/moe-tools/' + fs.readdirSync('logs/moe-tools').find(name => name.endsWith('.job')).slice(0, -4); ";
const until = "const until = ok => { const end = Date.now() + 20000; const timer = setInterval(() => { "
  + "const done = ok(); if (done || Date.now() > end) { clearInterval(timer); console.log(done); } }, 50); }; ";

test('a job that cannot save its result is reported at once, with the reason in the log', t => {
  const f = fixture(t);
  fs.writeFileSync(f.job, countRun(f.ran) + ownRun + "fs.mkdirSync(run + '.json.tmp')");
  const r = f.run();
  assert.equal(r.status, 64);
  assert.equal(r.stdout, '');
  const [, log] = r.stderr.match(/^moe-tool: .*without a result.*: (.+\.log)\r?\n$/);
  assert.match(read(log), /moe-tool: .*json\.tmp/);
  assert.equal(read(f.ran), 'x');
});

test('a call from another worktree prints the saved result, who made it and when', t => {
  const f = fixture(t);
  const work = path.join(f.base, 'work');
  f.git('worktree', 'add', '-q', '--detach', work);
  for (const root of [f.repo, work]) fs.writeFileSync(path.join(root, 'new'), 'same');
  f.git('-C', work, 'add', 'new');
  f.env.MOE_WORKER_ID = 'worker-one';
  const first = output(f.run());
  f.env.MOE_WORKER_ID = 'worker-two';
  const second = f.run(['job'], work);
  assert.deepEqual(output(second), first);
  assert.match(second.stdout, new RegExp('^passed .*saved.* worker-one .*' + record(first).startedAt + '.*--fresh'));
  fs.unlinkSync(first.log); // the cleanup can take the log first
  assert.deepEqual(output(f.run()), first);
  assert.equal(read(f.ran), 'x');
});

// Each row is one call after one change, and says whether the job runs.
function calls(f, rows) {
  let expected = 0;
  for (const [change, apply, runs, args] of rows) {
    apply();
    output(f.run(args));
    assert.equal(read(f.ran).length, expected += runs, change);
  }
}
const nothing = () => {};
const writer = f => (file, text) => {
  fs.mkdirSync(path.dirname(path.join(f.repo, file)), { recursive: true });
  fs.writeFileSync(path.join(f.repo, file), text);
};

test('runs again for another source, other arguments, another run text and --fresh only', t => {
  const f = fixture(t);
  const write = writer(f);
  f.git('rm', '-q', '--cached', 'moe-toolbox.json'); // so that a run text can change alone
  write('.gitignore', 'ignored\nmoe-toolbox.json\n');
  write('file', 'a');
  f.git('add', '.gitignore', 'file');
  f.git('commit', '-qm', 'file');
  calls(f, [
    ['the first call', nothing, 1],
    ['a tracked file', () => write('file', 'b'), 1],
    ['a commit that leaves a clean tree', () => f.git('commit', '-qam', 'change'), 1],
    ['a new file', () => write('new', 'a'), 1],
    ['an ignored file', () => write('ignored', 'a'), 0],
    ['a board file', () => write('.moe/tasks/task-1.json', 'a'), 0],
    ['the results, before their .gitignore is written', () => write('logs/moe-tools/.gitignore', ''), 0],
    ['other arguments', nothing, 1, ['job', 'arg']],
    ['--fresh', nothing, 1, ['--fresh', 'job']],
    ['another run text', () => put(f.toolbox, manifest({ ...command, run: 'node  job.cjs' })), 1],
  ]);
});

test('fingerprints repositories inside the worktree, and a file and a folder that swap places', t => {
  const f = fixture(t);
  const write = writer(f);
  const remove = file => fs.rmSync(path.join(f.repo, file), { recursive: true });
  f.git('init', '-q', 'sub');
  for (const file of ['sub/file', 'folder/file', 'file']) write(file, 'a');
  f.git('-C', 'sub', 'add', 'file');
  f.git('-C', 'sub', 'commit', '-qm', 'sub');
  f.git('add', 'sub', 'folder', 'file');
  f.git('commit', '-qm', 'more');
  calls(f, [
    ['the first call', nothing, 1],
    ['a new file in a submodule', () => write('sub/new', 'a'), 1],
    ['the same', nothing, 0],
    ['that file again', () => write('sub/new', 'b'), 1],
    ['a tracked file in a submodule', () => write('sub/file', 'b'), 1],
    ['the same', nothing, 0],
    ['that file again', () => write('sub/file', 'c'), 1],
    ['a repository without a commit', () => { f.git('init', '-q', 'nested'); write('nested/file', 'a'); }, 1],
    ['the same', nothing, 0],
    ['a change there', () => write('nested/file', 'b'), 1],
    ['a file in place of a folder', () => { remove('folder'); write('folder', 'a'); }, 1],
    ['the same', nothing, 0],
    ['a folder in place of a file', () => { remove('file'); write('file/new', 'a'); }, 1],
    ['the same', nothing, 0],
    ['a top-level file named HEAD', () => write('HEAD', 'a'), 1],
  ]);
});

test('a commit or a staged file during a call does not hide a change', { skip: windows }, t => {
  const f = fixture(t);
  const write = writer(f);
  // From now on another Git command runs just before the given one.
  const before = (name, other) => {
    fs.writeFileSync(path.join(f.base, 'git'), '#!/bin/sh\nPATH=$REAL_PATH\ncase " $* " in *" ' + name + ' "*) (unset GIT_INDEX_FILE; '
      + 'git -c user.name=Moe -c user.email=test@example.invalid ' + other + ') >/dev/null;; esac\nexec git "$@"\n', { mode: 0o755 });
  };
  calls(f, [
    ['the first call', nothing, 1],
    ['a new file, staged before Git lists new files', () => {
      f.env.REAL_PATH = f.env.PATH;
      f.env.PATH = f.base + ':' + f.env.PATH;
      write('new', 'a');
      before('ls-files', 'add new');
    }, 1],
    ['a change, committed before Git lists changes', () => { write('new', 'b'); before('diff', 'commit -qam change'); }, 1],
  ]);
});

test('refuses a file name that is not valid UTF-8', { skip: process.platform !== 'linux' }, t => {
  const f = fixture(t);
  f.git('init', '-q', 'nested');
  for (const dir of ['/', '/nested/']) {
    const file = Buffer.concat([Buffer.from(f.repo + dir + 'name'), Buffer.from([0xff])]);
    fs.writeFileSync(file, '');
    refused(f, ['job'], new RegExp('UTF-8: .*' + dir + 'name\ufffd'));
    fs.unlinkSync(file);
  }
});

test('calls at the same time start the job once', async t => {
  const f = fixture(t);
  const call = () => new Promise(resolve => {
    execFile(process.execPath, [cli, 'job'], { cwd: f.control, env: f.env, timeout: 30000 },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr, error }));
  });
  const [first, ...others] = (await Promise.all([call(), call(), call(), call()])).map(r => output(r));
  for (const other of others) assert.deepEqual(other, first);
  assert.equal(read(f.ran), 'x');
});

test('a job outlives the call that started it, and the next call prints its result', t => {
  const f = fixture(t);
  // A changed repository inside the worktree must keep its source, or the next call cannot find the job.
  f.git('init', '-q', 'nested');
  fs.writeFileSync(path.join(f.repo, 'nested/file'), 'a');
  const release = path.join(f.base, 'release');
  fs.writeFileSync(f.job, countRun(f.ran) + until + 'until(() => fs.existsSync(' + JSON.stringify(release) + '))');
  // The second round starts while a saved result is there.
  for (const [args, ran] of [[['job'], 'x'], [['--fresh', 'job'], 'xx']]) {
    f.env.MOE_TOOL_WAIT_SECONDS = '1';
    const r = f.run(args); // returns only when nothing holds its output pipes
    assert.equal(r.status, 75, r.stderr);
    assert.match(r.stdout, /^still running since \d{4}-.*Z.*without --fresh/);
    delete f.env.MOE_TOOL_WAIT_SECONDS;
    fs.writeFileSync(release, '');
    const { lines, log } = output(f.run());
    assert.deepEqual(lines, ['true']);
    assert.equal(log, r.stdout.trimEnd().split(/\r?\n/).at(-1));
    assert.equal(read(f.ran), ran);
    fs.unlinkSync(release);
  }
});

test('starts a job again only when its process is gone', t => {
  const f = fixture(t);
  const run = output(f.run()).log.slice(0, -4);
  const seen = seconds => { const at = new Date(Date.now() - seconds * 1000); fs.utimesSync(run + '.job', at, at); };
  fs.unlinkSync(run + '.json');
  seen(30);
  f.env.MOE_TOOL_WAIT_SECONDS = '0';
  const waiting = f.run();
  assert.equal(waiting.status, 75);
  assert.equal(waiting.stdout.trimEnd().split(/\r?\n/).at(-1), run + '.log');
  seen(61);
  f.env.MOE_TOOL_WAIT_SECONDS = '20'; // too short for a later limit to pass
  output(f.run());
  assert.equal(read(f.ran), 'xx');
});

test('a running job shows that its process is there', t => {
  const f = fixture(t);
  fs.writeFileSync(f.job, countRun(f.ran) + ownRun + until
    + "fs.utimesSync(run + '.job', 1, 1); until(() => fs.statSync(run + '.job').mtimeMs > Date.now() - 60000)");
  assert.deepEqual(output(f.run()).lines, ['true']);
});

test('does not reuse a result when a file changed during the run', t => {
  const f = fixture(t);
  fs.appendFileSync(f.job, "; fs.appendFileSync('.gitignore', '#')");
  const r = f.run();
  assert.equal(record(output(r)).sourceChanged, true);
  assert.match(r.stdout, /^passed .*changed/);
  f.git('checkout', '-q', '.gitignore');
  output(f.run());
  assert.equal(read(f.ran), 'xx');
});

test('refuses linked log directories before purge or execution', t => {
  const f = fixture(t);
  const outside = path.join(f.base, 'outside');
  fs.mkdirSync(outside);
  put(path.join(outside, 'keep'), {});
  fs.utimesSync(path.join(outside, 'keep'), 1, 1);
  fs.mkdirSync(path.dirname(f.logs));
  fs.symlinkSync(outside, f.logs, 'junction');
  assert.equal(f.run().status, 64);
  assert.deepEqual(fs.readdirSync(outside), ['keep']);
  assert.equal(fs.existsSync(f.ran), false);
});

test('an old log held open on Windows does not block a new job', { skip: !windows }, t => {
  const f = fixture(t);
  const { log } = output(f.run());
  fs.utimesSync(log, 1, 1);
  const fd = fs.openSync(log, 0x10000000); // libuv UV_FS_O_EXLOCK: no sharing
  try { assert.deepEqual(output(f.run(['job', 'next'])).lines, ['["next"]']); }
  finally { fs.closeSync(fd); }
});

test('purges only old files directly in the results directory', t => {
  const f = fixture(t);
  fs.mkdirSync(f.logs, { recursive: true });
  const old = new Date(Date.now() - 31 * 86400000);
  const stale = file => { put(file, {}); fs.utimesSync(file, old, old); };
  for (const name of ['old.log', 'old.job']) stale(path.join(f.logs, name));
  stale(path.join(f.base, 'outside'));
  fs.symlinkSync(f.base, path.join(f.logs, 'link'), 'junction');
  const ignore = path.join(f.logs, '.gitignore');
  fs.writeFileSync(ignore, '*\n');
  fs.utimesSync(ignore, old, old);
  const before = fs.statSync(ignore).mtimeMs;
  put(path.join(f.logs, 'recent.json'), {});
  output(f.run());
  assert.equal(fs.readdirSync(f.logs).some(name => name.startsWith('old.')), false);
  assert.equal(fs.existsSync(path.join(f.logs, 'recent.json')), true);
  assert.equal(fs.statSync(ignore).mtimeMs, before);
  assert.equal(read(path.join(f.base, 'outside')), '{}');
});
