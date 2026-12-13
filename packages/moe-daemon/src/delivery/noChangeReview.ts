import type { ProjectSettings, Task } from '../types/schema.js';
import { MAX_COMMITS_PER_TASK } from '../state/validators.js';
import { resolveTaskExecutionProfile } from './executionProfile.js';
import { resolveDeliveryPolicy } from './policy.js';

/**
 * QA preflight hint only, not delivery or approval. Work from the full ledger:
 * get_context's compact commit projection omits paths and older checkpoints.
 * Absent = normal landing gate. [] = verify an explicitly empty change;
 * otherwise the launcher must prove ALL these checkpoints on the target.
 */
export function noChangeReview(settings: ProjectSettings, task: Task): { noChangeReview?: string[] } {
  const last = task.lastCommitOutcome;
  const start = task.reviewStartedAt;
  const verification = task.verification;
  if (settings.worktreeMode !== 'on' || task.status !== 'REVIEW' || task.landingRetry ||
      last?.kind !== 'completion' || last.outcome !== 'nothing' ||
      last.code !== 'MOE_COMMIT_NOTHING_TO_COMMIT' ||
      typeof last.sessionId !== 'string' || !last.sessionId.trim() ||
      typeof start !== 'string' || typeof last.at !== 'string' || !(Date.parse(last.at) >= Date.parse(start)) ||
      verification?.reportedAt !== start || verification.exitCode !== 0 ||
      typeof verification.command !== 'string' || !verification.command.trim() ||
      task.unattributedPaths?.length || task.inferredPaths?.length) return {};
  try {
    if (resolveTaskExecutionProfile(settings, task.executionPolicySnapshot) === 'verified-local' ||
        resolveDeliveryPolicy(settings) !== 'legacy') return {};
  } catch {
    // get_context must remain readable even when a policy cannot be decoded.
    return {};
  }

  const steps = task.implementationPlan;
  if (!Array.isArray(steps) || !steps.length || !Array.isArray(task.filesModified)) return {};
  // Same reported set as recordCommit's partial-landing check. Tool touches
  // alone may include ignored scratch work, not promised deliverables.
  if (task.declaredFiles !== undefined && !Array.isArray(task.declaredFiles)) return {};
  const pending = new Set([...task.filesModified, ...(task.declaredFiles ?? [])]);
  for (const step of steps) {
    if (step?.status !== 'COMPLETED' || !Array.isArray(step.modifiedFiles)) return {};
    for (const file of step.modifiedFiles) pending.add(file);
  }
  const commits = task.commits ?? [];
  // At the retention cap we cannot distinguish a full history from a clipped one.
  if (!Array.isArray(commits) || commits.length >= MAX_COMMITS_PER_TASK) return {};
  for (const c of commits) {
    if (c?.kind !== 'checkpoint' || typeof c.sha !== 'string' || !/^[0-9a-f]{40}$/.test(c.sha) ||
        !Array.isArray(c.paths) || !c.paths.length || c.pathsTruncated ||
        c.contested?.length || c.inferredPaths?.length) return {};
    for (const file of c.paths) {
      if (typeof file !== 'string' || !file.trim()) return {};
      pending.delete(file);
    }
  }
  return pending.size ? {} : { noChangeReview: commits.map(c => c.sha) };
}
