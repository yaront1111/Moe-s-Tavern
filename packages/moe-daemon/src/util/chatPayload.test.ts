import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '../types/schema.js';
import {
  CHAT_MESSAGE_OVERHEAD_CHARS,
  MAX_CHAT_RESPONSE_CHARS,
  capChatMessagesToResponseBudget,
  chatMessageResponseCost,
  isRoutinePresenceLine,
  isRoutineSessionEndedLine,
} from './chatPayload.js';

function msg(id: string, contentChars: number): ChatMessage {
  return {
    id,
    channel: 'chan-1',
    sender: 'worker-a',
    content: 'x'.repeat(contentChars),
    replyTo: null,
    mentions: [],
    timestamp: '2026-09-02T00:00:00.000Z',
  } as ChatMessage;
}

describe('chat response budget', () => {
  it('counts truncated content, not raw content, toward the cost', () => {
    const big = msg('m1', 10_000);
    // maxContentChars caps what actually ships, so the cost follows it.
    expect(chatMessageResponseCost(big, 100)).toBe(100 + CHAT_MESSAGE_OVERHEAD_CHARS);
    // 0 means "no truncation" — the whole body ships and is charged.
    expect(chatMessageResponseCost(big, 0)).toBe(10_000 + CHAT_MESSAGE_OVERHEAD_CHARS);
  });

  it('cuts a message list at the response ceiling and reports the remainder', () => {
    // 60 messages of 1000 chars each = ~73KB, comfortably over the ceiling.
    const messages = Array.from({ length: 60 }, (_, i) => msg(`m${i}`, 1000));

    const { delivered, dropped } = capChatMessagesToResponseBudget(messages, 0);

    expect(delivered.length).toBeGreaterThan(0);
    expect(dropped.length).toBeGreaterThan(0);
    expect(delivered.length + dropped.length).toBe(60);
    // Nothing is lost: the cut is a partition, and it keeps the OLDEST first so
    // repeated calls walk the backlog forward.
    expect(delivered[0].id).toBe('m0');
    expect(dropped[0].id).toBe(`m${delivered.length}`);

    const shipped = delivered.reduce((n, m) => n + chatMessageResponseCost(m, 0), 0);
    expect(shipped).toBeLessThanOrEqual(MAX_CHAT_RESPONSE_CHARS);
  });

  it('always delivers at least one message, even if it alone exceeds the ceiling', () => {
    // Otherwise a single oversized message wedges the caller forever: the
    // response is refused, the cursor never advances, and every retry re-reads
    // exactly the same message.
    const huge = msg('huge', MAX_CHAT_RESPONSE_CHARS * 3);

    const { delivered, dropped } = capChatMessagesToResponseBudget([huge], 0);

    expect(delivered).toHaveLength(1);
    expect(dropped).toHaveLength(0);
  });

  it('fits more messages when the caller asks for less content per message', () => {
    const messages = Array.from({ length: 60 }, (_, i) => msg(`m${i}`, 2000));

    const verbose = capChatMessagesToResponseBudget(messages, 0).delivered.length;
    const terse = capChatMessagesToResponseBudget(messages, 200).delivered.length;

    expect(terse).toBeGreaterThan(verbose);
  });
});

describe('isRoutineSessionEndedLine', () => {
  const clean = 'architect session ended: task=task-abc (CLI exit=0) commit=none kind=checkpoint paths=0 inferred=0 unattributed=0';
  it('accepts the launchers\' line for a clean session, for every role', () => {
    for (const role of ['architect', 'worker', 'qa', 'governor']) {
      expect(isRoutineSessionEndedLine(clean.replace('architect', role))).toBe(true);
    }
    expect(isRoutineSessionEndedLine(clean.replace('commit=none kind=checkpoint paths=0', `commit=${'a'.repeat(40)} kind=completion paths=12`))).toBe(true);
  });
  it('accepts the nothing-to-commit no-op, and no other outcome', () => {
    expect(isRoutineSessionEndedLine(`${clean} outcome=nothing code=MOE_COMMIT_NOTHING_TO_COMMIT`)).toBe(true);
    for (const suffix of [
      ' outcome=nothing code=MOE_CHECKPOINT_SKIPPED_LAUNCH_FAILURE_BOARD_ONLY', ' outcome=refused code=MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE',
      ' outcome=failed code=MOE_COMMIT_FAILED', ' outcome=nothing code=MOE_COMMIT_NOTHING_TO_COMMIT held=a.ts(task-1)',
      ' outcome=nothing', ' outcome=nothing code=MOE_COMMIT_NOTHING_TO_COMMIT_X',
    ]) expect(isRoutineSessionEndedLine(clean + suffix), suffix).toBe(false);
  });
  it('refuses every line that carries more than that', () => {
    for (const line of [
      clean.replace('exit=0', 'exit=137'), `${clean} outcome=refused code=MOE_COMMIT_FAILED`, `${clean} held=a.ts(task-1)`,
      clean.replace('unattributed=0', 'unattributed=1'), `${clean}\nsecond line`, ` ${clean}`, clean.replace('architect', 'human'),
      clean.replace('task=task-abc', 'task='), 'worker session ended',
    ]) expect(isRoutineSessionEndedLine(line), line).toBe(false);
  });
  it('is total: non-strings are false and a long non-matching line stays fast', () => {
    expect(isRoutineSessionEndedLine(undefined as unknown as string)).toBe(false);
    const startedAt = Date.now();
    expect(isRoutineSessionEndedLine(`worker session ended: task=${'a '.repeat(20000)}`)).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

describe('isRoutinePresenceLine', () => {
  it.each([
    'worker-1 left (wrapper_restart)',
    'worker-1 left ()',
    '🔌 worker-1 deregistered (wrapper_restart); (no tasks held)',
    '🔌 worker-1 deregistered (a (nested) reason); (no tasks held)',
  ])('matches the routine line %j', (content) => {
    expect(isRoutinePresenceLine(content)).toBe(true);
  });

  it.each([
    '🔌 worker-1 deregistered (terminal_closed); released 1 task: task-1→WORKING',
    '🔌 worker-1 deregistered (terminal_closed); (no tasks held); dropped 1 resource claim: slot lease (task-1)',
    'worker-1 left (bye) again',
    'worker-1 left (bye)\n@worker-2 wake up',
    '🚧 worker-1 blocked on task-1: proxy down',
    '',
  ])('does not match the actionable or odd line %j', (content) => {
    expect(isRoutinePresenceLine(content)).toBe(false);
  });

  it('is total: non-strings are false and a long non-matching line stays fast', () => {
    expect(isRoutinePresenceLine(undefined as unknown as string)).toBe(false);
    expect(isRoutinePresenceLine(null as unknown as string)).toBe(false);
    expect(isRoutinePresenceLine(42 as unknown as string)).toBe(false);
    const startedAt = Date.now();
    expect(isRoutinePresenceLine(`x left (${' ('.repeat(5000)}`)).toBe(false);
    expect(isRoutinePresenceLine(`🔌 ${'a '.repeat(5000)}`)).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});
