import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { SemanticItem, SemanticQuery, SemanticSource } from '../context/semanticSource.js';
import { isCleanReport, MAX_REPORT_BYTES, parseDiagnosticReport } from './diagnostics.js';
import { duplicateUnusedReport } from './duplicateUnused.js';

const pin = { identity: 'sha256:' + 'a'.repeat(64), read: Object.freeze(['src']) };
const commit = 'c'.repeat(40);
const file = { file: 'src/lost.ts', files: [{ name: 'src/lost.ts' }] };
const unused = { file: 'src/a.ts', exports: [{ name: 'idle', line: 1, col: 14, message: 'SECRET' }] };
const knip = JSON.stringify({ issues: [file, unused] });
const a = { name: unused.file, start: 2, end: 5 };
const b = { name: 'src/b.ts', start: 7, end: 10, blame: { author: 'SECRET' } };
const clone = (firstFile = a, secondFile: typeof a = b, isNew?: boolean) =>
  JSON.stringify({ duplicates: [{ firstFile, secondFile, isNew, fragment: 'SECRET' }] });
const jscpd = clone(a, b, false);

function scan(options: Partial<Parameters<typeof duplicateUnusedReport>[0]>) {
  const input = Object.freeze({ commit, ...pin, ...options });
  const before = JSON.stringify(input);
  const json = duplicateUnusedReport(input);
  expect(JSON.stringify(input)).toBe(before);
  expect(json).toMatch(/^\{"moeReport":1,/);
  expect(json).not.toMatch(/SECRET|"patch"/);
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  const report = parseDiagnosticReport(json, true);
  expect(report.tool).toBe('duplicate-unused');
  for (const f of report.findings) expect(['warning', 'info']).toContain(f.severity);
  return report;
}

it('locates both kinds of possible orphan without assuming static analysis sees every use', () => {
  const result = scan({ knip });
  expect(result).toMatchObject({ status: 'complete', coverage: { total: 1, checked: 1, skipped: 0 }, findings: [
    { rule: 'unused-file', path: file.file }, { rule: 'unused-export', path: a.name, symbol: 'idle',
      range: { startLine: 1, startColumn: 14 }, actual: 'caller: unknown' },
  ] });
  for (const f of result.findings) expect(f.message).toMatch(/dynamic registration.*public API.*uncertain/i);
});

it('orders both duplicate ranges canonically, including within one file', () => {
  const pair = scan({ jscpd }).findings;
  expect(pair).toMatchObject([{ rule: 'duplicate', path: a.name, range: { startLine: 2, endLine: 5 },
    actual: 'src/b.ts:7-10; baseline: unknown' }]);
  expect(scan({ jscpd: clone(b, a) }).findings).toEqual(pair);
  const same = scan({ jscpd: clone({ ...b, name: a.name }, a) }).findings[0];
  expect(same.range).toEqual(pair[0].range);
  expect(same.actual).toContain('src/a.ts:7-10');
  expect(same.fingerprint).not.toBe(pair[0].fingerprint);
  expect(scan({ jscpd: clone({ ...a, start: 3 }, { ...b, end: 11 }) }).findings[0].fingerprint).toBe(pair[0].fingerprint);
});

it('combines reports without editing the files they name', () => {
  const cwd = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-orphan-'));
  const lines = 'export const idle = 1;\n' + 'work();\n'.repeat(9);
  try {
    process.chdir(dir);
    fs.mkdirSync('src');
    const files = [a.name, b.name, file.file];
    for (const name of files) fs.writeFileSync(name, lines);
    const report = scan({ knip, jscpd });
    expect(report.coverage).toEqual({ total: 2, checked: 2, skipped: 0 });
    expect(report.findings).toHaveLength(3);
    for (const name of files) expect(fs.readFileSync(name, 'utf8')).toBe(lines);
  } finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
});

const empty = '{"issues":[]}';
it('counts empty scans but not unfinished requests', () => {
  expect(isCleanReport(scan({ knip: empty.padEnd(MAX_REPORT_BYTES) }))).toBe(true);
  expect(scan({ knip, jscpd: null })).toMatchObject({ status: 'incomplete', coverage: { total: 2, checked: 1, skipped: 1 } });
});

it.each([
  {}, { knip: null }, { jscpd: 'SECRET' }, { knip: '{"issues":{},"issues":[]}' },
  { knip: '{"issues":[{"file":"src/x","files":null}]}' }, { knip: '{"issues":[],"suppressed":{}}' },
  { knip: '{"issues":[{"file":"src/x"}]}' }, { knip: knip.replace('"idle"', '""') },
  { knip: knip.replace('"name":"src/lost.ts"', '"name":"src/other.ts"') },
  { knip: knip.replace('"col":14', '"col":0') }, { knip: knip.replace('src/lost.ts', 'src/../SECRET') },
  { jscpd: '{"duplicates":[{}]}' }, { jscpd: clone({ ...a, start: 0 }) }, { jscpd: clone(a, { ...b, end: 3 }) },
  { jscpd: jscpd.replace('false', '0') }, { jscpd: jscpd.replace('"start":', '"st\\u0061rt":0,"start":') },
  { jscpd, focus: ['src2'] }, { knip, read: ['../src'] }, { knip, read: [a.name] },
  { jscpd: clone({ ...a, name: 'src2/SECRET' }, b, false), focus: [b.name], baseline: pin },
  { jscpd: clone(a, { ...b, name: 'src/\u00ad.ts' }) },
  { knip: knip.replace('SECRET', 'é'.repeat(MAX_REPORT_BYTES / 2)) },
  { knip: JSON.stringify({ issues: [{ file: a.name, exports: Array(2000).fill({ name: 'x' }) }] }) },
])('fails closed with a bounded reason on absent, invalid or oversized input/output %#', options => {
  const report = scan(options);
  expect(report.status).toBe('incomplete');
  expect(report.findings[0]).toMatchObject({ rule: 'incomplete', message: expect.stringMatching(/\S/) });
  expect(isCleanReport(report)).toBe(false);
});

it('keeps a focused pair whole and filters current and suppressed Knip issues alike', () => {
  const debt = JSON.stringify({ issues: [], suppressed: [file, unused] });
  const focus = [a.name];
  const current = scan({ knip, focus }).findings;
  const old = scan({ knip: debt, focus }).findings;
  expect(current).toHaveLength(1);
  expect(old).toMatchObject([{ fingerprint: current[0].fingerprint, actual: expect.stringContaining('baseline: suppressed') }]);
  expect(scan({ jscpd, focus: [b.name] }).findings).toEqual(scan({ jscpd }).findings);
  expect(scan({ jscpd, focus: [file.file], baseline: pin }).findings).toEqual([]);
  expect(scan({ knip: debt, read: focus }).status).toBe('incomplete');
});

it('accepts exact-file roots in either order, never an unauthorized peer even outside focus', () => {
  const read = Object.freeze([b.name, a.name]);
  const baseline = { ...pin, read: [a.name, b.name] };
  const result = scan({ jscpd, read, baseline, focus: [a.name] });
  expect(result.findings[0].actual).toBe('src/b.ts:7-10; baseline: existing');
  expect(scan({ jscpd, read: [a.name, file.file], focus: [file.file] }).status).toBe('incomplete');
});

it.each([
  [undefined, true, 'unknown'], [{ ...pin, identity: 'sha256:' + 'b'.repeat(64) }, false, 'unknown'],
  [{ ...pin, read: [a.name] }, true, 'unknown'], [pin, undefined, 'unknown'],
  [pin, false, 'existing'], [pin, true, 'new'],
] as const)('binds native baseline annotations to the pin and roots, not the fingerprint %#', (baseline, isNew, label) => {
  const f = scan({ jscpd: clone(a, b, isNew), baseline }).findings[0];
  expect(f).toMatchObject({ actual: 'src/b.ts:7-10; baseline: ' + label });
  expect(f.fingerprint).toBe(scan({ jscpd }).findings[0].fingerprint);
});

const query = { id: 'q', op: 'references', purpose: 'caller', path: a.name, name: 'idle' } as const;
const content = JSON.stringify({ 'src\\caller.ts': { Function: [{ name_path: 'use',
  body_location: { start_line: 5, end_line: 8 }, content_around_reference: 'SECRET' }] } });
const item: SemanticItem = { id: 'q', op: 'references', purpose: 'caller', tool: 'find_referencing_symbols',
  status: 'served', content, bytes: Buffer.byteLength(content) };
const source: SemanticSource = { manifest: { commit, analyzer: { name: 'serena', version: '1', protocolVersion: '1' } },
  items: [item], bytes: item.bytes, complete: true, limitations: [] };
function withEvidence(queries: SemanticQuery[], result: SemanticSource) {
  return scan({ knip, references: { queries, source: result } }).findings[1];
}

it('retains only a one-based enclosing symbol location from a served Serena reference', () => {
  const other = { ...item, id: 'other', content: 'SECRET', bytes: 6 };
  const f = withEvidence([{ ...query, id: other.id, name: 'other' }, query], {
    ...source, items: [item, other], bytes: item.bytes + other.bytes,
  });
  expect(f).toMatchObject({ actual: 'caller (enclosing symbol): src/caller.ts:6' });
  expect(f.fingerprint).toBe(scan({ knip }).findings[1].fingerprint);
});

const unbound: Partial<SemanticItem>[] = [
  ...['{}', 'SECRET', content.replace('src', 'src2'), content.replace('5', '-1'), content.replace('8', '4'),
    content.replace('SECRET', 'x'.repeat(65_536))].map(content => ({ content, bytes: Buffer.byteLength(content) })),
  { bytes: 0 }, { inconclusive: true }, { status: 'truncated' }, { status: 'unavailable' },
  { tool: 'find_symbol' }, { purpose: 'source' }, { op: 'symbol' }, { id: 'other' }, { fallback: {
    id: 'q', op: 'search', status: 'served', purpose: 'caller', bytes: item.bytes, content } },
];
it.each<[SemanticQuery[], SemanticSource]>([
  [[{ ...query, name: 'other' }], source], [[{ ...query, path: b.name }], source],
  [[{ ...query, purpose: 'source' }], source], [[{ ...query, op: 'symbol' }], source],
  [[query, query], source], [[query], { ...source, items: [item, item] }],
  [[query], { ...source, manifest: { ...source.manifest, commit: 'a'.repeat(40) } }],
  ...unbound.map<[SemanticQuery[], SemanticSource]>(over => [[query], { ...source, items: [{ ...item, ...over }] }]),
])('treats absent or unbound caller evidence as unknown %#', (queries, result) => {
  expect(withEvidence(queries, result)).toMatchObject({ actual: 'caller: unknown' });
});
