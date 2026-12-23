# CQ rollout promotion decision

This record separates the human's opt-in activation decision for `verified-local` from the CQ-M04c baseline
(n=1, 20 workloads, legacy workflow). The baseline is unchanged; the operator's real-VM outcomes are recorded below.
No matched pilot batch was run. This is not a savings or quality-improvement claim.

Decision: promotion

**Opt-in only**, decided by the human on 2026-12-23 and relayed by governor-db9567c2 in
`comment-84f0c810fb634d9981ae53c2a132d31e` on CQ-M07 (`task-1a8f1d0e199046a289e94a5453d758b8`):

> Legacy stays the default for every project. A project may turn on verified-local on a certified host.
> Recorded support: Windows x64 end to end; Linux x64 certified under WSL2 only, with no seat run.
> macOS stays unsupported.

The decision permits activation; it does not grant runtime readiness, change the moes board's legacy profile,
or certify untested hosts. The operator build, plugin/report sha256s and qualifications are in **Real-VM outcomes**.
The human chose "Opt-in", not "Opt-in after a re-run"; no new VM run was made a condition of this decision.
Every baseline figure below is derived from `docs/baselines/cq-m04/report.json`, and
`packages/moe-daemon/src/benchmarks/rolloutDecision.test.ts` recomputes each one on every test run.

## Baseline inputs
- Workloads: 20
- Repetitions per workload: 1
- Moe commits: 6eb56809b4038945cfc09f95c3b9138f107dc62f
- Corpus versions: 1
- Workflow: legacy. Role models and efforts are as listed in `report.md`.

## Gates
These rows retain the default-held-readiness and baseline evidence from CQ-M06a, not the operator daemon's
evaluated readiness. Opt-in does not bypass these runtime checks; measured pilot promotion is still unproven.
Status words: `unmet` (not satisfied), `unsupported` (a capability `activationGaps()` still lists as missing).

| Gate | Status | Evidence |
|---|---|---|
| readiness | unmet | `assertExecutionProfileReady('verified-local')` refuses with `EXECUTION_PROFILE_NOT_READY`: no held readiness evaluation grants it. |
| vm | unsupported | `activationGaps()` lists `vm-provisioning-uncertified` under the daemon's default held readiness (never evaluated, or the last evaluation failed), which is what the guard test reads. A daemon whose evaluation accepts a host-store certification report and a matching Multipass client stops listing it. The CQ-R13 reports are filed in both of this host's stores, and this record did not read a live daemon's held value. Readiness still refuses here, because this project's `deliveryPolicy` is not `local-branch`. A settings change to `verified-local` is refused (while readiness is unmet the code is `EXECUTION_PROFILE_NOT_READY`) and recorded as a refused `PROJECT_SETTINGS_UPDATED` activation whose `unsupportedCapabilities` names the gap while it is listed (CQ-M05). |
| check | unsupported | `activationGaps()` lists `check-runner-uncertified`; refused and recorded the same way. |
| client residuals | unmet | `activationGaps()` no longer lists a client gap, because the daemon advertises `verifiedLocal` wire support. CQ-I06 still records open client items: the profile and evidence status UI, the VS Code `latestCheckRun` view and VS Code's lossy `JSON.parse` literals have no owner (human decision), and the client tests are headless only. |
| matched pilot | unmet | Not run. It needs a separately approved paid batch on the same corpus digest, caps and role models. |
| retrieval baseline | unmet | sourceRetrievals is unknown in 20 of 20 workloads, so no retrieval comparison can be made against this baseline. |

## Targets
Both targets are the rollout's goals, not results. Pilot values do not exist.

| Target | Baseline (CQ-M04c) | Pilot | Outcome |
|---|---|---|---|
| 50% fewer planner invocations (target) | mean planner sessions per workload: 1 (observed in 20 of 20 workloads) | unmeasured | unmeasured |
| 30% less repeated source retrieval (target) | sourceRetrievals is unknown in 20 of 20 workloads | unmeasured | unmeasurable against this baseline |

Every baseline row has exactly one planner session, so the baseline itself shows no planner reuse. Whether a pilot arm
could show a reduction is untested.

## Accepted-change cost, time and quality (baseline only)
Quality, from the held-out acceptance assessment in `report.json`:
- Accepted: 20
- Rejected: 0
- Not assessed: 0

Cost, from the observed usage counters (incomplete: counters a CLI did not report stay unknown):
- Observed tokens: 38926322 (incomplete)
- Observed tokens per accepted change: 1946316.1
- Reasoning tokens: unknown

Tokens are not monetary cost. No price, billing or per-account figure is derived here.

Time:
- Median end-to-end time: 669869 ms (observed in 20 of 20 workloads)
- Time to first code change: firstCodeChangeMs is unknown in 20 of 20 workloads.

Pilot: unmeasured. Claimed savings: none.

## Platform support
Status words: `certified` means a recorded certification report validated (`validateCertificationReport`), nothing more;
it does not enable `verified-local`. The 2026-12-23 reports certify build `41cf9496`, not HEAD, and each has
`executionReady: false`. End-to-end support is stated separately in the evidence column. Sources: the operator
comments in **Real-VM outcomes** and, for the historical headless client figures, the CQ-I06 completion summary.

| Platform | Status | Evidence |
|---|---|---|
| linux x64 (Ubuntu 24.04 under WSL2, Multipass 1.17.0 snap) | certified | 13/13 certify checks on 2026-12-23, report `999c3309…` (`comment-f838238c` on task-7d154d34). WSL2 only, no successful verified-local seat run; native Linux not run. Human accepted this partial record (`comment-a9bd0dd1`, decision `comment-84f0c810`). |
| win32 x64 (Multipass 1.17.0+win) | certified | 13/13 certify checks, report `94b2a21e…` (`comment-749ceb14` on task-7d154d34); one worker/check-VM/QA task reached landed DONE (`comment-e39e82df` on CQ-M07). Scripted launch, not an IDE click; host workarounds and recipe limits below. |
| darwin x64 | unsupported | No report and no macOS host (task rail `prop-29ce59fa`); no support is claimed. |
| darwin arm64 | unsupported | Same: no report. |
| any platform, `verified-local` enabled | unsupported | No blanket cross-platform support. Opt-in requires the daemon's evaluated readiness on a certified host; settings, labels and this record cannot grant it. WSL seats remain refused and macOS is not certified. |
| this host (Windows x64 and its WSL2 Linux environment), operator-run | certified | Governor reports the two certification runs above and the Windows end-to-end task. No worker or QA seat ran Multipass to produce this record. Only the Windows environment has end-to-end evidence. |
| JetBrains client | not certified | CQ-I06: the Windows Gradle test run passed (29 suites, 544 tests, 0 failures); headless only, no IDE session. |
| VS Code client | not certified | CQ-I06: lint, compile and tests passed (388 tests, 384 pass, 0 fail, 4 Windows-only skips); headless only, no IDE session, and no `latestCheckRun` view. |

Skipped real-VM tests do not certify support.

## Real-VM outcomes

The governor's Windows run 2 outcome is `comment-e39e82df85e54bb2a7b2c3db47dddedf` on CQ-M07, dated
2026-12-23. Its build predates the two follow-up fixes; the human's opt-in decision explicitly accepts that
qualification. These are operator-reported results, not a new run by this documentation worker.

- Build commit: `41cf94969f11eaa9b25f7c606d841299819a3987`.
- Plugin zip sha256: `133f2ca80cea755fc8b40df23f18a697db4d8194b5d47f3a8e6af16751841593`.
- Supervisor pin: `adee5b3d7c577e37271e56a9423a8611f7aafe084d62b0a6fbb4931b04211fcb`.
- Windows report: `certification-win32-x64-20261223T090441Z-b0a309.json`, sha256
  `94b2a21e3d5abadc04958977e396c30d0a9935e2e27f398b4d809d3255af4ee2`.
- WSL2 Linux report: `certification-linux-x64-20261223T084527Z-00ca70.json`, sha256
  `999c33098f6fa243663dd9d048132b2fb1d34f03cb0f26322de822c1f1c279ad`.
- Report sources on `task-7d154d34`: `comment-749ceb14038e45249c4cf12816495e0e` (Windows) and
  `comment-f838238c920b4c1e961edc27a4472a9e` (WSL2). Each records 13/13 checks and no VM left.

**Windows E1-E10:** scratch task `task-ae3c81b5` (neg helper) ran a worker in `moe-vm-c1c62a41b0137eaafa1c`,
admitted two paths as `6ba60d0b8936ce43e086fe42c78ac6bd24b39159`, and passed every owed check for
`cand-46be86285571488b9dc22e9fa8fda2c3`. Runner-observed `check-9a2a68f3` ran `npm test`: exit 0, three tests.
Scratch main landed `bee19c5042a1df345660e681fdd839582e0072ee`; `receipt-35e3ded7` binds the same candidate
and targetBefore `eb136eb4…`. A separate QA VM, `moe-vm-f03f8278886bfc45608c`, approved that candidate to
DONE after retrying `REVIEWED_CANDIDATE_REQUIRED` with its candidateId. Both seats stopped; the owned ledger
listed all ten rows deleted/Absent, zero invalid, and Multipass listed no instances.
The expected environment refusal (E4) was observed on an earlier scratch task before the operator approved
`moe-local-vm-v1:582f63f9b40f0a03a4261837229675dc7b858efa864d80c2fe925dd285a04047` in the scratch project only.

**Limits and failed predecessors:**
- Seats used a script with JetBrains' protected Start Agent command plus `-Interactive:$false -NoLoop`.
  Nobody clicked Start Agent in the IDE. This does not certify an interactive IDE session or VS Code.
- The passing plan protected only the existing `test/add.test.js`. The earlier sub task (`task-8281e8c8`)
  landed but QA refused `protected-check-changed:test/sub.test.js` with `assertionRoots: ["test"]`
  (task-d4671b00). The earlier mul task (`task-1e7f2e0d`) failed landing retry with
  `EXECUTION_EVIDENCE_INELIGIBLE` (task-8a8f5caf). Both fixes subsequently landed, but this real-VM run
  exercised neither fix. A passing task does not erase those failures.
- Subsequent refusal-path review at `fa8b2c1d` reproduced a host-CLI fallback when the readiness RPC fails
  and a routed mention permits a taskless launch (task-56d6620a). This used a fake CLI, not a VM run;
  the passing real-VM task did not exercise that failure path. Its fail-closed fix landed as `2457897e`;
  the bounded readiness gate passed on Bash, Windows PowerShell 5.1 and pwsh 7 (`comment-534726d7`).
  Those fake-provider checks are not real-VM coverage of the fix.
- Windows certify required host workarounds: an IPv4 hosts-file pin for `cloud-images.ubuntu.com` after
  IPv6 connection failures, and resetting the `.moe` ACL to the account, SYSTEM and Administrators after
  OpenSSH refused a key readable by Everyone/Users. `comment-749ceb14` records both; the ACL product fix
  is task-d7c81e29. Do not generalize this run to an unmodified Windows host.
- Windows legacy was not re-run on this build; its last pass was task-c295478f on `56016dcd`
  (`comment-a38e473a`). WSL2 legacy passed on that build (`comment-7d18635e`).
- Linux has only current-build certification. The verified-local worker refusal
  `MOE_VERIFIED_LOCAL_WSL_UNSUPPORTED` was last observed on `15c7fb34` (`comment-43df7f35`), not re-run
  on this build. No native Linux x64 end-to-end task has run. The human accepted WSL2-only evidence
  (`comment-a9bd0dd1`) and explicitly retained that limit in the promotion decision.

## What a measured promotion still needs
Opt-in activation is not measured pilot promotion. Each remaining item needs separately approved work:
- Certified readiness: the vm and check capabilities and the platform's hardware, all reported by the readiness holder.
- A matched pilot on the same corpus digest, caps and role models, with retrieval counters recorded in both arms. That
  means a re-run baseline, because this one has none.
- A pilot arm that can reuse planning, because every baseline row has one planner session and the planner target has
  nothing to compare against.
- Quality no worse than this baseline's, judged by the same held-out assessment.

## See also
- [CQ-M04 baseline](../cq-m04/README.md) and its [report](../cq-m04/report.md)
- [Platform certification](../../CERTIFICATION.md)
