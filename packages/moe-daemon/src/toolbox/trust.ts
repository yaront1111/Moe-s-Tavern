/**
 * Which toolbox tools a project trusts. Read-only: nothing here writes an approval.
 *
 * The project owner approves, revokes, disables and re-enables tools by editing settings.toolbox in .moe/project.json.
 * validateSettingsUpdate refuses the key as unknown and preserves it, like checkEnvironments, so no caller can approve a
 * tool. It is read live: the file watcher reloads an edit under the same daemon PID.
 *
 * An approval binds one project id, one tool id and one exact identity (manifest.ts). Identity depends on content only, so
 * the project id is what stops one project from borrowing another's approval. A changed spec or file is a new identity,
 * refused until it is approved; an older approved version is never served in its place.
 * Excellence proposals also need a reviewTaskId on that same approval, checked against live qualification evidence.
 *
 * assertToolTrusted answers for a listing. pinTool answers for a run: it also reads and verifies the tool's files, and the
 * run uses only that pin, so a later edit of the settings, the manifest or the source cannot reach a run in flight.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SNAPSHOT_MAX_BYTES } from '../context/snapshotManifest.js';
import { approvedCheckEnvironments, evaluateDeliveryEvidence, trustedPassedOn } from '../delivery/policy.js';
import { readRequiredCheckSnapshot } from '../delivery/requiredChecks.js';
import { assertReviewedCandidateCurrent } from '../delivery/reviewBinding.js';
import { getAttempt } from '../state/attemptStore.js';
import { hasControlChar, listCandidatesForTask, renderGot } from '../state/candidateStore.js';
import { listReviewsForTask } from '../state/reviewStore.js';
import type { StateManager } from '../state/StateManager.js';
import { decodeStoredPlanRevision } from '../state/taskStore.js';
import { rejectUnknownFields, requirePlainObject } from '../state/validators.js';
import type { Project, Task } from '../types/schema.js';
import { MoeError, MoeErrorCode, invalidInput } from '../util/errors.js';
import { validateEntityId } from '../util/sanitize.js';
import { TOOL_ID, type ToolboxFile, type ToolboxManifest, type ToolboxTool } from './manifest.js';

const MAX_APPROVALS = 256;
const MAX_DISABLED = 64;
const MAX_PROJECT_CHARS = 128;
const PROPOSAL_ID = /^exc-[0-9a-f]{60}$/;
const IDENTITY = /^sha256:[0-9a-f]{64}$/;

export interface ToolApproval { readonly project: string; readonly tool: string; readonly identity: string; readonly reviewTaskId?: string }
export interface ToolboxTrust { readonly approvals: readonly ToolApproval[]; readonly disabled: readonly string[] }
/** data is this pin's own copy of the verified bytes. A Buffer cannot be frozen: do not write to it. */
export interface PinnedFile extends ToolboxFile { readonly data: Buffer }
/** One approved tool revision, frozen at every level. */
export interface ToolPin {
  readonly projectId: string;
  readonly tool: ToolboxTool;
  readonly entry: PinnedFile;
  readonly configs: readonly PinnedFile[];
}

function text(field: string, value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw invalidInput(field, `must match ${pattern.source} (got ${renderGot(value)})`);
  }
  return value;
}

function list<T>(field: string, value: unknown, max: number, item: (field: string, value: unknown) => T): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw invalidInput(field, `must be an array of at most ${max} items`);
  return value.map((entry, i) => item(`${field}[${i}]`, entry));
}

function readApproval(field: string, value: unknown): ToolApproval {
  const raw = requirePlainObject(value, field);
  const keys = ['project', 'tool', 'identity'];
  if (typeof raw.tool === 'string' && PROPOSAL_ID.test(raw.tool)) keys.push('reviewTaskId');
  rejectUnknownFields(raw, keys, field);
  const { project } = raw;
  if (typeof project !== 'string' || project.trim() === '' || project.length > MAX_PROJECT_CHARS || hasControlChar(project)) {
    throw invalidInput(`${field}.project`, `must be a non-blank project id of at most ${MAX_PROJECT_CHARS} characters `
      + `without control characters (got ${renderGot(project)})`);
  }
  return {
    project, tool: text(`${field}.tool`, raw.tool, TOOL_ID), identity: text(`${field}.identity`, raw.identity, IDENTITY),
    ...(Object.hasOwn(raw, 'reviewTaskId') ? { reviewTaskId: validateEntityId(raw.reviewTaskId, `${field}.reviewTaskId`) } : {}),
  };
}

/** Decodes settings.toolbox. Absent or null approves nothing; anything malformed throws invalidInput, never coerced. */
export function readToolboxTrust(settings: unknown): ToolboxTrust {
  const toolbox = (settings as { toolbox?: unknown } | null | undefined)?.toolbox;
  if (toolbox === undefined || toolbox === null) return { approvals: [], disabled: [] };
  const raw = requirePlainObject(toolbox, 'toolbox');
  rejectUnknownFields(raw, ['approvals', 'disabled'], 'toolbox');
  return {
    approvals: list('toolbox.approvals', raw.approvals, MAX_APPROVALS, readApproval),
    disabled: list('toolbox.disabled', raw.disabled, MAX_DISABLED, (field, value) => text(field, value, TOOL_ID)),
  };
}

/** Reopening need not advance the plan. Like roundCommits, honor both reopen and newest rejection. */
function currentRound(task: Task, started: string, created: string, reviewed: string): boolean {
  const boundaries: string[] = [];
  if (task.reopenedAt !== undefined) boundaries.push(task.reopenedAt);
  if (task.rejectionHistory !== undefined) {
    if (!Array.isArray(task.rejectionHistory)) return false;
    if (task.rejectionHistory.length) boundaries.push(task.rejectionHistory[0].rejectedAt);
  }
  if (task.reopenCount > 0 && !boundaries.length) return false;
  return [started, created, reviewed, ...boundaries].every(at => typeof at === 'string' && new Date(at).toJSON() === at)
    && boundaries.every(at => at <= started) && started <= created && created <= reviewed;
}

function qualifies(state: StateManager, approval: ToolApproval): boolean {
  try {
    const { project, reviewTaskId } = approval;
    if (!reviewTaskId) return false;
    const task = state.getTask(reviewTaskId);
    if (task?.id !== reviewTaskId || task.status !== 'DONE' || state.getEpic(task.epicId)?.projectId !== project) return false;
    const revision = decodeStoredPlanRevision(task);
    if (revision < 1 || task.approvedPlanRevision !== revision) return false;

    const candidate = listCandidatesForTask(state, task.id).at(-1);
    if (!candidate) return false;
    // QA has its own attempt; only the candidate's producer proves which revision was implemented.
    const producer = getAttempt(state, candidate.attemptId);
    if (!producer || producer.id !== candidate.attemptId || producer.taskId !== task.id) return false;
    assertReviewedCandidateCurrent(state, task, candidate.id, revision);
    const review = listReviewsForTask(state, task.id).filter(r => r.candidateId === candidate.id).at(-1);
    if (review?.decision !== 'approve' || !currentRound(task, producer.startedAt, candidate.createdAt, review.createdAt)) return false;
    const reviewer = review.reviewerId.trim().toLowerCase();
    const worker = producer.workerId.trim().toLowerCase();
    if (!reviewer || !worker || reviewer === worker || reviewer.startsWith('excellence')) return false;
    if (!evaluateDeliveryEvidence(state, task).satisfied) return false;

    // Even legacy delivery needs this authenticated pass. Independent review owns the script's
    // assertions (pinned bytes, a positive match and no unrelated matches); never run it here.
    const snapshot = readRequiredCheckSnapshot(task);
    if (!snapshot || !isDeepStrictEqual(candidate.protectedEntries, snapshot.entries)) return false;
    const checkId = approval.identity.slice('sha256:'.length);
    const script = `tests/excellence/${checkId}.mjs`;
    const command = `node ${script}`;
    const check = task.executionContract?.requiredChecks?.find(def => def.id === checkId);
    return check?.command === command && check.scripts?.includes(script) === true
      && snapshot.entries.some(entry => entry.path === script)
      && trustedPassedOn(state, task, candidate, { checkId, command }, approvedCheckEnvironments(state.project?.settings));
  } catch {
    return false; // Stale or unreadable evidence cannot qualify a proposal.
  }
}

/** The tool, only while its owner approves this exact identity for this project and has not disabled it. */
export function assertToolTrusted(project: Pick<Project, 'id' | 'settings'>, manifest: ToolboxManifest, toolId: string,
  state?: StateManager): ToolboxTool {
  const proposal = PROPOSAL_ID.test(toolId);
  const live = proposal ? state?.project : null;
  const { approvals, disabled } = readToolboxTrust((live ?? project).settings);
  const tool = manifest.tools.find(({ id }) => id === toolId);
  if (!tool) {
    throw new MoeError(MoeErrorCode.NOT_FOUND, `The toolbox manifest has no tool ${renderGot(toolId)}`, undefined, 'TOOL_UNKNOWN');
  }
  if (disabled.includes(tool.id)) {
    throw new MoeError(MoeErrorCode.NOT_ALLOWED, `The project owner disabled tool ${tool.id} in settings.toolbox`, undefined, 'TOOL_DISABLED');
  }
  const own = approvals.filter(approval => approval.project === project.id && approval.tool === tool.id);
  if (proposal) {
    if (state && live?.id === project.id && tool.triggers.length === 1 && tool.triggers[0] === 'on-demand'
        && tool.outcomes.length === 1 && tool.outcomes[0] === 'diagnostics' && tool.scope.write.length === 0
        && own.some(approval => approval.identity === tool.identity && qualifies(state, approval))) return tool;
    throw new MoeError(MoeErrorCode.NOT_ALLOWED, `Tool ${tool.id} (${tool.identity}) requires read-only on-demand diagnostics `
      + `and exact owner approval for ${project.id} in settings.toolbox.approvals with a reviewTaskId naming an independently `
      + 'qualified task.', undefined, 'TOOL_NOT_APPROVED');
  }
  if (!own.some(({ identity }) => identity === tool.identity)) {
    // The whole entry is in the message, since MCP drops error context. A stale approved identity is not, so nobody copies it.
    const entry: ToolApproval = { project: project.id, tool: tool.id, identity: tool.identity };
    throw new MoeError(MoeErrorCode.NOT_ALLOWED, `Tool ${tool.id} ${tool.version} is not approved for this project`
      + `${own.length > 0 ? ' (a different identity of it is)' : ''}. Only the project owner approves it, by adding `
      + `${JSON.stringify(entry)} to settings.toolbox.approvals`, undefined, 'TOOL_NOT_APPROVED');
  }
  return tool;
}

/** Reads one declared file through no link, at most room bytes, and refuses any that is not exactly what was declared. */
async function readPinnedFile(projectRoot: string, toolId: string, declared: ToolboxFile, room: number): Promise<PinnedFile> {
  const drift = (reason: string) =>
    new MoeError(MoeErrorCode.NOT_ALLOWED, `Tool ${toolId}: ${declared.path} ${reason}`, undefined, 'TOOL_SOURCE_DRIFT');
  let handle: FileHandle | undefined;
  try {
    const file = path.join(await realpath(projectRoot), ...declared.path.split('/'));
    // A link or junction anywhere below the root, or a name that differs from the disk only in case.
    if (await realpath(file) !== file) throw drift('resolves to another path');
    // If the file is swapped now: no link followed, and no wait for a FIFO's writer.
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) throw drift('is not a regular file');
    if (stat.size > room) throw drift(`takes the tool past ${SNAPSHOT_MAX_BYTES} bytes`);
    // The spare byte catches a file that grew after the stat.
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw drift('changed while it was read');
    const data = buffer.subarray(0, bytesRead);
    if (createHash('sha256').update(data).digest('hex') !== declared.sha256) throw drift('does not match the sha256 the manifest declares');
    return Object.freeze({ path: declared.path, sha256: declared.sha256, data });
  } catch (error) {
    if (error instanceof MoeError) throw error;
    // The code only: the system's message names absolute host paths.
    throw drift(`cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The run boundary: the trusted tool with the verified bytes of its entry and configs. projectRoot is the daemon's own
 * project root, never a task worktree, whose files a worker can change. Any doubt about a file is TOOL_SOURCE_DRIFT.
 */
export async function pinTool({ projectRoot, project, manifest, toolId, state }: {
  projectRoot: string; project: Pick<Project, 'id' | 'settings'>; manifest: ToolboxManifest; toolId: string; state?: StateManager;
}): Promise<ToolPin> {
  const projectId = project.id;
  // A frozen copy taken before the first await: the caller's manifest stays mutable and cannot change this pin.
  const tool = JSON.parse(JSON.stringify(assertToolTrusted(project, manifest, toolId, state)),
    (_key, value: unknown) => Object.freeze(value)) as ToolboxTool;
  let room = SNAPSHOT_MAX_BYTES;
  const files: PinnedFile[] = [];
  for (const declared of [tool.entry, ...tool.configs]) {
    const file = await readPinnedFile(projectRoot, tool.id, declared, room);
    room -= file.data.length;
    files.push(file);
  }
  const [entry, ...configs] = files;
  return Object.freeze({ projectId, tool, entry, configs: Object.freeze(configs) });
}
