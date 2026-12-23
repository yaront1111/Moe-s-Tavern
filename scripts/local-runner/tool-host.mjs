// Single-use, private daemon child. Only the fork argument selects a handler.
import { isDeepStrictEqual } from 'node:util';
import { checkApprovedPatch, fields, stageApprovedPatch, workspaceAtCommit } from './approved-patch.mjs';
import { workspaceEntries } from './snapshot-transfer.mjs';
import { exportGit, exportSourceSnapshot } from './source-export.mjs';
import { validateImport } from './source-snapshot.mjs';

const unavailable = { outcome: 'unavailable', source: null, environment: null, exitCode: null, stdout: null };
const controller = new AbortController();

const toolKeys = ['projectPath', 'workspace', 'commit', 'candidateTree', 'pin', 'args', 'environments', 'owner'];

async function sourceFor({ commit, candidateTree }, { repoDir, git }, preview) {
  const base = await exportSourceSnapshot({ repoDir, commit, git });
  if (base.commit !== commit || (candidateTree !== null && base.tree !== candidateTree)) throw new Error();
  return preview ? base : { ...base, overlay: validateImport([]) };
}

async function invoke({ projectPath, pin, args, environments, owner }, snapshot) {
  const { runTool } = await import('./tool-run.mjs');
  const source = { commit: snapshot.commit, tree: snapshot.tree };
  controller.signal.throwIfAborted();
  const { outcome, environment, exitCode, stdout, failure } = await runTool({
    projectPath, snapshot, pin, args, environments, owner, signal: controller.signal,
  });
  if (outcome === 'unavailable' && failure === 'TOOL_ENVIRONMENT_NOT_APPROVED') return { ...unavailable, source, environment };
  if (outcome !== 'completed') return { ...unavailable, outcome, source };
  if (!Buffer.isBuffer(stdout) || stdout.length > pin.tool.limits.maxOutputBytes) return { ...unavailable, outcome: 'failed', source };
  return { outcome, source, environment, exitCode, stdout };
}

async function execute(input) {
  const { projectPath, workspace } = fields(input, toolKeys);
  return invoke(input, await sourceFor(input, { repoDir: workspace, git: await exportGit(projectPath) }, false));
}

async function milestoneSource(input) {
  fields(input.owner, ['taskId', 'attemptId', 'generation']);
  const workspace = await workspaceAtCommit(input, controller.signal);
  const preview = input.candidateTree === null;
  if (preview && workspace.repoDir === input.projectPath) throw new Error();
  const snapshot = await sourceFor(input, workspace, preview);
  // For a preview tree still names the base commit's tree. Only digest identifies the previewed bytes.
  const measurement = { commit: snapshot.commit, tree: snapshot.tree, digest: workspaceEntries(snapshot).digest };
  await workspaceAtCommit(input, controller.signal);
  return { snapshot, measurement };
}

async function measure(job) {
  const candidate = Object.hasOwn(job, 'tree');
  fields(job, ['projectPath', 'owner', 'workspace', 'commit', ...(candidate ? ['tree'] : [])]);
  fields(job.workspace, ['mode', 'path', 'branch', 'target']);
  if (candidate && typeof job.tree !== 'string') return unavailable;
  return (await milestoneSource({ ...job, candidateTree: candidate ? job.tree : null })).measurement;
}

async function milestone(job) {
  const { input, measurement } = fields(job, ['input', 'measurement']);
  const { workspace, environments, args } = fields(input, toolKeys);
  if (typeof workspace !== 'string' || !args || !Array.isArray(environments) || !environments.length
    || !environments.every(id => typeof id === 'string' && id)) return unavailable;
  const source = await milestoneSource(input);
  if (!isDeepStrictEqual(measurement, source.measurement)) return unavailable;
  return invoke(input, source.snapshot);
}

// The private acknowledgement binds success to this request. It is not check evidence.
async function check(input, options) {
  const result = await checkApprovedPatch(input, options);
  return result.ok === true ? { ok: true, candidateId: input.candidateId, tree: input.tree } : result;
}

const operation = process.argv[2];
const handlers = { stage: stageApprovedPatch, check, measure, milestone };
const handle = operation === undefined ? execute : Object.hasOwn(handlers, operation) && handlers[operation];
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
