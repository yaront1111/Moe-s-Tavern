import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_MANIFEST_BYTES, parseToolboxManifest } from '../toolbox/manifest.js';
import { CURRENT_SCHEMA_VERSION } from '../types/schema.js';
import { toolboxTool } from './toolbox.js';
import { ToolTestHarness } from './toolTestHarness.js';

const ENTRY = 'tools/run.mjs';
const SOURCE = 'export {};\n';
const spec = (id: string, over: object = {}) => ({
  id, version: '1.2.0', entry: { path: ENTRY, sha256: createHash('sha256').update(SOURCE).digest('hex'), runtime: 'node' },
  environments: ['linux-x64'], arguments: [{ name: 'target', type: 'path' }], outcomes: ['diagnostics'], triggers: ['on-demand'],
  scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 }, ...over,
});
const manifest = (...tools: object[]): string => JSON.stringify({ protocol: 1, tools });

const h = new ToolTestHarness();
const manifestFile = (): string => path.join(h.testDir, 'moe-toolbox.json');
const setToolbox = (toolbox: unknown): void => { Object.assign(h.state.project!.settings, { toolbox }); };

/** Writes the manifest and approves each of its tools except the ones named. */
function declare(tools: object[], { disabled = [], unapproved = [] }: { disabled?: string[]; unapproved?: string[] } = {}): void {
  fs.writeFileSync(manifestFile(), manifest(...tools));
  const approvals = parseToolboxManifest(manifest(...tools)).tools.filter(({ id }) => !unapproved.includes(id))
    .map(({ id, identity }) => ({ project: 'proj-test', tool: id, identity }));
  setToolbox({ approvals, disabled });
}

const call = (args: unknown): Promise<unknown> => toolboxTool(h.state).handler(args, h.state);
/** The refusal's message, which a MoeError starts with its [CODE], or 'accepted'. */
const refusal = (args: unknown): Promise<string> => call(args).then(() => 'accepted', (error: Error) => error.message);
const row = (id: string, outcomes = ['diagnostics']) => ({ id, version: '1.2.0', outcomes });

beforeEach(async () => {
  h.init();
  h.setupMoeFolder({ schemaVersion: CURRENT_SCHEMA_VERSION });
  fs.mkdirSync(path.join(h.testDir, 'tools'));
  fs.writeFileSync(path.join(h.testDir, ENTRY), SOURCE);
  await h.state.load();
});
afterEach(() => { vi.restoreAllMocks(); h.cleanup(); });

describe('moe.toolbox', () => {
  it('a project without a manifest has an empty toolbox', async () => {
    expect(await call({ action: 'search' })).toEqual({ total: 0, tools: [] });
    expect(await refusal({ action: 'run', tool: 'lint' })).toMatch(/^\[TOOL_UNKNOWN\]/);
  });

  it('search counts every match, returns at most 20 and narrows by any-case id substring', async () => {
    declare(Array.from({ length: 25 }, (_, i) => spec(`lint-${i}`)));
    expect(await call({ action: 'search' })).toEqual({ total: 25, tools: Array.from({ length: 20 }, (_, i) => row(`lint-${i}`)) });
    expect(await call({ action: 'search', query: 'NT-24' })).toEqual({ total: 1, tools: [row('lint-24')] });
  });

  it('describe returns the call contract and nothing else', async () => {
    declare([spec('lint')]);
    expect(await call({ action: 'describe', tool: 'lint' })).toEqual({
      id: 'lint', version: '1.2.0', identity: parseToolboxManifest(manifest(spec('lint'))).tools[0].identity,
      outcomes: ['diagnostics'], arguments: [{ name: 'target', type: 'path', required: false }],
      scope: { read: ['src'], write: [] }, limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
    });
  });

  it.each([
    ['TOOL_DISABLED', {}, { disabled: ['off'] }],
    ['TOOL_NOT_APPROVED', {}, { unapproved: ['off'] }],
    ['TOOL_NOT_CALLABLE', { triggers: ['after-step', 'before-review'] }, {}],
  ])('%s: search omits the tool, describe and run refuse it', async (code, over, owner) => {
    declare([spec('off', over), spec('on')], owner);
    expect(await call({ action: 'search' })).toEqual({ total: 1, tools: [row('on')] });
    for (const action of ['describe', 'run']) expect(await refusal({ action, tool: 'off' })).toContain(`[${code}]`);
  });

  it.each([
    [undefined, true], ['worker-1', true], ['architect-1', false], ['qa-1', false], ['governor-1', false], ['someone', false], ['', false],
  ])('a patch tool for workerId %j: callable %s', async (workerId, callable) => {
    declare([spec('fix', { outcomes: ['patch'], scope: { read: ['src'], write: ['src'] } })]);
    expect(await call({ action: 'search', workerId })).toEqual({ total: callable ? 1 : 0, tools: callable ? [row('fix', ['patch'])] : [] });
    expect(await refusal({ action: 'describe', tool: 'fix', workerId })).toMatch(callable ? /^accepted$/ : /^\[TOOL_NOT_CALLABLE\]/);
    expect(await refusal({ action: 'run', tool: 'fix', workerId })).toMatch(callable ? /^\[TOOL_RUNNER_UNAVAILABLE\]/ : /^\[TOOL_NOT_CALLABLE\]/);
  });

  it('run verifies the source, then refuses because no runner exists', async () => {
    declare([spec('lint')]);
    const { identity } = parseToolboxManifest(manifest(spec('lint'))).tools[0];
    expect(await refusal({ action: 'run', tool: 'lint' })).toBe(
      `[TOOL_RUNNER_UNAVAILABLE] Tool lint 1.2.0 (${identity}) is approved, but this daemon cannot run toolbox tools yet`);
    fs.appendFileSync(path.join(h.testDir, ENTRY), '// edited\n');
    expect(await refusal({ action: 'run', tool: 'lint' })).toMatch(/^\[TOOL_SOURCE_DRIFT\]/);
    expect(toolboxTool(h.state).blocking).toBe(true); // that hashing must not hold the state mutex
  });

  it.each<[string, () => void, string]>([
    ['malformed', () => fs.writeFileSync(manifestFile(), '{'), 'manifest: not valid JSON'],
    ['not UTF-8', () => fs.writeFileSync(manifestFile(), manifest(spec('lint', { args: ['\xe9'] })), 'latin1'), 'moe-toolbox.json: must be UTF-8 text'],
    ['oversize', () => fs.writeFileSync(manifestFile(), manifest(spec('lint')).padEnd(MAX_MANIFEST_BYTES + 1)), 'manifest: larger than'],
    ['unreadable', () => { Object.assign(h.state, { projectPath: `${h.testDir}\0` }); }, 'moe-toolbox.json: cannot be read (ERR_INVALID_ARG_VALUE)'],
    ['directory', () => fs.mkdirSync(manifestFile()), 'moe-toolbox.json: must be a regular file, not a link'],
    // A junction needs no symlink right on Windows. Elsewhere the type is ignored and this links to a valid manifest.
    ['linked', () => fs.symlinkSync(manifestFile().replace('moe-toolbox', 'real'), manifestFile(), 'junction'), 'moe-toolbox.json: must be a regular file, not a link'],
  ])('%s manifest: refuses search instead of listing nothing', async (_kind, write, reason) => {
    fs.writeFileSync(path.join(h.testDir, 'real.json'), manifest(spec('lint')));
    write();
    expect(await refusal({ action: 'search' })).toContain(`[INVALID_INPUT] Invalid ${reason}`);
  });

  it('short reads neither pass an oversize manifest nor cut a valid one', async () => {
    declare([spec('lint', { args: ['\ufffd'] })]);
    const probe = await fs.promises.open(manifestFile());
    await probe.close();
    const handles = Object.getPrototypeOf(probe) as { read: (data: Buffer, offset: number, length: number, position?: number) => Promise<unknown> };
    const { read } = handles;
    const spy = vi.spyOn(handles, 'read').mockImplementation(function (this: unknown, data, offset, length, position) {
      return read.call(this, data, offset, Math.min(length, 1000), position);
    });
    // The last byte is not UTF-8, so reading past the first byte too many would give another reason.
    fs.writeFileSync(manifestFile(), `${manifest(spec('lint')).padEnd(MAX_MANIFEST_BYTES + 1)}\xff`, 'latin1');
    expect(await refusal({ action: 'search' })).toContain('[INVALID_INPUT] Invalid manifest: larger than');
    fs.writeFileSync(manifestFile(), manifest(spec('lint', { args: ['\ufffd'] })).padStart(MAX_MANIFEST_BYTES - 2)); // U+FFFD is 3 bytes
    expect(await call({ action: 'search' })).toEqual({ total: 1, tools: [row('lint')] });
    expect(new Set(spy.mock.contexts.map((handle) => (handle as fs.promises.FileHandle).fd))).toEqual(new Set([-1])); // both closed
  });

  it('a malformed settings.toolbox refuses search, even one that would match nothing or has no manifest', async () => {
    declare([spec('lint')]);
    setToolbox({ approvals: 'all' });
    expect(await refusal({ action: 'search', query: 'zzz' })).toContain('[INVALID_INPUT] Invalid toolbox.approvals');
    fs.rmSync(manifestFile());
    expect(await refusal({ action: 'search' })).toContain('[INVALID_INPUT] Invalid toolbox.approvals');
  });

  it.each([
    ['no arguments', undefined, 'action'],
    ['an unknown action', { action: 'approve' }, 'action'],
    ['a query over 64 characters', { action: 'search', query: 'q'.repeat(65) }, 'query'],
    ['no tool', { action: 'describe' }, 'tool'],
    ['a 500-character tool id', { action: 'run', tool: 'a'.repeat(500) }, 'tool'],
    ['a workerId that is not a string', { action: 'search', workerId: 7 }, 'workerId'],
  ])('refuses %s without echoing it', async (_what, args, field) => {
    declare([spec('lint')]);
    const message = await refusal(args);
    expect(message).toContain(`[INVALID_INPUT] Invalid ${field}: must `);
    expect(message.length).toBeLessThan(120);
  });
});
