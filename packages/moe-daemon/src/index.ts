#!/usr/bin/env node

// =============================================================================
// Moe Daemon - Entry Point
// =============================================================================

import fs from 'fs';
import path from 'path';
import net from 'net';
import http from 'http';
import crypto from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { StateManager } from './state/StateManager.js';
import { FileWatcher } from './state/FileWatcher.js';
import { healMassDeletion } from './state/massDeletionHeal.js';
import { McpAdapter } from './server/McpAdapter.js';
import { MoeWebSocketServer } from './server/WebSocketServer.js';
import { ensureRunnerKey } from './server/runnerChannel.js';
import { productionReadinessInputs, startReadinessEvaluation } from './delivery/readinessHolder.js';
import { WSL_BIND_HOST, resolveBindHosts, listenOnHosts } from './server/bindHosts.js';
import { DEFAULT_BIND_HOST, probeHostFor, recordedProbeHost, isLocalAddress, healthProbeAddress, isForeignDaemonInfo, foreignProbeHosts, isValidPort, ownPidNamespace, isOtherPidNamespace } from './server/probeHost.js';
import { isAllowedHealthHost } from './server/healthHost.js';
import { healthProofFields, parseHealthRequest, takeSpawnProofKey } from './server/spawnProof.js';
import { backfillTaskMetrics } from './state/backfills/backfillTaskMetrics.js';
import { reconcileRunningAttempts } from './state/attemptStore.js';
import { runDoctor } from './commands/doctor.js';
import { absoluteProjectPath, canonicalProjectPath, comparableProjectPath, isSameProjectPath } from './util/projectPath.js';
import { runCheckArchitecture } from './commands/checkArchitecture.js';
import { logger } from './util/logger.js';
import { VERSION } from './util/version.js';
import { writeInitFiles } from './generated/initFiles.js';
import { writeSkillFiles } from './generated/skillFiles.js';
import { linkClaudeSkills } from './util/claudeSkills.js';
import { escapeJsonForFile } from './util/atomicWrite.js';
import { readDaemonJsonText } from './util/daemonJsonFile.js';
import { clearAllSpeedModeTimeouts, rearmSpeedModeApprovals } from './tools/submitPlan.js';
import { startAccountWatch } from './state/accountStore.js';
import os from 'os';
import type { DaemonInfo } from './types/schema.js';

// Configurable via environment variables with sensible defaults
const DEFAULT_PORT = parseInt(process.env.MOE_DEFAULT_PORT || '9876', 10);
const PORT_RANGE = parseInt(process.env.MOE_PORT_RANGE || '50', 10);
const SOCKET_TIMEOUT_MS = parseInt(process.env.MOE_SOCKET_TIMEOUT_MS || '200', 10);
const PORT_CHECK_INTERVAL_MS = parseInt(process.env.MOE_PORT_CHECK_INTERVAL_MS || '100', 10);
const PORT_READY_TIMEOUT_MS = parseInt(process.env.MOE_PORT_READY_TIMEOUT_MS || '5000', 10);
const LOCK_RETRY_DELAY_MS = parseInt(process.env.MOE_LOCK_RETRY_DELAY_MS || '2000', 10);
const LOCK_STALE_TIMEOUT_MS = parseInt(process.env.MOE_LOCK_STALE_TIMEOUT_MS || '15000', 10);
const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.MOE_SHUTDOWN_TIMEOUT_MS || '10000', 10);
const HTTP_CLOSE_TIMEOUT_MS = parseInt(process.env.MOE_HTTP_CLOSE_TIMEOUT_MS || '5000', 10);

// Supervisor constants
const SUPERVISOR_MAX_RESTARTS = 5;
const SUPERVISOR_RESTART_WINDOW_MS = 60_000;
const SUPERVISOR_MAX_BACKOFF_MS = 30_000;
const SUPERVISOR_CHILD_KILL_TIMEOUT_MS = 10_000;

function parseArgs(args: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env) {
  const command = args[0] || 'start';
  const projectIndex = args.indexOf('--project');
  const portIndex = args.indexOf('--port');
  const nameIndex = args.indexOf('--name');
  const hostIndex = args.indexOf('--host');

  const projectPath = absoluteProjectPath(projectIndex >= 0 ? args[projectIndex + 1] : env.MOE_PROJECT_PATH || process.cwd());
  const port = portIndex >= 0 ? Number(args[portIndex + 1]) : undefined;
  const name = nameIndex >= 0 ? args[nameIndex + 1] : undefined;
  const host = hostIndex >= 0 ? args[hostIndex + 1] : env.MOE_BIND_HOST || undefined;

  return { command, projectPath, port, name, host };
}

const LOOPBACK_PROBE_TIMEOUT_MS = 500;

/** validateDaemonInfoForProject's reason when daemon.json's bindHost resolves to an address that is not this machine. */
const BIND_HOST_NOT_LOCAL = 'bindHost not local';

/** validateDaemonInfoForProject's reason when a daemon.json from another pid namespace gets no confirming /health answer. */
const PID_NAMESPACE_UNREACHABLE = 'pid namespace daemon unreachable';

/** validateDaemonInfoForProject's reason when /health took no refusal and gave no answer, even on the retry (unverified). */
const HEALTH_UNANSWERED = 'health check unanswered';

/** The second, longer /health wait before a silent daemon is called unverified instead of stale. Read per call. */
function healthRetryTimeoutMs(): number {
  const ms = parseInt(process.env.MOE_HEALTH_RETRY_TIMEOUT_MS || '3000', 10);
  return Number.isInteger(ms) && ms > 0 ? ms : 3000;
}

/**
 * A seat's execution identity, which an agent wrapper exports for its own CLI and proxy. A daemon that a wrapper
 * started (its pre-flight autostart) inherits them; the daemon serves every seat, so it drops them at start.
 */
const SEAT_IDENTITY_ENV = [
  'MOE_WORKER_ID', 'MOE_TASK_ID', 'MOE_SESSION_ID', 'MOE_ATTEMPT_ID', 'MOE_ATTEMPT_GENERATION',
  'MOE_RUNNER_PROCESS_STARTED_AT', 'MOE_RUNNER_HOST', 'MOE_WORKER_TYPE',
] as const;

function scrubSeatIdentityEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of SEAT_IDENTITY_ENV) delete env[name];
}

function daemonInfoPath(projectPath: string): string {
  return path.join(projectPath, '.moe', 'daemon.json');
}

function lockFilePath(projectPath: string): string {
  return path.join(projectPath, '.moe', 'daemon.lock');
}

// path.resolve is lexical; native paths may also name our directory on disk.
// realpathSync.native resolves symlinks, junctions and 8.3 names (plain realpathSync leaves 8.3).
// Foreign paths stay as written: resolving /home/u/p on Windows reads C:\home\u\p,
// and //x on POSIX becomes /x. Any realpath error means the path is not ours.
function namesOwnProject(recorded: string, own: string): boolean {
  if (isSameProjectPath(recorded, own)) return true;
  if (isForeignDaemonInfo({ projectPath: recorded })) return false;
  try {
    return isSameProjectPath(fs.realpathSync.native(recorded), fs.realpathSync.native(own));
  } catch {
    return false;
  }
}

function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0;
}

function isDaemonInfoShape(value: unknown): value is DaemonInfo {
  const info = value as Partial<DaemonInfo> | null;
  return !!info
    && isValidPort(info.port)
    && isValidPid(info.pid)
    && typeof info.projectPath === 'string'
    && info.projectPath.trim().length > 0
    && typeof info.startedAt === 'string';
}

type DaemonValidationResult = {
  valid: boolean;
  reason?: string;
  info?: DaemonInfo;
  /** daemon.json belongs to the other side of the WSL boundary (isForeignDaemonInfo). */
  foreign?: boolean;
  /** The record's pidNamespace is not this reader's (isOtherPidNamespace); /health alone judged it. */
  namespaced?: boolean;
  /**
   * Neither confirmed nor stale: the pid may be alive and its port did not refuse the connection, but /health gave no
   * answer, even on the retry. Nothing may signal it, remove its daemon.json or start a second daemon beside it.
   */
  unverified?: boolean;
};

type LockInfo = {
  pid: number | null;
  projectPath: string | null;
  createdAtMs: number;
  empty?: boolean;
};

function readLockInfo(projectPath: string): LockInfo | null {
  const lockPath = lockFilePath(projectPath);
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf-8').trim();
    if (!raw) return { pid: null, projectPath: null, createdAtMs: stat.mtimeMs, empty: true };
    if (/^\d+$/.test(raw)) {
      return { pid: Number(raw), projectPath: null, createdAtMs: stat.mtimeMs };
    }
    const parsed = JSON.parse(raw) as { pid?: unknown; projectPath?: unknown; createdAt?: unknown };
    return {
      pid: isValidPid(parsed.pid) ? parsed.pid : null,
      projectPath: typeof parsed.projectPath === 'string' ? parsed.projectPath : null,
      createdAtMs: typeof parsed.createdAt === 'string'
        ? new Date(parsed.createdAt).getTime()
        : stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function staleLockReason(projectPath: string): string | null {
  const info = readLockInfo(projectPath);
  // O_EXCL creates the file one syscall before its JSON write: a young empty lock has a live owner mid-write.
  if (info?.empty) return Date.now() - info.createdAtMs > LOCK_STALE_TIMEOUT_MS ? 'malformed lock' : null;
  if (!info || !info.pid || !Number.isFinite(info.createdAtMs)) return 'malformed lock';
  // Its owner's pid is in another pid namespace: never judge it stale from here.
  if (info.projectPath && isForeignDaemonInfo({ projectPath: info.projectPath })) return null;
  // Native lexical and on-disk aliases must not make a live owner's lock look stale.
  if (info.projectPath && !namesOwnProject(info.projectPath, canonicalProjectPath(projectPath))) return 'projectPath mismatch';
  if (!isProcessAlive(info.pid)) return 'lock owner not alive';
  if (Date.now() - info.createdAtMs > LOCK_STALE_TIMEOUT_MS) return 'lock owner unverifiable after timeout';
  return null;
}

function removeStaleLock(projectPath: string, context: string): boolean {
  const reason = staleLockReason(projectPath);
  if (!reason) return false;
  try {
    fs.unlinkSync(lockFilePath(projectPath));
    logger.warn({ reason, context }, 'Removed stale daemon lock');
    return true;
  } catch (error) {
    logger.debug({ error, reason, context }, 'Failed to remove stale daemon lock');
    return false;
  }
}

/**
 * Take .moe/daemon.lock. False means another starter holds it (EEXIST that is
 * not stale) or our own write failed and was cleaned up. Any other create error
 * (ENOENT, EACCES, ENOTDIR...) is thrown, so a caller never reports it as a
 * lock race.
 */
function acquireLock(projectPath: string): boolean {
  const lockPath = lockFilePath(projectPath);
  const MAX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      // O_EXCL ensures atomic creation - fails if file exists
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      try {
        fs.writeSync(fd, escapeJsonForFile(JSON.stringify({
          pid: process.pid,
          projectPath: canonicalProjectPath(projectPath),
          createdAt: new Date().toISOString(),
        })));
      } catch (error) {
        try { fs.closeSync(fd); } catch { /* best-effort close before unlink on Windows */ }
        try { fs.unlinkSync(lockPath); } catch { /* best-effort cleanup of our failed write */ }
        logger.warn({ error }, 'Failed to write daemon lock; removed it');
        return false;
      }
      fs.closeSync(fd);
      return true;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // Try to clear a stale lock and retry; otherwise give up.
        if (!removeStaleLock(projectPath, 'acquireLock')) {
          return false;
        }
        continue;
      }
      throw err;
    }
  }
  return false;
}

function releaseLock(projectPath: string): void {
  const lockPath = lockFilePath(projectPath);
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore errors when releasing lock
  }
}

/**
 * releaseLock for the shutdown paths: a running daemon released its lock once daemon.json was written, so a lock
 * there by then is a newer starter's, and only a lock that still names this process is removed.
 */
function releaseOwnLock(projectPath: string): void {
  if (readLockInfo(projectPath)?.pid === process.pid) releaseLock(projectPath);
}

function waitForPortListening(port: number, timeoutMs: number = PORT_READY_TIMEOUT_MS, host: string = DEFAULT_BIND_HOST): Promise<boolean> {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const check = () => {
      const socket = new net.Socket();
      socket.setTimeout(SOCKET_TIMEOUT_MS);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - startTime >= timeoutMs) {
          resolve(false);
        } else {
          setTimeout(check, PORT_CHECK_INTERVAL_MS);
        }
      });
      socket.once('timeout', () => {
        socket.destroy();
        if (Date.now() - startTime >= timeoutMs) {
          resolve(false);
        } else {
          setTimeout(check, PORT_CHECK_INTERVAL_MS);
        }
      });
      socket.connect(port, host);
    };
    check();
  });
}

async function probeDaemonHealth(
  info: DaemonInfo,
  expectedProjectPath: string,
  timeoutMs: number = SOCKET_TIMEOUT_MS,
  host?: string,
): Promise<boolean> {
  // Exported, so it resolves the caller's own path itself (see validateDaemonInfoForProject).
  const own = canonicalProjectPath(expectedProjectPath);
  if (!isDaemonInfoShape(info) || !namesOwnProject(info.projectPath, own)) {
    return false;
  }

  const address = await healthProbeAddress(host ?? recordedProbeHost(info), timeoutMs);
  // An explicit host is the caller's; daemon.json's own bindHost is dialed only when it names this machine.
  if (address === null || (host === undefined && !isLocalAddress(address))) return false;

  return await probeHealthAnswer(info, own, timeoutMs, address) === 'confirmed';
}

/** What one GET /health showed about the daemon a daemon.json names. */
type HealthAnswer = 'confirmed' | 'refuted' | 'unanswered';

/**
 * One GET /health at `address`. 'confirmed': the answer names this project and info.pid, whatever its status (a live
 * daemon answers 503 while it shuts down). 'refuted': the connection was refused, or the answer is anything else
 * (another project or pid, not JSON, oversize). 'unanswered': the connection was not refused but no whole answer came
 * (the connect or the read timed out, or the peer reset or closed it), so it proves neither.
 */
function probeHealthAnswer(info: DaemonInfo, own: string, timeoutMs: number, address: string): Promise<HealthAnswer> {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: address,
      port: info.port,
      path: '/health',
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 64 * 1024) {
          resolve('refuted');
          req.destroy();
        }
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { projectPath?: string; pid?: unknown };
          resolve(
            typeof parsed.projectPath === 'string'
            && namesOwnProject(parsed.projectPath, own)
            && isValidPid(parsed.pid)
            && parsed.pid === info.pid
              ? 'confirmed'
              : 'refuted'
          );
        } catch {
          resolve('refuted');
        }
      });
      // An answer cut off before 'end' (a no-op once 'end' has settled it).
      res.on('close', () => resolve('unanswered'));
    });

    req.on('timeout', () => {
      req.destroy();
      resolve('unanswered');
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED' ? 'refuted' : 'unanswered'));
    req.end();
  });
}

/** probeHealthAnswer, asked once more with the longer healthRetryTimeoutMs() when the first got no answer. */
async function healthAnswerWithRetry(info: DaemonInfo, own: string, address: string): Promise<HealthAnswer> {
  const first = await probeHealthAnswer(info, own, SOCKET_TIMEOUT_MS, address);
  return first === 'unanswered' ? probeHealthAnswer(info, own, healthRetryTimeoutMs(), address) : first;
}

async function validateDaemonInfoForProject(
  projectPath: string,
  info: DaemonInfo | null
): Promise<DaemonValidationResult> {
  if (!info) return { valid: false, reason: 'missing' };
  if (!isDaemonInfoShape(info)) return { valid: false, reason: 'malformed' };
  const foreign = isForeignDaemonInfo(info);
  // Resolve our --project; namesOwnProject also recognizes native on-disk aliases without resolving foreign paths.
  const own = canonicalProjectPath(projectPath);
  if (!namesOwnProject(info.projectPath, own)) {
    return { valid: false, reason: 'projectPath mismatch', ...(foreign ? { foreign } : {}) };
  }
  if (foreign) {
    // daemon.json's bindHost when it names this machine, then the WSL gateway (server/probeHost.ts, shared with doctor).
    for (const host of await foreignProbeHosts(info, SOCKET_TIMEOUT_MS)) {
      if (await probeDaemonHealth(info, own, SOCKET_TIMEOUT_MS, host)) {
        return { valid: true, info, foreign: true };
      }
    }
    return { valid: false, reason: 'foreign daemon unreachable', foreign: true };
  }
  if (isOtherPidNamespace(info.pidNamespace)) {
    // A container's (or another distro's) pid means nothing here: never signal it; /health at the local address decides.
    const address = await healthProbeAddress(recordedProbeHost(info), SOCKET_TIMEOUT_MS);
    if (address === null || !isLocalAddress(address)) return { valid: false, reason: BIND_HOST_NOT_LOCAL, namespaced: true };
    const answer = await healthAnswerWithRetry(info, own, address);
    if (answer === 'confirmed') return { valid: true, info, namespaced: true };
    return answer === 'unanswered'
      ? { valid: false, reason: HEALTH_UNANSWERED, namespaced: true, unverified: true }
      : { valid: false, reason: PID_NAMESPACE_UNREACHABLE, namespaced: true };
  }
  if (!isProcessAlive(info.pid)) return { valid: false, reason: 'pid not alive' };
  // Resolved once, so the literal judged here is the one dialed.
  const address = await healthProbeAddress(recordedProbeHost(info), SOCKET_TIMEOUT_MS);
  if (address !== null && !isLocalAddress(address)) return { valid: false, reason: BIND_HOST_NOT_LOCAL };
  if (address === null) return { valid: false, reason: 'health check failed' };
  // A refusal or another daemon's answer proves the record stale; silence from a live pid proves nothing.
  const answer = await healthAnswerWithRetry(info, own, address);
  if (answer === 'unanswered') return { valid: false, reason: HEALTH_UNANSWERED, unverified: true };
  return answer === 'confirmed' ? { valid: true, info } : { valid: false, reason: 'health check failed' };
}

async function closeHttpServer(server: http.Server, timeoutMs: number = HTTP_CLOSE_TIMEOUT_MS): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`HTTP server close timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    if (timeout.unref) {
      timeout.unref();
    }

    try {
      server.close((error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);

        const closeError = error as NodeJS.ErrnoException | undefined;
        if (closeError?.code === 'ERR_SERVER_NOT_RUNNING') {
          resolve();
          return;
        }

        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    }
  });
}

/**
 * Returns true unless we can confirm the process is gone. `process.kill(pid, 0)`
 * throws ESRCH when the PID is not running and EPERM when it exists but the
 * current user can't signal it — only ESRCH proves death. Anything else is
 * treated as "still alive" to stay conservative; we'd rather refuse to clean
 * a stale daemon.json than tear down a live daemon owned by another user.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    // EPERM (or anything else) → process exists, we just lack permission.
    return true;
  }
}

async function findAvailablePort(preferred: number, host: string | readonly string[] = DEFAULT_BIND_HOST): Promise<number> {
  const hosts = typeof host === 'string' ? [host] : host;
  for (let i = 0; i < PORT_RANGE; i += 1) {
    const port = preferred + i;
    let available = true;
    for (const address of hosts) {
      if (!await isPortAvailable(port, address)) { available = false; break; }
    }
    if (available && hosts.length > 0) return port;
  }
  throw new Error('No available port found');
}

function isPortAvailable(port: number, host: string = DEFAULT_BIND_HOST): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => resolve(false));
    server.listen({ port, host }, () => {
      server.close(() => resolve(true));
    });
  }).then((bindable) => (bindable ? isLoopbackPortFree(port) : false));
}

// A bind probe alone is not enough on Windows: without SO_EXCLUSIVEADDRUSE a
// 0.0.0.0 listener and a 127.0.0.1 listener from two processes share one port
// with no EADDRINUSE, so two projects can both "own" the same port and a
// client dialing localhost reaches whichever project bound the specific
// address. Dial loopback as a client: anything that answers (either bind form)
// means the port is taken; a refusal (or silence) means it is free.
function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.unref();
    socket.setTimeout(LOOPBACK_PROBE_TIMEOUT_MS);
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(true);
    });
  });
}

function readDaemonInfo(projectPath: string): DaemonInfo | null {
  const filePath = daemonInfoPath(projectPath);
  if (!fs.existsSync(filePath)) return null;
  try {
    // Bounded read: an oversize daemon.json is treated like an unparseable one.
    return JSON.parse(readDaemonJsonText(filePath)) as DaemonInfo;
  } catch {
    return null;
  }
}

function writeDaemonInfo(projectPath: string, info: DaemonInfo): void {
  const filePath = daemonInfoPath(projectPath);
  const tempPath = `${filePath}.tmp.${process.pid}`;
  // Atomic write: write to temp file, then rename
  fs.writeFileSync(tempPath, escapeJsonForFile(JSON.stringify(info, null, 2)));
  fs.renameSync(tempPath, filePath);
}

function removeDaemonInfo(projectPath: string): void {
  const filePath = daemonInfoPath(projectPath);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (error) {
    logger.debug({ error }, 'Failed to remove daemon.json');
  }
}

/** removeDaemonInfo for a daemon's own shutdown: a daemon.json naming another pid is a newer daemon's, and stays. */
function removeOwnDaemonInfo(projectPath: string): void {
  if (readDaemonInfo(projectPath)?.pid === process.pid) removeDaemonInfo(projectPath);
}

function cleanupStaleDaemonFiles(projectPath: string, reason: string): void {
  logger.warn({ reason }, 'Cleaning up stale daemon lifecycle files');
  removeDaemonInfo(projectPath);
  removeStaleLock(projectPath, reason);
}

function stopSentinelPath(projectPath: string): string {
  return path.join(projectPath, '.moe', 'daemon.stop');
}

function writeStopSentinel(projectPath: string): void {
  try {
    fs.writeFileSync(stopSentinelPath(projectPath), String(Date.now()));
  } catch { /* best effort */ }
}

function consumeStopSentinel(projectPath: string): boolean {
  const sentinelPath = stopSentinelPath(projectPath);
  if (fs.existsSync(sentinelPath)) {
    try { fs.unlinkSync(sentinelPath); } catch { /* ignore */ }
    return true;
  }
  return false;
}

function writeGlobalConfig(): void {
  try {
    // Source and compiled entrypoints sit three levels below the checkout root.
    const installPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const canary = path.join(installPath, 'packages', 'moe-daemon', 'dist', 'index.js');
    if (!fs.existsSync(canary)) {
      // Not running from source tree (e.g. npm global install) — skip
      return;
    }
    const moeHome = path.join(os.homedir(), '.moe');
    if (!fs.existsSync(moeHome)) {
      fs.mkdirSync(moeHome, { recursive: true });
    }
    const configPath = path.join(moeHome, 'config.json');
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(configPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      } catch {
        // overwrite corrupt config
      }
    }
    const config = {
      ...existing,
      installPath,
      version: VERSION,
      updatedAt: new Date().toISOString()
    };
    const tempPath = `${configPath}.tmp.${process.pid}`;
    fs.writeFileSync(tempPath, escapeJsonForFile(JSON.stringify(config, null, 2)));
    fs.renameSync(tempPath, configPath);
    logger.debug({ installPath }, 'Wrote global config to ~/.moe/config.json');
  } catch (error) {
    logger.debug({ error }, 'Failed to write global config (non-fatal)');
  }
}

/**
 * Runs before every other start check in `start`/`init` (supervisor) and `_run`:
 * true when the project has no .moe/ directory, reported with exit code 1. No
 * lock, spawn or crash-restart can follow, because a missing .moe/ is final.
 * `init` creates .moe/ before it starts, so it never trips this.
 */
function missingMoeDirBlocksStart(projectPath: string): boolean {
  const moeDir = path.join(projectPath, '.moe');
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(moeDir).isDirectory();
  } catch {
    // Missing, or not reachable: both refuse the start below.
  }
  if (isDirectory) return false;
  logger.error({ projectPath, moeDir }, `.moe/ missing at ${projectPath}; run moe-daemon init --project ${projectPath}`);
  process.exitCode = 1;
  return true;
}

/**
 * Shared first gate of `start`/`init` (supervisor) and `_run`: true when an
 * existing daemon.json must stop this start. A live daemon, native or on the
 * other side of the WSL boundary, blocks it; so does a foreign daemon.json that
 * does not answer /health, which is reported (exit 1) and never removed, and an
 * unverified one (its /health took the connection but never answered), also
 * exit 1 and kept. A native stale daemon.json is cleaned up and the start
 * proceeds, and so is one from another pid namespace that /health no longer
 * confirms (a restarted container reads its predecessor's record from a new
 * namespace).
 */
async function existingDaemonBlocksStart(projectPath: string): Promise<boolean> {
  const existing = readDaemonInfo(projectPath);
  const validation = await validateDaemonInfoForProject(projectPath, existing);
  if (validation.valid && validation.info) {
    logger.info({ port: validation.info.port, pid: validation.info.pid, foreign: validation.foreign }, 'Moe daemon already running');
    return true;
  }
  if (validation.unverified && existing) {
    reportUnverifiedDaemon(existing, 'not removing daemon.json and not starting a second daemon over the same .moe/');
    return true;
  }
  if (validation.foreign) {
    logger.error({ reason: validation.reason, port: existing?.port, projectPath: existing?.projectPath },
      'daemon.json belongs to a daemon on the other side of the WSL boundary that could not be confirmed here; '
      + 'not removing it and not starting a second daemon over the same .moe/');
    process.exitCode = 1;
    return true;
  }
  if (existing) {
    const existingPid = isDaemonInfoShape(existing) ? existing.pid : null;
    if (validation.namespaced) {
      // Its pid is another namespace's: report what /health showed, never probe the pid here.
      logger.info({ pid: existingPid, reason: validation.reason }, '[lock] cleaned stale daemon.json from another pid namespace');
    } else if (existingPid && !isProcessAlive(existingPid)) {
      logger.info({ pid: existingPid }, '[lock] cleaned stale daemon.json (pid not running)');
    }
    cleanupStaleDaemonFiles(projectPath, validation.reason || 'invalid daemon info');
  }
  return false;
}

/** The one report for an unverified daemon.json (validation.unverified), naming its pid: `outcome` says what was not done. Exit 1. */
function reportUnverifiedDaemon(info: DaemonInfo, outcome: string): void {
  logger.error({ pid: info.pid, port: info.port, reason: HEALTH_UNANSWERED },
    `daemon.json names pid ${info.pid}, but /health on port ${info.port} did not answer, even on a `
    + `${healthRetryTimeoutMs()}ms retry, so that daemon could not be verified: ${outcome}. `
    + 'Check what that process is and stop it yourself if it is a Moe daemon');
  process.exitCode = 1;
}

/**
 * The record this daemon writes to .moe/daemon.json. bindHost only when it is not the loopback default; pidNamespace
 * only where this process has one (Linux), so a reader in another pid namespace (the host, for a daemon in a
 * container) knows its pid cannot be judged there.
 */
function buildDaemonInfo(port: number, projectPath: string, host: string): DaemonInfo {
  const pidNamespace = ownPidNamespace();
  return {
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectPath,
    ...(host !== DEFAULT_BIND_HOST ? { bindHost: host } : {}),
    ...(pidNamespace !== undefined ? { pidNamespace } : {}),
  };
}

async function startDaemon(projectPath: string, preferredPort?: number, bindHost?: string): Promise<void> {
  // Also run by `_run` alone (not only under a supervisor, which already did).
  scrubSeatIdentityEnv();
  const { key: spawnProofKey, problem } = takeSpawnProofKey(process.env);
  if (problem) logger.warn({ problem }, 'Ignoring invalid spawn proof key');
  const host = bindHost || DEFAULT_BIND_HOST;
  let hosts = [host];
  if (host === WSL_BIND_HOST) {
    try { hosts = resolveBindHosts(host, os.networkInterfaces()); }
    catch (err) {
      logger.warn({ err }, 'Could not read WSL adapters; binding loopback only');
      hosts = [DEFAULT_BIND_HOST];
    }
  }
  if (missingMoeDirBlocksStart(projectPath)) return;
  if (await existingDaemonBlocksStart(projectPath)) return;

  // Acquire lock to prevent race conditions
  let locked: boolean;
  try {
    locked = acquireLock(projectPath);
  } catch (error) {
    logger.error({ error, lockPath: lockFilePath(projectPath) }, 'Could not create the daemon lock');
    process.exitCode = 1;
    return;
  }
  if (!locked) {
    logger.info('Another process is starting the daemon, waiting...');
    // Wait a bit and check if daemon is now running
    await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_DELAY_MS));
    const info = readDaemonInfo(projectPath);
    const validation = await validateDaemonInfoForProject(projectPath, info);
    if (validation.valid && validation.info) {
      logger.info({ port: validation.info.port, pid: validation.info.pid }, 'Daemon started by another process');
      return;
    }
    if (validation.unverified && info) {
      reportUnverifiedDaemon(info, 'not removing daemon.json and not starting a second daemon over the same .moe/');
      return;
    }
    if (info && !validation.foreign) cleanupStaleDaemonFiles(projectPath, validation.reason || 'invalid daemon info after lock wait');
    logger.error('Failed to acquire lock and daemon not running');
    process.exitCode = 1;
    return;
  }

  let port: number;
  let state: StateManager;
  try {
    port = await findAvailablePort(preferredPort || DEFAULT_PORT, hosts);
    state = new StateManager({ projectPath });
    await state.load();
    // state.load() above populates state.attempts, so both passes below see the
    // previous daemon's executions. Order matters: reconcile FIRST, so the
    // purge can see which seats still own a non-closed attempt and spare them
    // instead of yanking a task away from a CLI that is still running.
    await state.mutex.runExclusive(() => reconcileRunningAttempts(state));
    await state.purgeAllWorkers(); // Layer 1 - clean stale workers from previous run
    // Backfill missing TaskMetrics from the activity log. Idempotent — only
    // fills fields that are currently undefined; never overwrites.
    try {
      const backfillResult = await backfillTaskMetrics(state);
      if (backfillResult.backfilled > 0) {
        logger.info({ backfilled: backfillResult.backfilled }, 'backfilled task metrics');
      }
    } catch (err) {
      logger.warn({ error: err }, 'task metrics backfill failed (non-fatal)');
    }
    // Refresh scaffold docs on EVERY start, not just init: role docs, subagent
    // defs, and skills upgrade in place via the sha-marker convention (stale
    // moe-generated files are replaced; unmarked user customizations are kept).
    // Without this, a project only picks up new role docs when re-inited.
    const moePath = path.join(projectPath, '.moe');
    try { writeInitFiles(moePath); } catch (err) { logger.warn({ err }, 'writeInitFiles refresh failed (non-fatal)'); }
    try { writeSkillFiles(moePath); } catch (err) { logger.warn({ err }, 'writeSkillFiles refresh failed (non-fatal)'); }
    // Projects initialized before .claude/skills existed never got the mirror.
    linkClaudeSkills(projectPath);
  } catch (initError) {
    logger.error({ error: initError }, 'Failed to initialize daemon');
    releaseLock(projectPath);
    throw initError;
  }

  const startTime = Date.now();

  // Create HTTP server for health endpoint
  const handler: http.RequestListener = (req, res) => {
    const route = req.method === 'GET' ? parseHealthRequest(req.url) : { health: false } as const;
    if (route.health) {
      // DNS-rebinding guard, before any check or stats work: see server/healthHost.ts.
      if (!isAllowedHealthHost(req.headers.host, req.socket.localAddress)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      // Perform health checks
      const checks: { name: string; healthy: boolean; message?: string }[] = [];

      // Check 1: WebSocket server is operational
      const wsHealthy = !wsServer.closed;
      checks.push({
        name: 'websocket_server',
        healthy: wsHealthy,
        message: wsHealthy ? undefined : 'WebSocket server is closed'
      });

      // Check 2: State manager has loaded project
      const stateHealthy = state.isLoaded();
      checks.push({
        name: 'state_manager',
        healthy: stateHealthy,
        message: stateHealthy ? undefined : 'State manager not loaded'
      });

      // Determine overall health
      const isHealthy = checks.every(c => c.healthy);
      const stats = state.getStats();

      const response = {
        status: isHealthy ? 'healthy' : 'unhealthy',
        version: VERSION,
        pid: process.pid,
        uptime: Math.floor((Date.now() - startTime) / 1000),
        projectPath,
        stats,
        checks,
        // The configured token, never server.address(): the local runner admits a daemon only on this field.
        bindHost: host,
        ...healthProofFields(route, spawnProofKey)
      };

      const statusCode = isHealthy ? 200 : 503;
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response, null, 2));
    } else {
      // Return 426 Upgrade Required for non-health requests
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required');
    }
  };
  const httpServer = http.createServer(handler);

  const mcpAdapter = new McpAdapter(state);
  try {
    await ensureRunnerKey(projectPath);
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) },
      'Runner channel key unavailable; /runner refuses every connection');
  }
  // verified-local readiness: evaluated now and every READINESS_INTERVAL_MS from
  // daemon-owned facts, never awaited here. A failed evaluation leaves it refused.
  const readiness = startReadinessEvaluation({
    inputs: () => productionReadinessInputs(projectPath, state.project?.settings),
    onChange: (held) => logger.info({ ready: held.ready, missingCapabilities: held.missingCapabilities },
      'verified-local readiness evaluated'),
  });
  readiness.first.catch((error: unknown) => logger.warn({ error: error instanceof Error ? error.message : String(error) },
    'verified-local readiness evaluation failed'));
  const wsServer = new MoeWebSocketServer(httpServer, state, mcpAdapter);

  // Wait for server to actually start listening
  let servers: http.Server[];
  try {
    servers = await listenOnHosts(httpServer, hosts, port, handler);
  } catch (error) {
    readiness.stop();
    releaseLock(projectPath);
    await wsServer.close();
    throw error;
  }
  logger.info({ hosts, port }, 'Daemon listening');

  // Verify port is actually accepting connections
  const portReady = await waitForPortListening(port, PORT_READY_TIMEOUT_MS, probeHostFor(host));
  if (!portReady) {
    logger.error({ port }, 'Server started but port not accepting connections');
    releaseLock(projectPath);
    process.exit(1);
  }

  state.setEmitter((event) => {
    wsServer.broadcast(event);
  });

  const watcher = new FileWatcher(state.moePath, async () => {
    try {
      // A wiped store (git clean / sparse-checkout / rm -rf) must not replace the in-memory board.
      if ((await healMassDeletion(state)) > 0) return;
      await state.load();
      wsServer.broadcastStateSnapshot();
    } catch (error) {
      logger.error({ error }, 'Failed to reload state from file watcher');
    }
  });
  state.setFileWatcher(watcher);
  watcher.start();

  // The machine's Claude account list and usage live outside .moe/ (written by
  // the `accounts` CLI and by every project's daemon), so FileWatcher never
  // sees them: poll them and push ACCOUNTS_UPDATED to the IDEs on a change.
  const stopAccountWatch = startAccountWatch(state);

  // SPEED-mode auto-approval timers live only in process memory, so a restart
  // would otherwise strand every AWAITING_APPROVAL task whose timer was lost.
  // Re-arm them once from persisted state now that the emitter + WS are wired.
  rearmSpeedModeApprovals(state);

  // Write daemon.json only after port is confirmed listening
  writeDaemonInfo(projectPath, buildDaemonInfo(port, projectPath, host));

  // Write global install config so other projects can find this installation
  writeGlobalConfig();

  // Release lock now that daemon.json is written
  releaseLock(projectPath);

  // Guard against multiple shutdown calls
  let isShuttingDown = false;
  let shutdownExitCode = 0;

  const shutdown = async () => {
    if (isShuttingDown) {
      logger.debug('Shutdown already in progress...');
      return;
    }
    isShuttingDown = true;

    logger.info('Shutting down daemon...');

    // Set a hard timeout in case cleanup hangs. By then a newer daemon may own the lock and daemon.json:
    // remove only what still names this process.
    const forceExitTimeout = setTimeout(() => {
      logger.error('Shutdown timed out, forcing exit');
      try {
        releaseOwnLock(projectPath);
      } catch (error) {
        logger.error({ error }, 'Error releasing lock during forced shutdown exit');
      }
      try {
        removeOwnDaemonInfo(projectPath);
      } catch (error) {
        logger.error({ error }, 'Error removing daemon info during forced shutdown exit');
      }
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    readiness.stop();

    try {
      await watcher.stop();
    } catch (error) {
      logger.error({ error }, 'Error stopping file watcher');
    }

    try {
      await wsServer.close();
    } catch (error) {
      logger.error({ error }, 'Error closing WebSocket server');
    }

    // Cancel any pending SPEED mode auto-approval timeouts
    clearAllSpeedModeTimeouts();
    stopAccountWatch();

    // Flush any pending activity log writes. Before the HTTP close, which may take HTTP_CLOSE_TIMEOUT_MS,
    // so the forced exit at SHUTDOWN_TIMEOUT_MS cannot cut it off.
    try {
      await state.flushActivityLog();
    } catch (error) {
      logger.error({ error }, 'Error flushing activity log');
    }

    // Clear emitter to prevent any more broadcasts
    state.clearEmitter();

    await Promise.all(servers.map(async (server) => {
      try {
        await closeHttpServer(server);
      } catch (error) {
        logger.error({ error }, 'Error closing HTTP server');
      }
    }));

    try {
      removeOwnDaemonInfo(projectPath);
    } catch (error) {
      logger.error({ error }, 'Error removing daemon info');
    }

    clearTimeout(forceExitTimeout);
    process.exit(shutdownExitCode);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // Handle uncaught errors gracefully
  process.on('uncaughtException', (error) => {
    logger.fatal({ error }, 'Uncaught exception');
    // Propagate non-zero exit through shutdown() so supervisor sees the failure.
    shutdownExitCode = 1;
    // Safety timeout in case shutdown() hangs
    const safetyTimeout = setTimeout(() => {
      try { releaseOwnLock(projectPath); } catch { /* best effort */ }
      process.exit(1);
    }, 5000);
    safetyTimeout.unref();
    shutdown().catch(() => process.exit(1));
  });

  process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'Unhandled rejection');
    // Don't shutdown on unhandled rejections, just log
  });

  logger.info({ projectPath, port, host }, 'Moe daemon running');
  logger.info({ endpoint: `ws://localhost:${port}/ws` }, 'WebSocket');
  logger.info({ endpoint: `ws://localhost:${port}/mcp` }, 'MCP bridge');
}

/**
 * Calls onEnd once, when the supervisor's child is gone: at 'exit', or at an 'error' that left no process (a spawn
 * failure such as EAGAIN or ENOENT emits 'error' and never 'exit'). An 'error' while the child has a pid (a failed
 * kill) leaves it running, so only its later 'exit' ends it.
 */
function superviseChildEnd(child: ChildProcess, onEnd: (code: number | null, signal: NodeJS.Signals | null) => void): void {
  let ended = false;
  const end = (code: number | null, signal: NodeJS.Signals | null) => {
    if (ended) return;
    ended = true;
    onEnd(code, signal);
  };
  child.on('exit', end);
  child.on('error', (error) => {
    logger.error({ error, childPid: child.pid }, 'Supervisor child process error');
    if (child.pid === undefined) end(null, null);
  });
}

async function superviseDaemon(projectPath: string, preferredPort?: number, bindHost?: string): Promise<void> {
  // Before the spawn below, so the _run child never inherits a seat's identity either.
  scrubSeatIdentityEnv();
  if (missingMoeDirBlocksStart(projectPath)) return;
  if (await existingDaemonBlocksStart(projectPath)) return;

  // Clean up stale stop sentinel from previous runs
  consumeStopSentinel(projectPath);

  const scriptPath = process.argv[1];
  const childArgs = ['_run', '--project', projectPath];
  if (preferredPort !== undefined) {
    childArgs.push('--port', String(preferredPort));
  }
  if (bindHost !== undefined) {
    childArgs.push('--host', bindHost);
  }

  let restartTimestamps: number[] = [];
  let child: ChildProcess | null = null;
  let shuttingDown = false;

  function spawnChild(): void {
    // Preserve the IDE spawn key for every _run, including crash restarts; only _run consumes it.
    let spawned: ChildProcess;
    try {
      spawned = spawn(process.execPath, [scriptPath, ...childArgs], {
        stdio: 'inherit',
        env: process.env,
      });
    } catch (error) {
      // Some spawn failures (ENOMEM, for one) throw here instead of emitting 'error': restart like a crash.
      logger.error({ error }, 'Supervisor could not spawn the daemon process');
      onChildEnd(null, null);
      return;
    }
    child = spawned;

    const childPid = spawned.pid;
    logger.info({ childPid }, 'Supervisor spawned daemon process');

    superviseChildEnd(spawned, onChildEnd);
  }

  function onChildEnd(code: number | null, signal: NodeJS.Signals | null): void {
    child = null;

    if (shuttingDown) {
      process.exit(0);
      return;
    }

    // Check if stop was requested via sentinel file
    if (consumeStopSentinel(projectPath)) {
      logger.info('Daemon stopped by stop command');
      process.exit(0);
      return;
    }

    if (code === 0) {
      logger.info('Daemon exited cleanly');
      process.exit(0);
      return;
    }

    logger.warn({ code, signal }, 'Daemon crashed');

    // Track restart timestamps within the window
    const now = Date.now();
    restartTimestamps.push(now);
    restartTimestamps = restartTimestamps.filter(t => now - t < SUPERVISOR_RESTART_WINDOW_MS);

    if (restartTimestamps.length >= SUPERVISOR_MAX_RESTARTS) {
      logger.error(
        { restarts: restartTimestamps.length, windowMs: SUPERVISOR_RESTART_WINDOW_MS },
        'Too many restarts, supervisor giving up'
      );
      process.exit(1);
      return;
    }

    // Exponential backoff: 1s, 2s, 4s, 8s, 16s, capped at 30s
    const backoffMs = Math.min(
      SUPERVISOR_MAX_BACKOFF_MS,
      1000 * Math.pow(2, restartTimestamps.length - 1)
    );
    logger.info(
      { backoffMs, attempt: restartTimestamps.length, maxRestarts: SUPERVISOR_MAX_RESTARTS },
      'Restarting daemon after backoff'
    );
    // A `stop` issued during the backoff window has no live child to signal,
    // so it only drops a stop sentinel. Re-check before respawning so we
    // honour the stop instead of resurrecting the daemon.
    setTimeout(() => {
      if (shuttingDown || consumeStopSentinel(projectPath)) {
        logger.info('Stop requested during backoff; supervisor exiting');
        process.exit(0);
        return;
      }
      spawnChild();
    }, backoffMs);
  }

  // Forward signals to child for graceful shutdown
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (child && child.pid) {
      try {
        child.kill(signal);
      } catch { /* child may have already exited */ }
      // Force kill if child doesn't exit in time
      const forceTimeout = setTimeout(() => {
        if (child && child.pid) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        process.exit(1);
      }, SUPERVISOR_CHILD_KILL_TIMEOUT_MS);
      forceTimeout.unref();
    } else {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGINT', () => forwardSignal('SIGINT'));

  logger.info({ projectPath }, 'Supervisor starting');
  spawnChild();
}

async function stopDaemon(projectPath: string): Promise<void> {
  const info = readDaemonInfo(projectPath);
  if (!info) {
    // Write the stop sentinel even with no daemon.json: a supervisor may be
    // mid-backoff (child already exited) and will only abort the respawn if it
    // sees this marker.
    writeStopSentinel(projectPath);
    logger.info('No daemon info found');
    return;
  }

  const validation = await validateDaemonInfoForProject(projectPath, info);
  if (validation.foreign) {
    logger.warn({ port: info.port, pid: info.pid, projectPath: info.projectPath },
      'daemon.json belongs to a daemon on the other side of the WSL boundary; stop it from there '
      + '(no signal sent, nothing removed)');
    return;
  }
  if (validation.namespaced && validation.valid) {
    logger.error({ port: info.port, pid: info.pid },
      'daemon.json belongs to a live daemon in another pid namespace (for example a container): stop it there, '
      + 'for example with docker stop (no signal sent, nothing removed)');
    process.exitCode = 1;
    return;
  }
  if (validation.unverified) {
    // Neither this project's daemon nor stale: never signal it, and keep daemon.json (no sentinel either).
    reportUnverifiedDaemon(info, 'no signal sent and daemon.json kept');
    return;
  }
  if (!validation.valid || !validation.info) {
    if (validation.reason === BIND_HOST_NOT_LOCAL) {
      // Its pid is alive (checked before the bindHost) or another pid namespace's, and nothing here can verify it.
      logger.error({ pid: info.pid, bindHost: info.bindHost },
        'daemon.json names a bindHost that is not an address of this machine, so its pid cannot be verified here: '
        + 'no signal sent and nothing removed. Check what that process is and stop it yourself if it is a Moe daemon');
      process.exitCode = 1;
      return;
    }
    const pid = isDaemonInfoShape(info) ? info.pid : null;
    if (validation.namespaced) {
      logger.info({ pid }, '[stop] daemon.json from another pid namespace got no /health answer; removing stale file');
    } else if (pid && !isProcessAlive(pid)) {
      logger.info({ pid }, '[stop] daemon.json found but pid not running; removing stale file');
    }
    // Same backoff race: the supervisor may still be alive and waiting to
    // respawn, so leave a stop marker before cleaning up the stale files.
    writeStopSentinel(projectPath);
    cleanupStaleDaemonFiles(projectPath, validation.reason || 'invalid daemon info');
    logger.info('Daemon not running or daemon.json is stale');
    return;
  }

  // Write stop sentinel so the supervisor doesn't restart the child
  writeStopSentinel(projectPath);
  process.kill(validation.info.pid, 'SIGTERM');
  logger.info({ pid: validation.info.pid }, 'Sent SIGTERM to daemon');
}

async function statusDaemon(projectPath: string): Promise<void> {
  const info = readDaemonInfo(projectPath);
  if (!info) {
    logger.info('Daemon not running');
    return;
  }

  const validation = await validateDaemonInfoForProject(projectPath, info);
  const shaped = isDaemonInfoShape(info);
  // A query only deletes what is proven gone here: a local daemon.json whose pid is dead, or one from another pid
  // namespace (a removed container) whose /health no longer answers. That namespace's pid is never probed.
  if (validation.namespaced && validation.reason === PID_NAMESPACE_UNREACHABLE) {
    logger.info({ pid: info.pid }, 'Daemon not running (stale daemon.json removed: no /health answer from its pid namespace)');
    cleanupStaleDaemonFiles(projectPath, validation.reason);
    return;
  }
  if (shaped && !validation.foreign && !validation.namespaced && !isProcessAlive(info.pid)) {
    logger.info({ pid: info.pid }, 'Daemon not running (stale daemon.json removed: pid dead)');
    cleanupStaleDaemonFiles(projectPath, validation.reason || 'pid not alive');
    return;
  }
  logger.info({
    status: validation.valid ? 'running' : validation.unverified ? 'unverified' : validation.foreign ? 'unknown' : 'stopped',
    owner: validation.foreign ? 'other side of the WSL boundary' : validation.namespaced ? 'another pid namespace' : 'local',
    reason: validation.reason,
    port: shaped ? info.port : undefined,
    pid: shaped ? info.pid : undefined,
    projectPath: shaped ? info.projectPath : undefined
  }, 'Daemon status');
}

type InitResult = {
  alreadyInitialized: boolean;
  projectPath: string;
  projectId?: string;
  name?: string;
};

function initProject(projectPath: string, projectName?: string): InitResult {
  const moePath = path.join(projectPath, '.moe');

  if (fs.existsSync(moePath)) {
    let projectId: string | undefined;
    let name: string | undefined;
    const projectFile = path.join(moePath, 'project.json');
    if (fs.existsSync(projectFile)) {
      try {
        const project = JSON.parse(fs.readFileSync(projectFile, 'utf-8'));
        projectId = project?.id;
        name = project?.name;
      } catch {
        // Ignore invalid project.json
      }
    }
    // Backfill role docs and skills onto existing .moe/ — safe (skip-if-exists).
    // Log at warn so a partial-init repair is visible without crashing the daemon.
    try { writeInitFiles(moePath); } catch (err) { logger.warn({ err }, 'writeInitFiles backfill failed'); }
    try { writeSkillFiles(moePath); } catch (err) { logger.warn({ err }, 'writeSkillFiles backfill failed'); }
    logger.info({ projectPath, projectId, name }, 'Project already initialized (.moe folder exists)');
    return { alreadyInitialized: true, projectPath, projectId, name };
  }

  // Create directory structure
  const dirs = ['epics', 'tasks', 'workers', 'proposals', 'roles'];
  fs.mkdirSync(moePath, { recursive: true });
  for (const dir of dirs) {
    fs.mkdirSync(path.join(moePath, dir), { recursive: true });
  }

  // Generate project ID
  const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
  const name = projectName || path.basename(projectPath);

  // Create project.json
  const project = {
    id: projectId,
    name,
    rootPath: projectPath,
    globalRails: {
      techStack: [],
      forbiddenPatterns: [],
      requiredPatterns: [],
      formatting: '',
      testing: '',
      customRules: []
    },
    settings: {
      approvalMode: 'CONTROL',
      speedModeDelayMs: 2000,
      autoCreateBranch: true,
      branchPattern: 'moe/{epicId}/{taskId}',
      commitPattern: 'feat({epicId}): {taskTitle}',
      agentCommand: 'claude',
      enableAgentTeams: false,
      chatEnabled: true,
      chatMaxAgentHops: 4,
      chatAgentHopWindowMs: 120000,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  fs.writeFileSync(
    path.join(moePath, 'project.json'),
    escapeJsonForFile(JSON.stringify(project, null, 2))
  );

  // Create empty activity.log
  fs.writeFileSync(path.join(moePath, 'activity.log'), '');

  // Write role docs and .gitignore
  writeInitFiles(moePath);

  // Write the curated skill pack (.moe/skills/<name>/SKILL.md + manifest)
  writeSkillFiles(moePath);

  // Expose that pack at .claude/skills/ so nextAction.recommendedSkill names
  // resolve in the host's Skill tool instead of erroring "Unknown skill".
  linkClaudeSkills(projectPath);

  // Write global install config so other projects can find this installation
  writeGlobalConfig();

  logger.info({ projectPath, projectId, name }, 'Project initialized');
  return { alreadyInitialized: false, projectPath, projectId, name };
}

async function main() {
  // `accounts` manages the machine's Claude and Codex accounts and needs no project.
  if (process.argv[2] === 'accounts') {
    const { runAccountsCli } = await import('./accounts/cli.js');
    process.exitCode = runAccountsCli(process.argv.slice(3));
    return;
  }
  // `check-architecture` prints one JSON line and exits 0 passed, 1 failed, 2 inconclusive or unavailable. It answers
  // every bad argument itself, so it runs before parseArgs(), which throws on a trailing --project. process.cwd()
  // throws in a deleted directory: that is an unavailable repository, not a crash.
  if (process.argv[2] === 'check-architecture') {
    let cwd: string;
    try {
      cwd = process.cwd();
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0].slice(0, 500);
      process.stdout.write(`${JSON.stringify({ detail, outcome: 'unavailable', reason: 'repository-unavailable' })}\n`);
      process.exitCode = 2;
      return;
    }
    const { exitCode, report } = await runCheckArchitecture(process.argv.slice(3), cwd);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exitCode = exitCode;
    return;
  }
  const { command, projectPath, port, name, host } = parseArgs();

  switch (command) {
    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      break;
    case 'start':
      await superviseDaemon(projectPath, port, host);
      break;
    case '_run':
      // Internal: called by supervisor to run the actual daemon process
      await startDaemon(projectPath, port, host);
      break;
    case 'stop':
      await stopDaemon(projectPath);
      break;
    case 'status':
      await statusDaemon(projectPath);
      break;
    case 'init':
      initProject(projectPath, name);
      await superviseDaemon(projectPath, port, host);
      break;
    case 'doctor': {
      const result = await runDoctor(projectPath);
      for (const line of result.output) {
        // Use stdout directly — doctor output is human-readable, not structured logs.
        process.stdout.write(line + '\n');
      }
      process.exit(result.exitCode);
      break;
    }
    default:
      logger.info('Usage: moe-daemon [start|stop|status|init|doctor|version] [--project <path>] [--port <port>] [--host <addr>] [--name <name>]');
      logger.info('       moe-daemon accounts [list|add|use|login|logout|check|remove] (Claude and ChatGPT accounts; see `accounts help`)');
      logger.info('       moe-daemon check-architecture --rules <repo path> [--base <rev>] [--tree <rev>] (run from the repository root)');
      logger.info('Note: `init` now starts the daemon and keeps running.');
  }
}

export {
  parseArgs,
  canonicalProjectPath,
  comparableProjectPath,
  isSameProjectPath,
  isForeignDaemonInfo,
  isDaemonInfoShape,
  buildDaemonInfo,
  probeDaemonHealth,
  validateDaemonInfoForProject,
  readDaemonInfo,
  removeDaemonInfo,
  removeOwnDaemonInfo,
  cleanupStaleDaemonFiles,
  writeDaemonInfo,
  readLockInfo,
  staleLockReason,
  removeStaleLock,
  acquireLock,
  releaseLock,
  releaseOwnLock,
  scrubSeatIdentityEnv,
  superviseChildEnd,
  initProject,
  stopDaemon,
  statusDaemon,
  existingDaemonBlocksStart,
  findAvailablePort,
  isPortAvailable,
};

/**
 * Whether this module is the process entry. npm's bin is a symlink off Windows (npm install -g, npm link,
 * npx), and Node loads the main module by its real path, so argv[1] as written can name a link while
 * import.meta.url names its target. Compare as written first, then through fs.realpathSync, the call
 * Node's own main-entry resolution makes. Any error means not the entry, so importing this module
 * never starts the daemon.
 */
export function isEntryModule(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try {
    return moduleUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isEntryModule(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    logger.fatal({ error: err }, 'Fatal error');
    process.exit(1);
  });
}
