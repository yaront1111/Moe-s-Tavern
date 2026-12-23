import { hash } from 'node:crypto';
import type { StateManager } from '../state/StateManager.js';
import { validateBooleanValue } from '../state/validators.js';
import { parseExcellenceSources, readExcellenceReport } from '../toolbox/excellenceReport.js';
import { fields, integer, list, oneOf, text } from '../toolbox/manifest.js';
import { invalidInput, invalidState } from '../util/errors.js';
import { generateId } from '../util/ids.js';
import { absoluteProjectPath, isSameProjectPath } from '../util/projectPath.js';
import { validateEntityId } from '../util/sanitize.js';

const DEFAULT_BATCHES = 16;
const MAX_PROPOSALS = 8;

type Batch = NonNullable<Awaited<ReturnType<typeof readExcellenceReport>>>;

function summarize(state: StateManager, report: Batch, usage: Lease['usage']) {
  const projectId = state.project?.id;
  if (!projectId) return null;
  // The reader already counts distinct invocations and ranks one group per pinned signature.
  const repeated = report.groups.filter(group => group.invocationCount >= 2);
  const proposals = repeated.slice(0, MAX_PROPOSALS).map(source => {
    const key = JSON.stringify([projectId, source.identity, source.severity, source.fingerprint]);
    const toolId = 'exc-' + hash('sha256', key).slice(0, 60);
    return {
      toolId, version: '1.0.0', source,
      diagnostic: 'Read a scoped findings export on demand. Flag the exact identity, severity and fingerprint once. Never write.',
      expectedBenefit: 'Reduce repeat triage of this pattern.',
      tests: 'Protected check H: node tests/excellence/H.mjs. Use all 64 hex digits of the implemented tool identity, '
        + 'not the proposal id. Verify pinned bytes, one hit for matching duplicates, zero for unrelated input.',
      review: 'Human intake, independent QA, then project owner approval for the exact tool identity with reviewTaskId.',
      rollback: 'Disable ' + toolId + '.',
    };
  });
  return { ...report, proposals, proposalsTruncated: repeated.length > MAX_PROPOSALS, hotSpots: hotSpots(state, usage) };
}

/** Operator projection of analyze-usage --json: summary.coverageComplete and wholeTasks[].usage.totalTokens. */
export interface ExcellenceUsage {
  project: string;
  coverageComplete: boolean;
  rows: { taskId: string; observedTokens: number | null; unknownRecords: number }[];
}

interface Lease {
  ids: string[];
  usage?: Omit<ExcellenceUsage, 'project'>;
  maxBatches: number;
  batchesUsed: number;
  report: ReturnType<typeof summarize>;
  unavailable: boolean;
  controller: AbortController;
  pending?: boolean;
  timer?: NodeJS.Timeout;
  unsubscribe?: () => void;
}

type Count = { taskId: string; count: number };

function keepTopFive<T extends { taskId: string }>(rows: T[], score: (row: T) => number) {
  rows.sort((a, b) => score(b) - score(a) || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  if (rows.length > 5) rows.length = 5;
  return rows;
}

function addCount(rows: Count[], taskId: string, count = 0, minimum = 1) {
  if (!Number.isSafeInteger(count) || count < minimum) return;
  rows.push({ taskId, count });
  keepTopFive(rows, row => row.count);
}

function hotSpots(state: StateManager, usage: Lease['usage']) {
  const searchTasks: Count[] = [], chatSearch: Count[] = [], rejects: Count[] = [], reopens: Count[] = [];
  for (const [taskId, task] of state.tasks) {
    if (task.id !== taskId) continue;
    try { validateEntityId(taskId); } catch { continue; }
    // Tool names count calls, not identical queries. Rejections and reopens can overlap.
    const calls = task.metrics?.agentToolBreakdown;
    addCount(searchTasks, taskId, calls?.['moe.search_tasks'], 2);
    addCount(chatSearch, taskId, calls?.['moe.chat_search'], 2);
    addCount(rejects, taskId, task.metrics?.rejectCount);
    addCount(reopens, taskId, task.reopenCount);
  }
  const counts = { searchTasks, chatSearch, rejects, reopens };
  if (!usage) return { ...counts, usage: null };
  // Unknown totals are not rankable. A measured zero is.
  const observed = usage.rows.flatMap(({ taskId, observedTokens, unknownRecords }) =>
    observedTokens === null || state.getTask(taskId)?.id !== taskId ? [] : [{ taskId, observedTokens, unknownRecords }]);
  return { ...counts, usage: {
    source: 'operator-reported', coverageComplete: usage.coverageComplete,
    rows: keepTopFive(observed, row => row.observedTokens),
  } };
}

function parseUsage(state: StateManager, value: unknown): Lease['usage'] {
  if (value === undefined) return;
  const raw = fields('usage', value, ['project', 'coverageComplete', 'rows']);
  const project = text('usage.project', raw.project, /^[^\0\r\n]{1,4096}$/);
  if (absoluteProjectPath(project) !== project || !isSameProjectPath(project, state.projectPath)) {
    throw invalidInput('usage.project', 'expected the absolute path of this project');
  }
  const coverageComplete = validateBooleanValue(raw.coverageComplete, 'usage.coverageComplete');
  const seen = new Set<string>();
  const rows = list('usage.rows', raw.rows, 0, 32, (at, item) => {
    const row = fields(at, item, ['taskId', 'observedTokens', 'unknownRecords']);
    const taskId = validateEntityId(row.taskId, 'taskId');
    if (state.getTask(taskId)?.id !== taskId || seen.has(taskId)) throw invalidInput(at, 'expected distinct current tasks');
    seen.add(taskId);
    return {
      taskId,
      observedTokens: row.observedTokens === null ? null : integer('observedTokens', row.observedTokens, 0, Number.MAX_SAFE_INTEGER),
      unknownRecords: integer('unknownRecords', row.unknownRecords, 0, Number.MAX_SAFE_INTEGER),
    };
  });
  return { coverageComplete, rows };
}

function parseControl(state: StateManager, message: unknown) {
  const { payload } = fields('EXCELLENCE', message, ['type', 'payload']);
  const raw = fields('payload', payload, ['action', 'ifRevision', 'maxBatches', 'invocationIds', 'usage']);
  const action = oneOf('action', raw.action, ['status', 'start', 'stop', 'restart']);
  if (action === 'status') {
    fields('status', raw, ['action']);
    return { action };
  }
  const ifRevision = text('ifRevision', raw.ifRevision, /\S/);
  if (action === 'stop') {
    fields('stop', raw, ['action', 'ifRevision']);
    return { action, ifRevision };
  }
  const maxBatches = raw.maxBatches === undefined ? DEFAULT_BATCHES : integer('maxBatches', raw.maxBatches, 1, 32);
  return { action, ifRevision, maxBatches, ids: parseExcellenceSources(raw.invocationIds), usage: parseUsage(state, raw.usage) };
}

/** One in-memory observer per project server. Neither a worker nor a task-owned resource. */
export class Excellence {
  private revision = generateId('excellence');
  private projectId?: string;
  private rootPath?: string;
  private lease?: Lease;
  // A cancelled read can still be settling. Never overlap it, even on restart.
  private reading = false;

  constructor(private readonly state: StateManager) {
    this.projectId = state.project?.id;
    this.rootPath = state.project?.rootPath;
  }

  syncProject(): void {
    const project = this.state.project;
    if (project?.id === this.projectId && project?.rootPath === this.rootPath) return;
    this.projectId = project?.id;
    this.rootPath = project?.rootPath;
    this.reset();
  }

  reset(): void {
    const old = this.lease;
    this.lease = undefined;
    this.revision = generateId('excellence');
    old?.unsubscribe?.();
    clearTimeout(old?.timer);
    old?.controller.abort();
  }

  private enable(ids: string[], maxBatches: number, usage: Lease['usage']): void {
    this.reset();
    const lease: Lease = { ids, usage, maxBatches, batchesUsed: 0, report: null, unavailable: false,
      controller: new AbortController() };
    this.lease = lease;
    lease.unsubscribe = this.state.subscribe(({ type }) => {
      this.syncProject();
      if (type === 'TASK_CREATED' || type === 'TASK_UPDATED' || type === 'TASK_DELETED') this.queue(lease);
    });
    this.queue(lease);
  }

  private queue(lease: Lease): void {
    if (this.lease !== lease || lease.timer || lease.batchesUsed === lease.maxBatches) return;
    if (this.reading) {
      lease.pending = true;
      return;
    }
    lease.timer = this.state.detachFromMutexContext(() =>
      setTimeout(() => { void this.analyze(lease); }, 150).unref());
  }

  private async analyze(lease: Lease): Promise<void> {
    this.syncProject();
    if (this.lease !== lease) return;
    lease.timer = undefined;
    this.reading = true;
    if (++lease.batchesUsed === lease.maxBatches) {
      lease.unsubscribe?.();
      lease.unsubscribe = undefined;
    }
    let report: Lease['report'];
    try {
      const batch = await readExcellenceReport(this.state, lease.ids, lease.controller.signal);
      report = batch && this.lease === lease ? summarize(this.state, batch, lease.usage) : null;
    } catch {
      report = null; // Spend the batch, but never expose a failure message or retry it.
    }
    this.reading = false;
    this.syncProject();
    if (this.lease === lease) {
      lease.report = report;
      lease.unavailable = report === null;
    }
    if (this.lease?.pending) {
      this.lease.pending = false;
      this.queue(this.lease);
    }
  }

  control(message: unknown) {
    const request = parseControl(this.state, message);
    this.syncProject();
    if (!this.state.project) throw invalidState('Project', 'missing', 'loaded');
    if (request.action !== 'status' && request.ifRevision === this.revision) {
      if (request.action === 'stop') {
        if (this.lease) this.reset();
      } else if (!this.lease || request.action === 'restart') {
        this.enable(request.ids, request.maxBatches, request.usage);
      }
    }
    const { maxBatches = DEFAULT_BATCHES, batchesUsed = 0, report = null, unavailable = false } = this.lease ?? {};
    return {
      role: 'excellence', revision: this.revision,
      status: !this.lease ? 'stopped' : batchesUsed === maxBatches ? 'exhausted' : 'running',
      budget: { maxBatches, batchesUsed, maxModelCalls: 0 }, report, unavailable,
    };
  }
}
