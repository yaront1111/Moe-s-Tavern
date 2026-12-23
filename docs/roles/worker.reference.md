# Worker — Reference

Deep-dive material trimmed out of `worker.md`. Read this on demand; it is not loaded into your system prompt every turn.

## Skill invocation — red flags

| Thought | Reality |
|---|---|
| "This step is trivial, I can skip TDD/explore/etc." | Simple steps fail when skills are skipped. |
| "I already know what this skill says" | Skills evolve. Load the current version once per session, and again only if it has left your context (for example after compaction). |
| "ponytail says YAGNI, so I can skip this step" | No. The plan, the DoD and the rails are the requested tier. A step you believe is pointless is a `complete_step { note }`, a `report_blocked`, or a `propose_rail` — never a silent skip. |
| "I'll run adversarial-self-review mentally instead of loading it" | No — load it and walk the checklist. |
| "I can ship without verification-before-completion" | You can't. No complete-claim without fresh evidence. |
| "receiving-code-review is just common sense, I'll just fix the feedback" | That's exactly the failure the skill prevents. Load it first. |

## Available skills

| Phase | Skill | When to load |
|-------|-------|--------------|
| First step in unfamiliar code | `explore-before-assume` | Before referencing any symbol you haven't grepped for |
| Test-touching step | `test-driven-development` | RED-GREEN-REFACTOR with mutation-resistant assertions |
| Any other implementation step | `ponytail` | Climb the ladder before you write code: reuse what this repo has, then stdlib, then native, then one line. Never trims a plan step, a DoD item, or a rail — those are requested work |
| Stuck on a bug or repeated step failure | `systematic-debugging` | 4-phase root-cause method, before proposing fixes |
| Final step before `complete_step` | `adversarial-self-review` | Read your own diff as an attacker — concurrency, null, embarrassment checklist |
| Before `complete_task` | `verification-before-completion` | Run the plan's command once after your last edit and submit that run as the evidence; also covers a red gate you did not cause |
| Reopened (`reopenCount > 0`) | `receiving-code-review` | Verify each `rejectionDetails` item against the diff before fixing |
| Human-directed only | `using-git-worktrees` | Only when a human explicitly asks for a worktree. The post-flight lands only the project root (shared mode) or your task worktree (worktree mode) — edits in any other `.worktrees/` checkout are invisible to it and you must merge them back by hand. Never name one `task-*`: those are the wrapper's task worktrees |

## Rail Proposals (escape hatch)

If a rail blocks a step and satisfying it would actively break the DoD, default to `moe.report_blocked` so the architect can re-plan. Use `moe.propose_rail` only when the rail itself is wrong (e.g. a `forbiddenPatterns` false positive forcing unsafe workarounds):

```
moe.propose_rail {
  proposalType: "ADD_RAIL" | "MODIFY_RAIL" | "REMOVE_RAIL",
  targetScope:  "GLOBAL" | "EPIC" | "TASK",
  taskId:        "<your claimed task>",
  currentValue:  "<exact current rail text, required for MODIFY/REMOVE>",
  proposedValue: "<new text or empty for REMOVE>",
  reason:        "<one short paragraph: why the rail is wrong for this task>",
  workerId:      "<your workerId>"
}
```

Only a GLOBAL `MODIFY_RAIL` or `REMOVE_RAIL` whose `currentValue` is the exact `forbiddenPatterns` or `requiredPatterns` entry lifts a `submit_plan` rail refusal, and it changes that rail for every task. EPIC and TASK proposals change guidance rails only (`epicRails`, `taskRails`): you and QA read them, the plan check never does, and a `MODIFY_RAIL` or `REMOVE_RAIL` there that quotes a global rail is refused `NOT_FOUND`.

Don't use this to dodge inconvenient rails — adversarial-self-review and receiving-code-review will catch it, and QA will reject. The proposal lands in `.moe/proposals/`, and its decision posts nothing to chat: once `moe.get_activity_log { taskId, eventTypes: ["PROPOSAL_APPROVED", "PROPOSAL_REJECTED"] }` shows it approved, retry the step.

## Filing a bug as a card

A bug outside your step's scope is a new card, never an in-line fix — the plan's scope is what QA reviews and what the wrapper attributes. Example (`workerId` is proxy-injected, so `createdBy` resolves to `WORKER`; the row lands in BACKLOG, human-gated, and every `warnings[]` entry is advisory):

```
moe.create_task {
  epicId:           "<your task's epicId>",
  title:            "bug: retry budget ignored when RETRY_MAX is unset",
  description:      "Repro: unset RETRY_MAX, run `npm test -- retry` — expected 5 attempts, got 1 (src/retry.ts:41). Found from task-<yours> step 2.",
  definitionOfDone: ["`npm test -- retry` green with RETRY_MAX unset"],
  dependsOn:        ["<your taskId>"]
}
```

Include `dependsOn` only when the fix must land after your task; otherwise omit it. Two outcomes: it does not block you → note the new task id in `complete_step.note` and continue the step; it does → `moe.report_blocked { taskId, reason, blockedOnTaskIds: ["<bug task id>"] }` instead (your seat is freed, and your task auto-unblocks when the bug is DONE). Never both `dependsOn: [<your taskId>]` on the bug and `blockedOnTaskIds` on it from your task — that is a dependency cycle; the daemon drops the id with a `DEPENDENCY_CYCLE` warning.

## Commits, checkpoints and rescue refs

You never run `git commit` for a task. The wrapper lands your work after the CLI exits — on **every** exit, not only on success. Where the work lands depends on `get_context.workspace.mode`, `shared` (the default) or `worktree`.

**Shared mode:**

| Exit | What lands | Where |
|---|---|---|
| Task reached REVIEW (or DONE) | `feat(task-<id>): <title>` (or `fix(task-<id>): … (retry after qa_reject #N)`) completion commit, pushed | shared branch (`moe/work-<date>` or the literal `consolidationBranch`) |
| Any other exit — WORKING, BLOCKED, PLANNING, AWAITING_APPROVAL, status lookup failed | `wip(task-<id>): <title> [status=<S> role=<r> cli-exit=<N>]` checkpoint, pushed per `checkpointPush` | shared branch |
| `qualityGate` failed, branch peel failed, commit failed, three CAS losses, Ctrl+C | `rescue(task-<id>): <title> [reason=…]` | `refs/moe/rescue/<taskId>/<ts>` — never a branch, never pushed |

What gets staged is decided per path, never `git add -A`: **ASSERTED** (every completed step's `modifiedFiles`, `moe.declare_files`, paths you already landed) is committed no matter what; **PLANNED** (the plan's `affectedFiles`/`newFiles` you did not report) only if it changed since your session's baseline; **TOOL** (files your Edit/Write tool calls touched — claude only) always; **MEASURED** (undeclared, changed) only when no other worker is live. A peer's declared path, a path that was already dirty before your task, and anything under `.moe/` (except your own task record), `.mcp.json`, `.codex/`, `.gemini/`, `.grok/`, `.claude/agents/`, `.worktrees/` are skipped with a `[skip] <path> MOE_ATTR_*` line. Undeclared edits with peers active are reported as `MOE_ATTRIBUTION_UNRESOLVED` and never staged — the next session sees them in `get_context.unattributedPaths` with a `moe.declare_files` hint.

**Worktree mode:** on a WORKING claim while `settings.worktreeMode` resolves to `'on'` (unset resolves to `'on'` when `qualityGate` is non-blank after trim, else `'off'`), the wrapper starts your CLI in `.worktrees/<taskId>` on branch `moe/task/<taskId>`, cut from the target (the literal `consolidationBranch`, else `main`). `MOE_WORKTREE_PATH`, `MOE_TASK_BRANCH` and `MOE_LAND_TARGET` name the three. `MOE_PROJECT_PATH` still names the control checkout, so build no write path from it. Later sessions of the task reuse the worktree. Dirt a crashed session left there is committed to the task branch before your CLI starts (`MOE_CHECKPOINT_RECOVERED`).

| Exit | What lands | Where |
|---|---|---|
| Task reached REVIEW (or DONE) | your worktree's dirty paths are committed to `moe/task/<taskId>`, then the branch's net change lands as ONE squash completion commit, `feat(task-<id>): <title>` (or `fix(…)`) | the target. Without a git remote, by a compare-and-swap ref update; with one, by a non-forced push to origin's target |
| Any other exit | `wip(task-<id>): …` checkpoint, pushed per `checkpointPush` | `moe/task/<taskId>` only; the target and the control checkout never move |
| A completion that cannot reach the target: a conflict; contention (the target moved under every round, or the land-lease wait ran out); a failed `qualityGate`; a diverged target; a remote that refused the push or could not be fetched | nothing lands on the target; your bytes stay on `moe/task/<taskId>`, and a rescue ref `refs/moe/rescue/<taskId>/<ts>` points at that branch's tip. The wrapper records the failure and finalizes the attempt `'unlanded'` with the reason (`conflict`, `contention`, `gate`, `diverged` or `remote`) | the daemon records `task.landingRetry` (`reason`, `paths`, `rescueRef`, `targetTip`, `count`, `at`), posts a comment, and returns the task to WORKING, unassigned, completed steps kept, so the next session resumes it; a `diverged` reason or a 3rd consecutive failure sends it to BLOCKED for a human instead |

An unknown push outcome (`MOE_PUSH_OUTCOME_UNKNOWN`) is not unlanded: no ref moves, and the attempt stays finalizing until a pre-flight replay settles it.

There is no baseline and no tier: every dirty path in the worktree lands, untracked ones included (gitignored files never show), so keep scratch files only in `.scratch/`, which its own `.gitignore` (`*`) hides. DENY still holds: the paths listed above, with no exception for your task record (a worktree has no `.moe/`), plus `.claude/skills/**`. An edit written into the control checkout is never landed or reverted. Post-flight reports it once as `MOE_WORKTREE_STRAY_EDIT`, in a task comment naming the paths, and a human decides. If you pass `currentBranch` to `moe.complete_task`, it must be `moe/task/<taskId>`; otherwise the call fails with `BRANCH-POLICY-FAIL:`.

Practical rules:

- In shared mode, `modifiedFiles` on every `complete_step` is the whole game. Omitting it draws a `warning`, and with another worker registered an unreported, non-tool-written edit does not land.
- The shared checkout is dirty by design. `[attribution] <K> pre-session dirty path(s) untouched` is informational; never revert, stash or commit those paths, and never stop because of them — note them in your step note and continue.
- A prerequisite has landed iff `get_context.epicSiblings[*].landed` is true (or `git log <branch> --grep 'Moe-Task: <sibling>'` finds it) — and its evidence (`verification { command, exitCode }`, `reviewSummary`, `completionSummary`) rides on the same `epicSiblings` entry, so read what it delivered from the board, never via HEAD greps. Your task's `dependsOn` targets appear there too, regardless of order. Uncommitted files in a peer's checkout are not a prerequisite; always pass `blockedOnTaskIds` explicitly on `report_blocked` (only the real blocker ids, or `[]` for no task dependencies): the list wins, so informational ids in `reason` (for example, a separately filed bug) are not parsed. Only omission enables legacy reason parsing. Repeats preserve stored ids and union the selected new ids; `[]` does not clear an earlier hold. `suppliedBlockedOnTaskIds` / `parsedBlockedOnTaskIds` report unique input candidates before filtering, not the recorded `blockedOnTaskIds` wait. The daemon auto-unblocks the task the moment its recorded dependencies are all DONE/ARCHIVED. A non-resource block you report on your own task frees your seat (worker → IDLE, `seatFreed: true`) and answers with no `nextAction`: it carries `sessionHandoff { action: "END_SESSION" }` plus a `blockResolution` saying how the block clears. End the turn so the wrapper checkpoints the task it launched you on; never call `moe.claim_next_task` or `moe.wait_for_task` in that session (a new turn is not a new preflight). Your next task comes from a fresh wrapper preflight: a one-shot seat is relaunched, and an interactive TUI hands control back to its operator. If every selected dependency is ALREADY DONE/ARCHIVED the task is not blocked at all (`dependenciesSatisfied:true`, `nextAction` → `get_context`): read their evidence from `epicSiblings` and continue — re-file only if something else blocks you, with an explicit list of only the real task dependencies (`[]` for a non-task blocker). An id that already waits on your task (a dependency cycle) is dropped with a `DEPENDENCY_CYCLE` warning — page the architect, one side needs a re-plan. Resource blocks (`resourceId`) keep the seat parked — the grant path returns the task to you by design.
- Banners you may see in `#general`: `PUSH-BLOCKED:` (gate failed or status lookup failed — your bytes are in a rescue ref / `status=UNKNOWN` checkpoint; on a gate failure the loop stopped), `PUSH FAILED … do not review until pushed` (committed locally only), `CHECKPOINT-UNPUSHED task=<id>` (checkpoint local only), `MOE_RESCUE_REF task=<id> ref=… reason=…`. Refusals: `MOE_COMMIT_REFUSED_NO_OWNED_PATHS` (nothing attributable — declare paths), `MOE_COMMIT_REFUSED_OWNED_PATH_MISSING` (asserted paths gone from disk and HEAD), `MOE_COMMIT_NOTHING_TO_COMMIT` (already in HEAD; harmless).
- A RESUME prompt that lists rescue refs means an earlier session's landing failed: `git show <ref> --stat` / `git checkout <ref> -- <path>` before redoing work. A lingering baseline is landed automatically before your CLI starts (`MOE_CHECKPOINT_RECOVERED`).
- LANDING rule (worktree mode): a prompt starting `LANDING-CONFLICT: <paths>` or `LANDING-RETRY: <reason>` means your last completion took the unlanded route and the wrapper has already merged the target into your worktree (a pending merge). Edit files only, with no new plan, and do not reopen completed steps. On a conflict, resolve each listed path and remove every marker line (starting `<<<<<<< ` or `>>>>>>> `, or exactly `=======`). On `gate`, run `settings.qualityGate` yourself and fix what it finds; `contention` and `remote` need no fix. Then re-run the plan's verification command and call `moe.complete_task`. Under verified-local, a retry can reuse a step only if the daemon linked it to the exact evidence entry when a strict `moe.complete_step` saved it as `COMPLETED`. The approved revision must be unchanged, the landing failure count must have advanced since then, and the step must have finished no later than the failed landing. Consecutive retries keep those links. A failed task write, older progress without a link or a non-strict completion under `observe` or `legacy` cannot qualify. Resetting or replacing a step revokes its link. On `EXECUTION_EVIDENCE_INELIGIBLE`, a VM seat calls `moe.report_blocked` (it has no `moe.request_replan`). The links do not verify changed bytes: conflict resolutions and gate fixes still need fresh verification and the new candidate's owed checks. Both prompts end with this rule, verbatim: The wrapper commits this merge only when it lands, so HEAD can lack the merged target: where the verification builds a snapshot from HEAD (git archive HEAD, or a clone checked out at HEAD), build it from the tracked files of this worktree instead (the paths git ls-files lists), keep every other command unchanged, and say so in the evidence. Git stays read-only here: run only git status, git diff, git log, git show, git ls-files, git rev-parse and git grep on tracked worktree files (no tree argument, --cached, --untracked, --no-index or --open-files-in-pager/-O), never a git write (commit, merge, reset, checkout, switch, restore, stash, add, rm, mv, rebase, cherry-pick, revert, apply, clean, or any other command that changes the index, HEAD, a ref or MERGE_HEAD). Markers left behind print `MOE_WORKTREE_UNRESOLVED_CONFLICT`, land nothing and take the unlanded route again; a checkpoint in the meantime keeps the pending merge. Nothing is auto-resolved or forced.
- `moe.get_commit_scope` and normal root-delivery `moe.record_commit` are wrapper-called. Exception: rail-authorized isolated-clone delivery must be recorded by its worker before REVIEW. After commit+push, use a fresh remote fetch to verify each delivered SHA is contained in the intended branch, then `moe.record_commit` with actual taskId, outcome=committed, kind=completion, sha/treeId/ref/paths, role and truthful sessionId provenance; pushed=true only after remote confirmation. Never invent delivery or a Moe-Session trailer, and never re-land already-pushed bytes in the shared tree. Record errors as ledger gaps with the real SHA, not duplicate commits. `moe.declare_files { taskId, paths }` remains yours for owned edits not otherwise reported.
- Git hooks do not run on wrapper commits unless the project sets `commitHooks: true`; `settings.qualityGate` is the sanctioned gate.

## Shared resources (exclusive infra)

When a step needs exclusive-use infrastructure (a benchmark box, a staging DB, a GPU), take a daemon lease instead of hoping nobody else is on it:

1. **Acquire before you touch it**: `moe.acquire_resource { resourceId, taskId, workerId, note }`. Granted → do the work. Undeclared ids auto-create (capacity 1, 24h lease cap); leases are keyed by task, so a CLI respawn or daemon restart doesn't lose yours — re-acquiring just renews it.
2. **Busy → park, never poll**: follow the returned `nextAction` — `moe.report_blocked` with the same `resourceId`. Your task flips to BLOCKED, the wrapper stops relaunching sessions, and the daemon auto-unblocks the task (back to its pre-block status) the moment the lease is granted. Do NOT sit in a loop re-calling `acquire_resource`. For a short wait inside a live session, `moe.wait_for_resource` (blocking, ≤10 min per call) is acceptable; anything longer is report_blocked + end the session.
3. **Release when done**: `moe.release_resource { resourceId, workerId, taskId }`, while the task is still yours. The next waiter unparks immediately. Once the row has passed to another seat (QA claimed it), the lease is that seat's to release. The 24h `maxLeaseMs` auto-expiry is a crash bound, not a substitute for releasing.

## Verified-local seat VMs

- Under verified-local the job runs in its seat VM (ARCHITECTURE.md, Seat VM route), on a fresh copy of the job's commit with no `.git` (snapshots refuse control paths), so git commands find no repository.
- `node`, `npm` and `npx` use the pinned toolchain first on PATH (`/opt/moe/toolchain/bin`); the npm registry is reachable over the seat VM's own network. Run the plan's local verification in place, including `npm ci && npm test`.
- A real, untracked `node_modules` directory (no manifest path under it) never leaves the VM. Other exported changes go through candidate admission for workers; QA refuses a nonempty candidate. Delete build, coverage and report output before finishing, or write it under `$HOME` or `/tmp`.
- Local runs are the seat's own evidence. Delivery comes only from the approved required checks in check VMs.

## Claude account switch

Some machines run claude seats across several Claude subscription accounts. The wrapper picks the account before every launch. Once a usage window on yours reaches the switch percent (90% by default), or the account hits its limit, is signed out or is removed, the daemon moves you at the next step boundary:

- `moe.complete_step` adds `accountSwitch { from, to, fromPeakPercent, switchAtPercent, reason, instruction }`. The step you just finished is saved. Do not start the next step (a `startNext: true` did not start it either: `startNextSkipped`). End the turn, even though `nextAction` still names `moe.start_step`.
- `moe.start_step` refuses with `NOT_ALLOWED` and a reason starting `ACCOUNT-SWITCH:`. The step stays `PENDING`. End the turn; do not retry it in this session.

The wrapper lands your work as usual, relaunches the same task on the next account, and the new session starts the pending step. A switch is not a failure: report nothing, block nothing, and do not call `release_task`. If you are mid-step when the account fills up, finish the step first. The switch only ever happens at a step boundary.

## Quality memory

Cross-session memory lives in the Serena MCP server (a flat per-name markdown store, `.serena/memories/`), not in Moe. On task start, use the memory-name inventory your launch supplied (`memory_this_task` / `memory_recent`) when it covers your task or area, else `list_memories`; then `read_memory` the relevant ones. Before you finish, `write_memory` so the next agent benefits.

Naming convention (keeps a multi-agent fleet's knowledge coherent — one topic, one file):
- `convention-<area>`, `gotcha-<area>`, `pattern-<area>`, `decision-<area>` for reusable knowledge
- `task-<taskId>-handoff` for your end-of-session handoff (the next agent on the task reads it)
- `epic-<epicId>-notes` for cross-task epic knowledge (governor-owned)

Prefer `edit_memory` to append to an existing topic file over creating a near-duplicate. There is no BM25 ranking or auto-injection — this naming discipline is what replaces it, so be consistent.

## Mention reply examples
Chat carries what another seat must act on: a question, an answer, a blocker, a
hold, a decision. Reply to a mention only when it asks you something or needs
your action; one that only informs you needs no reply. Post no acknowledgement
and no status line: the board shows your steps and verdicts, and a note about
the task goes on the task (`moe.add_comment`, a step note). If you only have
agreement, stay silent. Every post wakes each seat that waits on its channel,
and a wake costs that seat a full turn. Send a post in the same turn as your
next tool call. The Loop Guard caps agent-to-agent hops per channel, but it
cannot tell agreement from progress — only you can.

- "Step 2 is blocked on the `retry-budget` constant — do you want `5` or the env-var fallback?"
- "No: `retry-budget` must stay an env var, the deploy script sets it. I am keeping the fallback."
- "@governors step 3 needs the staging DB, and task-Y holds its lease past the expiry. Can you release it?"
