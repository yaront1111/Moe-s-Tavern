import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../moe-agent-scratch.mjs', import.meta.url));
const win = process.platform === 'win32';
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|MOE_|PSMODULEPATH$)/i.test(k)));
Object.assign(clean, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-scratch-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const repo = path.join(root, "project [1] é 'with spaces'");
  fs.mkdirSync(repo);
  const run = (exe, args, env = clean) => spawnSync(exe, args, { cwd: repo, env, encoding: 'utf8', timeout: 30000 });
  const git = (...args) => {
    const r = run('git', args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git('init', '-q');
  const create = (seat, env) => run(process.execPath, [helper, repo, seat], env);
  return { root, repo, git, create, run };
}

test('private scratch is local to the project, ignored by Git, and distinct on concurrent launches', t => {
  const { repo, create, git, run } = fixture(t);
  const folders = ['worker-first', 'worker-first', 'qa-second'].map(id => {
    const r = create(id);
    assert.equal(r.status, 0, r.stderr);
    const dir = r.stdout.trim();
    assert.equal(path.dirname(dir), path.join(fs.realpathSync.native(repo), '.scratch', id));
    assert.match(path.basename(dir), /^tmp-[a-zA-Z0-9]{6}$/);
    fs.writeFileSync(path.join(dir, 'candidate.tar'), 'mock evidence');
    if (win) {
      const acl = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Acl -LiteralPath $env:TEST_AGENT_DIR).AreAccessRulesProtected'], { ...clean, TEST_AGENT_DIR: dir });
      assert.equal(acl.stdout.trim(), 'True', acl.stderr);
    } else assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    return dir;
  });
  assert.equal(new Set(folders).size, 3);
  assert.equal(git('status', '--short', '--untracked-files=all'), '');
});

test('Git Bash can protect a private scratch folder with uppercase SYSTEMROOT', { skip: !win }, t => {
  const { create } = fixture(t);
  const env = Object.fromEntries(Object.entries(clean).filter(([k]) => k.toUpperCase() !== 'SYSTEMROOT'));
  const r = create('worker-gitbash', { ...env, SYSTEMROOT: process.env.SystemRoot });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(r.stdout.trim()).isDirectory());
});

test('unrepresentable Git discovery boundaries fail before creating scratch', t => {
  const { root, run } = fixture(t);
  const ambiguous = path.join(root, 'nested' + path.delimiter + 'project');
  fs.mkdirSync(ambiguous);
  const r = run(process.execPath, [helper, ambiguous, 'qa-seat']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /MOE_AGENT_SCRATCH_FAILED \(git-ceiling\)/);
  assert.equal(fs.existsSync(path.join(ambiguous, '.scratch')), false);
});

test('an existing project scratch rule and peer notes are preserved', t => {
  const { repo, create, git } = fixture(t);
  const seat = path.join(repo, '.scratch', 'worker-one');
  fs.mkdirSync(seat, { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), '/.scratch/\n');
  fs.writeFileSync(path.join(seat, 'notes.md'), 'keep');
  assert.equal(create('worker-one').status, 0);
  assert.equal(fs.readFileSync(path.join(seat, 'notes.md'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(repo, '.scratch', '.gitignore')), false);
  assert.equal(git('status', '--short', '--untracked-files=all').trim(), '?? .gitignore');
});

test('invalid identities, conflicting ignore rules and redirected directories refuse before writing there', t => {
  const { root, repo, create } = fixture(t);
  const scratch = path.join(repo, '.scratch'), outside = path.join(root, 'peer');
  for (const id of ['..', '../escape', 'aux', 'qa/other', 'worker\\outside', 'worker\nnext']) {
    const r = create(id);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MOE_AGENT_SCRATCH_FAILED/);
    assert.equal(r.stdout, '');
  }
  fs.mkdirSync(outside);
  assert.equal(fs.existsSync(scratch), false);
  fs.symlinkSync(outside, scratch, win ? 'junction' : 'dir');
  assert.equal(create('worker-risk').status, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(scratch);
  fs.mkdirSync(scratch);
  fs.symlinkSync(outside, path.join(scratch, 'worker-risk'), win ? 'junction' : 'dir');
  assert.equal(create('worker-risk').status, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.writeFileSync(path.join(scratch, '.gitignore'), 'notes.txt\n');
  const r = create('worker-other');
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(path.join(scratch, '.gitignore'), 'utf8'), 'notes.txt\n');
  assert.doesNotMatch(r.stderr, /project \[1\]/);
});

// A project with one commit, its seats' temp folders and what sessions leave in them.
function leftovers(t) {
  const { root, repo, git, create, run } = fixture(t);
  const write = (file, text = 'mock') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const source = dir => {
    for (const name of ['README.md', 'docs/guide é.md', 'src/main.rs', 'tools/run.sh']) write(path.join(dir, name), name + '\n');
  };
  const cache = dir => {
    write(path.join(dir, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# By a build tool.\n');
    write(path.join(dir, 'debug', 'app.bin'));
  };
  const workers = path.join(repo, '.moe', 'workers');
  const seat = (id, status) => {
    if (status) write(path.join(workers, id + '.json'), JSON.stringify({ id, status }));
    const r = create(id);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const prune = (id, keep = '0', hours = 0) => {
    const later = `data:text/javascript,const now=Date.now;Date.now=()=>now()+${hours * 3600000}`;
    const r = run(process.execPath, ['--import', later, helper, '--prune', repo, id], { ...clean, MOE_SCRATCH_KEEP_MIN: keep });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    return r.stdout;
  };
  source(repo);
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@test.invalid', 'commit', '-qm', 'seed');
  return { root, repo, run, workers, write, source, cache, seat, prune };
}

const list = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory()
  ? list(path.join(dir, e.name)).map(name => e.name + '/' + name) : [e.name]).sort();

test('between two CLI runs a seat loses only what a build tool or Git can make again', t => {
  const { root, write, source, cache, seat, prune } = leftovers(t);
  const temp = seat('worker-one', 'IDLE'), at = name => path.join(temp, name);
  const peer = path.join(root, 'peer', 'notes.md');
  write(peer);
  cache(at('build/target'));
  fs.symlinkSync(path.dirname(peer), at('build/target/link'), win ? 'junction' : 'dir');
  write(at('web/node_modules/pkg/index.js'));
  for (const name of ['tree', 'clone']) { source(at(name)); cache(at(name + '/target')); }
  const kept = ['CACHEDIR.TAG', 'build/notes.md', 'logs/CACHEDIR.TAG', 'logs/run.log', 'clone/.git/HEAD',
    'tree/src/main.rs', 'tree/src/new.rs', 'web/package.json'];
  for (const name of kept) write(at(name));
  // Git takes a folder without its refs, which can be empty, for no repository.
  fs.mkdirSync(at('tree/docs/inner/.git/refs'), { recursive: true });
  // The seat's own folder stays whatever a tool wrote at its top.
  cache(temp);
  fs.rmSync(at('debug'), { recursive: true });
  assert.match(prune('worker-one'), /^\[OK\] Moe agent temp: freed \d+ MB of build caches and source copies\.\n$/);
  assert.deepEqual(list(temp), [...kept, ...['README.md', 'docs/guide é.md', 'src/main.rs', 'tools/run.sh']
    .map(name => 'clone/' + name)].sort());
  assert.ok(fs.existsSync(at('tree/docs/inner/.git/refs')));
  for (const name of ['build/target', 'web/node_modules', 'tree/tools']) assert.equal(fs.existsSync(at(name)), false, name);
  assert.equal(fs.readFileSync(peer, 'utf8'), 'mock');
  assert.equal(prune('worker-one'), '');
});

test('once an hour, seats that the daemon no longer lists are pruned, listed ones are not', t => {
  const { repo, workers, write, cache, seat, prune } = leftovers(t);
  const temps = { own: seat('worker-one', 'IDLE'), listed: seat('qa-listed', 'CODING'), broken: seat('qa-broken'),
    dead: seat('qa-dead', 'DEAD'), gone: seat('qa-gone') };
  write(path.join(workers, 'qa-broken.json'), '{');
  const own = path.join(repo, '.scratch', 'qa-gone', 'by-hand', 'target');
  for (const dir of [...Object.values(temps).map(temp => path.join(temp, 'target')), own]) cache(dir);
  const left = () => Object.keys(temps).filter(name => fs.existsSync(path.join(temps[name], 'target')));
  const hourLater = () => fs.utimesSync(path.join(repo, '.scratch', '.pruned'), 1, 1);
  fs.renameSync(workers, workers + '-away');
  prune('worker-one');
  assert.deepEqual(left(), ['listed', 'broken', 'dead', 'gone'], 'nothing says who has ended');
  hourLater();
  prune('worker-one');
  fs.renameSync(workers + '-away', workers);
  prune('worker-one');
  assert.deepEqual(left(), ['listed', 'broken', 'dead', 'gone'], 'another launcher looked less than an hour ago');
  hourLater();
  prune('worker-one');
  assert.deepEqual(left(), ['listed', 'broken']);
  assert.ok(fs.existsSync(own), 'only the temp folders that the launcher makes');
});

test('what changed in the last 6 hours stays, as a shared command can outlive its session', t => {
  const { source, cache, seat, prune } = leftovers(t);
  const temp = seat('worker-one', 'IDLE');
  cache(path.join(temp, 'target'));
  source(path.join(temp, 'tree'));
  const before = list(temp);
  for (const [keep, hours] of [['', 0], ['', 5], ['soon', 5], ['-1', 5], ['600', 9]]) {
    assert.equal(prune('worker-one', keep, hours), '');
    assert.deepEqual(list(temp), before);
  }
  prune('worker-one', '', 7);
  assert.deepEqual(list(temp), []);
});

test('a pass stops after a minute, and the next one goes on', t => {
  const { repo, source, cache, seat, run } = leftovers(t);
  const temp = seat('worker-one', 'IDLE'), copies = ['a', 'b', 'c'];
  for (const name of copies) { source(path.join(temp, name)); cache(path.join(temp, name, 'target')); }
  source(path.join(temp, 'b', 'inner'));
  // The clock moves on 40 seconds with each source copy that the helper has hashed.
  const slow = 'data:text/javascript,' + encodeURIComponent(`import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawnSync } = cp, now = Date.now; let late = 0;
Date.now = () => now() + late;
cp.spawnSync = (command, args, options) => { if (args.includes('hash-object')) late += 40000; return spawnSync(command, args, options); };
syncBuiltinESMExports();`);
  const left = () => {
    const r = run(process.execPath, ['--import', slow, helper, '--prune', repo, 'worker-one'], { ...clean, MOE_SCRATCH_KEEP_MIN: '0' });
    assert.equal(r.status, 0, r.stderr);
    return copies.filter(name => fs.existsSync(path.join(temp, name)));
  };
  assert.deepEqual(left(), ['b', 'c']);
  assert.equal(fs.existsSync(path.join(temp, 'b', 'inner')), false);
  assert.equal(fs.existsSync(path.join(temp, 'c', 'target')), true);
  assert.deepEqual(left(), []);
});

test('without Git the source copies stay, and a redirected scratch folder is never pruned', t => {
  const { root, repo, source, cache, seat, prune } = leftovers(t);
  const temp = seat('worker-one', 'IDLE'), scratch = path.join(repo, '.scratch'), moved = path.join(root, 'moved');
  cache(path.join(temp, 'target'));
  source(path.join(temp, 'tree'));
  fs.renameSync(scratch, moved);
  fs.symlinkSync(moved, scratch, win ? 'junction' : 'dir');
  assert.equal(prune('worker-one'), '');
  fs.unlinkSync(scratch);
  fs.renameSync(moved, scratch);
  assert.ok(fs.existsSync(path.join(temp, 'target')));
  fs.renameSync(path.join(repo, '.git'), path.join(root, 'git-away'));
  prune('worker-one');
  assert.deepEqual(list(temp).length, 4);
});

test('both launchers prune before the first claim and once after each CLI run', t => {
  const launcher = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8').replaceAll('\r', '');
  const { run } = fixture(t);
  const sh = launcher('moe-agent.sh'), ps1 = launcher('moe-agent.ps1');
  const shell = win ? path.resolve(run('git', ['--exec-path']).stdout.trim(), '../../..', 'bin', 'bash.exe') : 'bash';
  const rows = [[shell, ['-c', `USE_REPO_SCRATCH=true NODE_CMD=echo SCRIPT_DIR=S PROJECT=P WORKER_ID=W CLI_LAUNCHED_AT=""
${/^SCRATCH_PRUNED_AT=[\s\S]*?^}\n/m.exec(sh)[0]}
prune_seat_scratch; prune_seat_scratch
CLI_LAUNCHED_AT=5; prune_seat_scratch; prune_seat_scratch
USE_REPO_SCRATCH=false CLI_LAUNCHED_AT=6; prune_seat_scratch`]]];
  const code = `function node { "$args" }
$moeSeatTemp = 'T'; $moeTempHelper = 'S/moe-agent-scratch.mjs'; $projectPath = [pscustomobject]@{ ProviderPath = 'P' }; $WorkerId = 'W'
$script:CliLaunchedAt = $null
${/^\$script:MoeScratchPrunedAt = [\s\S]*?^}\n/m.exec(ps1)[0]}
Invoke-MoeScratchPrune; Invoke-MoeScratchPrune
$script:CliLaunchedAt = Get-Date; Invoke-MoeScratchPrune; Invoke-MoeScratchPrune
$moeSeatTemp = $null; $script:CliLaunchedAt = (Get-Date).AddSeconds(9); Invoke-MoeScratchPrune`;
  if (win) for (const engine of ['powershell.exe', 'pwsh.exe']) rows.push([engine, ['-NoProfile', '-NonInteractive', '-Command', code]]);
  for (const [engine, args] of rows) {
    const r = run(engine, args);
    assert.deepEqual(r.stdout.trim().split(/\r?\n/), Array(2).fill('S/moe-agent-scratch.mjs --prune P W'), engine + r.stderr);
  }
  // The loop top, where no CLI of this seat runs and no task is claimed yet.
  assert.match(sh, /\n {4}worktree_orphan_sweep \|\| true\n[^\n]*\n {4}prune_seat_scratch \|\| true\n/);
  assert.match(ps1, /\n {4}try \{ Invoke-MoeWorktreeSweep \}[^\n]*\n[^\n]*\n {4}try \{ Invoke-MoeScratchPrune \}/);
});
