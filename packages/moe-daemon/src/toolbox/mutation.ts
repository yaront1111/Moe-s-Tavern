/** Advisory executor adapter. EX-06 admits the job and supplies its request's candidateId. */
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readRepositorySource, SOURCE_LIMITS } from '../context/repositorySource.js';
import { currentAttempt } from '../state/attemptStore.js';
import { listCandidatesForTask, REVISION_RE } from '../state/candidateStore.js';
import type { StateManager } from '../state/StateManager.js';
import { requirePlainObject } from '../state/validators.js';
import { openProjectGit } from '../util/cachedPlanPaths.js';
import { MAX_REPORT_BYTES, parseDiagnosticReport, type DiagnosticReport } from './diagnostics.js';
import { OUTCOMES } from './host.js';
import type { ToolExecution, ToolExecutionResult, ToolExecutor } from './invocation.js';
import { fields, integer, list, oneOf, projectPath, refuseRepeatedKeys, text } from './manifest.js';

function binding(state: StateManager, candidateId: string, { owner, candidateTree, workspace, pin, projectPath, environments }: ToolExecution) {
  assert(owner && candidateTree && environments.length && pin.projectId === state.project?.id && projectPath === state.projectPath);
  const attempt = currentAttempt(state, owner.taskId), candidate = listCandidatesForTask(state, owner.taskId).at(-1);
  assert(attempt?.phase === 'running' && attempt.id === owner.attemptId && attempt.generation === owner.generation);
  assert(attempt.workspace === workspace && candidate?.id === candidateId && candidate.taskId === owner.taskId);
  assert(candidate.attemptId === attempt.id && candidate.treeSha === candidateTree && REVISION_RE.test(candidateTree));
  return candidate;
}

async function changedLine({ pin: { tool }, args, workspace, commit, candidateTree }: ToolExecution, base: string) {
  assert(tool.id === 'stryker' && tool.entry.runtime === 'node' && !tool.args.length && !tool.configs.length);
  assert(tool.outcomes.join() === 'diagnostics' && tool.triggers.join() === 'on-demand' && !tool.scope.write.length);
  assert(tool.arguments.map(a => a.name + ':' + a.type).join() === 'line:integer,target:path');
  fields('args', args, ['target', 'line']);
  const target = projectPath('target', args.target), line = integer('line', args.line, 1, SOURCE_LIMITS.maxFileBytes);
  assert(/^src\/[A-Za-z0-9_-]{1,64}\.ts$/.test(target));
  const test = target.slice(0, -3) + '.test.ts', read = tool.scope.read;
  assert(read.includes('src') || (read.includes(target) && read.includes(test)));
  text('baseRevision', base, REVISION_RE);
  const { complete, items: [code, suite] } = await readRepositorySource(workspace, commit, [
    { op: 'read', purpose: 'source', id: 'target', path: target }, { op: 'read', purpose: 'test', id: 'test', path: test },
  ]);
  assert(complete && code.content && suite.content);
  // Stryker counts JS line separators; Git's hunk numbers only count LF.
  assert(!/\r(?!\n)|[\u2028\u2029]/.test(code.content + '\0' + suite.content));
  const row = code.content.split(/\r?\n/)[line - 1];
  assert(row && Buffer.byteLength(row) <= 512);
  const git = await openProjectGit(workspace);
  const refs = await git('rev-parse', ['rev-parse', '--revs-only', '--end-of-options', base + '^{commit}', commit + '^{tree}']);
  assert(refs.trim() === base.toLowerCase() + '\n' + candidateTree);
  const diff = await git('diff-tree', ['--literal-pathspecs', 'diff-tree', '-r', '-p', '-U0', '--inter-hunk-context=0',
    '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', base, commit, '--', target], { maxBuffer: MAX_REPORT_BYTES });
  for (const [, start, count = '1'] of diff.matchAll(/\n@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/g))
    if (line >= +start && line < +start + +count) return { target, test, line, row, source: code.content, tests: suite.content };
  throw new Error('Not an added line');
}

type Selection = Awaited<ReturnType<typeof changedLine>>;
const mutators = ['ArithmeticOperator', 'ArrayDeclaration', 'ArrowFunction', 'AssignmentOperator', 'BitwiseOperator',
  'BlockStatement', 'BooleanLiteral', 'CallExpression', 'ConditionalExpression', 'EqualityOperator', 'LogicalOperator',
  'MethodExpression', 'ObjectLiteral', 'OptionalChaining', 'Regex', 'StringLiteral', 'UnaryOperator', 'UpdateOperator'];
const id = (v: unknown) => text('id', v, /^(0|[1-9]\d{0,5})$/);
const optionalText = (v: unknown) => v === undefined || typeof v === 'string';

function locations(suite: Record<string, unknown>, { test, tests }: Selection) {
  const lines = tests.split(/\r?\n/), refs = new Map<string, string>();
  list('tests', suite.tests, 1, 1024, (at, item) => {
    const t = fields(at, item, ['id', 'name', 'location']), key = id(t.id);
    assert(!refs.has(key) && typeof t.name === 'string');
    const start = fields(at, fields(at, t.location, ['start']).start, ['line', 'column']);
    const line = integer('line', start.line, 1, lines.length), column = integer('column', start.column, 1, lines[line - 1].length);
    refs.set(key, test + ':' + line + ':' + column);
  });
  return refs;
}

function evidence(m: Record<string, unknown>, refs: Map<string, string>) {
  assert(m.static === undefined || typeof m.static === 'boolean');
  assert(optionalText(m.description) && optionalText(m.statusReason) && (m.duration === undefined || Number.isFinite(m.duration)));
  const completed = integer('testsCompleted', m.testsCompleted, 1, refs.size);
  const resolve = (field: 'coveredBy' | 'killedBy') => {
    const max = field === 'coveredBy' && m.status === 'Killed' ? refs.size : completed;
    const ids = list(field, m[field], 0, max, (_, v) => id(v));
    assert(new Set(ids).size === ids.length && ids.every(key => refs.has(key)));
    return ids.map(key => refs.get(key)).join(', ');
  };
  const covered = resolve('coveredBy'), killed = m.killedBy === undefined ? '' : resolve('killedBy');
  // Static mutants run the suite even when Stryker has no per-test coverage.
  assert(m.status === 'Killed' ? killed : m.status === 'Survived' && !killed && (covered || m.static === true));
  const actual = [covered && 'coveredBy: ' + covered, killed && 'killedBy: ' + killed].filter(Boolean).join('; ');
  assert(actual.length <= 2000);
  return actual || 'static; testsCompleted: ' + completed;
}

function findings(bytes: Buffer, selection: Selection) {
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const raw = fields('native', JSON.parse(json), ['schemaVersion', 'framework', 'files', 'testFiles', 'config', 'projectRoot', 'thresholds']);
  refuseRepeatedKeys(json);
  const { name, version, branding, dependencies } = requirePlainObject(raw.framework, 'framework');
  assert(raw.schemaVersion === '1.0' && name === 'StrykerJS' && version === '10.2.0' && optionalText(raw.projectRoot));
  if (branding !== undefined) {
    const { homepageUrl, imageUrl } = requirePlainObject(branding, 'branding');
    assert(typeof homepageUrl === 'string' && URL.canParse(homepageUrl) && optionalText(imageUrl));
  }
  if (dependencies !== undefined) assert(Object.values(requirePlainObject(dependencies, 'dependencies')).every(v => typeof v === 'string'));
  const thresholds = requirePlainObject(raw.thresholds, 'thresholds'), config = requirePlainObject(raw.config, 'config');
  for (const key of ['high', 'low']) integer(key, thresholds[key], 0, 100);
  const { target, line, row, test } = selection;
  const expected = { testRunner: 'vitest', plugins: ['@stryker-mutator/vitest-runner'], reporters: ['json'], jsonReporter: { fileName: 'out.json' },
    configFile: 'job.json', checkers: [], appendPlugins: [], dryRunOnly: false, ignoreStatic: false, coverageAnalysis: 'perTest',
    mutate: [target + ':' + line + '-' + line], concurrency: 1, inPlace: false, incremental: false, symlinkNodeModules: false };
  for (const [key, value] of Object.entries(expected)) assert(isDeepStrictEqual(config[key], value));
  const file = requirePlainObject(fields('files', raw.files, [target])[target], target);
  const suite = requirePlainObject(fields('testFiles', raw.testFiles, [test])[test], test);
  assert(file.language === 'typescript' && file.source === selection.source && suite.source === selection.tests);
  const refs = locations(suite, selection), seen = new Set<string>();
  const mutants = list('mutants', file.mutants, 1, 64, (at, item) => requirePlainObject(item, at));
  if (mutants.some(m => m.status === 'Timeout')) return null;
  assert(new Set(mutants.map(m => id(m.id))).size === mutants.length);
  return mutants.map(m => {
    const at = 'mutant', span = fields(at, m.location, ['start', 'end']);
    const start = fields(at, span.start, ['line', 'column']), end = fields(at, span.end, ['line', 'column']);
    assert(start.line === line && end.line === line);
    const startColumn = integer(at, start.column, 1, row.length), endColumn = integer(at, end.column, startColumn + 1, row.length + 1);
    const rule = oneOf(at, m.mutatorName, mutators) + ':sha256:' + hash('sha256', text(at, m.replacement, /^[^\p{Cs}]*$/u));
    const identity = [rule, startColumn, endColumn].join();
    assert(!seen.has(identity)); seen.add(identity);
    return { rule, path: target, range: { startLine: line, startColumn, endLine: line, endColumn }, actual: evidence(m, refs),
      ...(m.status === 'Killed' ? { severity: 'info', message: 'Killed' }
        : { severity: 'warning', message: 'Survived: review test coverage; mutation may be equivalent.' }) };
  });
}

type Mutation = { result: ToolExecutionResult & { failure?: 'unsupported-runner' }; report: (DiagnosticReport & { candidateId: string }) | null };
function failure(outcome: ToolExecutionResult['outcome'], exitCode: 2 | 3 | null = null): Mutation {
  return { result: { outcome, exitCode, source: null, environment: null, stdout: null,
    ...(exitCode === 2 ? { failure: 'unsupported-runner' } : {}) }, report: null };
}

export async function runMutation(state: StateManager, candidateId: string, job: ToolExecution, execute: ToolExecutor): Promise<Mutation> {
  try {
    const candidate = binding(state, candidateId, job);
    const snapshot = { ...job, args: { ...job.args }, owner: { ...job.owner }, environments: [...job.environments] };
    const selection = await changedLine(job, candidate.baseRevision);
    const { pin, commit, environments } = snapshot, { entry, tool } = pin;
    assert(job.pin === pin && isDeepStrictEqual(job, snapshot) && isDeepStrictEqual(candidate, binding(state, candidateId, job)));
    assert(entry.path === tool.entry.path && entry.sha256 === tool.entry.sha256 && !pin.configs.length
      && entry.data.length && hash('sha256', entry.data) === entry.sha256);
    const { outcome, source, environment, exitCode, stdout } = await execute(job);
    if (outcome !== 'completed') return failure(oneOf('outcome', outcome, OUTCOMES));
    assert(environment && environments.includes(environment) && source?.commit === commit && source.tree === candidate.treeSha);
    if (exitCode === 2) return failure('unavailable', 2);
    if (exitCode === 3) return failure('failed', 3);
    const limit = Math.min(tool.limits.maxOutputBytes, MAX_REPORT_BYTES);
    assert(exitCode === 0 && Buffer.isBuffer(stdout) && stdout.length <= limit);
    const items = findings(stdout, selection);
    if (!items) return failure('timeout');
    const json = JSON.stringify({ moeReport: 1, tool: 'stryker', complete: true,
      coverage: { total: items.length, checked: items.length, skipped: 0 }, findings: items });
    const report = parseDiagnosticReport(json, true);
    assert(Buffer.byteLength(json) <= limit && report.status === 'complete');
    assert(isDeepStrictEqual(job, snapshot) && isDeepStrictEqual(candidate, binding(state, candidateId, job)));
    return { result: { outcome, source: { commit, tree: candidate.treeSha }, environment, exitCode, stdout: Buffer.from(json) },
      report: { ...report, candidateId: candidate.id } };
  } catch { return failure('failed'); } // Never expose Git, parsing or executor errors.
}
