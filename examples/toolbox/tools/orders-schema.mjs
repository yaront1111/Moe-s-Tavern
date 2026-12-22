import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: { data } } = parseArgs({ options: { data: { type: 'string' } } });
const rules = JSON.parse(readFileSync(new URL('./orders.schema.json', import.meta.url), 'utf8'));
const records = JSON.parse(readFileSync(data, 'utf8'));
if (!Array.isArray(records)) throw new TypeError('Expected an array of orders');

const findings = [];
for (const [index, record] of records.entries()) {
  for (const [rule, expected] of Object.entries(rules)) {
    const actual = typeof record?.[rule];
    if (actual !== expected) findings.push({
      rule, severity: 'error', message: 'Unexpected field type',
      symbol: `[${index}]`, expected, actual,
    });
  }
}
console.log(JSON.stringify({
  moeReport: 1, tool: 'orders-schema', complete: true,
  coverage: { total: records.length, checked: records.length, skipped: 0 }, findings,
}));
process.exitCode = findings.length ? 1 : 0;
