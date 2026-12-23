#!/usr/bin/env node
// Shared commands run in the caller's worktree, never in the daemon.
// A background process runs the job, so the job outlives the call. Calls with
// the same source share one run. Its files in logs/moe-tools are
// <id>.<key>.<number> with .job (the claim), .log and .json (the result).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

const windows = process.platform === 'win32';
const control = process.env.MOE_PROJECT_PATH && path.resolve(process.env.MOE_PROJECT_PATH);
const script = fileURLToPath(import.meta.url);

function git(cwd, args, env) {
  const r = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.error?.message ?? r.stderr.trim()));
  return r.stdout.replace(/\r?\n$/, '');
}

function json(file) {
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid JSON in ' + path.basename(file)); }
}

function currentTask(workerId) {
  if (!workerId || !/^[\w.-]+$/.test(workerId)) return null;
  try {
    const task = json(path.join(control, '.moe/workers', workerId + '.json'))?.currentTaskId;
    return typeof task === 'string' && task ? task : null;
  } catch {
    return null; // A seat can run without a worker record or task.
  }
}

// State maintained by Moe is different in a control checkout and its worktrees.
const moePaths = ['.moe', '.worktrees', '.mcp.json', '.codex', '.gemini', '.grok', '.serena',
  '.claude/agents', '.claude/skills', '.claude/settings.local.json', 'logs/moe-usage', 'logs/moe-tools'];

const buffer = Buffer.allocUnsafe(64 * 1024);

function fileDigest(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return 'deleted';
  }
  if (stat.isSymbolicLink()) return 'link:' + fs.readlinkSync(file, 'latin1');
  // A submodule or a nested repository. Its HEAD is no use: it can have no commit.
  if (stat.isDirectory() && fs.existsSync(path.join(file, '.git'))) {
    const names = git(file, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    return 'repository:' + contentDigest(file, names.split('\0'));
  }
  if (!stat.isFile()) return 'deleted'; // a folder now; Git lists the files in it
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return (stat.mode & 0o111 ? 'executable:' : 'file:') + hash.digest('hex');
}

function contentDigest(dir, files, hash = createHash('sha256')) {
  for (const file of [...new Set(files)].filter(Boolean).sort()) {
    // Such a name finds no file, so a change in the file would not be seen.
    if (file.includes('\ufffd')) throw new Error('File name is not valid UTF-8: ' + path.join(dir, file));
    hash.update('\0' + file + '\0' + fileDigest(path.join(dir, file)));
  }
  return hash.digest('hex');
}

// Without refresh, diff lists touched but unchanged files. Even with
// --no-optional-locks it can write the refreshed index, so give it a copy.
// Both lists use this copy and the same commit: a commit or a staged file
// between two reads could otherwise hide a change.
function changedFiles(top, commit) {
  const index = git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-tool-'));
  try {
    const copy = path.join(dir, 'index');
    fs.cpSync(index, copy, { dereference: true, preserveTimestamps: true });
    const env = { ...process.env, GIT_INDEX_FILE: copy };
    const changed = git(top, ['-c', 'diff.autoRefreshIndex=true', 'diff', commit, '--name-only', '--no-renames',
      '--ignore-submodules=none', '-z', '--'], env);
    return changed + git(top, ['ls-files', '--others', '--exclude-standard', '-z'], env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const headCommit = top => git(top, ['rev-parse', '--verify', 'HEAD']);

function sourceState(top, prefix, commit) {
  const files = changedFiles(top, commit).split('\0').filter(file => {
    const relative = file.startsWith(prefix) ? file.slice(prefix.length) : file;
    return file && !moePaths.some(name => relative === name || relative.startsWith(name + '/'));
  });
  const source = contentDigest(top, files, createHash('sha256').update(commit));
  return { commit, source, localChanges: files.length > 0 };
}

function command(root, id) {
  if (!id) throw new Error('Usage: moe-tool [--fresh] <id> [arguments]');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error('Invalid command id');
  const disabled = json(path.join(control, '.moe/project.json'))?.settings?.toolbox?.disabled ?? [];
  if (!Array.isArray(disabled)) throw new Error('Invalid settings.toolbox.disabled');
  if (disabled.includes(id)) throw new Error('Command disabled: ' + id);

  // Mirror only the fields used here. toolbox/manifest.ts validates the full manifest.
  const manifest = json(path.join(root, 'moe-toolbox.json'));
  if (manifest?.protocol !== 1) throw new Error('Expected moe-toolbox.json protocol 1');
  const entries = Array.isArray(manifest.commands) ? manifest.commands.filter(c => c?.id === id) : [];
  if (!entries.length) throw new Error('Unknown command: ' + id);
  if (entries.length !== 1) throw new Error('Duplicate command id: ' + id);
  const { run, lines = 40 } = entries[0];
  if (typeof run !== 'string' || !/^(?!\s+$)[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]{1,300}$/u.test(run)) {
    throw new Error('Invalid run for ' + id);
  }
  if (!Number.isInteger(lines) || lines < 1 || lines > 1000) throw new Error('Invalid lines for ' + id);
  return { run, lines };
}

function quote(arg) {
  if (!windows) return "'" + arg.replaceAll("'", "'\\''") + "'";
  if (/["%\r\n]/.test(arg)) throw new Error('Cannot safely pass argument to cmd.exe');
  // Windows argv parsing treats a backslash before the closing quote as an escape.
  return '"' + arg.replace(/\\+$/, slashes => slashes + slashes) + '"';
}

// An argument brings its own quotes. Inside another string (or after an
// escape) those quotes could instead expose shell operators in the argument.
// A Windows program also misreads a quote after a backslash or beside a quote.
function checkPosition(prefix, next) {
  const unsafe = windows
    ? /"|\^$/.test(prefix.replace(/\^.|"[^"]*"/g, ''))
      || next !== undefined && (/[\\"]$/.test(prefix) || /^(?:"|'?<)/.test(next))
    : /['"\x60]|[\\$]$/.test(prefix.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, ''));
  if (unsafe) throw new Error('Cannot safely quote argument here; use a standalone placeholder');
}

function expand(run, args) {
  const values = new Map();
  const line = run.replace(/(["']?)<([a-zA-Z](?:[\w. -]*[\w.-])?)>\1/g, (match, delimiter, name, offset) => {
    checkPosition(run.slice(0, offset), run.slice(offset + match.length));
    if (!values.has(name)) {
      if (values.size === args.length) throw new Error('Missing argument for <' + name + '>');
      values.set(name, quote(args[values.size]));
    }
    return values.get(name);
  });
  if (args.length > values.size) checkPosition(run);
  return [line, ...args.slice(values.size).map(quote)].join(' ');
}

function logDirectory() {
  let dir = control;
  for (const name of ['logs', 'moe-tools']) {
    dir = path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Expected a directory, not a link: ' + dir);
  }
  const ignore = path.join(dir, '.gitignore');
  try {
    fs.writeFileSync(ignore, '*\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(ignore).isFile()) throw error;
  }
  const cutoff = Date.now() - 30 * 86400000;
  for (const name of fs.readdirSync(dir)) {
    if (name === '.gitignore') continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.mtimeMs < cutoff) fs.unlinkSync(file);
    } catch {
      // Another call may have removed it, or Windows may have it locked. Retry next run.
    }
  }
  return dir;
}

function tail(log, lines) {
  const fd = fs.openSync(log, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const rows = buf.toString('utf8', 0, n).split(/\r?\n/);
    if (rows.at(-1) === '') rows.pop();
    return rows.slice(-lines).map(row => row.match(/^.{0,500}/su)[0]);
  } finally {
    fs.closeSync(fd);
  }
}

function shortText(rows) {
  let bytes = 0;
  let i = rows.length;
  while (i > 0) {
    bytes += Buffer.byteLength(rows[i - 1]) + (i === rows.length ? 0 : 1);
    if (bytes > 4096) break;
    i--;
  }
  return rows.slice(i).join('\n');
}

function save(result) {
  const file = result.log.replace(/\.log$/, '.json');
  const temp = file + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(result)); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    fs.unlinkSync(temp);
    throw error;
  }
}

// The background process of one run. An error of its own also goes to the log.
function work(claim) {
  const { top, prefix, line, lines, since, ...job } = json(claim);
  new Worker(script, { workerData: claim }).unref(); // the job and Git block this thread
  const start = Date.now();
  const r = spawnSync(line, { cwd: path.join(top, prefix), shell: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  const durationMs = Date.now() - start;
  if (r.error) throw r.error;
  const exitCode = r.status ?? 128 + os.constants.signals[r.signal];
  const text = shortText(tail(job.log, lines));
  const result = { ...job, exitCode, startedAt: new Date(start).toISOString(), durationMs, text };
  let source;
  try { source = sourceState(top, prefix, headCommit(top)).source; }
  catch { /* A source that cannot be read again counts as changed. */ }
  if (source !== job.source) result.sourceChanged = true;
  save(result);
}

// Says that the process of a run is there. A process id cannot: after a restart another process can have it.
function touch(claim) {
  const now = new Date();
  try { fs.utimesSync(claim, now, now); }
  catch { /* Windows may have it locked. Retry in 10 seconds. */ }
}

const isAlive = claim => Date.now() - (fs.statSync(claim, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 60000;

function lastNumber(stem) {
  const prefix = path.basename(stem);
  const names = fs.readdirSync(path.dirname(stem)).filter(name => name.startsWith(prefix));
  return Math.max(0, ...names.map(name => parseInt(name.slice(prefix.length), 10) || 0));
}

// Creating the claim decides which call starts a run. Nobody takes over or
// deletes the claim of a dead run: two calls could then both start the next one.
function start(stem, number, job) {
  const claim = stem + number + '.job';
  const log = stem + number + '.log';
  try {
    fs.writeFileSync(claim, JSON.stringify({ ...job, log, since: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') return undefined;
    throw error;
  }
  const own = { number, alive: true };
  const fd = fs.openSync(log, 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [script, '--job', claim], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
    for (const event of ['error', 'exit']) child.on(event, () => { own.alive = false; });
    child.unref();
  } finally {
    fs.closeSync(fd);
  }
  return own;
}

// Finds the run of this source or starts one, and waits for its result.
async function share(stem, job, fresh, deadline) {
  let own;
  for (;;) {
    const number = own?.number ?? lastNumber(stem);
    const file = stem + number;
    // Look at the process first: it ends right after it saves the result.
    const alive = own ? own.alive : isAlive(file + '.job');
    const result = (own || !fresh) && fs.existsSync(file + '.json') && json(file + '.json');
    if (result && (own || !result.sourceChanged)) return { file, result, saved: !own };
    if (own && !alive) throw new Error('The job ended without a result. Log: ' + file + '.log');
    if (!own && (fresh || result || !alive)) own = start(stem, number + 1, job);
    else if (Date.now() >= deadline) return { file };
    else await sleep(100);
  }
}

function print({ file, result, saved }, lines) {
  const log = file + '.log';
  if (!result) {
    console.log('still running since ' + json(file + '.job').since + ' (exit 75); to wait for it, run the same command again without --fresh');
    console.log(log);
    return 75;
  }
  const { exitCode, durationMs, workerId, startedAt, sourceChanged, text } = result;
  let note = '';
  if (saved) note = '; saved result from ' + (workerId ?? 'no worker') + ' at ' + startedAt + '; --fresh before the id runs the job again';
  else if (sourceChanged) note = '; files changed during the run, so the next call runs the job again';
  console.log((exitCode ? 'failed' : 'passed') + ' (exit ' + exitCode + ', ' + durationMs + ' ms' + note + ')');
  let rows;
  try { rows = tail(log, lines); }
  catch { rows = text.split('\n'); } // the cleanup can take the log before the result
  for (const row of rows) console.log(row);
  console.log(log);
  return exitCode;
}

async function main(argv) {
  if (argv[0] === '--job') return work(argv[1]);
  const started = Date.now();
  const fresh = argv[0] === '--fresh';
  const [id, ...args] = argv.slice(fresh ? 1 : 0);
  if (!control) throw new Error('MOE_PROJECT_PATH is required');
  const top = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const prefix = git(control, ['rev-parse', '--show-prefix']);
  const commit = headCommit(top);
  const { run, lines } = command(path.join(top, prefix), id);
  const line = expand(run, args);
  const wait = process.env.MOE_TOOL_WAIT_SECONDS || 540;
  if (!(wait >= 0)) throw new Error('Invalid MOE_TOOL_WAIT_SECONDS');
  const { platform } = process;
  const state = sourceState(top, prefix, commit);
  const workerId = process.env.MOE_WORKER_ID || null;
  const job = { id, run, args, platform, ...state, workerId, taskId: currentTask(workerId), top, prefix, line, lines };
  const key = createHash('sha256').update(JSON.stringify([id, run, args, platform, state.source])).digest('hex');
  const stem = path.join(logDirectory(), id + '.' + key + '.');
  return print(await share(stem, job, fresh, started + wait * 1000), lines);
}

if (isMainThread) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error('moe-tool: ' + error.message.replace(/[\r\n]+/g, ' '));
    process.exitCode = 64;
  }
} else {
  setInterval(touch, 10000, workerData);
}
