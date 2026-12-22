/** Advisory EX-06 executor adapter. Only result goes to the receipt; a preview never authorizes a write. */
import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readRepositorySource, SOURCE_LIMITS } from '../context/repositorySource.js';
import { requirePlainObject } from '../state/validators.js';
import { MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';
import type { ToolExecution, ToolExecutionResult, ToolExecutor } from './invocation.js';
import { fields, integer, list, projectPath, refuseRepeatedKeys, text } from './manifest.js';
import type { ToolPin } from './trust.js';

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Incompatible structural scan');
}

function decode(data: Buffer | null, limit: number): unknown {
  check(Buffer.isBuffer(data) && data.length <= limit && isUtf8(data));
  const json = data.toString(), parsed: unknown = JSON.parse(json);
  refuseRepeatedKeys(json);
  return parsed;
}

const RULE_TEXT = /^(?=.*\S)(?:[^\p{Cc}\p{Cs}]|[\r\n\t])+$/su;
function readRule(pin: ToolPin) {
  const { tool, configs } = pin, [config] = configs, [declared] = tool.configs;
  const { read, write } = tool.scope, limit = Math.min(MAX_REPORT_BYTES, tool.limits.maxOutputBytes);
  check(tool.entry.runtime === undefined && !tool.arguments.length && isDeepStrictEqual(tool.outcomes, ['diagnostics']));
  check(!write.length && read.length === 1 && configs.length === 1 && tool.configs.length === 1);
  const path = projectPath('target', read[0]);
  check(/\.(ts|py)$/.test(path) && projectPath('config', config.path).endsWith('.yaml'));
  check(config.path === declared.path && config.sha256 === declared.sha256 && config.data.length <= limit
    && hash('sha256', config.data) === declared.sha256);
  const raw = requirePlainObject(decode(config.data, limit), 'config');
  const language = path.endsWith('.ts') ? 'TypeScript' : 'Python', semgrep = 'rules' in raw;
  let pattern: string, fix: string | undefined, ruleId: unknown;
  if (semgrep) {
    const [rule] = list('rules', fields('config', raw, ['rules']).rules, 1, 1, (at, item) =>
      fields(at, item, ['id', 'languages', 'pattern', 'message', 'severity']));
    check(isDeepStrictEqual(rule.languages, [language.toLowerCase()]) && rule.severity === 'WARNING');
    text('message', rule.message, RULE_TEXT);
    pattern = text('pattern', rule.pattern, RULE_TEXT);
    ruleId = rule.id;
  } else {
    fields('config', raw, ['id', 'language', 'rule', 'severity', 'fix']);
    check(raw.language === language && raw.severity === 'warning');
    pattern = text('pattern', fields('rule', raw.rule, ['pattern']).pattern, RULE_TEXT);
    if (raw.fix !== undefined) {
      fix = text('fix', raw.fix, RULE_TEXT);
      check(fix !== pattern && !pattern.includes('$') && !fix.includes('$'));
    }
    ruleId = raw.id;
  }
  const id = text('rule id', ruleId, /^[a-zA-Z0-9][\w.-]{0,127}$/);
  const local = '../tool/' + config.path;
  const flags = semgrep
    ? ['--config=' + local, '--json', '--metrics=off', '--disable-version-check', '--no-rewrite-rule-ids']
    : ['--rule=' + local, '--json=compact', '--custom-languages=ignore'];
  check(isDeepStrictEqual(tool.args, ['scan', ...flags, '--', path]));
  const binding = { id, version: tool.version, identity: tool.identity, configSha256: declared.sha256 };
  return { binding, path, language, semgrep, pattern, fix, limit };
}

// Index UTF-8 boundaries once. ast-grep counts characters from 0; Semgrep counts bytes from 1.
function positions(content: string, semgrep: boolean) {
  const lines = [[0]], base = semgrep ? 1 : 0;
  let byte = 0;
  for (const char of content) {
    byte += Buffer.byteLength(char);
    if (char === '\n') lines.push([byte]);
    else {
      const row = lines.at(-1)!;
      row[semgrep ? byte - row[0] : row.length] = byte;
    }
  }
  return (raw: unknown) => {
    const p = requirePlainObject(raw, 'position');
    const line = integer('line', p.line, base, lines.length - 1 + base) - base;
    const column = integer('column', semgrep ? p.col : p.column, base, lines[line].length - 1 + base) - base;
    const offset = lines[line][column];
    check(offset !== undefined && (!semgrep || p.offset === undefined || p.offset === offset));
    return { line: line + 1, column: column + 1, offset };
  };
}

type Rule = ReturnType<typeof readRule>;
function scanOutput(rule: Rule, content: string, commit: string, raw: unknown) {
  const { binding, path, language, semgrep, pattern: before, fix: after } = rule;
  if (semgrep) {
    const scan = requirePlainObject(raw, 'scan'), paths = requirePlainObject(scan.paths, 'paths');
    check(isDeepStrictEqual(scan.errors, []) && isDeepStrictEqual(paths.scanned, [path]));
    for (const skipped of [scan.skipped_rules, paths.skipped]) check(skipped === undefined || isDeepStrictEqual(skipped, []));
    raw = scan.results;
  }
  const point = positions(content, semgrep), bytes = Buffer.from(content);
  const hits = list('matches', raw, 0, rule.limit, (field, item) => {
    const hit = requirePlainObject(item, field);
    const range = semgrep ? hit : requirePlainObject(hit.range, 'range');
    const start = point(range.start), end = point(range.end);
    const byteOffset = { start: start.offset, end: end.offset };
    check(start.offset < end.offset);
    if (semgrep) {
      check(hit.check_id === binding.id && hit.path === path);
      if (hit.extra !== undefined) check(requirePlainObject(hit.extra, 'extra').fix === undefined);
    } else {
      check(hit.ruleId === binding.id && hit.file === path && hit.language === language);
      check(hit.severity === undefined || hit.severity === 'warning');
      check(isDeepStrictEqual(range.byteOffset, byteOffset) && hit.text === bytes.subarray(start.offset, end.offset).toString());
      check(after === undefined || hit.text === before);
    }
    check(hit.replacement === undefined || hit.replacement === after);
    check(hit.replacementOffsets === undefined || (after !== undefined && isDeepStrictEqual(hit.replacementOffsets, byteOffset)));
    const finding = { rule: binding.id, path, severity: 'warning', message: 'Structural match, not semantic proof. Review required.',
      range: { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column } };
    return { finding, byteOffset };
  });
  const findings = hits.map(m => m.finding);
  if (after === undefined) return { findings, preview: null };
  // Splice only the pinned literal at the unique structural hit, not every textual occurrence.
  check(hits.length === 1);
  const { byteOffset } = hits[0];
  const changed = Buffer.concat([bytes.subarray(0, byteOffset.start), Buffer.from(after), bytes.subarray(byteOffset.end)]);
  check(changed.length <= SOURCE_LIMITS.maxFileBytes);
  return { findings, preview: { path, commit, rule: binding, byteOffset, before, after,
    originalSha256: hash('sha256', bytes), expectedSha256: hash('sha256', changed) } };
}

export async function runStructuralRule(job: ToolExecution, execute: ToolExecutor) {
  try {
    const { workspace, commit, candidateTree, pin } = job;
    const rule = readRule(pin), approved = new Set(job.environments);
    check(approved.size > 0);
    const { items: [item] } = await readRepositorySource(workspace, commit,
      [{ op: 'read', purpose: 'source', id: 'target', path: rule.path }]);
    check(item.status === 'served' && (item.mode === '100644' || item.mode === '100755') && item.content !== undefined);
    // Pin metadata is frozen; its Buffers are not. Check the bytes at delegation, after the Git await.
    fields('args', job.args, []);
    check(job.workspace === workspace && job.commit === commit && job.candidateTree === candidateTree);
    check(job.environments.length > 0 && job.environments.every(env => approved.has(env)));
    const { entry } = pin;
    check(job.pin === pin && entry.path === pin.tool.entry.path && entry.sha256 === pin.tool.entry.sha256
      && entry.data.length && hash('sha256', entry.data) === entry.sha256);
    check(hash('sha256', pin.configs[0].data) === rule.binding.configSha256);
    const { outcome, source, environment, exitCode, stdout } = await execute(job);
    if (outcome !== 'completed') return { result: { outcome, exitCode, source: null, environment: null, stdout: null }, preview: null };
    check(exitCode === 0 && environment && approved.has(environment) && source?.commit === commit);
    text('tree', source.tree, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
    check(candidateTree === null || source.tree === candidateTree);
    const { findings, preview } = scanOutput(rule, item.content, commit, decode(stdout, rule.limit));
    const json = JSON.stringify({ moeReport: 1, tool: pin.tool.id, complete: true,
      coverage: { total: 1, checked: 1, skipped: 0 }, findings });
    check(Buffer.byteLength(json) <= rule.limit && parseDiagnosticReport(json, true).status === 'complete');
    return { result: { outcome, exitCode, source: { commit, tree: source.tree }, environment, stdout: Buffer.from(json) }, preview };
  } catch {
    const result: ToolExecutionResult = { outcome: 'failed', exitCode: null, source: null, environment: null, stdout: null };
    return { result, preview: null };
  }
}
