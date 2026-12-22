/** Comparisons are advisory. A comparison with gaps is never green. */
import { getCandidate } from '../state/candidateStore.js';
import { getCheckDispatch, getCheckReport } from '../state/checkObservationStore.js';
import type { StateManager } from '../state/StateManager.js';
import type { CheckRun } from '../types/schema.js';
import type { DiagnosticReport } from './diagnostics.js';

type Finding = Pick<DiagnosticReport['findings'][number], 'fingerprint' | 'severity'>;
export interface ComparisonSide<F extends Finding> {
  identity: string | null;
  exitCode: number | null;
  report: Pick<DiagnosticReport, 'status' | 'coverage'> & { findings: readonly F[] } | null;
}

function recordGaps(side: ComparisonSide<Finding>, label: string, gaps: string[]): boolean {
  const before = gaps.length;
  const { report, exitCode } = side;
  if (!report) gaps.push(`${label}: report missing`);
  else {
    if (report.status !== 'complete') gaps.push(`${label}: report not complete`);
    if (!report.coverage?.checked) gaps.push(`${label}: nothing checked`);
    if (report.coverage?.skipped) gaps.push(`${label}: items skipped`);
  }
  if (exitCode !== null && exitCode !== 0 && !report?.findings.some(f => f.severity === 'error'))
    gaps.push(`${label}: nonzero exit without an error finding`);
  return gaps.length !== before;
}

const keyOf = (f: Finding) => `${f.severity}:${f.fingerprint}`;

export function compareReports<F extends Finding>(base: ComparisonSide<F>, candidate: ComparisonSide<F>) {
  const gaps: string[] = [];
  const coverage = { base: base.report?.coverage ?? null, candidate: candidate.report?.coverage ?? null };
  const basePartial = recordGaps(base, 'base', gaps), candidatePartial = recordGaps(candidate, 'candidate', gaps);
  const narrower = coverage.base && coverage.candidate && coverage.candidate.checked < coverage.base.checked;
  if (narrower) gaps.push('candidate: checked fewer items than base');
  const before = base.report?.findings ?? [], after = candidate.report?.findings ?? [];
  const result = { gaps, coverage, new: [] as F[], unchanged: [] as { base: F; candidate: F }[], resolved: [] as F[],
    unknown: { base: [] as F[], candidate: [] as F[] } };
  if (base.identity === null || candidate.identity === null || base.identity !== candidate.identity) {
    gaps.push('comparison identity missing or different');
    return { ...result, unknown: { base: [...before], candidate: [...after] } };
  }

  // Stack indices in reverse order so duplicates consume the earliest copy in the base.
  const buckets = new Map<string, number[]>();
  for (let i = before.length - 1; i >= 0; i--) {
    const key = keyOf(before[i]);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(i);
    else buckets.set(key, [i]);
  }
  const matched = new Set<number>();
  for (const finding of after) {
    const i = buckets.get(keyOf(finding))?.pop();
    if (i === undefined) (basePartial ? result.unknown.candidate : result.new).push(finding);
    else {
      matched.add(i);
      result.unchanged.push({ base: before[i], candidate: finding });
    }
  }
  const unmatched = candidatePartial || narrower ? result.unknown.base : result.resolved;
  before.forEach((finding, i) => { if (!matched.has(i)) unmatched.push(finding); });
  return result;
}

export function checkRunSide(state: StateManager, run: CheckRun): ComparisonSide<DiagnosticReport['findings'][number]> {
  const report = getCheckReport(state, run);
  const dispatch = report?.tool && run.dispatchId ? getCheckDispatch(state, run.dispatchId) : null;
  const entries = dispatch ? getCandidate(state, dispatch.candidateId)?.protectedEntries : undefined;
  const identity = report?.tool && dispatch && run.environment && Array.isArray(entries)
    ? JSON.stringify(['check', report.tool, run.command, dispatch.checkId ?? null, run.environment, entries]) : null;
  return { identity, report, exitCode: run.exitCode };
}

// The stored EX-06 receipt keeps all findings. A bounded projection can also carry findingCount.
type InvocationReceipt = {
  key: { identity: string; argsDigest: string };
  result?: { environment?: string | null; exitCode?: number | null;
    report?: (NonNullable<ComparisonSide<Finding>['report']> & { findingCount?: number }) | null };
};

export function invocationSide({ key, result }: InvocationReceipt): ComparisonSide<Finding> {
  const identity = result?.environment ? JSON.stringify(['invocation', key.identity, key.argsDigest, result.environment]) : null;
  const report = result?.report ?? null;
  const cut = report?.findingCount !== undefined && report.findingCount > report.findings.length;
  return { identity, exitCode: result?.exitCode ?? null, report: cut ? { ...report, status: 'incomplete' } : report };
}
