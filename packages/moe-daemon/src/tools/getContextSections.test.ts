import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../types/schema.js';
import { getContextTool } from './getContext.js';
import { ToolTestHarness } from './toolTestHarness.js';

type Reply = Record<string, any>;

describe('moe.get_context sections and the single rails copy', () => {
  const h = new ToolTestHarness();
  beforeEach(() => {
    h.init();
    vi.stubEnv('MOE_TASK_ID', '');
    vi.stubEnv('MOE_WORKER_ID', '');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); h.cleanup(); });

  const longComment = 'x'.repeat(3000);

  async function load(overrides: Partial<Task> = {}) {
    h.setupMoeFolder();
    h.createEpic({ epicRails: ['Preserve the epic contract'], architectureNotes: 'Keep the shared service.' });
    h.createWorker({ id: 'worker-sections', currentTaskId: 'task-1' });
    h.createWorker({ id: 'qa-sections' });
    h.createTask({
      status: 'WORKING', assignedWorkerId: 'worker-sections', taskRails: ['Preserve task assertions'],
      implementationPlan: [{ stepId: 'step-1', description: 'Implement the approved behavior', status: 'PENDING' }],
      comments: [
        { id: 'c1', author: 'human', content: 'first', timestamp: '2026-12-01T10:00:00Z' },
        { id: 'c2', author: 'governor-1', content: longComment, timestamp: '2026-12-01T11:00:00Z' },
      ],
      ...overrides,
    });
    await h.state.load();
  }

  async function read(args: Record<string, unknown> = {}) {
    return await getContextTool(h.state).handler({ taskId: 'task-1', workerId: 'worker-sections', ...args }, h.state) as Reply;
  }

  it('serves the epic rails once, under allRails', async () => {
    await load();
    const full = await read();
    expect(full.allRails.epic).toEqual(['Preserve the epic contract']);
    expect(full.epic).not.toHaveProperty('epicRails');
    expect(full.epic.architectureNotes).toBe('Keep the shared service.');
    expect(JSON.stringify(full).split('Preserve the epic contract')).toHaveLength(2);
    expect(full.packetManifest.sections.find((s: Reply) => s.path === 'allRails')).toMatchObject({ mandatory: true, status: 'served' });
  });

  it('returns only the named sections, on the packet\'s own paths', async () => {
    await load();
    const reply = await read({ sections: ['task.comments'], commentsMaxChars: 0 });
    expect(Object.keys(reply).sort()).toEqual(['sections', 'task']);
    expect(reply.sections).toEqual(['task.comments']);
    expect(Object.keys(reply.task).sort()).toEqual(['commentSummary', 'comments', 'id']);
    expect(reply.task.id).toBe('task-1');
    expect(reply.task.comments.map((c: Reply) => c.content)).toEqual(['first', longComment]);
    expect(reply.task.commentSummary).toMatchObject({ total: 2, returned: 2, truncated: 0 });
    const full = await read({ commentsMaxChars: 0 });
    expect(JSON.stringify(reply).length).toBeLessThan(JSON.stringify(full).length / 2);
  });

  it('serves top-level and nested names together without touching the stored packet', async () => {
    await load();
    const reply = await read({ sections: ['allRails', 'task.implementationPlan', 'epic.architectureNotes'] });
    expect(reply.allRails).toEqual({ global: [], epic: ['Preserve the epic contract'], task: ['Preserve task assertions'] });
    expect(reply.task).toEqual({ id: 'task-1', implementationPlan: expect.any(Array) });
    expect(reply.epic).toEqual({ id: expect.any(String), architectureNotes: 'Keep the shared service.' });
    expect(reply).not.toHaveProperty('project');
    expect(reply).not.toHaveProperty('packetManifest');
    expect(reply).not.toHaveProperty('servedContext');
  });

  it('is not the context read: it stamps no contextFetchedBy and records no receipt', async () => {
    await load();
    await read({ sections: ['task.comments'], sessionId: 'worker-sections@2026-12-01T10:00:00Z' });
    expect(h.state.getTask('task-1')!.contextFetchedBy ?? []).not.toContain('worker-sections');
    await read();
    expect(h.state.getTask('task-1')!.contextFetchedBy).toContain('worker-sections');
  });

  it('names what it cannot serve, and keeps the role trim unless view is full', async () => {
    await load({ planningNotes: { risks: 'none' } } as Partial<Task>);
    const reply = await read({ sections: ['nope', 'task.nope', 'task.comments'] });
    expect(reply.sectionsMissing).toEqual(['nope', 'task.nope']);
    expect(reply.task.comments).toHaveLength(2);
    const qa = await read({ workerId: 'qa-sections', sections: ['planningNotes'] });
    expect(qa.sectionsMissing).toEqual(['planningNotes']);
    const qaFull = await read({ workerId: 'qa-sections', view: 'full', sections: ['planningNotes'] });
    expect(qaFull.planningNotes).toEqual({ risks: 'none' });
    expect(qaFull).not.toHaveProperty('sectionsMissing');
  });

  it.each([
    ['an empty list', []],
    ['a non-array', 'task.comments'],
    ['a non-string entry', [7]],
    ['a three-part name', ['task.comments.content']],
    ['a blank name', ['']],
    ['more than 16 names', Array.from({ length: 17 }, (_, i) => `s${i}`)],
  ])('refuses %s', async (_label, sections) => {
    await load();
    await expect(read({ sections })).rejects.toThrow(/sections/);
  });

  it('refuses sections on a status poll', async () => {
    await load();
    await expect(read({ view: 'status', sections: ['task.comments'] })).rejects.toThrow(/sections/);
  });
});
