package com.moe.toolwindow

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.project.Project
import com.moe.services.MoeProjectService
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.lang.reflect.Proxy
import java.util.concurrent.CompletableFuture
import javax.swing.*

class ExcellencePanelTest {
    private data class Call(val action: String, val revision: String? = null, val max: Int? = null, val ids: List<String>? = null)
    private val project = Proxy.newProxyInstance(Project::class.java.classLoader, arrayOf(Project::class.java)) { _, m, _ ->
        when (m.name) { "getName" -> "Test"; "isDisposed" -> false; else -> null }
    } as Project
    private val service = MoeProjectService(project) { it() }
    private val calls = mutableListOf<Call>()
    private val status = Call("status")
    private val rev = "excellence-" + "a".repeat(32)
    private val running = """{"role":"excellence","revision":"$rev","status":"running","inventory":[],
        "budget":{"maxBatches":16,"batchesUsed":1,"maxModelCalls":0},"report":null,"unavailable":false}"""
    private val stopped = running.replace("running", "stopped").replace("Used\":1", "Used\":0")
    private lateinit var reply: CompletableFuture<JsonObject?>
    private lateinit var panel: ExcellencePanel

    @Before fun setup() = SwingUtilities.invokeAndWait {
        panel = ExcellencePanel(service) { action, revision, max, ids ->
            calls.add(Call(action, revision, max, ids))
            CompletableFuture<JsonObject?>().also { reply = it }
        }
    }
    @After fun close() { edt { dispose() }; service.dispose() }
    private fun edt(block: ExcellencePanel.() -> Unit) = SwingUtilities.invokeAndWait { panel.block() }
    private fun expect(vararg sent: Call) { assertEquals(sent.toList(), calls); calls.clear() }
    private fun answer(json: String?) = reply.complete(json?.let { JsonParser.parseString(it).asJsonObject })
    private fun show(json: String?) { edt { refresh.doClick(0); expect(status) }; answer(json) }

    @Test fun `commands use the latest status without optimistic success or double sends`() {
        edt {
            expect()
            assertFalse(start.isEnabled || restart.isEnabled || stop.isEnabled)
            repeat(2) { refresh.doClick(0) }
            expect(status)
        }
        answer(stopped)
        edt {
            ids.text = "invalid"
            assertFalse(start.isEnabled)
            ids.text = ""
            repeat(2) { start.doClick(0) }
            expect(Call("start", rev, 16, emptyList()))
            assertFalse(stop.isEnabled || refresh.isEnabled)
        }
        answer(stopped)
        edt { expect(status); assertTrue(output.text.contains("stopped")); assertFalse(stop.isEnabled) }
        val next = rev.replace('a', 'b')
        answer(running.replace(rev, next))
        edt {
            assertTrue(restart.isEnabled && !start.isEnabled)
            ids.text = "SECRET"
            assertFalse(restart.isEnabled || feedback.text.contains("SECRET"))
            stop.doClick(0)
            expect(Call("stop", next))
        }
        answer(stopped)
        edt { expect(status) }
    }

    @Test fun `exhaustion requires explicit renewal with valid batches and distinct project ids`() {
        show(running.replace("running", "exhausted").replace("Used\":1", "Used\":16"))
        val sources = (1..9).map { "inv-" + it.toString().padStart(32, 'a') }
        edt {
            assertFalse(start.isEnabled || stop.isEnabled)
            for (n in listOf("0", "33", "", "2.5", "1", "32")) {
                budget.text = n
                assertEquals(n, n == "1" || n == "32", restart.isEnabled)
            }
            val id = sources.first()
            for (input in listOf(sources.joinToString(), "$id,$id", "inv-" + "A".repeat(32), id.drop(1), "$id,")) {
                ids.text = input
                assertFalse(input, restart.isEnabled)
            }
            ids.text = sources.take(8).joinToString()
            restart.doClick(0)
            expect(Call("restart", rev, 32, sources.take(8)))
        }
    }

    private val pin = "sha256:" + "e".repeat(64)
    private val live = pin.replace('e', 'b')
    private val fingerprint = pin.replace('e', 'f')
    private val draft = "exc-" + "c".repeat(60)
    private val inventory = listOf("approved", "disabled", "not-approved").mapIndexed { i, trust ->
        """{"id":"tool-$i","version":"2.1+rc","identity":"$live","trust":"$trust"}"""
    }.joinToString()
    private val group = """{"identity":"$pin","fingerprint":"$fingerprint","severity":"warning","invocationCount":2}"""
    private val report = """{"coverage":{"selected":3,"complete":2,"unavailable":1},"groups":[$group],"truncated":true,
        "runtimes":[{"identity":"$pin","durationMs":0},{"identity":"$pin","durationMs":null}],"proposalsTruncated":true,
        "proposals":[{"toolId":"$draft","version":"1.0.0","source":$group,"tests":"<html>SECRET"}],"logs":"/SECRET"}"""
    private val full = running.replace("[]", "[$inventory]").replace("null", report)
    private fun ExcellencePanel.visible(vararg parts: String) {
        for (part in parts) assertTrue("Missing $part", output.text.contains(part))
        assertTrue(output.text.length < 24000)
        val text = output.text + feedback.text + listOf(this, refresh, start, restart, stop, output, ids, budget, feedback)
            .joinToString { it.toolTipText.orEmpty() }
        assertFalse(listOf("SECRET", "<html>", rev).any(text::contains))
    }

    @Test fun `live grants are separate from historical coverage elapsed times and review drafts`() {
        show(full)
        edt {
            assertFalse(output.isEditable)
            assertNotNull(SwingUtilities.getAncestorOfClass(JScrollPane::class.java, output))
            visible("Project", "running", "1/16", "Model calls allowed: 0", "tool-0 2.1+rc approved", "tool-1 2.1+rc disabled",
                "tool-2 2.1+rc not-approved", live, "Historical", "2/3 complete", "1 unavailable", "truncated: true",
                "warning $fingerprint x2", "$pin 0 ms", "$pin unknown", "$draft 1.0.0 x2", "drafts truncated: true",
                "review only", "not board proposals", "Accepted/rejected: unavailable", "Savings: unknown")
        }
        show(running)
        edt { visible("Inventory: empty", "No report", "Accepted/rejected: unavailable", "Savings: unknown") }
    }

    @Test fun `untrusted core clears authority`() {
        show(running)
        for ((field, bad) in listOf("excellence" to "other", rev to " ", rev to "a".repeat(10000), "running" to "<html>SECRET",
            "Used\":1" to "Used\":16", ":16" to ":33", ":16" to ":\"16\"", ":0" to ":1", ":0" to ":1e-400", ":0" to ":[]")) {
            show(running.replaceFirst(field, bad))
            edt { visible("Project Excellence unavailable"); assertFalse(start.isEnabled || stop.isEnabled || restart.isEnabled) }
        }
    }

    @Test fun `bad sections are unavailable independently and never disable pause`() {
        show(running.replace("[]", "null").replace("false", "true"))
        edt { visible("Inventory: unavailable", "Report: unavailable"); assertTrue(stop.isEnabled) }
        for ((field, bad) in listOf("tool-0" to "../SECRET", "2.1+rc" to "<html>SECRET", "disabled" to "SECRET",
            live to "a".repeat(50000), inventory to List(22) { inventory }.joinToString())) {
            show(full.replace(field, bad))
            edt { visible("Inventory: unavailable", draft); assertTrue(stop.isEnabled) }
        }
        for ((field, bad) in listOf("warning" to "SECRET", draft to "/SECRET", fingerprint to "x", "true" to "\"true\"",
            "Ms\":0" to "Ms\":9007199254740992", "Ms\":0" to "Ms\":-1", "Count\":2" to "Count\":2.5",
            group to List(33) { group }.joinToString(), report to "{}")) {
            show(full.replaceFirst(field, bad))
            edt { visible("Report: unavailable", live); assertTrue(stop.isEnabled) }
        }
    }

    @Test fun `EDT renders replies but timeout old daemon errors and offline service give no authority`() {
        var renderedOnEdt = false
        edt { stop.addPropertyChangeListener("enabled") { renderedOnEdt = SwingUtilities.isEventDispatchThread() } }
        show(running)
        edt { assertTrue(renderedOnEdt); stop.doClick(0); expect(Call("stop", rev)) }
        answer(null)
        edt { expect(); visible("Project Excellence unavailable"); assertFalse(start.isEnabled || restart.isEnabled || stop.isEnabled) }
        show(null)
        edt { visible("Project Excellence unavailable"); refresh.doClick(0); expect(status) }
        reply.completeExceptionally(IllegalStateException("SECRET"))
        edt { visible("Project Excellence unavailable"); dispose(); panel = ExcellencePanel(service); panel.refresh.doClick(0) }
        edt { visible("Project Excellence unavailable"); assertTrue(refresh.isEnabled && !start.isEnabled) }
    }

    @Test fun `disconnect and replacement fence late and queued replies without replay`() {
        edt { refresh.doClick(0); expect(status) }
        val late = reply
        service.disconnect()
        show(stopped)
        late.complete(JsonParser.parseString(running).asJsonObject)
        edt {
            assertTrue(start.isEnabled)
            start.doClick(0)
            expect(Call("start", rev, 16, emptyList()))
            answer(running)
            service.disconnect()
        }
        edt { expect(); visible("Project Excellence unavailable"); assertTrue(refresh.isEnabled && !stop.isEnabled) }
        edt { refresh.doClick(0); expect(status); answer(stopped); onStatus(true, "<html>SECRET") }
        edt { expect(); visible("Project Excellence unavailable"); assertTrue(refresh.isEnabled && !start.isEnabled) }
    }

    @Test fun `close detaches the listener and suppresses a queued status without stopping`() {
        assertEquals(1, service.getListenerCount())
        edt { refresh.doClick(0); expect(status); answer(running); dispose(); assertEquals(0, service.getListenerCount()) }
        edt { expect(); assertFalse(stop.isEnabled || refresh.isEnabled); visible("Project Excellence unavailable") }
    }

    @Test fun `only entering the second tab requests status`() {
        lateinit var tabs: JTabbedPane
        edt {
            tabs = settingsTabs(JPanel(), this)
            assertEquals(0, tabs.selectedIndex); expect()
            tabs.selectedComponent = this; expect(status)
        }
        answer(stopped)
        edt { tabs.selectedIndex = 0; expect(); tabs.selectedIndex = 1; expect(status) }
    }
}
