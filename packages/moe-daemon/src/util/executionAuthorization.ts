import type { ExecutionAttempt, StepCompletionSource, Task } from '../types/schema.js';
import type { StateManager } from '../state/StateManager.js';
import { currentAttempt, getAttempt, readContextReceipt, readContextSessionId, readStepCompletions } from '../state/attemptStore.js';
import { decodeStoredPlanRevision } from '../state/taskStore.js';
import { readExecutionPolicySnapshot, resolveTaskExecutionProfile } from '../delivery/executionProfile.js';
import { assertAttemptCurrent, type AttemptIdentity } from './enforcement.js';
import { MoeError, MoeErrorCode, invalidInput } from './errors.js';

/** release_task's bound: an ATTEMPT_SUPERSEDED refusal echoes the presented id. */
const MAX_ATTEMPT_ID_LEN = 128;

/** What an executing caller presents. Untyped on purpose: it arrives from MCP args. */
export type ExecutionIdentity = { attemptId?: unknown; generation?: unknown; sessionId?: unknown };

/** What a strict authorization binds: the caller's running attempt and the approved revision. */
export type StrictExecution = { attempt: ExecutionAttempt; planRevision: number };

function conflict(message: string, context: Record<string, unknown>, codeName: string): MoeError {
  return new MoeError(MoeErrorCode.STATE_CONFLICT, message, context, codeName);
}

/**
 * Execution authorization (CQ-F07 step entry; CQ-F08 reuses it for step and task
 * completion). Read-only: every refusal precedes any write. Passing grants ENTRY
 * only, never readiness: claim and progression refuse verified-local only while
 * the daemon's held readiness is not ready. Returns null for legacy/observe, else
 * the strict binding.
 * Decision order:
 *  1. Every profile: a malformed identity is INVALID_INPUT (never coerced), and a
 *     presented attempt that is superseded, closed or future is ATTEMPT_SUPERSEDED.
 *  2. Strictness: the task's resolved profile, or the open attempt's recorded
 *     snapshot, is verified-local. Malformed fails closed. Legacy/observe return
 *     here with worker-ID-only freshness: the explicit compatibility path.
 *  3. Strict identity: workerId, attemptId, generation and sessionId are required.
 *  4. The open attempt is running and belongs to the caller.
 *  5. Approval identity, from the Task only: approvedPlanRevision === planRevision.
 *  6. Source validity, from the served-context receipt only: bound to this
 *     attempt, generation, worker, session and approved revision.
 * Steps 5 and 6 are separate on purpose: a receipt or packet never grants approval,
 * and a current approval never stands in for a missing or stale receipt. Hold state.mutex.
 */
export function assertExecutionAuthorized(
  state: StateManager, task: Task, workerId: string | undefined, identity: ExecutionIdentity, toolName: string
): StrictExecution | null {
  const { attemptId, generation } = identity;
  if (typeof attemptId === 'string' && attemptId.length > MAX_ATTEMPT_ID_LEN) {
    throw invalidInput('attemptId', `must be at most ${MAX_ATTEMPT_ID_LEN} characters`);
  }
  const sessionId = readContextSessionId(identity.sessionId);
  assertAttemptCurrent(state, task, { attemptId, generation } as AttemptIdentity, toolName);

  const open = currentAttempt(state, task.id);
  const strict = resolveTaskExecutionProfile(state.project?.settings, task.executionPolicySnapshot) === 'verified-local'
    || readExecutionPolicySnapshot(open?.executionPolicySnapshot)?.profile === 'verified-local';
  if (!strict) return null;

  const missing = Object.entries({ workerId: workerId || undefined, attemptId, generation, sessionId })
    .filter(([, value]) => value === undefined).map(([key]) => key);
  if (missing.length > 0) {
    throw new MoeError(MoeErrorCode.MISSING_REQUIRED,
      `${toolName} on verified-local task ${task.id} requires ${missing.join(', ')}: attemptId and generation come from ` +
        'moe.claim_next_task, sessionId from the session that read moe.get_context.',
      { taskId: task.id, missing }, 'STEP_ENTRY_IDENTITY_REQUIRED');
  }
  if (!open || open.phase !== 'running' || open.workerId !== workerId) {
    throw conflict(
      `${toolName} on task ${task.id} needs ${workerId}'s running attempt (found ${open ? `${open.id} ${open.phase}` : 'none'}); ` +
        'reattach or re-claim with moe.claim_next_task, then read moe.get_context.',
      { taskId: task.id, attemptId: open?.id ?? null, phase: open?.phase ?? null }, 'ATTEMPT_NOT_RUNNING');
  }

  const planRevision = decodeStoredPlanRevision(task);
  const approved = task.approvedPlanRevision;
  if (approved !== planRevision) {
    throw conflict(
      `${toolName} on task ${task.id}: plan revision ${planRevision} is not approved (approved: ${approved ?? 'none'}); ` +
        'the changed plan needs re-approval before execution.',
      { taskId: task.id, planRevision, approvedPlanRevision: Number.isSafeInteger(approved) ? approved : null },
      'PLAN_REVISION_NOT_APPROVED');
  }

  const receipt = readContextReceipt(open.contextReceipt);
  const expected = {
    taskId: task.id, attemptId: open.id, generation: open.generation, workerId, sessionId,
    planRevision, approvedPlanRevision: planRevision,
  };
  const stale = receipt
    ? Object.entries(expected).filter(([key, value]) => receipt[key as keyof typeof expected] !== value).map(([key]) => key)
    : ['receipt'];
  if (stale.length > 0) {
    throw conflict(
      `${toolName} on task ${task.id}: this session's served-context receipt is stale (${stale.join(', ')}); ` +
        `call moe.get_context { taskId: "${task.id}", sessionId } from this session, then retry.`,
      { taskId: task.id, attemptId: open.id, stale }, 'CONTEXT_RECEIPT_STALE');
  }
  return { attempt: open, planRevision };
}

const SOURCE_KEYS = ['stepId', 'attemptId', 'generation', 'entryIndex', 'landingCount'] as const;

/** Missing, ambiguous or malformed links cannot prove a successful task write. */
function completionSource(task: Task, stepId: string): StepCompletionSource | undefined {
  if (typeof stepId !== 'string' || !Array.isArray(task.stepCompletionSources)) return;
  const matches = task.stepCompletionSources.filter(link => link?.stepId === stepId);
  if (matches.length !== 1) return;
  const [link] = matches;
  const keys = Object.keys(link);
  if (keys.length !== SOURCE_KEYS.length || !SOURCE_KEYS.every(key => keys.includes(key))
    || typeof link.attemptId !== 'string' || !link.attemptId.trim()
    || !Number.isSafeInteger(link.generation) || link.generation < 1
    || !Number.isSafeInteger(link.entryIndex) || link.entryIndex < 0
    || !Number.isSafeInteger(link.landingCount) || link.landingCount < 0) return;
  return link;
}

/** A retry marker can outlive the work it refers to. A later failure must
 * advance the count, even if a reset and redo happen in the same clock tick. */
function predatesFailure(link: StepCompletionSource, completedAt: string | undefined, retry: Task['landingRetry']): boolean {
  return !!retry && Number.isSafeInteger(retry.count) && retry.count > link.landingCount
    && typeof completedAt === 'string' && typeof retry.at === 'string' && Date.parse(completedAt) <= Date.parse(retry.at);
}

/** CQ-F08: separate from approval and receipt freshness. Decode the current
 * attempt even without links, and only the named earlier attempts on a retry.
 * An append alone never proves the following task write succeeded. */
export function assertCompletionEvidenceEligible(
  state: StateManager, task: Task, strict: StrictExecution, toolName: string
): void {
  const { attempt, planRevision } = strict;
  const decode = (a: ExecutionAttempt) => ({ generation: a.generation, entries: readStepCompletions(a.stepCompletions) });
  const evidence = new Map([[attempt.id, decode(attempt)]]);
  const missing = (task.implementationPlan ?? []).filter(step => {
    const link = completionSource(task, step.stepId);
    if (!link) return true;
    if (link.attemptId !== attempt.id && (link.generation >= attempt.generation
      || !predatesFailure(link, step.completedAt, task.landingRetry))) return true;

    let record = evidence.get(link.attemptId);
    if (!record) {
      const prior = getAttempt(state, link.attemptId);
      if (!prior || prior.taskId !== task.id || prior.id !== link.attemptId || prior.generation !== link.generation) return true;
      record = decode(prior);
      evidence.set(prior.id, record);
    }
    const entry = record.entries[link.entryIndex];
    return record.generation !== link.generation || entry?.stepId !== step.stepId || entry.planRevision !== planRevision;
  });
  if (missing.length > 0) {
    const steps = missing.map((s) => s.stepId);
    throw conflict(
      `${toolName} on task ${task.id}: no step evidence for ${steps.join(', ')} on attempt ${attempt.id} at plan revision ` +
        `${planRevision}; only evidence linked by a successful strict step completion counts. ` +
        'Re-execute those steps through moe.request_replan, or on a VM seat call moe.report_blocked.',
      { taskId: task.id, attemptId: attempt.id, generation: attempt.generation, planRevision, steps },
      'EXECUTION_EVIDENCE_INELIGIBLE');
  }
}
