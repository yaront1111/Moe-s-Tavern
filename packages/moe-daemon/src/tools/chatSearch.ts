import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import { searchMessages } from '../state/chatStore.js';
import { invalidInput, missingRequired, notFound } from '../util/errors.js';
import {
  capChatMessagesToResponseBudget,
  countTruncatedMessages,
  DEFAULT_CHAT_CONTENT_CHARS,
  MAX_CHAT_CONTENT_CHARS,
  truncateChatMessages,
} from '../util/chatPayload.js';

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MIN_QUERY_CHARS = 2;
const MAX_QUERY_CHARS = 200;

export function chatSearchTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.chat_search',
    description: 'Find messages in one channel by text: the newest messages whose id, sender or content contains the query (case ignored), oldest first. '
      + 'Read-only: it moves no cursor and clears no unread count, so use it for a lookup (is a hold still open, what did msg-x say, who mentioned a task) and moe.chat_read to catch up. '
      + 'It searches further back than moe.chat_read can page. Do not read .moe/messages files for this. '
      + 'Skips the status feed unless includeSystem is true.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel id, or name in either "general" or "#general" form' },
        query: { type: 'string', description: `Text to find, ${MIN_QUERY_CHARS} to ${MAX_QUERY_CHARS} characters, case ignored. Matched against each message's id, sender and content.` },
        limit: { type: 'number', description: `Newest matches to return (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}); totalMatches counts them all` },
        maxContentChars: { type: 'number', description: 'Max chars per message content in the response (default 1000, 0 = full content)' },
        includeSystem: { type: 'boolean', description: 'Also search the status feed (daemon status lines and clean session-ended lines in #general). Default false.' },
        workerId: { type: 'string', description: 'Caller worker ID (auto-injected by proxy); the search reads and writes nothing for it' }
      },
      required: ['channel', 'query'],
      additionalProperties: false
    },
    handler: async (args, state) => {
      const params = (args || {}) as {
        channel?: unknown; query?: unknown; limit?: unknown; maxContentChars?: unknown; includeSystem?: unknown;
      };
      if (params.channel === undefined || params.channel === '') throw missingRequired('channel');
      if (typeof params.channel !== 'string') throw invalidInput('channel', 'must be a string');
      if (typeof params.query !== 'string' || params.query.trim().length < MIN_QUERY_CHARS || params.query.length > MAX_QUERY_CHARS) {
        throw invalidInput('query', `must be ${MIN_QUERY_CHARS} to ${MAX_QUERY_CHARS} characters of text`);
      }
      if (params.limit !== undefined && (typeof params.limit !== 'number' || !Number.isFinite(params.limit) || params.limit < 1)) {
        throw invalidInput('limit', 'must be a positive number');
      }
      if (params.maxContentChars !== undefined
        && (typeof params.maxContentChars !== 'number' || !Number.isFinite(params.maxContentChars) || params.maxContentChars < 0)) {
        throw invalidInput('maxContentChars', 'must be a non-negative finite number');
      }
      const channel = state.resolveChannelRef(params.channel);
      if (!channel) throw notFound('Channel', params.channel);

      const limit = Math.min(Math.floor((params.limit as number | undefined) ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT);
      const maxContentChars = params.maxContentChars !== undefined
        ? Math.min(Math.floor(params.maxContentChars as number), MAX_CHAT_CONTENT_CHARS)
        : DEFAULT_CHAT_CONTENT_CHARS;
      const query = params.query.trim();

      const found = searchMessages(state, channel.id, { query, limit, hideSystemFeed: params.includeSystem !== true });
      // Bound the reply as chat_resync does: keep the NEWEST matches that fit.
      const kept = capChatMessagesToResponseBudget([...found.messages].reverse(), maxContentChars).delivered.reverse();
      const messages = truncateChatMessages(kept, maxContentChars);
      const truncated = countTruncatedMessages(messages);
      return {
        channel: channel.id,
        query,
        totalMatches: found.totalMatches,
        messages,
        truncated,
        searched: { bytes: found.searchedBytes, wholeChannel: found.wholeChannel },
        ...(truncated > 0 ? { hint: 'Long messages are cut. Search again with maxContentChars: 0 and a narrower query for the full text.' } : {}),
        ...(!found.wholeChannel && found.totalMatches === 0
          ? { note: 'No match in the newest part of this channel; older messages were not searched.' } : {}),
      };
    }
  };
}
