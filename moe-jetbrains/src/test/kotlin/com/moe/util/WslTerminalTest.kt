package com.moe.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class WslTerminalTest {
    @get:Rule val temp = TemporaryFolder()
    private val project = "D:\\projexts\\px4swarm"
    private val shell = listOf("C:\\Windows\\System32\\wsl.exe", "--distribution", "Ubuntu-24.04", "--exec", "/bin/bash", "-i")

    // The terminal plugin returns a bridge. Moe needs the shell widget for command delivery and tab disposal.
    class Bridge(val widget: Widget)
    class Widget {
        companion object {
            @JvmStatic fun toShellJediTermWidgetOrThrow(bridge: Bridge) = bridge.widget
        }
    }

    open class PowerShellDefault {
        var defaultTabs = 0
        fun createLocalShellWidget(path: String, name: String): Widget {
            defaultTabs++
            return Widget()
        }
    }

    class Manager : PowerShellDefault() {
        val widget = Widget()
        val sessions = mutableListOf<Triple<String, String, List<String>>>()
        fun createNewSession(path: String, name: String, command: List<String>, focus: Boolean, defer: Boolean): Bridge {
            assertFalse(focus)
            assertFalse(defer)
            sessions.add(Triple(path, name, command))
            return Bridge(widget)
        }
    }

    @Test
    fun `a WSL governor gets an explicit Bash session even when the IDE defaults to PowerShell`() {
        val manager = Manager()
        val tab = TerminalAgentLauncher.openSeat(VerifiedLocalLaunch.Decision.Launch, manager, project, "Moe Governor", shell) { error(it) }
        assertEquals(0, manager.defaultTabs)
        assertEquals(listOf(Triple(project, "Moe Governor", shell)), manager.sessions)
        assertSame(manager.widget, tab)
    }

    @Test
    fun `an unsupported terminal must never receive Bash through the default shell`() {
        val manager = PowerShellDefault()
        assertThrows(IllegalArgumentException::class.java) {
            TerminalAgentLauncher.openSeat(VerifiedLocalLaunch.Decision.Launch, manager, project, "Moe Governor", shell) { error(it) }
        }
        assertEquals(0, manager.defaultTabs)
    }

    @Test
    fun `PowerShell cmd and unknown profiles select interactive Linux Bash with a single distro argument`() {
        val root = temp.newFolder("Windows")
        val base = temp.newFolder("project").path
        val launcher = File(root, "System32").apply { mkdir() }.resolve("wsl.exe").apply { createNewFile() }
        val expected = launcher.canonicalPath
        for (profile in listOf(null, "", "cmd.exe", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "pwsh.exe -NoExit")) {
            assertEquals(listOf(expected, "--exec", "/bin/bash", "-i"), WslTerminal.commandFor(profile, base, root.path, null))
            assertEquals(listOf(expected, "--distribution", "Ubuntu Dev", "--exec", "/bin/bash", "-i"),
                WslTerminal.commandFor(profile, base, root.path, "Ubuntu Dev"))
        }
    }

    @Test
    fun `explicit WSL profiles keep their startup arguments and distro`() {
        val profiles = listOf(
            "wsl -d Debian", "WSL.exe", "\"C:\\Windows\\System32\\wsl.exe\" --distribution Ubuntu-24.04 --user dev",
            "wsl.exe -d Debian --exec /bin/bash -i", "wsl.exe -d Debian bash -l", "wsl -u dev -e /bin/bash --login"
        )
        for (profile in profiles) {
            assertEquals(null, WslTerminal.commandFor(profile, project, "C:\\Windows", "Other"))
        }
    }

    @Test
    fun `a lookalike executable or an explicit PowerShell command never qualifies as an existing WSL shell`() {
        val root = temp.newFolder("Windows")
        val base = temp.newFolder("project")
        val launcher = File(root, "System32").apply { mkdir() }.resolve("wsl.exe").apply { createNewFile() }
        val profiles = listOf(
            "\"${base.resolve("wsl.exe")}\"", "wsl.exe --exec /usr/bin/pwsh", "wsl -d Debian pwsh", "wsl -e pwsh",
            "wsl --exec bash -c pwsh", "wsl --exec /bin/bash script.sh"
        )
        for (profile in profiles) {
            assertEquals(launcher.canonicalPath, WslTerminal.commandFor(profile, base.path, root.path, null)?.first())
        }
        for (invalid in listOf("--help", "Ubuntu\nother")) {
            assertThrows(IllegalArgumentException::class.java) { WslTerminal.commandFor("powershell", base.path, root.path, invalid) }
        }
    }

    @Test
    fun `refusing a verified seat opens neither terminal kind`() {
        val manager = Manager()
        val messages = mutableListOf<String>()
        TerminalAgentLauncher.openSeat(VerifiedLocalLaunch.Decision.Refused("stop"), manager, project, "Moe QA", shell) { messages += it }
        assertEquals(listOf("stop"), messages)
        assertEquals(0, manager.defaultTabs)
        assertEquals(0, manager.sessions.size)
    }

    @Test
    fun `missing or project supplied Windows launcher refuses before opening any tab`() {
        val root = temp.newFolder("project")
        val base = root.path
        assertThrows(IllegalArgumentException::class.java) { WslTerminal.commandFor("pwsh.exe", base, null, null) }
        assertThrows(IllegalArgumentException::class.java) { WslTerminal.commandFor("fake-wsl.exe", base, root.path, null) }
        File(root, "System32").apply { mkdir() }.resolve("wsl.exe").createNewFile()
        assertThrows(IllegalArgumentException::class.java) { WslTerminal.commandFor("cmd", base, root.path, null) }
    }

    @Test
    fun `installed Windows launcher works with the actual PowerShell profile`() {
        val root = System.getenv("SystemRoot")
        assumeTrue(root != null && File(root, "System32/wsl.exe").isFile)
        val profile = File(root, "System32/WindowsPowerShell/v1.0/powershell.exe").path
        val actual = WslTerminal.commandFor(profile, temp.newFolder().path, root, "Ubuntu-24.04")
        assertEquals(listOf(File(root, "System32/wsl.exe").canonicalPath) + shell.drop(1), actual)
    }
}
