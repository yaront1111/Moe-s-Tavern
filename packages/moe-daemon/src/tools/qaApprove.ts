import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import type { TaskCommit } from '../types/schema.js';
import { missingRequired, notFound, invalidState, invalidInput, notAllowed } from '../util/errors.js';
import { assertWorkerOwns, assertContextFetched } from '../util/enforcement.js';
import { resolveWorkerRole } from '../util/workerRole.js';
import { listAttempts } from '../state/attemptStore.js';
import { nonHolderFinalizingRefusal } from '../util/claimGuards.js';
import { recordReview } from '../state/reviewStore.js';
import { assertReviewBinding } from '../delivery/reviewBinding.js';
import {
  attestationLabel,
  completionCommitsForReview,
  deliveryEvidenceRefusal,
  evaluateDeliveryEvidence,
  readDeliveryAttestations,
  requiredCheckCommand,
  resolveTaskDeliveryPolicy,
} from '../delivery/policy.js';

/** Upper bound on the approval summary — mirrors qa_reject's reason cap. */
const MAX_SUMMARY_CHARS = 2000;

/** Compact commit projection returned as approval evidence. */
function commitEvidenceEntry(c: TaskCommit) {
  return { sha: c.sha, ref: c.ref, pushed: c.pushed ?? null, recordedAt: c.recordedAt };
}

export function qaApproveTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.qa_approve',
    description: 'QA approves a task in REVIEW status, moving it to DONE. Requires a summary of what was verified. HARD candidate gate: pass candidateId (from get_context.currentCandidate) — if it is not the task\'s current candidate the approval is refused with CANDIDATE_MISMATCH so an approval can never bless bytes nobody read. Soft commit gate: when settings.autoCommit is on and no completion commit is recorded in task.commits for the current work round (anchored on the later of the latest rejection and the latest reopen, else the first step start, else reviewStartedAt), the approval still lands but the response carries a NO-COMPLETION-COMMIT warning (also posted to #governors) — audit task.commits with `git show <sha>` before approving. Under the default settings.deliveryPolicy (legacy) that warning is the whole commit gate. Under a strict deliveryPolicy (local-branch, remote-push, merged-pull-request, manual-artifact) approval is HARD-refused with DELIVERY_EVIDENCE_MISSING (-32003) naming each missing evidence token (completion-commit, pushed-completion-commit, merged-pull-request, manual-artifact, required-check:<qualityGate>); manual-artifact and merged-pull-request are satisfied only by the matching manualArtifact / mergedPullRequest attestation, recorded on the task as task.deliveryEvidence with verifiedDelivery false. Under verified-local, approval needs QA\'s own attemptId, generation and the sessionId that read moe.get_context, plus candidateId of the current candidate produced under the approved plan revision; refusals: STEP_ENTRY_IDENTITY_REQUIRED, ATTEMPT_SUPERSEDED, ATTEMPT_NOT_RUNNING, PLAN_REVISION_NOT_APPROVED, CONTEXT_RECEIPT_STALE, REVIEWED_CANDIDATE_REQUIRED, CANDIDATE_MISMATCH, CANDIDATE_REVISION_STALE. A row the qa_reject hard cap parked for human review (needsHumanReview) refuses any supplied workerId with NOT_ALLOWED; only the workerId-less human path approves it. A verdict frees the QA seat: the reply carries sessionHandoff END_SESSION for it and no nextAction, so end the session; do not claim or wait inside it.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'The task ID to approve' },
        summary: { type: 'string', description: 'What was verified: commands re-run, DoD items checked, diff size. Required — an approval without evidence is a rubber stamp.' },
        candidateId: { type: 'string', description: 'The candidate you actually reviewed (get_context.currentCandidate.id). Refused with CANDIDATE_MISMATCH if the task has moved on to a different candidate. Optional only for projects that record no candidates; omitting it on a task that has one approves with a warning.' },
        manualArtifact: { type: 'string', description: 'deliveryPolicy manual-artifact ONLY: the deliverable you checked by hand, as a path, URL or description (max 500 chars). Recorded on the task as task.deliveryEvidence with verifiedDelivery false: an attestation, never verified delivery. Refused under any other policy.' },
        mergedPullRequest: { type: 'string', description: 'deliveryPolicy merged-pull-request ONLY: the pull request you confirmed merged, as a URL or reference (max 500 chars). Recorded on the task as task.deliveryEvidence with verifiedDelivery false. Refused under any other policy.' },
        workerId: { type: 'string', description: 'Caller worker ID (auto-injected by proxy)' },
        attemptId: { type: 'string', maxLength: 128, description: 'The attemptId moe.claim_next_task returned. Optional under legacy/observe (a presented one is fenced); required under verified-local.' },
        generation: { type: 'integer', minimum: 1, description: 'The generation moe.claim_next_task returned. Optional under legacy/observe (a presented one is fenced); required under verified-local.' },
        sessionId: { type: 'string', description: 'The sessionId this session passed to moe.get_context. Optional under legacy/observe; required under verified-local.' }
      },
      required: ['taskId', 'summary'],
      additionalProperties: false
    },
    handler: async (args, state) => {
      const params = (args || {}) as {
        taskId?: string;
        summary?: string;
        candidateId?: string;
        manualArtifact?: unknown;
        mergedPullRequest?: unknown;
        workerId?: string;
        attemptId?: unknown;
        generation?: unknown;
        sessionId?: unknown;
      };

      if (!params.taskId) {
        throw missingRequired('taskId');
      }

      const task = state.getTask(params.taskId);
      if (!task) {
        throw notFound('Task', params.taskId);
      }

      if (task.status !== 'REVIEW') {
        throw invalidState('Task', task.status, 'REVIEW');
      }

      // A row the qa_reject hard cap parked for a human (needsHumanReview) is
      // a human's call. The unassigned park passes assertWorkerOwns and
      // assertContextFetched, so refuse any supplied workerId here, before any
      // write, the way claim_next_task fences the same row. The workerId-less
      // human/IDE path is unaffected.
      if (task.needsHumanReview === true && params.workerId) {
        throw notAllowed('qa_approve', `Task ${task.id} is parked for human review: its reopen budget and the architect re-plan are exhausted. A human must reopen or approve it; an agent seat cannot.`);
      }

      // The artifact boundary. complete_task hands the task to QA but leaves its
      // attempt open in `finalizing`, because the wrapper only lands the bytes
      // after the CLI exits — so an approval arriving in the same second would
      // drive DONE over work that has not landed anywhere. Refuse until
      // moe.finalize_attempt closes it. The refusal is addressed to a
      // non-holder, because the approver never owns the landing: it says wait
      // for the runner, never close the boundary yourself.
      //
      // Scoped by TASK, never by worker: the IDE/human approval path carries no
      // workerId at all (and the WORKING->REVIEW handoff already cleared
      // assignedWorkerId), so a worker-scoped lookup would leave exactly the
      // fast-QA race open on the one path that matters most.
      //
      // Fires HERE, before every mutation, every touchWorker and every chat
      // side effect, so a refused approval moves not one byte.
      const finalizing = listAttempts(state, task.id).find((a) => a.phase === 'finalizing');
      if (finalizing) {
        throw nonHolderFinalizingRefusal(
          {
            attemptId: finalizing.id,
            generation: finalizing.generation,
            taskId: finalizing.taskId,
            workerId: finalizing.workerId,
          },
          'approving this task'
        );
      }

      assertWorkerOwns(task, params.workerId);
      // QA must read the task (DoD + rails + diff) before signing off. This is
      // the last gate — approving blind is the highest-impact way to skip the
      // review workflow. No-ops on the human path (assignedWorkerId null).
      assertContextFetched(task, params.workerId, 'qa_approve');
      // Symmetric with qa_reject's required `reason`: an approval must say what
      // was actually verified (commands re-run, DoD items checked) so DONE
      // tasks carry an audit trail instead of a rubber stamp. Checked after the
      // ownership/context guards so those errors keep precedence.
      if (typeof params.summary !== 'string' || params.summary.trim().length === 0) {
        throw missingRequired('summary');
      }
      if (params.summary.length > MAX_SUMMARY_CHARS) {
        throw invalidInput('summary', `too long (max ${MAX_SUMMARY_CHARS} chars)`);
      }
      const reviewSummary = params.summary.trim();
      // Idle only the seat that held this row: its assignee. On an unassigned
      // row, where assertWorkerOwns lets any seat give the verdict, that is the
      // caller only when its own pointer is on this row, so a seat that holds
      // another task keeps its claim.
      const handoffWorkerId = task.assignedWorkerId
        || (params.workerId && state.getWorker(params.workerId)?.currentTaskId === task.id ? params.workerId : null);

      // THE HARD GATE. An approval must apply to the bytes the reviewer read, so
      // the candidate they name is checked against the task's CURRENT candidate
      // and a mismatch is refused outright (CANDIDATE_MISMATCH). Placed after the
      // read/summary guards so those keep their precedence, but still before the
      // Review write, the updateTask, the touchWorker and every chat side effect
      // — a refused approval moves not one byte, and leaves .moe/reviews empty.
      //
      // A task with no candidate at all resolves to no binding and behaves
      // exactly as it did before this gate existed: adoption is incremental.
      // Under verified-local it also fences QA's own attempt and refuses a
      // missing or stale-revision candidate (delivery/reviewBinding.ts), all
      // before EXECUTION_PROFILE_NOT_READY below.
      const binding = assertReviewBinding(state, task, params, 'approve');

      // THE DELIVERY EVIDENCE GATE (delivery/policy.ts). Same position as the
      // gates above: after the read, ownership, summary and candidate guards,
      // before the Review write, the updateTask, the touchWorker and every chat
      // side effect, so a refusal moves not one byte. The policy is the TASK's
      // (resolveTaskDeliveryPolicy, the selection evaluateDeliveryEvidence uses),
      // never the bare live setting: while the daemon's held readiness is not
      // ready, a stored verified-local snapshot is refused
      // EXECUTION_PROFILE_NOT_READY even after a rollback to legacy. A malformed
      // snapshot or setting is INVALID_INPUT. Both come before any attestation is
      // read. That must happen here: CQ-M01c's store backstop refuses DONE only
      // inside updateTask, after recordReview has persisted an 'approve' Review.
      // An unrecognised policy is refused as invalid input, never read as the
      // default. Under the default policy a legacy or observe task is satisfied at
      // once; a verified-local task's owed checks are judged but its landing is
      // not. So for both the soft gate below stays the whole commit gate.
      const autoCommitOn = state.project?.settings?.autoCommit !== false;
      const deliveryPolicy = resolveTaskDeliveryPolicy(state.project?.settings, task);
      const attestations = readDeliveryAttestations(params, deliveryPolicy);
      const evidence = evaluateDeliveryEvidence(state, task, attestations);
      if (!evidence.satisfied) throw deliveryEvidenceRefusal(task.id, evidence, autoCommitOn);

      // Soft commit gate. A completion commit counts only when recorded at or
      // after the start of the CURRENT work round, so a stale attempt-#1 commit
      // can never satisfy attempt #2. Warn-only: the wrapper lands the commit
      // seconds AFTER complete_task, so a fast QA in SPEED/TURBO can legitimately
      // arrive first; blocking here would wedge every approval on a race. Both
      // ISO strings come from toISOString(), so the lexicographic compare is exact.
      //
      // The anchor is NOT reviewStartedAt. complete_task stamps that on the
      // WORKING→REVIEW transition, but a worker that commits by hand calls
      // record_commit BEFORE complete_task, so its completion commit is recorded
      // ahead of reviewStartedAt and a reviewStartedAt-anchored window misses it —
      // firing NO-COMPLETION-COMMIT on a task whose commit is sitting right there
      // in task.commits. Anchor on the round start instead: the later of the
      // most recent rejection (rejectionHistory is newest-first and survives
      // buildReopenClearingUpdates, which deliberately clears reviewStartedAt)
      // and the most recent reopen (reopenedAt, which buildReopenClearingUpdates
      // stamps), else the first step start. That keeps the attempt-#1
      // exclusion intact while accepting a hand-recorded commit from this round.
      // reviewStartedAt remains the last-resort anchor for a legacy row that has
      // neither marker, so such a task never silently accepts an ancient commit.
      //
      // The filter itself is delivery/policy.ts's completionCommitsForReview, so
      // the strict delivery policies count exactly the same commits as this soft
      // gate; the round anchor described above lives there for that reason.
      const commits: TaskCommit[] = Array.isArray(task.commits) ? task.commits : [];
      const completionCommits = completionCommitsForReview(task);
      const checkpointCommits = commits.filter((c) => c.kind === 'checkpoint');
      const rescueCommits = commits.filter((c) => c.kind === 'rescue');
      const warning = completionCommits.length === 0 && autoCommitOn
        ? `NO-COMPLETION-COMMIT: task ${task.id} has no completion commit recorded yet (the wrapper lands it seconds after REVIEW) — verify task.commits / git log before merging`
        : undefined;
      // The array collects every soft signal; `warning`, the singular key, stays
      // the commit-evidence one it has always been, and so does `message`.
      const warnings = [
        ...(warning ? [warning] : []),
        ...(binding.warning ? [binding.warning] : []),
      ];

      // Capture metrics: doneAt + wallClockMs (first claim → DONE). If no
      // firstClaimAt was recorded (legacy task), wallClockMs stays undefined.
      const nowIso = new Date().toISOString();
      const priorMetrics = task.metrics ?? {};
      const nextMetrics: typeof priorMetrics = { ...priorMetrics, doneAt: nowIso };
      if (priorMetrics.firstClaimAt) {
        const start = Date.parse(priorMetrics.firstClaimAt);
        const end = Date.parse(nowIso);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          nextMetrics.wallClockMs = end - start;
        }
      }

      // A DONE that rests on an attestation (manual-artifact, merged-pull-request)
      // is labelled on the task with verifiedDelivery false, so it can never read
      // as a verified landing. A later approval that needed no attestation clears
      // a stale label instead of carrying it forward.
      const deliveryEvidence = attestationLabel(deliveryPolicy, attestations, params.workerId || 'human', nowIso);

      // Persist the binding BEFORE the status flip, and only once the candidate
      // check has passed. A DONE task with no Review is the exact hole this gate
      // closes; a Review whose later status write failed is merely a truthful
      // record that the decision was made. The write is awaited and never
      // swallowed — if it fails, the approval fails with it and nothing is DONE.
      if (binding.candidateId) {
        await recordReview(state, {
          taskId: task.id,
          candidateId: binding.candidateId,
          reviewerId: params.workerId || 'human',
          decision: 'approve',
          summary: reviewSummary,
        });
      }

      const updated = await state.updateTask(
        params.taskId,
        // completedAt now means "task finished" — stamped here at DONE, the only
        // true completion point (reviewCompletedAt/metrics.doneAt mark the same
        // moment for review-timing/metrics). Clear the escalation latches so a
        // future reopen of this task starts from a clean budget.
        {
          status: 'DONE',
          completedAt: nowIso,
          reviewCompletedAt: nowIso,
          reviewSummary,
          metrics: nextMetrics,
          needsHumanReview: undefined,
          critiqueBlockCount: undefined,
          // The check this DONE owes, bound now under every policy, so a later
          // settings edit or sibling archive cannot change it (delivery/policy.ts).
          requiredCheckAtDone: requiredCheckCommand(state, task),
          ...(deliveryEvidence
            ? { deliveryEvidence }
            : task.deliveryEvidence !== undefined ? { deliveryEvidence: undefined } : {}),
        },
        'QA_APPROVED',
        params.workerId
      );

      // Use the captured assignee because updateTask clears assignedWorkerId on
      // REVIEW -> DONE handoff. touchWorker skips missing worker records.
      await state.touchWorker(handoffWorkerId, { status: 'IDLE', currentTaskId: null });

      // Post system message to task channel
      try {
        await state.postSystemMessage(params.taskId, 'QA approved — task complete');
      } catch { /* never block tool */ }

      // After the DONE write has landed: the approval is never held hostage to
      // chat, and a governor sees the gap even if QA ignores the response.
      if (warning) {
        try {
          await state.postToRoleChannel('governors', `⚠️ ${warning}`);
        } catch { /* never block tool */ }
      }

      // Twin of requestReplan.ts's sessionHandoff (task-55a5a9f9): the verdict
      // frees the QA seat, and the wrapper pinned that session to its claim's
      // attempt identity, so a claim/wait hint would start a second review whose
      // verdict is refused ATTEMPT_SUPERSEDED. A governor's verdict must not end
      // the governance TUI; a seat whose pointer names another task is not ended.
      const callerSeat = params.workerId && resolveWorkerRole(state, params.workerId) !== 'governor'
        ? params.workerId : undefined;
      const seatWorker = handoffWorkerId || callerSeat;
      const seatTaskId = seatWorker ? state.getWorker(seatWorker)?.currentTaskId : undefined;
      const sessionHandoff = seatWorker && !seatTaskId
        ? {
            action: 'END_SESSION', taskId: task.id, workerId: seatWorker,
            reason: 'Task approved. If the review surfaced a reusable pattern, record it with Serena write_memory (pattern-<area>), then end this session. ' +
              'Do not call moe.claim_next_task or moe.wait_for_task inside this session: the wrapper pinned it to this review\'s attempt identity, so a second review claimed here would have its verdict refused ATTEMPT_SUPERSEDED. ' +
              'The wrapper claims the next REVIEW task in a fresh session. If this is an interactive TUI, return control to its operator so the CLI can exit normally.'
          }
        : undefined;

      return {
        success: true,
        taskId: updated.id,
        status: updated.status,
        summary: reviewSummary,
        ...(warning ? { warning } : {}),
        warnings,
        ...(deliveryPolicy !== 'legacy' ? { deliveryPolicy } : {}),
        ...(deliveryEvidence ? { deliveryEvidence } : {}),
        commitEvidence: {
          completion: completionCommits.map(commitEvidenceEntry),
          checkpoint: checkpointCommits.map(commitEvidenceEntry),
          rescue: rescueCommits.map(commitEvidenceEntry),
        },
        message:
          `Task ${updated.id} approved and moved to DONE` +
          (warning ? ' (WARNING: no completion commit recorded — see warnings)' : '') +
          (deliveryEvidence ? ` (evidence: ${deliveryEvidence.kind} attested by ${deliveryEvidence.recordedBy} — NOT verified delivery)` : ''),
        ...(sessionHandoff ? { sessionHandoff } : {}),
      };
    }
  };
}
