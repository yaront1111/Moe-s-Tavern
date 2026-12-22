import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { JsonTestResults } from 'vitest/node';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';
import { selectTest, vitestReport } from './vitestAdapter.js';

const a = 'src/a.test.ts', b = 'src/b.test.ts', source = 'src/value.ts';
const advisory = ['--advisory=' + a, '--changed=' + source];
const imports = "import { describe, it, expect } from 'vitest';\n";
const consumer = imports + "import { x } from './value.js';\nit('SECRET', () => expect(x).toMatchInlineSnapshot('1'))";
const other = imports + "describe('nested', () => {\n  it('other', () => expect('SECRET').toBe('broken'))\n})";
const runner = 'node_modules/vitest/vitest.mjs';

it.each([
  [consumer, imports + "import 'node:path'; import 'fs'", a, source, a],
  ["import './mid.js'", '', a, source, a], [consumer, '', b, source], ['', '', a, source],
  [consumer, consumer, a, source], ["import './vitest.config.js'", '', a, 'src/vitest.config.ts'],
  // Vitest loads other.mts and Twin.js (on Windows) for the first two, and nothing for the next three (the last on Linux).
  ...[...['./other', './twin.js', './missing.js', './esm.js', '.\\\\vitest.config.js', '@/x', 'other', 'child_process',
    'cluster', 'module', 'vm', 'node:worker_threads'].map(name => `import '${name}'`), "import('vitest')", 'import(name)',
    "import /* chunk */ ('./mid.js')", 'require(name)', "require('fs')"].map(code => [consumer, code, a, source]),
  [consumer, '', a, 'src/absent.ts'], [consumer, undefined, a, source],
])('selects only one certain approved consumer across the entire graph %#', (...[first, second, filter, changed, expected]) => {
  const files = new Map([[a, first], [b, second ?? ''], [source, "import './mid.js'"],
    ['src/mid.ts', "export * from './value.js'"], ['src/vitest.config.ts', ''], ['src/other/index.ts', ''],
    ['src/other.mts', "import('./value.js')"], ['src/twin.ts', ''], ['src/Twin.js', "import('./value.js')"], ['src/esm.mjs', '']]);
  const paths = new Set(files.keys());
  if (second === undefined) files.delete(b);
  expect(selectTest(paths, files, filter, changed)).toBe(expected);
});

const row = (status: string) => ({ title: status, fullName: status, ancestorTitles: [], status,
  failureMessages: [], location: { line: 1, column: 2 } });
const result = (states: string[]) => ({ name: '/pkg/' + a, message: '', status: 'passed', assertionResults: states.map(row) });
// Vitest also passes with an empty .snap file, which it counts as removed.
const green = { numTotalTestSuites: 1, numPassedTestSuites: 1, numFailedTestSuites: 0, numPendingTestSuites: 0,
  numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true,
  snapshot: { added: 0, failure: false, filesAdded: 0, filesRemoved: 1, filesUnmatched: 0, filesUpdated: 0, matched: 1, total: 1,
    unchecked: 0, unmatched: 0, updated: 0 }, testResults: [result(['passed'])] };
const raw = JSON.stringify(green);
function convert(input: Buffer | string | object, exit = 0, files = [a]) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(typeof input === 'string' ? input : JSON.stringify(input));
  const out = vitestReport(bytes, exit, '/pkg', new Set(files));
  expect(Buffer.byteLength(out.json)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  const report = parseDiagnosticReport(out.json, true);
  expect([report.tool, out.exit === 0]).toEqual(['vitest', isCleanReport(report)]);
  return report;
}

it('counts skipped, pending and todo as unchecked even at exit zero', () => {
  const report = convert({ ...green, numTotalTests: 4, numPendingTests: 2, numTodoTests: 1,
    testResults: [result(['passed', 'skipped', 'pending', 'todo'])] });
  expect(report.coverage).toEqual({ total: 4, checked: 1, skipped: 3 });
  expect(report.findings.map(f => f.severity)).toEqual(['info', 'warning', 'warning', 'warning']);
  expect(isCleanReport(report)).toBe(false);
});

it.each([
  raw.slice(0, -1), raw + '!', raw.padEnd(MAX_REPORT_BYTES + 1), raw.replace('{', '{"su\\u0063cess":false,'),
  Buffer.from(raw.replace('{"title"', '{"meta":"\xff","title"'), 'latin1'), raw.replace('/pkg/src', '/pkg/src/../src'),
  raw.replace('/pkg/', '/outside/'), raw.replace('"column":2', '"column":0'), raw.replace('[],"location"', '["err"],"location"'),
  raw.replace('"passed"', '"failed"'), { ...green, success: false }, { ...green, numTotalTestSuites: 2 },
  raw.replace('"status":"passed"', '"status":"failed"'), raw.replace('"status":"passed"', '"status":"unknown"'),
  ...[{ failure: true }, { unmatched: 1, filesUnmatched: 1 }, { unmatched: 1, filesUnmatched: 1, total: 2 }, { matched: '1', total: '1' },
    ...Object.keys(green.snapshot).map(key => ({ [key]: -1 }))].map(bad => ({ ...green, snapshot: { ...green.snapshot, ...bad } })),
  { ...green, numPendingTestSuites: 1, numPassedTestSuites: 0 },
  { ...green, numFailedTestSuites: 1, numPassedTestSuites: 0 }, { ...green, numTotalTests: 2 },
  { ...green, numTotalTests: 0, numPassedTests: 0, testResults: [result([])] }, { ...green, numTodoTests: 1 },
])('rejects unusable reporter data %#', input => expect(convert(input).status).toBe('incomplete'));

it('requires all files, exit zero and at most the byte cap for a green run', () => {
  expect(convert(raw, 1).status).toBe('incomplete');
  expect(convert(raw, 0, [a, b]).status).toBe('incomplete');
  expect(isCleanReport(convert(raw.padEnd(MAX_REPORT_BYTES)))).toBe(true);
});

it('keeps snapshot assertion failures without echoing exception text', () => {
  const test = { ...row('failed'), failureMessages: ['AssertionError: SECRET\n    at /host'] };
  const report = convert({ ...green, success: false, snapshot: { unmatched: 1 }, numFailedTests: 1, numPassedTests: 0,
    numFailedTestSuites: 1, numPassedTestSuites: 0, testResults: [{ ...result([]), status: 'failed', assertionResults: [test] }] }, 1);
  expect(report.findings).toMatchObject([{ severity: 'error', actual: expect.stringContaining('AssertionError') }]);
  expect(JSON.stringify(report)).not.toMatch(/SECRET|host/);
});

function fixture(check: (cwd: string) => void) {
  const cwd = fs.mkdtempSync(resolve('vitest-check-'));
  try {
    fs.mkdirSync(join(cwd, 'src'));
    for (const [name, content] of [[a, consumer], [b, other], [source, 'export const x = 1']])
      fs.writeFileSync(join(cwd, name), content);
    check(cwd);
  } finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
}

const node = (cwd: string, ...args: string[]) => spawnSync(process.execPath, args, {
  cwd, encoding: 'utf8', timeout: 30_000, env: { CI: '1', TMPDIR: cwd, TEMP: cwd, TMP: cwd },
});
function adapter(cwd: string, exit: number, ...args: string[]) {
  const { stdout, stderr, status } = node(cwd, '--import', 'tsx', resolve('scripts/vitest-check.ts'), ...args);
  expect(stdout, stderr).toMatch(/^\{"moeReport":1,/);
  expect(stdout).not.toMatch(/SECRET|broken|node_modules|vitest-check-/);
  expect(status).toBe(exit);
  const report = parseDiagnosticReport(stdout, true);
  expect(report.tool).toBe('vitest');
  return report;
}

it('refuses extra options and path escapes before launch; missing tool or fresh output is incomplete', () => fixture(cwd => {
  const marker = join(cwd, 'launched');
  expect(adapter(cwd, 2).status).toBe('incomplete');
  fs.mkdirSync(join(cwd, 'node_modules/vitest'), { recursive: true });
  fs.writeFileSync(join(cwd, runner), "import fs from 'node:fs'; console.log('SECRET');" +
    "fs.writeFileSync('launched', JSON.stringify(process.argv.slice(2)))");
  for (const args of [['--watch'], advisory.slice(0, 1), [...advisory, '--passWithNoTests'],
    ['--advisory=src/../a.test.ts', advisory[1]], [advisory[0], '--changed=src/CON.ts']]) {
    expect(adapter(cwd, 2, ...args).status).toBe('incomplete');
    expect(fs.existsSync(marker)).toBe(false);
  }
  fs.mkdirSync(join(cwd, '.vitest/json'), { recursive: true });
  fs.writeFileSync(join(cwd, '.vitest/json/output.json'), raw.replace('/pkg', cwd.replaceAll('\\', '/')));
  expect(adapter(cwd, 2, ...advisory).findings).toEqual([]);
  const args: string[] = JSON.parse(fs.readFileSync(marker, 'utf8'));
  expect(args).toEqual(['run', '--reporter=json', '--includeTaskLocation', expect.stringMatching(/^--outputFile=./), a]);
  expect(fs.existsSync(resolve(args[3].slice('--outputFile='.length), '..'))).toBe(false);
}), 60_000);

it('a green advisory focus cannot hide an unrelated failure from the native or adapted full gate', () => fixture(cwd => {
  fs.cpSync('node_modules/vitest', join(cwd, 'node_modules/vitest'), { recursive: true });
  for (const exit of [1, 0]) {
    if (!exit) fs.writeFileSync(join(cwd, b), other.replace('broken', 'SECRET'));
    const run = node(cwd, runner, 'run', '--reporter=json', '--includeTaskLocation', '--outputFile=native.json');
    expect(run.status, run.stderr).toBe(exit);
    const native: JsonTestResults = JSON.parse(fs.readFileSync(join(cwd, 'native.json'), 'utf8'));
    expect([native.numTotalTests, native.numTotalTestSuites, native.numFailedTests, native.snapshot.matched]).toEqual([2, 3, exit, 1]);
    const full = adapter(cwd, exit);
    expect(isCleanReport(full)).toBe(!exit);
    expect(full.coverage).toEqual({ total: 2, checked: 2, skipped: 0 });
    expect(full.findings).toHaveLength(2);
    for (const { name, assertionResults: [t] } of native.testResults) {
      const path = name.slice(cwd.length + 1);
      expect(full.findings.find(f => f.path === path)).toMatchObject({
        rule: hash('sha256', JSON.stringify([path, t.fullName])),
        range: { startLine: t.location!.line, startColumn: t.location!.column },
        ...(t.failureMessages!.length ? { severity: 'error', actual: expect.stringContaining('AssertionError') } : { severity: 'info' }),
      });
    }
    if (exit) {
      const focus = adapter(cwd, 2, ...advisory);
      expect(focus).toMatchObject({ status: 'incomplete', coverage: { total: 1, checked: 1, skipped: 0 } });
      expect(focus.findings).toEqual(full.findings.filter(f => f.path === a));
      fs.writeFileSync(join(cwd, b), other + "\nvoid import('./value.js')");
      expect(adapter(cwd, 1, ...advisory).findings).toHaveLength(2);
    }
  }
  // Vitest also matches this second green file by substring. That isn't the approved focus.
  fs.mkdirSync(join(cwd, 'src/second-src'));
  fs.copyFileSync(join(cwd, b), join(cwd, 'src/second-src/a.test.ts'));
  expect(adapter(cwd, 2, ...advisory).findings).toEqual([]);
  fs.writeFileSync(join(cwd, b), imports + "it('snapshot', () => expect(1).toMatchSnapshot())");
  expect(adapter(cwd, 1).findings.find(f => f.path === b)?.severity).toBe('error');
  expect(fs.existsSync(join(cwd, 'src/__snapshots__'))).toBe(false);
}), 120_000);
