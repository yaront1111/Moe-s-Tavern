import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createCodingSnapshot, digestFiles, digestWorkload, FROZEN_STARTING_COMMIT, SOURCE_REPOSITORY,
  validateWorkload, WORKLOAD_CANDIDATE_ROOT_ENV } from './workloadSnapshot.js';
import { buildOutcomeRecord, checkPreconditions, copyToolboxReceipts, criteriaFromTap, decideStop, readComparison, readUsageReceipts,
  receiptLost, rolesFromReceipts, runAssessment, runBaselineWorkload, terminateTree, validateRecord, type RunOptions } from './baselineRun.js';
import { parseDiagnosticReport } from '../toolbox/diagnostics.js';
import { parseToolboxManifest } from '../toolbox/manifest.js';

const moeRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(cleanup.splice(0).reverse().map(fn => fn())); });
async function temp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moe-driver-test-'));
  cleanup.push(async () => {
    for (const name of await fs.readdir(root)) {
      if (!name.startsWith('moe-baseline-')) continue;
      try { const p = JSON.parse(await fs.readFile(path.join(root, name, 'processes.json'), 'utf8')); [p.daemon, ...p.seats].forEach(killGroup); } catch { /* setup may have failed */ }
      try { const p = JSON.parse(await fs.readFile(path.join(root, name, 'project-path.json'), 'utf8')); if (p.root.startsWith(path.join(os.tmpdir(), 'moe-workload-coding-'))) await fs.rm(p.root, { recursive: true, force: true }); } catch { /* no snapshot */ }
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}
async function treeDigest(dir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(entry.name);
    hash.update(entry.isDirectory() ? await treeDigest(path.join(dir, entry.name)) : await fs.readFile(path.join(dir, entry.name)));
  }
  return hash.digest('hex');
}
function fixture(hang = false) {
  const initialFiles = { 'value.mjs': 'export const value = 0;\n' };
  const assessmentFiles = { 'held-out.test.mjs': `import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const {value} = await import(pathToFileURL(process.env.${WORKLOAD_CANDIDATE_ROOT_ENV} + '/value.mjs'));
test('correct-value: returns the fixed value', async () => { ${hang ? 'await new Promise(() => {setInterval(() => {}, 1000)});' : 'assert.equal(value, 1);'} });` };
  return validateWorkload({ contractVersion: 1, id: 'defect-baseline-driver', category: 'defect',
    startingCommit: FROZEN_STARTING_COMMIT, source: { repository: SOURCE_REPOSITORY, paths: ['value.mjs'], adaptation: 'adapted', note: 'Synthetic driver fixture.' },
    intendedBehavior: 'Export value equal to 1.', initialFiles, assessmentFiles,
    snapshotDigest: digestFiles(initialFiles), assessmentDigest: digestFiles(assessmentFiles),
    rubric: { criteria: [{ id: 'correct-value', description: 'The exported value equals 1.' }], coverageTags: ['changed-requirements'] } });
}
/** The matched pair's workload. Its held-out test compares the amount: a number that only satisfies the tool's schema fails. */
function ordersWorkload() {
  const initialFiles = { 'data/orders.json': '[{"id":"a","total":"12.5"}]\n' };
  const assessmentFiles = { 'held-out.test.mjs': `import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const orders = JSON.parse(readFileSync(process.env.${WORKLOAD_CANDIDATE_ROOT_ENV} + '/data/orders.json', 'utf8'));
test('numeric-total: keeps the amount', () => { assert.deepEqual(orders, [{id: 'a', total: 12.5}]); });` };
  return validateWorkload({ ...fixture(), id: 'defect-order-total', source: { ...fixture().source, paths: ['data/orders.json'] },
    intendedBehavior: 'Store the total of order a as a number.', initialFiles, assessmentFiles,
    snapshotDigest: digestFiles(initialFiles), assessmentDigest: digestFiles(assessmentFiles),
    rubric: { criteria: [{ id: 'numeric-total', description: 'The total of order a is the number 12.5.' }], coverageTags: ['changed-requirements'] } });
}
const options = () => ({ workload: fixture(), corpusVersion: 1, moeCommit: FROZEN_STARTING_COMMIT, moeRoot });
const receipt = (overrides = {}) => ({ version: 1, taskId: 'task-one', role: 'worker', launchId: 'launch-one',
  requestedModel: 'requested-only', requestedEffort: 'high', reportedModels: ['actual-model'], ...overrides });

it('U1 receipts use reported models, requested effort and distinct task launch ids only', () => {
  const rows = [receipt(), receipt(), receipt({ taskId: 'decoy' }), receipt({ version: 2 }), '{bad', receipt({ role: 'governor' })];
  expect(rolesFromReceipts(rows, 'task-one', 'claude')).toEqual({ notes: [], roles: [
    { role: 'architect', cli: 'claude', model: null, effort: null, launches: null },
    { role: 'worker', cli: 'claude', model: 'actual-model', effort: 'high', launches: 1 },
    { role: 'qa', cli: 'claude', model: null, effort: null, launches: null },
  ] });
  expect(rolesFromReceipts([receipt({ reportedModels: [] })], 'task-one', 'claude').roles[1].model).toBeNull();
  const mixed = rolesFromReceipts([receipt(), receipt({ launchId: 'two', requestedEffort: 'max', reportedModels: ['other'] })], 'task-one', 'claude');
  expect(mixed.roles[1]).toMatchObject({ model: null, effort: null, launches: 2 });
  expect(mixed.notes).toHaveLength(1);
  expect(rolesFromReceipts([receipt({ requestedEffort: null })], 'task-one', 'claude').roles[1].effort).toBeNull();
  expect(mixed.notes[0].length).toBeLessThanOrEqual(200);
});
it('U1 reads bounded regular receipts, skips malformed lines and directories without echoing content', async () => {
  const dir = await temp();
  await fs.writeFile(path.join(dir, 'one.jsonl'), JSON.stringify(receipt()) + '\nSECRET-BROKEN\n');
  await fs.mkdir(path.join(dir, 'directory.jsonl'));
  const result = await readUsageReceipts(dir);
  expect(result.rows).toEqual([receipt()]);
  expect(result.malformedLines).toBe(1);
  expect(JSON.stringify(result.notes)).not.toContain('SECRET');
  await fs.writeFile(path.join(dir, 'large-line.jsonl'), 'x'.repeat(256 * 1024 + 1) + '\n');
  expect((await readUsageReceipts(dir)).malformedLines).toBe(2);
  const missing = await readUsageReceipts(path.join(dir, 'missing'));
  expect(missing.rows).toEqual([]);
  expect(missing.notes.length).toBeGreaterThan(0);
});
// An NT file symlink needs SeCreateSymbolicLinkPrivilege (elevation or Developer Mode); POSIX always runs the link case.
const canSymlink = process.platform !== 'win32' || (() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'moe-symlink-probe-'));
  try { symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'file'); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') return false; throw e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
})();
it.runIf(canSymlink)('U1 never follows a receipt symlink', async () => {
  const dir = await temp();
  await fs.writeFile(path.join(dir, 'one.jsonl'), JSON.stringify(receipt()) + '\n');
  await fs.symlink(path.join(dir, 'one.jsonl'), path.join(dir, 'link.jsonl'));
  expect(await readUsageReceipts(dir)).toEqual({ rows: [receipt()], malformedLines: 0, notes: [] });
});
it('U2 TAP handles nested lines, failure dominance, absent ids, comments and bounded output', () => {
  const output = 'ok 1 - a: pass\n    ok 2 - b: nested\nnot ok 3 - a: fail\nok 4 - decoy: pass\n# ok 5 - c: spoof\n';
  expect(criteriaFromTap(output, ['a', 'b', 'c'])).toEqual([
    { id: 'a', result: 'fail' }, { id: 'b', result: 'pass' }, { id: 'c', result: 'not-run' },
  ]);
  expect(criteriaFromTap('x'.repeat(1024 * 1024) + '\nok 1 - a: beyond cap', ['a'])[0].result).toBe('not-run');
});
it('U3 assesses a separate held-out snapshot against the final candidate, never copying tests to coding', async () => {
  const workload = fixture();
  const coding = await createCodingSnapshot(workload); cleanup.push(() => coding.dispose());
  expect(await fs.readdir(coding.root)).toEqual(['value.mjs']);
  const failed = await runAssessment(workload, coding.root, { timeoutMs: 30_000 });
  expect(failed).toMatchObject({ ran: true, exitCode: 1, criteria: [{ id: 'correct-value', result: 'fail' }] });
  await fs.writeFile(path.join(coding.root, 'value.mjs'), 'export const value = 1;\n');
  expect(await runAssessment(workload, coding.root, { timeoutMs: 30_000 })).toMatchObject({ ran: true, exitCode: 0, criteria: [{ id: 'correct-value', result: 'pass' }] });
  expect(await fs.readdir(coding.root)).toEqual(['value.mjs']);
}, 90_000);
// terminateTree signals POSIX process groups; on win32 process.kill(-pid) throws ESRCH, so a hung assessment is never killed and outlives the run.
it.skipIf(process.platform === 'win32')('U3 assessment timeout preserves not-run and a null exit', async () => {
  const coding = await createCodingSnapshot(fixture()); cleanup.push(() => coding.dispose());
  expect(await runAssessment(fixture(true), coding.root, { timeoutMs: 100 })).toEqual({ ran: true, exitCode: null,
    criteria: [{ id: 'correct-value', result: 'not-run' }], reason: 'assessment timed out' });
});
it.each(['completed', 'capped', 'failed', 'aborted'] as const)('U4 %s record is accepted unchanged; unknowns stay null', async status => {
  const record = buildOutcomeRecord({ ...options(), startedAt: 1000, wallClockMs: status === 'capped' ? 3_600_000 : 500,
    status, assessment: { ran: false, exitCode: null, criteria: [{ id: 'correct-value', result: 'not-run' }], reason: 'not started' } });
  expect(await validateRecord(record, moeRoot)).toEqual(record);
  expect(record.run.wallClockCapMs).toBe(3_600_000);
  expect(record.run.endedAt).toBe(new Date(1000 + record.run.wallClockMs).toISOString());
  expect(record.latency.firstCodeChangeMs).toBeNull();
  expect(record.retrieval).toEqual({ sourceRetrievals: null, retrievedBytes: null });
  expect(record.moeOutcome.repairAttempts).toBeNull();
});
it('U4 completedAt fixes timing at the cap even with a late poll; skew cannot mint completion', () => {
  const task = { status: 'DONE', completedAt: new Date(1100).toISOString() };
  expect(decideStop(task, 1000, 100, 2000)).toEqual({ status: 'completed', wallClockMs: 100 });
  expect(decideStop({ ...task, completedAt: new Date(999).toISOString() }, 1000, 100, 1200)).toEqual({ status: 'capped', wallClockMs: 200 });
  expect(decideStop({ status: 'WORKING' }, 1000, 100, 1050)).toBeNull();
  expect(decideStop({ status: 'WORKING' }, 1000, 100, 1100)).toEqual({ status: 'capped', wallClockMs: 100 });
});
async function until(condition: () => Promise<boolean>, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!(await condition())) { if (Date.now() >= end) throw new Error('condition timed out'); await delay(25); }
}
const killGroup = (pid: number) => { try { if (pid > 0) process.kill(-pid, 'SIGKILL'); } catch { /* already reaped */ } };
const dead = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; } };
it.skipIf(process.platform === 'win32')('U5 terminates the complete detached process tree', async () => {
  const dir = await temp();
  const child = spawn('bash', ['-c', `trap 'wait; exit' TERM; bash -c 'trap "wait; exit" TERM; sleep 60 & echo $! > "$1/grandchild"; wait' bash "$1" & echo $! > "$1/child"; wait`, 'bash', dir], { detached: true, stdio: 'ignore' });
  cleanup.push(async () => { killGroup(child.pid!); });
  await until(async () => existsSync(path.join(dir, 'grandchild')));
  const pids = [child.pid!, ...await Promise.all(['child', 'grandchild'].map(async name => Number(await fs.readFile(path.join(dir, name), 'utf8'))))];
  await terminateTree(child, 500);
  await until(async () => pids.every(dead));
  pids.forEach(pid => expect(dead(pid)).toBe(true));
});
it.skipIf(process.platform === 'win32')('U5 escalates a group ignoring TERM', async () => {
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); console.log("ready"); setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  cleanup.push(async () => { killGroup(child.pid!); });
  await new Promise(resolve => child.stdout!.once('data', resolve));
  expect(await terminateTree(child, 50)).toBe(true);
  await until(async () => dead(child.pid!));
});
it('U6 rejects invalid inputs and missing artifacts before creating directories', async () => {
  const before = (await fs.readdir(os.tmpdir())).filter(n => n.startsWith('moe-baseline-'));
  await expect(checkPreconditions({ ...options(), moeCommit: 'BAD' })).rejects.toThrow();
  await expect(checkPreconditions({ ...options(), workload: { ...fixture(), id: '../escape' } })).rejects.toThrow();
  for (const missing of ['packages/moe-daemon/dist/index.js', 'packages/moe-proxy/dist/index.js', 'scripts/moe-agent.sh']) {
    const root = await temp();
    for (const f of ['packages/moe-daemon/dist/index.js', 'packages/moe-proxy/dist/index.js', 'scripts/moe-agent.sh', 'scripts/moe-call.sh', 'scripts/baseline-report.mjs']) {
      if (f !== missing) { await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true }); await fs.writeFile(path.join(root, f), ''); }
    }
    await expect(checkPreconditions({ ...options(), moeRoot: root })).rejects.toThrow(/.{1,200}/);
  }
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  await expect(checkPreconditions(options())).rejects.toThrow(/POSIX/);
  expect((await fs.readdir(os.tmpdir())).filter(n => n.startsWith('moe-baseline-'))).toEqual(before);
});

const PINS = [{ role: 'architect', cli: 'claude', model: 'claude-plan', effort: 'high' },
  { role: 'worker', cli: 'claude', model: 'claude-code', effort: 'medium' }, { role: 'qa', cli: 'claude', model: 'claude-check', effort: 'max' }];
/** A copy of examples/toolbox with a comparison config beside its manifest. tap-summary declares no runtime here. */
async function comparisonFixture() {
  const dir = await temp(); const manifestFile = path.join(dir, 'moe-toolbox.json');
  await fs.cp(path.join(moeRoot, 'examples/toolbox'), dir, { recursive: true });
  const raw = JSON.parse(await fs.readFile(manifestFile, 'utf8')); delete raw.tools[0].entry.runtime;
  await fs.writeFile(manifestFile, JSON.stringify(raw));
  const config = { version: 1, corpusVersion: 1, moeCommit: FROZEN_STARTING_COMMIT, wallClockCapMs: 90_000, roles: structuredClone(PINS),
    tools: parseToolboxManifest(JSON.stringify(raw)).tools.map(({ id, identity }) => ({ tool: id, identity })) };
  const file = path.join(dir, 'comparison.json');
  const save = () => fs.writeFile(file, JSON.stringify(config)); await save();
  return { dir, file, config, save };
}
const TOOL_FILES = ['moe-toolbox.json', 'tools/orders-schema.mjs', 'tools/orders.schema.json', 'tools/tap-summary.mjs'];
it('U7 a comparison keeps the config, the manifest and the pinned tool bytes for either arm', async () => {
  const { dir, file, config } = await comparisonFixture();
  for (const arm of ['before', 'after']) {
    const comparison = await readComparison(file, arm, { environment: 'local-vm', moeRoot });
    expect(comparison).toMatchObject({ arm, config, environments: ['local-vm'] });
    expect([...comparison.files.keys()].sort()).toEqual(TOOL_FILES);
    for (const [name, { data, mode }] of comparison.files) {
      expect(data.toString()).toBe(await fs.readFile(path.join(dir, name), 'utf8'));
      expect(mode).toBe(name === 'tools/tap-summary.mjs' ? 0o755 : 0o644);
    }
  }
});
type Fixture = Awaited<ReturnType<typeof comparisonFixture>>;
it.each<[string, (f: Fixture) => unknown, string]>([
  ['a file that is not JSON', f => fs.writeFile(f.file, '{SECRET'), 'the comparison file is not readable JSON'],
  ['an invalid config', f => { f.config.wallClockCapMs = 0; return f.save(); }, 'comparison.wallClockCapMs: must be a safe integer >= 1'],
  ['mixed CLIs', f => { f.config.roles[2].cli = 'codex'; return f.save(); }, 'comparison.roles must name one cli, claude or codex'],
  ['a CLI without usage receipts', f => { f.config.roles.forEach(r => { r.cli = 'gemini'; }); return f.save(); }, 'comparison.roles must name one cli, claude or codex'],
  ['an unknown tool', f => { f.config.tools[1].tool = 'absent'; return f.save(); }, 'tool absent: TOOL_UNKNOWN'],
  ['another identity', f => { f.config.tools[1].identity = f.config.tools[0].identity; return f.save(); }, 'tool orders-schema: TOOL_NOT_APPROVED'],
  ['an edited tool file', f => fs.appendFile(path.join(f.dir, 'tools/orders.schema.json'), ' '), 'tool orders-schema: TOOL_SOURCE_DRIFT'],
  ['a missing manifest', f => fs.rm(path.join(f.dir, 'moe-toolbox.json')), 'moe-toolbox.json beside the comparison file is not readable'],
])('U7 refuses %s in both arms', async (_name, damage, reason) => {
  const f = await comparisonFixture(); await damage(f);
  for (const arm of ['before', 'after']) await expect(readComparison(f.file, arm, { moeRoot })).rejects.toThrow(new Error(reason));
});
it('U7 refuses another arm, and a run of another commit or corpus before creating a directory', async () => {
  const { file } = await comparisonFixture(); const parentDir = await temp();
  await expect(readComparison(file, 'during', { moeRoot })).rejects.toThrow('arm must be before or after');
  const comparison = await readComparison(file, 'after', { moeRoot });
  for (const change of [{ moeCommit: 'a'.repeat(40) }, { corpusVersion: 2 }]) {
    await expect(runBaselineWorkload({ ...options(), parentDir, comparison, ...change })).rejects.toThrow('the corpus version or Moe commit is not the one the config pins');
  }
  expect(await fs.readdir(parentDir)).toEqual([]);
});
it.each<[string, (file: string) => Promise<unknown>, number]>([
  ['a blank receipt', file => fs.writeFile(file, ' \n'), 1],
  ['a non-file receipt', file => fs.mkdir(file), 0],
])('U8 %s makes only comparison coverage incomplete', async (_name, create, emptyFiles) => {
  const dir = await temp(); await create(path.join(dir, 'launch.jsonl'));
  const legacy = { rows: [], malformedLines: 0, notes: [] };
  expect(await readUsageReceipts(dir)).toEqual(legacy);
  expect(await readUsageReceipts(dir, true)).toEqual({ ...legacy, emptyFiles, notes: ['receipt data unavailable or over limit'] });
});
it('U8 a seat lost a receipt when its wrapper says so or its log was cut', () => {
  const lost = (output: string, truncated = false) => receiptLost({ output: () => output, truncated: () => truncated });
  expect(lost('[OK] ready\n[usage] MOE_USAGE_REPORT_UNAVAILABLE\n')).toBe(true);
  expect(lost('[OK] ready\n', true)).toBe(true);
  // One failed append is no loss: the final row can still arrive.
  expect(lost('[usage-receipt] MOE_USAGE_RECEIPT_WRITE_FAILED; usage receipt unavailable.\n')).toBe(false);
});
it.each<[string, (store: string) => Promise<unknown>]>([
  ['an oversized receipt', async store => { await fs.writeFile(path.join(store, 'b.json'), ''); await fs.truncate(path.join(store, 'b.json'), 16 * 1024 * 1024); }],
  ['a link', store => canSymlink ? fs.symlink(path.join(store, 'a.json'), path.join(store, 'b.json')) : fs.mkdir(path.join(store, 'b.json'))],
])('U8 %s leaves no toolbox archive, never a shorter one', async (_name, damage) => {
  const project = await temp(); const archive = await temp(); const store = path.join(project, '.moe/receipts/toolbox');
  await fs.mkdir(store, { recursive: true }); await fs.writeFile(path.join(store, 'a.json'), '{}'); await damage(store);
  await expect(copyToolboxReceipts(project, archive)).rejects.toThrow();
  expect(existsSync(path.join(archive, '.moe/receipts/toolbox'))).toBe(false);
});

const fakeCli = `#!/usr/bin/env node
const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
if (process.argv.includes('--version')) { console.log('fake-claude 1.0'); process.exit(0); }
if (process.argv.includes('auth')) { console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',subscriptionType:'max'})); process.exit(0); }
const env = process.env, role = env.MOE_WORKER_ID.split('-')[0];
const arg = flag => process.argv[process.argv.indexOf(flag)+1];
const model = arg('--model'), effort = arg('--effort');
fs.appendFileSync(env.FAKE_CLAUDE_LOG, JSON.stringify({role,model,effort,pid:process.pid,home:env.HOME,ambient:env.MOE_UNRELATED_SECRET??null})+'\\n');
function call(tool,args={}) {
  const output=cp.execFileSync('bash',[env.FAKE_MOE_ROOT+'/scripts/moe-call.sh',tool,JSON.stringify(args),'--project',env.MOE_PROJECT_PATH], {encoding:'utf8',timeout:15000});
  const result=JSON.parse(output); if(result.error || result.success === false || result.code) throw new Error('fake tool failed '+tool+': '+output); return result;
}
const context=call('get_context'); const task=context.task, taskId=task.id, mode=env.FAKE_MODE;
// The one file the worker writes, and the check that it runs and QA repeats.
const [target,text,command]=mode==='orders'
  ? ['data/orders.json','[{"id":"a","total":12.5}]\\n','node -p "require(\\'./data/orders.json\\')[0].total.toFixed(2)"']
  : ['value.mjs','export const value = 1;\\n','node --check value.mjs'];
const silent={hang:'worker',before:'qa',empty:'qa'}[mode]===role; // this launch never prints its result
const usage={input_tokens:7,output_tokens:3};
if(['late','empty','unprepared','deleted','orders'].includes(mode)) {
  Object.assign(usage,{cache_read_input_tokens:0,cache_creation_input_tokens:0});
  const dir=path.join(env.MOE_PROJECT_PATH,'logs/moe-usage');
  if(role==='qa'&&['late','empty'].includes(mode)) {
    // Simulate usage-session's precreated file when the best-effort pending append failed.
    const file=fs.readdirSync(dir).map(name=>path.join(dir,name)).find(f=>JSON.parse(fs.readFileSync(f,'utf8').split('\\n')[0]).role===role);
    fs.truncateSync(file);
  }
  // A seat that tidies its tree: git shows logs/ as untracked.
  if(role==='worker'&&mode==='deleted') fs.rmSync(dir,{recursive:true});
}
const stray=()=>fs.writeFileSync(env.MOE_PROJECT_PATH+'/logs/moe-usage/stray.jsonl',JSON.stringify({version:1,role,launchId:'stray',requestedModel:model,requestedEffort:'low'})+'\\n');
if(mode==='stray') stray();
const save=(name,value)=>fs.writeFileSync(env.FAKE_PID_DIR+'/'+name+'.json',JSON.stringify(value));
const found=role==='worker'&&['before','after','orders'].includes(mode)?call('toolbox',{action:'search'}):null;
if(found) save('search',found);
if(mode==='orders'&&found?.tools.some(tool=>tool.id==='orders-schema')) {
  const {id:tool,identity}=call('toolbox',{action:'describe',tool:'orders-schema'}), deadline=Date.now()+20000;
  const run={scope:'task',taskId,invocationId:'inv-'+require('node:crypto').randomBytes(16).toString('hex')};
  call('toolbox',{action:'run',...run,tool,identity,args:{data:target}});
  let result; while((result=call('toolbox',{action:'result',...run})).outcome==='pending') {
    if(Date.now()>deadline) throw new Error('no tool result in time');
    cp.execFileSync('sleep',['0.2']);
  }
  save('result',result);
  if(result.report?.findingCount!==1) throw new Error('this worker corrects one reported finding');
}
if(role==='worker'&&mode==='after') {
  const {id:tool,identity}=call('toolbox',{action:'describe',tool:'tap-summary'}), invocationId='inv-'+'0'.repeat(32), dir=env.MOE_PROJECT_PATH+'/.moe/receipts/toolbox';
  const receipt={key:{invocationId,tool,identity,binding:{owner:{taskId}}},startedAt:1000,finishedAt:1250};
  const sha256=require('node:crypto').createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(dir+'/'+invocationId+'.json',JSON.stringify({receipt,sha256},null,3)+'\\n');
}
if(role==='architect') call('submit_plan',{taskId,steps:[{description:'Correct '+target+' and verify with '+command+'.',affectedFiles:[target]}]});
if(role==='worker') {
  const stepId=task.implementationPlan[0].stepId; call('start_step',{taskId,stepId});
  if(env.FAKE_MODE==='hang') {
    const child=cp.spawn('sleep',['120']); fs.writeFileSync(env.FAKE_PID_DIR+'/pids',JSON.stringify([process.pid,child.pid]));
    process.on('SIGTERM',()=>{child.kill('SIGTERM');child.on('exit',()=>process.exit(0));});
    setInterval(()=>{},1000);
  } else {
    fs.writeFileSync(target,text);
    cp.execSync(command);
    call('complete_step',{taskId,stepId,modifiedFiles:[target],note:'Fake CLI fixture only.'});
    call('complete_task',{taskId,verification:{command,exitCode:0,outputTail:'passed'}});
  }
}
if(role==='qa') { cp.execSync(command); call('qa_approve',{taskId,candidateId:context.currentCandidate?.id,summary:'Fake fixture: '+command+' passed.'});
  if(['after','late','late-stray'].includes(mode)) cp.execFileSync('sleep',['2']);
  if(mode==='late-stray') stray();
  if(silent) setInterval(()=>{},1000); }
if(!silent) console.log(JSON.stringify({type:'result',subtype:'success',session_id:role,modelUsage:{[model]:{}},usage,result:'fixture done'}));
`;
const runnable = process.platform !== 'win32' && ['bash', 'python3', 'git'].every(cmd => spawnSync(cmd, ['--version']).status === 0)
  && ['moe-daemon', 'moe-proxy'].every(pkg => existsSync(path.join(moeRoot, `packages/${pkg}/dist/index.js`)));
async function fakeOptions(mode = 'fix') {
  const root = await temp(); const bin = path.join(root, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'claude'), fakeCli, { mode: 0o700 });
  // Node for the wrappers, except that QA's usage-session.mjs gets no metadata and creates no receipt.
  const node = path.join(bin, 'node-unprepared');
  await fs.writeFile(node, `#!/usr/bin/env bash
case "$MOE_WORKER_ID $1" in qa-*/usage-session.mjs) export MOE_USAGE_CONTEXT_JSON=null;; esac
exec '${process.execPath}' "$@"
`, { mode: 0o700 });
  return { ...options(), sourceDirty: true, parentDir: root, capMs: 60_000, pollMs: 50, killGraceMs: 500,
    seatEnv: { PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_LOG: path.join(root, 'launches.jsonl'),
      FAKE_MODE: mode, FAKE_PID_DIR: root, FAKE_MOE_ROOT: moeRoot, ...(mode === 'unprepared' && { MOE_NODE_COMMAND: node }) } };
}
async function assertStopped(root: string) {
  const pids = JSON.parse(await fs.readFile(path.join(root, 'processes.json'), 'utf8')) as { daemon: number; seats: number[] };
  expect(pids.seats.length).toBeLessThanOrEqual(3);
  await until(async () => [pids.daemon, ...pids.seats].every(dead));
}
async function registerResult(result: Awaited<ReturnType<typeof runBaselineWorkload>>, started = true) {
  if (started) await assertStopped(result.runRoot); else expect(existsSync(path.join(result.runRoot, 'processes.json'))).toBe(false);
  const project = (JSON.parse(await fs.readFile(path.join(result.runRoot, 'project-path.json'), 'utf8')) as { root: string }).root;
  cleanup.push(() => fs.rm(project, { recursive: true, force: true }));
  return project;
}
async function launches(file: string): Promise<Array<{ role: string; model: string; effort: string; pid: number; home: string; ambient: string | null }>> {
  return (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}
describe.runIf(runnable)('real daemon and wrapper, fake agent only', () => {
  it('E1 completed run is accepted unchanged, joins usage and preserves boundaries/defaults', async () => {
    const opts = await fakeOptions();
    const sentinel = await temp(); await fs.writeFile(path.join(sentinel, 'sentinel'), 'unchanged');
    const scriptBefore = await treeDigest(path.join(moeRoot, 'scripts'));
    vi.stubEnv('HOME', sentinel); vi.stubEnv('MOE_WORKER_ID', 'foreign-seat');
    vi.stubEnv('MOE_UNRELATED_SECRET', 'never-in-seat');
    const cwd = process.cwd(); process.chdir(sentinel);
    let result: Awaited<ReturnType<typeof runBaselineWorkload>>;
    try { result = await runBaselineWorkload(opts); } finally { process.chdir(cwd); vi.unstubAllEnvs(); }
    const project = await registerResult(result); const { record } = result;
    expect(await validateRecord(record, moeRoot)).toEqual(record);
    expect(JSON.parse(await fs.readFile(result.recordPath, 'utf8'))).toEqual(record);
    expect(result.recordPath).toBe(path.join(result.runRoot, 'records', opts.workload.id + '.json'));
    expect(record.run).toMatchObject({ status: 'completed', moeCommit: opts.moeCommit, repetition: 1, repetitionsPlanned: 1, cliVersion: 'fake-claude 1.0', platform: process.platform, nodeVersion: process.version });
    expect(record.run.wallClockMs).toBeLessThanOrEqual(opts.capMs);
    const logged = await launches(opts.seatEnv.FAKE_CLAUDE_LOG);
    for (const r of record.run.roles) {
      const entries = logged.filter(l => l.role === r.role);
      expect(entries).toHaveLength(1);
      expect(r).toEqual({ role: r.role, cli: 'claude', model: entries[0].model, effort: entries[0].effort, launches: entries.length });
    }
    expect(logged.every(l => l.home === path.join(result.runRoot, 'home') && l.ambient === null)).toBe(true);
    expect(record.moeOutcome).toEqual({ finalStatus: 'DONE', qaApprovals: 1, qaRejections: 0, reopenCount: 0, plannerSessions: 1, repairAttempts: null });
    expect(record.assessment).toMatchObject({ ran: true, exitCode: 0, criteria: [{ id: 'correct-value', result: 'pass' }] });
    expect(record.latency.firstCodeChangeMs).toBeNull();
    expect(record.retrieval).toEqual({ sourceRetrievals: null, retrievedBytes: null });
    expect(record.notes.join(' ')).toContain('dirty'); expect(record.notes.join(' ')).toContain('TURBO'); expect(record.notes.join(' ')).toContain('FAKE_MODE');
    const task = JSON.parse(await fs.readFile(path.join(project, '.moe/tasks', record.run.usageTaskId! + '.json'), 'utf8'));
    expect(task.commits.some((c: { kind: string; sha: string }) => c.kind === 'completion' && /^[0-9a-f]{40}$/.test(c.sha))).toBe(true);
    expect(task.definitionOfDone).toEqual(opts.workload.rubric.criteria.map(c => c.description));
    expect(await fs.readFile(path.join(sentinel, 'sentinel'), 'utf8')).toBe('unchanged');
    expect(await fs.readdir(sentinel)).toEqual(['sentinel']);
    expect(await treeDigest(path.join(moeRoot, 'scripts'))).toBe(scriptBefore);
    expect(spawnSync('git', ['-C', project, 'remote'], { encoding: 'utf8' }).stdout).toBe('');
    const rootCommit = spawnSync('git', ['-C', project, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    expect(spawnSync('git', ['-C', project, 'show', '-s', '--format=%s', rootCommit], { encoding: 'utf8' }).stdout.trim()).toBe('baseline initial snapshot');
    expect(existsSync(path.join(result.runRoot, 'home/.moe'))).toBe(true);
    const usageDir = path.join(result.runRoot, 'usage', opts.workload.id);
    const usageModule = await import(pathToFileURL(path.join(moeRoot, 'scripts/usage-report.mjs')).href);
    const baselineModule = await import(pathToFileURL(path.join(moeRoot, 'scripts/baseline-report.mjs')).href);
    const usage = usageModule.buildUsageReport(usageDir);
    const report = baselineModule.buildBaselineReport({ records: [record], usageByWorkload: { [opts.workload.id]: usage } });
    expect(report.rows[0].usage.status).toBe('observed');
    expect(report.rows[0].acceptance).toBe('accepted');
  }, 240_000);
  it('E2 caps once, kills trees and preserves partial task and usage observations', async () => {
    // The worker reaches its hang only after daemon start, the architect's plan and its own
    // pre-flight: 22.9s on a macOS host whose endpoint security vets every exec. The cap must
    // fall after that, so both budgets leave headroom.
    const opts = await fakeOptions('hang'); opts.capMs = 45_000;
    const stopIdleSeat = until(async () => existsSync(path.join(opts.parentDir, 'pids')), 40_000).then(async () => {
      const runDir = (await fs.readdir(opts.parentDir)).find(n => n.startsWith('moe-baseline-'))!;
      const pids = JSON.parse(await fs.readFile(path.join(opts.parentDir, runDir, 'processes.json'), 'utf8'));
      process.kill(-pids.seats[2], 'SIGTERM'); // intentional early seat exit; no replacement permitted
    });
    const result = await runBaselineWorkload(opts); await stopIdleSeat; const project = await registerResult(result);
    expect(result.record.run.status).toBe('capped');
    expect(result.record.run.wallClockMs).toBeGreaterThanOrEqual(opts.capMs);
    const pids: number[] = JSON.parse(await fs.readFile(path.join(opts.parentDir, 'pids'), 'utf8'));
    await until(async () => pids.every(dead));
    const logged = await launches(opts.seatEnv.FAKE_CLAUDE_LOG);
    expect(logged.filter(l => l.role === 'worker')).toHaveLength(1);
    const task = JSON.parse(await fs.readFile(path.join(project, '.moe/tasks', result.record.run.usageTaskId! + '.json'), 'utf8'));
    expect(result.record.moeOutcome.finalStatus).toBe(task.status);
    expect(result.record.moeOutcome.plannerSessions).toBeGreaterThanOrEqual(1);
    expect(result.record.assessment.criteria[0].result).toBe('fail');
    expect(await fs.readdir(path.join(result.runRoot, 'records'))).toEqual([opts.workload.id + '.json']);
  }, 120_000);
  it('E3 daemon failure writes a bounded failed record without launching a seat', async () => {
    const opts = await fakeOptions();
    const input = { ...opts, workload: { ...opts.workload }, daemonCommand: [process.execPath, '-e', 'process.exit(9)'] as [string, ...string[]] };
    const running = runBaselineWorkload(input); input.workload.id = '../escape';
    const result = await running;
    expect(result.record.workload.id).toBe(opts.workload.id);
    await registerResult(result);
    expect(result.record.run.status).toBe('failed');
    expect(result.record.run.failureReason).toMatch(/daemon/);
    expect(result.record.run.failureReason!.length).toBeLessThanOrEqual(200);
    expect(result.record.run.roles.every(r => r.model === null && r.effort === null && r.launches === null)).toBe(true);
    expect(result.record.assessment.ran).toBe(false);
    expect(existsSync(opts.seatEnv.FAKE_CLAUDE_LOG)).toBe(false);
  }, 120_000);
  it('E4 abort after seats start kills processes and writes the aborted record', async () => {
    const opts = await fakeOptions('hang'); const controller = new AbortController();
    const watching = until(async () => existsSync(opts.seatEnv.FAKE_CLAUDE_LOG), 30_000).then(() => controller.abort());
    const result = await runBaselineWorkload({ ...opts, signal: controller.signal }); await watching;
    await registerResult(result);
    expect(result.record.run.status).toBe('aborted');
    expect(existsSync(result.recordPath)).toBe(true);
    const logged = await launches(opts.seatEnv.FAKE_CLAUDE_LOG);
    await until(async () => logged.every(l => dead(l.pid)));
  }, 120_000);
  it('E5 daemon child exit fails the run rather than accepting a supervisor restart', async () => {
    const opts = await fakeOptions('hang');
    const interrupt = until(async () => existsSync(opts.seatEnv.FAKE_CLAUDE_LOG), 30_000).then(async () => {
      const run = (await fs.readdir(opts.parentDir)).find(n => n.startsWith('moe-baseline-'))!;
      const {root} = JSON.parse(await fs.readFile(path.join(opts.parentDir, run, 'project-path.json'), 'utf8'));
      const info = JSON.parse(await fs.readFile(path.join(root, '.moe/daemon.json'), 'utf8'));
      process.kill(info.pid, 'SIGKILL');
    });
    const result = await runBaselineWorkload(opts); await interrupt; await registerResult(result);
    expect(result.record.run.status).toBe('failed');
    expect(result.record.run.failureReason).toContain('daemon');
  }, 120_000);
  it('E6 a synchronous process launch refusal still records a failed outcome', async () => {
    const opts = await fakeOptions();
    const result = await runBaselineWorkload({ ...opts, daemonCommand: ['invalid\0command'] });
    expect(result.record.run.status).toBe('failed');
    expect(result.record.run.failureReason).toBe('daemon startup failed');
    if (process.platform === 'linux') {
      const links = await Promise.all((await fs.readdir('/proc/self/fd')).map(fd => fs.readlink('/proc/self/fd/' + fd).catch(() => '')));
      expect(links).not.toContain(path.join(result.runRoot, 'logs/daemon.log'));
    }
    expect(result.record.assessment.ran).toBe(false);
    expect(await validateRecord(result.record, moeRoot)).toEqual(result.record);
    expect(existsSync(opts.seatEnv.FAKE_CLAUDE_LOG)).toBe(false);
  }, 30_000);
  async function runArm(arm: string, mode = arm, extra: Partial<Pick<RunOptions, 'workload' | 'daemonCommand' | 'drainMs'>> = {}, shared?: Fixture) {
    const opts = { ...await fakeOptions(mode), ...extra }; const { file, config } = shared ?? await comparisonFixture();
    const comparison = await readComparison(file, arm, { environment: 'vm', moeRoot });
    const result = await runBaselineWorkload({ ...opts, comparison }); const project = await registerResult(result);
    const archive = path.join(result.runRoot, 'usage', opts.workload.id);
    const json = async (name: string) => JSON.parse(await fs.readFile(name, 'utf8'));
    const git = (...args: string[]) => spawnSync('git', ['-C', project, ...args], { encoding: 'utf8' }).stdout.trim();
    const launched = (await launches(opts.seatEnv.FAKE_CLAUDE_LOG)).map(({ role, model, effort }) => ({ role, cli: 'claude', model, effort }));
    const rows = (await fs.readFile(path.join(archive, 'logs/moe-usage/observed.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const usage = (await import(pathToFileURL(path.join(moeRoot, 'scripts/usage-report.mjs')).href)).buildUsageReport(archive);
    return { config, project, launched, usage, record: result.record, run: result.record.run, notes: result.record.notes.join(' '), runRoot: result.runRoot,
      coverage: PINS.map(({ role }) => rows.filter(r => r.role === role).map(r => r.coverage)),
      receipts: path.join(archive, '.moe/receipts/toolbox'), json, saved: (name: string) => json(path.join(opts.parentDir, name + '.json')),
      settings: () => json(path.join(result.runRoot, 'effective-settings.json')),
      tree: git('ls-tree', '-r', '--format=%(objectmode) %(path)', git('rev-list', '--max-parents=0', 'HEAD')).split('\n') };
  }
  const ARM_TREE = [...TOOL_FILES, 'value.mjs'].map(name => `${name === 'tools/tap-summary.mjs' ? 100755 : 100644} ${name}`);
  it('E7 the after arm approves the config tools, pins every launch and waits for the last usage receipt', async () => {
    const arm = await runArm('after');
    expect(arm.run).toMatchObject({ status: 'completed', wallClockCapMs: 90_000 }); expect(arm.launched).toEqual(PINS);
    expect(arm.tree).toEqual(ARM_TREE); expect(arm.notes).toContain('after arm');
    expect(await arm.saved('search')).toMatchObject({ total: 2, tools: [{ id: 'tap-summary' }, { id: 'orders-schema' }] });
    const { id } = await arm.json(path.join(arm.project, '.moe/project.json'));
    expect(await arm.settings()).toMatchObject({ approvalMode: 'TURBO', routing: { enabled: false }, checkEnvironments: ['vm'] });
    expect((await arm.settings()).toolbox).toEqual({ approvals: arm.config.tools.map(tool => ({ project: id, ...tool })) });
    expect(arm.coverage).toEqual(PINS.map(() => ['pending', 'reported']));
    const task = await arm.json(path.join(arm.project, '.moe/tasks', arm.run.usageTaskId + '.json'));
    expect(arm.run.endedAt).toBe(task.completedAt);
    const [name] = await fs.readdir(arm.receipts);
    expect(await fs.readFile(path.join(arm.receipts, name))).toEqual(await fs.readFile(path.join(arm.project, '.moe/receipts/toolbox', name)));
    expect(arm.usage.wholeTasks[0].diagnosticTools).toMatchObject({ status: 'observed', invocations: 1, durationMs: { observedMs: 250 } });
  }, 120_000);
  it('E8 the before arm has the same files, no approval and an empty receipt store; a lost usage receipt stays pending', async () => {
    const arm = await runArm('before', 'before', { drainMs: 300 });
    expect(arm.run.status).toBe('completed'); expect(arm.launched).toEqual(PINS);
    expect(arm.tree).toEqual(ARM_TREE); expect(arm.notes).toContain('before arm');
    expect(await arm.saved('search')).toEqual({ total: 0, tools: [] });
    expect(await arm.settings()).toMatchObject({ routing: { enabled: false }, checkEnvironments: ['vm'] });
    expect(await arm.settings()).not.toHaveProperty('toolbox');
    expect(arm.coverage).toEqual([['pending', 'reported'], ['pending', 'reported'], ['pending']]);
    expect(await fs.readdir(arm.receipts)).toEqual([]);
    expect(arm.usage.wholeTasks[0].diagnosticTools).toMatchObject({ status: 'observed', invocations: 0 });
  }, 120_000);
  it('E8 a precreated QA file can receive a late result, but a lost receipt cannot imply a saved launch', async () => {
    const before = await runArm('before', 'late', { drainMs: 10_000 });
    expect(before.coverage[2]).toEqual(['reported']);
    expect(before.usage.summary.coverageComplete).toBe(true);
    const { id, category, caseDigest, corpusVersion } = before.record.workload;
    const expected = { corpusVersion, workloads: [{ id, category, caseDigest }] };
    const input = ({ record, usage }: typeof before) => ({ records: [record], usageByWorkload: { [id]: usage } });
    const { buildComparisonReport } = await import(pathToFileURL(path.join(moeRoot, 'scripts/baseline-comparison.mjs')).href);
    // Only the first loss leaves a file. The worker of the last arm deletes the architect's receipt.
    for (const [mode, role, summary] of [['empty', 'qa', { coverageComplete: false, emptyFiles: 1 }],
      ['unprepared', 'qa', { coverageComplete: true, emptyFiles: 0 }], ['deleted', 'architect', { coverageComplete: true, emptyFiles: 0 }]] as const) {
      const after = await runArm('after', mode, { drainMs: 5_000 });
      expect(after.launched).toEqual(PINS);
      expect(after.coverage[PINS.findIndex(pin => pin.role === role)]).toEqual([]);
      expect(after.usage.summary).toMatchObject(summary);
      const report = buildComparisonReport({ config: before.config, expected, before: input(before), after: input(after) });
      expect(report, mode).toMatchObject({ conclusive: false, reasons: ['after-incomplete-usage'] });
      expect(report.pairs).toMatchObject([{ matched: true, before: { acceptance: 'accepted' }, after: { acceptance: 'accepted' },
        invocationsAvoided: { reason: 'incomplete-usage', total: null, byRole: { [role]: null } } }]);
      expect(report.metrics.before.byRole[role].usage.totalTokens.observedTokens).toBe(10);
      expect(report.metrics.after.byRole[role]).toMatchObject({
        launches: { observed: null }, usage: { totalTokens: { observedTokens: null, unknownRecords: 1 } },
      });
      expect(report.delta).toMatchObject({ tokensPerAcceptedChange: null, byRole: { [role]: { launches: null } } });
    }
  }, 240_000);
  it('E9 a launch that requested another effort fails the run before the next seat launches', async () => {
    const { run, launched } = await runArm('after', 'stray');
    expect(run).toMatchObject({ status: 'failed', failureReason: 'architect launch requested a model or effort other than the comparison config' });
    expect(launched).toEqual([PINS[0]]);
  }, 120_000);
  it('E9 a wrong request first observed after DONE still fails the run', async () => {
    const { run } = await runArm('after', 'late-stray');
    expect(run).toMatchObject({ status: 'failed', failureReason: 'qa launch requested a model or effort other than the comparison config' });
  }, 120_000);
  it('E10 the command line refuses a bad comparison by name before it starts anything', async () => {
    const { file, config, save } = await comparisonFixture(); config.tools[0].tool = 'absent'; await save();
    const flags = 'baseline comparison refused: --comparison and --arm go together; --check-environment needs both, --cap-minutes and --command neither';
    // An empty PATH: not even a broken refusal could find git or a CLI.
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(moeRoot, 'packages/moe-daemon/dist/benchmarks/baselineRun.js'),
      '--workload', 'maintenance-truncation-helper-reuse', ...args], { env: { PATH: '' }, encoding: 'utf8' });
    for (const [args, reason] of [[['--arm', 'after'], flags], [['--check-environment', 'x'], flags], [['--comparison', file], flags],
      [['--comparison', file, '--arm', 'after', '--cap-minutes', '5'], flags], [['--comparison', file, '--arm', 'after', '--command', 'x'], flags],
      [['--comparison', file, '--arm', 'after'], 'baseline comparison refused: tool absent: TOOL_UNKNOWN'],
      [['--moe-commit', 'BAD'], 'baseline driver failed before writing an outcome record']] as Array<[string[], string]>) {
      expect(run(...args)).toMatchObject({ status: 1, stdout: '', stderr: reason + '\n' });
    }
  }, 60_000);
  it.each([
    ['a tool file that would replace a workload file', 'value.mjs', 'comparison tool files failed'],
    ['a daemon that does not serve the seeded settings', 'another-file', 'daemon configuration failed'],
  ])('E11 %s fails the run before a seat starts', async (_name, extraFile, failureReason) => {
    const opts = await fakeOptions(); const read = await readComparison((await comparisonFixture()).file, 'after', { moeRoot });
    const comparison = { ...read, files: new Map([...read.files, [extraFile, { data: '', mode: 0o644 }]]) };
    // Turns plan routing back on before the daemon reads its settings.
    const daemonCommand: [string, ...string[]] = ['bash', '-c', `sed -i.bak 's/"enabled": false/"enabled": true/' .moe/project.json && exec "$0" "$1" init --project "$PWD"`,
      process.execPath, path.join(moeRoot, 'packages/moe-daemon/dist/index.js')];
    const result = await runBaselineWorkload({ ...opts, comparison, daemonCommand });
    await registerResult(result, failureReason.startsWith('daemon'));
    expect(result.record.run).toMatchObject({ status: 'failed', failureReason });
    expect(existsSync(opts.seatEnv.FAKE_CLAUDE_LOG)).toBe(false);
  }, 60_000);
  it('E12 a fresh matched pair: only the after worker acts on a real advisory finding, and both arms are accepted', async () => {
    const workload = ordersWorkload(); const shared = await comparisonFixture(); const install = await temp();
    // The comparison refuses a record of any other case, so neither arm can change the workload or its held-out test.
    const expected = path.join(shared.dir, 'expected.json');
    await fs.writeFile(expected, JSON.stringify({ corpusVersion: 1, workloads: [{ id: workload.id, category: workload.category, caseDigest: digestWorkload(workload) }] }));
    const { buildDaemon, installRunner } = await import(pathToFileURL(path.join(moeRoot, 'scripts/tests/toolbox-install.mjs')).href);
    buildDaemon(install); installRunner(install);
    const daemonCommand: [string, ...string[]] = [process.execPath, path.join(install, 'daemon/index.js'), 'init'];
    const before = await runArm('before', 'orders', { workload, daemonCommand }, shared);
    const after = await runArm('after', 'orders', { workload, daemonCommand }, shared);
    for (const arm of [before, after]) {
      expect(arm.launched).toEqual(PINS); expect(arm.tree).toEqual(['100644 data/orders.json', ...ARM_TREE.slice(0, -1)]);
      expect(arm.record.moeOutcome).toMatchObject({ finalStatus: 'DONE', qaApprovals: 1 });
    }
    expect(await before.saved('search')).toEqual({ total: 0, tools: [] });
    const [{ fingerprint }] = parseDiagnosticReport(JSON.stringify({ moeReport: 1, tool: 'orders-schema', complete: true, coverage: { total: 1, checked: 1, skipped: 0 },
      findings: [{ rule: 'total', severity: 'error', message: 'Unexpected field type', symbol: '[0]' }] }), true).findings;
    expect(await after.saved('result')).toMatchObject({ advisory: true, tool: 'orders-schema', outcome: 'completed', exitCode: 1, environment: 'vm',
      report: { status: 'complete', findingCount: 1, findings: [{ fingerprint, severity: 'error' }] } });

    const compared = spawnSync(process.execPath, [path.join(moeRoot, 'scripts/analyze-baseline.mjs'), '--json', '--comparison', shared.file, '--expected', expected,
      '--records', path.join(before.runRoot, 'records'), '--project', path.join(before.runRoot, 'usage'),
      '--after-records', path.join(after.runRoot, 'records'), '--after-project', path.join(after.runRoot, 'usage')], { encoding: 'utf8' });
    expect(compared).toMatchObject({ status: 0, stderr: '' });
    const { pairs, reasons, metrics, diagnosticTools } = JSON.parse(compared.stdout);
    const outcome = { status: 'completed', acceptance: 'accepted' };
    expect(pairs).toMatchObject([{ id: workload.id, matched: true, gaps: [], before: outcome, after: outcome }]);
    const summary = (arm: 'before' | 'after') => {
      const { acceptance, complete, byRole, repair, usage } = metrics[arm]; const { invocations, durationMs } = diagnosticTools[arm];
      return { heldOut: acceptance, launches: PINS.map(({ role }) => byRole[role].launches.observed), qaRejections: repair.qaRejections.observed,
        reopens: repair.reopenCount.observed, repairAttempts: repair.repairAttempts.observed, usageComplete: complete,
        unknownTokens: Object.keys(usage).filter(field => usage[field].unknownRecords > 0), toolRuns: invocations.observed, toolMs: durationMs.observedMs };
    };
    const same = { heldOut: { accepted: 1, rejected: 0, notAssessed: 0 }, launches: [1, 1, 1], qaRejections: 0, reopens: 0, repairAttempts: null,
      usageComplete: true, unknownTokens: ['reasoningTokens'] };
    const pair = { before: summary('before'), after: summary('after') };
    expect(pair).toEqual({ before: { ...same, toolRuns: 0, toolMs: 0 }, after: { ...same, toolRuns: 1, toolMs: expect.any(Number) } });
    // The gate prints this line. The fake CLI made up its token counters, so an equal total is no evidence about savings.
    console.log('EX-24 matched pair ' + JSON.stringify({ ...pair, reasons, savings: 'unknown (scripted launches, no paid run)' }));
  }, 240_000);
});
