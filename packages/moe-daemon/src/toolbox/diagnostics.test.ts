import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport as parse } from './diagnostics.js';

const coverage = { total: 2, checked: 2, skipped: 0 };
const finding = { rule: 'test', severity: 'warning', path: 'src/a.ts', symbol: 'fn', message: 'diff' };
const json = (over = {}) => JSON.stringify({ moeReport: 1, tool: 'lint', complete: true, coverage, findings: [finding], ...over });
const withFinding = (over: object) => json({ findings: [{ ...finding, ...over }] });

it('accepts exactly 256 KiB in UTF-8, but never parses an extra byte', () => {
  const raw = withFinding({ message: 'é' }).padEnd(262_143);
  expect(Buffer.byteLength(raw)).toBe(MAX_REPORT_BYTES);
  expect(parse(raw, true).status).toBe('complete');
  expect(parse(raw + ' ', true)).toMatchObject({ status: 'incomplete', reason: expect.stringMatching(/bytes/), findings: [] });
});

it.each([
  [json(), false, /finished/, 1], ['{', false, /finished/, 0],
  [json({ complete: false }), true, /complete/, 1],
  [json({ coverage: { ...coverage, total: 3 } }), true, /coverage/, 1],
] as const)('keeps parsed findings on incomplete output %#', (raw, finished, reason, count) => {
  const report = parse(raw, finished);
  expect([report.status, report.reason, report.findings.length, isCleanReport(report)]).toEqual([
    'incomplete', expect.stringMatching(reason), count, false]);
});

it.each([
  ['secret', 'JSON'], [json({ moeReport: 2 }), 'moeReport'], [json({ tool: 'SECRET' }), 'tool'],
  [json({ complete: 1 }), 'complete'], [json({ coverage: { ...coverage, skipped: -1 } }), 'coverage.skipped'],
  [json({ findings: null }), 'findings'], [json().replace('"checked"', '"skipped":1,"checked"'), 'report'],
  [withFinding({ secret: 1 }), 'findings[0]'], [withFinding({ severity: 'secret' }), 'severity'],
  [withFinding({ path: '../x' }), 'path'], [withFinding({ path: 'x\u00ad' }), 'path'],
  [withFinding({ range: { startLine: 2, endLine: 1 } }), 'range.endLine'],
  [withFinding({ range: { startLine: 1, startColumn: 3, endColumn: 2 } }), 'range.endColumn'],
  [withFinding({ expected: null }), 'expected'], [withFinding({ rule: '' }), 'rule'],
])('reports only the malformed field %#', (raw, field) => {
  const report = parse(raw, true);
  expect(report).toMatchObject({ status: 'malformed', reason: expect.stringContaining(field), findings: [] });
  expect(report.reason).not.toMatch(/secret/i);
  expect(isCleanReport(report)).toBe(false);
});

it('bounds each free text field and neutralizes controls, format characters and split pairs', () => {
  const long = 'a'.repeat(2001);
  const raw = withFinding({ rule: long, symbol: long, message: '\x1b[31m\u202e\n\t\ud800', expected: long, actual: long.slice(2) + '😀' });
  expect(parse(raw, true).findings[0]).toMatchObject({
    rule: long.slice(0, 512), symbol: long.slice(0, 256), message: '\ufffd[31m\ufffd\n\t\ufffd',
    expected: long.slice(1), actual: long.slice(2) + '\ufffd',
  });
});

it('fingerprints only tool, rule, path, symbol and message in that order', () => {
  const hash = (raw: string) => parse(raw, true).findings[0].fingerprint;
  const key = JSON.stringify(['lint', 'test', 'src/a.ts', 'fn', 'diff']);
  expect(hash(json())).toBe('sha256:' + createHash('sha256').update(key).digest('hex'));
  expect(hash(withFinding({ range: { startLine: 9 }, expected: '', actual: 'z', severity: 'info' }))).toBe(hash(json()));
  for (const field of ['tool', 'rule', 'path', 'symbol', 'message']) {
    expect(hash(field === 'tool' ? json({ tool: 'other' }) : withFinding({ [field]: 'other' }))).not.toBe(hash(json()));
  }
});

it('omits absent fields so a minimal finding round trips through JSON', () => {
  const minimal = { rule: 'test', severity: 'error', message: 'fail', range: { startLine: 1 } };
  const report = parse(json({ findings: [minimal] }), true);
  expect(report.findings).toStrictEqual([{ ...minimal, fingerprint: expect.any(String) }]);
});

it.each([
  [json(), true], [withFinding({ severity: 'info' }), true], [withFinding({ severity: 'error' }), false],
  [json({ coverage: { total: 0, checked: 0, skipped: 0 } }), false],
  [json({ coverage: { total: 2, checked: 1, skipped: 1 } }), false],
] as const)('judges complete report %# by coverage and severity', (raw, clean) => {
  const report = parse(raw, true);
  expect([report.status, report.reason, isCleanReport(report)]).toEqual(['complete', null, clean]);
});
