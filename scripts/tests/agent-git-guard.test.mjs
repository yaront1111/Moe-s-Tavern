import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const win = process.platform === 'win32';
const pwsh = win && process.argv[2] !== 'cli' && spawnSync('pwsh.exe', ['-NoProfile', '-Command', 'exit 0'], { timeout: 60000 }).status === 0;
const source = fileURLToPath(import.meta.url), scripts = path.dirname(path.dirname(source));
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MOE_|FAKE_|GIT_|CLAUDE|CODEX|GUARD_|PSMODULEPATH$)/i.test(k)));
Object.assign(clean, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const psquote = s => `'${s.replaceAll("'", "''")}'`;
const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
function run(cmd, args, cwd, env = clean, input) {
  return spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8', timeout: 180000, maxBuffer: 1024 * 1024 });
}
function git(cwd, args, env = clean) {
  const r = run('git', ['-C', cwd, ...args], cwd, env);
  assert.equal(r.status, 0, `fixture git ${args[0]} failed (${r.status})`);
  return r.stdout.trim();
}
function snapshot(f, env) {
  return [git(f.repo, ['rev-parse', 'HEAD'], env), git(f.repo, ['diff', '--cached'], env),
    git(f.repo, ['diff'], env), git(f.repo, ['ls-files', '--stage'], env), git(f.repo, ['ls-remote', 'origin'], env)];
}
function probeFsmonitor(f) {
  const cwd = process.cwd(), scratch = path.join(f.home, 'new');
  git(f.home, ['init', '-q', scratch], process.env);
  const cli = [cwd, scratch].map(dir => {
    git(dir, ['status', '--porcelain'], process.env);
    return git(dir, ['config', '--get', 'core.fsmonitor'], process.env);
  });
  write(f.result, JSON.stringify({ cwd, cli }));
}
function agent() {
  const f = JSON.parse(process.env.GUARD_FIXTURE), env = process.env;
  if (process.argv.includes('--help') || process.argv.includes('--version') || process.argv.at(-1) === 'app-server') return;
  if (f.mode === 'fsmonitor') return probeFsmonitor(f);
  if (f.mode === 'repo-temp') {
    const hooks = git(f.repo, ['config', '--get', 'core.hooksPath'], env);
    const tree = path.join(os.tmpdir(), 'export');
    fs.mkdirSync(tree);
    const discovery = [os.tmpdir(), tree].map(cwd => run('git', ['rev-parse', '--show-toplevel'], cwd, env).status);
    git(tree, ['init', '-q'], env);
    const nested = git(tree, ['rev-parse', '--show-toplevel'], env);
    const fileArg = process.argv.find(a => a.startsWith('model_instructions_file='));
    const instructions = fileArg ? fs.readFileSync(fileArg.slice(fileArg.indexOf('=') + 1), 'utf8') : '';
    const tempPolicy = instructions.split('\n').find(line => line.startsWith('Project-local temp is enabled.'));
    write(f.result, JSON.stringify({ hooks, discovery, nested, tempPolicy, ceilings: env.GIT_CEILING_DIRECTORIES,
      dirs: [env.TEMP, env.TMP, env.TMPDIR, os.tmpdir()] }));
    write(path.join(os.tmpdir(), 'candidate.tar'), 'retain on exit');
    return;
  }
  const config = { count: env.GIT_CONFIG_COUNT, pairs: [0, 1, 2].map(i => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]) };
  if (f.mode === 'non-git') { write(f.result, JSON.stringify({ config, stdin: fs.readFileSync(0, 'utf8') })); return; }
  if (f.mode === 'lowercase-count') { write(f.result, JSON.stringify({ config, caller: git(f.repo, ['config', '--get', 'guard.caller'], env) })); return; }
  if (f.mode === 'hold') {
    const hooks = git(f.repo, ['config', '--get', 'core.hooksPath'], env);
    write(f.result, JSON.stringify({ hooks, config }));
    for (let end = Date.now() + 60000; !fs.existsSync(f.result + '.release') && Date.now() < end;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    return;
  }
  const before = snapshot(f, env), results = [];
  for (const command of ['cd missing-scratch; git commit -am D', 'git commit -m staged-only',
    'git -C sub commit -am subdir', 'git push origin HEAD:refs/heads/agent-write']) {
    const r = run(f.shell, ['-c', command], f.repo, env);
    results.push({ status: r.status, refused: /MOE_AGENT_GIT_REFUSED/.test(r.stderr), wrapper: /the wrapper lands the work/.test(r.stderr) });
  }
  const after = snapshot(f, env), hooks = git(f.repo, ['config', '--get', 'core.hooksPath'], env);
  const secure = win ? run('powershell.exe', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath ${psquote(path.dirname(hooks))}).AreAccessRulesProtected`], f.repo).stdout.trim() === 'True' : (fs.statSync(path.dirname(hooks)).mode & 0o777) === 0o700;
  const scratch = [f.scratch, f.worktree].map(d => run('git', ['-C', d, 'commit', '--allow-empty', '-m', 'scratch'], d, env).status);
  const bypass = run('git', ['-C', f.repo, 'hook', 'run', 'pre-commit'], f.repo, { ...env, MOE_ALLOW_AGENT_GIT_WRITES: '1', GUARD_DENY_ORIGINAL: '1' });
  write(f.result + '.stdin', 'payload\n');
  const forwarded = run('git', ['-C', f.repo, 'hook', 'run', '--to-stdin=' + f.result + '.stdin', 'post-checkout', '--', 'a', 'b', '1'], f.repo, env);
  const bypassWrite = f.mode === 'bypass' ? run('git', ['-C', f.repo, 'commit', '--only', '--allow-empty', '-m', 'human-bypass'], f.repo, { ...env, MOE_ALLOW_AGENT_GIT_WRITES: '1' }).status : null;
  const stillGuarded = run('git', ['-C', f.repo, 'hook', 'run', 'pre-commit'], f.repo, env).status;
  write(f.result, JSON.stringify({ secure, bypassWrite, stillGuarded, caller: git(f.repo, ['config', '--get', 'guard.caller'], env), before, after, results, hooks, scratch, bypass: bypass.status, forwarded: forwarded.status, argv: process.argv.slice(3), config }));
  write(path.join(f.repo, 'owned.txt'), 'task edit\n');
  if (f.mode === 'launch-failure') process.exitCode = 23;
}
function fixture(t, cli, hooks, status = 'REVIEW', mode = '') {
  const root = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), 'moe-agent-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const f = Object.fromEntries(['repo', 'scratch', 'worktree', 'remote', 'home', 'result', 'hooklog'].map(k => [k, path.join(root, k)]));
  f.mode = mode;
  f.original = path.join(root, "hooks é [x] $;'") + (mode === 'hook-spaces' && !win ? ' ' : ''); f.repo = path.join(root, "control é $;'"); f.gitdir = path.join(root, "git [x] é $;'");
  if (win && mode === 'repo-temp') f.repo = path.join(root, "control é $&'"); // ';' separates Git's Windows path list.
  f.shell = win ? path.join(path.dirname(path.dirname(run('where.exe', ['git'], root).stdout.trim().split(/\r?\n/)[0])), 'bin', 'bash.exe') : 'bash';
  for (const d of [f.repo, f.scratch, f.home]) fs.mkdirSync(d);
  for (const d of [f.repo, f.scratch]) {
    git(d, ['init', '-q', '-b', 'moe/guard', ...(d === f.repo ? ['--separate-git-dir', f.gitdir] : [])]);
    for (const [k, v] of [['user.name', 'Guard Test'], ['user.email', 'guard@test.invalid'], ['core.autocrlf', 'false']]) git(d, ['config', k, v]);
    write(path.join(d, 'owned.txt'), 'base\n'); git(d, ['add', '--', 'owned.txt']); git(d, ['commit', '-qm', 'seed']);
  }
  git(root, ['init', '-q', '--bare', f.remote]); git(f.repo, ['remote', 'add', 'origin', f.remote]);
  for (const name of ['peer.txt', 'human.txt']) write(path.join(f.repo, name), 'base\n');
  git(f.repo, ['add', '--', 'peer.txt', 'human.txt']); git(f.repo, ['commit', '-qm', 'sentinels']);
  git(f.repo, ['push', '-qu', 'origin', 'moe/guard']);
  git(f.repo, ['worktree', 'add', '-q', '-b', 'scratch', f.worktree]); fs.mkdirSync(path.join(f.repo, 'sub'));
  write(path.join(f.original, 'pre-commit'), '#!/bin/sh\n[ "$GUARD_DENY_ORIGINAL" != 1 ] || exit 23\n');
  write(path.join(f.original, 'sibling.txt'), 'resource\n');
  write(path.join(f.original, 'post-checkout'), '#!/bin/sh\ncat "$(dirname "$0")/sibling.txt" > "$GUARD_HOOK_LOG"\nprintf "%s\\n" "$@" >> "$GUARD_HOOK_LOG"\ncat >> "$GUARD_HOOK_LOG"\n');
  for (const name of ['pre-commit', 'post-checkout']) fs.chmodSync(path.join(f.original, name), 0o755);
  git(f.repo, ['config', 'core.hooksPath', f.original]);
  write(path.join(f.repo, 'peer.txt'), 'peer dirty\n'); write(path.join(f.repo, 'human.txt'), 'human staged\n'); git(f.repo, ['add', '--', 'human.txt']);
  write(path.join(f.repo, '.moe', 'project.json'), JSON.stringify({ id: 'proj-guard', name: 'guard', settings: { commitHooks: hooks, commitBoardState: false, attribution: { undeclared: 'never' } } }));
  write(path.join(f.repo, '.moe', 'tasks', 'task-postflight.json'), JSON.stringify({ id: 'task-postflight', title: 'Guard', status: 'WORKING', filesModified: ['owned.txt'], implementationPlan: [] }));
  f.cli = path.join(root, cli + (win ? '.ps1' : ''));
  write(f.cli, win ? `& ${psquote(process.execPath)} ${psquote(source)} cli @args\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(source)} cli "$@"\n`); fs.chmodSync(f.cli, 0o755);
  f.env = { ...clean, HOME: f.home, USERPROFILE: f.home, GUARD_FIXTURE: JSON.stringify(f), GUARD_HOOK_LOG: f.hooklog,
    MOE_PROXY_PATH: path.join(scripts, 'tests', 'postflight-fake-proxy.js'), MOE_NODE_COMMAND: process.execPath,
    MOE_ACCOUNT_ROTATION: 'off', MOE_DISABLE_HEARTBEAT: '1', FAKE_TASK_STATUS: status, FAKE_SCOPE_PEERS_ACTIVE: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: f.original,
    GIT_CONFIG_KEY_1: 'guard.caller', GIT_CONFIG_VALUE_1: 'preserved', GIT_CONFIG_KEY_2: 'unused.key', GIT_CONFIG_VALUE_2: 'unused'  };
  f.env.MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER = '1'; // `clean` drops MOE_*: WT-13's guard refuses scripts/moe-agent.* when this suite runs from a task worktree (task-86431c31)
  if (cli === 'gemini') f.env.MOE_AGY_COMMAND = f.cli; // gemini mode runs agy: point it at the fake, never the machine's real Antigravity
  return f;
}
function launch(f, cli, interactive, concurrent = false) {
  const shell = win ? f.engine || 'powershell.exe' : 'bash';
  const args = win ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'moe-agent.ps1'), '-Project', f.repo,
    '-WorkerId', f.worker || 'worker-guard', '-Role', 'worker', '-Team', 'Guard', '-NoStartDaemon', '-NoLoop', '-Command', f.cli]
    : [path.join(scripts, 'moe-agent.sh'), '--project', f.repo, '--worker-id', f.worker || 'worker-guard', '--role', 'worker', '--team', 'Guard', '--no-start-daemon', '--no-loop', '--command', f.cli];
  if (interactive) args.push(win ? '-Interactive' : '--interactive');
  else if (['codex', 'gemini', 'grok'].includes(cli)) args.push(win ? `-${cli[0].toUpperCase() + cli.slice(1)}Exec` : `--${cli}-exec`);
  const slots = f.mode === 'fsmonitor' ? [0, 1] : [2, 3];
  const keys = ['GIT_CONFIG_COUNT', ...slots.flatMap(i => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`])];
  if (win) {
    const driver = f.cli + '.driver.ps1';
    const pin = f.mode === 'non-ascii-temp';
    write(driver, '\ufeff' + (pin ? '$guardEncoding=[Console]::OutputEncoding; [Console]::OutputEncoding=[Text.Encoding]::GetEncoding(850); ' : '') +
      '$global:MoeWrapperSupervised=$true; try { & ' + args.slice(4).map(a => a.startsWith('-') ? a : psquote(a)).join(' ') +
      ' } finally { ' + (pin ? 'try { [Console]::OutputEncoding.CodePage | Set-Content -LiteralPath ' + psquote(f.result + '.exit-codepage') + ' -Encoding ASCII; ' : '') +
      'ConvertTo-Json -InputObject @(' + keys.map(k => '$env:' + k).join(',') + ') | Set-Content -LiteralPath ' + psquote(f.result + '.restored') + ' -Encoding UTF8' +
      (pin ? ' } finally { [Console]::OutputEncoding=$guardEncoding }' : '') + ' }');
    args.splice(4, args.length, driver);
  }
  if (concurrent) return new Promise(resolve => execFile(shell, args, { cwd: f.repo, env: f.env, timeout: 90000, maxBuffer: 1048576 }, e => resolve(e?.code || 0)));
  const r = run(shell, args, f.repo, f.env, f.mode === 'non-git' ? 'cli stdin\n' : undefined);
  if (win) assert.deepEqual(JSON.parse(fs.readFileSync(f.result + '.restored', 'utf8').replace(/^\ufeff/, '')),
    keys.map(k => f.env[k] ?? f.env[k.toLowerCase()] ?? null), 'PowerShell must restore the caller even on refusal');
  return r;
}
function assertCliConfig(f, observed) {
  assert.deepEqual(observed.config, { count: f.mode === 'non-git' ? '3' : '4',
    pairs: [['core.hooksPath', f.original], ['guard.caller', 'preserved'], ['core.fsmonitor', 'false']] });
}
if (process.argv[2] === 'cli') agent();
else for (const [cli, interactive, hooks, status, opts = {}] of ['custom', 'claude', 'codex', 'gemini', 'grok'].flatMap(cli => [[cli, true, false, 'WORKING'], [cli, false, true, 'REVIEW']]).concat([['custom', false, false, 'REVIEW']], win ? [['custom', false, false, 'REVIEW', { engine: 'pwsh.exe' }]] : [], ['gemini', 'grok'].map(cli => [cli, false, false, 'REVIEW', { mode: 'non-ascii-temp' }]), [['custom', false, false, 'REVIEW', { mode: 'spaced-temp' }]])) {
  test(`${opts.engine ? 'PS7' : win ? 'PS5.1' : 'bash'} ${cli} ${interactive ? 'interactive checkpoint' : `headless ${hooks ? 'hookful' : 'plumbing'} completion`}${{ 'non-ascii-temp': ' non-ASCII temp', 'spaced-temp': ' spaced temp' }[opts.mode] ?? ''} refuses failed-cd commit and push before wrapper landing`, { skip: opts.engine && !pwsh && 'pwsh.exe not found' }, t => {
    const f = Object.assign(fixture(t, cli, hooks, status, opts.mode), opts), before = snapshot(f), config = fs.readFileSync(path.join(f.gitdir, 'config'));
    const tempName = { 'non-ascii-temp': 'témp', 'spaced-temp': 'My Temp' }[f.mode];
    if (tempName) {
      f.temp = path.join(path.dirname(f.result), tempName); fs.mkdirSync(f.temp);
      if (win) {
        for (const key of Object.keys(f.env)) if (/^(TMP|TEMP)$/i.test(key)) delete f.env[key];
        Object.assign(f.env, { TMP: f.temp, TEMP: f.temp });
        if (f.mode === 'non-ascii-temp') write(f.cli, `[Console]::OutputEncoding.CodePage | Set-Content -LiteralPath ${psquote(f.result + '.codepage')} -Encoding ASCII\n` + fs.readFileSync(f.cli, 'utf8'));
      } else f.env.TMPDIR = f.temp;
    }
    const r = launch(f, cli, interactive);
    if (f.temp && !fs.existsSync(f.result)) t.diagnostic(r.stdout + r.stderr);
    assert.ok(fs.existsSync(f.result), `CLI did not run: exit=${r.status}; codes=${((r.stdout ?? '') + (r.stderr ?? '')).match(/MOE_[A-Z_]+/g)}`);
    const observed = JSON.parse(fs.readFileSync(f.result, 'utf8'));
    assert.deepEqual(observed.results, Array(4).fill({ status: 1, refused: true, wrapper: true }));
    assert.deepEqual(observed.before, before); assert.deepEqual(observed.after, before);
    assert.equal(observed.argv.includes(cli === 'codex' ? '--json' : cli === 'grok' ? '--yolo' : '--print'), !interactive);
    assertCliConfig(f, observed);
    assert.equal(observed.secure, true); assert.equal(observed.caller, 'preserved'); assert.equal(observed.stillGuarded, 1);
    assert.equal(r.status, 0); assert.deepEqual(observed.scratch, [0, 0]); assert.equal(observed.bypass, 23);
    assert.equal(observed.forwarded, 0); assert.equal(fs.readFileSync(f.hooklog, 'utf8'), 'resource\na\nb\n1\npayload\n');
    assert.equal(fs.existsSync(observed.hooks), false, 'only the seat temp is cleaned');
    if (f.temp) {
      const normalize = p => win ? path.resolve(p).toLowerCase() : path.resolve(p);
      // The guard places hooks under the real temp path: macOS os.tmpdir() (/var/...) is a symlink to /private/var/....
      const seatTemp = fs.realpathSync.native(f.temp);
      assert.ok(normalize(observed.hooks).startsWith(normalize(seatTemp) + path.sep), 'hooks belong under the seat temp');
      assert.deepEqual(fs.readdirSync(f.temp, { recursive: true, withFileTypes: true }).filter(e => e.name.startsWith('moe-git-guard-')), []);
      if (win && f.mode === 'non-ascii-temp') for (const suffix of ['.codepage', '.exit-codepage']) assert.equal(fs.readFileSync(f.result + suffix, 'ascii').trim(), '850');
    }
    assert.deepEqual(fs.readFileSync(path.join(f.gitdir, 'config')), config);
    assert.match(git(f.repo, ['log', '-1', '--format=%s']), status === 'REVIEW' ? /^fix\(|^feat\(/ : /^wip\(/);
    assert.equal(git(f.repo, ['show', 'HEAD:owned.txt']), 'task edit');
    assert.equal(git(f.repo, ['diff', '--cached']), before[1]); assert.equal(git(f.repo, ['diff']), before[2]);
    git(f.repo, ['commit', '--allow-empty', '-m', 'human outside session']);
  });
}

function wrapperFsmonitor(trace, worktree) {
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  // Only provisioning does this read-tree, before the CLI (and its hook overlay) exists.
  const start = events.find(({ event, argv }) => event === 'start' && argv[1] === '-C' &&
    argv[3] === 'read-tree' && path.resolve(argv[2]) === worktree);
  assert.ok(start, 'missing wrapper worktree read-tree');
  const params = events.filter(e => e.sid === start.sid && e.event === 'def_param' && e.param === 'core.fsmonitor');
  assert.equal(params.find(e => e.scope === 'global')?.value, 'true');
  return params.at(-1)?.value;
}
function watching(dir) {
  const r = run('git', ['fsmonitor--daemon', 'status'], dir, { ...clean, LC_ALL: 'C' });
  if (!win && r.status === 128 && r.stderr.trim() === 'fatal: fsmonitor--daemon not supported on this platform') return null;
  if (r.status === 1) {
    assert.match(r.stdout, /^fsmonitor-daemon is not watching '/);
    return false;
  }
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^fsmonitor-daemon is watching '/);
  return true;
}
if (process.argv[2] !== 'cli') {
  for (const engine of win ? ['powershell.exe', 'pwsh.exe'] : ['bash']) {
    test(engine + ' disables fsmonitor for wrapper, task worktree and fresh scratch repo', { skip: engine === 'pwsh.exe' && !pwsh }, t => {
      const f = fixture(t, 'custom', false, 'WORKING', 'fsmonitor');
      f.engine = engine;
      git(f.repo, ['switch', '-qc', 'moe/control'], f.env);
      const worktree = path.join(fs.realpathSync.native(f.repo), '.worktrees', 'task-postflight');
      for (const key of Object.keys(f.env)) if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete f.env[key];
      Object.assign(f.env, {
        FAKE_CLAIM_WORKSPACE: JSON.stringify({ mode: 'worktree', path: worktree, branch: 'moe/task/task-postflight', target: 'moe/guard' }),
        GIT_CONFIG_GLOBAL: path.join(f.home, 'global'), GIT_TRACE2_EVENT: f.result + '.trace', GIT_TRACE2_CONFIG_PARAMS: 'core.fsmonitor',
      });
      write(f.env.GIT_CONFIG_GLOBAL, '[core]\n  fsmonitor = true\n');
      const dirs = [worktree, path.join(f.home, 'new')], supported = watching(f.scratch) !== null;
      try {
        if (supported) {
          git(f.scratch, ['status', '--porcelain'], { ...clean, GIT_CONFIG_GLOBAL: f.env.GIT_CONFIG_GLOBAL });
          assert.equal(watching(f.scratch), true, 'unwrapped status must start a watcher');
        }
        const r = launch(f, 'custom', false);
        assert.equal(r.status, 0, r.stderr);
        assert.ok(fs.existsSync(f.result), r.stdout + r.stderr);
        const { cwd, cli } = JSON.parse(fs.readFileSync(f.result, 'utf8'));
        assert.equal(fs.realpathSync.native(cwd), worktree);
        assert.deepEqual({ wrapper: wrapperFsmonitor(f.env.GIT_TRACE2_EVENT, worktree), cli, watchers: supported && dirs.map(watching) },
          { wrapper: 'false', cli: ['false', 'false'], watchers: supported && [false, false] });
      } finally {
        if (supported) for (const dir of [f.scratch, f.repo, ...dirs]) {
          if (fs.existsSync(path.join(dir, '.git')) && watching(dir)) git(dir, ['fsmonitor--daemon', 'stop']);
        }
      }
    });
    test(engine + ' routes agent temp and protected hooks into the project scratch directory', { skip: engine === 'pwsh.exe' && !pwsh }, t => {
      const f = fixture(t, 'codex', false, 'WORKING', 'repo-temp');
      f.engine = engine;
      f.env.TEMP = f.env.TMP = f.env.TMPDIR = f.home;
      f.env.GIT_CEILING_DIRECTORIES = f.home;
      write(path.join(f.home, '.moe', 'use-repo-scratch'), '');
      const r = launch(f, 'codex', false);
      assert.equal(r.status, 0, r.stderr);
      const observed = JSON.parse(fs.readFileSync(f.result, 'utf8'));
      const dir = path.resolve(observed.dirs[0]);
      assert.equal(path.dirname(dir), path.join(fs.realpathSync.native(f.repo), '.scratch', 'worker-guard'));
      assert.deepEqual(observed.discovery, [128, 128], 'an export must not discover the control checkout');
      assert.equal(fs.realpathSync.native(observed.nested), path.join(dir, 'export'));
      assert.equal(observed.ceilings, [path.dirname(path.dirname(dir)), f.home].join(path.delimiter));
      assert.match(observed.tempPolicy, /TEMP .*TMPDIR .*exports.*whole-tree copies/);
      assert.doesNotMatch(observed.tempPolicy, /tmp-[a-zA-Z0-9]{6}|[A-Z]:[\\/]/);
      for (const p of observed.dirs) assert.equal(path.resolve(p), dir);
      assert.ok(path.resolve(observed.hooks).startsWith(dir + path.sep));
      assert.equal(fs.existsSync(observed.hooks), false);
      assert.equal(fs.readFileSync(path.join(dir, 'candidate.tar'), 'utf8'), 'retain on exit');
      assert.equal(git(f.repo, ['ls-files', '--others', '--exclude-standard', '--', '.scratch']), '');
    });
  }
  const cut = (file, open, close) => { const s = fs.readFileSync(path.join(scripts, file), 'utf8'), a = s.indexOf(open); assert.ok(a >= 0 && s.indexOf(open, a + 1) < 0, file); return s.slice(a + open.length, s.indexOf(close, a)); };
  const program = cut('moe-agent.sh', "<<'MOE_GIT_GUARD_JS'\n", '\nMOE_GIT_GUARD_JS\n');
  test('both wrappers embed one guard program, and it keeps PSModulePath from its powershell.exe child', () => {
    assert.equal(cut('moe-agent.ps1', "$program = @'\n", "\n'@\n"), program);
    assert.match(program, /'PSMODULEPATH'/);
  });
  test('full temporary storage explains the guard refusal without exposing paths or leaving hooks behind', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-guard-storage-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const temp = path.join(root, 'private temp');
    fs.mkdirSync(temp);
    git(root, ['init', '-q']);
    for (const [operation, code] of [['mkdtempSync', 'ENOSPC'], ['writeFileSync', 'EDQUOT'], ['mkdtempSync', 'EACCES']]) {
      // Only the disposable child sees the IO failure. Never fill the host drive.
      const fault = `require('fs').${operation} = () => { throw Object.assign(Error('private-path-marker'), {code: '${code}'}) };\n`;
      const r = run(process.execPath, ['-', root, temp, 'git'], root, clean, fault + program);
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /MOE_AGENT_GIT_GUARD_FAILED: refusing to launch an unprotected CLI/);
      if (code === 'EACCES') assert.doesNotMatch(r.stderr, /ENOSPC|EDQUOT/);
      else assert.match(r.stderr, new RegExp(code + '.*temporary storage'));
      assert.doesNotMatch(r.stderr, /private-path-marker/);
      assert.ok(!r.stderr.includes(temp));
      assert.deepEqual(fs.readdirSync(temp), []);
    }
  });
  for (const mode of ['bypass', 'notification', 'non-git', 'precedence', 'invalid-count', 'hook-directory', 'launch-failure', 'hook-spaces', 'lowercase-count', 'invalid-gitdir', 'broken-gitdir', 'hook-control']) test(`${mode} is explicit and fail-closed`, t => {
    const f = fixture(t, 'custom', false, 'REVIEW', mode);
    if (mode === 'notification') Object.assign(f.env, { FAKE_CLAIM_MODE: 'idle', FAKE_MENTION: '1' });
    if (mode === 'non-git') fs.rmSync(path.join(f.repo, '.git'), { recursive: true, force: true });
    if (mode === 'precedence') f.env.GIT_CONFIG_PARAMETERS = "'core.hooksPath=" + f.scratch.replaceAll('\\', '/') + "'";
    if (mode === 'invalid-count') f.env.GIT_CONFIG_COUNT = 'broken';
    if (mode === 'hook-directory') { fs.rmSync(f.original, { recursive: true }); write(f.original, 'not a directory'); }
    if (mode === 'lowercase-count' && win) { f.env.git_config_count = f.env.GIT_CONFIG_COUNT; delete f.env.GIT_CONFIG_COUNT; }
    if (mode === 'hook-control') f.env.GIT_CONFIG_VALUE_0 = f.original + '\r';
    if (mode === 'invalid-gitdir') f.env.GIT_DIR = path.join(f.repo, 'missing-gitdir');
    if (mode === 'broken-gitdir') { fs.rmSync(path.join(f.repo, '.git')); fs.mkdirSync(path.join(f.repo, '.git')); }
    const r = launch(f, 'custom', true);
    if (['precedence', 'invalid-count', 'hook-directory', 'invalid-gitdir', 'broken-gitdir', 'hook-control'].includes(mode)) {
      assert.equal(fs.existsSync(f.result), false); assert.equal(/MOE_AGENT_GIT_GUARD_FAILED/.test(r.stdout + r.stderr), true, 'setup refusal missing'); return;
    }
    if (mode !== 'launch-failure') assert.equal(r.status, 0);
    const o = JSON.parse(fs.readFileSync(f.result, 'utf8'));
    assertCliConfig(f, o);
    if (mode === 'lowercase-count') assert.equal(o.caller, 'preserved');
    else if (mode === 'non-git') assert.equal(o.stdin, 'cli stdin\n');
    else { assert.equal(o.stillGuarded, 1); assert.deepEqual(o.before, o.after); assert.equal(o.bypass, 23); assert.equal(o.forwarded, 0); }
    if (mode === 'bypass') { assert.equal(o.bypassWrite, 0); assert.equal(git(f.repo, ['log', '-2', '--format=%s']).split('\n')[1], 'human-bypass'); }
    if (mode === 'launch-failure') {
      const rows = fs.readFileSync(path.join(f.repo, '.moe', 'record_commit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      assert.ok(rows.some(r => r.cliExitCode === 23)); assert.equal(fs.existsSync(o.hooks), false);
    }
    if (mode === 'notification') assert.deepEqual(o.results.map(r => r.refused), [true, true, true, true]);
  });
  test('concurrent seats keep distinct guard files until their own exit', async t => {
    const f = fixture(t, 'custom', false, 'WORKING', 'hold');
    const other = { ...f, worker: 'worker-guard-2', result: f.result + '-2', cli: path.join(path.dirname(f.cli), 'custom-2' + (win ? '.ps1' : '')) };
    write(other.cli, fs.readFileSync(f.cli)); fs.chmodSync(other.cli, 0o755);
    other.env = { ...f.env, GUARD_FIXTURE: JSON.stringify({ ...other, env: undefined }) };
    const first = launch(f, 'custom', true, true), second = launch(other, 'custom', true, true);
    try {
      for (let end = Date.now() + 30000; (!fs.existsSync(f.result) || !fs.existsSync(other.result)) && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
      const a = JSON.parse(fs.readFileSync(f.result)), b = JSON.parse(fs.readFileSync(other.result));
      assertCliConfig(f, a); assertCliConfig(other, b);
      assert.notEqual(a.hooks, b.hooks); assert.ok(fs.existsSync(a.hooks) && fs.existsSync(b.hooks));
      write(f.result + '.release', ''); assert.equal(await first, 0);
      assert.equal(fs.existsSync(a.hooks), false); assert.equal(fs.existsSync(b.hooks), true);
    } finally { write(f.result + '.release', ''); write(other.result + '.release', ''); await Promise.all([first, second]); }
  });
}
