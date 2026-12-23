import type { StateManager } from '../state/StateManager.js';
import { invalidInput, invalidState } from '../util/errors.js';
import { computeMetricsAggregate } from '../util/metrics.js';
import type { DiagnosticReport } from './diagnostics.js';
import { readToolInvocation } from './invocation.js';
import { text } from './manifest.js';

export function parseExcellenceSources(raw?: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw invalidInput('invocationIds', 'expected an array');
  const size = raw.length;
  // Only own data slots and the array length: no seat metadata, inherited ids or getters.
  if (size > 8 || Reflect.ownKeys(raw).length !== size + 1) {
    throw invalidInput('invocationIds', 'expected a dense array of at most 8 ids');
  }
  const ids: string[] = [];
  for (let i = 0; i < size; i++) {
    const id = text(`invocationIds[${i}]`, Object.getOwnPropertyDescriptor(raw, i)?.value, /^inv-[0-9a-f]{32}$/);
    if (ids.includes(id)) throw invalidInput('invocationIds', 'duplicate id');
    ids.push(id);
  }
  return ids;
}

function boardSummary(state: StateManager) {
  const metrics = computeMetricsAggregate([...state.tasks.values()]);
  const board = {
    taskCount: metrics.taskCount,
    doneCount: metrics.doneCount,
    avgWallClockMs: metrics.avgWallClockMs,
    firstPassApprovalPct: metrics.firstPassApprovalPct,
    avgReopenCount: metrics.avgReopenCount,
    totalRejectCount: metrics.totalRejectCount,
    totalExecutedStepCount: metrics.totalExecutedStepCount,
    totalToolCalls: metrics.totalToolCalls,
  };
  if (!Object.values(board).every(Number.isFinite)) throw invalidState('Board metrics', 'invalid', 'finite numbers');
  return board;
}

const MAX_GROUPS = 32;
type Finding = Pick<DiagnosticReport['findings'][number], 'severity' | 'fingerprint'>;
type Group = Finding & { identity: string; invocationCount: number };

function countInvocation(groups: Map<string, Group>, identity: string, findings: Finding[]) {
  const seen = new Set<string>();
  for (const { severity, fingerprint } of findings) {
    const key = JSON.stringify([identity, severity, fingerprint]);
    if (seen.has(key)) continue;
    seen.add(key);
    const group = groups.get(key);
    if (group) group.invocationCount++;
    else groups.set(key, { identity, severity, fingerprint, invocationCount: 1 });
  }
}

/** One advisory batch. Only EX-06 can decide which ids belong to this project and policy. */
export async function readExcellenceReport(state: StateManager, ids: unknown, signal: AbortSignal) {
  if (signal.aborted) return null;
  const sources = parseExcellenceSources(ids);
  const board = boardSummary(state);
  const groups = new Map<string, Group>();
  const runtimes: { identity: string; durationMs: number | null }[] = [];
  let truncated = false;
  for (const invocationId of sources) {
    if (signal.aborted) return null;
    let result;
    try {
      result = await readToolInvocation(state, { scope: 'project', invocationId });
    } catch {
      result = null;
    }
    if (signal.aborted) return null;
    if (!result?.report) continue;
    const { report } = result;
    // EX-06 can clip the reference list even when the underlying report is complete.
    if (report.findingCount > report.findings.length) {
      truncated = true;
      continue;
    }
    if (result.outcome !== 'completed' || report.status !== 'complete'
      || !report.coverage || report.coverage.checked <= 0 || report.coverage.skipped !== 0) continue;
    const { identity, startedAt, finishedAt } = result;
    if (typeof identity !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(identity)) continue;
    const durationMs = Number.isSafeInteger(startedAt) && startedAt >= 0
      && finishedAt !== undefined && Number.isSafeInteger(finishedAt) && finishedAt >= startedAt
      ? finishedAt - startedAt : null;
    runtimes.push({ identity, durationMs });
    countInvocation(groups, identity, report.findings);
  }
  const complete = runtimes.length;
  const coverage = { selected: sources.length, complete, unavailable: sources.length - complete };
  const ranked = [...groups].sort(([left, a], [right, b]) =>
    b.invocationCount - a.invocationCount || (left < right ? -1 : left > right ? 1 : 0));
  return signal.aborted ? null : {
    board, coverage, runtimes, groups: ranked.slice(0, MAX_GROUPS).map(([, group]) => group),
    truncated: truncated || groups.size > MAX_GROUPS,
  };
}
