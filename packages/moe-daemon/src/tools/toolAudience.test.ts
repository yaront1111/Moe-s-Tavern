import { describe, it, expect } from 'vitest';
import { excellenceMayCall, getTools, toolsForRole, TOOL_AUDIENCE } from './index.js';
import type { StateManager } from '../state/StateManager.js';

describe('TOOL_AUDIENCE', () => {
  const tools = getTools({} as StateManager);

  it('lists exactly the agent-facing tools for Excellence', () => {
    expect(toolsForRole(tools, 'excellence').map((tool) => tool.name).sort()).toEqual([
      'moe.chat_channels',
      'moe.chat_read',
      'moe.chat_search',
      'moe.chat_send',
      'moe.create_epic',
      'moe.create_task',
      'moe.get_activity_log',
      'moe.get_context',
      'moe.get_handoff_history',
      'moe.list_metrics',
      'moe.list_tasks',
      'moe.propose_rail',
      'moe.search_tasks',
      'moe.toolbox',
    ]);
  });

  it('hides tools without an audience row only from Excellence', () => {
    const unlisted = [{ name: 'moe.test_tool' }];
    expect(toolsForRole(unlisted, 'excellence')).toEqual([]);
    for (const role of ['architect', 'worker', 'qa', 'governor', null] as const) {
      expect(toolsForRole(unlisted, role)).toEqual(unlisted);
    }
  });

  it('does not let Excellence call a tool without an audience row', () => {
    expect(excellenceMayCall('moe.test_tool')).toBe(false);
  });

  it('names exactly the registered tools, so a new tool gets an explicit audience', () => {
    expect(Object.keys(TOOL_AUDIENCE).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it('keeps each role\'s core loop listed and hides wrapper-only tools from everyone', () => {
    const names = (role: 'architect' | 'worker' | 'qa' | 'governor') =>
      new Set(toolsForRole(tools, role).map((t) => t.name));
    expect(names('architect')).toContain('moe.submit_plan');
    expect(names('worker')).toContain('moe.complete_task');
    expect(names('qa')).toContain('moe.qa_reject');
    expect(names('governor')).toContain('moe.submit_plan_critique');
    for (const role of ['architect', 'worker', 'qa', 'governor'] as const) {
      expect(names(role)).not.toContain('moe.heartbeat');
      expect(names(role)).not.toContain('moe.lease_account');
      expect(names(role)).not.toContain('moe.report_account_usage');
      expect(names(role)).toContain('moe.get_context');
      expect(names(role)).toContain('moe.chat_send');
    }
    expect(toolsForRole(tools, null)).toHaveLength(tools.length);
  });
});
