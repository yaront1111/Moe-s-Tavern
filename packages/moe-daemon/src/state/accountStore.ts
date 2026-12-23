// =============================================================================
// Account store — isolated Claude and Codex subscription pools
// =============================================================================
//
// The registry (accounts/registry.ts) is the machine's account list; this
// module adds what the daemon learns at run time: usage per account, which
// account is active, and which seat runs on which account. Usage comes from
// each CLI's own reports (moe.report_account_usage) and is kept next to
// the registry in <provider>-usage/<id>.json, so every project's daemon on the
// machine sees the same numbers.
//
// Claude keeps the active account while eligible. Codex uses the first
// eligible account in registry order so a change of preference takes effect
// at the next launch. Eligibility requires a subscription, no usage window at or past
// switchAtPercent (default 90), no blocking status and no pending refusal. A
// spent account comes back on its own when its window resets.
//
// A running worker moves at a step boundary: complete_step and start_step ask
// accountSwitchFor() and tell the worker to end its session, and the
// wrapper's relaunch of the held task leases again. An interactive seat between
// tasks moves at submit_plan or chat_wait when its session runs the
// moe-account-switch mod (scripts/mods/), which marks those calls
// (ACCEPTS_ACCOUNT_SWITCH) and exits claude when the turn ends, so the
// wrapper's loop relaunches it. Everyone else moves at their next launch.
//
// The daemon never runs claude and never opens a file inside a Claude config
// directory, nor inside a CODEX_HOME. It passes directory paths to the wrapper
// and reads only registry and usage data. It does not run codex itself either:
// while every Codex account is spent, the account watch starts this build's
// accounts CLI (`accounts refresh <id>`), which asks codex for the usage.

import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import type { StateManager } from './StateManager.js';
import type { AccountRotationView, AccountView, ModelProvider } from '../types/schema.js';
import { logger } from '../util/logger.js';
import {
  DEFAULT_SWITCH_AT_PERCENT,
  accountConfigDir,
  accountProvider,
  providerFile,
  accountUsageFile,
  readRegistry,
  recordSignIn,
  registryFilePath,
  RegistryError,
  writeJsonAtomic,
  type Registry,
  type RegistryAccount,
} from '../accounts/registry.js';
import {
  blockedUntilMs,
  hitLimit,
  liveWindows,
  mergeSample,
  peakPercent,
  validateUsage,
  type AccountUsage,
  type ParsedWindow,
} from '../accounts/usageWindows.js';
import { hasVmToken } from '../accounts/vmTokens.js';

/**
 * An account view plus whether the account has a VM token (an lstat: the
 * daemon never opens the token file). Always a boolean, since a missing flag
 * means an older daemon. The M07 integration folds vmToken into AccountView
 * once WT-19's types/schema.ts change lands.
 */
export interface AccountViewWithVmToken extends AccountView {
  vmToken: boolean;
}

/** The `accounts` CLI next to this build (dist/accounts/cli.js); the IDE runs sign-in through it. */
const CLI_SCRIPT = fileURLToPath(new URL('../accounts/cli.js', import.meta.url));
const WATCH_INTERVAL_MS = 2_000;
/** Each account of a spent Codex pool is measured again this often. */
const CODEX_REMEASURE_MS = 600_000;
const CODEX_MEASURE_TIMEOUT_MS = 90_000;
/** Codex has 8 s to answer; the rest is for starting processes on a busy machine. */
const CODEX_TREE_TIMEOUT_MS = 45_000;

export type AccountLease =
  | { rotation: false; provider?: ModelProvider; reason: string | null }
  | {
      rotation: true;
      provider?: ModelProvider;
      accountId: string;
      label: string;
      configDir: string;
      peakPercent: number | null;
      switchAtPercent: number;
    }
  | { rotation: true; provider?: ModelProvider; accountId: null; retryAt: string; retryInSec: number; switchAtPercent: number; needsSignIn?: boolean };

export interface AccountReport {
  workerId?: string;
  accountId: string;
  windows: Record<string, ParsedWindow>;
  refused: boolean;
  /** A wrapper probe found the account no longer signed in ("signed_out") or not on a subscription ("other"). */
  signIn?: 'signed_out' | 'other';
}

export interface AccountReportResult {
  recorded: boolean;
  blockedUntil: string | null;
  peakPercent: number | null;
}

export interface AccountSwitch {
  provider?: ModelProvider;
  from: string;
  fromLabel: string;
  to: string;
  toLabel: string;
  fromPeakPercent: number | null;
  switchAtPercent: number;
  reason: 'usage' | 'limit' | 'signed_out' | 'removed';
}

interface RegistryRead {
  registry: Registry | null;
  error: string | null;
}

interface Fleet {
  registries: Map<string, { key: string; value: RegistryRead }>;
  usage: Map<string, { key: string; value: AccountUsage | null }>;
  /** The account launches stick to while it is eligible. */
  active: Partial<Record<ModelProvider, string>>;
  /** The "every account is spent" alert was posted this episode. */
  alerted: Set<ModelProvider>;
  /**
   * Account each seat's current launch runs on: leased by this daemon process,
   * or learned back from the seat's own usage report after a restart. Drives
   * every in-session switch.
   */
  leases: Map<string, string>;
  lastViewKey: string | null;
}

const fleets = new WeakMap<StateManager, Fleet>();

function fleetOf(state: StateManager): Fleet {
  let fleet = fleets.get(state);
  if (!fleet) {
    fleet = { registries: new Map(), usage: new Map(), active: {}, alerted: new Set(), leases: new Map(), lastViewKey: null };
    fleets.set(state, fleet);
  }
  return fleet;
}

/** A lease counts only while its seat's record exists and is not DEAD: a gone seat runs no launch to switch. */
function holdsSeat(state: StateManager, workerId: string): boolean {
  const worker = state.getWorker(workerId);
  return !!worker && worker.status !== 'DEAD';
}

/**
 * Drop a seat's lease when it is marked DEAD (workerLifecycle.deregisterWorker: moe.deregister_worker or the
 * reload-hold expiry) or deregisters into a hot reload's hold: its claude session is over, and the wrapper leases
 * again before it launches the next one.
 */
export function forgetAccountLease(state: StateManager, workerId: string): void {
  fleets.get(state)?.leases.delete(workerId);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Changes whenever the file is replaced (every write is a rename) or edited in place. */
function statKey(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

function loadRegistry(fleet: Fleet, base: string, provider: ModelProvider = 'claude'): RegistryRead {
  const file = providerFile(base, provider);
  const key = `${file}|${statKey(file)}`;
  const cached = fleet.registries.get(file);
  if (cached?.key === key) return cached.value;
  let value: RegistryRead;
  try {
    value = { registry: readRegistry(base, provider), error: null };
  } catch (error) {
    value = { registry: null, error: (error as Error).message };
    // An I/O failure (EACCES, EBUSY, EMFILE, EIO) clears without changing the
    // file's inode, mtime or size, so a cached one would keep rotation off until
    // the list is rewritten. Report it for this call; the next call reads again.
    // A content error (bad JSON, failed validation) stays cached.
    if (error instanceof RegistryError && error.readFailed) return value;
  }
  fleet.registries.set(file, { key, value });
  return value;
}

/** A usage file that exists but could not be read (`unreadable` is the errno code). It says nothing about the content, so it is never cached. */
interface UnreadableUsage {
  unreadable: string;
}

function isUnreadable(read: AccountUsage | null | UnreadableUsage): read is UnreadableUsage {
  return read !== null && 'unreadable' in read;
}

function readUsage(usageFile: string, id: string): AccountUsage | null | UnreadableUsage {
  let text: string;
  try {
    text = fs.readFileSync(usageFile, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? null : { unreadable: code ?? 'UNKNOWN' };
  }
  try {
    return validateUsage(JSON.parse(text), id);
  } catch {
    return null;
  }
}

/** The usage of the account; while its file cannot be read, the last good sample (null when there is none), read again on the next call. */
function loadUsage(fleet: Fleet, registryFile: string, id: string): AccountUsage | null {
  const usageFile = accountUsageFile(registryFile, id);
  const key = statKey(usageFile);
  const cached = fleet.usage.get(usageFile);
  if (cached?.key === key) return cached.value;
  const value = key === 'missing' ? null : readUsage(usageFile, id);
  if (isUnreadable(value)) return cached?.value ?? null;
  fleet.usage.set(usageFile, { key, value });
  return value;
}

function usageBlockedUntil(fleet: Fleet, file: string, account: RegistryAccount, threshold: number, nowMs: number): number | null {
  const usage = loadUsage(fleet, file, account.id);
  return usage ? blockedUntilMs(usage, threshold, nowMs) : null;
}

function isEligible(fleet: Fleet, file: string, account: RegistryAccount, threshold: number, nowMs: number): boolean {
  return account.signIn === 'subscription' && usageBlockedUntil(fleet, file, account, threshold, nowMs) === null;
}

/** The account the next lease picks: the active one while eligible, else the first eligible in fill order. */
function choose(fleet: Fleet, file: string, registry: Registry, nowMs: number, provider: ModelProvider): string | null {
  const eligible = (account: RegistryAccount) => isEligible(fleet, file, account, registry.switchAtPercent, nowMs);
  // Codex follows operator order on each new launch, so Move up can switch the next seat.
  const active = provider === 'codex' ? undefined : registry.accounts.find((account) => account.id === fleet.active[provider]);
  if (active && eligible(active)) return active.id;
  return registry.accounts.find(eligible)?.id ?? null;
}

// One switch percentage in the existing settings. A broken provider registry never supplies
// accounts to the other provider. Codex has a separate list even on older Claude-only machines.
function pool(fleet: Fleet, file: string, provider: ModelProvider): RegistryRead {
  const base = loadRegistry(fleet, file);
  if (provider === 'claude') return base;
  const codex = loadRegistry(fleet, file, provider);
  if (!codex.registry) return codex;
  return { registry: { ...codex.registry, switchAtPercent: base.registry?.switchAtPercent ?? DEFAULT_SWITCH_AT_PERCENT }, error: null };
}

export function accountPoolSpent(state: StateManager, provider: ModelProvider): boolean {
  const fleet = fleetOf(state);
  const file = registryFilePath();
  const { registry, error } = pool(fleet, file, provider);
  if (!registry?.accounts.length) return provider === 'codex' && error !== null;
  return (provider === 'codex' || registry.accounts.some(account => account.signIn === 'subscription'))
    && choose(fleet, file, registry, Date.now(), provider) === null;
}

export function accountRotationView(state: StateManager, nowMs: number = Date.now()): AccountRotationView & { accounts: AccountViewWithVmToken[] } {
  const fleet = fleetOf(state);
  const file = registryFilePath();
  const { registry, error } = pool(fleet, file, 'claude');
  const codex = pool(fleet, file, 'codex');
  const threshold = registry?.switchAtPercent ?? DEFAULT_SWITCH_AT_PERCENT;
  const next = new Set([
    registry && choose(fleet, file, registry, nowMs, 'claude'),
    codex.registry && choose(fleet, file, codex.registry, nowMs, 'codex'),
  ]);
  const seats = new Map<string, string[]>();
  for (const worker of state.workers.values()) {
    if (worker.status === 'DEAD' || !worker.accountId) continue;
    seats.set(worker.accountId, [...(seats.get(worker.accountId) ?? []), worker.id]);
  }
  return {
    registryFile: file,
    supportsCodex: true,
    switchAtPercent: threshold,
    error: error ?? codex.error,
    cli: { node: process.execPath, script: CLI_SCRIPT },
    accounts: [...(registry?.accounts ?? []), ...(codex.registry?.accounts ?? [])].map((account): AccountViewWithVmToken => {
      const provider = accountProvider(account.id);
      const usage = loadUsage(fleet, file, account.id);
      const until = usage ? blockedUntilMs(usage, threshold, nowMs) : null;
      return {
        id: account.id,
        ...(provider === 'codex' ? { provider } : {}),
        label: account.label,
        signIn: account.signIn,
        signInCheckedAt: account.signInCheckedAt,
        windows: usage ? liveWindows(usage, nowMs) : {},
        peakPercent: usage ? peakPercent(usage, nowMs) : null,
        blockedUntil: until === null ? null : iso(until),
        active: next.has(account.id),
        seats: (seats.get(account.id) ?? []).sort(),
        vmToken: provider === 'claude' && hasVmToken(file, account.id),
      };
    }),
  };
}

/**
 * Broadcast ACCOUNTS_UPDATED when the view changed since the last broadcast.
 * Every change source funnels through here: this daemon's leases and reports,
 * the IDE's edits, the CLI's sign-ins, other projects' daemons writing usage,
 * and a window resetting with time (the watch timer).
 */
export function refreshAccounts(state: StateManager, nowMs: number = Date.now()): void {
  const fleet = fleetOf(state);
  const view = accountRotationView(state, nowMs);
  const key = JSON.stringify(view);
  if (key === fleet.lastViewKey) return;
  fleet.lastViewKey = key;
  state.emit({ type: 'ACCOUNTS_UPDATED', payload: view });
}

/** Runs this build's accounts CLI with these arguments; rejects unless it exits 0. */
type AccountsCli = (argv: string[]) => Promise<unknown>;

const execFileAsync = promisify(execFile);
/**
 * The default AccountsCli; its test passes another `script`. On Windows a codex.cmd
 * that hangs outlives the helper that asked it, so a run that takes too long is ended
 * with everything below it, before the CLI's own 60 s limit cuts that tree apart.
 */
export function spawnAccountsCli(argv: string[], script: string = CLI_SCRIPT): Promise<unknown> {
  const run = execFileAsync(process.execPath, [script, ...argv], { windowsHide: true, timeout: CODEX_MEASURE_TIMEOUT_MS });
  if (process.platform !== 'win32') return run;
  const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  const timer = setTimeout(() => {
    execFile(taskkill, ['/PID', String(run.child.pid), '/T', '/F'], { windowsHide: true }, () => { /* the timeout above is the backstop */ });
  }, CODEX_TREE_TIMEOUT_MS);
  return run.finally(() => clearTimeout(timer));
}

/**
 * The accounts of a spent Codex pool that are due for a new measurement. Launchers
 * measure only after a launch, and a spent pool launches nothing, so an early reset
 * would stay unseen. The stored reading's age keeps the machine's daemons from
 * repeating each other's work; `tried` holds back this daemon's failed attempts.
 */
function dueCodexAccounts(state: StateManager, tried: Map<string, number>, nowMs: number): string[] {
  const fleet = fleetOf(state);
  const file = registryFilePath();
  const { registry } = pool(fleet, file, 'codex');
  if (!registry || choose(fleet, file, registry, nowMs, 'codex') !== null) return [];
  const recent = (ms: number | undefined) => ms !== undefined && nowMs - ms < CODEX_REMEASURE_MS;
  return registry.accounts
    .filter(({ id, signIn }) => signIn === 'subscription' && !recent(tried.get(id))
      && !recent(Date.parse(loadUsage(fleet, file, id)?.updatedAt ?? '')))
    .map(({ id }) => id);
}

/** A success needs no follow-up: the next tick sees the new usage file, and a parked seat soon leases again. */
async function remeasureCodex(state: StateManager, accountId: string, cli: AccountsCli): Promise<void> {
  try {
    await cli(['refresh', accountId, '--accounts-file', registryFilePath(), '--protected-project', state.projectPath]);
  } catch (error) {
    const { stderr, code, signal } = error as { stderr?: string; code?: string | number | null; signal?: string | null };
    logger.warn({ accountId, reason: stderr?.trim() || `the accounts CLI did not finish (${code ?? signal})` }, 'Codex usage was not measured again');
  }
}

/** Watch the registry, the usage files and the clock, and re-measure a spent Codex pool; returns the stop function. */
export function startAccountWatch(state: StateManager, intervalMs: number = WATCH_INTERVAL_MS, cli: AccountsCli = spawnAccountsCli): () => void {
  fleetOf(state).lastViewKey = JSON.stringify(accountRotationView(state));
  const tried = new Map<string, number>();
  const timer = setInterval(() => {
    try {
      refreshAccounts(state);
      const nowMs = Date.now();
      for (const id of dueCodexAccounts(state, tried, nowMs)) {
        tried.set(id, nowMs);
        void remeasureCodex(state, id, cli);
      }
    } catch (error) {
      logger.warn({ error }, 'Account watch tick failed');
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Forget the cached registry, so the next read sees a write this process just made. */
export function invalidateAccountRegistry(state: StateManager): void {
  fleetOf(state).registries.clear();
}

async function postGovernors(state: StateManager, message: string): Promise<void> {
  try {
    await state.postToRoleChannel('governors', message);
  } catch {
    /* best-effort */
  }
}

function labelOf(registry: Registry, id: string): string {
  const account = registry.accounts.find((entry) => entry.id === id);
  return account && account.label !== id ? `${account.label} (${id})` : id;
}

function switchReason(fleet: Fleet, file: string, registry: Registry, id: string, nowMs: number): AccountSwitch['reason'] {
  const account = registry.accounts.find((entry) => entry.id === id);
  if (!account) return 'removed';
  if (account.signIn !== 'subscription') return 'signed_out';
  const usage = loadUsage(fleet, file, id);
  return usage && hitLimit(usage, nowMs) ? 'limit' : 'usage';
}

async function settleLease(state: StateManager, fleet: Fleet, workerId: string, accountId: string | null, nowMs: number): Promise<void> {
  if (accountId === null) fleet.leases.delete(workerId);
  else fleet.leases.set(workerId, accountId);
  // Every lease call is the seat's presence, whatever it returns: a wrapper in
  // MOE_ACCOUNT_WAIT runs no CLI and no heartbeat sidecar, so its lease polls are
  // all it has. Without them the REVIEW self-heal released a waiting QA seat's row
  // (2026-11-03). accountId is still written only when it changes; touchWorker
  // creates no record and never refreshes a DEAD one.
  const changed = (state.getWorker(workerId)?.accountId ?? null) !== accountId;
  await state.touchWorker(workerId, changed ? { accountId } : {});
  refreshAccounts(state, nowMs);
}

/**
 * Pick the account this seat's next host launch runs under. rotation:false
 * means the provider is unconfigured or Claude rotation is unavailable.
 * A null accountId means wait for capacity or a configured Codex login.
 */
export async function leaseAccount(state: StateManager, workerId: string, nowMs: number = Date.now(), provider: ModelProvider = 'claude'): Promise<AccountLease> {
  const fleet = fleetOf(state);
  const file = registryFilePath();
  const { registry, error } = pool(fleet, file, provider);
  const name = provider === 'codex' ? 'Codex' : 'Claude';
  // Leave legacy Claude replies untouched. Codex launchers require confirmation even when unconfigured.
  const identity = provider === 'codex' ? { provider } : {};
  // Once configured, a Codex seat may never silently use the operator's personal login.
  if (provider === 'codex' && (error || (registry?.accounts.length && !registry.accounts.some(a => a.signIn === 'subscription')))) {
    await settleLease(state, fleet, workerId, null, nowMs);
    return { ...identity, rotation: true, accountId: null, retryAt: iso(nowMs + 30_000), retryInSec: 30,
      switchAtPercent: registry?.switchAtPercent ?? DEFAULT_SWITCH_AT_PERCENT, needsSignIn: true };
  }
  if (error !== null) {
    await settleLease(state, fleet, workerId, null, nowMs);
    return { rotation: false, reason: `the Claude account list cannot be used (${error})` };
  }
  if (!registry || registry.accounts.length === 0) {
    await settleLease(state, fleet, workerId, null, nowMs);
    return { ...identity, rotation: false, reason: null };
  }
  const threshold = registry.switchAtPercent;
  const signedIn = registry.accounts.filter((account) => account.signIn === 'subscription');
  if (signedIn.length === 0) {
    await settleLease(state, fleet, workerId, null, nowMs);
    return {
      rotation: false,
      reason: `none of the ${registry.accounts.length} Claude accounts is signed in with a subscription (Moe tool window > Accounts > Sign in)`,
    };
  }

  const chosen = choose(fleet, file, registry, nowMs, provider);
  if (chosen === null) {
    const retryAtMs = Math.min(...signedIn.map((account) => usageBlockedUntil(fleet, file, account, threshold, nowMs) ?? nowMs));
    const retryAt = iso(retryAtMs);
    const retryInSec = Math.max(1, Math.ceil((retryAtMs - nowMs) / 1000));
    delete fleet.active[provider];
    if (!fleet.alerted.has(provider)) {
      fleet.alerted.add(provider);
      const ids = signedIn.map((account) => account.id);
      state.appendActivity('ACCOUNTS_EXHAUSTED', { workerId, accounts: ids, retryAt, switchAtPercent: threshold });
      await postGovernors(state, `⏸️ Every signed-in ${name} account (${ids.map((id) => labelOf(registry, id)).join(', ')}) is at its usage limit (switch at ${threshold}%). ${name} seats wait until ${retryAt}.`);
    }
    await settleLease(state, fleet, workerId, null, nowMs);
    return { ...identity, rotation: true, accountId: null, retryAt, retryInSec, switchAtPercent: threshold };
  }

  fleet.alerted.delete(provider);
  const previous = fleet.active[provider];
  fleet.active[provider] = chosen;
  if (previous && previous !== chosen && !registry.accounts.some(a => a.id === previous && isEligible(fleet, file, a, threshold, nowMs))) {
    const fromUsage = loadUsage(fleet, file, previous);
    const fromPeak = fromUsage ? peakPercent(fromUsage, nowMs) : null;
    const reason = switchReason(fleet, file, registry, previous, nowMs);
    state.appendActivity('ACCOUNT_SWITCHED', { workerId, from: previous, to: chosen, fromPeakPercent: fromPeak, switchAtPercent: threshold, reason });
    await postGovernors(state, `🔁 ${name} seats move from ${labelOf(registry, previous)} to ${labelOf(registry, chosen)}: ${
      reason === 'usage' ? `${previous} reached ${fromPeak ?? '?'}% (switch at ${threshold}%)`
        : reason === 'limit' ? `${previous} hit its usage limit`
          : reason === 'signed_out' ? `${previous} is no longer signed in with a subscription`
            : `${previous} was removed`
    }.`);
  }
  const account = registry.accounts.find((entry) => entry.id === chosen)!;
  const usage = loadUsage(fleet, file, chosen);
  await settleLease(state, fleet, workerId, chosen, nowMs);
  return {
    rotation: true,
    ...identity,
    accountId: chosen,
    label: account.label,
    configDir: accountConfigDir(file, chosen),
    peakPercent: usage ? peakPercent(usage, nowMs) : null,
    switchAtPercent: threshold,
  };
}

/** Merge one usage report (and an optional sign-in finding) into the account. Unknown ids are ignored, never created. */
export async function recordAccountReport(state: StateManager, report: AccountReport, nowMs: number = Date.now()): Promise<AccountReportResult> {
  const fleet = fleetOf(state);
  const file = registryFilePath();
  const provider = accountProvider(report.accountId);
  const { registry } = pool(fleet, file, provider);
  const account = registry?.accounts.find((entry) => entry.id === report.accountId);
  if (!registry || !account) return { recorded: false, blockedUntil: null, peakPercent: null };
  const threshold = registry.switchAtPercent;
  let recorded = false;

  if (report.signIn !== undefined && report.signIn !== account.signIn) {
    recordSignIn(file, account.id, report.signIn, nowMs);
    fleet.registries.clear();
    recorded = true;
    state.appendActivity('ACCOUNT_SIGNED_OUT', { accountId: account.id, state: report.signIn, workerId: report.workerId ?? null });
    const subscription = provider === 'codex' ? 'ChatGPT' : 'Claude';
    await postGovernors(state, `🔑 ${provider === 'codex' ? 'Codex' : 'Claude'} account ${labelOf(registry, account.id)} is ${
      report.signIn === 'other' ? `no longer signed in with a ${subscription} subscription` : 'signed out'
    }. Sign it in again in the Moe tool window (Accounts); seats use the next account meanwhile.`);
  }

  const merged = mergeReportUsage(fleet, file, account.id, report, threshold, nowMs);
  const usage = merged.usage;
  recorded = recorded || merged.written;
  // A restart forgets every lease. The wrapper only reports the account its
  // running claude was launched under, so learn it back (after the merge, so
  // the one broadcast carries both). A live seat's lease is never replaced; one
  // held by a DEAD or unknown seat is ignored, so its report replaces it.
  if (report.workerId && !(fleet.leases.has(report.workerId) && holdsSeat(state, report.workerId))) {
    await settleLease(state, fleet, report.workerId, account.id, nowMs);
  }
  refreshAccounts(state, nowMs);
  const until = usage ? blockedUntilMs(usage, threshold, nowMs) : null;
  return { recorded, blockedUntil: until === null ? null : iso(until), peakPercent: usage ? peakPercent(usage, nowMs) : null };
}

/**
 * Merge a report into the account's usage file. Reads the file fresh, not from
 * the cache: another project's daemon may have written it a moment ago. While
 * the file cannot be read (an I/O error) nothing is merged or written: a merge
 * from an empty base would overwrite its stored windows and refusal. The reply
 * then reports the last good sample (null when there is none), and the next
 * report reads the file again.
 */
function mergeReportUsage(
  fleet: Fleet,
  registryFile: string,
  id: string,
  report: AccountReport,
  threshold: number,
  nowMs: number
): { usage: AccountUsage | null; written: boolean } {
  const usageFile = accountUsageFile(registryFile, id);
  const stored = readUsage(usageFile, id);
  if (isUnreadable(stored)) {
    logger.warn({ accountId: id, code: stored.unreadable }, 'Account usage file cannot be read; report not merged');
    return { usage: fleet.usage.get(usageFile)?.value ?? null, written: false };
  }
  const { usage, changed } = mergeSample(stored, id, { windows: report.windows, refused: report.refused }, threshold, nowMs);
  if (changed) {
    writeJsonAtomic(usageFile, usage);
    fleet.usage.delete(usageFile);
  }
  return { usage, written: changed };
}

/**
 * A switch is due when the seat's leased account is no longer eligible (spent,
 * refused, signed out or removed) and the next lease would pick another one.
 * Only a seat whose account this process knows counts: one it leased, or one
 * whose wrapper reported usage since a restart. A seat that never leased
 * (rotation off, another CLI) is never told to switch, and neither is one
 * whose record is gone or DEAD.
 */
export function accountSwitchFor(state: StateManager, workerId: string | undefined, nowMs: number = Date.now()): AccountSwitch | null {
  const fleet = fleets.get(state);
  const from = workerId && holdsSeat(state, workerId) ? fleet?.leases.get(workerId) : undefined;
  if (!fleet || !from) return null;
  const file = registryFilePath();
  const provider = accountProvider(from);
  const { registry } = pool(fleet, file, provider);
  if (!registry) return null;
  const threshold = registry.switchAtPercent;
  const current = registry.accounts.find((account) => account.id === from);
  if (current && isEligible(fleet, file, current, threshold, nowMs)) return null;
  const to = choose(fleet, file, registry, nowMs, provider);
  if (to === null || to === from) return null;
  const usage = loadUsage(fleet, file, from);
  return {
    from,
    ...(provider === 'codex' ? { provider } : {}),
    fromLabel: current?.label ?? from,
    to,
    toLabel: registry.accounts.find((account) => account.id === to)!.label,
    fromPeakPercent: usage ? peakPercent(usage, nowMs) : null,
    switchAtPercent: threshold,
    reason: switchReason(fleet, file, registry, from, nowMs),
  };
}

/** The first sentence of every ACCOUNT-SWITCH instruction. */
export function accountSwitchCause(change: AccountSwitch): string {
  const name = change.provider === 'codex' ? 'Codex' : 'Claude';
  switch (change.reason) {
    case 'usage':
      return `${name} account ${change.fromLabel} is at ${change.fromPeakPercent ?? '?'}% of its usage limit (Moe switches at ${change.switchAtPercent}%)`;
    case 'limit':
      return `${name} account ${change.fromLabel} hit its usage limit`;
    case 'signed_out':
      return `${name} account ${change.fromLabel} is no longer signed in with a subscription`;
    case 'removed':
      return `${name} account ${change.fromLabel} was removed from Moe's account list`;
  }
}

/**
 * The input the moe-account-switch mod adds to submit_plan, chat_wait and
 * claim_next_task. Only a session that ends itself and is relaunched by its
 * wrapper's loop can act on a switch between tasks; every other seat keeps its
 * account until its next launch, as before.
 */
export const ACCEPTS_ACCOUNT_SWITCH = {
  type: 'boolean',
  description: 'Set by Moe\'s moe-account-switch session mod, which ends this session when the reply carries accountSwitch. Never set it yourself.',
} as const;

/**
 * The switch for a seat between tasks: an architect after submit_plan or at
 * its next claim_next_task (a row it ended without one, e.g. archive_task), a
 * governor in chat_wait. A seat holding a task waits for its step boundary.
 */
export function idleSwitchFor(state: StateManager, workerId: string | undefined, nowMs: number = Date.now()): AccountSwitch | null {
  if (!workerId || state.getWorker(workerId)?.currentTaskId) return null;
  return accountSwitchFor(state, workerId, nowMs);
}

/** A tool reply's `accountSwitch`. The instruction starts with "ACCOUNT-SWITCH:", which the moe-account-switch mod keys on. */
export interface AccountSwitchReply {
  from: string;
  to: string;
  fromPeakPercent: number | null;
  switchAtPercent: number;
  reason: AccountSwitch['reason'];
  instruction: string;
}

/** `next` tells the seat what to do now, after the cause. */
export function accountSwitchReply(change: AccountSwitch, next: string): AccountSwitchReply {
  return {
    from: change.from,
    to: change.to,
    fromPeakPercent: change.fromPeakPercent,
    switchAtPercent: change.switchAtPercent,
    reason: change.reason,
    instruction: `ACCOUNT-SWITCH: ${accountSwitchCause(change)}. ${next}`,
  };
}
