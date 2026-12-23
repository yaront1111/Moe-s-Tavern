import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StateManager } from './StateManager.js';
import {
  accountRotationView,
  accountSwitchFor,
  invalidateAccountRegistry,
  leaseAccount,
  recordAccountReport,
  refreshAccounts,
  spawnAccountsCli,
  startAccountWatch,
} from './accountStore.js';
import { runAccountsCli } from '../accounts/cli.js';
import {
  accountConfigDir,
  accountUsageFile,
  addAccount,
  moveAccount,
  readRegistry,
  recordSignIn,
  registryFilePath,
  removeAccount,
  renameAccount,
  vmTokenFile,
} from '../accounts/registry.js';
import { parseUsageWindows } from '../accounts/usageWindows.js';
import { deregisterWorker, RELOAD_HOLD_EXPIRED_REASON } from './workerLifecycle.js';
import { removeVmToken, writeVmToken } from '../accounts/vmTokens.js';
import { logger } from '../util/logger.js';
import type { Project, Worker } from '../types/schema.js';

// What the daemon does with the machine's account list: which account each
// claude launch gets, when a seat must move, and what the IDE is shown.

/** Set by vitest.config.ts before any test file loads. */
const VITEST_ACCOUNTS_FILE = process.env.MOE_ACCOUNTS_FILE;

const T0 = Date.parse('2026-10-20T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 3_600_000;

let testDir: string;
let accountsFile: string;
let state: StateManager;
let posts: string[];
let activity: Array<{ event: string; payload: Record<string, unknown> }>;

function writeWorker(projectDir: string, id: string): void {
  const now = new Date().toISOString();
  const worker: Worker = {
    id, type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1', currentTaskId: null, status: 'IDLE',
    teamId: null, branch: 'main', modifiedFiles: [], startedAt: now, lastActivityAt: now, lastError: null, errorCount: 0,
  };
  fs.writeFileSync(path.join(projectDir, '.moe', 'workers', `${id}.json`), JSON.stringify(worker, null, 2));
}

async function newState(projectDir: string, workerIds: string[] = []): Promise<StateManager> {
  const moePath = path.join(projectDir, '.moe');
  for (const sub of ['epics', 'tasks', 'workers', 'proposals', 'teams', 'channels', 'messages']) {
    fs.mkdirSync(path.join(moePath, sub), { recursive: true });
  }
  const project: Partial<Project> = {
    id: 'proj-test', schemaVersion: 6, name: 'Test', rootPath: projectDir,
    globalRails: { techStack: [], forbiddenPatterns: [], requiredPatterns: [], formatting: '', testing: '', customRules: [] },
    settings: {
      approvalMode: 'TURBO', speedModeDelayMs: 2000, autoCreateBranch: false,
      branchPattern: '', commitPattern: '', agentCommand: 'claude', enableAgentTeams: false,
    } as Project['settings'],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
  for (const id of workerIds) writeWorker(projectDir, id);
  const loaded = new StateManager({ projectPath: projectDir });
  await loaded.load();
  vi.spyOn(loaded, 'postToRoleChannel').mockImplementation(async (_role, content) => {
    posts.push(content);
  });
  vi.spyOn(loaded, 'appendActivity').mockImplementation(((event: string, payload: Record<string, unknown>) => {
    activity.push({ event, payload });
  }) as StateManager['appendActivity']);
  return loaded;
}

/** acct-1 signed out, acct-2 and acct-3 on a subscription: the usual fixture. */
function threeAccounts(): void {
  addAccount(accountsFile, 'One');
  addAccount(accountsFile, 'Two');
  addAccount(accountsFile, 'Three');
  recordSignIn(accountsFile, 'acct-2', 'subscription', T0);
  recordSignIn(accountsFile, 'acct-3', 'subscription', T0);
}

function usage(percent: number, nowMs: number, resetInMs = 2 * HOUR) {
  return parseUsageWindows({ five_hour: { percent, resetsAt: Math.floor((nowMs + resetInMs) / 1000) } }, nowMs);
}

function report(accountId: string, windows: ReturnType<typeof usage>, nowMs: number, extra: { refused?: boolean; signIn?: 'signed_out' | 'other'; workerId?: string } = {}) {
  return recordAccountReport(state, { workerId: extra.workerId ?? 'w1', accountId, windows, refused: extra.refused ?? false, signIn: extra.signIn }, nowMs);
}

beforeEach(async () => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-account-store-'));
  accountsFile = path.join(testDir, 'machine', 'claude-accounts.json');
  process.env.MOE_ACCOUNTS_FILE = accountsFile;
  posts = [];
  activity = [];
  state = await newState(path.join(testDir, 'project'), ['w1', 'w2', 'w3']);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (VITEST_ACCOUNTS_FILE === undefined) delete process.env.MOE_ACCOUNTS_FILE;
  else process.env.MOE_ACCOUNTS_FILE = VITEST_ACCOUNTS_FILE;
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('test isolation', () => {
  it('points every test at a temp list, never at the developer\'s real one', () => {
    expect(VITEST_ACCOUNTS_FILE).toContain('moe-vitest-no-accounts');
    expect(registryFilePath()).toBe(path.resolve(accountsFile));
  });
});

describe('leaseAccount', () => {
  it('launches as before when there is no list, no account, or no signed-in account', async () => {
    expect(await leaseAccount(state, 'w1', T0)).toEqual({ rotation: false, reason: null });
    addAccount(accountsFile);
    addAccount(accountsFile);
    invalidateAccountRegistry(state);
    const lease = await leaseAccount(state, 'w1', T0);
    expect(lease).toMatchObject({ rotation: false });
    expect(lease.rotation === false && lease.reason).toContain('none of the 2 Claude accounts is signed in');
    expect(state.getWorker('w1')?.accountId ?? null).toBeNull();
  });

  it('launches as before, with the reason, when the list cannot be used', async () => {
    fs.mkdirSync(path.dirname(accountsFile), { recursive: true });
    fs.writeFileSync(accountsFile, JSON.stringify({ version: 1, accounts: [{ id: 'acct-1', token: 'x' }] }));
    const lease = await leaseAccount(state, 'w1', T0);
    expect(lease.rotation).toBe(false);
    expect(lease.rotation === false && lease.reason).toMatch(/cannot be used .*MOE_ACCOUNT_REGISTRY_INVALID/);
    expect(accountRotationView(state, T0).error).toContain('unknown key "token"');
  });

  it('fills the first signed-in account and sticks to it while it is eligible', async () => {
    threeAccounts();
    expect(await leaseAccount(state, 'w1', T0)).toEqual({
      rotation: true, accountId: 'acct-2', label: 'Two', configDir: accountConfigDir(accountsFile, 'acct-2'),
      peakPercent: null, switchAtPercent: 90,
    });
    moveAccount(accountsFile, 'acct-3', -1);
    recordSignIn(accountsFile, 'acct-1', 'subscription', T0);
    // acct-1 now comes first and acct-3 before acct-2, but the active account is still eligible.
    expect(await leaseAccount(state, 'w2', T0)).toMatchObject({ accountId: 'acct-2' });
    expect(state.getWorker('w1')?.accountId).toBe('acct-2');
    const view = accountRotationView(state, T0);
    expect(view.accounts.map((entry) => [entry.id, entry.active, entry.seats])).toEqual([
      ['acct-1', false, []],
      ['acct-3', false, []],
      ['acct-2', true, ['w1', 'w2']],
    ]);
    expect(activity.filter((entry) => entry.event === 'ACCOUNT_SWITCHED')).toEqual([]);
  });

  it('moves launches to the next account once the active one reaches the switch percent', async () => {
    threeAccounts();
    await leaseAccount(state, 'w1', T0);
    await report('acct-2', usage(89, T0), T0);
    expect(await leaseAccount(state, 'w2', T0 + MIN)).toMatchObject({ accountId: 'acct-2', peakPercent: 89 });

    const result = await report('acct-2', usage(91.5, T0 + 2 * MIN, 2 * HOUR - 2 * MIN), T0 + 2 * MIN);
    expect(result).toEqual({ recorded: true, blockedUntil: new Date(T0 + 2 * HOUR).toISOString(), peakPercent: 91.5 });
    expect(await leaseAccount(state, 'w3', T0 + 3 * MIN)).toMatchObject({ accountId: 'acct-3', label: 'Three' });
    expect(activity.filter((entry) => entry.event === 'ACCOUNT_SWITCHED').map((entry) => entry.payload)).toEqual([
      { workerId: 'w3', from: 'acct-2', to: 'acct-3', fromPeakPercent: 91.5, switchAtPercent: 90, reason: 'usage' },
    ]);
    expect(posts).toEqual(['🔁 Claude seats move from Two (acct-2) to Three (acct-3): acct-2 reached 91.5% (switch at 90%).']);

    // The window resets: acct-2 is eligible again, but launches stay on acct-3.
    expect(await leaseAccount(state, 'w1', T0 + 3 * HOUR)).toMatchObject({ accountId: 'acct-3' });
  });

  it('waits when every signed-in account is spent, alerting once per episode', async () => {
    threeAccounts();
    await report('acct-2', usage(95, T0, 2 * HOUR), T0);
    await report('acct-3', usage(97, T0, HOUR), T0);
    const lease = await leaseAccount(state, 'w1', T0);
    expect(lease).toEqual({
      rotation: true, accountId: null, retryAt: new Date(T0 + HOUR).toISOString(), retryInSec: 3600, switchAtPercent: 90,
    });
    await leaseAccount(state, 'w2', T0 + MIN);
    expect(activity.filter((entry) => entry.event === 'ACCOUNTS_EXHAUSTED')).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/^⏸️ Every signed-in Claude account \(Two \(acct-2\), Three \(acct-3\)\) is at its usage limit/);
    expect(state.getWorker('w1')?.accountId ?? null).toBeNull();

    // acct-3's window resets first.
    expect(await leaseAccount(state, 'w1', T0 + HOUR + MIN)).toMatchObject({ accountId: 'acct-3' });
    await report('acct-3', usage(99, T0 + HOUR + 2 * MIN), T0 + HOUR + 2 * MIN);
    await leaseAccount(state, 'w1', T0 + HOUR + 3 * MIN);
    expect(activity.filter((entry) => entry.event === 'ACCOUNTS_EXHAUSTED')).toHaveLength(2);
  });

  it('skips an account whose launch was refused at its limit', async () => {
    threeAccounts();
    await leaseAccount(state, 'w1', T0);
    expect(await report('acct-2', {}, T0, { refused: true })).toMatchObject({ recorded: true, blockedUntil: new Date(T0 + HOUR).toISOString() });
    expect(accountSwitchFor(state, 'w1', T0 + MIN)).toMatchObject({ from: 'acct-2', to: 'acct-3', reason: 'limit' });
    await leaseAccount(state, 'w1', T0 + MIN);
    expect(posts).toEqual(['🔁 Claude seats move from Two (acct-2) to Three (acct-3): acct-2 hit its usage limit.']);
  });
});

describe('recordAccountReport', () => {
  it('takes a signed-out account out of rotation and says so once', async () => {
    threeAccounts();
    await leaseAccount(state, 'w1', T0);
    expect(await report('acct-2', {}, T0, { signIn: 'signed_out' })).toEqual({ recorded: true, blockedUntil: null, peakPercent: null });
    expect(readRegistry(accountsFile)!.accounts[1]).toMatchObject({ id: 'acct-2', signIn: 'signed_out' });
    expect(activity.filter((entry) => entry.event === 'ACCOUNT_SIGNED_OUT').map((entry) => entry.payload)).toEqual([
      { accountId: 'acct-2', state: 'signed_out', workerId: 'w1' },
    ]);
    expect(posts).toEqual([expect.stringMatching(/^🔑 Claude account Two \(acct-2\) is signed out\./)]);
    expect(accountSwitchFor(state, 'w1', T0)).toMatchObject({ from: 'acct-2', to: 'acct-3', reason: 'signed_out' });

    expect(await report('acct-2', {}, T0, { signIn: 'signed_out' })).toMatchObject({ recorded: false });
    expect(posts).toHaveLength(1);
  });

  it('ignores an account that is not registered, and writes nothing for it', async () => {
    threeAccounts();
    expect(await report('acct-9', usage(50, T0), T0)).toEqual({ recorded: false, blockedUntil: null, peakPercent: null });
    expect(fs.existsSync(accountUsageFile(accountsFile, 'acct-9'))).toBe(false);
  });

  it('writes the usage file only when a window moves materially', async () => {
    threeAccounts();
    expect((await report('acct-2', usage(40, T0), T0)).recorded).toBe(true);
    expect((await report('acct-2', usage(40.4, T0 + MIN), T0 + MIN)).recorded).toBe(false);
    expect(JSON.parse(fs.readFileSync(accountUsageFile(accountsFile, 'acct-2'), 'utf8'))).toMatchObject({
      id: 'acct-2', refusedUntil: null, windows: { five_hour: { percent: 40 } },
    });
  });

  it('shares usage with every daemon on the machine', async () => {
    threeAccounts();
    const other = await newState(path.join(testDir, 'other-project'), ['w9']);
    expect(await leaseAccount(other, 'w9', T0)).toMatchObject({ accountId: 'acct-2' });
    await report('acct-2', usage(93, T0), T0);
    expect(await leaseAccount(other, 'w9', T0 + MIN)).toMatchObject({ accountId: 'acct-3' });
    expect(accountRotationView(other, T0 + MIN).accounts.find((entry) => entry.id === 'acct-2')?.peakPercent).toBe(93);
  });
});

describe('accountSwitchFor', () => {
  it('is due only for a seat this daemon leased an account that is no longer eligible', async () => {
    threeAccounts();
    expect(accountSwitchFor(state, 'w1', T0)).toBeNull();
    await leaseAccount(state, 'w1', T0);
    expect(accountSwitchFor(state, 'w1', T0)).toBeNull();
    expect(accountSwitchFor(state, undefined, T0)).toBeNull();

    await report('acct-2', usage(90, T0), T0);
    expect(accountSwitchFor(state, 'w1', T0)).toEqual({
      from: 'acct-2', fromLabel: 'Two', to: 'acct-3', toLabel: 'Three', fromPeakPercent: 90, switchAtPercent: 90, reason: 'usage',
    });
    expect(accountSwitchFor(state, 'w2', T0)).toBeNull(); // w2 never leased
  });

  it('is not due when there is nowhere to go', async () => {
    addAccount(accountsFile, 'Only');
    recordSignIn(accountsFile, 'acct-1', 'subscription', T0);
    await leaseAccount(state, 'w1', T0);
    await report('acct-1', usage(99, T0), T0);
    expect(accountSwitchFor(state, 'w1', T0)).toBeNull();
  });

  it('moves a seat off an account that was removed', async () => {
    threeAccounts();
    await leaseAccount(state, 'w1', T0);
    removeAccount(accountsFile, 'acct-2');
    expect(accountSwitchFor(state, 'w1', T0)).toMatchObject({ from: 'acct-2', fromLabel: 'acct-2', to: 'acct-3', reason: 'removed' });
  });

  it('forgets a lease when the seat next launches without rotation', async () => {
    threeAccounts();
    await leaseAccount(state, 'w1', T0);
    fs.writeFileSync(accountsFile, '{');
    await leaseAccount(state, 'w1', T0);
    fs.rmSync(accountsFile);
    threeAccounts();
    await report('acct-2', usage(95, T0), T0, { workerId: 'w2' }); // another seat on that account
    expect(accountSwitchFor(state, 'w1', T0)).toBeNull();
  });

  it('learns a seat\'s account back from its own report after a restart, and never replaces a lease', async () => {
    threeAccounts();
    await report('acct-2', usage(40, T0), T0);
    expect(state.getWorker('w1')?.accountId).toBe('acct-2');
    expect(accountRotationView(state, T0).accounts[1]?.seats).toEqual(['w1']);
    await report('acct-3', usage(30, T0), T0); // not the account w1 runs on
    expect(state.getWorker('w1')?.accountId).toBe('acct-2');
    await report('acct-2', usage(92, T0), T0);
    expect(accountSwitchFor(state, 'w1', T0)).toMatchObject({ from: 'acct-2', to: 'acct-3', reason: 'usage' });
  });

  it('is not due for a seat whose record is DEAD or gone, whatever it leased', async () => {
    threeAccounts();
    await leaseAccount(state, 'w2', T0);
    await leaseAccount(state, 'gone', T0); // no worker record: a pruned seat
    await report('acct-2', usage(95, T0), T0, { workerId: 'w3' });
    expect(accountSwitchFor(state, 'w2', T0)).toMatchObject({ from: 'acct-2', to: 'acct-3' });
    await state.updateWorker('w2', { status: 'DEAD' });
    expect([accountSwitchFor(state, 'w2', T0), accountSwitchFor(state, 'gone', T0)]).toEqual([null, null]);
  });

  it('forgets the lease on every deregister path, so a revived seat id is not switched off a stale one', async () => {
    threeAccounts();
    await leaseAccount(state, 'w2', T0); // acct-2
    await report('acct-2', usage(95, T0), T0, { workerId: 'w3' });
    expect(accountSwitchFor(state, 'w2', T0)).toMatchObject({ from: 'acct-2', to: 'acct-3' });
    await deregisterWorker(state, 'w2', RELOAD_HOLD_EXPIRED_REASON); // the reload-hold expiry sweep, not the tool
    expect(state.getWorker('w2')?.status).toBe('DEAD');
    await state.updateWorker('w2', { status: 'IDLE' }); // the same seat id is back before it leases again
    expect(accountSwitchFor(state, 'w2', T0)).toBeNull();
  });

  it('lets a DEAD seat\'s own report replace the lease it no longer holds', async () => {
    threeAccounts();
    await leaseAccount(state, 'w2', T0); // acct-2
    await state.updateWorker('w2', { status: 'DEAD' });
    await report('acct-3', usage(40, T0), T0, { workerId: 'w2' }); // the account its claude actually runs on
    await state.updateWorker('w2', { status: 'IDLE' });
    await report('acct-3', usage(92, T0), T0, { workerId: 'w3' });
    expect(accountSwitchFor(state, 'w2', T0)).toMatchObject({ from: 'acct-3', to: 'acct-2', reason: 'usage' });
  });
});

describe('views', () => {
  it('shows each account with its live windows, seats, and the CLI the IDE runs', async () => {
    threeAccounts();
    await leaseAccount(state, 'w1', T0);
    await report('acct-2', usage(42, T0), T0);
    const view = accountRotationView(state, T0);
    expect(view.registryFile).toBe(path.resolve(accountsFile));
    expect(view.switchAtPercent).toBe(90);
    expect(view.error).toBeNull();
    expect(view.cli.node).toBe(process.execPath);
    expect(view.cli.script).toMatch(/accounts[\\/]cli\.js$/);
    expect(view.accounts[1]).toEqual({
      id: 'acct-2', label: 'Two', signIn: 'subscription', signInCheckedAt: new Date(T0).toISOString(),
      windows: { five_hour: { percent: 42, resetsAt: new Date(T0 + 2 * HOUR).toISOString() } },
      peakPercent: 42, blockedUntil: null, active: true, seats: ['w1'], vmToken: false,
    });
    expect(state.getSnapshot().accountRotation.accounts).toHaveLength(3);
  });

  it('reports VM token presence from a stat, never reading the token store', () => {
    threeAccounts();
    writeVmToken(accountsFile, 'acct-1', `sk-ant-oat01-${'Q7x_Lm2-Zp9K'.repeat(4)}`);
    try {
      fs.symlinkSync(vmTokenFile(accountsFile, 'acct-1'), vmTokenFile(accountsFile, 'acct-3'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    const spies = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'openSync')];
    expect(accountRotationView(state, T0).accounts.map((account) => account.vmToken)).toEqual([true, false, false]);
    const opened = spies.flatMap((spy) => spy.mock.calls.map(([target]) => String(target)));
    expect(opened).toContain(path.resolve(accountsFile));
    expect(opened.filter((target) => target.includes('claude-vm-tokens'))).toEqual([]);
    removeVmToken(accountsFile, 'acct-1');
    expect(accountRotationView(state, T0).accounts[0].vmToken).toBe(false);
  });

  it('broadcasts ACCOUNTS_UPDATED only when the view changes', async () => {
    threeAccounts();
    const emit = vi.spyOn(state, 'emit');
    const updates = () => emit.mock.calls.filter(([event]) => event.type === 'ACCOUNTS_UPDATED').length;
    refreshAccounts(state, T0);
    refreshAccounts(state, T0);
    expect(updates()).toBe(1);
    renameAccount(accountsFile, 'acct-3', 'Third');
    invalidateAccountRegistry(state);
    refreshAccounts(state, T0);
    expect(updates()).toBe(2);
    // A window resetting changes the view with no write at all.
    await report('acct-2', usage(30, T0, HOUR), T0);
    expect(updates()).toBe(3);
    refreshAccounts(state, T0 + 2 * HOUR);
    expect(updates()).toBe(4);
  });
});

describe('independent Codex rotation', () => {
  it('keeps leases, usage, switches, and exhaustion separate by provider', async () => {
    threeAccounts();
    const one = addAccount(accountsFile, 'First', 'codex');
    const two = addAccount(accountsFile, 'Second', 'codex');
    for (const { id } of [one, two]) recordSignIn(accountsFile, id, 'subscription', T0);
    expect(await leaseAccount(state, 'w1', T0, 'codex')).toMatchObject({
      provider: 'codex', accountId: one.id, configDir: path.join(path.dirname(accountsFile), 'codex-accounts', one.id)
    });
    expect(await leaseAccount(state, 'w2', T0)).toMatchObject({ accountId: 'acct-2' });
    expect(accountRotationView(state, T0).accounts.filter(row => row.active).map(row => row.id)).toEqual(['acct-2', one.id]);
    await report(one.id, usage(93, T0), T0);
    expect(accountSwitchFor(state, 'w1', T0)).toMatchObject({ from: one.id, to: two.id, provider: 'codex' });
    expect(accountSwitchFor(state, 'w2', T0)).toBeNull();
    expect(await leaseAccount(state, 'w1', T0, 'codex')).toMatchObject({ accountId: two.id });
    await report(two.id, {}, T0, { refused: true });
    expect(await leaseAccount(state, 'w1', T0, 'codex')).toMatchObject({ provider: 'codex', rotation: true, accountId: null });
    expect(await leaseAccount(state, 'w2', T0)).toMatchObject({ accountId: 'acct-2' });
    expect(posts.join(' ')).not.toContain('Claude');
  });

  it('does not fall back to a personal home when configured accounts are signed out', async () => {
    threeAccounts();
    expect(await leaseAccount(state, 'w1', T0, 'codex')).toEqual({ provider: 'codex', rotation: false, reason: null });
    const account = addAccount(accountsFile, 'Work', 'codex');
    expect(await leaseAccount(state, 'w1', T0, 'codex')).toMatchObject({ provider: 'codex', rotation: true, accountId: null });
    recordSignIn(accountsFile, account.id, 'subscription', T0);
    expect(await leaseAccount(state, 'w1', T0, 'codex')).toMatchObject({ accountId: account.id });
    await report(account.id, {}, T0, { signIn: 'other' });
    expect(posts.join(' ')).toContain('ChatGPT');
    expect(posts.join(' ')).not.toContain('Claude');
    removeAccount(accountsFile, account.id);
    expect(accountSwitchFor(state, 'w1', T0)).toBeNull();
  });
});

describe('a spent Codex pool is measured again', { timeout: 60_000 }, () => {
  const RESET_MS = 72 * HOUR;
  let calls: string[][];
  let stop: () => void;

  /** Watches once a minute from T0, noting each CLI call before `run` answers it. */
  function watch(run: (argv: string[]) => void): void {
    stop = startAccountWatch(state, MIN, async (argv) => {
      calls.push(argv);
      run(argv);
    });
  }
  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MIN);
  const measured = () => calls.map((argv) => argv[1]);

  beforeEach(async () => {
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setInterval', 'clearInterval'] });
    calls = [];
    for (const label of ['First', 'Second']) {
      const { id } = addAccount(accountsFile, label, 'codex');
      recordSignIn(accountsFile, id, 'subscription', T0);
      await report(id, usage(100, T0, RESET_MS), T0);
    }
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('by this daemon\'s accounts CLI, and seats get an account again after an early reset', async () => {
    const fake = path.join(testDir, 'fake-codex.mjs');
    fs.writeFileSync(fake, `
      import { createInterface } from 'node:readline';
      const primary = { usedPercent: process.env.CODEX_HOME.endsWith('codex.2') ? 0 : 100, windowDurationMins: 10080, resetsAt: ${(T0 + RESET_MS) / 1000} };
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line);
        const result = { 'account/read': { account: { type: 'chatgpt' } }, 'account/rateLimits/read': { rateLimits: { primary } } }[method] ?? {};
        if (id !== undefined) console.log(JSON.stringify({ id, result }));
      });
    `);
    const io = { out: () => {}, err: () => {}, env: { ...process.env, MOE_CODEX_BIN: fake } };
    watch((argv) => expect(runAccountsCli(argv, io)).toBe(0));
    await minutes(9);
    expect(calls).toEqual([]);
    expect(await leaseAccount(state, 'w1', Date.now(), 'codex')).toMatchObject({ accountId: null });
    await minutes(1);
    const options = ['--accounts-file', path.resolve(accountsFile), '--protected-project', path.join(testDir, 'project')];
    expect(calls).toEqual([['refresh', 'codex.1', ...options], ['refresh', 'codex.2', ...options]]);
    expect(await leaseAccount(state, 'w1', Date.now(), 'codex')).toMatchObject({ accountId: 'codex.2', peakPercent: 0 });
    await minutes(30);
    expect(calls).toHaveLength(2); // codex.1 is still spent, but a seat can launch
  });

  it('again only 10 minutes after a failure, which leaves the pool spent; Claude and signed-out accounts never are', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    threeAccounts();
    for (const id of ['acct-2', 'acct-3']) await report(id, usage(100, T0, RESET_MS), T0);
    const out = addAccount(accountsFile, 'Signed out', 'codex');
    await report(out.id, usage(100, T0, RESET_MS), T0);
    watch(() => { throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'MOE_ACCOUNT_USAGE_UNKNOWN: no answer\n' }); });
    await minutes(10);
    expect(measured()).toEqual(['codex.1', 'codex.2']);
    expect(warn.mock.calls.map(([details]) => details)).toEqual(['codex.1', 'codex.2']
      .map((accountId) => ({ accountId, reason: 'MOE_ACCOUNT_USAGE_UNKNOWN: no answer' })));
    await minutes(9);
    expect(calls).toHaveLength(2);
    expect(await leaseAccount(state, 'w1', Date.now(), 'codex')).toMatchObject({ accountId: null });
    await minutes(1);
    expect(measured()).toEqual(['codex.1', 'codex.2', 'codex.1', 'codex.2']);
  });

  it('but not an account whose stored reading is less than 10 minutes old, whichever daemon took it', async () => {
    watch(() => {});
    await minutes(5);
    await report('codex.1', {}, Date.now(), { refused: true });
    await minutes(5);
    expect(measured()).toEqual(['codex.2']);
    await minutes(5);
    expect(measured()).toEqual(['codex.2', 'codex.1']);
  });
});

it.runIf(process.platform === 'win32')('ends a codex.cmd that hangs below the accounts CLI, so none is left over per interval', { timeout: 60_000 }, async () => {
  const at = (name: string) => path.join(testDir, name);
  fs.writeFileSync(at('codex.mjs'), `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(at('pid.tmp'))}, String(process.pid));
    fs.renameSync(${JSON.stringify(at('pid.tmp'))}, ${JSON.stringify(at('pid'))});
    setTimeout(() => {}, 50_000);
  `);
  fs.writeFileSync(at('codex.cmd'), `@"${process.execPath}" "${at('codex.mjs')}"\r\n`);
  fs.writeFileSync(at('cli.mjs'), `
    import { spawnSync } from 'node:child_process';
    spawnSync(${JSON.stringify(`"${at('codex.cmd')}"`)}, { shell: true, stdio: 'ignore' });
  `);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const run = spawnAccountsCli([], at('cli.mjs')).then(() => 'exited 0', () => 'ended');
    await vi.waitFor(() => expect(fs.existsSync(at('pid'))).toBe(true), { timeout: 20_000 });
    const pid = Number(fs.readFileSync(at('pid'), 'utf8'));
    vi.advanceTimersByTime(45_000);
    expect(await run).toBe('ended');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), { timeout: 10_000 });
  } finally {
    vi.useRealTimers();
  }
});
