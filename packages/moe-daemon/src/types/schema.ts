// =============================================================================
// Moe Schema (Daemon)
// =============================================================================

export type TaskStatus =
  | 'BACKLOG'
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'WORKING'
  | 'REVIEW'
  // Waiting on something outside the fleet's control — a shared resource lease
  // (task.blockedResourceId set; auto-unblocked by the resource grant path) or
  // a human answer (no resourceId; cleared ONLY via
  // moe.unblock_worker { resolveBlocks: true } or set_task_status — a plain
  // moe.unblock_worker frees the worker's SEAT and leaves the task BLOCKED).
  // NOT agent-claimable and NOT counted as churn: the agent wrapper suppresses
  // CLI relaunch for a held BLOCKED task instead of burning resume attempts
  // against a wall. BLOCKED is a wait state, never a terminal — delivered work
  // still goes through moe.complete_task.
  | 'BLOCKED'
  | 'DONE'
  | 'ARCHIVED';

export type StepStatus = 'PENDING' | 'IN_PROGRESS' | 'COMPLETED';

export type TaskPriority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export type WorkerType = 'CLAUDE' | 'CODEX' | 'GEMINI' | 'GROK' | 'COPILOT';

export type WorkerStatus =
  | 'IDLE'
  | 'READING_CONTEXT'
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'CODING'
  | 'BLOCKED'
  | 'GOVERNING'
  // Terminal presence state: the worker is gone (graceful deregister). Its
  // tasks have been released; the record is retained for post-mortem/
  // idempotency and pruned later once it owns nothing.
  | 'DEAD';

export type EpicStatus = 'PLANNED' | 'ACTIVE' | 'COMPLETED' | 'ARCHIVED';

export interface GlobalRails {
  techStack: string[];
  forbiddenPatterns: string[];
  requiredPatterns: string[];
  formatting: string;
  testing: string;
  customRules: string[];
}

/**
 * Plan-size thresholds enforced by moe.submit_plan. Oversized plans are the
 * leading cause of QA-reject churn (frontier models' 80%-reliability horizon
 * is ~30-60 human-minutes), so the daemon warns past the warn thresholds and
 * hard-rejects past the max thresholds with "split the task" guidance.
 * Distinct-file counts are the union of affectedFiles across all steps.
 */
export interface TaskSizingSettings {
  warnSteps?: number;          // default: 8
  maxSteps?: number;           // default: 12
  warnDistinctFiles?: number;  // default: 5
  maxDistinctFiles?: number;   // default: 10
  /**
   * Advisory ceiling on tasks per epic, checked at create_task. Past it the
   * creation still succeeds but the response carries a re-slice warning —
   * creation NEVER hard-fails (a full board must not wedge a rail-mandated
   * spinoff). default: 40
   */
  maxTasksPerEpic?: number;
  /**
   * CONTROL mode only: when true and NO governor is online, submit_plan
   * auto-blocks warn-zone plans (over warnSteps/warnDistinctFiles but under
   * the hard caps) back to PLANNING with "split the task" concerns, reusing
   * the governor-critique block machinery and its MAX_CRITIQUE_BLOCKS cap.
   * Default false — with a human or governor reviewing plans, the warnings
   * on the response/banner are their signal instead.
   */
  autoCritique?: boolean;
}

/** Per-task launch tier, ordered light < standard < heavy (see util/routing.ts). */
export type TaskTier = 'light' | 'standard' | 'heavy';

/** Shared Claude and Codex effort levels, lowest first. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface TierLaunch {
  model?: string;
  codexModel?: string;
  effort?: Effort;
}

/** CLI family a catalog model runs on. */
export type ModelProvider = 'claude' | 'codex';

/** One entry of the settings.routing.models catalog. */
export interface RoutingModel {
  id: string;
  /** Default 'claude'. Order custom entries strongest first per provider. */
  provider?: ModelProvider;
  /** One-line guidance shown to the planner. */
  use?: string;
  /** Tiers this model may run; omitted = every tier. */
  tiers?: TaskTier[];
}

/**
 * settings.routing: the model catalog, allowed efforts and per-tier launch
 * defaults for the wrapper's CLI. Unset tiers default to effort high/xhigh/max; the model is
 * the planner's pick, else the tier's model, else the provider's eligible default.
 */
export interface RoutingSettings {
  enabled?: boolean; // default: true
  /** Effort levels the fleet may run at (others are raised to the next allowed). Default: ['high', 'xhigh', 'max']. */
  efforts?: Effort[];
  /** Extra levels a docs/tests-only plan may use. Default: ['low', 'medium']. */
  lowEfforts?: Effort[];
  /** Globs: a plan whose every file matches is docs/tests-only. Default: md, docs/**, *.test.*, *.spec.*, tests/, __tests__/. */
  lowEffortFiles?: string[];
  /** Model catalog, default first per provider. See DEFAULT_MODELS in util/routingModels. */
  models?: RoutingModel[];
  light?: TierLaunch;
  standard?: TierLaunch;
  heavy?: TierLaunch;
  /** Reviewer floor: a qa seat launches at no less than `effort` (default xhigh) with eligible provider overrides. */
  qa?: TierLaunch;
}

/**
 * How the agent wrapper attributes dirty paths the task never declared
 * (neither a completed step's modifiedFiles/affectedFiles, task.filesModified,
 * declare_files, nor a tool-write harvest). Read by the wrapper from
 * project.json and echoed by moe.get_commit_scope as `policy`.
 */
export interface AttributionSettings {
  /**
   * 'solo' (default): an undeclared path changed since the task's baseline is
   * committed as MEASURED (marked inferred) only when no other worker is
   * active; otherwise it is reported as unattributed. 'never': declared-only.
   * 'always': commit measured changes even with peers active (single-worker
   * projects). Env `MOE_ATTRIBUTION=declared` forces 'never' per run.
   */
  undeclared?: 'solo' | 'never' | 'always';
  /** A path in this task's ASSERTED/TOOL scope and a nonterminal peer's declaration: default requires a supported Claude editing call with its matching successful tool_result from this session. */
  contested?: 'skip-untouched' | 'commit' | 'skip';
  /** Extra project-relative prefixes the wrapper never stages (added to the built-in DENY list). */
  exclude?: string[];
}

/** Workflow selection; independent of the existing deliveryPolicy requirements. */
export type ExecutionProfile = 'legacy' | 'observe' | 'verified-local';

/**
 * Configuration identity captured with the canonical Task.planRevision: which
 * execution profile and (from v2) which deliveryPolicy were configured. It is
 * NOT plan approval, a model receipt, runner trust, isolation readiness, a
 * required-check definition, a delivery destination or verified completion.
 * Decode it with readExecutionPolicySnapshot (delivery/executionProfile.ts);
 * task persistence is taskStore's; attempt capture is the claim path's;
 * admission is later rollout work.
 */
export type ExecutionPolicySnapshot = ExecutionPolicySnapshotV1 | ExecutionPolicySnapshotV2;

/** The original shape. It carries no deliveryPolicy identity, and nothing may fill one in from current settings. */
export interface ExecutionPolicySnapshotV1 {
  version: 1;
  profile: ExecutionProfile;
  planRevision: number;
}

/** v1 plus the captured deliveryPolicy. Strict: a missing or null policy is malformed, never read as 'legacy'. */
export interface ExecutionPolicySnapshotV2 {
  version: 2;
  profile: ExecutionProfile;
  planRevision: number;
  deliveryPolicy: DeliveryPolicy;
}

/**
 * What DONE requires: settings.deliveryPolicy, judged by delivery/policy.ts.
 * 'legacy' is the default, and what an absent or null value means: the soft
 * NO-COMPLETION-COMMIT warning, approval always lands. The other four are strict.
 */
export type DeliveryPolicy = 'legacy' | 'local-branch' | 'remote-push' | 'merged-pull-request' | 'manual-artifact';

export type WorktreeMode = 'off' | 'on';
export type ExecutionWorkspaceMode = 'shared' | 'worktree';

/** Claim/context workspace: branch and target are null for shared attempts. */
export interface AttemptWorkspace {
  mode: ExecutionWorkspaceMode;
  path: string;
  branch: string | null;
  target: string | null;
}

/** Operator-approved, local path-existence evidence, never a landing target. */
export interface PlanPathSource {
  repository: string;
  branch: string;
  commit: string;
  /** Absent or 'origin' = refs/remotes/origin/<branch>; 'local' = refs/heads/<branch>, for a branch never pushed. */
  source?: 'origin' | 'local';
}

export interface ProjectSettings {
  /** Absent = legacy. Observe never weakens deliveryPolicy; verified-local is refused while the daemon's held readiness is not ready. */
  executionProfile?: ExecutionProfile;
  approvalMode: 'CONTROL' | 'SPEED' | 'TURBO';
  speedModeDelayMs: number;
  autoCreateBranch: boolean;
  branchPattern: string;
  commitPattern: string;
  agentCommand: string;
  enableAgentTeams: boolean;
  columnLimits?: Record<string, number>;
  chatEnabled?: boolean;              // default: true
  chatMaxAgentHops?: number;          // default: 4 (loop guard threshold)
  chatAgentHopWindowMs?: number;      // default: 120000 = 2 min (only agent hops this recent count; 10000-86400000)
  /** Plan-size warn/reject thresholds for moe.submit_plan; see TaskSizingSettings. */
  taskSizing?: TaskSizingSettings;
  /** Per-tier model/effort for the wrapper's CLI launch; see RoutingSettings. */
  routing?: RoutingSettings;
  /**
   * DEPRECATED and ignored. Seeded the removed task time-budget feature.
   * Still accepted so existing project.json files that set it keep loading.
   */
  pacePerStepMs?: number;
  /**
   * Shell command (e.g. "npm run lint && npx tsc --noEmit") the worker
   * wrapper runs in the project directory before the post-flight auto-commit.
   * Non-zero exit blocks the commit/push and posts the failure to the task.
   * Empty/unset disables the gate. Env override: MOE_DISABLE_QUALITY_GATE=1.
   */
  qualityGate?: string;
  /**
   * When the gate runs. 'epicFinal' (default): only on the epic's final task
   * (highest order among siblings) — verification is concentrated, mid-epic
   * tasks stay lean and rely on their plan-named complete_task verification.
   * 'everyTask': the gate runs on every worker task completion.
   */
  qualityGateScope?: 'epicFinal' | 'everyTask';
  /**
   * What moe.qa_approve requires before DONE; see DeliveryPolicy and
   * delivery/policy.ts. Absent or null means 'legacy' (soft warning, approval
   * always lands). Strict values: 'local-branch' needs a completion commit
   * recorded for the review round, 'remote-push' one recorded as pushed,
   * 'merged-pull-request' and 'manual-artifact' an attestation passed to
   * qa_approve. Under any strict value, a qualityGate the wrapper runs for the task
   * also needs a runner-observed exit-0 CheckRun on its current candidate. Any
   * other value is refused as invalid input, never read as the default.
   */
  deliveryPolicy?: DeliveryPolicy;
  /**
   * Human-approved isolated check environment ids: the exact CheckRun.environment
   * values a runner reports, e.g. 'moe-local-vm-v1:<sha256>'. Absent or empty
   * approves none. Read live by delivery/policy.ts and moe.record_check_dispatch
   * for verified-local tasks, so removing an id revokes the evidence recorded in
   * it. Set in .moe/project.json, like deliveryPolicy: validateSettingsUpdate
   * refuses it as unknown and preserves it, so the IDE never edits it.
   */
  checkEnvironments?: string[];
  /**
   * Branch a worker is expected to be on when it calls `moe.complete_task`.
   * Either a literal branch name or a `*` glob (e.g. "moe/work-*", which is
   * what the agent wrappers peel onto). Matching is case-sensitive because git
   * branch names are. Empty/unset disables the check entirely; a completion
   * that reports no `currentBranch` is never blocked, only warned to
   * #governors, so wrapper rollout stays graceful.
   */
  consolidationBranch?: string;
  /** One explicit repository/feature pin per task id; absent by default. */
  planPathSources?: Record<string, PlanPathSource>;
  /**
   * 'on' runs each new WORKING claim in <projectPath>/.worktrees/<taskId>
   * on moe/task/<taskId>. Read once at claim time, pinned on the attempt's
   * workspaceMode. Absent resolves (resolveWorktreeMode, the one default)
   * to 'on' when qualityGate is non-blank after trim, else 'off', so the
   * default never lands a gate-less project ungated; any other value is
   * refused.
   */
  worktreeMode?: WorktreeMode;
  /**
   * Master switch for the agent wrapper's git activity. When true (default)
   * the wrapper lands the task's attributed paths on every session exit: a
   * `feat|fix(task-<id>)` completion commit when a worker session ends in
   * REVIEW/DONE, a `wip(task-<id>)` checkpoint on every other exit (see
   * `checkpointCommits`), and a `refs/moe/rescue/<taskId>/<ts>` rescue ref
   * when a commit cannot land on the branch. Staging is pathspec-only
   * (`:(literal)` per attributed path via a temp index) — never `git add -A`.
   * Commits use the user's configured git identity. `false` disables
   * completion, checkpoint and rescue commits alike (logged, not silent).
   */
  autoCommit?: boolean;               // default: true
  /**
   * `wip(task-<id>)` checkpoint commits on non-REVIEW exits and for
   * architect/qa sessions holding a task. Env `MOE_DISABLE_CHECKPOINT=1`
   * skips them per run. default: true
   */
  checkpointCommits?: boolean;
  /** Push checkpoint commits to origin; `false` keeps them local. default: true */
  checkpointPush?: boolean;
  /**
   * Let the wrapper commit board state alongside the task's paths: the task's
   * own `.moe/tasks/<id>.json` always, plus `.moe/epics/*.json`,
   * `.moe/project.json` and task records not held by a live peer when they
   * changed this session. default: true
   */
  commitBoardState?: boolean;
  /**
   * `true` → completion hooks run with a private index and detached HEAD;
   * only the validated tree/parent is published by branch CAS. Hook failure,
   * tree mutation, signing/author config mismatch, or unborn HEAD refuses
   * landing with rescue. Checkpoints and rescues always use plumbing.
   * Default false: plumbing everywhere; qualityGate is the sanctioned gate.
   */
  commitHooks?: boolean;
  /** Attribution policy for paths the task never declared; see AttributionSettings. */
  attribution?: AttributionSettings;
  /**
   * How long (ms) a worker may go without a moe.* tool call before Layer-3
   * staleness sweeps act on it. Raise this for projects whose verification
   * steps (builds, test suites) legitimately run long with no moe.* calls in
   * between — the agent wrapper's heartbeat sidecar covers most of this
   * already, so it mainly matters when the sidecar itself can't run.
   * default: 1800000 (30 min)
   */
  staleWorkerTimeoutMs?: number;
  /**
   * How long (ms) a REVIEW task's owner may be silent before the task is
   * released back to the QA pool. Scoped to REVIEW only. default: same as
   * staleWorkerTimeoutMs.
   */
  reviewStaleTimeoutMs?: number;
  /**
   * How long (ms) an execution attempt may sit in the `reconciling` phase —
   * parked there by a daemon restart that lost sight of it — without a runner
   * reattaching, before the sweep closes it and releases its task for exactly
   * one successor. Bounds that phase ONLY: a `running` attempt (including one
   * that reattached successfully) and a `finalizing` one are never checked
   * against it, so this is NOT an idle timeout and a quiet build is still not
   * evidence of a dead worker. Measured from the attempt's own lastPhaseAt,
   * never from a worker's lastActivityAt. default: 7200000 (2 h)
   */
  reconcileWindowMs?: number;
  /** Wrapper-restart hold from deregistration, never idle time. Default 120000 ms; 0 disables; capped at 1800000. */
  reloadHoldMs?: number;
  /**
   * Project-relative globs for files every task appends to (changelogs,
   * release notes). Claim-time fileCollision warnings ignore them so real
   * overlaps stay visible. Literal paths, `*` (one segment) and `**` (across
   * directories) are supported; forward slashes only. Omitted → the runtime
   * default DEFAULT_APPEND_ONLY_FILES (`['CHANGELOG.md']`); a supplied array
   * REPLACES that default, and `[]` disables suppression entirely.
   */
  appendOnlyFiles?: string[];
  /**
   * Auto-park a task to BACKLOG when a third release inside 24h reports no
   * progress (`handoffNote.whatIsDone` says "nothing"/"none"/"n/a"). Mirrors
   * the blocked-timeout park: a task no agent can move is human-triage work,
   * not scheduler fuel. Omitted → enabled; only an explicit `false` disables
   * it, so old project files keep the protection. See moe.release_task in
   * docs/MCP_SERVER.md.
   */
  refusalCascadeAutoBacklog?: boolean; // default: true
  /**
   * Declared shared resources, keyed by resource id (e.g. "benchmark-box").
   * Purely optional: acquiring an undeclared id auto-creates it with the
   * ResourceSettings defaults (capacity 1, maxLeaseMs 24h). Declare a resource
   * here only to override those or to document it.
   */
  resources?: Record<string, ResourceSettings>;
}

export interface Project {
  id: string;
  schemaVersion: number;
  name: string;
  rootPath: string;
  globalRails: GlobalRails;
  settings: ProjectSettings;
  createdAt: string;
  updatedAt: string;
}

export const CURRENT_SCHEMA_VERSION = 6;

/**
 * Cap on QA reopen cycles, the same for every task: there is no per-task override
 * (the `_DEFAULT` suffix is historical). After this many rejections, qa_reject
 * sends the task back to PLANNING for re-planning instead of WORKING.
 */
export const MAX_REOPENS_DEFAULT = 3;

/**
 * Default cap on governor plan-critique `block` flips before the task is parked
 * for a human instead of bounced back to PLANNING again. Governor block →
 * architect re-plan → block is its own loop (separate from the qa_reject reopen
 * cap), so it gets its own bound. Tracked via `task.critiqueBlockCount`.
 */
export const MAX_CRITIQUE_BLOCKS_DEFAULT = 2;

export type TeamRole = 'architect' | 'worker' | 'qa' | 'governor' | 'excellence';

export interface Team {
  id: string;
  projectId: string;
  name: string;
  role: TeamRole | null;
  memberIds: string[];
  /**
   * Members whose WORKER RECORD was evicted (stale sweep, DEAD prune, startup
   * purge) while they still belonged to this team. The record — and with it
   * worker.teamId — dies on eviction, so the membership tombstone has to live
   * on the team, which survives. Also written when a join into a full team
   * evicts its DEAD members: those records stay DEAD, with teamId cleared,
   * until the stale prune. Read only to auto-rejoin a returning worker;
   * never counted toward maxSize and never routed to. Cleared the moment the
   * worker joins, or deliberately leaves, any team.
   */
  formerMemberIds?: string[];
  maxSize: number;
  createdAt: string;
  updatedAt: string;
}

export interface Epic {
  id: string;
  projectId: string;
  title: string;
  description: string;
  architectureNotes: string;
  epicRails: string[];
  status: EpicStatus;
  order: number;
  /**
   * The epic's designated final (integration-and-hardening) task, set or
   * cleared with moe.update_epic. It counts only while it names an existing,
   * non-ARCHIVED task of this epic; otherwise isEpicFinalTask
   * (delivery/policy.ts) falls back to the highest `order`. Optional, so epic
   * files written before it existed load unchanged.
   */
  finalTaskId?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * One in-place revision of a plan step's instructions, recorded by
 * moe.amend_plan_step so an architect/governor can correct a step without a
 * full re-plan.
 *
 * `description` is the FULL replacement text for the step, never a delta.
 * Amendments are append-only and the step's original `description` is never
 * mutated, so the audit trail of what was originally asked stays intact.
 */
export interface StepAmendment {
  amendmentId: string;
  /** Full replacement instructions for the step (not a diff). */
  description: string;
  /** Why the step was amended — surfaced to the worker in chat. */
  reason: string;
  amendedBy: string;
  amendedAt: string;
}

export interface ImplementationStep {
  stepId: string;
  /**
   * The step as originally planned. Never rewritten by an amendment — read
   * `effectiveStepDescription(step)` (util/planAmendments.ts) for the text a
   * worker must actually follow.
   */
  description: string;
  status: StepStatus;
  affectedFiles: string[];
  /**
   * Paths this step will CREATE. They are exempt from the submit_plan on-disk
   * existence check and count toward the plan-size distinct-file total exactly
   * like affectedFiles. Optional so tasks persisted before this field keep
   * their shape.
   */
  newFiles?: string[];
  startedAt?: string;
  completedAt?: string;
  note?: string;
  /**
   * Every path the worker created or modified while doing this step, as
   * reported to moe.complete_step. This is the ASSERTED attribution tier: a
   * completed step's `modifiedFiles ?? affectedFiles` is committed by the
   * wrapper whenever this task produced the path's dirty bytes (bytes already
   * dirty before the session and untouched since are MOE_ATTR_ASSERTED_FOREIGN;
   * only moe.declare_files lands regardless of the baseline), so omitting it
   * degrades the task's commit to planned/measured attribution. An empty list
   * is stored as reported and asserts that the step changed no project path:
   * its affectedFiles stay PLANNED only. Only an absent list falls back to
   * affectedFiles.
   */
  modifiedFiles?: string[];
  /**
   * Append-only revision history from moe.amend_plan_step, oldest first.
   * Absent on steps that were never amended.
   */
  amendments?: StepAmendment[];
  /**
   * Which entry in `amendments` is currently in force. The effective
   * description a worker must follow is
   * `activeAmendmentId ? amendments[matching].description : description`; a
   * dangling id degrades to the original description rather than throwing.
   * Amending does not change step status semantics in any way.
   */
  activeAmendmentId?: string;
}

export type QAIssueType = 'test_failure' | 'lint' | 'security' | 'missing_feature' | 'regression' | 'other';

export interface QAIssue {
  type: QAIssueType;
  description: string;
  file?: string;
  line?: number;
}

export interface TaskComment {
  id: string;
  author: string;
  content: string;
  timestamp: string;
}

export interface RejectionDetails {
  failedDodItems?: string[];
  issues?: QAIssue[];
}

/**
 * Historical rejection entry kept across QA reject cycles. Adds the rejection
 * `reason` and timestamp on top of the raw structured details so the worker
 * (and architect) can audit recurring failure patterns.
 */
export interface RejectionHistoryEntry {
  reason: string;
  rejectedAt: string;
  reopenCount: number;
  failedDodItems?: string[];
  issues?: QAIssue[];
}

/**
 * Snapshot of the work performed in a prior task attempt — preserved by
 * `moe.request_replan` so the architect can see what was built before
 * the task was flipped back to PLANNING.
 */
export interface PriorAttempt {
  attemptedAt: string;
  reason: string;
  implementationPlan: ImplementationStep[];
  stepsCompleted: string[];
}

/**
 * Handoff note recorded when a worker releases a task. Allows the next
 * claimer to read what was done, what remains, and any pitfalls the
 * previous worker encountered. Stored in `Task.priorHandoffs` (newest-first).
 */
export interface HandoffNote {
  whatIsDone: string;
  whatRemains: string;
  pitfalls?: string;
  openQuestions?: string;
  releasedBy?: string;
  releasedAt: string;
  reason?: string;
  /**
   * Opaque git-derived signature of the working tree at release time, captured
   * best-effort by `release_task`. `claim_next_task` recomputes it and sets
   * `staleHandoffDiskState` when it differs, so the next claimer knows the
   * note's claims — especially refusal reasons like "this file does not
   * compile" — may describe a tree that no longer exists. Absent when the
   * daemon could not compute it (no git, not a repo, timeout); absence must
   * never be treated as "unchanged".
   */
  diskState?: string;
}

/**
 * Per-task metrics auto-populated by the daemon across the task lifecycle.
 * `firstClaimAt` is set on the first claim_next_task; `doneAt` and
 * `wallClockMs` populate when the task hits DONE (qa_approve).
 */
export interface TaskMetrics {
  plannedStepCount?: number;
  /** Distinct affectedFiles across all plan steps — refreshed with each submit_plan. */
  plannedDistinctFileCount?: number;
  executedStepCount?: number;
  reopenCount?: number;
  rejectCount?: number;
  wallClockMs?: number;     // first claim → DONE
  firstClaimAt?: string;    // ISO
  doneAt?: string;          // ISO
  /**
   * Total number of agent tool invocations attributed to this task — sourced
   * from the AGENT_TOOL_EVENT WS hook posted by @moe/claude-plugin.
   */
  agentToolCallCount?: number;
  /**
   * Per-tool call counts, e.g. { Bash: 4, Read: 12, moe.complete_step: 1 }.
   * Populated alongside `agentToolCallCount`. Optional so legacy tasks don't
   * change shape until a new event lands.
   */
  agentToolBreakdown?: Record<string, number>;
}

/**
 * Plan critique state. Governors call `moe.submit_plan_critique` after a
 * plan is submitted to flag concerns BEFORE human approval. A `block`
 * verdict flips the task back to PLANNING; `pass` is informational.
 */
export interface PendingPlanCritique {
  criticWorkerId: string;
  requestedAt: string;
}

/**
 * Category vocabulary for governor plan-critique `block` verdicts, so
 * open-ended critiques ("add more evidence rows") become countable. A block
 * that arrives without one (old governors) is stored as 'uncategorized' and
 * warned about — never rejected, for rollout compatibility.
 */
export const PLAN_CRITIQUE_CATEGORIES = ['size', 'correctness', 'rails', 'dependency'] as const;
export type PlanCritiqueCategory = typeof PLAN_CRITIQUE_CATEGORIES[number];

export interface PlanCritiqueResult {
  verdict: 'pass' | 'block';
  concerns?: string[];
  /** See PLAN_CRITIQUE_CATEGORIES; 'uncategorized' = block verdict from a governor that sent none. */
  category?: PlanCritiqueCategory | 'uncategorized';
  reviewedBy: string;
  reviewedAt: string;
}

/**
 * Verification evidence required by moe.complete_task: the exact command the
 * worker ran to prove the task done, its exit code (must be 0), and the tail
 * of its output. Persisted on the task and surfaced to QA via get_context so
 * rejections can be anchored to evidence instead of the worker's say-so.
 * This is attestation, not execution — the daemon never runs the command
 * (tool dispatch is serialized on the global state mutex); QA re-runs it.
 */
export interface TaskVerification {
  command: string;
  exitCode: number;
  outputTail?: string;
  reportedAt: string; // ISO
  /**
   * Always 'agent-reported': this candidate-less evidence is the completing
   * agent's own claim, never runner-observed CheckRun evidence. complete_task
   * stamps it on every new report and get_context forces it on every read.
   * Optional only so records written before the label existed still load.
   */
  source?: 'agent-reported';
}

export type TaskCommitKind = 'completion' | 'checkpoint' | 'rescue';

export type TaskCommitOutcome = 'committed' | 'nothing' | 'refused' | 'failed';

/**
 * One git landing recorded by moe.record_commit (the agent wrapper's
 * post-flight, best-effort). Append-only ledger, idempotent by sha and kind, capped at
 * MAX_COMMITS_PER_TASK (newest kept). `kind`: 'completion' = feat|fix commit on
 * the shared branch after a worker session ended in REVIEW/DONE; 'checkpoint'
 * = wip commit on any other exit; 'rescue' = snapshot on
 * refs/moe/rescue/<taskId>/<ts> (never a branch, never pushed). The daemon
 * never checks the sha against git — this is attestation, verified by QA via
 * `git show <sha>`.
 */
export interface TaskCommit {
  sha: string;
  /** Rebase-stable tree id (`rev-parse <sha>^{tree}`); absent when the wrapper could not compute it. */
  treeId?: string;
  /** Branch name or `refs/moe/rescue/…` ref the commit landed on. */
  ref: string;
  kind: TaskCommitKind;
  /** Task status the wrapper resolved at landing time (e.g. REVIEW, BLOCKED, UNKNOWN). */
  status?: string;
  role: string;
  /** `<workerId>@<preflight-iso>` — matches the commit's `Moe-Session:` trailer. */
  sessionId: string;
  /** Project-relative paths the commit carried (≤500; see pathsTruncated). */
  paths: string[];
  pathsTruncated?: boolean;
  /** Subset of `paths` attributed by measurement only (never promoted to filesModified). */
  inferredPaths?: string[];
  /** Paths a peer task also declared, committed under the `contested: 'commit'` policy. */
  contested?: { path: string; taskId: string }[];
  pushed?: boolean;
  recordedBy: string;
  recordedAt: string; // ISO
  /** Worker that landed another task's lingering baseline (orphan recovery). */
  recoveredBy?: string;
  message?: string;
}

/** Result of the most recent moe.record_commit call for the task, whatever its outcome. */
export interface TaskLastCommitOutcome {
  outcome: TaskCommitOutcome;
  kind: TaskCommitKind;
  /** Refusal/failure code (e.g. MOE_COMMIT_REFUSED_NO_OWNED_PATHS, MOE_COMMIT_FAILED_REF_CONTENTION). */
  code?: string;
  sessionId: string;
  at: string; // ISO
}

/**
 * Per-DoD-item rejection record. Multiple rejections on the same item
 * indicate a structural problem the architect — not the worker — should fix.
 */
export interface FailedDodItem {
  item: string;
  rejectedAt: string;
  rejectedBy: string;
}

/**
 * Runtime-driven workflow hint attached to tool responses. Tells the agent
 * which MCP tool to call next and why — so the agent follows a server-authored
 * state machine instead of a prompt-authored workflow. Purely advisory; the
 * enforcement layer in util/enforcement.ts is what actually blocks out-of-order
 * calls. But a well-populated nextAction means the agent rarely hits enforcement
 * in the first place.
 */
/**
 * Skill the daemon recommends the agent load before invoking `NextAction.tool`.
 *
 * `name` matches a directory under `.moe/skills/<name>/SKILL.md`. `reason` is
 * a short "why now" the agent can latch onto to resist rationalizing past the
 * recommendation ("I'm blocking, not planning"). See
 * `packages/moe-daemon/src/util/recommendSkill.ts` for the phase→skill table.
 */
export interface SkillRecommendation {
  name: string;
  reason: string;
}

export interface NextAction {
  tool: string;
  args?: Record<string, unknown>;
  reason?: string;
  /**
   * Optional skill (e.g. 'verification-before-completion') the agent should
   * invoke via the host's Skill tool before performing the next action.
   * Advisory — agents can ignore — but the agent-wrapper emits a JIT
   * system-reminder naming this skill when it is set.
   */
  recommendedSkill?: SkillRecommendation;
}

/**
 * What a DONE approval rested on when it was an ATTESTATION rather than recorded
 * code delivery; persisted by moe.qa_approve under deliveryPolicy manual-artifact
 * or merged-pull-request. The daemon never checks it against git and no runner
 * observed it, so `verifiedDelivery` is the literal false: no reader can mistake
 * a manual label for a verified landing.
 */
export interface TaskDeliveryEvidence {
  /** manual-artifact: a deliverable checked by hand; merged-pull-request: a pull request declared merged. */
  kind: 'manual-artifact' | 'merged-pull-request';
  /** The artifact or pull request the reviewer named, trimmed (at most 500 chars). */
  reference: string;
  verifiedDelivery: false;
  /** The approving worker, or 'human' on the IDE/human approval path. */
  recordedBy: string;
  recordedAt: string; // ISO
}

/** Approved commands and their defining configs/scripts and protected assertion roots; approval material, never evidence. */
export interface ProtectedCheckDefinition {
  id: string;
  command: string;
  configs?: string[];
  scripts?: string[];
  assertionRoots?: string[];
}

/** Git object identity of every blob under the approved protected paths. Never evidence by itself. */
export interface RequiredCheckSnapshot {
  version: 1;
  /** Resolved tree id, not a mutable ref. */
  revision: string;
  definitionDigest: string;
  entries: { path: string; oid: string }[];
}

/** The full 40/64-hex commit `HEAD^{commit}` resolved to when submit_plan ran, and the planRevision that write committed. */
export interface PlanSourceBasis {
  version: 1;
  commit: string;
  planRevision: number;
}

/** How the task last entered PLANNING: the status it left, the write's ISO time, a per-task counter from 1. */
export interface PlanningEntry {
  from: TaskStatus;
  at: string;
  seq: number;
}

export type PlanReuseDecision = 'reuse' | 'refresh' | 'reassess' | 'replan';

/** A recorded approved-plan reuse assessment (CQ-C07). Never approval, readiness or evidence. */
export interface PlanReuseRecord {
  version: 1;
  decision: PlanReuseDecision;
  planRevision: number;
  entrySeq: number;
  /** 0-32 items of 1-300 chars, no control characters. */
  reasons: string[];
  assessedAt: string;
  basisCommit?: string;
  headCommit?: string;
  /** At most 64 normalized repo-relative paths. */
  changedPaths?: string[];
  candidate?: 'current' | 'revalidate';
}

/** One recipe (CQ-C08) in RECIPE_DEFINITIONS_PATH (context/recipes/recipe.ts), read only from committed bytes. */
export interface RecipeDefinition {
  id: string;
  kind: string;
  version: number;
  /** Become the instantiated plan's protected checks. */
  requiredChecks: ProtectedCheckDefinition[];
  /** Kind-specific settings, checked by the kind's validateDefinition. */
  params?: Record<string, unknown>;
}

/** Which recipe produced the current plan (CQ-C08). Decode with readRecipeInstance. Never approval or evidence. */
export interface RecipeInstance {
  version: 1;
  recipeId: string;
  kind: string;
  recipeVersion: number;
  definitionDigest: string;
  /** Where the definitions, the source and the protected snapshot were read. */
  commit: string;
  inputs: Record<string, string | number | boolean>;
  inputsDigest: string;
  /** The revision the PLAN_SUBMITTED write committed; a later plan edit makes the binding stale. */
  planRevision: number;
}

/**
 * Optional execution intent, canonicalized by validateExecutionContract. A docs
 * fix may supply only intendedBehavior; an API change may also need compatibility.
 * Every field is approval-relevant: changes advance planRevision in the same write.
 * This contract alone is never approval, readiness or verification evidence.
 */
export interface TaskExecutionContract {
  /** Observable behavior or outcome the change must produce. */
  intendedBehavior?: string;
  /** Behavior-level criteria; definitionOfDone remains human-owned. */
  acceptanceCriteria?: string[];
  invariants?: string[];
  /** Legacy data, wire shapes and callers that must keep working. */
  compatibility?: string[];
  /** Symbols/interfaces/producer-consumer surfaces; file scope stays in steps. */
  approvedScope?: string[];
  /** Existing implementations reused, or why a new one is introduced. */
  reuse?: string[];
  /** Source facts with path/symbol references. */
  sourceAssumptions?: string[];
  /** Required verification commands, exactly as they will be run. */
  checkRefs?: string[];
  requiredChecks?: ProtectedCheckDefinition[];
}

export const UNLANDED_REASONS = ['conflict', 'contention', 'gate', 'diverged', 'remote'] as const;
export type UnlandedReason = typeof UNLANDED_REASONS[number];

export interface LandingRetry {
  /** Why the worktree landing published nothing. */
  reason: UnlandedReason;
  /** Normalized project-relative conflict paths, when reported. */
  paths: string[];
  /** Ref holding the unpublished bytes: a task-scoped rescue ref, or the task branch refs/heads/moe/task/<taskId> when a finalizing close set the retry. */
  rescueRef: string;
  /** The attempted 40-hex target tip B, or null when not reported. */
  targetTip: string | null;
  /** Consecutive unlanded finalizes since landed/nothing-to-commit, starting at 1. */
  count: number;
  /** ISO timestamp of this unlanded finalize. */
  at: string;
}

export interface Task {
  id: string;
  epicId: string;
  title: string;
  description: string;
  definitionOfDone: string[];
  taskRails: string[];
  implementationPlan: ImplementationStep[];
  /**
   * Monotonic version of the canonical approval projection: ordered step ids,
   * original/effective (active-amendment) instructions, affectedFiles/newFiles,
   * definitionOfDone and executionContract. Owned exclusively by the daemon:
   * createTask stamps 0; updateTask derives it in the SAME durable task write.
   * Every PLAN_SUBMITTED advances once, as does a material change by any writer.
   * Execution status, startedAt/completedAt, reported modifiedFiles, progress
   * notes, amendment audit fields and inactive amendment history are not material.
   * Reopen neither resets it nor advances it by clearing execution evidence.
   *
   * A caller-supplied value is stripped, so it can be neither forged nor reset.
   * Optional because records written before this field exist: an absent stamp
   * is read as 0 (no migration, no schemaVersion bump) and materializes as a
   * real number on the row's next successful write. The domain is a
   * non-negative safe integer — shared with the Kotlin/JSON clients' Long — and
   * a stored value outside it fails closed rather than being coerced.
   *
   * Consumers (a stale-approval check, an IDE review dialog) compare the
   * revision they rendered against this one; see docs/SCHEMA.md.
   */
  planRevision?: number;
  /**
   * The planRevision an approval was bound to: the revision a token-checked
   * human approval reviewed (approveTask, PLAN_APPROVED), or the revision a
   * SPEED/TURBO plan submission committed (PLAN_AUTO_APPROVED). Daemon-owned:
   * only those approval writes set it, in the same task image as status and
   * planApprovedAt and only when it equals the planRevision that write
   * commits; every caller update (and the /ws UPDATE_TASK denylist) strips it.
   * Absent means an unchecked or legacy approval: a historical unstamped human
   * approval or a relaxed moe.set_task_status. A current human approval
   * requires expectedPlanRevision and omitting it is refused INVALID_INPUT, so
   * it never produces an absent value. The daemon never
   * writes null, and a stored null or non-integer reads exactly like absence.
   * Never backfilled from status, planApprovedAt or event names. A material
   * change advances only planRevision and keeps this number as history: it is
   * a current association only while it is a non-negative safe integer equal
   * to planRevision.
   */
  approvedPlanRevision?: number;
  /**
   * Configuration identity (see ExecutionPolicySnapshot). Daemon-owned:
   * written only inside the PLAN_SUBMITTED write, together with the
   * planRevision it records, and stripped from every caller update (and by the
   * /ws UPDATE_TASK denylist). No other write backfills, refreshes or erases it,
   * so rows that predate capture stay without one. A stored verified-local
   * snapshot is a floor a project rollback cannot lower. Decode it with
   * readExecutionPolicySnapshot and never read it as approval or readiness.
   */
  executionPolicySnapshot?: ExecutionPolicySnapshot;
  /**
   * Absent means no contract: legacy rows load unchanged, with no migration or
   * schemaVersion bump. Null or an empty contract clears it. Test absence with
   * === undefined, not key ownership: a clear leaves an own undefined key in
   * memory that is omitted on disk and after reload.
   */
  executionContract?: TaskExecutionContract;
  /**
   * Daemon-owned, measured only by submit_plan: Git object ids of every blob
   * under the approved protected paths at revision (a tree id). Valid only
   * while definitionDigest matches the current contract; readers must use
   * readRequiredCheckSnapshot. Never verification evidence by itself.
   */
  requiredCheckSnapshot?: RequiredCheckSnapshot;
  /**
   * Daemon-owned, written only by taskStore.updateTask in the PLAN_SUBMITTED write (submit_plan's capture).
   * Stripped from caller updates and the /ws denylist. Decode with readPlanSourceBasis (context/planReuseState).
   * Never approval, readiness or evidence.
   */
  planSourceBasis?: PlanSourceBasis;
  /**
   * Daemon-owned, stamped only by taskStore.updateTask on a status change into PLANNING. Stripped from caller
   * updates and the /ws denylist. Decode with readPlanningEntry. Never approval, readiness or evidence.
   */
  planningEntry?: PlanningEntry;
  /**
   * Daemon-owned, written only through taskStore.updateTask's private daemonOwned argument. Stripped from caller
   * updates and the /ws denylist. Decode with readPlanReuseRecord. Never approval, readiness or evidence.
   */
  planReuse?: PlanReuseRecord;
  /** Daemon-owned: set only on PLAN_SUBMITTED by submit_plan's internal recipe channel; stripped from caller updates. */
  recipeInstance?: RecipeInstance;
  status: TaskStatus;
  assignedWorkerId: string | null;
  branch: string | null;
  prLink: string | null;
  reopenCount: number;
  reopenReason: string | null;
  /**
   * When the task was last reopened (ISO). Daemon-owned: stamped by
   * buildReopenClearingUpdates (util/reopen.ts), so set_task_status's reopen
   * branch, StateManager.reopenTask and the board's reopen drag all write it (the
   * required-check repair's REVIEW -> WORKING in delivery/repairActivation.ts
   * stamps it directly), and stripped from board UPDATE_TASK payloads. A reopen opens a new work round, so
   * completionCommitsForReview (delivery/policy.ts) anchors on the later of this
   * and the newest rejection. qa_reject does not write it; its rejection anchors.
   */
  reopenedAt?: string;
  rejectionDetails?: RejectionDetails;
  /**
   * Accumulated history of QA rejections for this task. Newest entry first.
   * Allows triage of recurring failure patterns and prevents the previous
   * "overwrite-and-lose" behavior.
   */
  rejectionHistory?: RejectionHistoryEntry[];
  /**
   * Launch tier set at submit_plan (architect choice, floored by plan size)
   * and bumped one step by each qa_reject. Drives the claim `launch` hint.
   */
  tier?: TaskTier;
  /** Planner's effort pick at submit_plan (floored by tier); qa_reject bumps it. */
  effort?: Effort;
  /** Set at submit_plan when every plan file matches settings.routing.lowEffortFiles: low/medium effort allowed. */
  lowEffortEligible?: boolean;
  /** Planner's claude model pick from settings.routing.models; qa_reject resets it to the default. */
  model?: string;
  /** Planner's codex model pick (provider 'codex'); qa_reject resets it to the codex default. */
  codexModel?: string;
  /**
   * Snapshot of the prior implementation attempt — populated by
   * `moe.request_replan` when work is shipped back to PLANNING.
   */
  priorAttempt?: PriorAttempt;
  /**
   * Who filed the task. Beyond the original HUMAN/WORKER pair, create_task
   * resolves the caller's team role (workerId param) so agent-created rows are
   * attributable per role. Additive widening — old records stay valid.
   */
  createdBy: 'HUMAN' | 'WORKER' | 'ARCHITECT' | 'QA' | 'GOVERNOR' | 'EXCELLENCE';
  parentTaskId: string | null;
  /**
   * Declared prerequisites (task ids). Gates WORKING-status claims ONLY:
   * claim_next_task/wait_for_task skip a WORKING candidate until every listed
   * task is DONE/ARCHIVED (missing/deleted ids count as satisfied). Planning
   * and review claims are unaffected. Edited via moe.set_task_dependencies
   * (architect/governor escape hatch) so a mis-declared dep can never
   * permanently stick a row.
   */
  dependsOn?: string[];
  /**
   * Claim rank: claim_next_task, wait_for_task and resource queues order by
   * priority first. Set at create_task; changed on the board (UPDATE_TASK) or
   * via moe.set_task_priority (governor).
   */
  priority: TaskPriority;
  order: number;
  createdAt: string;
  updatedAt: string;
  planSubmittedAt?: string;
  planApprovedAt?: string;
  workStartedAt?: string;
  completedAt?: string;
  reviewStartedAt?: string;
  reviewCompletedAt?: string;
  /** What QA verified at approval (commands re-run, DoD items checked) — set by qa_approve. */
  reviewSummary?: string;
  /**
   * Set by qa_approve when DONE rested on an attestation (deliveryPolicy
   * manual-artifact or merged-pull-request) instead of recorded code delivery;
   * cleared by a later approval that needed none. See TaskDeliveryEvidence.
   */
  deliveryEvidence?: TaskDeliveryEvidence;
  /**
   * Gate command that was due at the DONE transition (qa_approve), or null if none was.
   * Absent (undefined) means not snapshotted: a record written before this field, or a DONE that skipped qa_approve. Additive; no schemaVersion bump.
   */
  requiredCheckAtDone?: string | null;
  /**
   * The worker's own account of what was delivered — the `summary` param of
   * moe.complete_task, persisted (it used to be accepted and discarded).
   * Surfaced to QA and to dependent tasks via get_context's epicSiblings.
   */
  completionSummary?: string;
  comments: TaskComment[];
  hasPendingQuestion?: boolean;
  contextFetchedBy?: string[];
  stepsCompleted?: string[];
  /** Daemon-owned links from unchanged COMPLETED steps to their successful strict writes. Absent when empty. */
  stepCompletionSources?: StepCompletionSource[];
  /** Unlanded worktree retries: set by finalize_attempt 'unlanded', or by the finalizing close (deregister, DEAD-record removal) of a worktree attempt whose REVIEW task has no completion recorded for its round; landed/nothing-to-commit null it. Absent until first retry. */
  landingRetry?: LandingRetry | null;
  /**
   * Handoff notes accumulated when workers release the task. Newest-first.
   * Surfaced to the next claimer via `moe.get_handoff_history`.
   */
  priorHandoffs?: HandoffNote[];
  /**
   * Plan-size warnings from the latest submit_plan (warn-zone only — plans past
   * the hard caps are rejected outright). Cleared when a compliant plan lands.
   * Persisted so boards/governors can see size pressure without reading chat.
   */
  planSizeWarnings?: string[];
  /** Verification evidence submitted with complete_task; see TaskVerification. */
  verification?: TaskVerification;
  /**
   * Union of per-step modifiedFiles (falling back to affectedFiles) captured
   * at complete_task, so QA sees the changed-file set without depending on
   * the worker having volunteered it per step. moe.record_commit unions each
   * committed commit's non-inferred paths into it, so it grows across
   * checkpoint/completion landings. ASSERTED attribution tier.
   */
  filesModified?: string[];
  /**
   * Git landings recorded for this task by moe.record_commit (newest last,
   * capped at MAX_COMMITS_PER_TASK). Survives qa_reject reopens — it is
   * history, not completion evidence; qa_approve looks for a completion
   * commit recorded in the current work round: at or after the later of the
   * most recent rejection and the most recent reopen (`reopenedAt`), else the
   * first step start (`workStartedAt`), else `reviewStartedAt`
   * (completionCommitsForReview in delivery/policy.ts).
   */
  commits?: TaskCommit[];
  /** Paths explicitly declared via moe.declare_files (ASSERTED tier; governor/worker lever). */
  declaredFiles?: string[];
  /** Paths the agent's editing tools were observed writing (stream-json harvest; ASSERTED tier). */
  touchedFiles?: string[];
  /** Paths committed by measurement only (MEASURED tier); PLANNED tier next session, never promoted. */
  inferredPaths?: string[];
  /**
   * Dirty paths the last session changed but could not attribute (peers
   * active, policy 'solo'/'never'). Reported, never staged. Replaced on every
   * record_commit that reports them; cleared by declaring them
   * (moe.declare_files) and landing them.
   */
  unattributedPaths?: string[];
  /** Outcome of the most recent moe.record_commit for this task, every outcome included. */
  lastCommitOutcome?: TaskLastCommitOutcome;
  /** Auto-populated lifecycle metrics; see TaskMetrics. */
  metrics?: TaskMetrics;
  /**
   * DEPRECATED and ignored. The task time-budget feature (80%/100% warn and
   * escalate) was removed: its clock ran first-claim → now in calendar time,
   * so it counted BLOCKED time and fired a false "escalate or wrap up" at any
   * transition out of a long park. Typed as unknown so legacy on-disk task
   * JSON round-trips without reintroducing a contract.
   */
  budget?: unknown;
  /** Set when submit_plan posts a critique request to governors. */
  pendingPlanCritique?: PendingPlanCritique;
  /** Result of a governor's plan critique; informational unless verdict='block'. */
  planCritiqueResult?: PlanCritiqueResult;
  /**
   * Append-only log of DoD items that failed QA review. Used to auto-flip
   * the task back to PLANNING when the SAME item fails ≥2 times, even if
   * the global reopen cap hasn't been hit.
   */
  failedDodItems?: FailedDodItem[];
  /**
   * Set true when a task exhausts BOTH its reopen budget AND the single
   * architect re-plan that follows (qa_reject hard cap), or exhausts the
   * governor plan-critique block cap. The task is parked in place (status
   * unchanged, assignee cleared) and excluded from the QA claim pool until a
   * human clears it (qa_approve / set_task_status reopen / release_task / board
   * move). This is what breaks the qa_reject and critique-block churn loops.
   */
  needsHumanReview?: boolean;
  /**
   * ISO time of the qa_reject that flipped this task to PLANNING at its reopen
   * cap: the one architect re-plan the cap grants. Written only by that flip
   * and never cleared (a reopen keeps it). The hard cap parks the task
   * (needsHumanReview) only once this is set, because `reopenCount` also counts
   * non-QA reopens (set_task_status, a board move) and so cannot tell whether
   * the re-plan ever happened. Absent on rows written before it existed, which
   * read as "no cap re-plan yet".
   */
  capReplanAt?: string;
  /**
   * Count of governor plan-critique `block` verdicts that flipped this task
   * back to PLANNING. Bounded by MAX_CRITIQUE_BLOCKS_DEFAULT; deliberately
   * separate from `reopenCount` so critique blocks don't corrupt the qa_reject
   * cap or reopen metrics.
   */
  critiqueBlockCount?: number;
  /**
   * Why the task is BLOCKED (from report_blocked). Cleared only when the
   * block itself is resolved — resource grant, set_task_status, or
   * moe.unblock_worker { resolveBlocks: true }. A plain unblock_worker frees
   * the worker's seat and leaves this intact on the still-BLOCKED task.
   */
  blockedReason?: string | null;
  /**
   * The last `blockedReason` this task carried, retained when the block is
   * cleared. `blockedReason` is nulled on every exit from BLOCKED so a later
   * grant or sweep cannot act on stale block state — but that also destroyed
   * the only record of WHY the task was parked, forcing every unblocker to
   * hand-copy the prose into `reopenReason` to preserve it. The operational
   * fields still clear; this keeps the evidence.
   */
  priorBlockedReason?: string | null;
  /**
   * Shared-resource id the task is queued on while BLOCKED. When the lease is
   * granted the daemon auto-unblocks the task (status → blockedFromStatus).
   * Null/absent means the block needs a human (chat answer, set_task_status,
   * or unblock_worker { resolveBlocks: true }).
   */
  blockedResourceId?: string | null;
  /**
   * Task ids this block is waiting on — the structured form of "BUILD-ORDER
   * BLOCK on task-X" free text. Written by report_blocked (explicit param
   * unioned with ids auto-parsed out of `reason`; existing ids only, deduped,
   * capped). When every listed task is DONE/ARCHIVED the daemon auto-unblocks
   * the task (status → blockedFromStatus) — event-driven on the prerequisite's
   * DONE/ARCHIVED transition, with a sweep backstop for pre-existing rows.
   * Missing/deleted ids count as satisfied.
   */
  blockedOnTaskIds?: string[] | null;
  /** Status to restore when the block clears. Set on the WORKING/PLANNING/REVIEW → BLOCKED flip. */
  blockedFromStatus?: TaskStatus | null;
  /** ISO timestamp of the BLOCKED flip. Cleared when the block is resolved (not on a seat-only unblock). */
  blockedAt?: string | null;
}

export interface Worker {
  id: string;
  type: WorkerType;
  projectId: string;
  epicId: string;
  currentTaskId: string | null;
  status: WorkerStatus;
  branch: string;
  modifiedFiles: string[];
  startedAt: string;
  lastActivityAt: string;
  lastError: string | null;
  errorCount: number;
  teamId: string | null;
  chatCursors?: Record<string, string>; // channelId → lastReadMessageId (default: {})
  /** Claude account the seat's current claude launch runs under (moe.lease_account); null/absent when not rotating. */
  accountId?: string | null;
  /** ISO deadline of a wrapper_restart hold; absent or null means no hold. */
  reloadHoldUntil?: string | null;
}

// =============================================================================
// Shared resources — daemon-owned leases over exclusive-use infrastructure
// (a benchmark box, a staging DB, a GPU). Replaces per-project marker files +
// pid-probe scripts: agents acquire/queue via moe.* tools, the daemon grants
// FIFO-by-priority as capacity frees, and a task BLOCKED on a resource is
// auto-unblocked when its lease is granted.
// =============================================================================

/** An active lease. Keyed by taskId so it survives CLI respawns and daemon-restart worker purges. */
export interface ResourceLease {
  taskId: string;
  workerId: string;
  /** What the holder is doing — surfaced to queued agents and list_resources. */
  note?: string;
  /** Holder's own wall-clock estimate (ms), informational only. */
  etaMs?: number;
  acquiredAt: string;
  /** Hard cap: the reaper force-releases past this (acquiredAt + maxLeaseMs). */
  expiresAt: string;
}

export interface ResourceQueueEntry {
  taskId: string;
  workerId: string;
  note?: string;
  requestedAt: string;
}

/** Runtime state of one shared resource; persisted at .moe/resources/<id>.json (daemon sole-writer). */
export interface ResourceState {
  id: string;
  holders: ResourceLease[];
  queue: ResourceQueueEntry[];
  createdAt: string;
  updatedAt: string;
}

/** Optional per-resource declaration in settings.resources; undeclared resources get the defaults. */
export interface ResourceSettings {
  /** Concurrent leases allowed. default: 1 */
  capacity?: number;
  /** Hard lease cap in ms before the reaper force-releases. default: 86400000 (24h) */
  maxLeaseMs?: number;
  /**
   * When the seat holding a task deregisters, drop that task's lease and queue
   * entry and grant the freed slot onward. Only for resources whose work dies
   * with its seat (a build slot); leave it off for an exclusive stateful host,
   * where a dead holder may have left the host dirty. default: false
   */
  releaseOnDeregister?: boolean;
  description?: string;
}

// =============================================================================
// Claude account rotation — the machine's Claude subscription accounts
// (accounts/registry.ts) plus the usage the daemons learned for them
// (state/accountStore.ts). Served in the snapshot and ACCOUNTS_UPDATED.
// Holds no credential: ids, labels, sign-in states and usage numbers.
// =============================================================================

export interface AccountView {
  provider?: ModelProvider;
  id: string;
  label: string;
  /** Only "subscription" accounts are leased. */
  signIn: 'subscription' | 'signed_out' | 'other';
  signInCheckedAt: string | null;
  /** Live usage windows by name ("five_hour", "seven_day", …). */
  windows: Record<string, { percent: number | null; resetsAt: string | null }>;
  /** Highest live percent; null before any report. */
  peakPercent: number | null;
  /** When usage or a refusal stops blocking the account; null when it does not block it now. */
  blockedUntil: string | null;
  /** The account the next lease would pick. */
  active: boolean;
  /** Non-DEAD workers whose current launch runs under this account. */
  seats: string[];
}

export interface AccountRotationView {
  /** Older daemons only support Claude. */
  supportsCodex?: boolean;
  registryFile: string;
  switchAtPercent: number;
  /** Why the registry cannot be used (rotation is off until it is fixed); null when it is fine. */
  error: string | null;
  /** How to run the `accounts` CLI on this machine (the IDE runs sign-in through it). */
  cli: { node: string; script: string };
  /** Registry (fill) order. */
  accounts: AccountView[];
}

// =============================================================================
// Execution attempts — durable identity for one execution of one task
// =============================================================================
//
// Every execution of a task gets a record, so a later call can be told whether
// it belongs to the current attempt or a superseded one. Purely additive: no
// existing type changed, no schemaVersion bump, no migration (same shape as the
// Task.planRevision addition above).
// =============================================================================

/**
 * Lifecycle of one attempt. `closed` is terminal. Which phase may legally
 * follow which is NOT decided here — that belongs to the work that wires
 * attempts into claim/complete/release, which is the only thing that knows.
 */
export type ExecutionAttemptPhase = 'running' | 'finalizing' | 'reconciling' | 'closed';

/**
 * What a runner's sidecar SAYS it is doing when it pings moe.heartbeat:
 *  - `process`  — the CLI subprocess it launched is still there
 *  - `provider` — that process is in a call to its model provider
 *  - `waiting`  — it is parked waiting for input (a human, an approval)
 *  - `progress` — it observed the execution actually move (output, a tool call)
 *
 * A CLAIM, NEVER A VERDICT. Nothing may treat any of these as proof that the
 * execution is alive: the daemon does not probe a process, and a sidecar can
 * report `process` for one that died a second ago. At best a kind narrows what
 * a human or a later probe should ask about — exactly like processStartedAt
 * and host below. The inverse is equally out of bounds: the absence of a
 * presence kind is not evidence of death, because a quiet build is not
 * evidence of a dead worker.
 */
export type AttemptPresenceKind = 'process' | 'provider' | 'waiting' | 'progress';

/** One execution of one task; persisted at .moe/attempts/<id>.json (daemon sole-writer). */
export interface ExecutionAttempt {
  id: string;
  taskId: string;
  /** Worker seat that opened the attempt. */
  workerId: string;
  /** Wrapper/runner session that owns the process side of the attempt. */
  runnerId: string;
  /**
   * Fencing token: monotonic per task, starting at 1, NEVER reused — not after
   * a closed attempt, not after a deleted record, not after a daemon restart.
   * Allocated as (max generation over every prior attempt for the task) + 1, so
   * it must never be derived from how many attempt records currently exist.
   * The domain is a positive safe integer, shared with the Kotlin/JSON clients'
   * Long; a value outside it fails closed rather than being coerced.
   */
  generation: number;
  /** Checkout/worktree the attempt runs against. */
  workspace: string;
  /**
   * Set once by the claim; 'worktree' means workspace is the task's worktree.
   * Absent on older records, which read as 'shared': no migration/version bump.
   */
  workspaceMode?: ExecutionWorkspaceMode;
  phase: ExecutionAttemptPhase;
  startedAt: string;
  /** When `phase` last changed. */
  lastPhaseAt: string;
  /**
   * Advisory hints for a later reattachment path, not evidence of liveness: a
   * recorded process start time and host CANNOT prove the process is still
   * alive, and nothing may treat them as proof. At best they narrow which
   * candidate process an external probe should ask about.
   */
  processStartedAt?: string;
  host?: string;
  /**
   * Latest presence kind reported for this attempt, and when it was reported.
   * Both optional: every attempt written before presence existed stays valid,
   * so there is no migration. Written ONLY by recordAttemptPresence in
   * state/attemptStore.ts, which deliberately never touches `lastPhaseAt` —
   * the reconcile-window sweep measures its window from that field, and a 60s
   * ping that refreshed it would make a reconciling attempt immortal.
   *
   * Read the AttemptPresenceKind comment before using either of these: they are
   * a sidecar's self-report, not verified liveness.
   */
  presenceKind?: AttemptPresenceKind;
  presenceAt?: string;
  /**
   * Configuration identity (see ExecutionPolicySnapshot). Captured once by the
   * claim path (tools/claimNextTask.ts deriveAttemptPolicySnapshot) when a NEW
   * attempt opens; repair and own-seat resume keep the original, and a
   * successor records a fresh identity. Never rewritten or backfilled, so it is
   * absent on every record opened before capture existed. Readers get detached
   * copies. Decode it with readExecutionPolicySnapshot and never read it as
   * approval or readiness.
   */
  executionPolicySnapshot?: ExecutionPolicySnapshot;
  /** The latest get_context packet served to this attempt's own worker (see ServedContextReceipt). */
  contextReceipt?: ServedContextReceipt;
  /** Strict step completions on this attempt, oldest first; absent until the first (see StepCompletionEvidence). */
  stepCompletions?: StepCompletionEvidence[];
}

/** Published with COMPLETED, never inferred from the step's timestamps or from attempt history alone. */
export interface StepCompletionSource {
  stepId: string;
  attemptId: string;
  generation: number;
  /** Zero-based index into the attempt's append-only stepCompletions. */
  entryIndex: number;
  /** landingRetry.count when this step completed, or zero before the first failure. */
  landingCount: number;
}

/**
 * Strict execution evidence (CQ-F08), appended by recordStepCompletion before
 * the task write. A failed write leaves an unlinked entry, not proof of progress.
 * Decode with readStepCompletions; eligibility also requires the task's link
 * (see assertCompletionEvidenceEligible). Never approval.
 */
export interface StepCompletionEvidence {
  stepId: string;
  /** The task's approved planRevision the step was completed under. */
  planRevision: number;
  completedAt: string;
}

/**
 * The latest default or view:"full" get_context packet served to an attempt's
 * own worker for one receiving session. Written only by
 * attemptStore.recordContextReceipt, persisted before it is served; a later
 * receipt replaces it. Never backfilled. Purely additive: no migration, no
 * schemaVersion bump. Decode it with readContextReceipt.
 *
 * It records what was served to whom. It is NEVER approval, model
 * understanding, readiness or liveness, and a packet id never substitutes for
 * plan approval (that stays Task.approvedPlanRevision === Task.planRevision).
 */
export interface ServedContextReceipt {
  /** 'ctxreceipt-<32 hex>'. */
  id: string;
  /** 'sha256:<64 hex>' of the served payload without its servedContext block. */
  packetId: string;
  taskId: string;
  attemptId: string;
  generation: number;
  workerId: string;
  /**
   * The receiving session's incarnation exactly as its runner names it (the
   * wrapper's MOE_SESSION_ID `<workerId>@<preflight-iso>`, one per CLI launch).
   * The daemon never derives it; it is never evidence of liveness.
   */
  sessionId: string;
  /** The task's planRevision when served. */
  planRevision: number;
  /** Task.approvedPlanRevision when it was a non-negative safe integer; else ABSENT, never null (the F04 rule). */
  approvedPlanRevision?: number;
  /** Which non-status read was served. */
  view: 'default' | 'full';
  servedAt: string;
}

// =============================================================================
// Candidates — the exact bytes a task is offering for delivery
// =============================================================================
//
// A candidate names one fixed set of bytes, so review and checks can bind to
// something immutable instead of to a moving working tree. Purely additive: no
// existing type changed, no schemaVersion bump, no migration (same shape as the
// ExecutionAttempt addition above).
// =============================================================================

/**
 * One offered set of bytes for one task; persisted at .moe/candidates/<id>.json
 * (daemon sole-writer, via state/candidateStore.ts only).
 *
 * IMMUTABLE. A candidate is never edited: a changed tree is a NEW candidate
 * with a new id, and the store refuses a same-id record that differs in any
 * field. There is deliberately no `updatedAt` and no update path — adding
 * either later would be a design regression, not a feature.
 *
 * PROVENANCE. `baseRevision` and `treeSha` are what the runner REPORTED. The
 * daemon never checks a report against git, so it has observed and verified
 * neither; a consumer that needs proof must re-derive it from the repository.
 */
export interface Candidate {
  readonly id: string;
  /** Execution attempt that produced these bytes (an ExecutionAttempt id). */
  readonly attemptId: string;
  readonly taskId: string;
  /** Runner-reported commit the bytes were built on. */
  readonly baseRevision: string;
  /** Runner-reported tree or commit sha naming the offered bytes. */
  readonly treeSha: string;
  /** Where the runner intends to deliver the bytes, e.g. `refs/heads/wave1-pilot`. */
  readonly deliveryTarget: string;
  /**
   * The runner's `git ls-tree -r` entries for the task's protected check paths in
   * this tree, strictly ascending by path (UTF-8 bytes). Reported, never verified
   * by the daemon (V03 authenticates runners). Absent means not measured.
   */
  readonly protectedEntries?: readonly { readonly path: string; readonly oid: string }[];
  /** Daemon clock when the candidate was first recorded. */
  readonly createdAt: string;
}

// =============================================================================
// Reviews — which bytes a reviewer actually signed off on
// =============================================================================
//
// A QA decision is worthless unless it names the bytes it was made against. A
// Review binds one decision to one Candidate, so an approval can never be read
// as blessing a tree the reviewer never saw. Purely additive: no existing type
// changed, no schemaVersion bump, no migration (same shape as the Candidate
// addition above).
// =============================================================================

/** The two outcomes a reviewer can record. There is no third, and no "pending". */
export type ReviewDecision = 'approve' | 'reject';

/**
 * One QA decision about one candidate; persisted at .moe/reviews/<id>.json
 * (daemon sole-writer, via state/reviewStore.ts only).
 *
 * APPEND-ONLY. A review is never edited and never deleted: reviewing a reopened
 * task again APPENDS a second record. state/reviewStore.ts has no update and no
 * delete function, and that absence is the rule — a later caller cannot misuse
 * a function that does not exist.
 *
 * `candidateId` is the whole point of the record. It is the candidate that was
 * CURRENT when the decision landed, which qa_approve/qa_reject have already
 * checked against the candidate the reviewer said they read.
 */
export interface Review {
  readonly id: string;
  readonly taskId: string;
  /** The exact Candidate the decision was made against. */
  readonly candidateId: string;
  /** Worker seat that made the call, or `human` on the IDE/human approval path. */
  readonly reviewerId: string;
  readonly decision: ReviewDecision;
  /** What the reviewer said they verified — qa_approve's summary, qa_reject's reason. */
  readonly summary: string;
  /** Daemon clock when the decision was recorded. */
  readonly createdAt: string;
}

// =============================================================================
// Check runs — what a check reported about one candidate's exact bytes
// =============================================================================
//
// A CheckRun is the result someone REPORTED for one command run against one
// Candidate's tree, so a later gate can ask about exactly those bytes instead of
// about a task. Purely additive: no existing type changed, no schemaVersion
// bump, no migration (same shape as the Candidate addition above).
// =============================================================================

/**
 * Where a check result says it came from. DECLARED PROVENANCE, nothing more:
 * the daemon never executes the command and does not authenticate the caller,
 * so `runner-observed` is a claim about the source of the result — not proof
 * that the command ran, and not a verified identity of whoever reported it.
 * There is no third value and no default.
 */
export type CheckRunSource = 'runner-observed' | 'agent-reported';

/** How a check run ended, as REPORTED. Only `passed` can ever count toward a gate. */
export type CheckOutcome =
  /** Ran to completion and passed (exit 0). */
  | 'passed'
  /** Ran to completion and the code under test failed (nonzero exit). */
  | 'code-failure'
  /** The runner or environment failed, which says nothing about the code. */
  | 'infra-failure'
  /** Stopped at its time budget. */
  | 'timeout'
  /** Never ran. */
  | 'skipped'
  /** Ran, but the result cannot be judged. */
  | 'inconclusive';

/**
 * One reported command result for one candidate; persisted at
 * .moe/checks/<id>.json (daemon sole-writer, via state/checkRunStore.ts only).
 *
 * IMMUTABLE. A check run is never edited and never deleted, and a candidate
 * ACCUMULATES runs rather than owning one row that is overwritten: running the
 * check again is a new record under a new id.
 *
 * RECORDING IS NOT ELIGIBILITY. Recording checks shape, that the candidate
 * exists and that the reported tree equals the candidate's. Whether a stored
 * run satisfies a gate (its command, exit code or source) is decided later by
 * policy, and rows loaded from disk are never re-checked or repaired.
 */
export interface CheckRun {
  readonly id: string;
  /** The Candidate whose bytes were checked. */
  readonly candidateId: string;
  /** The tree the reporter says it checked. Recording refuses one that differs from the candidate's. */
  readonly treeSha: string;
  /** The command exactly as reported: never trimmed, rewritten or run. */
  readonly command: string;
  /** Signed exit code as reported. A failing run is recorded exactly like a passing one. */
  readonly exitCode: number;
  /** The END of the output, at most 16384 UTF-8 bytes, starting on a whole character; '' when none was sent. */
  readonly outputTail: string;
  /** The runner the report names. Reported, not authenticated. */
  readonly runnerId: string;
  readonly source: CheckRunSource;
  // Execution identities. REPORTED like treeSha: shape-validated, never
  // authenticated. ABSENT on every row recorded before they existed and on any
  // report that omits them; such a row is an unclassified legacy report. Nothing
  // defaults, infers (no outcome from exitCode) or backfills them, and no stored
  // row is rewritten.
  /** How the run ended. `passed` requires exit 0, `code-failure` a nonzero exit. */
  readonly outcome?: CheckOutcome;
  /** The Task.planRevision the reporter ran under. */
  readonly planRevision?: number;
  /** Opaque execution-environment identity (e.g. an image or toolchain digest): compared exactly, never parsed. */
  readonly environment?: string;
  /** The dispatch request this run answers. */
  readonly dispatchId?: string;
  /**
   * The ExecutionAttempt the check ran under: the producer's or a REVIEWER's.
   * Distinct from Candidate.attemptId, which is always the producer.
   */
  readonly attemptId?: string;
  /**
   * Daemon clock when the run was first recorded. Every NEW record is stamped
   * with it, and a caller can never supply it. Optional ONLY so rows written
   * before the field existed still load; lists order such rows first.
   */
  readonly createdAt?: string;
}

/**
 * Which check a trusted runner was asked to run; .moe/checks/dispatches/<id>.json, written only by
 * state/checkObservationStore.ts. Pinned while current: the task's current candidate, its tree, its approved
 * planRevision (at least 1) and the channel's runnerId, never caller-supplied. Never edited or deleted.
 */
export interface CheckDispatch {
  readonly id: string;
  readonly taskId: string;
  readonly candidateId: string;
  readonly treeSha: string;
  readonly planRevision: number;
  /** Verbatim, under the CheckRun command rule. */
  readonly command: string;
  readonly checkId?: string;
  /** Opaque and verbatim: compared exactly. */
  readonly environment: string;
  readonly runnerId: string;
  readonly createdAt: string;
}

export type DiagnosticReportStatus = 'complete' | 'incomplete' | 'malformed';

/**
 * The one CheckRun observed for a dispatch, whose id it carries; .moe/checks/observations/<dispatchId>.json,
 * written only by state/checkObservationStore.ts after that run, never edited. A record_check_run run has none.
 */
export interface CheckObservation {
  readonly id: string;
  readonly checkRunId: string;
  readonly runnerId: string;
  readonly createdAt: string;
  /** Optional diagnostics, never evidence. Hex digest of JSON.stringify of the checks/reports/<checkRunId>.json record. */
  readonly report?: { readonly sha256: string; readonly status: DiagnosticReportStatus };
}

// =============================================================================
// Delivery receipts — where a wrapper says one candidate's bytes landed
// =============================================================================
//
// A DeliveryReceipt records ONE landing of ONE Candidate as the wrapper that
// performed it reported it, so a wrapper that crashed after moving the target
// ref can ask on its next pass whether the landing already happened instead of
// landing again. Purely additive: no existing type changed, no schemaVersion
// bump, no migration (same shape as the CheckRun addition above).
// =============================================================================

/**
 * One reported landing of one candidate; persisted at .moe/receipts/<id>.json
 * (daemon sole-writer, via state/receiptStore.ts only).
 *
 * REPORTED, NEVER VERIFIED. This is the daemon's record of what a wrapper SAID
 * about a landing it performed. The daemon is state-only: it neither performs
 * the landing nor checks the report against git, so nothing may treat a
 * receipt as independent proof that the bytes are where it says. A consumer
 * that needs proof must re-derive it from the repository.
 *
 * AT MOST ONE PER CANDIDATE, NEVER REWRITTEN. The candidate is the key: an
 * identical repeat report returns the stored receipt and writes nothing, and a
 * report that contradicts it is refused, because overwriting would erase the
 * evidence of a second landing. There is no update and no delete path.
 */
export interface DeliveryReceipt {
  /** Always generated by the daemon; never chosen by the caller. */
  readonly id: string;
  /** The Candidate whose bytes landed. */
  readonly candidateId: string;
  /** The ref the wrapper landed on, e.g. `refs/heads/wave1-pilot`, as reported. */
  readonly target: string;
  /** Where the target pointed before the landing: 40 hex, git's all-zero id for a ref that did not exist. */
  readonly targetBefore: string;
  /** Where the target pointed after the landing: 40 hex. */
  readonly targetAfter: string;
  /** The revision the wrapper reports it landed: 40 hex. */
  readonly landedRevision: string;
  /** The push result exactly as reported; null when no push was required. */
  readonly pushResult: string | null;
}

export type ProposalType = 'ADD_RAIL' | 'MODIFY_RAIL' | 'REMOVE_RAIL';
export type ProposalStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface RailProposal {
  id: string;
  workerId: string;
  taskId: string;
  proposalType: ProposalType;
  targetScope: 'GLOBAL' | 'EPIC' | 'TASK';
  currentValue: string | null;
  proposedValue: string;
  reason: string;
  status: ProposalStatus;
  resolvedAt: string | null;
  resolvedBy: 'HUMAN' | 'AUTO' | null;
  createdAt: string;
}

export const ACTIVITY_EVENT_TYPES = [
  'PROJECT_CREATED',
  'PROJECT_SETTINGS_UPDATED',
  'GLOBAL_RAILS_UPDATED',
  'EPIC_CREATED',
  'EPIC_UPDATED',
  'EPIC_DELETED',
  'EPIC_STARTED',
  'EPIC_COMPLETED',
  'EPIC_ARCHIVED',
  'TASK_CREATED',
  'TASK_UPDATED',
  'TASK_DELETED',
  'TASK_STARTED',
  'PLAN_SUBMITTED',
  'PLAN_APPROVED',
  'PLAN_AUTO_APPROVED',
  'PLAN_REJECTED',
  'STEP_STARTED',
  'STEP_COMPLETED',
  'TASK_COMPLETED',
  'PR_OPENED',
  'TASK_REOPENED',
  'QA_APPROVED',
  'QA_REJECTED',
  'WORKER_CREATED',
  'WORKER_CONNECTED',
  'WORKER_DISCONNECTED',
  'WORKER_ERROR',
  'WORKER_BLOCKED',
  'WORKER_REPLACED',
  'WORKER_RELEASED',
  'WORKER_UNBLOCKED',
  'WORKER_GOVERNING',
  'WORKER_TIMEOUT',
  'TASK_BLOCKED',
  'TASK_UNBLOCKED',
  // Reserved for the (deferred, not yet built) unassigned-BLOCKED park sweep.
  'TASK_BLOCK_PARKED',
  'TASK_COMMIT_RECORDED',
  'TASK_FILES_DECLARED',
  'TASK_DEPENDENCIES_SET',
  'TASK_PRIORITY_SET',
  'RESOURCE_ACQUIRED',
  'RESOURCE_QUEUED',
  'RESOURCE_RELEASED',
  'RESOURCE_GRANTED',
  'RESOURCE_LEASE_EXPIRED',
  'ACCOUNT_SWITCHED',
  'ACCOUNTS_EXHAUSTED',
  'ACCOUNT_SIGNED_OUT',
  'PROPOSAL_CREATED',
  'PROPOSAL_APPROVED',
  'PROPOSAL_REJECTED',
  'TEAM_CREATED',
  'TEAM_UPDATED',
  'TEAM_DELETED',
  'TEAM_MEMBER_ADDED',
  'TEAM_MEMBER_REMOVED',
  'TASK_ARCHIVED',
  'TASK_COMMENT_ADDED',
  'PROPOSAL_PURGED',
  'MESSAGE_CREATED',
  'CHANNEL_CREATED',
  'CHANNEL_DELETED',
  'PIN_CREATED',
  'PIN_REMOVED',
  'PIN_TOGGLED',
  'DECISION_PROPOSED',
  'DECISION_APPROVED',
  'DECISION_REJECTED',
  'AGENT_TOOL_EVENT'
] as const;

export type ActivityEventType = typeof ACTIVITY_EVENT_TYPES[number];

export interface ActivityEvent {
  id: string;
  timestamp: string;
  projectId: string;
  epicId?: string;
  taskId?: string;
  workerId?: string;
  event: ActivityEventType;
  payload: Record<string, unknown>;
}

export interface MoeStateSnapshot {
  project: Project;
  epics: Epic[];
  tasks: Task[];
  workers: Worker[];
  proposals: RailProposal[];
  teams: Team[];
  channels: ChatChannel[];
  decisions: Decision[];
  resources: ResourceState[];
  accountRotation: AccountRotationView;
}

// =============================================================================
// Chat Types
// =============================================================================

export interface ChatMessage {
  id: string;                    // "msg-{uuid}"
  channel: string;               // channel ID
  sender: string;                // workerId or "human" or "system"
  content: string;               // message text (max 10KB)
  replyTo: string | null;        // parent message ID for threading
  mentions: string[];            // parsed @mentions (workerId strings)
  timestamp: string;             // ISO 8601
  decisionId?: string;           // linked decision ID (if this message proposes a decision)
}

export interface ChatChannel {
  id: string;                    // "chan-{uuid}"
  name: string;                  // "general", "epic-auth", "task-login"
  type: 'general' | 'role' | 'custom';
  linkedEntityId: string | null; // epicId or taskId if type is epic/task
  createdAt: string;
}

export interface PinEntry {
  messageId: string;
  pinnedBy: string;
  pinnedAt: string;
  done: boolean;
  doneAt: string | null;
}

export type DecisionStatus = 'proposed' | 'approved' | 'rejected';

export interface Decision {
  id: string;
  proposedBy: string;
  content: string;
  status: DecisionStatus;
  approvedBy: string | null;
  channel: string | null;
  messageId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface DaemonInfo {
  port: number;
  pid: number;
  startedAt: string;
  projectPath: string;
  /** Present only when the bind host is not '127.0.0.1' (e.g. 'wsl' for WSL agents: loopback plus the WSL adapter). */
  bindHost?: string;
  /**
   * Linux only: the writer's pid namespace, `readlink /proc/self/ns/pid` (for example `pid:[4026531836]`); absent
   * elsewhere. A reader in another pid namespace (a container, another WSL distro) cannot judge `pid`, so /health
   * alone decides; see isOtherPidNamespace (server/probeHost.ts).
   */
  pidNamespace?: string;
}

export interface PlanningNotes {
  approachesConsidered?: string;
  codebaseInsights?: string;
  risks?: string;
  keyFiles?: string[];
}
