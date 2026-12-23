// =============================================================================
// Bounded repair policy — CQ-V05 (task-6be626cf)
// =============================================================================
//
// The plan's "Refresh, repair, or replan" rule as a pure decision: repair a code
// failure inside the approved plan, retry infrastructure in a SEPARATE bounded
// budget, escalate (never loop) on a repeated unchanged failure. No IO, no state;
// acting on a decision (re-dispatching the check, routing the task) is CQ-V12's.

import type { CheckOutcome, CheckRun, DiagnosticReportStatus } from '../types/schema.js';
import { compareReports, type ComparisonSide } from '../toolbox/comparison.js';
import type { DiagnosticReport } from '../toolbox/diagnostics.js';
import { invalidInput } from '../util/errors.js';

export interface RepairPolicy {
  /** Repairs after a failing candidate: N failing candidates have spent N-1. */
  readonly maxCodeRepairs: number;
  /** Re-runs of one candidate after an infrastructure failure or timeout. */
  readonly maxInfraRetries: number;
}

export const DEFAULT_REPAIR_POLICY: RepairPolicy = Object.freeze({ maxCodeRepairs: 3, maxInfraRetries: 2 });

const BUDGET_KEYS = ['maxCodeRepairs', 'maxInfraRetries'] as const;
const MAX_BUDGET = 10;

const got = (value: unknown): string =>
  typeof value === 'string' ? JSON.stringify(value.slice(0, 40)) : value !== null && typeof value === 'object' ? 'an object or array' : String(value);

/**
 * The budgets from `settings.repairPolicy`; absent or null gives the defaults.
 * Fail closed, like resolveDeliveryPolicy: a non-object, an unknown key or
 * anything but an integer 0-10 is an INVALID_INPUT naming the field. Pure.
 */
export function resolveRepairPolicy(settings: { repairPolicy?: unknown } | null | undefined): RepairPolicy {
  const raw = settings?.repairPolicy;
  if (raw === undefined || raw === null) return DEFAULT_REPAIR_POLICY;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidInput('settings.repairPolicy', `must be an object with optional ${BUDGET_KEYS.join(' and ')} (got ${got(raw)})`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(BUDGET_KEYS as readonly string[]).includes(key)) {
      throw invalidInput(`settings.repairPolicy.${key.slice(0, 40)}`, `unknown key; allowed keys are ${BUDGET_KEYS.join(', ')}`);
    }
  }
  const budget = (key: (typeof BUDGET_KEYS)[number]): number => {
    if (!Object.hasOwn(obj, key)) return DEFAULT_REPAIR_POLICY[key];
    const value = obj[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_BUDGET) {
      throw invalidInput(`settings.repairPolicy.${key}`, `must be an integer from 0 to ${MAX_BUDGET} (got ${got(value)})`);
    }
    return value;
  };
  return Object.freeze({ maxCodeRepairs: budget('maxCodeRepairs'), maxInfraRetries: budget('maxInfraRetries') });
}

export type RepairRun = Pick<CheckRun, 'id' | 'candidateId' | 'command' | 'exitCode' | 'outcome' | 'outputTail' | 'planRevision' | 'createdAt'>
  & { readonly reportStatus?: DiagnosticReportStatus };
type Finding = DiagnosticReport['findings'][number];
type ReportSide = ComparisonSide<Finding>;

export interface RepairInput {
  readonly planRevision: number;
  /** Anything but planRevision needs a replan. */
  readonly approvedPlanRevision?: number;
  /** The task's candidates, oldest first (listCandidatesForTask order): the last is current. */
  readonly candidates: readonly { readonly id: string; readonly treeSha: string }[];
  /** The runs of ONE required check; the caller decides which count (for example authenticated only). */
  readonly runs: readonly RepairRun[];
  readonly policy: RepairPolicy;
  readonly unmetPrerequisite?: boolean;
  readonly reports?: {
    current: ReportSide;
    previous?: ReportSide;
    positions: ReadonlyMap<string, { step: number; file: number }>;
  };
}

/** The latest run of the current candidate, for a human who has not opened the log. */
export interface RepairDiagnostics {
  readonly checkRunId: string;
  readonly candidateId: string;
  readonly command: string;
  readonly outcome: CheckOutcome;
  readonly exitCode: number;
  /** Fixed diagnostic text for reports; otherwise the last 20 lines of output, at most 2000 characters. */
  readonly excerpt: string;
  /** Non-passing run ids of this check, newest first, at most 5. */
  readonly logRefs: readonly string[];
}

export type EscalationReason = 'code-repair-budget-exhausted' | 'infra-retry-budget-exhausted' | 'unchanged-candidate' | 'unchanged-failure' | 'non-repairable-outcome';

export type RepairDecision =
  | { readonly action: 'none'; readonly reason: 'passed' | 'awaiting-evidence' }
  | { readonly action: 'repair' | 'retry-infra'; readonly attempt: number; readonly remaining: number; readonly diagnostics: RepairDiagnostics }
  | { readonly action: 'escalate'; readonly reason: EscalationReason; readonly diagnostics: RepairDiagnostics }
  | { readonly action: 'replan'; readonly reason: 'plan-revision-unapproved' };

const EXCERPT_LINES = 20;
const EXCERPT_CHARS = 2000;
const MAX_LOG_REFS = 5;

type Kind = 'passed' | 'code-failure' | 'infra' | 'other';

/** No outcome keeps passedOn's legacy exit-code rule. An outcome that disagrees with its exit code, or is unrecognised, is 'other': never passed, never repairable. */
function classify(run: RepairRun): Kind {
  switch (run.outcome) {
    case undefined: return run.exitCode === 0 ? 'passed' : 'code-failure';
    case 'passed': return run.exitCode === 0 ? 'passed' : 'other';
    case 'code-failure': return run.exitCode !== 0 ? 'code-failure' : 'other';
    case 'infra-failure':
    case 'timeout': return 'infra';
    default: return 'other';
  }
}

const cmp = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);

/** A total order by code unit (createdAt, id, then content), so input order never matters. */
const byAge = (a: RepairRun, b: RepairRun): number =>
  cmp(a.createdAt ?? '', b.createdAt ?? '') || cmp(a.id, b.id) || cmp(a.candidateId, b.candidateId) ||
  cmp(a.exitCode, b.exitCode) || cmp(a.outcome ?? '', b.outcome ?? '') || cmp(a.outputTail, b.outputTail) || cmp(a.command, b.command);

/** This revision's runs (or revision-less legacy ones) on listed candidates, oldest first, one per id. */
function keptRuns({ planRevision, candidates, runs }: RepairInput): RepairRun[] {
  const listed = new Set(candidates.map((c) => c.id));
  const seen = new Set<string>();
  return runs
    .filter((r) => (r.planRevision === undefined || r.planRevision === planRevision) && listed.has(r.candidateId))
    .sort(byAge)
    .filter((r) => !seen.has(r.id) && Boolean(seen.add(r.id)));
}

/** Select the pair before activation reads any report files. Candidate order, not log order, chooses the baseline. */
export function repairHistory(input: RepairInput) {
  const kept = keptRuns(input);
  const current = input.candidates.at(-1);
  const last = kept.filter(r => r.candidateId === current?.id).at(-1);
  // Keep failures charged before the first report. From that marker on,
  // a missing or partial report can neither spend nor refund a repair.
  const firstReport = kept.findIndex(r => r.reportStatus !== undefined);
  const reported = firstReport !== -1;
  const failures = new Map<string, RepairRun>();
  for (const [i, r] of kept.entries()) {
    if (r === last || (reported && i >= firstReport && r.reportStatus !== 'complete')) continue;
    if (classify(r) === 'code-failure') failures.set(r.candidateId, r);
    else if (!reported) failures.delete(r.candidateId);
  }
  if (current && !reported) failures.delete(current.id);
  const prev = input.candidates.filter(c => failures.has(c.id)).at(-1);
  return { kept, current, last, prev, prevRun: prev && failures.get(prev.id), used: failures.size, reported };
}

function excerptOf(tail: string): string {
  const text = tail.trimEnd().split('\n').slice(-EXCERPT_LINES).join('\n').slice(-EXCERPT_CHARS);
  const first = text.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text; // never begin on half a surrogate pair
}

type Reports = NonNullable<RepairInput['reports']>;
const isError = (finding: Finding) => finding.severity === 'error';

/** A nonzero exit may mean the checker itself could not run. Never quote its text. */
function reportProblem({ current: { report }, positions }: Reports): string | undefined {
  if (!report || report.status === 'malformed') return 'Malformed report.';
  const errors = report.findings.filter(isError);
  if (errors.some(f => f.rule === 'tool-unavailable')) return 'Checker unavailable.';
  if (errors.some(f => f.rule === 'tool-failed')) return 'Checker failed.';
  if (report.status !== 'complete') return 'Incomplete report.';
  if (!report.coverage?.checked) return 'Nothing checked.';
  if (report.coverage.skipped) return 'Skipped items.';
  if (!errors.length) return 'No error findings.';
  if (errors.some(f => !f.path || !positions.has(f.path))) return 'Ambiguous scope: error outside approved repair files.';
}

/** Without a prior run the baseline is unknown, not a clean run. Only daemon fingerprints and numeric hints leave here. */
function errorDelta({ current, previous, positions }: Reports) {
  const delta = compareReports(previous ?? { identity: null, report: null, exitCode: null }, current);
  const added = delta.new.filter(isError);
  const unchanged = delta.unchanged.map(pair => pair.candidate).filter(isError);
  const resolved = delta.resolved.filter(isError).length;
  const unknown = delta.unknown.candidate.filter(isError);
  const unknownBase = delta.unknown.base.filter(isError).length;
  const counts = `Errors: new=${added.length} unchanged=${unchanged.length} resolved=${resolved} unknown=${unknown.length}` +
    (unknownBase ? ` baseline-unknown=${unknownBase}` : '');
  const hints = [...added, ...unknown, ...unchanged].slice(0, 3).map(({ fingerprint, path, range }) => {
    const at = path && positions.get(path);
    const file = at ? ` step=${at.step} file=${at.file}` : '';
    return fingerprint + file + (range ? ` line=${range.startLine}` : '');
  });
  return { gaps: delta.gaps.length > 0, changed: added.length > 0 || resolved > 0, text: [counts, ...hints].join('\n') };
}

function diagnose(run: RepairRun, kept: readonly RepairRun[], excerpt = excerptOf(run.outputTail)): RepairDiagnostics {
  return {
    checkRunId: run.id,
    candidateId: run.candidateId,
    command: run.command,
    outcome: run.outcome ?? (run.exitCode === 0 ? 'passed' : 'code-failure'),
    exitCode: run.exitCode,
    excerpt,
    logRefs: kept.filter((r) => classify(r) !== 'passed').map((r) => r.id).reverse().slice(0, MAX_LOG_REFS),
  };
}

/**
 * The one next move for the current candidate, from ONE check's runs. Only a run
 * on the current candidate counts, and runs of another plan revision are ignored,
 * so a replan starts a fresh budget. Code and infra failures spend separate
 * budgets: N failing candidates have used N-1 repairs; infra retries are counted
 * on the current candidate alone. A repeated failure or unchanged tree escalates
 * at once, as does any outcome that is neither a pass nor repairable. Pure.
 */
export function decideRepair(input: RepairInput, history?: ReturnType<typeof repairHistory>): RepairDecision {
  const { policy, reports } = input;
  if (input.approvedPlanRevision !== input.planRevision) return { action: 'replan', reason: 'plan-revision-unapproved' };
  const { kept, current, last, prev, prevRun, used, reported } = history ?? repairHistory(input);
  if (!current || !last) return { action: 'none', reason: 'awaiting-evidence' };

  const kind = classify(last);
  if (kind === 'passed') return { action: 'none', reason: 'passed' };
  const delta = reports && errorDelta(reports);
  const diagnostics = (why: string) => {
    if (delta) return diagnose(last, kept, `${why}\n${delta.text}`.slice(0, EXCERPT_CHARS));
    return diagnose(last, kept, input.unmetPrerequisite || reported ? why : undefined);
  };
  const escalate = (reason: EscalationReason, why: string = reason): RepairDecision =>
    ({ action: 'escalate', reason, diagnostics: diagnostics(why) });
  const spend = (action: 'repair' | 'retry-infra', spent: number, max: number, exhausted: EscalationReason): RepairDecision => {
    if (spent >= max) return escalate(exhausted);
    const why = action === 'repair' ? 'Code errors in approved files.' : 'Runner interrupted.';
    return { action, attempt: spent + 1, remaining: max - spent - 1, diagnostics: diagnostics(why) };
  };

  if (input.unmetPrerequisite) return escalate('non-repairable-outcome', 'Unmet prerequisite.');
  if (kind === 'other') return escalate('non-repairable-outcome');
  if (kind === 'infra') {
    const infraRuns = kept.filter(r => r.candidateId === current.id && classify(r) === 'infra').length;
    return spend('retry-infra', infraRuns - 1, policy.maxInfraRetries, 'infra-retry-budget-exhausted');
  }
  const problem = reports?.current.report && reportProblem(reports);
  if (problem) return escalate('non-repairable-outcome', problem);
  if (prev && prev.treeSha === current.treeSha) return escalate('unchanged-candidate');
  if (prevRun && delta?.gaps) return escalate('non-repairable-outcome', 'Incomparable reports.');
  if (reported && !reports?.current.report) return escalate('non-repairable-outcome', 'Missing report.');
  if (prevRun) {
    const repeated = delta ? !delta.changed : prevRun.exitCode === last.exitCode && prevRun.outputTail === last.outputTail;
    if (repeated) return escalate('unchanged-failure');
  }
  return spend('repair', used, policy.maxCodeRepairs, 'code-repair-budget-exhausted');
}
