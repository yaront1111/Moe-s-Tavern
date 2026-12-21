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
