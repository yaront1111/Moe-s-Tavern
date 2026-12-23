import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_MAX_BYTES } from '../context/snapshotManifest.js';
import { captureExecutionPolicySnapshot } from '../delivery/policy.js';
import { definitionDigest } from '../delivery/requiredChecks.js';
import { openAttempt, setAttemptPhase } from '../state/attemptStore.js';
import { recordCandidate } from '../state/candidateStore.js';
import { recordCheckDispatch, recordCheckObservation } from '../state/checkObservationStore.js';
import { recordCheckRun } from '../state/checkRunStore.js';
import { recordReview } from '../state/reviewStore.js';
import { StateManager } from '../state/StateManager.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION, type Project, type ProtectedCheckDefinition } from '../types/schema.js';
import { MoeError } from '../util/errors.js';
import { parseToolboxManifest, type ToolboxManifest, type ToolboxTool } from './manifest.js';
import { assertToolTrusted, pinTool, readToolboxTrust, type ToolPin } from './trust.js';

const ENTRY = 'tools/lint.mjs';
const CONFIG = 'tools/lint.json';
const proposal = 'exc-' + 'a'.repeat(60);
const V1 = 'export const version = 1;\n';
const V2 = 'export const version = 2;\n';
const RULES = '{"rules":[]}\n';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The project's manifest, declaring one tool whose entry holds source. */
const manifestOf = (source: string, id = 'lint'): ToolboxManifest => parseToolboxManifest(JSON.stringify({
  protocol: 1,
  tools: [{
    id, version: '1.0.0', entry: { path: ENTRY, sha256: sha(source), runtime: 'node' },
    configs: [{ path: CONFIG, sha256: sha(RULES) }],
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
    scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
  }],
}));
const [M1, M2] = [manifestOf(V1), manifestOf(V2)];
const [ID1, ID2] = [M1.tools[0].identity, M2.tools[0].identity];
const approval = (project: string, identity = ID1, tool = 'lint') => ({ project, tool, identity });

const harnesses: ToolTestHarness[] = [];
afterEach(() => harnesses.splice(0).forEach(h => h.cleanup()));

/** What the owner does: edit settings.toolbox in .moe/project.json, which the file watcher then reloads. */
async function ownerSets(h: ToolTestHarness, toolbox: unknown): Promise<void> {
  const file = path.join(h.moePath, 'project.json');
  const project = JSON.parse(fs.readFileSync(file, 'utf8')) as { settings: object };
  fs.writeFileSync(file, JSON.stringify({ ...project, settings: { ...project.settings, toolbox } }));
  await h.state.load();
}

/** A loaded project holding V1 of the tool, with nothing approved. */
async function projectNamed(id: string): Promise<ToolTestHarness> {
  const h = new ToolTestHarness();
  harnesses.push(h);
  h.init();
  h.setupMoeFolder({ id, schemaVersion: CURRENT_SCHEMA_VERSION });
  fs.mkdirSync(path.join(h.testDir, 'tools'));
  fs.writeFileSync(path.join(h.testDir, ENTRY), V1);
  fs.writeFileSync(path.join(h.testDir, CONFIG), RULES);
  await h.state.load();
  return h;
}
const projectOf = (h: ToolTestHarness): Project => h.state.project as Project;

/** The refusal's message, or 'accepted'. Every refusal must be a MoeError. */
async function outcome(run: () => unknown): Promise<string> {
  try {
    await run();
    return 'accepted';
  } catch (error) {
    expect(error).toBeInstanceOf(MoeError);
    return (error as MoeError).message;
  }
}

describe('settings.toolbox', () => {
  const approvals = (over: object) => ({ approvals: [approval('proj-a'), { ...approval('proj-a'), ...over }] });

  it.each([undefined, null, {}, { toolbox: null }, { toolbox: {} }])('%j approves and disables nothing', settings => {
    expect(readToolboxTrust(settings)).toEqual({ approvals: [], disabled: [] });
  });

  it('accepts the largest lists and longest project id', () => {
    const toolbox = { approvals: Array(256).fill(approval('p'.repeat(128))), disabled: Array(64).fill('lint') };
    expect(readToolboxTrust({ toolbox })).toEqual(toolbox);
  });

  it.each<[string, unknown]>([
    ['toolbox: ', []],
    ['extra: is not a supported toolbox ', { extra: 1 }],
    ['toolbox.approvals: ', { approvals: null }],
    ['toolbox.approvals: ', { approvals: Array(257).fill(approval('proj-a')) }],
    ['toolbox.approvals[0]: ', { approvals: ['lint'] }],
    ['extra: is not a supported toolbox.approvals[1] ', approvals({ extra: 1 })],
    ['reviewTaskId: is not a supported toolbox.approvals[1] ', approvals({ reviewTaskId: 'task-1' })],
    ['toolbox.approvals[1].reviewTaskId: ', approvals({ tool: proposal, reviewTaskId: '../task-1' })],
    ['toolbox.approvals[1].reviewTaskId: ', approvals({ tool: proposal, reviewTaskId: null })],
    ['toolbox.approvals[1].project: ', approvals({ project: undefined })],
    ['toolbox.approvals[1].project: ', approvals({ project: ' ' })],
    ['toolbox.approvals[1].project: ', approvals({ project: 'p'.repeat(129) })],
    ['toolbox.approvals[1].project: ', approvals({ project: 'proj\na' })],
    ['toolbox.approvals[1].tool: ', approvals({ tool: 'Lint' })],
    ['toolbox.approvals[1].identity: ', approvals({ identity: ID1.toUpperCase() })],
    ['toolbox.approvals[1].identity: ', approvals({ identity: [ID1] })],
    ['toolbox.disabled: ', { disabled: 'lint' }],
    ['toolbox.disabled: ', { disabled: Array(65).fill('lint') }],
    ['toolbox.disabled[1]: ', { disabled: ['lint', 'l'.repeat(65)] }],
  ])('refuses at "%s"', async (at, toolbox) => {
    const refused = `[INVALID_INPUT] Invalid ${at}`;
    expect((await outcome(() => readToolboxTrust({ toolbox }))).slice(0, refused.length)).toBe(refused);
  });
});

describe('tool trust', () => {
  const trust = (toolbox: unknown, toolId = 'lint') => outcome(() =>
    assertToolTrusted({ id: 'proj-a', settings: { toolbox } as unknown as Project['settings'] }, M1, toolId));

  it('refuses an unknown or disabled tool, approved or not', async () => {
    const approvals = [approval('proj-a')];
    expect(await trust({ approvals }, 'x'.repeat(500))).toBe(`[TOOL_UNKNOWN] The toolbox manifest has no tool "${'x'.repeat(39)}…`);
    expect(await trust({ approvals, disabled: ['lint'] })).toBe('[TOOL_DISABLED] The project owner disabled tool lint in settings.toolbox');
  });

  it('refuses an unapproved tool or identity, naming the entry the owner would add', async () => {
    const refused = (note: string) => `[TOOL_NOT_APPROVED] Tool lint 1.0.0 is not approved for this project${note}. `
      + `Only the project owner approves it, by adding ${JSON.stringify(approval('proj-a'))} to settings.toolbox.approvals`;
    expect(await trust(undefined)).toBe(refused(''));
    expect(await trust({ approvals: [approval('proj-a', ID1, 'other')] })).toBe(refused(''));
    expect(await trust({ approvals: [approval('proj-a', ID2)] })).toBe(refused(' (a different identity of it is)'));
  });

  it('keeps two projects from borrowing an approval of the same tool', async () => {
    const [a, b] = [await projectNamed('proj-a'), await projectNamed('proj-b')];
    const trusted = (h: ToolTestHarness) => outcome(() => assertToolTrusted(projectOf(h), M1, 'lint'));
    await ownerSets(a, { approvals: [approval('proj-a')] });
    expect(assertToolTrusted(projectOf(a), M1, 'lint')).toEqual(M1.tools[0]);
    expect(await trusted(b)).toMatch(/^\[TOOL_NOT_APPROVED\] /);
    await ownerSets(b, { approvals: [approval('proj-a')] });
    expect(await trusted(b)).toMatch(/^\[TOOL_NOT_APPROVED\] .*"project":"proj-b"/);
    await ownerSets(b, { approvals: [approval('proj-a'), approval('proj-b')] });
    expect(await trusted(b)).toBe('accepted');
  });
});

describe('tool pins', () => {
  const pin = (h: ToolTestHarness, manifest = M1): Promise<ToolPin> =>
    pinTool({ projectRoot: h.testDir, project: projectOf(h), manifest, toolId: 'lint' });
  const pinOf = (manifest: ToolboxManifest, source: string): ToolPin => ({
    projectId: 'proj-a', tool: manifest.tools[0],
    entry: { path: ENTRY, sha256: sha(source), data: Buffer.from(source) },
    configs: [{ path: CONFIG, sha256: sha(RULES), data: Buffer.from(RULES) }],
  });
  const write = (h: ToolTestHarness, file: string, text: string) => fs.writeFileSync(path.join(h.testDir, file), text);
  const approvedProject = async (): Promise<ToolTestHarness> => {
    const h = await projectNamed('proj-a');
    await ownerSets(h, { approvals: [approval('proj-a')] });
    return h;
  };

  it.each<[string, string, (h: ToolTestHarness) => void]>([
    ['changed entry bytes', `${ENTRY} does not match the sha256 the manifest declares`, h => write(h, ENTRY, V2)],
    ['changed config bytes', `${CONFIG} does not match the sha256 the manifest declares`, h => write(h, CONFIG, '{"rules":{}}\n')],
    ['a missing entry', `${ENTRY} cannot be read (ENOENT)`, h => fs.rmSync(path.join(h.testDir, ENTRY))],
    ['a directory', `${ENTRY} is not a regular file`, h => {
      fs.rmSync(path.join(h.testDir, ENTRY));
      fs.mkdirSync(path.join(h.testDir, ENTRY));
    }],
    // Same bytes behind the link. A junction needs no symlink right, so this runs on every host.
    ['a link on the path', `${ENTRY} resolves to another path`, h => {
      fs.renameSync(path.join(h.testDir, 'tools'), path.join(h.testDir, 'moved'));
      fs.symlinkSync(path.join(h.testDir, 'moved'), path.join(h.testDir, 'tools'), 'junction');
    }],
    // The config alone fits the limit; the entry read before it does not leave room.
    ['too many bytes in total', `${CONFIG} takes the tool past ${SNAPSHOT_MAX_BYTES} bytes`,
      h => fs.truncateSync(path.join(h.testDir, CONFIG), SNAPSHOT_MAX_BYTES)],
  ])('refuses %s', async (_name, reason, drift) => {
    const h = await approvedProject();
    drift(h);
    expect(await outcome(() => pin(h))).toBe(`[TOOL_SOURCE_DRIFT] Tool lint: ${reason}`);
  });

  it('keeps an in-flight pin at V1 while the owner disables the tool and moves it to V2', async () => {
    const h = await approvedProject();
    const running = await pin(h);
    await ownerSets(h, { approvals: [approval('proj-a')], disabled: ['lint'] });
    expect(await outcome(() => pin(h))).toMatch(/^\[TOOL_DISABLED\] /);
    write(h, ENTRY, V2);
    await ownerSets(h, { approvals: [approval('proj-a')] });
    expect(await outcome(() => pin(h, M2))).toMatch(/^\[TOOL_NOT_APPROVED\] /);
    await ownerSets(h, { approvals: [approval('proj-a'), approval('proj-a', ID2)] });
    expect(await pin(h, M2)).toEqual(pinOf(M2, V2));
    expect(running).toEqual(pinOf(M1, V1));
    const { tool, entry, configs } = running;
    for (const part of [running, tool, tool.limits, tool.scope.read, tool.configs[0], entry, configs, configs[0]]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(Object.isFrozen(M1.tools[0])).toBe(false);
  });

  it('survives a daemon restart, and no settings update can change it', async () => {
    const h = await projectNamed('proj-a');
    const restart = async () => {
      h.state = new StateManager({ projectPath: h.testDir });
      await h.state.load();
    };
    const toolbox = { approvals: [approval('proj-a')], disabled: ['format'] };
    await ownerSets(h, toolbox);
    expect(await outcome(() => h.state.updateSettings({ toolbox: {} } as object))).toMatch(/^\[INVALID_INPUT\] Invalid toolbox: /);
    await h.state.updateSettings({ approvalMode: 'SPEED' });
    await restart();
    expect(projectOf(h).settings).toMatchObject({ approvalMode: 'SPEED', toolbox });
    expect(await pin(h)).toEqual(pinOf(M1, V1));
    await ownerSets(h, { ...toolbox, disabled: ['lint'] });
    await restart();
    expect(await outcome(() => pin(h))).toMatch(/^\[TOOL_DISABLED\] /);
  });

  it('rolls back by dropping an approval or by restoring an approved source', async () => {
    const h = await approvedProject();
    write(h, ENTRY, V2);
    await ownerSets(h, { approvals: [approval('proj-a'), approval('proj-a', ID2)] });
    expect((await pin(h, M2)).tool.identity).toBe(ID2);
    await ownerSets(h, { approvals: [approval('proj-a')] });
    expect(await outcome(() => pin(h, M2))).toMatch(/^\[TOOL_NOT_APPROVED\] /);
    write(h, ENTRY, V1);
    expect(await pin(h)).toEqual(pinOf(M1, V1));
  });
});

const precise = 'export default text => text.includes("problem") ? ["hit"] : [];';
const broad = 'export default () => ["hit"];';
const runner = { runnerId: 'runner-0123456789abcdef' }, environment = 'node-test';
const fixtureExits = new Map<string, number>();

/** Run only the test-owned check. Exit 2 specifically means a false positive, not a failed pin or missed hit. */
function runFixture(root: string, script: string, source: string) {
  const check = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    assert.equal(readFileSync('${ENTRY}', 'utf8'), ${JSON.stringify(source)});
    assert.equal(readFileSync('${CONFIG}', 'utf8'), ${JSON.stringify(RULES)});
    const { default: scan } = await import('../../${ENTRY}');
    assert.deepEqual(scan('a problem'), ['hit']);
    if (scan('unrelated').length !== 0) process.exitCode = 2;
  `;
  fs.mkdirSync(path.dirname(path.join(root, script)), { recursive: true });
  fs.writeFileSync(path.join(root, ENTRY), source);
  fs.writeFileSync(path.join(root, script), check);
  // One Node launch per full identity and test program. Each matrix row still has fresh stores.
  const key = script + '\0' + check;
  let exitCode = fixtureExits.get(key);
  if (exitCode === undefined) {
    const { status, error, stderr } = spawnSync(process.execPath, [script], { cwd: root, env: {}, timeout: 20_000, encoding: 'utf8' });
    if (status === null) throw error ?? new Error(stderr);
    expect(status, stderr).toBe(source === broad ? 2 : 0);
    exitCode = status;
    fixtureExits.set(key, exitCode);
  }
  const blob = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
  return { exitCode, entries: [{ path: script, oid: blob(check) }, { path: CONFIG, oid: blob(RULES) }] };
}

async function qualification(source = precise) {
  const h = await projectNamed('proj-test');
  const { state, testDir: projectRoot } = h;
  const manifest = manifestOf(source, proposal);
  const { id: toolId, identity } = manifest.tools[0];
  const checkId = identity.slice('sha256:'.length);
  const script = `tests/excellence/${checkId}.mjs`, command = `node ${script}`;
  const { exitCode, entries } = runFixture(projectRoot, script, source);
  const requiredChecks = [{ id: checkId, command, scripts: [script], configs: [CONFIG] }];
  const revision = 'a'.repeat(40);
  h.createEpic();
  const { id: taskId } = h.createTask({ status: 'DONE', planRevision: 1, approvedPlanRevision: 1,
    executionContract: { requiredChecks },
    requiredCheckSnapshot: { version: 1, revision, definitionDigest: definitionDigest(requiredChecks), entries } });
  const grant = { ...approval('proj-test', identity, toolId), reviewTaskId: taskId };
  await ownerSets(h, { approvals: [grant] });
  const project = projectOf(h);
  project.settings.checkEnvironments = [environment];
  const producer = await openAttempt(state, { taskId, ...runner, workerId: 'worker-1', workspace: projectRoot,
    executionPolicySnapshot: captureExecutionPolicySnapshot(project.settings, 1) });
  const { candidate } = await recordCandidate(state, { id: 'cand-1', taskId, attemptId: producer.id,
    baseRevision: revision, treeSha: 'b'.repeat(40), deliveryTarget: 'refs/heads/main', protectedEntries: entries });
  const binding = { taskId, candidateId: candidate.id };
  const { dispatch } = await recordCheckDispatch(state, runner, { ...binding, planRevision: 1, command, checkId, environment });
  await recordCheckObservation(state, runner, { id: 'check-1', dispatchId: dispatch.id, environment, exitCode,
    outcome: exitCode === 0 ? 'passed' : 'code-failure' });
  await setAttemptPhase(state, producer.id, 'closed');
  const review = await recordReview(state, { ...binding, id: 'review-1', reviewerId: 'qa-1', decision: 'approve', summary: 'Reviewed fixture' });
  return { state, projectRoot, project, manifest, toolId, grant, candidate, producer, review, dispatch, task: state.getTask(taskId)! };
}

type Qualification = Awaited<ReturnType<typeof qualification>>;
const lookup = ({ project, manifest, toolId, state }: Qualification) => assertToolTrusted(project, manifest, toolId, state);
const denied = { codeName: 'TOOL_NOT_APPROVED' };
const expectDenied = (q: Qualification) => expect(() => lookup(q)).toThrowError(expect.objectContaining(denied));

// The first test of each source launches runFixture's Node check, which has 20 s of its own.
it('lists and pins the precise proposal with independently reviewed, observed evidence', { timeout: 30_000 }, async () => {
  const q = await qualification();
  // The producer is closed. An open QA attempt has no producer revision.
  await openAttempt(q.state, { taskId: q.task.id, workerId: q.review.reviewerId, ...runner, workspace: q.projectRoot });
  expect(lookup(q)).toEqual(q.manifest.tools[0]);
  const pin = await pinTool(q);
  expect(pin.tool.identity).toBe(q.grant.identity);
  expect([pin.entry.data, pin.configs[0].data]).toEqual([Buffer.from(precise), Buffer.from(RULES)]);
});

it('refuses a separately pinned tool that hits even on unrelated input', { timeout: 30_000 }, async () => {
  const q = await qualification(broad);
  expectDenied(q);
  await expect(pinTool(q)).rejects.toMatchObject(denied);
});

it.each([proposal.slice(0, -1), proposal.slice(0, -1) + 'g'])('keeps ordinary trust for %s', async id => {
  const h = await projectNamed('proj-test');
  const manifest = manifestOf(V1, id);
  await ownerSets(h, { approvals: [approval('proj-test', manifest.tools[0].identity, id)] });
  expect(assertToolTrusted(projectOf(h), manifest, id)).toEqual(manifest.tools[0]);
});

it('requires live state even with a complete grant', async () => {
  const q = await qualification();
  expect(() => assertToolTrusted(q.project, q.manifest, q.toolId)).toThrowError(expect.objectContaining(denied));
  await expect(pinTool({ ...q, state: undefined })).rejects.toMatchObject(denied);
});

it('does not suggest that an exact ordinary approval suffices', async () => {
  const q = await qualification();
  Object.assign(q.project.settings, { toolbox: { approvals: [approval(q.project.id, q.grant.identity, proposal)] } });
  expect(await outcome(() => lookup(q))).toMatch(/^\[TOOL_NOT_APPROVED\] .*reviewTaskId/);
});

it('checks the proposal bytes and gives disable precedence over missing evidence', async () => {
  const q = await qualification();
  fs.writeFileSync(path.join(q.projectRoot, ENTRY), broad);
  await expect(pinTool(q)).rejects.toMatchObject({ codeName: 'TOOL_SOURCE_DRIFT' });
  Object.assign(q.project.settings, { toolbox: { disabled: [proposal] } });
  await expect(pinTool(q)).rejects.toMatchObject({ codeName: 'TOOL_DISABLED' });
});

it.each(['grant', 'environment'])('rechecks the live %s even when the caller retains the old project', async change => {
  const q = await qualification();
  expect(lookup(q)).toEqual(q.manifest.tools[0]);
  const inFlight = pinTool(q);
  const settings = { ...q.project.settings };
  if (change === 'grant') Object.assign(settings, { toolbox: { approvals: [{ ...q.grant, reviewTaskId: 'task-other' }] } });
  else settings.checkEnvironments = [];
  q.state.project = { ...q.project, settings };
  expect((await inFlight).entry.data).toEqual(Buffer.from(precise));
  expectDenied(q);
  await expect(pinTool(q)).rejects.toMatchObject(denied);
});

it.each(['reopen', 'rejection'])('refuses replay across a same-revision %s even after fresh review', async boundary => {
  const q = await qualification();
  const before = new Date(Date.parse(q.producer.startedAt) - 1).toISOString();
  const after = new Date(Date.parse(q.review.createdAt) + 1).toISOString();
  q.task.reopenCount = 1;
  q.task.reopenedAt = before;
  expect(lookup(q)).toEqual(q.manifest.tools[0]);
  q.task.reopenCount++;
  q.task.reopenedAt = boundary === 'reopen' ? after : before;
  q.task.rejectionHistory = [{ reason: 'redo', rejectedAt: boundary === 'rejection' ? after : before, reopenCount: 1 }];
  const replay = await recordCheckObservation(q.state, runner, { id: 'check-1', dispatchId: q.dispatch.id, environment,
    exitCode: 0, outcome: 'passed' });
  expect(replay.duplicate).toBe(true);
  q.state.reviews.set('review-2', { ...q.review, id: 'review-2', createdAt: after });
  expectDenied(q);
});

it.each<[string, Partial<ToolboxTool>]>([
  ['mixed triggers', { triggers: ['on-demand', 'before-review'] }],
  ['automatic only', { triggers: ['after-step'] }],
  ['mixed outcomes', { outcomes: ['diagnostics', 'summary'] }],
  ['summary only', { outcomes: ['summary'] }],
  ['write scope', { scope: { read: ['src'], write: ['src'] } }],
])('refuses an otherwise qualified proposal with %s', async (_, change) => {
  const q = await qualification();
  // Keep identity and proof fixed to isolate the shape guard (a parsed manifest already pairs write with patch).
  q.manifest = { protocol: 1, tools: [{ ...q.manifest.tools[0], ...change }] };
  expectDenied(q);
});

function changeDefinition({ task }: Qualification, change: Partial<ProtectedCheckDefinition>) {
  const definitions = task.executionContract!.requiredChecks!;
  Object.assign(definitions[0], change);
  task.requiredCheckSnapshot!.definitionDigest = definitionDigest(definitions);
}

it.each<[string, (q: Qualification) => unknown]>([
  ['split grants', ({ project, grant }) => Object.assign(project.settings, { toolbox: { approvals: [
    approval(project.id, grant.identity, proposal), { ...grant, identity: ID1 },
  ] } })],
  ['foreign approval', ({ project, grant }) => Object.assign(project.settings, { toolbox: { approvals: [{ ...grant, project: 'other' }] } })],
  ['foreign live project', q => { q.state.project = { ...q.project, id: 'other' }; }],
  ['unloaded project', q => { q.state.project = null; }],
  ['foreign epic', ({ state, task }) => { state.getEpic(task.epicId)!.projectId = 'other'; }],
  ['missing qualification', q => q.state.tasks.clear()],
  ['reopened task', q => { q.task.status = 'WORKING'; }],
  ['unreadable reopen', q => { q.task.reopenedAt = 'invalid'; }],
  ['missing round boundary', q => { q.task.reopenCount++; }],
  ['no candidate', q => q.state.candidates.clear()],
  ['newer candidate on the same tree', q => recordCandidate(q.state, { ...q.candidate, id: 'cand-2' })],
  ['missing producer', q => q.state.attempts.clear()],
  ['foreign producer', ({ state, producer }) => state.attempts.set(producer.id, { ...producer, taskId: 'other' })],
  ['stale producer', ({ state, producer }) => state.attempts.set(producer.id,
    { ...producer, executionPolicySnapshot: captureExecutionPolicySnapshot({}, 2) })],
  ['obsolete approval', q => { q.task.planRevision = 2; }],
  ['no review', q => q.state.reviews.clear()],
  ['review before candidate', ({ state, review }) => state.reviews.set(review.id, { ...review, createdAt: new Date(0).toISOString() })],
  ['another candidate reviewed', ({ state, review }) => state.reviews.set(review.id, { ...review, candidateId: 'cand-2' })],
  ['later rejection', q => recordReview(q.state, { ...q.review, id: 'review-2', decision: 'reject' })],
  ['unsatisfied delivery', q => { q.project.settings.deliveryPolicy = 'local-branch'; q.task.requiredCheckAtDone = 'other'; }],
  ['unready verified-local', q => { q.project.settings.executionProfile = 'verified-local'; }],
  ['wrong check id', q => changeDefinition(q, { id: ID1.slice(7) })],
  ['padded command', q => changeDefinition(q, { command: q.dispatch.command + ' ' })],
  ['script protected only as config', q => changeDefinition(q, { scripts: [], configs: [q.dispatch.command.slice(5), CONFIG] })],
  ['missing snapshot', q => { delete q.task.requiredCheckSnapshot; }],
  ['snapshot digest drift', q => { q.task.requiredCheckSnapshot!.definitionDigest = sha('different'); }],
  ['matching entries missing script', ({ state, candidate, task }) => {
    const entries = task.requiredCheckSnapshot!.entries.slice(1);
    task.requiredCheckSnapshot!.entries = entries;
    state.candidates.set(candidate.id, { ...candidate, protectedEntries: entries });
  }],
  ['changed fixture', q => { q.task.requiredCheckSnapshot!.entries[0].oid = 'f'.repeat(40); }],
  ['changed other protected entry', q => { q.task.requiredCheckSnapshot!.entries[1].oid = 'f'.repeat(40); }],
  ['other tree', ({ state, candidate }) => state.candidates.set(candidate.id, { ...candidate, treeSha: 'c'.repeat(40) })],
  ['no check run', q => q.state.checkRuns.clear()],
  ['other observation revision', ({ state, task, producer }) => {
    task.approvedPlanRevision = task.planRevision = 2;
    state.attempts.set(producer.id, { ...producer, executionPolicySnapshot: captureExecutionPolicySnapshot({}, 2) });
  }],
  ['malformed environment list', q => { q.project.settings.checkEnvironments = [environment, '']; }],
])('does not qualify with %s', async (_, change) => {
  const q = await qualification();
  await change(q);
  expectDenied(q);
});

it.each(['worker-1', ' WORKER-1 ', ' ', 'Excellence', ' EXCELLENCE-seat '])('rejects reviewer "%s"', async reviewerId => {
  const q = await qualification();
  q.state.reviews.set(q.review.id, { ...q.review, reviewerId });
  expectDenied(q);
});

it.each(['reported success only', 'wrong check id', 'wrong command'])('refuses a dispatch with %s', async issue => {
  const q = await qualification();
  const { state, dispatch } = q;
  state.checkRuns.clear();
  const { dispatch: second } = await recordCheckDispatch(state, runner, { ...dispatch, id: 'second',
    checkId: issue === 'wrong check id' ? 'other' : dispatch.checkId,
    command: issue === 'wrong command' ? 'other' : dispatch.command });
  const result = { id: 'check-2', dispatchId: second.id, environment, exitCode: 0, outcome: 'passed' } as const;
  if (issue === 'reported success only') await recordCheckRun(state, { ...second, ...result, source: 'runner-observed' });
  else await recordCheckObservation(state, runner, result);
  expectDenied(q);
});
