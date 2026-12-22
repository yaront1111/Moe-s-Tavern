import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAttempt } from '../state/attemptStore.js';
import { recordCandidate, type RecordCandidateParams } from '../state/candidateStore.js';
import { recordCheckDispatch, recordCheckObservation } from '../state/checkObservationStore.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { checkRunSide, compareReports, invocationSide, type ComparisonSide } from './comparison.js';
import { parseDiagnosticReport } from './diagnostics.js';

const coverage = { total: 2, checked: 2, skipped: 0 };
const diagnostic = { rule: 'lint', severity: 'warning', path: 'src/a.ts', symbol: 'fn', message: 'existing' };
const reportJson = (findings: object[], tool = 'lint') => JSON.stringify({ moeReport: 1, tool, complete: true, coverage, findings });
const finding = { fingerprint: 'existing', severity: 'warning' } as const;
const extra = { fingerprint: 'extra', severity: 'error' } as const;
type FixtureFinding = { fingerprint: string; severity: 'error' | 'warning' };
const side = (findings: readonly FixtureFinding[] = []) => ({
  identity: 'lint-config', exitCode: 0, report: { status: 'complete' as const, coverage, findings },
});

it('matches shifted diagnostics and keeps new errors outside the edit and resolved findings visible', () => {
  const base = parseDiagnosticReport(reportJson([
    { ...diagnostic, range: { startLine: 2 } }, { ...diagnostic, message: 'obsolete' },
  ]), true);
  const candidate = parseDiagnosticReport(reportJson([
    { ...diagnostic, range: { startLine: 7 } }, { ...diagnostic, severity: 'error', path: 'src/untouched.ts' },
  ]), true);
  expect(compareReports({ ...side(), report: base }, { ...side(), exitCode: 1, report: candidate })).toEqual({
    gaps: [], coverage: { base: coverage, candidate: coverage }, new: [candidate.findings[1]],
    unchanged: [{ base: base.findings[0], candidate: candidate.findings[0] }], resolved: [base.findings[1]],
    unknown: { base: [], candidate: [] },
  });
});

it('matches by count and severity, keeping the original finding objects', () => {
  const copies = [1, 2, 3].map(line => ({ ...finding, line }));
  const raised = { ...copies[1], severity: 'error' } as const;
  const result = compareReports(side(copies.slice(0, 2)), side([copies[2], copies[0], copies[1], raised]));
  expect(result.unchanged).toEqual([{ base: copies[0], candidate: copies[2] }, { base: copies[1], candidate: copies[0] }]);
  expect(result.new).toEqual([copies[1], raised]);
  expect(result.resolved).toEqual([]);
});

it.each<[string, Partial<ComparisonSide<FixtureFinding>>]>([
  ['report missing', { report: null }],
  ['report not complete', { report: { ...side([finding]).report, status: 'incomplete' } }],
  ['nothing checked', { report: { ...side([finding]).report, coverage: { total: 0, checked: 0, skipped: 0 } } }],
  ['items skipped', { report: { ...side([finding]).report, coverage: { ...coverage, total: 3, skipped: 1 } } }],
  ['nonzero exit without an error finding', { exitCode: 1 }],
])('marks each side partial for %s', (reason, override) => {
  const partial = { ...side([finding]), ...override };
  const complete = { ...side([finding, extra]), exitCode: 1 };
  const fromPartial = compareReports(partial, complete);
  const toPartial = compareReports(complete, partial);
  const matching = override.report === null ? [] : [{ base: finding, candidate: finding }];
  expect(fromPartial).toMatchObject({ gaps: expect.arrayContaining([`base: ${reason}`]), new: [], unchanged: matching,
    unknown: { candidate: override.report === null ? [finding, extra] : [extra] } });
  expect(toPartial).toMatchObject({ gaps: expect.arrayContaining([`candidate: ${reason}`]), resolved: [], unchanged: matching,
    unknown: { base: override.report === null ? [finding, extra] : [extra] } });
});

it('does not resolve findings when the candidate checked fewer items', () => {
  const less = { total: 1, checked: 1, skipped: 0 };
  expect(compareReports(side([finding]), { ...side(), report: { ...side().report, coverage: less } })).toMatchObject({
    gaps: ['candidate: checked fewer items than base'], coverage: { base: coverage, candidate: less },
    resolved: [], unknown: { base: [finding], candidate: [] },
  });
});

it('has no gaps for two clean reports', () => {
  expect(compareReports(side(), side())).toEqual({ gaps: [], coverage: { base: coverage, candidate: coverage },
    new: [], unchanged: [], resolved: [], unknown: { base: [], candidate: [] } });
});

function expectUnknown<F extends { fingerprint: string; severity: 'error' | 'warning' | 'info' }>(
  base: ComparisonSide<F>, candidate: ComparisonSide<F>,
) {
  expect(compareReports(base, candidate)).toMatchObject({
    gaps: expect.arrayContaining(['comparison identity missing or different']), new: [], unchanged: [], resolved: [],
    unknown: { base: base.report?.findings ?? [], candidate: candidate.report?.findings ?? [] },
  });
}

describe('stored check observations', () => {
  const h = new ToolTestHarness();
  const owner = { taskId: 'task-1', attemptId: 'attempt-1' };
  const runner = { runnerId: 'runner-1' };
  const config = { path: 'lint.json', oid: 'a'.repeat(40) };
  const defaults = { command: 'npm test', checkId: 'lint', environment: 'image-build-1', tool: 'lint', protectedEntries: [config] };
  type Options = Partial<Omit<typeof defaults, 'protectedEntries'> & Pick<RecordCandidateParams, 'protectedEntries'>>;

  beforeEach(async () => {
    h.init();
    h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
    h.createEpic();
    h.createTask({ id: owner.taskId, status: 'WORKING', assignedWorkerId: 'w', planRevision: 1, approvedPlanRevision: 1 });
    await h.state.load();
    await openAttempt(h.state, { id: owner.attemptId, taskId: owner.taskId, workerId: 'w', runnerId: runner.runnerId, workspace: h.testDir });
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => { vi.useRealTimers(); h.state.clearEmitter(); h.cleanup(); });

  async function observe(seq: 1 | 2, override: Options = {}) {
    vi.setSystemTime(new Date(2099, 0, 1, 0, 0, 0, seq));
    const { protectedEntries, command, checkId, environment, tool } = { ...defaults, ...override };
    const { candidate } = await recordCandidate(h.state, { ...owner, baseRevision: 'c'.repeat(40),
      treeSha: String(seq).repeat(40), deliveryTarget: 'main', protectedEntries });
    const { dispatch } = await recordCheckDispatch(h.state, runner, { taskId: owner.taskId, candidateId: candidate.id,
      planRevision: 1, command, checkId, environment });
    const { checkRun } = await recordCheckObservation(h.state, runner, { id: `check-${seq}`, dispatchId: dispatch.id,
      environment, exitCode: 0, outputTail: '', outcome: 'passed', report: reportJson([diagnostic], tool) });
    return checkRun;
  }

  it('compares observations across candidate trees when the check and config are the same', async () => {
    const base = await observe(1), candidate = await observe(2);
    const result = compareReports(checkRunSide(h.state, base), checkRunSide(h.state, candidate));
    expect(result).toMatchObject({ gaps: [], unchanged: [{ base: diagnostic, candidate: diagnostic }] });
  });

  it.each([
    ['environment', { environment: 'image-build-2' }], ['command', { command: 'npm run lint' }],
    ['check id', { checkId: 'lint-other' }], ['report tool', { tool: 'lint-other' }],
    ['config oid', { protectedEntries: [{ ...config, oid: 'b'.repeat(40) }] }],
    ['absent protected entries', { protectedEntries: undefined }],
  ] satisfies [string, Options][])('does not classify observations with different %s', async (_name, change) => {
    const base = await observe(1), candidate = await observe(2, change);
    expectUnknown(checkRunSide(h.state, base), checkRunSide(h.state, candidate));
  });

  it('does not compare an edited run against the real one', async () => {
    const run = await observe(1);
    const edited = checkRunSide(h.state, { ...run, outputTail: 'edited' });
    expect(edited).toMatchObject({ identity: null, report: null });
    expectUnknown(checkRunSide(h.state, run), edited);
  });
});

const receiptKey = { identity: 'tool-v1', argsDigest: 'args-1' };
const invocationResult = { environment: 'image-build-1', exitCode: 0, report: side([finding]).report };
const receipt = { key: receiptKey, result: invocationResult };

it('compares invocation receipts with the same pinned inputs', () => {
  expect(compareReports(invocationSide(receipt), invocationSide(receipt))).toMatchObject({
    gaps: [], unchanged: [{ base: finding, candidate: finding }],
  });
});

it.each([
  ['tool version', { ...receipt, key: { ...receiptKey, identity: 'tool-v2' } }],
  ['arguments', { ...receipt, key: { ...receiptKey, argsDigest: 'args-2' } }],
  ['environment', { ...receipt, result: { ...invocationResult, environment: 'image-build-2' } }],
  ['missing environment', { ...receipt, result: { ...invocationResult, environment: null } }],
] as const)('does not compare receipts with different %s', (_name, changed) => {
  expectUnknown(invocationSide(receipt), invocationSide(changed));
});

it('does not resolve a diagnostic omitted from a cut receipt', () => {
  const full = invocationSide({ ...receipt, result: { ...invocationResult, report: side([finding, extra]).report } });
  const cut = invocationSide({ ...receipt, result: { ...invocationResult, report: { ...invocationResult.report, findingCount: 2 } } });
  expect(compareReports(full, cut)).toMatchObject({ gaps: ['candidate: report not complete'], resolved: [],
    unchanged: [{ base: finding, candidate: finding }], unknown: { base: [extra], candidate: [] } });
});
