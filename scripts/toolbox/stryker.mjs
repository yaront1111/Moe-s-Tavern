// Guest only. Requires approved local dependencies. EX-03 owns the process-tree deadline and VM disposal.
// Native stdout contains sources and must go only to the mutation adapter, not a user or log.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';

const root = fs.realpathSync('.'), plugin = '@stryker-mutator/vitest-runner';
function regular(file) {
  assert(fs.realpathSync(file) === file && fs.lstatSync(file).isFile());
  return file;
}

function read(file, max = 65536) {
  const fd = fs.openSync(regular(file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    assert(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= max);
    const data = Buffer.alloc(stat.size + 1);
    assert(fs.readSync(fd, data) === stat.size);
    return data.subarray(0, stat.size);
  } finally { fs.closeSync(fd); }
}

function run(lineArg, targetArg, ...extra) {
  const line = /^--line=([1-9]\d{0,4})$/.exec(lineArg)?.[1];
  const target = /^--target=(src\/[A-Za-z0-9_-]{1,64}\.ts)$/.exec(targetArg)?.[1];
  assert(!extra.length && line && +line <= 65536 && target && !/^src\/(con|prn|aux|nul|com\d|lpt\d)\./i.test(target));
  let cli;
  try {
    for (const name of ['@stryker-mutator/core', plugin, 'vitest']) {
      const dir = join(root, 'node_modules', name), pkg = JSON.parse(read(join(dir, 'package.json')));
      assert(pkg.name === name && pkg.version === (name === 'vitest' ? '5.1.2' : '10.2.0'));
      regular(join(dir, name === 'vitest' ? 'dist/node.js' : 'dist/src/index.js'));
    }
    cli = regular(join(root, 'node_modules/@stryker-mutator/core/bin/stryker.js'));
  } catch { process.exitCode = 2; return; }
  const cwd = fs.mkdtempSync(join(root, 'mutation-'));
  try {
    fs.mkdirSync(join(cwd, 'src'));
    for (const file of [target, target.slice(0, -3) + '.test.ts']) fs.writeFileSync(join(cwd, file), read(join(root, file)));
    fs.writeFileSync(join(cwd, 'job.json'), JSON.stringify({
      testRunner: 'vitest', plugins: [plugin], reporters: ['json'], jsonReporter: { fileName: 'out.json' },
      mutate: [target + ':' + line + '-' + line], concurrency: 1, inPlace: false, incremental: false, symlinkNodeModules: false,
    }));
    execFileSync(process.execPath, [cli, 'run', 'job.json'], {
      cwd, stdio: 'ignore', windowsHide: true, env: { CI: '1', TEMP: cwd, TMP: cwd, TMPDIR: cwd },
    });
    return read(join(cwd, 'out.json'), 262144);
  } finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
}

try {
  const report = run(...process.argv.slice(2));
  if (report) process.stdout.write(report);
} catch { process.exitCode = 3; }
