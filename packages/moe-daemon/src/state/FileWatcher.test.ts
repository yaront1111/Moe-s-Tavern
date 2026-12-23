import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { once } from 'node:events';
import chokidar, { type FSWatcher } from 'chokidar';
import { FileWatcher, type FileChangeEvent } from './FileWatcher.js';
import { logger } from '../util/logger.js';

describe('FileWatcher', () => {
  let testDir: string;
  let moePath: string;
  let watcher: FileWatcher;
  let receivedEvents: FileChangeEvent[];

  beforeEach(() => {
    // The watcher reports canonical paths (FileWatcher.paths.test.ts covers aliases);
    // macOS's tmpdir is the /var -> /private/var alias.
    testDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'moe-watcher-test-')));
    moePath = path.join(testDir, '.moe');
    fs.mkdirSync(moePath, { recursive: true });
    fs.mkdirSync(path.join(moePath, 'tasks'));
    fs.mkdirSync(path.join(moePath, 'epics'));
    receivedEvents = [];
  });

  afterEach(async () => {
    if (watcher) {
      await watcher.stop();
    }
    vi.restoreAllMocks();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  async function startReady(): Promise<FSWatcher> {
    const watch = vi.spyOn(chokidar, 'watch');
    try {
      watcher.start();
      expect(watch).toHaveBeenCalledOnce();
      const nativeWatcher = watch.mock.results[0].value as FSWatcher;
      if (!nativeWatcher.readyEmitted) await once(nativeWatcher, 'ready');
      return nativeWatcher;
    } finally {
      watch.mockRestore();
    }
  }

  // chokidar opens a late directory's watch after emitting addDir, and FSEvents (macOS)
  // can drop a new stream's first callbacks, so a write right after mkdir may never be
  // seen. Rewrite an ignored probe until the directory's own watch reports it.
  async function directoryLive(nativeWatcher: FSWatcher, dir: string): Promise<void> {
    const probe = path.join(dir, 'probe.txt');
    let live = false;
    const onRaw = (_event: string, _path: string, details?: { watchedPath?: string }) => {
      if (details?.watchedPath === dir) live = true;
    };
    nativeWatcher.on('raw', onRaw);
    try {
      await vi.waitFor(() => {
        fs.writeFileSync(probe, String(Date.now()));
        expect(live).toBe(true);
      }, { timeout: 10000, interval: 50 });
    } finally {
      nativeWatcher.off('raw', onRaw);
    }
  }

  it('does not start twice', () => {
    watcher = new FileWatcher(moePath, () => {});
    watcher.start();
    watcher.start(); // Should be no-op
  });

  it('stops without error', async () => {
    watcher = new FileWatcher(moePath, () => {});
    watcher.start();
    await expect(watcher.stop()).resolves.not.toThrow();
  });

  it('handles stop when not started', async () => {
    watcher = new FileWatcher(moePath, () => {});
    await expect(watcher.stop()).resolves.not.toThrow();
  });

  it('detects file changes with debouncing', async () => {
    watcher = new FileWatcher(moePath, (event) => {
      receivedEvents.push(event);
    });
    watcher.start();

    // Wait for watcher to initialize
    await new Promise((r) => setTimeout(r, 200));

    // Create a new task file
    const taskFile = path.join(moePath, 'tasks', 'task-test.json');
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'task-test' }));

    // Wait for debounce (150ms) + processing time
    await new Promise((r) => setTimeout(r, 400));

    expect(receivedEvents.length).toBeGreaterThanOrEqual(1);
    expect(receivedEvents[0].type).toBe('add');
    expect(receivedEvents[0].path).toContain('task-test.json');
  });

  it('coalesces rapid changes into single event', async () => {
    watcher = new FileWatcher(moePath, (event) => {
      receivedEvents.push(event);
    });
    watcher.start();

    await new Promise((r) => setTimeout(r, 200));

    // Make multiple rapid changes
    const taskFile = path.join(moePath, 'tasks', 'task-rapid.json');
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'v1' }));
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'v2' }));
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'v3' }));

    await new Promise((r) => setTimeout(r, 400));

    // Should be coalesced - we may get 1-2 events due to debouncing
    // but definitely not 3 separate events
    expect(receivedEvents.length).toBeGreaterThanOrEqual(1);
    expect(receivedEvents.length).toBeLessThanOrEqual(2);
  });

  it.each([
    'project.json', path.join('tasks', 'lifecycle.json'), path.join('epics', 'lifecycle.json'),
  ])('delivers JSON add, change and unlink for %s', async (relative) => {
    watcher = new FileWatcher(moePath, event => { receivedEvents.push(event); });
    await startReady();
    const file = path.join(moePath, relative);
    const expected: FileChangeEvent[] = [];

    fs.writeFileSync(file, '{"version":1}');
    expected.push({ type: 'add', path: file });
    await vi.waitFor(() => expect(receivedEvents).toEqual(expected), { timeout: 3000 });

    fs.writeFileSync(file, '{"version":2}');
    expected.push({ type: 'change', path: file });
    await vi.waitFor(() => expect(receivedEvents).toEqual(expected), { timeout: 3000 });

    fs.unlinkSync(file);
    expected.push({ type: 'unlink', path: file });
    await vi.waitFor(() => expect(receivedEvents).toEqual(expected), { timeout: 3000 });
  });

  it.each(['workers', 'proposals', 'channels', 'pins', 'decisions'])('watches JSON in %s when created after start', async (directory) => {
    watcher = new FileWatcher(moePath, event => { receivedEvents.push(event); });
    const nativeWatcher = await startReady();
    const dir = path.join(moePath, directory);
    fs.mkdirSync(dir);
    await directoryLive(nativeWatcher, dir);
    const file = path.join(dir, 'entity-late.json');
    fs.writeFileSync(file, '{}');

    await vi.waitFor(() => expect(receivedEvents).toEqual([{ type: 'add', path: file }]), { timeout: 3000 });
  }, 20000);

  it('ignores non-JSON, nested and unrelated paths without hiding entity JSON', async () => {
    watcher = new FileWatcher(moePath, event => { receivedEvents.push(event); });
    await startReady();
    const ignored = [
      path.join(moePath, 'other.json'),
      path.join(moePath, 'tasks', 'notes.txt'),
      path.join(moePath, 'tasks', 'nested', 'task.json'),
      path.join(moePath, 'tasks', 'directory.json', 'task.json'),
      path.join(moePath, 'unrelated', 'task.json'),
    ];
    for (const file of ignored) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
    }
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(receivedEvents).toEqual([]);
    for (const file of ignored) fs.unlinkSync(file);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(receivedEvents).toEqual([]);

    const file = path.join(moePath, 'tasks', 'allowed.json');
    fs.writeFileSync(file, '{}');
    await vi.waitFor(() => expect(receivedEvents).toEqual([{ type: 'add', path: file }]), { timeout: 3000 });
  });

  it('handles onChange errors gracefully', async () => {
    const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    watcher = new FileWatcher(moePath, () => {
      throw new Error('Handler error');
    });
    watcher.start();

    await new Promise((r) => setTimeout(r, 200));

    const taskFile = path.join(moePath, 'tasks', 'task-error.json');
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'test' }));

    await new Promise((r) => setTimeout(r, 400));

    expect(loggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error) }),
      'FileWatcher onChange error'
    );
    loggerSpy.mockRestore();
  });

  it('handles async onChange callback', async () => {
    let processed = false;
    watcher = new FileWatcher(moePath, async () => {
      await new Promise((r) => setTimeout(r, 50));
      processed = true;
    });
    watcher.start();

    await new Promise((r) => setTimeout(r, 200));

    const taskFile = path.join(moePath, 'tasks', 'task-async.json');
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'test' }));

    await new Promise((r) => setTimeout(r, 500));

    expect(processed).toBe(true);
  });

  it('ignores file changes after stop (B32)', async () => {
    watcher = new FileWatcher(moePath, (event) => {
      receivedEvents.push(event);
    });
    watcher.start();

    await new Promise((r) => setTimeout(r, 200));

    // Stop the watcher
    await watcher.stop();

    // Write a file after stop — should be ignored
    const taskFile = path.join(moePath, 'tasks', 'task-after-stop.json');
    fs.writeFileSync(taskFile, JSON.stringify({ id: 'post-stop' }));

    // Wait long enough for debounce to have fired if the guard was missing
    await new Promise((r) => setTimeout(r, 400));

    const postStopEvents = receivedEvents.filter((e) => e.path.includes('task-after-stop'));
    expect(postStopEvents.length).toBe(0);
  });

  describe('polling project.json', () => {
    let file: string;
    let pollingWatcher: FSWatcher;
    const expectEvents = (...types: FileChangeEvent['type'][]) =>
      vi.waitFor(() => expect(receivedEvents).toEqual(types.map(type => ({ type, path: file }))), { timeout: 3000 });
    const replace = () => {
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, '{"changed":true}');
      fs.renameSync(temporary, file);
    };

    beforeEach(async () => {
      file = path.join(moePath, 'project.json');
      fs.writeFileSync(file, '{}');
      vi.spyOn(fs, 'statfsSync').mockReturnValue({
        type: 0x01021997, bsize: 0, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0,
      });
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      watcher = new FileWatcher(moePath, event => { receivedEvents.push(event); });
      pollingWatcher = await startReady();
      expect(pollingWatcher.options.usePolling).toBe(true);
    });

    it.each(['in-place write', 'rename'] as const)('reports a project edit made by %s', async (method) => {
      if (method === 'rename') replace();
      else fs.writeFileSync(file, '{"changed":true}');
      await expectEvents('change');
    });

    it('continues polling after deletion and recreation', async () => {
      fs.unlinkSync(file);
      await expectEvents('unlink');
      fs.writeFileSync(file, '{"restored":true}');
      await expectEvents('unlink', 'add');
      fs.writeFileSync(file, '{"editedAfterRestore":true}');
      await expectEvents('unlink', 'add', 'change');
    });

    it('suppresses a polled self-write of project.json', async () => {
      const observed = once(pollingWatcher, 'change');
      watcher.ignorePath(file);
      replace();
      await expect(observed).resolves.toEqual([file, expect.anything()]);
      await new Promise(resolve => setTimeout(resolve, 200)); // Allow the 150 ms callback debounce.
      expect(receivedEvents).toEqual([]);
    });

    it('closes the polling watcher on stop', async () => {
      await watcher.stop();
      expect(pollingWatcher.closed).toBe(true);
    });
  });
});
