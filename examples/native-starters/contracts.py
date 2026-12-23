"""Copy contracts.py and native.py and choose entries from moe-toolbox.json. Advisory, offline checks.
Supply approved baseline/buf.binpb and baseline/openapi.yaml and replace their all-zero SHA-256
placeholders before approval. Create the Buf image with:
  buf build . --config '{"version":"v2","modules":[{"path":"proto"}],"lint":{"use":["STANDARD"]},"breaking":{"use":["FILE"]}}' -o baseline/buf.binpb
Use bundled OpenAPI documents (external refs are disabled). Re-pin LF bytes after editing.
Approved Linux tools must already be installed; exits and report limits match native.py."""
import re, subprocess, sys, tempfile
from pathlib import Path

sys.dont_write_bytecode = True
from native import BIN, Unavailable, parse, probe, report, require, run

BUF_CONFIG = '{"version":"v2","modules":[{"path":"proto"}],"lint":{"use":["STANDARD"]},"breaking":{"use":["FILE"]}}'
VERSIONS = {'buf-lint': '1.76.0', 'buf-breaking': '1.76.0', 'oasdiff': '1.46.0'}
BASELINES = {'buf-breaking': 'baseline/buf.binpb', 'oasdiff': 'baseline/openapi.yaml'}


def project_file(name, root):
    require(re.fullmatch(root + r'/(?:[A-Za-z0-9_][\w.-]*/)*[A-Za-z0-9_][\w.-]*', name, re.ASCII))
    path = Path.cwd() / name
    require(path.is_file() and path.resolve() == path)
    return name


def item(rule, severity, path, position=None, symbol=None):
    require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', rule))
    finding = dict(rule=rule, severity=severity, message='Contract check reported a finding')
    if path is not None: finding['path'] = path
    if position is not None:
        line, column = position
        require(all(type(n) is int and 0 < n < 2**53 for n in position))
        finding['range'] = dict(startLine=line, startColumn=column)
    if symbol is not None: finding['symbol'] = symbol
    return finding


def buf(tool, version, baseline, env):
    exe = BIN+'buf'
    probe([exe, '--version'], env, lambda s: s == version)
    argv = [exe, 'breaking' if baseline else 'lint', '.']
    if baseline: argv += ['--against', baseline]
    code, out, err = run([*argv, '--config', BUF_CONFIG, '--error-format', 'json'], env)
    require(code in (0, 100) and not err)
    rows = [parse(line) for line in out.splitlines()]
    require((code == 100) == bool(rows))
    findings = []
    for row in rows:
        require(isinstance(row['message'], str) and row['message'])
        if 'path' in row:
            path = project_file(row['path'], 'proto')
        else:
            require(tool == 'buf-breaking' and row['type'] == 'FILE_NO_DELETE')
            path = None
        findings.append(item(row['type'], 'error', path, (row['start_line'], row['start_column'])))
    return findings


def oasdiff(version, baseline, source, env):
    exe = BIN+'oasdiff'
    probe([exe, '--version'], env, lambda s: s == 'oasdiff version '+version)
    config = Path(env['HOME'], 'empty.yaml')
    config.write_bytes(b'{}')
    code, out, err = run([exe, 'breaking', baseline, source, '--format', 'json', '--fail-on', 'ERR',
                          '--allow-external-refs=false', '--config', str(config)], env)
    require(code in (0, 1) and not err)
    rows = parse(out)
    require(isinstance(rows, list))
    findings = []
    for row in rows:
        level = row['level']
        require(type(level) is int and 1 <= level <= 3 and isinstance(row['text'], str) and row['text'])
        location = row.get('revisionSource')
        position = None if location is None else (location['line'], location['column'])
        method, route = row.get('operation', ''), row.get('path', '')
        require(isinstance(route, str) and re.fullmatch(r'[A-Z]{0,12}', method))
        symbol = f'{method} {route}'.strip() if route.startswith('/') else None
        findings.append(item(row['id'], ('info', 'warning', 'error')[level-1], source, position, symbol))
    require((code == 1) == any(f['severity'] == 'error' for f in findings))
    return findings


def main(args):
    tool = args[0] if args and args[0] in VERSIONS else 'contracts'
    try:
        require(tool in VERSIONS and 2 <= len(args) <= (3 if tool == 'oasdiff' else 2))
        version = VERSIONS[tool]
        if args[1] != version: raise Unavailable()
        source = None
        if tool == 'oasdiff':
            require(len(args) == 2 or args[2].startswith('--source='))
            source = project_file(args[2][9:] if len(args) == 3 else 'api/openapi.yaml', 'api')
        baseline = None
        if tool in BASELINES:
            baseline = '../tool/' + BASELINES[tool]
            path = Path.cwd().parent / 'tool' / BASELINES[tool]
            if not path.is_file() or path.resolve() != path: raise Unavailable()
        with tempfile.TemporaryDirectory() as home:
            env = dict(HOME=home, PATH='/usr/bin')
            findings = (oasdiff(version, baseline, source, env) if tool == 'oasdiff'
                        else buf(tool, version, baseline, dict(env, BUF_CACHE_DIR=home)))
        return report(tool, findings)
    except Unavailable:
        return report(tool, [], 0, error=2)
    except (ValueError, TypeError, LookupError, AttributeError, RecursionError, OSError, subprocess.TimeoutExpired):
        return report(tool, [], 0, error=3)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
