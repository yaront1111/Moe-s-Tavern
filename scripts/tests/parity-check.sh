#!/usr/bin/env bash
# parity-check.sh -- the two agent wrappers (scripts/moe-agent.sh and
# scripts/moe-agent.ps1) must stay in lock-step on every operator-visible
# string of the land-on-every-exit machinery: reason codes, chat prefixes, log
# prefixes, settings keys and env names. An operator grepping either
# transcript, a governor triaging chat, or the daemon parsing a record must
# find the same spelling regardless of which wrapper ran. This greps both files
# for the full vocabulary and fails on ANY asymmetry (a code present in one
# wrapper and absent from the other, or a fixed-list item missing from either).
# It also requires both postflight harnesses to install the ONE shared fake
# proxy, scripts/tests/postflight-fake-proxy.js (the last group).
# Twin: scripts/tests/parity-check.ps1.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SH="$ROOT_DIR/scripts/moe-agent.sh"
PS1="$ROOT_DIR/scripts/moe-agent.ps1"
[ -f "$SH" ] || { echo "missing $SH" >&2; exit 1; }
[ -f "$PS1" ] || { echo "missing $PS1" >&2; exit 1; }

failures=0
fail() { echo "PARITY FAIL: $*" >&2; failures=$((failures + 1)); }

# ---- 1. Code families: extract the full set from each file, diff them. -------
# Word-bounded so MOE_COMMIT_FAILED is not satisfied by MOE_COMMIT_FAILED_REF_CONTENTION.
# INTERNAL_PLUMBING exempts a wrapper-internal env name that shares a compared
# prefix (an env bridge, never printed) from the symmetry rule. Add such a name
# to BOTH scripts (parity-check.ps1's $internalPlumbing) with a comment, as
# '^(NAME_A|NAME_B)$', and never exempt a whole family. The list is empty: the
# sh wrapper's bash -> inline-python bridge uses MOE_PY_* names, which is not a
# compared family, so '^$' (no extracted code is empty) exempts nothing.
INTERNAL_PLUMBING='^$'
# SH_ONLY names a printed code whose condition only moe-agent.sh can meet: the
# verified-local WSL refusal (a ps1 seat never runs inside WSL). Keep it in
# BOTH scripts (parity-check.ps1's $shOnly), and never exempt a whole family.
SH_ONLY='^MOE_VERIFIED_LOCAL_WSL_UNSUPPORTED$'
extract_codes() { # $1 = file, $2 = prefix regex
  grep -oE "\b$2[A-Z0-9_]*\b" "$1" 2>/dev/null | grep -vE "$INTERNAL_PLUMBING" | grep -vE "$SH_ONLY" | sort -u || true
}
# The worktree-mode families follow the land-on-every-exit ones, then the
# verified-local VM route's (CQ-M07m/M07n) and its check-VM gate's (CQ-M07r/M07s).
# MOE_WRAPPER_ is not a family: moe-agent.sh carries sh-only internal MOE_WRAPPER_* names
# (its hot-reload plumbing), so section 2 requires its codes by name.
for prefix in 'MOE_COMMIT_' 'MOE_ATTR_' 'MOE_CHECKPOINT_' 'MOE_ATTRIBUTION_' 'MOE_ACCOUNT_' \
  'MOE_WORKTREE_' 'MOE_LAND_' 'MOE_CONTROL_' 'MOE_BOARD_' 'MOE_PUSH_' 'MOE_MIGRATION_' \
  'MOE_VERIFIED_LOCAL_' 'MOE_SEAT_' 'MOE_VM_' 'MOE_CHECK_DISPATCH_' 'MOE_COPILOT_'; do
  sh_set="$(extract_codes "$SH" "$prefix")"
  ps_set="$(extract_codes "$PS1" "$prefix")"
  only_sh="$(comm -23 <(printf '%s\n' "$sh_set") <(printf '%s\n' "$ps_set") | sed '/^$/d' || true)"
  only_ps="$(comm -13 <(printf '%s\n' "$sh_set") <(printf '%s\n' "$ps_set") | sed '/^$/d' || true)"
  [ -z "$only_sh" ] || fail "$prefix* codes only in moe-agent.sh: $(echo "$only_sh" | tr '\n' ' ')"
  [ -z "$only_ps" ] || fail "$prefix* codes only in moe-agent.ps1: $(echo "$only_ps" | tr '\n' ' ')"
  [ -n "$sh_set" ] || fail "no $prefix* codes found in moe-agent.sh at all"
done

# ---- 2. Fixed vocabulary: every item must appear in BOTH files. --------------
report_missing() { # $1 = label, $2 = item, $3 / $4 = 1 when moe-agent.sh / .ps1 has it
  if [ "$3" -ne 1 ] || [ "$4" -ne 1 ]; then
    fail "$1 '$2' missing from: $([ "$3" -eq 1 ] || printf 'moe-agent.sh ')$([ "$4" -eq 1 ] || printf 'moe-agent.ps1')"
  fi
}
require_both() { # $1 = label, $2 = literal string
  local label="$1" needle="$2" in_sh=0 in_ps=0
  # Compare literals byte for byte. Git Bash grep can miss the non-BMP
  # PUSH-BLOCKED prefix in a UTF-8 locale even when both wrappers contain it.
  LC_ALL=C grep -Fq -- "$needle" "$SH" && in_sh=1
  LC_ALL=C grep -Fq -- "$needle" "$PS1" && in_ps=1
  report_missing "$label" "$needle" "$in_sh" "$in_ps"
}

# Reason / outcome codes named by the design (spelled identically in both).
for code in \
  MOE_COMMIT_REFUSED_NO_OWNED_PATHS MOE_COMMIT_REFUSED_OWNED_PATH_MISSING MOE_COMMIT_NOTHING_TO_COMMIT \
  MOE_COMMIT_FAILED_REF_CONTENTION MOE_COMMIT_INDEX_REFRESH_FAILED \
  MOE_CHECKPOINT_SKIPPED_LAUNCH_FAILURE_BOARD_ONLY \
  MOE_ATTR_EXCLUDED MOE_ATTR_CONTESTED MOE_ATTR_PEER_DECLARED MOE_ATTR_PREEXISTING MOE_ATTR_MISSING MOE_ATTR_CONCURRENT \
  MOE_ATTR_ASSERTED_FOREIGN MOE_ATTR_MERGE_IN_PROGRESS \
  MOE_CHECKPOINT_RECOVERED MOE_RESCUE_REF MOE_ATTRIBUTION_UNRESOLVED MOE_MERGE_IN_PROGRESS_HELD \
  MOE_WRAPPER_IN_WORKTREE; do
  require_both "code" "$code"
done

# Chat prefixes (daemon-visible lines a governor triages on). The gate-failure
# line carries the marker in both wrappers (the status-lookup line in neither).
for chat in '🚫 PUSH-BLOCKED:' 'PUSH FAILED' 'CHECKPOINT-UNPUSHED' 'MOE_RESCUE_REF task='; do
  require_both "chat prefix" "$chat"
done

# Claimed-prompt contract: one task per CLI session in both wrappers (an
# interactive planner excepted, up to its budget), and an interactive TUI
# (which never exits on its own) is told to hand control back.
for prompt in 'the wrapper will pick up the next task in a fresh session'   'INTERACTIVE session: this TUI stays open after you stop' \
  'This interactive session may plan up to' MOE_ARCHITECT_TASKS_PER_SESSION; do
  require_both "claimed prompt contract" "$prompt"
done

# Log prefixes.
for log in '[attribution]' '[skip]' '[rescue]' '[branch]'; do
  require_both "log prefix" "$log"
done

# Grep-stable commit-message vocabulary.
for msg in 'Moe-Task:' 'Moe-Kind:' 'Moe-Session:' 'Moe-Status:' 'Moe-Paths:' 'Moe-Inferred:' 'Moe-Contested:' 'Moe-Reason:' \
  'Completed via Moe worker session.' 'not a completion.' 'Checkpoint via Moe' 'Rescue snapshot via Moe' \
  'refs/moe/rescue/' 'retry after qa_reject #' 'wip(' 'rescue('; do
  require_both "commit vocabulary" "$msg"
done

# Baseline / temp-index plumbing (identical file formats and git invocations).
for lit in '#moe-baseline v1' 'moe/baseline' ':(literal)' \
  '--porcelain=v1 -z --untracked-files=all --no-renames' 'hash-object --stdin-paths' \
  'update-index --no-skip-worktree -z --stdin' 'update-index --no-assume-unchanged -z --stdin'; do
  require_both "baseline/index" "$lit"
done

# Settings keys read from project.json.
for key in autoCommit checkpointCommits checkpointPush commitBoardState commitHooks attribution undeclared contested exclude \
  qualityGate qualityGateScope consolidationBranch; do
  require_both "settings key" "$key"
done

# Env names.
for env_name in GIT_TERMINAL_PROMPT PYTHONUTF8 PYTHON_BASIC_REPL MOE_DISABLE_CHECKPOINT MOE_ATTRIBUTION MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF \
  MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER \
  MOE_DISABLE_QUALITY_GATE MOE_RESUME_MAX_ATTEMPTS \
  MOE_CODEX_SANDBOX MOE_CODEX_REASONING_EFFORT MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC \
  CLAUDE_CODE_PROMPT_CACHE_TTL CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL CLAUDE_CODE_AUTO_COMPACT_WINDOW \
  MOE_COMPACT_WINDOW_DEFAULT CLAUDE_CODE_PLUGIN_DIRS MOE_DISABLE_COMPACTION_KEEPER MOE_DISABLE_ACCOUNT_SWITCH_MOD \
  MOE_CLAUDE_DEFAULT_EFFORT ENABLE_CLAUDEAI_MCP_SERVERS MOE_SEAT_AUTO_MEMORY CLAUDE_CODE_DISABLE_AUTO_MEMORY \
  CLAUDE_CONFIG_DIR MOE_ACCOUNT_ID MOE_ACCOUNT_SAMPLE_FILE; do
  require_both "env name" "$env_name"
done

# Launch-failure prose (the operator reads the same diagnosis from either wrapper).
for prose in 'run the printed Command by hand' 'a CLI auto-update dropped a flag the wrapper passes'; do
  require_both "launch-failure prose" "$prose"
done

# Launch outage prose: the local lines, the @governors line, the launch probe's
# prompt and the release's handoff note (what the next claimer reads, and what
# releaseTask.ts must never count as an empty-progress refusal), spelled
# identically in both.
for prose in '[launch-outage]' 'launch failures in a row: entering launch outage mode.' \
  'After this post-flight the held task is released for another seat, and this seat claims no new task until a launch probe succeeds.' \
  ' for another seat' 'Could not release ' ', so this seat still holds it' 'it is BLOCKED, and a resource-blocked task keeps its seat' \
  'No task was bound to these launches, so none was released' \
  '; this seat claims no new task until a launch probe succeeds (probes back off up to ' \
  'before the next launch probe (streak ' '; this seat holds no task and claims none until a probe launches. (Ctrl+C to stop)' \
  'this seat holds no task, so it calls no claim_next_task until a launch probe succeeds.' \
  'MOE_LAUNCH_PROBE role=' ' - launch outage: launching a taskless launch probe; claiming resumes once a launch succeeds.' \
  'This is a launch probe for workerId=' \
  'after repeated launch failures: the wrapper launched it to see whether this CLI starts at all, and no task is bound to it (no task baseline or delivery tracking). If routed mentions are supplied, reply to each via moe.chat_send; otherwise reply OK. Then end your turn immediately.' \
  ' Launch outage over: claiming resumes.' ': launch outage over, claiming resumes.' \
  'seat launch outage' "Seat outage, not a task refusal: this seat's CLI exited within " \
  '), so this seat did no work in those launches; earlier progress on the task ' '(completed steps, commits, handoff notes) is untouched.' \
  'Everything the task had left before those launches: continue from its context, completed steps and earlier handoffs.' NO_ANSWER; do
  require_both "launch outage prose" "$prose"
done

# Resume-budget prose: a session that completed a plan step re-arms the budget.
require_both "resume-budget prose" 'resume budget re-armed'

# Verified-local VM route (CQ-M07m/M07n): the readiness read, the claim marker,
# the seat CLI and account helper verbs, the job outcome marker and the capacity wait.
for lit in get_execution_readiness executionRoute seat-start seat-job seat-stop vm-credential seatJob \
  MOE_AGENT_SEAT_PATH retry-sec 'no task is claimed; retrying in'; do
  require_both "vm route" "$lit"
done
# The check-VM gate (CQ-M07r/M07s): its start, pass, refusal and ignored-override lines.
for lit in 'Post-flight: owed checks in check VMs: task' 'check VMs passed every owed check of candidate' \
  'was not frozen, recorded and passed by the check VMs' 'only the bundled local-runner/check-dispatch.mjs runs.'; do
  require_both "check dispatch" "$lit"
done

# Claude account rotation: the helper both wrappers call and the lease, wait and
# relaunch lines an operator greps for (the MOE_ACCOUNT_* codes are compared above).
for prose in 'moe-account-lease.mjs' '[account] ' 'launching without rotation.' \
  'every signed-in account is spent; the held task stays held. (Ctrl+C to stop)' \
  'relaunching on the next account; the held task stays held.' 'Relaunching now on the next account.'; do
  require_both "account rotation prose" "$prose"
done

# Agent-CLI vocabulary (claude / codex / gemini / grok): the per-CLI config
# dirs (also the attribution DENY prefixes), the grok cliType value, the grok
# env names and the grok banners must be spelled identically in both wrappers.
for cfg_dir in '.codex/' '.gemini/' '.grok/'; do
  require_both "cli config dir" "$cfg_dir"
done
for cli_type in '"grok"' '"codex"' '"copilot"'; do
  require_both "cli type" "$cli_type"
done
# GitHub Copilot CLI seat vocabulary: the model and effort env names, the coded
# stop lines (not found, config write failed, signed out, rejected argv), the
# sign-in evidence and token names, the routed effort flag and the mode banners,
# spelled identically. The mode banners are pinned as prefixes (the headless one
# carries a '(stdin prompt)' suffix). Copilot's MCP config is private and
# per-launch (no pre-flight 'config written to' line, no .copilot/ DENY prefix).
for copilot_lit in MOE_COPILOT_MODEL MOE_COPILOT_EFFORT MOE_COPILOT_NOT_FOUND MOE_COPILOT_CONFIG_FAILED MOE_COPILOT_SIGNED_OUT \
  'MOE_CLI_ARGV_REJECTED: the installed copilot (' 'GitHub Copilot CLI not found:' 'No authentication information found' \
  COPILOT_GITHUB_TOKEN '--reasoning-effort' 'Copilot mode: headless' 'Copilot mode: interactive'; do
  require_both "copilot vocabulary" "$copilot_lit"
done
# Codex launch vocabulary: the sandbox modes MOE_CODEX_SANDBOX accepts
# and the fallback warning, spelled identically.
for codex_lit in 'read-only' 'workspace-write' 'danger-full-access' 'approvals_reviewer=user' MOE_CLI_ARGV_REJECTED MOE_DISABLE_ARGV_PROBE \
  'is not one of read-only | workspace-write | danger-full-access | yolo | inherit; using --yolo.' \
  'default_tools_approval_mode = "approve"' \
  'rejects the wrapper'"'"'s launch argv'; do
  require_both "codex vocabulary" "$codex_lit"
done
# Flags the installed CLIs no longer accept must not come back in either
# wrapper (comment lines exempt): codex-cli 0.147+ rejects `--full-auto` with
# exit 2 before any work, and the launch-failure backoff then relaunches forever.
# Count instead of `grep -q`: under `pipefail` a -q reader exits on the first
# match while the comment-stripping grep is still writing ~250 KB, the writer
# dies with SIGPIPE (141), the pipeline status is 141 and the `if` is silently
# false -- the guard would pass in exactly the case it exists for (measured
# 0/40 detections for an injection at line 300 of either wrapper).
count_code_hits() { # $1 = file, $2 = literal
  grep -vE '^[[:space:]]*#' "$1" | grep -Fc -- "$2" || true
}
for gone in '--full-auto'; do
  sh_hits="$(count_code_hits "$SH" "$gone")"
  ps_hits="$(count_code_hits "$PS1" "$gone")"
  [ "${sh_hits:-0}" -eq 0 ] || fail "removed codex flag '$gone' is still passed by moe-agent.sh ($sh_hits non-comment line(s))"
  [ "${ps_hits:-0}" -eq 0 ] || fail "removed codex flag '$gone' is still passed by moe-agent.ps1 ($ps_hits non-comment line(s))"
done
for env_name in MOE_GROK_MODEL MOE_GROK_EFFORT MOE_GROK_MCP_STARTUP_TIMEOUT_SEC \
  GROK_CLAUDE_MCPS_ENABLED GROK_CURSOR_MCPS_ENABLED GROK_DISABLE_AUTOUPDATER MOE_TOOL_NAME_STYLE \
  MOE_GROK_MCP_TOOL_TIMEOUT_SEC; do
  require_both "env name" "$env_name"
done
for banner in 'Grok MCP config written to:' 'Grok mode: headless' 'Grok mode: interactive' \
  'Grok folder trust granted:' 'trusted_folders.toml' 'moe__moe_<name>' \
  'tool_timeouts = { moe_wait_for_task = 720, moe_chat_wait = 720, moe_wait_for_resource = 720 }'; do
  require_both "grok banner" "$banner"
done
# Gemini mode runs Antigravity (agy) only: both wrappers read MOE_AGY_COMMAND and
# stop with the same not-found message, never a fallback to the Gemini CLI.
for agy_lit in MOE_AGY_COMMAND 'Antigravity CLI (agy) not found:' \
  'Install Antigravity, or set MOE_AGY_COMMAND to the agy binary path (the IDE may not see your shell PATH).'; do
  require_both "gemini mode (Antigravity)" "$agy_lit"
done
# Per-task launch tier (claim_next_task launch hint).
require_both "launch tier banner" 'Task tier:'
require_both "codex per-task hint" 'Per-task model/effort (launch.codex hint)'
require_both "codex per-task effort" 'model_reasoning_effort='

# MCP tools the wrappers call for the ledger.
for tool in get_commit_scope record_commit record_candidate record_check_run finalize_attempt lease_account report_account_usage release_task; do
  require_both "RPC tool" "$tool"
done

for field in attemptId generation candidateId treeSha runnerId runner-observed; do
  require_both "candidate evidence field" "$field"
done

# The landing outcomes finalize_attempt carries: both wrappers map every exit
# (the interrupted one included) onto the same words. 'failed' is too common a
# word to be a needle; the teardown-no-baseline arm proves it on both engines.
for outcome in landed nothing-to-commit rescued; do
  require_both "finalize outcome" "$outcome"
done

# Daemon get_context fields both wrappers must consume identically (the
# daemon-computed epic-final preferred over the list_tasks fallback).
for fld in isEpicFinal; do
  require_both "context field" "$fld"
done

# BLOCKED-hold prose: with daemon seat-freeing only resource blocks hold a
# seat; both wrappers must state it in the same words.
for prose in 'only resource-lease waits and third-party blocks hold a seat now'; do
  require_both "blocked-hold prose" "$prose"
done

# Attempt finalize ladder, candidate-evidence and gate-cleanup prose: an operator
# reading either transcript must see the same diagnosis for the same state.
for prose in '[finalize] no finalizing attempt for this seat on task' 'has no pinned identity; not acknowledging.'   'finalize_attempt acknowledgement exhausted; stopping new-task loop' 'qualityGate not run: candidate evidence unavailable'   'Cannot remove owned qualityGate workspace' 'cleanup will be retried'   'Attempt identity unavailable:' 'Missing/stale attempt identity; candidate completion will fail closed.' 'uses the sha256 object format; Moe'; do
  require_both "attempt/gate prose" "$prose"
done

# Delivery receipts: the journal, the receipt call, its crash replay, the push
# result it reports and the reused-gate line, spelled identically in both.
for lit in 'moe/receipt' '[receipt]' record_delivery_receipt DELIVERY_RECEIPT_CONFLICT targetBefore targetAfter landedRevision pushResult 'Moe-Kind: completion'; do
  require_both "delivery receipt" "$lit"
done
for prose in 'delivery receipt not recorded for candidate' 'for the next pre-flight to replay.' 'already has a delivery receipt that differs from this report; keeping the recorded one, not retrying.' 'a crash before the receipt would leave this landing without one.' 'replaying the delivery receipt of task' 'that landing never moved the ref; dropping' 'kept: malformed journal' 'is still finalizing after its replayed receipt; its finalizing holds stay until it closes.' 'recording the owed ledger row of task' 'did not record the owed ledger row' 'a pull --rebase rewrote' 'push result unknown: the landing stopped before its push finished' 'no git remote configured; push skipped, the commit stays local on' 'push failed: ' 'git push failed' 'qualityGate result reused: the rebuilt candidate has the same tree and base.'; do
  require_both "delivery receipt prose" "$prose"
done

# Runner identity and reattach: the identity line and its warning, the env
# names that hand the identity to an architect/QA/governor CLI, the reattach
# call and its three outcomes, and the heartbeat's other reasons, spelled
# identically in both.
for lit in reattach_attempt processStartedAt attempt-reconciling reattachRequired '[reattach]' MOE_RUNNER_PROCESS_STARTED_AT MOE_RUNNER_HOST; do
  require_both "runner reattach" "$lit"
done
for prose in 'Runner identity: processStartedAt=' 'Runner identity unavailable (' 'claims carry no processStartedAt/host, so this seat cannot reattach after a daemon restart.' 'is running again after a daemon restart.' 'moe.reattach_attempt refused for attempt' '; not retrying it.' 'moe.reattach_attempt got no answer for attempt' '; retrying later.' 'heartbeat asks for reattachment (' 'but this seat owns no reconciling attempt this wrapper can reattach; nothing to reattach.'; do
  require_both "runner reattach prose" "$prose"
done

# Execution identity: the env names moe-proxy stamps onto the CLI's
# get_context/start_step, exported by both wrappers.
for lit in MOE_SESSION_ID MOE_ATTEMPT_ID MOE_ATTEMPT_GENERATION; do
  require_both "execution identity" "$lit"
done

# Hot reload: the restart announcement an operator sees, the deregister reason
# postflight hot-reload cases assert, parse refusal, and committed-byte deferral,
# spelled identically in both.
for lit in 'wrapper source changed on disk; restarting to load it' wrapper_restart MOE_WRAPPER_RELOAD_REFUSED 'does not parse; staying on the current bytes until it changes again' MOE_WRAPPER_RELOAD_DEFERRED 'wrapper has uncommitted edits; staying on the current bytes until they are committed' 'cannot confirm the wrapper bytes are committed ('; do
  require_both "hot reload" "$lit"
done

# Team join: a refused join (a full team) leaves the seat SOLO, and a solo
# seat's claims are refused NO_TEAM_MEMBERSHIP; both are named, never hidden. A
# claiming seat retries the join before every claim until it lands, and its
# taskless outcome is reason=teamless, not reason=idle, until then.
for prose in 'moe.join_team refused: ' 'this seat has NO team, so claim_next_task skips every epic a live worker already holds' 'moe.join_team got no answer; team membership is unconfirmed.' 'claim_next_task refused with NO_TEAM_MEMBERSHIP' \
  'moe.join_team retry refused: ' 'this seat is still TEAMLESS; the wrapper retries before the next claim.' 'on retry; this seat is no longer teamless.' 'MOE_TASKLESS_NO_LAUNCH reason=teamless' 'so claims skip every epic+status a live worker already holds' 'a claiming seat retries the join before every claim.'; do
  require_both "team join prose" "$prose"
done

# Serena TOOL-tier tools: the editing calls whose successful result is TOOL
# evidence (old names kept for older Serena installs), and the replace_in_files
# summary header both wrappers parse. The tool names also stand in the Excellence
# --disallowedTools list, so they count only as whole words in each launcher's
# TOOL-evidence list. A list that is not found reports every name.
sh_evidence="$(sed -n '/^SERENA_TOOLS = (/,/)/{s/#.*//;p;}' "$SH")"
ps_evidence="$(grep -- "^[[:space:]]*} elseif ([$]ToolName -match '(^|__)(" "$PS1" || true)"
for tool in replace_symbol_body insert_after_symbol insert_before_symbol create_text_file replace_regex \
  replace_content replace_in_files rename_symbol safe_delete_symbol delete_lines replace_lines insert_at_line; do
  in_sh=0 in_ps=0
  grep -Fqw -- "$tool" <<<"$sh_evidence" && in_sh=1
  grep -Fqw -- "$tool" <<<"$ps_evidence" && in_ps=1
  report_missing "Serena TOOL-tier tools" "$tool" "$in_sh" "$in_ps"
done
require_both "Serena TOOL-tier tools" 'occurrence(s) in'

# Per-role claude default models must match (a one-sided edit once left the sh
# worker/qa seats on the old model while the ps1 moved on).
for role in architect worker qa governor excellence; do
  sh_model="$(tr -d '\r' < "$SH" | sed -nE "s/^[[:space:]]+$role\)[[:space:]]+RESOLVED_MODEL=\"([^\"]+)\".*/\1/p")"
  ps_model="$(tr -d '\r' < "$PS1" | sed -nE "s/^[[:space:]]+$role[[:space:]]+= \"([^\"]+)\"\$/\1/p")"
  if [ -z "$sh_model" ] || [ "$sh_model" != "$ps_model" ]; then
    fail "default $role model differs: moe-agent.sh '$sh_model' vs moe-agent.ps1 '$ps_model'"
  fi
done

# Deferred features must not be advertised by either wrapper.
for deferred in recoverOrphanBaselines parkUnassignedBlocked; do
  if grep -Fq -- "$deferred" "$SH"; then fail "deferred setting '$deferred' is referenced by moe-agent.sh"; fi
  if grep -Fq -- "$deferred" "$PS1"; then fail "deferred setting '$deferred' is referenced by moe-agent.ps1"; fi
done

# Windows PowerShell 5.1 (the JetBrains plugin's native Windows seats) reads a
# BOM-less script as ANSI and cannot parse moe-agent.ps1's non-ASCII text.
[ "$(head -c3 "$PS1" | od -An -tx1 | tr -d ' \n')" = efbbbf ] \
  || fail "moe-agent.ps1 lost its UTF-8 BOM (Windows PowerShell 5.1 then reads it as ANSI and cannot parse it)"

# Postflight fake proxy: both smoke tests run ONE shared fixture,
# scripts/tests/postflight-fake-proxy.js (their private embedded copies once
# drifted apart). Each harness must copy it to its temp proxy path, and neither
# may write a proxy of its own or embed one: a body is recognised by the
# fixture's request-parsing line, which only the shared file may carry.
PROXY_JS="$ROOT_DIR/scripts/tests/postflight-fake-proxy.js"
PF_SH="$ROOT_DIR/scripts/tests/postflight.sh"
PF_PS1="$ROOT_DIR/scripts/tests/postflight.ps1"
PROXY_MARKER="const tool = String(req.params?.name || '').replace(/^moe\./, '');"
if [ ! -f "$PROXY_JS" ]; then
  fail "postflight fake proxy: scripts/tests/postflight-fake-proxy.js is missing"
elif ! grep -Fq -- "$PROXY_MARKER" "$PROXY_JS"; then
  fail "postflight fake proxy: postflight-fake-proxy.js lost its request-parsing line"
fi
for pf in "$PF_SH" "$PF_PS1"; do
  [ -f "$pf" ] || { fail "postflight fake proxy: $(basename "$pf") is missing"; continue; }
  if grep -Fq -- "$PROXY_MARKER" "$pf"; then
    fail "postflight fake proxy: $(basename "$pf") embeds a private fake-proxy body"
  fi
done
if [ -f "$PF_SH" ]; then
  grep -Eq '^[[:space:]]*cp "\$ROOT_DIR/scripts/tests/postflight-fake-proxy\.js" "\$FAKE_PROXY"[[:space:]]*$' "$PF_SH" \
    || fail "postflight fake proxy: postflight.sh does not install postflight-fake-proxy.js to \$FAKE_PROXY"
  if grep -Eq '(>|tee)[[:space:]]*"?\$\{?FAKE_PROXY\b' "$PF_SH"; then
    fail "postflight fake proxy: postflight.sh writes its own \$FAKE_PROXY"
  fi
fi
if [ -f "$PF_PS1" ]; then
  grep -Eq "^[[:space:]]*Copy-Item -LiteralPath \(Join-Path \\\$root 'scripts\\\\tests\\\\postflight-fake-proxy\.js'\) -Destination \\\$fakeProxy -ErrorAction Stop[[:space:]]*$" "$PF_PS1" \
    || fail "postflight fake proxy: postflight.ps1 does not install postflight-fake-proxy.js to \$fakeProxy"
  if grep -Eiq '(Set-Content|Add-Content|Out-File)[^#]*\$fakeProxy\b|WriteAll(Text|Lines|Bytes)\([[:space:]]*\$fakeProxy\b' "$PF_PS1"; then
    fail "postflight fake proxy: postflight.ps1 writes its own \$fakeProxy"
  fi
fi

if [ "$failures" -ne 0 ]; then
  echo "FAIL parity-check.sh: $failures asymmetr$([ "$failures" -eq 1 ] && echo y || echo ies) between moe-agent.sh and moe-agent.ps1" >&2
  exit 1
fi
echo "PASS parity-check.sh"
