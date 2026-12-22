import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StateManager } from '../state/StateManager.js';
import { enterGovernanceTool } from './enterGovernance.js';
import { chatWaitTool } from './chatWait.js';
import { MoeError } from '../util/errors.js';
import type { Project, Epic, Worker, TeamRole } from '../types/schema.js';

describe('moe.enter_governance', () => {
  let testDir: string;
  let moePath: string;
  let state: StateManager;

  function setupMoe() {
    fs.mkdirSync(moePath, { recursive: true });
    for (const sub of ['epics', 'tasks', 'workers', 'proposals', 'channels', 'messages', 'teams']) {
      fs.mkdirSync(path.join(moePath, sub));
    }
    const project: Partial<Project> = {
      id: 'proj-test', schemaVersion: 6, name: 'Test', rootPath: testDir,
      globalRails: { techStack: [], forbiddenPatterns: [], requiredPatterns: [], formatting: '', testing: '', customRules: [] },
      settings: {
        approvalMode: 'TURBO', speedModeDelayMs: 2000, autoCreateBranch: false,
        branchPattern: '', commitPattern: '', agentCommand: 'claude', enableAgentTeams: false,
      },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'project.json'), JSON.stringify(project, null, 2));
  }

  function writeEpic(): Epic {
    const epic: Epic = {
      id: 'epic-1', projectId: 'proj-test', title: 'E', description: '', architectureNotes: '',
      epicRails: [], status: 'ACTIVE', order: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(moePath, 'epics', 'epic-1.json'), JSON.stringify(epic, null, 2));
    return epic;
  }

  function writeWorker(overrides: Partial<Worker> = {}): Worker {
    const now = new Date().toISOString();
    const worker: Worker = {
      id: 'governor-1', type: 'CLAUDE', projectId: 'proj-test', epicId: 'epic-1',
      currentTaskId: null, status: 'IDLE', branch: '', modifiedFiles: [],
      startedAt: now, lastActivityAt: now, lastError: null, errorCount: 0, teamId: null,
      ...overrides,
    };
    fs.writeFileSync(path.join(moePath, 'workers', worker.id + '.json'), JSON.stringify(worker, null, 2));
    return worker;
  }

  /** Push a live record past the 120s presence window so the purge evicts it. */
  function ageWorker(workerId: string): void {
    const worker = state.getWorker(workerId)!;
    state.workers.set(workerId, {
      ...worker,
      lastActivityAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
  }

  async function bindWorkerToTeamRole(workerId: string, role: TeamRole): Promise<void> {
    const team = await state.createTeam({ name: `${role}s`, role });
    await state.addTeamMember(team.id, workerId);
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-enter-gov-'));
    moePath = path.join(testDir, '.moe');
    setupMoe();
    writeEpic();
    state = new StateManager({ projectPath: testDir });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('throws notFound for unknown workerId', async () => {
    await state.load();
    const tool = enterGovernanceTool(state);
    await expect(tool.handler({ workerId: 'ghost' }, state))
      .rejects.toThrow(/not found|NOT_FOUND/i);
  });

  it('re-enters governance after a daemon restart purged the worker record', async () => {
    // The regression: purgeAllWorkers runs on every daemon (re)start. It
    // deletes every worker record and empties team memberIds, tombstoning each
    // evicted id on the team. A governor session that outlives the restart then
    // could not get back in — enter_governance threw WORKER_NOT_FOUND, and it
    // is the only entry point the governor wrapper calls.
    writeWorker({ id: 'governor-1', status: 'GOVERNING', currentTaskId: null });
    await state.load();
    await bindWorkerToTeamRole('governor-1', 'governor');
    const teamId = state.getTeamForWorker('governor-1')!.id;
    // Age the record AFTER binding — addTeamMember refreshes lastActivityAt.
    // The purge keeps a registration still heartbeating inside the presence
    // window, so only a governor quiet past it is actually evicted: a seat
    // parked in a long chat_wait with no heartbeat sidecar, or one caught by
    // deregister / the DEAD prune.
    ageWorker('governor-1');

    await state.purgeAllWorkers();
    expect(state.getWorker('governor-1')).toBeNull();
    expect(state.getTeam(teamId)!.memberIds).toEqual([]);
    expect(state.getTeam(teamId)!.formerMemberIds).toContain('governor-1');

    const tool = enterGovernanceTool(state);
    const result = await tool.handler({ workerId: 'governor-1' }, state) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.status).toBe('GOVERNING');
    expect(state.getWorker('governor-1')!.status).toBe('GOVERNING');
    // Durable membership is restored, not left as a solo, so the role gate
    // still passes on the next re-entry.
    expect(state.getTeam(teamId)!.memberIds).toContain('governor-1');
    expect(state.getWorker('governor-1')!.teamId).toBe(teamId);
  });

  it('still refuses a purged NON-governor record', async () => {
    // The tombstone must not become a way in for the wrong role: an architect
    // evicted by the same purge is refused exactly as a live one is.
    writeWorker({ id: 'architect-1', status: 'IDLE' });
    await state.load();
    await bindWorkerToTeamRole('architect-1', 'architect');
    ageWorker('architect-1');
    await state.purgeAllWorkers();

    const tool = enterGovernanceTool(state);
    await expect(tool.handler({ workerId: 'architect-1' }, state))
      .rejects.toThrow(/governor-only|NOT_ALLOWED/i);
    // No record may be conjured for a role that cannot govern.
    expect(state.getWorker('architect-1')).toBeNull();
  });

  it('rejects architect (or any non-governor worker) with NOT_ALLOWED', async () => {
    writeWorker({ id: 'architect-1', status: 'IDLE' });
    await state.load();
    await bindWorkerToTeamRole('architect-1', 'architect');

    const tool = enterGovernanceTool(state);
    await expect(tool.handler({ workerId: 'architect-1' }, state))
      .rejects.toThrow(/governor-only|NOT_ALLOWED/i);
    // Worker status should NOT have been mutated.
    expect(state.getWorker('architect-1')!.status).toBe('IDLE');
  });

  it('rejects a worker without any team (defensive)', async () => {
    writeWorker({ id: 'orphan-1', status: 'IDLE', teamId: null });
    await state.load();

    const tool = enterGovernanceTool(state);
    await expect(tool.handler({ workerId: 'orphan-1' }, state))
      .rejects.toThrow(/governor-only|NOT_ALLOWED/i);
  });

  // -----------------------------------------------------------------------
  // 2026-09-12: the gate read `team.role` directly, so on the role-less
  // project team the launcher registers every seat into it refused a GENUINE
  // governor — and the refusal text then told it to go join a governor team,
  // which is the workaround for that bug. The role now resolves through
  // util/workerRole. Not a widening: join_team is unauthenticated, so any seat
  // could already grant itself the governor role with one call. These three
  // cases exist to prove the refusal itself did not move.
  // -----------------------------------------------------------------------
  async function bindWorkerToRolelessTeam(workerId: string): Promise<void> {
    const team = await state.createTeam({ name: 'moe-next' });
    expect(team.role).toBeFalsy(); // the launcher's team shape: no role at all
    await state.addTeamMember(team.id, workerId);
  }

  it('lets a governor-prefixed seat on a ROLE-LESS team enter', async () => {
    writeWorker({ id: 'governor-1', status: 'IDLE', currentTaskId: null });
    await state.load();
    await bindWorkerToRolelessTeam('governor-1');

    const tool = enterGovernanceTool(state);
    const result = await tool.handler({ workerId: 'governor-1' }, state) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.status).toBe('GOVERNING');
    expect(state.getWorker('governor-1')!.status).toBe('GOVERNING');
  });

  it('still refuses a worker-prefixed seat on a ROLE-LESS team, writing nothing', async () => {
    writeWorker({ id: 'worker-1', status: 'IDLE', currentTaskId: 'task-held' });
    await state.load();
    await bindWorkerToRolelessTeam('worker-1');
    const general = vi.spyOn(state, 'postToGeneral');
    const role = vi.spyOn(state, 'postToRoleChannel');

    const tool = enterGovernanceTool(state);
    const err = await tool.handler({ workerId: 'worker-1' }, state).catch((e: unknown) => e);

    // Same helper, same code, same message as before the conversion.
    expect(err).toBeInstanceOf(MoeError);
    expect((err as MoeError).codeName).toBe('NOT_ALLOWED');
    expect((err as MoeError).message).toContain('enter_governance is governor-only');
    // Asserted on STATE, not only on the throw: a refused caller must leave no
    // governance behind — no status flip, no released task, no broadcast.
    expect(state.getWorker('worker-1')!.status).toBe('IDLE');
    expect(state.getWorker('worker-1')!.currentTaskId).toBe('task-held');
    expect(general).not.toHaveBeenCalled();
    expect(role).not.toHaveBeenCalled();
  });

  it('lets an explicitly roled team beat the id prefix at the gate', async () => {
    // The operator's join_team still decides: a governor-NAMED seat the
    // operator put on a worker team does not govern.
    writeWorker({ id: 'governor-onworkerteam', status: 'IDLE' });
    await state.load();
    await bindWorkerToTeamRole('governor-onworkerteam', 'worker');

    const tool = enterGovernanceTool(state);
    await expect(tool.handler({ workerId: 'governor-onworkerteam' }, state))
      .rejects.toThrow(/governor-only|NOT_ALLOWED/i);
    expect(state.getWorker('governor-onworkerteam')!.status).toBe('IDLE');
  });

  it('gives a Codex governor only oversight traffic and routed requests from other channels', async () => {
    const governor = writeWorker({ type: 'CODEX' });
    const peer = writeWorker({ id: 'worker-1' });
    await state.load();
    await bindWorkerToTeamRole('governor-1', 'governor');

    // All five channels remain discoverable for follow-up reads.
    const channelByName = (name: string) =>
      state.getChannels().find((c) => c.name === name)!;
    const wrk = channelByName('workers');
    const qa = channelByName('qa');
    const gov = channelByName('governors');

    const tool = enterGovernanceTool(state);
    const result = await tool.handler({ workerId: 'governor-1' }, state) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.status).toBe('GOVERNING');
    expect(state.getWorker('governor-1')!.status).toBe('GOVERNING');
    expect(state.getWorker('governor-1')!.currentTaskId).toBeNull();

    const channelEntries = result.channels as { id: string; name: string }[];
    const names = channelEntries.map((c) => c.name).sort();
    expect(names).toEqual(['architects', 'general', 'governors', 'qa', 'workers']);

    const next = result.nextAction as { tool: string; args: Record<string, unknown> };
    expect(next.tool).toBe('moe.chat_wait');
    expect(next.args.workerId).toBe('governor-1');
    expect(next.args).toMatchObject({ channels: [gov.id], timeoutMs: 600_000 });
    const send = (channel: string, content: string) =>
      state.sendMessage({ channel, sender: peer.id, content });
    await send(wrk.id, 'Normal worker discussion');
    await send(channelByName('general').id, 'Routine update');
    const { message: alert } = await send(gov.id, 'A task needs attention');
    const { message: group } = await send(qa.id, '@governors please review');
    const { message: direct } = await send(wrk.id, '@governor-1 I need a decision');
    const poll = await chatWaitTool(state).handler({ ...next.args, timeoutMs: 1000 }, state) as {
      messages: Array<{ id: string; sender: string }>;
    };
    expect(poll.messages.filter(m => m.sender === peer.id).map(m => m.id).sort())
      .toEqual([alert.id, group.id, direct.id].sort());
    expect(state.getWorker(governor.id)).toMatchObject({ type: 'CODEX', status: 'GOVERNING', currentTaskId: null });
  });

  it('succeeds even when no role channels exist (empty channel list)', async () => {
    writeWorker({ id: 'governor-1' });
    await state.load();
    await bindWorkerToTeamRole('governor-1', 'governor');

    // load() self-heals the canonical channels; drop them to recreate the
    // degraded "no channels" scenario this test guards.
    for (const ch of state.getChannels()) {
      await state.deleteChannel(ch.id);
    }

    const tool = enterGovernanceTool(state);
    const result = await tool.handler({ workerId: 'governor-1' }, state) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect((result.channels as unknown[]).length).toBe(0);
    expect(result.nextAction).toMatchObject({ args: { channels: [] } });
    expect(state.getWorker('governor-1')!.status).toBe('GOVERNING');
  });

  it('rejects missing workerId', async () => {
    await state.load();
    const tool = enterGovernanceTool(state);
    await expect(tool.handler({}, state)).rejects.toThrow(/workerId/);
  });
});
