import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import type { JsonTestResult, JsonTestResults } from 'vitest/node';
import { extractImports, resolveImport } from '../delivery/architectureRules.js';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';
import { fields, oneOf, projectPath, refuseRepeatedKeys } from './manifest.js';

export const isTest = (path: string) => path.startsWith('src/') && path.endsWith('.test.ts');

/** Only an advisory invocation supplies a filter. Missing text anywhere in the inventory forbids focus. */
export function selectTest(paths: ReadonlySet<string>, files: ReadonlyMap<string, string>, filter: string, changed: string) {
  if (!paths.has(changed) || !/^src\/.+\.ts$/.test(changed) || /[./]config\./i.test(changed)
    || paths.size !== files.size || [...paths].some(p => !files.has(p))) return;
  const tests = [...paths].filter(isTest), names = new Set([...paths].map(p => p.toLowerCase()));
  const parents = new Map<string, string[]>();
  // Set iteration visits additions exactly once, including in cyclic graphs.
  const pending = new Set(tests);
  for (const path of pending) {
    const code = files.get(path)!;
    // extractImports also resolves literal dynamic calls. Prefer false positives to narrowing on those.
    if (/\bimport\s*[.(\/]|\b(?:require|createRequire|importActual|importMock|doMock|mock)\b/.test(code)) return;
    const { imports, uncertain } = extractImports(code);
    // These builtins can run a project file that no import names.
    if (uncertain.length || imports.some(i => /(?:child_process|cluster|module|vm|worker_threads)$/.test(i.specifier))) return;
    for (const { specifier } of imports) {
      if (specifier === 'vitest' || isBuiltin(specifier)) continue;
      const dep = resolveImport(path, specifier, paths);
      // Vitest is sure to agree only that './x.js' is x.ts, and only while no real x.js exists (any case, for Windows).
      if (!dep?.endsWith('.ts') || !/^[\w./-]+\.js$/.test(specifier) || names.has(dep.slice(0, -2).toLowerCase() + 'js')) return;
      pending.add(dep);
      if (!parents.has(dep)) parents.set(dep, []);
      parents.get(dep)!.push(path);
    }
  }
  const affected = new Set([changed]);
  for (const file of affected) for (const parent of parents.get(file) ?? []) affected.add(parent);
  const matches = tests.filter(f => affected.has(f));
  return matches.length === 1 && matches[0] === filter ? filter : undefined;
}

export const unavailable = { exit: 2, json: JSON.stringify({ moeReport: 1, tool: 'vitest', complete: false,
  coverage: { total: 0, checked: 0, skipped: 0 }, findings: [] }) };

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Inconsistent Vitest report');
}

function readFileResult(file: JsonTestResult, path: string) {
  fields('file', file, ['name', 'message', 'status', 'startTime', 'endTime', 'assertionResults']);
  check(file.message === '' && Array.isArray(file.assertionResults) && file.assertionResults.length);
  const suites = new Set<string>(), failed = new Set<string>(), ids = new Set<string>();
  const findings = file.assertionResults.map(test => {
    fields('test', test, ['ancestorTitles', 'title', 'fullName', 'status', 'failureMessages', 'location',
      'duration', 'meta', 'tags', 'benchmarks']);
    const { title, ancestorTitles, fullName, failureMessages: errors, location } = test;
    const status = oneOf('status', test.status, ['passed', 'failed', 'pending', 'skipped', 'todo']);
    check(Array.isArray(ancestorTitles) && typeof title === 'string' && title.trim()
      && fullName === [...ancestorTitles, title].join(' ') && location?.column !== undefined);
    check(Array.isArray(errors) && (errors.length > 0) === (status === 'failed')
      && errors.every(e => typeof e === 'string' && e.trim()));
    // Vitest counts the file AND every enclosing describe. Hash prefixes incrementally, not whole stacks.
    let suite = '';
    for (const name of [path, ...ancestorTitles]) {
      check(typeof name === 'string');
      suite = hash('sha256', suite + JSON.stringify(name));
      suites.add(suite);
      if (status === 'failed') failed.add(suite);
    }
    const rule = hash('sha256', JSON.stringify([path, fullName]));
    check(!ids.has(rule));
    ids.add(rule);
    const actual = errors.length ? errors.map(e => e.startsWith('AssertionError:') ? 'AssertionError' : 'Error').join(', ')
      + ': ' + hash('sha256', JSON.stringify(errors.map(e => e.split('\n', 1)[0]))) : undefined;
    return { path, rule, range: { startLine: location.line, startColumn: location.column }, message: status, actual,
      severity: status === 'failed' ? 'error' : status === 'passed' ? 'info' : 'warning' };
  });
  check(file.status === (failed.size ? 'failed' : 'passed'));
  return { findings, suites: suites.size, failed: failed.size };
}

/** Vitest counts total = added + matched + unmatched + updated, but leaves failure false whatever it finds. */
const allMatched = (s: JsonTestResults['snapshot']) => s.failure === false && s.total === s.matched
  && [s.added, s.filesAdded, s.unmatched, s.filesUnmatched, s.updated, s.filesUpdated, s.unchecked].every(n => n === 0)
  && [s.total, s.filesRemoved].every(n => Number.isSafeInteger(n) && n >= 0);

/** Validate the installed Vitest 5 JSON dialect against the pre-run inventory and actual child exit. */
export function vitestReport(bytes: Buffer, exit: number | null, root: string, tests: ReadonlySet<string>, focus?: string) {
  try {
    check(bytes.length <= MAX_REPORT_BYTES && isUtf8(bytes));
    const input = bytes.toString(), r: JsonTestResults = JSON.parse(input);
    refuseRepeatedKeys(input);
    fields('report', r, ['numTotalTestSuites', 'numPassedTestSuites', 'numFailedTestSuites', 'numPendingTestSuites',
      'numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests', 'snapshot', 'startTime',
      'success', 'testResults', 'coverageMap']);
    check(Array.isArray(r.testResults) && r.testResults.length && (!focus || tests.has(focus)));
    const missing = new Set(focus ? [focus] : tests);
    const prefix = root.replaceAll('\\', '/') + '/';
    let suites = 0, failedSuites = 0;
    const findings = r.testResults.flatMap(file => {
      check(file.name.startsWith(prefix));
      const path = projectPath('path', file.name.slice(prefix.length));
      check(isTest(path) && missing.delete(path));
      const result = readFileResult(file, path);
      suites += result.suites;
      failedSuites += result.failed;
      return result.findings;
    });
    check(!missing.size && r.numTotalTestSuites === suites && r.numFailedTestSuites === failedSuites
      && r.numPassedTestSuites === suites - failedSuites && r.numPendingTestSuites === 0);
    const total = findings.length, skipped = findings.filter(f => f.severity === 'warning').length;
    const failed = findings.filter(f => f.severity === 'error').length;
    const todo = findings.filter(f => f.message === 'todo').length;
    check(r.numTotalTests === total && r.numPassedTests === total - skipped - failed && r.numFailedTests === failed
      && r.numPendingTests === skipped - todo && r.numTodoTests === todo && r.success === !failed
      && (failed || allMatched(r.snapshot)) && exit === (failed ? 1 : 0));
    const json = JSON.stringify({ moeReport: 1, tool: 'vitest', complete: !focus,
      coverage: { total, checked: total - skipped, skipped }, findings });
    const report = parseDiagnosticReport(json, true);
    check(report.tool === 'vitest');
    return { json, exit: isCleanReport(report) ? 0 : failed ? 1 : 2 };
  } catch { return unavailable; }
}
