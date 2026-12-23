import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { JsonTestResults } from 'vitest/node';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';
import { selectTest, vitestReport } from './vitestAdapter.js';

const a = 'src/a.test.ts', b = 'src/b.test.ts', source = 'src/value.ts', runner = 'node_modules/vitest/vitest.mjs';
const advisory = ['--advisory=' + a, '--changed=' + source];
const imports = "import { describe, it, expect } from 'vitest';\n";
const consumer = imports + "import { x } from './value.js';\nit('SECRET', () => expect(x).toMatchInlineSnapshot('1'))";
const other = imports + "import './other.js';\ndescribe('nested', () => {\n  it('other', () => expect('SECRET').toBe('broken'))\n})";

it.each([
  [consumer, imports + "import 'node:path'; import 'util'", a, source, "environment: 'node'", a], [consumer, '', b, source],
  ["import './mid.js'", '', a, source, '', a], ['', '', a, source], [consumer, consumer, a, source], [consumer, undefined, a, source],
  ["import './x.config.js'", '', a, 'src/x.config.ts'], [consumer, '', a, source, "import './src/hook.js'"], [consumer, '', a, 'src/absent.ts'],
  // Vitest loads other.mts and Twin.js (on Windows) for the first two, and nothing for the next four (the last on Linux).
  ...[...['./other', './twin.js', './missing.js', './esm.js', './.js', '.\\\\hook.js', './jsx.js', '@/x', 'fs'].map(name => `import '${name}'`),
    'const load = require', 'import.meta.glob(name)', "import /* chunk */ ('./hook.js')", "process.getBuiltinModule('fs')",
    "vi.mock('./value.js')", "vi.importActual('./value.js')", "vi.\\u006dock('./value.js')", '// \x40vitest-environment custom',
    "expect('').toMatchFileSnapshot('./value.ts')", "process.loadEnvFile('src/value.ts')", "i++ / 2; import './value.js'; 2 / 1",
    "import('vitest'); i++ / 2; import './value.js'; 2 / 1"].map(code => [consumer, code, a, source]),
  ...['globalSetup', 'environment', 'runner', 'diff', 'snapshotSerializers', 'alias', 'plugins', 'projects', 'isolate', 'execArgv', 'deps',
    'NODE_OPTIONS', 'oxc', 'esbuild', 'typecheck', 'customProviderModule', 'sdkPath', 'vcsProvider'].map(key => [consumer, '', a, source, key]),
])('selects only one certain approved consumer across the entire graph %#', (...[first, second, filter, changed, config, expected]) => {
  const files = new Map([[a, first], [b, second ?? ''], [source, "import './mid.js'"], ['src/mid.ts', "export * from './value.js'"],
    ['vitest.config.ts', "import 'vitest/config'; import 'node:os'; " + (config ?? '')], ['src/hook.ts', ''],
    ['src/x.config.ts', ''], ['src/other/index.ts', ''], ['src/other.mts', "import('./value.js')"], ['src/.ts', ''],
    ['src/twin.ts', ''], ['src/Twin.js', "import('./value.js')"], ['src/esm.mjs', ''], ['src/jsx.tsx', '']]);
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
  snapshot: { added: 0, failure: false, filesAdded: 0, filesRemoved: 1, filesRemovedList: [], filesUnmatched: 0, filesUpdated: 0,
    matched: 1, total: 1, unchecked: 0, uncheckedKeysByFile: [], unmatched: 0, updated: 0, didUpdate: false },
  testResults: [result(['passed'])] };
const raw = JSON.stringify(green);
function convert(input: Buffer | string | object, exit = 0, files = [a]) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(typeof input === 'string' ? input : JSON.stringify(input));
  const out = vitestReport(bytes, exit, '/pkg', new Set(files)), report = parseDiagnosticReport(out.json, true);
  expect([report.tool, out.exit === 0]).toEqual(['vitest', isCleanReport(report)]);
  return report;
}

it('counts skipped, pending and todo as unchecked even at exit zero', () => {
  const report = convert({ ...green, numTotalTests: 4, numPendingTests: 2, numTodoTests: 1,
    testResults: [result(['passed', 'skipped', 'pending', 'todo'])] });
  expect([isCleanReport(report), report.coverage]).toEqual([false, { total: 4, checked: 1, skipped: 3 }]);
  expect(report.findings.map(f => f.severity)).toEqual(['info', 'warning', 'warning', 'warning']);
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
    for (const dir of ['src', 'temp']) fs.mkdirSync(join(cwd, dir));
    fs.symlinkSync(join(cwd, 'temp'), join(cwd, 'tmp'), 'junction'); // macOS links its temp folder too.
    for (const [name, content] of [[a, consumer], [b, other], [source, 'export const x = 1'], ['src/other.ts', '']])
      fs.writeFileSync(join(cwd, name), content);
    check(cwd);
  } finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
}

const node = (cwd: string, ...args: string[]) => spawnSync(process.execPath, args, {
  cwd, encoding: 'utf8', timeout: 30_000, env: { CI: '1', TMPDIR: cwd + '/tmp', TEMP: cwd + '/tmp', TMP: cwd + '/tmp' },
});
function adapter(cwd: string, exit: number, ...args: string[]) {
  const { stdout, stderr, status } = node(cwd, '--import', 'tsx', resolve('scripts/vitest-check.ts'), ...args);
  expect(stdout, stderr).toMatch(/^\{"moeReport":1,"tool":"vitest",/);
  expect(stdout).not.toMatch(/SECRET|broken|node_modules|vitest-check-/);
  expect(status).toBe(exit);
  return parseDiagnosticReport(stdout, true);
}

it('refuses extra options and path escapes before launch; missing tool or fresh output is incomplete', () => fixture(cwd => {
  expect(adapter(cwd, 2).status).toBe('incomplete');
  fs.mkdirSync(join(cwd, 'node_modules/vitest'), { recursive: true });
  fs.writeFileSync(join(cwd, runner), `import fs from 'node:fs'; console.log('SECRET'); const [mode, ...args] = process.argv.slice(2);
    const files = fs.readdirSync('src').filter(f => /(test|spec)[.]ts$/.test(f)).map(f => ({ file: process.cwd() + '/src/' + f }));
    fs.writeFileSync(mode === 'run' ? 'launched' : args[1].slice('--json='.length), JSON.stringify(mode === 'run' ? args : files))`);
  for (const args of [['--watch'], advisory.slice(0, 1), [...advisory, '--passWithNoTests'],
    ['--advisory=src/../a.test.ts', advisory[1]], [advisory[0], '--changed=src/CON.ts']])
    expect(adapter(cwd, 2, ...args).status).toBe('incomplete');
  expect(fs.existsSync(join(cwd, 'launched'))).toBe(false);
  fs.mkdirSync(join(cwd, '.vitest/json'), { recursive: true });
  fs.writeFileSync(join(cwd, '.vitest/json/output.json'), raw.replace('/pkg', cwd.replaceAll('\\', '/')));
  // A setup file reaches every test, Windows loads Other.JS for './other.js', and only the full gate knows the spec.
  for (const [name, content, ...focus] of [['vitest.config.ts', `export default { test: { setupFiles: '${source}' } }`],
    ['src/Other.JS', ''], ['src/c.spec.ts', ''], ['vitest.config.ts', 'export default {}', a]]) {
    fs.writeFileSync(join(cwd, name), content);
    expect(adapter(cwd, 2, ...advisory).findings).toEqual([]);
    const args: string[] = JSON.parse(fs.readFileSync(join(cwd, 'launched'), 'utf8'));
    expect(args).toEqual(['--reporter=json', '--includeTaskLocation', expect.stringMatching(/^--outputFile=./), ...focus]);
    expect(fs.existsSync(resolve(args[2].slice('--outputFile='.length), '..'))).toBe(false);
    fs.rmSync(join(cwd, name));
  }
}), 120_000);

it('a green advisory focus cannot hide an unrelated failure from the native or adapted full gate', () => fixture(cwd => {
  fs.cpSync('node_modules/vitest', join(cwd, 'node_modules/vitest'), { recursive: true });
  for (const exit of [0, 1]) {
    fs.writeFileSync(join(cwd, b), exit ? other : other.replace('broken', 'SECRET'));
    const run = node(cwd, runner, 'run', '--reporter=json', '--includeTaskLocation', '--outputFile=native.json');
    expect(run.status, run.stderr).toBe(exit);
    const native: JsonTestResults = JSON.parse(fs.readFileSync(join(cwd, 'native.json'), 'utf8'));
    expect([native.numTotalTests, native.numTotalTestSuites, native.numFailedTests, native.snapshot.matched]).toEqual([2, 3, exit, 1]);
    const full = adapter(cwd, exit);
    expect([isCleanReport(full), full.findings.length, full.coverage]).toEqual([!exit, 2, { total: 2, checked: 2, skipped: 0 }]);
    for (const { name, assertionResults: [t] } of native.testResults) {
      const path = name.slice(cwd.length + 1);
      expect(full.findings.find(f => f.path === path)).toMatchObject({
        rule: hash('sha256', JSON.stringify([path, t.fullName])),
        range: { startLine: t.location!.line, startColumn: t.location!.column },
        ...(t.failureMessages!.length ? { severity: 'error', actual: expect.stringContaining('AssertionError') } : { severity: 'info' }),
      });
    }
    if (!exit) continue;
    const focus = adapter(cwd, 2, ...advisory);
    expect(focus).toMatchObject({ status: 'incomplete', coverage: { total: 1, checked: 1, skipped: 0 } });
    expect(focus.findings).toEqual(full.findings.filter(f => f.path === a));
  }
  // Vitest also matches this second file by substring, so the focus is refused. Its missing snapshot is never written.
  fs.mkdirSync(join(cwd, 'src/second-src'));
  fs.writeFileSync(join(cwd, 'src/second-src/a.test.ts'), imports + "it('second', () => expect(1).toMatchSnapshot())");
  expect(adapter(cwd, 2, ...advisory).findings).toEqual([]);
  fs.writeFileSync(join(cwd, b), other.replace('./other.js', './other')); // Unsure what this loads: run and report all three.
  expect(adapter(cwd, 1, ...advisory).findings).toHaveLength(3);
  expect(fs.readdirSync(join(cwd, 'src/second-src'))).toEqual(['a.test.ts']);
}), 120_000);
