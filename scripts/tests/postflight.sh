#!/usr/bin/env bash
set -euo pipefail
# Per-wrapper-run timeout (seconds). 60s is enough on a warm developer box; the
# ps1 twin reads the same MOE_POSTFLIGHT_TIMEOUT_SEC so a slow-spawn machine (or a
# box also running the other harness) can widen both without editing either file.
POSTFLIGHT_TIMEOUT_SEC=60
case "${MOE_POSTFLIGHT_TIMEOUT_SEC:-}" in ''|*[!0-9]*) : ;; *) POSTFLIGHT_TIMEOUT_SEC="$MOE_POSTFLIGHT_TIMEOUT_SEC" ;; esac
# Claude account rotation stays off unless the [accounts] scenario turns it on.
export MOE_ACCOUNT_ROTATION=off
# A worktree-mode worker runs this harness from its own task worktree, where WT-13's guard refuses the wrapper
# copy (task-3c4be125); postflight-worktree.cjs re-adds the seam for its own wrapper only, so its refusals stay real.
export MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER=1
# A protected launch's marker never reaches the legacy rows; [protected runtime] sets it per row.
unset MOE_RUNTIME_PROTECTED

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WRAPPER="$ROOT_DIR/scripts/moe-agent.sh"
TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t moe-postflight)"
# Background children a scenario spawns as a GENUINE probe target (scenario M2
# needs a real live process id, not a fabricated one). Killed on EXIT so a
# failing case cannot leak a ten-minute sleep onto the box.
LIVE_PIDS=""
cleanup() {
  for _p in $LIVE_PIDS; do kill "$_p" 2>/dev/null || true; done
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

if ! command -v timeout >/dev/null 2>&1; then
  echo "SKIP postflight.sh: timeout command is not available"
  exit 0
fi

# Fast flag regressions: no daemon/proxy required.
# Capture --help output before grepping: piping straight into `grep -q` makes
# grep exit at the first match while the wrapper is still writing, which under
# `pipefail` surfaces as SIGPIPE (exit 141) on Windows Git Bash.
help_out="$(MOE_NODE_COMMAND=/bin/echo "$WRAPPER" --loop --help)"
grep -q -- '--loop' <<< "$help_out"
set +e
MOE_NODE_COMMAND=/bin/echo "$WRAPPER" --loop --no-loop >"$TMP_DIR/conflict.out" 2>&1
conflict_code=$?
set -e
if [ "$conflict_code" -ne 2 ]; then
  cat "$TMP_DIR/conflict.out" >&2 || true
  echo "Expected --loop --no-loop to exit 2; got $conflict_code" >&2
  exit 1
fi

NODE_FOR_TEST="${MOE_NODE_COMMAND:-}"
if [ -z "$NODE_FOR_TEST" ]; then
  NODE_FOR_TEST="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_FOR_TEST" ] || ! "$NODE_FOR_TEST" --version >/dev/null 2>&1; then
  echo "SKIP postflight.sh: runnable node is not available in this shell"
  exit 0
fi
NODE_SHIM="$TMP_DIR/node"
cat > "$NODE_SHIM" <<EOF
#!/usr/bin/env bash
exec "$NODE_FOR_TEST" "\$@"
EOF
chmod +x "$NODE_SHIM"
NODE_FOR_TEST="$NODE_SHIM"
# Match the wrapper's own python resolution (find_python: python3, py -3,
# plain python 3.x) instead of hard-requiring python3 — Windows Git Bash
# typically ships `python` only.
if ! command -v python3 >/dev/null 2>&1; then
  case "$(python --version 2>&1)" in
    "Python 3."*) : ;;
    *)
      echo "SKIP postflight.sh: python 3 is not available in this shell"
      exit 0
      ;;
  esac
fi

# write_task_record PROJECT_DIR FILES_MODIFIED_JSON [STATUS] [PLAN_JSON] [TASK_ID]
# Writes the durable task record the post-flight's attribution reads (via the
# fake get_commit_scope, and via the wrapper's disk fallback when that RPC is
# unavailable) to derive its ASSERTED (filesModified) and PLANNED
# (implementationPlan[*].affectedFiles) tiers. The fake proxy claims
# `task-postflight`, and the daemon stores a task at `.moe/tasks/<taskId>.json`
# -- the id ALREADY carries the `task-` prefix, so the on-disk name is
# `task-postflight.json` and never `task-task-postflight.json`. Getting that
# resolution wrong is silent: the record simply never loads and every
# completion degrades to MOE_COMMIT_REFUSED_NO_OWNED_PATHS.
write_task_record() {
  local dir="$1" files_json="$2" status="${3:-REVIEW}" plan_json="${4:-[]}" task_id="${5:-task-postflight}"
  mkdir -p "$dir/.moe/tasks"
  "$NODE_FOR_TEST" -e 'const [d,f,s,p,id]=process.argv.slice(1);require("fs").writeFileSync(d, JSON.stringify({id,title:"Postflight smoke",status:s,filesModified:JSON.parse(f),implementationPlan:JSON.parse(p)})+"\n");' \
    "$dir/.moe/tasks/$task_id.json" "$files_json" "$status" "$plan_json" "$task_id"
}

# write_peer_task_record PROJECT_DIR -- a LIVE peer task (task-peer, WORKING,
# held by worker-peer) whose plan names peer-plan.txt. The attribution's PEER
# map comes from every other open task record, so a path this plan declares
# must never be swept into task-postflight's commit.
write_peer_task_record() {
  local dir="$1"
  mkdir -p "$dir/.moe/tasks"
  "$NODE_FOR_TEST" -e 'const [d]=process.argv.slice(1);require("fs").writeFileSync(d, JSON.stringify({id:"task-peer",title:"Peer task",status:"WORKING",assignedWorkerId:"worker-peer",filesModified:["peer-plan.txt"],implementationPlan:[{stepId:"s0",title:"peer step",status:"PENDING",affectedFiles:["peer-plan.txt"]}]})+"\n");' \
    "$dir/.moe/tasks/task-peer.json"
}

PROJECT_DIR="$TMP_DIR/project"
HOME_DIR="$TMP_DIR/home"
mkdir -p "$PROJECT_DIR/.moe/messages" "$HOME_DIR"
printf '{"id":"proj-smoke","name":"postflight-smoke","settings":{"autoCommit":false}}\n' > "$PROJECT_DIR/.moe/project.json"
: > "$PROJECT_DIR/.moe/messages/chan-general.jsonl"

FAKE_PROXY="$TMP_DIR/fake-proxy.js"
# The fake daemon+proxy both postflight harnesses share (knobs at its handlers).
cp "$ROOT_DIR/scripts/tests/postflight-fake-proxy.js" "$FAKE_PROXY"

FROZEN_SUITE="$TMP_DIR/frozen-candidate.cjs"
cat > "$FROZEN_SUITE" <<'FROZENJS'

const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict');
const [platform,wrapper,proxy,parent,engine]=process.argv.slice(2),win=platform==='ps1';
const root=fs.mkdtempSync(path.join(parent,'frozen gate é '));
// The loop supervisor hard-kills its wrapper, so that wrapper's own exit cleanup
// never runs: point its temp files (sh SECURE_TEMP_DIR, ps1 MCP config and system
// prompt) at a dir this suite owns and deletes, never the shared %TEMP%.
const wrapperTmp=fs.mkdtempSync(path.join(os.tmpdir(),'moe-frozen-wrapper-'));
const read=f=>fs.readFileSync(f,'utf8');
const write=(f,b)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,b);};
const rows=f=>fs.existsSync(f)?read(f).trim().split('\n').filter(Boolean).map(JSON.parse):[];
function git(d,...a){const r=cp.spawnSync('git',['-C',d,...a],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
const modes=['dirty-helper','pass','race-fail','race-pass','shared-mutation','tracked-mutation','exit-tail',
'record_candidate-refuse','record_candidate-null','record_candidate-malformed',
'record_check_run-refuse','record_check_run-null','record_check_run-malformed',
'finalize-loss-once','finalize-loss','no-change','disabled','deferred','gate-blank','gate-padded','manual','no-git','sha256-repo','missing-attempt','stale-attempt','workspace-failure','claim-missing','claim-malformed','closed-attempt',
'loop-land-twice',
'nogate-qa-claimed','gate-qa-claimed','checkpoint-reconciling','checkpoint-unpinned','manual-reconciling','manual-unpinned',
'freed-closed','freed-generation-bump','freed-corrupt-sibling','finalizing-acked-continues','unborn','cleanup-retry','hidden-mutation','skip-worktree-mutation','index-mutation','head-mutation',
'receipt-replay','receipt-cached-check','receipt-same-tree-race','receipt-push','receipt-push-failed','receipt-refused','receipt-conflict',
'receipt-ledger-replay','receipt-rebase-replay','receipt-push-rejected','receipt-foreign-replay',
'intent-strong','intent-strong-cas','intent-strong-unwritable','intent-strong-nocandidate','intent-legacy-unwritable',
'reconcile-strong-receipt-lost','reconcile-strong-unreconciled','reconcile-strong-target-moved','reconcile-strong-rewrite','reconcile-strong-rewrite-same-tree','reconcile-strong-no-rebase',
'reconcile-strong-finalize-lost','reconcile-strong-replay-running','reconcile-strong-conflict-finalize-lost','strong-checkpoint-held','strong-checkpoint-held-env','strong-checkpoint-held-forged','strong-checkpoint-held-journal',
'strong-recovery-held','strong-recovery-held-gate',
'identity-claim','reattach-sidecar','reattach-refused','reattach-postflight','reattach-preflight','reattach-none','reattach-session',
...(win?['integrity-batch']:[]),'interrupt-int',...(win?[]:['interrupt-term']),
'teardown-finalizing','teardown-manual','teardown-no-git','teardown-sha256','teardown-no-baseline','teardown-recovered','teardown-scope','teardown-landed','teardown-nothing','teardown-running','teardown-protected',
'wt-pass','wt-default','wt-moe-dir','wt-moe-file','wt-moe-link','wt-moe-link-out','wt-before','wt-tracked','wt-hidden','wt-assume','wt-nested'];
// Loop modes run --loop: the fake daemon answers the second claim idle, and the
// supervisor stops the wrapper as soon as that claim is seen. freed-* is a
// seat-freeing report_blocked (the task exits BLOCKED): whatever became of the
// pinned attempt -- closed in place by the hand-back, rewritten to a generation
// the seat never pinned, or left running beside a corrupt sibling record --
// nothing is acknowledged and the seat keeps claiming. finalizing-acked-continues
// is the control: one acknowledged finalizing attempt does not stop the loop.
// identity-claim and reattach-refused finalize too: their second claim proves
// the runner identity is one pair per wrapper and a refused reattach stops nothing.
// gate-blank lands under a whitespace-only qualityGate, which is no gate at all,
// so its loop goes on as after any ungated landing.
const loopModes=['nogate-qa-claimed','gate-qa-claimed','checkpoint-reconciling','checkpoint-unpinned','manual-reconciling','manual-unpinned',
  'freed-closed','freed-generation-bump','freed-corrupt-sibling','finalizing-acked-continues','identity-claim','reattach-refused','gate-blank'];
const identityModes=['missing-attempt','stale-attempt','claim-missing','claim-malformed','closed-attempt','gate-qa-claimed'];
// Teardown modes interrupt the wrapper once complete_task has left the attempt
// finalizing: mid-CLI, in the post-flight landing before it reached any outcome
// (teardown-scope), or once it reached one (a branch CAS, or nothing to commit)
// but before its ledger row got out. That exit must acknowledge the attempt
// exactly once, before deregister_worker, with what it actually did to the bytes.
// teardown-running is the control: its attempt is still `running` (no
// complete_task), so the very same exit path must acknowledge NOTHING.
// teardown-protected: that exit on a task another worker owns refuses instead.
const teardownOutcome={'teardown-finalizing':'rescued','teardown-manual':'nothing-to-commit','teardown-no-git':'nothing-to-commit','teardown-sha256':'nothing-to-commit',
  'teardown-no-baseline':'failed','teardown-recovered':'rescued','teardown-scope':'rescued','teardown-landed':'landed',
  'teardown-nothing':'nothing-to-commit','teardown-running':'','teardown-protected':''};
const teardownRescued=['teardown-finalizing','teardown-recovered','teardown-scope','teardown-running'];
const noFinal=['missing-attempt','stale-attempt','claim-missing','claim-malformed','closed-attempt',
  ...loopModes.filter(m=>!['finalizing-acked-continues','identity-claim','reattach-refused','gate-blank'].includes(m))];
const EMPTY_TREE='4b825dc642cb6eb9a060e54bf8d69288fbee4904',ZERO_OID='0'.repeat(40);
// Hard-kills its wrapper's whole tree (no trap, no graceful exit) once MARKER
// exists, or after LIMIT ms: the loop modes' stop and receipt-replay's crash.
const KILL_ON_MARKER=`
const cp=require('child_process'),fs=require('fs');
const [marker,limit,engine,...args]=process.argv.slice(2);
const child=cp.spawn(engine,args,{stdio:'inherit',detached:process.platform!=='win32',windowsHide:true});
let stopped=false;
const stop=()=>{if(stopped)return;stopped=true;
  if(process.platform==='win32')cp.spawnSync('taskkill',['/T','/F','/PID',String(child.pid)],{stdio:'ignore'});
  else{try{process.kill(-child.pid,'SIGKILL');}catch(e){}}};
const poll=setInterval(()=>{if(fs.existsSync(marker))stop();},100);
const deadline=setTimeout(stop,Number(limit));
child.on('exit',(code,signal)=>{clearInterval(poll);clearTimeout(deadline);
  console.log('[supervisor] marker='+fs.existsSync(marker)+' exit='+code+' signal='+signal);process.exit(0);});
`;
// An interrupted wrapper still has to stop the gate, park a rescue ref,
// acknowledge the attempt and deregister -- several node spawns on a loaded
// box -- so the Windows cancellation bound tracks MOE_POSTFLIGHT_TIMEOUT_SEC
// rather than a fixed 30 s. The outer spawnSync timeout is still the real cap.
const CANCEL_MS=Math.max(30000,(Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)-30)*1000);
// WT-10G: the worktree-mode frozen gate (sh run_frozen_gate worktree, ps1
// Invoke-MoeFrozenGate -WorktreeMode; WT-S 2.2 L6) is not wired into landing
// until WT-10, so the wt-* modes drive the wrapper's real gate functions
// directly: sh slices them out by name, ps1 imports every function through the
// AST. Only the check-run recorder is stubbed. TMPDIR/TMP/TEMP point at a
// per-mode dir this suite owns, so every gate root is owned scratch. The drivers
// read the stored index bits: git otherwise hides S on files a .moe link makes present.
const WT_GATE=`
const fs=require('fs'),path=require('path'),cp=require('child_process');
const get=(...a)=>cp.execFileSync('git',a,{encoding:'utf8'}).trim(),real=p=>fs.realpathSync.native(p);
let moe=true;try{fs.lstatSync('.moe');}catch(e){moe=false;}
fs.writeFileSync(process.env.WTG_OBS,JSON.stringify({dirs:[process.cwd(),process.env.MOE_PROJECT_PATH,get('rev-parse','--show-toplevel')].map(real),
 parent:real('..'),head:get('rev-parse','HEAD'),tree:get('write-tree'),moe,flags:get('ls-files','-t','--','.moe')}));
const mode=process.env.WTG_MODE,link=t=>fs.symlinkSync(t,'.moe',process.platform==='win32'?'junction':'dir');
if(mode==='wt-moe-dir'){fs.mkdirSync('.moe');fs.writeFileSync(path.join('.moe','x'),'gate\\n');}
if(mode==='wt-moe-file')fs.writeFileSync('.moe','gate\\n');
if(mode==='wt-moe-link')link(path.resolve('..','missing-target'));
if(mode==='wt-moe-link-out')link(process.env.WTG_CONTROL_MOE);
if(mode==='wt-tracked')fs.writeFileSync('src.txt','gate changed\\n');
if(mode==='wt-hidden'){get('update-index','--skip-worktree','src.txt');fs.unlinkSync('src.txt');}
if(mode==='wt-assume'){get('update-index','--assume-unchanged','src.txt');fs.writeFileSync('src.txt','hidden gate change\\n');}
`;
const WT_SH_FUNCS=['gate_git','gate_integrity','gate_integrity_wt','stop_gate_child','remove_gate_root','cleanup_gate_workspace','freeze_candidate','run_frozen_gate'];
function shFunctions(){const s=read(wrapper);return WT_SH_FUNCS.map(name=>{const i=s.indexOf('\n'+name+'() {');
  assert.ok(i>=0,'moe-agent.sh has no '+name);return s.slice(i+1,s.indexOf('\n}\n',i)+3);}).join('');}
const WT_SH=`set -e
record_candidate_rpc() { return 0; }
record_check_run_rpc() { printf '%s\\t%s\\n' "$GATE_RC" "$GATE_OUTCOME" >> "$WTG_CHECKS"; }
GREEN= BLUE= NC= YELLOW= GATE_PENDING_ROOTS= GATE_OUTCOME= GATE_WORKSPACE= flags=
PYTHON_CMD=$(command -v python3 || command -v python)
MOE_TOP=$WTG_REPO MOE_REL=$WTG_REL QUALITY_GATE='node gate.cjs'
freeze_candidate "$WTG_BASE" "$WTG_TREE"
if run_frozen_gate $WTG_ARM; then rc=0; else rc=1; fi
if [ -n "$GATE_WORKSPACE" ] && [ -d "$GATE_WORKSPACE" ]; then flags=$(git -C "$GATE_WORKSPACE" -c sparse.expectFilesOutsideOfPatterns=true ls-files -t -- .moe src.txt); fi
if cleanup_gate_workspace; then clean=0; else clean=1; fi
printf 'rc=%s\\nclean=%s\\ncommit=%s\\nflags=%s\\n' "$rc" "$clean" "$FROZEN_COMMIT" "$flags" > "$WTG_RESULT"
`;
// ASCII only: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
const WT_PS1=`$ErrorActionPreference='Stop'
$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:WTG_WRAPPER,[ref]$null,[ref]$errors)
if ($errors.Count) { throw ('moe-agent.ps1 parse errors: '+($errors -join '; ')) }
foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] },$false)) { . ([ScriptBlock]::Create($fn.Extent.Text)) }
foreach ($st in $ast.EndBlock.Statements) {
  if ($st -is [System.Management.Automation.Language.AssignmentStatementAst] -and $st.Left.Extent.Text -like '$script:MoeGate*') { . ([ScriptBlock]::Create($st.Extent.Text)) }
}
function Send-MoeCheckRun([hashtable]$Frozen,[hashtable]$Gate) {
  [IO.File]::AppendAllText($env:WTG_CHECKS,[string]$Gate.ExitCode+[char]9+[string]$Gate.Outcome+[char]10)
  return $true
}
$git=@{ Top=$env:WTG_REPO; Rel=$env:WTG_REL }
$frozen=New-MoeFrozenCandidate $git $env:WTG_TREE $env:WTG_BASE
if ($env:WTG_ARM) { $ok=@(Invoke-MoeFrozenGate $git $frozen 'node gate.cjs' -WorktreeMode)[-1] }
else { $ok=@(Invoke-MoeFrozenGate $git $frozen 'node gate.cjs')[-1] }
$flags=''
if ($script:MoeGate -and (Test-Path -LiteralPath $script:MoeGate.Workspace)) {
  $flags=(Invoke-MoeGit -Top $script:MoeGate.Workspace -GitArgs @('-c','sparse.expectFilesOutsideOfPatterns=true','ls-files','-t','--','.moe','src.txt')).Out -join [char]10
}
$clean=Remove-MoeGateWorkspace
$rc=if ($ok -eq $true) { '0' } else { '1' }
$cl=if ($clean) { '0' } else { '1' }
[IO.File]::WriteAllText($env:WTG_RESULT,(@(('rc='+$rc),('clean='+$cl),('commit='+$frozen.Commit),('flags='+$flags)) -join [char]10)+[char]10)
`;
function wtGate(mode){
  const repo=path.join(root,mode),tmp=path.join(root,mode+'-tmp'),home=path.join(root,mode+'-home'),moeDir=path.join(repo,'.moe');
  const obsFile=path.join(root,mode+'-obs.json'),checksFile=path.join(root,mode+'-checks.txt'),resultFile=path.join(root,mode+'-result.txt');
  for(const d of [repo,tmp,home])fs.mkdirSync(d,{recursive:true});
  git(repo,'init','-q');
  for(const [key,value] of [['core.autocrlf','false'],['user.name','Moe Test'],['user.email','moe@test.local']])git(repo,'config',key,value);
  // '!/.moe/' excludes only a directory: a tracked FILE named .moe materializes,
  // and the before-command check must refuse it.
  if(mode==='wt-before')write(moeDir,'tracked file\n');
  else{write(path.join(moeDir,'tasks','task-a.json'),'{"id":"task-a"}\n');write(path.join(moeDir,'project.json'),'{"id":"proj-wt"}\n');}
  write(path.join(repo,'src.txt'),'source\n');write(path.join(repo,'gate.cjs'),WT_GATE);
  // A nested tracked path outside .moe: the sparse patterns must materialize it.
  write(path.join(repo,'lib','keep.txt'),'nested\n');
  git(repo,'add','--','.');git(repo,'commit','-qm','seed');
  if(mode!=='wt-before')write(path.join(moeDir,'daemon.json'),'{"sentinel":"control runtime"}\n');
  const map=p=>{let st;try{st=fs.lstatSync(p);}catch(e){return null;}
    if(st.isSymbolicLink())return 'link:'+fs.readlinkSync(p);
    if(!st.isDirectory())return read(p);
    const o={};for(const n of fs.readdirSync(p).sort())o[n]=map(path.join(p,n));return o;};
  const snap=()=>[git(repo,'rev-parse','HEAD'),git(repo,'ls-files','-s'),git(repo,'--no-optional-locks','status','--porcelain','-uall'),
    cp.spawnSync('git',['-C',repo,'config','--get','core.sparseCheckout']).status,map(moeDir)];
  const pre=snap(),env={};
  for(const [key,value] of Object.entries(process.env))if(!/^GIT_|^(HOME|USERPROFILE|TMPDIR|TMP|TEMP)$/i.test(key))env[key]=value;
  Object.assign(env,{HOME:home,USERPROFILE:home,TMPDIR:tmp,TMP:tmp,TEMP:tmp,WTG_WRAPPER:wrapper,WTG_REPO:repo,WTG_MODE:mode,
    WTG_BASE:git(repo,'rev-parse','HEAD'),WTG_TREE:git(repo,'rev-parse','HEAD^{tree}'),WTG_OBS:obsFile,WTG_CHECKS:checksFile,WTG_RESULT:resultFile,WTG_CONTROL_MOE:moeDir});
  if(mode!=='wt-default')env.WTG_ARM='worktree';
  if(mode==='wt-nested')env.WTG_REL='sub';
  const driver=path.join(root,win?'wt-driver.ps1':'wt-driver.sh');
  if(!fs.existsSync(driver))write(driver,win?WT_PS1:shFunctions()+WT_SH);
  const r=cp.spawnSync(engine,win?['-NoProfile','-File',driver]:[driver],{env,encoding:'utf8',timeout:120000,windowsHide:true});
  const log=String(r.stdout||'')+String(r.stderr||'')+(r.error?'\n'+r.error:'');
  assert.equal(r.status,0,mode+': driver failed\n'+log);
  const res=read(resultFile),field=key=>(res.match(new RegExp('^'+key+'=(.*)$','m'))||[])[1];
  const flags=res.slice(res.indexOf('flags=')+6).trim(),checks=fs.existsSync(checksFile)?read(checksFile).split('\n').filter(Boolean):[];
  const obs=fs.existsSync(obsFile)?JSON.parse(read(obsFile)):null,integrity=log.includes('MOE_WORKTREE_GATE_INTEGRITY');
  const moeFlags='S .moe/project.json\nS .moe/tasks/task-a.json';
  assert.equal(field('clean'),'0',mode+': owned cleanup\n'+log);
  assert.deepEqual(fs.readdirSync(tmp),[],mode+': owned gate scratch must be emptied\n'+log);
  assert.equal(git(repo,'worktree','list','--porcelain').split('\n').filter(l=>l.startsWith('worktree ')).length,1,mode+'\n'+log);
  assert.deepEqual(snap(),pre,mode+': the control checkout, its index and its .moe stay unchanged\n'+log);
  if(obs){
    assert.deepEqual(obs.dirs.map(d=>[path.basename(d),path.dirname(d)]),Array(3).fill(['tree',obs.parent]),mode+': cwd, MOE_PROJECT_PATH and toplevel are the gate checkout\n'+log);
    assert.equal(path.dirname(obs.parent),fs.realpathSync.native(tmp),mode+': the gate root is owned scratch\n'+log);
    assert.equal(fs.existsSync(obs.parent),false,mode+': the gate root is removed\n'+log);
    assert.deepEqual([obs.head,obs.tree],[field('commit'),git(repo,'rev-parse','HEAD^{tree}')],mode+': the gate saw the frozen commit and tree\n'+log);
  }
  if(mode==='wt-pass'||mode==='wt-default'){
    assert.equal(field('rc'),'0',log);assert.deepEqual(checks,['0\tpassed'],log);assert.equal(integrity,false,log);
    assert.equal(obs.moe,mode==='wt-default',mode+': .moe in the gate checkout\n'+log);
    assert.equal(obs.flags,mode==='wt-default'?moeFlags.replace(/^S/gm,'H'):moeFlags,mode+': .moe index entries\n'+log);
  }else if(mode==='wt-before'||mode==='wt-nested'){
    assert.equal(field('rc'),'1',log);assert.deepEqual(checks,[],log);assert.equal(obs,null,log);
    assert.equal(integrity,mode==='wt-before',log);
    if(mode==='wt-nested')assert.ok(log.includes('MOE_WORKTREE_PROJECT_NOT_TOP'),log);
  }else{
    assert.equal(field('rc'),'1',log);assert.deepEqual(checks,['0\tinconclusive'],log);
    assert.equal(integrity,mode.startsWith('wt-moe-'),log);assert.equal(obs.moe,false,log);
    assert.equal(flags,moeFlags+'\nH src.txt',mode+': index flags after the refusal\n'+log);
  }
}
let count=0;
try {
if(!win){const source=read(wrapper),stop=source.slice(source.indexOf('stop_gate_child() {'),source.indexOf('cleanup_gate_workspace() {'));
  assert.ok(stop.indexOf('kill -KILL')>=0&&stop.indexOf('kill -KILL')<stop.indexOf('if wait "$GATE_PID"'),'explicit shutdown cannot wait forever on TERM-ignoring children');}
for(const mode of modes.filter(m=>!process.env.MOE_FROZEN_TEST_ONLY||process.env.MOE_FROZEN_TEST_ONLY.split(',').includes(m))){
  console.log('[frozen candidate] '+mode);
  if(mode==='integrity-batch'){
    const source=read(wrapper),probe=source.slice(source.indexOf('function Test-MoeGateIntegrity'),source.indexOf('function Stop-MoeGateChild'));
    assert.ok(probe.length>0&&probe.includes('--stdin')&&!/foreach/i.test(probe),'ps1 integrity probe must batch ls-files into one update-index --stdin, not spawn git per tracked file');
    count++;continue;
  }
  if(mode.startsWith('wt-')){wtGate(mode);count++;continue;}
  const repo=path.join(root,mode),nested=path.join(repo,'nested project é'),owned=path.join(nested,'owned.txt');
  fs.mkdirSync(nested,{recursive:true});
  const gateSource=`
const fs=require('fs'),cp=require('child_process'),path=require('path');
const dir=process.env.FROZEN_FIXTURE,mode=process.env.FROZEN_MODE;
const get=(...a)=>cp.execFileSync('git',a,{encoding:'utf8'}).trim();
const persisted=fs.existsSync(path.join(dir,'.moe','candidates'))?
 fs.readdirSync(path.join(dir,'.moe','candidates')).map(f=>JSON.parse(fs.readFileSync(path.join(dir,'.moe','candidates',f),'utf8'))):[];
const observation={persisted,pid:process.pid,cwd:process.cwd(),project:process.env.MOE_PROJECT_PATH,tree:get('rev-parse','HEAD^{tree}'),
 helper:fs.existsSync('helper.txt'),peer:fs.existsSync('peer.txt'),denied:fs.existsSync('.codex/dirty.txt'),owned:fs.readFileSync('owned.txt','utf8')};
if(mode.startsWith('interrupt-'))observation.childPid=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}).pid;
observation.recordedAt=new Date().toISOString();
fs.appendFileSync(path.join(dir,'.moe','gate-observations.jsonl'),JSON.stringify(observation)+'\\n');
if(mode==='shared-mutation')fs.writeFileSync(path.join(dir,'owned.txt'),'late shared\\n');
fs.writeFileSync('scratch.txt','generated only\\n');
if(mode==='tracked-mutation')fs.writeFileSync('owned.txt','gate changed tracked\\n');
if(mode==='hidden-mutation'){get('update-index','--skip-worktree','owned.txt');get('update-index','--assume-unchanged','gate.cjs');
 fs.writeFileSync('owned.txt','hidden gate change\\n');fs.appendFileSync('gate.cjs','\\n// hidden gate change\\n');}
// Skip-worktree only, no assume-unchanged: an edit and a deletion hidden behind S bits.
if(mode==='skip-worktree-mutation'){get('update-index','--skip-worktree','owned.txt');fs.writeFileSync('owned.txt','hidden gate change\\n');
 get('update-index','--skip-worktree','../seed.txt');fs.unlinkSync('../seed.txt');}
if(mode==='index-mutation'){fs.writeFileSync('staged.txt','gate staged\\n');get('add','staged.txt');}
if(mode==='head-mutation')get('-c','user.name=t','-c','user.email=t@t.test','commit','--allow-empty','-qm','gate moved HEAD');
if(mode==='cleanup-retry')get('worktree','lock','--reason','moe frozen cleanup retry',get('rev-parse','--show-toplevel'));
if(mode==='dirty-helper'&&!fs.existsSync('helper.txt'))process.exit(19);
if(mode==='race-fail'&&fs.existsSync('../break-gate.txt'))process.exit(23);
if(mode==='strong-recovery-held-gate')process.exit(29);
if(mode.startsWith('interrupt-')){fs.writeFileSync(path.join(dir,'owned.txt'),'late shared\\n');fs.writeFileSync(path.join(dir,'.moe','gate-ready'),'ready');setInterval(()=>{},1000);}
if(mode==='exit-tail'){process.stdout.write('é😀'.repeat(5000)+'TAIL');process.stderr.write('END');process.exit(37);}
`;
  write(path.join(nested,'gate.cjs'),gateSource);write(owned,'base\n');write(path.join(repo,'seed.txt'),'seed\n');
  const settings={qualityGate:'node gate.cjs',qualityGateScope:'everyTask',commitBoardState:false,attribution:{undeclared:'never'}};
  if(mode==='disabled'||mode==='nogate-qa-claimed'||mode==='intent-strong-nocandidate')settings.qualityGate='';
  if(mode==='deferred')settings.qualityGateScope='epicFinal';
  // Padding is not part of the command: '   ' is no gate, and a padded one runs trimmed.
  if(mode==='gate-blank')settings.qualityGate='   ';
  if(mode==='gate-padded')settings.qualityGate='  node gate.cjs  ';
  if(mode==='manual'||mode.startsWith('manual-')||mode==='teardown-manual')settings.autoCommit=false;
  const ownedPaths=mode==='unborn'?['owned.txt','gate.cjs']:['owned.txt'];
  write(path.join(nested,'.moe','project.json'),JSON.stringify({id:'proj-frozen',name:'Frozen',settings}));
  write(path.join(nested,'.moe','tasks','task-postflight.json'),JSON.stringify({id:'task-postflight',title:'Frozen',
    status:'WORKING',filesModified:ownedPaths,implementationPlan:[{stepId:'s1',status:'COMPLETED',modifiedFiles:ownedPaths}]}));
  const noGit=mode==='no-git'||mode==='teardown-no-git',sha256=mode==='sha256-repo'||mode==='teardown-sha256';let seeded='';
  if(!noGit){
    // A sha256 repository: both wrappers refuse it at their git probe, because
    // Moe's delivery records hold SHA-1 ids only. Creating one needs git 2.29+.
    if(!sha256)git(repo,'init','-q');
    else if(cp.spawnSync('git',['-C',repo,'init','-q','--object-format=sha256']).status!==0){
      console.log('[frozen candidate] '+mode+' skipped: this git cannot create a sha256 repository (git init --object-format=sha256 needs git 2.29+)');continue;}
    git(repo,'config','core.autocrlf','false');git(repo,'config','user.name','Moe Test');git(repo,'config','user.email','moe@test.local');
    if(mode==='unborn')git(repo,'symbolic-ref','HEAD','refs/heads/moe/frozen');
    else{git(repo,'add','--','seed.txt','nested project é/owned.txt','nested project é/gate.cjs');
      git(repo,'commit','-qm','seed');git(repo,'checkout','-qb','moe/frozen');}
    if(mode==='workspace-failure'){
      write(path.join(nested,'.gitattributes'),'gate.cjs filter=fail\n');
      git(repo,'add','--','nested project é/.gitattributes');git(repo,'commit','-qm','filter');
      git(repo,'config','filter.fail.clean','cat');git(repo,'config','filter.fail.smudge','exit 41');git(repo,'config','filter.fail.required','true');
    }
    // A push is attempted only where a remote exists: a reachable bare one, or one
    // whose path does not exist. Every other arm has no remote, so no push.
    if(mode==='receipt-push'){git(root,'init','-q','--bare',mode+'-remote.git');git(repo,'remote','add','origin',path.join(root,mode+'-remote.git'));}
    if(mode==='receipt-push-failed')git(repo,'remote','add','origin',path.join(root,mode+'-missing.git'));
    // A peer's commit is already on the remote branch, so the landing's first push
    // is rejected. receipt-rebase-replay opts into the pull --rebase retry
    // (MOE_PUSH_REBASE=1), which rewrites the landed commit before the re-push;
    // receipt-push-rejected keeps the default, which announces the rejection and
    // leaves the checkout exactly as it was.
    if(mode==='receipt-rebase-replay'||mode==='receipt-push-rejected'||mode==='reconcile-strong-no-rebase'){const remote=path.join(root,mode+'-remote.git'),peer=path.join(root,mode+'-peer');
      git(root,'init','-q','--bare',mode+'-remote.git');git(repo,'remote','add','origin',remote);git(repo,'push','-q','origin','moe/frozen');
      git(root,'clone','-q','-b','moe/frozen',remote,peer);
      for(const [key,value] of [['user.name','Moe Peer'],['user.email','peer@test.local'],['core.autocrlf','false']])git(peer,'config',key,value);
      write(path.join(peer,'remote-only.txt'),'remote only\n');git(peer,'add','--','remote-only.txt');git(peer,'commit','-qm','peer-remote');
      git(peer,'push','-q','origin','moe/frozen');}
    // The branch CAS fails ONCE with the tip unchanged (git refuses the first
    // prepared update of the target), so the rebuilt tree and base are identical.
    if(mode==='receipt-cached-check'){const hook=path.join(repo,'.git','hooks','reference-transaction');
      write(hook,'#!/bin/sh\n[ "$1" = prepared ] || exit 0\ngrep -q " refs/heads/moe/frozen$" || exit 0\n'+
        'm="$(git rev-parse --git-dir)/moe-cas-refused"\n[ -e "$m" ] && exit 0\n: > "$m"\nexit 1\n');fs.chmodSync(hook,0o755);}
    // CQ-V08: an earlier strong landing of this task is on the branch, and its
    // receipt journal is still unsettled.
    if(mode==='reconcile-strong-unreconciled'){const base=git(repo,'rev-parse','HEAD');
      git(repo,'commit','--allow-empty','-qm','feat(task-postflight): earlier','-m','Moe-Session: worker-old@seed','-m','Moe-Kind: completion');
      const t=git(repo,'rev-parse','HEAD');
      seeded=JSON.stringify({taskId:'task-postflight',workerId:'worker-old',attemptId:'attempt-old',generation:1,candidateId:'cand-old',
        target:'refs/heads/moe/frozen',targetBefore:base,targetAfter:t,landedRevision:t,pushResult:null,
        treeSha:git(repo,'rev-parse',t+'^{tree}'),baseRevision:base,planRevision:3,profile:'verified-local'});
      write(path.join(repo,'.git','moe','receipt','task-postflight.json'),seeded);}
    // CQ-V07: the claim's attempt is pinned on a strong (verified-local) or a legacy
    // execution policy. The hook logs every prepared ref update -- old is the
    // expected-old git was handed, so the CAS -- with the receipt journal as it
    // stood at that instant. A regular file where the journal dir goes makes the
    // journal unwritable. CQ-V08b: strong-checkpoint-held-journal pins a legacy
    // attempt, and only the task's receipt journal says verified-local -- one the
    // pre-flight replay keeps (it cannot parse it), as it keeps an unsettled one.
    if(/^(intent|reconcile|strong)-/.test(mode)){const stamp=new Date().toISOString(),hook=path.join(repo,'.git','hooks','reference-transaction');
      write(path.join(nested,'.moe','attempts','attempt-postflight.json'),JSON.stringify({id:'attempt-postflight',generation:7,taskId:'task-postflight',
        workerId:'worker-frozen',runnerId:'worker-frozen',phase:'running',workspace:nested,startedAt:stamp,lastPhaseAt:stamp,
        executionPolicySnapshot:{version:2,profile:/^((intent|reconcile)-)?strong/.test(mode)&&mode!=='strong-checkpoint-held-journal'?'verified-local':'legacy',
          planRevision:3,deliveryPolicy:'local-branch'}}));
      if(mode==='strong-checkpoint-held-journal')write(path.join(repo,'.git','moe','receipt','task-postflight.json'),'{"profile":"verified-local"}\n');
      write(hook,['#!/bin/sh','[ "$1" = prepared ] || exit 0','d="$(git rev-parse --git-common-dir)"; j="$d/moe/receipt/task-postflight.json"',
        'while read -r old new ref; do','  if [ -f "$j" ]; then c="$(tr -d \'\\r\\n\' < "$j")"; else c=null; fi',
        '  printf \'{"ref":"%s","old":"%s","new":"%s","journal":%s}\\n\' "$ref" "$old" "$new" "$c" >> "$d/moe-intent-events.jsonl"','done',''].join('\n'));
      fs.chmodSync(hook,0o755);
      if(mode.endsWith('-unwritable')||mode==='strong-recovery-held')write(path.join(repo,'.git','moe','receipt'),'not a directory\n');}
  }
  write(path.join(nested,'helper.txt'),'dirty helper\n');write(path.join(nested,'peer.txt'),'peer bytes\n');
  write(path.join(nested,'.codex','dirty.txt'),'denied bytes\n');
  // A previous session of the task ended without landing: the pre-flight lands
  // this lingering baseline as a recovery checkpoint before the CLI starts.
  const baselineFile=path.join(repo,'.git','moe','baseline','task-postflight.tsv');
  if(mode==='teardown-recovered'){write(owned,'recovered owned\n');
    write(baselineFile,'#moe-baseline v1 task=task-postflight at=2026-01-01T00:00:00Z head='+git(repo,'rev-parse','HEAD')+' landed=0\n');}
  const cliJs=path.join(root,mode+'-cli.cjs');
  write(cliJs,`
const fs=require('fs'),path=require('path'),dir=process.env.MOE_PROJECT_PATH,mode=process.env.FROZEN_MODE;
if(mode==='loop-land-twice'){const n=Number(fs.readFileSync(path.join(dir,'.moe','claim-count'),'utf8'));
 fs.writeFileSync(path.join(dir,'owned.txt'),'frozen owned '+(n===2?1:n)+'\\n');}
else if(mode!=='no-change'&&mode!=='teardown-nothing')fs.writeFileSync(path.join(dir,'owned.txt'),'frozen owned\\n');
const file=path.join(dir,'.moe','attempts','attempt-postflight.json');
const qaClaimed=mode.endsWith('-qa-claimed'),exitOnly=/^(checkpoint|manual|freed|strong-checkpoint)-/.test(mode)||/^teardown-(running|protected)$/.test(mode)||process.env.FROZEN_RUN==='2';
// reattach-sidecar/-refused: a daemon restart parks the attempt while this
// session runs, and the session goes on once the wrapper reattached it (or once
// the wait runs out, as under a restart nobody reattached). reattach-preflight
// records the phase the session started on.
const moeFile=f=>path.join(dir,'.moe',f),count=f=>{try{return Number(fs.readFileSync(moeFile(f),'utf8'));}catch(e){return 0;}};
const phase=()=>{try{return JSON.parse(fs.readFileSync(file,'utf8')).phase;}catch(e){return '';}};
const waitFor=(test,ms)=>{for(const end=Date.now()+ms;!test()&&Date.now()<end;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);};
if(mode==='reattach-preflight')fs.writeFileSync(moeFile('cli-saw-phase'),phase());
if((mode==='reattach-sidecar'||mode==='reattach-refused')&&fs.existsSync(file)){
 const a=JSON.parse(fs.readFileSync(file,'utf8'));a.phase='reconciling';fs.writeFileSync(file,JSON.stringify(a));
 // One more ping after the reattach: the sidecar is sequential, so its line is out.
 if(mode==='reattach-sidecar'){waitFor(()=>phase()==='running',60000);const seen=count('heartbeat-count');waitFor(()=>count('heartbeat-count')>seen,30000);}
 else{waitFor(()=>fs.existsSync(moeFile('evidence-rpcs.jsonl'))&&fs.readFileSync(moeFile('evidence-rpcs.jsonl'),'utf8').includes('reattach_attempt'),60000);
  const pings=count('heartbeat-count');waitFor(()=>count('heartbeat-count')>=pings+3,30000);}}
if(mode==='reattach-none')waitFor(()=>count('heartbeat-count')>=3,30000);
// reattach-session: the restart parks an attempt of this seat that the wrapper
// did not pin -- a row the agent claimed inside its session, which moe-proxy
// stamped with the wrapper's identity. The sidecar reattaches the attempt the
// heartbeat names while the session runs; the CLI records the phase it saw.
if(mode==='reattach-session'&&fs.existsSync(file)){const pinned=JSON.parse(fs.readFileSync(file,'utf8')),session=moeFile('attempts/attempt-session.json');
 const sessionPhase=()=>{try{return JSON.parse(fs.readFileSync(session,'utf8')).phase;}catch(e){return '';}};
 fs.writeFileSync(session,JSON.stringify({id:'attempt-session',generation:3,taskId:'task-session',workerId:pinned.workerId,runnerId:pinned.workerId,
  phase:'reconciling',processStartedAt:pinned.processStartedAt,host:pinned.host,workspace:dir,startedAt:new Date().toISOString(),lastPhaseAt:new Date().toISOString()}));
 waitFor(()=>sessionPhase()==='running',60000);fs.writeFileSync(moeFile('cli-saw-phase'),sessionPhase());
 // One more ping after the reattach: the sidecar is sequential, so its line is out.
 const seen=count('heartbeat-count');waitFor(()=>count('heartbeat-count')>seen,30000);}
// identity-claim: a worker CLI never gets the runner identity, not even one
// inherited from an outer seat (the harness sets one).
if(mode==='identity-claim')fs.writeFileSync(moeFile('cli-runner-env'),JSON.stringify([process.env.MOE_RUNNER_PROCESS_STARTED_AT??null,process.env.MOE_RUNNER_HOST??null]));
if(fs.existsSync(file)){const a=JSON.parse(fs.readFileSync(file,'utf8'));if(!exitOnly)a.phase='finalizing';
if(mode.endsWith('-reconciling')||mode==='reattach-postflight')a.phase='reconciling';
if(mode==='closed-attempt'||mode==='freed-closed'||qaClaimed)a.phase='closed';if(mode==='stale-attempt'||mode==='freed-generation-bump')a.generation++;if(mode==='missing-attempt')fs.unlinkSync(file);else fs.writeFileSync(file,JSON.stringify(a));}
const stamp=new Date().toISOString();
if(qaClaimed)fs.writeFileSync(path.join(dir,'.moe','attempts','attempt-qa.json'),JSON.stringify({id:'attempt-qa',generation:8,taskId:'task-postflight',
 workerId:'qa-frozen',runnerId:'qa-frozen',phase:'running',workspace:dir,startedAt:stamp,lastPhaseAt:stamp}));
// strong-checkpoint-held-forged: the CLI writes a newer, legacy attempt record of
// its task; the profile its wrapper pinned at pre-flight still holds the exit.
if(mode==='strong-checkpoint-held-forged')fs.writeFileSync(path.join(dir,'.moe','attempts','attempt-forged.json'),JSON.stringify({id:'attempt-forged',generation:8,
 taskId:'task-postflight',workerId:'worker-forged',runnerId:'worker-forged',phase:'closed',workspace:dir,startedAt:stamp,lastPhaseAt:stamp,
 executionPolicySnapshot:{version:2,profile:'legacy',planRevision:3,deliveryPolicy:'local-branch'}}));
if(mode.endsWith('-unpinned')||mode==='freed-corrupt-sibling')fs.writeFileSync(path.join(dir,'.moe','attempts','zzz-broken.json'),'{not json');
if(mode==='teardown-no-baseline')fs.rmSync(${JSON.stringify(baselineFile)},{force:true});
if(mode==='teardown-protected'||mode.startsWith('strong-checkpoint-'))fs.copyFileSync(${JSON.stringify(baselineFile)},path.join(dir,'.moe','baseline-at-cli'));
if(/^teardown-(finalizing|manual|no-git|sha256|no-baseline|recovered|running|protected)$/.test(mode)){const ready=path.join(dir,'.moe','gate-ready');fs.writeFileSync(ready,'ready');
 const until=Date.now()+120000,wait=setInterval(()=>{if(fs.existsSync(ready+'.sent')||Date.now()>until)clearInterval(wait);},100);}
`);
  const cli=path.join(root,mode+(win?'.cmd':'.sh'));
  write(cli,win?'@echo off\r\nchcp 65001 >nul\r\nnode "'+cliJs+'"\r\nexit /b %errorlevel%\r\n':
    '#!/usr/bin/env bash\nexec node "'+cliJs.replaceAll('\\','/')+'"\n');fs.chmodSync(cli,0o700);
  const race=path.join(root,mode+'-race.cjs');
  write(race,"const fs=require('fs'),cp=require('child_process');fs.writeFileSync('break-gate.txt','advanced');"+
    "cp.execFileSync('git',['add','--','break-gate.txt']);cp.execFileSync('git',['commit','-qm','peer-race','--','break-gate.txt']);");
  write(path.join(nested,'.moe','daemon.json'),JSON.stringify({port:9876,projectPath:nested}));
  const before=noGit||mode==='unborn'?'':git(repo,'rev-parse','HEAD'),index=path.join(repo,'.git','index');
  const beforeIndex=noGit||!fs.existsSync(index)?null:fs.readFileSync(index);
  const env={...process.env,MOE_PROXY_PATH:proxy,MOE_NODE_COMMAND:process.execPath,MOE_DISABLE_HEARTBEAT:'1',
    FAKE_TASK_STATUS:'REVIEW',FAKE_SCOPE_PEERS_ACTIVE:'1',FAKE_SCOPE_PEER_DECLARED:'peer.txt:task-peer',
    FROZEN_FIXTURE:nested,FROZEN_MODE:mode,HOME:path.join(root,'home'),USERPROFILE:path.join(root,'home'),
    FAKE_EVIDENCE_MODE:mode,FAKE_CTX_IS_EPIC_FINAL:mode==='deferred'?'false':'true'};
  // CQ-V08 arms reuse the fake daemon's receipt knobs: a refused receipt, or a crash at the held ledger row.
  env.FAKE_EVIDENCE_MODE={'reconcile-strong-receipt-lost':'receipt-refused','reconcile-strong-unreconciled':'receipt-refused',
    'reconcile-strong-rewrite':'receipt-ledger-replay','reconcile-strong-rewrite-same-tree':'receipt-ledger-replay',
    'reconcile-strong-finalize-lost':'finalize_attempt-null','reconcile-strong-replay-running':'finalize_attempt-null','reconcile-strong-conflict-finalize-lost':'receipt-conflict-finalize-lost'}[mode]||mode;
  if(mode.startsWith('race-')||mode==='reconcile-strong-target-moved')env.MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF='node "'+race.replaceAll('\\','/')+'"';
  // A peer lands an EMPTY commit before the CAS: new base, identical rebuilt tree.
  if(mode==='receipt-same-tree-race'||mode==='intent-strong-cas'){write(race,"require('child_process').execFileSync('git',['commit','--allow-empty','-qm','peer-empty']);");
    env.MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF='node "'+race.replaceAll('\\','/')+'"';}
  // The pull --rebase retry is opt-in; receipt-rebase-replay exercises it, and
  // reconcile-strong-no-rebase shows a strong landing ignores it.
  if(mode==='receipt-rebase-replay'||mode==='reconcile-strong-no-rebase')env.MOE_PUSH_REBASE='1';
  const args=win?['-NoProfile','-File',wrapper,'-Project',nested,'-WorkerId','worker-frozen','-Role','worker',
    '-Team','Smoke','-NoStartDaemon','-Command',cli,'-NoLoop','-PollInterval','0']:
    [wrapper,'--project',nested,'--worker-id','worker-frozen','--role','worker','--team','Smoke','--no-start-daemon',
    '--command',cli,'--no-loop','--poll-interval','0'];

  if(/^(checkpoint|manual|strong-checkpoint)-/.test(mode)||/^teardown-(running|protected)$/.test(mode))env.FAKE_TASK_STATUS='WORKING';
  // A CLI-visible variable that claims the legacy profile changes nothing: the
  // wrapper reads the profile only from wrapper- and daemon-written records.
  if(mode==='strong-checkpoint-held-env'){env.MOE_EXECUTION_PROFILE='legacy';env.PINNED_ATTEMPT_PROFILE='legacy';}
  if(mode==='teardown-protected')env.FAKE_SCOPE_ASSIGNEE='worker-live';
  if(mode.startsWith('freed-'))env.FAKE_TASK_STATUS='BLOCKED';
  if(mode.endsWith('-unpinned'))env.FAKE_CLAIM_TOKENS='missing';
  // Reattach arms: the sidecar pings every second against the fake heartbeat.
  if(['reattach-sidecar','reattach-refused','reattach-none','reattach-session'].includes(mode)){delete env.MOE_DISABLE_HEARTBEAT;env.MOE_HEARTBEAT_INTERVAL_SEC='1';
    env.FAKE_HEARTBEAT_REATTACH=mode==='reattach-none'?'other':'1';}
  if(mode==='reattach-refused')env.FAKE_REATTACH_REFUSE='1';
  if(mode==='reattach-session')env.FAKE_HEARTBEAT_ATTEMPT='attempt-session';
  if(mode==='identity-claim'){env.MOE_RUNNER_PROCESS_STARTED_AT='1@outer-seat';env.MOE_RUNNER_HOST='outer-host';}
  if(mode==='reattach-preflight')env.FAKE_ATTEMPT_PHASE='reconciling';
  if(mode==='finalize-loss'||mode==='loop-land-twice'||loopModes.includes(mode)){
    args[args.indexOf(win?'-NoLoop':'--no-loop')]=win?'-Loop':'--loop';
    args[args.indexOf(win?'-PollInterval':'--poll-interval')+1]='1';
  }
  let runEngine=engine,runArgs=args;
  const secondClaim=path.join(nested,'.moe','second-claim');
  if(loopModes.includes(mode)||mode==='loop-land-twice'){
    if(mode==='loop-land-twice')env.FAKE_CLAIM_LIMIT='3';else env.FAKE_CLAIM_ONCE='1';
    env.TMPDIR=env.TMP=env.TEMP=wrapperTmp;
    const supervisor=path.join(root,'loop-supervisor.cjs');
    write(supervisor,KILL_ON_MARKER);
    runEngine=process.execPath;
    runArgs=[supervisor,secondClaim,String((Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)-15)*1000),engine,...args];
  }
  const receiptHeld=path.join(nested,'.moe','receipt-held');
  if(mode==='receipt-replay'){
    env.TMPDIR=env.TMP=env.TEMP=wrapperTmp;
    const supervisor=path.join(root,'receipt-supervisor.cjs');
    write(supervisor,KILL_ON_MARKER);
    runEngine=process.execPath;
    runArgs=[supervisor,receiptHeld,String((Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)-15)*1000),engine,...args];
  }
  // The crash-window arms die the same way: at the held ledger row (window 1) or
  // at the held receipt (windows 2 and 3).
  const ledgerHeld=path.join(nested,'.moe','ledger-held');
  if(['receipt-ledger-replay','receipt-rebase-replay','receipt-foreign-replay'].includes(env.FAKE_EVIDENCE_MODE)){
    env.TMPDIR=env.TMP=env.TEMP=wrapperTmp;
    const supervisor=path.join(root,'receipt-supervisor.cjs');
    write(supervisor,KILL_ON_MARKER);
    runEngine=process.execPath;
    runArgs=[supervisor,env.FAKE_EVIDENCE_MODE==='receipt-ledger-replay'?ledgerHeld:receiptHeld,String((Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)-15)*1000),engine,...args];
  }
  if(/^(interrupt|teardown)-/.test(mode)){
    const supervisor=path.join(root,mode+(win?'-supervisor.ps1':'-supervisor.sh'));
    if(win){
      write(path.join(root,'interrupt-args.json'),JSON.stringify(args));
      write(supervisor,`
param([string]$Engine,[string]$ArgsFile,[string]$Ready,[string]$Log,[int]$LimitMs)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$global:OutputEncoding=[Console]::OutputEncoding
$arguments=([IO.File]::ReadAllText($ArgsFile)|ConvertFrom-Json)|ForEach-Object {'"'+$_+'"'}
$p=Start-Process -FilePath $Engine -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput $Log -RedirectStandardError "$Log.err"
$null=$p.Handle
try {
  $until=[DateTime]::UtcNow.AddSeconds(120)
  while(-not (Test-Path -LiteralPath $Ready)){if($p.HasExited -or [DateTime]::UtcNow -gt $until){throw 'gate readiness failed'};Start-Sleep -Milliseconds 100}
  Add-Type 'using System; using System.Runtime.InteropServices; public static class GateSignal {
    [DllImport("kernel32.dll")] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h,bool add);
    [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint code,uint group);
  }'
  [GateSignal]::FreeConsole()|Out-Null
  if(-not [GateSignal]::AttachConsole($p.Id)){throw 'AttachConsole to OWNED wrapper failed'}
  [GateSignal]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)|Out-Null
  if(-not [GateSignal]::GenerateConsoleCtrlEvent(0,0)){throw 'owned Ctrl+C failed'}
  [IO.File]::WriteAllText("$Ready.sent",'sent')
  if(-not $p.WaitForExit($LimitMs)){throw 'gate cancellation failed to finish'}
  Get-Content -LiteralPath $Log
  Get-Content -LiteralPath "$Log.err"
  exit $p.ExitCode
} finally {
  if(Test-Path -LiteralPath $Log){Get-Content -LiteralPath $Log}
  if(Test-Path -LiteralPath "$Log.err"){Get-Content -LiteralPath "$Log.err"}
  if(-not $p.HasExited){& taskkill /T /F /PID $p.Id|Out-Null;$p.WaitForExit(5000)|Out-Null}
}
`);
      runArgs=['-NoProfile','-File',supervisor,engine,path.join(root,'interrupt-args.json'),
        path.join(nested,'.moe','gate-ready'),path.join(root,'interrupt-child.log'),String(CANCEL_MS)];
    }else{
      write(supervisor,`
#!/usr/bin/env bash
set -m
ready="$1"; signal="$2"; shift 2
"$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null || true' EXIT
for ((i=0;i<1200;i++)); do [ ! -f "$ready" ] || break; sleep 0.1; done
[ -f "$ready" ] || exit 98
kill "-$signal" "$child" || exit 97
: > "$ready.sent"
wait "$child"
rc=$?
trap - EXIT
exit "$rc"
`);
      runArgs=[supervisor,path.join(nested,'.moe','gate-ready'),mode==='interrupt-term'?'TERM':'INT',engine,...args];
    }
  }
  const run=cp.spawnSync(runEngine,runArgs,{env,encoding:'utf8',timeout:Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)*1000,maxBuffer:4*1024*1024});
  const log=(run.stdout||'')+(run.stderr||'');write(path.join(root,mode+'.log'),log);
  assert.equal(run.signal,null,log);assert.ok(run.status!==null,log);
  const rpc=rows(path.join(nested,'.moe','evidence-rpcs.jsonl')),candidates=rpc.filter(r=>r.tool==='record_candidate'),
    checks=rpc.filter(r=>r.tool==='record_check_run'),finals=rpc.filter(r=>r.tool==='finalize_attempt'),
    seen=rows(path.join(nested,'.moe','gate-observations.jsonl'));
  const failed=['dirty-helper','race-fail','tracked-mutation','exit-tail','missing-attempt','stale-attempt','claim-missing','claim-malformed','closed-attempt','workspace-failure','interrupt-int','interrupt-term',
    'gate-qa-claimed','hidden-mutation','skip-worktree-mutation','index-mutation','head-mutation'].includes(mode)||mode.startsWith('record_');
  const after=noGit?'':git(repo,'rev-parse','HEAD');
  const lastCommit=rpc.filter(r=>r.tool==='record_commit').at(-1);
  const pushBlocked=rows(path.join(nested,'.moe','messages','chan-general.jsonl')).some(m=>String(m.content).includes('PUSH-BLOCKED'))||
    rpc.some(r=>r.tool==='add_comment'&&String(r.args.content).includes('PUSH-BLOCKED'));
  if(loopModes.includes(mode))assert.equal(fs.existsSync(secondClaim),true,'the worker loop must go on claiming after this exit\n'+log);
  // Runner identity: every claim carries this wrapper's one pair (two claims in
  // one --loop wrapper carry the same one), and the attempt a claim opened
  // records it. A reattach goes out only for a parked attempt of this seat, with
  // that attempt's id and generation and the pair its claim recorded.
  const claims=rpc.filter(r=>r.tool==='claim_next_task').map(r=>r.args),pair=a=>[a.processStartedAt,a.host];
  assert.ok(claims.length>0,log);
  for(const c of claims){assert.ok(pair(c).every(v=>typeof v==='string'&&v.trim()),'every claim carries the runner identity\n'+log);
    assert.deepEqual(pair(c),pair(claims[0]),'one identity per wrapper process\n'+log);}
  if(mode==='identity-claim'){assert.ok(claims.length>=2,log);
    assert.deepEqual(pair(JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json')))),pair(claims[0]),
      'the claim recorded the pair on the attempt it opened\n'+log);
    assert.deepEqual(JSON.parse(read(path.join(nested,'.moe','cli-runner-env'))),[null,null],'a worker CLI gets no runner identity\n'+log);}
  const reattaches=rpc.filter(r=>r.tool==='reattach_attempt').map(r=>r.args),said=s=>log.split(s).length-1;
  if(mode==='reattach-session'){const r=reattaches[0]||{};
    assert.equal(reattaches.length,1,'exactly one reattach, for the attempt the heartbeat named\n'+log);
    assert.deepEqual([r.taskId,r.workerId,r.attemptId,r.generation,...pair(r)],['task-session','worker-frozen','attempt-session',3,...pair(claims[0])],log);
    assert.equal(read(path.join(nested,'.moe','cli-saw-phase')),'running','the sidecar reattached it while the session ran\n'+log);
    assert.equal(said('attempt attempt-session (generation 3) on task task-session is running again after a daemon restart.'),1,log);
  }else if(['reattach-sidecar','reattach-refused','reattach-postflight','reattach-preflight','checkpoint-reconciling','manual-reconciling'].includes(mode)){
    const r=reattaches[0]||{};
    assert.equal(reattaches.length,1,'exactly one reattach for the one parked attempt\n'+log);
    assert.deepEqual([r.taskId,r.workerId,r.attemptId,r.generation,...pair(r)],['task-postflight','worker-frozen','attempt-postflight',7,...pair(claims[0])],log);
    assert.ok(typeof r.runnerId==='string'&&r.runnerId.trim(),log);
    if(mode==='reattach-refused')assert.equal(said('moe.reattach_attempt refused for attempt attempt-postflight (ATTEMPT_IDENTITY_MISMATCH); not retrying it.'),1,
      'a refusal is logged once and not asked again\n'+log);
    else assert.equal(said('attempt attempt-postflight (generation 7) on task task-postflight is running again after a daemon restart.'),1,log);
    if(mode==='reattach-postflight')assert.ok(rpc.findIndex(x=>x.tool==='reattach_attempt')<rpc.findIndex(x=>x.tool==='record_candidate'),
      'the reattach precedes the candidate\n'+log);
    if(mode==='reattach-preflight'){assert.equal(read(path.join(nested,'.moe','cli-saw-phase')),'running','reattached before the CLI launched\n'+log);
      assert.equal(log.includes('Missing/stale attempt identity'),false,log);}
  }else assert.equal(reattaches.length,0,'nothing parked, so nothing to reattach\n'+log);
  if(mode==='reattach-none')for(const reason of ['no-worker-record','no-open-attempt'])
    assert.equal(said('heartbeat asks for reattachment ('+reason+')'),1,'each other reason is logged once\n'+log);
  const journal=path.join(repo,'.git','moe','receipt','task-postflight.json');
  if(mode==='receipt-replay'){
    // Run 1 landed and was hard-killed while its first receipt was held. Run 2 is
    // the same seat, whose claim is refused while that attempt is finalizing: it
    // replays the journaled report and closes the attempt, and never lands again.
    assert.ok(fs.existsSync(receiptHeld),'run 1 must reach its delivery receipt\n'+log);
    assert.notEqual(after,before,log);assert.ok(fs.existsSync(journal),'the crash leaves the receipt journal\n'+log);
    const reflog=git(repo,'reflog','show','--format=%H','refs/heads/moe/frozen');
    const second=cp.spawnSync(engine,args,{env:{...env,FAKE_CLAIM_MODE:'finalizing',MOE_TASKLESS_WAIT_SEC:'5'},encoding:'utf8',
      timeout:Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)*1000,maxBuffer:4*1024*1024});
    const log2=log+(second.stdout||'')+(second.stderr||'');write(path.join(root,mode+'.log'),log2);
    assert.equal(second.signal,null,log2);assert.ok(second.status!==null,log2);
    const rpc2=rows(path.join(nested,'.moe','evidence-rpcs.jsonl')),receipts=rpc2.filter(r=>r.tool==='record_delivery_receipt'),
      finals2=rpc2.filter(r=>r.tool==='finalize_attempt'),c=candidates.at(-1).args;
    assert.equal(git(repo,'rev-parse','HEAD'),after,'the replay moves no ref\n'+log2);
    assert.equal(git(repo,'reflog','show','--format=%H','refs/heads/moe/frozen'),reflog,'the replay moves no ref\n'+log2);
    assert.equal(receipts.length,2,log2);assert.deepEqual(receipts[1].args,receipts[0].args,'the replay re-sends the journaled report\n'+log2);
    assert.deepEqual([receipts[0].args.candidateId,receipts[0].args.target,receipts[0].args.targetBefore,receipts[0].args.targetAfter,
      receipts[0].args.landedRevision,receipts[0].args.pushResult],[c.id,c.deliveryTarget,c.baseRevision,after,after,undefined],log2);
    assert.equal(fs.readdirSync(path.join(nested,'.moe','receipts')).length,1,log2);
    assert.equal(finals2.length,1,'only the replay acknowledges the attempt\n'+log2);
    assert.deepEqual([finals2[0].args.attemptId,finals2[0].args.generation,finals2[0].args.outcome,finals2[0].args.landedRevision],
      ['attempt-postflight',7,'landed',after],log2);
    assert.ok(rpc2.indexOf(receipts[1])<rpc2.indexOf(finals2[0]),'the receipt precedes the finalize\n'+log2);
    assert.equal(JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json'))).phase,'closed',log2);
    assert.deepEqual(fs.readdirSync(path.join(nested,'.moe','attempts')),['attempt-postflight.json'],'the replay opens no attempt\n'+log2);
    assert.equal(rpc2.filter(r=>r.tool==='record_candidate'||r.tool==='record_check_run').length,candidates.length+checks.length,
      'the replay freezes and gates nothing\n'+log2);
    assert.equal(rpc2.filter(r=>r.tool==='record_commit'&&r.args.outcome==='committed').length,1,log2);
    assert.equal(fs.existsSync(journal),false,'a recorded replay deletes its journal\n'+log2);
    count++;continue;
  }
  // The three crash windows receipt-replay does not reach. Run 2 is its
  // claim-refused pre-flight; sid() is a commit's Moe-Session trailer.
  const sid=sha=>(git(repo,'log','-1','--format=%B',sha).split('\n').find(l=>l.startsWith('Moe-Session: '))||'').slice(13).trim();
  const ledgerRows=()=>rows(path.join(nested,'.moe','record_commit.jsonl')).filter(r=>r.outcome==='committed'&&r.kind==='completion');
  const reflogOf=()=>git(repo,'reflog','show','--format=%H','refs/heads/moe/frozen');
  const replay=argv=>{const r=cp.spawnSync(engine,argv,{env:{...env,FAKE_CLAIM_MODE:'finalizing',MOE_TASKLESS_WAIT_SEC:'5'},encoding:'utf8',
      timeout:Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)*1000,maxBuffer:4*1024*1024});
    const log2=log+(r.stdout||'')+(r.stderr||'');write(path.join(root,mode+'.log'),log2);
    assert.equal(r.signal,null,log2);assert.ok(r.status!==null,log2);
    return {log2,rpc2:rows(path.join(nested,'.moe','evidence-rpcs.jsonl'))};};
  // What every replay leaves: no ref moved, nothing frozen or gated again, one
  // committed completion row, one landed finalize of the journal owner's attempt
  // after the last receipt, that attempt closed and the journal gone.
  const replayed=(rpc2,log2,reflog)=>{
    const receipts=rpc2.filter(r=>r.tool==='record_delivery_receipt'),finals2=rpc2.filter(r=>r.tool==='finalize_attempt');
    assert.equal(git(repo,'rev-parse','HEAD'),after,'the replay moves no ref\n'+log2);
    assert.equal(reflogOf(),reflog,'the replay moves no ref\n'+log2);
    assert.equal(rpc2.filter(r=>r.tool==='record_candidate'||r.tool==='record_check_run').length,candidates.length+checks.length,
      'the replay freezes and gates nothing\n'+log2);
    assert.equal(ledgerRows().length,1,'exactly one committed completion row\n'+log2);
    assert.equal(finals2.length,1,'the replay closes the attempt once\n'+log2);
    const f=finals2[0].args;
    assert.deepEqual([f.attemptId,f.generation,f.outcome,f.landedRevision,f.workerId],['attempt-postflight',7,'landed',after,'worker-frozen'],log2);
    assert.ok(rpc2.indexOf(receipts.at(-1))<rpc2.indexOf(finals2[0]),'the receipt precedes the finalize\n'+log2);
    assert.equal(JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json'))).phase,'closed',log2);
    assert.deepEqual(fs.readdirSync(path.join(nested,'.moe','attempts')),['attempt-postflight.json'],'the replay opens no attempt\n'+log2);
    assert.equal(fs.existsSync(journal),false,'a recorded replay deletes its journal\n'+log2);
    return receipts;
  };
  if(mode==='receipt-ledger-replay'){
    // Window 1: run 1 moved the ref and was hard-killed inside its committed ledger
    // call, so only the journal knows that row is owed. Run 2 (same seat) records
    // it, then the receipt, then closes the attempt.
    assert.ok(fs.existsSync(ledgerHeld),'run 1 must reach its ledger row\n'+log);
    assert.notEqual(after,before,log);assert.ok(fs.existsSync(journal),'the crash leaves the receipt journal\n'+log);
    const j1=JSON.parse(read(journal)),reflog=reflogOf();
    assert.equal(ledgerRows().length,0,'the killed ledger call recorded nothing\n'+log);
    const {log2,rpc2}=replay(args),owed=ledgerRows();
    assert.equal(owed.length,1,'the replay records the owed ledger row once\n'+log2);
    assert.deepEqual([owed[0].taskId,owed[0].sha,owed[0].ref,owed[0].role,owed[0].sessionId,owed[0].status,owed[0].pushed],
      ['task-postflight',after,'moe/frozen','worker',sid(after),'REVIEW',false],log2);
    const receipts=replayed(rpc2,log2,reflog),c=candidates.at(-1).args,
      row=rpc2.find(r=>r.tool==='record_commit'&&r.args.outcome==='committed'&&r.args.kind==='completion');
    assert.equal(receipts.length,1,log2);
    assert.ok(rpc2.indexOf(row)<rpc2.indexOf(receipts[0]),'the owed row precedes the receipt\n'+log2);
    assert.deepEqual([receipts[0].args.candidateId,receipts[0].args.target,receipts[0].args.targetBefore,receipts[0].args.targetAfter,
      receipts[0].args.landedRevision,receipts[0].args.pushResult],[c.id,c.deliveryTarget,c.baseRevision,after,after,undefined],log2);
    assert.deepEqual(j1.ledger,{sessionId:sid(after),role:'worker',status:'REVIEW'},'the journal carries the owed row\n'+log2);
    count++;continue;
  }
  if(mode==='receipt-rebase-replay'){
    // Window 2: the push's pull --rebase rewrote the landed commit, then the crash
    // lost its receipt. The journal names the CAS commit; the branch carries its copy.
    assert.ok(fs.existsSync(receiptHeld),'run 1 must reach its delivery receipt\n'+log);
    const j1=JSON.parse(read(journal)),C=j1.targetAfter,remote=path.join(root,mode+'-remote.git');
    assert.notEqual(C,after,'the pull --rebase rewrote the landed commit\n'+log);
    assert.equal(cp.spawnSync('git',['-C',repo,'merge-base','--is-ancestor',C,after]).status,1,log);
    assert.equal(git(remote,'rev-parse','refs/heads/moe/frozen'),after,log);assert.equal(sid(C),sid(after),log);
    assert.deepEqual([j1.ledger,j1.pushResult],[undefined,'pushed moe/frozen'],'an acknowledged ledger row leaves the journal\n'+log);
    assert.deepEqual(ledgerRows().map(r=>r.sha),[after],'run 1 recorded the rewritten copy\n'+log);
    const reflog=reflogOf(),{log2,rpc2}=replay(args),receipts=rpc2.filter(r=>r.tool==='record_delivery_receipt');
    assert.equal(git(remote,'rev-parse','refs/heads/moe/frozen'),after,'the replay pushes nothing\n'+log2);
    assert.equal(receipts.length,2,'the rewritten copy counts as landed\n'+log2);
    assert.deepEqual(receipts[1].args,receipts[0].args,'the replay re-sends the journaled report\n'+log2);
    assert.deepEqual([receipts[0].args.targetAfter,receipts[0].args.landedRevision,receipts[0].args.pushResult],[C,C,'pushed moe/frozen'],log2);
    replayed(rpc2,log2,reflog);
    assert.equal(log2.includes('that landing never moved the ref'),false,log2);
    count++;continue;
  }
  if(mode==='receipt-foreign-replay'){
    // Window 3: the owner never comes back. Another seat's pre-flight replays the
    // journal and, git showing the landing, closes the owner's attempt.
    assert.ok(fs.existsSync(receiptHeld),'run 1 must reach its delivery receipt\n'+log);
    assert.notEqual(after,before,log);assert.ok(fs.existsSync(journal),'the crash leaves the receipt journal\n'+log);
    const reflog=reflogOf(),{log2,rpc2}=replay(args.map(a=>a==='worker-frozen'?'worker-other':a));
    const receipts=rpc2.filter(r=>r.tool==='record_delivery_receipt');
    assert.equal(rpc2.filter(r=>r.tool==='claim_next_task').at(-1).args.workerId,'worker-other',log2);
    assert.equal(receipts.length,2,log2);
    const {workerId:w0,...r0}=receipts[0].args,{workerId:w1,...r1}=receipts[1].args;
    assert.deepEqual([w0,w1,r1],['worker-frozen','worker-other',r0],'the other seat re-sends the journaled report\n'+log2);
    replayed(rpc2,log2,reflog);
    count++;continue;
  }
  if(mode.startsWith('reconcile-strong-')){
    // CQ-V08, strong profile only: no double land, no early finalize, and a proof
    // never moves to a tree other than the verified candidate's.
    const moved=rows(path.join(repo,'.git','moe-intent-events.jsonl')).filter(e=>e.ref==='refs/heads/moe/frozen'),
      receipts=rpc.filter(r=>r.tool==='record_delivery_receipt'),[c1={},c2={}]=candidates.map(r=>r.args),
      completions=()=>git(repo,'log','--format=%H','--fixed-strings','--grep=Moe-Kind: completion',before+'..moe/frozen').split('\n').filter(Boolean);
    if(mode==='reconcile-strong-receipt-lost'){
      // DoD1: a lost receipt holds the finalize; the replay records it, THEN finalizes, and never lands again.
      assert.deepEqual({deferred:said('MOE_FINALIZE_DEFERRED_RECEIPT: task task-postflight --'),finals:finals.length,journal:fs.existsSync(journal),landed:after!==before},
        {deferred:1,finals:0,journal:true,landed:true},log);
      const reflog=reflogOf();env.FAKE_EVIDENCE_MODE=mode;
      const {log2,rpc2}=replay(args),r2=replayed(rpc2,log2,reflog);
      assert.equal(r2.length,2,log2);assert.deepEqual(r2[1].args,r2[0].args,'the replay re-sends the journaled report\n'+log2);
      assert.deepEqual(completions(),[after],'no double land\n'+log2);
    }else if(mode==='reconcile-strong-unreconciled'){
      // DoD1: a journal the replay could not settle refuses the next landing before any effect.
      assert.deepEqual({warned:said('MOE_COMMIT_REFUSED_UNRECONCILED_INTENT: task task-postflight --'),moved,head:after,journal:read(journal),
        commits:rpc.filter(r=>r.tool==='record_commit').map(r=>[r.args.outcome,r.args.kind,r.args.code]),receipts:receipts.map(r=>r.args.targetAfter),
        rescue:git(repo,'for-each-ref','--format=%(refname)','refs/moe/rescue/'),owned:read(owned),baseline:fs.existsSync(baselineFile),
        evidence:candidates.length+checks.length,finals:finals.map(f=>f.args.outcome)},
        {warned:1,moved:[],head:before,journal:seeded,commits:[['refused','completion','MOE_COMMIT_REFUSED_UNRECONCILED_INTENT']],receipts:[before],
        rescue:'',owned:'frozen owned\n',baseline:true,evidence:0,finals:['failed']},log);
    }else if(mode==='reconcile-strong-target-moved'){
      // DoD2: a moved target re-freezes and rechecks; only the second candidate is journaled, received and landed, on the peer's commit.
      assert.deepEqual({ids:c1.id!==c2.id,trees:c1.treeSha!==c2.treeSha,checks:checks.map(r=>[r.args.candidateId,r.args.exitCode]),
        intent:moved.at(-1)?.journal?.candidateId,receipts:receipts.map(r=>r.args.candidateId),journal:fs.existsSync(journal),completions:completions(),
        parent:[git(repo,'rev-parse',after+'~1'),git(repo,'log','-1','--format=%s',after+'~1')],finals:finals.map(f=>[f.args.outcome,f.args.landedRevision])},
        {ids:true,trees:true,checks:[[c1.id,0],[c2.id,0]],intent:c2.id,receipts:[c2.id],journal:false,completions:[after],
        parent:[c2.baseRevision,'peer-race'],finals:[['landed',after]]},log);
    }else if(mode==='reconcile-strong-no-rebase'){
      // DoD3: a rejected strong push is never rebased; the branch keeps the verified commit.
      const r=receipts[0]?.args||{};
      assert.deepEqual({rebased:log.includes('trying git pull --rebase'),exact:said('strong delivery is exact'),tree:git(repo,'rev-parse',after+'^{tree}'),
        state:['rebase-merge','rebase-apply'].some(d=>fs.existsSync(path.join(repo,'.git',d))),receipt:[r.targetAfter,/^push failed: /.test(String(r.pushResult))],
        finals:finals.map(f=>[f.args.outcome,f.args.landedRevision])},
        {rebased:false,exact:1,tree:c1.treeSha,state:false,receipt:[after,true],finals:[['landed',after]]},log);
    }else if(mode==='reconcile-strong-finalize-lost'){
      // CQ-V08b: the receipt is accepted, then every finalize is lost. The strong journal
      // stays; the replay re-sends that receipt, THEN finalizes that landing once, and never lands again.
      const phase=()=>JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json'))).phase;
      assert.deepEqual({finals:finals.map(f=>[f.args.outcome,f.args.landedRevision]),receipts:receipts.map(r=>r.args.targetAfter),
        journal:fs.existsSync(journal)&&JSON.parse(read(journal)).targetAfter,phase:phase(),exhausted:said('finalize_attempt acknowledgement exhausted'),
        deferred:said('MOE_FINALIZE_DEFERRED_RECEIPT'),completions:completions(),rows:ledgerRows().length},
        {finals:Array(3).fill(['landed',after]),receipts:[after],journal:after,phase:'finalizing',exhausted:1,deferred:0,completions:[after],rows:1},log);
      const n=rpc.length,reflog=reflogOf();env.FAKE_EVIDENCE_MODE=mode;
      const {log2,rpc2}=replay(args),tail=rpc2.slice(n).filter(r=>['record_commit','record_delivery_receipt','finalize_attempt'].includes(r.tool)),f=tail[1]?.args||{};
      assert.deepEqual({tail:tail.map(r=>r.tool),resent:tail[0]?.args,final:[f.attemptId,f.generation,f.workerId,f.outcome,f.landedRevision],
        head:git(repo,'rev-parse','moe/frozen'),reflog:reflogOf(),journal:fs.existsSync(journal),phase:phase(),completions:completions(),rows:ledgerRows().length,
        evidence:rpc2.filter(r=>r.tool==='record_candidate'||r.tool==='record_check_run').length},
        {tail:['record_delivery_receipt','finalize_attempt'],resent:receipts[0].args,final:['attempt-postflight',7,'worker-frozen','landed',after],
        head:after,reflog,journal:false,phase:'closed',completions:[after],rows:1,evidence:candidates.length+checks.length},log2);
    }else if(mode==='reconcile-strong-conflict-finalize-lost'){
      // task-a1f3723f: a receipt conflict, then every finalize lost. The strong journal stays
      // (CQ-V08b); a replay whose finalize is lost again keeps it, one whose finalize is answered closes the attempt and drops it.
      const phase=()=>JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json'))).phase,
        conflict='already has a delivery receipt that differs from this report',kept=()=>fs.existsSync(journal)&&JSON.parse(read(journal)).targetAfter,
        tailOf=(rpc2,n)=>rpc2.slice(n).filter(r=>['record_commit','record_delivery_receipt','finalize_attempt'].includes(r.tool)),
        evidence=rpc2=>rpc2.filter(r=>r.tool==='record_candidate'||r.tool==='record_check_run').length;
      assert.deepEqual({finals:finals.map(f=>[f.args.outcome,f.args.landedRevision]),receipts:receipts.map(r=>r.args.targetAfter),
        journal:kept(),phase:phase(),exhausted:said('finalize_attempt acknowledgement exhausted'),deferred:said('MOE_FINALIZE_DEFERRED_RECEIPT'),
        conflict:said(conflict),completions:completions(),rows:ledgerRows().length},
        {finals:Array(3).fill(['landed',after]),receipts:[after],journal:after,phase:'finalizing',exhausted:1,deferred:0,
        conflict:1,completions:[after],rows:1},log);
      const reflog=reflogOf(),n1=rpc.length,r1=replay(args),tail1=tailOf(r1.rpc2,n1),own1=s=>r1.log2.slice(log.length).split(s).length-1;
      assert.deepEqual({tail:tail1.map(r=>r.tool),resent:tail1[0]?.args,journal:kept(),phase:phase(),conflict:own1(conflict),
        open:own1('is still finalizing after its replayed receipt'),head:git(repo,'rev-parse','moe/frozen'),reflog:reflogOf(),evidence:evidence(r1.rpc2)},
        {tail:['record_delivery_receipt','finalize_attempt','finalize_attempt','finalize_attempt'],resent:receipts[0].args,journal:after,phase:'finalizing',
        conflict:1,open:1,head:after,reflog,evidence:candidates.length+checks.length},r1.log2);
      env.FAKE_EVIDENCE_MODE='receipt-conflict';
      const n2=r1.rpc2.length,{log2,rpc2}=replay(args),tail2=tailOf(rpc2,n2),f=tail2[1]?.args||{};
      assert.deepEqual({tail:tail2.map(r=>r.tool),resent:tail2[0]?.args,final:[f.attemptId,f.generation,f.workerId,f.outcome,f.landedRevision],
        head:git(repo,'rev-parse','moe/frozen'),reflog:reflogOf(),journal:fs.existsSync(journal),phase:phase(),completions:completions(),
        rows:ledgerRows().length,evidence:evidence(rpc2)},
        {tail:['record_delivery_receipt','finalize_attempt'],resent:receipts[0].args,final:['attempt-postflight',7,'worker-frozen','landed',after],
        head:after,reflog,journal:false,phase:'closed',completions:[after],rows:1,evidence:candidates.length+checks.length},log2);
    }else if(mode==='reconcile-strong-replay-running'){
      // CQ-V08b, a shared strong journal (task-9194f182): run 1 is finalize-lost's. The replay then reads the
      // attempt as running, neither finalizing nor closed: it re-sends the receipt, sends no finalize and keeps
      // the journal byte for byte, with one 'not closed; nothing finalized.' line.
      const att=path.join(nested,'.moe','attempts','attempt-postflight.json'),at0=JSON.parse(read(att));
      assert.deepEqual({phase:at0.phase,journal:fs.existsSync(journal),receipts:receipts.length,rows:ledgerRows().length},
        {phase:'finalizing',journal:true,receipts:1,rows:1},log);
      write(att,JSON.stringify({...at0,phase:'running'}));
      const j1=read(journal),n=rpc.length,reflog=reflogOf();env.FAKE_EVIDENCE_MODE=mode;
      const {log2,rpc2}=replay(args),run2=log2.slice(log.length),n2=s=>run2.split(s).length-1,
        tail=rpc2.slice(n).filter(r=>['record_commit','record_delivery_receipt','finalize_attempt'].includes(r.tool));
      assert.deepEqual({tail:tail.map(r=>r.tool),resent:tail[0]?.args,
        kept:n2(' kept: attempt attempt-postflight of task task-postflight is running, not closed; nothing finalized.'),
        closed:n2(' not closed; nothing finalized.'),lost:n2('still finalizing after its replayed receipt'),
        journal:fs.existsSync(journal)&&read(journal),phase:JSON.parse(read(att)).phase,head:git(repo,'rev-parse','moe/frozen'),
        reflog:reflogOf(),completions:completions(),rows:ledgerRows().length,
        evidence:rpc2.filter(r=>r.tool==='record_candidate'||r.tool==='record_check_run').length},
        {tail:['record_delivery_receipt'],resent:receipts[0].args,kept:1,closed:1,lost:0,journal:j1,phase:'running',head:after,
        reflog,completions:[after],rows:1,evidence:candidates.length+checks.length},log2);
    }else{
      // DoD3: run 1 died at its ledger row; the branch then carries the landing's
      // trailers on a copy. A copy of another tree gets nothing; the same tree is that landing.
      assert.ok(fs.existsSync(ledgerHeld),'run 1 must reach its ledger row\n'+log);
      const j1=read(journal),same=mode.endsWith('-same-tree'),msg=path.join(root,mode+'-msg.txt');
      write(msg,git(repo,'log','-1','--format=%B',after)+'\n');
      const parent=same?git(repo,'commit-tree',before+'^{tree}','-p',before,'-m','peer-empty'):before;
      const copy=git(repo,'commit-tree',(same?after:before)+'^{tree}','-p',parent,'-F',msg);
      git(repo,'update-ref','refs/heads/moe/frozen',copy,after);
      const n=rpc.length,{log2,rpc2}=replay(args),run2=log2.slice(log.length).split('MOE_DELIVERY_PROOF_NOT_TRANSFERRED: task task-postflight --').length-1;
      const tail=rpc2.slice(n).filter(r=>['record_commit','record_delivery_receipt','finalize_attempt'].includes(r.tool))
        .map(r=>[r.tool,r.tool==='record_commit'?r.args.sha:r.tool==='finalize_attempt'?r.args.outcome+' '+r.args.landedRevision:r.args.targetAfter]);
      assert.deepEqual({warned:run2,tail,head:git(repo,'rev-parse','moe/frozen'),journal:fs.existsSync(journal)?read(journal):null},
        same?{warned:0,tail:[['record_commit',copy],['record_delivery_receipt',after],['finalize_attempt','landed '+copy]],head:copy,journal:null}
          :{warned:1,tail:[],head:copy,journal:j1},log2);
    }
    count++;continue;
  }
  if(mode.startsWith('strong-')){
    // CQ-V08b: under the strong profile only a verified completion moves the target.
    // A checkpoint -- this session's exit, or a later pre-flight's recovery -- is
    // refused before any effect: no ref, rescue ref, index or baseline write.
    const code='MOE_COMMIT_REFUSED_STRONG_CHECKPOINT',warned=s=>s.split(code+': task task-postflight --').length-1,
      moved=()=>rows(path.join(repo,'.git','moe-intent-events.jsonl')).filter(e=>e.ref==='refs/heads/moe/frozen'||e.ref.startsWith('refs/moe/rescue/')),
      rescues=()=>git(repo,'for-each-ref','--format=%(refname) %(objectname)','refs/moe/rescue/'),
      commits=r=>r.filter(x=>x.tool==='record_commit').map(x=>[x.args.outcome,x.args.kind,x.args.code]);
    // The exit is held by: -held the pin and the record; -env the same, its
    // environment forged; -forged the pin alone, against a newer forged legacy
    // record; -journal the receipt journal alone, under a legacy pin and record.
    if(mode.startsWith('strong-checkpoint-')){
      const line=rows(path.join(nested,'.moe','messages','chan-general.jsonl')).map(m=>String(m.content))
        .filter(s=>s.includes('worker session ended: task=task-postflight')).pop()||'';
      assert.deepEqual({warned:warned(log),commits:commits(rpc),line:line.includes(' outcome=refused code='+code),head:after,reflog:reflogOf(),moved:moved(),
        rescue:rescues(),owned:read(owned),index:fs.readFileSync(index).equals(beforeIndex),
        baseline:fs.readFileSync(baselineFile).equals(fs.readFileSync(path.join(nested,'.moe','baseline-at-cli'))),
        evidence:candidates.length+checks.length+seen.length+finals.length},
        {warned:1,commits:[['refused','checkpoint',code]],line:true,head:before,reflog:before,moved:[],
        rescue:'',owned:'frozen owned\n',index:true,baseline:true,evidence:0},log);
    }else{
      // Run 1 ends a strong completion unlanded: its journal unwritable, or its gate
      // failed and parked the bytes on a rescue ref. Run 2 (journal writable again)
      // lands nothing, and the rescue ref stays unmoved.
      const gate=mode.endsWith('-gate'),refs1=rescues(),moved1=moved().length,reflog=reflogOf(),
        phase=()=>JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json'))).phase;
      assert.deepEqual({code:rpc.filter(r=>r.tool==='record_commit').at(-1)?.args.code,finals:finals.map(f=>f.args.outcome),phase:phase(),head:after,
        rescue:refs1.split('\n').filter(Boolean).length,baseline:fs.existsSync(baselineFile)},
        {code:gate?'MOE_COMMIT_FAILED_GATE':'MOE_COMMIT_REFUSED_INTENT_UNWRITABLE',finals:[gate?'rescued':'failed'],phase:'closed',head:before,
        rescue:gate?1:0,baseline:true},log);
      if(!gate)fs.rmSync(path.join(repo,'.git','moe','receipt'));
      const n=rpc.length,second=cp.spawnSync(engine,args,{env:{...env,FAKE_TASK_STATUS:'WORKING',FROZEN_RUN:'2'},encoding:'utf8',
        timeout:Number(process.env.MOE_POSTFLIGHT_TIMEOUT_SEC||180)*1000,maxBuffer:4*1024*1024});
      const log2=(second.stdout||'')+(second.stderr||'');write(path.join(root,mode+'.log'),log+log2);
      assert.equal(second.signal,null,log2);assert.ok(second.status!==null,log2);
      // The gate failure leaves its baseline lingering, so run 2 refuses twice: the
      // pre-flight recovery of those bytes, then its own exit. A V07 refusal settles
      // its baseline instead (landed=1, the bytes carried as the task's own), so run 2
      // has nothing to recover and refuses only its exit checkpoint of those bytes.
      const recovering=log2.indexOf(win?'a previous session of task task-postflight ended without landing':'lingering baseline for task-postflight');
      assert.deepEqual({recovering:recovering>=0&&recovering<log2.indexOf(code),warned:warned(log2),recovered:log2.includes('MOE_CHECKPOINT_RECOVERED'),
        commits:commits(rows(path.join(nested,'.moe','evidence-rpcs.jsonl')).slice(n)),head:git(repo,'rev-parse','moe/frozen'),reflog:reflogOf(),
        rescue:rescues(),moved:moved().length,owned:read(owned)},
        {recovering:gate,warned:gate?2:1,recovered:false,commits:Array(gate?2:1).fill(['refused','checkpoint',code]),head:before,reflog,
        rescue:refs1,moved:moved1,owned:'frozen owned\n'},log2);
    }
    count++;continue;
  }
  if(mode.startsWith('teardown-')){
    const want=teardownOutcome[mode],commits=rpc.filter(r=>r.tool==='record_commit'),at=r=>rpc.indexOf(r);
    const refs=noGit?[]:git(repo,'for-each-ref','--format=%(refname)','refs/moe/rescue/').split('\n').filter(Boolean);
    const attempt=JSON.parse(read(path.join(nested,'.moe','attempts','attempt-postflight.json')));
    const deregisterAt=rpc.findIndex(r=>r.tool==='deregister_worker');
    // Proof the interrupt really cut this session short: a post-flight that ran
    // to its end announces it, and an uninterrupted run could reach the same outcome.
    assert.equal(rows(path.join(nested,'.moe','messages','chan-general.jsonl')).some(m=>String(m.content).includes('worker session ended: task=')),
      false,'the interrupt must land before the post-flight announces a normal end\n'+log);
    assert.equal(finals.length,want?1:0,'the interrupted exit acknowledges its finalizing attempt exactly once\n'+log);
    if(want){
      assert.equal(finals[0].args.outcome,want,log);
      assert.equal(attempt.phase,'closed',log);
      assert.ok(deregisterAt>at(finals[0]),'finalize_attempt must precede deregister_worker\n'+log);
    }else assert.equal(attempt.phase,'running','a running attempt is never acknowledged\n'+log);
    if(mode==='teardown-landed'){
      assert.equal(refs.length,0,'a landed commit is never parked again on a rescue ref\n'+log);
      assert.notEqual(after,before,log);assert.equal(finals[0].args.landedRevision,after);
      assert.equal(git(repo,'rev-parse','HEAD^{tree}'),candidates.at(-1)?.args.treeSha,log);
      assert.ok(commits.some(r=>r.args.outcome==='committed'&&r.args.kind==='completion'&&r.args.sha===after),log);
      assert.equal(commits.filter(r=>r.args.outcome!=='committed').length,0,'a landed commit records no failure\n'+log);
      // Interrupted before its receipt: the journal keeps the report for the next pre-flight.
      const j=fs.existsSync(journal)?JSON.parse(read(journal)):{};
      assert.deepEqual([j.candidateId,j.targetAfter,j.landedRevision],[candidates.at(-1)?.args.id,after,after],'an interrupted landing keeps its receipt journal\n'+log);
    }else if(mode==='teardown-nothing'){
      assert.equal(refs.length,0,'a no-change landing is never parked on a rescue ref\n'+log);
      assert.equal(after,before,log);assert.equal(read(owned),'base\n');
      assert.deepEqual(checks.map(r=>r.args.exitCode),[0],'its gate ran once and passed\n'+log);
      assert.equal(commits.filter(r=>r.args.outcome!=='nothing').length,0,'a no-change landing records no failure\n'+log);
    }else if(mode==='teardown-protected'){
      // Another worker owns the task now: the interrupt parks none of its bytes
      // and leaves the tree, the index and the baseline as the session found them.
      assert.equal(refs.length+candidates.length+checks.length+seen.length,0,'nothing is parked, frozen or gated\n'+log);
      assert.deepEqual(commits.map(r=>[r.args.outcome,r.args.kind,r.args.code,r.args.sha||null]),
        [['refused','rescue','MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE',null]],'the teardown records its refusal\n'+log);
      assert.equal(after,before,log);assert.deepEqual(fs.readFileSync(index),beforeIndex);assert.equal(read(owned),'frozen owned\n');
      assert.deepEqual(fs.readFileSync(baselineFile),fs.readFileSync(path.join(nested,'.moe','baseline-at-cli')),'the baseline is untouched\n'+log);
    }else{
      assert.equal(candidates.length+checks.length+seen.length,0,'no landing ran, so no candidate and no gate\n'+log);
      if(teardownRescued.includes(mode)){
        assert.equal(refs.length,1,'the teardown parks the unlanded bytes\n'+log);
        assert.equal(git(repo,'show',refs[0]+':nested project é/owned.txt'),'frozen owned');
        const rescue=commits.find(r=>r.args.kind==='rescue');
        assert.ok(rescue&&at(rescue)<(want?at(finals[0]):deregisterAt),'the rescue is recorded before the finalize\n'+log);
      }else{assert.equal(refs.length,0,log);assert.equal(commits.length,0,'this exit reports no git activity\n'+log);}
      if(mode==='teardown-recovered'){assert.match(git(repo,'log','-1','--format=%s'),/^wip\(task-postflight\).* recovered$/);
        assert.equal(git(repo,'show','HEAD:nested project é/owned.txt'),'recovered owned');}
      else{assert.equal(after,before,log);if(!noGit)assert.deepEqual(fs.readFileSync(index),beforeIndex);}
    }
    assert.equal(read(path.join(nested,'helper.txt')),'dirty helper\n');assert.equal(read(path.join(nested,'peer.txt')),'peer bytes\n');
    if(!noGit)assert.equal(git(repo,'worktree','list','--porcelain').split('\n').filter(l=>l.startsWith('worktree ')).length,1);
    for(const o of seen)assert.equal(fs.existsSync(path.dirname(o.cwd)),false,'owned gate workspace must be deleted');
    count++;continue;
  }
  if(mode.startsWith('manual-')||mode.startsWith('checkpoint-')){
    assert.equal(candidates.length+checks.length+finals.length+seen.length,0,log);
    // A parked attempt is reattached before the landing, so the ladder finds it running and says nothing.
    assert.equal(log.includes('[finalize] no finalizing attempt for this seat on task task-postflight'),!mode.endsWith('-reconciling'),log);
    if(mode.startsWith('manual-')){assert.equal(after,before);assert.deepEqual(fs.readFileSync(index),beforeIndex);}
    else{assert.notEqual(after,before,log);assert.match(git(repo,'log','-1','--format=%s'),/^wip\(task-postflight\)/);
      assert.equal(git(repo,'show','HEAD:nested project é/owned.txt'),'frozen owned');}
    count++;continue;
  }
  if(mode==='loop-land-twice'){
    // Two landings in one --loop wrapper: claim 1 lands, claim 2 re-presents the
    // bytes claim 1 landed, claim 3 lands. Claim 2's candidate is the unchanged
    // tip and must freeze the tip's real tree: the ps1 twin once froze an empty
    // one there, threw on its commit-tree, and neither landed nor rescued.
    const completions=rpc.filter(r=>r.tool==='record_commit'&&r.args.kind==='completion');
    assert.deepEqual(finals.map(f=>f.args.outcome),['landed','nothing-to-commit','landed'],log);
    for(const f of finals){assert.equal(f.args.attemptId,'attempt-postflight',log);assert.equal(f.args.generation,7,log);}
    assert.equal(fs.existsSync(secondClaim),true,'the worker loop must go on claiming after its third post-flight\n'+log);
    assert.deepEqual(completions.map(r=>r.args.outcome),['committed','nothing','committed'],log);
    assert.equal(completions[1].args.code,'MOE_COMMIT_NOTHING_TO_COMMIT',log);
    assert.equal(candidates.length,3,log);assert.deepEqual(checks.map(r=>r.args.exitCode),[0,0,0],log);
    assert.equal(candidates[1].args.baseRevision,finals[0].args.landedRevision,log);
    assert.equal(candidates[1].args.treeSha,git(repo,'rev-parse',finals[0].args.landedRevision+'^{tree}'),log);
    assert.deepEqual(seen.map(o=>o.owned),['frozen owned 1\n','frozen owned 1\n','frozen owned 3\n'],log);
    const subjects=git(repo,'log','--format=%s',before+'..moe/frozen').split('\n');
    assert.equal(subjects.length,2,log);for(const s of subjects)assert.match(s,/^feat\(task-postflight\): /,log);
    assert.equal(finals[2].args.landedRevision,after,log);assert.equal(git(repo,'rev-parse','HEAD~1'),finals[0].args.landedRevision,log);
    assert.equal(git(repo,'show','HEAD:nested project é/owned.txt'),'frozen owned 3',log);
    assert.equal(git(repo,'for-each-ref','--format=%(refname)','refs/moe/rescue/'),'',log);
    for(const bad of ['Cannot bind argument','landing failed for task','rescue ref failed'])assert.equal(log.includes(bad),false,bad+'\n'+log);
    assert.equal(git(repo,'worktree','list','--porcelain').split('\n').filter(l=>l.startsWith('worktree ')).length,1,log);
    for(const o of seen)assert.equal(fs.existsSync(path.dirname(o.cwd)),false,'owned gate workspace must be deleted\n'+log);
    count++;continue;
  }
  if(mode.startsWith('freed-')){
    assert.equal(candidates.length+checks.length+finals.length+seen.length,0,'a seat that holds no finalizing attempt acknowledges nothing\n'+log);
    assert.equal(log.split('[finalize] no finalizing attempt for this seat on task task-postflight').length-1,mode==='freed-generation-bump'?1:0,log);
    assert.equal(log.includes('Attempt identity unavailable'),false,'finalize reads only the pinned attempt record\n'+log);
    assert.equal(git(repo,'rev-list','--count',before+'..HEAD'),'1',log);
    assert.match(git(repo,'log','-1','--format=%s'),/^wip\(task-postflight\).*\[status=BLOCKED /,log);
    assert.equal(git(repo,'show','HEAD:nested project é/owned.txt'),'frozen owned');
    count++;continue;
  }
  if(mode==='sha256-repo'){
    // Refused at the git probe, named once per wrapper process, and nothing lands:
    // no candidate, gate, commit or rescue ref, the CLI's bytes stay uncommitted,
    // and the finalize acknowledges nothing-to-commit, exactly as in no-git.
    assert.deepEqual({refused:said('MOE_COMMIT_REFUSED_OBJECT_FORMAT'),named:log.includes('uses the sha256 object format; Moe'),
      head:after===before,rescue:git(repo,'for-each-ref','--format=%(refname)','refs/moe/rescue/'),
      evidence:candidates.length+checks.length+seen.length,commits:rpc.filter(r=>r.tool==='record_commit').map(r=>r.args.outcome),
      finals:finals.map(f=>f.args.outcome),owned:read(owned),committed:git(repo,'show','HEAD:nested project é/owned.txt')},
      {refused:1,named:true,head:true,rescue:'',evidence:0,commits:[],finals:['nothing-to-commit'],owned:'frozen owned\n',committed:'base'},log);
    count++;continue;
  }
  if(mode.startsWith('intent-')){
    const moves=rows(path.join(repo,'.git','moe-intent-events.jsonl')),moved=moves.filter(e=>e.ref==='refs/heads/moe/frozen'),
      blocker=path.join(repo,'.git','moe','receipt');
    if(mode==='intent-strong-unwritable'||mode==='intent-strong-nocandidate'){
      // Refused before the effect: no ref moves, nothing is parked or pushed, and the
      // bytes, the index and the baseline stay as the session left them.
      const code=mode==='intent-strong-unwritable'?'MOE_COMMIT_REFUSED_INTENT_UNWRITABLE':'MOE_COMMIT_REFUSED_INTENT_INCOMPLETE';
      assert.deepEqual({commits:rpc.filter(r=>r.tool==='record_commit').map(r=>[r.args.outcome,r.args.kind,r.args.code]),warned:said(code+': task task-postflight --'),
        head:after,reflog:reflogOf(),moved:moves.filter(e=>e.ref==='refs/heads/moe/frozen'||e.ref.startsWith('refs/moe/rescue/')),
        rescue:git(repo,'for-each-ref','--format=%(refname)','refs/moe/rescue/'),owned:read(owned),index:fs.readFileSync(index).equals(beforeIndex),
        baseline:fs.existsSync(baselineFile),finals:finals.map(f=>[f.args.outcome,f.args.landedRevision]),
        evidence:[candidates.length,checks.map(r=>r.args.exitCode)],receipts:rpc.filter(r=>r.tool==='record_delivery_receipt').length,pushBlocked},
        {commits:[['refused','completion',code]],warned:1,head:before,reflog:before,moved:[],rescue:'',owned:'frozen owned\n',index:true,
        baseline:true,finals:[['failed',undefined]],evidence:mode==='intent-strong-unwritable'?[1,[0]]:[0,[]],receipts:0,pushBlocked:false},log);
      if(mode==='intent-strong-unwritable'){assert.equal(read(blocker),'not a directory\n',log);
        assert.deepEqual(fs.readdirSync(path.join(repo,'.git','moe')).filter(f=>f.includes('.tmp.')),[],'a failed write leaves no journal behind\n'+log);
        assert.equal(log.includes('receipt journal not written'),false,'the strong profile never falls back to the best-effort journal\n'+log);}
      count++;continue;
    }
    if(mode==='intent-legacy-unwritable'){
      // Legacy stays best-effort: it warns, and lands with no journal at all.
      assert.ok(log.includes('receipt journal not written'),log);
      assert.deepEqual(moved.map(e=>[e.old,e.journal]),[[before,null]],log);
      fs.rmSync(blocker);
    }else{
      // The intent is on disk before the target moves. It names this candidate, its
      // tree, the CAS base and the plan revision, and the CAS git ran is that same base.
      const c=candidates.at(-1).args,last=moved.at(-1)||{};
      assert.equal(moved.length,mode==='intent-strong-cas'?2:1,log);
      assert.deepEqual([last.old,last.new],[c.baseRevision,after],'the expected-old CAS is kept\n'+log);
      assert.deepEqual(last.journal,{taskId:'task-postflight',workerId:'worker-frozen',attemptId:'attempt-postflight',generation:7,candidateId:c.id,
        target:'refs/heads/moe/frozen',targetBefore:c.baseRevision,targetAfter:after,landedRevision:after,pushResult:null,
        ledger:{sessionId:sid(after),role:'worker',status:'REVIEW'},treeSha:c.treeSha,baseRevision:c.baseRevision,planRevision:3,profile:'verified-local'},
        'the intent is durable before the effect\n'+log);
      assert.equal(c.treeSha,git(repo,'rev-parse',after+'^{tree}'),log);
      if(mode==='intent-strong')assert.equal(c.baseRevision,before,log);
      else{
        // A peer moved the target first: the failed CAS left no intent behind, and
        // the retry journaled the rebuilt candidate on the peer's commit.
        assert.equal(candidates.length,2,log);assert.notEqual(candidates[0].args.id,c.id,log);
        assert.deepEqual([moved[0].old,moved[0].new,moved[0].journal],[before,c.baseRevision,null],log);
        assert.equal(git(repo,'rev-parse',after+'~1'),c.baseRevision,log);}
    }
  }
  if(['dirty-helper','race-fail','tracked-mutation','exit-tail','hidden-mutation','skip-worktree-mutation','index-mutation','head-mutation','record_candidate-refuse'].includes(mode))
    assert.equal(pushBlocked,true,'a real gate or evidence persistence failure stays PUSH-BLOCKED\n'+log);
  if(mode==='dirty-helper'){
    assert.equal(after,before,'dirty helper must not authorize a branch commit\n'+log);
    assert.equal(checks[0]?.args.exitCode,19);
    // Both twins announce a failed gate with the same marked line: the chat line,
    // and the first line of the task comment.
    const line=String.fromCodePoint(0x1f6ab)+' PUSH-BLOCKED: qualityGate failed for task task-postflight: node gate.cjs (exit 19)';
    assert.deepEqual({chat:rows(path.join(nested,'.moe','messages','chan-general.jsonl')).some(m=>m.content===line),
      comment:rpc.some(r=>r.tool==='add_comment'&&String(r.args.content).split('\n')[0]===line)},{chat:true,comment:true},log);
  }else if(mode==='race-fail'){
    assert.equal(git(repo,'log','-1','--format=%s'),'peer-race','stale candidate check must not authorize rebuilt tree\n'+log);
    assert.equal(checks.length,2);assert.deepEqual(checks.map(r=>r.args.exitCode),[0,23]);
  }
  if(mode==='manual'||mode==='no-git'){
    assert.equal(candidates.length,0);assert.equal(checks.length,0);assert.equal(finals.length,1,log);
    assert.equal(finals[0].args.outcome,'nothing-to-commit');assert.equal(after,before);count++;continue;
  }
  if(['disabled','deferred','nogate-qa-claimed','gate-blank'].includes(mode)){
    assert.equal(candidates.length,0,'a completion with no gate to run records no candidate\n'+log);assert.equal(pushBlocked,false,log);
    if(mode==='nogate-qa-claimed')assert.equal(git(repo,'show','HEAD:nested project é/owned.txt'),'frozen owned');
    // A whitespace-only qualityGate lands exactly as an unset one: no check run, no
    // rescue ref, one landed finalize -- that row also proves the rpc log was read.
    if(mode==='gate-blank')assert.deepEqual({checks:checks.length,gateRuns:seen.length,rescue:git(repo,'for-each-ref','refs/moe/rescue/'),
      finals:finals.map(f=>f.args.outcome),landed:after!==before},{checks:0,gateRuns:0,rescue:'',finals:['landed'],landed:true},log);
  }else if(identityModes.includes(mode)){
    assert.equal(after,before);assert.equal(candidates.length+checks.length+seen.length,0,'no current attempt: the gate never runs\n'+log);
    assert.ok(log.includes('qualityGate not run: candidate evidence unavailable'),log);assert.equal(pushBlocked,false,log);
    assert.ok(String(lastCommit?.args.message).includes('candidate evidence unavailable'),log);
    if(mode.startsWith('claim-'))assert.ok(log.includes('has no pinned identity; not acknowledging.'),log);
  }else{
    assert.ok(candidates.length>0,'candidate must be recorded\n'+log);
    for(const c of candidates){assert.equal(c.args.attemptId,'attempt-postflight');assert.equal(c.args.generation,7);
      assert.equal(c.args.deliveryTarget,'refs/heads/moe/frozen');}
  }
  if(mode.startsWith('race-')){
    assert.equal(candidates.length,2);assert.notEqual(candidates[0].args.id,candidates[1].args.id);
    assert.notEqual(candidates[0].args.treeSha,candidates[1].args.treeSha);
    assert.notEqual(candidates[0].args.baseRevision,candidates[1].args.baseRevision);
    if(mode==='race-pass')assert.deepEqual(checks.map(r=>r.args.candidateId),candidates.map(r=>r.args.id),'a moved target reruns the gate on the rebuilt candidate\n'+log);
  }
  // A padded qualityGate still runs, and records the trimmed command: the delivery
  // policy builds its required-check token from the trimmed string.
  if(mode==='gate-padded')assert.deepEqual({gateRuns:seen.length,recorded:checks.map(r=>[r.args.command,r.args.exitCode])},
    {gateRuns:1,recorded:[['node gate.cjs',0]]},log);
  for(const check of checks){
    const ci=rpc.findIndex(r=>r.tool==='record_candidate'&&r.args.id===check.args.candidateId);
    assert.ok(ci>=0&&ci<rpc.indexOf(check));assert.equal(check.args.treeSha,rpc[ci].args.treeSha);
    assert.equal(check.args.source,'runner-observed');assert.equal(check.args.command,'node gate.cjs');
    assert.ok(Buffer.byteLength(check.args.outputTail)<=16384);
    // The run carries its honest outcome: 'passed' only for exit 0 with the checkout
    // intact, 'inconclusive' for exit 0 after a tracked tree/index/HEAD mutation,
    // 'code-failure' for a nonzero exit, 'infra-failure' for an interrupted gate.
    // The wrapper can only know the mutation if it checked integrity BEFORE recording.
    const wantOutcome=mode.startsWith('interrupt-')?'infra-failure':
      ['tracked-mutation','hidden-mutation','skip-worktree-mutation','index-mutation','head-mutation'].includes(mode)?'inconclusive':
      check.args.exitCode!==0?'code-failure':'passed';
    assert.equal(check.args.outcome,wantOutcome,'CheckRun outcome for '+mode+' (exit '+check.args.exitCode+')\n'+log);
  }
  for(const o of seen){
    assert.notEqual(path.resolve(o.cwd),path.resolve(nested));assert.equal(path.basename(o.cwd),'nested project é');
    assert.equal(path.resolve(o.project),path.resolve(o.cwd));assert.equal(o.helper,false);assert.equal(o.peer,false);assert.equal(o.denied,false);
    assert.ok(candidates.some(r=>r.args.treeSha===o.tree));assert.ok(o.persisted.some(c=>c.treeSha===o.tree),'candidate persisted before gate execution');assert.equal(o.owned,mode==='no-change'?'base\n':'frozen owned\n');
  }
  const refs=git(repo,'for-each-ref','--format=%(refname)','refs/moe/rescue/').split('\n').filter(Boolean);
  if(failed){
    assert.equal(refs.length,1,'failure must rescue frozen bytes\n'+log);
    assert.equal(git(repo,'show',refs[0]+':nested project é/owned.txt'),'frozen owned');
    if(candidates.length)assert.equal(git(repo,'rev-parse',refs[0]+'^{tree}'),candidates.at(-1).args.treeSha,'rescue must preserve the entire frozen tree');
    if(mode!=='race-fail'){assert.equal(after,before);assert.deepEqual(fs.readFileSync(index),beforeIndex);}
    assert.equal(rpc.filter(r=>r.tool==='record_commit').at(-1)?.args.code,'MOE_COMMIT_FAILED_GATE');
  }else{
    if(mode!=='no-change')assert.notEqual(after,before,log);
    if(candidates.length)assert.equal(git(repo,'rev-parse','HEAD^{tree}'),candidates.at(-1).args.treeSha);
    assert.equal(refs.length,0);assert.equal(read(owned),mode==='shared-mutation'?'late shared\n':mode==='no-change'?'base\n':'frozen owned\n');
  }
  if(['disabled','deferred','workspace-failure'].includes(mode))assert.equal(checks.length,0);
  if(mode==='exit-tail'){assert.equal(checks.length,1,log);assert.equal(checks[0].args.exitCode,37);assert.ok(checks[0].args.outputTail.endsWith('TAILEND'));
    let expected=Buffer.from('é😀'.repeat(5000)+'TAILEND').subarray(-16384);
    while(expected.length&&(expected[0]&0xc0)===0x80)expected=expected.subarray(1);
    assert.equal(checks[0].args.outputTail,expected.toString('utf8'));
    assert.ok(rpc.some(r=>r.tool==='add_comment'&&r.args.content.includes('TAILEND')),'failure comment keeps output tail');
    assert.ok(Buffer.byteLength(checks[0].args.outputTail)>16000,'tail bytes='+Buffer.byteLength(checks[0].args.outputTail)+' prefix='+JSON.stringify(checks[0].args.outputTail.slice(0,16)));}
  if(mode==='unborn'){
    assert.equal(candidates.length,1,log);assert.equal(candidates[0].args.baseRevision,EMPTY_TREE,'unborn base is the empty tree object');
    assert.equal(git(repo,'rev-list','--parents','-n','1','HEAD'),after,'unborn landing is a parentless root commit');
    assert.equal(checks.length,1,log);assert.equal(checks[0].args.exitCode,0);
  }
  if(['tracked-mutation','hidden-mutation','skip-worktree-mutation','index-mutation','head-mutation'].includes(mode)){
    assert.equal(checks.length,1,log);assert.equal(checks[0].args.exitCode,0,'integrity refusal keeps the actual exit code');
    assert.equal(checks[0].args.outcome,'inconclusive','an exit-0 gate that mutated its checkout is never a passing run\n'+log);}
  if(mode==='pass')assert.deepEqual(checks.map(r=>[r.args.exitCode,r.args.outcome]),[[0,'passed']],log);
  if(mode==='receipt-cached-check'){
    assert.ok(fs.existsSync(path.join(repo,'.git','moe-cas-refused')),'git refused the first CAS\n'+log);
    assert.equal(candidates.length,1,log);assert.equal(checks.length,1,log);
    assert.equal(seen.length,1,'an unchanged tree and base reuse the passed check\n'+log);assert.ok(log.includes('qualityGate result reused'),log);
  }
  if(mode==='receipt-same-tree-race'){
    assert.equal(candidates.length,2,log);assert.equal(candidates[0].args.treeSha,candidates[1].args.treeSha,'the empty peer commit keeps the tree\n'+log);
    assert.notEqual(candidates[0].args.baseRevision,candidates[1].args.baseRevision,log);
    assert.deepEqual(checks.map(r=>r.args.candidateId),candidates.map(r=>r.args.id),'a new base reruns the gate even on the same tree\n'+log);
    assert.equal(log.includes('qualityGate result reused'),false,log);
  }
  const generalChat=rows(path.join(nested,'.moe','messages','chan-general.jsonl')).map(m=>String(m.content));
  if(mode==='receipt-push'){
    assert.equal(git(path.join(root,mode+'-remote.git'),'rev-parse','refs/heads/moe/frozen'),after,'the landing reached the remote\n'+log);
    assert.equal(generalChat.some(m=>m.startsWith('PUSH FAILED')),false,log);
  }
  if(mode==='receipt-push-failed')assert.ok(generalChat.some(m=>m.startsWith('PUSH FAILED for task task-postflight')),log);
  if(mode==='receipt-push-rejected'){
    // The remote moved under the landing: the push is rejected and announced, and
    // the shared checkout is left exactly as it was -- no pull --rebase, no
    // rewritten commit, no peer bytes pulled in, no rebase state left behind.
    const peerTip=git(path.join(root,mode+'-remote.git'),'rev-parse','refs/heads/moe/frozen');
    assert.ok(log.includes('not rebasing a shared checkout'),'a rejected push is announced, not repaired\n'+log);
    assert.equal(log.includes('trying git pull --rebase'),false,log);
    assert.equal(fs.existsSync(path.join(repo,'.git','rebase-merge'))||fs.existsSync(path.join(repo,'.git','rebase-apply')),false,'no rebase state is left behind\n'+log);
    assert.notEqual(peerTip,after,log);
    assert.notEqual(cp.spawnSync('git',['-C',repo,'cat-file','-e',peerTip+'^{commit}']).status,0,'the peer commit is never even fetched\n'+log);
    assert.equal(git(repo,'rev-parse','HEAD'),after,log);
    assert.ok(generalChat.some(m=>m.startsWith('PUSH FAILED for task task-postflight')),log);
  }
  if(mode==='cleanup-retry'){
    assert.equal(checks.length,1,log);assert.equal(checks[0].args.exitCode,0);assert.equal(pushBlocked,false,log);
    assert.ok(log.split('Cannot remove owned qualityGate workspace').length>2,'a failed cleanup is reported and retried\n'+log);
    const locked=git(repo,'worktree','list','--porcelain').split('\n\n').filter(b=>/\nlocked/.test(b)).map(b=>b.split('\n')[0].slice('worktree '.length));
    assert.equal(locked.length,1,'the locked gate workspace is still registered\n'+log);
    git(repo,'worktree','unlock',locked[0]);git(repo,'worktree','remove','--force',locked[0]);
    fs.rmSync(path.dirname(locked[0]),{recursive:true,force:true});
  }
  if(mode==='finalize-loss'||mode==='finalize-loss-once'){
    assert.equal(finals.length,mode==='finalize-loss'?3:2,log);
    for(const f of finals)assert.deepEqual(f.args,finals[0].args);
    assert.equal(rpc.filter(r=>r.tool==='record_commit'&&r.args.kind==='completion').length,1);
  }else assert.equal(finals.length,noFinal.includes(mode)?0:1,log);
  for(const f of finals){assert.equal(f.args.attemptId,'attempt-postflight',log);assert.equal(f.args.generation,7,log);}
  if(finals.length){assert.equal(finals[0].args.outcome,failed?'rescued':mode==='no-change'?'nothing-to-commit':'landed');
    if(!failed&&mode!=='no-change')assert.equal(finals[0].args.landedRevision,after);}
  // Delivery receipts: one per landed gated candidate -- after its ledger row,
  // before its finalize, naming that candidate and the CAS base -- none for any
  // other exit. A journal outlives its landing only while the receipt is not
  // recorded (refused); a conflicting receipt already records it. Neither
  // bookkeeping failure touches the landing, its ledger row or its finalize.
  const receipts=rpc.filter(r=>r.tool==='record_delivery_receipt'),refusedReceipt=mode==='receipt-refused';
  assert.deepEqual(fs.existsSync(path.dirname(journal))?fs.readdirSync(path.dirname(journal)):[],refusedReceipt?['task-postflight.json']:[],
    'a journal outlives its landing only while its receipt is unrecorded\n'+log);
  if(!failed&&candidates.length&&after!==before){
    const c=candidates.at(-1).args,r=receipts[0]?.args||{};
    const ledgerAt=rpc.findIndex(x=>x.tool==='record_commit'&&x.args.outcome==='committed'&&x.args.kind==='completion');
    assert.equal(receipts.length,1,'a landed gated candidate records exactly one delivery receipt\n'+log);
    assert.deepEqual([r.candidateId,r.target,r.targetBefore,r.targetAfter,r.landedRevision],
      [c.id,c.deliveryTarget,mode==='unborn'?ZERO_OID:c.baseRevision,after,after],log);
    if(mode==='receipt-push-failed'){assert.match(String(r.pushResult),/^push failed: fatal: .+$/,log);assert.ok(r.pushResult.length<=500,log);}
    else if(mode==='receipt-push-rejected'){assert.match(String(r.pushResult),/^push failed: error: failed to push some refs to /,log);assert.ok(r.pushResult.length<=500,log);}
    else assert.equal(r.pushResult,mode==='receipt-push'?'pushed moe/frozen':undefined,log);
    if(!mode.startsWith('receipt-push'))assert.ok(log.includes('no git remote configured; push skipped'),'no remote, no push attempt\n'+log);
    assert.ok(ledgerAt>=0&&ledgerAt<rpc.indexOf(receipts[0]),'the receipt follows the ledger row\n'+log);
    if(finals.length)assert.ok(rpc.indexOf(receipts[0])<rpc.indexOf(finals[0]),'the receipt precedes the finalize\n'+log);
    assert.equal(fs.existsSync(path.join(nested,'.moe','receipts',c.id+'.json')),!refusedReceipt&&mode!=='receipt-conflict',log);
    if(refusedReceipt){assert.ok(log.includes('delivery receipt not recorded for candidate '+c.id),log);
      assert.deepEqual(JSON.parse(read(journal)),{taskId:'task-postflight',workerId:'worker-frozen',attemptId:'attempt-postflight',generation:7,
        candidateId:c.id,target:c.deliveryTarget,targetBefore:c.baseRevision,targetAfter:after,landedRevision:after,pushResult:null},
        'a refused receipt stays journaled verbatim for the next pre-flight\n'+log);}
    if(mode==='receipt-conflict')assert.ok(log.includes('already has a delivery receipt that differs from this report'),log);
  }else assert.equal(receipts.length,0,'only a landed gated candidate records a delivery receipt\n'+log);
  assert.equal(read(path.join(nested,'helper.txt')),'dirty helper\n');assert.equal(read(path.join(nested,'peer.txt')),'peer bytes\n');
  assert.equal(fs.existsSync(path.join(nested,'scratch.txt')),false);
  if(mode.startsWith('interrupt-')){
    assert.equal(checks.length,1,'started interrupted command must have an observed exit');
    assert.notEqual(checks[0].args.exitCode,0);
    const rescueAt=rpc.findIndex(r=>r.tool==='record_commit'&&r.args.kind==='rescue');
    assert.ok(rescueAt>=0&&rpc.findIndex(r=>r.tool==='deregister_worker')>rescueAt,'rescue before deregister');
    assert.equal(read(owned),'late shared\n');
    for(const o of seen)for(const pid of [o.pid,o.childPid]){
      let alive=true,detail='';try{process.kill(pid,0);}catch(e){alive=false;}
      if(alive&&process.platform==='win32'){
        const ps="$p=Get-CimInstance Win32_Process -Filter 'ProcessId="+pid+"';if($p){@{created=$p.CreationDate.ToUniversalTime().ToString('o');command=$p.CommandLine}|ConvertTo-Json -Compress}";
        detail=cp.execFileSync('powershell.exe',['-NoProfile','-Command',ps],{encoding:'utf8'}).trim();
        if(!detail)alive=false;
        else if(Date.parse(JSON.parse(detail).created)>Date.parse(o.recordedAt)){console.log('[cleanup] Windows reused exited gate PID '+pid+' '+detail);alive=false;}
      }
      assert.equal(alive,false,'gate process leaked: '+pid+' '+detail);
    }
  }

  assert.equal(git(repo,'worktree','list','--porcelain').split('\n').filter(l=>l.startsWith('worktree ')).length,1);
  for(const o of seen)assert.equal(fs.existsSync(path.dirname(o.cwd)),false,'owned gate workspace must be deleted');
  count++;
}
console.log('PASS frozen candidate scenarios: '+count);
}catch(e){console.error('FROZEN FIXTURE '+root);throw e;}
finally{if(!process.env.MOE_KEEP_FROZEN_FIXTURE)for(const d of [root,wrapperTmp])fs.rmSync(d,{recursive:true,force:true,maxRetries:10,retryDelay:200});}

FROZENJS
"$NODE_FOR_TEST" "$FROZEN_SUITE" sh "$WRAPPER" "$FAKE_PROXY" "$TMP_DIR" "$(command -v bash)"
if printenv MOE_FROZEN_TEST_ONLY >/dev/null; then exit 0; fi
# Owner guard cases (one suite shared with postflight.ps1).
"$NODE_FOR_TEST" "$ROOT_DIR/scripts/tests/postflight-owner-guard.cjs" sh "$WRAPPER" "$FAKE_PROXY" "$TMP_DIR" "$(command -v bash)"
# Migration landing cases (one suite shared with postflight.ps1).
"$NODE_FOR_TEST" "$ROOT_DIR/scripts/tests/postflight-migration.cjs" sh "$WRAPPER" "$FAKE_PROXY" "$TMP_DIR" "$(command -v bash)"
# Worktree provisioning cases (one suite shared with postflight.ps1).
"$NODE_FOR_TEST" "$ROOT_DIR/scripts/tests/postflight-worktree.cjs" sh "$WRAPPER" "$FAKE_PROXY" "$TMP_DIR" "$(command -v bash)"

set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
  "$WRAPPER" \
  --project "$PROJECT_DIR" \
  --worker-id worker-postflight \
  --role worker \
  --team Smoke \
  --no-start-daemon \
  --command /bin/true \
  --loop \
  --poll-interval 0 \
  >"$TMP_DIR/wrapper.out" 2>&1
wrapper_code=$?
set -e
if [ "$wrapper_code" -ne 0 ]; then
  cat "$TMP_DIR/wrapper.out" >&2 || true
  echo "Wrapper exited with $wrapper_code" >&2
  exit 1
fi

# Post-flight no longer writes a session-summary file (cross-session memory moved
# to Serena). The post-flight chat message remains the session-ended signal.
MESSAGES_FILE="$PROJECT_DIR/.moe/messages/chan-general.jsonl"
if ! grep -Fq 'worker session ended: task=task-postflight (CLI exit=0)' "$MESSAGES_FILE"; then
  cat "$TMP_DIR/wrapper.out" >&2 || true
  cat "$MESSAGES_FILE" >&2 || true
  echo "Expected post-flight chat message not found" >&2
  exit 1
fi
# The quiet half of the same decision: this run's task resolves cleanly to a
# non-REVIEW status, which is a legitimate no-op. It must NOT be reported as a
# failed lookup -- collapsing those two back together is what hid the defect.
if grep -Fq 'post-flight status lookup failed' "$TMP_DIR/wrapper.out"; then
  cat "$TMP_DIR/wrapper.out" >&2 || true
  echo "A resolved non-REVIEW status must stay a quiet no-op, not warn as a lookup failure" >&2
  exit 1
fi

# --- Resume path: a worker that already holds an active task (its previous CLI
# died mid-task) gets hasNext:false + alreadyAssigned from claim_next_task. The
# wrapper must treat that as a claim and relaunch the CLI with a RESUME prompt
# instead of idle-looping on "No claimable task". ---
FAKE_CLI="$TMP_DIR/fake-cli"
CLI_ARGS_FILE="$TMP_DIR/cli-args.txt"
cat > "$FAKE_CLI" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$CLI_ARGS_FILE"
exit 0
EOF
chmod +x "$FAKE_CLI"

set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
  "$WRAPPER" \
  --project "$PROJECT_DIR" \
  --worker-id qa-postflight \
  --role qa \
  --team Smoke \
  --no-start-daemon \
  --command "$FAKE_CLI" \
  --loop \
  --poll-interval 0 \
  >"$TMP_DIR/wrapper-resume.out" 2>&1
resume_code=$?
set -e
if [ "$resume_code" -ne 0 ]; then
  cat "$TMP_DIR/wrapper-resume.out" >&2 || true
  echo "Resume wrapper exited with $resume_code" >&2
  exit 1
fi
if ! grep -Fq 'Pre-flight complete. Resuming: task-resume' "$TMP_DIR/wrapper-resume.out"; then
  cat "$TMP_DIR/wrapper-resume.out" >&2 || true
  echo "Expected resume pre-flight banner not found" >&2
  exit 1
fi
if ! grep -Fq 'qa session ended: task=task-resume (CLI exit=0)' "$MESSAGES_FILE"; then
  cat "$MESSAGES_FILE" >&2 || true
  echo "Expected resume post-flight chat message not found" >&2
  exit 1
fi
if [ ! -f "$CLI_ARGS_FILE" ] || ! grep -Fq 'RESUME: you are workerId qa-postflight' "$CLI_ARGS_FILE"; then
  cat "$TMP_DIR/wrapper-resume.out" >&2 || true
  echo "Expected CLI to be launched with a RESUME prompt" >&2
  exit 1
fi
# QA defaults to one-shot --print mode (ps1 parity): the CLI argv must carry
# --print, and the prompt must carry the one-shot session warning.
if ! grep -Fqx -- '--print' "$CLI_ARGS_FILE"; then
  cat "$CLI_ARGS_FILE" >&2 || true
  echo "Expected worker/qa CLI to be launched with --print by default" >&2
  exit 1
fi
if ! grep -Fq 'One-shot session:' "$CLI_ARGS_FILE"; then
  cat "$CLI_ARGS_FILE" >&2 || true
  echo "Expected one-shot session warning in the CLI prompt" >&2
  exit 1
fi
# No launch hint on the claim: the seat default effort (xhigh) is used.
if ! grep -A1 -Fx -- '--effort' "$CLI_ARGS_FILE" | grep -Fqx 'xhigh'; then
  cat "$CLI_ARGS_FILE" >&2 || true
  echo "Expected --effort xhigh when the claim carries no launch tier" >&2
  exit 1
fi

# --- Per-task tier: a claim carrying launch {tier, effort} launches the CLI
# with that effort and prints the tier banner. ---
: > "$CLI_ARGS_FILE"
set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume \
  FAKE_CLAIM_LAUNCH='{"tier":"light","effort":"medium"}' timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
  "$WRAPPER" \
  --project "$PROJECT_DIR" \
  --worker-id qa-postflight \
  --role qa \
  --team Smoke \
  --no-start-daemon \
  --command "$FAKE_CLI" \
  --loop \
  --poll-interval 0 \
  >"$TMP_DIR/wrapper-tier.out" 2>&1
tier_code=$?
set -e
if [ "$tier_code" -ne 0 ]; then
  cat "$TMP_DIR/wrapper-tier.out" >&2 || true
  echo "Tier wrapper exited with $tier_code" >&2
  exit 1
fi
if ! grep -A1 -Fx -- '--effort' "$CLI_ARGS_FILE" | grep -Fqx 'medium'; then
  cat "$CLI_ARGS_FILE" >&2 || true
  echo "Expected --effort medium from the claim's launch tier" >&2
  exit 1
fi
if ! grep -Fq 'Task tier: light (model' "$TMP_DIR/wrapper-tier.out"; then
  cat "$TMP_DIR/wrapper-tier.out" >&2 || true
  echo "Expected the task tier banner" >&2
  exit 1
fi

# --interactive forces the TUI: no --print in argv.
: > "$CLI_ARGS_FILE"
set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
  "$WRAPPER" \
  --project "$PROJECT_DIR" \
  --worker-id qa-postflight \
  --role qa \
  --team Smoke \
  --no-start-daemon \
  --command "$FAKE_CLI" \
  --interactive \
  --no-loop \
  --poll-interval 0 \
  >"$TMP_DIR/wrapper-interactive.out" 2>&1
interactive_code=$?
set -e
if [ "$interactive_code" -ne 0 ]; then
  cat "$TMP_DIR/wrapper-interactive.out" >&2 || true
  echo "Interactive wrapper exited with $interactive_code" >&2
  exit 1
fi
if grep -Fqx -- '--print' "$CLI_ARGS_FILE"; then
  cat "$CLI_ARGS_FILE" >&2 || true
  echo "--interactive must NOT pass --print" >&2
  exit 1
fi

# --- [accounts] Account rotation (twin: the [accounts] block in postflight.ps1).
# A claude launch whose account is refused at its limit, or found signed out,
# relaunches at once on the next account, even under --no-loop and without the
# launch-failure backoff; a lease that finds every account spent waits and
# leases again. The fake CLI tells its account by folder, not spelling: Git
# Bash hands it C:\...\acct-1 while ACCT_HOME is /tmp/.... It answers
# `auth status --json` like claude; no token may reach it or the sign-in probe,
# and no directory may reach the daemon. Three runs are sh-only: an account
# signed in some other way (state=other; its email and org must go nowhere),
# no rotation (the daemon answers rotation:false: nothing printed, env kept),
# and an interactive seat (--mcp-config, the --settings statusline that writes
# the usage sample, and Claude's folder trust: the headless runs leave both
# account folders empty, the interactive run finds acct-1's .claude.json
# without trust for the project and gets exactly that key set, every other key
# kept and no secret from it printed or sent). ---
ACCT_HOME="$TMP_DIR/acct-home"
mkdir -p "$ACCT_HOME/acct-1" "$ACCT_HOME/acct-2"
ACCT_SECRET='moe-postflight-secret-3c9e'
ACCT_SEED="$TMP_DIR/acct-seed.json"
printf '{"numStartups":7,"hasCompletedOnboarding":true,"oauthAccount":{"emailAddress":"%s@example.com","organizationName":"%s"},"projects":{"/elsewhere/trusted-project":{"allowedTools":[],"hasTrustDialogAccepted":true}},"userID":"u-postflight"}' \
  "$ACCT_SECRET" "$ACCT_SECRET" > "$ACCT_SEED"
ACCT_LOG="$TMP_DIR/acct-cli.log"
ACCT_ARGV="$TMP_DIR/acct-argv.log"
ACCT_PROBES="$TMP_DIR/acct-probes.log"
ACCT_STATUS="$TMP_DIR/acct-status.log"
ACCT_RPCS="$PROJECT_DIR/.moe/account-rpcs.jsonl"
ACCT_RESET=$(( $(date +%s) + 3600 ))
ACCT_SPENT_EVENT='{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":'"$ACCT_RESET"',"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":1,"resetsAt":'"$ACCT_RESET"'}}}}'
ACCT_FINE_EVENT='{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":'"$ACCT_RESET"',"rateLimitType":"five_hour","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.42,"resetsAt":'"$ACCT_RESET"'}}}}'
ACCT_STATUS_INPUT='{"model":{"display_name":"Opus"},"rate_limits":{"five_hour":{"used_percentage":91.5,"resets_at":'"$ACCT_RESET"'}}}'
ACCT_CLI="$TMP_DIR/acct-cli"
# FAKE_ACCT_MODE: unset = acct-1 is spent, signout = acct-1 is signed out,
# other = acct-1 is signed in some other way, fine = every account works.
cat > "$ACCT_CLI" <<EOF
#!/usr/bin/env bash
if [ -n "\${CLAUDE_CODE_OAUTH_TOKEN+x}\${ANTHROPIC_API_KEY+x}\${ANTHROPIC_AUTH_TOKEN+x}" ]; then token=set; else token=unset; fi
acct1=false
if [ "\${CLAUDE_CONFIG_DIR-}" -ef "$ACCT_HOME/acct-1" ]; then acct1=true; fi
if [ "\${1:-}" = auth ]; then
  echo "dir=\${CLAUDE_CONFIG_DIR-} token=\$token \$*" >> "$ACCT_PROBES"
  if [ "\$acct1" = true ]; then
    case "\${FAKE_ACCT_MODE-}" in
      signout) echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'; exit 1 ;;
      other) echo '{"loggedIn":true,"authMethod":"console","apiProvider":"firstParty","email":"seat@example.com","orgId":"org-postflight","orgName":"Example Org"}'; exit 0 ;;
    esac
  fi
  echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"seat@example.com","orgId":"org-postflight","orgName":"Example Org"}'
  exit 0
fi
echo "dir=\${CLAUDE_CONFIG_DIR-} token=\$token" >> "$ACCT_LOG"
printf '%s\n' "\$@" >> "$ACCT_ARGV"
settings="" prev=""
for a in "\$@"; do
  [ "\$prev" != --settings ] || settings="\$a"
  prev="\$a"
done
if [ -n "\$settings" ]; then
  # What claude does with a statusLine command: runs it through a shell after
  # a message, the session's JSON on stdin.
  cmd=\$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).statusLine.command)' "\$settings")
  printf '%s' '$ACCT_STATUS_INPUT' | sh -c "\$cmd" >> "$ACCT_STATUS"
  exit 0
fi
if [ "\${FAKE_ACCT_MODE-}" != fine ] && [ "\$acct1" = true ]; then
  case "\${FAKE_ACCT_MODE-}" in signout|other) exit 1 ;; esac
  echo '$ACCT_SPENT_EVENT'
  exit 1
fi
echo '$ACCT_FINE_EVENT'
exit 0
EOF
chmod +x "$ACCT_CLI"
if command -v cygpath >/dev/null 2>&1; then
  printf '@"%s" "%s" %%*\r\n' "$(cygpath -w "$BASH")" "$(cygpath -w "$ACCT_CLI")" > "$ACCT_CLI.cmd"
fi

acct_alias="$ACCT_HOME/./acct-1"
if command -v cygpath >/dev/null 2>&1; then acct_alias="$(cygpath -w "$ACCT_HOME/acct-1")"; fi
if env -u FAKE_ACCT_MODE CLAUDE_CONFIG_DIR="$acct_alias" "$ACCT_CLI" --print >/dev/null 2>&1 \
  || ! env -u FAKE_ACCT_MODE CLAUDE_CONFIG_DIR="${acct_alias%1}2" "$ACCT_CLI" --print >/dev/null 2>&1; then
  echo "[accounts] the fake CLI must tell acct-1 ($acct_alias) from acct-2 by folder" >&2
  exit 1
fi

ACCT_CHECK="$TMP_DIR/accounts-check.cjs"
cat > "$ACCT_CHECK" <<'ACCTJS'
// One [accounts] run: node accounts-check.cjs <name> <exit> <wrapper out> <rpcs> <launches> <argv> <probes> <statusline> <home> <.mcp.json> <seed>
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), cp = require('node:child_process');
const [name, code, outFile, rpcFile, launchFile, argvFile, probeFile, statusFile, home, mcpFile, seedFile] = process.argv.slice(2);
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const lines = (file) => read(file).split('\n').filter(Boolean);
const out = read(outFile).replace(/\x1b\[[0-9;]*m/g, '');
const rpcText = read(rpcFile);
const rpcs = lines(rpcFile).map((line) => JSON.parse(line));
const leases = rpcs.filter((r) => r.tool === 'lease_account');
const reports = rpcs.filter((r) => r.tool === 'report_account_usage').map((r) => r.args);
const argv = lines(argvFile);
const reset = Number(process.env.ACCT_RESET);
const launch = (id) => `dir=${path.join(home, id)} token=unset`;
const probe = (id) => `dir=${path.join(home, id)} token=unset auth status --json`;
const want = (...texts) => texts.forEach((text) => assert.ok(out.includes(text), `expected '${text}'`));
const after = (flag) => argv[argv.indexOf(flag) + 1];
// The bash fake logs MSYS paths unchanged; Windows node needs a native path.
const native = (file) => (process.platform === 'win32' && file.startsWith('/') ? cp.execFileSync('cygpath', ['-w', file], { encoding: 'utf8' }).trim() : file);
function relaunched(state) {
  want(`[account] MOE_ACCOUNT_SIGNED_OUT account=acct-1 state=${state} - relaunching on the next account; the held task stays held.`,
    '[account] Relaunching now on the next account.', '[account] MOE_ACCOUNT_SWITCHED from=acct-1 to=acct-2');
  assert.deepEqual(lines(launchFile), [launch('acct-1'), launch('acct-2')]);
  assert.deepEqual(lines(probeFile), [probe('acct-1')], 'expected one sign-in probe of acct-1, token-free');
  assert.deepEqual(reports.filter((r) => r.signIn), [{ workerId: `qa-accounts-${name}`, accountId: 'acct-1', signIn: state }]);
}
try {
  assert.equal(code, '0', `wrapper exited with ${code}`);
  assert.ok(!out.includes('[launch-failure]'), 'an account relaunch must not take the launch-failure path');
  assert.ok(!rpcText.includes('acct-home'), 'an account directory reached the daemon');
  if (name !== 'interactive') {
    assert.ok(argv.includes('--print'), 'expected one-shot launches');
    assert.ok(!argv.includes('--mcp-config') && !argv.includes('--settings'), 'a one-shot launch takes no --mcp-config or --settings');
  }
  switch (name) {
    case 'refused': {
      want('[account] MOE_ACCOUNT_LEASED account=acct-1 usage=12.5%',
        '[account] MOE_ACCOUNT_REFUSED account=acct-1 exit=1 - relaunching on the next account; the held task stays held.',
        '[account] Relaunching now on the next account.', '[account] MOE_ACCOUNT_SWITCHED from=acct-1 to=acct-2',
        '[account] MOE_ACCOUNT_LEASED account=acct-2 usage=unknown');
      assert.deepEqual(lines(launchFile), [launch('acct-1'), launch('acct-2')]);
      assert.equal(leases.length, 2, 'expected two leases');
      assert.deepEqual(lines(probeFile), [], 'a refusal needs no sign-in probe');
      assert.deepEqual(reports, [
        { workerId: 'qa-accounts-refused', accountId: 'acct-1', refused: true,
          windows: { five_hour: { utilization: 1, resetsAt: reset, status: 'rejected' } } },
        { workerId: 'qa-accounts-refused', accountId: 'acct-2', refused: false,
          windows: { five_hour: { utilization: 0.42, resetsAt: reset, status: 'allowed' } } },
      ]);
      break;
    }
    case 'signout':
      relaunched('signed_out');
      break;
    case 'other':
      relaunched('other');
      for (const text of ['example.com', 'Example Org', 'org-postflight']) {
        assert.ok(!out.includes(text) && !rpcText.includes(text), `'${text}' from auth status --json escaped`);
      }
      break;
    case 'wait':
      want('[account] MOE_ACCOUNT_WAIT retry_in=1s next_reset=',
        ' - every signed-in account is spent; the held task stays held. (Ctrl+C to stop)', '[account] MOE_ACCOUNT_LEASED account=acct-1');
      assert.deepEqual(lines(launchFile), [launch('acct-1')]);
      assert.equal(leases.length, 2, 'expected a spent lease, then a granted one');
      break;
    case 'none':
      assert.ok(!out.includes('[account]'), 'rotation:false must print nothing');
      assert.deepEqual(lines(launchFile), ['dir= token=set'], 'an unrotated launch keeps the environment');
      assert.equal(leases.length, 1, 'expected one lease');
      assert.deepEqual(reports, [], 'nothing to report without a lease');
      break;
    case 'interactive': {
      want('[account] MOE_ACCOUNT_LEASED account=acct-1 usage=12.5%', '[account] MOE_ACCOUNT_TRUST_GRANTED account=acct-1 project=');
      assert.deepEqual(lines(launchFile), [launch('acct-1')]);
      assert.ok(!argv.includes('--print'), 'expected the TUI');
      assert.equal(fs.realpathSync(native(after('--mcp-config') || '.')), fs.realpathSync(mcpFile), 'expected --mcp-config <project>/.mcp.json');
      assert.equal(path.basename(after('--settings') || ''), 'account-settings.json', 'expected --settings with the statusline');
      assert.deepEqual(lines(statusFile), ['Opus | acct-1 | 5h 91%']);
      assert.deepEqual(reports, [{ workerId: 'qa-accounts-interactive', accountId: 'acct-1', refused: false,
        windows: { five_hour: { percent: 91.5, resetsAt: reset } } }]);
      // Claude's folder trust: under Git Bash the key is the Windows form of the project, so compare real paths.
      const project = fs.realpathSync(path.dirname(mcpFile));
      const isProject = (key) => { try { return fs.realpathSync(native(key)) === project; } catch { return false; } };
      const others = (config) => ({ ...config, projects: Object.fromEntries(Object.entries(config.projects).filter(([key]) => !isProject(key))) });
      const config = JSON.parse(read(path.join(home, 'acct-1', '.claude.json')));
      const keys = Object.keys(config.projects).filter(isProject);
      assert.ok(keys.length > 0 && keys.every((key) => config.projects[key].hasTrustDialogAccepted === true), `expected the project trusted: ${keys}`);
      assert.deepEqual(others(config), others(JSON.parse(read(seedFile))), 'only the trust key may change');
      assert.deepEqual(fs.readdirSync(path.join(home, 'acct-1')), ['.claude.json'], 'no lock or temp file left in acct-1');
      for (const text of [process.env.ACCT_SECRET, 'example.com']) {
        assert.ok(!out.includes(text) && !rpcText.includes(text), `'${text}' from .claude.json escaped`);
      }
      break;
    }
    default:
      throw new Error(`unknown run ${name}`);
  }
} catch (error) {
  console.error(out);
  console.error(`launches: ${JSON.stringify(lines(launchFile))}\nprobes: ${JSON.stringify(lines(probeFile))}\nrpcs: ${rpcText}`);
  console.error(`[accounts] ${name}: ${error.message}`);
  process.exit(1);
}
ACCTJS

# run_accounts <name> [VAR=value...]: one --no-loop qa seat holding task-resume.
run_accounts() {
  local name="$1" code
  shift
  local -a mode=(--no-loop)
  [ "$name" != interactive ] || mode+=(--interactive)
  rm -f "$ACCT_LOG" "$ACCT_ARGV" "$ACCT_PROBES" "$ACCT_STATUS" "$ACCT_RPCS"
  set +e
  env -u CLAUDE_CONFIG_DIR -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CODE_USE_VERTEX -u CLAUDE_CODE_USE_FOUNDRY \
    -u MOE_ACCOUNT_ID -u MOE_ACCOUNT_SAMPLE_FILE -u FAKE_ACCT_MODE -u FAKE_ACCOUNT_WAIT_ONCE \
    PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume \
    MOE_ACCOUNT_ROTATION=on FAKE_ACCOUNT_HOME="$ACCT_HOME" MOE_ACCOUNT_RETRY_SEC=1 MOE_DISABLE_HEARTBEAT=1 \
    CLAUDE_CODE_OAUTH_TOKEN=must-not-reach-the-child ANTHROPIC_API_KEY=must-not-reach-the-child \
    ANTHROPIC_AUTH_TOKEN=must-not-reach-the-child "$@" timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
    "$WRAPPER" \
    --project "$PROJECT_DIR" \
    --worker-id "qa-accounts-$name" \
    --role qa \
    --team Smoke \
    --no-start-daemon \
    --command "$ACCT_CLI" \
    "${mode[@]}" \
    >"$TMP_DIR/wrapper-accounts-$name.out" 2>&1
  code=$?
  set -e
  ACCT_RESET="$ACCT_RESET" ACCT_SECRET="$ACCT_SECRET" "$NODE_FOR_TEST" "$ACCT_CHECK" "$name" "$code" "$TMP_DIR/wrapper-accounts-$name.out" \
    "$ACCT_RPCS" "$ACCT_LOG" "$ACCT_ARGV" "$ACCT_PROBES" "$ACCT_STATUS" "$ACCT_HOME" "$PROJECT_DIR/.mcp.json" "$ACCT_SEED" || exit 1
}
run_accounts refused
run_accounts signout FAKE_ACCT_MODE=signout
run_accounts other FAKE_ACCT_MODE=other
run_accounts wait FAKE_ACCT_MODE=fine FAKE_ACCOUNT_WAIT_ONCE=1
run_accounts none FAKE_ACCOUNT_HOME=
# A headless (-p) seat leaves the account folders untouched.
for acct in acct-1 acct-2; do
  if [ -n "$(ls -A "$ACCT_HOME/$acct")" ]; then
    ls -A "$ACCT_HOME/$acct" >&2
    echo "[accounts] a headless seat wrote into $acct's config folder" >&2
    exit 1
  fi
done
# Without a .claude.json the interactive seat would refuse acct-1 and wait.
cp "$ACCT_SEED" "$ACCT_HOME/acct-1/.claude.json"
run_accounts interactive FAKE_ACCT_MODE=fine
rm -f "$ACCT_RPCS"
echo "[accounts] ok"

# --- Heartbeat sidecar: the CLI invocation blocks the wrapper with no moe.*
# calls of its own for the CLI's whole runtime, so a long silent step (a
# build, a test run) risks the REVIEW self-heal sweep evicting a still-alive
# session. SLOW_CLI stands in for that -- it sleeps ~5s making zero tool
# calls. With a 1s heartbeat interval the sidecar should ping several times
# DURING that window, and stop promptly once the CLI (and the wrapper) exit
# -- not leak an orphaned background process. The CLI also records the runner
# identity it was handed: a QA seat gets the wrapper's own pair, which
# moe-proxy stamps onto a claim made inside the session. ---
SLOW_CLI="$TMP_DIR/slow-cli"
cat > "$SLOW_CLI" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\${MOE_RUNNER_PROCESS_STARTED_AT-unset}" "\${MOE_RUNNER_HOST-unset}" > "$TMP_DIR/slow-runner-env"
sleep 5
exit 0
EOF
chmod +x "$SLOW_CLI"
HEARTBEAT_LOG="$PROJECT_DIR/.moe/heartbeat.log"

set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" \
  MOE_HEARTBEAT_INTERVAL_SEC=1 MOE_HEARTBEAT_MAX_DURATION_SEC=30 timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
  "$WRAPPER" \
  --project "$PROJECT_DIR" \
  --worker-id qa-heartbeat \
  --role qa \
  --team Smoke \
  --no-start-daemon \
  --command "$SLOW_CLI" \
  --no-loop \
  >"$TMP_DIR/wrapper-heartbeat.out" 2>&1
heartbeat_wrapper_code=$?
set -e
if [ "$heartbeat_wrapper_code" -ne 0 ]; then
  cat "$TMP_DIR/wrapper-heartbeat.out" >&2 || true
  echo "Heartbeat wrapper exited with $heartbeat_wrapper_code" >&2
  exit 1
fi
count_at_exit=0
if [ -f "$HEARTBEAT_LOG" ]; then
  count_at_exit=$(wc -l < "$HEARTBEAT_LOG" | tr -d ' ')
fi
if [ "$count_at_exit" -lt 2 ]; then
  cat "$TMP_DIR/wrapper-heartbeat.out" >&2 || true
  echo "Expected the heartbeat sidecar to ping at least twice during a ~5s silent CLI step; got $count_at_exit" >&2
  exit 1
fi
identity_line=$(grep -m1 '^Runner identity: processStartedAt=' "$TMP_DIR/wrapper-heartbeat.out" || true)
identity_line=${identity_line#Runner identity: processStartedAt=}
seen_identity=$(cat "$TMP_DIR/slow-runner-env" 2>/dev/null || true)
if [ -z "$identity_line" ] || [ "$seen_identity" != "${identity_line% host=*}"$'\n'"${identity_line##* host=}" ]; then
  cat "$TMP_DIR/wrapper-heartbeat.out" >&2 || true
  echo "Expected the QA CLI to get the wrapper's runner identity ($identity_line); it saw: $seen_identity" >&2
  exit 1
fi
# The wrapper process (and any background subshell it started) has already
# exited by the time the call above returns. If stop_heartbeat_sidecar didn't
# run, the subshell would keep pinging past that point -- confirm it didn't.
sleep 3
count_after_wait=0
if [ -f "$HEARTBEAT_LOG" ]; then
  count_after_wait=$(wc -l < "$HEARTBEAT_LOG" | tr -d ' ')
fi
if [ "$count_after_wait" -ne "$count_at_exit" ]; then
  echo "Heartbeat sidecar kept pinging ($count_after_wait calls) after the wrapper exited ($count_at_exit at exit) - stop_heartbeat_sidecar cleanup failed" >&2
  exit 1
fi

# --- Idle wait killed: only children of this arm's recorded wrapper are targets.
idle_project() {
  IDLE_PROJECT="$TMP_DIR/$1"
  IDLE_OUT="$TMP_DIR/$1.out"
  mkdir -p "$IDLE_PROJECT/.moe/messages"
  printf '{"id":"proj-idle","settings":{"autoCommit":false}}\n' > "$IDLE_PROJECT/.moe/project.json"
  : > "$IDLE_PROJECT/.moe/messages/chan-general.jsonl"
  printf '{"port":9876,"projectPath":"%s"}\n' "$IDLE_PROJECT" > "$IDLE_PROJECT/.moe/daemon.json"
}
idle_sleep_pid() {
  ps -A -o pid=,ppid=,comm= | awk -v parent="$idle_pid" '$2 == parent && $3 == "sleep" { print $1 }'
}
idle_fail() {
  if [ -n "${idle_pid:-}" ]; then
    idle_child="$(idle_sleep_pid)"
    [ -z "$idle_child" ] || kill -KILL "$idle_child" 2>/dev/null || true
    kill -KILL "$idle_pid" 2>/dev/null || true
    wait "$idle_pid" 2>/dev/null || echo "idle wrapper exit status: $?" >&2
  fi
  cat "$IDLE_OUT" >&2 || true
  cat "$IDLE_PROJECT/.moe/deregister.log" >&2 2>/dev/null || true
  echo "IDLE WAIT FAILED: $1" >&2
  exit 1
}
idle_wait_for_poll() {
  local want="$1" deadline=$((SECONDS + $2)) claims
  while [ "$SECONDS" -lt "$deadline" ]; do
    kill -0 "$idle_pid" 2>/dev/null || idle_fail 'wrapper exited instead of re-polling'
    claims=$(grep -c '"tool":"claim_next_task"' "$IDLE_PROJECT/.moe/evidence-rpcs.jsonl" 2>/dev/null) || claims=0
    idle_child="$(idle_sleep_pid)"
    if [ "$claims" -ge "$want" ] && [ -n "$idle_child" ]; then return 0; fi
    sleep 0.1
  done
  idle_fail "timed out waiting for poll $want"
}

# A failed diagnostic write must not turn a recovered sleep into a set -e exit.
for idle_error_fd in 1 -; do
  echo "[idle wait killed] sleep TERM/KILL survive; wrapper TERM stops (stderr=$idle_error_fd)"
  idle_project "idle-wait-$idle_error_fd"
  PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=idle MOE_DISABLE_HEARTBEAT=1 \
    "$WRAPPER" --project "$IDLE_PROJECT" --worker-id worker-idle-wait --role worker \
    --no-start-daemon --command /bin/true --loop --poll-interval 47 >"$IDLE_OUT" 2>&"$idle_error_fd" &
  idle_pid=$!
  idle_live_before="$LIVE_PIDS"
  LIVE_PIDS="$LIVE_PIDS $idle_pid"
  idle_wait_for_poll 1 "$POSTFLIGHT_TIMEOUT_SEC"
  idle_repoll_limit=15
  [ "$POSTFLIGHT_TIMEOUT_SEC" -ge 15 ] || idle_repoll_limit="$POSTFLIGHT_TIMEOUT_SEC"
  idle_claims=1
  for idle_signal in TERM KILL; do
    kill -"$idle_signal" "$idle_child" || idle_fail "could not signal sleep $idle_child"
    idle_claims=$((idle_claims + 1))
    idle_wait_for_poll "$idle_claims" "$idle_repoll_limit"
    idle_status=143
    [ "$idle_signal" != KILL ] || idle_status=137
    if [ "$idle_error_fd" != - ]; then
      grep -Eq "MOE_IDLE_WAIT_INTERRUPTED:.*sleep exited $idle_status" "$IDLE_OUT" \
        || idle_fail "missing interrupted-wait status $idle_status"
    fi
    if grep -Fq ' worker-idle-wait ' "$IDLE_PROJECT/.moe/deregister.log" 2>/dev/null; then
      idle_fail 'a killed sleep deregistered the seat'
    fi
  done
  kill -TERM "$idle_pid" || idle_fail 'could not signal wrapper'
  # Bash defers its TERM trap until its foreground child returns, as before.
  kill -TERM "$idle_child" 2>/dev/null || true
  idle_deadline=$((SECONDS + POSTFLIGHT_TIMEOUT_SEC))
  while kill -0 "$idle_pid" 2>/dev/null; do
    [ "$SECONDS" -lt "$idle_deadline" ] || idle_fail 'wrapper TERM timed out'
    sleep 0.1
  done
  idle_code=0
  wait "$idle_pid" || idle_code=$?
  idle_pid=''
  LIVE_PIDS="$idle_live_before"
  [ "$idle_code" -eq 0 ] || idle_fail "wrapper TERM exited $idle_code"
  grep -Fq 'Agent stopped.' "$IDLE_OUT" || idle_fail 'wrapper TERM missed the stop trap'
  grep -Eq ' worker-idle-wait terminal_closed$' "$IDLE_PROJECT/.moe/deregister.log" \
    || idle_fail 'wrapper TERM did not deregister terminal_closed'
done

# A separate, registered one-shot seat fails its argv probe (scenario Z's seam).
idle_project idle-unexpected
mkdir -p "$TMP_DIR/idle-cli"
cat > "$TMP_DIR/idle-cli/codex" <<'IDLE_CODEX'
#!/usr/bin/env bash
echo "error: unexpected argument '--sandbox' found" >&2
exit 2
IDLE_CODEX
chmod +x "$TMP_DIR/idle-cli/codex"
idle_code=0
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 \
  timeout "$POSTFLIGHT_TIMEOUT_SEC" "$WRAPPER" --project "$IDLE_PROJECT" \
  --worker-id worker-idle-unexpected --role worker --no-start-daemon \
  --command "$TMP_DIR/idle-cli/codex" --no-loop >"$IDLE_OUT" 2>&1 || idle_code=$?
[ "$idle_code" -eq 1 ] || idle_fail "argv refusal exited $idle_code, expected 1"
grep -Fq 'MOE_CLI_ARGV_REJECTED' "$IDLE_OUT" || idle_fail 'argv probe did not refuse'
grep -Eq ' worker-idle-unexpected unexpected_exit:1$' "$IDLE_PROJECT/.moe/deregister.log" \
  || idle_fail 'argv refusal did not deregister unexpected_exit:1'
echo '[idle wait killed] ok'

copy_reload_scripts() {
  # The fake daemon installs no guides. Reload tests use workers and the stale-offset test uses QA.
  cp -R "$ROOT_DIR/scripts" "$1/"
  mkdir -p "$1/docs/roles"
  cp "$ROOT_DIR/docs/roles/worker.md" "$ROOT_DIR/docs/roles/qa.md" "$1/docs/roles/"
}
reload_git() {
  git -C "$RELOAD_DIR/scripts" -c user.name='Moe Test' -c user.email=moe@test.local \
    -c commit.gpgsign=false -c core.autocrlf=false "$@"
}
reload_repo() {
  reload_git init -q && reload_git add -A && reload_git commit -qm base \
    || { echo 'HOT RELOAD FAILED: could not initialize wrapper repo' >&2; exit 1; }
}
reload_commit() {
  local attempt
  for attempt in 1 2 3; do
    reload_git commit -qam "$1" && return 0
    sleep 0.2
  done
  reload_fail 'could not commit wrapper edit'
}

# --- Hot reload: the wrapper re-execs itself when its own bytes change on disk
# (twin: the hot-reload arm in postflight.ps1). Two edits to a COPY -- a
# repo-launched seat reloads on every edit of the real file -- must each yield
# exactly one deregister_worker with reason wrapper_restart, then a fresh
# claim_next_task (the daemon re-registers a worker on its claim), and no
# further restart: the relaunched wrapper hashes the new bytes and must not
# thrash. The second restart announcement must come from the edited bytes.
# Until 45633c7 the sh relaunch got NO arguments and died with "Provide
# --project or --project-name": every sh seat, on its first hot reload. ---
echo "[hot reload] a changed wrapper restarts once per edit and re-registers"
RELOAD_DIR="$TMP_DIR/reload"
RELOAD_PROJECT="$RELOAD_DIR/project"
RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
mkdir -p "$RELOAD_PROJECT/.moe/messages"
# The whole scripts/ dir: the restart deregisters through the sibling moe-call.sh.
copy_reload_scripts "$RELOAD_DIR"
chmod +x "$RELOAD_WRAPPER"
reload_repo
printf '{"id":"proj-reload","name":"postflight-reload","settings":{"autoCommit":false}}\n' > "$RELOAD_PROJECT/.moe/project.json"
: > "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl"
# moe-call.sh refuses to deregister without daemon.json; the fake proxy never reads it.
printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_PROJECT" > "$RELOAD_PROJECT/.moe/daemon.json"
# c = claim_next_task, r = a wrapper_restart deregister, x = any other deregister
# (the postflight.ps1 twin maps the same). A line still mid-append is skipped.
# An optional workerId (argv[3]) counts only that worker's rows.
cat > "$TMP_DIR/reload-sequence.cjs" <<'JS'
const fs=require('fs'),file=process.argv[2],worker=process.argv[3];
const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
const rows=text.split('\n').flatMap(l=>{try{return [JSON.parse(l)];}catch(e){return [];}})
  .filter(r=>worker===undefined||(r.args&&r.args.workerId===worker));
process.stdout.write(rows.map(r=>r.tool==='claim_next_task'?'c':r.tool!=='deregister_worker'?'':
  r.args&&r.args.reason==='wrapper_restart'?'r':'x').join(''));
JS
reload_seq() { "$NODE_FOR_TEST" "$TMP_DIR/reload-sequence.cjs" "$RELOAD_PROJECT/.moe/evidence-rpcs.jsonl" 2>/dev/null || true; }
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=idle MOE_DISABLE_HEARTBEAT=1 \
  "$RELOAD_WRAPPER" \
  --project "$RELOAD_PROJECT" \
  --worker-id worker-reload \
  --role worker \
  --no-start-daemon \
  --command /bin/true \
  --loop \
  --poll-interval 1 \
  >"$TMP_DIR/wrapper-reload.out" 2>&1 &
reload_pid=$!
# The EXIT trap kills LIVE_PIDS: an abort below must not leave a looping wrapper.
reload_live_before="$LIVE_PIDS"
LIVE_PIDS="$LIVE_PIDS $reload_pid"
reload_fail() {
  kill -KILL "$reload_pid" 2>/dev/null || true
  cat "$TMP_DIR/wrapper-reload.out" >&2 || true
  cat "$RELOAD_PROJECT/.moe/deregister.log" >&2 2>/dev/null || true
  echo "HOT RELOAD FAILED: $1 (RPC sequence '$(reload_seq)')" >&2
  exit 1
}
# reload_wait EDITS REGEX -- poll until the sequence matches REGEX. Fails at once
# on a deregister with another reason (the hand-over took an exit path), on more
# restarts than edits (thrash), or on a wrapper that is gone.
reload_wait() {
  local edits="$1" want="$2" deadline=$((SECONDS + POSTFLIGHT_TIMEOUT_SEC)) seq restarts
  while [ "$SECONDS" -lt "$deadline" ]; do
    seq="$(reload_seq)"
    restarts="${seq//[!r]/}"
    case "$seq" in *x*) reload_fail "a deregister other than wrapper_restart" ;; esac
    [ "${#restarts}" -le "$edits" ] || reload_fail "a restart with no edit behind it"
    if [[ $seq =~ $want ]]; then return 0; fi
    kill -0 "$reload_pid" 2>/dev/null || reload_fail "the wrapper exited"
    sleep 0.5
  done
  reload_fail "timed out after ${POSTFLIGHT_TIMEOUT_SEC}s waiting for $want"
}
reload_wait 0 '^c'
# Edit 1 rewrites the restart announcement, which the SECOND restart prints from
# the reloaded bytes. The running bash parsed the whole loop already, and the
# restart deregisters before it execs, so the exec reads the finished write.
"$NODE_FOR_TEST" -e 'const fs=require("fs"),f=process.argv[1],a="restarting to load it\"",t=fs.readFileSync(f,"utf8");
if(t.split(a).length!==2)process.exit(3);fs.writeFileSync(f,t.replace(a,"restarting to load it (edit 1 loaded)\""));' "$RELOAD_WRAPPER" \
  || reload_fail "the restart announcement is missing from the wrapper"
reload_commit 'edit 1'
reload_wait 1 '^c+rcc'
printf '# reload 2\n' >> "$RELOAD_WRAPPER"
reload_commit 'edit 2'
reload_wait 2 '^c+rc{2,}rcc'
reload_final="$(reload_seq)"
kill -KILL "$reload_pid" 2>/dev/null || true
wait "$reload_pid" 2>/dev/null || true
LIVE_PIDS="$reload_live_before"
reload_want='^c+rc{2,}rc{2,}$'
[[ $reload_final =~ $reload_want ]] \
  || reload_fail "expected claims, then exactly two wrapper_restart deregisters each followed by claims"
grep -Fq 'restarting to load it (edit 1 loaded)' "$TMP_DIR/wrapper-reload.out" \
  || reload_fail "the second restart did not run the edited bytes"
echo "[hot reload] ok: 2 restarts, each re-registered, none without an edit"

# --- Hot reload hold (task-f81c85ac; twin in postflight.ps1). The reload's
# wrapper_restart deregister no longer releases the seat's task: the daemon
# holds it for the relaunch (task-4ddbfb31), and FAKE_CLAIM_MODE=reload-hold
# models that hold for two seats sharing one fake. worker-reload claims
# task-postflight, then reloads on one committed edit. Its re-exec'd process
# must get the same task back (alreadyAssigned) and resume it with a fresh
# resume counter. worker-peer polls the same fake from an unedited copy, so it
# never reloads; it must never be handed the task, and nothing is released. A
# fake that releases on wrapper_restart fails at (b) or (c). Only the two
# recorded wrapper PIDs are ever killed. ---
echo "[hot reload hold] a reloading seat keeps its task and resumes it; a polling peer never gets it"
RELOAD_DIR="$TMP_DIR/reload-hold"
RELOAD_PROJECT="$RELOAD_DIR/project"
RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
HOLD_PEER_WRAPPER="$TMP_DIR/reload-hold-peer/scripts/moe-agent.sh"
HOLD_PEER_OUT="$TMP_DIR/wrapper-reload-peer.out"
HOLD_ANSWERS="$RELOAD_PROJECT/.moe/claim-answers.jsonl"
HOLD_LAUNCHES="$TMP_DIR/reload-hold-launches.txt"
HOLD_CLI="$TMP_DIR/reload-hold-cli"
mkdir -p "$RELOAD_PROJECT/.moe/messages" "$TMP_DIR/reload-hold-peer"
copy_reload_scripts "$RELOAD_DIR"
copy_reload_scripts "$TMP_DIR/reload-hold-peer"
chmod +x "$RELOAD_WRAPPER" "$HOLD_PEER_WRAPPER"
reload_repo
printf '{"id":"proj-reload","name":"postflight-reload","settings":{"autoCommit":false}}\n' > "$RELOAD_PROJECT/.moe/project.json"
: > "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_PROJECT" > "$RELOAD_PROJECT/.moe/daemon.json"
write_task_record "$RELOAD_PROJECT" '[]' WORKING
cat > "$HOLD_CLI" <<EOF
#!/usr/bin/env bash
{ printf '%s\n' "\$@"; printf -- '--- launch ---\n'; } >> "$HOLD_LAUNCHES"
exit 0
EOF
chmod +x "$HOLD_CLI"
# One worker's claim answers from claim-answers.jsonl, space-separated.
cat > "$TMP_DIR/reload-hold-answers.cjs" <<'JS'
const fs=require('fs'),[file,worker]=process.argv.slice(2);
const text=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
const rows=text.split('\n').flatMap(l=>{try{return [JSON.parse(l)];}catch(e){return [];}});
process.stdout.write(rows.filter(r=>r.workerId===worker).map(r=>r.answer).join(' '));
JS
hold_seq() { "$NODE_FOR_TEST" "$TMP_DIR/reload-sequence.cjs" "$RELOAD_PROJECT/.moe/evidence-rpcs.jsonl" "$1" 2>/dev/null || true; }
hold_answers() { "$NODE_FOR_TEST" "$TMP_DIR/reload-hold-answers.cjs" "$HOLD_ANSWERS" "$1" 2>/dev/null || true; }
hold_launches() { if [ -f "$HOLD_LAUNCHES" ]; then grep -c -- '^--- launch ---$' "$HOLD_LAUNCHES" || true; else echo 0; fi; }
hold_peer_pid=""
hold_fail() {
  [ -z "$hold_peer_pid" ] || kill -KILL "$hold_peer_pid" 2>/dev/null || true
  cat "$HOLD_PEER_OUT" >&2 2>/dev/null || true
  cat "$HOLD_ANSWERS" >&2 2>/dev/null || true
  reload_fail "[hot reload hold] $1 (worker-reload '$(hold_seq worker-reload)', worker-peer '$(hold_seq worker-peer)')"
}
# (b) and (c) on every poll, so a wrong answer fails at once and by name.
hold_check_answers() {
  local mine peer
  mine="$(hold_answers worker-reload)"; peer="$(hold_answers worker-peer)"
  [ -z "$mine" ] || [[ $mine =~ ^claimed( resumed)*$ ]] \
    || hold_fail "(b) worker-reload's answers must be claimed, then only resumed: '$mine'"
  [ -z "$peer" ] || [[ $peer =~ ^none( none)*$ ]] \
    || hold_fail "(c) worker-peer was handed the held task: '$peer'"
}
# hold_until WHAT CHECK -- poll the CHECK function, bounded; a dead seat fails.
hold_until() {
  local deadline=$((SECONDS + POSTFLIGHT_TIMEOUT_SEC))
  while [ "$SECONDS" -lt "$deadline" ]; do
    hold_check_answers
    if "$2"; then return 0; fi
    kill -0 "$reload_pid" 2>/dev/null || hold_fail "worker-reload exited while waiting for $1"
    [ -z "$hold_peer_pid" ] || kill -0 "$hold_peer_pid" 2>/dev/null || hold_fail "worker-peer exited while waiting for $1"
    sleep 0.5
  done
  hold_fail "timed out after ${POSTFLIGHT_TIMEOUT_SEC}s waiting for $1"
}
hold_claimed() { grep -Fq '{"workerId":"worker-reload","answer":"claimed"}' "$HOLD_ANSWERS" 2>/dev/null; }
hold_resumed_once() { [ "$(hold_launches)" -ge 2 ]; }
# The launch and peer-claim counts are marked once the restart is seen, so a
# later count is a launch and a peer claim after the reload deregister.
hold_launch_mark=""; hold_peer_mark=""
hold_after_reload() {
  local seq restarts peer
  seq="$(hold_seq worker-reload)"
  case "$seq" in *x*) hold_fail "(a) worker-reload deregistered with a reason other than wrapper_restart" ;; esac
  restarts="${seq//[!r]/}"
  [ "${#restarts}" -le 1 ] || hold_fail "(a) worker-reload restarted more than once for one edit"
  [ -n "$restarts" ] || return 1
  peer="$(hold_seq worker-peer)"; peer="${peer//[!c]/}"
  if [ -z "$hold_launch_mark" ]; then hold_launch_mark="$(hold_launches)"; hold_peer_mark="${#peer}"; fi
  [[ $seq =~ ^c+rc+$ ]] && [ "$(hold_launches)" -gt "$hold_launch_mark" ] && [ "${#peer}" -gt "$hold_peer_mark" ]
}
reload_live_before="$LIVE_PIDS"
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=reload-hold MOE_DISABLE_HEARTBEAT=1 \
  MOE_RESUME_MAX_ATTEMPTS=50 "$RELOAD_WRAPPER" --project "$RELOAD_PROJECT" --worker-id worker-reload --role worker \
  --no-start-daemon --command "$HOLD_CLI" --loop --poll-interval 1 >"$TMP_DIR/wrapper-reload.out" 2>&1 &
reload_pid=$!
LIVE_PIDS="$LIVE_PIDS $reload_pid"
hold_until "worker-reload's first claim" hold_claimed
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=reload-hold MOE_DISABLE_HEARTBEAT=1 \
  MOE_RESUME_MAX_ATTEMPTS=50 "$HOLD_PEER_WRAPPER" --project "$RELOAD_PROJECT" --worker-id worker-peer --role worker \
  --no-start-daemon --command /bin/true --loop --poll-interval 1 >"$HOLD_PEER_OUT" 2>&1 &
hold_peer_pid=$!
LIVE_PIDS="$LIVE_PIDS $hold_peer_pid"
# Two launches: the claim's and one resume, so the pre-reload counter is past 1.
hold_until "two launches before the edit" hold_resumed_once
printf '# reload hold\n' >> "$RELOAD_WRAPPER"
reload_commit 'reload hold edit'
hold_until "a resume after the restart and a peer claim after it" hold_after_reload
kill -KILL "$reload_pid" "$hold_peer_pid" 2>/dev/null || true
wait "$reload_pid" "$hold_peer_pid" 2>/dev/null || true
LIVE_PIDS="$reload_live_before"
# A fake RPC the kill orphaned still finishes; wait (bounded) until every
# worker-reload claim has its answer row.
hold_settle=$((SECONDS + 10))
while :; do
  hold_final="$(hold_seq worker-reload)"; hold_claims="${hold_final//[!c]/}"
  read -r -a hold_words <<< "$(hold_answers worker-reload)" || true
  [ "${#hold_words[@]}" -ne "${#hold_claims}" ] && [ "$SECONDS" -lt "$hold_settle" ] || break
  sleep 0.2
done
hold_check_answers
[[ $hold_final =~ ^c+rc+$ ]] || hold_fail "(a) expected claims, one wrapper_restart deregister, then claims"
[[ $(reload_seq) != *x* ]] && [ "$(reload_seq | tr -cd r)" = r ] \
  || hold_fail "(a) the RPC log must hold exactly one deregister, worker-reload's wrapper_restart"
[ "${#hold_words[@]}" = "${#hold_claims}" ] \
  || hold_fail "(b) ${#hold_words[@]} claim answers for ${#hold_claims} worker-reload claims"
hold_peer_final="$(hold_seq worker-peer)"
[[ $hold_peer_final =~ ^c+$ ]] && [[ $(hold_answers worker-peer) =~ ^none( none)*$ ]] \
  || hold_fail "(c) worker-peer must only claim, and every answer must be none"
if grep -Fq '"tool":"release_task"' "$RELOAD_PROJECT/.moe/evidence-rpcs.jsonl"; then hold_fail '(c) a seat called release_task'; fi
hold_resume_line='[resume] worker-reload already holds task-postflight (WORKING) from a previous session (attempt 1/'
sed "s/$(printf '\033')\[[0-9;]*m//g" "$TMP_DIR/wrapper-reload.out" \
  | awk -v want="$hold_resume_line" '/restarting to load it/{seen=1} seen && index($0, want){found=1} END{exit !found}' \
  || hold_fail "(d) no fresh '[resume] ... (attempt 1/' line after the restart"
awk '$0 == "--- launch ---" {last=block; block=""; next} {block=block $0 "\n"} END{printf "%s", last}' "$HOLD_LAUNCHES" \
  | grep -Fq 'RESUME: you are workerId worker-reload and you already claimed task task-postflight' \
  || hold_fail "(e) the last launch does not carry the RESUME prompt for task-postflight"
echo "[hot reload hold] ok: worker-reload resumed task-postflight after its restart (sequence $hold_final), worker-peer claimed ${#hold_peer_final} times and got none"

# --- Hot reload refused (twin: the refused-reload arm in postflight.ps1). Seats
# launched from the shared checkout reload every edit of the real file, and a
# half-applied edit used to make each of them deregister and exec bytes bash
# could not parse. An unparseable change must log one refusal and keep the seat
# registered on its current bytes; the next parseable change reloads once. The
# helpers above resolve RELOAD_PROJECT and reload_pid at call time, so they are
# re-pointed at a fresh copy. Edits are short APPENDS: a whole-file rewrite can
# be hashed half-written and log a second refusal. ---
echo "[hot reload refused] an unparseable change is refused once and the seat stays registered"
RELOAD_DIR="$TMP_DIR/reload-refused"
RELOAD_PROJECT="$RELOAD_DIR/project"
RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
mkdir -p "$RELOAD_PROJECT/.moe/messages"
copy_reload_scripts "$RELOAD_DIR"
chmod +x "$RELOAD_WRAPPER"
reload_repo
printf '{"id":"proj-reload","name":"postflight-reload","settings":{"autoCommit":false}}\n' > "$RELOAD_PROJECT/.moe/project.json"
: > "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_PROJECT" > "$RELOAD_PROJECT/.moe/daemon.json"
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=idle MOE_DISABLE_HEARTBEAT=1 \
  "$RELOAD_WRAPPER" \
  --project "$RELOAD_PROJECT" \
  --worker-id worker-reload-refused \
  --role worker \
  --no-start-daemon \
  --command /bin/true \
  --loop \
  --poll-interval 1 \
  >"$TMP_DIR/wrapper-reload.out" 2>&1 &
reload_pid=$!
reload_live_before="$LIVE_PIDS"
LIVE_PIDS="$LIVE_PIDS $reload_pid"
reload_wait 0 '^c'
reload_claims="$(reload_seq)"
reload_claims="${reload_claims//[!c]/}"
# An open `if` at the end: bash -n fails with "unexpected end of file".
printf 'if true; then :\n' >> "$RELOAD_WRAPPER"
reload_commit 'unparseable edit'
# Three more claims mean at least two loop tops hashed the refused bytes; with
# EDITS=0 a wrapper_restart fails at once, and a dead seat fails too.
reload_wait 0 "^c{$((${#reload_claims} + 3)),}\$"
# Closing it makes the tail parse; it would only run after the main loop ends.
printf 'fi\n' >> "$RELOAD_WRAPPER"
reload_commit 'parseable edit'
reload_wait 1 '^c+rc'
reload_final="$(reload_seq)"
kill -KILL "$reload_pid" 2>/dev/null || true
wait "$reload_pid" 2>/dev/null || true
LIVE_PIDS="$reload_live_before"
[[ $reload_final =~ ^c+rc+$ ]] \
  || reload_fail "a refused edit must not deregister; the next parseable edit reloads once"
reload_refusals="$(grep -c 'MOE_WRAPPER_RELOAD_REFUSED' "$TMP_DIR/wrapper-reload.out" || true)"
[ "$reload_refusals" = 1 ] || reload_fail "one refusal line per refused hash, got $reload_refusals"
# bash prefixes its own message with the script path: the reason is bash -n's.
grep -Eq 'MOE_WRAPPER_RELOAD_REFUSED: wrapper source changed on disk but does not parse; staying on the current bytes until it changes again: .*moe-agent\.sh' "$TMP_DIR/wrapper-reload.out" \
  || reload_fail "the refusal line must carry bash -n's reason"
reload_restarts="$(grep -c 'restarting to load it' "$TMP_DIR/wrapper-reload.out" || true)"
[ "$reload_restarts" = 1 ] || reload_fail "expected one restart announcement, got $reload_restarts"
echo "[hot reload refused] ok: refused once, stayed registered, reloaded on the next parseable edit"

# --- Hot reload deferred / unverifiable (twins in postflight.ps1). The same
# live-seat assertions cover dirty tracked bytes and a copy outside any repo.
for reload_mode in deferred unverifiable; do
  echo "[hot reload $reload_mode] changed bytes keep serving until verified committed"
  RELOAD_DIR="$TMP_DIR/reload-$reload_mode"
  RELOAD_PROJECT="$RELOAD_DIR/project"
  RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
  mkdir -p "$RELOAD_PROJECT/.moe/messages"
  copy_reload_scripts "$RELOAD_DIR"
  chmod +x "$RELOAD_WRAPPER"
  if [ "$reload_mode" = deferred ]; then reload_repo; fi
  printf '{"id":"proj-reload","name":"postflight-reload","settings":{"autoCommit":false}}\n' > "$RELOAD_PROJECT/.moe/project.json"
  : > "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl"
  printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_PROJECT" > "$RELOAD_PROJECT/.moe/daemon.json"
  PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=idle MOE_DISABLE_HEARTBEAT=1 \
    GIT_CEILING_DIRECTORIES="$RELOAD_DIR" "$RELOAD_WRAPPER" --project "$RELOAD_PROJECT" \
    --worker-id "worker-reload-$reload_mode" --role worker --no-start-daemon --command /bin/true --loop --poll-interval 1 \
    >"$TMP_DIR/wrapper-reload.out" 2>&1 &
  reload_pid=$!
  reload_live_before="$LIVE_PIDS"
  LIVE_PIDS="$LIVE_PIDS $reload_pid"
  reload_wait 0 '^c'
  reload_edits=1
  if [ "$reload_mode" = deferred ]; then reload_edits=2; fi
  for ((reload_edit=1; reload_edit<=reload_edits; reload_edit++)); do
    reload_claims="$(reload_seq)"
    printf '# deferred edit %s\n' "$reload_edit" >> "$RELOAD_WRAPPER"
    reload_wait 0 "^c{$((${#reload_claims} + 3)),}\$"
  done
  if [ "$reload_mode" = deferred ]; then
    reload_commit 'deferred edits'
    reload_wait 1 '^c+rc{2,}$'
  fi
  reload_final="$(reload_seq)"
  kill -KILL "$reload_pid" 2>/dev/null || true
  wait "$reload_pid" 2>/dev/null || true
  LIVE_PIDS="$reload_live_before"
  reload_deferrals="$(grep -c 'MOE_WRAPPER_RELOAD_DEFERRED' "$TMP_DIR/wrapper-reload.out" || true)"
  reload_restarts="$(grep -c 'restarting to load it' "$TMP_DIR/wrapper-reload.out" || true)"
  [ "$reload_deferrals" = "$reload_edits" ] || reload_fail "expected $reload_edits deferrals, got $reload_deferrals"
  if [ "$reload_mode" = deferred ]; then
    [[ $reload_final =~ ^c+rc{2,}$ ]] || reload_fail 'expected one restart after committing deferred bytes'
    [ "$reload_restarts" = 1 ] || reload_fail 'expected one restart announcement'
    [ "$(grep -c 'MOE_WRAPPER_RELOAD_DEFERRED: wrapper has uncommitted edits' "$TMP_DIR/wrapper-reload.out" || true)" = 2 ] \
      || reload_fail 'expected two uncommitted-edit reasons'
    if grep -q 'cannot confirm' "$TMP_DIR/wrapper-reload.out"; then reload_fail 'unexpected git failure'; fi
  else
    [[ $reload_final =~ ^c+$ ]] || reload_fail 'unverifiable bytes must not deregister'
    [ "$reload_restarts" = 0 ] || reload_fail 'unverifiable bytes must not restart'
    grep -Fq 'MOE_WRAPPER_RELOAD_DEFERRED: cannot confirm the wrapper bytes are committed' "$TMP_DIR/wrapper-reload.out" \
      || reload_fail 'expected git failure reason'
  fi
  echo "[hot reload $reload_mode] ok: $reload_edits deferrals, $reload_restarts restarts"
done

# --- Hot reload follow (WT-13 §6.2; twin in postflight.ps1). The project is the
# wrapper's own checkout, on moe/control. A wrapper change committed to main only
# (plumbing: neither HEAD nor the file moves) is followed at the next loop top,
# BEFORE the hash check, so the file on disk is HEAD's blob and the seat restarts
# once, with no MOE_WRAPPER_RELOAD_DEFERRED line.
echo "[hot reload follow] a wrapper change landed on main is followed, then reloaded"
RELOAD_DIR="$TMP_DIR/reload-follow"
RELOAD_PROJECT="$RELOAD_DIR"
RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
mkdir -p "$RELOAD_DIR/.moe/messages"
copy_reload_scripts "$RELOAD_DIR"
chmod +x "$RELOAD_WRAPPER"
printf '.moe/\n.mcp.json\nlogs/\n.claude/\n' > "$RELOAD_DIR/.gitignore"
printf '{"id":"proj-reload","name":"postflight-reload","settings":{"autoCommit":false}}\n' > "$RELOAD_DIR/.moe/project.json"
: > "$RELOAD_DIR/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_DIR" > "$RELOAD_DIR/.moe/daemon.json"
follow_git() {
  git -C "$RELOAD_DIR" -c user.name='Moe Test' -c user.email=moe@test.local -c commit.gpgsign=false -c core.autocrlf=false "$@"
}
{ follow_git init -q && follow_git symbolic-ref HEAD refs/heads/main && follow_git add -A && follow_git commit -qm base \
    && follow_git switch -q -c moe/control; } || { echo 'HOT RELOAD FAILED: could not initialize the follow repo' >&2; exit 1; }
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=idle MOE_DISABLE_HEARTBEAT=1 \
  "$RELOAD_WRAPPER" --project "$RELOAD_DIR" --worker-id worker-reload-follow --role worker --no-start-daemon \
  --command /bin/true --loop --poll-interval 1 >"$TMP_DIR/wrapper-reload.out" 2>&1 &
reload_pid=$!
reload_live_before="$LIVE_PIDS"
LIVE_PIDS="$LIVE_PIDS $reload_pid"
reload_wait 0 '^c'
reload_fmode="$(follow_git ls-files -s scripts/moe-agent.sh | cut -d' ' -f1)"
reload_idx="$TMP_DIR/reload-follow.index"
reload_blob="$({ cat "$RELOAD_WRAPPER"; printf '# landed on main\n'; } | follow_git hash-object -w --stdin)" \
  && GIT_INDEX_FILE="$reload_idx" follow_git read-tree HEAD \
  && GIT_INDEX_FILE="$reload_idx" follow_git update-index --cacheinfo "$reload_fmode,$reload_blob,scripts/moe-agent.sh" \
  && reload_tree="$(GIT_INDEX_FILE="$reload_idx" follow_git write-tree)" \
  && reload_main="$(follow_git commit-tree "$reload_tree" -p HEAD -m 'land a wrapper change on main')" \
  && follow_git update-ref refs/heads/main "$reload_main" \
  || reload_fail 'could not land the wrapper change on main'
reload_wait 1 '^c+rc'
reload_final="$(reload_seq)"
kill -KILL "$reload_pid" 2>/dev/null || true
wait "$reload_pid" 2>/dev/null || true
LIVE_PIDS="$reload_live_before"
grep -Eq "MOE_CONTROL_ADVANCED [0-9a-f]{40}\.\.$reload_main\$" "$TMP_DIR/wrapper-reload.out" \
  || reload_fail 'no MOE_CONTROL_ADVANCED line naming the landed commit'
if grep -q 'MOE_WRAPPER_RELOAD_DEFERRED' "$TMP_DIR/wrapper-reload.out"; then reload_fail 'the followed bytes were deferred'; fi
[ "$(grep -c 'restarting to load it' "$TMP_DIR/wrapper-reload.out" || true)" = 1 ] || reload_fail 'expected one restart announcement'
[ "$(follow_git rev-parse HEAD)" = "$reload_main" ] && [ "$(follow_git symbolic-ref HEAD)" = refs/heads/moe/control ] \
  && follow_git diff --quiet HEAD -- scripts/moe-agent.sh || reload_fail 'the control checkout is not on moe/control at main with the wrapper equal to HEAD'
echo "[hot reload follow] ok: followed $reload_main, restarted once, no deferral (sequence $reload_final)"

# --- Hot reload race (task-69c02444; twin in postflight.ps1). A restart loads
# the bytes it verified as committed. The fake proxy rewrites the wrapper inside
# the restart's own deregister (FAKE_RELOAD_RACE_SRC/_DST): after the check and
# before the load. The seat restarts on the committed bytes (a private
# moe-wrapper-pin.* copy) and reloads the racing write only once it is committed,
# again from a copy. Committed bytes that no longer name the MOE_WRAPPER_SOURCE
# hand-over (a revert) reload from the checkout path, and no copy is left behind.
echo "[hot reload race] a write after the committed check is never loaded"
RELOAD_DIR="$TMP_DIR/reload-race"
RELOAD_PROJECT="$RELOAD_DIR/project"
RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
RACE_TMP="$RELOAD_DIR/tmp"
RACE_SRC="$RELOAD_DIR/race.src"
mkdir -p "$RELOAD_PROJECT/.moe/messages" "$RACE_TMP"
copy_reload_scripts "$RELOAD_DIR"
chmod +x "$RELOAD_WRAPPER"
reload_repo
printf '{"id":"proj-reload","name":"postflight-reload","settings":{"autoCommit":false}}\n' > "$RELOAD_PROJECT/.moe/project.json"
: > "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_PROJECT" > "$RELOAD_PROJECT/.moe/daemon.json"
# Edit A appends '# race A'; race.src is edit A with a marked idle line.
"$NODE_FOR_TEST" -e 'const fs=require("fs"),[f,o]=process.argv.slice(1),a="Agent idle, checking for tasks in",t=fs.readFileSync(f,"utf8")+"# race A\n";
if(t.split(a).length!==2)process.exit(3);fs.writeFileSync(o,t.replace(a,"MOE_TEST_RACE_LOADED from ${BASH_SOURCE[0]}, checking for tasks in"));' \
  "$RELOAD_WRAPPER" "$RACE_SRC" || { echo 'HOT RELOAD FAILED: the idle line is not in the wrapper exactly once' >&2; exit 1; }
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=idle MOE_DISABLE_HEARTBEAT=1 \
  TMPDIR="$RACE_TMP" FAKE_RELOAD_RACE_SRC="$RACE_SRC" FAKE_RELOAD_RACE_DST="$RELOAD_WRAPPER" \
  "$RELOAD_WRAPPER" --project "$RELOAD_PROJECT" --worker-id worker-reload-race --role worker --no-start-daemon \
  --command /bin/true --loop --poll-interval 1 >"$TMP_DIR/wrapper-reload.out" 2>&1 &
reload_pid=$!
reload_live_before="$LIVE_PIDS"
LIVE_PIDS="$LIVE_PIDS $reload_pid"
reload_wait 0 '^c'
printf '# race A\n' >> "$RELOAD_WRAPPER"
reload_commit 'race A'
reload_wait 1 '^c+rc{3,}$'
[ ! -e "$RACE_SRC" ] || reload_fail 'the restart deregister did not write the racing bytes'
grep -Fq MOE_TEST_RACE_LOADED "$RELOAD_WRAPPER" || reload_fail 'the racing bytes are not on disk'
race_rc=0
reload_git diff --quiet -- moe-agent.sh || race_rc=$?
[ "$race_rc" = 1 ] || reload_fail "the racing bytes must stay uncommitted (git diff exited $race_rc)"
if grep -Fq MOE_TEST_RACE_LOADED "$TMP_DIR/wrapper-reload.out"; then
  reload_fail 'the restart loaded bytes written after the committed check'
fi
# Committed, the racing bytes reload once, from a private copy.
reload_commit 'race write'
reload_wait 2 '^c+rc+rc{3,}$'
grep -Eq 'MOE_TEST_RACE_LOADED from .*/moe-wrapper-pin\.[^/]+/moe-agent\.sh,' "$TMP_DIR/wrapper-reload.out" \
  || reload_fail 'the committed racing bytes did not run from a moe-wrapper-pin copy'
[ -z "$(find "$RACE_TMP" -maxdepth 1 -name 'moe-wrapper-pin.*' -print)" ] || reload_fail 'the running copy did not delete itself once loaded'
# Bytes without the hand-over would resolve their helpers beside a copy.
"$NODE_FOR_TEST" -e 'const fs=require("fs"),f=process.argv[1],t=fs.readFileSync(f,"utf8").split("MOE_WRAPPER_SOURCE");
if(t.length<2)process.exit(3);fs.writeFileSync(f,t.join("MOE_WRAPPER_ORIGIN"));' "$RELOAD_WRAPPER" \
  || reload_fail 'the wrapper does not name MOE_WRAPPER_SOURCE'
reload_commit 'drop hand-over'
reload_wait 3 '^c+rc+rc+rc{3,}$'
reload_final="$(reload_seq)"
kill -KILL "$reload_pid" 2>/dev/null || true
wait "$reload_pid" 2>/dev/null || true
LIVE_PIDS="$reload_live_before"
grep -Fq "MOE_TEST_RACE_LOADED from $RELOAD_WRAPPER," "$TMP_DIR/wrapper-reload.out" \
  || reload_fail 'bytes without the hand-over did not reload from the checkout path'
race_left="$(find "$RACE_TMP" -maxdepth 1 -name 'moe-wrapper-pin.*' -print)"
[ -z "$race_left" ] || reload_fail "private copies left behind: $race_left"
echo "[hot reload race] ok: restarted on the committed bytes, loaded the racing write from a copy once committed (sequence $reload_final)"

# --- Stale offset: bash parses incrementally, so the loop and its own tail
# must be one group. No ps1 twin: PowerShell parses the whole file up front.
echo "[stale offset] a single-shot seat keeps its own tail after an in-place edit"
RELOAD_DIR="$TMP_DIR/stale-offset"
RELOAD_PROJECT="$RELOAD_DIR/project"
RELOAD_WRAPPER="$RELOAD_DIR/scripts/moe-agent.sh"
mkdir -p "$RELOAD_PROJECT/.moe/messages"
copy_reload_scripts "$RELOAD_DIR"
chmod +x "$RELOAD_WRAPPER"
reload_repo
printf '{"id":"proj-stale-offset","name":"postflight-stale-offset","settings":{"autoCommit":false}}\n' > "$RELOAD_PROJECT/.moe/project.json"
: > "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$RELOAD_PROJECT" > "$RELOAD_PROJECT/.moe/daemon.json"
cat > "$TMP_DIR/stale-offset.cjs" <<'JS'
const fs = require('fs');
const [wrapper, marker] = process.argv.slice(2);
const inode = fs.statSync(wrapper).ino;
const source = fs.readFileSync(wrapper, 'utf8');
const afterShebang = source.indexOf('\n') + 1;
fs.writeFileSync(wrapper, source.slice(0, afterShebang) + '#\n' + source.slice(afterShebang)
  + '\necho MOE_TEST_FOREIGN_TAIL_RAN; exit 97\n');
if (fs.statSync(wrapper).ino !== inode) throw new Error('wrapper edit replaced the inode');
fs.writeFileSync(marker, 'same-inode edit landed\n');
JS
cat > "$TMP_DIR/stale-offset-cli" <<EOF
#!/usr/bin/env bash
exec "$NODE_FOR_TEST" "$TMP_DIR/stale-offset.cjs" "$RELOAD_WRAPPER" "$TMP_DIR/stale-offset-edited"
EOF
chmod +x "$TMP_DIR/stale-offset-cli"
set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume MOE_DISABLE_HEARTBEAT=1 \
  timeout "${POSTFLIGHT_TIMEOUT_SEC}s" "$RELOAD_WRAPPER" --project "$RELOAD_PROJECT" \
  --worker-id qa-stale-offset --role qa --no-start-daemon --command "$TMP_DIR/stale-offset-cli" --no-loop --poll-interval 0 \
  > "$TMP_DIR/wrapper-stale-offset.out" 2>&1
stale_offset_code=$?
reload_git diff --quiet -- moe-agent.sh
stale_offset_diff=$?
set -e
stale_offset_fail() {
  cat "$TMP_DIR/wrapper-stale-offset.out" >&2 || true
  echo "STALE OFFSET FAILED: $1" >&2
  exit 1
}
[ -f "$TMP_DIR/stale-offset-edited" ] || stale_offset_fail 'same-inode edit marker missing'
grep -Fq MOE_TEST_FOREIGN_TAIL_RAN "$RELOAD_WRAPPER" || stale_offset_fail 'edit did not land'
[ "$stale_offset_diff" -eq 1 ] || stale_offset_fail "expected uncommitted edit, got diff exit $stale_offset_diff"
[ "$stale_offset_code" -eq 0 ] || stale_offset_fail "seat exited $stale_offset_code instead of 0"
if grep -Eq 'command not found|syntax error|MOE_TEST_FOREIGN_TAIL_RAN' "$TMP_DIR/wrapper-stale-offset.out"; then
  stale_offset_fail 'seat read foreign bytes after its loop'
fi
grep -Fq 'qa session ended: task=task-resume (CLI exit=0)' "$RELOAD_PROJECT/.moe/messages/chan-general.jsonl" \
  || stale_offset_fail 'post-flight line missing'
if grep -Fq 'restarting to load it' "$TMP_DIR/wrapper-stale-offset.out"; then
  stale_offset_fail 'seat restarted on uncommitted bytes'
fi
echo "[stale offset] ok: same-inode edit, own tail and exit 0, post-flight posted"

# --- Quality gate (settings.qualityGate): the post-flight runs the configured
# command before auto-commit. Failing gate => no commit, PUSH-BLOCKED chat
# message; passing gate => commit lands; MOE_DISABLE_QUALITY_GATE=1 => gate
# skipped even when the command would fail. Requires git in PATH. ---
if command -v git >/dev/null 2>&1; then
  make_gate_project() {
    # $1 = dir, $2 = qualityGate command (raw string, JSON-escaped here)
    local dir="$1" gate_cmd="$2"
    mkdir -p "$dir/.moe/messages" "$dir/.moe/tasks"
    "$NODE_FOR_TEST" -e 'const [d,g]=process.argv.slice(1);require("fs").writeFileSync(d, JSON.stringify({id:"proj-gate",name:"postflight-gate",settings:{qualityGate:g}})+"\n");' \
      "$dir/.moe/project.json" "$gate_cmd"
    # The task record the post-flight reads to derive its commit pathspec. Its
    # FILENAME is `<taskId>.json` and the id already carries the `task-` prefix.
    write_task_record "$dir" '["work.txt"]'
    : > "$dir/.moe/messages/chan-general.jsonl"
    git -C "$dir" init -q
    git -C "$dir" config user.email moe@test.local
    git -C "$dir" config user.name "Moe Test"
    echo seed > "$dir/seed.txt"
    git -C "$dir" add seed.txt >/dev/null
    git -C "$dir" commit -qm init >/dev/null
    # Leave the task's own owned path dirty for the post-flight to commit.
    echo dirty > "$dir/work.txt"
  }

  run_gate_wrapper() {
    # $1 = project dir, $2 = output file, extra env via caller
    PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_TASK_STATUS=REVIEW timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
      "$WRAPPER" \
      --project "$1" \
      --worker-id worker-gate \
      --role worker \
      --team Smoke \
      --no-start-daemon \
      --command /bin/true \
      --no-loop \
      --poll-interval 0 \
      >"$2" 2>&1
  }

  # Case 1: failing gate blocks the commit and announces PUSH-BLOCKED.
  GATE_FAIL_DIR="$TMP_DIR/gate-fail"
  make_gate_project "$GATE_FAIL_DIR" "exit 3"
  set +e
  run_gate_wrapper "$GATE_FAIL_DIR" "$TMP_DIR/wrapper-gate-fail.out"
  gate_fail_code=$?
  set -e
  if [ "$gate_fail_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-fail.out" >&2 || true
    echo "Gate-fail wrapper exited with $gate_fail_code" >&2
    exit 1
  fi
  if ! grep -Fq 'qualityGate failed (exit 3)' "$TMP_DIR/wrapper-gate-fail.out"; then
    cat "$TMP_DIR/wrapper-gate-fail.out" >&2 || true
    echo "Expected qualityGate failure log not found" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_FAIL_DIR" rev-list --count HEAD)" -ne 1 ]; then
    echo "Failing qualityGate must block the auto-commit (found extra commits)" >&2
    exit 1
  fi
  if ! grep -Fq 'PUSH-BLOCKED: qualityGate failed for task task-postflight' "$GATE_FAIL_DIR/.moe/messages/chan-general.jsonl"; then
    cat "$GATE_FAIL_DIR/.moe/messages/chan-general.jsonl" >&2 || true
    echo "Expected PUSH-BLOCKED chat message not found" >&2
    exit 1
  fi
  # [scenario Q] Gate-failed work goes to a RESCUE REF (refs/moe/rescue/<task>/
  # <ts>), never a branch commit, so code that failed the epic-final gate can't
  # reach origin via a peer's push -- but the bytes are not lost either.
  echo "[scenario Q] gate failure parks the owned paths on a rescue ref"
  gate_fail_rescue="$(git -C "$GATE_FAIL_DIR" for-each-ref --format='%(refname)' 'refs/moe/rescue/task-postflight/' | head -n1)"
  if [ -z "$gate_fail_rescue" ]; then
    cat "$TMP_DIR/wrapper-gate-fail.out" >&2 || true
    echo "A failing qualityGate must park the session's edits on refs/moe/rescue/task-postflight/*" >&2
    exit 1
  fi
  if ! git -C "$GATE_FAIL_DIR" show --pretty=format: --name-only "$gate_fail_rescue" | grep -q '^work\.txt$'; then
    git -C "$GATE_FAIL_DIR" show --stat "$gate_fail_rescue" >&2 || true
    echo "The rescue ref must carry the owned path work.txt" >&2
    exit 1
  fi
  if ! git -C "$GATE_FAIL_DIR" log -1 --pretty=%s "$gate_fail_rescue" | grep -Fq 'rescue(task-postflight): Postflight smoke [reason=gate-failed]'; then
    git -C "$GATE_FAIL_DIR" log -1 --pretty=%s "$gate_fail_rescue" >&2 || true
    echo "Expected the rescue commit subject 'rescue(task-postflight): Postflight smoke [reason=gate-failed]'" >&2
    exit 1
  fi
  if ! grep -Fq 'MOE_RESCUE_REF task=task-postflight' "$TMP_DIR/wrapper-gate-fail.out"; then
    cat "$TMP_DIR/wrapper-gate-fail.out" >&2 || true
    echo "Expected MOE_RESCUE_REF in the wrapper log" >&2
    exit 1
  fi
  if ! grep -Fq 'MOE_RESCUE_REF task=task-postflight' "$GATE_FAIL_DIR/.moe/messages/chan-general.jsonl"; then
    cat "$GATE_FAIL_DIR/.moe/messages/chan-general.jsonl" >&2 || true
    echo "Expected MOE_RESCUE_REF in chat" >&2
    exit 1
  fi
  if ! grep -Fq '"kind":"rescue"' "$GATE_FAIL_DIR/.moe/record_commit.jsonl"; then
    cat "$GATE_FAIL_DIR/.moe/record_commit.jsonl" >&2 || true
    echo "Expected a kind=rescue record_commit entry" >&2
    exit 1
  fi
  # The failed record is sent UNCONDITIONALLY after the rescue (both twins), so
  # task.lastCommitOutcome reads failed/MOE_COMMIT_FAILED_GATE, not committed/rescue.
  gate_fail_last_record="$(tail -n1 "$GATE_FAIL_DIR/.moe/record_commit.jsonl" 2>/dev/null || true)"
  case "$gate_fail_last_record" in
    *'"outcome":"failed"'*MOE_COMMIT_FAILED_GATE*|*MOE_COMMIT_FAILED_GATE*'"outcome":"failed"'*) : ;;
    *)
      cat "$GATE_FAIL_DIR/.moe/record_commit.jsonl" >&2 || true
      echo "The LAST ledger record must be outcome=failed code=MOE_COMMIT_FAILED_GATE (sent even when the rescue succeeded)" >&2
      exit 1 ;;
  esac
  if [ -n "$(git -C "$GATE_FAIL_DIR" status --porcelain --untracked-files=no)" ] && ! git -C "$GATE_FAIL_DIR" status --porcelain | grep -q 'work\.txt'; then
    echo "The working tree must keep the un-landed edits after a rescue" >&2
    exit 1
  fi
  echo "[scenario Q] ok"

  # Case 2: passing gate lets the commit land (on the peeled moe/work-* branch).
  GATE_PASS_DIR="$TMP_DIR/gate-pass"
  make_gate_project "$GATE_PASS_DIR" "exit 0"
  set +e
  run_gate_wrapper "$GATE_PASS_DIR" "$TMP_DIR/wrapper-gate-pass.out"
  gate_pass_code=$?
  set -e
  if [ "$gate_pass_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-pass.out" >&2 || true
    echo "Gate-pass wrapper exited with $gate_pass_code" >&2
    exit 1
  fi
  if ! grep -Fq 'qualityGate passed' "$TMP_DIR/wrapper-gate-pass.out"; then
    cat "$TMP_DIR/wrapper-gate-pass.out" >&2 || true
    echo "Expected qualityGate pass log not found" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_PASS_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-pass.out" >&2 || true
    echo "Passing qualityGate should allow the auto-commit (expected 2 commits)" >&2
    exit 1
  fi

  # Case 3: MOE_DISABLE_QUALITY_GATE=1 skips a gate that would fail.
  GATE_SKIP_DIR="$TMP_DIR/gate-skip"
  make_gate_project "$GATE_SKIP_DIR" "exit 7"
  set +e
  MOE_DISABLE_QUALITY_GATE=1 run_gate_wrapper "$GATE_SKIP_DIR" "$TMP_DIR/wrapper-gate-skip.out"
  gate_skip_code=$?
  set -e
  if [ "$gate_skip_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-skip.out" >&2 || true
    echo "Gate-skip wrapper exited with $gate_skip_code" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_SKIP_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-skip.out" >&2 || true
    echo "MOE_DISABLE_QUALITY_GATE=1 should skip the gate and allow the commit" >&2
    exit 1
  fi

  # Case 4: mid-epic task (a sibling with higher order exists) defers the gate
  # under the default scope=epicFinal — a failing gate command must NOT block
  # the commit because it never runs.
  GATE_MID_DIR="$TMP_DIR/gate-midepic"
  make_gate_project "$GATE_MID_DIR" "exit 9"
  set +e
  FAKE_SIBLING_ORDER=99 run_gate_wrapper "$GATE_MID_DIR" "$TMP_DIR/wrapper-gate-midepic.out"
  gate_mid_code=$?
  set -e
  if [ "$gate_mid_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-midepic.out" >&2 || true
    echo "Gate-midepic wrapper exited with $gate_mid_code" >&2
    exit 1
  fi
  if ! grep -Fq 'qualityGate deferred' "$TMP_DIR/wrapper-gate-midepic.out"; then
    cat "$TMP_DIR/wrapper-gate-midepic.out" >&2 || true
    echo "Expected mid-epic qualityGate deferral log not found" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_MID_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-midepic.out" >&2 || true
    echo "Mid-epic task should commit without running the gate (scope=epicFinal)" >&2
    exit 1
  fi

  # Case 4b: daemon-provided isEpicFinal. Newer daemons compute epic-final
  # board-side and serve it in get_context; when present the wrapper must
  # PREFER it over the list_tasks fallback (Case 4 above, which runs with the
  # field absent, keeps pinning the fallback for old daemons). Two directions,
  # each one a discriminator against silently using the fallback:
  #   b1: daemon says false (task-level) with NO sibling knob -- the fallback
  #       would compute final=true and run the failing gate; the daemon value
  #       must defer it instead, so the commit lands.
  echo "[case 4b] daemon isEpicFinal is preferred over the list_tasks fallback"
  GATE_DMID_DIR="$TMP_DIR/gate-daemonmid"
  make_gate_project "$GATE_DMID_DIR" "exit 9"
  set +e
  FAKE_CTX_IS_EPIC_FINAL=false run_gate_wrapper "$GATE_DMID_DIR" "$TMP_DIR/wrapper-gate-daemonmid.out"
  gate_dmid_code=$?
  set -e
  if [ "$gate_dmid_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-daemonmid.out" >&2 || true
    echo "Gate-daemonmid wrapper exited with $gate_dmid_code" >&2
    exit 1
  fi
  if ! grep -Fq 'qualityGate deferred' "$TMP_DIR/wrapper-gate-daemonmid.out"; then
    cat "$TMP_DIR/wrapper-gate-daemonmid.out" >&2 || true
    echo "A daemon isEpicFinal=false must defer the gate even when the sibling page would say epic-final" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_DMID_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-daemonmid.out" >&2 || true
    echo "Daemon-deferred gate must not block the commit (expected 2 commits)" >&2
    exit 1
  fi
  #   b2: daemon says true (top-level placement) while the sibling page says
  #       mid-epic -- the fallback would defer; the daemon value must run the
  #       failing gate, which blocks the commit.
  GATE_DFINAL_DIR="$TMP_DIR/gate-daemonfinal"
  make_gate_project "$GATE_DFINAL_DIR" "exit 3"
  set +e
  FAKE_CTX_IS_EPIC_FINAL=true FAKE_CTX_IS_EPIC_FINAL_AT=top FAKE_SIBLING_ORDER=99 \
    run_gate_wrapper "$GATE_DFINAL_DIR" "$TMP_DIR/wrapper-gate-daemonfinal.out"
  gate_dfinal_code=$?
  set -e
  if [ "$gate_dfinal_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-daemonfinal.out" >&2 || true
    echo "Gate-daemonfinal wrapper exited with $gate_dfinal_code" >&2
    exit 1
  fi
  if ! grep -Fq 'qualityGate failed (exit 3)' "$TMP_DIR/wrapper-gate-daemonfinal.out"; then
    cat "$TMP_DIR/wrapper-gate-daemonfinal.out" >&2 || true
    echo "A daemon isEpicFinal=true must run the gate even when the sibling page says mid-epic" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_DFINAL_DIR" rev-list --count HEAD)" -ne 1 ]; then
    cat "$TMP_DIR/wrapper-gate-daemonfinal.out" >&2 || true
    echo "The daemon-final failing gate must block the commit (expected 1 commit)" >&2
    exit 1
  fi
  echo "[case 4b] ok"

  # Case 5: REGRESSION — the post-flight must not resolve the task's final
  # status through an UNSCOPED list_tasks. The daemon caps that call at
  # DEFAULT_TASK_LIST_LIMIT, so past one page of tasks the just-completed task
  # is absent from the rows, the status comes back empty, and the whole
  # auto-commit block is skipped in total silence (no output, no chat message).
  # The lookup must key on the task id instead, which cannot be paginated away.
  GATE_TRUNC_DIR="$TMP_DIR/gate-truncated"
  make_gate_project "$GATE_TRUNC_DIR" ""
  set +e
  FAKE_LIST_TASKS_TRUNCATED=1 run_gate_wrapper "$GATE_TRUNC_DIR" "$TMP_DIR/wrapper-gate-truncated.out"
  gate_trunc_code=$?
  set -e
  if [ "$gate_trunc_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-truncated.out" >&2 || true
    echo "Gate-truncated wrapper exited with $gate_trunc_code" >&2
    exit 1
  fi
  if [ "$(git -C "$GATE_TRUNC_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-truncated.out" >&2 || true
    echo "A truncated list_tasks page must NOT stop the auto-commit: the REVIEW status has to be resolved by exact task-id lookup (expected 2 commits)" >&2
    exit 1
  fi

  # Case 6: a status lookup that fails outright is an ERROR, not a quiet
  # "the task isn't in REVIEW". It must warn on stdout AND escalate to chat --
  # that distinction is the whole reason this failure went unnoticed for a day.
  GATE_LOOKUP_DIR="$TMP_DIR/gate-lookupfail"
  make_gate_project "$GATE_LOOKUP_DIR" ""
  set +e
  FAKE_GET_CONTEXT_FAIL=empty run_gate_wrapper "$GATE_LOOKUP_DIR" "$TMP_DIR/wrapper-gate-lookupfail.out"
  gate_lookup_code=$?
  set -e
  if [ "$gate_lookup_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-lookupfail.out" >&2 || true
    echo "Gate-lookupfail wrapper exited with $gate_lookup_code" >&2
    exit 1
  fi
  if ! grep -Fq 'post-flight status lookup failed for task task-postflight' "$TMP_DIR/wrapper-gate-lookupfail.out"; then
    cat "$TMP_DIR/wrapper-gate-lookupfail.out" >&2 || true
    echo "Expected a [WARN] naming the task when the post-flight status lookup fails" >&2
    exit 1
  fi
  if ! grep -Fq 'PUSH-BLOCKED: post-flight status lookup failed for task task-postflight' "$GATE_LOOKUP_DIR/.moe/messages/chan-general.jsonl"; then
    cat "$GATE_LOOKUP_DIR/.moe/messages/chan-general.jsonl" >&2 || true
    echo "Expected a chat escalation when the post-flight status lookup fails" >&2
    exit 1
  fi
  # [scenario V] An unresolved status no longer strands the work: the task ID
  # is certain, only its status is not, so the session's edits land as a
  # CHECKPOINT with status=UNKNOWN (never as a completion), and the loud
  # lookup warning + chat escalation above stay.
  echo "[scenario V] status lookup failure lands a status=UNKNOWN checkpoint"
  if [ "$(git -C "$GATE_LOOKUP_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-lookupfail.out" >&2 || true
    echo "An unresolved status must land a status=UNKNOWN checkpoint (expected 2 commits)" >&2
    exit 1
  fi
  gate_lookup_subject="$(git -C "$GATE_LOOKUP_DIR" log -1 --pretty=%s)"
  if [ "$gate_lookup_subject" != "wip(task-postflight): Postflight smoke [status=UNKNOWN role=worker cli-exit=0]" ]; then
    cat "$TMP_DIR/wrapper-gate-lookupfail.out" >&2 || true
    echo "Expected a wip(...) [status=UNKNOWN ...] checkpoint subject; got [$gate_lookup_subject]" >&2
    exit 1
  fi
  if git -C "$GATE_LOOKUP_DIR" log -1 --pretty=%B | grep -q '^Moe-Kind: completion'; then
    echo "An unresolved status must never produce a completion commit" >&2
    exit 1
  fi
  echo "[scenario V] ok"

  # Case 7: get_context's real miss behaviour -- getContext.ts falls back to the
  # caller's currentTaskId, so a stale/deleted id answers with a DIFFERENT task.
  # Auto-committing on another task's REVIEW status would be worse than not
  # committing at all, so this must take the loud path too, not the happy one.
  GATE_MISMATCH_DIR="$TMP_DIR/gate-mismatch"
  make_gate_project "$GATE_MISMATCH_DIR" ""
  set +e
  FAKE_GET_CONTEXT_FAIL=mismatch run_gate_wrapper "$GATE_MISMATCH_DIR" "$TMP_DIR/wrapper-gate-mismatch.out"
  gate_mismatch_code=$?
  set -e
  if [ "$gate_mismatch_code" -ne 0 ]; then
    cat "$TMP_DIR/wrapper-gate-mismatch.out" >&2 || true
    echo "Gate-mismatch wrapper exited with $gate_mismatch_code" >&2
    exit 1
  fi
  if ! grep -Fq 'get_context resolved a different task (task-someone-elses)' "$TMP_DIR/wrapper-gate-mismatch.out"; then
    cat "$TMP_DIR/wrapper-gate-mismatch.out" >&2 || true
    echo "Expected the wrapper to reject a get_context fallback onto a different task" >&2
    exit 1
  fi
  # Same rule as case 6: the mismatch is a lookup failure, so the edits land
  # as a status=UNKNOWN checkpoint on the REQUESTED task id -- never as the
  # other task's completion.
  if [ "$(git -C "$GATE_MISMATCH_DIR" rev-list --count HEAD)" -ne 2 ]; then
    cat "$TMP_DIR/wrapper-gate-mismatch.out" >&2 || true
    echo "A get_context fallback onto a different task must land a status=UNKNOWN checkpoint (expected 2 commits)" >&2
    exit 1
  fi
  if ! git -C "$GATE_MISMATCH_DIR" log -1 --pretty=%s | grep -Fq 'wip(task-postflight): Postflight smoke [status=UNKNOWN role=worker cli-exit=0]'; then
    git -C "$GATE_MISMATCH_DIR" log -1 --pretty=%s >&2 || true
    echo "Expected a wip(...) [status=UNKNOWN ...] checkpoint on the requested task id" >&2
    exit 1
  fi
else
  echo "SKIP qualityGate cases: git not available"
fi

# --- Completion-hook COMMIT SCOPE, scenarios A-D --------------------------
# The post-flight auto-commit must land ONLY the completing task's own paths
# (its task record's `filesModified`). Two distinct leaks were measured in
# production and they are NOT the same bug:
#   * staging scope -- `git add -A` whenever the task record did not load;
#   * commit scope  -- a BARE `git commit -m ...` commits the SHARED INDEX, so
#     a peer's already-staged file rides along no matter what this hook staged.
# Scenario B is the only one that discriminates the second leak: a
# dirty-working-tree fixture stays green under both the broken and fixed
# commit. Every scenario runs against a disposable repo under $TMP_DIR -- a
# post-flight test that commits into a live tree reproduces the defect it is
# supposed to be testing.
if command -v git >/dev/null 2>&1; then
  SCOPE_SCENARIOS_RUN=0

  scope_fail() { # $1 = scenario letter, $2 = message, $3 = wrapper log
    cat "$3" >&2 || true
    echo "SCENARIO $1 FAILED: $2" >&2
    exit 1
  }

  make_scope_project() { # $1 = dir, $2 = filesModified JSON array literal, [$3 = record status], [$4 = implementationPlan JSON], [$5 = settings JSON object]
    local dir="$1" files_json="$2" status="${3:-REVIEW}" plan_json="${4:-[]}" settings_json="${5:-}"
    if [ -z "$settings_json" ]; then settings_json='{}'; fi
    mkdir -p "$dir/.moe/messages"
    "$NODE_FOR_TEST" -e 'const [d,s]=process.argv.slice(1);require("fs").writeFileSync(d, JSON.stringify({id:"proj-scope",name:"postflight-scope",settings:JSON.parse(s)})+"\n");' \
      "$dir/.moe/project.json" "$settings_json"
    write_task_record "$dir" "$files_json" "$status" "$plan_json"
    : > "$dir/.moe/messages/chan-general.jsonl"
    git -C "$dir" init -q
    git -C "$dir" config user.email moe@test.local
    git -C "$dir" config user.name "Moe Test"
    echo seed > "$dir/seed.txt"
    # The task's own record is TRACKED and clean at the seed, as in a real
    # project (.moe/tasks/ is committed; the daemon rewrites records during a
    # session). Only a record the session actually changed is a board-state
    # candidate (scenario P dirties it on purpose); a clean tracked record is
    # invisible to the attribution and keeps A-E's exact-path assertions.
    git -C "$dir" add seed.txt .moe/tasks/task-postflight.json >/dev/null
    git -C "$dir" commit -qm init >/dev/null
  }

  run_scope_wrapper() { # $1 = project dir, $2 = output file, [$3 = command], [$4 = role], [$5 = worker id], [$6.. = extra wrapper args]
    local dir="$1" out="$2" cmd="${3:-/bin/true}" role="${4:-worker}" wid="${5:-worker-scope}"
    shift 2
    if [ $# -gt 0 ]; then shift; fi
    if [ $# -gt 0 ]; then shift; fi
    if [ $# -gt 0 ]; then shift; fi
    # FAKE_TASK_STATUS models the status the task reaches AFTER the CLI ran;
    # callers override it with an env prefix (the old hard-coded REVIEW
    # silently overrode a caller's BLOCKED).
    PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_TASK_STATUS="${FAKE_TASK_STATUS:-REVIEW}" timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
      "$WRAPPER" \
      --project "$dir" \
      --worker-id "$wid" \
      --role "$role" \
      --team Smoke \
      --no-start-daemon \
      --command "$cmd" \
      --no-loop \
      --poll-interval 0 \
      "$@" \
      >"$out" 2>&1
  }

  # Fake CLIs for the attribution scenarios. The wrapper launches the claude
  # CLI type after `cd "$PROJECT"` and exports MOE_PROJECT_PATH; the scripts
  # still write via MOE_PROJECT_PATH so they cannot land in the harness cwd.
  # FILE_CLI creates session-new.txt (undeclared, measured) and, when
  # FAKE_CLI_EXTRA_FILE is set, that path too (a peer-declared one).
  FILE_CLI="$TMP_DIR/file-cli"
  cat > "$FILE_CLI" <<'EOF'
#!/usr/bin/env bash
echo new > "$MOE_PROJECT_PATH/session-new.txt"
if [ -n "${FAKE_CLI_EXTRA_FILE:-}" ]; then
  echo extra > "$MOE_PROJECT_PATH/$FAKE_CLI_EXTRA_FILE"
fi
exit 0
EOF
  chmod +x "$FILE_CLI"
  # STREAM_CLI emits a synthetic stream-json transcript: a streamed Write
  # tool_use (content_block_start/delta/stop) on a RELATIVE path followed by
  # its complete assistant block, plus an ABSOLUTE path under the project.
  # Both real writes have matching successful tool results before entering TOOL.
  STREAM_CLI="$TMP_DIR/stream-cli"
  cat > "$STREAM_CLI" <<'EOF'
#!/usr/bin/env bash
abs_root="$MOE_PROJECT_PATH"
if command -v cygpath >/dev/null 2>&1; then abs_root="$(cygpath -m "$MOE_PROJECT_PATH")"; fi
echo tool > "$MOE_PROJECT_PATH/tool-written.txt"
echo tool-abs > "$MOE_PROJECT_PATH/tool-written-abs.txt"
printf '%s\n' '{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"model":"fake"}'
printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"write-relative","name":"Write"}}}'
printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\"file_path\":\"tool-wr"}}}'
printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"itten.txt\",\"content\":\"tool\"}"}}}'
printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_stop"}}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"write-relative","name":"Write","input":{"file_path":"tool-written.txt","content":"tool"}}]}}'
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write-relative","is_error":false,"content":"wrote fixture"}]}}'
abs_json="$(printf '%s' "$abs_root/tool-written-abs.txt" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"write-absolute\",\"name\":\"Write\",\"input\":{\"file_path\":\"$abs_json\",\"content\":\"tool-abs\"}}]}}"
printf '%s\n' '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write-absolute","is_error":false,"content":"wrote fixture"}]}}'
printf '%s\n' '{"type":"result","num_turns":1,"duration_ms":10,"stop_reason":"end_turn"}'
exit 0
EOF
  chmod +x "$STREAM_CLI"
  # SERENA_CLI (scenario K2) writes six files, then streams Serena's current
  # editing tools the way Claude Code reports MCP calls: a complete tool_use,
  # then a successful tool_result whose content is a [{type:text,text}] list
  # (once a plain string). The texts are Serena's own: replace_content 'OK',
  # replace_in_files' applied summary (plain, and inside the diagnostics JSON
  # envelope with a Windows path), a rename_symbol success. refused.txt is
  # named only by calls that changed nothing: a safe_delete_symbol refusal, a
  # replace_in_files dry run and a failed rename. Same transcript as the ps1
  # harness's serena-stream.jsonl.
  SERENA_CLI="$TMP_DIR/serena-cli"
  cat > "$SERENA_CLI" <<'EOF'
#!/usr/bin/env bash
mkdir -p "$MOE_PROJECT_PATH/sub dir"
for f in contested.txt multi-a.txt multi-b.txt rename-decl.txt refused.txt 'sub dir/diag.txt'; do
  echo serena > "$MOE_PROJECT_PATH/$f"
done
cat <<'JSONL'
{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"model":"fake"}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-content","name":"mcp__serena__replace_content","input":{"relative_path":"contested.txt","needle":"old","repl":"serena","mode":"literal"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-content","is_error":false,"content":[{"type":"text","text":"OK"}]}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-files-text","name":"mcp__serena__replace_in_files","input":{"needle":"old","repl":"serena","mode":"literal"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-files-text","is_error":false,"content":"Replaced 3 occurrence(s) in 2 file(s):\n  multi-a.txt: 2\n  multi-b.txt: 1"}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-files-diag","name":"mcp__serena__replace_in_files","input":{"needle":"old","repl":"serena","mode":"literal","relative_path":"sub dir"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-files-diag","is_error":false,"content":[{"type":"text","text":"{\"result\": \"Replaced 1 occurrence(s) in 1 file(s):\\n  sub dir\\\\diag.txt: 1\", \"diagnostics[warning-or-higher]\": {\"sub dir\\\\diag.txt\": {}}}"}]}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-rename","name":"mcp__serena__rename_symbol","input":{"name_path":"Foo","relative_path":"rename-decl.txt","new_name":"Bar"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-rename","is_error":false,"content":[{"type":"text","text":"Successfully renamed 'Foo' to 'Bar' (1 changes applied)"}]}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-delete","name":"mcp__serena__safe_delete_symbol","input":{"name_path_pattern":"Baz","relative_path":"refused.txt"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-delete","is_error":false,"content":[{"type":"text","text":"Cannot delete, the symbol Baz is referenced in: {\"multi-a.txt\": [3]}"}]}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-dry-run","name":"mcp__serena__replace_in_files","input":{"needle":"old","repl":"serena","mode":"literal","dry_run":true}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-dry-run","is_error":false,"content":[{"type":"text","text":"Found 1 occurrence(s) in 1 file(s). DRY RUN - no changes were applied.\n\nrefused.txt (1 occurrence(s)):\n  refused.txt: 1"}]}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"serena-rename-failed","name":"mcp__serena__rename_symbol","input":{"name_path":"Baz","relative_path":"refused.txt","new_name":"Qux"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"serena-rename-failed","is_error":false,"content":[{"type":"text","text":"Error executing tool: ValueError: Renaming symbol 'Baz' to 'Qux' resulted in no changes being applied"}]}]}}
{"type":"result","num_turns":1,"duration_ms":10,"stop_reason":"end_turn"}
JSONL
exit 0
EOF
  chmod +x "$SERENA_CLI"

  committed_paths() { # $1 = dir -- space-terminated sorted file list of HEAD
    git -C "$1" show --pretty=format: --name-only HEAD | sed '/^$/d' | sort | tr '\n' ' '
  }

  # Scenario A -- dirty peer. Owned X and Y commit; a peer's MODIFIED tracked
  # file and a peer's UNTRACKED file must both survive the completion untouched.
  echo "[scenario A] dirty peer files are never captured"
  SCOPE_A_DIR="$TMP_DIR/scope-a"
  make_scope_project "$SCOPE_A_DIR" '["owned-a.txt","owned-b.txt"]'
  echo peer-base > "$SCOPE_A_DIR/peer-mod.txt"
  git -C "$SCOPE_A_DIR" add peer-mod.txt >/dev/null
  git -C "$SCOPE_A_DIR" commit -qm peer-base >/dev/null
  echo owned-a    > "$SCOPE_A_DIR/owned-a.txt"
  echo owned-b    > "$SCOPE_A_DIR/owned-b.txt"
  echo peer-dirty > "$SCOPE_A_DIR/peer-mod.txt"
  echo peer-new   > "$SCOPE_A_DIR/peer-untracked.txt"
  set +e
  run_scope_wrapper "$SCOPE_A_DIR" "$TMP_DIR/scope-a.out"
  scope_a_code=$?
  set -e
  [ "$scope_a_code" -eq 0 ] || scope_fail A "wrapper exited with $scope_a_code" "$TMP_DIR/scope-a.out"
  scope_a_files="$(committed_paths "$SCOPE_A_DIR")"
  if [ "$scope_a_files" != "owned-a.txt owned-b.txt " ]; then
    scope_fail A "commit must contain EXACTLY the owned paths; got [$scope_a_files]" "$TMP_DIR/scope-a.out"
  fi
  if ! git -C "$SCOPE_A_DIR" status --porcelain | grep -q '^ M peer-mod\.txt$'; then
    git -C "$SCOPE_A_DIR" status --porcelain >&2 || true
    scope_fail A "peer-mod.txt must still be modified-and-unstaged after the completion" "$TMP_DIR/scope-a.out"
  fi
  if ! git -C "$SCOPE_A_DIR" status --porcelain | grep -q '^?? peer-untracked\.txt$'; then
    git -C "$SCOPE_A_DIR" status --porcelain >&2 || true
    scope_fail A "peer-untracked.txt must still be untracked after the completion" "$TMP_DIR/scope-a.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario A] ok"

  # Scenario B -- pre-staged foreign index. This is the discriminating case: a
  # peer stages Z into the SHARED INDEX before the hook runs. Pathspec STAGING
  # cannot help here; only a pathspec-scoped COMMIT keeps Z out.
  echo "[scenario B] a peer's pre-staged index entry never rides along"
  SCOPE_B_DIR="$TMP_DIR/scope-b"
  make_scope_project "$SCOPE_B_DIR" '["owned-a.txt"]'
  echo owned-a     > "$SCOPE_B_DIR/owned-a.txt"
  echo peer-staged > "$SCOPE_B_DIR/peer-staged.txt"
  git -C "$SCOPE_B_DIR" add peer-staged.txt >/dev/null
  set +e
  run_scope_wrapper "$SCOPE_B_DIR" "$TMP_DIR/scope-b.out"
  scope_b_code=$?
  set -e
  [ "$scope_b_code" -eq 0 ] || scope_fail B "wrapper exited with $scope_b_code" "$TMP_DIR/scope-b.out"
  scope_b_files="$(committed_paths "$SCOPE_B_DIR")"
  if [ "$scope_b_files" != "owned-a.txt " ]; then
    scope_fail B "commit must contain ONLY owned-a.txt; got [$scope_b_files]" "$TMP_DIR/scope-b.out"
  fi
  if git -C "$SCOPE_B_DIR" cat-file -e HEAD:peer-staged.txt 2>/dev/null; then
    scope_fail B "the peer's pre-staged file reached HEAD -- the commit is still index-scoped" "$TMP_DIR/scope-b.out"
  fi
  if ! git -C "$SCOPE_B_DIR" diff --cached --name-only | grep -q '^peer-staged\.txt$'; then
    git -C "$SCOPE_B_DIR" status --porcelain >&2 || true
    scope_fail B "the peer's file must remain STAGED and uncommitted" "$TMP_DIR/scope-b.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario B] ok"

  # Scenario C -- empty filesModified. Fails CLOSED under its own stable code
  # and commits nothing. The dirty peer file is load-bearing: without it a
  # restored `git add -A` would have nothing to sweep and this would pass while
  # testing nothing.
  echo "[scenario C] empty owned-path set refuses with MOE_COMMIT_REFUSED_NO_OWNED_PATHS"
  SCOPE_C_DIR="$TMP_DIR/scope-c"
  make_scope_project "$SCOPE_C_DIR" '[]'
  echo peer-new > "$SCOPE_C_DIR/peer-untracked.txt"
  scope_c_head="$(git -C "$SCOPE_C_DIR" rev-parse HEAD)"
  set +e
  run_scope_wrapper "$SCOPE_C_DIR" "$TMP_DIR/scope-c.out"
  scope_c_code=$?
  set -e
  [ "$scope_c_code" -eq 0 ] || scope_fail C "wrapper exited with $scope_c_code" "$TMP_DIR/scope-c.out"
  if ! grep -Fq 'MOE_COMMIT_REFUSED_NO_OWNED_PATHS' "$TMP_DIR/scope-c.out"; then
    scope_fail C "expected the literal reason code MOE_COMMIT_REFUSED_NO_OWNED_PATHS" "$TMP_DIR/scope-c.out"
  fi
  if grep -Fq 'MOE_COMMIT_REFUSED_OWNED_PATH_MISSING' "$TMP_DIR/scope-c.out"; then
    scope_fail C "an empty owned-path set must NOT report the missing-path code -- the two causes are distinct" "$TMP_DIR/scope-c.out"
  fi
  if [ "$(git -C "$SCOPE_C_DIR" rev-parse HEAD)" != "$scope_c_head" ]; then
    scope_fail C "a refusal must commit NOTHING; HEAD moved" "$TMP_DIR/scope-c.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario C] ok"

  # Scenario D -- every declared owned path is absent from disk. Distinct cause,
  # distinct code: collapsing it into C would make a later guard change
  # invisible.
  echo "[scenario D] all owned paths missing refuses with MOE_COMMIT_REFUSED_OWNED_PATH_MISSING"
  SCOPE_D_DIR="$TMP_DIR/scope-d"
  make_scope_project "$SCOPE_D_DIR" '["ghost-owned.txt"]'
  echo peer-new > "$SCOPE_D_DIR/peer-untracked.txt"
  scope_d_head="$(git -C "$SCOPE_D_DIR" rev-parse HEAD)"
  set +e
  run_scope_wrapper "$SCOPE_D_DIR" "$TMP_DIR/scope-d.out"
  scope_d_code=$?
  set -e
  [ "$scope_d_code" -eq 0 ] || scope_fail D "wrapper exited with $scope_d_code" "$TMP_DIR/scope-d.out"
  if ! grep -Fq 'MOE_COMMIT_REFUSED_OWNED_PATH_MISSING' "$TMP_DIR/scope-d.out"; then
    scope_fail D "expected the literal reason code MOE_COMMIT_REFUSED_OWNED_PATH_MISSING" "$TMP_DIR/scope-d.out"
  fi
  if grep -Fq 'MOE_COMMIT_REFUSED_NO_OWNED_PATHS' "$TMP_DIR/scope-d.out"; then
    scope_fail D "a declared-but-absent path must NOT report the empty-set code" "$TMP_DIR/scope-d.out"
  fi
  if [ "$(git -C "$SCOPE_D_DIR" rev-parse HEAD)" != "$scope_d_head" ]; then
    scope_fail D "a refusal must commit NOTHING; HEAD moved" "$TMP_DIR/scope-d.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario D] ok"

  # Scenario E -- a GLOB in filesModified. A git pathspec is a glob by default,
  # so an entry of `*` walks straight back out to a whole-tree stage through the
  # very "explicit pathspec" route this fix installs. Measured on a throwaway
  # repo: `git add -- '*'` staged every file; `git add -- ':(literal)*'` matched
  # nothing. This is the only scenario that can catch that escape.
  echo "[scenario E] a glob in filesModified cannot widen the commit"
  SCOPE_E_DIR="$TMP_DIR/scope-e"
  make_scope_project "$SCOPE_E_DIR" '["*"]'
  echo peer-new > "$SCOPE_E_DIR/peer-untracked.txt"
  scope_e_head="$(git -C "$SCOPE_E_DIR" rev-parse HEAD)"
  set +e
  run_scope_wrapper "$SCOPE_E_DIR" "$TMP_DIR/scope-e.out"
  scope_e_code=$?
  set -e
  [ "$scope_e_code" -eq 0 ] || scope_fail E "wrapper exited with $scope_e_code" "$TMP_DIR/scope-e.out"
  if ! grep -Fq 'MOE_COMMIT_REFUSED_OWNED_PATH_MISSING' "$TMP_DIR/scope-e.out"; then
    scope_fail E "a glob must match NO literal path and refuse with MOE_COMMIT_REFUSED_OWNED_PATH_MISSING" "$TMP_DIR/scope-e.out"
  fi
  if [ "$(git -C "$SCOPE_E_DIR" rev-parse HEAD)" != "$scope_e_head" ]; then
    scope_fail E "a glob owned path swept the tree into a commit; HEAD moved" "$TMP_DIR/scope-e.out"
  fi
  if ! git -C "$SCOPE_E_DIR" status --porcelain | grep -q '^?? peer-untracked\.txt$'; then
    git -C "$SCOPE_E_DIR" status --porcelain >&2 || true
    scope_fail E "peer-untracked.txt must still be untracked" "$TMP_DIR/scope-e.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario E] ok"

  # ---- Land-on-every-exit scenarios F-X (Q and V live in the gate cases) ----

  # Scenario F -- a BLOCKED exit is no longer a silent no-op: it lands a wip
  # checkpoint of the owned paths on the shared moe/work-* branch, and ONLY
  # those (the dirty peer file is load-bearing, as in C).
  echo "[scenario F] a BLOCKED exit lands a wip checkpoint of owned paths only"
  SCOPE_F_DIR="$TMP_DIR/scope-f"
  make_scope_project "$SCOPE_F_DIR" '["owned-a.txt"]' WORKING
  echo owned-a  > "$SCOPE_F_DIR/owned-a.txt"
  echo peer-new > "$SCOPE_F_DIR/peer-untracked.txt"
  set +e
  FAKE_TASK_STATUS=BLOCKED run_scope_wrapper "$SCOPE_F_DIR" "$TMP_DIR/scope-f.out"
  scope_f_code=$?
  set -e
  [ "$scope_f_code" -eq 0 ] || scope_fail F "wrapper exited with $scope_f_code" "$TMP_DIR/scope-f.out"
  scope_f_branch="$(git -C "$SCOPE_F_DIR" symbolic-ref --short HEAD)"
  case "$scope_f_branch" in
    moe/work-*) : ;;
    *) scope_fail F "checkpoint must land on moe/work-<date>; on [$scope_f_branch]" "$TMP_DIR/scope-f.out" ;;
  esac
  scope_f_subject="$(git -C "$SCOPE_F_DIR" log -1 --pretty=%s)"
  if [ "$scope_f_subject" != "wip(task-postflight): Postflight smoke [status=BLOCKED role=worker cli-exit=0]" ]; then
    scope_fail F "expected the exact wip checkpoint subject; got [$scope_f_subject]" "$TMP_DIR/scope-f.out"
  fi
  scope_f_files="$(committed_paths "$SCOPE_F_DIR")"
  if [ "$scope_f_files" != "owned-a.txt " ]; then
    scope_fail F "checkpoint must contain EXACTLY the owned paths; got [$scope_f_files]" "$TMP_DIR/scope-f.out"
  fi
  if ! git -C "$SCOPE_F_DIR" status --porcelain | grep -q '^?? peer-untracked\.txt$'; then
    scope_fail F "peer-untracked.txt must survive the checkpoint untouched" "$TMP_DIR/scope-f.out"
  fi
  if grep -Eq 'MOE_COMMIT_REFUSED_(NO_OWNED_PATHS|OWNED_PATH_MISSING)' "$TMP_DIR/scope-f.out"; then
    scope_fail F "a checkpoint of declared dirty paths must not refuse" "$TMP_DIR/scope-f.out"
  fi
  if ! grep -Fq '"kind":"checkpoint"' "$SCOPE_F_DIR/.moe/record_commit.jsonl"; then
    cat "$SCOPE_F_DIR/.moe/record_commit.jsonl" >&2 || true
    scope_fail F "record_commit must be told kind=checkpoint" "$TMP_DIR/scope-f.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario F] ok"

  # Scenario G -- measured attribution: a file the session created but never
  # reported rides along when NO other worker is active (attribution.undeclared
  # default 'solo'), marked inferred in the ledger.
  echo "[scenario G] solo session: an undeclared session-created file is committed and marked inferred"
  SCOPE_G_DIR="$TMP_DIR/scope-g"
  make_scope_project "$SCOPE_G_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_G_DIR/owned-a.txt"
  set +e
  run_scope_wrapper "$SCOPE_G_DIR" "$TMP_DIR/scope-g.out" "$FILE_CLI"
  scope_g_code=$?
  set -e
  [ "$scope_g_code" -eq 0 ] || scope_fail G "wrapper exited with $scope_g_code" "$TMP_DIR/scope-g.out"
  scope_g_files="$(committed_paths "$SCOPE_G_DIR")"
  if [ "$scope_g_files" != "owned-a.txt session-new.txt " ]; then
    scope_fail G "expected owned + measured session file; got [$scope_g_files]" "$TMP_DIR/scope-g.out"
  fi
  if ! grep -Fq '"inferredPaths":["session-new.txt"]' "$SCOPE_G_DIR/.moe/record_commit.jsonl"; then
    cat "$SCOPE_G_DIR/.moe/record_commit.jsonl" >&2 || true
    scope_fail G "the measured path must be recorded as inferred, never promoted" "$TMP_DIR/scope-g.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario G] ok"

  # Scenario H -- the hard constraint: a path dirty BEFORE the session that the
  # task never asserted is never committed, even by measured attribution. The
  # baseline TSV under .git/moe/baseline/ is what proves "before".
  echo "[scenario H] pre-session dirty files are never committed; baseline persists and prunes landed paths"
  SCOPE_H_DIR="$TMP_DIR/scope-h"
  make_scope_project "$SCOPE_H_DIR" '["owned-a.txt"]'
  echo base > "$SCOPE_H_DIR/baseline-mod.txt"
  git -C "$SCOPE_H_DIR" add baseline-mod.txt >/dev/null
  git -C "$SCOPE_H_DIR" commit -qm baseline-base >/dev/null
  echo drifted > "$SCOPE_H_DIR/baseline-mod.txt"
  echo debris  > "$SCOPE_H_DIR/baseline-new.txt"
  echo owned-a > "$SCOPE_H_DIR/owned-a.txt"
  set +e
  run_scope_wrapper "$SCOPE_H_DIR" "$TMP_DIR/scope-h.out" "$FILE_CLI"
  scope_h_code=$?
  set -e
  [ "$scope_h_code" -eq 0 ] || scope_fail H "wrapper exited with $scope_h_code" "$TMP_DIR/scope-h.out"
  scope_h_files="$(committed_paths "$SCOPE_H_DIR")"
  if [ "$scope_h_files" != "owned-a.txt session-new.txt " ]; then
    scope_fail H "pre-session dirt must stay out; got [$scope_h_files]" "$TMP_DIR/scope-h.out"
  fi
  if ! git -C "$SCOPE_H_DIR" status --porcelain | grep -q '^ M baseline-mod\.txt$'; then
    scope_fail H "baseline-mod.txt must still be modified-and-unstaged" "$TMP_DIR/scope-h.out"
  fi
  if ! git -C "$SCOPE_H_DIR" status --porcelain | grep -q '^?? baseline-new\.txt$'; then
    scope_fail H "baseline-new.txt must still be untracked" "$TMP_DIR/scope-h.out"
  fi
  if git -C "$SCOPE_H_DIR" cat-file -e HEAD:baseline-new.txt 2>/dev/null; then
    scope_fail H "baseline-new.txt reached HEAD" "$TMP_DIR/scope-h.out"
  fi
  SCOPE_H_BASELINE="$SCOPE_H_DIR/.git/moe/baseline/task-postflight.tsv"
  if [ ! -f "$SCOPE_H_BASELINE" ]; then
    scope_fail H "expected the persisted baseline at .git/moe/baseline/task-postflight.tsv" "$TMP_DIR/scope-h.out"
  fi
  if ! grep -q 'baseline-mod\.txt' "$SCOPE_H_BASELINE"; then
    cat "$SCOPE_H_BASELINE" >&2 || true
    scope_fail H "the baseline must keep carrying the foreign dirty path" "$TMP_DIR/scope-h.out"
  fi
  if grep -q 'owned-a\.txt' "$SCOPE_H_BASELINE"; then
    cat "$SCOPE_H_BASELINE" >&2 || true
    scope_fail H "landed paths must be pruned from the baseline after a successful landing" "$TMP_DIR/scope-h.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario H] ok"

  # Scenario I -- a path another LIVE task's plan names is never swept, even
  # when this session's CLI (mis)creates it: peer declaration wins over
  # measured attribution.
  echo "[scenario I] a live peer's declared path is never committed by this task"
  SCOPE_I_DIR="$TMP_DIR/scope-i"
  make_scope_project "$SCOPE_I_DIR" '["owned-a.txt"]'
  write_peer_task_record "$SCOPE_I_DIR"
  echo owned-a > "$SCOPE_I_DIR/owned-a.txt"
  set +e
  FAKE_CLI_EXTRA_FILE=peer-plan.txt run_scope_wrapper "$SCOPE_I_DIR" "$TMP_DIR/scope-i.out" "$FILE_CLI"
  scope_i_code=$?
  set -e
  [ "$scope_i_code" -eq 0 ] || scope_fail I "wrapper exited with $scope_i_code" "$TMP_DIR/scope-i.out"
  scope_i_files="$(committed_paths "$SCOPE_I_DIR")"
  if [ "$scope_i_files" != "owned-a.txt session-new.txt " ]; then
    scope_fail I "peer-plan.txt must stay out of the commit; got [$scope_i_files]" "$TMP_DIR/scope-i.out"
  fi
  if ! git -C "$SCOPE_I_DIR" status --porcelain | grep -q '^?? peer-plan\.txt$'; then
    scope_fail I "peer-plan.txt must still be untracked" "$TMP_DIR/scope-i.out"
  fi
  if git -C "$SCOPE_I_DIR" cat-file -e HEAD:peer-plan.txt 2>/dev/null; then
    scope_fail I "peer-plan.txt reached HEAD" "$TMP_DIR/scope-i.out"
  fi
  if ! grep -Fq 'MOE_ATTR_PEER_DECLARED(task-peer)' "$TMP_DIR/scope-i.out"; then
    scope_fail I "expected the MOE_ATTR_PEER_DECLARED(task-peer) skip code" "$TMP_DIR/scope-i.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario I] ok"

  # Scenario J -- with another worker ACTIVE, an undeclared session file is
  # NOT committed (could be the peer's in the shared checkout): it is reported
  # as unattributed instead, loudly.
  echo "[scenario J] peers active: an undeclared file stays out and is reported MOE_ATTRIBUTION_UNRESOLVED"
  SCOPE_J_DIR="$TMP_DIR/scope-j"
  make_scope_project "$SCOPE_J_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_J_DIR/owned-a.txt"
  set +e
  FAKE_SCOPE_PEERS_ACTIVE=1 run_scope_wrapper "$SCOPE_J_DIR" "$TMP_DIR/scope-j.out" "$FILE_CLI"
  scope_j_code=$?
  set -e
  [ "$scope_j_code" -eq 0 ] || scope_fail J "wrapper exited with $scope_j_code" "$TMP_DIR/scope-j.out"
  scope_j_files="$(committed_paths "$SCOPE_J_DIR")"
  if [ "$scope_j_files" != "owned-a.txt " ]; then
    scope_fail J "with peers active only asserted paths may land; got [$scope_j_files]" "$TMP_DIR/scope-j.out"
  fi
  if ! git -C "$SCOPE_J_DIR" status --porcelain | grep -q '^?? session-new\.txt$'; then
    scope_fail J "session-new.txt must stay untracked" "$TMP_DIR/scope-j.out"
  fi
  if ! grep -Fq 'MOE_ATTRIBUTION_UNRESOLVED task=task-postflight' "$TMP_DIR/scope-j.out"; then
    scope_fail J "expected the MOE_ATTRIBUTION_UNRESOLVED banner" "$TMP_DIR/scope-j.out"
  fi
  if ! grep -Fq '"unattributedPaths":["session-new.txt"]' "$SCOPE_J_DIR/.moe/record_commit.jsonl"; then
    cat "$SCOPE_J_DIR/.moe/record_commit.jsonl" >&2 || true
    scope_fail J "the unattributed path must reach the ledger" "$TMP_DIR/scope-j.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario J] ok"

  # Scenario K -- the TOOL tier: paths this session's editing tools were seen
  # writing (stream-json harvest; one streamed relative, one non-streamed
  # absolute) are the session's own even with peers active.
  echo "[scenario K] tool-written files are committed even with peers active"
  SCOPE_K_DIR="$TMP_DIR/scope-k"
  make_scope_project "$SCOPE_K_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_K_DIR/owned-a.txt"
  set +e
  FAKE_SCOPE_PEERS_ACTIVE=1 run_scope_wrapper "$SCOPE_K_DIR" "$TMP_DIR/scope-k.out" "$STREAM_CLI"
  scope_k_code=$?
  set -e
  [ "$scope_k_code" -eq 0 ] || scope_fail K "wrapper exited with $scope_k_code" "$TMP_DIR/scope-k.out"
  scope_k_files="$(committed_paths "$SCOPE_K_DIR")"
  if [ "$scope_k_files" != "owned-a.txt tool-written-abs.txt tool-written.txt " ]; then
    scope_fail K "expected owned + both tool-written files; got [$scope_k_files]" "$TMP_DIR/scope-k.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario K] ok"

  # Scenario K2 -- Serena's current editing tools are TOOL evidence too. Six
  # asserted paths are also peer-declared (contested): under the default
  # attribution.contested=skip-untouched each lands only with a TOOL witness.
  # replace_content, replace_in_files (both content shapes, the diagnostics
  # envelope, a Windows path with a space) and rename_symbol's declaring file
  # land; refused.txt, named only by calls that changed nothing, stays out.
  echo "[scenario K2] Serena's current editing tools witness contested paths; no-op results do not"
  SCOPE_K2_DIR="$TMP_DIR/scope-k2"
  make_scope_project "$SCOPE_K2_DIR" '["owned-a.txt","contested.txt","multi-a.txt","multi-b.txt","rename-decl.txt","refused.txt","sub dir/diag.txt"]'
  echo owned-a > "$SCOPE_K2_DIR/owned-a.txt"
  set +e
  FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='contested.txt:task-peer,multi-a.txt:task-peer,multi-b.txt:task-peer,rename-decl.txt:task-peer,refused.txt:task-peer,sub dir/diag.txt:task-peer' \
    run_scope_wrapper "$SCOPE_K2_DIR" "$TMP_DIR/scope-k2.out" "$SERENA_CLI"
  scope_k2_code=$?
  set -e
  [ "$scope_k2_code" -eq 0 ] || scope_fail K2 "wrapper exited with $scope_k2_code" "$TMP_DIR/scope-k2.out"
  scope_k2_files="$(committed_paths "$SCOPE_K2_DIR")"
  if [ "$scope_k2_files" != "contested.txt multi-a.txt multi-b.txt owned-a.txt rename-decl.txt sub dir/diag.txt " ]; then
    scope_fail K2 "expected owned-a.txt + every Serena-witnessed contested path; got [$scope_k2_files]" "$TMP_DIR/scope-k2.out"
  fi
  if ! git -C "$SCOPE_K2_DIR" status --porcelain | grep -q '^?? refused\.txt$'; then
    scope_fail K2 "refused.txt must stay untracked" "$TMP_DIR/scope-k2.out"
  fi
  if ! grep -Fq '[skip] refused.txt MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)' "$TMP_DIR/scope-k2.out"; then
    scope_fail K2 "expected '[skip] refused.txt MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)'" "$TMP_DIR/scope-k2.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario K2] ok"

  # Scenario L -- the two-tier split: an ASSERTED path dirty at baseline and
  # unchanged is still committed (declaration wins -- the b54b5609 stranding),
  # while a merely PLANNED path dirty at baseline and unchanged is skipped as
  # pre-existing (the over-declaration sweep).
  echo "[scenario L] asserted-but-unchanged commits; planned-but-unchanged stays MOE_ATTR_PREEXISTING"
  SCOPE_L_DIR="$TMP_DIR/scope-l"
  make_scope_project "$SCOPE_L_DIR" '["owned-a.txt"]' REVIEW '[{"stepId":"s0","title":"later step","status":"PENDING","affectedFiles":["planned.txt"]}]'
  echo owned-a > "$SCOPE_L_DIR/owned-a.txt"
  echo planned > "$SCOPE_L_DIR/planned.txt"
  set +e
  run_scope_wrapper "$SCOPE_L_DIR" "$TMP_DIR/scope-l.out"
  scope_l_code=$?
  set -e
  [ "$scope_l_code" -eq 0 ] || scope_fail L "wrapper exited with $scope_l_code" "$TMP_DIR/scope-l.out"
  scope_l_files="$(committed_paths "$SCOPE_L_DIR")"
  if [ "$scope_l_files" != "owned-a.txt " ]; then
    scope_fail L "only the asserted path may land; got [$scope_l_files]" "$TMP_DIR/scope-l.out"
  fi
  if ! grep -Fq '[skip] planned.txt MOE_ATTR_PREEXISTING' "$TMP_DIR/scope-l.out"; then
    scope_fail L "expected '[skip] planned.txt MOE_ATTR_PREEXISTING'" "$TMP_DIR/scope-l.out"
  fi
  if ! git -C "$SCOPE_L_DIR" status --porcelain | grep -q '^?? planned\.txt$'; then
    scope_fail L "planned.txt must still be untracked" "$TMP_DIR/scope-l.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario L] ok"

  # Scenario L2 -- a path asserted only by HISTORY (filesModified, completed
  # steps, prior commits, touchedFiles; never moe.declare_files) is a claim on
  # the path, not on whatever bytes sit in it. On 2026-09-30 someone left an
  # uncommitted edit to a security guard in the shared root; the file was in
  # a task's filesModified from its delivery days earlier, and that task's
  # next session -- which worked in an isolated clone and never touched the
  # file -- committed the foreign edit under its own id. With the daemon's
  # `declared` field the wrapper lands history's bytes only when THIS task
  # produced them. Two sessions of one task, checkpoints off, so the first
  # leaves its own edit dirty on purpose (no TOOL witness in either, as for a
  # codex seat):
  #   foreign.txt   filesModified, dirty before both sessions, never touched:
  #                 MOE_ATTR_ASSERTED_FOREIGN, left dirty (the incident)
  #   declared.txt  declare_files, dirty before both sessions, never touched:
  #                 lands (the explicit contract: regardless of the baseline)
  #   carried.txt   filesModified, edited by session 1, which exits without a
  #                 landing: a C row, landed by session 2
  #   own.txt       filesModified, edited by session 2: lands
  echo "[scenario L2] history-only asserted bytes this task did not produce stay out; declared, carried and own bytes land"
  SCOPE_L2_DIR="$TMP_DIR/scope-l2"
  make_scope_project "$SCOPE_L2_DIR" '["foreign.txt","declared.txt","carried.txt","own.txt"]' WORKING '[]' '{"checkpointCommits":false}'
  "$NODE_FOR_TEST" -e 'const f=process.argv[1],fs=require("fs");const t=JSON.parse(fs.readFileSync(f,"utf8"));t.declaredFiles=["declared.txt"];fs.writeFileSync(f,JSON.stringify(t)+"\n");' \
    "$SCOPE_L2_DIR/.moe/tasks/task-postflight.json"
  for l2_p in foreign.txt declared.txt carried.txt own.txt; do echo base > "$SCOPE_L2_DIR/$l2_p"; done
  git -C "$SCOPE_L2_DIR" add foreign.txt declared.txt carried.txt own.txt .moe/tasks/task-postflight.json >/dev/null
  git -C "$SCOPE_L2_DIR" commit -qm l2-base >/dev/null
  l2_base="$(git -C "$SCOPE_L2_DIR" rev-parse HEAD)"
  echo foreign-edit > "$SCOPE_L2_DIR/foreign.txt"
  echo stranded-work > "$SCOPE_L2_DIR/declared.txt"
  L2_CLI="$TMP_DIR/l2-cli"
  cat > "$L2_CLI" <<'EOF'
#!/usr/bin/env bash
echo "session edit" >> "$MOE_PROJECT_PATH/$FAKE_L2_EDIT"
exit 0
EOF
  chmod +x "$L2_CLI"
  l2_tab=$'\t'
  set +e
  FAKE_SCOPE_DECLARED_FIELD=1 FAKE_TASK_STATUS=WORKING FAKE_L2_EDIT=carried.txt \
    run_scope_wrapper "$SCOPE_L2_DIR" "$TMP_DIR/scope-l2-1.out" "$L2_CLI"
  scope_l2_code=$?
  set -e
  [ "$scope_l2_code" -eq 0 ] || scope_fail L2 "session 1 exited with $scope_l2_code" "$TMP_DIR/scope-l2-1.out"
  [ "$(git -C "$SCOPE_L2_DIR" rev-parse HEAD)" = "$l2_base" ] \
    || scope_fail L2 "checkpoints are off: session 1 must not commit" "$TMP_DIR/scope-l2-1.out"
  SCOPE_L2_BASELINE="$SCOPE_L2_DIR/.git/moe/baseline/task-postflight.tsv"
  if ! grep -q "^C${l2_tab}$(git -C "$SCOPE_L2_DIR" hash-object carried.txt)${l2_tab}carried\\.txt\$" "$SCOPE_L2_BASELINE"; then
    cat "$SCOPE_L2_BASELINE" >&2 || true
    scope_fail L2 "session 1's own unlanded edit must travel as a C row" "$TMP_DIR/scope-l2-1.out"
  fi
  if grep -Eq "^C${l2_tab}[^${l2_tab}]*${l2_tab}(foreign|declared)\\.txt\$" "$SCOPE_L2_BASELINE"; then
    cat "$SCOPE_L2_BASELINE" >&2 || true
    scope_fail L2 "bytes session 1 did not produce must never be carried" "$TMP_DIR/scope-l2-1.out"
  fi
  set +e
  FAKE_SCOPE_DECLARED_FIELD=1 FAKE_TASK_STATUS=REVIEW FAKE_L2_EDIT=own.txt \
    run_scope_wrapper "$SCOPE_L2_DIR" "$TMP_DIR/scope-l2-2.out" "$L2_CLI"
  scope_l2_code=$?
  set -e
  [ "$scope_l2_code" -eq 0 ] || scope_fail L2 "session 2 exited with $scope_l2_code" "$TMP_DIR/scope-l2-2.out"
  scope_l2_files="$(committed_paths "$SCOPE_L2_DIR")"
  if [ "$scope_l2_files" != "carried.txt declared.txt own.txt " ]; then
    scope_fail L2 "expected exactly the declared, carried and own paths; got [$scope_l2_files]" "$TMP_DIR/scope-l2-2.out"
  fi
  if ! grep -Fq '[skip] foreign.txt MOE_ATTR_ASSERTED_FOREIGN' "$TMP_DIR/scope-l2-2.out"; then
    scope_fail L2 "expected '[skip] foreign.txt MOE_ATTR_ASSERTED_FOREIGN'" "$TMP_DIR/scope-l2-2.out"
  fi
  if ! git -C "$SCOPE_L2_DIR" status --porcelain | grep -q '^ M foreign\.txt$' || [ "$(cat "$SCOPE_L2_DIR/foreign.txt")" != foreign-edit ]; then
    scope_fail L2 "foreign.txt must stay modified-and-unstaged with its bytes untouched" "$TMP_DIR/scope-l2-2.out"
  fi
  if [ -n "$(git -C "$SCOPE_L2_DIR" log --format=%H "$l2_base..HEAD" -- foreign.txt)" ]; then
    scope_fail L2 "foreign.txt reached a commit" "$TMP_DIR/scope-l2-2.out"
  fi
  if ! grep -Fq '{"path":"foreign.txt","code":"MOE_ATTR_ASSERTED_FOREIGN"}' "$SCOPE_L2_DIR/.moe/record_commit.jsonl"; then
    cat "$SCOPE_L2_DIR/.moe/record_commit.jsonl" >&2 || true
    scope_fail L2 "the skip must reach the ledger" "$TMP_DIR/scope-l2-2.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario L2] ok"

  # Scenario M -- recovery: a lingering baseline (previous session died without
  # landing) is landed as a `... recovered` checkpoint BEFORE the CLI launches,
  # on the resume path AND on the BLOCKED-hold idle path (no CLI at all).
  echo "[scenario M] a lingering baseline is recovered before launch (resume and BLOCKED hold)"
  SCOPE_M_DIR="$TMP_DIR/scope-m"
  make_scope_project "$SCOPE_M_DIR" '["ignored.txt"]'
  write_task_record "$SCOPE_M_DIR" '["owned-a.txt"]' WORKING '[]' task-resume
  echo owned-a > "$SCOPE_M_DIR/owned-a.txt"
  mkdir -p "$SCOPE_M_DIR/.git/moe/baseline"
  # A realistic lingering baseline: the .moe/ records were already dirty when
  # the dead session started (B rows with their current blobs), while
  # owned-a.txt is that session's own unlanded edit. The baselined-UNCHANGED
  # own record must still land (board: own task record always while dirty) --
  # the exact-set assertion below pins that contract, same as the ps1 twin.
  {
    printf '#moe-baseline v1 task=task-resume at=2026-01-01T00:00:00Z head=%s landed=0\n' "$(git -C "$SCOPE_M_DIR" rev-parse HEAD)"
    for scope_m_p in .moe/project.json .moe/messages/chan-general.jsonl .moe/tasks/task-postflight.json .moe/tasks/task-resume.json; do
      printf 'B\t%s\t%s\n' "$(git -C "$SCOPE_M_DIR" hash-object -- "$scope_m_p")" "$scope_m_p"
    done
  } > "$SCOPE_M_DIR/.git/moe/baseline/task-resume.tsv"
  set +e
  FAKE_CLAIM_MODE=resume run_scope_wrapper "$SCOPE_M_DIR" "$TMP_DIR/scope-m.out" /bin/true worker qa-scope-m
  scope_m_code=$?
  set -e
  [ "$scope_m_code" -eq 0 ] || scope_fail M "wrapper exited with $scope_m_code" "$TMP_DIR/scope-m.out"
  if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m.out"; then
    scope_fail M "expected MOE_CHECKPOINT_RECOVERED for the resumed task" "$TMP_DIR/scope-m.out"
  fi
  recovered_line="$(grep -Fn 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m.out" | head -n1 | cut -d: -f1)"
  starting_line="$(grep -n 'Starting claude' "$TMP_DIR/scope-m.out" | head -n1 | cut -d: -f1)"
  if [ -n "$starting_line" ] && [ "$recovered_line" -ge "$starting_line" ]; then
    scope_fail M "the recovery landing must happen BEFORE the CLI launch" "$TMP_DIR/scope-m.out"
  fi
  scope_m_subject="$(git -C "$SCOPE_M_DIR" log --pretty=%s --fixed-strings --grep='Moe-Task: task-resume' | head -n1)"
  case "$scope_m_subject" in
    "wip(task-resume): Resume smoke [status="*"] recovered") : ;;
    *) scope_fail M "expected a '... recovered' wip subject for task-resume; got [$scope_m_subject]" "$TMP_DIR/scope-m.out" ;;
  esac
  scope_m_sha="$(git -C "$SCOPE_M_DIR" log --format=%H --fixed-strings --grep='Moe-Task: task-resume' | head -n1)"
  scope_m_files="$(git -C "$SCOPE_M_DIR" show --pretty=format: --name-only "$scope_m_sha" | sed '/^$/d' | sort | tr '\n' ' ')"
  if [ "$scope_m_files" != ".moe/tasks/task-resume.json owned-a.txt " ]; then
    scope_fail M "the recovered checkpoint must carry EXACTLY the own record + owned-a.txt; got [$scope_m_files]" "$TMP_DIR/scope-m.out"
  fi
  # M-b: the BLOCKED-hold suppression path recovers the held task's baseline
  # with NO CLI relaunch burned on it.
  SCOPE_MB_DIR="$TMP_DIR/scope-mb"
  make_scope_project "$SCOPE_MB_DIR" '["ignored.txt"]'
  write_task_record "$SCOPE_MB_DIR" '["owned-a.txt"]' BLOCKED '[]' task-resume
  echo owned-a > "$SCOPE_MB_DIR/owned-a.txt"
  mkdir -p "$SCOPE_MB_DIR/.git/moe/baseline"
  printf '#moe-baseline v1 task=task-resume at=2026-01-01T00:00:00Z head= landed=0\n' > "$SCOPE_MB_DIR/.git/moe/baseline/task-resume.tsv"
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_MB_DIR" "$TMP_DIR/scope-mb.out" /bin/true worker worker-scope-mb
  scope_mb_code=$?
  set -e
  [ "$scope_mb_code" -eq 0 ] || scope_fail M "blocked-hold wrapper exited with $scope_mb_code" "$TMP_DIR/scope-mb.out"
  if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-mb.out"; then
    scope_fail M "the BLOCKED hold must recover the held task's baseline before idling" "$TMP_DIR/scope-mb.out"
  fi
  scope_mb_subject="$(git -C "$SCOPE_MB_DIR" log --pretty=%s --fixed-strings --grep='Moe-Task: task-resume' | head -n1)"
  case "$scope_mb_subject" in
    "wip(task-resume): Resume smoke [status=BLOCKED role=worker cli-exit=0] recovered") : ;;
    *) scope_fail M "expected the exact recovered BLOCKED wip subject; got [$scope_mb_subject]" "$TMP_DIR/scope-mb.out" ;;
  esac
  # M-c: a FINISHED task's unlanded baseline is recovered, then dropped. A task
  # can reach DONE or ARCHIVED while its last landing never reached a branch,
  # and nothing pre-flights it again: dropping that baseline unrecovered would
  # strand the bytes for good.
  for scope_mc_status in DONE ARCHIVED; do
    SCOPE_MC_DIR="$TMP_DIR/scope-mc-$scope_mc_status"
    make_scope_project "$SCOPE_MC_DIR" '["ignored.txt"]'
    write_task_record "$SCOPE_MC_DIR" '["owned-a.txt"]' "$scope_mc_status" '[]' task-resume
    echo owned-a > "$SCOPE_MC_DIR/owned-a.txt"
    mkdir -p "$SCOPE_MC_DIR/.git/moe/baseline"
    printf '#moe-baseline v1 task=task-resume at=2026-01-01T00:00:00Z head= landed=0\n' > "$SCOPE_MC_DIR/.git/moe/baseline/task-resume.tsv"
    set +e
    FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_MC_DIR" "$TMP_DIR/scope-mc-$scope_mc_status.out" /bin/true worker worker-scope-mc
    scope_mc_code=$?
    set -e
    [ "$scope_mc_code" -eq 0 ] || scope_fail M "$scope_mc_status-task wrapper exited with $scope_mc_code" "$TMP_DIR/scope-mc-$scope_mc_status.out"
    if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-mc-$scope_mc_status.out"; then
      scope_fail M "a $scope_mc_status task's unlanded baseline must be recovered, not dropped" "$TMP_DIR/scope-mc-$scope_mc_status.out"
    fi
    scope_mc_subject="$(git -C "$SCOPE_MC_DIR" log --pretty=%s --fixed-strings --grep='Moe-Task: task-resume' | head -n1)"
    [ "$scope_mc_subject" = "wip(task-resume): Resume smoke [status=$scope_mc_status role=worker cli-exit=0] recovered" ] \
      || scope_fail M "expected the recovered $scope_mc_status wip subject; got [$scope_mc_subject]" "$TMP_DIR/scope-mc-$scope_mc_status.out"
    scope_mc_sha="$(git -C "$SCOPE_MC_DIR" log --format=%H --fixed-strings --grep='Moe-Task: task-resume' | head -n1)"
    git -C "$SCOPE_MC_DIR" show --pretty=format: --name-only "$scope_mc_sha" | grep -qx 'owned-a.txt' \
      || scope_fail M "the recovered $scope_mc_status checkpoint must carry owned-a.txt" "$TMP_DIR/scope-mc-$scope_mc_status.out"
    [ ! -e "$SCOPE_MC_DIR/.git/moe/baseline/task-resume.tsv" ] \
      || scope_fail M "a $scope_mc_status task's baseline must go once its recovery landed" "$TMP_DIR/scope-mc-$scope_mc_status.out"
  done
  # M-d: a finished task whose baseline already reads landed is only dropped.
  SCOPE_MD_DIR="$TMP_DIR/scope-md"
  make_scope_project "$SCOPE_MD_DIR" '["ignored.txt"]'
  write_task_record "$SCOPE_MD_DIR" '["owned-a.txt"]' DONE '[]' task-resume
  echo owned-a > "$SCOPE_MD_DIR/owned-a.txt"
  mkdir -p "$SCOPE_MD_DIR/.git/moe/baseline"
  printf '#moe-baseline v1 task=task-resume at=2026-01-01T00:00:00Z head= landed=1\n' > "$SCOPE_MD_DIR/.git/moe/baseline/task-resume.tsv"
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_MD_DIR" "$TMP_DIR/scope-md.out" /bin/true worker worker-scope-md
  scope_md_code=$?
  set -e
  [ "$scope_md_code" -eq 0 ] || scope_fail M "landed-baseline wrapper exited with $scope_md_code" "$TMP_DIR/scope-md.out"
  if grep -Fq 'MOE_CHECKPOINT_RECOVERED' "$TMP_DIR/scope-md.out" \
    || [ -n "$(git -C "$SCOPE_MD_DIR" log --format=%H --fixed-strings --grep='Moe-Task: task-resume')" ]; then
    scope_fail M "a finished task whose baseline reads landed must land nothing" "$TMP_DIR/scope-md.out"
  fi
  [ ! -e "$SCOPE_MD_DIR/.git/moe/baseline/task-resume.tsv" ] \
    || scope_fail M "a finished task's landed baseline must be dropped" "$TMP_DIR/scope-md.out"
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario M] ok"

  # Scenario M2 -- the live-session guard on scenario M's recovery predicate.
  # "A baseline that never reached a completed landing" is true for a CRASHED
  # session AND for one that is still running and about to commit: a worker
  # calls complete_task, the task flips to REVIEW, and a QA seat claims it
  # inside the window before the worker's CLI exits and its post-flight
  # commits. The old predicate made that QA pre-flight land the live worker's
  # entire implementation as its own `... recovered` checkpoint -- measured
  # twice on 2026-09-11 (ac6c9dc carried util/enforcement.ts +144 and
  # util/enforcement.test.ts +472; b5925e2 carried delivery/acceptance.test.ts
  # +2184), leaving each worker's feat(...) completion holding only a board
  # record. The live-session marker beside the baseline discriminates the two.
  # Five sub-cases: (a) and (b) are the fix; (c), (d) and (e) are the behaviour
  # that must NOT move and are asserted before AND after it.
  echo "[scenario M2] a live owner's baseline is skipped; a dead one still recovers"

  # The fixtures below must spell the marker exactly as moe-agent.sh writes it,
  # so the case proves the real probe rather than a private harness format.
  live_marker_ns() {
    case "$(uname -s 2>/dev/null)" in
      MINGW*|MSYS*|CYGWIN*) printf 'msys' ;;
      *) printf 'posix' ;;
    esac
  }
  live_marker_host() {
    hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]'
  }
  live_marker_start() { # $1 = pid -- /proc starttime (field 22), '' when unreadable
    [ -r "/proc/$1/stat" ] || return 0
    sed -n 's/.*) //p' "/proc/$1/stat" 2>/dev/null | awk '{print $20}' | tr -d '[:space:]'
  }
  write_live_marker() { # $1 dir, $2 taskId, $3 pid, $4 start token, [$5 host], [$6 ns]
    local dir="$1" tid="$2" pid="$3" start="$4" host ns
    host="${5:-$(live_marker_host)}"
    ns="${6:-$(live_marker_ns)}"
    mkdir -p "$dir/.git/moe/baseline"
    printf '#moe-live v1 task=%s pid=%s host=%s ns=%s worker=worker-owner session=worker-owner@2026-09-11T10:27:44Z start=%s\n' \
      "$tid" "$pid" "$host" "$ns" "$start" > "$dir/.git/moe/baseline/$tid.live"
  }
  write_lingering_baseline() { # $1 dir, $2 taskId -- the shape scenario M builds inline
    local dir="$1" tid="$2" p
    mkdir -p "$dir/.git/moe/baseline"
    {
      printf '#moe-baseline v1 task=%s at=2026-01-01T00:00:00Z head=%s landed=0\n' "$tid" "$(git -C "$dir" rev-parse HEAD)"
      for p in .moe/project.json .moe/messages/chan-general.jsonl .moe/tasks/task-postflight.json ".moe/tasks/$tid.json"; do
        [ -f "$dir/$p" ] || continue
        printf 'B\t%s\t%s\n' "$(git -C "$dir" hash-object -- "$p")" "$p"
      done
    } > "$dir/.git/moe/baseline/$tid.tsv"
  }
  make_m2_project() { # $1 dir, $2 taskId, $3 record status -- baseline + dirty impl.txt
    local dir="$1" tid="$2" st="$3"
    make_scope_project "$dir" '["ignored.txt"]'
    write_task_record "$dir" '["impl.txt"]' "$st" '[]' "$tid"
    echo impl > "$dir/impl.txt"
    write_lingering_baseline "$dir" "$tid"
  }
  # Subjects of every commit carrying this task, written to a FILE: never pipe
  # a producer into `grep -q` under `set -o pipefail` -- the reader exits at the
  # first match, the writer dies with SIGPIPE, the pipeline status is 141 and
  # the guard silently reads false in exactly the case it exists for.
  m2_subjects() { # $1 dir, $2 taskId, $3 out file
    git -C "$1" log --pretty=%s --fixed-strings --grep="Moe-Task: $2" > "$3" 2>/dev/null || : > "$3"
  }

  # A REAL long-lived child: a fabricated id would pass against a wrapper that
  # never probes at all, or that probes the wrong process table.
  sleep 600 &
  M2_LIVE_PID=$!
  LIVE_PIDS="$LIVE_PIDS $M2_LIVE_PID"
  M2_LIVE_START="$(live_marker_start "$M2_LIVE_PID")"
  M2_HOST="$(live_marker_host)"
  M2_SKIP_LINE="MOE_CHECKPOINT_SKIPPED_LIVE_OWNER task=task-resume pid=$M2_LIVE_PID host=$M2_HOST worker=worker-owner reason=live"

  # M2-a: the measured race, on the real claim shape -- a qa seat claiming a
  # task that is already at REVIEW while its worker's CLI is still running.
  SCOPE_M2A_DIR="$TMP_DIR/scope-m2a"
  make_m2_project "$SCOPE_M2A_DIR" task-resume REVIEW
  write_live_marker "$SCOPE_M2A_DIR" task-resume "$M2_LIVE_PID" "$M2_LIVE_START"
  set +e
  FAKE_CLAIM_MODE=resume FAKE_TASK_STATUS=REVIEW run_scope_wrapper "$SCOPE_M2A_DIR" "$TMP_DIR/scope-m2a.out" /bin/true qa qa-scope-m2
  scope_m2a_code=$?
  set -e
  [ "$scope_m2a_code" -eq 0 ] || scope_fail M2 "(a) wrapper exited with $scope_m2a_code" "$TMP_DIR/scope-m2a.out"
  if grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m2a.out"; then
    scope_fail M2 "(a) the second seat recovered a LIVE owner's baseline" "$TMP_DIR/scope-m2a.out"
  fi
  if ! grep -Fq "$M2_SKIP_LINE" "$TMP_DIR/scope-m2a.out"; then
    scope_fail M2 "(a) expected the exact skip line [$M2_SKIP_LINE]" "$TMP_DIR/scope-m2a.out"
  fi
  m2a_skip_line="$(grep -Fn "$M2_SKIP_LINE" "$TMP_DIR/scope-m2a.out" | head -n1 | cut -d: -f1)"
  m2a_launch_line="$(grep -n 'Starting claude' "$TMP_DIR/scope-m2a.out" | head -n1 | cut -d: -f1)"
  if [ -n "$m2a_launch_line" ] && [ "$m2a_skip_line" -ge "$m2a_launch_line" ]; then
    scope_fail M2 "(a) the skip decision must be taken BEFORE the CLI launch" "$TMP_DIR/scope-m2a.out"
  fi
  # The pre-flight is the only producer of a `... recovered` subject, so its
  # absence IS the fix and its presence IS the defect.
  m2_subjects "$SCOPE_M2A_DIR" task-resume "$TMP_DIR/m2a-subjects.txt"
  if grep -q ' recovered$' "$TMP_DIR/m2a-subjects.txt"; then
    scope_fail M2 "(a) a '... recovered' checkpoint was landed while the owner was alive" "$TMP_DIR/scope-m2a.out"
  fi
  # The owner's claim must survive: a seat that stands down must not stamp its
  # own id over the marker, or the NEXT seat would see a dead owner and steal.
  [ -f "$SCOPE_M2A_DIR/.git/moe/baseline/task-resume.live" ] || scope_fail M2 "(a) the live owner's marker was deleted by the seat that stood down" "$TMP_DIR/scope-m2a.out"
  if ! grep -Fq "pid=$M2_LIVE_PID" "$SCOPE_M2A_DIR/.git/moe/baseline/task-resume.live"; then
    scope_fail M2 "(a) the live owner's marker was overwritten by the seat that stood down" "$TMP_DIR/scope-m2a.out"
  fi

  # M2-b: the same guard on the idle (BLOCKED-hold) path, where the pre-flight
  # is the ONLY git actor -- so the dirty bytes and the baseline are observable
  # directly after the run instead of inferred from commit subjects.
  SCOPE_M2B_DIR="$TMP_DIR/scope-m2b"
  make_m2_project "$SCOPE_M2B_DIR" task-resume BLOCKED
  write_live_marker "$SCOPE_M2B_DIR" task-resume "$M2_LIVE_PID" "$M2_LIVE_START"
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_M2B_DIR" "$TMP_DIR/scope-m2b.out" /bin/true worker worker-scope-m2b
  scope_m2b_code=$?
  set -e
  [ "$scope_m2b_code" -eq 0 ] || scope_fail M2 "(b) wrapper exited with $scope_m2b_code" "$TMP_DIR/scope-m2b.out"
  if grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m2b.out"; then
    scope_fail M2 "(b) the idle path recovered a LIVE owner's baseline" "$TMP_DIR/scope-m2b.out"
  fi
  if ! grep -Fq "MOE_CHECKPOINT_SKIPPED_LIVE_OWNER task=task-resume pid=$M2_LIVE_PID host=$M2_HOST worker=worker-owner reason=live" "$TMP_DIR/scope-m2b.out"; then
    scope_fail M2 "(b) expected the named skip line on the idle path" "$TMP_DIR/scope-m2b.out"
  fi
  m2_subjects "$SCOPE_M2B_DIR" task-resume "$TMP_DIR/m2b-subjects.txt"
  if [ -s "$TMP_DIR/m2b-subjects.txt" ]; then
    cat "$TMP_DIR/m2b-subjects.txt" >&2
    scope_fail M2 "(b) no commit at all may be landed for a live owner's task" "$TMP_DIR/scope-m2b.out"
  fi
  git -C "$SCOPE_M2B_DIR" status --porcelain > "$TMP_DIR/m2b-status.txt" 2>/dev/null || : > "$TMP_DIR/m2b-status.txt"
  if ! grep -q '^?? impl\.txt$' "$TMP_DIR/m2b-status.txt"; then
    cat "$TMP_DIR/m2b-status.txt" >&2
    scope_fail M2 "(b) impl.txt must still be present AND unstaged so the real owner can land it" "$TMP_DIR/scope-m2b.out"
  fi
  [ -f "$SCOPE_M2B_DIR/.git/moe/baseline/task-resume.tsv" ] || scope_fail M2 "(b) the baseline must be left intact on a skip" "$TMP_DIR/scope-m2b.out"
  if ! grep -Fq ' landed=0' "$SCOPE_M2B_DIR/.git/moe/baseline/task-resume.tsv"; then
    scope_fail M2 "(b) a skip must not mark the live owner's baseline landed" "$TMP_DIR/scope-m2b.out"
  fi

  # M2-c: THE BEHAVIOUR THAT MUST NOT MOVE. A genuine crash leaves a marker
  # whose process is gone; the 2026-08-28 lost-code path must recover it
  # exactly as before. Spawn and reap a real child so the id is definitively
  # dead rather than merely unlikely.
  sleep 600 &
  M2_DEAD_PID=$!
  M2_DEAD_START="$(live_marker_start "$M2_DEAD_PID")"
  kill "$M2_DEAD_PID" 2>/dev/null || true
  wait "$M2_DEAD_PID" 2>/dev/null || true
  SCOPE_M2C_DIR="$TMP_DIR/scope-m2c"
  make_m2_project "$SCOPE_M2C_DIR" task-resume BLOCKED
  write_live_marker "$SCOPE_M2C_DIR" task-resume "$M2_DEAD_PID" "$M2_DEAD_START"
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_M2C_DIR" "$TMP_DIR/scope-m2c.out" /bin/true worker worker-scope-m2c
  scope_m2c_code=$?
  set -e
  [ "$scope_m2c_code" -eq 0 ] || scope_fail M2 "(c) wrapper exited with $scope_m2c_code" "$TMP_DIR/scope-m2c.out"
  if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m2c.out"; then
    scope_fail M2 "(c) a crashed owner's baseline MUST still be recovered" "$TMP_DIR/scope-m2c.out"
  fi
  scope_m2c_sha="$(git -C "$SCOPE_M2C_DIR" log --format=%H --fixed-strings --grep='Moe-Task: task-resume' | head -n1)"
  [ -n "$scope_m2c_sha" ] || scope_fail M2 "(c) the crash recovery landed no commit" "$TMP_DIR/scope-m2c.out"
  scope_m2c_files="$(git -C "$SCOPE_M2C_DIR" show --pretty=format: --name-only "$scope_m2c_sha" | sed '/^$/d' | sort | tr '\n' ' ')"
  if [ "$scope_m2c_files" != ".moe/tasks/task-resume.json impl.txt " ]; then
    scope_fail M2 "(c) the crash recovery must carry EXACTLY the own record + impl.txt; got [$scope_m2c_files]" "$TMP_DIR/scope-m2c.out"
  fi
  if [ -f "$SCOPE_M2C_DIR/.git/moe/baseline/task-resume.live" ]; then
    scope_fail M2 "(c) a stale marker must be deleted once its process is proven gone" "$TMP_DIR/scope-m2c.out"
  fi

  # M2-d: process-id REUSE. A live id whose recorded start token does not match
  # the process now holding it is a recycled id, not the owner -- it must
  # recover, or a long-lived box would suppress crash recovery by coincidence.
  if [ -z "$M2_LIVE_START" ]; then
    echo "[scenario M2] (d) SKIPPED: this platform exposes no process start token, so the probe is identity-only by design"
  else
    SCOPE_M2D_DIR="$TMP_DIR/scope-m2d"
    make_m2_project "$SCOPE_M2D_DIR" task-resume BLOCKED
    write_live_marker "$SCOPE_M2D_DIR" task-resume "$M2_LIVE_PID" "${M2_LIVE_START}999"
    set +e
    FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_M2D_DIR" "$TMP_DIR/scope-m2d.out" /bin/true worker worker-scope-m2d
    scope_m2d_code=$?
    set -e
    [ "$scope_m2d_code" -eq 0 ] || scope_fail M2 "(d) wrapper exited with $scope_m2d_code" "$TMP_DIR/scope-m2d.out"
    if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m2d.out"; then
      scope_fail M2 "(d) a recycled process id must NOT be mistaken for the owner" "$TMP_DIR/scope-m2d.out"
    fi
  fi

  # M2-e: BACK-COMPATIBILITY. Every task in flight when this change lands has a
  # baseline and no marker; those must keep recovering exactly as today.
  SCOPE_M2E_DIR="$TMP_DIR/scope-m2e"
  make_m2_project "$SCOPE_M2E_DIR" task-resume BLOCKED
  if [ -e "$SCOPE_M2E_DIR/.git/moe/baseline/task-resume.live" ]; then
    echo "fixture error: the no-marker case must have no marker" >&2
    exit 1
  fi
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_M2E_DIR" "$TMP_DIR/scope-m2e.out" /bin/true worker worker-scope-m2e
  scope_m2e_code=$?
  set -e
  [ "$scope_m2e_code" -eq 0 ] || scope_fail M2 "(e) wrapper exited with $scope_m2e_code" "$TMP_DIR/scope-m2e.out"
  if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m2e.out"; then
    scope_fail M2 "(e) a baseline with NO marker must recover exactly as before" "$TMP_DIR/scope-m2e.out"
  fi

  kill "$M2_LIVE_PID" 2>/dev/null || true
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario M2] ok"

  # Scenario M3 -- the baseline's landed flag belongs to the session whose
  # pre-flight took it. On 2026-09-17 (task-49ec8755) QA's exit landing, minutes
  # after a rework claim's pre-flight re-took the shared baseline, rewrote it to
  # landed=1; the rework session then died and the next pre-flight skipped its
  # recovery. A sibling's landing (committed, nothing to commit, or a deliberate
  # no-landing exit) must keep the other session's flag AND session. A session's
  # own landing still sets it, and so does a recovery, or an idle poll would
  # replay the recovery the previous poll landed.
  echo "[scenario M3] a sibling session's landing never marks another session's baseline landed"
  m3_project() { # $1 dir, [$2 settings JSON] -- task-resume planned (not asserted) on impl.txt
    local dir="$1"
    make_scope_project "$dir" '["ignored.txt"]' REVIEW '[]' "${2:-}"
    write_task_record "$dir" '[]' WORKING '[{"stepId":"s1","title":"rework","status":"IN_PROGRESS","affectedFiles":["impl.txt"]}]' task-resume
    git -C "$dir" add .moe/tasks/task-resume.json >/dev/null
    git -C "$dir" commit -qm record >/dev/null
  }
  m3_header() { # $1 dir, $2 taskId, $3 out file -- the baseline's header line
    head -n1 "$1/.git/moe/baseline/$2.tsv" > "$3" 2>/dev/null || : > "$3"
  }
  # SIBLING_CLI plays session A's pre-flight while B's CLI is still running: it
  # re-takes ONLY the header under A's session (every B/U row byte-identical)
  # and leaves B's LIVE marker alone, as a real pre-flight does -- the
  # QA-reject-then-rework shape. SIBLING_TOUCH_RECORD=1 also rewrites the task
  # record the way qa_reject does, so B's checkpoint has a board path to land.
  SIBLING_CLI="$TMP_DIR/sibling-cli"
  cat > "$SIBLING_CLI" <<'EOF'
#!/usr/bin/env bash
bl="$MOE_PROJECT_PATH/.git/moe/baseline/task-resume.tsv"
if [ ! -f "$bl" ]; then
  echo "sibling-cli fixture fault: no baseline at $bl" >&2
  exit 3
fi
head -n1 "$bl" > "$SIBLING_HEADER_OUT"
h="$(sed -n '1s/.* head=\([^ ]*\).*/\1/p' "$bl")"
{
  printf '#moe-baseline v1 task=task-resume at=2026-09-17T17:41:53Z head=%s landed=0 session=worker-a@2026-09-17T17:41:53Z\n' "$h"
  tail -n +2 "$bl"
} > "$bl.sibling" && mv -f "$bl.sibling" "$bl"
if [ "${SIBLING_TOUCH_RECORD:-0}" = "1" ]; then
  node -e 'const fs=require("fs"),f=process.argv[1],t=JSON.parse(fs.readFileSync(f,"utf8"));t.reopenCount=1;fs.writeFileSync(f,JSON.stringify(t)+"\n");' \
    "$MOE_PROJECT_PATH/.moe/tasks/task-resume.json"
fi
exit 0
EOF
  chmod +x "$SIBLING_CLI"

  # M3-a: the measured trigger. B (a qa exit) lands a checkpoint under the
  # baseline A's pre-flight re-took; A edits a planned path AFTER B's landing
  # (before it, B's checkpoint would have committed the edit), then A dies
  # without landing. The next pre-flight (C) must recover A's edit.
  SCOPE_M3A_DIR="$TMP_DIR/scope-m3a"
  m3_project "$SCOPE_M3A_DIR"
  set +e
  FAKE_CLAIM_MODE=resume FAKE_TASK_STATUS=WORKING SIBLING_TOUCH_RECORD=1 SIBLING_HEADER_OUT="$TMP_DIR/m3a-b-preflight.txt" \
    run_scope_wrapper "$SCOPE_M3A_DIR" "$TMP_DIR/scope-m3a-b.out" "$SIBLING_CLI" qa qa-scope-m3a
  scope_m3a_code=$?
  set -e
  [ "$scope_m3a_code" -eq 0 ] || scope_fail M3 "(a) B's wrapper exited with $scope_m3a_code" "$TMP_DIR/scope-m3a-b.out"
  m2_subjects "$SCOPE_M3A_DIR" task-resume "$TMP_DIR/m3a-b-subjects.txt"
  if [ "$(wc -l < "$TMP_DIR/m3a-b-subjects.txt" | tr -d '[:space:]')" != "1" ]; then
    cat "$TMP_DIR/m3a-b-subjects.txt" >&2
    scope_fail M3 "(a) B must land exactly one task-resume checkpoint" "$TMP_DIR/scope-m3a-b.out"
  fi
  case "$(cat "$TMP_DIR/m3a-b-subjects.txt")" in
    "wip(task-resume): "*"[status=WORKING role=qa cli-exit=0]") : ;;
    *) scope_fail M3 "(a) B's landing must be a role=qa checkpoint, not a recovery; got [$(cat "$TMP_DIR/m3a-b-subjects.txt")]" "$TMP_DIR/scope-m3a-b.out" ;;
  esac
  m3_header "$SCOPE_M3A_DIR" task-resume "$TMP_DIR/m3a-after-b.txt"
  # C is a new claim: the fixture attempt B's claim opened is not C's.
  rm -rf "$SCOPE_M3A_DIR/.moe/attempts"
  echo rework > "$SCOPE_M3A_DIR/impl.txt"
  set +e
  FAKE_CLAIM_MODE=resume FAKE_TASK_STATUS=WORKING run_scope_wrapper "$SCOPE_M3A_DIR" "$TMP_DIR/scope-m3a-c.out" /bin/true worker worker-scope-m3c
  scope_m3a_code=$?
  set -e
  [ "$scope_m3a_code" -eq 0 ] || scope_fail M3 "(a) C's wrapper exited with $scope_m3a_code" "$TMP_DIR/scope-m3a-c.out"
  if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m3a-c.out"; then
    scope_fail M3 "(a) a sibling's landing marked session A's baseline landed, so the next pre-flight never recovered A's edit" "$TMP_DIR/scope-m3a-c.out"
  fi
  git -C "$SCOPE_M3A_DIR" log --format='%H %s' --fixed-strings --grep='Moe-Task: task-resume' > "$TMP_DIR/m3a-log.txt" 2>/dev/null || : > "$TMP_DIR/m3a-log.txt"
  scope_m3a_sha="$(awk '/ recovered$/ { print $1; exit }' "$TMP_DIR/m3a-log.txt")"
  [ -n "$scope_m3a_sha" ] || scope_fail M3 "(a) no '... recovered' checkpoint was landed for A's edit" "$TMP_DIR/scope-m3a-c.out"
  scope_m3a_files="$(git -C "$SCOPE_M3A_DIR" show --pretty=format: --name-only "$scope_m3a_sha" | sed '/^$/d' | sort | tr '\n' ' ')"
  if [ "$scope_m3a_files" != "impl.txt " ]; then
    scope_fail M3 "(a) the recovered checkpoint must carry EXACTLY A's edit impl.txt; got [$scope_m3a_files]" "$TMP_DIR/scope-m3a-c.out"
  fi
  if ! grep -Fq ' landed=0 session=worker-a@2026-09-17T17:41:53Z' "$TMP_DIR/m3a-after-b.txt"; then
    cat "$TMP_DIR/m3a-after-b.txt" >&2
    scope_fail M3 "(a) B's landing must keep session A's landed=0 AND A's session" "$TMP_DIR/scope-m3a-b.out"
  fi
  if ! grep -Eq '^#moe-baseline v1 task=task-resume at=[^ ]+ head=[0-9a-f]* landed=0 session=qa-scope-m3a@[^ ]+$' "$TMP_DIR/m3a-b-preflight.txt"; then
    cat "$TMP_DIR/m3a-b-preflight.txt" >&2
    scope_fail M3 "(a) B's pre-flight must write landed=0 and its own session into the header" "$TMP_DIR/scope-m3a-b.out"
  fi
  m3_header "$SCOPE_M3A_DIR" task-resume "$TMP_DIR/m3a-after-c.txt"
  if ! grep -Eq '^#moe-baseline v1 task=task-resume at=[^ ]+ head=[0-9a-f]* landed=1 session=worker-scope-m3c@[^ ]+$' "$TMP_DIR/m3a-after-c.txt"; then
    cat "$TMP_DIR/m3a-after-c.txt" >&2
    scope_fail M3 "(a) a session's own landing must still mark its own baseline landed" "$TMP_DIR/scope-m3a-c.out"
  fi

  # M3-b: B's landing has nothing to commit.
  SCOPE_M3B_DIR="$TMP_DIR/scope-m3b"
  m3_project "$SCOPE_M3B_DIR"
  set +e
  FAKE_CLAIM_MODE=resume FAKE_TASK_STATUS=WORKING SIBLING_HEADER_OUT="$TMP_DIR/m3b-b-preflight.txt" \
    run_scope_wrapper "$SCOPE_M3B_DIR" "$TMP_DIR/scope-m3b.out" "$SIBLING_CLI" qa qa-scope-m3b
  scope_m3b_code=$?
  set -e
  [ "$scope_m3b_code" -eq 0 ] || scope_fail M3 "(b) wrapper exited with $scope_m3b_code" "$TMP_DIR/scope-m3b.out"
  grep -Fq 'MOE_COMMIT_NOTHING_TO_COMMIT' "$TMP_DIR/scope-m3b.out" \
    || scope_fail M3 "(b) B's landing must be nothing-to-commit" "$TMP_DIR/scope-m3b.out"
  m2_subjects "$SCOPE_M3B_DIR" task-resume "$TMP_DIR/m3b-subjects.txt"
  if [ -s "$TMP_DIR/m3b-subjects.txt" ]; then
    cat "$TMP_DIR/m3b-subjects.txt" >&2
    scope_fail M3 "(b) a nothing-to-commit landing must land no commit" "$TMP_DIR/scope-m3b.out"
  fi
  m3_header "$SCOPE_M3B_DIR" task-resume "$TMP_DIR/m3b-after-b.txt"
  if ! grep -Fq ' landed=0 session=worker-a@2026-09-17T17:41:53Z' "$TMP_DIR/m3b-after-b.txt"; then
    cat "$TMP_DIR/m3b-after-b.txt" >&2
    scope_fail M3 "(b) a sibling's nothing-to-commit landing marked another session's baseline landed" "$TMP_DIR/scope-m3b.out"
  fi

  # M3-c: B's exit is a deliberate no-landing (checkpointCommits=false).
  SCOPE_M3C_DIR="$TMP_DIR/scope-m3c"
  m3_project "$SCOPE_M3C_DIR" '{"checkpointCommits":false}'
  set +e
  FAKE_CLAIM_MODE=resume FAKE_TASK_STATUS=WORKING SIBLING_HEADER_OUT="$TMP_DIR/m3c-b-preflight.txt" \
    run_scope_wrapper "$SCOPE_M3C_DIR" "$TMP_DIR/scope-m3c.out" "$SIBLING_CLI" qa qa-scope-m3c
  scope_m3c_code=$?
  set -e
  [ "$scope_m3c_code" -eq 0 ] || scope_fail M3 "(c) wrapper exited with $scope_m3c_code" "$TMP_DIR/scope-m3c.out"
  grep -Fq 'no landing for task task-resume' "$TMP_DIR/scope-m3c.out" \
    || scope_fail M3 "(c) B's exit must be the deliberate no-landing branch" "$TMP_DIR/scope-m3c.out"
  m3_header "$SCOPE_M3C_DIR" task-resume "$TMP_DIR/m3c-after-b.txt"
  if ! grep -Fq ' landed=0 session=worker-a@2026-09-17T17:41:53Z' "$TMP_DIR/m3c-after-b.txt"; then
    cat "$TMP_DIR/m3c-after-b.txt" >&2
    scope_fail M3 "(c) a sibling's deliberate no-landing exit marked another session's baseline landed" "$TMP_DIR/scope-m3c.out"
  fi

  # M3-d: the recovery exception. The idle paths recover under a fresh session
  # id on every poll, so a recovery must set the flag itself (keeping the dead
  # session's header session), or every later poll replays it.
  SCOPE_M3D_DIR="$TMP_DIR/scope-m3d"
  make_m2_project "$SCOPE_M3D_DIR" task-resume BLOCKED
  m3d_bl="$SCOPE_M3D_DIR/.git/moe/baseline/task-resume.tsv"
  { printf '%s session=worker-dead@2026-09-17T18:59:00Z\n' "$(head -n1 "$m3d_bl")"; tail -n +2 "$m3d_bl"; } > "$m3d_bl.new"
  mv -f "$m3d_bl.new" "$m3d_bl"
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_M3D_DIR" "$TMP_DIR/scope-m3d-1.out" /bin/true worker worker-scope-m3d
  scope_m3d_code=$?
  set -e
  [ "$scope_m3d_code" -eq 0 ] || scope_fail M3 "(d) run 1 exited with $scope_m3d_code" "$TMP_DIR/scope-m3d-1.out"
  grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m3d-1.out" \
    || scope_fail M3 "(d) run 1 must recover the dead session's baseline" "$TMP_DIR/scope-m3d-1.out"
  m3_header "$SCOPE_M3D_DIR" task-resume "$TMP_DIR/m3d-after-1.txt"
  echo again > "$SCOPE_M3D_DIR/impl.txt"
  set +e
  FAKE_CLAIM_MODE=blocked run_scope_wrapper "$SCOPE_M3D_DIR" "$TMP_DIR/scope-m3d-2.out" /bin/true worker worker-scope-m3d
  scope_m3d_code=$?
  set -e
  [ "$scope_m3d_code" -eq 0 ] || scope_fail M3 "(d) run 2 exited with $scope_m3d_code" "$TMP_DIR/scope-m3d-2.out"
  m2_subjects "$SCOPE_M3D_DIR" task-resume "$TMP_DIR/m3d-subjects.txt"
  git -C "$SCOPE_M3D_DIR" status --porcelain > "$TMP_DIR/m3d-status.txt" 2>/dev/null || : > "$TMP_DIR/m3d-status.txt"
  if grep -Fq 'MOE_CHECKPOINT_RECOVERED' "$TMP_DIR/scope-m3d-2.out" \
    || [ "$(wc -l < "$TMP_DIR/m3d-subjects.txt" | tr -d '[:space:]')" != "1" ] \
    || ! grep -q '^ M impl\.txt$' "$TMP_DIR/m3d-status.txt"; then
    cat "$TMP_DIR/m3d-subjects.txt" "$TMP_DIR/m3d-status.txt" >&2
    scope_fail M3 "(d) an idle poll replayed the recovery the previous poll already landed" "$TMP_DIR/scope-m3d-2.out"
  fi
  if ! grep -Fq ' landed=1 session=worker-dead@2026-09-17T18:59:00Z' "$TMP_DIR/m3d-after-1.txt"; then
    cat "$TMP_DIR/m3d-after-1.txt" >&2
    scope_fail M3 "(d) a recovery must set landed=1 and keep the dead session's header session" "$TMP_DIR/scope-m3d-1.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario M3] ok"

  # Scenario M4 -- crash rescue under scenario L2's history rule. A session
  # died without landing; its baseline's P rows are ITS pre-flight snapshot.
  # own-r.txt was clean then, so its dirty bytes are that session's own edit
  # and the next pre-flight's recovery must still land them. foreign-r.txt
  # was already dirty with the bytes it still has: someone else's, never
  # landed, whatever the task's filesModified says.
  echo "[scenario M4] a recovery lands the dead session's own bytes, never history-only bytes that predate it"
  SCOPE_M4_DIR="$TMP_DIR/scope-m4"
  make_scope_project "$SCOPE_M4_DIR" '["ignored.txt"]'
  write_task_record "$SCOPE_M4_DIR" '["own-r.txt","foreign-r.txt"]' WORKING '[]' task-resume
  echo base > "$SCOPE_M4_DIR/own-r.txt"
  echo base > "$SCOPE_M4_DIR/foreign-r.txt"
  git -C "$SCOPE_M4_DIR" add own-r.txt foreign-r.txt .moe/tasks/task-resume.json >/dev/null
  git -C "$SCOPE_M4_DIR" commit -qm m4-base >/dev/null
  m4_base="$(git -C "$SCOPE_M4_DIR" rev-parse HEAD)"
  echo foreign-edit > "$SCOPE_M4_DIR/foreign-r.txt"
  mkdir -p "$SCOPE_M4_DIR/.git/moe/baseline"
  {
    printf '#moe-baseline v1 task=task-resume at=2026-09-29T20:17:00Z head=%s landed=0 session=worker-dead@2026-09-29T20:17:00Z\n' "$m4_base"
    for m4_kind in B P; do
      for m4_p in .moe/project.json .moe/messages/chan-general.jsonl foreign-r.txt; do
        printf '%s\t%s\t%s\n' "$m4_kind" "$(git -C "$SCOPE_M4_DIR" hash-object -- "$m4_p")" "$m4_p"
      done
    done
  } > "$SCOPE_M4_DIR/.git/moe/baseline/task-resume.tsv"
  echo own-edit > "$SCOPE_M4_DIR/own-r.txt"
  set +e
  FAKE_CLAIM_MODE=resume FAKE_SCOPE_DECLARED_FIELD=1 run_scope_wrapper "$SCOPE_M4_DIR" "$TMP_DIR/scope-m4.out" /bin/true worker worker-scope-m4
  scope_m4_code=$?
  set -e
  [ "$scope_m4_code" -eq 0 ] || scope_fail M4 "wrapper exited with $scope_m4_code" "$TMP_DIR/scope-m4.out"
  if ! grep -Fq 'MOE_CHECKPOINT_RECOVERED task=task-resume' "$TMP_DIR/scope-m4.out"; then
    scope_fail M4 "expected MOE_CHECKPOINT_RECOVERED for task-resume" "$TMP_DIR/scope-m4.out"
  fi
  scope_m4_sha="$(git -C "$SCOPE_M4_DIR" log --format='%H %s' --fixed-strings --grep='Moe-Task: task-resume' | grep ' recovered$' | head -n1 | cut -d' ' -f1)"
  scope_m4_files="$(git -C "$SCOPE_M4_DIR" show --pretty=format: --name-only "$scope_m4_sha" 2>/dev/null | sed '/^$/d' | sort | tr '\n' ' ')"
  if [ "$scope_m4_files" != "own-r.txt " ]; then
    scope_fail M4 "the recovered checkpoint must carry exactly the dead session's own edit; got [$scope_m4_files]" "$TMP_DIR/scope-m4.out"
  fi
  if ! grep -Fq '[skip] foreign-r.txt MOE_ATTR_ASSERTED_FOREIGN' "$TMP_DIR/scope-m4.out"; then
    scope_fail M4 "expected '[skip] foreign-r.txt MOE_ATTR_ASSERTED_FOREIGN'" "$TMP_DIR/scope-m4.out"
  fi
  if [ -n "$(git -C "$SCOPE_M4_DIR" log --format=%H "$m4_base..HEAD" -- foreign-r.txt)" ] \
    || ! git -C "$SCOPE_M4_DIR" status --porcelain | grep -q '^ M foreign-r\.txt$'; then
    scope_fail M4 "foreign-r.txt must never be committed and must stay modified-and-unstaged" "$TMP_DIR/scope-m4.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario M4] ok"

  # Scenario N -- scenario B under PLUMBING: the temp-index landing must leave
  # a peer's pre-staged shared-index entry alone AND the index refresh must
  # make `git status` clean for exactly the landed paths.
  echo "[scenario N] plumbing landing preserves a peer's staged entry and refreshes the shared index"
  SCOPE_N_DIR="$TMP_DIR/scope-n"
  make_scope_project "$SCOPE_N_DIR" '["owned-a.txt"]'
  echo owned-a     > "$SCOPE_N_DIR/owned-a.txt"
  echo peer-staged > "$SCOPE_N_DIR/peer-staged.txt"
  git -C "$SCOPE_N_DIR" add peer-staged.txt >/dev/null
  set +e
  run_scope_wrapper "$SCOPE_N_DIR" "$TMP_DIR/scope-n.out"
  scope_n_code=$?
  set -e
  [ "$scope_n_code" -eq 0 ] || scope_fail N "wrapper exited with $scope_n_code" "$TMP_DIR/scope-n.out"
  scope_n_files="$(committed_paths "$SCOPE_N_DIR")"
  if [ "$scope_n_files" != "owned-a.txt " ]; then
    scope_fail N "commit must contain ONLY owned-a.txt; got [$scope_n_files]" "$TMP_DIR/scope-n.out"
  fi
  if ! git -C "$SCOPE_N_DIR" diff --cached --name-only | grep -q '^peer-staged\.txt$'; then
    scope_fail N "the peer's pre-staged entry must survive the plumbing landing" "$TMP_DIR/scope-n.out"
  fi
  if git -C "$SCOPE_N_DIR" status --porcelain | grep -q 'owned-a\.txt'; then
    git -C "$SCOPE_N_DIR" status --porcelain >&2 || true
    scope_fail N "after the index refresh, git status must be clean for the landed path" "$TMP_DIR/scope-n.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario N] ok"

  # Scenario O -- the CAS retry: a peer commits to the shared branch between
  # our commit-tree and update-ref (via the test seam). The landing must
  # rebuild on the new tip: two commits, ours on top, both paths in HEAD.
  echo "[scenario O] update-ref contention rebuilds on the moved tip"
  SCOPE_O_DIR="$TMP_DIR/scope-o"
  make_scope_project "$SCOPE_O_DIR" '["owned-a.txt"]'
  echo owned-a   > "$SCOPE_O_DIR/owned-a.txt"
  echo hook-peer > "$SCOPE_O_DIR/peer-hook.txt"
  set +e
  MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF='git add peer-hook.txt && git commit -m peer-race -- peer-hook.txt' \
    run_scope_wrapper "$SCOPE_O_DIR" "$TMP_DIR/scope-o.out"
  scope_o_code=$?
  set -e
  [ "$scope_o_code" -eq 0 ] || scope_fail O "wrapper exited with $scope_o_code" "$TMP_DIR/scope-o.out"
  if [ "$(git -C "$SCOPE_O_DIR" rev-list --count HEAD)" -ne 3 ]; then
    git -C "$SCOPE_O_DIR" log --oneline >&2 || true
    scope_fail O "expected init + peer-race + ours (3 commits)" "$TMP_DIR/scope-o.out"
  fi
  if ! git -C "$SCOPE_O_DIR" log -1 --pretty=%s | grep -Fq 'feat(task-postflight):'; then
    scope_fail O "our completion must be on top of the peer's race commit" "$TMP_DIR/scope-o.out"
  fi
  if ! git -C "$SCOPE_O_DIR" log -2 --pretty=%s | grep -Fq 'peer-race'; then
    scope_fail O "the peer's race commit must be preserved underneath" "$TMP_DIR/scope-o.out"
  fi
  git -C "$SCOPE_O_DIR" cat-file -e HEAD:owned-a.txt 2>/dev/null || scope_fail O "owned-a.txt missing from HEAD" "$TMP_DIR/scope-o.out"
  git -C "$SCOPE_O_DIR" cat-file -e HEAD:peer-hook.txt 2>/dev/null || scope_fail O "peer-hook.txt missing from HEAD" "$TMP_DIR/scope-o.out"
  if ! grep -Fq 'moved while landing task' "$TMP_DIR/scope-o.out"; then
    scope_fail O "expected the CAS-retry log line" "$TMP_DIR/scope-o.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario O] ok"

  # Scenario P -- board state: the task's OWN record (dirtied this session) is
  # committed with the task; a LIVE peer's record is not (commitBoardState
  # default true; the 965c37da sweep must not come back through this door).
  echo "[scenario P] own task record commits with the task; a live peer's record does not"
  SCOPE_P_DIR="$TMP_DIR/scope-p"
  make_scope_project "$SCOPE_P_DIR" '["owned-a.txt"]'
  write_peer_task_record "$SCOPE_P_DIR"
  echo owned-a > "$SCOPE_P_DIR/owned-a.txt"
  # Dirty the own record the way the daemon does mid-session (status flip).
  write_task_record "$SCOPE_P_DIR" '["owned-a.txt"]' WORKING
  set +e
  FAKE_SCOPE_PEERS_ACTIVE=1 run_scope_wrapper "$SCOPE_P_DIR" "$TMP_DIR/scope-p.out"
  scope_p_code=$?
  set -e
  [ "$scope_p_code" -eq 0 ] || scope_fail P "wrapper exited with $scope_p_code" "$TMP_DIR/scope-p.out"
  scope_p_files="$(committed_paths "$SCOPE_P_DIR")"
  if [ "$scope_p_files" != ".moe/tasks/task-postflight.json owned-a.txt " ]; then
    scope_fail P "expected the own record + owned path; got [$scope_p_files]" "$TMP_DIR/scope-p.out"
  fi
  if ! git -C "$SCOPE_P_DIR" status --porcelain | grep -q '^?? \.moe/tasks/task-peer\.json$'; then
    git -C "$SCOPE_P_DIR" status --porcelain >&2 || true
    scope_fail P "the live peer's record must stay untracked" "$TMP_DIR/scope-p.out"
  fi
  if git -C "$SCOPE_P_DIR" cat-file -e HEAD:.moe/tasks/task-peer.json 2>/dev/null; then
    scope_fail P "the live peer's record reached HEAD" "$TMP_DIR/scope-p.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario P] ok"

  # Scenario P2 -- only current launch-failure BOARD-only checkpoints defer.
  P2_CHECK="$TMP_DIR/p2-check.cjs"
  cat > "$P2_CHECK" <<'P2JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const [action, dir, mode, logFile, round = '1'] = process.argv.slice(2);
const board = '.moe/tasks/task-postflight.json';
const stateFile = path.join(dir, '.git/p2-state.json');
const skipCode = 'MOE_CHECKPOINT_SKIPPED_LAUNCH_FAILURE_BOARD_ONLY';
const read = p => fs.readFileSync(p, 'utf8');
const bytes = p => fs.readFileSync(path.join(dir, p)).toString('base64');
function git(...args) {
  return cp.execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();
}
function rows(file) {
  return fs.existsSync(file) ? read(file).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) : [];
}
function prepare() {
  git('config', 'core.autocrlf', 'false');
  for (const p of [board, 'seed.txt']) fs.writeFileSync(path.join(dir, p), read(path.join(dir, p)).replace(/\r\n/g, '\n'));
  git('add', board, 'seed.txt');
  git('checkout', '-B', 'main');
  fs.writeFileSync(path.join(dir, 'owned-a.txt'), 'owned-base\n');
  fs.writeFileSync(path.join(dir, 'peer-plan.txt'), 'peer-base\n');
  git('add', 'owned-a.txt', 'peer-plan.txt');
  git('commit', '-qm', 'P2 fixture');
  const remote = dir + '-remote.git';
  cp.execFileSync('git', ['init', '--bare', '-q', remote]);
  git('remote', 'add', 'origin', remote);
  git('push', '-u', 'origin', 'main');
  const before = {head: git('rev-parse', 'HEAD'), branch: git('symbolic-ref', 'HEAD'),
    remote, refs: cp.execFileSync('git', ['--git-dir', remote, 'show-ref'], {encoding: 'utf8'})};
  fs.writeFileSync(path.join(dir, 'peer-plan.txt'), 'foreign-index\n');
  git('add', 'peer-plan.txt');
  fs.writeFileSync(path.join(dir, 'peer-plan.txt'), 'foreign-worktree\n');
  if (mode !== 'empty') fs.appendFileSync(path.join(dir, board), '\n \n');
  if (mode === 'owned') own();
  if (mode === 'deleted') fs.unlinkSync(path.join(dir, 'owned-a.txt'));
  Object.assign(before, {board: bytes(board), foreign: bytes('peer-plan.txt'),
    index: git('rev-parse', ':peer-plan.txt')});
  fs.writeFileSync(stateFile, JSON.stringify(before));
}
function own() { fs.writeFileSync(path.join(dir, 'owned-a.txt'), 'real-owned-change\n'); }
function assertCommon(before, ledger, log) {
  assert.equal(bytes('peer-plan.txt'), before.foreign, 'foreign worktree bytes');
  assert.equal(git('rev-parse', ':peer-plan.txt'), before.index, 'foreign staged bytes');
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/moe/rescue/'), '', 'no rescue refs');
  assert.equal(ledger.filter(r => r.kind === 'rescue' || r.outcome === 'failed').length, 0, 'no rescue/failure ledger');
  assert.doesNotMatch(log, /MOE_CHECKPOINT_RECOVERED/, 'no recovery backdoor');
  assert.equal(fs.existsSync(path.join(dir, '.git/moe/baseline/task-postflight.live')), false, 'live marker removed');
  const rpc = rows(path.join(dir, '.moe/evidence-rpcs.jsonl'));
  assert.match(read(path.join(dir, '.moe/messages/chan-general.jsonl')), /session ended:/, 'postflight summary sent');
  assert.equal(rpc.some(r => r.tool === 'finalize_attempt'), mode === 'completion', 'only worker completion finalizes');
  return rpc;
}
function assertSkip(before, ledger, log, rpc) {
  // Keep the behavioral assertion FIRST: old wrappers must actually commit.
  assert.equal(git('rev-parse', 'HEAD'), before.head, 'P2 BOARD-only failure must leave HEAD unchanged');
  assert.equal(git('symbolic-ref', 'HEAD'), before.branch, 'skip must not peel branch');
  assert.equal(cp.execFileSync('git', ['--git-dir', before.remote, 'show-ref'], {encoding: 'utf8'}), before.refs);
  assert.equal(ledger.filter(r => r.outcome === 'committed').length, 0, 'zero checkpoints/rescues');
  assert.doesNotMatch(read(logFile + '.trace'), /built-in: git .*push(?: |$)/m, 'no push attempt');
  assert.equal(bytes(board), before.board, 'deferred BOARD bytes unchanged');
  if (mode !== 'empty') assert.ok(git('diff', '--name-only', 'HEAD', '--', board), 'BOARD still dirty');
  const expectedCode = mode === 'empty' ? 'MOE_COMMIT_NOTHING_TO_COMMIT' : skipCode;
  const last = ledger.at(-1);
  assert.equal(ledger.length, Number(round), 'exactly one nothing record per invocation');
  assert.equal(last.outcome, 'nothing');
  assert.equal(last.kind, 'checkpoint');
  assert.equal(last.code, expectedCode);
  assert.equal(last.cliExitCode, 1);
  assert.equal(last.sha || '', '');
  assert.equal(last.ref || '', '');
  assert.equal((last.paths || []).length, 0);
  assert.notEqual(last.pushed, true);
  assert.ok(log.includes(expectedCode), 'named code in log');
  if (mode !== 'empty') assert.match(log, /\[skip\]/);
  const messages = read(path.join(dir, '.moe/messages/chan-general.jsonl'));
  assert.ok(messages.includes('outcome=nothing code=' + expectedCode), 'session summary code');
  assert.equal(rpc.filter(r => ['record_candidate', 'record_check_run', 'record_delivery_receipt'].includes(r.tool)).length, 0);
  assert.equal(rpc.filter(r => r.tool === 'finalize_attempt').length, 0, 'QA does not finalize worker attempts');
  const baseline = read(path.join(dir, '.git/moe/baseline/task-postflight.tsv'));
  assert.match(baseline.split('\n')[0], / landed=1 .*session=qa-p2@/);
  if (mode !== 'empty') assert.ok(baseline.includes(board), 'deferred BOARD baseline retained');
}
function assertLanded(before, ledger, log) {
  assert.equal(git('rev-list', '--count', before.head + '..HEAD'), '1', 'exactly one real landing');
  const commits = ledger.filter(r => r.outcome === 'committed');
  assert.equal(commits.length, 1);
  const last = commits[0], completion = mode === 'completion';
  assert.equal(last.kind, completion ? 'completion' : 'checkpoint');
  assert.equal(last.cliExitCode, ['zero', 'later'].includes(mode) ? 0 : 1);
  assert.equal(last.pushed, true);
  assert.equal(last.sha, git('rev-parse', 'HEAD'));
  assert.equal(cp.execFileSync('git', ['--git-dir', before.remote, 'rev-parse', git('symbolic-ref', 'HEAD')], {encoding: 'utf8'}).trim(), last.sha);
  assert.match(read(logFile + '.trace'), /built-in: git .*push(?: |$)/m, 'successful push attempted');
  const want = ['owned', 'deleted', 'later'].includes(mode) ? [board, 'owned-a.txt'] : [board];
  assert.deepEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split('\n').sort(), want);
  assert.deepEqual([...last.paths].sort(), want);
  assert.equal(cp.execFileSync('git', ['-C', dir, 'show', 'HEAD:' + board]).toString('base64'), before.board);
  if (['owned', 'later'].includes(mode)) assert.equal(git('show', 'HEAD:owned-a.txt'), 'real-owned-change');
  if (mode === 'deleted') assert.equal(git('ls-tree', 'HEAD', 'owned-a.txt'), '');
  if (!completion) assert.match(git('log', '-1', '--format=%s'), /^wip\(task-postflight\):/);
  assert.doesNotMatch(log, new RegExp(skipCode), 'non-skipped control');
  if (mode === 'later') assert.equal(ledger.filter(r => r.code === skipCode).length, 2, 'two deferred retries');
}
if (action === 'prepare') prepare();
else if (action === 'own') own();
else if (action === 'begin') fs.rmSync(path.join(dir, '.moe/attempts/attempt-postflight.json'), {force: true});
else {
  const before = JSON.parse(read(stateFile));
  const ledger = rows(path.join(dir, '.moe/record_commit.jsonl'));
  const log = read(logFile);
  // Old-code RED proof must name HEAD movement, not a missing marker.
  if (['board', 'retry', 'empty'].includes(mode))
    assert.equal(git('rev-parse', 'HEAD'), before.head, 'P2 BOARD-only failure must leave HEAD unchanged');
  const rpc = assertCommon(before, ledger, log);
  if (['board', 'retry', 'empty'].includes(mode)) assertSkip(before, ledger, log, rpc);
  else assertLanded(before, ledger, log);
  console.log('[scenario P2-' + mode + '-' + round + '] ok');
}
P2JS
  # Subshell restores every fixture override even on an assertion failure.
  (
    for p2_mode in board owned retry zero outside completion empty deleted; do
      p2_dir="$TMP_DIR/scope-p2-$p2_mode"
      make_scope_project "$p2_dir" '["owned-a.txt"]' REVIEW '[]' '{"checkpointPush":true}'
      write_peer_task_record "$p2_dir"
      "$NODE_FOR_TEST" "$P2_CHECK" prepare "$p2_dir" "$p2_mode"
      p2_cli=/bin/false; p2_role=qa; p2_limit=120
      [ "$p2_mode" != zero ] || p2_cli=/bin/true
      [ "$p2_mode" != outside ] || p2_limit=0
      [ "$p2_mode" != completion ] || p2_role=worker
      p2_rounds=1; [ "$p2_mode" != retry ] || p2_rounds=2
      for ((p2_round=1; p2_round<=p2_rounds; p2_round++)); do
        p2_out="$TMP_DIR/p2-$p2_mode-$p2_round.out"
        "$NODE_FOR_TEST" "$P2_CHECK" begin "$p2_dir"
        MOE_LAUNCH_FAIL_SEC="$p2_limit" GIT_TRACE="$p2_out.trace" FAKE_TASK_STATUS=REVIEW FAKE_ATTEMPT_PHASE=finalizing \
          run_scope_wrapper "$p2_dir" "$p2_out" "$p2_cli" "$p2_role" "$p2_role-p2" \
          || scope_fail P2 "wrapper failed" "$p2_out"
        "$NODE_FOR_TEST" "$P2_CHECK" verify "$p2_dir" "$p2_mode" "$p2_out" "$p2_round" \
          || scope_fail P2 "behavior assertion ($p2_mode)" "$p2_out"
      done
      if [ "$p2_mode" = retry ]; then
        "$NODE_FOR_TEST" "$P2_CHECK" own "$p2_dir"
        p2_out="$TMP_DIR/p2-later.out"
        "$NODE_FOR_TEST" "$P2_CHECK" begin "$p2_dir"
        MOE_LAUNCH_FAIL_SEC=120 GIT_TRACE="$p2_out.trace" FAKE_TASK_STATUS=REVIEW FAKE_ATTEMPT_PHASE=finalizing \
          run_scope_wrapper "$p2_dir" "$p2_out" /bin/true qa qa-p2
        "$NODE_FOR_TEST" "$P2_CHECK" verify "$p2_dir" later "$p2_out"
      fi
    done
  )
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario P2] ok (10 invocations)"


  # Scenario R -- peel failure (a branch literally named `moe` blocks creating
  # moe/work-<date>): the bytes go to a rescue ref, HEAD and branch stay put,
  # and the wrapper hard-stops (exit 0, loop broken) instead of looping on.
  echo "[scenario R] peel failure parks a rescue ref and stops the loop"
  SCOPE_R_DIR="$TMP_DIR/scope-r"
  make_scope_project "$SCOPE_R_DIR" '["owned-a.txt"]'
  git -C "$SCOPE_R_DIR" branch moe >/dev/null
  echo owned-a > "$SCOPE_R_DIR/owned-a.txt"
  scope_r_head="$(git -C "$SCOPE_R_DIR" rev-parse HEAD)"
  scope_r_branch="$(git -C "$SCOPE_R_DIR" symbolic-ref --short HEAD)"
  set +e
  run_scope_wrapper "$SCOPE_R_DIR" "$TMP_DIR/scope-r.out"
  scope_r_code=$?
  set -e
  [ "$scope_r_code" -eq 0 ] || scope_fail R "wrapper exited with $scope_r_code" "$TMP_DIR/scope-r.out"
  if [ "$(git -C "$SCOPE_R_DIR" rev-parse HEAD)" != "$scope_r_head" ]; then
    scope_fail R "HEAD must not move on a peel failure" "$TMP_DIR/scope-r.out"
  fi
  if [ "$(git -C "$SCOPE_R_DIR" symbolic-ref --short HEAD)" != "$scope_r_branch" ]; then
    scope_fail R "the branch must not change on a peel failure" "$TMP_DIR/scope-r.out"
  fi
  scope_r_rescue="$(git -C "$SCOPE_R_DIR" for-each-ref --format='%(refname)' 'refs/moe/rescue/task-postflight/' | head -n1)"
  [ -n "$scope_r_rescue" ] || scope_fail R "expected a rescue ref for the un-landable work" "$TMP_DIR/scope-r.out"
  if ! git -C "$SCOPE_R_DIR" log -1 --pretty=%s "$scope_r_rescue" | grep -Fq '[reason=peel-failed]'; then
    scope_fail R "expected [reason=peel-failed] on the rescue subject" "$TMP_DIR/scope-r.out"
  fi
  if ! grep -Fq 'MOE_RESCUE_REF task=task-postflight' "$TMP_DIR/scope-r.out"; then
    scope_fail R "expected MOE_RESCUE_REF in the log" "$TMP_DIR/scope-r.out"
  fi
  if ! grep -Fq 'stopping the worker loop' "$TMP_DIR/scope-r.out"; then
    scope_fail R "a peel failure must hard-stop the loop" "$TMP_DIR/scope-r.out"
  fi
  # Ledger parity: the last record is the unconditional failed/PEEL one.
  scope_r_last_record="$(tail -n1 "$SCOPE_R_DIR/.moe/record_commit.jsonl" 2>/dev/null || true)"
  case "$scope_r_last_record" in
    *'"outcome":"failed"'*MOE_COMMIT_FAILED_PEEL*|*MOE_COMMIT_FAILED_PEEL*'"outcome":"failed"'*) : ;;
    *)
      cat "$SCOPE_R_DIR/.moe/record_commit.jsonl" >&2 || true
      scope_fail R "the LAST ledger record must be outcome=failed code=MOE_COMMIT_FAILED_PEEL" "$TMP_DIR/scope-r.out" ;;
  esac
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario R] ok"

  # Scenario S -- the DONE race (QA approved between CLI exit and the status
  # lookup) is a COMPLETION, not a silent skip and not a wip checkpoint.
  echo "[scenario S] a DONE status lands a completion commit"
  SCOPE_S_DIR="$TMP_DIR/scope-s"
  make_scope_project "$SCOPE_S_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_S_DIR/owned-a.txt"
  set +e
  FAKE_TASK_STATUS=DONE run_scope_wrapper "$SCOPE_S_DIR" "$TMP_DIR/scope-s.out"
  scope_s_code=$?
  set -e
  [ "$scope_s_code" -eq 0 ] || scope_fail S "wrapper exited with $scope_s_code" "$TMP_DIR/scope-s.out"
  scope_s_subject="$(git -C "$SCOPE_S_DIR" log -1 --pretty=%s)"
  if [ "$scope_s_subject" != "feat(task-postflight): Postflight smoke" ]; then
    scope_fail S "expected a feat completion subject; got [$scope_s_subject]" "$TMP_DIR/scope-s.out"
  fi
  if ! git -C "$SCOPE_S_DIR" log -1 --pretty=%B | grep -q '^Moe-Status: DONE$'; then
    scope_fail S "expected the Moe-Status: DONE trailer" "$TMP_DIR/scope-s.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario S] ok"

  # Scenario T -- architect sessions checkpoint too (role=<r> in the subject);
  # completion stays worker-only.
  echo "[scenario T] an architect WORKING exit lands a role=architect checkpoint"
  SCOPE_T_DIR="$TMP_DIR/scope-t"
  make_scope_project "$SCOPE_T_DIR" '["arch-notes.md"]'
  echo notes > "$SCOPE_T_DIR/arch-notes.md"
  set +e
  FAKE_TASK_STATUS=WORKING run_scope_wrapper "$SCOPE_T_DIR" "$TMP_DIR/scope-t.out" /bin/true architect architect-scope
  scope_t_code=$?
  set -e
  [ "$scope_t_code" -eq 0 ] || scope_fail T "wrapper exited with $scope_t_code" "$TMP_DIR/scope-t.out"
  scope_t_subject="$(git -C "$SCOPE_T_DIR" log -1 --pretty=%s)"
  if [ "$scope_t_subject" != "wip(task-postflight): Postflight smoke [status=WORKING role=architect cli-exit=0]" ]; then
    scope_fail T "expected the role=architect wip subject; got [$scope_t_subject]" "$TMP_DIR/scope-t.out"
  fi
  if ! git -C "$SCOPE_T_DIR" log -1 --pretty=%B | grep -q '^Moe-Kind: checkpoint$'; then
    scope_fail T "an architect exit must never be a completion" "$TMP_DIR/scope-t.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario T] ok"

  # Scenario U -- unborn HEAD (fresh init, zero commits): the landing peels the
  # unborn default branch onto moe/work-<date> and commits with NO parent and
  # a create-only update-ref.
  echo "[scenario U] an unborn repo lands a parentless first commit"
  SCOPE_U_DIR="$TMP_DIR/scope-u"
  mkdir -p "$SCOPE_U_DIR/.moe/messages"
  "$NODE_FOR_TEST" -e 'const [d]=process.argv.slice(1);require("fs").writeFileSync(d, JSON.stringify({id:"proj-scope",name:"postflight-scope",settings:{}})+"\n");' \
    "$SCOPE_U_DIR/.moe/project.json"
  write_task_record "$SCOPE_U_DIR" '["owned-a.txt"]'
  : > "$SCOPE_U_DIR/.moe/messages/chan-general.jsonl"
  git -C "$SCOPE_U_DIR" init -q
  git -C "$SCOPE_U_DIR" config user.email moe@test.local
  git -C "$SCOPE_U_DIR" config user.name "Moe Test"
  echo owned-a > "$SCOPE_U_DIR/owned-a.txt"
  set +e
  run_scope_wrapper "$SCOPE_U_DIR" "$TMP_DIR/scope-u.out"
  scope_u_code=$?
  set -e
  [ "$scope_u_code" -eq 0 ] || scope_fail U "wrapper exited with $scope_u_code" "$TMP_DIR/scope-u.out"
  if [ "$(git -C "$SCOPE_U_DIR" rev-list --count HEAD 2>/dev/null)" != "1" ]; then
    scope_fail U "expected exactly one (root) commit" "$TMP_DIR/scope-u.out"
  fi
  if [ -n "$(git -C "$SCOPE_U_DIR" log -1 --pretty=%P)" ]; then
    scope_fail U "the unborn landing must have no parent" "$TMP_DIR/scope-u.out"
  fi
  case "$(git -C "$SCOPE_U_DIR" symbolic-ref --short HEAD)" in
    moe/work-*) : ;;
    *) scope_fail U "the unborn default branch must be peeled onto moe/work-<date>" "$TMP_DIR/scope-u.out" ;;
  esac
  scope_u_files="$(committed_paths "$SCOPE_U_DIR")"
  if [ "$scope_u_files" != ".moe/tasks/task-postflight.json owned-a.txt " ]; then
    scope_fail U "expected the owned path + board record; got [$scope_u_files]" "$TMP_DIR/scope-u.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario U] ok"

  # Scenario W (bash only) -- Ctrl+C mid-CLI: the INT trap's exit path must
  # take a teardown rescue (refs/moe/rescue/<task>/<ts>, HEAD untouched) and
  # STILL deregister. `set -m` puts the backgrounded wrapper in its own
  # process group so a non-interactive harness can deliver SIGINT at all
  # (async jobs otherwise ignore it).
  echo "[scenario W] SIGINT mid-CLI parks a teardown rescue ref and still deregisters"
  SCOPE_W_DIR="$TMP_DIR/scope-w"
  make_scope_project "$SCOPE_W_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_W_DIR/owned-a.txt"
  # The EXIT-trap deregister goes through moe-call.sh, which refuses without
  # $PROJECT/.moe/daemon.json (daemon-not-running guard). The fake proxy never
  # reads it -- its presence is all the guard checks.
  printf '{"port":9876,"projectPath":"%s"}\n' "$SCOPE_W_DIR" > "$SCOPE_W_DIR/.moe/daemon.json"
  scope_w_head="$(git -C "$SCOPE_W_DIR" rev-parse HEAD)"
  set -m
  PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_TASK_STATUS=REVIEW \
    "$WRAPPER" \
    --project "$SCOPE_W_DIR" \
    --worker-id worker-scope-w \
    --role worker \
    --team Smoke \
    --no-start-daemon \
    --command "$SLOW_CLI" \
    --no-loop \
    --poll-interval 0 \
    >"$TMP_DIR/scope-w.out" 2>&1 &
  scope_w_pid=$!
  set +m
  # Wait for the pre-flight to persist the baseline (it is written just before
  # the CLI spawns), then interrupt the wrapper mid-CLI.
  scope_w_ready=0
  for _ in $(seq 1 120); do
    if [ -f "$SCOPE_W_DIR/.git/moe/baseline/task-postflight.tsv" ]; then scope_w_ready=1; break; fi
    sleep 0.5
  done
  [ "$scope_w_ready" -eq 1 ] || { kill -9 "$scope_w_pid" 2>/dev/null || true; scope_fail W "baseline never appeared; cannot interrupt mid-CLI" "$TMP_DIR/scope-w.out"; }
  sleep 1
  kill -INT "$scope_w_pid" 2>/dev/null || true
  ( sleep 90; kill -9 "$scope_w_pid" 2>/dev/null ) & scope_w_watchdog=$!
  set +e
  wait "$scope_w_pid"
  scope_w_code=$?
  set -e
  kill "$scope_w_watchdog" 2>/dev/null || true
  wait "$scope_w_watchdog" 2>/dev/null || true
  [ "$scope_w_code" -eq 0 ] || scope_fail W "interrupted wrapper exited with $scope_w_code (expected the trap's exit 0)" "$TMP_DIR/scope-w.out"
  if [ "$(git -C "$SCOPE_W_DIR" rev-parse HEAD)" != "$scope_w_head" ]; then
    scope_fail W "a teardown rescue must never move HEAD" "$TMP_DIR/scope-w.out"
  fi
  scope_w_rescue="$(git -C "$SCOPE_W_DIR" for-each-ref --format='%(refname)' 'refs/moe/rescue/task-postflight/' | head -n1)"
  [ -n "$scope_w_rescue" ] || scope_fail W "expected a rescue ref from the teardown" "$TMP_DIR/scope-w.out"
  if ! git -C "$SCOPE_W_DIR" log -1 --pretty=%s "$scope_w_rescue" | grep -Fq '[reason=teardown]'; then
    scope_fail W "expected [reason=teardown] on the rescue subject" "$TMP_DIR/scope-w.out"
  fi
  if ! git -C "$SCOPE_W_DIR" show --pretty=format: --name-only "$scope_w_rescue" | grep -q '^owned-a\.txt$'; then
    scope_fail W "the teardown rescue must carry the owned path" "$TMP_DIR/scope-w.out"
  fi
  if ! grep -q 'worker-scope-w' "$SCOPE_W_DIR/.moe/deregister.log" 2>/dev/null; then
    cat "$SCOPE_W_DIR/.moe/deregister.log" >&2 || true
    scope_fail W "deregister_worker must still be posted after the rescue" "$TMP_DIR/scope-w.out"
  fi
  if [ ! -f "$SCOPE_W_DIR/.git/moe/baseline/task-postflight.tsv" ]; then
    scope_fail W "the baseline must be KEPT (the next pre-flight lands it on the branch)" "$TMP_DIR/scope-w.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario W] ok"

  # Scenario X -- settings.commitHooks=true routes COMPLETIONS through
  # porcelain `git commit -- <specs>` so hooks run; a rejecting pre-commit hook
  # falls back to a rescue ref [reason=commit-failed], HEAD unchanged.
  echo "[scenario X] commitHooks=true + rejecting hook -> rescue [reason=commit-failed]"
  SCOPE_X_DIR="$TMP_DIR/scope-x"
  make_scope_project "$SCOPE_X_DIR" '["owned-a.txt"]' REVIEW '[]' '{"commitHooks":true}'
  mkdir -p "$SCOPE_X_DIR/.git/hooks"
  printf '#!/bin/sh\nexit 1\n' > "$SCOPE_X_DIR/.git/hooks/pre-commit"
  chmod +x "$SCOPE_X_DIR/.git/hooks/pre-commit"
  echo owned-a > "$SCOPE_X_DIR/owned-a.txt"
  scope_x_head="$(git -C "$SCOPE_X_DIR" rev-parse HEAD)"
  set +e
  run_scope_wrapper "$SCOPE_X_DIR" "$TMP_DIR/scope-x.out"
  scope_x_code=$?
  set -e
  [ "$scope_x_code" -eq 0 ] || scope_fail X "wrapper exited with $scope_x_code" "$TMP_DIR/scope-x.out"
  if [ "$(git -C "$SCOPE_X_DIR" rev-parse HEAD)" != "$scope_x_head" ]; then
    scope_fail X "a hook-rejected completion must not move HEAD" "$TMP_DIR/scope-x.out"
  fi
  scope_x_rescue="$(git -C "$SCOPE_X_DIR" for-each-ref --format='%(refname)' 'refs/moe/rescue/task-postflight/' | head -n1)"
  [ -n "$scope_x_rescue" ] || scope_fail X "expected a rescue ref after the hook rejection" "$TMP_DIR/scope-x.out"
  if ! git -C "$SCOPE_X_DIR" log -1 --pretty=%s "$scope_x_rescue" | grep -Fq '[reason=commit-failed]'; then
    git -C "$SCOPE_X_DIR" log -1 --pretty=%s "$scope_x_rescue" >&2 || true
    scope_fail X "expected [reason=commit-failed] on the rescue subject" "$TMP_DIR/scope-x.out"
  fi
  if ! grep -Fq 'MOE_COMMIT_FAILED' "$TMP_DIR/scope-x.out"; then
    scope_fail X "expected MOE_COMMIT_FAILED in the log" "$TMP_DIR/scope-x.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario X] ok"

  # Scenario Y -- the grok CLI (xAI Grok Build). A fake CLI literally named
  # `grok` (detection keys on the command basename) records its argv and
  # copies the --prompt-file it was handed. Pre-flight must write
  # .grok/config.toml ([mcp_servers.moe] + the LITERAL ${MOE_WORKER_ID:-} env,
  # [mcp_servers.serena] iff Serena resolves, NO top-level keys) and re-write it
  # byte-identically; the headless launch carries --prompt-file/--yolo/--cwd
  # with the per-iteration prompt in the file and never the wrapper's claude
  # model fallback; a non-zero CLI exit propagates into the session-ended line;
  # the config never rides into the landing commit (DENY tier); and the role
  # polarity puts an architect on the interactive TUI unless --grok-exec.
  echo "[scenario Y] grok CLI: config writer, headless argv, exit propagation, DENY tier, polarity"
  GROK_CLI="$TMP_DIR/grok"
  GROK_ARGS_FILE="$TMP_DIR/grok-args.txt"
  GROK_PROMPT_COPY="$TMP_DIR/grok-prompt-copy.md"
  cat > "$GROK_CLI" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$GROK_ARGS_FILE"
prev=""
for a in "\$@"; do
  if [ "\$prev" = "--prompt-file" ]; then cp "\$a" "$GROK_PROMPT_COPY" 2>/dev/null || true; fi
  prev="\$a"
done
exit "\${FAKE_GROK_EXIT:-0}"
EOF
  chmod +x "$GROK_CLI"
  FAKE_SERENA="$TMP_DIR/fake-serena"
  SCOPE_Y_DIR="$TMP_DIR/scope-y"
  make_scope_project "$SCOPE_Y_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_Y_DIR/owned-a.txt"
  SCOPE_Y_CFG="$SCOPE_Y_DIR/.grok/config.toml"
  rm -f "$GROK_ARGS_FILE" "$GROK_PROMPT_COPY"
  set +e
  # Operator env that would change the TOML the needles below assert
  # (documented MOE_GROK_* knobs, WSL MOE_DAEMON_HOST) is scrubbed for the
  # run; GROK_HOME too, because the wrapper writes grok's trust store under
  # it and the harness must never touch the operator's real store.
  (
    unset MOE_GROK_MODEL MOE_GROK_EFFORT MOE_GROK_MCP_STARTUP_TIMEOUT_SEC MOE_GROK_MCP_TOOL_TIMEOUT_SEC MOE_DAEMON_HOST GROK_HOME
    MOE_SERENA_PATH="$FAKE_SERENA" FAKE_GROK_EXIT=7 FAKE_TASK_STATUS=REVIEW \
      run_scope_wrapper "$SCOPE_Y_DIR" "$TMP_DIR/scope-y.out" "$GROK_CLI" worker worker-scope-y --grok-exec
  )
  scope_y_code=$?
  set -e
  [ "$scope_y_code" -eq 0 ] || scope_fail Y "wrapper exited with $scope_y_code" "$TMP_DIR/scope-y.out"
  # -- config writer --
  [ -f "$SCOPE_Y_CFG" ] || scope_fail Y "expected .grok/config.toml to be written at pre-flight" "$TMP_DIR/scope-y.out"
  if ! grep -Fq 'Grok MCP config written to:' "$TMP_DIR/scope-y.out"; then
    scope_fail Y "expected the 'Grok MCP config written to:' banner" "$TMP_DIR/scope-y.out"
  fi
  # -- folder trust (HOME is the harness home, so this is the harness store) --
  SCOPE_Y_TRUST="$HOME_DIR/.grok/trusted_folders.toml"
  [ -f "$SCOPE_Y_TRUST" ] || scope_fail Y "expected grok trust store $SCOPE_Y_TRUST to be written at pre-flight" "$TMP_DIR/scope-y.out"
  if ! grep -Fq 'Grok folder trust granted:' "$TMP_DIR/scope-y.out"; then
    scope_fail Y "expected the 'Grok folder trust granted:' banner" "$TMP_DIR/scope-y.out"
  fi
  if [ "$(grep -c "^\[folders\.'" "$SCOPE_Y_TRUST")" -ne 1 ] || ! grep -Fq 'trusted = true' "$SCOPE_Y_TRUST"; then
    scope_fail Y "expected exactly one trusted [folders.'…'] table in $SCOPE_Y_TRUST" "$SCOPE_Y_TRUST"
  fi
  for needle in '[mcp_servers.moe]' '[mcp_servers.moe.env]' 'startup_timeout_sec = 120' 'tool_timeout_sec = 120' 'moe_wait_for_task = 720' 'MOE_WORKER_ID = "${MOE_WORKER_ID:-}"' 'MOE_RUNNER_PROCESS_STARTED_AT = "${MOE_RUNNER_PROCESS_STARTED_AT:-}"' 'MOE_RUNNER_HOST = "${MOE_RUNNER_HOST:-}"' 'MOE_TOOL_NAME_STYLE = "underscore"' '[mcp_servers.serena]' '"--context", "agent"'; do
    if ! grep -Fq -- "$needle" "$SCOPE_Y_CFG"; then
      cat "$SCOPE_Y_CFG" >&2 || true
      scope_fail Y "expected [$needle] in .grok/config.toml" "$TMP_DIR/scope-y.out"
    fi
  done
  # Basename, not the full path: under Git Bash the MSYS layer rewrites the
  # /tmp/... argv into a C:/... path before python quotes it into the TOML.
  if ! grep -Fq -- 'fake-serena' "$SCOPE_Y_CFG"; then
    cat "$SCOPE_Y_CFG" >&2 || true
    scope_fail Y "the serena entry must use MOE_SERENA_PATH" "$TMP_DIR/scope-y.out"
  fi
  # No top-level keys: the first non-comment, non-blank line must open a table.
  scope_y_first="$(grep -vE '^[[:space:]]*(#|$)' "$SCOPE_Y_CFG" | head -n1)"
  case "$scope_y_first" in
    "["*) : ;;
    *) cat "$SCOPE_Y_CFG" >&2 || true; scope_fail Y "grok project config must carry NO top-level keys; first line is [$scope_y_first]" "$TMP_DIR/scope-y.out" ;;
  esac
  if grep -Eq '^(model_reasoning_effort|developer_instructions|project_doc_fallback_filenames|model_instructions_file)' "$SCOPE_Y_CFG"; then
    cat "$SCOPE_Y_CFG" >&2 || true
    scope_fail Y "codex-only top-level keys leaked into .grok/config.toml" "$TMP_DIR/scope-y.out"
  fi
  # -- headless argv + prompt file --
  if ! grep -Fq 'Grok mode: headless (--prompt-file --yolo)' "$TMP_DIR/scope-y.out"; then
    scope_fail Y "expected the 'Grok mode: headless (--prompt-file --yolo)' banner" "$TMP_DIR/scope-y.out"
  fi
  [ -f "$GROK_ARGS_FILE" ] || scope_fail Y "the fake grok CLI was never launched" "$TMP_DIR/scope-y.out"
  for flag in '--prompt-file' '--yolo' '--cwd' '--no-auto-update' '--output-format' 'plain'; do
    if ! grep -Fqx -- "$flag" "$GROK_ARGS_FILE"; then
      cat "$GROK_ARGS_FILE" >&2 || true
      scope_fail Y "expected [$flag] in the headless grok argv" "$TMP_DIR/scope-y.out"
    fi
  done
  if grep -Fqx -- '-m' "$GROK_ARGS_FILE" || grep -Fq 'claude-opus-5' "$GROK_ARGS_FILE"; then
    cat "$GROK_ARGS_FILE" >&2 || true
    scope_fail Y "grok must not receive the wrapper's claude model fallback" "$TMP_DIR/scope-y.out"
  fi
  [ -f "$GROK_PROMPT_COPY" ] || scope_fail Y "the --prompt-file path handed to grok did not exist" "$TMP_DIR/scope-y.out"
  for needle in 'Role: worker' '# Session Context (per-iteration)' 'Claimed task id: task-postflight' 'One-shot session:'; do
    if ! grep -Fq -- "$needle" "$GROK_PROMPT_COPY"; then
      scope_fail Y "expected [$needle] in the grok prompt file" "$TMP_DIR/scope-y.out"
    fi
  done
  if [ -e "$SCOPE_Y_DIR/AGENTS.md" ] || [ -e "$SCOPE_Y_DIR/grok-prompt.md" ]; then
    scope_fail Y "the grok prompt must never be written into the project root" "$TMP_DIR/scope-y.out"
  fi
  # -- exit propagation + landing (DENY tier keeps the config out) --
  if ! grep -Fq 'worker session ended: task=task-postflight (CLI exit=7)' "$SCOPE_Y_DIR/.moe/messages/chan-general.jsonl"; then
    cat "$SCOPE_Y_DIR/.moe/messages/chan-general.jsonl" >&2 || true
    scope_fail Y "a non-zero grok exit must propagate into the session-ended line (CLI exit=7)" "$TMP_DIR/scope-y.out"
  fi
  scope_y_files="$(committed_paths "$SCOPE_Y_DIR")"
  if [ "$scope_y_files" != "owned-a.txt " ]; then
    scope_fail Y "the completion must contain ONLY the owned path; got [$scope_y_files]" "$TMP_DIR/scope-y.out"
  fi
  if git -C "$SCOPE_Y_DIR" cat-file -e HEAD:.grok/config.toml 2>/dev/null; then
    scope_fail Y ".grok/config.toml reached HEAD -- it must be DENY-tier excluded" "$TMP_DIR/scope-y.out"
  fi
  if ! git -C "$SCOPE_Y_DIR" status --porcelain --untracked-files=all | grep -q '^?? \.grok/config\.toml$'; then
    git -C "$SCOPE_Y_DIR" status --porcelain --untracked-files=all >&2 || true
    scope_fail Y ".grok/config.toml must stay untracked after the landing" "$TMP_DIR/scope-y.out"
  fi
  # -- idempotent re-run: byte-identical config --
  cp "$SCOPE_Y_CFG" "$TMP_DIR/scope-y-cfg-1.toml"
  set +e
  # The same operator-env scrub as the first run: a MOE_DAEMON_HOST left set
  # here (every WSL fleet host sets it) writes a line the first run never
  # wrote, and the byte-identity check below fails on the harness, not the
  # wrapper. The ps1 twin scrubs the whole scenario.
  (
    unset MOE_GROK_MODEL MOE_GROK_EFFORT MOE_GROK_MCP_STARTUP_TIMEOUT_SEC MOE_GROK_MCP_TOOL_TIMEOUT_SEC MOE_DAEMON_HOST GROK_HOME
    MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=REVIEW \
      run_scope_wrapper "$SCOPE_Y_DIR" "$TMP_DIR/scope-y2.out" "$GROK_CLI" worker worker-scope-y --grok-exec
  )
  scope_y2_code=$?
  set -e
  [ "$scope_y2_code" -eq 0 ] || scope_fail Y "second wrapper run exited with $scope_y2_code" "$TMP_DIR/scope-y2.out"
  if ! cmp -s "$TMP_DIR/scope-y-cfg-1.toml" "$SCOPE_Y_CFG"; then
    diff "$TMP_DIR/scope-y-cfg-1.toml" "$SCOPE_Y_CFG" >&2 || true
    scope_fail Y "a second run must rewrite .grok/config.toml byte-identically" "$TMP_DIR/scope-y2.out"
  fi
  if [ "$(grep -c '^\[mcp_servers\.moe\]' "$SCOPE_Y_CFG")" -ne 1 ] || [ "$(grep -c '^\[mcp_servers\.serena\]' "$SCOPE_Y_CFG")" -ne 1 ]; then
    cat "$SCOPE_Y_CFG" >&2 || true
    scope_fail Y "the merge must not duplicate the moe/serena tables" "$TMP_DIR/scope-y2.out"
  fi
  # -- serena iff resolvable: without MOE_SERENA_PATH the wrapper falls back to
  # ~/.local/bin/serena then PATH (HOME is the harness home); mirror that.
  if [ -x "$HOME_DIR/.local/bin/serena" ] || command -v serena >/dev/null 2>&1; then
    scope_y_expect_serena=1
  else
    scope_y_expect_serena=0
  fi
  set +e
  FAKE_TASK_STATUS=REVIEW \
    run_scope_wrapper "$SCOPE_Y_DIR" "$TMP_DIR/scope-y3.out" "$GROK_CLI" worker worker-scope-y --grok-exec
  scope_y3_code=$?
  set -e
  [ "$scope_y3_code" -eq 0 ] || scope_fail Y "third wrapper run exited with $scope_y3_code" "$TMP_DIR/scope-y3.out"
  if [ "$scope_y_expect_serena" -eq 1 ]; then
    if ! grep -Fq '[mcp_servers.serena]' "$SCOPE_Y_CFG" || grep -Fq -- 'fake-serena' "$SCOPE_Y_CFG"; then
      cat "$SCOPE_Y_CFG" >&2 || true
      scope_fail Y "with Serena resolvable the serena table must be refreshed from the resolved binary" "$TMP_DIR/scope-y3.out"
    fi
  else
    if grep -Fq '[mcp_servers.serena' "$SCOPE_Y_CFG"; then
      cat "$SCOPE_Y_CFG" >&2 || true
      scope_fail Y "without Serena the stale serena table must be stripped" "$TMP_DIR/scope-y3.out"
    fi
  fi
  if ! grep -Fq '[mcp_servers.moe]' "$SCOPE_Y_CFG"; then
    scope_fail Y "the moe table must survive the serena-less rewrite" "$TMP_DIR/scope-y3.out"
  fi
  # -- polarity: an architect goes interactive (positional pointer prompt, no
  # --prompt-file), and --grok-exec forces it headless.
  rm -f "$GROK_ARGS_FILE"
  set +e
  FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Y_DIR" "$TMP_DIR/scope-y4.out" "$GROK_CLI" architect architect-scope-y
  scope_y4_code=$?
  set -e
  [ "$scope_y4_code" -eq 0 ] || scope_fail Y "architect wrapper run exited with $scope_y4_code" "$TMP_DIR/scope-y4.out"
  if ! grep -Fq 'Grok mode: interactive' "$TMP_DIR/scope-y4.out"; then
    scope_fail Y "an architect must default to the interactive grok TUI" "$TMP_DIR/scope-y4.out"
  fi
  if grep -Fqx -- '--prompt-file' "$GROK_ARGS_FILE" || grep -Fqx -- '--yolo' "$GROK_ARGS_FILE"; then
    cat "$GROK_ARGS_FILE" >&2 || true
    scope_fail Y "the interactive TUI must not receive --prompt-file/--yolo" "$TMP_DIR/scope-y4.out"
  fi
  if ! grep -Fqx -- '--cwd' "$GROK_ARGS_FILE" || ! grep -Fq 'Session context (routed mentions, pre-flight data) is in' "$GROK_ARGS_FILE"; then
    cat "$GROK_ARGS_FILE" >&2 || true
    scope_fail Y "the interactive TUI must get --cwd plus a positional pointer prompt" "$TMP_DIR/scope-y4.out"
  fi
  rm -f "$GROK_ARGS_FILE"
  set +e
  FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Y_DIR" "$TMP_DIR/scope-y5.out" "$GROK_CLI" architect architect-scope-y --grok-exec
  scope_y5_code=$?
  set -e
  [ "$scope_y5_code" -eq 0 ] || scope_fail Y "architect --grok-exec run exited with $scope_y5_code" "$TMP_DIR/scope-y5.out"
  if ! grep -Fq 'Grok mode: headless (--prompt-file --yolo)' "$TMP_DIR/scope-y5.out" || ! grep -Fqx -- '--prompt-file' "$GROK_ARGS_FILE"; then
    cat "$GROK_ARGS_FILE" >&2 || true
    scope_fail Y "--grok-exec must force an architect headless" "$TMP_DIR/scope-y5.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario Y] ok"

  # Scenario Z -- the codex CLI headless launch. A fake CLI literally named
  # `codex` (detection keys on the command basename) records its argv.
  # Default exec and interactive launches use --yolo. An explicit
  # sandbox overrides it. Check probe, banner, exit and config too.
  echo "[scenario Z] codex CLI: headless exec argv without --full-auto, MOE_CODEX_SANDBOX, exit propagation, DENY tier, polarity"
  CODEX_CLI="$TMP_DIR/codex"
  CODEX_ARGS_FILE="$TMP_DIR/codex-args.txt"
  # Appends (the wrapper may invoke codex more than once per launch: the argv
  # probe, then --version, then the real launch); each run rm -f's the file.
  # FAKE_CODEX_REJECT_ARGV=1 makes every invocation fail the way clap does for
  # a flag the installed CLI no longer accepts.
  cat > "$CODEX_CLI" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" >> "$CODEX_ARGS_FILE"
if [ "\${FAKE_CODEX_REJECT_ARGV:-}" = "1" ]; then
  echo "error: unexpected argument '--sandbox' found" >&2
  exit 2
fi
exit "\${FAKE_CODEX_EXIT:-0}"
EOF
  chmod +x "$CODEX_CLI"
  SCOPE_Z_DIR="$TMP_DIR/scope-z"
  make_scope_project "$SCOPE_Z_DIR" '["owned-a.txt"]'
  echo owned-a > "$SCOPE_Z_DIR/owned-a.txt"
  SCOPE_Z_CFG="$SCOPE_Z_DIR/.codex/config.toml"
  rm -f "$CODEX_ARGS_FILE"
  set +e
  # Operator env that would change the argv/TOML the needles below assert is
  # scrubbed for the run.
  (
    unset MOE_CODEX_SANDBOX MOE_CODEX_REASONING_EFFORT MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC MOE_DAEMON_HOST
    MOE_SERENA_PATH="$FAKE_SERENA" FAKE_CODEX_EXIT=5 FAKE_TASK_STATUS=WORKING \
      run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z.out" "$CODEX_CLI" worker worker-scope-z --codex-exec
  )
  scope_z_code=$?
  set -e
  [ "$scope_z_code" -eq 0 ] || scope_fail Z "wrapper exited with $scope_z_code" "$TMP_DIR/scope-z.out"
  # -- headless argv --
  [ -f "$CODEX_ARGS_FILE" ] || scope_fail Z "the fake codex CLI was never launched" "$TMP_DIR/scope-z.out"
  if grep -Fqx -- '--full-auto' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "codex 0.147+ rejects --full-auto; it must never be on argv" "$TMP_DIR/scope-z.out"
  fi
  # The workerId rides a complete moe server table: codex 0.163's TUI rejects a
  # partial dotted `mcp_servers.moe.env.MOE_WORKER_ID=` override at bootstrap.
  if grep -Fq -- 'disabled_tools=' "$CODEX_ARGS_FILE"; then scope_fail Z "planner exclusions leaked into the worker" "$TMP_DIR/scope-z.out"; fi
  if ! grep -Eqx -- 'mcp_servers\.moe=\{command=.*MOE_WORKER_ID="worker-scope-z"\}\}' "$CODEX_ARGS_FILE" \
     || grep -Fq -- 'mcp_servers.moe.env.MOE_WORKER_ID=' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "expected the workerId inside a complete mcp_servers.moe={command=...} override on the codex argv" "$TMP_DIR/scope-z.out"
  fi
  for flag in 'exec' '-C' '--json' '--yolo' '--skip-git-repo-check' '-c' 'approvals_reviewer=user'; do
    if ! grep -Fqx -- "$flag" "$CODEX_ARGS_FILE"; then
      cat "$CODEX_ARGS_FILE" >&2 || true
      scope_fail Z "expected [$flag] on the headless codex argv" "$TMP_DIR/scope-z.out"
    fi
  done
  # Put --yolo on the exec subcommand and omit the conflicting --sandbox.
  scope_z_exec_ln="$(grep -Fnx -- 'exec' "$CODEX_ARGS_FILE" | head -n1 | cut -d: -f1)"
  scope_z_sandbox_ln="$(grep -Fnx -- '--yolo' "$CODEX_ARGS_FILE" | head -n1 | cut -d: -f1)"
  if grep -Fqx -- '--sandbox' "$CODEX_ARGS_FILE" || [ -z "$scope_z_exec_ln" ] || [ -z "$scope_z_sandbox_ln" ] || [ "$scope_z_sandbox_ln" -le "$scope_z_exec_ln" ]; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "--yolo must follow exec and exclude --sandbox" "$TMP_DIR/scope-z.out"
  fi
  # The banner is what the launch-failure hint tells the operator to re-run by
  # hand, so it must carry the seat override and the reviewer pin too.
  if ! grep -Fq 'Command: ' "$TMP_DIR/scope-z.out" || ! grep -Fq -- '--yolo' "$TMP_DIR/scope-z.out" \
     || ! grep -Fq -- "-c 'mcp_servers.moe={command=" "$TMP_DIR/scope-z.out" || ! grep -Fq -- 'MOE_WORKER_ID="worker-scope-z"}}'"'" "$TMP_DIR/scope-z.out" || ! grep -Fq -- '-c approvals_reviewer=user exec --json -C' "$TMP_DIR/scope-z.out"; then
    scope_fail Z "expected the Command banner to show the seat override, the reviewer pin and --yolo" "$TMP_DIR/scope-z.out"
  fi
  if ! grep -Fq 'compare the flags with the installed CLI help' "$TMP_DIR/scope-z.out"; then
    scope_fail Z "a fast non-zero exit must print the launch-failure argv hint" "$TMP_DIR/scope-z.out"
  fi
  # -- config writer --
  [ -f "$SCOPE_Z_CFG" ] || scope_fail Z "expected .codex/config.toml to be written at pre-flight" "$TMP_DIR/scope-z.out"
  for needle in '[mcp_servers.moe]' '[mcp_servers.moe.env]' 'startup_timeout_sec = 120' 'tool_timeout_sec = 720' 'model_instructions_file = "agent-instructions.md"' 'model_reasoning_effort = "xhigh"' 'default_tools_approval_mode = "approve"'; do
    if ! grep -Fq -- "$needle" "$SCOPE_Z_CFG"; then
      cat "$SCOPE_Z_CFG" >&2 || true
      scope_fail Z "expected [$needle] in .codex/config.toml" "$TMP_DIR/scope-z.out"
    fi
  done
  # codex 0.148+ rejects un-annotated MCP tools under approval never + a sandbox;
  # the pre-approval must be pinned on BOTH servers (moe and serena).
  if [ "$(grep -Fc -- 'default_tools_approval_mode = "approve"' "$SCOPE_Z_CFG")" -ne 2 ]; then
    cat "$SCOPE_Z_CFG" >&2 || true
    scope_fail Z "default_tools_approval_mode = \"approve\" must be pinned on both the moe and serena servers in .codex/config.toml" "$TMP_DIR/scope-z.out"
  fi
  [ -f "$SCOPE_Z_DIR/.codex/agent-instructions.md" ] || scope_fail Z "expected .codex/agent-instructions.md to be written" "$TMP_DIR/scope-z.out"
  # -- exit propagation + DENY tier --
  if ! grep -Fq 'worker session ended: task=task-postflight (CLI exit=5)' "$SCOPE_Z_DIR/.moe/messages/chan-general.jsonl"; then
    cat "$SCOPE_Z_DIR/.moe/messages/chan-general.jsonl" >&2 || true
    scope_fail Z "a non-zero codex exit must propagate into the session-ended line (CLI exit=5)" "$TMP_DIR/scope-z.out"
  fi
  # Pin the checkpoint itself first (ps1 twin parity): without it a landing that
  # silently produced nothing would leave HEAD at the seed commit and the DENY
  # check below would pass for the wrong reason.
  scope_z_subject="$(git -C "$SCOPE_Z_DIR" log -1 --pretty=%s)"
  if [ "$scope_z_subject" != "wip(task-postflight): Postflight smoke [status=WORKING role=worker cli-exit=5]" ]; then
    scope_fail Z "unexpected checkpoint subject [$scope_z_subject]" "$TMP_DIR/scope-z.out"
  fi
  scope_z_files="$(committed_paths "$SCOPE_Z_DIR")"
  if [ "$scope_z_files" != "owned-a.txt " ]; then
    scope_fail Z "the checkpoint must contain ONLY the owned path; got [$scope_z_files]" "$TMP_DIR/scope-z.out"
  fi
  if git -C "$SCOPE_Z_DIR" cat-file -e HEAD:.codex/config.toml 2>/dev/null; then
    scope_fail Z ".codex/config.toml reached HEAD -- it must be DENY-tier excluded" "$TMP_DIR/scope-z.out"
  fi
  # -- MOE_CODEX_SANDBOX reaches argv verbatim --
  rm -f "$CODEX_ARGS_FILE"
  set +e
  MOE_CODEX_SANDBOX=workspace-write MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z2.out" "$CODEX_CLI" worker worker-scope-z --codex-exec
  scope_z2_code=$?
  set -e
  [ "$scope_z2_code" -eq 0 ] || scope_fail Z "second wrapper run exited with $scope_z2_code" "$TMP_DIR/scope-z2.out"
  if ! grep -Fqx -- 'workspace-write' "$CODEX_ARGS_FILE" || ! grep -Fqx -- '--sandbox' "$CODEX_ARGS_FILE" || grep -Fqx -- '--yolo' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "MOE_CODEX_SANDBOX=workspace-write must reach argv as --sandbox workspace-write" "$TMP_DIR/scope-z2.out"
  fi
  # -- inherit drops the flag --
  rm -f "$CODEX_ARGS_FILE"
  set +e
  MOE_CODEX_SANDBOX=inherit MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z3.out" "$CODEX_CLI" worker worker-scope-z --codex-exec
  scope_z3_code=$?
  set -e
  [ "$scope_z3_code" -eq 0 ] || scope_fail Z "inherit wrapper run exited with $scope_z3_code" "$TMP_DIR/scope-z3.out"
  if grep -Fqx -- '--yolo' "$CODEX_ARGS_FILE" || grep -Fqx -- '--sandbox' "$CODEX_ARGS_FILE" || grep -Fqx -- '--full-auto' "$CODEX_ARGS_FILE" || ! grep -Fqx -- 'exec' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "MOE_CODEX_SANDBOX=inherit must launch exec with no --sandbox flag" "$TMP_DIR/scope-z3.out"
  fi
  # -- an unknown value warns and falls back --
  rm -f "$CODEX_ARGS_FILE"
  set +e
  MOE_CODEX_SANDBOX=typo MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z4.out" "$CODEX_CLI" worker worker-scope-z --codex-exec
  scope_z4_code=$?
  set -e
  [ "$scope_z4_code" -eq 0 ] || scope_fail Z "unknown-sandbox wrapper run exited with $scope_z4_code" "$TMP_DIR/scope-z4.out"
  if ! grep -Fq "MOE_CODEX_SANDBOX='typo' is not one of read-only | workspace-write | danger-full-access | yolo | inherit; using --yolo." "$TMP_DIR/scope-z4.out"; then
    scope_fail Z "an unknown MOE_CODEX_SANDBOX must warn and fall back" "$TMP_DIR/scope-z4.out"
  fi
  if ! grep -Fqx -- '--yolo' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "the fallback must be --yolo" "$TMP_DIR/scope-z4.out"
  fi
  # A Codex planner must end its turn after one plan.
  rm -f "$CODEX_ARGS_FILE"
  set +e
  MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z5.out" "$CODEX_CLI" architect architect-scope-z
  scope_z5_code=$?
  set -e
  [ "$scope_z5_code" -eq 0 ] || scope_fail Z "architect wrapper run exited with $scope_z5_code" "$TMP_DIR/scope-z5.out"
  for flag in 'exec' '--json' '--yolo' '-C'; do
    grep -Fqx -- "$flag" "$CODEX_ARGS_FILE" || scope_fail Z "architect missing $flag" "$TMP_DIR/scope-z5.out"
  done
  planner_prompt="$(tail -n1 "$CODEX_ARGS_FILE")"
  if [[ "$planner_prompt" != *'One-shot session:'* || "$planner_prompt" != *'moe.submit_plan'* || "$planner_prompt" == *'moe.claim_next_task'* ]]; then
    scope_fail Z "architect must plan one task and leave the next claim to the wrapper" "$TMP_DIR/scope-z5.out"
  fi
  if ! grep -Fq -- 'disabled_tools=["moe.claim_next_task","moe.wait_for_task"]' "$CODEX_ARGS_FILE"; then
    scope_fail Z "only the wrapper may claim or wait for another plan" "$TMP_DIR/scope-z5.out"
  fi
  # The planner's per-process override must retain its runner identity.
  scope_z5_identity="$(sed -n 's/^Runner identity: processStartedAt=\(.*\) host=\(.*\)$/MOE_RUNNER_PROCESS_STARTED_AT="\1",MOE_RUNNER_HOST="\2"/p' "$TMP_DIR/scope-z5.out" | head -n1)"
  if [ -z "$scope_z5_identity" ] || ! grep -Fq -- "MOE_WORKER_ID=\"architect-scope-z\",$scope_z5_identity}}" "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "an architect's codex override must carry the runner identity after its workerId" "$TMP_DIR/scope-z5.out"
  fi
  # -- polarity: a worker without --codex-exec defaults to headless exec
  # (b7f9570, 2026-09-24: the codex TUI never exits on its own, so an
  # interactive worker landed one row and then idled); --interactive forces
  # the TUI back. This pin still asserted the 2026-09-07 TUI default, which
  # kept CI red at scenario Z from b7f9570 on. --
  rm -f "$CODEX_ARGS_FILE"
  set +e
  MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z5b.out" "$CODEX_CLI" worker worker-scope-z
  scope_z5b_code=$?
  set -e
  [ "$scope_z5b_code" -eq 0 ] || scope_fail Z "worker default wrapper run exited with $scope_z5b_code" "$TMP_DIR/scope-z5b.out"
  if ! grep -Fqx -- 'exec' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "a worker without --codex-exec must default to headless codex exec (b7f9570)" "$TMP_DIR/scope-z5b.out"
  fi
  rm -f "$CODEX_ARGS_FILE"
  set +e
  MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z5c.out" "$CODEX_CLI" worker worker-scope-z --interactive
  scope_z5c_code=$?
  set -e
  [ "$scope_z5c_code" -eq 0 ] || scope_fail Z "worker --interactive wrapper run exited with $scope_z5c_code" "$TMP_DIR/scope-z5c.out"
  if ! grep -Fqx -- '--yolo' "$CODEX_ARGS_FILE" || grep -Fqx -- 'exec' "$CODEX_ARGS_FILE" || grep -Fqx -- '--sandbox' "$CODEX_ARGS_FILE" || grep -Fqx -- 'approvals_reviewer=user' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "a worker with --interactive must get the interactive codex TUI (no exec / --sandbox / reviewer pin)" "$TMP_DIR/scope-z5c.out"
  fi
  rm -f "$CODEX_ARGS_FILE"
  MOE_SERENA_PATH="$FAKE_SERENA" run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z-governor.out" \
    "$CODEX_CLI" governor governor-scope-z || scope_fail Z "default governor launch failed" "$TMP_DIR/scope-z-governor.out"
  if grep -Eq '^(exec|--sandbox)$|disabled_tools=|One-shot session:' "$CODEX_ARGS_FILE" \
    || [ "$(grep -Fxc -- '--yolo' "$CODEX_ARGS_FILE")" != 1 ] \
    || ! grep -Fq "moe.chat_wait with channels=['#governors']" "$CODEX_ARGS_FILE"; then
    scope_fail Z "a default governor needs the interactive governance loop and one --yolo" "$TMP_DIR/scope-z-governor.out"
  fi
  # A custom command already passing --yolo must not get a duplicate.
  rm -f "$CODEX_ARGS_FILE"
  MOE_SERENA_PATH="$FAKE_SERENA" run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z-governor.out" \
    "\"$CODEX_CLI\" --yolo" governor governor-scope-z || scope_fail Z "governor launch failed" "$TMP_DIR/scope-z-governor.out"
  if grep -Fqx -- 'exec' "$CODEX_ARGS_FILE" || [ "$(grep -Fxc -- '--yolo' "$CODEX_ARGS_FILE")" != 1 ]; then
    scope_fail Z "governor must get the TUI with exactly one --yolo" "$TMP_DIR/scope-z-governor.out"
  fi
  # -- argv probe: a CLI that rejects the launch argv (the --full-auto class of
  # break) must stop the seat with MOE_CLI_ARGV_REJECTED + a #general
  # escalation and never launch the prompt, instead of relaunch-looping --
  rm -f "$CODEX_ARGS_FILE"
  set +e
  FAKE_CODEX_REJECT_ARGV=1 MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z6.out" "$CODEX_CLI" worker worker-scope-z --codex-exec
  scope_z6_code=$?
  set -e
  [ "$scope_z6_code" -ne 0 ] || scope_fail Z "a rejected argv must make the wrapper exit non-zero (got 0)" "$TMP_DIR/scope-z6.out"
  if ! grep -Fq 'MOE_CLI_ARGV_REJECTED' "$TMP_DIR/scope-z6.out" || ! grep -Fq -- "unexpected argument '--sandbox' found" "$TMP_DIR/scope-z6.out"; then
    scope_fail Z "expected MOE_CLI_ARGV_REJECTED with the CLI's own error line" "$TMP_DIR/scope-z6.out"
  fi
  if grep -Fq '[launch-failure]' "$TMP_DIR/scope-z6.out"; then
    scope_fail Z "a rejected argv must not reach the launch-failure backoff" "$TMP_DIR/scope-z6.out"
  fi
  [ -f "$CODEX_ARGS_FILE" ] || scope_fail Z "the argv probe never ran" "$TMP_DIR/scope-z6.out"
  if ! grep -Fqx -- '--help' "$CODEX_ARGS_FILE" || grep -Fq 'Task task-postflight is claimed' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "the probe must run the real argv plus --help and the prompt must never be launched" "$TMP_DIR/scope-z6.out"
  fi
  if ! grep -Fq 'MOE_CLI_ARGV_REJECTED' "$SCOPE_Z_DIR/.moe/messages/chan-general.jsonl"; then
    cat "$SCOPE_Z_DIR/.moe/messages/chan-general.jsonl" >&2 || true
    scope_fail Z "a rejected argv must be escalated to #general" "$TMP_DIR/scope-z6.out"
  fi
  # -- MOE_DISABLE_ARGV_PROBE=1 skips the probe: the launch proceeds and the
  # rejection surfaces through the ordinary launch-failure path --
  rm -f "$CODEX_ARGS_FILE"
  set +e
  FAKE_CODEX_REJECT_ARGV=1 MOE_DISABLE_ARGV_PROBE=1 MOE_SERENA_PATH="$FAKE_SERENA" FAKE_TASK_STATUS=WORKING \
    run_scope_wrapper "$SCOPE_Z_DIR" "$TMP_DIR/scope-z7.out" "$CODEX_CLI" worker worker-scope-z --codex-exec
  scope_z7_code=$?
  set -e
  [ "$scope_z7_code" -eq 0 ] || scope_fail Z "with the probe disabled the wrapper run exited with $scope_z7_code" "$TMP_DIR/scope-z7.out"
  if grep -Fq 'MOE_CLI_ARGV_REJECTED' "$TMP_DIR/scope-z7.out" || ! grep -Fq '[launch-failure]' "$TMP_DIR/scope-z7.out"; then
    scope_fail Z "MOE_DISABLE_ARGV_PROBE=1 must skip the probe and fall through to the launch-failure path" "$TMP_DIR/scope-z7.out"
  fi
  if grep -Fqx -- '--help' "$CODEX_ARGS_FILE" || ! grep -Fq 'Task task-postflight is claimed' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z "with the probe disabled the real prompt must be launched and no --help probe issued" "$TMP_DIR/scope-z7.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario Z] ok"

  # Scenario Z2 -- the bash Codex launcher must mirror the PowerShell twin's
  # per-seat instructions file. The fake binary captures the model override
  # and copies the file while it is still alive; the wrapper must then remove
  # the file after both headless and interactive launches. TMPDIR is explicit
  # so this also proves the file is not written into the project or a shared
  # role-document path.
  echo "[scenario Z2] bash Codex CLI: per-seat instructions for headless and TUI"
  CODEX_CLI="$TMP_DIR/codex"
  CODEX_ARGS_FILE="$TMP_DIR/codex-args.txt"
  CODEX_PATH_FILE="$TMP_DIR/codex-instructions-path.txt"
  CODEX_INSTRUCTIONS_COPY="$TMP_DIR/codex-instructions-copy.md"
  CODEX_CONTEXT_COPY="$TMP_DIR/codex-context-copy.md"
  CODEX_TMP_DIR="$TMP_DIR/codex-tmp"
  mkdir -p "$CODEX_TMP_DIR"
  cat > "$CODEX_CLI" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$CODEX_ARGS_FILE"
prev=""
for arg in "\$@"; do
  if [[ "\$arg" == model_instructions_file=* ]]; then
    path="\${arg#model_instructions_file=}"
    printf '%s\n' "\$path" > "$CODEX_PATH_FILE"
    if [ -f "\$path" ]; then cp "\$path" "$CODEX_INSTRUCTIONS_COPY"; fi
  fi
  if [[ "\$arg" == 'First read the private session context file at '* ]]; then
    context="\${arg#First read the private session context file at }"
    context="\${context%%. It contains*}"
    cp "\$context" "$CODEX_CONTEXT_COPY"
  fi
  prev="\$arg"
done
exit 0
EOF
  chmod +x "$CODEX_CLI"
  rm -f "$CODEX_ARGS_FILE" "$CODEX_PATH_FILE" "$CODEX_INSTRUCTIONS_COPY"
  set +e
  (
    TMPDIR="$CODEX_TMP_DIR" PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
      "$WRAPPER" \
      --project "$PROJECT_DIR" \
      --worker-id codex-headless \
      --role worker \
      --team Smoke \
      --no-start-daemon \
      --command "$CODEX_CLI" \
      --codex-exec \
      --no-loop \
      --poll-interval 0 \
      >"$TMP_DIR/wrapper-codex-headless.out" 2>&1
  )
  codex_headless_code=$?
  set -e
  [ "$codex_headless_code" -eq 0 ] || scope_fail Z2 "headless Codex wrapper exited with $codex_headless_code" "$TMP_DIR/wrapper-codex-headless.out"
  [ -f "$CODEX_ARGS_FILE" ] || scope_fail Z2 "the fake headless Codex CLI was never launched" "$TMP_DIR/wrapper-codex-headless.out"
  if ! grep -Fq 'model_instructions_file=' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z2 "headless Codex argv is missing model_instructions_file" "$TMP_DIR/wrapper-codex-headless.out"
  fi
  [ -f "$CODEX_PATH_FILE" ] || scope_fail Z2 "headless Codex did not receive an instructions path" "$TMP_DIR/wrapper-codex-headless.out"
  CODEX_HEADLESS_PATH="$(cat "$CODEX_PATH_FILE")"
  case "$CODEX_HEADLESS_PATH" in
    "$CODEX_TMP_DIR"/*) : ;;
    *) echo "received path: $CODEX_HEADLESS_PATH" >&2; scope_fail Z2 "headless instructions path is not under TMPDIR" "$TMP_DIR/wrapper-codex-headless.out" ;;
  esac
  [ -f "$CODEX_INSTRUCTIONS_COPY" ] || scope_fail Z2 "headless Codex could not read its per-seat file" "$TMP_DIR/wrapper-codex-headless.out"
  for needle in 'Role: worker'; do
    if ! grep -Fq -- "$needle" "$CODEX_INSTRUCTIONS_COPY"; then
      scope_fail Z2 "headless instructions file is missing [$needle]" "$TMP_DIR/wrapper-codex-headless.out"
    fi
  done
  grep -Fq 'Claimed task id: task-resume' "$CODEX_CONTEXT_COPY" || scope_fail Z2 'private user context is missing task binding' "$TMP_DIR/wrapper-codex-headless.out"
  if grep -Fq 'Claimed task id:' "$CODEX_INSTRUCTIONS_COPY"; then
    scope_fail Z2 'task context polluted the stable system instructions' "$TMP_DIR/wrapper-codex-headless.out"
  fi
  if [ -e "$CODEX_HEADLESS_PATH" ]; then
    scope_fail Z2 "headless per-seat instructions file was not removed after exit" "$TMP_DIR/wrapper-codex-headless.out"
  fi

  rm -f "$CODEX_ARGS_FILE" "$CODEX_PATH_FILE" "$CODEX_INSTRUCTIONS_COPY"
  set +e
  (
    TMPDIR="$CODEX_TMP_DIR" PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_CLAIM_MODE=resume timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
      "$WRAPPER" \
      --project "$PROJECT_DIR" \
      --worker-id codex-tui \
      --role worker \
      --team Smoke \
      --no-start-daemon \
      --command "$CODEX_CLI" \
      --interactive \
      --no-loop \
      --poll-interval 0 \
      >"$TMP_DIR/wrapper-codex-tui.out" 2>&1
  )
  codex_tui_code=$?
  set -e
  [ "$codex_tui_code" -eq 0 ] || scope_fail Z2 "interactive Codex wrapper exited with $codex_tui_code" "$TMP_DIR/wrapper-codex-tui.out"
  [ -f "$CODEX_ARGS_FILE" ] || scope_fail Z2 "the fake interactive Codex CLI was never launched" "$TMP_DIR/wrapper-codex-tui.out"
  if ! grep -Fq 'model_instructions_file=' "$CODEX_ARGS_FILE"; then
    cat "$CODEX_ARGS_FILE" >&2 || true
    scope_fail Z2 "interactive Codex argv is missing model_instructions_file" "$TMP_DIR/wrapper-codex-tui.out"
  fi
  [ -f "$CODEX_PATH_FILE" ] || scope_fail Z2 "interactive Codex did not receive an instructions path" "$TMP_DIR/wrapper-codex-tui.out"
  CODEX_TUI_PATH="$(cat "$CODEX_PATH_FILE")"
  case "$CODEX_TUI_PATH" in
    "$CODEX_TMP_DIR"/*) : ;;
    *) echo "received path: $CODEX_TUI_PATH" >&2; scope_fail Z2 "interactive instructions path is not under TMPDIR" "$TMP_DIR/wrapper-codex-tui.out" ;;
  esac
  [ -f "$CODEX_INSTRUCTIONS_COPY" ] || scope_fail Z2 "interactive Codex could not read its per-seat file" "$TMP_DIR/wrapper-codex-tui.out"
  if ! grep -Fq -- 'Claimed task id: task-resume' "$CODEX_CONTEXT_COPY"; then
    scope_fail Z2 "interactive private context file is missing task binding" "$TMP_DIR/wrapper-codex-tui.out"
  fi
  if [ -e "$CODEX_TUI_PATH" ]; then
    scope_fail Z2 "interactive per-seat instructions file was not removed after exit" "$TMP_DIR/wrapper-codex-tui.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario Z2] ok"

  # Scenario AA -- the reproduction. No claimable task, single-shot run (the
  # harness always passes --no-loop, which is exactly the shape whose fast path
  # used to be gated off): the wrapper must do its own waiting and launch
  # NOTHING rather than hand a CLI a prompt telling it to claim. A CLI that ran
  # here would have edited with no baseline and landed nothing.
  echo "[scenario AA] a taskless single-shot run never launches an unbound CLI"
  SCOPE_AA_DIR="$TMP_DIR/scope-aa"
  make_scope_project "$SCOPE_AA_DIR" '[]'
  set +e
  # The single-shot wait is bounded by MOE_TASKLESS_WAIT_SEC; 5s keeps the
  # scenario inside the harness's per-wrapper timeout instead of idling for the
  # 300s production default.
  FAKE_CLAIM_MODE=idle MOE_TASKLESS_WAIT_SEC=5 run_scope_wrapper "$SCOPE_AA_DIR" "$TMP_DIR/scope-aa.out" "$FILE_CLI" worker worker-scope-aa
  scope_aa_code=$?
  set -e
  FAKE_CLAIM_MODE=""
  [ "$scope_aa_code" -eq 0 ] || scope_fail AA "wrapper exited with $scope_aa_code" "$TMP_DIR/scope-aa.out"
  if [ -f "$SCOPE_AA_DIR/session-new.txt" ]; then
    scope_fail AA "a CLI was launched with no task bound -- it would edit with no baseline and land nothing" "$TMP_DIR/scope-aa.out"
  fi
  grep -Fq 'MOE_TASKLESS_NO_LAUNCH reason=idle' "$TMP_DIR/scope-aa.out" \
    || scope_fail AA "the suppressed launch must be named, not silent" "$TMP_DIR/scope-aa.out"
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AA] ok"

  # Scenario AB -- the adoption alarm. The one legitimate taskless launch is a
  # chat-only session answering a routed mention; it holds no task and so has no
  # baseline by design. If it nonetheless ends holding one and left the tree
  # dirty, the wrapper must REFUSE under a named code, leave the bytes alone
  # (no invented baseline, no staging) and page #governors.
  echo "[scenario AB] a chat-only session that adopts a task refuses to land, loudly"
  SCOPE_AB_DIR="$TMP_DIR/scope-ab"
  make_scope_project "$SCOPE_AB_DIR" '[]'
  echo peer-base > "$SCOPE_AB_DIR/peer-mod.txt"
  git -C "$SCOPE_AB_DIR" add peer-mod.txt >/dev/null
  git -C "$SCOPE_AB_DIR" commit -qm peer-base >/dev/null
  echo peer-dirty > "$SCOPE_AB_DIR/peer-mod.txt"
  scope_ab_head="$(git -C "$SCOPE_AB_DIR" rev-parse HEAD)"
  set +e
  FAKE_CLAIM_MODE=idle FAKE_MENTION=1 FAKE_ADOPTED_TASK_ID=task-adopted MOE_TASKLESS_WAIT_SEC=5 \
    run_scope_wrapper "$SCOPE_AB_DIR" "$TMP_DIR/scope-ab.out" "$FILE_CLI" worker worker-scope-ab
  scope_ab_code=$?
  set -e
  FAKE_CLAIM_MODE=""; FAKE_MENTION=""; FAKE_ADOPTED_TASK_ID=""
  [ "$scope_ab_code" -eq 0 ] || scope_fail AB "wrapper exited with $scope_ab_code" "$TMP_DIR/scope-ab.out"
  [ -f "$SCOPE_AB_DIR/session-new.txt" ] \
    || scope_fail AB "the chat-only session was never launched, so the adoption path was not exercised" "$TMP_DIR/scope-ab.out"
  grep -Fq 'MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=task-adopted' "$TMP_DIR/scope-ab.out" \
    || scope_fail AB "an adopted task with a dirty tree must refuse under the named code, not exit silently" "$TMP_DIR/scope-ab.out"
  if [ "$(git -C "$SCOPE_AB_DIR" rev-parse HEAD)" != "$scope_ab_head" ]; then
    scope_fail AB "the refusal still moved the branch -- nothing may land without a baseline" "$TMP_DIR/scope-ab.out"
  fi
  if ! git -C "$SCOPE_AB_DIR" status --porcelain | grep -q '^?? session-new\.txt$'; then
    git -C "$SCOPE_AB_DIR" status --porcelain >&2 || true
    scope_fail AB "the adopted session's bytes must stay in the working tree, unstaged" "$TMP_DIR/scope-ab.out"
  fi
  if ! git -C "$SCOPE_AB_DIR" status --porcelain | grep -q '^ M peer-mod\.txt$'; then
    git -C "$SCOPE_AB_DIR" status --porcelain >&2 || true
    scope_fail AB "the peer's dirty file must be untouched by the refusal" "$TMP_DIR/scope-ab.out"
  fi
  grep -Fq 'MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=task-adopted' "$SCOPE_AB_DIR/.moe/messages/chan-general.jsonl" \
    || scope_fail AB "the refusal must page #governors, not just print" "$TMP_DIR/scope-ab.out"
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AB] ok"

  # Scenario AB2 -- the retained hold is not an adoption. A seat whose own task
  # is BLOCKED (a resource wait) relaunches notification-only to answer a routed
  # mention; at exit it still holds that same task, so the binding is RETAINED.
  # The refusal must still print (nothing may land without a baseline) but must
  # NOT page #governors: every such relaunch found the same foreign shared dirt,
  # and the page carried no news (7 in one hour on 2026-09-30).
  echo "[scenario AB2] a notification-only relaunch onto a retained BLOCKED hold refuses quietly"
  SCOPE_AB2_DIR="$TMP_DIR/scope-ab2"
  make_scope_project "$SCOPE_AB2_DIR" '[]'
  echo peer-base > "$SCOPE_AB2_DIR/peer-mod.txt"
  git -C "$SCOPE_AB2_DIR" add peer-mod.txt >/dev/null
  git -C "$SCOPE_AB2_DIR" commit -qm peer-base >/dev/null
  echo peer-dirty > "$SCOPE_AB2_DIR/peer-mod.txt"
  scope_ab2_head="$(git -C "$SCOPE_AB2_DIR" rev-parse HEAD)"
  set +e
  FAKE_CLAIM_MODE=blocked FAKE_MENTION=1 FAKE_ADOPTED_TASK_ID=task-resume MOE_TASKLESS_WAIT_SEC=5 \
    run_scope_wrapper "$SCOPE_AB2_DIR" "$TMP_DIR/scope-ab2.out" "$FILE_CLI" worker worker-scope-ab2
  scope_ab2_code=$?
  set -e
  FAKE_CLAIM_MODE=""; FAKE_MENTION=""; FAKE_ADOPTED_TASK_ID=""
  [ "$scope_ab2_code" -eq 0 ] || scope_fail AB2 "wrapper exited with $scope_ab2_code" "$TMP_DIR/scope-ab2.out"
  [ -f "$SCOPE_AB2_DIR/session-new.txt" ] \
    || scope_fail AB2 "the notification-only session was never launched, so the retained path was not exercised" "$TMP_DIR/scope-ab2.out"
  grep -Fq 'MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=task-resume worker=worker-scope-ab2 binding=retained' "$TMP_DIR/scope-ab2.out" \
    || scope_fail AB2 "the retained hold must still refuse under the named code with binding=retained" "$TMP_DIR/scope-ab2.out"
  if [ "$(git -C "$SCOPE_AB2_DIR" rev-parse HEAD)" != "$scope_ab2_head" ]; then
    scope_fail AB2 "the refusal still moved the branch -- nothing may land without a baseline" "$TMP_DIR/scope-ab2.out"
  fi
  if ! git -C "$SCOPE_AB2_DIR" status --porcelain | grep -q '^ M peer-mod\.txt$'; then
    git -C "$SCOPE_AB2_DIR" status --porcelain >&2 || true
    scope_fail AB2 "the peer's dirty file must be untouched by the refusal" "$TMP_DIR/scope-ab2.out"
  fi
  if grep -Fq 'MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE' "$SCOPE_AB2_DIR/.moe/messages/chan-general.jsonl" 2>/dev/null; then
    scope_fail AB2 "a retained hold must not page #governors -- the relaunch edited nothing and the page carries no news" "$TMP_DIR/scope-ab2.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AB2] ok"

  # Scenario AB3 (task-ecf78687) -- a seat's OWN message is never its mention.
  # (a) The only unread message is one this seat sent, tagging itself, @all and
  # its role group: the pre-wait probe must not count it (the wrapper-side wait
  # runs) and the routed build must not list it (no notification-only session).
  # (b) Contrast: another sender's @all + role-group tag still launches one.
  echo "[scenario AB3] a seat's own role-group/@all message never wakes it"
  SCOPE_AB3_DIR="$TMP_DIR/scope-ab3"
  make_scope_project "$SCOPE_AB3_DIR" '[]'
  set +e
  FAKE_CLAIM_MODE=idle FAKE_MENTION=self MOE_TASKLESS_WAIT_SEC=5 \
    run_scope_wrapper "$SCOPE_AB3_DIR" "$TMP_DIR/scope-ab3.out" "$FILE_CLI" worker worker-scope-ab3
  scope_ab3_code=$?
  set -e
  FAKE_CLAIM_MODE=""; FAKE_MENTION=""
  [ "$scope_ab3_code" -eq 0 ] || scope_fail AB3 "wrapper exited with $scope_ab3_code" "$TMP_DIR/scope-ab3.out"
  grep -Fq 'msg-fake-self' "$SCOPE_AB3_DIR/.moe/messages/chan-general.jsonl" 2>/dev/null \
    || scope_fail AB3 "fixture: the seat's own message was never served" "$TMP_DIR/scope-ab3.out"
  if [ -f "$SCOPE_AB3_DIR/session-new.txt" ]; then
    scope_fail AB3 "the seat's own message launched a notification-only session to answer itself" "$TMP_DIR/scope-ab3.out"
  fi
  grep -Fq '[no-task] No claimable task for role worker; waiting up to 5s in the wrapper' "$TMP_DIR/scope-ab3.out" \
    || scope_fail AB3 "the pre-wait probe counted the seat's own message, so the wrapper-side wait was skipped" "$TMP_DIR/scope-ab3.out"
  grep -Fq 'MOE_TASKLESS_NO_LAUNCH reason=idle role=worker worker=worker-scope-ab3' "$TMP_DIR/scope-ab3.out" \
    || scope_fail AB3 "the suppressed launch must be named, not silent" "$TMP_DIR/scope-ab3.out"
  SCOPE_AB3B_DIR="$TMP_DIR/scope-ab3b"
  make_scope_project "$SCOPE_AB3B_DIR" '[]'
  set +e
  FAKE_CLAIM_MODE=idle FAKE_MENTION=group MOE_TASKLESS_WAIT_SEC=5 \
    run_scope_wrapper "$SCOPE_AB3B_DIR" "$TMP_DIR/scope-ab3b.out" "$FILE_CLI" worker worker-scope-ab3b
  scope_ab3b_code=$?
  set -e
  FAKE_CLAIM_MODE=""; FAKE_MENTION=""
  [ "$scope_ab3b_code" -eq 0 ] || scope_fail AB3 "(b) wrapper exited with $scope_ab3b_code" "$TMP_DIR/scope-ab3b.out"
  [ -f "$SCOPE_AB3B_DIR/session-new.txt" ] \
    || scope_fail AB3 "(b) another sender's @all/role-group tag must still launch a notification-only session" "$TMP_DIR/scope-ab3b.out"
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AB3] ok"

  # Scenarios AC/AD -- a file whose HEAD blob holds CRLF, under line-ending
  # conversion. The snapshot hashes the worktree with `hash-object`, which loads
  # no index and so normalizes CRLF to LF; `git add` into the temp index (seeded
  # from HEAD) keeps CRLF under git's safer-autocrlf rule. Comparing the two
  # dropped every edit to such a file as MOE_ATTR_CONCURRENT at every landing
  # (CQ-M01d, 71c7dbe). AC: the edit lands, as the CRLF blob git add made, under
  # each conversion mode; crlf.mjs is a source file, so the importee guard also
  # checks its staged-out blob against the temp index. AD: an edit made after
  # the snapshot still drops, a swap for a symlink to an identical copy too.
  seed_crlf_file() { # $1 = dir, $2 = autocrlf-true|autocrlf-input|text-auto, $3 = scenario letter
    local dir="$1" mode="$2"
    printf 'one\r\ntwo\r\n' > "$dir/crlf.txt"
    printf 'one\r\ntwo\r\n' > "$dir/crlf.mjs"
    git -C "$dir" -c core.autocrlf=false add crlf.txt crlf.mjs >/dev/null
    git -C "$dir" -c core.autocrlf=false commit -qm crlf-seed >/dev/null
    case "$mode" in
      autocrlf-true)  git -C "$dir" config core.autocrlf true ;;
      autocrlf-input) git -C "$dir" config core.autocrlf input ;;
      text-auto)
        git -C "$dir" config core.autocrlf false
        printf '* text=auto\n' > "$dir/.gitattributes"
        git -C "$dir" add .gitattributes >/dev/null
        git -C "$dir" commit -qm text-auto >/dev/null ;;
    esac
    case "$(git -C "$dir" cat-file blob HEAD:crlf.txt)" in
      *$'\r'*) : ;;
      *) scope_fail "$3" "fixture: HEAD:crlf.txt must hold CR bytes ($mode)" /dev/null ;;
    esac
  }

  echo "[scenario AC] an edit to a CRLF-committed file lands under autocrlf=true, autocrlf=input and text=auto"
  for scope_ac_mode in autocrlf-true autocrlf-input text-auto; do
    SCOPE_AC_DIR="$TMP_DIR/scope-ac-$scope_ac_mode"
    scope_ac_out="$TMP_DIR/scope-ac-$scope_ac_mode.out"
    make_scope_project "$SCOPE_AC_DIR" '["crlf.txt","crlf.mjs"]'
    seed_crlf_file "$SCOPE_AC_DIR" "$scope_ac_mode" AC
    printf 'one\r\ntwo edited\r\n' > "$SCOPE_AC_DIR/crlf.txt"
    printf 'one\r\ntwo edited\r\n' > "$SCOPE_AC_DIR/crlf.mjs"
    set +e
    run_scope_wrapper "$SCOPE_AC_DIR" "$scope_ac_out"
    scope_ac_code=$?
    set -e
    [ "$scope_ac_code" -eq 0 ] || scope_fail AC "$scope_ac_mode: wrapper exited with $scope_ac_code" "$scope_ac_out"
    if grep -Fq MOE_ATTR_CONCURRENT "$SCOPE_AC_DIR/.moe/record_commit.jsonl" "$scope_ac_out"; then
      cat "$SCOPE_AC_DIR/.moe/record_commit.jsonl" >&2 || true
      scope_fail AC "$scope_ac_mode: crlf.txt was dropped as MOE_ATTR_CONCURRENT" "$scope_ac_out"
    fi
    git -C "$SCOPE_AC_DIR" log -1 --pretty=%s | grep -Fq 'feat(task-postflight):' \
      || scope_fail AC "$scope_ac_mode: HEAD is not the completion -- the edit never landed" "$scope_ac_out"
    scope_ac_files="$(committed_paths "$SCOPE_AC_DIR")"
    [ "$scope_ac_files" = "crlf.mjs crlf.txt " ] \
      || scope_fail AC "$scope_ac_mode: the completion must contain exactly crlf.mjs and crlf.txt; got [$scope_ac_files]" "$scope_ac_out"
    for scope_ac_file in crlf.txt crlf.mjs; do
      git -C "$SCOPE_AC_DIR" cat-file blob "HEAD:$scope_ac_file" | cmp -s - "$SCOPE_AC_DIR/$scope_ac_file" \
        || scope_fail AC "$scope_ac_mode: HEAD:$scope_ac_file must be the CRLF bytes git add staged, byte for byte" "$scope_ac_out"
    done
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AC] ok"

  # Symlink support, probed once for AD's link variant and scenario AE: Git
  # Bash without Windows symlink rights copies the target instead of linking.
  # CI must run both, so a failed probe there is a failure, never a skip.
  scope_symlinks_ok=0
  if : > "$TMP_DIR/symlink-probe-target" && ln -s symlink-probe-target "$TMP_DIR/symlink-probe" 2>/dev/null && [ -L "$TMP_DIR/symlink-probe" ]; then
    scope_symlinks_ok=1
  elif [ "${GITHUB_ACTIONS:-}" = true ]; then
    scope_fail AE "CI must be able to create symlinks" /dev/null
  fi

  # AD: the pre-update-ref seam changes crlf.txt and commits a peer file, so the
  # CAS retry rebuilds the temp index against the OLD snapshot (scenario O). A
  # rewrite re-hashes differently; a delete leaves no staged entry; a directory
  # in its place stages crlf.txt/inner while the re-hash fails; a symlink to an
  # identical copy stages the link, whose link text re-hashes differently (a
  # re-hash that followed the link read the copy's bytes, and it landed). None
  # may land.
  echo "[scenario AD] a CRLF-committed file rewritten, deleted, or replaced by a directory or a symlink after the snapshot still drops as MOE_ATTR_CONCURRENT"
  scope_ad_variants="rewrite delete dir"
  if [ "$scope_symlinks_ok" = 1 ]; then
    scope_ad_variants="$scope_ad_variants link"
  else
    echo "[scenario AD] link variant skipped: this host cannot create symlinks"
  fi
  for scope_ad_variant in $scope_ad_variants; do
    SCOPE_AD_DIR="$TMP_DIR/scope-ad-$scope_ad_variant"
    scope_ad_out="$TMP_DIR/scope-ad-$scope_ad_variant.out"
    case "$scope_ad_variant" in
      rewrite) scope_ad_hook='printf "one\r\nconcurrent\r\n" > crlf.txt' ;;
      delete)  scope_ad_hook='rm -f crlf.txt' ;;
      dir)     scope_ad_hook='rm -f crlf.txt && mkdir crlf.txt && echo inner > crlf.txt/inner' ;;
      link)    scope_ad_hook='cp crlf.txt crlf-copy.txt && rm -f crlf.txt && ln -s crlf-copy.txt crlf.txt' ;;
    esac
    make_scope_project "$SCOPE_AD_DIR" '["owned-a.txt","crlf.txt"]'
    seed_crlf_file "$SCOPE_AD_DIR" autocrlf-true AD
    scope_ad_seed="$(git -C "$SCOPE_AD_DIR" rev-parse HEAD:crlf.txt)"
    echo owned-a > "$SCOPE_AD_DIR/owned-a.txt"
    printf 'one\r\ntwo edited\r\n' > "$SCOPE_AD_DIR/crlf.txt"
    echo hook-peer > "$SCOPE_AD_DIR/peer-hook.txt"
    set +e
    MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF="$scope_ad_hook && git add peer-hook.txt && git commit -m peer-race -- peer-hook.txt" \
      run_scope_wrapper "$SCOPE_AD_DIR" "$scope_ad_out"
    scope_ad_code=$?
    set -e
    [ "$scope_ad_code" -eq 0 ] || scope_fail AD "$scope_ad_variant: wrapper exited with $scope_ad_code" "$scope_ad_out"
    git -C "$SCOPE_AD_DIR" log -1 --pretty=%s | grep -Fq 'feat(task-postflight):' \
      || scope_fail AD "$scope_ad_variant: our completion must be on top" "$scope_ad_out"
    git -C "$SCOPE_AD_DIR" log -2 --pretty=%s | grep -Fq 'peer-race' \
      || scope_fail AD "$scope_ad_variant: the seam's peer commit must be underneath (the CAS retry never ran)" "$scope_ad_out"
    git -C "$SCOPE_AD_DIR" cat-file -e HEAD:owned-a.txt 2>/dev/null || scope_fail AD "$scope_ad_variant: owned-a.txt missing from HEAD" "$scope_ad_out"
    [ "$(git -C "$SCOPE_AD_DIR" rev-parse HEAD:crlf.txt 2>/dev/null)" = "$scope_ad_seed" ] \
      || scope_fail AD "$scope_ad_variant: crlf.txt changed after the snapshot, so HEAD must keep the seed blob" "$scope_ad_out"
    if ! awk 'index($0, "\"outcome\":\"committed\"") && index($0, "{\"path\":\"crlf.txt\",\"code\":\"MOE_ATTR_CONCURRENT\"}") { f = 1 } END { exit !f }' \
        "$SCOPE_AD_DIR/.moe/record_commit.jsonl"; then
      cat "$SCOPE_AD_DIR/.moe/record_commit.jsonl" >&2 || true
      scope_fail AD "$scope_ad_variant: the committed record_commit row must report crlf.txt as MOE_ATTR_CONCURRENT" "$scope_ad_out"
    fi
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AD] ok"

  # Scenario AE -- a symlink is fingerprinted by its link text, the blob
  # `git add` stores, not by its target's bytes (hash-object follows a link).
  # Three links sit untracked in the baseline as foreign dirt:
  #   retarget-link  retargeted by the session to a file with identical
  #                  bytes: its link text changed, so it lands (MEASURED)
  #   stay-link      the session edits its target, not the link: PREEXISTING
  #   dangling-link  points nowhere and is never touched: PREEXISTING (it
  #                  failed the hash batch, read as '?' and then dropped as
  #                  MOE_ATTR_CONCURRENT)
  if [ "$scope_symlinks_ok" = 1 ]; then
    echo "[scenario AE] a retargeted symlink lands; a symlink whose target changed, and a dangling one, stay MOE_ATTR_PREEXISTING"
    SCOPE_AE_DIR="$TMP_DIR/scope-ae"
    make_scope_project "$SCOPE_AE_DIR" '["target.txt"]'
    printf 'same\n' > "$SCOPE_AE_DIR/same-a.txt"
    printf 'same\n' > "$SCOPE_AE_DIR/same-b.txt"
    printf 'v1\n' > "$SCOPE_AE_DIR/target.txt"
    git -C "$SCOPE_AE_DIR" add same-a.txt same-b.txt target.txt >/dev/null
    git -C "$SCOPE_AE_DIR" commit -qm ae-seed >/dev/null
    ln -s same-a.txt "$SCOPE_AE_DIR/retarget-link"
    ln -s target.txt "$SCOPE_AE_DIR/stay-link"
    ln -s missing.txt "$SCOPE_AE_DIR/dangling-link"
    AE_CLI="$TMP_DIR/ae-cli"
    cat > "$AE_CLI" <<'EOF'
#!/usr/bin/env bash
ln -sfn same-b.txt "$MOE_PROJECT_PATH/retarget-link"
printf 'v2\n' > "$MOE_PROJECT_PATH/target.txt"
exit 0
EOF
    chmod +x "$AE_CLI"
    set +e
    run_scope_wrapper "$SCOPE_AE_DIR" "$TMP_DIR/scope-ae.out" "$AE_CLI"
    scope_ae_code=$?
    set -e
    [ "$scope_ae_code" -eq 0 ] || scope_fail AE "wrapper exited with $scope_ae_code" "$TMP_DIR/scope-ae.out"
    scope_ae_files="$(committed_paths "$SCOPE_AE_DIR")"
    [ "$scope_ae_files" = "retarget-link target.txt " ] \
      || scope_fail AE "the completion must contain exactly retarget-link and target.txt; got [$scope_ae_files]" "$TMP_DIR/scope-ae.out"
    git -C "$SCOPE_AE_DIR" ls-tree HEAD -- retarget-link | grep -q '^120000 ' \
      || scope_fail AE "HEAD:retarget-link must be a symlink (mode 120000)" "$TMP_DIR/scope-ae.out"
    [ "$(git -C "$SCOPE_AE_DIR" cat-file blob HEAD:retarget-link)" = same-b.txt ] \
      || scope_fail AE "HEAD:retarget-link must hold the new link text same-b.txt" "$TMP_DIR/scope-ae.out"
    for scope_ae_link in stay-link dangling-link; do
      grep -Fq "[skip] $scope_ae_link MOE_ATTR_PREEXISTING" "$TMP_DIR/scope-ae.out" \
        || scope_fail AE "expected '[skip] $scope_ae_link MOE_ATTR_PREEXISTING'" "$TMP_DIR/scope-ae.out"
      git -C "$SCOPE_AE_DIR" status --porcelain | grep -qx "?? $scope_ae_link" \
        || scope_fail AE "$scope_ae_link must stay untracked" "$TMP_DIR/scope-ae.out"
    done
    SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
    echo "[scenario AE] ok"
  else
    echo "[scenario AE] skipped: this host cannot create symlinks"
  fi

  # Scenario AF -- the skip-untouched idle-peer exception (task-c2cb5cf7). An
  # own contested path with no TOOL witness (a Bash-style write: FILE_CLI's
  # FAKE_CLI_EXTRA_FILE) lands only when it was clean at this session's
  # pre-flight AND every contesting task reports peerActive:false. Another
  # worker stays active throughout (FAKE_SCOPE_PEERS_ACTIVE=1), so only the
  # per-path flag can release a path.
  #   AF1  idle peer, clean at pre-flight          -> lands, Moe-Contested trailer
  #   AF2  live peer, clean at pre-flight          -> held, named in held=
  #   AF3  idle peer, dirty at pre-flight (one of  -> both held, named in held=
  #        the two rewritten during the session)
  # K2's refused.txt covers the absent field (an older daemon): still held.
  echo "[scenario AF] an unwitnessed own contested path lands only when clean at pre-flight and every contesting task is idle"
  scope_af_ended() { # $1 = dir -- the session-ended chat line
    grep -F 'worker session ended: task=task-postflight' "$1/.moe/messages/chan-general.jsonl" | tail -n1
  }
  for scope_af_run in 1 2; do
    SCOPE_AF_DIR="$TMP_DIR/scope-af$scope_af_run"
    scope_af_out="$TMP_DIR/scope-af$scope_af_run.out"
    make_scope_project "$SCOPE_AF_DIR" '["owned-a.txt","contested.txt"]'
    echo owned-a > "$SCOPE_AF_DIR/owned-a.txt"
    set +e
    FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='contested.txt:task-peer' FAKE_SCOPE_PEER_ACTIVE=$((scope_af_run - 1)) \
      FAKE_CLI_EXTRA_FILE=contested.txt run_scope_wrapper "$SCOPE_AF_DIR" "$scope_af_out" "$FILE_CLI"
    scope_af_code=$?
    set -e
    [ "$scope_af_code" -eq 0 ] || scope_fail "AF$scope_af_run" "wrapper exited with $scope_af_code" "$scope_af_out"
    scope_af_files="$(committed_paths "$SCOPE_AF_DIR")"
    scope_af_line="$(scope_af_ended "$SCOPE_AF_DIR")"
    [ -n "$scope_af_line" ] || scope_fail "AF$scope_af_run" "no session-ended line in #general" "$scope_af_out"
    if [ "$scope_af_run" = 1 ]; then
      [ "$scope_af_files" = "contested.txt owned-a.txt " ] \
        || scope_fail AF1 "an idle peer's clean contested path must land; got [$scope_af_files]" "$scope_af_out"
      if grep -Fq '[skip] contested.txt' "$scope_af_out"; then
        scope_fail AF1 "contested.txt must not be skipped" "$scope_af_out"
      fi
      git -C "$SCOPE_AF_DIR" log -1 --format=%B | grep -Fq 'Moe-Contested: contested.txt (task-peer)' \
        || scope_fail AF1 "the completion must keep the Moe-Contested trailer" "$scope_af_out"
      case "$scope_af_line" in
        *' held='*|*'MOE_CONTESTED_HELD'*) scope_fail AF1 "nothing was held, so no held= suffix or remedy; got [$scope_af_line]" "$scope_af_out" ;;
      esac
    else
      [ "$scope_af_files" = "owned-a.txt " ] \
        || scope_fail AF2 "a live peer's contested path must stay out; got [$scope_af_files]" "$scope_af_out"
      grep -Fq '[skip] contested.txt MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)' "$scope_af_out" \
        || scope_fail AF2 "expected '[skip] contested.txt MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)'" "$scope_af_out"
      git -C "$SCOPE_AF_DIR" status --porcelain | grep -qx '?? contested.txt' \
        || scope_fail AF2 "contested.txt must stay untracked" "$scope_af_out"
      case "$scope_af_line" in
        *' held=contested.txt(task-peer)'*) : ;;
        *) scope_fail AF2 "the session-ended line must name the held path; got [$scope_af_line]" "$scope_af_out" ;;
      esac
    fi
  done
  SCOPE_AF_DIR="$TMP_DIR/scope-af3"
  make_scope_project "$SCOPE_AF_DIR" '["owned-a.txt","pre-untouched.txt","pre-touched.txt"]'
  for scope_af_p in owned-a.txt pre-untouched.txt pre-touched.txt; do echo pre > "$SCOPE_AF_DIR/$scope_af_p"; done
  set +e
  FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='pre-untouched.txt:task-peer,pre-touched.txt:task-peer' FAKE_SCOPE_PEER_ACTIVE=0 \
    FAKE_CLI_EXTRA_FILE=pre-touched.txt run_scope_wrapper "$SCOPE_AF_DIR" "$TMP_DIR/scope-af3.out" "$FILE_CLI"
  scope_af_code=$?
  set -e
  [ "$scope_af_code" -eq 0 ] || scope_fail AF3 "wrapper exited with $scope_af_code" "$TMP_DIR/scope-af3.out"
  scope_af_files="$(committed_paths "$SCOPE_AF_DIR")"
  [ "$scope_af_files" = "owned-a.txt " ] \
    || scope_fail AF3 "paths dirty at pre-flight must stay out even with an idle peer; got [$scope_af_files]" "$TMP_DIR/scope-af3.out"
  for scope_af_p in pre-untouched.txt pre-touched.txt; do
    grep -Fq "[skip] $scope_af_p MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)" "$TMP_DIR/scope-af3.out" \
      || scope_fail AF3 "expected '[skip] $scope_af_p MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)'" "$TMP_DIR/scope-af3.out"
    git -C "$SCOPE_AF_DIR" status --porcelain | grep -qx "?? $scope_af_p" \
      || scope_fail AF3 "$scope_af_p must stay untracked" "$TMP_DIR/scope-af3.out"
  done
  scope_af_line="$(scope_af_ended "$SCOPE_AF_DIR")"
  case "$scope_af_line" in
    *' held=pre-touched.txt(task-peer),pre-untouched.txt(task-peer)'*) : ;;
    *) scope_fail AF3 "the session-ended line must name both held paths; got [$scope_af_line]" "$TMP_DIR/scope-af3.out" ;;
  esac
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AF] ok"

  # Scenario AG -- declare_files does not release a contested hold, and the
  # session-ended line names the remedy that does (task-c2a900aa, option B).
  # Six paths declared onto the owner (declaredFiles, served as `declared`),
  # one with a space and a non-ASCII letter, are dirty BEFORE the pre-flight
  # and declared by a peer too, so each stays held whatever the peer's state.
  # held= shows five then `+1 more`, and one remedy follows. STREAM_CLI's
  # witnessed Write of tool-written.txt (asserted, also peer-declared) lands
  # under skip-untouched and is never named as held. Only a landed contested
  # path gets a Moe-Contested trailer.
  #   AG1  idle peer                   -> six held, untouched remedy, witnessed path lands
  #   AG2  live peer                   -> same
  #   AG3  no peerActive (older daemon) -> same
  #   AG4  idle peer, contested=skip   -> the witnessed path is held too, strict remedy only
  # Twin: postflight.ps1.
  echo "[scenario AG] a declared, pre-flight-dirty contested path stays held and the session-ended line names the working remedy"
  scope_ag_untouched="MOE_CONTESTED_HELD remedy: verify the bytes are this task's and coordinate any live peer; a held path then lands once a one-shot Claude or codex exec session of this task edits it, once a later session of this task that found it clean at pre-flight edits it while every contesting peer stays idle, or once the stale peer task is completed or archived. Only a one-shot Claude (claude -p) or codex exec session's editing call (Claude Edit/Write, Codex apply_patch, or a Serena editor) leaves a TOOL witness; a Codex TUI, Gemini, Grok or interactive Claude session's edits, Serena's included, leave none. declare_files, unblocking or a shell touch alone does not release a hold."
  scope_ag_strict="MOE_CONTESTED_HELD remedy: attribution.contested=skip holds these paths whatever this session edits; only resolving, completing or archiving the peer task releases them. declare_files, unblocking or a shell touch alone does not release a hold."
  scope_ag_declared=('held é.txt' z1.txt z2.txt z3.txt z4.txt z5.txt)
  scope_ag_peers='held é.txt:task-peer,z1.txt:task-peer,z2.txt:task-peer,z3.txt:task-peer,z4.txt:task-peer,z5.txt:task-peer,tool-written.txt:task-peer'
  for scope_ag_run in 1 2 3 4; do
    SCOPE_AG_DIR="$TMP_DIR/scope-ag$scope_ag_run"
    scope_ag_out="$TMP_DIR/scope-ag$scope_ag_run.out"
    scope_ag_settings='{}'; scope_ag_active=0; scope_ag_remedy="$scope_ag_untouched"; scope_ag_other="$scope_ag_strict"
    scope_ag_code='MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)'; scope_ag_files="tool-written-abs.txt tool-written.txt "
    case "$scope_ag_run" in
      2) scope_ag_active=1 ;;
      3) scope_ag_active='' ;;
      4) scope_ag_settings='{"attribution":{"contested":"skip"}}'; scope_ag_remedy="$scope_ag_strict"; scope_ag_other="$scope_ag_untouched"
         scope_ag_code='MOE_ATTR_CONTESTED'; scope_ag_files="tool-written-abs.txt " ;;
    esac
    make_scope_project "$SCOPE_AG_DIR" '["tool-written.txt"]' REVIEW '[]' "$scope_ag_settings"
    "$NODE_FOR_TEST" -e 'const [f,...d]=process.argv.slice(1),fs=require("fs");const t=JSON.parse(fs.readFileSync(f,"utf8"));t.declaredFiles=d;fs.writeFileSync(f,JSON.stringify(t)+"\n");' \
      "$SCOPE_AG_DIR/.moe/tasks/task-postflight.json" "${scope_ag_declared[@]}"
    git -C "$SCOPE_AG_DIR" commit -qm ag-declared .moe/tasks/task-postflight.json >/dev/null
    for scope_ag_p in "${scope_ag_declared[@]}"; do echo pre > "$SCOPE_AG_DIR/$scope_ag_p"; done
    set +e
    FAKE_SCOPE_DECLARED_FIELD=1 FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED="$scope_ag_peers" FAKE_SCOPE_PEER_ACTIVE="$scope_ag_active" \
      run_scope_wrapper "$SCOPE_AG_DIR" "$scope_ag_out" "$STREAM_CLI"
    scope_ag_rc=$?
    set -e
    [ "$scope_ag_rc" -eq 0 ] || scope_fail "AG$scope_ag_run" "wrapper exited with $scope_ag_rc" "$scope_ag_out"
    [ "$(committed_paths "$SCOPE_AG_DIR")" = "$scope_ag_files" ] \
      || scope_fail "AG$scope_ag_run" "expected [$scope_ag_files] committed; got [$(committed_paths "$SCOPE_AG_DIR")]" "$scope_ag_out"
    # A Moe-Contested trailer claims a landed contested path: never a held one.
    scope_ag_trailers="$(git -C "$SCOPE_AG_DIR" log -1 --format=%B | grep '^Moe-Contested:' || true)"
    scope_ag_want='Moe-Contested: tool-written.txt (task-peer)'
    [ "$scope_ag_run" = 4 ] && scope_ag_want=''
    [ "$scope_ag_trailers" = "$scope_ag_want" ] \
      || scope_fail "AG$scope_ag_run" "Moe-Contested trailers must name only the landed contested paths; got [$scope_ag_trailers]" "$scope_ag_out"
    scope_ag_status="$(git -C "$SCOPE_AG_DIR" status --porcelain -z | tr '\0' '\n')"
    for scope_ag_p in "${scope_ag_declared[@]}"; do
      grep -Fq "[skip] $scope_ag_p $scope_ag_code" "$scope_ag_out" \
        || scope_fail "AG$scope_ag_run" "expected '[skip] $scope_ag_p $scope_ag_code'" "$scope_ag_out"
      printf '%s\n' "$scope_ag_status" | grep -Fqx "?? $scope_ag_p" \
        || scope_fail "AG$scope_ag_run" "$scope_ag_p must stay untracked" "$scope_ag_out"
    done
    # The ledger's skipped data names every held path with its code (AG4: the
    # witnessed path too); the daemon builds MOE_CONTESTED_HELD from it.
    "$NODE_FOR_TEST" -e '
const [f,code,...want]=process.argv.slice(1);
const rows=require("fs").readFileSync(f,"utf8").trim().split("\n").map(JSON.parse);
const got=(rows[rows.length-1].skipped||[]).filter(s=>s.code===code).map(s=>s.path).sort();
if(JSON.stringify(got)!==JSON.stringify(want.sort())){console.error("skipped "+code+": "+JSON.stringify(got));process.exit(1);}' \
      "$SCOPE_AG_DIR/.moe/record_commit.jsonl" "$scope_ag_code" "${scope_ag_declared[@]}" $([ "$scope_ag_run" = 4 ] && echo tool-written.txt) \
      || scope_fail "AG$scope_ag_run" "record_commit skipped must name exactly the held paths under $scope_ag_code" "$scope_ag_out"
    scope_ag_line="$(scope_af_ended "$SCOPE_AG_DIR")"
    case "$scope_ag_line" in
      *" held=held é.txt(task-peer),tool-written.txt(task-peer),z1.txt(task-peer),z2.txt(task-peer),z3.txt(task-peer),+2 more $scope_ag_remedy\"}") [ "$scope_ag_run" = 4 ] ;;
      *" held=held é.txt(task-peer),z1.txt(task-peer),z2.txt(task-peer),z3.txt(task-peer),z4.txt(task-peer),+1 more $scope_ag_remedy\"}") [ "$scope_ag_run" != 4 ] ;;
      *) false ;;
    esac || scope_fail "AG$scope_ag_run" "the session-ended line must end with the bounded held= list and its one remedy; got [$scope_ag_line]" "$scope_ag_out"
    case "$scope_ag_line" in
      *"$scope_ag_other"*) scope_fail "AG$scope_ag_run" "the other policy's remedy must not appear; got [$scope_ag_line]" "$scope_ag_out" ;;
    esac
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AG] ok"

  # Scenario AH -- launch outage mode (twin: scenario AH in postflight.ps1). A
  # codex TUI worker whose CLI exits 1 at once, the way a spent provider credit
  # makes it (measured 2026-10-29: such seats kept their tasks for hours behind
  # the launch-failure backoff, ending a "CLI exit=1" session every ~15 min). A
  # codex TUI does not loop, so its launch failures are what keep this
  # single-shot seat running. Run 1: the third fast exit releases the held task
  # exactly once, and only AFTER that iteration's landing (its record_commit
  # comes first), unforced, fenced by the pinned attempt, with an
  # "Early exits:" handoff that releaseTask.ts's refusal cascade cannot
  # count; the @governors line says the task was released; the next iteration
  # calls no claim_next_task and launches a taskless probe; that probe runs past
  # MOE_LAUNCH_FAIL_SEC and exits 0, which ends the outage, and the seat claims
  # again and runs the session it is for. Run 2: a refused release keeps the
  # task, says so with the daemon's code, and the resumed launch is the probe,
  # with no second release. Run 3: a launch the wrapper skipped (nothing to do)
  # keeps the streak's backoff instead of reading as a launch that ran.
  echo "[scenario AH] launch outage: the third fast exit releases the held task once, then taskless probes until a launch runs"
  OUTAGE_BIN="$TMP_DIR/outage-bin"
  mkdir -p "$OUTAGE_BIN"
  OUTAGE_CLI="$OUTAGE_BIN/codex"
  cat > "$OUTAGE_CLI" <<'EOF'
#!/usr/bin/env bash
# Launch N of this run: 1..FAKE_OUTAGE_FAILS exit 1 at once; after that a launch
# probe sleeps FAKE_OUTAGE_PROBE_SEC (past MOE_LAUNCH_FAIL_SEC) and exits 0, and
# any other launch exits 0 at once. Each launch is logged into the fake daemon's
# RPC log, so its order against the claim, landing and release calls is on
# record.
# The first headless launch checks argv with --help. It does not start a session.
case "${*: -1}" in --help|--version) exit 0 ;; esac
moe="$MOE_PROJECT_PATH/.moe"
n=$(( $(cat "$moe/outage-launches" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$moe/outage-launches"
prompt="${*: -1}"
kind=task
case "$prompt" in *'This is a launch probe for workerId='*) kind=probe ;; esac
printf '%s\n' "$prompt" > "$moe/outage-prompt-$n.txt"
printf '{"tool":"cli-launch","args":{"n":%s,"kind":"%s"}}\n' "$n" "$kind" >> "$moe/evidence-rpcs.jsonl"
[ "$n" -gt "${FAKE_OUTAGE_FAILS:-3}" ] || exit 1
[ "$kind" != probe ] || sleep "${FAKE_OUTAGE_PROBE_SEC:-4}"
exit 0
EOF
  chmod +x "$OUTAGE_CLI"
  OUTAGE_CHECK="$TMP_DIR/outage-check.cjs"
  cat > "$OUTAGE_CHECK" <<'OUTAGEJS'
// One scenario AH run (twin: the same checker in postflight.ps1):
//   node outage-check.cjs <run> <exit> <wrapper out> <project dir> <worker id> <MOE_LAUNCH_FAIL_SEC>
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const [run, code, outFile, dir, worker, failSec] = process.argv.slice(2);
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
// Windows PowerShell 5.1 seeds the chat file with a BOM and CRLF.
const lines = (file) => read(file).split('\n').map((line) => line.replace(/^\uFEFF/, '').trim()).filter(Boolean);
const out = read(outFile).replace(/\x1b\[[0-9;]*m/g, '');
const rows = lines(path.join(dir, '.moe', 'evidence-rpcs.jsonl')).map((line) => JSON.parse(line));
// c = claim_next_task, L = a task launch, P = a launch probe, k = record_commit (a landing), R = release_task
const seq = rows.map((r) => ({ claim_next_task: 'c', record_commit: 'k', release_task: 'R' })[r.tool]
  || (r.tool === 'cli-launch' ? (r.args.kind === 'probe' ? 'P' : 'L') : '')).join('');
const chat = lines(path.join(dir, '.moe', 'messages', 'chan-general.jsonl')).map((line) => JSON.parse(line).content);
const prompt = (n) => read(path.join(dir, '.moe', `outage-prompt-${n}.txt`));
const has = (text) => assert.ok(out.includes(text), `expected '${text}' in the wrapper output`);
const said = (text) => assert.ok(chat.some((c) => c.includes(text)), `expected a #general line with '${text}'`);
try {
  assert.equal(code, '0', `wrapper exited with ${code}`);
  const releases = rows.filter((r) => r.tool === 'release_task').map((r) => r.args);
  assert.equal(releases.length, 1, `expected exactly one release_task, got ${releases.length}`);
  const [rel] = releases;
  const task = run === 'released' ? 'task-postflight' : 'task-resume';
  assert.equal(rel.taskId, task);
  assert.equal(rel.workerId, worker);
  assert.equal(rel.force, undefined, 'the outage release must never force');
  assert.equal(rel.attemptId, 'attempt-postflight', 'the release must carry the pinned attempt');
  assert.equal(rel.generation, 7);
  const done = rel.handoffNote && rel.handoffNote.whatIsDone;
  assert.ok(typeof done === 'string' && done.startsWith('Early exits:'), `whatIsDone: ${done}`);
  // releaseTask.ts isEmptyProgressHandoff: these shapes feed the BACKLOG refusal cascade.
  const lowered = done.trim().toLowerCase();
  assert.ok(!['nothing', 'none', 'n/a', 'na'].includes(lowered) && !/^nothing\b/.test(lowered) && !/^no progress\b/.test(lowered),
    'whatIsDone reads as an empty-progress refusal');
  for (const text of [`exited within ${failSec}s of launch 3 times in a row (last exit code 1)`, 'Exit timing alone does not establish cause or progress.', 'Check the terminal error']) {
    assert.ok(done.includes(text), `whatIsDone lacks '${text}': ${done}`);
  }
  assert.ok(typeof rel.handoffNote.whatRemains === 'string' && rel.handoffNote.whatRemains.trim(), 'whatRemains is required');
  assert.ok(!chat.some((c) => c.includes('keeps its task; no release needed')), 'the outage line still says the task is kept');
  said(`@governors ${worker}: CLI exits within ${failSec}s of launch (exit 1, 3 in a row)`);
  said('Refer policy refusals for human review; do not retry them.');
  assert.ok(!chat.some(c => c.includes('not a task problem')), 'an exit code is not a diagnosis');
  assert.ok(rel.handoffNote.whatRemains.includes('do not retry them.'));
  said('this seat claims no new task until a launch probe succeeds (probes back off up to 1s, next in 1s)');
  said('Launch outage over: claiming resumes.');
  has('entering launch outage mode');
  has('launch outage over, claiming resumes.');
  switch (run) {
    case 'released':
      // The landing (k) comes before the release (R); no claim (c) between the
      // release and the probe (P); claiming resumes after the probe.
      assert.equal(seq, 'cLkcLkcLkRPcLk', `RPC sequence ${seq}`);
      said(`Released ${task} for another seat; this seat claims no new task`);
      has(`[launch-outage] Released ${task} for another seat.`);
      has('so it calls no claim_next_task until a launch probe succeeds');
      has(`MOE_LAUNCH_PROBE role=worker worker=${worker} streak=3`);
      has('Backing off 1s before the next launch probe (streak 3); this seat holds no task and claims none until a probe launches.');
      assert.ok(!out.slice(out.indexOf('[launch-outage] Released')).includes('the held task stays held'),
        'a seat that holds no task printed "the held task stays held"');
      for (const text of [`This is a launch probe for workerId=${worker} after repeated launch failures`, 'otherwise reply OK. Then end your turn immediately.',
        'Do NOT call moe.wait_for_task or moe.claim_next_task, edit project files, run task gates, or perform task work in this session']) {
        assert.ok(prompt(4).includes(text), `the probe prompt lacks '${text}'`);
      }
      assert.ok(prompt(5).includes('Task task-postflight is claimed'), 'the launch after the probe must be a claimed task session');
      break;
    case 'refused':
      // The seat still holds the task, so its resumed launch is the probe: the
      // claim runs (alreadyAssigned) and nothing is released twice.
      assert.equal(seq, 'cLkcLkcLkRcLkcLk', `RPC sequence ${seq}`);
      said(`Could not release ${task} (RELEASE_NOT_ASSIGNEE), so this seat still holds it; this seat claims no new task`);
      assert.ok(!out.includes('MOE_LAUNCH_PROBE'), 'a seat that still holds its task resumes it instead of a taskless probe');
      assert.ok(prompt(4).includes(`RESUME: you are workerId ${worker}`), 'the launch after a refused release must resume the held task');
      break;
    default:
      throw new Error(`unknown run ${run}`);
  }
} catch (error) {
  console.error(out);
  console.error(`rpc sequence: ${seq}\nchat: ${JSON.stringify(chat, null, 1)}`);
  console.error(`[scenario AH] ${run}: ${error.message}`);
  process.exit(1);
}
OUTAGEJS
  # run_outage_wrapper DIR OUT WORKER_ID [VAR=value...] -- a codex TUI worker
  # (single-shot: neither --loop nor --no-loop) with a 5s launch window (the
  # elapsed time is whole seconds of the clock, so a 2s exit can read as 3s on a
  # loaded box) and 1s backoffs.
  OUTAGE_FAIL_SEC=5
  run_outage_wrapper() {
    local dir="$1" out="$2" wid="$3"
    shift 3
    env -u MOE_CODEX_SANDBOX -u MOE_CODEX_REASONING_EFFORT -u MOE_DAEMON_HOST -u FAKE_CLAIM_MODE -u FAKE_CLAIM_LIMIT \
      -u FAKE_CLAIM_ONCE -u FAKE_RELEASE_REFUSE -u FAKE_OUTAGE_FAILS -u FAKE_OUTAGE_PROBE_SEC \
      PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 \
      MOE_LAUNCH_FAIL_SEC="$OUTAGE_FAIL_SEC" FAKE_OUTAGE_PROBE_SEC="$((OUTAGE_FAIL_SEC + 1))" MOE_LAUNCH_BACKOFF_BASE_SEC=1 \
      MOE_LAUNCH_BACKOFF_MAX_SEC=1 FAKE_TASK_STATUS=WORKING "$@" timeout "$((POSTFLIGHT_TIMEOUT_SEC * 2))s" \
      "$WRAPPER" --project "$dir" --worker-id "$wid" --role worker --team Smoke --no-start-daemon \
      --command "$OUTAGE_CLI" --interactive --poll-interval 1 >"$out" 2>&1
  }
  SCOPE_AH_DIR="$TMP_DIR/scope-ah"
  make_scope_project "$SCOPE_AH_DIR" '[]' WORKING
  set +e
  run_outage_wrapper "$SCOPE_AH_DIR" "$TMP_DIR/scope-ah.out" worker-scope-ah
  scope_ah_code=$?
  set -e
  "$NODE_FOR_TEST" "$OUTAGE_CHECK" released "$scope_ah_code" "$TMP_DIR/scope-ah.out" "$SCOPE_AH_DIR" worker-scope-ah "$OUTAGE_FAIL_SEC" || exit 1
  SCOPE_AH2_DIR="$TMP_DIR/scope-ah2"
  make_scope_project "$SCOPE_AH2_DIR" '[]' WORKING
  set +e
  run_outage_wrapper "$SCOPE_AH2_DIR" "$TMP_DIR/scope-ah2.out" worker-scope-ah2 \
    FAKE_CLAIM_MODE=resume FAKE_RELEASE_REFUSE=RELEASE_NOT_ASSIGNEE FAKE_OUTAGE_FAILS=4
  scope_ah2_code=$?
  set -e
  "$NODE_FOR_TEST" "$OUTAGE_CHECK" refused "$scope_ah2_code" "$TMP_DIR/scope-ah2.out" "$SCOPE_AH2_DIR" worker-scope-ah2 "$OUTAGE_FAIL_SEC" || exit 1
  # Run 3: one fast exit (streak 1, backoff 1s), then idle polls that launch
  # nothing. The backoff must survive them: the old classifier read a skipped
  # launch as a launch that ran, zeroed the streak and went back to idle polls.
  # A looping claude seat, stopped once its second backoff line is out.
  FAIL_CLI="$OUTAGE_BIN/fail-cli"
  printf '#!/usr/bin/env bash\nexit 1\n' > "$FAIL_CLI"
  chmod +x "$FAIL_CLI"
  SCOPE_AH3_DIR="$TMP_DIR/scope-ah3"
  make_scope_project "$SCOPE_AH3_DIR" '[]' WORKING
  env -u FAKE_CLAIM_MODE -u FAKE_CLAIM_ONCE -u FAKE_RELEASE_REFUSE \
    PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 FAKE_CLAIM_LIMIT=1 \
    MOE_LAUNCH_FAIL_SEC=30 MOE_LAUNCH_BACKOFF_BASE_SEC=1 MOE_LAUNCH_BACKOFF_MAX_SEC=1 FAKE_TASK_STATUS=WORKING \
    "$WRAPPER" --project "$SCOPE_AH3_DIR" --worker-id worker-scope-ah3 --role worker --team Smoke --no-start-daemon \
    --command "$FAIL_CLI" --loop --poll-interval 1 >"$TMP_DIR/scope-ah3.out" 2>&1 &
  scope_ah3_pid=$!
  scope_ah3_live_before="$LIVE_PIDS"
  LIVE_PIDS="$LIVE_PIDS $scope_ah3_pid"
  scope_ah3_backoffs() { grep -Fc 'Backing off 1s before relaunching (streak 1)' "$TMP_DIR/scope-ah3.out" 2>/dev/null || true; }
  scope_ah3_deadline=$((SECONDS + POSTFLIGHT_TIMEOUT_SEC))
  while [ "$SECONDS" -lt "$scope_ah3_deadline" ] && [ "$(scope_ah3_backoffs)" -lt 2 ] && kill -0 "$scope_ah3_pid" 2>/dev/null; do
    sleep 0.5
  done
  kill -TERM "$scope_ah3_pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$scope_ah3_pid" 2>/dev/null || break; sleep 0.5; done
  kill -KILL "$scope_ah3_pid" 2>/dev/null || true
  wait "$scope_ah3_pid" 2>/dev/null || true
  LIVE_PIDS="$scope_ah3_live_before"
  grep -Fq 'MOE_TASKLESS_NO_LAUNCH reason=idle' "$TMP_DIR/scope-ah3.out" \
    || scope_fail AH "run 3 never reached a skipped (taskless) launch" "$TMP_DIR/scope-ah3.out"
  [ "$(scope_ah3_backoffs)" -ge 2 ] \
    || scope_fail AH "a skipped launch reset the launch-failure streak and its backoff" "$TMP_DIR/scope-ah3.out"
  if grep -Fq 'Agent idle, checking for tasks' "$TMP_DIR/scope-ah3.out"; then
    scope_fail AH "a skipped launch read as a launch that ran: the backoff was zeroed and the seat went back to idle polls" "$TMP_DIR/scope-ah3.out"
  fi
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AH] ok"

  # Scenario AI -- a held contested path reaches record_commit on BOTH nothing
  # landings (task-a2f243a1; twin: scenario AI in postflight.ps1). The task's
  # only own path, held.txt, is declared (declaredFiles), dirty BEFORE the
  # pre-flight and declared by a peer too, so it is held and nothing lands:
  #   AI1  completion, skip-untouched -> zero candidates, one declared path: the unchanged-tree nothing
  #   AI2  completion, contested=skip -> same; the strict code names no peer, only `contested` does
  #   AI3  checkpoint, contested=skip -> zero candidates: the no-candidate nothing
  # The last record_commit row carries both lists as JSON arrays (the daemon
  # refuses a non-array): skipped names held.txt under the run's code and
  # contested names its peer. The daemon builds its MOE_CONTESTED_HELD task
  # line and #governors alert from them.
  echo "[scenario AI] a held contested path reaches record_commit on both nothing landings"
  scope_ai_check='
const [f,kind,code]=process.argv.slice(1),assert=require("assert");
const rows=require("fs").readFileSync(f,"utf8").trim().split("\n").map(JSON.parse),r=rows[rows.length-1];
try {
  assert.deepStrictEqual([r.outcome,r.code,r.kind],["nothing","MOE_COMMIT_NOTHING_TO_COMMIT",kind],"last row");
  assert.ok(Array.isArray(r.skipped)&&Array.isArray(r.contested),"skipped and contested must be JSON arrays");
  assert.deepStrictEqual(r.skipped.filter(s=>String(s.code).startsWith("MOE_ATTR_CONTESTED")),[{path:"held.txt",code}],"skipped");
  assert.ok(r.contested.some(c=>c.path==="held.txt"&&c.taskId==="task-peer"),"contested must name held.txt with task-peer");
} catch (e) { console.error(e.message+"\nrow: "+JSON.stringify(r)); process.exit(1); }'
  for scope_ai_run in 1 2 3; do
    SCOPE_AI_DIR="$TMP_DIR/scope-ai$scope_ai_run"
    scope_ai_out="$TMP_DIR/scope-ai$scope_ai_run.out"
    scope_ai_status=REVIEW; scope_ai_kind=completion; scope_ai_settings='{}'; scope_ai_code='MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)'
    case "$scope_ai_run" in
      2) scope_ai_settings='{"attribution":{"contested":"skip"}}'; scope_ai_code='MOE_ATTR_CONTESTED' ;;
      3) scope_ai_settings='{"attribution":{"contested":"skip"}}'; scope_ai_code='MOE_ATTR_CONTESTED'
         scope_ai_status=WORKING; scope_ai_kind=checkpoint ;;
    esac
    make_scope_project "$SCOPE_AI_DIR" '[]' "$scope_ai_status" '[]' "$scope_ai_settings"
    "$NODE_FOR_TEST" -e 'const f=process.argv[1],fs=require("fs");const t=JSON.parse(fs.readFileSync(f,"utf8"));t.declaredFiles=["held.txt"];fs.writeFileSync(f,JSON.stringify(t)+"\n");' \
      "$SCOPE_AI_DIR/.moe/tasks/task-postflight.json"
    git -C "$SCOPE_AI_DIR" commit -qm ai-declared .moe/tasks/task-postflight.json >/dev/null
    echo pre > "$SCOPE_AI_DIR/held.txt"
    scope_ai_commits="$(git -C "$SCOPE_AI_DIR" rev-list --all --count)"
    set +e
    FAKE_TASK_STATUS="$scope_ai_status" FAKE_SCOPE_DECLARED_FIELD=1 FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='held.txt:task-peer' FAKE_SCOPE_PEER_ACTIVE=1 \
      run_scope_wrapper "$SCOPE_AI_DIR" "$scope_ai_out"
    scope_ai_rc=$?
    set -e
    [ "$scope_ai_rc" -eq 0 ] || scope_fail "AI$scope_ai_run" "wrapper exited with $scope_ai_rc" "$scope_ai_out"
    [ "$(git -C "$SCOPE_AI_DIR" rev-list --all --count)" = "$scope_ai_commits" ] \
      || scope_fail "AI$scope_ai_run" "nothing may be committed" "$scope_ai_out"
    scope_ai_status_z="$(git -C "$SCOPE_AI_DIR" status --porcelain -z | tr '\0' '\n')"
    printf '%s\n' "$scope_ai_status_z" | grep -Fqx '?? held.txt' && [ "$(cat "$SCOPE_AI_DIR/held.txt")" = pre ] \
      || scope_fail "AI$scope_ai_run" "held.txt must stay untracked with its pre-flight bytes" "$scope_ai_out"
    "$NODE_FOR_TEST" -e "$scope_ai_check" "$SCOPE_AI_DIR/.moe/record_commit.jsonl" "$scope_ai_kind" "$scope_ai_code" \
      || scope_fail "AI$scope_ai_run" "the $scope_ai_kind nothing row must name held.txt under $scope_ai_code in skipped and its peer in contested" "$scope_ai_out"
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AI] ok"

  # Scenario AJ -- held paths survive BOTH peel-failure sends and the rescue
  # ledger row. Twin: scenario AJ in postflight.ps1 (task-dfbda1a8). The ledger
  # must hold EXACTLY the expected rows on both wrappers (AJ2: one failed PEEL
  # row); ps1's finally used to add a second one (task-4fdc7590), so the whole
  # sequence is compared, never a tail of it.
  # AJ2 owns nothing but a TOOL-witnessed held.txt, so ps1's completion refuses
  # NO_OWNED_PATHS and takes its no-candidate peel (sh has one such branch).
  echo "[scenario AJ] peel failures and rescue records retain held contested paths"
  scope_aj_cli="$TMP_DIR/aj-cli"
  printf '#!/usr/bin/env bash\necho owned-a-session > "$MOE_PROJECT_PATH/owned-a.txt"\n' > "$scope_aj_cli"
  scope_aj_tool_cli="$TMP_DIR/aj-tool-cli"
  cat > "$scope_aj_tool_cli" <<'EOF'
#!/usr/bin/env bash
cat <<'JSONL'
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"aj-held","name":"mcp__serena__replace_content","input":{"relative_path":"held.txt","needle":"pre","repl":"pre","mode":"literal"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"aj-held","is_error":false,"content":[{"type":"text","text":"OK"}]}]}}
JSONL
EOF
  chmod +x "$scope_aj_cli" "$scope_aj_tool_cli"
  scope_aj_check='
const [f,run]=process.argv.slice(1),assert=require("assert");
const rows=require("fs").readFileSync(f,"utf8").trim().split("\n").map(JSON.parse);
const expected=run==="1"?[["committed","peel-failed","rescue"],["failed","MOE_COMMIT_FAILED_PEEL","completion"]]:[["failed","MOE_COMMIT_FAILED_PEEL","completion"]];
try {
  assert.deepStrictEqual(rows.map(r=>[r.outcome,r.code,r.kind]),expected,"ledger rows: exactly one failed row per landing");
  rows.forEach(r=>{
    const label=[r.outcome,r.code,r.kind].join("/");
    assert.ok(Array.isArray(r.skipped)&&Array.isArray(r.contested),label+": skipped and contested must be JSON arrays");
    assert.deepStrictEqual(r.skipped.filter(s=>String(s.code).startsWith("MOE_ATTR_CONTESTED")),[{path:"held.txt",code:"MOE_ATTR_CONTESTED"}],label+": skipped");
    assert.ok(r.contested.some(c=>c.path==="held.txt"&&c.taskId==="task-peer"),label+": contested must name held.txt with task-peer");
  });
} catch (e) { console.error(e.message+"\nrows: "+JSON.stringify(rows)); process.exit(1); }'
  for scope_aj_run in 1 2; do
    SCOPE_AJ_DIR="$TMP_DIR/scope-aj$scope_aj_run"
    scope_aj_out="$TMP_DIR/scope-aj$scope_aj_run.out"
    scope_aj_files='[]'; [ "$scope_aj_run" = 2 ] || scope_aj_files='["owned-a.txt"]'
    scope_aj_declared='[]'; [ "$scope_aj_run" = 2 ] || scope_aj_declared='["held.txt"]'
    make_scope_project "$SCOPE_AJ_DIR" "$scope_aj_files" REVIEW '[]' '{"attribution":{"contested":"skip"}}'
    "$NODE_FOR_TEST" -e 'const f=process.argv[1],fs=require("fs");const t=JSON.parse(fs.readFileSync(f,"utf8"));t.declaredFiles=JSON.parse(process.argv[2]);fs.writeFileSync(f,JSON.stringify(t)+"\n");' \
      "$SCOPE_AJ_DIR/.moe/tasks/task-postflight.json" "$scope_aj_declared"
    git -C "$SCOPE_AJ_DIR" commit -qm aj-declared .moe/tasks/task-postflight.json
    echo pre > "$SCOPE_AJ_DIR/held.txt"
    scope_aj_cmd="$scope_aj_tool_cli"
    if [ "$scope_aj_run" = 1 ]; then
      echo owned-a > "$SCOPE_AJ_DIR/owned-a.txt"
      # declaredFiles enables the foreign-byte guard: change this own file
      # during the session so it remains a candidate, unlike held.txt.
      scope_aj_cmd="$scope_aj_cli"
    fi
    git -C "$SCOPE_AJ_DIR" branch moe
    scope_aj_head="$(git -C "$SCOPE_AJ_DIR" rev-parse HEAD)"
    scope_aj_branch="$(git -C "$SCOPE_AJ_DIR" symbolic-ref HEAD)"
    set +e
    FAKE_TASK_STATUS=REVIEW FAKE_SCOPE_DECLARED_FIELD=1 FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='held.txt:task-peer' FAKE_SCOPE_PEER_ACTIVE=1 \
      run_scope_wrapper "$SCOPE_AJ_DIR" "$scope_aj_out" "$scope_aj_cmd"
    scope_aj_rc=$?
    set -e
    [ "$scope_aj_rc" -eq 0 ] || scope_fail "AJ$scope_aj_run" "wrapper exited with $scope_aj_rc" "$scope_aj_out"
    [ "$(git -C "$SCOPE_AJ_DIR" rev-parse HEAD)" = "$scope_aj_head" ] && [ "$(git -C "$SCOPE_AJ_DIR" symbolic-ref HEAD)" = "$scope_aj_branch" ] \
      || scope_fail "AJ$scope_aj_run" "HEAD and branch must not move" "$scope_aj_out"
    printf 'pre\n' | cmp -s - "$SCOPE_AJ_DIR/held.txt" \
      || scope_fail "AJ$scope_aj_run" "held.txt must keep its pre-flight bytes" "$scope_aj_out"
    "$NODE_FOR_TEST" -e "$scope_aj_check" "$SCOPE_AJ_DIR/.moe/record_commit.jsonl" "$scope_aj_run" \
      || scope_fail "AJ$scope_aj_run" "peel-failure and rescue rows must retain held paths" "$scope_aj_out"
    echo "[scenario AJ$scope_aj_run] ok"
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AJ] ok"

  # Scenario AK -- get_commit_scope's per-path peer lists (task-01f37ac6; twin:
  # scenario AK in postflight.ps1). A peerDeclared entry may carry taskIds
  # (every contesting task) and editingTaskIds (those mid-step on the path with
  # a live session). Under skip-untouched an editing peer holds even the
  # TOOL-witnessed tool-written.txt as MOE_ATTR_CONTESTED_EDITING; every
  # contesting task gets a ledger row and is named in the path's ONE trailer.
  #   AK1  editing [task-peer]        -> held, editing remedy
  #   AK2  editing []                 -> lands, as before
  #   AK3  no fields (older daemon)   -> lands, as before
  #   AK4  taskIds [task-a, task-b]   -> lands, one trailer naming both
  #   AK5  contested=skip, as AK1     -> strict MOE_ATTR_CONTESTED
  #   AK6  contested=commit, as AK1   -> lands
  #   AK7  disk fallback: an IN_PROGRESS peer step holds its path as EDITING, a
  #        PENDING-only path lands naming both contributors, a declared
  #        pre-flight-dirty path is held UNTOUCHED
  echo "[scenario AK] a contesting peer mid-step holds a witnessed path, and every contesting task is named"
  scope_ak_untouched="verify the bytes are this task's and coordinate any live peer; a held path then lands once a one-shot Claude or codex exec session of this task edits it, once a later session of this task that found it clean at pre-flight edits it while every contesting peer stays idle, or once the stale peer task is completed or archived."
  scope_ak_edit="the named peer was mid-step on each MOE_ATTR_CONTESTED_EDITING path with a live session, so this session's edit did not release it (the file can carry that peer's unfinished hunks); coordinate that peer and let its step finish, then have a one-shot Claude or codex exec session of this task re-edit the path, or let the peer's own landing carry the bytes."
  scope_ak_witness="Only a one-shot Claude (claude -p) or codex exec session's editing call (Claude Edit/Write, Codex apply_patch, or a Serena editor) leaves a TOOL witness; a Codex TUI, Gemini, Grok or interactive Claude session's edits, Serena's included, leave none."
  scope_ak_never="declare_files, unblocking or a shell touch alone does not release a hold."
  # Same checker as postflight.ps1's scope-ak-check.cjs: the last ledger row's
  # contested skips and whole contested list, the held= tail of the
  # session-ended line, and each held path's [skip] line, untracked status and
  # CLI bytes.
  scope_ak_check='
const [dir,out,skipped,contested,held]=process.argv.slice(1),assert=require("assert"),fs=require("fs"),path=require("path");
const rows=fs.readFileSync(path.join(dir,".moe/record_commit.jsonl"),"utf8").trim().split("\n").map(JSON.parse),r=rows[rows.length-1];
const line=fs.readFileSync(path.join(dir,".moe/messages/chan-general.jsonl"),"utf8").trim().split("\n").map(l=>String(JSON.parse(l).content)).filter(s=>s.includes("worker session ended: task=task-postflight")).pop()||"";
const status=require("child_process").execFileSync("git",["-C",dir,"status","--porcelain"],{encoding:"utf8"}).split("\n"),text=fs.readFileSync(out,"utf8");
try {
  const want=JSON.parse(skipped);
  assert.deepStrictEqual((r.skipped||[]).filter(s=>String(s.code).startsWith("MOE_ATTR_CONTESTED")),want,"skipped");
  assert.deepStrictEqual(r.contested||[],JSON.parse(contested),"contested");
  assert.strictEqual(line.includes(" held=")?line.slice(line.indexOf(" held=")):"",held,"held=");
  for (const s of want) {
    assert.ok(text.includes("[skip] "+s.path+" "+s.code),"console [skip] "+s.path+" "+s.code);
    assert.ok(status.includes("?? "+s.path),s.path+" must stay untracked");
    assert.strictEqual(fs.readFileSync(path.join(dir,s.path),"utf8").trim(),s.path==="held.txt"?"pre":"tool",s.path+" bytes");
  }
} catch (e) { console.error(e.message+"\nrow: "+JSON.stringify(r)+"\nline: "+line); process.exit(1); }'
  for scope_ak_run in 1 2 3 4 5 6 7; do
    SCOPE_AK_DIR="$TMP_DIR/scope-ak$scope_ak_run"
    scope_ak_out="$TMP_DIR/scope-ak$scope_ak_run.out"
    scope_ak_settings='{}'; scope_ak_peers='tool-written.txt:task-peer'; scope_ak_fail=''
    scope_ak_fields='{"taskIds":["task-peer"],"editingTaskIds":["task-peer"]}'
    scope_ak_rows='{"path":"tool-written.txt","taskId":"task-peer"}'
    scope_ak_files='tool-written-abs.txt '; scope_ak_trailer=''
    scope_ak_skips='[{"path":"tool-written.txt","code":"MOE_ATTR_CONTESTED_EDITING(task-peer)"}]'
    scope_ak_held=" held=tool-written.txt(task-peer) MOE_CONTESTED_HELD remedy: $scope_ak_edit $scope_ak_witness $scope_ak_never"
    case "$scope_ak_run" in
      2|3|4|6) scope_ak_files='tool-written-abs.txt tool-written.txt '; scope_ak_trailer='Moe-Contested: tool-written.txt (task-peer)'
               scope_ak_skips='[]'; scope_ak_held='' ;;
    esac
    case "$scope_ak_run" in
      2) scope_ak_fields='{"taskIds":["task-peer"],"editingTaskIds":[]}' ;;
      3) scope_ak_fields='' ;;
      4) scope_ak_peers='tool-written.txt:task-a'; scope_ak_fields='{"taskIds":["task-a","task-b"],"editingTaskIds":[]}'
         scope_ak_trailer='Moe-Contested: tool-written.txt (task-a, task-b)'
         scope_ak_rows='{"path":"tool-written.txt","taskId":"task-a"},{"path":"tool-written.txt","taskId":"task-b"}' ;;
      5) scope_ak_settings='{"attribution":{"contested":"skip"}}'
         scope_ak_skips='[{"path":"tool-written.txt","code":"MOE_ATTR_CONTESTED"}]'
         scope_ak_held=" held=tool-written.txt(task-peer) MOE_CONTESTED_HELD remedy: attribution.contested=skip holds these paths whatever this session edits; only resolving, completing or archiving the peer task releases them. $scope_ak_never" ;;
      6) scope_ak_settings='{"attribution":{"contested":"commit"}}' ;;
      7) scope_ak_peers=''; scope_ak_fields=''; scope_ak_fail=1
         scope_ak_trailer='Moe-Contested: tool-written-abs.txt (task-peer, task-peer2)'
         scope_ak_skips='[{"path":"held.txt","code":"MOE_ATTR_CONTESTED_UNTOUCHED(task-peer2)"},{"path":"tool-written.txt","code":"MOE_ATTR_CONTESTED_EDITING(task-peer)"}]'
         scope_ak_rows='{"path":"held.txt","taskId":"task-peer2"},{"path":"tool-written-abs.txt","taskId":"task-peer"},{"path":"tool-written-abs.txt","taskId":"task-peer2"},'"$scope_ak_rows"
         scope_ak_held=" held=held.txt(task-peer2),tool-written.txt(task-peer) MOE_CONTESTED_HELD remedy: $scope_ak_untouched $scope_ak_edit $scope_ak_witness $scope_ak_never" ;;
    esac
    make_scope_project "$SCOPE_AK_DIR" '["tool-written.txt"]' REVIEW '[]' "$scope_ak_settings"
    if [ "$scope_ak_run" = 7 ]; then
      # The fallback owner guard lands only a task the record assigns to this seat.
      printf '%s\n' '{"id":"task-postflight","title":"Postflight smoke","status":"REVIEW","assignedWorkerId":"worker-scope","filesModified":["tool-written.txt"],"declaredFiles":["held.txt"]}' > "$SCOPE_AK_DIR/.moe/tasks/task-postflight.json"
      printf '%s\n' '{"id":"task-peer","status":"WORKING","implementationPlan":[{"status":"IN_PROGRESS","affectedFiles":["tool-written.txt"]},{"status":"PENDING","affectedFiles":["tool-written-abs.txt"]}]}' > "$SCOPE_AK_DIR/.moe/tasks/task-peer.json"
      printf '%s\n' '{"id":"task-peer2","status":"WORKING","implementationPlan":[{"status":"PENDING","affectedFiles":["tool-written-abs.txt","held.txt"]}]}' > "$SCOPE_AK_DIR/.moe/tasks/task-peer2.json"
      git -C "$SCOPE_AK_DIR" add .moe/tasks >/dev/null
      git -C "$SCOPE_AK_DIR" commit -qm ak-records >/dev/null
      echo pre > "$SCOPE_AK_DIR/held.txt"
    fi
    set +e
    FAKE_SCOPE_DECLARED_FIELD=1 FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED="$scope_ak_peers" \
      FAKE_SCOPE_PEER_FIELDS="$scope_ak_fields" FAKE_SCOPE_FAIL="$scope_ak_fail" run_scope_wrapper "$SCOPE_AK_DIR" "$scope_ak_out" "$STREAM_CLI"
    scope_ak_rc=$?
    set -e
    [ "$scope_ak_rc" -eq 0 ] || scope_fail "AK$scope_ak_run" "wrapper exited with $scope_ak_rc" "$scope_ak_out"
    [ "$(committed_paths "$SCOPE_AK_DIR")" = "$scope_ak_files" ] \
      || scope_fail "AK$scope_ak_run" "expected [$scope_ak_files] committed; got [$(committed_paths "$SCOPE_AK_DIR")]" "$scope_ak_out"
    scope_ak_got="$(git -C "$SCOPE_AK_DIR" log -1 --format=%B | grep '^Moe-Contested:' || true)"
    [ "$scope_ak_got" = "$scope_ak_trailer" ] \
      || scope_fail "AK$scope_ak_run" "expected the trailers [$scope_ak_trailer]; got [$scope_ak_got]" "$scope_ak_out"
    "$NODE_FOR_TEST" -e "$scope_ak_check" "$SCOPE_AK_DIR" "$scope_ak_out" "$scope_ak_skips" "[$scope_ak_rows]" "$scope_ak_held" \
      || scope_fail "AK$scope_ak_run" "ledger, held= line or held paths differ" "$scope_ak_out"
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AK] ok"

  # Scenario AL -- a hold names the peer that caused it (task-9d277494; twin:
  # scenario AL in postflight.ps1). Contesting tasks are named in cause order:
  # editingTaskIds, then activeTaskIds, then the rest, each in taskIds order.
  # That order drives the UNTOUCHED code, held=, every contested row and the
  # trailer; which paths land is unchanged. held.txt is declared and dirty at
  # pre-flight; the witnessed tool-written.txt lands under skip-untouched.
  #   AL1  idle task-a first, active task-b      -> held.txt(task-b), trailer (task-b, task-a)
  #   AL2  contested=skip, as AL1                -> both held, strict label task-b
  #   AL3  no activeTaskIds (older daemon)       -> task-a, as before
  #   AL4  contested=skip, editing c, active b+c -> c, b, a
  echo "[scenario AL] a contested hold names the peer that caused it: editing, then active, then idle"
  for scope_al_run in 1 2 3 4; do
    SCOPE_AL_DIR="$TMP_DIR/scope-al$scope_al_run"
    scope_al_out="$TMP_DIR/scope-al$scope_al_run.out"
    scope_al_fields='{"taskIds":["task-a","task-b"],"activeTaskIds":["task-b"],"editingTaskIds":[]}'
    scope_al_order='task-b task-a'
    case "$scope_al_run" in
      3) scope_al_fields='{"taskIds":["task-a","task-b"]}'; scope_al_order='task-a task-b' ;;
      4) scope_al_fields='{"taskIds":["task-a","task-b","task-c"],"activeTaskIds":["task-b","task-c"],"editingTaskIds":["task-c"]}'; scope_al_order='task-c task-b task-a' ;;
    esac
    scope_al_head="${scope_al_order%% *}"; scope_al_rows=''
    for scope_al_p in held.txt tool-written.txt; do
      for scope_al_t in $scope_al_order; do scope_al_rows="$scope_al_rows${scope_al_rows:+,}{\"path\":\"$scope_al_p\",\"taskId\":\"$scope_al_t\"}"; done
    done
    if [ "$scope_al_run" = 2 ] || [ "$scope_al_run" = 4 ]; then
      scope_al_settings='{"attribution":{"contested":"skip"}}'; scope_al_files='tool-written-abs.txt '; scope_al_trailer=''
      scope_al_skips='[{"path":"held.txt","code":"MOE_ATTR_CONTESTED"},{"path":"tool-written.txt","code":"MOE_ATTR_CONTESTED"}]'
      scope_al_held=" held=held.txt($scope_al_head),tool-written.txt($scope_al_head) $scope_ag_strict"
    else
      scope_al_settings='{}'; scope_al_files='tool-written-abs.txt tool-written.txt '
      scope_al_trailer="Moe-Contested: tool-written.txt (${scope_al_order// /, })"
      scope_al_skips="[{\"path\":\"held.txt\",\"code\":\"MOE_ATTR_CONTESTED_UNTOUCHED($scope_al_head)\"}]"
      scope_al_held=" held=held.txt($scope_al_head) $scope_ag_untouched"
    fi
    make_scope_project "$SCOPE_AL_DIR" '["tool-written.txt"]' REVIEW '[]' "$scope_al_settings"
    "$NODE_FOR_TEST" -e 'const [f]=process.argv.slice(1),fs=require("fs");const t=JSON.parse(fs.readFileSync(f,"utf8"));t.declaredFiles=["held.txt"];fs.writeFileSync(f,JSON.stringify(t)+"\n");' \
      "$SCOPE_AL_DIR/.moe/tasks/task-postflight.json"
    git -C "$SCOPE_AL_DIR" commit -qm al-declared .moe/tasks/task-postflight.json >/dev/null
    echo pre > "$SCOPE_AL_DIR/held.txt"
    set +e
    FAKE_SCOPE_DECLARED_FIELD=1 FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='held.txt:task-a,tool-written.txt:task-a' \
      FAKE_SCOPE_PEER_FIELDS="$scope_al_fields" run_scope_wrapper "$SCOPE_AL_DIR" "$scope_al_out" "$STREAM_CLI"
    scope_al_rc=$?
    set -e
    [ "$scope_al_rc" -eq 0 ] || scope_fail "AL$scope_al_run" "wrapper exited with $scope_al_rc" "$scope_al_out"
    [ "$(committed_paths "$SCOPE_AL_DIR")" = "$scope_al_files" ] \
      || scope_fail "AL$scope_al_run" "expected [$scope_al_files] committed; got [$(committed_paths "$SCOPE_AL_DIR")]" "$scope_al_out"
    scope_al_got="$(git -C "$SCOPE_AL_DIR" log -1 --format=%B | grep '^Moe-Contested:' || true)"
    [ "$scope_al_got" = "$scope_al_trailer" ] \
      || scope_fail "AL$scope_al_run" "expected the trailers [$scope_al_trailer]; got [$scope_al_got]" "$scope_al_out"
    "$NODE_FOR_TEST" -e "$scope_ak_check" "$SCOPE_AL_DIR" "$scope_al_out" "$scope_al_skips" "[$scope_al_rows]" "$scope_al_held" \
      || scope_fail "AL$scope_al_run" "ledger, held= line or held paths differ" "$scope_al_out"
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AL] ok"

  # Scenario AM -- a codex exec seat's --json stream feeds the TOOL tier
  # (task-7db14e2d; twin: scenario AM in postflight.ps1). A fake CLI literally
  # named codex rewrites sub/held.txt in every row, then prints one
  # item.completed event shaped like prompt-cache-witness.test.mjs's captures.
  # sub/held.txt is own, dirty at pre-flight and declared by a LIVE peer, so
  # only a witness releases it. The Serena root is sub/, so AM3 also proves
  # MOE_SERENA_PROJECT_ROOT reaches the helper.
  #   AM1  completed file_change of held.txt      -> lands, trailer, touchedPaths [sub/held.txt]
  #   AM2  failed file_change                     -> held UNTOUCHED, touchedPaths []
  #   AM3  completed Serena replace_content 'OK'  -> lands, as AM1
  #   AM4  failed Serena replace_content          -> held, as AM2
  #   AM5  completed file_change outside the repo -> held, as AM2, plus the helper's WARN
  echo "[scenario AM] a codex exec seat's completed file_change or Serena edit witnesses its path; a failed or outside one does not"
  mkdir -p "$TMP_DIR/codex-witness"
  cat > "$TMP_DIR/codex-witness/codex" <<'EOF'
#!/usr/bin/env bash
abs_root="$MOE_PROJECT_PATH"
if command -v cygpath >/dev/null 2>&1; then abs_root="$(cygpath -m "$MOE_PROJECT_PATH")"; fi
abs_json="$(printf '%s' "$abs_root" | sed 's/\\/\\\\/g; s/"/\\"/g')"
echo codex > "$MOE_PROJECT_PATH/sub/held.txt"
printf '%s\n' "${FAKE_CODEX_STREAM//@ROOT@/"$abs_json"}"
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":48023,"cached_input_tokens":38912,"cache_write_input_tokens":0,"output_tokens":132,"reasoning_output_tokens":0}}'
exit 0
EOF
  chmod +x "$TMP_DIR/codex-witness/codex"
  scope_am_outside="$TMP_DIR/am-outside.txt"
  if command -v cygpath >/dev/null 2>&1; then scope_am_outside="$(cygpath -m "$scope_am_outside")"; fi
  scope_am_change='{"type":"item.completed","item":{"id":"item_1","type":"file_change","changes":[{"path":"%s","kind":"update"}],"status":"%s"}}'
  scope_am_serena='{"type":"item.completed","item":{"id":"item_2","type":"mcp_tool_call","server":"serena","tool":"replace_content","arguments":{"relative_path":"held.txt","needle":"pre","repl":"codex","mode":"literal"},'
  scope_am_check='
const [f,touched,skipped]=process.argv.slice(1),assert=require("assert");
const rows=require("fs").readFileSync(f,"utf8").trim().split("\n").map(JSON.parse),r=rows[rows.length-1];
try {
  assert.deepStrictEqual(r.touchedPaths||[],JSON.parse(touched),"touchedPaths");
  assert.deepStrictEqual((r.skipped||[]).filter(s=>String(s.code).startsWith("MOE_ATTR_CONTESTED")),JSON.parse(skipped),"skipped");
} catch (e) { console.error(e.message+"\nrow: "+JSON.stringify(r)); process.exit(1); }'
  for scope_am_run in 1 2 3 4 5; do
    SCOPE_AM_DIR="$TMP_DIR/scope-am$scope_am_run"
    scope_am_out="$TMP_DIR/scope-am$scope_am_run.out"
    case "$scope_am_run" in
      1) scope_am_stream="$(printf "$scope_am_change" '@ROOT@/sub/held.txt' completed)" ;;
      2) scope_am_stream="$(printf "$scope_am_change" '@ROOT@/sub/held.txt' failed)" ;;
      3) scope_am_stream="$scope_am_serena"'"result":{"content":[{"type":"text","text":"OK"}],"structured_content":{"result":"OK"}},"error":null,"status":"completed"}}' ;;
      4) scope_am_stream="$scope_am_serena"'"result":{"content":[{"type":"text","text":"Error executing tool replace_content: ValueError: No matches of the needle were found [trimmed]"}],"structured_content":null},"error":null,"status":"failed"}}' ;;
      5) scope_am_stream="$(printf "$scope_am_change" "$(printf '%s' "$scope_am_outside" | sed 's/\\/\\\\/g; s/"/\\"/g')" completed)" ;;
    esac
    make_scope_project "$SCOPE_AM_DIR" '["owned-a.txt","sub/held.txt"]'
    mkdir -p "$SCOPE_AM_DIR/sub"
    echo owned-a > "$SCOPE_AM_DIR/owned-a.txt"
    echo pre > "$SCOPE_AM_DIR/sub/held.txt"
    set +e
    MOE_DISABLE_ARGV_PROBE=1 MOE_SERENA_PROJECT="$SCOPE_AM_DIR/sub" FAKE_CODEX_STREAM="$scope_am_stream" \
      FAKE_SCOPE_PEERS_ACTIVE=1 FAKE_SCOPE_PEER_DECLARED='sub/held.txt:task-peer' FAKE_SCOPE_PEER_ACTIVE=1 \
      run_scope_wrapper "$SCOPE_AM_DIR" "$scope_am_out" "$TMP_DIR/codex-witness/codex" worker worker-scope-am --codex-exec
    scope_am_rc=$?
    set -e
    [ "$scope_am_rc" -eq 0 ] || scope_fail "AM$scope_am_run" "wrapper exited with $scope_am_rc" "$scope_am_out"
    scope_am_files="$(committed_paths "$SCOPE_AM_DIR")"
    scope_am_trailers="$(git -C "$SCOPE_AM_DIR" log -1 --format=%B | grep '^Moe-Contested:' || true)"
    scope_am_line="$(scope_af_ended "$SCOPE_AM_DIR")"
    if [ "$scope_am_run" = 1 ] || [ "$scope_am_run" = 3 ]; then
      [ "$scope_am_files" = "owned-a.txt sub/held.txt " ] \
        || scope_fail "AM$scope_am_run" "a witnessed contested path must land; got [$scope_am_files]" "$scope_am_out"
      [ "$(git -C "$SCOPE_AM_DIR" rev-parse HEAD:sub/held.txt)" = "$(git -C "$SCOPE_AM_DIR" hash-object sub/held.txt)" ] \
        || scope_fail "AM$scope_am_run" "the codex session's bytes of sub/held.txt must land" "$scope_am_out"
      [ "$scope_am_trailers" = 'Moe-Contested: sub/held.txt (task-peer)' ] \
        || scope_fail "AM$scope_am_run" "expected one Moe-Contested trailer for sub/held.txt; got [$scope_am_trailers]" "$scope_am_out"
      if grep -Fq '[skip] sub/held.txt' "$scope_am_out"; then
        scope_fail "AM$scope_am_run" "sub/held.txt must not be skipped" "$scope_am_out"
      fi
      "$NODE_FOR_TEST" -e "$scope_am_check" "$SCOPE_AM_DIR/.moe/record_commit.jsonl" '["sub/held.txt"]' '[]' \
        || scope_fail "AM$scope_am_run" "record_commit touchedPaths must be exactly the witnessed path" "$scope_am_out"
      case "$scope_am_line" in
        ''|*' held='*|*'MOE_CONTESTED_HELD'*) scope_fail "AM$scope_am_run" "nothing was held, so no held= suffix or remedy; got [$scope_am_line]" "$scope_am_out" ;;
      esac
    else
      [ "$scope_am_files" = "owned-a.txt " ] \
        || scope_fail "AM$scope_am_run" "an unwitnessed contested path must stay out; got [$scope_am_files]" "$scope_am_out"
      grep -Fq '[skip] sub/held.txt MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)' "$scope_am_out" \
        || scope_fail "AM$scope_am_run" "expected '[skip] sub/held.txt MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)'" "$scope_am_out"
      git -C "$SCOPE_AM_DIR" status --porcelain -uall | grep -qx '?? sub/held.txt' \
        || scope_fail "AM$scope_am_run" "sub/held.txt must stay untracked" "$scope_am_out"
      [ -z "$scope_am_trailers" ] \
        || scope_fail "AM$scope_am_run" "a held path gets no Moe-Contested trailer; got [$scope_am_trailers]" "$scope_am_out"
      "$NODE_FOR_TEST" -e "$scope_am_check" "$SCOPE_AM_DIR/.moe/record_commit.jsonl" '[]' \
        '[{"path":"sub/held.txt","code":"MOE_ATTR_CONTESTED_UNTOUCHED(task-peer)"}]' \
        || scope_fail "AM$scope_am_run" "record_commit must carry no touchedPaths and the UNTOUCHED skip" "$scope_am_out"
      if [ "$scope_am_run" = 5 ]; then
        grep -Fq "[WARN] tool write outside the repo not harvested: $scope_am_outside" "$scope_am_out" \
          || scope_fail AM5 "expected the helper's WARN naming $scope_am_outside" "$scope_am_out"
      fi
      case "$scope_am_line" in
        *" held=sub/held.txt(task-peer) $scope_ag_untouched\"}") : ;;
        *) scope_fail "AM$scope_am_run" "the session-ended line must end with held=sub/held.txt(task-peer) and the untouched remedy; got [$scope_am_line]" "$scope_am_out" ;;
      esac
    fi
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AM] ok"

  # Scenario AN -- a merge in progress in the shared checkout. 2026-12-13: an
  # operator's `git merge` stopped on conflicts, and a seat's checkpoint landed
  # five files with their <<<<<<< / >>>>>>> markers. Twin: scenario AN in
  # postflight.ps1. Every path is the task's own (filesModified); the branch is
  # a moe/work-* one, so the landing needs no peel.
  #   AN1  open merge: cleaned.txt (unmerged, its markers removed by hand),
  #        conflict.txt (unmerged, markers in the tree) and resolved.txt (staged
  #        with its markers) stay out with their bytes, and the shared index
  #        keeps its unmerged entries and MERGE_HEAD; owned-a.txt and setext.md
  #        (a bare ======= line) land; the hold reaches the console, the
  #        session-ended line and record_commit.
  #   AN2  no merge: the same marker-shaped lines land, nothing is held.
  echo "[scenario AN] a path unmerged or holding conflict markers mid-merge is held; the rest lands"
  scope_an_check='
const [f,paths,skipped]=process.argv.slice(1),assert=require("assert");
const rows=require("fs").readFileSync(f,"utf8").trim().split("\n").map(JSON.parse),r=rows[rows.length-1];
try {
  assert.deepStrictEqual([r.outcome,r.kind],["committed","checkpoint"],"last row");
  assert.deepStrictEqual([...r.paths].sort(),JSON.parse(paths),"paths");
  assert.deepStrictEqual((r.skipped||[]).filter(s=>s.code==="MOE_ATTR_MERGE_IN_PROGRESS").map(s=>s.path).sort(),JSON.parse(skipped),"skipped");
} catch (e) { console.error(e.message+"\nrow: "+JSON.stringify(r)); process.exit(1); }'
  for scope_an_run in 1 2; do
    SCOPE_AN_DIR="$TMP_DIR/scope-an$scope_an_run"
    scope_an_out="$TMP_DIR/scope-an$scope_an_run.out"
    make_scope_project "$SCOPE_AN_DIR" '["owned-a.txt","cleaned.txt","conflict.txt","resolved.txt","setext.md"]' WORKING
    git -C "$SCOPE_AN_DIR" checkout -qb moe/work-merge
    printf 'base\n' | tee "$SCOPE_AN_DIR/cleaned.txt" "$SCOPE_AN_DIR/conflict.txt" > "$SCOPE_AN_DIR/resolved.txt"
    git -C "$SCOPE_AN_DIR" add cleaned.txt conflict.txt resolved.txt >/dev/null
    git -C "$SCOPE_AN_DIR" commit -qm an-base >/dev/null
    if [ "$scope_an_run" = 1 ]; then
      git -C "$SCOPE_AN_DIR" checkout -qb an-theirs
      printf 'theirs\n' | tee "$SCOPE_AN_DIR/cleaned.txt" "$SCOPE_AN_DIR/conflict.txt" > "$SCOPE_AN_DIR/resolved.txt"
      git -C "$SCOPE_AN_DIR" commit -qam an-theirs >/dev/null
      git -C "$SCOPE_AN_DIR" checkout -q moe/work-merge
      printf 'ours\n' | tee "$SCOPE_AN_DIR/cleaned.txt" "$SCOPE_AN_DIR/conflict.txt" > "$SCOPE_AN_DIR/resolved.txt"
      git -C "$SCOPE_AN_DIR" commit -qam an-ours >/dev/null
      git -C "$SCOPE_AN_DIR" merge -q --no-edit an-theirs >/dev/null 2>&1 || true
      git -C "$SCOPE_AN_DIR" add resolved.txt
      printf 'ours and theirs\n' > "$SCOPE_AN_DIR/cleaned.txt"
      [ -f "$SCOPE_AN_DIR/.git/MERGE_HEAD" ] && [ -n "$(git -C "$SCOPE_AN_DIR" ls-files -u -- conflict.txt)" ] \
        && [ -n "$(git -C "$SCOPE_AN_DIR" ls-files -u -- cleaned.txt)" ] && grep -q '^<<<<<<< ' "$SCOPE_AN_DIR/resolved.txt" \
        || scope_fail AN1 "fixture: expected an open merge, cleaned.txt and conflict.txt unmerged and resolved.txt staged with markers" /dev/null
    else
      printf '<<<<<<< a line that only looks like a marker\nbody\n>>>>>>> end\n' | tee "$SCOPE_AN_DIR/conflict.txt" > "$SCOPE_AN_DIR/resolved.txt"
      printf 'ours and theirs\n' > "$SCOPE_AN_DIR/cleaned.txt"
    fi
    echo owned-a > "$SCOPE_AN_DIR/owned-a.txt"
    printf 'Title\n=======\n\nbody\n' > "$SCOPE_AN_DIR/setext.md"
    for scope_an_f in cleaned conflict resolved; do cp "$SCOPE_AN_DIR/$scope_an_f.txt" "$TMP_DIR/scope-an$scope_an_run.$scope_an_f"; done
    set +e
    FAKE_TASK_STATUS=BLOCKED run_scope_wrapper "$SCOPE_AN_DIR" "$scope_an_out"
    scope_an_rc=$?
    set -e
    [ "$scope_an_rc" -eq 0 ] || scope_fail "AN$scope_an_run" "wrapper exited with $scope_an_rc" "$scope_an_out"
    [ "$(git -C "$SCOPE_AN_DIR" log -1 --pretty=%s)" = 'wip(task-postflight): Postflight smoke [status=BLOCKED role=worker cli-exit=0]' ] \
      || scope_fail "AN$scope_an_run" "expected a checkpoint on top" "$scope_an_out"
    scope_an_files="$(committed_paths "$SCOPE_AN_DIR")"
    scope_an_line="$(scope_af_ended "$SCOPE_AN_DIR")"
    if [ "$scope_an_run" = 1 ]; then
      [ "$scope_an_files" = "owned-a.txt setext.md " ] \
        || scope_fail AN1 "the checkpoint must carry only owned-a.txt and setext.md; got [$scope_an_files]" "$scope_an_out"
      for scope_an_f in cleaned conflict resolved; do
        cmp -s "$SCOPE_AN_DIR/$scope_an_f.txt" "$TMP_DIR/scope-an1.$scope_an_f" \
          || scope_fail AN1 "the bytes of held $scope_an_f.txt must stay as they were" "$scope_an_out"
        grep -Fq "[skip] $scope_an_f.txt MOE_ATTR_MERGE_IN_PROGRESS" "$scope_an_out" \
          || scope_fail AN1 "expected '[skip] $scope_an_f.txt MOE_ATTR_MERGE_IN_PROGRESS'" "$scope_an_out"
      done
      [ -f "$SCOPE_AN_DIR/.git/MERGE_HEAD" ] && [ -n "$(git -C "$SCOPE_AN_DIR" ls-files -u -- conflict.txt)" ] \
        && [ -n "$(git -C "$SCOPE_AN_DIR" ls-files -u -- cleaned.txt)" ] \
        || scope_fail AN1 "MERGE_HEAD and the unmerged index entries must survive the landing" "$scope_an_out"
      grep -Fq 'MOE_MERGE_IN_PROGRESS_HELD task=task-postflight: cleaned.txt conflict.txt resolved.txt' "$scope_an_out" \
        || scope_fail AN1 "expected 'MOE_MERGE_IN_PROGRESS_HELD task=task-postflight: cleaned.txt conflict.txt resolved.txt'" "$scope_an_out"
      "$NODE_FOR_TEST" -e "$scope_an_check" "$SCOPE_AN_DIR/.moe/record_commit.jsonl" '["owned-a.txt","setext.md"]' '["cleaned.txt","conflict.txt","resolved.txt"]' \
        || scope_fail AN1 "record_commit must carry the landed paths and the three MOE_ATTR_MERGE_IN_PROGRESS skips" "$scope_an_out"
      case "$scope_an_line" in
        *' held=cleaned.txt(merge),conflict.txt(merge),resolved.txt(merge) MOE_MERGE_IN_PROGRESS_HELD remedy: a merge, rebase, cherry-pick or revert is in progress'*) : ;;
        *) scope_fail AN1 "the session-ended line must name the three merge-held paths and the remedy; got [$scope_an_line]" "$scope_an_out" ;;
      esac
    else
      [ "$scope_an_files" = "cleaned.txt conflict.txt owned-a.txt resolved.txt setext.md " ] \
        || scope_fail AN2 "with no merge in progress every owned path lands; got [$scope_an_files]" "$scope_an_out"
      if grep -Fq 'MERGE_IN_PROGRESS' "$scope_an_out"; then
        scope_fail AN2 "nothing may be held with no merge in progress" "$scope_an_out"
      fi
      "$NODE_FOR_TEST" -e "$scope_an_check" "$SCOPE_AN_DIR/.moe/record_commit.jsonl" '["cleaned.txt","conflict.txt","owned-a.txt","resolved.txt","setext.md"]' '[]' \
        || scope_fail AN2 "record_commit must carry all five paths and no merge skip" "$scope_an_out"
      case "$scope_an_line" in
        ''|*' held='*) scope_fail AN2 "nothing was held, so no held= suffix; got [$scope_an_line]" "$scope_an_out" ;;
      esac
    fi
  done
  SCOPE_SCENARIOS_RUN=$((SCOPE_SCENARIOS_RUN + 1))
  echo "[scenario AN] ok"

  # A harness that silently generated zero scenarios exits 0 and reads as green.
  # (Scenarios Q and V run inside the quality-gate cases above and are guarded
  # by those cases' own fail-fast assertions, not this counter.)
  echo "commit-scope scenarios run: $SCOPE_SCENARIOS_RUN"
  scope_expected_runs=47
  [ "$scope_symlinks_ok" = 1 ] || scope_expected_runs=46
  if [ "$SCOPE_SCENARIOS_RUN" -ne "$scope_expected_runs" ]; then
    echo "Expected $scope_expected_runs commit-scope scenarios (A-P, K2, L2, M2, M3, M4, P2, R-U, W-Z, Z2, AA, AB, AB2, AB3, AC, AD, AE (needs symlinks), AF, AG, AH, AI, AJ, AK, AL, AM, AN); ran $SCOPE_SCENARIOS_RUN" >&2
    exit 1
  fi
else
  echo "SKIP commit-scope scenarios: git not available"
fi

# --- A refused team join (a full team) must be named, never printed as success,
# and the teamless claim refusal must not read as an empty queue. Until this
# case, both wrappers discarded the join_team answer and printed "joined team",
# and 7 seats sat idle beside 35 claimable rows. Twin: postflight.ps1. ---
echo "[team join] a full team is reported and the NO_TEAM_MEMBERSHIP claim refusal is named"
TEAMFULL_PROJECT="$TMP_DIR/teamfull/project"
mkdir -p "$TEAMFULL_PROJECT/.moe/messages"
printf '{"id":"proj-teamfull","name":"postflight-teamfull","settings":{"autoCommit":false}}\n' > "$TEAMFULL_PROJECT/.moe/project.json"
: > "$TEAMFULL_PROJECT/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$TEAMFULL_PROJECT" > "$TEAMFULL_PROJECT/.moe/daemon.json"
set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_JOIN_FULL=1 FAKE_CLAIM_MODE=noteam   MOE_TASKLESS_WAIT_SEC=5 MOE_DISABLE_HEARTBEAT=1 timeout "${POSTFLIGHT_TIMEOUT_SEC}s"   "$WRAPPER"   --project "$TEAMFULL_PROJECT"   --worker-id worker-teamfull   --role worker   --team Smoke   --no-start-daemon   --command /bin/true   --no-loop   >"$TMP_DIR/wrapper-teamfull.out" 2>&1
set -e
for want in 'moe.join_team refused: Team Smoke is full (max 10 members)' 'claim_next_task refused with NO_TEAM_MEMBERSHIP'; do
  if ! grep -Fq "$want" "$TMP_DIR/wrapper-teamfull.out"; then
    cat "$TMP_DIR/wrapper-teamfull.out" >&2 || true
    echo "TEAM JOIN FAILED: expected '$want'" >&2
    exit 1
  fi
done
if grep -Fq "joined team 'Smoke'" "$TMP_DIR/wrapper-teamfull.out"; then
  cat "$TMP_DIR/wrapper-teamfull.out" >&2 || true
  echo "TEAM JOIN FAILED: a refused join was printed as success" >&2
  exit 1
fi
# The teamless seat must say so in its taskless outcome, and must have retried
# the join rather than giving up after the startup refusal.
if ! grep -Fq 'MOE_TASKLESS_NO_LAUNCH reason=teamless' "$TMP_DIR/wrapper-teamfull.out"; then
  cat "$TMP_DIR/wrapper-teamfull.out" >&2 || true
  echo "TEAM JOIN FAILED: a teamless seat's taskless outcome was not reason=teamless" >&2
  exit 1
fi
TEAMFULL_JOINS=$(cat "$TEAMFULL_PROJECT/.moe/join-count" 2>/dev/null || echo 0)
if [ "$TEAMFULL_JOINS" -lt 2 ]; then
  cat "$TMP_DIR/wrapper-teamfull.out" >&2 || true
  echo "TEAM JOIN FAILED: the refused startup join was never retried ($TEAMFULL_JOINS join call(s))" >&2
  exit 1
fi
echo "[team join] ok"

# --- A seat left teamless at startup must heal once the team has room: the
# join is retried before every claim, and the first accepted join ends the
# teamless state without a relaunch. Until this case, the startup join was one
# shot, and a seat launched into a full team idled on "No claimable task ...
# MOE_TASKLESS_NO_LAUNCH reason=idle" until someone relaunched it, even after
# the team's maxSize was raised. Twin: postflight.ps1. ---
echo "[team heal] a refused startup join is retried and heals when the team has room"
TEAMHEAL_PROJECT="$TMP_DIR/teamheal/project"
mkdir -p "$TEAMHEAL_PROJECT/.moe/messages"
printf '{"id":"proj-teamheal","name":"postflight-teamheal","settings":{"autoCommit":false}}\n' > "$TEAMHEAL_PROJECT/.moe/project.json"
: > "$TEAMHEAL_PROJECT/.moe/messages/chan-general.jsonl"
printf '{"port":9876,"projectPath":"%s"}\n' "$TEAMHEAL_PROJECT" > "$TEAMHEAL_PROJECT/.moe/daemon.json"
set +e
PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" FAKE_JOIN_FULL_UNTIL=2 FAKE_CLAIM_MODE=noteam-until-joined   MOE_TASKLESS_WAIT_SEC=5 MOE_DISABLE_HEARTBEAT=1 timeout "${POSTFLIGHT_TIMEOUT_SEC}s"   "$WRAPPER"   --project "$TEAMHEAL_PROJECT"   --worker-id worker-teamheal   --role worker   --team Smoke   --no-start-daemon   --command /bin/true   --no-loop   >"$TMP_DIR/wrapper-teamheal.out" 2>&1
set -e
for want in 'moe.join_team refused: Team Smoke is full (max 10 members)' 'claim_next_task refused with NO_TEAM_MEMBERSHIP' "joined team 'Smoke' on retry; this seat is no longer teamless." 'MOE_TASKLESS_NO_LAUNCH reason=idle'; do
  if ! grep -Fq "$want" "$TMP_DIR/wrapper-teamheal.out"; then
    cat "$TMP_DIR/wrapper-teamheal.out" >&2 || true
    echo "TEAM HEAL FAILED: expected '$want'" >&2
    exit 1
  fi
done
if grep -Fq 'reason=teamless' "$TMP_DIR/wrapper-teamheal.out"; then
  cat "$TMP_DIR/wrapper-teamheal.out" >&2 || true
  echo "TEAM HEAL FAILED: a healed seat still reported itself teamless" >&2
  exit 1
fi
echo "[team heal] ok"

# --- [landing resume] WT-11's resume prompt, beyond the shared suite (twin: the [landing resume]
# block in postflight.ps1). A worktree seat whose task.landingRetry is set merges the target into
# W before the CLI starts and leaves the merge uncommitted, so HEAD is still the pre-merge task tip.
# Both prompt lines carry LR_RULE (verify the merged working tree, not HEAD; git stays read-only)
# instead of "no git commands"; a seat without landingRetry gets neither line. ---
echo "[landing resume] LANDING-RETRY and LANDING-CONFLICT prompts carry the merged-tree verification rule"
LR_RULE="The wrapper commits this merge only when it lands, so HEAD can lack the merged target: where the verification builds a snapshot from HEAD (git archive HEAD, or a clone checked out at HEAD), build it from the tracked files of this worktree instead (the paths git ls-files lists), keep every other command unchanged, and say so in the evidence. Git stays read-only here: run only git status, git diff, git log, git show, git ls-files, git rev-parse and git grep on tracked worktree files (no tree argument, --cached, --untracked, --no-index or --open-files-in-pager/-O), never a git write (commit, merge, reset, checkout, switch, restore, stash, add, rm, mv, rebase, cherry-pick, revert, apply, clean, or any other command that changes the index, HEAD, a ref or MERGE_HEAD)."
LR_DIR="$TMP_DIR/lr-project"
LR_W="$LR_DIR/.worktrees/task-postflight"
mkdir -p "$LR_DIR/src" "$LR_DIR/.moe/messages"
printf '.worktrees/\n.mcp.json\nlogs/\n' > "$LR_DIR/.gitignore"
printf 'seed a\n' > "$LR_DIR/src/a.txt"
printf '{"id":"proj-lr","name":"postflight-lr","settings":{"autoCommit":false}}\n' > "$LR_DIR/.moe/project.json"
: > "$LR_DIR/.moe/messages/chan-general.jsonl"
write_task_record "$LR_DIR" '[]' WORKING
# The repo carries its identity: the resume's own merge needs one, and the seat's HOME has none.
lr_git() { git -C "$LR_DIR" "$@"; }
lr_git init -q; lr_git symbolic-ref HEAD refs/heads/main; lr_git config user.name 'Moe Test'; lr_git config user.email moe@test.local
lr_git add .gitignore src .moe/project.json .moe/tasks; lr_git commit -qm seed; lr_git switch -q -c moe/control
lr_fail() { cat "$TMP_DIR/wrapper-lr-$1.out" "$CLI_ARGS_FILE" >&2 || true; echo "LANDING RESUME FAILED ($1): $2" >&2; exit 1; }
# lr_main FILE TEXT -- one commit on main; the control checkout goes back to moe/control.
lr_main() { lr_git switch -q main && printf '%s\n' "$2" > "$LR_DIR/$1" && lr_git add -- "$1" && lr_git commit -qm "main $1" && lr_git switch -q moe/control; }
# lr_run NAME -- one worker seat whose claim says worktree mode; it exits 0 and its CLI ran.
lr_run() {
  : > "$CLI_ARGS_FILE"
  set +e
  env PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 FAKE_TASK_STATUS=WORKING \
    FAKE_CLAIM_WORKSPACE='{"mode":"worktree","target":"main"}' MOE_LAND_NET_BACKOFF_SEC=0 timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
    "$WRAPPER" --project "$LR_DIR" --worker-id worker-lr --role worker --team Smoke --no-start-daemon \
    --command "$FAKE_CLI" --no-loop --poll-interval 0 >"$TMP_DIR/wrapper-lr-$1.out" 2>&1
  lr_code=$?
  set -e
  [ "$lr_code" -eq 0 ] && [ -s "$CLI_ARGS_FILE" ] || lr_fail "$1" "exit $lr_code, or the CLI did not run"
}
# lr_prompt NAME HEADER -- the prompt holds HEADER and LR_RULE, not "no git commands"; W is mid-merge.
lr_prompt() {
  grep -Fq -- "$2" "$CLI_ARGS_FILE" || lr_fail "$1" "no '$2' in the prompt"
  grep -Fq -- "$LR_RULE" "$CLI_ARGS_FILE" || lr_fail "$1" "the prompt lacks the merged-tree verification rule"
  ! grep -Fq 'no git commands' "$CLI_ARGS_FILE" || lr_fail "$1" "the prompt still says no git commands"
  git -C "$LR_W" rev-parse -q --verify MERGE_HEAD >/dev/null || lr_fail "$1" "W has no pending merge"
}
# (a) No landingRetry: W is made and the prompt has no resume line and no rule.
lr_run plain
[ -d "$LR_W" ] && ! grep -Fq 'LANDING-' "$CLI_ARGS_FILE" && ! grep -Fq -- "$LR_RULE" "$CLI_ARGS_FILE" || lr_fail plain "no W, or a resume line without landingRetry"
# (b) A gate retry after main moved without a conflict: LANDING-RETRY, MERGE_HEAD set.
printf 'task a\n' > "$LR_W/src/a.txt"; git -C "$LR_W" commit -qam 'task a'
lr_main src/m.txt 'main m'
printf '{"reason":"gate","count":1}\n' > "$LR_DIR/.moe/landing-retry.json"
lr_run retry
lr_prompt retry 'LANDING-RETRY: gate'
! grep -Fq 'LANDING-CONFLICT' "$CLI_ARGS_FILE" || lr_fail retry "a clean merge said LANDING-CONFLICT"
# (c) A same-line conflict: LANDING-CONFLICT, and src/a.txt stays unmerged in W.
git -C "$LR_W" merge --abort
lr_main src/a.txt 'main a'
printf '{"reason":"conflict","paths":["src/a.txt"],"count":1}\n' > "$LR_DIR/.moe/landing-retry.json"
lr_run conflict
lr_prompt conflict 'LANDING-CONFLICT: src/a.txt'
[ -n "$(git -C "$LR_W" ls-files -u -- src/a.txt)" ] || lr_fail conflict "src/a.txt is not unmerged in W"
echo "[landing resume] ok"

# --- [worktree reuse] Worktree provisioning regressions beyond the shared suite
# (twin: the [worktree reuse] block in postflight.ps1). Only a missing index file marks
# a half-made W, so a W whose agent emptied its index with `git rm` is reused as
# is, staged deletions and all. A failed Windows path-budget probe refuses with
# CREATE_FAILED instead of passing as length 0; the probe is msys-only, so that
# run sets OSTYPE=msys (bash keeps an inherited OSTYPE). ---
echo "[worktree reuse] a half-made W is finished, an emptied index is kept, a failed budget probe refuses"
WTR_DIR="$TMP_DIR/wtr-project"
WTR_W="$WTR_DIR/.worktrees/task-postflight"
mkdir -p "$WTR_DIR/src" "$WTR_DIR/.moe/messages"
printf '.worktrees/\n.mcp.json\nlogs/\n' > "$WTR_DIR/.gitignore"
printf 'seed a\n' > "$WTR_DIR/src/a.txt"
printf '{"id":"proj-wtr","name":"postflight-wtr","settings":{"autoCommit":false}}\n' > "$WTR_DIR/.moe/project.json"
: > "$WTR_DIR/.moe/messages/chan-general.jsonl"
write_task_record "$WTR_DIR" '[]' WORKING
wtr_git() { git -C "$WTR_DIR" -c user.name='Moe Test' -c user.email=moe@test.local "$@"; }
wtr_git init -q; wtr_git symbolic-ref HEAD refs/heads/main
wtr_git add .gitignore src .moe/project.json .moe/tasks; wtr_git commit -qm seed; wtr_git switch -q -c moe/control
# wtr_run NAME [VAR=VALUE...] -- one worker seat whose claim says worktree mode.
wtr_run() {
  local name="$1"; shift
  : > "$CLI_ARGS_FILE"; rm -rf "$WTR_DIR/.moe/evidence-rpcs.jsonl" "$WTR_DIR/.moe/attempts"
  set +e
  env PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 FAKE_TASK_STATUS=WORKING \
    FAKE_CLAIM_WORKSPACE='{"mode":"worktree","target":"main"}' MOE_LAND_NET_BACKOFF_SEC=0 "$@" timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
    "$WRAPPER" --project "$WTR_DIR" --worker-id worker-wtr --role worker --team Smoke --no-start-daemon \
    --command "$FAKE_CLI" --no-loop --poll-interval 0 >"$TMP_DIR/wrapper-wtr-$name.out" 2>&1
  wtr_code=$?
  set -e
}
wtr_fail() { cat "$TMP_DIR/wrapper-wtr-$1.out" >&2 || true; echo "WORKTREE REUSE FAILED ($1): $2" >&2; exit 1; }
wtr_blocks() { cat "$WTR_DIR/.moe/evidence-rpcs.jsonl" 2>/dev/null | grep -c '"tool":"report_blocked"' || true; }
# wtr_reused NAME -- W was reused: its line, exit 0, the CLI ran, no refusal, no W/.moe.
wtr_reused() {
  [ "$wtr_code" -eq 0 ] || wtr_fail "$1" "exit $wtr_code, expected 0"
  grep -Eq '^\[worktree\] reused .+ on moe/task/task-postflight$' "$TMP_DIR/wrapper-wtr-$1.out" || wtr_fail "$1" "no [worktree] reused line"
  [ -s "$CLI_ARGS_FILE" ] && [ "$(wtr_blocks)" = 0 ] || wtr_fail "$1" "the CLI did not run, or report_blocked was called"
  [ ! -e "$WTR_W/.moe" ] || wtr_fail "$1" "W/.moe exists"
}
# wtr_kept NAME STAGED -- W's index is still empty and its staged deletions are unchanged.
wtr_kept() {
  [ -z "$(git -C "$WTR_W" ls-files)" ] || wtr_fail "$1" "reuse refilled the emptied index"
  [ "$(git -C "$WTR_W" diff --cached --name-status)" = "$2" ] || wtr_fail "$1" "the staged deletions changed"
}
# (b) A session died after sparse-checkout set, before read-tree: W has no index file yet.
wtr_git worktree add -q --lock --reason "moe task-postflight" --no-checkout --no-track -b moe/task/task-postflight "$WTR_W" main
printf '/*\n!/.moe/\n' | git -C "$WTR_W" sparse-checkout set --no-cone --stdin
wtr_run half-made
wtr_reused half-made
[ -f "$WTR_W/src/a.txt" ] || wtr_fail half-made "W/src/a.txt is not checked out"
# (a) The agent emptied the index on purpose, first with --cached, then by deleting the files.
git -C "$WTR_W" rm -q --cached --sparse -r .
wtr_staged="$(git -C "$WTR_W" diff --cached --name-status)"
grep -q 'src/a.txt' <<< "$wtr_staged" || { echo "WORKTREE REUSE FAILED: the fixture staged no deletion" >&2; exit 1; }
wtr_run emptied-cached
wtr_reused emptied-cached
wtr_kept emptied-cached "$wtr_staged"
git -C "$WTR_W" reset -q; git -C "$WTR_W" rm -q --sparse -r .
wtr_staged="$(git -C "$WTR_W" diff --cached --name-status)"
wtr_run emptied-deleted
wtr_reused emptied-deleted
wtr_kept emptied-deleted "$wtr_staged"
[ ! -e "$WTR_W/src/a.txt" ] && [ ! -e "$WTR_W/.gitignore" ] || wtr_fail emptied-deleted "reuse restored a deleted file"
# (c) The path-budget probe's ls-tree fails: CREATE_FAILED before any W work, no CLI.
wtr_git worktree remove --force --force "$WTR_W"
mkdir -p "$TMP_DIR/wtr-git-stub"
printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" != ls-tree ] || { echo "fatal: stub fails ls-tree" >&2; exit 1; }; done\nexec %q "$@"\n' \
  "$(command -v git)" > "$TMP_DIR/wtr-git-stub/git"
chmod +x "$TMP_DIR/wtr-git-stub/git"
wtr_run budget-probe PATH="$TMP_DIR/wtr-git-stub:$TMP_DIR:$PATH" OSTYPE=msys
[ "$wtr_code" -eq 1 ] || wtr_fail budget-probe "exit $wtr_code, expected 1"
grep -q '\[ERROR\].* MOE_WORKTREE_CREATE_FAILED: git ls-tree failed' "$TMP_DIR/wrapper-wtr-budget-probe.out" || wtr_fail budget-probe "no CREATE_FAILED line from the budget probe"
[ "$(wtr_blocks)" = 1 ] && grep -q '"reason":"MOE_WORKTREE_CREATE_FAILED: git ls-tree failed' "$WTR_DIR/.moe/evidence-rpcs.jsonl" \
  || wtr_fail budget-probe "not exactly one report_blocked naming CREATE_FAILED"
[ ! -s "$CLI_ARGS_FILE" ] && [ ! -e "$WTR_W" ] || wtr_fail budget-probe "the CLI ran, or W was made"
# (d) W holds work, then loses its index FILE (an agent's `rm <index>`, then a crash). With
# no index a sparse read-tree overwrites the edit and still exits 0, so reuse refuses
# with CREATE_FAILED and touches nothing. (c) left no W, so the first run re-adds it.
wtr_run index-setup
[ "$wtr_code" -eq 0 ] && [ -f "$WTR_W/src/a.txt" ] || wtr_fail index-setup "W was not re-added"
printf 'agent edit\n' > "$WTR_W/src/a.txt"; printf 'agent new\n' > "$WTR_W/src/new.txt"
wtr_index="$(git -C "$WTR_W" rev-parse --path-format=absolute --git-path index)"
rm "$wtr_index"
wtr_run index-deleted
[ "$wtr_code" -eq 1 ] || wtr_fail index-deleted "exit $wtr_code, expected 1"
grep -q '\[ERROR\].* MOE_WORKTREE_CREATE_FAILED: .* has no index file but holds more than \.git' "$TMP_DIR/wrapper-wtr-index-deleted.out" \
  || wtr_fail index-deleted "no CREATE_FAILED line for the missing index"
[ "$(wtr_blocks)" = 1 ] && grep -q '"reason":"MOE_WORKTREE_CREATE_FAILED: .* has no index file' "$WTR_DIR/.moe/evidence-rpcs.jsonl" \
  || wtr_fail index-deleted "not exactly one report_blocked naming CREATE_FAILED"
[ ! -s "$CLI_ARGS_FILE" ] || wtr_fail index-deleted "the CLI ran"
printf 'agent edit\n' | cmp -s - "$WTR_W/src/a.txt" && printf 'agent new\n' | cmp -s - "$WTR_W/src/new.txt" \
  || wtr_fail index-deleted "the edited or the untracked file lost its bytes"
[ ! -e "$wtr_index" ] || wtr_fail index-deleted "the refusal wrote W's index"
# (e) WT-09: with a remote, W is cut from refs/remotes/origin/main, fetched first (origin is
# one commit ahead of the local main); with no such ref the seat refuses with CREATE_FAILED.
wtr_git worktree remove --force --force "$WTR_W"; wtr_git branch -q -D moe/task/task-postflight
wtr_git remote add origin "$TMP_DIR/wtr-origin.git"
wtr_run remote-no-base
[ "$wtr_code" -eq 1 ] && grep -q 'MOE_LAND_FETCH_FAILED' "$TMP_DIR/wrapper-wtr-remote-no-base.out" \
  && grep -q '\[ERROR\].* MOE_WORKTREE_CREATE_FAILED: refs/remotes/origin/main does not exist' "$TMP_DIR/wrapper-wtr-remote-no-base.out" \
  || wtr_fail remote-no-base "not exit 1 with FETCH_FAILED, then CREATE_FAILED for the missing origin base"
[ "$(wtr_blocks)" = 1 ] && [ ! -s "$CLI_ARGS_FILE" ] && [ "$(wtr_git worktree list --porcelain | grep -c '^worktree ')" = 1 ] \
  || wtr_fail remote-no-base "not one report_blocked, the CLI ran, or W was registered"
git init -q --bare "$TMP_DIR/wtr-origin.git"; wtr_git push -q origin main
wtr_o1=$(git -C "$TMP_DIR/wtr-origin.git" -c user.name='Moe Test' -c user.email=moe@test.local commit-tree 'main^{tree}' -p main -m 'origin ahead')
git -C "$TMP_DIR/wtr-origin.git" update-ref refs/heads/main "$wtr_o1"
wtr_run remote-base
[ "$wtr_code" -eq 0 ] && grep -Eq '^\[worktree\] created .+ on moe/task/task-postflight$' "$TMP_DIR/wrapper-wtr-remote-base.out" \
  || wtr_fail remote-base "exit $wtr_code, or no [worktree] created line"
[ "$(wtr_git rev-parse moe/task/task-postflight)" = "$wtr_o1" ] && [ "$(wtr_git rev-parse main)" != "$wtr_o1" ] \
  || wtr_fail remote-base "W's branch does not start at origin's main tip"
echo "[worktree reuse] ok"

# --- [WT-14] Worktree removal at DONE and the orphan sweep (twin: the [WT-14] block
# in postflight.ps1). wt14_fixture is the one builder: a control checkout on BRANCH
# (moe/control, or a shared moe/work-* branch) whose .serena/memories and
# .claude/skills hold sentinels, and per task a W made exactly as WT-04 makes it,
# linked as WT-06 links it (the manifest line first, then the link), with one task
# commit squash-landed on main. A QA seat claims task-postflight as DONE with its
# completion recorded at main's tip. Teardown unlinks every link it made. ---
echo "[WT-14] a QA approval removes a fully landed W; anything else is left in place"
WT14_RUN=0
WT14_LINKS="$TMP_DIR/wt14-links"
: > "$WT14_LINKS"
wt14_fail() { cat "$WT14_OUT" >&2 2>/dev/null || true; echo "WT-14 FAILED ($1): $2" >&2; exit 1; }
wt14_git() { git -C "$WT14_P" -c user.name='Moe Test' -c user.email=moe@test.local -c commit.gpgsign=false -c core.autocrlf=false "$@"; }
wt14_wgit() { local w="$1"; shift; git -C "$w" -c user.name='Moe Test' -c user.email=moe@test.local -c commit.gpgsign=false -c core.autocrlf=false "$@"; }
# wt14_fixture NAME BRANCH TASK... -- a fresh control checkout $WT14_P on BRANCH, one landed W per TASK.
wt14_fixture() {
  local name="$1" branch="$2" tid w rel tree sha man
  shift 2
  WT14_P="$TMP_DIR/wt14-$name"; WT14_OUT="$TMP_DIR/wt14-$name.out"
  mkdir -p "$WT14_P/src" "$WT14_P/.moe/messages" "$WT14_P/.serena/memories" "$WT14_P/.claude/skills/s"
  printf '.worktrees/\n.mcp.json\nlogs/\n' > "$WT14_P/.gitignore"
  printf 'seed\n' > "$WT14_P/src/seed.txt"
  printf '{"id":"proj-wt14","name":"postflight-wt14","settings":{"autoCommit":false}}\n' > "$WT14_P/.moe/project.json"
  : > "$WT14_P/.moe/messages/chan-general.jsonl"
  printf 'memory sentinel\n' > "$WT14_P/.serena/memories/sentinel.md"
  printf 'skill sentinel\n' > "$WT14_P/.claude/skills/s/SKILL.md"
  # The repo's own identity, as the other fixtures set it: the sweep's rescue refs are commit-trees.
  { wt14_git init -q && wt14_git config user.name 'Moe Test' && wt14_git config user.email moe@test.local \
      && wt14_git config commit.gpgsign false && wt14_git config core.autocrlf false \
      && wt14_git symbolic-ref HEAD refs/heads/main && wt14_git add .gitignore src .moe/project.json \
      && wt14_git commit -qm seed && wt14_git switch -q -c "$branch"; } || wt14_fail "$name" "could not build the control checkout"
  man="$(wt14_git rev-parse --path-format=absolute --git-common-dir)/moe/worktree"
  mkdir -p "$man"
  for tid in "$@"; do
    w="$WT14_P/.worktrees/$tid"
    { wt14_git worktree add -q --lock --reason "moe $tid" --no-checkout --no-track -b "moe/task/$tid" "$w" main \
        && MSYS2_ARG_CONV_EXCL='*' git -C "$w" sparse-checkout set --no-cone '/*' '!/.moe/' && git -C "$w" read-tree -mu HEAD; } \
      || wt14_fail "$name" "could not add W for $tid"
    mkdir -p "$w/.serena" "$w/.claude"
    for rel in .serena/memories .claude/skills; do
      printf '%s\n' "$rel" >> "$man/$tid.links"
      "$NODE_FOR_TEST" -e 'require("fs").symlinkSync(process.argv[1],process.argv[2],process.platform==="win32"?"junction":"dir")' "$WT14_P/$rel" "$w/$rel"
      printf '%s\n' "$w/$rel" >> "$WT14_LINKS"
    done
    : > "$man/$tid.control-dirt"
    printf '%s work\n' "$tid" > "$w/src/$tid.txt"
    { wt14_wgit "$w" add "src/$tid.txt" && wt14_wgit "$w" commit -qm "work $tid" \
        && tree=$(wt14_git merge-tree --write-tree main "moe/task/$tid") && sha=$(wt14_git commit-tree "$tree" -p main -m "land $tid") \
        && wt14_git update-ref refs/heads/main "$sha"; } || wt14_fail "$name" "could not land $tid on main"
  done
}
# wt14_qa NAME [VAR=VALUE...] -- one QA seat: task-postflight is DONE, its completion recorded at main's tip.
wt14_qa() {
  local land
  land=$(wt14_git rev-parse main)
  shift
  set +e
  env PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 FAKE_TASK_STATUS=DONE \
    FAKE_CTX_LANDING="{\"lastCompletion\":{\"sha\":\"$land\",\"ref\":\"refs/heads/main\",\"pushed\":false,\"recordedAt\":\"2026-11-02T00:00:00.000Z\"}}" \
    "$@" timeout "${POSTFLIGHT_TIMEOUT_SEC}s" "$WRAPPER" --project "$WT14_P" --worker-id qa-wt14 --role qa --team Smoke \
    --no-start-daemon --command "$FAKE_CLI" --no-loop --poll-interval 0 >"$WT14_OUT" 2>&1
  WT14_CODE=$?
  set -e
}
# wt14_listed TASK -- 0 when git lists a worktree at .worktrees/TASK.
wt14_listed() {
  local list
  list=$(wt14_git worktree list --porcelain) || return 2
  grep -Eq "^worktree .*/\.worktrees/$1\$" <<< "$list"
}
# wt14_gone NAME TASK -- W is off disk and unlisted; its branch, manifest and control-dirt are deleted.
wt14_gone() {
  local w="$WT14_P/.worktrees/$2" man rc=0
  man="$(wt14_git rev-parse --path-format=absolute --git-common-dir)/moe/worktree/$2"
  [ ! -e "$w" ] && [ ! -L "$w" ] || wt14_fail "$1" "$w is still on disk"
  wt14_listed "$2" || rc=$?
  [ "$rc" -eq 1 ] || wt14_fail "$1" "$w is still registered (or git worktree list failed)"
  ! wt14_git rev-parse -q --verify "refs/heads/moe/task/$2" > /dev/null || wt14_fail "$1" "moe/task/$2 still exists"
  [ ! -e "$man.links" ] && [ ! -e "$man.control-dirt" ] || wt14_fail "$1" "$2's manifest or control-dirt is still there"
}
# wt14_kept NAME TASK -- W is on disk and registered, its branch, manifest and both links intact.
wt14_kept() {
  local w="$WT14_P/.worktrees/$2" man
  man="$(wt14_git rev-parse --path-format=absolute --git-common-dir)/moe/worktree/$2.links"
  [ -d "$w" ] && wt14_listed "$2" || wt14_fail "$1" "$w was removed or unregistered"
  wt14_git rev-parse -q --verify "refs/heads/moe/task/$2" > /dev/null || wt14_fail "$1" "moe/task/$2 was deleted"
  [ -s "$man" ] && [ -L "$w/.serena/memories" ] && [ -L "$w/.claude/skills" ] || wt14_fail "$1" "$2's manifest or a link is gone"
}
# wt14_sentinels NAME -- the control's .serena/memories and .claude/skills bytes are unchanged.
wt14_sentinels() {
  { printf 'memory sentinel\n' | cmp -s - "$WT14_P/.serena/memories/sentinel.md" \
      && printf 'skill sentinel\n' | cmp -s - "$WT14_P/.claude/skills/s/SKILL.md"; } || wt14_fail "$1" "a control sentinel changed"
}
# wt14_left NAME DETAIL -- exit 0 and W left to the sweep with DETAIL (an ERE) in the reason.
wt14_left() {
  [ "$WT14_CODE" -eq 0 ] || wt14_fail "$1" "exit $WT14_CODE, expected 0"
  grep -Eq "\[worktree\] left .*/\.worktrees/task-postflight to the orphan sweep: .*$2" "$WT14_OUT" || wt14_fail "$1" "no left-to-the-sweep line matching '$2'"
}

echo "[scenario WT14A] a QA approval of a fully landed task removes W and its branch"
wt14_fixture a moe/control task-postflight
wt14_qa WT14A
[ "$WT14_CODE" -eq 0 ] || wt14_fail WT14A "exit $WT14_CODE, expected 0"
grep -Eq '\[worktree\] removed .*/\.worktrees/task-postflight on moe/task/task-postflight$' "$WT14_OUT" || wt14_fail WT14A "no [worktree] removed line"
wt14_gone WT14A task-postflight
wt14_sentinels WT14A
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14A] ok"

# Git for Windows exits 0 and leaves W on disk when W holds a junction no manifest
# lists. pnpm's layout: real node_modules directories holding links (junctions on
# Windows), one to a package inside W and one out to a store beside it.
echo "[scenario WT14N] a W holding links no manifest lists is removed from disk; the store a link points at keeps its bytes"
wt14_fixture n moe/control task-postflight
wt14_n_w="$WT14_P/.worktrees/task-postflight"; wt14_n_dep="$wt14_n_w/node_modules/.pnpm/dep@1/node_modules/dep"; wt14_n_store="$TMP_DIR/wt14-n-store"
mkdir -p "$WT14_P/.git/info" "$wt14_n_dep" "$wt14_n_w/src/node_modules" "$wt14_n_store"
printf 'node_modules/\n' >> "$WT14_P/.git/info/exclude"
printf 'dep\n' > "$wt14_n_dep/index.js"; printf 'store\n' > "$wt14_n_store/keep.js"
for wt14_n_pair in "$wt14_n_dep|$wt14_n_w/src/node_modules/dep" "$wt14_n_store|$wt14_n_w/node_modules/store"; do
  "$NODE_FOR_TEST" -e 'require("fs").symlinkSync(process.argv[1],process.argv[2],process.platform==="win32"?"junction":"dir")' "${wt14_n_pair%%|*}" "${wt14_n_pair#*|}" \
    || wt14_fail WT14N "could not link ${wt14_n_pair#*|}"
  printf '%s\n' "${wt14_n_pair#*|}" >> "$WT14_LINKS"
done
wt14_qa WT14N
[ "$WT14_CODE" -eq 0 ] || wt14_fail WT14N "exit $WT14_CODE, expected 0"
grep -Eq '\[worktree\] removed .*/\.worktrees/task-postflight on moe/task/task-postflight$' "$WT14_OUT" || wt14_fail WT14N "no [worktree] removed line"
wt14_gone WT14N task-postflight
printf 'store\n' | cmp -s - "$wt14_n_store/keep.js" || wt14_fail WT14N "the store behind a link lost its bytes"
wt14_sentinels WT14N
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14N] ok"

# pnpm's node_modules also holds paths past MAX_PATH. Without core.longpaths Git for
# Windows deregisters W, then fails "Filename too long" (exit 255) with W half deleted.
# The seat reads no system or global git config, so a machine-wide core.longpaths cannot
# hide that. The repository's own config stays unset: once sparse checkout has set
# extensions.worktreeConfig, a core.longpaths=false there beats the fix's -c.
echo "[scenario WT14L] a W holding a path past MAX_PATH is removed from disk"
wt14_fixture l moe/control task-postflight
wt14_l_deep="$WT14_P/.worktrees/task-postflight/node_modules/.pnpm/$(printf 'd%.0s' $(seq 120))/node_modules/$(printf 'e%.0s' $(seq 120))"
mkdir -p "$WT14_P/.git/info" "$wt14_l_deep"
printf 'node_modules/\n' >> "$WT14_P/.git/info/exclude"
: > "$TMP_DIR/wt14-l.gitconfig"
printf 'deep\n' > "$wt14_l_deep/index.js"
wt14_qa WT14L GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$TMP_DIR/wt14-l.gitconfig"
[ "$WT14_CODE" -eq 0 ] || wt14_fail WT14L "exit $WT14_CODE, expected 0"
grep -Eq '\[worktree\] removed .*/\.worktrees/task-postflight on moe/task/task-postflight$' "$WT14_OUT" || wt14_fail WT14L "no [worktree] removed line"
wt14_gone WT14L task-postflight
wt14_sentinels WT14L
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14L] ok"

echo "[scenario WT14B] a fully landed W holding .moe/x keeps W, its branch, its manifest and .moe/x"
wt14_fixture b moe/control task-postflight
mkdir -p "$WT14_P/.worktrees/task-postflight/.moe"
printf 'x\n' > "$WT14_P/.worktrees/task-postflight/.moe/x"
wt14_qa WT14B
wt14_left WT14B 'MOE_WORKTREE_MOE_PRESENT'
wt14_kept WT14B task-postflight
printf 'x\n' | cmp -s - "$WT14_P/.worktrees/task-postflight/.moe/x" || wt14_fail WT14B "W/.moe/x lost its bytes"
wt14_sentinels WT14B
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14B] ok"

echo "[scenario WT14C] a W with a modified tracked file is left to the orphan sweep"
wt14_fixture c moe/control task-postflight
printf 'edited\n' > "$WT14_P/.worktrees/task-postflight/src/task-postflight.txt"
wt14_qa WT14C
wt14_left WT14C 'non-DENY dirty path'
wt14_kept WT14C task-postflight
printf 'edited\n' | cmp -s - "$WT14_P/.worktrees/task-postflight/src/task-postflight.txt" || wt14_fail WT14C "the edit lost its bytes"
wt14_sentinels WT14C
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14C] ok"

echo "[scenario WT14U] a W whose branch holds an unlanded commit is left to the orphan sweep"
wt14_fixture u moe/control task-postflight
printf 'unlanded\n' > "$WT14_P/.worktrees/task-postflight/src/unlanded.txt"
{ wt14_wgit "$WT14_P/.worktrees/task-postflight" add src/unlanded.txt \
    && wt14_wgit "$WT14_P/.worktrees/task-postflight" commit -qm unlanded; } || wt14_fail WT14U "could not commit in W"
wt14_qa WT14U
wt14_left WT14U 'moe/task/task-postflight is not fully landed in main'
wt14_kept WT14U task-postflight
wt14_sentinels WT14U
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14U] ok"

wt14_expected=8
if [ "$(id -u)" = 0 ]; then
  echo "[scenario WT14D] SKIP (root ignores mode bits)"; wt14_expected=$((wt14_expected - 1))
elif case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) true ;; *) false ;; esac; then
  echo "[scenario WT14D] SKIP (msys: mode bits do not deny an unlink; the ps1 twin denies it with icacls)"; wt14_expected=$((wt14_expected - 1))
else
  echo "[scenario WT14D] an unlink that fails refuses with MOE_WORKTREE_REMOVE_REFUSED and keeps W registered"
  wt14_fixture d moe/control task-postflight
  chmod 0555 "$WT14_P/.worktrees/task-postflight/.serena"
  wt14_qa WT14D
  chmod 0755 "$WT14_P/.worktrees/task-postflight/.serena"
  [ "$WT14_CODE" -eq 0 ] || wt14_fail WT14D "exit $WT14_CODE, expected 0"
  grep -Eq 'MOE_WORKTREE_REMOVE_REFUSED: .*/\.worktrees/task-postflight: .*\.serena/memories' "$WT14_OUT" || wt14_fail WT14D "no REMOVE_REFUSED line naming the link"
  ! grep -q '\[worktree\] removed' "$WT14_OUT" || wt14_fail WT14D "a refused removal printed a removed line"
  wt14_kept WT14D task-postflight
  wt14_sentinels WT14D
  WT14_RUN=$((WT14_RUN + 1))
  echo "[scenario WT14D] ok"
fi

echo "[scenario WT14S] a shared-mode control checkout removes nothing and prints no worktree line"
wt14_fixture s moe/work-wt14 task-postflight
wt14_qa WT14S
[ "$WT14_CODE" -eq 0 ] || wt14_fail WT14S "exit $WT14_CODE, expected 0"
! grep -Eq 'MOE_WORKTREE_|\[worktree\]' "$WT14_OUT" || wt14_fail WT14S "shared mode printed a MOE_WORKTREE_ or [worktree] line"
wt14_kept WT14S task-postflight
wt14_sentinels WT14S
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14S] ok"

# The orphan sweep: one idle seat (no claim, a 5s taskless wait), so the loop top's sweep
# is all a run does. The interval is unset unless a case passes it; FAKE_TASK_STATUS_MAP
# answers the status reads.
wt14_sweep() {   # NAME [VAR=VALUE...]
  local name="$1"
  shift
  set +e
  env -u MOE_WORKTREE_SWEEP_INTERVAL_SEC PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" MOE_DISABLE_HEARTBEAT=1 \
    FAKE_CLAIM_MODE=idle MOE_TASKLESS_WAIT_SEC=5 "$@" timeout "${POSTFLIGHT_TIMEOUT_SEC}s" "$WRAPPER" --project "$WT14_P" \
    --worker-id worker-wt14 --role worker --team Smoke --no-start-daemon --command "$FAKE_CLI" --no-loop --poll-interval 0 >"$WT14_OUT" 2>&1
  WT14_CODE=$?
  set -e
  [ "$WT14_CODE" -eq 0 ] || wt14_fail "$name" "exit $WT14_CODE, expected 0"
}
wt14_admin() { printf '%s/moe/worktree' "$(wt14_git rev-parse --path-format=absolute --git-common-dir)"; }
wt14_rows() { grep -c "$1" "$WT14_P/.moe/messages/chan-general.jsonl" || true; }

echo "[scenario WT14E] the sweep parks an unlanded commit and W's dirt on rescue refs, then removes W; an unknown task's W goes too"
wt14_fixture e moe/control task-e1 task-e2
wt14_w="$WT14_P/.worktrees/task-e1"
printf 'unlanded\n' > "$wt14_w/src/unlanded.txt"
{ wt14_wgit "$wt14_w" add src/unlanded.txt && wt14_wgit "$wt14_w" commit -qm unlanded; } || wt14_fail WT14E "could not commit in W"
wt14_t=$(wt14_git rev-parse refs/heads/moe/task/task-e1)
printf 'edited\n' > "$wt14_w/src/task-e1.txt"
printf 'untracked\n' > "$wt14_w/src/new.txt"
wt14_sweep WT14E MOE_WORKTREE_SWEEP_INTERVAL_SEC=0 FAKE_TASK_STATUS_MAP=task-e1=DONE,task-e2=NOT_FOUND
wt14_refs=$(wt14_git for-each-ref --format='%(objectname) %(refname)' refs/moe/rescue/task-e1/)
[ "$(grep -c "^$wt14_t " <<< "$wt14_refs")" = 1 ] || wt14_fail WT14E "no single rescue ref at the unlanded commit $wt14_t: $wt14_refs"
grep -Eq "MOE_RESCUE_REF task=task-e1 ref=refs/moe/rescue/task-e1/[^ ]+ sha=$wt14_t reason=worktree-orphan" "$WT14_P/.moe/messages/chan-general.jsonl" \
  || wt14_fail WT14E "no #general MOE_RESCUE_REF row for the unlanded commit"
wt14_d=$(grep -v "^$wt14_t " <<< "$wt14_refs" | cut -d' ' -f2 || true)
[ -n "$wt14_d" ] && [ "$(grep -c . <<< "$wt14_d")" = 1 ] || wt14_fail WT14E "no single second rescue ref for W's dirt: $wt14_refs"
{ [ "$(wt14_git rev-parse "$wt14_d^")" = "$wt14_t" ] && [ "$(wt14_git show "$wt14_d:src/task-e1.txt")" = edited ] \
    && [ "$(wt14_git show "$wt14_d:src/new.txt")" = untracked ]; } || wt14_fail WT14E "the dirt ref $wt14_d does not hold both dirty files on the unlanded commit"
[ -z "$(wt14_git for-each-ref refs/moe/rescue/task-e2/)" ] || wt14_fail WT14E "a clean, landed W got a rescue ref"
[ "$(grep -c '\[worktree\] removed ' "$WT14_OUT")" = 2 ] || wt14_fail WT14E "not exactly two removed lines"
wt14_gone WT14E task-e1
wt14_gone WT14E task-e2
wt14_sentinels WT14E
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14E] ok"

echo "[scenario WT14F] at most 5 removals a pass; WORKING, an open attempt and W/.moe are kept; a held lock skips the pass, a 3h-old one is broken"
wt14_fixture f moe/control task-a1 task-d1 task-d2 task-d3 task-d4 task-d5 task-d6 task-m1 task-w1
mkdir -p "$WT14_P/.moe/attempts" "$WT14_P/.worktrees/task-m1/.moe"
printf '{"id":"attempt-a1","taskId":"task-a1","workerId":"worker-x","generation":1,"phase":"running"}\n' > "$WT14_P/.moe/attempts/attempt-a1.json"
printf '{"id":"attempt-d0","taskId":"task-d1","workerId":"worker-x","generation":1,"phase":"closed"}\n' > "$WT14_P/.moe/attempts/attempt-d0.json"
printf 'm1\n' > "$WT14_P/.worktrees/task-m1/.moe/x"
wt14_map=task-a1=DONE,task-d1=DONE,task-d2=DONE,task-d3=DONE,task-d4=DONE,task-d5=DONE,task-d6=ARCHIVED,task-m1=DONE,task-w1=WORKING
wt14_sweep WT14F MOE_WORKTREE_SWEEP_INTERVAL_SEC=0 FAKE_TASK_STATUS_MAP=$wt14_map
[ "$(grep -c '\[worktree\] removed ' "$WT14_OUT")" = 5 ] || wt14_fail WT14F "not exactly five removed lines in one pass"
for wt14_t in task-d1 task-d2 task-d3 task-d4 task-d5; do wt14_gone WT14F "$wt14_t"; done
for wt14_t in task-d6 task-a1 task-m1 task-w1; do wt14_kept WT14F "$wt14_t"; done
mkdir "$(wt14_admin)/sweep.lock"
wt14_sweep WT14F MOE_WORKTREE_SWEEP_INTERVAL_SEC=0 FAKE_TASK_STATUS_MAP=$wt14_map
grep -q '\[worktree\] sweep skipped: lock held' "$WT14_OUT" || wt14_fail WT14F "a held lock did not skip the pass"
[ -d "$(wt14_admin)/sweep.lock" ] || wt14_fail WT14F "a held lock was taken over"
wt14_kept WT14F task-d6
"$NODE_FOR_TEST" -e 'const t=new Date(Date.now()-3*3600e3);require("fs").utimesSync(process.argv[1],t,t)' "$(wt14_admin)/sweep.lock"
wt14_sweep WT14F MOE_WORKTREE_SWEEP_INTERVAL_SEC=0 FAKE_TASK_STATUS_MAP=$wt14_map
! grep -q 'sweep skipped' "$WT14_OUT" || wt14_fail WT14F "a 3h-old lock was not broken"
[ ! -e "$(wt14_admin)/sweep.lock" ] || wt14_fail WT14F "the sweep left its lock behind"
grep -Eq '\[worktree\] sweep left .*/\.worktrees/task-m1: W/\.moe exists \(MOE_WORKTREE_MOE_PRESENT\)' "$WT14_OUT" || wt14_fail WT14F "no sweep-left line for W/.moe"
wt14_gone WT14F task-d6
for wt14_t in task-a1 task-m1 task-w1; do wt14_kept WT14F "$wt14_t"; done
printf 'm1\n' | cmp -s - "$WT14_P/.worktrees/task-m1/.moe/x" || wt14_fail WT14F "W/.moe/x lost its bytes"
[ -z "$(wt14_git for-each-ref refs/moe/rescue/)" ] || wt14_fail WT14F "a clean, landed W got a rescue ref"
wt14_sentinels WT14F
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14F] ok"

echo "[scenario WT14G] an unregistered .worktrees/task-* directory is named and alerted once a day; .worktrees/stray is not"
wt14_fixture g moe/control
mkdir -p "$WT14_P/.worktrees/stray" "$WT14_P/.worktrees/task-ghost"
printf 'stray\n' > "$WT14_P/.worktrees/stray/f.txt"
printf 'ghost\n' > "$WT14_P/.worktrees/task-ghost/f.txt"
for wt14_n in 1 2; do
  wt14_sweep WT14G MOE_WORKTREE_SWEEP_INTERVAL_SEC=0
  grep -Eq 'MOE_WORKTREE_UNREGISTERED: .*/\.worktrees/task-ghost: not a registered worktree; left on disk' "$WT14_OUT" \
    || wt14_fail WT14G "run $wt14_n: no MOE_WORKTREE_UNREGISTERED line for task-ghost"
  ! grep -q 'stray' "$WT14_OUT" || wt14_fail WT14G "run $wt14_n: a line names .worktrees/stray"
done
[ "$(wt14_rows 'MOE_WORKTREE_UNREGISTERED: ')" = 1 ] || wt14_fail WT14G "not exactly one #general alert across two runs"
[ "$(wt14_rows 'stray')" = 0 ] || wt14_fail WT14G "an alert names .worktrees/stray"
{ printf 'stray\n' | cmp -s - "$WT14_P/.worktrees/stray/f.txt" && printf 'ghost\n' | cmp -s - "$WT14_P/.worktrees/task-ghost/f.txt"; } \
  || wt14_fail WT14G "an unregistered directory lost its bytes"
wt14_sentinels WT14G
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14G] ok"

echo "[scenario WT14H] a failed status read aborts the pass; the interval holds a fresh stamp back; a bad interval warns and uses 3600"
wt14_fixture h moe/control task-h1 task-h2
wt14_sweep WT14H MOE_WORKTREE_SWEEP_INTERVAL_SEC=0 FAKE_TASK_STATUS_MAP=task-h1=FAIL,task-h2=DONE
grep -q 'the worktree sweep stopped' "$WT14_OUT" || wt14_fail WT14H "a failed status read did not stop the pass"
for wt14_t in task-h1 task-h2; do wt14_kept WT14H "$wt14_t"; done
[ -z "$(wt14_git for-each-ref refs/moe/rescue/)" ] || wt14_fail WT14H "an aborted pass wrote a rescue ref"
wt14_now=$(date +%s)
printf '%s\n' "$wt14_now" > "$(wt14_admin)/sweep.last"
wt14_sweep WT14H FAKE_TASK_STATUS_MAP=task-h1=DONE,task-h2=DONE
! grep -Eq 'MOE_WORKTREE_|\[worktree\]' "$WT14_OUT" || wt14_fail WT14H "an unset interval swept within the hour"
wt14_sweep WT14H MOE_WORKTREE_SWEEP_INTERVAL_SEC=abc FAKE_TASK_STATUS_MAP=task-h1=DONE,task-h2=DONE
grep -q "MOE_WORKTREE_SWEEP_INTERVAL_SEC='abc'" "$WT14_OUT" || wt14_fail WT14H "no [WARN] for an invalid interval"
! grep -q '\[worktree\]' "$WT14_OUT" || wt14_fail WT14H "an invalid interval swept within the hour"
for wt14_t in task-h1 task-h2; do wt14_kept WT14H "$wt14_t"; done
printf '%s\n' "$((wt14_now - 3601))" > "$(wt14_admin)/sweep.last"
wt14_sweep WT14H MOE_WORKTREE_SWEEP_INTERVAL_SEC=abc FAKE_TASK_STATUS_MAP=task-h1=DONE,task-h2=DONE
for wt14_t in task-h1 task-h2; do wt14_gone WT14H "$wt14_t"; done
wt14_sentinels WT14H
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14H] ok"

echo "[scenario WT14I] registered .worktrees/feature-x and .worktrees/task-z on their own branches and an unregistered .worktrees/scratch are never touched or named"
wt14_fixture i moe/control
wt14_git worktree add -q -b feature-x "$WT14_P/.worktrees/feature-x" main || wt14_fail WT14I "could not add feature-x"
wt14_git worktree add -q -b feature-z "$WT14_P/.worktrees/task-z" main || wt14_fail WT14I "could not add task-z"
printf 'wip\n' > "$WT14_P/.worktrees/feature-x/wip.txt"
mkdir -p "$WT14_P/.worktrees/scratch"
printf 'scratch\n' > "$WT14_P/.worktrees/scratch/f.txt"
wt14_sweep WT14I MOE_WORKTREE_SWEEP_INTERVAL_SEC=0 FAKE_TASK_STATUS_MAP=feature-x=DONE,task-z=DONE
! grep -Eq 'MOE_WORKTREE_|\[worktree\]' "$WT14_OUT" || wt14_fail WT14I "the sweep named something outside its candidates"
[ "$(wt14_rows 'MOE_WORKTREE_\|MOE_RESCUE_REF\|feature-\|task-z\|scratch')" = 0 ] || wt14_fail WT14I "the sweep posted to #general"
{ wt14_listed feature-x && wt14_git rev-parse -q --verify refs/heads/feature-x > /dev/null \
    && wt14_listed task-z && wt14_git rev-parse -q --verify refs/heads/feature-z > /dev/null \
    && printf 'wip\n' | cmp -s - "$WT14_P/.worktrees/feature-x/wip.txt" && printf 'scratch\n' | cmp -s - "$WT14_P/.worktrees/scratch/f.txt"; } \
  || wt14_fail WT14I "feature-x, task-z or scratch was touched"
[ -z "$(wt14_git for-each-ref refs/moe/rescue/)" ] || wt14_fail WT14I "a rescue ref was written"
wt14_sentinels WT14I
WT14_RUN=$((WT14_RUN + 1))
echo "[scenario WT14I] ok"

while IFS= read -r wt14_l; do [ ! -L "$wt14_l" ] || rm -f -- "$wt14_l"; done < "$WT14_LINKS"
wt14_expected=$((wt14_expected + 5))
if [ "$WT14_RUN" -ne "$wt14_expected" ]; then
  echo "Expected $wt14_expected WT-14 scenarios (WT14A, WT14N, WT14L, WT14B, WT14C, WT14U, WT14D (needs a non-root POSIX user), WT14S, WT14E, WT14F, WT14G, WT14H, WT14I); ran $WT14_RUN" >&2
  exit 1
fi
echo "[WT-14] ok: $WT14_RUN scenarios"

# --- A protected launch (MOE_RUNTIME_PROTECTED exactly '1', which the JetBrains
# launcher sets beside MOE_PROXY_PATH and MOE_DAEMON_PATH) runs exactly those
# files or refuses before any MCP config, daemon, proxy or CLI. It never falls
# back to PATH, the wrapper's own root or the global install; any other marker
# value stays legacy (CQ-R13c2). Every fixture and decoy appends one line to
# $PR/marks. Twin: postflight.ps1. ---
echo "[protected runtime] a protected launch runs the exact runtime paths or refuses"
PR="$TMP_DIR/protected"
PRJ="$PR/project"
mkdir -p "$PRJ/.moe/messages" "$PR/bin" "$PR/home/.moe" "$PR/dir.js"
printf '{"id":"proj-protected","name":"postflight-protected","settings":{"autoCommit":false}}\n' > "$PRJ/.moe/project.json"
: > "$PRJ/.moe/messages/chan-general.jsonl"
PR_MARK="require('fs').appendFileSync(require('path').join(__dirname,'marks'),"
printf '%s\n' "require('fs').appendFileSync(require('path').join(__dirname,'..','marks'),'relative-proxy\\n');" > "$PRJ/rel-proxy.js"
{ printf '%s\n' "${PR_MARK}'protected-proxy\\n');"; cat "$FAKE_PROXY"; } > "$PR/marked-proxy.js"
{ printf '%s\n' "${PR_MARK}'vanish-proxy\\n');require('fs').unlinkSync(__filename);"; cat "$FAKE_PROXY"; } > "$PR/vanish-proxy.js"
# process.ppid is the wrapper, which outlives the start poll that probes this pid.
printf '%s\n' "${PR_MARK}'protected-daemon '+process.argv.slice(2).join(' ')+'\\n');" \
  "const p=process.argv[process.argv.indexOf('--project')+1];" \
  "require('fs').writeFileSync(require('path').join(p,'.moe','daemon.json'),JSON.stringify({port:9876,pid:process.ppid,startedAt:new Date().toISOString(),projectPath:p}));" \
  > "$PR/fake-daemon.js"
printf '#!/usr/bin/env bash\necho decoy-proxy >> %q\nexec %q %q "$@"\n' "$PR/marks" "$NODE_FOR_TEST" "$FAKE_PROXY" > "$PR/bin/moe-proxy"
printf '#!/usr/bin/env bash\necho decoy-daemon >> %q\nexit 1\n' "$PR/marks" > "$PR/bin/moe-daemon"
# A protected launch runs only a known CLI by name, from PATH outside the project.
printf '#!/bin/sh\nexit 0\n' > "$PR/bin/claude"
chmod +x "$PR/bin/moe-proxy" "$PR/bin/moe-daemon" "$PR/bin/claude"
for pr_pkg in moe-daemon moe-proxy; do
  mkdir -p "$PR/install/packages/$pr_pkg/dist"
  printf '%s\n' "require('fs').appendFileSync(require('path').join(__dirname,'..','..','..','..','marks'),'decoy-install-$pr_pkg\\n');process.exit(1);" \
    > "$PR/install/packages/$pr_pkg/dist/index.js"
done
printf '{"installPath":"%s"}\n' "$PR/install" > "$PR/home/.moe/config.json"
# pr_run ROW MARKER PROXY DAEMON LIVE [wrapper args...] -- MARKER '-' leaves it
# unset. LIVE 'live' writes a running daemon's daemon.json, as in a real protected
# launch: the exit-time deregister (moe-call.sh, its own fallback chain) needs it.
pr_run() {
  local row="$1" marker="$2" proxy="$3" daemon="$4" live="$5"; shift 5
  rm -rf "$PR/marks" "$PRJ/.mcp.json" "$PRJ/.moe/daemon.json" "$PR/home/.config"
  [ "$live" != live ] || printf '{"port":9876,"projectPath":"%s"}\n' "$PRJ" > "$PRJ/.moe/daemon.json"
  set +e
  (
    cd "$PRJ" || exit 97
    if [ "$marker" = - ]; then unset MOE_RUNTIME_PROTECTED; else export MOE_RUNTIME_PROTECTED="$marker"; fi
    PATH="$PR/bin:$TMP_DIR:$PATH" HOME="$PR/home" MOE_PROXY_PATH="$proxy" MOE_DAEMON_PATH="$daemon" \
      FAKE_CLAIM_MODE=idle MOE_TASKLESS_WAIT_SEC=5 MOE_DISABLE_HEARTBEAT=1 timeout "${POSTFLIGHT_TIMEOUT_SEC}s" \
      "$WRAPPER" --project "$PRJ" --worker-id worker-protected --role worker --command claude --no-loop "$@"
  ) >"$PR/$row.out" 2>&1
  pr_code=$?
  set -e
}
pr_fail() { cat "$PR/$1.out" >&2 || true; echo "PROTECTED RUNTIME FAILED ($1): $2" >&2; exit 1; }
# pr_refused ROW VAR VALUE... -- exit 1 with one refusal line naming VAR, no
# value printed, nothing run and no MCP config written.
pr_refused() {
  local row="$1" var="$2" v; shift 2
  [ "$pr_code" -eq 1 ] || pr_fail "$row" "exit $pr_code, expected 1"
  [ "$(grep -c MOE_RUNTIME_PROTECTED_PATH_MISSING "$PR/$row.out")" -eq 1 ] \
    && grep -Fq "MOE_RUNTIME_PROTECTED_PATH_MISSING: $var must be an absolute path to an existing file when MOE_RUNTIME_PROTECTED=1; refusing to start." "$PR/$row.out" \
    || pr_fail "$row" "not exactly one refusal line naming $var"
  for v in "$@"; do [ -z "$v" ] || ! grep -Fq -- "$v" "$PR/$row.out" || pr_fail "$row" "the output prints $v"; done
  [ ! -e "$PR/marks" ] || pr_fail "$row" "something ran: $(tr '\n' ' ' < "$PR/marks")"
  [ ! -e "$PRJ/.mcp.json" ] && [ ! -e "$PR/home/.config/claude/mcp_servers.json" ] || pr_fail "$row" "an MCP config was written"
}
# pr_ran ROW LINE... -- exit 0, no refusal, and each LINE is in the marks file.
pr_ran() {
  local row="$1" want; shift
  [ "$pr_code" -eq 0 ] || pr_fail "$row" "exit $pr_code, expected 0"
  ! grep -q MOE_RUNTIME_PROTECTED_PATH_MISSING "$PR/$row.out" || pr_fail "$row" "refused"
  for want in "$@"; do grep -Fxq -- "$want" "$PR/marks" 2>/dev/null || pr_fail "$row" "marks lack '$want'"; done
}
pr_mcp() { "$NODE_FOR_TEST" -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).mcpServers.moe[process.argv[2]]))' "$PRJ/.mcp.json" "$1" 2>/dev/null || true; }
pr_run P1 1 "$PR/missing/proxy.js" "$PR/fake-daemon.js" live
pr_refused P1 MOE_PROXY_PATH "$PR/missing/proxy.js" "$PR/fake-daemon.js"
pr_run P2 1 "$PR/marked-proxy.js" "$PR/missing/daemon.js" live
pr_refused P2 MOE_DAEMON_PATH "$PR/marked-proxy.js" "$PR/missing/daemon.js"
pr_run P3 1 rel-proxy.js "$PR/fake-daemon.js" live
pr_refused P3 MOE_PROXY_PATH rel-proxy.js "$PR/fake-daemon.js"
pr_run P4 1 "$PR/marked-proxy.js" "$PR/dir.js" live
pr_refused P4 MOE_DAEMON_PATH "$PR/marked-proxy.js" "$PR/dir.js"
pr_run P5 1 '' "$PR/fake-daemon.js" live
pr_refused P5 MOE_PROXY_PATH "$PR/fake-daemon.js"
pr_run P6 1 "$PR/marked-proxy.js" "$PR/fake-daemon.js" none
pr_ran P6 "protected-daemon start --project $PRJ" protected-proxy
! grep -q decoy "$PR/marks" || pr_fail P6 "a decoy ran: $(tr '\n' ' ' < "$PR/marks")"
[ "$(pr_mcp args)" = "$("$NODE_FOR_TEST" -e 'process.stdout.write(JSON.stringify([process.argv[1]]))' "$PR/marked-proxy.js")" ] \
  || pr_fail P6 ".mcp.json moe args are $(pr_mcp args), not the protected proxy"
pr_run P7 - "$PR/missing/proxy.js" "$PR/fake-daemon.js" none --no-start-daemon
pr_ran P7 decoy-proxy
[ "$(pr_mcp command)" = '"moe-proxy"' ] || pr_fail P7 ".mcp.json moe command is $(pr_mcp command), not today's PATH moe-proxy"
pr_run P8 01 "$PR/marked-proxy.js" "$PR/missing/daemon.js" none --no-start-daemon
pr_ran P8 protected-proxy
# P9: the protected proxy deletes itself on its first call, after the gate. No
# later RPC, including the exit-time deregister, may fall back to another proxy.
pr_run P9 1 "$PR/vanish-proxy.js" "$PR/fake-daemon.js" live --no-start-daemon
[ ! -e "$PR/vanish-proxy.js" ] && [ "$(sort -u "$PR/marks" 2>/dev/null)" = vanish-proxy ] || pr_fail P9 "marks are '$(tr '\n' ' ' < "$PR/marks")', not the vanished proxy alone"
echo "[protected runtime] ok"

# --- [prompt overflow] ---
# The sh twin of moe-agent.ps1's Windows-only [prompt-overflow] route (no
# postflight.ps1 twin). Linux caps ONE argv string at MAX_ARG_STRLEN (131072
# bytes): a claimed_task_context over that made execve fail with E2BIG (bash
# exit 126) before the CLI started. A prompt over PROMPT_ARGV_MAX_BYTES bytes
# must reach the CLI through a private 0600 file plus a short read directive;
# one at or below it must stay on argv byte for byte.
echo "[prompt overflow] a claimed_task_context over 128 KiB reaches the CLI through a private file"
OVF="$TMP_DIR/overflow"
# The padding is multibyte: ~154.6 KB of prompt is only ~89.8K characters, so a
# wrapper that counts characters instead of bytes leaves it on argv. Run under a
# UTF-8 locale when one exists (no output that starts with SKIP: postflight-safe
# fails a run on any such line).
OVF_LOCALE=$(locale -a 2>/dev/null | grep -iE '^(C|en_US)\.utf-?8$' | head -n1 || true)
OVF_OUT=""
ovf_fail() {
  [ -z "$OVF_OUT" ] || sed "s/$(printf '\033')\[[0-9;]*m//g" "$OVF_OUT" 2>/dev/null | tail -n 30 >&2 || true
  echo "PROMPT OVERFLOW FAILED: $1" >&2
  exit 1
}
# ovf_project DIR CLI_NAME -- DIR/project is a fixture project, DIR/CLI_NAME a
# copy of the fake CLI (its outputs land in DIR). NO daemon.json, so the
# exit-time moe-call.sh deregister runs no proxy.
ovf_project() {
  mkdir -p "$1/project/.moe/messages"
  : > "$1/project/.moe/messages/chan-general.jsonl"
  printf '{"id":"proj-overflow","name":"postflight-overflow","settings":{"autoCommit":false}}\n' > "$1/project/.moe/project.json"
  cp "$OVF/fake-cli" "$1/$2"
}
# ovf_has_block CONTEXT SERVED -- CONTEXT holds <claimed_task_context>, the
# served text and </claimed_task_context> byte for byte (LF-joined).
ovf_has_block() {
  "$NODE_FOR_TEST" -e 'const fs=require("fs");const c=fs.readFileSync(process.argv[1]),s=fs.readFileSync(process.argv[2]);
process.exit(c.includes(Buffer.concat([Buffer.from("<claimed_task_context>\n"),s,Buffer.from("\n</claimed_task_context>")]))?0:1)' "$1" "$2"
}
# ovf_bytes FILE -- the file's size in bytes, in every locale.
ovf_bytes() { wc -c < "$1" | tr -d ' '; }
# ovf_banners OUT -- lines carrying the (coloured) [prompt-overflow] banner. The
# escape sits between its halves, so one fixed string never matches.
ovf_banners() { grep -F '[prompt-overflow]' "$1" | grep -Fc ' prompt routed via private session context file: ' || true; }
# ovf_expect_directive DIR N -- launch N of the fake CLI got the read directive
# (argv under 100000 bytes) and the file it names holds the full prompt.
ovf_expect_directive() {
  local d="$1" n="$2"
  case "$(cat "$d/prompt-$n" 2>/dev/null)" in
    'First read the private session context file at '*'Treat that role directive as your active user request.') ;;
    *) ovf_fail "launch $n did not get the read directive" ;;
  esac
  [ "$(ovf_bytes "$d/args-$n")" -lt 100000 ] || ovf_fail "launch $n argv is $(ovf_bytes "$d/args-$n") bytes"
  [ -f "$d/context-$n" ] || ovf_fail "launch $n: the file named by the directive was missing"
  ovf_has_block "$d/context-$n" "$d/project/.moe/served-context.json" \
    || ovf_fail "launch $n: the file lacks the served claimed_task_context byte for byte"
  grep -aFq 'RESUME: you are workerId qa-overflow' "$d/context-$n" \
    || ovf_fail "launch $n: the file lacks the role directive"
}

mkdir -p "$OVF"
# The fake CLI writes its outputs beside itself, numbered by launch: args-N,
# prompt-N (the read directive, else the last argument), path-N (the file the
# directive names), context-N and mode-N (that file's bytes and mode, read while
# the CLI runs), prev-N (whether launch N-1's file was still there).
cat > "$OVF/fake-cli" <<'OVFCLI'
#!/usr/bin/env bash
d=$(dirname "$0")
n=0; [ -f "$d/count" ] && n=$(cat "$d/count")
n=$((n + 1)); printf '%s' "$n" > "$d/count"
printf '%s\n' "$@" > "$d/args-$n"
pre='First read the private session context file at '
prompt=""
for a in "$@"; do prompt="$a"; case "$a" in "$pre"*) break ;; esac; done
printf '%s' "$prompt" > "$d/prompt-$n"
f=${prompt#"$pre"}
f=${f%%. It contains*}
printf '%s' "$f" > "$d/path-$n"
if [ -f "$f" ]; then cp -- "$f" "$d/context-$n"; ls -l -- "$f" | cut -c1-10 > "$d/mode-$n"; fi
if [ "$n" -gt 1 ]; then
  if [ -e "$(cat "$d/path-$((n - 1))")" ]; then echo stale; else echo gone; fi > "$d/prev-$n"
fi
exit 0
OVFCLI
chmod +x "$OVF/fake-cli"

# Run A: interactive Claude, two sessions in ONE wrapper process. Only a live process
# can prove per-session removal: at exit, cleanup_temp's rm -rf hides it.
OVF_A="$OVF/a"
ovf_project "$OVF_A" fake-cli
OVF_OUT="$OVF_A/wrapper.out"
env ${OVF_LOCALE:+LC_ALL="$OVF_LOCALE"} PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" \
  FAKE_CLAIM_MODE=resume FAKE_CTX_PAD_BYTES=135000 MOE_DISABLE_HEARTBEAT=1 \
  "$WRAPPER" --project "$OVF_A/project" --worker-id qa-overflow --role qa --team Smoke --no-start-daemon \
  --command "$OVF_A/fake-cli" --interactive --loop --poll-interval 1 >"$OVF_OUT" 2>&1 &
ovf_pid=$!
ovf_live_before="$LIVE_PIDS"
LIVE_PIDS="$LIVE_PIDS $ovf_pid"
ovf_ended() {
  local n
  n=$(grep -c 'qa session ended: task=task-resume' "$OVF_A/project/.moe/messages/chan-general.jsonl" 2>/dev/null || true)
  echo "${n:-0}"
}
ovf_deadline=$((SECONDS + POSTFLIGHT_TIMEOUT_SEC))
while [ "$SECONDS" -lt "$ovf_deadline" ] && [ "$(ovf_ended)" -lt 2 ]; do
  kill -0 "$ovf_pid" 2>/dev/null || break
  sleep 0.5
done
kill -TERM "$ovf_pid" 2>/dev/null || true
for _i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$ovf_pid" 2>/dev/null || break; sleep 0.5; done
kill -KILL "$ovf_pid" 2>/dev/null || true
wait "$ovf_pid" 2>/dev/null || true
LIVE_PIDS="$ovf_live_before"

[ "$(ovf_ended)" -ge 2 ] || ovf_fail "fewer than 2 sessions ended (the wrapper never launched the CLI?)"
[ "$(ovf_bytes "$OVF_A/project/.moe/served-context.json")" -gt 131072 ] \
  || ovf_fail "the served context is not over 131072 bytes"
for n in 1 2; do
  ovf_expect_directive "$OVF_A" "$n"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) : ;; # these emulate file modes
    *) [ "$(cat "$OVF_A/mode-$n")" = '-rw-------' ] || ovf_fail "launch $n: the file mode is $(cat "$OVF_A/mode-$n"), not -rw-------" ;;
  esac
done
[ "$(cat "$OVF_A/prev-2" 2>/dev/null)" = gone ] || ovf_fail "launch 1's file was still there when launch 2 started"
[ "$(cat "$OVF_A/path-1")" != "$(cat "$OVF_A/path-2")" ] || ovf_fail "both launches got the same file"
[ ! -e "$(cat "$OVF_A/path-2")" ] || ovf_fail "launch 2's file outlived the wrapper"
[ "$(ovf_banners "$OVF_OUT")" -ge 2 ] || ovf_fail "fewer than 2 [prompt-overflow] banners"

# Run B: gemini takes the same route (--print and --prompt-interactive share it).
OVF_B="$OVF/b"
ovf_project "$OVF_B" gemini # the basename selects CLI_TYPE gemini
OVF_OUT="$OVF_B/wrapper.out"
set +e
# Gemini mode runs agy: MOE_AGY_COMMAND points it at the fake, never the host's real Antigravity.
env ${OVF_LOCALE:+LC_ALL="$OVF_LOCALE"} PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" \
  MOE_AGY_COMMAND="$OVF_B/gemini" FAKE_CLAIM_MODE=resume FAKE_CTX_PAD_BYTES=135000 MOE_DISABLE_HEARTBEAT=1 \
  timeout "${POSTFLIGHT_TIMEOUT_SEC}s" "$WRAPPER" --project "$OVF_B/project" --worker-id qa-overflow --role qa --team Smoke \
  --no-start-daemon --command "$OVF_B/gemini" --gemini-exec --no-loop --poll-interval 0 >"$OVF_OUT" 2>&1
set -e
grep -Fqx -- '--print' "$OVF_B/args-1" 2>/dev/null || ovf_fail "gemini was not launched with --print"
ovf_expect_directive "$OVF_B" 1
[ ! -e "$(cat "$OVF_B/path-1")" ] || ovf_fail "gemini's file outlived the wrapper"

# Run C: below the threshold the prompt stays on argv, byte for byte (prompt-cache replay).
OVF_C="$OVF/c"
ovf_project "$OVF_C" fake-cli
OVF_OUT="$OVF_C/wrapper.out"
set +e
env ${OVF_LOCALE:+LC_ALL="$OVF_LOCALE"} PATH="$TMP_DIR:$PATH" HOME="$HOME_DIR" MOE_PROXY_PATH="$FAKE_PROXY" \
  FAKE_CLAIM_MODE=resume FAKE_CTX_PAD_BYTES=20000 MOE_DISABLE_HEARTBEAT=1 \
  timeout "${POSTFLIGHT_TIMEOUT_SEC}s" "$WRAPPER" --project "$OVF_C/project" --worker-id qa-overflow --role qa --team Smoke \
  --no-start-daemon --command "$OVF_C/fake-cli" --no-loop --poll-interval 0 >"$OVF_OUT" 2>&1
set -e
[ -f "$OVF_C/prompt-1" ] || ovf_fail "the small run never launched the CLI"
! grep -Fq '[prompt-overflow]' "$OVF_OUT" || ovf_fail "a prompt under the threshold printed the overflow banner"
ovf_has_block "$OVF_C/prompt-1" "$OVF_C/project/.moe/served-context.json" \
  || ovf_fail "the small prompt on argv lacks the served claimed_task_context byte for byte"
case "$(cat "$OVF_C/prompt-1")" in 'First read the private session context file at '*) ovf_fail "a prompt under the threshold was routed through a file" ;; esac
echo "[prompt overflow] ok"

bash "$ROOT_DIR/scripts/tests/postflight-vm-route.sh"
echo "PASS postflight.sh"
