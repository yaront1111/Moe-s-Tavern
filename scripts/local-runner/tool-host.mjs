// Single-use, private daemon child. Only the fork argument selects a handler.
import { checkApprovedPatch, stageApprovedPatch } from './approved-patch.mjs';
import { exportGit, exportSourceSnapshot } from './source-export.mjs';
import { validateImport } from './source-snapshot.mjs';
import { runTool } from './tool-run.mjs';

const unavailable = { outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null };
const controller = new AbortController();

async function execute(input) {
  const keys = ['projectPath', 'workspace', 'commit', 'candidateTree', 'pin', 'args', 'environments', 'owner'];
  if (Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) return unavailable;
  const { projectPath, workspace, commit, candidateTree, pin, args, environments, owner } = input;
  const git = await exportGit(projectPath);
  const base = await exportSourceSnapshot({ repoDir: workspace, commit, git });
  const source = { commit: base.commit, tree: base.tree };
  if (source.commit !== commit || (candidateTree !== null && source.tree !== candidateTree)) return unavailable;
  controller.signal.throwIfAborted();
  const snapshot = { ...base, overlay: validateImport([]) };
  const { outcome, environment, exitCode, stdout } = await runTool({
    projectPath, snapshot, pin, args, environments, owner, signal: controller.signal,
  });
  if (outcome !== 'completed') return { ...unavailable, outcome, source };
  if (!Buffer.isBuffer(stdout) || stdout.length > pin.tool.limits.maxOutputBytes) return { ...unavailable, outcome: 'failed', source };
  return { outcome, source, environment, exitCode, stdout };
}

// The private acknowledgement binds success to this request. It is not check evidence.
async function check(input, options) {
  const result = await checkApprovedPatch(input, options);
  return result.ok === true ? { ok: true, candidateId: input.candidateId, tree: input.tree } : result;
}

// Both approved-patch handlers check exact job keys before any Git or VM work.
const operation = process.argv[2];
const handle = operation === undefined ? execute
  : operation === 'stage' ? stageApprovedPatch : operation === 'check' ? check : null;
if (process.connected && process.argv.length <= 3 && handle) {
  const timer = setTimeout(() => { if (process.connected) process.disconnect(); }, operation === 'check' ? 86_400_000 : 3_600_000);
  process.once('disconnect', () => {
    clearTimeout(timer);
    controller.abort();
  });
  process.once('message', async input => {
    const reply = await handle(input, { signal: controller.signal }).catch(() => unavailable);
    // Cleanup has settled. Wait for the IPC write, not a runner WebSocket close handshake.
    if (!process.connected) process.exit(1);
    process.send(reply, error => {
      if (error || !process.connected) process.exitCode = 1;
      process.exit();
    });
  });
} else process.exitCode = 1;
