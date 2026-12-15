import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../types/schema.js';
import { CHAT_READ_WINDOW_BYTES } from '../state/chatStore.js';
import { chatReadTool } from './chatRead.js';
import { chatSearchTool } from './chatSearch.js';
import { ToolTestHarness } from './toolTestHarness.js';

type Found = {
  channel: string; query: string; totalMatches: number; messages: ChatMessage[]; truncated: number;
  searched: { bytes: number; wholeChannel: boolean }; hint?: string;
};

// chat_read sees only the newest 1 MiB of a channel, and only as pages after a
// cursor. Seats that needed one earlier line (is a hold still open, what did
// msg-x say, who mentioned me) read the raw .moe/messages file instead.
// chat_search is that lookup: read-only, newest matches, a bigger window.
describe('moe.chat_search', () => {
  const h = new ToolTestHarness();
  let general: string;
  beforeEach(async () => {
    h.init();
    h.setupMoeFolder();
    h.createWorker({ id: 'worker-chat' });
    h.createWorker({ id: 'worker-peer' });
    await h.state.load();
    general = h.state.getChannels().find((channel) => channel.name === 'general')!.id;
  });
  afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

  const post = async (sender: string, content: string) => (await h.state.sendMessage({ channel: general, sender, content })).message;
  const search = async (args: Record<string, unknown>) =>
    await chatSearchTool(h.state).handler({ channel: '#general', ...args }, h.state) as Found;

  it('returns the newest matches, oldest first, whatever the case', async () => {
    const opened = await post('worker-peer', 'HOLD-7 opened: docker window until 10:44Z');
    await post('worker-chat', 'unrelated note');
    const closed = await post('worker-peer', 'hold-7 closed');
    const later = await post('worker-peer', 'HOLD-8 opened');

    const all = await search({ query: 'hold-' });
    expect(all.messages.map((m) => m.id)).toEqual([opened.id, closed.id, later.id]);
    expect(all).toMatchObject({ channel: general, query: 'hold-', totalMatches: 3, truncated: 0 });
    expect(all.searched).toMatchObject({ wholeChannel: true });

    const newest = await search({ query: 'HOLD-', limit: 2 });
    expect(newest.messages.map((m) => m.id)).toEqual([closed.id, later.id]);
    expect(newest.totalMatches).toBe(3);
  });

  it('matches a message id and a sender as well as the text', async () => {
    const first = await post('worker-peer', 'first');
    await post('worker-chat', 'second');
    expect((await search({ query: first.id })).messages.map((m) => m.id)).toEqual([first.id]);
    expect((await search({ query: 'WORKER-PEER' })).messages.map((m) => m.id)).toEqual([first.id]);
  });

  it('skips the feed unless includeSystem asks for it', async () => {
    const feed = await post('system', 'task-1: Task moved to REVIEW by worker-peer');
    const ended = await post('worker-peer', 'worker session ended: task=task-1 (CLI exit=0) commit=abc kind=completion paths=1 inferred=0 unattributed=0');
    const said = await post('worker-peer', 'task-1 is ready for review');
    expect((await search({ query: 'task-1' })).messages.map((m) => m.id)).toEqual([said.id]);
    expect((await search({ query: 'task-1', includeSystem: true })).messages.map((m) => m.id)).toEqual([feed.id, ended.id, said.id]);
  });

  it('is read-only: it moves no cursor and clears no unread count', async () => {
    await post('worker-peer', '@worker-chat can you take task-9?');
    const before = JSON.stringify([h.state.getWorker('worker-chat')!.chatCursors ?? {}, h.state.getUnreadSummary('worker-chat')]);
    expect((await search({ query: 'task-9', workerId: 'worker-chat' })).messages).toHaveLength(1);
    expect(JSON.stringify([h.state.getWorker('worker-chat')!.chatCursors ?? {}, h.state.getUnreadSummary('worker-chat')])).toBe(before);
    // The line is still unread for a cursor read.
    const read = await chatReadTool(h.state).handler({ workerId: 'worker-chat', channel: general }, h.state) as { messages: ChatMessage[] };
    expect(read.messages).toHaveLength(1);
  });

  it('finds a line that chat_read can no longer reach', async () => {
    const old = await post('worker-peer', 'HOLD-3 closed at 09:12Z');
    const file = path.join(h.moePath, 'messages', `${general}.jsonl`);
    const filler = JSON.stringify({ id: 'msg-filler', channel: general, sender: 'worker-peer', content: 'x'.repeat(900), mentions: [], timestamp: '2026-12-01T10:00:00.000Z' }) + '\n';
    fs.appendFileSync(file, filler.repeat(Math.ceil((CHAT_READ_WINDOW_BYTES * 1.5) / filler.length)));

    const read = await chatReadTool(h.state).handler({ channel: general, limit: 200, maxContentChars: 40 }, h.state) as { messages: ChatMessage[] };
    expect(read.messages.map((m) => m.id)).not.toContain(old.id);
    const found = await search({ query: 'HOLD-3' });
    expect(found.messages.map((m) => m.id)).toEqual([old.id]);
    expect(found.searched.wholeChannel).toBe(true);
    expect(found.searched.bytes).toBeGreaterThan(CHAT_READ_WINDOW_BYTES);
  });

  it('bounds each message and the reply, and says so', async () => {
    await post('worker-peer', `HOLD note ${'y'.repeat(3000)}`);
    const cut = await search({ query: 'hold note' });
    expect(cut.messages[0].content.length).toBeLessThanOrEqual(1000);
    expect(cut.truncated).toBe(1);
    expect(cut.hint).toMatch(/maxContentChars: 0/);
    const full = await search({ query: 'hold note', maxContentChars: 0 });
    expect(full.messages[0].content.length).toBeGreaterThan(3000);
    expect(full.truncated).toBe(0);
  });

  it('answers an empty result plainly', async () => {
    await post('worker-peer', 'nothing to see');
    expect(await search({ query: 'HOLD-99' })).toMatchObject({ totalMatches: 0, messages: [] });
  });

  it.each([
    ['no query', {}],
    ['a one-character query', { query: 'h' }],
    ['a query that is not a string', { query: 7 }],
    ['a query over 200 characters', { query: 'h'.repeat(201) }],
    ['a zero limit', { query: 'hold', limit: 0 }],
    ['a negative maxContentChars', { query: 'hold', maxContentChars: -1 }],
  ])('refuses %s', async (_label, args) => {
    await expect(search(args)).rejects.toThrow(/query|limit|maxContentChars/);
  });

  it('refuses a missing or unknown channel', async () => {
    await expect(chatSearchTool(h.state).handler({ query: 'hold' }, h.state)).rejects.toThrow(/channel/);
    await expect(search({ channel: '#nope', query: 'hold' })).rejects.toThrow(/Channel/);
  });
});
