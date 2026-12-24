import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const win = process.platform === 'win32';
const bash = win ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
const source = fileURLToPath(import.meta.url);
const scripts = path.dirname(path.dirname(source));
const workerId = 'excellence-fixture';
const prompt = id => `You are the Excellence agent, workerId=${id}. Follow your excellence role guide now: one pass over the last 7 days. Then print the report for the owner and end your turn. Do not end it before the report to wait for background work, which stops with a one-shot session. This session holds no task: claim none, and ignore a nextAction that tells you to work on one.`;
const disallowed = ['Edit', 'Write', 'NotebookEdit', ...[
  'replace_symbol_body', 'insert_after_symbol', 'insert_before_symbol', 'create_text_file',
  'replace_regex', 'replace_content', 'replace_in_files', 'rename_symbol', 'safe_delete_symbol',
  'delete_lines', 'replace_lines', 'insert_at_line',
].map(name => 'mcp__serena__' + name)];
const clean = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(MOE_|FAKE_|GIT_|CLAUDE|CODEX|COPILOT|PSMODULEPATH$)/i.test(key)));
const forward = p => p.replaceAll('\\', '/');

// Use the proxy's log so the order relative to registration and teardown is observable.
function fakeCli(args) {
  // Read Codex's private file before the wrapper removes it. Git Bash leaves a
  // POSIX path alone when embedded in a sentence, unlike a standalone argument.
  let file = args.at(-1)?.match(/^First read the private session context file at (.+?)\. It contains/)?.[1];
  if (win && file?.startsWith('/')) file = execFileSync(bash, ['-c', 'cygpath -w "$1"', '_', file], { encoding: 'utf8' }).trim();
  const context = file && fs.readFileSync(file, 'utf8');
  fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ tool: 'cli', args, context }) + '\n');
  if (args.includes('--reasoning-effort')) console.error('model does not support reasoning effort configuration');
  process.exitCode = Number(process.env.FAKE_EXIT);
}

async function launch(t, engine, { cli, fail, model, pin, role }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-xa-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(root, 'repo');
  const sh = engine === bash;
  const exe = path.join(root, cli + (sh ? '' : '.ps1'));
  const log = path.join(root, 'calls.jsonl');
  const env = {
    ...clean, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    MOE_PROXY_PATH: forward(path.join(scripts, 'tests', 'postflight-fake-proxy.js')),
    MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER: '1', MOE_ACCOUNT_ROTATION: 'off',
    MOE_DISABLE_HEARTBEAT: '1', MOE_DISABLE_ARGV_PROBE: '1', MOE_COPILOT_EFFORT: 'high',
    FAKE_CALL_LOG: log, FAKE_EXIT: fail ? '7' : '0', FAKE_SCRIPT: forward(source), FAKE_EXE: exe,
    FAKE_LAUNCHER: path.join(scripts, 'moe-agent.ps1'),
  };
  // TEMP may itself be inside a live control checkout. Never let the wrapper discover it.
  execFileSync('git', ['init', '-q', project], { env });
  fs.mkdirSync(path.join(project, '.moe'));
  fs.writeFileSync(path.join(project, '.moe', 'daemon.json'), '{}');
  fs.writeFileSync(path.join(project, '.moe', 'project.json'), JSON.stringify({
    id: 'proj-xa', name: 'fixture', settings: { models: { excellence: model } },
  }));
  fs.writeFileSync(exe, sh ? '#!/bin/sh\nexec node "$FAKE_SCRIPT" cli "$@"\n'
    : '& node $env:FAKE_SCRIPT cli @args\nexit $LASTEXITCODE\n', { mode: 0o755 });
  let args;
  if (sh) {
    args = [forward(path.join(scripts, 'moe-agent.sh')), '--role', 'excellence', '--project', forward(project),
      '--command', forward(exe), '--worker-id', workerId, '--no-start-daemon', '--loop'];
    if (fail) args.push('--no-interactive');
    if (pin) args.push('--model', pin);
  } else {
    // A driver can pass an explicit false switch even on Windows PowerShell 5.1.
    const driver = path.join(root, 'driver.ps1');
    const seat = role ? `-Role ${role}` : engine === 'pwsh.exe' ? '-Role Excellence' : `-Role excellence -WorkerId ${workerId}`;
    const safety = role ? ' -AutoClaim:$false -NoLoop -Interactive:$false' : ' -Loop';
    fs.writeFileSync(driver, `$ErrorActionPreference = 'Stop'\n& $env:FAKE_LAUNCHER ${seat} -Project . -Command $env:FAKE_EXE -NoStartDaemon${safety}` +
      (fail ? ' -Interactive:$false' : '') + (pin ? ' -Model ' + pin : '') + '\nexit $LASTEXITCODE\n');
    args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', driver];
  }
  const { stdout, stderr } = await promisify(execFile)(engine, args, { cwd: project, env, timeout: 150_000 });
  assert.ok(fs.existsSync(log), stdout + stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  return { calls, stdout };
}

const cases = [
  { cli: 'claude', name: 'opens the TUI with the default model' },
  { cli: 'claude', name: 'does not retry a failed one-shot with the project model', model: 'project-model', fail: true },
  { cli: 'codex', name: 'uses exec and prefers the operator pin', model: 'project-model', pin: 'pinned-model' },
  { cli: 'copilot', name: 'does not retry a rejected effort', fail: true },
];

if (win) {
  for (const [engine, role, prefix] of [
    ['powershell.exe', 'QA', 'qa'],
    ['pwsh.exe', 'Architect', 'architect'],
  ]) {
    test(`${engine} normalizes mixed-case ${role} worker IDs`, async t => {
      const { calls } = await launch(t, engine, { cli: 'claude', role });
      const joined = calls.filter(call => call.tool === 'join_team');
      const launched = calls.filter(call => call.tool === 'cli');
      assert.equal(joined.length, 1);
      assert.match(joined[0].args.workerId, new RegExp(`^${prefix}-[a-f0-9]{8}$`));
      assert.equal(launched.length, 1);
    });
  }
}

function checkPrompt({ args, context }, claude, id) {
  const message = args.at(-1);
  assert.doesNotMatch(message, /claim_next_task|One-shot session:/);
  if (!claude) {
    assert.match(context, /# Team/);
    assert.doesNotMatch(context, /claim_next_task/);
    assert.equal(message.split('inbox and routed mentions. ')[1], prompt(id));
    assert.ok(!args.includes('--disallowedTools'));
    return;
  }
  assert.match(message, /# Team/);
  assert.equal(message.trim().split(/\r?\n/).at(-1), prompt(id));
  const i = args.indexOf('--disallowedTools');
  assert.notEqual(i, -1);
  assert.deepEqual(args.slice(i + 1, i + 1 + disallowed.length), disallowed);
  assert.match(args[i + 1 + disallowed.length], /^--/);
}

function workerArgs(engine) {
  const sh = engine === bash;
  const script = fs.readFileSync(path.join(scripts, sh ? 'moe-agent.sh' : 'moe-agent.ps1'), 'utf8');
  const from = script.indexOf(sh ? '        MODEL_ARGS=()' : '        $modelArgs = @()');
  const to = script.indexOf(sh ? '# Prompt-cache stability.' : '# The taskless launch decision', from);
  assert.ok(from >= 0 && to > from);
  const block = script.slice(from, to);
  const code = sh ? `ROLE=worker CLI_TYPE=claude ITER_MODEL=test\n${block}\nprintf '%s\\n' "\${MODEL_ARGS[@]}"`
    : `$ErrorActionPreference='Stop'; $Role='worker'; $iterModel='test'\n${block}\n$modelArgs`;
  const args = sh ? ['-c', code] : ['-NoProfile', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')];
  return execFileSync(engine, args, { env: clean, encoding: 'utf8' }).trim().split(/\r?\n/);
}

if (process.argv[2] === 'cli') fakeCli(process.argv.slice(3));
else describe('Excellence', { concurrency: 4 }, () => {
  for (const engine of win ? [bash, 'powershell.exe', 'pwsh.exe'] : [bash]) {
    test(`${engine} Claude worker keeps its tools`, () => {
      assert.deepEqual(workerArgs(engine), ['--model', 'test']);
    });
    for (const row of engine === 'pwsh.exe' ? cases.slice(0, 1) : cases) {
      test(`${engine} ${row.cli} ${row.name}`, async t => {
        const { calls, stdout } = await launch(t, engine, row);
        const relevant = calls.filter(c => /^(create_team|join_team|cli|deregister_worker|claim_next_task|chat_join|chat_wait|get_pending_questions)$/.test(c.tool));
        assert.deepEqual(relevant.map(c => c.tool), ['create_team', 'join_team', 'cli', 'deregister_worker']);
        assert.deepEqual(relevant[0].args, { name: 'Excellence' });
        const id = relevant[1].args.workerId;
        assert.equal(relevant[1].args.teamId, 'team-smoke');
        if (engine === 'pwsh.exe') assert.match(id, /^excellence-[a-f0-9]{8}$/);
        else assert.equal(id, workerId);
        assert.equal(relevant[3].args.workerId, id);
        assert.doesNotMatch(stdout, /Suggested first call: moe\.claim_next_task/);
        if (row.fail) assert.match(stdout, /CLI exited 7 .*Not retrying\./);
        const args = relevant[2].args;
        if (row.cli === 'copilot') {
          assert.ok(args.includes('--reasoning-effort'));
          return;
        }
        const claude = row.cli === 'claude';
        assert.equal(args.includes(claude ? '--print' : 'exec'), !claude || !!row.fail);
        const i = args.indexOf(claude ? '--model' : '-m');
        assert.notEqual(i, -1);
        assert.equal(args[i + 1], row.pin ?? row.model ?? 'claude-opus-5-6');
        checkPrompt(relevant[2], claude, id);
        assert.doesNotMatch(stdout, /Starting .* with auto-claim/);
      });
    }
  }
});
