import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import type { Task, TaskStatus, TaskPriority } from '../types/schema.js';
import { missingRequired, invalidInput, notAllowed } from '../util/errors.js';
import { MAX_TASK_DEPENDENCY_IDS } from '../state/taskStore.js';
import { validateStringArrayValue, MAX_EPIC_RAIL_CHARS } from '../state/validators.js';
import { resolveMaxTasksPerEpic } from '../util/planSize.js';
import { findDependencyPath, formatDependencyCycle } from '../state/dependencyUnblock.js';
import { resolveWorkerRole } from '../util/workerRole.js';

/**
 * Titles that read as meta/evidence/hardening rows — the shape behind measured
 * board inflation (119/632 rows on the moe-next board). Matching is a WARNING
 * trigger only, never a gate.
 */
export const META_TITLE_RE = /security|evidence|verif|harden|audit|acceptance|quality|proof|gate/i;

/**
 * Titles shaped like an epic's closing integration-and-hardening row.
 * META_TITLE_RE also matches ordinary product rows that merely name a domain
 * noun ("Evidence actor_entity_id is never set", "the action gate ignores stale
 * memory"), so it may flag a new row but must not pick the row to fold it into.
 */
export const HARDENING_TITLE_RE = /\bharden/i;

/**
 * The row a new meta-titled row should be consolidated into, or undefined.
 * The epic's designated final task (moe.update_epic finalTaskId) wins whatever
 * its title or order; else the highest-order row titled like a hardening row.
 * A new hardening row with neither is the epic's first closing row, so nothing
 * is named: falling back to any meta-titled sibling told the author to fold the
 * epic-wide pass into an unrelated bug row. Only a per-topic meta row (security
 * audit, verification evidence) still falls back to the highest-order
 * meta-titled sibling. DONE rows are never a target.
 */
export function metaConsolidationTarget(
  finalTaskId: string | undefined,
  epicTasks: Task[],
  newTitle: string
): Task | undefined {
  const open = epicTasks.filter((t) => t.status !== 'DONE');
  const highest = (rows: Task[]) => rows.sort((a, b) => b.order - a.order)[0];
  const designated = finalTaskId ? open.find((t) => t.id === finalTaskId) : undefined;
  if (designated) return designated;
  const hardening = highest(open.filter((t) => HARDENING_TITLE_RE.test(t.title)));
  if (hardening || HARDENING_TITLE_RE.test(newTitle)) return hardening;
  return highest(open.filter((t) => META_TITLE_RE.test(t.title)));
}

/** create_task's team-role → createdBy attribution mapping. */
const ROLE_TO_CREATED_BY: Record<string, Task['createdBy']> = {
  architect: 'ARCHITECT',
  qa: 'QA',
  governor: 'GOVERNOR',
  worker: 'WORKER',
  excellence: 'EXCELLENCE',
};

/** How many tasks of the Excellence role can be open (not DONE or ARCHIVED) at once. */
const MAX_OPEN_EXCELLENCE_TASKS = 3;

/**
 * Refuses a create from an Excellence seat while the board holds the limit of
 * open EXCELLENCE tasks. The daemon cannot see where a CLI session starts, so
 * the limit counts the board. Call it before any write.
 */
function assertExcellenceTaskLimit(state: StateManager): void {
  const open = Array.from(state.tasks.values())
    .filter((t) => t.createdBy === 'EXCELLENCE' && t.status !== 'DONE' && t.status !== 'ARCHIVED');
  if (open.length < MAX_OPEN_EXCELLENCE_TASKS) return;
  throw notAllowed(
    'create_task',
    `the Excellence role already has ${open.length} open tasks (limit ${MAX_OPEN_EXCELLENCE_TASKS}): ${open.map((t) => t.id).join(', ')}. The owner must finish or archive one of them first.`
  );
}

export function createTaskTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.create_task',
    description: 'Create a new task in an epic. Guardrails (column WIP limits, per-epic task ceiling, meta-title consolidation, DoD shape) are ALL ADVISORY: read `warnings` in the response. The exception is an Excellence seat: its task always starts in BACKLOG, and is refused with NOT_ALLOWED while three tasks of that role are open. Pass workerId so the row is attributed to your role (createdBy).',
    inputSchema: {
      type: 'object',
      properties: {
        epicId: { type: 'string', description: 'The epic the task belongs to' },
        title: { type: 'string', description: 'Task title' },
        description: { type: 'string', description: 'What the task must achieve' },
        definitionOfDone: { type: 'array', items: { type: 'string' }, description: 'Checkable acceptance criteria QA reviews against' },
        taskRails: { type: 'array', items: { type: 'string' }, description: 'Constraints specific to this task' },
        status: { type: 'string', enum: ['BACKLOG', 'PLANNING', 'AWAITING_APPROVAL', 'WORKING', 'REVIEW', 'DONE'] },
        priority: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
        parentTaskId: { type: 'string', description: 'Optional parent task id' },
        order: { type: 'number', description: 'Sort position within its column' },
        createdBy: { type: 'string', enum: ['HUMAN', 'WORKER', 'ARCHITECT', 'QA', 'GOVERNOR'], description: 'Overridden by the workerId team-role resolution when a workerId is supplied.' },
        workerId: { type: 'string', description: 'Caller worker ID (auto-injected by proxy) — resolves your team role into createdBy for attribution.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task ids this task depends on. Gates WORKING-status claims only (planning may proceed); unknown ids are dropped with a warning; capped at 20. Editable later via moe.set_task_dependencies.'
        }
      },
      required: ['epicId', 'title'],
      additionalProperties: false
    },
    handler: async (args, state) => {
      const params = (args || {}) as {
        epicId?: string;
        title?: string;
        description?: string;
        definitionOfDone?: unknown;
        taskRails?: unknown;
        status?: TaskStatus;
        priority?: TaskPriority;
        parentTaskId?: string;
        order?: unknown;
        createdBy?: Task['createdBy'];
        workerId?: string;
        dependsOn?: unknown;
      };

      if (!params.epicId) {
        throw missingRequired('epicId');
      }
      if (!params.title) {
        throw missingRequired('title');
      }

      const validStatuses = ['BACKLOG', 'PLANNING', 'AWAITING_APPROVAL', 'WORKING', 'REVIEW', 'DONE'];
      if (params.status && !validStatuses.includes(params.status)) {
        throw invalidInput('status', `must be one of: ${validStatuses.join(', ')}`);
      }

      const validPriorities = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
      if (params.priority && !validPriorities.includes(params.priority)) {
        throw invalidInput('priority', `must be one of: ${validPriorities.join(', ')}`);
      }

      // A stored string or null order made every later default-order row in the
      // epic NaN (null on disk). Fractional orders (231.164) are how rows are placed
      // between neighbours, so this is NOT create_epic's integer rule.
      let order: number | undefined;
      if (params.order !== undefined) {
        if (typeof params.order !== 'number' || !Number.isFinite(params.order)) {
          throw invalidInput('order', 'must be a finite number');
        }
        order = params.order;
      }

      // A non-array DoD used to be sanitized to the placeholder and WRITTEN, after
      // which the dodCount line threw an uncoded TypeError: the caller saw an
      // error for a row that existed and its retry filed a duplicate. Refuse
      // shape errors before the write; null still means absent.
      let definitionOfDone: string[] | undefined;
      if (params.definitionOfDone != null) {
        const dod = params.definitionOfDone;
        if (!Array.isArray(dod)) throw invalidInput('definitionOfDone', 'must be an array of strings');
        dod.forEach((entry, i) => {
          if (typeof entry !== 'string') throw invalidInput(`definitionOfDone[${i}]`, 'must be a string');
        });
        definitionOfDone = dod as string[];
      }
      // Same bounds create_epic applies to epicRails (an over-long rail is refused, not cut).
      const taskRails = params.taskRails == null
        ? undefined
        : validateStringArrayValue(params.taskRails, 'taskRails', 100, MAX_EPIC_RAIL_CHARS, false);

      const warnings: string[] = [];

      // dependsOn: shape errors throw (a malformed param is a caller bug), but
      // unknown ids are DROPPED with a warning — creation never fails on a
      // typo'd id, and a missing id would count as satisfied anyway.
      let dependsOn: string[] | undefined;
      if (params.dependsOn !== undefined) {
        if (!Array.isArray(params.dependsOn)) throw invalidInput('dependsOn', 'must be an array of task ids');
        for (const id of params.dependsOn) {
          if (typeof id !== 'string') throw invalidInput('dependsOn', 'each entry must be a string');
        }
        const seen = new Set<string>();
        const known: string[] = [];
        const unknown: string[] = [];
        const overflow: string[] = [];
        for (const raw of params.dependsOn as string[]) {
          const id = raw.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          if (!state.getTask(id)) {
            unknown.push(id);
            continue;
          }
          // Past the cap the ids are dropped — but NAMED: a silently vanished
          // prerequisite makes the row claimable before it actually may run.
          if (known.length < MAX_TASK_DEPENDENCY_IDS) known.push(id);
          else overflow.push(id);
        }
        if (unknown.length > 0) {
          warnings.push(
            `dependsOn ids not on the board were dropped: ${unknown.join(', ')}. Declare dependencies on existing tasks only (moe.set_task_dependencies to fix later).`
          );
        }
        if (overflow.length > 0) {
          warnings.push(
            `dependsOn capped at ${MAX_TASK_DEPENDENCY_IDS}; dropped: ${overflow.join(', ')} — a task with this many prerequisites is usually several tasks (split it), or edit the list via moe.set_task_dependencies.`
          );
        }
        dependsOn = known.length > 0 ? known : undefined;
      }

      // Role attribution: resolve the caller's role through util/workerRole —
      // team role first, then the seat's id prefix — exactly as the role-GATED
      // tools do. Reading `team.role` directly, as this once did, stamps WORKER
      // on every row an architect, QA or governor files from a role-LESS team,
      // and that is the team the launcher registers seats into: measured
      // 2026-09-11 on moe-next, an architect-filed row landed
      // `createdBy: "WORKER"` because the project-named team `moe-next` carries
      // `role: null` and holds seats of three different roles at once.
      // An unknown or workerId-less caller still falls back to the param / WORKER.
      const resolvedRole = params.workerId ? resolveWorkerRole(state, params.workerId) : null;
      const resolvedCreatedBy: Task['createdBy'] =
        (resolvedRole && ROLE_TO_CREATED_BY[resolvedRole]) || params.createdBy || 'WORKER';

      // The owner decides which tools are built, so an Excellence seat only
      // files BACKLOG rows, whatever status it asks for.
      const isExcellence = resolvedRole === 'excellence';
      if (isExcellence) assertExcellenceTaskLimit(state);
      const creationStatus: TaskStatus = isExcellence ? 'BACKLOG' : params.status || 'BACKLOG';

      // Column WIP limit at creation — WARNING ONLY. The transition path
      // (set_task_status / board) throws at the limit, but a creation must
      // not: a full column cannot be allowed to wedge a rail-mandated spinoff;
      // the anti-stuck duty is carried by seat-freeing and dependency
      // auto-unblock, not by creation brakes.
      const columnLimits = state.project?.settings?.columnLimits;
      if (columnLimits && typeof columnLimits[creationStatus] === 'number') {
        const limit = columnLimits[creationStatus];
        const currentCount = Array.from(state.tasks.values())
          .filter((t) => t.status === creationStatus && t.status !== 'ARCHIVED').length;
        if (currentCount >= limit) {
          warnings.push(
            `Column ${creationStatus} is at its WIP limit of ${limit} (${currentCount} tasks). Creation is allowed (advisory), but consider finishing in-flight work before adding more — or file into BACKLOG.`
          );
        }
      }

      let task = await state.createTask({
        epicId: params.epicId,
        title: params.title,
        description: params.description,
        definitionOfDone,
        taskRails,
        status: creationStatus,
        priority: params.priority,
        parentTaskId: params.parentTaskId,
        order,
        createdBy: resolvedCreatedBy,
        ...(dependsOn ? { dependsOn } : {}),
      }, params.workerId);

      // Cycle check (dependsOn ∪ blockedOnTaskIds), the same invariant
      // set_task_dependencies rejects on and report_blocked drops on. The id
      // is only known after creation, and a fresh id is referenced by nothing
      // yet, so this cannot fire today — it is kept so all three dependency
      // writers share one rule. Advisory like every other create_task
      // guardrail: offending ids are dropped with a warning, never a throw.
      if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
        const cyclic: string[] = [];
        for (const id of task.dependsOn) {
          const cycle = findDependencyPath(state, id, task.id);
          if (cycle) {
            cyclic.push(id);
            warnings.push(
              `dependsOn id ${id} was dropped: it would close a dependency cycle (${formatDependencyCycle(task.id, cycle)}).`
            );
          }
        }
        if (cyclic.length > 0) {
          const kept = task.dependsOn.filter((id) => !cyclic.includes(id));
          task = await state.updateTask(task.id, { dependsOn: kept });
        }
      }

      // Advisory sizing feedback at creation time — the hard gate lives in
      // submit_plan (step/file counts are only machine-visible there), but
      // surfacing shape problems now is cheaper than bouncing a plan later.
      const dodCount = definitionOfDone?.filter((d) => typeof d === 'string' && d.trim().length > 0).length ?? 0;
      if (dodCount === 0) {
        warnings.push(
          'definitionOfDone is empty (a placeholder was substituted). Give every task 3-7 mechanically checkable items — a command to run or a test to pass — so the worker has a stopping condition and QA has a rubric.'
        );
      } else if (dodCount > 7) {
        warnings.push(
          `definitionOfDone has ${dodCount} items (target 3-7). A DoD this wide usually means the task is several tasks — split it (moe-epic-breakdown / SPIDR) before planning; oversized plans are rejected at submit_plan.`
        );
      }
      if (/\band\b/i.test(params.title)) {
        warnings.push(
          'Title contains "and" — often two tasks wearing one title. Split unless the halves genuinely cannot land independently.'
        );
      }

      // Meta-title consolidation: an epic is supposed to carry ONE hardening/
      // evidence row (the epic-final integration task). Filing another
      // meta-titled row next to an existing one is the measured inflation
      // pattern — warn (never block) and name the consolidation target.
      const epicTasks = Array.from(state.tasks.values())
        .filter((t) => t.epicId === params.epicId && t.id !== task.id && t.status !== 'ARCHIVED');
      if (META_TITLE_RE.test(params.title)) {
        const target = metaConsolidationTarget(state.getEpic(params.epicId)?.finalTaskId, epicTasks, params.title);
        if (target) {
          warnings.push(
            `Meta/hardening row detected ("${params.title}") but this epic already has one: ${target.id} ("${target.title}", order ${target.order}). Consolidate the checks into that row (extend its DoD) instead of adding another — per-topic evidence rows are the measured board-inflation pattern.`
          );
        }
      }

      // Per-epic task ceiling (settings.taskSizing.maxTasksPerEpic, default
      // 40) — advisory: past it the epic likely needs re-slicing, not more rows.
      const maxTasksPerEpic = resolveMaxTasksPerEpic(state.project?.settings?.taskSizing);
      const epicCount = epicTasks.length + 1; // include the row just created
      if (epicCount > maxTasksPerEpic) {
        warnings.push(
          `Epic ${params.epicId} now has ${epicCount} non-archived tasks (advisory ceiling ${maxTasksPerEpic}, settings.taskSizing.maxTasksPerEpic). Epics this wide review and parallelize poorly — consider re-slicing into multiple epics (moe-epic-breakdown / SPIDR).`
        );
      }

      return { success: true, task, ...(warnings.length > 0 ? { warnings } : {}) };
    }
  };
}
