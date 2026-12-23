import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import { FileWatcher } from './FileWatcher.js';

vi.mock('chokidar', () => ({ default: { watch: vi.fn() } }));

describe('FileWatcher canonical paths', () => {
  let scratch: string;
  let aliasRoot: string;
  let canonicalRoot: string;
  let events: EventEmitter;
  let watcher: FileWatcher;
  let onChange: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'moe watcher path '));
    const project = path.join(scratch, 'actual project');
    fs.mkdirSync(path.join(project, '.moe', 'tasks'), { recursive: true });
    const alias = path.join(scratch, 'alias project');
    fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
    aliasRoot = path.join(alias, '.moe');
    canonicalRoot = fs.realpathSync.native(aliasRoot);
    events = new EventEmitter();
    vi.mocked(chokidar.watch).mockReturnValue(Object.assign(events, {
      close: vi.fn().mockResolvedValue(undefined)
    }) as unknown as FSWatcher);
    onChange = vi.fn();
    watcher = new FileWatcher(aliasRoot, onChange);
  });

  afterEach(async () => {
    await watcher.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it.each([
    ['linux', 0x01021997, true],
    ['linux', 0xef53, false],
    ['win32', 0x01021997, false],
    ['darwin', 0x01021997, false],
  ] as const)('selects the watcher for %s on filesystem %i', (platform, type, polling) => {
    const nativePath = vi.spyOn(fs.realpathSync, 'native');
    const statfs = vi.spyOn(fs, 'statfsSync').mockReturnValue({
      type, bsize: 0, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0,
    });
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    watcher.start();

    expect(nativePath).toHaveBeenCalledWith(path.resolve(aliasRoot));
    if (platform === 'linux') expect(statfs).toHaveBeenCalledWith(canonicalRoot);
    else expect(statfs).not.toHaveBeenCalled();
    const [target, options] = vi.mocked(chokidar.watch).mock.lastCall!;
    expect(target).toBe(polling ? path.join(canonicalRoot, 'project.json') : canonicalRoot);
    expect(options).toMatchObject({ depth: 1, ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 100 } });
    if (polling) expect(options).toHaveProperty('usePolling', true);
    else expect(options).not.toHaveProperty('usePolling');
  });

  for (const type of ['add', 'change', 'unlink'] as const) {
    it(`suppresses canonical ${type} events for a self-write through the original alias`, async () => {
      const file = path.join(canonicalRoot, 'tasks', 'self-write.json');
      fs.writeFileSync(file, '{}');
      watcher.start();
      watcher.ignorePath(path.join(aliasRoot, 'tasks', 'self-write.json'));
      if (type === 'unlink') fs.unlinkSync(file);

      events.emit(type, file);
      await vi.advanceTimersByTimeAsync(200);
      expect(onChange).not.toHaveBeenCalled();
    });
  }

  it('preserves suppression registered before start, including a file that does not exist', async () => {
    watcher.ignorePath(path.join(aliasRoot, 'tasks', 'new.json'));
    watcher.start();
    events.emit('add', path.join(canonicalRoot, 'tasks', 'new.json'));
    await vi.advanceTimersByTimeAsync(200);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('delivers external changes and consumes each suppression only once', async () => {
    watcher.start();
    const file = path.join(canonicalRoot, 'tasks', 'shared.json');
    watcher.ignorePath(path.join(aliasRoot, 'tasks', 'shared.json'));
    events.emit('change', file);
    await vi.advanceTimersByTimeAsync(200);
    expect(onChange).not.toHaveBeenCalled();

    events.emit('change', file);
    await vi.advanceTimersByTimeAsync(200);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ type: 'change', path: file });
  });

  it('does not suppress another directory with the same filename', async () => {
    watcher.start();
    watcher.ignorePath(path.join(`${aliasRoot}-other`, 'tasks', 'task.json'));
    const file = path.join(canonicalRoot, 'tasks', 'task.json');
    events.emit('change', file);
    await vi.advanceTimersByTimeAsync(200);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ type: 'change', path: file });
  });
});
