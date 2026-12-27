# Configuration Reference

This document covers all configuration options for Moe's Tavern.

---

## Environment Variables

### Daemon Configuration

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `MOE_PROJECT_PATH` | Path to project containing `.moe/` folder | Current directory | `/home/user/myproject` |
| `MOE_DEFAULT_PORT` | WebSocket/HTTP server port (auto-scans upward if taken) | `9876` | `9900` |
| `MOE_PORT_RANGE` | How many ports to scan past the default | `50` | `100` |
| `MOE_BIND_HOST` | Bind address or `wsl`: loopback plus the non-internal IPv4 addresses of each `vEthernet (WSL...)` adapter, on one port. Recorded as `bindHost` in daemon.json for values other than `127.0.0.1`, including the literal `wsl`. | `127.0.0.1` | `wsl` |
| `MOE_SPAWN_PROOF_KEY` | Set by the IDE (VS Code) for a protected-profile spawn, never by hand; exactly 64 hex characters. `_run` keeps the key in memory and removes it from its own environment; `/health?challenge=<64 lowercase hex>` answers with `spawnProof`, its HMAC-SHA256 over the ASCII challenge, never the key. | unset | — |
| `MOE_SHUTDOWN_TIMEOUT_MS` | Grace period for clean shutdown | `10000` | `5000` |
| `LOG_LEVEL` | Logging verbosity | `info` | `debug`, `warn`, `error` |
| `LOG_MAX_SIZE_MB` | Max activity.log size before rotation | `10` | `5` |
| `LOG_RETENTION_COUNT` | Number of rotated logs to keep | `5` | `3` |
| `MOE_ACCOUNTS_FILE` | The machine's Claude account list for rotation (daemons and the `accounts` CLI). The account folders (`claude-accounts/`) and usage files (`claude-usage/`) sit next to it. See `docs/MCP_SERVER.md`, **Claude Account Rotation** | `~/.moe/claude-accounts.json` | `D:\moe\claude-accounts.json` |
| `MOE_CLAUDE_BIN` | The claude binary the `accounts` CLI runs for sign-in, check and sign-out (a `.js`/`.mjs`/`.cjs` file runs under the CLI's node; tests use this for a fake claude). Under the protected profile, where both IDEs pass `--protected-project`, a path must be an absolute file outside the project, and a bare name is looked up only on absolute PATH entries outside it (`MOE_PROTECTED_CLAUDE_REFUSED` / `MOE_PROTECTED_CLAUDE_NOT_FOUND`; see docs/TROUBLESHOOTING.md, **Sign-in refused under the protected profile**) | `claude` on PATH | `C:\Users\me\.local\bin\claude.exe` |
| `MOE_RUNNER_KEY_DIR` | Directory of the host-only `/runner` channel keys, read by the daemon and the local-runner client (`scripts/local-runner/runner-client.mjs`). One `<first 32 hex of sha256(projectPath)>.key` file per project, created by the daemon at start, mode 0600 in a 0700 directory. Keep it outside every project tree and out of every guest; never copy, commit or paste a key. Under `legacy` and `observe` a host agent running as the same user can read it, so no trust is claimed there (see `docs/ARCHITECTURE.md`, **The verified-local path**) | `~/.moe/runner-keys` | `/home/me/.moe/runner-keys` |

(Advanced tuning — see `packages/moe-daemon/src/index.ts` and the util that reads each: port/lock `MOE_SOCKET_TIMEOUT_MS`, `MOE_HEALTH_RETRY_TIMEOUT_MS` (default 3000: the second `/health` wait before `start`/`stop`/`status` call a silent daemon.json daemon unverified), `MOE_PORT_CHECK_INTERVAL_MS`, `MOE_PORT_READY_TIMEOUT_MS`, `MOE_LOCK_RETRY_DELAY_MS`, `MOE_LOCK_STALE_TIMEOUT_MS`, `MOE_HTTP_CLOSE_TIMEOUT_MS`; state/limits `MOE_STATE_LOAD_TIMEOUT_MS`, `MOE_MCP_MAX_BATCH_SIZE`, `MOE_MAX_COMMENTS_PER_TASK`, `MOE_MAX_COMMITS_PER_TASK` (cap on `task.commits`, default 50, newest kept); rate limiting `MOE_RATE_LIMIT_ENABLED` (`false` turns it off), `MOE_RATE_LIMIT_WINDOW_MS` (default 1000) and `MOE_RATE_LIMIT_MAX_REQUESTS` (default 100), one limiter shared by every MCP client, where a non-numeric, zero or negative value falls back to the default with a warning, as `MOE_MCP_MAX_BATCH_SIZE` does; proposal cleanup `MOE_PROPOSAL_PURGE_INTERVAL_MS`, `MOE_PROPOSAL_PURGE_AGE_MS`, `MOE_PROPOSAL_SNAPSHOT_RETENTION_MS`; log compression `LOG_COMPRESSION_TIMEOUT_MS`.)

**WebSocket Origin rule.** The daemon refuses any WebSocket upgrade that carries an `Origin` header (`Sec-WebSocket-Origin` too), on every path (`/ws`, `/mcp`, `/runner`), with HTTP 403 before any message is processed. That includes the values `null` and empty. Browsers always send `Origin` on a WebSocket upgrade and apply no CORS to it. No Moe client sends one: the IDE plugins, moe-proxy, the Claude plugin hook and the local runner. The allowed set is empty, and it has no setting or environment knob. `/runner` still requires its key on top of this rule. See `docs/TROUBLESHOOTING.md`, **WebSocket upgrade refused with HTTP 403**.

`--host wsl` selects the same mode as `MOE_BIND_HOST=wsl`; any `--host` value takes precedence over `MOE_BIND_HOST`. With no WSL adapter (mirrored networking or a non-Windows host), it binds only loopback. JetBrains' **Run Agents in WSL** mode passes `--host wsl`; older plugin builds passed `0.0.0.0`, and a daemon they started keeps that bind, across supervised crash restarts too, until the updated plugin restarts it. An explicit `--host 0.0.0.0` still listens on every IPv4 interface and is **not recommended**.

### Proxy Configuration

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `MOE_PROJECT_PATH` | Project path (used to locate `.moe/daemon.json`) | Current directory | `/home/user/myproject` |
| `MOE_MESSAGE_TIMEOUT_MS` | Per-message timeout for forwarded MCP calls (every call except the three blocking long-polls). Also bounds the proxy's WebSocket handshake, to at most 10 s, so a daemon that accepts the connection but never answers counts as a failed connect and the proxy reconnects | `30000` | `60000` |
| `MOE_BLOCKING_TIMEOUT_MS` | Per-request deadline of the blocking long-polls `moe.wait_for_task`, `moe.chat_wait` and `moe.wait_for_resource`. In a session that never sent `initialize` (a wrapper one-shot RPC), stdin EOF does not cut short a request already sent to the daemon: it finishes up to its own deadline (this one for the three blocking tools, `MOE_MESSAGE_TIMEOUT_MS` for every other call). A message still queued because no daemon connection is open gets the 2s drain, and initialized sessions keep the 2s drain (`packages/moe-proxy/README.md`, One-shot calls) | `660000` | `120000` |
| `MOE_PROXY_ONESHOT_DEADLINE_MS` | Wrapper-only absolute bound for one proxy process, in Unix epoch ms, over connect, queue, send and EOF drain. At expiry: one error per pending id (one null-id error when none is pending), exit 1. Blank = unset; any other non-digit or unsafe value fails closed (exit 1, no connection) | Unset | `1793366400000` |
| `MOE_WORKER_ID` | Worker id added to `tools/list` and to calls that omit it (except `moe.get_activity_log`, where it filters). On `moe.toolbox` actions `run` and `result` a different caller value is refused `EXECUTION_IDENTITY_SUBSTITUTED` even for `project` scope, which accepts no seat fields | Set by agent launchers | `worker-1` |
| `MOE_RUNNER_PROCESS_STARTED_AT` | Runner process identity added, with `MOE_RUNNER_HOST`, to a `moe.claim_next_task` that names neither `processStartedAt` nor `host`, so a task the CLI claims inside its session can be reattached after a daemon restart. Both must be non-blank, else neither is sent | Set by agent launchers for architect, QA and governor seats only | `12345@987654` |
| `MOE_RUNNER_HOST` | Host half of that runner identity | Set by agent launchers for architect, QA and governor seats only | `build-box` |
| `MOE_WORKER_TYPE` | The agent CLI the launcher started (`CLAUDE`, `CODEX`, `GEMINI`, `GROK` or `COPILOT`), added as `workerType` to `moe.claim_next_task` and `moe.join_team` under every spelling, even when the call names its own `workerId`. A call that sets `workerType` keeps it; a blank value sends nothing. The daemon records it as `worker.type`: an exact name, anything else `CLAUDE`, and an omitted key leaves an existing seat's type alone | Set by agent launchers | `CODEX` |
| `MOE_DAEMON_HOST` | Connect-host override (WSL agent mode: reach a Windows-owned daemon via the WSL gateway) | Loopback | `172.29.32.1` |
| `MOE_SESSION_ID` | The session incarnation `<workerId>@<preflight-iso>`, minted by the launchers once per CLI launch. It is `moe.record_commit`'s `sessionId`, and `moe-proxy` stamps it as `sessionId` onto `moe.get_context`, `moe.start_step`, `moe.complete_step`, `moe.complete_task`, `moe.qa_approve`, `moe.qa_reject` and `moe.toolbox` (`run` and `result` only). At most 255 characters, no NUL, CR or LF; a malformed value is refused `EXECUTION_IDENTITY_INVALID` | Set by agent launchers | `worker-1@2026-10-26T09:50:41Z` |
| `MOE_ATTEMPT_ID` / `MOE_ATTEMPT_GENERATION` | The seat's execution attempt, both or neither. The id matches `[A-Za-z0-9_-]{1,128}`; the generation is a positive, plain-decimal safe integer, sent to the daemon as a JSON number. `moe-proxy` stamps them onto `moe.start_step`, `moe.complete_step`, `moe.complete_task`, `moe.qa_approve`, `moe.qa_reject` and `moe.toolbox` (`run` and `result` only). A caller value that differs is refused `EXECUTION_IDENTITY_SUBSTITUTED` (`-32003`); a malformed or half pair is refused `EXECUTION_IDENTITY_INVALID` (`-32602`). With no identity env the proxy forwards unchanged | Set by the launcher's verified attempt pin; blank when it cannot verify | `attempt-0a1b…` / `3` |

### Agent Scripts

To keep agent temporary files on the same drive as each project, create an empty
`~/.moe/use-repo-scratch` file in your user profile. Windows and WSL use their
respective home directories. The next launch sets `TEMP`, `TMP` and `TMPDIR` to
`<project>/.scratch/<worker-id>/tmp-<random>` for that process and its children.
Task worktrees keep using the original project's directory. The CLI, Git guard
and landing check share that location. The launcher prints the chosen path
and tells agents to use the inherited temp folder for exports and large copies.
Export a pinned revision with `git archive` to avoid copying scratch into itself.

The launcher adds the project's `.scratch` directory to `GIT_CEILING_DIRECTORIES`.
Git commands inside a plain source export stop there, so they cannot accidentally
use the live repository above it. A nested clone or worktree uses its own Git
metadata. The launcher keeps existing limits. If the project path contains the
Git path list separator (`;` on Windows, `:` on Unix), choose a different path or
set `MOE_REPO_SCRATCH=0` for that launch.

The launcher checks that Git ignores the seat's folder and creates a self-ignoring
`.scratch/.gitignore` containing `*` if needed. It preserves existing ignore rules.
It stops before claiming a task if it cannot create a private directory. Commands
that explicitly specify their own output paths keep using those paths.

Before its first claim and after each CLI run, the launcher deletes from these
`tmp-*` folders what a build tool or Git can make again:

- build caches with a standard `CACHEDIR.TAG` file, such as Cargo's `target`, and
  each `node_modules`;
- in a plain copy of the project, the files whose content Git has.

It does this in its own seat's folder and, at most once an hour for the project,
in the folders of seats that the daemon no longer lists. It stops after about a
minute, and the next time goes on. A cache or copy that changed in the last 6
hours stays (`MOE_SCRATCH_KEEP_MIN`), because a shared command can outlive the
session that started it. Everything else stays: notes, scripts, logs, new and
changed source files, clones and worktrees.

Before you delete the rest of a `tmp-*` folder, wait until the seat and its
children exit, and inspect the folder for evidence. Keep other seats' files and
recovery worktrees intact. Remove the profile marker to resume inheriting the
system temp directory on future launches.

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `MOE_REPO_SCRATCH` | Use `1` for project-local temp or `0` to inherit the caller's temp settings for this launch | Follow the user profile marker | `1` |
| `MOE_SCRATCH_KEEP_MIN` | Minutes that an unchanged build cache or source copy stays in a project-local temp folder after its session. `0` keeps none; anything but digits is `360` | `360` | `1440` |
| `MOE_WORKER_ID` | Worker identifier | Generated per launch | `worker-1` |
| `MOE_SESSION_ID` | Set by the launchers on every launch as `<workerId>@<preflight-iso>` (the sessionId for `moe.record_commit`, and the one `moe-proxy` stamps onto the execution tools). Wrapper-only RPCs (post-flight and adoption `get_context` reads) blank it for that one call so they mint no receipt | Set per launch | `worker-1@2026-10-26T09:50:41Z` |
| `MOE_ATTEMPT_ID` / `MOE_ATTEMPT_GENERATION` | Set after a claim (or the held task of a resume) only once the attempt record verifies against the store; both blank otherwise, and reset at the top of each loop so no CLI inherits a previous task's attempt | Set per verified claim | `attempt-0a1b…` / `3` |
| `MOE_WORKER_TYPE` | Exported on every launch from the CLI the wrapper detects in its command (`codex` → `CODEX`, `gemini` or `agy` → `GEMINI`, `grok` → `GROK`, `copilot` → `COPILOT`, anything else → `CLAUDE`), never from the role or model, replacing an inherited value. The next `claim_next_task` or `join_team` records it, so a seat relaunched under another CLI shows its new type in `list_workers` and `chat_who`. Codex gets it in the per-seat `mcp_servers.moe` override (a value persisted in `.codex/config.toml` is dropped); grok's config carries the literal `${MOE_WORKER_TYPE:-}`; copilot's per-launch MCP JSON carries the value. Display metadata only: it does not prove the seat can produce a TOOL witness and authorizes nothing | Set per launch | `GROK` |
| `MOE_SERENA_PATH` | Serena binary for the injected MCP server | `~/.local/bin/serena` | `/opt/serena/serena` |
| `MOE_SERENA_PROJECT` | Serena project root override (multi-repo workspaces) | Moe project root | `/repo/backend` |
| `MOE_SERENA_IGNORE_OVERRIDE` | `0` turns off the launchers' Serena ignore override (`scripts/moe-serena-ignore.mjs`; see "Serena startup ignore override" in `docs/MEMORY.md`) and removes a block it wrote earlier | On | `0` |
| `MOE_NODE_COMMAND` | Node.js executable (JetBrains plugin daemon spawn) | `node` | `/usr/local/bin/node` |
| `MOE_DAEMON_COMMAND` | The JetBrains plugin's daemon start command. When set (non-blank) it wins over every daemon script the plugin finds (the bundled, repository or global-config copy); unset or blank keeps the direct spawn of that script. The protected profile never reads it and starts only the installed daemon. The plugin runs it with `bash -lc` (`cmd /c` on Windows) after these rewrites: `{projectPath}` becomes the project path, and a command that carries `--project` or `{projectPath}` is otherwise used as written; any other command gets `start` appended unless it already names a daemon subcommand (`start`, `stop`, `status`, `init`, `doctor`, `version`, `accounts`, `check-architecture`, `_run`), then `--project "<path>"`. The daemon reads its subcommand only as its first argument, so a command with arguments of its own must name it (`npx moe-daemon start --port 9877`). In WSL agent mode `--host wsl` is appended unless the command carries `--host`. The Windows installer sets it to its `start-daemon.cmd` shim, so an installer machine starts that daemon instead of the bundled one | Unset (bundled daemon) | `npx moe-daemon` |
| `MOE_DAEMON_HOST` | Daemon connect-host override for agents + spawned MCP servers (WSL mode) | Loopback | `172.29.32.1` |
| `MOE_DISABLE_HEARTBEAT` | Skip the heartbeat sidecar that keeps `lastActivityAt` fresh during long silent CLI steps | Unset | `1` |
| `MOE_PUSH_REBASE` | Opt a PRIVATE checkout back into the wrapper's one `pull --rebase` + re-push retry after a rejected push (`1`). Default off: the wrapper never rebases the checkout it lands in (it is shared with every other seat); a rejected push is announced as `PUSH FAILED` / `CHECKPOINT-UNPUSHED` and left for a hand sync | | |
| `MOE_WORKTREE_PATH` / `MOE_TASK_BRANCH` / `MOE_LAND_TARGET` | **Set by the wrapper** (not read) for the CLI of a worktree-mode claim: the task worktree, its branch `moe/task/<taskId>` and the landing target. Unset again at the top of each loop, so no CLI inherits a previous task's | Unset (shared mode) | `D:\proj\.worktrees\task-1` / `moe/task/task-1` / `main` |
| `MOE_TOOL_WAIT_SECONDS` | Seconds `moe-tool` waits for a shared command. A `still running` message and exit 75 leave the job running; repeat the call without `--fresh` to wait again | `540` | `60` |
| `MOE_LAND_LEASE_WAIT_SEC` | Seconds a worktree completion may wait for the `git-land-<target>` lease; the one deadline bounds the acquire and every wait. More than 0, at most 86400, up to 3 decimals; anything else refuses the landing `MOE_COMMIT_FAILED_LAND_LEASE` | `1800` | `600` |
| `MOE_LAND_NET_BACKOFF_SEC` | Seconds slept between the network tries of a landing fetch/push. Digits only, `0` = no wait; anything else is `5` | `5` | `0` |
| `MOE_WORKTREE_SWEEP_INTERVAL_SEC` | Minimum seconds between orphan-worktree sweeps for the checkout (at a loop top, worktree mode only). Unset or blank is `3600`, `0` sweeps every loop; a non-numeric value warns once and uses `3600` | `3600` | `0` |
| `MOE_AGENT_SEAT_PATH` | Dev override of the seat VM CLI a verified-local worker/QA seat runs (default: the bundled `local-runner/agent-seat.mjs` beside the wrapper). Ignored under `MOE_RUNTIME_PROTECTED=1`, with `[WARN] MOE_VERIFIED_LOCAL_SEAT_PATH_IGNORED` | Bundled copy | `/dev/moe/scripts/local-runner/agent-seat.mjs` |
| `MOE_CHECK_DISPATCH_PATH` | Dev override of the check-dispatch CLI a verified-local worktree completion runs at L6 (default: the bundled `local-runner/check-dispatch.mjs` beside the wrapper). Ignored under `MOE_RUNTIME_PROTECTED=1`, with `[WARN] MOE_CHECK_DISPATCH_PATH_IGNORED` | Bundled copy | `/dev/moe/scripts/local-runner/check-dispatch.mjs` |
| `MOE_CHECK_DISPATCH_TIMEOUT_SEC` | Seconds a verified-local worktree completion waits for its check dispatch before stopping it (`MOE_CHECK_DISPATCH_TIMEOUT`; a 120 s grace for the VM deletion comes on top). More than 0, at most 86400, up to 3 decimals; anything else refuses the landing `MOE_CHECK_DISPATCH_TIMEOUT_INVALID` | `3600` | `7200` |
| `MOE_HEARTBEAT_INTERVAL_SEC` | Heartbeat sidecar ping interval | `60` | `30` |
| `MOE_HEARTBEAT_MAX_DURATION_SEC` | Heartbeat sidecar hard stop (a truly-hung CLI still goes stale) | `7200` | `3600` |
| `MOE_DISABLE_QUALITY_GATE` | Skip `settings.qualityGate` for this run | Unset | `1` |
| `MOE_DISABLE_CHECKPOINT` | Skip `wip(task-<id>)` checkpoint commits for this run (completion commits and rescue refs still land) | Unset | `1` |
| `MOE_ALLOW_AGENT_GIT_WRITES` | **Human-only:** `1` lets one deliberately reviewed `git commit` or `git push` from a shell inheriting a seat's agent Git-write guard run the original hook instead of refusing with `MOE_AGENT_GIT_REFUSED`. Set for that command only and restore afterwards; never persist in a profile, hand to an agent, or use as a landing repair. A human outside the agent session needs no override. See [Agent Git-write refusal](TROUBLESHOOTING.md#agent-git-write-refusal) | Unset | `1` |
| `MOE_ATTRIBUTION` | `declared` forces `settings.attribution.undeclared` to `never` for this run — declared-only landing, no MEASURED paths | Unset | `declared` |
| `GIT_TERMINAL_PROMPT` | **Set by the wrapper** (not read) to `0` for its whole lifetime, so a credential or host-key prompt can never hang a push or a `pull --rebase` retry | `0` (wrapper-set) | — |
| `MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF` | Test seam only: a command the landing runs between `commit-tree` and `update-ref` (the harness uses it to force CAS contention with a peer commit) | Unset | `bash peer-commit.sh` |
| `MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER` | Test seam only: exactly `1` lets a wrapper copy under `<repo>/.worktrees/task-*/` launch instead of refusing with `MOE_WRAPPER_IN_WORKTREE`; any other value keeps the refusal. The launcher harnesses in `scripts/tests/` set it for the wrapper they launch, so a worker can run them from its task worktree. The guard's own refusal cases never set it, and no seat or launcher does | Unset | `1` |
| `MOE_RESUME_MAX_ATTEMPTS` | Consecutive CLI relaunches onto an already-held task before escalating + idling; a session that completes a plan step re-arms the count, and a launch failure is never counted | `5` | `3` |
| `MOE_ARCHITECT_TASKS_PER_SESSION` | Number of PLANNING tasks an **interactive** architect can plan per session. Headless architects always plan one per process. Codex defaults to headless and leaves claiming and waiting for the next task to the wrapper. Use `-Interactive` or `--interactive` to opt into the Codex TUI. For automatic Claude planners, the account-switch mod lets Claude finish its handoff after a successful plan, blocks new claims, and exits after the turn. An explicit value above one lets an interactive planner claim more tasks in the same session. Invalid values fall back to the default. | `1` for a Claude TUI relaunched by the loop with the mod enabled, otherwise `10` | `3` |
| `MOE_CLAUDE_DEFAULT_EFFORT` | `--effort` of a claude launch whose claim carries no launch tier (a planning or governance session, an untiered row): `low`, `medium`, `high`, `xhigh` or `max`. A claimed task's launch effort (`routing`) always wins; any other value keeps the default | `xhigh` | `max` |
| `MOE_CODEX_BIN` | Codex executable for the accounts CLI | `codex` on PATH | `/usr/local/bin/codex` |
| `MOE_CODEX_REASONING_EFFORT` | Codex effort override on the command line for exec and interactive launches. Takes precedence over the task effort. Shared levels are `low`, `medium`, `high`, `xhigh` and `max`. Use `ultra` or `persistent` only with a CLI and model that support those modes | `xhigh` | `high` |
| `MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC` | `startup_timeout_sec` for the codex `moe` MCP entry (survives supervised daemon restarts) | `120` | `180` |
| `MOE_DISABLE_ARGV_PROBE` | Skip the once-per-process codex and copilot argv pre-flight: before the first headless launch the wrapper runs the real launch argv plus `--help` (the argument parser short-circuits before any model call). If the installed codex rejects a flag (`unexpected argument …`, the way `--full-auto` broke in codex-cli 0.147), or the installed copilot answers `error: unexpected argument '<flag>' found` or `error: invalid value '<v>' for '--reasoning-effort <level>'`, the wrapper prints `MOE_CLI_ARGV_REJECTED`, escalates to `#general`, and exits — a parse error is permanent for that install, so relaunch-looping cannot help | Unset | `1` |
| `MOE_CODEX_SANDBOX` | Applies to both `codex exec` and the interactive UI. `yolo` and `danger-full-access` pass `--yolo`, which skips Codex approvals and disables the Codex sandbox. Use only in a trusted or externally isolated workspace. `read-only` and `workspace-write` pass `--sandbox <mode>`. `inherit` leaves both flags out so Codex chooses its sandbox from configuration. An unknown value warns and uses `--yolo`. Headless launches also pass `-c approvals_reviewer=user` and `--skip-git-repo-check`. Moe plan approval and task rules still apply. | `yolo` | `workspace-write` |
| `MOE_GROK_MODEL` | Model passed as `-m` to the `grok` CLI when neither `-Model`/`--model` nor `settings.models.{role}` is set; unset = grok's own default (the wrapper never hands its `claude-opus-5-6` fallback to grok) | Unset | `<model id>` |
| `MOE_AGY_COMMAND` | Antigravity CLI binary for gemini mode (`agentCommand` `gemini`, or `agy`, which the wrappers also accept). Gemini mode always runs Antigravity (`agy`), never the Gemini CLI; set this when the IDE's PATH lacks `agy` (a desktop-launched IDE often misses the shell PATH). A blank value counts as unset. With no `agy` found, the wrapper stops before launching: `Antigravity CLI (agy) not found: <cmd>. Install Antigravity, or set MOE_AGY_COMMAND to the agy binary path (the IDE may not see your shell PATH).` Not read under `MOE_RUNTIME_PROTECTED=1`: there gemini mode runs only an `agy` on an absolute `PATH` entry outside the project, else it refuses with `MOE_PROTECTED_AGENT_CLI_NOT_FOUND` | `agy` on PATH | `/Users/me/.local/bin/agy`, `C:\Tools\agy.exe` |
| `MOE_GROK_EFFORT` | `--effort <lvl>` for the `grok` CLI; the flag is passed only when this is set | Unset | `high` |
| `MOE_COPILOT_MODEL` | Model passed as `--model` to the `copilot` CLI (GitHub Copilot CLI) when neither `-Model`/`--model` nor `settings.models.{role}` is set; unset = copilot's own default (the wrapper never hands its `claude-opus-5-6` fallback to copilot) | Unset | `<model id>` |
| `MOE_COPILOT_EFFORT` | `--reasoning-effort <level>` for the `copilot` CLI. It wins over the claimed task's `launch` effort; with neither, no flag is passed. Copilot takes `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`, and which ones work depends on the model. A value the installed copilot rejects stops the seat at the argv probe (`MOE_CLI_ARGV_REJECTED`). A model that takes no effort (for example `auto`, when an organization forces it) fails the launch with `does not support reasoning effort configuration`: the seat then passes no `--reasoning-effort` until it restarts, this value included (`MOE_COPILOT_EFFORT_UNSUPPORTED`) | Unset | `high` |
| `MOE_GROK_MCP_STARTUP_TIMEOUT_SEC` | `startup_timeout_sec` for the grok `moe` MCP entry in `.grok/config.toml` (digits only; same daemon-restart race as codex) | `120` | `180` |
| `MOE_TOOL_NAME_STYLE` | Read by **moe-proxy**: `underscore` exposes every daemon tool `moe.<name>` as `moe_<name>` in `tools/list` and maps the alias back on `tools/call` (grok drops dotted tool names — the server showed as connected with 0 tools). The wrapper pins it in grok's `[mcp_servers.moe.env]`; unset = daemon names verbatim (a `moe_<name>` call is still accepted either way) | Unset | `underscore` |
| `MOE_GROK_MCP_TOOL_TIMEOUT_SEC` | `tool_timeout_sec` for the grok `moe` MCP entry (digits only). Grok's own default is 6000s; a response grok fails to decode is simply lost, so the wrapper pins 120s and the model retries. The three blocking long-polls (`moe_wait_for_task`, `moe_chat_wait`, `moe_wait_for_resource`) keep a fixed 720s `tool_timeouts` override | `120` | `300` |
| `GROK_HOME` | **Read by grok, honoured by the wrapper**: grok's config directory (default `~/.grok`). The wrapper writes the folder-trust entry into `<GROK_HOME>/trusted_folders.toml` when it is set | Unset | `D:\grok-home` |
| `XAI_API_KEY` | **Read by grok, not by Moe**: API-key auth for the `grok` CLI. A cached `grok login` (`~/.grok/auth.json`) wins when both exist; the wrapper only warns (non-fatal, `[WARN] XAI_API_KEY is not set and ~/.grok/auth.json is missing …`) when neither is present | Unset | `xai-…` |
| `CLAUDE_CODE_PROMPT_CACHE_TTL` | **Read by Claude Code; defaulted by the wrapper** for claude launches: prompt-cache TTL of the main conversation (`5m` or `1h`, nothing longer). A value already in the environment wins; `FORCE_PROMPT_CACHING_5M=1` overrides. See `docs/PROMPT_CACHING.md` | `1h` (wrapper-set) | `5m` |
| `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` | Same, for subagent / fork / compaction requests | `1h` (wrapper-set) | `5m` |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | **Read by Claude Code; defaulted by the wrapper per role** for claude launches: context window (plain token count, 100000-1000000) a session auto-compacts in; compaction fires ~32K under it. Native-1M models otherwise compact at ~967K and a long session re-reads that context on every turn. The wrapper marks its own value in `MOE_COMPACT_WINDOW_DEFAULT` so a hot reload re-derives it; an unmarked operator value wins (except `300000`, the pre-2026-10-09 flat default a reload inherits) | worker, governor and excellence `300000`, qa `500000`, architect `600000` (wrapper-set) | `200000` |
| `ENABLE_CLAUDEAI_MCP_SERVERS` | **Read by Claude Code; defaulted by the wrapper** for claude launches: `false` keeps the account's claude.ai connectors (their instructions and tool names, about 2.7K tokens in every session on Claude Code 2.1.346) out of a seat, which works from the `moe` and `serena` servers. A value already in the environment wins | `false` (wrapper-set) | `true` |
| `MOE_SEAT_AUTO_MEMORY` | `off` starts claude seats without Claude Code's auto memory: the wrapper sets `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` unless that variable is already set. Auto memory lives in the Claude config folder, so under account rotation it is a per-account store beside Serena, and its index loads into every session. Move its notes to Serena first: a seat started this way loads none of them | unset (auto memory stays on) | `off` |
| `MOE_DISABLE_COMPACTION_KEEPER` | Do not load the `moe-compaction-keeper` mod (`scripts/mods/`) into claude seats. The wrapper otherwise appends its folder to `CLAUDE_CODE_PLUGIN_DIRS`; on each auto-compaction it tells the summarizer what a seat must keep and adds a task snapshot read from `.moe/` | Unset | `1` |
| `GROK_CLAUDE_MCPS_ENABLED` / `GROK_CURSOR_MCPS_ENABLED` / `GROK_DISABLE_AUTOUPDATER` | **Set by the wrapper** (not read) for the spawned `grok` process: `0` / `0` / `1` — grok must not auto-merge MCP servers from `~/.claude.json`, `.cursor/mcp.json` or the project `.mcp.json` on top of the wrapper-written `.grok/config.toml`, and must not self-update mid-session | `0` / `0` / `1` (wrapper-set) | — |
| `MOE_DISABLE_ACCOUNT_SWITCH_MOD` | Do not load the `moe-account-switch` mod (`scripts/mods/`) into interactive claude seats. Without this, the wrapper appends the mod's folder to `CLAUDE_CODE_PLUGIN_DIRS` for a TUI seat whose loop relaunches it (one-shot and `--no-loop` seats never get it). The mod ends the session at a turn boundary when Moe says the seat's Claude account is spent, so the seat moves to the next account. It also ends the TUI after the daemon's `END_SESSION` handoff (see `moe.report_blocked`), leased or not. With this set, an architect or governor TUI keeps its account until its next launch, after an `END_SESSION` it waits for a human `/exit` again, and a TUI whose seat holds no task stays open until you exit it (the mod otherwise ends it once a turn is over, where the wrapper's loop claims for the seat: `MOE_SESSION_ENDS_WHEN_IDLE`, set by the wrapper, never for a governor). See `docs/MCP_SERVER.md`, **Claude Account Rotation** | Unset | `1` |
| `MOE_ACCOUNT_ROTATION` | Read by the account helper (`scripts/moe-account-lease.mjs`): `0`/`false`/`off`/`no` disables Claude or Codex rotation for this seat and keeps the normal login. Claude rotation is also skipped when `CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`/`_FOUNDRY` is set (`MOE_ACCOUNT_SKIPPED`) or the account list is empty. See [Codex rotation](MCP_SERVER.md#codex-account-rotation) and [Claude rotation](MCP_SERVER.md#claude-account-rotation) | On | `off` |
| `MOE_ACCOUNT_RETRY_SEC` | Read by the account helper: the longest wait before the wrapper asks for an account again while every signed-in account is spent (`MOE_ACCOUNT_WAIT`); a sooner reset ends the wait earlier | `300` | `60` |
| `CLAUDE_CONFIG_DIR` / `MOE_ACCOUNT_ID` / `MOE_ACCOUNT_SAMPLE_FILE` | **Set by the wrapper** (not read) for the claude child only, when it leased a rotation account: the account's folder (`~/.moe/claude-accounts/<id>`), its id, and the file the wrapper's stream parser (or, in an interactive seat, the statusline) writes usage samples to. For that child the wrapper also removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the `CLAUDE_CODE_USE_*` provider switches, so the account's claude.ai login is what claude uses | Wrapper-set | — |
| `MOE_FALLBACK_CLI` | Inject `moe-call.sh` fallback instructions into the agent prompt (rare edge case) | Unset | `1` |
| `MOE_DISABLE_TOOL_HOOK` | Claude plugin: disable the PostToolUse hook that forwards `moe.*` tool events to the daemon | Unset | `1` |
| `MOE_BOARD_DEBUG` | VS Code extension: trace the board webview's lifecycle to its "Moe Board Debug" output channel. Off by default because every daemon event reaches the board, so the channel grows for the whole IDE session | Unset | `1` |
| `MOE_USAGE_RECEIPT_RETENTION_DAYS` | Read by `scripts/usage-session.mjs` at every CLI launch: usage receipts in `logs/moe-usage/` older than this many days are deleted (best effort, never a launch failure); `0` keeps every receipt | `30` | `0` |

---

## Usage Examples

### Windows (PowerShell)

```powershell
# Set environment variables
$env:MOE_PROJECT_PATH = "C:\Projects\MyApp"
$env:LOG_LEVEL = "debug"

# Start daemon
node packages\moe-daemon\dist\index.js start --project $env:MOE_PROJECT_PATH
```

### Mac / Linux (Bash)

```bash
# Set environment variables
export MOE_PROJECT_PATH=/home/user/myproject
export LOG_LEVEL=debug

# Start daemon
node packages/moe-daemon/dist/index.js start --project "$MOE_PROJECT_PATH"
```

### Docker (Optional)

If you are using Docker (not required for most users), run it from your project's root:

```bash
docker run -d --user "$(id -u):$(id -g)" \
           -p 127.0.0.1:9876:9876 \
           -v "$PWD":"$PWD" \
           -e MOE_PROJECT_PATH="$PWD" \
           -e LOG_MAX_SIZE_MB=5 \
           moe-daemon
```

Publish on `127.0.0.1` only, because `/mcp` has no authentication. Mount the project at its own absolute path and name that path in `MOE_PROJECT_PATH`, because moe-proxy and the IDE plugins refuse a daemon that reports another project's path. `--user` lets the daemon write the project's `.moe/`. The image sets `MOE_BIND_HOST=0.0.0.0` itself, so the published port reaches the daemon. See the Docker section of [DEVELOPMENT.md](./DEVELOPMENT.md) for details.

---

## Project Configuration (project.json)

The `.moe/project.json` file contains project-specific settings.

```json
{
  "id": "proj-abc123",
  "schemaVersion": 2,
  "name": "My Project",
  "rootPath": "/path/to/project",
  "globalRails": {
    "techStack": ["TypeScript", "React"],
    "forbiddenPatterns": ["eval(", "any"],
    "requiredPatterns": [],
    "formatting": "Prettier with 2-space indent",
    "testing": "Jest for unit tests",
    "customRules": ["All API calls must use the httpClient wrapper"]
  },
  "settings": {
    "approvalMode": "CONTROL",
    "speedModeDelayMs": 2000,
    "appendOnlyFiles": ["CHANGELOG.md", "docs/**/release-notes.md"],
    "refusalCascadeAutoBacklog": true,
    "autoCommit": true,
    "checkpointCommits": true,
    "checkpointPush": true,
    "commitBoardState": true,
    "commitHooks": false,
    "attribution": { "undeclared": "solo", "contested": "skip-untouched", "exclude": [] }
  }
}
```

### Settings Reference

The JetBrains settings dialog shows the landing and gate settings below (`autoCommit`,
`checkpointCommits`, `checkpointPush`, `commitBoardState`, `commitHooks`, `consolidationBranch`,
`qualityGate`, `qualityGateScope`, `attribution.undeclared`, `taskSizing`, `worktreeMode`) as
**read-only effective values** under "Landing & Gate Policy", labelled as marked below. A key absent from
`project.json` renders the daemon's default there rather than a blank or `false`. When `worktreeMode`
resolves to `on`, the Landing branch, Commit board state and Quality gate scope rows describe worktree
landing. Edit them in `.moe/project.json`.

| Setting | Description | Values |
|---------|-------------|--------|
| `approvalMode` | How plans are approved | `CONTROL` (manual), `SPEED` (auto after delay), `TURBO` (instant) |
| `speedModeDelayMs` | Delay before auto-approval in SPEED mode | Milliseconds (default: 2000) |
| `autoCreateBranch` | **IGNORED LEGACY — no longer affects landing.** No wrapper creates a branch per task: they peel onto `consolidationBranch` else the shared `moe/work-<YYYY-MM-DD>`, reusing an existing non-default branch. See `autoCommit` and `consolidationBranch` for the real policy (shared mode; **worktree mode** does create `moe/task/<taskId>`, see `worktreeMode`). Still accepted and stored, so existing `project.json` files load unchanged | Ignored |
| `branchPattern` | **IGNORED LEGACY — no longer affects landing.** `{epicId}`/`{taskId}` are never expanded and no branch name derives from this. See `consolidationBranch`. Still accepted and stored | Ignored |
| `commitPattern` | **IGNORED LEGACY — no longer affects landing.** Commit subjects are fixed by the wrapper: `feat\|fix(task-<id>): <title>` on completion, `wip(task-<id>): …` on checkpoints. See `autoCommit`. Still accepted and stored | Ignored |
| `agentCommand` | CLI the agent launchers spawn. Under the protected profile (`executionProfile` `verified-local`), the JetBrains launcher starts only `claude`, `codex`, `gemini`, `grok` or `copilot`, by exact name. Any other value, from this setting or a custom command, is refused with a dialog that names it, and no terminal starts. The wrappers refuse it again under `MOE_RUNTIME_PROTECTED=1` (`MOE_PROTECTED_AGENT_COMMAND_REFUSED`). They resolve the CLI only from absolute `PATH` entries outside the project (for `gemini`, the `agy` binary), and report `MOE_PROTECTED_AGENT_CLI_NOT_FOUND` when it is absent. Legacy behavior is unchanged | `claude` (default), `codex`, `gemini` (runs Antigravity `agy`; the wrappers also accept `agy`; see `MOE_AGY_COMMAND`), `grok`, `copilot` (GitHub Copilot CLI: `npm install -g @github/copilot`, then `copilot login`, separately on Windows and in WSL; the account's Copilot plan must include Copilot CLI and its policy must allow MCP servers; see `MOE_COPILOT_MODEL`/`MOE_COPILOT_EFFORT`) |
| `autoCommit` | **Dialog: Auto-commit.** Master switch for the wrapper's **land-on-every-exit** post-flight (the wrappers are the only git actors; the daemon writes no git state and never lands, pushes or runs the gate). On: a worker exit at REVIEW/DONE makes a completion commit (`feat(task-<id>): <title>`, or `fix(task-<id>): … (retry after qa_reject #N)` after a reopen) and pushes; every other exit that holds a task (worker/architect/qa — WORKING, BLOCKED, PLANNING, AWAITING_APPROVAL, or a failed status lookup) makes a `wip(task-<id>)` checkpoint; gate/peel/commit failures, ref contention and Ctrl+C teardown go to a rescue ref `refs/moe/rescue/<taskId>/<utc-ts>` (never a branch commit, never pushed). Paths are attributed **per task** from a persisted baseline `<gitdir>/moe/baseline/<taskId>.tsv` (dirty snapshot at pre-flight, pruned after each landing, dropped by a pre-flight that finds the task DONE/ARCHIVED only once it reads landed: an unlanded one is landed as a recovery checkpoint first) joined with `moe.get_commit_scope`: ASSERTED (completed-step `modifiedFiles`, `declare_files`, prior commits, tool-written paths of earlier sessions; `declare_files` paths are committed regardless of baseline, every other asserted path only when this task produced its dirty bytes: this session's tools wrote them, they changed since the pre-flight of the session being landed, or an earlier session of the task left them as its own — bytes already dirty at that pre-flight and untouched since are `MOE_ATTR_ASSERTED_FOREIGN`, never staged), PLANNED (plan-declared, only if changed since baseline), TOOL (stream-json edit harvest), MEASURED (undeclared + changed, per `attribution.undeclared`), BOARD (own task record) are staged; PEER (`MOE_ATTR_PEER_DECLARED`), PREEXISTING (`MOE_ATTR_PREEXISTING` — dirty before the task and untouched, never committed), foreign bytes in an asserted path (`MOE_ATTR_ASSERTED_FOREIGN`), DENY (`MOE_ATTR_EXCLUDED`) are skipped per path. Staging is `:(literal)` pathspec into a **temp index**, landed with `commit-tree` + `update-ref` CAS (3 attempts) — never `git add -A`/`-u`, never a bare `git commit` against the shared index, no whole-tree fallback, peers' staged entries survive. Every outcome is reported through `moe.record_commit` into `task.commits`. `false` disables completion, checkpoint and rescue commits alike (logged `[info] settings.autoCommit=false`). A repository created with `--object-format=sha256` lands nothing, exactly as a no-git project: Moe's delivery records hold SHA-1 ids only, so each wrapper refuses it at its git probe with one `[WARN] MOE_COMMIT_REFUSED_OBJECT_FORMAT` line; commit such work by hand, and under a strict `deliveryPolicy` follow its no-git rules (`manual-artifact`, with `qualityGate` unset or `autoCommit: false`) | `true` (default) / `false` |
| `checkpointCommits` | **Dialog: Checkpoint commits.** `wip(task-<id>): <title> [status=<S> role=<r> cli-exit=<N>]` checkpoint on every non-REVIEW exit of a worker and on every exit of an architect/qa session holding a task; always plumbing (hooks never run). A lingering baseline is landed as a recovery checkpoint (`MOE_CHECKPOINT_RECOVERED`) at the task's next pre-flight | `true` (default) / `false`; `MOE_DISABLE_CHECKPOINT=1` skips per-run |
| `checkpointPush` | **Dialog: Push checkpoints.** Push checkpoint commits to origin (`CHECKPOINT-UNPUSHED task=<id>` in `#general` on failure — a visibility problem, not a loss); `false` keeps them local | `true` (default) / `false` |
| `commitBoardState` | **Dialog: Commit board state.** Stage board records with the landing: the task's own `.moe/tasks/<id>.json` always; `.moe/epics/*.json`, `.moe/project.json` and non-live-peer task records when changed this session. Live peers' task records are never staged. **Worktree mode** stages nothing of `.moe/` with a landing (a landing whose merged tree changes `.moe/` is refused `MOE_WORKTREE_BOARD_PATH`); instead, after each worktree completion and each QA post-flight, the wrapper records the board as one commit on `refs/moe/board`. `false` (or `autoCommit: false`) turns that off. See **Worktree mode** below | `true` (default) / `false` |
| `commitHooks` | **Dialog: Commit hooks.** `false`: every wrapper commit uses plumbing (temp index + `commit-tree` + `update-ref`) — pre-commit/commit-msg hooks do **not** run; `qualityGate` is the sanctioned gate. `true`: **completion** commits run ordinary Git hooks with a private index and detached HEAD, using the original working directory and effective hooks directory. The resulting tree and parent must match the validated snapshot before the branch is updated by CAS. Hook rejection or tree mutation refuses landing and creates a rescue ref (`[reason=commit-failed]`); checkpoints and rescues stay plumbing. Hooked completion requires an existing HEAD commit; an unborn branch is refused and rescued | `false` (default) / `true` |
| `attribution.undeclared` | **Dialog: Undeclared-file attribution.** A changed path no task declared and no tool wrote: `solo` commits it as MEASURED (recorded in `task.inferredPaths`, never promoted to asserted) only when no other worker is live, otherwise reports it as `MOE_ATTRIBUTION_UNRESOLVED` (persisted in `task.unattributedPaths`, never staged); `never` = declared-only; `always` = commit regardless (single-seat projects) | `solo` (default) / `never` / `always`; `MOE_ATTRIBUTION=declared` forces `never` per-run |
| `attribution.contested` | A path in this task's ASSERTED or TOOL scope that another nonterminal task also declares: `skip-untouched` first holds it as `MOE_ATTR_CONTESTED_EDITING(task-<peer>)` while a contesting task is mid-step on it (`moe.get_commit_scope` `editingTaskIds`: an IN_PROGRESS plan step naming the path, with an active session), witness or not, then requires a TOOL witness from this session's supported editing events (otherwise `MOE_ATTR_CONTESTED_UNTOUCHED(task-<peer>)`), except that a path with no witness still lands when it was absent from the landing session's pre-flight dirty snapshot and every contesting task reports `peerActive: false` (no assignee active, no open attempt and no attempt phase change since that pre-flight, with 120 s slack); `commit` explicitly permits landing without that witness and records `Moe-Contested: <path> (task-<a>, task-<b>)`, naming every contesting task, in the commit body; `skip` drops it with `MOE_ATTR_CONTESTED`. The current CLI witness limits are described below. Independently of this policy, a landing source file with a supported literal relative import whose target is absent from the resulting commit is held back with `MOE_ATTR_IMPORTEE_MISSING(<specifier>)` | `skip-untouched` (default) / `commit` / `skip` |
| `attribution.exclude` | Extra DENY prefixes (project-relative, forward slashes; no absolute paths or `..`) the wrapper never stages, on top of the built-ins: `.moe/**` except board records, `.mcp.json`, `.codex/**`, `.gemini/**`, `.grok/**`, `.claude/agents/**`, `.claude/settings.local.json`, untracked `.serena/**`, `.worktrees/**`, `.moe-worktree*`, `logs/moe-usage/**` (even without a `.gitignore` entry). In a multi-project repo (the Moe project nested below the git toplevel) the same built-ins are ALSO denied at the repo root — another fleet's `.moe/**` (board records included) is never staged or attributed by this project's tasks | `[]` (default), e.g. `["generated/", "tmp/"]` |
| `qualityGate` | **Dialog: Quality gate.** Shell command the worker wrapper runs against each frozen **completion** candidate in a disposable clean checkout, not the shared working directory. The command must prepare its own dependencies; shared helpers, ignored files and `node_modules` are not copied or linked. A new CAS candidate reruns the gate. Non-zero exit or tracked checkout mutation sends the frozen bytes to a rescue ref (`rescue(task-<id>): … [reason=gate-failed]` — never the branch, never pushed), keeps the baseline, posts `PUSH-BLOCKED:` + a task comment, and stops the worker loop. See **Frozen quality-gate candidates** below. In **worktree mode** the gate runs on the merged tree of every completion landing and is required: `moe-daemon doctor` fails `worktreeMode: 'on'` without it. While `worktreeMode` is unset, setting a non-blank gate turns worktree mode on (see `worktreeMode`) | e.g. `"npm ci && npm test"`; unset/empty disables; `MOE_DISABLE_QUALITY_GATE=1` skips per-run |
| `qualityGateScope` | **Dialog: Quality gate scope.** When the gate runs: only on the epic's final task (the one `get_context` reports as `isEpicFinal`: the epic's `finalTaskId`, set with `moe.update_epic`, else the highest `order` among its non-ARCHIVED tasks) or on every task. **Ignored in worktree mode**: every worktree completion landing runs the gate (see **Worktree mode** below) | `epicFinal` (default) / `everyTask` |
| `executionProfile` | Which execution profile governs the project's tasks (`packages/moe-daemon/src/delivery/executionProfile.ts`), independent of `deliveryPolicy`. Absent means **`legacy`**: today's behaviour. **`observe`** changes no gate and never weakens the live `deliveryPolicy`. **`verified-local`** is refused with `-32003` / `EXECUTION_PROFILE_NOT_READY` only until the daemon's own readiness evaluation (`delivery/executionReadiness.ts`, held by `delivery/readinessHolder.ts`) passes from evidence. The refusal's message names the missing ids (`missingCapabilities` stays in the daemon-side error context and log, since neither MCP nor `/ws` forwards error context). The daemon evaluates readiness at start and again every 5 minutes, reading the live settings each time, so a re-certify or a `deliveryPolicy` switch shows within one interval; `moe.get_execution_readiness` reads the held result (`profile`, `ready`, `missingCapabilities`, `evaluatedAt`), and its `refresh: true` re-runs the evaluation at most once per 30 s. The ids, always in this order, are five capabilities: `protected-host-control-plane` (the daemon's own install tree and the project and its `.moe` are disjoint: a plugin-installed daemon passes, one run from the project's own checkout never does), `isolated-agent-and-qa-vms` and `isolated-check-vm` (a certified report in the host certification store, see **File Structure** below, whose agent-VM or check-VM rows all passed and whose Multipass version equals the live pinned client's), `authenticated-runner-evidence` (the project's runner key filed as a regular file outside the project and its `.moe`) and `revision-bound-local-delivery` (the project's own `deliveryPolicy` is `local-branch`); then ten evidence ids, each matching one operator action: `certification-host-unsupported`, `certification-store-unsafe`, `certification-unreadable`, `certification-report-missing`, `certification-report-rejected`, `certification-report-mismatch` (re-certify: the platform, the image or supervisor pin, or the Multipass version changed), `provider-probe-failed`, `provider-probe-timeout`, `provider-probe-malformed` and `provider-version-mismatch`. No environment variable, setting, persisted label, caller argument or project-supplied file grants it: a setting can only refuse. The operator flow is **Activation** in [CERTIFICATION.md](CERTIFICATION.md). For a verified-local task a required check counts only as an authenticated runner observation (`trustedPassedOn` in `delivery/policy.ts`): outcome `passed` at exit 0 on the current candidate's tree, at the current approved plan revision, in an environment `checkEnvironments` still lists, bound to a dispatch of that owed check; a `moe.record_check_run` report never counts. That holds under every `deliveryPolicy`, `legacy` included. Such a task that owes no check reports `required-checks-undeclared`, and an architecture check whose approved command is not exactly the installed `moe-daemon check-architecture [args]` reports `required-check-untrusted-checker:<id>` (`required-check-untrusted-checker:(qualityGate)` when the owed `qualityGate` is that check). Protected checks cover only the paths the approver names: a protected entry that runs unprotected candidate code (a dist built from candidate sources, an unprotected helper or package script) is outside that protection. A verified-local consumer counts a `dependsOn` or `blockedOnTaskIds` prerequisite only with retained verified delivery (see `docs/ARCHITECTURE.md`, **The verified-local path**). Any other value (a case variant, `null`, a non-string) is refused `INVALID_INPUT`. A hand-edited `verified-local` makes every task strict, and a hand-edited malformed value makes every task unreadable (`INVALID_INPUT` wherever it is judged, and `moe.start_step`, `moe.complete_step` and `moe.complete_task` judge it too: a malformed setting, task or attempt snapshot, stored served-context receipt, stored `planRevision` or stored step evidence refuses them with `INVALID_INPUT`). Until it is fixed: plan submission, plan approval, task creation past BACKLOG and upward status moves are refused; an explicit `claim_next_task` is refused, while the ranked pool and `moe.wait_for_task` skip the row; `moe.qa_approve` is refused; a DONE prerequisite withholds its dependents; and every later settings update is refused until one sets `executionProfile` back to `legacy` or `observe`. Releases, reads and backward moves keep working. Each plan submission records the profile and `deliveryPolicy` in `task.executionPolicySnapshot` (see [SCHEMA.md](SCHEMA.md)); that record is configuration identity, never approval or readiness, and a stored `verified-local` snapshot keeps its task strict after a rollback. The IDE settings dialogs do not edit it; a plugin `UPDATE_SETTINGS` message carrying it is validated as above. **Recorded rollout controls** (`packages/moe-daemon/src/state/profileRollout.ts`): an update through that settings path (`StateManager.updateSettings`) that names `executionProfile` and changes it writes one `PROJECT_SETTINGS_UPDATED` activity record (payload under `moe.get_activity_log` in [MCP_SERVER.md](MCP_SERVER.md)). The transitions are as follows. A move up to `observe` is `observe`, and it changes no authorization outcome, because every strictness check compares against `verified-local`. A `verified-local` request is `activate`. While the held readiness is not ready it is refused `EXECUTION_PROFILE_NOT_READY` and recorded with `outcome: "refused"`, its `codeName` and `unsupportedCapabilities`: the `vm` and `check` gaps (`activationGaps`, read from the same held evaluation) still missing. A gap gate runs after the readiness check and refuses any gap left with `-32003` / `EXECUTION_PROFILE_ACTIVATION_UNSUPPORTED`; it can only refuse. When the held snapshot is ready, neither refuses: the move is applied and recorded with `outcome: "applied"`. A move down to `legacy` or `observe`, or away from an unreadable value, is `rollback`. It rewrites only `project.json`, migrates no task or attempt, and records how many tasks have a stored `verified-local` snapshot (they stay strict, as above) and how many open attempts have their own `verified-local` snapshot. Both counts come with up to 10 sorted ids. `moe.complete_task` still requires strict inputs for such an attempt and refuses it with `EXECUTION_PROFILE_NOT_READY` only while the daemon's held readiness is not ready. A task that was strict only through the live setting rolls back. The record is a best-effort audit: an append failure never fails the change, rotation keeps `LOG_RETENTION_COUNT` generations, and a hand edit of `project.json` (picked up by the file watcher) is not recorded. The [promotion decision](baselines/cq-m06/README.md) allows projects to opt in to `verified-local` on certified hosts. `legacy` remains the default. | `legacy` (default) / `observe` / `verified-local` (refused until ready) |
| `deliveryPolicy` | What `moe.qa_approve` requires before a task may reach DONE, judged from **recorded** evidence (the daemon never runs the gate and never consults git to check it). **`legacy`** is the default, and what an absent or `null` value means. It reproduces today's soft gate exactly (a verified-local task's required checks excepted, below): approval always lands, with a `NO-COMPLETION-COMMIT` warning when no completion commit is recorded, so an upgrade changes nothing until a project opts in. Every other value is **strict**: approval is refused with `-32003` / `DELIVERY_EVIDENCE_MISSING`, whose message and `context.missingEvidence` name each missing evidence token. **`local-branch`** needs a completion commit recorded in `task.commits` for this work round (at or after the round's start: the later of the latest rejection and the latest reopen, `reopenedAt`, else the first step start, else `reviewStartedAt`); token `completion-commit`. A round opened by `qa_reject`, or by a reopen through `set_task_status` or the board, therefore never counts a commit landed before it. **`remote-push`** needs such a commit recorded as pushed; token `pushed-completion-commit`, and a local-only commit does not count. **`merged-pull-request`** needs the approval to attest the merged pull request (`qa_approve` `mergedPullRequest`); token `merged-pull-request`, and neither a commit nor a `prLink` counts. **`manual-artifact`** needs the approval to attest the deliverable checked by hand (`qa_approve` `manualArtifact`); token `manual-artifact`, and nothing else stands in for it. Under any strict value, a `qualityGate` the wrapper runs for the task also needs a runner-observed exit-0 `CheckRun` on the task's current candidate and that candidate's tree; token `required-check:<qualityGate>`, built from the trimmed setting (a recorded command that differs from it only by surrounding whitespace still counts). The wrapper runs the gate only on a worker's completion landing in a git repository, when `qualityGate` is non-blank, `autoCommit` is on, `qualityGateScope` is `everyTask` or the task is epic-final, and `MOE_DISABLE_QUALITY_GATE` is not `1`. The policy reads neither that variable nor whether the project is a git repository: under a strict value, a run with `MOE_DISABLE_QUALITY_GATE=1` skips the gate but the task still owes `required-check:<qualityGate>`, so `qa_approve` is refused `DELIVERY_EVIDENCE_MISSING`; a project outside git that sets `qualityGate` with `autoCommit` on is refused the same way for every task the gate's scope covers. The same evidence gates dependents: under a strict value a `DONE` task without its required check keeps withholding the WORKING tasks that name it in `dependsOn` (the ranked pool and `wait_for_task` skip them, and an explicit `claim_next_task` of one is refused with `-32003` / `DEPENDENCY_EVIDENCE_MISSING`) and keeps a `blockedOnTaskIds` wait on it from auto-unblocking. **Judge time vs delivery time:** `deliveryPolicy` itself is read every time evidence is judged (`legacy` short-circuits to satisfied for every task that is not verified-local; a verified-local task's required checks are judged under every policy, `legacy` included, which still adds no landing token (see `executionProfile`); a strict value asks a task not yet DONE for its landing token). Which check a task owes is read live until DONE; `qa_approve` then records it as `task.requiredCheckAtDone` (the trimmed gate, or `null` when none was owed) from `autoCommit`, `qualityGate`, `qualityGateScope` and whether the task was epic-final among its non-ARCHIVED siblings. It does so under every policy, `legacy` included, so a later archive, reorder, `qualityGate`/`qualityGateScope`/`autoCommit` edit or switch to a strict policy never changes what a DONE or ARCHIVED task owes. A DONE task without the field (approved before it existed, or moved to DONE by `set_task_status` or the board instead of `qa_approve`) is still judged on the live settings, and so is one that reaches DONE again that way after a reopen, which clears the field; a value that is neither a string nor `null` reports `unreadable-required-check`. The wrapper still decides whether to *run* the gate from the live settings; the daemon only records what was owed at approval. An attestation is stored as `task.deliveryEvidence` with `verifiedDelivery: false`, labelled manual and never reported as verified delivery. **`manual-artifact` is the supported strict path for `autoCommit: false` and no-git projects** (a no-git project must also leave `qualityGate` unset or set `autoCommit: false`, or the tasks the gate's scope covers still owe the check). An unrecognised value (a typo, a case variant, a non-string) is refused as invalid input on every approval, never silently read as the default. Set it in `.moe/project.json`; the IDE settings dialogs do not edit it | `legacy` (default) / `local-branch` / `remote-push` / `merged-pull-request` / `manual-artifact` |
| `repairPolicy` | How many times a failing required check is repaired or retried before a human is asked, for **verified-local** tasks only (`packages/moe-daemon/src/delivery/repairPolicy.ts`, activated by `delivery/repairActivation.ts` on each authenticated `moe.record_check_observation`). **`maxCodeRepairs`** (default 3) counts code-failure repairs across candidates under one approved plan revision; each returns an unparked REVIEW task to WORKING under that same revision, with the attempt, the remaining budget and the diagnostics in a task comment. **`maxInfraRetries`** (default 2) counts re-dispatches of the same candidate's check after an `infra-failure` or `timeout`; they never consume a code repair. An exhausted budget, an unchanged candidate tree or an unchanged failure escalates (a task comment plus a `#governors` alert) instead of looping, and an unapproved plan revision routes the task to PLANNING. A failure whose report shows no code error in the plan's own files (the checker was missing, broke, or covered only part of its input) escalates without spending a repair. Advisory `moe.toolbox` receipts neither start nor spend one. Each value is an integer from 0 to 10; any other shape (an unknown key, a non-object) is refused `INVALID_INPUT`, reported as the observation's `repairError`. `legacy` and `observe` tasks ignore it. Set it in `.moe/project.json`; the IDE settings dialogs do not edit it | `{ maxCodeRepairs: 3, maxInfraRetries: 2 }` (default) |
| `checkEnvironments` | The human-approved check environment ids, verbatim: the exact `CheckRun.environment` values a trusted runner may report for **verified-local** tasks (`approvedCheckEnvironments` in `packages/moe-daemon/src/delivery/policy.ts`). `moe.record_check_dispatch` refuses a new dispatch of a verified-local task in an unlisted environment (`CHECK_ENVIRONMENT_NOT_APPROVED`), and a required check counts only on an observation from a listed one. It is read live, so removing an id revokes the evidence recorded in it. Absent or `null` approves none. Anything but an array of at most 50 non-blank ids, each at most 255 characters without control characters, is refused `INVALID_INPUT` wherever it is read. Delivery checks for `legacy` and `observe` tasks ignore it. `moe.toolbox` `run` requires a listed environment on **every** profile, including for standalone project calls. The operator learns the id from the first owed check: in an unlisted environment `scripts/local-runner/check-dispatch.mjs` stops the whole set once its check VM is ready, before any dispatch is recorded, with `RUNNER_ENVIRONMENT_NOT_APPROVED`, and the worktree completion's wrapper prints `[WARN] MOE_CHECK_DISPATCH_REFUSED: RUNNER_ENVIRONMENT_NOT_APPROVED environment=moe-local-vm-v1:<sha256>` (the id appears only in that fixed form), failing the landing as `MOE_COMMIT_FAILED_GATE`; add that id here to approve it. Set it only in `project.json` in the project's `.moe` folder: `UPDATE_SETTINGS` refuses it as an unknown setting, and the IDE settings dialogs do not edit it | absent (approves none), e.g. `["moe-local-vm-v1:<sha256>"]` |
| `toolbox` | VM tool approvals and disabled ids (`packages/moe-daemon/src/toolbox/trust.ts`): `{ "approvals": [{ "project", "tool", "identity" }], "disabled": ["<tool or command id>"] }`, both lists optional. The operator's steps are in [TOOLBOX.md](TOOLBOX.md#operate-the-toolbox). An Excellence observer draft's entry also needs `reviewTaskId`, and a patch recipe is approved by its kind and definition digest (both in [SCHEMA.md](SCHEMA.md)). The VM tools and shared commands are declared in the manifest, `moe-toolbox.json` in the project root, and host agents discover them through `moe.toolbox` (`docs/MCP_SERVER.md`). The manifest is not under `.moe/` because a worktree landing never carries a `.moe/` path, so a tool change there could not be reviewed and landed. Set `toolbox` only in `project.json` in the project's `.moe` folder: `UPDATE_SETTINGS` refuses it as an unknown setting, and the IDE settings dialogs do not edit it. The file watcher reloads an edit, so it applies to the next invocation without a daemon restart. Shared commands need no approval. Adding a command id to `settings.toolbox.disabled` hides it from search and makes `moe-tool` refuse it. **Approve** a VM tool by adding an entry with this project's id and the tool's exact identity; the `TOOL_NOT_APPROVED` refusal prints that entry. An entry that names another project approves nothing here. **Disable** a tool by adding its id to `disabled`, and re-enable it by removing the id; its approvals stay. **Changing** a tool's script or a config it declares means updating that file's `sha256` in the manifest, and any change to a tool in the manifest gives it a new identity, refused until it is approved; an older approved version is never run in its place. **Roll back** by restoring the source and manifest of a version whose approval is still listed, or revoke a version by removing its entry. An invocation already running keeps the version and bytes it started with. Refusals: `TOOL_UNKNOWN` (`-32001`, not in the manifest), and `-32003` `TOOL_DISABLED`, `TOOL_NOT_APPROVED` and `TOOL_SOURCE_DRIFT` (a declared file is missing, a link, not a regular file, past the 256 MiB total, or does not match its manifest `sha256`). At most 256 approvals (`project` at most 128 characters, `identity` as `sha256:<64 lowercase hex>`) and 64 disabled ids; an unknown key or malformed value is refused `INVALID_INPUT` wherever the setting is read, so no tool is trusted until it is fixed. Limit: as with `checkEnvironments`, an agent running on the host that edits `project.json` by hand could approve a tool | absent (approves none), e.g. `{"approvals":[{"project":"proj-3f2a","tool":"lint","identity":"sha256:<hex>"}]}` |
| `consolidationBranch` | **Dialog: Landing branch.** Branch workers must be on when calling `moe.complete_task`; mismatch rejects with `BRANCH-POLICY-FAIL`, a missing `currentBranch` only warns (in the result; `#governors` once per 24 h). A **literal** value (no `*`) also doubles as the wrapper's peel target instead of `moe/work-<date>` when it must leave `main`/`master`/detached HEAD (existing non-default branches are still reused, never switched). A literal `main` or `master` is the **main-direct** opt-in: a checkout already on that branch stays on it, no checkout runs, the wrapper logs `[branch] staying on main: …` and lands there. This describes **shared mode**. In **worktree mode** a literal value (none of `*`, `?`, `[`) is the landing **target**, else `main`, and `moe.complete_task` requires `moe/task/<taskId>` instead (see **Worktree mode** below) | Literal name or `*` glob, e.g. `moe/work-*`; case-sensitive; unset/empty disables |
| `worktreeMode` | **Dialog: Worktree mode (shown only when the mode resolves to `on`).** Run each new WORKING claim in its own git worktree `<projectPath>/.worktrees/<taskId>` on branch `moe/task/<taskId>`, landed on the target by the wrapper. Read once at claim time and **pinned on the attempt** (`ExecutionAttempt.workspaceMode`), so a later flip never moves a running task; a pinned task whose mode no longer matches stops with `MOE_WORKTREE_MODE_MISMATCH`. Any other value is refused. Needs a `qualityGate`, and `moe-daemon doctor` fails `'on'` without one. **Unset** resolves (`resolveWorktreeMode`) to `'on'` when `qualityGate` is non-blank after trim, else `'off'`, so the default never lands a gate-less project ungated. **Warning:** adding a `qualityGate` while `worktreeMode` is unset turns worktree mode on at the next WORKING claim; set `'off'` first to add a gate without it. **Rollback:** `'off'` restores shared mode for NEW attempts (an open attempt keeps its pinned mode); the control checkout goes back to a `moe/work-<date>` branch cut from `main` (`git switch -c moe/work-<date> main`) and `consolidationBranch` is unset; rollback never moves `main`. Flip it either way with the runbook in `docs/TROUBLESHOOTING.md` (**Worktree mode: flip on / roll back**), never by hand-editing | Unset: `'on'` with a non-blank `qualityGate`, else `'off'` / `'off'` / `'on'` |
| `taskSizing` | **Dialog: Plan size limits.** Plan-size thresholds enforced by `moe.submit_plan` (warn past warn values, reject past max values; distinct files = the union of every step's `affectedFiles` and `newFiles`). `maxTasksPerEpic` is checked at `moe.create_task` instead and is **advisory** — a warning past the ceiling ("re-slice into sub-epics"), not a refusal. The three-open-task limit for Excellence is separate. `autoCritique: true` additionally auto-blocks warn-zone plans back to PLANNING in CONTROL mode when no governor is online (capped like governor critique blocks) | `{"warnSteps": 8, "maxSteps": 12, "warnDistinctFiles": 5, "maxDistinctFiles": 10, "maxTasksPerEpic": 40, "autoCritique": false}` (defaults) |
| `pacePerStepMs` | **DEPRECATED — accepted and ignored.** Fed the removed task time-budget feature: a per-step wall-clock allowance that drove a one-shot 80% warning then a 100% escalation to `#governors`. Its clock measured calendar time from the first claim, so it counted BLOCKED time and fired a false "escalate or wrap up" on any transition out of a long park — the whole feature was removed. `moe.submit_plan` no longer reads this key and writes no task time budget, and nothing else consumes it. Still accepted so an existing `project.json` that sets it keeps loading; the key can be deleted at any time | Ignored (any value has no effect) |
| `appendOnlyFiles` | Project-relative globs for files every task appends to; claim-time `fileCollision` warnings skip them so real overlaps stay visible. Forward slashes only; supports literal paths, `*` (matches within one path segment) and `**` (crosses directories, and `**/x` also matches `x` at the root). A supplied array **replaces** the default — include `CHANGELOG.md` yourself if you still want it suppressed; `[]` disables suppression entirely | `["CHANGELOG.md"]` (default), e.g. `["CHANGELOG.md", "docs/**/release-notes.md", "docs/*.md"]` |
| `refusalCascadeAutoBacklog` | Auto-park a task to BACKLOG when `moe.release_task` records a 3rd release inside 24h whose `handoffNote.whatIsDone` reports no progress (`nothing` / `none` / `n/a`, or text starting `nothing…` / `no progress…`). Releases that describe real work, and releases with no handoff at all, never count. Omitting the key leaves it **enabled** — only an explicit `false` disables it | `true` (default) / `false` |
| `planPathSources` | Optional operator-approved [plan path sources](#plan-path-sources) for specific tasks | Unset (normal cached consolidation-branch check) |
| `enableAgentTeams` | Claude Code subagents for spawned agents | `false` (default) / `true` |
| `chatEnabled` | Agent chat system | `true` (default) / `false` |
| `chatMaxAgentHops` | Max agent-to-agent mention hops routed per channel within `chatAgentHopWindowMs`. The next one inside that window is refused and pauses the channel: agent messages are stored but wake nobody, and `moe.chat_send` answers `routingPaused: true` with a `hint` saying when routing resumes. A human message resumes it at once | Number (default: 4; 1-20) |
| `chatAgentHopWindowMs` | Loop-guard sliding window: only the agent hops of the last this-many milliseconds count toward `chatMaxAgentHops`, so steady coordination never trips the guard and fast ping-pong does. A pause lifts by itself once the oldest hop in the window ages out; refused posts are not counted, so retrying cannot extend it | Milliseconds (default: 120000 = 2 min; 10000-86400000) |
| `routing` | Per-task launch routing. At `moe.submit_plan` the architect picks a `tier` (`light`/`standard`/`heavy`), an `effort`, a Claude `model` and a `codexModel` for the worker and QA sessions. The daemon never lets the tier go below the plan-size tier, raises effort to an allowed level and the tier minimum (light/standard: `high`, heavy: `xhigh`), and rejects a model that is not in the catalog or not allowed at the tier. Each `moe.qa_reject` resets both models to their defaults (a failed cheap-model attempt is retried on the strongest model) and raises tier and effort one step. `moe.claim_next_task` returns `launch: { tier, effort, model, codex: { model, effort } }` for WORKING/REVIEW claims; the wrappers launch that task's CLI with it (an explicit `--model` / `models.{role}` still wins). `models` is the catalog, strongest first per `provider` (`claude` default, or `codex`); the first eligible custom entry is preferred per provider, `use` is the one-line guidance the architect sees, `tiers` limits where a model may run (omit = every tier). A provider you don't list keeps the built-in entries. `efforts` lists the levels the fleet may run at; anything else is raised to the next allowed level. Only a docs/tests-only task may go lower: when every file in the plan (`affectedFiles` + `newFiles`) matches a `lowEffortFiles` glob, the daemon marks the task `lowEffortEligible` at `submit_plan` (a re-plan recomputes it), and the planner may also pick a `lowEfforts` level for it (no tier minimum). That level applies to the Claude launch only: a Codex launch of the same task still gets the tier minimum or more. An omitted effort still gets the tier default, because a tests-only file list can still be heavy work. The daemon decides this from the files, not from the planner. `qa` floors the reviewer: a QA seat launches at no less than `qa.effort` (default `xhigh`) and on `qa.model` when set and allowed for the tier, so a light task written at Sonnet/`high` is reviewed at `xhigh`. `enabled: false` turns the hint off (every seat keeps the wrapper default, `--effort xhigh` or the `MOE_CLAUDE_DEFAULT_EFFORT` level). Hand-edit `project.json`; invalid values are ignored | Built-in models include Claude Opus 5.6 (default), Sonnet 5.6, Fable 5.2 and Haiku 5.5. Codex uses `gpt-6-luna` for light, `gpt-6.2-sol` for standard and `gpt-6.3-astra` for heavy tasks. Each tier and `qa` accept separate `model` (Claude) and `codexModel` overrides. A partial catalog gets a built-in fallback for uncovered tiers. If no eligible fallback can fill a gap, Moe ignores the invalid provider catalog. See [model IDs and tier restrictions](../packages/moe-daemon/src/util/routingModels.ts). `efforts`: `["high", "xhigh", "max"]`; tier default efforts `light` high, `standard` xhigh, `heavy` max; `qa` effort floor `xhigh`, model = the task's pick. `lowEfforts`: `["low", "medium"]`. `lowEffortFiles`: `["**/*.md", "docs/**", "**/*.test.*", "**/*.spec.*", "**/tests/**", "**/__tests__/**"]` (`**/` any leading dirs, `*` within one path segment). Adding a model is one entry, e.g. `"routing": {"models": [{"id": "claude-opus-5-6"}, {"id": "claude-sonnet-5-6", "tiers": ["light", "standard"]}, {"id": "<new-model-id>", "use": "cheap mechanical tasks", "tiers": ["light"]}, {"id": "gpt-6-astra", "provider": "codex"}]}` |
| `models.{role}` | Role keys: `architect`, `worker`, `qa`, `governor` and `excellence` (e.g. `settings.models.excellence`). Model override for the `claude` CLI (`--model`) and the `grok` CLI (`-m`; absent, grok falls back to `MOE_GROK_MODEL`, else its own default — the wrapper's `claude-opus-5-6` fallback is never passed to grok), and the `copilot` CLI (`--model`; absent, `MOE_COPILOT_MODEL`, else copilot's own default). Codex uses `-m` and ignores legacy Claude role pins. Gemini ignores this setting | e.g. `"models": {"worker": "claude-opus-4-8"}` |
| `columnLimits` | Max tasks per board column (UI hint) | e.g. `{"WORKING": 5}` |
| `staleWorkerTimeoutMs` | Silent-worker prune threshold: workers idle past this that own **no** active work are deleted from the worker map; owners of WORKING/PLANNING tasks are preserved (never idle-released) | Milliseconds (default: 1800000 = 30 min) |
| `reviewStaleTimeoutMs` | REVIEW-only exception: a QA owner silent past this has its REVIEW task released (unassigned, stays REVIEW) so another QA can claim it | Milliseconds (default: 1800000 = 30 min) |
| `reconcileWindowMs` | Bound on the **`reconciling` attempt phase only**. A daemon restart parks every `running` attempt whose task is still assigned to its worker in `reconciling` — it has lost sight of that process and holds the task until a runner reattaches (an attempt whose seat already gave its task up, whether still `running` or parked by an earlier restart, is closed at startup instead, so nothing holds that row). If none ever does, this is how long the attempt may sit there before the sweep closes it and releases the task for **exactly one** successor (the next claim opens the next generation; the sweep opens nothing). **Not a fourth idle timeout**: it is never consulted for a `running` attempt — including one that reattached successfully — or a `finalizing` one, however long either has been quiet, and it is measured from the attempt's own `lastPhaseAt`, never from any worker's `lastActivityAt`. A quiet build is still not evidence of a dead worker, and there is still no idle-based auto-release for WORKING/PLANNING. `reviewStaleTimeoutMs` above is a separate, unrelated and unchanged mechanism (a REVIEW *owner* going silent). A confirmed death still comes only from the wrapper's exit trap calling `moe.deregister_worker`, which closes the attempt immediately without waiting for this window. Values ≤ 0 are ignored and the default is kept | Milliseconds (default: 7200000 = 2 h) |
| `reloadHoldMs` | How long a wrapper hot reload holds the seat's active tasks for its relaunch. A `moe.deregister_worker` with reason `wrapper_restart` holds them instead of releasing them; the seat's next `moe.claim_next_task` ends the hold, and a seat that never claims has them released by the 60 s worker sweep once it runs out (see **A hot reload holds its tasks** in `docs/MCP_SERVER.md`). Measured from that deregister, never from idle time. `0` disables the hold, so the reload releases at once, as before. Capped at 1800000 (30 min); a negative, non-finite or non-number value gives the default | Milliseconds (default: 120000 = 2 min) |
| `resources` | Declared shared resources for `moe.acquire_resource` leases, keyed by resource id (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`). Per resource: `capacity` (concurrent leases, 1-100), `maxLeaseMs` (hard cap on any one lease before the sweep force-releases it — bounds a crashed holder; 60000-604800000 ms), `releaseOnDeregister` (boolean, default `false`: when the seat holding a task deregisters, drop that task's lease and queue entry, grant the freed slot onward, and return a task BLOCKED on the resource to its pre-block status, unassigned. Only for a resource whose work dies with its seat, such as a build slot; leave it off for an exclusive stateful host, which a dead holder may have left dirty. A `release_task` hand-off and the restart purge never drop a lease) and `description` (≤500 chars). Declaring is **optional**: acquiring an undeclared id auto-creates the resource with the defaults, so declare only to override them or to document the resource. The wrapper itself takes one: **`git-land-<target>`** (the landing target with every character outside `[A-Za-z0-9._-]` made `-`, cut to 64, e.g. `git-land-main`) is held by a worktree completion from before its first gate until after its landing, only when a `qualityGate` is set. It is auto-created, so declaring it only overrides `capacity`/`maxLeaseMs`; keep `capacity` 1 and `maxLeaseMs` above the gate's runtime. See **Worktree mode** below. A settings update **replaces** the whole map (removal must be possible). Defaults live in `packages/moe-daemon/src/state/resourceStore.ts` (`DEFAULT_RESOURCE_CAPACITY`, `DEFAULT_MAX_LEASE_MS`) | e.g. `{"benchmark-box": {"capacity": 1, "maxLeaseMs": 86400000, "description": "perf rig"}}`; defaults: capacity 1, maxLeaseMs 86400000 (24h) |

With `commitHooks: true`, differing signing or author settings between the original and
private Git contexts refuse landing with `hooked-commit-config-mismatch` under
`MOE_COMMIT_FAILED`; the changes are parked on a rescue ref. No signing attempt or commit hook
runs in that case. Hooks otherwise run with a detached HEAD.

### Plan path sources

For a workspace containing separate Git repositories, a task may need to edit a file that exists only on its feature branch. An operator can supply this **settings** payload via the board's `UPDATE_SETTINGS` API (not as part of the plan):

```json
{"planPathSources":{"task-example":{"repository":"sdk","branch":"feat/widget","commit":"0123456789abcdef0123456789abcdef01234567"}}}
```

Use the actual task ID and full lowercase commit ID (40 or 64 hex digits). The repository must be the project root (`.`) or a direct, non-linked child Git checkout; use the child prefix in `affectedFiles` (for example, `sdk/src/widget.ts`). The operator must verify the repository and revision before setting the pin. Updating the map **replaces** it: preserve other active entries and remove the task's entry when finished.

A feature branch that is never pushed has no origin ref. To pin one, add the optional fourth key `"source":"local"`, for example `{"repository":"sdk","branch":"feat/widget","commit":"<full commit of the local tip>","source":"local"}`; read that commit with `git -C sdk rev-parse refs/heads/feat/widget`. `"origin"` is the default when `source` is omitted; any other value, like any other key, is refused.

Only paths absent on disk use this lookup. Moe reads the cached `refs/remotes/origin/<branch>`, or with `"source":"local"` the repository's own `refs/heads/<branch>`, without fetching and requires its tip to equal the pin and the path to be a regular file in that commit. A mismatch refuses the submission; review a moved tip before updating the pin. With no task entry the existing project-wide fallback is unchanged. Pins do not change checkout, routing, landing targets, approval mode, or delivery evidence.

### Worktree mode

With `settings.worktreeMode: 'on'` (unset means `'on'` when a non-blank `qualityGate` is set, else `'off'`), the wrapper gives each WORKING claim its own worktree **W** = `<repo top>/.worktrees/<taskId>` on branch `moe/task/<taskId>`, cut from the target. The **target** is the literal `consolidationBranch`, else `main`. Worktree mode needs the project at the repository top. A completion lands as one squash commit by compare-and-swap (or, with a remote, a non-forced push), after the `qualityGate` has passed on the merged tree under the `git-land-<target>` lease. A conflict lands nothing: the bytes go to a rescue ref and the task returns through `moe.finalize_attempt` `'unlanded'` (contract: [MCP_SERVER.md](MCP_SERVER.md); fields: [SCHEMA.md](SCHEMA.md) `landingRetry`). `.moe/` is never in a worktree and never lands on the target. Shared mode is unchanged.

- **`moe/control`** is the branch of the control checkout (the project root, where the daemon and the wrappers run). The wrapper fast-forwards it to the target (`--ff-only`, never a reset, stash, force or clean), so seats run committed bytes.
- **`refs/moe/board`** is the board history: one commit per worktree completion or QA post-flight (`board: <task> <status>`), never on a branch, `HEAD` or the target. It is pushed to `origin` when there is one. `commitBoardState: false` turns it off.
- Runbook (flip on, roll back, migration landing): `docs/TROUBLESHOOTING.md`, **Worktree mode: flip on / roll back**. Environment variables are in **Agent Scripts** above.

Codes a worktree-mode wrapper prints (`[ERROR]` codes also park the task through `moe.report_blocked`; both launchers print the same set):

| Code | Meaning |
|---|---|
| `MOE_WORKTREE_UNSUPPORTED_GIT` | Git is older than 2.38 (`git merge-tree --write-tree` is required). The seat stops. |
| `MOE_WORKTREE_PROJECT_NOT_TOP` | The project is not the top level of its git work tree. The seat stops; also refuses a gate branch commit. |
| `MOE_WORKTREE_CONTEXT_FAILED` | `get_context` gave no context for the task, so its commits cannot be checked against the target. A read that gets no answer is tried three times first (`MOE_CONTEXT_READ_RETRY`). The seat stops. |
| `MOE_WORKTREE_MODE_MISMATCH` | A claim's mode disagrees with the bytes: a shared-mode claim whose `moe/task/<id>` holds worktree bytes, or task commits on another ref that the target lacks, recorded after the task's last completion on the target (an epic or PR head recorded before that landing does not count). Land or rescue them first. The seat stops. |
| `MOE_WORKTREE_CREATE_FAILED` | W could not be created or reused: the target is not a local branch, W is registered on another ref, `git worktree list` or `ls-tree` failed. The seat stops. |
| `MOE_WORKTREE_PATH_TOO_LONG` | W plus its longest path exceeds 240 characters and `core.longpaths` is off. The seat stops. |
| `MOE_WORKTREE_MOE_PRESENT` | W contains `.moe`. A human must inspect it; the seat stops, removal and the sweep refuse it. |
| `MOE_WORKTREE_CONFIG_RETRY` | Info: `.git/config` was locked by another git process; the pre-flight step retries (up to 5). |
| `MOE_WORKTREE_LINK_FAILED` | A shared link into W (Serena memory, skills) could not be made; nothing is changed, and Serena is off for that launch. |
| `MOE_WORKTREE_SERENA_OUTSIDE` | The configured Serena root is outside the control checkout, so Serena does not see W. |
| `MOE_WORKTREE_DEPS_MISSING` | A `package-lock.json` directory of W has no `node_modules`; the gate and tests there need an install. |
| `MOE_WORKTREE_STRAY_EDIT` | The session wrote paths into the control checkout instead of W. They are neither landed nor reverted; a task comment names them and a human decides. |
| `MOE_WORKTREE_RESUME_FAILED` | Resuming a conflicted merge in W failed (no commit at `MERGE_HEAD`, a failed fetch, or the merge errored). The bytes stay in W. |
| `MOE_WORKTREE_UNRESOLVED_CONFLICT` | The resumed W still holds conflict markers or unmerged paths; landing is refused (`conflict`). |
| `MOE_WORKTREE_BOARD_PATH` | The merged tree would change `.moe/` on the target; landing is refused. |
| `MOE_WORKTREE_GATE_INTEGRITY` | The `qualityGate` workspace holds `.moe`; the branch commit is refused. |
| `MOE_WORKTREE_SYNC_FAILED` | After a landing, W's branch could not be fast-forwarded onto it. The landing stands; the next pre-flight retries. |
| `MOE_WORKTREE_REMOVE_REFUSED` | A removal guard (registration, no `.moe`, link manifest, branch tip) failed; W and its branch are kept. |
| `MOE_WORKTREE_UNREGISTERED` | The sweep found a `task-*` directory git does not know; left on disk, one `#general` alert per path a day. |
| `MOE_LAND_FETCH_FAILED` | `git fetch origin <target>` failed 3 times. At pre-flight W is cut from the last fetched tip; in a landing the round ends `remote`. |
| `MOE_LAND_TARGET_DIVERGED` | The local target holds commits origin's lacks (remote mode); the round ends `diverged`. |
| `MOE_LAND_TARGET_CHECKED_OUT` | `refs/heads/<target>` is checked out in a worktree, or that could not be told, so it cannot be advanced by ref update. |
| `MOE_LAND_MIRROR_SKIPPED` | The local target did not fast-forward to the pushed commit. A warning only; the push stands. |
| `MOE_LAND_LEASE_RELEASE_FAILED` | `release_resource` for `git-land-<target>` failed; it is retried once, and the lease's expiry is the backstop. |
| `MOE_LAND_SETTINGS_UNREADABLE` | At a worktree completion's post-flight, `.moe/project.json` is missing, not JSON, not a JSON object, or its `settings` is not an object, so the `qualityGate` cannot be read. Nothing lands and no lease is taken, the bytes stay on `moe/task/<taskId>`, and the task returns unlanded (`gate`) for the next session to retry. A key that is only absent keeps its default. |
| `MOE_LAND_TARGET_MISMATCH` | A warning. `project.json` names a different target from the claim's `workspace.target` that this attempt was cut from; the completion still lands on the attempt's target. |
| `MOE_PUSH_FAILED` | origin rejected the landing push (`[remote rejected]`), or moved past the base without the journaled landing; reported `unlanded` `remote`. See also `MOE_PUSH_REBASE` in **Agent Scripts**. |
| `MOE_PUSH_OUTCOME_UNKNOWN` | The push result could not be settled. No ref moves and the attempt stays finalizing until a pre-flight replay settles it. |
| `MOE_CONTROL_NOT_FOLLOWING` | The control checkout is on neither `moe/control` nor the target's commit, so nothing was followed (a worker seat stops). |
| `MOE_CONTROL_CHECKOUT_DIVERGED` | `moe/control` is not an ancestor of the target; nothing was reset, reconcile by hand. |
| `MOE_CONTROL_CHECKOUT_BEHIND` | `moe/control` could not advance: the target changes daemon-owned `.moe` paths or the fast-forward failed. |
| `MOE_CONTROL_ADVANCED` | `[OK]`: `moe/control` fast-forwarded `<old>..<new>`. |
| `MOE_BOARD_SNAPSHOT_SKIPPED` | The `refs/moe/board` snapshot failed. The landing is unaffected. |
| `MOE_BOARD_UNPUSHED` | Info/warning: `refs/moe/board` stays local (no origin, or the push was refused). |
| `MOE_BOARD_FILE_KEPT` | Board files not read cleanly as JSON keep their previous snapshot entry. |
| `MOE_MIGRATION_BAD_ARGS` | `--land-branch` / `-LandBranch` needs a local branch other than `main` (exit 2). |
| `MOE_MIGRATION_NO_GATE` | The migration landing always runs the gate; `qualityGate` is blank or `MOE_DISABLE_QUALITY_GATE=1` (exit 1). |
| `MOE_MIGRATION_LANDED` | `[OK]` `branch=<b> target=main base=<sha> commit=<sha>`: the human-run migration landing succeeded (exit 0). |

`MOE_CONTROL_*` alerts also post to `#general`, at most once an hour per code.

### Frozen quality-gate candidates

A completion that will run a gate has its attributed private-index tree frozen
and recorded with `record_candidate` before the gate starts. Each CAS retry
against an advanced branch tip creates a new candidate and reruns the gate in a
fresh detached worktree; only a retry whose rebuilt tree AND base both equal the
gated candidate's reuses its passed gate (`[info] qualityGate result reused: …`),
so a new base reruns the gate even on an identical tree. A nested Moe project
runs in the corresponding project subdirectory, using Bash on Unix/Git Bash and
ComSpec `/d /s /c` on Windows. A
completion with no gate to run (`qualityGate` unset, `MOE_DISABLE_QUALITY_GATE=1`,
or the `epicFinal` deferral) records no candidate and its landing does not depend
on attempt identity: it lands exactly as it did before candidates existed.

This is a normal full checkout of the candidate: no dirty checkout helpers,
ignored dependencies, linked `node_modules`, or live runtime directories are
copied. Gate commands must install or prepare their own required dependencies.
Generated untracked outputs remain disposable; no gate output is staged or
copied back. Tracked worktree, index or HEAD mutation refuses landing rather
than incorporating formatter fixes; flags that hide a tracked edit
(`assume-unchanged`, `skip-worktree`) are cleared with one batched
`update-index --stdin` before the check. Cleanup stops owned gate descendants and
removes only the owned checkout and its registration, including on gate failure
and handled interruption; there is no quiet-output kill rule. A checkout that
cannot be removed is reported (`Cannot remove owned qualityGate workspace: …;
cleanup will be retried.`) and retried at the next cleanup point; the landing is
decided by the gate's exit code and the tracked-tree check alone, so a cleanup
failure never turns a passing gate into a refusal or stops the loop.

Each command actually started is reported with `record_check_run`, the exact
candidate/tree, actual exit code, `source: runner-observed` and a final 16 KiB
UTF-8 output tail. A skipped or unstarted command produces no CheckRun. An
eligible no-change completion still runs its gate; no-owned/missing-owned
refusals retain their existing meaning. An unborn branch uses the actual empty
Git tree object as `baseRevision`, with a parentless snapshot and root landing;
the separate hook-enabled unborn refusal remains unchanged.

Candidate evidence belongs to the seat's current attempt. When the pinned attempt
is missing, closed or superseded (for example a governor or human closed it with
`finalize_attempt { outcome: 'failed' }`; a QA claim can no longer close it),
parked in `reconciling`, or was never pinned,
the gate is not run and no CheckRun is recorded: the frozen bytes go to a rescue
ref under `MOE_COMMIT_FAILED_GATE` with the ledger message
`qualityGate not run: candidate evidence unavailable (…)`. Nothing is bypassed
and no gate failed, so there is no `PUSH-BLOCKED:` announcement and the landing
does not stop the worker loop; the task's next session lands the bytes.

A CheckRun is an observed command result, not a delivery receipt (see **Delivery
receipts** below). After landing outcome reporting, `finalize_attempt`
acknowledges the exact attempt's result. The post-flight acknowledges only the
seat's own `finalizing` attempt under the identity pinned at claim time, in
both wrappers. A closed attempt (the daemon closes a seat's attempt when a
seat-freeing `report_blocked` or another hand-back releases the task), a
running, reconciling or missing one, or one that no longer matches the pin is
nothing to acknowledge, so an ordinary checkpoint exit — whose attempt is still
`running` — makes no call and the worker keeps claiming; a reconciling, missing
or mismatched record logs `[finalize] no finalizing attempt for this seat on
task <id>; nothing to acknowledge.` A finalizing attempt with no pinned
identity is never acknowledged and stops the loop, as does an acknowledgement
still unanswered after three identical tries, because the daemon refuses the
seat's next claim while its attempt is finalizing. `autoCommit=false` and no-git
projects create no candidates, checks or gate worktrees; a finalizing attempt
there acknowledges `nothing-to-commit`. Gate opt-out and epic deferral policies
are unchanged. `commitHooks` retains its separate private-index/original-working-
directory contract above.

The acknowledgement carries what the exit actually did with the bytes: `landed`
with the 40-hex commit for a branch commit, `nothing-to-commit` for a no-change
landing and for a deliberate no-git or `autoCommit=false` exit, `rescued` when
the bytes were parked on a rescue ref, and `failed` for a refusal or an
unrescued failure. An interrupted session (Ctrl+C, a terminating error) reports
the same way from its exit path — after the teardown rescue and before
`moe.deregister_worker`, which would otherwise close the attempt with nothing
said. A landing interrupted in its push or ledger record keeps the outcome it
already reached — a branch commit is still `landed`, a no-change landing still
`nothing-to-commit` — and nothing is parked on a rescue ref a second time; a
session interrupted before its landing reached an outcome is `rescued` once the
teardown parks its bytes, and `failed` when there was nothing to park. A pre-flight recovery checkpoint belongs to the
previous session and is never reported as this one's landing.

### Delivery receipts

Every landed gated candidate gets one `moe.record_delivery_receipt`, the
landing's last daemon call (after its ledger row, before `finalize_attempt`):
the target ref, where it pointed before (the CAS base: the candidate's
`baseRevision`, git's zero id on an unborn branch) and after, the landed
revision, and the push result. The push result is `null` when no push was
attempted — a repository with no remote at all now skips the push with
`[info] no git remote configured; push skipped, …` instead of failing it — and
otherwise one line of at most 500 characters (`pushed <branch>`, or
`push failed: ` plus git's first `fatal:`/`error:` line). A receipt is what the
wrapper reported; the daemon verifies nothing about the target. A landing with
no candidate (no gate to run, `autoCommit=false`, no git) records none.

The report is journaled at `<gitdir>/moe/receipt/<taskId>.json` before
`update-ref` can move the target (with `push result unknown: the landing
stopped before its push finished` until the push resolves), rewritten once the
push resolved, and deleted once the daemon holds the receipt. Until
`moe.record_commit` acknowledges the landing's committed ledger row, the journal
also carries that owed row as `ledger` (`sessionId`, `role`, `status`). A
refused or unanswered receipt never rolls back, re-lands or stops the loop
(`[WARN] delivery receipt not recorded for candidate …; journal kept at … for
the next pre-flight to replay.`); `DELIVERY_RECEIPT_CONFLICT` means a receipt
already records that candidate, and it is not retried. Right after its
pre-flight claim, which a seat whose attempt is still finalizing gets refused,
every seat replays the journals of tasks no other live session holds. The
landing counts as landed when git shows the journaled revision on the target
(its tip or an ancestor), or its rewritten copy: a commit after the CAS base
that carries the landing's `Moe-Session` and `Moe-Kind: completion` trailers,
which a `pull --rebase` creates (the opt-in `MOE_PUSH_REBASE=1` push retry, or a hand sync) (`[receipt] a pull --rebase rewrote
…`). The replay then, in order, re-sends the owed ledger row (the sha is the
commit on the target, with no path list and `pushed` from the journaled push
result, omitted while that is unknown; an unacknowledged row keeps the whole
journal for the next pre-flight), re-sends the receipt verbatim, and, whichever
seat replays, closes the journaled attempt as `landed` while that attempt is
still finalizing under the journal's worker. When git shows neither, the ref
never moved and the journal is dropped for the baseline recovery. A crash
between the ref move and the receipt therefore records the missing ledger row
and receipt, and never lands the bytes twice.

Residuals. Under `deliveryPolicy: remote-push`, a replayed row whose push
result was unknown carries no `pushed`: push the branch, then re-record the row
(`record_commit` upgrades `pushed` on the same sha; the sid is the commit's
`Moe-Session` trailer) with `scripts/moe-call.sh record_commit
'{"taskId":"<id>","outcome":"committed","kind":"completion","role":"worker","sessionId":"<sid>","sha":"<sha>","ref":"refs/heads/<branch>","pushed":true}'
--project <path>`. An ungated completion writes no journal, and a crash after
the receipt is recorded but before `finalize_attempt` leaves none either; in
both cases the attempt waits for its worker's `moe.deregister_worker`, or for
the `moe.finalize_attempt` escape in `docs/MCP_SERVER.md`.

### Session touch evidence

The wrapper currently obtains per-session TOOL witnesses only from **Claude one-shot
`stream-json` editing events** and **`codex exec --json` events** (piped through
`scripts/prompt-cache.mjs codex-stream`, harvested by `prompt-cache-witness.mjs`), including
supported native and Serena editing tools. An editing call contributes only after its matching
successful `tool_result`; a failed call or a call without a result supplies no witness. From
`codex exec` that is each path of a completed `file_change` (Codex `apply_patch`) and a
successful Serena editing MCP call under the per-tool rules below; a failed `file_change`, a
failed, errored or result-less MCP call and a shell write (`command_execution`) witness nothing.
Codex TUI, Gemini, Grok and interactive Claude do not currently supply this witness. Their
edits can be real while their session's TOOL set remains empty. A dirty Git tree, a change since baseline,
`moe.declare_files`, `complete_step.modifiedFiles`, or an earlier session's `touchedFiles` does
not establish a current-session TOOL witness. File declarations and completed-step reports
still contribute to ASSERTED scope.

Landing an ASSERTED path needs no TOOL witness either, but it does need bytes the task
produced. A `moe.declare_files` path lands regardless of the baseline. Any other asserted path
(completed-step reports, `filesModified`, earlier commits and tool writes) lands when its bytes
differ from what was dirty at the pre-flight of the session being landed: the path was clean
then, that session changed it, or an earlier session of the task left those exact bytes as its
own (a `C` row). Bytes that were already dirty at that pre-flight and are untouched since are
held as `MOE_ATTR_ASSERTED_FOREIGN`: a task's history names a path, not whatever someone else
left in it. A crash recovery judges the dead session's bytes against that session's own
pre-flight snapshot (`P` rows); a baseline written before these rows existed recovers as it
always did.

Serena's `replace_content`, `replace_symbol_body`, `insert_after_symbol`, `insert_before_symbol`,
`create_text_file` and its optional line editors `delete_lines`, `replace_lines` and
`insert_at_line` witness their `relative_path`; the older `replace_regex` still counts for older
Serena installs. Three tools must also show the change in their result text. `safe_delete_symbol`
witnesses its `relative_path` only on its `OK` answer; a `Cannot delete` answer changed nothing.
`replace_in_files` witnesses exactly the files its applied `Replaced N occurrence(s) in M
file(s):` summary lists; a dry run lists none. `rename_symbol` witnesses its declaring
`relative_path` only: its result names no other file, so a contested file that it changed as a
reference gets no witness. Such a file lands only after the built-in Edit tool touches it, for
example an edit away and back that leaves its bytes unchanged.

Under the default `skip-untouched` policy, a contested path that a contesting task is mid-step
on (an IN_PROGRESS plan step naming it, with an active session: `get_commit_scope`
`editingTaskIds`; the disk-fallback scope counts any IN_PROGRESS step) is held as
`MOE_ATTR_CONTESTED_EDITING(task-<peer>)` even when this session's editing tool wrote it,
since the file can carry that peer's unfinished hunks; `<peer>` is the first such task. An
older daemon without the field lands as before. Otherwise a contested path without that
witness remains held while another nonterminal task declares it, with one exception: the
path lands (with its `Moe-Contested: <path> (task-<a>, task-<b>)` trailer, one per path
naming every contesting task; `moe.record_commit`'s `contested` list has one row per task
and path) when it was clean at the landing session's pre-flight and `moe.get_commit_scope`
reports `peerActive: false` for every task contesting it, so its bytes can only be this session's, for example a Bash or python edit. A path that
was already dirty at that pre-flight stays held even when this session rewrote it, since it
can carry the peer's earlier hunks. A crash-recovery landing, an older daemon without the
field and the disk-fallback scope never use the exception. A landing (completion or
checkpoint) that still holds an own contested path names it on the `#general` session-ended
line as `held=<path>(task-<peer>)`, comma-joined, at most five entries then `+N more`,
followed by one `MOE_CONTESTED_HELD remedy:` for the policy that held it (under
`skip-untouched`, a clause per held kind).
`moe.declare_files` does not release a hold. Under `skip-untouched`, verify the bytes are the
task's and coordinate any live peer; then either a one-shot Claude or `codex exec` session of the task edits
the path with a supported editing tool before its next exit, or the stale peer task is legitimately
completed or archived. An EDITING hold first waits for the peer's step to finish (then
re-edit), or the peer's own landing carries the bytes. Under `skip` only the peer route
works. Never change the policy as the fix. `contested: "commit"` is permission to
land a whole contested path, not proof that its hunks belong to one session. Editing a file
again does not establish ownership of the other changes already in it. Uncontested paths
continue to follow the existing ASSERTED, PLANNED and MEASURED rules.

The importee guard checks path presence for supported literal relative imports, including
TypeScript source candidates for emitted `.js`, `.mjs` and `.cjs` specifiers, and the appended
extensions and `/index` forms for a specifier with no source extension. A dot inside the last
segment, as in `[...path]` or `vite.config`, does not count as a source extension. It does not prove
compiler or runtime validity, resolve computed imports, or replace the project quality gate.

### Rails Reference

| Rail | Description | Example |
|------|-------------|---------|
| `techStack` | Technologies used in project | `["TypeScript", "Node.js"]` |
| `forbiddenPatterns` | Code patterns to avoid | `["console.log", "any"]` |
| `requiredPatterns` | Patterns that must be present | `["use strict"]` |
| `formatting` | Code formatting rules | `"ESLint + Prettier"` |
| `testing` | Testing requirements | `"80% coverage required"` |
| `customRules` | Additional project rules | `["Use dependency injection"]` |

---

## Approval Modes

### CONTROL Mode (Default)

- All plans require manual approval
- Human reviews every implementation plan
- Safest for production codebases

### SPEED Mode

- Auto-approves plans after configurable delay
- The auto-approval is bound to the revision the plan submission committed: if the plan, DoD or contract changes first, it withholds and a human approves the current revision
- Switching `approvalMode` to `CONTROL` cancels pending SPEED auto-approvals; switching to `SPEED` arms every plan already awaiting approval, as a daemon restart does
- Allows time to review and reject if needed
- Good for trusted agents on non-critical work

### TURBO Mode

- Instant auto-approval
- The approval is stamped with the submitted revision (`approvedPlanRevision`)
- No human review before execution
- Use only for fully trusted scenarios

---

## File Structure

```
.moe/
├── project.json       # Project configuration
├── daemon.json        # Runtime state (auto-generated)
├── activity.log       # Event log
├── epics/             # Epic definitions (epic-*.json)
├── tasks/             # Task definitions (task-*.json)
├── workers/           # Worker registrations (worker-*.json)
├── teams/             # Team definitions
├── proposals/         # Pending proposals (proposal-*.json)
├── resources/         # Shared-resource lease state (<resource-id>.json, daemon-written)
├── channels/          # Chat channels
├── messages/          # Chat messages
├── decisions/         # Pinned chat decisions
├── roles/             # Role guides (sha-stamped, auto-upgraded by the daemon)
├── agents/            # Claude Code subagent defs (mirrored to .claude/agents/)
└── skills/            # Vendored skill pack (manifest.json + per-skill dirs)
```

The agent wrapper's landing state lives **outside** `.moe/`, under the repository's git dir: `<gitdir>/moe/baseline/<taskId>.tsv` (per-task dirty-snapshot baseline; `#moe-baseline v1 task=<id> at=<iso> head=<sha>` header, `B`/`U` rows, plus `P` rows (what was dirty at that session's pre-flight and not the task's own) and `C` rows (the task's own bytes a session left unlanded), the evidence behind `MOE_ATTR_ASSERTED_FOREIGN`; written at pre-flight, pruned after each landing, deleted when the task is DONE/ARCHIVED) and transient `<gitdir>/moe/idx-<taskId>-<pid>` temp indexes. Rescue snapshots are refs under `refs/moe/rescue/<taskId>/<utc-ts>` (never pushed). `<gitdir>` is `git rev-parse --absolute-git-dir` from the project root.

The **host certification store** also lives outside every project, at `<OS account home>/.moe/certification`. The home comes from `os.userInfo().homedir`, never from `HOME` or `USERPROFILE`. A native `node scripts/local-runner/cli.mjs certify --work-dir <dir>` run whose report is certified files a byte-identical copy there (`fileCertifiedReport` in `scripts/local-runner/certify.mjs`):
- A missing store directory is created 0700.
- An existing unsafe one is refused and never chmodded. Unsafe means a symlink, not a directory, not owned by the account, or not owner-only.
- The file is created exclusively, mode 0600.
- On a failure, certify writes one `{"code":...}` line to stderr (`CERTIFY_STORE_UNSAFE`, `CERTIFY_STORE_WRITE_FAILED` or `CERTIFY_REPORT_INVALID`) and changes nothing else. The work-directory report is already written by then.

The daemon reads only this store, and only a report for its own platform and arch (`packages/moe-daemon/src/delivery/certificationEvidence.ts`). Without one, its readiness evaluation lists `isolated-agent-and-qa-vms` and `isolated-check-vm` as missing. A filed report never enables `verified-local` by itself. Recorded reports are in [CERTIFICATION.md](CERTIFICATION.md).

The **JetBrains protected state store** also lives outside every project, at `<IDE system directory>/moe/protected-state` (`PathManager.getSystemPath()`, so each IDE product and profile has its own). The plugin writes it only under the protected execution profile (`util/ProtectedStateStore.kt`):
- The directory must be owner-only (rwx------, or on Windows an ACL whose every entry allows the owner). Each file must be owner-only (rw-------), a regular file reached without a link, and at most 64 KiB. Its name is a sha-256 plus `.json`, so no name comes from a path.
- Per project there are at most two files. One holds the **daemon provenance**: `version`, `project` (the project's real path as the IDE compares it), and `records`, each with the `pid`, `start`, `supervisor` flag and installed `daemon` path of a process this IDE started. The other holds the **profile pin**: `version`, `project` and `profile` (`protected` or `legacy`).
- A record that fails any rule reads as untrusted, and the plugin falls back to the refusal or to the protected profile. A store root inside the project (a `runIde` sandbox) is never written.

These files are not settings: never edit them by hand. [TROUBLESHOOTING.md](TROUBLESHOOTING.md#protected-profile-project-stays-protected-after-a-legacy-declaration) describes the one last-resort deletion.

The **VS Code protected state store** is `protected-state` under the extension's global storage folder (`globalStorageUri`), outside every project. The extension writes it only under the protected execution profile (`services/MoeDaemonClient.ts`):
- On POSIX the directory must be exactly 0700 and each file 0600, owned by this user. Node has no ACL API, so on Windows the per-user global storage folder is the owner-only boundary. Each file must be a regular file reached without a link, at most 64 KiB, and named by 16 hex digits plus `.json`, so no name comes from a path.
- Per project there are at most two files. One holds the **profile pin**: `version`, `project` (the project's real path as VS Code compares it) and `profile` (`protected` or `legacy`). The other holds the **spawn record**: `version`, `project`, `key` (the key passed to the daemon in `MOE_SPAWN_PROOF_KEY`) and `daemon` (the installed daemon's path). **Stop and Replace** writes a new spawn record with a fresh key.
- A record that fails any rule reads as untrusted, so the pin reads as protected and a spawn record refuses the daemon. A store root that is not provably outside the project is never written.

These files are not settings either: never edit them by hand. [TROUBLESHOOTING.md](TROUBLESHOOTING.md#protected-profile-in-vs-code) describes the one last-resort deletion.

---

## IDE Plugin Settings

The JetBrains plugin reads settings from project.json but also has IDE-specific preferences:

- **Auto-connect on project open:** Enable/disable automatic connection
- **Notification preferences:** Control which events show notifications
- **Refresh interval:** How often to poll for updates (WebSocket handles real-time)

Access via: Settings > Tools > Moe (when implemented)
