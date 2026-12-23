// Copy the entry and its pinned drift.json, then adjust scope.read and re-pin the LF bytes.
// Generated row example: {"id":"keys","generator":"keys.mjs","inputs":["src/shop.js"],"output":"src/keys.txt"}
// Pin the generator as another config. It receives source-relative inputs and prints generated text inside the offline guest.
// A row has exactly the fields of one shape, parity (see drift.json) or generated; any other row is skipped, never partly checked.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = realpathSync('.'), tool = realpathSync(dirname(fileURLToPath(import.meta.url))), limit = 1 << 20;
function file(root, path) {
  if (typeof path !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split('/').some(p => p === '.' || p === '..')) throw Error();
  const full = resolve(root, path), stat = statSync(full);
  if (!stat.isFile() || stat.size > limit || realpathSync(full) !== full) throw Error();
  return full;
}
const lf = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n?/g, '\n');
const read = (root, path) => lf(readFileSync(file(root, path)));
const fields = value => Object.keys(value).sort().join();
const keyCount = json => json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, '').split(':').length - 1; // colons outside strings
function names(side) {
  if (fields(side) !== 'path,pattern' || typeof side.pattern !== 'string') throw Error();
  const found = new Set(Array.from(read(source, side.path).matchAll(new RegExp(side.pattern, 'gm')), m => m[1]));
  if (!found.size || found.has(undefined) || found.has('')) throw Error();
  return found;
}

function check(row) {
  const error = (path, details) => ({ rule: row.id, severity: 'error', path, ...details });
  const shape = fields(row);
  if (shape === 'id,left,right') {
    const left = names(row.left), right = names(row.right);
    return [[left, right, row.right.path], [right, left, row.left.path]].flatMap(([a, b, path]) =>
      [...a].filter(key => !b.has(key)).map(symbol => error(path, { symbol, message: 'Name is missing' })));
  }
  if (shape !== 'generator,id,inputs,output' || !Array.isArray(row.inputs)) throw Error();
  const expected = read(source, row.output);
  for (const input of row.inputs) file(source, input);
  const run = spawnSync(process.execPath, [file(tool, row.generator), ...row.inputs], {
    env: {}, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: limit, timeout: 10000, killSignal: 'SIGKILL',
  });
  if (run.error || run.status !== 0 || !run.stdout.length) throw Error();
  return lf(run.stdout) === expected ? [] : [error(row.output, { message: 'Generated output differs', range: { startLine: 1 } })];
}

const report = (complete, checked, skipped, findings) =>
  JSON.stringify({ moeReport: 1, tool: 'drift', complete, coverage: { total: checked + skipped, checked, skipped }, findings });
const warning = rule => ({ rule, severity: 'warning', message: 'Could not run drift check' });
try {
  const text = read(tool, 'drift.json'), rows = JSON.parse(text);
  // JSON.parse keeps only the last of a repeated key, so a definition could vanish unseen.
  if (!Array.isArray(rows) || !rows.length || keyCount(text) !== keyCount(JSON.stringify(rows))) throw Error();
  const findings = [];
  let skipped = 0;
  for (const row of rows) {
    const id = typeof row?.id === 'string' && /^[\w.-]{1,128}$/.test(row.id) ? row.id : null;
    try {
      if (!id) throw Error();
      for (const finding of check(row)) findings.push(finding);
    } catch { skipped++; findings.push(warning(id ?? 'drift-skipped')); }
  }
  const json = report(true, rows.length - skipped, skipped, findings);
  if (Buffer.byteLength(json) >= 262144) throw Error();
  console.log(json);
  process.exitCode = findings.some(f => f.severity === 'error') ? 1 : skipped ? 2 : 0;
} catch {
  console.log(report(false, 0, 0, [warning('drift-failed')]));
  process.exitCode = 2;
}
