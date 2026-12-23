/**
 * Project toolbox manifest, protocol 1: {protocol: 1, tools: ToolboxTool[], commands?: ToolboxCommand[]}, declarative
 * specs a project commits. Pure: text in, normalized specs out, no IO and no module state. The first violation throws
 * invalidInput with the field's path. A refusal never echoes a value; an unknown or repeated key name is escaped and cut.
 *
 * A tool runs in a Moe VM. A shared command is one line that an agent runs in its own shell: the daemon only lists it, so
 * it has no identity and needs no approval. Ids are unique across both lists. tools may be absent or empty only beside
 * commands, and the parsed manifest has a commands key only when the text has one. A command's optional lines sets
 * how many lines from the end of the output moe-tool prints (40 by default).
 *
 * Tool identity: 'sha256:' + hex sha256 of 'moe-toolbox-tool\0' + the canonical JSON of {protocol, tool}, where tool is the
 * normalized spec without identity. Canonical JSON sorts object keys by UTF-16 code unit and has no whitespace. Normalized:
 * defaults filled in, every list but args sorted, runtime omitted when absent. Approvals store identities, so omit any later
 * optional key when it is absent too, or every existing identity changes.
 */
import { createHash } from 'node:crypto';
import { snapshotPathRefusal } from '../context/snapshotManifest.js';
import { invalidInput } from '../util/errors.js';

const PROTOCOL = 1;
export const MAX_MANIFEST_BYTES = 262_144;
const MAX_KEY_ECHO = 64;

const RUNTIMES = ['node', 'python3'] as const;
const ENVIRONMENTS = ['linux-x64', 'linux-arm64'] as const;
const ARGUMENT_TYPES = ['string', 'integer', 'boolean', 'path'] as const;
const OUTCOMES = ['diagnostics', 'patch', 'summary'] as const;
const TRIGGERS = ['on-demand', 'after-step', 'before-review'] as const;

const TOOL_KEYS = ['id', 'version', 'entry', 'args', 'configs', 'environments', 'arguments', 'outcomes', 'triggers', 'scope', 'limits'];
export const TOOL_ID = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const ARGUMENT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const SHA256 = /^[0-9a-f]{64}$/;
// No control characters, and no lone surrogates: spawn would replace one, so the argv run would not be the argv approved.
const ARGV = /^[^\p{Cc}\p{Cs}]{1,256}$/u;
// One line that is not blank. Zl and Zp are U+2028 and U+2029, which some readers show as a line break.
const PURPOSE = /^(?!\s+$)[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]{1,200}$/u;
const RUN = /^(?!\s+$)[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]{1,300}$/u;

/** A committed file pinned by the lowercase hex sha256 of its bytes. */
export interface ToolboxFile { readonly path: string; readonly sha256: string }
/** With runtime, a script that runner toolchain runs; without it, the pinned file is the executable. */
export interface ToolboxEntry extends ToolboxFile { readonly runtime?: typeof RUNTIMES[number] }
export interface ToolboxArgument { readonly name: string; readonly type: typeof ARGUMENT_TYPES[number]; readonly required: boolean }
export interface ToolboxTool {
  readonly id: string;
  readonly version: string;
  readonly entry: ToolboxEntry;
  /** Literal argv strings in authored order, never interpolated. */
  readonly args: readonly string[];
  /** Every other committed file the tool reads or imports. */
  readonly configs: readonly ToolboxFile[];
  readonly environments: readonly typeof ENVIRONMENTS[number][];
  readonly arguments: readonly ToolboxArgument[];
  readonly outcomes: readonly typeof OUTCOMES[number][];
  readonly triggers: readonly typeof TRIGGERS[number][];
  /** write is non-empty exactly when outcomes include 'patch'. */
  readonly scope: { readonly read: readonly string[]; readonly write: readonly string[] };
  readonly limits: { readonly timeoutMs: number; readonly maxOutputBytes: number; readonly maxCpuSeconds: number };
  /** Depends on content only, so one spec has one identity in every project. */
  readonly identity: string;
}
/** purpose says what the command does. run is the text for the agent's shell and may hold <placeholders>. */
export interface ToolboxCommand { readonly id: string; readonly purpose: string; readonly run: string; readonly lines?: number }
export interface ToolboxManifest {
  readonly protocol: typeof PROTOCOL;
  readonly tools: readonly ToolboxTool[];
  readonly commands?: readonly ToolboxCommand[];
}

type Fields = Record<string, unknown>;
// Same folding as snapshotManifest.ts, so two paths one case-insensitive checkout merges are one path here.
const foldCase = (path: string): string => path.toUpperCase().toLowerCase();
const showKey = (key: string): string => JSON.stringify(key)
  .replace(/[^\x20-\x7e]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).slice(0, MAX_KEY_ECHO);

// Code units, never localeCompare: the order must not depend on the host's locale.
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  return `{${Object.entries(value).sort(([a], [b]) => byCodeUnit(a, b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

function record(field: string, value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidInput(field, 'must be an object');
  return value as Fields;
}

/** An object with no key outside keys. A missing key reads as undefined, which its own check refuses or defaults. */
export function fields(field: string, value: unknown, keys: readonly string[]): Fields {
  const raw = record(field, value);
  const unknown = Object.keys(raw).find(key => !keys.includes(key));
  if (unknown !== undefined) throw invalidInput(field, `unknown key ${showKey(unknown)}`);
  return raw;
}

export function list<T>(field: string, value: unknown, min: number, max: number, item: (field: string, value: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw invalidInput(field, `must be an array of ${min} to ${max} items`);
  }
  return value.map((entry, i) => item(`${field}[${i}]`, entry));
}

export function text(field: string, value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalidInput(field, `must match ${pattern.source}`);
  return value;
}

export function oneOf<T extends string>(field: string, value: unknown, options: readonly T[]): T {
  const found = options.find(option => option === value);
  if (found === undefined) throw invalidInput(field, `must be one of ${options.join(', ')}`);
  return found;
}

export function integer(field: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidInput(field, `must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function projectPath(field: string, value: unknown): string {
  const refusal = typeof value === 'string' ? snapshotPathRefusal(value) : 'SNAPSHOT_PATH_INVALID';
  if (refusal) throw invalidInput(field, `not a portable project path (${refusal})`);
  return value as string;
}

function refuseDuplicates(names: readonly string[], fieldOf: (index: number) => string): void {
  names.forEach((name, i) => {
    if (names.indexOf(name) < i) throw invalidInput(fieldOf(i), 'duplicate');
  });
}

function enumSet<T extends string>(field: string, value: unknown, options: readonly T[]): T[] {
  const items = list(field, value, 1, options.length, (at, item) => oneOf(at, item, options));
  refuseDuplicates(items, i => `${field}[${i}]`);
  return items.sort(byCodeUnit);
}

function roots(field: string, value: unknown): string[] {
  const items = list(field, value, 0, 32, projectPath);
  refuseDuplicates(items.map(foldCase), i => `${field}[${i}]`);
  return items.sort(byCodeUnit);
}

function parseEntry(field: string, value: unknown): ToolboxEntry {
  const raw = fields(field, value, ['path', 'sha256', 'runtime']);
  return {
    path: projectPath(`${field}.path`, raw.path),
    sha256: text(`${field}.sha256`, raw.sha256, SHA256),
    ...(raw.runtime === undefined ? {} : { runtime: oneOf(`${field}.runtime`, raw.runtime, RUNTIMES) }),
  };
}

function parseConfigs(field: string, value: unknown, entryPath: string): ToolboxFile[] {
  const configs = list(field, value, 0, 16, (at, item) => {
    const raw = fields(at, item, ['path', 'sha256']);
    return { path: projectPath(`${at}.path`, raw.path), sha256: text(`${at}.sha256`, raw.sha256, SHA256) };
  });
  // The entry counts too: a config that repeats it could pin a second digest for one file.
  refuseDuplicates([entryPath, ...configs.map(config => config.path)].map(foldCase), i => `${field}[${i - 1}].path`);
  return configs.sort((a, b) => byCodeUnit(a.path, b.path));
}

function parseArguments(field: string, value: unknown): ToolboxArgument[] {
  const items = list(field, value, 0, 16, (at, item) => {
    const { name, type, required = false } = fields(at, item, ['name', 'type', 'required']);
    const argument = { name: text(`${at}.name`, name, ARGUMENT_NAME), type: oneOf(`${at}.type`, type, ARGUMENT_TYPES) };
    if (typeof required !== 'boolean') throw invalidInput(`${at}.required`, 'must be a boolean');
    return { ...argument, required };
  });
  refuseDuplicates(items.map(item => item.name), i => `${field}[${i}].name`);
  return items.sort((a, b) => byCodeUnit(a.name, b.name));
}

function parseScope(field: string, value: unknown, patches: boolean): ToolboxTool['scope'] {
  const raw = fields(field, value, ['read', 'write']);
  const scope = { read: roots(`${field}.read`, raw.read), write: roots(`${field}.write`, raw.write) };
  if (scope.write.length > 0 !== patches) {
    throw invalidInput(`${field}.write`, "must be non-empty exactly when outcomes include 'patch'");
  }
  return scope;
}

function parseLimits(field: string, value: unknown): ToolboxTool['limits'] {
  const raw = fields(field, value, ['timeoutMs', 'maxOutputBytes', 'maxCpuSeconds']);
  return {
    timeoutMs: integer(`${field}.timeoutMs`, raw.timeoutMs, 1000, 600_000),
    maxOutputBytes: integer(`${field}.maxOutputBytes`, raw.maxOutputBytes, 1024, 8_388_608),
    maxCpuSeconds: integer(`${field}.maxCpuSeconds`, raw.maxCpuSeconds, 1, 600),
  };
}

function parseTool(field: string, value: unknown): ToolboxTool {
  const raw = fields(field, value, TOOL_KEYS);
  const entry = parseEntry(`${field}.entry`, raw.entry);
  const outcomes = enumSet(`${field}.outcomes`, raw.outcomes, OUTCOMES);
  const tool = {
    id: text(`${field}.id`, raw.id, TOOL_ID),
    version: text(`${field}.version`, raw.version, VERSION),
    entry,
    args: list(`${field}.args`, raw.args === undefined ? [] : raw.args, 0, 32, (at, item) => text(at, item, ARGV)),
    configs: parseConfigs(`${field}.configs`, raw.configs === undefined ? [] : raw.configs, entry.path),
    environments: enumSet(`${field}.environments`, raw.environments, ENVIRONMENTS),
    arguments: parseArguments(`${field}.arguments`, raw.arguments === undefined ? [] : raw.arguments),
    outcomes,
    triggers: enumSet(`${field}.triggers`, raw.triggers, TRIGGERS),
    scope: parseScope(`${field}.scope`, raw.scope, outcomes.includes('patch')),
    limits: parseLimits(`${field}.limits`, raw.limits),
  };
  const digest = createHash('sha256').update(`moe-toolbox-tool\0${canonicalJson({ protocol: PROTOCOL, tool })}`, 'utf8').digest('hex');
  return { ...tool, identity: `sha256:${digest}` };
}

function parseCommand(field: string, value: unknown): ToolboxCommand {
  const raw = fields(field, value, ['id', 'purpose', 'run', 'lines']);
  return {
    id: text(`${field}.id`, raw.id, TOOL_ID),
    purpose: text(`${field}.purpose`, raw.purpose, PURPOSE),
    run: text(`${field}.run`, raw.run, RUN),
    ...(raw.lines === undefined ? {} : { lines: integer(`${field}.lines`, raw.lines, 1, 1000) }),
  };
}

// JSON.parse silently keeps the last of a repeated key. json is already valid JSON here, so a string followed by ':' is a
// key, and decoding each one also catches a repeat hidden in an escape.
export function refuseRepeatedKeys(json: string): void {
  const open: Set<string>[] = [];
  for (const [token, colon] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?|[{}]/g)) {
    if (token === '{') open.push(new Set());
    else if (token === '}') open.pop();
    else if (colon) {
      const key = JSON.parse(token.slice(0, -colon.length)) as string;
      const keys = open[open.length - 1];
      if (keys.has(key)) throw invalidInput('manifest', `repeated key ${showKey(key)}`);
      keys.add(key);
    }
  }
}

/** Parses one project's manifest text; see the module comment. */
export function parseToolboxManifest(json: string): ToolboxManifest {
  if (Buffer.byteLength(json, 'utf8') > MAX_MANIFEST_BYTES) {
    throw invalidInput('manifest', `larger than ${MAX_MANIFEST_BYTES} bytes`);
  }
  let parsed: unknown;
  // The parser's own message quotes the text, so it is dropped.
  try { parsed = JSON.parse(json); } catch { throw invalidInput('manifest', 'not valid JSON'); }
  refuseRepeatedKeys(json);
  // Before the key check: a later major may add root keys, and its version is the useful refusal.
  if (record('manifest', parsed).protocol !== PROTOCOL) throw invalidInput('protocol', 'unsupported protocol major');
  const raw = fields('manifest', parsed, ['protocol', 'tools', 'commands']);
  const commands = raw.commands === undefined ? undefined : list('commands', raw.commands, 1, 64, parseCommand);
  const tools = commands && raw.tools === undefined ? [] : list('tools', raw.tools, commands ? 0 : 1, 64, parseTool);
  refuseDuplicates([...tools, ...(commands ?? [])].map(({ id }) => id),
    i => (i < tools.length ? `tools[${i}].id` : `commands[${i - tools.length}].id`));
  return { protocol: PROTOCOL, tools, ...(commands && { commands }) };
}
