import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseToolboxManifest } from '../../packages/moe-daemon/src/toolbox/manifest.ts';
import { replay } from './native.test.mjs';

const shellFile = '-build.sh', yamlFile = '.github/workflows/ci.yml';
const shell = comments => ({ comments });
const shellRow = { file: './' + shellFile, line: 2, endLine: 2, column: 6, endColumn: 8,
  level: 'info', code: 2086, message: 'PRIVATE', fix: null };
const tables = {
  shellcheck: {
    version: '0.9.0', probe: ['--version', 'ShellCheck - shell script analysis tool\nversion: 0.9.0\nlicense: GNU General Public License, version 3'],
    files: [shellFile], argv: files => ['--norc', '--format=json1', ...files],
    clean: shell([]), finding: shell([shellRow]),
    item: { path: shellFile, rule: 'SC2086', severity: 'info', range: { startLine: 2, startColumn: 6 } },
  },
  actionlint: {
    version: '1.7.12', probe: ['-version', 'v1.7.12\ninstalled by building from source'],
    files: [yamlFile], argv: files => ['-no-color', '-config-file', 'CONFIG', '-shellcheck=', '-pyflakes=', '-format', '{{json .}}', ...files],
    clean: [], finding: [{ filepath: yamlFile, kind: 'syntax-check', line: 1, column: 0, message: 'PRIVATE' }],
    item: { path: yamlFile, rule: 'syntax-check', severity: 'error', range: { startLine: 1 } },
  },
};
function check(id, out, code, exit, { files = tables[id].files, clean = exit === 0 } = {}) {
  const row = tables[id], bin = '/opt/moe/bin/' + id;
  const [flag, banner] = row.probe;
  return replay('build_checks.py', [id, row.version], [
    [[bin, flag], banner], [[bin, ...row.argv(files.map(f => './' + f).sort())], out, code],
  ], files, exit, clean);
}
for (const [id, row] of Object.entries(tables)) test(`${id}: captures, coverage, argv and unavailable tool`, () => {
  assert.deepEqual(check(id, JSON.stringify(row.clean), 0, 0).coverage, { total: 1, checked: 1, skipped: 0 });
  const [finding] = check(id, JSON.stringify(row.finding), 1, 1, { clean: id === 'shellcheck' }).findings;
  const { path, rule, severity, range } = finding;
  assert.deepEqual({ path, rule, severity, range }, row.item);
  for (const [out, code] of [['', 0], ['{', 0], [JSON.stringify(row.finding), 0], [JSON.stringify(row.clean), 1]])
    check(id, out, code, 3);
  for (const banner of [null, row.probe[1].replace(row.version, row.version + '0')])
    replay('build_checks.py', [id, row.version], [[['/opt/moe/bin/' + id, row.probe[0]], banner]], row.files, 2);
  replay('build_checks.py', [id, row.version], [], ['unrelated.txt'], 3);
});
test('ShellCheck skips unsupported scripts and rejects exit 2 even with empty comments', () => {
  const file = 'unsupported.sh', out = shell([{ ...shellRow, file, level: 'error', code: 1071 },
    { ...shellRow, level: 'style', code: 2006 }]);
  const r = check('shellcheck', JSON.stringify(out), 1, 1, { files: [shellFile, file] });
  assert.deepEqual(r.coverage, { total: 2, checked: 1, skipped: 1 });
  assert.deepEqual(r.findings.map(f => [f.path, f.rule, f.severity]),
    [[file, 'SC1071', 'warning'], [shellFile, 'SC2006', 'info']]);
  check('shellcheck', JSON.stringify(shell([])), 2, 3);
});

const psFile = '$(x)/a b; c.ps1', psModule = '-module.psm1';
const psCmd = [
  "$ErrorActionPreference = 'Stop'",
  "$module = '/opt/moe/powershell/Modules/PSScriptAnalyzer/1.25.0/PSScriptAnalyzer.psd1'",
  'if (!(Test-Path -LiteralPath $module -PathType Leaf)) { exit 2 }',
  '$m = Import-Module -Name $module -PassThru',
  '$pwsh = [string]$PSVersionTable.PSVersion',
  '$version = [string]$m.Version',
  '$files = @()',
  "if ($pwsh -eq '7.7.1' -and $version -eq '1.25.0') {",
  '  $files = @(foreach ($f in (ConvertFrom-Json $env:MOE_FILES)) {',
  '    @{path=$f; findings=@(Invoke-ScriptAnalyzer -Path ([WildcardPattern]::Escape($f)) -Settings @{} -ErrorAction Stop |',
  '      Select-Object RuleName,Severity,Message,Line,Column,ScriptName)}',
  '  })',
  '}',
  'ConvertTo-Json -Compress -Depth 6 -InputObject @{pwsh=$pwsh; module=$version; files=$files}',
].join('\n');
const psVersions = { pwsh: '7.7.1', module: '1.25.0' };
const psCapture = (...findings) => ({ ...psVersions,
  files: [{ path: './' + psModule, findings: [] }, { path: './' + psFile, findings }] });
const psFinding = { RuleName: 'PSAvoidUsingCmdletAliases', Severity: 1, Message: 'PRIVATE', Line: 2, Column: 1, ScriptName: 'a b; c.ps1' };
test('PSScriptAnalyzer: exact script and data-only paths, versions, coverage and failure', () => {
  const files = [psFile, psModule], argv = ['/opt/moe/bin/pwsh', '-NoProfile', '-NonInteractive', '-Command', psCmd];
  const env = { MOE_FILES: JSON.stringify(files.map(f => './' + f)), POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off' };
  const run = (out, code, exit, clean) => replay('build_checks.py', ['psscriptanalyzer', '1.25.0'], [[argv, out, code, '', env]],
    [...files, '$(x)/PSScriptAnalyzerSettings.psd1'], exit, clean);
  assert.deepEqual(run(JSON.stringify(psCapture()), 0, 0).coverage, { total: 2, checked: 2, skipped: 0 });
  for (const [value, want] of ['info', 'warning', 'error', 'error'].entries()) {
    const [f] = run(JSON.stringify(psCapture({ ...psFinding, Severity: value })), 0, 1, value < 2).findings;
    assert.deepEqual([f.path, f.rule, f.severity, f.range], [psFile, psFinding.RuleName, want, { startLine: 2, startColumn: 1 }]);
  }
  for (const out of [null, JSON.stringify({ ...psCapture(), module: '1.25.1' }), JSON.stringify({ ...psCapture(), pwsh: '7.7.2' })])
    run(out, 0, 2);
  run('', 2, 2); // Fixed-path module missing.
  for (const out of ['', '{', JSON.stringify({ ...psCapture(), files: [] }), JSON.stringify(psCapture({ ...psFinding, Line: null }))])
    run(out, 0, 3);
  run(JSON.stringify(psCapture()), 1, 3);
});

const db = 'osv-db/osv-scalibr/npm/all.zip', lock = 'package-lock.json', nested = 'app/' + lock;
const osvPackage = { name: 'demo-pkg', ecosystem: 'npm', version: '1.0.1' }, advisory = 'GHSA-aaaa-bbbb-cccc';
const osvCapture = (vulnerabilities = [], files = [nested, lock]) => JSON.stringify({ results: files.map((file, i) => ({
  source: { path: '/project/' + file, type: 'lockfile' },
  packages: [{ package: osvPackage, ...(i === 0 && vulnerabilities.length ? { vulnerabilities, groups: [{ ids: [advisory] }] } : {}) }],
})) });
test('OSV: offline pinned npm database, explicit config and all lockfiles', () => {
  const bin = '/opt/moe/bin/osv-scanner', version = '2.8.1', files = [lock, nested, 'osv-scanner.toml'];
  const probe = [[bin, '--version'], 'osv-scanner version: ' + version];
  const argv = [bin, 'scan', 'source', '--offline', '--config', 'CONFIG', '--format', 'json', '--all-packages', '-L', './' + nested, '-L', './' + lock];
  const run = (calls, exit, pins = [db]) => replay('build_checks.py', ['osv-scanner', version], calls, files, exit, undefined, pins);
  const scan = (out, code, exit) => run([probe, [argv, out, code, '', { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: 'PIN/osv-db' }]], exit);
  assert.deepEqual(scan(osvCapture(), 0, 0).coverage, { total: 2, checked: 2, skipped: 0 });
  const bad = osvCapture([{ id: advisory, summary: 'PRIVATE' }]);
  assert.deepEqual(scan(bad, 1, 1).findings.map(f => [f.path, f.rule, f.symbol, f.severity]), [[nested, advisory, 'demo-pkg', 'error']]);
  for (const [out, code] of [['', 0], ['{', 0], [osvCapture([], [lock]), 0], [osvCapture(), 127], [osvCapture(), 1], [bad, 0]])
    scan(out, code, 3);
  for (const out of [null, 'osv-scanner version: 2.8.10']) run([[probe[0], out]], 2);
  run([probe], 2, []);
});

test('manifest accepts the four read-only build tools and pins all shipped sources', () => {
  const read = file => readFileSync(new URL(file, import.meta.url));
  const { tools } = parseToolboxManifest(read('moe-toolbox.json').toString('utf8'));
  for (const [id, version] of [['shellcheck', '0.9.0'], ['actionlint', '1.7.12'], ['psscriptanalyzer', '1.25.0'], ['osv-scanner', '2.8.1']]) {
    const tool = tools.find(t => t.id === id);
    assert.ok(tool, 'missing manifest entry: ' + id);
    assert.deepEqual([tool.version, tool.args, tool.arguments, tool.scope.write, tool.outcomes], [version, [id, version], [], [], ['diagnostics']]);
    assert.equal(tool.entry.path, 'build_checks.py');
    assert.equal(tool.entry.runtime, 'python3');
    assert.deepEqual(tool.configs.map(c => c.path), id === 'osv-scanner' ? ['native.py', db] : ['native.py']);
  }
  for (const t of tools.filter(t => t.entry.path === 'build_checks.py')) for (const pin of [t.entry, ...t.configs])
    assert.equal(pin.sha256, pin.path === db ? '0'.repeat(64) : createHash('sha256').update(read(pin.path)).digest('hex'));
});
