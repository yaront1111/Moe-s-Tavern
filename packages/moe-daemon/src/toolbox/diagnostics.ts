/**
 * Adapter stdout is one JSON object:
 * {moeReport:1, tool:TOOL_ID, complete:boolean, coverage:{total,checked,skipped},
 *  findings:[{rule, severity:"error"|"warning"|"info", message, path?, symbol?, expected?, actual?,
 *             range?:{startLine,startColumn?,endLine?,endColumn?}}]}
 * Use a rule or test id, project-relative paths and one-based positions. Keep volatile values
 * in expected/actual, not message: fingerprints deliberately survive a move within a file.
 */
import { createHash } from 'node:crypto';
import type { DiagnosticReportStatus } from '../types/schema.js';
import { invalidInput, MoeError } from '../util/errors.js';
import { fields, integer, list, oneOf, projectPath, refuseRepeatedKeys, text, TOOL_ID } from './manifest.js';

export const MAX_REPORT_BYTES = 262_144;
const UNFINISHED = 'runner not finished';
const MAX = Number.MAX_SAFE_INTEGER;

export interface DiagnosticReport {
  tool: string | null;
  status: DiagnosticReportStatus;
  reason: string | null;
  coverage: { total: number; checked: number; skipped: number } | null;
  findings: ReturnType<typeof finding>[];
}

function range(field: string, value: unknown) {
  const raw = fields(field, value, ['startLine', 'startColumn', 'endLine', 'endColumn']);
  const startLine = integer(`${field}.startLine`, raw.startLine, 1, MAX);
  const result: { startLine: number; startColumn?: number; endLine?: number; endColumn?: number } = { startLine };
  if (raw.startColumn !== undefined) result.startColumn = integer(`${field}.startColumn`, raw.startColumn, 1, MAX);
  if (raw.endLine !== undefined) result.endLine = integer(`${field}.endLine`, raw.endLine, startLine, MAX);
  const minColumn = (result.endLine ?? startLine) > startLine ? 1 : result.startColumn ?? 1;
  if (raw.endColumn !== undefined) result.endColumn = integer(`${field}.endColumn`, raw.endColumn, minColumn, MAX);
  return result;
}

function finding(tool: string, field: string, value: unknown) {
  const raw = fields(field, value, ['rule', 'severity', 'message', 'path', 'range', 'symbol', 'expected', 'actual']);
  const clean = (key: string, limit = 2000) => text(`${field}.${key}`, raw[key], /.*/s).slice(0, limit)
    .replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}]/gu, '\ufffd');
  const rule = clean('rule', 512);
  if (!rule.trim()) throw invalidInput(`${field}.rule`, 'missing id');
  const severity = oneOf(`${field}.severity`, raw.severity, ['error', 'warning', 'info']);
  const message = clean('message');
  const path = raw.path === undefined ? undefined : projectPath(`${field}.path`, text(`${field}.path`, raw.path, /^[^\p{Cf}]*$/u));
  const symbol = raw.symbol === undefined ? undefined : clean('symbol', 256);
  const key = JSON.stringify([tool, rule, path, symbol, message]);
  return {
    rule, severity, message,
    ...(path === undefined ? {} : { path }),
    ...(symbol === undefined ? {} : { symbol }),
    ...(raw.range === undefined ? {} : { range: range(`${field}.range`, raw.range) }),
    ...(raw.expected === undefined ? {} : { expected: clean('expected') }),
    ...(raw.actual === undefined ? {} : { actual: clean('actual') }),
    fingerprint: 'sha256:' + createHash('sha256').update(key).digest('hex'),
  };
}

export function emptyReport(status: 'malformed' | 'incomplete', reason: string): DiagnosticReport {
  return { tool: null, status, reason, coverage: null, findings: [] };
}

export function parseDiagnosticReport(json: string, finished: boolean): DiagnosticReport {
  try {
    if (Buffer.byteLength(json) > MAX_REPORT_BYTES) return emptyReport('incomplete', `report exceeds ${MAX_REPORT_BYTES} bytes`);
    const raw = fields('report', JSON.parse(json), ['moeReport', 'tool', 'complete', 'coverage', 'findings']);
    integer('moeReport', raw.moeReport, 1, 1);
    const tool = text('tool', raw.tool, TOOL_ID);
    if (typeof raw.complete !== 'boolean') throw invalidInput('complete', 'must be boolean');
    const c = fields('coverage', raw.coverage, ['total', 'checked', 'skipped']);
    const total = integer('coverage.total', c.total, 0, MAX);
    const checked = integer('coverage.checked', c.checked, 0, MAX);
    const skipped = integer('coverage.skipped', c.skipped, 0, MAX);
    const findings = list('findings', raw.findings, 0, MAX, (at, item) => finding(tool, at, item));
    refuseRepeatedKeys(json);
    const reason = !finished ? UNFINISHED : !raw.complete ? 'complete is false'
      : checked + skipped !== total ? 'coverage mismatch' : null;
    return { tool, status: reason ? 'incomplete' : 'complete', reason, coverage: { total, checked, skipped }, findings };
  } catch (error) {
    if (!finished) return emptyReport('incomplete', UNFINISHED);
    // Never persist a JSON parser message or the tool's own keys/values.
    const field = error instanceof MoeError ? error.context?.field : 'JSON';
    return emptyReport('malformed', field === 'manifest' ? 'repeated report key' : `invalid ${field}`);
  }
}

export function isCleanReport(report: DiagnosticReport): boolean {
  return report.status === 'complete' && report.coverage !== null && report.coverage.checked > 0
    && report.coverage.skipped === 0 && !report.findings.some(item => item.severity === 'error');
}
