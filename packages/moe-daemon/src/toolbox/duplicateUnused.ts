import { SEMANTIC_LIMITS, SEMANTIC_TOOLS, validateSemanticRequest,
  type SemanticQuery, type SemanticSource } from '../context/semanticSource.js';
import { MAX_REPORT_BYTES, type DiagnosticReport } from './diagnostics.js';
import { fields, integer, list, projectPath, refuseRepeatedKeys, text } from './manifest.js';

type Finding = Omit<DiagnosticReport['findings'][number], 'fingerprint'>;
interface Scan { identity: string; read: readonly string[] }
interface Input extends Scan {
  commit: string;
  knip?: string | null;
  jscpd?: string | null;
  focus?: readonly string[];
  /** Supplied by the entry only for the baseline actually used by jscpd. */
  baseline?: Scan;
  references?: { queries: readonly SemanticQuery[]; source: SemanticSource };
}

const MAX = Number.MAX_SAFE_INTEGER;
const CAVEAT = 'Dynamic registration or public API use remains uncertain.';
const incomplete = (message: string): Finding => ({ rule: 'incomplete', severity: 'info', message });

// Native records carry additional metadata (including source text). Only project the fields we use.
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected record');
  return value as Record<string, unknown>;
}
const rows = (value: unknown) => list('items', value, 0, MAX, (_, row) => record(row));
const portable = (value: unknown) => projectPath('path', text('path', value, /^[^\p{Cf}\p{Zl}\p{Zp}]+$/u));

function parse(json: string): unknown {
  const value: unknown = JSON.parse(json);
  refuseRepeatedKeys(json);
  return value;
}

type Scope = ReturnType<typeof scopeOf>;
function scopeOf({ read, focus, identity, baseline }: Input) {
  const covers = (roots: string[], path: string) => roots.some(root => path === root || path.startsWith(root + '/'));
  const roots = list('read', read, 1, 32, (_, value) => portable(value));
  if (new Set(roots).size !== roots.length) throw new Error('Repeated read root');
  const authorize = (value: unknown) => {
    const path = portable(value);
    if (!covers(roots, path)) throw new Error('Outside read scope');
    return path;
  };
  const narrowed = focus === undefined ? roots : list('focus', focus, 1, MAX, (_, value) => authorize(value));
  // Native isNew=false also occurs when jscpd ran without a baseline.
  const matched = baseline?.identity === identity && /^sha256:[a-f0-9]{64}$/.test(identity)
    && Array.isArray(baseline.read) && roots.length === baseline.read.length && roots.every(root => baseline.read.includes(root));
  return { authorize, focused: (path: string) => covers(narrowed, path), matched };
}

// One bounded example, not a caller count. body_location describes the enclosing symbol, not the call.
function callerLocation(content: string, scope: Scope): string | undefined {
  let example: string | undefined;
  for (const [name, kinds] of Object.entries(record(parse(content)))) {
    const path = scope.authorize(name.replaceAll('\\', '/'));
    for (const symbols of Object.values(record(kinds))) {
      for (const symbol of rows(symbols)) {
        text('name_path', symbol.name_path, /\S/);
        const body = record(symbol.body_location);
        const start = integer('start_line', body.start_line, 0, MAX - 1);
        integer('end_line', body.end_line, start, MAX);
        example ??= 'caller (enclosing symbol): ' + path + ':' + (start + 1);
      }
    }
  }
  return example;
}

function callerEvidence({ references, commit }: Input, scope: Scope) {
  const callers = new Map<string, string>();
  if (!references) return callers;
  const { queries, source } = references;
  // SemanticItem omits the target. Validate the original queries (including unique ids) before joining.
  try { validateSemanticRequest(commit, queries); } catch { return callers; }
  if (!source?.manifest?.analyzer || source.manifest.commit !== commit ||
      !Array.isArray(source.items) || source.items.length > SEMANTIC_LIMITS.maxQueries) return callers;
  for (const query of queries) {
    if (query.purpose !== 'caller' || query.op !== 'references') continue;
    const matches = source.items.filter(item => item?.id === query.id);
    if (matches.length !== 1) continue;
    const [item] = matches;
    if (item.purpose !== query.purpose || item.op !== query.op || item.tool !== SEMANTIC_TOOLS.references ||
        item.status !== 'served' || item.inconclusive || item.fallback || typeof item.content !== 'string' ||
        item.bytes > SEMANTIC_LIMITS.maxResponseBytes || item.bytes !== Buffer.byteLength(item.content)) continue;
    try {
      const location = callerLocation(item.content, scope);
      if (location) callers.set(scope.authorize(query.path) + ':' + query.name, location);
    } catch {
      // A malformed or out-of-scope answer leaves only this caller unknown.
      continue;
    }
  }
  return callers;
}

function* unused(value: unknown, scope: Scope, input: Input): Generator<Finding> {
  const { issues, suppressed = [] } = fields('knip', value, ['issues', 'suppressed']);
  const callers = callerEvidence(input, scope);
  yield* orphans(issues, false, scope, callers);
  yield* orphans(suppressed, true, scope, callers);
}

function* orphans(group: unknown, suppressed: boolean, scope: Scope, callers: Map<string, string>): Generator<Finding> {
  for (const row of rows(group)) {
    const path = scope.authorize(row.file);
    const focused = scope.focused(path);
    if (row.files === undefined && row.exports === undefined) throw new Error('Missing issue categories');
    for (const category of ['files', 'exports'] as const) {
      if (row[category] === undefined) continue;
      for (const { name, line, col } of rows(row[category])) {
        const file = category === 'files';
        if (file && name !== path) throw new Error('Inconsistent file');
        const symbol = file ? undefined : text('name', name, /^[^\p{Cc}\p{Cf}\p{Cs}\s]+$/u);
        if (symbol && symbol.length > 256) throw new Error('Oversized symbol');
        const range = line === undefined && col === undefined ? undefined : {
          startLine: integer('line', line, 1, MAX), startColumn: col === undefined ? undefined : integer('col', col, 1, MAX),
        };
        if (!focused) continue;
        const kind = file ? 'file' : 'export';
        const caller = symbol && (callers.get(path + ':' + symbol) ?? 'caller: unknown');
        const actual = [caller, suppressed && 'baseline: suppressed'].filter(Boolean).join('; ');
        yield { rule: 'unused-' + kind, severity: 'warning', path, symbol, range,
          message: 'Possibly unused ' + kind + '. ' + CAVEAT, actual: actual || undefined };
      }
    }
  }
}

function endpoint(value: unknown, scope: Scope) {
  const { name, start, end } = record(value);
  const startLine = integer('start', start, 1, MAX);
  return { path: scope.authorize(name), range: { startLine, endLine: integer('end', end, startLine, MAX) } };
}

function* duplicates(value: unknown, scope: Scope): Generator<Finding> {
  const report = fields('jscpd', value, ['duplicates', 'statistics', 'boundaries']);
  for (const row of rows(report.duplicates)) {
    if (row.isNew !== undefined && typeof row.isNew !== 'boolean') throw new Error('Invalid baseline flag');
    const [first, peer] = [endpoint(row.firstFile, scope), endpoint(row.secondFile, scope)].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : a.range.startLine - b.range.startLine || a.range.endLine - b.range.endLine);
    if (!scope.focused(first.path) && !scope.focused(peer.path)) continue;
    const baseline = !scope.matched || row.isNew === undefined ? 'unknown' : row.isNew ? 'new' : 'existing';
    // EX-04 fingerprints message, but not actual or range. Its symbol field would truncate long peer paths.
    yield { ...first, rule: 'duplicate', severity: 'warning', message: 'Possible duplicate with ' + peer.path,
      actual: peer.path + ':' + peer.range.startLine + '-' + peer.range.endLine + '; baseline: ' + baseline };
  }
}

/**
 * Pure, advisory adapter. The pinned entry supplies its scan identity (sha256:hex), read roots,
 * commit and any original semantic query/result pair. Focus narrows findings, not read permission.
 * Omitted reports are disabled; null means requested but unfinished.
 */
export function duplicateUnusedReport(input: Input): string {
  const requested = (['knip', 'jscpd'] as const).filter(tool => input[tool] !== undefined);
  const total = requested.length;
  const output = (checked: number, findings: Finding[]) => JSON.stringify({
    moeReport: 1, tool: 'duplicate-unused', complete: checked > 0 && checked === total,
    coverage: { total, checked, skipped: total - checked }, findings,
  });
  const overflow = () => output(0, [incomplete('Diagnostic output too large')]);
  const findings: Finding[] = [];
  let checked = 0;
  if (!total) return output(0, [incomplete('No reports requested')]);
  let scope: Scope;
  try { scope = scopeOf(input); } catch { return output(0, [incomplete('Invalid scan scope')]); }
  for (const tool of requested) {
    const json = input[tool];
    if (typeof json !== 'string') {
      findings.push(incomplete(tool + ' report missing or unfinished'));
      continue;
    }
    if (Buffer.byteLength(json) > MAX_REPORT_BYTES) {
      findings.push(incomplete(tool + ' report too large'));
      continue;
    }
    const from = findings.length;
    try {
      const value = parse(json);
      // A single long Knip path can expand into thousands of findings. Bound expansion as we go.
      let bytes = 0;
      for (const finding of tool === 'knip' ? unused(value, scope, input) : duplicates(value, scope)) {
        bytes += Buffer.byteLength(JSON.stringify(finding));
        if (bytes > MAX_REPORT_BYTES) return overflow();
        findings.push(finding);
      }
      checked++;
    } catch {
      findings.length = from;
      findings.push(incomplete('Invalid ' + tool + ' report'));
    }
  }
  const json = output(checked, findings);
  return Buffer.byteLength(json) <= MAX_REPORT_BYTES ? json : overflow();
}
