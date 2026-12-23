// =============================================================================
// `accounts` CLI: manage this machine's Claude and ChatGPT logins
// =============================================================================
//
//   node <daemon>/dist/accounts/cli.js <command>
//   node <daemon>/dist/index.js accounts <command>
//
//   list                      one line per account: id, label, sign-in state, config directory
//   add [--label <text>]      register a new, signed-out account and print its id
//   login <id>                provider sign-in for that account
//   logout <id>               sign that account out
//   check [<id>]              re-check sign-ins; exit 0 only when every checked account is on a subscription
//   refresh [<id>]            re-measure usage and replace the stored numbers (a limit reset is otherwise
//                             invisible: see replaceSample): one minimal run per Claude account, one
//                             question to the local Codex app server (no model turn) per Codex account
//   remove <id> [--sign-out]  unregister (signing out first with --sign-out); the directory stays
//   vm-token <id> [--remove]  mint (or delete) the account's long-lived token for Moe VM jobs
//
// --accounts-file <path> picks the registry (else MOE_ACCOUNTS_FILE, else
// ~/.moe/claude-accounts.json). MOE_CLAUDE_BIN picks the claude binary.
//
// --protected-project <path> (task-55710898) is the IDEs' protected-profile
// contract, so USAGE leaves it out: JetBrains passes it
// (TerminalAgentLauncher.PROTECTED_PROJECT_OPTION), and so does VS Code (AccountsTreeProvider.runCli).
// Each command that runs claude then takes it only from outside that project
// (protectedAccountCommand), or exits 1 with MOE_PROTECTED_CLAUDE_REFUSED or
// MOE_PROTECTED_CLAUDE_NOT_FOUND before any folder, prompt, registry write or run.
//
// The JetBrains Accounts tab runs these commands in an IDE terminal, so the
// person sees and answers Claude's own sign-in prompts. This file imports only
// node built-ins and this folder, so any node can run it, including WSL's node
// over a /mnt path.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  RegistryError,
  accountProvider,
  accountConfigDir,
  addAccount,
  findAccount,
  moveAccount,
  readRegistry,
  recordSignIn,
  registryFilePath,
  removeAccount,
  accountUsageFile,
  writeJsonAtomic,
  type RegistryAccount,
  type SignInState,
} from './registry.js';
import { ProtectedCommandRefused, accountCommand, protectedAccountCommand, runAccountCommand, type AccountCommand } from './accountCommand.js';
import { accountEnv, probeSignIn } from './claudeAuth.js';
import { codexCommand, codexEnv, codexLogin, codexStatus } from './codexAuth.js';
import { VM_TOKEN_RE, readHiddenLine, removeVmToken, writeVmToken } from './vmTokens.js';
import { parseUsageWindows, replaceSample, sampleFromStreamJson, type AccountUsage } from './usageWindows.js';

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  env: NodeJS.ProcessEnv;
  /** One line typed with echo off (tests inject it); default readHiddenLine. */
  readSecret?(prompt: string): string | null;
}

const defaultIo: CliIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
};

const USAGE = [
  'Usage: accounts <command> [--accounts-file <path>]',
  '  list                      list Claude and Codex accounts',
  '  add [--provider claude|codex] [--label <text>]   add a signed-out account (default claude)',
  '  use <codex-id>            put this Codex account first for future launches',
  '  login <id>                sign in with Claude or ChatGPT',
  '  logout <id>               sign the account out',
  '  check [<id>]              check which accounts are signed in',
  '  refresh [<id>]            re-measure usage after a limit reset',
  '  remove <id> [--sign-out]  remove the account (sign it out first with --sign-out)',
  "  vm-token <id> [--remove]  mint (or delete) the account's long-lived token for Moe VM jobs",
];

interface ParsedArgs {
  command: string | undefined;
  positional: string[];
  label?: string;
  provider?: 'codex' | 'claude';
  accountsFile?: string;
  protectedProject?: string;
  signOut: boolean;
  remove: boolean;
}

/** The claude this run uses, resolved only by the commands that run it. */
type Claude = () => AccountCommand;

class UsageError extends Error {}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { command: undefined, positional: [], signOut: false, remove: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = (): string => {
      const next = inline ?? argv[++i];
      if (next === undefined) throw new UsageError(`${flag} needs a value`);
      return next;
    };
    if (flag === '--accounts-file') parsed.accountsFile = value();
    else if (flag === '--protected-project') parsed.protectedProject = value();
    else if (flag === '--provider') {
      const provider = value();
      if (provider !== 'codex' && provider !== 'claude') throw new UsageError('expected --provider claude or codex');
      parsed.provider = provider;
    }
    else if (flag === '--label') parsed.label = value();
    else if (flag === '--sign-out') parsed.signOut = true;
    else if (flag === '--remove') parsed.remove = true;
    else if (flag.startsWith('-')) throw new UsageError(`unknown option ${flag}`);
    else if (parsed.command === undefined) parsed.command = arg;
    else parsed.positional.push(arg);
  }
  return parsed;
}

function allAccounts(file: string): RegistryAccount[] {
  return [...(readRegistry(file)?.accounts ?? []), ...(readRegistry(file, 'codex')?.accounts ?? [])];
}

function describe(account: RegistryAccount): string {
  return account.label === account.id ? account.id : `${account.label} (${account.id})`;
}

/** Look the account up, or fail with MOE_ACCOUNT_UNKNOWN. */
function accountFor(file: string, id: string | undefined): RegistryAccount {
  if (!id) throw new UsageError('give the account id, for example acct-1');
  const registry = readRegistry(file, accountProvider(id));
  if (!registry) throw new RegistryError('MOE_ACCOUNT_UNKNOWN', `no ${accountProvider(id) === 'codex' ? 'Codex' : 'Claude'} account "${id}" is registered (${file} does not exist yet)`);
  return findAccount(registry, id);
}

function notFoundMessage(io: CliIo): string {
  const bin = io.env.MOE_CLAUDE_BIN?.trim() || 'claude';
  return `MOE_CLAUDE_NOT_FOUND: could not run "${bin}". Install Claude Code where this terminal runs (and put it on PATH), then try again.`;
}

/** Ask claude whether the account is signed in, and record the answer. */
function check(io: CliIo, file: string, account: RegistryAccount, claude: Claude): SignInState | 'unknown' | 'not-found' {
  const { state, notFound } = probeSignIn(claude(), accountEnv(io.env, accountConfigDir(file, account.id)));
  if (notFound) return 'not-found';
  if (state !== 'unknown') recordSignIn(file, account.id, state);
  return state;
}

/**
 * One prompt with no tools (the empty last word disables every tool), no MCP
 * servers and no saved session, the launchers' renewal run plus stream-json so
 * claude prints its rate_limit_event. `--tools` is variadic, so the prompt goes
 * on stdin, never as a positional.
 */
export const USAGE_PROBE_ARGS = Object.freeze([
  '-p', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config',
  '--output-format', 'stream-json', '--verbose', '--tools', '',
]);
export const USAGE_PROBE_PROMPT = 'Reply with OK.';

/** accountEnv without a seat's identity (every MOE_* name) or Moe's mods (CLAUDE_CODE_PLUGIN_DIRS). */
function probeEnv(base: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const env = accountEnv(base, dir);
  for (const name of Object.keys(env)) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    if (key.startsWith('MOE_') || key === 'CLAUDE_CODE_PLUGIN_DIRS') delete env[name];
  }
  return env;
}

function usageLine(usage: AccountUsage): string {
  const parts = Object.entries(usage.windows).map(([name, window]) =>
    [name, window.percent === null ? '?' : `${window.percent}%`, window.status, window.resetsAt && `until ${window.resetsAt}`]
      .filter(Boolean).join(' '));
  if (usage.refusedUntil) parts.push(`refused until ${usage.refusedUntil}`);
  return parts.length > 0 ? parts.join(', ') : 'no usage window reported';
}

/**
 * Re-measure the account's usage with one minimal claude run, in the temp
 * folder so no project's settings load, and store it in place of the old
 * numbers. Null when claude reported no usage; the stored file is then kept.
 */
function refresh(io: CliIo, file: string, account: RegistryAccount, claude: Claude): AccountUsage | 'not-found' | null {
  const dir = accountConfigDir(file, account.id);
  const run = runAccountCommand(claude(), [...USAGE_PROBE_ARGS], probeEnv(io.env, dir), false, { input: USAGE_PROBE_PROMPT, cwd: os.tmpdir() });
  if (run.notFound) return 'not-found';
  const nowMs = Date.now();
  const sample = sampleFromStreamJson(run.stdout, nowMs);
  if (!sample) return null;
  const usage = replaceSample(account.id, sample, nowMs);
  writeJsonAtomic(accountUsageFile(file, account.id), usage);
  return usage;
}

/**
 * The wrapper helper that asks Codex for its usage: beside daemon/ in an IDE
 * bundle, else in this repository's scripts/. Null in any other layout: an npm
 * install ships no helper, and the folders above it belong to someone's project.
 */
export function codexHelper(dir: string = path.dirname(fileURLToPath(import.meta.url))): string | null {
  const root = /[\\/]daemon[\\/]accounts$/.test(dir) ? '../..'
    : /[\\/]packages[\\/]moe-daemon[\\/](dist|src)[\\/]accounts$/.test(dir) ? '../../../..'
      : null;
  if (root === null) return null;
  const helper = path.resolve(dir, root, 'scripts', 'moe-account-lease.mjs');
  return fs.existsSync(helper) ? helper : null;
}

const CODEX_NO_ANSWER = 'Codex gave no answer, or is not on PATH';
/** Why a Codex measurement stored nothing, by the sign-in state the helper printed. */
const CODEX_UNMEASURED = new Map([
  ['signed_out', 'it is signed out'],
  ['other', 'it is not signed in with a ChatGPT subscription'],
  ['subscription', 'Codex reported no current usage'],
]);

/** The `windows` of the helper's sample file; undefined when it wrote none. */
function sampleWindows(sampleFile: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(sampleFile, 'utf8')).windows;
  } catch {
    return undefined;
  }
}

/**
 * Re-measure a Codex account with the launchers' own helper and store the
 * result in place of the old numbers. When there is nothing current to store,
 * returns the reason and keeps the stored file: an empty one would make a spent
 * account eligible. The reason is fixed text, never the helper's output.
 */
function refreshCodex(io: CliIo, file: string, account: RegistryAccount, project: string | undefined): AccountUsage | string {
  const command = codexCommand(io.env, project);
  if (command.missing) return CODEX_NO_ANSWER;
  const helper = codexHelper();
  if (helper === null) return 'this Moe install does not include scripts/moe-account-lease.mjs';
  const dir = accountConfigDir(file, account.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let env = codexEnv(io.env, dir);
  const cmd = command.pinned?.cmd;
  if (cmd) { // the helper runs a .cmd codex through ComSpec, whatever its spelling
    env = { ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'COMSPEC')), ComSpec: cmd };
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-codex-usage-'));
  try {
    const sampleFile = path.join(temp, 'sample.json');
    const node: AccountCommand = { file: process.execPath, prefix: [helper], shell: false, missing: false, pinned: command.pinned };
    const run = runAccountCommand(node, ['codex-sample', account.id, dir, sampleFile, command.file, ...command.prefix], env, false);
    const nowMs = Date.now();
    const usage = replaceSample(account.id, { windows: parseUsageWindows(sampleWindows(sampleFile), nowMs), refused: false }, nowMs);
    if (Object.keys(usage.windows).length === 0) return CODEX_UNMEASURED.get(run.stdout.trim()) ?? CODEX_NO_ANSWER;
    if (!readRegistry(file, 'codex')?.accounts.some(({ id }) => id === account.id)) return 'it was removed meanwhile';
    writeJsonAtomic(accountUsageFile(file, account.id), usage);
    return usage;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function signOut(io: CliIo, file: string, account: RegistryAccount, claude: Claude): number {
  const run = runAccountCommand(claude(), ['auth', 'logout'], accountEnv(io.env, accountConfigDir(file, account.id)), true);
  if (run.notFound) {
    io.err(notFoundMessage(io));
    return 1;
  }
  const state = check(io, file, account, claude);
  if (state !== 'signed_out') {
    io.err(`MOE_ACCOUNT_LOGOUT_FAILED: ${describe(account)} is still signed in (sign-in check: ${state}).`);
    return 1;
  }
  io.out(`Signed out: ${describe(account)}.`);
  return 0;
}

function login(io: CliIo, file: string, account: RegistryAccount, claude: Claude): number {
  const command = claude(); // a protected refusal comes before the folder and the sign-in lines
  const dir = accountConfigDir(file, account.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  io.err(`Signing in ${describe(account)} with your Claude subscription.`);
  io.err('Claude opens a sign-in page in your browser (or prints a link). Sign in with the Claude account you want in this slot, then come back here.');
  const run = runAccountCommand(command, ['auth', 'login', '--claudeai'], accountEnv(io.env, dir), true);
  if (run.notFound) {
    io.err(notFoundMessage(io));
    return 1;
  }
  const state = check(io, file, account, claude);
  if (state === 'not-found') {
    io.err(notFoundMessage(io));
    return 1;
  }
  if (state === 'subscription') {
    io.out(`Signed in: ${describe(account)} uses a Claude subscription. Moe can use it now.`);
    return 0;
  }
  if (state === 'other') {
    io.err(`MOE_ACCOUNT_NOT_SUBSCRIPTION: ${describe(account)} is signed in, but not with a Claude subscription (claude.ai). Moe only rotates subscription accounts. Run the sign-in again and choose your Claude subscription.`);
    return 1;
  }
  io.err(`MOE_ACCOUNT_LOGIN_FAILED: ${describe(account)} is not signed in (claude auth login exited with ${run.status ?? 'no exit code'}; sign-in check: ${state}). Try again.`);
  return 1;
}

/**
 * Claude's own `claude setup-token`, run interactively in the account folder,
 * then the token pasted at a hidden prompt: capturing the TUI's output is
 * unreliable. No message ever includes the token.
 */
function vmToken(io: CliIo, file: string, account: RegistryAccount, claude: Claude): number {
  const command = claude(); // a protected refusal comes before the folder and the prompts
  const dir = accountConfigDir(file, account.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  io.err(`Minting a long-lived token for ${describe(account)} for Moe VM jobs. Claude opens its sign-in page (or prints a link). Sign in with the SAME Claude account as this slot: Moe cannot check which account a token belongs to.`);
  io.err('When claude prints the token, copy it; you paste it here next (input hidden).');
  const run = runAccountCommand(command, ['setup-token'], accountEnv(io.env, dir), true);
  if (run.notFound) {
    io.err(notFoundMessage(io));
    return 1;
  }
  if (run.status !== 0) {
    io.err(`MOE_VM_TOKEN_MINT_FAILED: claude setup-token exited with ${run.status ?? 'no exit code'}; nothing was stored.`);
    return 1;
  }
  const prompt = 'Paste the token (input hidden): ';
  const token = (io.readSecret ? io.readSecret(prompt) : readHiddenLine(prompt))?.trim();
  if (!token) {
    io.err('MOE_VM_TOKEN_NOT_STORED: no token was entered; nothing was stored.');
    return 1;
  }
  if (!VM_TOKEN_RE.test(token)) {
    io.err('MOE_VM_TOKEN_INVALID: that is not a Claude long-lived token (sk-ant-oat…); nothing was stored.');
    return 1;
  }
  accountFor(file, account.id); // removed while the prompt waited: MOE_ACCOUNT_UNKNOWN, nothing stored
  try {
    writeVmToken(file, account.id, token);
  } catch (error) {
    io.err(`MOE_VM_TOKEN_NOT_STORED: the token store could not be written (${(error as NodeJS.ErrnoException).code ?? 'not a real folder'}); nothing was stored.`);
    return 1;
  }
  io.out(`Stored a VM token for ${describe(account)}. Moe uses it only to run this account's agent jobs in a Moe VM.`);
  return 0;
}

function run(argv: string[], io: CliIo): number {
  const args = parseArgs(argv);
  const file = args.accountsFile ? path.resolve(args.accountsFile) : registryFilePath(io.env);
  const project = args.protectedProject;
  let pinned: AccountCommand | undefined;
  const claude: Claude = () => (project === undefined ? accountCommand(io.env) : (pinned ??= protectedAccountCommand(io.env, project)));
  function codexAction(account: RegistryAccount, action: 'login' | 'logout' | 'check'): number {
    const command = codexCommand(io.env, project);
    const dir = accountConfigDir(file, account.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = codexEnv(io.env, dir);
    if (action === 'login') io.err(`Sign in to ${describe(account)} with ChatGPT using the Codex browser prompt.`);
    const ran = action === 'check' || codexLogin(command, env, action);
    const state = codexStatus(command, env);
    if (state !== 'unknown' && state !== 'not-found') recordSignIn(file, account.id, state);
    io.out([account.id, account.label, state].join('\t'));
    if (ran && state === (action === 'logout' ? 'signed_out' : 'subscription')) return 0;
    io.err(`MOE_CODEX_ACCOUNT_FAILED: ${describe(account)} ${action} (${state}). Check Codex CLI and sign in with ChatGPT.`);
    return 1;
  }
  function auth(account: RegistryAccount, action: 'login' | 'logout'): number {
    if (accountProvider(account.id) === 'codex') return codexAction(account, action);
    return action === 'login' ? login(io, file, account, claude) : signOut(io, file, account, claude);
  }
  switch (args.command) {
    case 'list': {
      const accounts = allAccounts(file);
      if (accounts.length === 0) {
        io.err(`No accounts in ${file}. Add one with: add --label <name>`);
        return 0;
      }
      for (const account of accounts) {
        io.out([account.id, account.label, account.signIn, accountConfigDir(file, account.id)].join('\t'));
      }
      return 0;
    }
    case 'add': {
      const account = addAccount(file, args.label, args.provider);
      io.out(account.id);
      io.err(`Added ${describe(account)}. Next, sign it in: login ${account.id}`);
      return 0;
    }
    case 'use': {
      const account = accountFor(file, args.positional[0]);
      if (accountProvider(account.id) !== 'codex') throw new UsageError('use accepts a Codex account id');
      moveAccount(file, account.id, 'first');
      io.out(`${describe(account)} is first for new Codex launches when signed in and below the switch point.`);
      return 0;
    }
    case 'login':
      return auth(accountFor(file, args.positional[0]), 'login');
    case 'logout':
      return auth(accountFor(file, args.positional[0]), 'logout');
    case 'check': {
      const accounts = args.positional[0] ? [accountFor(file, args.positional[0])] : allAccounts(file);
      if (accounts.length === 0) {
        io.err(`No accounts in ${file}.`);
        return 0;
      }
      let allSubscription = true;
      for (const account of accounts) {
        if (accountProvider(account.id) === 'codex') {
          if (codexAction(account, 'check') !== 0) allSubscription = false;
          continue;
        }
        const state = check(io, file, account, claude);
        if (state === 'not-found') {
          io.err(notFoundMessage(io));
          return 1;
        }
        io.out([account.id, account.label, state].join('\t'));
        if (state !== 'subscription') allSubscription = false;
      }
      return allSubscription ? 0 : 1;
    }
    case 'refresh': {
      const accounts = args.positional[0] ? [accountFor(file, args.positional[0])] : allAccounts(file);
      if (accounts.length === 0) {
        io.err(`No accounts in ${file}.`);
        return 0;
      }
      let allMeasured = true;
      for (const account of accounts) {
        if (accountProvider(account.id) === 'codex') {
          const measured = refreshCodex(io, file, account, project);
          if (typeof measured === 'string') {
            allMeasured = false;
            io.err(`MOE_ACCOUNT_USAGE_UNKNOWN: Codex usage was not measured for ${describe(account)}: ${measured}; its stored usage is unchanged.`);
          } else {
            io.out([account.id, account.label, usageLine(measured)].join('\t'));
          }
          continue;
        }
        const usage = refresh(io, file, account, claude);
        if (usage === 'not-found') {
          io.err(notFoundMessage(io));
          return 1;
        }
        if (usage === null) {
          allMeasured = false;
          io.err(`MOE_ACCOUNT_USAGE_UNKNOWN: claude reported no usage for ${describe(account)} (is it signed in? check ${account.id}); its stored usage is unchanged.`);
          continue;
        }
        io.out([account.id, account.label, usageLine(usage)].join('\t'));
      }
      return allMeasured ? 0 : 1;
    }
    case 'remove': {
      const account = accountFor(file, args.positional[0]);
      if (args.signOut) {
        const signedOut = auth(account, 'logout');
        if (signedOut !== 0) return signedOut;
      }
      removeAccount(file, account.id);
      io.out(`Removed ${describe(account)}. Its ${accountProvider(account.id) === 'codex' ? 'Codex' : 'Claude'} folder stays at ${accountConfigDir(file, account.id)}; delete it yourself if you no longer need it.`);
      return 0;
    }
    case 'vm-token': {
      const account = accountFor(file, args.positional[0]);
      if (accountProvider(account.id) !== 'claude') throw new UsageError('VM tokens are for Claude accounts only');
      if (!args.remove) return vmToken(io, file, account, claude);
      io.out(removeVmToken(file, account.id) ? `Removed the VM token for ${describe(account)}.` : `${describe(account)} has no VM token.`);
      return 0;
    }
    case undefined:
    case 'help':
      for (const line of USAGE) io.out(line);
      return args.command === undefined ? 2 : 0;
    default:
      throw new UsageError(`unknown command "${args.command}"`);
  }
}

/** Runs one command; returns the exit code (0 ok, 1 failed, 2 usage). */
export function runAccountsCli(argv: string[], io: CliIo = defaultIo): number {
  try {
    return run(argv, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`accounts: ${error.message}`);
      for (const line of USAGE) io.err(line);
      return 2;
    }
    const coded = error instanceof RegistryError || error instanceof ProtectedCommandRefused;
    io.err(coded ? error.message : `accounts: ${(error as Error).message}`);
    return 1;
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return normalize(entry) === normalize(fileURLToPath(import.meta.url));
}

if (invokedDirectly()) {
  process.exitCode = runAccountsCli(process.argv.slice(2));
}
