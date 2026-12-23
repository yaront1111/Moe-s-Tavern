import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
  fs.mkdirSync(path.dirname(config), { recursive: true });
  put(config, { settings: {} });
  put(toolbox, manifest(command));
  fs.writeFileSync(job, "require('fs').appendFileSync('ran', 'x'); console.log(JSON.stringify(process.argv.slice(2)))");
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ran\nignored\n');
  git('add', '.gitignore', prefix + 'job.cjs', prefix + 'moe-toolbox.json');
  git('commit', '-qm', 'initial');
  return { base, repo, control, config, toolbox, job, env, git, run, logs: path.join(control, 'logs/moe-tools') };
}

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
  put(f.toolbox, manifest({ ...command, run: 'node job.cjs "<source tree>" <dest-2> \'<source tree>\' --to=<dest-2>' }));
  const args = ["a & b | c > d < e ' $USER", 'tree with spaces\\', '', '$(echo hi)', '& echo wrong', '^^', 'a!b'];
  if (!windows) args.push('"hi"\n%HOME%');
  const { lines, log } = output(f.run(['job', ...args], path.dirname(f.config)));
  assert.deepEqual(JSON.parse(lines[0]), [args[0], args[1], args[0], '--to=' + args[1], ...args.slice(2)]);
  assert.equal(read(path.join(f.control, 'ran')), 'x');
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
  assert.equal(fs.existsSync(path.join(f.control, 'ran')), false);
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

test('does not insert arguments inside a shell string or after an escape', t => {
  const f = fixture(t);
  for (const suffix of ['"--flag=<value>"', (windows ? '^' : '\\') + '<value>']) {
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
  assert.match(path.basename(log), /^job\.\d{4}-\d\d-\d\dT.*Z\..+\.log$/);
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
  fs.symlinkSync('one', file);
  const first = source();
  fs.unlinkSync(file);
  fs.symlinkSync('two', file);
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

test('failure to publish a result warns without losing the job exit code', t => {
  const f = fixture(t);
  fs.writeFileSync(f.job, [
    "const fs = require('fs'); const dir = 'logs/moe-tools/';",
    "const log = fs.readdirSync(dir).find(name => name.endsWith('.log'));",
    "fs.mkdirSync(dir + log.slice(0, -4) + '.json'); process.exitCode = 19;",
  ].join('\n'));
  const r = f.run();
  assert.equal(r.status, 19);
  assert.match(r.stderr, /warn.*result/i);
  assert.match(r.stdout, /^failed/);
  assert.equal(fs.readdirSync(f.logs).some(file => file.endsWith('.tmp')), false);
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
  assert.equal(fs.existsSync(path.join(f.repo, 'ran')), false);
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
  stale(path.join(f.logs, 'old.log'));
  stale(path.join(f.base, 'outside'));
  fs.symlinkSync(f.base, path.join(f.logs, 'link'), 'junction');
  const ignore = path.join(f.logs, '.gitignore');
  fs.writeFileSync(ignore, '*\n');
  fs.utimesSync(ignore, old, old);
  const before = fs.statSync(ignore).mtimeMs;
  put(path.join(f.logs, 'recent.json'), {});
  output(f.run());
  assert.equal(fs.existsSync(path.join(f.logs, 'old.log')), false);
  assert.equal(fs.existsSync(path.join(f.logs, 'recent.json')), true);
  assert.equal(fs.statSync(ignore).mtimeMs, before);
  assert.equal(read(path.join(f.base, 'outside')), '{}');
});
