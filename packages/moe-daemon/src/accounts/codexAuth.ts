import { accountCommand, protectedAccountCommand, runAccountCommand, type AccountCommand } from './accountCommand.js';
import type { SignInState } from './registry.js';

// Pin the store on every invocation, including logout. Never read, copy or parse auth.json.
const STORE = ['-c', 'cli_auth_credentials_store=file'];
const DROP = new Set(['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY',
  'CODEX_ACCESS_TOKEN', 'CODEX_AUTH_TOKEN', 'OPENAI_BASE_URL', 'CODEX_THREAD_ID']);

export function codexEnv(base: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !DROP.has(name.toUpperCase())));
  return { ...env, CODEX_HOME: dir };
}

export function codexCommand(env: NodeJS.ProcessEnv, project?: string): AccountCommand {
  if (project !== undefined) return protectedAccountCommand(env, project, 'codex');
  return accountCommand(env, process.platform, 'codex');
}

export function codexLogin(command: AccountCommand, env: NodeJS.ProcessEnv, action: 'login' | 'logout'): boolean {
  const result = runAccountCommand(command, [...STORE, action], env, true);
  return !result.notFound && result.status === 0;
}

export function codexStatus(command: AccountCommand, env: NodeJS.ProcessEnv): SignInState | 'unknown' | 'not-found' {
  // codex login status writes to stderr. Discard everything except the recognized state.
  const result = runAccountCommand(command, [...STORE, 'login', 'status'], env, false, { captureStatus: true });
  if (result.notFound) return 'not-found';
  if (result.status === 0 && /^Logged in using ChatGPT\s*$/im.test(result.stdout)) return 'subscription';
  if (result.status === 0 && /^Logged in using an API key\b/im.test(result.stdout)) return 'other';
  if (result.status === 1 && /^Not logged in\s*$/im.test(result.stdout)) return 'signed_out';
  return 'unknown';
}
