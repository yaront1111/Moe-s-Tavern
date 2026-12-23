import path from 'path';
import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import type { ExecutionAttempt, ExecutionPolicySnapshot, ExecutionWorkspaceMode, Task, TaskPriority } from '../types/schema.js';
import { MoeError, missingRequired, notAllowed, invalidState, notFound, invalidInput } from '../util/errors.js';
import { WORKER_TYPE_SCHEMA, normalizeWorkerType, refreshWorkerType } from './joinTeam.js';
import { closeHandedBackAttempts, closeOpenAttempts, currentAttempt, listAttempts, openAttempt } from '../state/attemptStore.js';
import { endReloadHold } from '../state/workerLifecycle.js';
import { ACCEPTS_ACCOUNT_SWITCH, accountSwitchReply, accountPoolSpent, idleSwitchFor } from '../state/accountStore.js';
import { planSubmissionSnapshot } from '../state/taskStore.js';
import { resolveAttemptWorkspace, resolveWorktreeMode } from '../state/validators.js';
import { validateEntityId } from '../util/sanitize.js';
import { logger } from '../util/logger.js';
import { AGENT_CLAIMABLE_STATUSES, assertAgentClaimableStatuses } from '../util/claimableStatuses.js';
import {
  blockingHold,
  finalizingAttemptsByTask,
  foreignFinalizingAttempt,
  foreignFinalizingRefusal,
  executionAdmissionRefusal,
  heldTaskRefusal,
  isClaimGatedByDependsOn,
  ownFinalizingAttempt,
  parseExecutionRoute
} from '../util/claimEligibility.js';
import { resolveLaunch } from '../util/routing.js';
import { dependencyShortfall, describeUnmetDependency, unmetDependsOn } from '../state/dependencyUnblock.js';
import { describeMissingEvidence, isVerifiedLocal } from '../delivery/policy.js';
import {
  assertNoLiveLease,
  claimLostRace,
  attemptFinalizingRefusal,
  attemptReconcilingRefusal,
  dependencyEvidenceRefusal
} from '../util/claimGuards.js';
import { PathSet, completedStepFiles } from '../util/attributionTiers.js';
import { recommendSkillFor } from '../util/recommendSkill.js';
import { resolveWorkerRole } from '../util/workerRole.js';
import { computeFileCollisions, DEFAULT_APPEND_ONLY_FILES, type FileCollision } from '../util/affectedFiles.js';
import { isGroupToken } from '../util/mentionRouter.js';
import { computeDiskStateSignature } from '../util/diskState.js';
import { awaitingPlanReuse, planReuseContext } from '../context/planReuseJob.js';
import {
  healTeamMembership,
  noTeamMembershipRefusal,
  resolveEffectiveTeam
} from '../util/teamMembershipHeal.js';

const PRIORITY_WEIGHT: Record<TaskPriority, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3
};

/**
 * Bounds on the runner's process identity. host matches the delivery receipt
 * target's 255; a start time is a timestamp or a `<pid>@<token>` pair, never
 * prose, so 200 is generous.
 */
const IDENTITY_MAX_CHARS = { processStartedAt: 200, host: 255 } as const;

/** The runner's process identity, exactly as it sent it. */
type ProcessIdentity = Record<keyof typeof IDENTITY_MAX_CHARS, string>;

function readIdentityField(field: keyof typeof IDENTITY_MAX_CHARS, value: unknown): string {
  if (typeof value !== 'string') throw invalidInput(field, 'must be a non-blank string when supplied');
  // The bound comes before the two checks that walk the string, because both
  // allocate over its whole length and this handler holds the state mutex: a
  // caller that sends megabytes must be refused in O(1), not scanned first.
  const max = IDENTITY_MAX_CHARS[field];
  if (value.length > max) throw invalidInput(field, `must be ${max} characters or fewer`);
  if (value.trim() === '') throw invalidInput(field, 'must be a non-blank string when supplied');
  // C0 controls and DEL, the rule the delivery receipt target follows.
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) throw invalidInput(field, 'must not contain control characters');
  }
  return value;
}

/**
 * The runner's process identity from a claim, or null when it sent none. The
 * runner supplies both values exactly as it will present them to
 * moe.reattach_attempt; the daemon never derives, probes or defaults either.
 *
 * A malformed value is REFUSED, never dropped: a dropped value reads as a
 * successful claim and costs the seat its reattachability hours later, at a
 * restart, with nothing in the log. Half an identity is refused the same way,
 * because reattach requires both and compares both exactly, so half could
 * never match. Omitting both is fully supported and changes nothing.
 */
function readProcessIdentity(processStartedAt: unknown, host: unknown): ProcessIdentity | null {
  if (processStartedAt === undefined && host === undefined) return null;
  if (processStartedAt === undefined) throw invalidInput('processStartedAt', 'must be supplied together with host');
  if (host === undefined) throw invalidInput('host', 'must be supplied together with processStartedAt');
  return {
    processStartedAt: readIdentityField('processStartedAt', processStartedAt),
    host: readIdentityField('host', host),
  };
}

/**
 * The configuration identity a NEW attempt records, from daemon state alone:
 * the task's stored snapshot and the live project settings, at the task's
 * planRevision (absent reads as 0). A stored verified-local task snapshot is a
 * floor a project rollback cannot lower: taskStore.planSubmissionSnapshot is the
 * one floor rule tasks and attempts share. A successor records a FRESH identity,
 * so a predecessor attempt's strict identity that came only from live settings
 * is history, not a task requirement. Never read from claim arguments, and
 * never approval or readiness.
 *
 * Error handling: a malformed planRevision (null included: no `??` coercion),
 * task snapshot or setting throws INVALID_INPUT.
 */
export function deriveAttemptPolicySnapshot(state: StateManager, task: Task): ExecutionPolicySnapshot {
  const planRevision = task.planRevision === undefined ? 0 : task.planRevision;
  return planSubmissionSnapshot(state.project?.settings, task.executionPolicySnapshot, planRevision);
}

/**
 * Open the attempt for a claim whose assignment write has ALREADY succeeded,
 * or adopt the one still open on a genuine resume; `opened` is false only for
 * an adoption, which must keep its completed steps. Three arms:
 *  1. Nothing open: open a fresh attempt (generation = max over prior + 1).
 *  2. One already open on a resume — this worker held the seat before this
 *     claim and the open attempt is its own: adopt it. A respawned CLI coming
 *     back to its task is the same execution, not a second one, so the attempt
 *     keeps the identity its opening claim recorded; a resume never rewrites it.
 *  3. ATTEMPT_ALREADY_OPEN otherwise: a `running` or `reconciling` leftover of
 *     a seat that was given up without closing it (a crash between a release's
 *     two writes, or a hand-back that predates closing on hand-back), so close
 *     it through the shared helper and open the successor generation.
 *
 * Another worker's `finalizing` attempt is never such a leftover: it is that
 * worker's landing, not yet acknowledged, and only the closes
 * attemptStore.closeHandedBackAttempts lists may end it (moe.finalize_attempt
 * first among them; never a claim). The claim path refuses or skips
 * that row before any write (util/claimEligibility.ts), so arm 3 throws the same
 * refusal instead of closing it — a backstop for a row that reached the
 * assignment write some other way. The caller's handBackUnrecordedClaim then
 * undoes that write, and its seat clear closes only running/reconciling.
 * Any other failure propagates; the caller treats it as fatal to the claim.
 *
 * The resume is adopted BEFORE anything is derived, so it keeps its original
 * snapshot (or none, for a historical attempt), workspaceMode and workspace even
 * when the task or settings are malformed now. Every other arm opens with
 * deriveAttemptPolicySnapshot's identity; a derivation failure propagates like any other.
 */
async function openClaimAttempt(
  state: StateManager,
  taskId: string,
  workerId: string,
  resumingOwnSeat: boolean,
  identity: ProcessIdentity | null
): Promise<{ attempt: ExecutionAttempt; opened: boolean }> {
  const resumed = currentAttempt(state, taskId);
  if (resumed && resumingOwnSeat && resumed.workerId === workerId) return { attempt: resumed, opened: false };
  const task = state.getTask(taskId);
  if (!task) throw notFound('Task', taskId);
  const workspaceMode: ExecutionWorkspaceMode = task.status === 'WORKING'
    && resolveWorktreeMode(state.project?.settings) === 'on' ? 'worktree' : 'shared';
  const workspace = workspaceMode === 'worktree'
    ? path.join(state.projectPath, '.worktrees', validateEntityId(taskId, 'taskId')) : state.projectPath;
  const params = {
    taskId,
    workerId,
    // runnerId stays the worker id (reattach never compares it); mode/path are
    // daemon-derived once, so resuming an attempt never switches its checkout.
    runnerId: workerId,
    workspace,
    workspaceMode,
    // The runner's process identity, recorded exactly as it was sent so that
    // moe.reattach_attempt can match it after a restart. Without identity, the
    // processStartedAt and host keys remain absent.
    ...identity,
    // Derived from daemon state only; claim arguments never reach openAttempt.
    executionPolicySnapshot: deriveAttemptPolicySnapshot(state, task),
  };
  try {
    return { attempt: await openAttempt(state, params), opened: true };
  } catch (err: unknown) {
    if (!(err instanceof MoeError && err.codeName === 'ATTEMPT_ALREADY_OPEN')) throw err;
  }
  const landing = foreignFinalizingAttempt(finalizingAttemptsByTask(state), taskId, workerId);
  if (landing) throw foreignFinalizingRefusal(landing);
  await closeOpenAttempts(state, taskId);
  return { attempt: await openAttempt(state, params), opened: true };
}

/**
 * A new verified-local worker attempt does the completed steps again (governor
 * decision on task-9f3f19bc): complete_task counts an earlier attempt's evidence
 * only while landingRetry is set, and a VM seat has no moe.request_replan. Only
 * the completion is undone. The note, modifiedFiles and amendments stay for the
 * new seat to check, and filesModified keeps the paths ASSERTED meanwhile.
 * Writes nothing when no step resets; returns the current row either way.
 */
async function resetCompletedSteps(state: StateManager, task: Task, attempt: ExecutionAttempt): Promise<Task> {
  const plan = task.implementationPlan ?? [];
  if (task.status !== 'WORKING' || task.landingRetry
    || attempt.executionPolicySnapshot?.profile !== 'verified-local'
    || !plan.some((s) => s.status === 'COMPLETED')) return task;
  return state.updateTask(task.id, {
    implementationPlan: plan.map((s) => s.status === 'COMPLETED'
      ? { ...s, status: 'PENDING' as const, startedAt: undefined, completedAt: undefined } : s),
    stepsCompleted: [],
    filesModified: new PathSet().addAll(task.filesModified).addAll(completedStepFiles(task)).values(),
  }, undefined, attempt.workerId);
}

/**
 * Best-effort compensation for a claim that failed after its assignment write:
 * its attempt did not open, or the step reset that follows was not written.
 * Handing back the assignment also closes the attempt. updateTask leaves the
 * worker record to a caller that writes an explicit null, so a seat that
 * already held the task is freed here. If the hand-back fails, the task is
 * still that seat's and only the attempt is closed: left open, this seat's next
 * claim would adopt it and never reset the steps. Its own try/catch, because a
 * failed compensation must never mask the error that made it necessary.
 */
async function handBackUnrecordedClaim(state: StateManager, taskId: string, workerId: string): Promise<void> {
  try {
    await state.updateTask(taskId, { assignedWorkerId: null }, undefined, workerId);
    if (state.getWorker(workerId)?.currentTaskId === taskId) {
      await state.touchWorker(workerId, { status: 'IDLE', currentTaskId: null });
    }
  } catch (err: unknown) {
    logger.error({ taskId, workerId, error: err }, 'claim_next_task: could not hand back the assignment of a failed claim');
    await closeHandedBackAttempts(state, taskId).catch((error: unknown) => {
      logger.error({ taskId, workerId, error }, 'claim_next_task: could not close the attempt of a failed claim');
    });
  }
}

/**
 * The explicit-taskId refusal for a row a daemon restart is HOLDING. A task
 * whose attempt is `reconciling` is held for its owner: the restart parked it
 * because it lost sight of that execution, and the owner's runner may be seconds
 * from reattaching — so handing the row to anyone else would start a second
 * execution of live work.
 *
 * Scoped to the TASK, NOT to the caller: that is the whole difference from the
 * finalizing hold, which stops a worker taking MORE work; copying that scope
 * here would let a third party walk straight in. The holder itself is exempt:
 * its own resume is not a takeover (reattachment has its own tool).
 *
 * And ONLY while the row is still assigned to the holder. The hold exists for a
 * seat that owns its task; a reconciling attempt on a row that is unassigned or
 * assigned to somebody else protects nobody — it is an orphan from a hand-back
 * that predates closing on hand-back. Such a claim falls through to the ordinary
 * checks: an unassigned row is claimed, and openClaimAttempt closes the leftover
 * before opening the successor generation, exactly as the ranked pool already
 * does; a row a live worker holds is refused as assigned. Only this explicit
 * path needs a guard at all: a held row stays assigned to a seat the startup
 * purge spared, so isTaskClaimable keeps it out of the ranked pool.
 *
 * THROWN, like the finalizing refusal, so McpAdapter surfaces { tool, codeName }
 * on the wire for both. The caller runs it before any assignment write, so a
 * refused claim can never have changed an owner.
 */
function assertNotHeldByReconciliation(state: StateManager, task: Task, workerId: string | undefined): void {
  const holding = listAttempts(state, task.id).find((a) => a.phase === 'reconciling');
  if (!holding || holding.workerId === workerId) return;
  if (task.assignedWorkerId !== holding.workerId) return;
  throw attemptReconcilingRefusal({
    attemptId: holding.id,
    generation: holding.generation,
    taskId: holding.taskId,
    workerId: holding.workerId,
  });
}

/**
 * The refusal an explicit-taskId claim gets when the dependsOn gate withholds
 * the task. A prerequisite that has not reached DONE keeps the refusal this gate
 * has always given, word for word; it comes first and lists only such ids. Only
 * when every unmet prerequisite is DONE does the refusal name the first one and
 * the delivery evidence it lacks (DEPENDENCY_EVIDENCE_MISSING). Evidence that
 * cannot be judged at all, an unrecognised deliveryPolicy, throws out of
 * dependencyShortfall as that INVALID_INPUT, ahead of both. The caller throws
 * the result before any write, like every other claim refusal. For a
 * verified-local consumer both refusals keep their code but state that rule
 * instead: retained verified delivery, and a missing prerequisite never satisfies.
 */
function dependsOnClaimRefusal(state: StateManager, task: Task): MoeError {
  const unmet = unmetDependsOn(state, task).map((id) => ({ id, ...dependencyShortfall(state, id, task) }));
  const onEvidence = unmet.find((dep) => state.getTask(dep.id)?.status === 'DONE' && dep.missingEvidence.length > 0);
  const onStatus = unmet.filter((dep) => state.getTask(dep.id)?.status !== 'DONE' || dep.missingEvidence.length === 0)
    .map((dep) => dep.missingEvidence.length > 0 ? describeUnmetDependency(state, dep.id, task) : dep.id);
  // Wording only; a profile that cannot be resolved counts as strict, as the predicate fails closed.
  const strict = (() => { try { return isVerifiedLocal(state, task); } catch { return true; } })();
  if (onStatus.length > 0 || !onEvidence) {
    const rule = strict
      ? "a verified-local task's dependsOn gates WORKING claims until each prerequisite has retained verified delivery, " +
        'not merely DONE/ARCHIVED, and a missing prerequisite never satisfies it'
      : 'dependsOn gates WORKING claims until they are DONE/ARCHIVED';
    return notAllowed(
      'claim',
      `Task ${task.id} has unmet dependencies: ${onStatus.join(', ')} (${rule}). ` +
      `An architect/governor can edit them with moe.set_task_dependencies.`
    );
  }
  return dependencyEvidenceRefusal({
    taskId: task.id,
    prerequisiteTaskId: onEvidence.id,
    missing: onEvidence.missingEvidence.map((token) => ({ token, reason: describeMissingEvidence(token) })),
    verifiedLocal: strict,
  });
}

/** A collision entry; `liveAssignee` is set only when a live seat holds the peer task. */
type CollisionEntry = FileCollision & { liveAssignee?: string };

/** One @mention token, as parseRawMentions reads it (util/mentionRouter.ts). */
const MENTION_TOKEN = /^\w[\w-]*$/;

/**
 * Mark each collision whose peer task is held by a live seat. Live is the claim
 * path's own claimability predicate: assigned, and the owner neither missing
 * nor DEAD. A quiet seat is still live; an unassigned row that is only waiting
 * on its dependencies is not. Dormant entries come back untouched, with no key.
 */
function markLivePeers(state: StateManager, collisions: FileCollision[]): CollisionEntry[] {
  return collisions.map((c) => {
    const peer = state.tasks.get(c.task);
    return peer?.assignedWorkerId && !state.isTaskAssignedToInactiveWorker(peer)
      ? { ...c, liveAssignee: peer.assignedWorkerId }
      : c;
  });
}

/**
 * The #workers heads-up. Files sit in code spans, which the mention parser
 * blanks, so an '@' inside a path never pages anyone; a backtick in a path would
 * end its span early, so it is swapped for a quote.
 */
function describeCollision(c: CollisionEntry): string {
  const files = c.files.slice(0, 3).map((f) => `\`${f.replace(/`/g, "'")}\``).join(', ');
  return `${c.task}: ${files}${c.files.length > 3 ? '…' : ''}`;
}

/**
 * Live peers are listed first and their assignees plus the claimer are
 * @mentioned, which is what wakes a seat's chat_wait. Dormant-only collisions
 * mention nobody. An id that is not one mention token is never written with
 * '@': spaces would let "@worker x" parse as the group token "worker". Nor is
 * an id that IS a group token (a seat named "qa"), which would page every seat.
 */
function collisionNotice(taskId: string, collisions: CollisionEntry[], claimerId: string | undefined): string {
  const live = collisions.filter((c) => c.liveAssignee);
  const dormant = collisions.filter((c) => !c.liveAssignee);
  const list = (entries: CollisionEntry[]): string => entries.map(describeCollision).join(' | ');
  if (live.length === 0) return `⚠️ file collision on ${taskId}: ${list(dormant)}`;
  const page = [...new Set([...live.map((c) => c.liveAssignee as string), ...(claimerId ? [claimerId] : [])])]
    .filter((id) => MENTION_TOKEN.test(id) && !isGroupToken(id))
    .map((id) => `@${id} `)
    .join('');
  const tail = dormant.length > 0 ? `; dormant: ${list(dormant)}` : '';
  return `${page}⚠️ file collision on ${taskId}. Live: ${list(live)}${tail}. Coordinate before either of you lands.`;
}

/**
 * True when the #workers heads-up has nothing to ask of anyone: the claimer's
 * attempt and every LIVE colliding peer's open attempt run in a worktree.
 * Each such task edits its own .worktrees/<taskId>, completions land one at a
 * time (merge-tree + CAS), and a true conflict parks the bytes on a rescue ref
 * and routes the row back, so "coordinate before either of you lands" asks for
 * something no seat can do, and the page only costs each seat a turn.
 *
 * The notice is skipped, not posted without @mentions: a mention-less system
 * line in a role channel routes to every busy seat (chatSystemFeed.test.ts
 * 'keeps routing the file collision banner to busy seats'), so a quiet post
 * would page MORE seats. Dormant-only collisions are skipped too: "every live
 * peer" is vacuously true, and they route to every busy seat the same way.
 *
 * A live peer with no open attempt, or one without workspaceMode (a legacy
 * record), counts as shared and keeps today's paging, as does every claimer
 * that is not in a worktree (worktreeMode off, no workerId). A REVIEW/PLANNING
 * claim is skipped by controlSeatClaim instead, since its shared attempt says
 * nothing about the mode. The mode is pinned per attempt and the setting only
 * picks a fresh attempt's mode, so this reads attempts, never the live setting.
 */
function worktreeOnlyCollision(
  state: StateManager,
  claimed: ExecutionAttempt | null,
  collisions: CollisionEntry[]
): boolean {
  if (claimed?.workspaceMode !== 'worktree') return false;
  return collisions.every((c) => !c.liveAssignee || currentAttempt(state, c.task)?.workspaceMode === 'worktree');
}

/**
 * True for a REVIEW or PLANNING claim while worktree mode is on. Such a claim
 * always opens a shared attempt (openClaimAttempt), so the attempt cannot say
 * which mode the project runs, and this reads the live setting. In worktree mode
 * those seats work in the control checkout on moe/control, which lands nothing,
 * so "coordinate before either of you lands" asks them for nothing, and the
 * mention-less lines that result route to every busy seat. An invalid setting
 * keeps today's heads-up: a page is never suppressed on an unreadable mode.
 */
function controlSeatClaim(state: StateManager, task: Task): boolean {
  if (task.status !== 'REVIEW' && task.status !== 'PLANNING') return false;
  try {
    return resolveWorktreeMode(state.project?.settings) === 'on';
  } catch (error) {
    logger.warn({ error, taskId: task.id }, 'claim_next_task: unreadable worktreeMode; keeping the #workers heads-up');
    return false;
  }
}

export function claimNextTaskTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.claim_next_task',
    // Mutex opt-out (tools/index.ts ToolDefinition.blocking): once the claim's
    // own state.runExclusive below releases, the stale-handoff recompute spawns
    // `git status` (util/diskState.ts, killed at 3 s); a dispatch-level wrap
    // would hold the fleet-wide mutex across it. Every read and write of the
    // claim stays inside that runExclusive.
    blocking: true,
    description: 'Claim a task: by id (taskId) or the next prioritized task matching statuses. Assigns workerId if provided. Agents claim only PLANNING (architect), WORKING (worker), or REVIEW (qa) — other columns are human-gated. WORKING claims are withheld until every dependsOn task is DONE/ARCHIVED (a verified-local task needs each one\'s retained verified delivery instead, and a missing id never satisfies it). When nothing is claimable it returns hasNext:false with a nextAction (moe.wait_for_task; moe.enter_governance for governors); a worker that already holds a task gets hasNext:false with alreadyAssigned naming it instead of a new claim. With acceptsAccountSwitch (set only by the moe-account-switch mod), a seat holding no task whose Claude account must switch gets hasNext:false with accountSwitch instead of a claim and must end its turn.',
    inputSchema: {
      type: 'object',
      properties: {
        statuses: {
          type: 'array',
          items: { type: 'string', enum: [...AGENT_CLAIMABLE_STATUSES] },
          description: 'Columns to claim from. Only PLANNING/WORKING/REVIEW are agent-claimable.'
        },
        epicId: { type: 'string' },
        workerId: { type: 'string' },
        workerType: WORKER_TYPE_SCHEMA,
        requiresCodexAccount: { type: 'boolean', description: 'Set by a Codex launcher to wait before claiming if its configured accounts are unavailable.' },
        requiresClaudeAccount: { type: 'boolean', description: 'Set by a launcher using Claude subscription rotation. A new claim returns accountWait while every signed-in account is spent.' },
        processStartedAt: {
          type: 'string',
          description: 'Optional; send together with host or not at all. The runner process start time as the runner itself records it (e.g. `<pid>@<start token>`): supplied by the runner, never derived by the daemon. Recorded on the attempt this claim opens and compared by moe.reattach_attempt as an exact string. Non-blank, no control characters, at most 200 chars.'
        },
        host: {
          type: 'string',
          description: 'Optional; send together with processStartedAt or not at all. The host the runner process runs on: supplied by the runner, never derived by the daemon. Recorded on the attempt this claim opens and compared by moe.reattach_attempt as an exact string. Non-blank, no control characters, at most 255 chars.'
        },
        executionRoute: {
          type: 'string',
          enum: ['vm'],
          description: 'Set only by a wrapper that runs the claimed WORKING/REVIEW session in a Moe VM (CQ-M07m/n). A verified-local WORKING or REVIEW task is refused (explicit taskId) or skipped (ranked pool) without it. It can only refuse: it never grants readiness or skips another check.'
        },
        replaceExisting: { type: 'boolean', description: 'Replace existing worker assignment if another worker is active' },
        taskId: { type: 'string', description: 'Claim this specific task (must be in one of the requested statuses). Skips priority/order ranking.' },
        preferAdjacentInEpic: {
          type: 'boolean',
          description: 'When true (default), among claimable tasks of EQUAL priority prefer those in the worker\'s current/last epic. A higher-priority task in another epic always wins. Lets a worker waiting on wait_for_task pick up the next claimable task in the same epic.'
        },
        acceptsAccountSwitch: ACCEPTS_ACCOUNT_SWITCH
      },
      required: ['statuses'],
      additionalProperties: false
    },
    handler: async (args, state) => {
      // Disk-state comparison inputs, stashed from inside the exclusive block
      // and consumed after it releases — recomputing the signature spawns a git
      // subprocess, which must never run under the global state mutex.
      let storedDiskState: string | undefined;
      let baseHandoffHint: string | undefined;

      // Use StateManager's mutex to prevent race conditions with plugin assignments
      const result = await state.runExclusive(async () => {
        const params = (args || {}) as {
          statuses?: string[];
          epicId?: string;
          workerId?: string;
          replaceExisting?: boolean;
          taskId?: string;
          preferAdjacentInEpic?: boolean;
          processStartedAt?: unknown;
          host?: unknown;
          workerType?: unknown;
          requiresClaudeAccount?: boolean;
          requiresCodexAccount?: boolean;
          executionRoute?: unknown;
          acceptsAccountSwitch?: unknown;
        };
        const statuses = params.statuses || [];
        if (statuses.length === 0) {
          throw missingRequired('statuses');
        }
        // Refused here, before any other check or write, so a claim with a
        // malformed identity assigns nobody (see readProcessIdentity).
        const identity = readProcessIdentity(params.processStartedAt, params.host);
        // Same rule for the VM-route marker: INVALID_INPUT before any write. It is
        // read only by executionAdmissionRefusal and can only add a refusal.
        const executionRoute = parseExecutionRoute(params.executionRoute);
        // The no-match wait hints echo the marker so a hint-following VM seat waits marked.
        const routeArg = executionRoute ? { executionRoute } : {};

        if (!state.project) {
          throw invalidState('StateManager', 'unloaded', 'loaded');
        }

        // Governors never claim tasks — they oversee. Route them straight to
        // enter_governance. The role resolves through util/workerRole (team
        // role first, then the seat's id prefix): reading `team.role` directly,
        // as this once did, saw nothing on the role-LESS project team the
        // launcher registers every seat into, so a governor seat FELL THROUGH
        // and claimed a task — work the project's rules say governors never do.
        //
        // The onboarding escape stays keyed on the WORKER RECORD, not on the
        // role: a fresh first-time caller with no record must still reach the
        // normal claim path, because enter_governance throws NOT_FOUND for an
        // unregistered id and routing it there hands it a next action that
        // immediately refuses. That is also exactly the old condition —
        // getTeamForWorker reads `state.workers.get(id)` first and returns null
        // without a record — so this guard preserves it rather than adding one.
        if (params.workerId && state.getWorker(params.workerId)) {
          if (resolveWorkerRole(state, params.workerId) === 'governor') {
            await refreshWorkerType(state, params.workerId, params.workerType);
            return {
              hasNext: false,
              nextAction: {
                tool: 'moe.enter_governance',
                args: { workerId: params.workerId },
                reason: 'Governors do not claim tasks. Enter governance to watch chat, drift, and rejections.'
              }
            };
          }
        }

        // Reject non-agent-claimable columns up front (after the governor
        // redirect so a confused governor still gets the gentler nudge). This
        // covers BOTH the ranked pool and the explicit-taskId path: without it,
        // claiming a BACKLOG task "succeeds" (assignment set, status untouched)
        // and permanently wedges the worker — no tool acts on BACKLOG, and
        // one-task-per-worker blocks every other claim until a release.
        assertAgentClaimableStatuses(statuses);

        // Record the seat's reported CLI type before any answer below (resume,
        // alreadyAssigned, no work, a later refusal). Only after the input checks
        // above, and never creating a record: auto-registration stays on a
        // successful claim.
        await refreshWorkerType(state, params.workerId, params.workerType);
        await endReloadHold(state, params.workerId);

        // One task per worker: a worker already holding an active task
        // (PLANNING/WORKING/REVIEW/BLOCKED — see workerStore's active set) must
        // finish, release or unblock it before claiming another. Re-claiming
        // the SAME task is the resume path (fresh CLI respawn mid-task) and
        // stays allowed — both by explicit taskId and by steering the ranked
        // claim back to the held task.
        if (params.workerId) {
          // Same predicate wait_for_task uses, from the same held-task source:
          // if these two ever disagree, a worker is woken for work it will be
          // refused (see util/claimEligibility.ts).
          const hold = blockingHold(state, params.workerId, params.taskId);
          if (hold) {
            // The resume relaunch reads `launch` too, so a respawned CLI keeps the tier.
            const heldLaunch = resolveLaunch(hold, state.project?.settings, resolveWorkerRole(state, params.workerId));
            return { ...heldTaskRefusal(hold, params.workerId), ...(heldLaunch ? { launch: heldLaunch } : {}) };
          }

          // The seat is not free while an attempt of THIS worker is still
          // finalizing. complete_task hands its task to QA and leaves the
          // attempt open on purpose, because the wrapper only lands the bytes
          // after the CLI exits — so claiming now would start task B while
          // task A's artifact boundary is still open.
          //
          // Fires HERE, beside the one-task-per-worker check and before any
          // ranking, eligibility scan or assignment write, so a refused claim
          // can never have changed an owner. THROWN: the held-out acceptance
          // case for this boundary requires a MoeError, and the retryable rail
          // now travels in context.retryable rather than in the response shape.
          // Scoped to this worker by construction. Another worker's finalizing
          // attempt does not hold THIS worker's seat; it holds ITS task, and the
          // task-scoped third-party hold in the claim path below keeps every
          // other seat off that row (explicit-taskId refusal, ranked-pool skip —
          // util/claimEligibility.ts), as qa_approve's hold keeps approval off it.
          const finalizing = ownFinalizingAttempt(state, params.workerId);
          if (finalizing) {
            throw attemptFinalizingRefusal({
              attemptId: finalizing.id,
              generation: finalizing.generation,
              taskId: finalizing.taskId,
              workerId: finalizing.workerId,
            });
          }

          // A seat between tasks whose Claude account must switch (the
          // moe-account-switch mod sets the flag on a session that ends
          // itself) claims nothing: a new task would run on the spent account.
          // After every answer above, so a held task's resume or refusal wins
          // (idleSwitchFor is null while the seat holds one), and before any
          // ranking or write. No nextAction: a claim or wait hint would put the
          // next task on that account; the relaunched session claims it.
          const change = params.acceptsAccountSwitch === true ? idleSwitchFor(state, params.workerId) : null;
          if (change) {
            logger.info({ workerId: params.workerId, to: change.to }, 'Claim skipped: Claude account switch due');
            return {
              hasNext: false,
              accountSwitch: accountSwitchReply(
                change,
                `Claim nothing more and end your turn now: Moe restarts this seat on ${change.toLabel}, and the new session claims the next task.`
              ),
            };
          }
        }

        let tasks: Task[];
        if (params.taskId) {
          const requested = state.getTask(params.taskId);
          if (!requested) {
            throw notFound('Task', params.taskId);
          }
          // A row a daemon restart is holding for its still-assigned owner is
          // refused to third parties before any other check or write. A
          // reconciling attempt on a row its holder no longer owns holds
          // nothing (see assertNotHeldByReconciliation).
          assertNotHeldByReconciliation(state, requested, params.workerId);
          if (!statuses.includes(requested.status)) {
            throw invalidState('Task', requested.status, statuses.join('|'));
          }
          if (params.epicId && requested.epicId !== params.epicId) {
            throw notAllowed(
              'claim',
              `Task ${requested.id} belongs to epic ${requested.epicId}, not ${params.epicId}`
            );
          }
          // A REVIEW task parked for a human is off-limits to agents even by
          // explicit taskId — mirrors the ranked-pool exclusion above.
          if (requested.status === 'REVIEW' && requested.needsHumanReview === true) {
            throw notAllowed(
              'claim',
              `Task ${requested.id} is parked for human review (reopen/critique budget exhausted). A human must reopen or approve it before it re-enters the QA queue.`
            );
          }
          // A row whose attempt is still finalizing under ANOTHER worker is that
          // worker's unacknowledged landing, not a free row. Refused here, before
          // the dependsOn gate, the eviction branches and the assignment write —
          // openClaimAttempt would otherwise close the attempt out from under its
          // runner. Retryable: the hold ends at moe.finalize_attempt or at its
          // runner's moe.deregister_worker (util/claimEligibility.ts).
          const landing = foreignFinalizingAttempt(finalizingAttemptsByTask(state), requested.id, params.workerId);
          if (landing) {
            throw foreignFinalizingRefusal(landing);
          }
          // Execution-profile admission (CQ-M01e): a row whose effective profile
          // is not ready is refused with the concrete reason before the
          // dependsOn gate, every eviction, the assignment write, any attempt
          // open or close and worker registration. Not inside a workerId block,
          // and no exemption for an own-seat resume: the predicate itself reads
          // the caller's own open attempt (util/claimEligibility.ts).
          const admission = executionAdmissionRefusal(state, requested, params.workerId, executionRoute);
          if (admission) throw admission;
          // Re-claiming a task you already own is a resume, not a takeover.
          const ownedBySelf = Boolean(params.workerId) && requested.assignedWorkerId === params.workerId;
          // dependsOn gates WORKING-status claims: an explicit-taskId claim of
          // a WORKING task with unmet prerequisites is refused so the gate
          // cannot be trivially bypassed by naming the row. Resuming your own
          // held task stays allowed (deps may have been declared mid-flight;
          // stranding the incumbent would be worse than letting it finish).
          // A DONE prerequisite still lacking the delivery evidence its policy
          // requires is unmet too, and the refusal names what it lacks. Thrown
          // here, before any assignment write, so a refused claim writes nothing.
          if (!ownedBySelf && isClaimGatedByDependsOn(state, requested)) {
            throw dependsOnClaimRefusal(state, requested);
          }
          if (!state.isTaskClaimable(requested) && !ownedBySelf && !params.replaceExisting) {
            throw notAllowed(
              'claim',
              `Task ${requested.id} is already assigned to ${requested.assignedWorkerId}. Pass replaceExisting:true to take over.`
            );
          }
          tasks = [requested];
        } else {
          // Compute the worker's preferred epic for adjacency: explicit
          // params.epicId wins, then their currently-recorded epic on the
          // worker entity (set when they last claimed a task in the same
          // wait loop). Default preferAdjacentInEpic to true.
          const preferAdjacent = params.preferAdjacentInEpic !== false;
          let adjacentEpicId: string | undefined = params.epicId;
          if (!adjacentEpicId && preferAdjacent && params.workerId) {
            const w = state.getWorker(params.workerId);
            adjacentEpicId = w?.epicId || undefined;
          }
          const finalizingByTask = finalizingAttemptsByTask(state);
          tasks = Array.from(state.tasks.values())
            .filter((t) => statuses.includes(t.status))
            .filter((t) => (params.epicId ? t.epicId === params.epicId : true))
            .filter((t) => state.isTaskClaimable(t))
            // A REVIEW task parked for a human (qa_reject hard cap / critique
            // block cap) is excluded from the QA queue until a human clears it.
            .filter((t) => !(t.status === 'REVIEW' && t.needsHumanReview === true))
            // dependsOn gate (WORKING candidates only) — MUST mirror
            // wait_for_task's matcher (util/claimEligibility.ts) or the
            // wake→claim→refuse spin returns. The same predicate withholds a
            // task whose DONE prerequisite lacks delivery evidence: the ranked
            // pool skips it silently, and only an explicit-taskId claim is
            // refused with the detail (dependsOnClaimRefusal).
            .filter((t) => !isClaimGatedByDependsOn(state, t))
            // Finalizing hold — the SAME predicate as wait_for_task's matcher. A
            // row another worker's landing still holds is SKIPPED, never refused:
            // the wrappers claim only through this pool, and a thrown refusal
            // here reads to the sh wrapper as a dead daemon ("claim_next_task
            // stopped answering").
            .filter((t) => !foreignFinalizingAttempt(finalizingByTask, t.id, params.workerId))
            // Execution-profile admission — the SAME predicate as wait_for_task's
            // matcher, and SKIPPED, never refused, for the finalizing hold's
            // reason: a thrown refusal here reads to the sh wrapper as a dead
            // daemon. Only an explicit-taskId claim names why.
            .filter((t) => !executionAdmissionRefusal(state, t, params.workerId, executionRoute))
            // Approved-plan reuse (CQ-C07): a PLANNING row whose current approved
            // plan awaits its source assessment is withheld from planners, and
            // evaluating it starts that assessment outside the lock
            // (context/planReuseJob.ts). Mirrored in wait_for_task's matcher. An
            // explicit taskId claim still gets the row.
            .filter((t) => !awaitingPlanReuse(state, t))
            .sort((a, b) => {
              // Priority first, the same order wait_for_task ranks by: a
              // higher-priority task outranks a lower one in any epic. Ranking
              // the epic first let a seat anchored in an epic full of LOW rows
              // starve a CRITICAL row elsewhere, and claimed a different task
              // than the one wait_for_task had just woken it for.
              const pa = PRIORITY_WEIGHT[a.priority] ?? PRIORITY_WEIGHT.MEDIUM;
              const pb = PRIORITY_WEIGHT[b.priority] ?? PRIORITY_WEIGHT.MEDIUM;
              if (pa !== pb) return pa - pb;
              // Within one priority, when preferAdjacentInEpic is on and a hint
              // epic is set, rank in-epic candidates ahead of out-of-epic. This
              // lets a worker idling on wait_for_task pick up an adjacent task
              // whose dependencies just cleared, rather than dropping back to
              // the global pool.
              if (preferAdjacent && adjacentEpicId) {
                const aIn = a.epicId === adjacentEpicId ? 0 : 1;
                const bIn = b.epicId === adjacentEpicId ? 0 : 1;
                if (aIn !== bIn) return aIn - bIn;
              }
              return a.order - b.order;
            });
        }

      if (tasks.length === 0) {
        // No tasks available — block on wait_for_task regardless of role. Architects
        // on an empty PLANNING queue idle here too; governance is owned by the
        // separate governor role (which is short-circuited above before this point).
        return {
          hasNext: false,
          nextAction: {
            tool: 'moe.wait_for_task',
            args: { statuses, workerId: params.workerId, epicId: params.epicId, ...routeArg },
            reason: 'No claimable task right now; block until one appears.'
          }
        };
      }

      // Try each candidate task in priority order; fall through on concurrency conflicts
      let task = tasks[0];
      let claimed = false;
      // The attempt this claim opened or adopted; stays null when no worker is named.
      let claimedAttempt: ExecutionAttempt | null = null;
      // Set when a candidate is skipped ONLY because the claimer has no team.
      // Without it the drained loop falls through to the concurrent-claim tail
      // and reports a race on a board where nothing raced.
      let skippedForNoTeam = false;
      for (const candidate of tasks) {
        task = candidate;

        // Enforce single worker per epic+status constraint — but allow different
        // roles (teams) to work in parallel.
        if (params.workerId) {
          const incumbent = candidate.assignedWorkerId;
          const inactive = state.isTaskAssignedToInactiveWorker(candidate);
          const kind = params.workerType ?? state.getWorker(params.workerId)?.type ?? 'CLAUDE';
          const waitForAccount = incumbent !== params.workerId && (
            (params.requiresClaudeAccount === true && kind === 'CLAUDE' && accountPoolSpent(state, 'claude')) ||
            (params.requiresCodexAccount === true && params.executionRoute !== 'vm' && kind === 'CODEX' && accountPoolSpent(state, 'codex'))
          );

          // An explicit takeover of a live owner still needs permission and must respect its step lease.
          if (incumbent && incumbent !== params.workerId && !inactive) {
            if (!params.replaceExisting) continue;
            assertNoLiveLease(candidate, false, params.workerId);
          }
          // Clear an inactive owner's orphan, or an admitted takeover's incumbent. A waiting
          // launcher changes neither the previous owner's seat nor its attempt.
          if (!waitForAccount && incumbent && (inactive || incumbent !== params.workerId)) {
            await state.updateTask(candidate.id, { assignedWorkerId: null }, 'WORKER_REPLACED');
            await closeOpenAttempts(state, candidate.id);
            if (!inactive) await state.touchWorker(incumbent, { status: 'IDLE', currentTaskId: null });
          }

          // Single-worker-per-epic-status: a DIFFERENT task in the same
          // epic+status already held by a live OTHER worker blocks a SOLO claim
          // (teams parallelize). This only BLOCKS — it never evicts the bystander
          // from its own task (replaceExisting overrides the block but still does
          // not touch other workers' tasks).
          const otherActiveOnSameStatus = Array.from(state.tasks.values()).find((t) =>
            t.id !== candidate.id &&
            t.epicId === candidate.epicId &&
            t.status === candidate.status &&
            t.assignedWorkerId &&
            t.assignedWorkerId !== params.workerId &&
            !state.isTaskAssignedToInactiveWorker(t)
          );
          if (otherActiveOnSameStatus && !params.replaceExisting) {
            // Effective, not live, membership: a worker whose record was evicted
            // still belongs to its team via the tombstone, and is rejoined for
            // real once its record is rebuilt below.
            const claimingWorkerTeam = resolveEffectiveTeam(state, params.workerId);
            if (!claimingWorkerTeam) {
              // Solo worker -> epic+status already taken, try next candidate
              skippedForNoTeam = true;
              continue;
            }
          }

          if (waitForAccount) return { hasNext: false, accountWait: true };

          // Read BEFORE the write: only a worker that already held this seat is
          // resuming. Both eviction branches above cleared the assignment, so
          // they never count — and after the write the cases look identical.
          const resumingOwnSeat = state.getTask(candidate.id)?.assignedWorkerId === params.workerId;
          try {
            task = await state.updateTask(candidate.id, { assignedWorkerId: params.workerId }, undefined, params.workerId);
          } catch (err: unknown) {
            // Optimistic concurrency failure — the row was claimed between our
            // eligibility snapshot and this write. Tell the caller it LOST, and
            // name the winner: silently moving on to another candidate hands
            // back a row the caller never asked for, and hides the contention
            // that a fleet-level timeline later has to reconstruct.
            if (err instanceof Error && err.message.startsWith('Task already assigned')) {
              const winner = state.getTask(candidate.id)?.assignedWorkerId;
              if (winner) throw claimLostRace(candidate.id, winner, params.workerId);
              continue; // Winner already gone — the row is free again, keep looking.
            }
            throw err; // Unexpected error — propagate
          }

          // Open the attempt AFTER the assignment write, never before it: that
          // write is an optimistic race, and an attempt opened by the loser would
          // sit in phase running and make the WINNER's open fail with
          // ATTEMPT_ALREADY_OPEN — the loser must leave nothing behind. A claim
          // that cannot record its attempt fails outright, because handing out
          // an execution the daemon has no record of is the silent state attempts
          // exist to remove; first it hands back the seat it just took (a resume
          // that opened nothing took nothing new, so there is nothing to hand
          // back). The step reset comes last, so a claim that failed before it
          // has erased no progress.
          let opened = false;
          try {
            ({ attempt: claimedAttempt, opened } =
              await openClaimAttempt(state, candidate.id, params.workerId, resumingOwnSeat, identity));
            if (opened) task = await resetCompletedSteps(state, task, claimedAttempt);
          } catch (err: unknown) {
            if (opened || !resumingOwnSeat) await handBackUnrecordedClaim(state, candidate.id, params.workerId);
            throw err;
          }

          // Auto-register or update worker entity
          const existingWorker = state.getWorker(params.workerId);
          if (!existingWorker) {
            await state.createWorker({
              id: params.workerId,
              type: normalizeWorkerType(params.workerType),
              projectId: state.project!.id,
              epicId: candidate.epicId,
              currentTaskId: candidate.id,
              status: 'READING_CONTEXT'
            });

            try {
              // Prefer the worker's resolved role — team role, then the seat's
              // id prefix — over inferring from the requested statuses (a
              // worker may legitimately claim across multiple status sets, and
              // on the launcher's role-less team the team read alone announced
              // every architect and qa seat as a "worker"). The status guess
              // stays as the last resort for an id that declares no role.
              const roleLabel = resolveWorkerRole(state, params.workerId)
                ?? (statuses.includes('PLANNING')
                  ? 'architect'
                  : statuses.includes('REVIEW') ? 'qa' : 'worker');
              await state.postToGeneral(`${params.workerId} is online (${roleLabel})`);
            } catch { /* never block claim */ }
          } else {
            await state.updateWorker(params.workerId, {
              currentTaskId: candidate.id,
              epicId: candidate.epicId,
              status: 'READING_CONTEXT'
            });
          }

          // The record now exists (rebuilt above if eviction had deleted it),
          // so durable membership can be restored. No-op when membership is
          // already present, so an ordinary claim emits no join event.
          await healTeamMembership(state, params.workerId);
        }

        // Successfully claimed this task
        claimed = true;
        break;
      }

      if (!claimed) {
        // Two very different dead ends share this tail. Only one of them is a
        // race; reporting the other as one costs real diagnosis time.
        if (skippedForNoTeam && params.workerId) {
          return noTeamMembershipRefusal(params.workerId);
        }
        return {
          hasNext: false,
          nextAction: {
            tool: 'moe.wait_for_task',
            args: { statuses, workerId: params.workerId, epicId: params.epicId, ...routeArg },
            reason: 'All candidate tasks were taken by concurrent workers; wait and retry.'
          }
        };
      }

      // Record firstClaimAt the first time a worker picks this task up, so
      // budget/aggregate metrics can compute wall-clock duration. Idempotent:
      // we never overwrite an existing timestamp. A peek (no workerId) claimed
      // nothing, so it stamps nothing: wall-clock starts at the real claim.
      if (params.workerId && !task.metrics?.firstClaimAt) {
        const nextMetrics = { ...(task.metrics ?? {}), firstClaimAt: new Date().toISOString() };
        try {
          task = await state.updateTask(task.id, { metrics: nextMetrics }, undefined, params.workerId);
        } catch { /* never block claim */ }
      }

      // Compute file-collision warnings against every OTHER WORKING task.
      // Advisory only — never blocks the claim: the computation is in-memory
      // and a failure of it, like of the post, is swallowed (the claim already
      // wrote its assignment and attempt). We post a heads-up to #workers if
      // there's any overlap, @mentioning the seats live on a colliding peer and
      // the claimer so they can coordinate before either lands. The exceptions
      // are worktree mode: worktreeOnlyCollision (the claimer and every live peer
      // each run in their own worktree) and controlSeatClaim (a REVIEW/PLANNING
      // seat lands nothing from the control checkout). Neither has anything to
      // coordinate, so nothing is posted and no seat is paged.
      // Append-only files (CHANGELOG.md by default) are filtered out so the
      // expected shared-file overlap doesn't drown the real ones. `??` — never
      // `||` — because an explicit `[]` deliberately disables suppression.
      const appendOnlyFiles = state.project?.settings?.appendOnlyFiles ?? DEFAULT_APPEND_ONLY_FILES;
      let fileCollision: CollisionEntry[] = [];
      try {
        fileCollision = markLivePeers(state, computeFileCollisions(task, state.tasks.values(), appendOnlyFiles));
      } catch (error) {
        logger.warn({ error, taskId: task.id }, 'claim_next_task: file-collision scan failed; claim continues');
      }
      // A peek still reports fileCollision in its answer, but pages nobody.
      if (params.workerId && fileCollision.length > 0) {
        try {
          if (worktreeOnlyCollision(state, claimedAttempt, fileCollision) || controlSeatClaim(state, task)) {
            logger.info(
              { taskId: task.id, peers: fileCollision.map((c) => c.task) },
              'claim_next_task: worktree-mode file collision; no #workers heads-up'
            );
          } else {
            await state.postToRoleChannel('workers', collisionNotice(task.id, fileCollision, params.workerId));
          }
        } catch { /* never block tool */ }
      }

      // Post system message to #general so the team sees who claimed it. The
      // title is agent text, echoed without parsing mentions out of it.
      if (params.workerId) {
        try {
          await state.postToGeneral(`${params.workerId} claimed task: ${task.title}`, { parseMentions: false });
        } catch { /* never block tool */ }
      }

      // Find #general and role channel IDs for the response
      let generalChannelId: string | null = null;
      let roleChannelId: string | null = null;
      const roleLabel = statuses.includes('PLANNING') ? 'architects'
        : statuses.includes('REVIEW') ? 'qa' : 'workers';
      for (const ch of state.channels.values()) {
        if (ch.type === 'general' || ch.name === 'general') {
          generalChannelId = ch.id;
        }
        if (ch.type === 'role' && ch.name === roleLabel) {
          roleChannelId = ch.id;
        }
      }

      // Build chat hint pointing to the role channel
      let chatHint: string | undefined;
      const hintChannel = roleChannelId || generalChannelId;
      if (hintChannel) {
        if (task.reopenCount > 0) {
          chatHint = `REOPENED TASK — check #${roleLabel} for context and coordinate with your team: moe.chat_read { channel: "${hintChannel}", workerId: "${params.workerId || 'your-id'}" }`;
        } else {
          chatHint = `Join #${roleLabel} to coordinate with your team: moe.chat_read { channel: "${hintChannel}", workerId: "${params.workerId || 'your-id'}" }`;
        }
      }

      // Surface a priorHandoffs hint — workers picking up a released task
      // should pull the handoff history before assuming nothing's been done.
      const hasHandoffs = Array.isArray(task.priorHandoffs) && task.priorHandoffs.length > 0;
      const handoffHint = hasHandoffs
        ? `Previous worker(s) left ${task.priorHandoffs!.length} handoff note(s). Call moe.get_handoff_history { taskId: "${task.id}" } before starting.`
        : undefined;
      // Stash the newest handoff's disk-state signature for the post-mutex
      // comparison. Gating on a STORED signature keeps the common claim (no
      // handoffs at all) free of subprocesses — idle wrappers poll this tool.
      const newestDiskState = hasHandoffs ? task.priorHandoffs![0]?.diskState : undefined;
      if (typeof newestDiskState === 'string' && newestDiskState.length > 0) {
        storedDiskState = newestDiskState;
        baseHandoffHint = handoffHint;
      }

      const launch = resolveLaunch(task, state.project?.settings, resolveWorkerRole(state, params.workerId ?? ''));
      const reuse = planReuseContext(task);
      return {
        hasNext: true,
        task: {
          id: task.id,
          epicId: task.epicId,
          title: task.title,
          status: task.status,
          priority: task.priority,
          assignedWorkerId: task.assignedWorkerId,
          reopenCount: task.reopenCount,
          reopenReason: task.reopenReason,
          rejectionDetails: task.rejectionDetails || null,
          roleChannelId,
          generalChannelId,
          priorHandoffCount: hasHandoffs ? task.priorHandoffs!.length : 0,
        },
        // Beside `task`, never inside it: `task` mirrors the persisted row and
        // the attempt is a record of its own. Callers present these two values
        // to fenced tools (assertAttemptCurrent); absent when no worker is named.
        ...(claimedAttempt
          ? {
              attemptId: claimedAttempt.id,
              generation: claimedAttempt.generation,
              workspace: resolveAttemptWorkspace(claimedAttempt, state.project?.settings),
            }
          : {}),
        // Model/effort the wrapper launches this task's CLI with (settings.routing).
        ...(launch ? { launch } : {}),
        ...(task.reopenCount > 0
          ? {
              reopenWarning: `WARNING: This task was rejected by QA (${task.reopenCount} time(s)). Read reopenReason and rejectionDetails carefully. Fix the identified issues before proceeding.`
            }
          : {}),
        ...(reuse ? { planReuse: reuse } : {}),
        ...(chatHint ? { chatHint } : {}),
        ...(handoffHint ? { handoffHint } : {}),
        ...(fileCollision.length > 0 ? { fileCollision } : {}),
        nextAction: hasHandoffs
          ? {
              tool: 'moe.get_handoff_history',
              args: { taskId: task.id },
              reason: 'This task was released with handoff notes; read them before claiming work.',
            }
          : {
              tool: 'moe.get_context',
              args: { taskId: task.id },
              reason: 'Always read the task context (rails, DoD, memory) before acting.',
              // get_context will recommend the role-appropriate skill once it sees task.status,
              // so we don't pre-recommend here unless the task is reopened — the reopen
              // signal is exactly the situation receiving-code-review covers.
              ...(task.reopenCount > 0
                ? { recommendedSkill: recommendSkillFor('worker', 'reopened') }
                : {})
            }
      };
      });

      // The mutex is released — safe to shell out to git. Only runs when the
      // newest handoff carried a signature. Silence is the default: an absent
      // stored value, a failed recompute (undefined), or a match all leave the
      // response byte-identical to what it was before this feature. A false
      // "stale" alarm would teach workers to ignore the flag.
      if (storedDiskState === undefined) return result;
      // Belt-and-braces: the claim has ALREADY mutated state by this point, so
      // a throw here would report failure on a task the worker now owns. The
      // helper contracts never to throw; this catch makes that non-negotiable.
      let currentDiskState: string | undefined;
      try {
        currentDiskState = await computeDiskStateSignature(state.projectPath);
      } catch {
        return result;
      }
      if (typeof currentDiskState !== 'string' || currentDiskState.length === 0) return result;
      if (currentDiskState === storedDiskState) return result;

      const staleNotice =
        'The working tree has CHANGED since the newest handoff note was written, so that note describes a tree that no longer exists — re-verify its claims (especially any refusal or "blocked by" reason, e.g. "this file does not compile") against the current tree before trusting them.';
      return {
        ...result,
        handoffHint: baseHandoffHint ? `${baseHandoffHint} ${staleNotice}` : staleNotice,
        staleHandoffDiskState: true,
      };
    }
  };
}
