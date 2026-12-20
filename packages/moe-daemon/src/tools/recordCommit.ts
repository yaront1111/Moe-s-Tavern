import type { ToolDefinition } from './index.js';
import type { StateManager } from '../state/StateManager.js';
import type { Task, TaskCommit, TaskCommitKind, TaskCommitOutcome } from '../types/schema.js';
import { invalidInput, missingRequired, notFound } from '../util/errors.js';
import { PathSet, tolerantNormalizePath, unionPaths } from '../util/attributionTiers.js';
import { pathKey } from '../util/affectedFiles.js';
import { UNIDENTIFIED_RELEASER } from '../util/claimGuards.js';
import { trimCommits } from '../state/validators.js';
import { SHA_RE } from '../state/candidateStore.js';

const OUTCOMES = ['committed', 'nothing', 'refused', 'failed'] as const;
const KINDS = ['completion', 'checkpoint', 'rescue'] as const;
const MAX_PATHS = 500;
const MAX_SKIPPED = 100;
const MAX_CONTESTED = 100;
const MAX_MESSAGE_CHARS = 2000;
const MAX_SHORT_STRING = 255;
const MAX_ROLE_CHARS = 64;
const UNRESOLVED_PATHS_SHOWN = 20;
/** Same bound as the wrapper's session-ended held= suffix. */
const HELD_PATHS_SHOWN = 5;
const CONTESTED_STRICT_CODE = 'MOE_ATTR_CONTESTED';
const CONTESTED_UNTOUCHED_RE = /^MOE_ATTR_CONTESTED_UNTOUCHED\((task-[A-Za-z0-9_-]+)\)$/;
const HELD_REMEDY_UNTOUCHED = 'MOE_ATTR_CONTESTED_UNTOUCHED: verify these bytes are this task\'s and coordinate any live peer. Before the next landing, either a one-shot Claude or codex exec session of this task edits the path with a wrapper-observed successful editing tool (not a shell write), or a later session of this task that found the path clean at its pre-flight edits it while every contesting peer stays idle, or the stale peer task is legitimately completed or archived.';
const CONTESTED_EDITING_RE = /^MOE_ATTR_CONTESTED_EDITING\((task-[A-Za-z0-9_-]+)\)$/;
const HELD_REMEDY_EDITING = 'MOE_ATTR_CONTESTED_EDITING: a contesting peer task was mid-step on the path with an active session at this landing, so this session\'s editing tool did not release it (the file can carry that peer\'s unfinished hunks). Coordinate that peer; after its step completes, either a one-shot Claude or codex exec session of this task edits the path with a wrapper-observed successful editing tool before the next landing, or the peer\'s own landing carries these bytes (name its commit in the summary).';
/** Embedded byte for byte by the agent wrappers' held= remedy (task-9d277494): keep it byte-stable. */
const HELD_REMEDY_WITNESS = 'Only a one-shot Claude (claude -p) or codex exec session\'s editing call (Claude Edit/Write, Codex apply_patch, or a Serena editor) leaves a TOOL witness; a Codex TUI, Gemini, Grok or interactive Claude session\'s edits, Serena\'s included, leave none.';
const HELD_REMEDY_STRICT = 'MOE_ATTR_CONTESTED (attribution.contested=skip) holds the path whatever the session\'s tools did: only resolving or legitimately completing or archiving the peer task releases it.';
const HELD_REMEDY_NEVER = 'declare_files, unblocking or a shell touch alone does not release a hold; never change the policy as the fix.';
/** The wrappers' merge guard: a path unmerged in the shared index, or holding conflict markers while a merge, rebase, cherry-pick or revert is in progress, stayed out of the landing. */
const MERGE_HELD_CODE = 'MOE_ATTR_MERGE_IN_PROGRESS';
/** The agent wrappers print this remedy byte for byte (sh MOE_MERGE_HELD_REMEDY, ps1 Get-MoeMergeHeldRemedy). */
const MERGE_HELD_REMEDY = 'a merge, rebase, cherry-pick or revert is in progress in the shared checkout and these paths are unmerged or hold conflict markers, so the landing left them out with their bytes untouched; whoever started the operation resolves and concludes it, or aborts it, and this task\'s next landing re-checks them. Never hand-land a path that still holds conflict markers.';
/** #governors gets at most one commit alert per task per window; the task channel gets every line. */
const GOVERNOR_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The wrappers' owner guard (scripts/CLAUDE.md): a session that is not the task's assignee landed nothing. Another seat's non-event, so it changes no task field and pages nobody. */
const OWNER_GUARD_CODES: ReadonlySet<string> = new Set(['MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE', 'MOE_COMMIT_REFUSED_OWNER_UNKNOWN']);
/**
 * An unexpanded shell reference: `${NAME…}`, `$(…)` or `$NAME` (PowerShell's
 * `$env:NAME` too). MCP arguments are never shell-expanded, so a seat that
 * copies `$MOE_SESSION_ID` into `sessionId` would record the template text as
 * provenance. A real id (`<workerId>@<iso>` or `<workerId>@unknown`) has none.
 */
const UNEXPANDED_SHELL_REF_RE = /\$[{(A-Za-z_]/;

// In-memory (resets on daemon restart, which is the conservative direction:
// a restart re-alerts once rather than staying silent for up to a day).
const governorAlertAt = new Map<string, number>();

/** Test seam: clear the per-task #governors alert window. */
export function resetRecordCommitGovernorRateLimit(): void {
  governorAlertAt.clear();
}

interface PathListRead {
  paths: string[];
  truncated: boolean;
  dropped: string[];
}

/**
 * Lenient path-list reader for wrapper-fed input: invalid entries (absolute,
 * traversal, non-string) are dropped and reported in `warning` instead of
 * failing the whole record — the commit already exists in git, and losing the
 * ledger entry over one bad path would be the worse outcome.
 */
function readPathList(raw: unknown, field: string, cap: number): PathListRead {
  if (raw === undefined || raw === null) return { paths: [], truncated: false, dropped: [] };
  if (!Array.isArray(raw)) throw invalidInput(field, 'must be an array of strings');
  const set = new PathSet();
  const dropped: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      dropped.push(String(entry));
      continue;
    }
    if (set.add(entry) === null) dropped.push(entry);
  }
  const all = set.values();
  return { paths: all.slice(0, cap), truncated: all.length > cap, dropped };
}

function readOptionalString(raw: unknown, field: string, maxLength: number, opts: { truncate?: boolean } = {}): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw invalidInput(field, 'must be a string');
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) {
    if (opts.truncate) return trimmed.slice(0, maxLength);
    throw invalidInput(field, `must be ${maxLength} characters or fewer`);
  }
  return trimmed;
}

function readRecordList<T extends Record<string, string>>(
  raw: unknown,
  field: string,
  keys: readonly (keyof T & string)[],
  cap: number
): T[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalidInput(field, 'must be an array of objects');
  const out: T[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const built: Record<string, string> = {};
    let ok = true;
    for (const key of keys) {
      const value = rec[key];
      if (typeof value !== 'string' || value.trim().length === 0) { ok = false; break; }
      built[key] = value.trim().slice(0, MAX_SHORT_STRING);
    }
    if (!ok) continue;
    out.push(built as T);
    if (out.length >= cap) break;
  }
  return out;
}

interface HeldPath {
  path: string;
  peer: string | null;
  kind: 'untouched' | 'editing' | 'strict';
}

/**
 * Own contested paths this landing held back, read from the skip codes only:
 * `contested` also names paths that landed (TOOL witness, contested=commit),
 * so it is used solely to name a strict hold's peer; an untouched or editing
 * hold names its peer in its code. Malformed paths are ignored; the first
 * entry per normalized path wins.
 */
function heldContestedPaths(
  skipped: readonly { path: string; code: string }[],
  contested: readonly { path: string; taskId: string }[]
): HeldPath[] {
  const keyOf = (raw: string): string | null => {
    const normalized = tolerantNormalizePath(raw);
    return normalized === null ? null : pathKey(normalized);
  };
  const held = new Map<string, HeldPath>();
  for (const entry of skipped) {
    const strict = entry.code === CONTESTED_STRICT_CODE;
    const untouched = strict ? null : CONTESTED_UNTOUCHED_RE.exec(entry.code);
    const editing = strict || untouched ? null : CONTESTED_EDITING_RE.exec(entry.code);
    if (!strict && !untouched && !editing) continue;
    const path = tolerantNormalizePath(entry.path);
    if (path === null || held.has(pathKey(path))) continue;
    const named = untouched ?? editing;
    const peer = named
      ? named[1]
      : contested.find((c) => keyOf(c.path) === pathKey(path))?.taskId ?? null;
    held.set(pathKey(path), { path, peer, kind: untouched ? 'untouched' : editing ? 'editing' : 'strict' });
  }
  return Array.from(held.values());
}

function heldContestedLine(taskId: string, held: readonly HeldPath[]): string {
  const shown = held.slice(0, HELD_PATHS_SHOWN).map((h) => `${h.path}(${h.peer ?? '?'})`);
  const more = held.length > shown.length ? ` … (+${held.length - shown.length} more)` : '';
  const untouched = held.some((h) => h.kind === 'untouched');
  const editing = held.some((h) => h.kind === 'editing');
  const remedy = [
    ...(untouched ? [HELD_REMEDY_UNTOUCHED] : []),
    ...(editing ? [HELD_REMEDY_EDITING] : []),
    ...(untouched || editing ? [HELD_REMEDY_WITNESS] : []),
    ...(held.some((h) => h.kind === 'strict') ? [HELD_REMEDY_STRICT] : []),
    HELD_REMEDY_NEVER,
  ].join(' ');
  return `MOE_CONTESTED_HELD task=${taskId}: ${shown.join(', ')}${more} — ${remedy}`;
}

/** `MOE_MERGE_IN_PROGRESS_HELD task=<id>: <paths> — <remedy>` for the merge-held skips, or null when there are none. */
function mergeHeldLine(taskId: string, skipped: readonly { path: string; code: string }[]): string | null {
  const held = new PathSet().addAll(skipped.filter((s) => s.code === MERGE_HELD_CODE).map((s) => s.path)).values();
  if (held.length === 0) return null;
  const shown = held.slice(0, HELD_PATHS_SHOWN);
  const more = held.length > shown.length ? ` … (+${held.length - shown.length} more)` : '';
  return `MOE_MERGE_IN_PROGRESS_HELD task=${taskId}: ${shown.join(', ')}${more} — ${MERGE_HELD_REMEDY}`;
}

const PARTIAL_PATHS_SHOWN = 10;
/** Skip codes that can never land a reported path: tooling dirt, or a path gone from disk and HEAD. */
const PARTIAL_IGNORED_CODES: ReadonlySet<string> = new Set(['MOE_ATTR_EXCLUDED', 'MOE_ATTR_MISSING']);

/**
 * Paths the task itself reported (a completed step's modifiedFiles, declare_files,
 * complete_task's filesModified) that this completion left uncommitted, each with
 * its skip code or 'unattributed'. Such a commit does not hold the whole delivery:
 * the session's gate ran on a tree that had the file, a clean checkout of the sha
 * does not (2026-11-07: a rehearsal completion left its own step-2 helper
 * untracked, reported only as "unattributed=1", and every later clean-clone gate
 * failed on it). Contested holds are left to MOE_CONTESTED_HELD, which names them
 * with their own remedy.
 */
function partialLandingPaths(
  task: Task,
  committed: readonly string[],
  unattributed: readonly string[],
  skipped: readonly { path: string; code: string }[],
  held: readonly HeldPath[]
): { path: string; code: string }[] {
  const keyOf = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const normalized = tolerantNormalizePath(raw);
    return normalized === null ? null : pathKey(normalized);
  };
  const reported = new Set<string>();
  const addAll = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const k = keyOf(raw);
      if (k !== null) reported.add(k);
    }
  };
  for (const step of task.implementationPlan ?? []) {
    if (step?.status === 'COMPLETED') addAll(step.modifiedFiles);
  }
  addAll(task.declaredFiles);
  addAll(task.filesModified);
  const landedOrHeld = new Set<string>(held.map((h) => pathKey(h.path)));
  for (const raw of committed) {
    const k = keyOf(raw);
    if (k !== null) landedOrHeld.add(k);
  }
  const out = new Map<string, { path: string; code: string }>();
  const consider = (raw: string, code: string): void => {
    const k = keyOf(raw);
    if (k === null || !reported.has(k) || landedOrHeld.has(k) || out.has(k)) return;
    out.set(k, { path: raw, code });
  };
  for (const s of skipped) {
    if (!PARTIAL_IGNORED_CODES.has(s.code)) consider(s.path, s.code);
  }
  for (const raw of unattributed) consider(raw, 'unattributed');
  return Array.from(out.values());
}

function partialLandingLine(taskId: string, shortSha: string, partial: readonly { path: string; code: string }[]): string {
  const shown = partial.slice(0, PARTIAL_PATHS_SHOWN).map((p) => `${p.path} (${p.code})`);
  const more = partial.length > shown.length ? ` … (+${partial.length - shown.length} more)` : '';
  return `MOE_PARTIAL_LANDING task=${taskId}: this completion left ${partial.length} path(s) the task itself reported uncommitted: ${shown.join(', ')}${more}. ${shortSha} does not hold the whole delivery, so a clean checkout of it can fail where the session's gate passed. moe.declare_files the path(s) on this task so its next landing commits them (declared paths land whatever the baseline); QA: judge the delivery incomplete until they are on the branch.`;
}

/** Same commit when equal, or when one abbreviated sha is a prefix of the other. */
function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(y) || y.startsWith(x);
}

export function recordCommitTool(_state: StateManager): ToolDefinition {
  return {
    name: 'moe.record_commit',
    description: 'Record the outcome of the agent wrapper\'s git landing for a task — a completion commit (feat|fix on the shared branch), a wip checkpoint, or a rescue ref (refs/moe/rescue/<taskId>/<ts>) — including refused/failed/nothing outcomes. On committed: appends task.commits (idempotent by sha and kind, capped, newest kept), unions the non-inferred paths into task.filesModified, and keeps task.inferredPaths / touchedFiles / unattributedPaths current; every outcome stamps task.lastCommitOutcome except an owner-guard refusal (MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE / MOE_COMMIT_REFUSED_OWNER_UNKNOWN: a non-assignee session landed nothing), which changes no task field. Guard-exempt (runs after complete_task when QA may already own the REVIEW task, and on unassigned BLOCKED tasks) and allowed in every status. Posts one line to the task channel and a rate-limited #governors alert on unattributed paths, held contested paths (MOE_CONTESTED_HELD, from the skipped codes), paths held while a merge, rebase, cherry-pick or revert was in progress (MOE_MERGE_IN_PROGRESS_HELD, from the MOE_ATTR_MERGE_IN_PROGRESS skips), a completion that left a path the task itself reported uncommitted (MOE_PARTIAL_LANDING), rescue refs, or refused/failed outcomes other than an owner-guard refusal.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        outcome: { type: 'string', enum: [...OUTCOMES] },
        kind: { type: 'string', enum: [...KINDS] },
        sha: { type: 'string', description: 'Commit sha (7-40 hex). Required when outcome is committed.' },
        treeId: { type: 'string', description: 'rev-parse <sha>^{tree} — rebase-stable identity of the landed tree.' },
        ref: { type: 'string', description: 'Branch the commit landed on, or refs/moe/rescue/<taskId>/<ts>. Required when outcome is committed.' },
        status: { type: 'string', description: 'Task status the wrapper resolved at landing (REVIEW, DONE, BLOCKED, UNKNOWN, …).' },
        role: { type: 'string', description: 'Wrapper role: worker, architect, qa.' },
        workerId: { type: 'string', description: 'Caller worker ID (auto-injected by proxy); recorded as recordedBy.' },
        sessionId: { type: 'string', description: '<workerId>@<preflight-iso>, matching the commit\'s Moe-Session trailer, or <workerId>@unknown. Pass the literal value: MCP arguments are not shell-expanded, so a $NAME or ${…} template is refused.' },
        cliExitCode: { type: 'number' },
        pushed: { type: 'boolean' },
        recoveredBy: { type: 'string', description: 'Worker that landed another task\'s lingering baseline (orphan recovery).' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Project-relative paths the commit carried (≤500; extras are truncated and flagged).' },
        inferredPaths: { type: 'array', items: { type: 'string' }, description: 'Subset of paths attributed by measurement only (never promoted to filesModified).' },
        touchedPaths: { type: 'array', items: { type: 'string' }, description: 'Paths the agent\'s editing tools were observed writing this session.' },
        unattributedPaths: { type: 'array', items: { type: 'string' }, description: 'Dirty paths changed this session that policy left uncommitted (replaces task.unattributedPaths).' },
        skipped: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, code: { type: 'string' } }, required: ['path', 'code'] }, description: 'Per-path MOE_ATTR_* skip codes (≤100).' },
        contested: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, taskId: { type: 'string' } }, required: ['path', 'taskId'] } },
        code: { type: 'string', description: 'Refusal/failure code (MOE_COMMIT_REFUSED_*, MOE_COMMIT_FAILED_*) or rescue reason.' },
        message: { type: 'string' }
      },
      required: ['taskId', 'outcome', 'kind', 'role', 'sessionId'],
      additionalProperties: false
    },
    handler: async (args, state) => {
      const params = (args || {}) as {
        taskId?: string;
        outcome?: string;
        kind?: string;
        sha?: unknown;
        treeId?: unknown;
        ref?: unknown;
        status?: unknown;
        role?: unknown;
        workerId?: string;
        sessionId?: unknown;
        cliExitCode?: unknown;
        pushed?: unknown;
        recoveredBy?: unknown;
        paths?: unknown;
        inferredPaths?: unknown;
        touchedPaths?: unknown;
        unattributedPaths?: unknown;
        skipped?: unknown;
        contested?: unknown;
        code?: unknown;
        message?: unknown;
      };

      if (!params.taskId || typeof params.taskId !== 'string') throw missingRequired('taskId');
      if (params.outcome === undefined) throw missingRequired('outcome');
      if (!(OUTCOMES as readonly string[]).includes(params.outcome)) {
        throw invalidInput('outcome', `must be one of: ${OUTCOMES.join(', ')}`);
      }
      if (params.kind === undefined) throw missingRequired('kind');
      if (!(KINDS as readonly string[]).includes(params.kind)) {
        throw invalidInput('kind', `must be one of: ${KINDS.join(', ')}`);
      }
      const outcome = params.outcome as TaskCommitOutcome;
      const kind = params.kind as TaskCommitKind;

      const role = readOptionalString(params.role, 'role', MAX_ROLE_CHARS);
      if (!role) throw missingRequired('role');
      const sessionId = readOptionalString(params.sessionId, 'sessionId', MAX_SHORT_STRING);
      if (!sessionId) throw missingRequired('sessionId');
      if (UNEXPANDED_SHELL_REF_RE.test(sessionId)) {
        throw invalidInput('sessionId', `${JSON.stringify(sessionId)} contains an unexpanded shell reference. `
          + 'MCP arguments are not shell-expanded, so run `printenv MOE_SESSION_ID` in a shell and pass the printed value, '
          + 'or pass `<workerId>@unknown` when it is unset');
      }

      const sha = readOptionalString(params.sha, 'sha', 40);
      if (sha !== undefined && !SHA_RE.test(sha)) throw invalidInput('sha', 'must be 7-40 hex characters');
      const treeId = readOptionalString(params.treeId, 'treeId', 40);
      if (treeId !== undefined && !SHA_RE.test(treeId)) throw invalidInput('treeId', 'must be 7-40 hex characters');
      const ref = readOptionalString(params.ref, 'ref', MAX_SHORT_STRING);
      if (outcome === 'committed') {
        if (!sha) throw missingRequired('sha');
        if (!ref) throw missingRequired('ref');
      }
      const status = readOptionalString(params.status, 'status', 32);
      const code = readOptionalString(params.code, 'code', 128);
      // Exact, case-sensitive match on the trimmed code; a 'failed' row with one of these codes is an ordinary failure.
      const ownerGuardRefusal = outcome === 'refused' && code !== undefined && OWNER_GUARD_CODES.has(code);
      const message = readOptionalString(params.message, 'message', MAX_MESSAGE_CHARS, { truncate: true });
      const recoveredBy = readOptionalString(params.recoveredBy, 'recoveredBy', 128);
      if (params.cliExitCode !== undefined && params.cliExitCode !== null
        && (typeof params.cliExitCode !== 'number' || !Number.isInteger(params.cliExitCode))) {
        throw invalidInput('cliExitCode', 'must be an integer');
      }
      if (params.pushed !== undefined && params.pushed !== null && typeof params.pushed !== 'boolean') {
        throw invalidInput('pushed', 'must be a boolean');
      }
      const pushed = typeof params.pushed === 'boolean' ? params.pushed : undefined;

      const pathsRead = readPathList(params.paths, 'paths', MAX_PATHS);
      const inferredRead = readPathList(params.inferredPaths, 'inferredPaths', MAX_PATHS);
      const touchedRead = readPathList(params.touchedPaths, 'touchedPaths', MAX_PATHS);
      // `undefined` = no information (keep what is stored); an explicit array —
      // including [] — replaces task.unattributedPaths.
      const unattributedRead = params.unattributedPaths === undefined || params.unattributedPaths === null
        ? null
        : readPathList(params.unattributedPaths, 'unattributedPaths', MAX_PATHS);
      const skipped = readRecordList<{ path: string; code: string }>(params.skipped, 'skipped', ['path', 'code'], MAX_SKIPPED);
      const contested = readRecordList<{ path: string; taskId: string }>(params.contested, 'contested', ['path', 'taskId'], MAX_CONTESTED);

      const task = state.getTask(params.taskId);
      if (!task) throw notFound('Task', params.taskId);

      const now = new Date().toISOString();
      const recordedBy = params.workerId || UNIDENTIFIED_RELEASER;
      const updates: Partial<Task> = {};
      let commits: TaskCommit[] = Array.isArray(task.commits) ? [...task.commits] : [];
      let duplicate = false;
      let addedPaths: string[] = [];

      if (outcome === 'committed' && sha && ref) {
        const existingIdx = commits.findIndex((c) => c?.kind === kind && typeof c.sha === 'string' && sameSha(c.sha, sha));
        if (existingIdx >= 0) {
          // Replays within one landing kind keep their original provenance.
          // A checkpoint/rescue SHA explicitly reported as completion is a
          // separate event: do not swallow it or rewrite its earlier history.
          // Only pushed/treeId upgrade within an existing (sha, kind) entry.
          duplicate = true;
          const existing = commits[existingIdx];
          commits[existingIdx] = {
            ...existing,
            ...(existing.treeId === undefined && treeId !== undefined ? { treeId } : {}),
            ...(existing.pushed === true || pushed === true
              ? { pushed: true }
              : existing.pushed === undefined && pushed !== undefined ? { pushed } : {}),
          };
        } else {
          const entry: TaskCommit = {
            sha,
            ref,
            kind,
            role,
            sessionId,
            paths: pathsRead.paths,
            recordedBy,
            recordedAt: now,
            ...(treeId !== undefined ? { treeId } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(pathsRead.truncated ? { pathsTruncated: true } : {}),
            ...(inferredRead.paths.length > 0 ? { inferredPaths: inferredRead.paths } : {}),
            ...(contested.length > 0 ? { contested } : {}),
            ...(pushed !== undefined ? { pushed } : {}),
            ...(recoveredBy !== undefined ? { recoveredBy } : {}),
            ...(message !== undefined ? { message } : {}),
          };
          commits.push(entry);
          commits = trimCommits(commits);
        }
        updates.commits = commits;

        // ASSERTED tier grows by the committed paths minus the measured ones;
        // MEASURED paths are remembered separately and never promoted.
        const inferredSet = new PathSet().addAll(inferredRead.paths);
        const nonInferred = pathsRead.paths.filter((p) => !inferredSet.has(p));
        const filesModifiedUnion = unionPaths(task.filesModified, nonInferred);
        addedPaths = filesModifiedUnion.added;
        if (filesModifiedUnion.added.length > 0) updates.filesModified = filesModifiedUnion.merged;
        if (inferredRead.paths.length > 0) {
          const inferredUnion = unionPaths(task.inferredPaths, inferredRead.paths);
          if (inferredUnion.added.length > 0) updates.inferredPaths = inferredUnion.merged;
        }
      }

      if (!ownerGuardRefusal && touchedRead.paths.length > 0) {
        const touchedUnion = unionPaths(task.touchedFiles, touchedRead.paths);
        if (touchedUnion.added.length > 0) updates.touchedFiles = touchedUnion.merged;
      }
      if (!ownerGuardRefusal && unattributedRead !== null) {
        updates.unattributedPaths = unattributedRead.paths;
      }

      let updated: Task = task;
      if (ownerGuardRefusal) {
        // Audit trail only: the owner's own landing owns lastCommitOutcome and the path sets.
        state.appendActivity(
          'TASK_COMMIT_RECORDED',
          { ownerGuardRefusal: { outcome, kind, code, sessionId, at: now } },
          task, undefined, undefined, undefined, params.workerId
        );
      } else {
        updates.lastCommitOutcome = {
          outcome,
          kind,
          ...(code !== undefined ? { code } : {}),
          sessionId,
          at: now,
        };
        updated = await state.updateTask(task.id, updates, 'TASK_COMMIT_RECORDED', params.workerId);
      }
      if (params.workerId) {
        await state.touchWorker(params.workerId);
      }

      // ---- warnings ----------------------------------------------------------
      const warnings: string[] = [];
      if (kind === 'completion' && pathsRead.paths.length === 0) {
        warnings.push(`completion landing recorded with no paths for ${task.id} — check the wrapper's [skip] lines and task.unattributedPaths`);
      }
      const droppedTotal = pathsRead.dropped.length + inferredRead.dropped.length + touchedRead.dropped.length
        + (unattributedRead?.dropped.length ?? 0);
      if (droppedTotal > 0) {
        warnings.push(`${droppedTotal} path entr${droppedTotal === 1 ? 'y' : 'ies'} dropped (absolute, traversal or non-string)`);
      }
      if (pathsRead.truncated) warnings.push(`paths truncated to ${MAX_PATHS}`);

      // ---- chat --------------------------------------------------------------
      const unattributed = ownerGuardRefusal ? [] : unattributedRead?.paths ?? [];
      const lines: string[] = [];
      const shortSha = sha ? sha.slice(0, 12) : 'none';
      const pushedNote = pushed === false ? ', NOT pushed' : pushed === true ? ', pushed' : '';
      const detail = `${message ? ` — ${message}` : ''}`;
      switch (outcome) {
        case 'committed':
          lines.push(`📦 ${kind} commit recorded for ${task.id}: ${shortSha} on ${ref} — ${pathsRead.paths.length} path(s), ${inferredRead.paths.length} inferred, ${skipped.length} skipped, ${unattributed.length} unattributed${pushedNote}${duplicate ? ' (duplicate sha and kind, merged)' : ''}`);
          break;
        case 'nothing':
          lines.push(`ℹ️ ${kind} landing for ${task.id}: nothing to commit${code ? ` (${code})` : ''}${detail}`);
          break;
        case 'refused':
          lines.push(`⛔ ${kind} landing REFUSED for ${task.id}: ${code ?? 'no code'}${detail}`);
          break;
        case 'failed':
          lines.push(`❌ ${kind} landing FAILED for ${task.id}: ${code ?? 'no code'}${detail}`);
          break;
      }
      const rescueLanded = kind === 'rescue' && outcome === 'committed';
      if (rescueLanded) {
        lines.push(`MOE_RESCUE_REF task=${task.id} ref=${ref} sha=${sha} reason=${code ?? message ?? 'unknown'}`);
      }
      if (unattributed.length > 0) {
        const shown = unattributed.slice(0, UNRESOLVED_PATHS_SHOWN);
        const more = unattributed.length > shown.length ? ` … (+${unattributed.length - shown.length} more)` : '';
        lines.push(`MOE_ATTRIBUTION_UNRESOLVED task=${task.id}: ${shown.join(', ')}${more}`);
      }
      const held = heldContestedPaths(skipped, contested);
      if (held.length > 0) lines.push(heldContestedLine(task.id, held));
      const mergeHeld = mergeHeldLine(task.id, skipped);
      if (mergeHeld !== null) lines.push(mergeHeld);
      const partial = !ownerGuardRefusal && outcome === 'committed' && kind === 'completion'
        ? partialLandingPaths(task, pathsRead.paths, unattributed, skipped, held)
        : [];
      if (partial.length > 0) {
        lines.push(partialLandingLine(task.id, shortSha, partial));
        warnings.push(`MOE_PARTIAL_LANDING: ${partial.length} reported path(s) did not land; declare them on ${task.id}`);
      }
      try { await state.postSystemMessage(task.id, lines.join('\n')); } catch { /* never block tool */ }

      const alertGovernors = !ownerGuardRefusal
        && (unattributed.length > 0 || rescueLanded || held.length > 0 || mergeHeld !== null || partial.length > 0
          || (outcome !== 'committed' && outcome !== 'nothing'));
      if (alertGovernors) {
        const nowMs = Date.now();
        const last = governorAlertAt.get(task.id);
        if (last === undefined || nowMs - last >= GOVERNOR_ALERT_WINDOW_MS) {
          governorAlertAt.set(task.id, nowMs);
          try { await state.postToRoleChannel('governors', `⚠️ ${lines.join('\n')}`); } catch { /* never block tool */ }
        }
      }

      const finalCommits = Array.isArray(updated.commits) ? updated.commits : [];
      return {
        success: true,
        taskId: updated.id,
        ...(sha !== undefined ? { sha } : {}),
        kind,
        outcome,
        duplicate,
        commitCount: finalCommits.length,
        // Count, not the list: the union can run to dozens of paths and this
        // response lands in the agent's context on every landing of the task.
        filesModifiedCount: (updated.filesModified ?? []).length,
        addedPaths,
        ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
      };
    }
  };
}
