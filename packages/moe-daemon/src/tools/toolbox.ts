/**
 * moe.toolbox: the one MCP entry point to a project's own tools. Read-only. tools/list never names a project tool, so an open
 * session reaches a newly approved one on its next call. The manifest is read on every call from the daemon's project root,
 * not from .moe/: a worktree landing never carries a .moe/ path, so a tool change there could not be reviewed and landed.
 */
import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { StateManager } from '../state/StateManager.js';
import { MAX_MANIFEST_BYTES, TOOL_ID, oneOf, parseToolboxManifest, text, type ToolboxManifest, type ToolboxTool } from '../toolbox/manifest.js';
import { assertToolTrusted, pinTool, readToolboxTrust } from '../toolbox/trust.js';
import type { Project } from '../types/schema.js';
import { MoeError, MoeErrorCode, invalidInput, invalidState } from '../util/errors.js';
import { workerHasRole } from '../util/workerRole.js';
import type { ToolDefinition } from './index.js';

const MANIFEST_FILE = 'moe-toolbox.json';
const ACTIONS = ['search', 'describe', 'run'] as const;
const MAX_QUERY = 64;
const MAX_RESULTS = 20;
// The only refusals search hides. Any other one, such as a malformed setting, must not read as an empty toolbox.
const OMITTED = ['TOOL_DISABLED', 'TOOL_NOT_APPROVED', 'TOOL_NOT_CALLABLE'];

/** The project's manifest; a project without one has no tools. Any other doubt about the file is INVALID_INPUT. */
async function readManifest(projectRoot: string): Promise<ToolboxManifest> {
  const file = path.join(projectRoot, MANIFEST_FILE);
  try {
    if (!(await lstat(file)).isFile()) throw invalidInput(MANIFEST_FILE, 'must be a regular file, not a link');
    // If the file is swapped now: no link followed, and no wait for a FIFO's writer.
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    // One read may stop short. The stream reads on to the end, or to one byte too many, which the parser refuses, and closes the handle.
    const bytes = await buffer(handle.createReadStream({ end: MAX_MANIFEST_BYTES }));
    // Decoding would turn an invalid byte into U+FFFD, which may be the text that was approved.
    if (!isUtf8(bytes)) throw invalidInput(MANIFEST_FILE, `must be UTF-8 text of at most ${MAX_MANIFEST_BYTES} bytes`);
    return parseToolboxManifest(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof MoeError) throw error;
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return { protocol: 1, tools: [] };
    // The code only: the system's message names absolute host paths.
    throw invalidInput(MANIFEST_FILE, `cannot be read (${code ?? 'unknown error'})`);
  }
}

/** Every action's gate: trusted, offered on demand, and open to the caller's role. The role rule guards the workflow, as in workerRole.ts. */
function assertCallable(state: StateManager, project: Project, manifest: ToolboxManifest, toolId: string, workerId?: string): ToolboxTool {
  const tool = assertToolTrusted(project, manifest, toolId);
  const refuse = (reason: string) => new MoeError(MoeErrorCode.NOT_ALLOWED, `Tool ${tool.id} ${reason}`, undefined, 'TOOL_NOT_CALLABLE');
  if (!tool.triggers.includes('on-demand')) throw refuse('has no on-demand trigger, so no caller can use it');
  if (tool.outcomes.includes('patch') && workerId !== undefined && !workerHasRole(state, workerId, 'worker')) {
    throw refuse('produces a patch, so among agent seats only a worker can use it');
  }
  return tool;
}

export function toolboxTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.toolbox',
    description: 'Find this project\'s own approved tools, which tools/list never names. search lists the ones you can use (at most '
      + `${MAX_RESULTS}; narrow with query), describe returns one tool's arguments, scope and limits, and run checks its approval and files, `
      + 'then refuses with TOOL_RUNNER_UNAVAILABLE: this daemon has no tool runner yet. A newly approved tool needs no restart.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS },
        query: { type: 'string', maxLength: MAX_QUERY, description: 'search only: part of a tool id, in any case' },
        tool: { type: 'string', maxLength: 64, description: 'describe and run: a tool id that search returned' },
        workerId: { type: 'string', description: 'Caller worker ID (auto-injected by proxy)' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    // Writes nothing, and run may hash 256 MiB, which must not hold the state mutex.
    blocking: true,
    handler: async (args, state) => {
      const { query = '', workerId, ...params } = (args ?? {}) as Record<string, unknown>;
      const action = oneOf('action', params.action, ACTIONS);
      if (typeof query !== 'string' || query.length > MAX_QUERY) throw invalidInput('query', `must be a string of at most ${MAX_QUERY} characters`);
      if (workerId !== undefined && typeof workerId !== 'string') throw invalidInput('workerId', 'must be a string');
      const toolId = action === 'search' ? '' : text('tool', params.tool, TOOL_ID);

      const manifest = await readManifest(state.projectPath);
      // Read after the await, so an approval reloaded meanwhile counts.
      const { project } = state;
      if (!project) throw invalidState('Project', 'not loaded', 'loaded');

      if (action === 'search') {
        readToolboxTrust(project.settings); // a malformed setting refuses even a search that has no tool to check
        const found = manifest.tools.flatMap(({ id }) => {
          try {
            return [assertCallable(state, project, manifest, id, workerId)];
          } catch (error) {
            if (error instanceof MoeError && OMITTED.includes(error.codeName)) return [];
            throw error;
          }
        }).filter(({ id }) => id.includes(query.toLowerCase()));
        return { total: found.length, tools: found.slice(0, MAX_RESULTS).map(({ id, version, outcomes }) => ({ id, version, outcomes })) };
      }

      const { id, version, identity, outcomes, arguments: parameters, scope, limits } = assertCallable(state, project, manifest, toolId, workerId);
      if (action === 'describe') return { id, version, identity, outcomes, arguments: parameters, scope, limits };
      await pinTool({ projectRoot: state.projectPath, project, manifest, toolId });
      throw new MoeError(MoeErrorCode.INVALID_STATE, `Tool ${id} ${version} (${identity}) is approved, but this daemon cannot run toolbox tools yet`,
        undefined, 'TOOL_RUNNER_UNAVAILABLE');
    },
  };
}
