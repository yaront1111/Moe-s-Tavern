// Host Codex only. Ask the local app-server for account metadata, quota and folder trust.
// Only a sign-in or trust classification and numeric usage windows leave this process.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';

export function codexWindows(result) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const windows = {};
  if (!limits || (limits.limitId && limits.limitId !== 'codex')) return windows;
  for (const key of ['primary', 'secondary']) {
    const row = limits[key];
    if (!Number.isFinite(row?.usedPercent) || row.usedPercent < 0 || row.usedPercent > 100) continue;
    const name = row.windowDurationMins === 300 ? 'five_hour' : row.windowDurationMins === 10080 ? 'seven_day' : key;
    windows[name] = { percent: row.usedPercent, ...(Number.isFinite(row.resetsAt) ? { resetsAt: row.resetsAt } : {}) };
  }
  return windows;
}

// Only provider events. A transient 429 or a tool printing a quota error is not a spent account.
export function codexRefused(event) {
  if (!['turn.failed', 'error'].includes(event?.type)) return false;
  const error = event.error ?? event;
  return error.code === 'usage_limit_reached' || error.codexErrorInfo === 'usageLimitExceeded'
    || /^(?:you['’]ve hit your usage limit\b|usage limit reached\b)/i.test(error.message ?? '');
}

// On Windows codex runs below cmd.exe or codex.js. Killing only that parent would leave codex
// running, and its open stdout would keep this process alive.
function endTree(child) {
  if (process.platform !== 'win32') return child.kill();
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 });
}

const ENDED_BEFORE_INITIALIZE = Symbol('ended before initialize');

// One app-server conversation. `onReply` gets the initialize reply (id 1) and subsequent replies
// and calls finish(answer). A close before initialize is distinct from an error reply or timeout.
function askCodex(plan, env, onReply) {
  return new Promise((resolve) => {
    const child = spawn(plan.file, plan.args, { shell: plan.shell, cwd: os.homedir(), env,
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const lines = createInterface({ input: child.stdout });
    let done = false;
    let answeredInitialize = false;
    const stopChild = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) endTree(child);
    };
    const finish = (answer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      stopChild();
      resolve(answer);
    };
    const timer = setTimeout(() => finish(), 8000);
    child.on('error', () => finish());
    child.on('close', () => finish(answeredInitialize ? undefined : ENDED_BEFORE_INITIALIZE));
    child.stdin.on('error', () => {
      if (done) return;
      if (answeredInitialize) return finish();
      // A fast exit can break stdin first. Wait for close before retrying, and drain any reply.
      stopChild();
    });
    const send = (method, id, params = {}) => child.stdin.write(JSON.stringify({ method, id, params }) + '\n');
    lines.on('line', (line) => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      if (done || reply.id == null) return;
      if (reply.id === 1) answeredInitialize = true;
      if (reply.error) return finish();
      if (reply.id === 1) send('initialized', undefined);
      onReply(reply, send, finish);
    });
    send('initialize', 1, { clientInfo: { name: 'moe', version: '1' } });
  });
}

async function snapshot([plan, fallback], dir) {
  const env = { ...process.env, CODEX_HOME: dir };
  for (const name of Object.keys(env)) {
    if (/^(CODEX_(API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SQLITE_HOME|THREAD_ID)|OPENAI_(API_KEY|BASE_URL))$/i.test(name)) delete env[name];
  }
  let state = 'unknown';
  const onReply = ({ id, result }, send, finish) => {
    if (id === 1) send('account/read', 2, { refreshToken: false });
    else if (id === 2) {
      const account = result?.account;
      if (account === null) state = 'signed_out';
      else if (account?.type === 'apiKey') state = 'other';
      else if (account?.type === 'chatgpt') state = 'subscription';
      if (state !== 'subscription') return finish();
      send('account/rateLimits/read', 3);
    } else if (id === 3) finish(codexWindows(result));
  };
  let windows = await askCodex(plan, env, onReply);
  if (windows === ENDED_BEFORE_INITIALIZE && fallback) windows = await askCodex(fallback, env, onReply);
  return { state, windows: windows === ENDED_BEFORE_INITIALIZE ? {} : windows ?? {} };
}

// Whether the login in the caller's environment trusts `folder`. Codex turns the project's config
// layer off, with a reason, in a folder where its TUI stops to ask. Codex itself decides: it matches
// trust entries through the git root, worktrees and managed config. No trust entry is written.
export async function codexTrust(plan, folder) {
  if (!plan || !folder) return 'unknown';
  const layers = await askCodex(plan, process.env, ({ id, result }, send, finish) => {
    if (id === 1) send('config/read', 2, { includeLayers: true, cwd: folder });
    else if (id === 2) finish(result?.layers);
  });
  // A folder without a .codex directory has no project layer, so nothing says whether Codex will ask.
  const project = Array.isArray(layers) ? layers.filter((layer) => layer?.name?.type === 'project') : [];
  if (project.length === 0) return 'unknown';
  return project.some((layer) => layer.disabledReason) ? 'untrusted' : 'trusted';
}

export async function measureCodex(plans, id, dir, file, writeSample, holdsRefusal) {
  if (!plans[0] || !dir || !file || !/^codex\.[1-9][0-9]{0,57}$/.test(id)) return 'unknown';
  const { state, windows } = await snapshot(plans, dir);
  if (Object.keys(windows).length) {
    // At 100% the daemon parks the account for the next launch. Only a refusal
    // reported by the running CLI should cause an immediate retry of this task.
    const refused = holdsRefusal(file, id);
    writeSample(file, { accountId: id, windows, refused });
  }
  return state;
}
