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
import { readManifest } from '../tools/toolbox.js';
import type { Task } from '../types/schema.js';
import { logger } from '../util/logger.js';
import { isGroupToken, parseRawMentions } from '../util/mentionRouter.js';
import { compareReports, invocationSide } from './comparison.js';
import { readToolInvocation, runMilestoneInvocation, type MilestoneBinding } from './invocation.js';
import type { ToolboxTool } from './manifest.js';
import { assertToolTrusted, readToolboxTrust } from './trust.js';

type Trigger = Parameters<typeof runMilestoneInvocation>[2];
type Fresh = Extract<Awaited<ReturnType<typeof runMilestoneInvocation>>, { state: 'fresh' }>;
type Seat = Record<'workerId' | 'attemptId' | 'generation' | 'sessionId', unknown>;
/** The automatic work of one binding: one seat, approved revision and latest candidate. prior holds each tool's last invocation id. */
interface Wave { binding: MilestoneBinding; triggers: Set<Trigger>; controller: AbortController; prior: Map<string, string>;
  timer?: NodeJS.Timeout; queued?: boolean }
/** One pass at a time across all tasks. The slot is never the board lock, so a running check holds up no tool call. */
interface Checks { slot: AsyncMutex; waves: Map<string, Wave>; unsubscribe?: () => void }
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

/** Ends the task's wave once its binding has moved on, and the listener with the last wave. A pass still cleaning up ends none. */
function retire(state: StateManager, checks: Checks, id: string): void {
  const wave = checks.waves.get(id);
  if (!wave || isDeepStrictEqual(liveBinding(state, id), wave.binding)) return;
  clearTimeout(wave.timer);
  wave.controller.abort();
  checks.waves.delete(id);
  if (checks.waves.size) return;
  checks.unsubscribe?.();
  checks.unsubscribe = undefined;
}

/** Asks for one pass after the task's burst of steps. Call under the board lock; it never throws, waits or answers. */
export function requestMilestones(state: StateManager, { id }: Task, seat: Seat, final: boolean): void {
  try {
    const binding = readToolboxTrust(state.project?.settings).approvals.length ? liveBinding(state, id) : null;
    if (!binding || Object.entries(seat).some(([key, value]) => value !== binding[key as keyof Seat])) return;
    const checks: Checks = checksByState.get(state) ?? { slot: new AsyncMutex(), waves: new Map() };
    checksByState.set(state, checks);
    retire(state, checks, id); // A new session or candidate sends no event.
    const wave: Wave = checks.waves.get(id) ?? { binding, triggers: new Set(), controller: new AbortController(), prior: new Map() };
    checks.waves.set(id, wave);
    checks.unsubscribe ??= state.subscribe(event => {
      if (event.type === 'TASK_UPDATED' || event.type === 'TASK_DELETED') retire(state, checks, event.payload.id);
    });
    wave.triggers.add('after-step');
    if (final) wave.triggers.add('before-review');
    if (wave.queued) return; // The pass that waits for the slot takes these triggers too.
    clearTimeout(wave.timer);
    // Detached, or the pass would inherit the caller's board lock and run as if it still held it.
    wave.timer = state.detachFromMutexContext(() => setTimeout(() => { void pass(state, checks, wave); }, 150).unref());
  } catch (error) { dropped(id)(error); }
}

/** Runs each wanted check once, one after another. The slot is free again only when the last host has cleaned up. */
async function pass(state: StateManager, { slot }: Checks, wave: Wave): Promise<void> {
  wave.queued = true;
  const { binding, controller, prior } = wave, drop = dropped(binding.taskId);
  await slot.runExclusive(async () => {
    const { triggers } = wave;
    wave.queued = false;
    wave.triggers = new Set();
    const { tools } = await readManifest(state.projectPath);
    for (const id of prior.keys()) if (!tools.some(tool => tool.id === id)) prior.delete(id); // So at most 64, like the manifest.
    for (const tool of tools) {
      const trigger = tool.triggers.find((name): name is Trigger => triggers.has(name as Trigger));
      if (!trigger) continue;
      // Refuses before any launch: a tool that is no approved automatic diagnostic, and a binding that has moved on.
      const result = await runMilestoneInvocation(state, binding, trigger, tool.id, controller.signal);
      if (result.state === 'fresh') await state.runExclusive(() => notify(state, wave, tool, result)).catch(drop);
    }
  }).catch(drop);
}

/** Under the board lock: tells the seat what changed since the tool's previous run, unless this one is no longer its current work. */
async function notify(state: StateManager, { binding, controller, prior }: Wave, tool: ToolboxTool, { receipt, hints }: Fresh): Promise<void> {
  const { taskId, workerId, attemptId, generation, sessionId } = binding, { key } = receipt;
  if (controller.signal.aborted || !isDeepStrictEqual(liveBinding(state, taskId), binding)) return;
  assertToolTrusted(state.project!, { protocol: 1, tools: [{ ...tool, identity: key.identity }] }, tool.id); // The version that ran.
  // Rejects when there is no earlier run or this seat may not read it, which leaves nothing to compare with.
  const before = await readToolInvocation(state, { scope: 'task', invocationId: prior.get(tool.id), taskId, workerId, attemptId, generation, sessionId })
    .catch(() => undefined);
  prior.set(tool.id, key.invocationId);
  const text = advisory(receipt, hints, invocationSide({ key: { ...key, ...before }, result: before }));
  // One direct mention or no post: the router wakes every busy seat for an id it cannot resolve, and many for a group token.
  if (text && state.workers.has(workerId) && workerId === workerId.toLowerCase() && !isGroupToken(workerId)
    && parseRawMentions(`@${workerId}`)[0] === workerId) await state.postSystemMessage(taskId, `@${workerId} ${text}`);
}

/** Fixed words, numbers and short finding keys only: a tool's own text may hold orders, mentions or secrets. Null when nothing changed. */
function advisory(receipt: Fresh['receipt'], hints: Fresh['hints'], base: ReturnType<typeof invocationSide>): string | null {
  const { key: { tool, invocationId }, result: { outcome } } = receipt;
  const { gaps, new: fresh, resolved, unknown } = compareReports(base, invocationSide(receipt));
  const doubts = gaps.flatMap(gap => gap.startsWith('candidate: ') ? [gap.slice(11).replace('than base', 'than that run')] : []);
  if (outcome !== 'completed') doubts.unshift(`run ${outcome}`);
  if (![doubts, fresh, resolved, unknown.candidate, unknown.base].some(list => list.length)) return null;
  const groups = new Map<string, number>();
  for (const { severity, fingerprint } of [...fresh, ...unknown.candidate])
    groups.set(`${severity}:${fingerprint}`, (groups.get(`${severity}:${fingerprint}`) ?? 0) + 1);
  const keys = [...groups].sort().slice(0, 3).map(([key, count]) => { // By name, so errors come first.
    const at = hints[key];
    return key.replace(/sha256:(.{12}).*/, '$1') + (count > 1 ? ` x${count}` : '')
      + (at ? ` (plan step ${at.step}, file ${at.file}${at.line ? `, line ${at.line}` : ''})` : '');
  });
  return `Advisory check ${tool}: ${fresh.length} new, ${resolved.length} resolved, ${unknown.candidate.length} unclassified, `
    + `${unknown.base.length} not confirmed resolved `
    + (gaps.includes('comparison identity missing or different') ? '(not comparable with an earlier run).' : 'since its previous run.')
    + (doubts.length ? ` Inconclusive: ${doubts.join(', ')}.` : '') + (keys.length ? ` First keys: ${keys.join('; ')}.` : '')
    + ` Details: moe.toolbox result ${invocationId}. Required checks and the final gate still apply.`;
}

/** Resolves once every pass that has started or waits for the slot is over (tests). */
export async function settleMilestones(state: StateManager): Promise<void> {
  await checksByState.get(state)?.slot.runExclusive(async () => {});
}
