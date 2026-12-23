import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Runs the adapter on temp projects with moe-vscode's real compilers and ESLint, and reads its stdout with the daemon's own
// report parser and repair policy, so a report the daemon would refuse fails here. Needs `npm ci` first in moe-vscode and in
// packages/moe-daemon, whose dependencies the bundle below loads.
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const ADAPTER = join(REPO, 'scripts/toolbox/compiler-lint.mjs');
const INSTALLED = join(REPO, 'moe-vscode/node_modules');
const bundle = createRequire(join(INSTALLED, 'x.js'))('esbuild').buildSync({
  stdin: {
    contents: `export { isCleanReport, parseDiagnosticReport } from './toolbox/diagnostics.ts';
      export { decideRepair, DEFAULT_REPAIR_POLICY } from './delivery/repairPolicy.ts';`,
    resolveDir: join(REPO, 'packages/moe-daemon/src'),
  },
  bundle: true, write: false, format: 'esm', platform: 'node',
  // pino is CommonJS and calls require. Resolve from this file: createRequire refuses the bundle's own data: URL.
  banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  // On a terminal the daemon's logger otherwise picks the pino-pretty transport, which a data: URL cannot resolve.
  define: { 'process.env.NODE_ENV': '"production"' },
});
const daemon = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);

/** The project's own files. On Node 22 and later a recursive readdir would also read everything behind the node_modules link. */
const snapshot = (root) => Object.fromEntries(readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
  const path = join(root, entry.name);
  return entry.isDirectory() ? Object.entries(snapshot(path)) : entry.isFile() ? [[path, readFileSync(path, 'utf8')]] : [];
}));

/** A temp project of {path: text}. The `installed` folder, '' for none, gets a node_modules linked to moe-vscode's. */
function project(t, files, installed = '.') {
  // The space must survive every path the adapter builds.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'moe lint-')));
  const link = join(root, installed, 'node_modules');
  t.after(() => {
    if (installed) unlinkSync(link); // first, so that no delete can follow it
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(join(root, installed), { recursive: true });
  if (installed) symlinkSync(INSTALLED, link, 'junction');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return root;
}

/** Files of a project whose `command` is the given script, installed the way npm does it on Windows and pnpm everywhere. */
const fake = (command, script) => ({
  [`node_modules/.bin/${command}`]: `#!/bin/sh\nexec node  "$basedir/../fake/${command}.cjs" "$@"\n`,
  ...(script === null ? {} : { [`node_modules/fake/${command}.cjs`]: script }),
});

/** What a fake tsc runs to write its build record. The adapter's last argument names that file. */
const writeRecord = (text) => `require('fs').writeFileSync(process.argv.at(-1), '${text}');`;

/** One adapter run. Every run must leave the project and its temp folder as they were. */
async function run(t, cwd, args, onStart = () => {}) {
  const temp = mkdtempSync(join(tmpdir(), 'moe-lint-temp-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const before = snapshot(cwd);
  const result = await new Promise((done) => {
    const child = execFile(process.execPath, [ADAPTER, ...args], { cwd, env: { ...process.env, PWD: cwd, TMPDIR: temp, TEMP: temp, TMP: temp } },
      (error, stdout, stderr) => done({ exit: error ? error.code : 0, stdout, stderr }));
    onStart(child, temp);
  });
  assert.deepEqual(snapshot(cwd), before, 'the project changed');
  assert.deepEqual(readdirSync(temp), [], 'the temp folder was not cleaned');
  return { ...result, report: daemon.parseDiagnosticReport(result.stdout, true) };
}

const bare = (finding) => { const { fingerprint, ...rest } = finding; assert.match(fingerprint, /^sha256:/); return rest; };

/** Exit 2 and an incomplete report whose only finding is this rule, with a message that matches. */
function assertNotRun({ exit, report, stderr }, tool, rule, message) {
  assert.equal(exit, 2, stderr);
  assert.deepEqual([report.tool, report.status, report.reason, report.coverage.checked], [tool, 'incomplete', 'complete is false', 0]);
  assert.deepEqual(report.findings.map((finding) => [finding.rule, finding.severity]), [[rule, 'error']]);
  assert.match(report.findings[0].message, message);
}

function assertNoHostPath(message, root) {
  for (const host of [root, REPO, tmpdir()]) {
    assert.ok(!message.replaceAll('\\', '/').toLowerCase().includes(host.replaceAll('\\', '/').toLowerCase()), message);
  }
}

/** The daemon's repair policy answers `repair` for a check run that ended this way. */
function assertRepair(exitCode, outputTail) {
  const run = { id: 'run-1', candidateId: 'c1', command: 'x', exitCode, outcome: 'code-failure', outputTail, planRevision: 1, createdAt: '' };
  const { action } = daemon.decideRepair({ planRevision: 1, approvedPlanRevision: 1, candidates: [{ id: 'c1', treeSha: 't' }], runs: [run],
    policy: daemon.DEFAULT_REPAIR_POLICY });
  assert.equal(action, 'repair');
}

describe('compiler and lint adapter', { concurrency: 4 }, () => {
  describe('a tool that cannot run is named, exit 2', { concurrency: 4 }, () => {
    const tsconfig = { 'app/tsconfig.json': {}, 'app/a.ts': '' };
    const crash = (body) => ({ 'tsconfig.json': {}, 'a.ts': '', ...fake('tsc', body) });
    const rows = [
      ['tsc is not installed', 'typescript', 'tool-unavailable', /\btsc\b/, { 'tsconfig.json': {} }],
      ['eslint is not installed', 'eslint', 'tool-unavailable', /\beslint\b/, { 'a.js': '' }],
      ['tsc is installed only above the working directory', 'typescript', 'tool-unavailable', /\btsc\b/,
        { ...tsconfig, ...fake('tsc', "console.log(process.cwd() + '/a.ts')") }, { cwd: 'app' }],
      ['the script behind the command is missing', 'typescript', 'tool-unavailable', /\btsc\b/, crash(null)],
      ['tsc misses a module of its own', 'typescript', 'tool-unavailable', /'\.\/lib\.js'/, crash("require('./lib.js')")],
      ['an ESLint plugin is missing', 'eslint', 'tool-unavailable', /'eslint-plugin-nope'/,
        { 'a.js': '', 'eslint.config.mjs': "import nope from 'eslint-plugin-nope'; export default [nope];" }, { installed: '.' }],
      ['there is no ESLint config', 'eslint', 'tool-failed', /eslint exited with 2/, { 'a.js': '' }, { installed: '.' }],
      ['there is no tsconfig.json', 'typescript', 'tool-failed', /^tsc checked no file: TS5058 .*'tsconfig\.json'/, { 'a.ts': '' }, { installed: '.' }],
      ['the target is outside the working directory', 'typescript', 'tool-failed', /outside/,
        { ...tsconfig, 'tsconfig.json': {}, 'app/node_modules/x': '' }, { cwd: 'app', args: ['--target=../tsconfig.json'] }],
      ['a junction takes the target outside', 'typescript', 'tool-failed', /outside/, {}, { installed: '.', args: ['--target=node_modules/typescript'] }],
      ['the tool prints nothing and exits 0', 'typescript', 'tool-failed', /checked no file/, crash('')],
      ['ESLint prints no JSON and exits 0', 'eslint', 'tool-failed', /eslint exited with 0/, { 'a.js': '', ...fake('eslint', "console.log('ok')") }],
      ['the tool fails without a finding', 'typescript', 'tool-failed', /tsc exited with 1/, crash("console.log(process.cwd() + '/a.ts'); process.exitCode = 1")],
      ['the tool exits 0 with a finding', 'typescript', 'tool-failed', /tsc exited with 0/,
        crash("console.log('a.ts(1,1): error TS1: no\\n' + process.cwd() + '/a.ts')")],
      ['the tool dies after a finding', 'typescript', 'tool-failed', /tsc (?:was ended by SIGKILL|exited with 1)/,
        crash("require('fs').writeSync(1, process.cwd() + '/a.ts\\n'); process.kill(process.pid, 'SIGKILL')")],
    ];
    for (const [name, tool, rule, message, files, { installed = '', cwd = '.', args = [] } = {}] of rows) {
      test(name, async (t) => {
        const root = project(t, files, installed);
        const result = await run(t, join(root, cwd), [tool, ...args]);
        assertNotRun(result, tool, rule, message);
        assertNoHostPath(result.report.findings[0].message, root);
      });
    }
  });

  describe('typescript', { concurrency: 4 }, () => {
    // Its own package.json, so tsc runs in packages/app while the report's paths stay relative to the root. A composite
    // project writes build info, and explainFiles replaces the file list, unless the adapter overrides both.
    const app = (compilerOptions) => ({
      'package.json': {}, 'packages/app/package.json': {},
      'packages/app/tsconfig.json': { compilerOptions: { strict: true, composite: true, explainFiles: true, types: [], ...compilerOptions }, include: ['src'] },
      'packages/app/src/box.ts': 'const box: { item?: { size: number } } = {};\n\nexport const size: number = box.item.size;\n',
    });
    const TARGET = '--target=packages/app/tsconfig.json';
    const typeError = {
      rule: 'TS18048', severity: 'error', message: "'box.item' is possibly 'undefined'.",
      path: 'packages/app/src/box.ts', symbol: 'box.item.size', range: { startLine: 3, startColumn: 29 },
    };

    const tsc6 = fake('tsc', `require(${JSON.stringify(join(INSTALLED, 'typescript/bin/tsc6'))})`);
    for (const [version, files, installed] of [['the installed tsc 7', {}, '.'], ['tsc 6, which exits 2', tsc6, '']]) {
      test(`a type error is a structured finding and a code failure to repair: ${version}`, async (t) => {
        const { exit, report, stdout } = await run(t, project(t, { ...app(), ...files }, installed), ['typescript', TARGET]);
        assert.deepEqual(report.findings.map(bare), [typeError]);
        assert.deepEqual([exit, report.tool, report.status, report.coverage], [1, 'typescript', 'complete', { total: 1, checked: 1, skipped: 0 }]);
        assertRepair(exit, stdout);
      });
    }
    test('tsc sees the real working directory when PWD names a link', { skip: process.platform === 'win32' && 'POSIX PWD' }, async (t) => {
      const link = join(project(t, app(), 'packages/app'), 'linked');
      symlinkSync('packages/app', link);
      const { exit, report } = await run(t, link, ['typescript']);
      assert.deepEqual([exit, report.findings.map(bare)], [1, [{ ...typeError, path: 'src/box.ts' }]]);
    });

    test("the same source passes once the project's own tsconfig allows it", async (t) => {
      const { exit, report } = await run(t, project(t, app({ strict: false })), ['typescript', TARGET]);
      assert.deepEqual([exit, daemon.isCleanReport(report), report.coverage.checked], [0, true, 1]);
    });

    test('findings carry no host path, no keyword symbol and no place outside the working directory', async (t) => {
      // semver comes from moe-vscode, anywhere on this host; dep is under a folder that also holds the working directory.
      const paths = { dep: ['../store/node_modules/dep/index.js'] };
      const root = project(t, {
        'store/node_modules/dep/index.js': '',
        'app/tsconfig.json': { extends: '../missing.json', compilerOptions: { strict: true, types: [], paths }, include: ['src', '../shared'] },
        'app/src/a.ts': "import semver from 'semver'; import dep from 'dep';\nexport function f(): { n: number } {\n  return { n: semver.x, s: 1 } as { n: string };\n}\n",
        'shared/b.ts': 'export const b: number = f;\n',
      }, 'app');
      const { exit, report } = await run(t, join(root, 'app'), ['typescript']);
      // Complete, although this project is neither composite nor incremental and so writes no build record of its own.
      assert.deepEqual([exit, report.status], [1, 'complete']);
      const found = Object.fromEntries(report.findings.map((finding) => [finding.rule, bare(finding)]));
      assert.deepEqual(found.TS5083, { rule: 'TS5083', severity: 'error', message: "Cannot read file '../missing.json'." });
      assert.deepEqual(found.TS2304, { rule: 'TS2304', severity: 'error', message: "Cannot find name 'f'." });
      assert.deepEqual([found.TS2322.path, found.TS2322.range, found.TS2322.symbol], ['src/a.ts', { startLine: 3, startColumn: 3 }, undefined]);
      assert.equal(found.TS2322.message, "Type '{ n: string; }' is not assignable to type '{ n: number; }'.\n"
        + "  Types of property 'n' are incompatible.\n    Type 'string' is not assignable to type 'number'.");
      assert.deepEqual(report.findings.filter(({ rule }) => rule === 'TS7016').map(({ message }) => /'([^']+)' implicitly/.exec(message)?.[1]).toSorted(),
        ['node_modules/dep/index.js', 'node_modules/semver/index.js']);
      for (const { message } of report.findings) assertNoHostPath(message, root);
    });

    // tsc skips its type check after the first five, so the type errors it would report are missing, not fixed. The last two
    // cannot show whether it ran.
    const failing = "console.log('a.ts(1,1): error TS1: no\\n' + process.cwd() + '/a.ts'); process.exitCode = 1;";
    for (const [name, rules, files, installed] of [
      ['a syntax error', ['TS1109'], { 'packages/app/src/broken.ts': 'export const c = ;\n' }],
      ['a mismatched JSX tag', ['TS17002'], { ...app({ jsx: 'preserve' }), 'packages/app/src/a.tsx': 'export const a = <div></span>;' }],
      ['a type in a JS file (tsc 6)', ['TS8010'], { ...app({ allowJs: true }), ...tsc6, 'packages/app/src/a.js': 'export const a: number = 1;' }, ''],
      ['an unusable option', ['TS2688'], app({ types: ['nope'] })],
      ['noCheck', [], app({ noCheck: true })],
      ['a missing build record', ['TS1'], fake('tsc', failing), ''],
      ['a build record from tsc 5.5', ['TS1'], fake('tsc', failing + writeRecord('{"program":{"fileNames":["a.ts"]}}')), ''],
    ]) {
      test(`${name} hides the type errors, so the report is incomplete`, async (t) => {
        const { exit, report } = await run(t, project(t, { ...app(), ...files }, installed), ['typescript', TARGET]);
        assert.deepEqual([exit, report.status, report.findings.map((finding) => finding.rule)], [rules.length ? 1 : 0, 'incomplete', rules]);
      });
    }
  });

  describe('eslint', { concurrency: 4 }, () => {
    const lint = (rules, files) => ({
      'eslint.config.mjs': `import parser from '@typescript-eslint/parser';
        import typescript from '@typescript-eslint/eslint-plugin';
        export default [{ ignores: ['ignored.ts'] }, { files: ['**/*.ts'], plugins: { typescript }, rules: ${JSON.stringify(rules)},
          languageOptions: { parser, parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } }];`,
      'tsconfig.json': { compilerOptions: { strict: true, types: [] }, include: ['src'] },
      ...files,
    });
    const FLOATING = 'typescript/no-floating-promises';
    const floating = { 'src/save.ts': 'const db = { save: async (id: number) => id };\nexport function run(): void {\n  db.save(1);\n}\n' };

    test('a floating promise is a structured finding and a code failure to repair', async (t) => {
      const { exit, report, stdout } = await run(t, project(t, lint({ [FLOATING]: 'error' }, floating)), ['eslint', '--target=src']);
      const [{ message, ...found }, ...others] = report.findings.map(bare);
      assert.deepEqual([found, others], [{ rule: FLOATING, severity: 'error', path: 'src/save.ts', symbol: 'db.save',
        range: { startLine: 3, startColumn: 3, endLine: 3, endColumn: 14 } }, []]);
      assert.match(message, /^Promises must be awaited/);
      assert.deepEqual([exit, report.tool, report.status, report.coverage], [1, 'eslint', 'complete', { total: 1, checked: 1, skipped: 0 }]);
      assertRepair(exit, stdout);
    });

    test("the same source is clean once the project's own config makes the rule a warning", async (t) => {
      const { exit, report } = await run(t, project(t, lint({ [FLOATING]: 'warn' }, floating)), ['eslint', '--target=src']);
      assert.deepEqual([exit, daemon.isCleanReport(report), report.findings.map(({ rule, severity }) => [rule, severity])], [0, true, [[FLOATING, 'warning']]]);
    });

    test('only an allowlisted rule carries its edit, whole or not at all', async (t) => {
      const source = ['\ufefflet n =', '  1;', '// eslint-disable-next-line no-debugger', 'if (!!n) n.toFixed();', `let long = '${'x'.repeat(2000)}';`,
        "let joined = 'a\u200db';", 'export { joined, long };', ''].join('\r\n');
      const { exit, report } = await run(t, project(t, lint({ 'prefer-const': 'error', 'no-extra-boolean-cast': 'error' }, { 'src/edit.ts': source })),
        ['eslint', '--target=src/edit.ts', '--fixable=no-undef,prefer-const']);
      assert.deepEqual([exit, report.findings.map(({ rule, severity, symbol, range, actual, expected }) => [rule, severity, symbol, range.startLine, actual, expected])], [1, [
        ['prefer-const', 'error', 'n', 1, 'let n =\n  1;', 'const n =\n  1;'],
        ['no-extra-boolean-cast', 'error', undefined, 4, undefined, undefined],
        ['prefer-const', 'error', 'long', 5, undefined, undefined],
        ['prefer-const', 'error', 'joined', 6, undefined, undefined],
        ['eslint-directive', 'warning', undefined, 3, undefined, undefined],
      ]]);
    });

    test('a file ESLint cannot parse is a code failure, and the report is incomplete', async (t) => {
      const root = project(t, lint({ 'no-var': 'warn' }, { 'src/broken.ts': 'var a = ;\n', 'src/fine.ts': 'export {};\n', 'loose.ts': 'export {};\n' }));
      const { exit, report } = await run(t, root, ['eslint']);
      assert.deepEqual([exit, report.status, report.findings.map(({ rule, severity, path, range }) => [rule, severity, path, range])], [1, 'incomplete', [
        ['parse-error', 'error', 'loose.ts', undefined],
        ['parse-error', 'error', 'src/broken.ts', { startLine: 1 }],
      ]]);
      assert.match(report.findings[0].message, /^Parsing error: loose\.ts was not found by the project service/);
    });

    test('an ignored target is counted as skipped, not as a finding, and nothing was checked', async (t) => {
      const result = await run(t, project(t, lint({}, { 'ignored.ts': 'export {};\n' })), ['eslint', '--target=ignored.ts']);
      assertNotRun(result, 'eslint', 'tool-failed', /^eslint checked no file$/);
      assert.deepEqual(result.report.coverage, { total: 1, checked: 0, skipped: 1 });
    });

    test('a report over the cap keeps its errors and is incomplete', async (t) => {
      const root = project(t, { 'a.js': '', ...fake('eslint', `
        const messages = Array.from({ length: 5000 }, (_, i) => ({ ruleId: 'r', severity: i === 4999 ? 2 : 1, message: 'é' + i, line: 1, column: 1 }));
        process.stdout.write(JSON.stringify([{ filePath: process.cwd() + '/a.js', messages }]));
        process.exitCode = 1;`) }, '');
      const { exit, report, stdout } = await run(t, root, ['eslint']);
      const [first, second] = report.findings;
      assert.deepEqual([exit, report.reason, first.severity, first.message, second.message], [1, 'complete is false', 'error', 'é4999', 'é0']);
      const bytes = Buffer.byteLength(stdout);
      assert.ok(bytes <= 262_144 && bytes > 262_000, `${bytes} bytes`);
    });

    test('a position that is not a place in the file is left out', async (t) => {
      const root = project(t, { 'a.js': 'let a;\n', ...fake('eslint', `
        const at = (line, column, endLine, endColumn) => ({ ruleId: 'r', severity: 1, message: 'm', line, column, endLine, endColumn });
        console.log(JSON.stringify([{ filePath: process.cwd() + '/a.js', messages: [at(0, 0), at(1, 0), at(1, 5, 1, 2), at(1, 5, 2, 1)] }]));`) }, '');
      const { report } = await run(t, root, ['eslint']);
      assert.deepEqual(report.findings.map(({ range }) => range),
        [undefined, { startLine: 1 }, { startLine: 1, startColumn: 5 }, { startLine: 1, startColumn: 5, endLine: 2, endColumn: 1 }]);
    });
  });

  test('bad arguments print the usage and no report, exit 2', async (t) => {
    const root = project(t, {}, '');
    const bad = [[], ['tsc'], ['toString'], ['eslint', 'src'], ['eslint', '--fix'], ['eslint', '--target='], ['eslint', '--target', 'src'],
      ['eslint', '--fixable=a', '--fixable=b']];
    const results = await Promise.all(bad.map((args) => run(t, root, args)));
    assert.deepEqual(results.map(({ exit, stdout, stderr }) => [exit, stdout, stderr.startsWith('usage: ')]), bad.map(() => [2, '', true]));
  });

  test('SIGTERM ends the tool, reports it and still deletes the temp folder', { skip: process.platform === 'win32' && 'Windows cannot send SIGTERM' }, async (t) => {
    const root = project(t, { 'tsconfig.json': {}, ...fake('tsc', `${writeRecord('')} setTimeout(() => {}, 60_000);`) }, '');
    const result = await run(t, root, ['typescript'], async (child, temp) => {
      while (child.exitCode === null && !readdirSync(temp, { recursive: true }).some((name) => name.includes('/'))) await sleep(20);
      child.kill('SIGTERM');
    });
    assertNotRun(result, 'typescript', 'tool-failed', /tsc was ended by SIGTERM/);
  });
});
