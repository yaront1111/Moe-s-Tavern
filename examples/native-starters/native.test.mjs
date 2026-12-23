import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isCleanReport, parseDiagnosticReport } from '../../packages/moe-daemon/src/toolbox/diagnostics.ts';
import { parseToolboxManifest } from '../../packages/moe-daemon/src/toolbox/manifest.ts';

// Replay trusted, reduced native captures. Only replace the child process, never the adapter.
const stub = `
import io, json, os, runpy, subprocess, sys, tempfile
from pathlib import Path
calls, files = json.load(sys.stdin)
class Child:
    def __init__(self, argv, *, env, stdout, stderr, stdin):
        assert calls and stdin == subprocess.DEVNULL and stdout == stderr == subprocess.PIPE
        command, output, code, errors = calls.pop(0)
        if '--junitxml' in argv:
            xml = Child.xml = Path(argv[argv.index('--junitxml')+1])
            assert xml.is_absolute() and not xml.exists()
            if output is not None: xml.write_bytes(output.encode())
            argv = ['XML' if str(a) == str(xml) else a for a in argv]
            output = 'PRIVATE'
        assert argv == command.split(), argv
        if argv[0].endswith(('/go', '/golangci-lint')): assert env['GOTOOLCHAIN'] == 'local' and env['GOPROXY'] == 'off'
        if 'pytest' in argv: assert env['PYTEST_DISABLE_PLUGIN_AUTOLOAD'] == '1'
        if output is None: raise FileNotFoundError()
        self.stdout = io.BytesIO(output.replace('/project/', Path.cwd().as_posix()+'/').encode())
        self.stderr, self.code = io.BytesIO(errors.encode()), code
    def wait(self, timeout=None):
        if self.code == 'timeout': raise subprocess.TimeoutExpired('PRIVATE', timeout)
        return self.code
    def kill(self): self.code = -9
subprocess.Popen = Child
sys.argv.pop(0)
sys.path.insert(0, str(Path(sys.argv[0]).parent))
with tempfile.TemporaryDirectory() as job:
    os.chdir(job)
    for file in files:
        Path(file).parent.mkdir(exist_ok=True, parents=True)
        Path(file).write_text('fixture')
    try: runpy.run_path(sys.argv[0], run_name='__main__')
    finally:
        os.chdir('..')
        if hasattr(Child, 'xml'): assert not Child.xml.parent.exists()
        assert not calls, calls[0][0]
`;
export function replay(entry, args, calls, files, exit) {
  const script = fileURLToPath(new URL(entry, import.meta.url));
  const input = JSON.stringify([calls.map(([cmd, out, code = 0, err = '']) => [cmd, out, code, err]), files]);
  const { status, stdout, stderr } = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-IB', '-c', stub, script, ...args], { input, encoding: 'utf8', timeout: 15000 });
  assert.equal(stderr, '');
  assert.equal(status, exit, stdout);
  assert.match(stdout, /^\{"moeReport":/);
  assert.doesNotMatch(stdout, /PRIVATE|\/project/);
  const report = parseDiagnosticReport(stdout, true);
  assert.deepEqual([report.tool, report.status], [args[0], exit < 2 ? 'complete' : 'incomplete']);
  assert.equal(isCleanReport(report), exit === 0);
  return report;
}

const go = '/opt/moe/go/bin/go', bin = '/opt/moe/bin/', rust = '/opt/moe/rust/bin/';
const goVersion = [go + ' version', 'go version go1.26.3 linux/amd64'];
const compiler = [[rust + 'rustc --version', 'rustc 1.96.0 (ac68faa20 2026-05-25)'],
  [rust + 'cargo --version', 'cargo 1.96.0 (30a34c682 2026-05-25)']];
const pytest = '/usr/bin/python3 -IB -m pytest';
const frozen = '--frozen --lib --message-format=json';
const commands = {
  'go-test': ['1.26.3', [goVersion], go + ' test -mod=readonly -json -count=1 ./src'],
  'go-vet': ['1.26.3', [goVersion], go + ' vet -mod=readonly -json ./src'],
  'golangci-lint': ['2.11.4', [goVersion, [bin + 'golangci-lint version --json', '{"version":"2.11.4","goVersion":"go1.26.3"}']],
    bin + 'golangci-lint run --no-config --modules-download-mode readonly --output.json.path stdout ' +
      '--max-issues-per-linter 0 --max-same-issues 0 --uniq-by-line=false --show-stats=false ./src'],
  pytest: ['7.4.4', [[pytest + ' --version', 'pytest 7.4.4']], pytest + ' -c /dev/null --rootdir . -p no:cacheprovider --junitxml XML -q src'],
  ruff: ['0.15.21', [[bin + 'ruff --version', 'ruff 0.15.21']], bin + 'ruff check --isolated --no-respect-gitignore --no-fix --no-cache --output-format json src'],
  'cargo-check': ['1.96.0', compiler, rust + 'cargo check ' + frozen],
  clippy: ['0.1.96', [...compiler, [rust + 'cargo-clippy --version', 'clippy 0.1.96 (ac68faa20c 2026-05-25)']],
    rust + 'cargo-clippy clippy ' + frozen + ' -- -D warnings'],
  rustfmt: ['1.9.0-stable', [[rust + 'rustfmt --version', 'rustfmt 1.9.0-stable (ac68faa20c 2026-05-25)']],
    rust + 'rustfmt --check --files-with-diff --edition 2021 src/lib.rs'],
};
const sources = ['src/sample.go', 'src/pkg/mod.py', 'src/lib.rs'];
function check(id, out, code, exit, rules = [], checked = exit < 2 ? 1 : 0, skipped = 0) {
  const [version, probes, cmd] = commands[id];
  const report = replay('native.py', [id, version], [...probes, [cmd, out, code]], sources, exit);
  assert.deepEqual(report.coverage, { checked, skipped, total: checked + skipped });
  assert.deepEqual(report.findings.map(f => f.rule), exit === 3 ? ['tool-failed'] : rules);
  return report.findings[0];
}
const events = (...actions) => actions.map(s => s.split(' ')).map(([Action, Test]) =>
  JSON.stringify({ Action, Test, Package: 'sample' })).join('\n');
const suite = (tests, failures, skipped, cases) =>
  `<testsuites><testsuite name="pytest" errors="0" failures="${failures}" skipped="${skipped}" tests="${tests}">${cases}</testsuite></testsuites>`;
const failure = '<testcase classname="test_mod" name="test_example"><failure message="PRIVATE">PRIVATE</failure></testcase>';
const skip = '<testcase classname="test_mod" name="test_skipped"><skipped type="pytest.skip"/></testcase>';
const issue = '{"FromLinter":"govet","Text":"PRIVATE","Pos":{"Filename":"src/sample.go","Line":3,"Column":26}}';
const unused = '{"code":"F401","location":{"row":1,"column":8},"filename":"/project/src/pkg/mod.py","message":"PRIVATE","fix":{"edits":["PRIVATE"]}}';
const finish = success => JSON.stringify({ reason: 'build-finished', success });
const cargo = code => JSON.stringify({ reason: 'compiler-message', message: { level: 'error', code: { code }, message: 'PRIVATE',
  spans: [{ file_name: 'src/lib.rs', line_start: 1, column_start: 13, is_primary: false },
    { file_name: 'src/lib.rs', line_start: 1, column_start: 19, is_primary: true }] } });
const built = '{"reason":"compiler-artifact"}\n' + finish(true);
const cases = {
  'go-test': [events('start', 'run TestOne', 'pass TestOne', 'pass'),
    events('start', 'run TestOne', 'fail TestOne', 'run TestTwo', 'skip TestTwo', 'fail'), 1, 'test-failed'],
  'go-vet': ['{}', '{"sample":{"printf":[{"posn":"/project/src/sample.go:3:26","message":"PRIVATE"}]}}', 0, 'printf', sources[0], 3, 26],
  'golangci-lint': ['{"Issues":[]}', `{"Issues":[${issue}]}`, 1, 'govet', sources[0], 3, 26],
  pytest: [suite(1, 0, 0, '<testcase name="test_example"/>'), suite(2, 1, 1, failure + skip), 1, 'test-failed'],
  ruff: ['[]', `[${unused}]`, 1, 'F401', sources[1], 1, 8],
  'cargo-check': [built, cargo('E0308') + '\n{"reason":"compiler-message","message":{"level":"failure-note","code":null,"spans":[]}}\n' +
    finish(false), 101, 'E0308', sources[2], 1, 19],
  clippy: [built, cargo('clippy::needless_bool') + '\n' + finish(false), 101, 'clippy::needless_bool', sources[2], 1, 19],
  rustfmt: ['', '/project/src/lib.rs\n', 1, 'format', sources[2]],
};
if (import.meta.main) {
  const { tools } = parseToolboxManifest(readFileSync(new URL('moe-toolbox.json', import.meta.url), 'utf8'));
  const sha256 = createHash('sha256').update(readFileSync(new URL('native.py', import.meta.url))).digest('hex');
  for (const [id, [clean, bad, code, rule, path, startLine, startColumn]] of Object.entries(cases)) {
    test(`${id}: pins, clean, finding, corrupt`, () => {
      const t = tools.find(t => t.id === id);
      assert.deepEqual(t.entry, { path: 'native.py', runtime: 'python3', sha256 });
      assert.deepEqual([t.version, ...t.args], [commands[id][0], id, t.version]);
      assert.deepEqual([t.arguments, t.scope.write, t.triggers, t.outcomes], [[], [], ['on-demand'], ['diagnostics']]);
      check(id, clean, 0, 0);
      const f = check(id, bad, code, 1, [rule], 1, path ? 0 : 1);
      assert.deepEqual([f.path, f.range], [path, startLine ? { startLine, startColumn } : undefined]);
      check(id, bad + '!', 0, 3);
    });
  }
  test('absent or wrong version stops at probe; unsafe arguments never launch', () => {
    const [version, [[probe]]] = commands.ruff;
    for (const out of [null, 'ruff 0.15.210'])
      assert.equal(replay('native.py', ['ruff', version], [[probe, out]], sources, 2).findings[0].rule, 'tool-unavailable');
    replay('native.py', ['ruff', version, '--fix'], [], sources, 3);
    replay('native.py', ['ruff', 'latest'], [], sources, 2);
  });
  test('timeout, native overflow, report overflow, traversal and malformed positions fail closed', () => {
    check('ruff', '[]', 'timeout', 3);
    check('ruff', '[]' + ' '.repeat(1048576), 0, 3);
    check('ruff', '[' + Array(2000).fill(unused).join(',') + ']', 1, 3);
    replay('native.py', ['ruff', commands.ruff[0]], commands.ruff[1], [], 3);
    for (const bad of [unused.replace('F401', 'PRIVATE'), unused.replace('src/', 'src/../src/'), unused.replace('row":1', 'row":0'),
      unused.replace('"row":1,"column":8', '"row":null,"column":null')]) check('ruff', `[${bad}]`, 1, 3);
  });
  test('Go requires closed package and test results, not just exit 0', () => {
    for (const out of [events('start', 'skip'), events('start', 'run T', 'pass'), events('start', 'run T', 'pass T', 'pause X', 'pass'),
      events('start', 'run T', 'pass T'), events('start', 'run T', 'fail T', 'pass')]) check('go-test', out, 0, 3);
    check('go-vet', '{"sample":{"printf":{"error":"PRIVATE"}}}', 0, 3);
    check('golangci-lint', `{"Issues":[${issue},${issue}]}`, 1, 1, ['govet', 'govet']);
    for (const out of ['{"Issues":[{}],"Issues":[]}', '{"Issues":[],"Report":{"Error":"PRIVATE"}}']) check('golangci-lint', out, 0, 3);
  });
  test('pytest reconciles its own fresh JUnit file and rejects empty, unsafe and inconsistent runs', () => {
    const [clean, failed] = cases.pytest;
    for (const xml of [null, suite(0, 0, 0, ''), suite(2, 0, 0, skip), '<!DOCTYPE testsuites>' + clean,
      clean + ' '.repeat(1048576), failed, clean.replace('failures="0"', 'failures="1"')]) check('pytest', xml, 0, 3);
    check('pytest', suite(1, 0, 1, skip), 0, 3, [], 0, 1);
    check('pytest', suite(1, 0, 0, '<testcase name="t"><error/></testcase>').replace('errors="0"', 'errors="1"'), 1, 1, ['test-error']);
  });
  test('Cargo needs a consistent final event and evidence of a checked library', () => {
    const message = cargo('E0308');
    check('cargo-check', cargo('E0408').replace('false', 'true') + '\n' + finish(false), 101, 1, ['E0408', 'E0408']);
    for (const [out, code] of [[finish(true), 0], [message, 101], [message + '\n' + finish(true), 101],
      [finish(false), 101], [message + '\n' + built, 0]]) check('cargo-check', out, code, 3);
    for (const path of ['', 'src/other.rs']) check('rustfmt', path, 1, 3);
  });
}
