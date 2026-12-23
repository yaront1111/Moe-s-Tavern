import type { StateManager } from '../state/StateManager.js';
import type { Task } from '../types/schema.js';
import { effectiveStepDescription } from './planAmendments.js';
import { recommendSkillFor } from './recommendSkill.js';
import { resolveWorkerRole } from './workerRole.js';

// VM seats start from get_context without the host wrapper's role document.
const codeQuality = 'Reuse sound code. Migrate callers and remove dead code in the same change. No speculative legacy paths. Check indirect consumers, preserve required contracts and test the surviving behavior.';

/** Reading a peer's task is oversight, not a claim or a change of role. */
export function contextNextAction(state: StateManager, task: Task | null, workerId: string) {
  const role = resolveWorkerRole(state, workerId);
  if (role === 'excellence') return undefined;
  if (role === 'governor') {
    const watchedNames = new Set(['general', 'architects', 'workers', 'qa', 'governors']);
    const channels = [...state.channels.values()]
      .filter(channel => watchedNames.has(channel.name))
      .map(channel => channel.id);
    return {
      tool: 'moe.chat_wait',
      args: { workerId, channels: channels.length ? channels : undefined, timeoutMs: 300000 },
      reason: 'Continue governance: triage signals and reply to mentions; inspecting a task does not claim it or authorize planning, implementation, or a QA verdict.',
    };
  }
  if (!task) return undefined;

  if (task.status === 'PLANNING') {
    // submit_plan refuses a plan missing any of these, so name them up front.
    // "Once in the whole plan" is said outright: read as a per-step duty, a
    // pattern turns into a boilerplate line repeated down the plan.
    const rawRequired = state.project?.globalRails?.requiredPatterns;
    const required = (Array.isArray(rawRequired) ? rawRequired : [])
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
    const railNote = required.length
      ? ` Each global required pattern must appear in the step text (case-insensitive substring), once in the whole plan, not once per step: ${required.map(p => JSON.stringify(p)).join(', ')}.`
      : '';
    return {
      tool: 'moe.submit_plan',
      codeQuality,
      args: { taskId: task.id, workerId: workerId || undefined },
      reason: `Plan this task and submit for approval.${railNote}`,
      recommendedSkill: recommendSkillFor('architect', 'planning_entry'),
    };
  }
  if (task.status === 'WORKING') {
    const plan = task.implementationPlan || [];
    // No plan: every step tool and complete_task refuse the row, so the one
    // accepted route is back to an architect (request_replan accepts WORKING).
    if (plan.length === 0) {
      return {
        tool: 'moe.request_replan',
        args: {
          taskId: task.id,
          workerId: workerId || undefined,
          reason: 'This WORKING task has no implementation plan; an architect must plan it before any step can start.',
        },
        reason: 'No implementation plan: request a plan instead of starting or completing work.',
      };
    }
    const nextStep = plan.find(s => s.status === 'PENDING' || s.status === 'IN_PROGRESS');
    const reopenedSkill = (task.reopenCount || 0) > 0
      ? recommendSkillFor('worker', 'reopened')
      : undefined;
    if (nextStep) {
      // The amended instructions, never the superseded ones (planAmendments.ts).
      const description = effectiveStepDescription(nextStep).slice(0, 80);
      if (nextStep.status === 'IN_PROGRESS') {
        // start_step accepts only PENDING; mirror complete_step's own hint.
        return {
          tool: 'moe.complete_step',
          codeQuality,
          args: { taskId: task.id, stepId: nextStep.stepId, workerId: workerId || undefined },
          reason: `Finish in-progress step ${nextStep.stepId}: ${description}`,
          recommendedSkill: reopenedSkill
            ?? (plan.indexOf(nextStep) === plan.length - 1 ? recommendSkillFor('worker', 'final_step') : undefined),
        };
      }
      const isFirstStep = plan.every(
        s => s.status === 'PENDING' || s.stepId === nextStep.stepId,
      );
      return {
        tool: 'moe.start_step',
        codeQuality,
        args: { taskId: task.id, stepId: nextStep.stepId, workerId: workerId || undefined },
        reason: `Begin step: ${description}`,
        // A reopen outranks the phase skill; otherwise the first step gets
        // explore-before-assume and every later step gets ponytail (that slot
        // was empty, so a mid-plan step was recommended nothing).
        recommendedSkill: reopenedSkill
          ?? recommendSkillFor('worker', isFirstStep ? 'first_start_step' : 'implementation_step'),
      };
    }
    return {
      tool: 'moe.complete_task',
      codeQuality,
      args: { taskId: task.id, workerId: workerId || undefined },
      reason: 'All steps complete; hand task off to QA.',
      // QA may reject without resetting steps; retain the rejection-reading hint.
      recommendedSkill: reopenedSkill ?? recommendSkillFor('worker', 'before_complete_task'),
    };
  }
  // A row parked for a human is no seat's verdict: qa_approve and qa_reject
  // refuse a workerId caller on it, so offer no verdict hint.
  if (task.status === 'REVIEW' && task.needsHumanReview === true) return undefined;
  if (task.status === 'REVIEW') {
    return {
      tool: 'moe.qa_approve',
      codeQuality: 'Reject proven duplication, dead code or unnecessary legacy paths left by this change. Cite the symbol and caller evidence. Check indirect uses and required contracts.',
      args: { taskId: task.id, workerId: workerId || undefined },
      reason: 'Verify DoD + rails; re-run the verification command from task.verification yourself; confirm a completion commit is recorded in task.commits (`git show <sha>`) before approving; approve or moe.qa_reject with actionable issues.',
      recommendedSkill: recommendSkillFor('qa', 'review_entry'),
    };
  }
  return undefined;
}
