import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi, type MockInstance } from 'vitest';
import { createServer, Server } from 'http';
import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { MoeWebSocketServer } from './WebSocketServer.js';
import { StateManager } from '../state/StateManager.js';
import { openAttempt } from '../state/attemptStore.js';
import { McpAdapter } from './McpAdapter.js';
import { activeWaiters } from '../tools/waitForTask.js';
import { activeChatWaiters } from '../tools/chatWait.js';
import * as speedMode from '../tools/submitPlan.js';
import * as toolbox from '../tools/toolbox.js';
import * as reports from '../toolbox/excellenceReport.js';
import * as invocation from '../toolbox/invocation.js';
import * as trust from '../toolbox/trust.js';
import { parseToolboxManifest } from '../toolbox/manifest.js';
import { invalidInput } from '../util/errors.js';
import { recipeKinds } from '../context/recipes/recipe.js';
import { duplicateUnusedReport } from '../toolbox/duplicateUnused.js';
import { parseDiagnosticReport, type DiagnosticReport } from '../toolbox/diagnostics.js';
import { Excellence, type ExcellenceUsage } from './excellence.js';
import { decodeClientHello } from './clientCapabilities.js';
import {
  readExecutionReadiness, readinessProjectionDeps, _resetReadinessRefreshForTests,
} from '../tools/getExecutionReadiness.js';
import * as readinessHolder from '../delivery/readinessHolder.js';
import { clearReadiness, refreshReadiness } from '../delivery/readinessHolder.js';
import { READINESS_CAPABILITIES, type ReadinessInputs } from '../delivery/executionReadiness.js';
import type { LandingRetry, RailProposal, TaskExecutionContract } from '../types/schema.js';

describe('MoeWebSocketServer Integration', () => {
  let testDir: string;
  let moePath: string;
  let state: StateManager;
  let mcpAdapter: McpAdapter;
  let httpServer: Server;
  let wsServer: MoeWebSocketServer;
  let port: number;

  function setupMoeFolder() {
    fs.mkdirSync(moePath, { recursive: true });
    fs.mkdirSync(path.join(moePath, 'epics'));
    fs.mkdirSync(path.join(moePath, 'tasks'));
    fs.mkdirSync(path.join(moePath, 'workers'));
    fs.mkdirSync(path.join(moePath, 'proposals'));

    const project = {
      id: 'proj-test',
      name: 'Test Project',
      rootPath: testDir,
      globalRails: {
        techStack: [],
        forbiddenPatterns: [],
        requiredPatterns: [],
        formatting: '',
        testing: '',
        customRules: [],
      },
      settings: {
        approvalMode: 'CONTROL',
        speedModeDelayMs: 2000,
        autoCreateBranch: true,
        branchPattern: 'moe/{epicId}/{taskId}',
        commitPattern: 'feat({epicId}): {taskTitle}',
        agentCommand: 'claude',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
  }

  function createEpic(id = 'epic-1') {
    const epic = {
      id,
      projectId: 'proj-test',
      title: 'Test Epic',
      description: 'Test description',
      architectureNotes: '',
      epicRails: [],
      status: 'ACTIVE',
      order: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'epics', `${id}.json`), JSON.stringify(epic, null, 2));
  }

  function createTask(id = 'task-1') {
    const task = {
      id,
      epicId: 'epic-1',
      title: 'Test Task',
      description: 'Test description',
      definitionOfDone: [],
      taskRails: [],
      implementationPlan: [],
      status: 'BACKLOG',
      assignedWorkerId: null,
      branch: null,
      prLink: null,
      reopenCount: 0,
      reopenReason: null,
      createdBy: 'HUMAN',
      parentTaskId: null,
      order: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'tasks', `${id}.json`), JSON.stringify(task, null, 2));
  }

  beforeEach(async () => {
    // Create temp directory (cross-platform)
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-ws-test-'));
    moePath = path.join(testDir, '.moe');
    setupMoeFolder();
    createEpic();
    createTask();

    state = new StateManager({ projectPath: testDir });
    await state.load();
    mcpAdapter = new McpAdapter(state);

    // Create HTTP server on random available port
    httpServer = createServer();
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (address && typeof address === 'object') {
          port = address.port;
        }
        resolve();
      });
    });

    wsServer = new MoeWebSocketServer(httpServer, state, mcpAdapter);
  });

  afterEach(async () => {
    // Close all WebSocket connections first, then the HTTP server
    if (wsServer && !wsServer.closed) {
      await wsServer.close();
    }
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    for (const waiter of activeWaiters.values()) clearTimeout(waiter.timer);
    activeWaiters.clear();
    for (const waiter of activeChatWaiters.values()) clearTimeout(waiter.timer);
    activeChatWaiters.clear();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe('Plugin endpoint (/ws)', () => {
    // Helper: connect and collect messages in order to avoid race conditions.
    // The STATE_SNAPSHOT can arrive before a late-registered handler, so we
    // buffer messages from the start.
    function connectAndCollect(endpoint = '/ws', target = port) {
      const ws = new WebSocket(`ws://127.0.0.1:${target}${endpoint}`);
      const messages: string[] = [];
      let waiting: ((msg: string) => void) | null = null;

      ws.on('message', (data) => {
        const msg = data.toString();
        if (waiting) {
          const resolve = waiting;
          waiting = null;
          resolve(msg);
        } else {
          messages.push(msg);
        }
      });

      const ready = new Promise<void>((resolve) => ws.on('open', () => resolve()));

      function nextMessage(timeoutMs = 5000): Promise<string> {
        if (messages.length > 0) {
          return Promise.resolve(messages.shift()!);
        }
        return new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => { waiting = null; reject(new Error('Timeout')); }, timeoutMs);
          waiting = message => { clearTimeout(timer); resolve(message); };
        });
      }

      return { ws, ready, nextMessage };
    }

    describe('EXCELLENCE', () => {
      type Client = ReturnType<typeof connectAndCollect>;
      const tick = (ms = 150) => vi.advanceTimersByTimeAsync(ms);
      const source = 'inv-' + 'a'.repeat(32);
      const requestId = '0123456789abcdef'.repeat(2);
      const dashboard = { action: 'status', requestId };
      const error = { type: 'ERROR', operation: 'EXCELLENCE', message: 'Invalid EXCELLENCE request' };
      const board = () => structuredClone([state.project, state.epics, state.tasks, state.workers, state.teams,
        state.resources, state.attempts, state.proposals, state.candidates, state.checkRuns, state.reviews, state.receipts]);
      beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
      afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

      async function connect(target = port, endpoint = '/ws') {
        const client = connectAndCollect(endpoint, target);
        await client.ready;
        const snapshot = JSON.parse(await client.nextMessage());
        expect(snapshot.type).toBe('STATE_SNAPSHOT');
        expect(snapshot.payload).not.toHaveProperty('excellence');
        expect(JSON.stringify(snapshot)).not.toMatch(/"(inventory|runtimes|requestId)":/);
        return client;
      }
      function send(c: Client, payload: unknown, extra = {}) {
        c.ws.send(JSON.stringify({ type: 'EXCELLENCE', payload, ...extra }));
      }
      async function ask(client: Client, payload: unknown = { action: 'status' }) {
        send(client, payload);
        const frame = JSON.parse(await client.nextMessage());
        expect(frame).toEqual({ type: 'EXCELLENCE_STATUS', payload: expect.any(Object) });
        return frame.payload as ReturnType<Excellence['control']>;
      }
      async function refuse(c: Client, payload: unknown) {
        send(c, payload);
        expect(JSON.parse(await c.nextMessage())).toEqual(error);
      }
      async function anotherServer(root: string) {
        const other = new StateManager({ projectPath: root });
        await other.load();
        const http = createServer();
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const server = new MoeWebSocketServer(http, other, new McpAdapter(other));
        onTestFinished(async () => { await server.close(); http.close(); });
        return { client: await connect((http.address() as { port: number }).port), server };
      }

      const identity = 'sha256:' + 'a'.repeat(64);
      const ids = Array.from('12345', digit => 'inv-' + digit.repeat(32));
      const { severity, fingerprint } = parseDiagnosticReport(duplicateUnusedReport({
        identity, read: ['src'], commit: 'c'.repeat(40), jscpd: JSON.stringify({ duplicates: [{
          firstFile: { name: 'src/a.ts', start: 1, end: 4 }, secondFile: { name: 'src/b.ts', start: 2, end: 5 },
        }] }),
      }), true).findings[0];
      type Finding = Pick<DiagnosticReport['findings'][number], 'severity' | 'fingerprint'>;
      const duplicate = { severity, fingerprint };
      function receipt(invocationId: string, findings: Finding[] = [duplicate], pin = identity) {
        return { invocationId, identity: pin, tool: 'duplicate-unused', advisory: true, startedAt: 0, finishedAt: 1,
          outcome: 'completed', source: null, environment: 'vm', exitCode: 0,
          report: { status: 'complete', coverage: { total: 1, checked: 1, skipped: 0 }, findingCount: findings.length, findings },
        } as const;
      }
      async function batch(c: Client, invocationIds: string[], usage?: ExcellenceUsage) {
        await ask(c, { action: 'restart', ifRevision: (await ask(c)).revision, invocationIds, usage });
        await tick();
        return (await ask(c)).report!;
      }

      it('tags only requester replies, without changing revision checks or board snapshots', async () => {
        const read = vi.spyOn(toolbox, 'readManifest');
        const c = await connect(), peer = await connect();
        const initial = await ask(c);
        expect(initial).toEqual({ role: 'excellence', status: 'stopped', revision: expect.any(String),
          budget: { maxBatches: 16, batchesUsed: 0, maxModelCalls: 0 }, report: null, unavailable: false });
        let ifRevision = initial.revision;
        for (const [i, action] of ['start', 'restart', 'stop'].entries()) {
          const tag = String(i).repeat(32);
          const reply = await ask(c, { action, ifRevision, requestId: tag });
          const current = await ask(peer);
          expect(current).toEqual({ ...initial, revision: expect.any(String), status: action === 'stop' ? 'stopped' : 'running' });
          expect(current.revision).not.toBe(ifRevision);
          expect(reply).toEqual({ ...current, requestId: tag });
          expect(await ask(c, { action: 'restart', ifRevision, requestId })).toEqual({ ...current, requestId });
          if (action === 'start') await connect();
          ifRevision = current.revision;
        }
        expect(read).not.toHaveBeenCalled();
      });

      it('refuses malformed tags without echo and echoes valid tags even on strict control errors', async () => {
        const read = vi.spyOn(toolbox, 'readManifest');
        const c = await connect(), peer = await connect();
        const initial = await ask(c);
        const start = { action: 'start', ifRevision: initial.revision };
        for (const bad of [null, false, 7, [requestId], { requestId }, '', requestId.toUpperCase(), 'x'.repeat(32),
          requestId.slice(1), requestId + '0', requestId + '\n']) await refuse(c, { ...start, requestId: bad });
        for (const payload of [{ action: 'start' }, { ...start, taskId: 'SECRET' }, { ...start, action: 'status' },
          { ...start, action: 'stop', maxBatches: 1 }, { ...start, action: 'SECRET' }]) {
          send(c, { ...payload, requestId });
          expect(JSON.parse(await c.nextMessage())).toEqual({ ...error, requestId });
        }
        send(c, { ...start, requestId }, { requestId: 'SECRET' });
        expect(JSON.parse(await c.nextMessage())).toEqual({ ...error, requestId });
        expect(await ask(peer)).toEqual(initial);
        expect(await ask(c)).toEqual(initial);
        expect(read).not.toHaveBeenCalled();
      });

      function tool(id: string, version = '1') {
        return { id, version, entry: { path: 'SECRET.mjs', sha256: 'a'.repeat(64) }, args: ['SECRET argument'],
          environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: [id === 'lint' ? 'after-step' : 'on-demand'],
          scope: { read: ['findings'], write: [] }, limits: { timeoutMs: 1000, maxOutputBytes: 1024, maxCpuSeconds: 1 } };
      }
      function writeManifest(tools = [tool('lint')]) {
        const json = JSON.stringify({ protocol: 1, tools });
        fs.writeFileSync(path.join(testDir, toolbox.MANIFEST_FILE), json);
        return parseToolboxManifest(json).tools.map(({ id, version, identity }) => ({ id, version, identity }));
      }
      function approve(rows: ReturnType<typeof writeManifest>, disabled: string[] = []) {
        const approvals = rows.map(({ id: tool, identity }) => ({ project: state.project!.id, tool, identity,
          ...(tool.startsWith('exc-') && { reviewTaskId: 'task-SECRET' }) }));
        Object.assign(state.project!.settings, { toolbox: { approvals, disabled } });
      }

      it('distinguishes absent inventory from malformed files and settings even when stopped', async () => {
        const c = await connect(), status = { ...await ask(c), requestId };
        expect(await ask(c, dashboard)).toEqual({ ...status, inventory: [] });
        Object.assign(state.project!.settings, { toolbox: { approvals: 'SECRET' } });
        expect(await ask(c, dashboard)).toEqual({ ...status, inventory: null });
        writeManifest();
        expect(await ask(c, dashboard)).toEqual({ ...status, inventory: null });
        approve([]);
        const file = path.join(testDir, toolbox.MANIFEST_FILE);
        for (const bad of ['SECRET source', JSON.stringify({ protocol: 1,
          tools: Array.from({ length: 65 }, (_, i) => tool('lint-' + i)) })]) {
          fs.writeFileSync(file, bad);
          expect(await ask(c, dashboard)).toEqual({ ...status, inventory: null });
        }
      });

      it('shows all 64 manifest grants, not run readiness, with live proposal qualification', async () => {
        const rows = writeManifest([tool('lint'), tool('disabled'), tool('exc-' + 'b'.repeat(60)),
          ...Array.from({ length: 61 }, (_, i) => tool('other-' + i))]);
        approve(rows.slice(0, 3), ['disabled']);
        const c = await connect(), initial = await ask(c);
        const look = vi.spyOn(state, 'getTask'), pin = vi.spyOn(trust, 'pinTool');
        const inventory = rows.map((row, i) => ({ ...row, trust: ['approved', 'disabled'][i] ?? 'not-approved' }));
        expect(await ask(c, dashboard)).toEqual({ ...initial, requestId, inventory });
        expect(look).toHaveBeenCalledWith('task-SECRET');
        expect(pin).not.toHaveBeenCalled();
        expect(await ask(c)).toEqual(initial);
      });

      it('drops the whole inventory on unexpected trust failures without exposing error details', async () => {
        const rows = writeManifest([tool('lint'), tool('second')]);
        approve(rows);
        const c = await connect(), initial = await ask(c);
        const real = trust.assertToolTrusted;
        const check = vi.spyOn(trust, 'assertToolTrusted');
        for (const error of [invalidInput('SECRET', testDir), Object.assign(new Error('SECRET'), { codeName: 'TOOL_DISABLED' })]) {
          check.mockImplementationOnce(real).mockImplementationOnce(() => { throw error; });
          expect(await ask(c, dashboard)).toEqual({ ...initial, requestId, inventory: null });
        }
      });

      it('refreshes inventory and exact approvals per socket request across same-id projects', async () => {
        const root = path.join(testDir, 'copy');
        fs.cpSync(moePath, path.join(root, '.moe'), { recursive: true });
        const a = await connect(), { client: b } = await anotherServer(root);
        const initial = await ask(a), other = await ask(b);
        const [first] = writeManifest();
        approve([first]);
        expect(await ask(a, dashboard)).toEqual({ ...initial, requestId, inventory: [{ ...first, trust: 'approved' }] });
        expect(await ask(b, dashboard)).toEqual({ ...other, requestId, inventory: [] });
        const [updated] = writeManifest([tool('lint', '2')]);
        expect(updated.identity).not.toBe(first.identity);
        expect(await ask(a, dashboard)).toEqual({ ...initial, requestId, inventory: [{ ...updated, trust: 'not-approved' }] });
        approve([updated]);
        expect(await ask(a, dashboard)).toEqual({ ...initial, requestId, inventory: [{ ...updated, trust: 'approved' }] });
      });

      function holdManifest(fail = false) {
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const real = toolbox.readManifest;
        const read = vi.spyOn(toolbox, 'readManifest').mockImplementationOnce(async root => {
          const manifest = await real(root);
          await wait;
          if (fail) throw new Error('SECRET');
          return manifest;
        });
        return { read, release };
      }

      it('answers controls and board writes before a held inventory, then returns current lease and grants', async () => {
        const c = await connect(), [row] = writeManifest();
        const batches = vi.spyOn(reports, 'readExcellenceReport');
        await batch(c, []);
        const { revision } = await ask(c), tag = 'f'.repeat(32);
        const { read, release } = holdManifest();
        send(c, dashboard);
        const reply = await ask(c, { action: 'restart', ifRevision: revision, requestId: tag, maxBatches: 2 });
        expect(reply).toMatchObject({ requestId: tag, budget: { batchesUsed: 0 }, report: null });
        expect(reply.revision).not.toBe(revision);
        c.ws.send(JSON.stringify({ type: 'UPDATE_EPIC', payload: { epicId: 'epic-1', updates: { title: 'Edited' } } }));
        expect(JSON.parse(await c.nextMessage())).toMatchObject({ type: 'EPIC_UPDATED', payload: { title: 'Edited' } });
        state.project = structuredClone(state.project);
        approve([row]);
        await tick();
        const current = await ask(c);
        expect(current).toMatchObject({ revision: reply.revision, budget: { batchesUsed: 1, maxBatches: 2 } });
        release();
        expect(JSON.parse(await c.nextMessage())).toEqual({ type: 'EXCELLENCE_STATUS',
          payload: { ...current, requestId, inventory: [{ ...row, trust: 'approved' }] } });
        await tick();
        expect(read).toHaveBeenCalledTimes(1);
        expect(batches).toHaveBeenCalledTimes(2);
        expect(await ask(c)).toEqual(current);
      });

      it.each((['id', 'rootPath', 'stop', 'disconnect'] as const).flatMap(change => [true, false].map(fail => ({ change, fail }))))(
        'fences late inventory after $change (failure: $fail)', async ({ change, fail }) => {
          const c = await connect(), [row] = writeManifest();
          approve([row]);
          await batch(c, []);
          const { read, release } = holdManifest(fail);
          send(c, dashboard);
          const prior = await ask(c);
          expect(read).toHaveBeenCalledTimes(1);
          if (change === 'disconnect') {
            const peer = await connect();
            await new Promise<void>(resolve => { c.ws.once('close', () => resolve()); c.ws.close(); });
            release();
            await Promise.allSettled([read.mock.results[0].value]);
            expect(await ask(peer)).toEqual(prior);
            return;
          }
          if (change === 'stop') await ask(c, { action: 'stop', ifRevision: prior.revision });
          else state.project![change] = 'replacement';
          release();
          const late = JSON.parse(await c.nextMessage());
          const current = await ask(c);
          expect(current.revision).not.toBe(prior.revision);
          expect(current).toMatchObject({ status: 'stopped', report: null });
          const inventory = change === 'stop' && !fail ? [{ ...row, trust: 'approved' }] : null;
          expect(late).toEqual({ type: 'EXCELLENCE_STATUS', payload: { ...current, requestId, inventory } });
        });

      it('drafts one stable diagnostic for repeated duplicate findings across batches and leases', async () => {
        vi.spyOn(invocation, 'readToolInvocation').mockImplementation(async (_, request) =>
          receipt((request as { invocationId: string }).invocationId, [duplicate, duplicate]));
        const c = await connect();
        expect((await batch(c, [source])).proposals).toEqual([]);
        const toolId = 'exc-8f26987b43398b6dc38179892c88e2efd544d5c5126a90b6919c968fab73';
        const draft = {
          toolId, version: '1.0.0', source: { identity, severity, fingerprint, invocationCount: 2 },
          diagnostic: 'Read a scoped findings export on demand. Flag the exact identity, severity and fingerprint once. Never write.',
          expectedBenefit: 'Reduce repeat triage of this pattern.',
          tests: 'Protected check H: node tests/excellence/H.mjs. Use all 64 hex digits of the implemented tool identity, '
            + 'not the proposal id. Verify pinned bytes, one hit for matching duplicates, zero for unrelated input.',
          review: 'Human intake, independent QA, then project owner approval for the exact tool identity with reviewTaskId.',
          rollback: 'Disable ' + toolId + '.',
        };
        const first = await batch(c, [source, ids[0]]);
        expect(first.proposals).toEqual([draft]);
        expect(first.proposalsTruncated).toBe(false);
        state.emit({ type: 'TASK_UPDATED', payload: state.getTask('task-1')! });
        await tick();
        c.ws.terminate();
        const next = await connect();
        expect((await ask(next)).report).toEqual(first);
        expect(await batch(next, [ids[0], source])).toEqual(first);
        expect((await batch(next, [source, ...ids.slice(0, 2)])).proposals)
          .toEqual([{ ...draft, source: { ...draft.source, invocationCount: 3 } }]);
        state.project!.id = 'proj-new';
        const changed = await batch(next, [source, ids[0]]);
        expect(changed.proposals[0].toolId).not.toBe(toolId);
      });

      it('keeps distinct pins, severities and fingerprints in ranked order before capping drafts', async () => {
        const pin = 'sha256:' + 'b'.repeat(64);
        const findings: Finding[] = Array.from('543210', d => ({ severity, fingerprint: 'sha256:' + d.repeat(64) }));
        findings.push({ ...duplicate, severity: 'info' });
        vi.spyOn(invocation, 'readToolInvocation').mockImplementation(async (_, request) => {
          const { invocationId } = request as { invocationId: string };
          return ids.indexOf(invocationId) < 2 ? receipt(invocationId, [duplicate, ...findings])
            : receipt(invocationId, [duplicate], pin);
        });
        const c = await connect();
        const report = await batch(c, ids);
        expect(report.truncated).toBe(false);
        expect(report.proposalsTruncated).toBe(true);
        expect(report.proposals.map(p => p.source)).toEqual([
          { identity: pin, ...duplicate, invocationCount: 3 },
          { identity, severity: 'info', fingerprint, invocationCount: 2 },
          ...Array.from('0123', d => ({ identity, severity, fingerprint: 'sha256:' + d.repeat(64), invocationCount: 2 })),
          { identity, ...duplicate, invocationCount: 2 },
          { identity, severity, fingerprint: 'sha256:' + '4'.repeat(64), invocationCount: 2 },
        ]);
        expect(new Set(report.proposals.map(p => p.toolId)).size).toBe(8);
        const exact = await batch(c, ids.slice(0, 2));
        expect(exact.proposals).toHaveLength(8);
        expect(exact.proposalsTruncated).toBe(false);
      });

      it('keeps one runtime per complete invocation in selection order, independent of current grants', async () => {
        const c = await connect(), [current] = writeManifest();
        approve([current]);
        const read = vi.spyOn(invocation, 'readToolInvocation');
        const selected = Array.from('87654321', d => 'inv-' + d.repeat(32));
        const max = Number.MAX_SAFE_INTEGER, previous = 'sha256:' + 'f'.repeat(64);
        const times = [
          [0, 0, 0], [max - 13, max, 13], [5, undefined, null], [9, 8, null],
          [-1, 1, null], [1.5, 2, null], [1, 2.5, null], [max, max + 1, null],
        ] as const;
        const expected = times.map(([startedAt, finishedAt, durationMs], i) => {
          const pin = i ? identity : previous;
          const result = { ...receipt(selected[i], i ? [duplicate, duplicate] : [], pin), startedAt, finishedAt,
            source: { commit: 'SECRET', tree: 'SECRET' }, stdout: 'SECRET', path: testDir, args: ['SECRET'] };
          read.mockResolvedValueOnce(result);
          return { identity: pin, durationMs };
        });
        const report = await batch(c, selected);
        const group = { identity, ...duplicate, invocationCount: 7 };
        expect(report.runtimes).toEqual(expected);
        expect(report.coverage).toEqual({ selected: 8, complete: 8, unavailable: 0 });
        expect(report.groups).toEqual([group]);
        expect(report.proposals.map(p => p.source)).toEqual([group]);
        const frame = await ask(c, dashboard);
        expect(frame).toMatchObject({ report, requestId, inventory: [{ ...current, trust: 'approved' }] });
        expect(JSON.stringify(frame)).not.toMatch(/SECRET|inv-|startedAt|finishedAt|900719925474/);
        expect(read.mock.calls).toStrictEqual(selected.map(invocationId => [state, { scope: 'project', invocationId }]));
      });

      it('publishes empty runtimes for no selection or only refused project reads', async () => {
        const c = await connect(), read = vi.spyOn(invocation, 'readToolInvocation');
        expect((await batch(c, [])).runtimes).toEqual([]);
        expect(read).not.toHaveBeenCalled();
        for (const reason of ['task', 'foreign', 'stale']) read.mockRejectedValueOnce(new Error('SECRET ' + reason));
        const report = await batch(c, ids.slice(0, 3));
        expect(report.runtimes).toEqual([]);
        expect(report.coverage).toEqual({ selected: 3, complete: 0, unavailable: 3 });
        expect(JSON.stringify(report)).not.toMatch(/SECRET|inv-/);
      });

      it('never exposes a malformed historical pin, even on a complete report without findings', async () => {
        vi.spyOn(invocation, 'readToolInvocation').mockResolvedValueOnce(receipt(ids[0], [], 'sha256:SECRET/path'))
          .mockResolvedValueOnce(receipt(ids[1], []));
        const report = await batch(await connect(), ids.slice(0, 2));
        expect(report.runtimes).toEqual([{ identity, durationMs: 1 }]);
        expect(report.coverage).toEqual({ selected: 2, complete: 1, unavailable: 1 });
        expect(JSON.stringify(report)).not.toMatch(/SECRET/);
      });

      it('discards partial runtimes and stops reading when stopped mid-batch', async () => {
        const c = await connect();
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const read = vi.spyOn(invocation, 'readToolInvocation').mockResolvedValueOnce(receipt(ids[0]))
          .mockImplementationOnce(async () => { await wait; return receipt(ids[1]); });
        const start = await ask(c, { action: 'start', ifRevision: (await ask(c)).revision, invocationIds: ids });
        await tick();
        expect(read).toHaveBeenCalledTimes(2);
        expect((await ask(c, dashboard)).report).toBeNull();
        const stopped = await ask(c, { action: 'stop', ifRevision: start.revision });
        release();
        await tick();
        expect(await ask(c, dashboard)).toEqual({ ...stopped, requestId, inventory: [] });
        expect((await batch(c, [])).runtimes).toEqual([]);
        expect(read).toHaveBeenCalledTimes(2);
      });

      it('does not count stale, inaccessible, incomplete or clipped receipts toward a draft', async () => {
        const partial = receipt(ids[3]), clipped = receipt(ids[4]);
        vi.spyOn(invocation, 'readToolInvocation').mockResolvedValueOnce(receipt(ids[0]))
          .mockRejectedValueOnce(new Error('stale')).mockRejectedValueOnce(new Error('unavailable'))
          .mockResolvedValueOnce({ ...partial, report: { ...partial.report, status: 'incomplete' } })
          .mockResolvedValueOnce({ ...clipped, report: { ...clipped.report, findingCount: 65 } });
        expect(await batch(await connect(), ids)).toMatchObject({
          coverage: { complete: 1, unavailable: 4 }, proposals: [], proposalsTruncated: false, truncated: true,
          runtimes: [{ identity, durationMs: 1 }],
        });
      });

      it('only accepts bounded project usage at start or restart, refusing bad data without echo or renewal', async () => {
        const c = await connect();
        const task = state.getTask('task-1')!;
        const rows = Array.from({ length: 33 }, (_, i) => {
          const taskId = 'task-' + (i + 1);
          state.tasks.set(taskId, { ...task, id: taskId });
          return { taskId, observedTokens: i ? Number.MAX_SAFE_INTEGER : null, unknownRecords: i };
        });
        const usage = { project: testDir.padEnd(4096, '/'), coverageComplete: false, rows: rows.slice(0, 32) };
        await ask(c, { action: 'start', ifRevision: (await ask(c)).revision, usage, maxBatches: 1 });
        await tick();
        const spent = await ask(c);
        expect(spent.status).toBe('exhausted');
        const restart = { action: 'restart', ifRevision: spent.revision };
        await refuse(c, { action: 'status', usage });
        await refuse(c, { ...restart, action: 'stop', usage });
        const [row] = rows;
        for (const bad of [null, { ...usage, rows }, { ...usage, rows: [row, row] }, { ...usage, coverageComplete: 1 },
          { ...usage, extra: 'SECRET' }, { ...usage, project: usage.project + '/' },
          { ...usage, project: testDir + '/SECRET' },
          ...[{ extra: 'SECRET' }, { taskId: 'task-0' }, { unknownRecords: null },
            ...[-1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].flatMap(n => [{ observedTokens: n }, { unknownRecords: n }])]
            .map(change => ({ ...usage, rows: [{ ...row, ...change }] }))]) {
          await refuse(c, { ...restart, usage: bad });
        }
        expect(await ask(c)).toEqual(spent);
        expect((await ask(c, { ...restart, usage: { ...usage, rows: [] } })).revision).not.toBe(spent.revision);
      });

      it.each([['D:\\Repo', '/mnt/d/repo'], ['/home/Repo', '\\\\wsl$\\Ubuntu\\home\\Repo'], [process.cwd(), process.cwd()]])(
        'matches usage against the daemon path %s, not the saved project root', (projectPath, project) => {
          const other = new StateManager({ projectPath });
          other.project = state.project;
          const service = new Excellence(other);
          const ifRevision = service.control({ type: 'EXCELLENCE', payload: { action: 'status' } }).revision;
          const usage = { project, coverageComplete: true, rows: [] };
          const payload = { action: 'start', ifRevision, usage };
          expect(() => service.control({ type: 'EXCELLENCE', payload: { ...payload, usage: { ...usage, project: '.' } } }))
            .toThrow(expect.objectContaining({ codeName: 'INVALID_INPUT' }));
          expect(service.control({ type: 'EXCELLENCE', payload }).status).toBe('running');
          service.reset();
        });

      const tokens = (id: number, observedTokens: number | null, unknownRecords = 0) =>
        ({ taskId: 'task-' + id, observedTokens, unknownRecords });

      it('ranks only the two search counters, distinct repair signals and observed tokens, top five each', async () => {
        const task = state.getTask('task-1')!;
        for (const i of [7, 6, 5, 4, 3, 2, 1]) {
          const id = 'task-' + i;
          const agentToolBreakdown = { 'moe.search_tasks': i === 1 ? 7 : i,
            'moe.chat_search': [1, 2, 0, 4, 2.5, Number.MAX_SAFE_INTEGER + 1, -1][i - 1], SECRET: 99 };
          state.tasks.set(id, { ...task, id, title: 'SECRET', reopenCount: i % 2,
            metrics: { agentToolBreakdown, rejectCount: i === 7 ? 1 : i === 2 ? 3 : 0, reopenCount: 99 } });
        }
        for (const id of ['../SECRET', 'x'.repeat(129)]) state.tasks.set(id, { ...task, id, reopenCount: 999 });
        const rows = [tokens(7, 4), tokens(1, 4, 2), tokens(4, 2), tokens(6, 6), tokens(3, 8), tokens(2, 2)];
        const report = await batch(await connect(), [], { project: testDir, coverageComplete: false, rows });
        const count = (id: number, count: number) => ({ taskId: 'task-' + id, count });
        expect(report.hotSpots).toEqual({
          searchTasks: [count(1, 7), count(7, 7), count(6, 6), count(5, 5), count(4, 4)],
          chatSearch: [count(4, 4), count(2, 2)], rejects: [count(2, 3), count(7, 1)],
          reopens: [count(1, 1), count(3, 1), count(5, 1), count(7, 1)],
          usage: { source: 'operator-reported', coverageComplete: false,
            rows: [tokens(3, 8), tokens(6, 6), tokens(1, 4, 2), tokens(7, 4), tokens(2, 2)] },
        });
        expect(JSON.stringify(report)).not.toContain('SECRET');
      });

      it('copies usage, rechecks task membership and distinguishes zero from unknown and absent usage', async () => {
        const task = state.getTask('task-1')!;
        task.metrics = { agentToolBreakdown: { 'moe.search_tasks': 1, 'moe.chat_search': 1 } };
        for (const id of ['task-2', 'task-3']) state.tasks.set(id, { ...task, id });
        const service = new Excellence(state);
        const status = () => service.control({ type: 'EXCELLENCE', payload: { action: 'status' } });
        const usage = { project: testDir, coverageComplete: false, rows: [tokens(1, 0), tokens(2, null, 9), tokens(3, 99)] };
        service.control({ type: 'EXCELLENCE', payload: { action: 'start', ifRevision: status().revision, usage } });
        usage.rows[0].observedTokens = 42;
        usage.coverageComplete = true;
        state.tasks.delete('task-3');
        await tick();
        expect(status().report?.hotSpots?.usage).toEqual({
          source: 'operator-reported', coverageComplete: false, rows: [tokens(1, 0)],
        });
        service.control({ type: 'EXCELLENCE', payload: { action: 'restart', ifRevision: status().revision } });
        await tick();
        expect(status().report?.hotSpots).toEqual({ searchTasks: [], chatSearch: [], rejects: [], reopens: [], usage: null });
        service.reset();
      });

      it('shares one fenced lease across concurrent starts, reconnect and replays', async () => {
        const read = vi.spyOn(reports, 'readExcellenceReport');
        const [a, b] = await Promise.all([connect(), connect()]);
        const initial = await ask(a);
        expect(initial).toMatchObject({ role: 'excellence', status: 'stopped', report: null, unavailable: false });
        expect(initial.revision).toMatch(/\S/);
        const start = { action: 'start', ifRevision: initial.revision };
        const [first, second] = await Promise.all([ask(a, start), ask(b, start)]);
        expect(first).toEqual(second);
        expect(first.revision).not.toBe(initial.revision);
        a.ws.terminate();
        b.ws.terminate();
        await tick();
        const c = await connect();
        const running = await ask(c);
        expect(running).toMatchObject({ status: 'running', revision: first.revision,
          budget: { batchesUsed: 1, maxBatches: 16, maxModelCalls: 0 } });
        expect(await ask(c, start)).toEqual(running);
        expect(await ask(c, { ...start, ifRevision: first.revision, maxBatches: 1 })).toEqual(running);
        const restart = { action: 'restart', ifRevision: first.revision, maxBatches: 32 };
        const next = await ask(c, restart);
        expect(next.revision).not.toBe(first.revision);
        await tick();
        const renewed = await ask(c);
        expect(renewed).toMatchObject({ budget: { batchesUsed: 1, maxBatches: 32 } });
        expect(await ask(c, restart)).toEqual(renewed);
        expect(await ask(c, { action: 'stop', ifRevision: first.revision })).toEqual(renewed);
        state.emit({ type: 'TASK_UPDATED', payload: state.getTask('task-1')! });
        const stop = { action: 'stop', ifRevision: next.revision };
        const stopped = await ask(c, stop);
        expect(vi.getTimerCount()).toBe(0);
        expect(stopped).toMatchObject({ status: 'stopped', report: null });
        expect(stopped.revision).not.toBe(next.revision);
        expect(await ask(c, stop)).toEqual(stopped);
        expect(await ask(c, { ...stop, ifRevision: stopped.revision })).toEqual(stopped);
        expect(read).toHaveBeenCalledTimes(2);
      });

      it('isolates budgets, reports, stop and shutdown across roots with identical project ids', async () => {
        const root = path.join(testDir, 'copy');
        fs.cpSync(moePath, path.join(root, '.moe'), { recursive: true });
        state.getTask('task-1')!.metrics = { rejectCount: 3 };
        const a = await connect();
        const { client: b, server } = await anotherServer(root);
        const [initial, other] = await Promise.all([ask(a), ask(b)]);
        expect(other).toMatchObject({ status: 'stopped' });
        expect(other.revision).not.toBe(initial.revision);
        await ask(a, { action: 'start', ifRevision: initial.revision });
        expect(await ask(b)).toEqual(other);
        const last = await ask(b, { action: 'start', ifRevision: other.revision, maxBatches: 1 });
        await tick();
        const running = await ask(a);
        expect(running).toMatchObject({ status: 'running', report: { board: { totalRejectCount: 3 } } });
        expect(await ask(b)).toMatchObject({ status: 'exhausted', budget: { batchesUsed: 1 },
          report: { board: { totalRejectCount: 0 } } });
        await ask(b, { action: 'stop', ifRevision: last.revision });
        expect(await ask(a)).toEqual(running);
        vi.useRealTimers();
        await server.close();
        expect(await ask(a)).toEqual(running);
      });

      function holdFirstRead(fail = false) {
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const real = reports.readExcellenceReport;
        const read = vi.spyOn(reports, 'readExcellenceReport').mockImplementationOnce(async (...args) => {
          const report = await real(...args);
          await wait;
          if (fail) throw new Error('SECRET');
          return report;
        });
        return { read, release };
      }

      it('publishes drafts and hot spots together only for the current successful batch across two roots', async () => {
        const root = path.join(testDir, 'copy');
        fs.cpSync(moePath, path.join(root, '.moe'), { recursive: true });
        const a = await connect(), { client: b } = await anotherServer(root);
        const { read, release } = holdFirstRead();
        const otherPin = 'sha256:' + 'f'.repeat(64);
        vi.spyOn(invocation, 'readToolInvocation').mockImplementation(async (owner, request) =>
          receipt((request as { invocationId: string }).invocationId, [duplicate], owner === state ? identity : otherPin));
        const usage = { project: testDir, coverageComplete: true, rows: [tokens(1, 99)] };
        const first = await ask(a, { action: 'start', ifRevision: (await ask(a)).revision, invocationIds: ids, usage });
        await tick();
        const peer = await batch(b, ids, { ...usage, project: root, rows: [tokens(1, 7)] });
        expect(peer).toMatchObject({ proposals: [{ source: { identity: otherPin, invocationCount: 5 } }],
          hotSpots: { usage: { rows: [tokens(1, 7)] } } });
        const next = await ask(a, { action: 'restart', ifRevision: first.revision, invocationIds: ids.slice(0, 2) });
        expect(next.report).toBeNull();
        release();
        await tick(0);
        expect(await ask(a)).toEqual(next);
        await tick();
        expect((await ask(a)).report).toMatchObject({ proposals: [{ source: { identity, invocationCount: 2 } }],
          hotSpots: { usage: null } });
        vi.mocked(invocation.readToolInvocation).mockRejectedValueOnce(new Error('stale'));
        state.emit({ type: 'TASK_UPDATED', payload: state.getTask('task-1')! });
        await tick();
        expect((await ask(a)).report).toMatchObject({ coverage: { complete: 1 }, proposals: [] });
        read.mockRejectedValueOnce(new Error('SECRET'));
        state.emit({ type: 'TASK_UPDATED', payload: state.getTask('task-1')! });
        await tick();
        expect(await ask(a)).toMatchObject({ report: null, unavailable: true });
        expect((await ask(b)).report).toEqual(peer);
        expect((await ask(b, { action: 'stop', ifRevision: (await ask(b)).revision })).report).toBeNull();
      });

      it('refuses self-approval, activation, evidence and draft injection even under TURBO', async () => {
        const project = state.project!;
        project.settings.approvalMode = 'TURBO';
        const before = board();
        const writes = [vi.spyOn(state, 'writeEntity'), vi.spyOn(invocation, 'runToolInvocation'),
          vi.spyOn(speedMode, 'submitRecipePlan'), vi.spyOn(recipeKinds, 'set')];
        vi.spyOn(invocation, 'readToolInvocation').mockResolvedValueOnce(receipt(ids[0])).mockResolvedValueOnce(receipt(ids[1]));
        const c = await connect();
        const usage = { project: testDir, coverageComplete: true, rows: [tokens(1, 42)] };
        const [draft] = (await batch(c, ids.slice(0, 2), usage)).proposals;
        const current = await ask(c);
        const restart = { action: 'restart', ifRevision: current.revision };
        const manifest = parseToolboxManifest(JSON.stringify({ protocol: 1, tools: [{
          id: draft.toolId, version: draft.version, entry: { path: 'triage.mjs', sha256: 'a'.repeat(64) },
          environments: ['linux-x64'], outcomes: ['diagnostics'], triggers: ['on-demand'],
          scope: { read: ['findings'], write: [] }, limits: { timeoutMs: 1000, maxOutputBytes: 1024, maxCpuSeconds: 1 },
        }] }));
        const approval = { project: project.id, tool: draft.toolId, identity: manifest.tools[0].identity };
        for (const change of [{ action: 'approve' }, { action: 'activate' }, { approval }, { passed: true },
          { proposals: [draft] }, { usage: { ...usage, approval } }, { usage: { ...usage, rows: [{ ...tokens(1, 42), passed: true }] } }]) {
          await refuse(c, { ...restart, ...change });
        }
        expect(await ask(c)).toEqual(current);
        expect(board()).toEqual(before);
        for (const write of writes) expect(write).not.toHaveBeenCalled();

        // Even the real owner's exact grant is insufficient without independent qualification.
        Object.assign(project.settings, { toolbox: { approvals: [approval] } });
        expect(() => trust.assertToolTrusted(project, manifest, draft.toolId, state)).toThrow(expect.objectContaining({
          codeName: 'TOOL_NOT_APPROVED', message: expect.stringContaining('reviewTaskId'),
        }));
      });

      it('coalesces task bursts, charges failed reads without retry and retains the final report', async () => {
        const c = await connect();
        const { read, release } = holdFirstRead();
        const timers = vi.spyOn(state, 'detachFromMutexContext');
        const payload = state.getTask('task-1')!;
        const start = { action: 'start', ifRevision: (await ask(c)).revision, invocationIds: [source], maxBatches: 4 };
        const { revision } = await ask(c, start);
        await tick(149);
        expect(read).not.toHaveBeenCalled();
        state.emit({ type: 'TASK_UPDATED', payload });
        expect(timers).toHaveBeenCalledTimes(1);
        expect((timers.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false);
        await tick(1);
        expect(await ask(c)).toMatchObject({ budget: { batchesUsed: 1 }, report: null });
        for (let i = 0; i < 100; i++) state.emit({ type: 'TASK_UPDATED', payload });
        await tick(1000);
        expect(read).toHaveBeenCalledTimes(1);
        read.mockRejectedValueOnce(new Error('SECRET'));
        release();
        await tick(149);
        expect(await ask(c)).toMatchObject({ report: { coverage: { selected: 1, unavailable: 1 } } });
        await tick(1);
        expect(await ask(c)).toEqual({ role: 'excellence', revision, status: 'running', unavailable: true, report: null,
          budget: { maxModelCalls: 0, maxBatches: 4, batchesUsed: 2 } });
        await tick(60000);
        expect(read).toHaveBeenCalledTimes(2);
        for (const type of ['TASK_CREATED', 'TASK_DELETED'] as const) {
          state.emit({ type, payload });
          await tick();
        }
        const last = await ask(c);
        expect(last).toMatchObject({ status: 'exhausted', unavailable: false, report: { board: { taskCount: 1 } } });
        state.emit({ type: 'TASK_UPDATED', payload });
        expect(await ask(c, { ...start, ifRevision: revision })).toEqual(last);
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each(['stop', 'restart', 'reload', 'root', 'close'].flatMap(action => [true, false].map(fail => ({ action, fail }))))(
        'fences a late read after $action (failure: $fail)', async ({ action, fail }) => {
          const c = await connect();
          const { read, release } = holdFirstRead(fail);
          const first = await ask(c, { action: 'start', ifRevision: (await ask(c)).revision });
          await tick();
          const signal = read.mock.calls[0][2];
          state.emit({ type: 'TASK_UPDATED', payload: state.getTask('task-1')! });
          if (action === 'close') {
            const closing = wsServer.close();
            await tick();
            await closing;
            expect(signal.aborted).toBe(true);
            release();
            state.emit({ type: 'TASK_UPDATED', payload: state.getTask('task-1')! });
            await tick(1000);
            expect(read).toHaveBeenCalledTimes(1);
            expect(await ask((await anotherServer(testDir)).client)).toMatchObject({ status: 'stopped', report: null });
            return;
          }
          if (action === 'reload' || action === 'root') {
            state.project![action === 'reload' ? 'id' : 'rootPath'] = 'replacement';
            wsServer.broadcastStateSnapshot();
            expect(JSON.parse(await c.nextMessage()).type).toBe('STATE_SNAPSHOT');
          } else await ask(c, { action, ifRevision: first.revision });
          expect(signal.aborted).toBe(true);
          const current = await ask(c);
          expect(current).toMatchObject({ status: action === 'restart' ? 'running' : 'stopped', report: null });
          expect(current.revision).not.toBe(first.revision);
          const next = action === 'restart' ? current : await ask(c, { action: 'start', ifRevision: current.revision });
          await tick(1000);
          expect(read).toHaveBeenCalledTimes(1);
          release();
          await tick(0);
          expect(await ask(c)).toEqual(next);
          await tick(1000);
          expect(read).toHaveBeenCalledTimes(2);
          expect(await ask(c)).toMatchObject({ revision: next.revision, unavailable: false, budget: { batchesUsed: 1 },
            report: { board: { taskCount: 1 } } });
        });

      it('rejects invalid or privileged commands atomically without echo; no fallback endpoint or MCP tool', async () => {
        const c = await connect(), peer = await connect(port, '/legacy');
        const initial = await ask(c);
        const start = { action: 'start', ifRevision: initial.revision };
        for (const payload of [null, {}, { action: 'start' }, { action: 'stop' }, { action: 'restart' },
          { ...start, action: 'status' }, { ...start, action: 'stop', invocationIds: [] }, { ...start, action: 'SECRET' },
          ...[0, 33, 1.1, null, '1'].map(maxBatches => ({ ...start, maxBatches })),
          ...[null, 'SECRET', ['SECRET'], [source, source]].map(invocationIds => ({ ...start, invocationIds })),
          ...['role', 'workerId', 'taskId', 'sessionId', 'maxModelCalls', 'approve', 'delivery', 'runnerKey']
            .map(key => ({ ...start, [key]: 'SECRET' }))]) {
          await refuse(c, payload);
        }
        c.ws.send(JSON.stringify({ type: 'EXCELLENCE', payload: start, workerId: 'SECRET' }));
        expect(JSON.parse(await c.nextMessage())).toEqual(error);
        peer.ws.send(JSON.stringify({ type: 'EXCELLENCE', payload: start }));
        expect(JSON.parse(await peer.nextMessage())).toEqual(error);
        const rpc = connectAndCollect('/mcp');
        await rpc.ready;
        rpc.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'moe.excellence', arguments: start } }));
        expect(JSON.parse(await rpc.nextMessage()).error.code).toBe(-32601);
        expect(await ask(c)).toEqual(initial);
      });

      it('ignores idle and worker events without changing a held task, seat, attempt, resources or evidence', async () => {
        const taskId = 'task-1', workerId = 'w-owner';
        const worker = await state.createWorker({ id: workerId, type: 'CLAUDE', projectId: 'proj-test',
          epicId: 'epic-1', currentTaskId: taskId, status: 'CODING' });
        await state.updateTask(taskId, { status: 'AWAITING_APPROVAL' });
        await state.runExclusive(() => state.approveTask(taskId, 0));
        await state.updateTask(taskId, { assignedWorkerId: workerId });
        const attempt = await state.runExclusive(() => openAttempt(state, { taskId, workerId, runnerId: 'r', workspace: testDir }));
        await state.acquireResource({ resourceId: 'box', taskId, workerId });
        state.candidates.set('c', { id: 'c', taskId, attemptId: attempt.id, treeSha: 'a'.repeat(40),
          baseRevision: 'b'.repeat(40), deliveryTarget: 'refs/heads/test', createdAt: attempt.startedAt });
        const before = board(), write = vi.spyOn(state, 'writeEntity');
        const c = await connect(), read = vi.spyOn(reports, 'readExcellenceReport');
        for (const action of ['start', 'restart', 'stop']) {
          await ask(c, { action, ifRevision: (await ask(c)).revision });
          await tick();
          const status = await ask(c);
          expect(status).toMatchObject({ budget: { maxModelCalls: 0 } });
          state.emit({ type: 'WORKER_UPDATED', payload: worker });
          await tick(60000);
          expect(await ask(c)).toEqual(status);
          expect(board()).toEqual(before);
        }
        expect(read).toHaveBeenCalledTimes(2);
        expect(write).not.toHaveBeenCalled();
      });
    });

    describe('rail-proposal resolution', () => {
      type Command = 'APPROVE_PROPOSAL' | 'REJECT_PROPOSAL';
      type Client = ReturnType<typeof connectAndCollect>;
      type Frame = { type: string; payload?: RailProposal; operation?: Command };
      let clients: Client[];
      const conflict = {
        type: 'ERROR', code: -32003, codeName: 'NOT_ALLOWED',
        message: '[NOT_ALLOWED] resolve proposal not allowed: proposal already resolved',
      };
      beforeEach(() => { clients = []; });
      afterEach(async () => {
        for (const client of clients) client.ws.close();
        await state.flushActivityLog();
      });
      async function connect(): Promise<Client> {
        const client = connectAndCollect();
        clients.push(client);
        await client.ready;
        expect(JSON.parse(await client.nextMessage()).type).toBe('STATE_SNAPSHOT');
        return client;
      }
      async function seed(): Promise<RailProposal> {
        const proposal: RailProposal = {
          id: 'proposal-resolution', workerId: 'worker-test', taskId: 'task-1',
          proposalType: 'ADD_RAIL', targetScope: 'EPIC', currentValue: null,
          proposedValue: 'Keep resolved decisions stable', reason: 'regression',
          status: 'PENDING', resolvedAt: null, resolvedBy: null, createdAt: new Date().toISOString(),
        };
        return state.createProposal(proposal);
      }
      function snapshot(id: string) {
        const files = ['project.json', 'epics/epic-1.json', 'tasks/task-1.json',
          `proposals/${id}.json`, 'activity.log'];
        return {
          bytes: files.map(file => fs.readFileSync(path.join(moePath, file))),
          memory: structuredClone({ project: state.project, epic: state.getEpic('epic-1'),
            task: state.getTask('task-1'), proposal: state.proposals.get(id) }),
        };
      }
      function send(client: Client, type: Command, proposalId: string) {
        client.ws.send(JSON.stringify({ type, payload: { proposalId } }));
      }

      it.each((['APPROVED', 'REJECTED'] as const).flatMap(status =>
        (['replay', 'conflict'] as const).map(decision => ({ status, decision }))))(
        '$status $decision preserves resolved state at /ws', async ({ status, decision }) => {
          const proposal = await seed();
          const resolved = status === 'APPROVED'
            ? await state.approveProposal(proposal.id) : await state.rejectProposal(proposal.id);
          const approve = (status === 'APPROVED') === (decision === 'replay');
          const command: Command = approve ? 'APPROVE_PROPOSAL' : 'REJECT_PROPOSAL';
          const client = await connect();
          await state.flushActivityLog();
          const before = snapshot(proposal.id);
          const events = vi.fn();
          const unsubscribe = state.subscribe(events);
          try {
            send(client, command, proposal.id);
            const reply: Frame = JSON.parse(await client.nextMessage());
            if (decision === 'replay') expect(reply).toEqual({ type: 'PROPOSAL_UPDATED', payload: resolved });
            else expect(reply).toMatchObject({ ...conflict, operation: command });
            await state.flushActivityLog();
            expect(snapshot(proposal.id)).toEqual(before);
            expect(events).not.toHaveBeenCalled();
          } finally { unsubscribe(); }
        },
      );

      it.each(['APPROVE_PROPOSAL', 'REJECT_PROPOSAL'] as const)(
        'serializes two clients approving vs %s', async secondCommand => {
          const proposal = await seed();
          const pair = await Promise.all([connect(), connect()]);
          const events: string[] = [];
          const unsubscribe = state.subscribe(event => events.push(event.type));
          try {
            send(pair[0], 'APPROVE_PROPOSAL', proposal.id);
            send(pair[1], secondCommand, proposal.id);
            const replies: Frame[] = await Promise.all(pair.map(async client => JSON.parse(await client.nextMessage())));
            await state.flushActivityLog();
            const resolved = state.proposals.get(proposal.id)!;
            expect(resolved).toMatchObject({ resolvedAt: expect.any(String), resolvedBy: 'HUMAN' });
            const successes = replies.filter(reply => reply.type === 'PROPOSAL_UPDATED');
            if (secondCommand === 'APPROVE_PROPOSAL') {
              expect(resolved.status).toBe('APPROVED');
              expect(successes).toHaveLength(2);
            } else {
              expect(['APPROVED', 'REJECTED']).toContain(resolved.status);
              expect(successes).toHaveLength(1);
              expect(replies.filter(reply => reply.type === 'ERROR')).toEqual([expect.objectContaining({
                ...conflict, operation: resolved.status === 'APPROVED' ? 'REJECT_PROPOSAL' : 'APPROVE_PROPOSAL',
              })]);
            }
            for (const reply of successes) expect(reply.payload).toEqual(resolved);
            expect(state.getEpic('epic-1')!.epicRails)
              .toEqual(resolved.status === 'APPROVED' ? [proposal.proposedValue] : []);
            expect(state.project!.globalRails.customRules).toEqual([]);
            expect(state.getTask('task-1')!.taskRails).toEqual([]);
            expect(state.getActivityLog(100).filter(entry =>
              entry.event === 'PROPOSAL_APPROVED' || entry.event === 'PROPOSAL_REJECTED'))
              .toEqual([expect.objectContaining({ event: `PROPOSAL_${resolved.status}` })]);
            expect(events.filter(type => type === 'PROPOSAL_UPDATED')).toEqual(['PROPOSAL_UPDATED']);
            expect(JSON.parse(fs.readFileSync(path.join(moePath, 'proposals', `${proposal.id}.json`), 'utf8')))
              .toEqual(resolved);
          } finally { unsubscribe(); }
        },
      );
    });

    describe('capability negotiation v1', () => {
      afterEach(() => { vi.restoreAllMocks(); state.clearEmitter(); });
      const serverCapabilities = {
        executionProfiles: true, planRevisions: true, approvalRevisions: true,
        executionContracts: true, deliveryReceipts: true, requiredChecks: true,
        runnerStatus: false, modelReceipts: false, verifiedLocal: true,
      };
      const allClaimed = Object.fromEntries(Object.keys(serverCapabilities).map(key => [key, true]));
      const hello = (capabilities: Record<string, unknown> = allClaimed) => ({
        type: 'CLIENT_HELLO', payload: { protocolVersion: 1, capabilities },
      });
      const approval = (type: string, expectedPlanRevision?: unknown) => ({
        type, payload: { taskId: 'task-1', expectedPlanRevision,
          ...(type === 'UPDATE_TASK' ? { updates: { status: 'WORKING' } } : {}) },
      });
      type Client = ReturnType<typeof connectAndCollect>;
      type Frame = { type: string; payload: Record<string, unknown>; code?: number; codeName?: string };
      const next = async (client: Client): Promise<Frame> => JSON.parse(await client.nextMessage());
      async function request(client: Client, frame: unknown): Promise<Frame> {
        client.ws.send(JSON.stringify(frame));
        return next(client);
      }
      async function connect(): Promise<Client> {
        const client = connectAndCollect();
        await client.ready;
        expect((await next(client)).type).toBe('STATE_SNAPSHOT');
        return client;
      }
      async function seed(row: Record<string, unknown> = {}, profile = 'legacy'): Promise<string> {
        const file = path.join(moePath, 'tasks', 'task-1.json');
        fs.writeFileSync(file, JSON.stringify({ ...state.getTask('task-1'),
          status: 'AWAITING_APPROVAL', planRevision: 4, ...row }));
        const projectFile = path.join(moePath, 'project.json');
        const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
        project.settings.executionProfile = profile;
        fs.writeFileSync(projectFile, JSON.stringify(project));
        await state.load();
        return file;
      }
      async function refused(client: Client, frame: unknown, codeName: string): Promise<void> {
        await state.flushActivityLog();
        const file = path.join(moePath, 'tasks', 'task-1.json');
        const bytes = fs.readFileSync(file, 'utf8');
        const before = structuredClone(state.getTask('task-1'));
        const activity = state.getActivityLog(500);
        const cancel = vi.spyOn(speedMode, 'cancelSpeedModeTimeout');
        const events: string[] = [];
        const unsubscribe = state.subscribe(event => events.push(event.type));
        expect(await request(client, frame)).toMatchObject({ type: 'ERROR', codeName });
        unsubscribe();
        await state.flushActivityLog();
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        expect(state.getTask('task-1')).toEqual(before);
        expect(state.getActivityLog(500)).toEqual(activity);
        expect(events).toEqual([]);
        expect(cancel).not.toHaveBeenCalled();
        cancel.mockRestore();
        // PONG is a barrier: no hidden TASK_UPDATED was sent on refusal.
        expect(await request(client, { type: 'PING' })).toEqual({ type: 'PONG' });
      }

      it('GET_STATE with the current boardVersion omits tasks and epics until the board changes', async () => {
        type Versioned = Frame & { boardVersion?: number };
        const snapshotAfter = async (client: Client, frame: unknown): Promise<Versioned> => {
          client.ws.send(JSON.stringify(frame));
          let reply = await next(client);
          while (reply.type !== 'STATE_SNAPSHOT') reply = await next(client); // skip broadcasts in flight
          return reply as Versioned;
        };
        const client = await connect();
        const full = await snapshotAfter(client, { type: 'GET_STATE' });
        expect(typeof full.boardVersion).toBe('number');
        expect(Array.isArray(full.payload.tasks)).toBe(true);
        expect(Array.isArray(full.payload.epics)).toBe(true);

        const same = await snapshotAfter(client, { type: 'GET_STATE', payload: { ifBoardVersion: full.boardVersion } });
        expect(same.boardVersion).toBe(full.boardVersion);
        expect(same.payload).not.toHaveProperty('tasks');
        expect(same.payload).not.toHaveProperty('epics');
        expect(same.payload).toHaveProperty('workers');

        await state.updateTask('task-1', { title: 'renamed by the etag test' });
        const changed = await snapshotAfter(client, { type: 'GET_STATE', payload: { ifBoardVersion: full.boardVersion } });
        expect(changed.boardVersion).not.toBe(full.boardVersion);
        expect((changed.payload.tasks as Array<{ title: string }>).map(t => t.title)).toContain('renamed by the etag test');

        const stale = await snapshotAfter(client, { type: 'GET_STATE', payload: { ifBoardVersion: 12345 } });
        expect(Array.isArray(stale.payload.tasks)).toBe(true); // an unknown version is always answered in full
      });

      it('replies only on demand with exact maps, ignoring unknown optional keys', async () => {
        const client = await connect();
        const peer = await connect();
        expect((await request(client, { type: 'GET_STATE' })).type).toBe('STATE_SNAPSHOT');
        const frame = hello({ ...allClaimed, future: { nested: true } });
        const reply = await request(client, { ...frame, future: 1, payload: { ...frame.payload, extra: [] } });
        expect(reply).toEqual({ type: 'SERVER_CAPABILITIES', payload: {
          protocolVersion: 1, capabilities: serverCapabilities, negotiatedCapabilities: serverCapabilities,
        } });
        expect(await request(peer, { type: 'PING' })).toEqual({ type: 'PONG' });
      });

      it.each([{}, { planRevisions: true }, { planRevisions: false }])('intersects client claims %j', async claims => {
        const client = await connect();
        const negotiated = Object.fromEntries(Object.entries(serverCapabilities).map(([key, value]) =>
          [key, value && (claims as Record<string, unknown>)[key] === true]));
        expect(await request(client, hello(claims))).toEqual({ type: 'SERVER_CAPABILITIES', payload: {
          protocolVersion: 1, capabilities: serverCapabilities, negotiatedCapabilities: negotiated,
        } });
      });

      const invalidPayloads = [undefined, null, [], true, 'hello', {},
        ...[undefined, null, [], true, 'caps'].map(capabilities => ({ protocolVersion: 1, capabilities })),
        ...[undefined, null, '1', true, -0.5, Number.MAX_SAFE_INTEGER + 1].map(protocolVersion =>
          ({ protocolVersion, capabilities: {} })),
        ...Object.keys(serverCapabilities).map(key => ({ protocolVersion: 1, capabilities: { [key]: 1 } })),
        ...[null, 'true', [], {}].map(planRevisions => ({ protocolVersion: 1, capabilities: { planRevisions } })),
      ];
      it('decodes the pure v1 contract without retaining caller fields', () => {
        for (const payload of invalidPayloads) {
          expect(() => decodeClientHello(payload)).toThrow(expect.objectContaining({ codeName: 'INVALID_INPUT' }));
        }
        expect(() => decodeClientHello({ protocolVersion: 2, capabilities: {} }))
          .toThrow(expect.objectContaining({ codeName: 'UNSUPPORTED_CLIENT_PROTOCOL' }));
        const payload = hello({ ...allClaimed, future: 'ignored' }).payload;
        const before = structuredClone(payload);
        expect(decodeClientHello(payload)).toEqual({ protocolVersion: 1,
          capabilities: serverCapabilities, negotiatedCapabilities: serverCapabilities });
        expect(payload).toEqual(before);
      });
      it.each(invalidPayloads)('rejects malformed hello %j without legacy fallback', async payload => {
        await seed();
        const client = await connect();
        await refused(client, { type: 'CLIENT_HELLO', payload }, 'INVALID_INPUT');
        for (const route of ['APPROVE_TASK', 'UPDATE_TASK']) {
          await refused(client, approval(route, 4), 'UNSUPPORTED_CLIENT_CAPABILITY');
        }
        expect((await request(client, hello())).type).toBe('SERVER_CAPABILITIES');
        expect((await request(client, approval('APPROVE_TASK', 4))).type).toBe('TASK_UPDATED');
      });

      it.each([0, -1, 2, Number.MAX_SAFE_INTEGER])('rejects unsupported integer version %s', async protocolVersion => {
        const client = await connect();
        expect(await request(client, { type: 'CLIENT_HELLO', payload: { protocolVersion, capabilities: {} } }))
          .toMatchObject({ type: 'ERROR', code: -32003, codeName: 'UNSUPPORTED_CLIENT_PROTOCOL' });
      });

      it('locks a successful intersection across repeats and malformed retries', async () => {
        await seed();
        const client = await connect();
        const first = await request(client, hello());
        // Raw order, optional keys and unsupported claims do not change the intersection.
        expect(await request(client, hello(Object.fromEntries(Object.entries({ ...serverCapabilities, future: null }).reverse())))).toEqual(first);
        await refused(client, hello({}), 'CLIENT_CAPABILITIES_LOCKED');
        await refused(client, { type: 'CLIENT_HELLO', payload: null }, 'INVALID_INPUT');
        await refused(client, approval('APPROVE_TASK'), 'INVALID_INPUT');
        expect((await request(client, approval('APPROVE_TASK', 4))).type).toBe('TASK_UPDATED');
      });

      it('keeps incapable sockets isolated, locked, and reset only by reconnect', async () => {
        await seed();
        const client = await connect();
        const peer = await connect();
        await request(client, hello({}));
        await request(peer, hello());
        await refused(client, hello(), 'CLIENT_CAPABILITIES_LOCKED');
        await refused(client, approval('APPROVE_TASK', 4), 'UNSUPPORTED_CLIENT_CAPABILITY');
        await refused(peer, approval('APPROVE_TASK'), 'INVALID_INPUT');
        client.ws.close();
        const reconnected = await connect();
        // CQ-F MODIFY_RAIL prop-5e7763ed (human-approved 2026-10-25): revision-less human plan approval is deleted.
        expect((await request(reconnected, approval('APPROVE_TASK', 4))).type).toBe('TASK_UPDATED');
      });

      for (const route of ['APPROVE_TASK', 'UPDATE_TASK']) {
        // CQ-F MODIFY_RAIL prop-5e7763ed (human-approved 2026-10-25): revision-less human plan approval is deleted.
        it.each(['legacy', 'observe'])(`${route} refuses unnegotiated %s omission without side effects`, async profile => {
          await seed({}, profile);
          const client = await connect();
          await refused(client, approval(route), 'INVALID_INPUT');
          expect(state.getTask('task-1')).toMatchObject({ status: 'AWAITING_APPROVAL' });
          expect(state.getTask('task-1')).not.toHaveProperty('approvedPlanRevision');
        });
        it.each([undefined, null, '4', true, -1, 4.5, Number.MAX_SAFE_INTEGER + 1, 3, 5])(
          `${route} refuses negotiated token %j without side effects`, async token => {
            await seed();
            const client = await connect();
            await request(client, hello());
            await refused(client, approval(route, token), token === 3 || token === 5 ? 'PLAN_REVISION_MISMATCH' : 'INVALID_INPUT');
          });
        it.each([{}, { planRevisions: false }])(`${route} requires revision capability %j even with a token`, async claims => {
          await seed();
          const client = await connect();
          await request(client, hello(claims));
          await refused(client, approval(route, 4), 'UNSUPPORTED_CLIENT_CAPABILITY');
        });
        it(`${route} persists only the reviewed revision`, async () => {
          const file = await seed();
          const client = await connect();
          await request(client, hello());
          expect(await request(client, approval(route, 4))).toMatchObject({ type: 'TASK_UPDATED',
            payload: { status: 'WORKING', planRevision: 4, approvedPlanRevision: 4 } });
          expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ approvedPlanRevision: 4 });
        });
        it(`${route} rechecks a token queued behind a material edit under the mutex`, async () => {
          const file = await seed();
          const client = await connect();
          expect((await request(client, hello())).type).toBe('SERVER_CAPABILITIES');
          const exclusive = vi.spyOn(state, 'runExclusive');
          let release!: () => void;
          const hold = new Promise<void>(resolve => { release = resolve; });
          let bytes: string, activity: unknown;
          const published: string[] = [];
          const cancel = vi.spyOn(speedMode, 'cancelSpeedModeTimeout');
          const unsubscribe = state.subscribe(event => published.push(event.type));
          const edit = state.runExclusive(async () => {
            await hold;
            await state.updateTask('task-1', { executionContract: { intendedBehavior: 'New contract' } });
            await state.flushActivityLog();
            bytes = fs.readFileSync(file, 'utf8');
            activity = state.getActivityLog(500);
          });
          const reply = request(client, approval(route, 4));
          try { await vi.waitFor(() => expect(exclusive).toHaveBeenCalledTimes(2)); }
          finally { release(); }
          await edit;
          expect(await reply).toMatchObject({ type: 'ERROR', codeName: 'PLAN_REVISION_MISMATCH',
            context: { expectedPlanRevision: 4, currentPlanRevision: 5 } });
          await state.flushActivityLog();
          unsubscribe();
          expect(fs.readFileSync(file, 'utf8')).toBe(bytes!);
          expect(state.getActivityLog(500)).toEqual(activity);
          expect(published).toEqual(['TASK_UPDATED']);
          expect(cancel).not.toHaveBeenCalled();
          expect(await request(client, { type: 'PING' })).toEqual({ type: 'PONG' });
        });
        it(`${route} cannot activate verified-local by claiming every capability`, async () => {
          await seed({}, 'verified-local');
          const client = await connect();
          await request(client, hello());
          await refused(client, approval(route, 4), 'EXECUTION_PROFILE_NOT_READY');
        });
      }

      it('serializes a failed hello before an immediately following approval', async () => {
        await seed();
        const client = await connect();
        const exclusive = vi.spyOn(state, 'runExclusive');
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        const busy = state.runExclusive(() => hold);
        client.ws.send(JSON.stringify({ type: 'CLIENT_HELLO', payload: null }));
        client.ws.send(JSON.stringify(approval('APPROVE_TASK')));
        try { await vi.waitFor(() => expect(exclusive).toHaveBeenCalledTimes(3)); }
        finally { release(); }
        await busy;
        expect(await next(client)).toMatchObject({ type: 'ERROR', codeName: 'INVALID_INPUT' });
        expect(await next(client)).toMatchObject({ type: 'ERROR', codeName: 'UNSUPPORTED_CLIENT_CAPABILITY' });
        expect(state.getTask('task-1')!.status).toBe('AWAITING_APPROVAL');
      });

      it('serializes competing negotiated approvals to one durable stamp', async () => {
        await seed();
        const clients = await Promise.all([connect(), connect()]);
        await Promise.all(clients.map(client => request(client, hello())));
        const write = vi.spyOn(state, 'writeEntity');
        const replies = await Promise.all(clients.map(client => request(client, approval('APPROVE_TASK', 4))));
        expect(replies.map(reply => reply.type).sort()).toEqual(['ERROR', 'TASK_UPDATED']);
        expect(write.mock.calls.filter(([kind]) => kind === 'tasks')).toHaveLength(1);
        expect(state.getTask('task-1')).toMatchObject({ planRevision: 4, approvedPlanRevision: 4 });
      });

      it('does not use a token hidden in updates or restrict ordinary edits', async () => {
        await seed();
        const client = await connect();
        await request(client, hello());
        await refused(client, { type: 'UPDATE_TASK', payload: { taskId: 'task-1',
          updates: { status: 'WORKING', expectedPlanRevision: 4 } } }, 'INVALID_INPUT');
        expect(await request(client, { type: 'UPDATE_TASK', payload: { taskId: 'task-1', updates: { title: 'Rename' } } }))
          .toMatchObject({ type: 'TASK_UPDATED', payload: { title: 'Rename' } });
      });

      it('roundtrips profile, revisions, contract, evidence and unknown task fields without reshaping snapshots', async () => {
        const contract: TaskExecutionContract = { intendedBehavior: 'Preserve exact JSON', requiredChecks: [{ id: 'gate', command: 'node gate.cjs' }] };
        const snapshot = { version: 2, profile: 'observe', planRevision: 4, deliveryPolicy: 'local-branch' };
        const row = { executionContract: contract, executionPolicySnapshot: snapshot,
          approvedPlanRevision: 3, futureField: { nested: ['unchanged'] } };
        await seed(row, 'observe');
        state.project!.settings = { ...state.project!.settings, deliveryPolicy: 'local-branch', autoCommit: true };
        const sha = 'ab'.repeat(20), base = 'cd'.repeat(20), timestamp = '2026-10-01T00:00:00Z';
        state.attempts.set('a', { id: 'a', taskId: 'task-1', workerId: 'w', runnerId: 'r', generation: 1,
          workspace: testDir, phase: 'finalizing', startedAt: timestamp, lastPhaseAt: timestamp });
        state.candidates.set('c', { id: 'c', taskId: 'task-1', attemptId: 'a', treeSha: sha,
          baseRevision: base, deliveryTarget: 'refs/heads/test', createdAt: timestamp });
        state.checkRuns.set('k', { id: 'k', candidateId: 'c', treeSha: sha, command: 'node gate.cjs',
          exitCode: 0, outputTail: '', runnerId: 'r', source: 'runner-observed', createdAt: timestamp });
        state.receipts.set('d', { id: 'd', candidateId: 'c', target: 'refs/heads/test', targetBefore: base,
          targetAfter: sha, landedRevision: sha, pushResult: null });
        const expected = { ...state.getTask('task-1'), ...row, delivery: {
          currentCandidate: { id: 'c', treeSha: sha, shortSha: sha.slice(0, 8), baseRevision: base },
          latestCheckRun: { command: 'node gate.cjs', exitCode: 0, source: 'runner-observed' },
          requiredCheckSatisfied: false, deliveryReceipt: { target: 'refs/heads/test', landedRevision: sha },
          attemptPhase: 'finalizing',
        } };
        const client = connectAndCollect();
        const initial = await next(client);
        expect(initial.payload.tasks).toEqual([expected]);
        expect(initial.payload.project).toMatchObject({ settings: { executionProfile: 'observe' } });
        await request(client, hello());
        expect(await request(client, { type: 'GET_STATE' })).toEqual(initial);
        const peer = await connect();
        state.setEmitter(event => wsServer.broadcast(event));
        client.ws.send(JSON.stringify({ type: 'UPDATE_TASK', payload: { taskId: 'task-1', updates: { title: 'Wire' } } }));
        const broadcast = await next(peer), ownBroadcast = await next(client), reply = await next(client);
        const updated = { ...expected, title: 'Wire', updatedAt: state.getTask('task-1')!.updatedAt };
        for (const frame of [broadcast, ownBroadcast, reply]) {
          expect(frame).toMatchObject({ type: 'TASK_UPDATED', payload: updated });
          expect(frame.payload).toEqual(updated);
        }
        expect(state.getTask('task-1')).not.toHaveProperty('delivery');
        state.clearEmitter();
      });
    });

    it('sends STATE_SNAPSHOT on connection', async () => {
      const { ws, nextMessage } = connectAndCollect();

      const message = await nextMessage();
      const parsed = JSON.parse(message);
      expect(parsed.type).toBe('STATE_SNAPSHOT');
      expect(parsed.payload.project.name).toBe('Test Project');
      expect(parsed.payload.tasks.length).toBe(1);

      ws.close();
    });

    it('responds to PING with PONG', async () => {
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      // Skip initial STATE_SNAPSHOT
      await nextMessage();

      // Send PING
      ws.send(JSON.stringify({ type: 'PING' }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('PONG');

      ws.close();
    });

    it('responds to GET_STATE', async () => {
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      // Skip initial STATE_SNAPSHOT
      await nextMessage();

      // Request state
      ws.send(JSON.stringify({ type: 'GET_STATE' }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('STATE_SNAPSHOT');
      expect(parsed.payload.epics.length).toBe(1);

      ws.close();
    });

    // Drain messages until a TASK_UPDATED reply arrives (broadcasts may interleave).
    async function nextTaskUpdated(nextMessage: (ms?: number) => Promise<string>) {
      for (let i = 0; i < 10; i++) {
        const parsed = JSON.parse(await nextMessage());
        if (parsed.type === 'TASK_UPDATED') return parsed;
        if (parsed.type === 'ERROR') throw new Error(`Unexpected ERROR: ${parsed.message}`);
      }
      throw new Error('No TASK_UPDATED received');
    }

    it('UPDATE_TASK DONE→WORKING scrubs completion signals, resets steps, and bumps reopenCount', async () => {
      // Seed a DONE task with a completed plan + completion timestamps via the daemon.
      await state.updateTask('task-1', {
        status: 'DONE',
        completedAt: new Date().toISOString(),
        reviewStartedAt: new Date().toISOString(),
        reviewCompletedAt: new Date().toISOString(),
        metrics: { doneAt: new Date().toISOString(), wallClockMs: 12345 },
        implementationPlan: [
          { stepId: 'step-1', description: 'Do thing', status: 'COMPLETED', affectedFiles: [], completedAt: new Date().toISOString() },
        ],
        stepsCompleted: ['step-1'],
      });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: { taskId: 'task-1', updates: { status: 'WORKING' } },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      const updated = parsed.payload;
      expect(updated.status).toBe('WORKING');
      expect(updated.reopenCount).toBe(1);
      // Completion signals scrubbed.
      expect(updated.completedAt == null).toBe(true);
      expect(updated.reviewStartedAt == null).toBe(true);
      expect(updated.reviewCompletedAt == null).toBe(true);
      expect(updated.metrics?.doneAt == null).toBe(true);
      expect(updated.metrics?.wallClockMs == null).toBe(true);
      // Steps reset to PENDING and stepsCompleted cleared.
      expect(updated.stepsCompleted).toEqual([]);
      expect(updated.implementationPlan[0].status).toBe('PENDING');

      // Authoritative state agrees.
      const stored = state.getTask('task-1');
      expect(stored?.status).toBe('WORKING');
      expect(stored?.reopenCount).toBe(1);
      expect(stored?.completedAt == null).toBe(true);
      expect(stored?.stepsCompleted).toEqual([]);
      expect(stored?.implementationPlan?.[0]?.status).toBe('PENDING');

      ws.close();
    });

    it('UPDATE_TASK strips daemon-owned fields (id, completedAt, reopenCount) from plugin payloads', async () => {
      const before = state.getTask('task-1');
      const originalCreatedAt = before?.createdAt;

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: {
          taskId: 'task-1',
          updates: {
            // Legit field that should still apply:
            title: 'Renamed Task',
            // Denylisted fields that must be ignored:
            id: 'evil',
            completedAt: '2020-01-01T00:00:00.000Z',
            reopenCount: 99,
            metrics: { doneAt: '2020-01-01T00:00:00.000Z', wallClockMs: 1 },
            createdAt: '1999-01-01T00:00:00.000Z',
          },
        },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      const updated = parsed.payload;
      // The id never changed and the task is still resolvable by its real id.
      expect(updated.id).toBe('task-1');
      // Legit field applied.
      expect(updated.title).toBe('Renamed Task');
      // Denylisted fields untouched.
      expect(updated.completedAt == null).toBe(true);
      expect(updated.reopenCount).toBe(0);
      expect(updated.metrics?.doneAt == null).toBe(true);
      expect(updated.createdAt).toBe(originalCreatedAt);

      // No task created under the injected id.
      expect(state.getTask('evil')).toBeNull();
      const stored = state.getTask('task-1');
      expect(stored?.title).toBe('Renamed Task');
      expect(stored?.completedAt == null).toBe(true);
      expect(stored?.reopenCount).toBe(0);

      ws.close();
    });

    it('UPDATE_TASK strips the commit ledger and attribution/verification evidence from plugin payloads', async () => {
      const ledger = [{
        sha: 'abc1234abc1234', ref: 'moe/work-2026-08-28', kind: 'completion' as const, role: 'worker',
        sessionId: 'w@t', paths: ['src/a.ts'], pushed: true, recordedBy: 'worker-1', recordedAt: '2026-08-28T10:05:00.000Z',
      }];
      await state.updateTask('task-1', {
        commits: ledger,
        declaredFiles: ['src/decl.ts'],
        touchedFiles: ['src/touched.ts'],
        inferredPaths: ['src/inf.ts'],
        unattributedPaths: ['src/un.ts'],
        lastCommitOutcome: { outcome: 'committed', kind: 'completion', sessionId: 'w@t', at: '2026-08-28T10:05:00.000Z' },
        filesModified: ['src/fm.ts'],
        verification: { command: 'npm test', exitCode: 0, reportedAt: '2026-08-28T10:00:00.000Z' },
        reviewSummary: 'verified by QA',
      });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: {
          taskId: 'task-1',
          updates: {
            title: 'Renamed Again',
            commits: [],
            declaredFiles: [],
            touchedFiles: [],
            inferredPaths: [],
            unattributedPaths: [],
            lastCommitOutcome: null,
            filesModified: ['evil.ts'],
            verification: { command: 'echo pwned', exitCode: 0, reportedAt: '2020-01-01T00:00:00.000Z' },
            reviewSummary: 'rubber stamp',
          },
        },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      expect(parsed.payload.title).toBe('Renamed Again');

      const stored = state.getTask('task-1')!;
      expect(stored.title).toBe('Renamed Again');
      expect(stored.commits).toEqual(ledger);
      expect(stored.declaredFiles).toEqual(['src/decl.ts']);
      expect(stored.touchedFiles).toEqual(['src/touched.ts']);
      expect(stored.inferredPaths).toEqual(['src/inf.ts']);
      expect(stored.unattributedPaths).toEqual(['src/un.ts']);
      expect(stored.lastCommitOutcome).toMatchObject({ outcome: 'committed', kind: 'completion' });
      expect(stored.filesModified).toEqual(['src/fm.ts']);
      expect(stored.verification?.command).toBe('npm test');
      expect(stored.reviewSummary).toBe('verified by QA');

      ws.close();
    });

    it('UPDATE_TASK strips the delivery-evidence label, so a board client cannot forge a verified delivery', async () => {
      const label = {
        kind: 'manual-artifact' as const,
        reference: 'Signed report at reports/q3.pdf',
        verifiedDelivery: false as const,
        recordedBy: 'qa-1',
        recordedAt: '2026-09-13T11:00:00.000Z',
      };
      await state.updateTask('task-1', { deliveryEvidence: label });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: {
          taskId: 'task-1',
          updates: {
            title: 'Renamed Once More',
            deliveryEvidence: { ...label, reference: 'forged', verifiedDelivery: true },
          },
        },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      expect(parsed.payload.title).toBe('Renamed Once More');
      expect(state.getTask('task-1')!.deliveryEvidence).toEqual(label);

      ws.close();
    });

    const landingRetry: LandingRetry = {
      reason: 'conflict', paths: ['src/a.ts'],
      rescueRef: 'refs/moe/rescue/task-1/20261030T120000Z', targetTip: null,
      count: 1, at: '2026-10-30T12:00:00.000Z',
    };
    const forgedRetry: LandingRetry = { ...landingRetry, reason: 'diverged', count: 99 };

    it.each([
      { name: 'forge a pending retry', stored: landingRetry, incoming: forgedRetry },
      { name: 'clear a pending retry', stored: landingRetry, incoming: null },
      { name: 'restore a cleared retry', stored: null, incoming: landingRetry },
    ])('UPDATE_TASK cannot $name through landingRetry', async ({ stored, incoming }) => {
      await state.updateTask('task-1', { landingRetry: stored });
      const update = vi.spyOn(state, 'updateTask');
      const { ws, ready, nextMessage } = connectAndCollect();
      try {
        await ready;
        expect(JSON.parse(await nextMessage()).type).toBe('STATE_SNAPSHOT');
        ws.send(JSON.stringify({
          type: 'UPDATE_TASK',
          payload: { taskId: 'task-1', updates: { title: 'Allowed edit', landingRetry: incoming } },
        }));

        const reply = await nextTaskUpdated(nextMessage);
        expect(reply.payload.title).toBe('Allowed edit');
        const forwarded = update.mock.calls.filter(([id]) => id === 'task-1');
        expect(forwarded).toHaveLength(1);
        expect(forwarded[0][1]).not.toHaveProperty('landingRetry');
        expect(state.getTask('task-1')?.title).toBe('Allowed edit');
        expect(state.getTask('task-1')?.landingRetry).toEqual(stored);
        const disk = JSON.parse(fs.readFileSync(path.join(moePath, 'tasks', 'task-1.json'), 'utf8'));
        expect(disk.landingRetry).toEqual(stored);
      } finally {
        ws.close();
        update.mockRestore();
      }
    });

    it('UPDATE_TASK strips requiredCheckAtDone, so a board client cannot wipe the check a DONE task owes', async () => {
      await state.updateTask('task-1', { requiredCheckAtDone: 'node gate.cjs' });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: { taskId: 'task-1', updates: { title: 'Renamed Yet Again', requiredCheckAtDone: null } },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      expect(parsed.payload.title).toBe('Renamed Yet Again');
      expect(state.getTask('task-1')!.requiredCheckAtDone).toBe('node gate.cjs');

      ws.close();
    });

    it('UPDATE_TASK drops forged plan-reuse state before it reaches state.updateTask', async () => {
      const spy = vi.spyOn(state, 'updateTask');
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT
      ws.send(JSON.stringify({ type: 'UPDATE_TASK', payload: { taskId: 'task-1', updates: { title: 'Renamed',
        planSourceBasis: { version: 1, commit: 'a'.repeat(40), planRevision: 0 },
        planningEntry: { from: 'BACKLOG', at: '2026-10-27T10:00:00.000Z', seq: 1 }, planReuse: null } } }));

      expect((await nextTaskUpdated(nextMessage)).payload.title).toBe('Renamed');
      expect(spy).toHaveBeenCalled();
      for (const [, updates] of spy.mock.calls) {
        for (const key of ['planSourceBasis', 'planningEntry', 'planReuse']) expect(Object.hasOwn(updates, key)).toBe(false);
      }
      const stored = state.getTask('task-1')!;
      expect([stored.planSourceBasis, stored.planningEntry, stored.planReuse]).toEqual([undefined, undefined, undefined]);
      ws.close();
    });

    it('UPDATE_TASK WORKING→REVIEW releases the worker even when the payload echoes the old owner', async () => {
      await state.createWorker({
        id: 'w-owner',
        type: 'CLAUDE',
        projectId: 'proj-test',
        epicId: 'epic-1',
        currentTaskId: 'task-1',
        status: 'CODING',
      });
      await state.updateTask('task-1', { status: 'WORKING', assignedWorkerId: 'w-owner' });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: {
          taskId: 'task-1',
          // A full-task echo from a board client tries to carry the old owner
          // across the move — assignedWorkerId is denylisted, so the status
          // change must release the worker anyway.
          updates: { status: 'REVIEW', assignedWorkerId: 'w-owner' },
        },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      expect(parsed.payload.status).toBe('REVIEW');
      expect(parsed.payload.assignedWorkerId).toBeNull();

      const stored = state.getTask('task-1');
      expect(stored?.status).toBe('REVIEW');
      expect(stored?.assignedWorkerId).toBeNull();
      // The prior owner is fully released: pointer cleared AND back to IDLE.
      const worker = state.getWorker('w-owner');
      expect(worker?.currentTaskId).toBeNull();
      expect(worker?.status).toBe('IDLE');

      ws.close();
    });

    it('UPDATE_TASK out of BLOCKED keeps the reason and logs a real unblock', async () => {
      // 2026-09-11: a row carrying an unanswered PRODUCT_DECISION_REQUIRED block
      // was dragged out of BLOCKED twice. The board path nulled the whole block
      // record, so the next architect to claim it saw a clean PLANNING card with
      // no trace of the question and correctly re-blocked it three times. The
      // tool path already archives the prose into priorBlockedReason before
      // clearing; the board path must not be the one place it is destroyed.
      const REASON = 'PRODUCT_DECISION_REQUIRED: which installed policy is effective';
      await state.updateTask('task-1', {
        status: 'BLOCKED',
        blockedReason: REASON,
        blockedFromStatus: 'PLANNING',
        blockedAt: new Date().toISOString(),
      });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      // status + order together is the shape a card drag actually sends.
      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: { taskId: 'task-1', updates: { status: 'PLANNING', order: 1011.4 } },
      }));

      const updated = (await nextTaskUpdated(nextMessage)).payload;
      expect(updated.status).toBe('PLANNING');
      // The OPERATIONAL fields still clear — a later grant or sweep must not
      // act on a block that is gone.
      expect(updated.blockedReason == null).toBe(true);
      expect(updated.blockedAt == null).toBe(true);
      expect(updated.blockedFromStatus == null).toBe(true);
      // The prose survives, which is the whole point: the next claimer can see
      // WHY it was parked and judge whether anything was actually decided.
      expect(updated.priorBlockedReason).toBe(REASON);

      const stored = state.getTask('task-1');
      expect(stored?.status).toBe('PLANNING');
      expect(stored?.priorBlockedReason).toBe(REASON);
      expect(stored?.blockedReason == null).toBe(true);

      // And the transition is named. A generic TASK_UPDATED told a reader
      // neither that a block had been cleared nor by what.
      const events = state.getActivityLog(50).filter((e) => e.taskId === 'task-1');
      const unblock = events.find((e) => e.event === 'TASK_UNBLOCKED');
      expect(unblock, 'board unblock must log TASK_UNBLOCKED, not a generic TASK_UPDATED').toBeDefined();

      // This block had no pending lease and no unmet prerequisite, so nothing
      // would ever have cleared it: the question is still open and the row
      // carries it forward where get_context will show the next claimer.
      expect(updated.reopenReason).toContain('UNANSWERED BLOCK');
      expect(updated.reopenReason).toContain(REASON);

      ws.close();
    });

    it('UPDATE_TASK out of a RESOURCE block carries no question forward', async () => {
      // A queued lease clears this row by itself when the grant fires, so a
      // manual exit loses nothing and a carried question would be noise.
      await state.updateTask('task-1', {
        status: 'BLOCKED',
        blockedReason: 'waiting on full-suite-gate for the daemon leg',
        blockedResourceId: 'full-suite-gate',
        blockedFromStatus: 'WORKING',
        blockedAt: new Date().toISOString(),
      });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage();

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: { taskId: 'task-1', updates: { status: 'WORKING' } },
      }));

      const updated = (await nextTaskUpdated(nextMessage)).payload;
      expect(updated.status).toBe('WORKING');
      // Evidence still kept...
      expect(updated.priorBlockedReason).toBe('waiting on full-suite-gate for the daemon leg');
      // ...but not re-asked as an open question.
      expect(updated.reopenReason == null || !String(updated.reopenReason).includes('UNANSWERED BLOCK')).toBe(true);

      ws.close();
    });

    it('UPDATE_TASK out of a DEPENDENCY block carries no question while a prerequisite is unmet', async () => {
      // The dependency sweep restores this row when task-2 lands, so again
      // nothing is lost by a manual exit.
      const prereq = await state.createTask({
        epicId: 'epic-1',
        title: 'prerequisite still open',
        description: '',
        definitionOfDone: [],
        status: 'WORKING',
      });
      // Must be a LIVE task: isDependencySatisfied treats a missing id as
      // satisfied, so a fabricated id would invert what this arm measures.
      expect(state.getTask(prereq.id)?.status).toBe('WORKING');

      await state.updateTask('task-1', {
        status: 'BLOCKED',
        blockedReason: `BUILD-ORDER BLOCK on ${prereq.id}`,
        blockedOnTaskIds: [prereq.id],
        blockedFromStatus: 'WORKING',
        blockedAt: new Date().toISOString(),
      });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage();

      ws.send(JSON.stringify({
        type: 'UPDATE_TASK',
        payload: { taskId: 'task-1', updates: { status: 'WORKING' } },
      }));

      const updated = (await nextTaskUpdated(nextMessage)).payload;
      expect(updated.status).toBe('WORKING');
      expect(updated.reopenReason == null || !String(updated.reopenReason).includes('UNANSWERED BLOCK')).toBe(true);

      ws.close();
    });

    it('RELEASE_TASK frees the task and idles the worker (board button path)', async () => {
      await state.createWorker({
        id: 'w-rel',
        type: 'CLAUDE',
        projectId: 'proj-test',
        epicId: 'epic-1',
        currentTaskId: 'task-1',
        status: 'CODING',
      });
      await state.updateTask('task-1', { status: 'WORKING', assignedWorkerId: 'w-rel' });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      ws.send(JSON.stringify({
        type: 'RELEASE_TASK',
        payload: { taskId: 'task-1', reason: 'human released from board' },
      }));

      const parsed = await nextTaskUpdated(nextMessage);
      // No steps done → released WORKING task stays WORKING, unassigned —
      // immediately re-claimable by the next worker.
      expect(parsed.payload.status).toBe('WORKING');
      expect(parsed.payload.assignedWorkerId).toBeNull();

      const stored = state.getTask('task-1');
      expect(stored?.status).toBe('WORKING');
      expect(stored?.assignedWorkerId).toBeNull();
      const worker = state.getWorker('w-rel');
      expect(worker?.currentTaskId).toBeNull();
      expect(worker?.status).toBe('IDLE');

      ws.close();
    });

    it('DEREGISTER_WORKER releases the seat and its task (IDE lost the terminal)', async () => {
      await state.createWorker({
        id: 'w-gone',
        type: 'CLAUDE',
        projectId: 'proj-test',
        epicId: 'epic-1',
        currentTaskId: 'task-1',
        status: 'CODING',
      });
      await state.updateTask('task-1', { status: 'WORKING', assignedWorkerId: 'w-gone' });

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage(); // STATE_SNAPSHOT

      async function nextAck() {
        for (;;) {
          const parsed = JSON.parse(await nextMessage());
          if (parsed.type === 'ERROR') throw new Error(`Unexpected ERROR: ${parsed.message}`);
          if (parsed.type === 'WORKER_DEREGISTERED') return parsed.payload;
        }
      }

      ws.send(JSON.stringify({ type: 'DEREGISTER_WORKER', payload: { workerId: 'w-gone', reason: 'terminal_closed' } }));
      expect(await nextAck()).toEqual({ workerId: 'w-gone', alreadyDead: false, releasedTaskIds: ['task-1'] });
      // No steps done → the released WORKING row stays WORKING, unassigned.
      expect(state.getTask('task-1')?.status).toBe('WORKING');
      expect(state.getTask('task-1')?.assignedWorkerId).toBeNull();
      expect(state.getWorker('w-gone')?.status).toBe('DEAD');

      // Idempotent, and quiet for a record the startup purge already removed:
      // the IDE re-sends at every connect until one is acked.
      ws.send(JSON.stringify({ type: 'DEREGISTER_WORKER', payload: { workerId: 'w-gone' } }));
      expect(await nextAck()).toEqual({ workerId: 'w-gone', alreadyDead: true, releasedTaskIds: [] });
      ws.send(JSON.stringify({ type: 'DEREGISTER_WORKER', payload: { workerId: 'w-never-existed' } }));
      expect(await nextAck()).toEqual({ workerId: 'w-never-existed', alreadyDead: true, releasedTaskIds: [] });

      ws.close();
    });

    it('caps and truncates GET_ACTIVITY_LOG responses', async () => {
      const logPath = path.join(moePath, 'activity.log');
      for (let i = 0; i < 120; i++) {
        fs.appendFileSync(logPath, JSON.stringify({
          id: `evt-ws-${i}`,
          timestamp: new Date(Date.now() + i).toISOString(),
          projectId: 'proj-test',
          event: 'TASK_UPDATED',
          payload: { bigField: 'x'.repeat(5000), index: i },
        }) + '\n');
      }

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage();

      ws.send(JSON.stringify({ type: 'GET_ACTIVITY_LOG', payload: { limit: 999999, maxPayloadChars: 999999 } }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('ACTIVITY_LOG');
      expect(parsed.payload.length).toBeLessThanOrEqual(100);
      expect(parsed.payload[0].payload.bigField.length).toBeLessThanOrEqual(2020);
      expect(parsed.payload[0].payload.bigField).toContain('[truncated]');

      ws.send(JSON.stringify({ type: 'GET_ACTIVITY_LOG', payload: { limit: 1, maxPayloadChars: 0 } }));
      const zeroCapResponse = await nextMessage();
      const zeroCapParsed = JSON.parse(zeroCapResponse);
      expect(zeroCapParsed.type).toBe('ACTIVITY_LOG');
      expect(zeroCapParsed.payload).toHaveLength(1);
      expect(zeroCapParsed.payload[0].payload.bigField.length).toBeLessThanOrEqual(520);
      expect(zeroCapParsed.payload[0].payload.bigField).toContain('[truncated]');

      ws.close();
    });

    it('returns epic lifecycle activity from GET_ACTIVITY_LOG newest-first', async () => {
      const epic = await state.createEpic({ title: 'WS Epic', status: 'ACTIVE', order: 2 });
      await state.updateEpic(epic.id, { title: 'WS Epic Updated', order: 3 });
      await state.flushActivityLog();

      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;
      await nextMessage();

      ws.send(JSON.stringify({
        type: 'GET_ACTIVITY_LOG',
        payload: {
          epicId: epic.id,
          eventTypes: ['EPIC_CREATED', 'EPIC_UPDATED'],
          limit: 10,
          maxPayloadChars: 0,
        },
      }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('ACTIVITY_LOG');
      expect(parsed.payload.map((event: { event: string }) => event.event)).toEqual(['EPIC_UPDATED', 'EPIC_CREATED']);
      expect(parsed.payload.every((event: { epicId?: string }) => event.epicId === epic.id)).toBe(true);

      ws.close();
    });

    it('rejects ADD_TASK_COMMENT payloads over 10K characters', async () => {
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      // Skip initial STATE_SNAPSHOT
      await nextMessage();

      ws.send(JSON.stringify({
        type: 'ADD_TASK_COMMENT',
        payload: {
          taskId: 'task-1',
          content: 'x'.repeat(10_001),
          author: 'human',
        },
      }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('ERROR');
      expect(parsed.message).toContain('10000');

      ws.close();
    });

    it('returns an ERROR for invalid settings updates without persisting them', async () => {
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      await nextMessage();

      ws.send(JSON.stringify({
        type: 'UPDATE_SETTINGS',
        payload: {
          approvalMode: 'CHAOS',
          agentCommand: 'codex',
        },
      }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('ERROR');
      expect(parsed.message).toContain('approvalMode');
      expect(state.project?.settings.approvalMode).toBe('CONTROL');
      expect(state.project?.settings.agentCommand).toBe('claude');

      ws.close();
    });

    it('returns an ERROR for invalid team updates without persisting them', async () => {
      const team = await state.createTeam({ name: 'Workers', role: 'worker', maxSize: 2 });
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      await nextMessage();

      ws.send(JSON.stringify({
        type: 'UPDATE_TEAM',
        payload: {
          teamId: team.id,
          updates: {
            memberIds: ['worker-1', 'worker-1'],
            name: 'Should Not Persist',
          },
        },
      }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('ERROR');
      expect(parsed.message).toContain('memberIds');
      expect(state.getTeam(team.id)?.name).toBe('Workers');

      ws.close();
    });

    it('returns an ERROR for immutable CREATE_TEAM fields without creating a team', async () => {
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      await nextMessage();

      ws.send(JSON.stringify({
        type: 'CREATE_TEAM',
        payload: {
          id: 'team-evil',
          name: 'Injected Team',
          role: 'worker',
        },
      }));

      const response = await nextMessage();
      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('ERROR');
      expect(parsed.message).toContain('id');
      expect(state.getTeamByName('Injected Team')).toBeNull();

      ws.close();
    });

    it('sends DAEMON_SHUTTING_DOWN before closing plugin connections', async () => {
      const { ws, ready, nextMessage } = connectAndCollect();
      await ready;

      // Skip initial STATE_SNAPSHOT
      await nextMessage();

      const socketClosed = new Promise<void>((resolve) => {
        ws.on('close', () => resolve());
      });

      const closePromise = wsServer.close();
      const shutdownMessage = await nextMessage();
      const parsed = JSON.parse(shutdownMessage);

      expect(parsed.type).toBe('DAEMON_SHUTTING_DOWN');

      await closePromise;
      await socketClosed;
    });

    describe('GET_EXECUTION_READINESS', () => {
      type Client = ReturnType<typeof connectAndCollect>;
      type Frame = { type: string; payload?: Record<string, unknown>; message?: string };
      const ISO = '2026-11-01T12:00:00.000Z';
      const READY = { ready: true, missingCapabilities: [], evaluatedAt: ISO, evidence: null };
      const NOT_READY = { ready: false, missingCapabilities: ['revision-bound-local-delivery'], evaluatedAt: ISO, evidence: null };
      const DEFAULT_PAYLOAD = { profile: 'legacy', ready: false, missingCapabilities: [...READINESS_CAPABILITIES], evaluatedAt: null };
      const READY_PAYLOAD = { profile: 'legacy', ready: true, missingCapabilities: [], evaluatedAt: ISO };
      const hold = (snapshot: unknown) => refreshReadiness({ projectRoot: 'never-read' } as unknown as ReadinessInputs, async () => snapshot);
      let clients: Client[];
      let refresh: MockInstance<typeof readinessProjectionDeps.refresh>;

      beforeEach(() => {
        clients = [];
        clearReadiness();
        _resetReadinessRefreshForTests();
        // Replaces the production refresh: a call only counts, it never evaluates for real.
        refresh = vi.spyOn(readinessProjectionDeps, 'refresh').mockImplementation(async () => undefined);
      });
      afterEach(async () => {
        for (const client of clients) client.ws.close();
        await state.flushActivityLog();
        clearReadiness();
        _resetReadinessRefreshForTests();
        vi.restoreAllMocks();
        state.clearEmitter();
      });

      async function connect(): Promise<Client> {
        const client = connectAndCollect();
        clients.push(client);
        await client.ready;
        expect(JSON.parse(await client.nextMessage()).type).toBe('STATE_SNAPSHOT');
        return client;
      }
      /** Send one frame and read until the EXECUTION_READINESS or ERROR reply, skipping other broadcasts. */
      async function ask(client: Client, frame: unknown): Promise<Frame> {
        client.ws.send(JSON.stringify(frame));
        for (let i = 0; i < 20; i++) {
          const parsed = JSON.parse(await client.nextMessage()) as Frame;
          if (parsed.type === 'EXECUTION_READINESS' || parsed.type === 'ERROR') return parsed;
        }
        throw new Error('no EXECUTION_READINESS or ERROR reply');
      }
      /** path -> bytes of every file under .moe (activity log included; flush first). */
      function bytes(dir = moePath, out: Record<string, string> = {}): Record<string, string> {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) bytes(full, out);
          else out[path.relative(moePath, full)] = fs.readFileSync(full, 'utf8');
        }
        return out;
      }

      it('is answered by EXECUTION_READINESS with the default held value, equal to the tool payload', async () => {
        const client = await connect();
        const reply = await ask(client, { type: 'GET_EXECUTION_READINESS' });
        expect(reply).toEqual({ type: 'EXECUTION_READINESS', payload: DEFAULT_PAYLOAD });
        expect(reply.payload).toEqual(await readExecutionReadiness(state));
        expect(await ask(client, { type: 'GET_EXECUTION_READINESS', payload: {} })).toEqual(reply);
        expect(refresh).not.toHaveBeenCalled();
      });

      it('carries a held READY snapshot and a held NOT_READY list', async () => {
        const client = await connect();
        await hold(READY);
        expect(await ask(client, { type: 'GET_EXECUTION_READINESS' }))
          .toEqual({ type: 'EXECUTION_READINESS', payload: READY_PAYLOAD });
        await hold(NOT_READY);
        const reply = await ask(client, { type: 'GET_EXECUTION_READINESS', payload: { refresh: false } });
        expect(reply).toEqual({
          type: 'EXECUTION_READINESS',
          payload: { profile: 'legacy', ready: false, missingCapabilities: ['revision-bound-local-delivery'], evaluatedAt: ISO },
        });
        expect(reply.payload).toEqual(await readExecutionReadiness(state));
        expect(refresh).not.toHaveBeenCalled();
      });

      it('reports "unreadable" for a malformed executionProfile setting, never an error frame', async () => {
        const projectFile = path.join(moePath, 'project.json');
        const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
        project.settings.executionProfile = 'bogus';
        fs.writeFileSync(projectFile, JSON.stringify(project));
        await state.load();
        const client = await connect();
        expect(await ask(client, { type: 'GET_EXECUTION_READINESS' }))
          .toEqual({ type: 'EXECUTION_READINESS', payload: { ...DEFAULT_PAYLOAD, profile: 'unreadable' } });
      });

      it('refresh: true runs the evaluator once, awaited, and replies with the refreshed held value', async () => {
        const client = await connect();
        refresh.mockImplementation(async () => { await hold(READY); });
        const reply = await ask(client, { type: 'GET_EXECUTION_READINESS', payload: { refresh: true } });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledWith(state);
        expect(reply).toEqual({ type: 'EXECUTION_READINESS', payload: READY_PAYLOAD });
        // A burst inside the 30 s window never evaluates again.
        await ask(client, { type: 'GET_EXECUTION_READINESS', payload: { refresh: true } });
        await ask(client, { type: 'GET_EXECUTION_READINESS', payload: { refresh: true } });
        expect(refresh).toHaveBeenCalledTimes(1);
      });

      it('a failing refresh still answers with the held value', async () => {
        const client = await connect();
        refresh.mockImplementation(async () => { throw new Error('boom /secret/path'); });
        expect(await ask(client, { type: 'GET_EXECUTION_READINESS', payload: { refresh: true } }))
          .toEqual({ type: 'EXECUTION_READINESS', payload: DEFAULT_PAYLOAD });
      });

      it.each([['x'], [1], [0], [null], [{}], [[]]])('refresh %j is answered by exactly the boolean ERROR frame', async (bad) => {
        const client = await connect();
        const reply = await ask(client, { type: 'GET_EXECUTION_READINESS', payload: { refresh: bad } });
        expect(reply).toEqual({ type: 'ERROR', message: 'GET_EXECUTION_READINESS refresh must be a boolean' });
        expect(refresh).not.toHaveBeenCalled();
      });

      it('an unexpected throw is answered with a fixed message that carries no detail', async () => {
        const client = await connect();
        vi.spyOn(readinessHolder, 'heldReadiness').mockImplementation(() => { throw new Error('boom /secret/path\n    at stack'); });
        const reply = await ask(client, { type: 'GET_EXECUTION_READINESS' });
        expect(reply).toEqual({ type: 'ERROR', message: 'GET_EXECUTION_READINESS failed' });
      });

      it('writes nothing: no file, no activity record, no held-value change, whatever the payload', async () => {
        const client = await connect();
        await hold(NOT_READY);
        await state.flushActivityLog();
        const files = bytes();
        const activity = state.getActivityLog(500).length;
        const held = readinessHolder.heldReadiness();
        const payloads: unknown[] = [
          undefined, {}, { refresh: true }, { refresh: false }, { refresh: 'x' },
          { ready: true, missingCapabilities: [], evaluatedAt: 'x', profile: 'verified-local' },
        ];
        for (const payload of payloads) await ask(client, { type: 'GET_EXECUTION_READINESS', payload });
        await state.flushActivityLog();
        expect(bytes()).toEqual(files);
        expect(state.getActivityLog(500)).toHaveLength(activity);
        expect(readinessHolder.heldReadiness()).toBe(held);
      });
    });
  });

  describe('MCP endpoint (/mcp)', () => {
    async function waitUntil(
      predicate: () => boolean,
      description: string,
      timeoutMs = 1000
    ): Promise<void> {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${description}`);
    }

    it('handles tools/list request', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/mcp`);

      await new Promise<void>((resolve) => {
        ws.on('open', () => resolve());
      });

      // Send MCP request
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      }));

      const response = await new Promise<string>((resolve, reject) => {
        ws.on('message', (data) => resolve(data.toString()));
        setTimeout(() => reject(new Error('Timeout')), 5000);
      });

      const parsed = JSON.parse(response);
      expect(parsed.jsonrpc).toBe('2.0');
      expect(parsed.id).toBe(1);
      expect(parsed.result.tools).toBeDefined();
      expect(Array.isArray(parsed.result.tools)).toBe(true);

      ws.close();
    });

    it('handles tools/call request', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/mcp`);

      await new Promise<void>((resolve) => {
        ws.on('open', () => resolve());
      });

      // Call list_tasks tool
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'moe.list_tasks',
          arguments: {},
        },
      }));

      const response = await new Promise<string>((resolve, reject) => {
        ws.on('message', (data) => resolve(data.toString()));
        setTimeout(() => reject(new Error('Timeout')), 5000);
      });

      const parsed = JSON.parse(response);
      expect(parsed.jsonrpc).toBe('2.0');
      expect(parsed.id).toBe(2);
      expect(parsed.result).toBeDefined();

      // Parse the content
      const content = JSON.parse(parsed.result.content[0].text);
      expect(content.tasks.length).toBe(1);
      expect(content.tasks[0].id).toBe('task-1');

      ws.close();
    });

    it('does not start later batched waiters after the MCP socket closes mid-batch', async () => {
      const workerId = 'worker-batch-close';
      const ws = new WebSocket(`ws://127.0.0.1:${port}/mcp`);

      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve());
        ws.on('error', reject);
      });

      ws.send(JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 'wait',
          method: 'tools/call',
          params: {
            name: 'moe.wait_for_task',
            arguments: { statuses: ['WORKING'], workerId, timeoutMs: 60_000 },
          },
        },
        {
          jsonrpc: '2.0',
          id: 'chat',
          method: 'tools/call',
          params: {
            name: 'moe.chat_wait',
            arguments: { workerId, timeoutMs: 60_000 },
          },
        },
      ]));

      await waitUntil(() => activeWaiters.has(workerId), 'wait_for_task waiter registration');

      const closed = new Promise<void>((resolve) => {
        ws.on('close', () => resolve());
      });
      ws.close();
      await closed;

      await waitUntil(() => !activeWaiters.has(workerId), 'wait_for_task disconnect cleanup');
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(activeWaiters.has(workerId)).toBe(false);
      expect(activeChatWaiters.has(workerId)).toBe(false);
    });

    it('tracks worker IDs from batched tools/call requests for disconnect cleanup', async () => {
      const waitResolve = vi.fn();
      const waitUnsubscribe = vi.fn();
      const waitTimer = setTimeout(() => {}, 60_000);
      activeWaiters.set('worker-batch-wait', {
        resolve: waitResolve,
        unsubscribe: waitUnsubscribe,
        timer: waitTimer,
      });

      const chatResolve = vi.fn();
      const chatUnsubscribe = vi.fn();
      const chatTimer = setTimeout(() => {}, 60_000);
      activeChatWaiters.set('worker-batch-chat', {
        resolve: chatResolve,
        unsubscribe: chatUnsubscribe,
        timer: chatTimer,
        channels: null,
      });

      const fakeWs = {} as WebSocket;
      const internals = wsServer as unknown as {
        trackMcpWorker(ws: WebSocket, request: unknown): void;
        registerMcpWaiter(ws: WebSocket, toolName: string, workerId: string): void;
        cleanupMcpWorkers(ws: WebSocket): Promise<void>;
        mcpWorkerMap: Map<WebSocket, Set<string>>;
      };

      internals.trackMcpWorker(fakeWs, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'moe.wait_for_task', arguments: { workerId: 'worker-batch-wait' } },
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'moe.chat_wait', arguments: { workerId: 'worker-batch-chat' } },
        },
      ]);

      expect(internals.mcpWorkerMap.get(fakeWs)).toEqual(new Set(['worker-batch-wait', 'worker-batch-chat']));
      // Publishing the waiters, rather than merely parsing the batch, owns them.
      internals.registerMcpWaiter(fakeWs, 'moe.wait_for_task', 'worker-batch-wait');
      internals.registerMcpWaiter(fakeWs, 'moe.chat_wait', 'worker-batch-chat');

      await internals.cleanupMcpWorkers(fakeWs);

      expect(activeWaiters.has('worker-batch-wait')).toBe(false);
      expect(waitUnsubscribe).toHaveBeenCalledTimes(1);
      expect(waitResolve).toHaveBeenCalledWith({ hasNext: false, cancelled: true });
      expect(activeChatWaiters.has('worker-batch-chat')).toBe(false);
      expect(chatUnsubscribe).toHaveBeenCalledTimes(1);
      expect(chatResolve).toHaveBeenCalledWith({ hasMessage: false, cancelled: true });
    });
  });

  describe('Error handling', () => {
    it('allows repeated close calls without throwing', async () => {
      await wsServer.close();
      await expect(wsServer.close()).resolves.toBeUndefined();
    });

    it('survives rapid client connect/disconnect cycles', async () => {
      // Simulate multiple rapid connections and disconnections
      // This exercises the error handlers for abrupt disconnects
      for (let i = 0; i < 3; i++) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        await new Promise<void>((resolve) => {
          ws.on('open', () => resolve());
          ws.on('error', () => resolve()); // Ignore connection errors
        });
        ws.close();
        await new Promise((r) => setTimeout(r, 50));
      }

      // Server should still work after rapid disconnects
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const message = await new Promise<string>((resolve, reject) => {
        ws.on('message', (data) => resolve(data.toString()));
        ws.on('error', reject);
        setTimeout(() => reject(new Error('Timeout')), 5000);
      });

      const parsed = JSON.parse(message);
      expect(parsed.type).toBe('STATE_SNAPSHOT');
      ws.close();
    });

    it('handles invalid JSON gracefully', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const messages: string[] = [];
      let waiting: ((msg: string) => void) | null = null;

      ws.on('message', (data) => {
        const msg = data.toString();
        if (waiting) {
          const resolve = waiting;
          waiting = null;
          resolve(msg);
        } else {
          messages.push(msg);
        }
      });

      await new Promise<void>((resolve) => ws.on('open', () => resolve()));

      function nextMessage(timeoutMs = 5000): Promise<string> {
        if (messages.length > 0) return Promise.resolve(messages.shift()!);
        return new Promise<string>((resolve, reject) => {
          waiting = resolve;
          setTimeout(() => { waiting = null; reject(new Error('Timeout')); }, timeoutMs);
        });
      }

      // Skip initial STATE_SNAPSHOT
      await nextMessage();

      // Send invalid JSON - should not crash server
      ws.send('not valid json');

      // Server responds with ERROR for invalid JSON, then we send PING
      // Consume the ERROR response first
      const errorMsg = await nextMessage();
      const errorParsed = JSON.parse(errorMsg);
      expect(errorParsed.type).toBe('ERROR');

      // Server should still respond to valid messages
      ws.send(JSON.stringify({ type: 'PING' }));

      const response = await nextMessage();

      const parsed = JSON.parse(response);
      expect(parsed.type).toBe('PONG');

      ws.close();
    });
  });
});
