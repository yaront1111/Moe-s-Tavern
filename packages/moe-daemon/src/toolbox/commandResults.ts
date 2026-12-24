/**
 * The saved results of shared commands. scripts/moe-tool.mjs writes one file for each finished run,
 * <id>.<key>.<number>.json, to logs/moe-tools of the project root. The daemon only reads them, and a result is
 * information, not proof: a file that is not a result is skipped, never an error.
 */
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';

const MAX_RESULT_BYTES = 65_536;

export interface CommandResult {
  readonly id: string;
  readonly run: string;
  readonly args: readonly string[];
  readonly platform: string;
  readonly source: string;
  readonly commit: string;
  readonly localChanges: boolean;
  readonly exitCode: number;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly workerId: string | null;
  readonly taskId: string | null;
  readonly text: string;
  readonly log: string;
  /** Files changed during the run, so the result is not about one source. */
  readonly sourceChanged?: true;
}

const isString = (value: unknown): boolean => typeof value === 'string';
const isStringOrNull = (value: unknown): boolean => value === null || isString(value);
const FIELDS: Record<keyof CommandResult, (value: unknown) => boolean> = {
  id: isString, run: isString, args: value => Array.isArray(value) && value.every(isString), platform: isString,
  source: isString, commit: isString, localChanges: value => typeof value === 'boolean', exitCode: Number.isInteger,
  startedAt: isString, durationMs: Number.isFinite, workerId: isStringOrNull, taskId: isStringOrNull, text: isString, log: isString,
  sourceChanged: value => value === undefined || value === true,
};

/** The first maxBytes of a regular file and, if it is longer, one byte more. Undefined for anything else, such as a link. */
export async function readRegularFile(file: string, maxBytes: number): Promise<Buffer | undefined> {
  if (!(await lstat(file)).isFile()) return undefined;
  // If the file is swapped now: no link followed, and no wait for a FIFO's writer.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  // One read may stop short. The stream reads on to the end, or to one byte too many, and closes the handle.
  return buffer(handle.createReadStream({ end: maxBytes }));
}

/** The result files, or none if logs or moe-tools is missing or a link. */
async function resultFiles(projectRoot: string): Promise<{ folder: string; names: string[] }> {
  let folder = projectRoot;
  for (const name of ['logs', 'moe-tools']) {
    folder = path.join(folder, name);
    if (!(await lstat(folder)).isDirectory()) return { folder, names: [] };
  }
  return { folder, names: (await readdir(folder)).filter(name => name.endsWith('.json')) };
}

async function readResult(file: string, id: string): Promise<CommandResult | undefined> {
  try {
    const bytes = await readRegularFile(file, MAX_RESULT_BYTES);
    if (!bytes || bytes.length > MAX_RESULT_BYTES) return undefined;
    const value = JSON.parse(bytes.toString('utf8')) as CommandResult;
    const valid = Object.entries(FIELDS).every(([field, check]) => check(value[field as keyof CommandResult]));
    return valid && value.id === id ? value : undefined;
  } catch {
    return undefined; // not JSON, or moe-tool has deleted it
  }
}

/** For each id, its newest valid results, newest first and at most count. It never throws. */
export async function readCommandResults(projectRoot: string, ids: readonly string[], count: number): Promise<CommandResult[][]> {
  const { folder, names } = await resultFiles(projectRoot).catch(() => ({ folder: '', names: [] }));
  return Promise.all(ids.map(async id => {
    // The names do not sort by time. moe-tool renames a finished file into place, so its mtime is the end of the run.
    const files = await Promise.all(names.filter(name => name.startsWith(`${id}.`)).map(async name => {
      const file = path.join(folder, name);
      return { file, mtimeMs: await lstat(file).then(stat => stat.mtimeMs, () => 0) };
    }));
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results: CommandResult[] = [];
    for (const { file } of files) {
      if (results.length === count) break;
      const result = await readResult(file, id);
      if (result) results.push(result);
    }
    return results;
  }));
}
