package com.moe.util

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.moe.model.AccountCli
import com.moe.model.AccountRotation
import com.moe.model.ActivityEvent
import com.moe.model.ChatChannel
import com.moe.model.ClaudeAccount
import com.moe.model.ChatMessage
import com.moe.model.Decision
import com.moe.model.PinEntry
import com.moe.model.Epic
import com.moe.model.EpicMetricsAggregate
import com.moe.model.FailedDodItem
import com.moe.model.HandoffNote
import com.moe.model.ImplementationStep
import com.moe.model.MAX_SAFE_PLAN_REVISION
import com.moe.model.MetricsAggregate
import com.moe.model.MoeState
import com.moe.model.PlanCritiqueResult
import com.moe.model.Project
import com.moe.model.ProjectSettings
import com.moe.model.RailProposal
import com.moe.model.StepAmendment
import com.moe.model.Task
import com.moe.model.TaskComment
import com.moe.model.TaskMetrics
import com.moe.model.TaskSizingThresholds
import com.moe.model.TaskVerification
import com.moe.model.TaskDelivery
import com.moe.model.DeliveryCandidate
import com.moe.model.DeliveryCheckRun
import com.moe.model.DeliveryReceipt
import com.moe.model.Team
import com.moe.model.UsageWindow
import com.moe.model.Worker
import java.math.BigDecimal

object MoeJson {
    private val MAX_SAFE_PLAN_REVISION_DECIMAL: BigDecimal = BigDecimal.valueOf(MAX_SAFE_PLAN_REVISION)
    /** 2^53-1, JS Number.MAX_SAFE_INTEGER: the largest delivery check exit code the daemon accepts. */
    private val MAX_SAFE_EXIT: BigDecimal = BigDecimal(9007199254740991L)

    private fun JsonObject.getStringOrNull(key: String): String? {
        val element = get(key) ?: return null
        if (element.isJsonNull) return null
        return try {
            if (element.isJsonPrimitive) element.asString else null
        } catch (_: Exception) {
            null
        }
    }

    private fun JsonObject.getStringOrDefault(key: String, default: String): String {
        val element = get(key)
        if (element == null || element.isJsonNull) return default
        return try {
            if (element.isJsonPrimitive) element.asString else default
        } catch (_: Exception) {
            default
        }
    }

    private fun JsonObject.getDoubleOrDefault(key: String, default: Double): Double {
        val element = get(key)
        if (element == null || element.isJsonNull) return default
        return try {
            element.asDouble
        } catch (_: Exception) {
            default
        }
    }

    private fun JsonObject.getIntOrDefault(key: String, default: Int): Int {
        val element = get(key)
        if (element == null || element.isJsonNull) return default
        return try {
            element.asInt
        } catch (_: Exception) {
            default
        }
    }

    private fun JsonObject.getIntOrNull(key: String): Int? {
        val element = get(key) ?: return null
        if (element.isJsonNull) return null
        return try { element.asInt } catch (_: Exception) { null }
    }

    private fun JsonObject.getLongOrNull(key: String): Long? {
        val element = get(key) ?: return null
        if (element.isJsonNull) return null
        return try { element.asLong } catch (_: Exception) { null }
    }

    private fun JsonObject.getDoubleOrNull(key: String): Double? {
        val element = get(key) ?: return null
        if (element.isJsonNull) return null
        return try { element.asDouble } catch (_: Exception) { null }
    }

    private fun getBooleanOrDefault(obj: JsonObject, key: String, default: Boolean): Boolean {
        val element = obj.get(key) ?: return default
        if (element.isJsonNull) return default
        return try { element.asBoolean } catch (_: Exception) { default }
    }

    /**
     * Honours the value ONLY when it is a real JSON boolean, so a `default` of
     * true reproduces the daemon's `settings.X !== false` and a default of false
     * reproduces `settings.X === true` for every JSON shape.
     *
     * [getBooleanOrDefault] cannot be used for landing policy: Gson's `asBoolean`
     * routes a JSON string through `Boolean.parseBoolean`, turning `"no"` into
     * false where the daemon's `"no" !== false` is true.
     */
    private fun getStrictBooleanOrDefault(obj: JsonObject, key: String, default: Boolean): Boolean {
        val element = obj.get(key) ?: return default
        if (!element.isJsonPrimitive) return default
        val primitive = element.asJsonPrimitive
        return if (primitive.isBoolean) primitive.asBoolean else default
    }

    /**
     * Honours the value ONLY when it is a real JSON string, so a number or a boolean counts as unset.
     * Mirrors the readers that apply `qualityGate` and `consolidationBranch`: `scripts/moe-agent.sh`
     * (`isinstance(v, str)`, else `''`) and `completeTask.ts` (`typeof === 'string'`).
     *
     * [getStringOrDefault] cannot be used for landing policy: Gson's `asString` turns `42` into "42"
     * and `true` into the literal branch "true". Never throws.
     */
    private fun JsonObject.getStrictStringOrDefault(key: String, default: String): String {
        val element = get(key)
        return if (element != null && element.isJsonPrimitive && element.asJsonPrimitive.isString) element.asString else default
    }

    /**
     * Honours the value ONLY when it is a real JSON number that is an exact Int above 0, else null.
     * Mirrors `positiveInt` in `packages/moe-daemon/src/util/planSize.ts` (typeof number,
     * Number.isInteger, above 0, else the default).
     *
     * [getIntOrNull] cannot be used for plan-size policy: Gson's `asInt` turns "9" into 9 and truncates
     * 7.5 to 7. The original literal is re-read exactly as [BigDecimal] (see [getPlanRevisionOrNull]), so
     * a fraction, a numeric string, zero, a negative and a value past Int all give null. Values above
     * Int.MAX_VALUE are null where the daemon would accept them; no real plan limit is that large.
     * Never throws.
     */
    private fun JsonObject.getPositiveIntOrNull(key: String): Int? {
        val primitive = get(key)?.takeIf { it.isJsonPrimitive }?.asJsonPrimitive ?: return null
        if (!primitive.isNumber) return null
        return try {
            val value = BigDecimal(primitive.asString)
            if (value.signum() <= 0 || value > BigDecimal(Int.MAX_VALUE)) null else value.intValueExact()
        } catch (_: NumberFormatException) {
            null
        } catch (_: ArithmeticException) {
            null
        }
    }

    private fun JsonObject.getStringListOrDefault(key: String, default: List<String> = emptyList()): List<String> {
        val element = get(key)
        if (element == null || element.isJsonNull || !element.isJsonArray) return default
        return element.asJsonArray.mapNotNull {
            try {
                if (it.isJsonPrimitive) it.asString else null
            } catch (_: Exception) {
                null
            }
        }
    }

    private fun JsonObject.getStringListOrNull(key: String): List<String>? {
        val element = get(key)
        if (element == null || element.isJsonNull || !element.isJsonArray) return null
        return element.asJsonArray.mapNotNull {
            try {
                if (it.isJsonPrimitive) it.asString else null
            } catch (_: Exception) {
                null
            }
        }
    }

    /**
     * Strict readers for the task blocker metadata only. The permissive getters above
     * read `asString` from any JSON primitive, so a numeric 42 would become the task id
     * "42" and `true` the reason "true"; these honour real JSON strings and nothing else.
     */
    private fun JsonObject.getStrictStringOrNull(key: String): String? {
        val element = get(key)
        if (element == null || !element.isJsonPrimitive) return null
        val primitive = element.asJsonPrimitive
        return if (primitive.isString) primitive.asString else null
    }

    /**
     * Reads the plan revision an approval must quote back. Absent means a legacy
     * task, effective 0; anything present that is not an exact integer in
     * `0..MAX_SAFE_PLAN_REVISION` yields null so the value stays unusable instead
     * of collapsing into an approvable 0 or a truncated revision.
     *
     * Neither [getLongOrNull] nor `asLong` can be used: Gson coerces there, so
     * "17" becomes 17 and 9007199254740991.1 truncates to a valid-looking
     * revision. The original decimal literal is re-read exactly as [BigDecimal]
     * and only [BigDecimal.longValueExact] may convert it.
     */
    private fun JsonObject.getPlanRevisionOrNull(key: String): Long? {
        val element = get(key) ?: return 0L
        if (!element.isJsonPrimitive) return null
        val primitive = element.asJsonPrimitive
        if (!primitive.isNumber) return null
        return try {
            val decimal = BigDecimal(primitive.asString)
            if (decimal.signum() < 0 || decimal > MAX_SAFE_PLAN_REVISION_DECIMAL) {
                null
            } else {
                decimal.longValueExact()
            }
        } catch (_: NumberFormatException) {
            null
        } catch (_: ArithmeticException) {
            null
        }
    }

    /** Keeps only real JSON string members, in order; `[]` and all-invalid arrays give an empty list. */
    private fun JsonObject.getStrictStringListOrNull(key: String): List<String>? {
        val element = get(key)
        if (element == null || !element.isJsonArray) return null
        return element.asJsonArray.mapNotNull {
            if (it.isJsonPrimitive && it.asJsonPrimitive.isString) it.asString else null
        }
    }

    private fun parseColumnLimits(settingsJson: JsonObject): Map<String, Int>? {
        val columnLimits = settingsJson.get("columnLimits")
            ?.takeIf { it.isJsonObject }
            ?.asJsonObject
            ?: return null
        return columnLimits.entrySet().mapNotNull { (key, value) ->
            val limit = try {
                if (value.isJsonPrimitive) value.asInt else null
            } catch (_: Exception) {
                null
            }
            limit?.takeIf { it > 0 }?.let { key to it }
        }.toMap().takeIf { it.isNotEmpty() }
    }

    /**
     * Mirrors `resolveTaskSizing` in `packages/moe-daemon/src/util/planSize.ts`:
     * each threshold must be a positive int or the default is used, and a max
     * below its warn is lifted to the warn value so a partial hand edit of
     * project.json cannot render an inverted band.
     */
    private fun parseTaskSizing(settingsJson: JsonObject): TaskSizingThresholds {
        val sizing = settingsJson.get("taskSizing")
            ?.takeIf { it.isJsonObject }
            ?.asJsonObject
            ?: JsonObject()
        val warnSteps = sizing.getPositiveIntOrNull("warnSteps") ?: 8
        val warnDistinctFiles = sizing.getPositiveIntOrNull("warnDistinctFiles") ?: 5
        return TaskSizingThresholds(
            warnSteps = warnSteps,
            maxSteps = maxOf(warnSteps, sizing.getPositiveIntOrNull("maxSteps") ?: 12),
            warnDistinctFiles = warnDistinctFiles,
            maxDistinctFiles = maxOf(warnDistinctFiles, sizing.getPositiveIntOrNull("maxDistinctFiles") ?: 10)
        )
    }

    /**
     * `.moe/project.json` is hand-editable, so no read here may throw: every
     * value guards its JSON type and falls back to the daemon's own default. A
     * malformed settings block must degrade to defaults, never crash the state
     * parse and blank the board.
     */
    private fun parseProjectSettings(settingsJson: JsonObject?): ProjectSettings {
        val settings = settingsJson ?: JsonObject()
        val approvalMode = settings.getStringOrDefault("approvalMode", "CONTROL")
            .takeIf { it in setOf("CONTROL", "SPEED", "TURBO") }
            ?: "CONTROL"
        val attribution = settings.get("attribution")
            ?.takeIf { it.isJsonObject }
            ?.asJsonObject
            ?: JsonObject()
        return ProjectSettings(
            approvalMode = approvalMode,
            speedModeDelayMs = settings.getIntOrDefault("speedModeDelayMs", 2000),
            agentCommand = settings.getStringOrDefault("agentCommand", "claude").ifBlank { "claude" },
            enableAgentTeams = getBooleanOrDefault(settings, "enableAgentTeams", false),
            columnLimits = parseColumnLimits(settings),
            autoCommit = getStrictBooleanOrDefault(settings, "autoCommit", true),
            checkpointCommits = getStrictBooleanOrDefault(settings, "checkpointCommits", true),
            checkpointPush = getStrictBooleanOrDefault(settings, "checkpointPush", true),
            commitBoardState = getStrictBooleanOrDefault(settings, "commitBoardState", true),
            commitHooks = getStrictBooleanOrDefault(settings, "commitHooks", false),
            consolidationBranch = settings.getStrictStringOrDefault("consolidationBranch", "").trim(),
            qualityGate = settings.getStrictStringOrDefault("qualityGate", "").trim(),
            qualityGateScope = settings.getStringOrDefault("qualityGateScope", "epicFinal")
                .takeIf { it in setOf("epicFinal", "everyTask") }
                ?: "epicFinal",
            attributionUndeclared = attribution.getStringOrDefault("undeclared", "solo")
                .takeIf { it in setOf("solo", "never", "always") }
                ?: "solo",
            taskSizing = parseTaskSizing(settings),
            worktreeMode = settings.getStrictStringOrNull("worktreeMode")?.takeIf { it == "on" || it == "off" }
        )
    }

    fun parseState(payload: JsonObject): MoeState {
        val projectJson = payload.get("project")
            ?.takeIf { it.isJsonObject }
            ?.asJsonObject
            ?: JsonObject()
        val project = Project(
            id = projectJson.getStringOrDefault("id", "unknown"),
            name = projectJson.getStringOrDefault("name", "Unknown"),
            rootPath = projectJson.getStringOrDefault("rootPath", ""),
            settings = parseProjectSettings(
                projectJson.get("settings")
                    ?.takeIf { it.isJsonObject }
                    ?.asJsonObject
            )
        )

        val epicsArray = payload.get("epics")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?: JsonArray()
        val tasksArray = payload.get("tasks")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?: JsonArray()
        val proposalsArray = payload.get("proposals")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?: JsonArray()
        val workersArray = payload.get("workers")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?: JsonArray()
        val teamsArray = payload.get("teams")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?: JsonArray()
        val channelsArray = payload.get("channels")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?: JsonArray()
        val epics = parseEpics(epicsArray)
        val tasks = parseTasks(tasksArray)
        val proposals = parseProposals(proposalsArray)
        val workers = parseWorkers(workersArray)
        val teams = parseTeams(teamsArray)
        val channels = parseChannels(channelsArray)
        val accountRotation = payload.get("accountRotation")
            ?.takeIf { it.isJsonObject }
            ?.asJsonObject
            ?.let { parseAccountRotation(it) }

        return MoeState(project, epics, tasks, proposals, workers, teams, channels, accountRotation)
    }

    private fun parseEpics(array: JsonArray): List<Epic> {
        return array.mapNotNull { element ->
            // A null or non-object element is skipped, as every sibling parser does: one bad entry must not drop the board.
            if (!element.isJsonObject) return@mapNotNull null
            val obj = element.asJsonObject
            val id = obj.getStringOrNull("id") ?: return@mapNotNull null
            val title = obj.getStringOrNull("title") ?: return@mapNotNull null
            val rails = obj.getStringListOrDefault("epicRails")
            Epic(
                id = id,
                title = title,
                description = obj.getStringOrDefault("description", ""),
                architectureNotes = obj.getStringOrDefault("architectureNotes", ""),
                epicRails = rails,
                status = obj.getStringOrDefault("status", "PLANNED"),
                order = obj.getDoubleOrDefault("order", 0.0),
                createdAt = obj.getStringOrDefault("createdAt", ""),
                updatedAt = obj.getStringOrDefault("updatedAt", "")
            )
        }
    }

    private fun parseComments(obj: JsonObject): List<TaskComment> {
        return obj.get("comments")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?.mapNotNull { element ->
                if (!element.isJsonObject) return@mapNotNull null
                val c = element.asJsonObject
                TaskComment(
                    id = c.getStringOrDefault("id", "unknown"),
                    author = c.getStringOrDefault("author", "unknown"),
                    content = c.getStringOrDefault("content", ""),
                    timestamp = c.getStringOrDefault("timestamp", "")
                )
            }
            ?: emptyList()
    }

    private fun parseTasks(array: JsonArray): List<Task> {
        return array.mapNotNull { element ->
            if (!element.isJsonObject) return@mapNotNull null
            val obj = element.asJsonObject
            val id = obj.getStringOrNull("id") ?: return@mapNotNull null
            val epicId = obj.getStringOrNull("epicId") ?: return@mapNotNull null
            val dod = obj.getStringListOrDefault("definitionOfDone")
            val plan = obj.get("implementationPlan")
                ?.takeIf { it.isJsonArray }
                ?.asJsonArray
                ?.mapNotNull { if (it.isJsonNull || !it.isJsonObject) null else parseImplementationStep(it.asJsonObject) }
                ?: emptyList()
            Task(
                id = id,
                epicId = epicId,
                title = obj.getStringOrDefault("title", "Untitled task"),
                description = obj.getStringOrDefault("description", ""),
                status = obj.getStringOrDefault("status", "BACKLOG"),
                priority = obj.getStringOrDefault("priority", "MEDIUM"),
                order = obj.getDoubleOrDefault("order", 0.0),
                definitionOfDone = dod,
                implementationPlan = plan,
                prLink = obj.getStringOrNull("prLink"),
                reopenReason = obj.getStringOrNull("reopenReason"),
                assignedWorkerId = obj.getStringOrNull("assignedWorkerId"),
                comments = parseComments(obj),
                hasPendingQuestion = getBooleanOrDefault(obj, "hasPendingQuestion", false),
                contextFetchedBy = obj.getStringListOrNull("contextFetchedBy"),
                stepsCompleted = obj.getStringListOrNull("stepsCompleted"),
                reopenCount = obj.getIntOrDefault("reopenCount", 0),
                taskRails = obj.getStringListOrNull("taskRails"),
                metrics = parseTaskMetrics(obj),
                priorHandoffs = parseHandoffs(obj),
                failedDodItems = parseFailedDodItems(obj),
                planCritiqueResult = parsePlanCritiqueResult(obj),
                planSizeWarnings = obj.getStringListOrNull("planSizeWarnings"),
                verification = parseVerification(obj),
                reviewSummary = obj.getStringOrNull("reviewSummary"),
                needsHumanReview = getStrictBooleanOrDefault(obj, "needsHumanReview", false),
                blockedReason = obj.getStrictStringOrNull("blockedReason"),
                blockedOnTaskIds = obj.getStrictStringListOrNull("blockedOnTaskIds"),
                blockedResourceId = obj.getStrictStringOrNull("blockedResourceId"),
                blockedFromStatus = obj.getStrictStringOrNull("blockedFromStatus"),
                blockedAt = obj.getStrictStringOrNull("blockedAt"),
                planRevision = obj.getPlanRevisionOrNull("planRevision"),
                delivery = parseDelivery(obj),
                createdAt = obj.getStringOrNull("createdAt"),
                updatedAt = obj.getStringOrNull("updatedAt"),
                completedAt = obj.getStringOrNull("completedAt")
            )
        }
    }

    private fun JsonObject.deliveryObject(key: String): JsonObject? =
        get(key)?.takeIf { it.isJsonObject }?.asJsonObject

    /**
     * Exact safe integers only (|n| <= 2^53-1), the same rule as the daemon and VS Code (Number.isSafeInteger).
     * Do not coerce strings, truncate fractions or wrap overflow into a passing code.
     */
    private fun JsonObject.deliveryExitCode(): Long? {
        val primitive = get("exitCode")?.takeIf { it.isJsonPrimitive }?.asJsonPrimitive ?: return null
        if (!primitive.isNumber) return null
        return try {
            val value = BigDecimal(primitive.asString)
            if (value.abs() > MAX_SAFE_EXIT) null else value.longValueExact()
        } catch (_: NumberFormatException) {
            null
        } catch (_: ArithmeticException) {
            null
        }
    }

    private fun parseDelivery(obj: JsonObject): TaskDelivery? {
        val delivery = obj.deliveryObject("delivery") ?: return null
        return TaskDelivery(
            currentCandidate = delivery.deliveryObject("currentCandidate")?.let {
                DeliveryCandidate(
                    id = it.getStrictStringOrNull("id"), treeSha = it.getStrictStringOrNull("treeSha"),
                    shortSha = it.getStrictStringOrNull("shortSha"), baseRevision = it.getStrictStringOrNull("baseRevision")
                )
            },
            latestCheckRun = delivery.deliveryObject("latestCheckRun")?.let {
                DeliveryCheckRun(
                    it.getStrictStringOrNull("command"), it.deliveryExitCode(),
                    it.getStrictStringOrNull("source")?.takeIf { source -> source == "runner-observed" || source == "agent-reported" },
                    // Verbatim, never whitelisted: the presentation fails closed on anything but "passed".
                    outcome = it.getStrictStringOrNull("outcome")
                )
            },
            deliveryReceipt = delivery.deliveryObject("deliveryReceipt")?.let {
                DeliveryReceipt(it.getStrictStringOrNull("target"), it.getStrictStringOrNull("landedRevision"))
            },
            attemptPhase = delivery.getStrictStringOrNull("attemptPhase"),
            requiredCheckSatisfied = delivery.get("requiredCheckSatisfied")
                ?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }?.asBoolean
        )
    }

    private fun parseTaskMetrics(obj: JsonObject): TaskMetrics? {
        val element = obj.get("metrics") ?: return null
        if (element.isJsonNull || !element.isJsonObject) return null
        val m = element.asJsonObject
        return TaskMetrics(
            plannedStepCount = m.getIntOrNull("plannedStepCount"),
            plannedDistinctFileCount = m.getIntOrNull("plannedDistinctFileCount"),
            executedStepCount = m.getIntOrNull("executedStepCount"),
            reopenCount = m.getIntOrNull("reopenCount"),
            rejectCount = m.getIntOrNull("rejectCount"),
            wallClockMs = m.getLongOrNull("wallClockMs"),
            firstClaimAt = m.getStringOrNull("firstClaimAt"),
            doneAt = m.getStringOrNull("doneAt")
        )
    }

    private fun parseHandoffs(obj: JsonObject): List<HandoffNote>? {
        val element = obj.get("priorHandoffs") ?: return null
        if (element.isJsonNull || !element.isJsonArray) return null
        return element.asJsonArray.mapNotNull { el ->
            if (!el.isJsonObject) return@mapNotNull null
            val h = el.asJsonObject
            HandoffNote(
                releasedBy = h.getStringOrNull("releasedBy"),
                releasedAt = h.getStringOrNull("releasedAt"),
                reason = h.getStringOrNull("reason"),
                whatIsDone = h.getStringOrNull("whatIsDone"),
                whatRemains = h.getStringOrNull("whatRemains"),
                pitfalls = h.getStringOrNull("pitfalls"),
                openQuestions = h.getStringOrNull("openQuestions")
            )
        }
    }

    private fun parseFailedDodItems(obj: JsonObject): List<FailedDodItem>? {
        val element = obj.get("failedDodItems") ?: return null
        if (element.isJsonNull || !element.isJsonArray) return null
        return element.asJsonArray.mapNotNull { el ->
            if (!el.isJsonObject) return@mapNotNull null
            val f = el.asJsonObject
            val item = f.getStringOrNull("item") ?: return@mapNotNull null
            FailedDodItem(
                item = item,
                rejectedAt = f.getStringOrNull("rejectedAt"),
                rejectedBy = f.getStringOrNull("rejectedBy")
            )
        }
    }

    private fun parseVerification(obj: JsonObject): TaskVerification? {
        val element = obj.get("verification") ?: return null
        if (element.isJsonNull || !element.isJsonObject) return null
        val v = element.asJsonObject
        val command = v.getStringOrNull("command") ?: return null
        return TaskVerification(
            command = command,
            exitCode = v.getIntOrNull("exitCode"),
            outputTail = v.getStringOrNull("outputTail"),
            reportedAt = v.getStringOrNull("reportedAt")
        )
    }

    private fun parsePlanCritiqueResult(obj: JsonObject): PlanCritiqueResult? {
        val element = obj.get("planCritiqueResult") ?: return null
        if (element.isJsonNull || !element.isJsonObject) return null
        val c = element.asJsonObject
        val verdict = c.getStringOrNull("verdict") ?: return null
        return PlanCritiqueResult(
            verdict = verdict,
            concerns = c.getStringListOrNull("concerns"),
            reviewedBy = c.getStringOrNull("reviewedBy"),
            reviewedAt = c.getStringOrNull("reviewedAt")
        )
    }

    fun parseMetricsAggregate(obj: JsonObject): MetricsAggregate {
        val perEpicArr = obj.get("perEpic")?.takeIf { it.isJsonArray }?.asJsonArray
        val perEpic = perEpicArr?.mapNotNull { el ->
            if (!el.isJsonObject) return@mapNotNull null
            val e = el.asJsonObject
            val id = e.getStringOrNull("epicId") ?: return@mapNotNull null
            EpicMetricsAggregate(
                epicId = id,
                epicTitle = e.getStringOrNull("epicTitle"),
                completed = e.getIntOrDefault("completed", 0),
                avgReopenCount = e.getDoubleOrNull("avgReopenCount"),
                avgWallClockMs = e.getLongOrNull("avgWallClockMs")
            )
        } ?: emptyList()
        return MetricsAggregate(
            firstPassApprovalPct = obj.getDoubleOrNull("firstPassApprovalPct"),
            avgWallClockMs = obj.getLongOrNull("avgWallClockMs"),
            avgReopenCount = obj.getDoubleOrNull("avgReopenCount"),
            totalCompleted = obj.getIntOrNull("totalCompleted"),
            perEpic = perEpic
        )
    }

    private fun parseImplementationStep(obj: JsonObject): ImplementationStep {
        val files = obj.getStringListOrDefault("affectedFiles")
        return ImplementationStep(
            stepId = obj.getStringOrDefault("stepId", "unknown"),
            description = obj.getStringOrDefault("description", ""),
            status = obj.getStringOrDefault("status", "PENDING"),
            affectedFiles = files,
            modifiedFiles = obj.getStringListOrNull("modifiedFiles"),
            note = obj.getStringOrNull("note"),
            startedAt = obj.getStringOrNull("startedAt"),
            completedAt = obj.getStringOrNull("completedAt"),
            amendments = parseStepAmendments(obj),
            activeAmendmentId = obj.getStrictStringOrNull("activeAmendmentId")
        )
    }

    /**
     * A step's amendment history. .moe/tasks is hand-editable, so a non-array holder yields
     * an empty list and an entry that is not an object, or whose amendmentId or description
     * is not a real JSON string, is skipped; nothing here throws or drops the step.
     */
    private fun parseStepAmendments(obj: JsonObject): List<StepAmendment> {
        val holder = obj.get("amendments")?.takeIf { it.isJsonArray } ?: return emptyList()
        return holder.asJsonArray.mapNotNull { entry ->
            if (!entry.isJsonObject) return@mapNotNull null
            val a = entry.asJsonObject
            StepAmendment(
                amendmentId = a.getStrictStringOrNull("amendmentId") ?: return@mapNotNull null,
                description = a.getStrictStringOrNull("description") ?: return@mapNotNull null,
                reason = a.getStrictStringOrNull("reason"),
                amendedBy = a.getStrictStringOrNull("amendedBy"),
                amendedAt = a.getStrictStringOrNull("amendedAt")
            )
        }
    }

    fun parseTask(obj: JsonObject): Task {
        val dod = obj.getStringListOrDefault("definitionOfDone")
        val plan = obj.get("implementationPlan")
            ?.takeIf { it.isJsonArray }
            ?.asJsonArray
            ?.mapNotNull { if (it.isJsonNull || !it.isJsonObject) null else parseImplementationStep(it.asJsonObject) }
            ?: emptyList()
        return Task(
            id = obj.getStringOrDefault("id", "unknown"),
            epicId = obj.getStringOrDefault("epicId", "unknown"),
            title = obj.getStringOrDefault("title", "Untitled task"),
            description = obj.getStringOrDefault("description", ""),
            status = obj.getStringOrDefault("status", "BACKLOG"),
            priority = obj.getStringOrDefault("priority", "MEDIUM"),
            order = obj.getDoubleOrDefault("order", 0.0),
            definitionOfDone = dod,
            implementationPlan = plan,
            prLink = obj.getStringOrNull("prLink"),
            reopenReason = obj.getStringOrNull("reopenReason"),
            assignedWorkerId = obj.getStringOrNull("assignedWorkerId"),
            comments = parseComments(obj),
            hasPendingQuestion = getBooleanOrDefault(obj, "hasPendingQuestion", false),
            contextFetchedBy = obj.getStringListOrNull("contextFetchedBy"),
            stepsCompleted = obj.getStringListOrNull("stepsCompleted"),
            reopenCount = obj.getIntOrDefault("reopenCount", 0),
            taskRails = obj.getStringListOrNull("taskRails"),
            metrics = parseTaskMetrics(obj),
            priorHandoffs = parseHandoffs(obj),
            failedDodItems = parseFailedDodItems(obj),
            planCritiqueResult = parsePlanCritiqueResult(obj),
            planSizeWarnings = obj.getStringListOrNull("planSizeWarnings"),
            verification = parseVerification(obj),
            reviewSummary = obj.getStringOrNull("reviewSummary"),
            needsHumanReview = getStrictBooleanOrDefault(obj, "needsHumanReview", false),
            blockedReason = obj.getStrictStringOrNull("blockedReason"),
            blockedOnTaskIds = obj.getStrictStringListOrNull("blockedOnTaskIds"),
            blockedResourceId = obj.getStrictStringOrNull("blockedResourceId"),
            blockedFromStatus = obj.getStrictStringOrNull("blockedFromStatus"),
            blockedAt = obj.getStrictStringOrNull("blockedAt"),
            planRevision = obj.getPlanRevisionOrNull("planRevision"),
            delivery = parseDelivery(obj),
            createdAt = obj.getStringOrNull("createdAt"),
            updatedAt = obj.getStringOrNull("updatedAt"),
            completedAt = obj.getStringOrNull("completedAt")
        )
    }

    fun parseEpic(obj: JsonObject): Epic {
        val rails = obj.getStringListOrDefault("epicRails")
        return Epic(
            id = obj.getStringOrDefault("id", "unknown"),
            title = obj.getStringOrDefault("title", "Untitled epic"),
            description = obj.getStringOrDefault("description", ""),
            architectureNotes = obj.getStringOrDefault("architectureNotes", ""),
            epicRails = rails,
            status = obj.getStringOrDefault("status", "PLANNED"),
            order = obj.getDoubleOrDefault("order", 0.0),
            createdAt = obj.getStringOrDefault("createdAt", ""),
            updatedAt = obj.getStringOrDefault("updatedAt", "")
        )
    }

    private fun parseProposals(array: JsonArray): List<RailProposal> {
        return array.mapNotNull { element ->
            if (!element.isJsonObject) return@mapNotNull null
            parseProposal(element.asJsonObject)
        }
    }

    fun parseProposal(obj: JsonObject): RailProposal {
        return RailProposal(
            id = obj.getStringOrDefault("id", "unknown"),
            workerId = obj.getStringOrDefault("workerId", ""),
            taskId = obj.getStringOrDefault("taskId", ""),
            proposalType = obj.getStringOrDefault("proposalType", "ADD_RAIL"),
            targetScope = obj.getStringOrDefault("targetScope", "TASK"),
            currentValue = obj.getStringOrNull("currentValue"),
            proposedValue = obj.getStringOrDefault("proposedValue", ""),
            reason = obj.getStringOrDefault("reason", ""),
            status = obj.getStringOrDefault("status", "PENDING"),
            createdAt = obj.getStringOrDefault("createdAt", "")
        )
    }

    private fun parseWorkers(array: JsonArray): List<Worker> {
        return array.mapNotNull { element ->
            if (!element.isJsonObject) return@mapNotNull null
            parseWorker(element.asJsonObject)
        }
    }

    fun parseWorker(obj: JsonObject): Worker {
        return Worker(
            id = obj.getStringOrDefault("id", "unknown"),
            type = obj.getStringOrDefault("type", "CLAUDE"),
            epicId = obj.getStringOrDefault("epicId", ""),
            currentTaskId = obj.getStringOrNull("currentTaskId"),
            status = obj.getStringOrDefault("status", "IDLE"),
            lastError = obj.getStringOrNull("lastError"),
            teamId = obj.getStringOrNull("teamId"),
            accountId = obj.getStrictStringOrNull("accountId")?.takeIf { it.isNotBlank() }
        )
    }

    /**
     * The snapshot's `accountRotation`, or a whole `ACCOUNTS_UPDATED` payload.
     * Null when `registryFile` is missing, which only a payload that is not a
     * rotation view can lack. Every field is read strictly (real JSON types
     * only) because the Accounts tab turns `cli` and the ids into a command line.
     */
    fun parseAccountRotation(obj: JsonObject): AccountRotation? {
        val registryFile = obj.getStrictStringOrNull("registryFile")?.takeIf { it.isNotBlank() } ?: return null
        val switchAtPercent = obj.getStrictFiniteDoubleOrNull("switchAtPercent")
            ?.takeIf { it % 1.0 == 0.0 && it in 1.0..100.0 }
            ?.toInt()
            ?: 90
        val cli = obj.get("cli")?.takeIf { it.isJsonObject }?.asJsonObject?.let { cliObj ->
            val node = cliObj.getStrictStringOrNull("node")?.takeIf { it.isNotBlank() }
            val script = cliObj.getStrictStringOrNull("script")?.takeIf { it.isNotBlank() }
            if (node != null && script != null) AccountCli(node, script) else null
        }
        val accounts = obj.get("accounts")?.takeIf { it.isJsonArray }?.asJsonArray
            ?.mapNotNull { if (it.isJsonObject) parseClaudeAccount(it.asJsonObject) else null }
            ?.distinctBy { it.id }
            ?: emptyList()
        return AccountRotation(
            registryFile = registryFile,
            switchAtPercent = switchAtPercent,
            error = obj.getStrictStringOrNull("error")?.takeIf { it.isNotBlank() },
            cli = cli,
            supportsCodex = getStrictBooleanOrDefault(obj, "supportsCodex", false),
            accounts = accounts
        )
    }

    private val ACCOUNT_SIGN_IN_STATES = setOf("subscription", "signed_out", "other")

    private fun parseClaudeAccount(obj: JsonObject): ClaudeAccount? {
        val id = obj.getStrictStringOrNull("id")?.takeIf { it.isNotBlank() } ?: return null
        val windows = obj.get("windows")?.takeIf { it.isJsonObject }?.asJsonObject?.entrySet()
            ?.mapNotNull { (name, value) ->
                if (!value.isJsonObject) return@mapNotNull null
                val window = value.asJsonObject
                name to UsageWindow(
                    percent = window.getStrictFiniteDoubleOrNull("percent"),
                    resetsAt = window.getStrictStringOrNull("resetsAt")?.takeIf { it.isNotBlank() }
                )
            }
            ?.toMap()
            ?: emptyMap()
        return ClaudeAccount(
            provider = if (obj.getStrictStringOrNull("provider") == "codex") "codex" else "claude",
            id = id,
            label = obj.getStrictStringOrNull("label")?.takeIf { it.isNotBlank() } ?: id,
            // An unknown state reads as signed out: the tab then asks for a sign-in
            // instead of claiming the account is usable.
            signIn = obj.getStrictStringOrNull("signIn")?.takeIf { it in ACCOUNT_SIGN_IN_STATES } ?: "signed_out",
            signInCheckedAt = obj.getStrictStringOrNull("signInCheckedAt")?.takeIf { it.isNotBlank() },
            windows = windows,
            peakPercent = obj.getStrictFiniteDoubleOrNull("peakPercent"),
            blockedUntil = obj.getStrictStringOrNull("blockedUntil")?.takeIf { it.isNotBlank() },
            active = getStrictBooleanOrDefault(obj, "active", false),
            seats = obj.getStrictStringListOrNull("seats") ?: emptyList(),
            // A real JSON boolean only; anything else (a string, a number, null) is
            // unknown. Not getStrictBooleanOrDefault: absent must stay distinct from false.
            vmToken = obj.get("vmToken")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }?.asBoolean
        )
    }

    /** A real JSON number that is finite; strings such as "NaN" and "42" give null. */
    private fun JsonObject.getStrictFiniteDoubleOrNull(key: String): Double? {
        val element = get(key)
        if (element == null || !element.isJsonPrimitive) return null
        val primitive = element.asJsonPrimitive
        if (!primitive.isNumber) return null
        return primitive.asDouble.takeIf { it.isFinite() }
    }

    private fun parseTeams(array: JsonArray): List<Team> {
        return array.mapNotNull { element ->
            if (!element.isJsonObject) return@mapNotNull null
            parseTeam(element.asJsonObject)
        }
    }

    fun parseTeam(obj: JsonObject): Team {
        val memberIds = obj.getStringListOrDefault("memberIds")
        val maxSize = obj.get("maxSize")?.let {
            if (it.isJsonNull) 10 else try { it.asInt } catch (_: Exception) { 10 }
        } ?: 10
        return Team(
            id = obj.getStringOrDefault("id", "unknown"),
            name = obj.getStringOrDefault("name", ""),
            role = obj.getStringOrDefault("role", "worker"),
            memberIds = memberIds,
            maxSize = maxSize
        )
    }

    private fun parseChannels(array: JsonArray): List<ChatChannel> {
        return array.mapNotNull { element ->
            if (!element.isJsonObject) return@mapNotNull null
            parseChannel(element.asJsonObject)
        }
    }

    fun parseChannel(obj: JsonObject): ChatChannel {
        return ChatChannel(
            id = obj.getStringOrDefault("id", "unknown"),
            name = obj.getStringOrDefault("name", ""),
            type = obj.getStringOrDefault("type", "general"),
            linkedEntityId = obj.getStringOrNull("linkedEntityId"),
            createdAt = obj.getStringOrDefault("createdAt", "")
        )
    }

    fun parseChatMessage(obj: JsonObject): ChatMessage {
        val mentions = obj.getStringListOrDefault("mentions")
        return ChatMessage(
            id = obj.getStringOrDefault("id", "unknown"),
            channel = obj.getStringOrDefault("channel", ""),
            sender = obj.getStringOrDefault("sender", "unknown"),
            content = obj.getStringOrDefault("content", ""),
            replyTo = obj.getStringOrNull("replyTo"),
            mentions = mentions,
            timestamp = obj.getStringOrDefault("timestamp", ""),
            decisionId = obj.getStringOrNull("decisionId")
        )
    }

    fun parsePinEntry(obj: JsonObject): PinEntry {
        return PinEntry(
            messageId = obj.getStringOrDefault("messageId", "unknown"),
            pinnedBy = obj.getStringOrDefault("pinnedBy", "unknown"),
            pinnedAt = obj.getStringOrDefault("pinnedAt", ""),
            done = getBooleanOrDefault(obj, "done", false),
            doneAt = obj.getStringOrNull("doneAt")
        )
    }

    fun parseDecision(obj: JsonObject): Decision {
        return Decision(
            id = obj.getStringOrDefault("id", "unknown"),
            proposedBy = obj.getStringOrDefault("proposedBy", "unknown"),
            content = obj.getStringOrDefault("content", ""),
            status = obj.getStringOrDefault("status", "proposed"),
            approvedBy = obj.getStringOrNull("approvedBy"),
            channel = obj.getStringOrNull("channel"),
            messageId = obj.getStringOrNull("messageId"),
            createdAt = obj.getStringOrDefault("createdAt", ""),
            resolvedAt = obj.getStringOrNull("resolvedAt")
        )
    }

    fun parseActivityEvents(array: JsonArray): List<ActivityEvent> {
        return array.mapNotNull { element ->
            if (!element.isJsonObject) return@mapNotNull null
            parseActivityEvent(element.asJsonObject)
        }
    }

    fun parseActivityEvent(obj: JsonObject): ActivityEvent {
        val payloadObj = obj.get("payload")
            ?.takeIf { it.isJsonObject }
            ?.asJsonObject
        val payload = payloadObj?.entrySet()?.associate { (k, v) ->
            k to when {
                v.isJsonNull -> null
                v.isJsonPrimitive -> {
                    val prim = v.asJsonPrimitive
                    when {
                        prim.isBoolean -> prim.asBoolean
                        prim.isNumber -> prim.asNumber
                        else -> prim.asString
                    }
                }
                else -> v.toString()
            }
        } ?: emptyMap()

        return ActivityEvent(
            id = obj.getStringOrDefault("id", "unknown"),
            timestamp = obj.getStringOrDefault("timestamp", ""),
            projectId = obj.getStringOrDefault("projectId", ""),
            epicId = obj.getStringOrNull("epicId"),
            taskId = obj.getStringOrNull("taskId"),
            workerId = obj.getStringOrNull("workerId"),
            event = obj.getStringOrDefault("event", "UNKNOWN"),
            payload = payload
        )
    }
}
