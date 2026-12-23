import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { isCleanReport, parseDiagnosticReport } from '../../packages/moe-daemon/src/toolbox/diagnostics.ts';
import { parseToolboxManifest } from '../../packages/moe-daemon/src/toolbox/manifest.ts';
import { replay } from './native.test.mjs';

const script = 'src/shop.js', settings = 'config/settings.env', generated = 'src/keys.txt';
const read = name => readFileSync(new URL(name, import.meta.url));
const fixtures = { [script]: 'process.env.SHOP_KEY\r\n', [settings]: 'SHOP_KEY=1\n' };
const row = { id: 'generated-keys', generator: 'keys.mjs', inputs: [script], output: generated };
const [parity] = JSON.parse(read('drift.json'));
const generator = `import { readFileSync } from 'node:fs';
if (process.env.MOE_REPLAY_SECRET || process.argv.length !== 3) process.exit(9);
process.stdout.write('generated\\n' + readFileSync(process.argv[2], 'utf8'));`;

function drift(files, exit, checked, skipped, rows, code = generator) {
  const root = mkdtempSync(join(tmpdir(), 'moe-drift-'));
  const cwd = join(root, 'source'), tool = join(root, 'tool');
  try {
    mkdirSync(cwd);
    mkdirSync(tool);
    copyFileSync(new URL('drift.mjs', import.meta.url), join(tool, 'drift.mjs'));
    writeFileSync(join(tool, 'drift.json'), typeof rows === 'object' ? JSON.stringify(rows) : rows ?? read('drift.json'));
    writeFileSync(join(tool, row.generator), code);
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(cwd, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    const run = spawnSync(process.execPath, ['../tool/drift.mjs'], { cwd, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, MOE_REPLAY_SECRET: 'PRIVATE' } });
    assert.equal(run.stderr, '');
    assert.equal(run.status, exit, run.stdout);
    const report = parseDiagnosticReport(run.stdout, true);
    assert.equal(report.tool, 'drift');
    assert.equal(isCleanReport(report), exit === 0);
    assert.deepEqual(report.coverage, { checked, skipped, total: checked + skipped });
    for (const [name, bytes] of Object.entries(files)) assert.equal(readFileSync(join(cwd, name), 'utf8'), bytes);
    return report.findings;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('parity flags code-only and config-only keys on the file missing each key', () => {
  drift(fixtures, 0, 1, 0);
  const findings = drift({ ...fixtures, [settings]: 'OTHER=1\nOTHER=2\n' }, 1, 1, 0);
  assert.deepEqual(findings.map(f => [f.path, f.symbol, f.severity]),
    [[settings, 'SHOP_KEY', 'error'], [script, 'OTHER', 'error']]);
});

test('generated output compares LF-normalized bytes and marks line one without rewriting', () => {
  drift({ ...fixtures, [generated]: 'generated\nprocess.env.SHOP_KEY\n' }, 0, 1, 0, [row]);
  const [finding] = drift({ ...fixtures, [generated]: 'generated\nstale\n' }, 1, 1, 0, [row]);
  assert.deepEqual([finding.path, finding.range, finding.severity], [generated, { startLine: 1 }, 'error']);
});

test('missing file, zero regex matches, and failed, empty or out-of-scope generators count as skipped', () => {
  const current = { ...fixtures, [generated]: 'current' };
  const emit = "process.stdout.write('current')";
  for (const [files, rows, code] of [
    [{ [script]: fixtures[script] }], [{ [script]: '// empty', [settings]: '# empty' }],
    [current, [row], `${emit}; process.exitCode = 1`],
    [{ ...fixtures, [generated]: '' }, [row], ''],
    [{ ...current, [script]: emit }, [{ ...row, generator: '../source/src/shop.js' }]],
  ]) assert.deepEqual(drift(files, 2, 0, 1, rows, code).map(f => f.severity), ['warning']);
  drift(fixtures, 2, 1, 1, [parity, row]);
});

for (const [name, rows, skipped] of [
  ['the fields of both shapes', [{ ...parity, ...row }], 1],
  ['an unknown field', [{ ...parity, left: { ...parity.left, flags: 'i' } }], 1],
  ['a repeated field', JSON.stringify([parity]).replace('{', '{"left":{},'), 0],
]) test(`a definition with ${name} is never reported as checked`, () => {
  const findings = drift({ ...fixtures, [generated]: 'generated\nstale\n' }, 2, 0, skipped, rows);
  assert.deepEqual(findings.map(f => f.severity), ['warning']);
});

const proto = 'proto/shop/v1/order.proto', api = 'api/openapi.yaml', alternate = 'api/revision.yaml';
const image = 'baseline/buf.binpb', baseline = 'baseline/openapi.yaml';
const config = '{"version":"v2","modules":[{"path":"proto"}],"lint":{"use":["STANDARD"]},"breaking":{"use":["FILE"]}}';
const buf = '/opt/moe/bin/buf', oas = '/opt/moe/bin/oasdiff';
const protoText = 'syntax = "proto3";\npackage shop.v1;\nmessage Order {\n  string id = 1;\n  string total = 2;\n}';
const apiText = `openapi: 3.0.0
info: {title: Shop, version: 1.0.0}
paths:
  /orders:
    get:
      operationId: listOrders
      parameters:
        - {name: shop, in: query, required: true, schema: {type: string}}
      responses: {'200': {description: OK}}
`;
const lintIssue = { path: proto, start_line: 7, start_column: 9, type: 'MESSAGE_PASCAL_CASE',
  message: 'Message name "line_item" should be PascalCase, such as "LineItem".' };
const breakingIssue = { path: proto, start_line: 5, start_column: 3, type: 'FIELD_SAME_TYPE',
  message: 'Field "2" with name "total" on message "Order" changed type from "int64" to "string".' };
const deletedFile = { start_line: 1, start_column: 1, end_line: 1, end_column: 1, type: 'FILE_NO_DELETE',
  message: 'Previously present file "shop/v1/item.proto" was deleted.' };
const removed = { id: 'api-removed-without-deprecation', text: 'API removed without deprecation', level: 3,
  operation: 'DELETE', path: '/orders', baseSource: { file: '../tool/' + baseline, line: 8, column: 5 } };
const required = { id: 'new-required-request-parameter', text: 'added the new required `query` request parameter `shop`', level: 3,
  operation: 'GET', path: '/orders', revisionSource: { file: api, line: 8, column: 13 } };
const cases = {
  'buf-lint': { probe: [[buf, '--version'], '1.76.0'], version: '1.76.0', pins: ['native.py'],
    argv: [buf, 'lint', '.', '--config', config, '--error-format', 'json'],
    files: { [proto]: protoText + '\nmessage line_item {}', 'buf.yaml': 'version: v2\nlint: {except: [MESSAGE_PASCAL_CASE]}' },
    out: JSON.stringify(lintIssue), native: 100, clean: '', failure: 1,
    locations: [[lintIssue.type, proto, undefined, { startLine: 7, startColumn: 9 }]] },
  'buf-breaking': { probe: [[buf, '--version'], '1.76.0'], version: '1.76.0', pins: [image],
    argv: [buf, 'breaking', '.', '--against', '../tool/' + image, '--config', config, '--error-format', 'json'],
    files: { [proto]: protoText, 'buf.yaml': 'version: v2\nbreaking: {except: [FIELD_SAME_TYPE]}' },
    out: JSON.stringify(breakingIssue) + '\n' + JSON.stringify(deletedFile), native: 100, clean: '', failure: 1,
    locations: [[breakingIssue.type, proto, undefined, { startLine: 5, startColumn: 3 }],
      [deletedFile.type, undefined, undefined, { startLine: 1, startColumn: 1 }]] },
  oasdiff: { probe: [[oas, '--version'], 'oasdiff version 1.46.0'], version: '1.46.0', pins: [baseline],
    argv: [oas, 'breaking', '../tool/' + baseline, api, '--format', 'json', '--fail-on', 'ERR', '--allow-external-refs=false', '--config', 'YAML_CONFIG'],
    files: { [api]: apiText, [alternate]: apiText, '.oasdiff.yaml': 'fail-on: WARN' },
    out: JSON.stringify([removed, required]), native: 1, clean: '[]', failure: 102,
    locations: [[removed.id, api, 'DELETE /orders', undefined], [required.id, api, 'GET /orders', { startLine: 8, startColumn: 13 }]] },
};

for (const [id, c] of Object.entries(cases)) test(`${id}: pinned argv, clean, findings and refusal cases`, () => {
  const exec = (calls, exit, args = [], pins = c.pins) => replay('contracts.py', [id, c.version, ...args], calls, c.files, exit, undefined, pins);
  const env = id === 'oasdiff' ? {} : { BUF_CACHE_DIR: 'TEMP_HOME' };
  const run = (out, code, exit) => exec([c.probe, [c.argv, out, code, '', env]], exit);
  assert.deepEqual(run(c.clean, 0, 0).coverage, { total: 1, checked: 1, skipped: 0 });
  const found = run(c.out, c.native, 1);
  assert.deepEqual(found.coverage, { total: 1, checked: 1, skipped: 0 });
  assert.deepEqual(found.findings.map(f => [f.rule, f.path, f.symbol, f.range]), c.locations);
  assert.ok(found.findings.every(f => f.severity === 'error'));
  for (const [out, code] of [[c.out, 0], [c.clean, c.native], ['', c.failure], ['{', c.native]]) run(out, code, 3);
  for (const banner of [null, c.probe[1].replace(c.version, c.version + '0')]) exec([[c.probe[0], banner]], 2);
  if (id === 'buf-lint') run(JSON.stringify(deletedFile), 100, 3);
  if (id === 'buf-breaking') {
    run(JSON.stringify({ ...breakingIssue, path: undefined }), 100, 3);
    for (const path of [null, 'buf.yaml']) run(JSON.stringify({ ...deletedFile, path }), 100, 3);
  }
  if (id === 'oasdiff') {
    run('', 0, 3);
    run('[]', 102, 3);
    exec([c.probe, [c.argv.map(arg => arg === api ? alternate : arg), '[]']], 0, ['--source=' + alternate]);
    for (const source of ['https://example.com/api.yaml', 'main:api/openapi.yaml', '../tool/' + baseline]) exec([], 3, ['--source=' + source]);
  }
  if (id !== 'buf-lint') exec([], 2, [], ['native.py']);
});

test('manifest pins shipped check sources and leaves project baselines unapproved', () => {
  const { tools } = parseToolboxManifest(read('moe-toolbox.json').toString('utf8'));
  for (const [id, version, entry, runtime, configs] of [
    ['drift', '1.0.0', 'drift.mjs', 'node', ['drift.json']],
    ...Object.entries(cases).map(([id, c]) => [id, c.version, 'contracts.py', 'python3', [...new Set(['native.py', ...c.pins])].sort()]),
  ]) {
    const tool = tools.find(t => t.id === id);
    assert.ok(tool, 'missing manifest entry: ' + id);
    assert.deepEqual([tool.version, tool.entry.path, tool.entry.runtime, tool.scope.write, tool.triggers, tool.outcomes],
      [version, entry, runtime, [], ['on-demand'], ['diagnostics']]);
    assert.deepEqual(tool.configs.map(c => c.path), configs);
    assert.deepEqual(tool.arguments, id === 'oasdiff' ? [{ name: 'source', type: 'path', required: false }] : []);
    assert.ok(tool.scope.read.every(path => !path.startsWith('baseline')));
    for (const pin of [tool.entry, ...tool.configs])
      assert.equal(pin.sha256, [image, baseline].includes(pin.path) ? '0'.repeat(64) : createHash('sha256').update(read(pin.path)).digest('hex'));
  }
});
