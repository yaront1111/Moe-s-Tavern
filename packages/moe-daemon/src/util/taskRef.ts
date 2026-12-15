import type { StateManager } from '../state/StateManager.js';
import type { Task } from '../types/schema.js';
import { invalidInput } from './errors.js';

/** A short task id as seats write it in chat and titles: 8 to 31 hex characters, with or without "task-". */
const SHORT_TASK_ID = /^(?:task-)?([0-9a-f]{8,31})$/;

/**
 * Tools that only read a task, so they take a short `taskId`. Every other tool
 * changes the task and keeps the full id: seats send a short id with stand-in
 * text ("probe", "placeholder") to try a call and count on its refusal, so a
 * write that resolved a prefix would land that text on a real row.
 */
const SHORT_ID_READ_TOOLS: ReadonlySet<string> = new Set([
  'moe.get_context', 'moe.get_activity_log', 'moe.get_commit_scope', 'moe.get_handoff_history', 'moe.check_approval',
]);

/** The tasks whose id starts with this short id. Empty when it is not a short id. */
function tasksStarting(state: StateManager, ref: string): Task[] {
  const short = SHORT_TASK_ID.exec(ref);
  if (!short) return [];
  const prefix = `task-${short[1]}`;
  return Array.from(state.tasks.values()).filter((task) => task.id.startsWith(prefix));
}

/**
 * The task a read names: the one with exactly this id, else the one task whose
 * id starts with this short id. Null when no task matches. A short id that
 * several tasks share is refused and never guessed.
 */
export function resolveTaskRef(state: StateManager, ref: string, field = 'taskId'): Task | null {
  const exact = state.getTask(ref);
  if (exact) return exact;
  const matches = tasksStarting(state, ref);
  if (matches.length > 1) {
    throw invalidInput(field, `${ref} matches ${matches.length} tasks (${matches.slice(0, 5).map((task) => task.id).join(', ')}); pass more of the id`);
  }
  return matches[0] ?? null;
}

const shortTaskId = (args: unknown): string | null => {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const taskId = (args as { taskId?: unknown }).taskId;
  return typeof taskId === 'string' ? taskId : null;
};

/**
 * The arguments of a read tool's call, with a short `taskId` replaced by the
 * full id. Seats hold short ids, because chat and titles carry
 * "task-1a2b3c4d", and listed the raw .moe/tasks folder to find the full one.
 * An exact id is never touched, an id that names no task goes to the tool
 * unchanged, and the arguments of every other tool are returned as they came.
 */
export function withResolvedTaskId(state: StateManager, toolName: string, args: unknown): unknown {
  const taskId = shortTaskId(args);
  if (taskId === null || !SHORT_ID_READ_TOOLS.has(toolName)) return args;
  const task = resolveTaskRef(state, taskId);
  return task && task.id !== taskId ? { ...(args as object), taskId: task.id } : args;
}

/**
 * What to add to a TASK_NOT_FOUND refusal whose `taskId` was a short id of an
 * existing task: the full id, so the seat can send the call again without
 * looking the id up. The call itself stays refused.
 */
export function fullTaskIdHint(state: StateManager, args: unknown): string {
  const taskId = shortTaskId(args);
  if (taskId === null || state.getTask(taskId)) return '';
  const ids = tasksStarting(state, taskId).slice(0, 5).map((task) => task.id);
  if (ids.length === 0) return '';
  return ids.length === 1
    ? `. This tool takes no short id. The full id is ${ids[0]}`
    : `. This tool takes no short id. Tasks that start with it: ${ids.join(', ')}`;
}
