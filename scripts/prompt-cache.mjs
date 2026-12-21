import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkPolicy } from './prompt-cache-policy.mjs';
import { formatUsage, renderCodexEvent } from './prompt-cache-usage.mjs';
import { createWitnessWriter } from './prompt-cache-witness.mjs';
import { createUsageReceiptWriter, finishInteractiveUsage } from './usage-receipt.mjs';

// Codex seats share the project fallback. Never truncate it
// under a reader or write task/role data to it, even during a first-launch race.
async function ensureCodexFallback(root) {
  if (!root) throw new Error('codex-fallback requires a CLI root');
  const dir = join(root, '.codex');
  const target = join(dir, 'agent-instructions.md');
  const neutral = Buffer.from('Moe role instructions are supplied by the launcher. Follow the user message for this session context.');
  await mkdir(dir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      const current = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (current?.isFile() && current.size === neutral.length && (await readFile(target)).equals(neutral)) return;
      const temp = join(dir, `.moe-instructions-${randomUUID()}.tmp`);
      const file = await open(temp, 'wx', 0o600);
      try {
        try { await file.writeFile(neutral); } finally { await file.close(); }
        await rename(temp, target);
        return;
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    } catch (error) {
      // Recheck after a conflicting Windows handle or a peer publishing
      // between lstat and read. Persistent failures still stop the launch.
      if (attempt >= 10 || !['EBUSY', 'EPERM', 'EACCES', 'ENOENT', 'EEXIST'].includes(error.code)) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

const [command, ...parameters] = process.argv.slice(2);
const [provider, project, ...args] = parameters;
try {
  if (command === 'codex-fallback') {
    await ensureCodexFallback(parameters[0]);
  } else if (command === 'check') {
    const mode = checkPolicy({ provider, project, args });
    console.log(`[prompt-cache] provider=${provider} policy=${mode} caching=provider-managed; hits require provider usage evidence`);
  } else if (command === 'claude-interactive') {
    await finishInteractiveUsage();
  } else if (command === 'usage-start' && ['claude', 'codex'].includes(provider)) {
    createUsageReceiptWriter(provider).start();
  } else if (command === 'claude-stream' || command === 'codex-stream') {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const receipts = createUsageReceiptWriter(command === 'claude-stream' ? 'claude' : 'codex');
    // Codex TOOL witnesses for the wrapper's harvest; a no-op without MOE_TOOL_WRITES_FILE.
    const witness = command === 'codex-stream' ? createWitnessWriter() : null;
    const { MOE_ACCOUNT_ID: accountId, MOE_ACCOUNT_SAMPLE_FILE: sample } = process.env;
    const leased = witness && sample && /^codex\.[1-9][0-9]{0,57}$/.test(accountId ?? '');
    const account = leased ? await import('./codex-account.mjs') : null;
    const writer = leased ? await import('./moe-account-lease.mjs') : null;
    let reported = false;
    for await (let line of lines) {
      // PS 5.1's Process.StandardInput writer prepends a UTF-8 BOM.
      line = line.replace(/^\uFEFF/, '');
      let event;
      try { event = JSON.parse(line); }
      catch { console.log(line); continue; }
      receipts.event(event);
      if (command === 'claude-stream') {
        // Leave Claude events byte-for-byte for the existing attribution and
        // display parser. Only result usage is cumulative; do not sum deltas.
        console.log(line);
        if (event?.type === 'result') {
          console.log(formatUsage('claude', event.usage));
          reported = true;
        }
      } else {
        for (const output of renderCodexEvent(event)) if (output) console.log(output);
        witness.event(event);
        if (account?.codexRefused(event)) {
          // The heartbeat and final report share this file. No provider error text leaves the stream.
          try { writer.writeSample(sample, { accountId, windows: {}, refused: true }); } catch { /* best effort */ }
        }
        if (event?.type === 'turn.completed') reported = true;
      }
    }
    receipts.finish();
    if (!reported) console.log(formatUsage(command === 'claude-stream' ? 'claude' : 'codex'));
  } else {
    throw new Error('MOE_PROMPT_CACHE_COMMAND_INVALID: expected codex-fallback <root>, check, usage-start <provider>, claude-stream, or codex-stream.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
