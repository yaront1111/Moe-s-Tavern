import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ToolTestHarness } from './toolTestHarness.js';
import { createTaskTool } from './createTask.js';
import type { Task } from '../types/schema.js';

describe('moe.create_task', () => {
  const h = new ToolTestHarness();
  beforeEach(() => h.init());
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  beforeEach(async () => {
    h.setupMoeFolder();
    h.createEpic();
    await h.state.load();
  });

  it('creates a new task', async () => {
    const tool = createTaskTool(h.state);
    const result = await tool.handler({
      epicId: 'epic-1',
      title: 'New Task',
      description: 'Task desc',
    }, h.state) as { success: boolean; task: Task };

    expect(result.success).toBe(true);
    expect(result.task.title).toBe('New Task');
    expect(result.task.createdBy).toBe('WORKER');
  });

  it('throws for missing epicId', async () => {
    const tool = createTaskTool(h.state);
    await expect(tool.handler({ title: 'Test' }, h.state)).rejects.toThrow('Missing required field: epicId');
  });

  it('throws for missing title', async () => {
    const tool = createTaskTool(h.state);
    await expect(tool.handler({ epicId: 'epic-1' }, h.state)).rejects.toThrow('Missing required field: title');
  });

  it('refuses a status it cannot create and writes no task; an omitted status gives BACKLOG', async () => {
    const tool = createTaskTool(h.state);
    for (const status of ['BLOCKED', 'ARCHIVED']) {
      const err = await tool.handler({ epicId: 'epic-1', title: `parked ${status}`, status }, h.state).then(
        () => null,
        (e: unknown) => e as { codeName?: string; message: string },
      );
      expect(err?.codeName).toBe('INVALID_INPUT');
      expect(err?.message).toContain('status');
    }
    expect(h.state.tasks.size).toBe(0);
    expect(fs.readdirSync(path.join(h.moePath, 'tasks'))).toEqual([]);

    const result = await tool.handler({ epicId: 'epic-1', title: 'No status given' }, h.state) as { task: Task };
    expect(result.task.status).toBe('BACKLOG');
    expect(h.state.getTask(result.task.id)?.status).toBe('BACKLOG');
  });
});


// ---------------------------------------------------------------------------
// Creation guardrails — ALL ADVISORY. The one non-negotiable property in every
// arm below: creation NEVER hard-fails on a guardrail. Attribution: workerId's
// team role resolves into the widened createdBy.
// ---------------------------------------------------------------------------
describe('moe.create_task guardrails + attribution', () => {
  const h = new ToolTestHarness();
  beforeEach(() => h.init());
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  async function addRoleWorker(workerId: string, role: 'architect' | 'governor' | 'qa' | 'worker'): Promise<void> {
    await h.state.createWorker({
      id: workerId, type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1',
      currentTaskId: null, status: 'IDLE',
    });
    let team = Array.from(h.state.teams.values()).find((t) => t.role === role);
    if (!team) team = await h.state.createTeam({ name: `${role}s`, role });
    await h.state.addTeamMember(team.id, workerId);
  }

  interface CreateResult { success: boolean; task: Task; warnings?: string[] }

  async function create(args: Record<string, unknown>): Promise<CreateResult> {
    return await createTaskTool(h.state).handler({ epicId: 'epic-1', ...args }, h.state) as CreateResult;
  }

  describe('role attribution', () => {
    beforeEach(async () => {
      h.setupMoeFolder();
      h.createEpic();
      await h.state.load();
    });

    it('resolves the caller team role into createdBy (ARCHITECT/GOVERNOR/QA/WORKER)', async () => {
      await addRoleWorker('architect-1', 'architect');
      await addRoleWorker('governor-1', 'governor');
      await addRoleWorker('qa-1', 'qa');

      expect((await create({ title: 'A', workerId: 'architect-1' })).task.createdBy).toBe('ARCHITECT');
      expect((await create({ title: 'B', workerId: 'governor-1' })).task.createdBy).toBe('GOVERNOR');
      expect((await create({ title: 'C', workerId: 'qa-1' })).task.createdBy).toBe('QA');
      // Role resolution WINS over a self-declared createdBy.
      expect((await create({ title: 'D', workerId: 'governor-1', createdBy: 'HUMAN' })).task.createdBy).toBe('GOVERNOR');
    });

    // REGRESSION 2026-09-11: the arm above seeds a team that HAS the role, so it
    // never exercised the shape the launcher actually produces — one
    // project-named team, `role: null`, holding seats of several roles at once.
    // Reading `team.role` directly resolved to nothing there and every row an
    // architect/QA/governor filed landed `createdBy: 'WORKER'`. Attribution now
    // goes through util/workerRole, which falls back to the seat's id prefix.
    it('attributes by id prefix when the shared team carries no role', async () => {
      const mixed = await h.state.createTeam({ name: 'moe-next' });
      expect(mixed.role).toBeFalsy(); // the launcher's team: no role at all
      for (const id of ['architect-76be3b8c', 'qa-a8573597', 'governor-d7005695', 'worker-da0aeedb']) {
        await h.state.createWorker({
          id, type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1',
          currentTaskId: null, status: 'IDLE',
        });
        await h.state.addTeamMember(mixed.id, id);
      }

      expect((await create({ title: 'H', workerId: 'architect-76be3b8c' })).task.createdBy).toBe('ARCHITECT');
      expect((await create({ title: 'I', workerId: 'qa-a8573597' })).task.createdBy).toBe('QA');
      expect((await create({ title: 'J', workerId: 'governor-d7005695' })).task.createdBy).toBe('GOVERNOR');
      expect((await create({ title: 'K', workerId: 'worker-da0aeedb' })).task.createdBy).toBe('WORKER');
    });

    // A team that DOES declare a role still wins over the id prefix: an explicit
    // join_team onto a roled team is the operator stating the seat's role.
    it('lets a roled team override the id prefix', async () => {
      await addRoleWorker('worker-onqateam', 'qa');
      expect((await create({ title: 'L', workerId: 'worker-onqateam' })).task.createdBy).toBe('QA');
    });

    it('falls back to the explicit createdBy, then WORKER, for team-less callers', async () => {
      expect((await create({ title: 'E', createdBy: 'HUMAN' })).task.createdBy).toBe('HUMAN');
      expect((await create({ title: 'F', workerId: 'worker-unknown' })).task.createdBy).toBe('WORKER');
      expect((await create({ title: 'G' })).task.createdBy).toBe('WORKER');
    });

    // The fallback chain is the compatibility guarantee for every caller that
    // predates roles — a human console, a script, an MCP client with an id of
    // its own shape. `worker-unknown` above cannot prove it: that id MATCHES
    // the `worker-` prefix, so it lands WORKER by resolution, not by fallback.
    // An id declaring no role at all is the one that exercises both steps.
    it('keeps both fallback steps for an id that declares no role', async () => {
      expect((await create({ title: 'M', workerId: 'console-1', createdBy: 'HUMAN' })).task.createdBy).toBe('HUMAN');
      expect((await create({ title: 'N', workerId: 'console-1' })).task.createdBy).toBe('WORKER');
    });

    // Attribution is metadata: an unresolvable role must never fail creation.
    // A refusal here would break create_task for every unregistered caller.
    it('never fails creation when the role cannot be resolved', async () => {
      const result = await create({ title: 'O', workerId: 'console-1' });
      expect(result.success).toBe(true);
      expect(h.state.getTask(result.task.id)).not.toBeNull();
    });
  });

  // The owner decides which tools are built, so this seat only files BACKLOG
  // rows, and repeated runs cannot fill the board.
  describe('Excellence seat', () => {
    const EXCELLENCE = 'excellence-1a2b3c4d';

    beforeEach(async () => {
      h.setupMoeFolder();
      h.createEpic();
      await h.state.load();
      // The launcher's team: no role, so the id gives it.
      const team = await h.state.createTeam({ name: 'Excellence' });
      await h.state.createWorker({
        id: EXCELLENCE, type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1',
        currentTaskId: null, status: 'IDLE',
      });
      await h.state.addTeamMember(team.id, EXCELLENCE);
    });

    /** Seeds one row per status, by the given author. */
    async function seed(createdBy: Task['createdBy'], statuses: Task['status'][]): Promise<string[]> {
      const ids = statuses.map((status, i) =>
        h.createTask({ id: `task-${createdBy.toLowerCase()}-${i}`, createdBy, status, order: i + 1 }).id);
      await h.state.load();
      return ids;
    }

    const taskFiles = () => fs.readdirSync(path.join(h.moePath, 'tasks')).length;

    it('stores BACKLOG and EXCELLENCE whatever the arguments say, also after a reload', async () => {
      const { task } = await create({ title: 'Shared check', workerId: EXCELLENCE, status: 'WORKING', createdBy: 'HUMAN' });
      expect(task).toMatchObject({ status: 'BACKLOG', createdBy: 'EXCELLENCE' });
      await h.state.load();
      expect(h.state.getTask(task.id)).toMatchObject({ status: 'BACKLOG', createdBy: 'EXCELLENCE' });
    });

    it.each(['DONE', 'ARCHIVED'] as const)('refuses the fourth open task until one is %s, and writes no file', async (closed) => {
      // Open is every status except DONE and ARCHIVED, not only BACKLOG.
      const open = await seed('EXCELLENCE', ['BACKLOG', 'WORKING', 'REVIEW']);
      const err = await create({ title: 'Fourth', workerId: EXCELLENCE }).then(
        () => null,
        (e: unknown) => e as { codeName?: string; message: string },
      );
      expect(err?.codeName).toBe('NOT_ALLOWED');
      expect(err?.message).toContain('limit 3');
      for (const id of open) expect(err?.message).toContain(id);
      expect(taskFiles()).toBe(3);
      expect(h.state.tasks.size).toBe(3);

      await h.state.updateTask(open[0], { status: closed });
      expect((await create({ title: 'Fourth', workerId: EXCELLENCE })).success).toBe(true);
      expect(taskFiles()).toBe(4);
    });

    it('does not count the open tasks of other authors', async () => {
      await seed('ARCHITECT', ['BACKLOG', 'BACKLOG', 'BACKLOG']);
      expect((await create({ title: 'First', workerId: EXCELLENCE })).task.createdBy).toBe('EXCELLENCE');
    });

    it('does not limit another role while three Excellence tasks are open', async () => {
      await seed('EXCELLENCE', ['BACKLOG', 'BACKLOG', 'BACKLOG']);
      const { task } = await create({ title: 'Plan me', workerId: 'architect-1', status: 'PLANNING' });
      expect(task).toMatchObject({ status: 'PLANNING', createdBy: 'ARCHITECT' });
    });
  });

  describe('advisory guardrails (creation NEVER hard-fails)', () => {
    it('warns — does not throw — when the target column is at its WIP limit', async () => {
      h.setupMoeFolder({
        settings: {
          approvalMode: 'CONTROL', speedModeDelayMs: 2000, autoCreateBranch: true,
          branchPattern: '', commitPattern: '', agentCommand: 'claude',
          columnLimits: { PLANNING: 1 },
        } as never,
      });
      h.createEpic();
      h.createTask({ id: 'task-in-col', status: 'PLANNING' });
      await h.state.load();

      const result = await create({ title: 'Over the limit', status: 'PLANNING' });
      expect(result.success).toBe(true);
      expect(h.state.getTask(result.task.id)!.status).toBe('PLANNING');
      expect(result.warnings!.some((w) => w.includes('WIP limit of 1'))).toBe(true);
    });

    it('warns on a meta-titled row when the epic already carries a hardening row, naming the consolidation target', async () => {
      h.setupMoeFolder();
      h.createEpic();
      h.createTask({ id: 'task-harden', title: 'Epic hardening & verification gate', status: 'BACKLOG', order: 40 });
      await h.state.load();

      const result = await create({ title: 'Security evidence for R3 spinoff' });
      expect(result.success).toBe(true);
      const warning = result.warnings!.find((w) => w.includes('task-harden'));
      expect(warning).toBeDefined();
      expect(warning).toContain('Consolidate');

      // A non-meta title next to the same hardening row warns about nothing meta.
      const plain = await create({ title: 'Implement the parser' });
      expect((plain.warnings ?? []).every((w) => !w.includes('task-harden'))).toBe(true);
    });

    // REGRESSION 2026-11-06: filing the closing "Integration and hardening" row of
    // an epic whose product rows say "Evidence ..." and "... gate ..." named the
    // highest-order of those bug rows as the consolidation target, telling the
    // author to fold the epic-wide hardening pass into an unrelated bug fix.
    it('never names a product row that merely contains a meta word as the target of a new hardening row', async () => {
      h.setupMoeFolder();
      h.createEpic();
      h.createTask({ id: 'task-bug-evidence', title: 'Evidence actor_entity_id is never set', order: 32 });
      h.createTask({ id: 'task-bug-gate', title: 'High-risk action gate ignores stale memory', order: 25 });
      await h.state.load();

      const final = await create({ title: 'Integration and hardening 1/3: the lifecycle end to end' });
      expect(final.success).toBe(true);
      expect((final.warnings ?? []).some((w) => w.startsWith('Meta/hardening row detected'))).toBe(false);

      // A per-topic meta row filed afterwards folds into that closing row, not a bug row.
      const perTopic = await create({ title: 'Security audit of the parser' });
      const warning = perTopic.warnings!.find((w) => w.startsWith('Meta/hardening row detected'));
      expect(warning).toContain(final.task.id);
      expect(warning).not.toContain('task-bug-evidence');
    });

    it('with no closing row, a per-topic meta row still names the highest-order meta-titled sibling', async () => {
      h.setupMoeFolder();
      h.createEpic();
      h.createTask({ id: 'task-audit-lexer', title: 'Security audit of the lexer', order: 10 });
      await h.state.load();

      const result = await create({ title: 'Security audit of the parser' });
      expect(result.warnings!.find((w) => w.startsWith('Meta/hardening row detected'))).toContain('task-audit-lexer');
    });

    it('names the epic designated final task (finalTaskId) as the target, whatever its title or order', async () => {
      h.setupMoeFolder();
      h.createEpic({ finalTaskId: 'task-close' });
      h.createTask({ id: 'task-close', title: 'Close out the epic', order: 5 });
      h.createTask({ id: 'task-harden-old', title: 'Hardening pass on the parser', order: 50 });
      h.createTask({ id: 'task-bug-audit', title: 'Audit log keeps no retention', order: 60 });
      await h.state.load();

      const result = await create({ title: 'Verification evidence for the parser' });
      const warning = result.warnings!.find((w) => w.startsWith('Meta/hardening row detected'));
      expect(warning).toContain('task-close');
      expect(warning).not.toContain('task-harden-old');
      expect(warning).not.toContain('task-bug-audit');
    });

    it('warns past settings.taskSizing.maxTasksPerEpic (default 40) without blocking creation', async () => {
      h.setupMoeFolder({
        settings: {
          approvalMode: 'CONTROL', speedModeDelayMs: 2000, autoCreateBranch: true,
          branchPattern: '', commitPattern: '', agentCommand: 'claude',
          taskSizing: { maxTasksPerEpic: 2 },
        } as never,
      });
      h.createEpic();
      h.createTask({ id: 'task-e1', title: 'one', order: 1 });
      h.createTask({ id: 'task-e2', title: 'two', order: 2 });
      await h.state.load();

      const result = await create({ title: 'three' });
      expect(result.success).toBe(true);
      expect(result.warnings!.some((w) => w.includes('maxTasksPerEpic') && w.includes('3'))).toBe(true);

      // Under the ceiling: no such warning.
      h.cleanup(); h.init();
      h.setupMoeFolder();
      h.createEpic();
      await h.state.load();
      const under = await create({ title: 'first row' });
      expect((under.warnings ?? []).every((w) => !w.includes('maxTasksPerEpic'))).toBe(true);
    });

    it('drops unknown dependsOn ids with a warning and stores the known ones', async () => {
      h.setupMoeFolder();
      h.createEpic();
      h.createTask({ id: 'task-real11', status: 'WORKING' });
      await h.state.load();

      const result = await create({ title: 'dependent', dependsOn: ['task-real11', 'task-fake99', 'task-real11'] });
      expect(result.success).toBe(true);
      expect(h.state.getTask(result.task.id)!.dependsOn).toEqual(['task-real11']);
      expect(result.warnings!.some((w) => w.includes('task-fake99'))).toBe(true);

      // A fully-known list stores silently.
      const clean = await create({ title: 'dependent 2', dependsOn: ['task-real11'] });
      expect(h.state.getTask(clean.task.id)!.dependsOn).toEqual(['task-real11']);
    });

    it('names the dependsOn ids dropped past the 20-id cap instead of vanishing them', async () => {
      h.setupMoeFolder();
      h.createEpic();
      const ids: string[] = [];
      for (let i = 0; i < 22; i++) {
        const id = `task-c${String(i).padStart(5, '0')}`;
        h.createTask({ id, title: `prereq ${i}`, status: 'WORKING', order: i + 1 });
        ids.push(id);
      }
      await h.state.load();

      const result = await create({ title: 'wide dependent', dependsOn: ids });
      expect(result.success).toBe(true);
      expect(h.state.getTask(result.task.id)!.dependsOn).toEqual(ids.slice(0, 20));
      const capWarning = result.warnings!.find((w) => w.includes('capped at 20'));
      expect(capWarning).toBeDefined();
      expect(capWarning).toContain(ids[20]);
      expect(capWarning).toContain(ids[21]);
      expect(capWarning).toContain('moe.set_task_dependencies');
    });
  });
});
