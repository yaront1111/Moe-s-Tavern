import type { ChatChannel, ChatMessage } from '../types/schema.js';
import { truncateForBudget } from './memorySettings.js';

export const DEFAULT_CHAT_CONTENT_CHARS = 1000;
export const DEFAULT_CHAT_CONTEXT_LIMIT = 0;
export const DEFAULT_CHAT_CONTEXT_CHARS = 300;
export const DEFAULT_CHAT_RESYNC_LIMIT = 20;
export const MAX_CHAT_LIMIT = 200;
export const MAX_CHAT_CONTENT_CHARS = 10_000;
/** Hard cap on one stored chat message, in UTF-8 bytes: sendMessage refuses anything larger. */
export const MAX_CHAT_MESSAGE_BYTES = 10_240;
/**
 * Ceiling on the TOTAL content a single chat response may carry.
 *
 * `maxContentChars` bounds one message; nothing bounded the response, so a
 * burst of 100 messages could exceed an MCP client's payload limit and be
 * rejected wholesale — the caller then saw nothing, retried, and got the same
 * oversized window forever. Measured live: `limit: 200, maxContentChars: 1`
 * still returned ~68KB, because per-message metadata alone is ~200 bytes.
 */
export const MAX_CHAT_RESPONSE_CHARS = 40_000;
/** Approximate serialized overhead of one message's metadata fields. */
export const CHAT_MESSAGE_OVERHEAD_CHARS = 220;

// `${workerId} left (${reason})`: state/workerLifecycle.ts deregisterWorker posts
// one into every channel the departing seat has a chat cursor in.
const PRESENCE_LEFT_LINE = /^\S+ left \([^\n]*\)$/;
// The deregistration banner when the seat released no task and dropped no
// resource claim. The text after the reason is daemon-written, so a banner that
// released tasks ("; released N task...") or dropped claims ("; dropped N ...")
// never ends in "(no tasks held)" and keeps routing.
const QUIET_DEREGISTER_BANNER = /^\u{1F50C} \S+ deregistered \([^\n]*\); \(no tasks held\)$/u;

// The reload-hold banner (state/workerLifecycle.ts beginReloadHold). A hot reload
// keeps the seat's tasks assigned for its relaunch, so it frees nothing either.
// The reason is always RELOAD_HOLD_REASON (beginReloadHold refuses any other), the
// deadline is toISOString(), and the <taskId>(<STATUS>) list ends the line, so
// appended text keeps routing. A hold that runs out is a full reload_hold_expired
// deregister, whose "released N task" banner still routes.
const RELOAD_HOLD_BANNER = /^\u{1F50C} \S+ reloading \(wrapper_restart\); holding \d+ task\(s\) for its relaunch until \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z: [^\s(),]+\([A-Z_]+\)(?:, [^\s(),]+\([A-Z_]+\))*$/u;

/**
 * A routine presence line: a seat leaving, a deregistration that freed
 * nothing, or a hot reload that holds its tasks for the relaunch. Wrapper
 * restarts produce them after almost every CLI session, and
 * they carry no decision for anyone. Total: any other input is simply false.
 */
export function isRoutinePresenceLine(content: string): boolean {
  return typeof content === 'string'
    && (PRESENCE_LEFT_LINE.test(content) || QUIET_DEREGISTER_BANNER.test(content)
      || RELOAD_HOLD_BANNER.test(content));
}

// The launchers' post-flight line (scripts/moe-agent.{sh,ps1}) for a session
// that needs nobody: a clean CLI exit whose landing committed or had nothing to
// commit (the launcher names that no-op " outcome=nothing code=
// MOE_COMMIT_NOTHING_TO_COMMIT", the usual end of a control seat in worktree
// mode). A non-zero exit, any other outcome (a refused or failed landing), held
// contested paths (" held=...") and unattributed paths (a count above 0) all
// change the text, never match, and keep routing.
const ROUTINE_SESSION_ENDED_LINE = /^(?:architect|worker|qa|governor) session ended: task=\S+ \(CLI exit=0\) commit=\S+ kind=\S+ paths=\d+ inferred=\d+ unattributed=0(?: outcome=nothing code=MOE_COMMIT_NOTHING_TO_COMMIT)?$/;

/**
 * The launchers' session-ended line for a session that ended cleanly. They
 * post one after every task-holding session, under the seat's own id, and the
 * landing it reports is already on the task (moe.record_commit). Total: any
 * other input is simply false.
 */
export function isRoutineSessionEndedLine(content: string): boolean {
  return typeof content === 'string' && ROUTINE_SESSION_ENDED_LINE.test(content);
}

/**
 * A status line that mentions nobody and pages nobody: in #general, the
 * board's activity feed (task moved, claimed, step completed, landing reports)
 * and a seat's clean session-ended line (isRoutineSessionEndedLine, written by
 * its launcher under the seat's own id); in any channel, a routine presence
 * line (isRoutinePresenceLine). The IDE shows it; agents' chat reads skip it
 * (chat_read takes includeSystem to opt back in) and it routes to no seat, so
 * it counts as no unread and wakes no chat_wait. Their tools already carry the
 * same facts, and the feed was most of what chat put into their context. A
 * line with an @mention still shows, and so does every other line in a role or
 * custom channel.
 */
export function isSystemFeedMessage(channel: ChatChannel | null | undefined, message: ChatMessage): boolean {
  if ((message.mentions ?? []).length > 0) return false;
  const general = channel?.type === 'general' || channel?.name === 'general';
  if (message.sender === 'system') return general || isRoutinePresenceLine(message.content);
  return general && isRoutineSessionEndedLine(message.content);
}

/**
 * How many chars a message will occupy in a response once `maxContentChars`
 * truncation is applied. `maxContentChars <= 0` means "no truncation".
 */
export function chatMessageResponseCost(message: ChatMessage, maxContentChars: number): number {
  const contentChars = maxContentChars > 0
    ? Math.min(message.content.length, maxContentChars)
    : message.content.length;
  return contentChars + CHAT_MESSAGE_OVERHEAD_CHARS;
}

/**
 * Cut a message list at the response-size ceiling. Returns the prefix that
 * fits plus what was left behind, so the caller can keep the undelivered tail
 * unread instead of advancing a cursor past it. Always yields at least one
 * message — a single oversized message must still be deliverable, or the
 * caller would spin on it forever.
 */
export function capChatMessagesToResponseBudget<T extends ChatMessage>(
  messages: T[],
  maxContentChars: number,
  budget: number = MAX_CHAT_RESPONSE_CHARS
): { delivered: T[]; dropped: T[] } {
  let used = 0;
  for (let i = 0; i < messages.length; i++) {
    used += chatMessageResponseCost(messages[i], maxContentChars);
    if (used > budget && i > 0) {
      return { delivered: messages.slice(0, i), dropped: messages.slice(i) };
    }
  }
  return { delivered: messages, dropped: [] };
}

export type ChatMessageView = ChatMessage & {
  contentTruncated?: boolean;
  contentOriginalLength?: number;
};

export function truncateChatMessage(message: ChatMessage, maxContentChars: number): ChatMessageView {
  if (maxContentChars <= 0 || message.content.length <= maxContentChars) {
    return message;
  }

  const truncated = truncateForBudget(message.content, maxContentChars);
  return {
    ...message,
    content: truncated.text,
    contentTruncated: truncated.truncated,
    contentOriginalLength: message.content.length,
  };
}

export function truncateChatMessages(messages: ChatMessage[], maxContentChars: number): ChatMessageView[] {
  return messages.map((message) => truncateChatMessage(message, maxContentChars));
}

export function countTruncatedMessages(messages: ChatMessageView[]): number {
  return messages.filter((message) => message.contentTruncated).length;
}
