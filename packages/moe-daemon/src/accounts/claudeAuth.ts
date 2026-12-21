// Claude login environment and auth status. Only the exit code and authMethod
// determine eligibility. The full CLI response stays in this process.
import { PROVIDER_ENV, TOKEN_ENV, type SignInState } from './registry.js';
import { runAccountCommand, type AccountCommand, type AccountRun } from './accountCommand.js';

/** The env for a claude process bound to one account directory. */
export function accountEnv(base: NodeJS.ProcessEnv, configDir: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const drop = new Set<string>([...TOKEN_ENV, ...PROVIDER_ENV, 'CLAUDE_CONFIG_DIR']);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    // Windows env names are case-insensitive: drop every spelling.
    if (!drop.has(platform === 'win32' ? name.toUpperCase() : name)) env[name] = value;
  }
  env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

/** Exit code and authMethod only: 0 + "claude.ai" is a subscription, 0 + anything else is "other", non-zero is signed out. */
export function signInStateOf(run: AccountRun): SignInState | 'unknown' {
  if (run.notFound || run.status === null) return 'unknown';
  if (run.status !== 0) return 'signed_out';
  try {
    const parsed = JSON.parse(run.stdout) as { authMethod?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return 'unknown';
    return parsed.authMethod === 'claude.ai' ? 'subscription' : 'other';
  } catch {
    return 'unknown';
  }
}

export function probeSignIn(command: AccountCommand, env: NodeJS.ProcessEnv): { state: SignInState | 'unknown'; notFound: boolean } {
  const run = runAccountCommand(command, ['auth', 'status', '--json'], env, false);
  return { state: signInStateOf(run), notFound: run.notFound };
}
