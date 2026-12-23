import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { capturePlanSourceBasis } from '../context/planReuseState.js';
import { assertExecutionProfileReady, readExecutionPolicySnapshot } from '../delivery/executionProfile.js';
import { approvedCheckEnvironments, captureExecutionPolicySnapshot } from '../delivery/policy.js';
import { currentAttempt, readContextReceipt } from '../state/attemptStore.js';
import { listCandidatesForTask, REVISION_RE } from '../state/candidateStore.js';
import { readJson } from '../state/persistence.js';
import type { StateManager } from '../state/StateManager.js';
import { decodeStoredPlanRevision } from '../state/taskStore.js';
import { resolveAttemptWorkspace } from '../state/validators.js';
import { MANIFEST_FILE, readManifest } from '../tools/toolbox.js';
import type { Candidate, ImplementationStep, Project, ServedContextReceipt } from '../types/schema.js';
import { assertWorkerHoldsTask } from '../util/enforcement.js';
import { invalidInput, invalidState, MoeError, MoeErrorCode, notAllowed, notFound } from '../util/errors.js';
import { assertExecutionAuthorized } from '../util/executionAuthorization.js';
import { logger } from '../util/logger.js';
import { validateEntityId } from '../util/sanitize.js';
import { emptyReport, parseDiagnosticReport, type DiagnosticReport } from './diagnostics.js';
import { createMilestoneExecutor, OUTCOMES, refusedEnvironment, TREE_ID } from './host.js';
import { fields, integer, oneOf, parseToolboxManifest, projectPath, text } from './manifest.js';
import { assertToolTrusted, pinTool, type ToolPin } from './trust.js';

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
const cancelled = { outcome: 'cancelled', exitCode: null, source: null, environment: null, report: null } as const;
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
  return { task, attempt, binding: { owner: { taskId, attemptId: attempt.id, generation: attempt.generation }, workerId, sessionId: receipt.sessionId,
    workspace: attempt.workspace, policy, approvedPlanRevision: receipt.approvedPlanRevision,
    taskPolicy: readExecutionPolicySnapshot(task.executionPolicySnapshot), attemptPolicy: readExecutionPolicySnapshot(attempt.executionPolicySnapshot) } };
}

const candidateBinding = ({ id, treeSha }: Candidate) => ({ id, tree: text('candidate.treeSha', treeSha, REVISION_RE) });

function candidateFor(state: StateManager, owner: ToolExecution['owner'], id: unknown) {
  if (id === undefined) return null;
  const latest = owner && listCandidatesForTask(state, owner.taskId).at(-1);
  if (!latest || latest.id !== id || latest.attemptId !== owner?.attemptId)
    throw notAllowed(TOOL, 'expected the latest candidate of this attempt');
  return candidateBinding(latest);
}

function admit(state: StateManager, request: unknown, pin?: ToolPin) {
  const { project } = state;
  if (!project) throw invalidState('Project', 'not loaded', 'loaded');
  const raw = fields('invocation', request, ['scope', 'invocationId', ...SEAT, 'candidateId', ...(pin ? ['tool', 'identity', 'args'] : [])]);
  const invocationId = text('invocationId', raw.invocationId, /^inv-[0-9a-f]{32}$/);
  const scope = oneOf('scope', raw.scope, ['task', 'project']);
  if (pin) {
    const { tool } = pin;
    if (pin.projectId !== project.id || raw.tool !== tool.id || raw.identity !== tool.identity)
      throw invalidInput('tool', 'project, tool or version does not match the pin');
    assertToolTrusted(project, { protocol: 1, tools: [tool] }, tool.id, state);
    if (!tool.triggers.includes('on-demand') || tool.outcomes.includes('patch'))
      throw new MoeError(MoeErrorCode.NOT_ALLOWED, 'Expected an on-demand advisory tool', undefined, 'TOOL_NOT_CALLABLE');
  }
  if (scope === 'project') {
    if (['taskId', 'attemptId', 'generation', 'candidateId'].some(key => Object.hasOwn(raw, key)))
      throw invalidInput('scope', 'project requests cannot include task, attempt or candidate fields');
    if (Object.hasOwn(raw, 'workerId') || Object.hasOwn(raw, 'sessionId')) {
      const workerId = validateEntityId(raw.workerId, 'scope');
      if (pin && state.getActiveTasksAssignedToWorker(workerId).length > 0)
        throw invalidInput('scope', 'use task scope when holding a task');
    }
  } else if (!pin && Object.hasOwn(raw, 'candidateId')) {
    throw invalidInput('invocation', 'unknown key "candidateId"');
  }
  const caller = scope === 'task' ? taskBinding(state, raw).binding
    : { owner: null, workspace: state.projectPath, policy: captureExecutionPolicySnapshot(project.settings, 0) };
  if (!caller.owner) assertExecutionProfileReady(caller.policy.profile);
  return { invocationId, raw, project, binding: { projectId: project.id, ...caller } };
}

function approvedEnvironments(project: Project) {
  const environments = [...new Set(approvedCheckEnvironments(project.settings))].sort();
  if (!environments.length) throw notAllowed(TOOL, 'requires an approved environment');
  return environments;
}

function prepare(state: StateManager, request: unknown, pin: ToolPin) {
  const { invocationId, raw, project, binding } = admit(state, request, pin);
  const environments = approvedEnvironments(project);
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

type Key = ReturnType<typeof prepare>['key'] & { milestone?: readonly ['candidate' | 'preview', string, string] };
const privateBinding = (binding: Key['binding']) => ({ ...binding, workspace: digest(binding.workspace) });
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
    if (digest(key.binding) !== digest(key.milestone ? privateBinding(binding) : binding)
      || digest(key.candidate) !== digest(candidateFor(state, binding.owner, key.candidate?.id)))
      throw notAllowed(TOOL, 'invocation belongs to a different context');
    const outcome = active.get(state)?.has(invocationId) ? 'pending' : 'interrupted';
    const report = result?.report;
    return { invocationId, advisory: true, tool: key.tool, identity: key.identity, startedAt, finishedAt, ...(result ?? { outcome }),
      report: report && { ...report, findingCount: report.findings.length, findings: report.findings.slice(0, 64) } };
  });
}

type Findings = DiagnosticReport['findings'];
function diagnostics(pin: ToolPin, stdout: Buffer | null, finished: boolean, retain?: (items: Findings) => void) {
  let report = parseDiagnosticReport(stdout && isUtf8(stdout) ? stdout.toString('utf8') : '', finished);
  if (report.tool && report.tool !== pin.tool.id) report = emptyReport('malformed', 'wrong tool');
  retain?.(report.findings);
  return { status: report.status, coverage: report.coverage,
    findings: report.findings.map(({ fingerprint, severity }) => ({ fingerprint, severity })) };
}

async function perform(key: Key, projectPath: string, pin: ToolPin, args: Args, execute: ToolExecutor,
  measured?: { workspace: string; commit: string; tree: string; retain: (items: Findings) => void }) {
  try {
    const { owner } = key.binding, workspace = measured?.workspace ?? key.binding.workspace;
    const basis = measured ?? await capturePlanSourceBasis(workspace);
    if (!basis) return { outcome: 'unavailable' as const };
    const { commit } = basis, candidateTree = key.candidate?.tree ?? null;
    const result = await execute({ pin, args, projectPath, workspace, owner, commit, candidateTree, environments: key.environments });
    const outcome = oneOf('outcome', result.outcome, OUTCOMES), finished = outcome === 'completed';
    const { source, environment, stdout } = result;
    if (finished && (!source || source.commit !== commit || !environment || !key.environments.includes(environment)
      || (candidateTree !== null && source.tree !== candidateTree) || (measured && source.tree !== measured.tree)
      || !Buffer.isBuffer(stdout) || stdout.length > pin.tool.limits.maxOutputBytes))
      return { outcome: 'failed' as const };
    if (outcome === 'unavailable' && environment !== null && (stdout !== null || result.exitCode !== null))
      return { outcome: 'failed' as const };
    const refused = outcome === 'unavailable' ? refusedEnvironment(environment, key.environments) : null;
    return { outcome, exitCode: finished ? integer('exitCode', result.exitCode, 0, 255) : null,
      source: finished && source ? { commit, tree: text('tree', source.tree, TREE_ID) } : null,
      environment: finished ? environment : refused,
      report: pin.tool.outcomes.includes('diagnostics') ? diagnostics(pin, finished ? stdout : null, finished, measured?.retain) : null };
  } catch { return { outcome: 'failed' as const }; }
}

// Call under the board lock; only the winner gets a launch, to be run after release.
async function reserve(state: StateManager, key: Key, work: () => ReturnType<typeof perform>, check?: () => void) {
  check?.();
  const { invocationId } = key, previous = load(state, invocationId);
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
      let result = await work();
      return await state.runExclusive(async () => {
        if (digest(load(state, invocationId)) !== digest(pending)) return;
        try { check?.(); } catch { result = cancelled; }
        const receipt = { ...pending, result, finishedAt: Date.now() };
        await save(state, receipt);
        return receipt;
      });
    } catch { logger.warn({ invocationId }, 'Tool invocation finalization failed'); }
    finally { running.delete(invocationId); }
  } };
}

export async function runToolInvocation(state: StateManager, request: unknown, pin: ToolPin, execute: ToolExecutor) {
  const { invocationId, launch } = await state.runExclusive(async () => {
    const { key, args } = prepare(state, request, pin);
    return reserve(state, key, () => perform(key, state.projectPath, pin, args, execute));
  });
  if (launch) void state.detachFromMutexContext(launch);
  return { invocationId };
}

export type MilestoneBinding = Pick<ServedContextReceipt, typeof SEAT[number] | 'planRevision'>
  & { candidate: ReturnType<typeof candidateBinding> | null };
const MILESTONES = ['after-step', 'before-review'] as const;
type Trigger = typeof MILESTONES[number];

function milestoneContext(state: StateManager, captured: MilestoneBinding, signal: AbortSignal) {
  signal.throwIfAborted();
  const { project } = state, { task, attempt, binding } = taskBinding(state, captured);
  if (!project || task.status !== 'WORKING' || captured.planRevision <= 0
    || captured.planRevision !== binding.policy.planRevision || captured.planRevision !== binding.approvedPlanRevision)
    throw notAllowed(TOOL, 'requires the approved working revision');
  const candidates = listCandidatesForTask(state, task.id), latest = candidates.at(-1);
  if (latest ? captured.candidate?.id !== latest.id || captured.candidate.tree !== latest.treeSha : captured.candidate !== null)
    throw notAllowed(TOOL, 'candidate changed');
  const workspace = resolveAttemptWorkspace(attempt, project.settings);
  const candidate = latest?.attemptId === attempt.id ? candidateBinding(latest) : null;
  if (!candidate && (workspace.mode !== 'worktree' || candidates.some(c => c.attemptId === attempt.id)))
    throw notAllowed(TOOL, 'expected an isolated preview or current candidate');
  return { binding: { projectId: project.id, ...binding }, environments: approvedEnvironments(project), workspace, candidate };
}

async function milestonePin(state: StateManager, trigger: Trigger, toolId: string) {
  const manifest = await readManifest(state.projectPath);
  if (!state.project) throw invalidState('Project', 'not loaded', 'loaded');
  const pin = await pinTool({ projectRoot: state.projectPath, project: state.project, manifest, toolId });
  const { tool } = pin;
  if (!tool.triggers.includes(oneOf('trigger', trigger, MILESTONES))
    || !tool.outcomes.includes('diagnostics') || tool.outcomes.includes('patch') || tool.arguments.some(arg => arg.required))
    throw notAllowed(TOOL, 'expected an automatic diagnostic');
  return pin;
}

function milestoneKey({ binding, candidate, environments }: ReturnType<typeof milestoneContext>, pin: ToolPin,
  source: { commit: string; digest: string }): Key {
  const { projectId, owner, approvedPlanRevision } = binding, { id: tool, identity } = pin.tool, argsDigest = digest({});
  const milestone: Key['milestone'] = candidate ? ['candidate', candidate.id, candidate.tree] : ['preview', source.commit, source.digest];
  const id = digest(['moe:milestone:v1', projectId, owner.taskId, owner.attemptId, owner.generation, approvedPlanRevision,
    milestone, tool, identity, argsDigest, environments]);
  return { invocationId: 'inv-' + id.slice(0, 32), binding: privateBinding(binding), candidate, tool, identity, argsDigest, environments, milestone };
}

async function admitMilestone(state: StateManager, captured: MilestoneBinding, trigger: Trigger, toolId: string, signal: AbortSignal) {
  const context = await state.runExclusive(async () => milestoneContext(state, captured, signal));
  const pin = await milestonePin(state, trigger, toolId);
  const check = () => {
    if (pin.projectId !== context.binding.projectId || digest(milestoneContext(state, captured, signal)) !== digest(context))
      throw notAllowed(TOOL, 'milestone changed');
    assertToolTrusted(state.project!, { protocol: 1, tools: [pin.tool] }, toolId);
  };
  const refresh = async () => {
    check();
    if ((await milestonePin(state, trigger, toolId)).tool.identity !== pin.tool.identity) throw notAllowed(TOOL, 'tool changed');
    check();
  };
  const files = [{ path: MANIFEST_FILE, data: null }, pin.entry, ...pin.configs];
  // pinTool's path rule, then the stats: they show a change that was undone, but not a moved folder or a second write in one clock tick.
  const stamp = () => files.map(({ path: name, data }) => {
    const file = path.join(fs.realpathSync.native(state.projectPath), name); // On every call, like pinTool: the root may be a link.
    if (data && fs.realpathSync.native(file) !== file) throw notAllowed(TOOL, 'tool moved');
    const { ino, size, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
    return [ino, size, mtimeNs, ctimeNs];
  }).join();
  // Blocks the event loop on purpose, twice per invocation: about 110 ms each time at the 256 MiB a tool may pin.
  const pinned = () => files.every(({ path: name, data }) => {
    const bytes = fs.readFileSync(path.join(state.projectPath, name));
    return data ? bytes.equals(data) : isUtf8(bytes) && parseToolboxManifest(bytes.toString()).tools.some(t => t.identity === pin.tool.identity);
  });
  check();
  return { context, pin, check, refresh, stamp, pinned };
}

function locationHints(plan: ImplementationStep[], findings: Findings) {
  const hints: Record<string, { step: number; file: number; line?: number }> = {};
  plan.forEach(({ affectedFiles, newFiles, modifiedFiles }, index) => {
    const files = [...affectedFiles, ...(newFiles ?? []), ...(modifiedFiles ?? [])];
    for (const { path, severity, fingerprint, range } of findings) {
      const file = path ? files.indexOf(path) : -1;
      if (file >= 0) hints[`${severity}:${fingerprint}`] ??= { step: index + 1, file: file + 1, ...(range && { line: range.startLine }) };
    }
  });
  return hints;
}

/** Internal only. Like runToolInvocation, call outside the board mutex. */
export async function runMilestoneInvocation(state: StateManager, captured: MilestoneBinding, trigger: Trigger, toolId: string, signal: AbortSignal) {
  // Awaiting a detached finalizer while still holding its lock would deadlock.
  if (state.mutex.isHeld() || !(signal instanceof AbortSignal)) return { state: 'refused' } as const;
  try {
    const { context, pin, check, refresh, stamp, pinned } = await admitMilestone(state, structuredClone(captured), trigger, toolId, signal);
    const { workspace, binding: { owner }, candidate } = context;
    const basis = await capturePlanSourceBasis(workspace.path);
    check();
    if (!basis) return { state: 'refused' } as const;
    const host = createMilestoneExecutor(state.projectPath);
    const job = { owner, workspace, commit: basis.commit, ...(candidate && { tree: candidate.tree }) };
    const measurement = await host.measure(job, signal);
    await refresh();
    const key = milestoneKey(context, pin, measurement);
    let findings: Findings = [];
    const verify = async () => {
      // Wait for the board first: preview and tool files can change while queued.
      await state.runExclusive(async () => check());
      const before = stamp();
      await refresh();
      // One measurement reads file after file. Two that match are evidence that the preview held still, not proof of an atomic snapshot.
      for (let pass = 0; pass < 2; pass++)
        if (digest(await host.measure(job, signal)) !== digest(measurement)) throw notAllowed(TOOL, 'source changed');
      // Only this promise's hand-over lies between here and the return. The first stamp bounds what is read.
      if (stamp() !== before || !pinned() || stamp() !== before) throw notAllowed(TOOL, 'tool changed');
    };
    const work = async () => {
      try {
        await refresh(); // Trust may have changed during the pending write. The host remeasures before launch.
        const result = await perform(key, state.projectPath, pin, {}, input => host.run(input, measurement, signal),
          { ...measurement, workspace: workspace.path, retain: items => { findings = items; } });
        await verify();
        return result;
      } catch { return cancelled; }
    };
    const { launch, invocationId } = await state.runExclusive(() => reserve(state, key, work, check));
    if (!launch) return { state: 'replay', invocationId } as const;
    const receipt = await state.detachFromMutexContext(launch);
    if (signal.aborted || receipt?.result.outcome === 'cancelled') return { state: 'cancelled' } as const;
    if (!receipt) return { state: 'failed' } as const;
    await verify();
    check();
    if (digest(load(state, invocationId)) !== digest(receipt)) return { state: 'failed' } as const;
    return { state: 'fresh', receipt, hints: locationHints(state.getTask(owner.taskId)!.implementationPlan, findings) } as const;
  } catch { return { state: signal.aborted ? 'cancelled' : 'refused' } as const; }
}
