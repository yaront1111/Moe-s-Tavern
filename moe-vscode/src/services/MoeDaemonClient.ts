import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import type * as http from 'http';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import type {
    Task,
    Epic,
    MoeStateSnapshot,
    ConnectionState,
    Worker,
    Team,
    RailProposal,
    ActivityEvent,
    TaskPriority,
    EpicStatus,
    ProjectSettings,
    ChatMessage,
    ChatChannel,
    PinEntry,
    Decision,
    MetricsAggregate,
    PluginOutboundMessage,
} from '../types/moe';
import type { AccountRotationView } from '../types/accounts';

/**
 * The APPROVE_TASK wire payload, read straight off the outbound message union so
 * the approval method stays bound to the shape the daemon actually parses.
 */
type ApproveTaskPayload = Extract<PluginOutboundMessage, { type: 'APPROVE_TASK' }>['payload'];

/** The at-most-four context keys an onError subscriber may see. */
interface DaemonErrorContext {
    taskId?: string;
    epicId?: string;
    expectedPlanRevision?: number;
    currentPlanRevision?: number;
}

/**
 * Public shape of the onError event. Everything past `message` is optional, so
 * subscribers that read only operation and message keep compiling untouched.
 */
interface DaemonErrorEvent {
    operation?: string;
    message: string;
    code?: number;
    codeName?: string;
    context?: DaemonErrorContext;
}

// Re-export types for backward compatibility with existing importers.
export type { Task, Epic, ConnectionState, Worker, Team, RailProposal, ActivityEvent, TaskPriority, EpicStatus, ProjectSettings, ChatMessage, ChatChannel };
export type { MoeStateSnapshot as StateSnapshot } from '../types/moe';
export type { ImplementationStep as Step } from '../types/moe';

type StateSnapshot = MoeStateSnapshot;

// Output channel for logging; extension.ts writes to this same "Moe" channel rather than opening a second one.
let outputChannel: vscode.OutputChannel | undefined;

export function getOutputChannel(): vscode.OutputChannel {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel('Moe');
    }
    return outputChannel;
}

function log(message: string): void {
    getOutputChannel().appendLine(`[${new Date().toISOString()}] ${message}`);
}

/** True for a non-empty string with some non-whitespace text. */
function isNonBlankString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Top-level gate for a rotation payload (JetBrains parseAccountRotation's registryFile
 * check): a plain object whose registryFile is non-blank text. Everything else is
 * normalized at display time (VSC-13).
 */
function isRotationView(value: unknown): value is AccountRotationView {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        && isNonBlankString((value as { registryFile?: unknown }).registryFile);
}

/**
 * Pick the allowlisted fields out of a daemon error context.
 *
 * The daemon's error contexts are free-form debugging data — internal field
 * names, reason strings, project paths — so the received object is NEVER spread
 * into the public event. At most these four keys cross, and only with the
 * right type. Returns undefined when nothing survives, so the caller can omit
 * the property entirely rather than publish an empty object.
 */
function allowlistedErrorContext(context: unknown): DaemonErrorContext | undefined {
    if (typeof context !== 'object' || context === null) {
        return undefined;
    }
    const source = context as Record<string, unknown>;
    const picked: DaemonErrorContext = {};
    if (typeof source.taskId === 'string') {
        picked.taskId = source.taskId;
    }
    if (typeof source.epicId === 'string') {
        picked.epicId = source.epicId;
    }
    if (typeof source.expectedPlanRevision === 'number' && Number.isFinite(source.expectedPlanRevision)) {
        picked.expectedPlanRevision = source.expectedPlanRevision;
    }
    if (typeof source.currentPlanRevision === 'number' && Number.isFinite(source.currentPlanRevision)) {
        picked.currentPlanRevision = source.currentPlanRevision;
    }
    return Object.keys(picked).length > 0 ? picked : undefined;
}

// Comparison-only twin of moe-proxy/src/utils.ts: absolute POSIX paths keep case on every OS.
const WINDOWS_FORM = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/;
const WSL_SHARE = /^\/\/(?:wsl\$|wsl\.localhost)\/[^/]+(\/.*)?$/i;
const MNT_DRIVE = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/;

export function comparableProjectPath(projectPath: string): string {
    const raw = projectPath.trim();
    const abs = WINDOWS_FORM.test(raw) || raw.startsWith('/') ? raw : path.resolve(raw);
    if (!WINDOWS_FORM.test(abs)) return posixKey(abs);
    const s = abs.replace(/\\/g, '/');
    const share = WSL_SHARE.exec(s);
    if (share) return posixKey(share[1] ?? '/');
    const unc = s.startsWith('//');
    return ((unc ? '//' : '') + collapse(s, unc ? 2 : 1)).toLowerCase();
}

function posixKey(p: string): string {
    const key = '/' + collapse(p, 0);
    const mnt = MNT_DRIVE.exec(key);
    return mnt ? `${mnt[1]}:${mnt[2] ? `/${mnt[2]}` : ''}`.toLowerCase() : key;
}

function collapse(p: string, keep: number): string {
    const kept: string[] = [];
    for (const segment of p.split('/').filter(s => s !== '' && s !== '.')) {
        if (segment !== '..') kept.push(segment);
        else if (kept.length > keep) kept.pop();
    }
    return kept.join('/');
}

export function pathsMatch(a: string, b: string): boolean {
    return comparableProjectPath(a) === comparableProjectPath(b);
}

/** JetBrains isSameProject: the spelling rule, or two absolute non-UNC paths that resolve to one real folder. */
export function isSameProject(a: string, b: string): boolean {
    if (pathsMatch(a, b)) { return true; }
    // daemon.json is repository content and /health is any local listener: a UNC or device spelling must never open a
    // network path (Windows would start an SMB session), and a relative spelling names the daemon's cwd, not ours.
    const local = (p: string): boolean => isFullyQualified(p) && !/^[\\/]{2}/.test(p);
    if (!local(a) || !local(b)) { return false; }
    const real = realPathOrNull(a);
    return real !== null && real === realPathOrNull(b);
}

export function isAbsoluteAnyOs(value: string): boolean {
    return /^(?:[a-zA-Z]:[\\/]|\\{2}[^\\/]|\/)/.test(value);
}

// daemon.json is repository content: the cap matches the daemon, proxy, Claude-plugin and JetBrains readers.
const MAX_DAEMON_JSON_BYTES = 64 * 1024;

/** Read daemon.json through one descriptor, at most cap + 1 bytes; a larger file throws like an unparseable one. */
export function readDaemonJsonText(filePath: string): string {
    return readCappedText(filePath, MAX_DAEMON_JSON_BYTES, 'daemon.json is larger than 64 KiB');
}

type DaemonIdentity = ({ kind: 'same' } | { kind: 'foreign'; projectPath: string } | { kind: 'unknown' }) & { spawnProof?: string };
interface DaemonEndpoint {
    host: string;
    port: number;
    fromConfig: boolean;
    pid?: number;
    startedAt?: string;
}

function classifyIdentity(status: number | undefined, body: string, projectPath: string, withProof = false): DaemonIdentity {
    try {
        if (status !== 200 && status !== 503) return { kind: 'unknown' };
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'unknown' };
        const served = (parsed as Record<string, unknown>).projectPath;
        if (typeof served !== 'string' || !isAbsoluteAnyOs(served)) return { kind: 'unknown' };
        const identity: DaemonIdentity = isSameProject(served, projectPath) ? { kind: 'same' } : { kind: 'foreign', projectPath: served };
        const proof = (parsed as Record<string, unknown>).spawnProof;
        if (withProof && typeof proof === 'string') { identity.spawnProof = proof; }
        return identity;
    } catch { return { kind: 'unknown' }; }
}

/** Bounded overall deadline (including trickled headers/body); unknown preserves legacy adoption. */
export function probeDaemonIdentity(host: string, port: number, projectPath: string,
    { timeoutMs = 1500, challenge }: { timeoutMs?: number; challenge?: string } = {}): Promise<DaemonIdentity> {
    // Lazy builtins preserve existing single-file vm harness dependency maps.
    return Promise.all([import('http'), import('url')]).then(([http, { URL }]) => new Promise<DaemonIdentity>(resolve => {
        let done = false;
        let req: http.ClientRequest | undefined;
        const timer = setTimeout(() => finish({ kind: 'unknown' }), timeoutMs);
        function finish(identity: DaemonIdentity): void {
            if (done) return;
            done = true;
            clearTimeout(timer);
            req?.destroy();
            resolve(identity);
        }
        try {
            // Parse exactly the URL WebSocket dials; do not forward userinfo or follow redirects.
            const url = new URL(`ws://${host}:${port}/ws`);
            const hostname = url.hostname.replace(/^\[|\]$/g, '');
            const healthPath = challenge === undefined ? '/health' : `/health?challenge=${encodeURIComponent(challenge)}`;
            req = http.request({ hostname, port: url.port || 80, path: healthPath, method: 'GET', timeout: timeoutMs }, res => {
                const chunks: Buffer[] = [];
                let total = 0;
                res.on('data', (chunk: Buffer) => {
                    if (done) return;
                    total += chunk.length;
                    if (total > MAX_DAEMON_JSON_BYTES) { finish({ kind: 'unknown' }); return; }
                    chunks.push(chunk);
                });
                res.on('end', () => finish(classifyIdentity(res.statusCode, Buffer.concat(chunks).toString('utf8'), projectPath, challenge !== undefined)));
                res.on('error', () => finish({ kind: 'unknown' }));
                res.on('aborted', () => finish({ kind: 'unknown' }));
            });
            req.on('timeout', () => finish({ kind: 'unknown' }));
            req.on('error', () => finish({ kind: 'unknown' }));
            req.end();
        } catch { finish({ kind: 'unknown' }); }
    })).catch(() => ({ kind: 'unknown' }));
}

/** Best-effort compare/delete; rereading must not run the destructive project-path checks. */
export function removeDaemonJsonIfUnchanged(file: string, expected: Pick<DaemonEndpoint, 'pid' | 'port' | 'startedAt'>): void {
    try {
        const current = JSON.parse(readDaemonJsonText(file)) as Record<string, unknown> | null;
        if (current && current.pid === expected.pid && current.port === expected.port && current.startedAt === expected.startedAt) {
            fs.unlinkSync(file);
            log('Removed stale daemon.json naming the foreign daemon');
        }
    } catch (error) { log(`Kept daemon.json: ${String(error)}`); }
}

// The binds that serve 127.0.0.1, the only address this extension dials: the daemon's probeHostFor set
// (packages/moe-daemon/src/server/probeHost.ts) and JetBrains' LOOPBACK_SERVING_BIND_HOSTS. The daemon never records 127.0.0.1 itself.
const LOOPBACK_SERVING_BIND_HOSTS = new Set(['127.0.0.1', '0.0.0.0', '::', 'wsl']);
// VS Code toasts render [text](link) markup, so only a host with no brackets, parentheses or spaces may be shown.
const SHOWABLE_HOST = /^[0-9A-Za-z.:%_-]{1,255}$/;
const MAX_PID = 0x7fffffff; // process.kill takes an int32 pid and throws on a larger one

/** A project path from the other side of the WSL boundary: its pid lives in another namespace and is never probed. */
export function isOtherSideOfWsl(projectPath: string, windows: boolean): boolean {
    return (windows ? /^\/(?![\\/])/ : /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/).test(projectPath);
}

/**
 * Why the daemon that daemon.json names must be kept although this extension cannot dial it; null to go on as before.
 * A live same-project daemon bound off loopback is out of reach, not stale: deleting its daemon.json and spawning
 * would start a second writer on the same .moe/. bindHost is only compared and shown, never dialed, resolved or
 * probed: daemon.json is repository content. Fixed words come first, and the host only when SHOWABLE_HOST allows it.
 * Never throws: any malformed record, or failure, reads as null.
 */
export function offLoopbackBindRefusal(record: unknown, workspace: string, windows: boolean): string | null {
    try {
        if (!isPlainObject(record)) { return null; }
        const { bindHost, projectPath, pid } = record;
        if (typeof bindHost !== 'string' || bindHost.trim() === '' || LOOPBACK_SERVING_BIND_HOSTS.has(bindHost)) { return null; }
        // An absent or empty projectPath is this workspace's own .moe/, as ensureDaemonRunning already reads it.
        if (typeof projectPath === 'string') {
            if (projectPath !== '' && (isOtherSideOfWsl(projectPath, windows) || !isSameProject(projectPath, workspace))) { return null; }
        } else if (projectPath !== undefined && projectPath !== null) { return null; }
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) { return null; }
        try { process.kill(pid, 0); } catch (err) { if (errorCode(err) === 'ESRCH') { return null; } }
        const shown = SHOWABLE_HOST.test(bindHost) ? bindHost : 'an address other than 127.0.0.1';
        return `Moe kept .moe/daemon.json and started no second daemon: this project's daemon (pid ${pid}) listens on ${shown}, `
            + 'but VS Code connects on 127.0.0.1 only. Stop that daemon, or restart it without --host or MOE_BIND_HOST, then reconnect.';
    } catch { return null; }
}

function readCappedText(filePath: string, cap: number, tooLarge: string): string {
    const fd = fs.openSync(filePath, 'r');
    try { return readCappedFd(fd, cap, tooLarge); } finally { fs.closeSync(fd); }
}

function readCappedFd(fd: number, cap: number, tooLarge: string): string {
    const buf = Buffer.alloc(cap + 1);
    let total = 0;
    while (total < buf.length) {
        const n = fs.readSync(fd, buf, total, buf.length - total, null);
        if (n === 0) { break; }
        total += n;
    }
    if (total > cap) {
        throw new Error(tooLarge);
    }
    return buf.toString('utf8', 0, total);
}

// ---- Protected runtime selection: a mirror of JetBrains RuntimeSelectionPolicy (CQ-R01) ----
// Nothing here throws to its callers. Errors are compared by `code`, never instanceof (cross-realm safe).

export type RuntimeProfile = 'legacy' | 'protected';
export type ArtifactSelection = { accepted: string } | { rejected: string };

const MAX_PROJECT_JSON_BYTES = 1024 * 1024;
const DEVICE_PREFIX = /^\/\/[?.]\/(unc\/)?/i;
const DRIVE_ROOT = /^[A-Za-z]:\/$/;
// Projects an explicit verified-local read pinned for this extension-host session.
const pinnedProjects = new Set<string>();

export const defaultFoldCase = process.platform === 'win32' || process.platform === 'darwin';

const errorCode = (err: unknown): unknown => (err as { code?: unknown } | null | undefined)?.code;
const errorText = (err: unknown): string => String((err as { message?: unknown } | null | undefined)?.message ?? err);

function realPathOrNull(p: string): string | null {
    try { return fs.realpathSync.native(p); } catch { return null; }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/** The Worker fields a daemon heartbeat (touchWorker) rewrites; nothing the board renders. */
const WORKER_HEARTBEAT_FIELDS: ReadonlyArray<keyof Worker> = ['lastActivityAt'];

/** True when two records of one worker differ only in heartbeat fields, so no listener needs the whole board again. */
function sameWorkerIgnoringHeartbeat(a: Worker, b: Worker): boolean {
    const strip = (worker: Worker): string => {
        const copy: Partial<Worker> = { ...worker };
        for (const field of WORKER_HEARTBEAT_FIELDS) { delete copy[field]; }
        return JSON.stringify(copy);
    };
    return strip(a) === strip(b);
}

/** `\` becomes `/`, a `//?/` or `//./` device prefix goes (`//?/UNC/x` becomes `//x`), trailing `/` goes except on a root. */
export function comparablePath(p: string, foldCase: boolean): string {
    let value = p.replace(/\\/g, '/').replace(DEVICE_PREFIX, (_match, unc: string | undefined) => (unc ? '//' : ''));
    while (value.length > 1 && value.endsWith('/') && !DRIVE_ROOT.test(value)) { value = value.slice(0, -1); }
    return foldCase ? value.toUpperCase().toLowerCase() : value;
}

/** `child` is `parent` or under it on a segment boundary; both already in comparable form. */
export function isWithin(child: string, parent: string): boolean {
    return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

/** The only place protected selection takes the wrapper, daemon and proxy from (bundle-assets.mjs). */
export function installedRoot(extensionPath: string): string {
    return path.join(extensionPath, 'bundled');
}

// ---- Owner-only protected state: a mirror of JetBrains ProtectedStateStore (task-98c81a27, reused by task-648a5916) ----
// A read trusts nothing this extension would not have written: on POSIX exactly 0700 / 0600 and owned by this user.
// Node has no ACL API, so on Windows the per-user globalStorage is the owner-only boundary; link, kind, size and name checks still apply.

const MAX_STATE_BYTES = 64 * 1024;
const STATE_NAME = /^[0-9a-f]{16}\.json$/;
const POSIX_MODES = process.platform !== 'win32';
let stateRoot: string | undefined;
let tempSerial = 0;

/** extension.ts sets globalStorage/protected-state first in activate(); with no root nothing is read or persisted. */
export function useProtectedStateRoot(dir: string | undefined): void {
    stateRoot = dir;
}

/** The key the session pin uses and every record carries: the project's real path in comparable form. */
export function projectStateKey(basePath: string): string {
    return comparablePath(realPathOrNull(basePath) ?? path.resolve(basePath), defaultFoldCase);
}

/** FNV-1a 64 of `kind:projectKey`, so no input names a file. Not cryptographic (no new top-level import): a collision reads as another project's record, so protected. */
export function protectedStateName(kind: string, projectKey: string): string {
    let hash = 0xcbf29ce484222325n;
    for (const byte of Buffer.from(`${kind}:${projectKey}`, 'utf8')) {
        hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return `${hash.toString(16).padStart(16, '0')}.json`;
}

function stateFile(root: string, name: string): string {
    if (!STATE_NAME.test(name)) { throw new Error('a protected state name must be 16 lowercase hex digits and .json'); }
    return path.join(root, name);
}

function lstatOrAbsent(p: string): fs.Stats | undefined {
    try { return fs.lstatSync(p); } catch (err) { if (errorCode(err) === 'ENOENT') { return undefined; } throw err; }
}

/** Stats taken without following links: a link is neither a plain directory nor a regular file. */
function requireOwnerOnly(stats: fs.Stats, directory: boolean): void {
    if (directory ? !stats.isDirectory() : !stats.isFile()) {
        throw new Error(directory ? 'the protected state root is not a plain directory' : 'a protected state file is not a regular file');
    }
    if (POSIX_MODES && ((stats.mode & 0o777) !== (directory ? 0o700 : 0o600) || stats.uid !== process.getuid?.())) {
        throw new Error('protected state is accessible to more than its owner');
    }
}

/** undefined with no root, root directory or file. Throws for state this extension would not have written, naming the rule, never the contents. */
export function readProtectedState(name: string): string | undefined {
    if (stateRoot === undefined) { return undefined; }
    const file = stateFile(stateRoot, name);
    const root = lstatOrAbsent(stateRoot);
    if (root === undefined) { return undefined; }
    requireOwnerOnly(root, true);
    const stats = lstatOrAbsent(file);
    if (stats === undefined) { return undefined; }
    requireOwnerOnly(stats, false);
    // Checked before open (a FIFO would block), then opened without following links where the host can, and re-checked.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        requireOwnerOnly(fs.fstatSync(fd), false);
        return readCappedFd(fd, MAX_STATE_BYTES, 'a protected state file is larger than 64 KiB');
    } finally {
        fs.closeSync(fd);
    }
}

/** Atomic (owner-only temp file, then rename), only in a root provably outside the project. Never throws: otherwise false, logged, no temp file left. */
export function writeProtectedState(name: string, text: string, basePath: string): boolean {
    const root = stateRoot;
    if (root === undefined) { return false; }
    let temp: string | undefined;
    try {
        const file = stateFile(root, name);
        if (!isOutsideProject(root, basePath)) { throw new Error('the protected state root is not provably outside the project'); }
        if (Buffer.byteLength(text, 'utf8') > MAX_STATE_BYTES) { throw new Error('protected state is larger than 64 KiB'); }
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        if (POSIX_MODES && fs.lstatSync(root).isDirectory()) { fs.chmodSync(root, 0o700); }
        requireOwnerOnly(fs.lstatSync(root), true);
        const candidate = path.join(root, `.${name}.${process.pid}.${++tempSerial}.tmp`);
        const fd = fs.openSync(candidate, 'wx', 0o600);
        temp = candidate;
        try { if (POSIX_MODES) { fs.fchmodSync(fd, 0o600); } fs.writeFileSync(fd, text, 'utf8'); } finally { fs.closeSync(fd); }
        fs.renameSync(temp, file);
        return true;
    } catch (err) {
        log(`Moe could not persist protected state: ${errorText(err)}`);
        if (temp !== undefined) { try { fs.rmSync(temp, { force: true }); } catch (cleanup) { log(`Moe left a protected state temp file: ${errorText(cleanup)}`); } }
        return false;
    }
}

export const SPAWN_PROOF_ENV = 'MOE_SPAWN_PROOF_KEY';
interface SpawnRecord { version: 1; project: string; key: string; daemon: string }
const sessionSpawns = new Map<string, SpawnRecord>();
const PROOF_HEX = /^[0-9a-f]{64}$/;

function parseSpawnRecord(text: string, projectKey: string): SpawnRecord | undefined {
    try {
        let record: unknown;
        // JSON.parse errors quote their input, which includes the secret; never log them.
        try { record = JSON.parse(text); } catch { throw new Error('the spawn record is not JSON'); }
        if (!isPlainObject(record) || Object.keys(record).sort().join() !== 'daemon,key,project,version') {
            throw new Error('the spawn record does not hold exactly version, project, key and daemon');
        }
        if (record.version !== 1 || record.project !== projectKey) { throw new Error('the spawn record version or project differs'); }
        if (typeof record.key !== 'string' || !PROOF_HEX.test(record.key) || typeof record.daemon !== 'string') {
            throw new Error('the spawn record key or daemon is malformed');
        }
        return { version: 1, project: projectKey, key: record.key, daemon: record.daemon };
    } catch (err) {
        log(`Moe distrusts the persisted spawn record: ${errorText(err)}`);
        return undefined;
    }
}

export async function spawnProofHmac(key: string, challenge: string): Promise<string> {
    const crypto = await import('crypto');
    return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(challenge, 'ascii').digest('hex');
}

/** daemon.json is repository content: only a positive integer pid is shown, never its text. */
function protectedProvenanceRefusal(pid?: number): string {
    return `Protected execution profile: the running Moe daemon${Number.isInteger(pid) && Number(pid) > 0 ? ` (pid ${pid})` : ''} ` +
        'was not started by this VS Code from the installed Moe runtime. Stop it, then reconnect.';
}

/** Never throws: an unreadable or untrusted `.moe/project.json` answers 'protected'. A confirmed protected project stays so across restarts (RF02). */
export function runtimeProfile(basePath: string): RuntimeProfile {
    try {
        if (basePath.trim() === '') { return 'legacy'; }
        const key = projectStateKey(basePath);
        // Read before the session pin: a verified-local read withdraws a downgrade allowed earlier this session (task-0900b936).
        if (declaresVerifiedLocal(path.join(basePath, '.moe', 'project.json'))) {
            pinnedProjects.add(key);
            if (storedProfile(key) !== 'protected') { persistProfile(basePath, key, 'protected'); }
            return 'protected';
        }
        if (pinnedProjects.has(key)) { return 'protected'; }
        const stored = storedProfile(key);
        if (stored === 'absent' || stored === 'legacy') { return 'legacy'; }
        pinnedProjects.add(key);
        askDowngrade(basePath, key);
        return 'protected';
    } catch (err) {
        log(`Moe runtime selection fails closed to the protected profile: ${errorText(err)}`);
        return 'protected';
    }
}

type StoredProfile = 'absent' | 'legacy' | 'protected' | 'untrusted';

/** The persisted pin; 'absent' with no root or no record. Any read failure, or a record not exactly ours for this key, is 'untrusted'. */
function storedProfile(key: string): StoredProfile {
    if (stateRoot === undefined) { return 'absent'; }
    try {
        const text = readProtectedState(protectedStateName('profile', key));
        if (text === undefined) { return 'absent'; }
        let record: unknown;
        // JSON.parse quotes the input in its message; the log names the rule only.
        try { record = JSON.parse(text); } catch { throw new Error('the profile record is not JSON'); }
        if (!isPlainObject(record) || Object.keys(record).sort().join() !== 'profile,project,version') {
            throw new Error('the profile record does not hold exactly version, project and profile');
        }
        if (record.version !== 1) { throw new Error('the profile record is not version 1'); }
        if (record.project !== key) { throw new Error('the profile record is for another project'); }
        if (record.profile !== 'protected' && record.profile !== 'legacy') { throw new Error('the profile record is neither protected nor legacy'); }
        return record.profile;
    } catch (err) {
        log(`Moe runtime selection distrusts the persisted profile: ${errorText(err)}`);
        return 'untrusted';
    }
}

function persistProfile(basePath: string, key: string, profile: RuntimeProfile): boolean {
    if (stateRoot === undefined) { return false; }
    return writeProtectedState(protectedStateName('profile', key), JSON.stringify({ version: 1, project: key, profile }), basePath);
}

/** JetBrains ProfileDowngradeDialog: modal, never awaited, safe default. The session pin keeps this session protected either way. */
function askDowngrade(basePath: string, key: string): void {
    const keep = (why: string): void => log(`Moe keeps the protected profile: ${why}`);
    const message = `${path.basename(path.resolve(basePath))} now declares the legacy execution profile, but it was confirmed protected. ` +
        'Moe keeps it protected until you allow the downgrade. An allowed downgrade takes effect after you restart VS Code.';
    try {
        void Promise.resolve(vscode.window.showWarningMessage(message, { modal: true }, 'Keep Protected', 'Allow Downgrade')).then(choice => {
            if (choice !== 'Allow Downgrade') {
                keep(choice === undefined ? 'the downgrade prompt was dismissed' : 'the downgrade was declined');
            } else if (declaredProfile(basePath) !== 'legacy-like') {
                // An Allow applies only while the declaration still reads weaker; an untrusted read is logged by declaredProfile (task-0900b936).
                keep('the project no longer declares a weaker profile');
            } else if (persistProfile(basePath, key, 'legacy')) {
                log('Moe recorded the allowed downgrade; it takes effect after VS Code restarts');
            }
        }).catch(err => keep(`the downgrade prompt failed (${errorText(err)})`));
    } catch (err) {
        keep(`the downgrade prompt failed (${errorText(err)})`);
    }
}

/** True for exactly "verified-local", false for absent/legacy/observe; throws for anything else. */
function declaresVerifiedLocal(file: string): boolean {
    try { fs.lstatSync(file); } catch (err) { if (errorCode(err) === 'ENOENT') { return false; } throw err; }
    // Checked before open: opening a FIFO or device would block the extension host.
    if (!fs.statSync(file).isFile()) { throw new Error('project.json is not a regular file'); }
    const text = readCappedText(file, MAX_PROJECT_JSON_BYTES, 'project.json is larger than 1 MiB');
    // Buffer#toString keeps a byte order mark, which the daemon's JSON.parse would reject.
    if (text.startsWith('\uFEFF')) { throw new Error('project.json starts with a byte order mark'); }
    const root: unknown = JSON.parse(text);
    if (!isPlainObject(root)) { throw new Error('project.json is not a JSON object'); }
    if (!hasOwn(root, 'settings')) { return false; }
    const settings = root.settings;
    if (!isPlainObject(settings)) { throw new Error('settings is not a JSON object'); }
    if (!hasOwn(settings, 'executionProfile')) { return false; }
    const profile = settings.executionProfile;
    if (profile === 'legacy' || profile === 'observe') { return false; }
    if (profile === 'verified-local') { return true; }
    throw new Error('executionProfile is not legacy, observe or verified-local');
}

// ---- Verified-local launch readiness: a mirror of JetBrains CQ-M07o/M07o1 (CQ-M07p) ----

/** What .moe/project.json alone declares: absent, legacy or observe; verified-local; or unreadable strictly. */
export type DeclaredProfile = 'legacy-like' | 'verified-local' | 'untrusted';

/** A fresh strict read: never pins (runtimeProfile is unaffected) and never throws; unreadable is 'untrusted'. */
export function declaredProfile(basePath: string): DeclaredProfile {
    try {
        if (basePath.trim() === '') { return 'legacy-like'; }
        return declaresVerifiedLocal(path.join(basePath, '.moe', 'project.json')) ? 'verified-local' : 'legacy-like';
    } catch (err) {
        log(`Moe reads the declared execution profile as untrusted: ${errorText(err)}`);
        return 'untrusted';
    }
}

/** The daemon's held execution readiness, as sent in EXECUTION_READINESS (CQ-M07d wire). */
export interface ExecutionReadiness {
    profile: string;
    ready: boolean;
    missingCapabilities: string[];
    evaluatedAt: string | null;
}
export type ReadinessFailure = 'NOT_CONNECTED' | 'DISCONNECTED' | 'TIMEOUT' | 'DAEMON_ERROR' | 'MALFORMED';
/** Only `answered` carries a readiness; every failure is `failed`. */
export type ReadinessReply = { answered: ExecutionReadiness } | { failed: ReadinessFailure };

export const READINESS_TIMEOUT_MS = 20_000;
const READINESS_REQUEST = 'GET_EXECUTION_READINESS';
const READINESS_PROFILES = ['legacy', 'observe', 'verified-local', 'unreadable'];
const MAX_MISSING_IDS = 64;
const MAX_ID_LENGTH = 128;
const isCapabilityId = (id: unknown): id is string => typeof id === 'string' && id.length >= 1 && id.length <= MAX_ID_LENGTH;

/** Exactly the four fields, strictly; unknown keys are ignored and never kept. Wrong or contradictory gives null. */
export function parseExecutionReadiness(payload: unknown): ExecutionReadiness | null {
    if (!isPlainObject(payload)) { return null; }
    const { profile, ready, missingCapabilities: ids, evaluatedAt } = payload;
    if (typeof profile !== 'string' || !READINESS_PROFILES.includes(profile) || typeof ready !== 'boolean') { return null; }
    if (!Array.isArray(ids) || ids.length > MAX_MISSING_IDS || !ids.every(isCapabilityId)) { return null; }
    if (!hasOwn(payload, 'evaluatedAt') || (evaluatedAt !== null && typeof evaluatedAt !== 'string')) { return null; }
    if (ready && ids.length > 0) { return null; }
    return { profile, ready, missingCapabilities: [...ids], evaluatedAt };
}

/**
 * Daemon refusals that get their own message from the surface that sent them (plan approval, agent release, epic save),
 * and reads, which change nothing and are retried by their views. Every other ERROR frame reaches the user, as in
 * JetBrains, except an unknown message type: an older daemon's answer to a newer frame, which only the log needs.
 */
const OWN_ERROR_UI = new Set(['APPROVE_TASK', 'RELEASE_TASK', 'UPDATE_EPIC']);
export function daemonErrorNotice(operation: unknown, message: string): string | undefined {
    if (typeof operation === 'string' && operation.length > 0) {
        if (OWN_ERROR_UI.has(operation) || operation.startsWith('GET_')) { return undefined; }
        return `Moe: ${operation} failed: ${message}`;
    }
    return message.startsWith('Unknown message type') ? undefined : `Moe: ${message}`;
}

/** An ERROR about a readiness request: its operation names it, or (an older daemon, no operation) its message does. */
function isReadinessError(message: Record<string, unknown>): boolean {
    const payload = isPlainObject(message.payload) ? message.payload : {};
    return message.operation === READINESS_REQUEST || payload.operation === READINESS_REQUEST ||
        [message.message, payload.message].some(text => typeof text === 'string' && text.includes(READINESS_REQUEST));
}

/**
 * `relative` under `root`, accepted as its real file only inside the real root (exact
 * comparison) and outside the real project (folded where the file system folds case).
 * The reason reaches the UI; the absolute path only the log.
 */
export function installedArtifact(root: string, relative: string, basePath: string, foldCase = defaultFoldCase): ArtifactSelection {
    const realRoot = realPathOrNull(root);
    if (realRoot === null) { return { rejected: 'installed Moe runtime not found' }; }
    return selectInstalledFile(path.join(root, relative), `installed ${relative}`, basePath, foldCase, realRoot);
}

/** A bare name is never resolved by spawn; the first selected candidate must pass these checks. */
export function installedExecutable(p: string | undefined, basePath: string, foldCase = defaultFoldCase, label = 'node executable'): ArtifactSelection {
    if (!p?.trim()) { return { rejected: `${label} not found` }; }
    if (!isFullyQualified(p)) { return { rejected: `${label} is not an absolute path` }; }
    return selectInstalledFile(p, label, basePath, foldCase);
}

function selectInstalledFile(file: string, label: string, basePath: string, foldCase: boolean, realRoot?: string): ArtifactSelection {
    const notLocal = 'the project directory is not a plain local Windows path';
    if (isWindowsAlias(basePath)) { return { rejected: notLocal }; }
    const project = realPathOrNull(basePath);
    if (project === null) { return { rejected: 'the project directory cannot be resolved' }; }
    const rejected = (reason: string, detail: string): ArtifactSelection => {
        log(`Moe protected runtime selection refused: ${reason} (${detail})`);
        return { rejected: reason };
    };
    if (isWindowsAlias(project)) { return rejected(notLocal, project); }
    let real: string;
    try {
        real = fs.realpathSync.native(file);
        if (!fs.statSync(real).isFile()) { return rejected(`${label} is not a regular file`, real); }
    } catch (err) {
        return rejected(errorCode(err) === 'ENOENT' ? `${label} not found` : `${label} cannot be resolved`, errorText(err));
    }
    if (isWindowsAlias(real)) { return rejected(`${label} is not a plain local Windows path`, real); }
    if (realRoot !== undefined && !isWithin(comparablePath(real, false), comparablePath(realRoot, false))) {
        return rejected(`${label} resolves outside the installed Moe runtime`, real);
    }
    if (isWithin(comparablePath(real, foldCase), comparablePath(project, foldCase))) {
        return rejected(`${label} resolves inside the project`, real);
    }
    return { accepted: real };
}

/** Windows `\x`, `/x` and `C:x` follow the current drive or directory; only `C:\` and `\\` forms (either slash) qualify. */
export function isFullyQualified(p: string, windows = process.platform === 'win32'): boolean {
    return windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(p) : path.posix.isAbsolute(p);
}

/** On Windows only plain drive paths compare: Win32 strips segment-ending dots/spaces Node's \\?\ fs keeps; UNC, device and rooted forms can name any folder. */
export function isWindowsAlias(p: string, windows = process.platform === 'win32'): boolean {
    return windows && (/[. ](?:[\\/]|$)/.test(p) || !/^[A-Za-z]:\//.test(comparablePath(p, false)));
}

export function isOutsideProject(p: string, basePath: string, foldCase = defaultFoldCase): boolean {
    try {
        if (!isFullyQualified(p) || isWindowsAlias(basePath)) { return false; }
        const forms = pathForms(p), projects = pathForms(basePath);
        if ([...forms, ...projects].some(form => isWindowsAlias(form))) { return false; }
        return !forms.some(form => projects.some(project => isWithin(comparablePath(form, foldCase), comparablePath(project, foldCase))));
    } catch { return false; }
}

function pathForms(p: string): string[] {
    const forms = [path.resolve(p)];
    try { forms.push(fs.realpathSync.native(p)); } catch (err) {
        // A missing PATH entry or store root is harmless only if it stays outside; permission/invalid-path errors must fail closed.
        if (errorCode(err) !== 'ENOENT') { throw err; }
        // A folder created there later lands where its nearest existing ancestor really is: below a link on any host, or an 8.3 name, subst or mapped drive on Windows. A dangling link or an unresolvable ancestor throws, so isOutsideProject refuses.
        if (!isWindowsAlias(forms[0])) { forms.push(missingRealPath(forms[0])); }
    }
    return forms;
}

/** The nearest existing ancestor's real path plus the missing tail; throws for a level that exists but does not resolve, or no existing ancestor. */
function missingRealPath(resolved: string): string {
    const tail: string[] = [];
    for (let dir = resolved; ;) {
        let exists = true;
        try { fs.lstatSync(dir); } catch (err) {
            if (errorCode(err) !== 'ENOENT') { throw err; }
            exists = false;
        }
        if (exists) { throw new Error('an existing path does not resolve'); }
        const parent = path.dirname(dir);
        if (parent === dir) { throw new Error('no existing ancestor'); }
        tail.unshift(path.basename(dir));
        dir = parent;
        try { return path.join(fs.realpathSync.native(dir), ...tail); } catch (err) {
            if (errorCode(err) !== 'ENOENT') { throw err; }
        }
    }
}

const unquoted = (entry: string): string => entry.trim().replace(/^"(.*)"$/, '$1');
function safeStat(file: string): fs.Stats | undefined {
    try { return fs.statSync(file); } catch { return undefined; }
}
function pathNames(env: NodeJS.ProcessEnv, windows: boolean): string[] {
    return windows ? Object.keys(env).filter(key => key.toUpperCase() === 'PATH').sort() : ['PATH'];
}

/** Validated spellings only: libuv's Windows PATH search strips an edge quote (`C:\proj'` searches `C:\proj`). */
export function protectedPathEntries(value: string, basePath: string, delimiter = path.delimiter): string[] {
    return value.split(delimiter).map(unquoted).filter(entry => !/["']$/.test(entry) && isOutsideProject(entry, basePath));
}

/** In-process lookup: neither which/where nor a bare node can execute workspace code. */
export function nodeOnProtectedPath(value: string, basePath: string, windows: boolean): string | undefined {
    return protectedPathEntries(value, basePath).map(entry => path.join(entry, windows ? 'node.exe' : 'node'))
        .find(file => safeStat(file)?.isFile());
}

function latestNvmNode(home: string): string | undefined {
    try {
        const root = path.join(home, '.nvm', 'versions', 'node');
        const latest = fs.readdirSync(root).filter(name => safeStat(path.join(root, name))?.isDirectory()).sort().pop();
        return latest ? path.join(root, latest, 'bin', 'node') : undefined;
    } catch { return undefined; }
}

export function protectedNodeCandidate(env: NodeJS.ProcessEnv, home: string | undefined, windows: boolean, basePath: string): string | undefined {
    if (env.MOE_NODE_COMMAND?.trim()) { return unquoted(env.MOE_NODE_COMMAND); }
    if (!windows && home) {
        const managed = path.join(home, '.local', 'share', 'moe', 'node', 'current', 'bin', 'node');
        try {
            if (fs.statSync(managed).isFile()) { fs.accessSync(managed, fs.constants.X_OK); return managed; }
        } catch { /* An unavailable managed runtime lets the in-process search continue. */ }
    }
    const onPath = nodeOnProtectedPath(env[pathNames(env, windows)[0] ?? 'PATH'] ?? '', basePath, windows);
    if (onPath) { return onPath; }
    const under = (base: string | undefined, relative: string): string | undefined => base ? path.join(base, relative) : undefined;
    const candidates = windows ? [
        under(env.ProgramFiles, 'nodejs/node.exe'), under(env['ProgramFiles(x86)'], 'nodejs/node.exe'),
        under(env.LOCALAPPDATA, 'Programs/nodejs/node.exe'), under(env.LOCALAPPDATA, 'nvm/current/node.exe'),
        under(env.APPDATA, 'nvm/node.exe')
    ] : ['/opt/homebrew/bin/node', '/usr/local/bin/node', under(home, '.nvm/current/bin/node'),
        home ? latestNvmNode(home) : undefined, '/usr/bin/node'];
    return candidates.find((file): file is string => file !== undefined && safeStat(file) !== undefined);
}

export function protectedDaemonCommand(basePath: string, root: string, node: string | undefined):
    { refused: string } | { ready: { node: string; args: string[]; cwd: string } } {
    const daemon = installedArtifact(root, 'daemon/index.js', basePath);
    if ('rejected' in daemon) { return { refused: daemon.rejected }; }
    const executable = installedExecutable(node, basePath);
    if ('rejected' in executable) { return { refused: executable.rejected }; }
    return { ready: { node: executable.accepted, args: [daemon.accepted, 'start', '--project', basePath], cwd: path.dirname(daemon.accepted) } };
}

export function protectedDaemonEnvironment(env: NodeJS.ProcessEnv, basePath: string, nodePath: string, windows: boolean, home: string | undefined): NodeJS.ProcessEnv {
    const result = { ...env };
    for (const key of Object.keys(result)) {
        if (['NODE_OPTIONS', 'NODE_PATH'].includes(windows ? key.toUpperCase() : key)) { delete result[key]; }
    }
    const names = pathNames(result, windows), name = names[0] ?? 'PATH';
    const entries = [path.dirname(nodePath), ...(result[name] ?? '').split(path.delimiter)];
    for (const duplicate of names.slice(1)) { delete result[duplicate]; }
    if (!windows && home) {
        for (const relative of ['.local/share/moe/node/current/bin', '.local/share/moe/npm/bin']) {
            const directory = path.join(home, relative);
            if (safeStat(directory)?.isDirectory()) { entries.push(directory); }
        }
    }
    result[name] = [...new Set(protectedPathEntries(entries.join(path.delimiter), basePath))].join(path.delimiter);
    return result;
}

/** VS Code mirror of the JetBrains ManagedVmPanel protected run: nodeCommand plus MoeDaemonSupervisor.protectedDaemonEnvironment WITHOUT applyDaemonPath.
 * The env is the caller's copy minus NODE_OPTIONS/NODE_PATH with PATH filtered; nothing is added or deduplicated and every other variable
 * (MOE_RUNNER_STATE_DIR: vm-control's ledger dir) is kept. Stricter than JetBrains only where VS Code already is (Windows case variants, duplicate PATH keys).
 * undefined: the node was refused, so no process may start. */
export function protectedVmControlRuntime(basePath: string, env: NodeJS.ProcessEnv = process.env, windows = process.platform === 'win32',
    home: string | undefined = env.HOME || env.USERPROFILE): { node: string; env: NodeJS.ProcessEnv } | undefined {
    const node = installedExecutable(protectedNodeCandidate(env, home, windows, basePath), basePath);
    if ('rejected' in node) { return undefined; }
    const result = { ...env };
    for (const key of Object.keys(result)) {
        if (['NODE_OPTIONS', 'NODE_PATH'].includes(windows ? key.toUpperCase() : key)) { delete result[key]; }
    }
    const [name, ...duplicates] = pathNames(result, windows);
    for (const duplicate of duplicates) { delete result[duplicate]; }
    if (name && result[name] !== undefined) { result[name] = protectedPathEntries(result[name]!, basePath).join(path.delimiter); }
    return { node: node.accepted, env: result };
}

export class MoeDaemonClient implements vscode.Disposable {
    private readonly extensionPath: string;
    private ws: WebSocket | undefined;
    private _connectionState: ConnectionState = 'disconnected';
    private reconnectTimeout: NodeJS.Timeout | undefined;
    private pingInterval: NodeJS.Timeout | undefined;
    private startInProgress = false;
    private connectInProgress = false;
    private readonly replaceStopTimeoutMs = 20000;
    private readonly replaceExitTimeoutMs = 15000;
    private readonly replacePollMs = 250;
    private readonly handshakeTimeoutMs = 15000;
    private reconnectAttempts = 0;
    private readonly maxReconnectAttempts = 10;
    /** Reconnect backoff: the first retry waits reconnectDelayMs, each next one twice as long, up to maxReconnectDelayMs. */
    private readonly reconnectDelayMs = 5000;
    private readonly maxReconnectDelayMs = 30000;
    /** Resolves when the connect attempt in flight (if any) has returned; reconnect() waits it out. */
    private attemptSettled: Promise<void> = Promise.resolve();
    /** GET_ACTIVITY_LOG replies come back in request order: one entry per request sent, with its caller's callback if any. */
    private readonly activityLogRequests: Array<((events: ActivityEvent[] | undefined) => void) | undefined> = [];
    private stateReady = false;
    private stateReadyResolve: (() => void) | undefined;
    private stateReadyPromise: Promise<void>;

    private readonly _onStateChanged = new vscode.EventEmitter<StateSnapshot>();
    public readonly onStateChanged = this._onStateChanged.event;

    private readonly _onConnectionChanged = new vscode.EventEmitter<ConnectionState>();
    public readonly onConnectionChanged = this._onConnectionChanged.event;

    private readonly _onTaskUpdated = new vscode.EventEmitter<Task>();
    public readonly onTaskUpdated = this._onTaskUpdated.event;

    private readonly _onEpicUpdated = new vscode.EventEmitter<Epic>();
    public readonly onEpicUpdated = this._onEpicUpdated.event;

    private readonly _onTaskDeleted = new vscode.EventEmitter<Task>();
    public readonly onTaskDeleted = this._onTaskDeleted.event;

    private readonly _onActivityLog = new vscode.EventEmitter<ActivityEvent[]>();
    public readonly onActivityLog = this._onActivityLog.event;

    private readonly _onMessageCreated = new vscode.EventEmitter<ChatMessage>();
    public readonly onMessageCreated = this._onMessageCreated.event;

    private readonly _onChannelCreated = new vscode.EventEmitter<ChatChannel>();
    public readonly onChannelCreated = this._onChannelCreated.event;

    private readonly _onChannelsReceived = new vscode.EventEmitter<ChatChannel[]>();
    public readonly onChannelsReceived = this._onChannelsReceived.event;

    private readonly _onMessagesReceived = new vscode.EventEmitter<{ channel: string; messages: ChatMessage[] }>();
    public readonly onMessagesReceived = this._onMessagesReceived.event;

    private readonly _onPinsReceived = new vscode.EventEmitter<{ channel: string; pins: PinEntry[] }>();
    public readonly onPinsReceived = this._onPinsReceived.event;

    private readonly _onPinCreated = new vscode.EventEmitter<{ channel: string; pin: PinEntry }>();
    public readonly onPinCreated = this._onPinCreated.event;

    private readonly _onPinRemoved = new vscode.EventEmitter<{ channel: string; messageId: string }>();
    public readonly onPinRemoved = this._onPinRemoved.event;

    private readonly _onPinToggled = new vscode.EventEmitter<{ channel: string; pin: PinEntry }>();
    public readonly onPinToggled = this._onPinToggled.event;

    private readonly _onDecisionsReceived = new vscode.EventEmitter<Decision[]>();
    public readonly onDecisionsReceived = this._onDecisionsReceived.event;

    private readonly _onDecisionProposed = new vscode.EventEmitter<Decision>();
    public readonly onDecisionProposed = this._onDecisionProposed.event;

    private readonly _onDecisionResolved = new vscode.EventEmitter<Decision>();
    public readonly onDecisionResolved = this._onDecisionResolved.event;

    private readonly _onError = new vscode.EventEmitter<DaemonErrorEvent>();
    public readonly onError = this._onError.event;

    private readonly _onMetrics = new vscode.EventEmitter<MetricsAggregate>();
    public readonly onMetrics = this._onMetrics.event;

    /** Fires with the worker id the daemon answered to DEREGISTER_WORKER. */
    private readonly _onWorkerDeregistered = new vscode.EventEmitter<string>();
    public readonly onWorkerDeregistered = this._onWorkerDeregistered.event;

    /** Fires with the latest rotation (undefined when the snapshot carried none). */
    private readonly _onAccountsChanged = new vscode.EventEmitter<AccountRotationView | undefined>();
    public readonly onAccountsChanged = this._onAccountsChanged.event;

    /** Fires with the id the daemon answered to ADD_ACCOUNT. */
    private readonly _onAccountAdded = new vscode.EventEmitter<string>();
    public readonly onAccountAdded = this._onAccountAdded.event;

    /**
     * Set by DAEMON_SHUTTING_DOWN (sent on every shutdown, crashes included) until a socket opens or the user connects.
     * The daemon's supervisor may restart it, possibly on another port, so the reconnect loop only re-reads daemon.json:
     * it never starts a daemon or removes a daemon's metadata.
     */
    private awaitingDaemonRestart = false;
    private manualDisconnect = false;
    private disposed = false;

    private state: StateSnapshot | undefined;
    private rotation: AccountRotationView | undefined;
    private readonly readinessWaiters = new Set<(reply: ReadinessReply) => void>();

    constructor(extensionPath: string) {
        this.extensionPath = extensionPath;
        this.stateReadyPromise = new Promise<void>((resolve) => {
            this.stateReadyResolve = resolve;
        });
    }

    get connectionState(): ConnectionState {
        return this._connectionState;
    }

    get currentState(): StateSnapshot | undefined {
        return this.state;
    }

    /**
     * The latest Claude account rotation, as the raw wire payload (STATE_SNAPSHOT or
     * ACCOUNTS_UPDATED); undefined before a snapshot or when the daemon reports none.
     */
    get accountRotation(): AccountRotationView | undefined {
        return this.rotation;
    }

    get isStateReady(): boolean {
        return this.stateReady;
    }

    /** Wait for STATE_SNAPSHOT with a timeout. Resolves immediately if already ready. */
    async waitForState(timeoutMs = 5000): Promise<boolean> {
        if (this.stateReady) return true;
        return Promise.race([
            this.stateReadyPromise.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))
        ]);
    }

    /**
     * Connect on the user's or the extension's behalf: it may start this workspace's daemon, and it starts a fresh
     * retry budget. The reconnect loop calls openConnection() instead.
     */
    async connect(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.awaitingDaemonRestart = false;
        this.reconnectAttempts = 0;
        return this.openConnection();
    }

    /**
     * moe.reconnect: disconnect, wait out an attempt still in flight (the disconnect cancels it, or closes the socket it
     * was opening), then connect afresh. True when the client ends up connected.
     */
    async reconnect(): Promise<boolean> {
        this.disconnect();
        await this.attemptSettled;
        await this.connect();
        return this._connectionState === 'connected';
    }

    private async openConnection(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.manualDisconnect = false;
        if (this._connectionState !== 'disconnected') {
            return;
        }
        // Guard the awaits below: setConnectionState('connecting') only fires
        // after ensureDaemonRunning()/getDaemonInfo() resolve, so two concurrent
        // connect() calls could both pass the state check and each open a socket
        // (orphaning a ping interval). Set this synchronously before awaiting.
        if (this.connectInProgress) {
            return;
        }
        this.connectInProgress = true;
        let attemptDone = (): void => { /* replaced below */ };
        this.attemptSettled = new Promise<void>(resolve => { attemptDone = resolve; });

        try {
            // A live daemon bound off loopback is out of reach, not stale: refuse before the startup work below can
            // spawn a second daemon or delete its daemon.json. JetBrains parity: no automatic retry; moe.connect asks again.
            const bindRefusal = this.daemonBindRefusal();
            if (bindRefusal) {
                this.manualDisconnect = true;
                log(bindRefusal);
                vscode.window.showErrorMessage(bindRefusal);
                throw new Error(bindRefusal);
            }

            // Waiting out a daemon restart: the daemon's supervisor starts it again; this client only looks for it.
            if (!this.awaitingDaemonRestart) {
                await this.ensureDaemonRunning();
                if (this.connectCancelled()) {
                    log('Connect cancelled during daemon startup');
                    return;
                }
            }
            // The folder the identity check resolves against: one switched during the probe cannot skip the gate.
            const project = this.getWorkspacePath();
            let daemonInfo = await this.getVerifiedDaemonInfo();
            if (this.connectCancelled()) {
                log('Connect cancelled during the daemon identity check');
                return;
            }
            if (!daemonInfo) {
                // Retried like a dropped socket (moe.autoConnect gates it), the first connect included.
                this.scheduleReconnect();
                throw new Error('Daemon not running. Start daemon first.');
            }
            if (!project) { throw new Error('No workspace selected.'); }
            if (runtimeProfile(project) === 'protected') {
                const refusal = await this.protectedAdmissionRefusal(daemonInfo, project);
                if (this.connectCancelled()) { return; }
                if (refusal) {
                    const replaced = await this.replaceUnverifiedDaemon(daemonInfo, project, refusal);
                    if (this.connectCancelled()) { return; }
                    if (!replaced || 'notice' in replaced) {
                        // JetBrains parity: a refused daemon gets no automatic retry; the refusal asks for a reconnect.
                        const notice = replaced?.notice ?? refusal;
                        this.manualDisconnect = true;
                        vscode.window.showErrorMessage(notice);
                        throw new Error(notice);
                    }
                    daemonInfo = replaced;
                }
            }

            const { host, port } = daemonInfo;
            const url = `ws://${host}:${port}/ws`;

            this.setConnectionState('connecting');

            return await new Promise<void>((resolve, reject) => {
                let settled = false;
                let opened = false;
                let handshakeTimer: NodeJS.Timeout | undefined;
                const clearHandshakeTimer = () => {
                    if (handshakeTimer) {
                        clearTimeout(handshakeTimer);
                        handshakeTimer = undefined;
                    }
                };
                const resolveOnce = () => {
                    if (!settled) {
                        settled = true;
                        resolve();
                    }
                };
                const rejectOnce = (err: Error) => {
                    if (!settled) {
                        settled = true;
                        reject(err);
                    }
                };

                try {
                    const ws = new WebSocket(url);
                    this.ws = ws;

                    // A port that accepts TCP but never completes the WS upgrade
                    // fires neither 'open' nor 'close' nor 'error', wedging the
                    // client in 'connecting' forever with no reconnect. Arm a
                    // handshake timeout that tears the socket down and reschedules.
                    handshakeTimer = setTimeout(() => {
                        handshakeTimer = undefined;
                        if (this.ws !== ws) {
                            return;
                        }
                        log('WebSocket handshake timed out');
                        this.ws = undefined;
                        try { ws.terminate(); } catch { /* ignore */ }
                        try { ws.close(); } catch { /* ignore */ }
                        this.stopPingInterval();
                        this.setConnectionState('disconnected');
                        rejectOnce(new Error('WebSocket handshake timed out'));
                        this.scheduleReconnect();
                    }, this.handshakeTimeoutMs);

                    ws.on('open', () => {
                        clearHandshakeTimer();
                        if (this.ws !== ws) {
                            try { ws.close(); } catch { /* ignore stale socket close errors */ }
                            rejectOnce(new Error('WebSocket was replaced before it opened'));
                            return;
                        }
                        opened = true;
                        this.handleSocketOpen(ws);
                        resolveOnce();
                    });

                    ws.on('message', (data) => {
                        if (this.ws === ws) {
                            this.handleMessage(data.toString());
                        }
                    });

                    ws.on('close', () => {
                        clearHandshakeTimer();
                        if (this.ws !== ws) {
                            log('Ignoring close from stale Moe daemon socket');
                            if (!opened) {
                                rejectOnce(new Error('WebSocket closed before connection opened'));
                            }
                            return;
                        }
                        this.ws = undefined;
                        log('Disconnected from Moe daemon');
                        this.setConnectionState('disconnected');
                        this.stopPingInterval();
                        // Reset state readiness — new connection needs fresh STATE_SNAPSHOT
                        this.stateReady = false;
                        this.stateReadyPromise = new Promise<void>((resolve) => {
                            this.stateReadyResolve = resolve;
                        });
                        if (!opened) {
                            rejectOnce(new Error('WebSocket closed before connection opened'));
                        }
                        this.scheduleReconnect();
                    });

                    ws.on('error', (err) => {
                        clearHandshakeTimer();
                        log(`WebSocket error: ${err.message}`);
                        if (this.ws === ws && this._connectionState === 'connecting') {
                            rejectOnce(err);
                        }
                    });
                } catch (err) {
                    clearHandshakeTimer();
                    this.setConnectionState('disconnected');
                    rejectOnce(err instanceof Error ? err : new Error(String(err)));
                }
            });
        } finally {
            this.connectInProgress = false;
            attemptDone();
        }
    }

    /**
     * CLIENT_HELLO is the socket's first frame, sent directly before 'connected' so no listener frame can precede it.
     * planRevisions: every approval path sends expectedPlanRevision, and after a hello the daemon refuses approvals
     * without that capability. verifiedLocal: the launcher honors execution readiness (CQ-M07p).
     */
    private handleSocketOpen(ws: WebSocket): void {
        try {
            ws.send(JSON.stringify({
                type: 'CLIENT_HELLO',
                payload: { protocolVersion: 1, capabilities: { planRevisions: true, verifiedLocal: true } }
            }));
        } catch (err) {
            log(`Failed to send CLIENT_HELLO: ${errorText(err)}`);
        }
        log('Connected to Moe daemon');
        this.reconnectAttempts = 0;
        this.awaitingDaemonRestart = false;
        this.setConnectionState('connected');
        this.startPingInterval();
        this.requestState();
    }

    /**
     * GET_EXECUTION_READINESS {refresh:true}. Never rejects: every failure resolves as a named `failed`.
     * The reply carries no correlation id, so one reply answers every pending waiter.
     */
    requestExecutionReadiness(timeoutMs = READINESS_TIMEOUT_MS): Promise<ReadinessReply> {
        if (this._connectionState !== 'connected') { return Promise.resolve({ failed: 'NOT_CONNECTED' }); }
        return new Promise<ReadinessReply>((resolve) => {
            const settle = (reply: ReadinessReply): void => {
                if (!this.readinessWaiters.delete(settle)) { return; }
                clearTimeout(timer);
                resolve(reply);
            };
            const timer = setTimeout(() => settle({ failed: 'TIMEOUT' }), timeoutMs);
            this.readinessWaiters.add(settle);
            if (!this.sendMessage(READINESS_REQUEST, { refresh: true })) { settle({ failed: 'NOT_CONNECTED' }); }
        });
    }

    private settleReadiness(reply: ReadinessReply): void {
        for (const settle of [...this.readinessWaiters]) { settle(reply); }
    }

    disconnect(options: { manual?: boolean } = {}): void {
        const manual = options.manual ?? true;
        this.manualDisconnect = manual;
        this.cancelReconnect();
        this.stopPingInterval();
        if (this.ws) {
            const ws = this.ws;
            this.ws = undefined;
            if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
                try {
                    ws.close();
                } catch (err) {
                    log(`Failed to close WebSocket: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        this.setConnectionState('disconnected');
        if (!manual) {
            this.scheduleReconnect();
        }
    }

    /**
     * Send a message to the daemon. Returns true if the frame was handed to the
     * socket, false if the client was not connected or the send failed. Callers
     * that gate UI success/dispose on delivery MUST check this — a silent
     * early-return previously let panels claim success while disconnected.
     */
    sendMessage(type: string, payload: unknown = {}): boolean {
        if (!this.ws || this._connectionState !== 'connected' || this.ws.readyState !== WebSocket.OPEN) {
            return false;
        }
        try {
            this.ws.send(JSON.stringify({ type, payload }));
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log(`Failed to send ${type}: ${message}`);
            this._onError.fire({ operation: type, message });
            // Tear down the half-dead socket so the next connect() does not
            // early-return on a stale ws reference, and so a subsequent
            // sendMessage call can't sneak past the OPEN check on the same
            // broken socket.
            const ws = this.ws;
            this.ws = undefined;
            this.stopPingInterval();
            this.stateReady = false;
            this.stateReadyPromise = new Promise<void>((resolve) => {
                this.stateReadyResolve = resolve;
            });
            if (ws) {
                try { ws.close(); } catch { /* ignore close errors on dead socket */ }
            }
            this.setConnectionState('disconnected');
            this.scheduleReconnect();
            return false;
        }
    }

    // =========================================================================
    // Outbound: Task operations
    // =========================================================================

    /**
     * The outbound task and epic operations below return false when nothing was sent (not connected, or the
     * send failed); a caller that reports success or closes its form must check it.
     */
    updateTaskStatus(taskId: string, status: string): boolean {
        return this.sendMessage('UPDATE_TASK', { taskId, updates: { status } });
    }

    createTask(
        epicId: string,
        title: string,
        description: string,
        definitionOfDone: string[],
        priority: TaskPriority
    ): boolean {
        return this.sendMessage('CREATE_TASK', { epicId, title, description, definitionOfDone, priority });
    }

    updateTaskDetails(
        taskId: string,
        updates: { title?: string; description?: string; definitionOfDone?: string[]; priority?: TaskPriority }
    ): boolean {
        return this.sendMessage('UPDATE_TASK', { taskId, updates });
    }

    deleteTask(taskId: string): boolean {
        return this.sendMessage('DELETE_TASK', { taskId });
    }

    /**
     * Approve a plan. `expectedPlanRevision` is the revision the human actually
     * reviewed; the daemon compares it against the task's current revision and
     * refuses the approval if the plan moved underneath the reviewer.
     *
     * There is no token-free approval any more: CQ-F MODIFY_RAIL prop-5e7763ed
     * (human-approved 2026-10-25) deleted it. An undefined token is therefore
     * refused right here exactly like a malformed one — no frame is sent, the
     * refusal is logged, and onError fires with the taskId so the surface that
     * asked can tell the user which approval did not go through.
     *
     * The token is whatever the reviewed panel hands in. This method never
     * reads cached state to manufacture one — the newest revision is by
     * definition not the reviewed one.
     */
    approveTask(taskId: string, expectedPlanRevision: number): boolean {
        // Never coerce. Number.isSafeInteger already rejects fractional, NaN,
        // Infinity and out-of-range values, and a numeric conversion here would
        // be exactly the silent fallback this check exists to prevent. The
        // typeof guard matters because untyped webview messages reach this,
        // and it is also what refuses an undefined token.
        if (typeof expectedPlanRevision !== 'number'
            || !Number.isSafeInteger(expectedPlanRevision)
            || expectedPlanRevision < 0) {
            const message = `APPROVE_TASK refused for ${taskId}: expectedPlanRevision must be a `
                + `non-negative safe integer, got ${String(expectedPlanRevision)} `
                + `(${typeof expectedPlanRevision})`;
            log(message);
            this._onError.fire({ operation: 'APPROVE_TASK', message, context: { taskId } });
            return false;
        }
        const payload: ApproveTaskPayload = { taskId, expectedPlanRevision };
        return this.sendMessage('APPROVE_TASK', payload);
    }

    rejectTask(taskId: string, reason: string): boolean {
        return this.sendMessage('REJECT_TASK', { taskId, reason });
    }

    reopenTask(taskId: string, reason: string): boolean {
        return this.sendMessage('REOPEN_TASK', { taskId, reason });
    }

    /**
     * Release a task from its worker (JetBrains MoeCommandSender.releaseTask parity).
     * The daemon (WebSocketServer.ts case 'RELEASE_TASK') routes it through
     * moe.release_task and substitutes 'Released from board' for a missing reason.
     * A blank reason is left off the frame; a non-blank one goes verbatim, because
     * the daemon does the trimming. force:true is sent only when force === true:
     * the board's override of a dead holder's step lease (STEP_LEASE_HELD),
     * requested by TaskDetailPanel after a second confirmation.
     */
    releaseTask(taskId: string, reason?: string, force?: boolean): boolean {
        const payload: { taskId: string; reason?: string; force?: true } = { taskId };
        if (typeof reason === 'string' && reason.trim().length > 0) {
            payload.reason = reason;
        }
        if (force === true) {
            payload.force = true;
        }
        return this.sendMessage('RELEASE_TASK', payload);
    }

    /**
     * Deregister an agent seat whose terminal this window lost (JetBrains
     * MoeCommandSender.deregisterWorker parity). Quiet when not connected:
     * sendMessage returns false before any send, with no log and no onError,
     * because AgentSeatTracker re-sends at the next connect until the daemon
     * acks. The daemon (packages/moe-daemon/src/server/WebSocketServer.ts, case
     * 'DEREGISTER_WORKER') runs moe.deregister_worker and answers
     * WORKER_DEREGISTERED { workerId, alreadyDead, releasedTaskIds }.
     */
    deregisterWorker(workerId: string, reason: string): boolean {
        return this.sendMessage('DEREGISTER_WORKER', { workerId, reason });
    }

    // =========================================================================
    // Outbound: Claude account operations (JetBrains MoeCommandSender parity)
    // =========================================================================

    /** A blank or missing label is left off the frame; the daemon picks a default. */
    addAccount(label?: string, provider?: 'codex'): boolean {
        const trimmed = typeof label === 'string' ? label.trim() : '';
        return this.sendMessage('ADD_ACCOUNT', { ...(trimmed ? { label: trimmed } : {}), ...(provider ? { provider } : {}) });
    }

    removeAccount(accountId: string): boolean {
        return this.sendMessage('REMOVE_ACCOUNT', { accountId });
    }

    /** Move one place up (-1) or down (1) in the registry order. Throws before sending on any other offset. */
    moveAccount(accountId: string, offset: -1 | 1): boolean {
        if (offset !== -1 && offset !== 1) {
            throw new RangeError(`offset must be -1 or 1, got ${String(offset)}`);
        }
        return this.sendMessage('MOVE_ACCOUNT', { accountId, offset });
    }

    renameAccount(accountId: string, label: string): boolean {
        return this.sendMessage('RENAME_ACCOUNT', { accountId, label: typeof label === 'string' ? label.trim() : '' });
    }

    /** The usage percent at which the wrapper moves to the next account (1..100). Throws before sending otherwise. */
    setAccountSwitchPercent(percent: number): boolean {
        if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
            throw new RangeError(`switch percent must be an integer in 1..100, got ${String(percent)}`);
        }
        return this.sendMessage('SET_ACCOUNT_SWITCH_PERCENT', { switchAtPercent: percent });
    }

    addTaskComment(taskId: string, content: string): boolean {
        return this.sendMessage('ADD_TASK_COMMENT', { taskId, content });
    }

    // =========================================================================
    // Outbound: Epic operations
    // =========================================================================

    createEpic(
        title: string,
        description: string,
        architectureNotes?: string,
        epicRails?: string[]
    ): boolean {
        return this.sendMessage('CREATE_EPIC', { title, description, architectureNotes, epicRails });
    }

    /** Returns false when nothing was sent; a caller that gates UI on delivery must check it. */
    updateEpic(
        epicId: string,
        updates: { title?: string; description?: string; architectureNotes?: string; epicRails?: string[]; status?: EpicStatus }
    ): boolean {
        return this.sendMessage('UPDATE_EPIC', { epicId, updates });
    }

    deleteEpic(epicId: string): boolean {
        return this.sendMessage('DELETE_EPIC', { epicId });
    }

    // =========================================================================
    // Outbound: Settings, proposals, activity, archive
    // =========================================================================

    updateSettings(settings: Partial<ProjectSettings>): boolean {
        return this.sendMessage('UPDATE_SETTINGS', settings);
    }

    archiveDoneTasks(epicId?: string): boolean {
        return this.sendMessage('ARCHIVE_DONE_TASKS', epicId ? { epicId } : {});
    }

    /**
     * GET_ACTIVITY_LOG. With `onReply`, the reply to this request goes to it alone (undefined when the daemon refused
     * it) instead of onActivityLog, so a view's own request can never answer it. False when nothing was sent.
     */
    requestActivityLog(limit?: number, onReply?: (events: ActivityEvent[] | undefined) => void): boolean {
        if (!this.sendMessage('GET_ACTIVITY_LOG', limit ? { limit } : {})) { return false; }
        this.activityLogRequests.push(onReply);
        return true;
    }

    /**
     * Request aggregated task metrics from the daemon. Mirrors the JetBrains
     * `requestMetrics` plumbing. The daemon agent is wiring `moe.list_metrics`
     * — until that lands the response is simply absent and consumers should
     * render gracefully.
     */
    listMetrics(opts: { epicId?: string; sinceIso?: string; limit?: number } = {}): void {
        this.sendMessage('GET_METRICS', opts);
    }

    // =========================================================================
    // Outbound: Chat operations
    // =========================================================================

    requestChannels(): void {
        this.sendMessage('GET_CHANNELS');
    }

    requestMessages(channel: string, limit?: number, sinceId?: string): void {
        this.sendMessage('GET_MESSAGES', { channel, limit, sinceId });
    }

    sendChatMessage(channel: string, content: string): void {
        this.sendMessage('SEND_MESSAGE', { channel, content });
    }

    requestPins(channel: string): void {
        this.sendMessage('GET_PINS', { channel });
    }

    pinMessage(channel: string, messageId: string): void {
        this.sendMessage('PIN_MESSAGE', { channel, messageId });
    }

    unpinMessage(channel: string, messageId: string): void {
        this.sendMessage('UNPIN_MESSAGE', { channel, messageId });
    }

    togglePinDone(channel: string, messageId: string): void {
        this.sendMessage('TOGGLE_PIN_DONE', { channel, messageId });
    }

    requestDecisions(): void {
        this.sendMessage('GET_DECISIONS');
    }

    approveDecision(decisionId: string): void {
        this.sendMessage('APPROVE_DECISION', { decisionId });
    }

    rejectDecision(decisionId: string): void {
        this.sendMessage('REJECT_DECISION', { decisionId });
    }

    approveProposal(proposalId: string): void {
        this.sendMessage('APPROVE_PROPOSAL', { proposalId });
    }

    rejectProposal(proposalId: string): void {
        this.sendMessage('REJECT_PROPOSAL', { proposalId });
    }

    private async probeSpawnProof(info: DaemonEndpoint, project: string, challenge: string): Promise<string | undefined> {
        const identity = await probeDaemonIdentity(info.host, info.port, project, { challenge });
        return identity.kind === 'same' ? identity.spawnProof : undefined;
    }

    private async protectedAdmissionRefusal(info: DaemonEndpoint, project: string): Promise<string | null> {
        const refusal = protectedProvenanceRefusal(info.pid);
        try {
            // Workspace settings may redirect either setting; do not adopt configured endpoints.
            if (info.fromConfig) { return refusal; }
            const home = process.env.HOME || process.env.USERPROFILE, windows = process.platform === 'win32';
            const selection = protectedDaemonCommand(project, installedRoot(this.extensionPath),
                protectedNodeCandidate(process.env, home, windows, project));
            if ('refused' in selection) {
                return `Protected execution profile: ${selection.refused}. Project and PATH copies of the Moe daemon are not used.`;
            }
            const daemon = projectStateKey(selection.ready.args[0]), projectKey = projectStateKey(project);
            // The store's writer rejects project roots; its reader has no project argument.
            const text = stateRoot !== undefined && isOutsideProject(stateRoot, project)
                ? readProtectedState(protectedStateName('spawn', projectKey)) : undefined;
            const stored = text === undefined ? undefined : parseSpawnRecord(text, projectKey);
            if (text !== undefined && !stored) { return refusal; }
            const candidates = new Map<string, SpawnRecord>();
            for (const record of [sessionSpawns.get(projectKey), stored]) {
                if (record?.daemon === daemon) { candidates.set(record.key, record); }
            }
            if (candidates.size === 0) { return refusal; }
            const crypto = await import('crypto');
            if (this.connectCancelled()) { return refusal; }
            const challenge = crypto.randomBytes(32).toString('hex');
            const proof = await this.probeSpawnProof(info, project, challenge);
            if (this.connectCancelled() || typeof proof !== 'string' || !PROOF_HEX.test(proof)) { return refusal; }
            for (const record of candidates.values()) {
                const expected = Buffer.from(await spawnProofHmac(record.key, challenge), 'hex');
                if (this.connectCancelled()) { return refusal; }
                if (crypto.timingSafeEqual(Buffer.from(proof, 'hex'), expected)) {
                    sessionSpawns.set(projectKey, record);
                    return null;
                }
            }
        } catch { log('Moe could not verify protected daemon provenance'); }
        return refusal;
    }

    /**
     * The admitted replacement; a notice when the installed CLI's `stop` exited non-zero, which means it left the daemon
     * running (it could not verify it, for one) and no replacement may start over it; undefined for every other refusal.
     */
    private async replaceUnverifiedDaemon(info: DaemonEndpoint, project: string, refusal: string): Promise<DaemonEndpoint | { notice: string } | undefined> {
        const pid = info.pid;
        if (info.fromConfig || !Number.isInteger(pid) || pid === undefined || pid <= 0) { return undefined; }
        try {
            const home = process.env.HOME || process.env.USERPROFILE, windows = process.platform === 'win32';
            const selection = protectedDaemonCommand(project, installedRoot(this.extensionPath),
                protectedNodeCandidate(process.env, home, windows, project));
            if ('refused' in selection) { return undefined; }
            const choice = await vscode.window.showWarningMessage(refusal, { modal: true,
                detail: 'Stop and Replace stops that daemon with the installed Moe CLI and starts the installed runtime.' }, 'Stop and Replace');
            if (this.connectCancelled() || choice !== 'Stop and Replace') { return undefined; }
            const stopCode = await this.stopProtectedDaemon(project, selection.ready);
            if (this.connectCancelled() || stopCode === undefined) { return undefined; }
            if (stopCode !== 0) {
                const notice = `Protected execution profile: the installed Moe CLI did not stop the running Moe daemon (pid ${pid}; `
                    + `stop exited ${stopCode}), so no replacement was started. Stop that process yourself, then reconnect.`;
                log(notice);
                return { notice };
            }
            const cleared = await this.waitForReplacementExit(pid, project);
            if (this.connectCancelled() || !cleared) { return undefined; }
            await this.startProtectedDaemon(project);
            if (this.connectCancelled()) { return undefined; }
            const replacement = await this.getDaemonInfo(false);
            if (this.connectCancelled() || !replacement) { return undefined; }
            const rejected = await this.protectedAdmissionRefusal(replacement, project);
            if (!this.connectCancelled() && rejected === null) { return replacement; }
        } catch { log('Moe could not replace the unverified daemon'); }
        return undefined;
    }

    /** The `stop` child's exit code; undefined when it could not run, timed out, or ended on a signal. */
    private async stopProtectedDaemon(project: string, command: { node: string; args: string[]; cwd: string }): Promise<number | undefined> {
        try {
            const { node, args, cwd } = command, windows = process.platform === 'win32';
            const env = protectedDaemonEnvironment(process.env, project, node, windows, process.env.HOME || process.env.USERPROFILE);
            for (const name of Object.keys(env)) {
                if ((windows ? name.toUpperCase() : name) === SPAWN_PROOF_ENV) { delete env[name]; }
            }
            return await new Promise<number | undefined>(resolve => {
                const child = spawn(node, [args[0], 'stop', '--project', project], { cwd, env, stdio: 'ignore', windowsHide: true });
                let done = false;
                const timer = setTimeout(() => {
                    try { child.kill(); } catch { /* Only this stop child may be killed; retain the refusal. */ }
                    finish(undefined);
                }, this.replaceStopTimeoutMs);
                function finish(code: number | undefined): void {
                    if (done) { return; }
                    done = true; clearTimeout(timer); resolve(code);
                }
                child.once('error', () => finish(undefined));
                child.once('exit', code => finish(typeof code === 'number' ? code : undefined));
            });
        } catch { return undefined; }
    }

    private isPidAlive(pid: number): boolean {
        try { process.kill(pid, 0); return true; } catch (err) { return errorCode(err) !== 'ESRCH'; }
    }

    private replacementMetadataCleared(project: string): boolean {
        try {
            const file = path.join(project, '.moe', 'daemon.json'), stats = lstatOrAbsent(file);
            if (stats === undefined) { return true; }
            if (!stats.isFile()) { return false; }
            const record: unknown = JSON.parse(readDaemonJsonText(file));
            return isPlainObject(record) && typeof record.pid === 'number' && Number.isInteger(record.pid)
                && record.pid > 0 && !this.isPidAlive(record.pid);
        } catch { return false; }
    }

    private async waitForReplacementExit(pid: number, project: string): Promise<boolean> {
        let remaining = this.replaceExitTimeoutMs;
        const deadline = Date.now() + remaining;
        while (!this.connectCancelled()) {
            if (!this.isPidAlive(pid) && this.replacementMetadataCleared(project)) { return true; }
            remaining = Math.min(remaining, deadline - Date.now());
            if (remaining <= 0) { return false; }
            const delay = Math.min(this.replacePollMs, remaining);
            await new Promise<void>(resolve => setTimeout(resolve, delay));
            remaining -= delay;
        }
        return false;
    }

    /**
     * The off-loopback refusal for this workspace's own live daemon, or null to go on as before. A configured port or
     * host is the user's own choice of endpoint, and an unreadable, oversized or unparseable daemon.json keeps today's
     * startup path. Synchronous and never throws.
     */
    private daemonBindRefusal(): string | null {
        try {
            const config = vscode.workspace.getConfiguration('moe');
            if (config.get<number>('daemon.port', 0) > 0 || config.get<string>('daemon.host', '127.0.0.1') !== '127.0.0.1') { return null; }
            const workspace = this.getWorkspacePath();
            if (!workspace) { return null; }
            const record: unknown = JSON.parse(readDaemonJsonText(path.join(workspace, '.moe', 'daemon.json')));
            return offLoopbackBindRefusal(record, workspace, process.platform === 'win32');
        } catch { return null; }
    }

    private async getVerifiedDaemonInfo(): Promise<DaemonEndpoint | undefined> {
        const info = await this.getDaemonInfo();
        const project = this.getWorkspacePath();
        if (!info || !project) return undefined;
        const identity = await probeDaemonIdentity(info.host, info.port, project);
        // Cancelled while probing: act on nothing found (no notice, removal or respawn).
        if (this.connectCancelled()) return undefined;
        if (identity.kind !== 'foreign') return info;
        const message = `Moe: the daemon on ${info.host}:${info.port} serves ${identity.projectPath}, not this workspace (${project}).`;
        log(message);
        if (info.fromConfig) {
            vscode.window.showErrorMessage(message);
            throw new Error(message);
        }
        // Waiting out a daemon restart: look again later rather than start a daemon or remove its metadata.
        if (this.awaitingDaemonRestart) return undefined;
        vscode.window.showWarningMessage(`${message} Starting this project's daemon on the next free port.`);
        removeDaemonJsonIfUnchanged(path.join(project, '.moe', 'daemon.json'), info);
        await this.startDaemon('start', project);
        if (this.connectCancelled()) return undefined;
        // A concurrent replacement must survive, including metadata naming another project.
        const replacement = await this.getDaemonInfo(false);
        const replacementKind = replacement && (await probeDaemonIdentity(replacement.host, replacement.port, project)).kind;
        if (this.connectCancelled()) return undefined;
        if (!replacement || replacementKind === 'foreign') {
            throw new Error('Moe could not find this workspace\'s daemon after refusing a foreign daemon.');
        }
        return replacement;
    }

    private async getDaemonInfo(removeStale = true): Promise<DaemonEndpoint | undefined> {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            return undefined;
        }

        const config = vscode.workspace.getConfiguration('moe');
        const configPort = config.get<number>('daemon.port', 0);
        const configHost = config.get<string>('daemon.host', '127.0.0.1');

        if (configPort > 0) {
            return { host: configHost, port: configPort, fromConfig: true };
        }

        // Try to read from .moe/daemon.json
        const projectPath = workspaceFolders[0].uri.fsPath;
        const daemonJsonPath = path.join(projectPath, '.moe', 'daemon.json');

        try {
            const content = readDaemonJsonText(daemonJsonPath);
            const daemonInfo = JSON.parse(content);
            if (daemonInfo.projectPath && !isSameProject(daemonInfo.projectPath, projectPath)) {
                log(
                    `Stale daemon.json: expected project ${projectPath}, found ${daemonInfo.projectPath}`
                );
                if (removeStale) { try { fs.unlinkSync(daemonJsonPath); } catch { /* ignore */ } }
                return undefined;
            }
            const port = Number(daemonInfo.port);
            if (Number.isNaN(port) || port <= 0) {
                log(`Invalid daemon port in daemon.json: ${String(daemonInfo.port)}`);
                return undefined;
            }
            return { host: configHost, port, pid: daemonInfo.pid, startedAt: daemonInfo.startedAt, fromConfig: false };
        } catch {
            return undefined;
        }
    }

    private getWorkspacePath(): string | undefined {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            return undefined;
        }
        return workspaceFolders[0].uri.fsPath;
    }

    private resolveBundledDaemonPath(): string | undefined {
        const candidate = path.join(this.extensionPath, 'bundled', 'daemon', 'index.js');
        return fs.existsSync(candidate) ? candidate : undefined;
    }

    private resolveGlobalConfigDaemonPath(): string | undefined {
        try {
            const homedir = process.env.HOME || process.env.USERPROFILE || '';
            const configPath = path.join(homedir, '.moe', 'config.json');
            if (!fs.existsSync(configPath)) { return undefined; }
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            const installPath = config?.installPath;
            if (!installPath) { return undefined; }
            const candidate = path.join(installPath, 'packages', 'moe-daemon', 'dist', 'index.js');
            if (!fs.existsSync(candidate)) { return undefined; }
            log(`Resolved daemon from global config: ${candidate}`);
            return candidate;
        } catch {
            return undefined;
        }
    }

    private async ensureDaemonRunning(): Promise<void> {
        const config = vscode.workspace.getConfiguration('moe');
        const autoStart = config.get<boolean>('daemon.autoStart', true);
        if (!autoStart) {
            return;
        }
        const configPort = config.get<number>('daemon.port', 0);
        if (configPort > 0) {
            return;
        }

        const projectPath = this.getWorkspacePath();
        if (!projectPath) {
            return;
        }

        const moeDir = path.join(projectPath, '.moe');
        const daemonInfoPath = path.join(moeDir, 'daemon.json');

        if (!fs.existsSync(moeDir)) {
            await this.startDaemon('init', projectPath);
            return;
        }

        if (!fs.existsSync(daemonInfoPath)) {
            await this.startDaemon('start', projectPath);
            return;
        }

        try {
            const content = readDaemonJsonText(daemonInfoPath);
            const daemonInfo = JSON.parse(content);
            if (daemonInfo.projectPath && !isSameProject(daemonInfo.projectPath, projectPath)) {
                log(
                    `Stale daemon.json: expected project ${projectPath}, found ${daemonInfo.projectPath}`
                );
                try { fs.unlinkSync(daemonInfoPath); } catch { /* ignore */ }
                await this.startDaemon('start', projectPath);
                return;
            }
            const host = config.get<string>('daemon.host', '127.0.0.1');
            const port = Number(daemonInfo.port);
            if (!Number.isNaN(port)) {
                const open = await this.isPortOpen(host, port);
                if (!open) {
                    await this.startDaemon('start', projectPath);
                }
            }
        } catch {
            await this.startDaemon('start', projectPath);
        }
    }

    resolveDaemonRuntime(): { node: string; env: NodeJS.ProcessEnv } {
        const env = { ...process.env };
        const override = env.MOE_NODE_COMMAND;
        const home = env.HOME || env.USERPROFILE;
        if (process.platform === 'win32' || !home) { return { node: override || 'node', env }; }

        const originalPath = env.PATH ?? '/usr/bin:/bin';
        const entries = originalPath.split(path.delimiter);
        const nodeDir = path.join(home, '.local', 'share', 'moe', 'node', 'current', 'bin');
        const npmDir = path.join(home, '.local', 'share', 'moe', 'npm', 'bin');
        for (const directory of [nodeDir, npmDir]) {
            if (!entries.includes(directory) && fs.existsSync(directory)) { entries.push(directory); }
        }
        env.PATH = entries.join(path.delimiter);

        const isExecutable = (candidate: string): boolean => {
            try {
                fs.accessSync(candidate, fs.constants.X_OK);
                return fs.statSync(candidate).isFile();
            } catch { return false; }
        };
        // Match the installer's env.sh: its managed Node replaces missing or obsolete system Node.
        const installedNode = path.join(nodeDir, 'node');
        const useInstalledNode = !override && isExecutable(installedNode);
        if (useInstalledNode) {
            env.PATH = [nodeDir, ...entries.filter(directory => directory !== nodeDir)].join(path.delimiter);
        }
        const node = override || (useInstalledNode ? installedNode : 'node');
        return { node, env };
    }

    private async startDaemon(command: 'init' | 'start', projectPath: string): Promise<void> {
        if (this.startInProgress) {
            return;
        }
        // Only connect() starts the daemon: a liveness check that settles after a
        // manual disconnect() or dispose() must not spawn for the cancelled attempt.
        if (this.connectCancelled()) {
            return;
        }
        if (runtimeProfile(projectPath) === 'protected') { return this.startProtectedDaemon(projectPath); }
        const daemonPath = this.resolveBundledDaemonPath() || this.resolveGlobalConfigDaemonPath();
        if (!daemonPath) {
            log('Daemon not found (bundled or global config). Cannot auto-start.');
            return;
        }

        this.startInProgress = true;
        try {
            const { node, env } = this.resolveDaemonRuntime();
            const args = [daemonPath, command, '--project', projectPath];
            if (command === 'init') {
                args.push('--name', path.basename(projectPath));
            }
            await new Promise<void>((resolve, reject) => {
                const proc = spawn(node, args, {
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true,
                    env
                });
                // Missing executables fail asynchronously; try/catch around spawn
                // alone leaves ENOENT as an unhandled child-process error.
                proc.once('error', reject);
                proc.once('spawn', () => {
                    proc.unref();
                    resolve();
                });
            });
            log(`Started Moe daemon (${command}) for ${projectPath}`);
            await this.waitForDaemonInfo(projectPath, 10000);
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            log(`Failed to start daemon: ${detail}`);
            const message = (err as NodeJS.ErrnoException)?.code === 'ENOENT'
                ? 'Moe could not start Node.js. Run the Moe installer and restart VS Code, or set MOE_NODE_COMMAND to its executable path.'
                : `Moe could not start its daemon: ${detail}`;
            // A spawn that fails after its connect attempt was cancelled is logged, not shown.
            if (!this.connectCancelled()) {
                vscode.window.showErrorMessage(message);
            }
        } finally {
            this.startInProgress = false;
        }
    }

    private async startProtectedDaemon(projectPath: string): Promise<void> {
        if (this.startInProgress || this.connectCancelled()) { return; }
        const home = process.env.HOME || process.env.USERPROFILE, windows = process.platform === 'win32';
        const selection = protectedDaemonCommand(projectPath, installedRoot(this.extensionPath),
            protectedNodeCandidate(process.env, home, windows, projectPath));
        if ('refused' in selection) {
            const message = `Protected execution profile: ${selection.refused}. Project and PATH copies of the Moe daemon are not used.`;
            log(message);
            vscode.window.showErrorMessage(message);
            return;
        }
        this.startInProgress = true;
        try {
            const { node, args, cwd } = selection.ready;
            const env = protectedDaemonEnvironment(process.env, projectPath, node, windows, home);
            const key = (await import('crypto')).randomBytes(32).toString('hex');
            if (this.connectCancelled()) { return; }
            for (const name of Object.keys(env)) {
                if ((windows ? name.toUpperCase() : name) === SPAWN_PROOF_ENV) { delete env[name]; }
            }
            env[SPAWN_PROOF_ENV] = key;
            const project = projectStateKey(projectPath);
            const record: SpawnRecord = { version: 1, project, key, daemon: projectStateKey(args[0]) };
            sessionSpawns.set(project, record);
            if (!writeProtectedState(protectedStateName('spawn', project), JSON.stringify(record), projectPath)) {
                log('Moe spawn provenance stays in memory only');
            }
            await new Promise<void>((resolve, reject) => {
                const proc = spawn(node, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd, env });
                proc.once('error', reject);
                proc.once('spawn', () => { proc.unref(); resolve(); });
            });
            log(`Started Moe daemon (start) for ${projectPath}`);
            await this.waitForDaemonInfo(projectPath, 10000);
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            log(`Failed to start daemon: ${detail}`);
            const message = (err as NodeJS.ErrnoException)?.code === 'ENOENT'
                ? 'Moe could not start Node.js. Run the Moe installer and restart VS Code, or set MOE_NODE_COMMAND to its executable path.'
                : `Moe could not start its daemon: ${detail}`;
            if (!this.connectCancelled()) { vscode.window.showErrorMessage(message); }
        } finally {
            this.startInProgress = false;
        }
    }

    private async waitForDaemonInfo(projectPath: string, timeoutMs: number): Promise<void> {
        const config = vscode.workspace.getConfiguration('moe');
        const host = config.get<string>('daemon.host', '127.0.0.1');
        const daemonInfoPath = path.join(projectPath, '.moe', 'daemon.json');
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            if (fs.existsSync(daemonInfoPath)) {
                try {
                    const content = readDaemonJsonText(daemonInfoPath);
                    const daemonInfo = JSON.parse(content);
                    const port = Number(daemonInfo.port);
                    if (!Number.isNaN(port)) {
                        const open = await this.isPortOpen(host, port);
                        if (open) return;
                    }
                } catch {
                    // keep waiting
                }
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    }

    private async isPortOpen(host: string, port: number): Promise<boolean> {
        return new Promise((resolve) => {
            const socket = new net.Socket();
            socket.setTimeout(200);
            socket.once('connect', () => {
                socket.destroy();
                resolve(true);
            });
            socket.once('error', () => {
                socket.destroy();
                resolve(false);
            });
            socket.once('timeout', () => {
                socket.destroy();
                resolve(false);
            });
            socket.connect(port, host);
        });
    }

    private handleMessage(data: string): void {
        try {
            const message = JSON.parse(data);
            const { type, payload } = message;

            switch (type) {
                case 'STATE_SNAPSHOT': {
                    const expectedPath = this.getWorkspacePath();
                    if (expectedPath && payload?.project?.rootPath &&
                        !isSameProject(payload.project.rootPath, expectedPath)) {
                        log(
                            `STATE_SNAPSHOT project mismatch: expected ${expectedPath}, got ${payload.project.rootPath}. Disconnecting.`
                        );
                        const daemonJsonPath = path.join(expectedPath, '.moe', 'daemon.json');
                        try { fs.unlinkSync(daemonJsonPath); } catch { /* ignore */ }
                        this.disconnect({ manual: false });
                        break;
                    }
                    this.state = payload;
                    // ACCOUNTS_UPDATED only follows a rotation change, so a fresh connect
                    // learns the rotation from here (JetBrains MoeJson.parseState does too).
                    this.rotation = isRotationView(payload?.accountRotation) ? payload.accountRotation : undefined;
                    if (!this.stateReady) {
                        this.stateReady = true;
                        this.stateReadyResolve?.();
                    }
                    this._onStateChanged.fire(payload);
                    this._onAccountsChanged.fire(this.rotation);
                    break;
                }

                case 'TASK_UPDATED':
                case 'TASK_CREATED':
                    this._onTaskUpdated.fire(payload);
                    if (this.state) {
                        if (payload.status === 'ARCHIVED') {
                            // STATE_SNAPSHOT strips ARCHIVED tasks; mirror that here so an
                            // archived task does not linger in the cache (see TASK_DELETED).
                            this.state.tasks = this.state.tasks.filter(t => t.id !== payload.id);
                        } else {
                            const idx = this.state.tasks.findIndex(t => t.id === payload.id);
                            if (idx >= 0) {
                                this.state.tasks[idx] = payload;
                            } else {
                                this.state.tasks.push(payload);
                            }
                        }
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'TASK_DELETED':
                    this._onTaskDeleted.fire(payload);
                    if (this.state) {
                        this.state.tasks = this.state.tasks.filter(t => t.id !== payload.id);
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'EPIC_CREATED':
                case 'EPIC_UPDATED':
                    this._onEpicUpdated.fire(payload);
                    if (this.state) {
                        const idx = this.state.epics.findIndex(e => e.id === payload.id);
                        if (payload?.status === 'ARCHIVED') {
                            // STATE_SNAPSHOT leaves archived epics out; an archive echo must not keep one on the board.
                            if (idx >= 0) { this.state.epics.splice(idx, 1); }
                        } else if (idx >= 0) {
                            this.state.epics[idx] = payload;
                        } else {
                            this.state.epics.push(payload);
                        }
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'EPIC_DELETED':
                    if (this.state) {
                        this.state.epics = this.state.epics.filter(e => e.id !== payload.id);
                        this.state.tasks = this.state.tasks.filter(t => t.epicId !== payload.id);
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'WORKER_CREATED':
                case 'WORKER_UPDATED':
                    if (this.state) {
                        const idx = this.state.workers.findIndex(w => w.id === payload.id);
                        if (idx >= 0) {
                            // A heartbeat only bumps lastActivityAt: keep the cache current, but do not
                            // hand the whole board to every listener (board webview, trees, open panels).
                            const heartbeatOnly = sameWorkerIgnoringHeartbeat(this.state.workers[idx], payload);
                            this.state.workers[idx] = payload;
                            if (heartbeatOnly) { break; }
                        } else {
                            this.state.workers.push(payload);
                        }
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'WORKER_DELETED':
                    if (this.state) {
                        this.state.workers = this.state.workers.filter(w => w.id !== payload.id);
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'WORKER_DEREGISTERED': {
                    // The daemon's direct reply to DEREGISTER_WORKER. Cached state is
                    // untouched: the daemon's own worker broadcasts do that.
                    const workerId = payload?.workerId;
                    if (typeof workerId === 'string' && workerId.length > 0) {
                        this._onWorkerDeregistered.fire(workerId);
                    }
                    break;
                }

                case 'ACCOUNTS_UPDATED':
                    // JetBrains MoeMessageDispatcher parity: nothing before the first
                    // snapshot, and a malformed payload keeps the last good rotation.
                    if (!this.state || !isRotationView(payload)) { break; }
                    this.rotation = payload;
                    this._onAccountsChanged.fire(payload);
                    break;

                case 'ACCOUNT_ADDED':
                    // The daemon's direct reply to ADD_ACCOUNT; an ACCOUNTS_UPDATED follows it.
                    // Never touches the cached state.
                    if (isNonBlankString(payload?.accountId)) { this._onAccountAdded.fire(payload.accountId); }
                    break;

                case 'TEAM_CREATED':
                case 'TEAM_UPDATED':
                    if (this.state) {
                        const idx = this.state.teams.findIndex(tm => tm.id === payload.id);
                        if (idx >= 0) {
                            this.state.teams[idx] = payload;
                        } else {
                            this.state.teams.push(payload);
                        }
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'TEAM_DELETED':
                    if (this.state) {
                        this.state.teams = this.state.teams.filter(tm => tm.id !== payload.id);
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'PROPOSAL_CREATED':
                case 'PROPOSAL_UPDATED':
                    if (this.state) {
                        const idx = this.state.proposals.findIndex(p => p.id === payload.id);
                        if (idx >= 0) {
                            this.state.proposals[idx] = payload;
                        } else {
                            this.state.proposals.push(payload);
                        }
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'SETTINGS_UPDATED':
                    if (this.state) {
                        this.state.project = payload;
                        this._onStateChanged.fire(this.state);
                    }
                    break;

                case 'ACTIVITY_LOG': {
                    // The daemon answers GET_ACTIVITY_LOG in request order: a caller's reply goes to that caller only.
                    const reply = this.activityLogRequests.shift();
                    if (reply) { reply(payload); } else { this._onActivityLog.fire(payload); }
                    break;
                }

                case 'METRICS':
                    // Daemon emits a MetricsAggregate-shaped payload. Tolerate
                    // missing fields — consumers must already handle absence.
                    this._onMetrics.fire({
                        firstPassApprovalPct: payload?.firstPassApprovalPct,
                        avgWallClockMs: payload?.avgWallClockMs,
                        avgReopenCount: payload?.avgReopenCount,
                        totalCompleted: payload?.totalCompleted,
                        perEpic: Array.isArray(payload?.perEpic) ? payload.perEpic : []
                    });
                    break;

                case 'MESSAGE_CREATED':
                    this._onMessageCreated.fire(payload);
                    break;

                case 'CHANNEL_CREATED': {
                    // JetBrains MoeMessageDispatcher parity: replace by id (the latest payload,
                    // moved last), cache first, then tell listeners. No string id: a no-op.
                    const id = payload?.id;
                    if (typeof id !== 'string') { break; }
                    const state = this.state;
                    if (state) {
                        state.channels = (state.channels ?? []).filter(c => c.id !== id);
                        state.channels.push(payload);
                    }
                    this._onChannelCreated.fire(payload);
                    break;
                }

                case 'CHANNELS':
                    this._onChannelsReceived.fire(payload.channels);
                    break;

                case 'CHANNEL_DELETED': {
                    // JetBrains MoeMessageDispatcher parity. Cache first, then tell the chat
                    // view through the CHANNELS path (ChatViewProvider posts updateChannels).
                    // An unknown id, a malformed payload or no snapshot is a silent no-op.
                    const state = this.state;
                    const id = payload?.id;
                    if (!state?.channels || typeof id !== 'string') { break; }
                    const remaining = state.channels.filter(c => c.id !== id);
                    if (remaining.length === state.channels.length) { break; }
                    state.channels = remaining;
                    this._onChannelsReceived.fire(remaining);
                    break;
                }

                case 'MESSAGES':
                    this._onMessagesReceived.fire({ channel: payload.channel, messages: payload.messages });
                    break;

                case 'PINS':
                    this._onPinsReceived.fire({ channel: payload.channel, pins: payload.pins });
                    break;

                case 'PINS_UPDATED': {
                    // The daemon broadcasts this to every /ws client after each pin, unpin and toggle
                    // (chatStore), with the channel's full pin list; moe.chat_pin and moe.chat_unpin
                    // produce only this frame. Applied like PINS. A malformed frame (no payload object,
                    // a channel that is not a non-empty string, pins that is not an array) is a no-op.
                    const channel = payload?.channel;
                    const pins = payload?.pins;
                    if (typeof channel !== 'string' || channel.length === 0 || !Array.isArray(pins)) { break; }
                    this._onPinsReceived.fire({ channel, pins });
                    break;
                }

                case 'PIN_CREATED':
                    this._onPinCreated.fire({ channel: payload.channel, pin: payload.pin });
                    break;

                case 'PIN_REMOVED':
                    this._onPinRemoved.fire({ channel: payload.channel, messageId: payload.messageId });
                    break;

                case 'PIN_TOGGLED':
                    this._onPinToggled.fire({ channel: payload.channel, pin: payload.pin });
                    break;

                case 'DECISIONS':
                    this._onDecisionsReceived.fire(payload.decisions ?? []);
                    if (this.state) {
                        this.state.decisions = payload.decisions ?? [];
                    }
                    break;

                case 'DECISION_PROPOSED':
                    this._onDecisionProposed.fire(payload);
                    if (this.state) {
                        if (!this.state.decisions) { this.state.decisions = []; }
                        this.state.decisions.push(payload);
                    }
                    break;

                case 'DECISION_RESOLVED':
                    this._onDecisionResolved.fire(payload);
                    if (this.state) {
                        if (!this.state.decisions) { this.state.decisions = []; }
                        const idx = this.state.decisions.findIndex(d => d.id === payload.id);
                        if (idx >= 0) {
                            this.state.decisions[idx] = payload;
                        }
                    }
                    break;

                case 'MESSAGE_SENT':
                    // Confirmation of sent message — no action needed, MESSAGE_CREATED broadcast handles UI
                    break;

                case 'ARCHIVE_DONE_RESULT':
                    log(`Archived ${payload?.archived ?? 0} done tasks`);
                    break;

                case 'EXECUTION_READINESS': {
                    const readiness = parseExecutionReadiness(payload);
                    this.settleReadiness(readiness ? { answered: readiness } : { failed: 'MALFORMED' });
                    break;
                }

                case 'ERROR': {
                    log(`Daemon error: ${message.message ?? payload?.message ?? 'unknown'}`);
                    // A readiness failure answers the launcher, which shows its own message, never the generic error UI.
                    if (isPlainObject(message) && isReadinessError(message)) {
                        this.settleReadiness({ failed: 'DAEMON_ERROR' });
                        break;
                    }
                    // The daemon puts operation/code/codeName at the TOP level;
                    // the nested payload lookup is the older shape and stays on
                    // as the fallback. Reading only the nested one is why a
                    // stale-approval refusal used to arrive uncorrelated.
                    const code = message.code ?? payload?.code;
                    const codeName = message.codeName ?? payload?.codeName;
                    const context = allowlistedErrorContext(message.context ?? payload?.context);
                    const operation = message.operation ?? payload?.operation;
                    const text = message.message ?? payload?.message ?? 'Unknown error';
                    if (operation === 'GET_ACTIVITY_LOG') { this.activityLogRequests.shift()?.(undefined); }
                    this._onError.fire({
                        operation,
                        message: text,
                        ...(typeof code === 'number' && Number.isFinite(code) && { code }),
                        ...(typeof codeName === 'string' && codeName.length > 0 && { codeName }),
                        ...(context && { context }),
                    });
                    const notice = daemonErrorNotice(operation, String(text));
                    if (notice) { vscode.window.showErrorMessage(notice); }
                    break;
                }

                case 'DAEMON_SHUTTING_DOWN':
                    // Sent on every shutdown, crashes included: the supervisor may restart the daemon, on another port.
                    log('Daemon is shutting down; waiting for it to come back');
                    this.awaitingDaemonRestart = true;
                    this.disconnect({ manual: false });
                    break;

                case 'PONG':
                    break;

                default:
                    log(`Unknown message type: ${type}`);
            }
        } catch (err) {
            log(`Failed to parse message: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private requestState(): void {
        this.sendMessage('GET_STATE');
    }

    /**
     * connect() awaits startup and the /health identity probe before opening /ws.
     * Manual disconnect() or dispose() during those awaits cancels the attempt.
     * A later connect() clears manualDisconnect, so the latest call wins;
     * a disposed client never reconnects.
     */
    private connectCancelled(): boolean {
        return this.disposed || this.manualDisconnect;
    }

    private setConnectionState(state: ConnectionState): void {
        this._connectionState = state;
        // No readiness or activity-log request outlives its socket: close, disconnect() and dispose() all land here.
        if (state === 'disconnected') {
            this.settleReadiness({ failed: 'DISCONNECTED' });
            this.activityLogRequests.length = 0;
        }
        this._onConnectionChanged.fire(state);
    }

    private startPingInterval(): void {
        // Clear any prior interval so a re-entrant start can't orphan a 30s timer.
        this.stopPingInterval();
        this.pingInterval = setInterval(() => {
            this.sendMessage('PING');
        }, 30000);
    }

    private stopPingInterval(): void {
        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = undefined;
        }
    }

    private scheduleReconnect(): void {
        if (this.manualDisconnect) {
            log('Reconnect suppressed after manual disconnect');
            return;
        }
        if (this.reconnectTimeout) {
            log('Reconnect already scheduled');
            return;
        }

        const config = vscode.workspace.getConfiguration('moe');
        if (!config.get<boolean>('autoConnect', true)) {
            return;
        }

        this.reconnectAttempts++;
        if (this.reconnectAttempts > this.maxReconnectAttempts) {
            // Ask once per budget: a failed attempt can land here twice, from its own failure path and the timer's catch.
            if (this.reconnectAttempts > this.maxReconnectAttempts + 1) {
                return;
            }
            log(`Max reconnect attempts (${this.maxReconnectAttempts}) exhausted`);
            // Still waiting out DAEMON_SHUTTING_DOWN: a daemon that stays down was most likely stopped on purpose, so say
            // that rather than report a failure (JetBrains parity). Reconnect, like moe.connect, may start a daemon.
            const ask = this.awaitingDaemonRestart
                ? vscode.window.showWarningMessage('The Moe daemon shut down and did not come back.', 'Reconnect')
                : vscode.window.showErrorMessage(`Moe daemon connection failed after ${this.maxReconnectAttempts} retries.`, 'Reconnect');
            this.setConnectionState('disconnected');
            ask.then((action) => {
                if (action === 'Reconnect') {
                    this.reconnectAttempts = 0;
                    this.connect().catch((err) => {
                        log(`Manual reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
                        this.setConnectionState('disconnected');
                    });
                }
            });
            return;
        }

        const attempt = this.reconnectAttempts;
        // Bounded backoff (5 s, 10 s, 20 s, then 30 s): a supervised daemon restart can take up to 30 s.
        const delay = Math.min(this.reconnectDelayMs * 2 ** (attempt - 1), this.maxReconnectDelayMs);
        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = undefined;
            this.openConnection().catch((err) => {
                log(`Reconnect attempt ${attempt} failed: ${err instanceof Error ? err.message : String(err)}`);
                this.setConnectionState('disconnected');
                this.scheduleReconnect();
            });
        }, delay);
    }

    private cancelReconnect(): void {
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = undefined;
        }
    }

    dispose(): void {
        this.disposed = true;
        this.disconnect();
        this._onStateChanged.dispose();
        this._onConnectionChanged.dispose();
        this._onTaskUpdated.dispose();
        this._onEpicUpdated.dispose();
        this._onTaskDeleted.dispose();
        this._onActivityLog.dispose();
        this._onMessageCreated.dispose();
        this._onChannelCreated.dispose();
        this._onChannelsReceived.dispose();
        this._onMessagesReceived.dispose();
        this._onPinsReceived.dispose();
        this._onPinCreated.dispose();
        this._onPinRemoved.dispose();
        this._onPinToggled.dispose();
        this._onDecisionsReceived.dispose();
        this._onDecisionProposed.dispose();
        this._onDecisionResolved.dispose();
        this._onError.dispose();
        this._onMetrics.dispose();
        this._onWorkerDeregistered.dispose();
        this._onAccountsChanged.dispose();
        this._onAccountAdded.dispose();
    }
}
