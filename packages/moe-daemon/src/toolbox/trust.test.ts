import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_MAX_BYTES } from '../context/snapshotManifest.js';
import { StateManager } from '../state/StateManager.js';
import { ToolTestHarness } from '../tools/toolTestHarness.js';
import { CURRENT_SCHEMA_VERSION, type Project } from '../types/schema.js';
import { MoeError } from '../util/errors.js';
import { parseToolboxManifest, type ToolboxManifest } from './manifest.js';
import { assertToolTrusted, pinTool, readToolboxTrust, type ToolPin } from './trust.js';

const ENTRY = 'tools/lint.mjs';
const CONFIG = 'tools/lint.json';
const V1 = 'export const version = 1;\n';
const V2 = 'export const version = 2;\n';
const RULES = '{"rules":[]}\n';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The project's manifest, declaring one tool 'lint' whose entry holds source. */
const manifestOf = (source: string): ToolboxManifest => parseToolboxManifest(JSON.stringify({
  protocol: 1,
  tools: [{
    id: 'lint', version: '1.0.0', entry: { path: ENTRY, sha256: sha(source), runtime: 'node' },
    configs: [{ path: CONFIG, sha256: sha(RULES) }],
    environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
    scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
  }],
}));
const [M1, M2] = [manifestOf(V1), manifestOf(V2)];
const [ID1, ID2] = [M1.tools[0].identity, M2.tools[0].identity];
const approval = (project: string, identity = ID1, tool = 'lint') => ({ project, tool, identity });

const harnesses: ToolTestHarness[] = [];
afterEach(() => harnesses.splice(0).forEach(h => h.cleanup()));

/** What the owner does: edit settings.toolbox in .moe/project.json, which the file watcher then reloads. */
async function ownerSets(h: ToolTestHarness, toolbox: unknown): Promise<void> {
  const file = path.join(h.moePath, 'project.json');
  const project = JSON.parse(fs.readFileSync(file, 'utf8')) as { settings: object };
  fs.writeFileSync(file, JSON.stringify({ ...project, settings: { ...project.settings, toolbox } }));
  await h.state.load();
}

/** A loaded project holding V1 of the tool, with nothing approved. */
async function projectNamed(id: string): Promise<ToolTestHarness> {
  const h = new ToolTestHarness();
  harnesses.push(h);
  h.init();
  h.setupMoeFolder({ id, schemaVersion: CURRENT_SCHEMA_VERSION });
  fs.mkdirSync(path.join(h.testDir, 'tools'));
  fs.writeFileSync(path.join(h.testDir, ENTRY), V1);
  fs.writeFileSync(path.join(h.testDir, CONFIG), RULES);
  await h.state.load();
  return h;
}
const projectOf = (h: ToolTestHarness): Project => h.state.project as Project;

/** The refusal's message, or 'accepted'. Every refusal must be a MoeError. */
async function outcome(run: () => unknown): Promise<string> {
  try {
    await run();
    return 'accepted';
  } catch (error) {
    expect(error).toBeInstanceOf(MoeError);
    return (error as MoeError).message;
  }
}

describe('settings.toolbox', () => {
  const approvals = (over: object) => ({ approvals: [approval('proj-a'), { ...approval('proj-a'), ...over }] });

  it.each([undefined, null, {}, { toolbox: null }, { toolbox: {} }])('%j approves and disables nothing', settings => {
    expect(readToolboxTrust(settings)).toEqual({ approvals: [], disabled: [] });
  });

  it('accepts the largest lists and longest project id', () => {
    const toolbox = { approvals: Array(256).fill(approval('p'.repeat(128))), disabled: Array(64).fill('lint') };
    expect(readToolboxTrust({ toolbox })).toEqual(toolbox);
  });

  it.each<[string, unknown]>([
    ['toolbox: ', []],
    ['extra: is not a supported toolbox ', { extra: 1 }],
    ['toolbox.approvals: ', { approvals: null }],
    ['toolbox.approvals: ', { approvals: Array(257).fill(approval('proj-a')) }],
    ['toolbox.approvals[0]: ', { approvals: ['lint'] }],
    ['extra: is not a supported toolbox.approvals[1] ', approvals({ extra: 1 })],
    ['toolbox.approvals[1].project: ', approvals({ project: undefined })],
    ['toolbox.approvals[1].project: ', approvals({ project: ' ' })],
    ['toolbox.approvals[1].project: ', approvals({ project: 'p'.repeat(129) })],
    ['toolbox.approvals[1].project: ', approvals({ project: 'proj\na' })],
    ['toolbox.approvals[1].tool: ', approvals({ tool: 'Lint' })],
    ['toolbox.approvals[1].identity: ', approvals({ identity: ID1.toUpperCase() })],
    ['toolbox.approvals[1].identity: ', approvals({ identity: [ID1] })],
    ['toolbox.disabled: ', { disabled: 'lint' }],
    ['toolbox.disabled: ', { disabled: Array(65).fill('lint') }],
    ['toolbox.disabled[1]: ', { disabled: ['lint', 'l'.repeat(65)] }],
  ])('refuses at "%s"', async (at, toolbox) => {
    const refused = `[INVALID_INPUT] Invalid ${at}`;
    expect((await outcome(() => readToolboxTrust({ toolbox }))).slice(0, refused.length)).toBe(refused);
  });
});

describe('tool trust', () => {
  const trust = (toolbox: unknown, toolId = 'lint') => outcome(() =>
    assertToolTrusted({ id: 'proj-a', settings: { toolbox } as unknown as Project['settings'] }, M1, toolId));

  it('refuses an unknown or disabled tool, approved or not', async () => {
    const approvals = [approval('proj-a')];
    expect(await trust({ approvals }, 'x'.repeat(500))).toBe(`[TOOL_UNKNOWN] The toolbox manifest has no tool "${'x'.repeat(39)}…`);
    expect(await trust({ approvals, disabled: ['lint'] })).toBe('[TOOL_DISABLED] The project owner disabled tool lint in settings.toolbox');
  });

  it('refuses an unapproved tool or identity, naming the entry the owner would add', async () => {
    const refused = (note: string) => `[TOOL_NOT_APPROVED] Tool lint 1.0.0 is not approved for this project${note}. `
      + `Only the project owner approves it, by adding ${JSON.stringify(approval('proj-a'))} to settings.toolbox.approvals`;
    expect(await trust(undefined)).toBe(refused(''));
    expect(await trust({ approvals: [approval('proj-a', ID1, 'other')] })).toBe(refused(''));
    expect(await trust({ approvals: [approval('proj-a', ID2)] })).toBe(refused(' (a different identity of it is)'));
  });

  it('keeps two projects from borrowing an approval of the same tool', async () => {
    const [a, b] = [await projectNamed('proj-a'), await projectNamed('proj-b')];
    const trusted = (h: ToolTestHarness) => outcome(() => assertToolTrusted(projectOf(h), M1, 'lint'));
    await ownerSets(a, { approvals: [approval('proj-a')] });
    expect(assertToolTrusted(projectOf(a), M1, 'lint')).toEqual(M1.tools[0]);
    expect(await trusted(b)).toMatch(/^\[TOOL_NOT_APPROVED\] /);
    await ownerSets(b, { approvals: [approval('proj-a')] });
    expect(await trusted(b)).toMatch(/^\[TOOL_NOT_APPROVED\] .*"project":"proj-b"/);
    await ownerSets(b, { approvals: [approval('proj-a'), approval('proj-b')] });
    expect(await trusted(b)).toBe('accepted');
  });
});

describe('tool pins', () => {
  const pin = (h: ToolTestHarness, manifest = M1): Promise<ToolPin> =>
    pinTool({ projectRoot: h.testDir, project: projectOf(h), manifest, toolId: 'lint' });
  const pinOf = (manifest: ToolboxManifest, source: string): ToolPin => ({
    projectId: 'proj-a', tool: manifest.tools[0],
    entry: { path: ENTRY, sha256: sha(source), data: Buffer.from(source) },
    configs: [{ path: CONFIG, sha256: sha(RULES), data: Buffer.from(RULES) }],
  });
  const write = (h: ToolTestHarness, file: string, text: string) => fs.writeFileSync(path.join(h.testDir, file), text);
  const approvedProject = async (): Promise<ToolTestHarness> => {
    const h = await projectNamed('proj-a');
    await ownerSets(h, { approvals: [approval('proj-a')] });
    return h;
  };

  it.each<[string, string, (h: ToolTestHarness) => void]>([
    ['changed entry bytes', `${ENTRY} does not match the sha256 the manifest declares`, h => write(h, ENTRY, V2)],
    ['changed config bytes', `${CONFIG} does not match the sha256 the manifest declares`, h => write(h, CONFIG, '{"rules":{}}\n')],
    ['a missing entry', `${ENTRY} cannot be read (ENOENT)`, h => fs.rmSync(path.join(h.testDir, ENTRY))],
    ['a directory', `${ENTRY} is not a regular file`, h => {
      fs.rmSync(path.join(h.testDir, ENTRY));
      fs.mkdirSync(path.join(h.testDir, ENTRY));
    }],
    // Same bytes behind the link. A junction needs no symlink right, so this runs on every host.
    ['a link on the path', `${ENTRY} resolves to another path`, h => {
      fs.renameSync(path.join(h.testDir, 'tools'), path.join(h.testDir, 'moved'));
      fs.symlinkSync(path.join(h.testDir, 'moved'), path.join(h.testDir, 'tools'), 'junction');
    }],
    // The config alone fits the limit; the entry read before it does not leave room.
    ['too many bytes in total', `${CONFIG} takes the tool past ${SNAPSHOT_MAX_BYTES} bytes`,
      h => fs.truncateSync(path.join(h.testDir, CONFIG), SNAPSHOT_MAX_BYTES)],
  ])('refuses %s', async (_name, reason, drift) => {
    const h = await approvedProject();
    drift(h);
    expect(await outcome(() => pin(h))).toBe(`[TOOL_SOURCE_DRIFT] Tool lint: ${reason}`);
  });

  it('keeps an in-flight pin at V1 while the owner disables the tool and moves it to V2', async () => {
    const h = await approvedProject();
    const running = await pin(h);
    await ownerSets(h, { approvals: [approval('proj-a')], disabled: ['lint'] });
    expect(await outcome(() => pin(h))).toMatch(/^\[TOOL_DISABLED\] /);
    write(h, ENTRY, V2);
    await ownerSets(h, { approvals: [approval('proj-a')] });
    expect(await outcome(() => pin(h, M2))).toMatch(/^\[TOOL_NOT_APPROVED\] /);
    await ownerSets(h, { approvals: [approval('proj-a'), approval('proj-a', ID2)] });
    expect(await pin(h, M2)).toEqual(pinOf(M2, V2));
    expect(running).toEqual(pinOf(M1, V1));
    const { tool, entry, configs } = running;
    for (const part of [running, tool, tool.limits, tool.scope.read, tool.configs[0], entry, configs, configs[0]]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(Object.isFrozen(M1.tools[0])).toBe(false);
  });

  it('survives a daemon restart, and no settings update can change it', async () => {
    const h = await projectNamed('proj-a');
    const restart = async () => {
      h.state = new StateManager({ projectPath: h.testDir });
      await h.state.load();
    };
    const toolbox = { approvals: [approval('proj-a')], disabled: ['format'] };
    await ownerSets(h, toolbox);
    expect(await outcome(() => h.state.updateSettings({ toolbox: {} } as object))).toMatch(/^\[INVALID_INPUT\] Invalid toolbox: /);
    await h.state.updateSettings({ approvalMode: 'SPEED' });
    await restart();
    expect(projectOf(h).settings).toMatchObject({ approvalMode: 'SPEED', toolbox });
    expect(await pin(h)).toEqual(pinOf(M1, V1));
    await ownerSets(h, { ...toolbox, disabled: ['lint'] });
    await restart();
    expect(await outcome(() => pin(h))).toMatch(/^\[TOOL_DISABLED\] /);
  });

  it('rolls back by dropping an approval or by restoring an approved source', async () => {
    const h = await approvedProject();
    write(h, ENTRY, V2);
    await ownerSets(h, { approvals: [approval('proj-a'), approval('proj-a', ID2)] });
    expect((await pin(h, M2)).tool.identity).toBe(ID2);
    await ownerSets(h, { approvals: [approval('proj-a')] });
    expect(await outcome(() => pin(h, M2))).toMatch(/^\[TOOL_NOT_APPROVED\] /);
    write(h, ENTRY, V1);
    expect(await pin(h)).toEqual(pinOf(M1, V1));
  });
});
