"""Copy build_checks.py and native.py to the project root; choose entries from moe-toolbox.json.
Adjust scope.read for project paths and pin LF bytes. Provision the exact Linux tools separately.
OSV scans npm lockfiles offline. Supply osv-db/osv-scalibr/npm/all.zip and replace its all-zero
placeholder SHA-256 before approval. A pinned database ages; refresh the file and get a new approval.
Exit codes and report bounds are shared with native.py. The reports are advisory."""
import json, re, subprocess, sys, tempfile
from pathlib import Path

sys.dont_write_bytecode = True
from native import BIN, Unavailable, parse, probe, report, require, run

VERSIONS = {'shellcheck': '0.9.0', 'actionlint': '1.7.12', 'psscriptanalyzer': '1.25.0', 'osv-scanner': '2.8.1'}
PATTERNS = {'shellcheck': ('**/*.sh',), 'actionlint': ('.github/workflows/*.yml', '.github/workflows/*.yaml'),
            'psscriptanalyzer': ('**/*.ps1', '**/*.psm1'), 'osv-scanner': ('**/package-lock.json',)}
PS_CHECK = """$ErrorActionPreference = 'Stop'
$module = '/opt/moe/powershell/Modules/PSScriptAnalyzer/1.25.0/PSScriptAnalyzer.psd1'
if (!(Test-Path -LiteralPath $module -PathType Leaf)) { exit 2 }
$m = Import-Module -Name $module -PassThru
$pwsh = [string]$PSVersionTable.PSVersion
$version = [string]$m.Version
$files = @()
if ($pwsh -eq '7.7.1' -and $version -eq '1.25.0') {
  $files = @(foreach ($f in (ConvertFrom-Json $env:MOE_FILES)) {
    @{path=$f; findings=@(Invoke-ScriptAnalyzer -Path ([WildcardPattern]::Escape($f)) -Settings @{} -ErrorAction Stop |
      Select-Object RuleName,Severity,Message,Line,Column,ScriptName)}
  })
}
ConvertTo-Json -Compress -Depth 6 -InputObject @{pwsh=$pwsh; module=$version; files=$files}"""


def rows(data):
    require(isinstance(data, list))
    return data


def item(rule, severity, path, line=None, column=None):
    require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', rule))
    result = dict(rule=rule, severity=severity, path=path, message='Check reported a finding')
    if line is not None:
        require(type(line) is int and 0 < line < 2**53 and type(column) is int and 0 <= column < 2**53)
        result['range'] = dict(startLine=line)
        if column: result['range']['startColumn'] = column
    return result


def empty_config(env, name, content):
    path = Path(env['HOME'], name)
    path.write_text(content, encoding='utf-8')
    return str(path)


def lint(tool, exe, version, files, env):
    shell = tool == 'shellcheck'
    if shell:
        probe([exe, '--version'], env, lambda s: 'version: ' + version in s.splitlines())
        argv = ['--norc', '--format=json1']
    else:
        probe([exe, '-version'], env, lambda s: bool(s) and s.splitlines()[0] in (version, 'v'+version))
        argv = ['-no-color', '-config-file', empty_config(env, 'empty.yaml', '{}'),
                '-shellcheck=', '-pyflakes=', '-format', '{{json .}}']
    code, out, err = run([exe, *argv, *('./'+f for f in files)], env)
    require(code in (0, 1) and not err)
    data = parse(out)
    issues = rows(data['comments'] if shell else data)
    require(code == bool(issues))
    found, skipped = [], set()
    for row in issues:
        path = row['file' if shell else 'filepath'].removeprefix('./')
        require(path in files and isinstance(row['message'], str) and row['message'])
        line, column = row['line'], row['column']
        require(type(line) is int and type(column) is int)
        if shell:
            require(type(row['code']) is int and row['code'] > 0 and column > 0)
            rule, severity = 'SC'+str(row['code']), {'error': 'error', 'warning': 'warning',
                                                     'info': 'info', 'style': 'info'}[row['level']]
            if row['code'] == 1071:
                skipped.add(path)
                severity = 'warning'
        else:
            rule, severity = row['kind'], 'error'
        found.append(item(rule, severity, path, line, column))
    return found, len(files)-len(skipped), len(skipped)


def powershell(version, files, env):
    env.update(MOE_FILES=json.dumps(['./'+f for f in files], separators=(',', ':')),
               POWERSHELL_TELEMETRY_OPTOUT='1', POWERSHELL_UPDATECHECK='Off')
    code, out, err = run([BIN+'pwsh', '-NoProfile', '-NonInteractive', '-Command', PS_CHECK], env)
    if code == 2: raise Unavailable()
    require(code == 0 and not err)
    data = parse(out)
    if (data['pwsh'], data['module']) != ('7.7.1', version): raise Unavailable()
    found, pending = [], {'./'+f: f for f in files}
    for result in rows(data['files']):
        path = pending.pop(result['path'])
        for row in rows(result['findings']):
            severity, line, column = row['Severity'], row['Line'], row['Column']
            require(type(severity) is int and 0 <= severity <= 3 and isinstance(row['Message'], str) and row['Message'])
            require(type(line) is int and type(column) is int)
            found.append(item(row['RuleName'], ('info', 'warning', 'error', 'error')[severity], path, line, column))
    require(not pending)
    return found, len(files), 0


def osv(exe, version, files, env):
    probe([exe, '--version'], env, lambda s: bool(s) and s.splitlines()[0] == 'osv-scanner version: '+version)
    cache = Path(__file__).resolve().parent / 'osv-db'
    db = cache / 'osv-scalibr/npm/all.zip'
    if not db.is_file() or db.resolve() != db: raise Unavailable()
    env['OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY'] = cache.as_posix()
    argv = [exe, 'scan', 'source', '--offline', '--config', empty_config(env, 'empty.toml', ''),
            '--format', 'json', '--all-packages']
    for f in files: argv.extend(['-L', './'+f])
    code, out, _ = run(argv, env)
    require(code in (0, 1))
    found, pending = {}, {(Path.cwd()/f).as_posix(): f for f in files}
    for result in rows(parse(out)['results']):
        source = result['source']
        require(source['type'] == 'lockfile')
        path = pending.pop(source['path'])
        for row in rows(result['packages']):
            package = row['package']
            name = package['name']
            require(package['ecosystem'] == 'npm' and re.fullmatch(r'(?:@[\w.-]+/)?[\w.-]+', name, re.ASCII)
                    and len(name) <= 214 and isinstance(package['version'], str) and package['version'])
            advisories = rows(row.get('vulnerabilities', []))
            require(advisories or not row.get('groups'))
            for advisory in advisories:
                rule = advisory['id']
                found[path, name, rule] = dict(item(rule, 'error', path), symbol=name)
    require(not pending and code == bool(found))
    return list(found.values()), len(files), 0


def main(args):
    tool = args[0] if args and args[0] in VERSIONS else 'build-checks'
    try:
        require(tool in VERSIONS and len(args) == 2)
        version = VERSIONS[tool]
        if args[1] != version: raise Unavailable()
        paths = {p for pattern in PATTERNS[tool] for p in Path.cwd().glob(pattern) if p.is_file()}
        require(paths and all(not p.is_symlink() and p.resolve() == p for p in paths))
        files = dict.fromkeys(sorted(p.relative_to(Path.cwd()).as_posix() for p in paths))
        with tempfile.TemporaryDirectory() as home:
            env = dict(HOME=home, PATH='/usr/bin')
            if tool == 'psscriptanalyzer': result = powershell(version, files, env)
            elif tool == 'osv-scanner': result = osv(BIN+tool, version, files, env)
            else: result = lint(tool, BIN+tool, version, files, env)
        return report(tool, *result)
    except Unavailable:
        return report(tool, [], 0, error=2)
    except (ValueError, TypeError, LookupError, AttributeError, RecursionError, OSError, subprocess.TimeoutExpired):
        return report(tool, [], 0, error=3)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
