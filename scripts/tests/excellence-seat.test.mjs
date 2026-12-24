import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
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
  if (args.at(-1) === 'app-server') return fakeAppServer();
  // Read Codex's private file before the wrapper removes it. Git Bash leaves a
  // POSIX path alone when embedded in a sentence, unlike a standalone argument.
  let file = args.at(-1)?.match(/^First read the private session context file at (.+?)\. It contains/)?.[1];
  if (win && file?.startsWith('/')) file = execFileSync(bash, ['-c', 'cygpath -w "$1"', '_', file], { encoding: 'utf8' }).trim();
  const context = file && fs.readFileSync(file, 'utf8');
  fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ tool: 'cli', args, context }) + '\n');
  if (args.includes('--reasoning-effort')) console.error('model does not support reasoning effort configuration');
  process.exitCode = Number(process.env.FAKE_EXIT);
}

// The replies of codex 0.180's app-server to the launcher's folder-trust question.
function fakeAppServer() {
  assert.ok(process.argv.includes('features.plugins=false'), 'a short run must not start the plugin sync');
  createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line);
    fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ tool: 'app-server', method, params }) + '\n');
    if (id == null) return;
    const project = { name: { type: 'project' }, ...(process.env.FAKE_TRUST === 'untrusted' && { disabledReason: 'fixture' }) };
    const layers = [{ name: { type: 'user' } }, ...(process.env.FAKE_TRUST === 'no .codex folder' ? [] : [project])];
    console.log(JSON.stringify(method === 'config/read' && process.env.FAKE_TRUST === 'error'
      ? { id, error: { code: -32600, message: 'fixture' } }
      : { id, result: method === 'config/read' ? { layers } : {} }));
  });
}

// `trust` is the fake app-server's answer, and opens the TUI.
async function launch(t, engine, { cli, fail, model, pin, role, trust }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-xa-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(root, 'repo');
  const sh = engine === bash;
  const exe = path.join(root, cli + (sh ? '' : trust ? '.cmd' : '.ps1'));
  const log = path.join(root, 'calls.jsonl');
  const env = {
    ...clean, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    MOE_PROXY_PATH: forward(path.join(scripts, 'tests', 'postflight-fake-proxy.js')),
    MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER: '1', MOE_ACCOUNT_ROTATION: 'off',
    MOE_DISABLE_HEARTBEAT: '1', MOE_DISABLE_ARGV_PROBE: '1', MOE_COPILOT_EFFORT: 'high',
    FAKE_CALL_LOG: log, FAKE_EXIT: fail ? '7' : '0', FAKE_SCRIPT: forward(source), FAKE_EXE: exe,
    FAKE_LAUNCHER: path.join(scripts, 'moe-agent.ps1'), FAKE_TRUST: trust ?? '',
  };
  if (cli === 'codex') {
    // No account config (or trust entry): Codex would only use argv for these settings.
    env.CODEX_HOME = path.join(root, '.codex');
    env.MOE_SERENA_PATH = forward(path.join(root, 'serena ü fixture.exe'));
    fs.writeFileSync(env.MOE_SERENA_PATH, '');
  }
  // TEMP may itself be inside a live control checkout. Never let the wrapper discover it.
  execFileSync('git', ['init', '-q', project], { env });
  fs.mkdirSync(path.join(project, '.moe'));
  fs.writeFileSync(path.join(project, '.moe', 'daemon.json'), '{}');
  fs.writeFileSync(path.join(project, '.moe', 'project.json'), JSON.stringify({
    id: 'proj-xa', name: 'fixture', settings: { models: { excellence: model } },
  }));
  fs.writeFileSync(exe, sh ? '#!/bin/sh\nexec node "$FAKE_SCRIPT" cli "$@"\n'
    : '& node $env:FAKE_SCRIPT cli @args\nexit $LASTEXITCODE\n', { mode: 0o755 });
  // npm's shim. On Windows the trust check runs it from Git Bash too, beside the sh one.
  if (win && trust) fs.writeFileSync(path.join(root, cli + '.cmd'), '@node "%FAKE_SCRIPT%" cli %*\r\n');
  let args;
  if (sh) {
    args = [forward(path.join(scripts, 'moe-agent.sh')), '--role', 'excellence', '--project', forward(project),
      '--command', forward(exe), '--worker-id', workerId, '--no-start-daemon', '--loop'];
    if (fail) args.push('--no-interactive');
    if (trust) args.push('--interactive');
    if (pin) args.push('--model', pin);
  } else {
    // A driver can pass an explicit false switch even on Windows PowerShell 5.1.
    const driver = path.join(root, 'driver.ps1');
    const seat = role ? `-Role ${role}` : engine === 'pwsh.exe' ? '-Role Excellence' : `-Role excellence -WorkerId ${workerId}`;
    const safety = role ? ' -AutoClaim:$false -NoLoop -Interactive:$false' : ' -Loop';
    fs.writeFileSync(driver, `$ErrorActionPreference = 'Stop'\n& $env:FAKE_LAUNCHER ${seat} -Project . -Command $env:FAKE_EXE -NoStartDaemon${safety}` +
      (fail ? ' -Interactive:$false' : trust ? ' -Interactive' : '') + (pin ? ' -Model ' + pin : '') + '\nexit $LASTEXITCODE\n');
    args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', driver];
  }
  const { stdout, stderr } = await promisify(execFile)(engine, args, { cwd: project, env, timeout: 150_000 });
  assert.ok(fs.existsSync(log), stdout + stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const codexConfig = cli === 'codex' ? fs.readFileSync(path.join(project, '.codex', 'config.toml'), 'utf8') : null;
  return { calls, stdout, codexConfig, project };
}

const cases = [
  { cli: 'claude', name: 'opens the TUI with the default model' },
  { cli: 'claude', name: 'does not retry a failed one-shot with the project model', model: 'project-model', fail: true },
  { cli: 'codex', name: 'uses exec with the operator pin and project overrides on an untrusted account', model: 'project-model', pin: 'pinned-model' },
  { cli: 'copilot', name: 'does not retry a rejected effort', fail: true },
];

function checkCodexOverrides(args, config) {
  const normalizeQuotes = value => value.replaceAll("'", '"');
  const overrides = args.filter((_, i) => args[i - 1] === '-c');
  const serena = config.match(/^\[mcp_servers\.serena\]\r?\ncommand = (.+)\r?\nargs = (.+)\r?\n/m);
  assert.ok(serena, 'the fixture must generate a Serena transport');
  assert.deepEqual(overrides.filter(arg => arg.startsWith('mcp_servers.serena=')).map(normalizeQuotes),
    [`mcp_servers.serena={command=${serena[1]},args=${serena[2]},default_tools_approval_mode="approve"}`]);
  const instructions = config.match(/^developer_instructions = """([\s\S]+?)"""/m);
  assert.ok(instructions, 'the fixture must generate developer instructions');
  assert.deepEqual(overrides.filter(arg => arg.startsWith('developer_instructions=')), [`developer_instructions=${instructions[1].trim()}`]);
  const fallback = config.match(/^project_doc_fallback_filenames = (.+)$/m);
  assert.ok(fallback, 'the fixture must generate fallback filenames');
  assert.deepEqual(overrides.filter(arg => arg.startsWith('project_doc_fallback_filenames=')).map(normalizeQuotes),
    [`project_doc_fallback_filenames=${fallback[1]}`]);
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

// The 12 editing tools also stand in --disallowedTools. Misspell them in one launcher's
// TOOL-evidence list alone: its parity check must report each of them, and nothing else.
const evidence = {
  'moe-agent.sh': /^SERENA_TOOLS = \([^)]*\)/gm,
  'moe-agent.ps1': /^.*\} elseif \(\$ToolName -match '\(\^\|__\)\(.*$/gm,
};

async function parityWithoutEvidence(t, engine, launcher) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-parity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const file of ['moe-agent.sh', 'moe-agent.ps1', 'tests/parity-check.sh', 'tests/parity-check.ps1',
    'tests/postflight.sh', 'tests/postflight.ps1', 'tests/postflight-fake-proxy.js']) {
    fs.cpSync(path.join(scripts, file), path.join(root, 'scripts', file));
  }
  const editors = disallowed.filter(tool => tool.startsWith('mcp__')).map(tool => tool.split('__')[2]);
  const target = path.join(root, 'scripts', launcher);
  const mutated = fs.readFileSync(target, 'utf8').replace(evidence[launcher],
    list => list.replace(new RegExp(`\\b(${editors.join('|')})\\b`, 'g'), '$&x'));
  for (const name of editors) assert.match(mutated, new RegExp(`mcp__serena__${name}\\b`));
  fs.writeFileSync(target, mutated);
  const sh = engine === bash;
  const check = path.join(root, 'scripts', 'tests', 'parity-check.' + (sh ? 'sh' : 'ps1'));
  const args = sh ? [forward(check)] : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', check];
  const failed = await promisify(execFile)(engine, args, { env: clean, timeout: 150_000 })
    .then(() => assert.fail('the parity check passed'), error => error);
  const lines = (failed.stdout + failed.stderr).split(/\r?\n/).filter(line => /^(PARITY FAIL:| {2}- )/.test(line));
  assert.deepEqual(lines.map(line => line.trim()).sort(), editors.map(name => sh
    ? `PARITY FAIL: Serena TOOL-tier tools '${name}' missing from: ${launcher}`
    : `- [Serena TOOL-tier tools] '${name}' is missing from ${launcher}`).sort());
  assert.equal(failed.code, 1);
}

if (process.argv[2] === 'cli') fakeCli(process.argv.slice(3));
else describe('Excellence', { concurrency: 4 }, () => {
  // Codex lists a project layer only for a folder with a .codex directory.
  test('codex-trust does not call a folder without a project layer trusted', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-trust-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const answer = execFileSync(process.execPath, [path.join(scripts, 'moe-account-lease.mjs'), 'codex-trust', root, source, 'cli'],
      { env: { ...clean, FAKE_CALL_LOG: path.join(root, 'calls.jsonl'), FAKE_TRUST: 'no .codex folder' }, encoding: 'utf8' });
    assert.equal(answer.trim(), 'unknown');
  });
  for (const engine of win ? [bash, 'powershell.exe', 'pwsh.exe'] : [bash]) {
    test(`${engine} Claude worker keeps its tools`, () => {
      assert.deepEqual(workerArgs(engine), ['--model', 'test']);
    });
    for (const launcher of Object.keys(evidence)) {
      test(`${engine} parity check reports Serena tools lost from the evidence list of ${launcher}`,
        t => parityWithoutEvidence(t, engine, launcher));
    }
    for (const row of engine === 'pwsh.exe' ? cases.slice(0, 1) : cases) {
      test(`${engine} ${row.cli} ${row.name}`, async t => {
        const { calls, stdout, codexConfig } = await launch(t, engine, row);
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
        if (row.cli === 'codex') {
          checkCodexOverrides(args, codexConfig);
          assert.ok(!calls.some(c => c.tool === 'app-server') && !/whether Codex trusts/.test(stdout), 'exec never asks about trust');
        }
        assert.equal(args.includes(claude ? '--print' : 'exec'), !claude || !!row.fail);
        const i = args.indexOf(claude ? '--model' : '-m');
        assert.notEqual(i, -1);
        assert.equal(args[i + 1], row.pin ?? row.model ?? 'claude-opus-5-6');
        checkPrompt(relevant[2], claude, id);
        assert.doesNotMatch(stdout, /Starting .* with auto-claim/);
      });
    }
    for (const trust of engine === 'pwsh.exe' ? [] : ['untrusted', 'trusted', 'error']) {
      test(`${engine} codex opens the TUI after the folder-trust answer: ${trust}`, async t => {
        const { calls, stdout, project } = await launch(t, engine, { cli: 'codex', trust });
        const asked = calls.filter(c => c.method === 'config/read').map(c => c.params);
        assert.deepEqual(asked.map(p => [p.includeLayers, fs.realpathSync.native(p.cwd)]), [[true, fs.realpathSync.native(project)]]);
        const tui = calls.findIndex(c => c.tool === 'cli');
        assert.ok(tui !== -1, 'the TUI launches');
        assert.ok(!calls[tui].args.includes('exec'));
        assert.equal(/\[WARN\]\S* MOE_CODEX_FOLDER_UNTRUSTED: The default Codex login does not trust /.test(stdout), trust === 'untrusted');
        assert.equal(/\[WARN\]\S* Could not check whether Codex trusts /.test(stdout), trust === 'error');
        const told = calls.filter(c => c.tool === 'chat_send' && /governors|MOE_CODEX/.test(JSON.stringify(c.args)));
        assert.equal(told.length, trust === 'untrusted' ? 1 : 0);
        for (const chat of told) {
          assert.equal(chat.args.channel, 'governors');
          assert.match(chat.args.content, new RegExp(`^@governors ${workerId}: MOE_CODEX_FOLDER_UNTRUSTED - The default Codex login does not trust .*repo\\. `));
          assert.doesNotMatch(chat.args.content, /\.codex/, 'never the account folder');
          assert.ok(calls.indexOf(chat) < tui, 'the message goes out before the TUI blocks the launcher');
        }
      });
    }
  }
  for (const [engine, role, prefix] of win ? [['powershell.exe', 'QA', 'qa'], ['pwsh.exe', 'Architect', 'architect']] : []) {
    test(`${engine} normalizes mixed-case ${role} worker IDs`, async t => {
      const { calls } = await launch(t, engine, { cli: 'claude', role });
      const joined = calls.filter(call => call.tool === 'join_team');
      assert.equal(joined.length, 1);
      assert.match(joined[0].args.workerId, new RegExp(`^${prefix}-[a-f0-9]{8}$`));
      assert.equal(calls.filter(call => call.tool === 'cli').length, 1);
    });
  }
});
