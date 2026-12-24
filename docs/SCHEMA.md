# Moe - Data Schema

## Overview

All Moe state is stored in JSON files within the `.moe/` folder. This document defines the canonical schema for each entity.

Implementation notes (current):
- This schema matches `packages/moe-daemon/src/types/schema.ts`.
- Rails enforcement in the daemon checks `forbiddenPatterns`, `requiredPatterns`, `epicRails`, and `taskRails`. Other rail fields are informational for now.

---

## Entity Relationship Diagram

```
┌─────────────┐
│   Project   │
│             │
│ globalRails │
└──────┬──────┘
       │ 1:many
       ▼
┌─────────────┐       ┌─────────────┐
│    Epic     │──────▶│  Channel    │◀──────┐
│             │ auto  │             │ auto  │
│ epicRails   │       │ messages[]  │       │
└──────┬──────┘       └─────────────┘       │
       │ 1:many                             │
       ▼                                    │
┌─────────────┐       ┌─────────────┐       │
│    Task     │ ◀───▶ │   Worker    │       │
│             │       │             │       │
│ taskRails   │       │ chatCursors │       │
│ plan        │       │   branch    │       │
│ status      │───────┘   teamId    │       │
└──────┬──────┘       └──────┬──────┘       │
       │ auto                │              │
       └─────────────────────┼──────────────┘
                             ▼
                      ┌─────────────┐
                      │    Team     │
                      │   role      │
                      │   members   │
                      └─────────────┘
```

---

## Project

**File:** `.moe/project.json`

```typescript
interface Project {
  // Identity
  id: string;                    // "proj-abc123" (uuid prefix)
  name: string;                  // "My App"
  rootPath: string;              // "/Users/dev/my-app"
  
  // Global Rails (apply to all tasks)
  globalRails: GlobalRails;
  
  // Settings
  settings: ProjectSettings;
  
  // Timestamps
  createdAt: string;             // ISO 8601
  updatedAt: string;             // ISO 8601
}

interface GlobalRails {
  // Tech stack requirements
  techStack: string[];           // ["TypeScript", "React", "Tailwind"]
  
  // Patterns to avoid
  forbiddenPatterns: string[];   // ["No any types", "No console.log"]
  
  // Patterns to enforce
  requiredPatterns: string[];    // ["All functions must have return types"]
  
  // Code style
  formatting: string;            // "Prettier with project config"
  
  // Testing requirements
  testing: string;               // "Vitest for unit, Playwright for e2e"
  
  // Custom rules (freeform)
  customRules: string[];
}

interface ProjectSettings {
  // Approval mode
  approvalMode: 'CONTROL' | 'SPEED' | 'TURBO';

  // Speed mode delay (ms)
  speedModeDelayMs: number;      // default: 2000

  // Auto-create branch on task start
  autoCreateBranch: boolean;     // default: true

  // Branch naming pattern
  branchPattern: string;         // default: "moe/{epicId}/{taskId}"

  // Commit message pattern
  commitPattern: string;         // default: "feat({epicId}): {taskTitle}"

  // Master switch for the agent wrapper's land-on-every-exit post-flight
  // (the daemon writes no git state and never lands or pushes). true (default): a worker exit at REVIEW/DONE
  // makes a completion commit (feat|fix(task-<id>)) and pushes; any other
  // exit that holds a task (worker/architect/qa) makes a wip(task-<id>)
  // checkpoint; gate/peel/commit failures and Ctrl+C teardown go to a rescue
  // ref under refs/moe/rescue/<taskId>/ (never pushed). Paths are attributed
  // per task (persisted baseline <gitdir>/moe/baseline/<taskId>.tsv +
  // moe.get_commit_scope), staged by :(literal) pathspec into a temp index
  // and landed with commit-tree + update-ref CAS — never `git add -A`, never
  // a bare `git commit`. Commits use the user's configured git identity; no
  // Claude/Codex attribution is added. false disables all three kinds.
  autoCommit?: boolean;          // default: true

  // wip(task-<id>) checkpoint commits on non-REVIEW exits (per-run opt-out
  // MOE_DISABLE_CHECKPOINT=1), and whether they are pushed to origin.
  checkpointCommits?: boolean;   // default: true
  checkpointPush?: boolean;      // default: true

  // Stage board records with the landing: own .moe/tasks/<id>.json always;
  // .moe/epics/*.json, .moe/project.json and non-live-peer task records when
  // changed this session. Live peers' task records are never staged.
  commitBoardState?: boolean;    // default: true

  // false: plumbing commits skip pre-commit/commit-msg hooks; qualityGate
  // is the sanctioned gate. true: completion hooks run with a private index
  // and detached HEAD; the exact validated tree/parent is published by CAS.
  // Hook failure, tree mutation, differing signing/author config, or unborn
  // HEAD refuses landing with rescue; checkpoints and rescues stay plumbing.
  commitHooks?: boolean;         // default: false

  // Attribution policy for the post-flight (details in CONFIGURATION.md).
  attribution?: {
    undeclared?: 'solo' | 'never' | 'always'; // default 'solo': MEASURED paths only when no other worker is live; MOE_ATTRIBUTION=declared → 'never'
    contested?: 'skip-untouched' | 'commit' | 'skip'; // default 'skip-untouched': a path a contesting task is mid-step on (get_commit_scope editingTaskIds) is held as MOE_ATTR_CONTESTED_EDITING even with a witness; otherwise requires a supported Claude editing call and matching successful tool_result from this session, unless the path was clean at the session's pre-flight and every contesting task reports peerActive:false; otherwise MOE_ATTR_CONTESTED_UNTOUCHED. Reports remain ASSERTED. 'commit' records Moe-Contested trailers, one per path naming every contesting task; 'skip' → MOE_ATTR_CONTESTED
    exclude?: string[];                       // extra DENY prefixes (project-relative, no absolute/..); default []
  };

  // Optional shell command the worker wrapper runs before the completion
  // commit (e.g. "npm run lint && npx tsc --noEmit"). Non-zero exit sends the
  // work to a rescue ref instead of the branch, posts the failure to the task
  // and PUSH-BLOCKED to #general, and stops the worker loop. Empty/unset
  // disables. Per-run env override: MOE_DISABLE_QUALITY_GATE=1.
  qualityGate?: string;

  // When the gate runs. 'epicFinal' (default): only on the epic's final task
  // (get_context isEpicFinal: the epic's designated finalTaskId, else the highest
  // order among its non-ARCHIVED tasks) — verification stays concentrated and
  // mid-epic tasks stay lean. 'everyTask': every worker completion.
  qualityGateScope?: 'epicFinal' | 'everyTask';

  // Which execution profile governs tasks (packages/moe-daemon/src/delivery/executionProfile.ts).
  // Absent = 'legacy': today's behaviour. 'observe' changes no gate and never
  // weakens deliveryPolicy. 'verified-local' is refused EXECUTION_PROFILE_NOT_READY
  // until local isolation, trusted runner evidence and revision-bound delivery are
  // certified. Any other value is refused as invalid input, never read as the
  // default. See `executionPolicySnapshot` below. A change through the settings
  // path records one PROJECT_SETTINGS_UPDATED activity event (an observe, a refused
  // activate, or a rollback that keeps stored verified-local task snapshots and open
  // verified-local attempts strict); a hand edit of project.json records nothing.
  executionProfile?: 'legacy' | 'observe' | 'verified-local';

  // What moe.qa_approve requires before DONE (packages/moe-daemon/src/delivery/policy.ts).
  // Absent or null = 'legacy': for a legacy or observe task, the soft
  // NO-COMPLETION-COMMIT warning and no evidence refusal. Strict values refuse
  // approval with DELIVERY_EVIDENCE_MISSING
  // unless: 'local-branch' a completion commit is recorded for the review round;
  // 'remote-push' one recorded as pushed; 'merged-pull-request' / 'manual-artifact'
  // the approval attests a merged pull request / manual artifact. Under any
  // strict value, a qualityGate the wrapper runs for the task also needs a
  // runner-observed exit-0 CheckRun on the current candidate, and each approved
  // executionContract.requiredChecks definition its own (CQ-V01). A verified-local
  // task is refused EXECUTION_PROFILE_NOT_READY before policy selection only while
  // the daemon's held readiness is not ready. Once ready, its checks are judged
  // under every value, 'legacy' included (task-43088e9b). Any other value is
  // refused as invalid input, never read as the default.
  deliveryPolicy?: 'legacy' | 'local-branch' | 'remote-push' | 'merged-pull-request' | 'manual-artifact';

  // Human-approved isolated check environment ids (CQ-V04): the exact
  // CheckRun.environment values a runner reports, e.g. 'moe-local-vm-v1:<sha256>'.
  // Absent, null or [] approves none. Read live for verified-local tasks only, by
  // delivery/policy.ts and moe.record_check_dispatch admission
  // (CHECK_ENVIRONMENT_NOT_APPROVED), so removing an id revokes the evidence
  // recorded in it. At most 50 non-blank ids of at most 255 characters without
  // control characters; anything else is refused INVALID_INPUT where it is read.
  // Set in .moe/project.json only: a settings update refuses the key as unknown
  // and keeps the stored value, so the IDE never edits it.
  checkEnvironments?: string[];

  // Repair budgets for a failing required check of a verified-local task
  // (CQ-V05/V05b, delivery/repairPolicy.ts). Each an integer from 0 to 10;
  // defaults { maxCodeRepairs: 3, maxInfraRetries: 2 }. An unknown key or any
  // other shape is refused INVALID_INPUT, returned as
  // moe.record_check_observation's repairError. Legacy and observe tasks ignore
  // it. Set in .moe/project.json only, like checkEnvironments.
  repairPolicy?: { maxCodeRepairs?: number; maxInfraRetries?: number };

  // Owner-edited in .moe/project.json only; read live by readToolboxTrust.
  // Absent or null approves nothing. Invalid shapes are refused.
  // tool is a manifest tool or a patch recipe's kind (see RecipeDefinition).
  // reviewTaskId belongs only to an Excellence observer draft (exc- plus 60 hex) and
  // names the DONE task that qualified this identity. Without it, no trust.
  toolbox?: {
    approvals?: Array<{ project: string; tool: string; identity: string; reviewTaskId?: string }>;
    disabled?: string[];         // VM tool or shared command ids
  } | null;

  // Branch a worker is expected to be on when it calls moe.complete_task:
  // a literal branch name or a `*` glob (e.g. "moe/work-*", what the agent
  // wrappers peel onto). Case-sensitive, anchored at both ends. Empty/unset
  // disables the check; a completion that reports no currentBranch is never
  // blocked: its result carries a warning and #governors hears about it at
  // most once per 24 h. A literal value (no `*`) also doubles
  // as the wrapper's peel target instead of moe/work-<date>.
  consolidationBranch?: string;

  // WorktreeMode = 'off' | 'on'. 'on' runs each new WORKING claim in
  // <projectPath>/.worktrees/<taskId> on moe/task/<taskId>. Read once at
  // claim time and pinned on the attempt's workspaceMode. Absent resolves
  // (resolveWorktreeMode, state/validators.ts) to 'on' when qualityGate is
  // non-blank after trim, else 'off', so the default never lands a gate-less
  // project ungated; any other value is refused.
  worktreeMode?: WorktreeMode;

  // Plan-size thresholds enforced by moe.submit_plan: warn past the warn
  // values, hard-reject past the max values. Distinct files = union of
  // affectedFiles across all steps. maxTasksPerEpic is checked at
  // moe.create_task instead and is ADVISORY (exceeding it only warns).
  taskSizing?: {
    warnSteps?: number;          // default: 8
    maxSteps?: number;           // default: 12
    warnDistinctFiles?: number;  // default: 5
    maxDistinctFiles?: number;   // default: 10
    maxTasksPerEpic?: number;    // default: 40 — advisory per-epic task-count ceiling at
                                 // moe.create_task ("re-slice into sub-epics"); never a brake
    // CONTROL mode + no governor online: auto-block warn-zone plans back to
    // PLANNING (reuses the critique block machinery + its cap). Default false.
    autoCritique?: boolean;
  };

  // Model catalog, allowed efforts and per-tier defaults for the wrapper's CLI
  // launch, read at claim time into the claim `launch` hint. Hand-edited only;
  // invalid values are ignored.
  routing?: {
    enabled?: boolean;           // default: true
    // Custom models in preference order per provider. The first eligible model wins.
    // Built-in Claude fallback is Opus 5.6. Codex uses GPT-6 Luna for light tasks,
    // GPT-6.2 Sol for standard work and GPT-6.3 Astra for heavy work.
    models?: { id: string; provider?: 'claude' | 'codex'; use?: string; tiers?: ('light' | 'standard' | 'heavy')[] }[];
    efforts?: Effort[];          // allowed levels; default ['high', 'xhigh', 'max']
    lowEfforts?: Effort[];       // extra levels for a docs/tests-only plan; default ['low', 'medium']
    lowEffortFiles?: string[];   // globs; a plan whose every file matches is docs/tests-only
                                 // default ['**/*.md', 'docs/**', '**/*.test.*', '**/*.spec.*', '**/tests/**', '**/__tests__/**']
    light?: { model?: string; codexModel?: string; effort?: Effort };    // default effort: high
    standard?: { model?: string; codexModel?: string; effort?: Effort }; // default effort: xhigh
    heavy?: { model?: string; codexModel?: string; effort?: Effort };    // default effort: max
    qa?: { model?: string; codexModel?: string; effort?: Effort };       // reviewer floor: default effort xhigh, model = the task's pick
  };                             // Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

  // DEPRECATED — accepted and ignored. Fed the removed task time-budget feature
  // (80%/100% warn + escalate). moe.submit_plan no longer reads it and writes no
  // task time budget. Still accepted so an existing project.json keeps loading.
  pacePerStepMs?: number;

  // Per-column WIP limits (optional)
  // Key is TaskStatus, value is max tasks allowed in that column
  // Example: { "REVIEW": 2 } limits review to 2 tasks at a time
  columnLimits?: Record<string, number>;

  // Project-relative globs for files every task appends to. Claim-time
  // fileCollision warnings ignore them, so shared changelogs don't drown the
  // real overlaps. Literal paths, `*` (one segment) and `**` (across
  // directories); forward slashes only. Omitted → ["CHANGELOG.md"]. A supplied
  // array REPLACES that default (list CHANGELOG.md yourself to keep it), and
  // [] disables suppression so every overlap is reported again.
  appendOnlyFiles?: string[];         // default: ["CHANGELOG.md"]

  // Auto-park a task to BACKLOG when moe.release_task records a 3rd
  // empty-progress release (handoffNote.whatIsDone = "nothing"/"none"/"n/a")
  // within 24h. Omitted → enabled; only an explicit false disables it, so
  // projects predating the setting keep the protection.
  refusalCascadeAutoBacklog?: boolean; // default: true

  // Declared shared resources, keyed by resource id (e.g. "benchmark-box").
  // Purely optional: moe.acquire_resource on an undeclared id auto-creates it
  // with the defaults — declare a resource only to override them or to
  // document it. See the Resource entity below. Updates via settings REPLACE
  // the stored map (not a deep merge), so removal is possible.
  resources?: Record<string, ResourceSettings>;
  // interface ResourceSettings {
  //   capacity?: number;     // concurrent leases; default: 1 (valid 1-100)
  //   maxLeaseMs?: number;   // hard per-lease cap before the reaper
  //                          // force-releases; default: 86400000 = 24h
  //                          // (valid 60000-604800000 = 1 min - 7 days)
  //   releaseOnDeregister?: boolean; // default: false — drop a task's lease
  //                          // and queue entry when the seat holding the
  //                          // task deregisters (build slots, never a
  //                          // stateful host)
  //   description?: string;  // ≤500 chars
  // }

  // Chat settings (all optional, defaults applied at runtime)
  chatEnabled?: boolean;              // default: true — enable/disable chat system
  chatMaxAgentHops?: number;          // default: 4 — loop guard threshold per channel
  chatAgentHopWindowMs?: number;      // default: 120000 = 2 min — loop guard sliding window
                                      // (valid 10000-86400000): only hops this recent count
  chatAutoCreateChannels?: boolean;   // default: true — auto-create channels for epics/tasks
}
```

**Example:**

```json
{
  "id": "proj-a1b2c3d4",
  "name": "Cordum",
  "rootPath": "/Users/yaron/projects/cordum",
  
  "globalRails": {
    "techStack": ["TypeScript", "React 18", "Tailwind CSS", "Prisma"],
    "forbiddenPatterns": [
      "No any types",
      "No console.log in production code",
      "No inline styles",
      "No default exports except pages"
    ],
    "requiredPatterns": [
      "All functions must have explicit return types",
      "All components must be functional",
      "Use Zod for runtime validation"
    ],
    "formatting": "Prettier with project .prettierrc",
    "testing": "Vitest for unit tests, all utils must have tests",
    "customRules": [
      "Follow existing file naming conventions",
      "Use path aliases (@/) for imports"
    ]
  },
  
  "settings": {
    "approvalMode": "CONTROL",
    "speedModeDelayMs": 2000,
    "autoCreateBranch": true,
    "branchPattern": "moe/{epicId}/{taskId}",
    "commitPattern": "feat({epicId}): {taskTitle}"
  },
  
  "createdAt": "2025-02-01T10:00:00Z",
  "updatedAt": "2025-02-02T15:30:00Z"
}
```

---

## Shared commands

The project root's `moe-toolbox.json` is a UTF-8 manifest (at most 256 KiB)
with `protocol: 1` and `tools`, `commands` or both. With `commands` present,
`tools` may be empty. Each list holds at most 64 entries. A `commands` list
must be nonempty; each entry has only these fields:

```typescript
interface ToolboxCommand {
  id: string;       // ^[a-z][a-z0-9-]{0,63}$, unique across both lists
  purpose: string;  // what the command does, at most 200 Unicode code points
  run: string;      // shell text with optional <placeholders>, at most 300 code points
  lines?: number;   // output lines from the end, integer 1–1000 (default 40)
}
```

`purpose` and `run` must each be one nonblank line without controls, lone
surrogates or Unicode line or paragraph separators. A command has no VM
tool identity or approval. See the [worked example](TOOLBOX.md#shared-commands).

For each finished job `moe-tool` writes `logs/moe-tools/<id>.<key>.<number>.json`
in the control project, beside the full `.log`. The daemon only reads these
results. A result records `id`, `run`, `args`, `platform`, `source` (digest),
`commit`, `localChanges`, `workerId` and `taskId` (either id can be null),
`startedAt` (ISO), `durationMs`, `exitCode`, `text` (up to 4096 UTF-8 bytes)
and `log` (path). `sourceChanged: true` means the runner could not confirm
unchanged source at the end.

---

## Epic

**File:** `.moe/epics/{epic-id}.json`

```typescript
interface Epic {
  // Identity
  id: string;                    // "epic-abc123"
  projectId: string;             // Reference to parent project
  
  // Content
  title: string;                 // "Authentication Module"
  description: string;           // Detailed description (markdown)
  
  // Epic-specific context for AI
  architectureNotes: string;     // "Using JWT in httpOnly cookies..."
  
  // Epic-level rails (add to global)
  epicRails: string[];           // ["Use Supabase Auth", "Follow OAuth 2.0"]; max 100 entries, 10000 chars each (see "Epic rail limits")
  
  // Status
  status: EpicStatus;
  
  // Ordering
  order: number;                 // 0, 1, 2... for display order

  // Epic-final designation: the epic's final (integration-and-hardening) task,
  // set or cleared with moe.update_epic { epicId, finalTaskId } ("" clears).
  // It counts only while it names an existing, non-ARCHIVED task of this epic;
  // otherwise get_context isEpicFinal falls back to the highest order among the
  // epic's non-ARCHIVED tasks, ties counting. Optional, so epic files written
  // before it load unchanged.
  finalTaskId?: string;          // "task-xyz789"
  
  // Timestamps
  createdAt: string;
  updatedAt: string;
}

type EpicStatus = 
  | 'PLANNED'      // Not started
  | 'ACTIVE'       // Has worker(s) assigned
  | 'COMPLETED'    // All tasks done
  | 'ARCHIVED';    // Shelved: set by moe.archive_epic once it has archived every task, or by moe.update_epic (or the board's UPDATE_EPIC) with status ARCHIVED, which runs archive_epic
```

**Example:**

```json
{
  "id": "epic-e1f2g3h4",
  "projectId": "proj-a1b2c3d4",
  
  "title": "Authentication Module",
  "description": "Implement complete user authentication including signup, login, logout, and password reset flows.",
  
  "architectureNotes": "We're using Supabase Auth with JWT stored in httpOnly cookies. The frontend should never directly handle tokens - all auth state comes from the /api/auth/me endpoint.",
  
  "epicRails": [
    "Use Supabase Auth SDK",
    "Never expose tokens to frontend",
    "All auth endpoints under /api/auth/"
  ],
  
  "status": "ACTIVE",
  "order": 0,
  
  "createdAt": "2025-02-01T10:00:00Z",
  "updatedAt": "2025-02-02T15:30:00Z"
}
```

### Epic rail limits

Epic creation (`moe.create_epic`, and the IDE create-epic form) and every epic update (`moe.update_epic`, and the apply step of an approved EPIC rail proposal) accept at most 100 `epicRails` entries of at most 10000 UTF-16 code units each (JavaScript `string.length`, not bytes or code points). Each entry must be a non-blank single-line string with no NUL character. An entry that breaks a limit is **refused with `INVALID_INPUT`, never truncated or dropped**, and the whole create or update fails with nothing written. Accepted entries are stored exactly as sent, including leading/trailing whitespace and Unicode.

- `moe.propose_rail` applies the same check to the `proposedValue` of an EPIC `ADD_RAIL`/`MODIFY_RAIL` before the proposal is saved or published. `REMOVE_RAIL` uses only `currentValue`, so a rail stored before the cap stays removable. GLOBAL and TASK rails are not newly bounded.
- The whole array is re-validated on every epic rail change, so an entry already stored over the limit (only possible from a hand edit or an older build) blocks other rail changes until it is shortened (`MODIFY_RAIL`) or removed (`REMOVE_RAIL`); the error names the offending `epicRails[i]`.
- A PENDING EPIC proposal saved before this check is re-validated when a human approves it. If it is over the limit, approval fails, the proposal stays `PENDING`, and the epic is unchanged; reject it and propose a shorter rail (or split the constraint across entries).
- On `moe.create_epic`, an absent `epicRails` creates the epic with no rails. `null`, a non-array, more than 100 entries, or any refused entry fails the call, and no epic is created. Blank and non-string entries are refused, not silently dropped. The IDE create-epic forms already trim each line and drop blank lines before sending (JetBrains CreateEpicDialog, VS Code media/epicDetail.js), so their payloads are unaffected.

---

## Task

**File:** `.moe/tasks/{task-id}.json`

```typescript
interface Task {
  // Identity
  id: string;                    // "task-abc123"
  epicId: string;                // Reference to parent epic
  
  // Content
  title: string;                 // "Create login form"
  description: string;           // Detailed description (markdown)
  
  // Definition of Done (human-defined)
  definitionOfDone: string[];    // Checklist of completion criteria
  
  // Task-specific rails (add to epic + global)
  taskRails: string[];           // ["Use the existing Input component"]
  
  // Implementation Plan (AI-generated)
  implementationPlan: ImplementationStep[];

  // Monotonic version of the approval-relevant plan surface (ordered step ids,
  // instructions, approved file scope, definitionOfDone, executionContract).
  // Daemon-owned; see `planRevision` below.
  planRevision?: number;

  // The planRevision an approval was bound to. Daemon-owned; absent for an
  // unchecked or legacy approval. See `approvedPlanRevision` below.
  approvedPlanRevision?: number;

  // Configuration identity (executionProfile + deliveryPolicy) captured with the
  // committed planRevision. Daemon-owned; never approval or readiness. See
  // `executionPolicySnapshot` below.
  executionPolicySnapshot?: ExecutionPolicySnapshot;

  // Structured, approval-relevant intent for the plan. Absent on legacy rows.
  // Never approval, readiness or evidence by itself. See `executionContract` below.
  executionContract?: TaskExecutionContract;
  requiredCheckSnapshot?: RequiredCheckSnapshot; // Daemon-owned: set, or cleared by a plan without requiredChecks, only by moe.submit_plan's PLAN_SUBMITTED write. See `requiredCheckSnapshot` below

  // Daemon-owned plan-reuse facts (CQ-C07a) and recipe binding (CQ-C08). Never
  // approval, readiness or evidence. See the sections below.
  planSourceBasis?: PlanSourceBasis;
  planningEntry?: PlanningEntry;
  planReuse?: PlanReuseRecord;
  recipeInstance?: RecipeInstance;
  
  // Status
  status: TaskStatus;
  
  // Assignment
  assignedWorkerId: string | null;
  
  // Git
  branch: string | null;         // "moe/epic-e1f2/task-abc123"
  prLink: string | null;         // "https://github.com/..."
  
  // Reopening
  reopenCount: number;           // How many times sent back
  reopenReason: string | null;   // Why it was reopened
  reopenedAt?: string;           // ISO time of the last reopen (set_task_status, the board, StateManager.reopenTask, a required-check repair; stamped by buildReopenClearingUpdates or the repair, daemon-owned, stripped from board UPDATE_TASK). A reopen opens a new work round: qa_approve and the strict delivery policies count completion commits from the later of this and the latest rejection
  rejectionDetails?: RejectionDetails;          // Latest structured QA feedback (cleared on next cycle)
  rejectionHistory?: RejectionHistoryEntry[];   // Newest-first; capped at 20 entries
  failedDodItems?: FailedDodItem[];             // Append-only DoD failure log; capped at last 100
  capReplanAt?: string;                         // ISO time of the qa_reject that reached the reopen cap and flipped the row to PLANNING for its one re-plan; never cleared
  needsHumanReview?: boolean;                   // true from a qa_reject past the cap once capReplanAt is set (row stays REVIEW, unassigned, out of QA claims); cleared by qa_approve, a reopen, release_task, set_task_status or a board move into REVIEW
  tier?: 'light' | 'standard' | 'heavy';        // Launch tier: submit_plan (floored by plan size), +1 per qa_reject
  effort?: Effort;                                // Planner's effort (raised to allowed + tier minimum), +1 allowed level per qa_reject
  lowEffortEligible?: boolean;                    // submit_plan: every plan file matches routing.lowEffortFiles (low/medium allowed)
  model?: string;                                 // Planner's Claude model (settings.routing.models); qa_reject resets to the default
  codexModel?: string;                            // Planner's codex model (provider 'codex'); qa_reject resets to the codex default
  priorAttempt?: PriorAttempt;                  // Snapshot from moe.request_replan
  priorHandoffs?: HandoffNote[];                // Newest-first; capped at 20
  landingRetry?: LandingRetry | null;           // Set by finalize_attempt 'unlanded' or a routed shared-checkout 'rescued', or by the finalizing close of a landing with no completion recorded; landed/nothing-to-commit null it. Absent until first retry. See `landingRetry` below

  // Plan-size warnings from the latest submit_plan (warn-zone only; cleared
  // when a compliant plan lands) — lets boards/governors see size pressure.
  planSizeWarnings?: string[];

  // Block bookkeeping — set together on the PLANNING/WORKING/REVIEW →
  // BLOCKED flip (moe.report_blocked, or set_task_status for the human/board
  // path), and all cleared together on any unblock so a later resource grant
  // or sweep can't act on stale block state. A non-resource report_blocked
  // also frees the seat (assignedWorkerId → null, worker → IDLE); resource
  // blocks keep hold+idle for the grant-return path.
  blockedReason?: string | null;         // Why the task is BLOCKED
  priorBlockedReason?: string | null;    // The last blockedReason, kept when set_task_status, a board move, archive_task or a resource restore that returns the row unassigned takes it out of BLOCKED (the lease grant, dependency auto-unblock and unblock_worker do not copy it); never cleared
  blockedResourceId?: string | null;     // Shared-resource id the task is queued on; the grant path
                                         // auto-unblocks on lease grant
  blockedOnTaskIds?: string[] | null;    // Task ids this row waits on (report_blocked param ∪ task-… ids
                                         // auto-parsed from the reason; deduped, capped at 20). Auto-unblocked
                                         // when ALL are DONE/ARCHIVED (missing/deleted id = satisfied) —
                                         // event-driven on every DONE/ARCHIVED transition + sweep backstop.
                                         // Neither resourceId nor task ids set = needs a human (chat answer /
                                         // moe.unblock_worker { resolveBlocks: true } / set_task_status —
                                         // a bare unblock_worker only frees the seat)
  blockedFromStatus?: TaskStatus | null; // Status to restore when the block clears
  blockedAt?: string | null;             // ISO timestamp of the BLOCKED flip; the sweep posts a #governors
                                         // age alert for resource-less blocks with no movement: dep-less past
                                         // blockedTimeoutMs, dep-waiting whose prerequisite chain ends in a
                                         // human-block, BACKLOG row, cycle or withheld evidence, or dep-waiting past 2×

  // Completion evidence (set by moe.complete_task; surfaced to QA via get_context)
  verification?: {
    command: string;             // Exact verification command the worker ran
    exitCode: number;            // Always 0 (non-zero is rejected at complete_task)
    outputTail?: string;         // Last ≤2000 chars of its output
    reportedAt: string;          // ISO timestamp
    source?: 'agent-reported';   // The completing agent's own claim, bound to no candidate or tree: complete_task
                                 // stamps it on every new report and get_context forces it on every read. Optional
                                 // only so older rows still load. Runner-observed results are CheckRun records instead
  };
  filesModified?: string[];      // ASSERTED paths: completed steps' modifiedFiles ?? affectedFiles (complete_task)
                                 // ∪ non-inferred paths landed via moe.record_commit
  completionSummary?: string;    // Worker's complete_task summary (≤2000 chars) — persisted and surfaced to QA
                                 // and to dependents via get_context (epicSiblings), no longer discarded
  reviewSummary?: string;        // What QA verified at approval — set by qa_approve (required there)
  deliveryEvidence?: {           // Set by qa_approve when DONE rested on an ATTESTATION (deliveryPolicy manual-artifact
                                 // or merged-pull-request); cleared by a later approval that needed none
    kind: 'manual-artifact' | 'merged-pull-request';
    reference: string;           // The artifact or pull request the reviewer named (trimmed, ≤500 chars)
    verifiedDelivery: false;     // Always false: an attestation, never code delivery the daemon or a runner verified
    recordedBy: string;          // Approving worker, or 'human' on the IDE/human path
    recordedAt: string;          // ISO timestamp
  };
  requiredCheckAtDone?: string | null; // The gate command the task owed at DONE (trimmed), or null when none was
                                 // owed. qa_approve snapshots it under every deliveryPolicy, so a later settings
                                 // edit or sibling archive cannot change it; absent = never snapshotted (an older
                                 // row, or DONE reached outside qa_approve) and judged on live settings. Every
                                 // reopen clears it. See deliveryPolicy in docs/CONFIGURATION.md

  // Commit ledger — written only by moe.record_commit (wrapper post-flight)
  // and moe.declare_files; the daemon stores what their callers report and never checks it against git. Additive, no
  // schemaVersion bump. Never cleared by reopen/qa_reject.
  commits?: TaskCommit[];        // Every landed commit (completion/checkpoint/rescue); idempotent by sha and kind,
                                 // capped at MAX_COMMITS_PER_TASK (50, newest kept)
  declaredFiles?: string[];      // moe.declare_files assertions (ASSERTED attribution tier; get_commit_scope `declared`: committed regardless of the baseline)
  touchedFiles?: string[];       // Tool-write harvest (stream-json Edit/Write paths), unioned across sessions (ASSERTED tier)
  inferredPaths?: string[];      // MEASURED-tier paths the wrapper landed — PLANNED tier next session, never promoted
  unattributedPaths?: string[];  // Changed paths the last landing could not attribute (replaced each landing; never staged)
  lastCommitOutcome?: {          // Every landing attempt, including refused/failed/nothing, except an owner-guard refusal (older daemons stored those too)
    outcome: 'committed' | 'nothing' | 'refused' | 'failed';
    kind: 'completion' | 'checkpoint' | 'rescue';
    code?: string;               // MOE_COMMIT_* code on refused/failed
    sessionId: string;           // "<workerId>@<preflight-iso>"
    at: string;                  // ISO timestamp
  };

  // Governance / metrics
  metrics?: TaskMetrics;                        // Lifecycle counters
  budget?: unknown;                             // DEPRECATED legacy TaskBudget field (shape below),
                                                // ignored by the daemon; typed unknown so old task
                                                // records round-trip without reviving a contract
  pendingPlanCritique?: PendingPlanCritique;    // Set by submit_plan in CONTROL mode
  planCritiqueResult?: PlanCritiqueResult;      // Set by submit_plan_critique
  critiqueBlockCount?: number;                  // +1 per critique block that flips the row to PLANNING (moe.submit_plan_critique, or submit_plan's size critic under taskSizing.autoCritique); at 2 a block stops flipping; cleared by qa_approve and every reopen

  // Creation
  createdBy: 'HUMAN' | 'WORKER' | 'ARCHITECT' | 'QA' | 'GOVERNOR' | 'EXCELLENCE';
                                 // Widened additively for attribution: create_task resolves the caller's
                                 // role from workerId, so agent-created rows record who actually filed them
  parentTaskId: string | null;   // For subtasks

  // Ordering
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
                                 // Default MEDIUM. claim_next_task, wait_for_task and resource queues rank
                                 // by priority first. Set at create_task; changed on the board or via
                                 // moe.set_task_priority (governor)
  order: number;

  // Structural dependencies (additive, no schemaVersion bump — the TaskCommit precedent)
  dependsOn?: string[];          // Prerequisite task ids, set at create_task and edited via
                                 // moe.set_task_dependencies. Gates WORKING-status claims only:
                                 // claim_next_task/wait_for_task withhold the row until every target is
                                 // DONE/ARCHIVED (missing/deleted ids count as satisfied); PLANNING and
                                 // REVIEW claims are unaffected. list_tasks surfaces dependsOnUnmet

  // Comments: questions and answers on the task (TaskComment below)
  comments: TaskComment[];       // Oldest first, appended by moe.add_comment and the board's ADD_COMMENT; every writer keeps the newest 200 (MOE_MAX_COMMENTS_PER_TASK)
  hasPendingQuestion?: boolean;  // true on a board comment whose author is 'human'; false at create_task and on every moe.add_comment. Read by get_pending_questions and wait_for_task

  // Ownership, ordering and completion evidence (optional)
  contextFetchedBy?: string[];   // De-duplicated workerIds that invoked moe.get_context for this task
  stepsCompleted?: string[];     // Ordered stepIds already marked COMPLETED
  stepCompletionSources?: StepCompletionSource[]; // Daemon-owned links to successful strict completions, absent when empty

  // Timestamps
  createdAt: string;
  updatedAt: string;
  planSubmittedAt?: string;      // Set by every moe.submit_plan, in its AWAITING_APPROVAL write
  planApprovedAt?: string;       // Set with status WORKING by every approval: the board's (PLAN_APPROVED), SPEED/TURBO auto-approval (PLAN_AUTO_APPROVED) and a relaxed-mode set_task_status approval
  workStartedAt?: string;        // Set by the first moe.start_step and never overwritten; a reopen keeps it
  completedAt?: string;          // Set at DONE by moe.qa_approve, with reviewCompletedAt (complete_task stamps only reviewStartedAt); every reopen clears it
  reviewStartedAt?: string;      // Set on the WORKING → REVIEW flip; qa_approve counts completion commits from the current work round: at/after the later of the latest rejection and the latest reopen (`reopenedAt`), else the first step start (workStartedAt), else this (completionCommitsForReview in delivery/policy.ts)
  reviewCompletedAt?: string;
}

type TaskStatus =
  | 'BACKLOG'           // Not started, in queue
  | 'PLANNING'          // Worker is creating plan
  | 'AWAITING_APPROVAL' // Plan ready for human review
  | 'WORKING'           // Worker executing plan
  | 'REVIEW'            // Work done, PR ready
  | 'BLOCKED'           // Parked on something outside the task's control — a shared-resource
                        // lease (blockedResourceId; auto-unblocked on grant), other tasks
                        // (blockedOnTaskIds; auto-unblocked when all are DONE/ARCHIVED) or a
                        // human answer. Not agent-claimable; non-resource blocks free the seat
  | 'DONE'              // Merged, complete
  | 'ARCHIVED';         // Shelved out of agent context

interface ImplementationStep {
  stepId: string;                // "step-1"
  description: string;           // "Create LoginForm component" (≤10000 chars; max 100 steps/plan)
  status: StepStatus;
  affectedFiles: string[];       // project-relative paths; max 50/step — must exist on disk
  newFiles?: string[];           // paths this step CREATES; exempt from the existence check; max 50/step
  startedAt?: string;            // When step started
  completedAt?: string;          // When step finished
  note?: string;                 // Optional note from complete_step
  modifiedFiles?: string[];      // EVERY file this step created/modified (complete_step; [] = none, no affectedFiles fallback; omitted → warning).
                                 // ASSERTED attribution tier: the wrapper commits it when this task produced its dirty bytes (else MOE_ATTR_ASSERTED_FOREIGN)
  amendments?: StepAmendment[];  // Append-only revisions from moe.amend_plan_step (oldest first, max 10)
  activeAmendmentId?: string;    // Which amendment is in force; absent = follow `description`
}

// One in-place revision of a step's instructions (moe.amend_plan_step), so an
// architect/governor can correct a step without a full re-plan.
interface StepAmendment {
  amendmentId: string;           // "amend-1", "amend-2", … (sequential per step)
  description: string;           // FULL replacement instructions for the step — never a delta (≤5000 chars)
  reason: string;                // Why it was amended; posted to the assigned worker (≤2000 chars)
  amendedBy: string;             // workerId of the architect/governor
  amendedAt: string;             // ISO timestamp
}

type StepStatus =
  | 'PENDING'       // Not started
  | 'IN_PROGRESS'   // Currently executing
  | 'COMPLETED';    // Done
```

**Amendment resolution.** `ImplementationStep.description` is the step **as originally planned and is
never mutated** — that is the audit trail. The instructions a worker must actually follow are the
*effective* description: `activeAmendmentId ? amendments[matching].description : description`. A
dangling `activeAmendmentId` (no matching entry) degrades to the original description rather than
erroring. `moe.complete_step` echoes the effective text back (see `effectiveDescription` / `amended`
in docs/MCP_SERVER.md) so a worker following an amendment does not read as plan drift. Amending never
changes step status. Amendment **approval** flows are deliberately out of scope — an amendment takes
effect immediately.

**How an amended step is served.** A response that hands plan steps to an agent resolves the
amendment for it: `moe.get_context`, `moe.search_tasks` with `detail: 'full'`, and the `priorAttempt`
returned by `moe.get_handoff_history`, `moe.request_replan` and a full search. The step arrives with
`description` set to the effective text and `originalDescription` set to the text as first planned;
`amendments` and `activeAmendmentId` stay. An unamended step is served as stored. Only the served
copy differs: the task record and the plugin state feed keep the original in `description`.

**Example:**

```json
{
  "id": "task-t1u2v3w4",
  "epicId": "epic-e1f2g3h4",
  
  "title": "Create login form component",
  "description": "Build a login form with email and password fields, validation, error handling, and loading state.",
  
  "definitionOfDone": [
    "LoginForm component renders correctly",
    "Form validates email format",
    "Form shows loading spinner during submission",
    "Form displays API errors to user",
    "Form redirects to /dashboard on success"
  ],
  
  "taskRails": [
    "Use existing Input and Button components",
    "Use react-hook-form for form state",
    "Use Zod for validation schema"
  ],
  
  "implementationPlan": [
    {
      "stepId": "step-1",
      "description": "Create validation schema with Zod",
      "status": "COMPLETED",
      "affectedFiles": ["src/lib/validations/auth.ts"],
      "startedAt": "2025-02-02T14:00:00Z",
      "completedAt": "2025-02-02T14:05:00Z"
    },
    {
      "stepId": "step-2",
      "description": "Create LoginForm component with react-hook-form",
      "status": "IN_PROGRESS",
      "affectedFiles": ["src/components/auth/LoginForm.tsx"],
      "startedAt": "2025-02-02T14:05:00Z"
    },
    {
      "stepId": "step-3",
      "description": "Add error handling and loading state",
      "status": "PENDING",
      "affectedFiles": ["src/components/auth/LoginForm.tsx"]
    },
    {
      "stepId": "step-4",
      "description": "Write unit tests",
      "status": "PENDING",
      "affectedFiles": ["src/components/auth/LoginForm.test.tsx"]
    }
  ],

  "planRevision": 1,

  "status": "WORKING",
  
  "assignedWorkerId": "worker-w1x2y3z4",
  "branch": "moe/epic-e1f2/task-t1u2",
  "prLink": null,
  
  "reopenCount": 0,
  "reopenReason": null,
  
  "createdBy": "HUMAN",
  "parentTaskId": null,
  
  "order": 1,
  
  "createdAt": "2025-02-02T10:00:00Z",
  "updatedAt": "2025-02-02T14:05:00Z"
}
```

### `affectedFiles` validation

`ImplementationStep.affectedFiles` (and `moe.submit_plan` step input) is normalized + validated server-side:

- Absolute paths and any segment containing `..` (parent traversal) are **rejected** with `INVALID_INPUT`.
- Path separators are normalized to `/` and entries are deduplicated.
- Max 50 entries per step; max 100 steps per plan; max 10000 chars per step description.
- Overlap with another `WORKING` task's `affectedFiles` surfaces as a `fileCollision[]` warning on `moe.claim_next_task` — advisory only, never blocks the claim.
- Every `affectedFiles` entry must **exist on disk** under the project root at submit time, or `moe.submit_plan` rejects the plan with `INVALID_INPUT` and lists the missing paths. This catches stale-doc plans (and package-relative paths like `src/x.ts` where the project root wants `packages/moe-daemon/src/x.ts`) at submit time instead of at step 1. The check fails open — an unreadable project root, or any stat error other than `ENOENT`/`ENOTDIR`, is treated as "exists".

### `newFiles`

`ImplementationStep.newFiles` (and the `moe.submit_plan` step input) declares the paths a step will **create**. Same normalization and 50-entry cap as `affectedFiles`. Declared paths are exempt from the existence check above, plan-wide — a file declared in step 1's `newFiles` may be cited in step 2's `affectedFiles`. They still count toward the plan-size distinct-file total (deduped against `affectedFiles`) and are still scanned by the rails check, so the exemption cannot be used to dodge either gate. The key is omitted from persisted steps when empty. Do not park files that already exist in `newFiles` to silence the gate — that hides a wrong path from the next worker and from collision detection.

### `planRevision`

`Task.planRevision` is a **daemon-owned monotonic version of the approval-relevant plan surface**: the ordered step ids, each step's original and effective (active-amendment) instructions, the approved `affectedFiles`/`newFiles`, `definitionOfDone` and `executionContract`. It exists so a consumer can tell "the plan I am looking at" from "the plan on the board now". Domain: a **non-negative safe integer** (`Number.isSafeInteger`, ≤ `Number.MAX_SAFE_INTEGER`), which the Kotlin/TS clients carry as a `Long`/`number` without truncation.

Producer rules, all enforced in `taskStore.updateTask` — the single choke point every plan/DoD writer already routes through (`moe.submit_plan`, `moe.amend_plan_step`, `moe.qa_reject`/reopen step resets, `moe.request_replan`, the plugin `UPDATE_TASK` message):

- **`create_task` stamps 0**, even when the caller ships an initial `implementationPlan` — so the first submission is always 1.
- **Absent = 0.** A record written before this field existed is read as revision 0. There is **no migration and no `schemaVersion` bump**; the row materializes a real `0`/`1` on its next successful write.
- **No caller-selected stamp.** A `planRevision` in a tool argument or an `UPDATE_TASK` payload is stripped before the write, so a client can neither forge a newer value nor reset an older one.
- **+1 for every committed submission**, including a resubmission whose steps are byte-identical to the ones already stored.
- **+1 for any write that materially changes that surface**, whoever the writer is. Comparison is structural against the *sanitized* prior value: array order is significant, object key insertion order is not, so a contract whose keys merely arrive in another order does not bump. Material: the ordered step ids, the original and the effective active instructions (an amendment that changes the effective text is a re-plan), the approved `affectedFiles`/`newFiles`, `definitionOfDone` and `executionContract`. Not material: step `status`, `startedAt`/`completedAt`, reported `modifiedFiles`, progress notes, amendment audit metadata and inactive amendment history. Starting or completing a step therefore never advances the revision.
- **One bump per task write.** A write that changes steps *and* DoD *and* contract *and* carries the submission event advances by exactly 1. A caller-supplied stamp is ignored on every path.
- **No bump for a no-op or for unrelated metadata.** Re-sending the same sanitized steps/DoD/contract, reordering object keys, omitting the keys, passing them as `undefined`, or writing only status/comments/assignment/metrics leaves the number alone.
- **Reopen never resets it, and never advances it by clearing execution evidence.** `qa_reject` / reopen resets steps to `PENDING` and drops their execution progress, which is not material; the revision moves only if the reopen also changes a material field.

Atomicity and errors:

- The derived stamp is placed in the **same fresh `Task` object, and therefore the same `writeEntity` call**, as the plan/DoD it versions. A reader can never see one without the other. If that primary write fails, the revision, the in-memory task, the persisted bytes and the `TASK_UPDATED` publication are all unchanged, and a later retry advances exactly once.
- A **malformed stored stamp** (`null`, a string, negative, fractional, non-finite, or an unsafe integer) refuses the write with `INVALID_INPUT` rather than coercing or resetting it — fail-closed, on any write, not just submissions.
- A **required increment at `Number.MAX_SAFE_INTEGER`** refuses with numeric code `STATE_CONFLICT` (-32002) and `codeName` `PLAN_REVISION_EXHAUSTED`, carrying `taskId`/`currentRevision`/`maxPlanRevision`, and throws before anything is persisted. A metadata-only write at that value still succeeds.
- `moe.submit_plan` returns the committed value as `planRevision` in its success result (never a recomputed or later-cached number).

**Scope note:** this section is the *producer*. The consumer side has since landed: an optional `expectedPlanRevision` on both `/ws` approval routes refuses a stale approval with `PLAN_REVISION_MISMATCH` (see [`docs/MCP_SERVER.md`](MCP_SERVER.md)), and the JetBrains plan-review dialog and the VS Code plan-review panel each send the revision they actually rendered. Every human approval route now requires it: an omitted token is refused `INVALID_INPUT` on both `/ws` routes (CQ-F04b), an explicit `0` still approves a stamp-less row, and unstamped approvals already recorded stay as history. SPEED/TURBO auto-approval is bound to the revision its own submission committed, and the relaxed `moe.set_task_status` approval is the one token-free path that records no stamp (see `approvedPlanRevision` below). Cross-client behaviour, reproduction steps and the exact boundaries are in [`docs/PLAN_APPROVAL_FRESHNESS.md`](PLAN_APPROVAL_FRESHNESS.md).

### `approvedPlanRevision`

`Task.approvedPlanRevision` is the `planRevision` an approval was bound to. It is **daemon-owned** and is the only approval identity that execution consumers trust.

- **Who sets it.** Only the approval write itself, in the same task image as `status: "WORKING"` and `planApprovedAt`, and only when it equals the revision that very write commits: `approveTask`'s `PLAN_APPROVED` with the checked `expectedPlanRevision`, or a SPEED/TURBO `PLAN_AUTO_APPROVED` with the revision its plan submission committed (see [`docs/MCP_SERVER.md`](MCP_SERVER.md)). A delayed approval therefore can never authorize a newer plan.
- **Absent means unchecked.** An approval recorded without a stamp (history, or the relaxed token-free `moe.set_task_status` approval, which records none) leaves it absent. The daemon never writes `null`, and a stored `null` or non-integer reads exactly like absence. Nothing backfills it from `status`, `planApprovedAt` or event names.
- **History, not currency.** A material plan, DoD or contract edit advances only `planRevision` and keeps the old number. Only a safe integer **equal to** `planRevision` is a current approval.
- **No caller writes.** The `/ws` `UPDATE_TASK` denylist and `taskStore.updateTask` strip it from every caller update, and `CREATE_TASK` never copies it.
- **Consumers.** Under `verified-local`, `moe.start_step`, `moe.complete_step` and `moe.complete_task` treat only that equality as authorization (`PLAN_REVISION_NOT_APPROVED` otherwise). Claims never consult it, and legacy/observe behaviour is unchanged.

### `executionPolicySnapshot`

`Task.executionPolicySnapshot` records which `executionProfile` and `deliveryPolicy` were configured when the plan was submitted, and the `planRevision` it was submitted at. It is **configuration identity only**: never plan approval, readiness, runner trust, verified delivery or completion. The addition is additive, with no `schemaVersion` bump and no migration; a task without it was planned before it existed.

```typescript
type ExecutionPolicySnapshot =
  | { version: 1; profile: 'legacy' | 'observe' | 'verified-local'; planRevision: number }
  | { version: 2; profile: 'legacy' | 'observe' | 'verified-local'; planRevision: number;
      deliveryPolicy: 'legacy' | 'local-branch' | 'remote-push' | 'merged-pull-request' | 'manual-artifact' };
```

- **Shapes.** A v1 snapshot has exactly the keys `version`, `profile` and `planRevision`; a v2 snapshot has exactly `version`, `profile`, `planRevision` and `deliveryPolicy`. `planRevision` is a non-negative safe integer. Decoding (`readExecutionPolicySnapshot`) is strict and returns a fresh primitive-only copy; any other key set, version, profile, revision or policy is malformed. A v2 `deliveryPolicy` is never defaulted, and a v1 snapshot never gains one. The daemon captures v2.
- **Capture.** Only the `PLAN_SUBMITTED` write (`moe.submit_plan`) captures it, in the same fresh `Task` object and the same write as the `planRevision` it names, recording the live `executionProfile` and `deliveryPolicy`. A stored `verified-local` snapshot is a floor and is kept whole: only its `planRevision` advances, so a rollback cannot lower it. Approval, progress, metadata, status and replanning writes (`request_replan`, `amend_plan_step`, reopen) never refresh, backfill or erase it, so a snapshot from an earlier revision is kept until the next submission. A malformed stored snapshot or live setting refuses the submission with `INVALID_INPUT` before any write.
- **Ownership.** Daemon-owned. `taskStore.updateTask` strips it from every caller update, MCP tools and the plugin `UPDATE_TASK` alike (whose denylist also drops it), and `create_task` never copies it.
- **Consumers.** A task is strict when its effective profile is `verified-local`: the live `executionProfile`, floored by a stored `verified-local` snapshot of any version or revision (`resolveTaskExecutionProfile`). The progression backstop in `taskStore.updateTask`, claim admission (`util/claimEligibility.ts`, shared by `claim_next_task` and `wait_for_task`) and delivery-policy selection (`resolveTaskDeliveryPolicy`, used by `qa_approve` and the dependency gate) all use that one rule. Each refuses a strict task with `-32003` / `EXECUTION_PROFILE_NOT_READY` only while the daemon's held readiness is not ready. `moe.start_step`, `moe.complete_step` and `moe.complete_task` (`util/executionAuthorization.ts`) also judge strictness, from the resolved profile or the open attempt's recorded snapshot, so step progress is no longer among the writes that never read it. A malformed snapshot or setting fails closed with `INVALID_INPUT` only where it is judged; reads, metadata writes, releases and cleanup never fail on it (`moe.get_context` names it in `executionPolicy.unreadable`). Legacy and observe tasks keep the **live** `deliveryPolicy`; a captured one is identity only and is never consulted.
- **Attempts.** A claim that opens an attempt records `ExecutionAttempt.executionPolicySnapshot` from the task's floor plus the live settings at the task's `planRevision` (`deriveAttemptPolicySnapshot`), never from claim arguments. An own-seat resume adopts the open attempt with its original snapshot (or none), and phase changes (restart parking, reattach) keep it; a successor attempt records a fresh one. It is never rewritten or backfilled.
- **Serving.** `moe.get_context` serves both, decoded, as `executionPolicy` (see [`docs/MCP_SERVER.md`](MCP_SERVER.md)).

### `executionContract`

`Task.executionContract` (`TaskExecutionContract`) is the structured, approval-relevant statement of what a plan intends. It is optional; legacy rows load unchanged with no migration and no `schemaVersion` bump. By itself it grants no approval, readiness or evidence. `EXECUTION_CONTRACT_FIELDS` in `state/validators.ts` is the canonical field order; every field is optional.

| Field | Shape | Meaning |
|---|---|---|
| `intendedBehavior` | string, at most 2000 chars | the observable outcome the change must produce |
| `acceptanceCriteria` | string list | behavioural criteria; `definitionOfDone` stays human-owned |
| `invariants` | string list | what must not change |
| `compatibility` | string list | legacy data, wire shapes and callers that must keep working |
| `approvedScope` | string list | symbols, interfaces and producer/consumer surfaces; file scope stays in the steps |
| `reuse` | string list | existing implementations reused, or why a new one is introduced |
| `sourceAssumptions` | string list | source facts with path or symbol references |
| `checkRefs` | string list | verification commands exactly as they will be run |
| `requiredChecks` | `ProtectedCheckDefinition[]` (at most 20) | approved check commands (`id`, `command`, and optional `configs`/`scripts`/`assertionRoots` path lists of at most 50). Approval material, never evidence; the measured snapshot is `requiredCheckSnapshot` below, and check runs are documented with the CQ-V delivery records |

Every string list holds at most 50 entries, each at most 1000 chars.

- **Validation** (`validateExecutionContract`, run by every `updateTask` writer): strict, refusing `INVALID_INPUT` with `context.field`; unknown keys are refused; strings are preserved and never truncated; the stored object is a fresh canonical copy; empty lists are omitted. `undefined`, `null` or an empty contract clears it.
- **Writers.** `moe.submit_plan` replaces it, and an omitted contract clears it. `moe.get_context` projects it for every role when set.
- **Revision.** A material change increments `planRevision` once, in the same write. Object key order is not material; list order is.

### `requiredCheckSnapshot` (CQ-V01)

`Task.requiredCheckSnapshot` is the protected file identity `moe.submit_plan` measured for the contract's `requiredChecks`: the Git object id of every blob under the definitions' `configs`, `scripts` and `assertionRoots` paths at one tree. It is daemon-owned: only the `PLAN_SUBMITTED` write sets or clears it (a plan without `requiredChecks` clears it), and every other writer, board echo included, has the key stripped.

```typescript
interface RequiredCheckSnapshot {
  version: 1;
  revision: string;          // the 40-hex TREE id requiredCheckRevision (default HEAD) resolved to, never a mutable ref
  definitionDigest: string;  // sha256 hex of the definitions ([id, command, configs, scripts, assertionRoots] each)
  entries: { path: string; oid: string }[];  // <=2000 blobs, strictly ascending by path; every configs/scripts path has one
}
```

Readers must use `readRequiredCheckSnapshot` (`delivery/requiredChecks.ts`), which answers `null` for a malformed snapshot or one whose `definitionDigest` no longer matches the current definitions; the delivery policy then reports `protected-checks-unapproved`. It is approval material, never verification evidence: a candidate's `protectedEntries` must equal `entries`, and each definition's command needs its own passing run (see `moe.qa_approve` in docs/MCP_SERVER.md).

### `landingRetry` (WT-03)

`Task.landingRetry` records the last landing that published nothing. It is optional and absent until the first retry, so older rows load unchanged with no migration and no `schemaVersion` bump. Three paths set it, each only while the task is in `REVIEW`, held by no seat, with no completion recorded for its round (except the first, which needs no such check): `moe.finalize_attempt`'s outcome `'unlanded'`; its outcome `'rescued'` from a shared-checkout (or mode-less) attempt; and the close of an attempt (`moe.deregister_worker`, or removing a `DEAD` worker record). A worktree attempt's close sets reason `'contention'` with the task branch as `rescueRef`. A shared-checkout `'rescued'` finalize or close reads the record from the task's ledger: the round's newest `rescue` entry gives `rescueRef` and `paths`, and reason `'gate'` when its message says `reason=gate-failed`, else `'contention'`; with no rescue entry in the round, `rescueRef` is the task's namespace `refs/moe/rescue/<taskId>` and `paths` is empty. `moe.finalize_attempt`'s `'landed'` and `'nothing-to-commit'` set it to `null`. Board `UPDATE_TASK` echoes cannot restore, clear or forge it. How each field is fed, and the routing that goes with it, is under `moe.finalize_attempt` in [`docs/MCP_SERVER.md`](MCP_SERVER.md).

```typescript
type UnlandedReason = 'conflict' | 'contention' | 'gate' | 'diverged' | 'remote';  // UNLANDED_REASONS

interface LandingRetry {
  reason: UnlandedReason;     // Why the landing published nothing
  paths: string[];            // Normalized project-relative conflict paths, when reported (finalize_attempt's `conflictPaths` parameter); for a shared-checkout retry, the paths of the round's newest rescue entry
  rescueRef: string;          // Ref holding the unpublished bytes: a refs/moe/rescue/<taskId>/... ref (the namespace refs/moe/rescue/<taskId> when a shared-checkout round recorded no rescue), or the task branch refs/heads/moe/task/<taskId> when a worktree attempt's finalizing close set the retry
  targetTip: string | null;   // The attempted 40-hex target tip, or null when not reported
  count: number;              // Consecutive unlanded finalizes since landed/nothing-to-commit, starting at 1
  at: string;                 // ISO timestamp of this unlanded finalize
}
```

### `stepCompletionSources`

`Task.stepCompletionSources` links each strictly completed step to one append on an attempt of this task. Each link has exactly the fields below. Only the daemon's strict `STEP_COMPLETED` write can add a link, in the same task image as the transition from `IN_PROGRESS` to `COMPLETED`. Both the store and board `UPDATE_TASK` ignore caller-supplied links. Unchanged completed steps keep their links across other updates and consecutive landing retries. Resetting, removing or replacing a step drops its link; changing the plan revision drops them all. Replaying a saved plan cannot restore a link. Older rows load without migration; a timestamp or step ID alone never establishes a link.

```typescript
interface StepCompletionSource {
  stepId: string;
  attemptId: string;
  generation: number;     // Generation of that attempt
  entryIndex: number;     // Zero-based index in its append-only stepCompletions
  landingCount: number;   // landingRetry.count at step completion, or 0 without a retry
}
```

### `planSourceBasis`, `planningEntry`, `planReuse` (CQ-C07a)

Daemon-owned facts for approved-plan reuse. Each is optional, and legacy rows load unchanged. All three are written only by `taskStore.updateTask`, stripped from every caller update and the plugin `UPDATE_TASK` denylist, and decoded by never-throwing readers in `context/planReuseState.ts`. None of them is approval, readiness or evidence. Behavior: [`docs/MCP_SERVER.md`](MCP_SERVER.md) (`moe.get_context` **Plan reuse**, `moe.claim_next_task`).

| Field | Shape | Written when | Decoder |
|---|---|---|---|
| `planSourceBasis` | `{ version: 1, commit, planRevision }`: `commit` is the full 40/64-hex `HEAD^{commit}` `submit_plan` ran against, `planRevision` the revision that write committed | the `PLAN_SUBMITTED` write | `readPlanSourceBasis` |
| `planningEntry` | `{ from: TaskStatus, at, seq }`: the status the task left, the write's canonical ISO time, a per-task counter from 1 | any status change into `PLANNING` | `readPlanningEntry` |
| `planReuse` | `PlanReuseRecord` below | the plan reuse job only (`context/planReuseJob.ts`) | `readPlanReuseRecord` |

```typescript
interface PlanReuseRecord {
  version: 1;
  decision: 'reuse' | 'refresh' | 'reassess' | 'replan';
  planRevision: number;
  entrySeq: number;            // the planningEntry.seq the assessment belongs to
  reasons: string[];           // 0-32 items of 1-300 chars, no control characters
  assessedAt: string;          // canonical ISO time
  basisCommit?: string;        // 40 or 64 hex
  headCommit?: string;
  changedPaths?: string[];     // at most 64 normalized repo-relative paths
  candidate?: 'current' | 'revalidate';  // whether the current candidate's base still equals its delivery target
}
```

A record is current only for its `planRevision` and, while the task is in `PLANNING`, its `entrySeq`; otherwise `planReuseView` derives `{ decision, reasons }`, with `pending` for an approved plan awaiting assessment. `reuse` and `refresh` resume the task to `WORKING` under its existing approval; `candidate: "revalidate"` never changes the decision.

### `recipeInstance` and `RecipeDefinition` (CQ-C08)

`Task.recipeInstance` records which recipe produced the current plan. It is daemon-owned: set only by the `PLAN_SUBMITTED` write of `moe.submit_plan`'s internal recipe channel (the reserved `moe-recipe` identity, see [`docs/MCP_SERVER.md`](MCP_SERVER.md)), deleted by any other submission, and stripped from caller updates. Decode with `readRecipeInstance`, which returns `null` for a malformed or stale binding (a later `planRevision`). It is never approval or evidence.

```typescript
interface RecipeInstance {
  version: 1;
  recipeId: string;            // /^[a-z0-9][a-z0-9._-]{0,63}$/
  kind: string;
  recipeVersion: number;
  definitionDigest: string;    // sha256 hex of [id, kind, version, requiredChecks, params]
  commit: string;              // where the definitions, the source and the protected snapshot were read
  inputs: Record<string, string | number | boolean>;  // at most 32 flat keys
  inputsDigest: string;        // sha256 hex
  planRevision: number;
}

interface RecipeDefinition {
  id: string;
  kind: string;
  version: number;
  requiredChecks: ProtectedCheckDefinition[];  // become the plan's protected checks (1 or more)
  params?: Record<string, unknown>;            // checked by the kind's validateDefinition
}
```

Definitions live in the committed file `.moe/recipes.json`: `{ "version": 1, "recipes": [RecipeDefinition, ...] }` with 1 to 50 unique-id entries and no other keys. They are read only from committed bytes at the commit `submit_plan` pins (an uncommitted edit does not count), and decoded strictly. The file is appended to every instantiated check's `configs`, so the measured snapshot pins its blob and a changed file is refused `protected-check-changed` until a new approval. A recipe `kind` must be registered in `recipeKinds`. Three exist (`context/recipes/docsLiteralReplace.ts`, `toolbox/formatImportPatch.ts`), and each edits one committed file:

| `kind` | `params`, exactly these keys | Inputs, exactly these keys |
|---|---|---|
| `docs-literal-replace` | `allowedPaths`: 1 to 16 canonical prefixes, none under `.moe` | `path` (a `.md` file under one of them), `originalSha256`, `oldText` (once in the file), `newText` |
| `format-file` | `path`, `originalSha256`, `expectedSha256`, `tool`, `identity` | none (`{}`) |
| `import-replace` | the same five, plus `before` and `after`, one import or export statement each | none (`{}`) |

`tool` and `identity` name a tool in the committed `moe-toolbox.json` that needs no argument. A formatter declares the outcome `patch`, writes exactly `path`, and prints the whole formatted file to stdout. An import rule is a read-only ast-grep diagnostic on a `.ts` or `.py` file, whose pinned config has `before` as its pattern and `after` as its fix, with one match. Output that does not hash to `expectedSha256` is refused.

Nothing activates a recipe on its own. The one consumer, `applyApprovedPatch` (`toolbox/approvedPatch.ts`), returns a checked candidate and never lands or approves it. No MCP tool, `/ws` message or wrapper calls it yet. The owner must list the recipe in `settings.toolbox.approvals` as `{ project, tool: "<kind>", identity: "sha256:<definitionDigest>" }`, and for the last two kinds the external tool's own identity in a second entry. An id in `disabled` overrides either.

### `ContextDelta` and `PacketManifest` (CQ-C06a, CQ-C01)

Response shapes of `moe.get_context`; the behavior, reasons and limits are in [`docs/MCP_SERVER.md`](MCP_SERVER.md) (**Packet manifest**, **Acknowledged deltas**). Neither is approval, readiness or evidence.

```typescript
interface ContextDelta {
  basePacketId: string;        // sha256:<64 hex>
  packetId: string;
  changed: { pointer: string; value: unknown }[];  // RFC 6901 pointers, sorted by code unit
  removed: string[];           // explicit removals, sorted
}
// servedContext.contextDelta, present only when basePacketId or contextEpoch was presented
type ContextDeltaStatus = { served: 'delta' }
  | { served: 'full'; reason: 'no-base' | 'base-unavailable' | 'base-mismatch' | 'session-mismatch' | 'attempt-mismatch'
      | 'phase-changed' | 'runner-changed' | 'epoch-missing' | 'epoch-changed' | 'diff-failed'
      | 'identity-unreadable' | 'no-session' | 'no-running-attempt' | 'not-attempt-owner' | 'record-failed' };

interface PacketManifest {
  version: 1;
  provenance: { task: { id: string | null; planRevision: number | null }; epic: { id: string } | null;
                project: { id: string | null }; candidate?: { id: string } };
  sections: { path: string; mandatory: boolean; status: 'served' | 'truncated' | 'omitted' | 'missing';
              reason?: string; count?: number }[];
  complete: boolean;
  limitations: string[];       // always includes 'no-repository-source'
  budget: { limitChars: number; mandatoryChars: number; status: 'within' | 'overflow'; requirement?: 'expand' | 'restructure' };
}
```

### Task subtypes

```typescript
/**
 * One landed commit, reported by the agent wrapper via `moe.record_commit`.
 * `completion`/`checkpoint` entries point at a branch commit; `rescue` entries
 * point at `refs/moe/rescue/<taskId>/<ts>` (never pushed). Idempotent by `sha`;
 * `task.commits` is capped at MAX_COMMITS_PER_TASK (50), newest kept.
 */
interface TaskCommit {
  sha: string;
  treeId?: string;
  ref: string;                 // branch name, or refs/moe/rescue/<taskId>/<ts>
  kind: 'completion' | 'checkpoint' | 'rescue';
  status?: string;             // task status the wrapper resolved at landing (REVIEW/DONE/WORKING/BLOCKED/…/UNKNOWN)
  role: string;                // worker | architect | qa
  sessionId: string;           // "<workerId>@<preflight-iso>" — the commit's Moe-Session trailer
  paths: string[];             // landed paths (≤500)
  pathsTruncated?: boolean;
  inferredPaths?: string[];    // MEASURED-tier subset of `paths`
  contested?: { path: string; taskId: string }[];   // in this task's ASSERTED/TOOL scope, also declared by a nonterminal peer task
  pushed?: boolean;
  recordedBy: string;          // workerId that reported it
  recordedAt: string;          // ISO 8601
  recoveredBy?: string;        // set when another worker landed a lingering baseline
  message?: string;
}

/**
 * One entry of `task.comments`, appended by `moe.add_comment` or the board's
 * `/ws` ADD_COMMENT. Both refuse empty or over-10000-char content.
 */
interface TaskComment {
  id: string;                // "comment-…"
  author: string;            // moe.add_comment: the caller's workerId, else 'agent'; board: the sent author, else 'human'
  content: string;           // Trimmed, ≤10000 chars
  timestamp: string;         // ISO 8601
}

interface RejectionDetails {
  failedDodItems?: string[];
  issues?: QAIssue[];
}

interface QAIssue {
  type: 'test_failure' | 'lint' | 'security' | 'missing_feature' | 'regression' | 'other';
  description: string;       // ≤500 chars
  file?: string;
  line?: number;
}

/** Historical QA rejection entry. Stored newest-first in `task.rejectionHistory`, capped at 20. */
interface RejectionHistoryEntry {
  reason: string;            // ≤2000 chars
  rejectedAt: string;        // ISO 8601
  reopenCount: number;       // value after this rejection
  failedDodItems?: string[];
  issues?: QAIssue[];
}

/**
 * Per-DoD-item rejection record. Append-only, capped at last 100 entries.
 * When the same `item` appears ≥2 times, `moe.qa_reject` auto-flips the task
 * back to PLANNING regardless of the global reopen cap — the spec, not the
 * worker, is treated as the bug.
 */
interface FailedDodItem {
  item: string;
  rejectedAt: string;        // ISO 8601
  rejectedBy: string;        // workerId of the rejecting QA agent
}

/** Snapshot preserved by `moe.request_replan` before clearing the plan. */
interface PriorAttempt {
  attemptedAt: string;       // ISO 8601
  reason: string;            // ≤2000 chars
  implementationPlan: ImplementationStep[];
  stepsCompleted: string[];
}

/**
 * Handoff note recorded when a worker releases a task. Stored newest-first in
 * `task.priorHandoffs`, capped at 20. Surfaced via `moe.get_handoff_history`.
 */
interface HandoffNote {
  whatIsDone: string;        // ≤4000 chars; required
  whatRemains: string;       // ≤4000 chars; required
  pitfalls?: string;         // ≤4000 chars
  openQuestions?: string;    // ≤4000 chars
  releasedBy?: string;       // workerId
  releasedAt: string;        // ISO 8601
  reason?: string;           // ≤2000 chars; copied from release_task `reason`
  // Best-effort git-status-derived signature of the working tree at release
  // time (`v1:<head-oid>:<changeCount>:<digest>`; compared only for equality).
  // `claim_next_task` recomputes it and returns `staleHandoffDiskState: true`
  // when it differs. Absent when the daemon could not compute it (no git, not
  // a repo, timeout) — absence means "unknown", never "unchanged".
  diskState?: string;
}

/**
 * Auto-populated lifecycle counters. `firstClaimAt` is stamped on the first
 * `moe.claim_next_task`; `wallClockMs` + `doneAt` populate on `moe.qa_approve`.
 * `plannedStepCount` is refreshed every time a plan is (re-)submitted.
 */
interface TaskMetrics {
  plannedStepCount?: number;
  plannedDistinctFileCount?: number;  // distinct affectedFiles + newFiles across all plan steps
  executedStepCount?: number;
  reopenCount?: number;
  rejectCount?: number;
  wallClockMs?: number;      // first claim → DONE
  firstClaimAt?: string;     // ISO 8601
  doneAt?: string;           // ISO 8601
  agentToolCallCount?: number;             // sum of AGENT_TOOL_EVENT for this task
  agentToolBreakdown?: Record<string, number>;  // tool name → count
}

/**
 * DEPRECATED — the legacy shape of `Task.budget`, kept here only so anyone
 * reading an old on-disk task record can decode it. The daemon no longer
 * constructs, reads or enforces it: the wall-clock warn feature (a one-shot
 * 80% warning then a 100% escalation to `#governors`) was removed because its
 * clock measured calendar time from the first claim, so it counted BLOCKED
 * time and fired a false "escalate or wrap up" on any transition out of a long
 * park. `Task.budget` is typed `unknown` today; a legacy record carrying this
 * shape still loads untouched, and nothing writes it.
 */
interface TaskBudget {
  wallClockMs?: number;
  warnedAt?: string;         // ISO 8601 — set once the 80% mark trips
  escalatedAt?: string;      // ISO 8601 — set once the 100% mark trips
}

/** Set by `moe.submit_plan` (CONTROL mode) when a governor exists to critique. */
interface PendingPlanCritique {
  criticWorkerId: string;
  requestedAt: string;
}

/** Written by `moe.submit_plan_critique`; clears `pendingPlanCritique`. */
interface PlanCritiqueResult {
  verdict: 'pass' | 'block';
  concerns?: string[];       // each ≤1000 chars; required when verdict='block'
  category?: 'size' | 'correctness' | 'rails' | 'dependency' | 'uncategorized'; // As sent; 'uncategorized' = a block sent without one; absent on a pass sent without one and on the daemon size critic's block
  reviewedBy: string;        // workerId or "governor"
  reviewedAt: string;        // ISO 8601
}
```

### Reopen cap

```typescript
export const MAX_REOPENS_DEFAULT = 3;
```

`moe.qa_reject` auto-flips a task from `REVIEW` back to `PLANNING` when either:

1. `reopenCount ≥ MAX_REOPENS_DEFAULT` and the task has had no cap re-plan yet (`capReplanAt` unset), or
2. The same DoD item has been recorded in `failedDodItems[]` two or more times.

In both cases the architect (not the worker) is expected to pick up the re-plan; the daemon cross-posts a heads-up to `#architects` and emits a `TASK_REOPENED` activity event with the rejection history.

The cap is the same for every task: there is no per-task override. Once `capReplanAt` is set, a rejection past the cap (`reopenCount ≥ MAX_REOPENS_DEFAULT + 1`) parks the task in `REVIEW` for a human (`needsHumanReview`) instead of flipping it again.

---

## Worker

**File:** `.moe/workers/{worker-id}.json`

```typescript
interface Worker {
  // Identity
  id: string;                    // "worker-abc123"
  type: WorkerType;              // AI provider
  
  // Assignment
  projectId: string;
  epicId: string;
  
  // Current work
  currentTaskId: string | null;
  status: WorkerStatus;
  
  // Git
  branch: string;                // "moe/epic-e1f2/worker-abc123"
  modifiedFiles: string[];       // Files touched this session
  
  // Runtime
  startedAt: string;
  lastActivityAt: string;
  
  // Errors
  lastError: string | null;
  errorCount: number;

  // Team membership
  teamId: string | null;         // Reference to Team (null = solo worker)

  // Chat cursors — per-channel last-read message ID
  chatCursors?: Record<string, string>;  // { channelId: lastReadMessageId }

  // Claude account rotation: the account the seat's current claude launch runs under.
  // Set by every moe.lease_account; null when the lease gave no account. See Claude Accounts.
  accountId?: string | null;

  // ISO deadline of a wrapper_restart reload hold (settings.reloadHoldMs); absent or null = no hold.
  // Cleared by the seat's next claim_next_task or by any full deregister.
  reloadHoldUntil?: string | null;
}

type WorkerType =
  | 'CLAUDE'    // Claude Code CLI
  | 'CODEX'     // OpenAI Codex CLI
  | 'GEMINI'    // gemini mode: runs the Antigravity CLI (agy)
  | 'GROK'      // xAI Grok Build CLI
  | 'COPILOT';  // GitHub Copilot CLI
// NOTE: worker.type is the CLI a seat reports; the daemon cannot check which CLI really runs.
// The launchers (scripts/moe-agent.{sh,ps1}) export MOE_WORKER_TYPE from the CLI they start:
// CLAUDE, CODEX, GEMINI, GROK or COPILOT (any other command is CLAUDE). moe-proxy adds it as workerType
// to claim_next_task and join_team unless the call sets its own. The daemon keeps an exact,
// case-sensitive name and records any other value as 'CLAUDE'. An omitted workerType keeps an
// existing record's type and makes a new record 'CLAUDE'. A governor record that
// enter_governance rebuilds after a purge is 'CLAUDE' until the seat reports again.

type WorkerStatus =
  | 'IDLE'              // Connected, no task
  | 'READING_CONTEXT'   // Loading project/epic/task
  | 'PLANNING'          // Creating implementation plan
  | 'AWAITING_APPROVAL' // Plan submitted, waiting
  | 'CODING'            // Executing steps
  | 'BLOCKED'           // Stuck, needs human help
  | 'GOVERNING'         // Governor overseeing in-flight work via chat (set by moe.enter_governance)
  | 'DEAD';             // Terminal: deregistered. Tasks released, record
                        // retained for idempotency/post-mortem, dropped from the UI, pruned later.
```

**Example:**

```json
{
  "id": "worker-w1x2y3z4",
  "type": "CLAUDE",
  
  "projectId": "proj-a1b2c3d4",
  "epicId": "epic-e1f2g3h4",
  
  "currentTaskId": "task-t1u2v3w4",
  "status": "CODING",
  
  "branch": "moe/epic-e1f2/worker-w1x2",
  "modifiedFiles": [
    "src/lib/validations/auth.ts",
    "src/components/auth/LoginForm.tsx"
  ],
  
  "startedAt": "2025-02-02T13:00:00Z",
  "lastActivityAt": "2025-02-02T14:05:00Z",
  
  "lastError": null,
  "errorCount": 0,

  "teamId": null
}
```

---

## Team

**File:** `.moe/teams/{team-id}.json`

Teams are logical groupings of workers. Teams can be role-based (architect/worker/qa/governor) or project-wide (no role). Team members bypass the per-epic per-status constraint, allowing multiple workers to work on different tasks in the same epic simultaneously.

`TeamRole` also describes the role of a seat. No team has the Excellence role: `moe.create_team` refuses `excellence`. On a team without a role, the `excellence-` worker id prefix supplies it.

```typescript
type TeamRole = 'architect' | 'worker' | 'qa' | 'governor' | 'excellence';

interface Team {
  // Identity
  id: string;                    // "team-abc123"
  projectId: string;             // Reference to parent project

  // Configuration
  name: string;                  // "Coders"
  role: TeamRole | null;         // Optional team role (null = project team)
  memberIds: string[];           // Worker IDs belonging to this team
  formerMemberIds?: string[];    // Eviction tombstone: members whose worker record was deleted (stale sweep, DEAD prune, restart purge) or DEAD members a join into a full team evicted; read only to auto-rejoin a returning worker, never counted toward maxSize; cleared when it joins or leaves any team
  maxSize: number;               // Maximum members (default 10)

  // Timestamps
  createdAt: string;
  updatedAt: string;
}
```

**Example:**

```json
{
  "id": "team-a1b2c3d4",
  "projectId": "proj-a1b2c3d4",
  "name": "Coders",
  "role": null,
  "memberIds": ["worker-w1x2y3z4", "worker-w5x6y7z8"],
  "maxSize": 10,
  "createdAt": "2025-02-03T10:00:00Z",
  "updatedAt": "2025-02-03T10:05:00Z"
}
```

**Key behavior:** When a worker belongs to a team, `claim_next_task` allows them to claim tasks in an epic that already has another team member working on it (same status). Solo workers (no team) retain the existing one-worker-per-status-per-epic constraint.

---

## Resource

**File:** `.moe/resources/{resource-id}.json`

Runtime state of one shared resource — daemon-owned leases over exclusive-use infrastructure (a benchmark box, a staging DB, a GPU). Agents acquire or queue via the `moe.acquire_resource` / `moe.release_resource` / `moe.list_resources` / `moe.wait_for_resource` tools (contracts in docs/MCP_SERVER.md, `## Shared Resources`); the daemon grants FIFO-by-priority as capacity frees, and a task `BLOCKED` on a resource (`task.blockedResourceId`) is auto-unblocked when its lease is granted. Per-resource configuration lives in `settings.resources` on the Project (see `ResourceSettings` above); the file here holds only runtime state. The resource id doubles as the filename and must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`.

```typescript
interface ResourceState {
  id: string;                    // "benchmark-box" — the resource id, also the filename
  holders: ResourceLease[];      // Active leases; length ≤ resolved capacity (default 1)
  queue: ResourceQueueEntry[];   // Waiters; granted in priority-then-FIFO order
  createdAt: string;             // ISO 8601 — first acquire auto-creates the file
  updatedAt: string;             // ISO 8601
}

// An active lease. Keyed by taskId — NOT workerId — so it survives CLI
// respawns and the daemon-restart worker purge.
interface ResourceLease {
  taskId: string;
  workerId: string;              // Most recent worker acting for the task; it may release the
                                 // lease only while no other seat holds the task (or by pinning
                                 // taskId + acquiredAt), the assignee always (moe.release_resource)
  note?: string;                 // What the holder is running (≤500 chars)
  etaMs?: number;                // Holder's own wall-clock estimate; informational only
  acquiredAt: string;            // ISO 8601
  expiresAt: string;             // Hard cap: acquiredAt + maxLeaseMs; the reap pass
                                 // force-releases past this (bounds a crashed holder)
}

interface ResourceQueueEntry {
  taskId: string;
  workerId: string;
  note?: string;
  requestedAt: string;           // ISO 8601 — FIFO tiebreak within equal task priority
}
```

**Example:**

```json
{
  "id": "benchmark-box",
  "holders": [
    {
      "taskId": "task-t1u2v3w4",
      "workerId": "worker-w1x2y3z4",
      "note": "full perf sweep on the auth service",
      "etaMs": 7200000,
      "acquiredAt": "2026-08-02T10:00:00Z",
      "expiresAt": "2026-08-03T10:00:00Z"
    }
  ],
  "queue": [
    {
      "taskId": "task-q5r6s7t8",
      "workerId": "worker-w5x6y7z8",
      "note": "baseline run before the cache change",
      "requestedAt": "2026-08-02T10:15:00Z"
    }
  ],
  "createdAt": "2026-08-02T10:00:00Z",
  "updatedAt": "2026-08-02T10:15:00Z"
}
```

---

## ExecutionAttempt

**File:** `.moe/attempts/{attempt-id}.json` (one file per attempt)

One execution of one task by one worker seat. `moe.claim_next_task` opens one whenever it assigns a named worker, and returns its `attemptId` and `generation` beside `task`. A [Candidate](#candidate) names the attempt that produced its bytes. `moe.record_candidate` and `moe.release_task` refuse an attempt that is no longer the task's current one with `ATTEMPT_SUPERSEDED`. `moe.finalize_attempt` answers an attempt that is already `closed` with an idempotent success before that fence, and a superseded attempt is always `closed`, so it refuses `ATTEMPT_SUPERSEDED` only when the `generation` it is given does not match the open attempt's. Only `packages/moe-daemon/src/state/attemptStore.ts` writes the file, and it persists before it publishes. Purely additive: no `schemaVersion` bump and no migration.

```typescript
interface ExecutionAttempt {
  id: string;                 // "attempt-<32 hex>", also the filename
  taskId: string;
  workerId: string;           // The seat that opened it; not necessarily the row's current assignee
  runnerId: string;           // The runner session; a claim-opened attempt records the worker id
  generation: number;         // Fencing token: per task, starts at 1, (max over every prior attempt) + 1, never reused
  workspace: string;          // The checkout it runs against: the project path, or the task worktree for a worktree attempt
  workspaceMode?: ExecutionWorkspaceMode; // ExecutionWorkspaceMode = 'shared' | 'worktree'. Set once by the claim; absent on older records, which read as 'shared' (no migration, no version bump)
  phase: 'running' | 'finalizing' | 'reconciling' | 'closed';
  startedAt: string;          // ISO 8601
  lastPhaseAt: string;        // ISO 8601, when `phase` last changed; the reconcile window counts from it
  processStartedAt?: string;  // The runner's process identity exactly as the claim sent it (both or neither).
  host?: string;              // A hint that narrows which process, never proof that it is alive
  presenceKind?: 'process' | 'provider' | 'waiting' | 'progress'; // Latest moe.heartbeat self-report, not verified
  presenceAt?: string;        // When it was reported; never touches lastPhaseAt
  executionPolicySnapshot?: ExecutionPolicySnapshot; // Captured at claim; absent on attempts opened before it existed
  contextReceipt?: ServedContextReceipt;             // Latest served get_context read; daemon-written, never approval
  stepCompletions?: StepCompletionEvidence[];        // Strict step evidence; daemon-written, append-only, never approval
}

// The claim and get_context projection of an attempt's workspace (`workspace` in the
// moe.claim_next_task and moe.get_context replies, docs/MCP_SERVER.md). Never stored.
interface AttemptWorkspace {
  mode: ExecutionWorkspaceMode;
  path: string;
  branch: string | null;         // moe/task/<taskId> for a worktree attempt, null for shared
  target: string | null;         // The live delivery target for a worktree attempt, null for shared
}

interface ServedContextReceipt {
  id: string;                    // "ctxreceipt-<32 hex>"
  packetId: string;              // "sha256:<64 hex>" of the served payload without its servedContext block
  taskId: string;
  attemptId: string;
  generation: number;            // >= 1
  workerId: string;
  sessionId: string;             // The receiving session's incarnation (MOE_SESSION_ID), at most 255 chars
  planRevision: number;          // Task.planRevision when served
  approvedPlanRevision?: number; // Task.approvedPlanRevision when a safe integer; ABSENT, never null
  view: 'default' | 'full';
  servedAt: string;              // ISO 8601
}

interface StepCompletionEvidence {
  stepId: string;
  planRevision: number;          // The approved revision the step was completed under
  completedAt: string;           // ISO 8601
}
```

**`contextReceipt`.** One latest-wins slot, written only by `moe.get_context` (default or `view: "full"`, with a presented `sessionId`) for a `running` attempt, by its own worker, who must also be the task's assignee. `taskId`, `attemptId`, `generation` and `workerId` come from the stored attempt, never the caller. The decoder (`readContextReceipt`) is strict: an exact key set, nothing coerced. It records what was served to whom; `moe.start_step`, `moe.complete_step` and `moe.complete_task` compare it under `verified-local`, but it is never approval.

**`stepCompletions`.** Only a strict `moe.complete_step` appends to its own `running` attempt, before writing the task. A failed task write leaves an unlinked entry. A non-strict completion never links it. The decoder (`readStepCompletions`) requires exactly `stepId`, `planRevision` and `completedAt`; malformed evidence fails closed with `INVALID_INPUT`.

Strict `moe.complete_task` requires the task's link to the matching entry for that step at the approved revision. The attempt must be current unless a later landing failed: `landingRetry.count > landingCount` and the step's readable `completedAt` is no later than the readable `landingRetry.at`. A retry reads the named earlier attempt, not a copy. Unlinked entries remain history, never approval or proof of completion. See **Strict completion** under `moe.complete_task` in [`docs/MCP_SERVER.md`](MCP_SERVER.md).

Phase changes (restart parking, reattach, finalizing, closing) keep both fields.

**Phases.** A task has at most one attempt that is not `closed`.

| From | To | By |
|---|---|---|
| (none) | `running` | a claim that names a worker. A genuine resume adopts the worker's own open attempt; any other claim first closes a leftover `running` or `reconciling` attempt of the task |
| `running` | `finalizing` | `moe.complete_task`: the row goes to REVIEW unassigned, but the bytes are not landed yet |
| `reconciling` | `finalizing` | `moe.complete_task` from a CLI that outlived a daemon restart and completes before its runner reattaches; the same REVIEW hand-off |
| `running` | `reconciling` | a daemon restart, when the task is still assigned to the attempt's worker: the row is held, not released |
| `reconciling` | `running` | `moe.reattach_attempt` with the exact recorded identity |
| `running`, `reconciling` | `closed` | a hand-back of the row (a release, `qa_reject`, a seat-freeing `report_blocked`, …), the worker's `moe.deregister_worker`, a restart that finds the seat already gave the task up, or `reconcileWindowMs` (default 2 h) without a reattach |
| `finalizing` | `closed` | only the ends listed under `moe.finalize_attempt` → **Every end of a finalizing attempt** in docs/MCP_SERVER.md, the runner's own `moe.finalize_attempt` first; never an idle signal |

While an attempt is `finalizing`, its worker's next claim, an explicit-`taskId` `moe.claim_next_task` of the task by any other seat, `moe.qa_approve` and a move of the task into `DONE` or `ARCHIVED` are refused with retryable `-32002` / `ATTEMPT_FINALIZING`; the ranked claim pool and `moe.wait_for_task` skip the row instead of refusing it. The outcome a runner reports to `moe.finalize_attempt` is not stored on the attempt. The durable landing record is the completion entry `moe.record_commit` writes into `task.commits`, plus a [DeliveryReceipt](#deliveryreceipt) when the landing ran a quality gate.

---

## Candidate

**File:** `.moe/candidates/{candidate-id}.json` (one file per candidate)

The exact bytes a task is offering for delivery, frozen so that review and checks can bind to something immutable instead of to a moving working tree. The runner records a candidate through `moe.record_candidate` (contract in docs/MCP_SERVER.md), and only `packages/moe-daemon/src/state/candidateStore.ts` writes the file. The addition is purely additive, with no `schemaVersion` bump and no migration. A project that has never recorded a candidate has no `candidates/` directory and loads an empty collection.

```typescript
interface Candidate {
  readonly id: string;             // "cand-<32 hex>" when the daemon generates it; a caller-supplied
                                   // id must match [A-Za-z0-9_-]{1,128} and must not differ from an
                                   // existing candidate's id only by case. Also the filename.
  readonly attemptId: string;      // The ExecutionAttempt (.moe/attempts/) that produced the bytes;
                                   // must exist and belong to taskId when the candidate is recorded
  readonly taskId: string;
  readonly baseRevision: string;   // Runner-REPORTED commit sha (7-40 hex) the bytes were built on
  readonly treeSha: string;        // Runner-REPORTED tree or commit sha (7-40 hex) naming the bytes
  readonly deliveryTarget: string; // Where the runner intends to land them, e.g. "refs/heads/wave1-pilot"
  readonly protectedEntries?: readonly { readonly path: string; readonly oid: string }[];
                                   // CQ-V01: runner-REPORTED `git ls-tree -r` entries for the task's protected
                                   // check paths in this tree (<=2000, normalized paths, lowercase 40-hex oids,
                                   // strictly ascending by UTF-8 bytes). Absent = not measured; [] = none exist.
                                   // Compared with Task.requiredCheckSnapshot; never verified against git
  readonly createdAt: string;      // ISO 8601, the daemon's clock at first record (never the caller's)
}
```

**Immutability.** A candidate is never edited. By design it has no `updatedAt` field, and the store has no update, patch or delete path. **A changed tree yields a new candidate with a new id.** Re-recording an existing id with any field different is refused with `CANDIDATE_IMMUTABLE`. The single exception is a byte-identical re-record: it returns the stored candidate unchanged and writes nothing, so a runner that retries after a crash is safe. A candidate is removed only with its task: `moe.delete_task` drops a deleted task's candidates, with their check runs and receipts, and its reviews; an archived task keeps them.

**Ids are compared case-insensitively for existence.** A record is one file, `<id>.json`, and NTFS and a default APFS volume treat `Cand-1.json` and `cand-1.json` as the same file, so recording `cand-1` beside a stored `Cand-1` would silently overwrite it. Such an id is refused `-32002` / `CANDIDATE_ID_CASE_COLLISION`, with `context.candidateId` (the stored id) and `context.requestedId`, whatever its fields, and nothing is written. The rule holds on every filesystem, so a `.moe/` directory stays safe to open on any of them. A stored id keeps the case it was given, and reference fields such as a check run's `candidateId` are matched exactly. Check runs and reviews follow the same rule. Not covered: records that already collided before this rule (two files written on a case-sensitive filesystem) are left alone, and an operator resolves those by hand.

**Provenance.** `baseRevision` and `treeSha` are what the runner *reported*. The daemon is state-only and never consults git about them, so it checks their shape and nothing else. The shape is 7-40 hex, the same one `moe.record_commit` accepts for `sha`: SHA-1 object format only; see `autoCommit` in CONFIGURATION.md for sha256 repositories. The daemon has neither observed nor verified these values, so a consumer that needs proof must re-derive it from the repository.

**Queries.** Candidates are listed per task or per attempt, ordered by `createdAt` and then `id`, so ties are deterministic.

**Example:**

```json
{
  "id": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
  "attemptId": "attempt-8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b",
  "taskId": "task-t1u2v3w4",
  "baseRevision": "0fc21ecd70e45e029c544a19e792d05129adccbb",
  "treeSha": "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
  "deliveryTarget": "refs/heads/wave1-pilot",
  "createdAt": "2026-09-11T03:00:00.000Z"
}
```

---

## Review

**File:** `.moe/reviews/{review-id}.json` (one file per decision)

One QA decision, bound to the exact [Candidate](#candidate) it was made against. Without the binding an approval issued after reading candidate A silently blesses whatever the task holds by the time it lands; the `candidateId` is what makes the decision mean something. Written by `moe.qa_approve` and `moe.qa_reject` (contracts in docs/MCP_SERVER.md), and only `packages/moe-daemon/src/state/reviewStore.ts` writes the file. Purely additive: no `schemaVersion` bump and no migration. A project that has never recorded a candidate never gets a `reviews/` directory and loads an empty collection.

```typescript
interface Review {
  readonly id: string;          // "review-<32 hex>" when the daemon generates it; a caller-supplied
                                // id must match [A-Za-z0-9_-]{1,128} and must not differ from an
                                // existing review's id only by case. Also the filename.
  readonly taskId: string;
  readonly candidateId: string; // The Candidate the decision was made against — the task's CURRENT
                                // candidate, already checked against the one the reviewer named
  readonly reviewerId: string;  // Worker seat that decided, or "human" on the IDE/human path
  readonly decision: 'approve' | 'reject';
  readonly summary: string;     // qa_approve's summary, or qa_reject's reason
  readonly createdAt: string;   // ISO 8601, the daemon's clock (never the caller's)
}
```

**Append-only.** A review is never edited, and never deleted while its task exists (`moe.delete_task` drops a deleted task's reviews). The store has no update, patch or delete path, and that absence is the rule rather than a convention — a later caller cannot misuse a function that does not exist. **Reviewing a reopened task again appends a SECOND record**; it does not rewrite the first. Nor can a reused `id` rewrite one: a same-id record that differs in any caller-supplied field is refused `-32002` / `REVIEW_IMMUTABLE`, with `context.reviewId` and `context.differingFields`, and nothing is written. An identical same-id record is an idempotent no-op that returns the stored review, its `createdAt` included, and writes nothing, so a retry after a crash makes progress. Nor can an id that differs from a stored one only by case: on NTFS and a default APFS volume it names the same file, so it is refused `-32002` / `REVIEW_ID_CASE_COLLISION`, with `context.reviewId` (the stored id) and `context.requestedId`, and nothing is written (the rule, and what it does not cover, is under [Candidate](#candidate)). A task's review history is therefore the full ordered list of decisions ever made about it, including rejections that were later fixed.

**Binding.** The `candidateId` is never taken on trust from the caller. `qa_approve`/`qa_reject` resolve the task's current candidate (the last by `createdAt`, then `id`) and refuse with `CANDIDATE_MISMATCH` when the caller names a different one, so a stored review can only ever name bytes that were current at the moment of the decision.

**Incremental adoption.** A task with no candidate recorded produces **no** review — even when the caller names a `candidateId`, which then binds nothing — and both tools behave exactly as they did before the binding existed, adding no warning. This is deliberate: a project that never records candidates must keep working, and there is nothing truthful to bind a review to.

**Queries.** Reviews are listed per task, ordered by `createdAt` and then `id`, so ties are deterministic. Every read, and the record `recordReview` returns, is a copy: editing it cannot change the stored review.

**Example:**

```json
{
  "id": "review-7c6b5a4938271605f4e3d2c1b0a99887",
  "taskId": "task-t1u2v3w4",
  "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
  "reviewerId": "qa-8db40c97",
  "decision": "approve",
  "summary": "Re-ran npx vitest run src/tools/qaApprove.test.ts: 21 passed. All 7 DoD items verified.",
  "createdAt": "2026-09-11T03:10:00.000Z"
}
```

---

## CheckRun

**File:** `.moe/checks/{check-run-id}.json` (one file per run)

What a check reported about one [Candidate](#candidate)'s exact bytes: the command, its exit code, the end of its output, the runner the report names, and where the report says the result came from. Binding the result to the candidate's tree lets a later gate ask about exactly those bytes instead of about a task. Only `packages/moe-daemon/src/state/checkRunStore.ts` writes the file; a runner records one through the `moe.record_check_run` MCP tool (docs/MCP_SERVER.md). Purely additive: no `schemaVersion` bump and no migration. A project that has never recorded a check run has no `checks/` directory and loads an empty collection.

```typescript
interface CheckRun {
  readonly id: string;           // "check-<32 hex>" when the daemon generates it; a caller-supplied
                                 // id must match [A-Za-z0-9_-]{1,128} and must not differ from an
                                 // existing check run's id only by case. Also the filename.
  readonly candidateId: string;  // The Candidate whose bytes were checked; must exist when recorded
  readonly treeSha: string;      // The tree the reporter says it checked (7-40 hex). Must equal the
                                 // candidate's treeSha exactly when recorded: no prefix match, no case folding
  readonly command: string;      // Exactly as reported, never trimmed and never run; at most 1000 UTF-16 code units
  readonly exitCode: number;     // Any signed safe integer. A failing run is recorded like a passing one
  readonly outputTail: string;   // The END of the output, at most 16384 UTF-8 BYTES; "" when none was sent
  readonly runnerId: string;     // The runner the report names: reported, not authenticated
  readonly source: 'runner-observed' | 'agent-reported';
  // Optional execution identities: REPORTED, absent on rows recorded without them (no key at all)
  readonly outcome?: CheckOutcome;   // How the run ended; see Outcomes below
  readonly planRevision?: number;    // The Task.planRevision the reporter ran under; a safe integer >= 1
  readonly environment?: string;     // Opaque execution-environment identity (e.g. an image digest):
                                     // non-blank, at most 255 chars, no control characters, kept verbatim
  readonly dispatchId?: string;      // The dispatch request this run answers; [A-Za-z0-9_-]{1,128}
  readonly attemptId?: string;       // The ExecutionAttempt the check ran under: the producer's or a
                                     // REVIEWER's. Distinct from Candidate.attemptId (always the producer)
  readonly createdAt?: string;   // ISO 8601, the daemon's clock at first record (never the caller's).
                                 // Optional only so rows written before the field existed still load
}

type CheckOutcome = 'passed' | 'code-failure' | 'infra-failure' | 'timeout' | 'skipped' | 'inconclusive';
```

**Outcomes.** `passed`: ran to completion and passed (exit 0). `code-failure`: ran to completion and the code under test failed (nonzero exit). `infra-failure`: the runner or environment failed, which says nothing about the code. `timeout`: stopped at its time budget. `skipped`: never ran. `inconclusive`: ran, but the result cannot be judged. Recording enforces coherence: `passed` requires `exitCode` 0 and `code-failure` a nonzero one; every other outcome takes the exit code as reported. Only `passed` can ever satisfy a gate: a run with any other recorded outcome, or an incoherent or unrecognised stored one, never counts, even at exit 0.

**Provenance and compatibility.** The five identities are *reported*, like `treeSha`: shape-validated, never authenticated. A row without them, recorded before they existed or by a reporter that sends none, is an unclassified legacy report, and policy judges it by the exit-code rule alone. Nothing is defaulted, inferred (no `outcome` from `exitCode`) or backfilled, no stored row is rewritten, and an identity-less report stores exactly the pre-identity key set. No `schemaVersion` bump.

**Provenance.** `source` is *declared* provenance. The daemon never executes the command and does not authenticate whoever reports it, so `runner-observed` is a claim about where the result came from — not proof that the command ran, and not a verified identity. There is no third value and no default. `runnerId` is likewise only what the report says.

**Output tail.** The stored tail is capped at **16384 bytes of UTF-8** (16 KiB) — bytes, not characters, so a multibyte log keeps fewer characters than an ASCII one. The kept portion is the **end** of the log, and it always begins on a whole character: when the cut would split a character, it moves forward past that character instead of storing part of it, so the cut never adds a replacement character (U+FFFD). Malformed input, such as a lone UTF-16 surrogate, is first normalized to U+FFFD, deterministically. An absent tail is stored as `""`.

**Many runs per candidate.** A candidate accumulates check runs. There is never one row per candidate that a later run overwrites: running a check again is a new record under a new id, and the history keeps every result, failures included.

**Immutability.** A check run is never edited, and never deleted while its task exists (`moe.delete_task` drops it with its candidate); the store has no update or delete path. Re-recording an existing id is compared field by field *after* normalization (the bounded tail, and `""` for an absent one). An identical report is an idempotent no-op that returns the stored run, `createdAt` included, and writes nothing, so a runner retrying after a crash makes progress. Any difference is refused. An id that differs from a stored run's id only by case is refused too (`CHECK_RUN_ID_CASE_COLLISION`, below): on NTFS and a default APFS volume it names the same file (the rule, and what it does not cover, is under [Candidate](#candidate)).

**Refusals.** Checked in this order; every refusal writes nothing:

1. Malformed input: `-32602` `INVALID_INPUT` or `MISSING_REQUIRED` (see the CheckRun validation rules below).
2. `candidateId` names no candidate: `-32001` `CANDIDATE_NOT_FOUND`, with `context.candidateId`. No candidate is ever created on the caller's behalf.
3. `treeSha` is not exactly the candidate's tree: `-32002` `CHECK_RUN_TREE_MISMATCH`, with `context.candidateId`, `context.expectedTreeSha` and `context.actualTreeSha`.
4. The id already holds a different run: `-32002` `CHECK_RUN_IMMUTABLE`, with `context.checkRunId` and `context.differingFields`.
5. The id differs from a stored run's id only by case: `-32002` `CHECK_RUN_ID_CASE_COLLISION`, with `context.checkRunId` (the stored id) and `context.requestedId`.
6. A supplied `attemptId` names no attempt: `-32001` `ATTEMPT_NOT_FOUND`; or an attempt of another task than the candidate's: `-32002` `ATTEMPT_ID_TASK_MISMATCH`. This is referential integrity only, with no phase or fencing gate: a reviewer's attempt and a closed producer attempt are both valid. It follows the same-id checks, so an identical crash retry still returns its stored run.

A failed write reaches the caller as an error, and the run is published nowhere.

**Recording is not eligibility.** Recording checks shape, that the candidate exists, that the reported tree is the candidate's, and that a supplied `attemptId` is an attempt of the candidate's task. Whether a stored run satisfies a gate — its command, its exit code, its outcome, its source — is decided later, by policy. Loading never re-checks or repairs a row: a historical row with no `createdAt`, or with a tree or command no gate would accept, loads unchanged.

**Queries.** Runs are listed per candidate: rows without a `createdAt` first, then by `createdAt`, then by `id`, so ties are deterministic. Every read, and the record `recordCheckRun` returns, is a copy: editing it cannot change the stored run.

**Example:**

```json
{
  "id": "check-5e4d3c2b1a09f8e7d6c5b4a392817065",
  "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
  "treeSha": "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
  "command": "node gate.cjs",
  "exitCode": 1,
  "outputTail": "1 failing: expected 0 lint errors, found 3",
  "runnerId": "runner-pilot",
  "source": "runner-observed",
  "createdAt": "2026-09-11T03:20:00.000Z"
}
```

---

## CheckDispatch

**File:** `.moe/checks/dispatches/{dispatch-id}.json` (one file per dispatch)

Which check an authenticated runner was asked to run, pinned to the task's current [Candidate](#candidate), that candidate's tree and the task's current approved plan revision while they are current. The runner records one through `moe.record_check_dispatch` over the authenticated `/runner` channel (docs/MCP_SERVER.md, **Runner channel**). Only `packages/moe-daemon/src/state/checkObservationStore.ts` writes the file. `runnerId` comes from the channel, never from an argument, and `treeSha` from the candidate. Purely additive: no `schemaVersion` bump and no migration. The subdirectory is never loaded as check runs.

```typescript
interface CheckDispatch {
  readonly id: string;           // "dispatch-<32 hex>" when the daemon generates it; a caller-supplied id
                                 // matches [A-Za-z0-9_-]{1,128} and must not differ from a stored one only by case
  readonly taskId: string;
  readonly candidateId: string;  // The task's current candidate when recorded
  readonly treeSha: string;      // That candidate's treeSha, copied from the candidate
  readonly planRevision: number; // The task's planRevision, equal to its approvedPlanRevision, when recorded (>= 1)
  readonly command: string;      // Verbatim, under the CheckRun command rule (non-blank, at most 1000 UTF-16 code units)
  readonly checkId?: string;     // Optional protected check id, [A-Za-z0-9][A-Za-z0-9._-]{0,63}
  readonly environment: string;  // Opaque, verbatim, compared exactly (non-blank, at most 255 chars, no control chars)
  readonly runnerId: string;     // The authenticated channel's runner-<16 hex>
  readonly createdAt: string;    // ISO 8601, the daemon's clock
}
```

**Immutability.** A dispatch is never edited or deleted. A same-id dispatch that repeats `taskId`, `candidateId`, `planRevision`, `command`, `checkId`, `environment` and `runnerId` returns the stored one; any difference is refused (`CHECK_DISPATCH_IMMUTABLE`). That check precedes the currency checks, so a crash retry still replays once its candidate is superseded. A superseded candidate never gets a new dispatch (`CHECK_DISPATCH_NOT_CURRENT`), but its existing dispatches stay answerable.

## CheckObservation

**File:** `.moe/checks/observations/{dispatch-id}.json` (at most one per dispatch)

The marker naming the one [CheckRun](#checkrun) a runner observed for a [CheckDispatch](#checkdispatch). It is written by `moe.record_check_observation` after the run itself, which is a `runner-observed` CheckRun whose `candidateId`, `treeSha`, `command`, `planRevision`, `environment` and `dispatchId` are the dispatch's and whose `runnerId` is the channel's. Only `packages/moe-daemon/src/state/checkObservationStore.ts` writes the file.

```typescript
interface CheckObservation {
  readonly id: string;           // The dispatch id (also the filename)
  readonly checkRunId: string;   // The CheckRun that answers the dispatch
  readonly runnerId: string;     // The channel runner that recorded it
  readonly createdAt: string;    // ISO 8601, the daemon's clock
  readonly report?: {            // Only when the observation carried a report
    readonly sha256: string;     // 64 hex: the digest of JSON.stringify of the stored report below
    readonly status: "complete" | "incomplete" | "malformed";
  };
}
```

**One observation per dispatch, never edited.** A run under another id for the same dispatch is refused (`CHECK_DISPATCH_ALREADY_OBSERVED`). An identical retry of the observed run returns it and writes nothing, except that it completes a marker a crash left unwritten.

**Stored report.** `.moe/checks/reports/{check-run-id}.json` holds the diagnostic report a check printed on stdout, as `packages/moe-daemon/src/toolbox/diagnostics.ts` parsed it (docs/MCP_SERVER.md `moe.record_check_observation`, **Report**). A run without a report has no file.

```typescript
interface StoredReport {
  id: string;                    // The CheckRun id (also the filename)
  tool: string | null;           // [a-z][a-z0-9-]{0,63}
  status: "complete" | "incomplete" | "malformed";
  reason: string | null;         // null only when complete
  coverage: { total: number; checked: number; skipped: number } | null;
  findings: Array<{
    rule: string;                // A rule or test id, never blank
    severity: "error" | "warning" | "info";
    message: string;
    path?: string;               // Project-relative
    symbol?: string;
    range?: { startLine: number; startColumn?: number; endLine?: number; endColumn?: number }; // One-based
    expected?: string;
    actual?: string;
    fingerprint: string;         // "sha256:<64 hex>", added by the daemon
  }>;
}
```

- `complete`: well formed, `complete: true`, `checked` plus `skipped` equal to `total`, and a run sent as `passed` or `code-failure`.
- `incomplete`: over 262144 UTF-8 bytes, a run sent with any other outcome, `complete: false`, or counts that do not add up. The parsed tool, coverage and findings are kept, except over the limit or when an unfinished run's report does not parse.
- `malformed`: not JSON, or an unknown, repeated, missing or invalid field. Nothing the tool sent is kept, and `reason` never quotes it. Where nothing is kept, `tool` and `coverage` are `null` and `findings` is empty.

**Report text.** `rule` keeps 512 UTF-16 code units, `symbol` 256, and `message`, `expected` and `actual` 2000 each; the rest is cut. Control, format and lone surrogate characters, except newline and tab, are stored as U+FFFD. The fingerprint covers `tool`, `rule`, `path`, `symbol` and `message` after those limits, so it survives a move within a file and a change of `range`, `expected` or `actual`.

**Reading a report.** The run is written first, then the report, then the marker, which commits both. Read a report only through `getCheckReport(state, run)`. It answers `null` for a run that is not authenticated or carried no report, and a `malformed` report when the file is missing or no longer matches the marker. A report is never evidence by itself: all it can do is turn a sent `passed` into a recorded `inconclusive`.

**Authenticated evidence.** `isAuthenticatedCheckRun(state, run)` is true only for a stored `runner-observed` run that a marker names, with the marker's runner and the dispatch's exact binding. A run recorded through `moe.record_check_run` has no marker, so it stays diagnostic whatever `source`, `runnerId` or `dispatchId` it carries.

---

## DeliveryReceipt

**File:** `.moe/receipts/{receipt-id}.json` (one file per landed candidate)

Where one [Candidate](#candidate)'s bytes landed, as the wrapper that landed them reported it: the target ref, where that ref pointed before and after, the revision that landed, and the push result when a push was required. Its job is crash recovery: a wrapper that dies after moving the target ref but before recording the landing asks on its next pass whether the candidate already landed, instead of landing it a second time. A wrapper records one through the `moe.record_delivery_receipt` MCP tool (docs/MCP_SERVER.md), and only `packages/moe-daemon/src/state/receiptStore.ts` writes the file. Purely additive: no `schemaVersion` bump and no migration. A project where nothing has landed has no `receipts/` directory and loads an empty collection.

```typescript
interface DeliveryReceipt {
  readonly id: string;                // "receipt-<32 hex>", always generated by the daemon. Also the filename.
  readonly candidateId: string;       // The Candidate whose bytes landed; must exist when the receipt is recorded
  readonly target: string;            // The ref the wrapper landed on, e.g. "refs/heads/wave1-pilot", as reported
  readonly targetBefore: string;      // 40 hex: where the target pointed before the landing
                                      // (git's all-zero id when the ref did not exist)
  readonly targetAfter: string;       // 40 hex: where the target pointed after the landing
  readonly landedRevision: string;    // 40 hex: the revision the wrapper reports it landed
  readonly pushResult: string | null; // The push result exactly as reported (at most 2000 chars);
                                      // null when no push was required
}
```

There is no `createdAt`: the seven fields above are the whole record, so a repeated report can leave the file byte-identical.

**Reported, never verified.** A receipt is what a wrapper *reported* about a landing it performed. The daemon is state-only: it neither performs the landing nor inspects the target ref, and it checks only the shape of each field and that the candidate exists. A receipt therefore cannot prove on its own that the bytes are where it says; a consumer that needs proof must re-derive it from the repository. Recording does not compare `target` with the candidate's `deliveryTarget`, or `targetAfter` with `landedRevision`: refusing a landing that already happened would leave a real ref move unrecorded, so the receipt says what was reported and a later policy decides what it is worth.

**One receipt per candidate, never rewritten.** The candidate, not a caller-chosen id, is the key, because a crash replay re-sends the same report with no id. A report for a candidate that already has a receipt is compared field by field with the stored one, where an absent `pushResult` and `null` count as the same:

- **Identical:** an idempotent no-op. The stored receipt is returned, nothing is written, and its file keeps the same bytes.
- **Any difference:** refused with `-32002` `DELIVERY_RECEIPT_CONFLICT`, carrying `context.candidateId`, `context.receiptId` and `context.differingFields`. Nothing is written. A second landing is exactly what a receipt exists to expose, so it is never overwritten.

The store has no update and no delete path. A receipt goes only with its task: `moe.delete_task` drops it with its candidate.

**Refusals.** Checked in this order; every refusal writes nothing:

1. Malformed input: `-32602` `INVALID_INPUT` or `MISSING_REQUIRED` (see the DeliveryReceipt validation rules below).
2. The candidate already has more than one receipt on disk, which only files placed by hand can cause: `-32002` `DELIVERY_RECEIPT_AMBIGUOUS`, with `context.candidateId` and `context.receiptIds`. Which one records the landing cannot be decided, so no answer is given and nothing more is written.
3. The report contradicts the candidate's receipt: `-32002` `DELIVERY_RECEIPT_CONFLICT` (above).
4. No receipt exists yet and `candidateId` names no candidate: `-32001` `CANDIDATE_NOT_FOUND`, with `context.candidateId`. No candidate is ever created on the caller's behalf.

The existing receipt is consulted before the candidate, so a replay always reconciles to a stored landing, even one whose candidate record is gone. A failed write reaches the caller as an error, and the receipt is published nowhere.

**Queries.** A receipt is read by id or looked up by candidate. The candidate lookup answers `null` when the candidate never landed, and refuses with `DELIVERY_RECEIPT_AMBIGUOUS` rather than choosing when more than one receipt names the candidate. Every read, and the record `recordDeliveryReceipt` returns, is a copy: editing it cannot change the stored receipt. Loading never re-checks or repairs a row.

**Example:**

```json
{
  "id": "receipt-9b8a7c6d5e4f30211f0e9d8c7b6a5948",
  "candidateId": "cand-3f9d2c1b7a6e4d5c8b9a0f1e2d3c4b5a",
  "target": "refs/heads/wave1-pilot",
  "targetBefore": "0fc21ecd70e45e029c544a19e792d05129adccbb",
  "targetAfter": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
  "landedRevision": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
  "pushResult": null
}
```

---

## Task delivery projection

**Served, never stored.** A `Task` the daemon sends a plugin over `/ws` (the `STATE_SNAPSHOT`, broadcasts and direct mutation replies, all through `WebSocketServer.servedTask`) may carry a computed `delivery` key, projected by `packages/moe-daemon/src/state/deliveryProjection.ts` from the candidate, check-run, receipt and attempt stores. It is never written to `.moe/tasks/`, and MCP responses do not carry it. The key is absent when the task has neither a candidate nor an attempt phase.

```typescript
interface TaskDelivery {
  currentCandidate?: { id: string; treeSha: string; shortSha: string; baseRevision: string }; // the task's latest Candidate; shortSha = treeSha's first 8
  latestCheckRun?: {                 // the LAST run reported on the current candidate, counted or not: display only
    command: string; exitCode: number;
    source?: 'runner-observed' | 'agent-reported'; // omitted when the stored value is not one of these
    outcome?: CheckOutcome;                        // omitted when absent (rows recorded without one) or not a CheckOutcome
  };
  requiredCheckSatisfied?: boolean;  // delivery/policy.ts's verdict on the owed checks, never the latest run's (below)
  deliveryReceipt?: { target: string; landedRevision: string };  // the current candidate's DeliveryReceipt
  attemptPhase?: 'running' | 'finalizing' | 'reconciling' | 'closed'; // the candidate's producer attempt, else the task's current one
}
```

- **`requiredCheckSatisfied`** is `evaluateDeliveryEvidence` on the checks alone: `false` while it reports a `required-check:`, `protected-check-changed:` or `required-check-untrusted-checker:` token, `protected-checks-unapproved`, `protected-checks-unmeasured` or `unreadable-required-check`, and `true` once every owed check is satisfied, so a passing `latestCheckRun` the policy does not count (an agent report, say) still reads `false`. It is absent under the `legacy` policy (except for a `verified-local` task, whose checks every policy judges), when no check is owed, and when the policy cannot be read. That covers a `verified-local` task (`EXECUTION_PROFILE_NOT_READY`) only while the daemon's held readiness is not ready.
- **Fail-soft.** A record that fails its shape check (including a latest run whose `treeSha` is not the candidate's), or a lookup that throws, drops only its own field, with a debug log. Nothing is repaired, and a bad record cannot break a board connection.
- **Clients.** The JetBrains board (`DeliveryPresentation.kt`) shows `latestCheckRun` as reported, never as proof: an exit-0 run with no `outcome` or with `passed` reads as passed, and any other outcome as not passed. It shows `requiredCheckSatisfied` separately as counted or not counted.

---

## Chat Channel

**File:** `.moe/channels/{channel-id}.json`

Channels organize chat messages by topic. Channels can be auto-created for epics and tasks when `chatAutoCreateChannels` is enabled.

```typescript
interface ChatChannel {
  // Identity
  id: string;                    // "chan-{uuid}"
  name: string;                  // "general", "epic-auth", "task-login"

  // Type and linking
  type: 'general' | 'epic' | 'task' | 'custom';
  linkedEntityId: string | null; // epicId or taskId (if type is epic/task)

  // Timestamps
  createdAt: string;             // ISO 8601
}
```

**Example:**

```json
{
  "id": "chan-a1b2c3d4",
  "name": "epic-auth",
  "type": "epic",
  "linkedEntityId": "epic-e1f2g3h4",
  "createdAt": "2025-02-01T10:00:00Z"
}
```

---

## Chat Message

**File:** `.moe/messages/{channel-id}.jsonl` (append-only, one JSON per line)

Messages use JSONL (JSON Lines) format for high-volume append-only writes. Each channel has its own message file. Messages are fetched on-demand per channel and are NOT included in `STATE_SNAPSHOT`.

```typescript
interface ChatMessage {
  // Identity
  id: string;                    // "msg-{uuid}"
  channel: string;               // channel ID

  // Content
  sender: string;                // workerId, "human", or "system"
  content: string;               // message text (max 10KB)

  // Threading and mentions
  replyTo: string | null;        // parent message ID for threading
  mentions: string[];            // parsed @mentions (workerId strings)

  // Decision linking (optional)
  decisionId?: string;           // Links to a Decision entity (set by chat_decision tool)

  // Timestamps
  timestamp: string;             // ISO 8601
}
```

**Example (one line per message in `.moe/messages/chan-a1b2c3d4.jsonl`):**

```jsonl
{"id":"msg-f1e2d3c4","channel":"chan-a1b2c3d4","sender":"worker-w1x2y3z4","content":"Starting work on the login form","replyTo":null,"mentions":[],"timestamp":"2025-02-02T14:00:00Z"}
{"id":"msg-a5b6c7d8","channel":"chan-a1b2c3d4","sender":"human","content":"@worker-w1x2y3z4 make sure to add validation","replyTo":"msg-f1e2d3c4","mentions":["worker-w1x2y3z4"],"timestamp":"2025-02-02T14:05:00Z"}
```

### @Mention Routing

Messages with `@workerId` mentions are parsed and stored in the `mentions` array. The chat router uses per-channel hop counters to prevent runaway agent-to-agent conversations:

- Each agent-to-agent routed message increments the hop counter for that channel
- Only the hops of the last `chatAgentHopWindowMs` (default 120000 = 2 min) count. A hop that would make more than `chatMaxAgentHops` (default 4) inside that window is refused and pauses routing: agent messages are stored but route to nobody, and `moe.chat_send` returns `routingPaused: true` with a `hint` saying when routing resumes
- The pause lifts by itself once the oldest hop in the window ages out. Refused posts are not hops, so retrying never extends a pause
- Human messages always reset the hop counter to 0 and lift the pause; daemon `system` messages neither count nor reset

### Storage Layout

```
.moe/
├── channels/
│   ├── chan-a1b2c3d4.json      # Channel metadata (general)
│   ├── chan-e5f6g7h8.json      # Channel metadata (epic-linked)
│   └── chan-i9j0k1l2.json      # Channel metadata (task-linked)
├── messages/
│   ├── chan-a1b2c3d4.jsonl     # Messages for general channel
│   ├── chan-e5f6g7h8.jsonl     # Messages for epic channel
│   └── chan-i9j0k1l2.jsonl     # Messages for task channel
```

**Note:** Schema version will be bumped to 5 in the migration task to create `channels/` and `messages/` directories.

---

## Decision

**File:** `.moe/decisions/{decision-id}.json`

Decisions are proposals that require human approval. Agents can propose decisions during chat conversations, and humans approve or reject them from the IDE UI.

```typescript
interface Decision {
  // Identity
  id: string;                    // "dec-{uuid}"

  // Content
  proposedBy: string;            // workerId who proposed the decision
  content: string;               // Decision text (max 10KB)

  // Status
  status: DecisionStatus;
  approvedBy: string | null;     // Who approved/rejected (workerId or "human")

  // Channel linking (optional)
  channel: string | null;        // Channel where decision was proposed
  messageId: string | null;      // System message posted to channel

  // Timestamps
  createdAt: string;             // ISO 8601
  resolvedAt: string | null;     // When approved/rejected
}

type DecisionStatus =
  | 'proposed'    // Awaiting human decision
  | 'approved'    // Human approved
  | 'rejected';   // Human rejected
```

**Example:**

```json
{
  "id": "dec-a1b2c3d4",
  "proposedBy": "worker-w1x2y3z4",
  "content": "Should we use Redis for session storage instead of in-memory?",
  "status": "proposed",
  "approvedBy": null,
  "channel": "chan-e5f6g7h8",
  "messageId": "msg-m1n2o3p4",
  "createdAt": "2025-02-02T14:00:00Z",
  "resolvedAt": null
}
```

### Storage Layout

```
.moe/
├── decisions/
│   ├── dec-a1b2c3d4.json       # Individual decision files
│   └── dec-e5f6g7h8.json
```

---

## Proposal (Rail Change Request)

**File:** `.moe/proposals/{proposal-id}.json`

```typescript
interface RailProposal {
  // Identity
  id: string;                    // "prop-abc123"
  
  // Source
  workerId: string;              // Proposing caller; legacy fallback described below
  taskId: string;                // Context
  
  // The proposal
  proposalType: ProposalType;
  targetScope: 'GLOBAL' | 'EPIC' | 'TASK';
  
  currentValue: string | null;   // Existing rail (if modifying)
  proposedValue: string;         // New rail
  reason: string;                // Why the change
  
  // Resolution
  status: ProposalStatus;
  resolvedAt: string | null;
  resolvedBy: 'HUMAN' | 'AUTO';
  
  // Timestamp
  createdAt: string;
}

type ProposalType =
  | 'ADD_RAIL'
  | 'MODIFY_RAIL'
  | 'REMOVE_RAIL';

type ProposalStatus =
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED';
```

`workerId` records the supplied nonempty caller ID, even when different from the task assignee. For legacy calls with an omitted or empty caller ID, it falls back to the task assignee, then `'unknown'` if unassigned. Existing proposal records are not rewritten; the stored shape is unchanged.

**Example:**

```json
{
  "id": "prop-p1q2r3s4",
  
  "workerId": "worker-w1x2y3z4",
  "taskId": "task-t1u2v3w4",
  
  "proposalType": "MODIFY_RAIL",
  "targetScope": "GLOBAL",
  
  "currentValue": "Use Axios for HTTP requests",
  "proposedValue": "Use native fetch for HTTP requests",
  "reason": "Codebase has 0 Axios imports. All existing code uses fetch. Consistency suggests updating the rail.",
  
  "status": "PENDING",
  "resolvedAt": null,
  "resolvedBy": null,
  
  "createdAt": "2025-02-02T14:10:00Z"
}
```

---

## Claude Accounts

Machine-level, outside every `.moe/` folder: one account list per machine, shared by every project's daemon and by the `accounts` CLI. Contracts and behaviour: `docs/MCP_SERVER.md`, **Claude Account Rotation**.

**File:** `~/.moe/claude-accounts.json` (`MOE_ACCOUNTS_FILE` overrides). Written by the daemons and the CLI (tmp + rename), mode 0600.

```typescript
interface ClaudeAccountRegistry {
  version: 1;
  switchAtPercent: number;            // 1-100, default 90: leave an account once a live usage window reaches it
  accounts: Array<{                   // fill order; at most 32
    id: string;                       // "acct-1"; [A-Za-z0-9][A-Za-z0-9_-]{0,63}
    label: string;                    // ≤64 chars, no control characters; defaults to the id
    signIn: 'subscription' | 'signed_out' | 'other';   // only "subscription" accounts are leased
    signInCheckedAt: string | null;
  }>;
}
```

Any key not listed here makes the whole file invalid: rotation turns off and the view's `error` says why, so a stray `dir` or `token` cannot ride along unnoticed.

**Folders next to the list:**
- `claude-accounts/<id>/`: the account's Claude config folder, which Claude's own `claude auth login` fills. Moe creates it and passes its path as `CLAUDE_CONFIG_DIR`. The daemon and the `accounts` CLI never open a file inside it. There are two exceptions, both in the wrapper helper `scripts/moe-account-lease.mjs`: for an interactive claude seat only, it sets `projects[<key>].hasTrustDialogAccepted` in that account's `.claude.json` (see `docs/MCP_SERVER.md`, **Claude Account Rotation**); and for a verified-local VM seat's job credential, `vm-credential` reads `.credentials.json` read-only and takes only the short-lived access token, never the refresh token, and writes nothing (renewal is left to the host's own claude; human directive 2026-11-05). Removing an account keeps the folder. A new account never reuses an id whose folder still exists.
- `claude-usage/<id>.json`: usage numbers only, with no credential and no path.

```typescript
interface AccountUsage {
  id: string;
  windows: Record<string, {           // "five_hour", "seven_day", …, as claude reports them
    percent: number | null;           // 0-100, one decimal
    resetsAt: string | null;          // null: live for 1 hour after sampledAt
    status: string | null;            // claude's status; "rejected" / "overage" mean spent
    sampledAt: string;
  }>;
  refusedUntil: string | null;        // a launch was refused at the limit; spent until then
  updatedAt: string;
}
```

**View** (`STATE_SNAPSHOT.accountRotation`, the `ACCOUNTS_UPDATED` payload):

```typescript
interface AccountRotationView {
  registryFile: string;
  switchAtPercent: number;
  error: string | null;               // why the list cannot be used; null when it is fine
  cli: { node: string; script: string };   // how the IDE runs the accounts CLI
  accounts: Array<{
    id: string;
    label: string;
    signIn: 'subscription' | 'signed_out' | 'other';
    signInCheckedAt: string | null;
    windows: Record<string, { percent: number | null; resetsAt: string | null }>;   // live windows only
    peakPercent: number | null;
    blockedUntil: string | null;      // when usage or a refusal stops blocking it; null when not blocked
    active: boolean;                  // the account the next lease picks
    seats: string[];                  // non-DEAD workers whose current launch runs under it
  }>;
}
```

---

## daemon.json (runtime)

**File:** `.moe/daemon.json` (gitignored; written only by the daemon, once its port is listening, and removed on shutdown)

```typescript
interface DaemonInfo {
  port: number;                       // 1-65535
  pid: number;                        // the daemon (`_run`) process, in the writer's own pid namespace
  startedAt: string;                  // ISO 8601
  projectPath: string;                // absolute, as the writer spells it (a drive path on Windows)
  bindHost?: string;                  // present only when not '127.0.0.1' (e.g. 'wsl', '0.0.0.0' in the Docker image)
  pidNamespace?: string;              // Linux only: `readlink /proc/self/ns/pid`, e.g. "pid:[4026531836]"; absent elsewhere
}
```

**Liveness rule** (the daemon CLI's `status`, `stop` and `start`/`init` gate, and `doctor`; `server/probeHost.ts`):

- A record from the other side of the WSL boundary (its `projectPath` form: a drive or UNC path read outside Windows,
  a POSIX path read on Windows) is judged by `/health` alone, at `foreignProbeHosts`' addresses. It is never signalled
  or removed. This rule is checked first.
- A record whose `pidNamespace` is not the reader's own (a container, another WSL distro) is judged by `/health`
  alone, at the local probe address of its `bindHost`. Its pid means nothing to the reader and is never signalled. An
  answer confirming this project and the recorded pid means running. No answer means stale: the record is removed, as
  a dead pid's is, so a restarted container starts. A reader with no namespace of its own (Windows, macOS) counts any
  well-formed value as another's. Only the exact form `pid:[<1-20 digits>]` counts; any other value is ignored.
- Any other record (no `pidNamespace`, or the reader's own) keeps the pid rules: a dead pid means stale, and a live
  one must also answer `/health` for this project with that pid.

---

## Activity Event

**File:** `.moe/activity.log` (append-only, one JSON per line)

```typescript
interface ActivityEvent {
  id: string;                    // "evt-abc123"
  timestamp: string;             // ISO 8601
  
  // Context
  projectId: string;
  epicId?: string;
  taskId?: string;
  workerId?: string;
  
  // Event
  event: ActivityEventType;
  payload: Record<string, unknown>;
}

type ActivityEventType =
  // Project
  | 'PROJECT_CREATED'
  | 'PROJECT_SETTINGS_UPDATED' // An executionProfile transition only (state/profileRollout.ts). Payload: { setting: 'executionProfile',
                               // from: <profile> | 'unreadable', to, transition: 'observe' | 'activate' | 'rollback', outcome: 'applied' | 'refused' };
                               // a refused activate adds codeName and unsupportedCapabilities [{ capability: 'vm' | 'client' | 'check', reason }];
                               // a rollback adds retainedStrictTasks, retainedStrictTaskIds, retainedStrictAttempts, retainedStrictAttemptIds
                               // (ids sorted, at most 10) and unreadableSnapshots
  | 'GLOBAL_RAILS_UPDATED'
  
  // Epic
  | 'EPIC_CREATED'
  | 'EPIC_UPDATED'
  | 'EPIC_STARTED'
  | 'EPIC_COMPLETED'
  
  // Task
  | 'TASK_CREATED'
  | 'TASK_UPDATED'
  | 'TASK_STARTED'
  | 'PLAN_SUBMITTED'
  | 'PLAN_APPROVED'
  | 'PLAN_REJECTED'
  | 'STEP_STARTED'
  | 'STEP_COMPLETED'
  | 'TASK_COMPLETED'
  | 'PR_OPENED'
  | 'TASK_REOPENED'
  | 'TASK_BLOCKED'       // Task flipped to BLOCKED (moe.report_blocked / set_task_status)
  | 'TASK_UNBLOCKED'     // Block cleared: resource grant, dependency auto-unblock (all blockedOnTaskIds
                         // DONE/ARCHIVED — event-driven or sweep backstop), moe.unblock_worker { resolveBlocks: true }, or set_task_status
  | 'TASK_BLOCK_PARKED'    // reserved: deferred unassigned-BLOCKED park sweep (settings.parkUnassignedBlocked), never emitted yet
  | 'TASK_COMMIT_RECORDED' // moe.record_commit persisted a landing outcome (commit appended, or refused/failed/nothing recorded); an owner-guard refusal is logged with no task change
  | 'TASK_FILES_DECLARED'  // moe.declare_files unioned paths into task.declaredFiles
  | 'TASK_DEPENDENCIES_SET' // moe.set_task_dependencies replaced or edited task.dependsOn (a no-op edit records nothing)
  | 'TASK_PRIORITY_SET'    // moe.set_task_priority changed task.priority
  
  // Worker
  | 'WORKER_CONNECTED'
  | 'WORKER_DISCONNECTED'
  | 'WORKER_ERROR'
  | 'WORKER_BLOCKED'
  | 'WORKER_RELEASED'    // Task released from worker via moe.release_task
  | 'WORKER_GOVERNING'   // Governor entered governance mode via moe.enter_governance

  // Claude account rotation (see Claude Accounts)
  | 'ACCOUNT_SWITCHED'   // Launches moved accounts. Payload: { workerId, from, to, fromPeakPercent, switchAtPercent, reason }
  | 'ACCOUNTS_EXHAUSTED' // Every signed-in account is spent (once per episode). Payload: { workerId, accounts, retryAt, switchAtPercent }
  | 'ACCOUNT_SIGNED_OUT' // A wrapper probe found an account signed out or off its subscription. Payload: { accountId, state, workerId }

  // Shared resources
  | 'RESOURCE_ACQUIRED'      // Lease granted directly on moe.acquire_resource
  | 'RESOURCE_QUEUED'        // Capacity full — task enqueued
  | 'RESOURCE_RELEASED'      // Lease released (payload `forced: true` on governor/reaper force-release)
  | 'RESOURCE_GRANTED'       // Queue entry promoted to a lease as capacity freed
  | 'RESOURCE_LEASE_EXPIRED' // Reap pass force-released a lease past expiresAt
  
  // Proposal
  | 'PROPOSAL_CREATED'
  | 'PROPOSAL_APPROVED'
  | 'PROPOSAL_REJECTED'

  // Team
  | 'TEAM_CREATED'
  | 'TEAM_UPDATED'
  | 'TEAM_DELETED'
  | 'TEAM_MEMBER_ADDED'
  | 'TEAM_MEMBER_REMOVED'

  // Chat
  | 'MESSAGE_CREATED'
  | 'CHANNEL_CREATED'

  // Decisions
  | 'DECISION_PROPOSED'
  | 'DECISION_APPROVED'
  | 'DECISION_REJECTED'

  // Telemetry — one entry per `AGENT_TOOL_EVENT` WS message from the IDE plugin's
  // PostToolUse hook. Payload: { workerId, tool, durationMs? }
  | 'AGENT_TOOL_EVENT';
```

**Example (one line per event):**

```jsonl
{"id":"evt-001","timestamp":"2025-02-02T10:00:00Z","projectId":"proj-a1b2","event":"PROJECT_CREATED","payload":{"name":"Cordum"}}
{"id":"evt-002","timestamp":"2025-02-02T10:05:00Z","projectId":"proj-a1b2","epicId":"epic-e1f2","event":"EPIC_CREATED","payload":{"title":"Auth Module"}}
{"id":"evt-003","timestamp":"2025-02-02T10:10:00Z","projectId":"proj-a1b2","epicId":"epic-e1f2","taskId":"task-t1u2","event":"TASK_CREATED","payload":{"title":"Login form"}}
{"id":"evt-004","timestamp":"2025-02-02T13:00:00Z","projectId":"proj-a1b2","workerId":"worker-w1x2","event":"WORKER_CONNECTED","payload":{"type":"CLAUDE","epicId":"epic-e1f2"}}
{"id":"evt-005","timestamp":"2025-02-02T14:00:00Z","projectId":"proj-a1b2","taskId":"task-t1u2","workerId":"worker-w1x2","event":"PLAN_SUBMITTED","payload":{"stepCount":4}}
```

---

## Schema Versioning and Migrations

The daemon supports schema versioning to safely evolve the `.moe/` file structure over time.

### Schema Version Field

**File:** `.moe/project.json`

```typescript
interface Project {
  // ... other fields
  schemaVersion: number;  // Current: 6 (CURRENT_SCHEMA_VERSION in packages/moe-daemon/src/types/schema.ts)
}
```

### Migration System

Migrations are defined in `packages/moe-daemon/src/migrations/` and run automatically when the daemon loads a project with an older schema version.

**Migration file structure:**
```typescript
// migrations/v1_to_v2.ts
export function migrate(data: Record<string, unknown>): Record<string, unknown> {
  // Transform data from v1 to v2 format
  return { ...data, newField: 'default' };
}
```

### Rollback Strategy

**On migration failure:**
- The migration system returns the original data unchanged
- The daemon logs an error but continues with the unmigrated data
- No data is lost or corrupted

**Recommended backup procedure:**
1. Before upgrading the daemon, backup the `.moe/` folder:
   ```bash
   cp -r .moe .moe.backup
   ```
2. Upgrade the daemon
3. Start the daemon - migrations run automatically
4. If issues occur, restore the backup:
   ```bash
   rm -rf .moe && mv .moe.backup .moe
   ```

**Migration logging:**
- All migrations are logged to stderr with `from` and `to` versions
- Check logs for: `Schema migrations applied`

**Testing migrations:**
- Each migration has corresponding tests in `migrations/*.test.ts`
- Tests verify both forward migration and data integrity

---

## ID Generation

The daemon mints the ids it owns with `generateId` (`packages/moe-daemon/src/util/ids.ts`): the prefix, a dash, and the whole `crypto.randomUUID()` with its dashes removed. Every id it mints today is therefore `<prefix>-<32 lowercase hex>`. It keeps all 128 bits on purpose: 32-bit ids make birthday collisions likely once a board holds thousands of entities, and a colliding id silently overwrites a file.

```typescript
function generateId(prefix: string): string {
  const uuid = crypto.randomUUID().replace(/-/g, '');
  return `${prefix}-${uuid}`;
}
```

| Prefix | Entity | Example |
|---|---|---|
| `proj-` | Project | `proj-54125b5ae91e4ad6b663e6d92a3a5418` |
| `epic-` | Epic | `epic-890174221fbb4427aa42c280f3d3a78c` |
| `task-` | Task | `task-19d1fd27db354746ab3f8976d527df6f` |
| `team-` | Team | `team-1364cc3d3ffa44c18c2ea86e524dd5e6` |
| `prop-` | RailProposal | `prop-5fa8108ce4834d579577edaa0bd952d1` |
| `evt-` | ActivityEvent | `evt-443cf409047d44139c2162f978d4af82` |
| `chan-` | ChatChannel | `chan-79b64e60b3d741fda216455844f22cee` |
| `msg-` | ChatMessage | `msg-7fafb5101ac648da85a27fe86c9a1e7d` |
| `dec-` | Decision | `dec-cb0cc483cb234d91ab68477f51aaf13a` |
| `comment-` | Task comment | `comment-9f610ecb39e947e9b24ede00f6d6db07` |
| `attempt-` | ExecutionAttempt | `attempt-1b8c24b723654595baa83853fafdf12c` |
| `ctxreceipt-` | ServedContextReceipt | `ctxreceipt-76e3df81d7ee4545a8d8f3b53daf5db8` |
| `cand-` | Candidate | `cand-bd972721489c4d53bbe68dcc0bca6b02` |
| `review-` | Review | `review-f4318da2ab41498a821cbcb3f1ce0689` |
| `check-` | CheckRun | `check-b353089b6c104aba8139fb6167cbe291` |
| `dispatch-` | CheckDispatch | `dispatch-dce8ea0e1a7f4e379963a0e3f7bd5d92` |
| `receipt-` | DeliveryReceipt | `receipt-6b3128f21b7f4b19b93e3a72adb55a07` |

Candidate, Review, CheckRun and CheckDispatch also accept a caller-supplied id (see their interfaces above); the daemon mints a `cand-`, `review-`, `check-` or `dispatch-` id only when the caller gives none.

**Legacy 8-hex ids.** Until commit 0aab4d36 (2026-06-30), `generateId` kept only the first 8 hex characters of the UUID, so boards created before then still hold ids such as `proj-3830fac7` and `epic-be924fb8`. They were never rewritten and stay valid. Code that parses ids must accept both lengths, as the daemon's own task-id scan does (`task-[0-9a-f]{6,}` in `tools/reportBlocked.ts`): treat an id as an opaque token, not a fixed-length string.

**Step ids are positional.** `moe.submit_plan` numbers a plan's steps `step-<n>` (`step-1`, `step-2`, ...) in plan order (`tools/submitPlan.ts`), so a step id is unique only within its task's plan, and a resubmitted plan is numbered afresh.

**Worker ids come from the seat.** The daemon never mints one. Each seat brings its own through `MOE_WORKER_ID`, which `moe-proxy` injects as the default `workerId` on the seat's tool calls. The launchers (`scripts/moe-agent.sh`, `scripts/moe-agent.ps1`) default it to `<role>-<8 hex>`, for example `worker-1a2b3c4d`, and `--worker-id` / `-WorkerId` overrides it.

Example ids elsewhere in this document are short placeholders such as `proj-a1b2c3d4`; real ids have the shapes above.

---

## Validation Rules

### Project
- `name` required, 1-100 chars
- `techStack` at least 1 item
- `approvalMode` must be valid enum

### Epic
- `title` required, 1-200 chars
- `projectId` must exist
- `order` must be unique within project
- `finalTaskId` is optional: at most 200 chars, trimmed, and `""` clears it. `moe.update_epic` refuses, before any write, an id that names no task, a task of another epic, or an ARCHIVED task

### Task
- `title` required, 1-200 chars
- `epicId` must exist
- `definitionOfDone` at least 1 item
- `order` must be unique within epic
- `status` transitions must be valid (see state machine)
- `planRevision` is daemon-derived: a caller-supplied value is stripped, and a stored value outside the non-negative safe-integer domain refuses the write (`INVALID_INPUT`)
- `approvedPlanRevision` is daemon-owned: a caller-supplied value is stripped, and it is stored only by an approval write, equal to the revision that write commits
- `executionContract` is optional and strict: `intendedBehavior` at most 2000 chars; `acceptanceCriteria`, `invariants`, `compatibility`, `approvedScope`, `reuse`, `sourceAssumptions` and `checkRefs` at most 50 entries of at most 1000 chars each; unknown keys and wrong types are refused with `INVALID_INPUT` and `context.field`; `requiredChecks` at most 20 definitions

### Worker
- `epicId` must exist
- Solo workers (no team): one worker per status per epic
- Team workers: multiple workers of same role allowed per epic
- `branch` must be unique

### Resource
- Resource ids (`settings.resources` keys, `.moe/resources/` filenames, and every tool `resourceId` param) must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` (1-64 chars: letters, digits, `.`, `_`, `-`; no leading punctuation)
- `settings.resources` updates **replace** the stored map (not a deep merge — removing a resource must be possible); unknown per-resource fields are rejected
- `capacity` integer 1-100 (default 1); `maxLeaseMs` integer 60000-604800000 (1 min - 7 days; default 86400000 = 24h); `releaseOnDeregister` boolean (default false; only a literal `true` turns it on); `description` ≤500 chars
- Malformed or below-minimum values that reach the stored file by other means degrade to the defaults at resolve time rather than erroring

### Candidate
- Immutable: no field changes after the first record. A same-id record that differs in any field is refused (`CANDIDATE_IMMUTABLE`); a byte-identical one is an idempotent no-op. An `id` that differs from a stored candidate's id only by case is refused (`CANDIDATE_ID_CASE_COLLISION`)
- `attemptId` must name an existing attempt of the same `taskId` (`ATTEMPT_NOT_FOUND` / `ATTEMPT_ID_TASK_MISMATCH`)
- `baseRevision` and `treeSha` must be 7-40 hex characters. They are validated for shape only and never coerced
- `deliveryTarget` must be non-blank, with no leading or trailing whitespace and no control characters, and at most 255 chars
- `createdAt` is always the daemon's clock; a caller cannot set it

### Review
- Append-only: no field changes after the record is written, and no delete path besides `moe.delete_task` dropping a deleted task's reviews. A second review of the same task is a second record. A same-id record that differs in any field is refused (`REVIEW_IMMUTABLE`); an identical one is an idempotent no-op that returns the stored review, `createdAt` included. An `id` that differs from a stored review's id only by case is refused (`REVIEW_ID_CASE_COLLISION`)
- `taskId`, `candidateId` and the optional `id` must match `[A-Za-z0-9_-]{1,128}`
- `reviewerId` and `summary` must be non-blank strings. Every caller-supplied field except `id` is required: an absent field (`undefined` or `null`) is refused `MISSING_REQUIRED`, and a present value that is blank or not a string is refused `INVALID_INPUT`, never coerced. A review that is not an object at all (a string or an array, for example) is refused `INVALID_INPUT`
- `decision` must be exactly `approve` or `reject`
- `candidateId` must be the task's CURRENT candidate at decision time, else the decision is refused with `CANDIDATE_MISMATCH` and no record is written
- `createdAt` is always the daemon's clock; a caller cannot set it

### CheckRun
- Immutable: no field changes after the first record, and no delete path besides `moe.delete_task` dropping a deleted task's runs. A same-id record that differs in any field after normalization is refused (`CHECK_RUN_IMMUTABLE`); an identical one is an idempotent no-op that returns the stored run, `createdAt` included. An `id` that differs from a stored run's id only by case is refused (`CHECK_RUN_ID_CASE_COLLISION`)
- `id` (optional), `candidateId` and `runnerId` must match `[A-Za-z0-9_-]{1,128}`, and `candidateId` must name an existing candidate (`CANDIDATE_NOT_FOUND`)
- `treeSha` must be 7-40 hex characters and exactly equal to the candidate's `treeSha` (`CHECK_RUN_TREE_MISMATCH`). It is never prefix-matched, truncated or case-folded
- `command` must be a non-blank string of at most 1000 UTF-16 code units, stored verbatim
- `exitCode` must be a safe integer; zero, positive and negative values are all accepted
- `source` must be exactly `runner-observed` or `agent-reported`, with no default
- `outcome`, `planRevision`, `environment`, `dispatchId` and `attemptId` are optional. When present: `outcome` is one of the six values (`passed` needs `exitCode` 0, `code-failure` a nonzero one); `planRevision` a safe integer >= 1; `environment` non-blank, at most 255 chars, without control characters; `dispatchId` and `attemptId` match `[A-Za-z0-9_-]{1,128}`, and `attemptId` names an attempt of the candidate's task (`ATTEMPT_NOT_FOUND` / `ATTEMPT_ID_TASK_MISMATCH`). Only `undefined` is absent: a `null` is refused `INVALID_INPUT`. Each is a recorded field, so a same-id report that adds, drops or changes one is `CHECK_RUN_IMMUTABLE`
- `outputTail` is optional and, when present, must be a string. It is stored as its final 16384 UTF-8 bytes, beginning on a whole character
- An absent required field (`undefined` or `null`) is refused `MISSING_REQUIRED`; a present value of the wrong type or shape is refused `INVALID_INPUT`, never coerced. A `null` `id` or `outputTail` counts as present and is refused `INVALID_INPUT`, as is a report that is not an object
- `createdAt` is always the daemon's clock; a caller cannot set it

### CheckDispatch
- Stored at `.moe/checks/dispatches/<id>.json`, recorded only over the authenticated `/runner` channel (`RUNNER_CHANNEL_REQUIRED` elsewhere). `runnerId` and `treeSha` are never arguments: an argument outside the tool's list is refused `INVALID_INPUT` by name
- Immutable: a same-id dispatch that differs is refused (`CHECK_DISPATCH_IMMUTABLE`); an identical one returns the stored dispatch. An `id` that differs from a stored dispatch's id only by case is refused (`CHECK_DISPATCH_ID_CASE_COLLISION`)
- `taskId` must name a task (`TASK_NOT_FOUND`) and `candidateId` a candidate (`CANDIDATE_NOT_FOUND`) of that task (`CHECK_DISPATCH_TASK_MISMATCH`) that is its current one (`CHECK_DISPATCH_NOT_CURRENT`)
- `planRevision` must be a safe integer >= 1 equal to both the task's `planRevision` and `approvedPlanRevision` (`CHECK_DISPATCH_REVISION_MISMATCH`)
- `command` and `environment` follow the CheckRun rules; `checkId` is optional and matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`

### CheckObservation
- Stored at `.moe/checks/observations/<dispatchId>.json`, recorded only over the authenticated `/runner` channel. `runnerId`, `source`, `candidateId`, `treeSha`, `command` and `planRevision` are never arguments
- The dispatch must exist (`CHECK_DISPATCH_NOT_FOUND`), belong to the calling runner (`CHECK_RUNNER_MISMATCH`) and have exactly the sent `environment` (`CHECK_ENVIRONMENT_MISMATCH`)
- One per dispatch: a run under another id is refused (`CHECK_DISPATCH_ALREADY_OBSERVED`). The run itself follows every CheckRun rule above, so a differing same-id run is `CHECK_RUN_IMMUTABLE`
- Without `report`, the outcome is unchanged. When present, `report` must be a string (`INVALID_INPUT`, a `null` included). A sent `passed` is then recorded as `inconclusive` unless the stored report is `complete` with `checked` at least 1, `skipped` 0 and no `error` finding. No other outcome changes
- The marker fixes the report: a replay with a changed, added or missing one is refused (`CHECK_REPORT_IMMUTABLE`)

### DeliveryReceipt
- At most one per candidate, never rewritten, and there is no delete path. A report for a candidate that already has a receipt is refused when any field differs (`DELIVERY_RECEIPT_CONFLICT`); an identical one is an idempotent no-op that returns the stored receipt and writes nothing. When two receipts on disk already name one candidate, both the lookup and any new report are refused (`DELIVERY_RECEIPT_AMBIGUOUS`)
- `id` is always generated by the daemon (`receipt-<32 hex>`); a caller cannot choose it
- `candidateId` must match `[A-Za-z0-9_-]{1,128}` and, for a new receipt, name an existing candidate (`CANDIDATE_NOT_FOUND`)
- `target` must be non-blank, with no leading or trailing whitespace and no control characters, and at most 255 chars: the rule a candidate's `deliveryTarget` follows. It is not compared with that `deliveryTarget`
- `targetBefore`, `targetAfter` and `landedRevision` must each be exactly 40 hex characters, the shape `moe.finalize_attempt` accepts for `landedRevision`. They are validated for shape only, stored verbatim and compared exactly: never abbreviated, case-folded or coerced
- `pushResult` is optional, and an absent or `null` value is stored as `null`. When present it must be a non-blank string of at most 2000 characters, stored verbatim: never trimmed or truncated
- An absent required field (`undefined` or `null`) is refused `MISSING_REQUIRED`; a present value of the wrong type or shape is refused `INVALID_INPUT`, never coerced, as is a report that is not an object
- There is no `createdAt`: the record is exactly its seven fields

---

## State Machines

### Task Status Transitions

```
                    ┌──────────────┐
                    │              │
             ┌──────│   BACKLOG    │◀─────────────────────┐
             │      │              │                      │
             │      └──────┬───────┘                      │
             │             │ assign worker               │
             │             ▼                              │
             │      ┌──────────────┐                      │
             │      │              │                      │
             │      │   PLANNING   │                      │
             │      │              │                      │
             │      └──────┬───────┘                      │
             │             │ submit plan                 │
             │             ▼                              │
             │      ┌──────────────┐                      │
             │      │   AWAITING   │──────────────────────┤
             │      │   APPROVAL   │      reject          │
             │      └──────┬───────┘                      │
             │             │ approve                     │
             │             ▼                              │
             │      ┌──────────────┐                      │
   reopen    │      │              │                      │
             │      │   WORKING    │──────────────────────┘
             │      │              │      reopen
             │      └──────┬───────┘
             │             │ complete
             │             ▼
             │      ┌──────────────┐
             │      │              │
             └──────│    REVIEW    │──────────────────────┐
                    │              │      reopen          │
                    └──────┬───────┘                      │
                           │ done                         │
                           ▼                              │
                    ┌──────────────┐                      │
                    │              │                      │
                    │     DONE     │◀─────────────────────┘
                    │              │      (can reopen DONE)
                    └──────────────┘
```

**BLOCKED** is a side state omitted from the diagram above:

```
  PLANNING ─┐
  WORKING  ─┼──▶ BLOCKED     moe.report_blocked (agents) or set_task_status (human/board);
  REVIEW   ─┘                records blockedReason / blockedResourceId / blockedOnTaskIds /
                             blockedFromStatus / blockedAt. Non-resource report_blocked also
                             frees the seat (assignedWorkerId → null, worker → IDLE)

  BLOCKED ──▶ WORKING | PLANNING | REVIEW    restore to blockedFromStatus: the resource grant
                                             path (auto, when blockedResourceId's lease lands),
                                             the dependency path (auto, when every blockedOnTaskIds
                                             target is DONE/ARCHIVED — event-driven + sweep backstop),
                                             moe.unblock_worker { resolveBlocks: true }, or set_task_status
                                             (a bare unblock_worker frees the seat only — BLOCKED stays)
  BLOCKED ──▶ BACKLOG                        manual park for human triage
```

`BLOCKED` is deliberately **not** reachable from the human-gated columns (`BACKLOG`/`AWAITING_APPROVAL`) — nothing is running there to block. It is not agent-claimable: `claim_next_task`/`wait_for_task` reject it, and the agent wrapper suppresses CLI relaunch onto a held `BLOCKED` task (after landing any lingering baseline as a recovery checkpoint, so a blocked task's files still reach the branch). It is a wait state, never a terminal: `report_blocked` with every step already `COMPLETED` warns `ALL_STEPS_COMPLETE` and points at `complete_task`. Releases (daemon restart purge, deregister, `release_task`) and a seat-only `unblock_worker` keep a `BLOCKED` task `BLOCKED` — the blocker is still there; the blocked-timeout sweep parks a human-blocked task to `BACKLOG` but **skips** resource-waiting ones (`blockedResourceId` set), whose bound is the lease reaper instead, and keeps dependency-waiting ones (`blockedOnTaskIds` set) `BLOCKED` — unassigning them from the timed-out worker, since their bound is the auto-unblock (which restores a still-assigned hold to its worker only while that worker exists, is not DEAD and still points at the task; otherwise the task returns unassigned). Resource-less blocks with no movement draw a `blockedAt`-age alert in `#governors` (visibility, not auto-park): dep-less rows past the timeout, dep-waiting rows whose unmet prerequisite is itself `BLOCKED`/`BACKLOG` (a cycle or a parked prerequisite), and dep-waiting rows past 2× the timeout. A `report_blocked` whose named ids are ALL already `DONE`/`ARCHIVED` does not enter `BLOCKED` at all (`dependenciesSatisfied:true`), and an id that would close a dependency cycle over `dependsOn ∪ blockedOnTaskIds` is never recorded (`report_blocked`/`create_task` drop it with a warning; `set_task_dependencies` rejects it). Leaving `BLOCKED` by any route clears every `blocked*` field.

**Note:** Any column can have a WIP limit via `columnLimits` in project settings.

### Worker Status Transitions

```
         ┌──────────────┐
         │              │
    ┌───▶│     IDLE     │◀──────────────────┐
    │    │              │                   │
    │    └──────┬───────┘                   │
    │           │ get task                  │
    │           ▼                           │
    │    ┌──────────────┐                   │
    │    │   READING    │                   │
    │    │   CONTEXT    │                   │
    │    └──────┬───────┘                   │
    │           │                           │
    │           ▼                           │
    │    ┌──────────────┐                   │
    │    │              │                   │
    │    │   PLANNING   │                   │
    │    │              │                   │
    │    └──────┬───────┘                   │
    │           │ submit plan               │
    │           ▼                           │
    │    ┌──────────────┐                   │
    │    │   AWAITING   │───────────────────┤
    │    │   APPROVAL   │    rejected       │
    │    └──────┬───────┘                   │
    │           │ approved                  │
    │           ▼                           │
    │    ┌──────────────┐                   │
    │    │              │                   │
    │    │    CODING    │───────────────────┤
    │    │              │    task done      │
    │    └──────┬───────┘                   │
    │           │ stuck                     │
    │           ▼                           │
    │    ┌──────────────┐                   │
    │    │              │                   │
    └────│   BLOCKED    │───────────────────┘
         │              │    resolved
         └──────────────┘
```

---

## PlanningNotes

Stored on task as `task.planningNotes` when architect submits a plan.

| Field | Type | Description |
|-------|------|-------------|
| `approachesConsidered` | string | What alternatives were evaluated and why rejected |
| `codebaseInsights` | string | Patterns, conventions, architecture discovered |
| `risks` | string | Edge cases and potential issues |
| `keyFiles` | string[] | Critical files the worker should understand |

## Cross-Session Memory

Moe stores no memory entities under `.moe/`. Cross-session knowledge is owned by the **Serena MCP server**, which persists a flat per-name markdown store at `.serena/memories/*.md` (outside `.moe/`, not part of this schema). See [MEMORY.md](MEMORY.md) for the tools and naming convention.
