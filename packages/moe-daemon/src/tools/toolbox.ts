/**
 * moe.toolbox: the one MCP entry point to a project's own tools. tools/list never names a project tool, so an open
 * session reaches a newly approved one on its next call. Discovery and run read the manifest from the daemon's project root,
 * not from .moe/: a worktree landing never carries a .moe/ path, so a tool change there could not be reviewed and landed.
 *
 * The manifest's shared commands are only listed: any caller finds and describes one, starts it in its own shell with
 * moe-tool, and reads its saved results. run refuses a command before anything is pinned, recorded or started.
 */
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import type { StateManager } from '../state/StateManager.js';
import { readCommandResults, readRegularFile, type CommandResult } from '../toolbox/commandResults.js';
import { createToolExecutor } from '../toolbox/host.js';
import { readToolInvocation, runToolInvocation } from '../toolbox/invocation.js';
import { MAX_MANIFEST_BYTES, TOOL_ID, oneOf, parseToolboxManifest, text, type ToolboxCommand, type ToolboxManifest, type ToolboxTool } from '../toolbox/manifest.js';
import { assertToolTrusted, pinTool, readToolboxTrust } from '../toolbox/trust.js';
import type { Project } from '../types/schema.js';
import { MoeError, MoeErrorCode, invalidInput, invalidState } from '../util/errors.js';
import { workerHasRole } from '../util/workerRole.js';
import type { ToolDefinition } from './index.js';

export const MANIFEST_FILE = 'moe-toolbox.json';
const ACTIONS = ['search', 'describe', 'run', 'result'] as const;
const MAX_QUERY = 64;
const MAX_RESULTS = 20;
const MAX_SEARCH_TEXT = 500;
const SAVED_RESULTS = 5;
// The only refusals search hides. Any other one, such as a malformed setting, must not read as an empty toolbox.
const OMITTED = ['TOOL_DISABLED', 'TOOL_NOT_APPROVED', 'TOOL_NOT_CALLABLE'];

/** The project's manifest; a project without one has no tools. Any other doubt about the file is INVALID_INPUT. */
export async function readManifest(projectRoot: string): Promise<ToolboxManifest> {
  const file = path.join(projectRoot, MANIFEST_FILE);
  try {
    const bytes = await readRegularFile(file, MAX_MANIFEST_BYTES); // the parser refuses one byte too many
    if (!bytes) throw invalidInput(MANIFEST_FILE, 'must be a regular file, not a link');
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

/** Discovery and run require trust, an on-demand trigger and a permitted role. */
function assertCallable(state: StateManager, project: Project, manifest: ToolboxManifest, toolId: string, workerId?: string): ToolboxTool {
  const tool = assertToolTrusted(project, manifest, toolId, state);
  const refuse = (reason: string) => new MoeError(MoeErrorCode.NOT_ALLOWED, `Tool ${tool.id} ${reason}`, undefined, 'TOOL_NOT_CALLABLE');
  if (!tool.triggers.includes('on-demand')) throw refuse('has no on-demand trigger, so no caller can use it');
  if (tool.outcomes.includes('patch') && workerId !== undefined && !workerHasRole(state, workerId, 'worker')) {
    throw refuse('produces a patch, so among agent seats only a worker can use it');
  }
  return tool;
}

/** A saved result with the end of its text. args is there because a pass with one argument says nothing about another one. */
function summary({ exitCode, startedAt, args, commit, localChanges, workerId, text, sourceChanged }: CommandResult, maxText = Infinity) {
  return {
    outcome: exitCode === 0 ? 'passed' : 'failed', startedAt, args, commit, localChanges, workerId,
    text: text.slice(-maxText).replace(/^[\udc00-\udfff]/, ''), // the cut can leave half of a surrogate pair, which is not valid text
    ...(sourceChanged && { sourceChanged }),
  };
}

/** Shared commands as an agent sees them, each with its last saved result. */
async function showCommands(projectRoot: string, commands: readonly ToolboxCommand[], maxText?: number) {
  const results = await readCommandResults(projectRoot, commands.map(({ id }) => id), 1);
  return commands.map(({ id, purpose, run }, i) => {
    const [last] = results[i];
    return { id, purpose, run: `moe-tool ${id}`, command: run, ...(last && { last: summary(last, maxText) }) };
  });
}

/** The saved results of one shared command, newest first. */
async function savedResults(projectRoot: string, id: string) {
  const [results] = await readCommandResults(projectRoot, [id], SAVED_RESULTS);
  return { id, results: results.map(result => {
    const { exitCode, durationMs, platform, taskId, log } = result;
    return { ...summary(result), exitCode, durationMs, platform, taskId, log };
  }) };
}

const inputSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ACTIONS },
    query: { type: 'string', maxLength: MAX_QUERY, description: 'search only, in any case: words that all occur in the id or purpose of a shared command, or part of a tool id' },
    tool: { type: 'string', maxLength: 64, description: 'describe: an id that search returned; run: a tool id, never a shared command; result: a shared command id, without invocationId' },
    identity: { type: 'string', description: 'run: exact tool identity returned by describe' },
    args: { type: 'object', description: 'run: declared argument values by name, or {} for none' },
    invocationId: { type: 'string', pattern: '^inv-[0-9a-f]{32}$', description: 'run, and result of a tool run: caller-chosen id; reuse for retries' },
    scope: { type: 'string', enum: ['task', 'project'], description: 'run: project only for callers without an active task; result: use the invocation scope' },
    taskId: { type: 'string', description: 'task scope: full id of the claimed task' },
    workerId: { type: 'string', description: 'Caller worker ID (auto-injected by proxy)' },
    attemptId: { type: 'string', description: 'task scope: current running attempt' },
    generation: { type: 'integer', description: 'task scope: attempt generation' },
    sessionId: { type: 'string', description: 'task scope: session that read get_context' },
    candidateId: { type: 'string', description: 'task run only: optionally bind the latest candidate of this attempt' },
  },
  required: ['action'],
  additionalProperties: false,
};

export function toolboxTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.toolbox',
    description: 'Find this project\'s shared commands and approved tools, which tools/list never names. Before you run a big job '
      + '(tests, a build, a benchmark) or write a script for one, search moe.toolbox and use a shared command that fits. '
      + 'A shared command does one whole job and prints a short result. Start it in your own shell with `moe-tool <id> [arguments]`; '
      + 'the arguments fill the <placeholders> of `command` in order. `last` is its last saved result, which can save you a run. '
      + 'A result is information, not proof. '
      + `search lists what you can use (at most ${MAX_RESULTS}; narrow with query). describe returns a command with the full text of `
      + 'its last result, or a tool\'s identity, arguments, scope and limits. '
      + `result with the id of a command as tool returns its last ${SAVED_RESULTS} results. `
      + 'run is for tools only: it starts a read-only invocation and returns its id. '
      + 'Poll result with that invocationId for the advisory receipt, never required-check evidence.',
    inputSchema,
    // Hashing and execution stay outside the mutex. The invocation service serializes its own writes.
    blocking: true,
    handler: async (args, state) => {
      const { action: requested, ...params } = (args ?? {}) as Record<string, unknown>;
      const action = oneOf('action', requested, ACTIONS);
      if (action === 'result' && (params.invocationId !== undefined || params.tool === undefined)) return readToolInvocation(state, params);
      const { query = '', workerId } = params;
      if (typeof query !== 'string' || query.length > MAX_QUERY) throw invalidInput('query', `must be a string of at most ${MAX_QUERY} characters`);
      if (workerId !== undefined && typeof workerId !== 'string') throw invalidInput('workerId', 'must be a string');
      const toolId = action === 'search' ? '' : text('tool', params.tool, TOOL_ID);

      const manifest = await readManifest(state.projectPath);
      // Read after the await, so an approval reloaded meanwhile counts.
      const { project } = state;
      if (!project) throw invalidState('Project', 'not loaded', 'loaded');
      const { disabled } = readToolboxTrust(project.settings); // a malformed setting refuses even a search that has no tool to check

      if (action === 'search') {
        const words = query.toLowerCase().split(/\s+/); // an empty word matches every command
        const commands = manifest.commands?.filter(({ id, purpose }) => !disabled.includes(id)
          && words.every(word => id.includes(word) || purpose.toLowerCase().includes(word)));
        const shown = commands?.slice(0, MAX_RESULTS);
        const found = manifest.tools.flatMap(({ id }) => {
          try {
            return [assertCallable(state, project, manifest, id, workerId)];
          } catch (error) {
            if (error instanceof MoeError && OMITTED.includes(error.codeName)) return [];
            throw error;
          }
        }).filter(({ id }) => id.includes(query.toLowerCase()));
        return {
          total: found.length + (commands?.length ?? 0),
          tools: found.slice(0, MAX_RESULTS - (shown?.length ?? 0)).map(({ id, version, outcomes }) => ({ id, version, outcomes })),
          ...(shown && { commands: await showCommands(state.projectPath, shown, MAX_SEARCH_TEXT) }),
        };
      }

      const command = manifest.commands?.find(({ id }) => id === toolId);
      if (command) {
        const refuse = (reason: string, code: string) => new MoeError(MoeErrorCode.NOT_ALLOWED, reason, undefined, code);
        if (disabled.includes(toolId)) throw refuse(`The project owner disabled command ${toolId} in settings.toolbox`, 'TOOL_DISABLED');
        if (action === 'describe') return (await showCommands(state.projectPath, [command]))[0];
        if (action === 'result') return savedResults(state.projectPath, toolId);
        throw refuse(`${toolId} is a shared command, which the daemon never runs. Run it in your own shell: moe-tool ${toolId}`, 'TOOL_NOT_CALLABLE');
      }
      if (action === 'result') throw invalidInput('tool', 'must be a shared command; the result of a tool run needs its invocationId');

      const { id, version, identity, outcomes, arguments: parameters, scope, limits } = assertCallable(state, project, manifest, toolId, workerId);
      if (action === 'describe') return { id, version, identity, outcomes, arguments: parameters, scope, limits };
      const pin = await pinTool({ projectRoot: state.projectPath, project, manifest, toolId, state });
      return runToolInvocation(state, params, pin, createToolExecutor(state.projectPath));
    },
  };
}
