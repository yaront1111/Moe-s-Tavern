#!/usr/bin/env node
// usage: node compiler-lint.mjs typescript|eslint [--target=<path>] [--fixable=<rule>,<rule>]
//
// Runs the project's own installed tsc or ESLint, with the project's own config, and prints one diagnostic report
// (packages/moe-daemon/src/toolbox/diagnostics.ts) as the whole of stdout. The tool's stderr passes through.
// Paths are relative to the working directory: the target (tsconfig.json for tsc, the whole folder for ESLint) must be
// inside it, and so must the node_modules that holds the tool. It installs nothing and writes nothing to the project.
// Exit 0: no error. 1: the tool found errors. 2: nothing was checked or the tool could not run; the report is then
// incomplete, and its one finding is tool-unavailable or tool-failed.
// With TypeScript 5.5 or older the tsc report is always incomplete: its build record cannot show that the type check ran.
//
// --fixable names the ESLint rules whose fix a finding may carry, as actual (the text now) and expected (its replacement).
// No fix is ever applied here.
//
// As a required check, declare what decides the result. A loosened config that is not declared compares as "fixed":
//   { "id": "vscode-lint", "command": "node scripts/toolbox/compiler-lint.mjs eslint --target=moe-vscode/src",
//     "configs": ["moe-vscode/package-lock.json", "moe-vscode/tsconfig.json", "moe-vscode/eslint.config.mjs"],
//     "scripts": ["scripts/toolbox/compiler-lint.mjs"] }
// As a toolbox tool, the manifest id must be typescript or eslint, the tool name in the report, and --fixable belongs in
// the literal args, where the approval covers it.
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_REPORT_BYTES = 262_144; // the daemon's cap: it does not read a longer report
const MAX_TEXT = 2000; // the daemon cuts longer message, expected and actual texts
const TOOLS = {
  typescript: { command: 'tsc', target: 'tsconfig.json', args: typescriptArgs, read: readTypescript },
  eslint: { command: 'eslint', target: '.', args: (target) => ['--format', 'json', target], read: readEslint },
};
const root = realpathSync.native('.');
const posix = (path) => path.split(sep).join('/');

/** The path relative to the working directory, '' for that folder itself, undefined for anything outside it. */
function inside(path) {
  const from = relative(root, path);
  return from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from) ? undefined : posix(from);
}

// The working directory and each folder above it, as a pattern for an absolute path in a message, with what replaces it.
const HOST_FOLDERS = [];
for (let dir = root, up = ''; dirname(dir) !== dir; dir = dirname(dir), up += '../') {
  const path = dir.split(sep).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('[\\\\/]');
  HOST_FOLDERS.push([new RegExp(`(?<![^\\s'"\`(])${path}(?:[\\\\/]|(?![\\w.-]))`, 'gi'), up]);
}
// Packages may live anywhere on the host, also under one of the folders above, so this comes before those are replaced.
HOST_FOLDERS.splice(1, 0, [/(?<![^\s'"`(])(?:[A-Za-z]:)?[\\/][^'"\n]*?(?=node_modules[\\/])/g, '']);

/** A message is part of the finding's fingerprint, so it must not say where this host keeps the project or its packages. */
function withoutHostPaths(message) {
  return HOST_FOLDERS.reduce((text, [folder, replacement]) => text.replace(folder, replacement), message);
}

const sources = new Map();
/** A source file's text as the tools count it: without its byte order mark. '' when it cannot be read. */
function sourceOf(path) {
  if (!sources.has(path)) {
    let text = '';
    try { text = readFileSync(join(root, path), 'utf8').replace(/^\ufeff/, ''); } catch { /* the finding then has no symbol */ }
    sources.set(path, { text, lines: text.split(/\r\n|[\r\n\u2028\u2029]/) });
  }
  return sources.get(path);
}

const KEYWORDS = new Set(('async await break case catch class const continue debugger default delete do else enum export extends false finally '
  + 'for function if implements import in instanceof interface let new null return static super switch this throw true try typeof var void '
  + 'while with yield').split(' '));
/** The identifier or member chain that starts at a 1-based place, such as db.save. */
function symbolAt(path, line, column) {
  const chain = /[#\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*(?:\??\.[#\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*)*/uy;
  chain.lastIndex = column - 1;
  const [symbol] = chain.exec(sourceOf(path).lines[line - 1] ?? '') ?? [];
  return KEYWORDS.has(symbol) ? undefined : symbol;
}

/** A finding in the report's format. file is absolute or empty; a place outside the working directory is left out. */
function finding({ rule, severity, message }, file, [startLine, startColumn, endLine, endColumn] = []) {
  const result = { rule, severity, message: withoutHostPaths(message).slice(0, MAX_TEXT) };
  const path = file && inside(file);
  if (!path) return result;
  result.path = path;
  if (!(startLine >= 1)) return result;
  result.range = { startLine };
  if (!(startColumn >= 1)) return result;
  result.range.startColumn = startColumn;
  if (endLine > startLine ? endColumn >= 1 : endLine === startLine && endColumn >= startColumn) Object.assign(result.range, { endLine, endColumn });
  return { ...result, symbol: symbolAt(path, startLine, startColumn) };
}

const notRun = (rule, message, skipped = 0) => ({ exit: 2, complete: false, checked: 0, skipped, findings: [{ rule, severity: 'error', message }] });

/** The nearest folder from start up to the working directory that holds name. */
function nearest(start, name) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, name), { throwIfNoEntry: false })) return dir;
    if (dir === root) return undefined;
  }
}

/** The script a node_modules/.bin entry runs. The entry is a link, or a sh shim that names the script after $basedir. */
function scriptOf(entry) {
  if (lstatSync(entry).isSymbolicLink()) return entry;
  const shim = /"\$basedir\/([^"]+)"\s+"\$@"/.exec(readFileSync(entry, 'utf8'));
  return shim ? join(dirname(entry), shim[1]) : entry;
}

/** Runs a script with this Node and no shell. A signal sent to this process goes on to it, so cleanup still runs. */
const run = (argv, cwd, temp) => new Promise((done) => {
  // ESLint keeps Node's compile cache in the temp folder, so that is ours too. tsc 7 believes a stale PWD over the real cwd.
  const env = { ...process.env, PWD: cwd, TMPDIR: temp, TEMP: temp, TMP: temp };
  const child = execFile(process.execPath, argv, { cwd, env, maxBuffer: 2 ** 28, windowsHide: true }, (error, stdout, stderr) =>
    done({ stdout, stderr, code: error ? error.code : 0, ended: error?.signal ? `was ended by ${error.signal}` : `exited with ${error ? error.code : 0}` }));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => child.kill(signal));
});

const buildInfoPath = (temp) => join(temp, 'tsbuildinfo');

function typescriptArgs(target, temp) {
  // explainFiles would replace the file list. Without the last three arguments, an incremental or composite project
  // would write its build info into the source.
  return ['-p', target, '--noEmit', '--pretty', 'false', '--listFiles', '--explainFiles', 'false', '--incremental',
    '--tsBuildInfoFile', buildInfoPath(temp)];
}

// A fresh incremental build records unchecked files in changeFileSet (tsc 6) or as bare IDs in
// semanticDiagnosticsPerFile (tsc 7), not [id, diagnostics] pairs. Neither error codes nor timings prove a check ran.
function typeCheckComplete(temp) {
  try {
    const info = JSON.parse(readFileSync(buildInfoPath(temp), 'utf8'));
    return Array.isArray(info.fileNames) && info.fileNames.length > 0 && !info.checkPending
      && !info.changeFileSet?.length && (info.semanticDiagnosticsPerFile ?? []).every(Array.isArray);
  } catch { return false; } // Keep the findings but do not claim coverage without the build record.
}

function readTypescript(stdout, cwd, { temp }) {
  const errors = [];
  let checked = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const error = /^(?:(.+?)\((\d+),(\d+)\): )?error (TS\d+): (.*)$/.exec(line);
    if (error) errors.push({ file: error[1], place: [Number(error[2]), Number(error[3])], rule: error[4], severity: 'error', message: error[5] });
    else if (/^\s+\S/.test(line) && errors.length) errors.at(-1).message += `\n${line}`;
    else if (isAbsolute(line) && !/(^|\/)node_modules\//.test(inside(line) ?? 'node_modules/')) checked += 1;
  }
  const complete = typeCheckComplete(temp);
  return { complete, checked, skipped: 0, findings: errors.map((error) => finding(error, error.file && resolve(cwd, error.file), error.place)) };
}

/** An allowlisted fix as the text it replaces and its replacement; nothing is applied. */
function editOf(path, { range, text }) {
  const [actual, expected] = [sourceOf(path).text.slice(...range), text].map((part) => part.replaceAll('\r\n', '\n'));
  // The daemon cuts a longer text and replaces these characters, and an altered edit is a wrong edit.
  const altered = (part) => part.length > MAX_TEXT || /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}]/u.test(part);
  return altered(actual) || altered(expected) ? {} : { actual, expected };
}

function readEslint(stdout, cwd, { fixable = '' }) {
  const allowed = new Set(fixable.split(','));
  const findings = [];
  let [checked, skipped, complete] = [0, 0, true];
  for (const { filePath, messages } of JSON.parse(stdout)) {
    const [first] = messages;
    // How ESLint reports an ignored file: one message with no rule and no line. An unused disable comment has a line.
    if (messages.length === 1 && !first.ruleId && !first.fatal && !first.line) {
      skipped += 1;
      continue;
    }
    checked += 1;
    for (const { ruleId, fatal, severity, message, line, column, endLine, endColumn, fix } of messages) {
      const rule = ruleId ?? (fatal ? 'parse-error' : 'eslint-directive');
      // Parsers do not agree on whether the column of a parse error counts from 0 or 1, so only its line is kept.
      const place = fatal ? [line] : [line, column, endLine, endColumn];
      const found = finding({ rule, severity: severity === 2 ? 'error' : 'warning', message }, filePath, place);
      if (fatal) complete = false; // no rule ran on this file
      findings.push(fix && found.path && allowed.has(rule) ? { ...found, ...editOf(found.path, fix) } : found);
    }
  }
  return { complete, checked, skipped, findings };
}

async function check(tool, options, temp) {
  const { command, args, read } = TOOLS[tool];
  const from = inside(resolve(root, options.target ?? TOOLS[tool].target));
  const target = join(root, from ?? '');
  let real = target;
  while (!existsSync(real)) real = dirname(real);
  if (from === undefined || inside(realpathSync.native(real)) === undefined) return notRun('tool-failed', 'the target is outside the working directory');

  const start = statSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : dirname(target);
  const home = nearest(start, `node_modules/.bin/${command}`);
  const script = home && scriptOf(join(home, 'node_modules/.bin', command));
  if (!script || !existsSync(script)) return notRun('tool-unavailable', `${command} is not installed in the project's node_modules`);

  const cwd = nearest(start, 'package.json') ?? root;
  const child = await run([script, ...args(`./${posix(relative(cwd, target))}`, temp)], cwd, temp);
  process.stderr.write(child.stderr);
  let result = null;
  try { result = read(child.stdout, cwd, { ...options, temp }); } catch { /* not the tool's output format */ }
  const errors = result?.findings.some(({ severity }) => severity === 'error');
  // A tool that found errors exits nonzero, and only then. Anything else is a crash, whatever it printed before.
  if (!result || typeof child.code !== 'number' || (child.code !== 0) !== errors) {
    const missing = /Cannot find (?:package|module) '([^']+)'/.exec(child.stderr);
    return missing ? notRun('tool-unavailable', `${command} needs '${withoutHostPaths(missing[1])}', which is not installed`)
      : notRun('tool-failed', `${command} ${child.ended} and gave no usable result; see its stderr`);
  }
  if (result.checked === 0) {
    const [first] = result.findings;
    return notRun('tool-failed', `${command} checked no file${first ? `: ${first.rule} ${first.message}` : ''}`, result.skipped);
  }
  return { exit: errors ? 1 : 0, ...result };
}

async function inTempFolder(action) {
  const temp = mkdtempSync(join(tmpdir(), 'moe-compiler-lint-'));
  try { return await action(temp); } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); }
}

/** The report's JSON, within the daemon's cap: errors first, and incomplete when findings had to be dropped. */
function reportOf(tool, { complete, checked, skipped, findings }) {
  const json = (whole, kept) => JSON.stringify({ moeReport: 1, tool, complete: whole, coverage: { total: checked + skipped, checked, skipped }, findings: kept });
  const errorsFirst = findings.toSorted((a, b) => (b.severity === 'error') - (a.severity === 'error'));
  let room = MAX_REPORT_BYTES - Buffer.byteLength(`${json(false, [])}\n`);
  const kept = errorsFirst.filter((item) => (room -= Buffer.byteLength(JSON.stringify(item)) + 1) >= 0);
  return json(complete && kept.length === findings.length, kept);
}

function parseArguments([tool, ...rest]) {
  const options = {};
  for (const arg of rest) {
    const [, name, value] = /^--(target|fixable)=(.+)$/.exec(arg) ?? [];
    if (!name || Object.hasOwn(options, name)) return null;
    options[name] = value;
  }
  return Object.hasOwn(TOOLS, tool ?? '') ? { tool, options } : null;
}

const request = parseArguments(process.argv.slice(2));
if (request) {
  const { tool, options } = request;
  const result = await inTempFolder((temp) => check(tool, options, temp))
    .catch((error) => notRun('tool-failed', `${TOOLS[tool].command} could not run: ${error.code ?? error.name}`));
  console.log(reportOf(tool, result));
  process.exitCode = result.exit;
} else {
  console.error('usage: node compiler-lint.mjs typescript|eslint [--target=<path>] [--fixable=<rule>,<rule>]');
  process.exitCode = 2;
}
