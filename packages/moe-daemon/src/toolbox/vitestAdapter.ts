import assert from 'node:assert/strict';
import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JsonTestResult, JsonTestResults } from 'vitest/node';
import { extractImports, resolveImport } from '../delivery/architectureRules.js';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';
import { fields, oneOf, projectPath, refuseRepeatedKeys } from './manifest.js';

export const isTest = (path: string) => path.startsWith('src/') && path.endsWith('.test.ts');

/** Vitest 5.1 and Vite 8.4 options that can tie a test to a file no import names. */
const HOOKS = /setup|environment(?!: 'node')|runner|diff|serializ|alias|plugin|projects|isolate|execArgv|NODE_OPTIONS|oxc|esbuild|deps/i;

/** Only an advisory invocation supplies a filter. Missing text anywhere in the inventory forbids focus. */
export function selectTest(paths: ReadonlySet<string>, files: ReadonlyMap<string, string>, filter: string, changed: string) {
  if (!paths.has(changed) || !/^src\/.+\.ts$/.test(changed) || /[./]config\./i.test(changed)
    || paths.size !== files.size || [...paths].some(p => !files.has(p))) return;
  const tests = [...paths].filter(isTest), names = new Set([...paths].map(p => p.toLowerCase()));
  // Only Vitest's configs are inventoried outside src. They reach every test.
  const configs = [...paths].filter(p => !p.startsWith('src/'));
  if (configs.some(p => HOOKS.test(files.get(p)!))) return;
  const parents = new Map<string, string[]>(configs.map(p => [p, tests]));
  // Set iteration visits additions exactly once, including in cyclic graphs.
  const pending = new Set([...tests, ...configs]);
  for (const path of pending) {
    const code = files.get(path)!;
    // Each of these can load or read a file no import names. Prefer false positives to narrowing on one.
    if (/\\u|-environment\b|FileSnapshot|getBuiltinModule|importActual|[mM]ock\b|\brequire\b|\bimport\s*[.(\/]/.test(code)) return;
    const { imports, uncertain } = extractImports(code);
    // The lexer can lose an import on a line it misreads, so the text must not show more of them.
    if (uncertain.length || imports.length !== [...code.matchAll(/\b(?:from|import)\s*['"\/]/g)].length) return;
    for (const { specifier } of imports) {
      // Other builtins, such as fs, can read or run any project file.
      if (/^(?:vitest(?:\/config)?|(?:node:)?(?:assert|buffer|crypto|events|os|path|timers|url|util))$/.test(specifier)) continue;
      const dep = resolveImport(path, specifier, paths);
      // Vitest is sure to agree only that './x.js' is x.ts, and only while no real x.js exists (any case, for Windows).
      if (!dep?.endsWith('.ts') || !/^[\w./-]*[\w-]\.js$/.test(specifier) || names.has(dep.slice(0, -2).toLowerCase() + 'js')) return;
      pending.add(dep);
      parents.set(dep, [...parents.get(dep) ?? [], path]);
    }
  }
  const affected = new Set([changed]);
  for (const file of affected) for (const parent of parents.get(file) ?? []) affected.add(parent);
  const matches = tests.filter(f => affected.has(f));
  return matches.length === 1 && matches[0] === filter ? filter : undefined;
}

export const unavailable = { exit: 2, json: JSON.stringify({ moeReport: 1, tool: 'vitest', complete: false,
  coverage: { total: 0, checked: 0, skipped: 0 }, findings: [] }) };

function readFileResult(file: JsonTestResult, path: string) {
  fields('file', file, ['name', 'message', 'status', 'startTime', 'endTime', 'assertionResults']);
  assert(file.message === '' && Array.isArray(file.assertionResults) && file.assertionResults.length);
  const suites = new Set<string>(), failed = new Set<string>(), ids = new Set<string>();
  const findings = file.assertionResults.map(test => {
    fields('test', test, ['ancestorTitles', 'title', 'fullName', 'status', 'failureMessages', 'location',
      'duration', 'meta', 'tags', 'benchmarks']);
    const { title, ancestorTitles, fullName, failureMessages: errors, location } = test;
    const status = oneOf('status', test.status, ['passed', 'failed', 'pending', 'skipped', 'todo']);
    assert(Array.isArray(ancestorTitles) && typeof title === 'string' && title.trim()
      && fullName === [...ancestorTitles, title].join(' ') && location?.column !== undefined);
    assert(Array.isArray(errors) && (errors.length > 0) === (status === 'failed')
      && errors.every(e => typeof e === 'string' && e.trim()));
    // Vitest counts the file AND every enclosing describe. Hash prefixes incrementally, not whole stacks.
    let suite = '';
    for (const name of [path, ...ancestorTitles]) {
      assert(typeof name === 'string');
      suite = hash('sha256', suite + JSON.stringify(name));
      suites.add(suite);
      if (status === 'failed') failed.add(suite);
    }
    const rule = hash('sha256', JSON.stringify([path, fullName]));
    assert(!ids.has(rule));
    ids.add(rule);
    const actual = errors.length ? errors.map(e => e.startsWith('AssertionError:') ? 'AssertionError' : 'Error').join(', ')
      + ': ' + hash('sha256', JSON.stringify(errors.map(e => e.split('\n', 1)[0]))) : undefined;
    return { path, rule, range: { startLine: location.line, startColumn: location.column }, message: status, actual,
      severity: status === 'failed' ? 'error' : status === 'passed' ? 'info' : 'warning' };
  });
  assert(file.status === (failed.size ? 'failed' : 'passed'));
  return { findings, suites: suites.size, failed: failed.size };
}

/** Vitest counts total = added + matched + unmatched + updated, but leaves failure false whatever it finds. */
const MATCHED = { added: 0, failure: false, filesAdded: 0, filesRemovedList: [], filesUnmatched: 0, filesUpdated: 0,
  unchecked: 0, uncheckedKeysByFile: [], unmatched: 0, updated: 0, didUpdate: false };
const allMatched = ({ matched, total, filesRemoved, ...rest }: JsonTestResults['snapshot']) => total === matched
  && [total, filesRemoved].every(n => Number.isSafeInteger(n) && n >= 0) && isDeepStrictEqual(rest, MATCHED);

/** Validate the installed Vitest 5 JSON dialect against the pre-run inventory and actual child exit. */
export function vitestReport(bytes: Buffer, exit: number | null, root: string, tests: ReadonlySet<string>, focus?: string) {
  try {
    assert(bytes.length <= MAX_REPORT_BYTES && isUtf8(bytes));
    const input = bytes.toString(), r: JsonTestResults = JSON.parse(input);
    refuseRepeatedKeys(input);
    fields('report', r, ['numTotalTestSuites', 'numPassedTestSuites', 'numFailedTestSuites', 'numPendingTestSuites',
      'numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests', 'snapshot', 'startTime',
      'success', 'testResults', 'coverageMap']);
    assert(Array.isArray(r.testResults) && r.testResults.length && (!focus || tests.has(focus)));
    const missing = new Set(focus ? [focus] : tests);
    const prefix = root.replaceAll('\\', '/') + '/';
    let suites = 0, failedSuites = 0;
    const findings = r.testResults.flatMap(file => {
      assert(file.name.startsWith(prefix));
      const path = projectPath('path', file.name.slice(prefix.length));
      assert(isTest(path) && missing.delete(path));
      const result = readFileResult(file, path);
      suites += result.suites;
      failedSuites += result.failed;
      return result.findings;
    });
    assert(!missing.size && r.numTotalTestSuites === suites && r.numFailedTestSuites === failedSuites
      && r.numPassedTestSuites === suites - failedSuites && r.numPendingTestSuites === 0);
    const count = (kind: string) => findings.filter(f => f.severity === kind || f.message === kind).length;
    const total = findings.length, skipped = count('warning'), failed = count('error'), todo = count('todo');
    assert(r.numTotalTests === total && r.numPassedTests === total - skipped - failed && r.numFailedTests === failed
      && r.numPendingTests === skipped - todo && r.numTodoTests === todo && r.success === !failed
      && (failed || allMatched(r.snapshot)) && exit === (failed ? 1 : 0));
    const json = JSON.stringify({ moeReport: 1, tool: 'vitest', complete: !focus,
      coverage: { total, checked: total - skipped, skipped }, findings });
    const report = parseDiagnosticReport(json, true);
    assert(report.tool === 'vitest');
    return { json, exit: isCleanReport(report) ? 0 : failed ? 1 : 2 };
  } catch { return unavailable; }
}
