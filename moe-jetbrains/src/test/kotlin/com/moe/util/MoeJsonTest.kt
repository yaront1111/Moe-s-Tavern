package com.moe.util

import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.moe.model.AccountCli
import com.moe.model.AccountRotation
import com.moe.model.ClaudeAccount
import com.moe.model.Task
import com.moe.model.UsageWindow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MoeJsonTest {
    private val deliveryJson = """{
        "currentCandidate":{"id":" Candidate-X ","treeSha":"AbCdEf0123456789AbCdEf0123456789AbCdEf01","shortSha":"AbCdEf01","baseRevision":" Base-X "},
        "latestCheckRun":{"command":" npm.cmd test -- --run \n","exitCode":-9,"source":"runner-observed","outcome":"code-failure"},
        "deliveryReceipt":{"target":" refs/heads/Pilot ","landedRevision":" LanDed-X "},
        "attemptPhase":"finalizing",
        "requiredCheckSatisfied":false
    }"""

    private fun serializedDelivery(task: Task) =
        nullSafeGson.toJsonTree(task).asJsonObject.get("delivery") ?: JsonNull.INSTANCE

    @Test
    fun `delivery fully populated payload round trips through snapshot and single task byte exactly`() {
        val expected = JsonParser.parseString(deliveryJson)
        for ((path, task) in bothPaths(blockerTaskJson("\"delivery\": $deliveryJson"))) {
            assertCompanions(path, task)
            assertEquals(path, expected, serializedDelivery(task))
        }
    }

    @Test
    fun `delivery absent null and wrong shaped holders keep otherwise valid tasks`() {
        for (member in listOf("", "null", "42", "true", "[]", "\"delivery\"")) {
            val fields = if (member.isEmpty()) "" else "\"delivery\": $member"
            for ((path, task) in bothPaths(blockerTaskJson(fields))) {
                assertCompanions("$path $member", task)
                assertEquals("$path $member", JsonNull.INSTANCE, serializedDelivery(task))
            }
        }
    }

    @Test
    fun `delivery rejects numeric ids string exit codes and wrong shaped nested records`() {
        val fields = """"delivery":{
            "currentCandidate":{"id":42,"treeSha":true,"shortSha":[],"baseRevision":{}},
            "latestCheckRun":{"command":17,"exitCode":"0","source":["runner-observed"],"outcome":["timeout"]},
            "deliveryReceipt":[],"attemptPhase":1,"requiredCheckSatisfied":"false"
        }"""
        val expected = JsonParser.parseString("""{
            "currentCandidate":{"id":null,"treeSha":null,"shortSha":null,"baseRevision":null},
            "latestCheckRun":{"command":null,"exitCode":null,"source":null,"outcome":null},"deliveryReceipt":null,"attemptPhase":null,
            "requiredCheckSatisfied":null
        }""")
        for ((path, task) in bothPaths(blockerTaskJson(fields))) {
            assertCompanions(path, task)
            assertEquals(path, expected, serializedDelivery(task))
        }
    }

    @Test
    fun `delivery keeps only a known check source and a JSON boolean verdict`() {
        val sources = listOf(
            "" to null, "\"runner-observed\"" to "runner-observed", "\"agent-reported\"" to "agent-reported",
            "\" runner-observed\"" to null, "\"Agent-Reported\"" to null, "\"bogus\"" to null,
            "42" to null, "true" to null, "null" to null, "{}" to null
        )
        for ((literal, expected) in sources) {
            val source = if (literal.isEmpty()) "" else "\"source\":$literal"
            for ((path, task) in bothPaths(blockerTaskJson("\"delivery\":{\"latestCheckRun\":{$source}}"))) {
                assertEquals("$path source $literal", expected, task.delivery?.latestCheckRun?.source)
            }
        }
        val verdicts = listOf(
            "" to null, "true" to true, "false" to false, "\"true\"" to null, "1" to null, "0" to null, "null" to null, "[]" to null
        )
        for ((literal, expected) in verdicts) {
            val verdict = if (literal.isEmpty()) "" else "\"requiredCheckSatisfied\":$literal"
            for ((path, task) in bothPaths(blockerTaskJson("\"delivery\":{$verdict}"))) {
                assertEquals("$path verdict $literal", expected, task.delivery?.requiredCheckSatisfied)
            }
        }
    }

    @Test
    fun `delivery keeps a JSON string check outcome verbatim and nulls absent or wrong kinds`() {
        val outcomes = listOf("passed", "code-failure", "infra-failure", "timeout", "skipped", "inconclusive")
            .map { "\"$it\"" to JsonPrimitive(it) } + listOf(
            "" to JsonNull.INSTANCE, "\"cancelled\"" to JsonPrimitive("cancelled"),
            "\" timeout \"" to JsonPrimitive(" timeout "), "\"\"" to JsonPrimitive(""),
            "42" to JsonNull.INSTANCE, "true" to JsonNull.INSTANCE, "null" to JsonNull.INSTANCE,
            "[\"timeout\"]" to JsonNull.INSTANCE, "{}" to JsonNull.INSTANCE
        )
        for ((literal, expected) in outcomes) {
            val outcome = if (literal.isEmpty()) "" else ",\"outcome\":$literal"
            val members = "\"delivery\":{\"latestCheckRun\":{\"exitCode\":0$outcome}}"
            for ((path, task) in bothPaths(blockerTaskJson(members))) {
                val run = serializedDelivery(task).asJsonObject.getAsJsonObject("latestCheckRun")
                assertTrue("$path outcome $literal: parsed run dropped outcome", run.has("outcome"))
                assertEquals("$path outcome $literal", expected, run.get("outcome"))
                assertEquals("$path outcome $literal exitCode", JsonPrimitive(0), run.get("exitCode"))
            }
        }
    }

    @Test
    fun `delivery check run from a daemon without outcome keeps command exit code and source`() {
        val members = "\"delivery\":{\"latestCheckRun\":{\"command\":\"node gate.cjs\",\"exitCode\":0,\"source\":\"runner-observed\"}}"
        val expected = JsonParser.parseString(
            """{"command":"node gate.cjs","exitCode":0,"source":"runner-observed","outcome":null}"""
        )
        for ((path, task) in bothPaths(blockerTaskJson(members))) {
            assertCompanions(path, task)
            assertEquals(path, expected, serializedDelivery(task).asJsonObject.get("latestCheckRun"))
        }
    }

    @Test
    fun `delivery exit codes require exact signed integers without coercion or overflow`() {
        // The daemon's rule (deliveryProjection.ts, Number.isSafeInteger): any exact |n| <= 2^53-1.
        val cases = mapOf<String, Long?>(
            "0" to 0L, "-1" to -1L, "1.0" to 1L, "1e2" to 100L,
            "2147483647" to 2147483647L, "-2147483648" to -2147483648L,
            "2147483648" to 2147483648L, "-2147483649" to -2147483649L, "3221225477" to 3221225477L,
            "9007199254740991" to 9007199254740991L, "-9007199254740991" to -9007199254740991L,
            "9007199254740992" to null, "-9007199254740992" to null, "1.1" to null,
            "1e-400" to null, "1e400" to null, "\"0\"" to null,
            "true" to null, "null" to null, "[]" to null, "{}" to null
        )
        for ((literal, expected) in cases) {
            val members = "\"delivery\":{\"latestCheckRun\":{\"exitCode\":$literal}}"
            for ((path, task) in bothPaths(blockerTaskJson(members))) {
                val actual = serializedDelivery(task).asJsonObject.getAsJsonObject("latestCheckRun").get("exitCode")
                assertEquals("$path $literal", expected?.let { JsonPrimitive(it) } ?: JsonNull.INSTANCE, actual)
            }
        }
    }

    private fun parseState(json: String) =
        MoeJson.parseState(JsonParser.parseString(json).asJsonObject)

    @Test
    fun `parseState preserves project settings from daemon snapshot`() {
        val state = parseState(
            """
            {
              "project": {
                "id": "proj-1",
                "name": "Moe",
                "rootPath": "D:/work/moe",
                "settings": {
                  "approvalMode": "TURBO",
                  "speedModeDelayMs": 1234,
                  "agentCommand": "codex",
                  "enableAgentTeams": true,
                  "columnLimits": { "WORKING": 2, "REVIEW": 3 },
                  "autoCommit": false,
                  "checkpointCommits": false,
                  "checkpointPush": false,
                  "commitBoardState": false,
                  "commitHooks": true,
                  "consolidationBranch": "moe/work-*",
                  "qualityGate": "npm run lint",
                  "qualityGateScope": "everyTask",
                  "attribution": { "undeclared": "never" },
                  "taskSizing": {
                    "warnSteps": 3,
                    "maxSteps": 6,
                    "warnDistinctFiles": 2,
                    "maxDistinctFiles": 4
                  }
                }
              },
              "epics": [],
              "tasks": []
            }
            """.trimIndent()
        )

        val settings = state.project.settings
        requireNotNull(settings)
        assertEquals("TURBO", settings.approvalMode)
        assertEquals(1234, settings.speedModeDelayMs)
        assertEquals("codex", settings.agentCommand)
        assertEquals(true, settings.enableAgentTeams)
        assertEquals(mapOf("WORKING" to 2, "REVIEW" to 3), settings.columnLimits)
        assertFalse(settings.autoCommit)
        assertFalse(settings.checkpointCommits)
        assertFalse(settings.checkpointPush)
        assertFalse(settings.commitBoardState)
        assertTrue(settings.commitHooks)
        assertEquals("moe/work-*", settings.consolidationBranch)
        assertEquals("npm run lint", settings.qualityGate)
        assertEquals("everyTask", settings.qualityGateScope)
        assertEquals("never", settings.attributionUndeclared)
        assertEquals(3, settings.taskSizing.warnSteps)
        assertEquals(6, settings.taskSizing.maxSteps)
        assertEquals(2, settings.taskSizing.warnDistinctFiles)
        assertEquals(4, settings.taskSizing.maxDistinctFiles)
    }

    // J11: an unguarded asJsonObject threw on one bad element, dropping the snapshot and flipping a live socket to "disconnected".
    @Test
    fun `parseState skips null and non-object epic and task elements and keeps the rest`() {
        val state = parseState(
            """
            {
              "epics": [null, 7, "epic-x", [], {"id": "epic-1", "title": "Epic"}],
              "tasks": [null, true, {"id": "task-1", "epicId": "epic-1", "title": "Task"}, ["task-2"]]
            }
            """.trimIndent()
        )

        assertEquals(listOf("epic-1"), state.epics.map { it.id })
        assertEquals(listOf("task-1"), state.tasks.map { it.id })
    }

    @Test
    fun `parseState falls back safely for malformed optional settings`() {
        val state = parseState(
            """
            {
              "project": {
                "id": "proj-1",
                "name": "Moe",
                "settings": {
                  "approvalMode": 42,
                  "speedModeDelayMs": "slow",
                  "agentCommand": null,
                  "enableAgentTeams": [],
                  "columnLimits": "none",
                  "autoCommit": "no",
                  "checkpointCommits": {},
                  "commitHooks": "true",
                  "qualityGateScope": "whenever",
                  "attribution": [],
                  "taskSizing": { "warnSteps": 0, "maxSteps": -4 }
                }
              },
              "epics": [],
              "tasks": []
            }
            """.trimIndent()
        )

        val settings = state.project.settings
        requireNotNull(settings)
        assertEquals("CONTROL", settings.approvalMode)
        assertEquals(2000, settings.speedModeDelayMs)
        assertEquals("claude", settings.agentCommand)
        assertEquals(false, settings.enableAgentTeams)
        assertNull(settings.columnLimits)
        // The daemon reads these as `settings.X !== false`, so any non-boolean is
        // TRUE. Gson's asBoolean would turn the string "no" into false.
        assertTrue(settings.autoCommit)
        assertTrue(settings.checkpointCommits)
        // commitHooks is `settings.commitHooks === true`, so the string "true" is FALSE.
        assertFalse(settings.commitHooks)
        assertEquals("epicFinal", settings.qualityGateScope)
        assertEquals("solo", settings.attributionUndeclared)
        assertEquals(8, settings.taskSizing.warnSteps)
        assertEquals(12, settings.taskSizing.maxSteps)
    }

    @Test
    fun `settings absent from project json parse to the daemon defaults`() {
        val state = parseState(
            """
            {
              "project": { "id": "proj-1", "name": "Moe" },
              "epics": [],
              "tasks": []
            }
            """.trimIndent()
        )

        val settings = state.project.settings
        requireNotNull(settings)
        assertTrue(settings.autoCommit)
        assertTrue(settings.checkpointCommits)
        assertTrue(settings.checkpointPush)
        assertTrue(settings.commitBoardState)
        assertFalse(settings.commitHooks)
        assertEquals("", settings.consolidationBranch)
        assertEquals("", settings.qualityGate)
        assertEquals("epicFinal", settings.qualityGateScope)
        assertEquals("solo", settings.attributionUndeclared)
        assertEquals(8, settings.taskSizing.warnSteps)
        assertEquals(12, settings.taskSizing.maxSteps)
        assertEquals(5, settings.taskSizing.warnDistinctFiles)
        assertEquals(10, settings.taskSizing.maxDistinctFiles)
    }

    @Test
    fun `an inverted task sizing band lifts max to warn`() {
        val state = parseState(
            """
            {
              "project": {
                "id": "proj-1",
                "name": "Moe",
                "settings": { "taskSizing": { "warnSteps": 9, "maxSteps": 2 } }
              },
              "epics": [],
              "tasks": []
            }
            """.trimIndent()
        )

        val settings = state.project.settings
        requireNotNull(settings)
        assertEquals(9, settings.taskSizing.warnSteps)
        assertEquals(9, settings.taskSizing.maxSteps)
    }

    @Test
    fun `worktree mode and target resolve exactly as the daemon's resolveWorktreeMode and resolveWorktreeTarget`() {
        fun settingsOf(block: String) = requireNotNull(
            parseState("""{"project":{"id":"p","name":"n","settings":$block},"epics":[],"tasks":[]}""").project.settings
        )
        // settings block to (stored mode, resolves on, on only through the qualityGate default)
        val modes = listOf(
            """{"worktreeMode":"on"}""" to Triple("on", true, false),
            """{"worktreeMode":"off","qualityGate":"npm test"}""" to Triple("off", false, false),
            """{"qualityGate":"npm test"}""" to Triple(null, true, true),
            """{"qualityGate":"   "}""" to Triple(null, false, false),
            """{}""" to Triple(null, false, false),
            """{"qualityGate":42}""" to Triple(null, false, false),
            """{"worktreeMode":42,"qualityGate":"npm test"}""" to Triple(null, true, true),
            """{"worktreeMode":"maybe","qualityGate":"npm test"}""" to Triple(null, true, true),
            """{"worktreeMode":null,"qualityGate":"npm test"}""" to Triple(null, true, true),
            """{"worktreeMode":"ON","qualityGate":"npm test"}""" to Triple(null, true, true),
            """{"worktreeMode":42}""" to Triple(null, false, false),
            """{"worktreeMode":"maybe"}""" to Triple(null, false, false),
            """{"worktreeMode":null}""" to Triple(null, false, false)
        )
        modes.forEach { (block, expected) ->
            val s = settingsOf(block)
            assertEquals(block, expected, Triple(s.worktreeMode, s.worktreeModeOn, s.worktreeModeFromDefault))
        }
        val targets = listOf(
            """{"consolidationBranch":"  release/train  "}""" to "release/train",
            """{"consolidationBranch":""}""" to "main",
            """{"consolidationBranch":"   "}""" to "main",
            """{}""" to "main",
            """{"consolidationBranch":true}""" to "main",
            """{"consolidationBranch":"moe/work-*"}""" to "main",
            """{"consolidationBranch":"a?b"}""" to "main",
            """{"consolidationBranch":"a[b"}""" to "main"
        )
        targets.forEach { (block, expected) -> assertEquals(block, expected, settingsOf(block).worktreeTarget) }
    }

    @Test
    fun `parseState preserves task runtime fields and step metadata`() {
        val state = parseState(
            """
            {
              "project": { "id": "proj-1", "name": "Moe" },
              "epics": [],
              "tasks": [
                {
                  "id": "task-1",
                  "epicId": "epic-1",
                  "title": "Runtime task",
                  "description": "desc",
                  "status": "WORKING",
                  "priority": "HIGH",
                  "order": 1,
                  "definitionOfDone": ["done"],
                  "taskRails": ["rail"],
                  "contextFetchedBy": ["worker-1"],
                  "stepsCompleted": ["step-1"],
                  "reopenCount": 2,
                  "implementationPlan": [
                    {
                      "stepId": "step-1",
                      "description": "Implement",
                      "status": "COMPLETED",
                      "affectedFiles": ["src/A.kt"],
                      "modifiedFiles": ["src/A.kt", "src/B.kt"],
                      "note": "verified",
                      "startedAt": "2026-04-28T01:00:00.000Z",
                      "completedAt": "2026-04-28T02:00:00.000Z"
                    }
                  ]
                }
              ]
            }
            """.trimIndent()
        )

        val task = state.tasks.single()
        assertEquals(2, task.reopenCount)
        assertEquals(listOf("rail"), task.taskRails)
        assertEquals(listOf("worker-1"), task.contextFetchedBy)
        assertEquals(listOf("step-1"), task.stepsCompleted)

        val step = task.implementationPlan.single()
        assertEquals(listOf("src/A.kt", "src/B.kt"), step.modifiedFiles)
        assertEquals("verified", step.note)
        assertEquals("2026-04-28T01:00:00.000Z", step.startedAt)
        assertEquals("2026-04-28T02:00:00.000Z", step.completedAt)
    }

    @Test
    fun `an amended step reads as its active amendment through both parse paths`() {
        val original = "ORIGINAL: delete nothing"
        val amended = "AMENDED: delete src/a.ts"
        val amend1 = """{"amendmentId":"amend-1","description":"$amended","reason":"r","amendedBy":"architect-1","amendedAt":"2026-11-03T15:37:48.020Z"}"""
        fun steps(members: String) = """{"id":"task-amend","epicId":"epic-1","status":"AWAITING_APPROVAL","implementationPlan":[
            {"stepId":"step-1","description":"$original","status":"PENDING","affectedFiles":["src/a.ts"]$members}]}""".let { json ->
            listOf("parseTask" to parseTask(json), "parseState" to parseSnapshotTask(json)).map { (path, task) ->
                assertEquals("$path kept the task", "task-amend", task.id)
                path to task.implementationPlan.single()
            }
        }

        // The hunt's F1 wire step (task-2597ac6f): the description on the wire is still the original text.
        for ((path, step) in steps(""","amendments":[$amend1],"activeAmendmentId":"amend-1"""")) {
            assertEquals(path, amended, step.effectiveDescription)
            assertEquals(path, original, step.description)
            assertEquals(path, "architect-1", step.activeAmendment?.amendedBy)
            assertEquals(path, "r", step.activeAmendment?.reason)
            assertEquals(path, "2026-11-03T15:37:48.020Z", step.activeAmendment?.amendedAt)
        }
        // The ACTIVE amendment wins, not the latest; junk entries are skipped without dropping real ones.
        val latest = """{"amendmentId":"amend-2","description":"LATEST: not active"}"""
        for ((path, step) in steps(""","amendments":[7,"x",null,$amend1,$latest],"activeAmendmentId":"amend-1"""")) {
            assertEquals(path, amended, step.effectiveDescription)
            assertEquals(path, listOf("amend-1", "amend-2"), step.amendments.map { it.amendmentId })
        }
        // A dangling, blank, non-string or wrongly shaped amendment degrades to the original text.
        val degraded = listOf(
            ""","amendments":[$amend1],"activeAmendmentId":"amend-9"""",
            ""","amendments":[{"amendmentId":"","description":"BLANK"}],"activeAmendmentId":""""",
            ""","amendments":{"amend-1":$amend1},"activeAmendmentId":"amend-1"""",
            ""","amendments":["amend-1",7,null],"activeAmendmentId":"amend-1"""",
            ""","amendments":[{"amendmentId":"amend-1","description":42}],"activeAmendmentId":"amend-1"""",
            ""","amendments":[{"description":"NO ID"}],"activeAmendmentId":"amend-1"""",
            ""","amendments":[{"amendmentId":"1","description":"NUMERIC ACTIVE ID"}],"activeAmendmentId":1""",
            ""","amendments":null,"activeAmendmentId":null""",
            ""
        )
        for (members in degraded) {
            for ((path, step) in steps(members)) {
                assertEquals("$path $members", original, step.effectiveDescription)
                assertEquals("$path $members", original, step.description)
                assertNull("$path $members", step.activeAmendment)
            }
        }
        // A legacy step with no amendment keys parses exactly as before.
        for ((path, step) in steps("")) {
            assertTrue(path, step.amendments.isEmpty())
            assertNull(path, step.activeAmendmentId)
        }
    }

    private fun parseTask(taskJson: String) =
        MoeJson.parseTask(JsonParser.parseString(taskJson).asJsonObject)

    private fun parseSnapshotTask(taskJson: String) = parseState(
        """
        {
          "project": { "id": "proj-1", "name": "Moe" },
          "epics": [],
          "tasks": [$taskJson]
        }
        """.trimIndent()
    ).tasks.single()

    /**
     * One live task payload. [legacyField] is spliced in verbatim so a caller can
     * add a deprecated key the client no longer models; everything else is the live
     * runtime data that must survive such a payload completely untouched.
     */
    private fun liveTaskJson(legacyField: String = ""): String {
        val legacy = if (legacyField.isBlank()) "" else "$legacyField,"
        return """
        {
          $legacy
          "id": "task-live",
          "epicId": "epic-live",
          "title": "Live task",
          "description": "desc",
          "status": "WORKING",
          "priority": "HIGH",
          "order": 3.5,
          "definitionOfDone": ["dod-1", "dod-2"],
          "prLink": "https://example.test/pr/1",
          "reopenReason": "qa reject",
          "assignedWorkerId": "worker-1",
          "hasPendingQuestion": true,
          "contextFetchedBy": ["worker-1"],
          "stepsCompleted": ["step-1"],
          "reopenCount": 2,
          "taskRails": ["rail-1"],
          "comments": [
            {
              "id": "c-1",
              "author": "qa-1",
              "content": "looks good",
              "timestamp": "2026-09-11T10:02:00.000Z"
            }
          ],
          "metrics": {
            "plannedStepCount": 6,
            "plannedDistinctFileCount": 4,
            "executedStepCount": 5,
            "reopenCount": 2,
            "rejectCount": 1,
            "wallClockMs": 600000,
            "firstClaimAt": "2026-09-11T10:00:00.000Z",
            "doneAt": "2026-09-11T10:10:00.000Z"
          },
          "priorHandoffs": [
            {
              "releasedBy": "worker-1",
              "releasedAt": "2026-09-11T10:09:00.000Z",
              "reason": "context budget",
              "whatIsDone": "parser",
              "whatRemains": "review",
              "pitfalls": "two call sites",
              "openQuestions": "none"
            }
          ],
          "failedDodItems": [
            { "item": "dod-2", "rejectedAt": "2026-09-11T09:00:00.000Z", "rejectedBy": "qa-1" }
          ],
          "planCritiqueResult": {
            "verdict": "approve",
            "concerns": ["watch the second constructor"],
            "reviewedBy": "governor-1",
            "reviewedAt": "2026-09-11T09:30:00.000Z"
          },
          "planSizeWarnings": ["6 steps"],
          "verification": {
            "command": "gradlew test",
            "exitCode": 0,
            "outputTail": "BUILD SUCCESSFUL",
            "reportedAt": "2026-09-11T10:10:00.000Z"
          },
          "reviewSummary": "verified",
          "implementationPlan": [
            {
              "stepId": "step-1",
              "description": "Implement",
              "status": "COMPLETED",
              "affectedFiles": ["src/A.kt"],
              "modifiedFiles": ["src/A.kt", "src/B.kt"],
              "note": "verified",
              "startedAt": "2026-09-11T10:00:00.000Z",
              "completedAt": "2026-09-11T10:08:00.000Z"
            }
          ]
        }
        """.trimIndent()
    }

    /**
     * The same task as [liveTaskJson] but with wrong-typed values on fields that have
     * nothing to do with the legacy time budget, so a caller can prove the parser stayed
     * as permissive about unrelated malformed input as it has always been.
     */
    private fun malformedTaskJson(legacyField: String): String {
        return """
        {
          $legacyField,
          "id": "task-live",
          "epicId": "epic-live",
          "title": "Live task",
          "description": "desc",
          "status": "WORKING",
          "order": "not-a-number",
          "reopenCount": "two",
          "definitionOfDone": "dod-1",
          "taskRails": 9,
          "comments": "none",
          "metrics": "none",
          "implementationPlan": {},
          "reviewSummary": "verified"
        }
        """.trimIndent()
    }

    /** The deprecated per-task time-budget payload, fully populated with its timestamps. */
    private val populatedLegacyTimeBudget =
        "\"budget\": {\"wallClockMs\": 600000, \"warnedAt\": \"2026-09-11T10:05:00.000Z\"," +
            " \"escalatedAt\": \"2026-09-11T10:09:00.000Z\"}"

    /** Every legacy time-budget shape the daemon has persisted, plus the malformed ones. */
    private val legacyTimeBudgetShapes = listOf(
        "\"budget\": null",
        "\"budget\": {}",
        "\"budget\": {\"wallClockMs\": 600000}",
        populatedLegacyTimeBudget,
        "\"budget\": \"45m\"",
        "\"budget\": 42",
        "\"budget\": []"
    )

    @Test
    fun `a populated legacy time budget does not change the parsed task`() {
        val withoutLegacy = parseTask(liveTaskJson())
        val withLegacy = parseTask(liveTaskJson(populatedLegacyTimeBudget))

        assertEquals(withoutLegacy, withLegacy)
    }

    @Test
    fun `a populated legacy time budget does not change the snapshot task`() {
        val withoutLegacy = parseSnapshotTask(liveTaskJson())
        val withLegacy = parseSnapshotTask(liveTaskJson(populatedLegacyTimeBudget))

        assertEquals(withoutLegacy, withLegacy)
        assertEquals(parseTask(liveTaskJson(populatedLegacyTimeBudget)), withLegacy)
    }

    @Test
    fun `every legacy time budget shape parses identically through both paths`() {
        val baselineSingle = parseTask(liveTaskJson())
        val baselineSnapshot = parseSnapshotTask(liveTaskJson())

        for (shape in legacyTimeBudgetShapes) {
            assertEquals("single-task parse changed for $shape", baselineSingle, parseTask(liveTaskJson(shape)))
            assertEquals(
                "snapshot parse changed for $shape",
                baselineSnapshot,
                parseSnapshotTask(liveTaskJson(shape))
            )
        }
    }

    @Test
    fun `live runtime data survives a legacy time budget payload`() {
        for (shape in legacyTimeBudgetShapes + "") {
            val task = parseTask(liveTaskJson(shape))

            assertEquals("task-live", task.id)
            assertEquals("epic-live", task.epicId)
            assertEquals("WORKING", task.status)
            assertEquals(3.5, task.order, 0.0)
            assertEquals(2, task.reopenCount)
            assertEquals(listOf("dod-1", "dod-2"), task.definitionOfDone)
            assertEquals(listOf("rail-1"), task.taskRails)
            assertEquals(listOf("step-1"), task.stepsCompleted)
            assertTrue(task.hasPendingQuestion)

            val metrics = requireNotNull(task.metrics) { "metrics dropped for $shape" }
            assertEquals(600000L, metrics.wallClockMs)
            assertEquals("2026-09-11T10:00:00.000Z", metrics.firstClaimAt)
            assertEquals("2026-09-11T10:10:00.000Z", metrics.doneAt)
            assertEquals(6, metrics.plannedStepCount)
            assertEquals(4, metrics.plannedDistinctFileCount)
            assertEquals(5, metrics.executedStepCount)
            assertEquals(2, metrics.reopenCount)
            assertEquals(1, metrics.rejectCount)

            val step = task.implementationPlan.single()
            assertEquals("step-1", step.stepId)
            assertEquals("COMPLETED", step.status)
            assertEquals(listOf("src/A.kt", "src/B.kt"), step.modifiedFiles)
            assertEquals("verified", step.note)

            val comment = requireNotNull(task.comments) { "comments dropped for $shape" }.single()
            assertEquals("c-1", comment.id)
            assertEquals("looks good", comment.content)

            assertEquals("approve", requireNotNull(task.planCritiqueResult).verdict)
            assertEquals("dod-2", requireNotNull(task.failedDodItems).single().item)
            assertEquals(
                com.moe.model.HandoffNote(
                    releasedBy = "worker-1", releasedAt = "2026-09-11T10:09:00.000Z",
                    reason = "context budget", whatIsDone = "parser", whatRemains = "review",
                    pitfalls = "two call sites", openQuestions = "none"
                ),
                requireNotNull(task.priorHandoffs).single()
            )
            assertEquals(listOf("6 steps"), task.planSizeWarnings)
            assertEquals(0, requireNotNull(task.verification).exitCode)
            assertEquals("verified", task.reviewSummary)
        }
    }

    @Test
    fun `prior handoffs read the daemon's releasedBy, releasedAt and reason, never from, to or createdAt`() {
        val json = """
            {"id": "task-h", "epicId": "epic-h", "priorHandoffs": [
              {
                "releasedBy": "worker-1", "releasedAt": "2026-11-03T10:00:00.000Z",
                "reason": "context budget", "whatIsDone": "parser", "whatRemains": "ui",
                "from": "decoy-from", "to": "decoy-to", "createdAt": "decoy-created"
              },
              {
                "from": "w1", "to": "w2", "createdAt": "2026-09-11T09:30:00Z",
                "whatIsDone": "legacy only", "whatRemains": "x"
              }
            ]}
        """.trimIndent()
        val expected = listOf(
            com.moe.model.HandoffNote(
                releasedBy = "worker-1", releasedAt = "2026-11-03T10:00:00.000Z",
                reason = "context budget", whatIsDone = "parser", whatRemains = "ui"
            ),
            com.moe.model.HandoffNote(whatIsDone = "legacy only", whatRemains = "x")
        )
        assertEquals(expected, parseTask(json).priorHandoffs)
        assertEquals(expected, parseSnapshotTask(json).priorHandoffs)
    }

    @Test
    fun `a malformed legacy time budget leaves unrelated error handling intact`() {
        for (shape in listOf("\"budget\": \"45m\"", "\"budget\": []", populatedLegacyTimeBudget)) {
            val single = parseTask(malformedTaskJson(shape))
            val snapshot = parseSnapshotTask(malformedTaskJson(shape))

            assertEquals("parser paths disagreed for $shape", single, snapshot)
            assertEquals("task-live", single.id)
            assertEquals("Live task", single.title)
            assertEquals("WORKING", single.status)
            assertEquals(0.0, single.order, 0.0)
            assertEquals(0, single.reopenCount)
            assertEquals(emptyList<String>(), single.definitionOfDone)
            assertNull(single.taskRails)
            assertEquals(emptyList<Any>(), single.comments)
            assertNull(single.metrics)
            assertTrue(single.implementationPlan.isEmpty())
            assertEquals("verified", single.reviewSummary)
        }
    }

    // ---- Blocker and human-attention metadata: display data only ----

    private val nullSafeGson = GsonBuilder().serializeNulls().create()

    private val blockerKeys = listOf(
        "needsHumanReview",
        "blockedReason",
        "blockedOnTaskIds",
        "blockedResourceId",
        "blockedFromStatus",
        "blockedAt"
    )

    /**
     * The six metadata values a parsed Task must carry, built without the production
     * parsers. [assertBlocker] compares them with Gson's null-serializing view of the
     * parsed Task, so an absent field fails as a dropped key instead of passing as a
     * default, and the suite compiles against a Task that does not declare the fields.
     */
    private fun expectedBlocker(
        needsHumanReview: Boolean = false,
        blockedReason: String? = null,
        blockedOnTaskIds: List<String>? = null,
        blockedResourceId: String? = null,
        blockedFromStatus: String? = null,
        blockedAt: String? = null
    ): JsonObject = JsonObject().apply {
        addProperty("needsHumanReview", needsHumanReview)
        addProperty("blockedReason", blockedReason)
        val ids = blockedOnTaskIds?.let { list -> JsonArray().also { array -> list.forEach { array.add(it) } } }
        add("blockedOnTaskIds", ids ?: JsonNull.INSTANCE)
        addProperty("blockedResourceId", blockedResourceId)
        addProperty("blockedFromStatus", blockedFromStatus)
        addProperty("blockedAt", blockedAt)
    }

    private fun assertBlocker(label: String, expected: JsonObject, task: Task) {
        assertEquals("$label: expectation must name all six keys", blockerKeys.toSet(), expected.keySet())
        val actual = nullSafeGson.toJsonTree(task).asJsonObject
        for (key in blockerKeys) {
            assertTrue("$label: parsed Task dropped $key", actual.has(key))
            assertEquals("$label: $key", expected.get(key), actual.get(key))
        }
    }

    /** A task payload with [members] spliced in verbatim as extra JSON object members. */
    @Test
    fun `task timestamps read verbatim through both parse paths and absent ones are null`() {
        val stamps = "\"createdAt\": \"2026-11-01T00:00:00.000Z\", \"updatedAt\": \"2026-11-04T12:34:56.789Z\", \"completedAt\": \"2026-11-04T12:00:00.000Z\""
        for ((path, task) in bothPaths(blockerTaskJson(stamps))) {
            assertEquals(path, "2026-11-01T00:00:00.000Z", task.createdAt)
            assertEquals(path, "2026-11-04T12:34:56.789Z", task.updatedAt)
            assertEquals(path, "2026-11-04T12:00:00.000Z", task.completedAt)
        }
        for ((path, task) in bothPaths(blockerTaskJson(""))) {
            assertNull(path, task.createdAt)
            assertNull(path, task.updatedAt)
            assertNull(path, task.completedAt)
        }
    }

    private fun blockerTaskJson(members: String, status: String = "BLOCKED", id: String = "task-blocked"): String {
        val extra = if (members.isBlank()) "" else "$members,"
        return """
        {
          $extra
          "id": "$id",
          "epicId": "epic-blocked",
          "title": "Blocked task",
          "description": "desc",
          "status": "$status",
          "priority": "HIGH",
          "order": 2.25,
          "definitionOfDone": ["dod-1"],
          "reopenReason": "qa reject",
          "assignedWorkerId": "worker-9"
        }
        """.trimIndent()
    }

    private fun blockerMembers(fields: Map<String, String>) =
        fields.entries.joinToString(",\n") { (key, literal) -> "\"$key\": $literal" }

    private fun snapshotTasks(vararg taskJson: String): List<Task> {
        val tasks = parseState(
            """{"project": {"id": "proj-1", "name": "Moe"}, "epics": [], "tasks": [${taskJson.joinToString(",")}]}"""
        ).tasks
        assertEquals("snapshot dropped a task", taskJson.size, tasks.size)
        return tasks
    }

    /** Parses one payload through the single-task update path AND the state snapshot path. */
    private fun bothPaths(taskJson: String, id: String = "task-blocked"): List<Pair<String, Task>> {
        val parsed = listOf("parseTask" to parseTask(taskJson), "parseState" to snapshotTasks(taskJson).single())
        for ((path, task) in parsed) assertEquals("$path lost the task identity", id, task.id)
        return parsed
    }

    private fun assertCompanions(label: String, task: Task, status: String = "BLOCKED") {
        assertEquals("$label: epicId", "epic-blocked", task.epicId)
        assertEquals("$label: title", "Blocked task", task.title)
        assertEquals("$label: status", status, task.status)
        assertEquals("$label: priority", "HIGH", task.priority)
        assertEquals("$label: order", 2.25, task.order, 0.0)
        assertEquals("$label: definitionOfDone", listOf("dod-1"), task.definitionOfDone)
        assertEquals("$label: reopenReason", "qa reject", task.reopenReason)
        assertEquals("$label: assignedWorkerId", "worker-9", task.assignedWorkerId)
    }

    /**
     * Fully populated metadata. The reason is multi-line Unicode with JSON escapes, the
     * dependency ids are out of order with a duplicate, and the timestamp carries an
     * offset and microseconds: every value must survive exactly as sent.
     */
    private val populatedBlockerMembers = """
        "needsHumanReview": true,
        "blockedReason": "Build box busy \u2014 lease held by task-other\n\t\"C:\\moe\\build\" ✓ 日本語 🚧",
        "blockedOnTaskIds": ["task-b", "task-a", "task-b"],
        "blockedResourceId": "jetbrains-gradle",
        "blockedFromStatus": "WORKING",
        "blockedAt": "2026-09-11T12:34:56.789123+03:00"
    """.trimIndent()

    private val populatedBlocker = expectedBlocker(
        needsHumanReview = true,
        blockedReason = "Build box busy \u2014 lease held by task-other\n\t\"C:\\moe\\build\" ✓ 日本語 🚧",
        blockedOnTaskIds = listOf("task-b", "task-a", "task-b"),
        blockedResourceId = "jetbrains-gradle",
        blockedFromStatus = "WORKING",
        blockedAt = "2026-09-11T12:34:56.789123+03:00"
    )

    /** One valid value per key, so every malformed case varies exactly one field. */
    private val validBlockerFields = linkedMapOf(
        "needsHumanReview" to "true",
        "blockedReason" to "\"waiting on task-a\"",
        "blockedOnTaskIds" to "[\"task-a\"]",
        "blockedResourceId" to "\"jetbrains-gradle\"",
        "blockedFromStatus" to "\"REVIEW\"",
        "blockedAt" to "\"2026-09-11T10:00:00Z\""
    )

    private val validBlocker = expectedBlocker(
        needsHumanReview = true,
        blockedReason = "waiting on task-a",
        blockedOnTaskIds = listOf("task-a"),
        blockedResourceId = "jetbrains-gradle",
        blockedFromStatus = "REVIEW",
        blockedAt = "2026-09-11T10:00:00Z"
    )

    @Test
    fun `populated blocker metadata survives snapshot and update parsing`() {
        val json = blockerTaskJson(populatedBlockerMembers)

        for ((path, task) in bothPaths(json)) {
            assertCompanions(path, task)
            assertBlocker(path, populatedBlocker, task)
        }
        assertEquals(parseTask(json), snapshotTasks(json).single())
    }

    @Test
    fun `a gson round trip preserves blocker metadata`() {
        for ((path, parsed) in bothPaths(blockerTaskJson(populatedBlockerMembers))) {
            assertBlocker(path, populatedBlocker, parsed)

            val restored = nullSafeGson.fromJson(nullSafeGson.toJson(parsed), Task::class.java)
            assertBlocker("$path via Gson", populatedBlocker, restored)
            assertEquals("$path via Gson", parsed, restored)

            val restoredJson = nullSafeGson.toJson(restored)
            assertEquals("$path reparsed by parseTask", parsed, parseTask(restoredJson))
            assertEquals("$path reparsed by parseState", parsed, snapshotTasks(restoredJson).single())
        }
    }

    @Test
    fun `absent blocker metadata parses to false and null defaults`() {
        val explicitNulls = blockerMembers(blockerKeys.associateWith { "null" })

        for ((shape, members) in listOf("omitted" to "", "explicit null" to explicitNulls)) {
            for ((path, task) in bothPaths(blockerTaskJson(members))) {
                assertCompanions("$path $shape", task)
                assertBlocker("$path $shape", expectedBlocker(), task)
            }
        }
    }

    @Test
    fun `wrong-kind blocker metadata is ignored field by field`() {
        // A single-member array is the shape Gson's asString and asBoolean silently unwrap.
        val notStrings = listOf("42", "-7.5", "true", "{\"text\": \"x\"}", "[\"x\"]")
        val notBooleans = listOf("\"true\"", "\"false\"", "1", "{\"value\": true}", "[true]")
        val notArrays = listOf("\"task-a\"", "42", "true", "{\"0\": \"task-a\"}")
        val cases = listOf("blockedReason", "blockedResourceId", "blockedFromStatus", "blockedAt")
            .flatMap { key -> notStrings.map { key to it } } +
            notBooleans.map { "needsHumanReview" to it } +
            notArrays.map { "blockedOnTaskIds" to it }
        val neighbour = blockerTaskJson(blockerMembers(validBlockerFields), id = "task-second")

        for ((key, literal) in cases) {
            val label = "$key=$literal"
            val json = blockerTaskJson(blockerMembers(validBlockerFields + (key to literal)))
            val expected = validBlocker.deepCopy().apply {
                add(key, if (key == "needsHumanReview") JsonPrimitive(false) else JsonNull.INSTANCE)
            }
            for ((path, task) in bothPaths(json)) {
                assertCompanions("$path $label", task)
                assertBlocker("$path $label", expected, task)
            }
            val (malformed, valid) = snapshotTasks(json, neighbour)
            assertEquals(label, listOf("task-blocked", "task-second"), listOf(malformed.id, valid.id))
            assertBlocker("neighbour of $label", validBlocker, valid)
        }
    }

    @Test
    fun `blocker dependency arrays keep only real strings in order`() {
        val large = (0 until 10_000).joinToString(",", "[", "]") { if (it % 2 == 0) "\"task-$it\"" else "$it" }
        val arrays = listOf(
            "[\"task-b\", 42, \"task-a\", true, null, {\"id\": \"task-x\"}, [\"task-c\"], \"task-b\", \"\", \"  \", \"42\"]" to
                listOf("task-b", "task-a", "task-b", "", "  ", "42"),
            "[]" to emptyList<String>(),
            "[1, false, null, {}, [\"task-a\"]]" to emptyList<String>(),
            large to (0 until 10_000 step 2).map { "task-$it" }
        )
        for ((literal, ids) in arrays) {
            for ((path, task) in bothPaths(blockerTaskJson("\"blockedOnTaskIds\": $literal"))) {
                assertBlocker("$path ${literal.take(48)}", expectedBlocker(blockedOnTaskIds = ids), task)
            }
        }

        for (members in listOf("", "\"blockedOnTaskIds\": null", "\"blockedOnTaskIds\": \"task-a\"")) {
            for ((path, task) in bothPaths(blockerTaskJson(members))) {
                assertBlocker("$path '$members'", expectedBlocker(), task)
            }
        }
    }

    @Test
    fun `a cleared payload does not inherit earlier blocker metadata`() {
        val explicitClear = blockerMembers(blockerKeys.associateWith { if (it == "needsHumanReview") "false" else "null" })

        val clearedByShape = listOf("omitted" to "", "explicit clear" to explicitClear).map { (shape, members) ->
            val blocked = bothPaths(blockerTaskJson(populatedBlockerMembers))
            val blockedBefore = blocked.map { (_, task) -> nullSafeGson.toJson(task) }

            val cleared = bothPaths(blockerTaskJson(members, status = "WORKING"))
            for ((path, task) in cleared) {
                assertCompanions("$path $shape", task, status = "WORKING")
                assertBlocker("$path $shape after BLOCKED", expectedBlocker(), task)
            }
            for ((index, earlier) in blocked.withIndex()) {
                val (path, task) = earlier
                assertEquals("$path earlier task changed", blockedBefore[index], nullSafeGson.toJson(task))
                assertBlocker("$path earlier task", populatedBlocker, task)
            }
            cleared
        }
        assertEquals(clearedByShape[0], clearedByShape[1])
    }

    @Test
    fun `human attention is independent of status reason and critique`() {
        for ((path, task) in bothPaths(blockerTaskJson("\"needsHumanReview\": true", status = "REVIEW"))) {
            assertCompanions("$path REVIEW", task, status = "REVIEW")
            assertBlocker("$path REVIEW", expectedBlocker(needsHumanReview = true), task)
        }

        val humanReason = "Needs human review: an operator must confirm the approach"
        val soundsHuman = blockerTaskJson(
            "\"blockedReason\": \"$humanReason\", " +
                "\"planCritiqueResult\": {\"verdict\": \"block\", \"concerns\": [\"needs a human decision\"]}"
        )
        for ((path, task) in bothPaths(soundsHuman)) {
            assertEquals("$path critique", "block", requireNotNull(task.planCritiqueResult).verdict)
            assertBlocker("$path human-sounding BLOCKED", expectedBlocker(blockedReason = humanReason), task)
        }

        val dataOnly = linkedMapOf(
            "blockedReason" to "\"\"",
            "blockedOnTaskIds" to "[\"\"]",
            "blockedResourceId" to "\" \"",
            "blockedFromStatus" to "\"NOT_A_STATUS\"",
            "blockedAt" to "\"last tuesday\""
        )
        val asSent = expectedBlocker(
            blockedReason = "",
            blockedOnTaskIds = listOf(""),
            blockedResourceId = " ",
            blockedFromStatus = "NOT_A_STATUS",
            blockedAt = "last tuesday"
        )
        for ((path, task) in bothPaths(blockerTaskJson(blockerMembers(dataOnly), status = "WORKING"))) {
            assertCompanions("$path WORKING", task, status = "WORKING")
            assertBlocker("$path WORKING", asSent, task)
        }
    }

    @Test
    fun `legacy task fields keep their permissive coercion`() {
        val legacy = """{"id": "task-legacy", "epicId": "epic-legacy", "title": 42, "hasPendingQuestion": "true"}"""

        for ((path, task) in bothPaths(legacy, id = "task-legacy")) {
            assertEquals("$path numeric title", "42", task.title)
            assertTrue("$path string hasPendingQuestion", task.hasPendingQuestion)
        }
    }

    // ------------------------------------------------------------- claude accounts

    private val rotationJson = """
        {
          "registryFile": "C:\\Users\\dev\\.moe\\claude-accounts.json",
          "switchAtPercent": 85,
          "error": null,
          "cli": { "node": "C:\\Program Files\\nodejs\\node.exe", "script": "C:\\moe\\daemon\\accounts\\cli.js" },
          "accounts": [
            {
              "id": "acct-1", "label": "Work Max", "signIn": "subscription", "signInCheckedAt": "2026-10-20T10:00:00.000Z",
              "windows": {
                "five_hour": { "percent": 92.5, "resetsAt": "2026-10-20T14:05:00.000Z" },
                "seven_day": { "percent": 40, "resetsAt": null }
              },
              "peakPercent": 92.5, "blockedUntil": "2026-10-20T14:05:00.000Z", "active": false, "seats": ["worker-a"],
              "vmToken": true
            },
            {
              "id": "acct-2", "label": "Personal", "signIn": "signed_out", "signInCheckedAt": null,
              "windows": {}, "peakPercent": null, "blockedUntil": null, "active": false, "seats": [], "vmToken": false
            },
            {
              "id": "acct-3", "label": "acct-3", "signIn": "subscription", "signInCheckedAt": "2026-10-20T09:00:00.000Z",
              "windows": { "five_hour": { "percent": 12, "resetsAt": "2026-10-20T15:00:00.000Z" } },
              "peakPercent": 12, "blockedUntil": null, "active": true, "seats": ["worker-b", "qa-c"]
            }
          ]
        }
    """.trimIndent()

    private val expectedRotation = AccountRotation(
        registryFile = "C:\\Users\\dev\\.moe\\claude-accounts.json",
        switchAtPercent = 85,
        error = null,
        cli = AccountCli("C:\\Program Files\\nodejs\\node.exe", "C:\\moe\\daemon\\accounts\\cli.js"),
        accounts = listOf(
            ClaudeAccount(
                id = "acct-1",
                label = "Work Max",
                signIn = "subscription",
                signInCheckedAt = "2026-10-20T10:00:00.000Z",
                windows = mapOf(
                    "five_hour" to UsageWindow(92.5, "2026-10-20T14:05:00.000Z"),
                    "seven_day" to UsageWindow(40.0, null)
                ),
                peakPercent = 92.5,
                blockedUntil = "2026-10-20T14:05:00.000Z",
                active = false,
                seats = listOf("worker-a"),
                vmToken = true
            ),
            ClaudeAccount(
                id = "acct-2",
                label = "Personal",
                signIn = "signed_out",
                signInCheckedAt = null,
                windows = emptyMap(),
                peakPercent = null,
                blockedUntil = null,
                active = false,
                seats = emptyList(),
                vmToken = false
            ),
            ClaudeAccount(
                id = "acct-3",
                label = "acct-3",
                signIn = "subscription",
                signInCheckedAt = "2026-10-20T09:00:00.000Z",
                windows = mapOf("five_hour" to UsageWindow(12.0, "2026-10-20T15:00:00.000Z")),
                peakPercent = 12.0,
                blockedUntil = null,
                active = true,
                seats = listOf("worker-b", "qa-c"),
                // An older daemon sends no flag: unknown, never set.
                vmToken = null
            )
        )
    )

    private fun parseRotation(json: String) =
        MoeJson.parseAccountRotation(JsonParser.parseString(json).asJsonObject)

    @Test
    fun `parseState reads the account rotation and each worker's account`() {
        val state = parseState(
            """
            {
              "project": { "id": "proj-1", "name": "Moe" },
              "epics": [], "tasks": [],
              "workers": [
                { "id": "worker-a", "type": "CLAUDE", "epicId": "", "status": "CODING", "accountId": "acct-1" },
                { "id": "worker-b", "type": "CODEX", "epicId": "", "status": "IDLE", "accountId": null },
                { "id": "worker-c", "type": "CLAUDE", "epicId": "", "status": "IDLE", "accountId": 42 },
                { "id": "worker-d", "type": "CLAUDE", "epicId": "", "status": "IDLE", "accountId": "" }
              ],
              "accountRotation": $rotationJson
            }
            """.trimIndent()
        )

        assertEquals(expectedRotation, state.accountRotation)
        assertEquals("acct-1", state.workers.single { it.id == "worker-a" }.accountId)
        for (id in listOf("worker-b", "worker-c", "worker-d")) {
            assertNull("$id accountId", state.workers.single { it.id == id }.accountId)
        }
    }

    @Test
    fun `account rotation preserves Codex support and legacy Claude rows together`() {
        val state = parseState(
            """
            {
              "project": { "id": "proj-1", "name": "Moe" }, "epics": [], "tasks": [],
              "accountRotation": {
                "registryFile": "accounts.json", "supportsCodex": true,
                "accounts": [{"id":"acct-1"}, {"id":"codex.1","provider":"codex","signIn":"subscription"}]
              }
            }
            """.trimIndent()
        )
        val rotation = requireNotNull(state.accountRotation)
        assertTrue(rotation.supportsCodex)
        assertEquals(listOf("claude", "codex"), rotation.accounts.map { it.provider })
        assertEquals("codex.1", rotation.accounts.single { it.signIn == "subscription" }.id)
    }

    @Test
    fun `a snapshot from a daemon without account rotation parses to null`() {
        for (member in listOf("", ",\"accountRotation\": null", ",\"accountRotation\": []", ",\"accountRotation\": {}")) {
            val state = parseState("""{ "project": { "id": "proj-1", "name": "Moe" }, "epics": [], "tasks": [] $member }""")
            assertNull("member '$member'", state.accountRotation)
        }
    }

    @Test
    fun `parseAccountRotation reads an ACCOUNTS_UPDATED payload exactly`() {
        assertEquals(expectedRotation, parseRotation(rotationJson))
    }

    @Test
    fun `parseAccountRotation needs a registry file string`() {
        for (member in listOf("", "\"registryFile\": \"\",", "\"registryFile\": \"  \",", "\"registryFile\": 7,", "\"registryFile\": null,")) {
            assertNull("member '$member'", parseRotation("""{ $member "switchAtPercent": 90, "accounts": [] }"""))
        }
    }

    @Test
    fun `parseAccountRotation keeps only a whole switch percent from 1 to 100`() {
        val cases = listOf(
            "1" to 1, "100" to 100, "90.0" to 90,
            "0" to 90, "101" to 90, "50.5" to 90, "\"80\"" to 90, "null" to 90, "true" to 90, "[]" to 90
        )
        for ((literal, expected) in cases) {
            val rotation = parseRotation("""{ "registryFile": "/home/dev/.moe/claude-accounts.json", "switchAtPercent": $literal }""")
            assertEquals("switchAtPercent $literal", expected, rotation?.switchAtPercent)
        }
    }

    @Test
    fun `parseAccountRotation drops bad accounts and reads wrong-typed fields as absent`() {
        val rotation = parseRotation(
            """
            {
              "registryFile": "/home/dev/.moe/claude-accounts.json",
              "error": "",
              "cli": { "node": "/usr/bin/node" },
              "accounts": [
                "acct-0",
                { "label": "no id" },
                { "id": "", "label": "blank id" },
                { "id": 42, "label": "numeric id" },
                {
                  "id": "acct-3", "label": "", "signIn": "bogus", "signInCheckedAt": 5,
                  "windows": { "five_hour": 5, "seven_day": { "percent": "40", "resetsAt": 7 } },
                  "peakPercent": "NaN", "blockedUntil": {}, "active": "true", "seats": ["worker-a", 2],
                  "vmToken": "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd"
                },
                { "id": "acct-3", "label": "a second acct-3" },
                {
                  "id": "acct-4", "signIn": "other", "signInCheckedAt": " ",
                  "windows": { "five_hour": { "percent": 5, "resetsAt": "" } }, "blockedUntil": "", "vmToken": 1
                }
              ]
            }
            """.trimIndent()
        )

        assertEquals(
            AccountRotation(
                registryFile = "/home/dev/.moe/claude-accounts.json",
                switchAtPercent = 90,
                error = null,
                cli = null,
                accounts = listOf(
                    ClaudeAccount(
                        id = "acct-3",
                        label = "acct-3",
                        signIn = "signed_out",
                        signInCheckedAt = null,
                        windows = mapOf("seven_day" to UsageWindow(null, null)),
                        peakPercent = null,
                        blockedUntil = null,
                        active = false,
                        seats = listOf("worker-a")
                    ),
                    // Blank times read as absent, so nothing renders "Spent until " with no time.
                    ClaudeAccount(
                        id = "acct-4",
                        label = "acct-4",
                        signIn = "other",
                        signInCheckedAt = null,
                        windows = mapOf("five_hour" to UsageWindow(5.0, null)),
                        peakPercent = null,
                        blockedUntil = null,
                        active = false,
                        seats = emptyList()
                    )
                )
            ),
            rotation
        )
        // A token-shaped vmToken value never survives parsing.
        assertFalse(rotation.toString().contains("sk-ant"))
    }

    @Test
    fun `parseAccountRotation reads vmToken as a real JSON boolean only`() {
        val cases = listOf(
            "true" to true, "false" to false,
            "\"true\"" to null, "\"false\"" to null, "1" to null, "0" to null, "null" to null, "{}" to null, "[]" to null
        )
        for ((literal, expected) in cases) {
            val rotation = parseRotation(
                """{ "registryFile": "/home/dev/.moe/claude-accounts.json", "accounts": [ { "id": "acct-1", "vmToken": $literal } ] }"""
            )
            assertEquals("vmToken $literal", expected, rotation?.accounts?.single()?.vmToken)
        }
    }

    @Test
    fun `parseAccountRotation keeps the daemon's error text`() {
        val rotation = parseRotation(
            """{ "registryFile": "/home/dev/.moe/claude-accounts.json", "error": "unknown key \"foo\" in accounts[0]", "accounts": [] }"""
        )
        assertEquals("unknown key \"foo\" in accounts[0]", rotation?.error)
        assertTrue(rotation?.accounts?.isEmpty() == true)
    }
}
