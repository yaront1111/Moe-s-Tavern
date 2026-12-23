"""Copy native.py to project root and selected tools into moe-toolbox.json. Adapt scope and
commands for src/ (one Go package, Python, or a Rust 2021 library) and direct linux-x64 binaries.
Re-pin LF bytes (sha256sum native.py), commit, get owner approval per docs/TOOLBOX.md.
0 clean; 1 findings; 2 unavailable (missing/wrong version); 3 failed. Both 2 and 3 are incomplete."""
import json, re, subprocess, sys, tempfile, threading
import xml.etree.ElementTree as ET
from pathlib import Path

LIMIT = 1 << 20
BIN = '/opt/moe/bin/'
VERSIONS = {'go-test': '1.26.3', 'go-vet': '1.26.3', 'golangci-lint': '2.11.4', 'pytest': '7.4.4',
            'ruff': '0.15.21', 'cargo-check': '1.96.0', 'clippy': '0.1.96', 'rustfmt': '1.9.0-stable'}

class Unavailable(Exception): pass

def require(ok):
    if not ok: raise ValueError()

def parse(text):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs))
        return obj
    return json.loads(text, object_pairs_hook=unique, parse_constant=lambda _: require(False))

def run(argv, env):
    try:
        child = subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except (FileNotFoundError, PermissionError) as exc:
        raise Unavailable() from exc
    # Bound both pipes while the child runs. Never wait indefinitely on an inherited pipe.
    data = {}
    def drain(pipe):
        with pipe: data[pipe] = pipe.read(LIMIT + 1)
        if len(data[pipe]) > LIMIT: child.kill()
    readers = [threading.Thread(target=drain, args=(s,), daemon=True) for s in (child.stdout, child.stderr)]
    for thread in readers: thread.start()
    try: code = child.wait(timeout=60)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
        raise
    for thread in readers: thread.join(2)
    require(len(data) == 2 and sum(map(len, data.values())) <= LIMIT)
    return code, data[child.stdout].decode(), data[child.stderr].decode()

def probe(argv, env, matches):
    code, out, _ = run(argv, env)
    if code or not matches(out.strip()): raise Unavailable()

def finding(rule, *location):
    require(re.fullmatch(r'[A-Z]{1,6}[0-9]{1,6}|(?:clippy::)?[a-z][a-z0-9_-]{0,63}', rule))
    item = dict(rule=rule, severity='error', message='Check failed')
    if location:
        path = location[0].removeprefix(Path.cwd().as_posix() + '/')
        require(re.fullmatch(r'src/(?:[\w-][\w.-]*/)*[\w-][\w.-]*', path, re.ASCII) and Path(path).is_file())
        item['path'] = path
    if len(location) > 1:
        _, line, column = location
        require(all(type(n) is int and 0 < n < 2**53 for n in (line, column)))
        item['range'] = dict(startLine=line, startColumn=column)
    return item

def report(tool, findings, checked=1, skipped=0, error=0):
    code = error or (1 if findings else 3 if not checked or skipped else 0)
    if code > 1: findings = [finding('tool-unavailable' if code == 2 else 'tool-failed')]
    coverage = dict(total=checked+skipped, checked=checked, skipped=skipped)
    text = json.dumps(dict(moeReport=1, tool=tool, complete=code < 2, coverage=coverage, findings=findings))
    require(len(text) < 262144)  # ensure_ascii plus final LF
    print(text)
    return code

def go_tests(code, out):
    first, *body, last = map(parse, out.splitlines())
    require(first['Action'] == 'start' and isinstance(first['Package'], str) and first['Package'] and 'Test' not in first)
    require(last['Package'] == first['Package'] and 'Test' not in last and last['Action'] == ('fail' if code else 'pass'))
    tests = {}
    for event in body:
        require(event['Package'] == first['Package'])
        action, name = event['Action'], event.get('Test')
        if action in ('output', 'pause', 'cont') and (tests.get(name) == 'run' or action == 'output' and name is None): continue
        require(isinstance(name, str) and name)
        if action == 'run': require(name not in tests)
        else: require(action in ('pass', 'fail', 'skip') and tests[name] == 'run')
        tests[name] = action
    results = list(tests.values())
    require(results and 'run' not in results and code == ('fail' in results))
    skipped = results.count('skip')
    return [finding('test-failed')] * results.count('fail'), len(results)-skipped, skipped

def go_check(tool, env):
    go, lint = '/opt/moe/go/bin/go', BIN+'golangci-lint'
    env.update(PATH='/opt/moe/go/bin', GOENV='off', GOTOOLCHAIN='local', GOPROXY='off', GOWORK='off')
    probe([go, 'version'], env, lambda s: s == 'go version go1.26.3 linux/amd64')
    require(any(p.is_file() for p in Path('src').glob('*.go')))
    if tool == 'go-test':
        return go_tests(*run([go, 'test', '-mod=readonly', '-json', '-count=1', './src'], env)[:2])
    if tool == 'go-vet':
        code, out, _ = run([go, 'vet', '-mod=readonly', '-json', './src'], env)
        data, findings = parse(out), []
        require(code == 0 and isinstance(data, dict) and len(data) <= 1)
        for analyzers in data.values():
            require(analyzers)
            for rule, rows in analyzers.items():
                require(isinstance(rows, list) and rows)
                for row in rows:
                    path, line, column = row['posn'].rsplit(':', 2)
                    findings.append(finding(rule, path, int(line), int(column)))
        return findings, 1, 0
    pins = {'version': VERSIONS[tool], 'goVersion': 'go1.26.3'}
    probe([lint, 'version', '--json'], env, lambda s: pins.items() <= parse(s).items())
    code, out, _ = run([lint, 'run', '--no-config', '--modules-download-mode', 'readonly', '--output.json.path',
                        'stdout', '--max-issues-per-linter', '0', '--max-same-issues', '0', '--uniq-by-line=false',
                        '--show-stats=false', './src'], env)
    data = parse(out)
    require(not data.get('Report', {}).keys() & {'Error', 'Warnings'})
    issues = data['Issues']
    require(isinstance(issues, list) and code == bool(issues))
    return [finding(i['FromLinter'], i['Pos']['Filename'], i['Pos']['Line'], i['Pos']['Column']) for i in issues], 1, 0

def pytest_check(env):
    cmd = ['/usr/bin/python3', '-IB', '-m', 'pytest']
    env['PYTEST_DISABLE_PLUGIN_AUTOLOAD'] = '1'
    probe(cmd+['--version'], env, lambda s: s == 'pytest ' + VERSIONS['pytest'])
    xml = Path(env['HOME']) / 'junit.xml'
    code, _, _ = run(cmd+['-c', '/dev/null', '--rootdir', '.', '-p', 'no:cacheprovider', '--junitxml', str(xml), '-q', 'src'], env)
    require(not xml.is_symlink() and xml.is_file())
    with xml.open('rb') as f: raw = f.read(LIMIT + 1)
    require(len(raw) <= LIMIT and b'<!' not in raw and b'\0' not in raw)
    root = ET.fromstring(raw.decode())
    suite, = root
    require(root.tag == 'testsuites' and suite.tag == 'testsuite')
    for case in suite:
        require(case.tag == 'testcase' and case.get('name') and len(case) <= 1)
        require(all(item.tag in ('failure', 'error', 'skipped') and not len(item) for item in case))
    failures, errors, skipped = (len(suite.findall('testcase/'+tag)) for tag in ('failure', 'error', 'skipped'))
    require(code == bool(failures + errors) and [suite.get(k) for k in ('tests', 'failures', 'errors', 'skipped')]
            == list(map(str, (len(suite), failures, errors, skipped))))
    return [finding('test-failed')]*failures + [finding('test-error')]*errors, len(suite)-skipped, skipped

def cargo_report(code, out, library):
    *events, end = map(parse, out.splitlines())
    require(code in (0, 101) and end['reason'] == 'build-finished' and end['success'] is (code == 0))
    found, error, target = [], False, None
    for event in events:
        if event['reason'] == 'compiler-artifact':
            target = event['target']
            require(target['kind'] == ['lib'] and target['src_path'] == library)
            continue
        require(event['reason'] == 'compiler-message')
        msg = event['message']
        if msg['level'] == 'failure-note' and error and msg['code'] is None and msg['spans'] == []: continue
        require(msg['level'] in ('error', 'warning'))
        error |= msg['level'] == 'error'
        rule = 'rustc-uncoded' if msg['code'] is None else msg['code']['code']
        primary = [s for s in msg['spans'] if s['is_primary'] is True]
        require(primary)
        found.extend(finding(rule, s['file_name'], s['line_start'], s['column_start']) for s in primary)
    require(error == bool(code) and (error or target is not None))
    return found, 1, 0

def rust_check(tool, env):
    root, lib = '/opt/moe/rust/bin/', 'src/lib.rs'
    env.update(PATH=root, CARGO_NET_OFFLINE='true', CARGO_TARGET_DIR=env['HOME']+'/target')
    def binary(name, version=VERSIONS['cargo-check']):
        prefix = re.escape(name.removeprefix('cargo-') + ' ' + version)
        probe([root+name, '--version'], env, lambda s: re.fullmatch(prefix + r'( \([a-f0-9]+ \d{4}-\d\d-\d\d\))?', s))
        return root+name
    require(Path(lib).is_file())
    absolute = Path(lib).absolute().as_posix()
    if tool == 'rustfmt':
        fmt = binary('rustfmt', VERSIONS[tool])
        code, out, err = run([fmt, '--check', '--files-with-diff', '--edition', '2021', lib], env)
        require(not err and code == bool(out))
        if code: require(out.splitlines() in ([lib], [absolute]))
        return [finding('format', lib)] * code, 1, 0
    env.update(RUSTC=binary('rustc'), CARGO=binary('cargo'))
    flags = ['--frozen', '--lib', '--message-format=json']
    cmd = [env['CARGO'], 'check', *flags] if tool == 'cargo-check' else [
        binary('cargo-clippy', VERSIONS[tool]), 'clippy', *flags, '--', '-D', 'warnings']
    return cargo_report(*run(cmd, env)[:2], absolute)

def dispatch(tool, env):
    if tool.startswith('go'): return go_check(tool, env)
    if tool == 'pytest': return pytest_check(env)
    if tool == 'ruff':
        probe([BIN+'ruff', '--version'], env, lambda s: s == 'ruff ' + VERSIONS[tool])
        require(any(p.is_file() for p in Path('src').rglob('*.py')))
        code, out, err = run([BIN+'ruff', 'check', '--isolated', '--no-respect-gitignore',
                              '--no-fix', '--no-cache', '--output-format', 'json', 'src'], env)
        rows = parse(out)
        require(not err and isinstance(rows, list) and code == bool(rows))
        return [finding(r['code'], r['filename'], r['location']['row'], r['location']['column']) for r in rows], 1, 0
    return rust_check(tool, env)

def main(args):
    tool = args[0] if args and args[0] in VERSIONS else 'native'
    try:
        require(len(args) == 2 and tool in VERSIONS)
        if args[1] != VERSIONS[tool]: raise Unavailable()
        with tempfile.TemporaryDirectory() as home:
            result = dispatch(tool, dict(HOME=home, PATH='/usr/bin'))
        return report(tool, *result)
    except Unavailable:
        return report(tool, [], 0, error=2)
    except (ValueError, TypeError, LookupError, AttributeError, RecursionError, OSError, ET.ParseError, subprocess.TimeoutExpired):
        return report(tool, [], 0, error=3)

if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
