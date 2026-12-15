import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../types/schema.js';
import { McpAdapter } from '../server/McpAdapter.js';
import { getContextTool } from './getContext.js';
import { listTasksTool } from './listTasks.js';
import { searchTasksTool } from './searchTasks.js';
import { ToolTestHarness } from './toolTestHarness.js';

type Reply = Record<string, any>;

const A = 'task-1a2b3c4d00000000000000000000aaaa';
const B = 'task-1a2b3c4d99999999999999999999bbbb';
const C = 'task-feedc0de00000000000000000000cccc';
const LONG = 'y'.repeat(3000);

// In one measured week seats opened the raw .moe/tasks records about 9,300
// times, in two sessions of three. They never wrote one. They read them
// because no tool answered three questions: which task is "task-1a2b3c4d"
// (chat and titles carry short ids, every tool wanted the full one), what does
// one comment say in full, and what is the state of these few tasks.
describe('board lookups that replace raw .moe/tasks reads', () => {
  const h = new ToolTestHarness();
  beforeEach(async () => {
    h.init();
    vi.stubEnv('MOE_TASK_ID', '');
    vi.stubEnv('MOE_WORKER_ID', '');
    h.setupMoeFolder();
    h.createEpic();
    h.createTask({
      id: A, title: 'Row A', status: 'WORKING', order: 1,
      comments: [
        { id: 'comment-0001aaaa', author: 'governor-1', content: `ruling ${LONG}`, timestamp: '2026-12-01T10:00:00Z' },
        ...Array.from({ length: 12 }, (_, i) => ({
          id: `comment-fill${String(i).padStart(4, '0')}`, author: 'worker-1', content: `note ${i}`, timestamp: `2026-12-02T10:${String(i).padStart(2, '0')}:00Z`,
        })),
        { id: 'comment-0002bbbb', author: 'qa-1', content: 'newest', timestamp: '2026-12-03T10:00:00Z' },
      ],
    } as Partial<Task>);
    h.createTask({ id: B, title: 'Row B', status: 'PLANNING', order: 2 } as Partial<Task>);
    h.createTask({ id: C, title: 'Row C', status: 'ARCHIVED', order: 3 } as Partial<Task>);
    h.createTask({ id: 'task-9', title: 'Row nine', status: 'REVIEW', order: 4 } as Partial<Task>);
    await h.state.load();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); h.cleanup(); });

  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await new McpAdapter(h.state).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as Reply;
    return response.error ? { error: response.error as { message: string; data?: { codeName?: string } } } : JSON.parse(response.result.content[0].text) as Reply;
  };

  describe('a short task id', () => {
    it('reads the one task whose id starts with it', async () => {
      for (const taskId of ['task-feedc0de', 'feedc0de', 'task-feedc0de0000']) {
        const reply = await call('moe.get_context', { taskId, sections: ['task.title'] });
        expect(reply.task, taskId).toEqual({ id: C, title: 'Row C' });
      }
    });

    it.each(['moe.get_activity_log', 'moe.get_handoff_history', 'moe.get_commit_scope', 'moe.check_approval'])('is taken by the read tool %s', async (name) => {
      const short = await call(name, { taskId: 'task-feedc0de' });
      expect(short.error?.data?.codeName).not.toBe('TASK_NOT_FOUND');
      expect(short).toEqual(await call(name, { taskId: C }));
    });

    // Seats send a short id with stand-in text to try a call, and count on the
    // refusal: 15 such calls in three measured weeks carried "probe",
    // "placeholder" or "x", and 12 of them named a real row. A write that
    // resolved the prefix would land that text there, and a comment cannot be
    // deleted.
    it.each([
      ['moe.add_comment', { content: 'probe', workerId: 'governor-1' }],
      ['moe.set_task_status', { status: 'PLANNING', reason: 'probe' }],
      ['moe.archive_task', {}],
      ['moe.delete_task', {}],
    ])('is still refused by %s, which changes a task, and the refusal names the full id', async (name, args) => {
      const before = JSON.stringify(h.state.getTask(C));
      const reply = await call(name, { taskId: 'task-feedc0de', ...args });
      expect(reply.error.data.codeName).toBe('TASK_NOT_FOUND');
      expect(reply.error.message).toContain(`The full id is ${C}`);
      expect(JSON.stringify(h.state.getTask(C))).toBe(before);
    });

    it('names every match when a write uses a short id that two tasks share', async () => {
      const reply = await call('moe.add_comment', { taskId: 'task-1a2b3c4d', content: 'probe', workerId: 'governor-1' });
      expect(reply.error.data.codeName).toBe('TASK_NOT_FOUND');
      expect(reply.error.message).toContain(A);
      expect(reply.error.message).toContain(B);
      expect(h.state.getTask(B)!.comments).toEqual([]);
    });

    it('adds nothing to a refusal when no task starts with the id', async () => {
      for (const taskId of ['task-00000000', 'task-feedc0de00000000000000000000000', 'task-not-hex']) {
        const reply = await call('moe.add_comment', { taskId, content: 'probe', workerId: 'governor-1' });
        expect(reply.error.message, taskId).toBe(`[TASK_NOT_FOUND] Task not found: ${taskId}`);
      }
    });

    it('refuses a read by a short id that two tasks share, and names them', async () => {
      const reply = await call('moe.get_context', { taskId: 'task-1a2b3c4d', sections: ['task.title'] });
      expect(reply.error.message).toContain(A);
      expect(reply.error.message).toContain(B);
      expect(reply.error.data.codeName).toBe('INVALID_INPUT');
      expect((await call('moe.get_context', { taskId: 'task-1a2b3c4d0', sections: ['task.title'] })).task.id).toBe(A);
    });

    it.each(['task-1a2b3c4', 'task-00000000', 'task-1A2B3C4D0', 'task-feedc0de-x'])('leaves %s as not found', async (taskId) => {
      const reply = await call('moe.get_context', { taskId, sections: ['task.title'] });
      expect(reply.error.data.codeName).toBe('TASK_NOT_FOUND');
    });

    it('never touches an exact id', async () => {
      expect((await call('moe.get_context', { taskId: 'task-9', sections: ['task.title'] })).task.title).toBe('Row nine');
      expect((await call('moe.get_context', { taskId: A, sections: ['task.title'] })).task.id).toBe(A);
      expect((await call('moe.add_comment', { taskId: C, content: 'final text', workerId: 'governor-1' })).error).toBeUndefined();
      expect(h.state.getTask(C)!.comments.map((c) => c.content)).toEqual(['final text']);
    });
  });

  describe('moe.get_context commentIds', () => {
    const read = async (args: Record<string, unknown>) => await getContextTool(h.state).handler({ taskId: A, ...args }, h.state) as Reply;

    it('returns the named comments in full, however old, and nothing else', async () => {
      const reply = await read({ commentIds: ['comment-0001aaaa'] });
      expect(Object.keys(reply).sort()).toEqual(['sections', 'task']);
      expect(reply.sections).toEqual(['task.comments']);
      expect(reply.task.id).toBe(A);
      expect(reply.task.comments).toHaveLength(1);
      expect(reply.task.comments[0].content).toBe(`ruling ${LONG}`);
      expect(reply.task.commentSummary).toMatchObject({ total: 14, returned: 1, omitted: 13, truncated: 0 });
    });

    it('takes the start of an id, and reports the ones it did not find', async () => {
      const reply = await read({ commentIds: ['comment-0002', 'comment-nope'] });
      expect(reply.task.comments.map((c: Reply) => c.id)).toEqual(['comment-0002bbbb']);
      expect(reply.task.commentSummary.idsMissing).toEqual(['comment-nope']);
    });

    it('still cuts the text when commentsMaxChars is given, and joins other sections', async () => {
      const reply = await read({ commentIds: ['comment-0001aaaa'], commentsMaxChars: 100, sections: ['task.title'] });
      expect(reply.task.title).toBe('Row A');
      expect(reply.task.comments[0].content.length).toBeLessThan(200);
      expect(reply.task.commentSummary.truncated).toBe(1);
      expect(reply.sections).toEqual(['task.title', 'task.comments']);
    });

    it('leaves the default read of the newest comments as it was', async () => {
      const reply = await read({ sections: ['task.comments'] });
      expect(reply.task.comments.at(-1).id).toBe('comment-0002bbbb');
      expect(reply.task.commentSummary.total).toBe(14);
      expect(reply.task.commentSummary.idsMissing).toBeUndefined();
    });

    it.each([[[]], ['comment-1'], [['']], [[7]], [Array.from({ length: 21 }, (_, i) => `comment-${i}`)]])('refuses commentIds %j', async (commentIds) => {
      await expect(read({ commentIds })).rejects.toThrow(/commentIds/);
    });

    it('is not a status poll', async () => {
      await expect(read({ commentIds: ['comment-0001aaaa'], view: 'status' })).rejects.toThrow(/view/);
    });
  });

  describe('moe.list_tasks ids', () => {
    const list = async (args: Record<string, unknown>) => await listTasksTool(h.state).handler(args, h.state) as Reply;

    it('returns the state of the named tasks in one call, by full or short id', async () => {
      const reply = await list({ ids: ['task-9', 'task-feedc0de', A] });
      expect(reply.tasks.map((t: Reply) => [t.id, t.status])).toEqual([[A, 'WORKING'], [C, 'ARCHIVED'], ['task-9', 'REVIEW']]);
      expect(reply.idsMissing).toBeUndefined();
      expect(reply.pagination.total).toBe(3);
    });

    it('reports the ids that name no task', async () => {
      const reply = await list({ ids: ['task-00000000', B] });
      expect(reply.tasks.map((t: Reply) => t.id)).toEqual([B]);
      expect(reply.idsMissing).toEqual(['task-00000000']);
    });

    it('refuses a short id that two tasks share', async () => {
      await expect(list({ ids: ['task-1a2b3c4d'] })).rejects.toThrow(/matches 2 tasks/);
    });

    it.each([[[]], ['task-9'], [[3]], [Array.from({ length: 51 }, (_, i) => `task-${i}`)]])('refuses ids %j', async (ids) => {
      await expect(list({ ids })).rejects.toThrow(/ids/);
    });

    it('lists as before without ids', async () => {
      const reply = await list({});
      expect(reply.tasks.map((t: Reply) => t.id)).toEqual([A, B, 'task-9']);
    });
  });

  describe('moe.search_tasks filters.statuses', () => {
    const search = async (args: Record<string, unknown>) => await searchTasksTool(h.state).handler(args, h.state) as Reply;

    it('takes several statuses, so "the open rows" is one search', async () => {
      const reply = await search({ query: 'row', filters: { statuses: ['WORKING', 'PLANNING'] } });
      expect(reply.tasks.map((t: Reply) => t.id).sort()).toEqual([A, B]);
    });

    it('still takes one status, and shows ARCHIVED rows when asked for them', async () => {
      expect((await search({ query: 'row', filters: { status: 'REVIEW' } })).tasks.map((t: Reply) => t.id)).toEqual(['task-9']);
      expect((await search({ query: 'row', filters: { statuses: ['ARCHIVED', 'REVIEW'] } })).tasks.map((t: Reply) => t.id).sort()).toEqual(['task-9', C].sort());
      expect((await search({ query: 'row' })).tasks.map((t: Reply) => t.id).sort()).toEqual([A, B, 'task-9'].sort());
    });

    it.each([[7], [[]], [['WORKING', 7]]])('refuses filters.statuses %j', async (statuses) => {
      await expect(search({ query: 'row', filters: { statuses } })).rejects.toThrow(/filters\.statuses/);
    });
  });
});
