import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCommandResults, type CommandResult } from './commandResults.js';

let base: string, root: string, folder: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-command-results-'));
  root = path.join(base, 'project');
  folder = path.join(root, 'logs/moe-tools');
  fs.mkdirSync(folder, { recursive: true });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const saved = (text: string, over: object = {}): CommandResult => ({
  id: 'a', run: 'npm test', args: ['x'], platform: 'linux', source: 's', commit: 'c', localChanges: false, exitCode: 0,
  startedAt: '2026-12-24T00:00:00.000Z', durationMs: 5, workerId: null, taskId: null, text, log: '/logs/a.k.1.log', ...over,
});
/** Writes a file whose mtime is the given number of seconds. */
function put(name: string, content: unknown, seconds: number, dir = folder): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  fs.utimesSync(file, seconds, seconds);
}
const texts = async (ids: string[], count = 5): Promise<string[][]> =>
  (await readCommandResults(root, ids, count)).map(results => results.map(({ text }) => text));

describe('readCommandResults', () => {
  it('orders by mtime, not by name or startedAt, and stops at the count', async () => {
    // The names give middle, newest, oldest, and startedAt gives oldest, middle, newest.
    put('a.k.1.json', saved('middle', { startedAt: '2026-12-24T02:00:00.000Z' }), 200);
    put('a.k.2.json', saved('newest', { startedAt: '2026-12-24T01:00:00.000Z' }), 300);
    put('a.k.3.json', saved('oldest', { startedAt: '2026-12-24T03:00:00.000Z' }), 100);
    expect(await texts(['a'])).toEqual([['newest', 'middle', 'oldest']]);
    expect(await texts(['a'], 2)).toEqual([['newest', 'middle']]);
  });

  it('keeps ids with a common start apart and answers in the order of the ids', async () => {
    put('a.k.1.json', saved('of a'), 100);
    put('a-b.k.1.json', saved('of a-b', { id: 'a-b' }), 200);
    expect(await texts(['a-b', 'none', 'a'])).toEqual([['of a-b'], [], ['of a']]);
  });

  it('returns every saved field, also of a run whose files changed, and accepts unknown ones', async () => {
    const result = saved('done', { exitCode: 3221225477, workerId: 'qa-1', taskId: 'task-1', sourceChanged: true, later: [1] });
    put('a.k.1.json', result, 100);
    expect(await readCommandResults(root, ['a'], 1)).toEqual([[result]]);
  });

  it.each<[string, unknown]>([
    ['not JSON', '{"id":"a"'],
    ['empty', ''],
    ['null', 'null'],
    ['over 64 KiB', JSON.stringify(saved('bad')).padEnd(65_537)],
    ['of another command', saved('bad', { id: 'b' })],
    ...Object.entries({
      run: 1, args: ['x', 1], platform: null, source: 1, commit: null, localChanges: 'no', exitCode: null, startedAt: 5, durationMs: '5',
      workerId: 1, taskId: undefined, text: ['bad'], log: null, sourceChanged: 'yes',
    }).map(([field, value]): [string, unknown] => [`with a wrong ${field}`, saved('bad', { [field]: value })]),
  ])('skips a file that is %s, and still returns an older good one', async (_what, content) => {
    put('a.k.1.json', JSON.stringify(saved('good')).padEnd(65_536), 100);
    put('a.k.2.json', content, 200);
    expect(await texts(['a'], 1)).toEqual([['good']]);
  });

  it('skips a folder and the files that are not finished results', async () => {
    put('a.k.1.json', saved('good'), 100);
    for (const name of ['a.k.2.json.tmp', 'a.k.2.job', 'a.k.2.log']) put(name, saved('bad'), 200);
    fs.mkdirSync(path.join(folder, 'a.k.3.json'));
    expect(await texts(['a'])).toEqual([['good']]);
  });

  // A junction needs no symlink right on Windows, where it can name a file but never opens one. Elsewhere the type is ignored.
  it('follows no link out of logs/moe-tools', async () => {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(outside, 'moe-tools'), { recursive: true });
    for (const dir of [outside, path.join(outside, 'moe-tools')]) put('a.k.9.json', saved('outside'), 900, dir);
    put('a.k.1.json', saved('good'), 100);
    fs.symlinkSync(path.join(outside, 'a.k.9.json'), path.join(folder, 'a.k.9.json'), 'junction');
    expect(await texts(['a'])).toEqual([['good']]);

    fs.rmSync(folder, { recursive: true });
    fs.symlinkSync(outside, folder, 'junction');
    expect(fs.readdirSync(folder)).toContain('a.k.9.json');
    expect(await texts(['a'])).toEqual([[]]);

    fs.rmSync(path.join(root, 'logs'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'logs'), 'junction');
    expect(fs.readdirSync(folder)).toContain('a.k.9.json');
    expect(await texts(['a'])).toEqual([[]]);
  });

  it('has no results without the folder', async () => {
    fs.rmSync(path.join(root, 'logs'), { recursive: true });
    expect(await texts(['a', 'b'])).toEqual([[], []]);
  });
});
