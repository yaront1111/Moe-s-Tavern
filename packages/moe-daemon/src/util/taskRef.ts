import type { StateManager } from '../state/StateManager.js';
import type { Task } from '../types/schema.js';
import { invalidInput } from './errors.js';

/** A short task id as seats write it in chat and titles: 8 to 31 hex characters, with or without "task-". */
const SHORT_TASK_ID = /^(?:task-)?([0-9a-f]{8,31})$/;

/**
 * The task a call names: the one with exactly this id, else the one task whose
 * id starts with this short id. Null when no task matches. A short id that
 * several tasks share is refused and never guessed.
 */
export function resolveTaskRef(state: StateManager, ref: string, field = 'taskId'): Task | null {
  const exact = state.getTask(ref);
  if (exact) return exact;
  const short = SHORT_TASK_ID.exec(ref);
  if (!short) return null;
  const prefix = `task-${short[1]}`;
  const matches = Array.from(state.tasks.values()).filter((task) => task.id.startsWith(prefix));
  if (matches.length > 1) {
    throw invalidInput(field, `${ref} matches ${matches.length} tasks (${matches.slice(0, 5).map((task) => task.id).join(', ')}); pass more of the id`);
  }
  return matches[0] ?? null;
}

/**
 * The arguments of a tool call, with a short `taskId` replaced by the full id.
 * Seats hold short ids, because chat and titles carry "task-1a2b3c4d", and
 * every tool wanted the full one: a refused call sent them to list the raw
 * .moe/tasks folder for it. An exact id is never touched, and an id that names
 * no task goes to the tool unchanged, which answers not-found as before.
 */
export function withResolvedTaskId(state: StateManager, args: unknown): unknown {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args;
  const taskId = (args as { taskId?: unknown }).taskId;
  if (typeof taskId !== 'string') return args;
  const task = resolveTaskRef(state, taskId);
  return task && task.id !== taskId ? { ...args, taskId: task.id } : args;
}
