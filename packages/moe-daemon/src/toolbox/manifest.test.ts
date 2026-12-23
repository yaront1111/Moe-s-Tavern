import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MoeError } from '../util/errors.js';
import { parseToolboxManifest } from './manifest.js';

type Json = Record<string, unknown>;
const SHA = 'a'.repeat(64);
const MAX_BYTES = 262_144;

const tool = (over: Json = {}): Json => ({
  id: 'lint',
  version: '1.0.0',
  entry: { path: 'tools/lint.mjs', sha256: SHA, runtime: 'node' },
  environments: ['linux-x64'],
  outcomes: ['diagnostics'],
  triggers: ['on-demand'],
  scope: { read: ['src'], write: [] },
  limits: { timeoutMs: 60_000, maxOutputBytes: 65_536, maxCpuSeconds: 60 },
  ...over,
});
const manifest = (...tools: unknown[]): string => JSON.stringify({ protocol: 1, tools });
const times = <T>(count: number, item: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => item(i));

/** The refusal message, or 'accepted'. Every refusal must be an INVALID_INPUT MoeError. */
function outcome(text: string): string {
  try {
    parseToolboxManifest(text);
    return 'accepted';
  } catch (error) {
    expect(error).toBeInstanceOf(MoeError);
    expect((error as MoeError).codeName).toBe('INVALID_INPUT');
    return (error as MoeError).message.replace('[INVALID_INPUT] Invalid ', '');
  }
}

const IDENTITY = expect.stringMatching(/^sha256:[0-9a-f]{64}$/);
const identityOf = (text: string, index = 0): string => parseToolboxManifest(text).tools[index].identity;

describe('toolbox manifests of two projects', () => {
  const limits = { timeoutMs: 120_000, maxOutputBytes: 1_048_576, maxCpuSeconds: 90 };
  const typescriptRepo = manifest(
    {
      id: 'type-check', version: '5.9.2', entry: { path: 'tools/typecheck.mjs', sha256: SHA, runtime: 'node' },
      args: ['--project', 'tsconfig.json'],
      configs: [{ path: 'tsconfig.json', sha256: 'c'.repeat(64) }, { path: 'package.json', sha256: 'b'.repeat(64) }],
      environments: ['linux-x64', 'linux-arm64'],
      arguments: [{ name: 'target', type: 'path', required: true }, { name: 'strict', type: 'boolean' }],
      outcomes: ['summary', 'diagnostics'], triggers: ['on-demand', 'after-step'],
      scope: { read: ['src', 'packages/web'], write: [] }, limits,
    },
    {
      id: 'format', version: '1.0.0', entry: { path: 'tools/format.mjs', sha256: 'd'.repeat(64), runtime: 'node' },
      environments: ['linux-x64'], outcomes: ['patch'], triggers: ['before-review'],
      scope: { read: ['src'], write: ['src'] }, limits,
    },
  );
  const pythonService = manifest(
    {
      id: 'ruff-report', version: '0.14.1', entry: { path: 'scripts/ruff_report.py', sha256: 'e'.repeat(64), runtime: 'python3' },
      environments: ['linux-arm64', 'linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
      scope: { read: ['service'], write: [] }, limits,
    },
    {
      id: 'dead-code', version: '2.0.0-rc.1', entry: { path: 'bin/dead-code', sha256: 'f'.repeat(64) },
      environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
      scope: { read: ['service'], write: [] }, limits,
    },
  );

  it('normalizes both, independently of parse order', () => {
    const first = parseToolboxManifest(typescriptRepo);
    expect(first).toEqual({
      protocol: 1,
      tools: [
        {
          id: 'type-check', version: '5.9.2', entry: { path: 'tools/typecheck.mjs', sha256: SHA, runtime: 'node' },
          args: ['--project', 'tsconfig.json'],
          configs: [{ path: 'package.json', sha256: 'b'.repeat(64) }, { path: 'tsconfig.json', sha256: 'c'.repeat(64) }],
          environments: ['linux-arm64', 'linux-x64'],
          arguments: [{ name: 'strict', type: 'boolean', required: false }, { name: 'target', type: 'path', required: true }],
          outcomes: ['diagnostics', 'summary'], triggers: ['after-step', 'on-demand'],
          scope: { read: ['packages/web', 'src'], write: [] }, limits, identity: IDENTITY,
        },
        {
          id: 'format', version: '1.0.0', entry: { path: 'tools/format.mjs', sha256: 'd'.repeat(64), runtime: 'node' },
          args: [], configs: [], environments: ['linux-x64'], arguments: [], outcomes: ['patch'], triggers: ['before-review'],
          scope: { read: ['src'], write: ['src'] }, limits, identity: IDENTITY,
        },
      ],
    });
    const python = parseToolboxManifest(pythonService);
    expect(python.tools.map(({ id, entry, environments }) => ({ id, entry, environments }))).toStrictEqual([
      { id: 'ruff-report', entry: { path: 'scripts/ruff_report.py', sha256: 'e'.repeat(64), runtime: 'python3' }, environments: ['linux-arm64', 'linux-x64'] },
      { id: 'dead-code', entry: { path: 'bin/dead-code', sha256: 'f'.repeat(64) }, environments: ['linux-x64'] },
    ]);
    expect(parseToolboxManifest(typescriptRepo)).toEqual(first);
  });
});

describe('toolbox tool identity', () => {
  const base = tool({
    args: ['--fix', '--quiet'],
    configs: [{ path: 'a.json', sha256: SHA }, { path: 'b.json', sha256: SHA }],
    environments: ['linux-x64', 'linux-arm64'],
    arguments: [{ name: 'file', type: 'path' }, { name: 'count', type: 'integer' }],
    outcomes: ['diagnostics', 'patch'],
    triggers: ['on-demand', 'after-step'],
    scope: { read: ['src', 'lib'], write: ['src', 'lib'] },
  });
  const reversed = (value: unknown): unknown => (typeof value !== 'object' || value === null || Array.isArray(value) ? value
    : Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)])));

  it.each<[string, Json]>([
    ['reordered keys', reversed(base) as Json],
    ['reordered sets', { ...base, environments: ['linux-arm64', 'linux-x64'], outcomes: ['patch', 'diagnostics'],
      triggers: ['after-step', 'on-demand'], scope: { read: ['lib', 'src'], write: ['lib', 'src'] } }],
    ['reordered configs and arguments', { ...base, configs: [...base.configs as Json[]].reverse(), arguments: [...base.arguments as Json[]].reverse() }],
    ['a written-out default', { ...base, arguments: (base.arguments as Json[]).map(argument => ({ ...argument, required: false })) }],
  ])('is unchanged by %s', (_name, same) => {
    expect(identityOf(manifest(same))).toBe(identityOf(manifest(base)));
  });

  it('is unchanged by whitespace, empty optional lists and position in another manifest', () => {
    const plain = identityOf(manifest(tool()));
    const spelledOut = tool({ args: [], configs: [], arguments: [] });
    expect(identityOf(JSON.stringify({ tools: [{ ...base, id: 'other' }, spelledOut], protocol: 1 }, null, 2), 1)).toBe(plain);
  });

  it.each<[string, Json]>([
    ['version', { version: '1.0.1' }],
    ['entry digest', { entry: { ...(base.entry as Json), sha256: 'b'.repeat(64) } }],
    ['runtime', { entry: { path: 'tools/lint.mjs', sha256: SHA } }],
    ['config digest', { configs: [{ path: 'a.json', sha256: SHA }, { path: 'b.json', sha256: 'b'.repeat(64) }] }],
    ['limit', { limits: { ...(base.limits as Json), timeoutMs: 60_001 } }],
    ['argument type', { arguments: [{ name: 'file', type: 'string' }, { name: 'count', type: 'integer' }] }],
    ['args order', { args: ['--quiet', '--fix'] }],
  ])('changes with the %s', (_name, over) => {
    expect(identityOf(manifest({ ...base, ...over }))).not.toBe(identityOf(manifest(base)));
  });

  it('is the tagged sha256 of the canonical JSON', () => {
    const canonical = '{"protocol":1,"tool":{"args":["caf\u00e9 \\"x\\""],"arguments":[],"configs":[],"entry":{"path":"tools/lint.mjs",'
      + `"runtime":"node","sha256":"${SHA}"},"environments":["linux-x64"],"id":"lint",`
      + '"limits":{"maxCpuSeconds":60,"maxOutputBytes":65536,"timeoutMs":60000},"outcomes":["diagnostics"],'
      + '"scope":{"read":["src"],"write":[]},"triggers":["on-demand"],"version":"1.0.0"}}';
    const digest = createHash('sha256').update(`moe-toolbox-tool\0${canonical}`, 'utf8').digest('hex');
    expect(identityOf(manifest(tool({ args: ['caf\u00e9 "x"'] })))).toBe(`sha256:${digest}`);
  });
});

describe('toolbox manifest refusals', () => {
  it.each<[string, string, string]>([
    ['manifest', 'root', JSON.stringify({ protocol: 1, tools: [tool()], extra: 1 })],
    ['tools[0]', 'tool', manifest(tool({ extra: 1 }))],
    ['tools[0].entry', 'entry', manifest(tool({ entry: { path: 'a', sha256: SHA, extra: 1 } }))],
    ['tools[1].configs[0]', 'config', manifest(tool(), tool({ id: 'b', configs: [{ path: 'a', sha256: SHA, extra: 1 }] }))],
    ['tools[0].arguments[0]', 'argument', manifest(tool({ arguments: [{ name: 'a', type: 'string', extra: 1 }] }))],
    ['tools[0].scope', 'scope', manifest(tool({ scope: { read: [], write: [], extra: 1 } }))],
    ['tools[0].limits', 'limits', manifest(tool({ limits: { ...(tool().limits as Json), extra: 1 } }))],
  ])('refuses an unknown key in %s (%s)', (field, _level, text) => {
    expect(outcome(text)).toBe(`${field}: unknown key "extra"`);
  });

  it.each(['constructor', ['__', 'proto', '__'].join('')])('refuses the prototype-named key %s', key => {
    expect(outcome(manifest(tool({ [key]: { id: 'x' } })))).toBe(`tools[0]: unknown key "${key}"`);
  });

  it('escapes and cuts an unknown key name', () => {
    const message = outcome(manifest(tool({ ['\u202e\n\u007f' + 'k'.repeat(5000)]: 1 })));
    expect(message).toBe(`tools[0]: unknown key ${('"\\u202e\\n\\u007f' + 'k'.repeat(5000)).slice(0, 64)}`);
  });

  it.each<[string, string]>([
    ['tools[1].id', manifest(tool(), tool())],
    ['tools[0].arguments[1].name', manifest(tool({ arguments: [{ name: 'a', type: 'string' }, { name: 'a', type: 'path' }] }))],
    ['tools[0].configs[1].path', manifest(tool({ configs: [{ path: 'cfg/A.json', sha256: SHA }, { path: 'cfg/a.json', sha256: SHA }] }))],
    ['tools[0].configs[0].path', manifest(tool({ configs: [{ path: 'Tools/lint.mjs', sha256: SHA }] }))],
    ['tools[0].scope.read[1]', manifest(tool({ scope: { read: ['src', 'SRC'], write: [] } }))],
    ['tools[0].environments[1]', manifest(tool({ environments: ['linux-x64', 'linux-x64'] }))],
  ])('refuses a duplicate at %s', (field, text) => {
    expect(outcome(text)).toBe(`${field}: duplicate`);
  });

  it.each<[string, string, string]>([
    ['plain', '"version":"1.0.0"', '"version":"0.9.0","version":"1.0.0"'],
    ['escaped', '"version":"1.0.0"', '"v\\u0065rsion" : "0.9.0","version":"1.0.0"'],
    ['nested', '"read":["src"]', '"read":["{"],"read":["src"]'],
    ['after a nested object', '"limits":', '"scope":{"read":[],"write":[]},"limits":'],
  ])('refuses a repeated raw JSON key (%s)', (_name, from, to) => {
    const text = manifest(tool());
    expect(text).toContain(from);
    expect(outcome(text.replace(from, () => to))).toMatch(/^manifest: repeated key "(version|read|scope)"$/);
  });

  it('allows one key name in sibling objects and key-like text inside strings', () => {
    expect(outcome(manifest(tool({ args: ['"id":', '{"id":1,"id":2}', '\\"'] }), tool({ id: 'b' })))).toBe('accepted');
  });

  it.each(['../x', 'a/../b', '/etc/x', 'C:/x', 'a\\b', '.git/x', '.moe/x', 'a//b'])('refuses the path %s everywhere', path => {
    const patch = { outcomes: ['patch'] };
    const places: [string, Json][] = [
      ['entry.path', { entry: { path, sha256: SHA } }],
      ['configs[0].path', { configs: [{ path, sha256: SHA }] }],
      ['scope.read[0]', { scope: { read: [path], write: [] } }],
      ['scope.write[0]', { ...patch, scope: { read: [], write: [path] } }],
    ];
    for (const [field, over] of places) {
      expect(outcome(manifest(tool(over)))).toMatch(
        new RegExp(`^${`tools[0].${field}`.replace(/[[\].]/g, '\\$&')}: not a portable project path \\(SNAPSHOT_\\w+\\)$`));
    }
  });

  it.each([0, 2, '1', undefined])('refuses protocol %j before reading the rest', protocol => {
    expect(outcome(JSON.stringify({ protocol, tools: [tool()], future: 1 }))).toBe('protocol: unsupported protocol major');
  });

  it.each<[string, string]>([
    ['manifest: not valid JSON', 'SECRET'],
    ['manifest: must be an object', '[]'],
    ['tools[0]: must be an object', manifest(null)],
    ['tools[0].id: must match', manifest(tool({ id: 'SECRET' }))],
    ['tools[0].version: must match', manifest(tool({ version: undefined }))],
    ['tools[0].entry: must be an object', manifest(tool({ entry: 'SECRET' }))],
    ['tools[0].entry.path: not a portable project path', manifest(tool({ entry: { path: 7, sha256: SHA } }))],
    ['tools[0].entry.sha256: must match', manifest(tool({ entry: { path: 'a', sha256: SHA.toUpperCase() } }))],
    ['tools[0].entry.runtime: must be one of', manifest(tool({ entry: { path: 'a', sha256: SHA, runtime: 'SECRET' } }))],
    ['tools[0].args[0]: must match', manifest(tool({ args: ['a\nSECRET'] }))],
    ['tools[0].args[0]: must match', manifest(tool({ args: ['\ud800'] }))],
    ['tools[0].args[0]: must match', manifest(tool({ args: [''] }))],
    ['tools[0].args: must be an array', manifest(tool({ args: null }))],
    ['tools[0].environments[0]: must be one of', manifest(tool({ environments: ['SECRET'] }))],
    ['tools[0].outcomes: must be an array', manifest(tool({ outcomes: [] }))],
    ['tools[0].triggers[0]: must be one of', manifest(tool({ triggers: [['on-demand']] }))],
    ['tools[0].arguments[0].name: must match', manifest(tool({ arguments: [{ name: 'A', type: 'string' }] }))],
    ['tools[0].arguments[0].type: must be one of', manifest(tool({ arguments: [{ name: 'a', type: 'number' }] }))],
    ['tools[0].arguments[0].required: must be a boolean', manifest(tool({ arguments: [{ name: 'a', type: 'path', required: 'yes' }] }))],
    ['tools[0].scope.write: must be non-empty', manifest(tool({ outcomes: ['patch'] }))],
    ['tools[0].scope.write: must be non-empty', manifest(tool({ scope: { read: [], write: ['src'] } }))],
  ])('refuses with "%s" and never echoes the value', (expected, text) => {
    const message = outcome(text);
    expect(message.slice(0, expected.length)).toBe(expected);
    expect(message).not.toContain('SECRET');
  });
});

describe('toolbox manifest limits', () => {
  it.each<[string, number, number]>([
    ['timeoutMs', 1000, 600_000],
    ['maxOutputBytes', 1024, 8_388_608],
    ['maxCpuSeconds', 1, 600],
  ])('bounds %s to integers from %i to %i', (key, min, max) => {
    const withLimit = (value: unknown): string => outcome(manifest(tool({ limits: { ...(tool().limits as Json), [key]: value } })));
    expect([min, max].map(withLimit)).toEqual(['accepted', 'accepted']);
    for (const value of [min - 1, max + 1, min + 0.5, String(min), undefined]) {
      expect(withLimit(value)).toBe(`tools[0].limits.${key}: must be an integer from ${min} to ${max}`);
    }
  });

  it.each<[string, number, (count: number) => string]>([
    ['tools', 64, n => manifest(...times(n, i => tool({ id: `t${i}` })))],
    ['tools[0].id', 64, n => manifest(tool({ id: 'i'.repeat(n) }))],
    ['tools[0].version', 32, n => manifest(tool({ version: '1'.repeat(n) }))],
    ['tools[0].args', 32, n => manifest(tool({ args: times(n, () => '-v') }))],
    ['tools[0].args[0]', 256, n => manifest(tool({ args: ['x'.repeat(n)] }))],
    ['tools[0].configs', 16, n => manifest(tool({ configs: times(n, i => ({ path: `c${i}`, sha256: SHA })) }))],
    ['tools[0].arguments', 16, n => manifest(tool({ arguments: times(n, i => ({ name: `a${i}`, type: 'string' })) }))],
    ['tools[0].arguments[0].name', 32, n => manifest(tool({ arguments: [{ name: 'n'.repeat(n), type: 'string' }] }))],
    ['tools[0].scope.read', 32, n => manifest(tool({ scope: { read: times(n, i => `r${i}`), write: [] } }))],
    ['tools[0].scope.write', 32, n => manifest(tool({ outcomes: ['patch'], scope: { read: [], write: times(n, i => `w${i}`) } }))],
  ])('caps %s at %i', (field, max, text) => {
    expect(outcome(text(max))).toBe('accepted');
    expect(outcome(text(max + 1)).startsWith(`${field}: must `)).toBe(true);
  });

  it('refuses a manifest without tools', () => {
    expect(outcome(manifest())).toBe('tools: must be an array of 1 to 64 items');
  });

  it('caps the text at 262144 UTF-8 bytes', () => {
    expect(outcome(manifest(tool()).padEnd(MAX_BYTES))).toBe('accepted');
    const tooLarge = `manifest: larger than ${MAX_BYTES} bytes`;
    expect(outcome(manifest(tool()).padEnd(MAX_BYTES + 1))).toBe(tooLarge);
    // Fewer characters than the cap, but more bytes.
    expect(outcome('\u00e9'.repeat(MAX_BYTES / 2 + 1))).toBe(tooLarge);
  });

  it('refuses a cap-sized string or nesting cleanly instead of overflowing the stack', () => {
    const fill = MAX_BYTES - manifest(tool({ args: [''] })).length;
    expect(outcome(manifest(tool({ args: ['x'.repeat(fill)] })))).toMatch(/^tools\[0\]\.args\[0\]: must match/);
    expect(outcome('['.repeat(MAX_BYTES / 2) + ']'.repeat(MAX_BYTES / 2))).toMatch(/^manifest: /);
  });
});

describe('shared commands', () => {
  const command = (over: Json = {}): Json => ({ id: 'daemon-tests', purpose: 'Run the daemon tests', run: 'node scripts/daemon-tests.mjs <files>', ...over });
  const shared = (commands: unknown, over: Json = {}): string => JSON.stringify({ protocol: 1, commands, ...over });

  it.each([1, 1000])('preserves a command output limit of %i lines', lines => {
    const commands = [command({ lines })];
    expect(parseToolboxManifest(shared(commands)).commands).toStrictEqual(commands);
  });

  it.each([0, 1001, 1.5, '40', null])('refuses an invalid command output limit: %j', lines => {
    expect(outcome(shared([command({ lines })]))).toBe('commands[0].lines: must be an integer from 1 to 1000');
  });

  it('parses only commands, only tools, or both, and leaves the identity of a tool alone', () => {
    const commands = [command(), command({ id: 'build' })];
    expect(parseToolboxManifest(shared(commands))).toStrictEqual({ protocol: 1, tools: [], commands });
    expect(parseToolboxManifest(shared(commands, { tools: [] }))).toStrictEqual({ protocol: 1, tools: [], commands });
    const toolsOnly = parseToolboxManifest(manifest(tool()));
    expect(Object.keys(toolsOnly)).toStrictEqual(['protocol', 'tools']);
    expect(parseToolboxManifest(shared(commands, { tools: [tool()] }))).toStrictEqual({ ...toolsOnly, commands });
  });

  it.each<[string, string]>([
    ['commands: must be an array of 1 to 64 items', shared([])],
    ['commands: must be an array of 1 to 64 items', shared(null)],
    ['commands: must be an array of 1 to 64 items', shared(times(65, i => command({ id: `c${i}` })))],
    ['tools: must be an array', shared([command()], { tools: null })],
    ['commands[0]: must be an object', shared(['SECRET'])],
    ['commands[0]: unknown key "sha256"', shared([command({ sha256: 'SECRET' })])],
    ['commands[0].id: must match', shared([command({ id: 'SECRET' })])],
    ['commands[1].id: duplicate', shared([command(), command({ run: 'SECRET' })])],
    ['commands[0].id: duplicate', shared([command({ id: 'lint' })], { tools: [tool()] })],
  ])('refuses with "%s" and never echoes the value', (expected, text) => {
    const message = outcome(text);
    expect(message.slice(0, expected.length)).toBe(expected);
    expect(message).not.toContain('SECRET');
  });

  it.each([['purpose', 200], ['run', 300]])('%s is one visible line of at most %i characters', (key, max) => {
    const withText = (value: unknown): string => outcome(shared([command({ [key]: value })]));
    expect(['x', 'x'.repeat(max), '\u{1f600}'.repeat(max), 'caf\u00e9 "x" | tee <log>'].map(withText)).toEqual(times(4, () => 'accepted'));
    for (const value of [undefined, 7, '', ' \u00a0 ', 'x'.repeat(max + 1), 'SECRET\n', 'SECRET\r', 'a\tSECRET', 'SECRET\u2028', 'SECRET\u2029', 'SECRET\ud800']) {
      const message = withText(value);
      expect(message.startsWith(`commands[0].${key}: must match `)).toBe(true);
      expect(message).not.toContain('SECRET');
    }
  });
});
