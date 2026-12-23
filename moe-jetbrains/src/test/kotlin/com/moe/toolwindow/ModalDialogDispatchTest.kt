package com.moe.toolwindow

import com.google.gson.Gson
import com.google.gson.JsonParser
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.ThreadingSupport
import com.intellij.openapi.application.ex.ApplicationEx
import com.intellij.openapi.application.impl.AnyModalityState
import com.intellij.openapi.application.impl.LaterInvocator
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.util.Condition
import com.intellij.ui.ComponentUtil
import com.moe.model.Epic
import com.moe.model.MoeState
import com.moe.services.DaemonError
import com.moe.services.MoeMessageDispatcher
import com.moe.services.MoeProjectService
import com.moe.services.MoeStateListener
import com.moe.util.MoeBundle
import com.moe.util.MoeJson
import org.java_websocket.client.WebSocketClient
import org.java_websocket.handshake.ServerHandshake
import org.junit.Test
import java.awt.event.ActionEvent
import java.io.File
import java.lang.reflect.Proxy
import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit.SECONDS
import javax.swing.Action
import javax.swing.JComboBox
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.SwingUtilities.invokeAndWait
import javax.swing.SwingUtilities.isEventDispatchThread
import kotlin.system.exitProcess

class ModalDialogDispatchTest {
    // Isolate the global SDK flush queue and the module opens needed by real headless DialogWrappers.
    @Test
    fun `daemon events reach open dialogs through the application queue`() {
        fun location(type: Class<*>) = File(type.protectionDomain.codeSource.location.toURI())
        val bundle = javaClass.getResource("/messages/MoeBundle.properties")
        val classpath = listOfNotNull(
            location(javaClass), location(MoeProjectService::class.java),
            bundle?.takeIf { it.protocol == "file" }?.let { File(it.toURI()).parentFile.parentFile },
            location(WebSocketClient::class.java), location(Gson::class.java), location(Unit::class.java),
            location(DialogWrapper::class.java).resolveSibling("*")
        ).joinToString(File.pathSeparator)
        val java = File(System.getProperty("java.home"), if (File.separatorChar == '\\') "bin/java.exe" else "bin/java")
        val child = ProcessBuilder(
            java.path, "-Djava.awt.headless=true", "--add-opens=java.base/sun.nio.fs=ALL-UNNAMED",
            "--add-opens=java.desktop/javax.swing=ALL-UNNAMED",
            "--add-opens=java.desktop/javax.swing.plaf.basic=ALL-UNNAMED",
            "--add-opens=java.desktop/java.awt.event=ALL-UNNAMED",
            "-cp", classpath, ModalProbe::class.java.name
        ).redirectErrorStream(true).start()
        try {
            val output = CompletableFuture.supplyAsync { child.inputStream.bufferedReader().use { it.readText() } }
            check(child.waitFor(60, SECONDS)) { "Modal dispatch probe timed out" }
            val log = output.get(5, SECONDS)
            check(child.exitValue() == 0 && "Modal checks passed" in log) { log }
            println(log)
        } finally {
            if (child.isAlive) child.destroyForcibly().waitFor(5, SECONDS)
        }
    }
}

private inline fun <reified T> proxy(crossinline answer: (String, Array<out Any?>) -> Any?): T {
    val type = T::class.java
    return Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, method, args ->
        answer(method.name, args ?: emptyArray()) ?: if (method.returnType == Boolean::class.java) false else null
    } as T
}

private object ModalProbe {
    @JvmStatic
    fun main(args: Array<String>) {
        Thread.setDefaultUncaughtExceptionHandler { _, failure -> failure.printStackTrace(); exitProcess(1) }
        LaterInvocator.initializeNonBlockingFlushQueue(proxy<ThreadingSupport> { method, params ->
            if (method == "tryRunWriteIntentReadAction") {
                check((params[0] as Function0<*>).invoke() == Unit)
                true
            } else null
        })
        val cases = mapOf<String, DialogSession.() -> Unit>(
            "confirmation" to { review { snapshot("WORKING") } },
            "refusal" to { review(MoeBundle.message(PlanReviewApprovalState.DAEMON_ERROR_KEY, "Denied")) { refuse() } },
            "disconnect" to { review(MoeBundle.message(PlanReviewApprovalState.CONNECTION_LOST_KEY)) { service.disconnect() } },
            "changed step" to { taskDetail() },
            "new epic" to { createTask() },
            "modal order" to { deliveryOrder(modal = true) },
            "non-modal order" to { deliveryOrder(modal = false) }
        )
        val failures = cases.filter { (name, test) ->
            try {
                DialogSession().use(test)
                false
            } catch (failure: Throwable) {
                System.err.println("Failed: $name")
                failure.printStackTrace()
                true
            }
        }
        check(failures.isEmpty()) { "Failed: ${failures.keys}" }
        println("Modal checks passed: ${cases.keys}")
    }

    // Forward the service's requested modality unchanged. A socket thread's default is non-modal.
    val application = proxy<ApplicationEx> { method, params ->
        when (method) {
            "isDispatchThread" -> isEventDispatchThread()
            "getAnyModalityState" -> AnyModalityState.ANY
            "invokeLater" -> {
                val mode = params.getOrNull(1) as? ModalityState ?: if (isEventDispatchThread())
                    LaterInvocator.getCurrentModalityState() else ModalityState.nonModal()
                LaterInvocator.invokeLater(mode, Condition<Any?> { false }, params[0] as Runnable)
            }
            else -> null
        }
    }
}

private class RecordingSocket : WebSocketClient(URI("ws://127.0.0.1:1/ws")) {
    val sent = mutableListOf<String>()
    override fun isOpen() = true
    override fun send(text: String) { sent.add(text) }
    override fun close() = Unit
    override fun onOpen(handshakedata: ServerHandshake?) = Unit
    override fun onMessage(message: String?) = Unit
    override fun onClose(code: Int, reason: String?, remote: Boolean) = Unit
    override fun onError(ex: Exception?) = Unit
}

private class DialogSession : AutoCloseable {
    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }
    private fun Any.read(name: String): Any = field(name).get(this)

    private fun state(status: String, step: String) = """
        {"epics":[{"id":"e","title":"Original"}],"tasks":[{
          "id":"t","epicId":"e","status":"$status","planRevision":7,
          "implementationPlan":[{"stepId":"s","description":"$step"}]
        }]}
    """

    private val cached = MoeJson.parseState(JsonParser.parseString(state("AWAITING_APPROVAL", "Before")).asJsonObject)
    private val socket = RecordingSocket()
    val project = proxy<Project> { method, _ -> if (method == "getName") "Modal test" else null }
    val service = MoeProjectService(project).apply {
        field("state").set(this, cached)
        field("wsClient").set(this, socket)
        field("connected").setBoolean(this, true)
    }
    private val dispatcher = service.read("messageDispatcher") as MoeMessageDispatcher

    fun snapshot(status: String, step: String = "Before") =
        dispatcher.handle("""{"type":"STATE_SNAPSHOT","payload":${state(status, step)}}""")

    fun refuse() = dispatcher.handle(
        """{"type":"ERROR","operation":"APPROVE_TASK","context":{"taskId":"t"},"message":"Denied"}"""
    )

    fun review(notice: String? = null, reply: () -> Unit) =
        withDialog({ PlanReviewDialog(project, cached.tasks.single(), service) }) { dialog ->
            invokeAndWait {
                val action = dialog.read("approveAction") as Action
                check(action.isEnabled)
                action.actionPerformed(ActionEvent(dialog, ActionEvent.ACTION_PERFORMED, "approve"))
                val approval = dialog.read("approval") as PlanReviewApprovalState
                check(!dialog.isDisposed && !action.isEnabled && approval.currentPhase == PlanReviewApprovalState.Phase.PENDING)
                val frame = JsonParser.parseString(socket.sent.single()).asJsonObject
                check(frame["type"].asString == "APPROVE_TASK" && frame.getAsJsonObject("payload")["expectedPlanRevision"].asLong == 7L)
            }
            reply()
            drain()
            invokeAndWait {
                if (notice == null) {
                    check(dialog.isDisposed && dialog.isOK) { "Confirmation did not close Plan Review OK" }
                } else {
                    val label = dialog.read("noticeLabel") as JLabel
                    check(!dialog.isDisposed && (dialog.read("approveAction") as Action).isEnabled && label.isVisible &&
                        label.text == notice) { "Expected '$notice', got '${label.text}'" }
                }
            }
        }

    fun taskDetail() = withDialog({ TaskDetailDialog(project, cached.tasks.single(), service) }) { dialog ->
        fun steps() = ComponentUtil.findComponentsOfType(dialog.read("planContainer") as JComponent, JLabel::class.java)
            .map { it.text }
        invokeAndWait { check("1. Before" in steps()) { "Missing initial step: ${steps()}" } }
        snapshot("AWAITING_APPROVAL", "After")
        drain()
        invokeAndWait { check(!dialog.isDisposed && "1. After" in steps()) { "Step not refreshed: ${steps()}" } }
    }

    fun createTask() = withDialog({ CreateTaskDialog(project, cached.epics, service) }) { dialog ->
        invokeAndWait { dialog.field("pendingNewEpicSelection").setBoolean(dialog, true) }
        dispatcher.handle("""{"type":"EPIC_CREATED","payload":{"id":"new","title":"Added"}}""")
        drain()
        invokeAndWait {
            val selected = (dialog.read("epicCombo") as JComboBox<*>).selectedItem
            check(!dialog.isDisposed && (selected?.read("epic") as? Epic)?.id == "new") { "New epic not selected" }
        }
    }

    fun deliveryOrder(modal: Boolean) {
        val events = mutableListOf<String>()
        val expected = listOf("A", "error:Denied", "daemon:Denied", "B", "false:Disconnected")
        service.addListener(object : MoeStateListener {
            private fun record(event: String) {
                check(isEventDispatchThread()) { "Off-EDT callback: $event" }
                events.add(event)
            }
            override fun onState(state: MoeState) = record(state.tasks.single().implementationPlan.single().description)
            override fun onError(operation: String, message: String) = record("error:$message")
            override fun onDaemonError(error: DaemonError) = record("daemon:${error.message}")
            override fun onStatus(connected: Boolean, message: String) = record("$connected:$message")
        })
        withDialog({ CreateTaskDialog(project, cached.epics, service) }, modal) {
            // Queue the whole burst before the EDT can apply the first snapshot.
            invokeAndWait {
                CompletableFuture.runAsync {
                    snapshot("WORKING", "A")
                    refuse()
                    snapshot("WORKING", "B")
                    service.disconnect()
                }.get(5, SECONDS)
                check(events.isEmpty())
            }
            drain()
            invokeAndWait { check(events == expected) { "Order before close: $events" } }
        }
        invokeAndWait { check(events == expected) { "Order after close: $events" } }
    }

    private fun withDialog(create: () -> DialogWrapper, modal: Boolean = true, test: (DialogWrapper) -> Unit) {
        val original = ApplicationManager.getApplication()
        val nonModal = CountDownLatch(1)
        lateinit var dialog: DialogWrapper
        invokeAndWait { dialog = create() }
        try {
            // The headless peer never enters modality itself.
            if (modal) invokeAndWait { LaterInvocator.enterModal(dialog) }
            try {
                ApplicationManager.setApplication(ModalProbe.application)
                ModalProbe.application.invokeLater({ nonModal.countDown() }, ModalityState.nonModal())
                drain()
                invokeAndWait { check(LaterInvocator.isInModalContext() == modal) }
                test(dialog)
                check(nonModal.count == (if (modal) 1L else 0L)) { "Unexpected non-modal sentinel" }
            } finally {
                if (modal) invokeAndWait {
                    // leaveModal needs the original application; held posts can themselves enqueue more work.
                    ApplicationManager.setApplication(original)
                    LaterInvocator.leaveModal(dialog)
                    ApplicationManager.setApplication(ModalProbe.application)
                }
                check(nonModal.await(5, SECONDS)) { "Non-modal work never resumed" }
                drain()
            }
        } finally {
            ApplicationManager.setApplication(original)
            invokeAndWait { if (!dialog.isDisposed) dialog.close(DialogWrapper.CANCEL_EXIT_CODE) }
        }
    }

    // Fence both SDK turns (including a possible nested post), then the listeners' Swing posts.
    fun drain() {
        repeat(2) {
            val any = CountDownLatch(1)
            LaterInvocator.invokeLater(AnyModalityState.ANY, Condition<Any?> { false }, Runnable { any.countDown() })
            check(any.await(5, SECONDS)) { "Any-modality work never ran" }
        }
        invokeAndWait {}
    }

    override fun close() = service.dispose()
}
