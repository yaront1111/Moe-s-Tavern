package com.moe.util

import com.intellij.openapi.project.Project
import com.intellij.util.execution.ParametersListUtil
import java.io.File
import java.lang.reflect.InvocationTargetException

/** Keep the IDE default for existing WSL profiles, including their chosen distro and startup arguments. */
internal object WslTerminal {
    private const val OPTIONS = "org.jetbrains.plugins.terminal.TerminalProjectOptionsProvider"

    fun command(project: Project, basePath: String): List<String>? {
        val profile = try {
            val options = Class.forName(OPTIONS)
            val instance = options.getMethod("getInstance", Project::class.java).invoke(null, project)
            options.getMethod("getShellPath").invoke(instance) as? String
        } catch (_: ReflectiveOperationException) {
            // An unknown profile cannot be assumed to understand a Bash command.
            null
        }
        return commandFor(profile, basePath, System.getenv("SystemRoot"), System.getProperty("moe.wsl.distribution"))
    }

    // Only reuse a direct WSL shell. An arbitrary path ending in wsl.exe or a WSL command
    // that launches a different interpreter gives no assurance that Bash will read the line.
    private fun isWslShell(profile: String?, launcher: String): Boolean {
        val args = ParametersListUtil.parse(profile.orEmpty())
        val exe = args.firstOrNull()?.replace('\\', '/') ?: return false
        if (!exe.equals("wsl", true) && !exe.equals("wsl.exe", true) && !exe.equals(launcher.replace('\\', '/'), true)) return false
        val words = args.drop(1).iterator()
        while (words.hasNext()) {
            when (val word = words.next()) {
                "-d", "--distribution", "-u", "--user", "--cd" -> {
                    if (!words.hasNext()) return false
                    words.next()
                }
                "~" -> continue
                else -> {
                    val shell = when (word) {
                        "--exec", "-e", "--" -> if (words.hasNext()) words.next() else return false
                        else -> word
                    }
                    if (shell != "bash" && shell != "/bin/bash") return false
                    return words.asSequence().all { it in listOf("-l", "-i", "-il", "-li", "--login") }
                }
            }
        }
        return true
    }

    internal fun commandFor(profile: String?, basePath: String, systemRoot: String?, distribution: String?): List<String>? {
        require(!systemRoot.isNullOrBlank()) { "SystemRoot is missing, so Moe cannot locate wsl.exe." }
        val path = File(systemRoot, "System32/wsl.exe").path
        if (isWslShell(profile, path)) return null
        val wsl = RuntimeSelectionPolicy.installedExecutable(path, basePath)
        require(wsl is RuntimeSelection.Accepted) { "Moe needs a Windows System32 wsl.exe outside the project. Check your WSL installation." }
        return buildList {
            add(wsl.file.path)
            if (!distribution.isNullOrBlank()) {
                require(!distribution.startsWith("-") && distribution.none { it.isISOControl() }) { "Invalid moe.wsl.distribution." }
                add("--distribution")
                add(distribution)
            }
            // Interactive Bash loads the user's Linux PATH (including nvm) before the first line arrives.
            addAll(listOf("--exec", "/bin/bash", "-i"))
        }
    }

    /** Resolve both methods before opening a tab. Never retry a WSL launch through the default shell. */
    fun open(manager: Any, basePath: String, tabName: String, command: List<String>): Any {
        val type = manager.javaClass
        val string = String::class.java
        try {
            val flag = Boolean::class.javaPrimitiveType
            val create = type.getMethod("createNewSession", string, string, List::class.java, flag, flag)
            // The session is a non-public bridge. Use the same public widget adapter as createLocalShellWidget
            // so sending the command and tracking tab disposal work on both IDE paths.
            val widget = type.getMethod("createLocalShellWidget", string, string).returnType
            val unwrap = widget.getMethod("toShellJediTermWidgetOrThrow", create.returnType)
            val session = create.invoke(manager, basePath, tabName, command, false, false)
            return unwrap.invoke(null, session)
        } catch (ex: InvocationTargetException) {
            throw IllegalArgumentException("Could not open the WSL terminal. ${ex.targetException.message}", ex.targetException)
        } catch (ex: ReflectiveOperationException) {
            throw IllegalArgumentException("This Terminal plugin cannot open a dedicated WSL tab. Set the IDE Terminal shell path to wsl.exe or update the IDE.", ex)
        }
    }
}
