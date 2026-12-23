import { buildBaselineReport } from './baseline-report.mjs';
import { BASELINE_ROLES, fail, readComparisonConfig, readExpectedManifest } from './baseline-record.mjs';

const entries = (keys, value) => Object.fromEntries(keys.map(key => [key, value(key)]));
const agrees = (observed, expected) => observed.length === 1 && observed[0] === expected;
const environment = ['snapshotDigest', 'platform', 'nodeVersion', 'cliVersion'];
const sides = ['before', 'after'];
const counters = { repair: ['qaRejections', 'reopenCount', 'repairAttempts'],
  retrieval: ['sourceRetrievals', 'retrievedBytes'], latency: ['firstCodeChangeMs', 'endToEndMs'] };
const recordGroups = Object.keys(counters);
const receiptLoss = /^(receipt directory unavailable|receipt file limit reached|receipt data unavailable or over limit|malformed receipt lines skipped)$/;
const limitations = Object.freeze(['One run per workload per arm; no variability estimate.',
  'Tokens are not money or subscription quota.',
  'An after arm with no tool runs does not show that the toolbox was on.']);

function armOf(arm, expected) {
  // Do not let baseline's manifest validation turn a corpus drift gap into a fatal error.
  const { rows } = buildBaselineReport(arm);
  const ids = new Set(expected.workloads.map(workload => workload.id));
  for (const row of rows) if (!ids.has(row.id)) fail('records', `unexpected workload ${row.id}`);
  return new Map(rows.map(row => {
    const project = arm.usageByWorkload?.[row.id];
    const usage = project?.wholeTasks.find(entry => entry.taskId === row.usage.taskId);
    const roles = new Map(usage?.byRole?.map(entry => [entry.role, entry]));
    const record = arm.records.find(entry => entry.workload.id === row.id);
    const logsComplete = project?.summary.coverageComplete === true && project.unattributed.length === 0
      && !record.notes.some(note => receiptLoss.test(note))
      && usage?.byRole?.every(role => role.unknownLaunchRecords === 0)
      && usage.launches === usage.byRole.reduce((total, role) => total + role.launches, 0)
      && row.roles.every(pin => pin.launches === null || pin.launches === (roles.get(pin.role)?.launches ?? 0));
    return [row.id, { row, run: record.run, roles, usage, logsComplete }];
  }));
}

function armGaps(arm, workload, expected, config, side) {
  if (!arm) return [`${side}.record`, `${side}.usage`];
  const { row, run, roles, usage, logsComplete } = arm;
  const gaps = [];
  if (!usage) gaps.push('usage');
  if (row.caseDigest !== workload.caseDigest) gaps.push('caseDigest');
  if (row.corpusVersion !== config.corpusVersion || row.corpusVersion !== expected.corpusVersion) gaps.push('corpusVersion');
  for (const key of ['moeCommit', 'wallClockCapMs']) if (run[key] !== config[key]) gaps.push(key);
  if (run.repetitionsPlanned !== 1) gaps.push('repetitionsPlanned');
  if (usage && (!usage.byRole || [...roles.keys()].some(role => !BASELINE_ROLES.includes(role)))) gaps.push('usage.role');
  for (const { role, cli, model, effort } of config.roles) {
    const pin = row.roles.find(entry => entry.role === role);
    const observed = roles.get(role);
    if (pin ? pin.cli !== cli : observed) gaps.push(`roles.${role}.cli`);
    // The baseline record's model is the served model, not the request.
    if (observed && !agrees(observed.requestedModels, model)) gaps.push(`roles.${role}.model`);
    if ((pin?.effort != null && pin.effort !== effort) || (observed && !agrees(observed.requestedEfforts, effort))) gaps.push(`roles.${role}.effort`);
    if (observed && !observed.reportedModels.length && logsComplete) gaps.push(`roles.${role}.servedModels`);
  }
  const tools = usage?.diagnosticTools;
  if (tools?.status !== 'observed') gaps.push('toolStore');
  if (side === 'before' && tools?.invocations > 0) gaps.push('toolInvocations');
  if (side === 'after' && tools?.tools.some(tool => !config.tools.some(pin => pin.tool === tool.tool && pin.identity === tool.identity))) gaps.push('toolIdentity');
  return gaps.map(gap => `${side}.${gap}`);
}

const measured = (observed, unknownRecords = Number(observed === null)) => ({ observed, unknownRecords });

function sum(parts, key = 'observed') {
  const known = parts.filter(part => part[key] !== null);
  const total = known.reduce((value, part) => value + part[key], 0);
  const overflow = !Number.isSafeInteger(total);
  return { [key]: known.length && !overflow ? total : null,
    unknownRecords: parts.reduce((count, part) => count + part.unknownRecords, Number(overflow)) };
}

const tokenPart = (usage, field) => {
  const metric = usage[field];
  return { ...metric, unknownRecords: Math.max(Number(metric.observedTokens === null), metric.unknownRecords) };
};

function armMetrics(arm, arms, ids) {
  const { summary: { acceptance, efficiency, usage, byStatus } } = buildBaselineReport({
    ...arm, records: arm.records.filter(record => ids.has(record.workload.id)),
  });
  const runs = [...ids].map(id => arms.get(id));
  const fields = Object.keys(usage.totals);
  const complete = efficiency.complete && runs.every(run => run.logsComplete);
  const byRole = entries(BASELINE_ROLES, name => {
    const roles = runs.map(run => ({ role: run.roles.get(name), complete: run.logsComplete }));
    return { launches: sum(roles.map(({ role, complete }) => role
      ? measured(role.launches || (role.unknownLaunchRecords ? null : 0), role.unknownLaunchRecords)
      : measured(complete ? 0 : null))),
    usage: entries(fields, field => sum(roles.map(({ role, complete }) => role ? tokenPart(role.usage, field)
      : { observedTokens: complete ? 0 : null, unknownRecords: complete ? 0 : 1 }), 'observedTokens')) };
  });
  return { acceptance, byStatus, efficiency, complete, byRole,
    usage: entries(fields, field => sum(runs.map(run => tokenPart(run.usage.usage, field)), 'observedTokens')),
    ...entries(recordGroups, group => entries(counters[group], key => sum(runs.map(run => measured(run.row[group][key]))))) };
}

const deltaOf = (a, b, key) => !a.unknownRecords && !b.unknownRecords && a[key] !== null && b[key] !== null ? b[key] - a[key] : null;
const deltas = (a, b, key = 'observed', complete = true) => entries(Object.keys(a), name => complete ? deltaOf(a[name], b[name], key) : null);

function metricDelta(a, b) {
  const complete = a.complete && b.complete;
  const x = a.efficiency.observedTokensPerAcceptedChange;
  const y = b.efficiency.observedTokensPerAcceptedChange;
  return { acceptedChanges: b.acceptance.accepted - a.acceptance.accepted,
    tokensPerAcceptedChange: complete && x !== null && y !== null ? y - x : null,
    usage: deltas(a.usage, b.usage, 'observedTokens', complete),
    byRole: entries(BASELINE_ROLES, role => ({ launches: complete ? deltaOf(a.byRole[role].launches, b.byRole[role].launches, 'observed') : null,
      usage: deltas(a.byRole[role].usage, b.byRole[role].usage, 'observedTokens', complete) })),
    ...entries(recordGroups, group => deltas(a[group], b[group])) };
}

function toolMetrics(arm, ids) {
  const tools = [...ids].map(id => arm.get(id).usage.diagnosticTools);
  return { invocations: sum(tools.map(tool => measured(tool.invocations))),
    durationMs: sum(tools.map(({ durationMs }) => ({ ...durationMs,
      unknownRecords: Math.max(Number(durationMs.observedMs === null), durationMs.unknownRecords) })), 'observedMs') };
}

function avoided(matched, a, b) {
  const reason = !matched ? 'unmatched' : [a, b].some(arm => arm.row.acceptance !== 'accepted') ? 'not-accepted-in-both'
    : !a.logsComplete || !b.logsComplete ? 'incomplete-usage' : null;
  return { reason, total: reason ? null : a.usage.launches - b.usage.launches,
    byRole: entries(BASELINE_ROLES, role => reason ? null : (a.roles.get(role)?.launches ?? 0) - (b.roles.get(role)?.launches ?? 0)) };
}

export function buildComparisonReport({ config: rawConfig, expected: rawExpected, before, after }) {
  const config = readComparisonConfig(rawConfig);
  const expected = readExpectedManifest(rawExpected);
  const arms = { before: armOf(before, expected), after: armOf(after, expected) };
  const pairs = expected.workloads.map(workload => {
    const { id } = workload;
    const a = arms.before.get(id);
    const b = arms.after.get(id);
    const gaps = [...armGaps(a, workload, expected, config, 'before'), ...armGaps(b, workload, expected, config, 'after')];
    for (const key of environment) {
      const x = a?.row[key] ?? a?.run[key], y = b?.row[key] ?? b?.run[key];
      if (x == null || y == null || x !== y) gaps.push(key);
    }
    for (const role of BASELINE_ROLES) {
      const x = a?.roles.get(role)?.reportedModels;
      const y = b?.roles.get(role)?.reportedModels;
      if (x && y && (x.length || y.length) && JSON.stringify(x) !== JSON.stringify(y)) gaps.push(`roles.${role}.servedModels`);
    }
    const outcome = arm => ({ status: arm?.row.status ?? 'missing', acceptance: arm?.row.acceptance ?? 'not-assessed' });
    const matched = gaps.length === 0;
    return { id, matched, gaps, before: outcome(a), after: outcome(b), invocationsAvoided: avoided(matched, a, b) };
  });
  const ids = new Set(pairs.filter(pair => pair.matched).map(pair => pair.id));
  const metrics = { before: armMetrics(before, arms.before, ids), after: armMetrics(after, arms.after, ids) };
  const tools = entries(sides, side => toolMetrics(arms[side], ids));
  const reasons = [
    ids.size !== pairs.length && 'unmatched-workloads',
    ...sides.filter(side => !metrics[side].complete).map(side => `${side}-incomplete-usage`),
    pairs.some(pair => pair.before.acceptance === 'accepted' && pair.after.acceptance !== 'accepted') && 'lost-acceptance',
  ].filter(Boolean);
  return { version: 1, config, pairs, conclusive: !reasons.length, reasons, limitations, metrics,
    delta: metricDelta(metrics.before, metrics.after),
    diagnosticTools: { ...tools, delta: { invocations: deltaOf(tools.before.invocations, tools.after.invocations, 'observed'),
      durationMs: deltaOf(tools.before.durationMs, tools.after.durationMs, 'observedMs') } } };
}

const shown = value => value ?? 'unknown';
const display = (metric, key) => `${shown(metric[key])}${metric.unknownRecords ? ` (+${metric.unknownRecords} unknown)` : ''}`;

export function formatComparisonReport(report) {
  const { metrics: { before, after }, delta, diagnosticTools: tools } = report;
  const line = (name, a, b, change) => `| ${name} | ${shown(a)} | ${shown(b)} | ${shown(change)} |`;
  const group = (name, a, b, d, key = 'observed') => Object.keys(a).map(field =>
    line(`${name}: ${field}`, display(a[field], key), display(b[field], key), d[field]));
  const header = '| Metric | Before | After | After − before |\n| --- | --- | --- | --- |';
  return ['# Matched workload comparison', '', ...report.limitations, '',
    `Conclusive: ${report.conclusive ? 'yes' : `no (${report.reasons.join(', ')})`}`, '',
    '| Workload | Before (run / assessment) | After (run / assessment) | Match gaps | Invocations avoided (architect / worker / QA; total) |',
    '| --- | --- | --- | --- | --- |',
    ...report.pairs.map(({ id, before, after, gaps, invocationsAvoided: avoided }) =>
      `| ${id} | ${before.status} / ${before.acceptance} | ${after.status} / ${after.acceptance} | ${gaps.join(', ') || 'none'} | ${
        avoided.reason ? `unknown (${avoided.reason})` : `${BASELINE_ROLES.map(role => avoided.byRole[role]).join(' / ')}; ${avoided.total}`} |`),
    '', '## Matched workloads only', header,
    line('Accepted changes (held-out)', before.acceptance.accepted, after.acceptance.accepted, delta.acceptedChanges),
    line('Observed tokens per accepted change', before.efficiency.observedTokensPerAcceptedChange,
      after.efficiency.observedTokensPerAcceptedChange, delta.tokensPerAcceptedChange),
    ...group('All roles', before.usage, after.usage, delta.usage, 'observedTokens'),
    ...BASELINE_ROLES.flatMap(role => {
      const [a, b, d] = [before.byRole[role], after.byRole[role], delta.byRole[role]];
      return [line(`${role}: launches`, display(a.launches, 'observed'), display(b.launches, 'observed'), d.launches),
        ...group(role, a.usage, b.usage, d.usage, 'observedTokens')];
    }),
    ...recordGroups.flatMap(name => group(name, before[name], after[name], delta[name])),
    '', '## Diagnostic tools (record-only; matched workloads)', header,
    line('Invocations', display(tools.before.invocations, 'observed'), display(tools.after.invocations, 'observed'), tools.delta.invocations),
    line('Wall time (ms)', display(tools.before.durationMs, 'observedMs'), display(tools.after.durationMs, 'observedMs'), tools.delta.durationMs)].join('\n');
}
