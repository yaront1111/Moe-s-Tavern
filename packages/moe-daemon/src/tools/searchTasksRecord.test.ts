import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../types/schema.js';
import { searchTasksTool } from './searchTasks.js';
import { ToolTestHarness } from './toolTestHarness.js';

type Hit = { id: string; title: string; matchedIn?: string[]; snippet?: string };
type Reply = { tasks: Hit[]; totalMatches: number; scope: string };

// search_tasks read only title and description, so a seat that wanted "which
// tasks touch this file" or "where is comment-x" ran grep and jq over the raw
// .moe/tasks records. scope:"record" searches the record's own text and says
// where each task matched, so the answer is one small reply.
describe('moe.search_tasks scope: "record"', () => {
  const h = new ToolTestHarness();
  beforeEach(async () => {
    h.init();
    h.setupMoeFolder();
    h.createEpic();
    h.createTask({
      id: 'task-plan', title: 'Tighten the loader', description: 'Reject short images', status: 'WORKING',
      definitionOfDone: ['G3-LOST passes on the frozen image'],
      implementationPlan: [
        { stepId: 'step-1', description: 'Add the length check', status: 'COMPLETED', affectedFiles: ['boot/loader/src/image.rs'], note: 'kept the old error code 0x2A' },
        { stepId: 'step-2', description: 'Cover it', status: 'PENDING', affectedFiles: ['tools/g3/cases/G3-LOST.py'] },
      ],
      comments: [{ id: 'comment-abc123', author: 'governor-1', content: 'Hold this row until HOLD-12 closes', timestamp: '2026-12-01T10:00:00Z' }],
    } as Partial<Task>);
    h.createTask({ id: 'task-title', title: 'G3-LOST case cleanup', description: 'Rename fixtures', status: 'PLANNING', order: 2 } as Partial<Task>);
    h.createTask({ id: 'task-other', title: 'Docs', description: 'Write the readme', status: 'DONE', order: 3, completionSummary: 'Readme covers the loader flags' } as Partial<Task>);
    await h.state.load();
  });
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  const search = async (args: Record<string, unknown>) => await searchTasksTool(h.state).handler(args, h.state) as Reply;

  it('keeps the default search on title and description', async () => {
    const reply = await search({ query: 'image.rs' });
    expect(reply.tasks).toEqual([]);
    expect(reply.scope).toBe('summary');
    expect((await search({ query: 'g3-lost' })).tasks.map((t) => t.id)).toEqual(['task-title']);
  });

  it('finds a task by a file its plan touches, and says where', async () => {
    const reply = await search({ query: 'boot/loader/src/image.rs', scope: 'record' });
    expect(reply.tasks.map((t) => t.id)).toEqual(['task-plan']);
    expect(reply.tasks[0].matchedIn).toEqual(['implementationPlan[0].affectedFiles']);
    expect(reply.tasks[0].snippet).toContain('boot/loader/src/image.rs');
    expect(reply.scope).toBe('record');
  });

  it('ranks a title match before a match deeper in the record', async () => {
    const reply = await search({ query: 'G3-LOST', scope: 'record' });
    expect(reply.tasks.map((t) => t.id)).toEqual(['task-title', 'task-plan']);
    expect(reply.tasks[0].matchedIn).toEqual(['title']);
    expect(reply.tasks[1].matchedIn).toEqual(['definitionOfDone[0]', 'implementationPlan[1].affectedFiles']);
    expect(reply.totalMatches).toBe(2);
  });

  it.each([
    ['a comment id', 'comment-abc123', 'comments[comment-abc123]'],
    ['comment text', 'hold-12', 'comments[comment-abc123]'],
    ['a step note', '0x2a', 'implementationPlan[0].note'],
    ['a completion summary', 'loader flags', 'completionSummary'],
  ])('finds %s', async (_label, query, where) => {
    const reply = await search({ query, scope: 'record' });
    expect(reply.tasks).toHaveLength(1);
    expect(reply.tasks[0].matchedIn).toContain(where);
    expect(reply.tasks[0].snippet!.toLowerCase()).toContain(query.toLowerCase());
    expect(reply.tasks[0].snippet!.length).toBeLessThanOrEqual(200);
  });

  it('still applies the filters and the limit', async () => {
    expect((await search({ query: 'G3-LOST', scope: 'record', filters: { status: 'WORKING' } })).tasks.map((t) => t.id)).toEqual(['task-plan']);
    const limited = await search({ query: 'G3-LOST', scope: 'record', limit: 1 });
    expect(limited.tasks.map((t) => t.id)).toEqual(['task-title']);
    expect(limited.totalMatches).toBe(2);
  });

  it('refuses a scope it does not know', async () => {
    await expect(search({ query: 'x', scope: 'everything' })).rejects.toThrow(/scope/);
  });
});
