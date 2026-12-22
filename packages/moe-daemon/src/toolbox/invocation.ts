import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { capturePlanSourceBasis } from '../context/planReuseState.js';
import { assertExecutionProfileReady, readExecutionPolicySnapshot } from '../delivery/executionProfile.js';
import { approvedCheckEnvironments, captureExecutionPolicySnapshot } from '../delivery/policy.js';
import { currentAttempt, readContextReceipt } from '../state/attemptStore.js';
import { listCandidatesForTask, REVISION_RE } from '../state/candidateStore.js';
import { readJson } from '../state/persistence.js';
import type { StateManager } from '../state/StateManager.js';
import { decodeStoredPlanRevision } from '../state/taskStore.js';
import { assertWorkerHoldsTask } from '../util/enforcement.js';
import { invalidInput, invalidState, MoeError, MoeErrorCode, notAllowed, notFound } from '../util/errors.js';
import { assertExecutionAuthorized } from '../util/executionAuthorization.js';
import { logger } from '../util/logger.js';
import { validateEntityId } from '../util/sanitize.js';
import { emptyReport, parseDiagnosticReport } from './diagnostics.js';
import { fields, integer, oneOf, projectPath, text } from './manifest.js';
import { assertToolTrusted, type ToolPin } from './trust.js';

const OUTCOMES = ['completed', 'timeout', 'cpu-limit', 'output-limit', 'cancelled', 'unavailable', 'failed'] as const;
export interface ToolExecutionResult {
  outcome: typeof OUTCOMES[number];
  source: { commit: string; tree: string } | null;
  environment: string | null; exitCode: number | null; stdout: Buffer | null;
}
type Args = Record<string, string | number | boolean>;
export interface ToolExecution {
  pin: ToolPin; args: Args; projectPath: string; workspace: string; commit: string; environments: readonly string[];
  owner: { taskId: string; attemptId: string; generation: number } | null; candidateTree: string | null;
}
export type ToolExecutor = (input: ToolExecution) => Promise<ToolExecutionResult>;

const SEAT = ['taskId', 'workerId', 'attemptId', 'generation', 'sessionId'] as const;
const TOOL = 'moe.toolbox';
const DIR = 'receipts/toolbox';
const active = new WeakMap<StateManager, Set<string>>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function taskBinding(state: StateManager, raw: Record<string, unknown>) {
  const taskId = validateEntityId(raw.taskId, 'taskId'), workerId = validateEntityId(raw.workerId, 'workerId');
  const task = state.getTask(taskId);
  if (!task) throw notFound('Task', taskId);
  assertWorkerHoldsTask(task, workerId, TOOL);
  const strict = assertExecutionAuthorized(state, task, workerId, raw, TOOL);
  const attempt = currentAttempt(state, taskId);
  const receipt = readContextReceipt(attempt?.contextReceipt);
  const policy = captureExecutionPolicySnapshot(state.project?.settings, decodeStoredPlanRevision(task));
  assertExecutionProfileReady(strict ? 'verified-local' : policy.profile);
  if (attempt?.phase !== 'running' || attempt.workerId !== workerId || !receipt
    || attempt.id !== receipt.attemptId || attempt.generation !== receipt.generation
    || receipt.planRevision !== policy.planRevision || receipt.approvedPlanRevision !== task.approvedPlanRevision
    || SEAT.some(key => raw[key] !== receipt[key]))
    throw notAllowed(TOOL, 'requires the running attempt and current served session');
  return { owner: { taskId, attemptId: attempt.id, generation: attempt.generation }, workerId, sessionId: receipt.sessionId,
    workspace: attempt.workspace, policy, approvedPlanRevision: receipt.approvedPlanRevision,
    taskPolicy: readExecutionPolicySnapshot(task.executionPolicySnapshot), attemptPolicy: readExecutionPolicySnapshot(attempt.executionPolicySnapshot) };
}

function candidateFor(state: StateManager, owner: ToolExecution['owner'], id: unknown) {
  if (id === undefined) return null;
  const latest = owner && listCandidatesForTask(state, owner.taskId).at(-1);
  if (!latest || latest.id !== id || latest.attemptId !== owner?.attemptId)
    throw notAllowed(TOOL, 'expected the latest candidate of this attempt');
  return { id: latest.id, tree: text('candidate.treeSha', latest.treeSha, REVISION_RE) };
}

function admit(state: StateManager, request: unknown, pin?: ToolPin) {
  const { project } = state;
  if (!project) throw invalidState('Project', 'not loaded', 'loaded');
  const raw = fields('invocation', request, ['scope', 'invocationId', ...SEAT, ...(pin ? ['tool', 'identity', 'args', 'candidateId'] : [])]);
  const invocationId = text('invocationId', raw.invocationId, /^inv-[0-9a-f]{32}$/);
  const scope = oneOf('scope', raw.scope, ['task', 'project']);
  if (pin) {
    const { tool } = pin;
    if (pin.projectId !== project.id || raw.tool !== tool.id || raw.identity !== tool.identity)
      throw invalidInput('tool', 'project, tool or version does not match the pin');
    assertToolTrusted(project, { protocol: 1, tools: [tool] }, tool.id);
    if (!tool.triggers.includes('on-demand') || tool.outcomes.includes('patch'))
      throw new MoeError(MoeErrorCode.NOT_ALLOWED, 'Expected an on-demand advisory tool', undefined, 'TOOL_NOT_CALLABLE');
  }
  if (scope === 'project' && [...SEAT, 'candidateId'].some(key => Object.hasOwn(raw, key)))
    throw invalidInput('scope', 'standalone requests cannot include task or seat fields');
  const caller = scope === 'task' ? taskBinding(state, raw)
    : { owner: null, workspace: state.projectPath, policy: captureExecutionPolicySnapshot(project.settings, 0) };
  if (!caller.owner) assertExecutionProfileReady(caller.policy.profile);
  return { invocationId, raw, project, binding: { projectId: project.id, ...caller } };
}

function prepare(state: StateManager, request: unknown, pin: ToolPin) {
  const { invocationId, raw, project, binding } = admit(state, request, pin);
  const environments = [...new Set(approvedCheckEnvironments(project.settings))].sort();
  if (!environments.length) throw notAllowed(TOOL, 'requires an approved environment');
  const candidate = candidateFor(state, binding.owner, raw.candidateId);
  const { tool } = pin;
  const input = fields('args', raw.args, tool.arguments.map(a => a.name));
  const args: Args = {};
  // The manifest normalizes arguments in name order. Keep only declared scalar values.
  for (const { name, type, required } of tool.arguments) {
    if (!required && !Object.hasOwn(input, name)) continue;
    const v = input[name];
    if (type === 'integer') args[name] = integer(name, v, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    else if (type === 'string') args[name] = text(name, v, /^[^\p{Cc}\p{Cs}]{0,4096}$/u);
    else if (type === 'path') args[name] = projectPath(name, v);
    else if (typeof v === 'boolean') args[name] = v;
    else throw invalidInput(name, 'expected a boolean');
  }
  return { args, key: { invocationId, binding, candidate, tool: tool.id, identity: tool.identity, environments, argsDigest: digest(args) } };
}

type Key = ReturnType<typeof prepare>['key'];
type Receipt = { key: Key; startedAt: number; finishedAt?: number; result?: Awaited<ReturnType<typeof perform>> };
const save = (state: StateManager, receipt: Receipt) =>
  state.writeEntity(DIR, receipt.key.invocationId, { receipt, sha256: digest(receipt) });

function load(state: StateManager, id: string) {
  try {
    const { receipt, sha256 } = readJson<{ receipt: Receipt; sha256: string }>(path.join(state.moePath, DIR, id + '.json'));
    if (receipt.key.invocationId === id && digest(receipt) === sha256) return receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  throw invalidState('Tool invocation', 'unreadable', 'intact');
}

export async function readToolInvocation(state: StateManager, request: unknown) {
  return state.runExclusive(async () => {
    const { invocationId, binding } = admit(state, request);
    const receipt = load(state, invocationId);
    if (!receipt) throw notFound('Tool invocation', invocationId);
    const { key, startedAt, finishedAt, result } = receipt;
    if (digest(key.binding) !== digest(binding) || digest(key.candidate) !== digest(candidateFor(state, binding.owner, key.candidate?.id)))
      throw notAllowed(TOOL, 'invocation belongs to a different context');
    const outcome = active.get(state)?.has(invocationId) ? 'pending' : 'interrupted';
    const report = result?.report;
    return { invocationId, advisory: true, tool: key.tool, identity: key.identity, startedAt, finishedAt, ...(result ?? { outcome }),
      report: report && { ...report, findingCount: report.findings.length, findings: report.findings.slice(0, 64) } };
  });
}

function diagnostics(pin: ToolPin, stdout: Buffer | null, finished: boolean) {
  let report = parseDiagnosticReport(stdout && isUtf8(stdout) ? stdout.toString('utf8') : '', finished);
  if (report.tool && report.tool !== pin.tool.id) report = emptyReport('malformed', 'wrong tool');
  return { status: report.status, coverage: report.coverage,
    findings: report.findings.map(({ fingerprint, severity }) => ({ fingerprint, severity })) };
}

async function perform(key: Key, projectPath: string, pin: ToolPin, args: Args, execute: ToolExecutor) {
  try {
    const { workspace, owner } = key.binding;
    const basis = await capturePlanSourceBasis(workspace);
    if (!basis) return { outcome: 'unavailable' as const };
    const { commit } = basis, candidateTree = key.candidate?.tree ?? null;
    const result = await execute({ pin, args, projectPath, workspace, owner, commit, candidateTree, environments: key.environments });
    const outcome = oneOf('outcome', result.outcome, OUTCOMES), finished = outcome === 'completed';
    const { source, environment, stdout } = result;
    if (finished && (!source || source.commit !== commit || !environment || !key.environments.includes(environment)
      || (candidateTree !== null && source.tree !== candidateTree) || !Buffer.isBuffer(stdout) || stdout.length > pin.tool.limits.maxOutputBytes))
      return { outcome: 'failed' as const };
    return { outcome, exitCode: finished ? integer('exitCode', result.exitCode, 0, 255) : null,
      source: finished && source ? { commit, tree: text('tree', source.tree, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) } : null,
      environment: finished ? environment : null,
      report: pin.tool.outcomes.includes('diagnostics') ? diagnostics(pin, finished ? stdout : null, finished) : null };
  } catch { return { outcome: 'failed' as const }; }
}

export async function runToolInvocation(state: StateManager, request: unknown, pin: ToolPin, execute: ToolExecutor) {
  const { invocationId, launch } = await state.runExclusive(async () => {
    const { key, args } = prepare(state, request, pin);
    const { invocationId } = key;
    const previous = load(state, invocationId);
    const running = active.get(state) ?? new Set<string>();
    if (previous || running.has(invocationId)) {
      if (previous && digest(previous.key) === digest(key)) return { invocationId };
      throw new MoeError(MoeErrorCode.STATE_CONFLICT, 'Invocation id already reserved', undefined, 'INVOCATION_CONFLICT');
    }
    const pending = { key, startedAt: Date.now() };
    try { await save(state, pending); } catch { throw invalidState('Tool invocation', 'write failed', 'reserved'); }
    active.set(state, running.add(invocationId));
    return { invocationId, launch: async () => {
      try {
        const result = await perform(key, state.projectPath, pin, args, execute);
        await state.runExclusive(async () => {
          if (digest(load(state, invocationId)) === digest(pending))
            await save(state, { ...pending, result, finishedAt: Date.now() });
        });
      } catch { logger.warn({ invocationId }, 'Tool invocation finalization failed'); }
      finally { running.delete(invocationId); }
    } };
  });
  if (launch) void state.detachFromMutexContext(launch);
  return { invocationId };
}
