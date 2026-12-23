package com.moe.services

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.intellij.ide.lightEdit.LightEdit
import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project as IdeaProject
import com.moe.model.DaemonInfo
import com.moe.model.MoeState
import com.moe.model.ReadinessFailure
import com.moe.model.ReadinessReply
import com.moe.util.MoeDaemonRegistrationTracker
import com.moe.util.MoeProjectRegistry
import com.moe.util.TerminalAgentLauncher
import org.java_websocket.client.WebSocketClient
import org.java_websocket.framing.CloseFrame
import org.java_websocket.handshake.ServerHandshake
import java.net.URI
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock
import javax.swing.SwingUtilities
import kotlin.concurrent.withLock

@Service(Service.Level.PROJECT)
class MoeProjectService @JvmOverloads constructor(
    private val project: IdeaProject,
    private val invokeLaterForTests: ((() -> Unit) -> Unit)? = null
) : Disposable {
    private val log = Logger.getInstance(MoeProjectService::class.java)
    private val daemonSupervisor: MoeDaemonSupervisor = MoeDaemonSupervisor(
        basePath = project.basePath.orEmpty(),
        projectName = project.name,
        onStatus = ::publishStatus,
        wslAgentsEnabled = { TerminalAgentLauncher.isWslAgentsEnabled(project) }
    )
    private val wsLock = ReentrantLock()
    private val messageQueue = ConcurrentLinkedQueue<String>()
    @Volatile private var wsClient: WebSocketClient? = null
    /** The DaemonInfo the current [wsClient] was opened with. */
    @Volatile private var clientDaemonInfo: DaemonInfo? = null
    @Volatile private var connected = false
    @Volatile private var state: MoeState? = null
    /**
     * The daemon's board version behind [state]; null until a snapshot names one and
     * again whenever the socket changes, so the first poll of every connection is full.
     */
    @Volatile private var boardVersion: Long? = null
    @Volatile private var connecting = false
    private val disposed = AtomicBoolean(false)
    private val messageDispatcher = MoeMessageDispatcher(
        project = project,
        invokeLater = ::invokeLater,
        isDisposed = { disposed.get() },
        currentState = { state },
        updateState = { state = it },
        onProjectMismatch = {
            val info = clientDaemonInfo
            disconnect()
            if (info != null) {
                if (daemonSupervisor.deleteDaemonInfoIfUnchanged(info)) {
                    log.info("Removed daemon.json naming the daemon on port ${info.port}: it serves another project")
                } else {
                    log.info("Kept daemon.json: it no longer names that daemon")
                }
            }
            wsLock.withLock { isManualDisconnect = false }
            scheduleReconnect()
        },
        onDaemonShuttingDown = {
            // Sent on every shutdown, crashes included, and the daemon's supervisor restarts a crash, possibly on
            // another port. Not a manual disconnect: the reconnect follows daemon.json to that daemon and starts none.
            followingDaemonRestart = true
            stopAutoRefresh()
        },
        onWorkerDeregistered = { workerId -> agentSeats.acked(workerId) },
        onExecutionReadiness = { reply -> completeReadiness(reply) },
        onBoardVersion = { boardVersion = it }
    )
    // Readiness requests awaiting the daemon's answer. The reply carries no
    // correlation id, so one fresh answer completes every waiter.
    private val pendingReadiness = ConcurrentLinkedQueue<CompletableFuture<ReadinessReply>>()
    private class PendingExcellence(val client: WebSocketClient, val future: CompletableFuture<JsonObject?>)
    // Requests are registered and detached under wsLock; consumers run after it is released.
    private val pendingExcellence = mutableMapOf<String, PendingExcellence>()
    private val commandSender = MoeCommandSender(
        connectedCheck = { connected && wsClient != null },
        onDisconnected = { publishStatus(false, "Not connected to daemon") },
        send = send@{ type, message ->
            // Captured once: the field can be cleared by a reconnect between the
            // null check and the send, and a half-sent command must not be
            // reported as delivered.
            val client = wsClient ?: return@send false
            if (!client.isOpen) {
                log.debug("Cannot send message '$type': WebSocket not open")
                return@send false
            }
            client.send(message)
            true
        }
    )
    // Seats launched into this IDE's terminal tabs (see AgentSeatTracker). Lazy:
    // it reads workspace state, which unit tests on a fake Project do not have.
    private val agentSeats: AgentSeatTracker by lazy {
        AgentSeatTracker(
            load = ::readAgentSeats,
            save = ::writeAgentSeats,
            deregister = { workerId -> commandSender.deregisterWorker(workerId, "terminal_closed") }
        )
    }
    @Volatile private var isManualDisconnect = false
    /** Set by DAEMON_SHUTTING_DOWN until a socket opens or connect() runs: reconnects then only rejoin a restarted daemon. */
    @Volatile private var followingDaemonRestart = false
    @Volatile private var reconnectAttempts = 0
    private val daemonRegistration = MoeDaemonRegistrationTracker(
        register = { pid -> MoeProjectRegistry.registerDaemon(pid) },
        unregister = { pid -> MoeProjectRegistry.unregisterDaemon(pid) },
        logError = { message, ex -> log.warn(message, ex) }
    )
    private val connectedDaemonPid: Int?
        get() = daemonRegistration.currentPid
    private val scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "Moe-Refresh").apply { isDaemon = true }
    }
    private var refreshFuture: ScheduledFuture<*>? = null
    @Volatile private var reconnectFuture: ScheduledFuture<*>? = null
    @Volatile private var retryFuture: ScheduledFuture<*>? = null
    private val refreshIntervalMs = 3000L
    private val reconnectDelayMs = 5000L
    private val maxReconnectAttempts = 10
    // Generous startup ceiling: while the daemon we spawned is still alive but not
    // yet listening, keep polling (with capped backoff) up to this many attempts so a
    // slow cold start is not mistaken for a failure and killed prematurely.
    private val maxStartupAttempts = 40
    private val maxRetryDelayMs = 2000L

    private fun invokeLater(action: () -> Unit) {
        val testDispatcher = invokeLaterForTests
        if (testDispatcher != null) {
            testDispatcher(action)
        } else {
            ApplicationManager.getApplication().invokeLater(action)
        }
    }

    fun connect() {
        // LightEdit pseudo-project: never scaffold .moe/ or spawn a daemon for it.
        if (disposed.get() || LightEdit.owns(project)) return
        // Atomic check-and-set: the open-listener and a pooled panel init can both
        // race here, so guard the connecting/connected flags under wsLock instead of
        // a non-atomic check-then-set on the @Volatile flags.
        wsLock.withLock {
            if (connecting || connected) return
            connecting = true
        }
        isManualDisconnect = false
        followingDaemonRestart = false
        if (!daemonSupervisor.ensureMoeInitialized()) {
            connecting = false
            publishStatus(false, "Project not initialized")
            return
        }
        val startAttempted = ensureDaemonRunning()
        // dispose() may have run during the spawn and found no daemon to kill: kill the one spawned for a disposed service.
        if (disposed.get()) {
            if (startAttempted) daemonSupervisor.killSpawnedDaemon()
            connecting = false
            return
        }

        // If daemon was just started, poll for readiness with backoff
        if (startAttempted) {
            publishStatus(false, "Starting daemon...")
            scheduleRetryAttempt(maxAttempts = 10, delayMs = 500, attempt = 1)
            return
        }

        val daemonInfo = daemonSupervisor.readDaemonInfo() ?: run {
            connecting = false
            // A protected refusal needs a human, not a retry; Restart Daemon tries again.
            daemonSupervisor.selectionRefusal()?.let {
                publishStatus(false, it)
                return
            }
            publishStatus(false, "Daemon not running. Start with: moe-daemon start")
            scheduleReconnect()
            return
        }
        if (!daemonSupervisor.isReachable(daemonInfo)) {
            // A live daemon bound off 127.0.0.1 is out of reach, not stale. Its bind is the operator's choice: keep its daemon.json
            // and schedule no reconnect, which would only overwrite this status. Restart Daemon tries again.
            daemonSupervisor.offLoopbackBindRefusal(daemonInfo)?.let {
                connecting = false
                publishStatus(false, it)
                return
            }
            // Clean up stale daemon.json so next reconnect can spawn a fresh daemon
            val deleted = daemonSupervisor.deleteDaemonInfoIfUnchanged(daemonInfo)
            log.info("Removed stale daemon.json in connect() (PID ${daemonInfo.pid} not reachable): $deleted")
            connecting = false
            publishStatus(false, "Daemon not running, restarting...")
            scheduleReconnect()
            return
        }

        connecting = false
        doConnect(daemonInfo)
    }

    private fun connectWithRetry(maxAttempts: Int, delayMs: Long, attempt: Int = 1) {
        if (disposed.get() || connected) {
            connecting = false
            retryFuture = null
            return
        }

        val daemonInfo = daemonSupervisor.readDaemonInfo()
        if (daemonInfo != null && daemonSupervisor.isReachable(daemonInfo)) {
            // Daemon is ready, proceed with connection
            connecting = false
            retryFuture = null
            doConnect(daemonInfo)
            return
        }

        val spawned = daemonSupervisor.spawnedProcess()
        val spawnedAlive = spawned != null && spawned.isAlive

        if (spawnedAlive) {
            // The daemon we spawned is up but not yet listening: it is STILL STARTING,
            // not failed. Don't destroy a process that's making progress toward binding
            // its port just because the initial poll window elapsed. Reset the spawn cap
            // so a future reconnect is never permanently disabled, and keep polling with
            // a capped backoff up to a generous startup ceiling.
            daemonSupervisor.resetSpawnAttempts()
            if (attempt < maxStartupAttempts) {
                val nextDelay = (delayMs * 2).coerceAtMost(maxRetryDelayMs)
                publishStatus(false, "Starting daemon... (${attempt}/${maxStartupAttempts})")
                scheduleRetryAttempt(maxStartupAttempts, nextDelay, attempt + 1)
                return
            }
            // Alive but never bound within the generous window: treat as hung and give up.
        } else if (attempt < maxAttempts) {
            // No live spawned process yet (external daemon coming up, or daemon.json not
            // written): keep the original short retry window before declaring failure.
            publishStatus(false, "Waiting for daemon... (${attempt}/${maxAttempts})")
            scheduleRetryAttempt(maxAttempts, delayMs, attempt + 1)
            return
        }

        // The spawned process died, or the startup ceiling was exhausted: fail.
        connecting = false
        retryFuture = null
        // Kill the daemon we spawned since we couldn't connect to it
        daemonSupervisor.killSpawnedDaemon()
        publishStatus(false, "Daemon failed to start. Check logs.")
        scheduleReconnect()
    }

    private fun scheduleRetryAttempt(maxAttempts: Int, delayMs: Long, attempt: Int) {
        try {
            retryFuture?.cancel(false)
        } catch (ex: Exception) {
            log.debug("Failed to cancel existing retry future: ${ex.message}", ex)
        } finally {
            retryFuture = null
        }

        try {
            retryFuture = scheduler.schedule({
                retryFuture = null
                if (disposed.get() || connected) return@schedule
                connectWithRetry(maxAttempts, delayMs, attempt)
            }, delayMs, TimeUnit.MILLISECONDS)
        } catch (ex: Exception) {
            connecting = false
            log.warn("Failed to schedule retry attempt", ex)
            publishStatus(false, "Failed to schedule reconnect retry")
        }
    }

    private fun doConnect(daemonInfo: DaemonInfo) {
        if (disposed.get() || connected || connecting) return
        // Every activation passes here: an unverified daemon gets no client, no registration and no retry.
        daemonSupervisor.activationRefusal(daemonInfo)?.let {
            log.warn(it)
            publishStatus(false, it)
            return
        }
        connecting = true
        val basePath = project.basePath
        if (basePath.isNullOrBlank()) {
            openClient(daemonInfo)
        } else if (SwingUtilities.isEventDispatchThread()) {
            // The /health probe blocks for up to its timeouts; projectOpened can connect on the EDT.
            try {
                scheduler.execute { probeThenOpen(daemonInfo, basePath) }
            } catch (ex: RejectedExecutionException) {
                connecting = false
                log.debug("Daemon identity probe not scheduled: ${ex.message}")
            }
        } else {
            probeThenOpen(daemonInfo, basePath)
        }
    }

    /**
     * daemon.json only proves which project wrote it: a reused PID and another project's daemon on
     * its port pass connect()'s checks. Only a /health reply naming another project refuses; an
     * unknown one proceeds as before.
     */
    private fun probeThenOpen(daemonInfo: DaemonInfo, basePath: String) {
        val identity = DaemonIdentityProbe.probe(daemonInfo.port, basePath)
        if (disposed.get() || isManualDisconnect) {
            // Disposed or disconnected while probing: open nothing.
            connecting = false
            return
        }
        if (identity is DaemonIdentity.Foreign) {
            handleForeignDaemon(daemonInfo, identity, basePath)
        } else {
            openClient(daemonInfo)
        }
    }

    /** Like connect()'s dead-PID branch: drop the stale daemon.json, and the reconnect spawns ours. */
    private fun handleForeignDaemon(daemonInfo: DaemonInfo, foreign: DaemonIdentity.Foreign, basePath: String) {
        log.warn("Daemon on port ${daemonInfo.port} (PID ${daemonInfo.pid}) serves ${foreign.projectPath}, not $basePath")
        if (daemonSupervisor.deleteDaemonInfoIfUnchanged(daemonInfo)) {
            log.info("Removed stale daemon.json naming that daemon")
        } else {
            log.info("Kept daemon.json: it no longer names that daemon")
        }
        // scheduleReconnect returns early while connecting.
        connecting = false
        publishStatus(
            false,
            "Daemon on port ${daemonInfo.port} serves another project (${foreign.projectPath}); " +
                "this project's daemon will start on the next free port."
        )
        scheduleReconnect()
    }

    private fun openClient(daemonInfo: DaemonInfo) {
        // Synchronize the client swap to prevent races with callbacks
        val oldClient: WebSocketClient?
        val newClient: WebSocketClient
        wsLock.withLock {
            oldClient = wsClient
            wsClient = null
            connected = false
            boardVersion = null
            closeQuietly(oldClient)

            val uri = URI("ws://127.0.0.1:${daemonInfo.port}/ws")
            newClient = object : WebSocketClient(uri) {
                override fun onOpen(handshakedata: ServerHandshake?) {
                    wsLock.withLock {
                        if (disposed.get() || wsClient !== this) {
                            log.debug("Ignoring onOpen from retired WebSocket client")
                            closeQuietly(this)
                            return
                        }
                        // The socket's first frame, once per socket (a second hello is
                        // refused CLIENT_CAPABILITIES_LOCKED). Sent before `connected`
                        // flips, so no ensureConnected command can precede it.
                        commandSender.sendClientHello()
                        connecting = false
                        connected = true
                        reconnectAttempts = 0
                        daemonSupervisor.resetSpawnAttempts()
                        isManualDisconnect = false
                        followingDaemonRestart = false
                        daemonRegistration.register(daemonInfo.pid)
                        // Keep status dispatch and refresh setup in the same transition:
                        // disconnect must not finish before these open effects run.
                        publishStatus(true, "Connected")
                        // Drain any messages queued during reconnect
                        while (true) {
                            val queued = messageQueue.poll() ?: break
                            try { handleMessage(queued) } catch (ex: Exception) {
                                log.warn("Failed to process queued message", ex)
                            }
                        }
                        sendMessage("GET_STATE", JsonObject())
                        startAutoRefresh()
                        // Seats whose tab died while no daemon was reachable,
                        // and at startup every seat of the previous IDE session.
                        agentSeats.resendGone()
                    }
                }

                override fun onMessage(message: String?) {
                    if (message == null) return
                    val isStale = wsLock.withLock { wsClient !== this }
                    if (isStale) {
                        log.debug("Ignoring onMessage from stale WebSocket client")
                        return
                    }
                    try {
                        // Bind the callback to the frame's source, not whichever socket is
                        // current after parsing. Queued frames have no such provenance.
                        messageDispatcher.handle(message) { id, payload -> completeExcellence(this, id, payload) }
                    } catch (ex: Exception) {
                        // One unreadable frame leaves the socket open: reporting it as a disconnect would show a live board as offline.
                        log.warn("Failed to handle a daemon message", ex)
                    }
                }

                override fun onClose(code: Int, reason: String?, remote: Boolean) {
                    wsLock.withLock {
                        if (wsClient === this) {
                            // A daemon that is shutting down refuses a new socket with 1001 and no DAEMON_SHUTTING_DOWN.
                            if (code == CloseFrame.GOING_AWAY) followingDaemonRestart = true
                            connecting = false
                            connected = false
                            wsClient = null
                            boardVersion = null
                            stopAutoRefresh()
                        } else {
                            log.debug("Ignoring onClose from stale WebSocket client")
                            return
                        }
                    }
                    failPendingExcellence(this)
                    failPendingReadiness(ReadinessFailure.DISCONNECTED)
                    publishStatus(false, reason ?: "Disconnected")
                    scheduleReconnect()
                }

                override fun onError(ex: Exception?) {
                    wsLock.withLock {
                        if (wsClient === this) {
                            connecting = false
                            connected = false
                            wsClient = null
                            boardVersion = null
                            stopAutoRefresh()
                        } else {
                            log.debug("Ignoring onError from stale WebSocket client")
                            return
                        }
                    }
                    failPendingExcellence(this)
                    failPendingReadiness(ReadinessFailure.DISCONNECTED)
                    closeQuietly(this)
                    publishStatus(false, ex?.message ?: "WebSocket error")
                    scheduleReconnect()
                }
            }
            wsClient = newClient
            clientDaemonInfo = daemonInfo
        }

        try {
            newClient.connect()
        } catch (ex: Exception) {
            log.warn("WebSocket connect() failed", ex)
            wsLock.withLock {
                if (wsClient !== newClient) return
                connecting = false
                connected = false
                wsClient = null
                boardVersion = null
            }
            closeQuietly(newClient)
            failPendingExcellence(newClient)
            publishStatus(false, ex.message ?: "Failed to connect")
            scheduleReconnect()
        } finally {
            failPendingExcellence(oldClient)
        }
    }

    fun disconnect() {
        disconnect(notifyStatus = true)
    }

    private fun disconnect(notifyStatus: Boolean) {
        val currentClient = wsLock.withLock {
            isManualDisconnect = true
            reconnectAttempts = 0
            stopAutoRefresh()
            cancelConnectionTimers()
            val client = wsClient
            wsClient = null
            boardVersion = null
            connected = false
            connecting = false
            client
        }
        closeQuietly(currentClient)
        failPendingExcellence(currentClient)
        failPendingReadiness(ReadinessFailure.DISCONNECTED)
        if (notifyStatus) {
            publishStatus(false, "Disconnected")
        }
    }

    /**
     * Asks the daemon for its execution readiness ({refresh:true}). The future
     * never completes exceptionally and never outlives [timeoutMs]: it gives
     * Answered on a strictly parsed EXECUTION_READINESS, otherwise Failed with
     * NOT_CONNECTED, DISCONNECTED, TIMEOUT, DAEMON_ERROR or MALFORMED.
     */
    fun requestExecutionReadiness(timeoutMs: Long = READINESS_TIMEOUT_MS): CompletableFuture<ReadinessReply> {
        if (disposed.get() || !connected || wsClient == null) {
            return CompletableFuture.completedFuture(ReadinessReply.Failed(ReadinessFailure.NOT_CONNECTED))
        }
        val future = CompletableFuture<ReadinessReply>()
        // Registered before the send, so a fast reply cannot be missed, and before
        // the timeout and removal hooks, so a completed future cannot stay pending.
        pendingReadiness.add(future)
        future.whenComplete { _, _ -> pendingReadiness.remove(future) }
        future.completeOnTimeout(ReadinessReply.Failed(ReadinessFailure.TIMEOUT), timeoutMs, TimeUnit.MILLISECONDS)
        if (!commandSender.requestExecutionReadiness()) {
            future.complete(ReadinessReply.Failed(ReadinessFailure.NOT_CONNECTED))
        }
        return future
    }

    private fun completeReadiness(reply: ReadinessReply) {
        while (true) {
            val future = pendingReadiness.poll() ?: break
            future.complete(reply)
        }
    }

    private fun failPendingReadiness(reason: ReadinessFailure) =
        completeReadiness(ReadinessReply.Failed(reason))

    /** One explicit dashboard request; null means unavailable. No reconnect or retry. */
    internal fun requestExcellence(
        action: String,
        ifRevision: String? = null,
        maxBatches: Int? = null,
        invocationIds: List<String>? = null,
        timeoutMs: Long = EXCELLENCE_TIMEOUT_MS
    ): CompletableFuture<JsonObject?> {
        val ids = invocationIds?.toList()
        if (!validExcellenceRequest(action, ifRevision, maxBatches, ids)) {
            return CompletableFuture.completedFuture(null)
        }
        val requestId = UUID.randomUUID().toString().replace("-", "")
        val payload = JsonObject().apply {
            addProperty("requestId", requestId)
            addProperty("action", action)
            ifRevision?.let { addProperty("ifRevision", it) }
            maxBatches?.let { addProperty("maxBatches", it) }
            ids?.let { add("invocationIds", JsonArray(it.size).apply { it.forEach { id -> add(id) } }) }
        }
        val pending: PendingExcellence
        val sent = wsLock.withLock {
            val client = wsClient
            if (disposed.get() || !connected || client == null) return CompletableFuture.completedFuture(null)
            pending = PendingExcellence(client, CompletableFuture())
            pendingExcellence[requestId] = pending
            commandSender.sendMessage("EXCELLENCE", payload)
        }
        if (!sent) pending.future.complete(null)
        // Clean up before exposing completion, including when the JDK timeout wins.
        return pending.future.completeOnTimeout(null, timeoutMs, TimeUnit.MILLISECONDS).whenComplete { _, _ ->
            wsLock.withLock { pendingExcellence.remove(requestId, pending) }
        }
    }

    private fun validExcellenceRequest(
        action: String,
        ifRevision: String?,
        maxBatches: Int?,
        invocationIds: List<String>?
    ): Boolean = when (action) {
        "status" -> ifRevision == null && maxBatches == null && invocationIds == null
        "stop" -> !ifRevision.isNullOrBlank() && maxBatches == null && invocationIds == null
        "start", "restart" -> !ifRevision.isNullOrBlank() && (maxBatches == null || maxBatches in 1..32) &&
            (invocationIds == null || (invocationIds.size <= 8 &&
                invocationIds.toSet().size == invocationIds.size && invocationIds.all(INVOCATION_ID::matches)))
        else -> false
    }

    private fun failPendingExcellence(client: WebSocketClient?) {
        if (client == null) return
        val retired = wsLock.withLock {
            val requests = pendingExcellence.filterValues { it.client === client }
            pendingExcellence.keys.removeAll(requests.keys)
            requests.values
        }
        retired.forEach { it.future.complete(null) }
    }

    private fun completeExcellence(client: WebSocketClient, requestId: String, payload: JsonObject?) {
        val pending = wsLock.withLock {
            if (disposed.get() || wsClient !== client || pendingExcellence[requestId]?.client !== client) return
            pendingExcellence.remove(requestId)
        }
        pending?.future?.complete(payload)
    }

    private fun cancelConnectionTimers() {
        try {
            reconnectFuture?.cancel(false)
        } catch (ex: Exception) {
            log.debug("Failed to cancel reconnect future: ${ex.message}", ex)
        } finally {
            reconnectFuture = null
        }

        try {
            retryFuture?.cancel(false)
        } catch (ex: Exception) {
            log.debug("Failed to cancel retry future: ${ex.message}", ex)
        } finally {
            retryFuture = null
        }
    }

    fun addListener(listener: MoeStateListener) = messageDispatcher.addListener(listener)

    fun removeListener(listener: MoeStateListener) = messageDispatcher.removeListener(listener)

    fun getListenerCount(): Int = messageDispatcher.getListenerCount()

    private fun handleMessage(message: String) = messageDispatcher.handle(message)

    private fun publishStatus(isConnected: Boolean, message: String) =
        messageDispatcher.publishStatus(isConnected, message)

    private fun publishError(operation: String, message: String) =
        messageDispatcher.publishError(operation, message)

    fun updateTaskStatus(taskId: String, status: String, order: Double) =
        commandSender.updateTaskStatus(taskId, status, order)

    fun updateTaskDetails(taskId: String, title: String, description: String, definitionOfDone: List<String>? = null, priority: String? = null) =
        commandSender.updateTaskDetails(taskId, title, description, definitionOfDone, priority)

    fun deleteTask(taskId: String) = commandSender.deleteTask(taskId)

    fun deleteEpic(epicId: String) = commandSender.deleteEpic(epicId)

    fun updateSettings(settings: com.moe.model.ProjectSettings) = commandSender.updateSettings(settings)

    fun updateEpicStatus(epicId: String, status: String, order: Double) =
        commandSender.updateEpicStatus(epicId, status, order)

    fun updateEpicDetails(epicId: String, title: String, description: String, architectureNotes: String, epicRails: List<String>, status: String) =
        commandSender.updateEpicDetails(epicId, title, description, architectureNotes, epicRails, status)

    /**
     * Forwards a reviewed approval verbatim — this facade never substitutes a
     * newer revision from cached state for the one the human reviewed.
     *
     * @return true only when the local socket accepted the bytes, not that the
     *   daemon approved; false means nothing was sent and the disconnected
     *   status was published.
     * @throws IllegalArgumentException when [expectedPlanRevision] is outside
     *   `0..MAX_SAFE_PLAN_REVISION` (nothing is sent).
     * @see MoeCommandSender.approveTask
     */
    fun approveTask(taskId: String, expectedPlanRevision: Long): Boolean =
        commandSender.approveTask(taskId, expectedPlanRevision)

    fun releaseTask(taskId: String, reason: String? = null, force: Boolean = false) =
        commandSender.releaseTask(taskId, reason, force)

    fun rejectTask(taskId: String, reason: String) = commandSender.rejectTask(taskId, reason)

    fun reopenTask(taskId: String, reason: String) = commandSender.reopenTask(taskId, reason)

    fun addTaskComment(taskId: String, content: String) = commandSender.addTaskComment(taskId, content)

    fun archiveDoneTasks(epicId: String? = null) = commandSender.archiveDoneTasks(epicId)

    fun createTask(epicId: String, title: String, description: String, definitionOfDone: List<String>, priority: String = "MEDIUM") =
        commandSender.createTask(epicId, title, description, definitionOfDone, priority)

    fun createEpic(title: String, description: String, architectureNotes: String = "", epicRails: List<String> = emptyList()) =
        commandSender.createEpic(title, description, architectureNotes, epicRails)

    fun requestChannels() = commandSender.requestChannels()

    fun requestMessages(channel: String, limit: Int = 50, sinceId: String? = null) =
        commandSender.requestMessages(channel, limit, sinceId)

    fun sendChatMessage(channel: String, content: String) = commandSender.sendChatMessage(channel, content)

    fun requestPins(channel: String) = commandSender.requestPins(channel)

    fun pinMessage(channel: String, messageId: String) = commandSender.pinMessage(channel, messageId)

    fun unpinMessage(channel: String, messageId: String) = commandSender.unpinMessage(channel, messageId)

    fun togglePinDone(channel: String, messageId: String) = commandSender.togglePinDone(channel, messageId)

    fun requestDecisions() = commandSender.requestDecisions()

    fun approveDecision(decisionId: String) = commandSender.approveDecision(decisionId)

    fun rejectDecision(decisionId: String) = commandSender.rejectDecision(decisionId)

    fun requestActivityLog(limit: Int = 100) = commandSender.requestActivityLog(limit)

    fun requestMetrics(epicId: String? = null, sinceIso: String? = null, limit: Int? = null) =
        commandSender.requestMetrics(epicId, sinceIso, limit)

    fun approveProposal(proposalId: String) = commandSender.approveProposal(proposalId)

    fun rejectProposal(proposalId: String) = commandSender.rejectProposal(proposalId)

    fun addAccount(label: String?, codex: Boolean = false) = commandSender.addAccount(label, codex)

    fun removeAccount(accountId: String) = commandSender.removeAccount(accountId)

    fun moveAccount(accountId: String, offset: Int) = commandSender.moveAccount(accountId, offset)

    fun renameAccount(accountId: String, label: String) = commandSender.renameAccount(accountId, label)

    fun setAccountSwitchPercent(percent: Int) = commandSender.setAccountSwitchPercent(percent)

    private fun sendMessage(type: String, payload: JsonObject) = commandSender.sendMessage(type, payload)

    private fun closeQuietly(client: WebSocketClient?) {
        if (client == null) return
        try {
            client.close()
        } catch (ex: Exception) {
            log.debug("Failed to close old WebSocket client", ex)
        }
    }

    override fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        log.info("Disposing MoeProjectService")

        // Cancel any pending reconnect
        cancelConnectionTimers()

        // Stop auto-refresh
        stopAutoRefresh()

        // Disconnect WebSocket (disconnect uses closeQuietly for safe cleanup)
        disconnect(notifyStatus = false)

        // Clear all listeners to prevent memory leaks
        messageDispatcher.clearListeners()

        // Stop accepting new scheduled work immediately (non-blocking).
        scheduler.shutdown()

        // Decide daemon ownership synchronously so the ref-count drops right away,
        // but defer the blocking awaitTermination + daemon kill (each up to ~2s) off
        // the EDT so disposing the tool window never freezes the UI.
        val pid = connectedDaemonPid
        val killDaemon: Boolean = if (pid != null) {
            val isLastUser = daemonRegistration.unregisterCurrent()
            if (!isLastUser) {
                log.info("Daemon PID $pid still in use by other projects, not killing")
                daemonSupervisor.releaseSpawnedProcessReference() // Don't hold the process reference
            }
            isLastUser
        } else {
            true
        }

        val teardown = Runnable {
            try {
                if (!scheduler.awaitTermination(2, TimeUnit.SECONDS)) {
                    scheduler.shutdownNow()
                }
            } catch (ex: InterruptedException) {
                scheduler.shutdownNow()
                Thread.currentThread().interrupt()
            } catch (ex: Exception) {
                log.warn("Error shutting down scheduler: ${ex.message}")
                scheduler.shutdownNow()
            }
            if (killDaemon) {
                daemonSupervisor.killSpawnedDaemon()
            }
        }

        val app = ApplicationManager.getApplication()
        if (app != null) {
            app.executeOnPooledThread(teardown)
        } else {
            // No platform application (e.g. headless unit tests): run inline.
            teardown.run()
        }

        // Clear state
        state = null
    }



    private fun startAutoRefresh() {
        if (disposed.get() || refreshFuture != null) return
        refreshFuture = scheduler.scheduleAtFixedRate({
            if (disposed.get() || !connected) return@scheduleAtFixedRate
            try {
                // ifBoardVersion: the daemon answers a current board without tasks/epics.
                sendMessage("GET_STATE", JsonObject().apply {
                    if (state != null) boardVersion?.let { addProperty("ifBoardVersion", it) }
                })
            } catch (ex: Exception) {
                log.debug("Auto-refresh failed: ${ex.message}")
            }
        }, refreshIntervalMs, refreshIntervalMs, TimeUnit.MILLISECONDS)
    }

    private fun stopAutoRefresh() {
        refreshFuture?.cancel(false)
        refreshFuture = null
    }

    private fun scheduleReconnect() {
        if (disposed.get() || connected || connecting) return
        if (isManualDisconnect) return
        val following = followingDaemonRestart
        if (reconnectAttempts >= maxReconnectAttempts) {
            publishStatus(false, if (following) "The daemon shut down and did not come back. Use Restart Daemon to start it."
                else "Reconnect failed after $maxReconnectAttempts attempts")
            return
        }
        try {
            reconnectFuture?.cancel(false)
        } catch (ex: Exception) {
            log.debug("Failed to cancel existing reconnect future: ${ex.message}", ex)
        } finally {
            reconnectFuture = null
        }
        reconnectAttempts++
        publishStatus(false, "Reconnecting... (${reconnectAttempts}/${maxReconnectAttempts})")
        val delayMs = if (following) followDelayMs(reconnectAttempts) else reconnectDelayMs
        try {
            reconnectFuture = scheduler.schedule({
                if (disposed.get() || connected || connecting || isManualDisconnect) return@schedule
                if (followingDaemonRestart) rejoinRestartedDaemon() else connect()
            }, delayMs, TimeUnit.MILLISECONDS)
        } catch (ex: RejectedExecutionException) {
            // dispose() shut the scheduler down after the check above.
            log.debug("Reconnect not scheduled: ${ex.message}")
        }
    }

    /** After DAEMON_SHUTTING_DOWN: connect to the daemon daemon.json names now, else wait for one. Never starts a daemon. */
    private fun rejoinRestartedDaemon() {
        val info = daemonSupervisor.readDaemonInfo()
        if (info != null && daemonSupervisor.isReachable(info)) doConnect(info) else scheduleReconnect()
    }

    fun ensureDaemonRunning(): Boolean = daemonSupervisor.ensureDaemonRunning()

    fun getState(): MoeState? = state

    fun getDaemonInfo(): DaemonInfo? = daemonSupervisor.readDaemonInfo()

    fun isConnected(): Boolean = connected

    /** A seat was launched into a terminal tab of this IDE. */
    fun agentSeatLaunched(workerId: String) {
        if (!disposed.get()) agentSeats.launched(workerId)
    }

    /** That seat's terminal tab is gone; its wrapper died without deregistering. */
    fun agentSeatClosed(workerId: String) {
        if (!disposed.get()) agentSeats.closed(workerId)
    }

    private fun readAgentSeats(): List<String> = try {
        PropertiesComponent.getInstance(project).getValue(AGENT_SEATS_KEY, "")
            .split(',').filter { it.isNotBlank() }
    } catch (ex: Exception) {
        log.debug("Cannot read launched agent seats: ${ex.message}")
        emptyList()
    }

    private fun writeAgentSeats(workerIds: List<String>) {
        try {
            PropertiesComponent.getInstance(project).setValue(AGENT_SEATS_KEY, workerIds.joinToString(","), "")
        } catch (ex: Exception) {
            log.debug("Cannot persist launched agent seats: ${ex.message}")
        }
    }

    fun restartDaemon() {
        disconnect()
        val base = project.basePath
        if (base != null) {
            val info = daemonSupervisor.readDaemonInfo()
            // A refusal keeps daemon.json and starts nothing: the user must identify and stop that process first.
            // On Windows a null info still stops the supervisor this IDE spawned (mid-startup or in crash backoff).
            daemonSupervisor.stopDaemonForRestart(info)?.let {
                log.warn(it)
                publishStatus(false, it)
                return
            }
            // Only the record that was read: a daemon.json rewritten since then names a newer daemon.
            if (info != null) daemonSupervisor.deleteDaemonInfoIfUnchanged(info)
        }
        daemonSupervisor.resetSpawnBackoff()
        reconnectAttempts = 0
        connect()
    }

    companion object {
        private const val AGENT_SEATS_KEY = "moe.launchedAgentSeats"
        /** Covers the daemon evaluator's 11 s provider-probe guard. */
        const val READINESS_TIMEOUT_MS = 20_000L
        private const val EXCELLENCE_TIMEOUT_MS = 10_000L
        private val INVOCATION_ID = Regex("inv-[0-9a-f]{32}")

        /**
         * The wait before reconnect [attempt] to a daemon that announced its shutdown: 1, 2 and 4 s, then 8 s. Its
         * supervisor restarts a crash after 1, 2, 4 and 8 s and gives up at the fifth crash in 60 s, so ten attempts
         * cover that minute.
         */
        internal fun followDelayMs(attempt: Int): Long = 1_000L shl (attempt - 1).coerceIn(0, 3)

        fun getInstance(project: IdeaProject): MoeProjectService {
            return project.getService(MoeProjectService::class.java)
        }
    }
}
