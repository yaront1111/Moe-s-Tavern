import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const { tools: [tap, orders] } = JSON.parse(readFileSync(new URL('./moe-toolbox.json', import.meta.url), 'utf8'));

// Reproduce the runner layout for trusted local fixtures, not VM isolation.
function run(tool, args, sources) {
  const job = mkdtempSync(join(tmpdir(), 'moe-toolbox-'));
  const put = (path, bytes) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  };
  try {
    const cwd = join(job, 'source');
    mkdirSync(cwd);
    for (const { path, sha256 } of [tool.entry, ...(tool.configs ?? [])]) {
      const bytes = readFileSync(new URL(path, import.meta.url));
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`Stale sha256: ${path}`);
      put(join(job, 'tool', path), bytes);
    }
    for (const [path, bytes] of Object.entries(sources)) {
      if (tool.scope.read.some(root => path === root || path.startsWith(root + '/'))) put(join(cwd, path), bytes);
    }
    const argv = (tool.arguments ?? []).map(({ name }) => name).sort()
      .filter(name => Object.hasOwn(args, name)).map(name => `--${name}=${args[name]}`);
    const result = spawnSync(process.execPath, [join('..', 'tool', tool.entry.path), ...(tool.args ?? []), ...argv], {
      cwd, env: {}, encoding: 'utf8', timeout: tool.limits.timeoutMs, maxBuffer: tool.limits.maxOutputBytes,
    });
    if (result.error) throw result.error;
    return result;
  } finally {
    rmSync(job, { recursive: true, force: true });
  }
}

const summarize = log => {
  const path = 'logs/example = run.tap';
  return run(tap, { log: path }, { [path]: log });
};
const checkOrders = data => run(orders, { data: 'data/orders.json' }, { 'data/orders.json': data });

test('TAP findings include nested failures but not SKIP or TODO', () => {
  const { status, stdout } = summarize([
    'TAP version 13', 'ok 1 - passes', '    not ok 1 - failed \\# SKIP',
    '    ok 2 - skipped # SKIP unavailable', '    not ok 3 - pending # TODO',
    '    1..3', 'not ok 2 - parent', '1..2', '',
  ].join('\n'));
  assert.equal(status, 1);
  assert.deepEqual(JSON.parse(stdout), {
    moeReport: 1, tool: 'tap-summary', complete: true,
    coverage: { total: 5, checked: 3, skipped: 2 }, findings: [
      { rule: 'failed # SKIP', severity: 'error', message: 'Test failed' },
      { rule: 'parent', severity: 'error', message: 'Test failed' },
    ],
  });
});

test('a complete passing TAP log exits zero', () => {
  const { status, stdout } = summarize('ok 1 - passes\r\n1..1\r\n');
  assert.equal(status, 0);
  assert.equal(JSON.parse(stdout).complete, true);
});

test('a file import failure can repeat a TAP result number in a complete run', () => {
  const { status, stdout } = summarize('ok 1 - a\nok 2 - b\nnot ok 2 - imp.test.mjs\n1..3\n');
  assert.equal(status, 1);
  assert.deepEqual(JSON.parse(stdout), {
    moeReport: 1, tool: 'tap-summary', complete: true,
    coverage: { total: 3, checked: 3, skipped: 0 },
    findings: [{ rule: 'imp.test.mjs', severity: 'error', message: 'Test failed' }],
  });
});

test('TAP text inside a diagnostic block is not a result', () => {
  const { status, stdout } = summarize([
    'not ok 1 - failed', '  ---', '  error: |-', '    not ok 1 - diagnostic', '    1..1', '  ...', '1..1', '',
  ].join('\n'));
  assert.equal(status, 1);
  const { complete, findings } = JSON.parse(stdout);
  assert.equal(complete, true);
  assert.deepEqual(findings.map(({ rule }) => rule), ['failed']);
});

for (const [reason, log] of Object.entries({
  'no test results': 'TAP version 13\n',
  'zero plan': '1..0\n',
  'missing plan': 'ok 1 - passes\n',
  'short log': 'not ok 1 - failed\n1..2\n',
  'short nested plan': '    ok 1 - child\n    1..2\nok 1 - parent\n1..1\n',
  'missing nested plan': '    ok 1 - child\nok 1 - parent\n1..1\n',
  'misplaced plan': '1..1\nok 1 - passes\n',
  'duplicate plan': 'ok 1 - passes\n1..2\n1..1\n',
})) test(`incomplete TAP: ${reason}`, () => {
  const { status, stdout } = summarize(log);
  assert.equal(status, 2);
  assert.equal(JSON.parse(stdout).complete, false);
});

test('order checker reports field type errors at the record index', () => {
  const { status, stdout } = checkOrders('[{"id":"a","total":10},{"id":"b","total":"10"}]');
  assert.equal(status, 1);
  assert.deepEqual(JSON.parse(stdout), {
    moeReport: 1, tool: 'orders-schema', complete: true,
    coverage: { total: 2, checked: 2, skipped: 0 },
    findings: [{
      rule: 'total', severity: 'error', message: 'Unexpected field type',
      symbol: '[1]', expected: 'number', actual: 'string',
    }],
  });
});

test('a null order breaks every pinned rule', () => {
  const { status, stdout } = checkOrders('[null]');
  assert.equal(status, 1);
  assert.deepEqual(JSON.parse(stdout).findings.map(({ rule, expected, actual }) => [rule, expected, actual]),
    [['id', 'string', 'undefined'], ['total', 'number', 'undefined']]);
});

for (const [input, error] of [['not json', /SyntaxError/], ['{}', /Expected an array of orders/]]) {
  test(`order checker rejects ${input} without a report`, () => {
    const { status, stdout, stderr } = checkOrders(input);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, error);
  });
}

test('a sibling of a scope.read root is not copied', () => {
  const path = 'logs-private/run.tap';
  const { status, stdout, stderr } = run(tap, { log: path }, { [path]: 'ok 1 - passes\n1..1\n' });
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /ENOENT.*logs-private/);
});

test('a stale config pin names the refused file', () => {
  const stale = { ...orders, configs: orders.configs.map(config => ({ ...config, sha256: '0'.repeat(64) })) };
  assert.throws(() => run(stale, {}, {}), { message: 'Stale sha256: tools/orders.schema.json' });
});
