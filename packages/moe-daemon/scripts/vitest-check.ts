/**
 * Opt-in, from the pre-provisioned isolated package:
 *   node --import tsx scripts/vitest-check.ts
 *   node --import tsx scripts/vitest-check.ts --advisory=src/a.test.ts --changed=src/value.ts
 * Pin Node, package.json, package-lock.json (explicit configs entry for Vitest 5 + tsx), Vitest/TS
 * configs, tests, this script and its transitive imports. Approve literal argv, never substitute a
 * focus for a required command. Exit 0 only for clean full coverage, 1 for failures, 2 otherwise.
 * An advisory run is full too, unless static imports prove that only its test uses the changed file.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MAX_REPORT_BYTES } from '../src/toolbox/diagnostics.js';
import { projectPath } from '../src/toolbox/manifest.js';
import { isTest, selectTest, unavailable, vitestReport } from '../src/toolbox/vitestAdapter.js';

function read(path: string, limit: number) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (fs.realpathSync(path) !== resolve(path)) throw new Error('Unexpected link');
  const fd = fs.openSync(path, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Invalid file');
    const data = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, data) !== stat.size) throw new Error('Incomplete read');
    return data.subarray(0, stat.size);
  } finally { fs.closeSync(fd); }
}

// Inventory test names even for full runs: a coherent report missing a file is not a pass.
function inventory() {
  const paths = new Set(fs.readdirSync('.').filter(name => /^vite(st)?\.config\./i.test(name))), dirs = new Set(['src']);
  let remaining = 10_000;
  for (const dir of dirs) {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid directory');
    const stream = fs.opendirSync(dir);
    try {
      for (let item; (item = stream.readSync());) {
        if (--remaining < 0 || !(item.isFile() || item.isDirectory())) throw new Error('Invalid inventory');
        const file = projectPath('src', dir + '/' + item.name);
        if (item.isDirectory()) dirs.add(file);
        else if (/\.[cm]?[jt]sx?$/i.test(file)) paths.add(file);
      }
    } finally { stream.closeSync(); }
  }
  return paths;
}

function advisory(paths: Set<string>, tests: Set<string>, list: string, filter: string, changed: string) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true }), files = new Map<string, string>();
    // The full gate may run a test this scope never sees, such as a spec file. Nothing traced what that one uses.
    const listed: { file: string }[] = JSON.parse(decoder.decode(read(list, MAX_REPORT_BYTES)));
    if (!isDeepStrictEqual(listed.map(t => relative('', t.file).replaceAll('\\', '/')).sort(), [...tests].sort())) return;
    let room = 16 * 1024 * 1024;
    for (const path of paths) {
      const data = read(path, Math.min(room, 1024 * 1024));
      room -= data.length;
      files.set(path, decoder.decode(data));
    }
    return selectTest(paths, files, filter, changed);
  } catch { return undefined; } // Partial or unreadable source: leave Vitest unfiltered.
}

function run(args: string[]) {
  const [filter, changed] = ['--advisory=', '--changed='].map((prefix, i) =>
    args[i]?.startsWith(prefix) ? projectPath('argument', args[i].slice(prefix.length)) : '');
  if (args.length && (args.length !== 2 || !isTest(filter) || !/^src\/.+\.[cm]?[jt]sx?$/.test(changed))) return unavailable;
  const runner = resolve('node_modules/vitest/vitest.mjs');
  if (fs.realpathSync(runner) !== runner || !fs.statSync(runner).isFile()) return unavailable;
  const paths = inventory(), tests = new Set([...paths].filter(isTest));
  const temp = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'vitest-')), output = join(temp, 'result.json'), list = join(temp, 'files.json');
  const vitest = (...argv: string[]) => spawnSync(process.execPath, [runner, ...argv], {
    stdio: 'ignore', windowsHide: true, timeout: 120_000, killSignal: 'SIGKILL',
    // CI mode refuses .only and missing snapshots instead of creating them.
    env: { CI: '1', TMPDIR: temp, TMP: temp, TEMP: temp },
  }).status;
  try {
    if (filter) vitest('list', '--filesOnly', '--json=' + list);
    const focus = filter ? advisory(paths, tests, list, filter, changed) : undefined;
    const exit = vitest('run', '--reporter=json', '--includeTaskLocation', '--outputFile=' + output, ...focus ? [focus] : []);
    return vitestReport(read(output, MAX_REPORT_BYTES), exit, process.cwd(), tests, focus);
  } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
}

let result = unavailable;
try { result = run(process.argv.slice(2)); } catch { /* Missing pins, output or safe inventory. */ }
process.exitCode = result.exit;
process.stdout.write(result.json);
