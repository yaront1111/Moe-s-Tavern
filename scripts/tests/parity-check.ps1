param()
# Parity check for the two agent wrappers (scripts/moe-agent.ps1 and
# scripts/moe-agent.sh). Both must emit the SAME reason codes, chat prefixes,
# log prefixes, commit-message trailers, settings keys and env names, so an
# operator grepping either transcript (or git log) finds the same strings.
# It also requires both postflight harnesses to install the ONE shared fake
# proxy, scripts/tests/postflight-fake-proxy.js (section 6).
# Twin: scripts/tests/parity-check.sh. Exit 1 on any asymmetry.
$ErrorActionPreference = 'Stop'

$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$ps1Path = Join-Path $root 'scripts\moe-agent.ps1'
$shPath = Join-Path $root 'scripts\moe-agent.sh'
if (-not (Test-Path -LiteralPath $ps1Path)) { Write-Host "FAIL parity-check.ps1: missing $ps1Path"; exit 1 }
if (-not (Test-Path -LiteralPath $shPath)) { Write-Host "FAIL parity-check.ps1: missing $shPath"; exit 1 }
# UTF-8 explicitly: PS 5.1 reads a BOM-less file (moe-agent.sh) as ANSI, which
# garbles every non-ASCII needle below.
$ps1 = Get-Content -Raw -Encoding UTF8 -LiteralPath $ps1Path
$sh = Get-Content -Raw -Encoding UTF8 -LiteralPath $shPath

$failures = New-Object System.Collections.Generic.List[string]

# 1. Dynamic symmetry: every reason-code token found in either file must be
#    present in the other (catches a code added to one wrapper only).
#    The worktree-mode families follow the land-on-every-exit ones. MOE_WRAPPER_
#    is not a family: moe-agent.sh carries sh-only internal MOE_WRAPPER_* names
#    (its hot-reload plumbing), so section 2 requires its codes by name.
$dynamicPatterns = @(
    'MOE_COMMIT_[A-Z_]+',
    'MOE_ATTR_[A-Z_]+',
    'MOE_CHECKPOINT_[A-Z_]+',
    'MOE_ATTRIBUTION_[A-Z_]+',
    'MOE_ACCOUNT_[A-Z_]+',
    'MOE_RESCUE_REF',
    'MOE_WORKTREE_[A-Z_]+',
    'MOE_LAND_[A-Z_]+',
    'MOE_CONTROL_[A-Z_]+',
    'MOE_BOARD_[A-Z_]+',
    'MOE_PUSH_[A-Z_]+',
    'MOE_MIGRATION_[A-Z_]+',
    # The verified-local VM route's families (CQ-M07m/M07n), then its check-VM gate's (CQ-M07r/M07s).
    'MOE_VERIFIED_LOCAL_[A-Z_]+',
    'MOE_SEAT_[A-Z_]+',
    'MOE_VM_[A-Z_]+',
    'MOE_CHECK_DISPATCH_[A-Z_]+',
    # The GitHub Copilot CLI seat's coded stop lines and its model/effort env names.
    'MOE_COPILOT_[A-Z_]+'
)
# $shOnly names a printed code whose condition only moe-agent.sh can meet: the
# verified-local WSL refusal (a ps1 seat never runs inside WSL). Keep it in BOTH
# scripts (parity-check.sh's SH_ONLY), and never exempt a whole family.
$shOnly = @('MOE_VERIFIED_LOCAL_WSL_UNSUPPORTED')
# NOTE: moe-agent.sh bridges its attribution policy to an inline python snippet
# through process-env names it never prints. They are MOE_PY_* names, which is
# not a compared family, so nothing needs an exemption today. $internalPlumbing
# exempts a wrapper-internal env name that shares a compared prefix from the
# symmetry rule: add such a name to BOTH scripts (parity-check.sh's
# INTERNAL_PLUMBING) with a comment, and never exempt a whole family.
# Everything the operator can grep for is compared.
$internalPlumbing = @()
foreach ($pat in $dynamicPatterns) {
    $inPs1 = @([regex]::Matches($ps1, $pat) | ForEach-Object { $_.Value } | Sort-Object -Unique | Where-Object { ($internalPlumbing + $shOnly) -notcontains $_ })
    $inSh = @([regex]::Matches($sh, $pat) | ForEach-Object { $_.Value } | Sort-Object -Unique | Where-Object { ($internalPlumbing + $shOnly) -notcontains $_ })
    # An empty family compares nothing (a renamed prefix would pass silently).
    if ($inPs1.Count -eq 0 -and $inSh.Count -eq 0) { $failures.Add("no '$pat' tokens found in either wrapper") }
    foreach ($t in $inPs1) { if ($inSh -notcontains $t) { $failures.Add("token '$t' is in moe-agent.ps1 but not in moe-agent.sh") } }
    foreach ($t in $inSh) { if ($inPs1 -notcontains $t) { $failures.Add("token '$t' is in moe-agent.sh but not in moe-agent.ps1") } }
}

# 2. Required literals: the contract every operator runbook greps for. Each
#    must appear in BOTH wrappers.
$required = [ordered]@{
    'reason codes' = @(
        'MOE_COMMIT_REFUSED_NO_OWNED_PATHS', 'MOE_COMMIT_REFUSED_OWNED_PATH_MISSING', 'MOE_COMMIT_NOTHING_TO_COMMIT',
        'MOE_COMMIT_FAILED_REF_CONTENTION', 'MOE_COMMIT_INDEX_REFRESH_FAILED',
        'MOE_CHECKPOINT_SKIPPED_LAUNCH_FAILURE_BOARD_ONLY',
        'MOE_ATTR_EXCLUDED', 'MOE_ATTR_CONTESTED', 'MOE_ATTR_PEER_DECLARED', 'MOE_ATTR_PREEXISTING', 'MOE_ATTR_MISSING', 'MOE_ATTR_CONCURRENT',
        'MOE_ATTR_ASSERTED_FOREIGN', 'MOE_ATTR_MERGE_IN_PROGRESS',
        'MOE_CHECKPOINT_RECOVERED', 'MOE_RESCUE_REF', 'MOE_ATTRIBUTION_UNRESOLVED', 'MOE_MERGE_IN_PROGRESS_HELD',
        'MOE_WRAPPER_IN_WORKTREE'
    )
    # The gate-failure line's marker (the status-lookup line carries none in
    # either), spelled by code point: this file has no BOM for PS 5.1 to go by.
    'chat prefixes' = @("$([char]::ConvertFromUtf32(0x1F6AB)) PUSH-BLOCKED:", 'PUSH FAILED', 'CHECKPOINT-UNPUSHED', 'MOE_RESCUE_REF task=')
    'log prefixes' = @('[attribution]', '[skip]', '[rescue]', '[branch]')
    'commit trailers' = @('Moe-Task:', 'Moe-Kind:', 'Moe-Session:', 'Moe-Status:', 'Moe-Paths:', 'Moe-Inferred:', 'Moe-Contested:', 'Moe-Reason:')
    'commit subjects' = @('wip(', 'rescue(', 'Completed via Moe worker session.', 'not a completion.', 'Checkpoint via Moe', 'Rescue snapshot via Moe', 'refs/moe/rescue/', 'retry after qa_reject #')
    'settings keys' = @('autoCommit', 'checkpointCommits', 'checkpointPush', 'commitBoardState', 'commitHooks', 'attribution', 'undeclared', 'contested', 'exclude', 'qualityGate', 'qualityGateScope', 'consolidationBranch')
    'env names' = @('GIT_TERMINAL_PROMPT', 'PYTHONUTF8', 'PYTHON_BASIC_REPL', 'MOE_DISABLE_CHECKPOINT', 'MOE_ATTRIBUTION', 'MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF', 'MOE_DISABLE_QUALITY_GATE', 'MOE_RESUME_MAX_ATTEMPTS',
        'MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER',
        'MOE_GROK_MODEL', 'MOE_GROK_EFFORT', 'MOE_GROK_MCP_STARTUP_TIMEOUT_SEC', 'GROK_CLAUDE_MCPS_ENABLED', 'GROK_CURSOR_MCPS_ENABLED', 'GROK_DISABLE_AUTOUPDATER', 'MOE_TOOL_NAME_STYLE', 'MOE_GROK_MCP_TOOL_TIMEOUT_SEC',
        'MOE_CODEX_SANDBOX', 'MOE_CODEX_REASONING_EFFORT', 'MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC',
        'CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        'MOE_COMPACT_WINDOW_DEFAULT', 'CLAUDE_CODE_PLUGIN_DIRS', 'MOE_DISABLE_COMPACTION_KEEPER', 'MOE_DISABLE_ACCOUNT_SWITCH_MOD',
        'MOE_CLAUDE_DEFAULT_EFFORT', 'ENABLE_CLAUDEAI_MCP_SERVERS', 'MOE_SEAT_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
        'CLAUDE_CONFIG_DIR', 'MOE_ACCOUNT_ID', 'MOE_ACCOUNT_SAMPLE_FILE')
    'launch-failure prose' = @('run the printed Command by hand', 'a CLI auto-update dropped a flag the wrapper passes')
    # Launch outage prose: the local lines, the @governors line, the launch
    # probe's prompt and the release's handoff note (what the next claimer
    # reads, and what releaseTask.ts must never count as an empty-progress
    # refusal), spelled identically in both.
    'launch outage prose' = @('[launch-outage]', 'launch failures in a row: entering launch outage mode.',
        'After this post-flight the held task is released for another seat, and this seat claims no new task until a launch probe succeeds.',
        ' for another seat', 'Could not release ', ', so this seat still holds it', 'it is BLOCKED, and a resource-blocked task keeps its seat',
        'No task was bound to these launches, so none was released',
        '; this seat claims no new task until a launch probe succeeds (probes back off up to ',
        'before the next launch probe (streak ', '; this seat holds no task and claims none until a probe launches. (Ctrl+C to stop)',
        'this seat holds no task, so it calls no claim_next_task until a launch probe succeeds.',
        'MOE_LAUNCH_PROBE role=', ' - launch outage: launching a taskless launch probe; claiming resumes once a launch succeeds.',
        'This is a launch probe for workerId=',
        'after repeated launch failures: the wrapper launched it to see whether this CLI starts at all, and no task is bound to it (no task baseline or delivery tracking). If routed mentions are supplied, reply to each via moe.chat_send; otherwise reply OK. Then end your turn immediately.',
        ' Launch outage over: claiming resumes.', ': launch outage over, claiming resumes.',
        'seat launch outage', "Seat outage, not a task refusal: this seat's CLI exited within ",
        '), so this seat did no work in those launches; earlier progress on the task ', '(completed steps, commits, handoff notes) is untouched.',
        'Everything the task had left before those launches: continue from its context, completed steps and earlier handoffs.', 'NO_ANSWER')
    'resume-budget prose' = @('resume budget re-armed')
    # Verified-local VM route (CQ-M07m/M07n): the readiness read, the claim
    # marker, the seat CLI and account helper verbs, the job outcome marker and
    # the capacity wait.
    'vm route' = @('get_execution_readiness', 'executionRoute', 'seat-start', 'seat-job', 'seat-stop', 'vm-credential', 'seatJob', 'MOE_AGENT_SEAT_PATH', 'retry-sec', 'no task is claimed; retrying in')
    # The check-VM gate (CQ-M07r/M07s): its start, pass, refusal and ignored-override lines.
    'check dispatch' = @('Post-flight: owed checks in check VMs: task', 'check VMs passed every owed check of candidate',
        'was not frozen, recorded and passed by the check VMs', 'only the bundled local-runner/check-dispatch.mjs runs.')
    # Claude account rotation: the helper both wrappers call and the lease, wait
    # and relaunch lines an operator greps for (the MOE_ACCOUNT_* codes are
    # compared above).
    'account rotation prose' = @('moe-account-lease.mjs', '[account] ', 'launching without rotation.', 'every signed-in account is spent; the held task stays held. (Ctrl+C to stop)', 'relaunching on the next account; the held task stays held.', 'Relaunching now on the next account.')
    'baseline / index' = @('#moe-baseline v1', 'moe/baseline', ':(literal)', '--porcelain=v1 -z --untracked-files=all --no-renames', 'hash-object --stdin-paths', 'update-index --no-skip-worktree -z --stdin', 'update-index --no-assume-unchanged -z --stdin')
    'RPC tools' = @('get_commit_scope', 'record_commit', 'record_candidate', 'record_check_run', 'finalize_attempt', 'lease_account', 'report_account_usage', 'release_task')
    'candidate evidence fields' = @('attemptId', 'generation', 'candidateId', 'treeSha', 'runnerId', 'runner-observed')
    # The landing outcomes finalize_attempt carries: both wrappers map every exit
    # (the interrupted one included) onto the same words. 'failed' is too common a
    # word to be a needle; the teardown-no-baseline arm proves it on both engines.
    'finalize outcomes' = @('landed', 'nothing-to-commit', 'rescued')
    'context fields' = @('isEpicFinal')
    'blocked-hold prose' = @('only resource-lease waits and third-party blocks hold a seat now')
    # Attempt finalize ladder, candidate-evidence and gate-cleanup prose.
    'attempt/gate prose' = @('[finalize] no finalizing attempt for this seat on task', 'has no pinned identity; not acknowledging.', 'finalize_attempt acknowledgement exhausted; stopping new-task loop', 'qualityGate not run: candidate evidence unavailable', 'Cannot remove owned qualityGate workspace', 'cleanup will be retried',
        'Attempt identity unavailable:', 'Missing/stale attempt identity; candidate completion will fail closed.', 'uses the sha256 object format; Moe')
    # Agent-CLI parity: every CLI the launchers support is wired the same way in
    # both wrappers - its config dir is a DENY-tier attribution prefix, its
    # cliType literal exists, and its mode/config banners are grep-stable.
    'cli config dirs' = @('.codex/', '.gemini/', '.grok/')
    'cli types' = @('"grok"', '"codex"', '"copilot"')
    # GitHub Copilot CLI seat vocabulary: the model and effort env names, the coded
    # stop lines (not found, config write failed, signed out, rejected argv), the
    # sign-in evidence and token names, the routed effort flag and the mode banners,
    # spelled identically. The mode banners are pinned as prefixes (the headless one
    # carries a '(stdin prompt)' suffix). Copilot's MCP config is private and
    # per-launch (no pre-flight 'config written to' line, no .copilot/ DENY prefix).
    'copilot vocabulary' = @('MOE_COPILOT_MODEL', 'MOE_COPILOT_EFFORT', 'MOE_COPILOT_NOT_FOUND', 'MOE_COPILOT_CONFIG_FAILED', 'MOE_COPILOT_SIGNED_OUT',
        'MOE_CLI_ARGV_REJECTED: the installed copilot (', 'GitHub Copilot CLI not found:', 'No authentication information found',
        'COPILOT_GITHUB_TOKEN', '--reasoning-effort', 'Copilot mode: headless', 'Copilot mode: interactive')
    # Codex launch vocabulary: the sandbox modes MOE_CODEX_SANDBOX
    # accepts and the fallback warning, spelled identically.
    'codex vocabulary' = @('read-only', 'workspace-write', 'danger-full-access', 'approvals_reviewer=user', 'MOE_CLI_ARGV_REJECTED', 'MOE_DISABLE_ARGV_PROBE', 'is not one of read-only | workspace-write | danger-full-access | yolo | inherit; using --yolo.', 'default_tools_approval_mode = "approve"', "rejects the wrapper's launch argv")
    'cli banners' = @('Task tier:', 'Per-task model/effort (launch.codex hint)', 'model_reasoning_effort=','Grok MCP config written to:', 'Grok mode: headless', 'Grok mode: interactive', 'Grok folder trust granted:', 'trusted_folders.toml', 'moe__moe_<name>', 'tool_timeouts = { moe_wait_for_task = 720, moe_chat_wait = 720, moe_wait_for_resource = 720 }')
    # Delivery receipts: the journal, the receipt call, its crash replay, the push
    # result it reports and the reused-gate line, spelled identically in both.
    'delivery receipt' = @('moe/receipt', '[receipt]', 'record_delivery_receipt', 'DELIVERY_RECEIPT_CONFLICT', 'targetBefore', 'targetAfter', 'landedRevision', 'pushResult', 'Moe-Kind: completion')
    'delivery receipt prose' = @('delivery receipt not recorded for candidate', 'for the next pre-flight to replay.', 'already has a delivery receipt that differs from this report; keeping the recorded one, not retrying.', 'a crash before the receipt would leave this landing without one.', 'replaying the delivery receipt of task', 'that landing never moved the ref; dropping', 'kept: malformed journal', 'is still finalizing after its replayed receipt; its finalizing holds stay until it closes.', 'recording the owed ledger row of task', 'did not record the owed ledger row', 'a pull --rebase rewrote', 'push result unknown: the landing stopped before its push finished', 'no git remote configured; push skipped, the commit stays local on', 'push failed: ', 'git push failed', 'qualityGate result reused: the rebuilt candidate has the same tree and base.')
    # Runner identity and reattach: the identity line and its warning, the env
    # names that hand the identity to an architect/QA/governor CLI, the reattach
    # call and its three outcomes, and the heartbeat's other reasons, spelled
    # identically in both.
    'runner reattach' = @('reattach_attempt', 'processStartedAt', 'attempt-reconciling', 'reattachRequired', '[reattach]', 'MOE_RUNNER_PROCESS_STARTED_AT', 'MOE_RUNNER_HOST')
    'runner reattach prose' = @('Runner identity: processStartedAt=', 'Runner identity unavailable (', 'claims carry no processStartedAt/host, so this seat cannot reattach after a daemon restart.', 'is running again after a daemon restart.', 'moe.reattach_attempt refused for attempt', '; not retrying it.', 'moe.reattach_attempt got no answer for attempt', '; retrying later.', 'heartbeat asks for reattachment (', 'but this seat owns no reconciling attempt this wrapper can reattach; nothing to reattach.')
    # Execution identity: the env names moe-proxy stamps onto the CLI's
    # get_context/start_step, exported by both wrappers.
    'execution identity' = @('MOE_SESSION_ID', 'MOE_ATTEMPT_ID', 'MOE_ATTEMPT_GENERATION')
    # Hot reload: the restart announcement an operator sees, the deregister
    # reason postflight hot-reload cases assert, parse refusal, and committed-byte
    # deferral, spelled identically in both.
    'hot reload' = @('wrapper source changed on disk; restarting to load it', 'wrapper_restart', 'MOE_WRAPPER_RELOAD_REFUSED', 'does not parse; staying on the current bytes until it changes again', 'MOE_WRAPPER_RELOAD_DEFERRED', 'wrapper has uncommitted edits; staying on the current bytes until they are committed', 'cannot confirm the wrapper bytes are committed (')
    # Team join: a refused join (a full team) leaves the seat SOLO, and a solo
    # seat's claims are refused NO_TEAM_MEMBERSHIP; both are named, never hidden.
    'team join prose' = @('moe.join_team refused: ', 'this seat has NO team, so claim_next_task skips every epic a live worker already holds', 'moe.join_team got no answer; team membership is unconfirmed.', 'claim_next_task refused with NO_TEAM_MEMBERSHIP', 'moe.join_team retry refused: ', 'this seat is still TEAMLESS; the wrapper retries before the next claim.', 'on retry; this seat is no longer teamless.', 'MOE_TASKLESS_NO_LAUNCH reason=teamless', 'so claims skip every epic+status a live worker already holds', 'a claiming seat retries the join before every claim.')
    'claimed prompt contract' = @('the wrapper will pick up the next task in a fresh session', 'INTERACTIVE session: this TUI stays open after you stop', 'This interactive session may plan up to', 'MOE_ARCHITECT_TASKS_PER_SESSION')
    # The replace_in_files summary header both wrappers parse (the tool names
    # are checked below, in the TOOL-evidence lists alone).
    'Serena TOOL-tier tools' = @('occurrence(s) in')
    # Gemini mode runs Antigravity (agy) only: both wrappers read MOE_AGY_COMMAND
    # and stop with the same not-found message, never a fallback to the Gemini CLI.
    'gemini mode (Antigravity)' = @('MOE_AGY_COMMAND', 'Antigravity CLI (agy) not found:', 'Install Antigravity, or set MOE_AGY_COMMAND to the agy binary path (the IDE may not see your shell PATH).')
}
foreach ($group in $required.Keys) {
    foreach ($lit in $required[$group]) {
        $inPs1 = $ps1.IndexOf($lit, [System.StringComparison]::Ordinal) -ge 0
        $inSh = $sh.IndexOf($lit, [System.StringComparison]::Ordinal) -ge 0
        if (-not $inPs1 -and -not $inSh) { $failures.Add("[$group] '$lit' is missing from BOTH wrappers") }
        elseif (-not $inPs1) { $failures.Add("[$group] '$lit' is missing from moe-agent.ps1") }
        elseif (-not $inSh) { $failures.Add("[$group] '$lit' is missing from moe-agent.sh") }
    }
}

# Serena TOOL-tier tools: the editing calls whose successful result is TOOL
# evidence (old names kept for older Serena installs). They also stand in the
# Excellence --disallowedTools list, so they count only as whole words in each
# launcher's TOOL-evidence list. A list that is not found reports every name.
$shEvidence = [regex]::Match($sh, '(?m)^SERENA_TOOLS = \([^)]*\)').Value -replace '#.*'
$psEvidence = @([regex]::Matches($ps1, '(?m)^[ \t]*\} elseif \(\$ToolName -match ''\(\^\|__\)\(.*$') | ForEach-Object { $_.Value }) -join "`n"
foreach ($tool in 'replace_symbol_body', 'insert_after_symbol', 'insert_before_symbol', 'create_text_file', 'replace_regex',
    'replace_content', 'replace_in_files', 'rename_symbol', 'safe_delete_symbol', 'delete_lines', 'replace_lines', 'insert_at_line') {
    if (-not [regex]::IsMatch($psEvidence, "\b$tool\b")) { $failures.Add("[Serena TOOL-tier tools] '$tool' is missing from moe-agent.ps1") }
    if (-not [regex]::IsMatch($shEvidence, "\b$tool\b")) { $failures.Add("[Serena TOOL-tier tools] '$tool' is missing from moe-agent.sh") }
}

# Per-role Claude defaults must be present and agree, as in parity-check.sh.
foreach ($role in 'architect', 'worker', 'qa', 'governor', 'excellence') {
    $shModel = [regex]::Match($sh, ('(?m)^[ \t]+{0}\)[ \t]+RESOLVED_MODEL="([^"\r\n]+)"' -f $role)).Groups[1].Value
    $psModel = [regex]::Match($ps1, ('(?m)^[ \t]+{0}[ \t]+= "([^"\r\n]+)"\r?$' -f $role)).Groups[1].Value
    if (-not $shModel -or $shModel -cne $psModel) {
        $failures.Add("default $role model differs: moe-agent.sh '$shModel' vs moe-agent.ps1 '$psModel'")
    }
}

# 3. Deferred features must not be advertised by either wrapper.
foreach ($deferred in @('recoverOrphanBaselines', 'parkUnassignedBlocked')) {
    if ($ps1.IndexOf($deferred, [System.StringComparison]::Ordinal) -ge 0) { $failures.Add("deferred setting '$deferred' is referenced by moe-agent.ps1") }
    if ($sh.IndexOf($deferred, [System.StringComparison]::Ordinal) -ge 0) { $failures.Add("deferred setting '$deferred' is referenced by moe-agent.sh") }
}

# 4. Flags the installed CLIs no longer accept must not come back in either
#    wrapper (comment lines exempt): codex-cli 0.147+ rejects `--full-auto`
#    with exit 2 before any work, and the launch-failure backoff then
#    relaunches forever.
$ps1Code = @(Get-Content -LiteralPath $ps1Path | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
$shCode = @(Get-Content -LiteralPath $shPath | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
foreach ($gone in @('--full-auto')) {
    if ($ps1Code.IndexOf($gone, [System.StringComparison]::Ordinal) -ge 0) { $failures.Add("removed codex flag '$gone' is still passed by moe-agent.ps1") }
    if ($shCode.IndexOf($gone, [System.StringComparison]::Ordinal) -ge 0) { $failures.Add("removed codex flag '$gone' is still passed by moe-agent.sh") }
}

# 5. Windows PowerShell 5.1 (the JetBrains plugin's native Windows seats) reads
#    a BOM-less script as ANSI and cannot parse moe-agent.ps1's non-ASCII text.
$ps1Head = New-Object byte[] 3
$ps1Stream = [IO.File]::OpenRead($ps1Path)
try { [void]$ps1Stream.Read($ps1Head, 0, 3) } finally { $ps1Stream.Dispose() }
if (($ps1Head -join ',') -ne '239,187,191') { $failures.Add("moe-agent.ps1 lost its UTF-8 BOM (Windows PowerShell 5.1 then reads it as ANSI and cannot parse it)") }

# 6. Postflight fake proxy: both smoke tests run ONE shared fixture,
#    scripts/tests/postflight-fake-proxy.js (their private embedded copies once
#    drifted apart). Each harness must copy it to its temp proxy path, and
#    neither may write a proxy of its own or embed one: a body is recognised by
#    the fixture's request-parsing line, which only the shared file may carry.
$proxyJs = Join-Path $root 'scripts\tests\postflight-fake-proxy.js'
$proxyMarker = "const tool = String(req.params?.name || '').replace(/^moe\./, '');"
if (-not (Test-Path -LiteralPath $proxyJs)) { $failures.Add('[postflight fake proxy] scripts/tests/postflight-fake-proxy.js is missing') }
elseif ((Get-Content -Raw -Encoding UTF8 -LiteralPath $proxyJs).IndexOf($proxyMarker, [System.StringComparison]::Ordinal) -lt 0) {
    $failures.Add('[postflight fake proxy] postflight-fake-proxy.js lost its request-parsing line')
}
$harnesses = [ordered]@{
    'postflight.sh' = @{ Install = '(?m)^[ \t]*cp "\$ROOT_DIR/scripts/tests/postflight-fake-proxy\.js" "\$FAKE_PROXY"[ \t]*\r?$'
        Write = '(>|tee)\s*"?\$\{?FAKE_PROXY\b'; Target = '$FAKE_PROXY' }
    'postflight.ps1' = @{ Install = "(?m)^[ \t]*Copy-Item -LiteralPath \(Join-Path \`$root 'scripts\\tests\\postflight-fake-proxy\.js'\) -Destination \`$fakeProxy -ErrorAction Stop[ \t]*\r?$"
        Write = '(?i)(Set-Content|Add-Content|Out-File)[^#\r\n]*\$fakeProxy\b|WriteAll(Text|Lines|Bytes)\(\s*\$fakeProxy\b'; Target = '$fakeProxy' }
}
foreach ($name in $harnesses.Keys) {
    $path = Join-Path $root "scripts\tests\$name"
    if (-not (Test-Path -LiteralPath $path)) { $failures.Add("[postflight fake proxy] $name is missing"); continue }
    $text = Get-Content -Raw -Encoding UTF8 -LiteralPath $path
    $h = $harnesses[$name]
    if ($text.IndexOf($proxyMarker, [System.StringComparison]::Ordinal) -ge 0) { $failures.Add("[postflight fake proxy] $name embeds a private fake-proxy body") }
    if ($text -cnotmatch $h.Install) { $failures.Add("[postflight fake proxy] $name does not install postflight-fake-proxy.js to $($h.Target)") }
    if ($text -cmatch $h.Write) { $failures.Add("[postflight fake proxy] $name writes its own $($h.Target)") }
}

if ($failures.Count -gt 0) {
    Write-Host "FAIL parity-check.ps1: $($failures.Count) asymmetry(ies) between moe-agent.ps1 and moe-agent.sh"
    foreach ($f in $failures) { Write-Host "  - $f" }
    exit 1
}
Write-Host 'PASS parity-check.ps1'
exit 0
