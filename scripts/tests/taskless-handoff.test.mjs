import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Execute the real prompt-building blocks, not a duplicated prompt fixture.
// Do not launch the full wrapper: that would contact a daemon and claim work.
const read = name => readFileSync(new URL(`../moe-agent.${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
function between(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing prompt boundaries: ${start} / ${end}`);
  return source.slice(from, to);
}
const ps = read('ps1');
const sh = read('sh');
// All of step 5: the fetch (moe_rpc is stubbed below) and the post-fetch region that held the
// context curation until cfd3803, so any curation reintroduced there stays under the
// comment-retention assertions.
const shContext = between(sh, '                # 5. Fetch context for the claimed task', '                # 6. Read task channel backlog');
const psContext = between(ps, '    $dynamicContext = ""', '    # -------- Pre-flight baseline');
const psBody = between(ps, '    $claimPromptBody = $null', '    $script:CliLaunchedAt = Get-Date');
// This fixture tests prompt rendering, not provisioning: psContext calls real wrapper helpers
// but excludes their definitions, so each reachable one gets a side-effect-free stand-in.
// Initialize-MoeWorktree (WT-04) keeps its signature; Test-MoeControlWorktreeMode (WT-13)
// answers $false because the fixture renders a shared-mode checkout.
const psStubs = `function Initialize-MoeWorktree([string]$TaskId, $Claim, $Context) {}
function Test-MoeControlWorktreeMode { $false }
`;
const shPrompt = between(sh, '    DYNAMIC_CONTEXT=""', '    # -------- Pre-flight landing: recovery');
// Codex has its own final directive selection after common prompt assembly.
// Exercise it too, since the fallback can replace a correct chat-only body.
const codexStart = '        # Build role-aware short prompt for Codex CLI argument';
const psCodex = `$codexUsesFileContext=[bool]$dynamicContext
$script:CodexSessionContextFile='fixture.md'
${between(ps, codexStart, '        # Last-resort argv guard')}
$claimPromptBody=$shortPrompt
`;
const shCodex = `CODEX_USES_FILE_CONTEXT=false; CODEX_SESSION_CONTEXT_FILE=fixture.md
if [ -n "$DYNAMIC_CONTEXT" ]; then CODEX_USES_FILE_CONTEXT=true; fi
${between(sh, '    # Compose final PROMPT', '    # -------- Single taskless launch decision')}
${between(sh, codexStart, '        # Per-task model/effort (launch.codex hint).')}
PROMPT_BODY="$SHORT_PROMPT"
`;
const windows = process.platform === 'win32';
// The planner budget is read from the environment; an operator's own value must
// not leak into the default-budget assertions.
const { MOE_ARCHITECT_TASKS_PER_SESSION: _operatorBudget, MOE_DISABLE_ACCOUNT_SWITCH_MOD: _operatorMod, ...baseEnv } = process.env;
const engines = windows
  ? [['bash', 'C:/Program Files/Git/bin/bash.exe'], ['powershell', 'powershell.exe'], ['pwsh', 'pwsh.exe']]
  : [['bash', '/bin/bash']];

// Run the real refusal, W/.moe guard and loop dispatch without a daemon or CLI.
// A second pass stands for a fresh claim of an unrelated, healthy task.
for (const [engine, executable] of engines) {
  test(`${engine}: a parked worktree skips the unsafe task without stopping the worker loop`, t => {
    const bash = engine === 'bash';
    const src = bash ? sh : ps;
    const stop = between(src, bash ? 'worktree_stop() {' : 'function Stop-MoeWorktreeSeat(', '\n}\n') + '\n}';
    const guard = between(src, bash ? '    if [ -e "$w/.moe" ]' : "    $dotMoe = Join-Path $W '.moe'", '\n}\n');
    const dispatch = between(src, '    # -------- Worktree provisioning', '    # REVIEW claims');
    const dir = mkdtempSync(path.join(tmpdir(), 'moe-blocked-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, '.moe'));
    const file = path.join(dir, bash ? 'check.sh' : 'check.ps1');
    writeFileSync(file, bash ? `set -e
ROLE=worker AUTO_CLAIM=true PREFLIGHT_OK=true WORKER_ID=worker-a LOOP_ENABLED=$1 added=$2 finish=false
PYTHON_CMD=${windows ? 'python' : 'python3'} RED='' NC='' YELLOW='' w=.
exec 3>&1
moe_rpc() { echo "$1" >&3; echo "$REPLY_JSON"; }
stop_heartbeat_sidecar() { :; }
${stop}
provision_worktree() {
    if [ "$PREFLIGHT_TASK_ID" = task-b ]; then return; fi
${guard}
}
for PREFLIGHT_TASK_ID in task-a task-b; do
${dispatch}
    echo "launch:$PREFLIGHT_TASK_ID"
done` : `\ufeff$ErrorActionPreference = 'Stop'
$Role = 'worker'; $AutoClaim = $preflightOk = $true; $WorkerId = 'worker-a'; $W = '.'
$loopEnabled = $args[0] -eq 'true'; $added = $args[1] -eq 'true'; $finish = $false
function Invoke-MoeRpc { param([string]$Tool) [Console]::WriteLine($Tool); $env:REPLY_JSON | ConvertFrom-Json }
function Stop-HeartbeatSidecar {}
${stop}
function Initialize-MoeWorktree {
    if ($preflightTaskId -eq 'task-b') { return }
${guard}
}
foreach ($preflightTaskId in 'task-a','task-b') {
${dispatch}
    "launch:$preflightTaskId"
}`);
    const handoff = { action: 'END_SESSION', workerId: 'worker-a', taskId: 'task-a' };
    const ok = { success: true, taskId: 'task-a', taskStatus: 'BLOCKED', workerStatus: 'IDLE', seatFreed: true, sessionHandoff: handoff };
    for (const [reply, loop, expected, added = false] of [
      [ok, true, 0], [ok, false, 1], [{ success: true }, true, 1],
      [ok, true, 1, true], [{ ...ok, workerStatus: 'CODING' }, true, 1],
      [{ ...ok, taskStatus: 'WORKING' }, true, 1], [{ ...ok, seatFreed: false }, true, 1],
      [{ ...ok, seatFreed: 'true' }, true, 1], [{ ...ok, taskId: 'task-b' }, true, 1],
      [{ ...ok, sessionHandoff: { ...handoff, workerId: 'worker-b' } }, true, 1],
    ]) {
      const args = bash ? ['--noprofile', '--norc', './check.sh'] : ['-NoProfile', '-NonInteractive', '-File', file];
      const r = spawnSync(executable, [...args, String(loop), String(added)], { encoding: 'utf8', cwd: dir, timeout: 20000,
        env: { ...baseEnv, REPLY_JSON: JSON.stringify(reply) } });
      const out = r.stdout + r.stderr;
      assert.equal(r.status, expected, out);
      assert.match(out, /MOE_WORKTREE_MOE_PRESENT/);
      assert.deepEqual(out.match(/^report_blocked$|^launch:.*$/gm), expected ? ['report_blocked'] : ['report_blocked', 'launch:task-b'], out);
    }
  });
}

function render(engine, executable, options = {}) {
  const o = { role: 'worker', cli: 'claude', interactive: false, loop: true, auto: true, claimed: false, noTask: true, resume: false, claimFailed: false, entryFailed: false, ...options };
  const bool = value => String(value);
  const sessionInteractive = o.sessionInteractive ?? o.interactive;
  // The wrapper only enables the selected provider's TUI, even when
  // the generic role default is interactive.
  const tui = cli => bool(cli === o.cli && sessionInteractive);
  let script;
  if (engine === 'bash') {
    const setup = `ROLE=${o.role}; CLI_TYPE=${o.cli}; WORKER_ID=worker-fixture
INTERACTIVE=${bool(o.interactive)}; CLAUDE_INTERACTIVE=${tui('claude')}; GROK_INTERACTIVE=${tui('grok')}
CODEX_INTERACTIVE=${tui('codex')}; GEMINI_INTERACTIVE=${tui('gemini')}; COPILOT_INTERACTIVE=${tui('copilot')}
LOOP_ENABLED=${bool(o.loop)}; AUTO_CLAIM=${bool(o.auto)}
${o.scriptDir ? `SCRIPT_DIR='${o.scriptDir.replaceAll('\\', '/')}'` : ''}
PREFLIGHT_OK=${bool(o.claimed)}; PREFLIGHT_NO_TASK=${bool(o.noTask)}
PREFLIGHT_IS_RESUME=${bool(o.resume)}; PREFLIGHT_TASK_ID=${o.claimed ? 'task-fixture' : ''}
PREFLIGHT_CLAIM_FAILED=${bool(o.claimFailed)}
GOVERNANCE_ENTRY_FAILED=${bool(o.entryFailed)}
PREFLIGHT_ROUTED_MENTIONS_COUNT=1; PREFLIGHT_ROUTED_MENTIONS_JSON='[{"content":"reply-fixture"}]'
PYTHON_CMD=${windows ? 'python' : 'python3'}; PREFLIGHT_CONTEXT=''; PREFLIGHT_TASK_CHANNEL=''
moe_rpc() { if [ "$1" = get_context ]; then printf '%s' "$MOE_FIXTURE_CONTEXT"; else return 1; fi; }
plan_progress_mark() { :; }
STATUSES='["WORKING"]'; PROJECT=/nonexistent-moe-prompt-fixture
`;
    script = setup + shContext + '\n' + shPrompt + (o.cli === 'codex' ? shCodex : '')
      + '\nprintf "\\036%s\\036%s" "$DYNAMIC_CONTEXT" "$PROMPT_BODY"';
  } else {
    const setup = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$Role='${o.role}'; $cliType='${o.cli}'; $WorkerId='worker-fixture'
$Interactive=$${bool(o.interactive)}; $grokInteractive=$${tui('grok')}
$codexInteractive=$${tui('codex')}; $geminiInteractive=$${tui('gemini')}; $copilotInteractive=$${tui('copilot')}
$loopEnabled=$${bool(o.loop)}; $AutoClaim=$${bool(o.auto)}
${o.scriptDir ? `$script:MoeScriptRoot='${o.scriptDir}'` : ''}
$preflightOk=$${bool(o.claimed)}; $preflightNoTask=$${bool(o.noTask)}
$preflightIsResume=$${bool(o.resume)}; $preflightTaskId='${o.claimed ? 'task-fixture' : ''}'
$preflightClaimFailed=$${bool(o.claimFailed)}
$governanceEntryFailed=$${bool(o.entryFailed)}
$preflightRoutedMentions=@([pscustomobject]@{content='reply-fixture'})
$preflightContext=$env:MOE_FIXTURE_CONTEXT | ConvertFrom-Json
$statuses=@('WORKING'); $serenaProject=[IO.Path]::GetTempPath()
${psStubs}`;
    script = '\ufeff' + setup + psContext + psBody + (o.cli === 'codex' ? psCodex : '')
      + '\n[Console]::Write(([char]30).ToString() + $dynamicContext + [char]30 + $claimPromptBody)';
  }
  // Real scripts exceed Windows argv limits; a file also avoids bash -c quote
  // rewriting by native argument forwarding. Nothing is written in a project.
  const dir = mkdtempSync(path.join(tmpdir(), 'moe-prompt-'));
  const file = path.join(dir, engine === 'bash' ? 'prompt.sh' : 'prompt.ps1');
  let result;
  try {
    writeFileSync(file, script);
    const args = engine === 'bash'
      ? ['--noprofile', '--norc', file.replaceAll('\\', '/')]
      : ['-NoProfile', '-NonInteractive', '-File', file];
    result = spawnSync(executable, args, { encoding: 'utf8', timeout: 20000, env: { ...baseEnv, ...o.env, MOE_FIXTURE_CONTEXT: JSON.stringify(o.context || {}) } });
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const parts = result.stdout.split('\x1e');
  assert.equal(parts.length, 3, result.stdout);
  return { context: parts[1], body: parts[2], combined: parts.slice(1).join('\n') };
}

for (const [engine, executable] of engines) {
  for (const comments of [[], [{ id: 'comment-governor', author: 'governor-fixture', content: 'HOLD: amend host before run; preserve pin/oracle 漢字.' }]]) {
    test(`${engine}: resumed task retains ${comments.length} recent comments and omission metadata`, () => {
      const commentSummary = { total: 17, returned: comments.length, omitted: 17 - comments.length, truncated: 1 };
      const context = {
        epic: { architectureNotes: 'Preserve the shared service and its callers.' },
        task: { id: 'task-fixture', comments, commentSummary, implementationPlan: [{ affectedFiles: ['src/shared.ts'] }] },
        futureContextField: { preserved: true },
      };
      const rendered = render(engine, executable, { claimed: true, noTask: false, resume: true, context });
      const injected = JSON.parse(between(rendered.context, '<claimed_task_context>', '</claimed_task_context>').replace('<claimed_task_context>', '').trim());
      assert.deepEqual(injected, context, 'handoff must retain the complete daemon-scoped context, including future fields');
      assert.deepEqual(injected.task.comments, comments, 'governor holds must survive preflight transport');
      assert.deepEqual(injected.task.commentSummary, commentSummary, 'omissions must remain visible');
      assert.doesNotMatch(rendered.body, /full context/);
      assert.match(rendered.body, /Read the recent task comments before acting/);
      assert.match(rendered.body, /if absent or truncated, call moe\.get_context/);
    });
  }
  for (const role of ['worker', 'qa']) {
    test(`${engine}: claimed ${role} verification obeys project rails`, () => {
      const { body } = render(engine, executable, { role, claimed: true, noTask: false });
      assert.match(body, /verification permitted by the current rails/);
      assert.match(body, /moe\.report_blocked/);
      assert.match(body, /never treat an unrun check as passing/);
      assert.match(body, /a check that only has to wait.*keep calling moe\.chat_wait until the hold closes/i);
      assert.doesNotMatch(body, /Run the tests\.|implement it \(write\/edit code, run tests\)/);
    });
  }
  for (const role of ['worker', 'qa', 'architect']) {
    test(`${engine}: taskless headless ${role} replies then returns ownership to wrapper`, () => {
      const rendered = render(engine, executable, { role });
      for (const [part, prompt] of Object.entries({ context: rendered.context, body: rendered.body })) {
        assert.match(prompt, /notification-only session/, `${part} must not invite an untracked claim`);
        assert.match(prompt, /moe\.chat_send/);
        assert.match(prompt, /Do NOT call moe\.wait_for_task or moe\.claim_next_task/);
        assert.match(prompt, /end your turn/i);
        assert.match(prompt, /baseline/i);
        assert.doesNotMatch(prompt, /When it (?:returns|wakes).*hasNext:true|Start with moe\.wait_for_task/);
      }
      assert.doesNotMatch(rendered.combined, /End your turn only after your terminal moe/,
        'a taskless notification must not require a task terminal call before exit');
    });
  }
  // Every taskless launch a CLAIMING role can reach under AutoClaim is
  // chat-only. The wrapper does the waiting and the claiming now, so a session
  // that may edit code is never launched without a task bound -- which is the
  // only way it can have the per-task baseline, the live-session marker and the
  // post-flight landing, all of which key on the pre-flight task id. These
  // shapes used to render the claim invitation and are the reproduction.
  for (const [name, options] of [
    ['interactive', { interactive: true }],
    ['no-loop', { loop: false }],
    ['other CLI', { cli: 'codex' }],
    ['claim RPC failure', { noTask: false, claimFailed: true }],
    ['Codex claim RPC failure', { cli: 'codex', noTask: false, claimFailed: true }],
  ]) {
    test(`${engine}: taskless ${name} launch is chat-only and never claims`, () => {
      const rendered = render(engine, executable, options);
      for (const [part, prompt] of Object.entries({ context: rendered.context, body: rendered.body })) {
        assert.match(prompt, /notification-only session/, `${part} must not invite an untracked claim`);
        assert.match(prompt, /moe\.chat_send/, `${part} must still route the mention reply`);
        assert.match(prompt, /Do NOT call moe\.wait_for_task or moe\.claim_next_task/,
          `${part} must forbid claiming: this session has no baseline`);
        assert.match(prompt, /edit project files/, `${part} must forbid editing without a baseline`);
      }
      assert.doesNotMatch(rendered.combined, /Start with moe\.wait_for_task/);
      assert.doesNotMatch(rendered.combined, /When it (?:returns|wakes) (?:with )?hasNext:true/);
    });
  }
  for (const [name, options] of [
    ['registered', {}],
    ['manual', { auto: false, noTask: false }],
    ['registration failed', { entryFailed: true }],
  ]) {
    test(`${engine}: Codex governor (${name}) enters governance once and waits for chat`, () => {
      const { body } = render(engine, executable, { role: 'governor', cli: 'codex', ...options });
      const enter = /First call moe\.enter_governance with workerId=worker-fixture\./;
      if (options.entryFailed || options.auto === false) assert.match(body, enter);
      else assert.doesNotMatch(body, enter);
      assert.match(body, /moe\.chat_wait/);
      assert.match(body, /Do NOT call moe\.claim_next_task/);
      assert.doesNotMatch(body, /(?:Then call|Use) moe\.claim_next_task|Workflow: claim task/);
    });
  }
  for (const [name, options, expected] of [
    ['governor', { role: 'governor' }, /moe\.chat_wait/],
    ['claimed', { claimed: true, noTask: false }, /Task task-fixture is claimed/],
    ['resume', { claimed: true, noTask: false, resume: true }, /RESUME:.*task-fixture/],
    // AutoClaim=false is the operator opting OUT of wrapper claiming, baseline
    // and landing altogether, so the in-CLI claim chain is still correct there
    // -- and it renders no PROMPT_BODY at all, only the dynamic context.
    ['manual launch', { auto: false }, /Start with moe\.wait_for_task/],
    ['manual Codex worker', { auto: false, cli: 'codex', noTask: false },
      /Use moe\.claim_next_task with workerId=worker-fixture and statuses \["?WORKING"?\]/],
  ]) {
    test(`${engine}: preserves ${name} prompt contract`, () => {
      const rendered = render(engine, executable, options);
      assert.doesNotMatch(rendered.combined, /notification-only session/);
      assert.match(rendered.combined, expected);
    });
  }
  // Chat carries what another seat must act on. Every message wakes each seat that
  // waits on its channel, and a wake re-sends that seat's whole context, so the
  // prompts ask for a reply only where something is asked, forbid acknowledgements
  // and status lines, and keep the governor off the seats' own channel.
  test(`${engine}: prompts keep chat for what another seat must act on`, () => {
    for (const role of ['architect', 'worker', 'qa']) {
      const rendered = render(engine, executable, { role, claimed: true, noTask: false });
      assert.match(rendered.body, /read it FIRST and reply via moe\.chat_send only to a message that asks you something or needs your action/, role);
      assert.doesNotMatch(rendered.combined, /reply to each tagged message|MUST reply to each|Acknowledge once/, role);
      assert.match(rendered.context, /Post no acknowledgement and no status or progress line/, role);
      assert.match(rendered.context, /send it in the same turn as your next tool call/, role);
    }
    const governor = render(engine, executable, { role: 'governor' }).combined;
    assert.match(governor, /moe\.chat_wait with channels=\['#governors'\] and timeoutMs=600000/);
    assert.match(governor, /Do not wait on #general/);
    assert.doesNotMatch(governor, /'#governors','#general'/);
    assert.match(governor, /post no acknowledgement/);
  });
  // Board and chat facts come from the tools, which answer with less text than the raw .moe files.
  test(`${engine}: prompts point at the lookup tools, not at .moe files`, () => {
    const lookup = /Do not read files under \.moe\/ for board or chat facts.*the read tools take a short task id such as task-1a2b3c4d \(a tool that changes a task needs the full id; its refusal names it\).*moe\.get_context with its taskId and sections.*commentIds \['comment-1a2b3c4d'\].*moe\.list_tasks with ids.*moe\.search_tasks with scope 'record'.*filters\.statuses.*moe\.chat_search/s;
    for (const role of ['architect', 'worker', 'qa']) {
      assert.match(render(engine, executable, { role, claimed: true, noTask: false }).context, lookup, role);
    }
    assert.match(render(engine, executable, { role: 'governor' }).combined, lookup);
  });
  // One call per step boundary: complete_step starts the next step itself.
  test(`${engine}: a claimed worker completes each step with startNext`, () => {
    const { body } = render(engine, executable, { role: 'worker', claimed: true, noTask: false });
    assert.match(body, /call moe\.start_step for step 0/);
    assert.match(body, /call moe\.complete_step with startNext: true \(it also starts the next step, so moe\.start_step is only for step 0\)/);
  });
  // A claimed worker/qa session is one task per CLI: the wrapper lands the row
  // it launched and claims the next one only once the CLI exits. No claimed
  // prompt may chain into moe.wait_for_task (a session that hops rows strands
  // every row but the last), and an interactive TUI, which never exits on its
  // own, must tell the operator to exit it, or the seat parks after every task.
  // The one exception is an interactive planner: submit_plan frees its seat and
  // closes its attempt, and a plan lands no bytes of its own, so it may claim
  // more PLANNING rows in-session up to MOE_ARCHITECT_TASKS_PER_SESSION.
  const exitHint = /Exit this CLI session \(e\.g\. \/exit; keep the terminal tab open\) to start the next task/;
  const multiPlan = /may plan up to 10 tasks, this one included: .*call moe\.claim_next_task with statuses \['PLANNING'\] and workerId 'worker-fixture'/;
  for (const cli of ['codex', 'gemini', 'grok']) {
    for (const interactive of [false, true]) {
      test(`${engine}: ${cli} handoff uses resolved CLI mode, not generic interactive flag (${interactive})`, () => {
        const { body } = render(engine, executable, {
          cli, role: 'architect', interactive: !interactive, sessionInteractive: interactive,
          claimed: true, noTask: false,
        });
        if (interactive) {
          assert.match(body, exitHint);
          assert.doesNotMatch(body, /One-shot session:/);
        } else {
          assert.doesNotMatch(body, exitHint);
          if (cli === 'codex') {
            assert.match(body, /One-shot session:/);
            assert.doesNotMatch(body, /moe\.claim_next_task|may plan up to/);
          }
        }
      });
    }
    test(`${engine}: ${cli} governor and notification prompts never ask for task handoff exit`, () => {
      for (const options of [{ role: 'governor' }, { role: 'architect' }]) {
        const { body } = render(engine, executable, { cli, interactive: true, ...options });
        assert.doesNotMatch(body, exitHint);
      }
    });
  }
  for (const role of ['architect', 'worker', 'qa']) {
    for (const interactive of [false, true]) {
      const multi = role === 'architect' && interactive;
      test(`${engine}: claimed ${interactive ? 'interactive' : 'headless'} ${role} ${multi ? 'plans up to 10 tasks' : 'ends after one task'}`, () => {
        const { body } = render(engine, executable, { role, interactive, claimed: true, noTask: false });
        // [^.]* spans the em dash, which PowerShell 5.1 re-encodes on output.
        assert.match(body, /Do NOT call moe\.wait_for_task[^.]*the wrapper will pick up the next task in a fresh session\./);
        assert.doesNotMatch(body, /(?:then|Finally call|and call) moe\.wait_for_task|Once approved|respawn you/);
        if (multi) assert.match(body, multiPlan);
        else assert.doesNotMatch(body, /moe\.claim_next_task/);
        if (interactive) assert.match(body, exitHint);
        else assert.doesNotMatch(body, exitHint);
      });
    }
  }
  // A claude TUI whose loop relaunches it (the account-switch mod ends a taskless session)
  // plans one task per session: a second plan would start on the first plan's context.
  // Every other interactive planner keeps the in-session budget, because nothing relaunches it.
  test(`${engine}: a claude TUI the loop relaunches plans one task per session`, t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'moe-mods-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, 'mods', 'moe-account-switch'), { recursive: true });
    const seat = { role: 'architect', interactive: true, claimed: true, noTask: false, scriptDir: dir };
    const one = render(engine, executable, seat);
    assert.doesNotMatch(one.body, /moe\.claim_next_task/);
    assert.match(one.body, /record a 'task-task-fixture-handoff' note/);
    for (const keep of [{ loop: false }, { env: { MOE_DISABLE_ACCOUNT_SWITCH_MOD: '1' } }, { scriptDir: path.join(dir, 'absent') }, { cli: 'codex' }]) {
      assert.match(render(engine, executable, { ...seat, ...keep }).body, multiPlan, JSON.stringify(keep));
    }
    const three = render(engine, executable, { ...seat, env: { MOE_ARCHITECT_TASKS_PER_SESSION: '3' } });
    assert.match(three.body, /may plan up to 3 tasks, this one included/);
    const junk = render(engine, executable, { ...seat, env: { MOE_ARCHITECT_TASKS_PER_SESSION: '0' } });
    assert.doesNotMatch(junk.body, /moe\.claim_next_task/, 'junk falls back to this seat\'s own default');
  });
  test(`${engine}: MOE_ARCHITECT_TASKS_PER_SESSION=1 keeps an interactive planner to one task; junk falls back to 10`, () => {
    const one = render(engine, executable, { role: 'architect', interactive: true, claimed: true, noTask: false, env: { MOE_ARCHITECT_TASKS_PER_SESSION: '1' } });
    assert.doesNotMatch(one.body, /moe\.claim_next_task/);
    assert.match(one.body, /record a 'task-task-fixture-handoff' note/);
    const junk = render(engine, executable, { role: 'architect', interactive: true, claimed: true, noTask: false, env: { MOE_ARCHITECT_TASKS_PER_SESSION: '-3' } });
    assert.match(junk.body, multiPlan);
  });
}

// The PowerShell renders run only on Windows, and under $ErrorActionPreference = 'Stop' a
// slice call to a helper defined outside the slice throws CommandNotFoundException
// (task-5d517571: Initialize-MoeWorktree; task-99a26cf2: Test-MoeControlWorktreeMode). This
// check runs on every OS. A mention in a comment counts as a call: it fails closed.
// ponytail: only Verb-MoeNoun names are scanned; scan every function moe-agent.ps1 defines
// if a slice ever calls one of its few non-Moe helpers (Invoke-PostFlight, Get-RoleDoc).
const psUnreachable = new Set([
  'Stop-MoeVerifiedLocalSeat', // behind $script:MoeVmRoute, which the fixture never sets
  'Invoke-MoeQaControlPreflight', // behind (Test-MoeControlWorktreeMode), stubbed to $false
  'Assert-MoeQaLandedCommit', // behind (Test-MoeControlWorktreeMode), stubbed to $false
]);
test('ps1 prompt slices call only Moe helpers the fixture defines, stubs or cannot reach', () => {
  const slices = psContext + psBody;
  const called = new Set(slices.match(/\b[A-Z][A-Za-z]+-Moe[A-Za-z0-9]+\b/g));
  assert.ok(called.size > 0, 'the helper scan matched nothing: its pattern no longer fits the slices');
  const defined = new Set([...`${slices}\n${psStubs}`.matchAll(/^\s*function\s+(?:\w+:)?([\w-]+)/gm)].map(m => m[1]));
  const missing = [...called].filter(name => !defined.has(name) && !psUnreachable.has(name));
  assert.deepEqual(missing, [], `ps1 prompt slices call Moe helpers the fixture neither defines nor stubs: ${missing.join(', ')}. Add a side-effect-free stand-in to psStubs, or list a call the fixture cannot reach in psUnreachable with its guard.`);
});

// ---- Wrapper-side wait + adoption boundary: assert the GUARDS, in both
// wrappers. These live outside the rendered prompt slices (pre-flight and
// post-flight), and a fix that lands in only one wrapper is the failure mode
// this repository has shipped before, so every case is checked twice.
const wrappers = [['moe-agent.ps1', ps], ['moe-agent.sh', sh]];
for (const [name, src] of wrappers) {
  test(`${name}: verification restrictions reach both claimed-role prompts`, () => {
    assert.equal(src.split('verification permitted by the current rails').length - 1, 2);
    assert.doesNotMatch(src, /Run the tests\. If it passes/);
  });
}
for (const name of ['roles/qa.md', 'roles/qa.reference.md', 'skills/moe-qa-loop/SKILL.md']) {
  test(`${name}: test defaults cannot override a freeze or batched verification`, () => {
    const text = readFileSync(new URL(`../../docs/${name}`, import.meta.url), 'utf8');
    assert.match(text, /Verification constraints take precedence/);
    assert.match(text, /moe\.report_blocked/);
    assert.match(text, /never treat an unrun check as passing/i);
    assert.match(text, /batch/i);
  });
}
for (const [name, src] of wrappers) {
  test(`${name}: launcher-curated label never promises full task context`, () => {
    assert.equal(/its full context is above|It contains your full task context/.test(src), false,
      'a curated payload must not be advertised as full context');
  });
  // The wait is a bounded CLAIM poll, not moe.wait_for_task: the wrappers pipe
  // one JSON line into a fresh moe-proxy and close stdin, and the proxy errors
  // every still-open request ~2s after EOF, so a blocking long-poll cannot
  // survive that transport. A looping run's wait is its own relaunch loop; a
  // single-shot run does the waiting here.
  test(`${name}: a single-shot run waits in the wrapper instead of in the CLI`, () => {
    assert.ok(src.includes('in the wrapper (single-shot run) rather than launching a CLI without one.'),
      'a --no-loop taskless run must keep re-claiming in the wrapper, not hand an unbound CLI the claim');
    assert.ok(src.includes('the wrapper polls again in'),
      'a looping taskless run must say the wrapper (not the CLI) will retry');
  });
  test(`${name}: a taskless iteration never launches an unbound editing CLI`, () => {
    for (const reason of ['reason=idle', 'reason=claim-failed', 'reason=teamless']) {
      assert.ok(src.includes(`MOE_TASKLESS_NO_LAUNCH ${reason}`),
        `missing the suppressed-launch outcome "${reason}" -- every taskless exit of the wait must be named, not silent`);
    }
  });
  // The alarm for a path nobody wrote: a session launched WITHOUT a task that
  // ends holding one has no pre-edit baseline, so it must refuse to land under
  // a named code rather than exit silently. Behaviour is proven end-to-end by
  // scenario AB in scripts/tests/postflight.{sh,ps1}; this only pins that both
  // wrappers carry the code (parity-check enforces the MOE_COMMIT_ family too).
  test(`${name}: an adopted task with no baseline has a named refusal`, () => {
    assert.ok(src.includes('MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE'),
      'an adopted task with a dirty tree must produce a named refusal, not silence');
  });
}

// ---- Taskless launch mode. A taskless session (the notification-only session,
// or a launch probe) tells its CLI to end the turn so the wrapper can claim, but
// a TUI never exits on its own and the wrapper blocks in the CLI call for the
// CLI's whole life. Observed 2026-12-01: a mention to an idle codex architect
// parked the seat (IDLE in list_workers, its TUI idle after replying) while
// PLANNING rows sat unclaimed, until an operator typed /exit. The REAL
// notification-prompt block, launch decision and loop condition run here: a
// taskless session runs one-shot, a task session keeps the seat's mode, and a
// seat whose loop is off (a codex, gemini, grok or copilot TUI) goes on to claim
// after the taskless session instead of ending.
const psNotice = between(ps, '    $notificationPrompt = $null', '    if ($preflightOk) {');
const shNotice = between(sh, '    NOTIFICATION_PROMPT=""', '    if [ "$PREFLIGHT_OK" = true ]; then');
const psDecision = between(ps, '    $moeSkipLaunch = $false; $moeVmTasklessSkip = $false', "    if (-not $moeSkipLaunch -and $cliType -in @('claude', 'codex')) {");
const shDecision = between(sh, '    MOE_SKIP_LAUNCH=false; VM_TASKLESS_SKIP=false', '    if [ "$MOE_SKIP_LAUNCH" != true ] && { [ "$CLI_TYPE" = claude ]');
const psLoop = /^\} while (\(\$loopEnabled .*\))$/m.exec(ps)?.[1];
const shLoop = between(sh, '    if [ "$LOOP_ENABLED" = false ] && { [ "$NO_LOOP" = true ]', '\ndone\n');
const CLIS = ['codex', 'gemini', 'claude', 'grok', 'copilot'];

function launchDecision(engine, executable, options) {
  const o = { cli: 'codex', role: 'architect', tui: true, claimed: false, mentions: 1, outage: false, claimFailed: false, vm: false, loop: false, noLoop: false, ...options };
  const noTask = !o.claimed && !o.claimFailed;
  let script;
  if (engine === 'bash') {
    script = [
      `ROLE=${o.role}; CLI_TYPE=${o.cli}; WORKER_ID=${o.role}-fixture; AUTO_CLAIM=true`,
      CLIS.map(cli => `${cli.toUpperCase()}_INTERACTIVE=${o.tui && cli === o.cli}`).join('; '),
      `PREFLIGHT_OK=${o.claimed}; PREFLIGHT_NO_TASK=${noTask}; PREFLIGHT_CLAIM_FAILED=${o.claimFailed}; PREFLIGHT_TASK_ID=${o.claimed ? 'task-fixture' : ''}`,
      `PREFLIGHT_ROUTED_MENTIONS_COUNT=${o.mentions}; LAUNCH_OUTAGE=${o.outage}; LAUNCH_FAIL_STREAK=3; VM_ROUTE=${o.vm}`,
      `LOOP_ENABLED=${o.loop}; NO_LOOP=${o.noLoop}; CURRENT_LAUNCH_FAILED=false; ACCOUNT_RELAUNCH=false`,
      shNotice + shDecision,
      `NEXT=stop\nfor _ in 1; do\n${shLoop}\nNEXT=claim\ndone`,
      'printf \'\\036%s %s %s %s\' "$TASKLESS_LAUNCH" "$LAUNCH_INTERACTIVE" "$MOE_SKIP_LAUNCH" "$NEXT"',
    ].join('\n');
  } else {
    script = '﻿' + [
      "$ErrorActionPreference = 'Stop'",
      `$Role='${o.role}'; $cliType='${o.cli}'; $WorkerId='${o.role}-fixture'; $AutoClaim=$true`,
      CLIS.map(cli => `$${cli}Interactive=$${o.tui && cli === o.cli}`).join('; '),
      `$preflightOk=$${o.claimed}; $preflightNoTask=$${noTask}; $preflightClaimFailed=$${o.claimFailed}; $preflightTaskId='${o.claimed ? 'task-fixture' : ''}'`,
      `$preflightRoutedMentions=@(${o.mentions ? "[pscustomobject]@{content='reply-fixture'}" : ''})`,
      `$script:LaunchOutage=$${o.outage}; $script:LaunchFailStreak=3; $script:MoeVmRoute=$${o.vm}`,
      `$loopEnabled=$${o.loop}; $NoLoop=$${o.noLoop}; $moeCurrentLaunchFailed=$false; $script:AccountRelaunch=$false; $script:MoeQaGateParked=$false`,
      psNotice + psDecision,
      `$next = if ${psLoop} { 'claim' } else { 'stop' }`,
      '[Console]::Write([string][char]30 + "$moeTasklessLaunch $moeLaunchInteractive $moeSkipLaunch $next")',
    ].join('\n');
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'moe-launch-mode-'));
  const file = path.join(dir, engine === 'bash' ? 'decide.sh' : 'decide.ps1');
  let result;
  try {
    writeFileSync(file, script);
    const args = engine === 'bash'
      ? ['--noprofile', '--norc', file.replaceAll('\\', '/')]
      : ['-NoProfile', '-NonInteractive', '-File', file];
    result = spawnSync(executable, args, { encoding: 'utf8', timeout: 20000, env: baseEnv });
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [taskless, tui, skip, next] = result.stdout.split('\x1e').at(-1).trim().toLowerCase().split(' ');
  return { taskless: taskless === 'true', tui: tui === 'true', skip: skip === 'true', next, out: result.stdout };
}

test('launch-mode slices: the loop condition and decision blocks are where this suite cuts them', () => {
  assert.ok(psLoop, 'moe-agent.ps1 main loop condition `} while ($loopEnabled ...)` not found');
  for (const slice of [psDecision, shDecision]) assert.match(slice, /MOE_TASKLESS_ONE_SHOT role=/);
  assert.match(shLoop, /^\s*break$/m);
});
// [name, options, taskless, TUI launch, launch skipped, next iteration, MOE_TASKLESS_ONE_SHOT printed]
const launchCases = [
  ['a mention to an idle codex architect runs codex exec, then the seat claims', {}, true, false, false, 'claim', true],
  ['-NoLoop: the taskless session still runs exec, and the run ends there', { noLoop: true }, true, false, false, 'stop', true],
  ['a codex architect in exec mode returns to the wrapper for its next plan', { claimed: true, tui: false, loop: true }, false, false, false, 'claim', false],
  ['an explicitly interactive codex architect holding a task keeps the TUI', { claimed: true }, false, true, false, 'stop', false],
  ['an idle codex architect with nothing to answer launches nothing', { mentions: 0 }, false, true, true, 'stop', false],
  ['a launch probe on a codex architect runs exec', { mentions: 0, outage: true }, true, false, false, 'claim', true],
  ['a failed claim with a mention answers it one-shot', { claimFailed: true }, true, false, false, 'claim', true],
  ['a codex worker (already exec) is unchanged', { role: 'worker', tui: false, loop: true }, true, false, false, 'claim', false],
  ['a codex governor keeps its TUI and never launches taskless', { role: 'governor' }, false, true, false, 'stop', false],
  ['a verified-local VM seat launches no taskless session', { cli: 'claude', role: 'worker', tui: false, loop: true, vm: true }, false, false, true, 'claim', false],
  ['a claude architect holding a task keeps the TUI', { cli: 'claude', claimed: true, loop: true }, false, true, false, 'claim', false],
  ...['claude', 'gemini', 'grok', 'copilot'].map(cli =>
    [`a mention to an idle ${cli} architect TUI runs one-shot, then the seat claims`, { cli, loop: cli === 'claude' }, true, false, false, 'claim', true]),
];
for (const [engine, executable] of engines) {
  for (const [name, options, taskless, tui, skip, next, oneShotLine] of launchCases) {
    test(`${engine}: ${name}`, () => {
      const r = launchDecision(engine, executable, options);
      assert.deepEqual({ taskless: r.taskless, tui: r.tui, skip: r.skip, next: r.next }, { taskless, tui, skip, next }, r.out);
      const { role = 'architect', cli = 'codex' } = options;
      assert.equal(r.out.includes(`MOE_TASKLESS_ONE_SHOT role=${role} worker=${role}-fixture cli=${cli} - `), oneShotLine, r.out);
    });
  }
}
// Every CLI branch launches in the decision's mode, never the seat's: a branch
// that reads a seat flag again would launch a taskless session in its TUI.
function cliBranches(dispatch, openers) {
  const at = openers.map(opener => dispatch.indexOf(opener));
  at.forEach((i, n) => assert.ok(i >= 0 && (n === 0 || i > at[n - 1]), `missing CLI branch: ${openers[n].trim()}`));
  return openers.map((opener, n) => [opener.trim(), dispatch.slice(at[n], at[n + 1] ?? dispatch.length)]);
}
for (const [name, dispatch, openers, launchMode, seatMode] of [
  ['moe-agent.ps1', between(ps, '    } elseif ($cliType -eq "codex") {', '\n    Remove-MoeAgentGitGuard\n'),
    ['} elseif ($cliType -eq "codex") {', '} elseif ($cliType -eq "gemini") {', '} elseif ($cliType -eq "grok") {', "} elseif ($cliType -eq 'copilot') {", '\n    } else {\n'],
    '$moeLaunchInteractive', /\$(?:CodexExec|GeminiExec|GrokExec|Interactive|(?:claude|codex|gemini|grok|copilot)Interactive)\b/],
  ['moe-agent.sh', between(sh, '    elif [ "$CLI_TYPE" = "codex" ]; then', '    if [ -n "${AGENT_GIT_GUARD_ROOT:-}" ]; then rm -rf'),
    ['elif [ "$CLI_TYPE" = "codex" ]; then', 'elif [ "$CLI_TYPE" = "gemini" ]; then', 'elif [ "$CLI_TYPE" = "grok" ]; then', 'elif [ "$CLI_TYPE" = "copilot" ]; then', '\n    else\n'],
    '"$LAUNCH_INTERACTIVE"', /\$\{?(?:CODEX_EXEC|GEMINI_EXEC|GROK_EXEC|INTERACTIVE|(?:CLAUDE|CODEX|GEMINI|GROK|COPILOT)_INTERACTIVE)\b/],
]) {
  test(`${name}: every CLI branch launches in this launch's mode, never the seat's`, () => {
    assert.doesNotMatch(dispatch, seatMode);
    for (const [branch, body] of cliBranches(dispatch, openers)) assert.ok(body.includes(launchMode), `${branch} never reads ${launchMode}`);
  });
}
