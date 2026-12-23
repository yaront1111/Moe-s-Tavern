// =============================================================================
// WebSocketServer - plugin + MCP proxy connections
// =============================================================================

import { carriedBlockQuestion, parkedHoldOwner } from '../state/dependencyUnblock.js';
import { deliveryProjection, type TaskDelivery } from '../state/deliveryProjection.js';
import type { Task, TaskStatus } from '../types/schema.js';
import { VALID_TRANSITIONS } from '../tools/setTaskStatus.js';
import { WebSocketServer as WSS, WebSocket } from 'ws';
import type { IncomingMessage, Server as HttpServer } from 'http';
import type { StateManager, StateChangeEvent } from '../state/StateManager.js';
import { MAX_COMMENTS_PER_TASK } from '../state/StateManager.js';
import type { McpAdapter } from './McpAdapter.js';
import { logger } from '../util/logger.js';
import { generateId } from '../util/ids.js';
import { activeWaiters } from '../tools/waitForTask.js';
import { activeChatWaiters } from '../tools/chatWait.js';
import { activeResourceWaiters } from '../tools/waitForResource.js';
import { MAX_TASK_COMMENT_LENGTH } from '../tools/addComment.js';
import { readExecutionReadiness, type ExecutionReadinessPayload } from '../tools/getExecutionReadiness.js';
import { releaseTaskTool } from '../tools/releaseTask.js';
import { readManifest } from '../tools/toolbox.js';
import { applyEpicUpdate } from '../tools/updateEpic.js';
import { deregisterWorkerTool } from '../tools/deregisterWorker.js';
import { dropBlockedResourceQueueEntry } from '../state/workerLifecycle.js';
import {
  ACTIVITY_LOG_DEFAULT_MAX_PAYLOAD_CHARS,
  normalizeActivityLogParams,
  queryActivityLog,
} from '../tools/getActivityLog.js';
import {
  computeDashboardAggregate,
  filterTasksForMetrics,
} from '../util/metrics.js';
import { buildReopenClearingUpdates } from '../util/reopen.js';
import { invalidInput, MoeError, MoeErrorCode } from '../util/errors.js';
import { text, type ToolboxManifest } from '../toolbox/manifest.js';
import { assertToolTrusted, readToolboxTrust } from '../toolbox/trust.js';
import { decodeClientHello, type CapabilityAgreement } from './clientCapabilities.js';
import { applyAccountMessage, type AccountMessageType } from './accountMessages.js';
import { Excellence, type ExcellenceUsage } from './excellence.js';
import { authenticateRunner, type RunnerIdentity } from './runnerChannel.js';

/**
 * The ONLY error-context keys allowed to cross the /ws boundary. A MoeError's
 * `context` is free-form debugging data (field/reason/paths/projectRoot/...),
 * so it must never be spread into a client frame — this allowlist reads at most
 * these two revision numbers and drops everything else.
 */
const ERROR_CONTEXT_ALLOWLIST = ['expectedPlanRevision', 'currentPlanRevision'] as const;

/** Pick the allowlisted, finite-number revision details out of an error context. */
function allowlistedErrorContext(context: Record<string, unknown> | undefined): Record<string, number> {
  const picked: Record<string, number> = {};
  if (!context) return picked;
  for (const key of ERROR_CONTEXT_ALLOWLIST) {
    const value = context[key];
    if (typeof value === 'number' && Number.isFinite(value)) picked[key] = value;
  }
  return picked;
}

// Identity / lifecycle fields a /ws plugin client must never set directly via
// UPDATE_TASK. The daemon owns these; legit board edits only ever touch
// status / order / title / description / definitionOfDone / priority. Stripping
// these closes the "unauthenticated client overwrites completedAt / metrics /
// reopenCount / step state" hole.
const UPDATE_TASK_DENYLIST: ReadonlySet<string> = new Set([
  'delivery', // Derived serving evidence, never a plugin-writable task field.
  'id',
  'createdAt',
  'updatedAt',
  'completedAt',
  'reviewStartedAt',
  'reviewCompletedAt',
  'planSubmittedAt',
  'planApprovedAt',
  'workStartedAt',
  'metrics',
  'reopenCount',
  'reopenedAt',
  'stepsCompleted',
  // Only complete_step may link progress to a strict attempt entry.
  'stepCompletionSources',
  'contextFetchedBy',
  'priorHandoffs',
  'rejectionHistory',
  'rejectionDetails',
  'priorAttempt',
  'pendingPlanCritique',
  'planCritiqueResult',
  'budget',
  // Assignment is owned by the claim/release lifecycle (moe.claim_next_task /
  // release paths). A board client must not set or carry it — a full-task
  // payload echoing the old owner across a WORKING→REVIEW drag would defeat
  // updateTask's clear-worker-on-status-change invariant.
  'assignedWorkerId',
  // Block bookkeeping is owned by report_blocked / the resource grant path /
  // the BLOCKED-transition handling below — a client-supplied blockedResourceId
  // could fake a resource wait and exempt the task from the blocked-timeout park.
  'blockedReason',
  'blockedResourceId',
  'blockedOnTaskIds',
  'blockedFromStatus',
  'blockedAt',
  // finalize_attempt owns retries; board echoes must not restore, clear or forge them.
  'landingRetry',
  // Dependency declarations are owned by create_task / moe.set_task_dependencies
  // — a full-task board echo carrying a stale array must not clobber a newer
  // set_task_dependencies edit.
  'dependsOn',
  // Commit ledger + attribution evidence are owned by moe.record_commit /
  // moe.declare_files / complete_task / qa_approve. A full-task board echo
  // must not clobber them — a wiped ledger reads as "never committed".
  'commits',
  'declaredFiles',
  'touchedFiles',
  'inferredPaths',
  'unattributedPaths',
  'lastCommitOutcome',
  'filesModified',
  'verification',
  'reviewSummary',
  'completionSummary',
  // The delivery-evidence label is owned by qa_approve: a board client must not
  // forge `verifiedDelivery: true` or wipe the label an attested DONE rests on.
  'deliveryEvidence',
  // The check a DONE task owes is snapshotted by qa_approve: a board client must
  // not forge or wipe it to release or withhold the task's dependents.
  'requiredCheckAtDone',
  // Plan-revision bookkeeping. `planRevision` is DERIVED by the daemon inside
  // taskStore.updateTask from what a write actually changes, and
  // `expectedPlanRevision` is COMMAND METADATA (the revision the approver
  // reviewed) that travels beside taskId/updates — neither is ever a writable
  // task field. Stripping both closes the forgery hole where a client stamps a
  // fake revision onto the row, or smuggles its own approval token through
  // `updates` to dodge the compare-and-swap.
  'planRevision',
  'expectedPlanRevision',
  // Configuration identity, captured by taskStore.updateTask in the
  // PLAN_SUBMITTED write only: a board echo must not forge, reset or wipe it.
  'executionPolicySnapshot',
  // The reviewed revision a checked approval stamped, written only by
  // approveTask's PLAN_APPROVED write: a board echo must not forge, null or erase it.
  'approvedPlanRevision',
  // Daemon-owned plan-reuse state, written only by taskStore.updateTask (submit_plan's basis, the
  // PLANNING-entry stamp and the daemonOwned reuse record), so a board echo must not forge or wipe it.
  'planSourceBasis', 'planningEntry', 'planReuse',
]);

export type PluginMessage =
  | { type: 'PING' }
  | { type: 'CLIENT_HELLO'; payload?: unknown }
  // ifBoardVersion: the boardVersion of the plugin's last STATE_SNAPSHOT; an unchanged
  // board answers without tasks and epics (the bulk of the payload).
  | { type: 'GET_STATE'; payload?: { ifBoardVersion?: number } }
  | { type: 'GET_ACTIVITY_LOG'; payload?: { limit?: number; offset?: number; maxPayloadChars?: number } }
  | { type: 'CREATE_TASK'; payload: Record<string, unknown> }
  // expectedPlanRevision is the optional plan-approval compare-and-swap token.
  // It sits BESIDE taskId/updates as command metadata — never inside `updates`,
  // which is task-field territory and is denylist-stripped.
  | { type: 'UPDATE_TASK'; payload: { taskId: string; updates: Record<string, unknown>; expectedPlanRevision?: unknown } }
  | { type: 'DELETE_TASK'; payload: { taskId: string } }
  | { type: 'CREATE_EPIC'; payload: Record<string, unknown> }
  | { type: 'UPDATE_EPIC'; payload: { epicId: string; updates: Record<string, unknown> } }
  | { type: 'DELETE_EPIC'; payload: { epicId: string } }
  | { type: 'REORDER_TASK'; payload: { taskId: string; beforeId: string | null; afterId: string | null } }
  | { type: 'APPROVE_TASK'; payload: { taskId: string; expectedPlanRevision?: unknown } }
  | { type: 'RELEASE_TASK'; payload: { taskId: string; reason?: string; force?: boolean } }
  | { type: 'DEREGISTER_WORKER'; payload: { workerId: string; reason?: string } }
  | { type: 'REJECT_TASK'; payload: { taskId: string; reason: string } }
  | { type: 'REOPEN_TASK'; payload: { taskId: string; reason: string } }
  | { type: 'APPROVE_PROPOSAL'; payload: { proposalId: string } }
  | { type: 'REJECT_PROPOSAL'; payload: { proposalId: string } }
  | { type: 'UPDATE_SETTINGS'; payload: Record<string, unknown> }
  | { type: 'CREATE_TEAM'; payload: { name: string; role: string; maxSize?: number } }
  | { type: 'UPDATE_TEAM'; payload: { teamId: string; updates: Record<string, unknown> } }
  | { type: 'DELETE_TEAM'; payload: { teamId: string } }
  | { type: 'ADD_TEAM_MEMBER'; payload: { teamId: string; workerId: string } }
  | { type: 'REMOVE_TEAM_MEMBER'; payload: { teamId: string; workerId: string } }
  | { type: 'ARCHIVE_DONE_TASKS'; payload?: { epicId?: string } }
  | { type: 'ADD_TASK_COMMENT'; payload: { taskId: string; content: string; author?: string } }
  | { type: 'GET_CHANNELS' }
  | { type: 'GET_METRICS'; payload?: { epicId?: string; sinceIso?: string } }
  // /ws operator control only. EXCELLENCE_STATUS goes only to the requester: payload
  // {role:'excellence', revision, status: stopped|running|exhausted, budget:
  // {maxBatches,batchesUsed,maxModelCalls:0}, report, unavailable}. Use the last
  // revision for a change; stale/replayed requests only return current status.
  // requestId correlates replies, not changes. Echo it in the status payload or on ERROR.
  // Only tagged status requests include inventory (null if unavailable).
  | { type: 'EXCELLENCE'; payload: { requestId?: string } & (
      { action: 'status' } | { action: 'stop'; ifRevision: string }
      | { action: 'start' | 'restart'; ifRevision: string; maxBatches?: number; invocationIds?: string[]; usage?: ExcellenceUsage }) }
  | { type: 'GET_EXECUTION_READINESS'; payload?: { refresh?: boolean } }
  | {
      type: 'AGENT_TOOL_EVENT';
      payload: {
        workerId?: string;
        tool?: string;
        args?: unknown;
        result?: unknown;
        durationMs?: number;
      };
    }
  | { type: 'GET_MESSAGES'; payload: { channel: string; limit?: number; sinceId?: string } }
  | { type: 'SEND_MESSAGE'; payload: { channel: string; content: string } }
  | { type: 'GET_PINS'; payload: { channel: string } }
  | { type: 'PIN_MESSAGE'; payload: { channel: string; messageId: string } }
  | { type: 'UNPIN_MESSAGE'; payload: { channel: string; messageId: string } }
  | { type: 'TOGGLE_PIN_DONE'; payload: { channel: string; messageId: string } }
  | { type: AccountMessageType; payload?: Record<string, unknown> }
  | { type: 'GET_DECISIONS' }
  | { type: 'APPROVE_DECISION'; payload: { decisionId: string } }
  | { type: 'REJECT_DECISION'; payload: { decisionId: string } };

/** Current grants for the declared identities, not installed bytes or run readiness. */
function manifestGrants(state: StateManager, manifest: ToolboxManifest, projectId: string, rootPath: string) {
  const { project } = state;
  if (project?.id !== projectId || project.rootPath !== rootPath) return null;
  readToolboxTrust(project.settings); // Malformed trust is unavailable even with no manifest.
  return manifest.tools.map(({ id, version, identity }) => {
    let trust: 'approved' | 'disabled' | 'not-approved' = 'approved';
    try {
      assertToolTrusted(project, manifest, id, state);
    } catch (error) {
      if (!(error instanceof MoeError)) throw error;
      if (error.codeName === 'TOOL_DISABLED') trust = 'disabled';
      else if (error.codeName === 'TOOL_NOT_APPROVED') trust = 'not-approved';
      else throw error;
    }
    return { id, version, identity, trust };
  });
}

/** The request path without its query; '' for a URL that does not parse. */
function pathnameOf(url: string): string {
  try {
    return new URL(url, 'http://localhost').pathname;
  } catch {
    return '';
  }
}

/**
 * Origins a WebSocket upgrade may carry. Empty: browsers attach Origin to every
 * WebSocket upgrade and apply no CORS to it, and no Moe client is a browser (the
 * IDE plugins, moe-proxy, the Claude plugin hook and the local runner send none).
 * Add an origin here only for a first-party browser client; there is
 * deliberately no setting or environment knob.
 */
const ALLOWED_WS_ORIGINS: readonly string[] = Object.freeze([]);
/** ws reads Origin for a version-13 handshake and Sec-WebSocket-Origin for version 8; check both. */
const ORIGIN_HEADERS = ['origin', 'sec-websocket-origin'] as const;
const LOGGED_ORIGIN_MAX_CHARS = 120;
/** Bytes a client may leave unread in this process before it is cut off (a few full board snapshots). */
const WS_SEND_BACKLOG_LIMIT_BYTES = 64 * 1024 * 1024;
/** How long close() waits for clients to answer its close frame before it terminates them. */
const CLIENT_CLOSE_GRACE_MS = 1000;

/** True for an absent Origin (undefined) or an allowed one. A present 'null' or '' is refused. */
export function isAllowedUpgradeOrigin(origin: string | undefined): boolean {
  return origin === undefined || ALLOWED_WS_ORIGINS.includes(origin);
}

export class MoeWebSocketServer {
  private wss: WSS;
  private readonly excellence: Excellence;
  private pluginClients = new Set<WebSocket>();
  // Absent = legacy; null = attempted but not yet successfully negotiated.
  private clientCapabilities = new WeakMap<WebSocket, CapabilityAgreement | null>();
  private mcpClients = new Set<WebSocket>();
  private mcpWorkerMap = new Map<WebSocket, Set<string>>();
  // Ownership of parked wait_for_task / chat_wait waiters, keyed by workerId.
  // activeWaiters/activeChatWaiters are keyed globally by workerId, so a
  // short-lived second /mcp connection that reuses a parked id must NOT cancel
  // the live waiter the FIRST connection registered. We record which ws issued
  // the call that (re)registered each waiter and only cancel on disconnect when
  // the closing ws still owns it. Ownership changes only after registration:
  // rejected calls and undispatched batch entries never own a prior waiter.
  private waiterOwners = new Map<string, WebSocket>();
  private chatWaiterOwners = new Map<string, WebSocket>();
  private resourceWaiterOwners = new Map<string, WebSocket>();
  private isClosed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    httpServer: HttpServer,
    private readonly state: StateManager,
    private readonly mcpAdapter: McpAdapter
  ) {
    this.excellence = new Excellence(state);
    // Cap incoming frame size to prevent memory exhaustion from malicious clients.
    // 2MB is generous for state snapshots and MCP tool args; activity log queries are paginated.
    // verifyClient runs inside ws's handleUpgrade, so every 'upgrade' routed here is checked
    // before 'connection'. The 2-argument form is required: ws refuses the 1-argument form with 401.
    this.wss = new WSS({
      server: httpServer,
      maxPayload: 2 * 1024 * 1024,
      verifyClient: (info, done) => this.verifyUpgradeOrigin(info, done),
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    this.wss.on('error', (error) => {
      logger.error({ error }, 'WebSocket server error');
    });
  }

  /** Refuse, with a fixed 403 body that never echoes the origin, any upgrade on any path whose Origin is not allowed. */
  private verifyUpgradeOrigin(
    info: { req: IncomingMessage },
    done: (verified: boolean, code?: number, message?: string) => void,
  ): void {
    // done(true) stays outside the check's try: it runs 'connection' synchronously.
    if (this.upgradeOriginAllowed(info.req)) done(true);
    else done(false, 403, 'Forbidden');
  }

  /** False, after a warn log, for a present Origin outside ALLOWED_WS_ORIGINS or any exception (fail closed). */
  private upgradeOriginAllowed(req: IncomingMessage): boolean {
    try {
      const refused = ORIGIN_HEADERS.flatMap((name) => req.headersDistinct[name] ?? [])
        .find((origin) => !isAllowedUpgradeOrigin(origin));
      if (refused === undefined) return true;
      logger.warn({
        remoteAddress: req.socket?.remoteAddress,
        path: pathnameOf(req.url || '/'),
        origin: refused.slice(0, LOGGED_ORIGIN_MAX_CHARS),
      }, 'Refused WebSocket upgrade: Origin not allowed');
    } catch (error) {
      logger.warn({ error, remoteAddress: req.socket?.remoteAddress }, 'Refused WebSocket upgrade: Origin check failed');
    }
    return false;
  }

  /**
   * Check if the server has been closed.
   */
  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * Safely send a message to a WebSocket client.
   * Checks readyState and handles errors gracefully.
   */
  private safeSend(ws: WebSocket, message: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    // A client that stopped reading (a frozen IDE, a paused debugger) would otherwise
    // keep every further frame queued in this process without bound.
    if (ws.bufferedAmount > WS_SEND_BACKLOG_LIMIT_BYTES) {
      logger.warn({ bufferedAmount: ws.bufferedAmount }, 'WebSocket client is not draining; terminating it');
      try { ws.terminate(); } catch { /* already gone */ }
      return false;
    }
    try {
      ws.send(message);
      return true;
    } catch {
      // Connection likely dropped - client will be cleaned up on close event
      return false;
    }
  }

  /**
   * Execute a state-mutating operation under the StateManager mutex.
   * Prevents races between plugin WS handlers and MCP tool handlers.
   */
  private async withMutex<T>(fn: () => Promise<T>): Promise<T> {
    return this.state.runExclusive(fn);
  }

  /** Called under the state mutex, in the same order as approval admission. */
  private negotiateClient(ws: WebSocket, payload: unknown): void {
    const previous = this.clientCapabilities.get(ws);
    if (previous === undefined) this.clientCapabilities.set(ws, null);
    const agreement = decodeClientHello(payload);
    if (previous && JSON.stringify(previous.negotiatedCapabilities) !== JSON.stringify(agreement.negotiatedCapabilities)) {
      throw new MoeError(MoeErrorCode.NOT_ALLOWED, 'Reconnect to change negotiated capabilities',
        undefined, 'CLIENT_CAPABILITIES_LOCKED');
    }
    this.clientCapabilities.set(ws, agreement);
    this.safeSend(ws, JSON.stringify({ type: 'SERVER_CAPABILITIES', payload: agreement }));
  }

  private assertApprovalCapabilities(ws: WebSocket, token: unknown): void {
    const agreement = this.clientCapabilities.get(ws);
    if (agreement === undefined) return;
    if (!agreement?.negotiatedCapabilities.planRevisions) {
      throw new MoeError(MoeErrorCode.NOT_ALLOWED, 'Plan approval requires negotiated planRevisions support',
        undefined, 'UNSUPPORTED_CLIENT_CAPABILITY');
    }
    if (token === undefined) throw invalidInput('expectedPlanRevision', 'the reviewed revision is required after negotiation');
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    if (this.isClosed) {
      ws.close(1001, 'Server shutting down');
      return;
    }
    const url = req.url || '/';
    if (url.startsWith('/mcp')) {
      this.attachMcpClient(ws);
      return;
    }
    const endpoint = pathnameOf(url);
    if (endpoint === '/runner') {
      // Authenticate before any handler is attached: a refused socket never reaches a tool.
      const runner = authenticateRunner(req, this.state.projectPath);
      if (!runner) {
        logger.warn({ endpoint: 'runner', remoteAddress: req.socket.remoteAddress }, 'Runner channel authentication failed');
        ws.close(1008, 'runner authentication failed');
        return;
      }
      this.attachMcpClient(ws, runner);
      return;
    }

    this.pluginClients.add(ws);
    this.sendStateSnapshot(ws);
    ws.on('message', (data: WebSocket.RawData) => {
      this.handlePluginMessage(ws, data.toString(), endpoint).catch((err) => {
        logger.error({ error: err, endpoint: 'plugin' }, 'Unhandled error in plugin message handler');
      });
    });
    ws.on('close', () => this.pluginClients.delete(ws));
    ws.on('error', (error) => {
      logger.error({ error, endpoint: 'plugin' }, 'Plugin client WebSocket error');
      this.pluginClients.delete(ws);
    });
  }

  broadcast(event: StateChangeEvent): void {
    if (this.isClosed) {
      return;
    }
    const served = event.type === 'TASK_UPDATED'
      ? { ...event, payload: this.servedTask(event.payload) } : event;
    // A board push names the version it brings the client to, so the client's next
    // GET_STATE { ifBoardVersion } is answered without the task list it already holds.
    const versioned = event.type.startsWith('TASK_') || event.type.startsWith('EPIC_')
      ? { ...served, boardVersion: this.state.boardVersion } : served;
    const message = JSON.stringify(versioned);
    // Iterate over a copy to avoid issues if Set is modified during iteration
    const clients = Array.from(this.pluginClients);
    for (const client of clients) {
      this.safeSend(client, message);
    }
  }

  sendStateSnapshot(ws: WebSocket, ifBoardVersion?: number): void {
    this.safeSend(ws, this.snapshotFrame(ifBoardVersion));
  }

  /** The same filtered snapshot to every plugin client (a reload); never the raw, ARCHIVED-inclusive one. */
  broadcastStateSnapshot(): void {
    if (this.isClosed) return;
    this.excellence.syncProject();
    const message = this.snapshotFrame();
    for (const client of Array.from(this.pluginClients)) this.safeSend(client, message);
  }

  /**
   * Every frame carries the board's version. A client that passes the version of its
   * last snapshot gets the payload without tasks and epics when the board has not
   * changed: with a large DONE backlog those are ~99% of the bytes, and the IDE polls.
   */
  private snapshotFrame(ifBoardVersion?: number): string {
    const boardVersion = this.state.boardVersion;
    const snapshot = this.state.getSnapshot();
    const { tasks, epics, ...rest } = snapshot;
    const payload = ifBoardVersion !== undefined && ifBoardVersion === boardVersion ? rest : {
      ...snapshot,
      tasks: tasks.filter(t => t.status !== 'ARCHIVED').map(task => this.servedTask(task)),
      epics: epics.filter(e => e.status !== 'ARCHIVED'),
    };
    return JSON.stringify({ type: 'STATE_SNAPSHOT', payload, boardVersion });
  }

  /** Direct mutation replies must match broadcasts or the sender briefly loses its evidence. */
  private servedTask(task: Task): Task & { delivery?: TaskDelivery } {
    const delivery = deliveryProjection(this.state, task);
    return delivery ? { ...task, delivery } : task;
  }

  private async handlePluginMessage(ws: WebSocket, raw: string, endpoint: string): Promise<void> {
    let message: PluginMessage;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof (parsed as { type?: unknown }).type !== 'string') {
        this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Invalid message envelope' }));
        return;
      }
      message = parsed as PluginMessage;
    } catch {
      this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Invalid JSON' }));
      return;
    }

    try {
      switch (message.type) {
        case 'CLIENT_HELLO':
          await this.withMutex(async () => { this.negotiateClient(ws, message.payload); });
          return;
        case 'PING':
          this.safeSend(ws, JSON.stringify({ type: 'PONG' }));
          return;
        case 'GET_STATE': {
          const want = message.payload?.ifBoardVersion;
          this.sendStateSnapshot(ws, typeof want === 'number' ? want : undefined);
          return;
        }
        case 'GET_ACTIVITY_LOG': {
          const params = normalizeActivityLogParams(message.payload || {});
          // Plugin clients must always get a bounded payload; keep maxPayloadChars=0 as
          // an MCP-only full-content opt-in for backwards compatibility.
          if (params.maxPayloadChars === 0) {
            params.maxPayloadChars = ACTIVITY_LOG_DEFAULT_MAX_PAYLOAD_CHARS;
          }
          const { events } = queryActivityLog(this.state, params);
          this.safeSend(ws, JSON.stringify({ type: 'ACTIVITY_LOG', payload: events }));
          return;
        }
        case 'CREATE_TASK': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const task = await this.withMutex(() => this.state.createTask(message.payload as Record<string, unknown>));
          this.safeSend(ws, JSON.stringify({ type: 'TASK_CREATED', payload: task }));
          return;
        }
        case 'UPDATE_TASK': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          // Read the approval token from the PAYLOAD, never from `updates` — the
          // denylist strips it out of there precisely so a client cannot supply
          // its own compare-and-swap token as if it were a task field.
          const { taskId, updates, expectedPlanRevision: approvalToken } = message.payload;
          if (!taskId || typeof taskId !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          // Strip identity/lifecycle fields the daemon owns — an unauthenticated
          // /ws client must not be able to overwrite completedAt / metrics /
          // reopenCount / step state via a board edit.
          let safeUpdates: Record<string, unknown> = {};
          if (updates && typeof updates === 'object') {
            const dropped: string[] = [];
            for (const [key, value] of Object.entries(updates as Record<string, unknown>)) {
              if (UPDATE_TASK_DENYLIST.has(key)) {
                dropped.push(key);
                continue;
              }
              safeUpdates[key] = value;
            }
            if (dropped.length > 0) {
              logger.debug({ taskId, dropped }, 'UPDATE_TASK: stripped daemon-owned fields from plugin updates');
            }
          }
          // Validation + update inside mutex to prevent TOCTOU race
          // Set when this edit takes the task OUT of BLOCKED, so the activity
          // event is TASK_UNBLOCKED rather than a generic TASK_UPDATED that
          // names neither the transition nor an actor. Declared at the mutex
          // callback's scope because the update call that consumes it is here.
          let unblockedFromBoard = false;
          // The task as it was before that edit (the write nulls blockedResourceId): an unblock drops
          // the task's queue entry on the resource it was blocked on, as set_task_status does.
          let blockedBefore: Task | undefined;
          const task = await this.withMutex(async () => {
            if ('status' in safeUpdates) {
              const existing = this.state.getTask(taskId);
              if (existing) {
                // VALID_TRANSITIONS is moe.set_task_status's own table
                // (src/tools/setTaskStatus.ts), so the board cannot drift from it.
                // newStatus is an unvalidated client string: the table lookup
                // below refuses anything it does not list.
                const newStatus = safeUpdates.status as TaskStatus;
                if (newStatus !== existing.status) {
                  const allowed = VALID_TRANSITIONS[existing.status];
                  if (!allowed || !allowed.includes(newStatus)) {
                    throw new Error(`Cannot move task from ${existing.status} to ${newStatus}. Allowed: ${allowed?.join(', ') || 'none'}`);
                  }
                  // BLOCKED is a parking state: judge exits against the status
                  // the task was blocked FROM (a two-hop BLOCKED hop must not
                  // launder past the direct transition's gates), clear the
                  // block bookkeeping, and keep only a genuine parked hold
                  // when returning to that same status (parkedHoldOwner, as
                  // set_task_status and both auto-unblocks do).
                  if (existing.status === 'BLOCKED') {
                    const effectiveFrom = existing.blockedFromStatus ?? 'WORKING';
                    const carriedQuestion = carriedBlockQuestion(this.state, existing);
                    if (newStatus !== effectiveFrom && newStatus !== 'ARCHIVED'
                      && !(VALID_TRANSITIONS[effectiveFrom] ?? []).includes(newStatus)) {
                      throw new Error(`Cannot move task from BLOCKED to ${newStatus}: it was blocked from ${effectiveFrom} and ${effectiveFrom} -> ${newStatus} is not legal. Un-block to ${effectiveFrom} first.`);
                    }
                    safeUpdates = {
                      ...safeUpdates,
                      // Archive the prose before clearing it, exactly as
                      // setTaskStatus does. Nulling blockedReason outright
                      // destroyed the only record of WHY the task was parked,
                      // so a seat that claimed the row next saw a clean
                      // PLANNING card and could not tell a resolved block from
                      // an erased one. Measured 2026-09-11: one row was dragged
                      // out of BLOCKED twice while its PRODUCT_DECISION_REQUIRED
                      // question was still unanswered, and the architect
                      // correctly re-blocked it three times because the board
                      // left it no way to see that nothing had been decided.
                      ...(existing.blockedReason ? { priorBlockedReason: existing.blockedReason } : {}),
                      // A block with no pending lease and no unmet prerequisite
                      // had nothing that would ever clear it — it was a
                      // question. Carry it forward as a plan input so the next
                      // claimer is handed the open question instead of a clean
                      // card, rather than relying on a human to notice.
                      // A reason the client supplied wins: it has spoken.
                      ...(carriedQuestion && !safeUpdates.reopenReason
                        ? { reopenReason: carriedQuestion }
                        : {}),
                      blockedReason: null,
                      blockedResourceId: null,
                      blockedOnTaskIds: null,
                      blockedFromStatus: null,
                      blockedAt: null,
                      ...(newStatus === effectiveFrom ? { assignedWorkerId: parkedHoldOwner(this.state, existing) } : {}),
                    };
                    unblockedFromBoard = true;
                    blockedBefore = existing;
                  }
                  // Mirrors set_task_status: a human putting a row parked for
                  // human review back into REVIEW IS that review. Left set, the
                  // flag fences the row out of every QA claim while the board
                  // shows a normal REVIEW card. Reachable on /ws by BACKLOG -> REVIEW
                  // and BLOCKED -> REVIEW; reopening moves clear it below.
                  if (newStatus === 'REVIEW' && existing.needsHumanReview === true) {
                    safeUpdates = { ...safeUpdates, needsHumanReview: false };
                  }
                  // Entering BLOCKED from the board parks the task in place:
                  // record the restore target and keep the assignee.
                  if (newStatus === 'BLOCKED') {
                    safeUpdates = {
                      ...safeUpdates,
                      blockedFromStatus: existing.status,
                      blockedAt: new Date().toISOString(),
                      assignedWorkerId: existing.assignedWorkerId,
                    };
                  }
                  const columnLimits = this.state.project?.settings?.columnLimits;
                  if (columnLimits && typeof columnLimits[newStatus] === 'number') {
                    const limit = columnLimits[newStatus];
                    // Exclude ARCHIVED tasks from WIP counts — they're not in flight.
                    const currentCount = Array.from(this.state.tasks.values()).filter(t => t.status === newStatus && t.status !== 'ARCHIVED').length;
                    if (currentCount >= limit) {
                      throw new Error(`Column ${newStatus} is at its WIP limit of ${limit}`);
                    }
                  }
                  // Plan-approval route (e.g. JetBrains drag of an
                  // AWAITING_APPROVAL card into the Working column): this is a
                  // real plan approval, not a bare status flip. Delegate to the
                  // SAME state.approveTask the board's APPROVE_TASK button uses so
                  // it stamps planApprovedAt and records PLAN_APPROVED — a raw
                  // updateTask would silently lose both. A board drag is a human
                  // action, equivalent to clicking Approve. The required
                  // compare-and-swap token rides along so a drag of a card that
                  // was re-planned since it was rendered is refused here too,
                  // and a drag that omits it is refused (CQ-F MODIFY_RAIL
                  // prop-5e7763ed deleted revision-less approval) — we are
                  // already inside withMutex, so the comparison is serialized
                  // with the write. The rest of safeUpdates is still
                  // deliberately ignored on this route.
                  if (existing.status === 'AWAITING_APPROVAL' && newStatus === 'WORKING') {
                    this.assertApprovalCapabilities(ws, approvalToken);
                    return this.state.approveTask(taskId, approvalToken);
                  }
                  // Reopen route (e.g. JetBrains drag DONE/REVIEW → WORKING):
                  // invalidate the prior completion via the SAME shared helper
                  // every other reopen path uses, so a reopened task carries no
                  // stale done-signals and can't be vacuously re-completed with
                  // every step still COMPLETED. The denylist above already
                  // stripped these fields from the client payload, so we own them.
                  // Judged against blockedFromStatus for BLOCKED tasks so a
                  // blocked REVIEW dragged to Working still gets its reopen
                  // accounting (mirrors setTaskStatus's effectiveFrom).
                  const reopenFrom = existing.status === 'BLOCKED'
                    ? (existing.blockedFromStatus ?? 'WORKING')
                    : existing.status;
                  const isReopening =
                    (reopenFrom === 'REVIEW' || reopenFrom === 'DONE' || reopenFrom === 'ARCHIVED') &&
                    (newStatus === 'WORKING' || newStatus === 'BACKLOG' || newStatus === 'PLANNING');
                  if (isReopening) {
                    // Record this as a TASK_REOPENED activity event (not a generic
                    // TASK_UPDATED) and stamp a reopenReason, mirroring every other
                    // reopen path. We deliberately do NOT call state.reopenTask:
                    // that helper forces the target to BACKLOG and rejects ARCHIVED,
                    // whereas a board drag keeps the dragged column
                    // (WORKING/BACKLOG/PLANNING) and supports ARCHIVED reopens.
                    const providedReason = safeUpdates.reopenReason;
                    safeUpdates = {
                      ...safeUpdates,
                      ...buildReopenClearingUpdates(existing),
                      reopenCount: existing.reopenCount + 1,
                      reopenReason:
                        typeof providedReason === 'string' && providedReason.trim().length > 0
                          ? providedReason
                          : 'Reopened from board',
                    };
                    const reopened = await this.state.updateTask(taskId, safeUpdates, 'TASK_REOPENED');
                    if (blockedBefore) await dropBlockedResourceQueueEntry(this.state, blockedBefore, '');
                    return reopened;
                  }
                }
              }
            }
            const updated = await this.state.updateTask(
              taskId,
              safeUpdates,
              unblockedFromBoard ? 'TASK_UNBLOCKED' : undefined
            );
            if (blockedBefore) await dropBlockedResourceQueueEntry(this.state, blockedBefore, '');
            return updated;
          });
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: this.servedTask(task) }));
          return;
        }
        case 'DELETE_TASK': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { taskId } = message.payload;
          if (!taskId || typeof taskId !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          const task = await this.withMutex(() => this.state.deleteTask(taskId));
          this.safeSend(ws, JSON.stringify({ type: 'TASK_DELETED', payload: task }));
          return;
        }
        case 'CREATE_EPIC': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const epic = await this.withMutex(() => this.state.createEpic(message.payload as Record<string, unknown>));
          this.safeSend(ws, JSON.stringify({ type: 'EPIC_CREATED', payload: epic }));
          return;
        }
        case 'UPDATE_EPIC': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { epicId, updates } = message.payload;
          if (!epicId || typeof epicId !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing epicId' }));
            return;
          }
          // moe.update_epic's path: a move to ARCHIVED follows moe.archive_epic
          // (in-flight refusal, every task archived); a refusal is the ERROR frame.
          const epic = await this.withMutex(() => applyEpicUpdate(this.state, epicId, updates as Record<string, unknown>));
          this.safeSend(ws, JSON.stringify({ type: 'EPIC_UPDATED', payload: epic }));
          return;
        }
        case 'DELETE_EPIC': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { epicId } = message.payload;
          if (!epicId || typeof epicId !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing epicId' }));
            return;
          }
          const epic = await this.withMutex(() => this.state.deleteEpic(epicId));
          this.safeSend(ws, JSON.stringify({ type: 'EPIC_DELETED', payload: epic }));
          return;
        }
        case 'REORDER_TASK': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { taskId, beforeId, afterId } = message.payload;
          if (!taskId || typeof taskId !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          const task = await this.withMutex(() => this.state.reorderTask(taskId, beforeId, afterId));
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: this.servedTask(task) }));
          return;
        }
        case 'APPROVE_TASK': {
          if (!message.payload || typeof message.payload !== 'object' || !message.payload.taskId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          // Forward the required compare-and-swap token INSIDE the mutex, so the
          // validation + revision comparison happen under the same lock as the
          // status re-check and the write. An omitted key (CQ-F MODIFY_RAIL
          // prop-5e7763ed deleted revision-less approval) and an explicit null
          // both surface INVALID_INPUT from taskStore.
          const task = await this.withMutex(async () => {
            this.assertApprovalCapabilities(ws, message.payload.expectedPlanRevision);
            return this.state.approveTask(message.payload.taskId, message.payload.expectedPlanRevision);
          });
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: this.servedTask(task) }));
          return;
        }
        case 'RELEASE_TASK': {
          if (!message.payload || typeof message.payload !== 'object' || !message.payload.taskId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          // Delegate to the SAME moe.release_task tool the agents use (single
          // release path: routes via nextStatusForRelease, idles the worker,
          // posts the release banner to chat). The tool takes the state mutex
          // itself, so no withMutex wrapper here.
          const releaseReason = typeof message.payload.reason === 'string' && message.payload.reason.trim().length > 0
            ? message.payload.reason.trim()
            : 'Released from board';
          // Forward `force` so the board keeps a way past the step lease. The
          // lease refuses a release while the holder is mid-step, and this call
          // carries no workerId, so without this the documented human override
          // would be unreachable from the UI that most needs it. Absent/false
          // still means "refuse a leased row" — the human opts in explicitly.
          await releaseTaskTool(this.state).handler(
            {
              taskId: message.payload.taskId,
              reason: releaseReason,
              force: message.payload.force === true,
            },
            this.state
          );
          const releasedTask = this.state.getTask(message.payload.taskId);
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: releasedTask ? this.servedTask(releasedTask) : releasedTask }));
          return;
        }

        case 'DEREGISTER_WORKER': {
          if (!message.payload || typeof message.payload !== 'object' || typeof message.payload.workerId !== 'string' || !message.payload.workerId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing workerId' }));
            return;
          }
          // The IDE sends this for a seat it launched whose terminal is gone (tab
          // closed, IDE exit or crash): a wrapper killed with its tab never runs
          // the exit trap that calls moe.deregister_worker, so its worker would keep
          // every task it held. Same tool as the trap; it takes the mutex itself,
          // is idempotent, and answers a pruned record as alreadyDead. The ack is
          // what lets the IDE forget the seat: a send made while it shuts down may
          // never be processed, so it re-sends at every connect until one lands.
          const deregisterReason = typeof message.payload.reason === 'string' && message.payload.reason.trim().length > 0
            ? message.payload.reason.trim()
            : 'terminal_closed';
          const deregistered = await deregisterWorkerTool(this.state).handler(
            { workerId: message.payload.workerId, reason: deregisterReason },
            this.state
          ) as { workerId: string; alreadyDead: boolean; releasedTaskIds: string[] };
          this.safeSend(ws, JSON.stringify({
            type: 'WORKER_DEREGISTERED',
            payload: {
              workerId: deregistered.workerId,
              alreadyDead: deregistered.alreadyDead,
              releasedTaskIds: deregistered.releasedTaskIds,
            },
          }));
          return;
        }
        case 'REJECT_TASK': {
          if (!message.payload || typeof message.payload !== 'object' || !message.payload.taskId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          const reason = message.payload.reason;
          if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing or empty reason' }));
            return;
          }
          const task = await this.withMutex(() => this.state.rejectTask(message.payload.taskId, reason));
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: this.servedTask(task) }));
          return;
        }
        case 'REOPEN_TASK': {
          if (!message.payload || typeof message.payload !== 'object' || !message.payload.taskId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          const reopenReason = message.payload.reason;
          if (!reopenReason || typeof reopenReason !== 'string' || reopenReason.trim().length === 0) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing or empty reason' }));
            return;
          }
          const task = await this.withMutex(() => this.state.reopenTask(message.payload.taskId, reopenReason));
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: this.servedTask(task) }));
          return;
        }
        case 'APPROVE_PROPOSAL': {
          if (!message.payload || typeof message.payload !== 'object' || !message.payload.proposalId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing proposalId' }));
            return;
          }
          const proposal = await this.withMutex(() => this.state.approveProposal(message.payload.proposalId));
          this.safeSend(ws, JSON.stringify({ type: 'PROPOSAL_UPDATED', payload: proposal }));
          return;
        }
        case 'REJECT_PROPOSAL': {
          if (!message.payload || typeof message.payload !== 'object' || !message.payload.proposalId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing proposalId' }));
            return;
          }
          const proposal = await this.withMutex(() => this.state.rejectProposal(message.payload.proposalId));
          this.safeSend(ws, JSON.stringify({ type: 'PROPOSAL_UPDATED', payload: proposal }));
          return;
        }
        case 'UPDATE_SETTINGS': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const project = await this.withMutex(() => this.state.updateSettings(message.payload as Record<string, unknown>));
          this.safeSend(ws, JSON.stringify({ type: 'SETTINGS_UPDATED', payload: project }));
          return;
        }
        case 'CREATE_TEAM': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const payload = message.payload as Record<string, unknown>;
          if (typeof payload.name !== 'string' || payload.name.trim().length === 0 || typeof payload.role !== 'string' || payload.role.trim().length === 0) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing name or role' }));
            return;
          }
          const team = await this.withMutex(() => this.state.createTeam(payload as { name: string; role: 'architect' | 'worker' | 'qa'; maxSize?: number }));
          this.safeSend(ws, JSON.stringify({ type: 'TEAM_CREATED', payload: team }));
          return;
        }
        case 'UPDATE_TEAM': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { teamId, updates } = message.payload as { teamId: string; updates: Record<string, unknown> };
          if (!teamId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing teamId' }));
            return;
          }
          const team = await this.withMutex(() => this.state.updateTeam(teamId, updates as Record<string, unknown>));
          this.safeSend(ws, JSON.stringify({ type: 'TEAM_UPDATED', payload: team }));
          return;
        }
        case 'DELETE_TEAM': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { teamId } = message.payload as { teamId: string };
          if (!teamId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing teamId' }));
            return;
          }
          const team = await this.withMutex(() => this.state.deleteTeam(teamId));
          this.safeSend(ws, JSON.stringify({ type: 'TEAM_DELETED', payload: team }));
          return;
        }
        case 'ADD_TEAM_MEMBER': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { teamId, workerId } = message.payload as { teamId: string; workerId: string };
          if (!teamId || !workerId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing teamId or workerId' }));
            return;
          }
          const team = await this.withMutex(() => this.state.addTeamMember(teamId, workerId));
          this.safeSend(ws, JSON.stringify({ type: 'TEAM_UPDATED', payload: team }));
          return;
        }
        case 'REMOVE_TEAM_MEMBER': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { teamId, workerId } = message.payload as { teamId: string; workerId: string };
          if (!teamId || !workerId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing teamId or workerId' }));
            return;
          }
          const team = await this.withMutex(() => this.state.removeTeamMember(teamId, workerId));
          this.safeSend(ws, JSON.stringify({ type: 'TEAM_UPDATED', payload: team }));
          return;
        }
        case 'ARCHIVE_DONE_TASKS': {
          const epicFilter = (message as { payload?: { epicId?: string } }).payload?.epicId;
          const archived = await this.withMutex(async () => {
            const snapshot = this.state.getSnapshot();
            const doneTasks = snapshot.tasks.filter(t =>
              t.status === 'DONE' && (!epicFilter || t.epicId === epicFilter)
            );
            let count = 0;
            for (const task of doneTasks) {
              try {
                await this.state.updateTask(task.id, { status: 'ARCHIVED' }, 'TASK_ARCHIVED');
                count++;
              } catch (err) {
                logger.error({ taskId: task.id, error: err }, 'Failed to archive task');
              }
            }
            return count;
          });
          this.safeSend(ws, JSON.stringify({ type: 'ARCHIVE_DONE_RESULT', payload: { archived } }));
          return;
        }
        case 'ADD_TASK_COMMENT': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { taskId, content, author } = message.payload as { taskId: string; content: string; author?: string };
          if (!taskId || typeof taskId !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing taskId' }));
            return;
          }
          if (typeof content !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Comment content must be a string' }));
            return;
          }

          const trimmedContent = content.trim();
          if (trimmedContent.length === 0) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Comment content cannot be empty' }));
            return;
          }
          if (trimmedContent.length > MAX_TASK_COMMENT_LENGTH) {
            this.safeSend(ws, JSON.stringify({
              type: 'ERROR',
              message: `Comment content must be ${MAX_TASK_COMMENT_LENGTH} characters or fewer`
            }));
            return;
          }
          const task = await this.withMutex(async () => {
            const existing = this.state.getTask(taskId);
            if (!existing) {
              throw new Error(`Task not found: ${taskId}`);
            }
            const comment = {
              id: generateId('comment'),
              author: author || 'human',
              content: trimmedContent,
              timestamp: new Date().toISOString()
            };
            const existingComments = Array.isArray(existing.comments) ? existing.comments : [];
            const comments = [...existingComments, comment];
            const boundedComments = comments.length > MAX_COMMENTS_PER_TASK
              ? comments.slice(-MAX_COMMENTS_PER_TASK)
              : comments;
            const updates: Partial<import('../types/schema.js').Task> = { comments: boundedComments };
            if (comment.author === 'human') {
              updates.hasPendingQuestion = true;
            }
            return this.state.updateTask(taskId, updates, 'TASK_COMMENT_ADDED');
          });
          this.safeSend(ws, JSON.stringify({ type: 'TASK_UPDATED', payload: this.servedTask(task) }));
          return;
        }
        case 'GET_CHANNELS': {
          const channels = this.state.getChannels();
          this.safeSend(ws, JSON.stringify({ type: 'CHANNELS', payload: { channels } }));
          return;
        }
        case 'EXCELLENCE': {
          let requestId: string | undefined;
          try {
            if (message.payload?.requestId !== undefined) {
              requestId = text('requestId', message.payload.requestId, /^[0-9a-f]{32}$/);
              delete message.payload.requestId;
            }
            if (endpoint !== '/ws' || this.isClosed) throw invalidInput('EXCELLENCE', 'unavailable');
            let status = this.excellence.control(message);
            let inventory: ReturnType<typeof manifestGrants> | undefined;
            if (requestId && message.payload.action === 'status') {
              const { id, rootPath } = this.state.project!;
              try {
                const manifest = await readManifest(this.state.projectPath);
                inventory = manifestGrants(this.state, manifest, id, rootPath);
              } catch {
                inventory = null; // Never expose a partial listing or an error from project data.
              }
              // The lease and its report can change during I/O, even on a failed read.
              status = this.excellence.control(message);
            }
            this.safeSend(ws, JSON.stringify({ type: 'EXCELLENCE_STATUS', payload: { ...status, requestId, inventory } }));
          } catch {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', operation: 'EXCELLENCE', requestId,
              message: 'Invalid EXCELLENCE request' }));
          }
          return;
        }
        case 'GET_METRICS': {
          const payload = (message.payload || {}) as { epicId?: string; sinceIso?: string };
          const epicId = typeof payload.epicId === 'string' && payload.epicId.length > 0 ? payload.epicId : undefined;
          const sinceIso = typeof payload.sinceIso === 'string' && payload.sinceIso.length > 0 ? payload.sinceIso : undefined;
          if (sinceIso && !Number.isFinite(Date.parse(sinceIso))) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'GET_METRICS sinceIso must be ISO 8601' }));
            return;
          }
          const filtered = filterTasksForMetrics(this.state.tasks.values(), { epicId, sinceIso });
          const aggregate = computeDashboardAggregate(filtered, (id) => this.state.getEpic(id)?.title);
          this.safeSend(ws, JSON.stringify({ type: 'METRICS', payload: aggregate }));
          return;
        }
        case 'GET_EXECUTION_READINESS': {
          // Read-only like GET_METRICS: no withMutex (a refresh awaits a bounded evaluation), no state or activity write.
          const refresh = (message.payload as { refresh?: unknown } | undefined | null)?.refresh;
          if (refresh !== undefined && typeof refresh !== 'boolean') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'GET_EXECUTION_READINESS refresh must be a boolean' }));
            return;
          }
          let payload: ExecutionReadinessPayload;
          try {
            payload = await readExecutionReadiness(this.state, { refresh });
          } catch {
            // No error detail, path or stack crosses /ws.
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'GET_EXECUTION_READINESS failed' }));
            return;
          }
          this.safeSend(ws, JSON.stringify({ type: 'EXECUTION_READINESS', payload }));
          return;
        }
        case 'AGENT_TOOL_EVENT': {
          const payload = (message.payload || {}) as {
            workerId?: string;
            tool?: string;
            args?: unknown;
            result?: unknown;
            durationMs?: number;
          };
          // Fire-and-forget telemetry from @moe/claude-plugin's PostToolUse hook.
          // Persisted to the activity log so the metrics tab can correlate later.
          const workerId = typeof payload.workerId === 'string' ? payload.workerId : 'unknown';
          const tool = typeof payload.tool === 'string' ? payload.tool : 'unknown';
          this.state.appendActivity('AGENT_TOOL_EVENT', {
            workerId,
            tool,
            durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : undefined,
          });
          // Also fold into the worker's current task metrics so the Metrics
          // tab can render per-task tool counts. Worker may not have a
          // currentTaskId (idle / between claims) — silently drop in that case.
          const worker = workerId !== 'unknown' ? this.state.getWorker(workerId) : null;
          const taskId = worker?.currentTaskId;
          if (taskId) {
            // Read-modify-write of task.metrics MUST run under the state mutex —
            // updateTask is lock-free, so without this the fire-and-forget fold
            // races concurrent complete_step/complete_task/qa_* mutators on the
            // same task and loses the increment (lost update). withMutex is
            // reentrant and this handler is not already inside it, so no deadlock.
            this.withMutex(async () => {
              const task = this.state.getTask(taskId);
              if (!task) return;
              const priorMetrics = task.metrics ?? {};
              const breakdown: Record<string, number> = { ...(priorMetrics.agentToolBreakdown ?? {}) };
              breakdown[tool] = (breakdown[tool] ?? 0) + 1;
              await this.state.updateTask(taskId, {
                metrics: {
                  ...priorMetrics,
                  agentToolCallCount: (priorMetrics.agentToolCallCount ?? 0) + 1,
                  agentToolBreakdown: breakdown,
                },
              });
            }).catch((err) => {
              logger.debug({ err, taskId }, 'Failed to fold AGENT_TOOL_EVENT into task metrics');
            });
          }
          return;
        }
        case 'GET_MESSAGES': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { channel, limit, sinceId } = message.payload as { channel: string; limit?: number; sinceId?: string };
          if (!channel || typeof channel !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing channel' }));
            return;
          }
          const ch = this.state.getChannel(channel);
          if (!ch) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: `Channel not found: ${channel}` }));
            return;
          }
          const messages = await this.state.getMessages(channel, {
            sinceId: sinceId || undefined,
            limit: typeof limit === 'number' ? limit : 50
          });
          this.safeSend(ws, JSON.stringify({ type: 'MESSAGES', payload: { channel, messages } }));
          return;
        }
        case 'SEND_MESSAGE': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { channel, content } = message.payload as { channel: string; content: string };
          if (!channel || typeof channel !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing channel' }));
            return;
          }
          if (!content || typeof content !== 'string' || content.trim().length === 0) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing or empty content' }));
            return;
          }
          const { message: msg } = await this.state.sendMessage({ channel, sender: 'human', content });
          this.safeSend(ws, JSON.stringify({ type: 'MESSAGE_SENT', payload: { message: msg } }));
          return;
        }
        case 'GET_PINS': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { channel: pinChannel } = message.payload as { channel: string };
          if (!pinChannel || typeof pinChannel !== 'string') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing channel' }));
            return;
          }
          const pins = this.state.getPins(pinChannel);
          this.safeSend(ws, JSON.stringify({ type: 'PINS', payload: { channel: pinChannel, pins } }));
          return;
        }
        case 'PIN_MESSAGE': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { channel: pinCh, messageId: pinMsgId } = message.payload as { channel: string; messageId: string };
          if (!pinCh || !pinMsgId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing channel or messageId' }));
            return;
          }
          const pin = await this.state.pinMessage(pinCh, pinMsgId, 'human');
          this.safeSend(ws, JSON.stringify({ type: 'PIN_CREATED', payload: { channel: pinCh, pin } }));
          return;
        }
        case 'UNPIN_MESSAGE': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { channel: unpinCh, messageId: unpinMsgId } = message.payload as { channel: string; messageId: string };
          if (!unpinCh || !unpinMsgId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing channel or messageId' }));
            return;
          }
          await this.state.unpinMessage(unpinCh, unpinMsgId);
          this.safeSend(ws, JSON.stringify({ type: 'PIN_REMOVED', payload: { channel: unpinCh, messageId: unpinMsgId } }));
          return;
        }
        case 'TOGGLE_PIN_DONE': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { channel: toggleCh, messageId: toggleMsgId } = message.payload as { channel: string; messageId: string };
          if (!toggleCh || !toggleMsgId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing channel or messageId' }));
            return;
          }
          const toggledPin = await this.state.togglePinDone(toggleCh, toggleMsgId);
          this.safeSend(ws, JSON.stringify({ type: 'PIN_TOGGLED', payload: { channel: toggleCh, pin: toggledPin } }));
          return;
        }
        case 'GET_DECISIONS': {
          const decisions = this.state.getDecisions();
          this.safeSend(ws, JSON.stringify({ type: 'DECISIONS', payload: { decisions } }));
          return;
        }
        case 'APPROVE_DECISION': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { decisionId: approveDecId } = message.payload as { decisionId: string };
          if (!approveDecId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing decisionId' }));
            return;
          }
          const approved = await this.withMutex(() => this.state.approveDecision(approveDecId, 'human'));
          this.safeSend(ws, JSON.stringify({ type: 'DECISION_RESOLVED', payload: approved }));
          return;
        }
        case 'REJECT_DECISION': {
          if (!message.payload || typeof message.payload !== 'object') {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing payload' }));
            return;
          }
          const { decisionId: rejectDecId } = message.payload as { decisionId: string };
          if (!rejectDecId) {
            this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: 'Missing decisionId' }));
            return;
          }
          const rejected = await this.withMutex(() => this.state.rejectDecision(rejectDecId));
          this.safeSend(ws, JSON.stringify({ type: 'DECISION_RESOLVED', payload: rejected }));
          return;
        }
        case 'ADD_ACCOUNT':
        case 'REMOVE_ACCOUNT':
        case 'MOVE_ACCOUNT':
        case 'RENAME_ACCOUNT':
        case 'SET_ACCOUNT_SWITCH_PERCENT': {
          // The Accounts tab edits the machine's Claude account list; the
          // broadcast ACCOUNTS_UPDATED is every client's confirmation.
          const accountMessage = message;
          const reply = await this.withMutex(async () =>
            applyAccountMessage(this.state, accountMessage.type, accountMessage.payload)
          );
          if (reply) this.safeSend(ws, JSON.stringify(reply));
          return;
        }
        default:
          this.safeSend(ws, JSON.stringify({ type: 'ERROR', message: `Unknown message type: ${(message as { type?: string }).type}` }));
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      // Machine-readable classification is ADDITIVE and only for a MoeError: a
      // plain Error (an illegal-transition check, say) keeps the exact legacy
      // frame — message / operation / context.taskId+epicId and nothing else.
      const moeError = error instanceof MoeError ? error : null;
      // Include context about which operation failed
      const response = {
        type: 'ERROR',
        message: errorMessage,
        operation: message.type,
        ...(moeError && { code: moeError.code, codeName: moeError.codeName }),
        // Include IDs if available for debugging
        ...(('payload' in message && message.payload !== null && typeof message.payload === 'object') && {
          context: {
            taskId: (message.payload as { taskId?: string }).taskId,
            epicId: (message.payload as { epicId?: string }).epicId,
            // Allowlisted revision details only — error.context is NEVER spread.
            ...(moeError ? allowlistedErrorContext(moeError.context) : {})
          }
        })
      };
      logger.error({ messageType: message.type, error }, 'WebSocket handler error');
      this.safeSend(ws, JSON.stringify(response));
    }
  }

  /** MCP handling shared by /mcp and an authenticated /runner, which alone passes `runner`. */
  private attachMcpClient(ws: WebSocket, runner?: RunnerIdentity): void {
    const endpoint = runner ? 'runner' : 'mcp';
    this.mcpClients.add(ws);
    ws.on('message', (data: WebSocket.RawData) => {
      this.handleMcpMessage(ws, data.toString(), runner).catch((err) => {
        logger.error({ error: err, endpoint }, 'Unhandled error in MCP message handler');
      });
    });
    ws.on('close', () => {
      this.mcpClients.delete(ws);
      this.cleanupMcpWorkers(ws).catch((err) => {
        logger.error({ error: err }, 'Error during MCP worker cleanup');
      });
    });
    ws.on('error', (error) => {
      logger.error({ error, endpoint }, 'MCP client WebSocket error');
      this.mcpClients.delete(ws);
      this.cleanupMcpWorkers(ws).catch((err) => {
        logger.error({ error: err }, 'Error during MCP worker cleanup after WS error');
      });
    });
  }

  private async handleMcpMessage(ws: WebSocket, raw: string, runner?: RunnerIdentity): Promise<void> {
    try {
      const request = JSON.parse(raw);
      this.trackMcpWorker(ws, request);
      const response = await this.mcpAdapter.handle(request, {
        shouldContinue: () => !this.isClosed && this.mcpClients.has(ws) && ws.readyState === WebSocket.OPEN,
        onWaiterRegistered: (toolName, workerId) => this.registerMcpWaiter(ws, toolName, workerId),
        runner,
      });
      if (response !== null) {
        this.safeSend(ws, JSON.stringify(response));
      }
    } catch (error) {
      const messageText = error instanceof Error ? error.message : 'Invalid MCP message';
      this.safeSend(
        ws,
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: messageText }
        })
      );
    }
  }

  /**
   * Track which MCP WebSocket connection owns which worker IDs.
   * Extracts workerId from tools/call request arguments.
   */
  private trackMcpWorker(ws: WebSocket, request: unknown): void {
    const requests = Array.isArray(request) ? request : [request];
    for (const item of requests) {
      this.trackSingleMcpWorker(ws, item);
    }
  }

  private trackSingleMcpWorker(ws: WebSocket, request: unknown): void {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return;
    const record = request as Record<string, unknown>;
    if (record.method !== 'tools/call') return;
    const params = record.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return;
    const args = (params as { arguments?: unknown }).arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return;
    const workerId = (args as Record<string, unknown>).workerId;
    if (typeof workerId !== 'string') return;

    let workerIds = this.mcpWorkerMap.get(ws);
    if (!workerIds) {
      workerIds = new Set();
      this.mcpWorkerMap.set(ws, workerIds);
    }
    workerIds.add(workerId);
  }

  /** Transfer ownership only when a tool actually publishes its new waiter. */
  private registerMcpWaiter(ws: WebSocket, toolName: string, workerId: string): void {
    if (toolName === 'moe.wait_for_task') {
      this.waiterOwners.set(workerId, ws);
    } else if (toolName === 'moe.chat_wait') {
      this.chatWaiterOwners.set(workerId, ws);
    } else if (toolName === 'moe.wait_for_resource') {
      this.resourceWaiterOwners.set(workerId, ws);
    }
  }

  /**
   * Clean up per-connection state for a disconnected MCP WebSocket.
   *
   * We deliberately do NOT delete the worker entity here. The proxy (moe-proxy)
   * is a stdio bridge that opens one WebSocket per RPC invocation for short-lived
   * callers (wrapper pre-flight, moe-call.sh, external scripts). Deleting the
   * worker on every disconnect would evaporate the worker — and its claim, via
   * deleteWorker's task cascade — milliseconds after it was created, causing
   * subsequent RPCs to fail with "Unknown sender" and clearing claims the
   * wrapper was about to hand off to a long-running agent.
   *
   * Stale workers from truly-disconnected agents should be cleaned up by a
   * presence/heartbeat mechanism (lastActivityAt timeout) rather than by
   * TCP close events, since TCP close no longer implies agent death — but
   * ONLY for workers holding no active task (the Layer-3 prune) or via the
   * REVIEW self-heal. WORKING/PLANNING tasks are deliberately never released
   * on idle time (isTaskClaimable keys on missing/DEAD owners only); do not
   * reintroduce an idle sweep that touches them.
   */
  private async cleanupMcpWorkers(ws: WebSocket): Promise<void> {
    const workerIds = this.mcpWorkerMap.get(ws);
    if (!workerIds || workerIds.size === 0) {
      this.mcpWorkerMap.delete(ws);
      return;
    }

    for (const workerId of workerIds) {
      // Cancel any active wait_for_task waiter registered on THIS ws. The map is
      // keyed globally by workerId, so guard on ownership: a live waiter another
      // connection registered (id reused by a short-lived second ws) must survive.
      if (this.waiterOwners.get(workerId) === ws) {
        const waiter = activeWaiters.get(workerId);
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.unsubscribe();
          waiter.resolve({ hasNext: false, cancelled: true });
          activeWaiters.delete(workerId);
          logger.info({ workerId }, 'Cancelled active waiter for disconnected MCP client');
        }
        this.waiterOwners.delete(workerId);
      }

      // Cancel any active chat_wait waiter — same ownership guard.
      try {
        if (this.chatWaiterOwners.get(workerId) === ws) {
          const chatWaiter = activeChatWaiters.get(workerId);
          if (chatWaiter) {
            clearTimeout(chatWaiter.timer);
            chatWaiter.unsubscribe();
            chatWaiter.resolve({ hasMessage: false, cancelled: true });
            activeChatWaiters.delete(workerId);
            logger.info({ workerId }, 'Cancelled active chat waiter for disconnected MCP client');
          }
          this.chatWaiterOwners.delete(workerId);
        }
      } catch (err) {
        logger.warn({ workerId, err }, 'Error cleaning up chat waiter');
      }

      // Cancel any active wait_for_resource waiter — same ownership guard.
      // The queue entry itself survives (task-keyed): only the parked RPC dies.
      try {
        if (this.resourceWaiterOwners.get(workerId) === ws) {
          const resourceWaiter = activeResourceWaiters.get(workerId);
          if (resourceWaiter) {
            clearTimeout(resourceWaiter.timer);
            resourceWaiter.unsubscribe();
            resourceWaiter.resolve({ granted: false, cancelled: true });
            activeResourceWaiters.delete(workerId);
            logger.info({ workerId }, 'Cancelled active resource waiter for disconnected MCP client');
          }
          this.resourceWaiterOwners.delete(workerId);
        }
      } catch (err) {
        logger.warn({ workerId, err }, 'Error cleaning up resource waiter');
      }
    }

    this.mcpWorkerMap.delete(ws);
  }

  /**
   * Gracefully close the WebSocket server.
   * Returns a Promise that resolves when all connections are closed.
   */
  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    if (this.isClosed) {
      return;
    }

    // Send shutdown notification BEFORE marking as closed so all code paths still work
    if (this.pluginClients.size > 0) {
      const shuttingDownMessage = JSON.stringify({ type: 'DAEMON_SHUTTING_DOWN' });
      for (const client of this.pluginClients) {
        try {
          if (client.readyState === WebSocket.OPEN) {
            client.send(shuttingDownMessage);
          }
        } catch {
          // Client may already be disconnected — don't block shutdown
        }
      }
    }

    // Mark as closed to prevent new operations
    this.isClosed = true;
    this.excellence.reset();

    this.closePromise = (async () => {
      // Brief delay to let shutdown messages flush
      if (this.pluginClients.size > 0) {
        await new Promise<void>((resolve) => {
          const delay = setTimeout(resolve, 100);
          if (delay.unref) {
            delay.unref();
          }
        });
      }

      // Close all client connections first
      let closeErrors = 0;
      for (const client of this.pluginClients) {
        try {
          client.close(1000, 'Server shutting down');
        } catch (error) {
          closeErrors += 1;
          logger.debug({ error }, 'Error closing plugin client during shutdown');
        }
      }
      for (const client of this.mcpClients) {
        // Stop queued batch calls before resolving waiters. Preserve connection
        // ownership until cleanup has cancelled every parked RPC on this socket.
        this.mcpClients.delete(client);
        try {
          await this.cleanupMcpWorkers(client);
        } catch (error) {
          logger.warn({ error }, 'Error cancelling MCP waiters during shutdown');
        }
        try {
          client.close(1000, 'Server shutting down');
        } catch (error) {
          closeErrors += 1;
          logger.debug({ error }, 'Error closing MCP client during shutdown');
        }
      }
      if (closeErrors > 0) {
        logger.debug({ closeErrors }, 'WebSocket close errors during shutdown');
      }
      this.pluginClients.clear();
      this.mcpClients.clear();
      this.mcpWorkerMap.clear();
      this.waiterOwners.clear();
      this.chatWaiterOwners.clear();
      this.resourceWaiterOwners.clear();

      // wss.close() calls back only once every client socket is gone, and ws gives a peer that never answers
      // the close frame 30 s: end whatever is still open after a short grace, well inside the daemon's 10 s
      // shutdown bound (SHUTDOWN_TIMEOUT_MS).
      const terminateLate = setTimeout(() => {
        for (const client of this.wss.clients) client.terminate();
      }, CLIENT_CLOSE_GRACE_MS);
      if (terminateLate.unref) {
        terminateLate.unref();
      }
      try {
        await new Promise<void>((resolve, reject) => {
          this.wss.close((err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      } finally {
        clearTimeout(terminateLate);
      }
    })().finally(() => {
      this.closePromise = null;
    });

    await this.closePromise;
  }
}
