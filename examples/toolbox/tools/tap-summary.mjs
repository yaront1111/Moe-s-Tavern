import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: { log } } = parseArgs({ options: { log: { type: 'string' } } });
const findings = [];
// Node indents child groups by four spaces and closes each with its own plan.
const counts = [0];
let total = 0, skipped = 0, planned = false, valid = true, diagnosticEnd;
for (const line of readFileSync(log, 'utf8').split(/\r?\n/)) {
  if (diagnosticEnd !== undefined) {
    if (line === diagnosticEnd) diagnosticEnd = undefined;
    continue;
  }
  const diagnostic = /^((?: {4})* {2})---$/.exec(line);
  if (diagnostic) {
    diagnosticEnd = diagnostic[1] + '...';
    continue;
  }
  // Count results, not ordinals: Node can reuse a number for a file-level failure.
  const result = /^((?: {4})*)(?:1\.\.(\d+)|(ok|not ok) \d+ - (.*))$/.exec(line);
  if (!result) continue;
  const [, indent, plan, status, name] = result;
  const depth = indent.length / 4;
  valid &&= !planned && counts.length <= depth + 1;
  const count = counts[depth] ?? 0;
  if (plan !== undefined) {
    valid &&= Number(plan) === count;
    if (depth === 0) planned = true;
    else if (counts.length > depth) counts.length = depth;
    continue;
  }
  counts[depth] = count + 1;
  total++;
  if (/\s+#\s+(SKIP|TODO)\b/i.test(name)) skipped++;
  else if (status === 'not ok') findings.push({
    rule: name.replaceAll('\\#', '#').trim() || 'Unnamed test',
    severity: 'error',
    message: 'Test failed',
  });
}
const complete = valid && planned && counts[0] > 0 && diagnosticEnd === undefined;
console.log(JSON.stringify({
  moeReport: 1, tool: 'tap-summary', complete,
  coverage: { total, checked: total - skipped, skipped }, findings,
}));
process.exitCode = !complete ? 2 : findings.length ? 1 : 0;
