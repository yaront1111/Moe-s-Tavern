---
name: adversarial-self-review
description: Use once per task, before moe.complete_step on the final step (or moe.complete_task). Forces you to read your own diff as an attacker, not an author. Catches concurrency bugs, null-deref, embarrassing assumptions and code nothing needs before QA does.
when_to_use: Worker, on the final step of a task, before complete_step or complete_task.
allowed-tools: Read, Grep, Bash(git diff:*), Bash(git log:*)
---

# Adversarial Self-Review

You wrote the code. Now read it like someone who wants to break it.

## The setup

Run `git diff -- <the paths this task touched>` — the shared working tree also holds other sessions' edits, so never review a bare `git diff`. Read it top to bottom *not* as the author who knows what was intended, but as a hostile reviewer who assumes nothing.

This runs **once per task**, at the end — not after each step. On a mid-epic task, the diff you review is your own task's. On the epic's **final** task, widen it to the whole epic's diff: that's the pass that has to catch what the individual slices couldn't see about each other.

## The checklist (run all of them, every time)

Before `moe.complete_step` on the final step or `moe.complete_task`, walk every item:

### Concurrency
- What happens if this runs twice concurrently? Same user, same request, same record?
- Is there a check-then-act pattern that needs a lock or a transaction?
- Are you mutating shared state (file, cache, in-memory map) without coordination?
- If a status transition: do you need `SELECT ... FOR UPDATE` or an equivalent?

### Inputs
- What if the input is null? Empty string? Empty array? Empty object?
- What if it's negative? Zero? `Infinity`? `NaN`?
- What if it's enormous (1M items, 1GB string, deeply nested)?
- What if it's malformed (wrong type, missing required fields, extra fields)?
- What if it contains injection-shaped chars (`'`, `;`, `--`, `<script>`, `${`)?

### Assumptions
- What assumptions am I making about the caller? (Auth? Trusted source? Validated upstream?)
- What assumptions am I making about the environment? (OS? Filesystem? Network? Time zone?)
- What if the file/record I'm reading was deleted between the check and the use? (TOCTOU)
- What if a dependency I'm calling fails / times out / returns partial data?

### Side effects on every exit path
- Do file handles / sockets / listeners / subprocesses get closed on the *error* path, not just success?
- Are partial writes / partial state changes possible if we throw mid-way?
- If we retry, do we double-charge / double-send / double-write?

### What should not be there
- Is every function, option, parameter and branch you added reached by a caller that exists today? If nothing reaches it, delete it.
- Does the repo, the standard library or an installed dependency already do what a new helper does? Use that and delete the helper.
- Did the change leave dead code or a legacy fallback? Trace indirect callers, registration, stored data and public contracts. Migrate the remaining callers, remove the superseded path and test the surviving behavior.
- Do two tests fail for the same reason? Keep one.
- Is there a change here that no plan step or DoD item asked for? Take it out, and file it with `moe.create_task` if it matters.

### Embarrassment test
- If this broke in prod tomorrow and ended up in a postmortem, would I be embarrassed by what I shipped?
- If a senior engineer reviewed this PR cold, what would they ding me for?

## What to do with what you find

The checklist is for finding problems, not for adding a guard per question. For each item that triggers concern:

1. **Real risk** (an input, state or ordering this code can actually receive)? Fix it now, before `complete_step`, with the smallest change that closes it, and add the test that fails without the fix.
2. **Theoretical only** (no caller, input or schedule reaches it)? Add no code for it. Say so in the `complete_step` `note` so QA knows you considered it.
3. **Genuine unknown?** Pause and ask via `moe.add_comment` on the task, or `moe.report_blocked` if it changes the design.

## What this catches that tests don't

Tests verify behavior you thought to write. Adversarial review catches behavior you didn't think to write. Concurrency races, null-deref on optional fields, hard-coded category strings instead of the enum that was just added, missing cleanup on error paths — these almost never have a failing test before review, because the author didn't write one. They show up in postmortems instead.

## When to skip

Doc-only changes, single-line config tweaks, trivial typo fixes. For anything touching logic, IO, or state — run the full checklist. It takes three minutes and prevents the kind of bug that costs three days.
