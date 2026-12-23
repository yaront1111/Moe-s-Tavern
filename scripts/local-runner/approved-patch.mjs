// Host callbacks only. Approval, recipe postcheck, recording the candidate between calls and landing belong to the caller.
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { admitCandidate } from './admission.mjs';
import { allPassed, connect, dispatchFocusedChecks, landedRunCheck, owedChecks } from './check-dispatch.mjs';
import { validOwner } from './lifecycle.mjs';
import { openRunnerChannel } from './runner-client.mjs';
import { exportGit, exportSourceSnapshot, openRepository } from './source-export.mjs';
import { validateImport } from './source-snapshot.mjs';

const COMMON = ['projectPath', 'workspace', 'owner', 'workerId', 'planRevision', 'baseCommit', 'baseTree'];
const RECIPE = '.moe/recipes.json';
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const text = value => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f]/.test(value);
const requireMatch = ok => { if (!ok) throw new Error('Approved patch refused.'); };

// Copy only plain data; validateImport detaches the one byte array before the first await.
export function fields(value, keys) {
  requireMatch(Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length);
  return Object.fromEntries(keys.map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireMatch(field && Object.hasOwn(field, 'value'));
    return [key, field.value];
  }));
}

function readJob(input, checking) {
  const job = fields(input, [...COMMON, ...(checking ? ['candidateId', 'postCommit', 'tree'] : ['edit'])]);
  const workspace = fields(job.workspace, ['mode', 'path', 'branch', 'target']);
  const owner = fields(job.owner, ['taskId', 'attemptId', 'generation']);
  const { baseCommit, baseTree } = job;
  requireMatch(workspace.mode === 'worktree' && identifier(job.workerId) && Number.isSafeInteger(job.planRevision) && job.planRevision > 0
    && oid(baseCommit) && oid(baseTree) && baseCommit.length === baseTree.length);
  if (checking) requireMatch(identifier(job.candidateId) && oid(job.postCommit) && oid(job.tree) && job.tree !== baseTree);
  else job.edit = fields(job.edit, ['path', 'originalSha256', 'expectedSha256', 'bytes']);
  return { ...job, workspace, owner };
}

// Execution carries just the stored path; measurement and patch jobs also carry the workspace descriptor.
export async function workspaceAtCommit({ projectPath, workspace, owner, commit }, signal) {
  signal?.throwIfAborted();
  requireMatch(validOwner(owner) && oid(commit) && text(projectPath) && path.isAbsolute(projectPath)
    && !projectPath.split(/[\\/]/).includes('..'));
  const stored = typeof workspace !== 'string';
  const repoDir = stored ? workspace.path : workspace;
  if (repoDir === projectPath) {
    requireMatch(!stored || (workspace.mode === 'shared' && workspace.branch === null && workspace.target === null));
    const git = await exportGit(projectPath);
    const { run } = await openRepository({ git, repoDir, timeoutMs: 120_000 });
    requireMatch((await run(['rev-parse', '--verify', 'HEAD'])).toString() === commit + '\n');
    return { git, repoDir };
  }
  const branch = `moe/task/${owner.taskId}`;
  requireMatch(repoDir === path.join(projectPath, '.worktrees', owner.taskId) && path.resolve(repoDir) === repoDir
    && (!stored || (workspace.mode === 'worktree' && workspace.branch === branch && text(workspace.target))));
  for (const dir of [path.dirname(repoDir), repoDir]) requireMatch((await lstat(dir)).isDirectory());
  requireMatch((await lstat(path.join(repoDir, '.git'))).isFile());
  const git = await exportGit(repoDir, await exportGit(projectPath));
  const open = dir => openRepository({ git, repoDir: dir, timeoutMs: 120_000 }, { prefix: ['-c', 'core.hooksPath=/dev/null'],
    env: { GIT_AUTHOR_NAME: 'Moe', GIT_AUTHOR_EMAIL: 'moe@localhost', GIT_COMMITTER_NAME: 'Moe', GIT_COMMITTER_EMAIL: 'moe@localhost' } });
  const project = await open(projectPath), { root, run } = await open(repoDir);
  requireMatch(root === path.join(project.root, '.worktrees', path.basename(repoDir)));
  const dirs = ['rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'];
  const [common, control] = (await project.run(dirs)).toString().split('\n');
  const [shared, linked, head, tree] = (await run([...dirs, 'HEAD', 'HEAD^{tree}'])).toString().split('\n');
  const gitdir = await realpath(linked), gitRoot = await realpath(common);
  requireMatch(gitdir !== await realpath(control) && await realpath(shared) === gitRoot && path.dirname(gitdir) === path.join(gitRoot, 'worktrees'));
  // Check THIS gitdir's registration. Another checkout can have the same branch and commit.
  const backlink = path.join(gitdir, 'gitdir'), info = await lstat(backlink);
  requireMatch(info.isFile() && info.size <= 65536);
  requireMatch(path.resolve(gitdir, (await readFile(backlink, 'utf8')).replace(/\r?\n$/, '')) === path.join(root, '.git'));
  if (stored) await run(['check-ref-format', `refs/heads/${workspace.target}`]);
  requireMatch(head === commit && (await run(['symbolic-ref', '--no-recurse', 'HEAD'])).toString() === `refs/heads/${branch}\n`);
  return { git, repoDir, run, tree, gitdir };
}

async function workspaceAtBase(job, signal) {
  const { git, repoDir, run, tree, gitdir } = await workspaceAtCommit({ ...job, commit: job.baseCommit }, signal);
  requireMatch(tree === job.baseTree);
  const merge = await lstat(path.join(gitdir, 'MERGE_HEAD')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  requireMatch(!merge && !(await run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'])).length);
  // Porcelain can hide dirt behind assume-unchanged or skip-worktree. Only the wrapper's sparse .moe exclusion is expected.
  const flags = (await run(['ls-files', '-v', '-z'])).toString().split('\0');
  requireMatch(flags.every(row => !row || row.startsWith('H ') || row.startsWith('S .moe/')));
  signal?.throwIfAborted();
  return { git, repoDir, run };
}

async function verifyChild(run, postCommit, tree, baseCommit) {
  requireMatch(oid(postCommit));
  const commit = await run(['cat-file', 'commit', postCommit], { maxBuffer: 65536 });
  requireMatch(commit.toString().startsWith(`tree ${tree}\nparent ${baseCommit}\nauthor `));
}

export async function stageApprovedPatch(input, { signal, admit = admitCandidate } = {}) {
  try {
    const job = readJob(input, false), { edit, baseCommit, baseTree } = job;
    const candidate = validateImport([{ kind: 'file', path: edit.path, executable: false, data: edit.bytes }]);
    requireMatch(candidate.entries[0].sha256 === edit.expectedSha256 && edit.originalSha256 !== edit.expectedSha256);
    const { git, repoDir, run } = await workspaceAtBase(job, signal);
    const snapshot = await exportSourceSnapshot({ git, repoDir, commit: baseCommit });
    const original = snapshot.base.entries.find(entry => entry.path === edit.path);
    requireMatch(snapshot.tree === baseTree && !snapshot.overlay.entries.length && original?.executable === false && original.sha256 === edit.originalSha256);
    signal?.throwIfAborted();
    const { tree } = await admit({ git, repoDir, baseTree, candidate });
    requireMatch(oid(tree) && tree !== baseTree);
    signal?.throwIfAborted();
    const postCommit = (await run(['commit-tree', '--no-gpg-sign', tree, '-p', baseCommit, '-m', 'Approved patch'])).toString().trim();
    await verifyChild(run, postCommit, tree, baseCommit);
    await workspaceAtBase(job, signal);
    return Object.freeze({ ok: true, postCommit, tree });
  } catch { return Object.freeze({ ok: false, code: 'PATCH_STAGE_REFUSED' }); }
}

function approvalFor(job, context) {
  const { task, worker, workspace, servedContext: served, currentCandidate: candidate } = context;
  const { taskId, attemptId, generation } = job.owner;
  requireMatch(task.id === taskId && task.status === 'WORKING' && task.assignedWorkerId === job.workerId
    && worker.id === job.workerId && worker.currentTaskId === taskId && ['READING_CONTEXT', 'CODING'].includes(worker.status)
    && same(workspace, job.workspace));
  requireMatch(served.taskId === taskId && served.attemptId === attemptId && served.generation === generation
    && served.planRevision === job.planRevision && served.approvedPlanRevision === job.planRevision);
  requireMatch(candidate.id === job.candidateId && candidate.taskId === taskId && candidate.attemptId === attemptId
    && candidate.baseRevision === job.baseCommit && candidate.treeSha === job.tree && candidate.deliveryTarget === `refs/heads/${workspace.target}`);
  const snapshot = task.requiredCheckSnapshot, definitions = task.executionContract.requiredChecks;
  requireMatch(snapshot.version === 1 && snapshot.revision === job.baseTree && same(candidate.protectedEntries, snapshot.entries));
  const recipes = snapshot.entries.filter(entry => entry.path === RECIPE);
  requireMatch(recipes.length === 1 && oid(recipes[0].oid) && definitions.length > 0
    && definitions.every(def => def.configs.filter(name => name === RECIPE).length === 1));
  return { snapshot, recipeOid: recipes[0].oid, checks: owedChecks(context), environments: context.project.settings.checkEnvironments };
}

// Only .moe/recipes.json stays host-side. Prove its literal regular blob exists on the exact candidate.
async function verifyRecipe(job, recipeOid, signal) {
  const { run } = await workspaceAtBase(job, signal);
  await verifyChild(run, job.postCommit, job.tree, job.baseCommit);
  const listing = await run(['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', job.tree, '--', RECIPE]);
  requireMatch(['100644', '100755'].some(mode => listing.toString() === `${mode} blob ${recipeOid}\t${RECIPE}\0`));
  requireMatch((await run(['cat-file', '-t', recipeOid])).toString() === 'blob\n');
}

async function checkRecorded(job, snapshot, channel, isolated, signal) {
  const { taskId } = job.owner;
  let approval;
  async function guardedCall(tool, args) {
    signal?.throwIfAborted();
    const context = await channel.call('moe.get_context', { taskId });
    if (approval) await verifyRecipe(job, approval.recipeOid, signal); // Git state can change during the context read.
    const now = approvalFor(job, context);
    if (approval) requireMatch(same(now, approval));
    else approval = structuredClone(now);
    signal?.throwIfAborted();
    return tool === 'moe.get_context' ? context : channel.call(tool, args);
  }
  const runCheck = async input => {
    await guardedCall('moe.get_context');
    const pins = input.check.protected.filter(pin => pin.path !== RECIPE || pin.oid !== approval.recipeOid);
    requireMatch(pins.length === input.check.protected.length - 1);
    const result = await isolated({ ...input, check: Object.freeze({ ...input.check, protected: pins }) });
    requireMatch(result.outcome !== 'passed' || result.vm === 'deleted');
    return result;
  };
  const report = await dispatchFocusedChecks({ taskId, snapshot, call: guardedCall, runCheck, signal });
  requireMatch(allPassed(report) && report.results.every(result => result.vm === 'deleted'));
  await guardedCall('moe.get_context');
}

export async function checkApprovedPatch(input, { signal, open = openRunnerChannel, loadRunCheck = landedRunCheck } = {}) {
  try {
    const job = readJob(input, true), { git, repoDir, run } = await workspaceAtBase(job, signal);
    await verifyChild(run, job.postCommit, job.tree, job.baseCommit);
    const source = await exportSourceSnapshot({ git, repoDir, commit: job.postCommit });
    requireMatch(source.tree === job.tree);
    // The checkout intentionally holds the parent, not an overlay on the candidate.
    const snapshot = Object.freeze({ ...source, overlay: validateImport([]) });
    const isolated = await loadRunCheck(job.projectPath), channel = await connect(open, job.projectPath);
    try { await checkRecorded(job, snapshot, channel, isolated, signal); } finally { channel.close(); }
    signal?.throwIfAborted();
    return Object.freeze({ ok: true });
  } catch { return Object.freeze({ ok: false, code: 'PATCH_CHECK_REFUSED' }); }
}
