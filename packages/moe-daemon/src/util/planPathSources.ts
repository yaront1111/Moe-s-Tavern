import fs from 'node:fs/promises';
import path from 'node:path';
import type { PlanPathSource } from '../types/schema.js';
import { invalidInput } from './errors.js';
import { cachedPlanRef, findCachedPlanPaths, type CachedPlanMiss, type CachedPlanPaths } from './cachedPlanPaths.js';

const plain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);

/** Reused on settings write and read: loaded settings can predate validation. */
export function validatePlanPathSources(input: unknown): Record<string, PlanPathSource> {
  if (!plain(input) || Object.keys(input).length > 100) {
    throw invalidInput('planPathSources', 'must be a map of at most 100 task pins');
  }
  const pins: Record<string, PlanPathSource> = Object.create(null);
  for (const [id, value] of Object.entries(input)) {
    const field = 'planPathSources.' + id;
    if (!/^task-[A-Za-z0-9_-]{1,120}$/.test(id) || !plain(value) ||
        !/^branch,commit,repository(?:,source)?$/.test(Object.keys(value).sort().join(','))) {
      throw invalidInput(field, 'expected a task id and exactly repository, branch, commit and an optional source');
    }
    const { repository, branch, commit, source } = value;
    if (typeof repository !== 'string' || (repository !== '.' && (
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(repository) || repository.endsWith('.') ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(repository)))) {
      throw invalidInput(field, 'repository must be "." or a single literal child repository directory');
    }
    if (typeof branch !== 'string' || !cachedPlanRef(branch) || branch.split('/').some(p => p.startsWith('.')) ||
        typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw invalidInput(field, 'expected a literal branch and full lowercase commit id');
    }
    if (source !== undefined && source !== 'origin' && source !== 'local') {
      throw invalidInput(field, 'source must be "origin" or "local"');
    }
    pins[id] = { repository, branch, commit, ...(source && { source }) };
  }
  return pins;
}

/** Never discover other repositories or follow a linked child into another checkout. */
export async function findPinnedPlanPaths(root: string, pin: PlanPathSource, missing: string[]):
Promise<CachedPlanPaths | CachedPlanMiss> {
  const prefix = pin.repository === '.' ? '' : pin.repository + '/';
  const relative = missing.filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length));
  if (!relative.length) return { miss: 'no missing path is under the approved repository ' + pin.repository };
  try {
    const dir = path.resolve(await fs.realpath(root), pin.repository);
    if (prefix && (!(await fs.lstat(dir)).isDirectory() || await fs.realpath(dir) !== dir ||
        !(await fs.lstat(path.join(dir, '.git'))).isDirectory())) {
      return { miss: 'approved child repository must be a direct, non-linked Git checkout' };
    }
    const found = await findCachedPlanPaths(dir, pin.branch, relative, undefined, pin.commit, pin.source);
    if ('miss' in found) return found;
    return { ...found, repository: pin.repository, paths: found.paths.map(p => prefix + p),
      warning: 'Approved repository ' + pin.repository + '. ' + found.warning };
  } catch (error) {
    return { miss: 'approved repository is unavailable: ' + (error instanceof Error ? error.message : String(error)) };
  }
}
