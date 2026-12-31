// Fake daemon+proxy for the postflight smoke tests, shared by
// scripts/tests/postflight.sh and scripts/tests/postflight.ps1: each harness
// copies this file to its temp dir and points the wrapper's MOE_PROXY_PATH (and
// the frozen candidate suite) at the copy. parity-check.{sh,ps1} fail if either
// harness embeds a private copy again -- the two copies once drifted apart.
// One node process per RPC, steered only by FAKE_* env vars (each documented at
// its handler); every handler mirrors the daemon tool it fakes, and none calls a
// live daemon. Side effects land under <project>/.moe: messages/<channel>.jsonl
// (chat_send), heartbeat.log, record_commit.jsonl, deregister.log,
// evidence-rpcs.jsonl, account-rpcs.jsonl, served-context.json
// (FAKE_CTX_PAD_BYTES), reload-hold.holder and claim-answers.jsonl
// (FAKE_CLAIM_MODE=reload-hold) and the attempts/, candidates/,
// checks/, receipts/ and resources/ records. FAKE_CALL_LOG (a log of every
// call) and FAKE_READINESS (the get_execution_readiness answer) are inert unset.
// FAKE_CTX_CONTRACT (task.executionContract on get_context) is inert unset too, and
// record_candidate refuses a protectedEntries list that the daemon's
// candidateStore.ts readProtectedEntries would refuse; an absent list stays absent.
const fs = require('fs');
const path = require('path');
const raw = fs.readFileSync(0, 'utf8').trim();
const req = raw ? JSON.parse(raw) : { id: 1, params: { name: '', arguments: {} } };
const tool = String(req.params?.name || '').replace(/^moe\./, '');
const args = req.params?.arguments || {};
const project = process.env.MOE_PROJECT_PATH || process.cwd();
const moe = path.join(project, '.moe');
// FAKE_CALL_LOG=<file> (opt-in): every call appends {tool, args} before any
// handler, hold or early exit runs, so a row can prove what the wrapper did NOT
// call. Kept apart from evidence-rpcs.jsonl, whose order other rows assert.
if (process.env.FAKE_CALL_LOG) fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ tool, args }) + '\n');
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function ok(payload) {
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: req.id || 1,
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }] }
  }) + '\n');
}
function readTask(id) {
  // Set-Content -Encoding UTF8 on Windows PowerShell 5.1 writes a BOM, which
  // JSON.parse rejects -- strip it.
  try { return JSON.parse(fs.readFileSync(path.join(moe, 'tasks', `${id}.json`), 'utf8').replace(/^﻿/, '')); } catch { return null; }
}
function strList(v) { return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []; }
// util/attributionTiers.ts collectTaskPathTiers: ASSERTED = COMPLETED steps'
// (modifiedFiles ?? affectedFiles) + filesModified + declaredFiles +
// touchedFiles; PLANNED = every step's affected/new/modified + inferredPaths,
// minus ASSERTED.
function declaredSets(task) {
  const asserted = new Set();
  const planned = new Set();
  for (const s of (Array.isArray(task.implementationPlan) ? task.implementationPlan : [])) {
    if (!s) continue;
    if (s.status === 'COMPLETED') for (const p of strList(s.modifiedFiles || s.affectedFiles)) asserted.add(p);
    for (const p of [...strList(s.affectedFiles), ...strList(s.newFiles), ...strList(s.modifiedFiles)]) planned.add(p);
  }
  for (const p of [...strList(task.filesModified), ...strList(task.declaredFiles), ...strList(task.touchedFiles)]) asserted.add(p);
  for (const p of strList(task.inferredPaths)) planned.add(p);
  for (const p of asserted) planned.delete(p);
  return { asserted: [...asserted], planned: [...planned] };
}
function csv(v) { return String(v || '').split(',').map((s) => s.trim()).filter(Boolean); }
// A JSON-valued knob: unset is undefined; malformed JSON throws, so the fixture
// fails loudly instead of answering a half-built payload.
function jsonKnob(name) { const v = process.env[name]; return v ? JSON.parse(v) : undefined; }
// FAKE_CLAIM_WORKSPACE: WT-01's {mode, path, branch, target}, served on the
// hasNext:true claim (never on the resume/alreadyAssigned replies) and pinned on
// the attempt record as workspace/workspaceMode, as openClaimAttempt does.
const claimWorkspace = jsonKnob('FAKE_CLAIM_WORKSPACE');

// Candidate/check/finalize recorder: reject invalid payloads instead of green
// mocks accepting arbitrary calls. This fixture never calls the live daemon.
const assert = require('node:assert/strict');
const rpcLog = path.join(moe, 'evidence-rpcs.jsonl');
const appendRpc = () => fs.appendFileSync(rpcLog, JSON.stringify({tool,args}) + '\n');
function readRows(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
function attemptFixture() {
  const id = 'attempt-postflight', generation = 7;
  const taskId = process.env.FAKE_CLAIM_MODE === 'resume' ? 'task-resume' : 'task-postflight';
  ensureDir(path.join(moe, 'attempts'));
  const file = path.join(moe, 'attempts', id + '.json');
  // openAttempt records the runner's pair exactly as the claim sent it.
  // FAKE_ATTEMPT_PHASE=reconciling: a daemon restart parked the attempt before
  // the wrapper pinned it (the window a resume after a restart lands in).
  // FAKE_ATTEMPT_PROFILE=<profile> (inert unset): openAttempt's
  // executionPolicySnapshot {version: 2, profile, planRevision: 1}, which
  // pin_attempt_identity pins (CQ-M07r's [strong gate] rows: verified-local, observe).
  // A FAKE_CLAIM_LIMIT loop claims again after a landing closed the attempt:
  // like openAttempt, that claim persists a running attempt before it answers.
  const reopen = claimLimit > 1 && fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).phase === 'closed';
  if (!fs.existsSync(file) || reopen) fs.writeFileSync(file, JSON.stringify({
    id, generation, taskId, workerId: args.workerId, runnerId: args.workerId,
    phase: process.env.FAKE_ATTEMPT_PHASE || 'running', workspace: project, startedAt: new Date().toISOString(), lastPhaseAt: new Date().toISOString(),
    ...(args.processStartedAt === undefined ? {} : {processStartedAt: args.processStartedAt, host: args.host}),
    ...(claimWorkspace ? {workspace: claimWorkspace.path, workspaceMode: claimWorkspace.mode} : {}),
    ...(process.env.FAKE_ATTEMPT_PROFILE ? {executionPolicySnapshot: {version: 2, profile: process.env.FAKE_ATTEMPT_PROFILE, planRevision: 1}} : {})
  }));
  if (process.env.FROZEN_MODE === 'claim-missing' || process.env.FAKE_CLAIM_TOKENS === 'missing') return {};
  return {attemptId: id, generation: process.env.FROZEN_MODE === 'claim-malformed' ? '7' : generation};
}
const safeId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const sha = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
// util/affectedFiles.ts normalizeAffectedFile in miniature: null when the daemon refuses the path.
function normalizedPath(raw) {
  const t = String(raw).trim();
  if (!t || t.length > 500) return null;
  const p = t.replace(/\\/g, '/').replace(/^\.\//, '');
  if (p.startsWith('/') || /^[A-Za-z]:\//.test(p) || p.split('/').includes('..')) return null;
  return p.split('/').filter(s => s !== '' && s !== '.').join('/') || null;
}
// state/candidateStore.ts readProtectedEntries: an array of at most 2000 exact {path, oid}
// entries, each path already normalized and free of control characters, each oid lowercase
// 40-hex, the paths strictly ascending by UTF-8 bytes. Each violation throws, so the wrapper
// gets the FIXTURE_REFUSED refusal (task-ee10405f).
function protectedEntriesCheck(list) {
  if (!Array.isArray(list)) throw new Error('protectedEntries must be an array');
  if (list.length > 2000) throw new Error('protectedEntries must have at most 2000 entries');
  let previous;
  list.forEach((e, i) => {
    const at = `protectedEntries[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).sort().join() !== 'oid,path') throw new Error(at + ' must be exactly {path, oid}');
    if (typeof e.path !== 'string' || normalizedPath(e.path) !== e.path) throw new Error(at + '.path must already be normalized');
    if (/[\x00-\x1f\x7f]/.test(e.path)) throw new Error(at + '.path must not contain control characters');
    if (typeof e.oid !== 'string' || !/^[0-9a-f]{40}$/.test(e.oid)) throw new Error(at + '.oid must be a lowercase 40-hex object id');
    if (previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(e.path)) >= 0) throw new Error(at + '.path must sort strictly after the previous entry (UTF-8 bytes)');
    previous = e.path;
  });
}
function candidateReply() {
  let payload;
  const a = JSON.parse(fs.readFileSync(path.join(moe,'attempts',args.attemptId+'.json'),'utf8'));
  assert.equal(args.taskId,a.taskId); assert.equal(args.workerId,a.workerId);
  assert.equal(args.generation,a.generation); assert.notEqual(a.phase,'closed');
  assert.ok(safeId(args.id)); assert.ok(sha(args.treeSha)); assert.ok(sha(args.baseRevision));
  assert.match(args.deliveryTarget,/^refs\/heads\/.+/);
  if (args.protectedEntries !== undefined) protectedEntriesCheck(args.protectedEntries);
  const {generation,workerId,...candidate} = args;
  payload = {success:true,candidate:{...candidate,createdAt:new Date().toISOString()},duplicate:false};
  ensureDir(path.join(moe,'candidates'));
  const file = path.join(moe,'candidates',args.id+'.json');
  if (fs.existsSync(file)) {
    payload.candidate = JSON.parse(fs.readFileSync(file,'utf8')); payload.duplicate = true;
    for (const key of Object.keys(candidate)) assert.deepEqual(payload.candidate[key],candidate[key]);
  } else fs.writeFileSync(file,JSON.stringify(payload.candidate));
  return payload;
}
function checkReply() {
  let payload;
  const c = JSON.parse(fs.readFileSync(path.join(moe,'candidates',args.candidateId+'.json'),'utf8'));
  assert.equal(args.treeSha,c.treeSha); assert.ok(safeId(args.id)); assert.ok(safeId(args.runnerId));
  const tip = require('node:child_process').spawnSync('git',['-C',project,'rev-parse','--verify',c.deliveryTarget],{encoding:'utf8'});
  if(tip.status===0) assert.equal(tip.stdout.trim(),c.baseRevision,'CheckRun must persist before CAS');

  assert.equal(args.source,'runner-observed'); assert.ok(Number.isSafeInteger(args.exitCode));
  assert.ok(typeof args.command === 'string' && args.command.trim() && args.command.length <= 500);
  assert.ok(typeof args.outputTail === 'string' && Buffer.byteLength(args.outputTail,'utf8') <= 16384);
  assert.ok(!args.outputTail.includes('\ufffd'));
  // The daemon's CQ-V02 rule (state/checkRunStore.ts): a declared outcome is one of
  // six values, 'passed' needs exit 0 and 'code-failure' a nonzero exit.
  if (args.outcome !== undefined) {
    assert.ok(['passed','code-failure','infra-failure','timeout','skipped','inconclusive'].includes(args.outcome),'unknown outcome '+args.outcome);
    if (args.outcome === 'passed') assert.equal(args.exitCode,0,'passed requires exitCode 0');
    if (args.outcome === 'code-failure') assert.notEqual(args.exitCode,0,'code-failure requires a nonzero exitCode');
  }
  const {workerId,...checkRun} = args;
  payload = {success:true,checkRun:{...checkRun,createdAt:new Date().toISOString()},duplicate:false};
  ensureDir(path.join(moe,'checks'));
  fs.writeFileSync(path.join(moe,'checks',args.id+'.json'),JSON.stringify(payload.checkRun));
  return payload;
}
function finalizeReply() {
  let payload;
  const mode = process.env.FAKE_EVIDENCE_MODE || '';
  const file = path.join(moe,'attempts',args.attemptId+'.json');
  const a = JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(args.taskId,a.taskId); assert.equal(args.workerId,a.workerId);
  assert.equal(args.generation,a.generation); assert.ok(safeId(args.runnerId));
  assert.ok(['finalizing','closed'].includes(a.phase));
  assert.ok(['landed','nothing-to-commit','rescued','failed','unlanded'].includes(args.outcome));
  if (args.outcome === 'landed') {
    assert.ok(sha(args.landedRevision));
    const rows = readRows(rpcLog);
    assert.ok(rows.some(r => r.tool === 'record_commit' && r.args.outcome === 'committed'
      && r.args.kind === 'completion' && r.args.sha === args.landedRevision));
  } else if (args.outcome === 'unlanded') unlandedCheck(a);
  else assert.equal(args.landedRevision,undefined);
  // finalizeAttempt.ts: an unlanded close stores task.landingRetry (count + 1), landed and
  // nothing-to-commit clear it; a closed replay answers again and routes nothing.
  const retry = path.join(moe,'landing-retry.json');
  if (a.phase === 'finalizing' && args.outcome === 'unlanded') fs.writeFileSync(retry,JSON.stringify({reason:args.unlandedReason,
    paths:args.conflictPaths || [],rescueRef:args.rescueRef,targetTip:args.targetTip || null,
    count:(fs.existsSync(retry) ? JSON.parse(fs.readFileSync(retry,'utf8')).count : 0) + 1,at:new Date().toISOString()}));
  else if (a.phase === 'finalizing' && ['landed','nothing-to-commit'].includes(args.outcome)) fs.rmSync(retry,{force:true});
  a.phase = 'closed'; fs.writeFileSync(file,JSON.stringify(a));
  // A peer finishes the same replay while this wrapper is waiting for its reply.
  if (args.outcome === 'landed' && ['finalize-peer-cleanup','finalize-peer-replace'].includes(mode)) {
    const journal = path.join(project,'.git','moe','receipt','task-postflight.json');
    fs.renameSync(journal,journal+'.peer');
    if (mode === 'finalize-peer-replace') {
      const next = JSON.parse(fs.readFileSync(journal+'.peer','utf8'));
      next.attemptId = 'attempt-next';
      next.generation++;
      fs.writeFileSync(journal,JSON.stringify(next));
    }
  }
  payload = {success:true,taskId:a.taskId,attemptId:a.id,generation:a.generation,phase:'closed',
    outcome:args.outcome,landedRevision:args.landedRevision || null};
  if (mode === 'finalize-loss' || (mode === 'finalize-loss-once'
    && readRows(rpcLog).filter(r=>r.tool === tool).length === 1)) return null;
  return payload;
}
// WT-03's unlanded contract (finalizeAttempt.ts validateUnlanded): a worktree attempt only,
// landedRevision null, one of five reasons, a rescue ref of this task, a 40-hex or null
// targetTip, at most 500 distinct relative conflict paths, and nothing published before it:
// this session's completion rows are all failed, coded and pushed:false.
function unlandedCheck(a) {
  assert.equal(a.workspaceMode,'worktree','"unlanded" is only valid for a worktree attempt');
  assert.equal(args.landedRevision,null);
  assert.ok(['conflict','contention','gate','diverged','remote'].includes(args.unlandedReason),'unlandedReason '+args.unlandedReason);
  const pre = `refs/moe/rescue/${args.taskId}/`, cp = args.conflictPaths === undefined ? [] : args.conflictPaths;
  assert.ok(typeof args.rescueRef === 'string' && args.rescueRef.length <= 255 && args.rescueRef.startsWith(pre)
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(args.rescueRef.slice(pre.length)),'rescueRef '+args.rescueRef);
  assert.ok(args.targetTip === undefined || args.targetTip === null || sha(args.targetTip),'targetTip '+args.targetTip);
  assert.ok(Array.isArray(cp) && cp.length <= 500 && new Set(cp).size === cp.length && cp.every(p => typeof p === 'string'
    && !/[\\\x00-\x1f\x7f]/.test(p) && p.split('/').every(s => s && s !== '.' && s !== '..')),'conflictPaths '+JSON.stringify(cp));
  const done = readRows(rpcLog).filter(r => r.tool === 'record_commit' && r.args.kind === 'completion').map(r => r.args);
  assert.ok(done.length > 0 && done.every(r => r.outcome === 'failed' && r.code && r.pushed === false),'completion rows '+JSON.stringify(done));
}
// receiptStore.ts in miniature: one receipt per candidate, an identical replay
// writes nothing (duplicate), a differing one is DELIVERY_RECEIPT_CONFLICT.
function receiptReply() {
  assert.ok(safeId(args.candidateId));
  assert.ok(typeof args.target === 'string' && args.target && args.target === args.target.trim() && args.target.length <= 255
    && [...args.target].every(ch => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127));
  for (const key of ['targetBefore','targetAfter','landedRevision']) assert.ok(sha(args[key]), key);
  const receipt = {candidateId:args.candidateId,target:args.target,targetBefore:args.targetBefore,
    targetAfter:args.targetAfter,landedRevision:args.landedRevision,pushResult:args.pushResult ?? null};
  if (receipt.pushResult !== null) assert.ok(typeof receipt.pushResult === 'string' && receipt.pushResult.trim() && receipt.pushResult.length <= 2000);
  const file = path.join(moe,'receipts',args.candidateId+'.json');
  if (fs.existsSync(file)) {
    const stored = JSON.parse(fs.readFileSync(file,'utf8'));
    const differing = Object.keys(receipt).filter(key => stored[key] !== receipt[key]);
    if (differing.length) throw Object.assign(new Error('receipt differs in '+differing.join(', ')),{codeName:'DELIVERY_RECEIPT_CONFLICT'});
    return {success:true,receipt:stored,duplicate:true};
  }
  assert.ok(fs.existsSync(path.join(moe,'candidates',args.candidateId+'.json')),'CANDIDATE_NOT_FOUND');
  ensureDir(path.join(moe,'receipts'));
  fs.writeFileSync(file,JSON.stringify({id:'receipt-'+args.candidateId,...receipt}));
  return {success:true,receipt:{id:'receipt-'+args.candidateId,...receipt},duplicate:false};
}
// reattachAttempt.ts in miniature: the attempt id, generation, recorded process
// start time and host must all match exactly (nothing recorded never matches),
// and only a reconciling or already-running attempt returns to running.
// FAKE_REATTACH_REFUSE=1 refuses even a matching identity, as a stranger's.
function reattachReply() {
  for (const key of ['taskId','workerId','runnerId','attemptId','processStartedAt','host'])
    assert.ok(typeof args[key] === 'string' && args[key].trim(), key);
  assert.ok(Number.isSafeInteger(args.generation) && args.generation > 0, 'generation');
  const file = path.join(moe,'attempts',args.attemptId+'.json');
  if (!fs.existsSync(file)) throw Object.assign(new Error('Attempt not found: '+args.attemptId),{codeName:'ATTEMPT_NOT_FOUND'});
  const a = JSON.parse(fs.readFileSync(file,'utf8'));
  if (a.taskId !== args.taskId) throw Object.assign(new Error('Attempt '+a.id+' belongs to '+a.taskId),{codeName:'ATTEMPT_ID_TASK_MISMATCH'});
  const field = process.env.FAKE_REATTACH_REFUSE === '1' ? 'processStartedAt'
    : ['generation','processStartedAt','host'].find(key => a[key] === undefined || a[key] !== args[key]);
  if (field) throw Object.assign(new Error('Attempt '+a.id+' does not match the presented identity ('+field+' differs)'),{codeName:'ATTEMPT_IDENTITY_MISMATCH'});
  if (!['reconciling','running'].includes(a.phase)) throw Object.assign(new Error('Attempt '+a.id+' is in phase '+a.phase),{codeName:'ATTEMPT_NOT_REATTACHABLE'});
  a.phase = 'running'; fs.writeFileSync(file,JSON.stringify(a));
  return {success:true,attemptId:a.id,taskId:a.taskId,generation:a.generation,phase:'running'};
}
// Teardown arms hold ONE call until the supervisor has interrupted the wrapper:
// the post-flight landing's get_commit_scope (teardown-scope: no outcome yet), or
// the completion's ledger row once it reached one (teardown-landed: a branch CAS,
// teardown-nothing: nothing to commit). A proxy the interrupt kills never got its
// call through, so a held call is logged only once its hold is over.
function holdForInterrupt() {
  const mode = process.env.FAKE_EVIDENCE_MODE, ready = path.join(moe, 'gate-ready');
  const scope = mode === 'teardown-scope' && tool === 'get_commit_scope' && args.phase === 'postflight';
  const ledger = tool === 'record_commit' && args.kind === 'completion'
    && args.outcome === {'teardown-landed': 'committed', 'teardown-nothing': 'nothing'}[mode];
  if (!(scope || ledger) || fs.existsSync(ready)) return;
  // FAKE_HOLD_DRAIN=1: the held call outlives a Ctrl+C on its console, as moe-proxy drains a pending call on SIGINT.
  if (process.env.FAKE_HOLD_DRAIN === '1') process.on('SIGINT', () => {});
  fs.writeFileSync(ready, 'ready');
  for (let i = 0; i < 1200 && !fs.existsSync(ready + '.sent'); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}
// receipt-ledger-replay: the FIRST committed completion row is never recorded;
// the supervisor hard-kills the wrapper tree while its landing waits on it (a
// crash between update-ref and record_commit), so no log shows the call.
function holdLedgerForCrash() {
  const held = path.join(moe, 'ledger-held');
  if (process.env.FAKE_EVIDENCE_MODE !== 'receipt-ledger-replay' || tool !== 'record_commit' || args.outcome !== 'committed'
    || args.kind !== 'completion' || fs.existsSync(held)) return;
  fs.writeFileSync(held, 'held');
  for (let i = 0; i < 1200; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  process.exit(1);
}
function evidenceRpc() {
  appendRpc();
  if (['record_commit','deregister_worker','add_comment'].includes(tool)) return false;
  const refusal = (message, codeName) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,
    error:{code:-32002,message,data:{codeName:codeName || 'FIXTURE_REFUSED'}}}) + '\n');
  const mode = process.env.FAKE_EVIDENCE_MODE || '';
  if (tool === 'record_candidate' && mode === 'candidate-lost-request' &&
      readRows(rpcLog).filter(r => r.tool === tool).length === 1) process.exit(1);
  if (tool === 'record_candidate' && mode === 'candidate-lost-ack' &&
      !fs.existsSync(path.join(moe, 'candidates', args.id + '.json'))) {
    candidateReply();
    process.exit(1);
  }
  // Lose only the first reply after persistence. An identical retry sees
  // the original durable record, not a second write with a new timestamp.
  if (mode === 'check-lost-ack' && tool === 'record_check_run') {
    const file = path.join(moe, 'checks', args.id + '.json');
    if (!fs.existsSync(file)) { checkReply(); process.exit(1); }
    ok({success:true, duplicate:true, checkRun:JSON.parse(fs.readFileSync(file, 'utf8'))});
    return true;
  }
  if (mode === tool + '-refuse') { refusal('fixture persistence refused'); return true; }
  // receipt-conflict-finalize-lost: a receipt conflict whose every finalize is lost (task-a1f3723f).
  if (mode === tool + '-null' || (tool === 'finalize_attempt' && mode === 'receipt-conflict-finalize-lost')) { ok(null); return true; }
  if (mode === tool + '-malformed') { ok({success:true}); return true; }
  if (tool === 'record_delivery_receipt' && mode === 'receipt-refused') { refusal('fixture receipt refused'); return true; }
  if (tool === 'record_delivery_receipt' && ['receipt-conflict','receipt-conflict-finalize-lost'].includes(mode)) { refusal('fixture receipt conflict', 'DELIVERY_RECEIPT_CONFLICT'); return true; }
  // receipt-replay, receipt-rebase-replay, receipt-foreign-replay: the FIRST
  // receipt is never answered; the supervisor hard-kills the wrapper tree while
  // it waits (acceptance case 6's crash).
  const held = path.join(moe, 'receipt-held');
  if (['receipt-replay','receipt-rebase-replay','receipt-foreign-replay'].includes(mode) && tool === 'record_delivery_receipt' && !fs.existsSync(held)) {
    fs.writeFileSync(held, 'held');
    for (let i = 0; i < 1200; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    process.exit(1);
  }
  try {
    const payload = tool === 'record_candidate' ? candidateReply() : tool === 'record_check_run' ? checkReply()
      : tool === 'record_delivery_receipt' ? receiptReply() : tool === 'reattach_attempt' ? reattachReply() : finalizeReply();
    if (payload !== null) ok(payload);
  } catch(e) { refusal(e.message, e.codeName); }
  return true;
}
holdForInterrupt();
holdLedgerForCrash();
if (['record_candidate','record_check_run','record_delivery_receipt','finalize_attempt','record_commit','deregister_worker','add_comment','reattach_attempt'].includes(tool)) {
  if (evidenceRpc()) process.exit(0);
}
// The land lease (WT-10, design §2.2 L3 and L14) in miniature: acquire_resource,
// wait_for_resource and release_resource are logged in order with the RPCs above,
// each with the MOE_PROXY_ONESHOT_DEADLINE_MS it carried (null: none). The caller
// must be the claimed attempt's task and worker and the resource exactly
// FAKE_LEASE_RESOURCE (default git-land-main); a wait's timeoutMs is 1000..600000;
// a release never forces, and one pinned by ifAcquiredAt must name the held grant.
// A grant persists in .moe/resources/<id>.json until released. FAKE_LEASE_MODE
// (unset: acquire grants at once):
//   queued    acquire queues; the first wait grants after 2.5s (past the old
//             proxy's 2s drain)
//   timeout   acquire queues; every wait answers timedOut after its timeoutMs
//   late      acquire queues; the wait grants 1.5s after its timeoutMs
//   withheld  acquire queues; the wait never answers: the proxy's deadline error
//             at MOE_PROXY_ONESHOT_DEADLINE_MS, then exit 1
//   refuse    acquire is refused; malformed: acquire answers granted:"true"
//   release-fail-once  the first release is refused (counted in the RPC log)
function leaseRpc() {
  const deadline = process.env.MOE_PROXY_ONESHOT_DEADLINE_MS || null, mode = process.env.FAKE_LEASE_MODE || '';
  fs.appendFileSync(rpcLog, JSON.stringify({tool, args, deadline}) + '\n');
  const rid = process.env.FAKE_LEASE_RESOURCE || 'git-land-main', file = path.join(moe, 'resources', rid + '.json');
  const held = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).holders : [];
  const hold = holders => { ensureDir(path.dirname(file)); fs.writeFileSync(file, JSON.stringify({id: rid, holders})); };
  const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
  const a = JSON.parse(fs.readFileSync(path.join(moe, 'attempts', 'attempt-postflight.json'), 'utf8'));
  assert.deepEqual([args.taskId, args.workerId, args.resourceId], [a.taskId, a.workerId, rid], 'the lease caller');
  if (tool === 'release_resource') {
    assert.equal(args.force, undefined, 'a forced release');
    if (args.ifAcquiredAt !== undefined) assert.ok(held.some(h => h.acquiredAt === args.ifAcquiredAt), 'ifAcquiredAt names no held grant');
    if (mode === 'release-fail-once' && readRows(rpcLog).filter(r => r.tool === tool).length === 1) throw new Error('fixture release refused');
    hold(held.filter(h => h.taskId !== args.taskId));
    return {success: true, resourceId: rid, released: held.filter(h => h.taskId === args.taskId).map(h => h.taskId), removedFromQueue: [], grantedTo: []};
  }
  const grant = () => {
    const lease = {taskId: args.taskId, workerId: args.workerId, acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7200000).toISOString()};
    hold([lease]);
    return {granted: true, resourceId: rid, lease};
  };
  if (tool === 'acquire_resource') {
    if (mode === 'refuse') throw new Error('fixture acquire refused');
    if (mode === 'malformed') return {success: true, granted: 'true', resourceId: rid};
    return mode && mode !== 'release-fail-once' ? {success: true, granted: false, resourceId: rid, position: 1, queueLength: 1, holders: []} : {success: true, ...grant()};
  }
  assert.ok(Number.isSafeInteger(args.timeoutMs) && args.timeoutMs >= 1000 && args.timeoutMs <= 600000, 'timeoutMs ' + args.timeoutMs);
  if (mode === 'withheld') {
    assert.match(String(deadline), /^[0-9]+$/, 'a withheld wait with no proxy deadline');
    sleep(Number(deadline) - Date.now());
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, error: {code: -32000, message: 'Proxy deadline exceeded (MOE_PROXY_ONESHOT_DEADLINE_MS)'}}) + '\n');
    process.exit(1);
  }
  if (mode === 'timeout') { sleep(args.timeoutMs); return {granted: false, timedOut: true, resourceId: rid, position: 1}; }
  sleep(mode === 'late' ? args.timeoutMs + 1500 : mode === 'queued' ? 2500 : 0);
  return grant();
}
if (['acquire_resource', 'wait_for_resource', 'release_resource'].includes(tool)) {
  try { ok(leaseRpc()); } catch (e) {
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, error: {code: -32002, message: e.message, data: {codeName: 'FIXTURE_REFUSED'}}}) + '\n');
  }
  process.exit(0);
}
// claimNextTask.ts readProcessIdentity in miniature: the runner's pair is
// both-or-neither, non-blank, bounded (200 / 255) and free of control
// characters, and a refused claim assigns nobody. Every claim is logged with
// the pair it sent.
if (tool === 'claim_next_task') {
  appendRpc();
  const bad = [['processStartedAt', 200], ['host', 255]].find(([key, max]) => args[key] !== undefined && !(typeof args[key] === 'string'
    && args[key].trim() && args[key].length <= max && [...args[key]].every(ch => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127)));
  if (bad || (args.processStartedAt === undefined) !== (args.host === undefined)) {
    console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32602,message:'Invalid '+(bad ? bad[0] : 'runner identity: send processStartedAt and host together'),
      data:{tool:'moe.claim_next_task',codeName:'INVALID_INPUT'}}}));
    process.exit(0);
  }
}
// FAKE_HEARTBEAT_REATTACH mirrors heartbeat.ts's reattach-required answer: `1`
// reads the caller's attempt (attempt-reconciling while a restart has it parked,
// a plain ack otherwise); `other` alternates the two reasons that name no
// attempt. FAKE_HEARTBEAT_ATTEMPT names the attempt the seat's current task
// holds (default attempt-postflight). .moe/heartbeat-count counts the pings.
if (tool === 'heartbeat' && process.env.FAKE_HEARTBEAT_REATTACH) {
  const counter = path.join(moe, 'heartbeat-count');
  const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0) + 1;
  fs.writeFileSync(counter, String(n));
  const reattach = (reason, a) => ({ok:false,reattachRequired:true,reason,reattachWith:'moe.reattach_attempt',...(a ? {attemptId:a.id,phase:a.phase} : {})});
  let a = null;
  try { a = JSON.parse(fs.readFileSync(path.join(moe,'attempts',(process.env.FAKE_HEARTBEAT_ATTEMPT || 'attempt-postflight')+'.json'),'utf8')); } catch {}
  if (process.env.FAKE_HEARTBEAT_REATTACH === 'other') ok(reattach(n % 2 ? 'no-worker-record' : 'no-open-attempt'));
  else ok(a && a.workerId === args.workerId && a.phase === 'reconciling' ? reattach('attempt-reconciling', a) : {ok:true});
  process.exit(0);
}
// FAKE_CLAIM_MODE=finalizing: claimNextTask.ts refuses a seat whose own attempt
// is still finalizing (ATTEMPT_FINALIZING); with none, nothing is claimable.
if (tool === 'claim_next_task' && process.env.FAKE_CLAIM_MODE === 'finalizing') {
  const dir = path.join(moe, 'attempts');
  const open = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return {}; } })
    .find(a => a.workerId === args.workerId && a.phase === 'finalizing');
  if (open) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32002,message:'Attempt '+open.id+' is still finalizing',
    data:{tool:'moe.claim_next_task',codeName:'ATTEMPT_FINALIZING'}}}) + '\n');
  else ok({ hasNext: false });
  process.exit(0);
}
// FAKE_CLAIM_ONCE=1: only the first claim hands out the task. Every later claim
// answers idle and leaves .moe/second-claim, the proof that a --loop wrapper
// went on claiming after its post-flight instead of stopping.
// FAKE_CLAIM_LIMIT=N: the same, but the first N claims hand out the task.
let claimOnceIdle = false;
const claimLimit = process.env.FAKE_CLAIM_ONCE === '1' ? 1 : Number(process.env.FAKE_CLAIM_LIMIT || 0);
if (tool === 'claim_next_task' && claimLimit > 0) {
  const claimCount = path.join(moe, 'claim-count');
  const claimN = Number(fs.existsSync(claimCount) ? fs.readFileSync(claimCount, 'utf8') : 0) + 1;
  fs.writeFileSync(claimCount, String(claimN));
  if (claimN > claimLimit) { claimOnceIdle = true; fs.writeFileSync(path.join(moe, 'second-claim'), String(claimN)); }
}
if (tool === 'claim_next_task' && !claimOnceIdle && !['idle','blocked','noteam','noteam-until-joined','reload-hold'].includes(process.env.FAKE_CLAIM_MODE)) attemptFixture();
// FAKE_CLAIM_MODE=reload-hold ([hot reload hold]): task-4ddbfb31's reload hold
// (workerLifecycle.ts beginReloadHold) for two seats sharing this fake. The
// first claimant becomes the holder of task-postflight: .moe/reload-hold.holder,
// created with 'wx' so two seats can never both win. The holder's later claims
// answer alreadyAssigned (the resume shape), and any other seat's claim answers
// idle. Each answer appends {workerId, answer: claimed|resumed|none} to
// .moe/claim-answers.jsonl. deregister_worker below keeps the holder on its
// wrapper_restart and deletes the file (a release) on any other reason.
const reloadHoldFile = path.join(moe, 'reload-hold.holder');
function reloadHolder() {
  // A holder file deleted mid-read, or created but not yet written, is no
  // holder: the reader fails toward 'none'. Any other fs error throws.
  try { return fs.readFileSync(reloadHoldFile, 'utf8').trim() || null; }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function reloadHoldClaim() {
  const me = String(args.workerId || '');
  let answer = 'none';
  if (me) {
    try { fs.writeFileSync(reloadHoldFile, me, { flag: 'wx' }); answer = 'claimed'; }
    catch (e) { if (e.code !== 'EEXIST') throw e; if (reloadHolder() === me) answer = 'resumed'; }
  }
  fs.appendFileSync(path.join(moe, 'claim-answers.jsonl'), JSON.stringify({ workerId: me, answer }) + '\n');
  if (answer === 'claimed') return { ...attemptFixture(), hasNext: true, task: { id: 'task-postflight', title: 'Postflight smoke', status: 'WORKING', chatChannel: 'chan-task' } };
  if (answer === 'none') return { hasNext: false };
  return {
    hasNext: false,
    alreadyAssigned: { taskId: 'task-postflight', title: 'Postflight smoke', status: 'WORKING' },
    nextAction: { tool: 'moe.get_context', args: { taskId: 'task-postflight', workerId: me }, reason: 'One task per worker: you already hold task-postflight (WORKING).' }
  };
}
// FAKE_TASK_STATUS_MAP=taskId=STATUS,...: a get_context view 'status' read (WT-14's
// orphan sweep; no wrapper sent one before) answers {contextScope:'status',
// task:{id,status}}, WORKING for an unmapped id. NOT_FOUND refuses as the daemon
// refuses an unknown taskId (data.codeName TASK_NOT_FOUND); FAIL is an error with
// no codeName. Answered here, so the context-count block below never sees it.
if (tool === 'get_context' && args.view === 'status') {
  const status = Object.fromEntries(csv(process.env.FAKE_TASK_STATUS_MAP).map((kv) => kv.split('=')))[args.taskId] || 'WORKING';
  if (status === 'NOT_FOUND' || status === 'FAIL') {
    const error = status === 'FAIL' ? { code: -32603, message: 'fake get_context failure' }
      : { code: -32001, message: `Task not found: ${args.taskId}`, data: { tool: 'moe.get_context', codeName: 'TASK_NOT_FOUND' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id || 1, error }) + '\n');
  } else ok({ contextScope: 'status', task: { id: args.taskId, status } });
  process.exit(0);
}
if (tool === 'get_context' && args.taskId) {
  const countFile = path.join(moe,'context-count');
  const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile,'utf8') : 0) + 1;
  fs.writeFileSync(countFile,String(count));
  const file = path.join(moe,'attempts','attempt-postflight.json');
  if (count > 1 && ['REVIEW','DONE','ARCHIVED'].includes(process.env.FAKE_TASK_STATUS) && fs.existsSync(file)) {
    const a = JSON.parse(fs.readFileSync(file,'utf8'));
    if (a.phase === 'running') { a.phase = 'finalizing'; fs.writeFileSync(file,JSON.stringify(a)); }
  }
}
// moe.get_execution_readiness (CQ-M07d's {profile, ready, missingCapabilities,
// evaluatedAt}) from FAKE_READINESS. Unset: the default ok({success:true}) below,
// a malformed reply. `unknown`: McpAdapter's -32601 for an older daemon.
// `refuse`: a MoeError frame. `fail`: no reply at all (a transport failure).
// Anything else is JSON served as the tool text; unparseable JSON throws.
// FAKE_READINESS_AFTER=<n>:<mode> (inert unset): a profile flipping while the
// wrapper lives. .moe/readiness-count counts the reads; from read n+1 on the
// answer is FAKE_READINESS=<mode>. A malformed value throws.
if (tool === 'get_execution_readiness' && process.env.FAKE_READINESS_AFTER) {
  const m = /^(\d+):([\s\S]+)$/.exec(process.env.FAKE_READINESS_AFTER);
  if (!m) throw new Error('FAKE_READINESS_AFTER must be <n>:<mode>');
  ensureDir(moe);
  const counter = path.join(moe, 'readiness-count');
  let n = 0;
  try { n = Number(fs.readFileSync(counter, 'utf8')) || 0; } catch {}
  fs.writeFileSync(counter, String(++n));
  if (n > Number(m[1])) process.env.FAKE_READINESS = m[2];
}
if (tool === 'get_execution_readiness' && process.env.FAKE_READINESS) {
  const mode = process.env.FAKE_READINESS;
  const error = mode === 'unknown' ? { code: -32601, message: 'Tool not found: moe.get_execution_readiness' }
    : mode === 'refuse' ? { code: -32000, message: 'fixture readiness refused', data: { tool: 'moe.get_execution_readiness', codeName: 'FIXTURE_REFUSED' } }
    : null;
  if (mode === 'fail') process.exit(1);
  if (error) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id || 1, error }) + '\n');
  else ok(JSON.parse(mode));
  process.exit(0);
}

switch (tool) {
  case 'create_team': ok({ team: { id: 'team-smoke', name: args.name || 'Smoke' } }); break;
  case 'join_team': {
    // FAKE_JOIN_FULL=1: refused the way teamStore refuses a join to a full team.
    // FAKE_JOIN_FULL_UNTIL=N: only the first N joins are refused, as when a seat
    // frees up (or maxSize is raised) after the wrapper launched. .moe/join-count
    // counts every join; .moe/team-joined marks an accepted one.
    ensureDir(moe);
    const joinCount = path.join(moe, 'join-count');
    const joinN = Number(fs.existsSync(joinCount) ? fs.readFileSync(joinCount, 'utf8') : 0) + 1;
    fs.writeFileSync(joinCount, String(joinN));
    if (process.env.FAKE_JOIN_FULL === '1' || joinN <= Number(process.env.FAKE_JOIN_FULL_UNTIL || 0)) {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32000,message:'Team Smoke is full (max 10 members)',data:{tool:'moe.join_team'}}}) + '\n');
      process.exit(0);
    }
    fs.writeFileSync(path.join(moe, 'team-joined'), String(joinN));
    // The daemon answers with the team; the wrappers accept only a member list naming them.
    ok({ team: { id: args.teamId, name: 'Smoke', memberIds: [args.workerId] } }); break;
  }
  case 'chat_channels': ok({ channels: [{ id: 'chan-general', name: 'general', type: 'general' }] }); break;
  case 'chat_join': ok({ success: true }); break;
  case 'chat_read': {
    // FAKE_MENTION=1 models one unread message tagging the caller. The record
    // is also appended to the store the wrapper re-reads bodies from, so the
    // mention passes provenance instead of degrading to a delivery marker.
    // FAKE_MENTION=self (task-ecf78687) is the seat's OWN message tagging
    // itself, @all and its role group: the wrappers must skip it. FAKE_MENTION=
    // group is another sender's @all + role-group tag, which must still route.
    const fm = process.env.FAKE_MENTION;
    const m = fm === '1' ? { id: 'msg-fake-1', sender: 'human', mentions: [args.workerId || 'all'] }
      : fm === 'self' ? { id: 'msg-fake-self', sender: args.workerId, mentions: [args.workerId, 'all', 'workers'] }
      : fm === 'group' ? { id: 'msg-fake-group', sender: 'human', mentions: ['all', 'workers'] }
      : null;
    if (m && args.channel === 'chan-general') {
      const msg = { id: m.id, channel: 'chan-general', sender: m.sender, content: 'ping', mentions: m.mentions, timestamp: new Date().toISOString() };
      const dir = path.join(moe, 'messages');
      ensureDir(dir);
      fs.appendFileSync(path.join(dir, 'chan-general.jsonl'), JSON.stringify(msg) + '\n');
      ok({ messages: [msg], cursor: null, truncated: 0 });
      break;
    }
    ok({ messages: [], cursor: null, truncated: 0 });
    break;
  }
  case 'get_pending_questions': ok({ count: 0, tasks: [] }); break;
  case 'claim_next_task': {
    if (claimOnceIdle) { ok({ hasNext: false }); break; }
    if (process.env.FAKE_SEAT_JOBS && readRows(rpcLog).filter(r => r.tool === 'claim_next_task').length > 1) {
      ok({ hasNext: false, alreadyAssigned: { taskId: 'task-postflight', title: 'VM retry', status: 'WORKING' } }); break;
    }
    if (process.env.FAKE_CLAIM_MODE === 'resume') {
      // One-task-per-worker guard shape (util/claimEligibility.ts
      // heldTaskRefusal): the worker already holds an active task from a CLI
      // session that died mid-task, reported with the held record's status.
      const status = process.env.FAKE_TASK_STATUS || 'REVIEW';
      ok({
        hasNext: false,
        alreadyAssigned: { taskId: 'task-resume', title: 'Resume smoke', status },
        nextAction: { tool: 'moe.get_context', args: { taskId: 'task-resume', workerId: args.workerId }, reason: `One task per worker: you already hold task-resume (${status}).` },
        // FAKE_CLAIM_LAUNCH: the per-task tier hint (claimNextTask.ts launch).
        ...(process.env.FAKE_CLAIM_LAUNCH ? { launch: JSON.parse(process.env.FAKE_CLAIM_LAUNCH) } : {})
      });
    } else if (process.env.FAKE_CLAIM_MODE === 'blocked') {
      // The BLOCKED hold (claimEligibility.ts blockedHoldGuidance): the daemon
      // parked this worker's task via report_blocked; the wrapper must suppress
      // the relaunch and idle -- after landing any lingering baseline for it.
      ok({
        hasNext: false,
        alreadyAssigned: { taskId: 'task-resume', title: 'Resume smoke', status: 'BLOCKED', blockedReason: 'waiting on a peer' },
        nextAction: { tool: 'moe.report_blocked', args: { taskId: 'task-resume', workerId: args.workerId, reason: 'waiting on a peer' }, reason: 'You hold task-resume and it is BLOCKED.' }
      });
    } else if (process.env.FAKE_CLAIM_MODE === 'noteam'
      || (process.env.FAKE_CLAIM_MODE === 'noteam-until-joined' && !fs.existsSync(path.join(moe, 'team-joined')))) {
      // claimNextTask.ts noTeamMembershipRefusal: a SOLO seat whose every
      // candidate sits in an epic+status a live worker already holds.
      // noteam-until-joined: the same until a join is accepted, then idle.
      ok({ hasNext: false, code: 'NO_TEAM_MEMBERSHIP', nextAction: { tool: 'moe.join_team', args: { workerId: args.workerId }, reason: 'Worker belongs to no team.' } });
    } else if (['idle', 'noteam-until-joined'].includes(process.env.FAKE_CLAIM_MODE)) {
      // Nothing claimable and nothing held: the board state that used to make
      // the wrapper launch a CLI and tell it to claim itself.
      ok({ hasNext: false });
    } else if (process.env.FAKE_CLAIM_MODE === 'reload-hold') {
      ok(reloadHoldClaim());
    } else {
      ok({ ...attemptFixture(), hasNext: true, task: { id: 'task-postflight', title: 'Postflight smoke', status: 'WORKING', chatChannel: 'chan-task' },
        ...(claimWorkspace ? { workspace: claimWorkspace } : {}) });
    }
    break;
  }
  case 'get_context': {
    // Mirrors getContext.ts: the task projection carries NO epicId and NO order
    // (the resolved epic comes back alongside it instead). Daemons before the
    // explicit-taskId NOT_FOUND fix let an unresolvable taskId fall back to the
    // CALLER's currentTaskId rather than erroring -- so a stale id silently
    // answered with a different task.
    // 'empty'    => daemon answered but carried no task.
    // 'mismatch' => the pre-fix fallback: some OTHER task comes back.
    // 'error'    => the read fails (a JSON-RPC error), as moe-proxy answers a daemon that is down.
    // 'error-once' => the first read fails that way, later ones answer.
    // get_context with NO taskId is the post-flight adoption probe
    // (getContext.ts falls back to the caller's currentTaskId). Every other
    // caller passes a taskId, so this cannot disturb the other scenarios.
    if (!args.taskId) {
      const adopted = process.env.FAKE_ADOPTED_TASK_ID;
      ok(adopted ? { task: { id: adopted, status: 'WORKING' }, project: {}, epic: {} } : { project: {}, epic: {} });
      break;
    }
    if (process.env.FAKE_GET_CONTEXT_FAIL === 'empty') { ok({}); break; }
    const failedOnce = path.join(moe, 'context-failed-once');
    const errorOnce = process.env.FAKE_GET_CONTEXT_FAIL === 'error-once' && !fs.existsSync(failedOnce);
    if (errorOnce) fs.writeFileSync(failedOnce, '');
    if (process.env.FAKE_GET_CONTEXT_FAIL === 'error' || errorOnce) {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id||1,error:{code:-32603,message:'fixture: get_context failed'}}) + '\n');
      break;
    }
    const ctxTaskId = process.env.FAKE_GET_CONTEXT_FAIL === 'mismatch'
      ? 'task-someone-elses'
      : (args.taskId || 'task-postflight');
    const ctxPayload = {
      task: {
        id: ctxTaskId,
        status: process.env.FAKE_TASK_STATUS || 'WORKING',
        reopenCount: 0,
        implementationPlan: [],
        definitionOfDone: []
      },
      project: {}, epic: { id: 'epic-1', title: 'Smoke epic' }, nextAction: { tool: 'moe.start_step' }
    };
    // FAKE_CTX_IS_EPIC_FINAL=true|false models the newer daemon that computes
    // epic-final board-side; unset = an old daemon that doesn't serve the
    // field. FAKE_CTX_IS_EPIC_FINAL_AT=top places it top-level (beside the
    // epic) instead of on the task projection -- the wrapper accepts both.
    const fakeIef = process.env.FAKE_CTX_IS_EPIC_FINAL;
    if (fakeIef === 'true' || fakeIef === 'false') {
      const iefVal = fakeIef === 'true';
      if (process.env.FAKE_CTX_IS_EPIC_FINAL_AT === 'top') ctxPayload.isEpicFinal = iefVal;
      else ctxPayload.task.isEpicFinal = iefVal;
    }
    // FAKE_CTX_WORKSPACE: WT-02's top-level workspace (JSON). FAKE_CTX_COMMITS:
    // task.commits (a JSON array), the ledger rows the mode-mismatch guard reads.
    const ctxWorkspace = jsonKnob('FAKE_CTX_WORKSPACE'), ctxCommits = jsonKnob('FAKE_CTX_COMMITS');
    if (ctxWorkspace) ctxPayload.workspace = ctxWorkspace;
    if (ctxCommits !== undefined) {
      if (!Array.isArray(ctxCommits)) throw new Error('FAKE_CTX_COMMITS must be a JSON array');
      ctxPayload.task.commits = ctxCommits;
    }
    // FAKE_CTX_LANDING: task.landing as getContext.ts buildLanding serves it (a JSON
    // object: {lastCompletion?: {sha, ref, pushed, recordedAt}, lastCheckpoint?: {sha,
    // recordedAt}}), which a worktree-mode QA pre-flight reads (WT-13). Unset: no field.
    // FAKE_CTX_LANDING_FROM_CLAIM=N: no field before the Nth claim (the .moe/claim-count that FAKE_CLAIM_ONCE and
    // FAKE_CLAIM_LIMIT keep), so a seat's later claim finds a landed completion its first one lacked (task-3416b309).
    const ctxLanding = jsonKnob('FAKE_CTX_LANDING'), landingFrom = Number(process.env.FAKE_CTX_LANDING_FROM_CLAIM || 0);
    const claimsSoFar = landingFrom > 0 && fs.existsSync(path.join(moe, 'claim-count')) ? Number(fs.readFileSync(path.join(moe, 'claim-count'), 'utf8')) : 0;
    if (ctxLanding !== undefined && claimsSoFar >= landingFrom) {
      if (!ctxLanding || typeof ctxLanding !== 'object' || Array.isArray(ctxLanding)) throw new Error('FAKE_CTX_LANDING must be a JSON object');
      ctxPayload.task.landing = ctxLanding;
    }
    // FAKE_CTX_CONTRACT: task.executionContract (a JSON object), served only when set, as
    // getContext.ts does; the strong landing reads its requiredChecks (task-ee10405f). Unset: no field.
    const ctxContract = jsonKnob('FAKE_CTX_CONTRACT');
    if (ctxContract !== undefined) {
      if (!ctxContract || typeof ctxContract !== 'object' || Array.isArray(ctxContract)) throw new Error('FAKE_CTX_CONTRACT must be a JSON object');
      ctxPayload.task.executionContract = ctxContract;
    }
    // task.landingRetry (WT-03): present only while the finalize_attempt store above holds one.
    const retryFile = path.join(moe, 'landing-retry.json');
    if (fs.existsSync(retryFile)) ctxPayload.task.landingRetry = JSON.parse(fs.readFileSync(retryFile, 'utf8'));
    // FAKE_CTX_PAD_BYTES: pad task.description with ~N bytes of multibyte text so
    // the served context passes the 128 KiB single-argv limit (env vars cap there
    // too, so the harness cannot carry it in one). The unit is 25 UTF-8 bytes but
    // 13 characters, so a wrapper that counts characters instead of bytes still
    // sees a short prompt. served-context.json is byte-identical to the text ok()
    // serves: the same JSON.stringify of the same object.
    const padBytes = Number(process.env.FAKE_CTX_PAD_BYTES || 0);
    if (padBytes > 0) {
      const unit = '日本語日本語 "q" \\ ';
      ctxPayload.task.description = unit.repeat(Math.ceil(padBytes / Buffer.byteLength(unit)));
      const served = path.join(moe, 'served-context.json');
      fs.writeFileSync(`${served}.tmp`, JSON.stringify(ctxPayload)); // atomic: a loop wrapper rewrites it each pass
      fs.renameSync(`${served}.tmp`, served);
    }
    ok(ctxPayload);
    break;
  }
  // report_blocked: logged in order with the other RPCs; the task parks.
  // FAKE_REPORT_BLOCKED_FAIL=1: logged, then refused, so the task never parks (task-3416b309).
  case 'report_blocked':
    appendRpc();
    if (process.env.FAKE_REPORT_BLOCKED_FAIL === '1') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id||1,error:{code:-32603,message:'fixture: report_blocked failed'}}) + '\n');
      break;
    }
    ok({ success: true, status: 'BLOCKED' }); break;
  case 'list_tasks': {
    const epicTasks = [
      { id: 'task-postflight', status: process.env.FAKE_TASK_STATUS || 'WORKING', reopenCount: 0, epicId: 'epic-1', order: 1 },
      ...(process.env.FAKE_SIBLING_ORDER
        ? [{ id: 'task-sibling', status: 'BACKLOG', reopenCount: 0, epicId: 'epic-1', order: Number(process.env.FAKE_SIBLING_ORDER) }]
        : [])
    ];
    // An epic-scoped query asks about one epic's siblings, so it is bounded by
    // construction and always answers in full.
    if (args.epicId) { ok({ tasks: epicTasks.filter((t) => t.epicId === args.epicId) }); break; }
    // FAKE_LIST_TASKS_TRUNCATED models the real daemon behaviour that made the
    // production auto-commit path inert: an UNSCOPED list_tasks is capped at
    // DEFAULT_TASK_LIST_LIMIT and, once the project outgrows one page, the
    // just-completed task is simply not in the rows that come back.
    if (process.env.FAKE_LIST_TASKS_TRUNCATED === '1') {
      ok({
        tasks: [{ id: 'task-other', status: 'BACKLOG', reopenCount: 0, epicId: 'epic-other', order: 1 }],
        pagination: { limit: 1, offset: 0, returned: 1, total: 2, hasMore: true }
      });
      break;
    }
    ok({ tasks: epicTasks });
    break;
  }
  case 'chat_send': {
    const dir = path.join(moe, 'messages');
    ensureDir(dir);
    fs.appendFileSync(path.join(dir, `${args.channel}.jsonl`), JSON.stringify({ sender: args.workerId, content: args.content }) + '\n');
    ok({ success: true });
    break;
  }
  case 'heartbeat': {
    fs.appendFileSync(path.join(moe, 'heartbeat.log'), `${new Date().toISOString()} ${args.workerId}\n`);
    ok({ ok: true });
    break;
  }
  case 'get_commit_scope': {
    if (process.env.FAKE_SCOPE_FAIL === '1') { ok({}); break; }
    // Mirrors tools/getCommitScope.ts over the on-disk records: ASSERTED and
    // PLANNED are the record's own tiers (declaredSets); PEER is the same union
    // over every other record not DONE/ARCHIVED, visited in id order, the
    // first claimant of a path winning. Knobs:
    //   FAKE_SCOPE_PEER_DECLARED     path:taskId,... appended to PEER (split
    //                                on the last ':'; taskId defaults to
    //                                task-peer)
    //   FAKE_SCOPE_PEERS_ACTIVE=1    another worker is active (every other
    //                                open task is then held by a live peer)
    //   FAKE_SCOPE_PEER_ACTIVE=0|1   every peerDeclared entry's peerActive
    //                                (1 = true); unset omits the field, as a
    //                                daemon from before it does
    //   FAKE_SCOPE_PEER_FIELDS=<JSON object>  merged into every peerDeclared
    //                                entry (e.g. taskIds, editingTaskIds); unset
    //                                serves neither, as a daemon before
    //                                task-f943b687 does. JSON, not CSV: a
    //                                PowerShell variable set to '' is deleted.
    //   FAKE_SCOPE_FAIL=1            answer {} (no taskId): the wrappers take
    //                                their disk-fallback scope
    //   FAKE_SCOPE_DECLARED_FIELD=1  serve `declared` (the record's
    //                                declaredFiles) as the current daemon does;
    //                                unset models a daemon from before the
    //                                field, whose asserted paths all land
    //                                regardless of the baseline
    //   FAKE_SCOPE_ASSIGNEE=<id>|none  who holds the task. Unset or empty: the
    //                                caller (args.workerId, else nobody), as
    //                                before. `none`: unassigned. An empty value
    //                                is the same as unset because PowerShell
    //                                deletes a variable set to '', so the named
    //                                sentinel carries "unassigned" on every engine.
    //                                A caller that is neither the assignee nor the holder
    //                                of the task's finalizing attempt (read from
    //                                .moe/attempts, whatever FAKE_SCOPE_FINALIZING
    //                                serves) joins activePeerIds and makes peersActive
    //                                true, as the daemon's orphan rule does since
    //                                task-7d3428d1.
    //   FAKE_SCOPE_ASSIGNEE_ALIVE=0|1  assigneeAlive. Default true, false for `none`.
    //   FAKE_SCOPE_ASSIGNEE_PROTECTED=0|1  assigneeProtected. Default: true when
    //                                a worker holds the task, false when none does
    //                                (the daemon's answer for a registered owner and
    //                                for an unassigned task). 0 with ALIVE=0 is a
    //                                dead or missing owner; 1 with ALIVE=0 a quiet one.
    //   FAKE_SCOPE_OWNERSHIP_MODE=omit|malformed  unset serves assigneeProtected as
    //                                a boolean. `omit` leaves out that one key, as a
    //                                daemon from before the field does. `malformed`
    //                                serves String(value), so 'false' arrives as a
    //                                string, the coercion trap a wrapper must refuse.
    //   FAKE_SCOPE_FINALIZING=computed|null|malformed  unset leaves out
    //                                finalizingAttempt, as a daemon from before the
    //                                field does. `computed` serves the task's
    //                                finalizing attempt as claimEligibility.ts
    //                                finalizingAttemptsByTask selects it from
    //                                .moe/attempts ({attemptId, workerId,
    //                                generation}, highest generation, else null).
    //                                `null` serves null whatever the records say.
    //                                `malformed` serves the computed value with a
    //                                string generation, or the string 'null'.
    // The ALIVE, PROTECTED, OWNERSHIP_MODE and FINALIZING knobs accept only the
    // values above (empty counts as unset); anything else throws, so a typo cannot
    // pass a scenario.
    // Pre-flight answers with the record's own status (the FAKE_TASK_STATUS
    // knob models the status the task reaches AFTER the CLI ran).
    const knob = (name, allowed) => {
      const value = process.env[name];
      if (value === undefined || value === '') return null;
      if (!allowed.includes(value)) throw new Error(`${name} must be ${allowed.map((a) => JSON.stringify(a)).join(' or ')} (got ${JSON.stringify(value)})`);
      return value;
    };
    const ownerKnob = process.env.FAKE_SCOPE_ASSIGNEE || '';
    const assignedWorkerId = ownerKnob === '' ? (args.workerId || null) : ownerKnob === 'none' ? null : ownerKnob;
    const aliveKnob = knob('FAKE_SCOPE_ASSIGNEE_ALIVE', ['0', '1']);
    const protectedKnob = knob('FAKE_SCOPE_ASSIGNEE_PROTECTED', ['0', '1']);
    const ownershipMode = knob('FAKE_SCOPE_OWNERSHIP_MODE', ['omit', 'malformed']);
    const finalizingMode = knob('FAKE_SCOPE_FINALIZING', ['computed', 'null', 'malformed']);
    const assigneeAlive = aliveKnob === null ? ownerKnob !== 'none' : aliveKnob === '1';
    const assigneeProtected = protectedKnob === null ? assignedWorkerId !== null : protectedKnob === '1';
    const taskId = args.taskId || 'task-postflight';
    const rec = readTask(taskId);
    const { asserted, planned } = rec ? declaredSets(rec) : { asserted: [], planned: [] };
    // The task's finalizing attempt, read from .moe/attempts in every
    // FAKE_SCOPE_FINALIZING mode: the orphan rule below exempts its holder.
    // isHoldingFinalizingAttempt: phase finalizing, non-blank id/workerId,
    // safe-integer generation >= 1; the highest generation wins.
    const nonBlank = (v) => typeof v === 'string' && v.trim() !== '';
    let best = null;
    let attemptFiles = [];
    try { attemptFiles = fs.readdirSync(path.join(moe, 'attempts')).filter((f) => f.endsWith('.json')).sort(); } catch {}
    for (const f of attemptFiles) {
      let a;
      try { a = JSON.parse(fs.readFileSync(path.join(moe, 'attempts', f), 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
      if (!a || a.phase !== 'finalizing' || a.taskId !== taskId || !nonBlank(a.id) || !nonBlank(a.workerId)
        || !Number.isSafeInteger(a.generation) || a.generation < 1) continue;
      if (!best || a.generation >= best.generation) best = a;
    }
    const named = best && { attemptId: best.id, workerId: best.workerId, generation: best.generation };
    let finalizingAttempt = null;
    if (finalizingMode === 'computed') finalizingAttempt = named || null;
    if (finalizingMode === 'malformed') finalizingAttempt = named ? { ...named, generation: String(named.generation) } : 'null';
    const peerDeclared = [];
    const peerIds = [];
    const addPeer = (p, id) => { if (p && !peerDeclared.some((e) => e.path === p)) peerDeclared.push({ path: p, taskId: id }); };
    let recordFiles = [];
    try { recordFiles = fs.readdirSync(path.join(moe, 'tasks')).filter((f) => f.endsWith('.json')).sort(); } catch {}
    for (const f of recordFiles) {
      const other = readTask(f.replace(/\.json$/, ''));
      if (!other || !other.id || other.id === taskId || other.status === 'DONE' || other.status === 'ARCHIVED') continue;
      peerIds.push(other.id);
      const sets = declaredSets(other);
      for (const p of [...sets.asserted, ...sets.planned]) addPeer(p, other.id);
    }
    for (const ent of csv(process.env.FAKE_SCOPE_PEER_DECLARED)) {
      const i = ent.lastIndexOf(':');
      addPeer(i < 0 ? ent : ent.slice(0, i), (i < 0 ? '' : ent.slice(i + 1)) || 'task-peer');
    }
    const peerActive = process.env.FAKE_SCOPE_PEER_ACTIVE;
    if (peerActive === '0' || peerActive === '1') for (const e of peerDeclared) e.peerActive = peerActive === '1';
    if (process.env.FAKE_SCOPE_PEER_FIELDS) for (const e of peerDeclared) Object.assign(e, JSON.parse(process.env.FAKE_SCOPE_PEER_FIELDS));
    const livePeers = process.env.FAKE_SCOPE_PEERS_ACTIVE === '1';
    const orphanCaller = Boolean(args.workerId) && args.workerId !== assignedWorkerId && named?.workerId !== args.workerId;
    const activePeerIds = [...(livePeers ? ['worker-peer'] : []), ...(orphanCaller ? [args.workerId] : [])];
    ok({
      taskId,
      title: rec?.title || 'Postflight smoke',
      status: args.phase === 'preflight' ? (rec?.status || 'WORKING') : (process.env.FAKE_TASK_STATUS || rec?.status || 'WORKING'),
      epicId: 'epic-1',
      reopenCount: rec?.reopenCount || 0,
      assignedWorkerId,
      assigneeAlive,
      ...(ownershipMode === 'omit' ? {} : { assigneeProtected: ownershipMode === 'malformed' ? String(assigneeProtected) : assigneeProtected }),
      ...(finalizingMode === null ? {} : { finalizingAttempt }),
      asserted, planned,
      ...(process.env.FAKE_SCOPE_DECLARED_FIELD === '1' ? { declared: strList(rec?.declaredFiles) } : {}),
      touchedFiles: strList(rec?.touchedFiles), inferredPaths: strList(rec?.inferredPaths), unattributedPaths: strList(rec?.unattributedPaths),
      peerDeclared,
      livePeerIds: livePeers ? ['worker-peer'] : [],
      activePeerIds,
      peersActive: activePeerIds.length > 0,
      // BOARD candidates: own record, project.json and every record not held
      // by a live peer (the daemon also lists epics; no scenario seeds one).
      alwaysInclude: [`.moe/tasks/${taskId}.json`, '.moe/project.json', ...(livePeers ? [] : peerIds.map((id) => `.moe/tasks/${id}.json`))],
      excludePrefixes: [],
      policy: { autoCommit: true, checkpointCommits: true, checkpointPush: true, commitBoardState: true, commitHooks: false, undeclared: 'solo', contested: 'commit' }
    });
    break;
  }
  case 'record_commit': {
    // The daemon ledger: one JSON line per landing outcome, asserted on by
    // the scope scenarios (kind, paths, inferredPaths, unattributedPaths).
    ensureDir(moe);
    fs.appendFileSync(path.join(moe, 'record_commit.jsonl'), JSON.stringify(args) + '\n');
    ok({ success: true, taskId: args.taskId, sha: args.sha, kind: args.kind, outcome: args.outcome, commitCount: 1, filesModified: strList(args.paths), addedPaths: strList(args.paths) });
    break;
  }
  case 'declare_files': ok({ success: true, taskId: args.taskId, declaredFiles: strList(args.paths), addedPaths: strList(args.paths) }); break;
  case 'release_task': {
    // releaseTask.ts in miniature for scenario AH: every call is logged in
    // order with the other RPCs; FAKE_RELEASE_REFUSE=<codeName> refuses it the
    // way the ownership and fencing gates do, before anything is written.
    appendRpc();
    const refuse = process.env.FAKE_RELEASE_REFUSE;
    if (refuse) {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32003,message:'['+refuse+'] fixture release refused',
        data:{tool:'moe.release_task',codeName:refuse}}}) + '\n');
      break;
    }
    ok({ success: true, taskId: args.taskId, previousWorkerId: args.workerId, releasedBy: args.workerId, status: 'WORKING', message: `Task ${args.taskId} released from ${args.workerId}` });
    break;
  }
  case 'deregister_worker': {
    // The EXIT-trap deregister; scenario W proves it still runs after the
    // teardown rescue.
    fs.appendFileSync(path.join(moe, 'deregister.log'), `${new Date().toISOString()} ${args.workerId} ${args.reason || ''}\n`);
    // [hot reload race]: FAKE_RELOAD_RACE_SRC's bytes overwrite FAKE_RELOAD_RACE_DST
    // in place, once, inside a hot reload's own deregister: after the wrapper
    // checked its bytes are committed, before it loads them. An fs error throws.
    const raceSrc = process.env.FAKE_RELOAD_RACE_SRC;
    if (args.reason === 'wrapper_restart' && raceSrc && fs.existsSync(raceSrc)) {
      fs.writeFileSync(process.env.FAKE_RELOAD_RACE_DST, fs.readFileSync(raceSrc));
      fs.unlinkSync(raceSrc);
    }
    if (process.env.FAKE_CLAIM_MODE !== 'reload-hold') { ok({ success: true }); break; }
    // reload-hold: deregisterWorker.ts's answer. The holder's wrapper_restart
    // keeps its task (heldTaskIds + holdUntil, the 120 s default); any other
    // reason releases it, and a seat holding nothing releases nothing.
    const holderId = reloadHolder() === args.workerId ? args.workerId : null;
    const keepsHold = holderId !== null && args.reason === 'wrapper_restart';
    if (holderId !== null && !keepsHold) fs.rmSync(reloadHoldFile, { force: true });
    const released = holderId !== null && !keepsHold ? ['task-postflight'] : [];
    const holdUntil = keepsHold ? new Date(Date.now() + 120000).toISOString() : undefined;
    ok({ success: true, workerId: args.workerId, alreadyDead: false, releasedTaskIds: released, releasedCount: released.length,
      heldTaskIds: keepsHold ? ['task-postflight'] : [], ...(keepsHold ? { holdUntil } : {}),
      message: keepsHold ? `${args.workerId} reloading; holding 1 task(s) for its relaunch until ${holdUntil}`
        : `${args.workerId} deregistered; released ${released.length} task(s)` });
    break;
  }
  case 'lease_account':
  case 'report_account_usage': {
    // leaseAccount.ts in miniature, for the [accounts] scenario: no rotation
    // without FAKE_ACCOUNT_HOME; with FAKE_ACCOUNT_WAIT_ONCE the first lease
    // finds every account spent; otherwise the first of acct-1, acct-2 that no
    // report refused or signed out. Every call is logged.
    const log = path.join(moe, 'account-rpcs.jsonl');
    const rows = readRows(log);
    fs.appendFileSync(log, JSON.stringify({ tool, args }) + '\n');
    if (tool === 'report_account_usage') { ok({ recorded: true, blockedUntil: null, peakPercent: null }); break; }
    if (args.provider === 'codex') { ok({ provider: 'codex', rotation: false, reason: null }); break; }
    const home = process.env.FAKE_ACCOUNT_HOME;
    const spent = { rotation: true, accountId: null, retryAt: new Date(Date.now() + 3600000).toISOString(), retryInSec: 3600, switchAtPercent: 90 };
    if (!home) { ok({ rotation: false, reason: null }); break; }
    if (process.env.FAKE_ACCOUNT_WAIT_ONCE && !rows.some(r => r.tool === 'lease_account')) { ok(spent); break; }
    const parked = new Set(rows.filter(r => r.tool === 'report_account_usage' && (r.args.refused === true || r.args.signIn)).map(r => r.args.accountId));
    const id = ['acct-1', 'acct-2'].find(a => !parked.has(a));
    ok(id ? { rotation: true, accountId: id, label: id, configDir: path.join(home, id), peakPercent: id === 'acct-1' ? 12.5 : null, switchAtPercent: 90 } : spent);
    break;
  }
  default: ok({ success: true });
}
