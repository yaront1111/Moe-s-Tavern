import { isDeepStrictEqual } from 'node:util';
import { docsLiteralReplace, prepareDocsPatch } from '../context/recipes/docsLiteralReplace.js';
import { readRecipeInstance } from '../context/recipes/recipe.js';
import { assertExecutionProfileReady } from '../delivery/executionProfile.js';
import { approvedCheckEnvironments, captureExecutionPolicySnapshot, owedChecks, trustedPassedOn } from '../delivery/policy.js';
import { measureRequiredCheckSnapshot, protectedPaths, readRequiredCheckSnapshot } from '../delivery/requiredChecks.js';
import type { StateManager } from '../state/StateManager.js';
import { currentAttempt, readContextReceipt } from '../state/attemptStore.js';
import { listCandidatesForTask, recordCandidate } from '../state/candidateStore.js';
import { decodeStoredPlanRevision } from '../state/taskStore.js';
import { resolveAttemptWorkspace } from '../state/validators.js';
import type { Candidate } from '../types/schema.js';
import { assertWorkerHoldsTask } from '../util/enforcement.js';
import { notAllowed } from '../util/errors.js';
import { assertExecutionAuthorized } from '../util/executionAuthorization.js';
import { validateEntityId } from '../util/sanitize.js';
import { workerHasRole } from '../util/workerRole.js';
import { formatFile, importReplace } from './formatImportPatch.js';
import { createPatchExecutor } from './host.js';
import { fields, projectPath } from './manifest.js';
import { readToolboxTrust, type ToolApproval } from './trust.js';

const action = 'applyApprovedPatch';
const keys = ['taskId', 'workerId', 'attemptId', 'generation', 'sessionId', 'planRevision'] as const;
type Producer = Pick<ToolApproval, 'tool' | 'identity'>;
type Prepared = Awaited<ReturnType<typeof prepareDocsPatch>> & { producer?: Producer };
const preparations = new Map<string, (...args: Parameters<typeof formatFile.prepare>) => Promise<Prepared>>([
  [docsLiteralReplace.name, prepareDocsPatch], [formatFile.name, formatFile.prepare], [importReplace.name, importReplace.prepare],
]);

function requirePatch(ok: unknown, reason: string): asserts ok {
  if (!ok) throw notAllowed(action, reason);
}

/** Even legacy callers need a current served context AND an independently approved plan. Hold the mutex. */
function authorize(state: StateManager, request: Record<string, unknown>) {
  const taskId = validateEntityId(request.taskId), workerId = validateEntityId(request.workerId);
  const { project } = state, task = state.getTask(taskId), worker = state.getWorker(workerId);
  requirePatch(project && task?.id === taskId && task.status === 'WORKING' && worker?.id === workerId
    && worker.currentTaskId === taskId && ['CODING', 'READING_CONTEXT'].includes(worker.status)
    && workerHasRole(state, workerId, 'worker'), 'requires a working seat');
  assertWorkerHoldsTask(task, workerId, action);
  const strict = assertExecutionAuthorized(state, task, workerId, request, action);
  const planRevision = decodeStoredPlanRevision(task);
  const policy = captureExecutionPolicySnapshot(project.settings, planRevision);
  assertExecutionProfileReady(strict ? 'verified-local' : policy.profile);
  const attempt = currentAttempt(state, taskId), receipt = readContextReceipt(attempt?.contextReceipt);
  requirePatch(attempt?.phase === 'running' && attempt.workerId === workerId && receipt
    && receipt.attemptId === attempt.id && receipt.generation === attempt.generation
    && planRevision > 0 && task.approvedPlanRevision === planRevision && receipt.approvedPlanRevision === planRevision
    && receipt.planRevision === planRevision && keys.every(k => request[k] === receipt[k]), 'stale attempt, session or approval');
  const workspace = resolveAttemptWorkspace(attempt, project.settings);
  requirePatch(workspace.mode === 'worktree' && task.implementationPlan.length === 1
    && task.implementationPlan[0].status === 'IN_PROGRESS', 'expected one active worktree step');
  const owner = { taskId, attemptId: attempt.id, generation: attempt.generation };
  return { task, project, policy, attemptPolicy: attempt.executionPolicySnapshot, workspace, owner, workerId, planRevision };
}

// Match whole name components, including e.g. __tests__, AGENTS.override.md and "Project Rails.md".
const reserved = /^(?:tests?|testdata|specs?|checks?|(?:global|epic|task|project|guard)?rails?|rules?|instructions?|roles?|skills?|agents?|claude|codex|gemini|grok)$/;
const foldPath = (path: string) => path.toUpperCase().toLowerCase();

function capture(state: StateManager, seat: Record<string, unknown>, recorded?: Candidate, producer?: Producer) {
  const { task, project, policy, attemptPolicy, ...basis } = authorize(state, seat);
  const instance = readRecipeInstance(task);
  requirePatch(instance && preparations.has(instance.kind), 'expected a bound patch recipe');
  const { approvals, disabled } = readToolboxTrust(project.settings);
  const enabled = (tool: string, identity: string) => !disabled.includes(tool)
    && approvals.some(a => a.project === project.id && a.tool === tool && a.identity === identity);
  requirePatch(enabled(instance.kind, 'sha256:' + instance.definitionDigest), 'recipe not enabled for this project');
  if (producer) requirePatch(enabled(producer.tool, producer.identity), 'producer no longer enabled');
  const snapshot = readRequiredCheckSnapshot(task), contract = task.executionContract, definitions = contract?.requiredChecks;
  const checks = owedChecks(state, task), environments = approvedCheckEnvironments(project.settings);
  requirePatch(snapshot && definitions?.length && checks.length && environments.length, 'missing check approval');
  const path = foldPath(projectPath('path', contract?.approvedScope?.[0]));
  requirePatch(!path.split(/[^a-z0-9]+/).some(part => reserved.test(part)) && !protectedPaths(definitions).some(root =>
    (path + '/').startsWith(foldPath(root.path) + '/')), 'protected patch target');
  const job = { ...basis, baseCommit: instance.commit, baseTree: snapshot.revision };
  const binding = { job, projectId: project.id, policy, attemptPolicy, taskPolicy: task.executionPolicySnapshot,
    instance, step: task.implementationPlan[0], contract, snapshot, checks, environments };
  const candidates = listCandidatesForTask(state, task.id);
  requirePatch(!candidates.some(c => c.attemptId === job.owner.attemptId && c.id !== recorded?.id),
    'attempt already has a candidate');
  return { task, project, binding, definitions, latest: candidates.at(-1) };
}

/** Prepare one candidate for wrapper landing. Never publish, complete the step or approve delivery. */
export async function applyApprovedPatch(state: StateManager, request: unknown) {
  requirePatch(!state.mutex.isHeld(), 'call outside the state lock');
  const seat = { ...fields(action, request, keys) };
  const { task, project, binding, definitions, latest } = await state.runExclusive(async () => structuredClone(capture(state, seat)));
  const { job, snapshot } = binding;
  // Rebuild scope, contract, protected pins and bytes outside the lock. Only a bound recipe selects the producer.
  const prepare = preparations.get(binding.instance.kind)!;
  const patch = await prepare(state.projectPath, task, { project, job, environments: binding.environments });
  requirePatch(patch.ok, 'recipe preparation refused');
  function revalidate(recorded?: Candidate) {
    const current = capture(state, seat, recorded, patch.producer);
    requirePatch(isDeepStrictEqual(current.binding, binding) && isDeepStrictEqual(current.latest, recorded ?? latest),
      'patch authorization or current candidate changed');
    return current.task;
  }
  await state.runExclusive(async () => revalidate());
  const executor = createPatchExecutor(state.projectPath);
  const { postCommit, tree } = await executor.stage({ ...job, edit: patch.edit });
  requirePatch((await patch.verify(postCommit)).ok, 'patch postcheck failed');
  const measured = await measureRequiredCheckSnapshot(state.projectPath, definitions, postCommit);
  requirePatch(isDeepStrictEqual(measured, { ...snapshot, revision: tree }), 'candidate measurement mismatch');
  const candidate = await state.runExclusive(async () => {
    revalidate();
    const { candidate, duplicate } = await recordCandidate(state, {
      taskId: job.owner.taskId, attemptId: job.owner.attemptId, baseRevision: job.baseCommit, treeSha: measured.revision,
      protectedEntries: measured.entries, deliveryTarget: 'refs/heads/' + job.workspace.target,
    });
    requirePatch(!duplicate, 'candidate already recorded');
    revalidate(candidate);
    return candidate;
  });
  await executor.check({ ...job, candidateId: candidate.id, postCommit, tree });
  // Clean dispatch is necessary, not evidence. Only authenticated records on this candidate count.
  return state.runExclusive(async () => {
    const current = revalidate(candidate);
    requirePatch(binding.checks.every(check => trustedPassedOn(state, current, candidate, check, binding.environments)),
      'missing authenticated check evidence');
    return { candidateId: candidate.id, commit: job.baseCommit, baseTree: job.baseTree, tree };
  });
}
