import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import { leaseAccount } from '../state/accountStore.js';
import { invalidInput } from '../util/errors.js';

/**
 * Wrapper-only: pick the subscription account a seat's next host
 * launch runs under (state/accountStore.ts). The wrapper starts the CLI with
 * the returned configDir as CLAUDE_CONFIG_DIR or CODEX_HOME. Hidden from agents
 * (TOOL_AUDIENCE 'wrapper').
 */
export function leaseAccountTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.lease_account',
    description: 'Wrapper-only. Lease a signed-in account for the requested provider. Launch with configDir as CLAUDE_CONFIG_DIR or CODEX_HOME. With rotation enabled and a null accountId, wait and retry.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['claude', 'codex'], description: 'Defaults to claude for older launchers.' },
        workerId: { type: 'string', description: 'The launching seat (MOE_WORKER_ID).' },
      },
      required: ['workerId'],
      additionalProperties: false,
    },
    handler: async (args, state) => {
      const params = (args || {}) as { workerId?: unknown; provider?: unknown };
      if (typeof params.workerId !== 'string' || !params.workerId.trim()) {
        throw invalidInput('workerId', 'is required');
      }
      if (params.provider !== undefined && params.provider !== 'claude' && params.provider !== 'codex') {
        throw invalidInput('provider', 'must be claude or codex');
      }
      return leaseAccount(state, params.workerId, Date.now(), params.provider);
    },
  };
}
