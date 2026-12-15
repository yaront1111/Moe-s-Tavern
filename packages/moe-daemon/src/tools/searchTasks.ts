import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import type { Task, TaskStatus } from '../types/schema.js';
import { invalidInput } from '../util/errors.js';
import { servedPlan, servedPriorAttempt } from '../util/planAmendments.js';
import {
  DEFAULT_TASK_PREVIEW_CHARS,
  MAX_TASK_PREVIEW_CHARS,
  normalizeIntegerOption,
  normalizeTaskDetailMode,
  taskSummary,
  type TaskDetailMode,
} from '../util/taskPayload.js';
import { unmetDependsOn } from '../state/dependencyUnblock.js';

const DEFAULT_SEARCH_LIMIT = 20;
const MIN_SEARCH_LIMIT = 1;
const MAX_SEARCH_LIMIT = 200;
const MAX_QUERY_LENGTH = 500;
/** Places named per task in a record search, and the width of its snippet. */
const MAX_MATCHED_IN = 3;
const SNIPPET_CHARS = 160;

/**
 * The text a scope:"record" search reads beyond title and description, as
 * [where, text] pairs: what seats used to grep the raw .moe/tasks records for
 * (a file a plan touches, a comment id, a step note, a task id).
 */
function* recordText(task: Task): Generator<[string, string]> {
  const loose = task as unknown as Record<string, unknown>;
  for (const [i, item] of (task.definitionOfDone ?? []).entries()) yield [`definitionOfDone[${i}]`, item];
  for (const rail of task.taskRails ?? []) yield ['taskRails', rail];
  for (const [i, step] of (task.implementationPlan ?? []).entries()) {
    const fields = step as unknown as Record<string, unknown>;
    yield [`implementationPlan[${i}].description`, step.description];
    for (const key of ['note', 'amendedDescription']) {
      if (typeof fields[key] === 'string' && fields[key]) yield [`implementationPlan[${i}].${key}`, fields[key] as string];
    }
    for (const key of ['affectedFiles', 'newFiles', 'modifiedFiles']) {
      const files = fields[key];
      if (Array.isArray(files) && files.length > 0) yield [`implementationPlan[${i}].${key}`, files.join(' ')];
    }
  }
  for (const comment of task.comments ?? []) yield [`comments[${comment.id}]`, `${comment.id} ${comment.author}: ${comment.content}`];
  for (const key of ['completionSummary', 'reviewSummary', 'reopenReason', 'blockedReason']) {
    if (typeof loose[key] === 'string' && loose[key]) yield [key, loose[key] as string];
  }
  for (const key of ['dependsOn', 'blockedOnTaskIds', 'filesModified']) {
    const list = loose[key];
    if (Array.isArray(list) && list.length > 0) yield [key, list.join(' ')];
  }
  const command = (loose.verification as { command?: unknown } | undefined)?.command;
  if (typeof command === 'string' && command) yield ['verification.command', command];
}

/** Where a task matches, best first, with one snippet around the first match. Score 0 means no match. */
function matchTask(task: Task, query: string, record: boolean): { score: number; matchedIn: string[]; snippet?: string } {
  const matchedIn: string[] = [];
  let score = 0;
  let snippet: string | undefined;
  const check = (where: string, text: string, weight: number) => {
    if (typeof text !== 'string') return;
    const at = text.toLowerCase().indexOf(query);
    if (at < 0) return;
    score += weight;
    if (matchedIn.length < MAX_MATCHED_IN && !matchedIn.includes(where)) matchedIn.push(where);
    if (snippet === undefined) {
      const from = Math.max(0, at - Math.floor((SNIPPET_CHARS - query.length) / 2));
      snippet = `${from > 0 ? '…' : ''}${text.slice(from, from + SNIPPET_CHARS)}${from + SNIPPET_CHARS < text.length ? '…' : ''}`;
    }
  };
  check('title', task.title, 4);
  check('description', task.description, 2);
  if (record) {
    check('id', task.id, 1);
    for (const [where, text] of recordText(task)) check(where, text, 1);
  }
  return { score, matchedIn, snippet };
}

export function searchTasksTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.search_tasks',
    description: 'Search tasks by query and filters. ARCHIVED tasks are excluded by default — set includeArchived:true or filters.status=ARCHIVED to include them.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (searches title and description; with scope "record", the rest of each record too)'
        },
        scope: {
          type: 'string',
          enum: ['summary', 'record'],
          description: 'Where the query is searched. "summary" (default): title and description. "record": also the task id, definitionOfDone, rails, each plan step (description, note, affected, new and modified files), comments (id, author, text), summaries, dependencies and the verification command; each hit then names up to 3 places it matched (matchedIn) with one snippet. Use it in place of reading .moe/tasks files.',
          default: 'summary'
        },
        filters: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['BACKLOG', 'PLANNING', 'AWAITING_APPROVAL', 'WORKING', 'REVIEW', 'DONE', 'ARCHIVED', 'BLOCKED'],
              description: 'Filter by task status'
            },
            statuses: {
              type: 'array',
              items: { type: 'string' },
              description: 'Filter by any of these statuses, so "the open rows" is one search: ["PLANNING", "AWAITING_APPROVAL", "WORKING", "REVIEW", "BLOCKED"]'
            },
            epicId: {
              type: 'string',
              description: 'Filter by epic ID'
            },
            assignedWorkerId: {
              type: 'string',
              description: 'Filter by assigned worker ID'
            }
          },
          description: 'Optional filters'
        },
        includeArchived: {
          type: 'boolean',
          description: 'Include ARCHIVED tasks in results (default false). Shelved tickets stay out of search unless explicitly requested.',
          default: false
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results (default: 20)',
          default: 20
        },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: 'Response detail level. summary returns compact task summaries; full returns full task objects.',
          default: 'summary'
        },
        maxDescriptionChars: {
          type: 'number',
          description: 'Maximum description preview length in summary mode (default: 240, max: 2000)',
          default: DEFAULT_TASK_PREVIEW_CHARS
        }
      },
      additionalProperties: false
    },
    handler: async (args, state) => {
      const params = (args || {}) as {
        query?: string;
        scope?: unknown;
        filters?: {
          status?: unknown;
          statuses?: unknown;
          epicId?: string;
          assignedWorkerId?: string;
        };
        includeArchived?: boolean;
        limit?: number;
        detail?: TaskDetailMode;
        maxDescriptionChars?: number;
      };

      if (params.query !== undefined && typeof params.query !== 'string') {
        throw invalidInput('query', 'must be a string');
      }
      if (params.scope !== undefined && params.scope !== 'summary' && params.scope !== 'record') {
        throw invalidInput('scope', 'must be one of: summary, record');
      }
      const record = params.scope === 'record';

      if (
        params.limit !== undefined &&
        (typeof params.limit !== 'number' || !Number.isFinite(params.limit))
      ) {
        throw invalidInput('limit', 'must be a finite number');
      }

      const limitInput = params.limit === undefined
        ? DEFAULT_SEARCH_LIMIT
        : Math.trunc(params.limit);
      const limit = Math.max(MIN_SEARCH_LIMIT, Math.min(MAX_SEARCH_LIMIT, limitInput));
      const detail = normalizeTaskDetailMode(params.detail);
      const maxDescriptionChars = normalizeIntegerOption(
        params.maxDescriptionChars,
        'maxDescriptionChars',
        DEFAULT_TASK_PREVIEW_CHARS,
        0,
        MAX_TASK_PREVIEW_CHARS
      );

      const queryValue = params.query === undefined
        ? null
        : params.query.slice(0, MAX_QUERY_LENGTH);
      const query = queryValue?.toLowerCase() ?? '';
      const filters = params.filters ?? {};

      const snapshot = state.getSnapshot();
      let results = snapshot.tasks;

      // Shelve ARCHIVED tasks out of search results unless the caller opts in
      // (includeArchived, or an explicit ARCHIVED status filter). Keeps archived
      // tickets out of agent context by default.
      // One status (filters.status) or any of several (filters.statuses); both given means either.
      const wanted = [filters.status, filters.statuses].filter((value) => value !== undefined && value !== null && value !== '');
      const statuses = wanted.length === 0 ? null : wanted.flat();
      if (statuses && (statuses.length < 1 || statuses.some((status) => typeof status !== 'string'))) {
        throw invalidInput(filters.statuses !== undefined ? 'filters.statuses' : 'filters.status', 'must name at least one status');
      }
      const showArchived = params.includeArchived === true || (statuses?.includes('ARCHIVED') ?? false);
      if (!showArchived) {
        results = results.filter(t => t.status !== 'ARCHIVED');
      }

      // Apply filters
      if (statuses) {
        results = results.filter(t => statuses.includes(t.status));
      }
      if (filters.epicId) {
        results = results.filter(t => t.epicId === filters.epicId);
      }
      if (filters.assignedWorkerId) {
        results = results.filter(t => t.assignedWorkerId === filters.assignedWorkerId);
      }

      // Apply search query. A title match outranks a description match, which
      // outranks a match deeper in the record.
      const matches = new Map<string, { matchedIn: string[]; snippet?: string }>();
      if (query) {
        results = results
          .map(task => ({ task, ...matchTask(task, query, record) }))
          .filter(item => item.score > 0)
          .sort((a, b) => b.score - a.score)
          .map(item => {
            if (record) matches.set(item.task.id, { matchedIn: item.matchedIn, snippet: item.snippet });
            return item.task;
          });
      }

      // Capture total before limiting
      const totalMatches = results.length;

      // Apply limit
      results = results.slice(0, limit);

      return {
        tasks: detail === 'full'
          ? results.map(task => ({
              ...task,
              implementationPlan: servedPlan(task.implementationPlan),
              ...(task.priorAttempt ? { priorAttempt: servedPriorAttempt(task.priorAttempt) } : {}),
            }))
          : results.map(task => ({
              ...taskSummary(task, {
                includeDescriptionPreview: true,
                maxDescriptionChars,
                dependsOnUnmet: unmetDependsOn(state, task).length,
              }),
              ...(matches.get(task.id) ?? {}),
            })),
        totalMatches,
        query: queryValue,
        scope: record ? 'record' : 'summary',
        filters,
        detail
      };
    }
  };
}
