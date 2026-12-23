/**
 * Advisory checks at step milestones. complete_step asks for a pass, which runs the project's approved automatic tools
 * through the milestone invocation; its durable receipt key allows one run per source, tool version and attempt.
 * complete_task asks for none: by then the seat holds no running attempt, and the handoff must not wait.
 * Nothing here is delivery evidence: no task, candidate or required check is written, and no result is read as a pass.
 */
import { isDeepStrictEqual } from 'node:util';
import { currentAttempt } from '../state/attemptStore.js';
import { listCandidatesForTask } from '../state/candidateStore.js';
import { AsyncMutex, type StateManager } from '../state/StateManager.js';
import { resolveAttemptWorkspace } from '../state/validators.js';
import { readManifest } from '../tools/toolbox.js';
import { logger } from '../util/logger.js';
import { compareReports, invocationSide } from './comparison.js';
import { createMilestoneExecutor } from './host.js';
import { readToolInvocation, runMilestoneInvocation, type MilestoneBinding } from './invocation.js';
import { assertToolTrusted, pinTool, readToolboxTrust } from './trust.js';

type Trigger = Parameters<typeof runMilestoneInvocation>[2];
type Fresh = Extract<Awaited<ReturnType<typeof runMilestoneInvocation>>, { state: 'fresh' }>;
type Seat = { taskId: string } & Record<'workerId' | 'attemptId' | 'generation' | 'sessionId', unknown>;
/** The automatic work of one binding: one seat, approved revision and latest candidate. prior holds each tool's last invocation id. */
interface Wave { binding: MilestoneBinding; triggers: Set<Trigger>; controller: AbortController; prior: Map<string, string>;
  timer?: NodeJS.Timeout; queued?: boolean }
/** One pass at a time across all tasks. The slot is never the board lock, so a running check holds up no tool call. */
interface Checks { slot: AsyncMutex; waves: Map<string, Wave> }
const checksByState = new WeakMap<StateManager, Checks>();
const dropped = (taskId: string) => (error: unknown) =>
  logger.warn({ taskId, error: String(error).slice(0, 200) }, 'Milestone checks: work dropped');

/** What a run would be bound to now, or null unless the task's running seat was served its approved revision. */
function liveBinding(state: StateManager, taskId: string): MilestoneBinding | null {
  const task = state.getTask(taskId), attempt = currentAttempt(state, taskId), served = attempt?.contextReceipt;
  if (!served || task?.status !== 'WORKING' || attempt?.phase !== 'running' || task.assignedWorkerId !== served.workerId
    || task.planRevision !== served.planRevision || task.approvedPlanRevision !== served.planRevision) return null;
  const { workerId, attemptId, generation, sessionId, planRevision } = served, latest = listCandidatesForTask(state, taskId).at(-1);
  return { taskId, workerId, attemptId, generation, sessionId, planRevision, candidate: latest ? { id: latest.id, tree: latest.treeSha } : null };
}

/** Opens the task's wave. The first task event after its binding has moved on ends it; a pass still cleaning up ends none. */
function openWave(state: StateManager, { waves }: Checks, binding: MilestoneBinding): Wave {
  const wave: Wave = { binding, triggers: new Set(), controller: new AbortController(), prior: new Map() }, { taskId } = binding;
  const unsubscribe = state.subscribe(({ type }) => {
    if ((type !== 'TASK_UPDATED' && type !== 'TASK_DELETED') || isDeepStrictEqual(liveBinding(state, taskId), binding)) return;
    unsubscribe();
    clearTimeout(wave.timer);
    wave.controller.abort();
    waves.delete(taskId);
  });
  waves.set(taskId, wave);
  return wave;
}

/** Asks for one pass after the task's burst of steps. Call under the board lock; it never throws, waits or answers. */
export function requestMilestones(state: StateManager, seat: Seat, final: boolean): void {
  try {
    const binding = readToolboxTrust(state.project?.settings).approvals.length ? liveBinding(state, seat.taskId) : null;
    if (!binding || !isDeepStrictEqual({ ...binding, ...seat }, binding)) return;
    const checks: Checks = checksByState.get(state) ?? { slot: new AsyncMutex(), waves: new Map() };
    checksByState.set(state, checks);
    const wave = checks.waves.get(seat.taskId) ?? openWave(state, checks, binding);
    wave.triggers.add('after-step');
    if (final) wave.triggers.add('before-review');
    if (wave.queued) return; // The pass that waits for the slot takes these triggers too.
    clearTimeout(wave.timer);
    // Detached, or the pass would inherit the caller's board lock and run as if it still held it.
    wave.timer = state.detachFromMutexContext(() => setTimeout(() => pass(state, checks, wave), 150).unref());
  } catch (error) { dropped(seat.taskId)(error); }
}

/** Runs each wanted check once, one after another. The slot is free again only when the last host has cleaned up. */
async function pass(state: StateManager, { slot }: Checks, wave: Wave): Promise<void> {
  const { binding, controller, prior } = wave, drop = dropped(binding.taskId);
  wave.queued = true;
  await slot.runExclusive(async () => {
    const { triggers } = wave;
    Object.assign(wave, { queued: false, triggers: new Set() });
    const { tools } = await readManifest(state.projectPath);
    for (const id of prior.keys()) if (!tools.some(tool => tool.id === id)) prior.delete(id); // So at most 64, like the manifest.
    for (const tool of tools) {
      const trigger = tool.triggers.find((name): name is Trigger => triggers.has(name as Trigger));
      if (!trigger) continue;
      // Refuses before any launch: a tool that is no approved automatic diagnostic, and a binding that has moved on.
      const result = await runMilestoneInvocation(state, binding, trigger, tool.id, controller.signal);
      if (result.state === 'fresh') await notify(state, wave, result).catch(drop);
    }
  }).catch(drop);
}

/** Tells the seat what changed since the tool's previous run, unless this one is no longer its current work. */
async function notify(state: StateManager, { binding, controller, prior }: Wave, run: Fresh): Promise<void> {
  const { planRevision, candidate, ...seat } = binding, { taskId, workerId, attemptId, generation } = seat, { key } = run.receipt;
  // Rejects when there is no earlier run or this seat may not read it, which leaves nothing to compare with.
  const before = await readToolInvocation(state, { scope: 'task', invocationId: prior.get(key.tool), ...seat }).catch(() => undefined);
  const text = advisory(run, invocationSide({ key: { ...key, ...before }, result: before })), [kind, commit, digest] = key.milestone!;
  // That read can wait for the board while the preview or the tool is edited. So look at both after it, and from there on wait for no lock.
  if (text && kind === 'preview') {
    const workspace = resolveAttemptWorkspace(currentAttempt(state, taskId)!, state.project!.settings), owner = { taskId, attemptId, generation };
    if ((await createMilestoneExecutor(state.projectPath).measure({ owner, workspace, commit }, controller.signal)).digest !== digest) return;
  }
  const { tool } = await pinTool({ projectRoot: state.projectPath, project: state.project!, manifest: await readManifest(state.projectPath), toolId: key.tool });
  if (controller.signal.aborted || tool.identity !== key.identity || !isDeepStrictEqual(liveBinding(state, taskId), binding)) return;
  assertToolTrusted(state.project!, { protocol: 1, tools: [tool] }, tool.id); // The approval may have gone while the files were read.
  prior.set(tool.id, key.invocationId);
  const line = `${taskId}: @${workerId} ${text}`;
  // The router wakes every busy seat for a line whose mention it cannot resolve, so this one must resolve to the seat alone.
  if (text && isDeepStrictEqual(state.mentionRouter.parseMentions(line, [...state.workers.keys()]), [workerId])) await state.postSystemMessage(taskId, line);
}

/** Fixed words, numbers and short finding keys only: a tool's own text may hold orders, mentions or secrets. Null when nothing changed. */
function advisory({ receipt, hints }: Fresh, base: ReturnType<typeof invocationSide>): string | null {
  const { key: { tool, invocationId }, result: { outcome } } = receipt;
  const { gaps, new: fresh, resolved, unknown } = compareReports(base, invocationSide(receipt));
  const doubts = gaps.flatMap(gap => gap.startsWith('candidate: ') ? [gap.slice(11).replace('than base', 'than that run')] : []);
  if (outcome !== 'completed') doubts.unshift(`run ${outcome}`);
  if (![doubts, fresh, resolved, unknown.candidate, unknown.base].some(list => list.length)) return null;
  const found = [...fresh, ...unknown.candidate].map(({ severity, fingerprint }) => `${severity}:${fingerprint}`);
  const keys = [...new Set(['error', 'warning', 'info'].flatMap(level => found.filter(key => key.startsWith(level))))].slice(0, 3).map(key => {
    const at = hints[key], count = found.filter(other => other === key).length;
    return key.replace(/sha256:(.{12}).*/, '$1') + (count > 1 ? ` x${count}` : '')
      + (at ? ` (plan step ${at.step}, file ${at.file}${at.line ? `, line ${at.line}` : ''})` : '');
  });
  return `Advisory check ${tool}: ${fresh.length} new, ${resolved.length} resolved, ${unknown.candidate.length} unclassified, `
    + `${unknown.base.length} not confirmed resolved `
    + (gaps.includes('comparison identity missing or different') ? '(not comparable with an earlier run).' : 'since its previous run.')
    + (doubts.length ? ` Inconclusive: ${doubts.join(', ')}.` : '') + (keys.length ? ` First keys: ${keys.join('; ')}.` : '')
    + ` Details: moe.toolbox result ${invocationId}. Required checks and the final gate still apply.`;
}
