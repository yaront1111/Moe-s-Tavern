# Prompt caching for Claude and Codex

Moe's shared PowerShell and Bash launchers preserve prompt prefixes for **both Claude Code and Codex**, across every project using these launchers. The default policy is `strict`. This is CLI integration: Moe does not currently own an Anthropic Messages or OpenAI Responses API client. Each provider CLI owns API cache controls, retention, model eligibility and billing.

## What the launchers enforce

- Stable role instructions stay in the system instructions. Task ids, worker identity, task context, inbox messages, known issues and team context travel separately.
- Codex receives private stable `model_instructions_file` instructions. Its user message points to a private task-context file. The shared project fallback is role-neutral so another role cannot replace the current seat's role or task context.
- Claude keeps `--exclude-dynamic-system-prompt-sections` enabled. On Windows, quoted or large user prompts use a private context file instead of overflowing into the system prompt. Bash sends the user prompt directly.
- Claude preflight rejects known cache-disable environment variables, including model-specific `DISABLE_PROMPT_CACHING_*`, and `MOE_NO_DYNAMIC_PROMPT_EXCLUDE`. It checks user, project, local, local managed settings and command-line `--settings`. Unreadable or malformed settings fail the preflight without printing their contents. Remote managed policy and gateways remain outside this local check.
- Explicit `MOE_PROMPT_CACHE_MODE=inherit` lets the operator use provider controls without this refusal. Prompt separation and usage reporting remain enabled. Invalid mode values fail; there is no automatic fallback from strict to inherit.

These guarantees concern prompt construction and known local controls. They do **not** require a cache hit on a cold request, force unsupported OpenAI configuration fields, or assert that a custom provider/gateway forwards cache controls correctly. A missing helper fails startup rather than silently dropping the policy.

## Measuring cache reuse

Claude headless runs report cumulative result usage; Codex `-CodexExec` / `--codex-exec` runs report each completed turn through `--json`. Example:

```text
[prompt-cache] provider=claude input=2000 read=900 write=1000 uncached=100 hit=45.0% output=100 reasoning=unknown total=2100
[prompt-cache] provider=codex input=1000 read=900 write=unknown uncached=100 hit=90.0% output=100 reasoning=unknown total=1100
```

`hit` is the fraction of input tokens served from cache, not a percentage bill saving. Anthropic's input, cache-read and cache-write counters are disjoint; Codex cached input is included in its input total. Missing or invalid counters produce `usage=unknown`, never a fabricated zero or successful hit. Codex does not expose a separate write counter in this event. Interactive runs keep the native CLI's usage displays; Moe does not infer cache hits from prompt size or file reads.

Cache entries can expire, models have minimum cacheable lengths, changes to early instructions/tool definitions invalidate later prefixes, and a cache write can cost more than ordinary input. No fixed dollar saving is assumed. Keep model, effort, tools and reusable context stable within a session. Repository files are cached as part of the conversation after the CLI reads them, not as an independent repository cache; changed files still need to be read normally.

## Per-launch usage receipts

The launchers collect diagnostic JSONL under `<project>/logs/moe-usage/`, one private file per Claude/Codex invocation. `MOE_USAGE_REPORTING=off` disables this collection. Files contain allowlisted identifiers, requested model/effort, reported provider model identities when available, provider outcome and token counters. They contain no prompts, code, tool output or credentials. The daemon remains the sole writer of `.moe/` runtime state.

Each launch starts with a pending unknown record so a crash or an interactive session cannot appear free. Final Claude result counters are cumulative for the session; assistant deltas are not added. Codex completed turns carry per-turn counters; an incomplete final turn remains unknown. Input and output form `totalTokens`; exposed reasoning is an output subset and is never added twice. Missing or invalid counters are null. Requested model/effort are configuration intent, not proof of the model that served the call.

Read the report from a source checkout or the installed plugin's scripts directory:

```powershell
node scripts/analyze-usage.mjs --project D:\path\to\project
node scripts/analyze-usage.mjs --project D:\path\to\project --json
```

The report groups raw usage by provider/task, keeps unattributed sessions separate, deduplicates identified receipts and reports incomplete/conflicting coverage. Codex stream coverage remains unconfirmed even after a completed turn: the stream could have been interrupted during a later turn. Task statuses and completion commits are board records, not independent delivery or QA proof. Interactive sessions do not expose usage through this stream path. Logs from a missing launcher, deleted files, other devices or unobserved sessions are outside coverage. Receipt collection errors produce a generic warning and do not change CLI exit status, attribution, verification or landing.

Use observed consumption across planning, implementation, review, repair and retries when assessing a task. These counters do not establish proportional subscription savings or a dollar bill. Model and effort defaults remain unchanged; cheaper routing requires separate task comparisons with the same quality gates.

In JSON, each `wholeTasks` row and each `unattributed` row has a `byRole` breakdown of deduplicated usage, with unassigned or ambiguous observations grouped under `role: null`. `diagnosticTools` is record-only: it counts task-bound toolbox invocations by exact tool identity and sums each run's wall time separately from model tokens and launches. An unknown store or unknown duration is not zero; a readable empty store is a known zero.

## Retention and API migration

The launchers default `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` to `1h` for Claude launches. The API offers only `5m` or `1h`; Claude Code 2.1.242 and later honour the variables, older versions ignore them. A value already present in the operator's environment wins, and `FORCE_PROMPT_CACHING_5M=1` overrides both. The hour costs more on cache writes but keeps the prefix warm through long tool calls (Gradle, full vitest, postflight) and usage-limit backoffs that outlast five minutes. The launchers also default `CLAUDE_CODE_AUTO_COMPACT_WINDOW` per role for Claude launches: worker `300000`, qa `500000`, architect and governor `600000`. Models with a native 1M window otherwise compact at about 967K tokens, and a long session re-reads that context on every turn (fleet transcripts showed 700-1300 turns at 500-950K). A flat 300K made architects compact every ~116 turns and QA compact mid-review (fleet audit 2026-10-09), while a worker's state lives on the board; compaction fires about 32K under the window. A value already in the operator's environment wins. The `moe-compaction-keeper` mod (`scripts/mods/`, loaded through `CLAUDE_CODE_PLUGIN_DIRS`, off with `MOE_DISABLE_COMPACTION_KEEPER=1`) adds Moe-aware summary instructions and a task snapshot from `.moe/` to every compaction of a seat. There is no documented Codex CLI `prompt_cache_key` configuration in the checked reference, so Moe does not invent one.

A future direct API transport must add provider-specific request construction and usage tests at that transport boundary. Anthropic `cache_control` and OpenAI caching fields are API request fields, not interchangeable CLI flags. This implementation does not migrate authentication or billing to the API.

References checked 2026-09-19: [Claude Code caching](https://code.claude.com/docs/en/prompt-caching), [Anthropic API caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [OpenAI API caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference), [Codex non-interactive output](https://learn.chatgpt.com/docs/non-interactive-mode).

## Distribution and checks

JetBrains and VS Code package the `scripts/prompt-cache*.mjs`, `scripts/usage-*.mjs` and `scripts/analyze-usage.mjs` helpers alongside both agent wrappers. A plugin update and new launcher process are required for projects using an older installed copy. Updating this checkout alone does not establish activation in existing IDE sessions. Source launches use the updated scripts directly. No per-project `.moe/project.json` migration is needed.

```powershell
node --test scripts/tests/prompt-cache.test.mjs scripts/tests/prompt-cache-launcher.test.mjs scripts/tests/taskless-handoff.test.mjs
```

Tests execute real launcher sections in Bash, Windows PowerShell 5.1 and PowerShell 7, exercise usage streams with local subprocesses, and verify provider exit codes and exact context bytes. They do not make billable model requests or establish live cache hit rates.
