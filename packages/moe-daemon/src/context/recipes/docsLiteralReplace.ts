/**
 * The docs-literal-replace recipe kind (CQ-C09): replace one unique literal in one committed *.md file that the
 * definition's params.allowedPaths cover. Hooks read committed bytes only (readRepositorySource), never the worktree,
 * and never throw: every failure is a docs-replace-* refusal, so C08 falls back to ordinary planning.
 * Importing this module registers the kind.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { measureRequiredCheckSnapshot, readRequiredCheckSnapshot } from '../../delivery/requiredChecks.js';
import type { RecipeDefinition, RecipeInstance, Task } from '../../types/schema.js';
import { normalizeAffectedFile } from '../../util/affectedFiles.js';
import { openProjectGit } from '../../util/cachedPlanPaths.js';
import { MAX_STEP_DESCRIPTION_CHARS } from '../../util/planSize.js';
import { readRepositorySource, SOURCE_LIMITS, type SourceItem } from '../repositorySource.js';
import {
  loadDefinitions, readRecipeInstance, recipeDefinitionDigest, recipeInputsDigest, recipeKinds, recipeRequiredChecks,
  type RecipeInputs, type RecipeKind,
} from './recipe.js';

type Inputs = { path: string; originalSha256: string; oldText: string; newText: string };
type Assessment = { oid: string; offset: number; expectedSha256: string };
type Refusal = { ok: false; reason: string; detail?: string };
type Proposal = { ok: true; path: string; originalSha256: string; assessment: { expectedSha256: string };
  produce(): Buffer | Promise<Buffer | null> };
const INPUT_KEYS = ['newText', 'oldText', 'originalSha256', 'path'];
const MAX_TEXT_CHARS = 2000;
const MAX_ALLOWED_PATHS = 16;
const MAX_DIFF_BYTES = 1048576;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const RAW_HEADER = /^:[0-7]{6} [0-7]{6} (?:[0-9a-f]{40} [0-9a-f]{40}|[0-9a-f]{64} [0-9a-f]{64}) [ADMTUX]$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const no = (reason: string, detail?: string): Refusal =>
  ({ ok: false, reason: `docs-replace-${reason}`, ...(detail === undefined ? {} : { detail }) });
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const wellFormed = (text: string) => Buffer.from(text, 'utf8').toString('utf8') === text;
const isMoe = (p: string) => /^\.moe(?:\/|$)/i.test(p);
const replaceAt = (content: string, offset: number, { oldText, newText }: Inputs) =>
  content.slice(0, offset) + newText + content.slice(offset + oldText.length);

/** A canonical repo-relative path: what normalizeAffectedFile returns unchanged, with no control characters. */
function canonicalPath(p: unknown): p is string {
  try { return typeof p === 'string' && !CONTROL.test(p) && wellFormed(p) && normalizeAffectedFile(p) === p; } catch { return false; }
}
/** params is exactly {allowedPaths}: 1-16 canonical prefixes, none under .moe; else null. */
function allowedPaths(def: RecipeDefinition): string[] | null {
  const params = def.params;
  if (!params || Object.keys(params).join() !== 'allowedPaths' || !Array.isArray(params.allowedPaths)) return null;
  const list: unknown[] = params.allowedPaths;
  return list.length >= 1 && list.length <= MAX_ALLOWED_PATHS && list.every(p => canonicalPath(p) && !isMoe(p)) ? list as string[] : null;
}
/** The committed item at `path`, or null when Git or IO failed. */
export async function readPatchFile(projectRoot: string, commit: string, path: string): Promise<SourceItem | null> {
  try {
    return (await readRepositorySource(projectRoot, commit, [{ id: 'doc', purpose: 'source', op: 'read', path }])).items[0] ?? null;
  } catch { return null; }
}
/** Whole UTF-8 text of a regular 100644 file; symlinks, gitlinks, binary, truncated and missing files have none. */
export const textOf = (item: SourceItem | null) =>
  item?.status === 'served' && item.mode === '100644' && typeof item.content === 'string' ? item.content : null;

async function replacement(projectRoot: string, commit: string, raw: RecipeInputs):
  Promise<(Proposal & { assessment: Assessment }) | Refusal> {
  const inputs = raw as Inputs;
  const item = await readPatchFile(projectRoot, commit, inputs.path);
  const content = textOf(item);
  if (content === null || !item?.oid) return no('source-unavailable');
  // The provider decodes fatal UTF-8 and keeps a BOM, so re-encoding gives back the committed bytes.
  if (sha256(content) !== inputs.originalSha256) return no('hash-mismatch');
  const offset = content.indexOf(inputs.oldText);
  if (offset < 0) return no('old-text-missing');
  // From offset + 1, so an overlapping repeat ('aa' in 'aaa') counts too.
  if (content.indexOf(inputs.oldText, offset + 1) >= 0) return no('old-text-ambiguous');
  const bytes = Buffer.from(replaceAt(content, offset, inputs), 'utf8');
  // The post-patch check must be able to read the whole patched file.
  if (bytes.length > SOURCE_LIMITS.maxFileBytes) return no('source-unavailable');
  return { ok: true, path: inputs.path, originalSha256: inputs.originalSha256,
    assessment: { oid: item.oid, offset, expectedSha256: sha256(bytes) }, produce: () => bytes };
}

async function assessSource(projectRoot: string, commit: string, raw: RecipeInputs):
  Promise<{ ok: true; assessment: Assessment } | Refusal> {
  const result = await replacement(projectRoot, commit, raw);
  return result.ok ? { ok: true, assessment: result.assessment } : result;
}

function instantiate(raw: RecipeInputs, def: RecipeDefinition, assessment: unknown, commit: string) {
  const { path, originalSha256, oldText, newText } = raw as Inputs;
  const { oid, offset, expectedSha256 } = assessment as Assessment;
  const commands = def.requiredChecks.map(check => check.command);
  const description = [
    `Replace the single literal ${JSON.stringify(oldText)} in ${path} with ${JSON.stringify(newText)} (UTF-16 offset ${offset}).`,
    `Afterwards ${path} must hash to sha256 ${expectedSha256}; change nothing else, in this file or any other.`,
    `For error handling: if ${path} no longer hashes to sha256 ${originalSha256}, or the literal is not in it exactly once, `
      + 'stop and call moe.report_blocked rather than edit.',
    `Then run each required test: ${commands.join('; ')}.`,
  ].join('\n');
  // Refuse rather than truncate: a clipped literal would instruct a different edit.
  if (description.length > MAX_STEP_DESCRIPTION_CHARS) return no('plan-too-large');
  return { ok: true as const, steps: [{ description, affectedFiles: [path] }], executionContract: {
    intendedBehavior: `Replace one literal in ${path}; every other byte stays as committed.`,
    acceptanceCriteria: [`${path} hashes to sha256 ${expectedSha256}.`, `No path other than ${path} changes.`],
    approvedScope: [path],
    sourceAssumptions: [`${path} at commit ${commit}: blob ${oid}, sha256 ${originalSha256}, the literal once at UTF-16 offset ${offset}.`],
    checkRefs: commands,
  } };
}

function bindingRefusal(kind: RecipeKind, instance: RecipeInstance, definition: RecipeDefinition): Refusal | null {
  if (definition.kind !== kind.name || instance.kind !== definition.kind || instance.recipeId !== definition.id
      || instance.recipeVersion !== definition.version || instance.definitionDigest !== recipeDefinitionDigest(definition)) {
    return no('recipe-mismatch');
  }
  if (instance.inputsDigest !== recipeInputsDigest(definition, instance.inputs)
      || kind.validateDefinition(definition) !== null || kind.validateInputs(instance.inputs, definition) !== null) return no('inputs-changed');
  return null;
}

/** Prepare from the bound commit only. This is neither plan approval nor verification evidence. */
export async function prepareDocsPatch(projectRoot: string, task: Task) {
  return prepareBoundPatch(projectRoot, task, docsLiteralReplace, replacement);
}

/** No external producer runs until the committed definition, scope, contract and protected pins all agree. */
export async function prepareBoundPatch(projectRoot: string, task: Task, kind: RecipeKind,
  propose: (root: string, commit: string, inputs: RecipeInputs, definition: RecipeDefinition) => Promise<Proposal | Refusal>) {
  try {
    const instance = readRecipeInstance(task);
    if (!instance) return no('instance-unavailable');
    if (recipeKinds.get(instance.kind) !== kind) return no('recipe-mismatch');
    const definitions = await loadDefinitions(projectRoot, instance.commit);
    if (!Array.isArray(definitions)) return no('definition-unavailable');
    const definition = definitions.find(d => d.id === instance.recipeId);
    if (!definition) return no('recipe-mismatch');
    const requiredChecks = recipeRequiredChecks(definition);
    const refusal = bindingRefusal(kind, instance, definition);
    if (refusal) return refusal;
    const source = await propose(projectRoot, instance.commit, instance.inputs, definition);
    if (!source.ok) return source;
    const plan = kind.instantiate(instance.inputs, definition, source.assessment, instance.commit);
    if (!plan.ok) return plan;
    const measured = await measureRequiredCheckSnapshot(projectRoot, requiredChecks, instance.commit);

    // Check the task together after the last Git read. Step text is not an input to the patch.
    if (!isDeepStrictEqual(readRecipeInstance(task), instance)) return no('instance-unavailable');
    const [step] = task.implementationPlan;
    if (task.implementationPlan.length !== 1 || !isDeepStrictEqual(step?.affectedFiles, plan.steps[0].affectedFiles)
        || (step.newFiles !== undefined && !isDeepStrictEqual(step.newFiles, []))) return no('scope-mismatch');
    if (!isDeepStrictEqual(task.executionContract, { ...plan.executionContract, requiredChecks })) return no('contract-mismatch');
    if (!isDeepStrictEqual(readRequiredCheckSnapshot(task), measured)) return no('snapshot-mismatch');

    const { path, originalSha256, assessment: { expectedSha256 } } = source;
    const bytes = await source.produce();
    if (!bytes || bytes.length > SOURCE_LIMITS.maxFileBytes || sha256(bytes) !== expectedSha256) return no('output-mismatch');
    return {
      ok: true as const, baseCommit: instance.commit,
      edit: { path, originalSha256, expectedSha256, bytes },
      verify: (postCommit: string) => verifyPostpatch(projectRoot, instance.commit, postCommit, path, expectedSha256),
    };
  } catch { return no('prepare-unavailable'); }
}

/** Changed leaves between two commits, or null when Git failed or printed anything unparsable. */
async function changedPaths(projectRoot: string, base: string, post: string, includeTrees: boolean): Promise<string[] | null> {
  try {
    const git = await openProjectGit(projectRoot);
    const raw = await git('diff-tree', ['diff-tree', '-r', ...(includeTrees ? ['-t'] : []), '-z', '--raw', '--no-renames',
      '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', `${base}^{commit}`, `${post}^{commit}`], { maxBuffer: MAX_DIFF_BYTES });
    if (raw && !raw.endsWith('\0')) return null;
    const fields = raw ? raw.slice(0, -1).split('\0') : [];
    if (fields.length % 2 || !fields.every((field, index) => (index % 2 ? field !== '' : RAW_HEADER.test(field)))) return null;
    const paths = fields.filter((_, index) => index % 2 === 1);
    if (!includeTrees) return paths;
    // -t exposes empty subtrees as well as every enclosing tree. Drop only parents of another change:
    // for a valid patch these can only be ancestors of the document present in both commits.
    const parents = new Set(paths.map(p => p.slice(0, p.lastIndexOf('/') + 1)));
    return paths.filter(p => !parents.has(`${p}/`));
  } catch { return null; }
}

/**
 * The candidate postCommit against the bound instance. postCommit must hold only this task's changes on top of
 * instance.commit: two exact commits are compared, never a range, so interleaved peer commits fail closed as extra
 * edits. Only the ordinary hook supplies a taskId to exempt its wrapper-landed board record. A machine candidate
 * must contain the document edit alone.
 */
async function assessPostpatch(projectRoot: string, ctx: { taskId?: string; instance: RecipeInstance; definition: RecipeDefinition;
  postCommit: string }): Promise<{ ok: true } | Refusal> {
  try {
    const { taskId, instance, definition, postCommit } = ctx;
    const refusal = bindingRefusal(docsLiteralReplace, instance, definition);
    if (refusal) return refusal;
    if (!COMMIT.test(postCommit) || !COMMIT.test(instance.commit)) return no('postpatch-unavailable');
    const inputs = instance.inputs as Inputs;
    const original = await assessSource(projectRoot, instance.commit, inputs);
    return verifyPostpatch(projectRoot, instance.commit, postCommit, inputs.path,
      original.ok ? original.assessment.expectedSha256 : original, taskId);
  } catch { return no('postpatch-unavailable'); }
}

async function verifyPostpatch(projectRoot: string, base: string, postCommit: string, path: string,
  expected: string | Refusal, taskId?: string): Promise<{ ok: true } | Refusal> {
  try {
    if (!COMMIT.test(postCommit)) return no('postpatch-unavailable');
    const changed = await changedPaths(projectRoot, base, postCommit, taskId === undefined);
    if (!changed) return no('postpatch-unavailable');
    const board = taskId === undefined ? undefined : `.moe/tasks/${taskId}.json`;
    const extra = changed.filter(p => p !== path && p !== board);
    if (extra.length) return no('extra-edits', extra.slice(0, 20).join(', '));
    if (!changed.includes(path)) return no('patch-missing');
    if (typeof expected !== 'string') return no(expected.reason === 'docs-replace-source-unavailable' ? 'postpatch-unavailable' : 'postpatch-mismatch');
    const post = await readPatchFile(projectRoot, postCommit, path);
    if (!post || post.status === 'unavailable') return no('postpatch-unavailable');
    const content = textOf(post);
    return content !== null && sha256(content) === expected ? { ok: true } : no('postpatch-mismatch');
  } catch { return no('postpatch-unavailable'); }
}

export const docsLiteralReplace = {
  name: 'docs-literal-replace',
  validateDefinition: (def: RecipeDefinition) => (allowedPaths(def) ? null : 'docs-replace-definition-invalid'),
  validateInputs(inputs: RecipeInputs, def: RecipeDefinition): string | null {
    const prefixes = allowedPaths(def);
    if (!prefixes) return 'docs-replace-definition-invalid';
    if (Object.keys(inputs).sort().join() !== INPUT_KEYS.join() || !Object.values(inputs).every(v => typeof v === 'string')) {
      return 'docs-replace-inputs-invalid';
    }
    const { path, originalSha256, oldText, newText } = inputs as Inputs;
    if (!canonicalPath(path) || !/^[0-9a-f]{64}$/.test(originalSha256) || !oldText || oldText.length > MAX_TEXT_CHARS
        || newText.length > MAX_TEXT_CHARS || [oldText, newText].some(t => t.includes('\0') || !wellFormed(t)) || newText === oldText) {
      return 'docs-replace-inputs-invalid';
    }
    // Whole segments: 'docs' covers docs/a.md, never docsx/a.md.
    return path.endsWith('.md') && !isMoe(path) && prefixes.some(p => path === p || path.startsWith(`${p}/`))
      ? null : 'docs-replace-path-not-allowed';
  },
  assessSource,
  instantiate,
  assessPostpatch,
} satisfies RecipeKind;

recipeKinds.set(docsLiteralReplace.name, docsLiteralReplace);
