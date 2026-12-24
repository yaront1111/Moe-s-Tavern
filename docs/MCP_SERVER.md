# Moe - MCP Server Specification (Current)

## Overview

The Moe MCP interface is served by the **moe-daemon** and exposed to AI CLIs via the **moe-proxy** stdio shim.

Flow:
```
AI CLI (MCP over stdio) → moe-proxy → WebSocket /mcp → moe-daemon
```

**Source of truth rule:** AI CLIs must read tasks from Moe and write all progress/status updates back to Moe via MCP tools.

---

## Server Configuration

### MCP Config (Claude Code example)

**File:** `~/.config/claude/mcp_servers.json`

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

### Project Registry

Moe keeps a local project registry for quick switching:

**File:** `~/.moe/projects.json`

This registry is updated when you open a Moe project in the JetBrains plugin.

---

### Environment Variables

| Variable | Used By | Description |
|----------|---------|-------------|
| `MOE_PROJECT_PATH` | daemon + proxy | Project root (daemon defaults to cwd; proxy uses this to locate `.moe/daemon.json`) |
| `MOE_TASK_ID` | daemon | Optional default task for `moe.get_context` |
| `MOE_WORKER_ID` | daemon | Optional fallback worker for `moe.get_context` |
| `LOG_LEVEL` | daemon | Logging level: `debug`, `info` (default), `warn`, `error`, `fatal` |

For a complete list of environment variables, project settings, and platform-specific examples, see [CONFIGURATION.md](./CONFIGURATION.md).

---

## Agent Wrapper (Windows)

Use the PowerShell wrapper to run a role-based CLI agent:

```powershell
.\scripts\moe-agent.ps1 -Role architect -Project "D:\path\to\project"
.\scripts\moe-agent.ps1 -Role worker -ProjectName "MyProject"
.\scripts\moe-agent.ps1 -Role qa -ListProjects
.\scripts\moe-agent.ps1 -Role architect -Project "D:\path\to\project" -AutoClaim:$false
```

Notes:
- `-AutoClaim` is on by default and sends an initial prompt to claim the next task for the role.
- Disable with `-AutoClaim:$false`.

### Daemon Lifecycle

Start the daemon before using the proxy:

```bash
moe-daemon start --project /path/to/project
```

Optional:
- `--port <port>` to force a port (otherwise 9876 + scan).

The daemon writes `.moe/daemon.json` with `{ port, pid, startedAt, projectPath }`. The proxy reads this file to locate the daemon.

---

## MCP Protocol Notes

- The daemon implements JSON-RPC 2.0 `tools/list` and `tools/call`.
- Tool results are returned as `content: [{ type: "text", text: "<json>" }]`.
- A tool's `MoeError` keeps its own code: `-32602` INVALID_INPUT, `-32001` NOT_FOUND, `-32002` INVALID_STATE/STATE_CONFLICT, `-32003` NOT_ALLOWED/CONSTRAINT_VIOLATION, `-32000` INTERNAL_ERROR. Its `message` is `[<codeName>] <text>`, where `codeName` may be a specific name such as `TASK_NOT_CLAIMED`.
- `error.data` is exactly `{ tool, codeName }`. Any other tool exception is `-32000` with its message and `data: { tool }`; an unknown tool is `-32601`. `MoeError.context` is logged in the daemon and never sent, so clients key on `data.codeName` and read details from the message.
- **Short task ids.** Seats hold short ids, because chat and titles carry them (`task-1a2b3c4d`), and they used to list the raw `.moe/tasks` folder to find the full one. A `taskId` of 8 to 31 hex characters, with or without `task-`, is handled in one of two ways:
  - **Read tools take it** (`moe.get_context`, `moe.get_activity_log`, `moe.get_commit_scope`, `moe.get_handoff_history`, `moe.check_approval`, and `moe.list_tasks` `ids`): the daemon replaces it with the full id of the one task that starts with it, before the tool runs. A short id that several tasks share is refused `INVALID_INPUT` and names them.
  - **Every tool that changes a task still refuses it**, on purpose. Seats send a short id with stand-in text (`probe`, `placeholder`) to try a call and count on the refusal, so a write that resolved the prefix would land that text on a real row. The refusal now ends with the full id (`[TASK_NOT_FOUND] Task not found: task-1a2b3c4d. This tool takes no short id. The full id is task-1a2b3c4d…`), or with the matching ids when several tasks start with it, so the seat can send the call again without a lookup.
  - An exact id always wins and is never touched. An id that starts no task reaches the tool unchanged and gets the plain `TASK_NOT_FOUND`. An id list that a tool stores, such as `dependsOn`, needs full ids.
- **Role-scoped `tools/list`.** `moe-proxy` adds the seat's `MOE_WORKER_ID`. The daemon uses the team role first, then the `architect-`, `worker-`, `qa-`, `governor-` or `excellence-` id prefix. A missing or unresolved `workerId` gets the full list. The governor sees every agent-facing tool. Each tool needs a `TOOL_AUDIENCE` entry in `packages/moe-daemon/src/tools/index.ts` (`toolAudience.test.ts` checks this). Names below omit `moe.`.
  - No role sees the wrapper tools: `heartbeat`, `deregister_worker`, `get_seat_liveness`, `get_execution_readiness`, `get_commit_scope`, `record_candidate`, `record_check_dispatch`, `record_check_observation`, `record_delivery_receipt`, `reattach_attempt`, `lease_account` and `report_account_usage`.
  - Excellence sees `list_tasks`, `search_tasks`, `get_context`, `list_metrics`, `get_activity_log`, `get_handoff_history`, `chat_channels`, `chat_read`, `chat_search`, `chat_send`, `toolbox`, `create_epic`, `create_task` and `propose_rail`. Its default and full task context omit `nextAction`.
  - Only for Excellence does the adapter also filter `tools/call`. Besides the listed calls, `excellenceMayCall` allows the wrapper tools and `create_team`, `join_team`, `leave_team` and `unblock_worker` for launch or calls targeting the seat. Other registered calls fail with `NOT_ALLOWED` before the handler. This guards against mistakes, not unauthorized access. Each tool's own checks still apply to every role.

---

## Ownership & Ordering

Phase 3 introduced server-side guards on six tools: `moe.submit_plan`, `moe.start_step`, `moe.complete_step`, `moe.complete_task`, `moe.qa_approve`, and `moe.qa_reject`. Each accepts an optional `workerId` parameter. The `moe-proxy` auto-injects it from the `MOE_WORKER_ID` env var — set identically by `scripts/moe-agent.sh` and `scripts/moe-agent.ps1`, so the same rules apply on Linux, macOS, and Windows. Clients that supply an explicit `workerId` (or human-driven actions on tasks with `assignedWorkerId=null`) are never overwritten.

Three guards are checked in order. Each failure throws `MoeError` with JSON-RPC code `-32003` (`NOT_ALLOWED`):

| Guard | Applies to | Fires when | Fix |
|---|---|---|---|
| Worker owns task | `submit_plan`, `start_step`, `complete_step`, `complete_task`, `qa_approve`, `qa_reject` | `task.assignedWorkerId` is set and does not match `workerId` | Only the claiming worker may act; a second agent must claim a different task. |
| Context fetched | `start_step` | Caller has never invoked `moe.get_context` for this task | Call `moe.get_context { taskId, workerId }` first. |
| All steps complete | `complete_task` | Any `implementationPlan` step is still `PENDING` or `IN_PROGRESS` | Finish remaining steps, then retry. The error message includes the count of incomplete steps. |

Bookkeeping fields on `Task`:
- `contextFetchedBy?: string[]` — de-duplicated workerIds that invoked `moe.get_context`.
- `stepsCompleted?: string[]` — ordered stepIds already marked `COMPLETED`, populated by `moe.complete_step`.

When `task.assignedWorkerId` is `null`, the guards are no-ops for every call without a `workerId`, preserving `--no-auto-claim` interactive flows and the JetBrains plugin `/ws` path (which never carries a `workerId`). They are also no-ops there for `submit_plan`, `qa_approve` and `qa_reject`, with or without a `workerId`.

**Claimed row required.** `start_step`, `complete_step` and `complete_task` refuse a supplied `workerId` on an unassigned row. The refusal is `STATE_CONFLICT` (`-32002`, codeName `TASK_NOT_CLAIMED`), not `NOT_ALLOWED`, because the caller becomes entitled once it claims: it is retryable, and its message names `moe.claim_next_task { taskId, statuses: ["WORKING"], workerId }`. It fires before the other guards (the get_context check included) and before anything is written, so a worker record never points at a row its worker does not hold. See `moe.start_step`.

Three tools are deliberately **guard-exempt** even though the proxy injects `workerId` into them: `moe.get_commit_scope`, `moe.record_commit` and `moe.declare_files`. The wrapper calls the first two **after** the CLI exits — by then QA may already own the REVIEW task, a seat-only `unblock_worker` may have left it unassigned, or the task may be `BLOCKED`/`DONE` — and a governor uses `declare_files` on tasks it never owns. They are allowed in every task status.

`moe.record_candidate` is likewise exempt from the ownership guard and allowed in every task status, for the same post-`complete_task` reason. Instead, the **attempt** fence guards it: a caller whose attempt has been superseded cannot record (see its section).

`moe.record_check_run` has no ownership, status or attempt gate at all: a runner reports checks after `complete_task`, and a report may arrive after the attempt that offered the bytes has closed, when QA may already own the task (no other seat can claim the task while that attempt is still `finalizing`). Binding guards it instead: the named candidate must exist and the reported tree must be exactly that candidate's (see its section). An optional `attemptId` is referential integrity only: it must name an attempt of the candidate's task, the reviewer's included, and is not an ownership, status or fencing gate.

`moe.record_delivery_receipt` has no ownership, status or attempt gate either: the wrapper reports a landing after `complete_task`, and a replayed report may arrive after its attempt has closed, when QA may already own the task. The candidate is the binding, with at most one receipt per candidate: an identical report replays and writes nothing, and a contradicting one is refused (see its section).

**Close on hand-back.** A write that turns a task's `assignedWorkerId` from a worker into `null` also closes that task's `running` and `reconciling` execution attempts, in the same daemon write path, so a seat that gave its task up keeps no open attempt. That covers the status changes that clear the seat (`qa_reject`, `qa_approve`, `submit_plan`, `request_replan`, a critique `block` flip, a seat-freeing `report_blocked`, `set_task_status`) and the explicit unassigns that change no status (`unblock_worker`'s seat-only arm, `qa_reject`'s park for a human, the sweeps' releases, and a dependency or resource restore that returns the row unassigned because its recorded owner is gone). `release_task` and `deregister_worker` already closed every open attempt of the tasks they release, and still do; worker deletion and the startup purge release by this hand-back rule, so they close `running` and `reconciling` but never another worker's `finalizing` attempt. `deregister_worker` also closes its own worker's `finalizing` attempts, which sit on rows `complete_task` already unassigned. A `finalizing` attempt survives a hand-back: `complete_task` parks its attempt in `finalizing` before its own `WORKING → REVIEW` write clears the seat, and that landing hold ends only through the paths `moe.finalize_attempt` lists under **Every end of a finalizing attempt**. No other seat can own the row meanwhile: `moe.claim_next_task` refuses or skips it (see its **Finalizing hold on the task**). A claim, a kept seat (a resource-parked `report_blocked`, the two `BLOCKED` edges of `set_task_status`, a restore onto the same worker) and a same-worker write close nothing. A close that fails is logged and never fails the tool; the next claim of the row closes a `running` or `reconciling` leftover before opening its own, never another worker's `finalizing` attempt. The closes that ride on the REVIEW self-heal and the blocked-timeout sweep are consequences of those pre-existing, sanctioned releases, not a new idle-based decision. A daemon restart applies the matching rule to attempts already on disk — see `moe.reattach_attempt`.

---

## Tools (Implemented)

### moe.init_project

Initialize a Moe project and create the `.moe/` directory structure.

**Parameters:**
```typescript
{
  projectPath?: string,
  name?: string,
  force?: boolean,
  enableClaudeHook?: boolean // default false
}
```

#### Claude-Code PreToolUse hook (optional)

`enableClaudeHook: true` emits defense-in-depth Claude Code hook files:

- `.claude/settings.json`
- `.claude/hooks/moe-require-claim.sh`
- `.claude/hooks/moe-require-claim.ps1`

The hook gates only ownership-sensitive Moe MCP tools:
`mcp__moe__moe_(start_step|complete_step|complete_task|submit_plan|qa_approve|qa_reject)`.
Read-only tools such as `get_context` and `list_tasks` bypass the hook.

### Tool names on the wire

The daemon registers every tool as `moe.<name>`. What the agent sees depends on its CLI: Claude Code
sanitises to `mcp__moe__moe_<name>`; codex and gemini pass `moe.<name>` through; Grok Build drops any
tool whose name contains a dot, so its launcher runs `moe-proxy` with `MOE_TOOL_NAME_STYLE=underscore`,
which exposes `moe_<name>` in `tools/list` and maps the alias back on `tools/call` (grok then addresses
it as `moe__moe_<name>` through `use_tool`). Regardless of style, the proxy accepts a `moe_<name>` call
and forwards it as `moe.<name>` — no daemon tool is ever spelled with an underscore prefix.

On each gated tool call, the hook invokes `scripts/moe-call.sh list_tasks` and verifies that
`MOE_WORKER_ID` owns a task in `PLANNING`, `WORKING`, or `REVIEW`. Missing worker ID,
missing `moe-call.sh`, daemon/proxy failure, malformed output, or timeout fail open with a
short warning; this hook supplements, but does not replace, server-side ownership/order guards.
On Windows, the PowerShell hook prefers `MOE_BASH_PATH` or Git Bash before PATH-discovered
`bash.exe` launchers so a broken WSL shim does not silently disable claim enforcement.

Disable by deleting `.claude/hooks/moe-require-claim.*` or removing the matching
`PreToolUse` entry from `.claude/settings.json`.

Manual cleanup:
```bash
rm -f .claude/hooks/moe-require-claim.sh .claude/hooks/moe-require-claim.ps1
```

### moe.get_context

**Worktree QA.** On an explicit current-round nothing-to-commit completion under legacy policy, `task.landing.noChangeReview` may list the checkpoint SHAs covering every reported change. An empty list means a verification-only review. The launcher must verify the synced target and every listed checkpoint. An absent list grants no fallback. This is not delivery evidence or a QA verdict.

Get current project/epic/task context and rails.

`task.executionContract` is present when set, for every role (including worker
and QA), and is never role-trimmed. Legacy tasks and cleared contracts omit the
property rather than returning null. The lightweight `view: "status"` does not
include execution instructions or the contract. `task.requiredCheckSnapshot`
(CQ-V01) rides with it: the approved protected-check snapshot `moe.submit_plan`
measured, served only while it decodes and is bound to the current
`requiredChecks` definitions (`readRequiredCheckSnapshot`), and omitted otherwise;
`packetManifest` then lists it `missing` with reason `unbound-snapshot` whenever
the contract declares `requiredChecks`.

**Parameters:**
```typescript
{
  taskId?: string,
  workerId?: string,
  sessionId?: string,                      // the receiving session's incarnation, e.g. MOE_SESSION_ID `<workerId>@<preflight-iso>`; see **Served context** below
  view?: "full" | "status",                // omit = the normal read (role-trimmed default); "full" = also the sections left out for the role, only when one is needed; status is only for progress/commit polling
  commentsLimit?: number,                  // default: 3 recent comments, max 50; 0 omits comments
  commentsMaxChars?: number,               // default: 1000 per comment; 0 returns full comment text
  commentIds?: string[],                   // read these 1 to 20 comments in full, by id or the start of one; see **Sections** below
  sections?: string[]                      // a narrow re-read of 1 to 16 named sections; see **Sections** below
}
```

**Sections.** With `sections`, the reply holds only the named sections, on the packet's own paths, plus `sections` (the names asked for) and `sectionsMissing` (the names it could not serve). A name is a top-level section (`"allRails"`, `"chat"`, `"planningNotes"`) or one level under it (`"task.comments"`, `"task.implementationPlan"`, `"epic.architectureNotes"`); a nested pick also carries the section's `id`, and `"task.comments"` carries `commentSummary` and obeys `commentsLimit` and `commentsMaxChars`. It is for a seat that already made the full read and needs one section again, for example `{ sections: ["task.comments"], commentsMaxChars: 0 }` for the full comment thread without a second copy of the plan and rails. It is not the context read: it stamps no `contextFetchedBy`, records no receipt and carries no `packetManifest` or `servedContext`. The role trim still applies, so a section trimmed for the caller's role is listed in `sectionsMissing` unless the call also passes `view: "full"`. Anything but 1 to 16 names of that form, or `sections` together with `view: "status"`, is refused `INVALID_INPUT`. `commentIds` is the narrow read of single comments: `{ taskId, commentIds: ["comment-1a2b3c4d"] }` returns the comments whose id is, or starts with, one of the 1 to 20 names, of any age and in full (the text is cut only when the call also passes `commentsMaxChars`). It implies `sections: ["task.comments"]`, and other sections the call names are returned with it. `commentSummary.total` still counts every comment of the task, and `commentSummary.idsMissing` lists the names that matched none. Seats used to read the raw task record for one comment, because the default read serves the newest 3, each cut to 1000 characters.

**Role trim.** Without `view`, the payload is trimmed by the caller's role (resolved from `workerId`: team role, else id prefix). A `qa` caller does not get `task.epicSiblings`, `planningNotes` or `routing` — no QA doc reads them, and together they are ~20% of an average payload. A `worker` caller does not get `routing`. The trimmed response carries `omitted` (e.g. `["task.epicSiblings", "planningNotes", "routing"]`) and an `omittedHint` saying the trimmed read is the complete one for the role. Architects, governors, and any caller whose role cannot be resolved get the full payload. Nothing the daemon returns asks for `view: "full"`: every `nextAction` that points at `get_context` carries no `view`, so a caller that follows it keeps its trim.

**Workspace (WT-01).** `workspace: { mode, path, branch, target }` is the top-level projection of the task's current attempt (`AttemptWorkspace`, [`docs/SCHEMA.md`](SCHEMA.md); how a claim records it is under `moe.claim_next_task`). It is present on the default and `view: "full"` reads of a task that has a current attempt, and omitted when there is none or the record does not decode; `view: "status"` does not carry it. It is part of the served packet, so `servedContext.packetId` covers it, and it is never role-trimmed. `mode` and `path` come from the attempt, where the claim pinned them. `target` is recomputed on each read from the live `settings.consolidationBranch`, so it can differ from the value the claim returned.

**`routing`** is what the architect picks from at `moe.submit_plan`: `models: { claude: [...], codex: [...] }` (each `{ id, use?, tiers? }`, custom entries ordered by preference), `efforts` (the allowed levels), `lowEffort: { files, efforts, note }` (the docs/tests-only globs and the levels such a plan may also use when the architect picks one; the lower levels apply to the Claude launch only) and `tierDefaults.<tier>: { model, codexModel, effort, effortFloor, models: { claude, codex } }` (defaults and allowed IDs). `enabled` indicates whether Moe will supply launch hints. For a sized task, `current` includes stored choices and `escalated` indicates a QA retry. `view: "full"` returns the complete, untrimmed payload for any role. Both the trimmed default and `"full"` count as having read the context.

**Resolution order:**
1. `taskId` param
2. `MOE_TASK_ID` env
3. `MOE_WORKER_ID` env (uses worker.currentTaskId)

When a `workerId` is supplied (or inherited from `MOE_WORKER_ID`), it is appended to the task's `contextFetchedBy` list so that `moe.start_step` can later verify the caller has seen the plan. See **Ownership & Ordering** below.

**PLANNING `nextAction`.** On a PLANNING task the hint is `moe.submit_plan`. When `project.globalRails.requiredPatterns` is non-empty, its reason names each entry, JSON-quoted, that the step text must contain, and says that one occurrence anywhere in the plan satisfies it (not one per step); `moe.submit_plan` refuses a plan that lacks one (see **Rail refusal**).

**Code quality.** Planning, implementation, completion and QA hints include `nextAction.codeQuality` so agents starting from `moe.get_context` also receive the reuse and removal rules. QA checks every diff for duplicate implementations, dead code and unnecessary legacy paths. These instructions leave governance, status polls and approval authority unchanged.

**WORKING `nextAction`.** On a WORKING task the hint follows the plan:
- no plan → `moe.request_replan` with its `reason` filled in (every step tool and `moe.complete_task` refuse a plan-less row);
- the first unfinished step `IN_PROGRESS` → `moe.complete_step` for it (`moe.start_step` accepts only `PENDING`, and `moe.complete_step`'s own hint does the same);
- `PENDING` → `moe.start_step`;
- nothing left → `moe.complete_task`.

A step hint's reason quotes the step's effective text: its active amendment when one is in force.

`task.implementationPlan` is served the same way: an amended step carries its effective text as `description` and the text as first planned as `originalDescription`, with `amendments` and `activeAmendmentId` kept as the audit trail. An unamended step is served as stored.

**Returns:**
```typescript
{
  project: { id, name, globalRails, settings },
  epic: { id, title, description, architectureNotes, finalTaskId? } | null, // the epic's rails are served once, as allRails.epic
  task: {
    id, title, description, definitionOfDone, taskRails, status, implementationPlan,
    planSizeWarnings?: string[],        // present when the latest submit_plan drew warn-zone size warnings
    verification: { command, exitCode, outputTail?, reportedAt, source: "agent-reported" } | null, // complete_task evidence — QA re-runs the command; always agent-reported (see Verification provenance)
    completionSummary?: string,         // worker's complete_task summary (≤2000 chars) — persisted, no longer discarded
    dependsOn?: string[],               // structural prerequisites (create_task / set_task_dependencies) — gate WORKING-status claims until each counts as satisfied (moe.claim_next_task, Dependency gating)
    dependsOnUnmet?: string[],          // the dependsOn subset the dependency gate does not yet count as satisfied, judged with THIS task as consumer (CQ-V09) (present alongside dependsOn)
    blockedOnTaskIds?: string[],        // BLOCKED tasks only (with the other blocked* fields): what this row waits on (report_blocked param ∪ ids auto-parsed from the reason) — auto-unblocks when the same gate counts all as satisfied
    filesModified: string[],            // ASSERTED paths: completed steps' modifiedFiles ?? affectedFiles (complete_task) ∪ non-inferred paths landed via record_commit
    declaredPaths?: string[],           // the full ASSERTED tier (completed steps' modifiedFiles ?? affectedFiles ∪ filesModified ∪ declaredFiles ∪ touchedFiles ∪ non-inferred committed paths, minus `.moe/**` board state) — what the wrapper commits when the dirty bytes are this task's (its moe.declare_files paths regardless of baseline); NOT just the moe.declare_files list
    inferredPaths?: string[],           // MEASURED-tier paths the wrapper landed; never promoted to asserted
    unattributedPaths?: string[],       // changed paths the last landing could not attribute (reported, never staged) — claim them with moe.declare_files
    commits?: Array<{ sha, treeId?, ref, kind: "completion" | "checkpoint" | "rescue", status?, pushed?, recordedAt, recordedBy, pathCount, inferredCount }>, // bounded projection of task.commits (moe.record_commit)
    lastCommitOutcome?: { outcome: "committed" | "nothing" | "refused" | "failed", kind, code?, sessionId, at },
    landing?: { lastCompletion?: { sha, ref, pushed, recordedAt }, lastCheckpoint?: { sha, recordedAt } },
    landingRetry?: LandingRetry,        // present only while set: the last landing that reached no branch (moe.finalize_attempt 'unlanded', a rescued shared-checkout completion, or a finalizing close with no completion recorded); shape in docs/SCHEMA.md
    rescueRefsHint?: string,            // present when any commit is kind "rescue": how to recover from refs/moe/rescue/<taskId>/*
    epicSiblings?: Array<{ id, title, order, status, landing?: { lastCompletion? }, landed: boolean,
                           verification?: { command, exitCode, reportedAt, source: "agent-reported" } | null, reviewSummary?: string, completionSummary?: string }>,
                                        // same epic, lower order, ≤20 — PLUS every task named by this task's dependsOn/blockedOnTaskIds,
                                        // regardless of the lower-order filter and the 20-cap; landed = a pushed completion commit or
                                        // status REVIEW/DONE. Prerequisite evidence is READ HERE — never via HEAD greps
    isEpicFinal?: boolean,              // true for the epic's designated final task (epic.finalTaskId, set with moe.update_epic), so board drags,
                                        // set_task_status moves and new rows never move it. A designation counts only while it names an existing,
                                        // non-ARCHIVED task of the same epic. An epic without one falls back to the highest order among its
                                        // non-ARCHIVED tasks, ties counting, and drags and new rows DO move that. A task with no epic is final.
                                        // Drives the wrapper's qualityGateScope 'epicFinal' rule and the delivery policy's required check;
                                        // wrappers prefer it over their RPC+python fallback (old daemons, highest-order rule)
    rejectionHistory?: RejectionHistoryEntry[], // present when non-empty; 5 most recent, newest first
    comments: Array<{
      id: string,
      author: string,
      content: string,
      timestamp: string,
      contentTruncated?: boolean,
      contentOriginalLength?: number
    }>,
    commentSummary: { total, returned, omitted, truncated, hint?: string }
  } | null,
  currentCandidate?: Candidate,  // the task's CURRENT candidate — the whole stored record
                                 // (.moe/candidates/<id>.json), not a projection. Selected as the
                                 // last by createdAt then id, the same rule record_candidate lists
                                 // by. Surfaced whenever a candidate exists, at any status; the key
                                 // is OMITTED (never null) when the task has none. QA passes its
                                 // `id` to qa_approve/qa_reject to bind the decision to these bytes.
  executionPolicy?: {           // OMITTED when the setting, the task snapshot and the open attempt's
    effectiveProfile: 'legacy' | 'observe' | 'verified-local' | null,  // snapshot are all absent;
    taskSnapshot: ExecutionPolicySnapshot | null,     // see "Execution policy context" below
    attemptSnapshot: ExecutionPolicySnapshot | null,
    unreadable?: Array<'settings.executionProfile' | 'taskSnapshot' | 'attemptSnapshot'>
  },
  workspace?: { mode: 'shared' | 'worktree', path: string, branch: string | null, target: string | null },
                                // the task's current attempt's workspace, the same shape moe.claim_next_task
                                // returns; OMITTED when there is no attempt or its record does not decode.
                                // See "Workspace (WT-01)" below
  worker: {
    id, type, status, currentTaskId, lastActivityAt, lastError, errorCount, teamId
  } | null, // lean: excludes chatCursors, modifiedFiles, and branch
  allRails: {
    global: string[], // currently project.globalRails.requiredPatterns
    epic: string[],
    task: string[]
  },
  servedContext?: {     // default and view:"full" reads of a task only; see **Served context** below
    taskId, planRevision: number | null, approvedPlanRevision: number | null,
    attemptId: string | null, generation: number | null,
    receiptStatus: "recorded" | "record-failed" | "identity-unreadable" | "no-session" | "no-running-attempt" | "not-attempt-owner",
    receiptId: string | null, packetId: string | null
  }
}
```

By default, `get_context` returns compact recent-chat previews, a lean worker object, and only the latest compact task comments to save tokens. Cross-session memory is not part of this payload — use the Serena MCP server's memory tools (`list_memories` / `read_memory`); see [MEMORY.md](MEMORY.md). Call `moe.chat_read` with `maxContentChars: 0` for full chat content; set `commentsMaxChars: 0` when full returned comment content is needed.

`view: "status"` returns `contextScope: "status"`, `requiresFullContext: true`, task identity/status/owner/reopen state, the latest 20 commit identities with total count, the latest commit outcome, and the current candidate when present. It omits rails, DoD, plans, amendments and verification. It performs no worker/task writes and does not count as having read the context (the prerequisite for execution). Use it only to poll progress; call `get_context` again without `view` before reviewing or acting, as its `nextAction` instructs. An explicit `view: "full"` returns the untrimmed payload; unsupported view values are rejected. Tool result JSON uses compact serialization while preserving field values and whitespace inside strings.

**Reviewed bytes.** `currentCandidate` is the record QA must read before signing off, and its `id` is what `moe.qa_approve` / `moe.qa_reject` bind the decision to. Because it is re-resolved on every call, a reviewer who re-reads a task after the runner recorded a newer candidate sees the new one — and an approval still naming the old one is refused with `CANDIDATE_MISMATCH`. Projects that never call `moe.record_candidate` never see the key.

**Verification provenance.** `task.verification` is the completing agent's own `complete_task` claim, bound to no candidate or tree, so both projections — `task.verification` and a declared prerequisite's `epicSiblings[].verification` — carry `source: "agent-reported"` whatever the stored row says. A row persisted before the label existed, or one hand-edited to claim `runner-observed`, reads the same way. The label is set on a fresh copy and never written back. Absent verification is `null`, and the compact `epicSiblings` projection still omits `outputTail`. Runner-observed results for a candidate's exact tree are a separate record, written with `moe.record_check_run`.

**Served context (CQ-F06).** A default or `view: "full"` read of a task ends with `servedContext`; a field is `null` when absent. The optional `sessionId` is the receiving session's incarnation exactly as its runner names it, i.e. the wrapper's `MOE_SESSION_ID` (`<workerId>@<preflight-iso>`). It is non-blank, at most 255 characters, with no NUL, CR or LF, and the daemon has no env fallback and never derives it. A malformed value, `null` included, is refused `INVALID_INPUT` in every view, before `contextFetchedBy` is stamped.
- `receiptStatus` is decided in this order: `identity-unreadable` (the stored `planRevision` or the open attempt cannot be decoded), `no-session` (no `sessionId` presented), `no-running-attempt`, `not-attempt-owner` (the running attempt's worker is not both the caller and the task's assignee), then `recorded` or `record-failed`. Only `recorded` writes anything: one latest-wins `contextReceipt` on the running attempt (see `docs/SCHEMA.md`).
- `packetId` is `sha256:` plus the hex sha256 of the response without `servedContext`, and a recorded read serves exactly the bytes it hashed. `receiptId` and `packetId` are `null` for every other status.
- A failed receipt write is logged and the context is still served as `record-failed`; `get_context` never throws for it. `view: "status"` never records a receipt.
- A receipt records what was served to whom. It is never approval: `moe.start_step`, `moe.complete_step` and `moe.complete_task` compare it under verified-local, and the approval itself is `Task.approvedPlanRevision`.

**Packet manifest (CQ-C01).** A task read (not `view: "status"`) carries `packetManifest` `{ version: 1, provenance, sections, complete, limitations, budget }` (shape in [`docs/SCHEMA.md`](SCHEMA.md)). `sections` always lists the mandatory sections `project.globalRails`, `allRails`, `task.description`, `task.definitionOfDone`, `task.taskRails`, `task.implementationPlan` and `task.executionContract`, which are never role-trimmed or truncated; an unset one is listed `missing` with reason `not-set` (or `empty`). `task.requiredCheckSnapshot` is listed `served` (mandatory, never role-trimmed or truncated) when served; when the contract declares `requiredChecks` but no snapshot bound to them is served (absent, malformed, or bound to other definitions) it is listed `missing` with reason `unbound-snapshot` (so `complete` is false); otherwise it is not listed. Optional sections not served in full are listed with a reason and an exact `count`: `role-trim` (omitted), `compacted` (`task.comments`, `chat.recentMessages`) and `capped` (`task.commits`, `task.epicSiblings`, `task.rejectionHistory`). `complete` is true only when every listed section is `served`. `limitations` always includes `no-repository-source` (no repository source provider feeds the packet), plus `plan-revision-unreadable` when the stored `planRevision` cannot be decoded. The optional `packetBudgetChars` input is an integer from 1000 to 250000 (default 100000); anything else is refused `INVALID_INPUT`, never clamped. `budget` is `{ limitChars, mandatoryChars, status: "within" | "overflow", requirement? }`: it measures only the mandatory sections, never truncates, and an overflow is reported with `requirement: "expand"` (a larger `packetBudgetChars` would hold them) or `"restructure"` (none can). The manifest describes what was served; it never grants approval, readiness or evidence.

**Acknowledged deltas (CQ-C06).** Two optional inputs: `basePacketId` (the `servedContext.packetId` the session holds, `sha256:` plus 64 lowercase hex) and `contextEpoch` (the receiving session's compaction counter, a non-negative safe integer, which the seat must advance on every compaction). A malformed value is refused `INVALID_INPUT` before any read or write. Only a `recorded` read (see above) can answer with a delta; the response then carries `delta` `{ basePacketId, packetId, changed: [{ pointer, value }], removed: [pointer] }` in place of the packet, where pointers are RFC 6901 JSON Pointers sorted by code unit and `removed` lists explicit removals. Applying it to the base reproduces the full packet. `servedContext.contextDelta` is `{ served: "delta" }` or `{ served: "full", reason }`, and is present only when the caller presented `basePacketId` or `contextEpoch`. The daemon holds one acknowledged base per task, in memory only. Only a read presenting `contextEpoch` becomes the next base; a recorded read presenting `basePacketId` without it clears the base. The checks run in this order, and the first failure serves the full packet:
- the receipt statuses `identity-unreadable`, `no-session`, `no-running-attempt`, `not-attempt-owner` and `record-failed` (an unrecorded read never gets a delta);
- `no-base` (no `basePacketId`);
- `base-unavailable` (the daemon holds no base for the task: first read, an evicted base, or a daemon restart);
- `base-mismatch` (the stored packet is not `basePacketId`);
- `session-mismatch` (another `sessionId`);
- `attempt-mismatch` (another attempt or generation: a re-claim or new attempt);
- `phase-changed` (the attempt's `lastPhaseAt` moved, e.g. a reconcile and reattach: a reattach is not an acknowledgement);
- `runner-changed` (another `processStartedAt@host`, e.g. a replacement VM or wrapper);
- `epoch-missing` (a base was named without `contextEpoch`) and `epoch-changed` (the counter differs from the stored one: a compaction);
- `diff-failed` (the diff could not be computed; logged and served as the full packet, which becomes the next base).

A read presenting neither field is unchanged: the full packet, no `contextDelta`, and the stored base is left alone. A delta records what changed between two served packets; it is never approval, readiness or evidence.

**Plan reuse (CQ-C07).** `task.planReuse` is served to every role, never role-trimmed, when the task has an implementation plan and a reuse view exists: the current recorded assessment (`PlanReuseRecord`, see `docs/SCHEMA.md`) or, with no current record, the live view `{ decision, reasons }`. `decision` is `reuse`, `refresh`, `reassess`, `replan`, or `pending` (an approved plan whose source assessment has not run). A record is current only for its `planRevision` and, in PLANNING, its `planningEntry.seq`. `moe.claim_next_task` serves the same value as a top-level `planReuse`. See `moe.claim_next_task` for when a PLANNING row is withheld or resumed. A reuse decision is a recorded assessment; it never creates or changes an approval.

**Execution identity over moe-proxy.** The proxy supplies `sessionId` (`MOE_SESSION_ID`) to `moe.get_context`. It supplies that session plus `attemptId` and numeric `generation` (`MOE_ATTEMPT_ID` and `MOE_ATTEMPT_GENERATION`, both or neither) to `moe.start_step`, `moe.complete_step`, `moe.complete_task`, `moe.qa_approve`, `moe.qa_reject` and **`moe.toolbox` actions `run` and `result`**. On these two toolbox actions it also checks `workerId` against `MOE_WORKER_ID`, even for project scope. Toolbox discovery keeps the usual worker injection but no execution identity check.

A value different from the session's is refused `EXECUTION_IDENTITY_SUBSTITUTED` (`-32003`); a malformed or half attempt pair or malformed session id is refused `EXECUTION_IDENTITY_INVALID` (`-32602`) on calls carrying it. Nothing is forwarded on refusal. JSON-RPC batch elements are fenced too. An absent env group adds no fields; the daemon still checks the request. See `docs/CONFIGURATION.md`.

A VM seat's host guest session (`scripts/local-runner/guest-session.mjs`) stamps only six tools from its frozen binding and session id after scoping: `moe.get_context` (session only), `moe.start_step`, `moe.complete_step`, `moe.complete_task`, `moe.qa_approve` and `moe.qa_reject`. Guest-supplied `attemptId` or `generation` is refused `BRIDGE_IDENTITY_MISMATCH`, and `sessionId` is refused `BRIDGE_ARGUMENT_DENIED`. The guest bridge does not offer `moe.toolbox` (`BRIDGE_TOOL_DENIED`). Workers and QA inside a Moe VM cannot search the library and have no `moe-tool`. They can still run a shared command's manifest `run` text in their own shell.

**Execution policy context.** `executionPolicy` is `{ effectiveProfile, taskSnapshot, attemptSnapshot, unreadable? }`: the profile that governs the task (`settings.executionProfile`, floored by a stored `verified-local` snapshot, the one rule the progression backstop, claim admission and `qa_approve` share), the task's `executionPolicySnapshot`, and the snapshot of its open attempt (`running`, `finalizing` or `reconciling`; `null` when there is none or it recorded none). Both snapshots are decoded into fresh copies on every call, so nothing in the response aliases stored state (shapes in [`docs/SCHEMA.md`](SCHEMA.md), `executionPolicySnapshot`). The key is **omitted** when the setting, the task snapshot and the open attempt's snapshot are all absent, so a project that never used profiles sees an unchanged payload. A record that does not decode is served as `null` and named in `unreadable` (`settings.executionProfile`, `taskSnapshot`, `attemptSnapshot`), never echoed and never thrown, so a hand-edited record cannot break the read; `effectiveProfile` is `null` when the setting or the task snapshot is unreadable. Every role's default view and `view: "full"` carry it; `view: "status"` does not. It is configuration identity, not readiness: `effectiveProfile: "verified-local"` names a strict task. The daemon refuses its progression with `EXECUTION_PROFILE_NOT_READY` only while its held readiness is not ready (see `moe.claim_next_task`). `effectiveProfile` is task-level only. After a project rollback, an open attempt whose own snapshot is `verified-local` shows as `attemptSnapshot.profile: "verified-local"` under a non-strict `effectiveProfile` (when the task's own stored snapshot is not `verified-local`: a stored `verified-local` task snapshot floors `effectiveProfile` at `verified-local`), and `moe.start_step`, `moe.complete_step` and `moe.complete_task` still treat that attempt as strict (see **Strict completion** under `moe.complete_task`).

**Commit evidence.** `commits`/`landing`/`lastCommitOutcome` come from the wrapper's `moe.record_commit` reports (the daemon stores what the wrapper reported and never checks it against git). A prerequisite task has landed iff `epicSiblings[*].landed` is true — or `git log <branch> --grep 'Moe-Task: <sibling>'` finds it; uncommitted work in a peer's checkout is not a prerequisite. For a `REVIEW` task the `nextAction` reason tells QA to confirm a completion commit is recorded in `task.commits` (`git show <sha>`) before approving. A RESUME context lists `unattributedPaths` with a `moe.declare_files` hint so the resuming session can claim what its predecessor forgot to report.

---

### moe.submit_plan

Submit an implementation plan. Sets task status to `AWAITING_APPROVAL`.

**Parameters:**
```typescript
{
  taskId: string,
  workerId?: string,    // Optional; auto-injected by moe-proxy from MOE_WORKER_ID
  steps: { description: string; affectedFiles?: string[]; newFiles?: string[] }[],
  executionContract?: {
    intendedBehavior?: string,       // observable outcome; <=2000 chars
    acceptanceCriteria?: string[],   // behavioral criteria; DoD stays human-owned
    invariants?: string[],
    compatibility?: string[],        // legacy data, wire shapes and callers
    approvedScope?: string[],        // symbols/interfaces/producer-consumer surfaces
    reuse?: string[],                // existing implementations reused, or rationale
    sourceAssumptions?: string[],    // source facts with path/symbol references
    checkRefs?: string[],            // verification commands exactly as run
    requiredChecks?: {               // approved protected checks (ProtectedCheckDefinition); at most 20
      id: string, command: string,
      configs?: string[], scripts?: string[], assertionRoots?: string[]   // path lists, each <=50
    }[]
  },                                // each string list: <=50 strings, each <=1000 chars; requiredChecks: <=20 objects
  requiredCheckRevision?: string,   // 40 hex: the commit or tree to measure the protected-check snapshot at (default HEAD);
                                    // only with requiredChecks. Use a candidate's tree to approve changed protected definitions
  tier?: 'light' | 'standard' | 'heavy',  // launch tier for the worker/QA sessions; omit = plan-size tier
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max',  // only allowed levels are used (default high/xhigh/max;
                                           // low/medium only for a docs/tests-only plan, and only on
                                           // the Claude launch); omit = default
  model?: string,                          // Claude model from get_context routing.models.claude; omit = default
  codexModel?: string,                     // codex model from routing.models.codex; set both when either CLI may claim
  planningNotes?: { approachesConsidered?, codebaseInsights?, risks?, keyFiles? },  // texts <=5000 chars; keyFiles <=50 strings of 1-1000 chars
  acceptsAccountSwitch?: boolean           // set only by the moe-account-switch session mod; never by an agent
}
```

`affectedFiles` paths must be project-relative (no absolute paths, no `..` traversal); the daemon normalizes separators and deduplicates. At claim time, overlapping affectedFiles across WORKING tasks surface as a `fileCollision` warning on `moe.claim_next_task` — advisory only, the claim still succeeds.

`newFiles` declares the paths a step will **create**. Same normalization and 50-entry cap as `affectedFiles`; the key is omitted from the persisted step when empty.

If the workspace checkout lacks an existing feature file, keep it in `affectedFiles`. An operator can bind the task to a literal repository, branch (the cached origin branch, or with `"source":"local"` a local branch that is never pushed) and full commit in [plan path sources](CONFIGURATION.md#plan-path-sources). This is **not** a `submit_plan` parameter: the plan text or an agent-supplied ref cannot select the source. On a match the tool returns `pathValidation` with the repository, ref, commit and project-relative paths. This proves existence only, not delivery, remote freshness or test results.

**Notes:**
- **Execution contract:** optional and strictly validated by `submit_plan` and every `updateTask` writer. Malformed or oversized values and unknown keys are refused with `INVALID_INPUT` (the daemon error's `context.field` names the field); nothing is truncated or coerced. Supplied strings retain whitespace, Unicode, newlines and duplicates; blank strings and NUL are refused. Empty lists and null/undefined fields are omitted from the canonical nine-field object; a null or empty contract clears it. Resubmission replaces the contract: omitting it clears a stored one, while legacy contract-less tasks gain no property. Contract text is scanned for **forbidden patterns only**; required patterns must still appear in the steps. File scope stays in each step's `affectedFiles`/`newFiles`. Contract changes advance the existing `planRevision` once in the same durable write (submission plus contract is still one increment); an equal contract, including reordered object keys, does not add a material change. The contract itself is never approval, readiness or verification evidence.
- **Planning notes:** validated like the execution contract, before any I/O or write. `planningNotes` must be an object with only the four keys; `approachesConsidered`, `codebaseInsights` and `risks` are each a string of at most 5000 chars (empty allowed, newlines kept); `keyFiles` is an array of at most 50 strings of 1-1000 chars. Anything else is refused `INVALID_INPUT` with `context.field` naming it (`planningNotes.risks`, `planningNotes.keyFiles[3]`; an unknown key names that key), and the call writes nothing: nothing is clipped, coerced or stored raw. Omitted or `null` writes no notes and keeps a stored set.
- **Enforced rails:** Only `forbiddenPatterns` and global `requiredPatterns` are strictly enforced. A required pattern is matched against the plan text as a whole, so one occurrence in any step satisfies it; it is not owed by every step.
- **Guidance rails:** `epicRails` and `taskRails` are provided as guidance to AI agents but are NOT enforced in plan text. This allows agents to address the intent of rails without requiring verbatim quoting. Humans verify compliance during plan approval.
- **Rail refusal:** the plan text (each step's `description` plus its normalized `affectedFiles` and `newFiles`) is matched by case-insensitive substring, `forbiddenPatterns` first, then the global `requiredPatterns`. The execution contract text is scanned for forbidden patterns only. The first failure is refused before any write, and before the plan-size and path-existence gates. The refusal is code `-32003` with message `[CONSTRAINT_VIOLATION] Rail violation: "<violation>". Default action: …`, where `<violation>` is the JSON-quoted `Forbidden pattern: <p>` or `Required pattern missing: <p>`; the message goes on to name the `moe.propose_rail` escape hatch as `proposalType` `MODIFY_RAIL` or `REMOVE_RAIL`, `targetScope: "GLOBAL"`, with `currentValue` set to the quoted pattern: the exact `forbiddenPatterns` or `requiredPatterns` entry, which `moe.propose_rail` resolves (task-34e42a0a). Only a GLOBAL proposal can lift a rail refusal: EPIC and TASK proposals edit `epicRails` and `taskRails`, which the plan check never reads (see **Guidance rails**), and a GLOBAL `ADD_RAIL` only appends to `customRules`, which it does not read either. `error.data` is `{ tool: "moe.submit_plan", codeName: "CONSTRAINT_VIOLATION" }`; the violation and `suggestedAction` stay in the daemon-side `MoeError.context`. The plan-size refusal shares `-32003`/`CONSTRAINT_VIOLATION`, so tell the two apart by the `Rail violation:` message prefix.
- **Step bounds:** max 100 steps (`MAX_PLAN_STEPS`; `settings.taskSizing` `warnSteps`/`maxSteps` validate up to the same number), each `description` ≤10000 chars, each `affectedFiles` and `newFiles` ≤50 entries. The plan sanitizer that runs on every task write and reload bounds the step count, step descriptions, step notes and amendment texts at these same caps (`util/planSize`, `state/validators`), so every step of an accepted plan is stored byte-for-byte. (It used to keep only the first 50 steps, so steps 51-100 of an accepted plan were dropped on the write that stored it.) (Before this was unified, it sliced at 5000 while `submit_plan` accepted 10000: approved steps between 5001 and 10000 chars were persisted cut mid-sentence at exactly 5000.)
- **Affected-path existence gate:** every `affectedFiles` entry must exist on disk under the project root, unless some step declares it in `newFiles`. A plan citing a path that exists nowhere is rejected with `INVALID_INPUT`, `context.missingPaths`, `context.projectRoot`, and a message teaching both fixes — correct the path (they are relative to the PROJECT ROOT, so `packages/moe-daemon/src/x.ts`, not `src/x.ts`) or declare files this task creates in that step's `newFiles`. The exemption is plan-wide, so a file created in step 1 may be cited by step 2. `newFiles` still count toward the distinct-file total (deduped against `affectedFiles`) and are still scanned by the rails check, so declaring a path new cannot dodge either gate. The check runs after the rails and plan-size gates, and fails open: an unreadable project root, or any stat error other than `ENOENT`/`ENOTDIR`, is treated as "exists".
- **Plan-size gate:** oversized plans are rejected with `CONSTRAINT_VIOLATION` — more than 12 steps or more than 10 *distinct* files (the union of every step's `affectedFiles` and `newFiles`) — with `suggestedAction` pointing at `moe.create_task` ("split the task"). Past the softer thresholds (8 steps / 5 distinct files) the response carries a `warnings: string[]` array instead. Thresholds configurable via `project.json` `settings.taskSizing { warnSteps, maxSteps, warnDistinctFiles, maxDistinctFiles }`.
- **Step-text warning:** a step whose `description` is longer than 1500 characters (`WARN_STEP_DESCRIPTION_CHARS`, fixed) adds one entry to the same `warnings` array, naming each such step and its length (`step-2 (2310 chars)`). It is advice for the next plan and nothing else: the plan is accepted as submitted, the entry is not persisted (`task.planSizeWarnings` holds the plan-size warnings only), it is not in the `#governors` critique post, and it never triggers the size critic. A wordy plan needs fewer words, not a split, so the entry tells the architect not to resubmit or split a step for it. It is left off a reply whose `status` is `"PLANNING"` (a plan the size critic sent back).
- Plan submission refreshes `metrics.plannedStepCount`.
- **Execution policy snapshot:** the submission records `task.executionPolicySnapshot` (the live `executionProfile` and `deliveryPolicy` at the committed `planRevision`; a stored `verified-local` snapshot is kept whole and only its revision advances) in the same write as `planRevision`. A caller-supplied `executionPolicySnapshot` or `planRevision` is ignored. A task whose effective profile is `verified-local` is refused `-32003` / `EXECUTION_PROFILE_NOT_READY` before any write only while the daemon's held readiness is not ready. A malformed stored snapshot or setting is refused `INVALID_INPUT` regardless of readiness. See [`docs/SCHEMA.md`](SCHEMA.md).
- **Protected required checks (CQ-V01).** When the contract declares `requiredChecks`, the daemon measures them before taking the state mutex: it resolves `requiredCheckRevision` (default `HEAD`) to a tree and lists, with `git ls-tree`, every blob under the definitions' `configs`, `scripts` and `assertionRoots` paths. The plan write stores the result as `task.requiredCheckSnapshot` `{ version: 1, revision, definitionDigest, entries }` (docs/SCHEMA.md), valid only while `definitionDigest` matches the current definitions; a contract without `requiredChecks` clears it, and nothing else writes it. A `configs` or `scripts` path with no blob at the revision, a revision that does not resolve, any Git failure, more than 2000 entries, and a `requiredCheckRevision` that is not 40 hex or comes without `requiredChecks` are refused `INVALID_INPUT` before any write. Under `verified-local`, a step listing a file at or under a protected path in `affectedFiles` or `newFiles` also triggers `INVALID_INPUT` (`executionContract.requiredChecks`), even with an explicit `requiredCheckRevision`. Protect only files or directories the task leaves untouched. The snapshot is approval material, never evidence: a candidate's runner-reported `protectedEntries` must equal it before the checks count (`protected-check-changed:` / `protected-checks-unmeasured` in `moe.qa_approve`).
- **Launch tier:** stores `task.tier` = the requested `tier`, never below the plan-size floor (`light` ≤3 steps and ≤2 distinct files, `standard` within the `taskSizing` warn thresholds, `heavy` past them) and never below the task's existing tier (a re-plan keeps a `qa_reject` escalation). `moe.claim_next_task` turns it into the `launch` hint; see `settings.routing` in `docs/CONFIGURATION.md`.
- **Launch effort and models:** `effort` is raised to the lowest allowed level (`settings.routing.efforts`, default `high`/`xhigh`/`max`) and to the tier minimum (light/standard `high`, heavy `xhigh`), and never below the task's existing effort. An omitted `effort` on a re-plan keeps the stored effort, still raised to the tier minimum of the tier the re-plan lands in, and `moe.claim_next_task`'s `launch` hint applies the same minimum to a stored effort (an older row never launches below its tier minimum); the response then carries `effortRaised: { from, to, reason }`. **Docs/tests-only exception:** when every plan file (`affectedFiles` + `newFiles`) matches `settings.routing.lowEffortFiles`, the task is stored with `lowEffortEligible: true` and the response says `lowEffort: "docs/tests-only: low effort allowed"`; such a task may also use `settings.routing.lowEfforts` (default `low`/`medium`) when the planner picks one explicitly, and has no tier minimum; an omitted `effort` still gets the tier default. The lower levels apply to the Claude launch only: a Codex launch of the same task (`launch.codex.effort`) still gets the tier minimum or more, also for a row already stored with `low` or `medium`. A Copilot seat reads `launch.effort`, so it follows the Claude value. The daemon decides this from the files on every submit, never from the planner. `model` and `codexModel` must be ids in their provider's catalog that the tier allows (the built-in Sonnet 5.6 runs light/standard only), else `INVALID_INPUT` naming the allowed ids. An omitted model keeps an eligible prior pick, then uses the tier default. On a QA replan both models stay at the first eligible entry for the new tier. The response carries `launch` — the same hint a worker claim will get.
- **CONTROL mode side effect:** the daemon posts `📋 Plan ready for critique — <title> (<id>)` to `#governors` with the step count, distinct-file count, any size warnings, a size rubric line, and a DoD preview. If at least one governor is online, `task.pendingPlanCritique` is set to record who is expected to weigh in. Online means a member of a team with role `governor` that is present by `moe.chat_who`'s rule: not `DEAD` and active within the 120s presence window, or parked in `moe.chat_wait` or `moe.wait_for_task` (which refresh activity only on entry and timeout, up to 10 minutes apart). A registered governor that is `DEAD` or silent does not count. Critique is informational; humans still own approval.
- **Seat hand-off:** the plan write clears the task's assignee. The seat that planned it (the assignee, else the caller) goes `IDLE` with no `currentTaskId` only when its `currentTaskId` is this task or empty; a seat that planned an unassigned row while it holds another task keeps that task and its status.
- **Warn-zone persistence + unsupervised size critique:** warn-zone warnings are persisted as `task.planSizeWarnings` (cleared by a compliant resubmit). With `settings.taskSizing.autoCritique: true`, CONTROL mode, and NO governor online (by the rule above), the daemon auto-blocks a warn-zone plan back to `PLANNING` (verdict recorded as `planCritiqueResult` by `moe-daemon-size-critic`, bounded by the same `critiqueBlockCount` cap as governor blocks; at the cap the task rests in `AWAITING_APPROVAL` with a `🛑 HUMAN DECISION REQUIRED` post). The response's `status` is then `"PLANNING"` and `nextAction` routes to a re-plan via `moe-epic-breakdown`.

**Returns:**
```typescript
{ success: true, taskId, status: "AWAITING_APPROVAL", stepCount, distinctFileCount, newFileCount, tier, effortRaised?, lowEffort?, launch?, planRevision, warnings?: string[], accountSwitch?, message, nextAction }
```
- `accountSwitch` (the same shape as on `moe.complete_step`) appears only when the call carries `acceptsAccountSwitch: true` and the seat's Claude account must switch (see **Claude Account Rotation**). The plan is recorded as usual. Its `instruction` reads "ACCOUNT-SWITCH: …. Your submission for <taskId> is recorded. End your turn now and do not claim or plan another task: …". The architect ends its turn, the mod ends the session, and the wrapper relaunches the seat on `to`. `nextAction` is unchanged.
- `planRevision` is the revision this submission committed (read from the write's own Task, not a later cache read). It is the token a client sends back as `expectedPlanRevision` when it later approves the plan — see [Plan approval — `expectedPlanRevision` compare-and-swap](#plan-approval--expectedplanrevision-compare-and-swap).
- **Reserved recipe identity (CQ-C08).** `workerId: "moe-recipe"` is the internal recipe adapter's identity (`RECIPE_ACTOR`). A caller that sends it over MCP or `/ws` is refused `NOT_ALLOWED`; only the daemon's own recipe instantiation (`instantiateRecipe` in `context/recipes/recipe.ts`) reaches it, through a module-private channel no payload can key into. That plan goes through this same handler, so status, ownership, rails, size, paths, execution contract, protected-check snapshot and the CONTROL/SPEED/TURBO approval branches all apply unchanged. The `PLAN_SUBMITTED` write records `Task.recipeInstance` (`{ version, recipeId, kind, recipeVersion, definitionDigest, commit, inputs, inputsDigest, planRevision }`, see `docs/SCHEMA.md`); any other submission clears it. Callers cannot set it: `updateTask` strips it. The definitions file `.moe/recipes.json` is appended to every required check's `configs`, so a changed file is a `protected-check-changed` refusal until a new approval. A failed instantiation is an ordinary-planning fallback that leaves the row untouched. A recipe binding is never approval, readiness or evidence. No recipe kind is activated by this. Three kinds exist (`docs-literal-replace`, `format-file` and `import-replace`). Their one consumer, the internal `applyApprovedPatch` (`toolbox/approvedPatch.ts`), needs the owner's approval of each recipe and has no production caller yet; no MCP tool reaches it (**`recipeInstance` and `RecipeDefinition`** in `docs/SCHEMA.md`).

---

### moe.check_approval

Check if a plan was approved.

**Parameters:**
```typescript
{
  taskId: string,
  workerId?: string  // caller (auto-injected by proxy); refreshes the seat's lastActivityAt, and an approved plan's nextAction (moe.wait_for_task) carries it in its args
}
```

**Returns:**
```typescript
{
  taskId,
  approved: boolean,   // true when status is WORKING
  status,
  rejected?: boolean,  // true when status is PLANNING and reopenReason is set
  rejectionReason?: string
}
```

---

### moe.start_step

Mark a step as `IN_PROGRESS` and set task status to `WORKING`.

**Parameters:**
```typescript
{
  taskId: string,
  stepId: string,
  workerId?: string,
  attemptId?: string,     // ≤128 chars; the attemptId moe.claim_next_task returned
  generation?: number,    // integer ≥1; the generation moe.claim_next_task returned
  sessionId?: string      // the session that read moe.get_context; get_context's rules
}
```

> `moe.get_context` must be called by `workerId` before `moe.start_step` — see **Ownership & Ordering** below.

**Claimed row required.** When the call carries a `workerId`, the task must be assigned to that worker:
- On a `WORKING` task whose `assignedWorkerId` is `null`, the call is refused with `STATE_CONFLICT` (`-32002`, codeName `TASK_NOT_CLAIMED`) before every other guard, including the get_context check. Nothing is written: the step stays `PENDING`, and the caller's worker record (`status`, `currentTaskId`) is not touched. Before this rule the call succeeded and stamped the caller `CODING` on a row it never claimed, with no attempt opened.
- The refusal is retryable. Claim the row with `moe.claim_next_task { taskId, statuses: ["WORKING"], workerId }`, call `moe.get_context` if this worker has not fetched it yet, then retry. The error message names the claim call because `MoeError` context does not cross MCP; in-process callers also get `context.retryable: true` and `context.nextAction`.
- A `workerId` that differs from a set `assignedWorkerId` is still refused with `NOT_ALLOWED`.
- A call without a `workerId` (the JetBrains plugin `/ws` path, legacy clients) keeps the old tolerance.

**Strict step entry (CQ-F07).** Both `attemptId` and `generation` are optional and `sessionId` follows `moe.get_context`'s rules (over `moe-proxy` the session env supplies them; see **Execution identity over moe-proxy** under `moe.get_context`). Checks run after the claimed-row and context-fetched checks, read-only, so every refusal happens before any write:
- Every profile: a malformed `attemptId`, `generation` or `sessionId` is refused `INVALID_INPUT`, and a presented attempt that is superseded, closed or from the future is refused `STATE_CONFLICT` `ATTEMPT_SUPERSEDED`.
- Strict means the task's resolved profile, or the open attempt's recorded snapshot, is `verified-local` (a stored snapshot floors the live setting; a malformed one fails closed with `INVALID_INPUT`). Legacy and observe keep worker-ID-only freshness. A strict call requires, in this order:
  1. `workerId`, `attemptId`, `generation` and `sessionId`, else `MISSING_REQUIRED` (`-32602`) `STEP_ENTRY_IDENTITY_REQUIRED` with `context.missing`;
  2. the caller's own running attempt, else `STATE_CONFLICT` `ATTEMPT_NOT_RUNNING`;
  3. `Task.approvedPlanRevision === planRevision`, else `STATE_CONFLICT` `PLAN_REVISION_NOT_APPROVED`. A receipt never grants approval;
  4. a served-context receipt on that attempt naming this task, attempt, generation, worker, session and the approved current revision, else `STATE_CONFLICT` `CONTEXT_RECEIPT_STALE` with `context.stale` listing the mismatched fields (or `receipt`). `packetId`, `view` and `servedAt` are not compared.
- Passing grants entry only, never readiness: a strict claim or progression still needs the daemon's held readiness evaluation to be ready, else `EXECUTION_PROFILE_NOT_READY`.

**Account switch.** When the seat's Claude account is spent (see **Claude Account Rotation**), the call is refused with `NOT_ALLOWED`, and the reason starts with `ACCOUNT-SWITCH:`. The step stays `PENDING`. The worker ends its session; the wrapper relaunches the held task on the next account, and the new session starts the step. The check runs after every other guard. It fires only for a seat whose account this daemon process knows: one it leased, or one learned back from the seat's own usage report after a restart (see `moe.report_account_usage`).

**Returns:**
```typescript
{ success: true, taskId, stepId, stepNumber, totalSteps }
```

---

### moe.complete_step

Mark a step as `COMPLETED`. Appends `stepId` to `task.stepsCompleted` (de-duplicated). With `startNext: true` it also starts the next pending step, so a step boundary is one call.

**Parameters:**
```typescript
{
  taskId: string,
  stepId: string,
  modifiedFiles?: string[],   // EVERY project-relative path this step created or modified, at most 50 — omitting it draws a `warning`
  note?: string,              // ≤10000 chars; longer is refused with INVALID_INPUT (never stored clipped)
  startNext?: boolean,        // also start the next PENDING step, as moe.start_step would; a non-boolean is refused with INVALID_INPUT
  workerId?: string,
  attemptId?: string,         // as moe.start_step
  generation?: number,        // as moe.start_step
  sessionId?: string          // as moe.start_step
}
```

**Returns:**
```typescript
{
  success: true,
  taskId,
  stepId,
  warning?: string,                   // present when modifiedFiles was omitted: report every touched path
  progress: { completed, total, percentage },
  effectiveDescription: string,       // what the worker was actually told to do (amendment-resolved); capped at 200 chars + "…"
  amended?: {                         // ABSENT unless an amendment is active on the completed step
    amendmentId, reason, amendedBy, amendedAt
  },
  nextStep: { stepId, description } | null,  // description is amendment-resolved too
  started?: { stepId, stepNumber, totalSteps },  // startNext started this step: it is IN_PROGRESS, and nextAction is moe.complete_step for it
  startNextSkipped?: string,          // startNext could not start a step; the completion still stands
  accountSwitch?: {                   // ABSENT unless the seat's Claude account is spent and a step remains
    from, to, fromPeakPercent, switchAtPercent,
    reason: 'usage' | 'limit' | 'signed_out' | 'removed',
    instruction: string               // "ACCOUNT-SWITCH: …. Step <id> is saved. End your session now …"
  }
}
```

**Notes:**
- `startNext` exists because every tool call is a turn that sends the seat's whole context again. The next step is started by `moe.start_step`'s own rules (ownership, context read, execution identity), and a refusal never undoes the completion: the step stays `PENDING` and `startNextSkipped` carries the reason. It starts nothing when no step is left, when the remaining step is already `IN_PROGRESS`, or when the reply carries `accountSwitch`.
- When every step is done, `chatHint` asks for the QA handoff in the `summary` of `moe.complete_task`, not in chat.
- `effectiveDescription` is the amended text when the step has an active amendment (see `moe.amend_plan_step`), otherwise the step's planned `description`, cut to 200 characters (plus `…`) in the response — the full text is already in the worker's context, and an echoed multi-KB step would sit there for the rest of the session. The chat line posted for the completion uses the full text, so a worker following an amendment does not read as plan drift. The line records no mentions and routes to no seat, so a tag the step text spells (all-hands, a role group or a worker id) addresses nobody and pages nobody.
- `amended` is omitted entirely (not `false`/`null`) on unamended steps, so existing consumers see an unchanged shape.
- `nextStep.description` and the `nextAction` reason are amendment-resolved as well — the worker is pointed at the amended work, never the superseded work.
- `modifiedFiles` is the worker's positive assertion and feeds the **ASSERTED** attribution tier: the wrapper's post-flight commits every completed step's `modifiedFiles ?? affectedFiles` regardless of what its baseline says. Omitting it returns `warning`. An explicit `[]` is stored as reported: it asserts the step changed no project path (a verify-only step, or work done outside the project), draws no `warning`, and leaves the step's `affectedFiles` PLANNED only. The wrapper can still pick up unreported edits through the TOOL (stream-json harvest, claude only), PLANNED (plan-declared and changed) and MEASURED (undeclared and changed, solo only) tiers — but with another worker active an undeclared, non-tool-written edit stays **unattributed** (reported as `MOE_ATTRIBUTION_UNRESOLVED`, never staged) until someone declares it via `moe.declare_files`.
- At most 50 `modifiedFiles` per call, the plan sanitizer's per-step bound and `moe.submit_plan`'s `affectedFiles`/`newFiles` limit: more than 50 is refused with `INVALID_INPUT` before any write, so the step stays `IN_PROGRESS` and nothing is stored cut. Report 50 and pass the rest to `moe.declare_files` (up to 500 paths per call), whose paths are asserted too.
- **Claimed row required**, the same rule as `moe.start_step`: a `workerId` on an unassigned `WORKING` row is refused with `STATE_CONFLICT` (`TASK_NOT_CLAIMED`) before the get_context check. The step stays `IN_PROGRESS`, nothing is recorded (no `note`, `modifiedFiles`, `stepsCompleted` or step metrics), and the caller's worker record is untouched.
- **Strict completion (CQ-F08):** the same optional inputs and the same guard as `moe.start_step` (see **Strict step entry**), run after the claimed-row and context-fetched checks. Its refusals are `moe.start_step`'s, under `moe.complete_step`: `STEP_ENTRY_IDENTITY_REQUIRED`, `ATTEMPT_SUPERSEDED`, `ATTEMPT_NOT_RUNNING`, `PLAN_REVISION_NOT_APPROVED` and `CONTEXT_RECEIPT_STALE`. A strict call first appends `{ stepId, planRevision, completedAt }` to the attempt's `stepCompletions`. The same task write that marks the step `COMPLETED` links it to that exact append in `stepCompletionSources`. If that write fails, the step stays `IN_PROGRESS` and the unlinked entry proves nothing, even on the same attempt. A strict retry links its own new append. Non-strict calls (`legacy` or `observe`) write neither evidence nor a link.
- `accountSwitch` appears when the seat's Claude account has reached the switch percent, hit its limit, been signed out or been removed, and another signed-in account is available (see **Claude Account Rotation**). The step is recorded as usual. The worker follows `instruction`: it ends the session without starting another step, and the wrapper relaunches the held task on `to`. `nextAction` is unchanged, and `moe.start_step` refuses the next step on the spent account anyway. The field is absent after the last step, since `moe.complete_task` comes next and needs no new session.

---

### moe.amend_plan_step

**Architect/governor only.** Amend ONE plan step in place — correct or re-scope a step's instructions without a full re-plan. `description` **replaces** the step's instructions (full text, not a delta); the step's original `description` is never mutated, so the audit trail of what was first asked survives.

**Parameters:**
```typescript
{
  taskId: string,        // required
  stepId: string,        // required
  description: string,   // required — FULL replacement instructions (non-empty, ≤10000 chars — the same cap as submit_plan steps, so an amendment can restore a full-length step)
  reason: string,        // required — why; posted to the assigned worker (non-empty, ≤2000 chars)
  workerId?: string      // caller (auto-injected by proxy) — the role gate reads it
}
```

**Notes:**
- **Role gate:** the caller must act as `architect` or `governor`, else `NOT_ALLOWED`. The role is the caller's team role when the team has one, else the role its worker id declares by prefix (`architect-…`/`governor-…`, the launcher's naming — `util/workerRole.ts`), so a seat on a role-less team keeps the role it was launched with. A missing or unknown `workerId` has neither and therefore fails closed — a worker cannot rewrite its own instructions.
- Rejects a `DONE`/`ARCHIVED` task (`INVALID_STATE`) and a step whose status is `COMPLETED` (`INVALID_STATE`, message points at `moe.request_replan` — amending shipped work would rewrite history).
- Rejects the 11th amendment on one step (`NOT_ALLOWED`, max 10): a step amended that many times is a re-plan, so it points at `moe.request_replan` too.
- **Rail check:** before any write, the replacement is checked with `moe.submit_plan`'s global rails: `forbiddenPatterns`, then `requiredPatterns`, by case-insensitive substring over every step's effective text plus its `affectedFiles` and `newFiles`, with the replacement in this step's place. Only a violation the amendment introduces is refused: code `-32003`, message `[CONSTRAINT_VIOLATION] Rail violation: "<violation>". Default action: revise the replacement text to satisfy this rail and call moe.amend_plan_step again. …`, with the same escape hatch as `moe.submit_plan`'s **Rail refusal** note. A violation the plan already had neither blocks the amendment nor is named, and an amendment may remove it.
- Appends the amendment to `step.amendments` and sets `step.activeAmendmentId` to it. **Step status is never changed** — a worker mid-step is not reset.
- Best-effort chat: `@{assignedWorkerId} ✏️ step {stepId} amended on {taskId}: {reason}` to `#general` (the mention wakes the worker's wait) and `#workers`. A chat failure never fails a persisted amendment.
- Amendment **approval** flows are deliberately out of scope — an amendment takes effect immediately.

**Returns:**
```typescript
{
  success: true,
  taskId, stepId,
  amendmentId: string,            // "amend-1", "amend-2", …
  amendmentCount: number,         // amendments now on the step
  effectiveDescription: string,   // == the new description
  previousDescription: string,    // what was in force before (original, or the prior amendment)
  message: string
}
```

---

### moe.complete_task

Mark a task as `REVIEW` (complete) and optionally attach a PR link. Requires task to be in `WORKING` status, caller to own the task, every implementation step to be `COMPLETED`, and **verification evidence** from a fresh run of the plan's verification command.

**Parameters:**
```typescript
{
  taskId: string,
  verification: {          // REQUIRED — attestation of a fresh verification run
    command: string,       // the exact command that was run, verbatim (≤10000 chars, the step-description cap)
    exitCode: number,      // must be 0 — a non-zero exit code is rejected
    outputTail?: string    // tail of its output (kept to the last 2000 chars)
  },
  prLink?: string,
  summary?: string,        // persisted as task.completionSummary (capped at 2000 chars, like qa_approve's summary)
  currentBranch?: string,  // branch the worker is on; must equal moe/task/<taskId> for a worktree attempt, otherwise enables the consolidationBranch check
  workerId?: string,
  attemptId?: string,      // as moe.start_step
  generation?: number,     // as moe.start_step
  sessionId?: string       // as moe.start_step
}
```

**Notes:**
- **Claimed row required**, the same rule as `moe.start_step`: a `workerId` on an unassigned `WORKING` row is refused with `STATE_CONFLICT` (`TASK_NOT_CLAIMED`) before the step, verification and branch-policy checks, before any open attempt is moved to `finalizing`, and before the `REVIEW` write. The task stays `WORKING` with no verification persisted, and the caller's worker record is untouched.
- **Strict completion (CQ-F08):** the same optional inputs and guard as `moe.start_step` (see **Strict step entry**), run right after the claimed-row check. Its refusals are `moe.start_step`'s, under `moe.complete_task`: `STEP_ENTRY_IDENTITY_REQUIRED`, `ATTEMPT_SUPERSEDED`, `ATTEMPT_NOT_RUNNING`, `PLAN_REVISION_NOT_APPROVED` and `CONTEXT_RECEIPT_STALE`.
  - **Step evidence.** After the all-steps-completed and verification checks, each step needs a `task.stepCompletionSources` link to its exact `stepCompletions` entry on the current attempt (the one exception is **Landing retry** below). The task, attempt ID, generation, step ID and approved `planRevision` must match. A missing or invalid link, including older progress recorded without links, fails with `STATE_CONFLICT` `EXECUTION_EVIDENCE_INELIGIBLE`. Its `context { taskId, attemptId, generation, planRevision, steps }` names the affected steps. Malformed `stepCompletions` on the current attempt or a consulted earlier attempt fail closed with `INVALID_INPUT`.
  - **Same attempt.** A seat that resumes its own open attempt (a relaunched CLI, or a reattach after a daemon restart) keeps its completed steps, and their evidence still counts.
  - **New attempt.** When a seat was lost or gave the task up (`moe.release_task`, a seat-freeing `moe.report_blocked`), the next claim opens a new attempt, and the earlier attempt's evidence does not count for it. So a `WORKING` claim that opens a new `verified-local` attempt sets every `COMPLETED` step back to `PENDING`, unless `task.landingRetry` is set. A reset step keeps its `note`, `modifiedFiles` and amendments and loses `startedAt`, `completedAt` and its link. `stepsCompleted` is emptied, an `IN_PROGRESS` step stays as it is for the new worker to finish, and the plan revision and its approval do not change. The reset steps' paths stay ASSERTED through `task.filesModified`. All of this is one task write, made after the attempt opens. If that write fails, the claim fails with the progress unchanged, and the daemon tries to hand the seat back: it unassigns the task, closes the new attempt and returns the worker to `IDLE`. This is best effort. If the task cannot be unassigned either, it can stay assigned to that worker, and the daemon tries to close the attempt on its own.
  - **Redoing the reset steps.** The new worker reads each step's `note` and `modifiedFiles` in `moe.get_context`, then takes the step through `moe.start_step` and `moe.complete_step` again. In between it checks what its task worktree holds, because a lost seat's last changes may never have reached it, and changes only what is missing. Completing the step records fresh evidence on the new attempt, so no replan is needed. The worker reports the step's paths in `modifiedFiles` again even when it changed nothing: `moe.complete_task` rebuilds `filesModified` from the completed steps, so `[]` would drop them. If the worker omits the list, the step falls back to its planned `affectedFiles`, never to the list the earlier seat reported.
  - **Landing retry.** While `task.landingRetry` is set, no claim resets a step. An earlier attempt can then supply evidence only through the step’s own link, when `task.landingRetry.count` exceeds the link’s `landingCount` and the step’s `completedAt` is at or before `landingRetry.at`. Both times must be readable. The count excludes steps redone after the failure even in the same clock tick. A reset (including QA rejection or reopen), removal or replacement invalidates that step’s link; a revision change invalidates all links. A non-strict completion cannot reuse an older entry.
  - When all steps qualify, the retry worker reads `moe.get_context`, re-runs verification and calls `moe.complete_task` without reopening steps. Consecutive failures keep the original links; the daemon never copies entries into retry attempts. The fresh `verification` and the owed checks on the new candidate cover changed bytes, including conflict resolutions and gate fixes.
  - **Still refused.** `EXECUTION_EVIDENCE_INELIGIBLE` is left for steps neither rule covers, for example one redone after a failed landing by a seat that was then lost. A host seat redoes those steps through `moe.request_replan`. A VM seat does not have that tool and calls `moe.report_blocked`.
  - Readiness (`NOT_ALLOWED` `EXECUTION_PROFILE_NOT_READY`, -32003) is asserted with these refusals, after the strict identity, approval, receipt and evidence gates and before the `consolidationBranch` check and the move to `finalizing` (CQ-F12): a refused completion writes nothing, leaves the attempt `running`, and a retry gets the same refusal while the daemon's held readiness is not ready. On a `verified-local` row it therefore precedes `BRANCH-POLICY-FAIL`. A call is strict when the task's effective profile is `verified-local` or when its open attempt's own `executionPolicySnapshot` is (`util/executionAuthorization.ts`), and a strict call asserts readiness as `verified-local` either way (CQ-M05). So after a project rollback to `legacy` or `observe`, an attempt captured under `verified-local` still needs every strict input: attempt-level strictness is never downgraded. The daemon refuses completion with `EXECUTION_PROFILE_NOT_READY` only while its held readiness is not ready. A task that was strict only through the live setting (its task and attempt snapshots are not `verified-local`) completes as legacy after a rollback to `legacy` or `observe` (an `observe` completion takes the legacy path too). The store's progression backstop still runs inside the `REVIEW` write.
- Missing/malformed `verification` → `MISSING_REQUIRED`/`INVALID_INPUT`; `exitCode !== 0` → `INVALID_INPUT` telling the worker to fix and re-run before completing.
- `summary` is persisted as `task.completionSummary` (it used to be accepted and silently discarded) and surfaced via `moe.get_context` — both on the task itself and on the `epicSiblings` entries of every dependent task, so a later task can read what its prerequisite actually delivered without grepping HEAD.
- The evidence is persisted as `task.verification` (with `reportedAt`, and `source: "agent-reported"` stamped after validation), and the union of completed steps' `modifiedFiles ?? affectedFiles` seeds `task.filesModified` — the ASSERTED attribution tier, which the wrapper commits when the task produced the path's dirty bytes (`MOE_ATTR_ASSERTED_FOREIGN` otherwise); `moe.record_commit` later unions the non-inferred paths it actually landed. Both are surfaced to QA via `moe.get_context`, whose QA guidance is to re-run the command. The daemon never executes the command itself, and never checks these reports against git.
- **Candidate-less, agent-reported evidence.** `task.verification` names no candidate or tree, so the daemon labels it `source: "agent-reported"` on every write and every read (see **Verification provenance** under `moe.get_context`). There is no `source` input: fields a caller adds inside `verification` are not stored. Validation is unchanged: `command` at most 10000 characters (the step-description cap, so any command a plan step names fits verbatim), `exitCode` exactly 0, and the tail kept to its last 2000 *characters*, unlike the 16384-byte UTF-8 tail of a `CheckRun`. Runner-observed results for a candidate's exact tree are recorded separately with `moe.record_check_run`.
- **The commit happens after the CLI exits.** `complete_task` only flips the status; the wrapper's post-flight lands the completion commit (`feat|fix(task-<id>): <title>` with `Moe-Task`/`Moe-Kind: completion`/`Moe-Session`/`Moe-Status` trailers), pushes it and reports it via `moe.record_commit` seconds later. A QA that wakes on the REVIEW write can see an empty `task.commits` for that window — `qa_approve` warns (`NO-COMPLETION-COMMIT`) rather than rejecting. If QA raced ahead and the task is already `DONE` when the wrapper looks, the completion commit still lands (`Moe-Status: DONE`).
- **Worktree branch rule (WT-02).** When the task's current attempt is a worktree attempt (see **Workspace (WT-01)** under `moe.claim_next_task`), the trimmed `currentBranch` must equal `moe/task/<taskId>` exactly (case-sensitive, no glob). A different branch is refused `CONSTRAINT_VIOLATION` with a message starting `BRANCH-POLICY-FAIL:` and `context { currentBranch, expectedPattern }`, before the shared policy below and before any write, so the task stays `WORKING` with no verification persisted. A match answers `branchPolicy: { pattern: "moe/task/<taskId>", currentBranch, matched: true }`; a missing or blank `currentBranch` keeps the warning path of the next bullet (`matched: null`, `warning`). This rule applies whether or not `consolidationBranch` is set; a shared attempt skips it.
- **Branch policy** (`settings.consolidationBranch`, a literal branch name or a `*` glob such as `moe/work-*`; case-sensitive, anchored at both ends). Unset or empty disables the check entirely and no `branchPolicy` key appears in the response. When it is set there are three outcomes: `currentBranch` matches → completion proceeds and the response carries `branchPolicy: { pattern, currentBranch, matched: true }`; `currentBranch` does not match → `CONSTRAINT_VIOLATION` whose message starts `BRANCH-POLICY-FAIL:` and names both branches, thrown **before** the task update so the task stays `WORKING` with no verification persisted; `currentBranch` missing or blank → **never blocked**; the response carries `branchPolicy: { pattern, matched: null, warning }` and `#governors` gets one line per 24 h about it (in-memory window, not one line per completion).
- **Landing preview.** The wrapper lands after the CLI exits, and in a shared checkout it holds every dirty path of this task that another open task also declares (`moe.get_commit_scope` `peerDeclared`), committing the rest of the delivery without it. It holds such a path unless this session's editing tool wrote it (`MOE_ATTR_CONTESTED_UNTOUCHED`), and even then while that peer is mid-step on it (`MOE_ATTR_CONTESTED_EDITING`). Both remedies need the completing session, so `complete_task` previews them after its `REVIEW` write. The input is this task's ASSERTED paths that the peer map names (built as `get_commit_scope` builds it; peer activity is scoped from the open attempt's `startedAt`, or the fail-closed rule when there is none), then one `git status --porcelain=v2 -z` over exactly those paths, run after the handler's mutex releases (the tool is `blocking`; `util/diskState.ts` `listDirtyPaths`, killed at 3 s, at most 200 paths). Each dirty one is a `landingPreview.held` entry `{ path, kind, peers: [{ taskId, workerId, steps }], remedy }`:
  - `peer-mid-step`: a peer has an IN_PROGRESS step naming the path and is active. The remedy names that task, its worker and the step: ask the worker in #workers to `complete_step` it, wait with `moe.chat_wait`, then re-apply the hunk with the Edit tool.
  - `contested`: otherwise. Re-apply the hunk with the Edit tool (Codex: apply_patch) before exiting, unless it was already edited that way in this session. Under `attribution.contested=skip` the remedy instead says only resolving, completing or archiving the peer releases it.
  - With entries present, `nextAction` is tool-less: `LANDING PREVIEW: …` with every remedy, then the previous hint. `#governors` hears one `MOE_LANDING_PREVIEW` line per task per 24 h.
  - No preview when `autoCommit` is false, for a worktree attempt, under `attribution.contested=commit`, when no path overlaps or none is dirty, or when git fails. The completion itself never depends on the preview.
- `currentBranch` is reported by the agent (the CLI), not by the wrapper: the wrapper's landing happens *after* this call. In shared mode it lands on the branch its safe-branch step picks (a literal `consolidationBranch` doubles as that peel target; otherwise `moe/work-<YYYY-MM-DD>`). In worktree mode the agent reports its task branch `moe/task/<taskId>` (the WT-02 rule above), no safe-branch step runs, and the completion lands as one `merge-tree` squash commit on the target: a literal `consolidationBranch` (no `*`, `?` or `[`), else `main`. In both modes the branch it actually landed on arrives afterwards as `record_commit.ref` / `task.commits[].ref` (`refs/heads/<target>` for a worktree completion). That is why an absent `currentBranch` warns instead of failing.

**Returns:**
```typescript
{
  success: true, taskId, status: "REVIEW",
  stats: { stepsCompleted, totalSteps, filesModified, duration },
  branchPolicy?: { pattern: string, currentBranch?: string, matched: boolean | null, warning?: string },
  landingPreview?: { held: Array<{ path: string, kind: 'peer-mid-step' | 'contested',
    peers: Array<{ taskId: string, workerId: string | null, steps: string[] }>, remedy: string }> },
  nextAction: { tool?: string, args?: object, reason: string }
}
```

---

### moe.finalize_attempt

**Runner-called.** Closes a task's execution attempt after the runner has reported its landing outcome, moving the attempt from `finalizing` to `closed`. `complete_task` hands the task to QA but deliberately leaves the attempt **open** in `finalizing`, because the bytes are only landed after the session exits and the wrapper commits them. This tool is the acknowledgement of that artifact boundary, and closing the attempt is what lifts the holds the open attempt imposes (see the notes).

A seat that runs **without** the moe-agent wrapper has no runner to make this call. Its claim carries no runner identity (`processStartedAt`/`host`), so the attempt records none. Such a seat is its own runner: once its bytes are on the delivery target it calls `moe.finalize_attempt` itself (`outcome: 'landed'` with the commit as `landedRevision`, or `'nothing-to-commit'`). `complete_task`'s `nextAction.reason` says so whenever the finalizing attempt records no runner identity. Until then the task is invisible to every other seat's claim and `qa_approve` refuses it.

**Parameters:**
```typescript
{
  taskId: string,           // task the attempt belongs to
  attemptId: string,        // the attempt to close, as returned by moe.claim_next_task
  generation?: number,      // fencing token from the same claim; when supplied it must equal the current attempt's
  outcome: 'landed' | 'nothing-to-commit' | 'rescued' | 'failed' | 'unlanded',   // what the runner's landing actually did
  landedRevision?: string,  // /^[0-9a-f]{40}$/i — REQUIRED when outcome is 'landed', refused as a bare ref name; must be omitted or null for 'unlanded'
  unlandedReason?: 'conflict' | 'contention' | 'gate' | 'diverged' | 'remote',  // REQUIRED when outcome is 'unlanded'; read only then
  conflictPaths?: string[], // 'unlanded' only: project-relative paths, normalized, at most 500 kept; stored as LandingRetry.paths
  rescueRef?: string,       // REQUIRED when outcome is 'unlanded': at most 255 chars, exactly refs/moe/rescue/<taskId>/<segment>, segment matching /^[A-Za-z0-9][A-Za-z0-9._-]*$/
  targetTip?: string | null, // 'unlanded' only: the attempted target tip, 40 hex, when known
  workerId?: string,        // worker seat that held the attempt (auto-injected by proxy)
  runnerId?: string         // wrapper/runner session reporting the landing
}
```

**Returns:**
```typescript
{ success: true, attemptId, taskId, generation, phase: "closed", outcome, landedRevision, message }
// landedRevision is null when the runner reported no landing
```

**Notes:**
- **The runner declares the bytes final, not the CLI's exit.** That is the whole point of an explicit operation: an interactive TUI seat stays open long after the work is landed, and a provider mode without one-shot semantics has no exit to infer anything from. Both would otherwise be stuck with an attempt nothing ever closes.
- **Closing lifts EVERY finalizing hold** — `moe.claim_next_task` refuses that worker's next task while it holds a finalizing attempt, and refuses (explicit `taskId`) or skips (ranked pool, and `moe.wait_for_task`) the task for every other seat; `moe.qa_approve` refuses that task's approval while the task has one; and a move of that task into `DONE` or `ARCHIVED` (`moe.set_task_status`, `moe.archive_task`, `moe.archive_epic`, the board) is refused while it has one. None of the holds depends on anything except the presence of a finalizing attempt, so this call is the deterministic way out of all of them. A real close — never the idempotent replay — publishes one `TASK_UPDATED` for the task, which wakes the waiters the hold kept parked.
- **Every refusing hold answers `-32002` / `ATTEMPT_FINALIZING`, and that refusal is NOT fatal.** Its `MoeError.context` carries `{ attemptId, generation, taskId, workerId, retryable: true }`, where `workerId` is the attempt's holder, not the refused caller. Note that **`context` is not forwarded over the MCP wire** (a wire refusal carries `{ code, message, data: { tool, codeName } }` only), so a remote caller keys on `codeName === 'ATTEMPT_FINALIZING'` — or on the message, which names the attempt and says the refusal is retryable. The holder's runner finalizes the attempt and retries; any other refused caller retries after that runner has finalized. Do not escalate.
- **Fenced.** An open attempt goes through `assertAttemptCurrent` with `attemptId`, plus `generation` when supplied, so a `generation` that does not match is refused `ATTEMPT_SUPERSEDED` and closes nothing. A superseded attempt is always `closed`, so it gets the idempotent answer below, not a refusal.
- **Idempotent.** A retry after a lost response is safe: when the attempt is already `closed` the call returns the same successful response and **writes nothing at all** — no second record, no touched `lastPhaseAt`, a byte-identical `.moe/attempts/<id>.json`. The already-closed answer is deliberately evaluated *before* the fence (the fence resolves the current attempt through a helper that ignores closed attempts, and would otherwise refuse the retry as superseded); it is not a fencing bypass, because closing an already-closed attempt changes nothing and every open case still goes through the guard.
- **Only a `finalizing` attempt may be closed here.** A `running` attempt is refused — closing it would hand the seat back with nothing landed, which is the exact race the hold exists to stop. `reconciling` belongs to the recovery slice.
- **`unlanded` (worktree attempts only).** The runner reports that nothing reached the target; it needs `unlandedReason` and `rescueRef`, may carry `conflictPaths` and `targetTip`, and refuses a non-null `landedRevision`. Any attempt that is not a worktree attempt is refused `INVALID_INPUT` before any write. The attempt is closed as for every outcome, then the task is updated in one write:
  - **Retry record.** `Task.landingRetry = { reason, paths, rescueRef, targetTip, count, at }` is set (shape in [`docs/SCHEMA.md`](SCHEMA.md)). The stored field is `paths`; the parameter that feeds it is `conflictPaths`. `count` is the prior count plus one, and `at` is the daemon's clock. The daemon also posts one task comment, authored `moe-daemon`, naming the reason, count, paths, rescue ref and target tip.
  - **Routing.** A task in `REVIEW` goes back to `WORKING`, unassigned, keeping `reopenCount` and its completed steps. It goes to `BLOCKED` instead (`blockedFromStatus: 'WORKING'`, a `blockedReason` naming the rescue ref, no resource or task ids) when `unlandedReason` is `'diverged'`, or when `count` reaches 3. A task that is not in `REVIEW` keeps its status and assignment, and still gets the retry record and the comment. A `REVIEW` task parked for a human (`needsHumanReview`, the `qa_reject` hard cap) also keeps its status and assignment, so no worker can claim it; it still gets the retry record and the comment.
  - **Clearing.** A later `'landed'` or `'nothing-to-commit'` finalize sets `landingRetry` to `null`; no other outcome touches it.
  - **Daemon-owned.** A board `UPDATE_TASK` echo of `landingRetry` is stripped before the update, and a release (`nextStatusForRelease`) keeps a `WORKING` task with a retry set in `WORKING` even when every step is completed.
- **`rescued` from a shared checkout.** A shared checkout has no `unlanded` report: a completion whose landing parked its bytes on a rescue ref (a gate, peel, commit or CAS failure, or a teardown) finalizes `rescued`. When the attempt is not a worktree attempt (a mode-less one is a shared one) and its task is in `REVIEW`, held by no seat, with no `completion` entry for its current work round, the task gets the same retry record, comment and routing as `unlanded` above. The record is read from the task's own ledger: the newest `rescue` entry of the round gives `rescueRef` and `paths`; `reason` is `gate` when that entry's message says `reason=gate-failed`, else `contention`; `targetTip` is null. With no rescue entry in the round, `rescueRef` is the task's namespace `refs/moe/rescue/<taskId>` and `paths` is empty. The next worker session's pre-flight then lands the baseline the rescue kept (`MOE_CHECKPOINT_RECOVERED`), instead of QA approving the row into `DONE` over bytes no branch holds: no pre-flight ever runs for a `DONE` task. Every other row is only closed. `failed` is never routed: it is also the report of a completion with nothing of its own to land (`MOE_COMMIT_REFUSED_NO_OWNED_PATHS`).
- **The outcome is reported, not recorded.** For every outcome except `unlanded` and a routed shared `rescued`, `outcome` and `landedRevision` are echoed back but are **not** persisted: nothing is added to the `ExecutionAttempt` schema for them, and no activity event is appended. The only broadcast is the `TASK_UPDATED` a real close publishes: the task itself is unchanged, and the event exists so `moe.wait_for_task` waiters and the board see that the boundary ended. The durable landing record is the completion entry `moe.record_commit` writes into `task.commits`, plus the `moe.record_delivery_receipt` receipt of a gated landing. The daemon never consults git about either value, so it has verified neither — it checks `landedRevision`'s shape only.
- Not `blocking`, so dispatch serializes it under the state mutex like every other tool. There is no ownership or status gate: no other seat can claim the row until the attempt is finalized, but the task itself may have moved on (a human `moe.qa_reject` sends it back to `WORKING`), and the attempt fence is still the guard.
- **Escape for a runner that is gone.** Because there is no ownership gate, a governor or human can close an abandoned boundary — a runner killed with no exit trap, or an interactive seat whose window was closed without a post-flight — with `moe.finalize_attempt { taskId, attemptId, generation, outcome: 'failed' }`. That lifts the holds without claiming a landing. Nothing closes such a boundary automatically while its task exists and its worker record is not `DEAD`: the daemon never reads an idle signal for it (see **Every end of a finalizing attempt** below). A gated completion that crashed after its ref move is the exception on the wrapper side: after a crash, any seat's wrapper that replays the landing's receipt journal closes the attempt as `landed`, and only once git shows the landed revision, or its rewritten copy, on the target (`docs/CONFIGURATION.md` → Delivery receipts).
  - **Finding one.** The board shows the row's attempt phase as `finalizing`. The record is `.moe/attempts/<attemptId>.json` — read it, never edit it: `grep -l '"phase": "finalizing"' .moe/attempts/*.json` lists every open landing, each file naming its `id`, `taskId`, `workerId` and `generation`. A directed claim sent without a `workerId` — from a plain terminal with `MOE_WORKER_ID` unset, `scripts/moe-call.sh claim_next_task '{"statuses":["<row status>"],"taskId":"<taskId>"}'` — is refused with a message naming the holder, the attempt id and the generation, and writes nothing. A registered governor seat is redirected to `moe.enter_governance` before that check, so a governor reads the record instead.
  - **Before closing it,** confirm that the holder's wrapper is really gone. Closing a live runner's boundary lifts `moe.qa_approve`'s hold while its bytes are still unlanded. A wrapper that exits through its exit trap closes the boundary itself, with `moe.deregister_worker`.
- **Every end of a finalizing attempt.** These paths, and nothing else, close one:
  1. `moe.finalize_attempt` — by the runner, or by a governor or human with `outcome: 'failed'`: the escape above for a runner that vanished (SIGKILL, a closed console window, power loss), found by grepping `.moe/attempts` for `"phase": "finalizing"`. After a crash, any seat's wrapper that replays the landing's receipt journal also closes the attempt as `landed`, and only once git shows the landed revision, or its rewritten copy, on the target.
  2. `moe.deregister_worker` by the attempt's own worker — keyed on the attempt, so it works after the worker record was pruned. When the attempt is a worktree attempt whose unassigned `REVIEW` task has no completion recorded for its round, the close also routes the row back for a landing retry, as `unlanded` does (reason `contention`; see `moe.deregister_worker`).
  3. Deletion of the attempt's task (`moe.delete_task`, the board's `DELETE_TASK`, a `moe.delete_epic` cascade), which closes every open attempt of that task before the task file goes.
  4. A daemon restart, when the attempt's task no longer exists (removed outside the daemon).
  5. Removal of the attempt's worker record while that record is `DEAD` — a `moe.deregister_worker` whose own close failed — by the stale-record prune or the startup purge, with the same landing-retry routing as item 2.

  No idle signal ever closes one: a quiet seat keeps its hold, and `lastActivityAt` closes nothing — pruning or purging a record that is not `DEAD`, or releasing another seat's assignment of the row, leaves the attempt `finalizing`. A terminal move cannot strand one either: while the task has a finalizing attempt, `moe.set_task_status`, `moe.archive_task`, `moe.archive_epic` and the board refuse a move into `DONE` or `ARCHIVED` with retryable `-32002` / `ATTEMPT_FINALIZING`, before any write.

**Errors.** Every refusal writes nothing. JSON-RPC code, then `MoeError.codeName`:
- `-32001 TASK_NOT_FOUND`: unknown `taskId`
- `-32001 ATTEMPT_NOT_FOUND`: unknown `attemptId`
- `-32002 ATTEMPT_ID_TASK_MISMATCH`: the attempt exists but belongs to another task
- `-32002 ATTEMPT_SUPERSEDED`: `attemptId`/`generation` is not the task's current attempt
- `-32002 ATTEMPT_NOT_FINALIZING`: the attempt is open but in another phase
- `-32602 INVALID_INPUT`: an outcome outside the vocabulary, a `landedRevision` that is not 40 hex characters, or a `generation` that is not a positive integer; for `unlanded`: a non-null `landedRevision`, an `unlandedReason` outside the five reasons, a `rescueRef` outside `refs/moe/rescue/<taskId>/<segment>` (or over 255 characters), a `targetTip` that is not 40 hex characters, a `conflictPaths` that is not an array, or an attempt that is not a worktree attempt
- `-32602 MISSING_REQUIRED`: `taskId`, `attemptId` or `outcome` is absent, `landedRevision` is absent with `outcome: 'landed'`, or `unlandedReason` or `rescueRef` is absent with `outcome: 'unlanded'`

---

### moe.reattach_attempt

**Runner-called.** Reattaches a runner to its own execution attempt after a daemon restart, moving the attempt from `reconciling` back to `running` and ending the hold on its task. A restarted daemon cannot see the processes the previous one was watching, so it parks every `running` attempt whose task is still assigned to that attempt's worker in `reconciling` and **holds** the task instead of releasing it (a `running` attempt whose seat already gave its task up is closed instead — see the Notes); this tool is how that hold ends in the good case.

**Parameters:**
```typescript
{
  taskId: string,            // task the attempt belongs to
  workerId: string,          // worker seat that owns the attempt (auto-injected by proxy)
  runnerId: string,          // wrapper/runner session driving the process
  attemptId: string,         // the attempt to reattach, as returned by moe.claim_next_task
  generation: number,        // fencing token from the same claim
  processStartedAt: string,  // the process start time EXACTLY as recorded on the attempt
  host: string               // the host EXACTLY as recorded on the attempt
}
```
All seven are required; `additionalProperties` is `false`.

**Returns:**
```typescript
{ success: true, attemptId, taskId, generation, phase: "running", message }
```

**Notes:**
- **A daemon restart now holds, it does not purge.** This is a deliberate change from the old purge-everything startup. On every start, *before* the worker purge, the daemon moves each `running` attempt whose task still exists and is still assigned to the attempt's worker to `reconciling`, and the purge then **spares** any worker seat that owns a non-closed attempt: its record stays on disk and in the map with its `currentTaskId` intact, and its task stays `WORKING` and assigned rather than being routed through the release path. A `running` attempt whose task is missing, unassigned or assigned to a different worker is **closed** at startup instead (logged at info with the row's current assignee), and so is a `reconciling` attempt an earlier restart parked whose task is in that state now: its seat had already given the task up, so there is no owner to hold the row for, and the purge does not spare that seat for it. A `reconciling` attempt whose task is still assigned to its worker is left exactly as it is, its window still measured from the original park. The deciding fact is the assignment alone, never presence or an idle signal. Previously a restart mid-build deleted the worker and handed live work to the next claimant.
- **`reconciling` means the daemon has lost sight of the execution — not that it thinks the process is alive, and not that it thinks it is dead.** It is the absence of both. Nothing in the hold consults `lastActivityAt` or any other idle signal, in either direction: a quiet build is not evidence of a dead worker.
- **All four identity elements must match exactly**: the attempt id, the `generation`, the recorded `processStartedAt` and the recorded `host`. `processStartedAt` is compared as the **exact stored string**, never parsed to a date — a re-serialised spelling of the same instant is refused, because parsing would silently widen the match. An attempt that recorded no `processStartedAt`/`host` can never be matched.
- **Where the recorded values come from.** The claim that opened the attempt, and nowhere else: `moe.claim_next_task` takes the same `processStartedAt`/`host` pair from the runner as an optional both-or-neither argument and records it verbatim (see its **Runner process identity**). The daemon derives, defaults and normalises nothing, so what this tool compares is exactly what some runner once sent. A claim that sent no pair — every non-runner caller, and every claim made before the pair existed — opens an attempt this tool can never match, which is the `processStartedAt (none recorded)` mismatch below. **The shipped wrappers call it**: their heartbeat sidecar when `moe.heartbeat` answers `attempt-reconciling`, for the attempt that answer names, and their main loop right after a claim and right after the CLI exits for any `reconciling` attempt of the seat (see `moe.heartbeat`). An attempt whose claim sent no pair (one that predates the wrapper sending it, or one a worker CLI claimed inside its own session; see `moe.claim_next_task`) stays unmatchable and is given up after `reconcileWindowMs` as before.
- **What a match does and does not prove.** Matching narrows **which process** the runner means: it rules out a reused pid, a stale session and another machine. It is **not** evidence that the process is alive — the daemon never probes a process, and nothing may treat these values as proof of liveness. What the match buys is that the seat is not handed to a stranger while its owner may still be mid-build.
- **Two refusals, both by name.** A wrong identity is `-32002` / **`ATTEMPT_IDENTITY_MISMATCH`**. A *competing* claim on a held task — an explicit-`taskId` `moe.claim_next_task` from any worker other than the holder, while the task is still assigned to that holder — is `-32002` / **`ATTEMPT_RECONCILING`**, raised before any eligibility check or assignment write (only a missing task answers `TASK_NOT_FOUND` first), so a refused claim never changes an owner. Unlike the worker-scoped finalizing hold (and like the finalizing hold on the task — see `moe.claim_next_task`), this one is scoped **by task, not by caller**: the whole point is to stop a *different* worker taking a task whose owner is still out there. It is retryable (`context.retryable: true`), and since `MoeError.context` is not forwarded over the wire, the message names the attempt; key on `codeName`.
- **Idempotent.** Reattaching an already-`running` attempt is a successful no-op that writes nothing — a byte-identical `.moe/attempts/<id>.json`, no touched `lastPhaseAt` — so a retry after a lost response is safe.
- **Writes only the attempt.** The task and the worker record are deliberately left alone: the hold's whole claim is that neither was ever disturbed, and writing them here would create a second source of truth for an ownership that never changed.
- Not `blocking`, so dispatch serializes it under the state mutex like every other tool.

**Errors.** Every refusal writes nothing and leaves the task, worker and attempt files byte-identical. JSON-RPC code, then `MoeError.codeName`:
- `-32001 ATTEMPT_NOT_FOUND`: unknown `attemptId`
- `-32002 ATTEMPT_ID_TASK_MISMATCH`: the attempt exists but belongs to another task
- `-32002 ATTEMPT_IDENTITY_MISMATCH`: the `generation`, `processStartedAt` or `host` differs from the recorded one, or the attempt recorded neither hint
- `-32002 ATTEMPT_NOT_REATTACHABLE`: the attempt is `closed` (terminal history, seat already given up) or `finalizing` (its bytes are still landing — call `moe.finalize_attempt` instead)
- `-32602 INVALID_INPUT`: a blank field, or a `generation` that is not a positive integer
- `-32602 MISSING_REQUIRED`: any of the seven parameters is absent

---

### moe.get_commit_scope

**Wrapper-called; not for agents.** Returns everything the agent wrapper's post-flight needs to attribute dirty paths to one task: the task's ASSERTED and PLANNED path tiers, every other live task's declared paths (PEER), which peers are active, the DENY/BOARD lists and the resolved commit policy. State-only — this answer reads no repository; the wrapper joins it with its own `git status` snapshot and the persisted per-task baseline (`<gitdir>/moe/baseline/<taskId>.tsv`). Attribution rules and codes: `docs/CONFIGURATION.md` → `autoCommit`, `docs/TROUBLESHOOTING.md` → `MOE_ATTR_*`.

**Parameters:**
```typescript
{
  taskId: string,                          // Required
  workerId?: string,                       // caller (auto-injected by proxy); counted in activePeerIds when it is neither the assignee nor the holder of the task's finalizing attempt
  sessionId?: string,                      // "<workerId>@<preflight-iso>" — the Moe-Session trailer of the landing commit
  phase?: "preflight" | "postflight",
  since?: string                           // ISO; peers active since this instant (default: the 120s presence window)
}
```

**Returns:**
```typescript
{
  taskId, title, status, epicId, reopenCount, assignedWorkerId,
  assigneeAlive: boolean,     // the 120 s display-presence window: the assignee's record exists, is not DEAD and its lastActivityAt is inside it (isWorkerAlive).
                              // Never evidence that the assignee is dead and never permission to land — a quiet build outlasts it. See assigneeProtected
  assigneeProtected: boolean, // false for an unassigned task (assignedWorkerId null or empty). Otherwise true while the assignee's worker record exists and is not
                              // DEAD, however stale its lastActivityAt, or while the task has a non-closed attempt (running, finalizing, reconciling or an
                              // unrecognised phase) that this same assignee opened. Only a missing or DEAD assignee with no such attempt is false. Malformed
                              // records fail closed (a non-string assignee id, a worker record without a status, an unknown attempt phase all protect).
                              // Caller-independent: the assignee, a foreign caller and no caller get the same value. Additive — see "Live-assignee protection"
  finalizingAttempt: { attemptId: string, workerId: string, generation: number } | null,   // the task's finalizing attempt exactly as
                              // claim_next_task's finalizing hold selects it (util/claimEligibility.ts finalizingAttemptsByTask: phase finalizing,
                              // non-blank id/taskId/workerId, safe-integer generation >= 1, the highest generation wins), named whoever holds it,
                              // the caller's own included; null when there is none. Additive: an older daemon omits it — see "Finalizing hold"
  asserted: string[],         // ⋃ COMPLETED steps' (modifiedFiles ?? affectedFiles) ∪ task.filesModified ∪ task.declaredFiles ∪ task.touchedFiles ∪ non-inferred commits[].paths, minus `.moe/**` (board state: landed by the BOARD rule or excluded, never contested)
  declared: string[],         // task.declaredFiles (moe.declare_files) ⊆ asserted: committed regardless of the pre-task baseline. Every other asserted path is
                              // committed only when this task produced its dirty bytes, else skipped as MOE_ATTR_ASSERTED_FOREIGN. Additive: a wrapper
                              // that predates the field ignores it; a wrapper that finds it absent (older daemon) treats every asserted path as declared
  planned: string[],          // ⋃ ALL steps' (affectedFiles ∪ newFiles ∪ modifiedFiles) ∪ task.inferredPaths, minus asserted and `.moe/**`
  touchedFiles: string[],
  inferredPaths: string[],
  unattributedPaths: string[],
  peerDeclared: { path: string, taskId: string, peerActive: boolean, taskIds: string[], activeTaskIds: string[], editingTaskIds: string[] }[],   // the same union over every OTHER task with status ∉ {DONE, ARCHIVED} —
                              // except: a peer with no active assignee (peerActive's assignee test) and no non-closed attempt contributes its asserted
                              // paths only, because its plan is intent, not an edit, when either no step of it was ever begun (no workStartedAt, no
                              // IN_PROGRESS or COMPLETED step), or, while this task is not DONE/ARCHIVED, it waits on this task (dependsOn ∪
                              // blockedOnTaskIds, transitively): dependsOn gates it from WORKING until this task is DONE. Once this task is
                              // DONE/ARCHIVED its dependents are claimable, and a waiting peer with an active assignee or a non-closed attempt may
                              // be mid-step: either one counts like any other peer (planned and IN_PROGRESS paths, peerActive, activeTaskIds,
                              // editingTaskIds), so a landing of this task holds the dependent's paths instead of committing its half-done edit.
                              // taskId is the first contributing task in id order; peerActive is an OR over EVERY contributing task: true when,
                              // since `since − 120 s`, its assignee was active, it has a non-closed attempt, or an attempt changed phase (an
                              // unparsable time counts as active); always true without `since`. Additive: a wrapper treats an absent field as
                              // active. All false lets skip-untouched land an unwitnessed path that was clean at the session's pre-flight.
                              // taskIds is EVERY contributing task in id order (taskId === taskIds[0]). activeTaskIds is the contributing tasks that
                              // are active by the peerActive rule, in id order (every contributor without `since`), so peerActive === (activeTaskIds.length > 0):
                              // a wrapper names the live cause of a hold from it, not an idle first claimant. editingTaskIds is the contributing tasks with an
                              // IN_PROGRESS plan step naming the path (affectedFiles ∪ newFiles ∪ modifiedFiles) that are active by the peerActive rule
                              // (always active without `since`); otherwise []. It is a subset of activeTaskIds. It only marks paths a task already contributes, so an
                              // excluded waits-on-this peer still contributes its asserted paths only. taskIds, activeTaskIds and editingTaskIds are additive: a wrapper
                              // that predates them reads taskId and peerActive; one that finds them absent (older daemon) treats taskIds as [taskId], and
                              // activeTaskIds and editingTaskIds as [], which is today's landing
  livePeerIds: string[],      // workers ≠ caller, not DEAD, lastActivityAt inside the window (or registered since `since`)
  activePeerIds: string[],
  peersActive: boolean,
  alwaysInclude: string[],    // BOARD: .moe/tasks/<taskId>.json (always) + .moe/epics/*.json, .moe/project.json, non-live-peer task records (when commitBoardState)
  excludePrefixes: string[],  // settings.attribution.exclude ONLY, normalized (project-relative, trailing slash stripped). The built-in DENY list (.moe/** except BOARD, .mcp.json, .codex/**, .gemini/**, .grok/**, .claude/agents/**, .claude/settings.local.json, untracked .serena/**, .worktrees/**, .moe-worktree*) is hard-coded wrapper-side and never travels here.
  policy: {
    autoCommit, checkpointCommits, checkpointPush, commitBoardState, commitHooks,
    undeclared: "solo" | "never" | "always",
    contested: "skip-untouched" | "commit" | "skip"
  }
}
```

**Notes:**
- No ownership guard and no status restriction — the wrapper calls it at pre-flight and post-flight, including for a task QA already owns, an unassigned `BLOCKED` task, or a `DONE`/`ARCHIVED` task (the wrapper then deletes that task's baseline instead of landing). It serves every caller and refuses none: `assigneeProtected` is information for the wrapper, not a refusal.
- **Live-assignee protection.** `assigneeProtected` is what a landing session that is not the assignee consults before it lands the task's source paths (wrapper side: `task-6aa460bb33184e1b84fc9c9e5c0a4560`). While it is true, that session lands no source path for the task. Only a boolean `false` permits a landing: an absent field (older daemon), a non-boolean value (`"false"` included) or a failed RPC is treated as protected, never coerced to false. An unassigned task, and a missing or DEAD assignee with no open attempt of its own, are unprotected, so orphan recovery lands as before; `assigneeAlive` plays no part in the decision. The disk fallback below has no protection signal, so a wrapper on it cannot infer that a foreign assignee is dead.
- **Finalizing hold.** `finalizingAttempt` is what the wrapper's owner guard consults once the assignee checks pass (`complete_task` clears the assignee before that seat's wrapper lands). When it names another worker's attempt, the landing session refuses `MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE` (`attempt <id> of <worker> is still finalizing`); when it names the caller's own attempt or is `null`, the landing continues. Only an absent field (older daemon), a malformed value (the generation must be an integer, both ids non-blank strings) or the disk fallback sends the wrapper to read every `.moe/attempts/*.json` record itself, the per-landing scan this field replaces. Both name the same record: `openClaimAttempt` closes whatever attempt is open (or refuses while another seat's is finalizing) before it opens one, so a task holds at most one finalizing attempt.
- Paths are normalised like `affectedFiles` (`normalizeAffectedFiles`) and deduped by `pathKey` (case-folded on win32/darwin).
- When the RPC fails (older daemon, daemon down) the wrapper falls back to disk — its own `.moe/tasks/<id>.json` (its `declaredFiles` serve as `declared`) plus every other task record — with the policy forced to `undeclared: "never"` and `peersActive: true`: declared-only landing, never a sweep.

**Errors:**
- `taskId is required`
- `Task not found: <taskId>`

---

### moe.record_commit

**Wrapper-called; not for agents.** The post-flight reports every landing attempt here — committed, nothing to commit, refused, or failed — for completion commits, checkpoints and rescue refs. This is the daemon's commit ledger: it is what `qa_approve` audits, what `get_context.commits`/`landing`/`epicSiblings` project, and what `scripts/analyze-task-metrics.mjs --commits` joins against `git log --grep 'Moe-Task:'`.

**Parameters:**
```typescript
{
  taskId: string,
  outcome: "committed" | "nothing" | "refused" | "failed",
  kind: "completion" | "checkpoint" | "rescue",
  sha?: string,                 // /^[0-9a-f]{7,40}$/i — set for outcome "committed"
  treeId?: string,
  ref?: string,                 // branch name, or refs/moe/rescue/<taskId>/<ts> for kind "rescue"
  status?: string,              // task status the wrapper resolved (REVIEW/DONE/WORKING/BLOCKED/…/UNKNOWN)
  role: string,                 // worker | architect | qa
  workerId?: string,
  sessionId: string,            // "<workerId>@<preflight-iso>" — matches the commit's Moe-Session trailer
  cliExitCode?: number,
  pushed?: boolean,
  recoveredBy?: string,         // set when a different worker landed a lingering baseline (recovery checkpoint)
  paths?: string[],             // landed paths (≤500; `pathsTruncated` is recorded past that)
  inferredPaths?: string[],     // MEASURED-tier paths inside `paths`
  touchedPaths?: string[],      // tool-write harvest this session
  unattributedPaths?: string[], // changed-but-unattributed paths (reported, never staged)
  skipped?: { path: string, code: string }[],   // ≤100; code = MOE_ATTR_*
  contested?: { path: string, taskId: string }[],
  code?: string,                // MOE_COMMIT_* code for refused/failed
  message?: string
}
```

**Returns:**
```typescript
{ success: true, taskId, sha?, kind, outcome, duplicate?: boolean, commitCount, filesModifiedCount, addedPaths, warning? }
```

**Notes:**
- On `committed`: appends a `TaskCommit` to `task.commits` (idempotent by (`sha`, `kind`) → `duplicate: true`; capped at `MAX_COMMITS_PER_TASK`, default 50, newest kept — same env pattern as `MAX_COMMENTS_PER_TASK`), unions `paths − inferredPaths` into `task.filesModified` (returned as `addedPaths`), `inferredPaths` into `task.inferredPaths` (never promoted to asserted), `touchedPaths` into `task.touchedFiles`, and **replaces** `task.unattributedPaths`.
- The same SHA can have distinct checkpoint/rescue/completion events. An explicit completion report adds its own provenance/ref/push evidence without rewriting the earlier event; a checkpoint alone is never promoted automatically. Same-kind replays retain the original event and only upgrade pushed/treeId evidence. Git reachability is still verified by the caller, not by this tool.
- Every outcome — including `nothing`, `refused` and `failed` — sets `task.lastCommitOutcome = { outcome, kind, code?, sessionId, at }`, so "the wrapper never got here" is distinguishable from "it refused". The one exception is an owner-guard refusal (`outcome: "refused"` with code exactly `MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE` or `MOE_COMMIT_REFUSED_OWNER_UNKNOWN`), which comes from a session that is not the task's assignee. It records the task-channel line and a `TASK_COMMIT_RECORDED` activity event and changes no task field (path fields on such a row are ignored), so `lastCommitOutcome` keeps the owner's last landing, or stays unset when the owner never landed. Rows stored by older daemons may still carry these codes.
- Persisted with activity event `TASK_COMMIT_RECORDED`; refreshes the calling worker's `lastActivityAt`.
- Chat: one line to the task channel for every call; a `#governors` line (rate-limited to once per task per 24h, one window shared by every reason) when `unattributedPaths` is non-empty, `kind` is `rescue`, `outcome` is not `committed`/`nothing` and the row is not an owner-guard refusal, a contested path was held, or a path was held while a merge was in progress. Chat failures never fail the record.
- **Held contested paths** (`MOE_CONTESTED_HELD`): on any outcome, a `skipped` entry whose `code` is exactly `MOE_ATTR_CONTESTED` or matches `MOE_ATTR_CONTESTED_UNTOUCHED(task-<peer>)` or `MOE_ATTR_CONTESTED_EDITING(task-<peer>)` adds the task-channel line `MOE_CONTESTED_HELD task=<id>: <path>(<peer>), … (+N more) — <remedy>` (at most 5 distinct normalized paths; an untouched or editing hold names the peer from its code, a strict hold from the `contested` entry for the same path, else `?`; the first entry per path wins; remedies are joined in the order untouched, editing, the witness sentence (only when the line has an untouched or editing hold), strict, then the never-clause) and alerts `#governors` even on `committed`/`nothing` with no `unattributedPaths`. Only the skip codes classify a hold: `contested` alone never does, because a witnessed or `contested: "commit"` path lands with a `Moe-Contested` trailer. The remedy is constant text:
  - `MOE_ATTR_CONTESTED_UNTOUCHED` (`attribution.contested: "skip-untouched"`; the line reads): MOE_ATTR_CONTESTED_UNTOUCHED: verify these bytes are this task's and coordinate any live peer. Before the next landing, either a one-shot Claude or codex exec session of this task edits the path with a wrapper-observed successful editing tool (not a shell write), or a later session of this task that found the path clean at its pre-flight edits it while every contesting peer stays idle, or the stale peer task is legitimately completed or archived. The supported editing tools are listed under `attribution.contested` in `docs/CONFIGURATION.md`.
  - `MOE_ATTR_CONTESTED_EDITING(task-<peer>)` (`attribution.contested: "skip-untouched"`; the line reads): MOE_ATTR_CONTESTED_EDITING: a contesting peer task was mid-step on the path with an active session at this landing, so this session's editing tool did not release it (the file can carry that peer's unfinished hunks). Coordinate that peer; after its step completes, either a one-shot Claude or codex exec session of this task edits the path with a wrapper-observed successful editing tool before the next landing, or the peer's own landing carries these bytes (name its commit in the summary). The wrappers start emitting this code in task-01f37ac63316409ab581f5a189002cb8 (an older wrapper never does, so no hold of this kind appears before then).
  - The witness sentence, appended after the editing remedy whenever the line has an untouched or editing hold (once, before the strict remedy; never on a strict-only line): Only a one-shot Claude (claude -p) or codex exec session's editing call (Claude Edit/Write, Codex apply_patch, or a Serena editor) leaves a TOOL witness; a Codex TUI, Gemini, Grok or interactive Claude session's edits, Serena's included, leave none. The agent wrappers' `held=` remedy reuses it byte for byte (task-9d27749421b045c18a6c6eb99694236d).
  - `MOE_ATTR_CONTESTED` (`attribution.contested: "skip"`): no editing tool releases it; only resolving or legitimately completing or archiving the peer task does.
  - Declaring the path, plainly unblocking a task or touching the file from a shell does not release a hold, and changing the policy is not the fix.

  The response, the stored records and the inputs are unchanged.
- **Paths held while a merge is in progress** (`MOE_MERGE_IN_PROGRESS_HELD`): on any outcome, `skipped` entries whose `code` is exactly `MOE_ATTR_MERGE_IN_PROGRESS` (the wrappers' merge guard: a path unmerged in the shared index, or holding a `<<<<<<< ` / `>>>>>>> ` line while a merge, rebase, cherry-pick or revert is in progress) add the task-channel line `MOE_MERGE_IN_PROGRESS_HELD task=<id>: <path>, … (+N more) — <remedy>` (at most 5 distinct normalized paths) and alert `#governors` in the same shared window. The remedy, which the wrappers print byte for byte: a merge, rebase, cherry-pick or revert is in progress in the shared checkout and these paths are unmerged or hold conflict markers, so the landing left them out with their bytes untouched; whoever started the operation resolves and concludes it, or aborts it, and this task's next landing re-checks them. Never hand-land a path that still holds conflict markers. The response, the stored records and the inputs are unchanged.
- `warning` when `kind === "completion"` and `paths` is empty.
- **Guard-exempt and status-agnostic**: allowed in every task status (`DONE`, `BLOCKED`, unassigned). See **Ownership & Ordering**.

**Errors:**
- `taskId is required` / `Task not found: <taskId>`
- `[INVALID_INPUT]` on a malformed `sha`, an unknown `outcome`/`kind`, or a missing `sessionId`/`role`

---

### moe.record_candidate

**Runner-called.** Freezes the exact bytes a task is offering for delivery as an immutable `Candidate` (docs/SCHEMA.md `## Candidate`), so that review and checks can bind to fixed bytes instead of to a moving working tree. Each candidate is one file at `.moe/candidates/<id>.json`. Check runs (`moe.record_check_run`), review decisions (`moe.qa_approve` / `moe.qa_reject` with `candidateId`) and delivery receipts (`moe.record_delivery_receipt`) bind to it.

**Parameters:**
```typescript
{
  taskId: string,          // must exist
  attemptId: string,       // the task's CURRENT execution attempt
  generation?: number,     // optional fencing token; when supplied it must equal the current attempt's generation
  id?: string,             // optional candidate id, [A-Za-z0-9_-]{1,128}. Supply one so a crash retry is idempotent;
                           // when omitted the daemon generates "cand-<32 hex>"
  baseRevision: string,    // /^[0-9a-f]{7,40}$/i: the commit the bytes were built on, as the runner observed it
  treeSha: string,         // /^[0-9a-f]{7,40}$/i: the tree or commit naming the offered bytes, as the runner observed it
  deliveryTarget: string,  // e.g. "refs/heads/wave1-pilot"; non-blank, no surrounding whitespace or control chars, ≤255 chars
  protectedEntries?: { path: string, oid: string }[],  // CQ-V01: the runner's `git ls-tree -r` entries for the task's protected check
                           // paths in this tree; ≤2000, normalized project-relative paths, lowercase 40-hex oids, strictly
                           // ascending by path (UTF-8 bytes). Omit when not measured; [] = nothing exists under those paths
  workerId?: string        // caller (auto-injected by proxy); not stored on the candidate
}
```

**Returns:**
```typescript
{ success: true, candidate: Candidate, duplicate: boolean }
// candidate: the stored record { id, attemptId, taskId, baseRevision, treeSha, deliveryTarget, protectedEntries?, createdAt }
// duplicate: true when an identical candidate already existed; it is returned unchanged and nothing is written
```

**Notes:**
- **Fenced before anything is written.** The caller's `attemptId`, plus `generation` when supplied, goes through `assertAttemptCurrent`. A superseded or closed attempt is refused and leaves no candidate behind.
- **Immutable.** A candidate is never edited, so a changed tree needs a **new** `id`. Re-recording an existing `id` with any field different is refused (`CANDIDATE_IMMUTABLE`). So is an `id` that differs from an existing candidate's `id` only by case (`CANDIDATE_ID_CASE_COLLISION`): each record is one file, `<id>.json`, and NTFS and a default APFS volume treat the two names as one file. A stored id keeps the case it was given, and references to it match exactly.
- **A byte-identical re-record is idempotent.** Re-recording an existing `id` with identical fields is safe: it returns the existing candidate (`duplicate: true`, original `createdAt`) and writes nothing. A runner that may retry after a crash should therefore choose the `id` itself and reuse it on the retry. If the daemon generated the id, a retry records a second candidate.
- **The shas are runner-reported.** The daemon never consults git about them. It records `baseRevision` and `treeSha` exactly as reported and checks their shape only, and nothing in the record claims the daemon verified them. `protectedEntries` is reported the same way: compared with the approved `requiredCheckSnapshot`, never checked against the tree, and part of the immutable record (different entries under the same `id` are `CANDIDATE_IMMUTABLE`). A VM-isolated seat cannot record a candidate: the guest bridge's tool allowlist (`scripts/local-runner/guest-bridge.mjs` `TOOLS`) omits this tool.
- `createdAt` is the daemon's clock. The tool emits no activity event, no chat line and no board broadcast, because nothing consumes one yet.
- **No ownership or status gate.** The runner records after `complete_task`, while its attempt is still `finalizing`. No other seat can claim the row until that attempt is finalized (see `moe.claim_next_task`'s **Finalizing hold on the task**), so the runner's identity stays current through its post-flight; the attempt fence is still the guard. The tool is not `blocking`, so dispatch serializes it under the state mutex like every other tool.

**Errors.** Every refusal writes nothing. Each is listed as JSON-RPC code, then `MoeError.codeName`:
- `-32002 ATTEMPT_SUPERSEDED`: `attemptId` or `generation` is not the task's current attempt (a newer attempt exists, or every attempt is closed)
- `-32001 TASK_NOT_FOUND`: unknown `taskId`
- `-32001 ATTEMPT_NOT_FOUND` / `-32002 ATTEMPT_ID_TASK_MISMATCH`: the attempt does not exist, or belongs to another task. These are reachable only on a task with no attempt records, where the fence has nothing to compare against.
- `-32002 CANDIDATE_IMMUTABLE`: the `id` already exists and a field differs. The message names the differing fields; record the change under a new id.
- `-32002 CANDIDATE_ID_CASE_COLLISION`: the supplied `id` differs only by case from an existing candidate's `id`; supply a distinct id. `context.candidateId` is the stored id, `context.requestedId` the one sent.
- `-32602 INVALID_INPUT`: a malformed field, such as a bad sha shape, a blank or padded `deliveryTarget`, an invalid `id`, a `generation` that is not a positive integer, a `protectedEntries` list that breaks its rules (an entry not exactly `{ path, oid }`, an unnormalized path, an unsorted or duplicate path, more than 2000 entries), or non-object arguments
- `-32602 MISSING_REQUIRED`: `taskId`, `attemptId`, `baseRevision`, `treeSha` or `deliveryTarget` is absent or `null`

---

### moe.record_check_run

**Runner-called.** Records what a check reported about one frozen `Candidate`'s exact bytes as an immutable `CheckRun` (docs/SCHEMA.md `## CheckRun`), so a later gate can ask about exactly those bytes instead of about a task. Each run is one file at `.moe/checks/<id>.json`. A candidate accumulates runs, grouped by `candidateId`: running a check again is a new record under a new id, and failures stay in the history next to passes. This tool only records; whether a run satisfies any gate is decided later, by policy.

**Parameters:**
```typescript
{
  id?: string,             // optional check-run id, [A-Za-z0-9_-]{1,128}. Supply one and reuse it so a crash retry is idempotent;
                           // when omitted the daemon generates "check-<32 hex>"
  candidateId: string,     // [A-Za-z0-9_-]{1,128}: the Candidate whose bytes were checked; it must already exist
  treeSha: string,         // /^[0-9a-f]{7,40}$/i: the tree the check ran against, as reported; must equal the candidate's treeSha exactly
  command: string,         // the command that was run, verbatim (never trimmed, never run by the daemon); non-blank, ≤1000 UTF-16 code units
  exitCode: number,        // any safe integer: zero, positive or negative. A failing run is recorded like a passing one
  outputTail?: string,     // the end of the output, stored as its final 16384 UTF-8 BYTES; absent is stored as ""
  runnerId: string,        // [A-Za-z0-9_-]{1,128}: the runner the report names. Reported, not authenticated; need not be a registered worker
  source: "runner-observed" | "agent-reported", // REQUIRED declared provenance; there is no default
  // Optional execution identities: REPORTED provenance, stored only when sent (no key otherwise)
  outcome?: "passed" | "code-failure" | "infra-failure" | "timeout" | "skipped" | "inconclusive",
                           // passed requires exitCode 0, code-failure a nonzero one; never inferred from exitCode
  planRevision?: number,   // integer >= 1: the task plan revision the check ran under
  environment?: string,    // opaque environment identity (e.g. an image digest): non-blank, ≤255 chars, no control chars, verbatim
  dispatchId?: string,     // [A-Za-z0-9_-]{1,128}: the dispatch request this run answers
  attemptId?: string,      // [A-Za-z0-9_-]{1,128}: the attempt the check ran under (producer's or reviewer's); must belong to the candidate's task
  workerId?: string        // caller (auto-injected by proxy); not evidence, and not stored on the run
}
```

**Returns:**
```typescript
{ success: true, checkRun: CheckRun, duplicate: boolean }
// checkRun: the stored record { id, candidateId, treeSha, command, exitCode, outputTail, runnerId, source,
//   ...any identities sent, createdAt }
// duplicate: true when an identical run already existed under this id; it is returned unchanged and nothing is written
```

**Example.** A runner reports a FAILING gate under an id it chose:
```json
{
  "id": "check-cand3f9d-gate-1",
  "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
  "treeSha": "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
  "command": "node gate.cjs",
  "exitCode": 1,
  "outputTail": "1 failing: expected 0 lint errors, found 3",
  "runnerId": "runner-pilot",
  "source": "runner-observed"
}
```
The run is recorded, so the call succeeds even though the check failed:
```json
{
  "success": true,
  "checkRun": {
    "id": "check-cand3f9d-gate-1",
    "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
    "treeSha": "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
    "command": "node gate.cjs",
    "exitCode": 1,
    "outputTail": "1 failing: expected 0 lint errors, found 3",
    "runnerId": "runner-pilot",
    "source": "runner-observed",
    "createdAt": "2026-09-11T03:20:00.000Z"
  },
  "duplicate": false
}
```
Sending the identical report again, for example after a runner crash, returns the same `checkRun` (same `createdAt`) with `"duplicate": true` and writes nothing.

**Notes:**
- **Recorded, not approved.** `success: true` only acknowledges that the run was persisted. A nonzero `exitCode` is acknowledged exactly like a pass. The tool never marks a task `DONE`, never approves a review and never releases a dependent task.
- **`source` is declared provenance.** The daemon never executes `command` and does not authenticate the caller, so `runner-observed` is what the report says, not proof that the command ran or of who ran it. `source` is required, never defaulted, and never inferred from `workerId`.
- **Diagnostic, never authenticated evidence.** A run recorded here is never authenticated evidence, whatever `source`, `runnerId` or `dispatchId` it carries: `isAuthenticatedCheckRun` (`state/checkObservationStore.ts`) is false for it, because only `moe.record_check_observation` over the runner channel writes the observation marker it requires. Its legacy behavior and how existing delivery policies count it are otherwise unchanged.
- **Bound to one candidate's tree.** The candidate must exist and `treeSha` must be exactly its tree, with no prefix match and no case folding. No candidate is created on the caller's behalf, and a run recorded for one candidate or tree is never rebound to another.
- **Immutable, with an idempotent retry.** Re-recording an existing `id` is compared field by field after normalization: the bounded tail, and `""` for an absent one. An identical report returns the stored run (`duplicate: true`, original `createdAt`) and writes nothing. Any difference is refused, so a changed result (another exit code, command, tail or source) is a new run and needs a fresh `id`. If the daemon generated the id, a retry records a second run. An `id` that differs from an existing run's `id` only by case is refused (`CHECK_RUN_ID_CASE_COLLISION`), because on NTFS and a default APFS volume both name one file.
- **Output tail: 16384 UTF-8 bytes, not characters.** The kept portion is the end of the log and always starts on a whole character; malformed input such as a lone UTF-16 surrogate is first normalized to U+FFFD. This bound is deliberately different from `complete_task`'s `verification.outputTail`, which still keeps the last 2000 characters. Details: docs/SCHEMA.md `## CheckRun`.
- `createdAt` is the daemon's clock, never the caller's. The tool emits no activity event, no chat line and no board broadcast.
- **Outcome rule.** Only `outcome: "passed"`, or a legacy report without an outcome at exit 0, can ever satisfy a gate. `infra-failure`, `timeout`, `skipped` and `inconclusive` never count, even at exit 0. The identities are shape-checked, never authenticated, and immutable like every other recorded field.
- **No ownership, status or attempt gate.** The runner reports after `complete_task`, when QA may already hold the `REVIEW` task and the attempt may be closed. An optional `attemptId` is checked only for referential integrity (an attempt of the candidate's task, a reviewer's or a closed one included). The tool is not `blocking`, so dispatch serializes it under the state mutex: two concurrent identical reports make one write and one `duplicate: true`.

**Errors.** Checked in this order, and every refusal writes nothing. Each is listed as JSON-RPC code, then `MoeError.codeName` (sent as `error.data.codeName`):
- `-32602 INVALID_INPUT` / `MISSING_REQUIRED`: a malformed or absent field, such as a missing or differently spelled `source`, an unknown `outcome` or one incoherent with `exitCode`, a `null` identity, a string or fractional `exitCode`, an invalid `id`/`candidateId`/`runnerId`, a `treeSha` that is not 7-40 hex, a blank or over-1000-UTF-16-code-unit `command`, a non-string `outputTail`, or non-object arguments. Nothing is coerced.
- `-32001 CANDIDATE_NOT_FOUND`: `candidateId` names no candidate
- `-32002 CHECK_RUN_TREE_MISMATCH`: `treeSha` is not exactly the candidate's tree. The message names both trees.
- `-32002 CHECK_RUN_IMMUTABLE`: the `id` already holds a different run. The message names the differing fields; record the change under a new id.
- `-32002 CHECK_RUN_ID_CASE_COLLISION`: the same for a check run: the supplied `id` differs only by case from an existing run's `id`; supply a distinct id. `context.checkRunId` is the stored id, `context.requestedId` the one sent.
- `-32001 ATTEMPT_NOT_FOUND` / `-32002 ATTEMPT_ID_TASK_MISMATCH`: a supplied `attemptId` names no attempt, or an attempt of another task than the candidate's. Checked after the same-id rules, so an identical retry still replays.
- A failed write (a full disk, a permission error) reaches the caller as a `-32000` error carrying the write's message. No run is recorded or published, and no success is returned.

---

### moe.record_check_dispatch

**Runner channel only; not for agents.** Records which check an authenticated runner is about to run for a task, as an immutable `CheckDispatch` (docs/SCHEMA.md `## CheckDispatch`) at `.moe/checks/dispatches/<id>.json`. While they are current, the dispatch pins the task's current candidate, that candidate's tree, the task's current approved plan revision, the command and the environment. Its one result is recorded later with `moe.record_check_observation`, which inherits that binding. This tool only records; whether a run satisfies a gate is decided later, by policy.

**Runner channel.** `moe.record_check_dispatch` and `moe.record_check_observation` answer only on the `/runner` WebSocket path, which speaks MCP JSON-RPC exactly like `/mcp`:
- The connection must come from loopback and its upgrade must carry exactly one `x-moe-runner-key` header equal to the project's runner key. Any other `/runner` connection is closed with `1008 runner authentication failed`.
- The key lives at `<MOE_RUNNER_KEY_DIR or ~/.moe/runner-keys>/<first 32 hex of sha256(projectPath)>.key`: 32 random bytes as 43 characters of unpadded base64url, mode 0600 in a 0700 directory. The daemon provisions it at start and reuses a valid one across restarts. It never lives in the project tree, and no guest receives it: the guest bridge forwards neither tool.
- The connection's identity is `runnerId = runner-<first 16 hex of sha256(key)>`. It reaches the tools as call context, never from arguments. Over `/mcp` or `/ws` both tools are refused with `RUNNER_CHANNEL_REQUIRED` before anything is read, even when the key header is sent.
- **Limit.** Under `legacy` and `observe`, a host agent runs as the same OS user and can read the key, so a runner-observed result there is only as trustworthy as the host. The trust is meaningful only once agents are isolated from the key; `verified-local` is admitted only once that isolation is certified and the daemon's held readiness evaluation is ready.

**Parameters:**
```typescript
{
  id?: string,             // optional dispatch id, [A-Za-z0-9_-]{1,128}. Reuse it to retry after a crash;
                           // when omitted the daemon generates "dispatch-<32 hex>"
  taskId: string,          // the task whose check is dispatched
  candidateId: string,     // the task's CURRENT candidate (its latest recorded one). Its treeSha is pinned from the candidate, never passed
  planRevision: number,    // integer >= 1: must equal both the task's planRevision and its approvedPlanRevision
  command: string,         // the command the runner will run, verbatim; non-blank, ≤1000 UTF-16 code units (the CheckRun command rule)
  checkId?: string,        // optional protected check id, [A-Za-z0-9][A-Za-z0-9._-]{0,63}
  environment: string,     // opaque environment identity (e.g. an image digest): non-blank, ≤255 chars, no control chars, verbatim
  workerId?: string        // caller (auto-injected by proxy); not evidence, never stored
}
```
Any other argument, `runnerId`, `source` and `treeSha` included, is refused by name.

**Returns:**
```typescript
{ success: true, dispatch: CheckDispatch, duplicate: boolean }
// dispatch: { id, taskId, candidateId, treeSha, planRevision, command, checkId?, environment, runnerId, createdAt }
// runnerId is the channel's; treeSha is the candidate's
// duplicate: true when an identical dispatch already existed under this id; it is returned unchanged and nothing is written
```

**Notes:**
- **Pinned while current.** A dispatch can only be recorded for the task's current candidate at the task's current approved plan revision. A superseded candidate never gets a new dispatch, but an existing dispatch stays answerable (see `moe.record_check_observation`).
- **Immutable, with an idempotent retry.** A same-id call is compared on `taskId`, `candidateId`, `planRevision`, `command`, `checkId`, `environment` and the channel's `runnerId`. An identical one returns the stored dispatch (`duplicate: true`, original `createdAt`) and writes nothing; any difference is refused. The same-id check runs before the currency checks, so a crash retry still replays after its candidate was superseded.
- **Recorded, not approved.** A dispatch marks nothing `DONE` and releases nothing. `createdAt` is the daemon's clock. The tool is not `blocking`, so dispatch serializes it under the state mutex.

**Admission (CQ-V04).** For a `verified-local` task, a NEW dispatch must name a check the task owes (`owedChecks` in `delivery/policy.ts`), in an approved environment. Legacy and observe tasks are not admitted this way.
- An owed check is either of these:
  - an approved protected definition (`executionContract.requiredChecks`, while its approved snapshot is bound to the current definitions), matched by exact `checkId` and trimmed `command`;
  - the owed `qualityGate`, with no `checkId`, unless a definition already runs it.
- The local runner (`scripts/local-runner/check-dispatch.mjs`) gives a check an offline npm dependency phase only from its approved definition: each `configs` entry that is exactly `package-lock.json`, or ends in `/package-lock.json`, adds that directory (`.` for the root). A directory in `configs` never adds one and no other lockfile is installed, so a definition naming no lockfile runs without `node_modules`. An owed `qualityGate` with no required check of the same command stops the dispatch before any VM with `RUNNER_DEPENDENCIES_UNDECLARED`: declare the gate's command as a required check, listing its lockfiles or none.
- The `environment` must be listed in `settings.checkEnvironments`. That list is set in `.moe/project.json` only, and is read live. Absent approves none. A malformed list is `INVALID_INPUT` (`context.field` `checkEnvironments`).
- Admission runs in the same tool call as the write, after the argument-name check, and writes nothing when it refuses.
- An identical replay of an already-recorded dispatch `id` skips admission and is answered by the store's replay rules, even after its environment was revoked.

For a `verified-local` task, only an authenticated observation satisfies a required check. It must have outcome `passed` at exit 0, the current approved plan revision, a dispatch naming that check, and an environment still listed. `moe.record_check_run` reports never do.

**Errors.** Checked in this order, and every refusal writes nothing:
- `-32003 RUNNER_CHANNEL_REQUIRED`: the call did not arrive over an authenticated `/runner` connection. Checked before the arguments are read.
- `-32602 INVALID_INPUT` / `MISSING_REQUIRED`: non-object arguments, an argument outside the list above (named in `context.field`), or a malformed or absent field.
- `-32003 CHECK_DEFINITION_NOT_APPROVED`: (verified-local, new id; after the argument names, before the field rules) the task owes no check with this exact `command` and `checkId`.
- `-32003 CHECK_ENVIRONMENT_NOT_APPROVED`: (verified-local, new id, likewise) `settings.checkEnvironments` does not list `environment`.
- `-32002 CHECK_DISPATCH_IMMUTABLE`: the `id` already holds a different dispatch; `context.differingFields` names the fields.
- `-32002 CHECK_DISPATCH_ID_CASE_COLLISION`: the `id` differs only by case from a stored dispatch's id (`context.dispatchId`, `context.requestedId`).
- `-32001 TASK_NOT_FOUND` / `-32001 CANDIDATE_NOT_FOUND`: no such task or candidate.
- `-32002 CHECK_DISPATCH_TASK_MISMATCH`: the candidate belongs to another task.
- `-32002 CHECK_DISPATCH_NOT_CURRENT`: the candidate is superseded; `context.currentCandidateId` names the current one.
- `-32002 CHECK_DISPATCH_REVISION_MISMATCH`: `planRevision` is not the task's current approved plan revision.
- A failed write reaches the caller as a `-32000` error, and no dispatch is recorded.

---

### moe.record_check_observation

**Runner channel only; not for agents.** Records the one result an authenticated runner observed for a recorded `CheckDispatch`. The result is a `runner-observed` `CheckRun` at `.moe/checks/<id>.json`, written through the `moe.record_check_run` store and its rules, plus a `CheckObservation` marker at `.moe/checks/observations/<dispatchId>.json` naming that run (docs/SCHEMA.md `## CheckObservation`). Only such a run, with its marker and its dispatch's exact binding, is authenticated evidence (`isAuthenticatedCheckRun` in `state/checkObservationStore.ts`). It uses the same channel as `moe.record_check_dispatch` (see **Runner channel** there).

**Parameters:**
```typescript
{
  id: string,              // the check-run id, [A-Za-z0-9_-]{1,128}. Required, so a crash retry is idempotent; use an unguessable id
  dispatchId: string,      // a RECORDED dispatch of this runner
  exitCode: number,        // any safe integer
  outcome: "passed" | "code-failure" | "infra-failure" | "timeout" | "skipped" | "inconclusive",
                           // required; passed requires exitCode 0, code-failure a nonzero one; never inferred from exitCode
  outputTail?: string,     // the end of the output, stored as its final 16384 UTF-8 BYTES; absent is stored as ""
  environment: string,     // must equal the dispatch's environment exactly
  report?: string,         // the diagnostic report the check printed, its stdout verbatim (see Report below). Over 262144 UTF-8
                           // BYTES it is stored as incomplete, without findings
  workerId?: string        // caller (auto-injected by proxy); not evidence, never stored
}
```
Any other argument, `runnerId`, `source`, `candidateId`, `treeSha`, `command` and `planRevision` included, is refused by name.

**Returns:**
```typescript
{ success: true, checkRun: CheckRun, duplicate: boolean }
// checkRun: { id, candidateId, treeSha, command, exitCode, outputTail, runnerId, source: "runner-observed",
//   outcome, planRevision, environment, dispatchId, createdAt }
// candidateId, treeSha, command, planRevision, environment and dispatchId are the dispatch's; runnerId is the channel's
// outcome is the RECORDED one: "inconclusive" for a sent "passed" whose report is not clean
// duplicate: true when an identical run already existed under this id
// repair?: RepairDecision   verified-local only (CQ-V05b), see Repair below
// repairError?: string      verified-local only: activation failed; the run stays recorded
```

**Notes:**
- **Inherited binding, never retargeted.** The run's candidate, tree, command, plan revision and environment come from the dispatch, never from arguments. A dispatch whose candidate has since been superseded, or whose task has moved to a newer plan revision, is still answered against its own binding: answering a recorded dispatch is the only recovery path. A result never moves to another candidate or revision.
- **One result per dispatch.** The first run recorded for a dispatch is its result. A run under any other id for the same dispatch is refused.
- **Replay.** Same-id runs follow the comparison rules of `moe.record_check_run`. Once the marker exists, the daemon also compares normalized reports, not raw stdout. It refuses a changed, added or missing report (`CHECK_REPORT_IMMUTABLE`). An identical retry returns the stored run with `duplicate: true` and writes nothing unless a crash interrupted the write sequence (run, report, marker). Until a retry completes the marker, the run is not authenticated and its report is not readable.
- **Report.** A check opts in by printing one JSON object as its whole stdout, with `moeReport` as its first key: `{"moeReport":1,"tool":"<id>","complete":true,"coverage":{"total":n,"checked":n,"skipped":n},"findings":[...]}` (fields, limits and statuses: docs/SCHEMA.md `## CheckObservation`). The local runner (`scripts/local-runner/check-dispatch.mjs`) recognizes the opening `{`, literal `"moeReport"` and `:` even if whitespace pushes them past the size limit. It forwards at most the first 262145 bytes unparsed, one byte over the limit so the daemon records an oversized report as incomplete. Text before the object, such as the `npm run` banner (use `npm run --silent`), means no report is sent. Text after it makes the report malformed. stderr is never part of it.
- **A report can only lower a pass.** A sent `passed` is recorded as `inconclusive` unless its report is clean: status `complete`, at least one item checked, none skipped and no `error` finding. No report raises an outcome or changes any other one. A runner must therefore act on the returned `checkRun.outcome`, never on the one it sent. The dispatch CLI prints the recorded outcome, and exits 0 only when the daemon recorded every owed check as `passed` and nothing stopped the run.
- **Id squatting.** A `moe.record_check_run` report that takes the run id first with different content makes the observation fail (`CHECK_RUN_IMMUTABLE`), but never makes that report trusted: it has no marker. Use unguessable run ids.
- **Recorded, not approved.** The tool is not `blocking`: dispatch serializes it under the state mutex, which keeps one marker per dispatch.
- **Repair (CQ-V05b).** On a **verified-local** task, a run that is the check's latest on the task's current candidate gets CQ-V05's decision (`delivery/repairPolicy.ts` `decideRepair`, budgets from `settings.repairPolicy`) over that check's authenticated runs, as `repair`, and the daemon acts on it in the same call through existing transitions only. `{ action: "repair", attempt, remaining, diagnostics }`: an unparked REVIEW task returns to WORKING under the same approved plan revision (steps reset, no `reopenCount`, tier, effort or model change), and every status gets a diagnostics comment by `moe-daemon`. `{ action: "retry-infra", attempt, remaining, diagnostics }`: no task change; it is the runner's cue to re-dispatch the same candidate's check through `moe.record_check_dispatch` with a fresh dispatch id. `{ action: "escalate", reason, diagnostics }`: a diagnostics comment plus a `#governors` alert, never a loop. `{ action: "replan", reason: "plan-revision-unapproved" }`: a WORKING or REVIEW task moves to PLANNING with `request_replan`'s payload. `{ action: "none", reason }`: nothing. When a code failure sends a report, only `error` findings in the approved plan's own unprotected files can earn a repair. A report that is malformed or incomplete, checked nothing, skipped items, has no `error` finding, or names an error anywhere else escalates as `non-repairable-outcome`. So do a `tool-unavailable` or `tool-failed` error, an unmet prerequisite, a report missing after an earlier one, and two reports that cannot be compared. `unchanged-failure` means that no error fingerprint is new or resolved or, without reports, the same exit code and output tail. `diagnostics` is `{ checkRunId, candidateId, command, outcome, exitCode, excerpt, logRefs }`. With a report, `excerpt` holds fixed words, counts, fingerprints and step, file and line numbers, never the tool's text; otherwise it is the last 20 output lines, at most 2000 characters. A `moe.toolbox` receipt or automatic advisory check never gets here. A legacy or observe task and a run on a superseded candidate get neither field. A run that is not the check's latest on the current candidate gets neither field when the decision carries another run's `diagnostics`; a `none` or `replan` decision names no run, so it is still returned, and applied (a `replan` moves the task). A duplicate replay returns the decision without re-applying it. An activation failure (for example a malformed `settings.repairPolicy`) is logged and returned as `repairError` with `success: true`. Crash window: an observation persisted before activation ran is not re-activated on replay; the delivery gate still fails closed on it.

**Errors.** Checked in this order, and every refusal writes nothing:
- `-32003 RUNNER_CHANNEL_REQUIRED`: the call did not arrive over an authenticated `/runner` connection. Checked before the arguments are read.
- `-32602 INVALID_INPUT` / `MISSING_REQUIRED`: non-object arguments, an argument outside the list above (named in `context.field`), a `report` that is not a string (`null` included), a malformed `id` or `dispatchId`, or an absent `outcome`.
- `-32001 CHECK_DISPATCH_NOT_FOUND`: no recorded dispatch has this id.
- `-32003 CHECK_RUNNER_MISMATCH`: another runner recorded the dispatch.
- `-32002 CHECK_ENVIRONMENT_MISMATCH`: `environment` is not the dispatch's.
- `-32002 CHECK_DISPATCH_ALREADY_OBSERVED`: the dispatch already has a result under another id (`context.checkRunId`, `context.requestedId`).
- `-32602 INVALID_INPUT` / `MISSING_REQUIRED`: the `moe.record_check_run` field rules for `exitCode`, `outcome` and `outputTail` (an outcome incoherent with `exitCode` included).
- `-32002 CHECK_REPORT_IMMUTABLE`: the dispatch already has this run as its result, with another report, or exactly one of the two calls carried one (`context.checkRunId`).
- `-32002 CHECK_RUN_IMMUTABLE` and `-32002 CHECK_RUN_ID_CASE_COLLISION`, as in `moe.record_check_run`.
- A failed write reaches the caller as a `-32000` error.

---

### moe.record_delivery_receipt

**Wrapper-called; not for agents.** Records where the agent wrapper *reports* one frozen `Candidate`'s bytes landed, as a `DeliveryReceipt` (docs/SCHEMA.md `## DeliveryReceipt`): the target ref, where it pointed before and after the landing, the revision that landed, and the push result when a push was required. Each receipt is one file at `.moe/receipts/<id>.json`, and a candidate has at most one. The receipt exists for crash recovery. A wrapper that dies between moving the target ref and recording the landing re-sends the same report on its next pass, and the answer tells it the landing is already recorded, so it does not land a second time.

**Parameters:**
```typescript
{
  candidateId: string,        // [A-Za-z0-9_-]{1,128}: the Candidate whose bytes landed, and the receipt's key.
                              // A NEW receipt needs the candidate to exist
  target: string,             // the ref landed on, e.g. "refs/heads/wave1-pilot"; non-blank, no surrounding whitespace
                              // or control chars, ≤255 chars. Recorded as reported, even when it is not the candidate's deliveryTarget
  targetBefore: string,       // /^[0-9a-f]{40}$/i: where the target pointed before the landing (git's all-zero id for a new ref)
  targetAfter: string,        // /^[0-9a-f]{40}$/i: where the target pointed after the landing
  landedRevision: string,     // /^[0-9a-f]{40}$/i: the revision that landed; never an abbreviation or a ref name
  pushResult?: string | null, // the push result, verbatim: non-blank, ≤2000 chars. Omit it or send null when no push
                              // was required; both are stored as null
  workerId?: string           // caller (auto-injected by proxy); not evidence, and not stored on the receipt
}
```
There is no `id` parameter. The daemon generates `receipt-<32 hex>`, because the candidate, not an id, identifies the landing.

**Returns:**
```typescript
{ success: true, receipt: DeliveryReceipt, duplicate: boolean }
// receipt: the stored record { id, candidateId, target, targetBefore, targetAfter, landedRevision, pushResult }
// duplicate: false when this call recorded the landing; true when the candidate's receipt already said exactly this,
//            in which case it is returned unchanged and nothing is written
```

**Example.** A wrapper reports a local-branch landing that needed no push:
```json
{
  "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
  "target": "refs/heads/wave1-pilot",
  "targetBefore": "0fc21ecd70e45e029c544a19e792d05129adccbb",
  "targetAfter": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
  "landedRevision": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
  "pushResult": null
}
```
The first call records it:
```json
{
  "success": true,
  "receipt": {
    "id": "receipt-9b8a7c6d5e4f30211f0e9d8c7b6a5948",
    "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
    "target": "refs/heads/wave1-pilot",
    "targetBefore": "0fc21ecd70e45e029c544a19e792d05129adccbb",
    "targetAfter": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
    "landedRevision": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
    "pushResult": null
  },
  "duplicate": false
}
```
Sending the identical report again, for example from a wrapper that crashed before it saw that answer, returns the same `receipt` with `"duplicate": true`, and the file keeps its bytes.

**Notes:**
- **`duplicate` is how a replay is recognised.** `false` means this call recorded the landing. `true` means the landing was already recorded and nothing was written. A wrapper must read `duplicate: true` as "already recorded", never as a reason to land again, and must not infer either answer from the mere absence of an error.
- **Idempotent per candidate, never overwritten.** A report for a candidate that already has a receipt is compared with it field by field, where an absent `pushResult` and `null` count as the same. An identical report is the no-op above. Any difference is refused by name (`DELIVERY_RECEIPT_CONFLICT`), and the stored receipt stays exactly as it was: a second landing is what the receipt exists to expose, so a contradicting report never rewrites it. For the same reason a push result cannot be added later to a receipt recorded without one.
- **Reported, not verified.** The daemon never checks a receipt against git. It checks each field's shape and that the candidate exists, and verifies nothing about the target itself. A receipt records what the wrapper said about a landing it performed; on its own it is not proof that the bytes are where it says. It does not refuse a `target` other than the candidate's `deliveryTarget`, or a `targetAfter` other than `landedRevision`, because refusing a landing that already happened would leave a real ref move unrecorded.
- **The existing receipt is consulted first.** It is looked up before the candidate itself, so a replay reconciles to a recorded landing even when the candidate record is gone.
- A receipt has no `createdAt`, so a repeated report can leave its file byte-identical. The tool emits no activity event, no chat line and no board broadcast.
- **No ownership, status or attempt gate.** The wrapper lands after `complete_task`, when QA may already hold the `REVIEW` task and the attempt may be closed. The tool is not `blocking`, and its handler also holds the state mutex itself, so two concurrent identical reports make one write and one `duplicate: true`.

**Errors.** Checked in this order, and every refusal writes nothing. Each is listed as JSON-RPC code, then `MoeError.codeName` (sent as `error.data.codeName`):
- `-32602 INVALID_INPUT` / `MISSING_REQUIRED`: a malformed or absent field, such as a revision that is not exactly 40 hex (`HEAD`, an abbreviation, a padded value), a blank or padded `target`, an invalid `candidateId`, a blank, non-string or over-2000-character `pushResult`, or non-object arguments. Nothing is coerced.
- `-32002 DELIVERY_RECEIPT_AMBIGUOUS`: more than one receipt on disk already names the candidate, which only files placed by hand can cause. The message names them, because which one records the landing cannot be decided.
- `-32002 DELIVERY_RECEIPT_CONFLICT`: the candidate's receipt differs from this report. The message names the receipt and the differing fields.
- `-32001 CANDIDATE_NOT_FOUND`: no receipt exists yet and `candidateId` names no candidate
- A failed write (a full disk, a permission error) reaches the caller as a `-32000` error carrying the write's message. No receipt is recorded or published and no success is returned, so the wrapper retries the same report.

---

### moe.declare_files

Assert that paths belong to a task. Unions `paths` into `task.declaredFiles`, which the wrapper treats as the **ASSERTED** attribution tier — the next post-flight of that task commits them regardless of the baseline, unless another nonterminal task also declares the path. That makes them the one asserted source that needs no evidence the task produced the dirty bytes: a path asserted only by history (`filesModified`, completed steps, earlier commits) is held as `MOE_ATTR_ASSERTED_FOREIGN` when its bytes predate the session and are untouched since, so declare a path only when its current bytes are the task's. This is the governor/worker lever for "these edits are mine, land them" (a path listed in `get_context.unattributedPaths`, a helper file the plan never named, debris a DONE task left dirty) and replaces hand-landed `chore(...)` commits.

**Parameters:**
```typescript
{
  taskId: string,
  paths: string[],      // project-relative, forward slashes; normalised + deduped like affectedFiles
  workerId?: string,    // caller (auto-injected by proxy)
  note?: string         // why — posted to the task channel
}
```

**Returns:**
```typescript
{ success: true, taskId, declaredFiles: string[], addedPaths: string[] }
```

**Notes:**
- No ownership guard: a governor declares onto tasks it never owns. Activity event: `TASK_FILES_DECLARED`.
- Declaring does not commit anything by itself — the assigned agent's next session exit (or the BLOCKED-hold idle path, which lands lingering baselines with no CLI launched) lands it. Declare onto a task that will still get a session; a `DONE` task never runs a post-flight again.
- A declared path that no longer exists on disk and is not in HEAD is reported as `MOE_ATTR_MISSING` at landing, never committed as a deletion.
- Declaring never overrides `attribution.contested`: a path another open task also declares is still held at landing (`MOE_ATTR_CONTESTED_UNTOUCHED(task-<peer>)` / `MOE_ATTR_CONTESTED`), and `moe.record_commit`'s `MOE_CONTESTED_HELD` line names the remedy. The new-path `message` says so.

**Errors:**
- `taskId is required` / `paths is required` (non-empty array)
- `[INVALID_INPUT]` for absolute paths or `..` traversal
- `Task not found: <taskId>`

---

### moe.report_blocked

Report a task as blocked: flips the task to `BLOCKED` and pages whoever can actually unblock it. With `resourceId`, first tries to acquire the shared resource — a free resource grants the lease and does **not** block. An explicit `blockedOnTaskIds` list is authoritative: ids mentioned only in `reason` do not become dependencies (including when the list is `[]`). Only when the list is omitted does legacy reason parsing select dependencies. The daemon auto-unblocks the task when every recorded dependency lands — and if every selected prerequisite has **already** landed, the task is not blocked at all (`dependenciesSatisfied: true`). A **non-resource** block reported by the assignee (or on an unassigned task) frees the seat: the worker goes `IDLE` and claims other work instead of idling on its own unblock; a third-party (workerId-less) block on an assigned task keeps the hold.

**Parameters:**
```typescript
{
  taskId: string,
  reason: string,                // required, ≤2000 chars; task-… ids parsed ONLY if blockedOnTaskIds is omitted
  needsFrom?: string,
  currentStepId?: string,
  workerId?: string,
  resourceId?: string,           // shared-resource block: grant-or-enqueue; keeps the seat parked (hold+idle)
  blockedOnTaskIds?: string[]    // explicit list wins (even []); stored ids preserved on repeats; filtered, deduped, capped at 20
}
```

**Notes:**
- **Task flip:** a task in an agent-claimable column (`PLANNING`/`WORKING`/`REVIEW`) flips to `BLOCKED`, recording `blockedReason`, `blockedResourceId` (when given), `blockedOnTaskIds` (when given or parsed), `blockedFromStatus` (the pre-block status to restore) and `blockedAt`. A `BLOCKED` task takes the repeat/update path below. Any other status (`BACKLOG`, `AWAITING_APPROVAL`, `DONE`, `ARCHIVED`) is **refused** with a thrown `-32002` / `INVALID_STATE` before any write, seat change or page: a human-gated row has nothing to park (no wrapper relaunches against it, no claim reaches it) — record a hold there with `moe.add_comment` or a task rail, or move the row with `moe.set_task_status` first. (It used to fall through silently: nothing written, yet the response claimed `workerStatus: "BLOCKED"` / "Worker marked as blocked" and `@governors` were paged with a 🚧 banner for a block that never happened.) `workerStatus` always reports the real status of the seat involved — the parked assignee's, else the caller's own, else `IDLE` — and the message says "Worker marked as blocked" only when a seat was actually flipped.
- **Task-dependency path** (`blockedOnTaskIds`): only ids that exist on the board are kept (supplied unknowns come back in `ignoredBlockedOnTaskIds`; for a legacy or observe task a missing id counts as satisfied anyway), the task's own id is never a dependency of itself, deduped, capped at 20. **Always pass `blockedOnTaskIds` explicitly**: the explicit list wins, even `[]`, so informational ids (such as a newly filed unrelated bug) in `reason` are never parsed or cycle-checked. **Only omission enables legacy parsing** of `task-…` ids from `reason` (case-insensitive, lowercased, boundary-anchored: `subtask-abcdef` never records `task-abcdef`). Both modes preserve stored ids on repeats: stored ∪ (supplied OR parsed), never replace or clear previous holds. Explicit `[]` suppresses new reason-derived dependencies; it does not clear stored ones. The moment every listed task counts as satisfied, judged with the blocked task as consumer by the rule `claim_next_task` applies to `dependsOn` (for a legacy or observe task: `DONE`/`ARCHIVED`, a missing/deleted id satisfied, and under a strict `settings.deliveryPolicy` a `DONE` task only once its required evidence is recorded; a `verified-local` task needs verified delivery even from an `ARCHIVED` prerequisite, CQ-V09), the daemon auto-unblocks: status → `blockedFromStatus`, all `blocked*` fields cleared, `TASK_UNBLOCKED` + a chat notice; the task returns **unassigned** unless a still-assigned hold's worker still exists, is not `DEAD` and still points at the task (then it returns to that worker). The check is event-driven (every task transition to DONE/ARCHIVED — `qa_approve`, `set_task_status`, archive, board moves), with a sweep backstop that repairs rows blocked before the daemon upgrade.
- **Input provenance:** both dependency-evaluating responses include `suppliedBlockedOnTaskIds` and `parsedBlockedOnTaskIds`: first-occurrence unique input candidates, before existence/self/cycle/cap/satisfaction filtering (supplied strings are trimmed and blanks removed; parsed ids are lowercased). Explicit mode has an empty parsed array; omission has an empty supplied array; explicit `[]` has both empty. These arrays are not persisted dependencies: `blockedOnTaskIds` is the actual recorded wait, with `ignoredBlockedOnTaskIds`, `droppedCycleBlockedOnTaskIds` and `satisfiedBlockedOnTaskIds` explaining filtering. A free-resource early return evaluates no dependencies and omits both provenance arrays; a queued resource uses the same selection as other blocks. Invalid explicit values (`null`, non-array or non-string entries) fail with `INVALID_INPUT` before any writes or pages.
- **Already-landed prerequisites (fresh flip only):** on a fresh flip, ids that are already `DONE`/`ARCHIVED` are **not** recorded (they come back in `satisfiedBlockedOnTaskIds`; judged exactly as the auto-unblock judges them, so under a strict `settings.deliveryPolicy` a `DONE` id still lacking its required check is recorded and the task blocks on it), and when EVERY candidate id is already landed (and no `resourceId` is involved) the task is **not blocked at all** — the call answers `{ blocked: false, dependenciesSatisfied: true, satisfiedBlockedOnTaskIds }` with `nextAction` → `moe.get_context` (read the prerequisites' evidence from `epicSiblings` and continue), writes nothing and pages nobody. Recording an instantly-satisfied list would be a claim-thrash livelock: flip → the next dependency scan restores it → the next worker claims → same wall → flip. The repeat/reason-update arm on an already-BLOCKED task deliberately keeps the union, satisfied ids included — that is the backfill path (store the DONE ids; the next dependency scan repairs the row).
- **Retried call (nobody re-paged):** a call on a row already `BLOCKED` with the same `reason` and resource, whose only additions are ids that have already landed (judged as above), is a retry, not a new block: a fresh flip filtered exactly those ids out, so re-sending the original call re-merges them. It pages nobody, re-marks no seat, re-alerts no cycle and answers `notified: { target: null, via: "suppressed-identical-repeat" }`. When it records nothing new (no id added, or only landed ids added to a wait that already holds ids) it writes nothing and answers `reasonUpdated: false`; landed ids on a row with no recorded wait are still stored (the backfill above) with `reasonUpdated: true`. A changed reason or resource, or a new unmet id, is a new block and pages as usual.
- **Dependency cycles:** an id from which the reporting task is already reachable over `dependsOn ∪ blockedOnTaskIds` (A waits on B, B waits on A — directly or transitively; edges out of `DONE`/`ARCHIVED` rows are not followed) is **dropped**, reported in `droppedCycleBlockedOnTaskIds`, explained in `warnings[]` (`DEPENDENCY_CYCLE: … (task-A → task-B → task-A)`), and alerted to `#governors` once (a retried call does not re-alert) — a cycle's members can never all reach DONE, so nothing could ever auto-unblock it.
- **Stale-block visibility** (sweep, `#governors`, once per block instance — visibility, not auto-park): a resource-less BLOCKED task draws a `blockedAt`-age alert when it has no `blockedOnTaskIds` and is past `blockedTimeoutMs` (nothing will auto-unblock it), when it is past `blockedTimeoutMs` and an unmet prerequisite is itself `BLOCKED`/`BACKLOG` (a cycle or a parked prerequisite — the line names each unmet id with its status), when it is past `blockedTimeoutMs` and an unmet prerequisite is `DONE` but withheld by a strict `settings.deliveryPolicy` (the line names the evidence it lacks, e.g. `task-P [DONE, missing required-check:<qualityGate>]`; no claim moves a `DONE` task, so it clears only once that evidence is recorded or the row is restored; a strict or malformed prerequisite reads `task-P [DONE, delivery evidence could not be judged: check settings.deliveryPolicy]`, so check `settings.executionProfile` and its `executionPolicySnapshot` too), or when it is dep-waiting past 2× `blockedTimeoutMs`. A block instance is the row's `blockedAt`: one page however often the row stops and starts qualifying, and a fresh page only once it is blocked again (a new `blockedAt`, or BLOCKED again after leaving it). A daemon restart reads the newest 1 MiB of `#governors` back, the window `chat_read` serves, so it re-pages a standing block only when the daemon's page for it has left that window or never landed.
- **Seat-freeing (non-resource blocks reported by the assignee, or on an unassigned task):** the block releases the seat — `assignedWorkerId → null`, the reporting worker → `IDLE` (its `currentTaskId` is only cleared when it actually points at this task). The response carries **no `nextAction`**: `sessionHandoff` tells the session to end so its wrapper can checkpoint the task, and the seat takes other work from a fresh wrapper pre-flight, never inside the same CLI. Safe because the wrapper checkpoints the task's files at block time (land-on-every-exit), so any worker can resume from the landed bytes; on unblock the task returns **unassigned** to its `blockedFromStatus`, claimable by anyone. The same write closes the freed seat's `running`/`reconciling` attempt (see **Close on hand-back** under Ownership & Ordering), so a later daemon restart has nothing of that seat's to park and cannot hold the unassigned row; a worker wrapper whose pinned attempt reads back `closed` at post-flight treats it as already finalized and keeps its claim loop going. A **resource** block keeps the old hold+idle semantics: the task stays assigned, the worker is marked `BLOCKED`, and the grant path returns the task to the same parked worker by design. A **third-party** block (no `workerId` — a `workerId` that is not the assignee is refused outright) on an **assigned** task keeps the hold too (`seatFreed: false`, worker → `BLOCKED`, `nextAction` → `wait_for_task`): freeing a live worker's seat from the outside would unassign the task under a running session, and the auto-unblock would then hand it to a second worker while the first is still editing the same files.
- **Resource path** (`resourceId` set): the daemon runs the `moe.acquire_resource` grant-or-enqueue FIRST — even for an **unassigned** task (operator/plugin flow; the queue entry's `workerId` falls back to the caller, then the assignee, then `"human"`), because without a queue entry the grant path could never auto-unblock the task. Capacity free → the lease is granted, the task is **not** blocked, and the call returns `{ granted: true, lease }` — proceed, then `moe.release_resource`. Busy → the task blocks as above with `blockedResourceId` set, and the grant path auto-unblocks it (status → `blockedFromStatus`) the moment the lease is granted. `resourceId` must match the resource-id shape (see `## Shared Resources`).
- Only the assigned worker may report a task blocked (`workerId` is auto-injected by the proxy); a `reason` is required and capped at 2000 chars.
- **Ping routing:** the daemon direct-mentions the **architect with the freshest `lastActivityAt` inside the 120s liveness window** (`isWorkerAlive` — so a `DEAD`/deregistered architect is never picked), resolving the role through `worker.teamId`, team role first, then the id prefix: a seat whose team has a `role` takes that role, so an `architect-…` seat on a `worker` team is never paged, and a seat whose team has no role (the launchers put every architect, worker and QA seat on one role-less project team) counts as an architect when its id starts with `architect-`. A seat with no team, or whose team no longer exists, is not paged. The blocked worker itself is excluded, so an architect blocked on its own PLANNING task cannot page itself into a dead end. Ties on `lastActivityAt` break to the lowest worker id, so routing is deterministic.
- With **no live architect**, the ping escalates to `@governors` instead.
- Channels: the task/general system copy stays unmentioned (it lands in `#general`, which already receives the mentioned copy — prefixing both would page the same person twice); `#general` gets the mentioned copy; `#architects` additionally gets it when an architect was found; `#governors` always receives the message — unmentioned when an architect was paged (visibility without being paged), mentioned when it *is* the escalation. Every post is best-effort: a chat failure never fails `report_blocked` or skips the `BLOCKED` update.
- `nextAction`: a seat-freed block (`seatFreed: true`) carries none. It answers `sessionHandoff` instead (end this session; never `moe.claim_next_task` or `moe.wait_for_task` inside it, because the next task needs a fresh wrapper pre-flight and baseline) and `blockResolution` (when the task auto-unblocks, or, with no `blockedOnTaskIds` recorded, the human escape via `moe.set_task_status` — a `moe.unblock_worker` cannot reach an unassigned task). An interactive claude seat whose wrapper loop relaunches it acts on the handoff itself through the `moe-account-switch` mod (see **Claude Account Rotation**), leased or not: it refuses `moe.claim_next_task`/`moe.wait_for_task`/`moe.chat_wait`/`moe.start_step` for the rest of the session, runs `/exit` 10 s after the main turn ends, and the wrapper relaunches the seat. A `dependenciesSatisfied` answer points at `moe.get_context` (continue). A third-party hold on an assigned task points at `moe.wait_for_task` for the still-assigned worker. A resource block deliberately gets **no `nextAction`**: the wrapper idles (`BLOCKED` suppresses relaunch) and the grant path auto-unblocks the task, so ending the session IS the correct next step — there is nothing to wait on in-session.
- **Every plan step already `COMPLETED`, no `resourceId`, and the task blocked out of `WORKING`**: the block still happens, but the response carries `warning: 'ALL_STEPS_COMPLETE: BLOCKED is a wait state, not a terminal — resolve the blocker and obtain valid task ownership before moe.complete_task with verification'`, and on a kept seat `nextAction` pointing at `moe.complete_task` (a freed seat gets the warning beside `sessionHandoff`). REVIEW/PLANNING-origin blocks never warn — `complete_task` is only legal from `WORKING` (a REVIEW-origin block always has all steps completed). Delivered work goes through `complete_task`; `BLOCKED` is never a finish line.
- Un-block routes: the resource grant path (auto), the task-dependency path (auto, all `blockedOnTaskIds` DONE/ARCHIVED; for a `verified-local` consumer each listed task instead needs retained verified delivery, and a missing id never counts, see **Strict dependent (CQ-V09)** under `moe.claim_next_task`), `moe.unblock_worker { resolveBlocks: true }`, or a human `set_task_status`. A bare `moe.unblock_worker` is **seat-only** — the worker goes `IDLE` but the task stays `BLOCKED` with its `blockedReason`. Ordinary releases (daemon restart purge, deregister, `release_task`) keep a `BLOCKED` task `BLOCKED` — the blocker is still there. The wrapper lands a checkpoint commit of the task's files on the BLOCKED exit, so a block never strands bytes.

**Returns:**
```typescript
// Resource path, capacity was free — lease granted, task NOT blocked:
{ success: true, taskId, taskStatus: TaskStatus /* unchanged */, granted: true, lease: ResourceLease, message }

// Every named prerequisite already DONE/ARCHIVED (verified-local consumer: retained verified delivery; a missing id never counts) (fresh flip, no resourceId) — task NOT blocked, nothing written, nobody paged:
{
  success: true, taskId, taskStatus: TaskStatus /* unchanged */,
  blocked: false, dependenciesSatisfied: true,
  suppliedBlockedOnTaskIds: string[],    // unique normalized supplied input, BEFORE filtering (empty in legacy mode)
  parsedBlockedOnTaskIds: string[],      // unique lowercased legacy input, BEFORE filtering (empty in explicit mode)
  satisfiedBlockedOnTaskIds: string[],   // selected prerequisites already satisfied, not informational reason ids
  alreadyBlocked: false, reasonUpdated: false,
  ignoredBlockedOnTaskIds?: string[], droppedCycleBlockedOnTaskIds?: string[], warnings?: string[],
  workerStatus: WorkerStatus,
  notified: { target: null, via: "not-blocked-dependencies-satisfied" },
  message: string,
  nextAction: { tool: "moe.get_context", args: { taskId, workerId? }, reason, recommendedSkill? }  // read the prerequisites' evidence from epicSiblings and continue
}

// Blocked:
{
  success: true,
  taskId: string,
  taskStatus: "BLOCKED" | TaskStatus, // "BLOCKED" when flipped; unchanged for non-flippable statuses
  resourceId?: string,                // echoed when resourceId was passed …
  granted?: false,                    // … along with the failed-grant marker
  suppliedBlockedOnTaskIds: string[], // unique normalized supplied input, BEFORE filtering (empty in legacy mode)
  parsedBlockedOnTaskIds: string[],   // unique lowercased legacy input, BEFORE filtering (empty in explicit mode)
  blockedOnTaskIds?: string[],        // actual wait: filtered stored ∪ (supplied OR parsed); fresh flips omit satisfied ids, repeats keep stored ids
  satisfiedBlockedOnTaskIds?: string[], // fresh flip only: named ids already satisfied (DONE/ARCHIVED, or retained verified delivery for a verified-local consumer, where a missing id never counts; judged as the auto-unblock judges them), NOT recorded (the block stands on the unmet ones)
  ignoredBlockedOnTaskIds?: string[], // explicitly supplied ids that don't exist on the board — dropped, not an error (parsed strays are skipped silently)
  droppedCycleBlockedOnTaskIds?: string[], // ids dropped because recording them would close a dependency cycle (also warned + alerted to #governors)
  warnings?: string[],                // "DEPENDENCY_CYCLE: <id> was NOT recorded — … (task-A → task-B → task-A) …"
  seatFreed?: boolean,                // present on a fresh flip: true = assignee/unassigned non-resource block released the seat; false = resource block or third-party block kept it
  workerStatus: "IDLE" | "BLOCKED",   // IDLE when the seat was freed; BLOCKED for resource blocks and third-party holds (hold+idle)
  notified: {
    target: string | null,            // architect worker id, or "@governors"; null when a retried call paged nobody
    via: "freshest-live-architect" | "governors-fallback" | "suppressed-identical-repeat"
  },
  message: string,                    // names who was pinged
  warning?: string,                   // "ALL_STEPS_COMPLETE: …" when every step is COMPLETED, no resourceId, and the block originated from WORKING
  sessionHandoff?: { action: "END_SESSION", taskId, workerId, reason }, // seat freed and its worker holds no other task: end this session so the wrapper checkpoints the task; the next task needs a fresh wrapper pre-flight
  blockResolution?: string,           // seat freed: when the task auto-unblocks (naming the recorded blockedOnTaskIds, and any DONE one still withheld by settings.deliveryPolicy), or, with none recorded, the human escape via moe.set_task_status
  nextAction?: { tool: "moe.wait_for_task" | "moe.complete_task", ... }  // kept seat only: wait_for_task on a third-party hold (the assignee waits on its own unblock); complete_task alongside the ALL_STEPS_COMPLETE warning; absent on a freed seat and on resource blocks
}
```

---

### moe.propose_rail

Create a rail change proposal and store it in `.moe/proposals/`.

**Parameters:**
```typescript
{
  taskId: string,
  proposalType: "ADD_RAIL" | "MODIFY_RAIL" | "REMOVE_RAIL",
  targetScope: "GLOBAL" | "EPIC" | "TASK",
  currentValue?: string,
  proposedValue: string,
  reason: string,
  workerId?: string // Caller worker ID (auto-injected by proxy)
}
```

A supplied nonempty `workerId` is recorded as `proposal.workerId`, even when it differs from the task assignee. An omitted or empty caller ID falls back to the task assignee, then `'unknown'` if unassigned. Existing proposal records are not rewritten.

`currentValue` is required for `MODIFY_RAIL` and `REMOVE_RAIL` and must match one stored rail, exactly or up to trailing whitespace. For `GLOBAL` it is looked up in `globalRails.customRules`, `forbiddenPatterns` and `requiredPatterns` (the two lists `moe.submit_plan` enforces): exactly one list must hold it, and approval re-resolves it and edits that list. `ADD_RAIL` on `GLOBAL` appends to `customRules`. `EPIC` and `TASK` proposals edit `epicRails` and `taskRails`, which `moe.submit_plan` does not enforce, so they cannot lift a rail refusal. A value in no list is refused `NOT_FOUND` (`Rail not found for proposal …`), and one held by two lists or matching two entries `INVALID_INPUT` (`Ambiguous rail match for proposal …`); neither writes a proposal.

**Returns:**
```typescript
{ success: true, proposalId, status: "PENDING", message }
```

---

### moe.list_tasks

List tasks for an epic (optionally filtered by status).

**Parameters:**
```typescript
{
  epicId?: string,
  status?: string[],
  ids?: string[],            // only these 1 to 50 tasks, by full or short id ("task-1a2b3c4d"); see note
  includeArchived?: boolean, // default: false — see note
  limit?: number,  // default: 100, max: 500
  offset?: number  // default: 0
}
```

**ARCHIVED tasks are hidden by default** so shelved tickets stay out of agent
context. They are returned only when `includeArchived: true` or when `ARCHIVED`
is named in the `status` filter. `counts.archived` always reflects the true
total regardless, so the existence of archived tickets is never hidden.

**`ids`** returns the summaries of the named tasks in one call: the state, assignee,
dependencies and step counts of a few rows, without one `moe.get_context` each and
without reading `.moe/tasks` files. A named task is returned when it is ARCHIVED
too. An id that names no task is listed in `idsMissing`; a short id that several
tasks share, or anything but 1 to 50 strings, is refused `INVALID_INPUT`. `epicId`
and `status` still filter the named tasks when given.

**Returns:**
```typescript
{
  epicId: string | null,
  epicTitle: string | null,
  idsMissing?: string[],        // with `ids`: the names that matched no task
  tasks: Array<{
    id, epicId, title, status, priority, order,
    assignedWorkerId, hasWorker, reopenCount, hasPendingQuestion,
    definitionOfDoneCount, planStepCount, completedStepCount,
    blockedOnTaskIds?: string[],  // BLOCKED rows: the tasks this row waits on (auto-unblocks when the dependency gate counts all as satisfied)
    dependsOnUnmet?: number       // count of dependsOn targets the dependency gate does not yet count as satisfied for this row (CQ-V09) — why a row isn't offered to WORKING claims
  }>,
  counts: { backlog, inProgress, review, done },
  pagination: { limit, offset, returned, total, hasMore }
}
```

**Note:** counts only include WORKING for `inProgress`.

---

### moe.search_tasks

Search tasks by query and filters with relevance ranking.

**Parameters:**
```typescript
{
  query?: string,           // Search query (searches title and description)
  scope?: 'summary' | 'record', // default: 'summary'. 'record' also searches the rest of each task record
  filters?: {
    status?: string,        // Filter by task status
    statuses?: string[],    // Filter by any of these statuses, e.g. the open rows: ["PLANNING", "AWAITING_APPROVAL", "WORKING", "REVIEW", "BLOCKED"]
    epicId?: string,        // Filter by epic ID
    assignedWorkerId?: string  // Filter by assigned worker ID
  },
  includeArchived?: boolean, // default: false — ARCHIVED excluded unless set, or a status filter names ARCHIVED
  limit?: number,           // Maximum results (default: 20, max: 200)
  detail?: 'summary' | 'full', // default: 'summary'
  maxDescriptionChars?: number // summary preview budget (default: 240, max: 2000)
}
```

**Returns:**
```typescript
{
  tasks: TaskSummary[] | Task[], // summaries by default; full tasks only with detail: 'full'
  totalMatches: number,     // Matching tasks before limit
  query: string | null,     // The search query used
  filters: object,          // Filters that were applied
  detail: 'summary' | 'full',
  scope: 'summary' | 'record'
}
```

**Notes:**
- `scope: "record"` also searches the task id, `definitionOfDone`, `taskRails`, every plan step (description, amended description, note, affected, new and modified files), comments (id, author, text), `completionSummary`, `reviewSummary`, `reopenReason`, `blockedReason`, `dependsOn`, `blockedOnTaskIds`, `filesModified` and the verification command. In summary detail each hit then carries `matchedIn` (up to 3 places, for example `implementationPlan[1].affectedFiles` or `comments[comment-…]`) and one `snippet` of at most 162 characters around the first match. Use it for "which tasks touch this file" or "where is this comment" in place of reading `.moe/tasks` files; read one part of a hit with `moe.get_context { taskId, sections }`
- Title matches are weighted 2x higher than description matches
- Results are sorted by relevance score (highest first)
- Filters are applied before search query
- Default `summary` responses omit full descriptions, DoD, comments, and plans. Use `detail: 'full'` only when necessary.
- `detail: 'full'` serves plan steps as `moe.get_context` does, in `implementationPlan` and in `priorAttempt.implementationPlan`: an amended step's `description` is its effective text, and `originalDescription` holds the text as first planned.
- If no query is provided, returns filtered tasks up to limit

---

### moe.get_next_task

Return the next BACKLOG task by order.

**Parameters:**
```typescript
{
  epicId?: string,
  detail?: 'summary' | 'full', // default: 'summary'
  maxDescriptionChars?: number // summary preview budget (default: 240, max: 2000)
}
```

**Returns:**
```typescript
{
  hasNext: boolean,
  detail?: 'summary' | 'full',
  task?: TaskSummary | { id, title, description, definitionOfDone }
}
```

---

### moe.claim_next_task

Claim a task: by id (`taskId`) or the next prioritized task matching `statuses`. Assigns `assignedWorkerId` if provided.

**Agent-claimable columns only:** `statuses` must be a subset of `PLANNING` (architect) / `WORKING` (worker) / `REVIEW` (qa) — matching the launcher status maps in `scripts/moe-agent.{ps1,sh}`. Any other value (`BACKLOG`, `AWAITING_APPROVAL`, `BLOCKED`, `DONE`, `ARCHIVED`) is rejected with `INVALID_INPUT`: those columns are human-gated (or, for `BLOCKED`, waiting on an external blocker) with no agent tool surface, so a claim there could only wedge the worker (assignment succeeds, status never transitions, `start_step`/`submit_plan`/`qa_*` all reject). This applies to explicit `taskId` claims too. To move a task out of a human-gated column, a human or governor uses `set_task_status`. The same restriction applies to `wait_for_task`'s `statuses`.

**Parameters:**
```typescript
{
  statuses: string[],              // subset of PLANNING | WORKING | REVIEW
  epicId?: string,
  workerId?: string,
  workerType?: string,             // the seat's CLI: CLAUDE | CODEX | GEMINI | GROK | COPILOT (see "Reported worker type")
  replaceExisting?: boolean,       // Take over from existing worker
  taskId?: string,                 // Claim this specific task (must be in one of `statuses`)
  preferAdjacentInEpic?: boolean,  // default: true — among equal priorities, rank the worker's last epic first
  processStartedAt?: string,       // runner process start time, recorded verbatim on the attempt (send with `host`)
  host?: string,                   // host the runner process runs on, recorded verbatim (send with `processStartedAt`)
  executionRoute?: 'vm',           // only a Moe VM-route wrapper sends it (see "Execution route")
  acceptsAccountSwitch?: boolean   // set only by the moe-account-switch session mod; never by an agent (see "Account switch")
}
```

When `taskId` is provided the priority/order ranking is bypassed — you get the named task or an error. The task must be in one of the requested `statuses`; if it's already assigned to someone else, pass `replaceExisting: true` to take over. Re-claiming a task already assigned to YOU is always allowed (resume path) and needs no `replaceExisting`.

**Dependency gating (WORKING claims only):** a task whose `dependsOn` targets do not all count as satisfied (for a legacy or observe dependent: `DONE`, with the evidence below, or `ARCHIVED`) is excluded from `WORKING`-status claims — it is not offered for execution until its prerequisites land, and an explicit-`taskId` claim of such a task is refused too (re-claiming a task you already hold stays allowed — the resume path). `PLANNING` (and `REVIEW`) claims are unaffected: a task may be planned before its prerequisites finish. For a legacy or observe dependent a missing/deleted id counts as satisfied, so a removed prerequisite can never wedge it. **Delivery evidence:** under a strict `settings.deliveryPolicy` a `DONE` prerequisite counts only with the evidence that policy requires of it, judged by the same rule as `moe.qa_approve` (for a DONE task: a runner-observed exit-0 `CheckRun` of the required `qualityGate` on its current candidate's own tree). Until that is recorded its dependents stay withheld, and an explicit-`taskId` claim is refused with a thrown `-32003` / `DEPENDENCY_EVIDENCE_MISSING` before any write: `context` is `{ taskId, prerequisiteTaskId, missingEvidence }`, where `missingEvidence` is a token array such as `["required-check:node gate.cjs"]`, and because `context` does not cross the MCP wire the message names the prerequisite and each token with its reason. A prerequisite that has not reached `DONE` keeps the plain `NOT_ALLOWED` unmet-dependencies refusal, which comes first and lists only such ids; an unrecognised `deliveryPolicy` withholds the dependents of every DONE prerequisite and refuses such an explicit claim with `INVALID_INPUT`. Likewise a `DONE` prerequisite withholds its dependents when its snapshot or the live `executionProfile` is malformed, and an explicit claim of such a dependent is refused with `INVALID_INPUT`. A `DONE` prerequisite whose effective execution profile is `verified-local` does so with `EXECUTION_PROFILE_NOT_READY` only while the daemon's held readiness is not ready; once it is ready, that prerequisite counts with the evidence `moe.qa_approve` requires of it, else `DEPENDENCY_EVIDENCE_MISSING` as above. Neither the `INVALID_INPUT` nor the `EXECUTION_PROFILE_NOT_READY` refusal names the prerequisite; `dependsOnUnmet` does, and `moe.report_blocked { blockedOnTaskIds }` records it as unmet. For a legacy or observe dependent `ARCHIVED` still counts as satisfied, and under the default `legacy` policy a legacy or observe prerequisite needs nothing more. **Strict dependent (CQ-V09).** A dependent whose own effective execution profile is `verified-local` is judged by `dependencyShortfall` (`state/dependencyUnblock.ts`) instead: a missing prerequisite is unmet (`prerequisite-missing`), and a `DONE` or `ARCHIVED` one counts only with a `verified-local` snapshot of its own (else `verified-local-snapshot`), `approve` as the last review on its current candidate (else `approved-review`), a delivery receipt for that candidate when it is `ARCHIVED` (else `delivery-receipt`), and nothing missing under `moe.qa_approve`'s evidence rule. A `DONE` prerequisite lacking evidence draws `DEPENDENCY_EVIDENCE_MISSING` as above; any other unmet one is listed in the `NOT_ALLOWED` refusal with its status and missing tokens. Admission runs first, so while `verified-local` is unavailable an explicit claim of a strict dependent is refused `EXECUTION_PROFILE_NOT_READY` before this gate, and no prerequisite can satisfy one (a `verified-local` prerequisite's evidence cannot be judged). `moe.list_tasks` rows carry `dependsOnUnmet` so a withheld row is explainable, and `moe.set_task_dependencies` (architect/governor) edits a mis-declared list. This gate *prevents* build-order blocks; a dependency discovered mid-flight goes through `moe.report_blocked { blockedOnTaskIds }` instead, which the same auto-unblock machinery clears.

**One task per worker:** a worker already holding an active task (PLANNING/WORKING/REVIEW/BLOCKED) cannot claim another — the call returns `{ hasNext: false, alreadyAssigned: { taskId, title, status } }` with a `nextAction` pointing back at the held task (`get_context`). Finish it (`submit_plan` / `complete_task` / `qa_approve` / `qa_reject`) or `release_task` it first. This also applies to explicit `taskId` claims of a different task.

**Finalizing hold:** a worker that still holds an execution attempt in the `finalizing` phase cannot claim its next task — the call is **refused with a thrown `-32002` / `ATTEMPT_FINALIZING`** (not a `hasNext: false` answer), raised beside the one-task-per-worker check and before any ranking or assignment write, so a refused claim never changes an owner. `complete_task` leaves that attempt open on purpose: the wrapper only lands the bytes after the CLI exits, so starting task B now would open a second attempt across the first. The refusal is retryable, not fatal (`context.retryable: true`; over the wire, key on `codeName`), and `moe.finalize_attempt` is what clears it (so does its runner's `moe.deregister_worker`, and the other ends `moe.finalize_attempt` lists under **Every end of a finalizing attempt**). This part of the hold is scoped to the calling worker; the task-scoped part follows.

**Account switch** (see **Claude Account Rotation**): with `acceptsAccountSwitch: true` and a `workerId`, a seat holding no task whose Claude account must switch gets `{ hasNext: false, accountSwitch }` (the shape of `moe.complete_step`'s) in place of a claim, by `taskId` or ranked. This answer comes after the governor redirect, `alreadyAssigned` (a seat holding a task, its resume included, is never switched here) and the caller's own `ATTEMPT_FINALIZING` refusal, and before any ranking, eligibility check or assignment write. It claims nothing: no assignment, no attempt and no worker change. It carries no `nextAction`, since a claim or wait hint would put the next task on the spent account. The `instruction` reads "ACCOUNT-SWITCH: …. Claim nothing more and end your turn now: Moe restarts this seat on <account>, and the new session claims the next task." The architect ends its turn, the mod ends the session, and the wrapper relaunches the seat on `to`, whose pre-flight claim takes the next task. A call without the flag (the wrapper's pre-flight claim, headless seats, the IDE) is unchanged, as is a seat with no lease or no other eligible account.

**Finalizing hold on the task:** no seat other than the attempt's own worker may claim a task whose attempt is `finalizing` — until the landing is acknowledged, the row belongs to it. An explicit-`taskId` claim is **refused with a thrown `-32002` / `ATTEMPT_FINALIZING`** right after the needs-human-review check and before the dependency gate, any eviction or any assignment write, so a refused claim writes nothing. Its `context` is `{ attemptId, generation, taskId, workerId, retryable: true }` with `workerId` naming the attempt's holder, and the message tells the caller to retry after that worker's runner calls `moe.finalize_attempt`. A caller without a `workerId` counts as another seat. The ranked pool **skips** such a row instead of refusing it (the wrappers claim only through the pool, where a thrown refusal would read as a dead daemon), and `moe.wait_for_task` skips it by the same predicate. The hold ends when the runner calls `moe.finalize_attempt`, when its runner's `moe.deregister_worker` closes the attempt, or when a governor or human closes an abandoned boundary with `moe.finalize_attempt { taskId, attemptId, generation, outcome: 'failed' }` (its **Escape for a runner that is gone** note says how to find one); its **Every end of a finalizing attempt** note lists the rest — never an idle signal. An interactive (TUI) seat's row therefore stays held until its operator closes the CLI and the wrapper finalizes. This hold is what keeps the runner's fenced `moe.record_candidate` and `moe.finalize_attempt` current through its post-flight: a QA claim used to close the finalizing attempt and open its own generation, so the runner's `moe.record_candidate` was refused as `ATTEMPT_SUPERSEDED`, its `moe.finalize_attempt` found the attempt already closed, and `moe.qa_approve`'s hold was gone. A `running` or `reconciling` leftover on an unassigned row is still closed by the next claim, and a finalizing record without a usable identity (a blank id, task or worker, or a bad generation) holds nothing and is closed the same way.

**Reconciling hold:** an explicit-`taskId` claim of a task whose attempt a daemon restart parked in `reconciling` is **refused with a thrown `-32002` / `ATTEMPT_RECONCILING`** while that task is still assigned to the attempt's worker: its runner may be moments from `moe.reattach_attempt`, and handing the row to anyone else would start a second execution of live work. Like the finalizing hold on the task, it is scoped by task, not by caller, and the holder itself is exempt. It is checked right after the missing-task check (a missing row answers `TASK_NOT_FOUND` first) and before any other eligibility check or write. A reconciling attempt on a row that is **unassigned or assigned to a different worker** holds nothing, so the claim falls through to the ordinary checks: an unassigned row is claimed, its leftover attempt is closed and the successor generation opened — exactly what a ranked claim does — and a row a live worker holds is refused as assigned (`NOT_ALLOWED`). The ranked pool never offers a held row, because its still-assigned owner is spared by the startup purge.

**Execution profile admission:** an explicit-`taskId` claim of a task whose effective execution profile is `verified-local` (a stored `verified-local` `executionPolicySnapshot` of any version or revision, or a live `settings.executionProfile: "verified-local"`) is **refused with a thrown `-32003` / `EXECUTION_PROFILE_NOT_READY`** before any write, in every claimable column, only while the daemon's held readiness is not ready. There is no `workerId` or resume exemption: an own-seat resume also checks the snapshot of the caller's own open attempt. The ranked pool skips strict rows while readiness is not ready; once ready, the execution route check below still applies. A malformed snapshot or setting is refused `INVALID_INPUT` on an explicit claim and skipped by the ranked pool, so a malformed `executionProfile` empties every pool and only an explicit claim names why. A claim that opens an attempt records `executionPolicySnapshot` on it from daemon state, never from claim arguments; an own-seat resume adopts the open attempt with its original snapshot, and a successor attempt records a fresh one (see [`docs/SCHEMA.md`](SCHEMA.md)). A seat that already holds a task that has since become strict still gets `alreadyAssigned` from a ranked claim; its explicit re-claim is refused with the concrete `EXECUTION_PROFILE_NOT_READY` only while the daemon's held readiness is not ready. The wrapper's resume relaunches stay bounded by `MOE_RESUME_MAX_ATTEMPTS`, and `moe.release_task` frees the seat.

**Execution route (optional):** `executionRoute` takes one value, `"vm"`. Only a wrapper that runs the seat's `WORKING` or `REVIEW` session in a Moe VM (CQ-M07m/n) sends it; every other caller omits it. Any other supplied value (`"host"`, `"VM"`, `""`, `null`, a number, an object) is refused `-32602` / `INVALID_INPUT` naming `executionRoute`, right after the runner-identity check and before any write. The marker can only refuse, and it is not authentication: it guards against an accidental host run (an older wrapper, a hand-run CLI). A `WORKING` or `REVIEW` task whose execution is strict under **Execution profile admission** (its effective profile is `verified-local`, or, on an own-seat resume, the caller's own open attempt recorded a `verified-local` snapshot) is refused to every claim without `executionRoute: "vm"`. An explicit-`taskId` claim, including one with no `workerId` and the own seat's resume, gets a thrown `-32003` / `EXECUTION_ROUTE_REQUIRED` before any write. Its message reads `[EXECUTION_ROUTE_REQUIRED] Task <id> runs under verified-local: only a VM-route seat may claim it in <status> …`, `error.data.codeName` is `EXECUTION_ROUTE_REQUIRED`, and its `context` (`{ taskId, status, executionProfile, requiredRoute }`) stays in the daemon. The ranked pool skips such a row instead. The route check runs after readiness, so the marker never satisfies or skips readiness or any other check: while `verified-local` is not ready, every claim of such a row is refused `EXECUTION_PROFILE_NOT_READY` first, with or without the marker, and `EXECUTION_ROUTE_REQUIRED` can fire only once readiness holds. A marked claim still meets the dependency gate and the finalizing hold. `PLANNING` rows (architects stay on the host) and legacy or observe rows never need the marker, and a marked claim of one is admitted exactly as an unmarked one. The `moe.wait_for_task` hints this tool answers with (no claimable task, or every candidate taken) carry `executionRoute: "vm"` in `args` only when the claim sent it, so a seat that follows the hint waits marked; an unmarked claim's hint has no `executionRoute` key.

**Runner process identity (optional, both or neither):** a runner may send `processStartedAt` and `host` — the identity of the process it is about to run its CLI in — and the claim records them **verbatim** on the attempt it opens. That is the only place they ever come from: the daemon never probes a process and never derives, defaults or normalises either value, and it never reads them as evidence that anything is alive. They exist so that a later `moe.reattach_attempt` can match the attempt a daemon restart parked against the process that opened it, comparing both as **exact strings** (see that tool). Rules: both or neither — a half identity would record something no reattach could reproduce, since both are compared — and each must be a non-blank string with no control characters, at most 200 characters for `processStartedAt` and 255 for `host`. A supplied-but-malformed value (blank, `null`, a non-string, over-long, or one of the pair without the other) is **refused** with `-32602` / `INVALID_INPUT` naming the field, before any eligibility check, assignment write or attempt open, so a refused claim assigns nobody. Refusing rather than silently dropping is deliberate: a dropped value reads as a successful claim and costs the seat its reattachability hours later, at a restart, with nothing in the log. **Omitting both is fully supported** and is what every non-runner caller does (the IDE board, `scripts/moe-call.sh`, older wrappers): the claim takes exactly the path it always did and writes the same attempt record, byte for byte — that attempt is simply unmatchable by `moe.reattach_attempt`, by design. A **resume never rewrites** what is already recorded: re-claiming a task you already hold adopts the open attempt as it stands, whatever identity the resuming claim presents, so no second process can re-point a live execution at itself. The shipped wrappers (`scripts/moe-agent.{sh,ps1}`) send the pair on every claim they make, including a resume: `processStartedAt` is `<wrapper pid>@<process start token>` (sh: `/proc/<pid>/stat` starttime, else `ps` lstart; ps1: the process `StartTime` in UTC ticks) and `host` the lowercased host name, computed once per wrapper process — the wrapper, not the CLI, because it outlives every CLI respawn. A wrapper that cannot determine both sends neither and says so in one `[WARN]`. An architect, QA or governor seat also hands the pair to its CLI as `MOE_RUNNER_PROCESS_STARTED_AT` and `MOE_RUNNER_HOST`, and `moe-proxy` adds both, verbatim, to every `moe.claim_next_task` that names neither key, so a task that CLI claims inside its own session (an interactive architect plans up to `MOE_ARCHITECT_TASKS_PER_SESSION` per launch) is as reattachable as one the wrapper claimed. A worker seat never gets them, and the wrapper unsets both so an outer seat's values cannot leak in: an identity on a worker's attempt tells `moe.complete_task` that a wrapper will land and close it, and a worker's wrapper finalizes only the attempt its own claim opened. A respawned wrapper is a different process and cannot reattach an attempt its predecessor opened; see `moe.heartbeat` for how the wrappers react to a parked attempt.

**Reported worker type (optional):** `workerType` names the CLI the seat runs, so the worker record (`list_workers`, `chat_who`) shows what is really behind it. Names are exact and case-sensitive: `CLAUDE`, `CODEX`, `GEMINI`, `GROK` or `COPILOT`. Any other supplied value (another case, an unknown name, blank, `null`, a non-string) is recorded as `CLAUDE` and **never refused**; the input schema carries no enum for the same reason. Omitted means "not reported": a record this claim creates is `CLAUDE`, and an existing record keeps its type. A claim that passes input validation refreshes an **existing** record **before** it answers, so the type is recorded on a claim, a resume, `alreadyAssigned`, no work, the governor redirect, and a claim refused after validation (an explicit-`taskId` refusal, a hold). The refresh changes only `type`: never the assignment, attempt, status or `lastActivityAt` (it is not presence), and it writes only when the value changes, because idle wrappers poll this tool. It never creates a record: auto-registration still happens only on a successful claim, so a denied or empty claim from an unknown seat leaves no worker behind. A claim refused for its input (missing or non-claimable `statuses`, a malformed runner identity, an unloaded project) writes nothing, type included. A failed type write is logged and does not fail the claim. The field is informational only: it is unauthenticated, any caller can report any value, and nothing is gated on it.

**BLOCKED hold:** when the held task is `BLOCKED`, `alreadyAssigned` additionally carries `blockedReason`, `blockedResourceId` and `blockedOnTaskIds` (each present only when set on the task), and the `get_context` hint is replaced (`blockedHoldGuidance` in `util/claimEligibility.ts`; `moe.wait_for_task` returns the same refusal). A resource hold (`blockedResourceId` set) answers `sessionHandoff: { action: "END_SESSION", taskId, workerId, reason }` and no `nextAction`: save the handoff and end the session; the task, the seat and its queue entry stay for the grant. Any other BLOCKED hold's `nextAction` is `moe.report_blocked`, its args carrying the existing `blockedReason` and `blockedOnTaskIds`: confirm the blocker still applies (if it is resolved, refresh `moe.get_context` instead), then acknowledge it as the assignee, which frees the seat, keeps the task BLOCKED and answers the same `END_SESSION` handoff. Never re-enter `wait_for_task` hoping for different work (nothing else is claimable while the hold stands). Note that an assignee-reported **non-resource** `report_blocked` frees the seat at report time, so a BLOCKED hold is the resource-block (hold+idle) shape or a third-party (workerId-less) block on an assigned task — an assignee-reported non-resource BLOCKED task is unassigned and simply not offered. A BLOCKED hold is not resumable work — the wrapper reads this status and suppresses the CLI relaunch entirely; a live session should end rather than spin. A set `blockedResourceId` means the daemon auto-unblocks the task the moment its lease is granted (see `## Shared Resources`); a set `blockedOnTaskIds` means it auto-unblocks when every listed task is DONE/ARCHIVED (for a `verified-local` consumer, when each has retained verified delivery: a missing id never counts, see **Strict dependent (CQ-V09)** under **Dependency gating**); neither set means the block needs a human (`moe.unblock_worker { resolveBlocks: true }` / `set_task_status` — a bare `unblock_worker` only frees the seat). Before idling on a BLOCKED hold the wrapper lands any lingering baseline for the held task as a recovery checkpoint (`MOE_CHECKPOINT_RECOVERED`), so a blocked task's files reach the branch with no CLI launched.

**Workspace (WT-01):** `workspace: { mode, path, branch, target }` rides beside `attemptId` and `generation`, so it is present exactly when the claim names a worker and opens or adopts an attempt, and absent on a claim with no `workerId` and on `hasNext: false`. It is the attempt's `resolveAttemptWorkspace` projection (`AttemptWorkspace`, [`docs/SCHEMA.md`](SCHEMA.md)) and is never read from claim arguments. Only a `WORKING` claim made while `settings.worktreeMode` resolves to `'on'` (`resolveWorktreeMode`: unset resolves to `'on'` when `qualityGate` is non-blank after trim, else `'off'`) records `mode: 'worktree'`: `path` is `<projectPath>/.worktrees/<taskId>`, `branch` is `moe/task/<taskId>`, and `target` is the trimmed `settings.consolidationBranch` when that is a non-blank literal containing none of `*`, `?` or `[`, else `'main'`. Every other claim records `mode: 'shared'`: `path` is the project path, `branch` and `target` are `null`. `mode` and `path` are pinned on the attempt when the claim opens it, so a resume never switches the checkout; `target` is not stored and follows the live setting.

Candidates rank by priority first, the same order `wait_for_task` uses, so a higher-priority task in any epic wins. With `preferAdjacentInEpic` on (default), candidates in the caller's currently-recorded epic (or explicit `epicId`) then rank ahead of other epics within one priority, before `order`. A worker waking from `wait_for_task` thus picks up the next adjacent task instead of jumping to an unrelated epic of the same priority.

**Returns:**
```typescript
{
  hasNext: boolean,
  task?: {
    id,
    epicId,
    title,
    status,
    priority,
    assignedWorkerId,
    reopenCount,
    reopenReason,
    rejectionDetails,
    roleChannelId,
    generalChannelId,
    priorHandoffCount: number       // 0 when no prior handoffs
  },
  attemptId?: string,               // the execution attempt this claim opened or adopted (beside `task`, never inside it)
  generation?: number,              // that attempt's fencing token
  workspace?: { mode: 'shared' | 'worktree', path: string, branch: string | null, target: string | null },  // see Workspace (WT-01)
  reopenWarning?: string,
  chatHint?: string,
  handoffHint?: string,             // present when priorHandoffs exist
  staleHandoffDiskState?: true,     // the tree moved since the newest handoff was written
  fileCollision?: Array<{ task: string, files: string[], liveAssignee?: string }>,  // advisory only
  launch?: {                        // WORKING/REVIEW task with a tier and settings.routing not disabled;
    tier: 'light' | 'standard' | 'heavy',  // also on the alreadyAssigned answer (resume relaunch)
    effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max',  // always an allowed level; a qa seat gets at least settings.routing.qa.effort (default xhigh)
    model: string,                  // claude seats: task.model, else settings.routing.<tier>.model, else the default; a qa seat: settings.routing.qa.model when set and allowed for the tier
    codex: { model: string, effort } // Codex uses task.codexModel or the tier default. QA may override with qa.codexModel.
                                     // Its effort never takes the docs/tests-only low/medium: tier minimum or more
  },
  alreadyAssigned?: {               // hasNext: false — you already hold an active task
    taskId: string,
    title: string,
    status: TaskStatus,
    blockedReason?: string,         // BLOCKED holds only
    blockedResourceId?: string,     // BLOCKED holds only; set = auto-unblocks on lease grant
    blockedOnTaskIds?: string[]     // BLOCKED holds only; set = auto-unblocks when all are DONE/ARCHIVED (verified-local consumer: retained verified delivery; a missing id never counts)
  },
  code?: "NO_TEAM_MEMBERSHIP",      // hasNext: false — the solo epic+status rule emptied the pool (see **No team membership**)
  sessionHandoff?: { action: "END_SESSION", taskId?, workerId, reason },  // resource-BLOCKED hold (taskId set), or NO_TEAM_MEMBERSHIP for an architect, worker or qa seat (no taskId): end this session
  accountSwitch?: { from, to, fromPeakPercent, switchAtPercent, reason, instruction },  // hasNext: false — acceptsAccountSwitch only (see **Account switch**): end your turn
  nextAction?: {                    // absent on a resource-BLOCKED hold, on a seat's NO_TEAM_MEMBERSHIP and on an account switch
    tool: 'moe.get_context' | 'moe.get_handoff_history' | 'moe.wait_for_task' | 'moe.enter_governance' | 'moe.report_blocked' | 'moe.join_team',  // report_blocked = non-resource BLOCKED hold (see above); join_team = NO_TEAM_MEMBERSHIP for a governor or role-less caller
    args: object,
    reason: string,
    recommendedSkill?: { name: string, reason: string }
  }
}
```

**Notes:**
- On first claim the daemon stamps `task.metrics.firstClaimAt` (idempotent).
- A `WORKING` claim that opens a new `verified-local` attempt sets the steps an earlier attempt completed back to `PENDING`, unless `task.landingRetry` is set (**New attempt** under `moe.complete_task`). A resume and every other claim leave the plan as it is.
- `fileCollision[]` is populated when the claimed task's normalized `affectedFiles` overlap with any other `WORKING` task — advisory only, the claim still succeeds, and a heads-up is posted to `#workers`. An entry whose peer task is assigned to a registered, non-DEAD worker carries `liveAssignee`, that worker's id. This is the claim path's own claimability predicate, so a quiet seat is still live; unassigned peers, and peers held by a missing or DEAD seat, carry none. When at least one peer is live, the heads-up `@mention`s each live assignee and the claimer, which wakes their `chat_wait`, and lists the live peers before the dormant ones; a heads-up with only dormant peers mentions nobody. In worktree mode no heads-up is posted at all, so no seat is paged, when the claimer's attempt and every live peer's open attempt have `workspaceMode` `worktree`: each task edits its own `.worktrees/<taskId>`, overlapping hunks meet at landing, and a true conflict parks the bytes on a rescue ref and routes the row back. A live peer with no open attempt, or a `shared` or legacy one, and any claimer that is not in a worktree keep the heads-up described above, except that a REVIEW or PLANNING claim posts none while `settings.worktreeMode` resolves to `'on'` (that seat works in the control checkout, which lands nothing; an invalid `worktreeMode` value keeps the heads-up), and `fileCollision` itself is the same in every case. File names in the heads-up are code-quoted. A failure computing collisions never fails the claim: it is logged, and the response omits `fileCollision`. Files matching `settings.appendOnlyFiles` (default `["CHANGELOG.md"]`) are dropped from the comparison first, so shared append-only files don't bury the real overlaps; a task whose only overlap was append-only produces no entry at all. Supplying the setting **replaces** the default list, and `[]` disables the suppression — see docs/CONFIGURATION.md.
- When `task.priorHandoffs` is non-empty, `nextAction.tool` is `moe.get_handoff_history` (instead of `moe.get_context`) so the worker reads the handoff before redoing finished work.
- `staleHandoffDiskState: true` is returned when the newest handoff carries a `diskState` signature (see `moe.release_task`) and a fresh recompute differs — the working tree moved since that note was written, so its claims (especially a refusal or "blocked by" reason) describe a tree that no longer exists and must be re-verified. `handoffHint` gets a matching sentence appended. The flag is **informational**: the daemon takes no automatic action on it. No flag is emitted when the newest handoff has no `diskState`, when the recompute fails, or when the signatures match — and in those cases no git subprocess runs at all unless a stored signature exists, so ordinary polling claims stay free.
- Governors short-circuit: a caller whose team role is `governor` gets `nextAction.tool = "moe.enter_governance"` and never claims a task.

`claim_next_task` is intentionally lean: it does **not** return project rails, epic details, task descriptions, definition of done, task rails, implementation plans, chat history, or memory payloads. Call `moe.get_context` after a successful claim to fetch the full, token-budgeted context.

**Worker Constraint:**
For a claimer in no team (see **No team membership** below), only one worker can work on tasks of the same status type per epic at a time; a team member is not limited by it, and a candidate it rules out is skipped, never an error:
- Architects (PLANNING) and workers (WORKING) can work in parallel on the same epic
- Two workers cannot both claim WORKING tasks in the same epic
- Use `replaceExisting: true` to take over from an existing worker

**No team membership:** a claimer in no team (live, or remembered by a team's `formerMemberIds` tombstone) skips every candidate in an epic+status that a live other worker holds; a team may parallelize one. When that empties the pool, the answer is `{ hasNext: false, code: "NO_TEAM_MEMBERSHIP" }`, never the concurrent-claim answer. The remedy follows what the caller's `tools/list` shows:
- A worker id prefixed `architect-`, `worker-` or `qa-` has a `tools/list` that hides `moe.join_team` and `moe.list_teams`. It gets `sessionHandoff: { action: "END_SESSION", workerId, reason }` (no `taskId`) and no `nextAction`: save any handoff and end the session. Both wrappers key on `code` and re-run the team join before their next claim, reporting a refused join (for example a full team). The `moe-account-switch` mod ends an interactive seat on the handoff.
- A governor, or a role-less caller (IDE, `scripts/moe-call.sh`, an unprefixed id), gets `nextAction: { tool: "moe.join_team", args: { workerId } }`, which its `tools/list` shows.

`moe.wait_for_task` answers the same refusal, either at once or when a matching task appears while it waits.

**Errors:**
- `-32602 INVALID_INPUT`: a malformed runner process identity — a blank, `null`, non-string, control-character-bearing or over-long `processStartedAt`/`host`, or one of the pair sent without the other. Raised before any write.
- `-32003 EXECUTION_PROFILE_NOT_READY`: an explicit claim of a task whose effective execution profile is `verified-local`, or a dependent withheld by such a `DONE` prerequisite, only while the daemon's held readiness is not ready. Raised before any write (see **Execution profile admission**).
- `-32602 INVALID_INPUT`: a malformed snapshot or `settings.executionProfile`, regardless of readiness. Raised before any write.
- `-32602 INVALID_INPUT`: `executionRoute` present with any value other than `"vm"`. Raised before any write (see **Execution route**).
- `-32003 EXECUTION_ROUTE_REQUIRED`: an explicit claim without `executionRoute: "vm"` of a `WORKING` or `REVIEW` task whose execution is strict, once `verified-local` is ready. Raised before any write; the ranked pool skips such a row instead (see **Execution route**).

**Plan reuse (CQ-C07):** an unassigned `PLANNING` row whose current approved plan awaits its source assessment (its reuse view `decision` is `pending`: `approvedPlanRevision` equals `planRevision`, it entered PLANNING from a status other than `AWAITING_APPROVAL`/`WORKING`/`REVIEW`/`BLOCKED`, and its `planSourceBasis` is current) is **withheld from the ranked claim pool** (and from `wait_for_task`'s matcher), so a planner does not receive it. Evaluating such a row starts one deduplicated, detached assessment of the plan's referenced paths at the recorded basis commit versus `HEAD`; that is the only trigger (no timer, queue or scheduler). Under the state lock, and only if the row is unchanged (status, assignee, plan revision, approval, planning entry, basis, still pending), the result is recorded as `task.planReuse`: `reuse` or `refresh` resumes the row to `WORKING` under its existing approval of exactly that plan revision (no new plan, approval or `planApprovedAt`), and `reassess` records the reasons and leaves the row in PLANNING for an architect (assumption changed, source unavailable, assessment failed, or `resume-refused:<code>` when the resume was refused). A job failure records `reassess`, so a row never stays pending because of one. An entry from `BLOCKED` is an explicit re-plan, like one from `WORKING`: a row parked from `PLANNING` keeps its earlier entry, so only a move of a blocked row to `PLANNING` (by a human, governor or architect) records one, and its approved plan goes to an architect instead of back to a worker. A claim reply, for a task that has a reuse view, carries a top-level `planReuse` (the record, or `{ decision, reasons }`). Explicit-`taskId` claims are unchanged. A reuse decision is a recorded assessment and never approval, readiness or evidence.

---

### moe.wait_for_task

Block (long-poll) until a claimable task matching the given `statuses` appears. Returns immediately if one already exists. Does **not** claim the task — call `moe.claim_next_task` after waking.

**Parameters:**
```typescript
{
  statuses: string[],   // Required, non-empty, subset of PLANNING | WORKING | REVIEW
  workerId: string,     // Required: your worker ID (used for cleanup on disconnect)
  epicId?: string,      // Optional epic filter
  timeoutMs?: number,   // Max wait in ms (default 300000, clamped to 1000–600000)
  executionRoute?: 'vm' // only a Moe VM-route wrapper sends it; pass the same value to moe.claim_next_task
}
```

`statuses` is restricted to the agent-claimable columns — the same vocabulary as `claim_next_task`. Waiting on a human-gated column (`BACKLOG`, `AWAITING_APPROVAL`, `BLOCKED`, `DONE`, `ARCHIVED`) is rejected: the waiter would either sleep forever or wake into a claim that is itself rejected.

**Own-task wake:** the caller's own *held* task matches the wait the moment it is in a requested status, even though a held task is not claimable by others. This is the un-block resume path: a session parked on `wait_for_task` while its task sat `BLOCKED` wakes as soon as the resource grant (or a human) flips the task back to `WORKING` — claiming an own-held task is the sanctioned resume (`ownedBySelf`) in `claim_next_task`.

**Returns:**
```typescript
// Task available (immediately, or on a TASK_CREATED/TASK_UPDATED/TASK_DELETED wake):
{ hasNext: true, task: { id, title, status, priority, epicId },
  nextAction: { tool: "moe.claim_next_task", args, reason } }  // claim, then moe.get_context

// A task has an unanswered human question (checked before parking, and on TASK_UPDATED):
{ hasNext: false, hasPendingQuestion: true, taskId,
  nextAction: { tool: "moe.get_pending_questions", args, reason } }

// Chat message for this worker arrived while waiting:
{ hasNext: false, hasChatMessage: true,
  chatMessage: { channel, sender, preview },  // preview = first 200 chars
  nextAction: { tool: "moe.chat_read", args, reason } }

// Work exists but the solo epic+status rule withheld all of it from a caller in no team
// (immediately, or when a matching task appears while waiting); same refusal as claim_next_task:
{ hasNext: false, code: "NO_TEAM_MEMBERSHIP",
  sessionHandoff: { action: "END_SESSION", workerId, reason } }  // architect-/worker-/qa- seat: no nextAction; end the session
{ hasNext: false, code: "NO_TEAM_MEMBERSHIP",
  nextAction: { tool: "moe.join_team", args: { workerId }, reason } }  // governor or role-less caller

// Timeout elapsed:
{ hasNext: false, timedOut: true,
  nextAction: { tool: "moe.wait_for_task", args, reason } }  // re-enter wait

// Cancelled (superseded wait, MCP client disconnect, or stale-waiter sweep):
{ hasNext: false, cancelled: true }

// Internal failure subscribing to state events:
{ hasNext: false, error: "subscribe_failed" }
```

**Notes:**
- Marked `blocking`: the MCP dispatch layer does **not** wrap it in the global state mutex (it can park for minutes; all other tools stay serialized). Same mechanism as `moe.chat_wait`.
- Only **claimable** tasks match: `assignedWorkerId` is null, or the assigned worker is missing/`DEAD`. Candidates are ranked by priority (`CRITICAL` > `HIGH` > `MEDIUM` > `LOW`), then `order`; the top match is returned.
- **Dependency gating matches `claim_next_task`:** a `WORKING` wait skips a task whose `dependsOn` targets do not all count as satisfied, by the same consumer-aware rule (`isClaimGatedByDependsOn`; `PLANNING`/`REVIEW` waits are unaffected). No extra plumbing was needed: the `TASK_UPDATED` fired by a prerequisite's DONE transition re-runs the waiter predicate, so a parked dependent wakes the moment its last prerequisite lands. The `TASK_DELETED` that `moe.delete_task` publishes re-runs it too, so a legacy or observe dependent whose last unmet prerequisite is deleted wakes at once (a deleted id counts as satisfied for it).
- **The finalizing hold matches `claim_next_task` too:** a task whose execution attempt is still `finalizing` under another worker is skipped by the same predicate as the ranked pool (see `moe.claim_next_task`'s **Finalizing hold on the task**), so a QA waiter never wakes into a claim that returns nothing. The hold writes no task when it ends, so the close publishes one `TASK_UPDATED` for the unchanged task — from `moe.finalize_attempt`, from the holder's `moe.deregister_worker`, or from the removal of the holder's `DEAD` record — which re-runs the waiter predicate: a parked QA seat wakes the moment the landing is acknowledged.
- **Execution profile admission matches `claim_next_task` too:** the matcher skips a task whose effective profile is `verified-local` or whose snapshot or setting is malformed (the same `util/claimEligibility.ts` predicate as the ranked pool), and a waiter whose own held task is strict is not woken by it: the wait times out with the `alreadyAssigned` hold.
- **The execution route matches `claim_next_task` too:** `executionRoute` is parsed as `claim_next_task` parses it, and the matcher hands it to the same predicate. Once `verified-local` is ready, a `WORKING` or `REVIEW` row whose execution is strict (the row `claim_next_task` refuses with `EXECUTION_ROUTE_REQUIRED`; see its **Execution route**) matches only a waiter that sent `executionRoute: "vm"`. That includes the caller's own held task: an unmarked seat parks, and a marked one wakes at once. The wait never raises `EXECUTION_ROUTE_REQUIRED` itself; it skips the row. Every re-match on `TASK_CREATED`/`TASK_UPDATED` reads the same parsed value, and the `moe.claim_next_task` hint, like the timeout's `moe.wait_for_task` hint, carries `executionRoute: "vm"` in `args` only when the wait sent it, so the claim reads the same predicate with the same route.
- Wake triggers while parked: `TASK_CREATED`/`TASK_UPDATED`/`TASK_DELETED` producing a claimable match (a delete that frees nothing leaves the wait parked); `TASK_UPDATED` setting `hasPendingQuestion`; `MESSAGE_CREATED` where the message routes to/mentions this worker **or** the sender is `"human"`.
- Refreshes the worker heartbeat on entry and again on timeout, so a parked worker is not treated as idle.
- Calling `wait_for_task` again with the same `workerId` cancels the previous wait (the earlier call resolves `{ hasNext: false, cancelled: true }`). The same cancellation fires on MCP client disconnect and when the stale-waiter sweep finds the worker no longer tracked.

**Errors:**
- `[MISSING_REQUIRED] Missing required field: statuses` — `statuses` absent or empty
- `[INVALID_INPUT] statuses` — any status outside `PLANNING`/`WORKING`/`REVIEW`
- `[MISSING_REQUIRED] Missing required field: workerId`
- `[INVALID_INPUT] Invalid executionRoute: must be 'vm' when present` — `executionRoute` present with any other value (`null`, `""` and `"VM"` included); raised after the `statuses` presence check, before every other check and before any waiter is registered

---

### moe.set_task_status

Architect/governor/human: set task status (optionally with a reopen reason).

**Parameters:**
```typescript
{
  taskId: string,
  status: "BACKLOG" | "PLANNING" | "AWAITING_APPROVAL" | "WORKING" | "REVIEW" | "BLOCKED" | "DONE" | "ARCHIVED",  // must be a legal transition from the current status (below)
  reason?: string,   // recorded as reopenReason, and as blockedReason when status is BLOCKED
  workerId?: string  // caller (auto-injected by proxy), recorded as the actor; its role must resolve to architect or governor. Omitted only on the human path
}
```

**Returns:**
```typescript
{ success: true, taskId, status }
```

**Role gate:** a call that carries `workerId` must act as an architect or governor (team role, else the `architect-`/`governor-` id prefix; see `moe.amend_plan_step`). Any other caller, such as a worker or QA seat, is refused `NOT_ALLOWED` before the task lookup and any write, and the message tells it to ask a governor in `#governors` to move the row. Only an omitted `workerId` key is the human path: a seat's proxy injects `MOE_WORKER_ID` whenever the key is missing, and a `workerId` of `""` or `null` skips that injection, so it is judged like any other id and refused.

**Excellence backlog:** for a task with `createdBy: "EXCELLENCE"`, only a call without `workerId` can move it out of `BACKLOG`. Even an architect or governor gets `NOT_ALLOWED` for that move, including a move to `ARCHIVED`.

**Parked for human review:** a row the `moe.qa_reject` hard cap parked (`needsHumanReview`) refuses any supplied `workerId`, an architect or governor included, with `NOT_ALLOWED` before any write, as `qa_approve`, `qa_reject` and `release_task` do: every move clears the flag, so a seat's move would un-park the row with no human. Only the human path (no `workerId` key) moves it.

The valid transitions allow `ARCHIVED` from any resting status — `BACKLOG`,
`REVIEW`, or `DONE` — and from `PLANNING` and `BLOCKED`, to shelve a row that
needs no work (its DoD was met by a sibling, or a dead park nobody will
revive). `ARCHIVED → BACKLOG/WORKING` un-archives.
`BACKLOG → PLANNING/WORKING/REVIEW` are all legal: `set_task_status` is the
un-park path for tasks the blocked-timeout sweep routed to `BACKLOG` (including
parked reviews, hence `BACKLOG → REVIEW`). `AWAITING_APPROVAL` and `WORKING`
cannot go straight to `ARCHIVED`, because a worker may own the task: move it to
`BACKLOG` first. For archiving, prefer the dedicated `moe.archive_task` /
`moe.archive_epic` tools below.

**BLOCKED transitions:** `BLOCKED` is reachable from each agent-claimable
column (`PLANNING`/`WORKING`/`REVIEW` → `BLOCKED`) and exits back to any of
them, to `BACKLOG` (manual park), or to `ARCHIVED` (shelving a dead park). It is deliberately **not** reachable from
the human-gated columns (`BACKLOG`/`AWAITING_APPROVAL`) — nothing is running
there to block. Block bookkeeping is handled by this tool: entering `BLOCKED`
here (the human/board path — agents use `moe.report_blocked`) records
`blockedFromStatus` and `blockedAt` (plus `blockedReason` from `reason` when
given); leaving `BLOCKED` by any route clears every `blocked*` field
(`blockedReason`/`blockedResourceId`/`blockedOnTaskIds`/`blockedFromStatus`/`blockedAt`)
so a later resource grant, dependency auto-unblock, or sweep cannot act on
stale block state. Leaving `BLOCKED` here or by a board move also drops the task's queue entry on
its `blockedResourceId` (never a lease it holds) and grants the freed place
onward: left behind, the entry would later be granted a lease the task no
longer waits for. Activity events: `TASK_BLOCKED` on entry, `TASK_UNBLOCKED`
on exit.

**Execution profile:** an upward move (to a column ranked above where the row stands, in the order BACKLOG, PLANNING, AWAITING_APPROVAL, WORKING, REVIEW, DONE; a `BLOCKED` row stands at its `blockedFromStatus`) of a task whose effective execution profile is `verified-local` is refused `-32003` / `EXECUTION_PROFILE_NOT_READY` before any write only while the daemon's held readiness is not ready. A malformed snapshot or setting is refused `INVALID_INPUT` regardless of readiness. Backward moves, `BLOCKED`, `ARCHIVED` and releases are not refused, so a strict task can always be moved back or shelved.

**Attempts:** a transition that clears the assignee closes the task's `running`/`reconciling` attempts in the same write (see **Close on hand-back** under Ownership & Ordering). Entering `BLOCKED` keeps the seat and so its attempt. Returning from `BLOCKED` to `blockedFromStatus` keeps the seat, and its attempt, only while that worker exists, is not `DEAD` and its `currentTaskId` still names the task (the rule the dependency and resource auto-unblocks apply). Otherwise the row returns unassigned and claimable, and that write closes the seat's `running`/`reconciling` attempt. While the task has a `finalizing` attempt (a `complete_task` landing not yet acknowledged), a move into `DONE` or `ARCHIVED` is **refused with retryable `-32002` / `ATTEMPT_FINALIZING`** before any write — nothing ever claims a terminal row, so the hold would never end; retry after `moe.finalize_attempt`. The guard sits in the daemon's one task-write path, so `moe.archive_task`, `moe.archive_epic` and the board refuse the same way; a reopening move (`WORKING`/`PLANNING`/`BACKLOG`/`BLOCKED`) stays legal.

Exits are additionally judged against **`blockedFromStatus`**: leaving
`BLOCKED` to any status other than the one the task was blocked from requires
that `blockedFromStatus → target` be itself a legal transition — a two-hop
`PLANNING → BLOCKED → WORKING` must not launder past the plan-approval gate.
`ARCHIVED` is the exception: a dead park may be shelved whatever it was
blocked from.
Reopen accounting also keys on `blockedFromStatus` (a blocked `REVIEW` task
sent to `WORKING` increments `reopenCount` and scrubs completion signals like
a direct `REVIEW → WORKING` would). Every reopen (`REVIEW`/`DONE`/`ARCHIVED` to
`WORKING`/`BACKLOG`/`PLANNING`, here, on the board or through
`StateManager.reopenTask`, and a required-check repair's `REVIEW → WORKING`)
stamps `reopenedAt`, which opens a new work round: a completion commit recorded
before it no longer counts for the next review (`qa_approve`'s
`NO-COMPLETION-COMMIT` warning, the strict delivery policies).
Assignment: entering `BLOCKED` preserves
`assignedWorkerId`; returning to `blockedFromStatus` preserves it only while
that worker exists, is not `DEAD` and still points at the task. Any other exit
keeps the normal clear-on-move semantics. The plugin `/ws` board-move handler
enforces the same rules.

---

### moe.set_task_dependencies

Architect/governor escape hatch: replace or edit a task's `dependsOn` list so a mis-declared dependency can never permanently withhold a row from WORKING claims. `dependsOn` is normally declared at `moe.create_task`; this tool edits it after the fact.

**Parameters:** pass `dependsOn` (replace) or `addDependsOn`/`removeDependsOn` (edit in place), never both.
```typescript
{
  taskId: string,
  dependsOn?: string[],        // full replacement, not a union; [] clears. Existing task ids, deduped, capped at 20, no cycles
  addDependsOn?: string[],     // ids to add to the list in force when the call runs; already-listed ids are left as is. Same validation as dependsOn
  removeDependsOn?: string[],  // ids to drop from that list; an id not listed is ignored, and a listed id no longer on the board is still dropped
  workerId?: string            // caller (auto-injected by proxy); role must resolve to architect or governor
}
```

**Errors:** `[INVALID_INPUT]` for a non-array, a non-string entry, an unknown id, a self-dependency, more than 20 ids after the edit, an id in both `addDependsOn` and `removeDependsOn`, `dependsOn` combined with an edit, or an id that would close a dependency cycle (`would close a dependency cycle: task-A → task-B → task-A` — the walk follows `dependsOn ∪ blockedOnTaskIds` transitively, ignoring edges out of `DONE`/`ARCHIVED` rows); `[MISSING_REQUIRED]` when neither mode is given; `[NOT_ALLOWED]` when the caller acts as neither architect nor governor (team role, else the `architect-`/`governor-` id prefix — see `moe.amend_plan_step`); `[NOT_FOUND]` for an unknown `taskId`. Nothing is written on any error.

**Returns:**
```typescript
{
  success: true, taskId,
  dependsOn: string[],           // the list now in force
  previousDependsOn: string[],   // what it replaced or edited
  added?: string[],              // edit mode only: ids this call added
  removed?: string[],            // edit mode only: ids this call removed
  dependsOnUnmet: number,        // how many of the new targets the dependency gate does not yet count as satisfied for this task (0 = no dependency withholds it)
  message: string
}
```

**Notes:**
- **Use the edit mode when other seats edit the same row**, for example when several seats each register their task on one verification-batch row. A read followed by a `dependsOn` replacement loses whatever another seat added between the read and the write; `addDependsOn`/`removeDependsOn` apply to the list in force when the call runs (tool handlers run under the daemon's state mutex), so concurrent registrations keep each other's ids. An edit that changes nothing writes nothing: no activity event and no chat line.
- `dependsOn` gates **WORKING-status claims only** (`claim_next_task`/`wait_for_task`): the task is not offered for execution until every target counts as satisfied (`moe.claim_next_task`, Dependency gating). Planning proceeds regardless. For a legacy or observe task a missing/deleted id counts as satisfied, so a deleted prerequisite can never wedge it; a `verified-local` task reports one unmet (`prerequisite-missing`, CQ-V09) until `removeDependsOn` or a replacement drops it.
- Withheld rows are explainable: `moe.list_tasks` rows carry `dependsOnUnmet`.
- **Cycles are rejected**, not stored: a `dependsOn` cycle (A→B then B→A, directly or through a longer chain) would leave every member claim-gated forever with nothing — no sweep, no alert, no wrapper path — ever looking at it. This tool is the hard-validation escape hatch, so it throws and names the path; `create_task` and `report_blocked` apply the same check advisorily (drop + warning).
- Distinct from `blockedOnTaskIds` (a `report_blocked` field for dependencies discovered mid-flight): `dependsOn` prevents a bad claim up front; `blockedOnTaskIds` parks an already-claimed task. Both are cleared by the same all-deps-done machinery, and both count as edges for the cycle check.

---

### moe.set_task_priority

Governor lever on claim order: change a task's `priority` after `moe.create_task` set it. Humans change it in the board's task dialog; this is the agent path.

**Parameters:**
```typescript
{
  taskId: string,
  priority: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW",   // case-sensitive
  workerId?: string      // caller (auto-injected by proxy); role must resolve to governor
}
```

**Errors:** `[MISSING_REQUIRED]` without `taskId` or `priority`; `[INVALID_INPUT]` for any other priority value (`high` included); `[NOT_ALLOWED]` when the caller does not act as a governor (team role, else the `governor-` id prefix — see `moe.amend_plan_step`); `[NOT_FOUND]` for an unknown `taskId`. Nothing is written on any error.

**Returns:**
```typescript
{
  success: true, taskId,
  priority: string,          // the priority now in force
  previousPriority: string,  // what it replaced
  changed: boolean,          // false when the task already had this priority: nothing written, no event
  message: string
}
```

**Notes:**
- `claim_next_task` and `wait_for_task` rank candidates by priority before anything else, and resource queues grant by priority, then FIFO. All three read the live value, so the change applies from the next claim or grant.
- It never preempts: a task that is already assigned keeps its seat, and raising a row does not interrupt the seat working another one.
- A change records a `TASK_PRIORITY_SET` activity event with the governor as actor and posts `🎯 <governor> set priority on <taskId>: MEDIUM → CRITICAL` to `#general`.
- Only governors see it in `tools/list` (humans' role-less clients see every tool).

---

### moe.archive_task

Archive a single ticket so it drops out of agent context — `list_tasks` and
`search_tasks` hide `ARCHIVED` by default. Allowed from `BACKLOG`, `REVIEW`, or
`DONE`, and from `PLANNING` or `BLOCKED` for a row with nothing left to do.
A held `PLANNING`/`BLOCKED` row may be archived only by its holder: a caller
whose `workerId` names another worker is refused `-32003` / `NOT_ALLOWED`. An
unassigned row, or a caller with no `workerId` (a human), may archive it.
`AWAITING_APPROVAL` and `WORKING` are refused `-32003` / `NOT_ALLOWED`, because a
worker may own the task: move it to `BACKLOG` first with `moe.set_task_status`
(`moe.release_task` keeps a `WORKING` task in `WORKING`). A move is also
refused with retryable `-32002` / `ATTEMPT_FINALIZING` while the task has a
`finalizing` attempt (see `moe.set_task_status`). Archiving a `BLOCKED` row
clears its block bookkeeping and keeps the reason as `priorBlockedReason`.
Idempotent. Un-archive with `set_task_status` `ARCHIVED → BACKLOG`.

**Parameters:**
```typescript
{
  taskId: string,
  workerId?: string   // Caller (auto-injected by moe-proxy); a held PLANNING/BLOCKED row may only be archived by its holder
}
```

**Returns:**
```typescript
{ success: true, taskId, status: "ARCHIVED", alreadyArchived?: true }
```

---

### moe.archive_epic

Archive an epic and all its tickets in one shot: every task → `ARCHIVED` and the
epic → `ARCHIVED`, removing the whole epic from agent context and the board.
Refuses (atomically — nothing changes) if any task is in-flight
(`PLANNING`/`AWAITING_APPROVAL`/`WORKING`), or with retryable `-32002` /
`ATTEMPT_FINALIZING` if any not-yet-archived task has a `finalizing` attempt —
checked for every task before the first write, so nothing is archived.
A caller whose `workerId` names another worker is also refused `-32003` /
`NOT_ALLOWED`, before any write, when a `BLOCKED` task of the epic is held by
that other worker. This is the same holder-only rule as `moe.archive_task`: the
holder itself, or a caller with no `workerId` (a human), may archive it. Each
`TASK_ARCHIVED`, and the epic's own `EPIC_UPDATED` (status `ARCHIVED`), records
the caller's `workerId` as its actor; a call without one records none.
Idempotent.

**Parameters:**
```typescript
{
  epicId: string,
  workerId?: string   // Caller (auto-injected by moe-proxy); recorded as the actor of each TASK_ARCHIVED and of the epic's EPIC_UPDATED; a BLOCKED task held by another worker refuses the archive
}
```

**Returns:**
```typescript
{ success: true, epicId, epicStatus: "ARCHIVED", archivedTaskCount: number, totalTasks: number }
```

---

### moe.create_task

Create a new task in an epic. Column, epic size and task-shape warnings are advisory. A full column does not prevent a worker from filing a bug.

**Excellence limit.** When `workerId` resolves to Excellence, the daemon sets `status: "BACKLOG"` and `createdBy: "EXCELLENCE"` regardless of the requested values. With three or more open `EXCELLENCE` tasks anywhere on the board (any status except `DONE` or `ARCHIVED`), it refuses creation with `NOT_ALLOWED` and names the open task ids. The limit applies to the role, not to each session.

**Parameters:**
```typescript
{
  epicId: string,
  title: string,
  description?: string,
  definitionOfDone?: string[],
  taskRails?: string[],
  status?: "BACKLOG" | "PLANNING" | "AWAITING_APPROVAL" | "WORKING" | "REVIEW" | "DONE",  // omitted = BACKLOG; BLOCKED and ARCHIVED are refused
  priority?: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW",
  parentTaskId?: string,
  order?: number,                // finite; omitted = one more than the epic's highest finite order (non-finite stored orders are skipped)
  dependsOn?: string[],          // structural prerequisites (unknown ids, ids past the 20 cap, and cycle-closing ids are dropped — each with a warning naming them); gates WORKING-status claims only — see moe.set_task_dependencies
  workerId?: string,             // caller (auto-injected by proxy); resolves the creator's role for createdBy attribution
  createdBy?: "HUMAN" | "WORKER" | "ARCHITECT" | "QA" | "GOVERNOR"  // EXCELLENCE is assigned by role, not an input choice
}
```

**Input refusals.** Malformed input is refused before any write, so nothing is created and a retry cannot duplicate a row. Refused inputs:
- a missing `epicId` or `title` (`MISSING_REQUIRED`);
- a `status` outside the six listed above (a task cannot be created `BLOCKED` or `ARCHIVED`), or an unknown `priority`;
- a `dependsOn` that is not an array of strings;
- a `definitionOfDone` that is present (not `null`) but not an array of strings;
- a `taskRails` that is present (not `null`) but not an array of at most 100 non-empty strings of at most 10000 characters each. These are the bounds `moe.create_epic` applies to `epicRails`;
- an `order` that is present (`null` included) but not a finite number, e.g. a string, `null`, `NaN`, `Infinity` or an object. Fractional and negative orders such as `231.164` are accepted.

Each is `INVALID_INPUT` naming the field, e.g. `taskRails[2]`. These are caller errors, not guardrails; the guardrails below stay advisory. Empty or blank DoD entries are still dropped, and an empty list still gets the placeholder and its warning.

**Returns:**
```typescript
{ success: true, task, warnings?: string[] }
```

`warnings` carries advisory task-shape feedback; the hard plan size gate lives in `moe.submit_plan`:
- empty `definitionOfDone` (a placeholder was substituted — give every task 3-7 mechanically checkable items), more than 7 DoD items (usually several tasks — split before planning), or a title containing "and" (often two tasks);
- **column limit at creation**: creating straight into a column past its `settings.columnLimits` cap warns (the transition path still throws — only creation is softened);
- **meta-row consolidation**: a meta-titled row (`/security|evidence|verif|harden|audit|acceptance|quality|proof|gate/i`) filed into an epic that already has an active (non-DONE) row to fold it into — the warning names that consolidation target: the epic's designated `finalTaskId`, else the highest-order row titled like a hardening row (`/\bharden/i`), else, for a per-topic meta row only (never a new hardening row, which would otherwise be pointed at a product row that merely says "evidence" or "gate"), the highest-order meta-titled row. Fold the checks into it instead (the "by evidence type" anti-seam in `moe-epic-breakdown`);
- **epic size ceiling**: the epic now exceeds `settings.taskSizing.maxTasksPerEpic` (default 40) — re-slice into sub-epics;
- **dependsOn hygiene**: ids not on the board are dropped (named), ids past the 20-id cap are dropped (named — `dependsOn capped at 20; dropped: …`, split the task or edit via `moe.set_task_dependencies`), and an id that would close a dependency cycle over `dependsOn ∪ blockedOnTaskIds` is dropped (named, with the path). A fresh id is referenced by nothing yet, so the cycle warning cannot fire today — it exists so all three dependency writers share one rule.

`workerId` (auto-injected by the proxy) resolves the caller's role so agent-created tasks are attributed — `createdBy` records who actually filed the row, not just a `HUMAN`/`WORKER` binary.

Workers file bugs they find outside their step's scope as cards this way instead of fixing them in-line (same `epicId`, `title` prefixed `bug:`, `dependsOn: [<their taskId>]` only when the fix must land after theirs — see `docs/roles/worker.md`): `createdBy` resolves to `WORKER` from the injected `workerId`, and the guardrails above stay advisory, so a full column or a wide epic never blocks the filing.

---

### moe.create_epic

Create a new epic.

**Parameters:**
```typescript
{
  title: string,
  description?: string,
  architectureNotes?: string,
  epicRails?: string[],
  status?: "PLANNED" | "ACTIVE" | "COMPLETED" | "ARCHIVED",  // default "PLANNED"
  order?: number,  // an integer >= 0; default: the highest finite epic order + 1
  workerId?: string   // caller (auto-injected by moe-proxy); recorded as the actor of EPIC_CREATED
}
```

A bad `status` or `order` is refused with `INVALID_INPUT`, the same rule `moe.update_epic` applies, and no epic is written. An omitted or `null` value takes the default.

**Returns:**
```typescript
{
  success: true,
  epic,
  nextAction: { tool: "moe.create_task", args: { epicId }, reason, recommendedSkill: { name: "moe-epic-breakdown", reason } }
}
```

The `nextAction` steers the architect into the slicing pass (`moe-epic-breakdown`) before the first `moe.create_task` — small tasks (typically 10-30 per epic, ~30-60 human-minutes, 1-3 files each) ending with an integration-and-hardening task. Designate that closing task with `moe.update_epic { epicId, finalTaskId }`, so `get_context` `isEpicFinal` follows it whatever the board order.

---

### moe.update_epic

Update an existing epic.

Setting `status: "ARCHIVED"` on an epic that is not already archived follows
`moe.archive_epic`: refuse while any task is PLANNING, AWAITING_APPROVAL or
WORKING, or, for a caller with a `workerId`, while another worker holds a BLOCKED
task. Finalizing attempts also hold the archive. Companion fields are validated
before any write; on success every task is archived (one `TASK_ARCHIVED` event
per newly archived task), then the companion fields are applied. A refused
archive changes nothing. The board's `/ws UPDATE_EPIC` uses this same path and
returns the usual `ERROR` frame on refusal.

Other status changes, un-archiving, and updates to an already-ARCHIVED epic stay
plain epic updates; an already-ARCHIVED epic's tasks are left alone.

**Parameters:**
```typescript
{
  epicId: string,               // Required
  title?: string,
  description?: string,
  architectureNotes?: string,
  epicRails?: string[],
  status?: "PLANNED" | "ACTIVE" | "COMPLETED" | "ARCHIVED",
  order?: number,
  finalTaskId?: string,         // the epic's final (integration-and-hardening) task; "" clears the designation
  workerId?: string             // caller (auto-injected by moe-proxy); recorded as the actor of EPIC_UPDATED, never stored on the epic
}
```

**Returns:**
```typescript
{ success: true, epic }
```

**Errors:**
- `epicId is required` - if epicId parameter is missing
- `Epic not found: <epicId>` - if epic does not exist
- `Invalid finalTaskId: names no task: <id>` - if no task has that id
- `Invalid finalTaskId: task <id> belongs to epic <other>, not <epicId>` - if the task is in another epic
- `Invalid finalTaskId: task <id> is ARCHIVED and can never be epic-final` - if the task is ARCHIVED
- `NOT_ALLOWED` - if a move to ARCHIVED is refused by the in-flight or holder rule above

---

### moe.delete_task

Delete a task by ID. First closes every open execution attempt of the task, in
any phase — an attempt never outlives its task, because `moe.finalize_attempt`
refuses a missing task. A close that cannot be written fails the call and
changes nothing (the task, its file and any SPEED-mode auto-approval stay);
retry it. The board's `DELETE_TASK` and a `moe.delete_epic`
cascade go through the same path.

A task file Windows briefly refuses to unlink (`EPERM`/`EBUSY`/`EACCES`) is
retried; one that still will not go fails the call with the task kept, its
attempts already closed. Once the file is gone the call also:

- force-releases the task's leases and queue entries on every shared resource,
  granting the freed capacity onward at once, as `moe.release_resource` would;
- drops the task's candidates, check runs, delivery receipts and reviews (its
  closed attempts stay). An archived task keeps all of them;
- runs the dependency unblock, so a consumer `BLOCKED` on the deleted id
  returns to its `blockedFromStatus` now, not at the next sweep (a
  verified-local consumer stays held: a missing prerequisite never satisfies it).

Each of these is logged and left to its backstop if it fails (the lease reaper,
the dependency sweep, or for a record file that will not unlink, a retry at
every reload, which never reads it back); none fails the call.

**Role gate:** a call that names a `workerId` must come from an architect or governor seat (`workerHasRole`: team role first, then the id prefix). Any other id, `''` and `null` included, is refused `-32003` / `NOT_ALLOWED` before the task lookup and any write, so the task, its attempts and its holder's record are unchanged. A call with no `workerId` key is the human path; the board's `DELETE_TASK` does not go through this tool.

**Parameters:**
```typescript
{
  taskId: string,
  workerId?: string   // caller (auto-injected by moe-proxy); recorded as the actor of TASK_DELETED; must resolve to architect or governor (see Role gate)
}
```

**Returns:**
```typescript
{ success: true, task }
```

**Errors:**
- `taskId is required` - if taskId parameter is missing
- `[NOT_ALLOWED] delete_task not allowed: architect or governor role required …` - a `workerId` that resolves to neither role (checked before the lookup)
- `Task not found: <taskId>` - if task does not exist

---

### moe.delete_epic

Delete an epic and optionally its tasks.

**Role gate:** as for `moe.delete_task`, a named `workerId` must resolve to architect or governor, or the call is refused `-32003` / `NOT_ALLOWED` before the epic lookup, the task-count check and any write, a cascade included. A call with no `workerId` key is the human path; the board's `DELETE_EPIC` does not go through this tool.

**Parameters:**
```typescript
{
  epicId: string,
  cascadeDelete?: boolean, // If true, delete all tasks in epic. Default: false
  workerId?: string        // caller (auto-injected by moe-proxy); recorded as the actor of EPIC_DELETED and each cascaded TASK_DELETED; must resolve to architect or governor (see Role gate)
}
```

**Returns:**
```typescript
{
  success: true,
  deletedEpic: Epic,
  deletedTaskCount: number
}
```

**Notes:**
- By default, fails if epic has tasks (use `cascadeDelete: true` to delete anyway)
- When cascading, deletes all tasks in the epic before deleting the epic

**Errors:**
- `epicId is required` - if epicId parameter is missing
- `Epic not found: <epicId>` - if epic does not exist
- `[NOT_ALLOWED] delete_epic not allowed: architect or governor role required …` - a `workerId` that resolves to neither role (checked first)
- `Epic "<epicId>" has N task(s)...` - if epic has tasks and cascadeDelete is false

---

### moe.unblock_worker

Clear `BLOCKED` status on a worker, setting it back to `IDLE`. **Seat-only by default**: the worker's seat is freed, but a `BLOCKED` task it holds stays `BLOCKED` with `blockedReason`/`blockedResourceId`/`blockedOnTaskIds`/`blockedFromStatus`/`blockedAt` intact — freeing a seat is not an assertion that the blocker is gone. Pass `resolveBlocks: true` to also restore the task; that is the human "blocker resolved" lever.

**Parameters:**
```typescript
{
  workerId: string,        // Required: the worker ID to unblock
  resolution: string,      // Required: what was done (seat freed / blocker resolved)
  retryTask?: boolean,     // If true, worker keeps currentTaskId to retry (default false)
  resolveBlocks?: boolean  // default false: also restore BLOCKED tasks to blockedFromStatus and clear every blocked* field
}
```

**Returns:**
```typescript
{
  success: true,
  workerId: string,
  status: "IDLE",
  currentTaskId: string | null,
  resolution: string,
  retryTask: boolean,
  resolveBlocks: boolean,
  releasedTaskIds?: string[],    // tasks whose assignment was cleared (absent when retryTask kept them)
  stillBlockedTaskIds: string[], // BLOCKED tasks left BLOCKED (the seat-only default, or retryTask without resolveBlocks)
  unblockedTaskIds?: string[],   // only with resolveBlocks: true — BLOCKED tasks restored to their blockedFromStatus
  message: string
}
```

**Notes:**
- **Default (`resolveBlocks` omitted/false)**: a `BLOCKED` task owned by the worker keeps its status and every `blocked*` field. Without `retryTask` its assignment is cleared via `nextStatusForRelease` (BLOCKED stays BLOCKED-unassigned; activity `WORKER_RELEASED`) and the id appears in both `stillBlockedTaskIds` and `releasedTaskIds`; with `retryTask: true` the task is left completely untouched (still assigned, still `BLOCKED`). Un-park it later with `resolveBlocks: true`, the resource grant path, or `set_task_status`.
- **`resolveBlocks: true`**: the task's status is restored to `blockedFromStatus` (fallback `WORKING`) and every `blocked*` field is cleared so the sweep/grant paths can't act on stale block state; activity `TASK_UNBLOCKED`; the id lands in `unblockedTaskIds` (and in `releasedTaskIds` too when `retryTask` is false). The task's queue entry on its `blockedResourceId` is dropped too (never a lease it holds) and the freed place granted onward, as `set_task_status` does out of `BLOCKED`; the seat-only default keeps the entry, since the task still waits.
- **Attempts:** every arm that clears the task's assignment — the seat-only default and `resolveBlocks: true` without `retryTask` — closes the task's `running`/`reconciling` attempts in that write (see **Close on hand-back** under Ownership & Ordering). The seat-only arm changes no status; the unassign alone is what closes. With `retryTask: true` the seat, and its attempt, are kept.
- Non-`BLOCKED` active tasks are released via `nextStatusForRelease` (**requeue**, not park) when `retryTask` is false — the task goes straight back into its role's claim pool.
- Why seat-only is the default: tasks were being **re-blocked** minutes after a governor freed a stuck seat, because the old behaviour wiped `blockedReason` and the next claimant walked into the same wall. Ordinary releases (daemon restart purge, `deregister_worker`, `release_task`) have always kept `BLOCKED` tasks `BLOCKED`; this tool is the exception only when `resolveBlocks: true` is passed.
- Git: the wrapper checkpoints a `BLOCKED` task's files on the BLOCKED exit, and again at the next pre-flight if a baseline lingers, so unblocking never has to worry about stranded bytes.

**Errors:**
- `workerId is required`
- `resolution is required`
- `Worker not found: <workerId>`
- `Worker must be in BLOCKED status` - if worker is not BLOCKED

---

### moe.release_task

Release a task from its assigned worker (clears `assignedWorkerId` and keeps the task claimable in place via `nextStatusForRelease`: WORKING stays WORKING-unassigned so the next worker resumes it via `priorHandoffs`, except that a finished plan with no landing pending goes to REVIEW, see **Routing a WORKING row** below; PLANNING/REVIEW/AWAITING_APPROVAL stay put; BLOCKED stays BLOCKED — the blocker is still there, only `moe.unblock_worker { resolveBlocks: true }`, the resource grant path, the dependency auto-unblock (all `blockedOnTaskIds` DONE/ARCHIVED; for a `verified-local` consumer each needs retained verified delivery and a missing id never counts, see **Strict dependent (CQ-V09)** under `moe.claim_next_task`), or `set_task_status` clears it). **Ownership:** a caller that supplies `workerId` may release only the row it holds (`RELEASE_NOT_ASSIGNEE` otherwise); an unassigned row has no holder, so its repair below is open to any well-formed caller, except the unpark of a row the `qa_reject` hard cap parked for human review (`needsHumanReview`), which refuses a supplied `workerId` `NOT_ALLOWED`. Only an omitted `workerId` is the human/board path, and it may release a row another worker holds only between steps: an IN_PROGRESS step refuses it `STEP_LEASE_HELD` unless `force` is set (a governor or a human only). A supplied `workerId` that is blank or not a string is refused `INVALID_INPUT` before anything is read or written: the proxy injects `MOE_WORKER_ID` into an absent key only, so `""` or `null` is never read as the human. Even an allowed release needs a confirmed reason: **staleness in `list_workers` is NOT evidence of shutdown**: a quiet worker may be mid-build with its CLI blocked on a long local step. Never release a WORKING/PLANNING task on idle time alone; release only on a confirmed crash (deregister banner, wrapper exit, human confirmation) or an explicit handoff. To pull a task OUT of the agent pool for human triage instead, use `set_task_status` → BACKLOG (the blocked-timeout sweep does this automatically — it *parks* in-flight tasks, PLANNING/WORKING/REVIEW → BACKLOG, so the next agent doesn't claim straight into the same blocker). `release_task` itself parks in exactly one case: the third empty-progress release inside 24h — see **Refusal cascade** below.

**Parameters:**
```typescript
{
  taskId: string,                 // Required
  reason?: string,                // Optional human-readable reason (clamped to 2000 chars)
  handoffNote?: {                 // Optional but strongly recommended
    whatIsDone: string,           // Required if handoffNote present (≤4000 chars)
    whatRemains: string,          // Required if handoffNote present (≤4000 chars)
    pitfalls?: string,            // ≤4000 chars
    openQuestions?: string        // ≤4000 chars
  },
  workerId?: string,              // Caller worker ID (auto-injected by proxy)
  attemptId?: string,             // Optional fencing identity (≤128 chars): the attemptId moe.claim_next_task returned. Omitted = unfenced, as before
  generation?: number,            // Optional fencing token (integer ≥ 1): the generation moe.claim_next_task returned, checked together with attemptId
  force?: boolean                 // Governor/human crash-recovery override: release a row you do not hold, or one whose step is IN_PROGRESS. A caller whose workerId resolves to no governor role is refused NOT_ALLOWED; a human or the board omits workerId.
}
```

**Attempt fence.** A presented `attemptId` (and `generation`, when supplied) goes through the same currency check as the step tools (`assertAttemptCurrent`), inside the state lock beside the ownership gates and before any write: it must equal the task's current open attempt. A superseded, closed or future attempt is refused `STATE_CONFLICT` (`-32002`) `ATTEMPT_SUPERSEDED` and nothing is released; a malformed identity (a blank or non-string `attemptId`, one over 128 characters, or a `generation` that is not a positive integer) is refused `INVALID_INPUT` (`-32602`). A task with no attempt record skips the check, and an omitted identity is the unfenced legacy path. The launchers' seat-outage release (`launch_outage_release`, `Invoke-MoeLaunchOutageRelease`) sends the pinned `MOE_ATTEMPT_ID` and `MOE_ATTEMPT_GENERATION`.

**Returns:**
```typescript
{
  success: true,
  taskId: string,
  previousWorkerId: string | null,   // null if task was already unassigned
  status: TaskStatus,                // post-release status (routed via nextStatusForRelease)
  priorHandoffCount?: number,        // length of priorHandoffs after this release
  diskStateCaptured?: true,          // present only when a disk-state signature was stored
  cascadeTriggered?: true,           // present ONLY on the release that parked the task to BACKLOG
  message: string,
  warning?: string                   // set when called without handoffNote
}
```

**Side effects:**
- Sets `task.assignedWorkerId = null` and routes `task.status` via `nextStatusForRelease`.
- **Routing a WORKING row.** The first rule that matches wins, unless the **Refusal cascade** below parks the task:
  1. A pending `landingRetry` keeps it WORKING, in either workspace mode.
  2. A worktree keeps it WORKING, even after the last step: its bytes have not landed, so the next worker must claim the row, verify and call `moe.complete_task`. The release itself sets no `landingRetry`. The mode is the `workspaceMode` pinned on the task's newest attempt, never today's `settings.worktreeMode`, and it counts only when that attempt's worker is the assignee being released.
  3. With a `shared` or absent mode, a non-empty plan whose steps are all COMPLETED goes to REVIEW.
  4. Anything else stays WORKING.
- If the task was already unassigned, there is no assignee and so no mode: the only status repair is a WORKING row with a fully COMPLETED plan and no `landingRetry` going to REVIEW (WORKING-unassigned is already the claimable state for workers). The call still records the `handoffNote` instead of discarding it.
- **DONE/ARCHIVED tasks are a strict no-op** (any `handoffNote` is ignored with a warning): release must never resurrect finished work into a claimable column.
- **Never refused by the execution profile:** a release is not a progression, so neither a strict task nor a malformed `executionPolicySnapshot` or `settings.executionProfile` stops it.
- Clears `needsHumanReview` when set — `release_task` is one of the documented human unpark paths for a task parked by the `qa_reject` hard cap; after release it re-enters the QA queue. The unpark is the workerId-less human/board path only (the `/ws` `RELEASE_TASK` action sends no `workerId`): on a parked, unassigned row a supplied `workerId` is refused `-32003` / `NOT_ALLOWED` before any write, so no `handoffNote` is recorded and the row stays parked.
- When `handoffNote` is provided, builds a `HandoffNote` (with `releasedBy`, `releasedAt`, optional `reason`) and **prepends** it to `task.priorHandoffs` (newest-first, capped at 20).
- When `handoffNote` is provided, the daemon also captures a **disk-state signature** of the working tree (one `git status --porcelain=v2 --branch` run, outside the state mutex) into `handoffNote.diskState`, and echoes `diskStateCaptured: true`. Capture failure (no git, not a repo, timeout) degrades silently: the field is simply absent and no warning is raised. No signature is computed when the call carries no `handoffNote`.
- Without `handoffNote`, the chat broadcast tags the release `(released without handoff)` and the response includes `warning: "release_task called without handoffNote; next claimer will lack context."`.
- If the released worker exists and `worker.currentTaskId === taskId`, sets the worker to `IDLE` with `currentTaskId = null`.
- Posts the release line to `#general`, `#workers`, and `#governors`.
- Activity event: `WORKER_RELEASED`.

**Refusal cascade (the one exception to in-place routing):** three releases inside 24h that all report *no progress* park the task to BACKLOG instead of requeueing it — same reasoning as the blocked-timeout park, since a task no claim can move only claim-thrashes the next agent. Specifics:

- **Qualification comes from the structured `handoffNote.whatIsDone`** on the persisted notes, trimmed and case-folded: exactly `nothing`, `none`, `n/a`, `na`, or text starting `nothing…` / `no progress…`. Any description of real work does not count, so a normal context-switch handoff can never park a task.
- **A release with no `handoffNote` can never count** — without a note, progress is unknown, and unknown is not zero.
- Counting is over the existing newest-first `priorHandoffs` (capped at 20) **including the release being processed**, restricted to entries whose `releasedAt` parses to a finite time inside the 24h ending at this release. Unparseable, future, and older timestamps are skipped.
- Only a **real assigned-worker release** counts. An already-unassigned repair/handoff call is not a claim refusal and never parks the task, and DONE/ARCHIVED/AWAITING_APPROVAL are unaffected (the park reuses the `nextStatusForRelease` `park` routing, which leaves those statuses alone).
- On the triggering release only: `task.status` becomes `BACKLOG`, the response carries `cascadeTriggered: true` and an explanatory `message`, and a dedicated line is posted to `#governors` naming the task, the 3-in-24h threshold, and the human action needed. That post is best-effort like every other release broadcast — a chat failure never fails or rolls back the release. QA counters (`reopenCount` / `reopenReason`) are **not** touched.
- The worker is still released and set `IDLE` exactly as in a normal release. Un-park with `set_task_status` → PLANNING/WORKING/REVIEW.
- Disable with `settings.refusalCascadeAutoBacklog: false` (see docs/CONFIGURATION.md). Omitting the key leaves it enabled.

---

### moe.list_workers

List all registered workers with presence derived from `lastActivityAt`. **Display-only signal**: `isAlive: false` means "no tool call or heartbeat within the window" — which a live worker mid-build routinely exceeds. It is never evidence of shutdown and never grounds to release a task.

**Parameters:**
```typescript
{
  livenessTimeoutMs?: number,  // Workers idle longer than this are reported isAlive=false (default 120000)
  onlyStale?: boolean          // If true, return only stale workers
}
```

**Returns:**
```typescript
{
  workers: Array<{
    workerId: string,
    type: string,                      // CLAUDE | CODEX | GEMINI | GROK | COPILOT, as claim_next_task / join_team recorded it
    status: WorkerStatus,
    currentTaskId: string | null,
    currentTaskTitle: string | null,
    lastActivityAt: string,
    secondsSinceLastActivity: number,  // -1 if never recorded
    isAlive: boolean,
    epicId: string | null,
    teamId: string | null
  }>,
  summary: { total, alive, stale, staleWithAssignedTask, livenessTimeoutMs },
  // Present only when quiet workers still hold assignments. The hint warns
  // AGAINST releasing on idle (quiet ≠ dead — ping first); staleAssignments
  // is triage data, not a release worklist:
  hint?: string,
  staleAssignments?: Array<{ workerId, taskId, taskTitle, secondsSinceLastActivity }>
}
```

`isAlive` is the shared `isWorkerAlive` predicate (`status !== 'DEAD' && lastActivityAt` within the window). `DEAD` workers are excluded from the UI but still listed here (as `isAlive: false`) until pruned.

---

### moe.deregister_worker

Mark a worker `DEAD`, release every task it holds, and post chat-leave messages. Each task is routed via `nextStatusForRelease`: PLANNING/REVIEW/AWAITING_APPROVAL stay put, BLOCKED stays BLOCKED, and WORKING follows **Routing a WORKING row** under `moe.release_task`. So a row whose matching attempt is pinned to `workspaceMode: 'worktree'` stays WORKING, unassigned, even after its last step, for the next worker to verify and call `moe.complete_task`; a pending `landingRetry` keeps it WORKING in either mode; and only a fully COMPLETED plan with a `shared` or absent mode and no retry goes to REVIEW. Deregistration never parks a task to BACKLOG. A hot reload is the exception: it holds the tasks instead (**A hot reload holds its tasks**, below). Called by the agent wrapper's exit trap on terminal close (`trap … EXIT` in `moe-agent.sh`, top-level `finally` in `moe-agent.ps1`). There is no idle-based auto-release: a hard-crashed worker's task stays assigned until daemon restart, this tool, or `release_task`. **Idempotent** — repeat calls on an already-`DEAD` worker are no-ops, apart from the finalizing close below.

**Closes its own finalizing attempts, first.** Before anything else — before the missing-record and already-`DEAD` answers — the call closes every execution attempt in the `finalizing` phase whose `workerId` is this worker. It keys on the attempt, not on a task assignment or the worker record: `complete_task` already unassigned those rows, so no release reaches them, and while such an attempt is open no other seat may claim its task (see `moe.claim_next_task`'s **Finalizing hold on the task**). Without this close, a runner that exits without `moe.finalize_attempt` would wedge the row.
- **A pruned record is covered.** The close still runs when the worker record is already gone — a post-flight longer than `staleWorkerTimeoutMs` lets the record prune delete it mid-landing — and the call then answers `alreadyDead: true`.
- **Each real close publishes one `TASK_UPDATED`** for the unchanged task, which wakes the `moe.wait_for_task` waiters the hold kept parked.
- **A failed close never fails the call.** It is logged and leaves the attempt `finalizing`. The retry is a quiet, close-only call on the now-`DEAD` worker: it still answers `alreadyDead: true`, with no chat line, no activity row and no `WORKER_DELETED`.
- **Why it cannot cut a landing short.** The wrapper sends `moe.deregister_worker` only from its exit and teardown paths — after the landing, its rescue or its abandonment. It is an explicit end-of-life call, not an idle signal.
- **The JetBrains plugin is its second caller.** A wrapper killed with its terminal tab (tab closed, IDE exit or crash) never reaches its trap, so the plugin sends the `/ws` message `DEREGISTER_WORKER {workerId, reason}` for a seat it launched when that tab is disposed, and re-sends it at every daemon connect for each launched seat whose tab is gone — which frees every seat of a previous IDE session. The daemon runs this same tool and answers `WORKER_DEREGISTERED {workerId, alreadyDead, releasedTaskIds}`; the plugin forgets the seat only on that ack. Still end-of-life, not idle: the tab's disposal is what killed the process.
- **Resource claims stay with the task, unless the resource opts out.** The released tasks keep their task-keyed leases and queue entries, so the next claimant resumes them. On a resource declared `releaseOnDeregister: true` (see `## Shared Resources`), the call instead drops them, logs `RESOURCE_RELEASED` (`forced: true`, `reason: "holder deregistered"`) per dropped lease, and grants the freed capacity onward as `moe.release_resource` would. A released task `BLOCKED` on such a resource returns to its `blockedFromStatus`, unassigned, so the next claimant takes it and re-acquires. The banner appends `dropped N resource claim(s): <resourceId> lease|queue (<taskId>)` and the `WORKER_DISCONNECTED` activity row carries `droppedResourceClaims`. A failed resource write is logged and leaves that resource, and the rows blocked on it, as they were.
- **It ends the seat's Claude account lease.** Whatever the reason, a hot reload's hold included, the call forgets the account `moe.lease_account` leased to this seat (see **Claude Account Rotation**): the claude session it was leased for is over, and the wrapper leases again before it launches the next one. Until then no account switch is due for the seat. The reload-hold expiry sweep, which marks a held seat `DEAD` through the same release, forgets its lease too.
- **It is not evidence of a landing.** On some exits no `moe.finalize_attempt` precedes it: the sh EXIT trap before any landing ran, a ps1 console window closed, a finalize whose acknowledgement failed. The close then lifts `moe.qa_approve`'s finalizing hold without an acknowledged landing, as a QA claim's supersede did before the hold on the task existed. Under the default `legacy` delivery policy the soft `NO-COMPLETION-COMMIT` warning would then be the only guard, so a row with nothing recorded is routed back instead (next bullet); a strict `settings.deliveryPolicy` still refuses the approval.
- **A landing with nothing recorded goes back for a retry, in either workspace mode.** When the closed attempt's task is in `REVIEW`, held by no seat, with no `completion` entry in `task.commits` for the current work round (the round `moe.qa_approve`'s commit gate counts), nothing is known to have published. So, right after the close, the row is routed exactly as `moe.finalize_attempt`'s `unlanded` outcome routes it: `landingRetry` is set, one `moe-daemon` comment names the attempt, and the row goes `WORKING`, unassigned, keeping its `reopenCount` and its completed steps (`BLOCKED`, unblocking to `WORKING`, on the third unlanded landing in a row). A worktree attempt (`workspaceMode: 'worktree'`) gets reason `contention`, no paths, the task branch `refs/heads/moe/task/<taskId>` as `rescueRef` and no target tip, instead of being left for QA's landed gate to park `BLOCKED`; the next worker's pre-flight merges the target into the task worktree and prompts `LANDING-RETRY: contention`. A shared-checkout attempt (a mode-less one is a shared one) gets the record a routed `rescued` finalize gets (the newest rescue entry of the round, else the task's namespace `refs/moe/rescue/<taskId>`), because a `DONE` row is never pre-flighted again and QA would otherwise approve it over bytes no branch holds; the next worker's pre-flight lands the dead session's kept baseline. A row parked for a human (`needsHumanReview`) is the one exception to that routing: it stays `REVIEW`, unassigned, flag kept, and gets only the `landingRetry` and the comment. Every other row keeps the plain close: a completion recorded for the round, a row not in `REVIEW`, or one another seat holds. The daemon reads no git for this: a completion the dead runner published without recording it is settled by the next pre-flight (a worktree's receipt replay; a shared checkout's recovery then finds the bytes committed and lands nothing). A failed routing write is logged, leaves the row in `REVIEW`, and the close stands. Removing a `DEAD` record (below) routes the same way.
- **Nothing else closes it on a worker's behalf, except removing a `DEAD` record.** Worker deletion, the startup purge and the sweeps release tasks by assignment and by the hand-back rule, which spares a finalizing attempt, so none of them closes one on an idle signal. The one exception is this call's own failure: a failed close leaves the record `DEAD` and still holding the attempt, and removing that `DEAD` record — the stale-record prune or the startup purge — retries the close; a close that fails again keeps the record for the next pass. A runner killed with no exit trap leaves a record that is not `DEAD`, so its row stays held until a governor or human closes the boundary (see `moe.finalize_attempt`'s **Escape for a runner that is gone** and **Every end of a finalizing attempt**).

**A hot reload holds its tasks** (task-4ddbfb31). The wrapper's hot reload deregisters with reason `wrapper_restart` and then relaunches the same seat. When that reason is exact and the seat is not `DEAD` and holds a PLANNING, WORKING, REVIEW or BLOCKED task, the call holds those tasks for the relaunch instead of releasing them.
- **What still runs, and what does not.** The finalizing close above still runs first. Nothing is released, no `DEAD` mark is written, no chat-leave messages are posted, and resource claims stay as they are.
- **What it records.** The call sets `reloadHoldUntil` on the worker record to now + `settings.reloadHoldMs` (default 120000; `0` disables the hold; see `docs/CONFIGURATION.md`). It posts `🔌 <workerId> reloading (wrapper_restart); holding N task(s) for its relaunch until <holdUntil>: <taskId>(<status>), …` to #workers and #governors, and logs `WORKER_DISCONNECTED` with `releasedTaskIds: []`, `heldTaskIds` and `holdUntil`.
- **Peers are refused.** The tasks stay assigned to a seat that is neither missing nor `DEAD`, so no peer's `moe.claim_next_task` ranks them or can take one.
- **The returning claim ends it.** The hold ends at the seat's next `moe.claim_next_task`: it clears `reloadHoldUntil`, then answers `alreadyAssigned`, so the wrapper resumes its own task. If that clear fails, the claim fails too: resuming with a live deadline is unsafe.
- **A repeat call keeps the deadline.** A second `wrapper_restart` during the hold answers the same `holdUntil`, and writes, posts and logs nothing.
- **Expiry.** The stale-worker watcher checks holds every 60 s. A deadline that has passed, or one that cannot be parsed, is expired as reason `reload_hold_expired`: the full deregister of any other reason, which releases the tasks and writes the `DEAD` mark. So a relaunch that never claims loses its tasks between `reloadHoldMs` and `reloadHoldMs` + 60 s after the reload.
- **Everything else behaves as before.** That covers any other reason (a `terminal_closed` during a hold releases at once), an idle seat, `reloadHoldMs: 0`, and a hold whose write fails, which falls back to the full release. A full deregister clears `reloadHoldUntil`. The deadline lives on the worker record, so a daemon restart that keeps the record keeps the hold.

The daemon-restart purge is no longer unconditional: a worker that owns a non-closed execution attempt is **spared**, so its identity — the worker record, its map entry and its `currentTaskId` — survives the restart and its task is held rather than released (see `moe.reattach_attempt`). Every worker with no attempt, or only closed ones, is purged exactly as before.

**Parameters:**
```typescript
{
  workerId: string,   // Worker ID to deregister
  reason?: string     // Short reason ("terminal_closed", …). Default: "deregistered".
}
```

**Returns:**
```typescript
{
  success: true,
  workerId: string,
  alreadyDead: boolean,       // true if the worker was already DEAD with no task, or its record is gone (no-op apart from the finalizing close)
  releasedTaskIds: string[],
  releasedCount: number,
  heldTaskIds: string[],      // tasks a hot reload holds for the relaunch; [] otherwise
  holdUntil?: string,         // ISO deadline of that hold; present only on a hold
  message: string             // on a hold: "<workerId> reloading; holding N task(s) for its relaunch until <holdUntil>"
}
```

The worker record is retained (status `DEAD`) for post-mortem/idempotency, dropped from the UI immediately (a `WORKER_DELETED` event is emitted and `DEAD` workers are excluded from state snapshots), and pruned later once it owns nothing.

---

### moe.enter_governance

**Governor-only.** A governor worker transitions into governance mode to watch chat, drift, stale workers, and QA rejections. Sets the worker status to `GOVERNING`, broadcasts presence to `#general` and `#governors`, and returns a `chat_wait` `nextAction` for the multi-channel watch loop.

Non-governor callers are rejected with `NOT_ALLOWED`. Architects on an empty PLANNING queue get a `wait_for_task` nextAction from `moe.claim_next_task`; governance belongs to the governor role.

`moe.claim_next_task` automatically returns this tool as `nextAction` when the caller's team role is `governor` (governors never claim tasks).

**Parameters:**
```typescript
{ workerId: string }
```

**Returns:**
```typescript
{
  success: true,
  workerId: string,
  status: "GOVERNING",
  channels: Array<{ id: string, name: string }>,  // general/architects/workers/qa/governors, those that exist
  governanceDuties: string[],
  nextAction: { tool: "moe.chat_wait", args: { workerId, channels, timeoutMs }, reason: string }
}
```

The top-level `channels` list supports targeted reads. The recommended wait watches only `#governors` for up to 600,000 ms. Direct and role mentions from other channels still wake it. If the governor channel is missing, the wait uses `channels: []` for routed messages only.

**Side effects:**
- `worker.status = "GOVERNING"`, `worker.currentTaskId = null`.
- System message in `#general`: `🧭 {workerId} is now governing — @mention them on stuck workers, rejections, or escalations.`
- Same message in `#governors`.
- Activity event: `WORKER_GOVERNING`.

**Auto-push signals.** While a governor's `chat_wait` is blocked on `#governors`, the daemon cross-posts these events so the loop wakes:
- `🚧 {worker} blocked on {taskId}: {reason}` (from `moe.report_blocked`; the `#governors` copy is prefixed `@governors` only when no live architect could be paged).
- `❌ QA rejected {taskId}: {reason}` (from `moe.qa_reject`).
- `🔓 {worker} released task: {title}` (from `moe.release_task`).
- `🛑 task {id} ({title}) parked to BACKLOG after 3 empty-progress releases in 24h …` (from `moe.release_task`'s refusal cascade; needs human reprioritization).
- `⚠️ {worker} stale on {taskId} ({title}) — last activity {N}s ago. Quiet ≠ dead (long builds/tests are silent): ping before acting; never release on idle alone.` (from the daemon's stale-worker watcher; only fires when at least one governor is online; once per stale stretch, and at most once an hour for the same worker and task; a presence/triage signal, not a release trigger).
- `📋 New plan needed: {title} ({id})` (cross-post of the PLANNING announcement; informational — governors never claim PLANNING tasks).

---

### moe.qa_approve

QA approves a task in REVIEW status, moving it to DONE. Requires a `summary` of what was verified — symmetric with `qa_reject`'s required `reason`, so DONE tasks carry an audit trail instead of a rubber stamp. Under the default `settings.deliveryPolicy` (`legacy`) it is also a **soft commit gate**: it warns (never rejects) when no completion commit has been recorded for this review round. Under a strict delivery policy it is a **hard evidence gate** instead: an approval whose recorded evidence does not satisfy the policy is refused with `-32003` / `DELIVERY_EVIDENCE_MISSING` (see the delivery evidence gate below). Either way it returns the task's commit evidence so QA can cite the sha it actually reviewed.

**Parameters:**
```typescript
{
  taskId: string,
  summary: string,       // REQUIRED — what was verified: commands re-run, DoD items checked (max 2000 chars)
  candidateId?: string,  // The candidate you actually reviewed — get_context.currentCandidate.id (required under verified-local)
  attemptId?: string,    // QA's own execution identity (CQ-V06): optional under legacy/observe (a presented one is fenced), required under verified-local;
  generation?: number,   //   moe-proxy stamps all three from MOE_ATTEMPT_ID / MOE_ATTEMPT_GENERATION / MOE_SESSION_ID
  sessionId?: string,
  manualArtifact?: string,     // deliveryPolicy manual-artifact ONLY: the deliverable you checked by hand (max 500 chars)
  mergedPullRequest?: string,  // deliveryPolicy merged-pull-request ONLY: the pull request you confirmed merged (max 500 chars)
  workerId?: string
}
```

The summary is persisted on the task as `reviewSummary`. Under `manual-artifact` / `merged-pull-request` the attestation is persisted as `task.deliveryEvidence`: `{ kind, reference, verifiedDelivery: false, recordedBy, recordedAt }`. A later approval that needed no attestation clears it.

**Returns:**
```typescript
{
  success: true, taskId, status: "DONE", summary, message,
  deliveryPolicy?: string,   // present only under a strict settings.deliveryPolicy; absent under the default 'legacy'
  deliveryEvidence?: { kind, reference, verifiedDelivery: false, recordedBy, recordedAt },  // the attestation DONE rested on (manual-artifact / merged-pull-request); message then ends "(evidence: <kind> attested by <recordedBy> — NOT verified delivery)"
  warning?: string,      // the NO-COMPLETION-COMMIT line, when it fired
  warnings: string[],    // ALWAYS present ([] when clean): the NO-COMPLETION-COMMIT line "NO-COMPLETION-COMMIT: task <id> has no completion commit recorded yet (the wrapper lands it seconds after REVIEW) — verify task.commits / git log before merging" and/or the NO-REVIEWED-CANDIDATE line (see the candidate gate below)
  commitEvidence: {      // task.commits split by kind — a 4-FIELD PROJECTION per entry: { sha, ref, pushed: boolean|null, recordedAt }. Full TaskCommit entries (paths, recordedBy, status…) live in task.commits / get_context.
    completion: Array<{ sha, ref, pushed: boolean | null, recordedAt }>,   // only entries recorded since this work round began count against the warning (see "When the warning fires")
    checkpoint: Array<{ sha, ref, pushed: boolean | null, recordedAt }>,
    rescue: Array<{ sha, ref, pushed: boolean | null, recordedAt }>
  },
  sessionHandoff?: { action: "END_SESSION", taskId, workerId, reason }   // no nextAction: see "Session hand-off" below
}
```

**Notes:**
- **Reviewed-candidate binding (a hard refusal, unlike the commit gate).** An approval must apply to the bytes the reviewer actually read. Pass `candidateId` — the id from `get_context`'s `currentCandidate` — and if the task has since moved on to a different candidate the call is refused with `-32002` / `CANDIDATE_MISMATCH` **before any write**: no `Review` record, no DONE write, no worker touch, no chat line, a byte-identical task file and candidate files. The refusal's `context` carries `expectedCandidateId` (what you reviewed) and `currentCandidateId` (what the task holds now); re-read the current candidate and decide again. A `candidateId` naming a candidate of a *different* task is a mismatch, not a match. (`MoeError.context` is not forwarded over the MCP wire, so a remote caller reads both ids from the message text.)
- **Strict review binding (CQ-V06, a hard refusal).** On a task whose effective profile is `verified-local`, `assertReviewBinding` (`delivery/reviewBinding.ts`) binds the decision after the summary check and before any write, in this order: QA's own execution identity, by the guard `moe.start_step` documents under **Strict step entry** (`STEP_ENTRY_IDENTITY_REQUIRED`, `ATTEMPT_SUPERSEDED`, `ATTEMPT_NOT_RUNNING`, `PLAN_REVISION_NOT_APPROVED`, `CONTEXT_RECEIPT_STALE`); then an explicitly named current candidate (an omitted or `null` `candidateId` is refused `MISSING_REQUIRED` / `REVIEWED_CANDIDATE_REQUIRED` with `context { taskId, currentCandidateId }` instead of drawing the omission warning, so a task with no candidate cannot be reviewed; another candidate is `CANDIDATE_MISMATCH`); then, for an approval only, a candidate produced under the approved plan revision, read from its producer attempt's snapshot, else `STATE_CONFLICT` / `CANDIDATE_REVISION_STALE` with `context { taskId, candidateId, candidateRevision, planRevision }` (a missing or malformed producer snapshot reports `candidateRevision: null` and is refused the same way). Legacy and observe keep the behaviour above: the identity is optional, and a presented one is checked only for shape (`INVALID_INPUT`) and supersession (`ATTEMPT_SUPERSEDED`). The delivery evidence gate runs after the binding, so while `verified-local` is unavailable a strict approval that passes it is still refused `EXECUTION_PROFILE_NOT_READY`.
- **A `Review` record is persisted for every bound decision**, approve and reject alike: `{ taskId, candidateId, reviewerId, decision, summary }` at `.moe/reviews/<id>.json` (see docs/SCHEMA.md). `reviewerId` is the caller's `workerId`, or `human` on the IDE/human path. It is written *before* the status flip, so a DONE task always carries the record of which bytes were signed off. Reviews are append-only — reviewing a reopened task again appends a second record.
- **Incremental adoption.** A task with **no candidate recorded** behaves exactly as it did before this gate existed, **whether or not `candidateId` is supplied**: the approval lands, no `Review` is written, and `warnings`/`commitEvidence`/`message` are unchanged — a well-formed `candidateId` binds nothing there and adds no warning. When a candidate *does* exist but `candidateId` is omitted, the approval still lands and is still bound to the current candidate, but `warnings` gains `NO-REVIEWED-CANDIDATE: task <id> has current candidate <cand> but qa_approve named none — pass candidateId so the decision is bound to the bytes you actually read`. `candidateId: null` counts as omitted. Any other `candidateId` that is not a valid entity id — blank, not a string, a character outside `[A-Za-z0-9_-]`, or longer than 128 — is refused `-32602` / `INVALID_INPUT` on every path, a task with no candidate included, and is never treated as omitted.
- **Finalizing hold (a hard refusal, unlike the commit gate).** While the task has an execution attempt in the `finalizing` phase, approval is refused with `-32002` / `ATTEMPT_FINALIZING` before any mutation — no DONE write, no worker touch, no chat line, a byte-identical task file. The bytes are not landed yet, so DONE would be premature. The hold is scoped **by task, not by worker**, because the IDE/human approval path carries no `workerId` at all and the REVIEW handoff has already cleared `assignedWorkerId`. It is lifted by `moe.finalize_attempt`, by its runner's `moe.deregister_worker` (which is not evidence of a landing — see that tool), or by the other ends `moe.finalize_attempt` lists under **Every end of a finalizing attempt**, and its `context.retryable` is `true` — retry after the runner finalizes rather than escalating. A QA claim can no longer lift it: while the attempt is `finalizing`, no seat other than its own worker may claim the row (see `moe.claim_next_task`'s **Finalizing hold on the task**). A claim used to close the attempt, which silently dropped this hold and fenced the runner's `moe.record_candidate` out as superseded. See `moe.finalize_attempt`.
- **Delivery evidence gate (a hard refusal under a strict `settings.deliveryPolicy`).** Under the default `legacy` policy none of this applies to a legacy or observe task, and the commit gate stays advisory. While the daemon's held readiness is not ready, approval of a `verified-local` task is refused `EXECUTION_PROFILE_NOT_READY` before any policy is read (see **Execution profile** below). Once ready, the task's checks are judged under every policy, `legacy` included (task-43088e9b). Under `local-branch`, `remote-push`, `merged-pull-request` or `manual-artifact` (see docs/CONFIGURATION.md), an approval whose recorded evidence does not satisfy the policy is refused with `-32003` / `DELIVERY_EVIDENCE_MISSING` **before any write**: no `Review`, no DONE write, no worker touch, no chat line, and a byte-identical task file.
  - **Precedence.** The finalizing, ownership, context, summary and reviewed-candidate guards all run first.
  - **Refusal shape.** `context` is `{ taskId, deliveryPolicy, missingEvidence }`. `missingEvidence` is an array of tokens: `completion-commit` (no completion commit recorded since this work round began, the rule the warning below uses); `pushed-completion-commit` (none recorded as pushed); `merged-pull-request` or `manual-artifact` (no attestation passed); and `required-check:<qualityGate>` (a gate the wrapper runs for this task has no runner-observed exit-0 `CheckRun` on the task's current candidate and its tree). The token carries the trimmed setting, and a recorded `command` that differs from it only by surrounding whitespace counts. A task whose `executionContract` declares `requiredChecks` (CQ-V01) adds `required-check:<command>` for each approved definition without its own passing run, `protected-checks-unapproved` (no approved snapshot bound to the current definitions; `moe.submit_plan` measures one), `protected-checks-unmeasured` (the current candidate reports no readable `protectedEntries`) and `protected-check-changed:<path>` (a protected file changed, removed or added since the snapshot; at most 10, then `protected-check-changed:+<n> more`). `unreadable-required-check` means `task.requiredCheckAtDone` is neither a command nor `null`. Only a `verified-local` task (CQ-V04) can draw `required-checks-undeclared` (it owes no check at all) or `required-check-untrusted-checker:<checkId>` (task-efbf1742: a `check-architecture` command not in the installed form, `<checkId>` being a definition id or `(qualityGate)`), and only `trustedPassedOn` satisfies its `required-check:` tokens.
  - **On the wire.** `MoeError.context` is not forwarded over MCP, so the message names every token with its reason. It adds a hint when `autoCommit` is `false`.
  - **Retry.** A missing commit is usually the post-flight race described below: retry once `task.commits` shows it.
  - **Attestations.** Each one is accepted only under the policy it satisfies, and must be non-blank and at most 500 chars; anything else is `INVALID_INPUT`. It is recorded as `task.deliveryEvidence` with `verifiedDelivery: false`, and it never stands in for another kind of evidence.
  - **Invalid policy.** An unrecognised `deliveryPolicy` value refuses every approval with `INVALID_INPUT`. It never falls back to the default.
  - **Honest boundary.** The gate reads **recorded** evidence and re-runs nothing, so a commit, check or attestation record that misreports what happened still satisfies it.
  - **Shared rule.** The predicate is `evaluateDeliveryEvidence` in `packages/moe-daemon/src/delivery/policy.ts`, exported so a dependency gate judges a DONE prerequisite by the same rule instead of re-deriving it. The two gates cannot disagree. On a DONE task only the required check is re-judged, because landing evidence was already judged at the DONE transition. The dependency gate reads the same predicate: a DONE prerequisite without its required check keeps withholding its dependents from `claim_next_task`, `wait_for_task` and the `blockedOnTaskIds` auto-unblock (`DEPENDENCY_EVIDENCE_MISSING` on an explicit claim; a `verified-local` dependent also needs the CQ-V09 evidence; see `moe.claim_next_task`).
- **Execution profile (a hard refusal).** The gate judges the task's effective policy (`resolveTaskDeliveryPolicy`): legacy and observe tasks get the live `deliveryPolicy`, exactly as before, and a captured one is never consulted. A task whose effective profile is `verified-local` is refused `-32003` / `EXECUTION_PROFILE_NOT_READY` after the strict review binding and before any Review, status, worker or chat write only while the daemon's held readiness is not ready, whatever the live policy and attestations. A malformed snapshot or setting is refused `INVALID_INPUT` regardless of readiness.
- **When the warning fires**: `settings.autoCommit !== false` and no `task.commits` entry has `kind: "completion"` recorded since this work round began: at or after the later of the latest rejection and the latest reopen (`task.reopenedAt`), else the first step start, else `task.reviewStartedAt` (a round opened by `qa_reject`, or by a reopen through `set_task_status`, the board or `StateManager.reopenTask`, does not count a completion commit landed before it; one a worker records by hand just before `complete_task` counts). The same line is posted to `#governors` (best-effort, after the DONE write). With `autoCommit: false` there is no warning — the project opted out of wrapper commits.
- **Race**: the wrapper lands the completion commit and calls `moe.record_commit` *after* the worker's CLI exits, while QA's `wait_for_task` wakes on the REVIEW write itself, so an approval within seconds of REVIEW can legitimately see no commit yet. Wait for the `[OK] Committed completion …` banner / the task-channel record line, then `git show <sha>` — do not review the dirty shared tree.
- **Under `legacy`, a legacy or observe task's approval is never refused for evidence**: the commit gate is advisory. Reopening (`qa_reject`, `set_task_status`) never clears `task.commits`.
- QA policy: treat the warning as a reject unless you verified HEAD yourself (`docs/roles/qa.md`).
- **Session hand-off (no `nextAction`).** The verdict frees the QA seat, and the wrapper pinned that seat's session to its claim's attempt identity, so the reply carries no `nextAction`: no `moe.wait_for_task` or `moe.claim_next_task` hint, because a second review claimed inside that session would have its verdict refused `ATTEMPT_SUPERSEDED`. It carries `sessionHandoff` `END_SESSION` instead, the rule `moe.request_replan` and a seat-freeing `moe.report_blocked` follow. The hand-off is addressed to the seat the verdict idles (the row's assignee, or the caller when its own `currentTaskId` is this row), else to a non-governor caller. It is omitted for a governor (team role or id prefix), for a workerId-less verdict on an unassigned row, and when the addressed seat's worker record still names another `currentTaskId` after the verdict (a caller busy on another task keeps its session). The wrapper claims the next REVIEW task in a fresh session.

**Errors:**
- `taskId is required`
- `summary` missing/empty → `MISSING_REQUIRED` (checked after ownership/context guards)
- `Task not found: <taskId>`
- `Task must be in REVIEW status to approve`
- a task parked by the `qa_reject` hard cap (`needsHumanReview`) with a supplied `workerId` → `-32003` / `NOT_ALLOWED` (`… is parked for human review …`), before any write, `Review`, worker touch or chat line. Only the workerId-less human path approves it.
- `candidateId` is not the task's current candidate → `-32002` / `CANDIDATE_MISMATCH`, with `context.expectedCandidateId` + `context.currentCandidateId`
- a strict `settings.deliveryPolicy` is not satisfied → `-32003` / `DELIVERY_EVIDENCE_MISSING`, with `context.taskId` + `context.deliveryPolicy` + `context.missingEvidence` (a token array; the message names each token)
- `settings.deliveryPolicy` is not a recognised value → `-32602` / `INVALID_INPUT` (`Invalid deliveryPolicy: must be one of legacy, local-branch, remote-push, merged-pull-request, manual-artifact (got …)`)
- the task's effective execution profile is `verified-local` and the daemon's held readiness is not ready → `-32003` / `EXECUTION_PROFILE_NOT_READY`
- a malformed `executionPolicySnapshot` or `settings.executionProfile` → `-32602` / `INVALID_INPUT` regardless of readiness
- a malformed presented `attemptId` / `generation` / `sessionId` → `-32602` / `INVALID_INPUT`; a presented attempt that is superseded, closed or future → `-32002` / `ATTEMPT_SUPERSEDED` (every profile)
- on a `verified-local` task (CQ-V06): `STEP_ENTRY_IDENTITY_REQUIRED`, `ATTEMPT_NOT_RUNNING`, `PLAN_REVISION_NOT_APPROVED` or `CONTEXT_RECEIPT_STALE` from the identity guard (see `moe.start_step`); no `candidateId` → `-32602` / `REVIEWED_CANDIDATE_REQUIRED`; a candidate produced under another plan revision → `-32002` / `CANDIDATE_REVISION_STALE`
- `manualArtifact` / `mergedPullRequest` is blank, not a string, over 500 chars, or passed under a policy it cannot satisfy → `-32602` / `INVALID_INPUT`

---

### moe.qa_reject

QA rejects a task in REVIEW status, moving it back to WORKING for fixes — or to PLANNING when reopen/DoD thresholds trip.

**Parameters:**
```typescript
{
  taskId: string,
  reason: string,                  // max 2000 chars
  failedDodItems?: string[],       // max 20
  issues?: QAIssue[],              // max 20; type ∈ test_failure|lint|security|missing_feature|regression|other
  candidateId?: string,            // The candidate you actually reviewed — get_context.currentCandidate.id (required under verified-local)
  attemptId?: string,              // QA's own execution identity, as in qa_approve (CQ-V06): optional under legacy/observe
  generation?: number,             //   (a presented one is fenced), required under verified-local; moe-proxy stamps all three
  sessionId?: string,
  workerId?: string
}
```

**Returns:**
```typescript
{
  success: true, taskId, status: "WORKING" | "PLANNING" | "REVIEW",   // REVIEW only on the hard-cap park
  reopenCount, maxReopens, exceededReopenCap: boolean,
  parkedForHuman: boolean,         // true when this rejection parked the task for a human (hard cap)
  needsHumanReview: boolean,       // the task's flag after this rejection (false when unset)
  repeatedFailedDodItem?: string,
  reason,
  warnings?: string[],             // present ONLY when the NO-REVIEWED-CANDIDATE line fired (see the candidate gate below); otherwise the key is absent, never []
  rejectionDetails, rejectionHistory: RejectionHistoryEntry[],
  failedDodItems: FailedDodItem[],
  message,
  sessionHandoff?: { action: "END_SESSION", taskId, workerId, reason }   // no nextAction: as in qa_approve's "Session hand-off"
}
```

**Notes:**
- **Reviewed-candidate binding — identical to `qa_approve`'s.** Pass the `candidateId` you reviewed; a mismatch against the task's current candidate is refused with `-32002` / `CANDIDATE_MISMATCH` before any write (no `Review`, no status flip, no history entry), carrying `context.expectedCandidateId` + `context.currentCandidateId`. A bound rejection persists a `Review` with `decision: "reject"` and `summary` = the rejection `reason`, written before the status flip. A task with no candidate recorded behaves exactly as before — no `Review` and no `warnings` key — even when a `candidateId` is supplied. An omitted (or `null`) `candidateId` on a task that has one still lands, bound to the current candidate, and `warnings` is exactly one line: `NO-REVIEWED-CANDIDATE: task <id> has current candidate <cand> but qa_reject named none — pass candidateId so the decision is bound to the bytes you actually read`. A malformed `candidateId` is refused `INVALID_INPUT` on every path, as in `qa_approve`.
- **Strict review binding (CQ-V06).** On a `verified-local` task a rejection is bound like `qa_approve`'s (QA's own execution identity, then an explicitly named current candidate: `REVIEWED_CANDIDATE_REQUIRED` / `CANDIDATE_MISMATCH`), before any write, but with no plan-revision check: a rejection never delivers, so a candidate produced under a stale revision can still be rejected. A reject is not a new progression, so the readiness backstop does not refuse it.
- Increments `reopenCount` and `metrics.rejectCount`; sets `reopenReason`.
- Appends a `RejectionHistoryEntry` to `rejectionHistory[]` (newest-first, capped at 20).
- Populates `failedDodItems[]` (append-only, capped at last 100) — every supplied DoD item is recorded with `rejectedAt` + `rejectedBy`.
- **Auto-flip to `PLANNING`** when either:
  - `reopenCount ≥ maxReopens` (`MAX_REOPENS_DEFAULT`, 3, the same for every task: there is no per-task override) when the task has had no cap re-plan yet (`task.capReplanAt` unset). This is the task's one architect re-plan. The rejection records it by stamping `capReplanAt` (ISO time) in the same write, and nothing clears it, not even a reopen. `reopenCount` also counts non-QA reopens (`set_task_status` or a board move from REVIEW/DONE/ARCHIVED back to active work), so a task a human reopened onto or past the cap still gets this re-plan before any park. A task without `capReplanAt` (written before the field existed) reads as "no cap re-plan yet", OR
  - the **same DoD item has failed ≥2 times** in `failedDodItems[]`. This flip does not stamp `capReplanAt`.
- **Hard-cap park:** a rejection that takes `reopenCount` past the cap (`≥ maxReopens + 1`) on a task whose cap re-plan is recorded (`capReplanAt` set) keeps the task in `REVIEW`, unassigned, with `needsHumanReview: true` and `parkedForHuman: true` in the reply. It is out of the QA claim pool (`claim_next_task`, `wait_for_task`) until a human clears it (a workerId-less `qa_approve`, `release_task` or `set_task_status`, or a board move). While parked, `qa_approve`, `qa_reject`, `release_task` and `set_task_status` refuse any supplied `workerId` `NOT_ALLOWED`, and `get_context` offers no `moe.qa_approve` `nextAction`.
- On auto-flip, posts a heads-up to `#architects`; on every rejection, cross-posts `❌ QA rejected ...` to `#governors`.
- **Launch escalation:** resets `task.model` and `task.codexModel` to each provider's first model allowed for the raised tier (a failed cheap-model attempt is retried on the strongest model), bumps `task.tier` one step (`light` → `standard` → `heavy`, capped) and `task.effort` one allowed level (`high` → `xhigh` → `max`) for the next attempt, whether it returns to WORKING or PLANNING; an unset tier starts from the plan-size floor and an unset effort from the tier default. A hard-cap park keeps its routing.
- **Closes the QA seat's attempt:** the flip clears `assignedWorkerId` (the hard-cap park writes `null` explicitly), and that write closes the task's `running`/`reconciling` attempts (see **Close on hand-back** under Ownership & Ordering). A daemon restart after the rejection therefore has nothing of the QA seat's to park, and an explicit `moe.claim_next_task` of the returned row succeeds with the next generation.
- **Session hand-off — identical to `qa_approve`'s.** No `nextAction`; `sessionHandoff` `END_SESSION` is addressed, and omitted, by the same rule, the hard-cap park included.

**Errors:**
- `taskId is required`
- `reason is required - explain which DoD items failed and why`
- a non-string `reason`, a non-array `issues`, an `issues` entry that is not an object or whose `description` is not a string, or a non-string `failedDodItems` entry → `-32602` / `INVALID_INPUT`, before any write
- `Task not found: <taskId>`
- `Task must be in REVIEW status to reject`
- a task parked by the hard cap (`needsHumanReview`) with a supplied `workerId` → `-32003` / `NOT_ALLOWED` (`… is parked for human review …`), before any write, history entry, worker touch or chat line. The flag is read before this call's own write, so the rejection that first reaches the cap still parks.
- `candidateId` is not the task's current candidate → `-32002` / `CANDIDATE_MISMATCH`, with `context.expectedCandidateId` + `context.currentCandidateId`
- the identity refusals `qa_approve` lists (`INVALID_INPUT` and `ATTEMPT_SUPERSEDED` on every profile; under `verified-local` also `STEP_ENTRY_IDENTITY_REQUIRED`, `ATTEMPT_NOT_RUNNING`, `PLAN_REVISION_NOT_APPROVED`, `CONTEXT_RECEIPT_STALE` and `REVIEWED_CANDIDATE_REQUIRED`), never `CANDIDATE_REVISION_STALE`

---

## Team Management Tools

Teams allow multiple agents to work in parallel within an epic. Teams can be role-based or project-wide (role omitted), and team members bypass the per-epic per-status constraint.

### moe.create_team

Create a team or return an existing team with the same name and role (idempotent; the name is trimmed first). If `role` is omitted, the team is project-wide, and only a role-less team of that name is returned: a role-less create never adopts a role-bound team that shares its name.

**Parameters:**
```typescript
{
  name: string,          // Required: team display name (e.g. "Coders")
  role?: 'architect' | 'worker' | 'qa' | 'governor', // Optional: team role (omit for project team)
  maxSize?: number       // Maximum members (default 10)
}
```

**Returns:**
```typescript
{
  team: Team,            // The created or existing team
  created: boolean       // true if newly created, false if already existed
}
```

**Governor teams:** `role: 'governor'` creates a governor team. Its members act as governors, because a seat's team role wins over its id prefix (`util/workerRole.ts`), so `moe.claim_next_task` answers them `hasNext: false` with a `moe.enter_governance` nextAction instead of a claim.

---

### moe.join_team

Add a worker to a team. Auto-registers the worker if it doesn't exist, and a successful join revives a `DEAD` record to `IDLE` (current task and chat cursors kept; the type follows a supplied `workerType`): the wrappers re-join at every pre-flight, before any chat read, so an idle seat whose record was pruned or deregistered (hot reload) can answer chat under its own id. A refused join leaves a `DEAD` record `DEAD`; heartbeats never revive one.

**A `DEAD` member holds no seat.** When a join finds the team at `maxSize`, every `DEAD` member is first evicted to the team's `formerMemberIds` tombstone, the way the stale prune would later: its record keeps `DEAD` and its `lastActivityAt`, and its `teamId` is cleared. The join is refused only when the live, non-`DEAD` members already fill `maxSize`, and a refused join changes nothing. A `DEAD` member re-joining under its own id (the `wrapper_restart` path) keeps its seat. A team below `maxSize` never evicts.

**Reported worker type (optional):** a successful join records `workerType` on a new or an existing record, with the same normalization as `moe.claim_next_task`: exactly `CLAUDE`, `CODEX`, `GEMINI`, `GROK` or `COPILOT` (case-sensitive) is kept, any other supplied value is recorded as `CLAUDE` and never refused, and omitted means a new record is `CLAUDE` while an existing record keeps its type. It changes no current task, status, membership or `lastActivityAt`. The team is checked first, so an unknown team is refused before any write. A full team, like an unknown team, is refused before any write: a refused join auto-registers no record (no `WORKER_CREATED`), and an existing record keeps its type. A failed type write is logged and does not fail the join. Informational only: it is unauthenticated and nothing is gated on it.

**Parameters:**
```typescript
{
  teamId: string,        // Required: the team ID to join
  workerId: string,      // Required: the worker ID
  workerType?: string    // The seat's CLI: CLAUDE | CODEX | GEMINI | GROK | COPILOT (anything else is recorded as CLAUDE)
}
```

**Returns:**
```typescript
{ team: Team }           // Updated team with new member
```

**Errors.** Every refusal writes nothing. JSON-RPC code, then `MoeError.codeName`:
- `-32602 MISSING_REQUIRED`: `teamId` or `workerId` is missing
- `-32001 NOT_FOUND`: `Team not found: <teamId>`
- `-32002 TEAM_FULL`: `Team <name> is full (max N members)`, when the live (non-`DEAD`) members already fill `maxSize`; a current member's re-join is never refused, and a refused seat can retry once a seat frees

---

### moe.leave_team

Remove a worker from a team.

**Parameters:**
```typescript
{
  teamId: string,        // Required: the team ID to leave
  workerId: string       // Required: the worker ID
}
```

**Returns:**
```typescript
{ team: Team }           // Updated team without the member
```

---

### moe.list_teams

List all teams, optionally filtered by role.

**Parameters:**
```typescript
{
  role?: string          // Optional: filter by role (architect, worker, qa)
}
```

**Returns:**
```typescript
{
  teams: Array<Team & {
    members: Array<{ id: string, type: string, status: string }>
  }>
}
```

---

### moe.get_pending_questions

Return tasks with unanswered human task comments, using bounded defaults so a large backlog cannot flood the agent context.

**Parameters:**
```typescript
{
  epicId?: string,             // Optional epic filter
  includeArchived?: boolean,   // default: false — ARCHIVED tasks are left out unless true
  limit?: number,              // Task entries to return (default: 10, max: 50)
  maxQuestionsPerTask?: number,// Human comments per task (default: 3, max: 20)
  maxContentChars?: number     // Max chars/question (default: 1000, max: 10000; 0 = full)
}
```

**Returns:**
```typescript
{
  count: number,        // returned task entries
  totalMatches: number, // matching task entries before limit
  tasks: Array<{
    taskId, title, status, epicId, assignedWorkerId,
    questions: Array<{
      commentId, content, timestamp,
      contentTruncated?: boolean,
      contentOriginalLength?: number
    }>,
    totalQuestions: number,
    omittedQuestions: number
  }>,
  pagination: { limit, returned, total, hasMore },
  truncatedQuestions: number,
  hint?: string
}
```

**Notes:**
- Only human comments after the last non-human response are treated as pending.
- Long question content is truncated by default; pass `maxContentChars: 0` only when exact full text is needed.
- `ARCHIVED` tasks are left out by default, because archiving does not clear `hasPendingQuestion`; pass `includeArchived: true` to include them.

---

### moe.add_comment

Add a comment to a task (for questions or responses). This is how agents answer pending human questions surfaced by `moe.get_pending_questions`.

**Parameters:**
```typescript
{
  taskId: string,    // Required: the task ID to comment on
  content: string,   // Required: comment text (trimmed; non-empty, max 10000 chars)
  workerId?: string  // Comment author (defaults to "agent")
}
```

**Returns:**
```typescript
{
  success: true, taskId, commentId, totalComments,
  routing?: { messageId, channel, routingTargets,    // the comment's @mentions were relayed to chat
              routingPaused, hint? },               // as in moe.chat_send: the relay channel's loop guard swallowed it
  routingError?: string                               // they were not; the comment is stored regardless
}
```

**Notes:**
- A comment whose @mentions would route (the same parse as `moe.chat_send`: quoted, code-span and mid-sentence group mentions do not) is relayed as ONE chat message, `💬 <author> on <taskId> (<commentId>):` followed by the comment, so the named seats' `moe.chat_wait` wakes. It goes to the task's channel (a channel named by the task id) when one exists, else `#general`, sent as the author: the loop guard counts it as one agent hop, and when that channel is paused the relay is stored but wakes nobody (`routing.routingPaused: true`, with `routing.hint`; see **Loop guard** under `moe.chat_send`). Only a registered worker's comment is relayed; any other author gets `routingError`. A comment too long for one chat message is relayed as its explicit `@<workerId>` list instead. A relay failure never fails the comment, and a comment that addresses nobody posts nothing.
- The stored comment is `{ id, author, content, timestamp }`; `content` is trimmed before storage and validation.
- Posting a comment clears `hasPendingQuestion` on the task — it counts as answering the outstanding human question (and stops `moe.wait_for_task` waking for it).
- The task's comment list is bounded: only the most recent `MAX_COMMENTS_PER_TASK` comments are kept (default 200, override via `MOE_MAX_COMMENTS_PER_TASK`); older comments are dropped.
- The update is broadcast as a `TASK_COMMENT_ADDED` event.

**Errors:**
- `[MISSING_REQUIRED] Missing required field: taskId`
- `[MISSING_REQUIRED] Missing required field: content` — `content` absent or empty after trimming
- `[INVALID_INPUT] Invalid content: must be a string` / `[INVALID_INPUT] Invalid content: must be 10000 characters or fewer`
- `[TASK_NOT_FOUND] Task not found: <taskId>` — unknown `taskId`

---

## Chat Tools

Real-time multi-agent chat communication. Ported from [agentchattr](https://github.com/bcurts/agentchattr).

### moe.chat_send

Send a chat message to a channel. Parses @mentions and returns routing info.

**Parameters:**
```typescript
{
  channel: string,      // Required: channel ID
  content: string,      // Required: message text (max 10KB)
  workerId?: string,    // Sender worker ID (defaults to "human")
  replyTo?: string      // Message ID for threading
}
```

**Returns:**
```typescript
{
  success: true, messageId, channel, timestamp,
  routingTargets: string[],
  routingPaused: boolean,  // the channel's loop guard stored this message without routing it
  hint?: string            // only when routingPaused: why nobody woke, when routing resumes, what reaches the seat now
}
```

**Notes:**
- @mentions are parsed from content (e.g., `@worker-abc123`)
- `routingTargets` lists the worker IDs the message is routed to, after group
  expansion (`@all`, `@architects`, `@workers`, `@qa`, `@governors`). An agent's
  message routes only to the seats it mentions other than itself, and to nobody
  while the loop guard has the channel paused. A human message with no mention
  routes to every online seat (not `IDLE` or `DEAD`).
- **Loop guard.** Each agent message that routes to another seat is one hop on
  its channel, and only the hops of the last `chatAgentHopWindowMs` (default
  120000 = 2 min) count, so steady coordination never trips it. A hop that would
  make more than `chatMaxAgentHops` (default 4) inside that window is refused and
  pauses the channel: agent messages there are still stored but route to nobody,
  and `chat_send` answers `routingPaused: true` with a `hint` that says when
  routing resumes. The pause lifts by itself once the oldest hop in the window
  ages out of it. Refused posts are not hops, so retrying never extends a pause.
  A human message (`@continue` included) resets the channel at once; the daemon's
  own `system` lines neither count nor reset. To reach a seat while its channel is
  paused, `moe.add_comment` on its task: the comment's @mention is relayed to the
  task's channel, else `#general`, and wakes it unless that channel is paused too.
- `replyTo` must name a message of the same channel, whatever its age: the check
  reads the newest 1 MiB of the channel's log first, then scans the whole file.
  An id the channel does not hold is refused `INVALID_INPUT` (`field: replyTo`).

---

### moe.chat_read

Read chat messages with cursor-based pagination. Auto-tracks read position per worker.

**Parameters:**
```typescript
{
  channel?: string,     // Channel ID (omit to read from all channels)
  workerId?: string,    // Worker ID for auto-cursor tracking
  sinceId?: string,     // Return messages after this message ID; a peek that moves no cursor
  limit?: number,       // Max messages (default 10, max 200)
  maxContentChars?: number, // Max chars/message in response (default 1000, 0 = full)
  includeSystem?: boolean   // Also return the system feed (default false)
}
```

**Returns:**
```typescript
{
  messages: Array<ChatMessage & { contentTruncated?: boolean, contentOriginalLength?: number }>,
  cursor: string | null,
  truncated: number,
  hasMore?: true,       // messages exist that this response left out; omitted once caught up
  nextSinceId?: string  // channel reads with hasMore: the last returned id, to pass as sinceId
}
```

**Notes:**
- If `workerId` provided without `sinceId`, uses the worker's saved cursor for incremental reads
- After a cursor-mode read (`workerId`, no `sinceId`), the worker's cursor advances only for the messages returned in the response
- A channel read from a position (`sinceId`, or the worker's stored cursor) returns the oldest messages after it, with no gap: the 40,000-char response cap cuts such a page from its newest end. When more messages follow the page (it reached `limit`, or the cap cut it), the response carries `hasMore: true` and `nextSinceId`: pass it as `sinceId` to read on, or repeat the cursor read, whose cursor stops at the same id. Both are omitted once the caller is caught up. A read with no position (or an id not in the newest 1 MiB it reads) returns the newest window, which the cap trims from its oldest end, and carries no `hasMore`. An all-channel read sets `hasMore: true` without `nextSinceId` when it left out messages it fetched or a channel holds more after its page; read the channels by name to page through them
- A read with an explicit `sinceId` is a peek: it moves no stored cursor and clears no unread count, so it can neither rewind the cursor `chat_wait` drains from nor skip unread messages. In all-channel mode the id applies only to the channel that holds it; the other channels read from the caller's stored cursor (their newest window without a `workerId`). An empty `sinceId` is ignored (cursor mode)
- When no `channel` specified, reads up to `limit` messages per channel, merges them by timestamp, and returns the newest global `limit` messages
- In all-channel mode, per-channel cursors and unread counts advance/clear only when doing so cannot skip fetched-but-omitted messages; any channel with omitted fetched messages stays unchanged so those messages remain readable on a later call
- Long message content is truncated by default; pass `maxContentChars: 0` only when exact full text is needed
- **Skips the system feed** unless `includeSystem: true`: daemon posts (`sender: "system"`) that @mention nobody, in `#general` (task moved, claimed, step completed, landing reports) plus routine presence lines in any channel: `<id> left (<reason>)`, and a `🔌 <id> deregistered (<reason>); (no tasks held)` banner that released no tasks and dropped no resource claims, and the `🔌 <id> reloading (wrapper_restart); holding N task(s) for its relaunch until <holdUntil>: <taskId>(<status>), …` banner of a hot reload, which holds its tasks instead of releasing them. One line from a seat is feed too, in `#general` only: the launcher's `<role> session ended: task=<id> (CLI exit=0) commit=<sha|none> kind=<kind> paths=N inferred=N unattributed=0`, posted under the seat's own id after every clean session, with or without the no-op suffix ` outcome=nothing code=MOE_COMMIT_NOTHING_TO_COMMIT`. A non-zero exit, any other `outcome=… code=…`, a `held=…` suffix, or unattributed paths change that text, and such a line routes as before. Feed lines are routed to nobody: no unread count, no `chat_wait` wake. The same facts reach agents through their tools; the IDE board reads the channel unfiltered. A system line that @mentions someone is always returned, and so is every other line in role and custom channels, including a deregistration banner that released tasks or dropped resource claims. Hidden lines do not count toward `limit`, and the cursor stays on the last message returned.
- Feed lines also page nobody: they never raise an unread count, so a worker's unread total counts people, agents and mentions only

---

### moe.chat_channels

List all chat channels in the project.

**Parameters:**
```typescript
{}  // No required parameters
```

**Returns:**
```typescript
{ channels: ChatChannel[] }
```

---

### moe.chat_join

Join a chat channel. Posts a system message and returns online workers.

**Parameters:**
```typescript
{
  channel: string,      // Required: channel ID
  workerId: string      // Required: your worker ID
}
```

**Returns:**
```typescript
{ channel, channelName, onlineWorkers: Array<{ id, status }> }
```

**Notes:**
- Posts a system message: `{workerId} joined #{channelName}`
- Online workers are those `moe.list_workers` reports `isAlive`: not `DEAD` and active within the last 120 seconds, whatever their status, so an `IDLE` seat between tasks is listed

---

### moe.chat_wait

Long-poll for chat messages mentioning this worker or from humans. **Burst-aware**: any unread backlog is returned immediately instead of blocking, and a wake returns everything waiting across the watched channels in one response — not just the message that triggered it.

**Parameters:**
```typescript
{
  workerId: string,     // Required: your worker ID
  channels?: string[],  // Optional: ambient channel filter; routed mentions arrive from anywhere
  sinceId?: string,     // Optional: explicit catch-up cursor, overrides stored per-channel cursors
  timeoutMs?: number,   // Max wait (default 300000, max 600000)
  maxContentChars?: number, // Max chars/message in response (default 1000, 0 = full)
  acceptsAccountSwitch?: boolean // Set only by the moe-account-switch session mod; never by an agent
}
```

**Returns:**
```typescript
{ hasMessage: true, messages: [ChatMessage], truncated: number, hasMore?: true }  // on match
{ hasMessage: false, timedOut: true }           // on timeout
{ hasMessage: false, cancelled: true }          // if cancelled
{ hasMessage: false, accountSwitch }            // the seat's Claude account must switch (acceptsAccountSwitch only)
```

**Notes:**
- Follows the same long-poll pattern as `moe.wait_for_task`
- **Backfill on entry**: the caller's per-channel cursors are drained before blocking, so a message that landed between the last `chat_read` and this call comes back immediately. The subscription is installed *before* the drain, so nothing arriving mid-drain is lost.
- **Full burst on wake**: waking re-drains every watched channel and returns the whole burst (up to 100 messages) in one response, ordered oldest-first: the watched channels' traffic plus the lines routed to the worker from any other channel. `hasMore: true` means the burst was capped and another call has more waiting.
- When `channels` is explicitly provided, wakes on **any** non-self message in those channels **or a mention routed to the worker in any channel** (including direct and role-group mentions in task channels). Entry and wake drains scan routed unread channels as well as the watched channels, but from a channel outside the filter they deliver only lines routed to the worker, under the same rule as a wake, and skip the rest. Unrelated outside traffic and self-posts do not wake a filtered waiter; routing/loop-guard decisions remain authoritative.
- When `channels` is omitted (broad scope), only wakes for messages where `workerId` is in `mentions` or `sender` is `"human"`. The *drain* applies the same rule: it delivers only routed lines and human lines. A stored line counts as routed when the router's mention parse (code spans stripped, group tokens resolved against the current teams) names the worker, or when it names no seat and was sent by `"system"` or `"human"`.
- `sinceId` is an explicit catch-up override: it replaces the stored cursor for every scanned channel and, with no `channels` filter, widens the scan to every channel (a reconnect has usually already cleared the unread bookkeeping the broad-scope scan relies on). The widened scan also delivers only routed and human lines. A `sinceId` that is unknown in a given channel degrades to that channel's most recent window — useful as a resync, but it can rewind that channel's cursor and re-deliver messages.
- **Cursors advance only over messages the drain actually read.** A capped burst stops the cursor at the last message returned; a channel the drain never scanned moves no cursor at all; and a message delivered straight off the event bus (the wake trigger, or anything that arrived mid-drain) never moves its channel's cursor, because it says nothing about the messages between it and where the scan stopped — a channel with more than 50 waiting would otherwise be skipped. Such a message is simply re-delivered on the next call. Cursors also advance past the skipped lines the drain read, so a skipped line is never delivered later, but never past a deliverable line a cap left behind. A channel outside the filter (any channel, with no filter) reads past up to `MAX_SKIP_PAGES` (10) full pages of skipped lines, so a routed line further down is reached in the same call. Unread counts are cleared only for channels that were fully drained, i.e. read to their end, even when nothing in them was delivered. A failed cursor write is logged and the messages are still returned (a duplicate delivery beats a lost one).
- Cancels any previous wait for the same worker
- Aborts with `{ hasMessage: false, cancelled: true, error }` if a subscribed channel is deleted while waiting
- The system feed (see `moe.chat_read`) never wakes a waiter and is never returned in a burst
- **Account switch** (see **Claude Account Rotation**): with `acceptsAccountSwitch: true`, a seat holding no task whose Claude account must switch gets `{ hasMessage: false, accountSwitch }` (the shape of `moe.complete_step`'s) in place of a wait. It comes at once, or, while parked, on the first usage report that makes the switch due. Nothing is drained and no cursor moves, so every message stays unread for the next session. The `instruction` reads "ACCOUNT-SWITCH: …. End your turn now and do not call chat_wait again: …". Without the flag, and for a seat holding a task, the wait is unchanged.

---

### moe.chat_who

List online workers, optionally filtered by channel participation.

**Parameters:**
```typescript
{
  channel?: string      // Optional: channel ID to filter by participation
}
```

**Returns:**
```typescript
{ online: Array<{ workerId, type, status, lastActivity, currentTaskId, source }> }
```

**Notes:**
- `type` is the record's `WorkerType` (`CLAUDE` | `CODEX` | `GEMINI` | `GROK` | `COPILOT`), present on every entry whatever its `source`; it is an additive change, and presence, filtering and ordering are unchanged
- Online = not `DEAD` and active within the last 120 seconds, the same rule as `moe.chat_join` and `moe.list_workers`' `isAlive`; an `IDLE` seat counts
- With `channel`: includes workers with a chat cursor for the channel **and** workers currently blocked in `moe.chat_wait` watching it; `source` is `cursor`, `waiting`, or `both`. A parked waiter counts even past the 120-second window, because a parked wait does not refresh activity, but never a `DEAD` record
- Without `channel`: returns all online workers

---

### moe.chat_create_channel

Create a custom chat channel for ad-hoc agent coordination.

**Parameters:**
```typescript
{
  name: string          // Required: channel name
}
```

**Returns:**
```typescript
{ success: true, channel }            // created
{ success: false, error }             // e.g. name conflict
```

---

### moe.chat_pin

Pin a chat message to a channel. Pinned messages serve as todos or important references.

**Parameters:**
```typescript
{
  channel: string,      // Required: channel id, or name in either "general" or "#general" form
  messageId: string,    // Required: message ID to pin
  workerId: string      // Required: a registered worker or "human"; "system" is refused NOT_ALLOWED and an unregistered id INVALID_INPUT
}
```

**Returns:**
```typescript
{ success: true, pin }
```

`messageId` must name a message of that channel, whatever its age: like `moe.chat_send`'s `replyTo` check, the lookup reads the newest 1 MiB of the channel's log first, then scans the whole file. An id the channel does not hold is refused `NOT_FOUND` (`context: { entity: 'Message', id }`); the board's `PIN_MESSAGE` frame gets the same refusal.

PIN_CREATED records the caller as the activity event's `workerId`, so `moe.get_activity_log { workerId }` finds it. The payload is unchanged (`pinnedBy` is kept).

---

### moe.chat_unpin

Remove a pinned message from a channel.

**Parameters:**
```typescript
{
  channel: string,      // Required: channel id, or name in either "general" or "#general" form
  messageId: string,    // Required: message ID to unpin
  workerId?: string     // Optional: worker removing the pin, a registered worker or "human" (omitted: "human"); same refusals as chat_pin
}
```

**Returns:**
```typescript
{ success: true }
```

PIN_REMOVED records the caller as the activity event's `workerId`, so `moe.get_activity_log { workerId }` finds it. The payload is unchanged (`{ channelId, messageId }`). A refused call writes no pins file, emits no `PINS_UPDATED` and appends no PIN_REMOVED.

---

### moe.chat_decision

Propose a decision for human approval. Optionally post it to a chat channel as `[Decision Proposed] <content>`, sent under the proposer's id.

**Parameters:**
```typescript
{
  content: string,      // Required: what is being proposed
  channel?: string,     // Optional: channel id, or name in either "general" or "#general" form
  workerId?: string     // Optional: proposing worker, a registered worker or "human" (omitted: recorded as "unknown")
}
```

**Returns:**
```typescript
{ success: true, decision }
```

**Errors.** Every refusal writes nothing: no decision file, no chat message. JSON-RPC code, then `MoeError.codeName`:
- `-32003 NOT_ALLOWED`: `workerId` is `"system"`, which is reserved for daemon-internal messages (the `moe.chat_send` rule)
- `-32602 INVALID_INPUT`: `workerId` is not a registered worker or `"human"`, or `channel` is not a string
- `-32001 NOT_FOUND`: `channel` matches no channel, or a name that more than one channel shares
- `-32000`: the posted line would exceed the 10KB chat message limit (`Message content exceeds 10KB limit`, as `moe.chat_send` refuses it)

---

### moe.chat_resync

Clear chat cursors and return a bounded, token-budgeted message window — for agents resuming after context loss.

**Parameters:**
```typescript
{
  workerId: string,     // Required: worker whose cursors to reset
  channel?: string,     // Optional: specific channel (omit for all)
  limit?: number,       // Max messages per channel (default 20, max 200)
  maxContentChars?: number // Max chars/message in response (default 1000, 0 = full)
}
```

**Returns:**
```typescript
{ success: true, messagesCount, messages, cursorsReset: true, truncated, hint? }
```

**Notes:**
- Skips the system feed, like `moe.chat_read` without `includeSystem`

### moe.chat_search

Find messages in one channel by text. A lookup, not a catch-up: it is read-only, moves no cursor and clears no unread count.

**Parameters:**
```typescript
{
  channel: string,          // Required: channel id, or name as "general" or "#general"
  query: string,            // Required: 2 to 200 characters, case ignored; matched against each message's id, sender and content
  limit?: number,           // Newest matches to return (default 10, max 50)
  maxContentChars?: number, // Max chars/message in response (default 1000, 0 = full)
  includeSystem?: boolean,  // Also search the system feed (default false)
  workerId?: string         // Accepted (the proxy injects it); nothing is read or written for it
}
```

**Returns:**
```typescript
{
  channel,                  // the resolved channel id
  query,
  totalMatches: number,     // all matches in the searched part (counted up to 1000)
  messages,                 // the newest `limit` matches, oldest first
  truncated: number,        // messages whose content was cut to maxContentChars
  searched: { bytes: number, wholeChannel: boolean },
  hint?: string,            // present when a message was cut
  note?: string             // present when nothing matched and older messages were not searched
}
```

**Notes:**
- It reads the newest 8 MiB of the channel's log; `moe.chat_read` and `moe.chat_wait` page through the newest 1 MiB only. `searched.wholeChannel` is false when the channel is larger than that
- Use it for one earlier line: whether a hold is still open, what a message id said, who mentioned a task. Seats used to read the raw `.moe/messages` file for this
- Skips the system feed, like `moe.chat_read` without `includeSystem`
- The reply is bounded like `moe.chat_resync`: when the matches do not fit, the newest are kept

## Cross-Session Memory

Moe has **no native memory tools**. Cross-session knowledge (conventions, gotchas, patterns, decisions, end-of-session handoffs) is provided by the **Serena MCP server**, which the agent launchers inject alongside the `moe` proxy. Use Serena's `list_memories` / `read_memory` / `write_memory` / `edit_memory` / `delete_memory`, backed by a flat per-name markdown store at `.serena/memories/*.md`. See [MEMORY.md](MEMORY.md) for the naming convention and pull-on-start / write-before-finish workflow.

## Governance Control-Plane Tools

### moe.get_handoff_history

Return prior handoff notes + `priorAttempt` for a task. Workers picking up a released task should call this **before** `moe.get_context` so they don't redo finished work — `moe.claim_next_task` advertises this tool in `nextAction` when `priorHandoffs` is non-empty.

**Parameters:**
```typescript
{ taskId: string }
```

**Returns:**
```typescript
{
  taskId: string,
  priorHandoffs: HandoffNote[],    // newest-first
  priorAttempt: PriorAttempt | null
}
```

`priorAttempt.implementationPlan` is served as `moe.get_context` serves a plan: an amended step's `description` is the text that was in force when the plan was replaced, and `originalDescription` holds the text as first planned.

---

### moe.list_metrics

Return per-task `TaskMetrics` plus an aggregate over the full filtered set. Aggregate is defined (zeroed) even when no tasks match the filter.

**Parameters:**
```typescript
{
  epicId?: string,        // restrict to a single epic
  sinceIso?: string,      // ISO 8601 cutoff; tasks last touched at/after this time
  limit?: number          // cap on per-task entries (default 100, max 1000); aggregate is always over the full filtered set
}
```

**Returns:**
```typescript
{
  aggregate: {
    taskCount, doneCount, avgWallClockMs,
    firstPassApprovalPct,           // 0..100; first-pass = delivered (see Notes) with rejectCount===0
    avgReopenCount,
    totalRejectCount, totalExecutedStepCount
  },
  tasks: Array<{ taskId, epicId, status, title, metrics: TaskMetrics }>,
  totalMatched: number              // size of filtered set before `limit` is applied
}
```

**Notes:**
- `aggregate.firstPassApprovalPct` is an integer **percentage on the 0..100 scale**, not a 0..1 ratio — a first-pass rate of one task in two is emitted as `50`. Clients must render it as-is and must never multiply it by 100 (both IDE plugins once did, showing `5000%`). The same 0..100 unit applies to the `firstPassApprovalPct` in the plugin `GET_METRICS` response.
- Per-task entries are sorted newest-first by `metrics.doneAt → metrics.firstClaimAt → updatedAt → createdAt`.
- **Delivered** is the completed set: a `DONE` row, or an `ARCHIVED` row that reached DONE (it keeps the `metrics.doneAt` that `moe.qa_approve` stamped; a reopen strips it). `doneCount`, `firstPassApprovalPct` and `avgWallClockMs` count only delivered rows, and so do `GET_METRICS`' `totalCompleted`, per-epic `completed` and `avgWallClockMs`. A shelved `ARCHIVED` row that never reached DONE, and every in-flight row, count only in `taskCount`, `avgReopenCount` and the totals.
- `sinceIso` uses the most recent lifecycle timestamp available on each task, so in-flight tasks aren't excluded just because they haven't reached DONE.

---

### moe.request_replan

Worker (or governor) hands the task back to the architect for a fresh plan. Snapshots the current `implementationPlan` + `stepsCompleted` into `task.priorAttempt`, clears the plan, flips the task to `PLANNING`, and cross-posts a `🔁 Replan requested` line to `#architects`. Use when the discovered problem is the plan itself, not a transient blocker (which goes through `moe.report_blocked`).

**Parameters:**
```typescript
{
  taskId: string,
  reason: string,        // max 2000 chars; why the existing plan is unworkable
  stepId?: string,       // optional: step where the plan broke down (annotates chat post)
  workerId?: string
}
```

**Preconditions:**
- Task must be in `WORKING`.
- Caller must own the task (`assertWorkerOwns`).

**Returns:**
```typescript
{
  success: true,
  taskId,
  status: "PLANNING",
  priorAttempt: PriorAttempt,     // served as moe.get_handoff_history serves it
  message,
  sessionHandoff?: { action: "END_SESSION", taskId, workerId, reason }
}
```

The seat is freed, so the reply carries no `nextAction` (no `moe.wait_for_task` or `moe.claim_next_task` hint: a second claim inside the session would fail `ATTEMPT_SUPERSEDED`), the same rule as a seat-freeing `moe.report_blocked`. `sessionHandoff` is addressed to the prior assignee, or to a non-governor caller when the row had no assignee; it is omitted for a governor (team role or id prefix) and when that seat's worker record already names another `currentTaskId`.

**Side effects:**
- Sets `task.reopenReason = reason` and `task.priorAttempt = { attemptedAt, reason, implementationPlan, stepsCompleted }`.
- Resets `implementationPlan = []` and `stepsCompleted = []`.
- Marks the assigned worker `IDLE` with `currentTaskId = null` (left untouched when its `currentTaskId` names a different task).
- Activity event: `TASK_REOPENED`.

---

### moe.submit_plan_critique

Governor-only (team role, else the `governor-` worker-id prefix — see `moe.amend_plan_step`; anything else is `NOT_ALLOWED`). Record a structured critique of a submitted plan. `verdict='block'` flips the task back to `PLANNING` with concerns posted to `#architects`; `verdict='pass'` is informational. **Does not auto-approve** — humans still own approval.

**Parameters:**
```typescript
{
  taskId: string,
  verdict: 'pass' | 'block',
  concerns?: string[],   // max 20 entries, ≤1000 chars each; required when verdict='block'
  category?: 'size' | 'correctness' | 'rails' | 'dependency',  // what kind of block this is — expected on block verdicts
  workerId?: string
}
```

**Returns:**
```typescript
{
  success: true, taskId, status,
  verdict: 'pass' | 'block',
  category?: string,     // echoed when supplied
  warning?: string,      // a block verdict without a category draws this (recorded as 'uncategorized')
  concerns: string[],
  planCritiqueResult: { verdict, concerns?, category?, reviewedBy, reviewedAt }
}
```

**Notes:**
- `block` only flips the task back to `PLANNING` when its current status is `AWAITING_APPROVAL` or `WORKING`. If a human has already advanced the task past those, the critique becomes purely advisory.
- `category` makes block verdicts countable (open-ended "add more evidence rows" critiques were unmeasurable). A `block` without a `category` is accepted but draws a warning and is counted as `uncategorized` — WARN-when-missing rather than hard-required, for rollout compatibility with older governors. `pass` verdicts don't need one.
- On `block`, posts `🚫 plan blocked on <id>` to `#architects` (with bulleted concerns) and a one-line summary to `#governors`. On `pass`, posts `✅ critique passed: <id>` to `#governors`.
- Clears `task.pendingPlanCritique` once a critique lands (idempotent).

---

## Shared Resources

Daemon-owned admission control for exclusive-use infrastructure (a benchmark box, a staging DB, a GPU) — replaces per-project marker files + pid probes. Leases are keyed by **task id**, not worker id, so they survive CLI respawns and the daemon-restart worker purge (the underlying work — a detached multi-hour run — survives them too). The one opt-out: on a resource declared `releaseOnDeregister: true`, `moe.deregister_worker` drops the leases and queue entries of the tasks it releases (see that tool). Runtime state is persisted at `.moe/resources/<id>.json` (daemon sole-writer, like all of `.moe/`).

Resource ids must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` (1–64 chars). Acquiring an **undeclared** id auto-creates the resource with the defaults — capacity `1`, `maxLeaseMs` `86400000` (24h; generous because real leases cover multi-hour benchmark runs). Declare overrides in `.moe/project.json` `settings.resources` (see docs/CONFIGURATION.md). The queue is ordered by task priority (`CRITICAL` > `HIGH` > `MEDIUM` > `LOW`; missing task → `MEDIUM`), then FIFO.

The grant path is the point: when capacity frees (release, lease expiry, or reaping), the daemon promotes the best queue entry to a lease — and if that task is `BLOCKED` on the resource (`blockedResourceId` set via `moe.report_blocked`), flips it back to its `blockedFromStatus`, which wakes the fleet (a `🟢` grant line is also posted to the task channel and `#general`). The blocked-timeout sweep also runs a **reap pass** under the same mutex: leases past `expiresAt` are force-released (with a `⏱️` escalation to `#general` + `#governors` — the analogue of the heartbeat sidecar's max-duration cap, bounding a crashed holder), leases/queue entries whose task is gone or left the active statuses (`PLANNING`/`WORKING`/`REVIEW`/`BLOCKED`) are dropped, and freed capacity is granted onward. That sweep deliberately does **not** park a resource-waiting `BLOCKED` task to BACKLOG — it is waiting legitimately, and its bound is the lease reaper, not the blocked timeout.

### moe.acquire_resource

Acquire (or queue for) a lease on a shared resource. Granted immediately if capacity is free; otherwise you are queued FIFO-by-priority.

**Parameters:**
```typescript
{
  resourceId: string,   // 1-64 chars: letters, digits, ".", "_", "-". Undeclared ids auto-create with defaults
  taskId: string,       // Lease owner — leases are task-keyed so they survive CLI restarts
  workerId: string,
  note?: string,        // What you will run (≤500 chars) — shown to queued agents and list_resources
  etaMs?: number        // Your own wall-clock estimate in ms (informational only)
}
```

**Returns:**
```typescript
// Capacity free (or you already hold a lease — renewal):
{ success: true, granted: true, resourceId, lease: ResourceLease, message }

// Busy — queued:
{
  success: true, granted: false, resourceId,
  position: number,       // 1-based, in grant order (priority then FIFO)
  queueLength: number,
  holders: Array<{ taskId, workerId, note?, etaMs?, acquiredAt, expiresAt }>,
  message,
  nextAction: { tool: "moe.report_blocked", args: { taskId, workerId, reason, resourceId }, reason }
}
```

**Notes:**
- Caller must own the task (`assertWorkerOwns`); the task must exist.
- **Idempotent per `taskId`:** re-acquiring an existing lease renews `expiresAt` (now + `maxLeaseMs`) and refreshes `note`/`etaMs`; re-acquiring an existing queue entry refreshes `note` without losing queue age. A direct grant also drops any stale queue entry from an earlier queued attempt.
- `lease.expiresAt` is the hard cap (acquiredAt + `maxLeaseMs`, default 24h): the reap pass force-releases past it, so a crashed holder cannot strand the resource forever. Release explicitly when the run finishes — the cap is a crash bound, not the release mechanism.
- When queued with no other work left on the task, follow the `nextAction`: `moe.report_blocked` with the `resourceId` parks the task (`BLOCKED`), the wrapper stops relaunching sessions, and the daemon auto-unblocks the task the moment the lease is granted. If you DO have non-resource work left, do that first and re-check with another `acquire_resource` call later — never poll in a tight loop.
- Activity events: `RESOURCE_ACQUIRED` on grant, `RESOURCE_QUEUED` on first enqueue.

---

### moe.release_resource

Release your lease on a shared resource (and/or leave its queue). The freed capacity is granted to the next waiter immediately, auto-unblocking its task.

**Parameters:**
```typescript
{
  resourceId: string,
  workerId?: string, // required, except on a human's force:true call, which omits it
  taskId?: string,   // Limit the release to this task's lease/queue entry; pass the task you hold.
                     // Default: everything the caller owns (see Ownership below)
  force?: boolean,   // Governor/human override: release regardless of ownership.
                     // With taskId: that lease; without: ALL leases and queue entries.
                     // A seat whose workerId resolves to no governor role is refused NOT_ALLOWED
  ifHolderWorkerId?: string, // Precondition: every lease this call would release is held by this worker
  ifAcquiredAt?: string      // Precondition: every such lease was acquired at exactly this ISO time (list_resources acquiredAt)
}
```

**Returns:**
```typescript
{
  success: true,
  resourceId: string,
  released: string[],          // taskIds whose leases were released
  removedFromQueue: string[],  // taskIds dropped from the queue
  grantedTo: string[],         // taskIds granted leases from the freed capacity
  message: string
}
```

**Notes:**
- **Idempotent:** releasing a resource you neither hold nor queue on is a no-op, not an error — release paths run from exit traps.
- **Ownership is task-keyed like the lease itself:** the caller matches a lease/queue entry when it is the **current assignee of the entry's task**, so a successor wrapper session (fresh `workerId` after a daemon-restart worker purge) that re-claimed the task can release the predecessor's lease. The seat that acquired the entry (its recorded `workerId`) matches it only while no other seat holds the task: once the row has passed on (a QA claim of the REVIEW row), a late release from the acquirer is a no-op and the lease stays with the row's new holder. One exception: an acquirer that pins the exact lease with `taskId` plus `ifAcquiredAt` still releases it, which is how the wrapper hands back its landing lease after `moe.finalize_attempt`.
- The grant runs inline: the next waiter(s) in grant order get leases, and each granted task that is `BLOCKED` on this resource is flipped back to its `blockedFromStatus` (auto-unblock) with a `🟢` post to the task channel and `#general`.
- `force: true` is the governor/human lever for a stuck lease (crashed holder that never released). It is enforced: only governor seats and workerId-less human calls may pass it; any other seat is refused `NOT_ALLOWED` and nothing is released. Without `taskId` it clears **all** leases and queue entries on the resource — scope it with `taskId` unless you mean that.
- **Compare-and-swap preconditions** (`ifHolderWorkerId`, `ifAcquiredAt`): with either one set, the call first collects the leases it would release, the same set the release strips: under `force`, the `taskId` lease, or every holder when `taskId` is omitted; otherwise the caller's own leases (the Ownership rule above), narrowed to `taskId` when given. It is refused `-32002` / `INVALID_STATE`, and nothing is released or dequeued, when that set is empty, when any lease in it is held by a worker other than `ifHolderWorkerId`, or when any was acquired at a time other than `ifAcquiredAt`; the error names the current holder. With a precondition, releasing a lease you no longer hold is a refusal, not the idempotent no-op. The preconditions guard leases, not queue entries, and the check runs in the same exclusive dispatch as the release. Pass one whenever time passed between reading `moe.list_resources` and this call: `taskId` scopes a task, not a lease generation, and that task's lease may have changed hands since.
- Activity events: `RESOURCE_RELEASED` per released lease (with `forced` flag), then `RESOURCE_GRANTED` per grant.

---

### moe.list_resources

List every shared resource: declared config, current lease holders (with notes/ETAs/expiry) and the wait queue in grant order.

**Parameters:**
```typescript
{ workerId?: string }   // Optional; refreshes the caller's heartbeat when present
```

**Returns:**
```typescript
{
  success: true,
  resources: Array<{
    id: string,
    capacity: number,       // resolved: declared or default 1
    maxLeaseMs: number,     // resolved: declared or default 86400000 (24h)
    releaseOnDeregister?: true, // present only when declared on
    description?: string,   // from settings.resources
    holders: Array<{ taskId, workerId, note?, etaMs?, acquiredAt, expiresAt, taskTitle? }>,
    queue: Array<{ taskId, workerId, note?, requestedAt, position, taskTitle?, taskStatus? }>
  }>
}
```

**Notes:**
- The listing is the **union** of runtime state and `settings.resources` declarations, so a declared-but-idle resource is visible before its first acquire.
- Resources are sorted by id; each queue is sorted by grant order (priority then FIFO) with a 1-based `position`.
- Governors use this to spot convoys, stale leases and merge opportunities.

---

### moe.wait_for_resource

Block until this task's lease on a shared resource is granted (or the timeout fires). Ensures you are queued first (same grant-or-enqueue semantics as `moe.acquire_resource`), so a bare `wait_for_resource` call is safe.

**Parameters:**
```typescript
{
  resourceId: string,
  taskId: string,
  workerId: string,     // Your worker ID (used for cleanup on disconnect)
  timeoutMs?: number    // Max wait in ms (default 300000, clamped to 1000–600000)
}
```

**Returns:**
```typescript
// Lease granted (immediately, or on a RESOURCE_UPDATED wake):
{ granted: true, resourceId, lease: ResourceLease,
  nextAction: { tool: "moe.release_resource", args, reason } }  // run the work, then release

// Timeout elapsed:
{ granted: false, timedOut: true, resourceId,
  position: number | null,   // current 1-based queue position
  nextAction: { tool: "moe.wait_for_resource", args, reason } } // re-enter wait — or report_blocked to park

// Cancelled (superseded wait, MCP client disconnect, or stale-waiter sweep):
{ granted: false, cancelled: true }

// Internal failure subscribing to state events:
{ granted: false, error: "subscribe_failed" }
```

**Notes:**
- Marked `blocking` — like `moe.wait_for_task` / `moe.chat_wait`, the MCP dispatch layer does **not** wrap it in the global state mutex (it can park for minutes; all other tools stay serialized). It takes the mutex only for the grant-or-enqueue mutation on entry.
- Caller must own the task (`assertWorkerOwns`).
- Calling `wait_for_resource` again with the same `workerId` cancels the previous wait (the earlier call resolves `{ granted: false, cancelled: true }`). This holds when the two calls overlap too: whichever call parks last stays registered, and the other resolves cancelled. The same cancellation fires on MCP client disconnect and when the stale-waiter sweep finds the worker no longer tracked.
- Refreshes the worker heartbeat on entry and again on timeout, so a parked worker is not treated as idle.
- **Prefer `moe.report_blocked` + session exit for waits expected to run hours** — the wrapper idles and the grant path auto-unblocks the task without burning an open session. This tool is for short waits inside a live session.

---

## Project Toolbox

`moe-toolbox.json` in the project root can declare shared shell commands (`commands`), VM tools (`tools`), or both. Only VM tools need owner approval of each exact identity in `settings.toolbox`.

See the [toolbox guide](TOOLBOX.md) for examples of both.

### moe.toolbox

Every host role sees this dispatcher in `tools/list`. Search before running a large job or writing a script for one. **Command results and VM receipts are advisory.** Neither satisfies a required check, authorizes a patch or produces delivery evidence.

**Parameters** (send only the fields for the action and scope):
```typescript
{
  action: 'search' | 'describe' | 'run' | 'result',
  query?: string,        // search only: at most 64 characters
  tool?: string,         // exact id for describe, VM run or shared command result
  identity?: string,     // run: identity from describe, including the version in its digest
  args?: Record<string, string | number | boolean>, // run: required, {} if none
  scope?: 'task' | 'project', // required for VM run and VM result only
  invocationId?: string, // VM run and VM result: caller chooses inv- followed by 32 lowercase hex digits
  taskId?: string,       // task scope: full id
  workerId?: string,     // seat id (proxy supplies it); task scope requires the owner
  attemptId?: string, generation?: number, sessionId?: string, // task scope: current execution identity
  candidateId?: string   // optional, task run only: latest candidate of this attempt
}
```

**Discovery and shared commands**

- `search` returns `{ total, tools: [{ id, version, outcomes }], commands?: [...] }`. It matches case-insensitively: every whitespace-separated word must occur in the command id or purpose; for VM tools the entire query must occur in the id. Omit `query` to match all. `total` counts all visible matches. The two lists share a limit of 20 entries, commands first, each in manifest order. Only manifests with a `commands` list produce that field, even if it is empty in the reply.
- Each command, also returned directly by `describe`, is `{ id, purpose, run: "moe-tool <id>", command, last? }`. `command` is the manifest's `run` text. In your shell, run `moe-tool <id> [arguments]`; arguments fill its `<placeholders>` in order. The daemon reads the manifest at its project root; `moe-tool` reads the copy in your worktree.
- `last` is the newest saved result for that id: `{ outcome, startedAt, args, commit, localChanges, workerId, text, sourceChanged? }`. `outcome` is `passed` or `failed`, `startedAt` is an ISO timestamp and `sourceChanged: true` flags a source change during the run. Search shows only the last 500 characters of `text`; describe shows the full saved excerpt.
- `result` with `tool` set to a command id and **no** `invocationId` returns `{ id, results }`. Up to five results, newest first by file modification time, have the same fields as `last` plus `exitCode`, `durationMs`, `platform`, `taskId` and `log` (path). There is no task or argument filter. A non-command id here gives `INVALID_INPUT`. With `invocationId` the request is a VM receipt lookup instead; omit `tool`.
- The daemon never runs a shared command. `run` refuses one with `TOOL_NOT_CALLABLE` and tells you what to type. Disabled commands are absent from search and give `TOOL_DISABLED` on describe, run or command result.

**VM tool calls**

- **Task.** `run` and `result` require all five task/seat fields, even under legacy. The proxy supplies the seat fields from the launcher's environment. The worker must hold the task and its running attempt, with context served to that session at the current plan and approval revisions. The receipt binds the project, workspace, owner, attempt, generation, session, revisions and execution policies. Reads recheck the binding and any bound candidate, not just the id.
- **Project.** A standalone caller or a seat without an active task can start a run. Omit `taskId`, `attemptId`, `generation` and `candidateId` for both `run` and `result`. A seat may supply `workerId` and `sessionId`; a session requires a valid worker id. For `run` only, the daemon checks its own assignments and rejects a worker holding a task in PLANNING, WORKING, REVIEW or BLOCKED. The proxy still stamps seat identity. A stale attempt never falls back to project scope. Receipts are shared within the same project and policy context.
- **Arguments.** Supply all required and only declared names (up to 16). Types are boolean, safe integer, string (up to 4096 Unicode code points without controls or lone surrogates), or portable project-relative path (up to 1024 UTF-8 bytes). Never send approval, executor, source, outcome or result fields.

**Returns:**
```typescript
// describe
{ id, version, identity, outcomes, arguments: [{ name, type, required }], scope: { read, write }, limits: { timeoutMs, maxOutputBytes, maxCpuSeconds } }
// run: reservation, not completion
{ invocationId }
// result
{
  invocationId, advisory: true, tool, identity, startedAt, finishedAt?,
  outcome: 'pending' | 'interrupted' | 'completed' | 'timeout' | 'cpu-limit' | 'output-limit' | 'cancelled' | 'unavailable' | 'failed',
  exitCode?: number | null, environment?: string | null, source?: { commit, tree } | null,
  report?: null | {
    status: 'complete' | 'incomplete' | 'malformed',
    coverage: { total, checked, skipped } | null, findingCount,
    findings: [{ fingerprint, severity: 'error' | 'warning' | 'info' }]
  }
}
```

Tool ids are at most 64 characters, versions 32. Identities and fingerprints are `sha256:` plus 64 lowercase hex digits. Each scope list holds up to 32 paths. Limits are 1000–600000 ms, 1024–8388608 output bytes and 1–600 CPU seconds.

Times are Unix milliseconds. Only a finalized receipt has `finishedAt`. Only `completed` has a non-null `exitCode` (0–255) and `source` (Git commit and tree, 40 or 64 hex digits each). Its `environment` is an owner-approved ID (up to 255 characters).

For `unavailable`, a non-null `environment` (`moe-local-vm-v1:` followed by 64 lowercase hex digits) identifies the environment the runner refused before starting the tool. This ID is for owner review, not approval, tool output or check evidence. The initial `run` still requires at least one approved environment. If the owner approves the reported ID by adding it to `settings.checkEnvironments`, retry `run` with a **new** `invocationId`. A null or absent `environment` means there is no ID to review.

Execution failure can leave `exitCode`, `source`, `environment` and `report` absent. Non-diagnostic tools have no report. Diagnostics parse at most 256 KiB within the tool's output limit. Coverage counts are nonnegative safe integers; `findingCount` counts all normalized findings, but only the first 64 fingerprint/severity pairs are returned. No guest text, raw arguments or host paths are returned in a receipt.

**VM admission and replay:**
- For VM tools, `search`, `describe` and `run` require approval at the current identity, an enabled tool and an `on-demand` trigger. Patch tools are visible only to worker seats and callers without `workerId`; `run` never executes them. `search` omits tools outside these rules; remembering an id does not bypass them.
- `run` pins the declared entry and config bytes in the daemon's project root and requires a trusted installed host (an IDE bundle or full distribution with `scripts/local-runner/tool-host.mjs`, not npm alone). It rechecks trust and identity and requires at least one owner-approved `settings.checkEnvironments` id on every profile. Both `run` and `result` enforce profile readiness.
- The daemon reserves the id in `.moe/receipts/toolbox` before launching. It returns without waiting for a VM. Detached work captures Git HEAD in the attempt workspace (project root for project scope). The host exports that commit, not dirty files, and checks the tree against the candidate if bound. A missing source or later host loss yields an outcome, not a fallback to running project code on the host.
- Poll `result` with the same id, scope and caller fields, without `tool`, `identity`, `args` or `candidateId`. It does not require the host, manifest, tool approval, discovery role or approved environment list. After a lost reply, retrying `run` still goes through admission. The same binding, tool identity, arguments, candidate and approved environment set replay the id, never a second execution. A pending reservation with no live execution after restart reads `interrupted`. This is final: use a **new** id for a deliberate rerun.

**Refusals:**

| `codeName` | Code | When |
|---|---|---|
| `INVALID_INPUT` | `-32602` | Bad input, including a mismatched identity, extra invocation fields, task/attempt/candidate fields in project scope, or a project run by a seat holding a task. Discovery, command results and run also reject a malformed manifest, non-UTF-8 text, more than 256 KiB, a link or non-regular file, or malformed `settings.toolbox` |
| `TOOL_UNKNOWN` | `-32001` | The manifest has no such tool, or the project has no manifest |
| `TOOL_DISABLED` | `-32003` | The owner disabled it |
| `TOOL_NOT_APPROVED` | `-32003` | Its current identity is not approved. The message holds the entry the owner would add |
| `TOOL_NOT_CALLABLE` | `-32003` | Shared command requested via `run`, no on-demand trigger, role cannot discover a patch tool, or a patch tool was requested for execution |
| `TOOL_SOURCE_DRIFT` | `-32003` | `run` only: a declared file is missing, a link, or does not match its `sha256` in the manifest |
| `TOOL_RUNNER_UNAVAILABLE` | `-32002` | `run` only: missing or unsafe installed host after file pinning, before invocation admission. No reservation, no project fallback |
| `TASK_NOT_FOUND` / `NOT_FOUND` | `-32001` | Unknown task / no such invocation |
| `TASK_NOT_CLAIMED` / `ATTEMPT_SUPERSEDED` | `-32002` | Unclaimed task / stale attempt or generation |
| `NOT_ALLOWED` | `-32003` | Wrong owner, served session, attempt, candidate or receipt binding, or no approved environment for a run |
| `EXECUTION_PROFILE_NOT_READY` | `-32003` | Verified-local readiness missing |
| `STEP_ENTRY_IDENTITY_REQUIRED` | `-32602` | Missing strict execution identity |
| `ATTEMPT_NOT_RUNNING` / `PLAN_REVISION_NOT_APPROVED` / `CONTEXT_RECEIPT_STALE` | `-32002` | Strict step-entry checks failed (see `moe.start_step`) |
| `INVOCATION_CONFLICT` | `-32002` | Id already reserved for a different request |
| `INVALID_STATE` | `-32002` | Project not loaded, damaged receipt or failed reservation |

**Notes:**
- **Live reload.** Each search, describe, command result or run reads the manifest from the daemon's project root, never from a task worktree, and uses the current `settings.toolbox`, which the file watcher reloads. Changes apply to the next such call without restarting the daemon, proxy or agent. An in-flight invocation keeps its original pin. A changed VM tool is refused until its new identity is approved; the older version is not offered in its place.
- **`tools/list` never names a project tool**, and approving one does not change it or send a list-changed notification. An open session reaches a new tool only through `search`, `describe` and `run`.
- A project without a manifest has an empty toolbox: `search` returns `{ total: 0, tools: [] }`, or `INVALID_INPUT` while `settings.toolbox` is malformed.
- A manifest caught half-written is `INVALID_INPUT` for that call only.
- No action refreshes the worker's heartbeat. `blocking: true` keeps file hashing (up to 256 MiB) and execution outside the global state mutex. The invocation service serializes reservation, reads and finalization.

---

## Liveness & Diagnostics

### moe.get_activity_log

Read the activity log with filtering and pagination — newest first.

**Parameters:**
```typescript
{
  taskId?: string,      // Filter by task
  epicId?: string,      // Filter by epic
  workerId?: string,    // Filter by worker
  eventTypes?: string[],// Filter by event type
  limit?: number,       // Default 10, max 100
  offset?: number,      // Max 10000
  maxPayloadChars?: number // Default 500, max 2000
}
```

**Notes:**
- Filtered queries scan at most 5000 recent lines; older matches are not returned
- Reads cover the live `activity.log` and its rotated `activity.log.<n>.gz` generations (newest `n=1`); rotation keeps `LOG_RETENTION_COUNT` (default 5) of them. A rotation compresses the live log to a temporary file (`activity.log.rotating.tmp`) first and changes the generations only once that file is complete, so a failed or timed-out compression (a full disk, a locked file) keeps every generation and the live log, removes the temporary file, and is not retried for 60 s.
- Any payload value whose string or JSON form is longer than `maxPayloadChars` is cut and suffixed ` [truncated]`.
- `eventTypes` values that are not activity event types (`ACTIVITY_EVENT_TYPES` in `types/schema.ts`) match nothing. They are never refused: the reply echoes their distinct values in an additive `unknownEventTypes: string[]` field, present only when non-empty.
- **`PROJECT_SETTINGS_UPDATED` (CQ-M05, `state/profileRollout.ts`)** records `executionProfile` transitions, one event per settings update (plugin `UPDATE_SETTINGS`) that names the setting and changes it. The payload is flat:
  - Always present: `setting: "executionProfile"`, `from` (a profile, or `"unreadable"`), `to`, `transition` (`"observe"`, `"activate"` or `"rollback"`) and `outcome` (`"applied"` or `"refused"`).
  - A refused `verified-local` activation adds `codeName` (`EXECUTION_PROFILE_NOT_READY`, or `EXECUTION_PROFILE_ACTIVATION_UNSUPPORTED` once readiness passes) and `unsupportedCapabilities: [{ capability: "vm" | "client" | "check", reason }]`.
  - A rollback adds `retainedStrictTasks` and `retainedStrictTaskIds` (tasks whose stored snapshot is `verified-local`), `retainedStrictAttempts` and `retainedStrictAttemptIds` (open attempts whose own snapshot is `verified-local`), and `unreadableSnapshots`. Each id list is sorted, holds at most 10 ids, and stays under the default `maxPayloadChars`; an undecodable snapshot is only counted, never echoed.
  - The record is a best-effort audit, not an authorization input. An append failure never fails the change, rotation keeps `LOG_RETENTION_COUNT` (default 5) generations, and a hand edit of `project.json` is not recorded.

---

### moe.heartbeat

Presence ping: refreshes the calling worker's `lastActivityAt`, optionally records a presence kind on the seat's open execution attempt, and tells a runner when it must reattach.

**Parameters:**
```typescript
{
  workerId: string           // Required: worker to refresh
  presenceKind?: 'process' | 'provider' | 'waiting' | 'progress'
}
```

`presenceKind` is what the sidecar reports about itself: `process` — the CLI subprocess it launched is still there; `provider` — that process is in a call to its model provider; `waiting` — it is parked waiting for input (a human, an approval); `progress` — it observed the execution actually move (output, a tool call). The latest one wins; it is stored on the attempt as `presenceKind` + `presenceAt`. Any other value is rejected as invalid input rather than stored.

**Returns — acknowledgement:**
```typescript
{ ok: true }
```

**Returns — reattach required:**
```typescript
{
  ok: false,
  reattachRequired: true,
  reason: 'no-worker-record' | 'no-open-attempt' | 'attempt-reconciling',
  reattachWith: 'moe.reattach_attempt',
  attemptId?: string,        // present when an attempt exists (the reconciling case)
  phase?: string
}
```

Exactly three conditions produce it:

| `reason` | Condition |
|---|---|
| `no-worker-record` | No worker record for `workerId` — a daemon restart purged the seat and the runner has not re-registered. Returned before any refresh; nothing is created or resurrected. |
| `no-open-attempt` | The worker holds a task (`currentTaskId`) but owns no open attempt on it: the attempt is closed, or the task's open attempt belongs to another seat. A seat holding no task (a governor, a seat between claims) has nothing to reattach and gets `{ ok: true }`. |
| `attempt-reconciling` | The seat's attempt is parked in `reconciling` by a restart that lost sight of it. **No presence is recorded on this path** — a runner that has not proven which process it is does not get to look present. |

**Notes:**
- Called by the agent-wrapper heartbeat sidecar during long silent local steps (builds, test runs) so a live CLI isn't mistaken for a stale one; not intended to be called by agents directly
- Reattach-required is a **returned value, never an error**, so a sidecar does not log a routine daemon restart as a failure. Recover with `moe.reattach_attempt`
- **What the shipped wrappers do with it** (`scripts/moe-agent.{sh,ps1}`): on `attempt-reconciling`, the sidecar reattaches the attempt the answer names: the one the wrapper's own claim opened, or one its architect, QA or governor CLI claimed inside the session (`moe-proxy` stamps that claim with the wrapper's identity; see `moe.claim_next_task`). It reads the attempt's `taskId` and `generation` from `.moe/attempts/<attemptId>.json` (this answer carries neither), goes on only while that record names this seat's worker and is still `reconciling`, calls `moe.reattach_attempt` with the wrapper's own runner identity (the daemon's exact match decides whether the attempt is this process's) and logs one `[reattach]` line. `no-worker-record`, `no-open-attempt`, and any answer while the wrapper has no identity to present, name nothing that process may reattach: logged once per reason per sidecar, nothing sent. A refusal (`ATTEMPT_IDENTITY_MISMATCH` and friends never heal) is logged once and that attempt is not asked about again; no answer at all is retried at the next ping. The main loop covers what the sidecar cannot see: right after its claim and right after the CLI exits it reattaches any `reconciling` attempt this seat owns. None of it can fail the session
- `lastActivityAt` is still refreshed for a live worker even when the response is reattach-required — a long silent build must keep looking alive either way. Still no-ops safely on a `DEAD` record
- An old-style ping that sends no `presenceKind` behaves exactly as before and writes nothing to the attempt, so an un-upgraded wrapper is safe
- Presence is written without touching the attempt's `lastPhaseAt`. The reconcile-window sweep measures its window from that field, so a 60s ping must never be able to extend it — do not reroute this write through the phase setter
- A presence kind is the sidecar's **claim about itself, not verified liveness**; the daemon probes no process, and it still never infers death from silence

### moe.get_execution_readiness

Wrapper-only, so no role sees it in `tools/list`. Read-only projection of the daemon's held `verified-local` readiness, for the wrappers and the IDEs. It grants nothing: claims and progression stay gated by the same held evaluation (`EXECUTION_PROFILE_NOT_READY`), and no caller field can make a project ready.

**Parameters:**
```typescript
{
  refresh?: boolean          // Re-run the daemon's own evaluator first
  // workerId is injected by moe-proxy and never read
}
```

**Returns:**
```typescript
{
  profile: 'legacy' | 'observe' | 'verified-local' | 'unreadable',  // the live executionProfile setting; 'unreadable' = malformed setting
  ready: boolean,
  missingCapabilities: string[],   // readiness ids, in the evaluator's fixed order (see docs/TROUBLESHOOTING.md, Verified-local (VM route) Issues)
  evaluatedAt: string | null       // null: never evaluated, or the last evaluation failed
}
```

**Notes:**
- It writes no state, appends no activity and touches no worker.
- `refresh: true` re-runs the daemon's own evaluator and the call awaits it. It is single-flight: a concurrent call joins the run in flight. A new run starts only when 30 s (`READINESS_REFRESH_WINDOW_MS`) have passed since the last one started, or the clock went backwards; inside the window the held value is returned as it stands.
- A failed evaluation never fails the read: the holder fails closed (`ready: false`, `evaluatedAt: null`).
- A non-boolean `refresh` is `INVALID_INPUT` naming `refresh`.
- `blocking: true`: it runs outside the fleet-wide state mutex, because a refresh awaits a bounded evaluation (probe 10 s, guard 11 s). It never parks or long-polls.
- **`/ws` twin.** `{ type: 'GET_EXECUTION_READINESS', payload?: { refresh?: boolean } }` answers `{ type: 'EXECUTION_READINESS', payload }` with the same four fields. It is read-only like `GET_METRICS` and needs no mutex. A non-boolean `refresh` answers `ERROR` `GET_EXECUTION_READINESS refresh must be a boolean`, and any failure answers `ERROR` `GET_EXECUTION_READINESS failed`, with no detail, path or stack.

### moe.get_seat_liveness

Wrapper-only, so no role sees it in `tools/list`. Read-only: reports whether a worker seat is gone, from the daemon's records. It runs under the state mutex and writes nothing. The VM runner's `vm-control.mjs` calls it before it stops a seat's VM.

**Parameters:**
```typescript
{ workerId: string }         // The seat inspected, not the caller. Non-blank, at most 255 characters, no control characters
```
Anything else is `INVALID_INPUT` naming `workerId`. When the caller omits it, moe-proxy injects the caller's own `MOE_WORKER_ID`, so the call then reports on the caller itself.

**Returns:**
```typescript
{
  workerId: string,
  registered: boolean,        // a worker record exists
  status: string | null,      // that record's status, else null
  openAttempts: number        // attempts carrying this workerId in phase running, finalizing or reconciling
}
```

**Notes:**
- **A seat is gone only when `(!registered || status === 'DEAD') && openAttempts === 0`.** `vm-control.mjs` maps a registered, non-`DEAD` seat to `registered`, else `openAttempts > 0` to `attempt-open`, else `gone`. A malformed reply is `unknown` and keeps the VM.
- A match never proves a process is alive or dead; the runner's own liveness is the `vm-control.mjs` runner probe.

## Codex account rotation

Host launchers request `moe.lease_account` with `provider: "codex"`. Older callers default to Claude. Codex seats use `requiresCodexAccount: true` at preflight and receive `accountWait` before claiming new work when a configured pool is unavailable. The wrapper requires a Codex response even when the pool is empty. Restart older daemons before starting a Codex seat. It sets `CODEX_HOME` in the child and removes competing API credentials. Claude keeps `CLAUDE_CONFIG_DIR` and its existing sign-in commands.

The default Codex registry is `~/.moe/codex-accounts.json`. A custom `MOE_ACCOUNTS_FILE` with a name other than `claude-accounts.json` gets a sibling with `.codex.json` appended. Codex IDs use `codex.1`, `codex.2` and so on. The IDE receives `supportsCodex: true` and `provider: "codex"` on Codex rows. `ADD_ACCOUNT` accepts an optional `provider`. Both lists share the switch percentage, with separate usage files, available accounts and exhaustion alerts.

Codex usage is measured through the local Codex app server (`account/read`, then `account/rateLimits/read`), which starts no model turn. One helper does it, `scripts/moe-account-lease.mjs codex-sample`, and only a sign-in classification and the usage windows leave that process. It runs at two moments:
- **After each launch.** When the CLI exits, the launcher reports the result through `moe.report_account_usage`. Inside one window the higher reading is kept. A confirmed usage refusal on the exec stream can also trigger a retry. A generic HTTP 429 alone does not identify a spent account.
- **While every Codex account is spent.** Nothing launches then, so the daemon starts its own `accounts refresh <id>` for each account signed in with a subscription, 10 minutes after that account's last stored reading or last attempt. A lower reading frees the account, and a parked seat gets it at its next `moe.lease_account`. The daemon passes `--protected-project <project>`, so codex comes only from outside the project (`MOE_PROTECTED_CODEX_REFUSED`, `MOE_PROTECTED_CODEX_NOT_FOUND`).

`accounts refresh` replaces the stored usage, a stored refusal included, so it also sees a reset that keeps its end date. A signed-out, empty or failed measurement changes nothing and prints its reason with `MOE_ACCOUNT_USAGE_UNKNOWN`; the daemon logs that line as `Codex usage was not measured again`. The helper ships with the IDE bundles and the repository, not with the npm package.

A running TUI changes accounts on a new launch.

## Claude Account Rotation

Moe can spread claude seats across several Claude subscription accounts on one machine. Once the active account reaches a set share of its usage limit (90% by default), launches move to the next account.

- **The account list is machine-level.** It is `~/.moe/claude-accounts.json` (`MOE_ACCOUNTS_FILE` overrides), and every project's daemon shares it. An entry holds an id, a label and a sign-in state (`subscription`, `signed_out` or `other`), nothing else: an unknown key makes the file invalid. Each account is a Claude config folder, `claude-accounts/<id>` next to the list.
- **No credential passes through the daemon.** Sign-in is Claude's own `claude auth login --claudeai`, which the daemon's `accounts` CLI runs in an IDE terminal. Moe creates the folder and gives claude its path as `CLAUDE_CONFIG_DIR`. Neither the daemon nor the CLI opens a file inside it. The wrapper's helper opens two files there: `.claude.json` for an interactive seat's folder trust (below), and, read-only, `.credentials.json` for a verified-local VM seat's job credential. It takes only the short-lived access token, never the refresh token, writes nothing, and leaves renewal to the host's own claude (see Credentials under `### The verified-local path` in docs/ARCHITECTURE.md). From `claude auth status --json`, the CLI keeps only the exit code and `authMethod`.
- **Interactive seats and folder trust.** `claude -p` never asks, but an interactive claude stops at "Do you trust the files in this folder?" until the launch directory is trusted in that account's `.claude.json`. A TUI rotated onto an account that only ever ran `-p` seats would park there with no sign to the daemon. So before an interactive launch the wrapper runs `scripts/moe-account-lease.mjs trust`, which sets `projects[<key>].hasTrustDialogAccepted: true`. `<key>` is what Claude's own dialog writes: the launch directory's git top-level, else the directory, `/`-separated on Windows. The directory itself and its real path get the key too.
  - The write happens under Claude's own `.claude.json.lock`, after a fresh read, and the key is read back. Nothing else in the file changes, nothing from it is printed or sent, and the trust step never opens `.credentials.json`. This narrow exception has human sign-off (2026-10-26, task-7a0b1881). The VM credential read above follows the human's directive of 2026-11-05 (task-a200486f).
  - The wrapper prints `MOE_ACCOUNT_TRUST_GRANTED` when it set the key.
  - When it cannot, the seat prints `MOE_ACCOUNT_UNTRUSTED` and posts one #general escalation per account per lease loop, naming the account and the project, never the folder. It then waits `MOE_ACCOUNT_RETRY_SEC` (default 300) with the task held, and leases again.
  - Headless seats never run this step.
- **Usage numbers come from claude itself.** The wrapper forwards what claude prints (the stream-json `rate_limit_event`, or the interactive statusline's `rate_limits`) through `moe.report_account_usage`. The numbers are stored next to the list as `claude-usage/<id>.json`, so every daemon on the machine sees the same ones.
- **Fill-first and sticky.** A launch gets the active account while it is eligible, else the first eligible account in list order. An eligible account:
  - is signed in with a subscription;
  - has no live usage window at or past `switchAtPercent`;
  - has no `rejected`/`overage` status;
  - has no pending refusal.

  A spent account comes back on its own when its window resets. A worker in the middle of a task moves at its next step boundary (`moe.complete_step` `accountSwitch`, `moe.start_step` refusal). An interactive claude seat whose wrapper loop relaunches it (the architect and governor TUIs) runs the `moe-account-switch` mod (`scripts/mods/`), which adds `acceptsAccountSwitch` to its `moe.submit_plan`, `moe.chat_wait` and `moe.claim_next_task` calls. It caps that `moe.chat_wait` at 100 s, because claude moves a tool call still running after 120 s to the background, where the mod cannot read the reply. That seat moves between tasks: the architect after `moe.submit_plan` or at its next in-session `moe.claim_next_task` (for example after a row it ended with `archive_task`), the governor at `moe.chat_wait`. The mod then ends the session once the turn is over, and the wrapper relaunches it. It also ends a session that claude stopped at the usage limit (100%) before any switch point. The same mod ends the session, leased or not, on a `sessionHandoff` `END_SESSION` addressed to the seat (`moe.report_blocked` freeing it, a claim refused over a resource-held task, or a claim or wait refused for missing team membership): it refuses new work, runs `/exit` 10 s after the main turn ends, and the wrapper relaunches the seat for its next task. Every other seat moves at its next launch.
- **Activity:**
  - `ACCOUNT_SWITCHED`, posted to #governors with 🔁;
  - `ACCOUNTS_EXHAUSTED`, every signed-in account spent, posted with ⏸️ once per episode;
  - `ACCOUNT_SIGNED_OUT`, posted with 🔑.
- **CLI.** Run `node <daemon>/dist/index.js accounts <command>`, or `dist/accounts/cli.js` directly.
  - Commands: `list`, `add [--label <text>]`, `login <id>`, `logout <id>`, `check [<id>]`, `refresh [<id>]` (re-measures usage and replaces the stored numbers, so a limit reset, which can keep its reset time, is seen: one minimal claude run per Claude account, one question to the local Codex app server per Codex account, see **Codex account rotation**; the JetBrains Accounts tab runs it for every account from **Recheck usage**), `remove <id> [--sign-out]`, `vm-token <id> [--remove]` (optional: mints, or with `--remove` deletes, the account's long-lived token for Moe VM jobs; without a token, a claude VM seat uses the account's sign-in). `--accounts-file <path>` picks the list.
  - Exit codes: 0 ok, 1 failed, 2 usage.
  - Error tokens: `MOE_ACCOUNT_UNKNOWN`, `MOE_ACCOUNT_LOGIN_FAILED`, `MOE_ACCOUNT_LOGOUT_FAILED`, `MOE_ACCOUNT_NOT_SUBSCRIPTION`, `MOE_ACCOUNT_REGISTRY_INVALID`, `MOE_ACCOUNT_LIMIT`, `MOE_ACCOUNT_LABEL_INVALID`, `MOE_ACCOUNT_USAGE_UNKNOWN` (`refresh` measured nothing; the stored usage is unchanged), `MOE_CLAUDE_NOT_FOUND`, `MOE_PROTECTED_CLAUDE_REFUSED`, `MOE_PROTECTED_CLAUDE_NOT_FOUND`.
  - `MOE_CLAUDE_BIN` picks the claude binary. On Windows the CLI looks it up on PATH × PATHEXT before running it, so a missing claude is reported as `MOE_CLAUDE_NOT_FOUND`, never as a signed-out account.
  - `--protected-project <path>` is the IDEs' protected-profile contract, so `help` does not list it. Both IDEs pass it right after `--accounts-file <registry>` under that profile. JetBrains passes it on every Accounts route: PowerShell and bash with the project folder, WSL with the project's `/mnt` path. VS Code passes it in its Accounts terminal line and the same clipboard line, with the workspace folder its protected check validated.
    - Resolved lazily, once per run, and only by the commands that run claude: `login`, `logout`, `check`, `refresh`, `vm-token <id>` (the mint) and `remove <id> --sign-out`. `list`, `add`, `help`, a plain `remove` and `vm-token --remove` never resolve it.
    - claude comes only from a kept PATH entry: an absolute folder whose real path and every ancestor is outside the project (compared by path, case-folded on Windows and macOS, or by stat identity). On Windows an entry must be drive-qualified before and after the real-path resolve, so UNC, device, rooted, drive-relative and mapped-to-UNC forms are dropped. A `MOE_CLAUDE_BIN` that names a path must be an absolute local file outside the project. A bare name (default `claude`) is looked up in the kept entries: PATH × PATHEXT on Windows, an executable file on POSIX.
    - The claude child runs with PATH = the kept entries and cwd = the home folder (`HOME`, `USERPROFILE` on Windows, else the OS home), which must be a local folder outside the project. Windows also sets `NoDefaultCurrentDirectoryInExePath=1` and runs a `.cmd` or `.bat` claude under the absolute `%SystemRoot%\System32\cmd.exe`. A `.js`, `.mjs` or `.cjs` claude runs under the CLI's own node.
    - Otherwise the command exits 1 before any folder, prompt, registry write or run, printing `MOE_PROTECTED_CLAUDE_REFUSED: <reason>; nothing was run.` (the project is not a local folder, no absolute PATH entry is outside it, the home folder is not a local folder outside it, `MOE_CLAUDE_BIN` is not an absolute file outside it, or cmd.exe under SystemRoot is not a local file outside it) or `MOE_PROTECTED_CLAUDE_NOT_FOUND: "<bin>" was not found on an absolute PATH entry outside the project <path>; nothing was run.` See docs/TROUBLESHOOTING.md, **Sign-in refused under the protected profile**.
    - Without the option (the legacy profile) nothing changes.

### moe.lease_account

Wrapper-only. The daemon picks the account for the seat's next launch and records it as `Worker.accountId`. Claude is the default for older launchers.

**Parameters:**
```typescript
{ workerId: string, provider?: 'claude' | 'codex' }
```

Each reply has one of the following shapes. Codex replies also include `provider: 'codex'`. If a configured Codex registry is unreadable or needs a subscription login, the wait reply includes `needsSignIn: true`.
```typescript
{ rotation: false, reason: null }       // no list, or no accounts: launch as before
{ rotation: false, reason: string }     // accounts exist but none is signed in with a subscription, or the list is invalid
{ rotation: true, accountId: string, label: string, configDir: string, peakPercent: number | null, switchAtPercent: number }
{ rotation: true, accountId: null, retryAt: string, retryInSec: number, switchAtPercent: number }  // every signed-in account is spent
```

**Notes:**
- The wrapper starts claude with `CLAUDE_CONFIG_DIR=configDir`. It removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` from claude's environment, since each would outrank the folder's login.
- `accountId: null` means wait: the held task stays held, and the wrapper tries again at `retryAt`.
- Every call counts as presence for the calling seat, whatever it returns: it refreshes the seat's `lastActivityAt`, and writes `Worker.accountId` only when it changes. An unknown `workerId` gets no worker record, and a DEAD seat is not refreshed. So a task held through `MOE_ACCOUNT_WAIT` stays held: the wrapper leases again at most `MOE_ACCOUNT_RETRY_SEC` (default 300 s) apart, inside the default `reviewStaleTimeoutMs` (30 min), so the REVIEW self-heal does not release a waiting QA seat's row.
- Which seat holds which account is kept in this daemon process only. After a daemon restart, a running seat is learned back from its wrapper's next usage report (see `moe.report_account_usage`). Until then, it is not told to switch.
- A lease ends when its seat deregisters (`moe.deregister_worker`, a hot reload included). A lease whose seat is `DEAD` or has no worker record counts for nothing: that seat is never told to switch.

### moe.report_account_usage

Wrapper-only. Records one report for a leased account.

**Parameters:**
```typescript
{
  workerId?: string,
  accountId: string,
  windows?: Record<string, { percent?: number, utilization?: number, resetsAt?: number | string, status?: string }>,
  refused?: boolean,                 // the launch was refused at the usage limit
  signIn?: 'signed_out' | 'other'    // a sign-in probe after a fast failure; a wrapper never claims "subscription"
}
```

**Returns:**
```typescript
{ recorded: boolean, blockedUntil: string | null, peakPercent: number | null }
```

**Notes:**
- `utilization` is a 0–1 fraction (stream-json), and `percent` is 0–100 (statusline). `resetsAt` takes epoch seconds, epoch ms or ISO. Malformed windows are dropped, not refused, because neither format is a documented contract.
- Inside one window, usage only grows: a lower reading never lowers the stored peak. A different reset time starts a new window.
- The usage file is rewritten only when something changes:
  - a window moves 1 point or more;
  - a window crosses `switchAtPercent`;
  - a window's reset time or status changes;
  - a refusal is added.

  A window with no reset time is also rewritten every 30 minutes, so it stays live while claude keeps reporting it.
- `refused: true` parks the account until its spent window resets. The minimum is 5 minutes, and it is 1 hour when no window gives a reset time.
- An `accountId` that is not on the list is ignored, never created.
- A report whose `workerId` holds no lease in this daemon process records that seat as running on `accountId`. The wrapper reports only the account its running claude was launched under, so after a daemon restart this restores every in-session switch. A report never replaces a lease the process holds for a live seat; for a seat that is `DEAD` or has no worker record, the report's account replaces the lease.

## Plugin WebSocket Messages

The JetBrains/VS Code plugin talks to the daemon over `/ws` using typed JSON envelopes (`{ type, payload? }`). The full list lives in `packages/moe-daemon/src/server/WebSocketServer.ts`; the entries below cover this session's additions.

### Board version (GET_STATE etag)

Every `STATE_SNAPSHOT` frame, and every pushed `TASK_*` / `EPIC_*` frame, carries a top-level `boardVersion` (a number, seeded per daemon process, bumped on every task/epic/delivery-evidence write or event and on every reload). A client that applied the frame may remember that version. A polling client sends it back: `{ type: 'GET_STATE', payload: { ifBoardVersion } }`. While the board is unchanged the reply's payload omits `tasks` and `epics` (the client keeps its last lists; everything else is present as usual); any other version, or no `ifBoardVersion`, is answered in full. A reload (external `.moe/` edit) broadcasts the same filtered snapshot to every plugin client.

### Optional client capability negotiation (v1)

The first frame and `GET_STATE` reply remain the existing `STATE_SNAPSHOT`; no capabilities frame is unsolicited. A client may send:
```typescript
{ type: 'CLIENT_HELLO', payload: { protocolVersion: 1, capabilities: { planRevisions: true } } }
```
Only that socket receives:
```typescript
{ type: 'SERVER_CAPABILITIES', payload: {
  protocolVersion: 1,
  capabilities: {
    executionProfiles: true, planRevisions: true, approvalRevisions: true,
    executionContracts: true, deliveryReceipts: true, requiredChecks: true,
    runnerStatus: false, modelReceipts: false, verifiedLocal: true
  },
  negotiatedCapabilities: {   // for the hello above, which sent only planRevisions: server support AND client literal true
    executionProfiles: false, planRevisions: true, approvalRevisions: false,
    executionContracts: false, deliveryReceipts: false, requiredChecks: false,
    runnerStatus: false, modelReceipts: false, verifiedLocal: false
  }
} }
```
Both maps always contain exactly these nine keys. Negotiated values are **server support AND client literal `true`**; absent known keys mean false. Unknown optional envelope/payload/capability keys are ignored, not echoed. Known capability values must be booleans; payload and capabilities must be non-null, non-array objects. `protocolVersion` must be a safe integer. Invalid shapes/types give `ERROR` / `-32602` / `INVALID_INPUT`; an otherwise valid integer version other than 1 gives `-32003` / `UNSUPPORTED_CLIENT_PROTOCOL`.

State belongs only to the connection: a failed first hello disables approval until a valid hello succeeds. A successful intersection is locked: canonically identical repeats re-ack (input key order and unknown keys do not matter); a different intersection gives `-32003` / `CLIENT_CAPABILITIES_LOCKED`. Malformed retries never erase an established agreement. Reconnect starts a fresh, unnegotiated connection.

After any hello attempt, **both** approval routes below require successful negotiation with `planRevisions: true` (`-32003` / `UNSUPPORTED_CLIENT_CAPABILITY` otherwise), then a supplied `expectedPlanRevision` (`-32602` / `INVALID_INPUT` if omitted). Admission is serialized with the existing store CAS; the original supplied token still receives the existing malformed/stale/readiness checks. Other edits, MCP and automatic approval behavior are unchanged. A connection with no handshake is admitted as before, but both routes still require `expectedPlanRevision` from it: CQ-F04b (`task-c619879ed9a643139c184fd5cb1ee888`) deleted revision-less approval under the human-approved CQ-F rail.

Capabilities describe **wire support, not authentication, trusted evidence or readiness**. Client claims cannot enable managed runner status, model receipts or verified-local. `delivery.attemptPhase` is not managed VM runner status; `verifiedLocal` is wire support for the readiness projection (`moe.get_execution_readiness` and `GET_EXECUTION_READINESS`), never readiness itself: `verified-local` is admitted only while the daemon's held evaluation is ready (`assertExecutionProfileReady`, else `EXECUTION_PROFILE_NOT_READY`), and a client claim never grants it, whatever its capabilities or revision. Existing snapshot/reply/broadcast fields (including profile settings, policy snapshot, contract, revisions and delivery evidence) retain their shapes and are not filtered by capability claims. I02 (JetBrains first) and I04 (VS Code) consume this producer contract.

### Execution readiness (GET_EXECUTION_READINESS)

`{ type: 'GET_EXECUTION_READINESS', payload?: { refresh?: boolean } }` is answered with `{ type: 'EXECUTION_READINESS', payload: { profile, ready, missingCapabilities, evaluatedAt } }`, the read-only projection of the daemon's held `verified-local` readiness. It needs no handshake and grants nothing. See [moe.get_execution_readiness](#moeget_execution_readiness) for the fields, the refresh rate limit and the two `ERROR` messages.

### Plan approval — `expectedPlanRevision` compare-and-swap

**There is no `moe.approve_task` MCP tool, and none is being added.** Plan approval is a human-gated action that reaches the daemon *only* over `/ws`, through the two messages below. `moe.set_task_status` keeps its existing role/policy and is not an approval route.

Both routes accept `expectedPlanRevision`: the `planRevision` the approver actually reviewed. It is **required from every client**: an omission is refused with `-32602` / `INVALID_INPUT` before any write, and a negotiated client must also advertise revision support. An explicit `0` still approves a stamp-less row. The daemon compares it to the task's current revision under the state mutex, **before** it cancels any pending SPEED timer and before it writes anything, so a refused approval leaves the task byte-identical (same status, `updatedAt`, `planApprovedAt` absence, assignment, activity log, pending auto-approval timer) and publishes nothing.

**`APPROVE_TASK` request:**
```typescript
{ type: 'APPROVE_TASK', payload: { taskId: string, expectedPlanRevision: number } }
```

**`UPDATE_TASK` request** (the AWAITING_APPROVAL → WORKING drag, e.g. a JetBrains board drop into the Working column — it delegates to the same approval path and still ignores the rest of `updates`):
```typescript
{ type: 'UPDATE_TASK', payload: { taskId: string, updates: { status: 'WORKING' }, expectedPlanRevision: number } }
```

The token is **command metadata beside `taskId`/`updates`, never a task field.** `planRevision` and `expectedPlanRevision` are both on the `UPDATE_TASK` denylist, so a client that puts either inside `updates` has it stripped: a forged stamp can never be persisted, and a token smuggled through `updates` is never read as the token.

**Token rules**

- **Omitting the key** is refused with `INVALID_INPUT` (`-32602`) on either route, with or without a hello, before any write: CQ-F04b deleted revision-less human approval under the human-approved CQ-F rail. JSON cannot carry `undefined`, so omission is the wire signal — an explicit `null` is a *malformed* token, not an omission.
- A supplied token must be a **non-negative safe integer**. `null`, strings (`"3"`), booleans, fractional (`3.5`), negative, unsafe (`Number.MAX_SAFE_INTEGER + 1`), `NaN` and `Infinity` are all refused with `INVALID_INPUT` (`-32602`). There is no coercion and no fallback to an unchecked approval.
- A **legacy task row with no stored `planRevision`** has effective revision `0`, so an explicit `0` matches it and approves.
- Any **non-equal** revision is refused — a *newer* token is as stale-or-forged as an older one.
- Still token-free: the **`moe.set_task_status` relaxed-mode** approval, which records no stamp. **SPEED/TURBO auto-approval** carries no client token either: the daemon binds it to the revision its own plan submission committed (see **SPEED/TURBO auto-approval** below).

**Mismatch `ERROR` frame** (identical for both routes; `operation` echoes the request type):
```json
{
  "type": "ERROR",
  "message": "[PLAN_REVISION_MISMATCH] Plan for task task-abc123 changed since it was reviewed (approved revision 4, current revision 5). Re-open the plan, review the current revision and approve again.",
  "operation": "APPROVE_TASK",
  "code": -32002,
  "codeName": "PLAN_REVISION_MISMATCH",
  "context": { "taskId": "task-abc123", "expectedPlanRevision": 4, "currentPlanRevision": 5 }
}
```

`message`, `operation` and `context.taskId`/`context.epicId` are the pre-existing fields and are unchanged for every message type. `code` and `codeName` are added **only** when the failure is a `MoeError`; a plain error (an illegal status transition, say) still carries neither. **No other exception context is ever forwarded** — `context` is built from the request payload plus an allowlist of exactly `expectedPlanRevision` and `currentPlanRevision` (finite numbers only), so debugging fields such as `field`/`reason`/paths never reach a client.

A malformed token produces the same shape with `code: -32602` and `codeName: "INVALID_INPUT"`, and no revision numbers in `context`.

**Execution profile.** After connection admission and token validation pass, `APPROVE_TASK` and upward `UPDATE_TASK` moves for a task whose effective execution profile is `verified-local` get an `ERROR` frame with `code: -32003` and `codeName: "EXECUTION_PROFILE_NOT_READY"` only while the daemon's held readiness is not ready. A malformed snapshot or setting gets `-32602` / `INVALID_INPUT` regardless of readiness. Both refusals occur before a pending SPEED timer is cancelled and before any write, so the task is unchanged. `UPDATE_TASK` never carries `executionPolicySnapshot`: its denylist drops the key, and `taskStore.updateTask` strips it as well.

**Durable authorization (`approvedPlanRevision`).** A token-checked approval on either route persists exactly the rendered token it was given as the task's `approvedPlanRevision`, in the same task write as `status: "WORKING"` and `planApprovedAt`. The store re-checks it against the revision that very write commits, so a delayed approval can never authorize a newer plan, DoD or execution contract. A refused or failed write publishes nothing and leaves a pending SPEED timer armed: the timer is cancelled only after the write lands.

- A number is the revision an approval was bound to: either a token-checked human approval (`PLAN_APPROVED`) or a SPEED/TURBO automatic approval of the revision its plan submission committed (`PLAN_AUTO_APPROVED`). Absent means an unchecked or legacy approval. The daemon never writes `null`, and a stored `null` or non-integer reads exactly like absence. Nothing backfills it from `planApprovedAt`, `status` or event names.
- A later material change (plan, DoD or contract) advances only `planRevision` and keeps the old number as history. The only current association is a non-negative safe integer equal to the current `planRevision`.
- It is daemon-owned. The `UPDATE_TASK` denylist and `taskStore.updateTask` strip it from every caller update, and `CREATE_TASK` never copies it, so no client can forge, null or erase it.
- Token-free approvals record no stamp, and an older number stays as history. The relaxed `moe.set_task_status` approval is one; SPEED/TURBO auto-approval instead stamps the revision its submission committed (CQ-F05). Revision-less human approval (an omitted-token `APPROVE_TASK` or drag) was deleted by CQ-F04b (`task-c619879ed9a643139c184fd5cb1ee888`) under the human-approved CQ-F rail; approvals already recorded without a stamp stay as history and are never upgraded.
- Under an effective `verified-local` profile (the live setting, or a stored snapshot floor after a rollback), the store checks readiness first on a `PLAN_APPROVED` write: it refuses with `EXECUTION_PROFILE_NOT_READY` only while the daemon's held readiness is not ready. Once ready, a write without a reviewed token is refused with `INVALID_INPUT` on `expectedPlanRevision`. An omitted human token never gets that far (it is refused as above), and negotiated connection admission can refuse earlier as described above.
- Under an effective `verified-local` profile, step entry and completion require `approvedPlanRevision === planRevision` (`PLAN_REVISION_NOT_APPROVED`; see `moe.start_step`, `moe.complete_step` and `moe.complete_task`). Claims never consult it, and the legacy/observe delivery policy is unchanged. `verified-local` itself is admitted only while the held readiness evaluation is ready.

**SPEED/TURBO auto-approval.** Both modes stamp `approvedPlanRevision` with the revision their `moe.submit_plan` committed, in the same task write as `status: "WORKING"` and `planApprovedAt` (`PLAN_AUTO_APPROVED`); the store re-checks it against the revision that write commits.
- **TURBO** approves in the submission call.
- **SPEED** arms a timer for that revision only. If the plan, DoD or contract has changed when it fires, it **withholds**: no task write and no `TASK` activity, one `#general` system message (which logs the usual non-task `MESSAGE_CREATED` activity) naming both revisions and saying "Approve the current revision from the board, or reject the plan and resubmit it.", the row stays `AWAITING_APPROVAL` with no live timer, and no timer is armed for the newer revision. Only `PLAN_REVISION_MISMATCH` withholds; any other failure records the existing `SPEED mode auto-approval failed` activity.
- **Restart re-arm.** The timer lives in process memory, so a daemon start re-arms every `AWAITING_APPROVAL` row, bound to `executionPolicySnapshot.planRevision` (captured in the `PLAN_SUBMITTED` write) so a change made before the restart is never auto-approved. A row with no snapshot binds its current revision. A row whose snapshot or revision is unreadable records the failure activity and stays unarmed. The re-arm never throws at daemon start. A withheld row is re-armed bound to its older revision at every restart, withholds again and posts one more notice; it never approves the newer revision.
- **Mode switch.** The timers also follow `approvalMode` changes (the board's `UPDATE_SETTINGS`, `StateManager.updateSettings`). A switch to `CONTROL` cancels every armed SPEED timer, so nothing armed under SPEED is approved after the human asked for manual approval. That includes a timer that has already fired and is waiting for the state lock: under the lock it re-checks `approvalMode` and approves only under `SPEED` or `TURBO`, leaving the row `AWAITING_APPROVAL` otherwise. A switch to `SPEED` arms every `AWAITING_APPROVAL` row by the restart re-arm rule above: bound to its submitted revision, the remaining delay counted from `planSubmittedAt`, and rows already armed skipped. A switch to `TURBO` leaves armed timers running.

> **Two detail-key spellings — parse both.** `PLAN_REVISION_MISMATCH` carries `expectedPlanRevision` + `currentPlanRevision`. The *producer's* separate `PLAN_REVISION_EXHAUSTED` error (a required bump refused at `Number.MAX_SAFE_INTEGER`, see [`docs/SCHEMA.md`](SCHEMA.md)) carries `currentRevision` + `maxPlanRevision` — a different spelling for the same idea. It shipped first and downstream parsers already bind to it, so it was deliberately left alone rather than renamed. Only the mismatch pair crosses the `/ws` error-context allowlist; the exhaustion details stay daemon-side.

Clients get the token from the `planRevision` returned by `moe.submit_plan` (see above) or from the task record in `STATE_SNAPSHOT`/`TASK_UPDATED`. Send back the revision that was **rendered and reviewed**, never a newer value re-read from a cache.

End-to-end behaviour across both IDEs — a human reproduction checklist, the recovery paths, and what this deliberately does *not* fence — is in [`docs/PLAN_APPROVAL_FRESHNESS.md`](PLAN_APPROVAL_FRESHNESS.md).

### Account edits for Claude and Codex

JetBrains and VS Code use these messages to edit the machine's account lists. The daemon chooses the list by provider on add and by account ID on subsequent edits. Both lists use the same switch percentage. The daemon broadcasts `ACCOUNTS_UPDATED` after an edit and returns `ERROR` on failure.

```typescript
{ type: 'ADD_ACCOUNT', payload?: { label?: string, provider?: 'claude' | 'codex' } }                       // the sender also gets { type: 'ACCOUNT_ADDED', payload: { accountId } }
{ type: 'REMOVE_ACCOUNT', payload: { accountId: string } }                  // unregisters only; the folder and its login stay
{ type: 'MOVE_ACCOUNT', payload: { accountId: string, offset: -1 | 1 } }
{ type: 'RENAME_ACCOUNT', payload: { accountId: string, label: string } }
{ type: 'SET_ACCOUNT_SWITCH_PERCENT', payload: { switchAtPercent: number } } // whole number, 1–100
```

The IDE runs sign-in, check and sign-out through the `accounts` CLI in a terminal tab using the node and script paths in `accountRotation.cli`.

`ACCOUNTS_UPDATED { payload: AccountRotationView }` is broadcast whenever the view changes. That covers a lease or report, an edit, a sign-in through the CLI, another daemon writing usage, and a window resetting with time (a 2-second watch). `STATE_SNAPSHOT` carries the same view as `accountRotation`. The shape is in `docs/SCHEMA.md`.

### `GET_METRICS` → `METRICS`

Dashboard query for per-epic + project-wide metrics.

**Request:**
```typescript
{ type: 'GET_METRICS', payload?: { epicId?: string, sinceIso?: string } }
```

**Response:**
```typescript
{
  type: 'METRICS',
  payload: {
    firstPassApprovalPct?: number,     // omitted when no delivered tasks (list_metrics Notes)
    avgWallClockMs?: number,           // omitted when no delivered tasks have wall-clock data
    avgReopenCount?: number,           // omitted on empty task set
    totalCompleted?: number,           // delivered tasks (list_metrics doneCount)
    perEpic: Array<{
      epicId: string,
      epicTitle?: string,
      completed: number,               // delivered tasks in this epic
      avgReopenCount?: number,
      avgWallClockMs?: number
    }>
  }
}
```

`sinceIso` must be a parseable ISO 8601 timestamp or the server returns `{ type: 'ERROR', message: 'GET_METRICS sinceIso must be ISO 8601' }`. Optional aggregate fields stay `undefined` (not zero) when nothing has happened yet, so the UI can render empty-state cells.

### `AGENT_TOOL_EVENT` (one-way)

Fire-and-forget telemetry emitted by `@moe/claude-plugin`'s `PostToolUse` hook. The daemon writes one `AGENT_TOOL_EVENT` activity-log entry per message and does not respond.

**Message:**
```typescript
{
  type: 'AGENT_TOOL_EVENT',
  payload: {
    workerId?: string,   // defaults to "unknown"
    tool?: string,       // defaults to "unknown"
    args?: unknown,      // currently ignored by the daemon
    result?: unknown,    // currently ignored by the daemon
    durationMs?: number
  }
}
```
