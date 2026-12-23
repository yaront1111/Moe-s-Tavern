#!/usr/bin/env node
// Checks a project's properties with its own fast-check (4.11 or newer; it installs nothing) and prints one diagnostic
// report (packages/moe-daemon/src/toolbox/diagnostics.ts) as the whole of stdout. A module default-exports them by id:
//   import * as fc from 'fast-check';
//   export default { 'sorting keeps the length': fc.property(fc.array(fc.nat()), (list) => sort(list).length === list.length) };
// Properties are for invariants and state transitions. Write a state transition as an array of actions, because
// fc.commands cannot be replayed by seed and path. A property must not change its inputs, or a replay sees other ones.
// A model first runs the id it wants to check, and adds a property module only when the answer is property-undefined.
// A counterexample's actual holds the seed, path and runs that replay it. The seed is fixed unless given, so the same
// arguments on the same source find the same input again. A path too long for the report is null; run without --path then.
// Exit 1: a counterexample. 2: no answer (a timeout, a crash, bad arguments, a report cut to fit). 0: anything else.
// This never replaces a test suite: each property that did not run counts as skipped, so a chosen property among others,
// or a replay that passes, exits 0 but its report is not clean. Only the given modules count, so a check must name them all.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, MessageChannel, receiveMessageOnPort, Worker, workerData } from 'node:worker_threads';

const MAX_REPORT_BYTES = 262_144; // the daemon's cap: it does not read a longer report
const MAX_TEXT = 2000; // the daemon cuts a longer actual, which would no longer be JSON
const RULES = {
  'property-holds': ['info', 'every generated input passed'],
  'property-replay-passes': ['info', 'the replayed input passes; only a run without --path checks the property'],
  'property-skipped': ['warning', 'this property was not checked'],
  'property-counterexample': ['error', 'the property is false for the input in actual'],
  'property-timeout': ['error', 'the time cap ended the run here'],
  'property-crashed': ['error', 'the property ended its thread, or its inputs could not be generated'],
  'property-exhausted': ['error', 'too few inputs were run; the property discards too many'],
  'property-replay-missed': ['error', 'the path leads to no input: the seed, the path or the generator is another one'],
  'property-undefined': ['error', 'no given module defines this property'],
  'property-duplicate': ['error', 'an earlier module defines this id too, so no property was run'],
  'module-skipped': ['warning', 'the run ended before this module loaded, so its properties are not counted'],
  'module-failed': ['error', 'the module did not load, or its default export is not an object of properties by id'],
  'tool-unavailable': ['error', "fast-check 4.11 or newer is not installed in the project's node_modules"],
};
const root = realpathSync.native('.');
const HOST_FOLDER = new RegExp(root.split(sep).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('[\\\\/]+'), 'gi');

/** The path relative to the working directory, or undefined for that folder itself and anything outside it. */
function inside(path) {
  const from = relative(root, path);
  return !from || from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from) ? undefined : from.split(sep).join('/');
}

function textOf(make) {
  try { return String(make()).slice(0, MAX_TEXT); } catch { return 'could not be printed'; }
}
const errorText = (error) => textOf(() => String(error).replaceAll(pathToFileURL(root).href, '.').replace(HOST_FOLDER, '.'));

/** fast-check as Node finds it from the module's folder, but never from above the working directory. */
function fastCheckFor(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules/fast-check/package.json');
    if (existsSync(manifest)) {
      const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
      const [major, minor] = version.split('.').map(Number);
      if (major < 4 || (major === 4 && minor < 11)) throw new Error(`fast-check ${version} is too old`);
      return { version, fc: createRequire(manifest)('fast-check') };
    }
    if (!inside(dir)) throw new Error('no fast-check');
  }
}

async function propertiesOf(file) {
  const properties = Object.entries((await import(pathToFileURL(file).href)).default ?? {});
  // The daemon cuts a longer id and replaces these characters, and an altered id cannot be replayed.
  const usable = ([id, property]) => /^\P{C}{1,128}$/u.test(id) && typeof property?.generate === 'function' && typeof property.run === 'function';
  if (!properties.length || !properties.every(usable)) throw new Error('expected export default { "<id>": fc.property(...) }');
  return properties;
}

/** Runs one property and tells its answer. A failure is told at once and again when it is smaller, so a cut run keeps it. */
async function checkProperty({ fc, property }, { seed, path, runs }, tell) {
  const run = async (options) => {
    let details;
    const keep = () => ({ onAllRunsComplete(result) { details = result; } });
    await fc.assert(property, { seed, numRuns: runs, noDefaultPlugins: true, noGlobalPlugins: true, plugins: [keep], ...options });
    const { failed, numRuns, counterexamplePath, counterexample, errorInstance } = details;
    if (counterexamplePath === null) return { failed, numRuns };
    return { path: counterexamplePath, error: errorText(errorInstance), counterexample: textOf(() => fc.stringify(counterexample)) };
  };
  let found;
  try { found = await run({ path, endOnFailure: true }); } catch (error) {
    return tell(/^Error: Unable to replay/.test(error) ? 'property-replay-missed' : 'property-crashed', { error: errorText(error) });
  }
  if (found.path === undefined) {
    if (found.failed) return tell('property-exhausted');
    if (path) return tell(found.numRuns ? 'property-replay-passes' : 'property-replay-missed');
    return tell(found.numRuns === runs ? 'property-holds' : 'property-exhausted');
  }

  let [minimal, reproduced] = [false, false];
  tell('property-counterexample', { ...found, minimal });
  try {
    const shrunk = await run({ path: found.path });
    if (shrunk.path !== undefined) [found, minimal] = [shrunk, true];
  } catch { /* the first failure stands */ }
  tell('property-counterexample', { ...found, minimal });
  try {
    const again = await run({ path: found.path, endOnFailure: true });
    reproduced = again.path === found.path && again.counterexample === found.counterexample;
  } catch { /* not reproduced */ }
  return tell('property-counterexample', { ...found, minimal, reproduced });
}

// The worker thread. It posts [key, finding]: a later finding replaces an earlier one with the same key, null removes it,
// and one without a rule is still running. A property's key is its number, and 'done' means that nothing was cut.
async function work({ port, modules, chosen, ...input }) {
  port.on('message', () => {}); // keeps the thread alive, so that a promise that never settles is a timeout and not a crash
  const post = (key, finding) => port.postMessage([key, finding]);
  const defined = [];
  let refused = false;
  const refuse = (key, finding) => { refused = true; post(key, finding); };

  for (const { path: from, file } of modules) {
    const key = `module ${from}`;
    post(key, { path: from });
    let rule = 'tool-unavailable';
    try {
      const { fc, version } = fastCheckFor(file);
      rule = 'module-failed';
      for (const [id, property] of await propertiesOf(file)) {
        post(defined.length, { rule: 'property-skipped', path: from, symbol: id }); // now, because a later module can end the run
        defined.push({ from, id, fc, version, property });
      }
      post(key, null);
    } catch (error) { refuse(key, { rule, path: from, actual: { error: errorText(error) } }); }
  }
  // A module that did not load may be the one that defines the chosen id.
  if (!refused && chosen !== undefined && !defined.some(({ id }) => id === chosen)) refuse('chosen', { rule: 'property-undefined', symbol: chosen });
  for (const [key, { from, id }] of defined.entries()) {
    if (defined.findIndex((other) => other.id === id) < key) refuse(key, { rule: 'property-duplicate', path: from, symbol: id });
  }

  for (const [key, entry] of refused ? [] : defined.entries()) {
    if (chosen !== undefined && entry.id !== chosen) continue;
    const tell = (rule, more) => post(key, { rule, path: entry.from, symbol: entry.id, actual: { ...input, fastCheck: entry.version, ...more } });
    tell();
    await checkProperty(entry, input, tell);
  }
  post('done', null);
  process.exit(); // whatever the modules left running
}

/** Runs the worker until it ends or the time cap ends it, and gives what it posted. The cap waits for a blocking call, such as execFileSync. */
async function supervise({ seconds, ...input }) {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { ...input, port: port2 }, transferList: [port2], stdout: true, stderr: true });
  for (const output of [worker.stdout, worker.stderr]) output.resume(); // discarded: stdout is the report's
  let timedOut = false;
  let error;
  worker.on('error', (thrown) => { error = errorText(thrown); });
  const timer = setTimeout(() => { timedOut = true; worker.terminate(); }, seconds * 1000);
  const code = await new Promise((ended) => { worker.on('exit', ended); });
  clearTimeout(timer);

  const posted = new Map(input.modules.map(({ path }) => [`module ${path}`, { rule: 'module-skipped', path }])); // until the worker reaches it
  for (let next; (next = receiveMessageOnPort(port1)); ) posted.set(...next.message);
  const findings = [...posted.values()].filter(Boolean).map((finding) => {
    if (finding.rule) return finding;
    if (timedOut) return { ...finding, rule: 'property-timeout' };
    return { ...finding, rule: finding.symbol ? 'property-crashed' : 'module-failed',
      actual: { ...finding.actual, error: error ?? `the thread exited with code ${code}` } };
  });
  const total = [...posted.keys()].filter(Number.isInteger).length;
  return { done: posted.has('done'), total, findings };
}

/** JSON without the characters that the daemon would replace. */
const json = (value) => JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (character) =>
  character.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));

/** The text, cut until its JSON is no longer than room. A character takes up to 6 there. */
function fit(text, room) {
  if (json(text).length <= room) return text;
  for (let over; (over = json(`${text}…`).length - room) > 0; ) text = text.slice(0, -Math.ceil(over / 6));
  return `${text}…`;
}

/** A finding's actual: JSON of at most MAX_TEXT characters, in which the counterexample gets the room that is left. */
function actualText({ seed, path, runs, minimal, reproduced, fastCheck, error, counterexample }) {
  const kept = { seed, path: path?.length > 1000 ? null : path, runs, minimal, reproduced, fastCheck };
  if (error !== undefined) kept.error = fit(error, 500);
  if (counterexample !== undefined) kept.counterexample = fit(counterexample, MAX_TEXT + 2 - json({ ...kept, counterexample: '' }).length);
  return json(kept);
}

/** The report's JSON within the daemon's cap, errors first, and the exit code that goes with it. */
function reportOf({ done, total, findings }) {
  const full = findings.map(({ rule, actual, ...where }) => {
    const [severity, message] = RULES[rule];
    return { rule, severity, message, ...where, ...(actual && { actual: actualText(actual) }) };
  });
  const broken = full.filter(({ rule }) => rule === 'property-counterexample').length;
  const checked = broken + full.filter(({ rule }) => rule === 'property-holds').length;
  const answered = done && full.filter(({ severity }) => severity === 'error').length === broken;
  const print = (complete, kept) => JSON.stringify({ moeReport: 1, tool: 'property-check', complete, coverage: { total, checked, skipped: total - checked }, findings: kept });

  let room = MAX_REPORT_BYTES - Buffer.byteLength(`${print(false, [])}\n`);
  const kept = full.toSorted((a, b) => (b.severity === 'error') - (a.severity === 'error'))
    .filter((finding) => (room -= Buffer.byteLength(JSON.stringify(finding)) + 1) >= 0);
  const complete = answered && kept.length === full.length;
  return { text: print(complete, kept), exit: broken ? 1 : complete ? 0 : 2 };
}

const integer = (min, max) => (text) => /^-?\d{1,10}$/.test(text) && Number(text) >= min && Number(text) <= max ? Number(text) : undefined;
const FLAGS = {
  module(text) {
    const path = resolve(root, text);
    const file = existsSync(path) ? realpathSync.native(path) : path;
    return inside(path) && inside(file) ? { path: inside(path), file } : undefined;
  },
  property: (text) => text,
  path: (text) => /^\d+(:\d+)*$/.test(text) ? text : undefined,
  seed: integer(-(2 ** 31), 2 ** 31 - 1),
  runs: integer(1, 10_000),
  seconds: integer(1, 540),
};

function parseArguments(args) {
  const modules = [];
  const given = {};
  for (const arg of args) {
    const [, name, text] = /^--([a-z]+)=(.+)$/s.exec(arg) ?? [];
    const value = Object.hasOwn(FLAGS, name ?? '') ? FLAGS[name](text) : undefined;
    if (value === undefined || Object.hasOwn(given, name)) return null;
    if (name === 'module') modules.push(value);
    else given[name] = value;
  }
  const { property: chosen, path, seed = 1, runs = 100, seconds = 60 } = given;
  return modules.length && (path === undefined || chosen !== undefined) ? { modules, chosen, path, seed, runs, seconds } : null;
}

if (isMainThread) {
  const options = parseArguments(process.argv.slice(2));
  const { text, exit } = options ? reportOf(await supervise(options)) : { exit: 2 };
  if (text) console.log(text);
  else console.error('usage: node property-check.mjs --module=<project path>... [--property=<id> [--path=<fast-check path>]]\n'
    + '  [--seed=<int32, default 1>] [--runs=<1..10000, default 100>] [--seconds=<1..540, default 60, for the whole run>]');
  process.exitCode = exit;
} else await work(workerData);
