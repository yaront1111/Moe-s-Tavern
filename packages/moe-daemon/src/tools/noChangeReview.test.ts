import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_COMMITS_PER_TASK } from '../state/validators.js';
import type { Task, TaskCommit } from '../types/schema.js';
import { getContextTool } from './getContext.js';
import { ToolTestHarness } from './toolTestHarness.js';

const at = '2026-12-13T19:00:00.000Z';
const outcome = {
  kind: 'completion', outcome: 'nothing', code: 'MOE_COMMIT_NOTHING_TO_COMMIT',
  at: '2026-12-13T19:00:05.000Z', sessionId: 'worker-1@session',
} as const;
const checkpoint: TaskCommit = {
  kind: 'checkpoint', sha: 'a'.repeat(40), ref: 'old-target', paths: ['a.ts'],
  role: 'worker', sessionId: 'worker-2@prior', recordedAt: at, recordedBy: 'worker-2',
};
const step = { stepId: 'step-1', description: 'verify', status: 'COMPLETED' } as const;

describe('get_context: worktree QA with no new completion bytes', () => {
  const h = new ToolTestHarness();
  beforeEach(() => { h.init(); h.setupMoeFolder(); h.createEpic(); });
  afterEach(() => h.cleanup());

  async function landing(overrides: Partial<Task> = {}, strict = false, verified = false) {
    h.createTask({
      status: 'REVIEW', reviewStartedAt: at, lastCommitOutcome: outcome,
      verification: { command: 'check', exitCode: 0, reportedAt: at },
      implementationPlan: [{ ...step, affectedFiles: [], modifiedFiles: [] }],
      filesModified: [], ...overrides,
    });
    await h.state.load();
    h.state.project!.settings.worktreeMode = 'on';
    if (strict) h.state.project!.settings.deliveryPolicy = 'remote-push';
    if (verified) h.state.project!.settings.executionProfile = 'verified-local';
    const ctx = await getContextTool(h.state).handler({ taskId: 'task-1' }, h.state) as { task: { landing: unknown } };
    return ctx.task.landing;
  }

  it('names an explicit verification-only review, never a completion SHA', async () => {
    expect(await landing()).toEqual({ noChangeReview: [] });
  });
  it('includes every covering checkpoint for the launcher to verify against git', async () => {
    const second = { ...checkpoint, sha: 'b'.repeat(40), paths: ['b.ts'] };
    expect(await landing({ commits: [checkpoint, second], filesModified: ['a.ts', 'b.ts'] }))
      .toMatchObject({ noChangeReview: [checkpoint.sha, second.sha] });
  });
  it('never weakens strict delivery', async () => {
    expect(await landing({}, true)).not.toHaveProperty('noChangeReview');
  });
  it('never applies to verified-local', async () => {
    expect(await landing({}, false, true)).not.toHaveProperty('noChangeReview');
  });
  it.each<[string, Partial<Task>]>([
    ['not under review', { status: 'WORKING' }],
    ['missing identity', { lastCommitOutcome: { ...outcome, sessionId: ' ' } }],
    ['missing timestamp', { reviewStartedAt: undefined }],
    ['stale verification', { verification: { command: 'check', exitCode: 0, reportedAt: outcome.at } }],
    ['empty command', { verification: { command: ' ', exitCode: 0, reportedAt: at } }],
    ['inferred files', { inferredPaths: ['inferred.ts'] }],
    ['missing outcome', { lastCommitOutcome: undefined }],
    ['prior round', { lastCommitOutcome: { ...outcome, at: '2026-12-12T19:00:05.000Z' } }],
    ['not a completion', { lastCommitOutcome: { ...outcome, kind: 'checkpoint' } }],
    ['failed landing', { lastCommitOutcome: { ...outcome, outcome: 'failed' } }],
    ['different code', { lastCommitOutcome: { ...outcome, code: 'OTHER' } }],
    ['missing verification', { verification: undefined }],
    ['red verification', { verification: { command: 'check', exitCode: 1, reportedAt: at } }],
    ['unattributed', { unattributedPaths: ['omitted.ts'] }],
    ['uncovered file', { filesModified: ['b.ts'], commits: [checkpoint] }],
    ['uncovered declaration', { declaredFiles: ['b.ts'], commits: [checkpoint] }],
    ['possibly clipped history', { commits: Array.from({ length: MAX_COMMITS_PER_TASK }, () => checkpoint) }],
    ['contested path', { commits: [{ ...checkpoint, contested: [{ path: 'a.ts', taskId: 'other' }] }] }],
    ['empty checkpoint path', { commits: [{ ...checkpoint, paths: [''] }] }],
    ['uncovered step', { implementationPlan: [{ ...step, affectedFiles: [], modifiedFiles: ['a.ts'] }] }],
    ['rescue', { commits: [{ ...checkpoint, kind: 'rescue' }] }],
    ['completion', { commits: [{ ...checkpoint, kind: 'completion' }] }],
    ['malformed sha', { commits: [{ ...checkpoint, sha: 'oops' }] }],
    ['truncated paths', { commits: [{ ...checkpoint, pathsTruncated: true }] }],
  ])('does not offer a fallback for %s', async (_name, overrides) => {
    expect(await landing(overrides)).not.toHaveProperty('noChangeReview');
  });
});
