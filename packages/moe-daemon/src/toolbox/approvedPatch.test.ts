import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createMcpCaller } from '../__acceptance__/mcpCall.js';
import { docsLiteralReplace } from '../context/recipes/docsLiteralReplace.js';
import { instantiateRecipe, recipeInputsDigest, RECIPE_DEFINITIONS_PATH as defs } from '../context/recipes/recipe.js';
import { owedChecks } from '../delivery/policy.js';
import { openAttempt, recordContextReceipt, setAttemptPhase } from '../state/attemptStore.js';
import { recordCandidate } from '../state/candidateStore.js';
import { isAuthenticatedCheckRun, recordCheckDispatch, recordCheckObservation } from '../state/checkObservationStore.js';
import { recordCheckRun } from '../state/checkRunStore.js';
import { RECIPE_ACTOR } from '../tools/submitPlan.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION, type RecipeDefinition } from '../types/schema.js';
import { readOnlyGitEnv } from '../util/cachedPlanPaths.js';
import { gitExecutable } from '../util/gitExecutable.js';
import { applyApprovedPatch } from './approvedPatch.js';
import * as host from './host.js';
import type { ToolExecutor } from './invocation.js';
import { parseToolboxManifest } from './manifest.js';

const h = new ToolTestHarness(), slow = { timeout: 60_000 };
const seat = { taskId: 'task-1', workerId: 'worker-1', attemptId: 'attempt-2', generation: 2, sessionId: 'seat', planRevision: 1 };
const runner = { runnerId: 'runner-0123456789abcdef' }, environment = 'vm';
const doc = '\ufeffGuide 💡\r\nold link\r\n', file = 'docs/a.md';
const sha = (s: string) => hash('sha256', s), kinds = ['format-file', 'import-replace'];
const inputs = { path: file, oldText: 'old link', newText: 'π', originalSha256: sha(doc) };
const recipe: RecipeDefinition = { id: 'fix', kind: docsLiteralReplace.name, version: 1, params: { allowedPaths: ['docs'] },
  requiredChecks: [{ id: 'docs', command: 'check docs', configs: ['config'] }, { id: 'lint', command: 'lint' }] };
const task = () => h.state.getTask(seat.taskId)!;
const apply = (over = {}) => applyApprovedPatch(h.state, { ...seat, ...over });
const lateCandidate = (treeSha: string) => recordCandidate(h.state, { id: 'late', attemptId: 'attempt-1',
  taskId: seat.taskId, treeSha, baseRevision: task().recipeInstance!.commit, deliveryTarget: 'refs/heads/release' });
type Executor = ReturnType<typeof host.createPatchExecutor>;
const stage = vi.fn<Executor['stage']>(async job => {
  expect(h.state.mutex.isHeld()).toBe(false);
  const url = new URL('../../../../scripts/local-runner/approved-patch.mjs', import.meta.url);
  const { stageApprovedPatch } = await import(url.href);
  const result = await stageApprovedPatch({ ...job, projectPath: h.testDir });
  if (!result.ok) throw new Error(result.code);
  return { postCommit: result.postCommit, tree: result.tree };
});
async function dispatchChecks(job: Parameters<Executor['check']>[0], fault = '') {
  expect(h.state.mutex.isHeld()).toBe(false);
  const { candidateId, planRevision, tree } = job, t = task();
  expect(git('rev-parse', job.postCommit + '^{tree}').trim()).toBe(tree);
  for (const owed of owedChecks(h.state, t)) {
    const issue = owed.checkId === 'lint' ? fault : '';
    if (issue === 'missing' || (!owed.checkId && fault === 'gate')) continue;
    if (issue === 'wrong id') owed.checkId = 'other';
    if (issue === 'wrong revision') t.planRevision = t.approvedPlanRevision = 2;
    const { dispatch } = await recordCheckDispatch(h.state, runner,
      { ...owed, taskId: seat.taskId, planRevision: t.planRevision!, candidateId, environment });
    t.planRevision = t.approvedPlanRevision = planRevision;
    const ids = { id: 'run-' + dispatch.id, dispatchId: dispatch.id, environment };
    if (issue === 'reported') await recordCheckRun(h.state, { ...ids, ...runner, source: 'runner-observed',
      candidateId, treeSha: tree, planRevision, command: owed.command, outcome: 'passed', exitCode: 0 });
    else await recordCheckObservation(h.state, runner, { ...ids, outcome: issue === 'failed' ? 'code-failure' : 'passed',
      exitCode: issue === 'failed' ? 1 : 0 });
  }
  return { ok: true } as const;
}
const check = vi.fn<Executor['check']>(dispatchChecks);

const git = (...args: string[]) => execFileSync(gitExecutable(), ['-c', 'user.name=T', '-c', 'user.email=t@x.test', ...args],
  { cwd: h.testDir, encoding: 'utf8', env: readOnlyGitEnv() });
function producer(kind: string, path: string) {
  const imports = kind === 'import-replace', before = "import 'a';", after = "import 'b';", language = 'TypeScript';
  const expected = imports ? after : before + '\n', tool = 'fixer', end = before.length;
  const rule = JSON.stringify({ language, severity: 'warning', id: tool, rule: { pattern: before }, fix: after });
  const manifest = JSON.stringify({ protocol: 1, tools: [{ id: tool, version: '1', entry: { path: tool, sha256: sha('bin') },
    args: ['scan', '--rule=../tool/r.yaml', '--json=compact', '--custom-languages=ignore', '--', path],
    configs: [{ path: 'r.yaml', sha256: sha(rule) }], outcomes: [imports ? 'diagnostics' : 'patch'], triggers: ['on-demand'],
    environments: ['linux-x64'], scope: { read: [path], write: imports ? [] : [path] },
    limits: { timeoutMs: 1000, maxCpuSeconds: 1, maxOutputBytes: 4096 } }] });
  const { identity } = parseToolboxManifest(manifest).tools[0];
  const range = { start: { line: 0, column: 0 }, end: { line: 0, column: end }, byteOffset: { start: 0, end } };
  const stdout = Buffer.from(imports ? JSON.stringify([{ file: path, ruleId: tool, text: before, language, range }]) : expected);
  const run = vi.fn<ToolExecutor>(async ({ commit, candidateTree }) => {
    expect(h.state.mutex.isHeld()).toBe(false);
    return { outcome: 'completed', environment, exitCode: 0, source: { commit, tree: candidateTree! }, stdout };
  });
  vi.spyOn(host, 'createToolExecutor').mockReturnValue(run);
  const params = { path, originalSha256: sha(before), expectedSha256: sha(expected), tool, identity, ...(imports ? { before, after } : {}) };
  const files = { [tool]: 'bin', 'r.yaml': rule, 'moe-toolbox.json': manifest, [path]: before };
  return { run, expected, params, files, approval: { project: h.state.project!.id, tool, identity } };
}
/** The recipe's approved plan, the owner's approvals and the task worktree. No seat holds the task yet. */
async function approvedPlan(def = recipe, args: object = inputs, target = def.kind === recipe.kind ? file : 'a.ts') {
  h.init(); h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION }); h.createEpic(); h.createTask({ status: 'PLANNING' });
  h.createWorker();
  await h.state.load();
  const settings = h.state.project!.settings, workspace = join(h.testDir, '.worktrees', seat.taskId);
  Object.assign(settings, { approvalMode: 'TURBO', consolidationBranch: 'release', checkEnvironments: [environment] });
  fs.mkdirSync(dirname(join(h.testDir, target)), { recursive: true });
  const fix = def.kind === recipe.kind ? null : producer(def.kind, target);
  const recipes = [fix ? { ...def, params: fix.params } : def];
  const files = { [target]: doc, ...fix?.files, [defs]: JSON.stringify({ version: 1, recipes }), config: 'pinned' };
  for (const [path, content] of Object.entries(files)) fs.writeFileSync(join(h.testDir, path), content);
  git('init', '-q', '-b', 'release'); git('add', ...Object.keys(files)); git('commit', '-qm', 'base');
  git('worktree', 'add', '-q', '-b', 'moe/task/' + seat.taskId, workspace);
  git('-C', workspace, 'sparse-checkout', 'set', '--no-cone', '/*', '!/.moe/');
  expect(await instantiateRecipe(h.state, { taskId: seat.taskId, recipeId: def.id, inputs: fix ? {} : args }))
    .toEqual({ instantiated: true, status: 'WORKING', planRevision: seat.planRevision });
  const approval = { project: h.state.project!.id, tool: def.kind, identity: 'sha256:' + task().recipeInstance!.definitionDigest };
  Object.assign(settings, { toolbox: { approvals: fix ? [approval, fix.approval] : [approval] } });
  const executor = vi.spyOn(host, 'createPatchExecutor').mockReturnValue({ stage, check });
  return { settings, workspace, approval, executor, fix, target, expected: fix?.expected ?? '\ufeffGuide 💡\r\nπ\r\n' };
}
/** That plan with a seat set mid-step by hand, so a test can bend one field of it. */
async function fixture(...args: Parameters<typeof approvedPlan>) {
  const plan = await approvedPlan(...args), { workspace, target } = plan, t = task();
  t.assignedWorkerId = seat.workerId; t.implementationPlan[0].status = 'IN_PROGRESS';
  Object.assign(h.state.getWorker(seat.workerId)!, { status: 'CODING', currentTaskId: seat.taskId });
  await openAttempt(h.state, { ...seat, ...runner, id: 'attempt-1', workspace });
  await setAttemptPhase(h.state, 'attempt-1', 'closed');
  await openAttempt(h.state, { ...seat, ...runner, id: seat.attemptId, workspace, workspaceMode: 'worktree', executionPolicySnapshot: t.executionPolicySnapshot });
  await recordContextReceipt(h.state, { ...seat, approvedPlanRevision: 1, view: 'default', packetId: 'sha256:' + 'a'.repeat(64) });
  const snapshot = () => [git('show-ref', '--head'), git('worktree', 'list', '--porcelain'),
    git('-C', workspace, '--no-optional-locks', 'status', '--porcelain', '-uall'),
    ...[h.testDir, workspace].flatMap(dir => [fs.readFileSync(join(dir, target)),
      fs.readFileSync(git('-C', dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim())])];
  return { ...plan, t, snapshot };
}
afterEach(() => { vi.restoreAllMocks(); stage.mockReset(); check.mockReset(); h.state.clearEmitter(); h.cleanup(); });

it.each([recipe.kind, ...kinds])('%s returns only a checked tree; no checkout, publication or approval', slow, async kind => {
  const { snapshot, t, executor, target, expected } = await fixture({ ...recipe, kind }), before = snapshot(), original = structuredClone(t);
  const result = await apply();
  expect(executor).toHaveBeenCalledWith(h.testDir);
  const { candidateId, tree } = result;
  const { edit, ...basis } = stage.mock.calls[0][0];
  expect(edit.path).toBe(target);
  expect(check).toHaveBeenCalledWith({ ...basis, candidateId, tree, postCommit: expect.any(String) });
  const [commit, baseTree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').trim().split(/\s+/);
  expect(result).toStrictEqual({ candidateId, commit, baseTree, tree });
  expect(git('diff', '--name-only', commit, tree).trim()).toBe(target);
  expect(git('cat-file', 'blob', tree + ':' + target)).toBe(expected);
  expect(h.state.candidates.get(candidateId)).toMatchObject({ taskId: seat.taskId, attemptId: seat.attemptId, baseRevision: commit,
    treeSha: tree, deliveryTarget: 'refs/heads/release', protectedEntries: t.requiredCheckSnapshot!.entries });
  expect([...h.state.checkRuns.values()].map(run => [run.candidateId, run.treeSha, isAuthenticatedCheckRun(h.state, run)]))
    .toEqual([[candidateId, tree, true], [candidateId, tree, true]]);
  expect(h.state.attempts.get(seat.attemptId)!.stepCompletions).toBeUndefined();
  expect([task(), h.state.reviews.size, h.state.receipts.size, snapshot()]).toEqual([original, 0, 0, before]);
});
it.each(['dirty', 'moved'])('leaves a %s workspace alone', slow, async change => {
  const { workspace, snapshot } = await fixture();
  if (change === 'dirty') fs.appendFileSync(join(workspace, file), '!');
  else git('-C', workspace, 'commit', '--allow-empty', '-qm', 'moved');
  const before = snapshot();
  await expect(apply()).rejects.toThrow('PATCH_STAGE_REFUSED');
  expect([snapshot(), h.state.candidates.size, check.mock.calls]).toEqual([before, 0, []]);
});
it.each([...['wrong tree', 'extra byte', 'file.ts', '.moe/tasks/task-1.json'].map(change => [recipe.kind, change]),
  ...kinds.map(kind => [kind, 'file.ts'])])('%s independently rejects staged %s', slow, async (kind, change) => {
  const { snapshot, target, expected } = await fixture({ ...recipe, kind });
  fs.writeFileSync(join(h.testDir, target), expected + (change === 'extra byte' ? '!' : ''));
  git('add', target, ...(change.includes('.') ? [change] : []));
  const tree = git('write-tree').trim(), postCommit = git('commit-tree', tree, '-p', 'HEAD', '-m', 'swap').trim();
  stage.mockResolvedValueOnce({ tree: change === 'wrong tree' ? 'a'.repeat(40) : tree, postCommit });
  const before = snapshot();
  await expect(apply()).rejects.toThrow(change === 'wrong tree' ? 'measurement' : 'postcheck');
  expect([snapshot(), h.state.candidates.size, check.mock.calls]).toEqual([before, 0, []]);
});
it('never records or dispatches after host failure', slow, async () => {
  await fixture();
  stage.mockRejectedValueOnce(new Error('unavailable'));
  await expect(apply()).rejects.toThrow('unavailable');
  expect([stage.mock.calls.length, h.state.candidates.size, check.mock.calls]).toEqual([1, 0, []]);
});

it('requires the current worker, revision and served attempt even on legacy', slow, async () => {
  const { t, settings, executor } = await fixture(), attempt = h.state.attempts.get(seat.attemptId)!;
  await expect(h.state.runExclusive(() => apply())).rejects.toThrow('outside the state lock');
  for (const key of Object.keys(seat)) for (const bad of [undefined, 'wrong'])
    await expect(apply({ [key]: bad })).rejects.toThrow();
  for (const stale of [{ generation: 1 }, { planRevision: 2 }, { sessionId: 'new' }]) await expect(apply(stale)).rejects.toThrow();
  for (const [object, change] of [
    [t, { status: 'REVIEW' }], [t, { assignedWorkerId: null }], [t, { approvedPlanRevision: 2 }],
    [t.implementationPlan[0], { status: 'PENDING' }], [h.state.getWorker(seat.workerId)!, { currentTaskId: null }],
    [h.state.getWorker(seat.workerId)!, { teamId: (await h.state.createTeam({ name: 'qa', role: 'qa' })).id }],
    [attempt, { phase: 'finalizing' }], [attempt, { workspaceMode: 'shared' }], [attempt, { workerId: 'other' }],
    [attempt, { contextReceipt: undefined }], [attempt.contextReceipt!, { approvedPlanRevision: 0 }], [attempt.contextReceipt!, { planRevision: 2 }],
  ] as const) {
    const saved = { ...object };
    Object.assign(object, change);
    await expect(apply()).rejects.toMatchObject({ name: 'MoeError' });
    Object.assign(object, saved);
  }
  settings.executionProfile = 'verified-local';
  await expect(apply()).rejects.toMatchObject({ codeName: 'EXECUTION_PROFILE_NOT_READY' });
  settings.executionProfile = 'legacy';
  attempt.executionPolicySnapshot = { version: 1, profile: 'verified-local', planRevision: 1 };
  await expect(apply()).rejects.toMatchObject({ codeName: 'EXECUTION_PROFILE_NOT_READY' });
  expect(executor).not.toHaveBeenCalled();
});

async function noStage(extra = {}) {
  await expect(apply(extra)).rejects.toMatchObject({ name: 'MoeError' });
  expect(stage).not.toHaveBeenCalled();
}

it.each([recipe.kind, ...kinds])('%s requires separate owner approval, current attempt and approved checks', slow, async kind => {
  const { fix, t, settings, approval } = await fixture({ ...recipe, kind });
  const producers = fix ? [fix.approval] : [], approvals = [approval, ...producers];
  for (const extra of [{ preview: { path: file } }, { checks: [] }, { scope: 'project' }, { generation: 1 }]) await noStage(extra);
  for (const toolbox of [null, { approvals: producers }, { approvals, disabled: [kind] },
    ...[{ project: 'other' }, { tool: 'lint' }, { identity: 'sha256:' + '1'.repeat(64) }]
      .map(change => ({ approvals: [{ ...approval, ...change }, ...producers] }))]) {
    Object.assign(settings, { toolbox }); await noStage();
  }
  Object.assign(settings, { toolbox: { approvals }, checkEnvironments: [] }); await noStage();
  settings.checkEnvironments = [environment];
  const checks = t.executionContract!.requiredChecks!.splice(0);
  await noStage(); t.executionContract!.requiredChecks = checks;
  if (!fix) return;
  Object.assign(settings, { toolbox: { approvals: [approval] } }); await noStage();
  const { run } = fix, real = run.getMockImplementation()!;
  expect(run).not.toHaveBeenCalled();
  for (const id of [kind, fix.approval.tool]) {
    Object.assign(settings, { toolbox: { approvals } });
    run.mockImplementationOnce(async input => { Object.assign(settings, { toolbox: { approvals, disabled: [id] } }); return real(input); });
    await noStage();
  }
  expect(run).toHaveBeenCalledTimes(2);
});
it.each(kinds.flatMap(kind => [[kind, 'a.test.ts'], [kind, 'config.ts']]))('protects %s target %s', slow, async (kind, path) => {
  const requiredChecks = path === 'config.ts' ? [{ ...recipe.requiredChecks[0], configs: [path] }] : recipe.requiredChecks;
  const { fix } = await fixture({ ...recipe, kind, requiredChecks }, {}, path);
  await expect(apply()).rejects.toThrow('protected patch target');
  expect([stage.mock.calls, fix!.run.mock.calls]).toEqual([[], []]);
});

it('refuses drift in inputs, hash, scope, checks or base pins before staging', slow, async () => {
  const { t } = await fixture(), changed = { ...inputs, originalSha256: 'a'.repeat(64) };
  for (const mutate of [
    () => { t.recipeInstance!.inputs.newText = 'oops'; },
    () => Object.assign(t.recipeInstance!, { inputs: changed, inputsDigest: recipeInputsDigest(recipe, changed) }),
    () => t.implementationPlan[0].affectedFiles!.push('extra'),
    () => t.executionContract!.approvedScope!.push('extra'),
    () => { t.executionContract!.requiredChecks![0].command = 'other'; },
    () => { t.requiredCheckSnapshot!.entries[0].oid = 'b'.repeat(40); },
  ]) {
    const original = structuredClone(t);
    mutate(); await noStage(); Object.assign(t, original);
  }
});

it.each(['docs/tests/a.md', 'docs/x.spec.md', 'docs/AGENTS.md', 'docs/roles/worker.md', 'docs/Project Rails.md', 'docs/globalRails.md'])
  ('keeps %s off limits even with owner and plan approval', slow, async path => {
    await fixture(recipe, { ...inputs, path }, path); await noStage();
  });
it('protects every path under an assertion root', slow, async () => {
  await fixture({ ...recipe, requiredChecks: [{ ...recipe.requiredChecks[0], assertionRoots: ['docs'] }] }); await noStage();
});

it('serializes candidate admission, not the Git or VM work', slow, async () => {
  await fixture();
  const results = await Promise.allSettled([apply(), apply()]);
  expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect([h.state.candidates.size, check.mock.calls.length]).toEqual([1, 1]);
});

it.each(['replan', 'revocation', 'late candidate', 'write failure'])('does not dispatch across a %s', slow, async change => {
  const { t, settings } = await fixture(), real = stage.getMockImplementation()!;
  stage.mockImplementationOnce(async job => {
    const result = await real(job);
    if (change === 'replan') t.planRevision = 2;
    else if (change === 'revocation') Object.assign(settings, { toolbox: null });
    else if (change === 'late candidate') await lateCandidate(result.tree);
    else vi.spyOn(h.state, 'writeEntity').mockRejectedValueOnce(new Error('disk full'));
    return result;
  });
  await expect(apply()).rejects.toThrow(change === 'write failure' ? 'disk full' : 'not allowed');
  expect([stage.mock.calls.length, [...h.state.candidates.keys()], check.mock.calls])
    .toEqual([1, change === 'late candidate' ? ['late'] : [], []]);
});

it.each(['cancelled', 'cleanup failed'])('keeps the candidate and any runs after %s; no retry', slow, async reason => {
  await fixture();
  const real = check.getMockImplementation()!;
  check.mockImplementationOnce(async job => {
    if (reason === 'cleanup failed') await real(job);
    throw new Error(reason);
  });
  await expect(apply()).rejects.toThrow(reason);
  await expect(apply()).rejects.toThrow('already');
  expect([stage.mock.calls.length, check.mock.calls.length, h.state.candidates.size, h.state.checkRuns.size])
    .toEqual([1, 1, 1, reason === 'cancelled' ? 0 : 2]);
});

it('never takes a clean advisory run on the same candidate for a missing check', slow, async () => {
  const { approval, settings } = await fixture(), { files, run, approval: tool } = producer('import-replace', 'a.ts');
  for (const [path, content] of Object.entries(files)) fs.writeFileSync(join(h.testDir, path), content);
  Object.assign(settings, { toolbox: { approvals: [approval, tool] } });
  const real = run.getMockImplementation()!, { planRevision: _, ...caller } = seat, { call } = createMcpCaller(h.state);
  const clean = { moeReport: 1, tool: tool.tool, complete: true, coverage: { total: 2, checked: 2, skipped: 0 }, findings: [] };
  run.mockImplementation(async input => ({ ...await real(input), stdout: Buffer.from(JSON.stringify(clean)) }));
  const advisory = { ...caller, scope: 'task', invocationId: 'inv-' + 'a'.repeat(32) };
  check.mockImplementationOnce(async job => {
    await call('moe.toolbox', { ...advisory, action: 'run', tool: tool.tool, identity: tool.identity, args: {}, candidateId: job.candidateId });
    await vi.waitFor(async () => expect(await call('moe.toolbox', { ...advisory, action: 'result' })).toMatchObject({ advisory: true,
      outcome: 'completed', exitCode: 0, environment, source: { tree: job.tree }, report: { status: 'complete', findingCount: 0 } }), { timeout: 30_000 });
    return dispatchChecks(job, 'missing');
  });
  await expect(apply()).rejects.toThrow('missing authenticated check evidence');
  expect([task().status, h.state.checkRuns.size, h.state.reviews.size]).toEqual(['WORKING', 1, 0]);
});

it('takes one docs edit from its recipe to independent approval on a worker identity, with no model', slow, async () => {
  const { settings, expected } = await approvedPlan(), { taskId } = seat, { call } = createMcpCaller(h.state);
  await h.state.flushActivityLog();
  expect(h.state.getActivityLog().filter(e => e.event === 'PLAN_SUBMITTED').map(e => e.workerId)).toEqual([RECIPE_ACTOR]);
  await expect(h.state.updateSettings({ executionProfile: 'verified-local' })).rejects.toMatchObject({ codeName: 'EXECUTION_PROFILE_NOT_READY' });
  Object.assign(settings, { worktreeMode: 'on', deliveryPolicy: 'local-branch' });
  const claim = async (workerId: string, status: string) => {
    const { attemptId, generation } = await call('moe.claim_next_task', { workerId, statuses: [status], taskId }) as typeof seat;
    const served = { taskId, workerId, sessionId: workerId + '@run' };
    await call('moe.get_context', served);
    return { ...served, attemptId, generation };
  };
  const worker = await claim(seat.workerId, 'WORKING'), { stepId } = task().implementationPlan[0];
  await call('moe.start_step', { ...worker, stepId });
  const { candidateId, commit, tree } = await apply(worker);
  expect([...h.state.checkRuns.values()].map(run => [run.candidateId, run.treeSha, isAuthenticatedCheckRun(h.state, run)]))
    .toEqual([[candidateId, tree, true], [candidateId, tree, true]]);
  expect([task().status, task().implementationPlan[0].status, h.state.reviews.size]).toEqual(['WORKING', 'IN_PROGRESS', 0]);

  await call('moe.complete_step', { ...worker, stepId, modifiedFiles: [file] });
  await call('moe.complete_task', { ...worker, verification: { command: 'check docs', exitCode: 0 } });
  // The wrapper's part: land the checked tree itself, record it and close the attempt.
  const sha = git('commit-tree', tree, '-p', commit, '-m', 'land').trim();
  git('update-ref', 'refs/heads/release', sha, commit);
  await call('moe.record_commit', { taskId, outcome: 'committed', kind: 'completion', sha, treeId: tree, ref: 'release', role: 'worker',
    sessionId: worker.sessionId, workerId: worker.workerId, paths: [file] });
  await call('moe.finalize_attempt', { taskId, workerId: worker.workerId, runnerId: worker.workerId, attemptId: worker.attemptId,
    generation: worker.generation, outcome: 'landed', landedRevision: sha });

  const qa = await claim('qa-1', 'REVIEW');
  const approve = (id: string) => call('moe.qa_approve', { ...qa, candidateId: id, summary: 'read the landed bytes and both checks' });
  await expect(approve('other')).rejects.toMatchObject({ codeName: 'CANDIDATE_MISMATCH' });
  expect(await approve(candidateId)).toMatchObject({ status: 'DONE', deliveryPolicy: 'local-branch', warnings: [] });
  expect(git('show', 'release:' + file)).toBe(expected);
  expect([...h.state.reviews.values()]).toMatchObject([{ candidateId, reviewerId: 'qa-1', decision: 'approve' }]);
  expect([...h.state.attempts.values()].map(a => a.workerId)).toEqual([seat.workerId, 'qa-1']);
});

it.each(['missing', 'reported', 'failed', 'wrong revision', 'wrong id', 'gate', 'revoked', 'superseded', 'closed'])
  ('does not trust clean dispatch alone: %s', slow, async fault => {
    const { settings, snapshot } = await fixture(), before = snapshot();
    if (fault === 'gate') Object.assign(settings, { qualityGate: 'gate', qualityGateScope: 'everyTask' });
    check.mockImplementationOnce(async job => {
      const result = await dispatchChecks(job, fault);
      if (fault === 'revoked') settings.checkEnvironments = ['other'];
      if (fault === 'closed') await setAttemptPhase(h.state, seat.attemptId, 'closed');
      if (fault === 'superseded') await lateCandidate(job.tree);
      return result;
    });
    await expect(apply()).rejects.toMatchObject({ name: 'MoeError' });
    expect([snapshot(), check.mock.calls.length, h.state.checkRuns.size, h.state.receipts.size])
      .toEqual([before, 1, fault === 'missing' ? 1 : 2, 0]);
  });
