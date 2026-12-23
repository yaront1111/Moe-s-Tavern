import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { prepareBoundPatch, readPatchFile, textOf } from '../context/recipes/docsLiteralReplace.js';
import { recipeKinds, type RecipeKind } from '../context/recipes/recipe.js';
import type { Project, RecipeDefinition, Task } from '../types/schema.js';
import { createToolExecutor } from './host.js';
import type { ToolExecution } from './invocation.js';
import { fields, parseToolboxManifest, projectPath, text, TOOL_ID } from './manifest.js';
import { runStructuralRule } from './structuralRules.js';
import { pinTool, type ToolApproval } from './trust.js';

const keys = ['path', 'originalSha256', 'expectedSha256', 'tool', 'identity'];
const digest = /^[a-f0-9]{64}$/;
const statement = /^(?:import|export|from)[ \t]+(?=\S)(?:[^\p{Cc}\p{Cs}\u2028\u2029]|\t)+$/u;

function parameters({ kind, params }: RecipeDefinition) {
  try {
    const imports = kind === 'import-replace';
    const p = fields('params', params, imports ? [...keys, 'before', 'after'] : keys);
    const path = projectPath('path', p.path), tool = text('tool', p.tool, TOOL_ID);
    const identity = text('identity', p.identity, /^sha256:[a-f0-9]{64}$/);
    const originalSha256 = text('originalSha256', p.originalSha256, digest);
    const expectedSha256 = text('expectedSha256', p.expectedSha256, digest);
    if (originalSha256 === expectedSha256) return null;
    const literal = imports ? { before: text('before', p.before, statement), after: text('after', p.after, statement) } : null;
    if (literal && literal.before === literal.after) return null;
    return { path, tool, identity, originalSha256, expectedSha256, literal };
  } catch { return null; }
}

type Source = NonNullable<ReturnType<typeof parameters>> & { content: string };
const hooks = {
  validateDefinition: def => parameters(def) ? null : 'patch-definition-invalid',
  validateInputs: inputs => Object.keys(inputs).length ? 'patch-inputs-invalid' : null,
  async assessSource(root, commit, _inputs, def) {
    const params = parameters(def);
    if (!params) return { ok: false, reason: 'patch-definition-invalid' };
    const content = textOf(await readPatchFile(root, commit, params.path));
    if (content === null || hash('sha256', content) !== params.originalSha256) return { ok: false, reason: 'patch-source-mismatch' };
    return { ok: true, assessment: { ...params, content } };
  },
  instantiate(_inputs, def, assessment, commit) {
    const { path, originalSha256, expectedSha256, tool, identity } = assessment as Source;
    const checkRefs = def.requiredChecks.map(check => check.command);
    const intendedBehavior = 'Apply ' + def.kind + ' to ' + path + ' with ' + tool + ' ' + identity + '.';
    const description = intendedBehavior + ' Expect sha256 ' + expectedSha256 + '; change nothing else.'
      + ' For error handling, stop on any mismatch. Run each test: ' + checkRefs.join('; ');
    return { ok: true, steps: [{ description, affectedFiles: [path] }], executionContract: {
      intendedBehavior, approvedScope: [path], checkRefs, acceptanceCriteria: [path + ' hashes to sha256 ' + expectedSha256 + '.'],
      sourceAssumptions: [path + ' at ' + commit + ' hashes to sha256 ' + originalSha256 + '.'],
    } };
  },
} satisfies Omit<RecipeKind, 'name'>;

type Run = {
  project: Pick<Project, 'id' | 'settings'>; environments: readonly string[];
  job: { workspace: { path: string }; owner: NonNullable<ToolExecution['owner']>; baseTree: string };
};

async function produce(projectPath: string, commit: string, source: Source, { project, environments, job }: Run) {
  const json = textOf(await readPatchFile(projectPath, commit, 'moe-toolbox.json'));
  if (!json || !job.owner || !environments.length) return null;
  const pin = await pinTool({ projectRoot: projectPath, project, manifest: parseToolboxManifest(json), toolId: source.tool });
  const { tool } = pin, { path, literal, identity } = source;
  if (tool.identity !== identity || tool.arguments.some(arg => arg.required)) return null;
  if (!literal && (!tool.outcomes.includes('patch') || tool.scope.write.length !== 1 || tool.scope.write[0] !== path)) return null;
  const input = { projectPath, commit, pin, args: {}, workspace: job.workspace.path, owner: job.owner,
    candidateTree: job.baseTree, environments };
  const execute = createToolExecutor(projectPath);
  const { result, preview } = literal ? await runStructuralRule(input, execute) : { result: await execute(input), preview: null };
  const { outcome, exitCode, environment, stdout } = result;
  if (outcome !== 'completed' || exitCode !== 0 || !environment || !environments.includes(environment)
    || result.source?.commit !== commit || result.source.tree !== job.baseTree) return null;
  if (!literal) return Buffer.isBuffer(stdout) && stdout.length <= tool.limits.maxOutputBytes && isUtf8(stdout)
    && !stdout.includes(0) ? Buffer.from(stdout) : null;

  // EX-11 checks the unique structural span. Only the committed recipe can supply replacement text.
  if (!preview || preview.path !== path || preview.commit !== commit || preview.rule.identity !== identity
    || preview.before !== literal.before || preview.after !== literal.after
    || preview.originalSha256 !== source.originalSha256 || preview.expectedSha256 !== source.expectedSha256) return null;
  const bytes = Buffer.from(source.content), { start, end } = preview.byteOffset;
  return Buffer.concat([bytes.subarray(0, start), Buffer.from(literal.after), bytes.subarray(end)]);
}

function register(name: string) {
  const kind = { name, ...hooks };
  recipeKinds.set(name, kind);
  async function prepare(root: string, task: Task, run: Run) {
    let producer: Pick<ToolApproval, 'tool' | 'identity'> | undefined;
    const patch = await prepareBoundPatch(root, task, kind, async (dir, commit, inputs, def) => {
      const source = await kind.assessSource(dir, commit, inputs, def);
      if (!source.ok) return source;
      const { assessment } = source;
      producer = { tool: assessment.tool, identity: assessment.identity };
      return { ...source, path: assessment.path, originalSha256: assessment.originalSha256,
        produce: () => produce(dir, commit, assessment, run) };
    });
    return patch.ok && producer ? { ...patch, producer } : { ok: false as const, reason: 'patch-preparation-refused' };
  }
  return { name, prepare };
}
export const formatFile = register('format-file');
export const importReplace = register('import-replace');
