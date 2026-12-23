package com.moe.toolwindow

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import com.moe.model.MAX_SAFE_PLAN_REVISION
import com.moe.model.MoeState
import com.moe.services.MoeProjectService
import com.moe.services.MoeStateListener
import java.awt.BorderLayout
import java.awt.GridLayout
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicLong
import javax.swing.*
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

private class Dashboard(val source: Any?, val state: String, val revision: String, val text: String)
private const val PIN = "sha256:[0-9a-f]{64}"
private const val VERSION = "[0-9A-Za-z][0-9A-Za-z.+-]{0,31}"

private fun <T> validated(read: () -> T): T? = try { read() } catch (_: IllegalArgumentException) { null }
private fun JsonObject.obj(key: String) = requireNotNull(get(key) as? JsonObject)
private fun JsonObject.rows(key: String, limit: Int) = requireNotNull(get(key) as? JsonArray)
    .also { require(it.size() <= limit) }.map { requireNotNull(it as? JsonObject) }
private fun JsonObject.flag(key: String) = requireNotNull((get(key) as? JsonPrimitive)?.takeIf { it.isBoolean }?.asBoolean)
private fun JsonObject.token(key: String, pattern: String) = requireNotNull((get(key) as? JsonPrimitive)
    ?.takeIf { it.isString }?.asString?.takeIf { it.length <= 128 && it.matches(Regex(pattern)) })

// JSON.stringify emits these safe integers as plain decimal. Never coerce or round a Gson number.
private fun JsonObject.count(key: String, max: Long = 8, min: Long = 0) = requireNotNull((get(key) as? JsonPrimitive)
    ?.takeIf { it.isNumber }?.asString?.takeIf { it.length <= 16 }?.toLongOrNull()?.takeIf { it in min..max })

private fun JsonObject.inventory() = rows("inventory", 64).joinToString("\n") {
    val id = it.token("id", "[a-z][a-z0-9-]{0,63}")
    val trust = it.token("trust", "approved|disabled|not-approved")
    "$id ${it.token("version", VERSION)} $trust ${it.token("identity", PIN)}"
}.ifEmpty { "empty" }

private fun JsonObject.advisory() = buildString {
    val coverage = obj("coverage")
    val selected = coverage.count("selected")
    val complete = coverage.count("complete")
    val unavailable = coverage.count("unavailable")
    require(complete + unavailable == selected)
    appendLine("$complete/$selected complete, $unavailable unavailable; truncated: ${flag("truncated")}")
    val times = rows("runtimes", 8)
    require(times.size.toLong() == complete)
    for (row in times) {
        val ms = if (row["durationMs"]?.isJsonNull == true) "unknown" else "${row.count("durationMs", MAX_SAFE_PLAN_REVISION)} ms"
        appendLine("${row.token("identity", PIN)} $ms")
    }
    val groups = rows("groups", 32)
    appendLine("Finding groups: ${groups.size}")
    for (row in groups) {
        val severity = row.token("severity", "info|warning|error")
        val pin = row.token("identity", PIN)
        appendLine("$pin $severity ${row.token("fingerprint", PIN)} x${row.count("invocationCount", complete, 1)}")
    }
    val drafts = rows("proposals", 8)
    appendLine("Drafts: ${drafts.size}; drafts truncated: ${flag("proposalsTruncated")}")
    for (row in drafts) {
        val id = row.token("toolId", "exc-[0-9a-f]{60}")
        appendLine("$id ${row.token("version", VERSION)} x${row.obj("source").count("invocationCount", complete, 2)}")
    }
}

private fun JsonObject.dashboard(source: Any?) = validated {
    require(get("role") == JsonPrimitive("excellence"))
    val state = token("status", "stopped|running|exhausted")
    val revision = token("revision", "[A-Za-z0-9_.:-]+")
    val budget = obj("budget")
    val max = budget.count("maxBatches", 32, 1)
    val used = budget.count("batchesUsed", max)
    require(budget.count("maxModelCalls", 0) == 0L && (state == "exhausted") == (used == max))
    require(state != "stopped" || (used == 0L && max == 16L))
    val inventory = validated { inventory() }?.takeUnless { revision in it } ?: "unavailable"
    val report = validated {
        require(!flag("unavailable"))
        if (get("report")?.isJsonNull == true) "No report yet" else obj("report").advisory()
    }?.takeUnless { revision in it } ?: "unavailable"
    Dashboard(source, state, revision, "Project Excellence: $state    Batches: $used/$max    Model calls allowed: 0\n\n" +
        "Live manifest grants (not readiness)\nInventory: $inventory\n\nHistorical advisory pins\nReport: $report\n" +
        "Drafts: review only, not board proposals. Accepted/rejected: unavailable. Savings: unknown.")
}

internal class ExcellencePanel(
    private val service: MoeProjectService,
    private val request: ((String, String?, Int?, List<String>?) -> CompletableFuture<JsonObject?>)? = null
) : JPanel(BorderLayout(0, 6)), MoeStateListener {
    private class Options(val batches: Int, val sources: List<String>)
    private val connection = AtomicLong()
    private var session = 0L
    private var current: Dashboard? = null
    private var pending = false
    private var closed = false
    val refresh = button("Refresh", "status")
    val start = button("Start", "start")
    val stop = button("Stop (pause)", "stop")
    val restart = button("Restart (renew)", "restart")
    val budget = JTextField("16", 3)
    val ids = JTextField(24)
    val feedback = JLabel("", SwingConstants.CENTER)
    val output = JTextArea(15, 60).apply { isEditable = false }

    init {
        add(JPanel(GridLayout(0, 1)).apply {
            add(JPanel().apply {
                add(JLabel("Batches (1–32):")); add(budget)
                add(JLabel("Project invocation IDs (optional, comma-separated):")); add(ids)
            })
            add(JPanel().apply { add(refresh); add(start); add(stop); add(restart) })
            add(feedback)
        }, BorderLayout.NORTH)
        add(JScrollPane(output))
        val listener = object : DocumentListener {
            override fun insertUpdate(e: DocumentEvent) { controls() }
            override fun removeUpdate(e: DocumentEvent) { controls() }
            override fun changedUpdate(e: DocumentEvent) { controls() }
        }
        listOf(budget, ids).forEach { it.document.addDocumentListener(listener) }
        service.addListener(this)
        controls()
    }

    private fun options(): Options? {
        if (budget.document.length !in 1..2 || ids.document.length > 512) return null
        val batches = budget.text.toIntOrNull()?.takeIf { it in 1..32 } ?: return null
        val sources = if (ids.text.isBlank()) emptyList() else ids.text.split(',', limit = 9).map { it.trim() }
        if (sources.size > 8 || sources.distinct().size != sources.size || !sources.all(Regex("inv-[0-9a-f]{32}")::matches)) return null
        return Options(batches, sources)
    }

    private fun controls(): Options? {
        val options = options()
        refresh.isEnabled = !closed && !pending && session == connection.get()
        val state = current?.state.takeIf { refresh.isEnabled }
        start.isEnabled = options != null && state == "stopped"
        restart.isEnabled = options != null && (state == "running" || state == "exhausted")
        stop.isEnabled = state == "running"
        feedback.text = when {
            pending -> "Waiting for project status…"
            options == null -> "Use 1–32 batches and up to 8 distinct inv- IDs with 32 lowercase hex digits."
            else -> "Actions apply immediately. Closing Settings does not stop Excellence."
        }
        return options
    }

    private fun button(label: String, action: String) = JButton(label).apply {
        addActionListener {
            val options = controls()?.takeIf { action == "start" || action == "restart" }
            if (isEnabled) send(action, options, if (action == "status") service.excellenceSource else current?.source)
        }
    }

    private fun send(action: String, options: Options?, source: Any?) {
        if (source !== service.excellenceSource) return display(null)
        val token = session
        pending = true
        controls()
        val revision = current?.revision.takeUnless { action == "status" }
        val result = request?.invoke(action, revision, options?.batches, options?.sources)
            ?: service.requestExcellence(action, revision, options?.batches, options?.sources, expectedSource = source)
        result.whenComplete { reply, _ ->
            SwingUtilities.invokeLater {
                if (closed || token != connection.get()) return@invokeLater
                val data = reply?.dashboard(source)?.takeIf { source === service.excellenceSource }
                display(data, data != null && action != "status")
            }
        }
    }

    private fun display(data: Dashboard?, reloadInventory: Boolean = false) {
        current = data
        pending = reloadInventory
        output.text = data?.text ?: "Project Excellence unavailable. Refresh for current status."
        output.caretPosition = 0
        if (reloadInventory) send("status", null, data?.source) else controls()
    }

    override fun onState(state: MoeState) {}
    override fun onStatus(connected: Boolean, message: String) {
        val token = connection.incrementAndGet() // Fence queued replies even before the EDT clears the controls.
        fun clear() {
            if (closed || token != connection.get()) return
            session = token
            display(null)
        }
        if (SwingUtilities.isEventDispatchThread()) clear() else SwingUtilities.invokeLater(::clear)
    }

    fun dispose() {
        closed = true
        service.removeListener(this)
        display(null)
    }
}
