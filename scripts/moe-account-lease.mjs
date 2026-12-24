#!/usr/bin/env node
// Claude account rotation, wrapper side. moe-agent.{sh,ps1} lease an account
// from the daemon (moe.lease_account) before every claude launch; this helper
// turns the reply into one tab-separated line, checks an account's sign-in
// after a launch fails fast, pre-accepts an interactive seat's folder trust,
// and turns an interactive seat's statusline input into a usage sample.
// A Claude config directory is handed to claude as CLAUDE_CONFIG_DIR, and this
// helper opens exactly two files inside one:
// - `trust` sets projects[<key>].hasTrustDialogAccepted in that account's
//   .claude.json for an interactive seat, under claude's own lock (human
//   sign-off 2026-10-26, task-7a0b1881). Nothing read from that file, no path
//   from it and no env value is ever printed.
// - Only `vm-credential` and `vm-credential-state` open .credentials.json, and
//   read-only, for a verified-local VM seat's job credential (human directive
//   2026-11-05, task-a200486f). They take only the short-lived access token and
//   its expiry. The refresh token is never printed, passed or used, and the
//   file is never written: renewal is left to the host's own claude.
// Every other file in the folder is never opened. From `claude auth status
// --json` it reads the exit code and authMethod; nothing else in that output
// is printed, stored or sent. `vm-credential` also reads the account's minted
// VM token from <accounts dir>/claude-vm-tokens/<id>.token, which
// `accounts vm-token` writes outside every Claude config folder; a minted token
// still wins over the sign-in. A credential goes only to stdout.
//
//   gate                                         go | off | skip<TAB><note>
//   retry-sec                                    configured account wait seconds (default 300)
//   pick              (stdin: the lease reply)   leased<TAB><id><TAB><peak|?><TAB><configDir>
//                                                | wait<TAB><sec><TAB><retryAt> | off<TAB><note> | unavailable<TAB><why>
//   signin-state <configDir> <claude command...> subscription | signed_out | other | unknown
//   trust <configDir> <projectDir> [<launchDir>] trusted | granted | refused<TAB><sec><TAB><reason>
//   statusline        claude's statusLine command: prints a line, writes MOE_ACCOUNT_SAMPLE_FILE
//   statusline-settings <file>                   writes the --settings JSON that installs it
//   vm-credential <id>                           the account's minted VM token on stdout (for a pipe), from <accounts dir>/claude-vm-tokens/;
//                                                else exit 3 with MOE_VM_TOKEN_UNAVAILABLE
//   vm-credential <id> <configDir> <claude command...>
//                                                the minted token, else the sign-in's access token (renewed by claude
//                                                when 5 minutes or less are left), on stdout with no newline;
//                                                else exit 3 with MOE_VM_CREDENTIAL_UNAVAILABLE reason=<reason>
//   vm-credential-state <id> <configDir> <claude command...>
//                                                minted | signin<TAB><expiresAt ISO> | unavailable<TAB><reason>, never a credential
//   codex-trust <folder> <codex command...>      trusted | untrusted | unknown: whether the Codex login of the caller's
//                                                CODEX_HOME trusts the folder. Codex answers (codex-account.mjs), and
//                                                no trust entry is written
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Credentials that outrank a claude.ai login; never reach a leased claude. Same list as the daemon's accounts/registry.ts. */
export const TOKEN_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
/** Cloud-provider switches: with one set, claude ignores logins, so rotation stands down. Same list as registry.ts. */
export const PROVIDER_ENV = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
/** A Claude long-lived token as `claude setup-token` prints it. Same as the daemon's accounts/vmTokens.ts. */
export const VM_TOKEN_RE = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,1000}$/;
export const MAX_VM_TOKEN_BYTES = 1100;

const SELF = fileURLToPath(import.meta.url);
const WINDOW_RE = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_WINDOWS = 8;
const DEFAULT_RETRY_CAP_SEC = 300;
const PROBE_TIMEOUT_MS = 60_000;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const OFF_RE = /^(0|false|off|no)$/i;
const UNREADABLE = 'unavailable\tunreadable reply from the daemon';
const USAGE = 'usage: node moe-account-lease.mjs gate | pick | signin-state <configDir> <claude command...> '
  + '| trust <configDir> <projectDir> [<launchDir>] | statusline | statusline-settings <file> | vm-credential <id> '
  + '| vm-credential <id> <configDir> <claude command...> | vm-credential-state <id> <configDir> <claude command...> | retry-sec '
  + '| codex-trust <folder> <codex command...>';
const MAX_CONFIG_BYTES = 16 * 1024 * 1024;
const TRUST_LOCK_WAIT_MS = 2000;
const TRUST_POLL_MS = 50;
// proper-lockfile's default `stale`, which claude's .claude.json lock keeps: the
// holder refreshes the lock folder's mtime every 5 s, and the library treats a
// lock whose mtime is older than this as abandoned and removes it.
const CLAUDE_LOCK_STALE_MS = 10_000;
const GIT_TIMEOUT_MS = 10_000;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const TRUST_REASON = {
  missing: 'no .claude.json in the account folder',
  notFile: "the account's .claude.json is not a regular file",
  tooBig: "the account's .claude.json is over 16 MiB",
  notObject: "the account's .claude.json is not a JSON object",
  locked: "the account's .claude.json is locked by another claude",
  rewrite: "the account's .claude.json could not be rewritten",
  readBack: 'the trust entry did not read back',
  outside: 'the launch directory is outside the project',
};

const isOff = (value) => OFF_RE.test(String(value ?? '').trim());
const isSet = (value) => typeof value === 'string' && value.trim() !== '' && !isOff(value);
const oneLine = (value, max = 300) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** MOE_ACCOUNT_RETRY_SEC as a whole number of seconds >= 1, else 300. */
function retryCapSec(env) {
  const cap = Number.parseInt(env.MOE_ACCOUNT_RETRY_SEC ?? '', 10);
  return cap >= 1 ? cap : DEFAULT_RETRY_CAP_SEC;
}

/** `go`, `off` (MOE_ACCOUNT_ROTATION is 0/false/off/no), or `skip<TAB><note>` when a cloud provider is selected. */
export function gateLine(env = process.env, cli = 'claude') {
  if (isOff(env.MOE_ACCOUNT_ROTATION)) return 'off';
  if (cli === 'codex') return 'go';
  const provider = PROVIDER_ENV.find((name) => isSet(env[name]));
  return provider
    ? `skip\tMOE_ACCOUNT_SKIPPED: ${provider} is set, so claude does not use claude.ai logins; launching without rotation.`
    : 'go';
}

/** A Windows daemon's drive path as a WSL wrapper sees it (/mnt/<drive>/...), the rule of TerminalAgentLauncher.toWslPath. */
export function localConfigDir(dir, platform = process.platform) {
  if (platform === 'win32') return dir;
  const match = /^([A-Za-z]):\/?(.*)$/.exec(dir.replace(/\\/g, '/'));
  if (!match) return dir;
  const drive = match[1].toLowerCase();
  return match[2] ? `/mnt/${drive}/${match[2]}` : `/mnt/${drive}`;
}

/** moe.lease_account's reply -> the one line the wrappers read (see the header). */
export function pickLine(text, env = process.env, platform = process.platform, cli = 'claude') {
  const raw = String(text ?? '').trim();
  if (!raw) return 'unavailable\tno reply from the daemon';
  let reply;
  try {
    reply = JSON.parse(raw);
  } catch {
    return UNREADABLE;
  }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return UNREADABLE;
  // An older daemon may ignore the provider and return its Claude rotation state.
  // It cannot authorize either a Codex login or a personal-home fallback.
  if ((reply.provider ?? 'claude') !== cli) return UNREADABLE;
  if (reply.rotation === false) {
    const reason = typeof reply.reason === 'string' ? oneLine(reply.reason) : '';
    return `off\t${reason ? `MOE_ACCOUNT_SKIPPED: ${reason}; launching without rotation.` : ''}`;
  }
  if (reply.rotation !== true) return UNREADABLE;
  if (reply.accountId === null) {
    if (typeof reply.retryInSec !== 'number' || !Number.isFinite(reply.retryInSec)) return UNREADABLE;
    const sec = Math.max(1, Math.min(Math.ceil(reply.retryInSec), retryCapSec(env)));
    return `wait\t${sec}\t${reply.needsSignIn ? 'check-Codex-sign-in' : oneLine(reply.retryAt, 64) || '?'}`;
  }
  const idPattern = cli === 'codex' ? /^codex\.[1-9][0-9]{0,57}$/ : ACCOUNT_ID_RE;
  if (typeof reply.accountId !== 'string' || !idPattern.test(reply.accountId)) return UNREADABLE;
  const dir = typeof reply.configDir === 'string' ? localConfigDir(reply.configDir, platform) : '';
  const absolute = platform === 'win32' ? path.win32.isAbsolute(dir) : path.posix.isAbsolute(dir);
  if (!dir || /[\t\r\n]/.test(dir) || !absolute) return `unavailable\tno usable config directory for ${reply.accountId}`;
  const peak = typeof reply.peakPercent === 'number' && Number.isFinite(reply.peakPercent)
    ? String(Math.round(reply.peakPercent * 10) / 10)
    : '?';
  return `leased\t${reply.accountId}\t${peak}\t${dir}`;
}

/** The env of a claude bound to one account: its config directory, and nothing that outranks or bypasses its login. */
export function accountEnv(env, dir, platform = process.platform) {
  const drop = new Set([...TOKEN_ENV, ...PROVIDER_ENV, 'CLAUDE_CONFIG_DIR']);
  const next = {};
  for (const [name, value] of Object.entries(env)) {
    // Windows env names are case-insensitive: drop every spelling.
    if (!drop.has(platform === 'win32' ? name.toUpperCase() : name)) next[name] = value;
  }
  next.CLAUDE_CONFIG_DIR = dir;
  return next;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Windows env names are case-insensitive, but a copied env is a plain object ("Path", not "PATH"). */
function envValue(env, name) {
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

/**
 * Where cmd.exe would find `bin`: PATH x PATHEXT, or the path itself when it
 * names a folder; the current directory is skipped. The daemon CLI's
 * findWindowsCommand (accounts/accountCommand.ts), kept identical. Resolving first
 * is how a missing claude is told apart from a signed-out one: `cmd /c
 * <missing>` exits 1, the same code a signed-out `claude auth status` returns.
 */
export function findWindowsCommand(bin, env = process.env, exists = isFile) {
  const exts = (envValue(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').filter(Boolean);
  const names = path.win32.extname(bin) ? [bin, ...exts.map((ext) => bin + ext)] : exts.map((ext) => bin + ext);
  const dirs = /[\\/]/.test(bin)
    ? ['']
    : (envValue(env, 'PATH') ?? '').split(';').map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? path.win32.join(dir, name) : name;
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function quoteForCmd(word) {
  return word === '' || /[\s&()^|<>,;=]/.test(word) ? `"${word}"` : word;
}

/**
 * How to run `<command words> <tail...>`: { file, args, shell }, or null when
 * it cannot be run safely. A .js/.mjs/.cjs claude runs under this node. On
 * Windows the command is resolved first (findWindowsCommand); an .exe/.com runs
 * directly and anything else (npm's claude.cmd shim) through cmd.exe, which
 * expands %VAR% even inside quotes and has no escape for '"', so a word
 * carrying either is not run at all. Neither is a .ps1: cmd.exe would open it
 * with its file association instead of running it.
 */
export function claudeCommand(words, tail, env = process.env, platform = process.platform, exists = isFile) {
  const [bin, ...rest] = words;
  if (!bin) return null;
  const args = [...rest, ...tail];
  if (/\.[cm]?js$/i.test(bin)) return exists(bin) ? { file: process.execPath, args: [bin, ...args], shell: false } : null;
  if (platform !== 'win32') return { file: bin, args, shell: false };
  const found = findWindowsCommand(bin, env, exists);
  if (found === null || /\.ps1$/i.test(found)) return null;
  if (/\.(exe|com)$/i.test(found)) return { file: found, args, shell: false };
  const line = [found, ...args];
  if (line.some((word) => /["%!\r\n]/.test(word))) return null;
  return { file: line.map(quoteForCmd).join(' '), args: [], shell: true };
}

/** How to run `<command words> auth status --json` (claudeCommand's rules); null makes the probe `unknown`. */
export function probeCommand(words, env = process.env, platform = process.platform, exists = isFile) {
  return claudeCommand(words, ['auth', 'status', '--json'], env, platform, exists);
}

/**
 * Exit code and authMethod only. `claude auth status --json` prints its JSON
 * and exits 1 when signed out, so a non-zero exit is `signed_out` only when
 * claude printed a JSON object; any other failure (a flag the operator's
 * command breaks on, a crash) is `unknown`. Stricter than the daemon CLI's
 * check on purpose: this probe runs the operator's command words, and one
 * broken command must not sign every account out in turn.
 */
export function signInStateOf(result) {
  if (!result || result.notFound || typeof result.status !== 'number') return 'unknown';
  let parsed = null;
  try {
    parsed = JSON.parse(String(result.stdout ?? ''));
  } catch {
    return 'unknown';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
  if (result.status !== 0) return 'signed_out';
  return parsed.authMethod === 'claude.ai' ? 'subscription' : 'other';
}

/** Runs `<command words> auth status --json` under the account's directory; stderr is discarded, stdout never echoed. */
export function probeSignIn(configDir, words, env = process.env, platform = process.platform) {
  const plan = probeCommand(words, env, platform);
  if (!plan) return 'unknown';
  const options = {
    env: accountEnv(env, configDir, platform),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
  };
  const result = plan.shell ? spawnSync(plan.file, { ...options, shell: true }) : spawnSync(plan.file, plan.args, options);
  return signInStateOf({
    status: result.error ? null : result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    notFound: result.error?.code === 'ENOENT',
  });
}

/** statusLine stdin `rate_limits.<window>.{used_percentage, resets_at}` -> report windows (percent 0-100, resetsAt epoch s). */
export function statuslineSample(input) {
  const windows = {};
  const limits = input?.rate_limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return windows;
  for (const [name, value] of Object.entries(limits)) {
    if (Object.keys(windows).length >= MAX_WINDOWS) break;
    if (!WINDOW_RE.test(name) || !value || typeof value !== 'object') continue;
    if (typeof value.used_percentage !== 'number' || !Number.isFinite(value.used_percentage)) continue;
    windows[name] = {
      percent: value.used_percentage,
      ...(typeof value.resets_at === 'number' && Number.isFinite(value.resets_at) && { resetsAt: value.resets_at }),
    };
  }
  return windows;
}

/** The status line itself: model | account | 5h 42% | 7d 63%. ASCII only, so any console shows it. */
export function formatStatus(input, accountId, windows) {
  const short = { five_hour: '5h', seven_day: '7d' };
  const model = oneLine(input?.model?.display_name || input?.model?.id, 40) || 'claude';
  const usage = Object.entries(windows).map(([name, window]) => `${short[name] ?? name} ${Math.floor(window.percent)}%`);
  return [model, accountId || 'no account', ...usage].join(' | ');
}

/**
 * The --settings JSON an interactive leased seat gets, so its statusline feeds
 * the usage sample. On Windows claude runs the command through Git Bash, or
 * PowerShell without it: a bare `node` and a single-quoted forward-slash path
 * read the same in both (null when the path holds a quote).
 */
export function statuslineSettingsJson(nodePath, scriptPath, platform = process.platform) {
  let command;
  if (platform === 'win32') {
    const script = scriptPath.replace(/\\/g, '/');
    if (script.includes("'")) return null;
    command = `node '${script}' statusline`;
  } else {
    const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
    command = `${quote(nodePath)} ${quote(scriptPath)} statusline`;
  }
  return JSON.stringify({ statusLine: { type: 'command', command } });
}

/** Atomic, so the wrapper never reads half a sample. A failed rename (the ps1 reader holds the file) leaves no temp file. */
export function writeSample(file, sample) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(sample), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    attempt((name) => fs.rmSync(name, { force: true }), tmp);
    throw error;
  }
}

// --- trust: claude stops an interactive launch at "Do you trust the files in
// this folder?" unless projects[<git top-level of the cwd, else the cwd>] (or
// a projects[dir] on the walk from the cwd up to it) in $CLAUDE_CONFIG_DIR/
// .claude.json has hasTrustDialogAccepted: true; -p never asks. Accepting the
// dialog writes that key, '/'-separated on Windows. claude saves the file under
// a mkdir lock at `<file>.lock` (proper-lockfile), re-reading under it, as
// JSON.stringify(config, null, 2) without a trailing newline: so does this.

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function attempt(fn, dir) {
  try {
    return fn(dir);
  } catch {
    return null;
  }
}

// cwd: Windows looks a bare command up in the current directory first, and that
// is the project being trusted; node's own folder is not.
function gitTopLevel(dir) {
  const result = spawnSync('git', ['-C', path.resolve(dir), 'rev-parse', '--show-toplevel'], {
    cwd: path.dirname(process.execPath), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, windowsHide: true,
  });
  return result.status === 0 && typeof result.stdout === 'string' ? result.stdout.trim() || null : null;
}

/** The key forms claude may look a directory up under: Windows gets '/' separators and an uppercase drive too. */
function keyForms(dir, platform) {
  if (platform !== 'win32') return [path.posix.resolve(dir)];
  const key = path.win32.resolve(dir).replace(/\\/g, '/');
  const trimmed = /^[A-Za-z]:\/$/.test(key) ? key : key.replace(/\/+$/, '');
  return [trimmed, trimmed.replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase())];
}

/** Every key to trust for a launch directory: the directory, its real path and its git top-level, deduped. */
export function trustKeys(dir, { platform = process.platform, realpath = fs.realpathSync, gitTop = gitTopLevel } = {}) {
  const keys = new Set();
  for (const candidate of [dir, attempt(realpath, dir), attempt(gitTop, dir)]) {
    if (typeof candidate === 'string' && candidate) keyForms(candidate, platform).forEach((key) => keys.add(key));
  }
  return [...keys];
}

/** True when `launchDir` is `projectDir` or below it (Windows compares case-insensitively). */
export function launchInside(projectDir, launchDir, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const rel = paths.relative(paths.resolve(projectDir), paths.resolve(launchDir));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel));
}

/** { config, mode } or { reason }: a regular file of at most 16 MiB holding a JSON object whose projects is an object if set. */
function readConfig(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { reason: TRUST_REASON.missing };
  }
  if (!stat.isFile()) return { reason: TRUST_REASON.notFile };
  if (stat.size > MAX_CONFIG_BYTES) return { reason: TRUST_REASON.tooBig };
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { reason: TRUST_REASON.notObject };
  }
  if (!isPlainObject(config) || (config.projects !== undefined && !isPlainObject(config.projects))) return { reason: TRUST_REASON.notObject };
  return { config, mode: stat.mode & 0o777 };
}

function isTrusted(config, keys) {
  const projects = config.projects ?? {};
  return keys.every((key) => Object.hasOwn(projects, key) && isPlainObject(projects[key]) && projects[key].hasTrustDialogAccepted === true);
}

/** True only for a lock folder claude's own lock library would take over: its mtime is CLAUDE_LOCK_STALE_MS old. */
function isStaleLock(lockDir) {
  try {
    const stat = fs.lstatSync(lockDir);
    return stat.isDirectory() && stat.mtimeMs < Date.now() - CLAUDE_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * 'held' (this call created the lock), 'busy' (another holder for the whole wait) or 'error'.
 * A stale lock (a killed holder's) is removed once and retaken, as proper-lockfile does; a
 * live holder refreshes its lock, so it is never stale.
 */
function takeLock(lockDir, waitMs) {
  const deadline = Date.now() + waitMs;
  let reclaimed = false;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return 'held';
    } catch (error) {
      if (error?.code !== 'EEXIST') return 'error';
      if (!reclaimed && isStaleLock(lockDir)) {
        reclaimed = true;
        attempt((dir) => fs.rmdirSync(dir), lockDir);
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) return 'busy';
      sleepMs(Math.min(TRUST_POLL_MS, left));
    }
  }
}

/** Temp file + rename in the same folder, with the original mode; Windows may refuse a rename for a moment. */
function replaceFile(file, text, mode) {
  const tmp = `${file}.moe-${process.pid}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, text, { flag: 'wx', mode });
    fs.chmodSync(tmp, mode);
    for (let tries = 1; ; tries += 1) {
      try {
        fs.renameSync(tmp, file);
        return true;
      } catch (error) {
        if (tries >= 5 || !RENAME_RETRY_CODES.has(error?.code)) throw error;
        sleepMs(TRUST_POLL_MS);
      }
    }
  } catch {
    attempt((name) => fs.rmSync(name, { force: true }), tmp);
    return false;
  }
}

/** Under claude's lock: re-read, set the missing keys, rewrite, read back. 'trusted', 'granted' or a refusal reason. */
function grantLocked(file, keys, waitMs) {
  const lockDir = `${file}.lock`;
  const lock = takeLock(lockDir, waitMs);
  if (lock !== 'held') return lock === 'busy' ? TRUST_REASON.locked : TRUST_REASON.rewrite;
  try {
    const current = readConfig(file);
    if (current.reason) return current.reason;
    const { config } = current;
    if (isTrusted(config, keys)) return 'trusted';
    config.projects ??= {};
    for (const key of keys) {
      const entry = Object.hasOwn(config.projects, key) && isPlainObject(config.projects[key]) ? config.projects[key] : {};
      if (entry.hasTrustDialogAccepted !== true) config.projects[key] = { ...entry, hasTrustDialogAccepted: true };
    }
    if (!replaceFile(file, JSON.stringify(config, null, 2), current.mode)) return TRUST_REASON.rewrite;
    const after = readConfig(file);
    return !after.reason && isTrusted(after.config, keys) ? 'granted' : TRUST_REASON.readBack;
  } finally {
    // Only ever this call's own lock here; takeLock removes a killed holder's once it is stale.
    attempt((dir) => fs.rmdirSync(dir), lockDir);
  }
}

/**
 * `trusted`, `granted`, or `refused<TAB><sec><TAB><reason>` (one fixed reason;
 * sec = MOE_ACCOUNT_RETRY_SEC, else 300). A launch directory outside the
 * project is never granted. Options: env, platform, realpath, gitTop, lockWaitMs.
 */
export function trustLine(configDir, projectDir, launchDir = projectDir, options = {}) {
  const { env = process.env, lockWaitMs = TRUST_LOCK_WAIT_MS, ...keyOptions } = options;
  const refused = (reason) => `refused\t${retryCapSec(env)}\t${reason}`;
  try {
    const keys = trustKeys(launchDir, keyOptions);
    const file = path.join(configDir, '.claude.json');
    const first = readConfig(file);
    const trusted = !first.reason && isTrusted(first.config, keys);
    if (!launchInside(projectDir, launchDir, keyOptions.platform)) return trusted ? 'trusted' : refused(TRUST_REASON.outside);
    // A file that does not parse may be one claude is writing: grantLocked reads it again under the lock.
    if (first.reason && first.reason !== TRUST_REASON.notObject) return refused(first.reason);
    if (trusted) return 'trusted';
    const result = grantLocked(file, keys, lockWaitMs);
    return result === 'trusted' || result === 'granted' ? result : refused(result);
  } catch {
    return refused(TRUST_REASON.rewrite);
  }
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * True when the sample file already holds a refusal for this account:
 * moe-account-switch wrote it when claude stopped at the limit, and a later
 * statusline refresh must not turn it back into an ordinary sample. The wrapper
 * deletes the file before every launch.
 */
export function holdsRefusal(file, accountId) {
  try {
    const sample = JSON.parse(fs.readFileSync(file, 'utf8'));
    return sample?.accountId === accountId && sample.refused === true;
  } catch {
    return false;
  }
}

function statusline(env) {
  let input = {};
  try {
    input = JSON.parse(readStdin() || '{}');
  } catch {
    /* the fallback line */
  }
  const windows = statuslineSample(input);
  const accountId = ACCOUNT_ID_RE.test(env.MOE_ACCOUNT_ID ?? '') ? env.MOE_ACCOUNT_ID : '';
  if (accountId && env.MOE_ACCOUNT_SAMPLE_FILE && Object.keys(windows).length && !holdsRefusal(env.MOE_ACCOUNT_SAMPLE_FILE, accountId)) {
    try {
      writeSample(env.MOE_ACCOUNT_SAMPLE_FILE, { accountId, windows, refused: false });
    } catch {
      /* best effort: a sample never breaks the status line */
    }
  }
  console.log(formatStatus(input, accountId, windows));
}

/** The machine's account list: the daemon's registry.ts registryFilePath rule. */
export function accountsFile(env = process.env) {
  const override = env.MOE_ACCOUNTS_FILE?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.moe', 'claude-accounts.json');
}

/** Where `accounts vm-token` stores the account's token (registry.ts vmTokenFile); null for a bad id. */
export function vmTokenPath(env, id) {
  return ACCOUNT_ID_RE.test(id ?? '') ? path.join(path.dirname(accountsFile(env)), 'claude-vm-tokens', `${id}.token`) : null;
}

/** The stored token; null unless a regular file in a real store folder holds exactly one token. Never throws. No mode check: WSL drvfs reports 0777. */
export function readVmCredential(env, id) {
  const file = vmTokenPath(env, id);
  let fd = null;
  try {
    if (!file || !fs.lstatSync(path.dirname(file)).isDirectory() || !fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_VM_TOKEN_BYTES) return null;
    const buffer = Buffer.alloc(MAX_VM_TOKEN_BYTES + 1);
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const token = buffer.toString('utf8', 0, size);
    return size <= MAX_VM_TOKEN_BYTES && VM_TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}

// --- vm-credential from the account's own host sign-in (human directive
// 2026-11-05, task-a200486f). Read-only: only claudeAiOauth.accessToken and
// expiresAt leave readSignInCredential; the refresh token is never kept,
// printed, passed or used, and the file is never written. Claude 2.1.318 renews
// its sign-in when now + 300000 >= expiresAt (its bundled Ex()), so the helper
// asks the host's own claude to renew only inside that same window. The task
// docs read the exported reason list.
export const VM_CREDENTIAL_REASONS = Object.freeze(['no-signin-file', 'signed-out', 'expired', 'no-claude']);
const SIGNIN_FILE = '.credentials.json';
const MAX_SIGNIN_BYTES = 65536;
const RENEW_MARGIN_MS = 300_000;
const MAX_DATE_MS = 8.64e15;

/** The whole file, or null: a regular file of at most `max` bytes, opened read-only without following a symlink. */
function readSmallFile(file, max) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const buffer = Buffer.alloc(max + 1);
    let size = 0;
    let n;
    while (size < buffer.length && (n = fs.readSync(fd, buffer, size, buffer.length - size, size)) > 0) size += n;
    return size <= max ? buffer.toString('utf8', 0, size) : null;
  } catch {
    return null;
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}

/** { token, expiresAt } from claudeAiOauth, or { reason: 'signed-out' }. Nothing else from the file leaves. */
function signInFromText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { reason: 'signed-out' };
  }
  const oauth = isPlainObject(parsed) ? parsed.claudeAiOauth : null;
  if (!isPlainObject(oauth)) return { reason: 'signed-out' };
  const { accessToken: token, expiresAt, scopes } = oauth;
  const tokenOk = typeof token === 'string' && VM_TOKEN_RE.test(token);
  const expiryOk = Number.isSafeInteger(expiresAt) && expiresAt > 0 && expiresAt < MAX_DATE_MS;
  const scopeOk = Array.isArray(scopes) && scopes.includes('user:inference');
  return tokenOk && expiryOk && scopeOk ? { token, expiresAt } : { reason: 'signed-out' };
}

/**
 * The account's host sign-in, read-only: { token, expiresAt } or { reason }
 * (no-signin-file | signed-out). configDir's last segment must be the id, so a
 * wiring mistake never hands out another account's token. Never throws.
 */
export function readSignInCredential(configDir, id) {
  try {
    if (!ACCOUNT_ID_RE.test(id ?? '') || typeof configDir !== 'string' || !configDir) return { reason: 'no-signin-file' };
    if (path.basename(path.resolve(configDir)) !== id || !fs.lstatSync(configDir).isDirectory()) return { reason: 'no-signin-file' };
    const file = path.join(configDir, SIGNIN_FILE);
    if (!fs.lstatSync(file).isFile()) return { reason: 'no-signin-file' };
    const text = readSmallFile(file, MAX_SIGNIN_BYTES);
    return text === null ? { reason: 'no-signin-file' } : signInFromText(text);
  } catch {
    return { reason: 'no-signin-file' };
  }
}

// The renewal run: one prompt with no tools (the empty last word disables
// every tool), no MCP servers and no saved session. `--tools` is variadic, so
// the prompt goes on stdin, never as a positional. Verified 2026-11-05 against
// an empty CLAUDE_CONFIG_DIR: WSL claude 2.1.318, Windows claude.exe and the
// npm claude.cmd through cmd.exe all answer 'Not logged in · Please run
// /login', and a bad flag answers 'error: unknown option'.
export const RENEW_ARGS = Object.freeze(['-p', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config', '--tools', '']);
export const RENEW_PROMPT = 'Reply with OK.';

/** accountEnv without the seat's identity (every MOE_* name) or Moe's mods (CLAUDE_CODE_PLUGIN_DIRS). */
export function renewEnv(env, dir, platform = process.platform) {
  const next = accountEnv(env, dir, platform);
  for (const name of Object.keys(next)) {
    const key = platform === 'win32' ? name.toUpperCase() : name;
    if (key.startsWith('MOE_') || key === 'CLAUDE_CODE_PLUGIN_DIRS') delete next[name];
  }
  return next;
}

/**
 * Runs the host's own claude once under the account's folder, so claude
 * renews its sign-in under its own cross-process refresh lock, exactly as a
 * host seat starting on that account would. Moe never refreshes, calls an
 * OAuth endpoint or writes the file itself. False only when claude cannot be
 * run (no-claude); any exit or a timeout is true, because the re-read decides.
 * claude's output is never read. Never throws.
 */
export function renewSignIn(configDir, words, env = process.env, platform = process.platform) {
  const plan = claudeCommand(words, RENEW_ARGS, env, platform);
  if (!plan) return false;
  const options = {
    env: renewEnv(env, configDir, platform),
    input: RENEW_PROMPT,
    stdio: ['pipe', 'ignore', 'ignore'],
    cwd: os.tmpdir(),
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
  };
  try {
    const result = plan.shell ? spawnSync(plan.file, { ...options, shell: true }) : spawnSync(plan.file, plan.args, options);
    return result.error?.code !== 'ENOENT';
  } catch {
    return false; // spawnSync refused the arguments: claude never ran
  }
}

/**
 * A VM job credential: { source: 'minted', token } (a stored VM token still
 * wins), { source: 'signin', token, expiresAt } (the host sign-in's access
 * token, with more than 5 minutes left, renewed by claude first when needed),
 * or { reason } from VM_CREDENTIAL_REASONS. Renews at most once. Never throws.
 */
export function resolveVmCredential(env, id, configDir, words, { now = Date.now, renew = renewSignIn } = {}) {
  const minted = readVmCredential(env, id);
  if (minted !== null) return { source: 'minted', token: minted };
  const first = readSignInCredential(configDir, id);
  if (first.reason) return first;
  if (first.expiresAt - now() > RENEW_MARGIN_MS) return { source: 'signin', ...first };
  if (!renew(configDir, words, env)) return { reason: 'no-claude' };
  const after = readSignInCredential(configDir, id);
  if (after.reason) return after;
  return after.expiresAt - now() > RENEW_MARGIN_MS ? { source: 'signin', ...after } : { reason: 'expired' };
}

/** `vm-credential <id> <configDir> <claude...>` and `vm-credential-state`: see the header. */
function vmCredentialCommand(command, args, env) {
  const [id, configDir, ...words] = args;
  if (!id || !configDir || !words[0]) {
    console.error(USAGE);
    return 2;
  }
  const result = resolveVmCredential(env, id, configDir, words);
  if (command === 'vm-credential-state') {
    // Never a credential here: the wrappers log this line.
    if (result.reason) console.log(`unavailable\t${result.reason}`);
    else console.log(result.source === 'minted' ? 'minted' : `signin\t${new Date(result.expiresAt).toISOString()}`);
    return 0;
  }
  if (result.reason) {
    console.error(`MOE_VM_CREDENTIAL_UNAVAILABLE reason=${result.reason}`);
    return 3;
  }
  process.stdout.write(result.token); // stdout only, for a pipe into the VM job runner; never argv
  return 0;
}

export function main(argv, env = process.env) {
  const [command, ...args] = argv;
  switch (command) {
    case 'gate':
      console.log(gateLine(env, args[0]));
      return 0;
    case 'pick':
      console.log(pickLine(readStdin(), env, process.platform, args[0]));
      return 0;
    case 'signin-state': {
      const [configDir, ...words] = args;
      if (!configDir || !words[0]) {
        console.log('unknown');
        return 2;
      }
      console.log(probeSignIn(configDir, words, env));
      return 0;
    }
    case 'trust': {
      const [configDir, projectDir, launchDir] = args;
      if (!configDir || !projectDir) {
        console.error(USAGE);
        return 2;
      }
      console.log(trustLine(configDir, projectDir, launchDir || projectDir, { env }));
      return 0;
    }
    case 'statusline':
      // claude runs this after every message: one line and exit 0, whatever happens.
      try {
        statusline(env);
      } catch {
        console.log('claude');
      }
      return 0;
    case 'statusline-settings': {
      const json = args[0] ? statuslineSettingsJson(process.execPath, SELF) : null;
      if (json === null) {
        console.error(USAGE);
        return 2;
      }
      fs.writeFileSync(args[0], json, { mode: 0o600 });
      return 0;
    }
    case 'retry-sec':
      console.log(retryCapSec(env));
      return 0;
    case 'vm-credential-state':
      return vmCredentialCommand(command, args, env);
    case 'vm-credential': {
      if (!args[0]) {
        console.error(USAGE);
        return 2;
      }
      if (args.length > 1) return vmCredentialCommand(command, args, env);
      const token = readVmCredential(env, args[0]);
      if (token === null) {
        console.error('MOE_VM_TOKEN_UNAVAILABLE');
        return 3;
      }
      process.stdout.write(token); // stdout only, for a pipe into the VM job runner; never argv
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const [a, b] = [fs.realpathSync(process.argv[1]), fs.realpathSync(SELF)];
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    const codexServer = (words, ...extra) => claudeCommand(words, ['-c', 'cli_auth_credentials_store=file', ...extra, 'app-server']);
    if (process.argv[2] === 'codex-sample') {
      const { measureCodex } = await import('./codex-account.mjs');
      const [, , , id, dir, sample, ...words] = process.argv;
      const plans = [codexServer(words, '-c', 'features.plugins=false'), codexServer(words)];
      console.log(await measureCodex(plans, id, dir, sample, writeSample, holdsRefusal));
    } else if (process.argv[2] === 'codex-trust') {
      const { codexTrust } = await import('./codex-account.mjs');
      const [, , , folder, ...words] = process.argv;
      // Codex starts a plugin sync, and ending it this soon leaves a partial clone in CODEX_HOME.
      console.log(await codexTrust(codexServer(words, '-c', 'features.plugins=false'), folder));
    } else process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`moe-account-lease: ${error.message}`);
    process.exitCode = 1;
  }
}
