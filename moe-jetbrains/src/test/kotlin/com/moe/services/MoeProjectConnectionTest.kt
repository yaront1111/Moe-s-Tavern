package com.moe.services

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.application.Application
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.ThreadingSupport
import com.intellij.openapi.application.impl.AnyModalityState
import com.intellij.openapi.application.impl.LaterInvocator
import com.intellij.openapi.project.Project as IdeaProject
import com.moe.model.DaemonInfo
import com.moe.model.ExecutionReadiness
import com.moe.model.MoeState
import com.moe.model.ReadinessFailure
import com.moe.model.ReadinessReply
import com.moe.toolwindow.ExcellencePanel
import com.moe.util.MoeProjectRegistry
import com.moe.util.RuntimeProfile
import org.java_websocket.WebSocket
import org.java_websocket.WebSocketImpl
import org.java_websocket.client.WebSocketClient
import org.java_websocket.framing.CloseFrame
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.handshake.ServerHandshake
import org.java_websocket.server.WebSocketServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.Timeout
import java.awt.Component
import java.awt.Container
import java.io.File
import java.lang.reflect.Proxy
import java.net.InetSocketAddress
import java.net.URI
import java.nio.file.Files
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import javax.swing.AbstractButton
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.SwingUtilities.invokeAndWait
import javax.swing.SwingUtilities.invokeLater
import javax.swing.text.JTextComponent
import kotlin.concurrent.withLock

class MoeProjectConnectionTest {
    // Backstop: any future unbounded wait here fails with a stack trace instead of holding the shared jetbrains-gradle lease.
    @get:Rule
    val timeout: Timeout = Timeout.seconds(30)

    @Test
    fun `closing a never-connected client is bounded, where closeBlocking would wait forever`() {
        val client = object : WebSocketClient(URI("ws://127.0.0.1:9/")) {
            override fun onOpen(handshakedata: ServerHandshake?) {}
            override fun onMessage(message: String?) {}
            override fun onClose(code: Int, reason: String?, remote: Boolean) {}
            override fun onError(ex: Exception?) {}
        }
        val started = System.nanoTime()

        val closed = closeWithin(client, timeoutMs = 300)

        val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertTrue("Close took ${elapsedMs} ms", elapsedMs < 300 + FORCE_TIMEOUT_MS + 2_000)
        assertTrue("The forced closeConnection must close even a never-opened client", closed)
        assertTrue(client.isClosed)
    }

    @Test
    fun `late open cannot undo manual disconnect`() = withConnection { fixture ->
        val client = fixture.connect(41001)
        fixture.service.disconnect()
        assertTrue("The retired client did not close", closeWithin(client))

        client.onOpen(null)

        assertFalse("A retired client must not reconnect the service", fixture.service.isConnected())
        assertEquals(null, fixture.service.field("refreshFuture"))
    }

    @Test
    fun `late open cannot resurrect a disposed service`() = withConnection { fixture ->
        val client = fixture.connect(41002)
        fixture.service.dispose()
        assertTrue("The disposed service's client did not close", closeWithin(client))

        client.onOpen(null)

        assertFalse("Disposed service must remain disconnected", fixture.service.isConnected())
        assertEquals(0, MoeProjectRegistry.daemonRefCountForTest(41002))
    }

    @Test
    fun `retired open cannot replace the current daemon registration`() = withConnection { fixture ->
        val oldClient = fixture.connect(41003)
        fixture.service.disconnect()
        assertTrue("The old client did not close", closeWithin(oldClient))
        val currentClient = fixture.connect(41004)

        oldClient.onOpen(null)

        assertTrue(fixture.service.isConnected())
        assertEquals(currentClient, fixture.service.field("wsClient"))
        assertEquals(0, MoeProjectRegistry.daemonRefCountForTest(41003))
        assertEquals(1, MoeProjectRegistry.daemonRefCountForTest(41004))
    }

    @Test
    fun `socket error closes the abandoned transport`() = withConnection { fixture ->
        val client = fixture.connect(41005)

        client.onError(IllegalStateException("simulated transport failure"))

        assertFalse(fixture.service.isConnected())
        assertTrue("The server must observe the failed socket closing", fixture.closed.await(2, TimeUnit.SECONDS))
    }

    @Test
    fun `disconnect wins while open is publishing its status`() {
        val publishingOpen = CountDownLatch(1)
        val resumeOpen = CountDownLatch(1)
        val pauseFirstDispatch = AtomicBoolean(true)
        val statuses = CopyOnWriteArrayList<Pair<Boolean, String>>()
        withConnection(invokeLater = { action ->
            if (pauseFirstDispatch.compareAndSet(true, false)) {
                publishingOpen.countDown()
                assertTrue("Open callback was not released", resumeOpen.await(5, TimeUnit.SECONDS))
            }
            action()
        }) { fixture ->
            fixture.service.addListener(object : MoeStateListener {
                override fun onState(state: MoeState) {}
                override fun onStatus(connected: Boolean, message: String) {
                    statuses.add(connected to message)
                }
            })
            val disconnected = CountDownLatch(1)
            val disconnectThread = Thread {
                fixture.service.disconnect()
                disconnected.countDown()
            }
            try {
                val client = fixture.startConnection(41006)
                assertTrue("Open callback did not publish", publishingOpen.await(5, TimeUnit.SECONDS))
                disconnectThread.start()
                val lock = fixture.service.field("wsLock") as ReentrantLock
                // Wait until disconnect either finishes or waits on the open callback's
                // lock; no timing guess about which thread reached the critical section.
                awaitUntil("Disconnect did not reach the connection transition") {
                    disconnected.count == 0L || lock.hasQueuedThread(disconnectThread)
                }
                resumeOpen.countDown()
                assertTrue("Disconnect did not finish", disconnected.await(5, TimeUnit.SECONDS))
                assertTrue("The client did not close", closeWithin(client))

                assertFalse(fixture.service.isConnected())
                assertEquals(false to "Disconnected", statuses.last())
                assertEquals(null, fixture.service.field("refreshFuture"))
            } finally {
                resumeOpen.countDown()
                disconnectThread.join(5000)
            }
        }
    }

    @Test
    fun `every open sends the client hello as the first frame, before GET_STATE`() = withConnection { fixture ->
        fixture.connect(41010)
        fixture.awaitFrame("GET_STATE")

        val types = fixture.frameObjects().map { it.get("type").asString }
        assertEquals("CLIENT_HELLO", types.first())
        assertEquals(JsonParser.parseString(HELLO), fixture.frameObjects().first().get("payload"))
        assertEquals("Exactly one hello per socket", 1, types.count { it == "CLIENT_HELLO" })
        assertTrue(types.indexOf("GET_STATE") > 0)
    }

    @Test
    fun `plan approval after the hello still carries expectedPlanRevision`() = withConnection { fixture ->
        fixture.connect(41011)

        assertTrue(fixture.service.approveTask("task-1", 3L))

        val payload = fixture.awaitFrame("APPROVE_TASK").getAsJsonObject("payload")
        assertEquals(JsonParser.parseString("""{"taskId":"task-1","expectedPlanRevision":3}"""), payload)
        assertEquals("CLIENT_HELLO", fixture.frameObjects().first().get("type").asString)
    }

    @Test
    fun `Excellence sends the exact payload for each action with a fresh id`() = withConnection { fixture ->
        fixture.connect(41020)
        val ids = (1..8).map { "inv-${it.toString(16).padStart(32, '0')}" }
        val requests = listOf(
            """{"action":"status"}""" to { fixture.service.requestExcellence("status") },
            """{"action":"start","ifRevision":"rev","maxBatches":1,"invocationIds":[]}""" to {
                fixture.service.requestExcellence("start", "rev", 1, emptyList())
            },
            """{"action":"stop","ifRevision":"rev"}""" to { fixture.service.requestExcellence("stop", "rev") },
            """{"action":"restart","ifRevision":"rev","maxBatches":32,"invocationIds":${Gson().toJson(ids)}}""" to {
                fixture.service.requestExcellence("restart", "rev", 32, ids)
            }
        )
        val requestIds = mutableSetOf<String>()
        requests.forEachIndexed { index, (expected, send) ->
            send()
            val frame = fixture.awaitFrame("EXCELLENCE", index)
            assertEquals(setOf("type", "payload"), frame.keySet())
            val payload = frame.getAsJsonObject("payload")
            val id = payload.remove("requestId").asJsonPrimitive
            assertTrue(id.isString && id.asString.matches(Regex("[0-9a-f]{32}")))
            assertTrue("Reused request id", requestIds.add(id.asString))
            assertEquals(JsonParser.parseString(expected), payload)
        }
        assertEquals(4, fixture.frameObjects().count { it.get("type").asString == "EXCELLENCE" })
    }

    @Test
    fun `invalid Excellence actions and arguments are refused without sending`() = withConnection { fixture ->
        val service = fixture.service
        fixture.connect(41021)
        val id = "inv-" + "a".repeat(32)
        val requests = listOf(
            "unknown action" to { service.requestExcellence("resume", "rev") },
            "missing revision" to { service.requestExcellence("stop") },
            "blank revision" to { service.requestExcellence("start", " ") },
            "status revision" to { service.requestExcellence("status", "rev") },
            "status batches" to { service.requestExcellence("status", maxBatches = 1) },
            "status ids" to { service.requestExcellence("status", invocationIds = emptyList()) },
            "stop batches" to { service.requestExcellence("stop", "rev", 1) },
            "stop ids" to { service.requestExcellence("stop", "rev", invocationIds = emptyList()) },
            "zero batches" to { service.requestExcellence("start", "rev", 0) },
            "too many batches" to { service.requestExcellence("restart", "rev", 33) },
            "too many ids" to {
                service.requestExcellence("start", "rev", invocationIds = (1..9).map { "inv-${it.toString(16).padStart(32, '0')}" })
            },
            "duplicate ids" to { service.requestExcellence("start", "rev", invocationIds = listOf(id, id)) },
            "uppercase id" to { service.requestExcellence("start", "rev", invocationIds = listOf("inv-" + "A".repeat(32))) },
            "malformed id" to { service.requestExcellence("start", "rev", invocationIds = listOf(id.dropLast(1))) }
        )
        requests.forEach { (label, send) ->
            val result = send()
            assertTrue(label, result.isDone)
            assertNull(label, result.getNow(null))
        }
        // The marker follows any refused frames if a request incorrectly went out.
        assertTrue(service.approveTask("task-1", 3L))
        fixture.awaitFrame("APPROVE_TASK")
        assertFalse(fixture.frameObjects().any { it.get("type").asString == "EXCELLENCE" })
    }

    @Test
    fun `opening and polling the board never requests Excellence`() = withConnection { fixture ->
        fixture.connect(41022)
        fixture.awaitFrame("GET_STATE", 1)
        assertEquals(listOf("CLIENT_HELLO", "GET_STATE", "GET_STATE"), fixture.frameObjects().map { it.get("type").asString })
    }

    @Test
    fun `Excellence is unavailable when never connected`() = withConnection { fixture ->
        val result = fixture.service.requestExcellence("status")
        assertTrue(result.isDone)
        assertNull(result.getNow(null))
        assertEquals(emptyList<String>(), fixture.frames.toList())
        fixture.assertNoPendingExcellence()
    }

    @Test
    fun `a refused Excellence send does not retain a request`() = withConnection { fixture ->
        val service = fixture.service
        val client = fixture.connect(41023)
        val lock = service.field("wsLock") as ReentrantLock
        lock.withLock {
            // Transport no longer accepts writes, but the service's onClose has not acquired the lock.
            client.close()
            assertFalse(client.isOpen)
            assertTrue(service.isConnected())
            val result = service.requestExcellence("start", "rev")
            assertTrue(result.isDone)
            assertNull(result.getNow(null))
            fixture.assertNoPendingExcellence()
        }
        assertTrue(fixture.closed.await(5, TimeUnit.SECONDS))
        assertFalse(fixture.frameObjects().any { it.get("type").asString == "EXCELLENCE" })
    }

    @Test
    fun `closing a connection fails its pending Excellence requests`() {
        val closeWays: List<Pair<String, (ConnectionFixture, WebSocketClient) -> Unit>> = listOf(
            "error" to { _, client -> client.onError(IllegalStateException("simulated transport failure")) },
            "server close" to { fixture, _ -> fixture.closeConnectionsFromServer() },
            "disconnect" to { fixture, _ -> fixture.service.disconnect() },
            "dispose" to { fixture, _ -> fixture.service.dispose() }
        )
        closeWays.forEach { (label, close) ->
            withConnection { fixture ->
                val client = fixture.connect(41024)
                val result = fixture.service.requestExcellence("status")
                fixture.awaitFrame("EXCELLENCE")
                assertFalse(label, result.isDone)
                close(fixture, client)
                assertNull(label, result.get(5, TimeUnit.SECONDS))
                fixture.assertNoPendingExcellence()
            }
        }
    }

    @Test
    fun `retiring a socket fails only its own Excellence requests`() = withConnection { fixture ->
        val service = fixture.service
        val oldClient = fixture.connect(41025)
        val retired = service.requestExcellence("status")
        fixture.awaitFrame("EXCELLENCE")
        // Enter doConnect's swap path while the old transport is still registered.
        service.setField("connected", false)
        fixture.startConnection(41026)
        assertNull(retired.get(5, TimeUnit.SECONDS))
        fixture.assertNoPendingExcellence()
        assertTrue(closeWithin(oldClient))
        awaitUntil("Successor socket did not open") { service.isConnected() }
        for (source in listOf(oldClient, null)) {
            val refused = service.requestExcellence("stop", "rev", expectedSource = source)
            assertNull("Must refuse immediately", refused.getNow(JsonObject()))
            fixture.assertNoPendingExcellence()
        }
        val current = service.requestExcellence("status")
        val first = fixture.awaitFrame("EXCELLENCE", 1).getAsJsonObject("payload")
        assertEquals("status", first.get("action").asString)
        val reply = excellenceStatus(first.get("requestId").asString, "successor")
        oldClient.onClose(CloseFrame.NORMAL, "late close", true)
        oldClient.onMessage(reply)
        assertFalse(current.isDone)
        fixture.sendFrames(reply)
        assertEquals(excellencePayload(reply), current.get(5, TimeUnit.SECONDS))
        fixture.assertNoPendingExcellence()
    }

    @Test
    fun `concurrent Excellence changes correlate replies in reverse wire order`() = withConnection { fixture ->
        val service = fixture.service
        fixture.connect(41027)
        val calls = listOf("start", "stop").associateWith { action ->
            CompletableFuture.supplyAsync { service.requestExcellence(action, "rev") }
        }
        val replies = (0..1).map { index ->
            val payload = fixture.awaitFrame("EXCELLENCE", index).getAsJsonObject("payload")
            val action = payload.get("action").asString
            action to excellenceStatus(payload.get("requestId").asString, "after-$action")
        }
        fixture.sendFrames(*replies.reversed().map { it.second }.toTypedArray())
        replies.forEach { (action, reply) ->
            assertEquals(excellencePayload(reply), calls.getValue(action).get(5, TimeUnit.SECONDS).get(5, TimeUnit.SECONDS))
        }
        fixture.assertNoPendingExcellence()
    }

    @Test
    fun `a late response after timeout does not complete the retry`() = withConnection { fixture ->
        val service = fixture.service
        fixture.connect(41028)
        val timedOut = service.requestExcellence("status", timeoutMs = 200)
        val oldId = fixture.awaitExcellenceId()
        assertNull(timedOut.get(5, TimeUnit.SECONDS))
        fixture.assertNoPendingExcellence()

        val retry = service.requestExcellence("status")
        val reply = excellenceStatus(fixture.awaitExcellenceId(1), "fresh")
        fixture.sendFrames(excellenceStatus(oldId, "late"), reply)
        assertEquals(excellencePayload(reply), retry.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `cancelling an unanswered Excellence request cannot suppress timeout cleanup`() = withConnection { fixture ->
        val client = fixture.connect(41034)
        val call = fixture.service.requestExcellence("status", timeoutMs = 200)
        assertTrue(call.cancel(false))
        fixture.awaitFrame("EXCELLENCE")

        awaitUntil("Cancelled request remained pending after timeout") { fixture.pendingExcellenceCount() == 0 }
        assertTrue(client.isOpen)
    }

    @Test
    fun `malformed and wrong-id Excellence replies cannot complete a call`() = withConnection { fixture ->
        fixture.connect(41029)
        val call = fixture.service.requestExcellence("status")
        val id = fixture.awaitExcellenceId()
        val reply = excellenceStatus(id, "matched")
        fixture.sendFrames(
            """{"type":"EXCELLENCE_STATUS","payload":{"revision":"untagged"}}""",
            """{"type":"ERROR","message":"Unknown message type: EXCELLENCE"}""",
            excellenceStatus("wrong", "wrong id"),
            """{"type":"EXCELLENCE_STATUS","payload":{"requestId":42}}""",
            """{"type":"EXCELLENCE_STATUS","requestId":"$id","payload":[{"requestId":"$id"}]}""",
            reply
        )
        assertEquals(excellencePayload(reply), call.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `Excellence errors are private and do not disrupt readiness or board replies`() = withConnection { fixture ->
        val service = fixture.service
        val legacy = """{"type":"ERROR","message":"Unknown message type: EXCELLENCE"}"""
        val errors = CopyOnWriteArrayList<Pair<String, String>>()
        val daemonErrors = CopyOnWriteArrayList<DaemonError>()
        service.addListener(object : MoeStateListener {
            override fun onState(state: MoeState) {}
            override fun onStatus(connected: Boolean, message: String) {}
            override fun onError(operation: String, message: String) { errors.add(operation to message) }
            override fun onDaemonError(error: DaemonError) { daemonErrors.add(error) }
        })
        fixture.connect(41030)
        val readinessCall = service.requestExecutionReadiness()
        fixture.awaitFrame("GET_EXECUTION_READINESS")

        val tagged = service.requestExcellence("start", "rev")
        val id = fixture.awaitExcellenceId()
        fixture.sendFrames(legacy, """{"type":"ERROR","operation":"EXCELLENCE","requestId":"$id","message":"GET_EXECUTION_READINESS private details"}""")
        assertNull(tagged.get(5, TimeUnit.SECONDS))
        assertFalse(readinessCall.isDone)
        fixture.assertNoPendingExcellence()

        val unanswered = service.requestExcellence("status", timeoutMs = 300)
        fixture.awaitExcellenceId(1)
        fixture.sendFrames(
            legacy,
            readiness("""{"profile":"verified-local","ready":true,"missingCapabilities":[],"evaluatedAt":null}"""),
            """{"type":"STATE_SNAPSHOT","payload":{"project":{"id":"proj-1","name":"Moe"},"epics":[],"tasks":[]}}""",
            """{"type":"ERROR","operation":"GET_STATE","message":"boom"}"""
        )
        assertNull(unanswered.get(5, TimeUnit.SECONDS))
        assertEquals(
            ReadinessReply.Answered(ExecutionReadiness("verified-local", true, emptyList(), null)),
            readinessCall.get(5, TimeUnit.SECONDS)
        )
        awaitUntil("Generic error did not reach listeners") { daemonErrors.isNotEmpty() }
        assertEquals(listOf("GET_STATE" to "boom"), errors.toList())
        assertEquals(listOf(DaemonError("GET_STATE", null, null, "boom")), daemonErrors.toList())
        assertEquals("proj-1", service.getState()?.project?.id)
        fixture.assertNoPendingExcellence()
    }

    @Test
    fun `an Excellence reply sent on another project socket does not cross projects`() = withConnection { left ->
        withConnection { right ->
            left.connect(41031)
            right.connect(41032)
            val leftCall = left.service.requestExcellence("status")
            val rightCall = right.service.requestExcellence("status")
            val leftReply = excellenceStatus(left.awaitExcellenceId(), "left")
            val rightReply = excellenceStatus(right.awaitExcellenceId(), "right")
            left.sendFrames(rightReply, leftReply)
            assertEquals(excellencePayload(leftReply), leftCall.get(5, TimeUnit.SECONDS))
            assertFalse(rightCall.isDone)
            right.sendFrames(rightReply)
            assertEquals(excellencePayload(rightReply), rightCall.get(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun `an Excellence completion can make another request outside the socket lock`() = withConnection { fixture ->
        val service = fixture.service
        fixture.connect(41033)
        val result = service.requestExcellence("status").thenCompose {
            assertFalse((service.field("wsLock") as ReentrantLock).isHeldByCurrentThread)
            service.requestExcellence("stop", "rev")
        }
        fixture.sendFrames(excellenceStatus(fixture.awaitExcellenceId(), "rev"))
        val reply = excellenceStatus(fixture.awaitExcellenceId(1), "stopped")
        fixture.sendFrames(reply)
        assertEquals(excellencePayload(reply), result.get(5, TimeUnit.SECONDS))
        fixture.assertNoPendingExcellence()
    }

    @Test
    fun `a readiness reply completes the request as Answered`() = withConnection { fixture ->
        fixture.connect(41012)
        fixture.answerReadiness(readiness(
            """{"profile":"verified-local","ready":false,"missingCapabilities":["isolated-check-vm"],"evaluatedAt":"2026-11-01T00:00:00.000Z"}"""
        ))

        val reply = fixture.service.requestExecutionReadiness().get(5, TimeUnit.SECONDS)

        assertEquals(
            ReadinessReply.Answered(ExecutionReadiness("verified-local", false, listOf("isolated-check-vm"), "2026-11-01T00:00:00.000Z")),
            reply
        )
        assertEquals(JsonParser.parseString("""{"refresh":true}"""), fixture.awaitFrame("GET_EXECUTION_READINESS").get("payload"))

        // A ready answer with a null evaluatedAt; an unknown additive key is ignored.
        fixture.answerReadiness(readiness("""{"profile":"verified-local","ready":true,"missingCapabilities":[],"evaluatedAt":null,"extra":1}"""))
        assertEquals(
            ReadinessReply.Answered(ExecutionReadiness("verified-local", true, emptyList(), null)),
            fixture.service.requestExecutionReadiness().get(5, TimeUnit.SECONDS)
        )
    }

    @Test
    fun `a malformed readiness reply is Failed MALFORMED, never Answered`() = withConnection { fixture ->
        fixture.connect(41013)
        val cases = mapOf(
            "missing evaluatedAt" to readiness("""{"profile":"verified-local","ready":true,"missingCapabilities":[]}"""),
            "unknown profile" to readiness("""{"profile":"bogus","ready":true,"missingCapabilities":[],"evaluatedAt":null}"""),
            "string ready" to readiness("""{"profile":"legacy","ready":"true","missingCapabilities":[],"evaluatedAt":null}"""),
            "numeric ready" to readiness("""{"profile":"legacy","ready":1,"missingCapabilities":[],"evaluatedAt":null}"""),
            "number in missing" to readiness("""{"profile":"legacy","ready":false,"missingCapabilities":[1],"evaluatedAt":null}"""),
            "numeric evaluatedAt" to readiness("""{"profile":"legacy","ready":false,"missingCapabilities":[],"evaluatedAt":5}"""),
            "ready with missing ids" to readiness("""{"profile":"verified-local","ready":true,"missingCapabilities":["x"],"evaluatedAt":null}"""),
            "array payload" to """{"type":"EXECUTION_READINESS","payload":[true]}""",
            "no payload" to """{"type":"EXECUTION_READINESS"}"""
        )
        for ((label, message) in cases) {
            fixture.answerReadiness(message)
            assertEquals(label, FAILED_MALFORMED, fixture.service.requestExecutionReadiness().get(5, TimeUnit.SECONDS))
        }
    }

    @Test
    fun `a frame queued without a write demand stays unsent until flush re-arms it`() = withConnection { fixture ->
        fixture.connect(41019)
        val pending = fixture.service.requestExecutionReadiness()
        fixture.awaitFrame("GET_EXECUTION_READINESS")
        val conn = fixture.serverConnection()
        fixture.strand(conn, readiness("""{"profile":"verified-local","ready":true,"missingCapabilities":[],"evaluatedAt":null}"""))

        // The control: nothing else writes on this connection, so no write demand comes and the frame stays queued.
        Thread.sleep(300)
        assertFalse("A stranded frame must not leave on its own", pending.isDone)

        assertTrue("flush must drain the stranded frame", fixture.flush(conn))
        assertEquals(
            ReadinessReply.Answered(ExecutionReadiness("verified-local", true, emptyList(), null)),
            pending.get(5, TimeUnit.SECONDS)
        )
    }

    @Test
    fun `a reply the loopback server strands still answers the request`() = withConnection { fixture ->
        fixture.connect(41020)
        // Every answer is queued the way the race leaves it, so only the fixture's flush can deliver it.
        fixture.enqueue = fixture::strand
        fixture.answerReadiness(readiness("""{"profile":"verified-local","ready":true,"missingCapabilities":[],"evaluatedAt":null}"""))

        assertEquals(
            ReadinessReply.Answered(ExecutionReadiness("verified-local", true, emptyList(), null)),
            fixture.service.requestExecutionReadiness().get(5, TimeUnit.SECONDS)
        )
    }

    @Test
    fun `only a readiness error fails the request, without a generic notification`() = withConnection { fixture ->
        val errors = CopyOnWriteArrayList<String>()
        fixture.service.addListener(object : MoeStateListener {
            override fun onState(state: MoeState) {}
            override fun onStatus(connected: Boolean, message: String) {}
            override fun onError(operation: String, message: String) { errors.add("$operation: $message") }
        })
        fixture.connect(41014)
        for (error in listOf(
            """{"type":"ERROR","operation":"GET_EXECUTION_READINESS","message":"GET_EXECUTION_READINESS failed"}""",
            """{"type":"ERROR","message":"Unknown message type: GET_EXECUTION_READINESS"}"""
        )) {
            fixture.answerReadiness(error)
            assertEquals(error, ReadinessReply.Failed(ReadinessFailure.DAEMON_ERROR), fixture.service.requestExecutionReadiness().get(5, TimeUnit.SECONDS))
        }
        assertEquals(emptyList<String>(), errors.toList())

        fixture.answerReadiness("""{"type":"ERROR","operation":"GET_STATE","message":"boom"}""")
        assertEquals(FAILED_TIMEOUT, fixture.service.requestExecutionReadiness(300).get(5, TimeUnit.SECONDS))
        awaitUntil("The unrelated error keeps today's handling") { errors.contains("GET_STATE: boom") }
    }

    @Test
    fun `an unanswered request times out and leaves the pending set`() = withConnection { fixture ->
        fixture.connect(41015)

        assertEquals(FAILED_TIMEOUT, fixture.service.requestExecutionReadiness(300).get(5, TimeUnit.SECONDS))
        awaitUntil("A completed request must leave the pending set") {
            (fixture.service.field("pendingReadiness") as Collection<*>).isEmpty()
        }
    }

    @Test
    fun `a disconnect or socket error fails pending requests as DISCONNECTED`() = withConnection { fixture ->
        val client = fixture.connect(41016)
        val byError = fixture.service.requestExecutionReadiness()
        client.onError(IllegalStateException("simulated transport failure"))
        assertEquals(FAILED_DISCONNECTED, byError.get(5, TimeUnit.SECONDS))

        fixture.connect(41017)
        val byDisconnect = fixture.service.requestExecutionReadiness()
        fixture.service.disconnect()
        assertEquals(FAILED_DISCONNECTED, byDisconnect.get(5, TimeUnit.SECONDS))

        fixture.connect(41018)
        val byServerClose = fixture.service.requestExecutionReadiness()
        fixture.closeConnectionsFromServer()
        assertEquals(FAILED_DISCONNECTED, byServerClose.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `a never-connected service fails at once as NOT_CONNECTED and sends nothing`() = withConnection { fixture ->
        val future = fixture.service.requestExecutionReadiness()

        assertTrue(future.isDone)
        assertEquals(ReadinessReply.Failed(ReadinessFailure.NOT_CONNECTED), future.get())
        assertEquals(emptyList<String>(), fixture.frames.toList())
    }

    @Test
    fun `DAEMON_SHUTTING_DOWN follows the restarted daemon that daemon json names, and starts none`() = withConnection { fixture ->
        val root = Files.createTempDirectory("moe-follow").toFile().also { File(it, ".moe").mkdirs() }
        val starts = injectSupervisor(fixture.service, root)
        val restarted = LoopbackDaemon()
        try {
            fixture.connect(41050)
            // The crashed daemon's supervisor restarted it on another port and rewrote daemon.json.
            File(root, ".moe/daemon.json").writeText(Gson().toJson(DaemonInfo(restarted.port, 41051, "now", "")))
            val conn = fixture.serverConnection()
            conn.send("""{"type":"DAEMON_SHUTTING_DOWN"}""")
            fixture.flush(conn)
            conn.close()

            awaitUntil("The service did not follow the restarted daemon") {
                fixture.service.isConnected() && (fixture.service.field("clientDaemonInfo") as DaemonInfo?)?.port == restarted.port
            }
            assertEquals("The follow starts no daemon", 0, starts.get())
        } finally {
            fixture.service.dispose()
            restarted.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun `following a shut-down daemon starts none and gives up after its bounded window`() = withConnection { fixture ->
        val root = Files.createTempDirectory("moe-follow-gone").toFile().also { File(it, ".moe").mkdirs() }
        val starts = injectSupervisor(fixture.service, root)
        val statuses = CopyOnWriteArrayList<Pair<Boolean, String>>()
        fixture.service.addListener(object : MoeStateListener {
            override fun onState(state: MoeState) {}
            override fun onStatus(connected: Boolean, message: String) { statuses.add(connected to message) }
        })
        try {
            fixture.service.setField("followingDaemonRestart", true)
            fixture.service.call("scheduleReconnect")
            // The first attempt, 1 s later, finds no daemon.json: it starts nothing and waits for the next one.
            awaitUntil("The first follow attempt did not schedule the next") { (false to "Reconnecting... (2/10)") in statuses }
            assertEquals(0, starts.get())

            fixture.service.setField("reconnectAttempts", 10)
            fixture.service.call("rejoinRestartedDaemon")
            assertEquals(false to "The daemon shut down and did not come back. Use Restart Daemon to start it.", statuses.last())
            assertEquals(0, starts.get())
            assertFalse(fixture.service.isConnected())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `the follow waits 1, 2 and 4 s, then 8 s, so ten attempts cover the supervisor's restart minute`() {
        val delays = (1..10).map { MoeProjectService.followDelayMs(it) }
        assertEquals(listOf(1_000L, 2_000L, 4_000L) + List(7) { 8_000L }, delays)
        assertTrue("${delays.sum()} ms", delays.sum() >= 60_000L)
    }

    @Test
    fun `an unreadable frame leaves a live board connected`() = withConnection { fixture ->
        val statuses = CopyOnWriteArrayList<Pair<Boolean, String>>()
        val applied = CountDownLatch(1)
        fixture.service.addListener(object : MoeStateListener {
            override fun onState(state: MoeState) { applied.countDown() }
            override fun onStatus(connected: Boolean, message: String) { statuses.add(connected to message) }
        })
        fixture.connect(41052)
        val conn = fixture.serverConnection()
        conn.send("not json")
        conn.send("""{"type":"STATE_SNAPSHOT","payload":{"project":{"id":"proj-1","name":"Moe"},"epics":[],"tasks":[]}}""")
        fixture.flush(conn)

        assertTrue("The frame after the unreadable one was not applied", applied.await(5, TimeUnit.SECONDS))
        assertTrue(fixture.service.isConnected())
        assertEquals(listOf(true to "Connected"), statuses.toList())
    }

    @Test
    fun `a reconnect scheduled after dispose shut the scheduler down is dropped, not thrown`() = withConnection { fixture ->
        // dispose() shuts the scheduler down; a socket callback past scheduleReconnect's checks must not throw.
        (fixture.service.field("scheduler") as ScheduledExecutorService).shutdown()

        fixture.service.call("scheduleReconnect")

        assertEquals(null, fixture.service.field("reconnectFuture"))
    }

    private fun runningExcellence(id: String) = JsonParser.parseString("""{"requestId":"$id","role":"excellence",
        "revision":"rev","status":"running","budget":{"maxBatches":16,"batchesUsed":5,"maxModelCalls":0}}""").asJsonObject

    private enum class Race { DISCONNECT, STATUS_REPLY, STOP_REPLY, STOP_CLICK }
    @Test fun `queued reply loses authority even before disconnect notification`() = turnover(Race.DISCONNECT)
    @Test fun `queued reply from retired socket cannot enable changes`() = turnover(Race.STATUS_REPLY)
    @Test fun `queued reply to Stop cannot refresh inventory on successor`() = turnover(Race.STOP_REPLY)
    @Test fun `stale Stop click cannot use displayed revision on successor`() = turnover(Race.STOP_CLICK)

    private fun turnover(race: Race) = withConnection(invokeLater = {}) { fixture ->
        fixture.connect(41054)
        val actions = mutableListOf<String>()
        lateinit var panel: ExcellencePanel
        fun edt(block: ExcellencePanel.() -> Unit) = invokeAndWait { panel.block() }
        invokeAndWait {
            panel = ExcellencePanel(fixture.service) { action, _, _, _ ->
                actions.add(action)
                CompletableFuture.completedFuture(runningExcellence("same-revision"))
            }
            if (race == Race.STOP_REPLY || race == Race.STOP_CLICK) panel.refresh.doClick(0)
        }
        edt {
            when (race) {
                Race.STOP_REPLY -> stop.doClick(0)
                Race.STOP_CLICK -> assertTrue(stop.isEnabled)
                else -> refresh.doClick(0)
            }
            fixture.service.disconnect()
            if (race != Race.DISCONNECT) fixture.connect(41055)
            if (race == Race.STOP_CLICK) stop.doClick(0)
        }
        edt {
            assertEquals(if (race == Race.STOP_REPLY) listOf("status", "stop") else listOf("status"), actions)
            assertTrue(output.text, refresh.isEnabled && !stop.isEnabled && !start.isEnabled && !restart.isEnabled)
            assertFalse(output.text.contains("running"))
            if (race != Race.DISCONNECT) refresh.doClick(0)
        }
        edt {
            if (race != Race.DISCONNECT) assertTrue(stop.isEnabled && restart.isEnabled)
            dispose()
        }
    }

    // Use the IDE's modal stack and the same accepts() gate as NonBlockingFlushQueue.
    // Its full event pump needs the IDE launcher's java.desktop module opens.
    private fun modalDispatcher(): Application {
        val locks = ThreadingSupport::class.java
        LaterInvocator.initializeNonBlockingFlushQueue(
            Proxy.newProxyInstance(locks.classLoader, arrayOf(locks)) { _, _, _ -> false } as ThreadingSupport)
        val app = Application::class.java
        return Proxy.newProxyInstance(app.classLoader, arrayOf(app)) { _, m, args ->
            when (m.name) {
                "getAnyModalityState" -> AnyModalityState.ANY
                "invokeLater" -> invokeLater {
                    val mode = args!!.getOrNull(1) as? ModalityState ?: ModalityState.nonModal()
                    if (LaterInvocator.getCurrentModalityState().accepts(mode)) (args[0] as Runnable).run()
                }
                else -> if (m.returnType == Boolean::class.java) false else null
            }
        } as Application
    }

    @Test
    fun `idle Excellence controls lose authority while Settings is still modal`() = withConnection(null) { fixture ->
        val original = ApplicationManager.getApplication()
        val dispatcher = modalDispatcher()
        invokeAndWait { LaterInvocator.enterModal(this) }
        try {
            ApplicationManager.setApplication(dispatcher)
            fixture.connect(41053)
            lateinit var panel: ExcellencePanel
            val running = CountDownLatch(1)
            invokeAndWait {
                panel = ExcellencePanel(fixture.service)
                panel.stop.addPropertyChangeListener("enabled") { if (panel.stop.isEnabled) running.countDown() }
                panel.refresh.doClick(0)
            }
            try {
                val reply = runningExcellence(fixture.awaitExcellenceId())
                fixture.sendFrames("""{"type":"EXCELLENCE_STATUS","payload":$reply}""")
                assertTrue("Panel never showed running", running.await(5, TimeUnit.SECONDS))
                invokeAndWait { assertTrue(panel.restart.isEnabled && panel.refresh.isEnabled) }
                fixture.closeConnectionsFromServer()
                // onClose posts its status before scheduling reconnect; drain the EDT after that post.
                awaitUntil("Socket did not close") { fixture.service.field("reconnectFuture") != null }
                invokeAndWait {
                    assertFalse("Disconnect was held by the dialog", panel.stop.isEnabled || panel.restart.isEnabled)
                    assertFalse(panel.output.text.contains("running"))
                }
            } finally {
                invokeAndWait { panel.dispose() }
            }
        } finally {
            ApplicationManager.setApplication(original)
            invokeAndWait { LaterInvocator.leaveModal(this) }
        }
    }

    /** Runs [test] on a panel over the real service. The panel exists before the connection and is always disposed. */
    private fun withDashboard(
        pid: Int,
        create: (MoeProjectService) -> ExcellencePanel = { ExcellencePanel(it) },
        test: (ConnectionFixture, ExcellencePanel) -> Unit
    ) = withConnection { fixture ->
        val errors = CopyOnWriteArrayList<String>()
        fixture.service.addListener(object : MoeStateListener {
            override fun onState(state: MoeState) {}
            override fun onStatus(connected: Boolean, message: String) {}
            override fun onError(operation: String, message: String) { errors.add(message) }
            override fun onDaemonError(error: DaemonError) { errors.add(error.message) }
        })
        lateinit var panel: ExcellencePanel
        invokeAndWait { panel = create(fixture.service) }
        try {
            fixture.connect(pid)
            assertEquals("Connecting must not request a status", UNAVAILABLE, panel.settled())
            test(fixture, panel)
            assertEquals("An Excellence error reached a generic listener", emptyList<String>(), errors.toList())
        } finally {
            invokeAndWait { panel.dispose() }
        }
    }

    /** Waits, off the EDT, until the panel's requests have ended. Returns its report after checking all it shows for leaks. */
    private fun ExcellencePanel.settled(): String {
        lateinit var report: String
        lateinit var shown: String
        awaitUntil("The panel is still waiting for a reply") {
            var idle = false
            invokeAndWait { idle = refresh.isEnabled; report = output.text; shown = shownText() }
            idle
        }
        assertFalse(shown, "SECRET" in shown || "<html>" in shown)
        return report
    }

    /** Every text and tooltip of this component and its children. */
    private fun Component.shownText(): String = listOfNotNull(
        (this as? JComponent)?.toolTipText, (this as? JLabel)?.text, (this as? AbstractButton)?.text, (this as? JTextComponent)?.text
    ).plus((this as? Container)?.components.orEmpty().map { it.shownText() }).joinToString("\n")

    private val oldPin = "sha256:" + "a".repeat(64)
    private val newPin = "sha256:" + "b".repeat(64)
    private val finding = "sha256:" + "c".repeat(64)
    private val draft = "exc-" + "d".repeat(60)
    private val group = """{"identity":"$oldPin","severity":"warning","fingerprint":"$finding","invocationCount":2}"""
    /** The report on three runs of the tool as it was at [oldPin]: two finished, one unavailable. */
    private val oldRuns = """{"coverage":{"selected":3,"complete":2,"unavailable":1},"groups":[$group],"truncated":false,
        "runtimes":[{"identity":"$oldPin","durationMs":1200},{"identity":"$oldPin","durationMs":null}],
        "proposals":[{"toolId":"$draft","version":"1.0.0","source":$group}],"proposalsTruncated":false}"""

    /** A daemon status for [ConnectionFixture.answerExcellence]. Only the reply to a status request has an inventory. */
    private fun excellence(revision: String, state: String, used: Int, max: Int, tool: String? = null, report: String = "null") =
        """{"type":"EXCELLENCE_STATUS","payload":{"requestId":"REQUEST_ID","role":"excellence","revision":"$revision","status":"$state",
            "budget":{"maxBatches":$max,"batchesUsed":$used,"maxModelCalls":0},"report":$report,"unavailable":false
            ${tool?.let { ""","inventory":[$it]""" }.orEmpty()}}}"""

    @Test
    fun `Excellence controls act on the revision they show and keep today's grants apart from old runs`() = withDashboard(41056) { fixture, panel ->
        val (idle, active, paused) = (1..3).map { "excellence-" + "$it".repeat(32) }
        val sources = (1..3).map { "inv-" + "$it".repeat(32) }
        val approved = """{"id":"lint","version":"1.0.0","identity":"$oldPin","trust":"approved"}"""
        val disabled = """{"id":"lint","version":"2.0.0","identity":"$newPin","trust":"disabled"}"""
        fixture.answerExcellence(listOf(
            excellence(idle, "stopped", 0, 16, approved),
            // The panel follows each change with a status request of its own.
            excellence(active, "running", 0, 2), excellence(active, "running", 0, 2, approved),
            excellence(active, "running", 1, 2, disabled, oldRuns),
            excellence(paused, "stopped", 0, 16), excellence(paused, "stopped", 0, 16, disabled),
            """{"type":"ERROR","operation":"EXCELLENCE","requestId":"REQUEST_ID","message":"<html>SECRET"}"""
        ).map { it.replace("{", """{"log":"<html>SECRET",""") }) // Every object also has a field the panel does not know.
        invokeAndWait { panel.budget.text = "2"; panel.ids.text = sources.joinToString() }

        val shown = with(panel) { listOf(refresh, start, refresh, stop, refresh) }.map { button ->
            invokeAndWait { button.doClick(0) }
            panel.settled()
        }

        assertEquals(
            listOf("stopped    Batches: 0/16", "running    Batches: 0/2", "running    Batches: 1/2", "stopped    Batches: 0/16")
                .map { "Project Excellence: $it    Model calls allowed: 0" } + UNAVAILABLE,
            shown.map { it.lines().first() }
        )
        invokeAndWait { assertFalse(with(panel) { start.isEnabled || stop.isEnabled || restart.isEnabled }) }
        val (grants, history) = shown[2].split("Historical advisory pins")
        assertTrue(grants, "lint 2.0.0 disabled $newPin" in grants && oldPin !in grants)
        assertFalse(history, newPin in history)
        for (fact in listOf(
            "2/3 complete, 1 unavailable", "$oldPin 1200 ms", "$oldPin unknown", "$oldPin warning $finding x2", "$draft 1.0.0 x2",
            "review only, not board proposals", "Accepted/rejected: unavailable", "Savings: unknown"
        )) assertTrue("No $fact in $history", fact in history)

        val sent = fixture.frameObjects().groupBy({ it["type"].asString }, { it["payload"].asJsonObject })
        assertEquals("No task, agent or settings writes", setOf("CLIENT_HELLO", "GET_STATE", "EXCELLENCE"), sent.keys)
        assertEquals(
            JsonParser.parseString("""[{"action":"status"},
                {"action":"start","ifRevision":"$idle","maxBatches":2,"invocationIds":${Gson().toJson(sources)}}, {"action":"status"},
                {"action":"status"}, {"action":"stop","ifRevision":"$active"}, {"action":"status"}, {"action":"status"}]""").asJsonArray.toList(),
            sent.getValue("EXCELLENCE").onEach { it.remove("requestId") }
        )
    }

    @Test
    fun `an old daemon's refusal leaves Excellence unavailable and the board live`() = withDashboard(41057, { service ->
        // The refusal names no request, so only the request's own timeout ends it.
        ExcellencePanel(service) { action, revision, batches, ids -> service.requestExcellence(action, revision, batches, ids, timeoutMs = 300) }
    }) { fixture, panel ->
        invokeAndWait { panel.refresh.doClick(0) }
        fixture.awaitExcellenceId()
        fixture.sendFrames(
            """{"type":"ERROR","message":"Unknown message type: EXCELLENCE"}""",
            """{"type":"STATE_SNAPSHOT","payload":{"project":{"id":"proj-1","name":"Moe"},"epics":[],"tasks":[]}}"""
        )

        awaitUntil("The board did not update after the refusal") { fixture.service.getState()?.project?.id == "proj-1" }
        assertEquals(UNAVAILABLE, panel.settled())
        invokeAndWait { assertFalse(with(panel) { start.isEnabled || stop.isEnabled || restart.isEnabled }) }
    }

    /** A second loopback endpoint: the daemon its supervisor restarted. */
    private class LoopbackDaemon : AutoCloseable {
        private val started = CountDownLatch(1)
        private val server = object : WebSocketServer(InetSocketAddress("127.0.0.1", 0), 1) {
            override fun onStart() { started.countDown() }
            override fun onOpen(conn: WebSocket?, handshake: ClientHandshake?) {}
            override fun onMessage(conn: WebSocket?, message: String?) {}
            override fun onClose(conn: WebSocket?, code: Int, reason: String?, remote: Boolean) {}
            override fun onError(conn: WebSocket?, ex: Exception?) {}
        }
        val port: Int get() = server.port

        init {
            server.start()
            assertTrue("The restarted loopback daemon did not start", started.await(5, TimeUnit.SECONDS))
        }

        override fun close() = server.stop(1000)
    }

    private fun withConnection(
        invokeLater: ((() -> Unit) -> Unit)? = { action -> action() },
        test: (ConnectionFixture) -> Unit
    ) {
        MoeProjectRegistry.clearDaemonRefCountsForTest()
        val fixture = ConnectionFixture(invokeLater)
        try {
            test(fixture)
        } finally {
            fixture.close()
            MoeProjectRegistry.clearDaemonRefCountsForTest()
        }
    }

    private class ConnectionFixture(invokeLater: ((() -> Unit) -> Unit)?) {
        val service = MoeProjectService(fakeProject(), invokeLater)
        val closed = CountDownLatch(1)
        /** Every frame the loopback server received, in arrival order. */
        val frames = CopyOnWriteArrayList<String>()
        /** Answers a received frame; null sends nothing. */
        @Volatile var reply: (String) -> String? = { null }
        /** Queues an answer on the server connection; a test swaps in [strand] to replay the race deterministically. */
        @Volatile var enqueue: (WebSocket, String) -> Unit = { conn, text -> conn.send(text) }
        private val started = CountDownLatch(1)
        private val clients = mutableListOf<WebSocketClient>()
        private val server = object : WebSocketServer(InetSocketAddress("127.0.0.1", 0), 1) {
            override fun onStart() { started.countDown() }
            override fun onOpen(conn: WebSocket?, handshake: ClientHandshake?) {}
            override fun onMessage(conn: WebSocket?, message: String?) {
                if (message == null) return
                frames.add(message)
                val answer = reply(message) ?: return
                val socket = conn ?: return
                this@ConnectionFixture.enqueue(socket, answer)
                this@ConnectionFixture.flush(socket)
            }
            override fun onClose(conn: WebSocket?, code: Int, reason: String?, remote: Boolean) {
                closed.countDown()
            }
            override fun onError(conn: WebSocket?, ex: Exception?) {}
        }

        init {
            server.start()
            assertTrue("Loopback server did not start", started.await(5, TimeUnit.SECONDS))
        }

        fun connect(pid: Int) = startConnection(pid).also {
            pollUntil(5_000) { service.isConnected() && service.field("refreshFuture") != null }
            assertTrue("Service did not connect to loopback server", service.isConnected())
            assertTrue("Connection callback did not finish", service.field("refreshFuture") != null)
        }

        fun startConnection(pid: Int): WebSocketClient {
            val method = MoeProjectService::class.java.getDeclaredMethod("doConnect", DaemonInfo::class.java)
            method.isAccessible = true
            method.invoke(service, DaemonInfo(server.port, pid, "now", ""))
            return (service.field("wsClient") as WebSocketClient).also { clients.add(it) }
        }

        fun frameObjects(): List<JsonObject> = frames.map { JsonParser.parseString(it).asJsonObject }

        /** Bounded wait for the received frame of [type] at [index], counting from zero. */
        fun awaitFrame(type: String, index: Int = 0): JsonObject {
            fun received() = frameObjects().filter { it.get("type").asString == type }.getOrNull(index)
            pollUntil(5_000) { received() != null }
            return received() ?: throw AssertionError("No $type frame within 5 s; got ${frames.toList()}")
        }

        fun awaitExcellenceId(index: Int = 0): String =
            awaitFrame("EXCELLENCE", index).getAsJsonObject("payload").get("requestId").asString

        fun pendingExcellenceCount(): Int {
            val lock = service.field("wsLock") as ReentrantLock
            return lock.withLock { (service.field("pendingExcellence") as Map<*, *>).size }
        }

        fun assertNoPendingExcellence() = assertEquals(0, pendingExcellenceCount())

        fun sendFrames(vararg messages: String) {
            val conn = serverConnection()
            messages.forEach { conn.send(it) }
            assertTrue("The server did not flush its replies", flush(conn))
        }

        /** The daemon side hangs up: the client sees onClose. */
        fun closeConnectionsFromServer() = server.connections.forEach { it.close() }

        /** The server side of the fixture's one open connection. */
        fun serverConnection(): WebSocket = server.connections.single()

        /**
         * Re-arms [conn]'s write demand until the server has written everything queued on it, for at most 2 s, and
         * returns whether the queue drained.
         *
         * Root cause of the malformed-readiness flake (task-8784d35d): Java-WebSocket 1.6.0's WebSocketServer can
         * leave a sent frame queued while the connection's selection key is back on OP_READ. send() queues the frame
         * and sets OP_READ|OP_WRITE, the selector's doWrite sets OP_READ alone once it finds the queue empty, and
         * nothing orders the two. The frame then waits for the next write demand on that connection. This server
         * writes nothing but its answers, so a stranded answer never left and the request's get(5, SECONDS) timed out.
         * A standalone harness on the same jar stranded about 1 reply in 6,600, every time with one frame queued and
         * interestOps OP_READ, and one more onWriteDemand delivered it at once. Production is not exposed: the plugin
         * talks to the Node daemon, never to this server.
         */
        fun flush(conn: WebSocket): Boolean {
            val queue = (conn as WebSocketImpl).outQueue
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
            while (queue.isNotEmpty() && System.nanoTime() < deadline) {
                server.onWriteDemand(conn)
                Thread.sleep(1)
            }
            return queue.isEmpty()
        }

        /** Queues [text] on [conn] with no write demand: the stranded state [flush] exists for. */
        fun strand(conn: WebSocket, text: String) {
            val impl = conn as WebSocketImpl
            impl.draft.createFrames(text, false).forEach { impl.outQueue.put(impl.draft.createBinaryFrame(it)) }
        }

        /** Answers only GET_EXECUTION_READINESS, with [message]. */
        fun answerReadiness(message: String) {
            reply = { frame -> message.takeIf { frame.contains("\"GET_EXECUTION_READINESS\"") } }
        }

        /** Answers each EXCELLENCE request with the next of [answers], after a late repeat of the answer before it. */
        fun answerExcellence(answers: List<String>) {
            val next = ArrayDeque(answers)
            var late: String? = null
            enqueue = { conn, text -> late?.let { conn.send(it) }; conn.send(text); late = text }
            reply = { frame ->
                val request = JsonParser.parseString(frame).asJsonObject
                next.takeIf { request["type"].asString == "EXCELLENCE" }?.removeFirstOrNull()
                    ?.replace("REQUEST_ID", request.getAsJsonObject("payload")["requestId"].asString)
            }
        }

        fun close() {
            service.dispose()
            // Bounded and non-throwing: a stuck close must not hang the gate or mask the test's own failure.
            clients.forEach { closeWithin(it) }
            server.stop(1000)
        }
    }

    companion object {
        private const val HELLO = """{"protocolVersion":1,"capabilities":{"planRevisions":true,"verifiedLocal":true}}"""
        private val FAILED_MALFORMED = ReadinessReply.Failed(ReadinessFailure.MALFORMED)
        private val FAILED_TIMEOUT = ReadinessReply.Failed(ReadinessFailure.TIMEOUT)
        private val FAILED_DISCONNECTED = ReadinessReply.Failed(ReadinessFailure.DISCONNECTED)
        private const val UNAVAILABLE = "Project Excellence unavailable. Refresh for current status."

        private fun readiness(payload: String) = """{"type":"EXECUTION_READINESS","payload":$payload}"""

        private fun excellenceStatus(id: String, revision: String) =
            """{"type":"EXCELLENCE_STATUS","payload":{"requestId":"$id","revision":"$revision"}}"""

        private fun excellencePayload(reply: String) = JsonParser.parseString(reply).asJsonObject.get("payload")

        private const val CLOSE_TIMEOUT_MS = 3_000L
        private const val FORCE_TIMEOUT_MS = 1_000L

        /** Polls [condition] every 10 ms for up to [timeoutMs]; never asserts. Returns the final result. */
        private fun pollUntil(timeoutMs: Long, condition: () -> Boolean): Boolean {
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
            while (!condition() && System.nanoTime() < deadline) Thread.sleep(10)
            return condition()
        }

        /**
         * Bounded replacement for Java-WebSocket's untimed `closeBlocking()`. That call waits on a latch
         * that is counted down only in onWebsocketClose, so it hangs forever for a client that never
         * opened (close() is then a no-op) or whose close handshake the peer never finishes. This polls
         * the engine state instead: close(), wait up to [timeoutMs] for isClosed, then drop the
         * connection with closeConnection(ABNORMAL_CLOSE) and wait [FORCE_TIMEOUT_MS] more. Returns
         * whether the client ended up closed; exceptions from close are logged, never thrown.
         */
        private fun closeWithin(client: WebSocketClient, timeoutMs: Long = CLOSE_TIMEOUT_MS): Boolean {
            try {
                client.close()
            } catch (e: Exception) {
                System.err.println("MoeProjectConnectionTest: close() threw on ${client.uri}: $e")
            }
            if (pollUntil(timeoutMs) { client.isClosed }) return true
            try {
                client.closeConnection(CloseFrame.ABNORMAL_CLOSE, "test teardown: close timed out")
            } catch (e: Exception) {
                System.err.println("MoeProjectConnectionTest: closeConnection() threw on ${client.uri}: $e")
            }
            if (pollUntil(FORCE_TIMEOUT_MS) { client.isClosed }) return true
            System.err.println(
                "MoeProjectConnectionTest: abandoned WebSocket client ${client.uri} in state ${client.readyState} " +
                    "after ${timeoutMs + FORCE_TIMEOUT_MS} ms"
            )
            return false
        }

        private fun awaitUntil(message: String, condition: () -> Boolean) = assertTrue(message, pollUntil(5_000, condition))

        private fun MoeProjectService.field(name: String): Any? =
            MoeProjectService::class.java.getDeclaredField(name).apply { isAccessible = true }.get(this)

        private fun MoeProjectService.setField(name: String, value: Any) =
            MoeProjectService::class.java.getDeclaredField(name).apply { isAccessible = true }.set(this, value)

        private fun MoeProjectService.call(name: String) {
            MoeProjectService::class.java.getDeclaredMethod(name).apply { isAccessible = true }.invoke(this)
        }

        /** Points [service] at [root]'s daemon.json, with every pid alive and port open; counts each daemon start, which fails. */
        private fun injectSupervisor(service: MoeProjectService, root: File): AtomicInteger {
            val starts = AtomicInteger()
            val supervisor = MoeDaemonSupervisor(
                root.canonicalPath, "Follow Test", portProbe = { _, _ -> true }, processAliveProbe = { true },
                processStarter = { starts.incrementAndGet(); error("must not start a daemon") },
                profile = { RuntimeProfile.LEGACY }, docSync = { _, _ -> }
            )
            MoeProjectService::class.java.getDeclaredField("daemonSupervisor").apply { isAccessible = true }.set(service, supervisor)
            return starts
        }

        private fun fakeProject(): IdeaProject = Proxy.newProxyInstance(
            IdeaProject::class.java.classLoader,
            arrayOf(IdeaProject::class.java)
        ) { proxy, method, args ->
            when (method.name) {
                "getName" -> "Connection Test"
                "getBasePath", "getService" -> null
                "isDisposed" -> false
                "toString" -> "ConnectionTestProject"
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.firstOrNull()
                else -> null
            }
        } as IdeaProject
    }
}
