# Moe - Development Guide (Current)

This guide describes how to build and run the current implementation in this repo.

---

## Prereqs

- Node.js 24 LTS recommended; supported installer/build lines are 22.22+, 24, and 26
- Java 17+ (for JetBrains plugin build/run)
- Git

---

## Build the Daemon + Proxy

```bash
cd packages/moe-daemon
npm install
npm run build

cd ../moe-proxy
npm install
npm run build
```

Windows helper (build + optional plugin install):
```powershell
.\scripts\install-all.ps1
```

---

## Initialize a Project

**Using the CLI (recommended):**
```bash
# Initialize current directory
node packages/moe-daemon/dist/index.js init

# Initialize a specific path
node packages/moe-daemon/dist/index.js init --project /path/to/project

# Specify a custom project name
node packages/moe-daemon/dist/index.js init --project /path/to/project --name "My Project"
```

`init` now starts the daemon and keeps running. Stop it with `Ctrl+C` or:
```bash
node packages/moe-daemon/dist/index.js stop --project /path/to/project
```

**Using the JetBrains plugin:**
- The plugin can initialize `.moe/` automatically when opening a project
- Or use the IDE action: `Tools → Moe → Initialize Moe`

**Using MCP (programmatic):**
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "moe.init_project",
    "arguments": {
      "projectPath": "/path/to/project",
      "name": "My Project"
    }
  }
}
```

Manual setup is also possible using the schema in `docs/SCHEMA.md`.

---

## Run the Daemon

```bash
node packages/moe-daemon/dist/index.js start --project <path>
```

Optional:
- `--port <port>` to force a port (otherwise 9876 + scan)

Other commands:
```bash
node packages/moe-daemon/dist/index.js status --project <path>
node packages/moe-daemon/dist/index.js stop --project <path>
```

The daemon writes `.moe/daemon.json` with `{ port, pid, startedAt, projectPath }`.

`start`, `stop` and `status` judge an existing `daemon.json` by asking its port's `/health`:
- **Confirmed**: the answer names this project and the recorded pid, at any HTTP status (a 503 is a live but unhealthy daemon). `start` does nothing, `stop` sends it SIGTERM, and `status` says `running`.
- **Stale**: the pid is gone, the connection is refused, or something else answers. `start` and `stop` delete the file (`start` then starts a daemon). `status` says `stopped`, and deletes the file only when the pid is gone.
- **Unverified**: the port takes the connection but never answers, even on a second try that waits `MOE_HEALTH_RETRY_TIMEOUT_MS` (default 3000). `stop` sends no signal, `start` starts nothing, and both keep the file and exit 1 with a line naming the pid. `status` says `unverified`. Check what that pid is and stop it yourself if it is a Moe daemon.

On shutdown a daemon removes `daemon.json` and its lock only while they still name its own pid, so a daemon that was replaced while it ran leaves its successor's files alone. `start` and `_run` drop an agent seat's identity variables (`MOE_WORKER_ID`, `MOE_TASK_ID`, `MOE_SESSION_ID`, `MOE_ATTEMPT_ID`, `MOE_ATTEMPT_GENERATION`, `MOE_RUNNER_PROCESS_STARTED_AT`, `MOE_RUNNER_HOST`, `MOE_WORKER_TYPE`), so a daemon started from an agent's shell does not carry that seat's identity.

---

## Run the MCP Proxy

The proxy reads `.moe/daemon.json` and forwards MCP JSON-RPC over stdio.

```bash
node packages/moe-proxy/dist/index.js
```

Claude Code config example:
```json
{
  "moe": {
    "command": "moe-proxy",
    "env": {
      "MOE_PROJECT_PATH": "/path/to/project"
    }
  }
}
```

---

## Run the JetBrains Plugin

Build the daemon and the proxy first. The plugin build bundles both, and `requireBundledAssets()` in `moe-jetbrains/build.gradle.kts` fails it when either one's `dist/` is missing or older than its `src/`, or its `node_modules/` is missing. Then run Gradle from `moe-jetbrains/` (or open `moe-jetbrains` in IntelliJ/PyCharm and run the same tasks there):

```bash
cd packages/moe-daemon && npm install && npm run build
cd ../moe-proxy && npm install && npm run build
cd ../../moe-jetbrains
./gradlew runIde     # launches a sandbox IDE
./gradlew buildPlugin
```

On Windows, run `.\gradlew.bat runIde` or `.\gradlew.bat buildPlugin` from `moe-jetbrains\`.

The plugin:
- Connects to `ws://127.0.0.1:<port>/ws`
- Auto-starts the daemon (bundled with the plugin) or uses a local repo daemon if available
- Auto-initializes `.moe/` if missing

Notes:
- For local development in this repo, open the repo root (the folder containing `packages/`) so the plugin can auto-start the local daemon.
- If you install the plugin ZIP manually, extract it so the plugin folder contains `lib/` at the top level (e.g., `.../plugins/moe-jetbrains/lib`). If you end up with `.../plugins/moe-jetbrains/moe-jetbrains/lib`, PyCharm will not load the plugin.
- Gradle wrapper maintenance: the committed wrapper pins its Gradle version in `moe-jetbrains/gradle/wrapper/gradle-wrapper.properties` (`distributionUrl`). Keep `moe-jetbrains/gradlew` with LF endings and `moe-jetbrains/gradlew.bat` with CRLF endings; `.gitattributes` enforces this. If the wrapper is regenerated, use Gradle's `wrapper --gradle-version <version> --distribution-type bin` flow (the pinned version, or the one you are moving to) from a trusted Gradle install/distribution, do not hand-edit the binary jar, and validate with `.\gradlew.bat test` on Windows plus `bash -lc 'cd moe-jetbrains && ./gradlew --version'` when bash is available.

---

## Seed Data for the UI

Create epics and tasks through the daemon. Never write `.moe/` files by hand: the daemon is the sole writer of its runtime state.
- JetBrains: **+ Epic** in the board header, **+** in the Backlog column header, or **Tools → Moe → Create Task**.
- VS Code: **Moe: Create Epic** and **Moe: Create Task** in the Command Palette.
- Agents and scripts: `moe.create_epic` and `moe.create_task` (contracts in [MCP_SERVER.md](./MCP_SERVER.md)). From a terminal, with the daemon running: `scripts/moe-call.sh create_epic '{"title":"My epic"}' --project <path>`.

---

## Running Agents

The agent scripts handle daemon startup, MCP config, role documentation injection, and polling:

**Windows (PowerShell):**
```powershell
.\scripts\moe-agent.ps1 -Role architect -Project "C:\your\project"
.\scripts\moe-agent.ps1 -Role worker -ProjectName "MyProject"
.\scripts\moe-agent.ps1 -Role qa -Project "C:\your\project"
.\scripts\moe-agent.ps1 -Role excellence -Project "C:\your\project"
```

**Mac / Linux (Bash):**
```bash
./scripts/moe-agent.sh --role architect --project /your/project
./scripts/moe-agent.sh --role worker --project-name "MyProject"
./scripts/moe-agent.sh --role qa --project /your/project
./scripts/moe-agent.sh --role excellence --project /your/project
```

The owner starts [Excellence](roles/excellence.md) for one pass. It joins
the `Excellence` team by default, never claims a task and reports to the owner.
Claude opens a TUI for follow-up questions; Codex runs once by default.
The wrapper does not loop for this role, even with `-Loop` / `--loop`.

Key flags:
- `-Role` / `--role`: `architect`, `worker`, `qa`, `governor` or `excellence`
- `-Project` / `--project`: Path to your project
- `-ProjectName` / `--project-name`: Look up project from `~/.moe/projects.json` registry
- `-Command` / `--command`: Agent CLI to run (`claude`, `codex`, `gemini`, `grok`, or custom path). `grok` is xAI's Grok Build — install with `irm https://x.ai/cli/install.ps1 | iex` (or `npm install -g @xai-official/grok`) on Windows, `curl -fsSL https://x.ai/cli/install.sh | bash` on Mac/Linux/WSL; auth via `XAI_API_KEY` or `grok login`
- `-CodexExec` / `--codex-exec` forces `codex exec`, including for a governor. Architects, workers and QA already default to one process per task; Excellence defaults to one process per pass. `-Interactive` / `--interactive` requests a TUI. Both modes default to `--yolo` (see [sandbox settings](./CONFIGURATION.md#agent-scripts)). If the installed codex rejects the wrapper's launch argv, the seat stops with `MOE_CLI_ARGV_REJECTED` plus a `@governors` line in `#general` and deregisters (the task returns to the queue) instead of relaunch-looping; `MOE_DISABLE_ARGV_PROBE=1` skips that probe
- `-GrokExec` / `--grok-exec`: Force the `grok` CLI headless (`--prompt-file --yolo`) for roles that default to the interactive TUI (architect/governor/excellence); worker/qa are headless already. The wrapper writes `<project>/.grok/config.toml` (`[mcp_servers.moe]`, plus `[mcp_servers.serena]` when Serena is installed) on every launch
- `-NoLoop` / `--no-loop`: Run once and exit (auto-claiming seats normally poll for new tasks every 30s)
- `-PollInterval` / `--poll-interval`: Seconds between polls (default: 30)
- `-ListProjects` / `--list-projects`: Show registered projects
- `-AutoClaim:$false` / `--no-auto-claim`: Don't auto-claim a task on start
- `-Team <name>` / `--team <name>`: Auto-create/join a team for parallel agent work

### Wrapper post-flight

`moe-agent.sh` and `moe-agent.ps1` run a post-flight block after each agent CLI exit; it is the fleet's only git actor (the daemon is state-only: it writes no git state and never lands, pushes or runs the gate). Both wrappers stay in lock-step — same helper names, reason codes, banners and settings keys — and `scripts/tests/parity-check.{sh,ps1}` fails on any asymmetry. In order:

1. **Status**: `get_context { taskId }` by exact id (a failed lookup is loud — `[WARN]` + `PUSH-BLOCKED: post-flight status lookup failed …` in `#general` — and still lands a checkpoint with `status=UNKNOWN`), plus the epic-final lookup for the gate.
2. **Mode**: `completion` for a worker at `REVIEW`/`DONE`; `checkpoint` for any other exit of a worker/architect/qa session that holds a task (`settings.checkpointCommits`, `MOE_DISABLE_CHECKPOINT`); `none` when `settings.autoCommit=false` (logged, never silent).
3. **Gate**: `settings.qualityGate` (epic-final by default) before a completion — failure → rescue ref `[reason=gate-failed]`, `PUSH-BLOCKED:` chat + comment tail, `break`.
4. **Branch**: `Ensure-MoeSafeBranch` / `ensure_safe_branch` — never `main`/`master`/detached/unborn; peel onto a literal `settings.consolidationBranch` else `moe/work-<yyyy-MM-dd>`; a literal `main`/`master` that the tree is already on means main-direct: stay, no checkout — failure → rescue ref `[reason=peel-failed]`, `break` in both wrappers.
5. **Attribution**: `Resolve-MoeAttribution` / `resolve_attribution` joins the post-CLI dirty snapshot (`git status --porcelain=v1 -z --untracked-files=all --no-renames`, blobs via one `hash-object --stdin-paths`) with the persisted baseline `<gitdir>/moe/baseline/<taskId>.tsv` and `moe.get_commit_scope` → BOARD/ASSERTED/PLANNED/MEASURED candidates, `[skip] <path> MOE_ATTR_*` drops, `[attribution] <K> pre-session dirty path(s) untouched`, `MOE_ATTRIBUTION_UNRESOLVED` leftovers (§ "Attribution" in `docs/CONFIGURATION.md` → `autoCommit`).
6. **Landing**: `Invoke-MoeLanding` / `land_commit` — temp index `GITDIR/moe/idx-<taskId>-<pid>` (`GIT_INDEX_FILE` set per plumbing call only, removed in `finally`), `read-tree` old → `add -- :(literal)p` per candidate (staged blob verified against the snapshot, else `MOE_ATTR_CONCURRENT`) → `write-tree` → `commit-tree` → `update-ref refs/heads/<branch> new old` CAS, 3 attempts, then rescue ref `[reason=ref-contention]` + `MOE_COMMIT_FAILED_REF_CONTENTION`; afterwards `git reset -q -- :(literal)p` for exactly the landed paths (5×2s `index.lock` retry; `MOE_COMMIT_INDEX_REFRESH_FAILED` warn). Hooks only run with `settings.commitHooks=true`, and then only for completion commits (ordinary `git commit` against a private index and detached HEAD, followed by exact tree/parent validation and the same branch CAS). Hook rejection, tree mutation, differing signing/author configuration, or unborn HEAD refuses landing with rescue `[reason=commit-failed]`.
7. **Push**: `Push-MoeBranch` / `push_branch` — completion as before (`-u` on first push; a rejected push is announced, never rebased — `MOE_PUSH_REBASE=1` restores the one `pull --rebase` retry, `rebase --abort` on conflict, for a private checkout; `PUSH FAILED for task <id> — committed locally only; do not review until pushed`); checkpoints only when `settings.checkpointPush` (`CHECKPOINT-UNPUSHED task=<id>` on failure). Note `pull --rebase` refuses in a tree with unstaged tracked changes, so in a busy fleet the retry usually fails and the commit stays local — a visibility problem, never a loss.
8. **Record**: `sha = git log -n1 --grep="Moe-Session: <SID>" <branch>` (rebase-safe) → `moe.record_commit` for **every** outcome (committed/nothing/refused/failed), then the one-line session-ended `moe.chat_send` to `#general` carrying `commit=<sha|none> kind=<k> paths=<n> inferred=<m> unattributed=<u>`.

Every helper returns values instead of `break`/`continue`, every git call runs with `-C <toplevel>` (porcelain paths are toplevel-relative even under `git -C <subdir>`; `show-prefix` converts declared project-relative paths) and `GIT_TERMINAL_PROMPT=0`. Ctrl+C / SIGTERM run a best-effort teardown rescue (`Invoke-MoeTeardownRescue` / `teardown_rescue`: one snapshot, rescue ref `[reason=teardown]`, no push, idempotent) from the ps1 outer `finally` / bash `EXIT` trap **before** deregister — the ps1 `Console.CancelKeyPress` / `PowerShell.Exiting` handlers are inert on PowerShell 5.1. A console-window close, SIGKILL or OOM runs nothing; the persisted baseline makes the next pre-flight of that task (or the BLOCKED-hold / resume-cap idle paths) land a recovery checkpoint first (`MOE_CHECKPOINT_RECOVERED task=<id> sha=<sha>`). Pre-flight also lists lingering `refs/moe/rescue/<taskId>/*` (`[rescue] N rescue ref(s)`) into the agent's dynamic context, and injects the shared-checkout notice (K foreign dirty paths; never revert/stash/`git add -A` them; report every touched path in `complete_step.modifiedFiles`; BLOCKED is a wait state). End-of-session continuity is the agent's responsibility — it writes a Serena `task-<id>-handoff` memory before stopping (see `docs/MEMORY.md`). Post-flight RPC failures are logged as warnings and never block the next wrapper iteration.

Except for Excellence, use these loop flags on both platforms:
- Bash: `--loop` explicitly opts into polling loop mode; `--no-loop` forces one run and exit.
- PowerShell: `-Loop` explicitly opts into polling loop mode; `-NoLoop` forces one run and exit.
- Default behavior is preserved for back-compat: auto-claiming agents poll for new tasks when the poll interval is positive; interactive/no-loop modes stay single-shot. Passing both loop and no-loop flags is a usage error (exit 2).

Smoke tests:
```bash
# Mac / Linux / WSL bash path
bash scripts/tests/postflight.sh
```

```powershell
# Windows PowerShell path
pwsh -NoProfile -File scripts\tests\postflight.ps1
```

```bash
# Wrapper string parity (codes, chat/log prefixes, settings keys, env names) — .ps1 sibling for PowerShell
bash scripts/tests/parity-check.sh
```

Both smoke tests verify the same contract through ONE shared fake proxy, `scripts/tests/postflight-fake-proxy.js`, which each harness copies to its temp dir; `parity-check.sh` and `parity-check.ps1` fail if either harness embeds a private copy again. Its env knobs are `FAKE_CLAIM_MODE=resume|blocked|idle|noteam|noteam-until-joined|finalizing`, `FAKE_CLAIM_ONCE` / `FAKE_CLAIM_LIMIT` / `FAKE_CLAIM_TOKENS` / `FAKE_CLAIM_LAUNCH`, `FAKE_TASK_STATUS`, `FAKE_ATTEMPT_PHASE`, `FAKE_SIBLING_ORDER`, `FAKE_LIST_TASKS_TRUNCATED`, `FAKE_GET_CONTEXT_FAIL`, `FAKE_ADOPTED_TASK_ID`, `FAKE_CTX_IS_EPIC_FINAL` / `FAKE_CTX_IS_EPIC_FINAL_AT`, `FAKE_SCOPE_PEER_DECLARED` / `FAKE_SCOPE_PEERS_ACTIVE` / `FAKE_SCOPE_PEER_ACTIVE` / `FAKE_SCOPE_DECLARED_FIELD` for `get_commit_scope`, `FAKE_EVIDENCE_MODE` / `FROZEN_MODE` for the candidate, check, finalize and receipt recorders, `FAKE_HEARTBEAT_REATTACH` / `FAKE_HEARTBEAT_ATTEMPT` / `FAKE_REATTACH_REFUSE` for reattach, `FAKE_JOIN_FULL` / `FAKE_JOIN_FULL_UNTIL` for team joins, `FAKE_MENTION`, and `FAKE_ACCOUNT_HOME` / `FAKE_ACCOUNT_WAIT_ONCE` for account leases; the fake `record_commit` writes a `<project>/.moe/record_commit.jsonl` ledger. The harnesses check that the session-ended message reaches `#general`; scenarios A–E (pathspec-only completion commits, the two `MOE_COMMIT_REFUSED_*` refusals, peer index entries surviving) stay green; and the landing scenarios F–X cover BLOCKED / WORKING / `role=architect` checkpoints, baseline-based `MOE_ATTR_PREEXISTING` skips, peer-declared and asserted-but-unchanged paths (with and without the daemon's `declared` field: `MOE_ATTR_ASSERTED_FOREIGN` for history-only bytes a session did not produce, in an exit landing and in a crash recovery), tool-written files (stream-json fixture), `MOE_CHECKPOINT_RECOVERED` recovery of a lingering baseline, CAS retry via `MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF`, own-task-record staging, gate / peel / rejecting-hook failures landing in `refs/moe/rescue/task-postflight/*` with HEAD unchanged, unborn HEAD, `status=UNKNOWN`, and (bash only) `kill -INT` teardown. (The wrapper no longer writes a session-summary file — cross-session memory moved to the Serena MCP server, where the agent writes a `task-<id>-handoff` note before stopping.) They are self-contained and skip with exit 0 when an integration prerequisite such as a runnable Node.js is unavailable.

CI runs these two harnesses only in the nightly: `postflight.sh` takes about 45 min on ubuntu-latest and `postflight.ps1` 85-110 min per PowerShell engine on windows-latest, too long for per-push PR CI. `.github/workflows/nightly.yml` (a daily cron plus `workflow_dispatch` with a `ref` input) calls `ci.yml` with `full: true` for each ref in the `NIGHTLY_REFS` repository variable, a JSON array (unset: `["main"]`). PR CI keeps the fast legs: `worktree-landing.sh` and `parity-check.sh` on Linux, `worktree-landing.ps1` under Windows PowerShell 5.1 and `parity-check.ps1` under PowerShell 7 on Windows. GitHub fires `schedule` only from main's copy of nightly.yml; to run a branch's own full set before it reaches main, use `gh workflow run ci.yml --ref <branch> -f full=true`.

### Running a Team (Parallel Agents)

Launch a full team of agents (architect + worker + QA) working on the same epic:

**Windows (PowerShell):**
```powershell
.\scripts\moe-team.ps1 -Project "C:\your\project"
.\scripts\moe-team.ps1 -Project "C:\your\project" -NoQa       # Skip QA agent
.\scripts\moe-team.ps1 -Project "C:\your\project" -NoArchitect # Skip architect
```

**Mac / Linux (Bash):**
```bash
./scripts/moe-team.sh --project /your/project
./scripts/moe-team.sh --project /your/project --no-qa
./scripts/moe-team.sh --project /your/project --no-architect
```

Each agent runs in its own terminal window and claims tasks matching its role.

The script loads role-specific documentation from `.moe/roles/<role>.md` (project-level) with fallback to `docs/roles/<role>.md` (bundled with plugin or install).

---

## Plugin Bundling

Both IDE plugins bundle everything needed to run agents. The JetBrains zip ships a `moe-jetbrains/` directory (the installed plugin directory). The VS Code extension ships `moe-vscode/bundled/`, which becomes `extension/bundled/` in the `.vsix`. Both have the same layout below `<root>`, except `lib/`:

```
<root>/                 (JetBrains: moe-jetbrains/ · VS Code: bundled/)
├── lib/                # Plugin JARs (JetBrains only)
├── daemon/             # moe-daemon dist minus *.test.* / *.spec.*, its package.json, node_modules with only its lockfile's production packages (no devDependencies, no .bin)
├── proxy/              # moe-proxy dist minus *.test.* / *.spec.*, its package.json, node_modules with only its lockfile's production packages (no devDependencies, no .bin)
├── scripts/
│   ├── moe-agent.ps1, moe-agent.sh, moe-call.sh   # the .sh files are LF-normalized
│   ├── prompt-cache*.mjs, usage-receipt.mjs, usage-session.mjs, usage-report.mjs, analyze-usage.mjs
│   ├── moe-account-lease.mjs, moe-serena-ignore.mjs
│   ├── local-runner/   # everything except *.test.* / *.spec.* and any tests/, __tests__/, fixtures/, __fixtures__/ dir
│   │                   # (includes certified-provider.json, multipass.mjs, doctor.mjs, cli.mjs, vm-control.mjs)
│   └── mods/           # everything except *.test.ts and .claude-plugin/types/
└── docs/
    ├── roles/          # the whole docs/roles/ dir
    └── skills/
```

JetBrains copies these from the repo in `build.gradle.kts` (`prepareSandbox`, also run by `buildPlugin`); VS Code copies them in `moe-vscode/scripts/bundle-assets.mjs`, which `vscode:prepublish` runs. Both builds read the `scripts/` and `docs/` lists from `scripts/bundle-manifest.json` (its `comment` member states the copy rules); the daemon and proxy copies stay in each build. When building from source, ensure daemon and proxy are built first:

```bash
cd packages/moe-daemon && npm install && npm run build
cd ../moe-proxy && npm install && npm run build
cd ../../moe-jetbrains && ./gradlew buildPlugin
```

### Packaging guards

Three guards keep a bundle complete and test-free:

1. **Required-asset lists that fail the build.** JetBrains `requireBundledAssets()` (run in `prepareSandbox`'s `doFirst`) and the checks in `bundle-assets.mjs` fail on a missing or stale (older than its `src/`) daemon or proxy `dist`, on missing `node_modules`, and on a missing `local-runner/` `certified-provider.json`, `multipass.mjs`, `doctor.mjs`, `cli.mjs` or `vm-control.mjs`. Both builds also fail, before copying anything, on any file or directory the manifest names that is missing (its required `local-runner/` files included), and on a malformed manifest.
2. **Packaged checks in `node scripts/tests/onboarding.mjs <extracted bundle>`.** They require the helper files above. They run the bundled `vm-control.mjs` with no arguments and expect exit 2 with `{"code":"VM_CONTROL_INPUT_INVALID"}`, which proves its whole import closure loads from the bundle. They also fail on any test artifact under `daemon/`, `proxy/` or `scripts/` (`node_modules` is skipped). The full onboarding flow then runs on the bundled daemon and proxy. CI runs it on the extracted JetBrains zip (`build-plugin`, 'Verify packaged JetBrains onboarding'); `release.yml` ('Verify packaged onboarding') also runs it on the extracted `.vsix`.
3. **`scripts/tests/local-runner-bundle.test.mjs`** runs the real VS Code bundler on a fixture and replays onboarding's packaged checks on its output. It also checks the manifest's lists, that neither build file re-lists them, and `ci.yml`. CI runs it on ubuntu, windows and macos ('Test local runner prerequisite bundles').

### Client verification record (CQ-I)

What proves each client contract, where it runs, and what is not certified. Evidence for a given change (counts, versions, dates) belongs in that task's completion record, not here.

| Contract | Proved by | Where it runs | Not certified |
|---|---|---|---|
| `/ws` `CLIENT_HELLO` and approval admission | Daemon vitest `src/server/WebSocketServer.test.ts` ('capability negotiation v1') and `src/server/planApproval.test.ts` | CI `test-typescript` (ubuntu) | No IDE sends `CLIENT_HELLO`: there is no sender in `moe-jetbrains/src/main` or `moe-vscode/src` |
| Shared verdict corpus (approval binding, reconnect, managed-VM decode) | `moe-jetbrains/src/test/resources/client-verdicts.json` (sections `approval`, `vm`), read by JUnit `ClientVerdictCorpusTest` and by node:test `moe-vscode/tests/plan-review.test.cjs` and `managed-vm-verdicts.test.cjs` | JUnit: CI `build-plugin` (ubuntu). node:test: 'Test VS Code daemon startup' (ubuntu, windows, macos) | JetBrains JUnit runs on ubuntu only |
| Packaging | The three guards above | Guard 1: every plugin build. Guard 2: CI `build-plugin` (JetBrains zip), `release.yml` (JetBrains zip and `.vsix`). Guard 3: CI ubuntu, windows, macos | CI does not run onboarding on the VS Code bundle; only `release.yml` does |
| Windows engines | Both IDEs launch Windows seats with Windows PowerShell 5.1 (`powershell`): JetBrains `util/TerminalAgentLauncher.kt` `powerShellLine`, VS Code `src/util/AgentLauncher.ts` `buildPowerShellCommand`. PR CI `windows-latest` runs the landing-guard suites under Windows PowerShell 5.1 and PowerShell 7, `worktree-landing.ps1` under 5.1, `parity-check.ps1` under 7, onboarding on Windows Node, and the VS Code tests; the nightly adds the wrapper post-flight suites under 5.1 and 7, `worktree-landing.ps1` under 7, and `agent-git-guard.test.mjs` and `protected-agent-command.test.mjs` under both | CI `build-all-platforms` (windows-latest); the post-flight suites and those two files only in `nightly.yml` | JetBrains JUnit does not run on Windows |
| Native provider smoke and isolation certification | `node scripts/local-runner/cli.mjs certify --work-dir <abs>`, and `native-smoke --work-dir <abs>` (provider-support evidence only, never certification). Per-platform state: [CERTIFICATION.md](CERTIFICATION.md#certified-platforms) | Operator-invoked on real hardware; never in CI | This row states no result; read the linked section |
| Headless only | Every row above runs headless (vitest, JUnit, node:test, Node scripts); the Managed VMs tests use fakes | CI and local | No IntelliJ sandbox (`runIde`) or VS Code Extension Host interaction is certified, and no test launches a real VM |
| The daemon decides whether `verified-local` is ready | The daemon refuses it with `EXECUTION_PROFILE_NOT_READY` until its held readiness is ready (`packages/moe-daemon/src/delivery/executionProfile.ts`, its test and `readinessHolder.test.ts`). Neither Managed VMs view says whether it is ready (`ManagedVmPresentationTest`, `managed-vm.test.cjs`, `managed-vm-runtime.test.cjs`). VS Code settings never send `executionProfile` or `deliveryPolicy` (`settings-wire.test.cjs`, S6) | Daemon: CI `test-typescript`. Clients: as the corpus row | Neither IDE offers `verified-local` |

---

## Current Feature Coverage

Implemented now:
- Board UI with 5 columns (Awaiting Approval displays in Planning)
- Drag/drop status change
- Task detail dialog (approve/reject/reopen)
- Epic create, edit and delete (`CreateEpicDialog`, `EpicDetailDialog`) and task creation (`CreateTaskDialog`, also the `Moe.CreateTask` action)
- Worker status (`WorkerPanel`), project settings (`MoeSettingsDialog`), the status bar widget (`MoeStatusBarWidget`) and IDE notifications (`MoeNotificationService`)
- Daemon state manager + file watcher
- MCP tools: `get_context`, `submit_plan`, `check_approval`, `start_step`, `complete_step`, `complete_task`, `report_blocked`, `propose_rail`, `list_tasks`, `get_next_task`, `claim_next_task`, `search_tasks`, `qa_approve`, `qa_reject`, `create_task`, `create_epic`, `update_epic`, `delete_task`, `delete_epic`, `get_activity_log`, `unblock_worker` (seat-only; `resolveBlocks: true` clears the block), `set_task_status`, `get_commit_scope`, `record_commit`, `declare_files`

See `docs/PLUGIN_SPEC.md` and `docs/UI_SPEC.md` for the roadmap.

---

## Troubleshooting

### Common Issues

- **Daemon not running**: Start with `node packages/moe-daemon/dist/index.js start --project <path>`.
- **Proxy says daemon not running**: Check `.moe/daemon.json` and port.
- **Plugin shows "Disconnected"**: Check daemon status and port in `.moe/daemon.json`.
- **"Start Agents" says Terminal plugin not available**: Enable the **Terminal** plugin in `Settings > Plugins` and restart the IDE.

### Mac-Specific Issues

- **Permission denied on scripts**: Run `chmod +x scripts/*.sh`
- **python3 not found**: Install via `brew install python3`
- **Port 9876 in use**: Daemon will scan for next available port, check daemon.json for actual port
- **Apple Silicon vs Intel**: Both work identically; verify Node.js architecture with `node -p process.arch`

For detailed Mac setup and verification checklist, see [MAC_INSTALL.md](./MAC_INSTALL.md).

### WSL (Windows Subsystem for Linux) Issues

When running Moe in WSL:

**Path Conversion**
- Windows paths like `C:\Users\...` need conversion to `/mnt/c/Users/...`
- The `moe-agent.sh` script handles this automatically
- For manual commands, use the WSL path format

**Setup**
```bash
# Access Windows project from WSL
cd /mnt/c/Users/yourname/projects/myproject

# Or use wslpath to convert
wslpath -u "C:\Users\yourname\projects\myproject"
```

**Common WSL Issues**
- **Path not found**: Ensure you're using `/mnt/c/...` format, not `C:\...`
- **Permission denied**: Windows filesystem permissions may differ; try `chmod +x` on scripts
- **Node not found**: Install Node.js 24 LTS in WSL separately (the daemon needs 22.22+, 24 or 26): `curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs`
- **python3 not found**: `sudo apt-get install python3`
- **Daemon can't write files**: Check Windows file has write access from WSL

**External edits on Windows drives**

When the daemon runs inside WSL and the project is on a Windows drive mounted
under `/mnt/<drive>` (v9fs), the mount does not deliver native change events.
The daemon polls only `.moe/project.json`, so manual edits there, including
toolbox approvals and revocations, take effect without a restart. External
edits to other `.moe/` files are read at the next state reload or restart.
Native filesystems and a Windows daemon serving WSL agents still use
event-based watching.

**Networking**
- WSL2 uses a different IP than Windows host
- The daemon binds `127.0.0.1` by default, and WSL in NAT mode cannot reach the Windows loopback. For WSL agents against a Windows daemon, start the daemon with `--host wsl` (or `MOE_BIND_HOST=wsl`): it then also listens on the WSL adapter, and agents reach it through the WSL gateway. In JetBrains on Windows, the **Start Agents** menu toggle **Run Agents in WSL (Linux)** restarts the daemon that way. Mirrored networking uses loopback. See [WSL agents cannot reach the Windows daemon](./TROUBLESHOOTING.md#wsl-agents-cannot-reach-the-windows-daemon).
- If using Docker in WSL, ensure Docker Desktop WSL integration is enabled

**IDE Integration**
- When using JetBrains IDE on Windows with WSL projects:
  - Open project via `\\wsl$\Ubuntu\...` path in Windows
  - Or use Remote Development with WSL backend
  - The plugin connects to the daemon at `ws://127.0.0.1:<port>/ws`. WSL agents that use a Windows daemon need the `--host wsl` bind described under **Networking**.

### General Troubleshooting

For comprehensive troubleshooting guide, see [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).

---

## Where to Look in Code

- Daemon: `packages/moe-daemon/src/`
- Proxy: `packages/moe-proxy/src/`
- JetBrains Plugin: `moe-jetbrains/src/main/kotlin/com/moe/`
- VSCode Extension: `moe-vscode/src/`

---

## Shared Patterns Between IDE Plugins

Both the JetBrains plugin and VSCode extension share common architectural patterns for consistency and maintainability.

### Daemon Communication

Both plugins communicate with the daemon via WebSocket at `ws://host:port/ws`:

| Pattern | JetBrains (Kotlin) | VSCode (TypeScript) |
|---------|-------------------|---------------------|
| Client class | `MoeProjectService` | `MoeDaemonClient` |
| Connection mgmt | `connect()`, `disconnect()` | `connect()`, `disconnect()` |
| Auto-reconnect | Yes (5s delay, 10 attempts); after `DAEMON_SHUTTING_DOWN` or a 1001 close it only follows daemon.json (1, 2, 4, then 8 s; 10 attempts) and never starts a daemon | Yes (5, 10, 20, then 30 s; 10 attempts; also when a first connect finds no daemon); after `DAEMON_SHUTTING_DOWN` it only follows daemon.json and never starts a daemon |
| Heartbeat | PING/PONG | PING/PONG |

### Message Protocol

Both use the same JSON message format:

```json
{ "type": "MESSAGE_TYPE", "payload": { ... } }
```

Inbound messages: `STATE_SNAPSHOT`, `TASK_UPDATED`, `TASK_CREATED`, `PONG`
Outbound messages: `GET_STATE`, `UPDATE_TASK`, `APPROVE_TASK`, `REJECT_TASK`, `REOPEN_TASK`, `PING`

### UI Components

| Component | JetBrains | VSCode |
|-----------|-----------|--------|
| Board view | `MoeToolWindowPanel` (Swing) | `BoardViewProvider` (webview editor tab; the sidebar's Task Board entry opens it) |
| Status indicator | `MoeStatusBarWidget` | `ConnectionStatusBar` |
| Task detail | `TaskDetailDialog` (modal) | Quick pick + webview panel |
| State events | `MoeStateListener` interface | `EventEmitter` pattern |

### Activation

| Trigger | JetBrains | VSCode |
|---------|-----------|--------|
| Condition | Project opened | `workspaceContains:.moe`, `onView:moe.board`, `onWebviewPanel:moe.boardPanel`, `onCommand:moe.connect` |
| Auto-connect | On project open | On activation (configurable) |
| Config location | `MoeSettingsDialog` (writes `.moe/project.json` `settings` through `UPDATE_SETTINGS`) | `vscode.workspace.getConfiguration('moe')` |

### Code Reuse Opportunities

While the platforms differ (Kotlin/Swing vs TypeScript/Webview), these areas could share code if extracted:

1. **Type definitions**: Task, Epic, Step, StateSnapshot interfaces
2. **Message protocol constants**: Message types, status values
3. **Board layout logic**: Column order, status mapping
4. **Validation rules**: Status transitions, field requirements

Currently each plugin implements these independently for simplicity, but a shared TypeScript library could be extracted to `packages/moe-common/` if the codebase grows.

---

## Docker (Optional - Advanced)

> **Note:** Docker is NOT required to use Moe. Most users should use the native installation methods above. Docker is provided as an alternative for containerized deployments, CI/CD pipelines, or isolated testing environments.

Build and run using Docker:

```bash
# Build the image
cd packages/moe-daemon
docker build -t moe-daemon .

# Run it for your project, from the project's root
cd /path/to/project
docker run -d --name moe-daemon --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:9876:9876 \
  -v "$PWD":"$PWD" -e MOE_PROJECT_PATH="$PWD" \
  moe-daemon
```

Why each flag is needed:

- `-p 127.0.0.1:9876:9876` publishes the daemon on host loopback only, because `/mcp` has no authentication and a port published without an address is reachable on every host interface. Keep 9876 on both sides: host clients take the port from the `.moe/daemon.json` the container writes. Inside the container the image sets `MOE_BIND_HOST=0.0.0.0`, because a published port reaches the container's network interface, never its loopback.
- `-v "$PWD":"$PWD" -e MOE_PROJECT_PATH="$PWD"` mounts the project at the absolute path it has on the host. The daemon reports that path in `.moe/daemon.json` and on `/health`, and moe-proxy and the IDE plugins refuse a daemon that reports another project's path. On a Windows host, mount `D:\x` at `/mnt/d/x` and set `MOE_PROJECT_PATH=/mnt/d/x`: those clients treat `D:\x` and `/mnt/d/x` as the same project.
- `--user "$(id -u):$(id -g)"` runs the daemon as you, so it can write the project's `.moe/`. The image's own user is uid 1001.

Or use docker-compose. It mounts `${PWD}` the same way, so run it from the project's root:

```bash
# From the project root (here, this repo)
MOE_UID=$(id -u) MOE_GID=$(id -g) docker-compose up -d

# View logs
docker-compose logs -f moe-daemon

# Stop
docker-compose down
```

See [CONFIGURATION.md](./CONFIGURATION.md) for environment variables.
