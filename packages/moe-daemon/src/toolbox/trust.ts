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
 *
 * assertToolTrusted answers for a listing. pinTool answers for a run: it also reads and verifies the tool's files, and the
 * run uses only that pin, so a later edit of the settings, the manifest or the source cannot reach a run in flight.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { SNAPSHOT_MAX_BYTES } from '../context/snapshotManifest.js';
import { hasControlChar, renderGot } from '../state/candidateStore.js';
import { rejectUnknownFields, requirePlainObject } from '../state/validators.js';
import type { Project } from '../types/schema.js';
import { MoeError, MoeErrorCode, invalidInput } from '../util/errors.js';
import type { ToolboxFile, ToolboxManifest, ToolboxTool } from './manifest.js';

const MAX_APPROVALS = 256;
const MAX_DISABLED = 64;
const MAX_PROJECT_CHARS = 128;
// The manifest's own tool id rule.
const TOOL_ID = /^[a-z][a-z0-9-]{0,63}$/;
const IDENTITY = /^sha256:[0-9a-f]{64}$/;

export interface ToolApproval { readonly project: string; readonly tool: string; readonly identity: string }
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
  rejectUnknownFields(raw, ['project', 'tool', 'identity'], field);
  const { project } = raw;
  if (typeof project !== 'string' || project.trim() === '' || project.length > MAX_PROJECT_CHARS || hasControlChar(project)) {
    throw invalidInput(`${field}.project`, `must be a non-blank project id of at most ${MAX_PROJECT_CHARS} characters `
      + `without control characters (got ${renderGot(project)})`);
  }
  return { project, tool: text(`${field}.tool`, raw.tool, TOOL_ID), identity: text(`${field}.identity`, raw.identity, IDENTITY) };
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

/** The tool, only while its owner approves this exact identity for this project and has not disabled it. Reads no files. */
export function assertToolTrusted(project: Pick<Project, 'id' | 'settings'>, manifest: ToolboxManifest, toolId: string): ToolboxTool {
  const { approvals, disabled } = readToolboxTrust(project.settings);
  const tool = manifest.tools.find(({ id }) => id === toolId);
  if (!tool) {
    throw new MoeError(MoeErrorCode.NOT_FOUND, `The toolbox manifest has no tool ${renderGot(toolId)}`, undefined, 'TOOL_UNKNOWN');
  }
  if (disabled.includes(tool.id)) {
    throw new MoeError(MoeErrorCode.NOT_ALLOWED, `The project owner disabled tool ${tool.id} in settings.toolbox`, undefined, 'TOOL_DISABLED');
  }
  const own = approvals.filter(approval => approval.project === project.id && approval.tool === tool.id);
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
export async function pinTool({ projectRoot, project, manifest, toolId }: {
  projectRoot: string; project: Pick<Project, 'id' | 'settings'>; manifest: ToolboxManifest; toolId: string;
}): Promise<ToolPin> {
  const projectId = project.id;
  // A frozen copy taken before the first await: the caller's manifest stays mutable and cannot change this pin.
  const tool = JSON.parse(JSON.stringify(assertToolTrusted(project, manifest, toolId)),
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
