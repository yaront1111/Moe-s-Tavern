#!/usr/bin/env node
// Shared commands run in the caller's worktree, never in the daemon.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const windows = process.platform === 'win32';
const control = process.env.MOE_PROJECT_PATH && path.resolve(process.env.MOE_PROJECT_PATH);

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
  '.claude/agents', '.claude/skills', '.claude/settings.local.json', 'logs/moe-usage'];

function fileDigest(file, buffer) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 'deleted';
  if (stat.isSymbolicLink()) return 'link:' + fs.readlinkSync(file);
  if (!stat.isFile()) return randomUUID(); // e.g. dirty submodule: never match another run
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

// Without refresh, diff lists touched but unchanged files. Even with
// --no-optional-locks it can write the refreshed index, so give it a copy.
function changedFiles(top) {
  const index = git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-tool-'));
  try {
    const copy = path.join(dir, 'index');
    fs.cpSync(index, copy, { dereference: true, preserveTimestamps: true });
    return git(top, ['-c', 'diff.autoRefreshIndex=true', 'diff', 'HEAD', '--name-only', '--no-renames', '-z'],
      { ...process.env, GIT_INDEX_FILE: copy });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function sourceState(top, prefix, commit) {
  const diff = changedFiles(top);
  const added = git(top, ['ls-files', '--others', '--exclude-standard', '-z']);
  const paths = new Set((diff + added).split('\0').filter(file => {
    const relative = file.startsWith(prefix) ? file.slice(prefix.length) : file;
    return file && !moePaths.some(name => relative === name || relative.startsWith(name + '/'));
  }));
  const hash = createHash('sha256').update(commit);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const file of [...paths].sort()) {
    hash.update('\0' + file + '\0' + fileDigest(path.join(top, file), buffer));
  }
  return { commit, source: hash.digest('hex'), localChanges: paths.size > 0 };
}

function command(root, id) {
  if (!id) throw new Error('Usage: moe-tool <id> [arguments]');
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
function checkPosition(prefix) {
  const unsafe = windows
    ? /"|\^$/.test(prefix.replace(/\^.|"[^"]*"/g, ''))
    : /['"\x60]|[\\$]$/.test(prefix.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, ''));
  if (unsafe) throw new Error('Cannot safely quote argument here; use a standalone placeholder');
}

function expand(run, args) {
  const values = new Map();
  const line = run.replace(/(["']?)<([a-zA-Z](?:[\w. -]*[\w.-])?)>\1/g, (_, delimiter, name, offset) => {
    checkPosition(run.slice(0, offset));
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

function tail(fd, lines) {
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
  const n = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
  const rows = buf.toString('utf8', 0, n).split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  return rows.slice(-lines).map(row => row.match(/^.{0,500}/su)[0]);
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

function execute(root, line, lines, job) {
  const fd = fs.openSync(job.log, 'wx+', 0o600);
  try {
    const start = Date.now();
    const r = spawnSync(line, { cwd: root, shell: true, stdio: ['ignore', fd, fd], windowsHide: true });
    const durationMs = Date.now() - start;
    if (r.error) throw r.error;
    const exitCode = r.status ?? 128 + os.constants.signals[r.signal];
    const rows = tail(fd, lines);
    const result = { ...job, exitCode, startedAt: new Date(start).toISOString(), durationMs, text: shortText(rows) };
    try {
      save(result);
    } catch (error) {
      console.error('moe-tool: warning: could not save result: ' + error.message);
    }
    return { result, rows };
  } finally {
    fs.closeSync(fd);
  }
}

function print({ result, rows }) {
  const { exitCode, durationMs, log } = result;
  console.log((exitCode ? 'failed' : 'passed') + ' (exit ' + exitCode + ', ' + durationMs + ' ms)');
  for (const row of rows) console.log(row);
  console.log(log);
  return exitCode;
}

function main([id, ...args]) {
  if (!control) throw new Error('MOE_PROJECT_PATH is required');
  const top = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const prefix = git(control, ['rev-parse', '--show-prefix']);
  const root = path.join(top, prefix);
  const commit = git(top, ['rev-parse', '--verify', 'HEAD']);
  const { run, lines } = command(root, id);
  const line = expand(run, args);
  const state = sourceState(top, prefix, commit);
  const workerId = process.env.MOE_WORKER_ID || null;
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const log = path.join(logDirectory(), [id, stamp, randomUUID(), 'log'].join('.'));
  const job = { id, run, args, platform: process.platform, ...state, workerId, taskId: currentTask(workerId), log };
  return print(execute(root, line, lines, job));
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error('moe-tool: ' + error.message.replace(/[\r\n]+/g, ' '));
  process.exitCode = 64;
}
