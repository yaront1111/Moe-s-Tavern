import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/toolbox/property-check.mjs', import.meta.url));
const FAST_CHECK = fileURLToPath(new URL('../../node_modules/fast-check', import.meta.url));
const TIMEOUT = 60_000;

const define = (properties: string, setup = '') => `import * as fc from 'fast-check';\n${setup}\nexport default { ${properties} };\n`;
const holds = (id: string) => `'${id}': fc.property(fc.nat(), (n) => n >= 0)`;
const fails = (id: string) => `'${id}': fc.property(fc.constant(1), () => false)`;
const fake = (folder: string, version: string) => ({ 'a.mjs': define(holds('p')), [`${folder}/fast-check/package.json`]: JSON.stringify({ version }) });

const TEMP = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'moe property-')));
const links: string[] = [];
afterAll(() => {
  for (const path of links) fs.unlinkSync(path); // first, so that no delete can follow one
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5 });
});
function link(target: string, path: string) {
  fs.symlinkSync(target, path, 'junction');
  links.push(path);
}

/** A temp project of {path: text}, with the daemon's own fast-check linked into its node_modules unless the files bring one. */
function project(files: Record<string, string>) {
  const root = join(fs.mkdtempSync(join(TEMP, 'p')), 'project');
  fs.mkdirSync(join(root, 'node_modules'), { recursive: true });
  if (!Object.keys(files).some((path) => path.includes('fast-check'))) link(FAST_CHECK, join(root, 'node_modules/fast-check'));
  for (const [path, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), text);
  }
  return root;
}

async function check(cwd: string, args: string[]) {
  const { exit, stdout, stderr } = await new Promise<{ exit: unknown; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { cwd }, (error, out, err) => done({ exit: error ? error.code : 0, stdout: out, stderr: err }));
  });
  expect(stdout, 'the report names the host folder').not.toContain(basename(dirname(cwd)));
  const report = parseDiagnosticReport(stdout, true);
  const actual = report.findings.map((finding) => finding.actual === undefined ? undefined : JSON.parse(finding.actual));
  return { exit, stdout, stderr, report, actual, clean: isCleanReport(report), rules: report.findings.map(({ rule, symbol, path }) => `${rule} ${symbol ?? path}`) };
}

// The door may not be open and locked at once. Locking an open door does nothing, so only lock, open can break it.
const door = (opens: string) => define(`'door is never open and locked': fc.property(
  fc.array(fc.constantFrom('close', 'open', 'unlock', 'lock')), (actions) => {
    let [open, locked] = [false, false];
    for (const action of actions) {
      if (action === 'open') open = ${opens};
      if (action === 'close') open = false;
      if (action === 'lock') locked = !open;
      if (action === 'unlock') locked = false;
      if (open && locked) throw new Error('open and locked');
    }
  })`);

it.concurrent('shrinks a broken state machine, replays it by seed and path, and does not call a passing replay clean', async () => {
  const cwd = project({ 'door.mjs': door('true') });
  const found = await check(cwd, ['--module=door.mjs']);
  const [{ path, fastCheck, ...rest }] = found.actual;
  expect(rest).toEqual({ seed: 1, runs: 100, minimal: true, reproduced: true, error: 'Error: open and locked', counterexample: '[["lock","open"]]' });
  expect(fastCheck).toMatch(/^5\./);
  expect(found).toMatchObject({ exit: 1, report: { tool: 'property-check', status: 'complete', coverage: { total: 1, checked: 1, skipped: 0 },
    findings: [{ rule: 'property-counterexample', severity: 'error', path: 'door.mjs', symbol: 'door is never open and locked' }] } });

  const replay = ['--module=door.mjs', '--property=door is never open and locked', '--seed=1', `--path=${path}`];
  expect((await check(cwd, replay)).actual).toEqual(found.actual);

  fs.writeFileSync(join(cwd, 'door.mjs'), door('!locked'));
  expect(await check(cwd, replay)).toMatchObject({ exit: 0, clean: false, rules: ['property-replay-passes door is never open and locked'],
    report: { status: 'complete', coverage: { total: 1, checked: 0, skipped: 1 } } });
}, TIMEOUT);

const CAP = '--seconds=5';
const FOREVER = 'for (;;);';
const NEVER = 'new Promise(() => {})';
const only = (body: string, setup = '') => ({ 'a.mjs': define(`p: fc.property(fc.integer({ min: 0, max: 1000 }), (n) => { ${body} })`, setup) });
it.concurrent.each<[string, Record<string, string>, string[], number, string[], object?]>([
  ['an invariant that holds, whatever its module prints', only('console.log(n)', "console.log('hello')"), [], 0, ['property-holds p'],
    { seed: 1, runs: 100 }],
  ['an endless loop', { 'a.mjs': define(`${holds('first')}, loop: fc.property(fc.nat(), () => { ${FOREVER} }), ${holds('last')}`) },
    [CAP], 2, ['property-timeout loop', 'property-holds first', 'property-skipped last'], { seed: 1, runs: 100 }],
  ['a loop entered while shrinking', only(`if (n > 100) return false; if (n > 50) ${FOREVER}`), [CAP], 1,
    ['property-counterexample p'], { minimal: false }],
  ['a promise that never settles', { 'a.mjs': define(`p: fc.asyncProperty(fc.nat(), () => ${NEVER})`) }, [CAP], 2, ['property-timeout p']],
  ['a module that never loads', only('', `await ${NEVER};`), [CAP], 2, ['property-timeout a.mjs']],
  ['a module that never loads, among others', { 'a.mjs': define(holds('p')), 'b.mjs': `await ${NEVER};`, 'c.mjs': define(holds('r')) },
    ['--module=b.mjs', '--module=c.mjs', CAP], 2, ['property-timeout b.mjs', 'module-skipped c.mjs', 'property-skipped p']],
  ['a property that exits', only('process.exit(0)'), [], 2, ['property-crashed p'], { error: 'the thread exited with code 0' }],
  ['a generator that throws', { 'a.mjs': define("p: fc.property(fc.nat().map(() => { throw new Error('no') }), () => {})") }, [], 2,
    ['property-crashed p'], { error: 'Error: no' }],
  ['a module that exits', only('', 'process.exit(0);'), [], 2, ['module-failed a.mjs']],
  ['inputs that are all discarded', only('fc.pre(false)'), [], 2, ['property-exhausted p']],
  ['a replay whose inputs are all discarded', only('fc.pre(false)'), ['--property=p', '--path=0'], 2, ['property-exhausted p']],
  ['a property that fails once', only('return ++calls !== 1', 'let calls = 0;'), [], 1, ['property-counterexample p'],
    { minimal: false, reproduced: false }],
  ['a generator that is not seeded', { 'a.mjs': define('p: fc.property(fc.nat().map(() => ++calls), () => false)', 'let calls = 0;') }, [], 1,
    ['property-counterexample p'], { reproduced: false }],
  ['one chosen property', { 'a.mjs': define(`${holds('one')}, ${fails('two')}`) }, ['--property=one'], 0,
    ['property-holds one', 'property-skipped two']],
  ['a path past the last input', { 'a.mjs': define(fails('p')) }, ['--property=p', '--path=0:9'], 2, ['property-replay-missed p']],
  ['a path through no input', { 'a.mjs': define(fails('p')) }, ['--property=p', '--path=0:9:0'], 2, ['property-replay-missed p']],
  ['an id that two modules define', { 'a.mjs': define(fails('p')), 'b.mjs': define(holds('p')) }, ['--module=b.mjs'], 2,
    ['property-duplicate p', 'property-skipped p']],
  ['an id that no module defines', { 'a.mjs': define(holds('p')) }, ['--property=q'], 2, ['property-undefined q', 'property-skipped p']],
  ['a chosen id while a module is broken', { 'a.mjs': define(holds('p')), 'b.mjs': "import './missing.mjs';" }, ['--module=b.mjs', '--property=q'], 2,
    ['module-failed b.mjs', 'property-skipped p'], { error: expect.stringMatching(/Cannot find module '\.[\\/]missing\.mjs'/) }],
  ['an error that names a file URL', { 'a.mjs': "import './x.json';", 'x.json': '{}' }, [], 2, ['module-failed a.mjs'],
    { error: expect.stringContaining('"./x.json"') }],
  ['a generator that throws while shrinking', { 'a.mjs': define(
    "p: fc.property(fc.integer({ min: 0, max: 1000 }).map((n) => { if (n < 100) throw new Error('no'); return n; }), () => false)") }, [], 1,
    ['property-counterexample p'], { minimal: false, reproduced: true }],
  ['a path and a counterexample that are too long', { 'a.mjs': define( // every shrink turns one more 1 into 0, so the path grows by a step for each
    "p: fc.property(fc.array(fc.nat(1), { minLength: 1200, maxLength: 1200 }), () => { throw new Error('\"\\u200b'.repeat(3000)) })") }, [], 1,
    ['property-counterexample p'], { path: null, minimal: true, reproduced: true, error: expect.stringMatching(/^Error: ("\u200b)+"?…$/),
      counterexample: expect.stringMatching(/^\[\[(0,){680,}0?…$/) }], // it fills the rest of actual's 2000 characters
  ['a module without properties', { 'a.mjs': 'export default {};' }, [], 2, ['module-failed a.mjs']],
  ['a value that is no property', { 'a.mjs': define(`${holds('p')}, q: fc.nat()`) }, [], 2, ['module-failed a.mjs']],
  ['an id that the report would alter', { 'a.mjs': define(holds('p\\u200b')) }, [], 2, ['module-failed a.mjs']],
  ['a missing module', {}, [], 2, ['module-failed a.mjs']],
  ['a fast-check from above the project', fake('../node_modules', '5.0.1'), [], 2, ['tool-unavailable a.mjs'], { error: 'Error: no fast-check' }],
  ['a fast-check that is too old', fake('node_modules', '4.10.3'), [], 2, ['tool-unavailable a.mjs'], { error: 'Error: fast-check 4.10.3 is too old' }],
])('%s', async (_name, files, args, exit, rules, actual) => {
  const result = await check(project(files), ['--module=a.mjs', ...args]);
  expect([result.stderr, result.exit, result.rules]).toEqual(['', exit, rules]);
  expect(result.report.status).toBe(exit === 2 || args.includes(CAP) ? 'incomplete' : 'complete');
  expect(result.report.coverage?.total, 'counted but not listed').toBe(result.report.findings.filter(({ path, symbol }) => path && symbol).length);
  expect(result.clean).toBe(rules.length === 1 && rules[0].startsWith('property-holds'));
  if (actual) expect(result.actual[0]).toMatchObject(actual);
}, TIMEOUT);

it.concurrent.each([['holds', 2], ['counterexample', 1]])('cuts a report that is too long, errors first: %s', async (last, exit) => {
  const many = Array.from({ length: 1500 }, (_, i) => holds(`p${i}`)).join();
  const result = await check(project({ 'a.mjs': define(`${many}, ${last === 'holds' ? holds('last') : fails('last')}`) }), ['--module=a.mjs', '--runs=1']);
  expect([result.exit, result.report.status, result.report.coverage?.checked]).toEqual([exit, 'incomplete', 1501]);
  expect(result.rules[0]).toBe(exit === 1 ? 'property-counterexample last' : 'property-holds p0');
  expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
}, TIMEOUT);

it.concurrent('refuses arguments outside its limits and modules outside the project', async () => {
  const cwd = project({ 'a.mjs': define(holds('p')), '../x.mjs': define(holds('p')), '../out/x.mjs': define(holds('p')) });
  link(join(cwd, '../out'), join(cwd, 'link'));
  const refused = [[], ['--module=../x.mjs'], ['--module=link/x.mjs'], ...['--runs=10001', '--runs=0', '--seconds=541', '--seed=2147483648', '--seed=1.5',
    '--path=0', '--verbose=1', 'a.mjs'].map((flag) => ['--module=a.mjs', flag]), ['--module=a.mjs', '--property=p', '--path=0:'],
    ['--module=a.mjs', '--runs=5', '--runs=5']];
  await Promise.all(refused.map(async (args) => {
    expect(await check(cwd, args), args.join(' ')).toMatchObject({ exit: 2, stdout: '', stderr: expect.stringContaining('usage: ') });
  }));
}, TIMEOUT);
