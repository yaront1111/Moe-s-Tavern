import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import type { StepCompletionSource } from '../types/schema.js';
import { notFound, invalidState, invalidInput, missingRequired, MoeError, MoeErrorCode } from '../util/errors.js';
import { MAX_STEP_FILES, MAX_STEP_NOTE_CHARS } from '../util/planSize.js';
import { normalizeAffectedFiles } from '../util/affectedFiles.js';
import { assertContextFetched, assertWorkerHoldsTask } from '../util/enforcement.js';
import { recommendSkillFor } from '../util/recommendSkill.js';
import { activeAmendment, effectiveStepDescription } from '../util/planAmendments.js';
import { accountSwitchFor, accountSwitchReply } from '../state/accountStore.js';
import { recordStepCompletion } from '../state/attemptStore.js';
import { updateTask } from '../state/taskStore.js';
import { requestMilestones } from '../toolbox/milestones.js';
import { assertExecutionAuthorized } from '../util/executionAuthorization.js';
import { startStepTool } from './startStep.js';

export function completeStepTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.complete_step',
    description: 'Mark a step as COMPLETED; with startNext: true, also start the next pending step in the same call. Report EVERY path you created or modified in modifiedFiles — the agent wrapper commits the task from a completed step\'s modifiedFiles (falling back to the step\'s planned affectedFiles only when the list is omitted), so an omitted list degrades attribution to planned/measured paths and returns a warning. Pass modifiedFiles: [] when the step changed no project path (a verify-only step, or work done outside the project): it asserts none of the step\'s affectedFiles and draws no warning. Under verified-local, completion needs workerId, attemptId, generation and the sessionId that read moe.get_context, with the current plan revision approved, and records step evidence on the attempt; refusals: STEP_ENTRY_IDENTITY_REQUIRED, ATTEMPT_SUPERSEDED, ATTEMPT_NOT_RUNNING, PLAN_REVISION_NOT_APPROVED, CONTEXT_RECEIPT_STALE.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        stepId: { type: 'string' },
        modifiedFiles: { type: 'array', items: { type: 'string' }, description: `Every project-relative path this step created or modified (ASSERTED attribution tier for the auto-commit). Omit nothing. [] asserts the step changed no project path; omitting the field falls back to the step's affectedFiles. At most ${MAX_STEP_FILES}: more is refused; pass the rest to moe.declare_files.` },
        note: { type: 'string' },
        startNext: { type: 'boolean', description: 'Also start the next pending step, as moe.start_step would, so a step boundary is one call. The reply then carries `started` and its nextAction is moe.complete_step for that step. When it cannot start one (no step left, the next one already IN_PROGRESS, an account switch, a start_step refusal) the completion still stands and `startNextSkipped` says why.' },
        workerId: { type: 'string' },
        attemptId: { type: 'string', maxLength: 128, description: 'The attemptId moe.claim_next_task returned. Optional under legacy/observe (a presented one is fenced); required under verified-local.' },
        generation: { type: 'integer', minimum: 1, description: 'The generation moe.claim_next_task returned. Optional under legacy/observe (a presented one is fenced); required under verified-local.' },
        sessionId: { type: 'string', description: 'The sessionId this session passed to moe.get_context. Optional under legacy/observe; required under verified-local.' }
      },
      required: ['taskId', 'stepId'],
      additionalProperties: false
    },
    handler: async (args, state) => {
      // A tools/call that omits `arguments` hands us undefined: refuse it coded.
      const params = (args || {}) as {
        taskId: string;
        stepId: string;
        modifiedFiles?: string[];
        note?: string;
        startNext?: unknown;
        workerId?: string;
        attemptId?: unknown;
        generation?: unknown;
        sessionId?: unknown;
      };
      if (!params.taskId) throw missingRequired('taskId');
      if (params.startNext !== undefined && typeof params.startNext !== 'boolean') {
        throw invalidInput('startNext', 'must be a boolean');
      }

      const task = state.getTask(params.taskId);
      if (!task) throw notFound('Task', params.taskId);

      if (task.status !== 'WORKING') {
        throw invalidState('Task', task.status, 'WORKING');
      }

      assertWorkerHoldsTask(task, params.workerId, 'moe.complete_step');
      assertContextFetched(task, params.workerId, 'moe.complete_step');
      const { attemptId, generation, sessionId } = params;
      const strict = assertExecutionAuthorized(state, task, params.workerId, { attemptId, generation, sessionId }, 'moe.complete_step');

      if (!task.implementationPlan || task.implementationPlan.length === 0) {
        throw invalidState('Task', 'no implementation plan', 'has implementation plan');
      }

      const existingStep = task.implementationPlan.find((s) => s.stepId === params.stepId);
      if (!existingStep) throw notFound('Step', params.stepId);

      if (existingStep.status === 'PENDING') {
        throw new MoeError(
          MoeErrorCode.INVALID_STATE,
          'Step is in PENDING state, expected IN_PROGRESS; call moe.start_step before moe.complete_step',
          {
            entity: 'Step',
            currentState: 'PENDING',
            expectedState: 'IN_PROGRESS',
            nextAction: {
              tool: 'moe.start_step',
              args: { taskId: task.id, stepId: params.stepId, workerId: params.workerId },
            },
          },
          'INVALID_STATE'
        );
      }

      if (existingStep.status !== 'IN_PROGRESS') {
        throw invalidState('Step', existingStep.status, 'IN_PROGRESS');
      }

      // A note longer than the plan sanitizer's bound would be stored clipped
      // mid-sentence on the next write (the hand-forward text silently lost);
      // refuse it up front instead, like every other capped text field.
      if (typeof params.note === 'string' && params.note.length > MAX_STEP_NOTE_CHARS) {
        throw invalidInput('note', `too long (${params.note.length} chars). Maximum ${MAX_STEP_NOTE_CHARS} characters allowed.`);
      }

      // The plan sanitizer keeps only the first MAX_STEP_FILES paths on the write,
      // so the paths past it would silently leave the ASSERTED tier; refuse up
      // front, like the note cap and submit_plan.
      if (Array.isArray(params.modifiedFiles) && params.modifiedFiles.length > MAX_STEP_FILES) {
        throw invalidInput('modifiedFiles', `too many paths (${params.modifiedFiles.length}). At most ${MAX_STEP_FILES} per step: report ${MAX_STEP_FILES} here and pass the rest to moe.declare_files.`);
      }

      // Same normalizer as declare_files and submit_plan: get_commit_scope
      // drops paths it cannot normalize, so refuse them here instead of storing them.
      const modifiedFiles = normalizeAffectedFiles(params.modifiedFiles, 'modifiedFiles');
      // A reported list is stored even when empty: [] asserts the step changed
      // no project path, and every reader (`modifiedFiles || affectedFiles`)
      // then keeps the step's planned affectedFiles out of the ASSERTED tier.
      // Only an omitted list falls back to them, so it also clears the list an
      // earlier seat left on a step this attempt redoes.
      const modifiedFilesReported = Array.isArray(params.modifiedFiles);

      // Append first so a failed task write leaves a retryable step, not a
      // COMPLETED step without evidence. Only the successful write links its append.
      let stepCompletionSource: StepCompletionSource | undefined;
      if (strict) {
        const { id: attemptId, workerId, generation } = strict.attempt;
        const entries = await recordStepCompletion(state, {
          attemptId, workerId,
          stepId: params.stepId, planRevision: strict.planRevision,
        });
        stepCompletionSource = {
          stepId: params.stepId, attemptId, generation, entryIndex: entries.length - 1,
          landingCount: task.landingRetry?.count ?? 0,
        };
      }

      const steps = task.implementationPlan.map((step) =>
        step.stepId === params.stepId
          ? {
              ...step,
              status: 'COMPLETED' as const,
              completedAt: new Date().toISOString(),
              ...(params.note ? { note: params.note } : {}),
              modifiedFiles: modifiedFilesReported ? modifiedFiles : undefined,
            }
          : step
      );

      const prevCompleted = Array.isArray(task.stepsCompleted) ? task.stepsCompleted : [];
      const stepsCompleted = prevCompleted.includes(params.stepId)
        ? prevCompleted
        : [...prevCompleted, params.stepId];

      const priorMetrics = task.metrics ?? {};
      const nextMetrics = {
        ...priorMetrics,
        executedStepCount: (priorMetrics.executedStepCount ?? 0) + 1,
      };

      const updatedTask = await updateTask(
        state, task.id,
        { implementationPlan: steps, stepsCompleted, metrics: nextMetrics },
        'STEP_COMPLETED',
        params.workerId,
        stepCompletionSource ? { stepCompletionSource } : undefined
      );
      await state.touchWorker(task.assignedWorkerId || params.workerId, { status: 'CODING', currentTaskId: task.id });

      // Report the step as the worker was actually instructed to do it: an
      // amended step reads as plan drift if we echo the superseded text.
      const completedDescription = effectiveStepDescription(existingStep);
      const completedAmendment = activeAmendment(existingStep);

      // Post system message to task channel
      const stepNum = steps.findIndex((s) => s.stepId === params.stepId) + 1;
      try {
        // The description is agent-written plan text: a tag it spells must not
        // page seats (msg-ee54f9ed woke 4 idle seats), so the notice addresses none.
        await state.postSystemMessage(
          task.id, `Step ${stepNum} completed: ${completedDescription}`, { parseMentions: false }
        );
      } catch { /* never block tool */ }

      // Attribution warning: the wrapper's ASSERTED tier is built from
      // complete_step.modifiedFiles (falling back to affectedFiles when it is
      // omitted), so a step that reports nothing leaves its real edits to
      // planned/measured attribution — or unattributed when peers are active.
      // An explicit [] is a report, not an omission.
      const modifiedFilesOmitted = !modifiedFilesReported;
      const warning = modifiedFilesOmitted
        ? `MODIFIED-FILES-OMITTED: step ${params.stepId} completed without modifiedFiles — the wrapper attributes this task's commit from complete_step.modifiedFiles and fell back to the step's affectedFiles (${(existingStep.affectedFiles || []).length} path(s)). Report every path you created or modified, or declare them with moe.declare_files.`
        : undefined;

      const completed = steps.filter((s) => s.status === 'COMPLETED').length;
      // A step still "remains" if it's PENDING or IN_PROGRESS. start_step allows
      // out-of-order starts, so a PENDING-only scan misses an IN_PROGRESS step
      // and wrongly nudges complete_task — which then rejects via
      // assertAllStepsCompleted (PENDING || IN_PROGRESS both block). Match it here.
      const nextStep = steps.find((s) => s.status === 'PENDING' || s.status === 'IN_PROGRESS');

      // Nudge for QA handoff when all steps are done
      let chatHint: string | undefined;
      if (!nextStep) {
        let generalId: string | null = null;
        for (const ch of state.channels.values()) {
          if (ch.type === 'general' || ch.name === 'general') { generalId = ch.id; break; }
        }
        if (generalId) {
          // The handoff belongs on the task, where QA reads it with the context. A
          // post in #general wakes every seat that waits there.
          chatHint = 'All steps complete. Put what QA must know (non-obvious decisions, workarounds) in the summary of moe.complete_task; QA reads it with the task. Post to chat only when another seat must act on it now.';
        }
      }

      // Same for what comes next: point the worker at the amended instructions,
      // never the superseded ones.
      const nextDescription = nextStep ? effectiveStepDescription(nextStep) : '';

      const nextAction = nextStep
        ? (() => {
            // An IN_PROGRESS remaining step was started out-of-order; start_step
            // would reject it (PENDING-only). Point the worker at completing it.
            if (nextStep.status === 'IN_PROGRESS') {
              return {
                tool: 'moe.complete_step',
                args: { taskId: task.id, stepId: nextStep.stepId, workerId: params.workerId },
                reason: `Finish in-progress step ${nextStep.stepId}: ${nextDescription.slice(0, 80)}`,
                recommendedSkill: steps.indexOf(nextStep) === steps.length - 1
                  ? recommendSkillFor('worker', 'final_step')
                  : undefined
              };
            }
            const desc = nextDescription.toLowerCase();
            const files = (nextStep.affectedFiles || []).join(' ').toLowerCase();
            const isTestStep = /\btest|spec\b/.test(desc) || /\.(test|spec)\.|tests?\//.test(files);
            const isFinal = steps.indexOf(nextStep) === steps.length - 1;
            return {
              tool: 'moe.start_step',
              args: { taskId: task.id, stepId: nextStep.stepId, workerId: params.workerId },
              reason: `Advance to next pending step ${nextStep.stepId}: ${nextDescription.slice(0, 80)}`,
              recommendedSkill: isFinal
                ? recommendSkillFor('worker', 'final_step')
                : isTestStep
                  ? recommendSkillFor('worker', 'test_step')
                  : undefined
            };
          })()
        : {
            tool: 'moe.complete_task',
            args: { taskId: task.id, workerId: params.workerId },
            reason: 'All steps complete; hand task off to QA via moe.complete_task.',
            recommendedSkill: recommendSkillFor('worker', 'before_complete_task')
          };

      // The seat's Claude account is spent: the session ends at this step
      // boundary, and the wrapper's relaunch of the held task runs the next
      // step on the next account. Absent when no switch is due.
      const accountChange = nextStep
        ? accountSwitchFor(state, params.workerId ?? task.assignedWorkerId ?? undefined)
        : null;

      // startNext folds the next moe.start_step into this call: every tool call
      // is a turn that re-sends the seat's whole context, so a step boundary
      // costs one turn, not two. The step is started by start_step itself (one
      // rule set for a step entry), and a refusal never undoes the completion
      // above: the step stays PENDING and the reply says why.
      let started: { stepId: string; stepNumber: number; totalSteps: number } | undefined;
      let startedSkill: unknown;
      let startNextSkipped: string | undefined;
      if (params.startNext === true) {
        if (!nextStep) startNextSkipped = 'no step is left: call moe.complete_task';
        else if (nextStep.status !== 'PENDING') startNextSkipped = `step ${nextStep.stepId} is already ${nextStep.status}`;
        else if (accountChange) startNextSkipped = 'this session ends here for an account switch';
        else {
          try {
            const entry = await startStepTool(state).handler(
              { taskId: task.id, stepId: nextStep.stepId, workerId: params.workerId, attemptId, generation, sessionId }, state
            ) as { stepNumber: number; totalSteps: number; nextAction?: { recommendedSkill?: unknown } };
            started = { stepId: nextStep.stepId, stepNumber: entry.stepNumber, totalSteps: entry.totalSteps };
            startedSkill = entry.nextAction?.recommendedSkill;
          } catch (err) {
            startNextSkipped = err instanceof Error ? err.message : String(err);
          }
        }
      }

      requestMilestones(state, { taskId: task.id, workerId: params.workerId, attemptId, generation, sessionId }, !nextStep);
      return {
        success: true,
        taskId: task.id,
        stepId: params.stepId,
        progress: {
          completed,
          total: steps.length,
          percentage: steps.length > 0 ? Math.round((completed / steps.length) * 100) : 0
        },
        // What the worker was actually told to do (amended when an amendment is
        // in force, otherwise identical to the planned description), capped:
        // the full text already sits in the worker's context, and echoing a
        // multi-KB step back on every completion stays there for the rest of
        // the session.
        effectiveDescription: completedDescription.length > 200
          ? `${completedDescription.slice(0, 200)}…`
          : completedDescription,
        // Absent — not false/null — on unamended steps, so existing consumers
        // see an unchanged response shape.
        ...(completedAmendment
          ? {
              amended: {
                amendmentId: completedAmendment.amendmentId,
                reason: completedAmendment.reason,
                amendedBy: completedAmendment.amendedBy,
                amendedAt: completedAmendment.amendedAt,
              },
            }
          : {}),
        nextStep: nextStep ? { stepId: nextStep.stepId, description: nextDescription } : null,
        ...(started ? { started } : {}),
        ...(startNextSkipped ? { startNextSkipped } : {}),
        ...(chatHint ? { chatHint } : {}),
        ...(warning ? { warning } : {}),
        ...(accountChange && nextStep
          ? {
              accountSwitch: accountSwitchReply(
                accountChange,
                `Step ${params.stepId} is saved. End your session now and do not start another step: Moe relaunches this task on ${accountChange.toLabel}, and the new session continues with step ${nextStep.stepId}.`
              ),
            }
          : {}),
        nextAction: started
          ? {
              tool: 'moe.complete_step',
              args: { taskId: task.id, stepId: started.stepId, workerId: params.workerId },
              reason: `Step ${started.stepId} is started: implement it, run tests, then mark it complete.`,
              ...(startedSkill ? { recommendedSkill: startedSkill } : {}),
            }
          : nextAction
      };
    }
  };
}
