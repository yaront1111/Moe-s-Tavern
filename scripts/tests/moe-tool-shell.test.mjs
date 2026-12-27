import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const win = process.platform === 'win32';
const source = fileURLToPath(import.meta.url);
const scripts = path.dirname(path.dirname(source));
const clean = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(MOE_|FAKE_|GIT_|CLAUDE|CODEX|PATH$|PSMODULEPATH$)/i.test(key)));
const forward = p => p.replaceAll('\\', '/');
const powershell = ['powershell.exe', 'pwsh.exe'];
const args = ['a b', 'foo|bar'];
const ENDED = '.scratch/worker-ended/tmp-AbC123';
const real = p => fs.realpathSync.native(p);

function bash() {
  if (!win) return 'bash';
  // Git's cmd or mingw64/bin may be first on PATH, but neither holds bash.exe.
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8', env: clean }).trim();
  return path.resolve(execPath, '../../..', 'bin', 'bash.exe');
}

function observeCli() {
  const { FAKE_BASH, FAKE_PROJECT, FAKE_WORKTREE, FAKE_CALL_LOG, FAKE_EXIT, FAKE_NO_START_FILES } = process.env;
  // Both checkouts start at the same commit; a cached result would hide the actual cwd.
  const shellArgs = "moe-tool --fresh probe 'a b' 'foo|bar'";
  const psCode = Buffer.from(`& ${shellArgs}; exit $LASTEXITCODE`, 'utf16le').toString('base64');
  const dirs = FAKE_NO_START_FILES ? [] : [FAKE_PROJECT, FAKE_WORKTREE];
  const runs = dirs.flatMap(cwd => [FAKE_BASH, ...(win ? powershell : [])].map(engine => {
    const argv = engine === FAKE_BASH ? ['-c', shellArgs] :
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', psCode];
    const result = spawnSync(engine, argv, { cwd, encoding: 'utf8', timeout: 30_000 });
    return { cwd, engine, status: result.status, output: result.stdout, error: result.error?.message || result.stderr };
  }));
  const entries = process.env.PATH.split(path.delimiter).map(p => {
    try { return real(p); } catch { return null; }
  });
  fs.appendFileSync(FAKE_CALL_LOG, JSON.stringify({
    cli: true, argv: process.argv.slice(3), cwd: real(process.cwd()), temp: real(os.tmpdir()),
    path: process.env.PATH, entries, runs,
  }) + '\n');
  process.exitCode = Number(FAKE_EXIT);
}

function seedRepo(project, worktree, env, worker) {
  const git = (...argv) => execFileSync('git', argv, { cwd: project, env, stdio: 'pipe' });
  git('init', '-qb', 'moe/tool-fixture');
  fs.writeFileSync(path.join(project, '.gitignore'), '.worktrees/\n.scratch/\n');
  fs.writeFileSync(path.join(project, 'moe-toolbox.json'), JSON.stringify({
    protocol: 1, commands: [{ id: 'probe', purpose: 'Report cwd and arguments', run: 'node probe.cjs' }],
  }));
  fs.writeFileSync(path.join(project, 'probe.cjs'), `
console.log(JSON.stringify({ cwd: require('node:fs').realpathSync.native(process.cwd()), args: process.argv.slice(2) }));
process.exitCode = 3;
`);
  git('add', '.gitignore', 'moe-toolbox.json', 'probe.cjs');
  git('-c', 'user.name=Tool Fixture', '-c', 'user.email=tool@test.invalid', 'commit', '-qm', 'seed');
  git('worktree', 'add', '-qb', 'moe/task/task-postflight', worktree);
  if (worker) git('switch', '-qc', 'moe/control');
}

function fixture(t, row) {
  const root = real(fs.mkdtempSync(path.join(os.tmpdir(), 'moe-tool-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const project = path.join(root, 'project'), home = path.join(root, 'home'), temp = path.join(root, 'seat temp');
  const worktree = path.join(project, '.worktrees', 'task-postflight'), log = path.join(root, 'trace.jsonl');
  const proxy = path.join(root, 'proxy.cjs');
  for (const dir of [home, temp, path.join(project, '.moe', 'tasks')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(proxy, `
const fs = require('node:fs');
const { PATH, FAKE_CALL_LOG, FAKE_PROXY, MOE_TOOL_NODE, MOE_TOOL_SCRIPT } = process.env;
fs.appendFileSync(FAKE_CALL_LOG, JSON.stringify({ path: PATH, node: MOE_TOOL_NODE, script: MOE_TOOL_SCRIPT }) + '\\n');
delete process.env.FAKE_CALL_LOG;
require(FAKE_PROXY);
`);
  const env = {
    ...clean, HOME: forward(home), USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: forward(temp),
    PATH: [root, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER: '1', MOE_PROXY_PATH: forward(proxy), MOE_DAEMON_PATH: forward(proxy),
    MOE_ACCOUNT_ROTATION: 'off', MOE_DISABLE_HEARTBEAT: '1', MOE_DISABLE_ARGV_PROBE: '1',
    FAKE_CALL_LOG: forward(log), FAKE_SOURCE: forward(source), FAKE_BASH: bash(),
    FAKE_PROXY: forward(path.join(scripts, 'tests', 'postflight-fake-proxy.js')),
    FAKE_PROJECT: forward(project), FAKE_WORKTREE: forward(worktree), FAKE_EXIT: row.fail ? '7' : '0',
  };
  if (row.protected) {
    Object.assign(env, { MOE_RUNTIME_PROTECTED: '1', MOE_REPO_SCRATCH: '1', MOE_SCRATCH_KEEP_MIN: '0' });
    // Left by a seat that the daemon no longer lists.
    fs.mkdirSync(path.join(project, '.moe', 'workers'));
    fs.mkdirSync(path.join(project, ENDED, 'target'), { recursive: true });
    fs.writeFileSync(path.join(project, ENDED, 'target', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55');
    fs.writeFileSync(path.join(project, ENDED, 'notes.md'), 'keep');
  }
  if (row.unavailable) {
    fs.symlinkSync(path.join(project, '.moe'), path.join(home, '.moe'), win ? 'junction' : 'dir');
    env.FAKE_NO_START_FILES = '1';
  }
  if (row.role === 'worker') Object.assign(env, {
    FAKE_TASK_STATUS: 'WORKING',
    FAKE_CLAIM_WORKSPACE: JSON.stringify({
      mode: 'worktree', path: worktree, branch: 'moe/task/task-postflight', target: 'moe/tool-fixture',
    }),
  });
  seedRepo(project, worktree, env, row.role === 'worker');
  fs.writeFileSync(path.join(project, '.moe', 'daemon.json'), '{}');
  fs.writeFileSync(path.join(project, '.moe', 'project.json'), JSON.stringify({
    id: 'proj-moe-tool', name: 'fixture', settings: { autoCommit: false, consolidationBranch: 'moe/tool-fixture' },
  }));
  fs.writeFileSync(path.join(project, '.moe', 'tasks', 'task-postflight.json'), JSON.stringify({
    id: 'task-postflight', title: 'Fixture', status: 'WORKING', implementationPlan: [],
  }));
  return { root, project, worktree, home, temp, env, log };
}

async function launch(f, engine, row) {
  const sh = engine === f.env.FAKE_BASH;
  const cli = path.join(f.root, (row.codex ? 'codex' : 'claude') + (sh ? '' : '.ps1'));
  fs.writeFileSync(cli, sh ? '#!/bin/sh\nexec node "$FAKE_SOURCE" cli "$@"\n' :
    '& node $env:FAKE_SOURCE cli @args\nexit $LASTEXITCODE\n', { mode: 0o755 });
  let argv;
  if (sh) {
    argv = [forward(path.join(scripts, 'moe-agent.sh')), '--role', row.role, '--project', forward(f.project),
      '--command', row.protected ? 'claude' : forward(cli), '--no-start-daemon', '--no-loop', '--no-interactive'];
  } else {
    const driver = path.join(f.root, 'launch.ps1');
    Object.assign(f.env, { FAKE_LAUNCHER: path.join(scripts, 'moe-agent.ps1'), FAKE_CLI: row.protected ? 'claude' : cli });
    if (engine === 'powershell.exe' && row.role === 'qa') {
      // moe-team.ps1 under pwsh starts 5.1 with pwsh's modules ahead of its own.
      f.env.PSModulePath = execFileSync('pwsh.exe', ['-NoProfile', '-Command', '"$PSHOME\\Modules;$env:PSModulePath"'],
        { env: clean, encoding: 'utf8' }).trim();
    }
    fs.writeFileSync(driver, `$ErrorActionPreference = 'Stop'
& $env:FAKE_LAUNCHER -Role ${row.role} -Project . -Command $env:FAKE_CLI -NoStartDaemon -NoLoop -Interactive:$false${row.codex ? ' -CodexExec' : ''}
exit $LASTEXITCODE
`);
    argv = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', driver];
  }
  const { stdout, stderr } = await promisify(execFile)(engine, argv, { cwd: f.project, env: f.env, timeout: 150_000 });
  assert.ok(fs.existsSync(f.log), stdout + stderr);
  return { stdout, stderr, trace: fs.readFileSync(f.log, 'utf8').trim().split('\n').map(JSON.parse) };
}

function inside(candidate, parent) {
  const rel = path.relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function checkCommands(f, cli, engine, row) {
  assert.equal(cli.cwd, real(row.role === 'worker' ? f.worktree : f.project));
  if (row.codex) assert.ok(cli.argv.includes('exec'));
  const shells = win ? [f.env.FAKE_BASH, ...powershell] : [engine];
  assert.deepEqual(cli.runs.map(r => r.engine), [...shells, ...shells]);
  for (const r of cli.runs) {
    assert.equal(r.status, 3, `${r.engine} in ${r.cwd}: ${r.output}\n${r.error}`);
    assert.ok(r.output.includes(JSON.stringify({ cwd: real(r.cwd), args })), r.output);
  }
}

function checkPath(f, before, cli, after, row) {
  const entries = cli.path.split(path.delimiter);
  const bin = row.unavailable ? null : entries.pop();
  if (bin) assert.match(path.basename(bin), /^moe-tool\./);
  assert.equal(entries.join(path.delimiter), before.path);
  assert.ok(after.length > 0, 'must observe post-launch RPCs');
  for (const rpc of [before, ...after]) {
    assert.equal(rpc.path, before.path);
    assert.equal(rpc.node, undefined);
    assert.equal(rpc.script, undefined);
  }
  if (row.protected) {
    assert.ok(inside(cli.temp, real(f.project)), 'the seat temp itself must be in the project');
    if (bin) assert.equal(path.dirname(cli.entries.at(-1)), real(path.join(f.home, '.moe')));
    assert.ok(cli.entries.filter(Boolean).every(p => !inside(p, real(f.project))), cli.path);
  }
  if (bin) assert.equal(fs.existsSync(bin), false, 'start files must be removed');
  for (const dir of [f.temp, path.join(f.project, '.scratch'), path.join(f.home, '.moe')]) {
    if (!fs.existsSync(dir)) continue;
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).filter(p => /^moe-tool\./.test(path.basename(p))), [], dir);
  }
}

if (process.argv[2] === 'cli') observeCli();
else describe('moe-tool in agent shells', { concurrency: 2 }, () => {
  for (const engine of win ? powershell : [bash()]) {
    const rows = ['architect', 'worker', 'qa', 'governor'].map(role => ({ role }));
    rows.push({ role: 'governor', protected: true, fail: true });
    if (engine !== powershell[1]) rows.push({ role: 'governor', protected: true, unavailable: true });
    if (engine === powershell[0]) rows.push({ role: 'architect', codex: true });
    for (const row of rows) {
      const name = row.unavailable ? 'unsafe fallback' : row.protected ? 'protected, failing CLI' : row.codex ? 'codex exec' : '';
      test(`${engine}: ${row.role} ${name}`.trimEnd(), async t => {
        const f = fixture(t, row);
        const { stdout, stderr, trace } = await launch(f, engine, row);
        const at = trace.findIndex(entry => entry.cli);
        assert.ok(at > 0, stdout + stderr);
        if (row.fail) assert.match(stdout, /CLI exited 7/);
        if (row.codex) assert.doesNotMatch(stdout, /CLI exit guard is off/);
        if (row.unavailable) assert.match(stdout + stderr, /MOE_TOOL_SHELL_UNAVAILABLE: no usable temporary directory/);
        else {
          assert.doesNotMatch(stdout + stderr, /MOE_TOOL_SHELL_UNAVAILABLE/);
          checkCommands(f, trace[at], engine, row);
        }
        checkPath(f, trace[at - 1], trace[at], trace.slice(at + 1), row);
        if (row.protected) assert.deepEqual(fs.readdirSync(path.join(f.project, ENDED)), ['notes.md'], stdout + stderr);
      });
    }
  }
  if (win) test('pwsh: missing protected git clears a stale pin rather than leaving it empty', t => {
    const f = fixture(t, { protected: true });
    // A PATH with node only reaches the git lookup, then stops before launching any CLI.
    fs.writeFileSync(path.join(f.root, 'node.exe'), '');
    const cmd = `
$env:PATH = Split-Path $env:MOE_PROXY_PATH
& $env:FAKE_LAUNCHER -Project . -NoStartDaemon -NoLoop
Test-Path Env:MOE_PROTECTED_GIT`;
    const result = spawnSync('pwsh.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
      cwd: f.project, encoding: 'utf8', timeout: 20_000,
      env: { ...f.env, FAKE_LAUNCHER: path.join(scripts, 'moe-agent.ps1'), MOE_PROTECTED_GIT: 'stale' },
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.match(result.stderr, /MOE_PROTECTED_AGENT_CLI_NOT_FOUND/);
    assert.equal(result.stdout.trim().split('\n').at(-1), 'False');
  });
  test('both launchers report unavailable start files without refusing launch', () => {
    const warning = /\[WARN\] MOE_TOOL_SHELL_UNAVAILABLE:[^\r\n]+; this CLI starts without the moe-tool command/;
    for (const name of ['moe-agent.sh', 'moe-agent.ps1']) {
    assert.ok(warning.test(fs.readFileSync(path.join(scripts, name), 'utf8')), `missing warning in ${name}`);
    }
  });
});
