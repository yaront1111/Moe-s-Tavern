import type { StateManager } from '../state/StateManager.js';
import { parseExcellenceSources, readExcellenceReport } from '../toolbox/excellenceReport.js';
import { fields, integer, oneOf, text } from '../toolbox/manifest.js';
import { invalidState } from '../util/errors.js';
import { generateId } from '../util/ids.js';

const DEFAULT_BATCHES = 16;

interface Lease {
  ids: string[];
  maxBatches: number;
  batchesUsed: number;
  report: Awaited<ReturnType<typeof readExcellenceReport>>;
  unavailable: boolean;
  controller: AbortController;
  pending?: boolean;
  timer?: NodeJS.Timeout;
  unsubscribe?: () => void;
}

function parseControl(message: unknown) {
  const { payload } = fields('EXCELLENCE', message, ['type', 'payload']);
  const raw = fields('payload', payload, ['action', 'ifRevision', 'maxBatches', 'invocationIds']);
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
  return { action, ifRevision, maxBatches, ids: parseExcellenceSources(raw.invocationIds) };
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

  private enable(ids: string[], maxBatches: number): void {
    this.reset();
    const lease: Lease = { ids, maxBatches, batchesUsed: 0, report: null, unavailable: false,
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
      report = await readExcellenceReport(this.state, lease.ids, lease.controller.signal);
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
    const request = parseControl(message);
    this.syncProject();
    if (!this.state.project) throw invalidState('Project', 'missing', 'loaded');
    if (request.action !== 'status' && request.ifRevision === this.revision) {
      if (request.action === 'stop') {
        if (this.lease) this.reset();
      } else if (!this.lease || request.action === 'restart') {
        this.enable(request.ids, request.maxBatches);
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
