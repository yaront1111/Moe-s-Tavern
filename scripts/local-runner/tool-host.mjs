// Single-use, private daemon child. No CLI, dispatch, or check evidence.
import { exportGit, exportSourceSnapshot } from './source-export.mjs';
import { validateImport } from './source-snapshot.mjs';
import { runTool } from './tool-run.mjs';

const unavailable = { outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null };
const controller = new AbortController();

async function execute({ projectPath, workspace, commit, candidateTree, pin, args, environments, owner }) {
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

if (process.connected && process.argv.length === 2) {
  const timer = setTimeout(() => { if (process.connected) process.disconnect(); }, 3_600_000);
  process.once('disconnect', () => {
    clearTimeout(timer);
    controller.abort();
  });
  process.once('message', async input => {
    const reply = await execute(input).catch(() => unavailable);
    if (process.connected) process.send(reply, error => {
      if (error) process.exitCode = 1;
      if (process.connected) process.disconnect();
    });
  });
} else process.exitCode = 1;
