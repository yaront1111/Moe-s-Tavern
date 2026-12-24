# Moe's Tavern

**An AI agent task board. Turn your coding agents into a team you can steer.**

Run Claude Code, Codex, Antigravity (agy), Grok Build, and GitHub Copilot CLI through a shared task board in your IDE. Give agents clear roles, review their plans, and follow the work through implementation and QA.

[![CI](https://github.com/yaront1111/Moe-s-Tavern/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yaront1111/Moe-s-Tavern/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)
![Works with](https://img.shields.io/badge/works%20with-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%28agy%29%20%C2%B7%20Grok%20Build%20%C2%B7%20GitHub%20Copilot%20CLI-6f42c1.svg)

**[Get started](#get-started) · [See the workflow](#how-it-works) · [Features](#what-you-get) · [Claude accounts](#run-claude-agents-across-several-accounts) · [Documentation](#documentation)**

> **New since v0.8.0:** [Claude account rotation](#run-claude-agents-across-several-accounts), the [Project Toolbox](#project-toolbox), the [Excellence dashboard](#excellence-dashboard), and [VM mode](#vm-mode). These opt-in features are off until configured or started. No release with plugin files has them yet; [build from source](#1-build-from-source) to use them.

![Moe's JetBrains board showing tasks grouped by epic across Backlog, Planning, Working, Review, and Done.](https://github.com/user-attachments/assets/cc68f17b-137f-42f3-b90c-eba0b68ba032)

*One place to see what is planned, what is being built, and what needs review.*

## Why Moe?

Working with several coding agents means keeping track of their tasks, context, plans, and results. Moe gives that work a shared workflow: you define the outcome, an architect proposes the approach, a worker implements it, and QA checks it against your Definition of Done.

Start with one small task. As you add agents, the same board keeps their plans, progress, conversations, and review feedback together. Choose the coding CLI for each role and decide how much approval you want to retain.

## What you get

| Feature | What it lets you do |
| --- | --- |
| **A live board inside your IDE** | Organize work into epics and tasks, inspect plans and implementation steps, and follow progress from Backlog to Done. JetBrains is the primary interface; a VS Code / Antigravity extension is also included. |
| **Plan approval before implementation** | Review proposed steps and affected files in the default **CONTROL** mode. Choose SPEED or TURBO when you want more automation. |
| **Agents with distinct jobs** | An architect plans, a worker implements, and QA reviews. A governor coordinates the team. Start Excellence to find repeated work and propose shared tools. |
| **Your choice of coding CLI** | Launch Claude Code, Codex, Antigravity (agy), Grok Build, or GitHub Copilot CLI. Pick different providers for different roles. |
| **Several Claude accounts, one team** | Sign in each of your Claude subscription accounts once. Moe shows every account's 5-hour and weekly usage and moves Claude Code agents to the next account at a switch point you set, between steps and never mid-step. |
| **Coordination for parallel work** | Use teams, task dependencies, chat channels, and @mentions to coordinate agents. File overlap warnings help flag potential collisions. |
| **Context that survives a session** | Keep tasks, plans, decisions, and handoffs with your project. Add [Serena](docs/MEMORY.md) for shared agent memory across sessions. |
| **Git history tied to tasks** | Agent launchers create task-linked commits, checkpoints, and recovery refs so you can inspect what landed and investigate interrupted work. |
| **Project rules and reusable practices** | Configure project rules (rails) and role guidance. Bundled skills cover planning, testing, debugging, and review; global required and forbidden patterns are checked in submitted plans. |
| **Project Toolbox** | Share shell commands and owner-approved VM tools with agents. [Learn about the Toolbox](#project-toolbox). |
| **Excellence dashboard** | Review recurring findings from selected project runs in JetBrains. [See how to start it](#excellence-dashboard). |
| **VM mode** | Isolate worker, QA, and required-check sessions in local virtual machines. [See VM mode](#vm-mode). |

Moe's daemon and project state run locally, with workflow data stored in `.moe/`. For ordinary host launches, your coding agents use their own providers and sign-ins, and Moe never handles their credentials; with [account rotation](#run-claude-agents-across-several-accounts), it only chooses which of your signed-in Claude accounts a new session starts on. VM launches use the configured VM authentication flow. Moe is MIT licensed; provider access and usage are separate.

## How it works

In the default **CONTROL** mode:

```mermaid
flowchart LR
    Task[You define a task] --> Plan[Architect proposes a plan]
    Plan --> Approve[You review and approve]
    Approve --> Build[Worker implements]
    Build --> Review[QA checks the result]
    Review --> Done[Done]
    Review -->|Changes requested| Build
```

| Role | Job |
| --- | --- |
| **Architect** | Explore the project and propose an implementation plan. |
| **Worker** | Implement the approved plan and record verification results. |
| **QA** | Review the result against the Definition of Done; approve it or request changes. |
| **Governor** | Monitor team activity, help resolve coordination problems, and escalate blockers. |
| **Excellence** | Look for recurring problems and repeated work, propose rule changes, and file shared tool ideas in Backlog for the owner to consider. |

For a first task, ask Moe to document your project's setup and test commands. Review the architect's proposed scope, let the worker write the guide, then inspect QA's findings and the Git diff. Use the same workflow for features, bug fixes, and refactors.

## Get started

The first-run path below uses **JetBrains and one small task**. The [full walkthrough](docs/GETTING_STARTED.md) includes platform details and troubleshooting.

### Install a release

Download the plugin from the [v0.8.0 GitHub Release](https://github.com/yaront1111/Moe-s-Tavern/releases/tag/v0.8.0):

- **JetBrains** — `moe-jetbrains-0.8.0.zip`. Open **Settings / Preferences → Plugins → gear icon → Install Plugin from Disk**, select the ZIP, and restart the IDE.
- **VS Code / Antigravity** — `moe-vscode-0.8.0.vsix`. Install it with **Extensions: Install from VSIX**, open your target project, then run **Moe: Connect to Daemon**.

The plugins bundle their own daemon and proxy. You still need Node.js on PATH and one coding CLI (Claude Code, Codex, Gemini CLI, or Grok Build) installed and signed in. Antigravity (agy) and GitHub Copilot CLI need a [source build](#1-build-from-source). After installing, continue at [step 2](#2-open-the-board).

> JetBrains Marketplace, VS Code Marketplace, Open VSX, and npm listings are not published yet. The 0.9.0 release is source only, with no plugin files: it has Claude account rotation, but not Codex accounts, the Project Toolbox, or the Excellence dashboard. None of the new features described below is in v0.8.0; [build from source](#1-build-from-source) to get all of them.

### 1. Build from source

Download the [source ZIP](https://github.com/yaront1111/Moe-s-Tavern/archive/refs/heads/main.zip), extract it, and open a terminal in the extracted Moe folder. You can also clone this repository.

**Windows — PowerShell:**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-all.ps1 -BuildPlugin
```

**macOS / Linux:**

```bash
bash scripts/install-mac.sh --global --skip-mcp --with-plugin
```

The installer sets up Git, Node.js/npm, package dependencies, the daemon and proxy, the selected agent CLI, and JDK 17 for the plugin build. It also builds the JetBrains plugin ZIP. On Linux, it installs tmux for agent terminals. Existing compatible dependencies are reused.

You need a JetBrains IDE and your platform's package manager: **WinGet on Windows**, **Homebrew and Xcode Command Line Tools on macOS**, or **apt/dnf on Linux**. The script may request administrator access when installing system packages. If a prerequisite cannot be installed, it stops with instructions.

**Claude Code is the default.** To choose another bootstrap option, append the corresponding flag:

| Agent | Windows | macOS / Linux |
| --- | --- | --- |
| Codex | `-AgentCommand codex` | `--agent codex` |
| Antigravity (agy) | `-AgentCommand gemini` | `--agent gemini` |
| Skip agent installation | `-AgentCommand none` | `--agent none` |

Grok Build is supported by the agent launchers. The Windows installer also accepts `-AgentCommand grok`; on macOS/Linux, install Grok Build separately.

GitHub Copilot CLI is supported by the agent launchers; install it separately with `npm install -g @github/copilot`, then sign in with `copilot login`. If you run agents in WSL, do both once in Windows and once inside WSL.

Keep the Moe folder after installation. Open a **new terminal**, go to your target project, and run your selected coding CLI once to sign in to your provider account.

**Terminal only?** Leave off `-BuildPlugin` or `--with-plugin`. The installer still puts `moe-daemon` and `moe-proxy` on your PATH; run `moe-daemon init --project .` inside your project to create `.moe/` and keep the daemon running in that terminal.

### 2. Open the board

1. If you built from source: in JetBrains, open **Settings / Preferences → Plugins → gear icon → Install Plugin from Disk**.
2. Select the ZIP in `moe-jetbrains/build/distributions/` and restart the IDE. (If you installed a release ZIP, skip 1–2.)
3. Open **your target Git project**, then open the **Moe** tool window. The plugin initializes `.moe/` and starts the daemon. Wait for **Connected**.

The ZIP and `.vsix` attached to a [GitHub Release](https://github.com/yaront1111/Moe-s-Tavern/releases) are built from that release's tag; 0.9.0 has none. If you built from source, install the plugin you built so it matches your checkout.

### 3. Run your first task

1. Open **Project Settings** and keep **Approval Mode: CONTROL**.
2. Click **+ Epic**, create an epic such as `First task`, then use the **+** in its **Backlog** column to create a task. Give it a clear description and Definition of Done.
3. Drag the task to **Planning**. In **Agents**, choose **Architect**, then your installed CLI. Architects claim tasks in Planning, so a task left in Backlog will wait.
4. When the task shows **Awaiting Approval**, open it, read the plan, and click **Approve**.
5. Launch **Worker** and **QA** from the same menu. Keep their terminals open and follow the task through **Working → Review → Done**.

Open the completed task to inspect its steps, verification results, and QA summary, then review the changed files and recorded commit in Git. By default, the launchers commit task changes and attempt to push them; check any reported Git or verification failure before treating the task as delivered.

Once one task completes, use **Agents → All Agents** to start the team together. Have more than one Claude subscription account? [Add them in the **Accounts** tab](#run-claude-agents-across-several-accounts) first, so the team can move between them. If a step stalls, use the [first-task troubleshooting guide](docs/GETTING_STARTED.md#when-a-step-does-not-work).

<details>
<summary>Launch agents from external terminals</summary>

Open a new terminal in the Moe checkout and run one role per terminal. Change `architect` to `worker` or `qa` for the next roles.

**Windows:**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\moe-agent.ps1 -Role architect -Project "C:\your\project"
```

**macOS / Linux:**

```bash
./scripts/moe-agent.sh --role architect --project "/your/project"
```

These examples use Claude Code. For Codex, add `-Command codex` on Windows or `--command codex` on macOS/Linux. The launchers configure the agent's Moe connection and start the daemon if needed.

Moe starts Codex with `--yolo` by default. This skips Codex approval prompts and disables its sandbox. For a restricted launch, set [`MOE_CODEX_SANDBOX`](docs/CONFIGURATION.md#agent-scripts) to `workspace-write` or `read-only`.

The architect, worker and QA each run `codex exec` once per task. After the architect submits a plan and finishes its handoff, Moe starts a fresh Codex process for the next task. Governors stay interactive. Excellence runs once per request. Use `-Interactive` or `--interactive` for a hands-on session and close it to let Moe finish the task.

</details>

<details>
<summary>Use VS Code / Antigravity</summary>

Install `moe-vscode-0.8.0.vsix` from the [v0.8.0 GitHub Release](https://github.com/yaront1111/Moe-s-Tavern/releases/tag/v0.8.0), or build the [VS Code / Antigravity extension](moe-vscode/README.md) from source: run the installer above, then open a new terminal in the Moe folder:

**Windows:**

```powershell
cd moe-vscode
npm.cmd install
npm.cmd run package
```

**macOS / Linux:**

```bash
cd moe-vscode
npm install
npm run package
```

Use **Extensions: Install from VSIX** to install the resulting `.vsix`, open your target project, then run **Moe: Connect to Daemon**. See the extension's README for board commands and connection options. The **Accounts** tab is JetBrains-only; in VS Code, manage Claude accounts with `moe-daemon accounts` from a terminal. JetBrains is the primary first-run path documented here.

</details>

## Choose your level of control

Set the approval mode in **Project Settings**:

| Mode | Plan approval | Best when |
| --- | --- | --- |
| **CONTROL** — default | You review and approve plans before implementation. | You are getting started or want to inspect each approach. |
| **SPEED** | Plans are automatically approved after a configurable delay, giving you a window to intervene. | You want plans to move forward automatically with a review window. |
| **TURBO** | Submitted plans are automatically approved immediately. | You want autonomous plan approval for a scope you have already defined. |

Agent review and project rules support your workflow. Inspect the results and keep your normal repository checks and merge protections.

## Run Codex with ChatGPT accounts

Moe uses the models available to the Codex CLI. For new plans the built-in defaults are GPT-6 Luna for light tasks, GPT-6.2 Sol for standard tasks and GPT-6.3 Astra for heavy tasks. QA retries use the strongest eligible model. Run `codex debug models` to check what your login can use. For a particular seat, `-Model` in PowerShell or `--model` in Bash overrides the task model. A project role pin also takes precedence over the task.

Both `codex exec` and the interactive CLI receive `-c model_reasoning_effort=<level>`. Moe uses `MOE_CODEX_REASONING_EFFORT` first, then the task's Codex effort, then `xhigh`. The launch banner and usage receipts show the requested values.

With no Codex accounts registered, Moe keeps your usual Codex login. For multiple logins, open **Accounts → Add Codex (ChatGPT)** in JetBrains or **Accounts → Add → Codex (ChatGPT)** in VS Code. Finish each sign-in in the terminal. The CLI offers the same controls.

```bash
moe-daemon accounts add --provider codex --label Work
moe-daemon accounts login codex.1
moe-daemon accounts add --provider codex --label Personal
moe-daemon accounts login codex.2
moe-daemon accounts check
moe-daemon accounts use codex.2
```

Use the IDs printed by `add`. **Move up** or `accounts use` puts the preferred account earlier in the list for future launches. Each account has an independent `CODEX_HOME` under `~/.moe/codex-accounts/`. Codex manages the login. User settings, project trust, skills and history are specific to that home.

Moe checks the Codex usage windows after each run. It skips an account that reaches the switch point (90% by default) and retries a headless task on another eligible account after a confirmed usage refusal. An open interactive session keeps its login until it exits. If all configured accounts are signed out or spent, the seat waits. Use `MOE_ACCOUNT_ROTATION=off` to launch with your normal environment. The VM runner keeps its API-key authentication.

## Run Claude agents across several accounts

> **Not in v0.8.0.** The 0.9.0 release has it as source only, with no plugin files, so [build from source](#1-build-from-source) to use it.

Have more than one Claude subscription account? Sign each one in once, and Moe picks the account each Claude Code session starts on. It fills the accounts in your order and moves to the next one once any usage window of the active account (5-hour or weekly) reaches the switch point, 90% by default.

**In JetBrains:** in the Moe tool window, open **Accounts** and click **Add Claude...**. Name the account, and a terminal tab opens with Claude's own sign-in (`claude auth login --claudeai`); finish it in your browser. Repeat for each account, put them in order with **Move up** and **Move down**, and change **Switch to the next account at** if 90% doesn't suit you. Then launch agents as usual.

**From a terminal**, after a [source install](#1-build-from-source):

```bash
moe-daemon accounts add --label "Personal"   # prints the new id, e.g. acct-1
moe-daemon accounts login acct-1             # Claude's own sign-in for that account
moe-daemon accounts check                    # exits 0 when every account is on a subscription
moe-daemon accounts refresh                  # re-measure usage, e.g. after you reset an account's limit
```

- **No step is cut short.** A worker whose account reaches the switch point finishes its current step and ends its session. The launcher restarts the same task on the next account, and the new session picks up at the next step. A QA seat moves at its next launch. An architect or governor terminal moves between tasks: after a plan is recorded, or while it waits on chat, its session ends by itself and the launcher restarts it on the next account.
- **Limits are handled for you.** If Claude refuses a launch at its limit, the launcher retries on the next account at once. When every account is spent, agents keep their tasks and resume at the earliest reset.
- **You always know which account is in use.** The **Accounts** tab shows each account's sign-in, 5-hour and weekly usage, and status. The tool-window header shows the active account, worker cards name theirs, and `#governors` gets a 🔁 post on every switch.
- **Credentials stay with Claude.** Each account is its own Claude config folder under `~/.moe/claude-accounts/`. Moe creates the folder and hands its path to Claude; for ordinary host launches, it never reads, copies, or stores a login. A Claude seat in [VM mode](#vm-mode) instead receives the account's short-lived access token, or a VM token you chose to store.
- **Off until you sign an account in.** Until then, or whenever Bedrock, Vertex, or Foundry is configured, Claude launches exactly as before. `MOE_ACCOUNT_ROTATION=off` turns rotation off. Codex has its own account list. Antigravity, Grok Build, and GitHub Copilot use their own login mechanisms.

One account list serves every project on the machine. Each account folder takes the place of `~/.claude` for its sessions, so add any user-level settings, `CLAUDE.md`, agents, skills, or plugins your agents rely on to each folder.

> **Use your own accounts, within Anthropic's terms.** Rotation only chooses which of your accounts a new session starts on; it never raises a limit. Pro and Max limits [assume ordinary, individual use](https://code.claude.com/docs/en/legal-and-compliance), and logins [may not be shared](https://www.anthropic.com/legal/consumer-terms), so check that your setup fits before relying on it. If you run a large, always-on fleet, API keys or a Team or Enterprise plan are the better fit.

More: [rotation rules](docs/MCP_SERVER.md#claude-account-rotation) · [environment variables](docs/CONFIGURATION.md#environment-variables) · [troubleshooting](docs/TROUBLESHOOTING.md#claude-account-rotation-issues).

## Project Toolbox

Use `moe-toolbox.json` to share two kinds of project checks. Agents can search `moe.toolbox` for both:

- **Shared commands** run in the agent's shell with `moe-tool <id>`. They need no approval or VM. Workers and QA inside a Moe VM cannot search the library or use `moe-tool`, but can run the entry's shell command directly.
- **VM tools** need the installed toolbox host, an approved VM environment and the owner's approval of the exact tool version.

Both kinds of results are advisory, never required checks. No Moe command runs a patch recipe yet. See the [Toolbox guide](docs/TOOLBOX.md) for examples.

## Excellence dashboard

In JetBrains, open **Project Settings** (the gear in the Moe tool window), choose the **Excellence** tab and click **Start** to review recurring findings from selected project runs. This JetBrains-only observer is off until started, makes no model calls or board edits, and grants no approvals.

The **Excellence agent** uses a model and can file Backlog tasks. Start it separately from **Agents → Excellence** in JetBrains, not **All Agents**, or use the [command-line launchers](docs/DEVELOPMENT.md#running-agents). See [Excellence in the Toolbox guide](docs/TOOLBOX.md#excellence).

## VM mode

VM mode isolates Claude or Codex worker and QA sessions in local virtual machines, with required checks in separate VMs. Legacy execution remains the default; opt in by setting `executionProfile` to `verified-local` after host certification and readiness checks. Windows x64 is tested end to end; Linux x64 certification is under WSL2 only, with no seat run; macOS is unsupported. See [certification and activation](docs/CERTIFICATION.md#activation) and [configuration](docs/CONFIGURATION.md#settings-reference).

## Extend Moe

Moe connects its IDE interfaces and coding agents through a local TypeScript daemon and an MCP proxy. Use the [MCP reference](docs/MCP_SERVER.md) and [architecture guide](docs/ARCHITECTURE.md) to build integrations or understand the runtime.

Customize [role guidance](docs/roles/) and [agent skills](docs/skills/) for your project. Optionally connect [Serena](docs/MEMORY.md) for code navigation and shared memory.

## Documentation

| Start here | Go deeper |
| --- | --- |
| [First task walkthrough](docs/GETTING_STARTED.md) | [Architecture](docs/ARCHITECTURE.md) |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | [MCP tools](docs/MCP_SERVER.md) |
| [Configuration](docs/CONFIGURATION.md) | [Data schema](docs/SCHEMA.md) |
| [Memory and Serena](docs/MEMORY.md) | [Development guide](docs/DEVELOPMENT.md) |
| [Claude accounts troubleshooting](docs/TROUBLESHOOTING.md#claude-account-rotation-issues) | [Claude account rotation](docs/MCP_SERVER.md#claude-account-rotation) |
| [Contributing](CONTRIBUTING.md) | [Releasing](docs/RELEASING.md) · [JetBrains Marketplace](docs/MARKETPLACE.md) |

Role guides: [Architect](docs/roles/architect.md) · [Worker](docs/roles/worker.md) · [QA](docs/roles/qa.md) · [Governor](docs/roles/governor.md) · [Excellence](docs/roles/excellence.md).

## Contribute

Try Moe on a small task and tell us what worked or got in your way. [Report a bug or request a feature](https://github.com/yaront1111/Moe-s-Tavern/issues), or see the [contribution guide](CONTRIBUTING.md) to help build it.

## License

[MIT](LICENSE).
