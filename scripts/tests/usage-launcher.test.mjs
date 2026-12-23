import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const scripts = fileURLToPath(new URL('scripts/', root));
const source = ext => readFileSync(new URL(`scripts/moe-agent.${ext}`, root), 'utf8').replaceAll('\r\n', '\n');
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const engines = process.platform === 'win32'
  ? [['ps1', 'powershell.exe'], ['ps1', 'pwsh.exe'], ['sh', 'C:/Program Files/Git/bin/bash.exe']]
  : [['sh', '/bin/bash']];
function between(text, from, to) {
  const a = text.indexOf(from); const b = text.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `missing implementation boundary: ${from}`);
  return text.slice(a, b);
}
// The launcher's own Git guard, cut from its source with empty guard state (the non-Git
// project path), so a cut launch line runs as the launcher has it and passes straight through.
const guard = (ext, text) => ext === 'ps1'
  ? `$script:AgentGitGuard=$null\n${between(text, 'function Invoke-MoeGuardedCommand {', 'function Remove-MoeAgentGitGuard')}\n`
  : `AGENT_GIT_GUARD_ENV=()\n${between(text, 'agent_git_exec() (', '\n)\n')}\n)\n`;
// The CLI exit guard the ps1 Codex exec block arms and stops, with the hash it names its type by.
const exitGuard = text => `${between(text, 'function Get-MoeSha256Hex(', '\n}\n')}\n}\n${between(text, '# CLI exit guard (codex exec).', '# End CLI exit guard.')}\n`;
function run(t, ext, engine, body, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'moe usage launcher '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = source(ext);
  const block = between(text, ext === 'ps1' ? 'function Start-MoeUsageReceipt' : 'start_moe_usage_receipt() {',
    ext === 'ps1' ? '# End usage receipt helpers.' : '# End usage receipt helpers.');
  const setup = ext === 'ps1' ? `\ufeff$ErrorActionPreference='Stop'\n$global:OutputEncoding=[Text.UTF8Encoding]::new($false)\n[Console]::OutputEncoding=$global:OutputEncoding\n$projectPath=$env:MOE_TEST_DIR\n$promptCacheHelper=Join-Path $env:MOE_TEST_SCRIPTS 'prompt-cache.mjs'\n$preflightTaskId='task-A'\n$WorkerId='worker-A'\n$Role='worker'\n$script:MoeAttemptId='attempt-A'\n$resolvedModel='claude-opus-5-6'\n`
    : `set -e\nPROJECT=${quote(dir.replaceAll('\\', '/'))}\nSCRIPT_DIR=${quote(scripts.replaceAll('\\', '/'))}\nPROMPT_CACHE_HELPER="$SCRIPT_DIR/prompt-cache.mjs"\nNODE_CMD=${quote(process.execPath.replaceAll('\\', '/'))}\nPYTHON_CMD=${process.platform === 'win32' ? 'python' : 'python3'}\nPREFLIGHT_TASK_ID=task-A\nWORKER_ID=worker-A\nROLE=worker\nMOE_ATTEMPT_ID=attempt-A\nRESOLVED_MODEL=claude-opus-5-6\n`;
  const script = path.join(dir, `run.${ext}`);
  writeFileSync(script, setup + guard(ext, text) + block + '\n' + body);
  const fake = path.join(dir, 'fake-provider.mjs');
  if (options.fakeSource) writeFileSync(fake, options.fakeSource);
  if (options.blockLogs) writeFileSync(path.join(dir, 'logs'), 'occupied');
  // Each row starts about five node processes serially; Windows power-notification handling makes node instances on the host wait for one another.
  const result = spawnSync(engine, ext === 'ps1' ? ['-NoProfile', '-File', script] : [script.replaceAll('\\', '/')], {
    encoding: 'utf8', timeout: 120000, env: { ...process.env, MOE_TEST_DIR: dir, MOE_TEST_SCRIPTS: scripts,
      MOE_TEST_FAKE: fake, MOE_TEST_NODE: process.execPath,
      MOE_USAGE_REPORTING: 'on', MOE_CODEX_REASONING_EFFORT: '',
      MOE_USAGE_RECEIPT_FILE: path.join(dir, 'STALE_RECEIPT'), MOE_USAGE_CONTEXT_JSON: '{"taskId":"STALE_TASK"}', ...options.env },
  });
  assert.equal(result.status, 0, `${result.error ?? ''}${result.stdout}${result.stderr}`);
  const logs = path.join(dir, 'logs/moe-usage');
  let receipts = [];
  try { receipts = readdirSync(logs).flatMap(file => readFileSync(path.join(logs, file), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)); }
  catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  return { ...result, receipts, dir };
}

// The fake CLI records the receipt pair it inherited, then runs a fixture usage
// helper as its own child: the task-03418dc2 path, which appends to whatever
// receipt it inherits. The wrapper's own rows must still land, and only those.
const cliPrelude = provider => `import { spawnSync as moeSpawn } from 'node:child_process';
import { writeFileSync as moeWrite } from 'node:fs';
import moePath from 'node:path';
moeWrite(moePath.join(process.env.MOE_TEST_DIR, 'cli-env.json'), JSON.stringify({ receipt: process.env.MOE_USAGE_RECEIPT_FILE ?? null, context: process.env.MOE_USAGE_CONTEXT_JSON ?? null }));
moeSpawn(process.execPath, [moePath.join(process.env.MOE_TEST_SCRIPTS, 'prompt-cache.mjs'), 'usage-start', '${provider}'], { stdio: 'ignore' });
`;
const cliEnv = dir => JSON.parse(readFileSync(path.join(dir, 'cli-env.json'), 'utf8'));
const NO_PAIR = { receipt: null, context: null };
const claudeFake = withResult => `${cliPrelude('claude')}import assert from 'node:assert/strict';
const args=process.argv.slice(2);
assert.equal(args[args.indexOf('--model')+1], 'claude-opus-5-6');
assert.equal(args[args.indexOf('--effort')+1], 'max');
${withResult ? `console.log(JSON.stringify({type:'result',subtype:'success',session_id:'session-fixture',uuid:'result-fixture',usage:{input_tokens:100,cache_read_input_tokens:900,cache_creation_input_tokens:0,output_tokens:80}}));` : ''}
process.exitCode=23;`;
// The launcher's real claude launch, cut from its source; print selects -p or the TUI.
function claudeLaunch(ext, print) {
  const text = source(ext);
  if (ext === 'ps1') {
    const parser = between(text, '            $parseStreamJson = {', '            # Usage receipt launch boundary.');
    const pipeline = between(text, '            # Usage receipt launch boundary.', '\n        }\n    }\n\n    Remove-MoeAgentGitGuard');
    return `function Start-HeartbeatSidecar {}\nfunction Stop-HeartbeatSidecar {}\n$Command=$env:MOE_TEST_NODE\n$CommandArgs=@($env:MOE_TEST_FAKE)\n$modelArgs=@('--model',$resolvedModel)\n$iterEffort='max'\n$printArgs=${print ? "@('--print')" : '@()'}\n$cacheArgs=@()\n$accountArgs=@()\nfunction Set-MoeAccountEnv {}\nfunction Restore-MoeAccountEnv {}\n$usePrintMode=$${print}\n$userPromptForCli='pointer'\n${parser}\n${pipeline}\nWrite-Output "CHILD_EXIT=$script:CliExitCode"`;
  }
  const from = text.lastIndexOf('        LAUNCH_SKIPPED=false');
  assert.ok(from > 0);
  const pipeline = between(text.slice(from), '        LAUNCH_SKIPPED=false', '\n    fi\n\n    if [ -n "${AGENT_GIT_GUARD_ROOT:-}" ]');
  return `COMMAND_BIN="$MOE_TEST_NODE"\nCOMMAND_ARGV=("$MOE_TEST_FAKE")\nMODEL_ARGS=(--model "$RESOLVED_MODEL")\nITER_EFFORT=max\nPRINT_ARGS=(${print ? '--print' : ''})\nCACHE_ARGS=()\nACCOUNT_ARGS=()\napply_account_env() { :; }\nCLI_TYPE=claude\nAUTO_CLAIM=true\nPROMPT=pointer\nSTREAM_JSON_PARSER='import sys; sys.stdout.write(sys.stdin.read())'\n${pipeline}\nprintf 'CHILD_EXIT=%s' "$CLI_EXIT_CODE"`;
}

for (const [ext, engine] of engines) {
  test(`${engine}: usage metadata is fresh for each task and resume`, t => {
    // CHILD_ENV is what any later wrapper child (the post-flight gate included) inherits.
    const body = ext === 'ps1' ? `$global:LASTEXITCODE=23\nStart-MoeUsageReceipt 'claude' 'headless'\nWrite-Output "SAVED_EXIT=$LASTEXITCODE"\nWrite-Output "CHILD_ENV=[$($env:MOE_USAGE_RECEIPT_FILE)][$($env:MOE_USAGE_CONTEXT_JSON)]"\nStart-MoeUsageReceipt 'claude' 'interactive'\n$preflightTaskId='task-B'\n$script:MoeAttemptId=$null\nStart-MoeUsageReceipt 'codex' 'headless'`
      : `start_moe_usage_receipt claude headless\n"$NODE_CMD" -e 'console.log("CHILD_ENV=[" + (process.env.MOE_USAGE_RECEIPT_FILE ?? "") + "][" + (process.env.MOE_USAGE_CONTEXT_JSON ?? "") + "]")'\nstart_moe_usage_receipt claude interactive\nPREFLIGHT_TASK_ID=task-B\nMOE_ATTEMPT_ID=''\nstart_moe_usage_receipt codex headless`;
    const r = run(t, ext, engine, body);
    assert.match(r.stdout, /CHILD_ENV=\[\]\[\]/);
    assert.equal(r.receipts.length, 3);
    assert.equal(new Set(r.receipts.map(receipt => receipt.launchId)).size, 3);
    const claude = r.receipts.filter(receipt => receipt.provider === 'claude');
    assert.equal(claude.length, 2);
    assert.deepEqual(claude.map(receipt => receipt.launchMode).sort(), ['headless', 'interactive']);
    for (const receipt of claude) {
      assert.equal(receipt.taskId, 'task-A'); assert.equal(receipt.attemptId, 'attempt-A');
      assert.equal(receipt.requestedModel, 'claude-opus-5-6'); assert.equal(receipt.requestedEffort, 'max');
      assert.equal(receipt.coverage, 'pending'); assert.equal(receipt.usage.totalTokens, null);
    }
    const codex = r.receipts.find(receipt => receipt.provider === 'codex');
    assert.equal(codex.taskId, 'task-B'); assert.equal(codex.attemptId, null);
    assert.equal(codex.requestedModel, null); assert.equal(codex.requestedEffort, 'xhigh');
    if (ext === 'ps1') assert.match(r.stdout, /SAVED_EXIT=23/);
    assert.doesNotMatch(JSON.stringify(r.receipts), /STALE/);
  });
  test(`${engine}: headless Claude receives the complete overflow prompt on stdin`, t => {
    const prefix = 'A "quoted" \u03a9 task\n';
    const setup = ext === 'ps1'
      ? "[Console]::InputEncoding=[Text.UTF8Encoding]::new($true)\n$promptViaStdin=$true\n$claimPrompt=$env:MOE_TEST_TEXT + ('x' * 142000)\n$sessionContextFile=Join-Path $env:MOE_TEST_DIR 'context.md'\n[IO.File]::WriteAllText($sessionContextFile,$claimPrompt)\n"
      : `PROMPT_OVERFLOW_FILE="$MOE_TEST_DIR/context.md"\n"$MOE_TEST_NODE" -e 'require("fs").writeFileSync(process.argv[1],process.env.MOE_TEST_TEXT+"x".repeat(142000))' "$PROMPT_OVERFLOW_FILE"\n`;
    const fakeSource = `import fs from 'node:fs';
      fs.writeFileSync(process.env.MOE_TEST_DIR+'/delivered',fs.readFileSync(0));
      process.exitCode=process.argv.includes('pointer') ? 17 : 23;`;
    const r = run(t, ext, engine, setup + claudeLaunch(ext, true), {
      fakeSource, env: { MOE_TEST_TEXT: prefix },
    });
    assert.match(r.stdout, /CHILD_EXIT=23/);
    assert.equal(readFileSync(path.join(r.dir,'delivered'),'utf8').replace(/\r?\n$/, ''), prefix + 'x'.repeat(142000));
  });
  test(`${engine}: interactive usage counts each provider message once and excludes sidechains`, t => {
    const fakeSource = `${cliPrelude('claude')}import fs from 'node:fs';
      const args = process.argv.slice(2);
      const id = args[args.indexOf('--session-id')+1];
      const dir = moePath.join(process.env.MOE_TEST_DIR,'account','projects','encoded-project');
      fs.mkdirSync(dir,{recursive:true});
      const row = { sessionId:id, type:'assistant', message:{id:'msg_A', model:'claude-test',
        usage:{input_tokens:2,cache_read_input_tokens:31,cache_creation_input_tokens:11,output_tokens:7}}};
      const rows=[row,row,{...row,isSidechain:true,message:{...row.message,id:'msg_child'}}];
      fs.writeFileSync(moePath.join(dir,id+'.jsonl'),rows.map(x=>JSON.stringify(x)).join('\\n')+'\\n');
      process.exitCode=23;`;
    const setup = ext === 'ps1'
      ? "$env:CLAUDE_CONFIG_DIR=Join-Path $env:MOE_TEST_DIR 'account'\n"
      : 'export CLAUDE_CONFIG_DIR="$MOE_TEST_DIR/account"\n';
    const r = run(t, ext, engine, setup + claudeLaunch(ext, false), { fakeSource });
    assert.match(r.stdout, /CHILD_EXIT=23/);
    assert.deepEqual(cliEnv(r.dir), NO_PAIR);
    assert.equal(r.receipts.length, 2);
    assert.equal(r.receipts[1].sessionId, r.receipts[0].launchId);
    assert.equal(r.receipts[1].usage.totalTokens, 51);
    assert.equal(r.receipts[1].outcome, 'unknown');
  });
  test(`${engine}: disabled reporting clears inherited receipt metadata`, t => {
    const body = ext === 'ps1' ? `Start-MoeUsageReceipt 'claude' 'headless'\nif ($env:MOE_USAGE_RECEIPT_FILE -or $env:MOE_USAGE_CONTEXT_JSON) { throw 'stale metadata' }`
      : `start_moe_usage_receipt claude headless\n[ -z "\${MOE_USAGE_RECEIPT_FILE:-}" ] && [ -z "\${MOE_USAGE_CONTEXT_JSON:-}" ]`;
    const r = run(t, ext, engine, body, { env: { MOE_USAGE_REPORTING: 'off' } });
    assert.equal(r.receipts.length, 0);
  });
  test(`${engine}: receipt setup failure cannot stop provider work or leak paths`, t => {
    const body = ext === 'ps1' ? `Start-MoeUsageReceipt 'claude' 'headless'\nWrite-Output 'PROVIDER_STILL_RUNS'`
      : `start_moe_usage_receipt claude headless\nprintf 'PROVIDER_STILL_RUNS'`;
    const r = run(t, ext, engine, body, { blockLogs: true });
    assert.equal(r.receipts.length, 0);
    assert.match(r.stdout, /PROVIDER_STILL_RUNS/);
    assert.doesNotMatch(r.stderr, /occupied|usage launcher|ENOENT|ENOTDIR/);
  });
  test(`${engine}: interactive Claude launch keeps the receipt from the CLI and its child`, t => {
    const r = run(t, ext, engine, claudeLaunch(ext, false), { fakeSource: claudeFake(false) });
    assert.match(r.stdout, /CHILD_EXIT=23/);
    assert.deepEqual(cliEnv(r.dir), NO_PAIR);
    assert.equal(r.receipts.length, 2);
    assert.equal(r.receipts[1].coverage, 'missing');
    assert.equal(r.receipts[0].coverage, 'pending');
    assert.equal(r.receipts[0].launchMode, 'interactive');
  });
  for (const withResult of [true, false]) {
    test(`${engine}: real Claude launch ${withResult ? 'records cumulative usage' : 'keeps missing usage unknown'} and preserves child exit`, t => {
      const r = run(t, ext, engine, claudeLaunch(ext, true), { fakeSource: claudeFake(withResult) });
      assert.match(r.stdout, /CHILD_EXIT=23/);
      assert.deepEqual(cliEnv(r.dir), NO_PAIR);
      // pending + reported/missing: the CLI's child appended nothing.
      assert.equal(r.receipts.length, 2);
      assert.equal(r.receipts[0].coverage, 'pending');
      assert.equal(r.receipts[1].coverage, withResult ? 'reported' : 'missing');
      assert.equal(r.receipts[1].usage.totalTokens, withResult ? 1080 : null);
      assert.equal(r.receipts[0].launchId, r.receipts[1].launchId);
    });
    test(`${engine}: real Codex launch ${withResult ? 'records each completed turn' : 'keeps missing usage unknown'} and preserves child exit`, t => {
      const text = source(ext);
      const fakeSource = `${cliPrelude('codex')}import assert from 'node:assert/strict';
assert.ok(process.argv.includes('--json'));
assert.ok(process.argv.includes('exec'));
${withResult ? `console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1000,cached_input_tokens:900,output_tokens:80}}));` : ''}
process.exitCode=23;`;
      let body;
      if (ext === 'ps1') {
        const pipeline = between(text, "                Start-MoeUsageReceipt 'codex' 'headless'", '            } else {');
        body = `$Command=$env:MOE_TEST_NODE\n$CommandArgs=@($env:MOE_TEST_FAKE)\n$codexSeatArgs=@()\n$codexExecOverrides=@()\n$codexSandboxArgs=@()\n$shortPrompt='pointer'\n${exitGuard(text)}${pipeline}\nWrite-Output "CHILD_EXIT=$script:CliExitCode"`;
      } else {
        const pipeline = between(text, '            start_moe_usage_receipt codex headless', '            set -e');
        body = `COMMAND_BIN="$MOE_TEST_NODE"\nCOMMAND_ARGV=("$MOE_TEST_FAKE")\nCODEX_SEAT_INSTRUCTIONS_FILE=stable\nCODEX_EXEC_OVERRIDES=()\nCODEX_SANDBOX_ARGS=()\nSHORT_PROMPT=pointer\n${pipeline}\nprintf 'CHILD_EXIT=%s' "$CLI_EXIT_CODE"`;
      }
      const r = run(t, ext, engine, body, { fakeSource });
      assert.match(r.stdout, /CHILD_EXIT=23/);
      assert.deepEqual(cliEnv(r.dir), NO_PAIR);
      // pending + reported/missing: the CLI's child appended nothing.
      assert.equal(r.receipts.length, 2);
      assert.equal(r.receipts[0].coverage, 'pending');
      assert.equal(r.receipts[1].coverage, withResult ? 'reported' : 'missing');
      assert.equal(r.receipts[1].usage.totalTokens, withResult ? 1080 : null);
      assert.equal(r.receipts[0].launchId, r.receipts[1].launchId);
      assert.equal(r.receipts[0].requestedEffort, 'xhigh');
    });
    for (const pin of (withResult ? [true, false] : [false])) test(`${engine}: Codex ${pin ? 'operator pins override hints' : withResult ? 'applies task model and effort' : 'pins default effort without hints'}`, t => {
      const text = source(ext);
      const hint = withResult;
      const pinned = hint && pin;
      const fakeSource = `import assert from 'node:assert/strict';
const a=process.argv.slice(2);
${pinned ? `assert.equal(a[a.indexOf('-m')+1], 'gpt-6.3-astra'); assert.ok(a.includes('model_reasoning_effort=ultra'));`
    : hint ? `assert.equal(a[a.indexOf('-m')+1], 'gpt-6.1-sol'); assert.ok(a.includes('model_reasoning_effort=medium'));`
    : `assert.ok(!a.includes('-m')); assert.ok(a.includes('model_reasoning_effort=xhigh'));`}
process.exitCode=23;`;
      let body;
      if (ext === 'ps1') {
        const hintBlock = between(text, '            # Per-task model/effort (launch.codex hint).', '            if (-not $moeLaunchInteractive) {');
        const pipeline = between(text, "                Start-MoeUsageReceipt 'codex' 'headless'", '            } else {');
        body = `$Command=$env:MOE_TEST_NODE\n$CommandArgs=@($env:MOE_TEST_FAKE)\n$codexSeatArgs=@()\n$codexExecOverrides=@()\n$codexSandboxArgs=@()\n$shortPrompt='pointer'\n$explicitModel='${pinned ? 'gpt-6.3-astra' : ''}'\n$taskLaunchTier='${hint ? 'light' : ''}'\n$taskLaunchCodexModel='${hint ? 'gpt-6.1-sol' : ''}'\n$taskLaunchCodexEffort='${hint ? 'medium' : ''}'\n${hintBlock}\n${exitGuard(text)}${pipeline}\nWrite-Output "CHILD_EXIT=$script:CliExitCode"`;
      } else {
        const hintBlock = between(text, '        # Per-task model/effort (launch.codex hint).', '        if [ "$LAUNCH_INTERACTIVE" != true ]; then');
        const pipeline = between(text, '            start_moe_usage_receipt codex headless', '            set -e');
        body = `COMMAND_BIN="$MOE_TEST_NODE"\nCOMMAND_ARGV=("$MOE_TEST_FAKE")\nCODEX_SEAT_INSTRUCTIONS_FILE=stable\nCODEX_EXEC_OVERRIDES=()\nCODEX_SANDBOX_ARGS=()\nSHORT_PROMPT=pointer\nEXPLICIT_MODEL=${pinned ? 'gpt-6.3-astra' : ''}\nTASK_LAUNCH_TIER=${hint ? 'light' : ''}\nTASK_LAUNCH_CODEX_MODEL=${hint ? 'gpt-6.1-sol' : ''}\nTASK_LAUNCH_CODEX_EFFORT=${hint ? 'medium' : ''}\n${hintBlock}\n${pipeline}\nprintf 'CHILD_EXIT=%s' "$CLI_EXIT_CODE"`;
      }
      const r = run(t, ext, engine, body, { fakeSource, env: { MOE_CODEX_REASONING_EFFORT: pinned ? 'ultra' : '' } });
      assert.match(r.stdout, /CHILD_EXIT=23/);
      if (hint && !pinned) assert.match(r.stdout, /Task tier: light \(model gpt-6\.1-sol, effort medium\)/);
      assert.equal(r.receipts[0].requestedModel ?? null, pinned ? 'gpt-6.3-astra' : hint ? 'gpt-6.1-sol' : null);
      assert.equal(r.receipts[0].requestedEffort, pinned ? 'ultra' : hint ? 'medium' : 'xhigh');
    });
  }
}

// Exercise the real CLI invocation and the wrapper's environment boundary in both modes.
for (const [ext, engine] of engines) for (const mode of ['interactive', 'headless']) {
  test(`${engine}: leased Codex ${mode} isolates its login and pins maximum task effort`, t => {
    const text = source(ext);
    const fakeSource = `import assert from 'node:assert/strict';
import path from 'node:path';
const args = process.argv.slice(2);
assert.equal(path.resolve(process.env.CODEX_HOME), path.join(process.env.MOE_TEST_DIR, 'seat'));
for (const key of ['CODEX_API_KEY','OPENAI_API_KEY','CODEX_ACCESS_TOKEN','OPENAI_BASE_URL','CODEX_SQLITE_HOME','CODEX_THREAD_ID']) assert.equal(process.env[key], undefined, key);
assert.equal(args.includes('exec'), ${mode === 'headless'});
assert.ok(args.includes('cli_auth_credentials_store=file'));
assert.ok(args.includes('--no-daemon'));
assert.equal(args[args.indexOf('-m')+1], 'gpt-6.3-astra');
assert.deepEqual(args.filter(x => x.startsWith('model_reasoning_effort=')), ['model_reasoning_effort=max']);
console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'usage limit reached' } }));
process.exitCode=23;`;
    let body;
    if (ext === 'ps1') {
      const account = between(text, 'function Set-MoeAccountEnv {', '# Sends the latest usage sample');
      const args = between(text, '            # Per-task model/effort (launch.codex hint).', '            if (-not $moeLaunchInteractive) {');
      const pipeline = mode === 'interactive'
        ? between(text, "                Start-MoeUsageReceipt 'codex' 'interactive'", '\n            }')
        : between(text, "                Start-MoeUsageReceipt 'codex' 'headless'", '\n            } else {');
      body = `${account}\n${exitGuard(text)}
$Command=$env:MOE_TEST_NODE
$CommandArgs=@($env:MOE_TEST_FAKE)
$cliType='codex'
$script:AccountLeasedId='codex.1'
$script:AccountLeasedDir=Join-Path $projectPath 'seat'
$script:AccountSampleFile=Join-Path $projectPath 'sample.json'
$codexSeatArgs=@(); $codexExecOverrides=@(); $codexSandboxArgs=@()
$shortPrompt='pointer'; $taskLaunchTier='heavy'; $taskLaunchCodexModel='gpt-6.3-astra'; $taskLaunchCodexEffort='max'
Set-MoeAccountEnv
try {
${args}
${pipeline}
} finally { Restore-MoeAccountEnv }
Write-Output "CHILD_EXIT=$script:CliExitCode PARENT=$env:CODEX_HOME/$env:OPENAI_API_KEY"`;
    } else {
      const args = between(text, '        # Per-task model/effort (launch.codex hint).', '        if [ "$LAUNCH_INTERACTIVE" != true ]; then');
      const pipeline = between(text, '            start_moe_usage_receipt codex ' + mode, '            set -e');
      body = `COMMAND_BIN="$MOE_TEST_NODE"
COMMAND_ARGV=("$MOE_TEST_FAKE")
CLI_TYPE=codex ACCOUNT_LEASED_ID=codex.1 ACCOUNT_LEASED_DIR="$PROJECT/seat" ACCOUNT_SAMPLE_FILE="$PROJECT/sample.json"
CODEX_SEAT_INSTRUCTIONS_FILE=stable; CODEX_EXEC_OVERRIDES=(); CODEX_SANDBOX_ARGS=(); SHORT_PROMPT=pointer
TASK_LAUNCH_TIER=heavy TASK_LAUNCH_CODEX_MODEL=gpt-6.3-astra TASK_LAUNCH_CODEX_EFFORT=max
${args}
${pipeline}
printf 'CHILD_EXIT=%s PARENT=%s/%s' "$CLI_EXIT_CODE" "$CODEX_HOME" "$OPENAI_API_KEY"`;
    }
    const result = run(t, ext, engine, body, { fakeSource, env: { CODEX_HOME: 'original', CODEX_API_KEY: 'x',
      OPENAI_API_KEY: 'parent', CODEX_ACCESS_TOKEN: 't', OPENAI_BASE_URL: 'url', CODEX_SQLITE_HOME: 'db', CODEX_THREAD_ID: 'thread' } });
    assert.match(result.stdout, /CHILD_EXIT=23 PARENT=original\/parent/, result.stderr);
    assert.equal(result.receipts[0].requestedEffort, 'max');
    if (mode === 'headless') assert.deepEqual(JSON.parse(readFileSync(path.join(result.dir, 'sample.json'), 'utf8')),
      { accountId: 'codex.1', windows: {}, refused: true });
  });
}

for (const [ext, engine] of engines) if (ext === 'ps1') {
  test(`${engine}: shared account setup restores Claude credentials and leaves Codex alone`, t => {
    const text = source(ext);
    const body = `${between(text, '$moeAccountChildEnvDrop = @(', '# One line from moe-account-lease')}
${between(text, 'function Set-MoeAccountEnv {', '# Sends the latest usage sample')}
$cliType='claude'
$script:AccountLeasedId='acct-1'
$script:AccountLeasedDir='lease'
$script:AccountSampleFile='sample'
foreach ($name in $moeAccountChildEnvDrop) { [Environment]::SetEnvironmentVariable($name, 'previous') }
Set-MoeAccountEnv
try {
    foreach ($name in $moeAccountChildEnvDrop) { if ($null -ne [Environment]::GetEnvironmentVariable($name)) { throw $name } }
    if ($env:CLAUDE_CONFIG_DIR -ne 'lease' -or $env:MOE_ACCOUNT_ID -ne 'acct-1' -or $env:MOE_ACCOUNT_SAMPLE_FILE -ne 'sample') { throw 'Claude binding' }
    if ($env:CODEX_HOME -ne 'codex-home' -or $env:OPENAI_API_KEY -ne 'codex-key') { throw 'Codex changed' }
} finally { Restore-MoeAccountEnv }
foreach ($name in $moeAccountChildEnvDrop) { if ([Environment]::GetEnvironmentVariable($name) -ne 'previous') { throw $name } }
if ($env:CLAUDE_CONFIG_DIR -ne 'personal' -or $env:MOE_ACCOUNT_ID -ne 'original' -or $env:MOE_ACCOUNT_SAMPLE_FILE -ne 'before') { throw 'Claude restore' }
`;
    run(t, ext, engine, body, { env: { CLAUDE_CONFIG_DIR: 'personal', MOE_ACCOUNT_ID: 'original',
      MOE_ACCOUNT_SAMPLE_FILE: 'before', CODEX_HOME: 'codex-home', OPENAI_API_KEY: 'codex-key' } });
  });
}
