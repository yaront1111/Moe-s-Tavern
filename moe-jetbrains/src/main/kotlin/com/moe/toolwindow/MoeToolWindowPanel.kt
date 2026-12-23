package com.moe.toolwindow

import com.moe.model.AccountRotation
import com.moe.model.MoeState
import com.moe.model.Task
import com.moe.services.MoeProjectService
import com.moe.services.MoeStateListener
import com.moe.toolwindow.board.TaskColumn
import com.moe.toolwindow.board.BoardStyles
import com.moe.toolwindow.board.WrapLayout
import com.moe.util.MoeBundle
import com.moe.util.MoeProjectInitializer
import com.moe.util.MoeProjectRegistry
import com.moe.util.TerminalAgentLauncher
import com.intellij.openapi.project.Project
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBPanel
import com.intellij.ui.components.JBScrollPane
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.ui.Messages
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.ide.impl.ProjectUtil
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Cursor
import java.io.File
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import javax.swing.JCheckBoxMenuItem
import javax.swing.JMenu
import javax.swing.JMenuItem
import javax.swing.JPopupMenu
import javax.swing.JSeparator
import com.intellij.openapi.Disposable
import com.intellij.openapi.util.Disposer
import javax.swing.Box
import javax.swing.JPanel
import javax.swing.JTabbedPane
import javax.swing.SwingUtilities
import java.time.Instant
import java.time.Duration
import java.time.ZoneId
import javax.swing.JTextField
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

class MoeToolWindowPanel(private val project: Project) : JBPanel<MoeToolWindowPanel>(BorderLayout()), Disposable {
    private val service = project.service<MoeProjectService>()
    private val statusLabel = JBLabel(MoeBundle.message("moe.panel.disconnected"))
    private val contentPanel = JBPanel<JBPanel<*>>(BorderLayout())
    private val collapsedEpics = mutableSetOf<String>()
    private var lastState: MoeState? = null
    private val projectSelector = ComboBox<ProjectItem>()
    private var updatingSelector = false
    private val epicFilter = ComboBox<EpicFilterItem>()
    private var selectedEpicId: String? = null
    private var updatingEpicFilter = false
    /** The epic filter's items as last put in its model. */
    private var epicFilterItems: List<EpicFilterItem> = emptyList()
    private val workerPanel = WorkerPanel()
    /** The header's Claude account line; hidden until the daemon reports accounts. */
    private val accountsLabel = JBLabel()
    @Volatile private var panelDisposed = false
    private var stateListener: MoeStateListener? = null
    private lateinit var agentsButton: JBLabel
    private var searchQuery: String = ""
    private var epicSortByDate: Boolean = false
    private var lastStateFingerprint: String = ""
    /** boardTaskFingerprint of [fingerprintedTasks]: a board-unchanged snapshot reuses the same list instance. */
    private var fingerprintedTasks: List<Task>? = null
    private var cachedTaskFingerprint = ""
    private val columnOrder = listOf("BACKLOG", "PLANNING", "WORKING", "REVIEW", "DONE")
    private val columnPanels = mutableMapOf<String, TaskColumn>()
    private val columnContainers = mutableMapOf<String, JBPanel<JBPanel<*>>>()
    private val columnFingerprints = mutableMapOf<String, String>()
    private val logger = Logger.getInstance(MoeToolWindowPanel::class.java)
    private val taskBoard = JBPanel<JBPanel<*>>().apply {
        layout = javax.swing.BoxLayout(this, javax.swing.BoxLayout.X_AXIS)
        isOpaque = false
        border = com.intellij.util.ui.JBUI.Borders.empty(8, 12, 12, 12)
    }

    init {
        val header = JPanel(WrapLayout(FlowLayout.RIGHT, 8, 4))
        header.border = com.intellij.util.ui.JBUI.Borders.empty(8, 12)
        header.isOpaque = false

        styleStatusLabel(false, MoeBundle.message("moe.panel.disconnected"))

        val searchField = JTextField().apply {
            preferredSize = Dimension(160, preferredSize.height)
            toolTipText = MoeBundle.message("moe.panel.searchPlaceholder")
            document.addDocumentListener(object : DocumentListener {
                override fun insertUpdate(e: DocumentEvent) = onSearchChanged()
                override fun removeUpdate(e: DocumentEvent) = onSearchChanged()
                override fun changedUpdate(e: DocumentEvent) = onSearchChanged()
                private fun onSearchChanged() {
                    searchQuery = text.trim()
                    lastState?.let { updateBoard(it) }
                }
            })
        }
        header.add(JBLabel(MoeBundle.message("moe.panel.searchLabel")))
        header.add(searchField)
        header.add(Box.createHorizontalStrut(8))

        header.add(JBLabel(MoeBundle.message("moe.panel.epicFilter")))
        epicFilter.preferredSize = Dimension(140, epicFilter.preferredSize.height)
        epicFilter.minimumSize = Dimension(100, epicFilter.preferredSize.height)
        header.add(epicFilter)

        header.add(Box.createHorizontalStrut(8))
        val epicSortCombo = ComboBox(arrayOf(
            MoeBundle.message("moe.panel.sortOrder"),
            MoeBundle.message("moe.panel.sortDate")
        ))
        epicSortCombo.preferredSize = Dimension(110, epicSortCombo.preferredSize.height)
        epicSortCombo.toolTipText = MoeBundle.message("moe.panel.sortTooltip")
        epicSortCombo.addActionListener {
            epicSortByDate = epicSortCombo.selectedIndex == 1
            lastStateFingerprint = ""
            lastState?.let { updateBoard(it) }
        }
        header.add(JBLabel(MoeBundle.message("moe.panel.sortLabel")))
        header.add(epicSortCombo)

        header.add(Box.createHorizontalStrut(8))
        header.add(JBLabel(MoeBundle.message("moe.panel.project")))
        projectSelector.preferredSize = Dimension(200, projectSelector.preferredSize.height)
        projectSelector.minimumSize = Dimension(120, projectSelector.preferredSize.height)
        header.add(projectSelector)

        val addEpicButton = JBLabel(MoeBundle.message("moe.panel.addEpic")).apply {
            isOpaque = true
            background = BoardStyles.columnHeaderBackground
            foreground = BoardStyles.textPrimary
            border = com.intellij.util.ui.JBUI.Borders.empty(4, 8)
            cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
            addMouseListener(object : MouseAdapter() {
                override fun mouseClicked(e: MouseEvent) {
                    CreateEpicDialog(project, service).show()
                }
            })
        }
        header.add(addEpicButton)

        agentsButton = JBLabel(agentButtonLabel()).apply {
            isOpaque = true
            background = BoardStyles.columnHeaderBackground
            foreground = BoardStyles.textPrimary
            border = com.intellij.util.ui.JBUI.Borders.empty(4, 8)
            cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
            addMouseListener(object : MouseAdapter() {
                override fun mouseClicked(e: MouseEvent) {
                    val popup = JPopupMenu()

                    val teamCheckbox = object : JCheckBoxMenuItem(
                        MoeBundle.message("moe.panel.agentsMenu.teamMode"),
                        TerminalAgentLauncher.isTeamModeEnabled(project)
                    ) {
                        override fun doClick(pressTime: Int) {
                            isSelected = !isSelected
                            TerminalAgentLauncher.setTeamModeEnabled(project, isSelected)
                            updateAgentsButtonLabel()
                        }
                    }
                    popup.add(teamCheckbox)

                    if (com.intellij.openapi.util.SystemInfo.isWindows) {
                        val wslCheckbox = object : JCheckBoxMenuItem(
                            MoeBundle.message("moe.panel.agentsMenu.wslAgents"),
                            TerminalAgentLauncher.isWslAgentsEnabled(project)
                        ) {
                            override fun doClick(pressTime: Int) {
                                isSelected = !isSelected
                                TerminalAgentLauncher.setWslAgentsEnabled(project, isSelected)
                                // The bind host only changes on daemon start, so rebind now.
                                // NOTE: a daemon restart purges worker records and releases
                                // their tasks — flip this before launching agents, not mid-fleet.
                                NotificationGroupManager.getInstance()
                                    .getNotificationGroup("Moe Notifications")
                                    .createNotification(
                                        MoeBundle.message(
                                            if (isSelected) "moe.panel.agentsMenu.wslAgents.on"
                                            else "moe.panel.agentsMenu.wslAgents.off"
                                        ),
                                        NotificationType.INFORMATION
                                    )
                                    .notify(project)
                                // restartDaemon() waits for the old daemon tree to exit: keep it off the EDT.
                                com.intellij.openapi.application.ApplicationManager.getApplication()
                                    .executeOnPooledThread { service.restartDaemon() }
                            }
                        }
                        popup.add(wslCheckbox)
                    }

                    popup.add(JSeparator())

                    fun launchWithProvider(role: String?, provider: TerminalAgentLauncher.AgentProvider) {
                        val command = if (provider == TerminalAgentLauncher.AgentProvider.CUSTOM) {
                            val current = TerminalAgentLauncher.getCustomCommand(project)
                            val input = Messages.showInputDialog(
                                project,
                                MoeBundle.message("moe.panel.agentsMenu.customPrompt"),
                                MoeBundle.message("moe.panel.agentsMenu.customTitle"),
                                null,
                                current.ifEmpty { null },
                                null
                            ) ?: return
                            if (input.isBlank()) return
                            TerminalAgentLauncher.setCustomCommand(project, input)
                            TerminalAgentLauncher.setLastUsedProvider(project, provider)
                            input
                        } else {
                            TerminalAgentLauncher.setLastUsedProvider(project, provider)
                            provider.command
                        }
                        if (role != null) {
                            TerminalAgentLauncher.startAgent(project, role, command)
                        } else {
                            TerminalAgentLauncher.startAgents(project, command)
                        }
                    }

                    fun buildProviderMenu(label: String, role: String?): JMenu {
                        val menu = JMenu(label)
                        val lastUsed = TerminalAgentLauncher.getLastUsedProvider(project)
                        for (provider in TerminalAgentLauncher.AgentProvider.entries) {
                            val name = MoeBundle.message("moe.panel.provider.${provider.name.lowercase()}")
                            val suffix = if (provider == lastUsed) " \u2713" else ""
                            menu.add(JMenuItem(name + suffix).apply {
                                addActionListener { launchWithProvider(role, provider) }
                            })
                        }
                        return menu
                    }

                    popup.add(buildProviderMenu(MoeBundle.message("moe.panel.agentsMenu.all"), null))
                    popup.add(JSeparator())
                    popup.add(buildProviderMenu(MoeBundle.message("moe.panel.agentsMenu.architect"), "architect"))
                    popup.add(buildProviderMenu(MoeBundle.message("moe.panel.agentsMenu.worker"), "worker"))
                    popup.add(buildProviderMenu(MoeBundle.message("moe.panel.agentsMenu.qa"), "qa"))
                    popup.add(buildProviderMenu(MoeBundle.message("moe.panel.agentsMenu.governor"), "governor"))
                    popup.add(buildProviderMenu(MoeBundle.message("moe.panel.agentsMenu.excellence"), "excellence"))
                    popup.show(e.component, e.x, e.y)
                }
            })
        }
        header.add(agentsButton)

        val settingsButton = JBLabel("\u2699").apply {
            isOpaque = true
            background = BoardStyles.columnHeaderBackground
            foreground = BoardStyles.textPrimary
            border = com.intellij.util.ui.JBUI.Borders.empty(4, 8)
            cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
            toolTipText = MoeBundle.message("moe.panel.settings.tooltip")
            addMouseListener(object : MouseAdapter() {
                override fun mouseClicked(e: MouseEvent) {
                    val currentState = service.getState()
                    val currentSettings = currentState?.project?.settings
                    MoeSettingsDialog(project, service, currentSettings).show()
                }
            })
        }
        header.add(settingsButton)

        accountsLabel.apply {
            isVisible = false
            foreground = BoardStyles.textSecondary
            border = com.intellij.util.ui.JBUI.Borders.empty(2, 4)
            cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
        }
        header.add(accountsLabel)

        statusLabel.cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
        statusLabel.toolTipText = "Click for daemon status"
        statusLabel.addMouseListener(object : MouseAdapter() {
            override fun mouseClicked(e: MouseEvent) {
                showDaemonStatusPopup(e)
            }
        })
        header.add(statusLabel)

        val topPanel = JPanel(BorderLayout()).apply {
            isOpaque = false
            add(header, BorderLayout.NORTH)
            add(workerPanel, BorderLayout.SOUTH)
        }
        add(topPanel, BorderLayout.NORTH)
        background = BoardStyles.boardBackground
        contentPanel.background = BoardStyles.boardBackground
        contentPanel.add(taskBoard, BorderLayout.CENTER)

        val scroll = JBScrollPane(contentPanel).apply {
            border = com.intellij.util.ui.JBUI.Borders.empty()
            viewport.background = BoardStyles.boardBackground
        }

        val proposalPanel = ProposalPanel(project)
        val activityLogPanel = ActivityLogPanel(project)
        val chatPanel = ChatPanel(project)
        val metricsPanel = MetricsPanel(project)
        val accountsPanel = AccountsPanel(project)
        val managedVmPanel = ManagedVmPanel(project)

        val tabbedPane = JTabbedPane().apply {
            addTab(MoeBundle.message("moe.tab.board"), scroll)
            addTab(MoeBundle.message("moe.tab.proposals"), proposalPanel)
            addTab(MoeBundle.message("moe.tab.activityLog"), activityLogPanel)
            addTab(MoeBundle.message("moe.tab.chat"), chatPanel)
            addTab(MoeBundle.message("moe.tab.metrics"), metricsPanel)
            addTab(MoeBundle.message(AccountKeys.TAB), accountsPanel)
            addTab(MoeBundle.message(ManagedVmKeys.TAB), managedVmPanel)
        }
        accountsLabel.addMouseListener(object : MouseAdapter() {
            override fun mouseClicked(e: MouseEvent) {
                tabbedPane.selectedComponent = accountsPanel
            }
        })
        // Drive metrics polling based on tab visibility (cheaper than continuous polling).
        tabbedPane.addChangeListener {
            val idx = tabbedPane.selectedIndex
            val component = if (idx >= 0) tabbedPane.getComponentAt(idx) else null
            metricsPanel.setTabVisible(component === metricsPanel)
        }
        add(tabbedPane, BorderLayout.CENTER)

        // Register child disposables
        Disposer.register(this, proposalPanel)
        Disposer.register(this, activityLogPanel)
        Disposer.register(this, chatPanel)
        Disposer.register(this, metricsPanel)
        Disposer.register(this, accountsPanel)
        Disposer.register(this, managedVmPanel)

        stateListener = object : MoeStateListener {
            override fun onState(state: MoeState) {
                if (panelDisposed) return
                updateBoard(state)
            }

            override fun onStatus(connected: Boolean, message: String) {
                if (panelDisposed) return
                styleStatusLabel(connected, message)
            }

            override fun onError(operation: String, message: String) {
                if (panelDisposed) return
                NotificationGroupManager.getInstance()
                    .getNotificationGroup("Moe Notifications")
                    .createNotification(MoeBundle.message("moe.notification.error"), MoeBundle.message("moe.notification.operationFailed", operation, message), NotificationType.ERROR)
                    .notify(project)
            }
        }
        service.addListener(stateListener!!)

        // connect() performs blocking IO (daemon.json read, port probe, process spawn).
        // Run off the EDT to avoid freezing the UI while the tool window initializes.
        com.intellij.openapi.application.ApplicationManager.getApplication().executeOnPooledThread {
            if (!panelDisposed) service.connect()
        }

        reloadProjectSelector()
        projectSelector.addActionListener {
            if (updatingSelector) return@addActionListener
            val item = projectSelector.selectedItem as? ProjectItem ?: return@addActionListener
            if (item.isBrowse) {
                chooseAndOpenProject()
            } else {
                openProject(item.path)
            }
        }

        epicFilter.addActionListener {
            if (updatingEpicFilter) return@addActionListener
            val item = epicFilter.selectedItem as? EpicFilterItem ?: return@addActionListener
            selectedEpicId = item.epicId
            lastState?.let { updateBoard(it) }
        }
    }

    private fun agentButtonLabel(): String {
        return if (TerminalAgentLauncher.isTeamModeEnabled(project)) {
            MoeBundle.message("moe.panel.startAgentsTeam")
        } else {
            MoeBundle.message("moe.panel.startAgents")
        }
    }

    private fun updateAgentsButtonLabel() {
        agentsButton.text = agentButtonLabel()
    }

    private fun showDaemonStatusPopup(e: MouseEvent) {
        val popup = JPopupMenu()
        val info = service.getDaemonInfo()
        val isConnected = service.isConnected()

        // Connection state
        val stateText = if (isConnected) "Connected" else "Disconnected"
        popup.add(JMenuItem("Status: $stateText").apply { isEnabled = false })

        if (info != null) {
            popup.add(JMenuItem("PID: ${info.pid}").apply { isEnabled = false })
            popup.add(JMenuItem("Port: ${info.port}").apply { isEnabled = false })
            val uptime = try {
                val started = Instant.parse(info.startedAt)
                val duration = Duration.between(started, Instant.now())
                val hours = duration.toHours()
                val minutes = duration.toMinutesPart()
                if (hours > 0) "${hours}h ${minutes}m" else "${minutes}m"
            } catch (_: Exception) { info.startedAt }
            popup.add(JMenuItem("Uptime: $uptime").apply { isEnabled = false })
        } else {
            popup.add(JMenuItem("No daemon.json found").apply { isEnabled = false })
        }

        popup.add(JSeparator())
        popup.add(JMenuItem("Restart Daemon").apply {
            addActionListener {
                // restartDaemon() reads daemon.json, terminates processes, and re-runs
                // connect() which is blocking. Move off the EDT.
                com.intellij.openapi.application.ApplicationManager.getApplication()
                    .executeOnPooledThread { service.restartDaemon() }
            }
        })

        popup.show(e.component, e.x, e.y)
    }

    private fun updateAccountsLabel(rotation: AccountRotation?) {
        val chips = AccountPresentation.chips(rotation, Instant.now(), ZoneId.systemDefault())
        accountsLabel.isVisible = rotation != null && chips.isNotEmpty()
        if (rotation == null || chips.isEmpty()) return
        accountsLabel.text = MoeBundle.message(AccountKeys.HEADER, chips.joinToString(AccountPresentation.SEPARATOR) { it.resolve() })
        accountsLabel.toolTipText = rotation.error?.let { MoeBundle.message(AccountKeys.ERROR, it) }
            ?: MoeBundle.message(AccountKeys.HEADER_TOOLTIP, rotation.switchAtPercent)
    }

    private fun styleStatusLabel(connected: Boolean, message: String) {
        statusLabel.text = if (connected) MoeBundle.message("moe.panel.connected") else message
        statusLabel.isOpaque = true
        statusLabel.border = com.intellij.util.ui.JBUI.Borders.empty(2, 8)
        if (connected) {
            statusLabel.background = BoardStyles.connectedBackground
            statusLabel.foreground = BoardStyles.connectedText
        } else {
            statusLabel.background = BoardStyles.disconnectedBackground
            statusLabel.foreground = BoardStyles.disconnectedText
        }
    }

    private fun updateBoard(state: MoeState) {
        lastState = state
        SwingUtilities.invokeLater {
            // Update epic filter dropdown
            updateEpicFilter(state.epics)

            // Update worker panel
            val taskMap = state.tasks.associateBy { it.id }
            workerPanel.updateWorkers(state.workers, taskMap, state.teams, AccountPresentation.labels(state.accountRotation))
            updateAccountsLabel(state.accountRotation)

            val boardFingerprint = runCatching {
                // Includes planRevision/step text: this early-return otherwise hides a
                // revision-only plan edit and leaves approvals on the old rendered snapshot.
                val taskFingerprint = if (state.tasks === fingerprintedTasks) {
                    cachedTaskFingerprint
                } else {
                    boardTaskFingerprint(state.tasks).also {
                        fingerprintedTasks = state.tasks
                        cachedTaskFingerprint = it
                    }
                }
                val epicFingerprint = state.epics.joinToString(",") {
                    "${it.id}:${it.title}:${it.status}:${it.order}"
                }
                val collapsedFingerprint = collapsedEpics.toList().sorted().joinToString(",")
                "$taskFingerprint|$epicFingerprint|epic=${selectedEpicId ?: "ALL"}|search=${searchQuery.lowercase()}|collapsed=$collapsedFingerprint|sortByDate=$epicSortByDate"
            }.getOrElse { error ->
                logger.warn("Failed to compute board fingerprint; proceeding with rebuild", error)
                ""
            }

            if (boardFingerprint.isNotEmpty() && boardFingerprint == lastStateFingerprint) {
                logger.debug("Skipping board update; state fingerprint unchanged")
                return@invokeLater
            }
            if (boardFingerprint.isNotEmpty()) {
                lastStateFingerprint = boardFingerprint
            }

            // Filter tasks by selected epic
            val allTasks = state.tasks.sortedBy { it.order }
            val epicFiltered = if (selectedEpicId != null) {
                allTasks.filter { it.epicId == selectedEpicId }
            } else {
                allTasks
            }
            val tasks = if (searchQuery.isNotBlank()) {
                val q = searchQuery.lowercase()
                epicFiltered.filter { it.title.lowercase().contains(q) || it.description.lowercase().contains(q) }
            } else {
                epicFiltered
            }
            val epicMeta = state.epics.associateBy { it.id }
            val epicMetaFingerprint = state.epics.joinToString(",") {
                "${it.id}:${it.title}:${it.status}:${it.order}"
            }

            fun displayStatus(taskStatus: String): String {
                return when (taskStatus) {
                    "AWAITING_APPROVAL" -> "PLANNING"
                    "BLOCKED" -> "WORKING"
                    else -> taskStatus
                }
            }

            fun mapEpicStatus(taskStatus: String): String {
                return when (taskStatus) {
                    "BACKLOG", "PLANNING" -> "PLANNED"
                    "WORKING" -> "ACTIVE"
                    "REVIEW", "DONE" -> "COMPLETED"
                    else -> "PLANNED"
                }
            }

            fun toggleEpic(epicId: String) {
                if (collapsedEpics.contains(epicId)) {
                    collapsedEpics.remove(epicId)
                } else {
                    collapsedEpics.add(epicId)
                }
                lastState?.let { updateBoard(it) }
            }

            fun handleNext(task: Task) {
                val nextStatus = BoardMoves.next(task.status) ?: return
                if (task.status == "AWAITING_APPROVAL") {
                    BoardApproval.approveRendered(project, service, task)
                } else {
                    service.updateTaskStatus(task.id, nextStatus, task.order)
                }
            }

            fun handleReleaseAgent(task: Task) {
                // Shared with Task Detail: a mid-step holder needs a second confirmation before force.
                BoardRelease.releaseRendered(project, service, task)
            }

            fun handlePrevious(task: Task) {
                val move = BoardMoves.previous(task.status) ?: return
                val reason = Messages.showInputDialog(
                    project,
                    MoeBundle.message("moe.message.previousReason"),
                    MoeBundle.message("moe.message.previousReasonTitle"),
                    Messages.getQuestionIcon()
                )
                if (reason.isNullOrBlank()) return
                when (move) {
                    PreviousMove.Reopen -> service.reopenTask(task.id, reason)
                    is PreviousMove.Status -> {
                        // UPDATE_TASK carries no reason, so record it as a task comment first.
                        service.addTaskComment(task.id, reason)
                        service.updateTaskStatus(task.id, move.target, task.order)
                    }
                }
            }

            val columnLimits = state.project.settings?.columnLimits ?: emptyMap()

            fun createTaskColumn(
                title: String,
                status: String,
                columnTasks: List<Task>,
                isBacklog: Boolean = false,
                isDone: Boolean = false,
                hiddenCount: Int = 0
            ): TaskColumn {
                val wipLimit = columnLimits[status]
                val column = TaskColumn(
                    title = title,
                    status = status,
                    tasks = columnTasks,
                    wipLimit = wipLimit,
                    epicMeta = epicMeta,
                    collapsedEpics = collapsedEpics,
                    onToggleEpic = { epicId -> toggleEpic(epicId) },
                    onOpenEpic = { epic ->
                        EpicDetailDialog(project, epic, service).show()
                    },
                    onDrop = { taskId, newStatus, order ->
                        val currentTask = allTasks.find { it.id == taskId }
                        if (currentTask?.status == "AWAITING_APPROVAL" && newStatus == "WORKING") {
                            BoardApproval.approveRendered(project, service, currentTask)
                        } else {
                            service.updateTaskStatus(taskId, newStatus, order)
                        }
                    },
                    onEpicDrop = { epicId, newStatus ->
                        val epic = epicMeta[epicId] ?: return@TaskColumn
                        val epicTasks = tasks.filter { it.epicId == epicId }.sortedBy { it.order }
                        if (epicTasks.isEmpty()) return@TaskColumn
                        val existing = tasks.filter { displayStatus(it.status) == newStatus && it.epicId != epicId }
                        var order = existing.maxOfOrNull { it.order } ?: 0.0
                        for (task in epicTasks) {
                            // BLOCKED tasks are daemon-parked (shared-resource lease /
                            // human blocker); an epic-header sweep must never silently
                            // un-block them. The daemon flips them back when the
                            // blocker clears.
                            if (task.status == "BLOCKED") continue
                            order += 1.0
                            if (task.status == "AWAITING_APPROVAL" && newStatus == "WORKING") {
                                BoardApproval.approveRendered(project, service, task)
                            } else {
                                service.updateTaskStatus(task.id, newStatus, order)
                            }
                        }
                        val epicStatus = mapEpicStatus(newStatus)
                        service.updateEpicStatus(epicId, epicStatus, epic.order)
                    },
                    onOpen = { task ->
                        if (task.status == "AWAITING_APPROVAL") {
                            PlanReviewDialog(project, task, service).show()
                        } else {
                            val nextCb = if (BoardMoves.hasNext(task.status)) { t: Task -> handleNext(t) } else null
                            val prevCb = if (BoardMoves.hasPrevious(task.status)) { t: Task -> handlePrevious(t) } else null
                            TaskDetailDialog(project, task, service, onNext = nextCb, onPrevious = prevCb).show()
                        }
                    },
                    onDelete = { task ->
                        val result = Messages.showYesNoDialog(
                            project,
                            MoeBundle.message("moe.message.deleteTask", task.title),
                            MoeBundle.message("moe.message.deleteTaskTitle"),
                            Messages.getWarningIcon()
                        )
                        if (result == Messages.YES) {
                            service.deleteTask(task.id)
                        }
                    },
                    onCreateTask = if (isBacklog) {
                        { CreateTaskDialog(project, state.epics, service).show() }
                    } else null,
                    onClearColumn = if (isDone) {
                        {
                            // ARCHIVE_DONE_TASKS ignores the board search, so quote what it
                            // will archive. Count at click time from the newest state: this
                            // column is not rebuilt when a task the search hides reaches DONE.
                            val epicId = selectedEpicId
                            val doneCount = DoneColumnClear.archiveCount(lastState?.tasks ?: allTasks, epicId, columnTasks)
                            if (doneCount != null) {
                                val result = Messages.showYesNoDialog(
                                    project,
                                    MoeBundle.message("moe.message.archiveDone", doneCount),
                                    MoeBundle.message("moe.message.archiveDoneTitle"),
                                    Messages.getQuestionIcon()
                                )
                                if (result == Messages.YES) {
                                    service.archiveDoneTasks(epicId)
                                }
                            }
                        }
                    } else null,
                    onNext = if (!isDone) { task -> handleNext(task) } else null,
                    onPrevious = if (!isBacklog) { task -> handlePrevious(task) } else null,
                    onReleaseAgent = { task -> handleReleaseAgent(task) },
                    epicSortByDate = epicSortByDate,
                    hiddenCount = hiddenCount
                )
                val colPref = column.preferredSize
                column.preferredSize = Dimension(BoardStyles.columnWidth, colPref.height)
                column.minimumSize = Dimension(BoardStyles.columnWidth, 0)
                column.maximumSize = Dimension(BoardStyles.columnWidth, Int.MAX_VALUE)
                return column
            }

            if (columnContainers.isEmpty()) {
                taskBoard.removeAll()
                columnOrder.forEachIndexed { index, status ->
                    val container = JBPanel<JBPanel<*>>(BorderLayout()).apply {
                        isOpaque = false
                    }
                    columnContainers[status] = container
                    taskBoard.add(container)
                    if (index < columnOrder.lastIndex) {
                        taskBoard.add(Box.createHorizontalStrut(12))
                    }
                }
            }

            data class ColumnConfig(
                val title: String,
                val status: String,
                val isBacklog: Boolean = false,
                val isDone: Boolean = false
            )

            val columnConfigs = listOf(
                ColumnConfig(MoeBundle.message("moe.column.backlog"), "BACKLOG", isBacklog = true),
                ColumnConfig(MoeBundle.message("moe.column.planning"), "PLANNING"),
                ColumnConfig(MoeBundle.message("moe.column.working"), "WORKING"),
                ColumnConfig(MoeBundle.message("moe.column.review"), "REVIEW"),
                ColumnConfig(MoeBundle.message("moe.column.done"), "DONE", isDone = true)
            )

            // Drop callbacks capture tasks outside their own column. Refresh
            // them when approvals change, even if the destination is unchanged.
            val approvalFingerprint = tasks.filter { it.status == PlanReviewApprovalState.STATUS_AWAITING_APPROVAL }
                .joinToString(",") { "${it.id}:${it.planRevision}" }
            var updatedColumns = false

            fun updateColumn(config: ColumnConfig, force: Boolean = false) {
                val container = columnContainers[config.status] ?: return
                val statusTasks = tasks.filter { displayStatus(it.status) == config.status }
                // Done renders only its newest cards (after the search and epic filter): hundreds of
                // DONE cards are a handful of Swing components each, rebuilt on every board change.
                // A hidden task's own edits need no rebuild; a newly DONE task is the newest, so it shows.
                val (columnTasks, hiddenCount) =
                    if (config.isDone) BoardDoneCap.visible(statusTasks, BoardDoneCap.DONE_COLUMN_CAP) else statusTasks to 0
                val taskFingerprint = boardTaskFingerprint(columnTasks)
                val fingerprint = "$taskFingerprint|hidden=$hiddenCount|approvals=$approvalFingerprint|epics=$epicMetaFingerprint|collapsed=${collapsedEpics.toList().sorted().joinToString(",")}|wip=${columnLimits[config.status] ?: ""}|sortByDate=$epicSortByDate"

                if (!force && columnFingerprints[config.status] == fingerprint && container.componentCount > 0) {
                    return
                }

                val column = createTaskColumn(
                    title = config.title,
                    status = config.status,
                    columnTasks = columnTasks,
                    isBacklog = config.isBacklog,
                    isDone = config.isDone,
                    hiddenCount = hiddenCount
                )

                container.removeAll()
                container.add(column, BorderLayout.CENTER)
                columnPanels[config.status] = column
                columnFingerprints[config.status] = fingerprint
                updatedColumns = true
            }

            try {
                columnConfigs.forEach { updateColumn(it) }
            } catch (error: Exception) {
                logger.warn("Column diff update failed; forcing full column rebuild", error)
                columnFingerprints.clear()
                columnConfigs.forEach { updateColumn(it, force = true) }
            }

            if (updatedColumns) {
                logger.debug("Updated board columns incrementally")
                contentPanel.revalidate()
                contentPanel.repaint()
            }
        }
    }

    private fun updateEpicFilter(epics: List<com.moe.model.Epic>) {
        val currentSelection = selectedEpicId
        val items = mutableListOf<EpicFilterItem>()
        items.add(EpicFilterItem(MoeBundle.message("moe.panel.allEpics"), null))
        val sorted = if (epicSortByDate) epics.sortedBy { it.createdAt } else epics.sortedBy { it.order }
        for (epic in sorted) {
            items.add(EpicFilterItem(epic.title, epic.id))
        }
        // The daemon republishes an unchanged board every 3 s. A new model would close an open dropdown and reset its
        // scroll, so the same items keep the model, and with it the selection the user made from them.
        if (items == epicFilterItems) return
        epicFilterItems = items
        updatingEpicFilter = true
        epicFilter.model = javax.swing.DefaultComboBoxModel(items.toTypedArray())
        // Restore selection if it still exists, otherwise reset to "All Epics"
        val foundIndex = if (currentSelection != null) {
            items.indexOfFirst { it.epicId == currentSelection }
        } else {
            -1
        }
        val selectedIndex = if (foundIndex >= 0) {
            foundIndex
        } else {
            // Selected epic was deleted or not set - reset to "All Epics"
            selectedEpicId = null
            0
        }
        epicFilter.selectedIndex = selectedIndex
        updatingEpicFilter = false
    }

    private fun reloadProjectSelector() {
        updatingSelector = true
        val currentPath = project.basePath
        val items = mutableListOf<ProjectItem>()
        if (currentPath != null) {
            items.add(ProjectItem(MoeBundle.message("moe.panel.currentProject", project.name), currentPath, false))
        }
        for (info in MoeProjectRegistry.listProjects()) {
            if (currentPath == null || !samePath(info.path, currentPath)) {
                items.add(ProjectItem("${info.name} — ${info.path}", info.path, false))
            }
        }
        items.add(ProjectItem(MoeBundle.message("moe.panel.browse"), null, true))

        projectSelector.model = javax.swing.DefaultComboBoxModel(items.toTypedArray())
        projectSelector.selectedIndex = 0
        updatingSelector = false
    }

    private fun chooseAndOpenProject() {
        val descriptor = FileChooserDescriptorFactory.createSingleFolderDescriptor()
        descriptor.title = MoeBundle.message("moe.dialog.selectFolder")
        val selected = FileChooser.chooseFile(descriptor, project, null) ?: return
        openProject(selected.path)
        reloadProjectSelector()
    }

    private fun openProject(path: String?) {
        if (path.isNullOrBlank()) return
        val currentPath = project.basePath
        if (currentPath != null && samePath(currentPath, path)) {
            return
        }
        val root = File(path)
        if (!root.exists()) {
            Messages.showErrorDialog(project, MoeBundle.message("moe.message.folderNotExist", path), "Moe")
            return
        }

        val moeDir = File(root, ".moe")
        if (!moeDir.exists()) {
            val init = Messages.showYesNoDialog(
                project,
                MoeBundle.message("moe.message.initNotMoe"),
                MoeBundle.message("moe.dialog.initMoe"),
                Messages.getQuestionIcon()
            )
            if (init == Messages.YES) {
                MoeProjectInitializer.initializeProject(root.absolutePath, root.name)
            } else {
                return
            }
        }

        MoeProjectRegistry.registerProject(root.absolutePath, root.name)
        ProjectUtil.openOrImport(root.absolutePath, project, true)
    }

    private fun samePath(a: String, b: String): Boolean {
        val isWindows = System.getProperty("os.name").lowercase().contains("win")
        return if (isWindows) a.equals(b, ignoreCase = true) else a == b
    }

    private data class ProjectItem(
        val label: String,
        val path: String?,
        val isBrowse: Boolean
    ) {
        override fun toString(): String = label
    }

    private data class EpicFilterItem(
        val label: String,
        val epicId: String?
    ) {
        override fun toString(): String = label
    }

    override fun dispose() {
        panelDisposed = true
        stateListener?.let { service.removeListener(it) }
        stateListener = null
    }
}
