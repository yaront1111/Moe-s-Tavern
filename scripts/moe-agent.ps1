param(
    [ValidateSet("architect", "worker", "qa", "governor", "excellence")]
    [string]$Role = "worker",

    [string]$Project,
    [string]$ProjectName,
    [string]$WorkerId,

    # Agent CLI: claude (default), codex, gemini, grok, or a custom command path.
    # The basename (extension stripped) selects the launch branch and the
    # per-CLI MCP config writer.
    [string]$Command = "claude",
    [string[]]$CommandArgs = @(),

    [switch]$ListProjects,
    [switch]$NoStartDaemon,
    [switch]$AutoClaim = $true,

    # Delay in seconds before starting (useful when launching multiple agents)
    [int]$Delay = 0,

    # Seconds to wait between polling for new tasks (0 or -NoLoop to disable)
    [int]$PollInterval = 30,

    # Explicitly enable polling loop mode (default when auto-claim is enabled)
    [switch]$Loop,

    # Disable polling loop - run once and exit
    [switch]$NoLoop,

    # Team name to auto-create/join (enables parallel same-role workers)
    [string]$Team,

    # Force codex exec (already the default for architect, worker and QA)
    [switch]$CodexExec,

    # Use gemini headless mode (non-interactive, --dangerously-skip-permissions) instead of interactive
    [switch]$GeminiExec,

    # Force grok into headless mode (non-interactive, --prompt-file --yolo).
    # Unlike codex/gemini, grok's default polarity is role-based exactly like
    # claude's: architect/governor/excellence open the TUI, worker/qa run headless, and an
    # explicit -Interactive / -Interactive:$false wins. -GrokExec overrides all
    # of that to headless (JetBrains passes it for hands-off fleet launches).
    [switch]$GrokExec,

    # Force a TUI, including Codex (unless -CodexExec is set). For Claude:
    # Use when you want to drive the agent yourself — typing into the REPL after
    # the pre-flight has claimed a task and loaded the role/MCP context.
    # The polling loop is unaffected: each loop iteration spawns a fresh CLI
    # invocation, so per-task cache replay is the same as --print mode (no
    # multi-turn replay cost compounding). Architect defaults to interactive
    # because planning benefits from clarifying questions; worker and qa stay
    # opt-in (JetBrains opts the worker in for hands-on coding sessions).
    [switch]$Interactive,

    # Explicit model override (e.g. "claude-sonnet-5", "claude-opus-4-8").
    # When empty, the launcher picks a per-role default — all roles → Opus 5.6.
    # Per-project overrides via .moe/project.json settings.models.{role}.
    # Claude and Codex receive the model directly. Grok gets
    # `-m <model>` only when one is explicit (-Model, settings.models.<role>,
    # MOE_GROK_MODEL) - the per-role default below is never passed to grok.
    [string]$Model = "",

    # Land this branch on main as one qualityGate-gated merge commit, then exit
    # (WT-10M, Invoke-MoeMigrationLanding): no daemon, team, task or RPC.
    [string]$LandBranch
)

# ---- Hot-reload supervisor --------------------------------------------------
# One process and one console per seat, however many reloads. The first
# invocation in a process runs every pass of this file with `&` and loops while
# a pass asks for a reload (the restart check in the main loop, then the
# hand-over at the bottom of this file). A reload pass runs the private copy of
# the committed bytes its check verified ($global:MoeWrapperReloadPin, deleted
# once loaded or once the pass returns; task-69c02444), never the shared path,
# and the previous pass has fully returned (its finally ran, its seat
# deregistered) before the next one starts. Passes resolve helpers beside
# $global:MoeWrapperSourcePath. df42861
# relaunched through `& <exe> <args>` instead: the seat kept its console, but
# the old wrapper stayed blocked on its child for the child's whole life, one
# more process per seat per edit -- 45 wrappers / 6.2 GB after one night of
# launcher landings, 38 of them blocked parents holding 5.5 GB (measured
# 2026-09-19). An `exit N` anywhere in a pass returns N here and the process
# exits with it; Ctrl+C stops the whole pipeline, so it never reloads.
if (-not $global:MoeWrapperSupervised -and $PSCommandPath) {
    $global:MoeWrapperSupervised = $true
    $global:MoeWrapperSourcePath = $PSCommandPath
    # Delete a copy, then its emptied moe-wrapper-pin.* folder; never the launched file.
    $moeDropPin = { param([string]$p) try {
        $d = Split-Path -Parent $p
        if ($p -ne $global:MoeWrapperSourcePath -and (Split-Path -Leaf $d) -like 'moe-wrapper-pin.*') { [IO.File]::Delete($p); [IO.Directory]::Delete($d) }
    } catch {} }
    $moePass = $PSCommandPath
    $moeReloaded = $false
    $moeOriginalTemp = @($env:TEMP, $env:TMP, $env:TMPDIR, $env:GIT_CEILING_DIRECTORIES)
    try {
        do {
            $global:MoeWrapperReload = $false; $global:MoeWrapperReloadPin = $null; $global:LASTEXITCODE = 0
            & $moePass @PSBoundParameters
            $moeRc = $LASTEXITCODE
            $moeReloaded = $global:MoeWrapperReload
            & $moeDropPin $moePass
            $moePass = if ($moeReloaded -and $global:MoeWrapperReloadPin) { $global:MoeWrapperReloadPin } else { $PSCommandPath }
        } while ($moeReloaded)
    } catch {
        # The restart check refuses changed bytes that fail to parse, so a parse
        # error reaches here only when the file changed again after that check.
        # That, a file that rejects the bound parameters, or one that is gone
        # stops the seat, as a failed child relaunch did before.
        if ($moeReloaded) { Write-Host "wrapper relaunch failed; the seat is stopped, relaunch it by hand: $_" -ForegroundColor Yellow }
        throw
    } finally {
        & $moeDropPin $moePass; & $moeDropPin $global:MoeWrapperReloadPin
        $env:TEMP, $env:TMP, $env:TMPDIR, $env:GIT_CEILING_DIRECTORIES = $moeOriginalTemp
        $global:MoeWrapperSupervised = $false; $global:MoeWrapperSourcePath = $null; $global:MoeWrapperReloadPin = $null
    }
    exit $moeRc
}
# The checkout's wrapper and folder, also in a pass that runs a hot-reload copy.
$script:MoeWrapperPath = if ($global:MoeWrapperSourcePath) { $global:MoeWrapperSourcePath } else { $PSCommandPath }
$script:MoeScriptRoot = if ($script:MoeWrapperPath) { Split-Path -Parent $script:MoeWrapperPath } else { $PSScriptRoot }

# Fail fast on unhandled cmdlet errors. Per-call `-ErrorAction SilentlyContinue`
# overrides this for spots that intentionally rely on non-terminating errors
# (Resolve-Path with missing paths, Get-Process for stale PIDs, etc.).
$ErrorActionPreference = 'Stop'

if ($Loop -and $NoLoop) {
    # Not Write-Error: with $ErrorActionPreference='Stop' (above) it becomes a
    # terminating error and the script dies with exit 1 before reaching exit 2.
    [Console]::Error.WriteLine("Conflicting switches: -Loop and -NoLoop cannot be used together. Choose -Loop for polling mode or -NoLoop for single-shot mode.")
    exit 2
}
$Role = $Role.ToLowerInvariant()
if ($Role -eq 'excellence') {
    $AutoClaim = $false
    $NoLoop = $true
}
# WT-10M: a migration starts no daemon and joins no team (Invoke-MoeMigrationLanding).
$moeMigration = $PSBoundParameters.ContainsKey('LandBranch')
if ($moeMigration) {
    if (-not $LandBranch) { [Console]::Error.WriteLine('MOE_MIGRATION_BAD_ARGS: -LandBranch needs a branch name'); exit 2 }
    $NoStartDaemon = [switch]$true
}

# WT-13 (design §6.1), twin of moe_wrapper_in_worktree in moe-agent.sh: a copy in
# <repo>/.worktrees/task-*/ refuses before any daemon, config or claim side effect.
# git answers with physical paths (a link alias is caught); a failed git call, as
# for a non-Git bundled copy, launches as before. Local 'Continue': PS 5.1 turns a
# native stderr line into a terminating error under 'Stop'.
function Assert-MoeWrapperNotInWorktree {
    $moeInWorktree = & {
        $ErrorActionPreference = 'Continue'
        if (-not $script:MoeWrapperPath) { return $false }
        try {
            $dir = Split-Path -Parent $script:MoeWrapperPath
            $top = [string](@(& git -C $dir rev-parse --show-toplevel 2>$null) | Select-Object -First 1)
            if ($LASTEXITCODE -ne 0 -or -not $top) { return $false }
            $pre = [string](@(& git -C $dir rev-parse --show-prefix 2>$null) | Select-Object -First 1)
            if ($LASTEXITCODE -ne 0) { return $false }
            $first = [string](@(& git -C $dir worktree list --porcelain 2>$null) | Select-Object -First 1)
            $main = if ($first.StartsWith('worktree ', [StringComparison]::Ordinal)) { $first.Substring(9) } else { '' }
            $cmp = if ($PSVersionTable.PSEdition -ne 'Core' -or $IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
            if ($pre.StartsWith('.worktrees/task-', $cmp)) { return $true }
            $prefix = "$main/.worktrees/"
            if (-not $main -or -not $top.StartsWith($prefix, $cmp)) { return $false }
            $rest = $top.Substring($prefix.Length)
            return ($rest.StartsWith('task-', $cmp) -and $rest.IndexOf('/') -lt 0)
        } catch { return $false }
    }
    # Test seam only (task-3c4be125), twin of moe-agent.sh: the launcher harnesses (postflight.{sh,ps1},
    # postflight-worktree.cjs, worktree-landing.{sh,ps1}) set it so a worktree-mode worker can run them
    # from its own task worktree. Exactly '1' (-cne: case-sensitive) skips this one refusal and nothing
    # else reads it; no launch path (IDE plugins, moe-team, operators, runbooks) sets it.
    if ($moeInWorktree -and $env:MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER -cne '1') {
        [Console]::Error.WriteLine("[ERROR] MOE_WRAPPER_IN_WORKTREE: $($script:MoeWrapperPath) is inside a task worktree; launch the control checkout's scripts/moe-agent.ps1")
        exit 1
    }
}
# Under MOE_RUNTIME_PROTECTED=1 its git runs only after the protected PATH scrub
# below (task-3acf7f79): no bare-name command may run before that scrub.
if ($env:MOE_RUNTIME_PROTECTED -cne '1') { Assert-MoeWrapperNotInWorktree }

# Planning, governance and questions after an Excellence report default to
# an interactive TUI. Worker and QA stay opt-in. Explicit
# -Interactive:$false on the command line wins over this default.
if ($Role -in @("architect", "governor", "excellence") -and -not $PSBoundParameters.ContainsKey('Interactive')) {
    $Interactive = $true
}

function Load-Registry {
    $path = Join-Path $env:USERPROFILE ".moe\\projects.json"
    if (-not (Test-Path -LiteralPath $path)) { return @() }
    try {
        return Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
    } catch {
        return @()
    }
}

# The key grok stores a folder's trust under: the absolute path with the
# filesystem's OWN casing. Grok canonicalises its cwd before the lookup and
# compares the key case-exactly, so an entry written with a hand-typed
# 'D:\Projexts\x' never matches on-disk 'D:\projexts\x'. Resolve-Path and
# GetFullPath keep the caller's casing (Get-Item.FullName fixes it only on
# pwsh 7), so rebuild the path from the directory listings - works on
# Windows PowerShell 5.1 too. Falls back to the plain full path on any error.
function Get-GrokTrustKey {
    param([string]$ProjectPath)
    $full = [System.IO.Path]::GetFullPath($ProjectPath).TrimEnd('\', '/')
    try {
        $root = [System.IO.Path]::GetPathRoot($full)
        if ([string]::IsNullOrEmpty($root)) { return $full }
        $rest = $full.Substring($root.Length).Trim('\', '/')
        $cased = $root.TrimEnd('\', '/')
        if ($cased -match '^[a-z]:$') { $cased = $cased.ToUpperInvariant() }
        if (-not $rest) { return ($cased + '\') }
        foreach ($seg in ($rest -split '[\\/]+')) {
            if (-not $seg) { continue }
            $parent = if ($cased -match ':$') { $cased + '\' } else { $cased }
            $hit = $null
            try {
                $hit = Get-ChildItem -LiteralPath $parent -Force -ErrorAction Stop |
                    Where-Object { $_.Name -ieq $seg } | Select-Object -First 1
            } catch { $hit = $null }
            $name = if ($hit) { $hit.Name } else { $seg }
            $cased = Join-Path $parent $name
        }
        return $cased
    } catch {
        return $full
    }
}

# Grok refuses a project's .grok/config.toml MCP servers until the folder is
# trusted in <GROK_HOME|~/.grok>/trusted_folders.toml - silently: the servers
# never spawn and the session reports them as "failed to connect" (grok mcp
# doctor says "folder untrusted"). The TUI asks on first open; a headless
# worker never sees that prompt. Grant trust up front; idempotent, a present
# entry is left alone (a `trusted = false` there is a human's decline - it is
# reported, never overturned). Key format mirrors grok's own writes:
# [folders.'<absolute path, on-disk casing>'].
function Grant-GrokFolderTrust {
    param([string]$ProjectPath)
    $mutex = $null
    if ([string]::IsNullOrWhiteSpace($ProjectPath)) { return }
    try {
        $key = Get-GrokTrustKey -ProjectPath $ProjectPath
        if ($key.Contains("'")) {
            Write-Host "[WARN] Cannot pre-trust '$key' for grok (quote in path) - accept the trust prompt once in the grok TUI."
            return
        }
        # grok keeps its store under GROK_HOME when that is set, else ~/.grok.
        $grokHome = if (-not [string]::IsNullOrWhiteSpace($env:GROK_HOME)) { $env:GROK_HOME } else { Join-Path $env:USERPROFILE ".grok" }
        $trustFile = Join-Path $grokHome "trusted_folders.toml"
        # moe-team.ps1 launches every role at once and each wrapper runs this
        # pre-flight; serialise the check-then-append so two first launches
        # cannot double-append the table (grok then fails to parse the file
        # and treats the project as untrusted for good).
        $mutex = New-Object System.Threading.Mutex($false, 'Local\moe-grok-trusted-folders')
        try { [void]$mutex.WaitOne(10000) } catch [System.Threading.AbandonedMutexException] { }
        $existing = ""
        if (Test-Path -LiteralPath $trustFile) { $existing = [System.IO.File]::ReadAllText($trustFile) }
        $header = "[folders.'$key']"
        $at = $existing.IndexOf($header, [System.StringComparison]::Ordinal)
        if ($at -ge 0) {
            $tail = $existing.Substring($at + $header.Length)
            $nextTable = $tail.IndexOf("`n[", [System.StringComparison]::Ordinal)
            $table = if ($nextTable -ge 0) { $tail.Substring(0, $nextTable) } else { $tail }
            if ($table -match '(?m)^\s*trusted\s*=\s*false') {
                Write-Host "[WARN] grok trust for '$key' was declined in the grok TUI ($trustFile) - grok will not start the project's MCP servers. Set trusted = true there, or accept the prompt in the TUI."
            }
            return
        }
        if (-not (Test-Path -LiteralPath $grokHome)) { New-Item -ItemType Directory -Force -Path $grokHome | Out-Null }
        $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $newTable = "$header`ntrusted = true`ndecided_at = $epoch`n"
        $text = if ([string]::IsNullOrWhiteSpace($existing)) { $newTable } else { $existing.TrimEnd() + "`n`n" + $newTable }
        [System.IO.File]::WriteAllText($trustFile, $text, [System.Text.UTF8Encoding]::new($false))
        Write-Host "Grok folder trust granted: $key"
    } catch {
        Write-Host "[WARN] Could not pre-trust the project for grok: $_"
    } finally {
        if ($mutex) {
            try { $mutex.ReleaseMutex() } catch { }
            $mutex.Dispose()
        }
    }
}

# This seat's `mcp_servers.moe=<inline table>` codex override: the
# [mcp_servers.moe] and [mcp_servers.moe.env] tables of $ConfigPath
# (.codex/config.toml) plus, when set, the seat's execution identity
# (MOE_SESSION_ID and the MOE_ATTEMPT_ID/MOE_ATTEMPT_GENERATION pair, both or
# neither, which moe-proxy stamps) and MOE_WORKER_TYPE, then MOE_WORKER_ID and
# the seat's runner identity (MOE_RUNNER_PROCESS_STARTED_AT/MOE_RUNNER_HOST):
# codex hands an MCP server only the env its table names. The override must be a
# complete server definition: codex 0.163 TUI bootstrap rejects a partial dotted one
# (`-c mcp_servers.moe.env.MOE_WORKER_ID=...`) with "account/read failed:
# failed to load workspace requirements (code -32603)", exit 1 before any work.
# The writer emits one-line values with forward-slashed paths and no escapes, so
# basic strings become TOML literal strings ('...'): no double quote reaches the
# native argv, which PS < 7.3 would mangle. Falls back to the dotted form.
function Get-CodexMoeServerOverride([string]$ConfigPath, [string]$WorkerId, [bool]$SinglePlan = $false) {
    $fallback = "mcp_servers.moe.env.MOE_WORKER_ID=$WorkerId"
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return $fallback }
    $server = @(); $envPairs = @(); $section = ''
    foreach ($line in [System.IO.File]::ReadAllLines($ConfigPath)) {
        $s = $line.Trim().TrimStart([char]0xFEFF)
        if ($s.StartsWith('[')) { $section = $s; continue }
        if (-not $s -or $s.StartsWith('#') -or -not $s.Contains('=')) { continue }
        $key, $value = $s.Split('=', 2) | ForEach-Object { $_.Trim() }
        if ($key -in @('MOE_WORKER_ID', 'MOE_RUNNER_PROCESS_STARTED_AT', 'MOE_RUNNER_HOST', 'MOE_SESSION_ID', 'MOE_ATTEMPT_ID', 'MOE_ATTEMPT_GENERATION', 'MOE_WORKER_TYPE')) { continue }
        if (-not $value.Contains("'") -and -not $value.Contains('\')) { $value = $value.Replace('"', "'") }
        if ($section -eq '[mcp_servers.moe]') { $server += "$key=$value" }
        elseif ($section -eq '[mcp_servers.moe.env]') { $envPairs += "$key=$value" }
    }
    if (-not ($server | Where-Object { $_.StartsWith('command=') })) { return $fallback }
    # Only the wrapper claims the next plan. Keep these tools off this CLI's
    # menu even when submit_plan suggests them in nextAction.
    if ($SinglePlan) { $server += "disabled_tools=['moe.claim_next_task','moe.wait_for_task']" }
    $sid = $env:MOE_SESSION_ID; $aid = $env:MOE_ATTEMPT_ID; $gen = $env:MOE_ATTEMPT_GENERATION
    if ($sid -and -not $sid.Contains("'")) { $envPairs += "MOE_SESSION_ID='$sid'" }
    if ($aid -and $gen -and -not "$aid$gen".Contains("'")) { $envPairs += "MOE_ATTEMPT_ID='$aid'", "MOE_ATTEMPT_GENERATION='$gen'" }
    $type = $env:MOE_WORKER_TYPE
    if ($type -and -not $type.Contains("'")) { $envPairs += "MOE_WORKER_TYPE='$type'" }
    $envPairs += "MOE_WORKER_ID='$WorkerId'"
    foreach ($key in @('MOE_RUNNER_PROCESS_STARTED_AT', 'MOE_RUNNER_HOST')) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value -and -not $value.Contains("'")) { $envPairs += "$key='$value'" }
    }
    return 'mcp_servers.moe={' + (($server + @('env={' + ($envPairs -join ',') + '}')) -join ',') + '}'
}

# Codex skips project-local config on an untrusted account. Forward the other
# launcher-owned values without changing the account's trust settings.
function Get-CodexProjectOverrides([string]$ConfigPath) {
    try { $content = [IO.File]::ReadAllText($ConfigPath) }
    catch { $content = '' }

    $sections = [regex]::Split($content, '(?m)^[ \t]*(\[[^\r\n]+\])[ \t]*(?:#[^\r\n]*)?\r?$')
    for ($i = 1; $i -lt $sections.Length; $i += 2) {
        if ($sections[$i] -cne '[mcp_servers.serena]') { continue }
        $pairs = foreach ($line in ($sections[$i + 1] -split '\r?\n')) {
            if ($line -notmatch '^[ \t]*(\w+)[ \t]*=[ \t]*(.+)$') { continue }
            $key, $value = $Matches[1], $Matches[2].Trim()
            # As in the moe override, uncomplicated literals must use single
            # quotes so legacy PowerShell's native argv preserves the quotes.
            if (-not $value.Contains("'") -and -not $value.Contains('\')) { $value = $value.Replace('"', "'") }
            "$key=$value"
        }
        if ($pairs | Where-Object { $_.StartsWith('command=') }) {
            'mcp_servers.serena={' + ($pairs -join ',') + '}'
        }
        break
    }

    $top = $sections[0]
    # Capture just the generated line: a newline cuts off the rest of codex.cmd's argv.
    if ($top -cmatch '(?m)^developer_instructions[ \t]*=[ \t]*"""(?:\r?\n)?([^\r\n]+?)(?:\r?\n)?"""') {
        'developer_instructions=' + $Matches[1]
    } else {
        Write-Host '[WARN] Codex project config has no developer_instructions; mcp_servers.serena and project_doc_fallback_filenames may also be missing.' -ForegroundColor Yellow
    }
    if ($top -cmatch '(?m)^project_doc_fallback_filenames[ \t]*=[ \t]*(\[[^\r\n]*\])') {
        $value = $Matches[1]
        if (-not $value.Contains("'") -and -not $value.Contains('\')) { $value = $value.Replace('"', "'") }
        "project_doc_fallback_filenames=$value"
    }
}

function Get-MoeInstallPath {
    $configPath = Join-Path $env:USERPROFILE ".moe\\config.json"
    if (-not (Test-Path -LiteralPath $configPath)) { return $null }
    try {
        $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
        $installPath = $config.installPath
        if (-not $installPath) { return $null }
        $canary = Join-Path $installPath "packages\\moe-daemon\\dist\\index.js"
        if (-not (Test-Path -LiteralPath $canary)) { return $null }
        return $installPath
    } catch {
        return $null
    }
}

function Split-CommandLine {
    param([string]$Line)
    if (-not $Line) { return @() }

    $tokens = @()
    $current = ""
    $inSingle = $false
    $inDouble = $false
    $escapeNext = $false

    foreach ($ch in $Line.ToCharArray()) {
        if ($escapeNext) {
            $current += $ch
            $escapeNext = $false
            continue
        }
        if ($inDouble -and $ch -eq '`') {
            $escapeNext = $true
            continue
        }
        if (-not $inSingle -and $ch -eq '"') {
            $inDouble = -not $inDouble
            continue
        }
        if (-not $inDouble -and $ch -eq "'") {
            $inSingle = -not $inSingle
            continue
        }
        if (-not $inSingle -and -not $inDouble -and [char]::IsWhiteSpace($ch)) {
            if ($current.Length -gt 0) {
                $tokens += $current
                $current = ""
            }
            continue
        }
        $current += $ch
    }

    if ($current.Length -gt 0) { $tokens += $current }
    return $tokens
}

function Resolve-CommandParts {
    param(
        [string]$Cmd,
        [string[]]$CmdArgs
    )

    $resolvedCmd = $Cmd
    $resolvedArgs = $CmdArgs

    $hasArgs = $CmdArgs -and $CmdArgs.Count -gt 0
    if (-not $hasArgs -and $Cmd -match '\s') {
        # Only split if the full string isn't an existing path (e.g., "C:\Program Files\...").
        if (-not (Test-Path -LiteralPath $Cmd)) {
            $split = Split-CommandLine $Cmd
            if ($split.Count -gt 0) {
                $resolvedCmd = $split[0]
                if ($split.Count -gt 1) {
                    $resolvedArgs = $split[1..($split.Count - 1)]
                    Write-Host "Parsed -Command into executable + args. Prefer -CommandArgs for clarity." -ForegroundColor Yellow
                }
            }
        }
    }

    return [pscustomobject]@{
        Command     = $resolvedCmd
        CommandArgs = $resolvedArgs
    }
}

if ($ListProjects) {
    $projects = Load-Registry
    if (-not $projects -or $projects.Count -eq 0) {
        Write-Host "No Moe projects registered."
        exit 0
    }
    $projects | Sort-Object lastOpenedAt -Descending | Format-Table name, path, lastOpenedAt -AutoSize
    exit 0
}

if (-not $Project) {
    if ($ProjectName) {
        $projects = Load-Registry
        $match = $projects | Where-Object { $_.name -eq $ProjectName } | Select-Object -First 1
        if ($null -eq $match) {
            Write-Error "Project name not found in registry: $ProjectName"
            exit 1
        }
        $Project = $match.path
    } else {
        Write-Error "Provide -Project or -ProjectName. Use -ListProjects to see registered projects."
        exit 1
    }
}

# A project directory may contain [ ], which -Path reads as a wildcard.
$projectPath = Resolve-Path -LiteralPath $Project -ErrorAction SilentlyContinue
if (-not $projectPath) {
    Write-Error "Project path not found: $Project"
    exit 1
}

if ($PSBoundParameters.ContainsKey('Team') -and [string]::IsNullOrWhiteSpace($Team)) {
    $projectLeaf = Split-Path -Leaf $projectPath
    if ([string]::IsNullOrWhiteSpace($projectLeaf)) {
        $projectLeaf = "Moe Team"
    }
    $Team = $projectLeaf
}

$moeDir = Join-Path $projectPath ".moe"
if (-not (Test-Path -LiteralPath $moeDir)) {
    Write-Error "Project is not initialized for Moe: $projectPath"
    exit 1
}

$env:MOE_PROJECT_PATH = $projectPath
if (-not $WorkerId) {
    # 8 hex chars (~4 billion space) — 4 chars (~65K space) collided under
    # simultaneous multi-agent launches from JetBrains.
    $shortId = [guid]::NewGuid().ToString().Substring(0, 8)
    $WorkerId = "$Role-$shortId"
}
$env:MOE_WORKER_ID = $WorkerId
# Never let a git call (push/pull/fetch in the post-flight) block on a
# credential or host-key prompt: the wrapper is unattended for its lifetime.
$env:GIT_TERMINAL_PROMPT = '0'
# Windows Python reads UTF-8 files and git output as cp1252: seats get UTF-8 mode unless already set.
if (-not $env:PYTHONUTF8) { $env:PYTHONUTF8 = '1' }
# On Windows, Python 3.13+ takes an empty stdin (NUL) for a console, and its new prompt then spins forever: seats get the old one, which exits.
if (-not $env:PYTHON_BASIC_REPL) { $env:PYTHON_BASIC_REPL = '1' }

# CQ-R13c2: the JetBrains launcher sets MOE_RUNTIME_PROTECTED=1 beside both paths.
# Only exactly '1' protects: run exactly those files or refuse, never a fallback.
$script:MoeRuntimeProtected = ($env:MOE_RUNTIME_PROTECTED -ceq '1')
# cmd.exe, which runs an npm .cmd shim such as claude.cmd, looks a bare name up in
# the current directory (the project) before PATH unless this is set; every child
# inherits it. Node 22+ (libuv 1.48+) honours it too, read from its own environment;
# older Node does not, and no lookup skips a '.', relative or in-project PATH entry.
# Same line in moe-agent.sh.
if ($script:MoeRuntimeProtected) { $env:NoDefaultCurrentDirectoryInExePath = '1' }
# Protected agent command: under MOE_RUNTIME_PROTECTED=1 the command can come
# from repository content (settings.agentCommand), so only claude, codex, gemini
# or grok runs, by bare name and with no -CommandArgs, resolved by
# Resolve-MoeProtectedCli below. Lines are byte-identical in moe-agent.sh.
function Stop-MoeProtectedAgent([string]$Line) { [Console]::Error.WriteLine($Line); exit 1 }
if ($script:MoeRuntimeProtected -and ($CommandArgs.Count -ne 0 -or $Command -cnotin @('claude', 'codex', 'gemini', 'grok', 'copilot'))) {
    $moeShown = ((@($Command) + @($CommandArgs)) -join ' ') -replace '\p{Cc}', '?'
    if ($moeShown.Length -gt 200) { $moeShown = $moeShown.Substring(0, 200) }
    Stop-MoeProtectedAgent "[ERROR] MOE_PROTECTED_AGENT_COMMAND_REFUSED: '$moeShown' is not one of claude, codex, gemini, grok, copilot; the protected runtime runs only these agent CLIs by name. Refusing to start."
}
# Protected runtime gate, before the exit handler, any MCP config, daemon, proxy
# RPC or CLI. The refusal names the variable, never its value; byte-identical in
# moe-agent.sh. Not Write-Error: under EAP Stop it throws instead of exiting 1.
function Stop-MoeProtectedRuntime([string]$Name) {
    [Console]::Error.WriteLine("[ERROR] MOE_RUNTIME_PROTECTED_PATH_MISSING: $Name must be an absolute path to an existing file when MOE_RUNTIME_PROTECTED=1; refusing to start.")
    exit 1
}
if ($script:MoeRuntimeProtected) {
    foreach ($moeProtectedName in @('MOE_PROXY_PATH', 'MOE_DAEMON_PATH')) {
        $moeProtectedPath = "$([Environment]::GetEnvironmentVariable($moeProtectedName))".Trim('"')
        $moeProtectedAbsolute = $moeProtectedPath -match '^[A-Za-z]:[\\/]' -or $moeProtectedPath -match '^[\\/]{2}[^\\/]' -or
            ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows -and $moeProtectedPath.StartsWith('/', [StringComparison]::Ordinal))
        if (-not ($moeProtectedAbsolute -and (Test-Path -LiteralPath $moeProtectedPath -PathType Leaf))) { Stop-MoeProtectedRuntime $moeProtectedName }
    }
}
# The full path with every symlink/junction component followed (GetFullPath
# alone keeps them), so a link into the project cannot pass for an outside dir.
function Get-MoeRealPath([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    for ($hop = 0; $hop -lt 40; $hop++) {
        $root = [IO.Path]::GetPathRoot($full)
        $parts = @($full.Substring($root.Length).Split([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)) | Where-Object { $_ })
        $dir = $root
        $relinked = $false
        for ($i = 0; $i -lt $parts.Count; $i++) {
            $here = [IO.Path]::Combine($dir, $parts[$i])
            $item = Get-Item -LiteralPath $here -Force -ErrorAction Stop
            $target = @($item.Target | Where-Object { $_ }) | Select-Object -First 1
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $target) {
                $rest = if ($i + 1 -lt $parts.Count) { @($parts[($i + 1)..($parts.Count - 1)]) } else { @() }
                $full = [IO.Path]::GetFullPath([IO.Path]::Combine(@($dir, "$target") + $rest))
                $relinked = $true
                break
            }
            $dir = $here
        }
        if (-not $relinked) { return $full }
    }
    throw "symlink loop at $Path"
}
# .NET, not Get-FileHash: Windows PowerShell 5.1 started by node under pwsh (the
# CI 5.1 leg) inherits pwsh's PSModulePath and cannot resolve Get-FileHash at
# all, which silently turned the hot reload below off there.
function Get-MoeSha256Hex([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace '-', '') } finally { $sha.Dispose() }
}
# A folder's final path (GetFinalPathNameByHandle: normalized, DOS volume name).
# An 8.3 name, a subst drive, a \\?\ prefix, a junction or a mount point all
# resolve to one physical \\?\X:\ spelling, and a network folder to \\?\UNC\.
# Of returns null when the folder cannot be opened or its path read.
$script:MoeFinalPathDefinition = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class MoeFinalPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    public static string Of(string path) {
        // FILE_READ_ATTRIBUTES, any sharing, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS (opens a folder).
        using (SafeFileHandle handle = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            if (handle.IsInvalid) return null;
            StringBuilder buffer = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
            return length == 0 || length >= buffer.Capacity ? null : buffer.ToString();
        }
    }
}
'@
# Named after its source, like MoeFrozenGateProcess: a hot reload reruns this file in the same process.
$script:MoeFinalPathTypeName = 'MoeFinalPath' + (Get-MoeSha256Hex ([Text.Encoding]::UTF8.GetBytes($script:MoeFinalPathDefinition))).Substring(0, 12)
# Throws when the type cannot be compiled.
function Get-MoeFinalPath([string]$Path) {
    if (-not ($script:MoeFinalPathTypeName -as [type])) { Add-Type -TypeDefinition $script:MoeFinalPathDefinition.Replace('MoeFinalPath', $script:MoeFinalPathTypeName) -ErrorAction Stop }
    return ($script:MoeFinalPathTypeName -as [type])::Of($Path)
}
# A protected file resolves only from an absolute PATH entry outside the
# project (empty, '.', relative and in-project entries skipped) by this manual
# scan, never Get-Command. On Windows the entry's final path is compared with
# the project's, so an 8.3, subst, \\?\ or junction spelling of the project is
# in-project, and a network entry never counts as outside: a share can be rooted
# inside the project (task-89579137). ponytail: a file-level link inside a
# trusted dir is not followed; resolve it if needed. An empty -Name lists every
# trusted entry's real path in PATH order instead (the PATH scrub below).
function Find-MoeProtectedFile([string]$Name, [string[]]$Extensions, [string]$SearchPath = $env:PATH) {
    $onWindows = $PSVersionTable.PSEdition -ne 'Core' -or $IsWindows
    $cmp = if ($onWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
    $sep = [IO.Path]::DirectorySeparatorChar
    try { $projectFull = Get-MoeRealPath $projectPath.ProviderPath; $project = $projectFull.TrimEnd('\', '/') } catch { $project = $null }
    $projectKey = $null
    if ($project -and $onWindows) {
        # The untrimmed path: a drive-root project trimmed to 'C:' would open that drive's current directory.
        $why = 'it cannot be opened'
        try { $final = Get-MoeFinalPath $projectFull } catch { $final = $null; $why = $_.Exception.Message }
        if ($final -and $final.StartsWith('\\?\UNC\', $cmp)) { $final = $null; $why = 'it is on a network share' }
        if (-not $final) { Write-Host "[WARN] Cannot resolve the final path of the project $projectFull ($why); no PATH entry counts as outside it." -ForegroundColor Yellow; return $null }
        $projectKey = $final.TrimEnd('\') + '\'
    }
    foreach ($entry in $SearchPath.Split([IO.Path]::PathSeparator)) {
        if (-not $project) { break }
        $entry = $entry.Trim('"')
        $absolute = if ($onWindows) { $entry -match '^[A-Za-z]:[\\/]' -or $entry -match '^[\\/]{2}[^\\/]' } else { $entry.StartsWith('/', [StringComparison]::Ordinal) }
        if (-not $absolute) { continue }
        try {
            $realFull = Get-MoeRealPath $entry
            $real = $realFull.TrimEnd('\', '/')
            if ($real.Equals($project, $cmp) -or "$real$sep".StartsWith("$project$sep", $cmp)) { continue }
            if ($projectKey) {
                $f = Get-MoeFinalPath $realFull
                if (-not $f -or $f.StartsWith('\\?\UNC\', $cmp) -or "$($f.TrimEnd('\'))\".StartsWith($projectKey, $cmp)) { continue }
            }
            if (-not $Name) { $realFull; continue }
            foreach ($ext in $Extensions) {
                # The untrimmed path: a root entry trimmed to 'C:' or '' would join drive- or cwd-relative.
                $file = [IO.Path]::Combine($realFull, "$Name$ext")
                if (Test-Path -LiteralPath $file -PathType Leaf) { return $file }
            }
        } catch { continue }
    }
    # A named miss must unset the env var in pwsh 7.5+. A listing must not append a null.
    if ($Name) { return $null }
}
function Resolve-MoeProtectedCli([string]$Name) {
    # PowerShell's own order: .ps1 first, then PATHEXT on Windows.
    $onWindows = $PSVersionTable.PSEdition -ne 'Core' -or $IsWindows
    $exts = if ($onWindows) { @('.ps1') + @("$env:PATHEXT".Split(';') | Where-Object { $_ } | ForEach-Object { $_.ToLowerInvariant() }) } else { @('') }
    $file = Find-MoeProtectedFile $Name $exts
    if (-not $file) { Stop-MoeProtectedAgent "[ERROR] MOE_PROTECTED_AGENT_CLI_NOT_FOUND: $Name was not found on an absolute PATH entry outside the project; refusing to start." }
    Write-Host "[INFO] MOE_PROTECTED_AGENT_CLI: $Name -> $file"
    return $file
}
# task-3acf7f79, twin of sh protected_scrub_path: PowerShell's own `& git` and every
# Node spawn walk '.', relative and in-project PATH entries, so under the marker,
# before the first bare-name command, PATH keeps only the entries
# Find-MoeProtectedFile trusts, as real paths in order (idempotent on a reload pass).
# Never set it to '': that deletes the variable.
if ($script:MoeRuntimeProtected) {
    $moeTrusted = @(Find-MoeProtectedFile '' @() | Where-Object { $_ })
    if ($moeTrusted.Count -eq 0) { Stop-MoeProtectedAgent "[ERROR] MOE_PROTECTED_INTERPRETER_NOT_FOUND: node was not found on an absolute PATH entry outside the project; refusing to start." }
    $env:PATH = $moeTrusted -join [IO.Path]::PathSeparator
    Assert-MoeWrapperNotInWorktree
}
$script:MoeNode = $null
if ($script:MoeRuntimeProtected) {
    $nodeExtensions = if ($PSVersionTable.PSEdition -ne 'Core' -or $IsWindows) { @('.exe') } else { @('') }
    $script:MoeNode = Find-MoeProtectedFile 'node' $nodeExtensions
    if (-not $script:MoeNode) { Stop-MoeProtectedAgent "[ERROR] MOE_PROTECTED_INTERPRETER_NOT_FOUND: node was not found on an absolute PATH entry outside the project; refusing to start." }
    Set-Alias -Name node -Value $script:MoeNode -Scope Script
    # The only git the wrapper's Node programs may spawn (task-3acf7f79); none found
    # assigns $null, which deletes the variable, so they fail closed.
    $env:MOE_PROTECTED_GIT = Find-MoeProtectedFile 'git' $nodeExtensions
    # On POSIX, a CLI's /usr/bin/env node shebang and its children use PATH, not the alias.
    # Like sh's use_node, put the successfully pinned node directory first for them.
    if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) { $env:PATH = [IO.Path]::GetDirectoryName($script:MoeNode) + [IO.Path]::PathSeparator + $env:PATH }
    Write-Host "[OK] Using node: $script:MoeNode"
}
$script:MoeProtectedCli = $null
if ($script:MoeRuntimeProtected) {
    # Gemini mode runs Antigravity only: the trusted lookup takes agy, never the Gemini CLI.
    $Command = Resolve-MoeProtectedCli $(if ($Command -ceq 'gemini') { 'agy' } else { $Command })
    $script:MoeProtectedCli = $Command
}

# Operator preference, outside project settings. Set all three before MCP,
# preflight and landing so native CLIs and .NET use the same private folder.
# Keep the control project as the anchor when a task changes the working dir.
$moeScratchProfile = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$script:MoeToolShellDir = $null
$moeSeatTemp = $null
if ($env:MOE_REPO_SCRATCH -ceq '1' -or (-not $env:MOE_REPO_SCRATCH -and $moeScratchProfile -and
    (Test-Path -LiteralPath (Join-Path $moeScratchProfile '.moe/use-repo-scratch') -PathType Leaf))) {
    $moeTempHelper = Join-Path $script:MoeScriptRoot 'moe-agent-scratch.mjs'
    $moeEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        $moeSeatTemp = & node $moeTempHelper $projectPath.ProviderPath $WorkerId
        if ($LASTEXITCODE -ne 0 -or -not $moeSeatTemp -or -not (Test-Path -LiteralPath $moeSeatTemp -PathType Container)) {
            throw 'MOE_AGENT_SCRATCH_FAILED: refusing to start without the selected project temp directory'
        }
    } finally { [Console]::OutputEncoding = $moeEncoding }
    $env:TEMP = $env:TMP = $env:TMPDIR = $moeSeatTemp
    # A plain export must not discover the control repository above .scratch.
    # A nested worktree with its own .git still works. Keep any caller limits.
    $moeCeiling = [IO.Directory]::GetParent($moeSeatTemp).Parent.FullName
    $moeSeparator = [IO.Path]::PathSeparator
    if (-not $env:GIT_CEILING_DIRECTORIES) {
        $env:GIT_CEILING_DIRECTORIES = $moeCeiling
    } elseif ($env:GIT_CEILING_DIRECTORIES.Split($moeSeparator) -cnotcontains $moeCeiling) {
        $env:GIT_CEILING_DIRECTORIES = "$moeCeiling$moeSeparator$env:GIT_CEILING_DIRECTORIES"
    }
    Write-Host "[OK] Moe agent temp: $moeSeatTemp"
}

# Twin of prune_seat_scratch, for the loop top: once before the first claim and
# once after each CLI run, when no session of this seat is open. It frees the
# build caches and source copies that ended sessions left in the temp folders.
$script:MoeScratchPrunedAt = 'never'
function Invoke-MoeScratchPrune {
    if (-not $moeSeatTemp -or $script:MoeScratchPrunedAt -eq $script:CliLaunchedAt) { return }
    $script:MoeScratchPrunedAt = $script:CliLaunchedAt
    & node $moeTempHelper --prune $projectPath.ProviderPath $WorkerId
}

# Graceful deregister, fired from multiple exit paths. The top-level `finally`
# below covers normal exits, but it is SKIPPED on a console-window close
# (CTRL_CLOSE_EVENT) and some Ctrl+C edge cases — leaving the worker holding its
# claimed task until the next daemon restart, a moe.deregister_worker, or a
# manual/governor release (there is deliberately NO idle-based auto-release for
# WORKING/PLANNING). Register the same best-effort deregister on PowerShell.Exiting and
# Ctrl+C so it runs no matter how the process tears down. $script:MoeDeregistered
# makes it idempotent (finally + handler must not double-fire). Defined here,
# before any exit can occur, so the flag/function always exist; Invoke-MoeRpc is
# resolved lazily at call time (it's defined further down).
$script:MoeDeregistered = $moeMigration # a migration registered nothing and sends no RPC
$script:MoeExitStatus = $null
# Set by Start-HeartbeatSidecar (defined later) to whatever heartbeat job is
# CURRENTLY running, so an async Ctrl+C/exit handler firing mid-task can reach
# it — a local try/finally around one CLI invocation only covers normal
# unwinds, not this class of abrupt teardown.
$script:CurrentHeartbeatJob = $null
$script:HeartbeatStopper = $null
function Invoke-MoeDeregister {
    # $Reason reaches the daemon verbatim. The self-restart path below passes
    # 'wrapper_restart' (sh twin parity) so a hand-over is distinguishable in
    # the activity log from an operator closing the terminal.
    param([string]$Reason = $(if ($null -ne $script:MoeExitStatus) { "unexpected_exit:$($script:MoeExitStatus)" } else { 'terminal_closed' }))
    # Kill any live heartbeat sidecar first — it's an unmanaged background
    # process (Start-Job's child powershell.exe) that outlives this one unless
    # explicitly stopped; unconditional and idempotent, so it runs even when
    # the deregister-proper half below is skipped by MoeDeregistered.
    if ($script:CurrentHeartbeatJob) {
        Stop-HeartbeatSidecar
    }
    if ($script:MoeDeregistered) { return }
    $script:MoeDeregistered = $true
    if (-not $WorkerId) { return }
    try { Invoke-MoeRpc -Tool "deregister_worker" -Args @{ workerId = $WorkerId; reason = $Reason } | Out-Null } catch {}
}
# PowerShell.Exiting fires for normal exits AND console-window close in 5.1.
# Its action resolves Invoke-MoeDeregister only while this pass is on the stack
# (measured 2026-09-19: at process exit after the pass returned, the name is not
# recognized), so the outer finally stays the deregister of record. A reload
# reruns this file in the same process (the supervisor at the top): drop the
# previous pass's subscriber and its job first so exactly one exists, and touch
# only ours (a -Command launch that loads a profile may own others).
try {
    Get-EventSubscriber -SourceIdentifier PowerShell.Exiting -ErrorAction SilentlyContinue |
        Where-Object { "$($_.Action.Command)" -match 'Invoke-MoeDeregister' } |
        ForEach-Object { Unregister-Event -SubscriptionId $_.SubscriptionId; Remove-Job -Id $_.Action.Id -Force -ErrorAction SilentlyContinue }
} catch {}
try { Register-EngineEvent -SourceIdentifier ([System.Management.Automation.PsEngineEvent]::Exiting) -Action { Invoke-MoeDeregister } | Out-Null } catch {}
# Do not attach a PowerShell scriptblock to Console.CancelKeyPress: its foreign
# thread has no runspace. In 5.1 it was inert; in 7.x it aborts the process before
# rescue/finally. Let the host cancel the pipeline and unwind the outer finally,
# where owned gates stop, bytes are rescued, then the worker deregisters.
try { [Console]::TreatControlCAsInput = $false } catch {}

# Build MCP config for moe-proxy
$proxyScript = $env:MOE_PROXY_PATH
if ($proxyScript) { $proxyScript = $proxyScript.Trim('"') }
if (-not $proxyScript) {
    if ($script:MoeRuntimeProtected) { Stop-MoeProtectedRuntime 'MOE_PROXY_PATH' }
    $root = Resolve-Path -LiteralPath (Join-Path $script:MoeScriptRoot "..")
    $proxyScript = Join-Path $root "packages\\moe-proxy\\dist\\index.js"
}
if (-not (Test-Path -LiteralPath $proxyScript)) {
    if ($script:MoeRuntimeProtected) { Stop-MoeProtectedRuntime 'MOE_PROXY_PATH' }
    # Fall back to global install config
    $globalInstall = Get-MoeInstallPath
    if ($globalInstall) {
        $proxyScript = Join-Path $globalInstall "packages\\moe-proxy\\dist\\index.js"
    }
}
if (-not (Test-Path -LiteralPath $proxyScript)) {
    Write-Error "Moe proxy script not found: $proxyScript. Run: cd packages/moe-proxy && npm run build"
    exit 1
}

# Write MCP config to a temp file (more reliable than inline JSON on Windows)
$mcpConfigObj = @{
    mcpServers = @{
        moe = @{
            command = $(if ($script:MoeNode) { $script:MoeNode } else { 'node' })
            args = @($proxyScript)
            env = @{
                MOE_PROJECT_PATH = $projectPath.ToString()
            }
        }
    }
}

# Hand Serena git's own ignore sources (docs/MEMORY.md, "Serena startup ignore
# override"). Serena 1.6's startup .gitignore walk ignores .git/info/exclude and
# core.excludesFile, so it walked every tree they exclude (15-23 min on a big one).
# moe-serena-ignore.mjs keeps a Moe block in <Root>/.serena/project.local.yml that
# turns the walk off; it always exits 0 with one line and fails open, and the launch
# never fails because of it. Opt out: MOE_SERENA_IGNORE_OVERRIDE=0. Twin: serena_ignore_override.
function Invoke-MoeSerenaIgnoreOverride([string]$Root) {
    $helper = Join-Path $script:MoeScriptRoot 'moe-serena-ignore.mjs'
    if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
        Write-Host "[WARN] MOE_SERENA_IGNORE_SKIPPED: moe-serena-ignore.mjs is missing next to this wrapper; Serena keeps its own .gitignore walk" -ForegroundColor Yellow
        return
    }
    $prevEAP = $ErrorActionPreference; $prevExit = $global:LASTEXITCODE
    $ErrorActionPreference = 'Continue'
    $line = ''; $rc = 1
    try {
        # Windows PowerShell 5.1 quotes a spaced argument without escaping, so a trailing \ would eat the quote: \. names the same directory.
        $out = @(& node $helper ($Root -replace '\\$', '\.') 2>$null)
        $rc = $LASTEXITCODE
        if ($out.Count) { $line = [string]$out[-1] }
    } catch { $rc = 1; $line = '' } finally { $ErrorActionPreference = $prevEAP; $global:LASTEXITCODE = $prevExit }
    if ($rc -ne 0 -or -not $line) {
        Write-Host "[WARN] MOE_SERENA_IGNORE_SKIPPED: moe-serena-ignore.mjs gave no result (exit $rc); Serena keeps its own .gitignore walk" -ForegroundColor Yellow
    } elseif ($line.StartsWith('[OK] ', [StringComparison]::Ordinal)) {
        Write-Host $line -ForegroundColor Green
    } else {
        Write-Host $line
    }
}

# Add the Serena MCP server: LSP-based symbol navigation/editing pinned to THIS
# project, so agents get exact cross-file code intelligence (callers, defs,
# refactors) instead of relying on whole-file reads. Resolve the binary; skip
# silently if Serena isn't installed (install: uv tool install -p 3.13 serena-agent).
# Override the binary with $env:MOE_SERENA_PATH.
$serenaPath = $env:MOE_SERENA_PATH
if (-not $serenaPath) {
    $serenaCandidate = Join-Path $env:USERPROFILE ".local\bin\serena.exe"
    if (Test-Path -LiteralPath $serenaCandidate) {
        $serenaPath = $serenaCandidate
    } elseif (Get-Command serena -ErrorAction SilentlyContinue) {
        $serenaPath = (Get-Command serena).Source
    }
}

# Serena's project root is decoupled from the Moe project root: a multi-repo
# workspace root (no single language root, e.g. no root go.mod) yields near-empty
# symbol intelligence, so pin Serena at the actual code repo. Resolution order:
#   1) "serenaProject" in <project>/.moe-agent.json  (per-project, lives with the workspace)
#   2) $env:MOE_SERENA_PROJECT                        (ad-hoc / CI override)
#   3) the Moe project root                           (correct for single-repo projects)
$serenaProject = $projectPath.ToString()
$serenaProjectSource = "project root"
$serenaProjectCandidate = $null
$moeAgentConfig = Join-Path $projectPath ".moe-agent.json"
if (Test-Path -LiteralPath $moeAgentConfig) {
    try {
        $cfg = Get-Content -Raw -LiteralPath $moeAgentConfig -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.serenaProject) {
            $serenaProjectCandidate = $cfg.serenaProject
            $serenaProjectSource = ".moe-agent.json"
        }
    } catch {
        Write-Host "[WARN] Could not parse $moeAgentConfig; ignoring serenaProject override"
    }
}
if ((-not $serenaProjectCandidate) -and $env:MOE_SERENA_PROJECT) {
    $serenaProjectCandidate = $env:MOE_SERENA_PROJECT
    $serenaProjectSource = "MOE_SERENA_PROJECT"
}
if ($serenaProjectCandidate) {
    $serenaProjectResolved = Resolve-Path -LiteralPath $serenaProjectCandidate -ErrorAction SilentlyContinue
    if ($serenaProjectResolved) {
        $serenaProject = $serenaProjectResolved.ToString()
    } else {
        Write-Host "[WARN] Serena project '$serenaProjectCandidate' (from $serenaProjectSource) not found; using Moe project root"
        $serenaProjectSource = "project root (override not found)"
    }
}

if ($serenaPath -and (Test-Path -LiteralPath $serenaPath)) {
    $mcpConfigObj.mcpServers.serena = @{
        command = $serenaPath
        args = @(
            "start-mcp-server",
            "--context", "claude-code",
            "--project", $serenaProject,
            "--enable-web-dashboard", "false",
            "--enable-gui-log-window", "false"
        )
    }
    Write-Host "[OK] Serena MCP enabled for project: $serenaProject (source: $serenaProjectSource)"
    Invoke-MoeSerenaIgnoreOverride $serenaProject
} else {
    Write-Host "[INFO] Serena not found; skipping Serena MCP (install: uv tool install -p 3.13 serena-agent)"
}
# Use unique temp file to prevent collision when multiple agents run
# $PID is only available in PowerShell 7+; fall back for Windows PowerShell 5.1
$myPid = if ($PID) { $PID } else { [System.Diagnostics.Process]::GetCurrentProcess().Id }
$mcpConfigFile = Join-Path $env:TEMP "moe-mcp-config-$Role-$myPid.json"
$mcpConfigObj | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $mcpConfigFile -Encoding UTF8
# Grok's per-iteration prompt file (set in the grok launch branch, removed in
# the outer finally on every exit path) and the pre-launch values of the GROK_*
# env the branch overrides (restored in the same finally).
$script:GrokPromptFile = $null
$script:CopilotPromptFile = $null
$script:CopilotMcpFile = $null
$script:GrokEnvPrev = $null

# CLI exit guard (codex exec). On Windows every process codex starts inherits
# codex's stdout, whatever its own stdio is: codex spawns with bInheritHandles,
# and the handle it inherited is itself inheritable. A pipe ends when its last
# writer closes it, so a reader that waits for that end, as PowerShell does,
# waits for whatever codex left running, and post-flight waits with it. A shell
# held worker-fb3b93b9 for 22 minutes (2026-11-29) and a Gradle daemon held
# worker-a1cc53b6 until a human let it be stopped (2026-12-23). So the guard
# starts codex itself, in a job object, and reads its stdout from a pipe it can
# leave. Once codex has exited:
# - The pipe gets MoeCliExitGraceSec to end by itself: codex's MCP servers exit
#   at stdin EOF. A pipe that ends in time ends nothing.
# - Then the guard ends what is left in the job (MOE_CLI_ORPHANS_ENDED) and
#   gives it up to 30 s to be gone.
# - A process can leave the job, as all that Git Bash starts does. It may serve
#   others too (a Gradle daemon does), so it is left alone: the guard passes on
#   what the pipe holds, with all codex wrote, and stops reading
#   (MOE_CLI_PIPE_DETACHED).
# A guard that cannot arm leaves the launch to PowerShell. No
# KILL_ON_JOB_CLOSE: the tree outlives a wrapper that dies.
$script:MoeCliExitGraceSec = 10
$script:MoeCliExitGuardSource = @'
using System; using System.Collections.Generic; using System.ComponentModel; using System.Diagnostics; using System.IO;
using System.Runtime.InteropServices; using System.Text; using System.Threading;
public sealed class MoeCliExitGuard : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct SA { public int size; public IntPtr descriptor; public int inherit; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI {
        public int size; public string reserved, desktop, title; public int x,y,w,h,xc,yc,fill,flags;
        public short show, reservedSize; public IntPtr reservedPtr, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct Basic {
        public long processTime, jobTime; public uint flags; public UIntPtr min,max; public uint active;
        public UIntPtr affinity; public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits { public Basic basic; public ulong ro,wo,oo,rb,wb,ob; public UIntPtr pm,jm,peakp,peakj; }
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CreatePipe(out IntPtr r,out IntPtr w,ref SA a,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr h,uint mask,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool PeekNamedPipe(IntPtr h,IntPtr b,uint s,IntPtr got,out uint queued,IntPtr left);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool ReadFile(IntPtr h,byte[] b,uint s,out uint got,IntPtr o);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a,string n);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,ref Limits l,uint s);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr j,int c,IntPtr info,uint s,IntPtr length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr j,uint code);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref SI si,out PI pi);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr t);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr h,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h,out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h,uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    static void Require(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Close(ref IntPtr h) { if (h != IntPtr.Zero) CloseHandle(h); h = IntPtr.Zero; }
    IntPtr job, root, read, write; Stopwatch exited; long deadline;
    readonly StreamWriter helper; readonly byte[] buffer = new byte[65536]; readonly List<Process> ending = new List<Process>();
    public string Ended = ""; public bool Detached;
    public MoeCliExitGuard(StreamWriter helperInput, int graceMs) {
        helper = helperInput; deadline = graceMs;
        SA sa = new SA(); sa.size = Marshal.SizeOf(typeof(SA)); sa.inherit = 1;
        Limits limits = new Limits(); limits.basic.flags = 0x800; // BREAKAWAY_OK: a child that asks to leave the job still starts
        try {
            job = CreateJobObject(IntPtr.Zero, null); Require(job != IntPtr.Zero);
            Require(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Limits))));
            Require(CreatePipe(out read, out write, ref sa, (uint)buffer.Length));
            Require(SetHandleInformation(read, 1, 0)); // the CLI inherits the write end alone
        } catch { Release(); throw; } // the helper stays open for the launch PowerShell makes instead
    }
    // The CLI is in the job before it runs, so all it starts is too, unless it asks to leave.
    public void Start(string commandLine, string folder) {
        SI si = new SI(); si.size = Marshal.SizeOf(typeof(SI)); si.flags = 0x100; // USESTDHANDLES
        si.stdin = GetStdHandle(-10); si.stdout = write; si.stderr = GetStdHandle(-12); PI pi;
        Require(CreateProcess(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, 4, IntPtr.Zero, folder, ref si, out pi)); // SUSPENDED
        root = pi.process; Close(ref write); // our copy would keep the pipe open
        AssignProcessToJobObject(job, root); // refused: there is no leftover to end, and the pipe can still be left
        try { Require(ResumeThread(pi.thread) != 0xffffffff); } finally { CloseHandle(pi.thread); }
    }
    // Hands the helper what the pipe holds now and no more, so a writer that never stops cannot keep it here.
    bool Forward() {
        if (read == IntPtr.Zero) return false;
        uint queued, got;
        if (!PeekNamedPipe(read, IntPtr.Zero, 0, IntPtr.Zero, out queued, IntPtr.Zero)) {
            Require(Marshal.GetLastWin32Error() == 109); // BROKEN_PIPE: the last writer is gone
            Close(ref read); return false;
        }
        for (uint left = queued; left > 0; left -= got) {
            Require(ReadFile(read, buffer, Math.Min(left, (uint)buffer.Length), out got, IntPtr.Zero));
            helper.BaseStream.Write(buffer, 0, (int)got);
        }
        if (queued > 0) helper.BaseStream.Flush();
        return queued > 0;
    }
    // Runs the session for 200 ms and tells whether it is over. The caller loops in PowerShell, so Ctrl+C still works.
    public bool Pump() {
        for (Stopwatch slice = Stopwatch.StartNew(); slice.ElapsedMilliseconds < 200; ) {
            bool moved = Forward(); // a CLI's last bytes are in the pipe when it exits: the pass after that takes them
            if (exited == null) {
                uint wait = WaitForSingleObject(root, moved ? 0u : 20u); Require(wait != 0xffffffff);
                if (wait == 0) exited = Stopwatch.StartNew();
            }
            else if (read == IntPtr.Zero) return true;
            else if (exited.ElapsedMilliseconds < deadline) {
                // What the guard ended leaves the job at once, but holds the pipe until it is gone: seconds on a busy host.
                if (Ended != "" && ending.TrueForAll(p => p.WaitForExit(0))) deadline = Math.Min(deadline, exited.ElapsedMilliseconds + 500);
                if (!moved) Thread.Sleep(20);
            }
            else if (Ended == "" && (Ended = Members()) != "") { TerminateJobObject(job, 143); deadline = exited.ElapsedMilliseconds + 30000; }
            else { Detached = true; return true; }
        }
        return false;
    }
    public int ExitCode { get { uint code; Require(GetExitCodeProcess(root, out code)); return unchecked((int)code); } }
    // Up to five "name(pid)" of the job's live processes, for the wrapper's warning; "" when there are none. Opens them
    // all, to tell when they are gone.
    string Members() {
        const int max = 256; IntPtr list = Marshal.AllocHGlobal(8 + max * IntPtr.Size);
        try {
            if (!QueryInformationJobObject(job, 3, list, (uint)(8 + max * IntPtr.Size), IntPtr.Zero)) return "its leftover processes";
            int count = Marshal.ReadInt32(list), listed = Marshal.ReadInt32(list, 4); List<string> names = new List<string>();
            for (int i = 0; i < listed; i++) {
                int id = (int)Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size).ToInt64(); string name = "?";
                try {
                    Process member = Process.GetProcessById(id); name = member.ProcessName + ".exe";
                    if (member.Handle != IntPtr.Zero) ending.Add(member);
                } catch { } // it ended meanwhile
                if (i < 5) names.Add(name + "(" + id + ")");
            }
            return string.Join(", ", names.ToArray()) + (count > names.Count ? ", +" + (count - names.Count) + " more" : "");
        } finally { Marshal.FreeHGlobal(list); }
    }
    void Release() { Close(ref read); Close(ref write); Close(ref root); Close(ref job); }
    // A CLI whose exit was never seen belongs to a stopped or failed launch: end it, as PowerShell ends a stopped
    // pipeline's. The whole job, because the root of a shim's launch is the shim's host and not codex.
    public void Dispose() {
        if (root != IntPtr.Zero && exited == null) { TerminateJobObject(job, 143); TerminateProcess(root, 143); }
        Release(); helper.Close();
    }
}
'@

# Start-Process (PowerShell 5.1 and 7) joins -ArgumentList entries with single
# spaces and quotes none of them, so a path with a space reached node as several
# arguments. Quote every entry so the child's argv parser (the C runtime on
# Windows, .NET on Unix) splits the line back into the same entries.
function ConvertTo-MoeArgumentLine([string[]]$Arguments) {
    @($Arguments | ForEach-Object { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }) -join ' '
}

# Arms the guard for the launch Invoke-MoeGuardedCommand makes next; codex's
# stdout then goes to $HelperInput. Call it last before that launch: until codex
# starts, any other child would inherit the pipe too.
function Start-MoeCliExitGuard([System.IO.StreamWriter]$HelperInput) {
    $script:CliExitGuard = $null
    if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) { return }
    try {
        # What `& $Command` would run, as a file the guard can start.
        $script:CliExitGuardFile = $ExecutionContext.InvokeCommand.GetCommand($Command, 'All').Path
        if ($script:CliExitGuardFile -notmatch '\.(exe|com|cmd|bat|ps1)$') { throw "'$Command' is not a program or a script" }
        # Named after its source, like the gate's type: a hot reload with a changed definition compiles anew.
        $type = 'MoeCliExitGuard' + (Get-MoeSha256Hex ([Text.Encoding]::UTF8.GetBytes($script:MoeCliExitGuardSource))).Substring(0, 12)
        if (-not ($type -as [type])) { Add-Type -TypeDefinition $script:MoeCliExitGuardSource.Replace('MoeCliExitGuard', $type) -ErrorAction Stop }
        $script:CliExitGuard = New-Object -TypeName $type -ArgumentList @($HelperInput, ($script:MoeCliExitGraceSec * 1000))
    } catch {
        Write-Host "[WARN] The CLI exit guard is off for this launch ($($_.Exception.Message)): a process the CLI leaves running can hold the session open." -ForegroundColor Yellow
    }
}

# Does what `& $Command @Arguments` does, under the armed guard, and returns the exit code.
function Invoke-MoeCliExitGuard([string[]]$Arguments) {
    $cli = @($script:CliExitGuardFile) + $Arguments
    $dir = (Get-Location -PSProvider FileSystem).ProviderPath
    if ($script:CliExitGuardFile -like '*.ps1') {
        # A script (npm's codex.ps1) needs a host. -Command, not -File: -File waits for the end of a piped stdin.
        # A packaged pwsh (MSIX) starts its programs outside the job, so there codex's leftovers are only left.
        $quote = { "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($args[0]) + "'" }
        $call = @($cli | ForEach-Object { & $quote $_ }) -join ' '
        # Windows PowerShell 5.1 started in a folder whose path has [ or ] takes $PSHOME as its location.
        $enter = { Set-Location -LiteralPath $args[0] }
        $cli = @((Get-Process -Id $PID).Path, '-NoProfile', '-Command', "`$ErrorActionPreference='Stop'; & {$enter} $(& $quote $dir); & $call; exit `$LASTEXITCODE")
    }
    $script:CliExitGuard.Start((ConvertTo-MoeArgumentLine $cli), $dir)
    while (-not $script:CliExitGuard.Pump()) { }
    return $script:CliExitGuard.ExitCode
}

function Stop-MoeCliExitGuard([string]$Cli) {
    $guard = $script:CliExitGuard
    $script:CliExitGuard = $null
    if (-not $guard) { return }
    try { $guard.Dispose() } catch {} # -End must go on to wait for the helper
    if ($guard.Ended) { Write-Host "[WARN] MOE_CLI_ORPHANS_ENDED: $Cli exited, but processes it started still held its output open $($script:MoeCliExitGraceSec)s later: $($guard.Ended). Ended them so the session can finish." -ForegroundColor Yellow }
    if ($guard.Detached) { Write-Host "[WARN] MOE_CLI_PIPE_DETACHED: $Cli exited, but a process outside its job still holds its output open. Left it alone and stopped reading so the session can finish; all $Cli wrote was read." -ForegroundColor Yellow }
}
# End CLI exit guard.

# daemon.json is repository content: read at most 64 KiB + 1 byte so a huge or
# never-ending file cannot stall pre-flight; the callers' catch treats the throw
# like unparseable JSON. Same cap as moe-agent.sh's daemon_json_field.
# Convert-Path: a UNC project resolves provider-qualified, which [IO.File] rejects.
function Read-MoeDaemonJsonText([string]$Path) {
    $stream = [IO.File]::OpenRead((Convert-Path -LiteralPath $Path))
    try {
        $buffer = New-Object byte[] 65537
        $total = 0
        while ($total -lt $buffer.Length) {
            $read = $stream.Read($buffer, $total, $buffer.Length - $total)
            if ($read -le 0) { break }
            $total += $read
        }
        if ($total -gt 65536) { throw 'daemon.json is larger than 64 KiB' }
        return [Text.Encoding]::UTF8.GetString($buffer, 0, $total).TrimStart([char]0xFEFF)
    } finally { $stream.Dispose() }
}

# moe-proxy's comparableProjectPath rule: D:\x == D:/x == /mnt/d/x, drive and
# UNC paths case-insensitive, '.', '..' and trailing separators normalized.
# WSL shares strip host/distro, preserving POSIX tail case before /mnt mapping.
# String operations only, so Windows PowerShell 5.1 and pwsh on Linux agree.
# Twin: comparable() in moe-agent.sh's probe_daemon_health.
function Get-MoeComparableProjectPath([string]$Path) {
    $p = $Path.Trim()
    $windows = $p -match '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])'
    if ($windows) {
        $p = $p.Replace('\', '/')
        if ($p -cmatch '^//(?:[wW][sS][lL]\$|[wW][sS][lL]\.[lL][oO][cC][aA][lL][hH][oO][sS][tT])/[^/]+(/.*)?$') {
            $p = if ($Matches[1]) { $Matches[1] } else { '/' }
            $windows = $false
        }
    }
    # '..' never climbs past a drive or a UNC server/share.
    $root = if (-not $windows) { 0 } elseif ($p.StartsWith('//')) { 2 } else { 1 }
    $kept = New-Object System.Collections.Generic.List[string]
    foreach ($segment in $p.Split('/')) {
        if ($segment.Length -eq 0 -or $segment.Equals('.')) { continue }
        if (-not $segment.Equals('..')) { $kept.Add($segment) }
        elseif ($kept.Count -gt $root) { $kept.RemoveAt($kept.Count - 1) }
    }
    $joined = $kept -join '/'
    if ($windows) { return $(if ($root -eq 2) { "//$joined" } else { $joined }).ToLowerInvariant() }
    if ("/$joined" -cmatch '^/mnt/([A-Za-z])(?:/(.*))?$') {
        return $(if ($Matches[2]) { "$($Matches[1]):/$($Matches[2])" } else { "$($Matches[1]):" }).ToLowerInvariant()
    }
    return "/$joined"
}

# Which project the daemon at $ProbeHost:$Port serves, by its /health
# reply. Resolve a name once and dial its first IP (the guard refuses names).
# projectPath: 'same', 'foreign <served>' or 'unknown'. Once this project's
# daemon dies, another project's daemon can take its port (task-e7f4026a).
# Only a 200 or 503 reply naming another ABSOLUTE project is foreign; every
# failure is unknown, which keeps the old verdict. A raw HTTP/1.0 socket, like
# the JetBrains probe: one 3 s deadline covers connect, headers and body (a
# per-read timeout restarts on every trickled byte), no proxy, no redirect, and
# at most 64 KiB of body. Twin: probe_daemon_health in moe-agent.sh.
function Get-MoeDaemonIdentity($Port, [string]$ProjectPath, [string]$ProbeHost = '127.0.0.1') {
    $client = $null
    try {
        $deadline = [DateTime]::UtcNow.AddMilliseconds(3000)
        [Net.IPAddress]$address = $null
        $literal = $ProbeHost
        if ($literal.StartsWith('[') -and $literal.EndsWith(']')) { $literal = $literal.Substring(1, $literal.Length - 2) }
        if ($ProbeHost.ToLowerInvariant().Equals('localhost')) {
            $address = [Net.IPAddress]::Loopback
        } elseif (-not [Net.IPAddress]::TryParse($literal, [ref]$address)) {
            $lookup = [Net.Dns]::GetHostAddressesAsync($ProbeHost)
            $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
            if ($left -le 0) { return 'unknown' }
            $resolved = [Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($lookup), $left) -ge 0
            if (-not $resolved -or $lookup.Status -ne 'RanToCompletion') { return 'unknown' }
            if ($lookup.Result.Length -lt 1) { return 'unknown' }
            $address = $lookup.Result[0]
        }
        $client = New-Object Net.Sockets.TcpClient($address.AddressFamily)
        $client.SendTimeout = 3000
        $connect = $client.ConnectAsync($address, [int]$Port)
        # WaitAny, not Wait: a refused connect (the usual stale port) is an
        # answer, not an exception to log.
        $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
        if ($left -le 0) { return 'unknown' }
        $connected = [Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($connect), $left) -ge 0
        if (-not $connected -or $connect.Status -ne 'RanToCompletion') { return 'unknown' }
        $stream = $client.GetStream()
        $hostText = if ($address.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetworkV6) { "[$address]" } else { $address.ToString() }
        $request = [Text.Encoding]::ASCII.GetBytes("GET /health HTTP/1.0`r`nHost: ${hostText}:$([int]$Port)`r`nConnection: close`r`n`r`n")
        $stream.Write($request, 0, $request.Length)
        # 64 KiB of body plus 8 KiB of status line and headers; one byte more is oversize.
        $buffer = New-Object byte[] 73729
        $total = 0
        while ($total -lt $buffer.Length) {
            $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
            if ($left -le 0) { return 'unknown' }
            $client.ReceiveTimeout = $left
            $read = $stream.Read($buffer, $total, $buffer.Length - $total)
            if ($read -le 0) { break }
            $total += $read
        }
        # ISO-8859-1 maps byte n to char n, so a header offset is a byte offset.
        $head = [Text.Encoding]::GetEncoding(28591).GetString($buffer, 0, $total)
        $split = $head.IndexOf("`r`n`r`n")
        if ($total -ge $buffer.Length -or $split -lt 0 -or $total - $split - 4 -gt 65536) { return 'unknown' }
        if ($head -notmatch '^HTTP/1\.[01] (200|503)[ \r]') { return 'unknown' }
        $health = [Text.Encoding]::UTF8.GetString($buffer, $split + 4, $total - $split - 4) | ConvertFrom-Json
        $served = $health.projectPath
        # Resolve-Path makes a UNC project provider-qualified.
        $ProjectPath = $ProjectPath -replace '^Microsoft\.PowerShell\.Core\\FileSystem::', ''
        $absolute = '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]|/)'
        if ($served -isnot [string] -or $served -notmatch $absolute -or $ProjectPath -notmatch $absolute) { return 'unknown' }
        # -eq and -ceq are culture-aware: distinct Unicode directory names can compare equal.
        if ([string]::Equals((Get-MoeComparableProjectPath $served), (Get-MoeComparableProjectPath $ProjectPath), [StringComparison]::Ordinal)) { return 'same' }
        $shown = $served -replace '[\x00-\x1f\x7f]', '?'
        if ($shown.Length -gt 300) { $shown = $shown.Substring(0, 300) + '...' }
        return "foreign $shown"
    } catch {
        return 'unknown'
    } finally {
        if ($client) { $client.Close() }
    }
}

if (-not $NoStartDaemon) {
    $daemonInfoPath = Join-Path $moeDir "daemon.json"
    $running = $false
    if (Test-Path -LiteralPath $daemonInfoPath) {
        try {
            $info = Read-MoeDaemonJsonText $daemonInfoPath | ConvertFrom-Json
            $proc = Get-Process -Id $info.pid -ErrorAction SilentlyContinue
            if ($proc) {
                # A live PID proves a process, not which project it serves.
                # exit, not throw: the catch below would start a daemon instead.
                $probeHost = if ($env:MOE_DAEMON_HOST) { $env:MOE_DAEMON_HOST } else { '127.0.0.1' }
                $identity = Get-MoeDaemonIdentity $info.port $projectPath $probeHost
                if ($identity.StartsWith('foreign ')) {
                    Write-Host "[ERROR] MOE_DAEMON_FOREIGN_PROJECT: the daemon at ${probeHost}:$($info.port) serves $($identity.Substring(8)), not this project ($projectPath)." -ForegroundColor Red
                    Write-Host "$daemonInfoPath is stale: this project's daemon is not running. Start it (the IDE's Restart Daemon, or moe-daemon start --project $projectPath); it takes the next free port."
                    Write-Host "Refusing to register, claim or bridge to another project's daemon."
                    exit 1
                }
                $running = $true
            }
        } catch {
            $running = $false
        }
    }

    if (-not $running) {
        $daemonScript = $env:MOE_DAEMON_PATH
        if ($daemonScript) { $daemonScript = $daemonScript.Trim('"') }
        if (-not $daemonScript) {
            if ($script:MoeRuntimeProtected) { Stop-MoeProtectedRuntime 'MOE_DAEMON_PATH' }
            $root = Resolve-Path -LiteralPath (Join-Path $script:MoeScriptRoot "..")
            $daemonScript = Join-Path $root "packages\\moe-daemon\\dist\\index.js"
        }
        if (-not (Test-Path -LiteralPath $daemonScript)) {
            if ($script:MoeRuntimeProtected) { Stop-MoeProtectedRuntime 'MOE_DAEMON_PATH' }
            # Fall back to global install config
            $globalInstall = Get-MoeInstallPath
            if ($globalInstall) {
                $daemonScript = Join-Path $globalInstall "packages\\moe-daemon\\dist\\index.js"
            }
        }
        if (-not (Test-Path -LiteralPath $daemonScript)) {
            Write-Error "Moe daemon script not found: $daemonScript"
            exit 1
        }
        Write-Host "Starting Moe daemon for $projectPath..."
        # Start-Process quotes nothing, so pass one pre-quoted command line:
        # paths containing spaces or quotes then reach node as single arguments.
        # PS 5.1 resolves the inherited current location as a wildcard.
        Start-Process -FilePath $(if ($script:MoeNode) { $script:MoeNode } else { 'node' }) -ArgumentList (ConvertTo-MoeArgumentLine @("$daemonScript", "start", "--project", "$projectPath")) -WindowStyle Hidden -WorkingDirectory ([System.Management.Automation.WildcardPattern]::Escape((Get-Location -PSProvider FileSystem).ProviderPath))

        # Wait for daemon to be ready (poll for up to 10 seconds)
        $maxWait = 10
        $waited = 0
        while ($waited -lt $maxWait) {
            Start-Sleep -Seconds 1
            $waited++

            if (Test-Path -LiteralPath $daemonInfoPath) {
                try {
                    $newInfo = Read-MoeDaemonJsonText $daemonInfoPath | ConvertFrom-Json
                    $proc = Get-Process -Id $newInfo.pid -ErrorAction SilentlyContinue
                    if ($proc) {
                        Write-Host "Daemon started (waited ${waited}s)"
                        break
                    }
                } catch {
                    # Continue waiting
                }
            }
            Write-Host "Waiting for daemon... (${waited}/${maxWait}s)"
        }

        if ($waited -ge $maxWait) {
            Write-Error "Daemon failed to start within ${maxWait}s"
            exit 1
        }
    }
}

$statusMap = @{
    architect = @("PLANNING")
    worker    = @("WORKING")
    qa        = @("REVIEW")
    # Governor doesn't claim tasks via statuses — see enter_governance branch
    # in the preflight section. Empty array keeps the $claimJson serializer
    # well-defined for the fallback/legacy code paths.
    governor  = @()
    excellence = @()
}
$statuses = $statusMap[$Role]

Write-Host "Role: $Role"
Write-Host "Project: $projectPath"
Write-Host "WorkerId: $WorkerId"
Write-Host "AutoClaim: $AutoClaim"
$claimJson = ConvertTo-Json @{ statuses = $statuses; workerId = $WorkerId } -Compress
if (-not $AutoClaim -and $Role -notin 'governor', 'excellence') {
    Write-Host ("Suggested first call: moe.claim_next_task " + $claimJson)
}
Write-Host ""

# Plugin/install root is always the parent of the scripts/ folder
$pluginRoot = Resolve-Path -LiteralPath (Join-Path $script:MoeScriptRoot "..") -ErrorAction SilentlyContinue

# Load role-specific instructions (.moe/roles/ with fallback to plugin docs/roles/).
# Re-resolved and re-read every loop iteration: the daemon upgrades .moe/roles/
# in place (sha-marker convention) while this wrapper runs, and a respawned
# agent must pick up the latest guidance. Unchanged file -> identical bytes ->
# the prompt-cache prefix stays stable.
function Get-RoleDoc {
    $paths = @(Join-Path $moeDir "roles\$Role.md")
    if ($pluginRoot) { $paths += Join-Path $pluginRoot "docs\roles\$Role.md" }
    foreach ($p in $paths) {
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }
        # Windows PowerShell 5.1 defaults to ANSI for the daemon's BOM-less UTF-8.
        $guide = Get-Content -Raw -Encoding UTF8 -LiteralPath $p -ErrorAction Stop
        if (-not [string]::IsNullOrWhiteSpace($guide)) { return $guide }
    }
    throw "Missing or blank role guide for $Role. Checked $($paths -join ', ')."
}
$roleDoc = Get-RoleDoc
Write-Host "Loaded role guide for $Role"

# Agent context is no longer auto-injected; role doc + CLAUDE.md cover the same
# ground without duplication. Per-task context comes from <claimed_task_context>.

# Read approval mode from project.json
$approvalMode = ""
$projConfig = $null
$projectJsonPath = Join-Path $moeDir "project.json"
if (Test-Path -LiteralPath $projectJsonPath) {
    try {
        $projConfig = Get-Content -Raw -LiteralPath $projectJsonPath | ConvertFrom-Json
        if ($projConfig.settings.approvalMode) {
            $approvalMode = $projConfig.settings.approvalMode
            Write-Host "Approval mode: $approvalMode"
        }
    } catch {
        Write-Host "WARNING: Could not parse project.json" -ForegroundColor Yellow
    }
}

# Read enableAgentTeams from project.json. Subagents are now on by default for
# every Moe role (architect/worker/qa) so explicit `false` is the only way to
# opt out. Was previously opt-in for workers only.
$enableAgentTeams = $true
if ($projConfig -and $projConfig.settings.PSObject.Properties['enableAgentTeams'] -and $projConfig.settings.enableAgentTeams -eq $false) {
    $enableAgentTeams = $false
    Write-Host "Agent Teams: disabled (project.json opt-out)"
} else {
    Write-Host "Agent Teams: enabled"
}

# Resolve the Claude model for this role.
# Precedence: -Model flag → .moe/project.json settings.models.<role> → per-role default.
# Every role defaults to Opus 5.6, launched
# with --effort xhigh below (MOE_CLAUDE_DEFAULT_EFFORT) unless the claimed task
# carries a launch tier. Override per role via project.json settings.models.{role}.
$defaultModels = @{
    architect = "claude-opus-5-6"
    worker    = "claude-opus-5-6"
    qa        = "claude-opus-5-6"
    governor  = "claude-opus-5-6"
    excellence = "claude-opus-5-6"
}
$resolvedModel = ""
if (-not [string]::IsNullOrWhiteSpace($Model)) {
    $resolvedModel = $Model
} elseif ($projConfig -and $projConfig.settings -and $projConfig.settings.models) {
    $configured = $projConfig.settings.models.$Role
    if ($configured) { $resolvedModel = [string]$configured }
}
# The operator-pinned model (flag or settings.models.<role>); a task's launch tier never overrides it.
$explicitModel = $resolvedModel
if ([string]::IsNullOrWhiteSpace($resolvedModel)) {
    $resolvedModel = $defaultModels[$Role]
}


# Load known issues if present
$knownIssues = ""
$knownIssuesPath = Join-Path $moeDir "KNOWN_ISSUES.md"
if (Test-Path -LiteralPath $knownIssuesPath) {
    $knownIssues = Get-Content -Raw -LiteralPath $knownIssuesPath
    Write-Host "Loaded known issues from $knownIssuesPath"
}

# Skill discovery: the daemon surfaces phase-recommended skills via
# nextAction.recommendedSkill on every MCP response. Skills live on disk under
# .moe/skills/; the agent loads them via its host's Skill tool when relevant.

# Mirror .moe/agents/<name>.md to .claude/agents/<name>.md so Claude Code's
# subagent loader discovers them. Idempotent: only writes if the destination
# is missing or matches a previous Moe-generated copy (sha marker preserved).
# Skip entirely when agent teams are disabled.
if ($enableAgentTeams) {
    $moeAgentsDir = Join-Path $moeDir "agents"
    if (Test-Path -LiteralPath $moeAgentsDir) {
        $claudeAgentsDir = Join-Path $projectPath ".claude\agents"
        if (-not (Test-Path -LiteralPath $claudeAgentsDir)) {
            New-Item -ItemType Directory -Force -Path $claudeAgentsDir | Out-Null
        }
        $mirrored = 0
        $skipped  = 0
        Get-ChildItem -LiteralPath $moeAgentsDir -File -Filter "*.md" -ErrorAction SilentlyContinue | ForEach-Object {
            $src  = $_.FullName
            $dest = Join-Path $claudeAgentsDir $_.Name
            if (Test-Path -LiteralPath $dest) {
                # Preserve user customizations; only overwrite if dest is a stale Moe-mirrored copy
                # (best-effort heuristic: same first 4KB → assumed Moe-mirrored). Skip for now.
                $skipped++
                return
            }
            # Like moe-agent.sh: a failed copy whose destination now exists lost
            # to another seat. Any other failure rethrows, unchanged.
            try {
                Copy-Item -LiteralPath $src -Destination $dest -Force
            } catch {
                if (-not (Test-Path -LiteralPath $dest)) { throw }
                $skipped++
                return
            }
            $mirrored++
        }
        if ($mirrored -gt 0 -or $skipped -gt 0) {
            Write-Host "Subagents: mirrored $mirrored, kept $skipped existing (.moe/agents/ -> .claude/agents/)"
        }
    }
}

# Normalize Command + CommandArgs (allow custom command strings with args)
$resolvedCommand = Resolve-CommandParts -Cmd $Command -CmdArgs $CommandArgs
$Command = $resolvedCommand.Command
$CommandArgs = $resolvedCommand.CommandArgs
# A protected CLI path is never re-split (a space in it is not an argument).
if ($script:MoeProtectedCli) { $Command = $script:MoeProtectedCli; $CommandArgs = @() }

# Detect CLI type from command name
$cliType = "claude"
$cmdForDetect = $Command
if ($cmdForDetect) {
    $cmdForDetect = $cmdForDetect.Trim().Trim('"').Trim("'")
}
$cmdBase = [System.IO.Path]::GetFileNameWithoutExtension($cmdForDetect)
if ($cmdBase -eq "codex") { $cliType = "codex" }
elseif ($cmdBase -eq "gemini" -or $cmdBase -eq "agy") { $cliType = "gemini" }
elseif ($cmdBase -eq "grok") { $cliType = "grok" }
elseif ($cmdBase -eq "copilot") { $cliType = "copilot" }
if ($cliType -eq 'claude' -and -not $Model -and $explicitModel -match '^(gpt-|codex-)') {
    $explicitModel = ''
    $resolvedModel = $defaultModels[$Role]
}
if ($cliType -eq 'codex') {
    # Legacy role pins often name a Claude model. Never send those to Codex.
    if (-not $Model -and $explicitModel -match '^(claude-|opus$|sonnet$|haiku$|fable$)') { $explicitModel = '' }
    if ($env:MOE_CODEX_REASONING_EFFORT -and $env:MOE_CODEX_REASONING_EFFORT -cnotin @('low','medium','high','xhigh','max','ultra','persistent')) {
        throw 'Invalid MOE_CODEX_REASONING_EFFORT. Use low, medium, high, xhigh, max, ultra or persistent.'
    }
} elseif ($cliType -eq 'claude' -and $resolvedModel) { Write-Host "Model: $resolvedModel" }
# The seat's worker.type: moe-proxy forwards it on claim_next_task/join_team.
# Replaces an inherited value (the in-process hot reload keeps env).
$env:MOE_WORKER_TYPE = $cliType.ToUpperInvariant()

# Shared policy applies to every project, before a task is claimed or a model is called.
$promptCacheHelper = Join-Path $script:MoeScriptRoot 'prompt-cache.mjs'
function Start-MoeUsageReceipt([string]$Provider, [string]$LaunchMode) {
    $env:MOE_USAGE_RECEIPT_FILE = $null
    $env:MOE_USAGE_CONTEXT_JSON = $null
    $script:MoeUsageReceiptFile = $null
    $script:MoeUsageContextJson = $null
    if ($env:MOE_USAGE_REPORTING -eq 'off' -or $Provider -notin @('claude', 'codex')) { return }
    $savedExitCode = $global:LASTEXITCODE
    try {
        $requestedModel = if ($Provider -eq 'claude') { if ($iterModel) { $iterModel } else { $resolvedModel } } elseif ($iterCodexModel) { $iterCodexModel } else { $null }
        $requestedEffort = if ($Provider -eq 'claude') { if ($iterEffort) { $iterEffort } else { 'max' } } elseif ($iterCodexEffort) { $iterCodexEffort } elseif ($env:MOE_CODEX_REASONING_EFFORT) { $env:MOE_CODEX_REASONING_EFFORT } else { 'xhigh' }
        $env:MOE_USAGE_CONTEXT_JSON = @{ taskId=$preflightTaskId; workerId=$WorkerId; role=$Role
            attemptId=$script:MoeAttemptId; requestedModel=$requestedModel; requestedEffort=$requestedEffort
            launchMode=$LaunchMode } | ConvertTo-Json -Compress
        $sessionHelper = Join-Path (Split-Path -Parent $promptCacheHelper) 'usage-session.mjs'
        $prepared = (& node $sessionHelper "$projectPath" 2>$null | Out-String).Trim()
        if (-not $prepared) { throw 'unavailable' }
        $usageSession = $prepared | ConvertFrom-Json -ErrorAction Stop
        if (-not $usageSession.file -or -not $usageSession.context.launchId) { throw 'invalid' }
        $script:MoeUsageReceiptFile = [string]$usageSession.file
        $script:MoeUsageContextJson = $usageSession.context | ConvertTo-Json -Compress
        # Pending survives a crash or interactive session with no usage stream;
        # a later reported/missing receipt supersedes only this pending marker.
        Invoke-MoeUsageHelper { & node $promptCacheHelper usage-start $Provider | Out-Null }
    } catch {
        $script:MoeUsageReceiptFile = $null
        $script:MoeUsageContextJson = $null
        Write-Warning 'MOE_USAGE_REPORT_UNAVAILABLE'
    } finally {
        $env:MOE_USAGE_RECEIPT_FILE = $null
        $env:MOE_USAGE_CONTEXT_JSON = $null
        $global:LASTEXITCODE = $savedExitCode
    }
}

# The launch's receipt path and context live in script scope and reach $env:
# only for one wrapper usage helper call: a native process copies the
# environment when it starts, so the agent CLI, the heartbeat job and every
# later child (the post-flight quality gate included) never inherit them.
# task-03418dc2 found fixture usage from processes a CLI started in 48 live
# receipts. sh twin: the MOE_USAGE_* prefixes on its usage helper calls.
function Invoke-MoeUsageHelper([scriptblock]$Call) {
    try {
        $env:MOE_USAGE_RECEIPT_FILE = $script:MoeUsageReceiptFile
        $env:MOE_USAGE_CONTEXT_JSON = $script:MoeUsageContextJson
        & $Call
    } finally {
        $env:MOE_USAGE_RECEIPT_FILE = $null
        $env:MOE_USAGE_CONTEXT_JSON = $null
    }
}
# End usage receipt helpers.
if ($cliType -in @('claude', 'codex')) {
    & node $promptCacheHelper check $cliType "$projectPath" @CommandArgs
    if ($LASTEXITCODE -ne 0) { exit 1 }
    # Native stream filters must not turn Unicode task/tool text into '?' on PS 5.1.
    $global:OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = $global:OutputEncoding
}
# Codex is interactive (TUI) by default only for governors. The TUI stays
# open and disables polling. Run each task in a fresh process, including
# plans, unless the operator explicitly requests -Interactive.
if ($cliType -eq 'codex' -and $Role -ne 'governor' -and
    -not ($PSBoundParameters.ContainsKey('Interactive') -and $Interactive)) {
    $CodexExec = $true
}
$codexInteractive = ($cliType -eq "codex") -and (-not $CodexExec)
# Gemini is interactive by default, but -GeminiExec enables non-interactive headless mode
$geminiInteractive = ($cliType -eq "gemini") -and (-not $GeminiExec)
# Claude defaults to --print (one-shot stream); -Interactive flips it to TUI.
$claudeInteractive = ($cliType -eq "claude") -and $Interactive
# Grok follows claude's role polarity, not gemini's always-interactive
# default: $Interactive is already resolved above (architect/governor/excellence true,
# worker/qa false, an explicit switch wins), and -GrokExec forces headless.
$grokInteractive = ($cliType -eq "grok") -and $Interactive -and (-not $GrokExec)
$copilotInteractive = ($cliType -eq "copilot") -and $Interactive

# For codex: write project-scoped .codex/config.toml instead of global registration
# (-Root: the control or the task worktree; MOE_PROJECT_PATH stays the control)
function Write-MoeCodexConfig {
    param([string]$Root, [string]$SerenaProject)
    Write-Host "Writing project-scoped Codex MCP config..."
    $codexConfigDir = Join-Path $Root ".codex"
    $codexConfigFile = Join-Path $codexConfigDir "config.toml"
    try {
        if (-not (Test-Path -LiteralPath $codexConfigDir)) {
            New-Item -ItemType Directory -Force -Path $codexConfigDir | Out-Null
        }

        # Build top-level config (role instructions + model instructions)
        $proxyScriptForToml = $proxyScript.ToString().Replace('\', '/')
        $nodeForToml = if ($script:MoeNode) { $script:MoeNode.Replace('\', '/') } else { 'node' }
        $projectPathForToml = $projectPath.ToString().Replace('\', '/')
        $codexReasoningEffort = if ($env:MOE_CODEX_REASONING_EFFORT) { $env:MOE_CODEX_REASONING_EFFORT } else { "xhigh" }
        $topLevelConfig = @"
model_instructions_file = "agent-instructions.md"
model_reasoning_effort = "$codexReasoningEffort"
developer_instructions = """`nYou are an agent in the Moe AI Workforce system. Your role is supplied in the private model instructions. You MUST use Moe MCP tools (moe.*) for ALL task operations. Follow the Moe workflow strictly. Never edit .moe/ files directly unless the project's CLAUDE.md or AGENTS.md explicitly permits that path.`n"""
"@

        # Build the moe MCP server TOML block. Codex's default MCP startup
        # timeout is 30s, which the proxy can exceed while it waits for a
        # supervised daemon (re)start to rewrite daemon.json.
        $codexMcpStartupTimeout = 120
        if ($env:MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC -match '^\d+$') {
            $codexMcpStartupTimeout = [int]$env:MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC
        }
        # Persist a daemon host override so the spawned proxy dials the right
        # address even if codex doesn't forward the wrapper's environment.
        $moeDaemonHostLine = if ($env:MOE_DAEMON_HOST) { "`nMOE_DAEMON_HOST = `"$($env:MOE_DAEMON_HOST)`"" } else { "" }
        # default_tools_approval_mode: codex 0.148+ refuses every MCP tool it deems
        # approval-worthy (no readOnlyHint annotation -- every moe.* tool) whenever
        # approval_policy = never meets a sandbox ("MCP tool call requires approval,
        # but approval policy is never"). `approve` pre-approves the server's tools
        # (enum auto | prompt | writes | approve, codex 0.147+; older versions ignore
        # the key), so headless seats can call start_step under any MOE_CODEX_SANDBOX
        # and TUI seats never see a prompt. Written on the serena server too.
        # Cover Moe's 600s blocking polls and the proxy's 660s response budget.
        $moeTomlBlock = @"

[mcp_servers.moe]
command = "$nodeForToml"
args = ["$proxyScriptForToml"]
startup_timeout_sec = $codexMcpStartupTimeout
default_tools_approval_mode = "approve"
tool_timeout_sec = 720

[mcp_servers.moe.env]
MOE_PROJECT_PATH = "$projectPathForToml"$moeDaemonHostLine
"@

        # Build the serena MCP server TOML block (LSP code intelligence + memory,
        # pinned to this project). Empty when Serena isn't installed. Path is
        # forward-slashed so TOML doesn't treat Windows backslashes as escapes.
        $serenaTomlBlock = ""
        if ($serenaPath -and (Test-Path -LiteralPath $serenaPath)) {
            $serenaPathForToml = $serenaPath.ToString().Replace('\', '/')
            $serenaProjectForToml = $serenaProject.Replace('\', '/')
            $serenaTomlBlock = @"

[mcp_servers.serena]
command = "$serenaPathForToml"
args = ["start-mcp-server", "--context", "codex", "--project", "$serenaProjectForToml", "--enable-web-dashboard", "false", "--enable-gui-log-window", "false"]
default_tools_approval_mode = "approve"
"@
        }

        if (Test-Path -LiteralPath $codexConfigFile) {
            # Merge: remove existing moe MCP sections and moe-managed top-level keys
            $rawContent = Get-Content -LiteralPath $codexConfigFile -Raw

            # Remove old model_instructions_file / model_reasoning_effort lines
            $rawContent = $rawContent -replace '(?m)^model_instructions_file\s*=.*\r?\n?', ''
            $rawContent = $rawContent -replace '(?m)^model_reasoning_effort\s*=.*\r?\n?', ''

            # Remove old developer_instructions (triple-quoted multi-line)
            $rawContent = $rawContent -replace '(?s)(?m)^developer_instructions\s*=\s*""".*?"""\s*\r?\n?', ''
            # Remove old developer_instructions (single-line)
            $rawContent = $rawContent -replace '(?m)^developer_instructions\s*=\s*"[^"]*"\s*\r?\n?', ''

            # Filter out the sections this writer owns and re-emits: [mcp_servers.moe],
            # [mcp_servers.moe.env], [mcp_servers.serena]. Serena SUBtables (e.g.
            # [mcp_servers.serena.tools.*], user-authored per-tool config) are kept
            # while Serena is installed, but must be stripped when it is not: an
            # orphaned [mcp_servers.serena.*] with no parent transport makes codex
            # reject the whole config ("invalid transport in mcp_servers.serena").
            $serenaInstalled = -not [string]::IsNullOrEmpty($serenaTomlBlock)
            $lines = $rawContent -split '\r?\n'
            $cleaned = @()
            $skip = $false
            foreach ($line in $lines) {
                $stripped = $line.Trim()
                if ($stripped.StartsWith('[')) {
                    $skip = ($stripped -match '^\[mcp_servers\.moe(\]|\.env\])') -or
                            ($stripped -match '^\[mcp_servers\.serena\]') -or
                            ((-not $serenaInstalled) -and $stripped -match '^\[mcp_servers\.serena\.')
                }
                if (-not $skip) {
                    $cleaned += $line
                }
            }
            $cleanedText = ($cleaned -join "`n")
            # Ensure agent-instructions.md is in project_doc_fallback_filenames
            if ($cleanedText -match 'project_doc_fallback_filenames' -and $cleanedText -notmatch 'agent-instructions\.md') {
                $cleanedText = $cleanedText -replace '(project_doc_fallback_filenames\s*=\s*\[.*?)"CLAUDE\.md"(.*?\])', '$1"CLAUDE.md", ".codex/agent-instructions.md"$2'
            }
            $cleanedText = $cleanedText.TrimEnd()

            # Safety: if merge produced empty content, fall back to fresh config header
            if ([string]::IsNullOrWhiteSpace($cleanedText)) {
                $cleanedText = "# Codex project config (auto-generated by moe-agent)`nproject_doc_fallback_filenames = [""CLAUDE.md"", "".codex/agent-instructions.md""]"
            }

            # Insert top-level keys BEFORE the first [section] header to keep them at TOML root level
            $splitLines = $cleanedText -split '\r?\n'
            $firstSectionLineIdx = -1
            for ($i = 0; $i -lt $splitLines.Count; $i++) {
                if ($splitLines[$i] -match '^\[') {
                    $firstSectionLineIdx = $i
                    break
                }
            }
            if ($firstSectionLineIdx -gt 0) {
                $beforeSections = ($splitLines[0..($firstSectionLineIdx - 1)] -join "`n").TrimEnd()
                $afterSections = ($splitLines[$firstSectionLineIdx..($splitLines.Count - 1)] -join "`n").TrimEnd()
                ($beforeSections + "`n" + $topLevelConfig + "`n`n" + $afterSections + $moeTomlBlock + $serenaTomlBlock + "`n") | Set-Content -LiteralPath $codexConfigFile -Encoding UTF8 -NoNewline
            } elseif ($firstSectionLineIdx -eq 0) {
                # Section header is the very first line - prepend top-level config
                ($topLevelConfig + "`n`n" + $cleanedText.TrimEnd() + $moeTomlBlock + $serenaTomlBlock + "`n") | Set-Content -LiteralPath $codexConfigFile -Encoding UTF8 -NoNewline
            } else {
                # No section headers at all - just append
                ($cleanedText + "`n" + $topLevelConfig + $moeTomlBlock + $serenaTomlBlock + "`n") | Set-Content -LiteralPath $codexConfigFile -Encoding UTF8 -NoNewline
            }
        } else {
            # Create new config with project_doc_fallback_filenames
            $newContent = @"
# Codex project config (auto-generated by moe-agent)
project_doc_fallback_filenames = ["CLAUDE.md", ".codex/agent-instructions.md"]
$topLevelConfig
$moeTomlBlock
$serenaTomlBlock
"@
            $newContent | Set-Content -LiteralPath $codexConfigFile -Encoding UTF8
        }
        Write-Host "Codex MCP config written to: $codexConfigFile"
    } catch {
        Write-Error "Failed to write Codex MCP config: $_"
        throw
    }
}
function Write-MoeGeminiConfig {
    param([string]$Root, [string]$SerenaProject)
    # For gemini: write project-scoped .gemini/settings.json with MCP config
    Write-Host "Writing project-scoped Gemini MCP config..."
    $geminiConfigDir = Join-Path $Root ".gemini"
    $geminiConfigFile = Join-Path $geminiConfigDir "settings.json"
    # Recursively convert a PSCustomObject graph (as produced by ConvertFrom-Json
    # WITHOUT -AsHashtable on Windows PowerShell 5.1, where -AsHashtable does not
    # exist) into nested hashtables, so the merge below — which relies on
    # .ContainsKey()/index assignment — behaves identically to -AsHashtable on
    # PowerShell 6+.
    function ConvertTo-MoeHashtable {
        param($InputObject)
        if ($null -eq $InputObject) { return $null }
        if ($InputObject -is [System.Collections.IDictionary]) {
            $ht = @{}
            foreach ($key in $InputObject.Keys) {
                $ht[$key] = ConvertTo-MoeHashtable $InputObject[$key]
            }
            return $ht
        }
        if ($InputObject -is [System.Management.Automation.PSCustomObject]) {
            $ht = @{}
            foreach ($prop in $InputObject.PSObject.Properties) {
                $ht[$prop.Name] = ConvertTo-MoeHashtable $prop.Value
            }
            return $ht
        }
        if ($InputObject -is [System.Collections.IEnumerable] -and $InputObject -isnot [string]) {
            $list = @()
            foreach ($item in $InputObject) {
                $list += ,(ConvertTo-MoeHashtable $item)
            }
            return ,$list
        }
        return $InputObject
    }
    try {
        if (-not (Test-Path -LiteralPath $geminiConfigDir)) {
            New-Item -ItemType Directory -Force -Path $geminiConfigDir | Out-Null
        }

        # Build the moe MCP server entry
        $moeEntry = @{
            command = $(if ($script:MoeNode) { $script:MoeNode } else { 'node' })
            args = @($proxyScript)
            env = @{
                MOE_PROJECT_PATH = $projectPath.ToString()
            }
        }

        # Merge with existing settings.json if present. -AsHashtable is PowerShell
        # 6+ only; on Windows PowerShell 5.1 it throws, so parse to a PSCustomObject
        # and convert recursively. NEVER fall back to @{} on a NON-EMPTY source file:
        # that would silently clobber the user's existing Gemini config. On a parse
        # failure of a non-empty file we preserve the file untouched and skip the
        # merge instead.
        $geminiConfig = @{}
        $geminiParseFailed = $false
        if (Test-Path -LiteralPath $geminiConfigFile) {
            $geminiRaw = Get-Content -Raw -LiteralPath $geminiConfigFile
            if (-not [string]::IsNullOrWhiteSpace($geminiRaw)) {
                try {
                    if ($PSVersionTable.PSVersion.Major -ge 6) {
                        $geminiConfig = $geminiRaw | ConvertFrom-Json -AsHashtable
                    } else {
                        $geminiConfig = ConvertTo-MoeHashtable ($geminiRaw | ConvertFrom-Json)
                    }
                    if ($geminiConfig -isnot [System.Collections.IDictionary]) {
                        # Top-level JSON wasn't an object (array/scalar) — don't clobber.
                        $geminiParseFailed = $true
                    }
                } catch {
                    $geminiParseFailed = $true
                }
            }
        }

        if ($geminiParseFailed) {
            Write-Host "WARNING: $geminiConfigFile is not a valid JSON object; leaving it untouched and skipping the Gemini MCP config merge to avoid clobbering it." -ForegroundColor Yellow
        } else {
            if (-not $geminiConfig.ContainsKey('mcpServers')) {
                $geminiConfig['mcpServers'] = @{}
            }
            $geminiConfig['mcpServers']['moe'] = $moeEntry

            # Serena MCP (LSP code intelligence + memory), pinned to this project.
            # Set/refresh when installed; drop a stale entry when it isn't. The JSON
            # serializer escapes the native Windows path, so no manual escaping here.
            if ($serenaPath -and (Test-Path -LiteralPath $serenaPath)) {
                $geminiConfig['mcpServers']['serena'] = @{
                    command = $serenaPath
                    args = @(
                        "start-mcp-server",
                        "--context", "agent",
                        "--project", $serenaProject,
                        "--enable-web-dashboard", "false",
                        "--enable-gui-log-window", "false"
                    )
                }
            } elseif ($geminiConfig['mcpServers'].ContainsKey('serena')) {
                $geminiConfig['mcpServers'].Remove('serena')
            }

            $jsonText = $geminiConfig | ConvertTo-Json -Depth 5
            [System.IO.File]::WriteAllText($geminiConfigFile, $jsonText, [System.Text.UTF8Encoding]::new($false))
            Write-Host "Gemini MCP config written to: $geminiConfigFile"
        }
    } catch {
        Write-Error "Failed to write Gemini MCP config: $_"
        throw
    }
}
function Write-MoeGrokConfig {
    param([string]$Root, [string]$SerenaProject)
    # For grok: write project-scoped .grok/config.toml - the same
    # [mcp_servers.<name>] TOML shape as codex, with two load-bearing
    # differences: (1) a grok PROJECT config may only carry [mcp_servers.*],
    # [plugins], [permission] and [mcp] tables, so NO top-level keys are
    # written (no model_reasoning_effort / developer_instructions /
    # project_doc_fallback_filenames); (2) grok expands ${VAR} / ${VAR:-default}
    # inside env/args/command values at load time, so MOE_WORKER_ID is written
    # as a LITERAL template that resolves per process - the launchers export
    # the real id, a human running grok by hand gets "" (which the proxy
    # treats as unset). Serena's --context is "agent" here (not "codex").
    Write-Host "Writing project-scoped Grok MCP config..."
    $grokConfigDir = Join-Path $Root ".grok"
    $grokConfigFile = Join-Path $grokConfigDir "config.toml"
    try {
        if (-not (Test-Path -LiteralPath $grokConfigDir)) {
            New-Item -ItemType Directory -Force -Path $grokConfigDir | Out-Null
        }

        # Forward slashes: TOML basic strings treat backslashes as escapes.
        $proxyScriptForToml = $proxyScript.ToString().Replace('\', '/')
        $nodeForToml = if ($script:MoeNode) { $script:MoeNode.Replace('\', '/') } else { 'node' }
        $projectPathForToml = $projectPath.ToString().Replace('\', '/')
        # Same startup_timeout_sec key and the same reason as codex: the proxy
        # waits out a supervised daemon restart, which outlasts a 30s default.
        # Digits only (at most nine, so the [int] cast cannot throw and abort
        # the launch); anything else keeps 120.
        $grokMcpStartupTimeout = 120
        if ($env:MOE_GROK_MCP_STARTUP_TIMEOUT_SEC -match '^\d{1,9}$') {
            $grokMcpStartupTimeout = [int]$env:MOE_GROK_MCP_STARTUP_TIMEOUT_SEC
        }
        # Persist a daemon host override (WSL mode) so the spawned proxy dials
        # the right address even if grok doesn't forward the wrapper's env.
        $grokDaemonHostLine = if ($env:MOE_DAEMON_HOST) { "`nMOE_DAEMON_HOST = `"$($env:MOE_DAEMON_HOST)`"" } else { "" }
        # Single-quoted on purpose: ${MOE_WORKER_ID:-} is grok's template
        # syntax, and a double-quoted PowerShell string would try to expand it.
        $grokWorkerIdLine = 'MOE_WORKER_ID = "${MOE_WORKER_ID:-}"'
        # The same for the runner identity, set for architect/QA/governor seats
        # only; empty (unset, to the proxy) for a worker or a human run.
        $grokRunnerStartedLine = 'MOE_RUNNER_PROCESS_STARTED_AT = "${MOE_RUNNER_PROCESS_STARTED_AT:-}"'
        $grokRunnerHostLine = 'MOE_RUNNER_HOST = "${MOE_RUNNER_HOST:-}"'
        # The seat's execution identity, which moe-proxy stamps onto
        # get_context/start_step/complete_step/complete_task (the attempt pair only on
        # the last three); empty (unset, to the proxy) outside a task.
        $grokSessionIdLine = 'MOE_SESSION_ID = "${MOE_SESSION_ID:-}"'
        $grokAttemptIdLine = 'MOE_ATTEMPT_ID = "${MOE_ATTEMPT_ID:-}"'
        $grokAttemptGenerationLine = 'MOE_ATTEMPT_GENERATION = "${MOE_ATTEMPT_GENERATION:-}"'
        # The seat's CLI (the wrapper exports GROK), forwarded on registration.
        $grokWorkerTypeLine = 'MOE_WORKER_TYPE = "${MOE_WORKER_TYPE:-}"'
        # Grok drops any MCP tool whose name contains a dot (it namespaces
        # tools as <server>__<tool> and validates the result), so the daemon's
        # moe.<name> tools all vanish - the server shows as connected with 0
        # tools, then "failed to connect" (measured 2026-09-05, grok 1.0.13).
        # The proxy exposes moe_<name> instead and maps it back on tools/call.
        $grokToolNameStyleLine = 'MOE_TOOL_NAME_STYLE = "underscore"'
        # Per-call timeout on grok's side. Grok's default is 6000s, and a
        # response grok fails to decode (seen once on a 68 KB list_tasks
        # result: mcp_transport_decode_error, then the call sat for minutes
        # until cancelled by hand) is simply lost - the proxy's own 30s guard
        # only covers daemon silence. 120s fails such a call fast so the model
        # retries; the three blocking long-polls keep a budget above the
        # daemon's 10-minute park. Digits only (at most nine, so the [int]
        # cast cannot throw and abort the launch); anything else keeps 120.
        $grokMcpToolTimeout = 120
        if ($env:MOE_GROK_MCP_TOOL_TIMEOUT_SEC -match '^\d{1,9}$') {
            $grokMcpToolTimeout = [int]$env:MOE_GROK_MCP_TOOL_TIMEOUT_SEC
        }
        $grokMoeTomlBlock = (@(
            "",
            "[mcp_servers.moe]",
            "command = `"$nodeForToml`"",
            "args = [`"$proxyScriptForToml`"]",
            "startup_timeout_sec = $grokMcpStartupTimeout",
            "tool_timeout_sec = $grokMcpToolTimeout",
            "tool_timeouts = { moe_wait_for_task = 720, moe_chat_wait = 720, moe_wait_for_resource = 720 }",
            "",
            "[mcp_servers.moe.env]",
            "MOE_PROJECT_PATH = `"$projectPathForToml`"",
            $grokWorkerIdLine,
            $grokRunnerStartedLine,
            $grokRunnerHostLine,
            $grokSessionIdLine,
            $grokAttemptIdLine,
            $grokAttemptGenerationLine,
            $grokWorkerTypeLine,
            ($grokToolNameStyleLine + $grokDaemonHostLine)
        ) -join "`n")

        # Serena block (LSP code intelligence + memory, pinned to this project):
        # present only while Serena is installed, stripped otherwise.
        $grokSerenaTomlBlock = ""
        if ($serenaPath -and (Test-Path -LiteralPath $serenaPath)) {
            $serenaPathForToml = $serenaPath.ToString().Replace('\', '/')
            $serenaProjectForToml = $serenaProject.Replace('\', '/')
            $grokSerenaTomlBlock = (@(
                "",
                "[mcp_servers.serena]",
                "command = `"$serenaPathForToml`"",
                "args = [`"start-mcp-server`", `"--context`", `"agent`", `"--project`", `"$serenaProjectForToml`", `"--enable-web-dashboard`", `"false`", `"--enable-gui-log-window`", `"false`"]"
            ) -join "`n")
        }

        # Idempotent merge, same rules as the codex writer: drop the sections
        # this writer owns and re-emits ([mcp_servers.moe], [mcp_servers.moe.env],
        # [mcp_servers.serena]; orphaned [mcp_servers.serena.*] subtables too
        # when Serena is not installed), keep every other user section
        # verbatim, then append fresh blocks. A missing file starts from the
        # header only. Both routes produce the same bytes, so a re-run leaves
        # the file byte-identical.
        $grokHeader = "# Grok project config (auto-generated by moe-agent)"
        $grokCleanedText = $grokHeader
        if (Test-Path -LiteralPath $grokConfigFile) {
            $rawContent = Get-Content -LiteralPath $grokConfigFile -Raw
            $serenaInstalled = -not [string]::IsNullOrEmpty($grokSerenaTomlBlock)
            $lines = @("$rawContent" -split '\r?\n')
            $cleaned = @()
            $skip = $false
            foreach ($line in $lines) {
                $stripped = $line.Trim()
                if ($stripped.StartsWith('[')) {
                    $skip = ($stripped -match '^\[mcp_servers\.moe(\]|\.env\])') -or
                            ($stripped -match '^\[mcp_servers\.serena\]') -or
                            ((-not $serenaInstalled) -and $stripped -match '^\[mcp_servers\.serena\.')
                }
                if (-not $skip) {
                    $cleaned += $line
                }
            }
            $grokCleanedText = ($cleaned -join "`n").TrimEnd()
            if ([string]::IsNullOrWhiteSpace($grokCleanedText)) {
                $grokCleanedText = $grokHeader
            }
        }
        $grokConfigText = $grokCleanedText + "`n" + $grokMoeTomlBlock + $grokSerenaTomlBlock + "`n"
        # No BOM: a TOML reader may choke on one, and the merge above must see
        # exactly the bytes it wrote.
        [System.IO.File]::WriteAllText($grokConfigFile, $grokConfigText, [System.Text.UTF8Encoding]::new($false))
        Write-Host "Grok MCP config written to: $grokConfigFile"
        Grant-GrokFolderTrust -ProjectPath $Root
    } catch {
        Write-Error "Failed to write Grok MCP config: $_"
        throw
    }
}
if ($cliType -eq "codex") {
    Write-MoeCodexConfig -Root "$projectPath" -SerenaProject $serenaProject
} elseif ($cliType -eq "gemini") {
    Write-MoeGeminiConfig -Root "$projectPath" -SerenaProject $serenaProject
} elseif ($cliType -eq "grok") {
    Write-MoeGrokConfig -Root "$projectPath" -SerenaProject $serenaProject
} else {
    Write-Host "MCP config written to: $mcpConfigFile"
}

if ($Delay -gt 0) {
    Write-Host "Waiting $Delay seconds before starting..."
    Start-Sleep -Seconds $Delay
}

# Auto-join role's default team (required for chat_send to accept the workerId)
# If -Team not specified, use role-based default name
$teamContext = ""
# $teamJoined is the wrapper's view of this seat's membership. It starts false
# and turns true only on a join the daemon answered without an error; while it
# is false, Invoke-MoeTeamJoinRetry re-runs the join before every claim poll.
$teamId = ""
$teamJoined = $false
$teamJoinLastError = ""
if (-not $Team) {
    $defaultTeams = @{ architect = "Architects"; worker = "Workers"; qa = "QA"; governor = "Governors"; excellence = "Excellence" }
    $Team = $defaultTeams[$Role]
}
# Local resilient RPC parser used before Invoke-MoeRpc is defined. Handles
# powershell.exe 5.1's stderr-as-ErrorRecord noise by merging streams (2>&1),
# stringifying, dropping proxy diagnostic lines, and scanning for JSON.
function Invoke-MoeRpcRaw {
    param([string]$RpcJson)
    # moe-proxy writes diagnostic lines (e.g. "[moe-proxy] Connected to daemon") to
    # stderr. The script-wide $ErrorActionPreference='Stop' otherwise turns those
    # into NativeCommandError that bubbles up as a misleading "Failed to set up team"
    # warning even when the RPC succeeded.
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = $RpcJson | & node $proxyScript 2>&1
    } finally {
        $ErrorActionPreference = $prevEAP
    }
    $stringLines = @()
    foreach ($entry in @($output)) {
        $stringLines += (("$entry") -split "`r?`n")
    }
    # @(...) force-wraps to an array. Where-Object returns a bare string when
    # only one line matches, and indexing a string yields a [char] not the line.
    $jsonLines = @($stringLines | Where-Object {
        $t = $_.Trim()
        $t.Length -gt 0 -and -not $t.StartsWith('[moe-proxy]')
    })
    for ($i = $jsonLines.Count - 1; $i -ge 0; $i--) {
        try {
            return ($jsonLines[$i] | ConvertFrom-Json -ErrorAction Stop)
        } catch { continue }
    }
    return $null
}

if ($Team -and -not $moeMigration) {
    Write-Host "Setting up team '$Team' for role '$Role'..."
    # Team creation is idempotent on (name, role). enter_governance strictly requires
    # team.role === 'governor', so the governor role gets a role-bound team. For
    # architect/worker/qa we omit role: a user-supplied $Team like "Cordum" should
    # mean ONE shared team across those roles. create_team resolves a null-role
    # request to the ROLELESS team of that name only — it will never adopt a
    # governor team that merely shares the name (doing so would route the worker to
    # enter_governance and it could never claim a task). The mention router falls
    # back to a workerId-substring match for @architects/@workers/@qa when team.role
    # isn't set, so role-based addressing still works.
    if ($Role -eq 'governor') {
        $createTeamHash = @{ name = $Team; role = 'governor' }
    } else {
        $createTeamHash = @{ name = $Team }
    }
    $createTeamJson = ConvertTo-Json $createTeamHash -Compress
    $createRpc = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"moe.create_team","arguments":' + $createTeamJson + '}}'
    try {
        $createResult = Invoke-MoeRpcRaw -RpcJson $createRpc
        if ($createResult -and $createResult.result -and $createResult.result.content -and $createResult.result.content.Count -gt 0) {
            $teamObj = $createResult.result.content[0].text | ConvertFrom-Json
            $teamId = $teamObj.team.id
            Write-Host "Team '$Team' ready (id: $teamId)"

            $joinJson = ConvertTo-Json @{ teamId = $teamId; workerId = $WorkerId } -Compress
            $joinRpc = '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"moe.join_team","arguments":' + $joinJson + '}}'
            # Read the answer. A refused join (e.g. "Team X is full (max N members)")
            # leaves this seat SOLO, and claim_next_task then skips every epic a live
            # worker already holds: the seat reports "no claimable task" while the
            # board is full of work. Never print success blind. Twin: moe-agent.sh.
            $joinResult = Invoke-MoeRpcRaw -RpcJson $joinRpc
            if ($joinResult -and $joinResult.PSObject.Properties['error'] -and $joinResult.error) {
                $teamJoinLastError = [string]$joinResult.error.message
                Write-Host "[WARN] moe.join_team refused: $($joinResult.error.message) - this seat has NO team, so claim_next_task skips every epic a live worker already holds. Raise the team's maxSize or free a seat; a claiming seat retries the join before every claim." -ForegroundColor Yellow
            } elseif ($null -eq $joinResult) {
                $teamJoinLastError = "no answer"
                Write-Host "[WARN] moe.join_team got no answer; team membership is unconfirmed." -ForegroundColor Yellow
            } else {
                $teamJoined = $true
                Write-Host "Worker $WorkerId joined team '$Team'"
                $teamContext = "You are part of team '$Team' (id: $teamId, role: $Role). Team members can work in parallel on the same epic."
            }
        } else {
            $teamJoinLastError = "moe.create_team got no answer"
            Write-Host "WARNING: Could not parse team creation response (daemon may not be running)" -ForegroundColor Yellow
        }
    } catch {
        $teamJoinLastError = "team setup failed: $_"
        Write-Host "WARNING: Failed to set up team: $_" -ForegroundColor Yellow
    }
}

# Invoke-MoeRpc TOOL ARGS_HASHTABLE_OR_JSON
# Calls an MCP tool via the proxy and returns the parsed JSON result (the inner text block
# of the MCP content array). Returns $null on failure.
function Invoke-MoeRpc {
    param(
        [Parameter(Mandatory = $true)][string]$Tool,
        [object]$Args
    )
    $t = if ($Tool.StartsWith("moe.")) { $Tool } else { "moe.$Tool" }
    if ($null -eq $Args) { $Args = @{} }
    if ($Args -is [string]) { $argsObj = $Args | ConvertFrom-Json } else { $argsObj = $Args }
    $rpc = @{
        jsonrpc = "2.0"
        id      = 1
        method  = "tools/call"
        params  = @{ name = $t; arguments = $argsObj }
    } | ConvertTo-Json -Depth 20 -Compress

    $script:MoeRpcFailure = "transport"
    $script:MoeRpcCodeName = ''
    $prevEnv = $env:MOE_PROJECT_PATH
    $env:MOE_PROJECT_PATH = $projectPath
    # Merge stderr into stdout (2>&1) and force every record to its string form.
    # Windows PowerShell 5.1's powershell.exe converts native-command stderr into
    # ErrorRecord objects that break ConvertFrom-Json on a per-pipeline-record
    # basis even when 2>$null is in place; merging + stringifying yields a clean
    # stream of lines we can scan for the JSON-RPC response.
    # Locally drop EAP from 'Stop' to 'Continue' for the node invocation: the proxy
    # writes diagnostic lines (e.g. "[moe-proxy] Connected to daemon") to stderr on
    # every spawn, which under Stop becomes a NativeCommandError that silently
    # returns $null here and surfaces as "[WARN] Pre-flight claim RPC failed".
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    # PS 5.1's nested native pipeline reads the GLOBAL OutputEncoding, not
    # this function's local value (local UTF-8 still sends '?' bytes).
    $previousOutputEncoding=$global:OutputEncoding
    $previousConsoleEncoding=[Console]::OutputEncoding
    $global:OutputEncoding=New-Object Text.UTF8Encoding($false)
    [Console]::OutputEncoding=$global:OutputEncoding
    try {
        $raw = ($rpc | & node $proxyScript 2>&1) | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) { $raw = $null }
    } catch {
        $env:MOE_PROJECT_PATH = $prevEnv
        $ErrorActionPreference = $prevEAP
        return $null
    } finally {
        $global:OutputEncoding=$previousOutputEncoding
        [Console]::OutputEncoding=$previousConsoleEncoding
    }
    $ErrorActionPreference = $prevEAP
    $env:MOE_PROJECT_PATH = $prevEnv
    if (-not $raw) { return $null }

    $script:MoeRpcFailure = "invalid payload"
    # Split any embedded newlines, drop empties + the proxy's own diagnostic lines,
    # then scan from the bottom for the last valid JSON-RPC response.
    $allLines = @()
    foreach ($entry in @($raw)) {
        $allLines += ($entry -split "`r?`n")
    }
    $lines = @($allLines | Where-Object {
        $trimmed = $_.Trim()
        $trimmed.Length -gt 0 -and -not $trimmed.StartsWith('[moe-proxy]')
    })
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        $line = $lines[$i]
        try {
            $d = $line | ConvertFrom-Json -ErrorAction Stop
            if ($d.result.isError -eq $true) { $script:MoeRpcFailure="daemon refusal"; return $null }
            if ($d.error) {
                $script:MoeRpcFailure = "daemon refusal"
                $script:MoeRpcCodeName = [string]$d.error.data.codeName
                Write-Host "  [moe_rpc error: $($d.error.message)]" -ForegroundColor Yellow
                return $null
            }
            if ($d.result -and $d.result.content -and $d.result.content.Count -gt 0) {
                $text = $d.result.content[0].text
                # Keep the reply's wire shape. A top-level JSON array, one-element and
                # empty ones included, comes back as ONE array, so an object consumer
                # can tell [{...}] from {...}: 5.1's ConvertFrom-Json emits an array
                # whole, pwsh 7 needs -NoEnumerate, and ',' keeps return from unrolling
                # it. Every tool this wrapper calls answers an object (task-044c7410).
                try {
                    $value = if ($PSVersionTable.PSVersion.Major -ge 7) { ConvertFrom-Json -InputObject $text -NoEnumerate -ErrorAction Stop } else { $text | ConvertFrom-Json -ErrorAction Stop }
                } catch { return $text }
                if ($value -is [array]) { return ,$value }
                return $value
            }
        } catch {
            continue
        }
    }
    return $null
}

# A wrapper-only read the CLI is never served: without MOE_SESSION_ID the
# spawned moe-proxy stamps no sessionId, so it mints no receipt. The seat's
# value comes back even when the call throws. Twin: moe_rpc_unserved.
function Invoke-MoeRpcUnserved {
    param(
        [Parameter(Mandatory = $true)][string]$Tool,
        [object]$Args
    )
    $sessionId = $env:MOE_SESSION_ID
    Remove-Item Env:MOE_SESSION_ID -ErrorAction SilentlyContinue
    try { return Invoke-MoeRpc -Tool $Tool -Args $Args }
    finally { if ($sessionId) { $env:MOE_SESSION_ID = $sessionId } }
}

# Test-MoeClaimNoTeam CLAIM: $true when a claim answer is the daemon's
# NO_TEAM_MEMBERSHIP refusal (claimNextTask.ts noTeamMembershipRefusal): the
# seat is SOLO and every claimable candidate sits in an epic+status a live
# worker already holds.
function Test-MoeClaimNoTeam($Claim) {
    return [bool]($Claim -and $Claim.PSObject.Properties['code'] -and $Claim.code -eq 'NO_TEAM_MEMBERSHIP')
}

# Test-MoeSeatTeamless: $true when this claiming seat meant to join a team and has not.
function Test-MoeSeatTeamless {
    return [bool]($Team -and $Role -ne 'governor' -and -not $script:teamJoined)
}

# Invoke-MoeTeamJoinRetry [-Force]
# The startup join is one shot. A seat it left SOLO (the team was full, or the
# daemon did not answer) stayed solo until someone relaunched it: raising the
# team's maxSize or freeing a seat changed nothing, and the seat logged
# "No claimable task ... MOE_TASKLESS_NO_LAUNCH reason=idle" every poll while
# claim_next_task skipped every epic+status a live worker held. So a claiming
# seat re-runs the join (and the create, if that never answered) before each
# claim until the daemon accepts it; join_team is idempotent for a member.
# -Force re-joins even a seat the wrapper believes joined, governors included:
# the daemon may have pruned the seat's record (stale) or left it DEAD (a hot
# reload deregisters), and chat then refuses it as an unknown sender. A join
# re-registers it. Only an answer listing this seat as a member counts.
# Returns $true once joined. Twin: moe-agent.sh retry_team_join.
function Invoke-MoeTeamJoinRetry {
    param([switch]$Force)
    if ($script:teamJoined -and -not $Force) { return $true }
    if (-not $Team -or ($Role -eq 'governor' -and -not $Force)) { return $false }
    $wasJoined = $script:teamJoined
    $previousError = $script:teamJoinLastError
    $failure = ''
    $script:teamJoined = $false
    if (-not $script:teamId) {
        # enter_governance requires a role-bound governor team (see the startup create).
        $createArgs = if ($Role -eq 'governor') { @{ name = $Team; role = 'governor' } } else { @{ name = $Team } }
        $createRpc = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"moe.create_team","arguments":' + (ConvertTo-Json $createArgs -Compress) + '}}'
        $created = Invoke-MoeRpcRaw -RpcJson $createRpc
        try { $script:teamId = [string](($created.result.content[0].text | ConvertFrom-Json -ErrorAction Stop).team.id) } catch { $script:teamId = '' }
        if (-not $script:teamId) {
            $failure = if ($null -eq $created) { 'moe.create_team got no answer' } else { 'no team id in the moe.create_team answer' }
        }
    }
    if (-not $failure) {
        $joinRpc = '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"moe.join_team","arguments":' + (ConvertTo-Json @{ teamId = $script:teamId; workerId = $WorkerId } -Compress) + '}}'
        $joined = Invoke-MoeRpcRaw -RpcJson $joinRpc
        $joinedTeam = $null
        try { $joinedTeam = ($joined.result.content[0].text | ConvertFrom-Json -ErrorAction Stop).team } catch { $joinedTeam = $null }
        if ($joined -and $joined.PSObject.Properties['error'] -and $joined.error) {
            $failure = [string]$joined.error.message
            if (-not $failure) { $failure = 'refused' }
        } elseif ($null -eq $joined) {
            $failure = 'no answer'
        } elseif ($joined.result.isError -eq $true) {
            $failure = 'MCP daemon refusal'
        } elseif (-not $joinedTeam -or [string]$joinedTeam.id -cne $script:teamId -or @($joinedTeam.memberIds) -cnotcontains $WorkerId) {
            $failure = 'the moe.join_team answer does not list this seat as a member'
        } else {
            $script:teamJoined = $true
            $script:teamJoinLastError = ''
            $script:teamContext = "You are part of team '$Team' (id: $($script:teamId), role: $Role). Team members can work in parallel on the same epic."
            # A healthy seat's forced re-join each pre-flight stays quiet.
            if (-not $wasJoined) { Write-Host "[OK] Worker $WorkerId joined team '$Team' on retry; this seat is no longer teamless." -ForegroundColor Green }
            return $true
        }
    }
    $script:teamJoinLastError = $failure
    # A team deleted under the seat: drop its id so the next retry re-creates it by name.
    # The daemon's refusal reads "[NOT_FOUND] Team not found: <id>", so match inside it, not at its start.
    if ($failure.Contains('Team not found: ')) { $script:teamId = '' }
    # Warn when the refusal changes, not on every poll: the per-poll banners
    # already name a teamless seat.
    if ($failure -ne $previousError) {
        if ($Force) {
            Write-Host "[WARN] MOE_SEAT_UNREGISTERED worker=$WorkerId team=$Team - moe.join_team: $failure; this seat's chat stays unread until a pre-flight join succeeds." -ForegroundColor Yellow
        } else {
            Write-Host "[WARN] moe.join_team retry refused: $failure - this seat is still TEAMLESS; the wrapper retries before the next claim." -ForegroundColor Yellow
        }
    }
    return $false
}

# Immutable claim tokens belong to the runner, not the mutable CLI context.
function Test-MoeGeneration($Value) {
    return (($Value -is [int] -or $Value -is [long]) -and $Value -gt 0 -and $Value -le 9007199254740991)
}
function Read-MoeAttempt([string]$TaskId, [string]$AttemptId = '', $Generation = $null) {
    try {
        # Raw-text pre-filter, a superset of the taskId match below: a record whose taskId is
        # $TaskId carries that string, so a file without it is never parsed (identical results).
        $all = @(Get-ChildItem -LiteralPath (Join-Path $projectPath '.moe/attempts') -Filter '*.json' -ErrorAction Stop |
            ForEach-Object { $t = [IO.File]::ReadAllText($_.FullName); if ($t.IndexOf($TaskId, [StringComparison]::Ordinal) -ge 0) { $t | ConvertFrom-Json -ErrorAction Stop } } |
            Where-Object { $_.taskId -ceq $TaskId })
        $open = @($all | Where-Object { $_.phase -ne 'closed' })
        if ($open.Count -ne 1) { throw 'ambiguous or missing open attempt' }
        $a = $open[0]
        if ($a.workerId -cne $WorkerId -or -not (Test-MoeGeneration $a.generation)) { throw 'identity' }
        if ($a.id -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or $a.phase -cnotin @('running','finalizing')) { throw 'phase or id' }
        if ($AttemptId -and ($a.id -cne $AttemptId -or $a.generation -ne $Generation)) { throw 'stale identity' }
        return $a
    } catch {
        $script:MoeAttemptReadError = "Attempt identity unavailable: $_"
        Write-Host "[WARN] $script:MoeAttemptReadError" -ForegroundColor Yellow; return $null
    }
}
# Exported for the CLI's moe-proxy, which stamps the pair onto
# start_step/complete_step/complete_task (CQ-F09, F12a). The
# pair moves together: only an identity verified against the store is kept.
# The same verified record pins its execution profile and plan revision (CQ-V07)
# in $script:PinnedAttemptProfile / $script:PinnedAttemptPlanRevision: script
# variables, never env, so no CLI can set or read them, and reset with the pair.
# Twin: pin_attempt_identity.
function Set-MoeAttemptIdentity($Claim, [string]$TaskId) {
    $script:MoeAttemptId = ''; $script:MoeAttemptGeneration = $null
    $script:PinnedAttemptProfile = ''; $script:PinnedAttemptPlanRevision = $null
    Remove-Item Env:MOE_ATTEMPT_ID, Env:MOE_ATTEMPT_GENERATION -ErrorAction SilentlyContinue
    $id = Get-MoeProp $Claim 'attemptId'; $g = Get-MoeProp $Claim 'generation'
    if ($null -eq $id -and $null -eq $g -and (Get-MoeProp $Claim 'alreadyAssigned')) {
        $a = Read-MoeAttempt $TaskId
        if ($a) { $id = $a.id; $g = $a.generation }
    }
    $record = $null
    if ($id -is [string] -and $id -cmatch '^[A-Za-z0-9_-]{1,128}$' -and (Test-MoeGeneration $g)) { $record = Read-MoeAttempt $TaskId $id $g }
    if (-not $record) {
        Write-Host '[WARN] Missing/stale attempt identity; candidate completion will fail closed.' -ForegroundColor Yellow
        return
    }
    $script:MoeAttemptId = $id; $script:MoeAttemptGeneration = $g
    $env:MOE_ATTEMPT_ID = $id; $env:MOE_ATTEMPT_GENERATION = [string]$g
    # A missing or malformed snapshot pins nothing: that attempt lands as legacy.
    $snapshot = Get-MoeProp $record 'executionPolicySnapshot'
    $pinProfile = Get-MoeProp $snapshot 'profile'; $revision = Get-MoeProp $snapshot 'planRevision'
    if ($pinProfile -is [string] -and $pinProfile -cmatch '\A[a-z][a-z-]{0,31}\z') { $script:PinnedAttemptProfile = $pinProfile }
    if (Test-MoeGeneration $revision) { $script:PinnedAttemptPlanRevision = $revision }
}
# A daemon restart parked this seat's attempt in `reconciling`: present its id
# and generation with THIS process's identity so it runs again instead of being
# given up after the reconcile window. 'running' again; 'refused', which never
# heals (the same values are refused again), so callers stop asking; 'none' when
# no usable answer came back, ask again later. One line either way, never a
# throw. Twin: moe_reattach.
function Invoke-MoeReattach([string]$TaskId, [string]$AttemptId, $Generation) {
    $r = $null
    try {
        $r = Invoke-MoeRpc -Tool 'reattach_attempt' -Args @{ taskId = $TaskId; workerId = $WorkerId; runnerId = $script:MoeRunnerId
            attemptId = $AttemptId; generation = $Generation; processStartedAt = $script:MoeProcessStartedAt; host = $script:MoeHost }
    } catch { $script:MoeRpcFailure = 'transport' }
    if ($r -and (Get-MoeProp $r 'success') -eq $true -and (Get-MoeProp $r 'phase') -ceq 'running') {
        Write-Host "[reattach] attempt $AttemptId (generation $Generation) on task $TaskId is running again after a daemon restart." -ForegroundColor Green
        return 'running'
    }
    if ($null -eq $r -and $script:MoeRpcFailure -eq 'daemon refusal' -and $script:MoeRpcCodeName) {
        Write-Host "[reattach] moe.reattach_attempt refused for attempt $AttemptId ($($script:MoeRpcCodeName)); not retrying it." -ForegroundColor Yellow
        return 'refused'
    }
    Write-Host "[WARN] moe.reattach_attempt got no answer for attempt $AttemptId; retrying later." -ForegroundColor Yellow
    return 'none'
}
# The main loop's half, for what the sidecar cannot see: the pre-flight (a
# restart between two sessions leaves a resumed attempt parked, and the pin
# would fail closed on it) and the moment the CLI exits (a restart inside a
# session that ended before the sidecar's next ping). Every attempt this seat
# owns in `reconciling` is reattached once; a refusal is remembered for the life
# of this wrapper. Twin: reattach_own_attempts.
$script:MoeReattachRefused = [Collections.Generic.HashSet[string]]::new()
function Invoke-MoeReattachOwnAttempts {
    if (-not $script:MoeProcessStartedAt) { return }
    foreach ($f in @(Get-ChildItem -LiteralPath (Join-Path $projectPath '.moe/attempts') -Filter '*.json' -ErrorAction SilentlyContinue | Sort-Object Name)) {
        try { $t = [IO.File]::ReadAllText($f.FullName) } catch { continue }
        if ($t.IndexOf($WorkerId, [StringComparison]::Ordinal) -lt 0) { continue }   # raw-text pre-filter, a superset of the workerId match below
        try { $a = $t | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        $id = [string](Get-MoeProp $a 'id'); $tid = [string](Get-MoeProp $a 'taskId'); $g = Get-MoeProp $a 'generation'
        if ((Get-MoeProp $a 'workerId') -cne $WorkerId -or (Get-MoeProp $a 'phase') -cne 'reconciling' -or -not (Test-MoeGeneration $g) -or
            $id -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or $tid -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or $script:MoeReattachRefused.Contains($id)) { continue }
        if ((Invoke-MoeReattach $tid $id $g) -eq 'refused') { [void]$script:MoeReattachRefused.Add($id) }
    }
}
function Send-MoeEvidence([string]$Tool, [hashtable]$Payload, [int]$Tries = 1) {
    for ($i = 0; $i -lt $Tries; $i++) {
        try {
            $r = Invoke-MoeRpc -Tool $Tool -Args $Payload
            if ($null -eq $r) { throw "transport failure or daemon refusal ($script:MoeRpcFailure)" }
            if ((Get-MoeProp $r 'success') -isnot [bool] -or $r.success -ne $true) { throw 'invalid payload acknowledgement' }
            if ($Tool -eq 'finalize_attempt') {
                if ($r.phase -cne 'closed') { throw 'invalid final phase' }
                $record = $r; $keys = @('taskId','attemptId','generation','outcome','landedRevision')
            } else {
                $field = if ($Tool -eq 'record_candidate') { 'candidate' } elseif ($Tool -eq 'record_delivery_receipt') { 'receipt' } else { 'checkRun' }
                $record = Get-MoeProp $r $field
                if ($null -eq $record -or (Get-MoeProp $r 'duplicate') -isnot [bool]) { throw 'invalid persisted record' }
                $keys = @($Payload.Keys | Where-Object { $_ -cnotin @('workerId','generation') })
            }
            foreach ($key in $keys) {
                $actual = Get-MoeProp $record $key
                $expected = $Payload[$key]
                if (($actual | ConvertTo-Json -Compress) -cne ($expected | ConvertTo-Json -Compress)) { throw "invalid $key acknowledgement" }
            }
            return $true
        } catch { Write-Host "[WARN] $Tool : $_; not persisted evidence." -ForegroundColor Yellow }
    }
    return $false
}
# @{ Entries = <protectedEntries> } only on a strong landing (Test-MoeStrongLandingTask) whose
# pre-flight context declares a non-empty task.executionContract.requiredChecks, else $null. The
# entries are $Tree's blobs under every definition's configs, scripts and assertionRoots, exact
# {path, oid} in UTF-8 byte order, listed the way the daemon's measureRequiredCheckSnapshot lists
# them (@() for no path, with no git call: ls-tree without a pathspec lists the whole tree). A
# tree it cannot measure faithfully gives $null and one [WARN] line: the field is omitted, never
# invented, so qa_approve fails closed (protected-checks-unmeasured). Twin: protected_entries_json.
function Get-MoeProtectedEntries($Git, [string]$TaskId, [string]$Tree) {
    if (-not (Test-MoeStrongLandingTask $TaskId $Git.GitDir)) { return $null }
    # The raw property value, never unrolled: a one-item list stays a list, a bare string is no list.
    $prop = { param($o, [string]$n) if ($o -is [Management.Automation.PSCustomObject] -and $o.PSObject.Properties[$n]) { ,$o.PSObject.Properties[$n].Value } }
    $task = & $prop $preflightContext 'task'; $id = & $prop $task 'id'
    if ($id -isnot [string] -or $id -cne $TaskId) { return $null }
    $defs = & $prop (& $prop $task 'executionContract') 'requiredChecks'
    if ($defs -isnot [array] -or $defs.Count -eq 0) { return $null }
    $reason = ''; $paths = New-Object 'Collections.Generic.List[string]'; $keyed = New-Object 'Collections.Generic.List[object]'
    foreach ($d in $defs) {
        if ($d -isnot [Management.Automation.PSCustomObject]) { $reason = 'requiredChecks unreadable'; break }
        foreach ($k in @('configs', 'scripts', 'assertionRoots')) {
            $v = & $prop $d $k
            if ($null -eq $v) { continue }
            if ($v -isnot [array] -or @($v | Where-Object { $_ -isnot [string] -or $_ -ceq '' }).Count) { $reason = 'requiredChecks unreadable'; break }
            foreach ($p in $v) { if (-not $paths.Contains($p)) { $paths.Add($p) } }
        }
        if ($reason) { break }
    }
    if (-not $reason -and $paths.Count) {
        try {
            $r = Invoke-MoeGit -Top $Git.Top -GitArgs (@('--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', $Tree, '--') + $paths.ToArray())
            $text = ($r.Out -join "`n")
            if ($r.Rc -ne 0 -or ($text -and -not $text.EndsWith([string][char]0, [StringComparison]::Ordinal))) { $reason = 'git ls-tree failed' }
            $recs = $text.Split([char]0)
            for ($i = 0; -not $reason -and $i -lt $recs.Count - 1; $i++) {
                $m = [regex]::Match($recs[$i], '^(100644|100755|120000) blob ([0-9a-f]{40})\t([\s\S]+)$')
                if (-not $m.Success) { $reason = 'non-blob entry'; break }
                $p = $m.Groups[3].Value
                if ($p -cne $p.Trim() -or $p[0] -eq [char]0xFEFF -or $p[-1] -eq [char]0xFEFF -or $p.Contains('\') -or $p.Contains([string][char]0xFFFD) -or
                    $p.Length -gt 500 -or $p -match '[\x00-\x1f\x7f]' -or $p[0] -eq '/' -or $p -match '^[A-Za-z]:/' -or
                    @($p.Split('/') | Where-Object { $_ -ceq '' -or $_ -ceq '.' -or $_ -ceq '..' }).Count) { $reason = 'unsupported path'; break }
                # Sorted by the hex of the UTF-8 bytes: Sort-Object is culture-aware and case-blind.
                $keyed.Add(@{ Key = [BitConverter]::ToString([Text.Encoding]::UTF8.GetBytes($p)); Entry = [ordered]@{ path = $p; oid = $m.Groups[2].Value } })
            }
            if (-not $reason -and $keyed.Count -gt 2000) { $reason = 'more than 2000 entries' }
        } catch { $reason = 'git ls-tree failed' }
    }
    if ($reason) {
        Write-Host "[WARN] record_candidate: the protected check files of task $TaskId were not measured on tree $Tree ($reason); the candidate is recorded without protectedEntries, so qa_approve will report protected-checks-unmeasured." -ForegroundColor Yellow
        return $null
    }
    $keyed.Sort([Comparison[object]] { param($x, $y) [string]::CompareOrdinal($x.Key, $y.Key) })
    return @{ Entries = @(foreach ($e in $keyed) { $e.Entry }) }
}
# Candidate evidence needs this seat's CURRENT attempt. When the pinned attempt is
# missing, closed or superseded by another claim, or parked, no gate result can
# be bound to it: MoeEvidenceUnavailable tells the landing to park the frozen
# bytes without running the gate and without announcing a gate failure.
function Send-MoeCandidate([string]$TaskId, [hashtable]$Frozen, [string]$Branch, $Git) {
    $script:MoeEvidenceUnavailable = ''
    if (-not $script:MoeAttemptId -or $null -eq $script:MoeAttemptGeneration) { $script:MoeEvidenceUnavailable = 'no pinned attempt identity'; return $false }
    if (-not (Read-MoeAttempt $TaskId $script:MoeAttemptId $script:MoeAttemptGeneration)) { $script:MoeEvidenceUnavailable = $script:MoeAttemptReadError; return $false }
    $payload = @{ taskId=$TaskId; attemptId=$script:MoeAttemptId; generation=$script:MoeAttemptGeneration
        workerId=$WorkerId; id=$Frozen.CandidateId; baseRevision=$Frozen.BaseRevision
        treeSha=$Frozen.Tree; deliveryTarget="refs/heads/$Branch" }
    # The strong profile's protected check files (task-ee10405f); every other landing keeps the payload.
    $measured = if ($Git) { Get-MoeProtectedEntries $Git $TaskId $Frozen.Tree } else { $null }
    if ($null -ne $measured) { $payload.protectedEntries = @($measured.Entries) }
    if (Send-MoeEvidence 'record_candidate' $payload) { return $true }
    # A claim can supersede the attempt between the read above and the RPC.
    if (-not (Read-MoeAttempt $TaskId $script:MoeAttemptId $script:MoeAttemptGeneration)) { $script:MoeEvidenceUnavailable = $script:MoeAttemptReadError }
    return $false
}
function Read-MoeGateTail([string]$Path, [switch]$Interrupted) {
    # On Ctrl+C the job can report zero active processes before Windows releases
    # the inherited write handle. Only an interrupted run may read that snapshot.
    $share = if ($Interrupted) { [IO.FileShare]::ReadWrite } else { [IO.FileShare]::Read }
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
    try {
        $length = $stream.Length
        $count = [int][Math]::Min(16384, $length)
        $null = $stream.Seek($length-$count, [IO.SeekOrigin]::Begin)
        $buffer = New-Object byte[] $count
        $offset = 0
        while ($offset -lt $count) {
            $read = $stream.Read($buffer, $offset, $count-$offset)
            if ($read -le 0) { throw 'truncated gate log' }; $offset += $read
        }
        # Skip only a partial UTF-8 prefix; never transmit half a character.
        $start = 0
        while ($start -lt $count -and ($buffer[$start] -band 0xC0) -eq 0x80) { $start++ }
        $text = [Text.Encoding]::UTF8.GetString($buffer,$start,$count-$start)
        while ([Text.Encoding]::UTF8.GetByteCount($text) -gt 16384) {
            $cut = if ([char]::IsHighSurrogate($text[0])) { 2 } else { 1 }
            $text = $text.Substring($cut)
        }
        return $text
    } finally { $stream.Dispose() }
}
function Send-MoeCheckRun([hashtable]$Frozen, [hashtable]$Gate) {
    $payload = @{ id=$Gate.CheckId; candidateId=$Frozen.CandidateId; treeSha=$Frozen.Tree
        command=$Gate.Command; exitCode=$Gate.ExitCode; outputTail=(Read-MoeGateTail $Gate.Log -Interrupted:($Gate.Outcome -eq 'infra-failure'))
        runnerId=$script:MoeRunnerId; source='runner-observed'; workerId=$WorkerId }
    if ($Gate.Outcome) { $payload.outcome = [string]$Gate.Outcome }
    return (Send-MoeEvidence 'record_check_run' $payload)
}
# The delivery receipt: the landing's last daemon call, from a journaled report
# (Get-MoeReceiptJournalPath). Bookkeeping only: $false (a refusal, a lost
# answer) never rolls back, re-lands or stops the loop, and keeps the journal
# for the next pre-flight to replay. DELIVERY_RECEIPT_CONFLICT means a receipt
# already records this candidate's landing: logged, never retried. $true on
# either answer. A strong journal (its own profile verified-local) outlives an
# accepted or a conflicting receipt until its attempt is closed (CQ-V08b):
# Complete-MoePostflight or the next replay drops it. Twin: receipt_send.
function Send-MoeReceipt([string]$Path, $Report) {
    $payload = @{ candidateId=[string]$Report.candidateId; target=[string]$Report.target; targetBefore=[string]$Report.targetBefore
        targetAfter=[string]$Report.targetAfter; landedRevision=[string]$Report.landedRevision; workerId=$WorkerId }
    if ($null -ne $Report.pushResult) { $payload.pushResult = [string]$Report.pushResult }
    $ok = Send-MoeEvidence 'record_delivery_receipt' $payload
    $keep = (Get-MoeProp $Report 'profile') -ceq 'verified-local'
    if (-not $ok -and $script:MoeRpcCodeName -ceq 'DELIVERY_RECEIPT_CONFLICT') {
        Write-Host "[WARN] candidate $($payload.candidateId) already has a delivery receipt that differs from this report; keeping the recorded one, not retrying." -ForegroundColor Yellow
        $ok = $true
    }
    if ($ok) {
        if ($Path -and -not $keep) { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue }
        return $true
    }
    Write-Host "[WARN] delivery receipt not recorded for candidate $($payload.candidateId); journal kept at $Path for the next pre-flight to replay." -ForegroundColor Yellow
    return $false
}
# The post-flight acknowledges only this seat's own FINALIZING attempt, under the
# identity pinned at claim time. A closed, running, reconciling, missing or
# no-longer-matching attempt is nothing to acknowledge: no RPC, and the loop
# goes on. A finalizing attempt with no pinned identity is never acknowledged,
# and it stops the loop, as an exhausted acknowledgement does: the daemon
# refuses this seat's next claim while an attempt of it is finalizing. The
# receipt replay passes a journal's attempt and worker instead.
function Get-MoePinnedAttemptPhase([string]$AttemptId = $script:MoeAttemptId, [string]$TaskId = $preflightTaskId, $Generation = $script:MoeAttemptGeneration, [string]$Worker = $WorkerId) {
    try {
        $a=[IO.File]::ReadAllText((Join-Path $projectPath ('.moe/attempts/'+$AttemptId+'.json'))) | ConvertFrom-Json -ErrorAction Stop
        if ($a.id -ceq $AttemptId -and $a.taskId -ceq $TaskId -and $a.workerId -ceq $Worker -and
            (Test-MoeGeneration $a.generation) -and $a.generation -eq $Generation -and $a.phase -is [string]) { return $a.phase }
    } catch { }
    return 'mismatch'
}
# This seat's finalizing attempts on the task. A sibling file that cannot be
# parsed is skipped, never fatal.
function Find-MoeSeatFinalizingAttempts {
    $ids = New-Object 'System.Collections.Generic.List[string]'
    try { $files = @(Get-ChildItem -LiteralPath (Join-Path $projectPath '.moe/attempts') -Filter '*.json' -ErrorAction Stop | Sort-Object Name) } catch { return @() }
    foreach ($f in $files) {
        try { $t = [IO.File]::ReadAllText($f.FullName) } catch { continue }
        # Raw-text pre-filter, a superset of the taskId + workerId match below.
        if ($t.IndexOf([string]$preflightTaskId, [StringComparison]::Ordinal) -lt 0 -or $t.IndexOf($WorkerId, [StringComparison]::Ordinal) -lt 0) { continue }
        try { $a = $t | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        if ($a.taskId -ceq $preflightTaskId -and $a.workerId -ceq $WorkerId -and $a.phase -ceq 'finalizing') { $ids.Add([string]$a.id) }
    }
    return @($ids)
}
# finalize_attempt's unlanded fields (WT-11): the reason, the conflict paths
# (safe relative paths, deduped, at most 500), the rescue ref and B (null when
# unknown). Twin: finalize_args.
function Get-MoeUnlandedFields([string]$Why, [array]$Paths, [string]$Rescue, [string]$Tip) {
    $ok = New-Object 'System.Collections.Generic.List[string]'
    foreach ($p in @($Paths)) {
        $p = [string]$p
        if ($p -and $ok.Count -lt 500 -and -not $ok.Contains($p) -and $p -cnotmatch '[\\\x00-\x1f\x7f]' -and
            @($p.Split('/') | Where-Object { $_ -cin '', '.', '..' }).Count -eq 0) { $ok.Add($p) }
    }
    return @{ landedRevision = $null; unlandedReason = $Why; conflictPaths = [string[]]$ok.ToArray(); rescueRef = $Rescue; targetTip = $(if ($Tip) { $Tip } else { $null }) }
}
function Send-MoeFinalize([string]$Outcome, [string]$Sha = '', [hashtable]$Extra = @{}) {
    if ($Role -ne 'worker' -or -not $preflightTaskId) { return $true }
    if (-not $script:MoeAttemptId -or $null -eq $script:MoeAttemptGeneration) {
        $ids = @(Find-MoeSeatFinalizingAttempts)
        if ($ids.Count -gt 0) {
            Write-Host "[WARN] finalize refused: finalizing attempt $($ids -join ' ') on task $preflightTaskId has no pinned identity; not acknowledging." -ForegroundColor Yellow
            return $false
        }
        Write-Host "[finalize] no finalizing attempt for this seat on task $preflightTaskId; nothing to acknowledge."
        return $true
    }
    $phase = Get-MoePinnedAttemptPhase
    if ($phase -ceq 'closed' -or $phase -ceq 'running') { return $true }
    if ($phase -cne 'finalizing') {
        Write-Host "[finalize] no finalizing attempt for this seat on task $preflightTaskId; nothing to acknowledge."
        return $true
    }
    $payload = @{ taskId=$preflightTaskId; attemptId=$script:MoeAttemptId; generation=$script:MoeAttemptGeneration
        workerId=$WorkerId; runnerId=$script:MoeRunnerId; outcome=$Outcome }
    if ($Outcome -eq 'landed') { $payload.landedRevision=$Sha }
    foreach ($k in $Extra.Keys) { $payload[$k] = $Extra[$k] }
    if (Send-MoeEvidence 'finalize_attempt' $payload 3) { return $true }
    Write-Host '[WARN] finalize_attempt acknowledgement exhausted; stopping new-task loop (no repeated Git effect).' -ForegroundColor Yellow
    return $false
}

# A journal's owed ledger row: absent, or {sessionId, role, status?} inside the
# bounds moe.record_commit takes. Twin: receipt_replay's validator.
function Test-MoeOwedLedger($Ledger) {
    if ($null -eq $Ledger) { return $true }
    return [bool]($Ledger -is [System.Management.Automation.PSCustomObject] -and
        $Ledger.sessionId -is [string] -and $Ledger.sessionId.Trim() -and $Ledger.sessionId.Length -le 255 -and
        $Ledger.role -is [string] -and $Ledger.role.Trim() -and $Ledger.role.Length -le 64 -and
        ($null -eq $Ledger.status -or $Ledger.status -is [string]))
}
# A worktree landing's journal (WT-08 local, WT-09 remote): no candidate unless strong, and its
# ledger is the exact committed row. Twin: receipt_journal_fields' wt field.
function Test-MoeWorktreeJournal($J) { return [bool]($null -ne $J -and $J.workspaceMode -ceq 'worktree' -and $J.publicationMode -cin 'local', 'remote') }
# Is $J, read from the journal file named $Name, well formed? Twin: receipt_journal_fields.
function Test-MoeReceiptJournal([string]$GitDir, [string]$Name, $J) {
    $rev = '^[0-9a-fA-F]{40}$'; $id = '^[A-Za-z0-9_-]{1,128}$'; $wt = Test-MoeWorktreeJournal $J; $l = $J.ledger
    return -not ($null -eq $J -or $Name -cne "$($J.taskId).json" -or -not (Get-MoeReceiptJournalPath $GitDir ([string]$J.taskId)) -or
        (-not $wt -and [string]$J.candidateId -cnotmatch $id) -or [string]$J.attemptId -cnotmatch $id -or -not (Test-MoeGeneration $J.generation) -or
        -not $J.workerId -or -not $J.target -or [string]$J.targetBefore -notmatch $rev -or
        [string]$J.targetAfter -notmatch $rev -or [string]$J.landedRevision -notmatch $rev -or -not (Test-MoeOwedLedger $l) -or
        ($J.profile -ceq 'verified-local' -and -not ($J.treeSha -is [string] -and $J.treeSha -match $rev -and $J.candidateId -is [string] -and $J.candidateId -cmatch $id)) -or
        ($wt -and -not ($(if ($J.publicationMode -ceq 'remote') { $null -eq $l.pushed } else { $l.pushed -is [bool] -and -not $l.pushed }) -and
            [string]$l.sha -ceq [string]$J.targetAfter -and [string]$l.ref -ceq [string]$J.target -and
            [string]$l.taskId -ceq [string]$J.taskId -and $l.outcome -ceq 'committed' -and $l.kind -ceq 'completion' -and
            $l.paths -is [array] -and $l.inferredPaths -is [array] -and $l.unattributedPaths -is [array])))
}
# Where a journal's target shows its landing: targetAfter itself, or the copy a
# pull --rebase in the push rewrote it into -- a commit after the CAS base that
# carries the landing's own Moe-Session and Moe-Kind: completion trailers (a
# session lands at most one completion, and its pre-flight recovery checkpoint
# is a wip commit already under the base). '' = the ref never moved; throws
# when git cannot answer. Twin: receipt_landed_as.
function Find-MoeJournaledLanding([string]$Top, $Journal) {
    $tip = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', "$($Journal.target)^{commit}")
    if ($tip.Rc -eq 1) { return '' }
    if ($tip.Rc -ne 0) { throw "git rev-parse exited $($tip.Rc)" }
    $tipSha = ($tip.Out -join '').Trim()
    $anc = Invoke-MoeGit -Top $Top -GitArgs @('merge-base', '--is-ancestor', [string]$Journal.targetAfter, $tipSha)
    if ($anc.Rc -eq 0) { return [string]$Journal.targetAfter }
    if ($anc.Rc -ne 1) { throw "git merge-base --is-ancestor exited $($anc.Rc)" }
    $msg = Invoke-MoeGit -Top $Top -GitArgs @('log', '-1', '--format=%B', [string]$Journal.targetAfter)
    if ($msg.Rc -ne 0) { throw "git log exited $($msg.Rc)" }
    $sid = ''
    foreach ($line in $msg.Out) {
        if ($line.StartsWith('Moe-Session: ', [StringComparison]::Ordinal)) { $sid = $line.Substring(13).TrimEnd("`r"); break }
    }
    if (-not $sid) { return '' }
    $range = if ([string]$Journal.targetBefore -eq ('0' * 40)) { $tipSha } else { "$($Journal.targetBefore)..$tipSha" }
    $hit = Invoke-MoeGit -Top $Top -GitArgs @('log', '-n1', '--format=%H', '--fixed-strings', '--all-match', "--grep=Moe-Session: $sid", '--grep=Moe-Kind: completion', $range)
    if ($hit.Rc -ne 0) { throw "git log exited $($hit.Rc)" }
    $copy = ($hit.Out -join '').Trim()
    if ($copy) { Write-Host "[receipt] a pull --rebase rewrote $($Journal.targetAfter); $($Journal.target) carries it as $copy." -ForegroundColor Cyan }
    return $copy
}
# The committed ledger row a journal still owes, recorded for the commit git
# shows on the target (the daemon merges a repeated sha). pushed follows the
# journaled push result and is omitted while that is unknown. A worktree
# journal's ledger is the exact row, sent as it is but for workerId (the
# recording seat) and, once a remote one says 'pushed ', pushed. $true once
# moe.record_commit acknowledged it. Twin: receipt_ledger_send.
function Send-MoeOwedLedgerRow($Journal, [string]$Sha) {
    $l = $Journal.ledger; $push = $Journal.pushResult
    if (Test-MoeWorktreeJournal $Journal) {
        $row = @{}; foreach ($p in $l.PSObject.Properties) { $row[$p.Name] = $p.Value }
        $row.workerId = $WorkerId
        if ("$push" -clike 'pushed *') { $row.pushed = $true }
        $reply = Send-MoeRecordCommit $row
        return ($null -ne $reply -and (Get-MoeProp $reply 'success') -eq $true)
    }
    $t = [string]$Journal.target; $p = 'refs/heads/'
    $ownedRef = if ($t.StartsWith($p, [StringComparison]::Ordinal) -and $t.Length -gt $p.Length) { $t.Substring($p.Length) } else { $t }
    $row = @{ taskId=[string]$Journal.taskId; outcome='committed'; kind='completion'; sha=$Sha; ref=$ownedRef
        role=[string]$l.role; sessionId=[string]$l.sessionId; workerId=$WorkerId }
    if ($l.status) { $row.status = [string]$l.status }
    if ($null -eq $push -or "$push" -clike 'push failed: *') { $row.pushed = $false } elseif ("$push" -clike 'pushed *') { $row.pushed = $true }
    Write-Host "[receipt] recording the owed ledger row of task $($Journal.taskId): $Sha on $($Journal.target)" -ForegroundColor Cyan
    $reply = Send-MoeRecordCommit $row
    return ($null -ne $reply -and (Get-MoeProp $reply 'success') -eq $true)
}

# finalize_attempt under a receipt journal's attempt, whichever seat replays it.
function Get-MoeJournalAttempt($J, [string]$Outcome) {
    return @{ taskId=[string]$J.taskId; attemptId=[string]$J.attemptId; generation=$J.generation; workerId=[string]$J.workerId; runnerId=$script:MoeRunnerId; outcome=$Outcome }
}
# A journaled C that never landed routes its still-finalizing attempt unlanded
# under the journal's identity: the task tip rescued, the failed row
# (pushed:false), the finalize. Twin: replay_unlanded.
function Invoke-MoeReplayUnlanded([hashtable]$Git, $J, [string]$Why, [string]$Code, [string]$Msg) {
    $tid = [string]$J.taskId; $sid = if ($moeSid) { $moeSid } else { "$WorkerId@unknown" }
    $t = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/moe/task/$tid^{commit}")
    if ($t.Rc -ne 0) { return $false }
    $r = Invoke-MoeRescueRef -Git $Git -TaskId $tid -Reason $Why -Sid $sid -Sha (($t.Out -join '').Trim())
    $sent = $null -ne (Send-MoeRecordCommit @{ taskId = $tid; outcome = 'failed'; kind = 'completion'; ref = [string]$J.target; role = $Role; workerId = $WorkerId
        sessionId = $sid; code = $Code; message = $Msg; pushed = $false })
    if (-not ($r -and $sent)) { return $false }
    return (Send-MoeEvidence 'finalize_attempt' ((Get-MoeJournalAttempt $J 'unlanded') + (Get-MoeUnlandedFields $Why @() $r.Ref ([string]$J.targetBefore))) 3)
}

# Crash replay of delivery receipts, run right AFTER the pre-flight claim: a
# seat's still-finalizing attempt makes that claim refuse (ATTEMPT_FINALIZING),
# which also keeps a single-shot run out of the taskless wait -- close the
# attempt first and the claim would answer "nothing claimable" and wait. For
# each journal whose task no other live session holds: git shows its revision
# on the target, or the copy a pull --rebase rewrote it into -> record the
# ledger row the journal still owes (then drop it from the journal, so a
# receipt refused from there on never re-sends it), re-send the journaled
# report verbatim, and close the journaled attempt as landed while it is still finalizing
# under the journal's worker, whichever seat replays (finalize_attempt is
# fenced by attempt id + generation); git shows neither -> the ref never
# moved, drop the journal (the baseline recovery owns those bytes). Reads git,
# never moves a ref, never re-freezes or re-gates. Each step is safe to
# repeat. Best-effort: a failure logs and keeps that journal. A 'push
# remote-rejected-unverified' journal (Publish-MoeWorktreeLanding) is never
# re-pushed: a fetch drops it when origin lacks its C, and keeps it while origin
# holds C (for the task's next landing; settled at once while its attempt is still
# finalizing) or cannot be read. Twin: receipt_replay.
function Invoke-MoeReceiptReplay {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if (-not (Read-MoeCommitSettings).autoCommit) { return }
        $git = Get-MoeGitTop
        if ($null -eq $git) { return }
        $dir = Join-Path $git.GitDir 'moe/receipt'
        if (-not (Test-Path -LiteralPath $dir)) { return }
        foreach ($f in @(Get-ChildItem -LiteralPath $dir -Filter '*.json' -File)) {
            try {
                $j = $null
                try { $j = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json -ErrorAction Stop }
                catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
                catch { }
                if (-not (Test-MoeReceiptJournal $git.GitDir $f.Name $j)) {
                    Write-Host "[WARN] receipt journal $($f.FullName) kept: malformed journal" -ForegroundColor Yellow
                    continue
                }
                $wt = Test-MoeWorktreeJournal $j
                if (Test-MoeLiveMarkerForeignLive $git.GitDir $j.taskId) { continue }
                if ($wt -and $j.publicationMode -ceq 'remote' -and (Test-MoeJournalUnverified $j)) {
                    # A [remote rejected] C no re-check could verify is never re-pushed: one fetch decides. Held, it
                    # stays for the task's next landing (L5 records its row, finalizes landed), or is settled below
                    # while its attempt is still finalizing; absent, it goes; unreadable, it stays.
                    $t = ([string]$j.target) -creplace '^refs/heads/', ''; $after = [string]$j.targetAfter
                    $hold = Test-MoeRemoteHolds $git.Top $t $after
                    if ($hold -eq 2) { Write-Host "[WARN] receipt journal $($f.FullName) kept: the [remote rejected] push of $after is still unverified ($($script:MoeRecheckDetail))." -ForegroundColor Yellow; continue }
                    $phase = Get-MoePinnedAttemptPhase $j.attemptId $j.taskId $j.generation $j.workerId
                    if ($hold -eq 0 -and $phase -cne 'finalizing') {
                        Write-Host "[receipt] origin's $t holds $after, the [remote rejected] push of task $($j.taskId); $($f.FullName) kept until that task lands again, which records its row and finalizes landed." -ForegroundColor Cyan; continue
                    }
                    $now = $null; try { $now = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json -ErrorAction Stop } catch { }
                    if ($null -eq $now -or [string]$now.targetAfter -cne $after -or [string]$now.targetBefore -cne [string]$j.targetBefore) { Write-Host "[receipt] $($f.FullName) was rewritten or removed meanwhile; left to its lander." -ForegroundColor Cyan; continue }
                    if ($hold -eq 1) {
                        if ($phase -ceq 'finalizing' -and -not (Invoke-MoeReplayUnlanded $git $j 'remote' 'MOE_PUSH_FAILED' "origin's $t does not hold the [remote rejected] landing $after")) {
                            Write-Host "[WARN] receipt journal $($f.FullName) kept: the unlanded route of attempt $($j.attemptId) failed." -ForegroundColor Yellow; continue
                        }
                        Remove-Item -LiteralPath $f.FullName -Force
                        Write-Host "[receipt] origin's $t does not hold $after, the [remote rejected] push of task $($j.taskId); dropped $($f.FullName)." -ForegroundColor Cyan; continue
                    }
                    # Held and finalizing: reconciled below, no push. Send-MoeOwedLedgerRow reads the in-memory journal.
                    $j.pushResult = "pushed $after to origin/$t"; Set-MoeJournalPushResult $f.FullName $j.pushResult
                }
                if ($wt -and $j.publicationMode -ceq 'remote') {
                    # WT-09 (§2.6): origin settles the journaled C; nothing is merged, gated or built.
                    $t = ([string]$j.target) -creplace '^refs/heads/', ''; $after = [string]$j.targetAfter
                    $rc = Resolve-MoePushOutcome $git.Top $t ([string]$j.targetBefore) $after
                    if ($rc -eq 2) { Write-Host "[WARN] MOE_PUSH_OUTCOME_UNKNOWN: task $($j.taskId) -- $after is still unsettled on origin ($($script:MoePushDetail)); $($f.FullName) kept." -ForegroundColor Yellow; continue }
                    if ($rc -eq 1) {
                        # Drop only the journal read above: a live lander's next round may have rewritten it meanwhile (ponytail: the re-read and delete leave a millisecond window; a per-journal lock closes it).
                        $now = $null; try { $now = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json -ErrorAction Stop } catch { }
                        if ($null -eq $now -or [string]$now.targetAfter -cne $after -or [string]$now.targetBefore -cne [string]$j.targetBefore) { Write-Host "[receipt] $($f.FullName) was rewritten or removed meanwhile; left to its lander." -ForegroundColor Cyan; continue }
                        Write-Host "[WARN] MOE_PUSH_FAILED: task $($j.taskId) -- origin moved past $($j.targetBefore) without $after, which can never apply." -ForegroundColor Yellow
                        # WT-11: a still-finalizing attempt is routed unlanded first; a failed route keeps the journal.
                        if ((Get-MoePinnedAttemptPhase $j.attemptId $j.taskId $j.generation $j.workerId) -ceq 'finalizing' -and
                            -not (Invoke-MoeReplayUnlanded $git $j 'remote' 'MOE_PUSH_FAILED' "origin moved past $($j.targetBefore) without the journaled landing")) {
                            Write-Host "[WARN] receipt journal $($f.FullName) kept: the unlanded route of attempt $($j.attemptId) failed." -ForegroundColor Yellow; continue
                        }
                        Remove-Item -LiteralPath $f.FullName -Force
                        Write-Host "[receipt] dropped $($f.FullName)." -ForegroundColor Cyan; continue
                    }
                    Update-MoeLandTargetMirror $git.Top $t $after; $landedAs = $after
                } else { $landedAs = Find-MoeJournaledLanding $git.Top $j }
                # A worktree journal (WT-08) whose C is absent stays for the task's next
                # worktree landing to supersede; one whose C is there owes its exact row.
                # WT-11: absent while its attempt is still finalizing, its lander died before
                # the CAS: routed unlanded, so the task's next worker re-lands from W.
                if ($wt -and -not $landedAs) {
                    if ((Get-MoePinnedAttemptPhase $j.attemptId $j.taskId $j.generation $j.workerId) -ceq 'finalizing') {
                        if (Invoke-MoeReplayUnlanded $git $j 'contention' 'MOE_COMMIT_FAILED_REF_CONTENTION' "$($j.target) never took the journaled landing $($j.targetAfter); its session is gone") {
                            Remove-Item -LiteralPath $f.FullName -Force; Write-Host "[receipt] dropped $($f.FullName)." -ForegroundColor Cyan; continue
                        }
                        Write-Host "[WARN] receipt journal $($f.FullName) kept: the unlanded route of attempt $($j.attemptId) failed." -ForegroundColor Yellow; continue
                    }
                    Write-Host "[receipt] $($j.target) does not contain $($j.targetAfter); $($f.FullName) kept until task $($j.taskId) lands again." -ForegroundColor Cyan
                    continue
                } elseif ($wt -and ($landedAs -cne [string]$j.targetAfter -or -not (Send-MoeOwedLedgerRow $j $landedAs))) {
                    Write-Host "[WARN] receipt journal $($f.FullName) kept: the completion row of $($j.targetAfter) on $($j.target) is not recorded" -ForegroundColor Yellow
                    continue
                }
                if (-not $landedAs) {
                    Write-Host "[receipt] $($j.target) does not contain $($j.targetAfter): that landing never moved the ref; dropping $($f.FullName)." -ForegroundColor Cyan
                    Remove-Item -LiteralPath $f.FullName -Force
                    continue
                }
                # CQ-V08: a strong journal's proof binds to its verified tree. A copy on
                # another tree is not that landing: keep the journal, send nothing. Twin: receipt_replay.
                if ($j.profile -ceq 'verified-local') {
                    $lt = Invoke-MoeGit -Top $git.Top -GitArgs @('rev-parse', "$landedAs^{tree}")
                    if ($lt.Rc -ne 0) {
                        Write-Host "[WARN] receipt journal $($f.FullName) kept: git rev-parse $landedAs^{tree} failed" -ForegroundColor Yellow; continue
                    }
                    $ltree = ($lt.Out -join '').Trim(); $tree = ([string]$j.treeSha).ToLowerInvariant()
                    if ($ltree -cne $tree) {
                        Write-Host "[WARN] MOE_DELIVERY_PROOF_NOT_TRANSFERRED: task $($j.taskId) -- $($j.target) carries the landing as $landedAs, whose tree $ltree is not the verified tree $tree; receipt journal $($f.FullName) kept, nothing recorded or finalized." -ForegroundColor Yellow
                        continue
                    }
                }
                Write-Host "[receipt] replaying the delivery receipt of task $($j.taskId) from $($f.FullName)" -ForegroundColor Cyan
                if ($null -ne $j.ledger -and -not $wt) {
                    if (-not (Send-MoeOwedLedgerRow $j $landedAs)) {
                        Write-Host "[WARN] receipt journal $($f.FullName) kept: moe.record_commit did not record the owed ledger row" -ForegroundColor Yellow; continue
                    }
                    $j.PSObject.Properties.Remove('ledger'); Write-MoeReceiptJournal $f.FullName $j
                }
                # A worktree journal sends a receipt only under the strong profile (CQ-M07t).
                if ((-not $wt -or $j.profile -ceq 'verified-local') -and -not (Send-MoeReceipt $f.FullName $j)) { continue }
                $phase = Get-MoePinnedAttemptPhase $j.attemptId $j.taskId $j.generation $j.workerId
                if ($phase -ceq 'finalizing') {
                    $closed = Send-MoeEvidence 'finalize_attempt' ((Get-MoeJournalAttempt $j 'landed') + @{ landedRevision=$landedAs }) 3
                    if (-not $closed) { Write-Host "[WARN] attempt $($j.attemptId) is still finalizing after its replayed receipt; its finalizing holds stay until it closes." -ForegroundColor Yellow; continue }
                    $phase = 'closed'
                }
                # CQ-V08b: a strong journal (kept past its accepted receipt) goes only
                # once its attempt is closed. Twin: receipt_replay.
                $strong = $j.profile -ceq 'verified-local'
                if ($strong -and $phase -cne 'closed') {
                    if (-not (Test-Path -LiteralPath $f.FullName)) { continue }
                    Write-Host "[WARN] receipt journal $($f.FullName) kept: attempt $($j.attemptId) of task $($j.taskId) is $phase, not closed; nothing finalized." -ForegroundColor Yellow
                    continue
                }
                # Seats share this task path. While the RPCs ran a peer may have
                # finished cleanup or a new attempt may have reused the name.
                if ($wt) {
                    try { $now = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json -ErrorAction Stop }
                    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
                    $same = Test-MoeReceiptJournal $git.GitDir $f.Name $now
                    foreach ($key in 'attemptId','generation','workerId','target','targetBefore','targetAfter','workspaceMode','publicationMode','profile','candidateId','treeSha') {
                        if ($now.$key -cne $j.$key) { $same = $false; break }
                    }
                    if (-not $same) {
                        Write-Host "[receipt] $($f.FullName) was rewritten or removed meanwhile; left to its lander." -ForegroundColor Cyan
                        continue
                    }
                }
                # File.Delete tolerates a missing file. Other errors reach the per-journal catch.
                if ($wt -or $strong) { [IO.File]::Delete($f.FullName) }
            } catch {
                Write-Host "[WARN] receipt journal $($f.FullName) kept: $_" -ForegroundColor Yellow
            }
        }
    } catch {
        Write-Host "[WARN] receipt journal replay failed: $_; continuing." -ForegroundColor Yellow
    } finally {
        $ErrorActionPreference = $prev
    }
}

# ---- Routed-@mention provenance -------------------------------------------
# A routed @mention body is text written by someone else that gets injected
# into a teammate's session context, so the delivery path is an injection
# surface. Confirmed 11+ times across distinct message ids and distinct
# receiving sessions: the body delivered inside <routed_mentions> had been
# replaced with unrelated, instruction-shaped content (a block impersonating a
# "SessionStart:startup hook success" notice), while the at-rest record in
# .moe/messages/<channel>.jsonl stayed correct every time.
#
# So the RPC response is NOT authoritative for the body -- the jsonl is. Every
# delivered body is re-read from the store BY MESSAGE ID and delivered from
# there. When the store cannot answer, the recipient gets the id, the channel
# and a stable marker instead of substitute content, and the mention is never
# silently dropped: a mention that vanishes is the same harm class as one that
# is replaced.
#
# Reason codes below are spelled IDENTICALLY in moe-agent.sh so an operator
# grepping either transcript finds the same string.
$script:MoeMentionFailedMarker = 'MOE_MENTION_DELIVERY_FAILED'
# Per-channel record cache. RESET at the top of every pre-flight, never left to
# live across wrapper iterations: a cached channel would serve iteration 1's
# bytes for a message appended during iteration 2, which is a staleness bug
# wearing this fix's clothes.
$script:MoeMentionStoreCache = @{}

function Get-MoeStoredMentionRecord {
    param([string]$ProjectPath, [string]$Channel, [string]$MessageId)
    if (-not $MessageId) { return @{ ok = $false; reason = 'MOE_MENTION_ID_MISSING' } }
    # The channel id reaches a path join. It is whitelisted rather than
    # sanitised, because sanitising invites an escape: a crafted id like
    # "../../../etc/passwd" or an absolute path must be refused outright, not
    # rewritten. Real ids are "chan-<hex>".
    if (-not $Channel -or ($Channel -notmatch '^[A-Za-z0-9_-]+$')) {
        return @{ ok = $false; reason = 'MOE_MENTION_CHANNEL_UNSAFE' }
    }
    if (-not $script:MoeMentionStoreCache.ContainsKey($Channel)) {
        $script:MoeMentionStoreCache[$Channel] = $null
        $storePath = Join-Path (Join-Path (Join-Path $ProjectPath '.moe') 'messages') "$Channel.jsonl"
        # Test-Path then read is a TOCTOU window; the try/catch is what actually
        # decides, so a file deleted in between still lands on the same code.
        if (Test-Path -LiteralPath $storePath) {
            try {
                $records = @{}
                foreach ($line in [System.IO.File]::ReadAllLines($storePath, [System.Text.UTF8Encoding]::new($false))) {
                    if (-not $line) { continue }
                    # A partial trailing line from a concurrent append simply
                    # fails to parse and is skipped -- the mention then fails
                    # CLOSED to a marker rather than being served half a body.
                    try { $rec = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
                    # PowerShell 6+ auto-converts ISO strings to DateTime. Read
                    # the original token with its bundled JSON reader so the
                    # canonical offset/precision survives on old 7.x too.
                    if ($rec.timestamp -is [datetime]) {
                        $reader = [Newtonsoft.Json.JsonTextReader]::new([System.IO.StringReader]::new($line))
                        try {
                            $reader.DateParseHandling = [Newtonsoft.Json.DateParseHandling]::None
                            $raw = [Newtonsoft.Json.Linq.JObject]::Load($reader)
                            $rec.timestamp = [string]$raw['timestamp']
                        } finally { $reader.Close() }
                    }
                    if ($rec -and $rec.id -is [string]) { $records[$rec.id] = $rec }
                }
                $script:MoeMentionStoreCache[$Channel] = $records
            } catch {
                $script:MoeMentionStoreCache[$Channel] = $null
            }
        }
    }
    $store = $script:MoeMentionStoreCache[$Channel]
    if ($null -eq $store) { return @{ ok = $false; reason = 'MOE_MENTION_STORE_UNREADABLE' } }
    if (-not $store.ContainsKey($MessageId)) { return @{ ok = $false; reason = 'MOE_MENTION_ID_NOT_IN_STORE' } }
    $rec = $store[$MessageId]
    if ($rec.content -isnot [string]) {
        return @{ ok = $false; reason = 'MOE_MENTION_CONTENT_MISSING' }
    }
    return @{ ok = $true; content = $rec.content; sender = $rec.sender; channel = $rec.channel; timestamp = $rec.timestamp }
}

function New-MoeVerifiedMention {
    param([string]$ProjectPath, $Message)
    $stored = Get-MoeStoredMentionRecord -ProjectPath $ProjectPath -Channel $Message.channel -MessageId $Message.id
    # Identity comes from the store too, not just the body. An RPC response that
    # lied about `sender` could otherwise put words in a named teammate's mouth
    # while every byte of the body verified clean.
    $senderOut = if ($stored.ok -and $stored.sender -is [string]) { $stored.sender } else { $Message.sender }
    $channelOut = if ($stored.ok -and $stored.channel -is [string]) { $stored.channel } else { $Message.channel }
    # Historical messages need their stored time, never the RPC's claim of
    # freshness. Unavailable/non-string metadata remains explicitly unknown.
    $timestampOut = if ($stored.ok -and $stored.timestamp -is [string]) { $stored.timestamp } else { $null }
    if ($stored.ok) {
        $body = $stored.content
        $rpcBody = if ($Message.content -is [string]) { $Message.content } else { '' }
        # The daemon ends a cut copy with U+2026 and sets contentTruncated, so only
        # the copy without that mark can be a prefix of the stored body.
        $cutBody = if ($Message.contentTruncated -eq $true -and $rpcBody.EndsWith([string][char]0x2026, [System.StringComparison]::Ordinal)) { $rpcBody.Substring(0, $rpcBody.Length - 1) } else { $rpcBody }
        if ($body -eq $rpcBody) {
            $prov = 'VERIFIED'
        } elseif ($cutBody.Length -gt 0 -and $body.StartsWith($cutBody, [System.StringComparison]::Ordinal)) {
            # chat_read truncates at maxContentChars (default 1000). That is a
            # legitimate transform, but delivering silently-truncated bytes as
            # "the message" is the same defect wearing a different hat, so the
            # DECISION is: deliver the FULL stored body and label the RPC's copy
            # as truncated. The store is being read anyway.
            $prov = 'VERIFIED_RPC_TRUNCATED'
        } else {
            $prov = 'MOE_MENTION_CONTENT_DIVERGED'
        }
    } else {
        $body = "$script:MoeMentionFailedMarker reason=$($stored.reason) id=$($Message.id) channel=$($Message.channel)"
        $prov = $stored.reason
    }
    return [ordered]@{
        id         = $Message.id
        channel    = $channelOut
        sender     = $senderOut
        timestamp  = $timestampOut
        content    = $body
        provenance = $prov
    }
}

function New-MoeMentionFailure {
    param([string]$Reason)
    return [ordered]@{
        id         = 'unknown'
        channel    = 'unknown'
        sender     = 'moe-agent'
        content    = "$script:MoeMentionFailedMarker reason=$Reason id=unknown channel=unknown"
        provenance = $Reason
    }
}

function ConvertTo-MoeFencedJson {
    param([string]$Json)
    # JSON's structural syntax uses no '<', no '>' and no non-ASCII, so those
    # can only have come from a string VALUE. Escaping them as \uXXXX is
    # lossless -- a JSON reader decodes them back to the same characters -- but
    # it removes two hazards from the RAW prompt text a model reads: a body
    # containing "</routed_mentions>" can no longer close the fence and land
    # instruction text OUTSIDE the block (measured: it did), and a non-ASCII
    # body can no longer be mangled by a console code page on the way out.
    $sb = [System.Text.StringBuilder]::new($Json.Length)
    foreach ($ch in $Json.ToCharArray()) {
        $code = [int]$ch
        if ($ch -eq '<' -or $ch -eq '>' -or $code -gt 126) {
            [void]$sb.AppendFormat('\u{0:x4}', $code)
        } else {
            [void]$sb.Append($ch)
        }
    }
    return $sb.ToString()
}

# The CLI invocation below blocks this process for the CLI's entire runtime
# with no interleaved activity of our own. moe-proxy opens a fresh connection
# per RPC call rather than holding one for the CLI's lifetime (see
# WebSocketServer.cleanupMcpWorkers's comment on why TCP-close can't mean
# "agent died"), so the daemon's ONLY liveness signal is "did this worker call
# a moe.* tool recently." A long silent local step (a build, a full test run)
# can go quiet longer than the 30-min REVIEW self-heal window even while the
# CLI is very much still running and about to call qa_approve/qa_reject — the
# self-heal then yanks the task out from under a live session. This sidecar
# pings moe.heartbeat on a timer from a SEPARATE process (Start-Job) so a
# genuinely-alive-but-quiet session keeps its task. Bounded by MaxDurationSec
# so a truly-hung CLI still eventually goes stale — this extends the
# self-heal's patience window, it does not defeat it.
function Start-HeartbeatSidecar {
    param(
        [Parameter(Mandatory = $true)][string]$ProxyScript,
        [Parameter(Mandatory = $true)][string]$ProjectPath,
        [Parameter(Mandatory = $true)][string]$WorkerId
    )
    if ($env:MOE_DISABLE_HEARTBEAT -eq '1') { return $null }
    # A timed-out stop retains the exact job object. Never overwrite it with
    # another helper, even though post-flight/CLI dispatch may continue.
    if ($script:CurrentHeartbeatJob) {
        Stop-HeartbeatSidecar
        if ($script:CurrentHeartbeatJob) { return $null }
    }
    $intervalSec = 60
    if ($env:MOE_HEARTBEAT_INTERVAL_SEC -match '^\d+$') { $intervalSec = [int]$env:MOE_HEARTBEAT_INTERVAL_SEC }
    # Default 24h, and the loop below also stops the moment this wrapper
    # process is gone. The old 2h ceiling silently ended the heartbeat under
    # every long LIVE session (a governor's chat_wait loop, an architect
    # planning several rows in one CLI, a QA mid-review): measured 2026-09-06,
    # two architects' lastActivityAt froze at exactly launch+2h and the
    # governor seat was deleted by the stale sweep twice while its CLI was
    # running. The daemon never auto-releases WORKING/PLANNING on idle, so a
    # longer heartbeat defeats nothing; it only stops live seats being reaped.
    $maxDurationSec = 86400
    if ($env:MOE_HEARTBEAT_MAX_DURATION_SEC -match '^\d+$') { $maxDurationSec = [int]$env:MOE_HEARTBEAT_MAX_DURATION_SEC }

    # This runner's identity, for the reattach below: the job is a separate
    # process and sees none of this script's variables.
    $pin = @{ RunnerId = [string]$script:MoeRunnerId; ProcessStartedAt = [string]$script:MoeProcessStartedAt; Host = [string]$script:MoeHost
        AccountId = [string]$script:AccountLeasedId; AccountSampleFile = [string]$script:AccountSampleFile; Node = [string]$script:MoeNode }
    try {
        $script:CurrentHeartbeatJob = Start-Job -Name "moe-heartbeat-$WorkerId" -ScriptBlock {
            param($ProxyScript, $ProjectPath, $WorkerId, $IntervalSec, $MaxDurationSec, $WrapperPid, $Pin)
            if ($Pin.Node) { Set-Alias -Name node -Value $Pin.Node }
            $env:MOE_PROJECT_PATH = $ProjectPath
            # One tools/call through a fresh proxy: @{ Value = <parsed reply> }, or
            # @{ Refused = <codeName> } for a daemon refusal, or $null.
            function Send-SidecarRpc([string]$Name, [hashtable]$Arguments) {
                $rpc = @{ jsonrpc = "2.0"; id = 1; method = "tools/call"; params = @{ name = $Name; arguments = $Arguments } } | ConvertTo-Json -Depth 8 -Compress
                $lines = @($rpc | & node $ProxyScript 2>&1 | ForEach-Object { "$_" })
                for ($i = $lines.Count - 1; $i -ge 0; $i--) {
                    try { $d = $lines[$i] | ConvertFrom-Json -ErrorAction Stop } catch { continue }
                    if ($d.error) { if ($d.error.data.codeName) { return @{ Refused = [string]$d.error.data.codeName } }; return $null }
                    if ($d.result.content) { return @{ Value = ($d.result.content[0].text | ConvertFrom-Json -ErrorAction Stop) } }
                }
                return $null
            }
            $refused = [Collections.Generic.HashSet[string]]::new(); $noted = @{}; $sentSample = ''
            $deadline = (Get-Date).AddSeconds($MaxDurationSec)
            while ((Get-Date) -lt $deadline) {
                Start-Sleep -Seconds $IntervalSec
                # The wrapper that owns this job is gone (TerminateProcess leaves
                # no finally): stop heartbeating on behalf of a dead seat.
                if ($WrapperPid -and -not (Get-Process -Id $WrapperPid -ErrorAction SilentlyContinue)) { break }
                # Mid-run usage of the leased account, so the next lease sees a
                # window crossing the switch percent before this run ends.
                if ($Pin.AccountId) {
                    try {
                        $sample = [IO.File]::ReadAllText($Pin.AccountSampleFile)
                        if ($sample -and $sample -cne $sentSample) {
                            $usage = $sample | ConvertFrom-Json -ErrorAction Stop
                            if ([string]$usage.accountId -ceq $Pin.AccountId) {
                                $sent = Send-SidecarRpc 'moe.report_account_usage' @{ workerId = $WorkerId; accountId = $Pin.AccountId
                                    windows = $usage.windows; refused = ($usage.refused -eq $true) }
                                if ($sent -and $sent.Value) { $sentSample = $sample }
                            }
                        }
                    } catch {}
                }
                # A daemon restart parked this seat's attempt: the one the
                # wrapper pinned at claim time, or one the agent claimed inside
                # its session (moe-proxy stamps that claim with this wrapper's
                # identity). Reattach the attempt the answer names, with the
                # generation its record carries (the answer has none); the
                # daemon's identity check decides whether it is this process's.
                # Any other reason, or no identity to present, names nothing this
                # process may reattach: say so once. A refusal never heals, so it
                # is not asked again on every later ping. Lines surface when
                # Stop-HeartbeatSidecar receives the job.
                try {
                    $beat = Send-SidecarRpc 'moe.heartbeat' @{ workerId = $WorkerId }
                    if (-not ($beat -and $beat.Value -and $beat.Value.reattachRequired -eq $true)) { continue }
                    $reason = [string]$beat.Value.reason
                    if ($reason -ceq 'attempt-reconciling' -and $Pin.ProcessStartedAt) {
                        $id = [string]$beat.Value.attemptId
                        if ($id -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or $refused.Contains($id)) { continue }
                        $a = [IO.File]::ReadAllText((Join-Path $ProjectPath ".moe/attempts/$id.json")) | ConvertFrom-Json -ErrorAction Stop
                        $tid = [string]$a.taskId; $g = $a.generation
                        if ([string]$a.id -cne $id -or [string]$a.workerId -cne $WorkerId -or [string]$a.phase -cne 'reconciling' -or
                            -not (($g -is [int] -or $g -is [long]) -and $g -gt 0 -and $g -le 9007199254740991) -or $tid -cnotmatch '^[A-Za-z0-9_-]{1,128}$') { continue }
                        $r = Send-SidecarRpc 'moe.reattach_attempt' @{ taskId = $tid; workerId = $WorkerId; runnerId = $Pin.RunnerId
                            attemptId = $id; generation = $g; processStartedAt = $Pin.ProcessStartedAt; host = $Pin.Host }
                        if ($r -and $r.Value -and $r.Value.success -eq $true -and $r.Value.phase -ceq 'running') {
                            "[reattach] attempt $id (generation $g) on task $tid is running again after a daemon restart."
                        } elseif ($r -and $r.Refused) {
                            [void]$refused.Add($id)
                            "[reattach] moe.reattach_attempt refused for attempt $id ($($r.Refused)); not retrying it."
                        } else { "[WARN] moe.reattach_attempt got no answer for attempt $id; retrying later." }
                    } elseif (-not $noted.ContainsKey($reason)) {
                        $noted[$reason] = $true
                        "[reattach] heartbeat asks for reattachment ($reason) but this seat owns no reconciling attempt this wrapper can reattach; nothing to reattach."
                    }
                } catch {}
            }
        } -ArgumentList $ProxyScript, $ProjectPath, $WorkerId, $intervalSec, $maxDurationSec, $PID, $pin
        return $script:CurrentHeartbeatJob
    } catch {
        Write-Host "[WARN] Failed to start heartbeat sidecar: $_ — a long silent verification step risks REVIEW self-heal eviction." -ForegroundColor Yellow
        return $null
    }
}

# Stops whatever heartbeat job is currently tracked in $script:CurrentHeartbeatJob
# (set by Start-HeartbeatSidecar). No param: this is also called from
# Invoke-MoeDeregister's async Ctrl+C/exit handler, which has no local
# reference to the job — only the script-scoped one.
function Stop-HeartbeatSidecar {
    if (-not $script:CurrentHeartbeatJob) { return }
    $ownedJob = $script:CurrentHeartbeatJob
    # PSRemotingJob has no StopJobAsync (including pwsh 7). Run its synchronous
    # StopJob in a dedicated runspace and bound OUR wait. Keep the pipeline
    # and exact job object on timeout: disposing/removing a live job can block
    # too, and spawning a new stop thread on each retry leaks threads.
    if (-not $script:HeartbeatStopper) {
        $pipeline = [PowerShell]::Create()
        try {
            $null = $pipeline.AddScript('param($ownedJob) $ownedJob.StopJob()').AddArgument($ownedJob)
            $pending = $pipeline.BeginInvoke()
            $script:HeartbeatStopper = @{ Job = $ownedJob; Pipeline = $pipeline; Pending = $pending }
        } catch {
            $pipeline.Dispose()
            Write-Host "[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: could not request owned job stop; retaining ownership. $_" -ForegroundColor Yellow
            return
        }
    }
    $stopper = $script:HeartbeatStopper
    if ($stopper.Job -ne $ownedJob) {
        Write-Host '[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: job ownership changed; no unrelated job will be stopped.' -ForegroundColor Yellow
        return
    }
    if (-not $stopper.Pending.AsyncWaitHandle.WaitOne(2000)) {
        Write-Host '[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: owned job stop pending; retaining ownership, not blocking post-flight or starting a duplicate. Task and lease unchanged.' -ForegroundColor Yellow
        return
    }
    try { $null = $stopper.Pipeline.EndInvoke($stopper.Pending) } catch {}
    $stopper.Pipeline.Dispose()
    $script:HeartbeatStopper = $null
    if ([string]$ownedJob.State -notin @('Completed', 'Failed', 'Stopped')) {
        Write-Host '[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: owned job is not terminal; retaining ownership.' -ForegroundColor Yellow
        return
    }
    # The sidecar's own lines (a reattach and its outcome) are buffered in the job.
    # Read the child job's output, not Receive-Job: on Windows PowerShell 5.1 that
    # throws "The Persistence Path does not exist" when the profile path is absent.
    try { @($ownedJob.ChildJobs | ForEach-Object { $_.Output }) | ForEach-Object { Write-Host ([string]$_) } } catch {}
    try { Remove-Job -Job $ownedJob -ErrorAction SilentlyContinue | Out-Null } catch {}
    $script:CurrentHeartbeatJob = $null
}

function Invoke-PostFlight {
    $exitCode = if ($null -ne $script:CliExitCode) { [int]$script:CliExitCode } elseif ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }

    if (-not $preflightOk -or [string]::IsNullOrWhiteSpace($preflightTaskId)) {
        return
    }

    # Session handoff is no longer persisted by the wrapper: cross-session memory
    # now lives in Serena (the agent writes a `task-<id>-handoff` note before it
    # stops). The post-flight chat message below remains the session-ended signal.
    if ($generalChannelId) {
        # Landing summary appended so the session-ended line doubles as the
        # commit evidence: commit=<sha|none> kind=<k> paths=<n> inferred=<m>
        # unattributed=<u> (identical shape in moe-agent.sh).
        $landingSummary = "commit=none kind=none paths=0 inferred=0 unattributed=0"
        $ll = $script:MoeLastLanding
        if ($ll) {
            $llSha = if ($ll.Sha) { $ll.Sha } else { 'none' }
            $landingSummary = "commit=$llSha kind=$($ll.Kind) paths=$($ll.PathCount) inferred=$($ll.InferredCount) unattributed=$($ll.UnattributedCount)"
            if ($ll.Outcome -ne 'committed' -and $ll.Code) { $landingSummary += " outcome=$($ll.Outcome) code=$($ll.Code)" }
            # Own contested paths the landing held back (sh twin): visible before QA.
            if ($ll.Held) { $landingSummary += " held=$($ll.Held)" }
        }
        $content = "$Role session ended: task=$preflightTaskId (CLI exit=$exitCode) $landingSummary"
        try {
            $result = Invoke-MoeRpc -Tool "chat_send" -Args @{
                channel  = $generalChannelId
                workerId = $WorkerId
                content  = $content
            }
            if ($null -eq $result) { Write-Warning "post-flight chat_send failed" }
        } catch {
            Write-Warning "post-flight chat_send failed: $_"
        }
    }
}

# ============================================================================
# Land-on-every-exit: baseline / attribution / temp-index landing helpers.
#
# Every helper RETURNS a value and never `break`s or `continue`s: PowerShell
# leaks those to the nearest loop in the CALLER (the wrapper's do/while), so a
# helper that `continue`d would silently skip the rest of the iteration. The
# loop body decides on `$result.StopLoop`. Every native git call runs inside an
# $ErrorActionPreference='Continue' region with $LASTEXITCODE read immediately
# (Windows PowerShell 5.1 turns native stderr into a terminating error under
# 'Stop', even with 2>$null). $env:GIT_INDEX_FILE is set only around one
# plumbing call at a time and removed in a finally — a leak would make every
# later git call (including the CLI's own) use the temp index.
#
# Reason codes, banners, settings keys and env names below are spelled
# IDENTICALLY in moe-agent.sh (scripts/tests/parity-check.ps1 greps both).
# ============================================================================
$script:MoeCaseFoldPaths = $true
if ($PSVersionTable.PSVersion.Major -ge 6) {
    $script:MoeCaseFoldPaths = [bool]($IsWindows -or $IsMacOS)
}
$script:MoeLastLanding = $null
$script:MoeTeardownDone = $false
$script:MoeToolWritten = @{}
$script:MoeToolPending = [hashtable]::new([StringComparer]::Ordinal)
$script:MoeToolSettled = [hashtable]::new([StringComparer]::Ordinal)
$script:MoeToolHarvestSaturated = $false
# This session's pre-flight P rows (Invoke-MoePreflightBaseline); $null = none.
$script:MoePreflightEvidence = $null
# This session's whole pre-flight dirty snapshot as a key set; $null = none.
$script:MoePreflightDirty = $null

function Get-MoePathKey([string]$Path) {
    if ($script:MoeCaseFoldPaths) { return $Path.ToLowerInvariant() }
    return $Path
}

function Get-MoeProp($Obj, [string]$Name) {
    if ($null -eq $Obj) { return $null }
    if ($Obj -is [System.Collections.IDictionary]) {
        if ($Obj.Contains($Name)) { return $Obj[$Name] }
        return $null
    }
    $p = $Obj.PSObject.Properties[$Name]
    if ($p) { return $p.Value }
    return $null
}

# Emits the strings one by one (normal pipeline unrolling); callers wrap the
# call in @(...) to collect. A `,$out` return + @(call) would NEST the array.
function Get-MoeStringList($Value) {
    if ($null -eq $Value) { return }
    if ($Value -is [string]) { if ($Value) { Write-Output $Value }; return }
    foreach ($v in @($Value)) { if ($v -is [string] -and $v) { Write-Output $v } }
}

# Mirrors daemon util/affectedFiles.ts normalizeAffectedFile: backslashes ->
# '/', leading './' stripped, '.'/empty segments dropped; absolute or
# traversing paths yield '' (never staged).
function ConvertTo-MoeNormalPath([string]$Raw) {
    if ($null -eq $Raw) { return '' }
    $t = $Raw.Trim()
    if (-not $t) { return '' }
    $p = $t -replace '\\', '/'
    if ($p.StartsWith('./')) { $p = $p.Substring(2) }
    if ($p.StartsWith('/') -or ($p -match '^[A-Za-z]:/')) { return '' }
    $segs = @($p -split '/' | Where-Object { $_ -ne '' -and $_ -ne '.' })
    foreach ($s in $segs) { if ($s -eq '..') { return '' } }
    return ($segs -join '/')
}

# ROOT-relative declared path -> TOP-relative (REL is `git rev-parse --show-prefix`).
function ConvertTo-MoeTopPath([string]$RootRelative, [string]$Rel) {
    $n = ConvertTo-MoeNormalPath $RootRelative
    if (-not $n) { return '' }
    return "$Rel$n"
}

function ConvertTo-MoeTopPathFromAbsolute([string]$Absolute, [string]$Top) {
    if (-not $Absolute -or -not $Top) { return '' }
    $a = ($Absolute -replace '\\', '/')
    $t = ($Top -replace '\\', '/').TrimEnd('/')
    if ($a.Length -le ($t.Length + 1)) { return '' }
    if ((Get-MoePathKey $a).StartsWith((Get-MoePathKey ($t + '/')))) {
        return (ConvertTo-MoeNormalPath $a.Substring($t.Length + 1))
    }
    return ''
}

function Test-MoeAbsolutePath([string]$P) {
    return ($P -match '^[A-Za-z]:[\\/]' -or $P.StartsWith('/') -or $P.StartsWith('\\'))
}

# TOP-relative path -> ROOT-relative for the daemon ledger (REL stripped) —
# the exact root_rel logic of the sh twin's record_commit_rpc. Declarations
# round-trip through get_commit_scope as ROOT-relative, so every path list a
# record_commit carries must be ROOT-relative too or a nested project
# (ROOT != TOP) re-prefixes REL onto an already-REL-prefixed path.
function ConvertTo-MoeRootRelative([string]$TopPath, [string]$Rel) {
    if (-not $Rel) { return $TopPath }
    if ((Get-MoePathKey $TopPath).StartsWith((Get-MoePathKey $Rel))) { return $TopPath.Substring($Rel.Length) }
    return $TopPath
}

# One project.json read. Explicit-false semantics for the booleans that
# default on (as autoCommit always had); commitHooks defaults OFF and needs an
# explicit true. Env overrides last. A key left out takes its default.
# settingsReadable is $true only when the file parsed as a JSON object whose
# settings value is absent, null or an object; a file that is missing,
# unreadable, not JSON or not a JSON object, or whose settings value is present
# and not an object, is unreadable (the worktree completion refuses to land).
function Read-MoeCommitSettings {
    $s = @{
        autoCommit = $true; checkpointCommits = $true; checkpointPush = $true
        commitBoardState = $true; commitHooks = $false
        undeclared = 'solo'; contested = 'skip-untouched'; exclude = @()
        qualityGate = ''; qualityGateScope = 'epicFinal'; consolidationBranch = ''; configuredGate = ''
        settingsReadable = $false
    }
    $projJsonPath = Join-Path $moeDir "project.json"
    if (Test-Path -LiteralPath $projJsonPath) {
        try {
            $cfg = Get-Content -Raw -LiteralPath $projJsonPath | ConvertFrom-Json
            # Properties, not Get-MoeProp (its return unrolls arrays), and the full type name:
            # the [PSCustomObject] accelerator means PSObject and matches wrapped scalars.
            $obj = $cfg -is [System.Management.Automation.PSCustomObject]
            $sp = if ($obj) { $cfg.PSObject.Properties['settings'] } else { $null }
            $s.settingsReadable = $obj -and ($null -eq $sp -or $null -eq $sp.Value -or $sp.Value -is [System.Management.Automation.PSCustomObject])
            $st = Get-MoeProp $cfg 'settings'
            if ($st) {
                foreach ($k in @('autoCommit', 'checkpointCommits', 'checkpointPush', 'commitBoardState')) {
                    $v = Get-MoeProp $st $k
                    if ($null -ne $v -and $v -eq $false) { $s[$k] = $false }
                }
                $ch = Get-MoeProp $st 'commitHooks'
                if ($null -ne $ch -and $ch -eq $true) { $s.commitHooks = $true }
                $attr = Get-MoeProp $st 'attribution'
                if ($attr) {
                    $u = Get-MoeProp $attr 'undeclared'
                    if ($u -is [string] -and (@('solo', 'never', 'always') -contains $u)) { $s.undeclared = $u }
                    $c = Get-MoeProp $attr 'contested'
                    if ($c -is [string] -and (@('commit', 'skip', 'skip-untouched') -contains $c)) { $s.contested = $c }
                    $s.exclude = @(Get-MoeStringList (Get-MoeProp $attr 'exclude'))
                }
                $qg = Get-MoeProp $st 'qualityGate'
                # Trimmed here and only here, as the sh twin's settings reader and
                # delivery/policy.ts do: a blank value is no gate, and the command the
                # gate runs and records is the canonical one the policy matches on.
                if ($qg -is [string]) { $s.qualityGate = $qg.Trim() }
                if ((Get-MoeProp $st 'qualityGateScope') -eq 'everyTask') { $s.qualityGateScope = 'everyTask' }
                $cb = Get-MoeProp $st 'consolidationBranch'
                # A literal branch name doubles as the peel target; a pattern
                # (contains '*') is a policy glob, never a checkout target.
                if ($cb -is [string] -and $cb.Trim() -and $cb.IndexOf('*') -lt 0) { $s.consolidationBranch = $cb.Trim() }
            }
        } catch {
            # Malformed project.json — defaults stand.
        }
    }
    if ($env:MOE_ATTRIBUTION -eq 'declared') { $s.undeclared = 'never' }
    # configuredGate ignores MOE_DISABLE_QUALITY_GATE: a worktree landing gates on it or
    # refuses (WT-10); the shared gate keeps the opt-out (twin: read_commit_settings).
    $s.configuredGate = $s.qualityGate
    if ($env:MOE_DISABLE_QUALITY_GATE -eq '1') { $s.qualityGate = '' }
    if ($env:MOE_DISABLE_CHECKPOINT -eq '1') { $s.checkpointCommits = $false }
    return $s
}

# Probe the repo INSIDE an EAP='Continue' region (the old bare probe died on
# PS 5.1 in a non-git tree). Returns @{Top; GitDir; Rel} or $null.
function Get-MoeGitTop {
    $prev = $ErrorActionPreference
    $encoding = [Console]::OutputEncoding
    $ErrorActionPreference = 'Continue'
    try {
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        $top = & git -C $projectPath rev-parse --show-toplevel 2>$null
        $rc = $LASTEXITCODE
        if ($rc -ne 0 -or -not $top) { return $null }
        $top = "$top".Trim()
        $gitDir = & git -C $projectPath rev-parse --absolute-git-dir 2>$null
        $rc = $LASTEXITCODE
        if ($rc -ne 0 -or -not $gitDir) { return $null }
        $rel = & git -C $projectPath rev-parse --show-prefix 2>$null
        $rc = $LASTEXITCODE
        if ($rc -ne 0) { $rel = '' }
        $rel = if ($rel) { "$rel".Trim() } else { '' }
        # Moe's delivery records hold SHA-1 ids only: a sha256 repository lands
        # nothing, exactly as a no-git one, and the wrapper says so once (a hot
        # reload starts over). See docs/CONFIGURATION.md autoCommit. Any other
        # answer proceeds: a git older than 2.29 echoes the unknown flag back,
        # and it cannot open a sha256 repository anyway. Twin: git_top.
        $format = & git -C $projectPath rev-parse --show-object-format 2>$null
        if ("$format".Trim() -ceq 'sha256') {
            if (-not $script:MoeObjectFormatWarned) {
                $script:MoeObjectFormatWarned = $true
                Write-Host "[WARN] MOE_COMMIT_REFUSED_OBJECT_FORMAT: $top uses the sha256 object format; Moe's delivery records hold SHA-1 ids only, so this seat lands nothing there, as in a no-git project." -ForegroundColor Yellow
            }
            return $null
        }
        return @{ Top = $top; GitDir = "$gitDir".Trim(); Rel = $rel }
    } catch {
        return $null
    } finally {
        [Console]::OutputEncoding = $encoding
        $ErrorActionPreference = $prev
    }
}

# Every git call in the landing path goes through here: -C TOP, optional
# temp index (set for THIS call only), output + rc captured separately.
function Invoke-MoeGit {
    param(
        [Parameter(Mandatory = $true)][string]$Top,
        [Parameter(Mandatory = $true)][string[]]$GitArgs,
        [string]$IndexFile = '',
        [switch]$MergeStderr
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $prevIdx = $env:GIT_INDEX_FILE
    $encoding = [Console]::OutputEncoding
    if ($IndexFile) { $env:GIT_INDEX_FILE = $IndexFile }
    $out = @()
    $rc = 255
    try {
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        if ($MergeStderr) {
            $raw = & git -C $Top @GitArgs 2>&1
        } else {
            $raw = & git -C $Top @GitArgs 2>$null
        }
        $rc = $LASTEXITCODE
        $out = @($raw | ForEach-Object { "$_" })
    } catch {
        $out = @("$_")
        $rc = 255
    } finally {
        if ($IndexFile) {
            if ($null -ne $prevIdx) { $env:GIT_INDEX_FILE = $prevIdx } else { Remove-Item Env:\GIT_INDEX_FILE -ErrorAction SilentlyContinue }
        }
        [Console]::OutputEncoding = $encoding
        $ErrorActionPreference = $prev
    }
    return @{ Out = $out; Rc = $rc }
}

# $true when refs/heads/moe/task/$TaskId is fully landed in $Ref: merging it
# into $Ref writes $Ref's own tree (design §1.7). Ancestry cannot be the test,
# because a worktree completion lands as a squash commit. Any failure (git <
# 2.38, an unknown ref, a conflict) is $false, not landed. WT-14 reuses it with
# $Ref = refs/heads/<target>. Twin: task_branch_landed.
function Test-MoeTaskBranchLanded([string]$Top, [string]$Ref, [string]$TaskId) {
    $merged = Invoke-MoeGit -Top $Top -GitArgs @('merge-tree', '--write-tree', $Ref, "refs/heads/moe/task/$TaskId")
    if ($merged.Rc -ne 0) { return $false }
    $tree = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--verify', '--quiet', "$Ref^{tree}")
    if ($tree.Rc -ne 0) { return $false }
    $t = "$(@($tree.Out) | Select-Object -First 1)"
    return ($t.Length -gt 0 -and "$(@($merged.Out) | Select-Object -First 1)" -ceq $t)
}

# Refuse this worker seat before any CLI launch: print the code, park the task
# with one moe.report_blocked, stop the sidecar and exit 1 (the pass's finally
# deregisters, as for MOE_CLI_ARGV_REJECTED). `exit` is flow control, so no
# catch swallows it. Twin: worktree_stop.
function Stop-MoeWorktreeSeat([string]$Code, [string]$Detail) {
    Write-Host "[ERROR] ${Code}: $Detail" -ForegroundColor Red
    $blocked = $null
    try { $blocked = Invoke-MoeRpc -Tool 'report_blocked' -Args @{ taskId = $preflightTaskId; workerId = $WorkerId; reason = "${Code}: $Detail" } } catch { $blocked = $null }
    if ($null -eq $blocked) { Write-Host "[WARN] moe.report_blocked failed for $preflightTaskId; the seat stops anyway." -ForegroundColor Yellow }
    Stop-HeartbeatSidecar
    exit 1
}

# Twin: vm_route_worktree_mode (including WT-19's qualityGate-aware default).
function Get-MoeVmRouteWorktreeMode {
    try {
        $projectData = Get-Content -LiteralPath (Join-Path $moeDir 'project.json') -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        if ($projectData -isnot [System.Management.Automation.PSCustomObject]) { throw 'not an object' }
        $settings = $projectData.settings
        if ($settings -isnot [System.Management.Automation.PSCustomObject]) { $settings = [pscustomobject]@{} }
        $mode = $settings.PSObject.Properties['worktreeMode']
        if ($null -eq $mode) {
            # JS trim whitespace, not .NET Trim (which also strips U+0085).
            $ws = [char[]]@(9, 10, 11, 12, 13, 32, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)
            if ($settings.qualityGate -is [string] -and $settings.qualityGate.Trim($ws).Length -gt 0) { return 'on' }
            return "is unset, which resolves to 'off' while settings.qualityGate is blank"
        }
        if ($mode.Value -is [string] -and $mode.Value -ceq 'on') { return 'on' }
        if ($mode.Value -is [string] -and $mode.Value -ceq 'off') { return "is 'off'" }
        $json = if ($null -eq $mode.Value) { 'null' } else { ConvertTo-Json -InputObject $mode.Value -Depth 100 -Compress }
        # 5.1 HTML-escapes <, >, &, apostrophes; json.dumps leaves them literal.
        # Consume escaped backslashes too, so a literal "\u003c" stays literal.
        $json = [regex]::Replace($json, '\\(?:u([0-9a-fA-F]{4})|.)', {
            param($m)
            if ($m.Groups[1].Success) {
                $n = [Convert]::ToInt32($m.Groups[1].Value, 16)
                if ($n -ge 32 -and $n -lt 127 -and $n -ne 34 -and $n -ne 92) { return [string][char]$n }
            }
            return $m.Value
        })
        # json.dumps uses ASCII escapes for non-ASCII characters.
        $json = [regex]::Replace($json, '[^\x00-\x7f]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
        $shown = ConvertTo-MoeVmRoutePrintable $json
        return ('is invalid ({0})' -f $shown.Substring(0, [Math]::Min(60, $shown.Length)))
    } catch { return 'cannot be read (.moe/project.json is missing or not a JSON object)' }
}

# Twin: vm_route_profile_refusal. Use JSON.parse on the original UTF-8 bytes:
# ConvertFrom-Json alone can accept non-JSON constants and Get-Content strips BOMs.
function Get-MoeVmRouteProfileRefusal {
    $unreadable = 'cannot be read (.moe/project.json is missing or not a JSON object)'
    $readProfile = @'
const fs = require('node:fs');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
try {
    const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const project = JSON.parse(utf8.decode(fs.readFileSync(process.argv[2])));
    if (!isObject(project)) throw new Error('not an object');
    const settings = project.settings;
    const profile = {};
    if (isObject(settings) && Object.hasOwn(settings, 'executionProfile')) {
        profile.executionProfile = typeof settings.executionProfile === 'string' ? settings.executionProfile : null;
    }
    process.stdout.write(JSON.stringify(profile));
} catch { process.exitCode = 1; }
'@
    try {
        $node = if ($script:MoeNode) { $script:MoeNode } else { 'node' }
        $json = $readProfile | & $node - (Join-Path $moeDir 'project.json') 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $json) { return $unreadable }
        $profile = ($json | ConvertFrom-Json -ErrorAction Stop).PSObject.Properties['executionProfile']
    } catch { return $unreadable }
    if ($null -eq $profile) { return }
    if ($profile.Value -is [string]) {
        # Profile names are ordinal: even -ceq ignores some characters.
        if ($profile.Value.Equals('verified-local')) { return "is 'verified-local'" }
        if ($profile.Value.Equals('legacy') -or $profile.Value.Equals('observe')) { return }
    }
    return 'is invalid'
}

# Twin: verified_local_gate's Python str.isprintable cleaner; preserve Unicode
# letters (including surrogate pairs), replacing controls/separators except space.
function ConvertTo-MoeVmRoutePrintable([string]$Value) {
    $clean = [Text.StringBuilder]::new()
    for ($i = 0; $i -lt $Value.Length; $i++) {
        $category = [Globalization.CharUnicodeInfo]::GetUnicodeCategory($Value, $i).ToString()
        $width = if ([char]::IsSurrogatePair($Value, $i)) { 2 } else { 1 }
        $part = $Value.Substring($i, $width)
        if ($part -cne ' ' -and $category -match '^(Control|Format|Surrogate|PrivateUse|OtherNotAssigned|.*Separator)$') { $part = '?' }
        [void]$clean.Append($part)
        $i += $width - 1
    }
    return $clean.ToString()
}

# Twin: verified_local_refuse. Keep WorkerId for the loop's finally deregistration.
function Stop-MoeVerifiedLocalSeat([string]$Code, [string]$Detail) {
    [Console]::Error.WriteLine("[ERROR] ${Code}: $Detail")
    exit 1
}

# Twin: verified_local_gate, without its sh-only WSL refusal.
function Invoke-MoeVerifiedLocalGate {
    $profile = ''
    try {
        $reply = Invoke-MoeRpc -Tool 'get_execution_readiness' -Args @{} 6>$null
        if ($reply -isnot [System.Management.Automation.PSCustomObject]) { throw 'missing readiness reply' }
        $names = @($reply.PSObject.Properties.Name)
        if ($names -cnotcontains 'profile' -or $names -cnotcontains 'ready' -or $names -cnotcontains 'missingCapabilities') { throw 'missing readiness field' }
        if ($reply.profile -isnot [string] -or $reply.ready -isnot [bool]) { throw 'invalid readiness field' }
        # RAW property access: Get-MoeProp unrolls [] and a single-id array.
        $missing = $reply.PSObject.Properties['missingCapabilities']
        if ($missing.Value -isnot [array]) { throw 'invalid readiness capability list' }
        foreach ($id in $missing.Value) { if ($id -isnot [string]) { throw 'invalid readiness capability' } }
        $profile = $reply.profile
    } catch { $profile = '' }
    if ($profile.Equals('legacy') -or $profile.Equals('observe')) { return }
    if (-not $profile.Equals('verified-local')) {
        $clause = Get-MoeVmRouteProfileRefusal
        if ($clause) {
            Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_READINESS_UNAVAILABLE "the daemon gave no usable readiness answer and settings.executionProfile $clause; refusing to start this seat."
        }
        return
    }
    if ($cliType -ne 'claude' -and $cliType -ne 'codex') {
        Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_CLI_UNSUPPORTED "this project runs verified-local, whose worker and QA seats run only claude or codex; this seat runs $cliType; refusing to start this seat."
    }
    $mode = Get-MoeVmRouteWorktreeMode
    if ($mode -cne 'on') {
        Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_SHARED_MODE_UNSUPPORTED "this project runs verified-local, whose worker and QA seats run only in worktree mode; settings.worktreeMode $mode; refusing to start this seat."
    }
    if (-not $reply.ready) {
        $ids = (@($missing.Value | ForEach-Object { ConvertTo-MoeVmRoutePrintable $_ }) -join ', ')
        if (-not $ids) { $ids = '(none named)' }
        Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_NOT_READY "this project runs verified-local, which is not ready; missing: $ids; refusing to start this seat."
    }
    if (-not $AutoClaim) { Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_NO_AUTO_CLAIM "a --no-auto-claim seat cannot run under verified-local; the VM route needs the wrapper's marked claim." }
    if ($cliType -eq 'codex' -and -not "$env:OPENAI_API_KEY$env:CODEX_API_KEY") {
        Send-MoeVmCredentialAnnounce "codex needs OPENAI_API_KEY or CODEX_API_KEY in the wrapper's environment. Nothing was claimed or provisioned."
        Stop-MoeVerifiedLocalSeat MOE_VM_CREDENTIAL_UNAVAILABLE "codex needs OPENAI_API_KEY or CODEX_API_KEY in the wrapper's environment"
    }
    try {
        $script:iterClaimArgs = $claimRpcArgs.PSObject.Copy()
        $script:iterClaimArgs | Add-Member -NotePropertyName executionRoute -NotePropertyValue 'vm' -ErrorAction Stop
    } catch { Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_CLAIM_UNBUILDABLE 'cannot build a marked VM claim.' }
    $script:MoeVmRoute = $true
    while (-not $script:SeatVmInstance) {
        if (Start-MoeSeatVm) { break }
        if ($script:SeatCliExit -ne 75) { Stop-MoeVerifiedLocalSeat MOE_SEAT_START_FAILED $script:SeatStartCode }
        # Initial capacity waits hold nothing; re-provisioning after a failed job
        # retains the existing task. A governor can release that held task.
        # sh sleeps POLL_INTERVAL as is; a 0 interval gets a 1 s floor here.
        $wait = [Math]::Max(1, $PollInterval)
        Write-Host "[seat] MOE_SEAT_CAPACITY_WAIT: $($script:SeatStartCode); no task is claimed; retrying in ${wait}s (Ctrl+C to stop)"
        Start-Sleep -Seconds $wait
    }
}

# The seat's workspace from the fresh claim (WT-01), else get_context (WT-02),
# read only from a context that answered for this task (its task.id is the
# claimed id): @{ Mode = worktree|shared|unknown; Read; Target; Foreign }. On
# such a context no workspace is shared; with neither the mode is unknown.
# Foreign lists the task's checkpoint/completion commits recorded on any ref but
# its own branch and the target, and after its last completion on the target (an
# epic or PR head pushed before that landing is by design no ancestor of the
# target, 2026-12-17), the ref reduced to [A-Za-z0-9._/@-] for the
# refusal line. Twin: the python parse in provision_worktree, whose strip() also
# drops \x1c-\x1f.
function Get-MoeWorkspaceClaim($Claim, $Context, [string]$TaskId) {
    # Read: get_context answered for THIS task. An error, {} or another task proves nothing.
    # Properties, not Get-MoeProp, whose return unrolls a one-element array to its item; and a
    # [string] id only, as -ceq against an array filters instead of comparing.
    $task = if ($Context -is [System.Management.Automation.PSCustomObject]) { $Context.PSObject.Properties['task'] } else { $null }
    $task = if ($null -ne $task -and $task.Value -is [System.Management.Automation.PSCustomObject]) { $task.Value } else { $null }
    $id = if ($null -ne $task) { $task.PSObject.Properties['id'] } else { $null }
    $read = $null -ne $id -and $id.Value -is [string] -and $id.Value -ceq $TaskId
    if (-not $read) { $Context = $null; $task = $null }
    $cws = Get-MoeProp $Claim 'workspace'
    $ws = $cws
    if ($ws -isnot [System.Management.Automation.PSCustomObject]) { $ws = Get-MoeProp $Context 'workspace' }
    if ($ws -isnot [System.Management.Automation.PSCustomObject]) { $ws = $null }
    $mode = Get-MoeProp $ws 'mode'
    $target = Get-MoeProp $ws 'target'
    $target = if ($target -is [string]) { $target -replace '^[\s\x1c-\x1f]+|[\s\x1c-\x1f]+\z', '' } else { '' }
    if ($target -match '[\x00-\x1f\x7f]') { $target = '?' }
    $own = @("moe/task/$TaskId", "refs/heads/moe/task/$TaskId", $target, "refs/heads/$target")
    $foreign = @()
    $commits = if ($task -is [System.Management.Automation.PSCustomObject]) { $task.PSObject.Properties['commits'] } else { $null }
    if ($commits -and $commits.Value -is [array]) {
        # A row before the last completion on the target is not stranded: the delivery landed after it.
        $landed = -1; $i = -1
        foreach ($r in $commits.Value) {
            $i++
            if ($r -isnot [System.Management.Automation.PSCustomObject]) { continue }
            $kind = Get-MoeProp $r 'kind'; $ref = Get-MoeProp $r 'ref'
            if ($kind -is [string] -and $kind -ceq 'completion' -and $ref -is [string] -and @($target, "refs/heads/$target") -ccontains $ref) { $landed = $i }
        }
        $i = -1
        foreach ($r in $commits.Value) {
            $i++
            if ($i -le $landed -or $r -isnot [System.Management.Automation.PSCustomObject]) { continue }
            $kind = Get-MoeProp $r 'kind'; $sha = Get-MoeProp $r 'sha'; $ref = Get-MoeProp $r 'ref'
            if ($kind -isnot [string] -or @('checkpoint', 'completion') -cnotcontains $kind) { continue }
            if ($ref -isnot [string]) { $ref = '' }
            if ($sha -is [string] -and $sha -cmatch '^[0-9a-fA-F]{40}\z' -and $own -cnotcontains $ref) {
                $safe = $ref -creplace '[^A-Za-z0-9._/@-]', '_'
                $foreign += @{ Sha = $sha.ToLowerInvariant(); Ref = $(if ($safe) { $safe } else { '-' }) }
            }
        }
    }
    $isWorktree = $mode -is [string] -and $mode -ceq 'worktree'
    $mode = if ($isWorktree) { 'worktree' } elseif ($cws -is [System.Management.Automation.PSCustomObject] -or $read) { 'shared' } else { 'unknown' }
    return @{ Mode = $mode; Read = $read; Target = $target; Foreign = $foreign }
}

# Worker pre-flight, design §1.1-§1.6. An unknown mode is shared, unless the
# control checkout is on moe/control, where it refuses MOE_WORKTREE_CONTEXT_FAILED
# (task-31187ec1). Worktree mode refuses the same without a context for this
# task, whose task.commits its ledger guard reads. Shared mode refuses only an
# unlanded moe/task/<id> branch and touches nothing else (epic rail 4).
# Worktree mode runs the guards in order, then Install-MoeTaskWorktree; there is no fallback
# to the shared checkout. Any PowerShell error in worktree mode refuses too, so
# a throw never reaches the CLI launch. Twin: provision_worktree.
function Initialize-MoeWorktree([string]$TaskId, $Claim, $Context) {
    $ws = Get-MoeWorkspaceClaim $Claim $Context $TaskId
    if ($ws.Mode -cne 'worktree') {
        $git = Get-MoeGitTop
        if (-not $git) { return }
        if ($ws.Mode -ceq 'unknown' -and (Test-MoeControlWorktreeMode)) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_CONTEXT_FAILED' "get_context gave no context for $TaskId and the claim names no workspace, while the control checkout is on moe/control; unblock the task once get_context answers"
        }
        $task = Invoke-MoeGit -Top $git.Top -GitArgs @('rev-parse', '--verify', '--quiet', "refs/heads/moe/task/$TaskId")
        if ($task.Rc -eq 0 -and -not (Test-MoeTaskBranchLanded $git.Top 'HEAD' $TaskId)) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_MODE_MISMATCH' "shared-mode claim, but moe/task/$TaskId holds worktree bytes HEAD lacks; land or rescue that branch first"
        }
        return
    }
    try {
        $v = Invoke-MoeGit -Top $projectPath -GitArgs @('--version')
        $ver = if ($v.Rc -eq 0) { "$(@($v.Out) | Select-Object -First 1)" -creplace '^git version ', '' } else { '' }
        if (-not ($ver -cmatch '^([0-9]+)\.([0-9]+)') -or [long]$Matches[1] -lt 2 -or ([long]$Matches[1] -eq 2 -and [long]$Matches[2] -lt 38)) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_UNSUPPORTED_GIT' "git $(if ($ver) { $ver } else { '(no version)' }) is older than 2.38; worktree mode needs git merge-tree --write-tree"
        }
        $git = Get-MoeGitTop
        if (-not $git -or $git.Rel) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_PROJECT_NOT_TOP' "$projectPath is not the top level of a git work tree; worktree mode needs the project at the repository root"
        }
        $top = $git.Top; $target = $ws.Target
        # WT-13 (§6.5): the one caller that may switch the control checkout onto moe/control.
        Invoke-MoeControlFollow -Switch
        $h = Invoke-MoeGit -Top $top -GitArgs @('symbolic-ref', '-q', 'HEAD')
        $head = if ($h.Rc -eq 0) { "$(@($h.Out) | Select-Object -First 1)".Trim() } else { '' }
        if ($head -cne 'refs/heads/moe/control') {
            Stop-MoeWorktreeSeat 'MOE_CONTROL_NOT_FOLLOWING' "the control checkout is on $(if ($head) { $head } else { 'a detached HEAD' }), not refs/heads/moe/control; switch it to moe/control first"
        }
        if (-not $target -or "$(@((Invoke-MoeGit -Top $top -GitArgs @('check-ref-format', '--branch', $target)).Out) | Select-Object -First 1)" -cne $target -or
            (Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '--verify', '--quiet', "refs/heads/$target^{commit}")).Rc -ne 0) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "the claim's target '$target' is not a local branch"
        }
        if (-not $ws.Read) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_CONTEXT_FAILED' "get_context gave no context for $TaskId, so its commits cannot be checked against $target; unblock the task once get_context answers"
        }
        foreach ($f in $ws.Foreign) {
            if ((Invoke-MoeGit -Top $top -GitArgs @('merge-base', '--is-ancestor', $f.Sha, "refs/heads/$target")).Rc -ne 0) {
                Stop-MoeWorktreeSeat 'MOE_WORKTREE_MODE_MISMATCH' "task commit $($f.Sha) on $($f.Ref) is not in $target; land or rescue the shared-mode bytes first"
            }
        }
        $w = "$top/.worktrees/$TaskId"
        if ($PSVersionTable.PSVersion.Major -le 5 -or $IsWindows) {
            # A failed ls-tree refuses: the budget is never assumed to fit.
            $ls = Invoke-MoeGit -Top $top -GitArgs @('ls-tree', '-r', '-z', '--name-only', "refs/heads/$target")
            if ($ls.Rc -ne 0) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "git ls-tree failed on $target; the Windows path budget cannot be checked" }
            $longest = 0
            foreach ($n in ($ls.Out -join "`n").Split([char]0)) { if ($n.Length -gt $longest) { $longest = $n.Length } }
            $lp = Invoke-MoeGit -Top $top -GitArgs @('config', '--bool', 'core.longpaths')
            if ($w.Length + 1 + $longest -gt 240 -and "$(@($lp.Out) | Select-Object -First 1)".Trim() -cne 'true') {
                Stop-MoeWorktreeSeat 'MOE_WORKTREE_PATH_TOO_LONG' "$w plus its longest path ($longest characters) is over 240 characters and core.longpaths is off"
            }
        }
        Install-MoeTaskWorktree $top $w "moe/task/$TaskId" $target $TaskId
    } catch {
        Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "worktree provisioning failed in PowerShell: $_"
    }
}

# `git worktree list --porcelain -z` in $Top as a list of @{ Path; Ref } (Ref ''
# for a detached HEAD), or $null when git fails. Shared by Install-MoeTaskWorktree
# and WT-14. Twin: wt_porcelain.
function Get-MoeWorktreeRecords([string]$Top) {
    $list = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'list', '--porcelain', '-z')
    if ($list.Rc -ne 0) { return $null }
    $recs = New-Object System.Collections.Generic.List[hashtable]
    foreach ($field in ($list.Out -join "`n").Split([char]0)) {
        if ($field.StartsWith('worktree ', [StringComparison]::Ordinal)) { $recs.Add(@{ Path = $field.Substring(9); Ref = '' }) }
        elseif ($field.StartsWith('branch ', [StringComparison]::Ordinal) -and $recs.Count) { $recs[$recs.Count - 1].Ref = $field.Substring(7) }
    }
    return ,$recs
}

# Before W's first sparse-checkout, make sure the common config has
# extensions.worktreeConfig=true (task-c7ca56e6). Otherwise git's sparse-checkout
# sets it itself under the shared .git/config.lock, and of two seats provisioning at
# once one fails with `could not lock config file`. Once it is set, sparse-checkout
# writes only W's own config.worktree. No write when it is already true. A common
# config with core.worktree or core.bare=true keeps git's own upgrade
# (init_worktree_config moves those two into config.worktree; a plain write would
# not). Only a lock collision is retried, 5 attempts, and another seat's write counts
# as success. Returns '' on success, else the refusal detail. The gate arm's and the
# hooked scratch's sparse-checkouts need no call: this worker pre-flight runs first
# in the same repository. Twin: enable_worktree_config.
function Enable-MoeWorktreeConfig([string]$Top) {
    $first = { param($r) "$(@($r.Out) | Select-Object -First 1)".Trim() }
    if ((Invoke-MoeGit -Top $Top -GitArgs @('config', '--local', '--get', 'core.worktree')).Rc -eq 0 -or
        (& $first (Invoke-MoeGit -Top $Top -GitArgs @('config', '--local', '--get', '--type=bool', 'core.bare'))) -ceq 'true') {
        return ''
    }
    $n = 1
    while ($true) {
        if ((& $first (Invoke-MoeGit -Top $Top -GitArgs @('config', '--local', '--get', '--type=bool', 'extensions.worktreeConfig'))) -ceq 'true') { return '' }
        if ($n -gt 5) { break }
        # LC_ALL=C: git's message stays matchable under any locale (its exit code, 255, is generic).
        $lc = $env:LC_ALL
        try {
            $env:LC_ALL = 'C'
            $r = Invoke-MoeGit -Top $Top -GitArgs @('config', '--local', 'extensions.worktreeConfig', 'true') -MergeStderr
        } finally {
            if ($null -ne $lc) { $env:LC_ALL = $lc } else { Remove-Item Env:\LC_ALL -ErrorAction SilentlyContinue }
        }
        if ($r.Rc -eq 0) { return '' }
        # Only EEXIST is a collision; any other errno (EACCES, ...) refuses at once.
        if (($r.Out -join "`n") -cnotmatch 'could not lock config file.*: File exists') {
            return "git config extensions.worktreeConfig true failed: $(@($r.Out) | Select-Object -Last 1)"
        }
        if ($n -lt 5) {
            Write-Host "[info] MOE_WORKTREE_CONFIG_RETRY attempt=$n/5: .git/config is locked by another git process" -ForegroundColor Cyan
            Start-Sleep -Milliseconds (Get-Random -Minimum 200 -Maximum 601)
        }
        $n++
    }
    return 'git config extensions.worktreeConfig true failed 5 times: .git/config stayed locked by another git process'
}

# Reuse, re-add or create the locked sparse worktree $W on $Branch, cut from the
# target (origin's in remote mode), then refuse a W holding .moe. It never deletes
# a branch, W/.moe, or a W it did not add in this session. Sets
# $script:MoeWt{Mode,Path,Branch,Target}. Twin: the second half of provision_worktree.
function Install-MoeTaskWorktree([string]$Top, [string]$W, [string]$Branch, [string]$Target, [string]$TaskId) {
    $last = { param($r) "$(@($r.Out) | Select-Object -Last 1)" }
    # W's registration, matched under Get-MoeComparableProjectPath (D:/x is /mnt/d/x).
    $recs = Get-MoeWorktreeRecords $Top
    if ($null -eq $recs) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "git worktree list failed in $Top" }
    $want = Get-MoeComparableProjectPath $W
    $hit = @($recs | Where-Object { [string]::Equals((Get-MoeComparableProjectPath $_.Path), $want, [StringComparison]::Ordinal) }) | Select-Object -First 1
    $added = $false; $finish = $false; $base = "refs/heads/$Target"
    if ($hit) {
        $verb = 'reused'
        if ($hit.Ref -cne "refs/heads/$Branch") {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "$W is registered on $(if ($hit.Ref) { $hit.Ref } else { 'a detached HEAD' }), not refs/heads/$Branch"
        }
        if (-not [string]::Equals($hit.Path, $W, [StringComparison]::Ordinal)) {
            $r = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'repair', $W) -MergeStderr
            if ($r.Rc -ne 0) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "git worktree repair failed: $(& $last $r)" }
        }
        # No index file: a session died between the add and read-tree. Finish it, but
        # only a W holding nothing but .git: with no index, a sparse read-tree overwrites
        # a file already in W with HEAD's bytes and still exits 0.
        # An empty index proves nothing: an agent's `git rm -r .` empties one on purpose.
        $r = Invoke-MoeGit -Top $W -GitArgs @('rev-parse', '--path-format=absolute', '--git-path', 'index')
        $index = "$(@($r.Out) | Select-Object -First 1)"
        if ($r.Rc -ne 0 -or -not $index) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "git rev-parse failed in $W" }
        if (-not (Test-Path -LiteralPath $index)) {
            # -Force: Git for Windows marks .git Hidden, and a plain listing leaves it out.
            $names = @(Get-ChildItem -LiteralPath $W -Force -ErrorAction Stop | ForEach-Object { $_.Name })
            if ($names.Count -ne 1 -or $names[0] -cne '.git') {
                Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "$W has no index file but holds more than .git; a human must inspect it"
            }
            $finish = $true
        }
    } elseif ((Test-Path -LiteralPath $W) -or (Test-MoeSymlink $W)) {
        Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "$W exists but is not a registered worktree; a human must inspect it"
    } else {
        $added = $true
        if ((Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--verify', '--quiet', "refs/heads/$Branch")).Rc -eq 0) {
            $verb = 're-added'
            $r = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'add', '--lock', '--reason', "moe $TaskId", '--no-checkout', $W, $Branch) -MergeStderr
        } else {
            $verb = 'created'
            if (-not (Test-MoeNoRemote $Top)) {
                # §1.2: remote mode cuts W from origin's target, fetched now (else as last fetched).
                if (-not (Invoke-MoeLandFetch $Top $Target)) { Write-Host "[WARN] MOE_LAND_FETCH_FAILED: git fetch origin $Target failed 3 times ($($script:MoeLandFetchErr)); W is cut from origin's $Target as last fetched." -ForegroundColor Yellow }
                $base = "refs/remotes/origin/$Target"
                if ((Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', "$base^{commit}")).Rc -ne 0) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "$base does not exist, so W cannot be cut from origin's $Target" }
            }
            $r = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'add', '--lock', '--reason', "moe $TaskId", '--no-checkout', '--no-track', '-b', $Branch, $W, $base) -MergeStderr
        }
        if ($r.Rc -ne 0) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' "git worktree add failed: $(& $last $r)" }
    }
    if ($added -or $finish) {
        $fail = Enable-MoeWorktreeConfig $Top
        if (-not $fail) {
            $r = Invoke-MoeGit -Top $W -GitArgs @('sparse-checkout', 'set', '--no-cone', '/*', '!/.moe/') -MergeStderr
            if ($r.Rc -eq 0) { $r = Invoke-MoeGit -Top $W -GitArgs @('read-tree', '-mu', 'HEAD') -MergeStderr }
            if ($r.Rc -ne 0) { $fail = "git sparse-checkout or read-tree failed in ${W}: $(& $last $r)" }
        }
        if ($fail) {
            if ($added) {
                $ahead = Invoke-MoeGit -Top $Top -GitArgs @('rev-list', '--count', "$base..refs/heads/$Branch")
                if ($ahead.Rc -eq 0 -and "$(@($ahead.Out) | Select-Object -First 1)".Trim() -ceq '0') { $null = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'remove', '--force', '--force', $W) }
            }
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_CREATE_FAILED' $fail
        }
    }
    $dotMoe = Join-Path $W '.moe'
    if ((Test-Path -LiteralPath $dotMoe) -or (Test-MoeSymlink $dotMoe)) {
        Stop-MoeWorktreeSeat 'MOE_WORKTREE_MOE_PRESENT' "$W/.moe exists; a worktree never holds .moe files, so a human must inspect it"
    }
    $script:MoeWtMode = 'worktree'; $script:MoeWtPath = $W; $script:MoeWtBranch = $Branch; $script:MoeWtTarget = $Target
    Write-Host "[worktree] $verb $W on $Branch"
}

# Worktree mode, design §5.1/§5.2: the CLI runs in $script:cliRoot = W. Writes
# into W what the pre-flight writes into the control for this CLI (claude keeps
# its temp --mcp-config; the grok writer also trusts W), mirrors
# .moe/agents/*.md into W/.claude/agents and exports the worktree names;
# MOE_PROJECT_PATH stays the control. A failed write refuses the seat: nothing
# falls back to the control. Twin: prepare_worktree_launch.
function Initialize-MoeWorktreeLaunch([ref]$Context) {
    $script:cliRoot = $script:MoeWtPath
    $env:MOE_WORKTREE_PATH = $script:MoeWtPath; $env:MOE_TASK_BRANCH = $script:MoeWtBranch; $env:MOE_LAND_TARGET = $script:MoeWtTarget
    # Design §5.2-§5.4, §1.10: one node program, the same text in both wrappers (no
    # shell or PowerShell link primitives, so Windows gets junctions). It maps the
    # Serena root (the control becomes W; an override is kept, outside the control
    # with MOE_WORKTREE_SERENA_OUTSIDE), links W/.serena/memories and W/.claude/skills
    # to the control's, each recorded in <common gitdir>/moe/worktree/<taskId>.links
    # before it is made (MOE_WORKTREE_LINK_FAILED leaves every byte as it is), copies
    # .serena/project.yml with project_name <name>@<taskId>, and names each tracked
    # package-lock.json directory of W without node_modules (MOE_WORKTREE_DEPS_MISSING).
    # Prints those lines, then W, KEEP or OFF (no Serena: its memories link failed);
    # any other failure exits 1 with the detail as its last line.
    $js = @'
const fs = require('fs'), path = require('path'), cp = require('child_process');
const [ctl, w, sp, tid] = process.argv.slice(-4), win = process.platform === 'win32', out = [];
const key = p => { try { p = fs.realpathSync.native(p); } catch { p = path.resolve(p); } return win ? p.toLowerCase() : p; };
const within = (p, top) => { const r = path.relative(key(top), key(p)); return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); };
const lstat = f => { try { return fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
// task-3acf7f79: under MOE_RUNTIME_PROTECTED=1 only an absolute git runs; Node looks a bare name up in the cwd (Node < 22) and in '.', relative and in-project PATH entries.
const strict = process.env.MOE_RUNTIME_PROTECTED === '1', GIT = strict ? process.env.MOE_PROTECTED_GIT || '' : 'git';
const git = (...a) => { if (strict && !path.isAbsolute(GIT)) throw Error('MOE_PROTECTED_GIT must be an absolute path to git when MOE_RUNTIME_PROTECTED=1'); const r = cp.spawnSync(GIT, a, { encoding: 'utf8' }); if (r.status !== 0) throw Error('git ' + a[2] + ' failed: ' + String(r.stderr || r.error).trim()); return r.stdout; };
const local = d => { if (!lstat(d)) fs.mkdirSync(d); if (!within(d, w)) throw Error(d + ' resolves outside ' + w); };
try {
    const mode = key(sp) === key(ctl) ? 'W' : 'KEEP', failed = [];
    if (mode === 'KEEP' && !within(sp, ctl)) out.push('MOE_WORKTREE_SERENA_OUTSIDE ' + sp + ' is outside ' + ctl + ', so Serena does not see this worktree');
    const man = path.join(git('-C', ctl, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim(), 'moe', 'worktree', tid + '.links');
    for (const rel of ['.serena/memories', '.claude/skills']) {
        try {
            const src = path.resolve(ctl, rel), dst = path.join(w, rel);
            if (!fs.statSync(src).isDirectory()) throw Error(src + ' is not a directory');
            local(path.dirname(dst));
            const st = lstat(dst);
            if (st && !(st.isSymbolicLink() && key(dst) === key(src))) throw Error(dst + ' exists and is not a link to ' + src);
            if (!(lstat(man) ? fs.readFileSync(man, 'utf8').split('\n') : []).includes(rel)) {
                fs.mkdirSync(path.dirname(man), { recursive: true }); fs.appendFileSync(man, rel + '\n');
            }
            if (!st) fs.symlinkSync(src, dst, win ? 'junction' : 'dir');
            if (key(dst) !== key(src)) throw Error(dst + ' does not resolve to ' + src);
        } catch (e) { failed.push(rel); out.push('MOE_WORKTREE_LINK_FAILED ' + rel + ': ' + e.message); }
    }
    const yml = path.join(ctl, '.serena', 'project.yml'), text = lstat(yml) ? fs.readFileSync(yml, 'utf8') : null;
    if (text !== null) {
        const base = path.basename(path.resolve(ctl)), m = /^project_name:[ \t]*([^\r\n]*)/m.exec(text);
        const qualify = v => {
            let q = /^"((?:[^"\\]|\\.)*)"(\s*(?:#.*)?)$/.exec(v);
            if (q) return '"' + (q[1] || JSON.stringify(base).slice(1, -1)) + '@' + tid + '"' + q[2];
            q = /^'((?:[^']|'')*)'(\s*(?:#.*)?)$/.exec(v);
            if (q) return "'" + (q[1] || base.replace(/'/g, "''")) + '@' + tid + "'" + q[2];
            q = /^(.*?)(\s+#.*)?$/.exec(v);
            const name = q[1].trim();
            if (/^["'[\]{}&*!|>%@`]/.test(name)) throw Error('project_name in ' + yml + ' is not a plain or quoted scalar');
            return JSON.stringify((['', '~', 'null'].includes(name) ? base : name) + '@' + tid) + (q[2] || '');
        };
        const line = 'project_name: ' + (m ? qualify(m[1]) : JSON.stringify(base + '@' + tid));
        const body = m ? text.slice(0, m.index) + line + text.slice(m.index + m[0].length) : line + (text.includes('\r\n') ? '\r\n' : '\n') + text;
        const dst = path.join(w, '.serena', 'project.yml'), tmp = dst + '.' + process.pid + '.tmp';
        local(path.dirname(dst));
        const st = lstat(dst);
        if (st && !st.isFile()) throw Error(dst + ' is not a regular file');
        try { fs.writeFileSync(tmp, body, { flag: 'wx' }); fs.renameSync(tmp, dst); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    }
    const locks = git('-C', w, 'ls-files', '-z', '--cached', '--', 'package-lock.json', ':(glob)**/package-lock.json').split('\0');
    for (const d of new Set(locks.filter(f => path.posix.basename(f) === 'package-lock.json' && lstat(path.join(w, f))).map(f => path.posix.dirname(f)))) {
        const nm = lstat(path.join(w, d, 'node_modules'));
        if (!nm || !nm.isDirectory()) out.push('MOE_WORKTREE_DEPS_MISSING ' + d);
    }
    out.push(mode === 'W' && failed.includes('.serena/memories') ? 'OFF' : mode);
    process.stdout.write(out.join('\n'));
} catch (e) {
    process.stdout.write(out.concat(String((e && e.message) || e).replace(/\s+/g, ' ')).join('\n'));
    process.exit(1);
}
'@
    # Windows PowerShell 5.1 quotes a spaced argument without escaping, so a trailing \ would eat the quote: \. names the same directory.
    $nodeArgs = @("$projectPath", $script:cliRoot, $serenaProject, $preflightTaskId) | ForEach-Object { $_ -replace '\\$', '\.' }
    $out = @($js | & node - @nodeArgs)
    if ($LASTEXITCODE -ne 0) { Stop-MoeWorktreeSeat -Code MOE_WORKTREE_CREATE_FAILED -Detail "cannot prepare Serena, the shared links and the dependency check in $($script:cliRoot): $(@($out)[-1])" }
    if ($out.Count -gt 1) { $out[0..($out.Count - 2)] | ForEach-Object { Write-Host "[WARN] $_" -ForegroundColor Yellow } }
    $serenaProject = switch -CaseSensitive ($out[-1]) { 'W' { $script:cliRoot } 'KEEP' { $serenaProject } default { '' } }
    # W's own ignore override, after the node program wrote W/.serena/project.yml (KEEP's root
    # had its override at the pre-flight).
    if ($out[-1] -ceq 'W' -and $serenaPath -and (Test-Path -LiteralPath $serenaPath)) { Invoke-MoeSerenaIgnoreOverride $script:cliRoot }
    if (-not $serenaProject) {
        # No Serena (the writers below see this local $serenaPath), so no memory names to read through it.
        $serenaPath = $null
        $Context.Value = $Context.Value -replace '(?m)^memory_total=.*\r?\nmemory_this_task=.*\r?\nmemory_recent=.*', 'memory_total=0 (Serena is off for this launch: MOE_WORKTREE_LINK_FAILED .serena/memories)'
    }
    $Context.Value += "`n`nBefore testing a package in this worktree, install its dependencies with the command for its lockfile (package-lock.json: npm ci --prefer-offline; pnpm-lock.yaml: pnpm install --frozen-lockfile), plus its build step where its tests require built output."
    $what = "cannot write the $cliType config"; $at = Join-Path $script:cliRoot ".$cliType"
    try {
        switch ($cliType) {
            'codex' { Write-MoeCodexConfig -Root $script:cliRoot -SerenaProject $serenaProject }
            'gemini' { Write-MoeGeminiConfig -Root $script:cliRoot -SerenaProject $serenaProject }
            'grok' { Write-MoeGrokConfig -Root $script:cliRoot -SerenaProject $serenaProject }
            'copilot' { $script:MoeCopilotSerena = $serenaProject }
        }
        # Claude's temp --mcp-config, for this launch only: the loop top writes the shared one back.
        $what = 'cannot write the claude MCP config'; $at = $mcpConfigFile
        $servers = @{ moe = $mcpConfigObj.mcpServers.moe }; $s = $mcpConfigObj.mcpServers.serena
        if ($serenaProject -and $s) {
            $a = $s.args.Clone(); $a[[array]::IndexOf($a, '--project') + 1] = $serenaProject
            $servers.serena = @{ command = $s.command; args = $a }
        }
        $script:MoeMcpConfigDirty = $true
        @{ mcpServers = $servers } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $mcpConfigFile -Encoding UTF8
        $agentsSrc = Join-Path $moeDir 'agents'
        if ($enableAgentTeams -and (Test-Path -LiteralPath $agentsSrc)) {
            $what = 'cannot copy the subagents'; $at = Join-Path (Join-Path $script:cliRoot '.claude') 'agents'
            New-Item -ItemType Directory -Force -Path $at | Out-Null
            Get-ChildItem -LiteralPath $agentsSrc -File -Filter '*.md' | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $at -Force }
        }
    } catch {
        Stop-MoeWorktreeSeat -Code MOE_WORKTREE_CREATE_FAILED -Detail "$what (${at}): $($_.Exception.Message)"
    }
}

# $true only for a symbolic link (to a file, a directory or nothing). The
# attribute check comes first, so an ordinary file never pays for the link
# lookup; [IO.FileInfo] reads LinkType from the link itself, so a dangling link
# needs no provider existence check. Junctions and other reparse points keep
# the plain-path handling.
function Test-MoeSymlink([string]$FullPath) {
    try {
        if (-not ([IO.File]::GetAttributes($FullPath) -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        return (([IO.FileInfo]$FullPath).LinkType -eq 'SymbolicLink')
    } catch {
        return $false   # GetAttributes throws on a missing path
    }
}

# The snapshot blob of TOP-relative $Path, the blob `git add` would store; ''
# when it cannot be hashed. A symlink is hashed by its link text: hash-object
# follows a link to its target's bytes, so a retarget to identical bytes read as
# unchanged, an edit to the target as a change to the link, and a dangling link
# failed the whole --stdin-paths batch. `update-index --add --info-only` into a
# throwaway index runs git's own add path (readlink; Git for Windows turns
# backslashes into slashes, which .Target keeps, so never hash .Target) and
# writes no object. Twin: moe_snapshot_hash.
function Get-MoeSnapshotBlob([string]$Top, [string]$Path) {
    if (-not (Test-MoeSymlink (Join-Path $Top $Path))) {
        $r = Invoke-MoeGit -Top $Top -GitArgs @('hash-object', '--', $Path)
        if ($r.Rc -ne 0) { return '' }
        return "$(@($r.Out) | Select-Object -First 1)".Trim()
    }
    # git rejects an empty index file, so the scratch path must not exist yet.
    $idx = Join-Path ([IO.Path]::GetTempPath()) ('moe-link-' + [guid]::NewGuid().ToString('N'))
    try {
        $u = Invoke-MoeGit -Top $Top -IndexFile $idx -GitArgs @('update-index', '--add', '--info-only', '--', $Path)
        if ($u.Rc -ne 0) { return '' }
        $ls = Invoke-MoeGit -Top $Top -IndexFile $idx -GitArgs @('ls-files', '-s', '--', ":(literal)$Path")
        if ($ls.Rc -ne 0) { return '' }
        $fields = @("$(@($ls.Out) | Select-Object -First 1)" -split '\s+')
        if ($fields.Count -lt 2) { return '' }
        return $fields[1]
    } catch {
        return ''
    } finally {
        Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue
    }
}

# git status --porcelain=v1 -z (NUL-split, no quoting, no renames) + ONE
# hash-object --stdin-paths; a symlink is hashed alone, by its link text
# (Get-MoeSnapshotBlob). Returns hashtable pathKey -> @{Path; XY; Blob}
# where Blob is 'D' for a path absent from disk. $null when git fails.
function Get-MoeDirtySnapshot([string]$Top) {
    $snap = @{}
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $prevConsole = $null
    try { $prevConsole = [Console]::OutputEncoding } catch {}
    $prevOutEnc = $OutputEncoding
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    try {
        # Git emits paths as UTF-8; 5.1 decodes native stdout with the OEM
        # code page and encodes native stdin as ASCII unless told otherwise.
        try { [Console]::OutputEncoding = $utf8 } catch {}
        $OutputEncoding = $utf8
        $raw = & git -C $Top status --porcelain=v1 -z --untracked-files=all --no-renames 2>$null
        $rc = $LASTEXITCODE
        if ($rc -ne 0) { return $null }
        $joined = (@($raw | ForEach-Object { "$_" }) -join "`n")
        $entries = $joined.Split([char]0)
        $toHash = New-Object System.Collections.Generic.List[string]
        $records = @()
        $hashMap = @{}
        foreach ($e in $entries) {
            if ($e.Length -lt 4) { continue }
            $xy = $e.Substring(0, 2)
            $p = $e.Substring(3)
            if (-not $p -or $p.EndsWith('/')) { continue }
            if ($p.IndexOf("`t") -ge 0 -or $p.IndexOf("`n") -ge 0) {
                Write-Host "[attribution] skipping a path with control characters: $p" -ForegroundColor Yellow
                continue
            }
            $full = Join-Path $Top $p
            $blob = 'D'
            if (Test-MoeSymlink $full) {
                # Before Test-Path, which follows a link (a dangling one read as
                # deleted, one to a directory as a directory); never in the batch.
                $blob = ''
                $linkBlob = Get-MoeSnapshotBlob $Top $p
                if ($linkBlob) { $hashMap[(Get-MoePathKey $p)] = $linkBlob }
            } elseif (Test-Path -LiteralPath $full -PathType Leaf) {
                $blob = ''
                $toHash.Add($p)
            } elseif (Test-Path -LiteralPath $full) {
                # Directory / submodule entry: never attributable to a task.
                continue
            }
            $records += @{ Path = $p; XY = $xy; Blob = $blob }
        }
        if ($toHash.Count -gt 0) {
            $hashes = @($toHash.ToArray() | & git -C $Top hash-object --stdin-paths 2>$null | ForEach-Object { "$_".Trim() })
            $hrc = $LASTEXITCODE
            if ($hrc -eq 0 -and $hashes.Count -eq $toHash.Count) {
                for ($i = 0; $i -lt $hashes.Count; $i++) { $hashMap[(Get-MoePathKey $toHash[$i])] = $hashes[$i] }
            } else {
                # Batch failed (one unreadable file poisons it): hash one by one.
                foreach ($p in $toHash) {
                    $h = & git -C $Top hash-object -- $p 2>$null
                    if ($LASTEXITCODE -eq 0 -and $h) { $hashMap[(Get-MoePathKey $p)] = "$h".Trim() }
                }
            }
        }
        foreach ($r in $records) {
            $k = Get-MoePathKey $r.Path
            if ($r.Blob -ne 'D') {
                if (-not $hashMap.ContainsKey($k)) { continue }   # unreadable: not attributable this exit
                $r.Blob = $hashMap[$k]
            }
            $snap[$k] = $r
        }
        return $snap
    } catch {
        return $null
    } finally {
        try { if ($prevConsole) { [Console]::OutputEncoding = $prevConsole } } catch {}
        $OutputEncoding = $prevOutEnc
        $ErrorActionPreference = $prev
    }
}

function Get-MoeBaselinePath([string]$GitDir, [string]$TaskId) {
    # The id reaches a path join: whitelist, never sanitise.
    if (-not $TaskId -or ($TaskId -notmatch '^[A-Za-z0-9_.-]+$')) { return '' }
    return (Join-Path $GitDir "moe/baseline/$TaskId.tsv")
}

# TSV: header `#moe-baseline v1 task=<id> at=<iso> head=<sha> landed=<0|1> session=<sid>`,
# then `B<TAB><blob|D><TAB><path>` rows (dirty-before-the-task) and
# `U<TAB><blob><TAB><path>` rows (locally persisted unattributed set).
# `session` is the Moe-Session id (<workerId>@<pre-flight UTC second>) of the
# pre-flight that took this baseline. `landed=1` marks that session's
# completed landing (committed/nothing/refused), so the next pre-flight does
# not replay a "recovered" checkpoint; an absent field (older twin) means
# recover. Only three writers may put landed=1: that session's own landing, a
# recovery landing, or a landing that found no baseline
# (Get-MoeBaselineLandedFlag). A header with no session= (older twin) belongs
# to nobody. Twin: baseline_path / baseline_landed_flag.
# Evidence for MOE_ATTR_ASSERTED_FOREIGN (older readers skip both kinds):
# `P<TAB><blob|D><TAB><path>` = dirty at that session's pre-flight and not this
# task's own -- the snapshot a recovery landing judges its bytes against (no P
# rows at all = a baseline an older twin wrote: every byte counts as changed,
# as before). `C<TAB><blob|D><TAB><path>` = this task's own bytes a session
# left unlanded (importee-held, contested, checkpoints off); the next
# pre-flight reads them as the task's, not as foreign dirt, and drops the rows.
function Read-MoeBaseline([string]$Path) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
    $b = @{}
    $u = @{}
    $pre = @{}
    $carry = @{}
    $head = ''
    $at = ''
    $landed = $false
    $session = ''
    try {
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        foreach ($line in [System.IO.File]::ReadAllLines($Path, $utf8)) {
            if (-not $line) { continue }
            if ($line.StartsWith('#')) {
                if ($line -match 'head=([0-9a-fA-F]+)') { $head = $matches[1] }
                if ($line -match 'at=(\S+)') { $at = $matches[1] }
                if ($line -match ' landed=1') { $landed = $true }
                if ($line -match ' session=(\S+)') { $session = $matches[1] }
                continue
            }
            $parts = $line.Split("`t")
            if ($parts.Count -lt 3) { continue }
            $kind = $parts[0]
            $blob = $parts[1]
            $p = ($parts[2..($parts.Count - 1)] -join "`t")
            if (-not $p) { continue }
            $k = Get-MoePathKey $p
            if ($kind -eq 'B') { $b[$k] = @{ Path = $p; Blob = $blob } }
            elseif ($kind -eq 'U') { $u[$k] = @{ Path = $p; Blob = $blob } }
            elseif ($kind -ceq 'P') { $pre[$k] = @{ Path = $p; Blob = $blob } }
            elseif ($kind -ceq 'C') { $carry[$k] = @{ Path = $p; Blob = $blob } }
        }
    } catch {
        return $null
    }
    return @{ Head = $head; At = $at; B = $b; U = $u; P = $pre; C = $carry; Landed = $landed; Session = $session }
}

function Write-MoeBaseline([string]$Path, [string]$TaskId, [string]$Head, [hashtable]$B, [hashtable]$U, [int]$Landed = 0, [string]$Session = '', [hashtable]$P = $null, [hashtable]$C = $null) {
    if (-not $Path) { return $false }
    try {
        $dir = Split-Path -Parent $Path
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
        $sb = New-Object System.Text.StringBuilder
        [void]$sb.Append("#moe-baseline v1 task=$TaskId at=$at head=$Head landed=$Landed session=$Session`n")
        if ($B) { foreach ($k in ($B.Keys | Sort-Object)) { $r = $B[$k]; [void]$sb.Append("B`t$($r.Blob)`t$($r.Path)`n") } }
        if ($U) { foreach ($k in ($U.Keys | Sort-Object)) { $r = $U[$k]; [void]$sb.Append("U`t$($r.Blob)`t$($r.Path)`n") } }
        if ($P) { foreach ($k in ($P.Keys | Sort-Object)) { $r = $P[$k]; [void]$sb.Append("P`t$($r.Blob)`t$($r.Path)`n") } }
        if ($C) { foreach ($k in ($C.Keys | Sort-Object)) { $r = $C[$k]; [void]$sb.Append("C`t$($r.Blob)`t$($r.Path)`n") } }
        $tmp = "$Path.tmp"
        [System.IO.File]::WriteAllText($tmp, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $Path -Force
        return $true
    } catch {
        Write-Host "[WARN] could not write the baseline file ${Path}: $_" -ForegroundColor Yellow
        return $false
    }
}

function Remove-MoeBaseline([string]$Path) {
    if ($Path -and (Test-Path -LiteralPath $Path)) {
        try { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue } catch {}
    }
}

# Delivery-receipt journal, beside the baseline. A gated completion writes its
# whole receipt report here BEFORE update-ref can move the target, rewrites it
# once the push resolved, and deletes it once moe.record_delivery_receipt holds
# the receipt. A crash between the ref move and that answer leaves the journal
# for Invoke-MoeReceiptReplay to re-send verbatim: a recomputed report is exactly
# what a replay conflicts on. Until moe.record_commit acknowledges the landing's
# committed ledger row, the journal also carries that owed row (`ledger`), for
# the replay to record before the receipt. Twin: receipt_journal_path / receipt_journal_write.
function Get-MoeReceiptJournalPath([string]$GitDir, [string]$TaskId) {
    if (-not $TaskId -or ($TaskId -notmatch '^[A-Za-z0-9_.-]+$')) { return '' }
    return (Join-Path $GitDir "moe/receipt/$TaskId.json")
}
# Atomic (temp + rename) and best-effort: an unwritable journal never blocks a landing.
function Write-MoeReceiptJournal([string]$Path, $Report) {
    if (-not $Path) { return }
    try {
        $dir = Split-Path -Parent $Path
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $tmp = "$Path.tmp.$PID"
        [IO.File]::WriteAllText($tmp, ($Report | ConvertTo-Json -Depth 5 -Compress), (New-Object Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    } catch {
        Remove-Item -LiteralPath "$Path.tmp.$PID" -Force -ErrorAction SilentlyContinue
        Write-Host "[WARN] receipt journal not written ($Path): $_; a crash before the receipt would leave this landing without one." -ForegroundColor Yellow
    }
}
# The strong profile's durable journal (CQ-V07): a WriteThrough tmp file flushed
# to disk, then an atomic rename over $Path (File.Replace when it exists: Move-Item
# -Force deletes first). .NET cannot fsync a directory; the rename's durability
# rests on the file system (NTFS journals it). A crash before the rename leaves
# only a *.tmp.* file, which nothing reads. $false on any failure, with the tmp
# file removed and $Path untouched: the caller then moves no ref.
# File.Replace takes [NullString]::Value for "no backup": a plain $null binds as ""
# and throws (task-f6228433). Twin: intent_journal_write.
function Write-MoeIntentJournal([string]$Path, $Report) {
    if (-not $Path) { return $false }
    $tmp = "$Path.tmp.$PID"
    try {
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
        $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes(($Report | ConvertTo-Json -Depth 5 -Compress))
        $fs = New-Object IO.FileStream($tmp, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
        try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush($true) } finally { $fs.Dispose() }
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($tmp, $Path, [NullString]::Value) } else { [IO.File]::Move($tmp, $Path) }
        return $true
    } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        return $false
    }
}

# The landed flag a landing writes back. It belongs to the session whose
# pre-flight took the baseline: on 2026-09-17 (task-49ec8755) QA's exit landing
# rewrote a live rework session's baseline to landed=1, and that session's
# crash was never recovered. So 1 only for that session's own landing, a
# recovery (the idle paths recover under a fresh sid per poll and would replay
# it forever) or a landing that found no baseline; any other landing keeps the
# header's flag. Twin: baseline_landed_flag.
function Get-MoeBaselineLandedFlag($Bl, [string]$Sid, [bool]$Recovered) {
    if ($null -eq $Bl -or $Recovered) { return 1 }
    if ($Bl.Session -and $Bl.Session -ceq $Sid) { return 1 }
    return [int]$Bl.Landed
}

# Flip an existing baseline's header to landed=1 in place. Called on the
# DELIBERATE mode='none' post-flight exit (checkpointCommits=false or a role
# with no landing) so the next pre-flight does not replay this session's edits
# as a "recovered" checkpoint the operator turned off. A sibling's deliberate
# exit must not mark another session's baseline landed, so the flag goes
# through Get-MoeBaselineLandedFlag. Twin: baseline_mark_landed. $Own (the
# session's own bytes, left dirty on purpose) becomes the C rows its next
# session lands; $null keeps the C rows the baseline has.
function Set-MoeBaselineLanded([string]$GitDir, [string]$TaskId, [string]$Sid, $Own = $null) {
    $p = Get-MoeBaselinePath $GitDir $TaskId
    if (-not $p -or -not (Test-Path -LiteralPath $p)) { return }
    $bl = Read-MoeBaseline $p
    if ($null -eq $bl) { return }
    $carry = if ($null -ne $Own) { Get-MoeCarryRows $Own @() } else { $bl.C }
    Write-MoeBaseline $p $TaskId $bl.Head $bl.B $bl.U (Get-MoeBaselineLandedFlag $bl $Sid $false) $bl.Session $bl.P $carry | Out-Null
}

# The C rows a baseline rewrite writes: $Own (Resolve-MoeAttribution's Own,
# Get-MoeOwnPaths) minus the paths this landing committed. Twin:
# baseline_extra_rows.
function Get-MoeCarryRows($Own, $LandedPaths) {
    $landedKeys = @{}
    foreach ($lp in @($LandedPaths)) { if ($lp) { $landedKeys[(Get-MoePathKey $lp)] = $true } }
    $carry = @{}
    foreach ($o in @($Own)) {
        if ($null -eq $o) { continue }
        $k = Get-MoePathKey $o.Path
        if (-not $landedKeys.ContainsKey($k)) { $carry[$k] = @{ Path = $o.Path; Blob = $o.Blob } }
    }
    return $carry
}

# ---- live-session marker ----------------------------------------------------
# `<gitdir>/moe/baseline/<taskId>.live`, a sibling of the per-task baseline,
# written by the pre-flight that takes that baseline and removed by every exit
# that ends this session's ownership of the task.
#
# It exists because the recovery predicate ("a baseline that never reached a
# completed landing") is true in TWO different worlds: the previous session
# crashed, and the previous session is STILL RUNNING and about to commit. On
# 2026-09-11 the second world cost two tasks their completion diffs — a QA seat
# claimed a REVIEW task inside the window between complete_task and the worker
# wrapper's post-flight, and its pre-flight landed the live worker's whole
# implementation as a `role=qa ... recovered` checkpoint. The marker is the
# only local fact that discriminates them: is the process that wrote it still
# running in this checkout.
#
# One header line, same shape as the baseline header:
#   #moe-live v1 task=<id> pid=<n> host=<h> ns=<n> worker=<id> session=<sid> start=<tok>
# `start` is a per-process start token, which is what makes the probe safe
# against process-id REUSE on a long-lived box. `ns` names the pid NAMESPACE
# the id belongs to: a Git Bash pid is invisible to Get-Process and vice versa,
# and a WSL seat and a Windows seat share this checkout through a mount with
# the SAME host name — without it a foreign-namespace id would be probed
# against the wrong process table and a live owner could read as dead, which is
# the byte-loss direction. Twin: the sh live_marker_* family.
function Get-MoeLiveMarkerPath([string]$GitDir, [string]$TaskId) {
    # The id reaches a path join: whitelist, never sanitise (same rule as
    # Get-MoeBaselinePath, whose sibling this is).
    if (-not $TaskId -or ($TaskId -notmatch '^[A-Za-z0-9_.-]+$')) { return '' }
    return (Join-Path $GitDir "moe/baseline/$TaskId.live")
}

function Get-MoeLiveMarkerHost { return ([string]$env:COMPUTERNAME).ToLowerInvariant() }
function Get-MoeLiveMarkerNs { return 'win32' }

# A stable per-process start token, or '' when it cannot be read (a protected
# process, or one that exited between the lookup and the property read). An
# empty token degrades the probe to identity alone — see Get-MoeLiveMarkerState.
function Get-MoeProcStartToken([int]$ProcId) {
    try {
        $p = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
        if ($null -eq $p) { return '' }
        return ([string]$p.StartTime.ToUniversalTime().Ticks)
    } catch { return '' }
}

# Runner process identity: which process opened an attempt. Every claim this
# wrapper makes records it, so moe.reattach_attempt can match it after a daemon
# restart parks that attempt in `reconciling`. It is THIS wrapper process (it
# outlives every CLI respawn): <pid>@<start token> plus the host, the same pair
# the live-session marker names, computed ONCE -- the daemon compares exact
# strings, so a value this process could spell differently later would refuse
# every reattach. Both are sent or neither: a partial identity records something
# no reattach can ever reproduce. A match narrows WHICH process; it is never
# evidence that the process is alive. Twin: the same block in moe-agent.sh.
$script:MoeProcessStartedAt = ''; $script:MoeHost = ''; $claimRpcArgs = $claimJson | ConvertFrom-Json
$moeToken = Get-MoeProcStartToken $PID
$moeHostName = Get-MoeLiveMarkerHost
$moeIdentityWhy = if (-not $moeToken) { 'process start time unreadable' } elseif (-not $moeHostName) { 'hostname empty' } else { '' }
if (-not $moeIdentityWhy) {
    $moeToken = "$PID@$moeToken"
    if (@(($moeToken + $moeHostName).ToCharArray() | Where-Object { [char]::IsControl($_) }).Count -gt 0) { $moeIdentityWhy = 'control characters' }
    elseif ($moeToken.Length -gt 200 -or $moeHostName.Length -gt 255) { $moeIdentityWhy = 'too long' }
}
if ($moeIdentityWhy) {
    Write-Host "[WARN] Runner identity unavailable ($moeIdentityWhy); claims carry no processStartedAt/host, so this seat cannot reattach after a daemon restart." -ForegroundColor Yellow
} else {
    $script:MoeProcessStartedAt = $moeToken; $script:MoeHost = $moeHostName
    $claimRpcArgs | Add-Member -NotePropertyName processStartedAt -NotePropertyValue $moeToken
    $claimRpcArgs | Add-Member -NotePropertyName host -NotePropertyValue $moeHostName
    Write-Host "Runner identity: processStartedAt=$moeToken host=$moeHostName"
}
# Architect, QA and governor seats hand the identity to the CLI as well:
# moe-proxy adds it to a moe.claim_next_task that names none, so a row the
# agent claims inside its session (an architect plans several per CLI) records
# it too and the heartbeat sidecar can reattach that attempt after a daemon
# restart. Never for a worker: an identity on its attempt hands the finalize to
# this wrapper, which finalizes only the attempt it pinned, so an in-session
# worker claim would be left `finalizing`. Removed otherwise, so a value
# inherited from an outer seat never reaches this one. Twin: the same block in
# moe-agent.sh.
if ($script:MoeProcessStartedAt -and $Role -ne 'worker') {
    $env:MOE_RUNNER_PROCESS_STARTED_AT = $script:MoeProcessStartedAt; $env:MOE_RUNNER_HOST = $script:MoeHost
} else {
    Remove-Item Env:MOE_RUNNER_PROCESS_STARTED_AT, Env:MOE_RUNNER_HOST -ErrorAction SilentlyContinue
}

# Claim the task's dirty bytes for THIS session. Best-effort by design: a
# marker that cannot be written is a warning and the session proceeds. The
# marker prevents a misattributed commit; refusing to run without one would be
# strictly worse than the defect it prevents. Twin: live_marker_write.
$script:MoeLiveMarkerLine = ''
function Write-MoeLiveMarker([string]$GitDir, [string]$TaskId, [string]$Sid) {
    $script:MoeLiveMarkerLine = ''
    $f = Get-MoeLiveMarkerPath $GitDir $TaskId
    if (-not $f) { return }
    try {
        $dir = Split-Path -Parent $f
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $line = "#moe-live v1 task=$TaskId pid=$PID host=$(Get-MoeLiveMarkerHost) ns=$(Get-MoeLiveMarkerNs) worker=$WorkerId session=$Sid start=$(Get-MoeProcStartToken $PID)"
        # Per-process temp name (like the sh twin's `$f.tmp.$$`): two seats
        # claiming the same task in the same instant must not collide on it.
        $tmp = "$f.tmp.$PID"
        [System.IO.File]::WriteAllText($tmp, ($line + "`n"), (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $f -Force
        $script:MoeLiveMarkerLine = $line
    } catch {
        Remove-Item -LiteralPath "$f.tmp.$PID" -Force -ErrorAction SilentlyContinue
        Write-Host "[WARN] [attribution] could not write the live-session marker for ${TaskId}: $_ — a peer's pre-flight may recover this session's work as a checkpoint." -ForegroundColor Yellow
    }
}

# Drop OUR claim. Only ours: a byte-identical match against the line this
# session wrote. A peer that claimed the same task after us owns the file, and
# deleting its marker would re-arm the exact theft this mechanism prevents.
# Twin: live_marker_remove.
function Remove-MoeLiveMarker([string]$GitDir, [string]$TaskId) {
    if (-not $script:MoeLiveMarkerLine) { return }
    $f = Get-MoeLiveMarkerPath $GitDir $TaskId
    if (-not $f -or -not (Test-Path -LiteralPath $f)) { return }
    try {
        if ((Get-MoeLiveMarkerFirstLine $f) -eq $script:MoeLiveMarkerLine) {
            Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
            $script:MoeLiveMarkerLine = ''
        }
    } catch {}
}

# Unconditional delete, ignoring ownership. Only two callers may use it: the
# DONE/ARCHIVED prune (the task is over — nothing left to protect) and the
# `stale` branch of the recovery gate (the owner is PROVEN gone). Never call it
# on a live owner. Guards the empty path a rejected task id produces, because
# Remove-Item -LiteralPath '' is a binding error -ErrorAction cannot swallow.
# Twin: live_marker_clear.
function Clear-MoeLiveMarkerFile([string]$GitDir, [string]$TaskId) {
    $f = Get-MoeLiveMarkerPath $GitDir $TaskId
    if (-not $f) { return }
    Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
}

function Get-MoeLiveMarkerFirstLine([string]$Path) {
    try {
        foreach ($l in [System.IO.File]::ReadAllLines($Path)) { return $l }
    } catch { return '' }
    return ''
}

# Get-MoeLiveMarkerState — exactly one of:
#   none    no marker, or one we cannot parse -> recover (this is also every
#           task already in flight when this change lands)
#   self    our own process wrote it -> recover (the idle/resume paths re-enter
#           the pre-flight for a task this session already holds)
#   live    someone else's process is RUNNING and still matches its recorded
#           start token -> stand down
#   foreign the marker belongs to a host or pid namespace we cannot probe from
#           here -> stand down and say so; refusing to steal is recoverable by
#           a human, a wrong recovery is not
#   stale   the owner's process is gone, or the id was recycled (start token
#           mismatch) -> delete the marker and recover, exactly as before
# Also sets $script:MoeLiveOwner for the caller's message. Twin: live_marker_state.
$script:MoeLiveOwner = $null
function Get-MoeLiveMarkerState([string]$GitDir, [string]$TaskId) {
    $script:MoeLiveOwner = $null
    $f = Get-MoeLiveMarkerPath $GitDir $TaskId
    if (-not $f -or -not (Test-Path -LiteralPath $f)) { return 'none' }
    $line = Get-MoeLiveMarkerFirstLine $f
    if ($line -notlike '#moe-live v1 *') { return 'none' }
    $o = @{ ProcId = ''; MarkerHost = ''; Ns = ''; Worker = ''; Start = '' }
    if ($line -match ' pid=(\S+)')     { $o.ProcId = $matches[1] }
    if ($line -match ' host=(\S+)')    { $o.MarkerHost = $matches[1] }
    if ($line -match ' ns=(\S+)')      { $o.Ns = $matches[1] }
    if ($line -match ' worker=(\S+)')  { $o.Worker = $matches[1] }
    if ($line -match ' start=(\S+)')   { $o.Start = $matches[1] }
    if ($o.ProcId -notmatch '^\d+$') { return 'none' }
    $script:MoeLiveOwner = $o
    if ($o.MarkerHost -ne (Get-MoeLiveMarkerHost) -or $o.Ns -ne (Get-MoeLiveMarkerNs)) { return 'foreign' }
    if ([int]$o.ProcId -eq $PID) { return 'self' }
    $proc = $null
    try { $proc = Get-Process -Id ([int]$o.ProcId) -ErrorAction SilentlyContinue }
    catch {
        # The probe failed to ANSWER (a dead id returns $null instead). Treat
        # that as ALIVE: a needless stand-down is recoverable by a human, a
        # wrong recovery is the byte-loss class this exists to prevent.
        return 'live'
    }
    if ($null -eq $proc) { return 'stale' }
    # Same id, different process: a recycled id is not the owner. When either
    # side has no token the probe is identity-only and a running id counts as
    # the owner — the safe side.
    $now = ''
    try { $now = ([string]$proc.StartTime.ToUniversalTime().Ticks) } catch { return 'live' }
    if ($o.Start -and $now -and $o.Start -ne $now) { return 'stale' }
    return 'live'
}

# $true when SOMEONE ELSE still holds the task's bytes (running here, or on a
# host/namespace we cannot probe). Twin: live_marker_foreign_live.
function Test-MoeLiveMarkerForeignLive([string]$GitDir, [string]$TaskId) {
    $s = Get-MoeLiveMarkerState $GitDir $TaskId
    return ($s -eq 'live' -or $s -eq 'foreign')
}

# ASSERTED / PLANNED tiers of ONE task record, exactly as the daemon's
# get_commit_scope derives them (completeTask.ts semantics for asserted).
function Get-MoeTaskDeclaredSets($Task) {
    $asserted = @()
    $planned = @()
    $steps = @()
    $plan = Get-MoeProp $Task 'implementationPlan'
    if ($plan) { $steps = @($plan) }
    foreach ($s in $steps) {
        if ($null -eq $s) { continue }
        $mod = Get-MoeProp $s 'modifiedFiles'
        $aff = Get-MoeProp $s 'affectedFiles'
        $new = Get-MoeProp $s 'newFiles'
        if ((Get-MoeProp $s 'status') -eq 'COMPLETED') {
            if ($null -ne $mod) { $asserted += @(Get-MoeStringList $mod) } else { $asserted += @(Get-MoeStringList $aff) }
        }
        $planned += @(Get-MoeStringList $aff)
        $planned += @(Get-MoeStringList $new)
        $planned += @(Get-MoeStringList $mod)
    }
    $asserted += @(Get-MoeStringList (Get-MoeProp $Task 'filesModified'))
    $asserted += @(Get-MoeStringList (Get-MoeProp $Task 'declaredFiles'))
    $asserted += @(Get-MoeStringList (Get-MoeProp $Task 'touchedFiles'))
    $commits = Get-MoeProp $Task 'commits'
    if ($commits) {
        foreach ($c in @($commits)) {
            if ($null -eq $c) { continue }
            $inf = @(Get-MoeStringList (Get-MoeProp $c 'inferredPaths') | ForEach-Object { Get-MoePathKey (ConvertTo-MoeNormalPath $_) })
            foreach ($p in @(Get-MoeStringList (Get-MoeProp $c 'paths'))) {
                if ($inf -contains (Get-MoePathKey (ConvertTo-MoeNormalPath $p))) { continue }
                $asserted += $p
            }
        }
    }
    $planned += @(Get-MoeStringList (Get-MoeProp $Task 'inferredPaths'))
    return @{ Asserted = @($asserted); Planned = @($planned) }
}

# Disk fallback when moe.get_commit_scope is unavailable (old daemon, daemon
# down): own record + every other .moe/tasks/*.json. Policy is forced to
# undeclared=never and peersActive=true — without the daemon we cannot know
# who else is live, so only declared paths may land.
function Get-MoeDiskScope([string]$TaskId) {
    $scope = @{
        Source = 'disk'; Found = $false; TaskId = $TaskId; Title = ''; Status = ''; ReopenCount = 0
        OwnerSet = $false; Owner = $null; Protected = $null; FinalizingSet = $false; Finalizing = $null
        Asserted = @(); Declared = @(); Planned = @(); TouchedFiles = @(); InferredPaths = @(); UnattributedPaths = @()
        PeerDeclared = @{}; LivePeerIds = @(); LivePeerIdsKnown = $false; PeersActive = $true; ForceNever = $true
    }
    $tasksDir = Join-Path $moeDir 'tasks'
    $ownPath = Join-Path $tasksDir "$TaskId.json"
    if (-not (Test-Path -LiteralPath $ownPath)) { $ownPath = Join-Path $tasksDir "task-$TaskId.json" }
    $own = $null
    if (Test-Path -LiteralPath $ownPath) {
        try { $own = Get-Content -Raw -LiteralPath $ownPath | ConvertFrom-Json } catch { $own = $null }
    }
    if ($own) {
        $scope.Found = $true
        $t = Get-MoeProp $own 'title'; if ($t -is [string]) { $scope.Title = $t }
        $st = Get-MoeProp $own 'status'; if ($st -is [string]) { $scope.Status = $st }
        $rc = Get-MoeProp $own 'reopenCount'; if ($rc) { try { $scope.ReopenCount = [int]$rc } catch {} }
        # Raw, for Get-MoeOwnerGuard: an absent key is an unknown owner.
        $aw = $own.PSObject.Properties['assignedWorkerId']; if ($aw) { $scope.OwnerSet = $true; $scope.Owner = $aw.Value }
        $sets = Get-MoeTaskDeclaredSets $own
        $scope.Asserted = @($sets.Asserted)
        $scope.Declared = @(Get-MoeStringList (Get-MoeProp $own 'declaredFiles'))
        $scope.Planned = @($sets.Planned)
        $scope.TouchedFiles = @(Get-MoeStringList (Get-MoeProp $own 'touchedFiles'))
        $scope.InferredPaths = @(Get-MoeStringList (Get-MoeProp $own 'inferredPaths'))
        $scope.UnattributedPaths = @(Get-MoeStringList (Get-MoeProp $own 'unattributedPaths'))
    }
    if (Test-Path -LiteralPath $tasksDir) {
        foreach ($f in @(Get-ChildItem -LiteralPath $tasksDir -File -Filter '*.json' -ErrorAction SilentlyContinue)) {
            if ($own -and $f.FullName -eq (Get-Item -LiteralPath $ownPath).FullName) { continue }
            $peer = $null
            try { $peer = Get-Content -Raw -LiteralPath $f.FullName | ConvertFrom-Json } catch { continue }
            if (-not $peer) { continue }
            $pid2 = Get-MoeProp $peer 'id'
            if ($pid2 -isnot [string] -or -not $pid2 -or $pid2 -eq $TaskId) { continue }
            $pst = Get-MoeProp $peer 'status'
            if ($pst -eq 'DONE' -or $pst -eq 'ARCHIVED') { continue }
            $psets = Get-MoeTaskDeclaredSets $peer
            # TaskId: a path's first claimant; TaskIds: every contributing open
            # task in enumeration order; Editing: those with an IN_PROGRESS step
            # naming it. No activity data here, so any IN_PROGRESS step counts
            # (fail closed; sh twin).
            $editKeys = @()
            $steps2 = @()
            $plan2 = Get-MoeProp $peer 'implementationPlan'
            if ($plan2) { $steps2 = @($plan2) }
            foreach ($s in $steps2) {
                if ($null -eq $s -or (Get-MoeProp $s 'status') -ne 'IN_PROGRESS') { continue }
                foreach ($q in @(Get-MoeStringList (Get-MoeProp $s 'affectedFiles')) + @(Get-MoeStringList (Get-MoeProp $s 'newFiles')) + @(Get-MoeStringList (Get-MoeProp $s 'modifiedFiles'))) {
                    $editKeys += Get-MoePathKey (ConvertTo-MoeNormalPath $q)
                }
            }
            foreach ($p in @($psets.Asserted) + @($psets.Planned) + @(Get-MoeStringList (Get-MoeProp $peer 'touchedFiles'))) {
                $n = ConvertTo-MoeNormalPath $p
                if (-not $n) { continue }
                $k = Get-MoePathKey $n
                if (-not $scope.PeerDeclared.ContainsKey($k)) { $scope.PeerDeclared[$k] = @{ Path = $n; TaskId = $pid2; TaskIds = @(); Editing = @() } }
                $d = $scope.PeerDeclared[$k]
                if ($d.TaskIds -cnotcontains $pid2) {
                    $d.TaskIds += $pid2
                    if ($editKeys -ccontains $k) { $d.Editing += $pid2 }
                }
            }
        }
    }
    return $scope
}

# moe.get_commit_scope RPC, disk fallback on any failure. Paths in the
# returned sets are ROOT-relative (as declared); callers convert with REL.
function Get-MoeCommitScope([string]$TaskId, [string]$Phase, [string]$Sid) {
    $resp = $null
    try {
        $scopeArgs = @{ taskId = $TaskId; workerId = $WorkerId; sessionId = $Sid; phase = $Phase }
        # `since` widens the daemon's peer-liveness window to this session's
        # pre-flight instant (SID = <workerId>@<preflight-iso>); only a
        # parsable timestamp may travel or the daemon rejects the whole call.
        if ($Sid -match '@(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)$') { $scopeArgs.since = $matches[1] }
        $resp = Invoke-MoeRpc -Tool 'get_commit_scope' -Args $scopeArgs
    } catch { $resp = $null }
    if ($resp -and ($resp -isnot [string]) -and $resp.PSObject.Properties['taskId'] -and $resp.PSObject.Properties['asserted']) {
        $scope = @{
            Source = 'rpc'; Found = $true; TaskId = [string]$resp.taskId; Title = ''; Status = ''; ReopenCount = 0
            OwnerSet = $false; Owner = $null; Protected = $null; FinalizingSet = $false; Finalizing = $null
            Asserted = @(); Declared = $null; Planned = @(); TouchedFiles = @(); InferredPaths = @(); UnattributedPaths = @()
            PeerDeclared = @{}; LivePeerIds = @(); LivePeerIdsKnown = $true; PeersActive = $false; ForceNever = $false
        }
        $t = Get-MoeProp $resp 'title'; if ($t -is [string]) { $scope.Title = $t }
        $st = Get-MoeProp $resp 'status'; if ($st -is [string]) { $scope.Status = $st }
        $rc = Get-MoeProp $resp 'reopenCount'; if ($rc) { try { $scope.ReopenCount = [int]$rc } catch {} }
        # Raw, for Get-MoeOwnerGuard: JSON null (unassigned) and an absent key differ.
        $aw = $resp.PSObject.Properties['assignedWorkerId']; if ($aw) { $scope.OwnerSet = $true; $scope.Owner = $aw.Value }
        $ap = $resp.PSObject.Properties['assigneeProtected']; if ($ap) { $scope.Protected = $ap.Value }
        # Raw, for Get-MoeOwnerGuard: JSON null (nothing finalizing) and an absent key (older daemon) differ.
        $fp = $resp.PSObject.Properties['finalizingAttempt']; if ($fp) { $scope.FinalizingSet = $true; $scope.Finalizing = $fp.Value }
        $scope.Asserted = @(Get-MoeStringList (Get-MoeProp $resp 'asserted'))
        # moe.declare_files, the part of asserted committed regardless of the
        # baseline. Absent (a daemon older than the field) stays $null, which
        # keeps that behaviour for every asserted path (sh twin: DECLARED).
        $declaredProp = $resp.PSObject.Properties['declared']
        if ($declaredProp -and $declaredProp.Value -is [array]) { $scope.Declared = @(Get-MoeStringList $declaredProp.Value) }
        $scope.Planned = @(Get-MoeStringList (Get-MoeProp $resp 'planned'))
        $scope.TouchedFiles = @(Get-MoeStringList (Get-MoeProp $resp 'touchedFiles'))
        $scope.InferredPaths = @(Get-MoeStringList (Get-MoeProp $resp 'inferredPaths'))
        $scope.UnattributedPaths = @(Get-MoeStringList (Get-MoeProp $resp 'unattributedPaths'))
        $scope.LivePeerIds = @(Get-MoeStringList (Get-MoeProp $resp 'livePeerIds'))
        $pa = Get-MoeProp $resp 'peersActive'
        $scope.PeersActive = [bool]($pa -eq $true)
        $pd = Get-MoeProp $resp 'peerDeclared'
        if ($pd) {
            foreach ($e in @($pd)) {
                if ($null -eq $e) { continue }
                $pp = Get-MoeProp $e 'path'
                $pt = Get-MoeProp $e 'taskId'
                if ($pp -isnot [string] -or -not $pp) { continue }
                $n = ConvertTo-MoeNormalPath $pp
                if (-not $n) { continue }
                $k = Get-MoePathKey $n
                # Idle: every entry for the key reports peerActive as a JSON
                # false. Absent or anything else (an older daemon) is active;
                # disk-scope entries carry no Idle at all (sh twin: PEER_IDLE).
                $pa2 = Get-MoeProp $e 'peerActive'
                $idle = ($pa2 -is [bool]) -and ($pa2 -eq $false)
                if (-not $scope.PeerDeclared.ContainsKey($k)) { $scope.PeerDeclared[$k] = @{ Path = $n; TaskId = [string]$pt; Idle = $idle; TaskIds = @([string]$pt); Editing = @() } }
                else { $scope.PeerDeclared[$k].Idle = ($scope.PeerDeclared[$k].Idle -and $idle) }
                # TaskIds: every contesting task (the first entry's taskId, then
                # each entry's taskIds); Editing: those mid-step on the path
                # (editingTaskIds). Read raw: Get-MoeProp unrolls ["x"] to "x"
                # and [] to $null. A missing or non-list field (an older daemon)
                # adds nothing, so it lands byte-for-byte as before (sh twin).
                $d = $scope.PeerDeclared[$k]
                $tp = $e.PSObject.Properties['taskIds']
                foreach ($t in @(if ($tp -and $tp.Value -is [array]) { Get-MoeStringList $tp.Value })) {
                    if ($t -and $d.TaskIds -cnotcontains $t) { $d.TaskIds += $t }
                }
                $ep = $e.PSObject.Properties['editingTaskIds']
                foreach ($t in @(if ($ep -and $ep.Value -is [array]) { Get-MoeStringList $ep.Value })) {
                    if ($d.Editing -cnotcontains $t) { $d.Editing += $t }
                }
                # Active: those with a session (activeTaskIds), set only when an
                # entry for the key carries that list (sh twin: PEER_ACTIVE_IDS).
                $ap = $e.PSObject.Properties['activeTaskIds']
                if ($ap -and $ap.Value -is [array]) {
                    if ($null -eq $d.Active) { $d.Active = @() }
                    foreach ($t in @(Get-MoeStringList $ap.Value)) {
                        if ($d.Active -cnotcontains $t) { $d.Active += $t }
                    }
                }
            }
        }
        return $scope
    }
    $disk = Get-MoeDiskScope $TaskId
    Write-Host "[attribution] moe.get_commit_scope unavailable; using the on-disk task records (declared paths only, peers presumed active)." -ForegroundColor Yellow
    return $disk
}

# May this session land the task's bytes? Fetches the postflight scope and
# returns @{ Code; Detail; Scope }, Code '' = it may; a failure in here is
# OWNER_UNKNOWN. Twin: landing_owner_guard; rule: **Owner guard** in scripts/CLAUDE.md.
# ponytail: the scope read and the landing CAS are two steps, not one atomic check.
function Get-MoeOwnerGuard([string]$TaskId, [string]$Sid) {
    $active = 'MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE'
    $g = @{ Code = 'MOE_COMMIT_REFUSED_OWNER_UNKNOWN'; Detail = 'the ownership check did not run'; Scope = $null }
    try {
        $s = Get-MoeCommitScope $TaskId 'postflight' $Sid
        $g.Scope = $s
        $owner = $s.Owner
        if (-not $s.OwnerSet -or $s.TaskId -cne $TaskId) { $g.Detail = 'its commit scope names no owner'; return $g }
        if ($null -ne $owner -and $owner -isnot [string]) { $g.Detail = 'its commit scope has a malformed owner'; return $g }
        if ($WorkerId -and $owner -ceq $WorkerId) { $g.Code = ''; $g.Detail = ''; return $g }
        if ($null -ne $owner) {
            if ($s.Source -ne 'rpc') { $g.Detail = "it is assigned to $owner and the daemon is unreachable"; return $g }
            if ($s.Protected -is [bool] -and $s.Protected) { $g.Code = $active; $g.Detail = "it is assigned to $owner, a live seat or one holding an open attempt"; return $g }
            if ($s.Protected -isnot [bool]) { $g.Detail = "it is assigned to $owner with no assigneeProtected answer"; return $g }
        }
        # get_commit_scope.finalizingAttempt decides when it is null or well-formed; an absent or
        # malformed field (older daemon) or the disk scope falls back to the records scan below.
        $fa = $s.Finalizing; $faId = Get-MoeProp $fa 'attemptId'; $faW = Get-MoeProp $fa 'workerId'
        if ($s.Source -eq 'rpc' -and $s.FinalizingSet -and ($null -eq $fa -or ($fa -is [System.Management.Automation.PSCustomObject] -and
                $faId -is [string] -and $faId.Trim() -and $faW -is [string] -and $faW.Trim() -and (Test-MoeGeneration (Get-MoeProp $fa 'generation'))))) {
            if ($null -ne $fa -and $faW -cne $WorkerId) { $g.Code = $active; $g.Detail = "attempt $faId of $faW is still finalizing"; return $g }
            $g.Code = ''; $g.Detail = ''; return $g
        }
        $files = @()
        try { $files = @(Get-ChildItem -LiteralPath (Join-Path $projectPath '.moe/attempts') -Filter '*.json' -ErrorAction Stop | Sort-Object Name) } catch { }
        foreach ($f in $files) {
            try { $t = [IO.File]::ReadAllText($f.FullName) } catch { continue }
            if ($t.IndexOf($TaskId, [StringComparison]::Ordinal) -lt 0) { continue }   # raw-text pre-filter, a superset of the taskId match below
            try { $a = $t | ConvertFrom-Json -ErrorAction Stop } catch { continue }
            if ($a -isnot [System.Management.Automation.PSCustomObject] -or $a.phase -isnot [string] -or $a.phase -cne 'finalizing' -or
                $a.taskId -isnot [string] -or $a.taskId -cne $TaskId) { continue }
            $aid = $a.id; $w = $a.workerId
            if ($aid -is [string] -and $aid.Trim() -and $w -is [string] -and $w.Trim() -and $w -cne $WorkerId -and (Test-MoeGeneration $a.generation)) {
                $g.Code = $active; $g.Detail = "attempt $aid of $w is still finalizing"; return $g
            }
        }
        $g.Code = ''; $g.Detail = ''
    } catch { $g.Code = 'MOE_COMMIT_REFUSED_OWNER_UNKNOWN'; $g.Detail = "the ownership check failed: $_" }
    return $g
}

# Record Get-MoeOwnerGuard's refusal (no sha, ref, push or path field); no byte,
# index entry, ref or baseline row is touched. Twin: landing_refuse_owner.
function Send-MoeOwnerRefusal([string]$TaskId, [string]$Kind, [string]$Status, [string]$Sid, [hashtable]$Guard, $CliExit = $null) {
    Write-Host "[WARN] $($Guard.Code): task $TaskId -- $($Guard.Detail); this session is not its owner, so it lands none of the task's bytes (tree and baseline left as they are)." -ForegroundColor Yellow
    $rec = @{ taskId = $TaskId; outcome = 'refused'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; code = $Guard.Code; message = $Guard.Detail }
    if ($null -ne $CliExit) { $rec.cliExitCode = $CliExit }
    Send-MoeRecordCommit $rec | Out-Null
}

# True when a wrapper- or daemon-written record names the task's profile
# verified-local (CQ-V08b): this session's pinned profile for its own task, the
# newest readable .moe/attempts record of the task (highest generation; an
# unreadable record is skipped, never trusted), or the task's receipt journal's
# own profile. Never an environment variable a CLI can set. Twin: strong_landing_task.
function Test-MoeStrongLandingTask([string]$TaskId, [string]$GitDir) {
    if ($TaskId -ceq $preflightTaskId -and $script:PinnedAttemptProfile -ceq 'verified-local') { return $true }
    $newest = $null; $strong = $false; $files = @()
    try { $files = @(Get-ChildItem -LiteralPath (Join-Path $projectPath '.moe/attempts') -Filter '*.json' -ErrorAction Stop) } catch { }
    foreach ($f in $files) {
        try { $t = [IO.File]::ReadAllText($f.FullName) } catch { continue }
        if ($t.IndexOf($TaskId, [StringComparison]::Ordinal) -lt 0) { continue }   # raw-text pre-filter, a superset of the taskId match below
        try { $a = $t | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        $g = Get-MoeProp $a 'generation'
        if ((Get-MoeProp $a 'taskId') -cne $TaskId -or -not ($g -is [int] -or $g -is [long])) { continue }
        $s = (Get-MoeProp (Get-MoeProp $a 'executionPolicySnapshot') 'profile') -ceq 'verified-local'
        # A generation tie counts as strong: fail closed.
        if ($null -eq $newest -or $g -gt $newest -or ($g -eq $newest -and $s)) { $newest = $g; $strong = $s }
    }
    if ($strong) { return $true }
    $journal = Get-MoeReceiptJournalPath $GitDir $TaskId
    try { return [bool]($journal -and (Get-MoeProp ([IO.File]::ReadAllText($journal) | ConvertFrom-Json -ErrorAction Stop) 'profile') -ceq 'verified-local') } catch { return $false }
}

# Under the strong profile only a verified completion moves the target: record
# the checkpoint's refusal. No byte, index entry, ref, rescue ref or baseline
# row is touched, so the bytes stay for that completion. Twin: landing_refuse_strong.
function Send-MoeStrongRefusal([string]$TaskId, [string]$Kind, [string]$Status, [string]$Sid, [string]$Top, $CliExit = $null) {
    $branch = ''
    $r = Invoke-MoeGit -Top $Top -GitArgs @('symbolic-ref', '--short', '-q', 'HEAD')
    if ($r.Rc -eq 0) { $branch = ($r.Out -join '').Trim() }
    if (-not $branch) {
        $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--abbrev-ref', 'HEAD')
        if ($r.Rc -eq 0) { $branch = ($r.Out -join '').Trim() }
    }
    $detail = "it runs under the strong profile (verified-local), where only a verified completion moves $branch"
    Write-Host "[WARN] MOE_COMMIT_REFUSED_STRONG_CHECKPOINT: task $TaskId -- $detail; its bytes and baseline stay for that completion (no ref, rescue ref or index written)." -ForegroundColor Yellow
    $rec = @{ taskId = $TaskId; outcome = 'refused'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; code = 'MOE_COMMIT_REFUSED_STRONG_CHECKPOINT'; message = $detail }
    if ($null -ne $CliExit) { $rec.cliExitCode = $CliExit }
    Send-MoeRecordCommit $rec | Out-Null
}

function Test-MoeDenyPath([string]$TopPath, [string]$XY, [string]$Rel, [hashtable]$Settings) {
    $k = Get-MoePathKey $TopPath
    $r = Get-MoePathKey $Rel
    # When the Moe project is nested in a larger repo (ROOT != TOP) the OUTER
    # repo's .moe/tool-config paths are denied too (bare-root prefix) — another
    # fleet's board state must never be attributed to this task. Same roots
    # list as the sh twin's denied().
    $denyRoots = @($r)
    if ($r) { $denyRoots += '' }
    foreach ($dr in $denyRoots) {
        if ($k.StartsWith("$dr.moe/")) { return $true }
        if ($k -eq "$dr.mcp.json") { return $true }
        foreach ($pre in @('.codex/', '.gemini/', '.grok/', '.claude/agents/', '.worktrees/', '.moe-worktree', 'logs/moe-usage/')) {
            if ($k.StartsWith("$dr$pre")) { return $true }
        }
        if ($k -eq "$dr.claude/settings.local.json") { return $true }
        if ($XY -eq '??' -and $k.StartsWith("$dr.serena/")) { return $true }
    }
    if ($Settings -and $Settings.exclude) {
        foreach ($ex in @($Settings.exclude)) {
            $n = ConvertTo-MoeNormalPath $ex
            if (-not $n) { continue }
            if ($k.StartsWith((Get-MoePathKey "$Rel$n"))) { return $true }
        }
    }
    return $false
}

# Section 6 of the design, exactly. Inputs are TOP-relative snapshots; declared
# sets arrive ROOT-relative and are converted with REL here.
# Resolve a relative import specifier against the importer's TOP-relative
# directory; '' when it escapes the repository.
function Resolve-MoeRelativeSpecifier([string]$Dir, [string]$Spec) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($seg in @($Dir -split '/')) { if ($seg) { $parts.Add($seg) } }
    foreach ($seg in @($Spec -split '/')) {
        if ($seg -eq '' -or $seg -eq '.') { continue }
        if ($seg -eq '..') {
            if ($parts.Count -eq 0) { return '' }
            $parts.RemoveAt($parts.Count - 1)
            continue
        }
        $parts.Add($seg)
    }
    return ($parts -join '/')
}

# TypeScript/Node resolution of one relative target: the literal path, the
# `.js -> .ts/.tsx/.mts/.cts` source behind an ESM bridge specifier, and the
# extensionless/index forms. Present when HEAD has it or it lands beside the
# importer in this same commit. Extensionless means no SOURCE extension: a dot
# inside the last segment ('[...path]' -> '.path]', 'vite.config') still gets
# the appended forms (bash twin: importee_present; 2026-11-05, a test importing
# '../pages/api/platform/[...path]' was held twice while HEAD had '[...path].ts').
function Test-MoeImporteePresent([string]$Target, [hashtable]$Head, [hashtable]$Landing) {
    $ext = [System.IO.Path]::GetExtension($Target).ToLowerInvariant()
    $stem = if ($ext) { $Target.Substring(0, $Target.Length - $ext.Length) } else { $Target }
    $cands = @($Target)
    if ($ext -eq '.js') { $cands += @("$stem.ts", "$stem.tsx", "$stem.mts", "$stem.cts") }
    elseif ($ext -eq '.mjs') { $cands += @("$stem.mts") }
    elseif ($ext -eq '.cjs') { $cands += @("$stem.cts") }
    elseif ($ext -eq '.jsx') { $cands += @("$stem.tsx") }
    elseif (@('.ts', '.tsx', '.mts', '.cts') -notcontains $ext) { $cands += @("$Target.ts", "$Target.tsx", "$Target.js", "$Target.mjs", "$Target.mts", "$Target/index.ts", "$Target/index.tsx", "$Target/index.js") }
    foreach ($c in $cands) {
        $k = Get-MoePathKey $c
        if ($Head.ContainsKey($k) -or $Landing.ContainsKey($k)) { return $true }
    }
    return $false
}

# Lex only literal module edges, without executing source or needing a project
# compiler. Strings/comments/regex/template text are opaque; ${...} is code.
# This is not a type checker: computed specifiers remain runtime expressions.
function Read-MoeJsxImportTokens([string]$Text, [ref]$Offset) {
    $items = New-Object 'System.Collections.Generic.List[object]'
    $depth = 0
    do {
        if ($Offset.Value -ge $Text.Length) { throw 'unparseable-source' }
        $ch = $Text[$Offset.Value]
        if ($ch -eq '{') {
            $Offset.Value++; $items.Add(@{ Kind='punct'; Value='(' })
            foreach ($token in @(Read-MoeImportTokens $Text $Offset $true $true)) { $items.Add($token) }
            $items.Add(@{ Kind='punct'; Value=')' }); continue
        }
        if ($ch -ne '<') { $Offset.Value++; continue }
        $Offset.Value++
        $closing = $Offset.Value -lt $Text.Length -and $Text[$Offset.Value] -eq '/'
        if ($closing) { $Offset.Value++ }
        $last = ''; $ended = $false
        while ($Offset.Value -lt $Text.Length) {
            $ch = $Text[$Offset.Value]; $Offset.Value++
            if ($ch -eq '"' -or $ch -eq "'") {
                $quote = $ch; $quoteClosed = $false
                while ($Offset.Value -lt $Text.Length) {
                    $ch = $Text[$Offset.Value]; $Offset.Value++
                    if ($ch -eq $quote) { $quoteClosed = $true; break }
                }
                if (-not $quoteClosed) { throw 'unparseable-source' }
            } elseif ($ch -eq '{') {
                $items.Add(@{ Kind='punct'; Value='(' })
                foreach ($token in @(Read-MoeImportTokens $Text $Offset $true $true)) { $items.Add($token) }
                $items.Add(@{ Kind='punct'; Value=')' })
            } elseif ($ch -eq '>') {
                if ($closing) { $depth-- } elseif ($last -ne '/') { $depth++ }
                $ended = $true; break
            }
            if (-not [char]::IsWhiteSpace($ch)) { $last = [string]$ch }
        }
        if (-not $ended) { throw 'unparseable-source' }
    } while ($depth -gt 0)
    $items.Add(@{ Kind='opaque'; Value='jsx' })
    return $items.ToArray()
}

function Read-MoeImportTokens([string]$Text, [ref]$Offset, [bool]$TemplateExpression = $false, [bool]$Jsx = $false) {
    $items = New-Object 'System.Collections.Generic.List[object]'
    $depth = 0
    while ($Offset.Value -lt $Text.Length) {
        $i = $Offset.Value; $ch = $Text[$i]
        if ([char]::IsWhiteSpace($ch)) { $Offset.Value++; continue }
        if ($TemplateExpression -and $ch -eq '}' -and $depth -eq 0) { $Offset.Value++; return $items.ToArray() }
        if ($ch -eq '/' -and $i + 1 -lt $Text.Length -and $Text[$i + 1] -eq '/') {
            while ($Offset.Value -lt $Text.Length -and $Text[$Offset.Value] -notin @("`r", "`n")) { $Offset.Value++ }
            continue
        }
        if ($ch -eq '/' -and $i + 1 -lt $Text.Length -and $Text[$i + 1] -eq '*') {
            $end = $Text.IndexOf('*/', $i + 2, [StringComparison]::Ordinal)
            if ($end -lt 0) { throw 'unparseable-source' }
            $Offset.Value = $end + 2; continue
        }
        if ($ch -eq '"' -or $ch -eq "'") {
            $quote = $ch; $value = New-Object Text.StringBuilder; $closed = $false; $Offset.Value++
            while ($Offset.Value -lt $Text.Length) {
                $ch = $Text[$Offset.Value]; $Offset.Value++
                if ($ch -eq $quote) { $closed = $true; break }
                if ($ch -eq "`r" -or $ch -eq "`n") { throw 'unparseable-source' }
                if ($ch -eq '\') {
                    if ($Offset.Value -ge $Text.Length) { throw 'unparseable-source' }
                    $ch = $Text[$Offset.Value]; $Offset.Value++
                    if ($ch -eq "`r" -or $ch -eq "`n") {
                        if ($ch -eq "`r" -and $Offset.Value -lt $Text.Length -and $Text[$Offset.Value] -eq "`n") { $Offset.Value++ }
                        continue
                    }
                    if ($ch -ceq 'x' -or $ch -ceq 'u') {
                        $count = if ($ch -ceq 'x') { 2 } else { 4 }
                        $start = $Offset.Value
                        if ($ch -ceq 'u' -and $start -lt $Text.Length -and $Text[$start] -eq '{') {
                            $start++; $end = $Text.IndexOf('}', $start); $count = $end - $start
                            if ($count -lt 1 -or $count -gt 6) { throw 'unparseable-source' }
                            $Offset.Value = $end + 1
                        } else { $Offset.Value += $count }
                        if ($start + $count -gt $Text.Length) { throw 'unparseable-source' }
                        $hex = $Text.Substring($start, $count)
                        if ($hex -notmatch '^[0-9a-fA-F]+$') { throw 'unparseable-source' }
                        $codepoint = [Convert]::ToInt32($hex, 16)
                        if ($codepoint -le 65535) { [void]$value.Append([char]$codepoint) }
                        else { [void]$value.Append([char]::ConvertFromUtf32($codepoint)) }
                        continue
                    }
                    $escaped = switch -CaseSensitive ([string]$ch) {
                        'n' { "`n" }; 'r' { "`r" }; 't' { "`t" }; 'b' { [string][char]8 }
                        'f' { [string][char]12 }; 'v' { [string][char]11 }; '0' { [string][char]0 }; default { [string]$ch }
                    }
                    [void]$value.Append($escaped); continue
                }
                [void]$value.Append($ch)
            }
            if (-not $closed) { throw 'unparseable-source' }
            $items.Add(@{ Kind='string'; Value=$value.ToString() }); continue
        }
        if ($ch -eq '`') {
            $Offset.Value++; $closed = $false
            while ($Offset.Value -lt $Text.Length) {
                $ch = $Text[$Offset.Value]; $Offset.Value++
                if ($ch -eq '\') { $Offset.Value++; continue }
                if ($ch -eq '`') { $closed = $true; break }
                if ($ch -eq '$' -and $Offset.Value -lt $Text.Length -and $Text[$Offset.Value] -eq '{') {
                    $Offset.Value++; $items.Add(@{ Kind='punct'; Value='(' })
                    foreach ($token in @(Read-MoeImportTokens $Text $Offset $true $Jsx)) { $items.Add($token) }
                    $items.Add(@{ Kind='punct'; Value=')' })
                }
            }
            if (-not $closed) { throw 'unparseable-source' }
            $items.Add(@{ Kind='opaque'; Value='template' }); continue
        }
        $prior = if ($items.Count) { $items[$items.Count - 1].Value } else { '' }
        if ($Jsx -and $ch -eq '<') {
            $remaining = $Text.Substring($i)
            $tag = [regex]::Match($remaining, '^<([A-Za-z][A-Za-z0-9_.:-]*)(?=[\s/>])')
            $isElement = $remaining.StartsWith('<>')
            if ($tag.Success) {
                $name = [regex]::Escape($tag.Groups[1].Value)
                $isElement = [regex]::IsMatch($remaining, ('</' + $name + '\s*>')) -or [regex]::IsMatch($remaining, '^<[^<>]*?/\s*>')
            }
            if ($isElement) {
                foreach ($token in @(Read-MoeJsxImportTokens $Text $Offset)) { $items.Add($token) }
                continue
            }
        }
        # '>' also ends an arrow (=>): its expression body may start with a
        # regex. Match the sh lexer; otherwise a quote inside /["]/ is read
        # as a string opener and valid asserted source is held as unparseable.
        if ($ch -eq '/' -and ($prior -eq '' -or $prior -cin @('(', '[', '{', '=', ',', ':', ';', '!', '?', '&', '|', '>', '+', '-', '*', 'return', 'throw', 'case', 'yield', 'await', 'void', 'typeof', 'delete', 'else', 'do'))) {
            $Offset.Value++; $inClass = $false; $closed = $false
            while ($Offset.Value -lt $Text.Length) {
                $ch = $Text[$Offset.Value]; $Offset.Value++
                if ($ch -eq '\') { $Offset.Value++; continue }
                if ($ch -eq "`r" -or $ch -eq "`n") { throw 'unparseable-source' }
                if ($ch -eq '[') { $inClass = $true }
                if ($ch -eq ']') { $inClass = $false }
                if ($ch -eq '/' -and -not $inClass) { $closed = $true; break }
            }
            if (-not $closed) { throw 'unparseable-source' }
            while ($Offset.Value -lt $Text.Length -and $Text[$Offset.Value] -match '[A-Za-z]') { $Offset.Value++ }
            $items.Add(@{ Kind='opaque'; Value='regex' }); continue
        }
        if ($ch -match '[A-Za-z_$]') {
            $Offset.Value++
            while ($Offset.Value -lt $Text.Length -and $Text[$Offset.Value] -match '[A-Za-z0-9_$]') { $Offset.Value++ }
            $items.Add(@{ Kind='id'; Value=$Text.Substring($i, $Offset.Value - $i) }); continue
        }
        if ($ch -eq '{') { $depth++ }
        if ($ch -eq '}') { $depth-- }
        $items.Add(@{ Kind='punct'; Value=[string]$ch }); $Offset.Value++
    }
    if ($TemplateExpression) { throw 'unparseable-source' }
    return $items.ToArray()
}

function Get-MoeRelativeImports([string]$Text, [bool]$Jsx = $false) {
    $offset = 0; $tokens = @(Read-MoeImportTokens $Text ([ref]$offset) $false $Jsx)
    for ($i = 0; $i -lt $tokens.Count; $i++) {
        $token = $tokens[$i]; $kind = $token.Value; $specifier = $null
        if ($token.Kind -ne 'id' -or $kind -cnotin @('import', 'export', 'require')) { continue }
        if ($i -gt 0 -and $tokens[$i - 1].Value -eq '.') { continue }
        if ($i + 1 -ge $tokens.Count) { continue }
        $next = $tokens[$i + 1]
        if ($kind -ceq 'import' -and $next.Kind -eq 'string') { $specifier = $next.Value }
        elseif ($kind -cin @('import', 'require') -and $next.Value -eq '(') {
            if ($i + 3 -lt $tokens.Count -and $tokens[$i + 2].Kind -eq 'string' -and $tokens[$i + 3].Value -in @(')', ',')) { $specifier = $tokens[$i + 2].Value }
        } elseif ($kind -cne 'require' -and ($kind -ceq 'import' -or $next.Value -cin @('{', '*', 'type'))) {
            for ($j = $i + 1; $j + 1 -lt $tokens.Count; $j++) {
                $current = $tokens[$j]
                if ($current.Value -cin @(';', '=', 'const', 'let', 'var', 'function', 'class', 'return', 'import', 'export')) { break }
                if ($current.Kind -eq 'id' -and $current.Value -ceq 'from' -and $tokens[$j + 1].Kind -eq 'string') { $specifier = $tokens[$j + 1].Value; break }
            }
        }
        if ($null -ne $specifier -and ($specifier.StartsWith('./') -or $specifier.StartsWith('../'))) { Write-Output $specifier }
    }
}

# IMPORTEE GUARD. For every landing source file, every relative `from "./x"`,
# `import("./x")` and `require("./x")` must resolve against HEAD plus the
# files landing in this same commit. Returns @{ <pathKey> = <first unresolved
# specifier> }. Measured 2026-09-06: five whole-file landings in one afternoon
# committed an importer whose importee was still untracked (a peer's in-flight
# module, or the task's own file left off the declaration), so HEAD stopped
# resolving for every clean checkout while every worktree looked fine.
function Get-MoeMissingImportees([hashtable]$Git, [array]$Candidates, [string]$BaseRef = 'HEAD', [string]$IndexFile = '') {
    $out = @{}
    $srcExt = @('.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx')
    $src = @()
    $landing = @{}
    foreach ($c in @($Candidates)) {
        if (-not $c -or $c.Blob -eq 'D') { continue }
        $landing[(Get-MoePathKey $c.Path)] = $true
        if ($c.Reason -eq 'BOARD') { continue }
        $e = [System.IO.Path]::GetExtension($c.Path).ToLowerInvariant()
        if ($srcExt -contains $e) { $src += $c }
    }
    if ($src.Count -eq 0) { return $out }
    $head = @{}
    if ($BaseRef) {
        $ls = Invoke-MoeGit -Top $Git.Top -GitArgs @('ls-tree', '-r', '--name-only', '-z', $BaseRef)
        if ($ls.Rc -ne 0) {
            # A proven unborn branch has an empty base; other read failures
            # cannot establish which imports the prospective tree will contain.
            $unborn = $false
            if ($BaseRef -eq 'HEAD') {
                $symbolic = Invoke-MoeGit -Top $Git.Top -GitArgs @('symbolic-ref', '--quiet', 'HEAD')
                if ($symbolic.Rc -eq 0 -and $symbolic.Out.Count -eq 1) {
                    $ref = Invoke-MoeGit -Top $Git.Top -GitArgs @('show-ref', '--verify', '--quiet', $symbolic.Out[0])
                    $unborn = $ref.Rc -eq 1
                }
            }
            if (-not $unborn) {
                foreach ($c in $src) { $out[(Get-MoePathKey $c.Path)] = '<head-unavailable>' }
                return $out
            }
        } else {
            foreach ($n in @(($ls.Out -join '').Split([char]0))) { if ($n) { $head[(Get-MoePathKey $n)] = $true } }
        }
    }
    foreach ($c in @($Candidates)) { if ($c -and $c.Blob -eq 'D') { $head.Remove((Get-MoePathKey $c.Path)) } }
    $imports = @{}
    foreach ($c in $src) {
        $full = Join-Path $Git.Top $c.Path
        $key = Get-MoePathKey $c.Path
        $jsx = [System.IO.Path]::GetExtension($c.Path).ToLowerInvariant() -in @('.tsx', '.jsx')
        try {
            if ($IndexFile) {
                $encoding = [Console]::OutputEncoding
                try {
                    [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
                    $blob = Invoke-MoeGit -Top $Git.Top -IndexFile $IndexFile -GitArgs @('show', ":0:$($c.Path)")
                } finally { [Console]::OutputEncoding = $encoding }
                if ($blob.Rc -ne 0) { throw 'unparseable-source' }
                $text = $blob.Out -join "`n"
            } else { $text = [System.IO.File]::ReadAllText($full) }
            $imports[$key] = @(Get-MoeRelativeImports $text $jsx)
        }
        catch { $out[$key] = '<unparseable-source>'; $landing.Remove($key) }
    }
    # Removing an untracked dependency can invalidate earlier importers. Repeat
    # until stable; valid cycles remain intact, and a held tracked edit may fall
    # back to the version already in HEAD. Selected deletions never count.
    do {
        $removed = $false
        foreach ($c in $src) {
            $key = Get-MoePathKey $c.Path
            if ($out.ContainsKey($key)) { continue }
            $dir = ([System.IO.Path]::GetDirectoryName($c.Path) -replace '\\', '/')
            foreach ($spec in $imports[$key]) {
                $target = Resolve-MoeRelativeSpecifier $dir $spec
                if ($target -and (Test-MoeImporteePresent $target $head $landing)) { continue }
                $out[$key] = $spec; $landing.Remove($key); $removed = $true; break
            }
        }
    } while ($removed)
    return $out
}

# This task produced a dirty path's bytes: its session's editing tools wrote
# them, or they differ from what was already dirty when the session whose
# bytes land started ($Evidence = that session's P rows, pathKey -> @{Path;
# Blob}; unlike B, whose blobs can be days older than the session, these are
# its own pre-flight snapshot). $null evidence (a pre-flight that could not
# snapshot) fails closed: only TOOL counts. Twin: resolve_attribution own_bytes.
function Test-MoeOwnBytes([string]$Key, [string]$Blob, [hashtable]$Tool, $Evidence) {
    if ($Tool -and $Tool.ContainsKey($Key)) { return $true }
    if ($null -eq $Evidence) { return $false }
    return (-not $Evidence.ContainsKey($Key)) -or ($Evidence[$Key].Blob -cne $Blob)
}

# The dirty paths outside the DENY list whose bytes this task can vouch for
# (Test-MoeOwnBytes). A baseline rewrite carries the unlanded ones to the
# task's next session as C rows. Twin: resolve_attribution's `own`.
function Get-MoeOwnPaths([hashtable]$S, [hashtable]$Tool, $Evidence, [string]$Rel, [hashtable]$Settings) {
    foreach ($k in ($S.Keys | Sort-Object)) {
        $e = $S[$k]
        if ((Test-MoeDenyPath $e.Path $e.XY $Rel $Settings) -or -not (Test-MoeOwnBytes $k $e.Blob $Tool $Evidence)) { continue }
        Write-Output @{ Path = $e.Path; Blob = $e.Blob }
    }
}

# $true when the file at $FullPath has a line starting '<<<<<<< ' or '>>>>>>> '.
# A bare '=======' is no marker: setext headings use it. Bytes read 1:1 so a
# line starts at offset 0 or after LF, as the sh twin's binary line split.
# A symlink or a missing path holds none; an unreadable file counts as holding one.
function Test-MoeConflictMarkers([string]$FullPath) {
    if ((Test-MoeSymlink $FullPath) -or -not (Test-Path -LiteralPath $FullPath -PathType Leaf)) { return $false }
    try {
        $text = [Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($FullPath))
        return [regex]::IsMatch($text, '(?m)^(<<<<<<<|>>>>>>>) ')
    } catch { return $true }
}

# MERGE GUARD (sh twin: resolve_attribution's MERGE GUARD). A candidate unmerged
# in the shared index, or whose bytes hold a conflict-marker line while a merge,
# rebase, cherry-pick or revert is in progress, is held as
# MOE_ATTR_MERGE_IN_PROGRESS: it stays out of the commit and its bytes stay in
# the working tree for whoever concludes the operation (2026-12-13: a
# checkpoint landed five files mid-merge with their markers, and the branch
# stopped compiling). Returns @{ <pathKey> = $true }. Every landing's $Git names
# its git dir (Get-MoeGitTop); with none (a unit drill's hand-built $Git) there
# is no merge state to read, and with one an unreadable index throws.
function Get-MoeMergeHeldPaths([hashtable]$Git, [array]$Candidates) {
    $held = @{}
    if (@($Candidates).Count -eq 0 -or -not $Git.GitDir) { return $held }
    $ls = Invoke-MoeGit -Top $Git.Top -GitArgs @('ls-files', '-u', '-z')
    if ($ls.Rc -ne 0) { throw 'MOE_MERGE_STATE_UNREADABLE' }
    $unmerged = @{}
    foreach ($rec in @(($ls.Out -join "`n").Split([char]0))) {
        $tab = $rec.IndexOf("`t")
        if ($tab -ge 0) { $unmerged[(Get-MoePathKey $rec.Substring($tab + 1))] = $true }
    }
    $inProgress = $false
    foreach ($n in @('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply')) {
        if (Test-Path -LiteralPath (Join-Path $Git.GitDir $n)) { $inProgress = $true }
    }
    foreach ($c in @($Candidates)) {
        $k = Get-MoePathKey $c.Path
        if ($unmerged.ContainsKey($k) -or ($inProgress -and (Test-MoeConflictMarkers (Join-Path $Git.Top $c.Path)))) { $held[$k] = $true }
    }
    return $held
}

function Resolve-MoeAttribution {
    param(
        [Parameter(Mandatory = $true)][hashtable]$Git,
        [Parameter(Mandatory = $true)][hashtable]$S,
        [hashtable]$B,
        [hashtable]$U,
        [hashtable]$Tool,
        [Parameter(Mandatory = $true)][hashtable]$Scope,
        [Parameter(Mandatory = $true)][hashtable]$Settings,
        [Parameter(Mandatory = $true)][string]$TaskId,
        [string]$Mode = 'checkpoint',
        [string]$PolicyOverride = '',
        $Evidence = $null,
        $PreflightDirty = $null
    )
    $rel = $Git.Rel
    if ($null -eq $B) { $B = @{} }
    if ($null -eq $U) { $U = @{} }
    if ($null -eq $Tool) { $Tool = @{} }
    $undeclared = $Settings.undeclared
    if ($Scope.ForceNever) { $undeclared = 'never' }
    if ($PolicyOverride) { $undeclared = $PolicyOverride }
    $contestedPolicy = $Settings.contested

    $asserted = @{}
    foreach ($p in @($Scope.Asserted)) { $tp = ConvertTo-MoeTopPath $p $rel; if ($tp) { $asserted[(Get-MoePathKey $tp)] = $tp } }
    # moe.declare_files: the part of ASSERTED committed regardless of the
    # baseline. $null = a daemon older than the field, which keeps that
    # behaviour for every ASSERTED path (sh twin: DECLARED).
    $declared = $null
    if ($null -ne $Scope.Declared) {
        $declared = @{}
        foreach ($p in @($Scope.Declared)) { $tp = ConvertTo-MoeTopPath $p $rel; if ($tp) { $declared[(Get-MoePathKey $tp)] = $true } }
    }
    $planned = @{}
    foreach ($p in @($Scope.Planned)) { $tp = ConvertTo-MoeTopPath $p $rel; if ($tp) { $k = Get-MoePathKey $tp; if (-not $asserted.ContainsKey($k)) { $planned[$k] = $tp } } }
    $peer = @{}
    $peerIdle = @{}
    # $peerIds: every contesting task, the first claimant first; $peerEditing:
    # those mid-step on the path with a live session. An entry without the
    # keys (a hand-built scope) acts as @(TaskId) and @(): test $null before
    # @(...), since @($null) is one element (sh twin: PEER_IDS, PEER_EDITING).
    # $peerOrder: $peerIds in cause order -- editing, then active, then the
    # rest, each in $peerIds order -- so contested rows, trailers and held=
    # name the cause first (at 8f62fa0f held= named idle task-001d8ab3 while
    # live task-1e7f5a2d held the path). Built from $peerIds only; without
    # Active (an older daemon, the disk fallback) $peerIds order (sh twin:
    # peer_order). Explicit passes: Sort-Object is not stable in PS 5.1.
    $peerIds = @{}
    $peerEditing = @{}
    $peerOrder = @{}
    foreach ($k in $Scope.PeerDeclared.Keys) {
        $d = $Scope.PeerDeclared[$k]
        $tk = Get-MoePathKey "$rel$($d.Path)"
        $peer[$tk] = $d.TaskId
        $peerIdle[$tk] = ($d.Idle -eq $true)
        $peerIds[$tk] = @($d.TaskId)
        if ($null -ne $d.TaskIds) { $peerIds[$tk] = @($d.TaskIds) }
        $peerEditing[$tk] = @()
        if ($null -ne $d.Editing) { $peerEditing[$tk] = @($d.Editing) }
        $ids = $peerIds[$tk]; $ed = $peerEditing[$tk]
        $peerOrder[$tk] = $ids
        if ($null -ne $d.Active) {
            $ac = @($d.Active)
            $peerOrder[$tk] = @(@($ids | Where-Object { $ed -ccontains $_ }) +
                @($ids | Where-Object { $ed -cnotcontains $_ -and $ac -ccontains $_ }) +
                @($ids | Where-Object { $ed -cnotcontains $_ -and $ac -cnotcontains $_ }))
        }
    }
    $mine = @{}
    foreach ($k in $asserted.Keys) { $mine[$k] = $asserted[$k] }
    foreach ($k in $Tool.Keys) { $mine[$k] = $Tool[$k] }

    $ownRecordKey = Get-MoePathKey "$rel.moe/tasks/$TaskId.json"
    $tasksPrefix = Get-MoePathKey "$rel.moe/tasks/"
    $epicsPrefix = Get-MoePathKey "$rel.moe/epics/"
    $projectKey = Get-MoePathKey "$rel.moe/project.json"
    $memoryPrefix = Get-MoePathKey "$rel.serena/memories/"
    $taskIdKey = Get-MoePathKey $TaskId

    $candidates = @()
    $skipped = @()
    $unattributed = @()
    $contested = @()
    $foreign = 0
    $excluded = 0
    $assertedForeign = 0
    $own = @(Get-MoeOwnPaths $S $Tool $Evidence $rel $Settings)

    foreach ($k in ($S.Keys | Sort-Object)) {
        $entry = $S[$k]
        $p = $entry.Path
        $blob = $entry.Blob
        $changed = (-not $B.ContainsKey($k)) -or ($B[$k].Blob -ne $blob)

        # BOARD: own record ALWAYS while dirty (sh board_always; spec section 6
        # — the daemon rewrites it on every transition and it must land even
        # when a previous session's baseline already carried it); epics,
        # project.json and non-live-peer task records only when changed this
        # session.
        $isBoard = $false
        if ($Settings.commitBoardState) {
            if ($k -eq $ownRecordKey) {
                $isBoard = $true
            } elseif ($k -eq $projectKey -or ($k.StartsWith($epicsPrefix) -and $k.EndsWith('.json'))) {
                $isBoard = $changed
            } elseif ($k.StartsWith($tasksPrefix) -and $k.EndsWith('.json') -and $changed -and $Scope.LivePeerIdsKnown) {
                # Another task's record: only when its assignee is not a live
                # peer — and NEVER in disk-fallback mode (LivePeerIdsKnown is
                # false: liveness is unknowable, so no other task's record is a
                # board candidate; same rule as the sh twin's fallback scope).
                $assignee = ''
                try {
                    $recObj = Get-Content -Raw -LiteralPath (Join-Path $Git.Top $p) | ConvertFrom-Json
                    $a = Get-MoeProp $recObj 'assignedWorkerId'
                    if ($a -is [string]) { $assignee = $a }
                } catch { $assignee = '?' }
                if ($assignee -eq '' -or $assignee -eq $WorkerId) { $isBoard = $true }
                elseif ($assignee -ne '?' -and (@($Scope.LivePeerIds) -notcontains $assignee)) { $isBoard = $true }
            }
        }
        if ($isBoard) {
            $candidates += @{ Path = $p; Blob = $blob; XY = $entry.XY; Reason = 'BOARD'; Inferred = $false }
            continue
        }
        if (Test-MoeDenyPath $p $entry.XY $rel $Settings) {
            $skipped += @{ Path = $p; Code = 'MOE_ATTR_EXCLUDED' }
            $excluded++
            continue
        }
        $isOwnMemory = ($k.StartsWith($memoryPrefix) -and $entry.XY -ne '??' -and $k.IndexOf($taskIdKey) -ge 0)
        if ($mine.ContainsKey($k) -or $isOwnMemory) {
            if ($peer.ContainsKey($k)) {
                $order = $peerOrder[$k]
                foreach ($t in $order) { $contested += @{ Path = $p; TaskId = $t } }
                if ($contestedPolicy -eq 'skip') {
                    $skipped += @{ Path = $p; Code = 'MOE_ATTR_CONTESTED' }
                    continue
                }
                # A contesting task mid-step on the path holds it even when this
                # session's tool wrote it: completion e67ca0e swept such a peer's
                # unfinished hunks. This only adds holds (sh twin).
                if ($contestedPolicy -eq 'skip-untouched' -and $peerEditing[$k].Count -gt 0) {
                    $skipped += @{ Path = $p; Code = "MOE_ATTR_CONTESTED_EDITING($($peerEditing[$k][0]))" }
                    continue
                }
                # 'skip-untouched' (the default since 2026-09-06): a contested
                # path lands only when THIS session's editing tools wrote it. A
                # declared path a live peer also declares, that nobody here
                # touched, carries the PEER's unlanded hunks -- whole-file
                # landings of exactly that shape tore the shared branch five
                # times in one afternoon. Left dirty, it lands at the peer's
                # exit or at this task's next session that edits it.
                # Idle-peer exception: a path clean at this session's pre-flight,
                # whose every contesting task has had no session since (no active
                # assignee, open attempt or attempt phase change), holds only this
                # session's bytes (a Bash or python edit leaves no TOOL witness).
                # A path already dirty at pre-flight stays held even if this
                # session rewrote it: it can carry the peer's earlier hunks.
                $idleClean = ($null -ne $PreflightDirty) -and -not $PreflightDirty.ContainsKey($k) -and ($peerIdle[$k] -eq $true)
                if ($contestedPolicy -eq 'skip-untouched' -and -not $Tool.ContainsKey($k) -and -not $idleClean) {
                    $skipped += @{ Path = $p; Code = "MOE_ATTR_CONTESTED_UNTOUCHED($($order[0]))" }
                    continue
                }
            }
            # Asserted only by history (filesModified, completed steps, prior
            # commits, touchedFiles -- never declare_files): a claim on the
            # PATH, not on whatever bytes sit in it now. Bytes that were already
            # dirty when the session started and are untouched since are
            # someone else's (2026-09-30: a foreign edit to a delivered file
            # landed under the task whose filesModified named it) -- skipped,
            # never staged. Twin: resolve_attribution.
            if ($null -ne $declared -and $asserted.ContainsKey($k) -and -not $declared.ContainsKey($k) -and -not $isOwnMemory -and
                -not (Test-MoeOwnBytes $k $blob $Tool $Evidence)) {
                $skipped += @{ Path = $p; Code = 'MOE_ATTR_ASSERTED_FOREIGN' }
                $assertedForeign++
                continue
            }
            $candidates += @{ Path = $p; Blob = $blob; XY = $entry.XY; Reason = 'ASSERTED'; Inferred = $false }
            continue
        }
        if ($peer.ContainsKey($k)) {
            $skipped += @{ Path = $p; Code = "MOE_ATTR_PEER_DECLARED($($peer[$k]))" }
            continue
        }
        if (-not $changed) {
            $skipped += @{ Path = $p; Code = 'MOE_ATTR_PREEXISTING' }
            $foreign++
            continue
        }
        if ($planned.ContainsKey($k)) {
            $candidates += @{ Path = $p; Blob = $blob; XY = $entry.XY; Reason = 'PLANNED'; Inferred = $false }
            continue
        }
        if ($undeclared -eq 'always' -or ($undeclared -eq 'solo' -and -not $Scope.PeersActive)) {
            $candidates += @{ Path = $p; Blob = $blob; XY = $entry.XY; Reason = 'MEASURED'; Inferred = $true }
            continue
        }
        $unattributed += @{ Path = $p; Blob = $blob }
    }

    # MERGE GUARD (Get-MoeMergeHeldPaths), before the importee guard so an
    # importer of a held path is held too.
    $mergeHeld = Get-MoeMergeHeldPaths -Git $Git -Candidates $candidates
    if ($mergeHeld.Count -gt 0) {
        foreach ($c in @($candidates)) {
            if ($mergeHeld.ContainsKey((Get-MoePathKey $c.Path))) { $skipped += @{ Path = $c.Path; Code = 'MOE_ATTR_MERGE_IN_PROGRESS' } }
        }
        $candidates = @($candidates | Where-Object { -not $mergeHeld.ContainsKey((Get-MoePathKey $_.Path)) })
    }

    # IMPORTEE GUARD: never land a source file whose relative imports HEAD
    # cannot resolve after this commit (see Get-MoeMissingImportees). The
    # path stays dirty, is reported as unattributed so the governors see it,
    # and lands at the next exit once its importee is in HEAD or declared.
    $importeeMissing = Get-MoeMissingImportees -Git $Git -Candidates $candidates
    if ($importeeMissing.Count -gt 0) {
        $keep = @()
        foreach ($c in @($candidates)) {
            $ck = Get-MoePathKey $c.Path
            if ($importeeMissing.ContainsKey($ck)) {
                $skipped += @{ Path = $c.Path; Code = "MOE_ATTR_IMPORTEE_MISSING($($importeeMissing[$ck]))" }
                $unattributed += @{ Path = $c.Path; Blob = $c.Blob }
            } else {
                $keep += $c
            }
        }
        $candidates = @($keep)
    }

    # Asserted paths that are neither dirty nor present nor in HEAD.
    $missing = @()
    foreach ($k in $asserted.Keys) {
        if ($S.ContainsKey($k)) { continue }
        $tp = $asserted[$k]
        if (Test-Path -LiteralPath (Join-Path $Git.Top $tp)) { continue }
        $r = Invoke-MoeGit -Top $Git.Top -GitArgs @('cat-file', '-e', "HEAD:$tp")
        if ($r.Rc -eq 0) { continue }
        $missing += $tp
        $skipped += @{ Path = $tp; Code = 'MOE_ATTR_MISSING' }
    }

    return @{
        Candidates = @($candidates); Skipped = @($skipped); Unattributed = @($unattributed)
        Missing = @($missing); Contested = @($contested); ForeignCount = $foreign; ExcludedCount = $excluded
        AssertedCount = $asserted.Count; PlannedCount = $planned.Count; ToolCount = $Tool.Count
        Undeclared = $undeclared; Own = @($own); AssertedForeignCount = $assertedForeign
    }
}

# What concludes a merge hold (twins: MOE_MERGE_HELD_REMEDY, and recordCommit.ts
# MERGE_HELD_REMEDY). A function, so an AST-only import still has it.
function Get-MoeMergeHeldRemedy {
    return "a merge, rebase, cherry-pick or revert is in progress in the shared checkout and these paths are unmerged or hold conflict markers, so the landing left them out with their bytes untouched; whoever started the operation resolves and concludes it, or aborts it, and this task's next landing re-checks them. Never hand-land a path that still holds conflict markers."
}

# The own paths a landing held back, as `<path>(<peer>)` joined by ',' (a merge
# hold reads `<path>(merge)`), at most 5 then `,+<N> more`, then one
# MOE_CONTESTED_HELD remedy: the strict sentence, else one clause per held kind
# (untouched, then editing), then which sessions leave a TOOL witness, before
# the closing sentence; then the MOE_MERGE_IN_PROGRESS_HELD remedy (sh twin:
# attr_held_list). Feeds the session-ended line's held= suffix; a missing
# Skipped/Contested gives ''.
function Get-MoeHeldList($Attr) {
    $held = @()
    $strict = $false
    $untouched = $false
    $editing = $false
    $merge = $false
    foreach ($sk in @($Attr.Skipped)) {
        if ($null -eq $sk) { continue }
        if ($sk.Code -match '^MOE_ATTR_CONTESTED_UNTOUCHED\((.*)\)$') {
            $untouched = $true
            $held += "$($sk.Path)($($matches[1]))"
        } elseif ($sk.Code -match '^MOE_ATTR_CONTESTED_EDITING\((.*)\)$') {
            $editing = $true
            $held += "$($sk.Path)($($matches[1]))"
        } elseif ($sk.Code -eq 'MOE_ATTR_CONTESTED') {
            $strict = $true
            $c = @($Attr.Contested) | Where-Object { $null -ne $_ -and $_.Path -ceq $sk.Path } | Select-Object -First 1
            $held += "$($sk.Path)($(if ($c) { $c.TaskId } else { '' }))"
        } elseif ($sk.Code -eq 'MOE_ATTR_MERGE_IN_PROGRESS') {
            $merge = $true
            $held += "$($sk.Path)(merge)"
        }
    }
    $out = ($held | Select-Object -First 5) -join ','
    if ($held.Count -gt 5) { $out += ",+$($held.Count - 5) more" }
    # Neither a declaration nor an idle peer releases a path dirty at
    # pre-flight, so name what does. Strict skip wins: no editing tool
    # releases MOE_ATTR_CONTESTED.
    if ($strict) {
        $out += " MOE_CONTESTED_HELD remedy: attribution.contested=skip holds these paths whatever this session edits; only resolving, completing or archiving the peer task releases them. declare_files, unblocking or a shell touch alone does not release a hold."
    } elseif ($untouched -or $editing) {
        $out += " MOE_CONTESTED_HELD remedy:"
        if ($untouched) { $out += " verify the bytes are this task's and coordinate any live peer; a held path then lands once a one-shot Claude or codex exec session of this task edits it, once a later session of this task that found it clean at pre-flight edits it while every contesting peer stays idle, or once the stale peer task is completed or archived." }
        if ($editing) { $out += " the named peer was mid-step on each MOE_ATTR_CONTESTED_EDITING path with a live session, so this session's edit did not release it (the file can carry that peer's unfinished hunks); coordinate that peer and let its step finish, then have a one-shot Claude or codex exec session of this task re-edit the path, or let the peer's own landing carry the bytes." }
        # Twin: recordCommit.ts HELD_REMEDY_WITNESS (task-7cc959e9 brings it to this sentence).
        $out += " Only a one-shot Claude (claude -p) or codex exec session's editing call (Claude Edit/Write, Codex apply_patch, or a Serena editor) leaves a TOOL witness; a Codex TUI, Gemini, Grok or interactive Claude session's edits, Serena's included, leave none."
        $out += " declare_files, unblocking or a shell touch alone does not release a hold."
    }
    if ($merge) { $out += " MOE_MERGE_IN_PROGRESS_HELD remedy: $(Get-MoeMergeHeldRemedy)" }
    return $out
}

# Today's branch-safety peel lifted into a helper. Returns the branch name the
# commit may land on, or '' when the tree must not be committed (peel failed).
# A consolidationBranch naming main/master is the main-direct opt-in: a tree
# already on it stays there and no checkout runs. Twin: ensure_safe_branch.
function Ensure-MoeSafeBranch([string]$Top, [hashtable]$Settings) {
    $currentBranch = ''
    $r = Invoke-MoeGit -Top $Top -GitArgs @('symbolic-ref', '--short', '-q', 'HEAD')
    if ($r.Rc -eq 0 -and $r.Out.Count -gt 0) { $currentBranch = ($r.Out -join '').Trim() }
    if (-not $currentBranch) {
        $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--abbrev-ref', 'HEAD')
        if ($r.Rc -eq 0 -and $r.Out.Count -gt 0) { $currentBranch = ($r.Out -join '').Trim() }
    }
    $moeBranch = "moe/work-" + (Get-Date -Format "yyyy-MM-dd")
    $explicitBranch = [bool]($Settings -and $Settings.consolidationBranch)
    if ($explicitBranch) { $moeBranch = $Settings.consolidationBranch }
    # An EXPLICIT consolidationBranch is honoured from ANY branch, so a checkout
    # parked on a stale moe/work-* is returned to it. Twin: ensure_safe_branch.
    if ($currentBranch -eq 'main' -or $currentBranch -eq 'master' -or $currentBranch -eq 'HEAD' -or -not $currentBranch -or ($explicitBranch -and $currentBranch -ne $moeBranch)) {
        $shownBranch = if ($currentBranch) { $currentBranch } else { 'detached/unborn' }
        if ($moeBranch -ceq 'main' -or $moeBranch -ceq 'master') {
            if ($moeBranch -ceq $currentBranch) {
                Write-Host "[branch] staying on ${currentBranch}: settings.consolidationBranch names the default branch (main-direct project)." -ForegroundColor Yellow
                return $currentBranch
            }
            Write-Host "[branch] on $shownBranch; checking out ${moeBranch}: settings.consolidationBranch names the default branch (main-direct project)." -ForegroundColor Yellow
        } else {
            Write-Host "[branch] on $currentBranch; switching to $moeBranch so we don't commit to the default branch." -ForegroundColor Yellow
        }
        $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--verify', '--quiet', "refs/heads/$moeBranch")
        if ($r.Rc -eq 0) {
            $co = Invoke-MoeGit -Top $Top -GitArgs @('checkout', $moeBranch) -MergeStderr
        } else {
            $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--verify', '--quiet', "refs/remotes/origin/$moeBranch")
            if ($r.Rc -eq 0) {
                $co = Invoke-MoeGit -Top $Top -GitArgs @('checkout', '-b', $moeBranch, "origin/$moeBranch") -MergeStderr
            } else {
                $co = Invoke-MoeGit -Top $Top -GitArgs @('checkout', '-b', $moeBranch) -MergeStderr
            }
        }
        $co.Out | Select-Object -Last 2 | ForEach-Object { Write-Host "  $_" }
        if ($co.Rc -ne 0) {
            Write-Host "[WARN] [branch] failed to switch off $shownBranch onto $moeBranch; refusing to commit to the default branch." -ForegroundColor Yellow
            return ''
        }
        $currentBranch = $moeBranch
    }
    return $currentBranch
}

# Stage the candidates into a TEMP index seeded from $OldSha (or empty) and
# verify each staged blob equals the snapshot blob, else that a fresh
# snapshot-style hash still does (a path that changed under us is dropped with
# MOE_ATTR_CONCURRENT and re-attempted at the next exit).
function Build-MoeTempIndexTree([string]$Top, [string]$IndexFile, [string]$OldSha, [array]$Candidates) {
    $res = @{ Ok = $false; Changed = $false; Tree = ''; Landed = @(); Dropped = @() }
    $idxDir = Split-Path -Parent $IndexFile
    if (-not (Test-Path -LiteralPath $idxDir)) { New-Item -ItemType Directory -Force -Path $idxDir | Out-Null }
    Remove-Item -LiteralPath $IndexFile -Force -ErrorAction SilentlyContinue
    if ($OldSha) {
        $r = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('read-tree', $OldSha)
    } else {
        $r = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('read-tree', '--empty')
    }
    if ($r.Rc -ne 0) { return $res }
    $landed = @()
    $dropped = @()
    foreach ($c in @($Candidates)) {
        $spec = ":(literal)$($c.Path)"
        $a = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('add', '--', $spec)
        if ($a.Rc -ne 0) {
            $dropped += @{ Path = $c.Path; Code = 'MOE_ATTR_MISSING' }
            continue
        }
        $ls = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('ls-files', '-s', '-z', '--', $spec)
        $stagedBlob = ''
        $lsLine = ($ls.Out -join '').Split([char]0)[0]
        if ($lsLine) {
            $fields = @($lsLine -split '\s+')
            if ($fields.Count -ge 2) { $stagedBlob = $fields[1] }
        }
        $match = $false
        if ($c.Blob -eq 'D') { $match = (-not $stagedBlob) } else { $match = ($stagedBlob -eq $c.Blob) }
        if (-not $match -and $c.Blob -ne 'D' -and $stagedBlob) {
            # Never compare across conversion paths. `git add` reads the temp
            # index (seeded from $OldSha), so git's safer-autocrlf rule keeps a
            # CRLF blob $OldSha already holds; the snapshot's `hash-object` loads
            # no index and normalizes it to LF (core.autocrlf=true/input,
            # text=auto). So re-run the snapshot's own hash (Get-MoeSnapshotBlob,
            # which reads a symlink's link text, never its target; no -IndexFile):
            # unchanged since the snapshot keeps the blob git add staged; anything
            # else, a failed hash included, moved.
            # ponytail: the re-hash runs after `git add`, so an edit reverted in
            # that window (ABA) keeps the intermediate staged blob. Hashing the
            # staged bytes through the same conversion would close it, but needs a
            # binary pipe this twin cannot do safely.
            $rehash = Get-MoeSnapshotBlob $Top $c.Path
            $match = ($rehash -and $rehash -eq $c.Blob)
        }
        if (-not $match) {
            if ($OldSha) {
                Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('reset', '-q', $OldSha, '--', $spec) | Out-Null
            } else {
                Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('rm', '--cached', '-q', '--force', '--', $spec) | Out-Null
            }
            $dropped += @{ Path = $c.Path; Code = 'MOE_ATTR_CONCURRENT' }
            continue
        }
        $landed += $c
    }
    # Staging may drop a dependency for concurrent edits. Validate the actual
    # private index, not mutable worktree text or the earlier candidate list.
    $missing = Get-MoeMissingImportees -Git @{ Top=$Top } -Candidates $landed -BaseRef $OldSha -IndexFile $IndexFile
    if ($missing.Count) {
        $keep = @()
        foreach ($c in $landed) {
            $key = Get-MoePathKey $c.Path
            if (-not $missing.ContainsKey($key)) { $keep += $c; continue }
            $spec = ":(literal)$($c.Path)"
            $resetArgs = if ($OldSha) { @('reset', '-q', $OldSha, '--', $spec) } else { @('rm', '--cached', '-q', '--force', '--', $spec) }
            $reset = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs $resetArgs
            if ($reset.Rc -ne 0) { return $res }
            $dropped += @{ Path=$c.Path; Code="MOE_ATTR_IMPORTEE_MISSING($($missing[$key]))" }
        }
        $landed = $keep
    }
    $res.Landed = @($landed)
    $res.Dropped = @($dropped)
    $res.Ok = $true
    if ($landed.Count -eq 0) { return $res }
    if ($OldSha) {
        $d = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('diff-index', '--cached', '--quiet', $OldSha)
        $res.Changed = ($d.Rc -ne 0)
    } else {
        $n = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('ls-files', '-z')
        $res.Changed = ((($n.Out -join '').Split([char]0) | Where-Object { $_ }).Count -gt 0)
    }
    if (-not $res.Changed) { return $res }
    $w = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs @('write-tree')
    if ($w.Rc -ne 0 -or $w.Out.Count -eq 0) { $res.Ok = $false; return $res }
    $res.Tree = ($w.Out -join '').Trim()
    return $res
}

# Hooks run against a detached private HEAD and the already validated index.
# Ordinary commit (no pathspec) does not re-add later worktree bytes. Only a
# commit with the exact expected tree/parent can reach the caller's branch CAS.
# $Worktree (WT-08) runs them in that helper instead: sparse without .moe/,
# $Tree read into its own index while HEAD stays $OldSha, and a hook that
# leaves unstaged edits or a .moe path behind refuses the commit.
function New-MoeHookedCommit([string]$Top, [string]$GitDir, [string]$OldSha, [string]$Tree, [string]$IndexFile, [string]$MessageFile, [bool]$Worktree = $false) {
    $result = @{ Rc=1; Out=@('hooked-commit-failed') }
    if (-not $OldSha) { $result.Out = @('hooked-commit-unborn-unsupported'); return $result }
    $temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    $scratch = Join-Path $temporaryRoot ('moe-hook-commit-' + [guid]::NewGuid().ToString('N'))
    $added = $false
    try {
        $add = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'add', '--detach', '--no-checkout', $scratch, $OldSha)
        if ($add.Rc -ne 0) { throw 'hooked-commit-worktree-failed' }
        $added = $true
        $dir = Invoke-MoeGit -Top $scratch -GitArgs @('rev-parse', '--absolute-git-dir')
        if ($dir.Rc -ne 0 -or $dir.Out.Count -ne 1) { throw 'hooked-commit-worktree-failed' }
        $root = $Top; $dotMoe = Join-Path $scratch '.moe'
        if ($Worktree) {
            $root = $scratch; $IndexFile = Join-Path $dir.Out[0] 'index'
            if ((Invoke-MoeGit -Top $scratch -GitArgs @('sparse-checkout', 'set', '--no-cone', '/*', '!/.moe/')).Rc -ne 0 -or
                (Invoke-MoeGit -Top $scratch -GitArgs @('read-tree', '-mu', $Tree)).Rc -ne 0 -or (Test-Path -LiteralPath $dotMoe) -or (Test-MoeSymlink $dotMoe)) {
                throw 'hooked-commit-worktree-failed'
            }
        }
        $privateArgs = @('--git-dir', $dir.Out[0], '--work-tree', $root)
        $worktreeConfig = Join-Path $GitDir 'config.worktree'
        if (Test-Path -LiteralPath $worktreeConfig -PathType Leaf) { $privateArgs += @('-c', "include.path=$worktreeConfig") }
        $hooks = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--path-format=absolute', '--git-path', 'hooks')
        if ($hooks.Rc -ne 0 -or $hooks.Out.Count -ne 1) { throw 'hooked-commit-hooks-unavailable' }
        $privateArgs += @('-c', "core.hooksPath=$($hooks.Out[0])")
        # includeIf (gitdir/onbranch) can select different signing or identity
        # policy in a detached worktree. Never silently change it or copy config
        # values into logs/argv: refuse a mismatch before any hook or signer.
        foreach ($key in @('commit.gpgSign', 'user.signingKey', 'gpg.format', 'gpg.program', 'gpg.openpgp.program', 'gpg.ssh.program', 'gpg.ssh.defaultKeyCommand', 'gpg.x509.program', 'user.name', 'user.email')) {
            $query = @('config')
            if ($key -eq 'commit.gpgSign') { $query += @('--type=bool') }
            $query += @('--get', $key)
            $original = Invoke-MoeGit -Top $Top -GitArgs $query
            $private = Invoke-MoeGit -Top $Top -GitArgs ($privateArgs + $query)
            if ($original.Rc -notin @(0, 1) -or $private.Rc -notin @(0, 1)) { throw 'hooked-commit-signing-config-unavailable' }
            $default = if ($key -eq 'commit.gpgSign') { 'false' } elseif ($key -eq 'gpg.format') { 'openpgp' } else { $null }
            $originalValue = if ($original.Rc -eq 1) { $default } else { $original.Out -join "`n" }
            $privateValue = if ($private.Rc -eq 1) { $default } else { $private.Out -join "`n" }
            if ($originalValue -cne $privateValue) { throw 'hooked-commit-config-mismatch' }
        }
        $commit = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs ($privateArgs + @('commit', '-F', $MessageFile))
        if ($commit.Rc -ne 0) { throw 'hooked-commit-hook-failed' }
        $head = Invoke-MoeGit -Top $Top -IndexFile $IndexFile -GitArgs ($privateArgs + @('rev-parse', '--verify', 'HEAD'))
        if ($head.Rc -ne 0 -or $head.Out.Count -ne 1) { throw 'hooked-commit-head-unavailable' }
        $sha = $head.Out[0].Trim()
        $parent = Invoke-MoeGit -Top $Top -GitArgs @('rev-list', '--parents', '-n1', $sha)
        $treeResult = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', "$sha^{tree}")
        $parents = @(($parent.Out -join '').Trim() -split '\s+')
        if ($parent.Rc -ne 0 -or $parents.Count -ne 2 -or $parents[1] -cne $OldSha -or $treeResult.Rc -ne 0 -or ($treeResult.Out -join '').Trim() -cne $Tree -or
            ($Worktree -and ((Invoke-MoeGit -Top $scratch -GitArgs @('diff', '--quiet')).Rc -ne 0 -or (Test-Path -LiteralPath $dotMoe) -or (Test-MoeSymlink $dotMoe)))) {
            throw 'hooked-commit-snapshot-mismatch'
        }
        $result.Rc = 0; $result.Out = @($sha)
    } catch {
        $reason = $_.Exception.Message
        $known = @('hooked-commit-worktree-failed', 'hooked-commit-hook-failed', 'hooked-commit-head-unavailable', 'hooked-commit-snapshot-mismatch',
            'hooked-commit-hooks-unavailable', 'hooked-commit-signing-config-unavailable', 'hooked-commit-config-mismatch')
        $result.Out = if ($reason -cin $known) { @($reason) } else { @('hooked-commit-refused') }
    }
    finally {
        if ($added) {
            $resolved = [IO.Path]::GetFullPath($scratch)
            $prefix = $temporaryRoot.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
            if (-not $resolved.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or (Split-Path $resolved -Leaf) -notlike 'moe-hook-commit-*') {
                $result.Rc = 1; $result.Out = @('hooked-commit-cleanup-refused')
            } else {
                $removed = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'remove', '--force', $resolved)
                if ($removed.Rc -ne 0) { $result.Rc = 1; $result.Out = @('hooked-commit-cleanup-failed') }
            }
        }
    }
    return $result
}

function Get-MoeCommitTitle([string]$Title, [string]$Fallback) {
    $t = if ($Title) { ($Title -replace '[\r\n]+', ' ').Trim() } else { '' }
    if (-not $t) { $t = $Fallback }
    return $t
}

# Section 8 message formats (grep-stable; identical in moe-agent.sh).
function New-MoeCommitMessage {
    param(
        [string]$Kind, [string]$TaskId, [string]$Title, [string]$Status, [int]$ReopenCount, [string]$Role,
        [string]$Sid, [int]$CliExit, [bool]$Recovered, [int]$PathCount, [int]$InferredCount, [array]$Contested, [string]$Reason
    )
    $lines = @()
    if ($Kind -eq 'completion') {
        $type = if ($ReopenCount -gt 0) { 'fix' } else { 'feat' }
        $suffix = if ($ReopenCount -gt 0) { " (retry after qa_reject #$ReopenCount)" } else { '' }
        $lines += "$type($TaskId): $(Get-MoeCommitTitle $Title 'completed task')$suffix"
        $lines += ''
        $lines += 'Completed via Moe worker session.'
    } elseif ($Kind -eq 'checkpoint') {
        $statusText = if ($Status) { $Status } else { 'UNKNOWN' }
        $rec = if ($Recovered) { ' recovered' } else { '' }
        $lines += "wip($TaskId): $(Get-MoeCommitTitle $Title 'checkpoint') [status=$statusText role=$Role cli-exit=$CliExit]$rec"
        $lines += ''
        $lines += "Checkpoint via Moe $Role session; not a completion."
    } else {
        $lines += "rescue($TaskId): $(Get-MoeCommitTitle $Title 'rescue') [reason=$Reason]"
        $lines += ''
        $lines += "Rescue snapshot via Moe $Role session; recover with git checkout <ref> -- <path>."
    }
    $lines += ''
    $lines += "Moe-Task: $TaskId"
    $lines += "Moe-Kind: $Kind"
    $lines += "Moe-Session: $Sid"
    if ($Kind -eq 'rescue') {
        $lines += "Moe-Reason: $Reason"
    } else {
        $statusText = if ($Status) { $Status } else { 'UNKNOWN' }
        $lines += "Moe-Status: $statusText"
        $lines += "Moe-Paths: $PathCount"
        $lines += "Moe-Inferred: $InferredCount"
        # A path's rows are adjacent, so its ONE trailer names every
        # contesting task (sh twin: write_commit_message).
        $groups = @()
        foreach ($c in @($Contested)) {
            if (-not $c) { continue }
            if ($groups.Count -gt 0 -and $groups[-1].Path -ceq $c.Path) { $groups[-1].Ids += $c.TaskId }
            else { $groups += @{ Path = $c.Path; Ids = @($c.TaskId) } }
        }
        foreach ($g in $groups) { $lines += "Moe-Contested: $($g.Path) ($($g.Ids -join ', '))" }
    }
    return (($lines -join "`n") + "`n")
}

function Write-MoeMessageFile([string]$GitDir, [string]$TaskId, [string]$Message) {
    $dir = Join-Path $GitDir 'moe'
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $path = Join-Path $dir "msg-$TaskId-$myPid.txt"
    [System.IO.File]::WriteAllText($path, $Message, (New-Object System.Text.UTF8Encoding($false)))
    return $path
}

# Best-effort moe.record_commit; a $null result never breaks the loop.
# NOTE: the parameter is deliberately NOT named $Args — a typed [hashtable]
# parameter of that name collides with the automatic $args array on 5.1.
function Send-MoeRecordCommit([hashtable]$Record) {
    try {
        $r = Invoke-MoeRpc -Tool 'record_commit' -Args $Record
        if ($null -eq $r) { Write-Host "[WARN] moe.record_commit returned nothing (old daemon?) — the commit is on the branch; the ledger entry is missing." -ForegroundColor Yellow }
        return $r
    } catch {
        return $null
    }
}

function Send-MoeGeneralChat([string]$Content) {
    if (-not $generalChannelId) { return }
    try {
        Invoke-MoeRpc -Tool 'chat_send' -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $Content } | Out-Null
    } catch {}
}

function ConvertTo-MoeRecordPaths([array]$Items, [int]$Cap) {
    $n = 0
    foreach ($i in @($Items)) {
        if ($null -eq $i) { continue }
        if ($i -is [string]) { Write-Output $i } else { Write-Output ([string]$i.Path) }
        $n++
        if ($n -ge $Cap) { break }
    }
}

# The `skipped` and `contested` lists of every landing record that follows
# attribution, so a held contested path reaches the daemon's MOE_CONTESTED_HELD
# alert whatever the outcome (twin: sh record_commit_rpc). MOE_ATTR_EXCLUDED
# skips (.moe/**, tool config) are static noise that would crowd the 100-entry
# cap out of meaningful skips; staging-time drops count as skips. Paths go back
# ROOT-relative. Both lists are always arrays, empty when nothing is held.
function Get-MoeRecordHeldFields($Attr, [array]$Dropped, [string]$Rel) {
    $sk = @(@($Attr.Skipped) | Where-Object { $null -ne $_ -and $_.Code -ne 'MOE_ATTR_EXCLUDED' }) + @(@($Dropped) | Where-Object { $null -ne $_ })
    return @{
        skipped = @($sk | Select-Object -First 100 | ForEach-Object { @{ path = (ConvertTo-MoeRootRelative $_.Path $Rel); code = $_.Code } })
        contested = @(@($Attr.Contested) | Where-Object { $null -ne $_ } | Select-Object -First 100 | ForEach-Object { @{ path = (ConvertTo-MoeRootRelative $_.Path $Rel); taskId = $_.TaskId } })
    }
}

# Section 7.4: rescue ref refs/moe/rescue/<taskId>/<utc-ts>. HEAD, branch and
# shared index untouched; never pushed. Builds the tree from the candidates
# (or a prebuilt tree) against HEAD's tree so `git show <ref> --stat` reads
# as "what this session changed".
function Invoke-MoeRescueRef {
    param(
        [Parameter(Mandatory = $true)][hashtable]$Git,
        [Parameter(Mandatory = $true)][string]$TaskId,
        [Parameter(Mandatory = $true)][string]$Reason,
        [string]$Title = '', [string]$Status = '', [string]$Sid = '',
        [hashtable]$Attr = $null,
        [string]$Sha = '',
        [hashtable]$Scope = $null
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $idx = Join-Path (Join-Path $Git.GitDir 'moe') "idx-$TaskId-$myPid-rescue"
    $msgFile = ''
    try {
        $pathCount = 0
        if (-not $Sha) {
            if ($script:MoeFrozen -and $script:MoeFrozen.TaskId -ceq $TaskId) {
                $head=$script:MoeFrozen.Base
                $built=@{ Ok=$true; Changed=$true; Tree=$script:MoeFrozen.Tree; Landed=@($script:MoeFrozen.Landed) }
                $Attr=@{ Candidates=@($script:MoeFrozen.Landed) }
            } else {
            if ($null -eq $Attr) {
                $s = Get-MoeDirtySnapshot $Git.Top
                if ($null -eq $s) { Write-Host "[rescue] git status failed; nothing rescued for task $TaskId (reason=$Reason)." -ForegroundColor Yellow; return $null }
                $bl = Read-MoeBaseline (Get-MoeBaselinePath $Git.GitDir $TaskId)
                $b = if ($bl) { $bl.B } else { @{} }
                $u = if ($bl) { $bl.U } else { @{} }
                $scope = if ($Scope) { $Scope } else { Get-MoeCommitScope $TaskId 'postflight' $Sid }
                $settings = Read-MoeCommitSettings
                $Attr = Resolve-MoeAttribution -Git $Git -S $s -B $b -U $u -Tool $script:MoeToolWritten -Scope $scope -Settings $settings -TaskId $TaskId -Mode 'checkpoint' -PolicyOverride 'never' -Evidence $script:MoePreflightEvidence -PreflightDirty $script:MoePreflightDirty
            }
            if ($Attr.Candidates.Count -eq 0) {
                Write-Host "[rescue] nothing to rescue for task $TaskId (reason=$Reason)." -ForegroundColor Cyan
                return $null
            }
            $head = ''
            $h = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', '-q', '--verify', 'HEAD')
            if ($h.Rc -eq 0 -and $h.Out.Count -gt 0) { $head = ($h.Out -join '').Trim() }
            $built = Build-MoeTempIndexTree -Top $Git.Top -IndexFile $idx -OldSha $head -Candidates $Attr.Candidates
            if (-not $built.Ok -or -not $built.Changed) {
                Write-Host "[rescue] nothing to rescue for task $TaskId (reason=$Reason)." -ForegroundColor Cyan
                return $null
            }
            }
            $pathCount = $built.Landed.Count
            $msg = New-MoeCommitMessage -Kind 'rescue' -TaskId $TaskId -Title $Title -Status $Status -ReopenCount 0 -Role $Role -Sid $Sid -CliExit 0 -Recovered $false -PathCount $pathCount -InferredCount 0 -Contested @() -Reason $Reason
            $msgFile = Write-MoeMessageFile $Git.GitDir $TaskId $msg
            $ctArgs = @('commit-tree', $built.Tree)
            if ($head) { $ctArgs += @('-p', $head) }
            $ctArgs += @('-F', $msgFile)
            $ct = Invoke-MoeGit -Top $Git.Top -GitArgs $ctArgs -MergeStderr
            if ($ct.Rc -ne 0 -or $ct.Out.Count -eq 0) {
                Write-Host "[WARN] rescue commit-tree failed for task ${TaskId}: $(($ct.Out | Select-Object -Last 2) -join ' ')" -ForegroundColor Yellow
                return $null
            }
            $Sha = ($ct.Out -join '').Trim()
        }
        $ts = (Get-Date).ToUniversalTime().ToString("yyyyMMdd'T'HHmmss'Z'")
        $ref = "refs/moe/rescue/$TaskId/$ts"
        for ($n = 2; $n -le 9; $n++) {
            $ex = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', '-q', '--verify', $ref)
            if ($ex.Rc -ne 0) { break }
            $ref = "refs/moe/rescue/$TaskId/$ts-$n"
        }
        $ur = Invoke-MoeGit -Top $Git.Top -GitArgs @('update-ref', $ref, $Sha) -MergeStderr
        if ($ur.Rc -ne 0) {
            Write-Host "[WARN] rescue update-ref failed for task ${TaskId}: $(($ur.Out | Select-Object -Last 2) -join ' ')" -ForegroundColor Yellow
            return $null
        }
        # Full sha (not abbreviated): identical to the sh twin and to the
        # daemon's re-emission of this line from record_commit.
        $line = "MOE_RESCUE_REF task=$TaskId ref=$ref sha=$Sha reason=$Reason"
        Write-Host "[rescue] $line" -ForegroundColor Yellow
        Write-Host "[rescue] recover with: git show $ref --stat ; git checkout $ref -- <path>" -ForegroundColor Yellow
        Send-MoeGeneralChat $line
        # ROOT-relative paths (REL stripped), and MEASURED candidates travel as
        # inferredPaths so the daemon never promotes them into filesModified —
        # same split as the sh twin's record_commit_rpc.
        $recPaths = @()
        $recInferred = @()
        if ($Attr) {
            $recPaths = @(ConvertTo-MoeRecordPaths $Attr.Candidates 500 | ForEach-Object { ConvertTo-MoeRootRelative $_ $Git.Rel })
            $recInferred = @($Attr.Candidates | Where-Object { $_.Inferred } | ForEach-Object { ConvertTo-MoeRootRelative $_.Path $Git.Rel } | Select-Object -First 500)
        }
        Send-MoeRecordCommit (@{
            taskId = $TaskId; outcome = 'committed'; kind = 'rescue'; sha = $Sha; ref = $ref; status = $Status; role = $Role
            workerId = $WorkerId; sessionId = $Sid; pushed = $false; paths = $recPaths; inferredPaths = $recInferred; code = $Reason
            message = $line
        } + (Get-MoeRecordHeldFields $Attr @() $Git.Rel)) | Out-Null
        return @{ Ref = $ref; Sha = $Sha; PathCount = $pathCount }
    } catch {
        Write-Host "[WARN] rescue ref failed for task ${TaskId}: $_" -ForegroundColor Yellow
        return $null
    } finally {
        Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue
        if ($msgFile) { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
        $ErrorActionPreference = $prev
    }
}

# $true only when git positively reports no remote at all. A probe that fails
# is "remote unknown" ($false), so it can never silently stop a push. Twin: no_git_remote.
function Test-MoeNoRemote([string]$Top) {
    $r = Invoke-MoeGit -Top $Top -GitArgs @('remote')
    return ($r.Rc -eq 0 -and -not ($r.Out -join '').Trim())
}

# Today's push with per-kind banners; the one pull --rebase retry is opt-in
# (MOE_PUSH_REBASE=1, sh twin parity). Returns $true
# when the branch is on the remote afterwards. $script:MoePushResult is what a
# delivery receipt reports: $null when no push was attempted (no remote), else
# one bounded line.
function Push-MoeBranch([string]$Top, [string]$Branch, [string]$Kind, [string]$TaskId) {
    $script:MoePushResult = $null
    $p2 = $null
    if (Test-MoeNoRemote $Top) {
        Write-Host "[info] no git remote configured; push skipped, the commit stays local on $Branch." -ForegroundColor Cyan
        return $false
    }
    $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')
    $hasUpstream = ($r.Rc -eq 0)
    if ($hasUpstream) {
        $p = Invoke-MoeGit -Top $Top -GitArgs @('push') -MergeStderr
    } else {
        $p = Invoke-MoeGit -Top $Top -GitArgs @('push', '-u', 'origin', $Branch) -MergeStderr
    }
    $p.Out | Select-Object -Last 5 | ForEach-Object { Write-Host "  $_" }
    if ($p.Rc -eq 0) {
        Write-Host "[OK] Pushed task $TaskId to $Branch." -ForegroundColor Green
        $script:MoePushResult = "pushed $Branch"
        return $true
    }
    # A rejected push is announced, never repaired: the launcher does not
    # `pull --rebase` the checkout it lands in, because that checkout is shared
    # with every other seat — a rebase replays peers' unlanded commits, rewrites
    # the working tree under their concurrent landings and drops the files a
    # replayed commit stops tracking. MOE_PUSH_REBASE=1 restores the one retry
    # for a seat that owns a private checkout (sh twin parity).
    $pushOk = $false
    # CQ-V08: a pull --rebase rewrites the verified commit onto another tree.
    $rebase = ($env:MOE_PUSH_REBASE -eq '1')
    if ($rebase -and $script:PinnedAttemptProfile -ceq 'verified-local') {
        $rebase = $false
        Write-Host "[info] strong delivery is exact: MOE_PUSH_REBASE=1 is ignored, a rejected push is never rebased, so $Branch keeps the verified commit." -ForegroundColor Cyan
    }
    if ($rebase) {
        Write-Host "[WARN] git push failed; MOE_PUSH_REBASE=1: trying git pull --rebase then re-push..." -ForegroundColor Yellow
        if ($hasUpstream) {
            $pr = Invoke-MoeGit -Top $Top -GitArgs @('pull', '--rebase') -MergeStderr
        } else {
            # The failed `push -u` never configured an upstream, so a bare
            # `pull --rebase` dies with "no tracking information" — name the
            # remote branch instead, exactly as the sh twin does.
            $pr = Invoke-MoeGit -Top $Top -GitArgs @('pull', '--rebase', 'origin', $Branch) -MergeStderr
        }
        $pr.Out | Select-Object -Last 5 | ForEach-Object { Write-Host "  $_" }
        $rebaseOk = ($pr.Rc -eq 0)
        if ($rebaseOk) {
            if ($hasUpstream) {
                $p2 = Invoke-MoeGit -Top $Top -GitArgs @('push') -MergeStderr
            } else {
                $p2 = Invoke-MoeGit -Top $Top -GitArgs @('push', '-u', 'origin', $Branch) -MergeStderr
            }
            $p2.Out | Select-Object -Last 5 | ForEach-Object { Write-Host "  $_" }
            $pushOk = ($p2.Rc -eq 0)
        } else {
            # A rebase that stopped on a conflict must not leave the tree mid-rebase.
            $st = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', 'REBASE_HEAD')
            if ($st.Rc -eq 0) { Invoke-MoeGit -Top $Top -GitArgs @('rebase', '--abort') | Out-Null }
        }
    } else {
        Write-Host "[WARN] git push rejected (the remote moved?) — not rebasing a shared checkout: a pull --rebase here replays peers' unlanded commits under their landings (MOE_PUSH_REBASE=1 opts a private checkout back in); sync it by hand or deliver from an isolated clone." -ForegroundColor Yellow
    }
    if ($pushOk) {
        Write-Host "[OK] Pushed task $TaskId to $Branch (after rebase)." -ForegroundColor Green
        $script:MoePushResult = "pushed $Branch"
        return $true
    }
    # One line from git's own diagnosis, never raw push output: the receipt
    # refuses more than 2000 chars rather than truncating them.
    $last = if ($p2) { $p2 } else { $p }
    $why = @($last.Out | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^(fatal|error): ' } | Select-Object -First 1)
    $script:MoePushResult = 'push failed: ' + $(if ($why.Count) { $why[0] } else { 'git push failed' })
    if ($script:MoePushResult.Length -gt 500) { $script:MoePushResult = $script:MoePushResult.Substring(0, 500) }
    Write-Host "[WARN] git push still failing (auth? network? conflict?) — resolve and push manually." -ForegroundColor Yellow
    if ($Kind -eq 'completion') {
        # Completion also syncs after nothing/refused landings; an isolated
        # delivery may already be remote. A failed push alone cannot decide it.
        Send-MoeGeneralChat "PUSH FAILED for task $TaskId — branch sync failed; task delivery is not established by this push. Verify recorded task SHAs against the remote before review; existing local commits may still need pushing."
    } else {
        Write-Host "[WARN] CHECKPOINT-UNPUSHED task=$TaskId — checkpoint committed locally only on $Branch; push when the remote is reachable" -ForegroundColor Yellow
        Send-MoeGeneralChat "CHECKPOINT-UNPUSHED task=$TaskId — checkpoint committed locally only on $Branch; push when the remote is reachable"
    }
    return $false
}

# Refresh the SHARED index for exactly the landed paths after a plumbing
# commit, so `git status` reads clean for them; peers' pre-staged entries
# survive because only these pathspecs are touched. index.lock is retried.
function Update-MoeSharedIndex([string]$Top, [array]$Paths) {
    if (-not $Paths -or $Paths.Count -eq 0) { return $true }
    $specs = @()
    foreach ($p in $Paths) { $specs += ":(literal)$p" }
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        $r = Invoke-MoeGit -Top $Top -GitArgs (@('reset', '-q', '--') + $specs) -MergeStderr
        if ($r.Rc -eq 0) { return $true }
        $text = ($r.Out -join ' ')
        if ($text -notlike '*index.lock*') { break }
        Start-Sleep -Seconds 2
    }
    Write-Host "[WARN] MOE_COMMIT_INDEX_REFRESH_FAILED: the commit exists but the shared index was not refreshed for $($Paths.Count) path(s); run git reset -q -- <path> by hand." -ForegroundColor Yellow
    return $false
}


# Suspended launch + an owned kill-on-close job closes the child-registration
# race. One inherited log handle captures both streams without memory buffering.
$script:MoeGateProcessDefinition = @"
using System;
using System.Runtime.InteropServices;
public sealed class MoeFrozenGateProcess : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct SA { public int size; public IntPtr descriptor; public int inherit; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI {
        public int size; public string reserved, desktop, title; public int x,y,w,h,xc,yc,fill,flags;
        public short show, reservedSize; public IntPtr reservedPtr, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct Basic {
        public long processTime, jobTime; public uint flags; public UIntPtr min,max; public uint active;
        public UIntPtr affinity; public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public Basic basic; public ulong ro,wo,oo,rb,wb,ob; public UIntPtr pm,jm,peakp,peakj;
    }
    [StructLayout(LayoutKind.Sequential)] struct Counts {
        public long user,kernel,periodUser,periodKernel; public uint faults,total,active,terminated;
    }
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a,string n);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,ref Limits l,uint s);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j,int c,out Counts a,uint s,IntPtr length);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFile(string n,uint a,uint share,ref SA s,uint disposition,uint f,IntPtr t);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,System.Text.StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref SI si,out PI pi);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr t);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr h,uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h,uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    IntPtr job, process;
    static void Require(bool ok) { if(!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    public MoeFrozenGateProcess(string exe,string command,string cwd,string environment,string log) {
        IntPtr output=IntPtr.Zero,input=IntPtr.Zero,block=IntPtr.Zero; PI pi=new PI();
        try {
            job=CreateJobObject(IntPtr.Zero,null); Require(job!=IntPtr.Zero);
            Limits limits=new Limits(); limits.basic.flags=0x2000;
            Require(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Limits))));
            SA sa=new SA(); sa.size=Marshal.SizeOf(typeof(SA)); sa.inherit=1;
            output=CreateFile(log,0x40000000,3,ref sa,2,0x80,IntPtr.Zero); Require(output.ToInt64()!=-1);
            input=CreateFile("NUL",0x80000000,3,ref sa,3,0x80,IntPtr.Zero); Require(input.ToInt64()!=-1);
            SI si=new SI(); si.size=Marshal.SizeOf(typeof(SI)); si.flags=0x101; si.stdin=input; si.stdout=output; si.stderr=output;
            block=Marshal.StringToHGlobalUni(environment);
            Require(CreateProcess(exe,new System.Text.StringBuilder("\""+exe+"\" /d /s /c \""+command+"\""),
                IntPtr.Zero,IntPtr.Zero,true,0x08000404,block,cwd,ref si,out pi));
            process=pi.process; Require(AssignProcessToJobObject(job,process)); Require(ResumeThread(pi.thread)!=0xffffffff);
        } catch { if(pi.process!=IntPtr.Zero) TerminateProcess(pi.process,125); Dispose(); throw; }
        finally { if(pi.thread!=IntPtr.Zero) CloseHandle(pi.thread); if(output!=IntPtr.Zero&&output.ToInt64()!=-1) CloseHandle(output);
            if(input!=IntPtr.Zero&&input.ToInt64()!=-1) CloseHandle(input); if(block!=IntPtr.Zero) Marshal.FreeHGlobal(block); }
    }
    public bool Wait(int milliseconds) { uint r=WaitForSingleObject(process,(uint)milliseconds); Require(r!=0xffffffff); return r==0; }
    public int ExitCode { get { uint code; Require(GetExitCodeProcess(process,out code)); return unchecked((int)code); } }
    public void Stop() {
        if(job==IntPtr.Zero) return;
        Require(TerminateJobObject(job,143));
        if(process!=IntPtr.Zero&&!Wait(5000)) throw new TimeoutException("Owned gate process did not stop");
        for(int i=0;i<500;i++) {
            Counts c; Require(QueryInformationJobObject(job,1,out c,(uint)Marshal.SizeOf(typeof(Counts)),IntPtr.Zero));
            if(c.active==0) return;
            System.Threading.Thread.Sleep(10);
        }
        throw new TimeoutException("Owned gate descendants did not stop");
    }
    public void Dispose() { if(job!=IntPtr.Zero) {CloseHandle(job);job=IntPtr.Zero;} if(process!=IntPtr.Zero){CloseHandle(process);process=IntPtr.Zero;} }
}
"@
# A compiled type lives as long as the process, and a hot reload reruns this
# file in the same process: the class is named after its source, so a changed
# definition compiles under a new name instead of silently keeping the old code.
$script:MoeGateTypeName = 'MoeFrozenGateProcess' + (Get-MoeSha256Hex ([Text.Encoding]::UTF8.GetBytes($script:MoeGateProcessDefinition))).Substring(0, 12)
function Initialize-MoeGateProcess {
    if ($script:MoeGateTypeName -as [type]) { return }
    Add-Type -TypeDefinition $script:MoeGateProcessDefinition.Replace('MoeFrozenGateProcess', $script:MoeGateTypeName) -ErrorAction Stop
}
function Test-MoeGateIntegrity([hashtable]$Frozen,[string]$Exclude='') {
    $top = $script:MoeGate.Workspace
    $head = Invoke-MoeGit -Top $top -GitArgs @('rev-parse','HEAD')
    $tree = Invoke-MoeGit -Top $top -GitArgs @('write-tree')
    if ($head.Rc -ne 0 -or ($head.Out -join '').Trim() -cne $Frozen.Commit -or $tree.Rc -ne 0 -or ($tree.Out -join '').Trim() -cne $Frozen.Tree) { return $false }
    # ls-files | update-index --stdin pairs, as in the sh twin: a git spawn per
    # tracked file cost about 31 s per probe on a 1000-file tree. update-index
    # applies only its first marking option, so clear each bit in its own pass:
    # an edit or deletion hidden behind either must reach diff-files.
    if (-not (Clear-MoeGateIndexFlags $top $Exclude 'update-index --no-skip-worktree -z --stdin')) { return $false }
    if (-not (Clear-MoeGateIndexFlags $top $Exclude 'update-index --no-assume-unchanged -z --stdin')) { return $false }
    $diff = Invoke-MoeGit -Top $top -GitArgs @('diff-files','--quiet','--ignore-submodules=none','--')
    return ($diff.Rc -eq 0)
}
function Clear-MoeGateIndexFlags([string]$Top,[string]$Exclude,[string]$Update) {
    # The cmd pipe carries raw bytes. A .NET StandardInput writer does not: under
    # a UTF-8 console it writes a BOM first, corrupting the first NUL-separated path.
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        Push-Location -LiteralPath $Top
        try {
            $list = if ($Exclude) { 'git ls-files -z -- "' + $Exclude + '"' } else { 'git ls-files -z' }
            & $env:ComSpec /d /s /c ($list + ' | git ' + $Update) 2>&1 | Out-Null
            return ($LASTEXITCODE -eq 0)
        } finally { Pop-Location }
    } catch { return $false }
    finally { $ErrorActionPreference = $prev }
}
# Worktree-mode integrity (WT-S §2.2 L6): the gate checkout never holds .moe, and
# every tracked path outside .moe keeps the shared checks; .moe/ keeps its S bits.
function Test-MoeGateIntegrityWorktree([hashtable]$Frozen) {
    if ($null -ne (Get-Item -LiteralPath (Join-Path $script:MoeGate.Workspace '.moe') -Force -ErrorAction SilentlyContinue)) {
        Write-Host '[WARN] MOE_WORKTREE_GATE_INTEGRITY: the qualityGate worktree holds .moe; refusing branch commit.' -ForegroundColor Yellow
        return $false
    }
    return (Test-MoeGateIntegrity $Frozen ':(top,exclude).moe')
}
function Stop-MoeGateChild {
    $gate = $script:MoeGate
    if (-not $gate -or -not $gate.Process) { return }
    try {
        $gate.Process.Stop()
        if (-not $gate.Finished) { $gate.ExitCode=$gate.Process.ExitCode; $gate.Finished=$true }
    } finally { $gate.Process.Dispose(); $gate.Process=$null }
}
# Removes every owned gate checkout this run still holds: the current one and any
# earlier one whose removal failed. A failure is reported and kept for the next
# cleanup point (the next gate, the end of the landing, the outer finally); it
# never changes a landing decision and never stops the loop.
$script:MoeGatePending = New-Object 'System.Collections.Generic.List[hashtable]'
function Remove-MoeGateRoot([hashtable]$Entry) {
    $root=[IO.Path]::GetFullPath($Entry.Root)
    $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')+[IO.Path]::DirectorySeparatorChar
    if (-not $root.StartsWith($temp,[StringComparison]::OrdinalIgnoreCase) -or
        (Split-Path -Leaf $root) -notmatch '^moe-gate-[0-9a-f]{32}$' -or
        [IO.Path]::GetFullPath($Entry.Workspace) -cne (Join-Path $root 'tree')) { throw 'invalid owned gate path' }
    # A gate-made .moe link is unlinked, never followed (WT-S §1.10); a throw keeps
    # the root pending. Shared mode has no link: .moe is tracked or absent.
    $moe=Join-Path $Entry.Workspace '.moe'
    $item=Get-Item -LiteralPath $moe -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        if ($item.PSIsContainer) { [IO.Directory]::Delete($moe) } else { [IO.File]::Delete($moe) }
    }
    if (Test-Path -LiteralPath (Join-Path $Entry.Workspace '.git')) {
        $r=Invoke-MoeGit -Top $Entry.Top -GitArgs @('worktree','remove','--force',$Entry.Workspace)
        if ($r.Rc -ne 0) { throw 'owned worktree removal failed' }
    }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop }
}
function Remove-MoeGateWorkspace {
    $gate = $script:MoeGate
    if ($gate) {
        try { Stop-MoeGateChild } catch { Write-Host "[WARN] Cannot stop owned qualityGate process: $_" -ForegroundColor Yellow }
        $script:MoeGatePending.Add(@{ Root=$gate.Root; Top=$gate.Top; Workspace=$gate.Workspace })
        $script:MoeGate = $null
    }
    $kept = New-Object 'System.Collections.Generic.List[hashtable]'
    foreach ($entry in @($script:MoeGatePending)) {
        try { Remove-MoeGateRoot $entry }
        catch {
            $kept.Add($entry)
            Write-Host "[WARN] Cannot remove owned qualityGate workspace: $($entry.Root); cleanup will be retried. ($_)" -ForegroundColor Yellow
        }
    }
    $script:MoeGatePending = $kept
    return ($kept.Count -eq 0)
}
function New-MoeFrozenCandidate([hashtable]$Git,[string]$Tree,[string]$Base) {
    $args=@('commit-tree',$Tree,'-m','Moe frozen candidate snapshot')
    if ($Base) { $args+=@('-p',$Base) }
    $r=Invoke-MoeGit -Top $Git.Top -GitArgs $args
    if ($r.Rc -ne 0 -or -not $r.Out.Count) { throw 'candidate snapshot commit failed' }
    $baseRevision=$Base
    if (-not $Base) {
        # Unborn uses the real empty-tree object, not a fictitious parent.
        $file=[IO.Path]::GetTempFileName()
        try {
            $empty=Invoke-MoeGit -Top $Git.Top -GitArgs @('hash-object','-t','tree','-w',$file)
            if ($empty.Rc -ne 0) { throw 'empty-tree sentinel failed' }
            $baseRevision=($empty.Out -join '').Trim()
        } finally { Remove-Item -LiteralPath $file -Force -ErrorAction Stop }
    }
    return @{ Tree=$Tree; Base=$Base; BaseRevision=$baseRevision; Commit=($r.Out -join '').Trim()
        CandidateId=('cand-'+[guid]::NewGuid().ToString('N')) }
}
# Without -WorktreeMode this is today's full shared checkout (rail 4); -WorktreeMode
# is the .moe-free sparse arm WT-10 calls (WT-S §2.2 L6). -NoEvidence (the migration,
# WT-10M) records no CheckRun, an interrupted run included.
function Invoke-MoeFrozenGate([hashtable]$Git,[hashtable]$Frozen,[string]$Command,[switch]$WorktreeMode,[switch]$NoEvidence) {
    if (-not $Command) { return $true }
    $integrity='Test-MoeGateIntegrity'
    if ($WorktreeMode) {
        $integrity='Test-MoeGateIntegrityWorktree'
        # A nested project's <rel>/.moe is outside '!/.moe/': refuse before any directory.
        if ($Git.Rel) {
            Write-Host '[WARN] MOE_WORKTREE_PROJECT_NOT_TOP: a worktree-mode qualityGate needs the project at the repository top; refusing branch commit.' -ForegroundColor Yellow
            return $false
        }
    }
    $null = Remove-MoeGateWorkspace # an earlier leftover never blocks this candidate's gate
    $root=Join-Path ([IO.Path]::GetTempPath()) ('moe-gate-'+[guid]::NewGuid().ToString('N'))
    $script:MoeGate=@{ Root=$root; Top=$Git.Top; Workspace=(Join-Path $root 'tree'); Log=(Join-Path $root 'output.log')
        Command=$Command; CheckId=('check-'+[guid]::NewGuid().ToString('N')); Started=$false; Finished=$false; Recorded=[bool]$NoEvidence; ExitCode=0; Outcome=$null; Process=$null }
    $gate=$script:MoeGate
    try {
        New-Item -ItemType Directory -Path $root -ErrorAction Stop | Out-Null
        if ($WorktreeMode) {
            # Sparse from the start, never a full checkout: .moe/ is never written.
            $r=Invoke-MoeGit -Top $Git.Top -GitArgs @('-c','core.hooksPath=NUL','worktree','add','--detach','--no-checkout',$gate.Workspace,$Frozen.Commit)
            if ($r.Rc -eq 0) { $r=Invoke-MoeGit -Top $gate.Workspace -GitArgs @('sparse-checkout','set','--no-cone','/*','!/.moe/') }
            if ($r.Rc -eq 0) { $r=Invoke-MoeGit -Top $gate.Workspace -GitArgs @('read-tree','-mu','HEAD') }
        } else {
            $r=Invoke-MoeGit -Top $Git.Top -GitArgs @('-c','core.hooksPath=NUL','-c','core.sparseCheckout=false',
                '-c','core.sparseCheckoutCone=false','worktree','add','--detach',$gate.Workspace,$Frozen.Commit)
        }
        if ($r.Rc -ne 0) { throw 'qualityGate workspace materialization failed' }
        if (-not (& $integrity $Frozen)) { throw 'qualityGate initial tree integrity failed' }
        $cwd=if ($Git.Rel) { Join-Path $gate.Workspace $Git.Rel } else { $gate.Workspace }
        if (-not (Test-Path -LiteralPath $cwd -PathType Container)) { throw 'qualityGate project cwd missing' }
        Initialize-MoeGateProcess
        $vars=[Environment]::GetEnvironmentVariables()
        foreach ($key in @('GIT_INDEX_FILE','GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR')) { $vars.Remove($key) }
        $vars['MOE_PROJECT_PATH']=$cwd
        $block=(@($vars.Keys | Sort-Object | ForEach-Object { "$_=$($vars[$_])" }) -join [char]0)+[char]0+[char]0
        Write-Host "Post-flight: quality gate: $Command" -ForegroundColor Cyan
        $gate.Process=New-Object -TypeName $script:MoeGateTypeName -ArgumentList @($env:ComSpec,$Command,$cwd,$block,$gate.Log)
        $gate.Started=$true
        while (-not $gate.Process.Wait(100)) { } # No idle-output timeout.
        $gate.ExitCode=$gate.Process.ExitCode; $gate.Finished=$true
        Stop-MoeGateChild
        # Classify BEFORE recording: the run must never read as a pass when the gate
        # mutated its checkout. 'passed' needs exit 0 AND an intact tree, index and
        # HEAD; a failing or throwing integrity probe is 'inconclusive', never
        # 'passed'. The probe runs once, and only after a zero exit.
        if ($gate.ExitCode -ne 0) { $gate.Outcome='code-failure' }
        else {
            $gate.Outcome='inconclusive'
            try { if (& $integrity $Frozen) { $gate.Outcome='passed' } } catch { }
        }
        $gate.Recorded=$true
        if (-not $NoEvidence -and -not (Send-MoeCheckRun $Frozen $gate)) { throw 'qualityGate check persistence failed' }
        if ($gate.ExitCode -ne 0) { throw "qualityGate failed (exit $($gate.ExitCode))" }
        if ($gate.Outcome -cne 'passed') { throw 'qualityGate tracked tree/index/HEAD mutation' }
        Write-Host '[OK] qualityGate passed.' -ForegroundColor Green
        # Landing is decided by the exit code and integrity above; a failed removal
        # of the disposable checkout is reported and retried, never a gate failure.
        $null = Remove-MoeGateWorkspace
        return $true
    } catch { Write-Host "[WARN] $_; refusing branch commit." -ForegroundColor Yellow; return $false }
}

# Section 7: land a completion or checkpoint. Returns a result hashtable —
# never break/continue. Outcome ∈ committed|nothing|refused|failed.
function Invoke-MoeLanding {
    param(
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$TaskId,
        [Parameter(Mandatory = $true)][hashtable]$Git,
        [Parameter(Mandatory = $true)][hashtable]$Settings,
        [string]$Title = '',
        [string]$Status = '',
        [int]$ReopenCount = 0,
        [int]$CliExit = 0,
        [string]$Reason = '',
        [string]$Sid = '',
        [bool]$RunGate = $false,
        [bool]$IsEpicFinal = $true,
        [bool]$LaunchFailed = $false
    )
    # 'pending' is the interruption sentinel: EVERY return below sets a real
    # outcome, so an Outcome still reading 'pending' in the finally means the
    # pipeline was stopped (Ctrl+C) before this landing reached one.
    $res = @{
        Outcome = 'pending'; Kind = $Kind; Sha = ''; Ref = ''; Code = ''; Branch = ''
        PathCount = 0; InferredCount = 0; SkippedCount = 0; UnattributedCount = 0
        Pushed = $false; StopLoop = $false; Held = ''
    }
    $recovered = ($Reason -eq 'recovered')
    $script:MoeFrozen=$null
    # A `recovered` landing lands a PREVIOUS session's bytes from the pre-flight
    # or an idle path: it is not this session's landing, so it must not become
    # the finalize outcome nor suppress the teardown rescue. Same rule as the sh
    # twin, which resets LAND_OUTCOME/MOE_LANDING_DONE after preflight_landing.
    if (-not $recovered) { $script:MoeLandingResult=$res }
    $casOk=$false
    # This landing's ledger row is out, committed or failed. Every explicit failed
    # send sets it, so the finally's failed-row fallback runs only when none went
    # out (the catch, an interrupted gate): one failed row per landing, as the sh
    # twin's run_landing records (task-4fdc7590).
    $recorded=$false
    # Read by the catch/finally sends: set here so a throw before attribution
    # yields empty held lists, never an outer scope's same-named variable.
    $attr=$null
    $dropped=@()
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $idx = Join-Path (Join-Path $Git.GitDir 'moe') "idx-$TaskId-$myPid"
    $msgFile = ''
    $statusText = if ($Status) { $Status } else { 'UNKNOWN' }
    try {
        # The owner guard first, before anything reads or writes the task's
        # bytes, baseline or refs. Twin: run_landing.
        $guard = Get-MoeOwnerGuard $TaskId $Sid
        $scope = $guard.Scope
        if ($guard.Code) {
            $res.Outcome = 'refused'; $res.Code = $guard.Code
            Send-MoeOwnerRefusal $TaskId $Kind $Status $Sid $guard $CliExit
            return $res
        }
        # CQ-V08b: every checkpoint path (post-flight exit, pre-flight and idle
        # recoveries) lands through here, so this one gate holds them all. Twin: run_landing.
        if ($Kind -eq 'checkpoint' -and (Test-MoeStrongLandingTask $TaskId $Git.GitDir)) {
            $res.Outcome = 'refused'; $res.Code = 'MOE_COMMIT_REFUSED_STRONG_CHECKPOINT'
            Send-MoeStrongRefusal $TaskId $Kind $Status $Sid $Git.Top $CliExit
            return $res
        }
        if (-not $Title -and $scope.Title) { $Title = $scope.Title }
        $baselinePath = Get-MoeBaselinePath $Git.GitDir $TaskId
        $bl = Read-MoeBaseline $baselinePath
        $B = if ($bl) { $bl.B } else { @{} }
        $U = if ($bl) { $bl.U } else { @{} }
        # Every baseline write below keeps the header's session: a landing never
        # takes over another session's baseline, it only prunes B and replaces U.
        $landedFlag = Get-MoeBaselineLandedFlag $bl $Sid $recovered
        $blSession = if ($bl) { $bl.Session } else { $Sid }
        # Fail CLOSED on missing evidence: with no readable baseline every
        # pre-session dirty path would read as "changed since baseline" and the
        # MEASURED tier would sweep foreign debris into this task's commit. The
        # policy is forced to 'never' for this landing (undeclared paths are
        # reported, never committed); ASSERTED/TOOL/PLANNED/BOARD still land.
        $policyOverride = ''
        if ($null -eq $bl) {
            $policyOverride = 'never'
            Write-Host "[attribution] no readable baseline for task $TaskId — measured attribution disabled for this landing (undeclared paths are reported, never committed)." -ForegroundColor Yellow
        }

        $gate = ''
        if ($Kind -eq 'completion' -and $RunGate -and $Settings.qualityGate) {
            if ($Settings.qualityGateScope -ne 'everyTask' -and -not $IsEpicFinal) {
                Write-Host "[info] qualityGate deferred: task $TaskId is mid-epic (scope=epicFinal; the epic-final task runs the full gate)." -ForegroundColor Cyan
            } else { $gate = $Settings.qualityGate }
        }

        # Snapshot + scope + attribution (section 6). The branch peel is
        # deferred until we know something must land (sh order): a checkpoint
        # with nothing to commit must not switch a human's checkout off main.
        $S = Get-MoeDirtySnapshot $Git.Top
        if ($null -eq $S) {
            Write-Host "[WARN] git status failed; cannot attribute the working tree for task $TaskId — nothing committed, baseline kept." -ForegroundColor Yellow
            $res.Outcome = 'failed'
            $res.Code = 'MOE_COMMIT_FAILED_ATTRIBUTION'
            Send-MoeRecordCommit @{ taskId = $TaskId; outcome = 'failed'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = 'MOE_COMMIT_FAILED_ATTRIBUTION' } | Out-Null
            $recorded=$true
            return $res
        }
        # MOE_ATTR_ASSERTED_FOREIGN evidence: a recovery lands the crashed
        # session's bytes against the P rows ITS pre-flight persisted; every
        # other landing uses the evidence this session's own pre-flight kept in
        # memory, never the file, which a peer's pre-flight may have rewritten
        # meanwhile. Twin: run_landing.
        $evidence = $script:MoePreflightEvidence
        if ($recovered) { $evidence = if ($bl) { $bl.P } else { $null } }
        # A recovery lands a dead session's bytes, whose window predates
        # `since`: no pre-flight snapshot, so the idle-peer exception stays off.
        $preflightDirty = if ($recovered) { $null } else { $script:MoePreflightDirty }
        $attr = Resolve-MoeAttribution -Git $Git -S $S -B $B -U $U -Tool $script:MoeToolWritten -Scope $scope -Settings $Settings -TaskId $TaskId -Mode $Kind -PolicyOverride $policyOverride -Evidence $evidence -PreflightDirty $preflightDirty
        $res.Held = Get-MoeHeldList $attr
        $blP = if ($bl) { $bl.P } else { $null }
        if ($attr.ForeignCount -gt 0) {
            Write-Host "[attribution] $($attr.ForeignCount) pre-session dirty path(s) untouched" -ForegroundColor Cyan
        }
        if ($attr.ExcludedCount -gt 0) {
            Write-Host "[attribution] $($attr.ExcludedCount) excluded path(s) untouched (MOE_ATTR_EXCLUDED: .moe/, tool config, worktrees)" -ForegroundColor Cyan
        }
        if ($attr.AssertedForeignCount -gt 0) {
            Write-Host "[attribution] $($attr.AssertedForeignCount) path(s) this task asserted earlier were already dirty when the session started and are untouched since -- held as MOE_ATTR_ASSERTED_FOREIGN; moe.declare_files them only if those bytes are this task's." -ForegroundColor Yellow
        }
        # Per-path [skip] lines for everything but MOE_ATTR_EXCLUDED (.moe/**
        # and tool config are static and numerous; they get the count above).
        # MOE_ATTR_PREEXISTING is capped at 20 per session (a busy shared
        # checkout carries hundreds) — same bound as the sh twin.
        $nPre = 0
        foreach ($sk in @($attr.Skipped)) {
            if ($sk.Code -eq 'MOE_ATTR_EXCLUDED') { continue }
            if ($sk.Code -eq 'MOE_ATTR_PREEXISTING') {
                $nPre++
                if ($nPre -gt 20) { continue }
            }
            Write-Host "[skip] $($sk.Path) $($sk.Code)" -ForegroundColor Yellow
        }
        if ($nPre -gt 20) { Write-Host "[skip] ... $($nPre - 20) more MOE_ATTR_PREEXISTING path(s)" -ForegroundColor Yellow }
        $mergeHeldPaths = @(@($attr.Skipped) | Where-Object { $null -ne $_ -and $_.Code -eq 'MOE_ATTR_MERGE_IN_PROGRESS' } | ForEach-Object { $_.Path })
        if ($mergeHeldPaths.Count -gt 0) {
            Write-Host "[attribution] MOE_MERGE_IN_PROGRESS_HELD task=${TaskId}: $($mergeHeldPaths -join ' ')" -ForegroundColor Yellow
            Write-Host "[attribution] $(Get-MoeMergeHeldRemedy)" -ForegroundColor Yellow
        }
        $res.SkippedCount = $attr.Skipped.Count
        $res.UnattributedCount = $attr.Unattributed.Count
        $unattrPaths = @(ConvertTo-MoeRecordPaths $attr.Unattributed 500)
        # Record path lists travel ROOT-relative (REL stripped) — the daemon
        # stores declarations ROOT-relative and both wrappers re-prefix REL on
        # the way back, so a TOP-relative record would double the prefix in a
        # nested checkout. Console lines stay TOP-relative (as the sh twin's).
        $unattrRecPaths = @($unattrPaths | ForEach-Object { ConvertTo-MoeRootRelative $_ $Git.Rel })
        if ($attr.Unattributed.Count -gt 0) {
            Write-Host "[attribution] MOE_ATTRIBUTION_UNRESOLVED task=${TaskId}: $($unattrPaths -join ' ')" -ForegroundColor Yellow
            Write-Host "[attribution] these changed paths were neither declared by the task nor written by its tools while other workers were active; report them via complete_step.modifiedFiles or moe.declare_files." -ForegroundColor Yellow
        }
        $newU = @{}
        foreach ($ua in @($attr.Unattributed)) { $newU[(Get-MoePathKey $ua.Path)] = @{ Path = $ua.Path; Blob = $ua.Blob } }

        # A failed launch has no work to checkpoint when every resolved path is
        # BOARD. Defer those bytes, but handle this session's baseline normally
        # so the next retry cannot recover the skipped checkpoint. Recovery and
        # completions never use this exception; unknown attribution is no proof.
        $deferBoard = $Kind -eq 'checkpoint' -and -not $recovered -and $LaunchFailed -and
            $attr.Candidates.Count -gt 0 -and @($attr.Candidates | Where-Object { $_.Reason -cne 'BOARD' }).Count -eq 0
        # Other board-only sessions still land. Share the no-landing bookkeeping
        # without peeling a branch or pruning the deferred BOARD baseline bytes.
        if ($deferBoard -or ($attr.Candidates.Count -eq 0 -and ($Kind -ne 'completion' -or
            ($attr.AssertedCount + $attr.PlannedCount) -eq 0 -or
            ($attr.AssertedCount -gt 0 -and $attr.Missing.Count -ge $attr.AssertedCount -and $attr.ToolCount -eq 0)))) {
            $code = 'MOE_COMMIT_NOTHING_TO_COMMIT'
            $outcome = 'nothing'
            if ($deferBoard) {
                $code = 'MOE_CHECKPOINT_SKIPPED_LAUNCH_FAILURE_BOARD_ONLY'
            } elseif ($Kind -eq 'completion' -and ($attr.AssertedCount + $attr.PlannedCount) -eq 0) {
                $code = 'MOE_COMMIT_REFUSED_NO_OWNED_PATHS'
                $outcome = 'refused'
            } elseif ($attr.AssertedCount -gt 0 -and $attr.Missing.Count -ge $attr.AssertedCount -and $attr.ToolCount -eq 0) {
                $code = 'MOE_COMMIT_REFUSED_OWNED_PATH_MISSING'
                $outcome = 'refused'
            }
            if ($deferBoard) {
                Write-Host "[skip] ${code}: task $TaskId - launch failed; dirty BOARD state deferred until a real landing." -ForegroundColor Cyan
            } elseif ($outcome -eq 'refused') {
                # Fail CLOSED. There is no whole-tree fallback: a fallback that
                # fires silently is how a peer's in-flight files reached another
                # task's commit.
                Write-Host "[WARN] ${code}: task $TaskId — refusing to auto-commit; there is no whole-tree fallback. Commit the task's own paths by hand: git commit -- <path> [<path>...]" -ForegroundColor Yellow
            } else {
                Write-Host "[info] ${code}: task $TaskId — no attributable changes to commit (already landed, or nothing changed)." -ForegroundColor Cyan
            }
            if ($Kind -eq 'completion') {
                # Peel even with nothing to stage so pre-existing local commits
                # still get pushed (today's shape, same as the sh twin).
                $branch = Ensure-MoeSafeBranch $Git.Top $Settings
                if (-not $branch) {
                    $rescue = Invoke-MoeRescueRef -Git $Git -TaskId $TaskId -Reason 'peel-failed' -Title $Title -Status $Status -Sid $Sid -Attr $attr
                    $res.Outcome = 'failed'
                    $res.Code = 'MOE_COMMIT_FAILED_PEEL'
                    if ($rescue) { $res.Ref = $rescue.Ref; $res.Sha = $rescue.Sha }
                    $res.StopLoop = $true
                    Send-MoeRecordCommit (@{ taskId = $TaskId; outcome = 'failed'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = 'MOE_COMMIT_FAILED_PEEL'; message = 'branch peel failed' } + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
                    $recorded=$true
                    return $res
                }
                $res.Branch = $branch
            }
            $res.Outcome = $outcome
            $res.Code = $code
            if ($bl) { Write-MoeBaseline $baselinePath $TaskId $bl.Head $B $newU $landedFlag $blSession $blP (Get-MoeCarryRows $attr.Own @()) | Out-Null }
            # Any commits the worker made mid-session are already pathspec-scoped
            # and must still reach the remote (today's behaviour for completions).
            if ($Kind -eq 'completion') { $res.Pushed = Push-MoeBranch $Git.Top $res.Branch $Kind $TaskId }
            # No build ran yet, so there are no staging-time drops.
            Send-MoeRecordCommit (@{
                taskId = $TaskId; outcome = $outcome; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId
                sessionId = $Sid; cliExitCode = $CliExit; pushed = $res.Pushed; code = $code
                unattributedPaths = $unattrRecPaths
            } + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
            return $res
        }

        # 7.1 Branch safety — candidates exist, so the peel is warranted now.
        $branch = Ensure-MoeSafeBranch $Git.Top $Settings
        if (-not $branch) {
            $rescue = Invoke-MoeRescueRef -Git $Git -TaskId $TaskId -Reason 'peel-failed' -Title $Title -Status $Status -Sid $Sid -Attr $attr
            $res.Outcome = 'failed'
            $res.Code = 'MOE_COMMIT_FAILED_PEEL'
            if ($rescue) { $res.Ref = $rescue.Ref; $res.Sha = $rescue.Sha }
            $res.StopLoop = $true
            Send-MoeRecordCommit (@{ taskId = $TaskId; outcome = 'failed'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = 'MOE_COMMIT_FAILED_PEEL'; message = 'branch peel failed' } + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
            $recorded=$true
            return $res
        }
        $res.Branch = $branch

        $candidates = @($attr.Candidates)
        $inferredCount = @($candidates | Where-Object { $_.Inferred }).Count
        $inferredPaths = @($candidates | Where-Object { $_.Inferred } | ForEach-Object { $_.Path })
        $landedPaths = @()
        $sha = ''
        $usePorcelain = ($Settings.commitHooks -and $Kind -eq 'completion')
        $dropped = @()

        # One validated private index + exact commit + update-ref CAS, 3 attempts.
        # Hooked completions create the commit on a private detached HEAD.
        $new = ''
        $landed = @()
        $casOk = $false
        $journal = ''
        $receipt = $null
        $stale = if ($Kind -eq 'completion' -and $script:PinnedAttemptProfile -ceq 'verified-local') { Get-MoeReceiptJournalPath $Git.GitDir $TaskId } else { '' }
        if ($stale -and (Test-Path -LiteralPath $stale)) {
            # CQ-V08: a journal still on disk is an earlier landing of this task whose
            # effect the pre-flight replay could not settle. Landing again would
            # double-land and overwrite that intent: refuse, leave it untouched. Twin: land_plumbing.
            $refusal = 'MOE_COMMIT_REFUSED_UNRECONCILED_INTENT'; $why = "the receipt journal $stale of an earlier landing is unreconciled"
            Write-Host "[WARN] ${refusal}: task $TaskId -- $why; no ref moves until a pre-flight replay settles it (no update-ref, no rescue ref, no push). The bytes and baseline stay for the next session." -ForegroundColor Yellow
            $res.Outcome = 'refused'; $res.Code = $refusal
            if ($bl) { Write-MoeBaseline $baselinePath $TaskId $bl.Head $B $newU $landedFlag $blSession $blP (Get-MoeCarryRows $attr.Own @()) | Out-Null }
            Send-MoeRecordCommit (@{
                taskId = $TaskId; outcome = 'refused'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId
                sessionId = $Sid; cliExitCode = $CliExit; code = $refusal; message = $why; ref = $branch
                unattributedPaths = $unattrRecPaths
            } + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
            return $res
        }
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            $old = ''
            $o = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/$branch")
            if ($o.Rc -eq 0 -and $o.Out.Count -gt 0) { $old = ($o.Out -join '').Trim() }
            $built = Build-MoeTempIndexTree -Top $Git.Top -IndexFile $idx -OldSha $old -Candidates $candidates
            if (-not $built.Ok) {
                Write-Host "[WARN] temp-index build failed for task $TaskId; nothing committed, baseline kept." -ForegroundColor Yellow
                $res.Outcome = 'failed'; $res.Code = 'MOE_COMMIT_FAILED_ATTRIBUTION'
                Send-MoeRecordCommit (@{ taskId = $TaskId; outcome = 'failed'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = 'MOE_COMMIT_FAILED_ATTRIBUTION' } + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
                $recorded=$true
                return $res
            }
            $dropped = @($built.Dropped)
            $landed = @($built.Landed)
            # Only a completion that will actually run a gate freezes and records a
            # candidate. A completion with no gate to run (unset, disabled, deferred)
            # lands exactly as before, whoever owns the attempt by now.
            if ($Kind -eq 'completion' -and $gate) {
                # The legacy builder omits Tree on unchanged/empty candidates.
                $treeResult=Invoke-MoeGit -Top $Git.Top -IndexFile $idx -GitArgs @('write-tree')
                if ($treeResult.Rc -ne 0 -or -not $treeResult.Out.Count) { throw 'candidate write-tree failed' }
                $built.Tree=($treeResult.Out -join '').Trim()
                # A retry whose rebuilt tree AND base both equal the gated candidate's IS
                # that candidate, so its passed gate stands. Any other difference, or a
                # pair that cannot be read back, re-freezes a new candidate and reruns
                # the gate: a result from another tree or base is never evidence here.
                $reuse=($attempt -gt 1 -and $script:MoeFrozen -and $script:MoeFrozen.CandidateId -and
                    $script:MoeFrozen.Tree -ceq $built.Tree -and $script:MoeFrozen.Base -ceq $old)
                if ($reuse) { Write-Host '[info] qualityGate result reused: the rebuilt candidate has the same tree and base.' -ForegroundColor Cyan } else {
                    $script:MoeFrozen=@{Tree=$built.Tree;Base=$old;TaskId=$TaskId;Landed=@($built.Landed)}
                    $snapshot=New-MoeFrozenCandidate $Git $built.Tree $old
                    $snapshot.TaskId=$TaskId; $snapshot.Landed=@($built.Landed)
                    $script:MoeFrozen=$snapshot
                }
                if (-not $reuse -and (-not (Send-MoeCandidate $TaskId $script:MoeFrozen $branch $Git) -or
                    -not (Invoke-MoeFrozenGate $Git $script:MoeFrozen $gate))) {
                    $res.Outcome='failed'; $res.Code='MOE_COMMIT_FAILED_GATE'
                    $rescue=Invoke-MoeRescueRef -Git $Git -TaskId $TaskId -Reason 'gate-failed' -Title $Title -Status $Status -Sid $Sid -Attr $attr
                    if ($rescue) { $res.Ref=$rescue.Ref; $res.Sha=$rescue.Sha }
                    if ($script:MoeEvidenceUnavailable) {
                        # No gate ran, so no gate failed: this seat no longer holds a
                        # current attempt (a QA claim superseded it, or none was
                        # pinned). The frozen bytes stay parked for the task's next
                        # session; finalize decides whether the loop goes on.
                        $evidenceMsg="qualityGate not run: candidate evidence unavailable ($($script:MoeEvidenceUnavailable))"
                        $parked=if ($res.Ref) { $res.Ref } else { 'no rescue ref (nothing to rescue)' }
                        Write-Host "[WARN] qualityGate not run: candidate evidence unavailable for task $TaskId ($($script:MoeEvidenceUnavailable)); the completion is parked on $parked." -ForegroundColor Yellow
                        Send-MoeRecordCommit (@{taskId=$TaskId;outcome='failed';kind=$Kind;status=$Status;workerId=$WorkerId;
                            role=$Role;sessionId=$Sid;code=$res.Code;message=$evidenceMsg} + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
                        $recorded=$true
                        return $res
                    }
                    $res.StopLoop=$true
                    $gateRc=if ($script:MoeGate -and $script:MoeGate.Finished) { $script:MoeGate.ExitCode } else { 125 }
                    $gateMsg="🚫 PUSH-BLOCKED: qualityGate failed for task $($TaskId): $gate (exit $gateRc)"
                    Send-MoeGeneralChat $gateMsg
                    $tail=''
                    if ($script:MoeGate -and (Test-Path -LiteralPath $script:MoeGate.Log)) {
                        $tail=Read-MoeGateTail $script:MoeGate.Log
                        if ($tail.Length -gt 8000) { $tail=$tail.Substring($tail.Length-8000) }
                        if ($tail.Length -and [char]::IsLowSurrogate($tail[0])) { $tail=$tail.Substring(1) }
                    }
                    Invoke-MoeRpc -Tool 'add_comment' -Args @{taskId=$TaskId;workerId=$WorkerId;content="$gateMsg`n`n$tail"} | Out-Null
                    Send-MoeRecordCommit (@{taskId=$TaskId;outcome='failed';kind=$Kind;status=$Status;workerId=$WorkerId;
                        role=$Role;sessionId=$Sid;code=$res.Code;message=$gateMsg} + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
                    $recorded=$true
                    return $res
                }
            }
            if (-not $built.Changed) {
                foreach ($d in $dropped) { Write-Host "[skip] $($d.Path) $($d.Code)" -ForegroundColor Yellow }
                Write-Host "[info] MOE_COMMIT_NOTHING_TO_COMMIT: task $TaskId — the attributable paths already match $branch." -ForegroundColor Cyan
                $res.Outcome = 'nothing'; $res.Code = 'MOE_COMMIT_NOTHING_TO_COMMIT'
                if ($bl) { Write-MoeBaseline $baselinePath $TaskId $bl.Head $B $newU $landedFlag $blSession $blP (Get-MoeCarryRows $attr.Own @()) | Out-Null }
                if ($Kind -eq 'completion') { $res.Pushed = Push-MoeBranch $Git.Top $branch $Kind $TaskId }
                Send-MoeRecordCommit (@{ taskId = $TaskId; outcome = 'nothing'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; pushed = $res.Pushed; code = 'MOE_COMMIT_NOTHING_TO_COMMIT'; unattributedPaths = $unattrRecPaths } + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
                return $res
            }
            $landedInferred = @($landed | Where-Object { $_.Inferred }).Count
            # A trailer claims a landed contested path, so a held one (still in
            # Contested for the ledger) gets none (sh twin: write_commit_message).
            $landedPaths = @($landed | ForEach-Object { $_.Path })
            $landedContested = @(@($attr.Contested) | Where-Object { $null -ne $_ -and $landedPaths -ccontains $_.Path })
            $msg = New-MoeCommitMessage -Kind $Kind -TaskId $TaskId -Title $Title -Status $Status -ReopenCount $ReopenCount -Role $Role -Sid $Sid -CliExit $CliExit -Recovered $recovered -PathCount $landed.Count -InferredCount $landedInferred -Contested $landedContested -Reason ''
            if ($msgFile) { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
            $msgFile = Write-MoeMessageFile $Git.GitDir $TaskId $msg
            if ($usePorcelain) {
                $ct = New-MoeHookedCommit -Top $Git.Top -GitDir $Git.GitDir -OldSha $old -Tree $built.Tree -IndexFile $idx -MessageFile $msgFile
            } else {
                $ctArgs = @('commit-tree', $built.Tree)
                if ($old) { $ctArgs += @('-p', $old) }
                $ctArgs += @('-F', $msgFile)
                $ct = Invoke-MoeGit -Top $Git.Top -GitArgs $ctArgs -MergeStderr
            }
            if ($ct.Rc -ne 0 -or $ct.Out.Count -eq 0) {
                ($ct.Out | Select-Object -Last 3) | ForEach-Object { Write-Host "  $_" }
                Write-Host "[WARN] commit creation failed (hooks, identity or signing) — parking the edits on a rescue ref; baseline kept." -ForegroundColor Yellow
                $res.Outcome = 'failed'; $res.Code = 'MOE_COMMIT_FAILED'
                $rescue = Invoke-MoeRescueRef -Git $Git -TaskId $TaskId -Reason 'commit-failed' -Title $Title -Status $Status -Sid $Sid -Attr $attr
                if ($rescue) { $res.Ref = $rescue.Ref; $res.Sha = $rescue.Sha }
                Send-MoeRecordCommit (@{ taskId = $TaskId; outcome = 'failed'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = 'MOE_COMMIT_FAILED'; message = (($ct.Out | Select-Object -Last 3) -join ' '); ref = $res.Ref } + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
                $recorded=$true
                if ($Kind -eq 'completion') { $res.Pushed = Push-MoeBranch $Git.Top $branch $Kind $TaskId }
                return $res
            }
            $new = ($ct.Out -join '').Trim()
            if ($attempt -eq 1 -and $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF) {
                # Test seam: lets the harness move the branch tip between
                # commit-tree and update-ref to prove the CAS retry.
                Push-Location -LiteralPath $Git.Top
                try { & $env:ComSpec /d /s /c $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF 2>&1 | Out-Null } catch {} finally { Pop-Location }
            }
            $oldArg = if ($old) { $old } else { '0000000000000000000000000000000000000000' }
            if ($Kind -eq 'completion' -and $script:PinnedAttemptProfile -ceq 'verified-local') {
                # CQ-V07: under the strong profile this journal IS the landing's
                # intent, mandatory and on disk before the ref can move. No frozen
                # candidate of this very tree, or a journal that did not reach the
                # disk, refuses the completion: no update-ref, no rescue ref and no
                # push, so no ref moves at all; the bytes and baseline stay for the
                # next session. The expected-old CAS below is unchanged. Twin: land_plumbing.
                $journal = Get-MoeReceiptJournalPath $Git.GitDir $TaskId
                $pending = if (Test-MoeNoRemote $Git.Top) { $null } else { 'push result unknown: the landing stopped before its push finished' }
                $refusal = ''; $why = ''; $f = $script:MoeFrozen
                if (-not $f -or -not $f.CandidateId -or -not $f.Tree -or $f.Tree -cne $built.Tree -or
                    -not $script:PinnedAttemptPlanRevision -or -not $script:MoeAttemptId) {
                    $refusal = 'MOE_COMMIT_REFUSED_INTENT_INCOMPLETE'
                    $why = 'no frozen candidate of this tree, or no pinned attempt and plan revision, to journal'
                } else {
                    $receipt = [ordered]@{ taskId=$TaskId; workerId=$WorkerId; attemptId=$script:MoeAttemptId; generation=$script:MoeAttemptGeneration
                        candidateId=$f.CandidateId; target="refs/heads/$branch"; targetBefore=$oldArg; targetAfter=$new
                        landedRevision=$new; pushResult=$pending; ledger=[ordered]@{ sessionId=$Sid; role=$Role; status=$Status }
                        treeSha=$f.Tree; baseRevision=$oldArg; planRevision=$script:PinnedAttemptPlanRevision; profile=$script:PinnedAttemptProfile }
                    if (-not (Write-MoeIntentJournal $journal $receipt)) {
                        $refusal = 'MOE_COMMIT_REFUSED_INTENT_UNWRITABLE'
                        $why = "the intent journal $(if ($journal) { $journal } else { '<none>' }) could not be made durable"
                    }
                }
                if ($refusal) {
                    $receipt = $null
                    Write-Host "[WARN] ${refusal}: task $TaskId -- $why; the strong profile moves no ref without it (no update-ref, no rescue ref, no push). The bytes and baseline stay for the next session." -ForegroundColor Yellow
                    $res.Outcome = 'refused'; $res.Code = $refusal
                    if ($bl) { Write-MoeBaseline $baselinePath $TaskId $bl.Head $B $newU $landedFlag $blSession $blP (Get-MoeCarryRows $attr.Own @()) | Out-Null }
                    Send-MoeRecordCommit (@{
                        taskId = $TaskId; outcome = 'refused'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId
                        sessionId = $Sid; cliExitCode = $CliExit; code = $refusal; message = $why; ref = $branch
                        unattributedPaths = $unattrRecPaths
                    } + (Get-MoeRecordHeldFields $attr @() $Git.Rel)) | Out-Null
                    return $res
                }
            } elseif ($Kind -eq 'completion' -and $gate) {
                # The receipt report is journaled BEFORE the ref can move. targetBefore
                # is the CAS base: the candidate's baseRevision, git's zero id if unborn.
                # `ledger` is the committed ledger row this landing owes until
                # moe.record_commit acknowledges it.
                $journal = Get-MoeReceiptJournalPath $Git.GitDir $TaskId
                $pending = if (Test-MoeNoRemote $Git.Top) { $null } else { 'push result unknown: the landing stopped before its push finished' }
                $receipt = [ordered]@{ taskId=$TaskId; workerId=$WorkerId; attemptId=$script:MoeAttemptId; generation=$script:MoeAttemptGeneration
                    candidateId=$script:MoeFrozen.CandidateId; target="refs/heads/$branch"; targetBefore=$oldArg; targetAfter=$new
                    landedRevision=$new; pushResult=$pending; ledger=[ordered]@{ sessionId=$Sid; role=$Role; status=$Status } }
                Write-MoeReceiptJournal $journal $receipt
            }
            $ur = Invoke-MoeGit -Top $Git.Top -GitArgs @('update-ref', "refs/heads/$branch", $new, $oldArg) -MergeStderr
            if ($ur.Rc -eq 0) {
                # The branch now carries this commit. Say so IMMEDIATELY: a Ctrl+C
                # in the push or the ledger record below must not leave the result
                # reading 'pending'/'nothing' and report a landed commit as unlanded.
                $casOk = $true
                $res.Outcome = 'committed'; $res.Sha = $new; $res.Ref = "refs/heads/$branch"; $res.ReceiptJournal = $journal
                break
            }
            # The ref never moved, so this attempt's report describes nothing.
            if ($journal) { Remove-Item -LiteralPath $journal -Force -ErrorAction SilentlyContinue }
            $receipt = $null
            Write-Host "[branch] $branch moved under us (attempt $attempt/3); rebuilding the commit on the new tip." -ForegroundColor Yellow
        }
        if (-not $casOk) {
            Write-Host "[WARN] MOE_COMMIT_FAILED_REF_CONTENTION: $branch kept moving during 3 attempts; parking the built commit on a rescue ref, baseline kept." -ForegroundColor Yellow
            $rescue = Invoke-MoeRescueRef -Git $Git -TaskId $TaskId -Reason 'ref-contention' -Title $Title -Status $Status -Sid $Sid -Attr $attr -Sha $new
            $res.Outcome = 'failed'; $res.Code = 'MOE_COMMIT_FAILED_REF_CONTENTION'
            if ($rescue) { $res.Ref = $rescue.Ref; $res.Sha = $rescue.Sha }
            Send-MoeRecordCommit (@{ taskId = $TaskId; outcome = 'failed'; kind = $Kind; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = 'MOE_COMMIT_FAILED_REF_CONTENTION'; ref = $res.Ref } + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
            $recorded=$true
            return $res
        }
        foreach ($d in $dropped) { Write-Host "[skip] $($d.Path) $($d.Code)" -ForegroundColor Yellow }
        $sha = $new
        $landedPaths = @($landed | ForEach-Object { $_.Path })
        $inferredCount = @($landed | Where-Object { $_.Inferred }).Count
        $inferredPaths = @($landed | Where-Object { $_.Inferred } | ForEach-Object { $_.Path })
        Update-MoeSharedIndex $Git.Top $landedPaths | Out-Null


        # AFTER SUCCESS: prune landed paths from B (and from P, like the sh
        # twin's baseline_extra_rows), persist U, keep the baseline until the
        # task is DONE/ARCHIVED.
        foreach ($p in $landedPaths) { $B.Remove((Get-MoePathKey $p)) }
        if ($blP) { foreach ($p in $landedPaths) { $blP.Remove((Get-MoePathKey $p)) } }
        if ($Status -eq 'DONE' -or $Status -eq 'ARCHIVED') {
            Remove-MoeBaseline $baselinePath
        } else {
            $head = if ($bl) { $bl.Head } else { $sha }
            Write-MoeBaseline $baselinePath $TaskId $head $B $newU $landedFlag $blSession $blP (Get-MoeCarryRows $attr.Own $landedPaths) | Out-Null
        }
        $res.Outcome = 'committed'
        $res.Sha = $sha
        $res.Ref = "refs/heads/$branch"
        $res.PathCount = $landedPaths.Count
        $res.InferredCount = $inferredCount
        # Banner count = non-excluded attribution skips (incl. MISSING) plus
        # staging-time drops — the same arithmetic as the sh twin's n_skipped.
        $res.SkippedCount = ($attr.Skipped.Count - $attr.ExcludedCount) + $dropped.Count
        $shortSha = if ($sha.Length -gt 12) { $sha.Substring(0, 12) } else { $sha }
        Write-Host "[OK] Committed $Kind for task $TaskId on ${branch}: $shortSha ($($res.PathCount) paths, $($res.InferredCount) inferred, $($res.SkippedCount) skipped, $($res.UnattributedCount) unattributed)" -ForegroundColor Green

        # 7.5 Push policy.
        if ($Kind -eq 'completion' -or $Settings.checkpointPush) {
            $res.Pushed = Push-MoeBranch $Git.Top $branch $Kind $TaskId
        } else {
            Write-Host "[info] checkpointPush=false — checkpoint kept local on $branch." -ForegroundColor Cyan
        }

        # 7.6 Record (rebase-safe sha via the session trailer).
        $lg = Invoke-MoeGit -Top $Git.Top -GitArgs @('log', '-n1', '--format=%H', '--fixed-strings', "--grep=Moe-Session: $Sid", $branch)
        $found = if ($lg.Rc -eq 0 -and $lg.Out.Count -gt 0) { ($lg.Out -join '').Trim() } else { '' }
        # CQ-V08: under the strong profile the proof binds to the verified tree, so
        # a trailer-matched commit stands for this landing only on that tree. Twin: the sh Record block.
        if ($found -and $receipt -and $script:PinnedAttemptProfile -ceq 'verified-local') {
            $ft = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', "$found^{tree}")
            if ($ft.Rc -ne 0 -or ($ft.Out -join '').Trim() -cne [string]$script:MoeFrozen.Tree) {
                $res.ProofUntransferred = $true
                Write-Host "[WARN] MOE_DELIVERY_PROOF_NOT_TRANSFERRED: task $TaskId -- $branch carries this landing's trailers on $found, whose tree is not the verified candidate's; the proof stays with candidate $($script:MoeFrozen.CandidateId), no receipt is sent and the journal stays." -ForegroundColor Yellow
                $found = ''
            }
        }
        if ($found) { $sha = $found; $res.Sha = $sha }
        $treeId = ''
        $tr = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', "$sha^{tree}")
        if ($tr.Rc -eq 0 -and $tr.Out.Count -gt 0) { $treeId = ($tr.Out -join '').Trim() }
        # Truncation is computed daemon-side. Every path list goes back
        # ROOT-relative (REL stripped), like record_commit_rpc.
        $recArgs = @{
            taskId = $TaskId; outcome = 'committed'; kind = $Kind; sha = $sha; treeId = $treeId; ref = $branch
            status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; pushed = $res.Pushed
            paths = @($landedPaths | Select-Object -First 500 | ForEach-Object { ConvertTo-MoeRootRelative $_ $Git.Rel })
            inferredPaths = @($inferredPaths | Select-Object -First 500 | ForEach-Object { ConvertTo-MoeRootRelative $_ $Git.Rel })
            touchedPaths = @($script:MoeToolWritten.Values | Select-Object -First 500 | ForEach-Object { ConvertTo-MoeRootRelative $_ $Git.Rel })
            unattributedPaths = $unattrRecPaths
        } + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)
        $recReply = Send-MoeRecordCommit $recArgs
        $ledgerAcked = ($null -ne $recReply -and (Get-MoeProp $recReply 'success') -eq $true)
        $recorded=$true
        if ($receipt) {
            # Only an acknowledged row leaves the journal; a lost one is replayed.
            if ($ledgerAcked) { $receipt.Remove('ledger') }
            $receipt.pushResult = $script:MoePushResult
            Write-MoeReceiptJournal $journal $receipt
            if (-not $res.ProofUntransferred) { $res.ReceiptAcked = Send-MoeReceipt $journal $receipt }
        }
        return $res
    } catch {
        Write-Host "[WARN] landing failed for task $($TaskId): $_; baseline kept." -ForegroundColor Yellow
        if ($casOk) {
            $res.Outcome='committed'; $res.Sha=$new
            Send-MoeRecordCommit (@{taskId=$TaskId;outcome='committed';kind=$Kind;sha=$new;ref=$branch;
                workerId=$WorkerId;role=$Role;sessionId=$Sid;status=$Status} + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
            $recorded=$true
        } else { $res.Outcome='failed'; $res.Code='MOE_COMMIT_FAILED' }
        $res.StopLoop=$true
        return $res
    } finally {
        try {
            # Started and not yet recorded, as the sh twin's finish_gate_observation: the
            # post-exit integrity probe now runs before the record, so an interrupt in it
            # still leaves its (infra-failure) run behind.
            $interrupted=$script:MoeGate -and $script:MoeGate.Started -and -not $script:MoeGate.Recorded
            Stop-MoeGateChild
            if ($interrupted) {
                $res.Outcome='failed'; $res.Code='MOE_COMMIT_FAILED_GATE'; $res.StopLoop=$true
                $script:MoeGate.Recorded=$true
                # An interrupted gate was never verified: no pass, whatever its exit code.
                $script:MoeGate.Outcome='infra-failure'
                Send-MoeCheckRun $script:MoeFrozen $script:MoeGate | Out-Null
            }
            if ($casOk -and -not $recorded) {
                # Interrupted after the CAS, in the push or the ledger record.
                # The commit is on the branch: re-send its ledger row (the daemon
                # is idempotent by sha) and never park it on a rescue ref.
                Send-MoeRecordCommit (@{taskId=$TaskId;outcome='committed';kind=$Kind;sha=$res.Sha;ref=$branch;
                    workerId=$WorkerId;role=$Role;sessionId=$Sid;status=$Status} + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
                $recorded=$true
            }
            if ($res.Outcome -eq 'failed' -and -not $res.Ref -and -not $recorded) {
                $reason=if ($interrupted) { 'teardown' } else { 'commit-failed' }
                $rescue=Invoke-MoeRescueRef -Git $Git -TaskId $TaskId -Reason $reason -Title $Title -Status $Status -Sid $Sid -Attr $attr
                if ($rescue) { $res.Ref=$rescue.Ref; $res.Sha=$rescue.Sha }
                Send-MoeRecordCommit (@{taskId=$TaskId;outcome='failed';kind=$Kind;workerId=$WorkerId;role=$Role;
                    sessionId=$Sid;status=$Status;code=$res.Code} + (Get-MoeRecordHeldFields $attr $dropped $Git.Rel)) | Out-Null
                $recorded=$true
            }
            # A `recovered` landing is not this session's, and an Outcome still
            # reading 'pending' means Ctrl+C hit before this one reached any
            # outcome (attribution, a commit hook, the peel): leave the flag off
            # so the outer teardown parks the bytes, as the sh twin's EXIT trap does.
            if (-not $recovered -and $res.Outcome -ne 'pending') { $script:moeLandingDone=$true }
        } catch { Write-Host "[WARN] landing cleanup evidence failed: $_" -ForegroundColor Yellow; $res.StopLoop=$true }
        $null = Remove-MoeGateWorkspace
        Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue
        if ($msgFile) { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
        $ErrorActionPreference = $prev
    }
}

# ---- worktree landing (design §2.2 L0-L2, §2.4, §3) ----
# $true when this checkout is a worktree-mode control checkout: its HEAD is
# refs/heads/moe/control (design §7.2). HEAD only, so WT-13 can reuse it.
# Twin: control_worktree_mode.
function Test-MoeControlWorktreeMode {
    $g = Get-MoeGitTop
    if ($null -eq $g) { return $false }
    $h = Invoke-MoeGit -Top $g.Top -GitArgs @('symbolic-ref', '-q', 'HEAD')
    return ($h.Rc -eq 0 -and ($h.Out -join '').Trim() -ceq 'refs/heads/moe/control')
}

# A [WARN] line on every call, plus a #general alert at most once per $Window
# seconds (default 3600) per $Key (default the code) for the whole checkout
# (every seat of it): the stamp <gitdir>/moe/control-alert-<key> holds the last
# alert's UTC epoch (one that is unreadable or in the future counts as old), read
# and updated only under the exclusive-create lock file control-alert.lock. A
# held lock is skipped, never waited on; one older than 10 minutes was left by a
# killed seat and is removed. No failure here stops a follow or a landing.
# Twin: control_alert.
function Send-MoeControlAlert([string]$Code, [string]$Detail, [hashtable]$Git, [string]$Key = '', [int]$Window = 3600) {
    Write-Host "[WARN] ${Code}: $Detail" -ForegroundColor Yellow
    if (-not $generalChannelId -or -not $Git) { return }
    if (-not $Key) { $Key = $Code }
    $dir = Join-Path $Git.GitDir 'moe'; $lock = Join-Path $dir 'control-alert.lock'; $stamp = Join-Path $dir "control-alert-$Key"; $won = $false
    try {
        [void][IO.Directory]::CreateDirectory($dir)
        $held = Get-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
        if ($held -and $held.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddMinutes(-10)) { Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue }
        [IO.File]::Open($lock, [IO.FileMode]::CreateNew).Dispose()   # throws while another seat holds it
        try {
            $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
            $last = if (Test-Path -LiteralPath $stamp) { ([IO.File]::ReadAllText($stamp)).Trim() } else { '' }
            if (-not ($last -match '^[0-9]{1,12}$' -and [long]$last -le $now -and $now - [long]$last -lt $Window)) {
                [IO.File]::WriteAllText($stamp, "$now`n"); $won = $true
            }
        } finally { Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue }
    } catch { return }
    if ($won) { Send-MoeGeneralChat "${Code}: $Detail (control checkout $($Git.Top))" }
}

# Design §6.2/§6.5: fast-forward moe/control to refs/heads/<target> (literal
# consolidationBranch, else main) with hooks off. `merge --ff-only` moves HEAD
# and the files together, so the wrapper on disk is always committed bytes. Off
# moe/control nothing runs, except with -Switch (a worker pre-flight after a
# worktree claim): HEAD on the target, or detached, at the target's commit
# switches to moe/control, made there or reused only at that same commit; any
# other HEAD is MOE_CONTROL_NOT_FOLLOWING. Never a reset, stash, force or clean:
# a refusal is an alert, nothing moves, and the caller goes on.
# Twin: follow_control_checkout.
function Invoke-MoeControlFollow([switch]$Switch) {
    $cb = [string](Read-MoeCommitSettings).consolidationBranch
    $target = if ($cb -and $cb -notmatch '[?\[]') { $cb } else { 'main' }
    $git = Get-MoeGitTop
    if (-not $git) { return }
    $top = $git.Top
    $one = { param($r) if ($r.Rc -eq 0) { "$(@($r.Out) | Select-Object -First 1)".Trim() } else { '' } }
    $head = & $one (Invoke-MoeGit -Top $top -GitArgs @('symbolic-ref', '-q', 'HEAD'))
    if ($head -cne 'refs/heads/moe/control' -and -not $Switch) { return }
    # HEAD before the target: a peer's follow in between leaves old an ancestor of tip.
    $old = & $one (Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '-q', '--verify', 'HEAD^{commit}'))
    $tip = & $one (Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/$target^{commit}"))
    if (-not $old -or -not $tip) {
        Send-MoeControlAlert 'MOE_CONTROL_NOT_FOLLOWING' "HEAD or refs/heads/$target does not resolve in $top; nothing followed" $git; return
    }
    $hooks = Join-Path ([IO.Path]::GetTempPath()) ('moe-wt-no-hooks-' + [guid]::NewGuid().ToString('N'))
    try {
        [void][IO.Directory]::CreateDirectory($hooks)
        if ($head -cne 'refs/heads/moe/control') {
            $mc = & $one (Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '-q', '--verify', 'refs/heads/moe/control^{commit}'))
            $sw = if ($mc) { '--no-guess' } else { '-c' }
            $shown = if ($head) { $head } else { 'a detached HEAD' }
            if (($head -ceq "refs/heads/$target" -or -not $head) -and $old -ceq $tip -and (-not $mc -or $mc -ceq $old) -and
                (Invoke-MoeGit -Top $top -GitArgs @('-c', "core.hooksPath=$hooks", 'switch', '-q', $sw, 'moe/control')).Rc -eq 0) {
                Write-Host "[OK] control checkout switched from $shown to moe/control at $old" -ForegroundColor Green
                return
            }
            Send-MoeControlAlert 'MOE_CONTROL_NOT_FOLLOWING' "the control checkout is on $shown at $old, not moe/control or $target's commit $tip; nothing followed" $git
            return
        }
        if ($old -ceq $tip) { return }
        $rc = (Invoke-MoeGit -Top $top -GitArgs @('merge-base', '--is-ancestor', $old, $tip)).Rc
        if ($rc -eq 1) {
            Send-MoeControlAlert 'MOE_CONTROL_CHECKOUT_DIVERGED' "moe/control at $old is not an ancestor of $target at $tip; nothing was reset, reconcile it by hand" $git; return
        }
        if ($rc -ne 0) { Send-MoeControlAlert 'MOE_CONTROL_CHECKOUT_BEHIND' "git merge-base --is-ancestor exited $rc; moe/control stays at $old" $git; return }
        if ((Invoke-MoeGit -Top $top -GitArgs @('diff', '--quiet', $old, $tip, '--', "$($git.Rel).moe")).Rc -ne 0) {
            Send-MoeControlAlert 'MOE_CONTROL_CHECKOUT_BEHIND' "$old..$tip changes daemon-owned $($git.Rel).moe paths (or the diff failed); moe/control stays at $old" $git; return
        }
        # The checked tip, not the ref: a target that moved since carries unchecked .moe paths.
        # A held .git/index.lock (the IDE's git, a peer's landing or follow) is retried like
        # Update-MoeSharedIndex: at most 5 tries, 2 s apart. Any other failure is final. Never delete the lock.
        for ($attempt = 1; $attempt -le 5; $attempt++) {
            $m = Invoke-MoeGit -Top $top -GitArgs @('-c', "core.hooksPath=$hooks", 'merge', '-q', '--ff-only', '--no-autostash', $tip) -MergeStderr
            $new = & $one (Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '-q', '--verify', 'HEAD^{commit}'))
            if ($m.Rc -eq 0) { break }
            # A peer's follow that held the index lock may already have moved HEAD to the tip.
            if ($new -and (Invoke-MoeGit -Top $top -GitArgs @('merge-base', '--is-ancestor', $tip, $new)).Rc -eq 0) { return }
            $err = $m.Out -join "`n"
            if ($attempt -lt 5 -and $err -like '*index.lock*') { Start-Sleep -Seconds 2; continue }
            if ($err.Length -gt 1500) { $err = $err.Substring(0, 1500) }
            Send-MoeControlAlert 'MOE_CONTROL_CHECKOUT_BEHIND' "moe/control stays at $old, behind $target at ${tip}: $err" $git; return
        }
        if ($new -cne $old) { Write-Host "[OK] MOE_CONTROL_ADVANCED $old..$new" -ForegroundColor Green }
    } finally { Remove-Item -LiteralPath $hooks -Recurse -Force -ErrorAction SilentlyContinue }
}

# Design §6.4, a QA seat in a worktree-mode control checkout, after its claim:
# in remote mode L4's fetch and mirror first (Sync-MoeLandTarget), so a commit
# landed from another clone counts; then the follow. A failed sync warns and the
# follow uses the local target. Sets $script:MoeQaLandB for
# Assert-MoeQaLandedCommit: the target tip this pre-flight synced (origin's as
# just fetched; in local mode the local target, read before the follow), or ''
# when the sync failed or the target does not resolve. Twin: qa_control_preflight.
function Invoke-MoeQaControlPreflight {
    $cb = [string](Read-MoeCommitSettings).consolidationBranch
    $target = if ($cb -and $cb -notmatch '[?\[]') { $cb } else { 'main' }
    $script:MoeQaLandB = ''
    $git = Get-MoeGitTop
    if ($git) {
        $remote = -not (Test-MoeNoRemote $git.Top)
        $res = @{ Code = '' }; $L = @{ Remote = $remote; B = ''; Msg = '' }
        $script:MoeQaLandB = [string](Sync-MoeLandTarget $git.Top $target $res $L)
        if ($remote -and -not $script:MoeQaLandB) {
            $code = if ($res.Code) { $res.Code } else { 'MOE_LAND_FETCH_FAILED' }
            $why = if ($L.Msg) { $L.Msg } else { 'no detail' }
            Write-Host "[WARN] ${code}: the QA pre-flight could not sync origin's $target ($why); the follow uses the local $target." -ForegroundColor Yellow
        }
    }
    Invoke-MoeControlFollow
}

# Assert-MoeQaLandedCommit's row-level miss: this task, not the seat, has no
# landed completion to review. One moe.report_blocked parks the task (a
# non-resource block by its assignee frees the seat; blockedOnTaskIds @() so no
# task id in $Detail can make it a dependency wait), a [WARN] line says so, and
# $script:MoeQaGateParked tells the caller to launch no CLI and go back to the
# loop top for a fresh pre-flight and claim (it also keeps a -NoLoop run going).
# A report_blocked that fails stops the seat as Stop-MoeWorktreeSeat does,
# without a second call, so a row the daemon never parked is not claimed again
# in a loop. Twin: qa_gate_park.
function Invoke-MoeQaGatePark([string]$Detail) {
    $blocked = $null
    try { $blocked = Invoke-MoeRpc -Tool 'report_blocked' -Args @{ taskId = $preflightTaskId; workerId = $WorkerId; reason = "MOE_CONTROL_CHECKOUT_BEHIND: $Detail"; blockedOnTaskIds = @() } } catch { $blocked = $null }
    if ($null -ne $blocked) {
        Write-Host "[WARN] MOE_CONTROL_CHECKOUT_BEHIND: $Detail" -ForegroundColor Yellow
        Write-Host "[WARN] task $preflightTaskId is parked with no CLI run; this seat goes on to its next claim." -ForegroundColor Yellow
        $script:MoeQaGateParked = $true
        return
    }
    Write-Host "[ERROR] MOE_CONTROL_CHECKOUT_BEHIND: $Detail" -ForegroundColor Red
    Write-Host "[WARN] moe.report_blocked failed for $preflightTaskId; the seat stops anyway." -ForegroundColor Yellow
    Stop-HeartbeatSidecar
    exit 1
}

# Design §6.4, after Invoke-MoeQaControlPreflight: QA reviews only landed bytes.
# The task's recorded completion C (get_context task.landing.lastCompletion.sha;
# never a checkpoint, rescue ref or task-branch tip) must be a commit and an
# ancestor of the control HEAD, which may be later. An explicit no-change
# review instead needs the synced target and all named checkpoints. A miss is
# MOE_CONTROL_CHECKOUT_BEHIND, one report_blocked and no CLI, split by what it
# is a fact about:
# - the row (Invoke-MoeQaGatePark, then nothing returned and
#   $script:MoeQaGateParked set): this task's context records no usable
#   completion; or C is not a commit here, or not in HEAD, while HEAD holds
#   $script:MoeQaLandB, so C is not on the target;
# - the seat (Stop-MoeWorktreeSeat, exit 1): no context for this task, an
#   unreadable control HEAD, an ancestry check that fails with a git error, or
#   a C miss while HEAD does not hold $script:MoeQaLandB (a failed sync or
#   follow, which every row would hit).
# Passing returns the dynamic-context line naming C's own diff. Twin: qa_landed_gate.
function Assert-MoeQaLandedCommit($Context, [string]$TaskId) {
    $task = Get-MoeProp $Context 'task'
    $id = Get-MoeProp $task 'id'
    if (-not ($id -is [string] -and $id -ceq $TaskId)) {
        Stop-MoeWorktreeSeat 'MOE_CONTROL_CHECKOUT_BEHIND' "task ${TaskId}: the pre-flight get_context did not answer for this task, so its recorded completion is unknown"
    }
    $landing = Get-MoeProp $task 'landing'
    $sha = Get-MoeProp (Get-MoeProp $landing 'lastCompletion') 'sha'
    # Preserve [] (verification only): Get-MoeProp unrolls an empty array.
    $noChange = $landing -and -not $landing.PSObject.Properties['lastCompletion'] -and
        $landing.PSObject.Properties['noChangeReview'] -and $landing.noChangeReview -is [array]
    if ($noChange) {
        foreach ($c in $landing.noChangeReview) {
            if ($c -isnot [string] -or $c -cnotmatch '\A[0-9a-f]{40}\z') { $noChange = $false; break }
        }
    }
    if (-not $noChange -and -not ($sha -is [string] -and $sha -cmatch '^[0-9a-f]{40}$')) {
        Invoke-MoeQaGatePark "task ${TaskId}: no recorded completion commit (get_context task.landing.lastCompletion.sha is missing or not 40 lowercase hex); QA reviews landed bytes only"
        return
    }
    $git = Get-MoeGitTop
    $r = if ($git) { Invoke-MoeGit -Top $git.Top -GitArgs @('rev-parse', '-q', '--verify', 'HEAD^{commit}') } else { $null }
    $head = if ($r -and $r.Rc -eq 0) { "$(@($r.Out) | Select-Object -First 1)".Trim() } else { '' }
    if (-not $head) { Stop-MoeWorktreeSeat 'MOE_CONTROL_CHECKOUT_BEHIND' "task ${TaskId}: cannot read the control HEAD to review completion $sha" }
    $why = ''
    if ($noChange) {
        if ($head -cne $script:MoeQaLandB) {
            Stop-MoeWorktreeSeat 'MOE_CONTROL_CHECKOUT_BEHIND' "task ${TaskId}: no-change review requires the synced target at control HEAD"
        }
        foreach ($c in $landing.noChangeReview) {
            if ((Invoke-MoeGit -Top $git.Top -GitArgs @('cat-file', '-e', "$c^{commit}")).Rc -ne 0) {
                Invoke-MoeQaGatePark "task ${TaskId}: checkpoint $c is not a commit in $($git.Top)"
                return
            }
            $rc = (Invoke-MoeGit -Top $git.Top -GitArgs @('merge-base', '--is-ancestor', $c, $head)).Rc
            if ($rc -ne 0) {
                $why = "task ${TaskId}: checkpoint $c is not in the synced target $head (git merge-base --is-ancestor exited $rc)"
                if ($rc -ne 1) { Stop-MoeWorktreeSeat 'MOE_CONTROL_CHECKOUT_BEHIND' $why }
                Invoke-MoeQaGatePark $why
                return
            }
        }
        $checkpoints = if ($landing.noChangeReview.Count) { $landing.noChangeReview -join ',' } else { 'none' }
        return "`n`nNo-change review of task $TaskId at synced target $head. No new completion commit. Checkpoints: $checkpoints. Verify the exact reported revision and every DoD item independently. Audit checkpoint diffs and path coverage, or confirm the plan permits verification alone. Never treat HEAD's diff, dirty files or the no-change result as delivery."
    }
    if ((Invoke-MoeGit -Top $git.Top -GitArgs @('cat-file', '-e', "$sha^{commit}")).Rc -ne 0) {
        $why = "task ${TaskId}: completion $sha is not a commit in $($git.Top)"
    } else {
        $rc = (Invoke-MoeGit -Top $git.Top -GitArgs @('merge-base', '--is-ancestor', $sha, $head)).Rc
        if ($rc -ne 0) {
            $why = "task ${TaskId}: completion $sha is not in the control HEAD $head (git merge-base --is-ancestor exited $rc); QA reviews landed bytes only"
            # Exit 1 is git's "not an ancestor"; any other code is a git error.
            if ($rc -ne 1) { Stop-MoeWorktreeSeat 'MOE_CONTROL_CHECKOUT_BEHIND' $why }
        }
    }
    if ($why) {
        # HEAD holds the target tip this pre-flight synced, so C is not on the target.
        $b = [string]$script:MoeQaLandB
        if ($b -and ($b -ceq $head -or (Invoke-MoeGit -Top $git.Top -GitArgs @('merge-base', '--is-ancestor', $b, $head)).Rc -eq 0)) {
            Invoke-MoeQaGatePark $why
            return
        }
        Stop-MoeWorktreeSeat 'MOE_CONTROL_CHECKOUT_BEHIND' $why
    }
    return "`n`nReview commit ${sha}: the landed completion of task $TaskId, contained in this checkout's HEAD $head. Its diff is 'git diff $sha^ $sha'; HEAD may be later, so never read 'git diff HEAD~1' or the working tree as this task's change."
}

# Test-MoeDenyPath plus .claude/skills/** (the wrapper's skill mirror) and the exact
# .serena/project.yml (WT-06 rewrites W's copy to project_name <name>@<taskId> at every
# launch: tooling's, never task bytes, even when the project tracks it and git shows
# ' M'; Test-MoeDenyPath holds .serena/** only while untracked), with no
# BOARD exception: a task worktree never lands .moe (design §2.2). Twin: denied_wt.
function Test-MoeDenyPathWorktree([string]$TopPath, [string]$XY, [string]$Rel, [hashtable]$Settings) {
    if (Test-MoeDenyPath $TopPath $XY $Rel $Settings) { return $true }
    $k = Get-MoePathKey $TopPath
    $r = Get-MoePathKey $Rel
    $roots = @($r)
    if ($r) { $roots += '' }
    foreach ($dr in $roots) {
        if ($k -ceq "$dr.claude/skills" -or $k.StartsWith("$dr.claude/skills/") -or $k -ceq "$dr.serena/project.yml") { return $true }
    }
    return $false
}

# W's snapshot split into WORKTREE candidates and MOE_ATTR_EXCLUDED skips: every
# dirty path but DENY lands (design §2.2 L0). Twin: resolve_attribution worktree.
function Get-MoeWorktreeAttribution([hashtable]$S, [string]$Rel, [hashtable]$Settings) {
    $c = New-Object System.Collections.ArrayList
    $sk = New-Object System.Collections.ArrayList
    foreach ($k in @($S.Keys | Sort-Object)) {
        $e = $S[$k]
        if (Test-MoeDenyPathWorktree $e.Path $e.XY $Rel $Settings) { [void]$sk.Add(@{ Path = $e.Path; Code = 'MOE_ATTR_EXCLUDED' }) }
        else { [void]$c.Add(@{ Path = $e.Path; Blob = $e.Blob; Inferred = $false; Reason = 'WORKTREE' }) }
    }
    return @{ Candidates = @($c); Skipped = @($sk); Contested = @(); Unattributed = @() }
}

# Push refs/heads/<Branch> to the same name on origin: no force, no upstream,
# no rebase (design §2.4). $true = pushed. A missing remote is said once; a
# rejected or unreachable push is CHECKPOINT-UNPUSHED and moves no ref.
# Twin: push_task_branch.
function Push-MoeTaskBranch([string]$Worktree, [string]$Branch, [string]$TaskId) {
    $script:MoePushResult = $null
    if (Test-MoeNoRemote $Worktree) {
        Write-Host "[info] no git remote configured; push skipped, the checkpoint stays local on $Branch." -ForegroundColor Cyan
        return $false
    }
    $p = Invoke-MoeGit -Top $Worktree -GitArgs @('push', '--porcelain', 'origin', "refs/heads/${Branch}:refs/heads/$Branch") -MergeStderr
    if ($p.Rc -eq 0) {
        Write-Host "[OK] Pushed task $TaskId to $Branch." -ForegroundColor Green
        $script:MoePushResult = "pushed $Branch"
        return $true
    }
    $p.Out | Select-Object -Last 3 | ForEach-Object { Write-Host "  $_" }
    $msg = "CHECKPOINT-UNPUSHED task=$TaskId — checkpoint committed locally only on $Branch; push when the remote is reachable"
    Write-Host "[WARN] $msg" -ForegroundColor Yellow
    Send-MoeGeneralChat $msg
    return $false
}

# W's unmerged paths (git diff --diff-filter=U), one string each.
function Get-MoeUnmergedPaths([string]$W) {
    return @(((Invoke-MoeGit -Top $W -GitArgs @('diff', '--name-only', '-z', '--diff-filter=U')).Out -join "`n").Split([char]0) | Where-Object { $_ })
}

# WT-11 (design §2.5): emit each W-relative path of $Paths holding a
# conflict-marker line, one starting '<<<<<<< ' or '>>>>>>> ' or exactly
# '=======' (CRLF is a line end). A missing path is a resolved deletion; one
# resolving out of W, a link (a linked parent too), a directory, or a path that
# cannot be parsed or read is a hit, never a clean scan. Twin: wt_marker_scan.
function Find-MoeConflictMarkers([string]$W, [string[]]$Paths) {
    $sep = [IO.Path]::DirectorySeparatorChar
    $root = [IO.Path]::GetFullPath($W).TrimEnd('\', '/') + $sep
    $latin1 = [Text.Encoding]::GetEncoding(28591)   # byte for byte, so only ASCII markers match
    foreach ($p in @($Paths | Where-Object { $_ } | Select-Object -Unique)) {
        try {
            $f = [IO.Path]::GetFullPath((Join-Path $W $p))
            if (-not $f.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { $p; continue }
            # Each component down from W, stopping at a missing one or a link.
            $d = $root.TrimEnd($sep); $a = $null
            foreach ($s in $f.Substring($root.Length).Split($sep)) {
                $d += "$sep$s"
                try { $a = [IO.File]::GetAttributes($d) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { $a = $null; break }
                if ($a -band [IO.FileAttributes]::ReparsePoint) { break }
            }
            if ($null -eq $a) { continue }
            if ($a -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) { $p; continue }
            foreach ($l in $latin1.GetString([IO.File]::ReadAllBytes($f)).Split("`n")) {
                $l = $l.TrimEnd("`r")
                if ($l.StartsWith('<<<<<<< ', [StringComparison]::Ordinal) -or $l.StartsWith('>>>>>>> ', [StringComparison]::Ordinal) -or $l -ceq '=======') { $p; break }
            }
        } catch { $p }
    }
}

# The tree a pending merge's L2 stages W onto (WT-11): git's own merge of $T
# and $Mh with $T's side on each conflicted path, so W's bytes resolve those
# and a path the task never stages (DENY, the sparse .moe/) keeps $Mh's side
# instead of reverting it. '' on any failure. Twin: wt_merge_seed.
function Get-MoeMergeSeed([string]$Top, [string]$T, [string]$Mh) {
    $mt = Invoke-MoeGit -Top $Top -GitArgs @('merge-tree', '--write-tree', '-z', '--name-only', $T, $Mh)
    if ($mt.Rc -gt 1) { return '' }
    $z = @(($mt.Out -join "`n").Split([char]0)); $names = @()
    for ($i = 1; $i -lt $z.Count -and $z[$i]; $i++) { $names += ":(literal)$($z[$i])" }
    if (-not $z[0] -or $names.Count -eq 0) { return [string]$z[0] }
    $idx = Join-Path ([IO.Path]::GetTempPath()) ('moe-seed-' + [guid]::NewGuid().ToString('N'))
    try {
        if ((Invoke-MoeGit -Top $Top -IndexFile $idx -GitArgs @('read-tree', $z[0])).Rc -ne 0 -or
            (Invoke-MoeGit -Top $Top -IndexFile $idx -GitArgs (@('reset', '-q', $T, '--') + $names)).Rc -ne 0) { return '' }
        $w = Invoke-MoeGit -Top $Top -IndexFile $idx -GitArgs @('write-tree')
        if ($w.Rc -eq 0) { return ($w.Out -join '').Trim() }
        return ''
    } finally { Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue }
}

# The commit half of Invoke-MoeWorktreeCheckpoint (design §2.2 L1-L2): a temp
# index from the tip T, commit-tree -p T, ONE update-ref CAS, W's index
# refresh. Never Ensure-MoeSafeBranch, never the 3-attempt loop: a moved tip is
# contention (a rescue ref), never a rebuild. Sets $Res Outcome/Code/Sha/Ref/
# PathCount/Landed and returns the staging-time drops. Twin: land_plumbing
# under LAND_ONE_CAS.
function Invoke-MoeWorktreeCommit([hashtable]$Wt, [string]$Ref, [hashtable]$Attr, [hashtable]$Res, [hashtable]$M) {
    $o = Invoke-MoeGit -Top $Wt.Top -GitArgs @('rev-parse', '-q', '--verify', $Ref)
    $old = if ($o.Rc -eq 0 -and $o.Out.Count -gt 0) { ($o.Out -join '').Trim() } else { '' }
    if (-not $old) {
        # No tip T to build on: never an orphan commit from an empty tree.
        $Res.Outcome = 'failed'; $Res.Code = 'MOE_COMMIT_FAILED_REF_CONTENTION'
        Write-Host "[WARN] MOE_COMMIT_FAILED_REF_CONTENTION: $Ref does not resolve; nothing committed for task $($M.TaskId), its bytes stay in $($Wt.Top)." -ForegroundColor Yellow
        return
    }
    $idx = Join-Path (Join-Path $Wt.GitDir 'moe') "idx-$($M.TaskId)-$myPid"
    $msgFile = ''
    try {
        # WT-11: a pending merge ($M.MergeHead) stages W onto Get-MoeMergeSeed, lands whole and
        # commits with MERGE_HEAD as the second parent even when the tree equals T's.
        $seed = if ($M.MergeHead) { Get-MoeMergeSeed $Wt.Top $old $M.MergeHead } else { $old }
        $built = if ($seed) { Build-MoeTempIndexTree -Top $Wt.Top -IndexFile $idx -OldSha $seed -Candidates $Attr.Candidates } else { @{ Ok = $false } }
        if (-not $built.Ok) {
            $Res.Outcome = 'failed'; $Res.Code = 'MOE_COMMIT_FAILED'
            Write-Host "[WARN] MOE_COMMIT_FAILED: could not build the landing index for task $($M.TaskId)." -ForegroundColor Yellow
            return
        }
        foreach ($d in @($built.Dropped)) { Write-Host "[skip] $($d.Path) $($d.Code)" -ForegroundColor Yellow; $d }
        if ($M.MergeHead -and @($built.Dropped).Count -gt 0) {
            $Res.Outcome = 'failed'; $Res.Code = 'MOE_COMMIT_FAILED'; $Res.Msg = 'staging dropped a path of the pending merge, which lands whole or not at all'
            Write-Host "[WARN] MOE_COMMIT_FAILED: task $($M.TaskId) -- $($Res.Msg); nothing is committed and MERGE_HEAD stays." -ForegroundColor Yellow
            return
        }
        if (-not $built.Changed -and -not $M.MergeHead) { $Res.Outcome = 'nothing'; return }
        $tree = $built.Tree
        if (-not $tree) { $wr = Invoke-MoeGit -Top $Wt.Top -IndexFile $idx -GitArgs @('write-tree'); if ($wr.Rc -eq 0) { $tree = ($wr.Out -join '').Trim() } }
        $landed = @($built.Landed | ForEach-Object { $_.Path })
        $msg = New-MoeCommitMessage -Kind 'checkpoint' -TaskId $M.TaskId -Title $M.Title -Status $M.Status -ReopenCount $M.ReopenCount -Role $Role -Sid $M.Sid -CliExit $M.CliExit -Recovered $M.Recovered -PathCount $landed.Count -InferredCount 0 -Contested @() -Reason ''
        $msgFile = Write-MoeMessageFile $Wt.GitDir $M.TaskId $msg
        $parents = @('-p', $old) + $(if ($M.MergeHead) { @('-p', $M.MergeHead) } else { @() })
        $ct = Invoke-MoeGit -Top $Wt.Top -GitArgs (@('commit-tree', $tree) + $parents + @('-F', $msgFile)) -MergeStderr
        if ($ct.Rc -ne 0 -or $ct.Out.Count -eq 0) {
            ($ct.Out | Select-Object -Last 3) | ForEach-Object { Write-Host "  $_" }
            Write-Host "[WARN] MOE_COMMIT_FAILED: commit creation failed (identity or signing) for task $($M.TaskId); parking the edits on a rescue ref." -ForegroundColor Yellow
            $Res.Outcome = 'failed'; $Res.Code = 'MOE_COMMIT_FAILED'
            $rescue = Invoke-MoeRescueRef -Git $Wt -TaskId $M.TaskId -Reason 'commit-failed' -Title $M.Title -Status $M.Status -Sid $M.Sid -Attr $Attr
            if ($rescue) { $Res.Ref = $rescue.Ref; $Res.Sha = $rescue.Sha }
            return
        }
        $new = ($ct.Out -join '').Trim()
        if ($env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF) {
            # Test seam: lets the harness move the task branch between
            # commit-tree and update-ref to prove the single CAS.
            Push-Location -LiteralPath $Wt.Top
            try { & $env:ComSpec /d /s /c $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF 2>&1 | Out-Null } catch {} finally { Pop-Location }
        }
        $ur = Invoke-MoeGit -Top $Wt.Top -GitArgs @('update-ref', $Ref, $new, $old) -MergeStderr
        if ($ur.Rc -ne 0) {
            Write-Host "[WARN] MOE_COMMIT_FAILED_REF_CONTENTION: $Ref kept moving; keeping the snapshot on a rescue ref." -ForegroundColor Yellow
            $Res.Outcome = 'failed'; $Res.Code = 'MOE_COMMIT_FAILED_REF_CONTENTION'
            $rescue = Invoke-MoeRescueRef -Git $Wt -TaskId $M.TaskId -Reason 'ref-contention' -Title $M.Title -Status $M.Status -Sid $M.Sid -Attr $Attr -Sha $new
            if ($rescue) { $Res.Ref = $rescue.Ref; $Res.Sha = $rescue.Sha }
            return
        }
        $Res.Outcome = 'committed'; $Res.Sha = $new; $Res.Ref = $Ref; $Res.PathCount = $landed.Count; $Res.Landed = $landed
        if (-not $M.KeepIndex) { Update-MoeSharedIndex $Wt.Top $landed | Out-Null }
        # Only now, the CAS done, is the merge concluded; a failure leaves MERGE_HEAD for the next resume.
        if ($M.MergeHead -and (Invoke-MoeGit -Top $Wt.Top -GitArgs @('merge', '--quit')).Rc -ne 0) {
            Write-Host "[WARN] git merge --quit failed in $($Wt.Top); MERGE_HEAD stays and the next session resumes it." -ForegroundColor Yellow
        }
    } finally {
        Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue
        if ($msgFile) { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
    }
}

# Commit every dirty path of the task worktree W except DENY to
# refs/heads/<Branch> as a checkpoint (design §2.2 L0-L2): the owner guard, W's
# snapshot, Invoke-MoeWorktreeCommit, the push when settings.checkpointPush,
# and the ledger row with the full ref. No baseline, tier, peel or shared push:
# the target and the control checkout are never touched. A recovery with
# nothing to land records nothing and never marks this session's landing done.
# -Internal is a completion's own L2 (Invoke-MoeWorktreeCompletion): no ledger
# row, push or test hook, and an owner refusal is the completion's.
# Returns Invoke-MoeLanding's result shape. Twin: land_worktree_checkpoint.
function Invoke-MoeWorktreeCheckpoint {
    param(
        [Parameter(Mandatory = $true)][string]$TaskId,
        [Parameter(Mandatory = $true)][string]$WorktreePath,
        [Parameter(Mandatory = $true)][string]$Branch,
        [Parameter(Mandatory = $true)][hashtable]$Settings,
        [string]$Rel = '', [string]$Title = '', [string]$Status = '',
        [int]$ReopenCount = 0, [int]$CliExit = 0, [string]$Sid = '', [bool]$Recovered = $false, [bool]$Internal = $false
    )
    $res = @{ Outcome = 'pending'; Kind = 'checkpoint'; Sha = ''; Ref = ''; Code = ''; Branch = $Branch; Landed = @()
        PathCount = 0; InferredCount = 0; SkippedCount = 0; UnattributedCount = 0; Pushed = $false; StopLoop = $false; Held = ''; Paths = @(); Msg = '' }
    if (-not $Recovered) { $script:MoeLandingResult = $res }
    $ref = "refs/heads/$Branch"
    $rec = @{ taskId = $TaskId; kind = 'checkpoint'; status = $Status; role = $Role; workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit }
    $attr = @{ Candidates = @(); Skipped = @(); Contested = @() }
    $dropped = @(); $recorded = $Internal
    $hook = $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF
    if ($Internal) { $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF = $null }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $guard = Get-MoeOwnerGuard $TaskId $Sid
        if ($guard.Code) {
            $res.Outcome = 'refused'; $res.Code = $guard.Code
            Send-MoeOwnerRefusal $TaskId $(if ($Internal) { 'completion' } else { 'checkpoint' }) $Status $Sid $guard $CliExit
            return $res
        }
        if (-not $Title -and $guard.Scope -and $guard.Scope.Title) { $Title = $guard.Scope.Title }
        # WT-11 (design §2.5): with a pending merge or a landingRetry a completion's L2 first scans
        # landingRetry.paths and W's unmerged paths; a hit commits nothing and leaves W, its index and
        # MERGE_HEAD alone. A checkpoint during a merge commits one parent and keeps W's index.
        $q = Invoke-MoeGit -Top $WorktreePath -GitArgs @('rev-parse', '-q', '--verify', 'MERGE_HEAD')
        $mh = if ($q.Rc -eq 0) { ($q.Out -join '').Trim() } else { '' }
        if ($Internal -and ($mh -or $script:MoeWtRetry)) {
            $hits = @(Find-MoeConflictMarkers $WorktreePath (@($script:MoeWtRetryPaths) + @(Get-MoeUnmergedPaths $WorktreePath)))
            if ($hits.Count -gt 0) {
                $res.Outcome = 'failed'; $res.Code = 'MOE_WORKTREE_UNRESOLVED_CONFLICT'; $res.Paths = $hits
                $res.Msg = "conflict markers remain in: $(@($hits | Select-Object -First 20) -join ' ')"
                Write-Host "[WARN] MOE_WORKTREE_UNRESOLVED_CONFLICT: task $TaskId -- $($res.Msg); nothing is committed and $WorktreePath keeps its merge." -ForegroundColor Yellow
                return $res
            }
        }
        $merge = @{ MergeHead = $(if ($Internal) { $mh } else { '' }); KeepIndex = (-not $Internal -and [bool]$mh) }
        $gd = Invoke-MoeGit -Top $WorktreePath -GitArgs @('rev-parse', '--absolute-git-dir')
        $wt = @{ Top = $WorktreePath; GitDir = $(if ($gd.Rc -eq 0) { ($gd.Out -join '').Trim() } else { '' }); Rel = $Rel }
        $S = if ($wt.GitDir) { Get-MoeDirtySnapshot $WorktreePath } else { $null }
        if ($null -eq $S) {
            $res.Outcome = 'failed'; $res.Code = 'MOE_COMMIT_FAILED_ATTRIBUTION'
            Write-Host "[WARN] MOE_COMMIT_FAILED_ATTRIBUTION: git status failed in $WorktreePath; nothing committed for task $TaskId, its bytes stay in the worktree." -ForegroundColor Yellow
        } else {
            $attr = Get-MoeWorktreeAttribution $S $Rel $Settings
            if ($Recovered -and $attr.Candidates.Count -eq 0) { $res.Outcome = 'nothing'; return $res }
            if ($attr.Skipped.Count -gt 0) { Write-Host "[attribution] $($attr.Skipped.Count) excluded path(s) untouched (MOE_ATTR_EXCLUDED: .moe/, tool config, worktrees)" -ForegroundColor Cyan }
            $res.Outcome = 'nothing'
            # A pending merge commits even with no candidate: its resolution may equal T.
            if ($attr.Candidates.Count -gt 0 -or $merge.MergeHead) {
                $m = @{ TaskId = $TaskId; Title = $Title; Status = $Status; ReopenCount = $ReopenCount; CliExit = $CliExit; Sid = $Sid; Recovered = $Recovered } + $merge
                $dropped = @(Invoke-MoeWorktreeCommit $wt $ref $attr $res $m)
            }
        }
        if ($res.Outcome -eq 'nothing') { $res.Code = 'MOE_COMMIT_NOTHING_TO_COMMIT' }
        if ($Internal) {
            if ($res.Outcome -eq 'committed') { Write-Host "[OK] task ${TaskId}: $($res.PathCount) path(s) committed to $Branch as $($res.Sha)" -ForegroundColor Green }
            return $res
        }
        if ($res.Outcome -ne 'committed') {
            if ($res.Outcome -eq 'nothing') { Write-Host "[info] MOE_COMMIT_NOTHING_TO_COMMIT: task $TaskId -- nothing to land from $WorktreePath." -ForegroundColor Cyan }
            $code = if ($res.Code) { $res.Code } else { 'MOE_COMMIT_FAILED' }
            Send-MoeRecordCommit ($rec + @{ outcome = $res.Outcome; ref = $ref; code = $code } + (Get-MoeRecordHeldFields $attr $dropped $Rel)) | Out-Null
            return $res
        }
        Write-Host "[OK] Committed checkpoint for task $TaskId on ${Branch}: $($res.Sha) ($($res.PathCount) paths)" -ForegroundColor Green
        if (-not $Settings.checkpointPush) {
            Write-Host "[info] settings.checkpointPush=false -- checkpoint kept local on $Branch." -ForegroundColor Cyan
        } else { $res.Pushed = Push-MoeTaskBranch $WorktreePath $Branch $TaskId }
        $tr = Invoke-MoeGit -Top $WorktreePath -GitArgs @('rev-parse', "$($res.Sha)^{tree}")
        $treeId = if ($tr.Rc -eq 0 -and $tr.Out.Count -gt 0) { ($tr.Out -join '').Trim() } else { '' }
        Send-MoeRecordCommit ($rec + @{ outcome = 'committed'; sha = $res.Sha; treeId = $treeId; ref = $ref; pushed = $res.Pushed
            paths = @($res.Landed | Select-Object -First 500 | ForEach-Object { ConvertTo-MoeRootRelative $_ $Rel })
            inferredPaths = @(); unattributedPaths = @() } + (Get-MoeRecordHeldFields $attr $dropped $Rel)) | Out-Null
        $recorded = $true
        return $res
    } catch {
        Write-Host "[WARN] worktree landing failed for task $($TaskId): $_; its bytes stay in $WorktreePath." -ForegroundColor Yellow
        if ($res.Outcome -ne 'committed') { $res.Outcome = 'failed'; $res.Code = 'MOE_COMMIT_FAILED' }
        $res.StopLoop = $true
        return $res
    } finally {
        # Interrupted after the CAS (push or ledger record): the commit is on
        # the task branch, so re-send its row; record_commit is idempotent by sha.
        if ($res.Outcome -eq 'committed' -and -not $recorded) {
            Send-MoeRecordCommit ($rec + @{ outcome = 'committed'; sha = $res.Sha; ref = $ref }) | Out-Null
        }
        if (-not $Recovered -and $res.Outcome -ne 'pending') { $script:moeLandingDone = $true }
        if ($Internal -and $null -ne $hook) { $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF = $hook }
        $ErrorActionPreference = $prev
    }
}

# ---- VM candidate (CQ-M07n2) --------------------------------------------------
# Invoke-MoeVmCandidateLanding COMMIT BASE_TREE TREE M -- a verified-local VM
# job's admitted TREE (CQ-M07j: the job ran on COMMIT, whose tree is BASE_TREE)
# becomes ONE checkpoint commit on moe/task/<id> in this claim's worktree W,
# through the wrapper's commit plumbing: commit-tree (no hooks), W's two-tree
# read-tree, then the CAS update-ref of the branch from COMMIT. Refusals write
# nothing (Rc 1): NOT_WORKTREE, HEAD_MOVED, BASE_MISMATCH, DIRTY (W or a pending
# merge), TREE_INVALID, in that order. TREE == BASE_TREE is EMPTY (Rc 0,
# nothing). A failed W update or a lost CAS parks the commit on a rescue ref
# (Rc 2) and leaves W at COMMIT; an interrupt before the CAS leaves the bytes as
# dirt in W, which the next pre-flight's recovery checkpoint lands. The control
# checkout, the target branch and every remote stay untouched. $M has
# Invoke-MoeWorktreeCommit's shape (TaskId, Title, Status, ReopenCount, CliExit,
# Sid). Returns @{ Rc; Outcome; Code; Msg; Sha; Ref; RescueRef; RescueSha;
# PathCount }. Unwired until CQ-M07n3. Twin: land_vm_candidate.
# Stop-MoeVmCandidate R OUTCOME CODE DETAIL M [GIT SHA REASON PATHS] -- Rc 1,
# nothing written; with SHA, that commit is parked on a rescue ref and Rc 2.
# Twin: vm_candidate_stop.
function Stop-MoeVmCandidate([hashtable]$R, [string]$Outcome, [string]$Code, [string]$Detail, [hashtable]$M, [hashtable]$Git = $null, [string]$Sha = '', [string]$Reason = '', [string[]]$Paths = @()) {
    $R.Outcome = $Outcome; $R.Code = "MOE_VM_CANDIDATE_$Code"; $R.Msg = $Detail; $R.Rc = 1
    $tid = if ($M.TaskId) { "$($M.TaskId)" } else { '?' }
    if (-not $Sha) {
        Write-Host "[WARN] $($R.Code): task $tid -- $Detail; nothing written." -ForegroundColor Yellow
        return $R
    }
    $R.Rc = 2
    $sid = if ($M.Sid) { "$($M.Sid)" } else { "$WorkerId@unknown" }
    $attr = @{ Candidates = @($Paths | ForEach-Object { @{ Path = $_; Inferred = $false } }); Skipped = @(); Contested = @() }
    $rescue = $null
    try { $rescue = Invoke-MoeRescueRef -Git $Git -TaskId $tid -Reason $Reason -Title "$($M.Title)" -Status "$($M.Status)" -Sid $sid -Attr $attr -Sha $Sha } catch {}
    if ($rescue) { $R.RescueRef = $rescue.Ref; $R.RescueSha = $rescue.Sha }
    $kept = if ($R.RescueRef) { $R.RescueRef } else { 'no ref (the rescue ref failed)' }
    Write-Host "[WARN] $($R.Code): task $tid -- $Detail; the admitted commit $Sha is kept on $kept." -ForegroundColor Yellow
    return $R
}
function Invoke-MoeVmCandidateLanding([string]$Commit, [string]$BaseTree, [string]$Tree, [hashtable]$M) {
    $r = @{ Rc = 1; Outcome = 'failed'; Code = ''; Msg = ''; Sha = ''; Ref = ''; RescueRef = ''; RescueSha = ''; PathCount = 0 }
    $w = "$script:MoeWtPath"; $br = "$script:MoeWtBranch"; $tid = "$($M.TaskId)"; $hex = '^[0-9a-f]{40}\z'
    $g = @{ Top = $w; GitDir = ''; Rel = '' }; $new = ''; $paths = @(); $msgFile = ''
    $one = { param([string[]]$A) $o = Invoke-MoeGit -Top $w -GitArgs $A; if ($o.Rc -eq 0) { ($o.Out -join "`n").Trim() } else { '' } }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $cgd = ''
        if ($script:MoeWtMode -ceq 'worktree' -and $w -and $tid -and $br -ceq "moe/task/$tid") {
            $g.GitDir = & $one @('rev-parse', '--absolute-git-dir'); $cgd = & $one @('rev-parse', '--path-format=absolute', '--git-common-dir')
        }
        if (-not $g.GitDir -or -not $cgd -or $g.GitDir -ceq $cgd) {
            return (Stop-MoeVmCandidate $r 'refused' 'NOT_WORKTREE' "the claim is not in worktree mode, or $(if ($w) { $w } else { 'its worktree' }) is not the linked worktree of moe/task/$(if ($tid) { $tid } else { '?' })" $M)
        }
        if ($Commit -cnotmatch $hex -or (& $one @('symbolic-ref', '-q', 'HEAD')) -cne "refs/heads/$br" -or (& $one @('rev-parse', '-q', '--verify', "refs/heads/$br^{commit}")) -cne $Commit) {
            return (Stop-MoeVmCandidate $r 'refused' 'HEAD_MOVED' "$w's HEAD is not refs/heads/$br at the job's base commit" $M)
        }
        $ct = & $one @('rev-parse', '-q', '--verify', "$Commit^{tree}")
        if (-not $ct -or $BaseTree -cne $ct) {
            return (Stop-MoeVmCandidate $r 'refused' 'BASE_MISMATCH' "the job's base tree is not $Commit's tree $(if ($ct) { $ct } else { '(none)' })" $M)
        }
        $st = Invoke-MoeGit -Top $w -GitArgs @('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all')
        if ($st.Rc -ne 0 -or ($st.Out -join '') -or (Invoke-MoeGit -Top $w -GitArgs @('rev-parse', '-q', '--verify', 'MERGE_HEAD')).Rc -eq 0) {
            return (Stop-MoeVmCandidate $r 'refused' 'DIRTY' "$w has uncommitted changes, untracked files or a pending merge" $M)
        }
        if ($Tree -cnotmatch $hex -or (& $one @('cat-file', '-t', $Tree)) -cne 'tree') {
            return (Stop-MoeVmCandidate $r 'refused' 'TREE_INVALID' 'the admitted tree is not a tree object in this repository' $M)
        }
        if ($Tree -ceq $BaseTree) {
            $r.Rc = 0; $r.Outcome = 'nothing'; $r.Code = 'MOE_VM_CANDIDATE_EMPTY'
            Write-Host "[info] MOE_VM_CANDIDATE_EMPTY: task $tid -- the admitted tree equals $Commit's; nothing committed." -ForegroundColor Cyan
            return $r
        }
        $dt = Invoke-MoeGit -Top $w -GitArgs @('diff-tree', '-r', '-z', '--name-only', '--no-renames', $BaseTree, $Tree)
        if ($dt.Rc -eq 0) {
            $paths = @(($dt.Out -join "`n").Split([char]0) | Where-Object { $_ })
            $msg = New-MoeCommitMessage -Kind 'checkpoint' -TaskId $tid -Title "$($M.Title)" -Status "$($M.Status)" -ReopenCount ([int]$M.ReopenCount) -Role $Role -Sid "$($M.Sid)" -CliExit ([int]$M.CliExit) -Recovered $false -PathCount $paths.Count -InferredCount 0 -Contested @() -Reason ''
            $msgFile = Write-MoeMessageFile $g.GitDir $tid $msg
            $made = Invoke-MoeGit -Top $w -GitArgs @('commit-tree', $Tree, '-p', $Commit, '-F', $msgFile)
            if ($made.Rc -eq 0) { $new = ($made.Out -join '').Trim() }
        }
        if ($new -cnotmatch $hex) {
            $new = ''
            return (Stop-MoeVmCandidate $r 'failed' 'COMMIT_FAILED' "git commit-tree of the admitted tree on $Commit failed (identity? gpg?)" $M)
        }
        if ((Invoke-MoeGit -Top $w -GitArgs @('read-tree', '-m', '-u', $Commit, $new)).Rc -ne 0) {
            return (Stop-MoeVmCandidate $r 'failed' 'SYNC_FAILED' "$w could not take the admitted commit; refs/heads/$br stays at $Commit" $M $g $new 'vm-sync-failed' $paths)
        }
        if (-not $script:MoeRuntimeProtected -and $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF) {
            $hook = $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF; $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF = $null   # test seam, once
            Push-Location -LiteralPath $w
            try { & $env:ComSpec /d /s /c $hook 2>&1 | Out-Null } catch {} finally { Pop-Location }
        }
        if ((Invoke-MoeGit -Top $w -GitArgs @('update-ref', '-m', "moe: vm candidate $tid", "refs/heads/$br", $new, $Commit)).Rc -ne 0) {
            if ((Invoke-MoeGit -Top $w -GitArgs @('read-tree', '-m', '-u', $new, $Commit)).Rc -ne 0) {
                Write-Host "[WARN] $w could not be rolled back to $Commit; it holds the admitted bytes as uncommitted changes." -ForegroundColor Yellow
            }
            return (Stop-MoeVmCandidate $r 'failed' 'REF_CONTENTION' "refs/heads/$br moved off $Commit before the CAS" $M $g $new 'vm-ref-contention' $paths)
        }
        $r.Rc = 0; $r.Outcome = 'committed'; $r.Sha = $new; $r.Ref = "refs/heads/$br"; $r.PathCount = $paths.Count
        $sid = if ($M.Sid) { "$($M.Sid)" } else { "$WorkerId@unknown" }
        Send-MoeRecordCommit @{ taskId = $tid; outcome = 'committed'; kind = 'checkpoint'; role = $Role; sessionId = $sid; workerId = $WorkerId
            sha = $new; ref = $r.Ref; status = "$($M.Status)"; treeId = $Tree; pushed = $false; cliExitCode = [int]$M.CliExit
            paths = @($paths | Select-Object -First 500); inferredPaths = @() } | Out-Null
        Write-Host "[OK] MOE_VM_CANDIDATE_COMMITTED task=$tid sha=$new paths=$($paths.Count) branch=$br" -ForegroundColor Green
        return $r
    } catch {
        # PowerShell only (bash has no throw): before the commit nothing is written;
        # after it, the commit is parked like a failed W update.
        if ($r.Outcome -ceq 'committed') { return $r }
        $why = "the landing threw: $($_.Exception.Message)"
        if (-not $new) { return (Stop-MoeVmCandidate $r 'failed' 'COMMIT_FAILED' $why $M) }
        return (Stop-MoeVmCandidate $r 'failed' 'SYNC_FAILED' "$why; refs/heads/$br stays at $Commit" $M $g $new 'vm-sync-failed' $paths)
    } finally {
        if ($msgFile) { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
        $ErrorActionPreference = $prev
    }
}

# ---- worktree completion (WT-08; design §2.2 L4-L12, §2.3, §2.7, §2.9) -------
# 0 when refs/heads/<Target> is checked out in any worktree (the control
# checkout included), 1 when not, 2 when git cannot tell. Twin: wt_target_checked_out.
function Test-MoeTargetCheckedOut([string]$Top, [string]$Target) {
    $l = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'list', '--porcelain', '-z')
    if ($l.Rc -ne 0) { return 2 }
    if (@(($l.Out -join "`n").Split([char]0)) -ccontains "branch refs/heads/$Target") { return 0 }
    return 1
}

# Sleep MOE_LAND_NET_BACKOFF_SEC between network tries: digits only and no floor
# (0 = no wait); anything else is 5. Twin: land_backoff.
function Wait-MoeLandBackoff {
    $v = [string]$env:MOE_LAND_NET_BACKOFF_SEC; $n = 0
    if ($v -cnotmatch '^[0-9]+\z' -or -not [int]::TryParse($v, [ref]$n)) { $n = 5 }
    if ($n -gt 0) { Start-Sleep -Seconds $n }
}

# L4's fetch of origin's $T into refs/remotes/origin/$T (git from PATH, no '+': a
# refused non-fast-forward is a failed try), 3 tries the backoff apart. $false when
# all fail, with git's last stderr line in $script:MoeLandFetchErr. Twin: land_fetch.
function Invoke-MoeLandFetch([string]$Top, [string]$T) {
    for ($try = 1; $try -le 3; $try++) {
        if ($try -gt 1) { Wait-MoeLandBackoff }
        $r = Invoke-MoeGit -Top $Top -GitArgs @('fetch', '--no-write-fetch-head', 'origin', "refs/heads/${T}:refs/remotes/origin/$T") -MergeStderr
        if ($r.Rc -eq 0) { return $true }
        $e = "$(@($r.Out) | Select-Object -Last 1)"; $script:MoeLandFetchErr = $e.Substring(0, [Math]::Min(200, $e.Length))
    }
    return $false
}

# L4 (design §2.2): this round's base B. Local mode: the local target. Remote mode
# ($L.Remote): L, the local target, is read BEFORE the fetch, and B is
# refs/remotes/origin/$T, never the local target; an L that B lacks is
# MOE_LAND_TARGET_DIVERGED, else L mirrors to B. '' with $Res.Code/$L.Msg set and
# nothing moved. Twin: sync_land_target.
function Sync-MoeLandTarget([string]$Top, [string]$T, [hashtable]$Res, [hashtable]$L) {
    $tip = { param($r) $x = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', "$r^{commit}"); if ($x.Rc -eq 0) { ($x.Out -join '').Trim() } else { '' } }
    $localTip = & $tip "refs/heads/$T"   # never $l: PowerShell names are case-insensitive, and $L is the hashtable
    if (-not $L.Remote) { $L.B = $localTip; if (-not $localTip) { $L.Msg = "refs/heads/$T does not resolve" }; return $localTip }
    if (-not (Invoke-MoeLandFetch $Top $T)) { $Res.Code = 'MOE_LAND_FETCH_FAILED'; $L.Msg = "git fetch origin $T failed 3 times: $($script:MoeLandFetchErr)"; return '' }
    $b = & $tip "refs/remotes/origin/$T"; $L.B = $b   # B (WT-11's targetTip) even when it diverged
    if (-not $b) { $L.Msg = "refs/remotes/origin/$T does not resolve"; return '' }
    $rc = if ($localTip) { (Invoke-MoeGit -Top $Top -GitArgs @('merge-base', '--is-ancestor', $localTip, $b)).Rc } else { 0 }
    if ($rc -eq 1) { $Res.Code = 'MOE_LAND_TARGET_DIVERGED'; $L.Msg = "refs/heads/$T holds commits origin's $T lacks"; return '' }
    if ($rc -ne 0) { $L.Msg = "git merge-base --is-ancestor exited $rc"; return '' }
    Update-MoeLandTargetMirror $Top $T $b
    return $b
}

# L10's rule (also L4's and the replay's): move refs/heads/$T to $New only while it
# is absent or an ancestor of $New and not checked out, re-read after a lost CAS (3
# tries); one holding $New needs nothing. Else MOE_LAND_MIRROR_SKIPPED, never a
# failure. Twin: mirror_land_target.
function Update-MoeLandTargetMirror([string]$Top, [string]$T, [string]$New) {
    for ($try = 1; $try -le 3; $try++) {
        $o = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/$T^{commit}")
        $old = if ($o.Rc -eq 0) { ($o.Out -join '').Trim() } else { '' }
        if ($old -and (Invoke-MoeGit -Top $Top -GitArgs @('merge-base', '--is-ancestor', $New, $old)).Rc -eq 0) { return }
        if (($old -and (Invoke-MoeGit -Top $Top -GitArgs @('merge-base', '--is-ancestor', $old, $New)).Rc -ne 0) -or (Test-MoeTargetCheckedOut $Top $T) -ne 1) { break }
        # Zeros, not '': PowerShell 5.1 drops an empty native argument, and the CAS with it.
        $was = if ($old) { $old } else { '0' * 40 }
        if ((Invoke-MoeGit -Top $Top -GitArgs @('update-ref', '-m', "moe: mirror origin/$T", "refs/heads/$T", $New, $was)).Rc -eq 0) { return }
    }
    Write-Host "[WARN] MOE_LAND_MIRROR_SKIPPED: refs/heads/$T stays at $(if ($old) { $old } else { 'nothing' }): it does not fast-forward to $New, is checked out in a worktree, or kept moving." -ForegroundColor Yellow
}

# §2.6: settle a push of $C that got no definite answer; after the backoff L4's
# fetch decides, never a push's answer. 0 the tip holds $C (published); 1 the tip
# is neither $B nor holds $C, which can then never apply; a tip still at $B
# re-pushes the SAME $C, 3 pushes in all; 2 unknown (a failed fetch, or still $B),
# with $script:MoePushDetail. Twin: reconcile_push.
function Resolve-MoePushOutcome([string]$Top, [string]$T, [string]$B, [string]$C) {
    for ($n = 1; $n -le 3; $n++) {
        Wait-MoeLandBackoff
        if (-not (Invoke-MoeLandFetch $Top $T)) { $script:MoePushDetail = "git fetch failed: $($script:MoeLandFetchErr)"; return 2 }
        $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', "refs/remotes/origin/$T^{commit}")
        if ($r.Rc -ne 0) { $script:MoePushDetail = "refs/remotes/origin/$T does not resolve"; return 2 }
        $tip = ($r.Out -join '').Trim()
        $rc = (Invoke-MoeGit -Top $Top -GitArgs @('merge-base', '--is-ancestor', $C, $tip)).Rc
        if ($rc -eq 0) { return 0 }
        if ($rc -ne 1) { $script:MoePushDetail = "git merge-base --is-ancestor exited $rc"; return 2 }
        if ($tip -cne $B) { return 1 }
        if ($n -lt 3) { $null = Invoke-MoeGit -Top $Top -GitArgs @('push', '--porcelain', 'origin', "${C}:refs/heads/$T") }
    }
    $script:MoePushDetail = "origin's $T is still at $B after 3 pushes"
    return 2
}

# L11: T' = commit-tree C^{tree} -p T -p C, and W fast-forwards onto it with
# hooks off: never a reset, never over new dirt. A failure is
# MOE_WORKTREE_SYNC_FAILED only: the landing stands and the next pre-flight
# retries. Twin: worktree_sync_branch.
function Sync-MoeTaskBranch([string]$W, [string]$Branch, [string]$C, [string]$TaskId) {
    $hooks = Join-Path ([IO.Path]::GetTempPath()) ('moe-wt-no-hooks-' + [guid]::NewGuid().ToString('N'))
    try {
        [void][IO.Directory]::CreateDirectory($hooks)
        $t = Invoke-MoeGit -Top $W -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/$Branch^{commit}")
        $tp = if ($t.Rc -eq 0) { Invoke-MoeGit -Top $W -GitArgs @('commit-tree', "$C^{tree}", '-p', ($t.Out -join '').Trim(), '-p', $C, '-m', "sync(${TaskId}): $Branch takes the landed $C") } else { $null }
        if ($tp -and $tp.Rc -eq 0 -and (Invoke-MoeGit -Top $W -GitArgs @('-c', "core.hooksPath=$hooks", 'merge', '-q', '--ff-only', ($tp.Out -join '').Trim())).Rc -eq 0) { return $true }
    } catch {} finally { Remove-Item -LiteralPath $hooks -Recurse -Force -ErrorAction SilentlyContinue }
    Write-Host "[WARN] MOE_WORKTREE_SYNC_FAILED: task $TaskId -- $Branch did not take the landed $C; the landing stands and the next pre-flight retries." -ForegroundColor Yellow
    return $false
}

# L8, the strict worktree journal: identity, target, B, C, W, the task branch
# and the exact completion row it owes (no candidate, no delivery receipt).
# Under the strong profile (CQ-M07t) it also carries the round's frozen
# candidate $Frozen and CQ-V07's intent fields, for the delivery receipt; any of
# them missing or malformed writes no journal.
# $false on any write or read-back failure, and then no journal describes C.
# Twin: wt_journal_write.
function Write-MoeWorktreeJournal([string]$Path, [string]$Ref, [string]$B, [string]$C, [array]$Paths, [hashtable]$M, [bool]$Remote, [hashtable]$Frozen, [string]$GitDir) {
    $g = $script:MoeAttemptGeneration
    if ([string]$script:MoeAttemptId -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or -not (Test-MoeGeneration $g)) { return $false }
    $row = [ordered]@{ taskId = $preflightTaskId; outcome = 'committed'; kind = 'completion'; sha = $C; ref = $Ref; role = $Role; sessionId = $M.Sid
        workerId = $WorkerId; paths = @($Paths | Select-Object -First 500); inferredPaths = @(); unattributedPaths = @() }
    if (-not $Remote) { $row.pushed = $false }   # remote: unknown until the push is confirmed
    if ($M.Status) { $row.status = $M.Status }
    $j = [ordered]@{ taskId = $preflightTaskId; workerId = $WorkerId; attemptId = $script:MoeAttemptId; generation = $g; sessionId = $M.Sid
        workspaceMode = 'worktree'; publicationMode = $(if ($Remote) { 'remote' } else { 'local' }); target = $Ref; targetBefore = $B; targetAfter = $C; landedRevision = $C
        worktree = $script:MoeWtPath; taskBranch = "refs/heads/$($script:MoeWtBranch)"; ledger = $row }
    if ($preflightTaskId -and (Test-MoeStrongLandingTask $preflightTaskId $GitDir)) {
        $rev = [string]$script:PinnedAttemptPlanRevision
        if (-not $Frozen -or [string]$Frozen.CandidateId -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or [string]$Frozen.Tree -cnotmatch '^[0-9a-f]{40}$' -or
            $rev -cnotmatch '^[1-9][0-9]{0,15}$') { return $false }
        $j.candidateId = [string]$Frozen.CandidateId; $j.treeSha = [string]$Frozen.Tree; $j.baseRevision = $B; $j.planRevision = [long]$rev; $j.profile = 'verified-local'
    }
    if (-not (Write-MoeIntentJournal $Path $j)) { return $false }
    try { if ([IO.File]::ReadAllText($Path) -ceq ($j | ConvertTo-Json -Depth 5 -Compress)) { return $true } } catch {}
    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    return $false
}

# The journal's pushResult, best-effort. Twin: wt_journal_push_result.
function Set-MoeJournalPushResult([string]$Path, [string]$Result) {
    try {
        $j = [IO.File]::ReadAllText($Path) | ConvertFrom-Json -ErrorAction Stop
        $j | Add-Member -NotePropertyName pushResult -NotePropertyValue $Result -Force; Write-MoeReceiptJournal $Path $j
    } catch {}
}

# task-eafb62c4: only the recovered path (§2.9: the target already holds the
# journaled C and the task branch adds nothing) hands Complete-MoeWorktreeLanding a
# journal of another attempt; a fresh round journals this one. Adopting that C
# rebinds the journal to this session's pinned attempt (attemptId, generation,
# workerId; every other field kept) before any receipt or finalize, so a deferred
# finalize (CQ-V08) is this attempt's and the next replay closes it. $true once the
# journal names this attempt (no write when it already does); $false when it cannot
# be rebound: no valid pinned identity, or the write failed (Write-MoeIntentJournal
# leaves the journal as it was). Never throws. Twin: wt_journal_rebind.
function Set-MoeJournalAttempt([string]$Path) {
    try {
        if ($script:MoeAttemptId -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or -not (Test-MoeGeneration $script:MoeAttemptGeneration)) { return $false }
        $j = [IO.File]::ReadAllText($Path) | ConvertFrom-Json -ErrorAction Stop
        if ($j.attemptId -ceq $script:MoeAttemptId -and $j.generation -eq $script:MoeAttemptGeneration -and $j.workerId -ceq $WorkerId) { return $true }
        $j.attemptId = $script:MoeAttemptId; $j.generation = $script:MoeAttemptGeneration; $j.workerId = $WorkerId
        if (-not (Write-MoeIntentJournal $Path $j)) { return $false }
        Write-Host "[receipt] receipt journal $Path now names attempt $($script:MoeAttemptId) (generation $($script:MoeAttemptGeneration)), which adopted its landing." -ForegroundColor Cyan
        return $true
    } catch { return $false }
}

# Does a journal's pushResult say a [remote rejected] push no re-check could verify
# (Publish-MoeWorktreeLanding)? Twin: wt_journal_unverified.
function Test-MoeJournalUnverified($J) { return [bool]($null -ne $J -and "$($J.pushResult)" -clike 'push remote-rejected-unverified: *') }

# The ONE proof of a [remote rejected] push (a remote can refuse after it applied the
# update), by a fresh fetch (Invoke-MoeLandFetch, its 3 tries): 0 origin's $T holds
# $C; 1 the fetch worked and origin lacks $C; 2 unverifiable (a failed fetch, or
# merge-base could not answer), with $script:MoeRecheckDetail. It never pushes.
# Twin: wt_remote_holds.
function Test-MoeRemoteHolds([string]$Top, [string]$T, [string]$C) {
    if (-not (Invoke-MoeLandFetch $Top $T)) { $script:MoeRecheckDetail = "git fetch failed: $($script:MoeLandFetchErr)"; return 2 }
    $rc = (Invoke-MoeGit -Top $Top -GitArgs @('merge-base', '--is-ancestor', $C, "refs/remotes/origin/$T^{commit}")).Rc
    if ($rc -eq 0 -or $rc -eq 1) { return [int]$rc }
    $script:MoeRecheckDetail = "git merge-base --is-ancestor exited $rc"; return 2
}

# L9 (design §2.2): ONE non-forced push of $C, never via Push-MoeBranch (so no
# MOE_PUSH_REBASE), read from the porcelain line for the target whatever git's exit
# code; no definite answer goes to Resolve-MoePushOutcome. 0 published, or [remote
# rejected] while Test-MoeRemoteHolds proves origin's $T holds $C
# (MOE_PUSH_REMOTE_REJECTED_APPLIED); 1 [rejected]; 2 [remote rejected] with no such
# proof ($C absent, or, with $script:MoePushUnverified and the reason appended to
# $script:MoePushDetail, a re-check that could not read origin); 3 reconciled as
# never applying; 4 unknown (§2.6). 2 and 4 set $script:MoePushDetail. It moves no
# local ref (the re-check only fetches). Twin: wt_push_target.
function Send-MoeLandPush([string]$Top, [string]$T, [string]$B, [string]$C) {
    $ref = "refs/heads/$T"; $script:MoePushUnverified = $false
    foreach ($line in @((Invoke-MoeGit -Top $Top -GitArgs @('push', '--porcelain', 'origin', "${C}:$ref")).Out)) {
        $f = @("$line" -split "`t", 3)
        if ($f.Count -lt 2 -or $f[1].Substring($f[1].LastIndexOf([char]':') + 1) -cne $ref) { continue }
        $sum = if ($f.Count -gt 2) { $f[2] } else { '' }; $k = $f[0] + $sum
        if ($k -cmatch '^[ *=]') { return 0 } elseif ($k -cmatch '^!\[rejected\]') { return 1 }
        elseif ($k -cmatch '^!\[remote rejected\]') {
            $script:MoePushDetail = "origin refused ${C}: $sum"
            $hold = Test-MoeRemoteHolds $Top $T $C
            if ($hold -eq 0) {
                Write-Host "[WARN] MOE_PUSH_REMOTE_REJECTED_APPLIED: origin answered [remote rejected] for $C, but origin's $T holds it; the push counts as published." -ForegroundColor Yellow
                return 0
            }
            if ($hold -eq 2) { $script:MoePushUnverified = $true; $script:MoePushDetail += "; the re-check could not read origin's $T ($($script:MoeRecheckDetail))" }
            return 2
        }
        break
    }
    $rc = Resolve-MoePushOutcome $Top $T $B $C
    if ($rc -ne 0) { $rc += 2 }
    return $rc
}
# L9 through Send-MoeLandPush. 0 published (the journal says 'pushed …', L10
# mirrored $C; a [remote rejected] origin proved to hold $C included); 1 the round
# ends; 2 final: [remote rejected] with no proof origin holds $C (MOE_PUSH_FAILED:
# the journal dropped once origin is shown lacking $C, else kept as 'push
# remote-rejected-unverified: …' for the task's next landing or a replay to prove by
# a fetch, never a re-push), or unknown (§2.6): the journal kept as 'push unknown:
# …', $C on a push-unknown rescue ref, and no row or finalize. Twin: wt_publish.
function Publish-MoeWorktreeLanding([hashtable]$Git, [string]$Journal, [hashtable]$Res, [hashtable]$L, [hashtable]$M, [string]$B, [string]$C) {
    $t = $Res.Branch; $rc = Send-MoeLandPush $Git.Top $t $B $C
    if ($rc -eq 3) {
        $rc = 1; Write-Host "[WARN] MOE_PUSH_FAILED: task $preflightTaskId -- origin's $t moved past $B without $C, which can never apply." -ForegroundColor Yellow
    } elseif ($rc -eq 4) {
        $rc = 2
        Write-Host "[WARN] MOE_PUSH_OUTCOME_UNKNOWN: task $preflightTaskId -- the push of $C to origin's $t is unsettled ($($script:MoePushDetail)); no ref moves, and the attempt stays finalizing until a pre-flight replay settles it." -ForegroundColor Yellow
        Set-MoeJournalPushResult $Journal "push unknown: $($script:MoePushDetail)"
        $r = Invoke-MoeRescueRef -Git $Git -TaskId $preflightTaskId -Reason 'push-unknown' -Title $M.Title -Status $M.Status -Sid $M.Sid -Sha $C
        if ($r) { $Res.Ref = $r.Ref; $Res.Sha = $r.Sha }
        $script:MoeFinalizeDone = $true; $script:MoeFinalizeRc = $true; $Res.Code = 'MOE_PUSH_OUTCOME_UNKNOWN'; $L.Msg = $script:MoePushDetail
    } elseif ($rc -eq 2) {
        if ($script:MoePushUnverified) { Set-MoeJournalPushResult $Journal "push remote-rejected-unverified: $($script:MoePushDetail)" }
        # Unmarked ($C absent, or the best-effort mark failed): dropped, never left for a replay to re-push.
        $kept = $null; try { $kept = [IO.File]::ReadAllText($Journal) | ConvertFrom-Json -ErrorAction Stop } catch {}
        if (-not (Test-MoeJournalUnverified $kept)) { Remove-Item -LiteralPath $Journal -Force -ErrorAction SilentlyContinue }
        $Res.Code = 'MOE_PUSH_FAILED'; $L.Msg = $script:MoePushDetail
    }
    if ($rc -ne 0) { return $rc }
    Set-MoeJournalPushResult $Journal "pushed $C to origin/$t"
    Update-MoeLandTargetMirror $Git.Top $t $C
    $Res.Pushed = $true
    return 0
}

# Ctrl+C waits from the CAS through the ledger row and finalize_attempt: a
# native console handler, added for that window and removed after it, swallows
# Ctrl+C and Ctrl+Break and remembers them; the release then stops the agent.
# The last-added handler runs first, so the host's own handler and the console
# mode stay as they were (no CancelKeyPress scriptblock, see the note at the
# top; no TreatControlCAsInput, which throws without a console stdin). A hard
# kill there is the journal replay's. Twin: wt_defer_signals / wt_release_signals.
$script:MoeCtrlDeferSource = @'
using System; using System.Runtime.InteropServices; using System.Threading;
public static class MoeCtrlDefer {
    public delegate bool Handler(uint type);
    [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(Handler h, bool add);
    static readonly Handler handler = Swallow; static int hit, on;
    static bool Swallow(uint type) { if (type > 1) return false; Interlocked.Exchange(ref hit, 1); return true; }
    public static void On() { Interlocked.Exchange(ref hit, 0); if (Interlocked.Exchange(ref on, 1) == 0) SetConsoleCtrlHandler(handler, true); }
    public static bool Off() { if (Interlocked.Exchange(ref on, 0) == 1) SetConsoleCtrlHandler(handler, false); return Interlocked.Exchange(ref hit, 0) == 1; }
}
'@
$script:MoeCtrlDeferType = 'MoeCtrlDefer' + (Get-MoeSha256Hex ([Text.Encoding]::UTF8.GetBytes($script:MoeCtrlDeferSource))).Substring(0, 12)
function Set-MoeCtrlCDeferred([bool]$On) {
    $hit = $false
    try {
        $t = $script:MoeCtrlDeferType -as [type]
        if (-not $t -and $On) { Add-Type -TypeDefinition $script:MoeCtrlDeferSource.Replace('MoeCtrlDefer', $script:MoeCtrlDeferType) -ErrorAction Stop; $t = $script:MoeCtrlDeferType -as [type] }
        if ($On) { $t::On() } elseif ($t) { $hit = $t::Off() }
    } catch { Write-Host "[WARN] Ctrl+C is not deferred ($($_.Exception.Message)); an interrupt now is the journal replay's." -ForegroundColor Yellow }
    if ($hit) { Write-Host ''; Write-Host 'Agent stopped.'; exit 0 }
}

# Test-MoeWorktreeStrongIntent M B FROZEN GITDIR RES L -- CQ-V07's intent rule
# for one worktree completion round (CQ-M07n2). Under the strong profile
# (verified-local) the target moves only for the frozen candidate of exactly M
# on B, with the attempt and plan revision pinned; anything else is refused
# before L7 (no commit, journal, ref or rescue ref): $false with $Res.Outcome,
# $Res.Code and $L.Msg set. $true, touching nothing, for legacy, observe and a
# task-less landing. FROZEN is this round's own candidate, never a
# $script:MoeFrozen an earlier landing left behind. Twin: wt_strong_intent.
function Test-MoeWorktreeStrongIntent([string]$M, [string]$B, [hashtable]$Frozen, [string]$GitDir, [hashtable]$Res, [hashtable]$L) {
    if (-not $preflightTaskId -or -not (Test-MoeStrongLandingTask $preflightTaskId $GitDir)) { return $true }
    if ($Frozen -and $Frozen.CandidateId -and $M -and $Frozen.Tree -ceq $M -and $B -and $Frozen.Base -ceq $B -and
        $script:MoeAttemptId -and $script:PinnedAttemptPlanRevision) { return $true }
    $Res.Outcome = 'refused'; $Res.Code = 'MOE_COMMIT_REFUSED_INTENT_INCOMPLETE'
    $L.Msg = "the strong profile lands only the frozen candidate of the merged tree $M on $B, with a pinned attempt and plan revision"
    return $false
}

# L4-L9 onto $Ref from the task tip $L.T, at most three rounds, two with a
# qualityGate (§2.3): B read fresh each round, merge-tree, the .moe guard, the
# gate on exactly M with parent B (L6), the strong intent rule, C, the strict
# journal, the S1 test hook, ONE CAS. $true with $Res.Outcome committed (this C, or a journaled
# C the target holds while T adds nothing, §2.9; Ctrl+C stays deferred) or
# nothing; $false with $Res.Code and $L.Msg set and no ref moved by this
# session. A journal kept as 'push remote-rejected-unverified' is proven by a
# fetch of origin instead (Test-MoeRemoteHolds): held is that journaled C, absent
# drops the journal, unverifiable refuses. Twin: wt_land_rounds.
function Invoke-MoeWorktreeRounds([hashtable]$Git, [string]$Ref, [hashtable]$Res, [hashtable]$L, [hashtable]$Settings, [hashtable]$Meta) {
    $top = $Git.Top; $journal = $L.Journal; $jc = ''; $rev = '^[0-9a-f]{40}$'
    if (Test-Path -LiteralPath $journal) {
        $j = $null
        try { $j = [IO.File]::ReadAllText($journal) | ConvertFrom-Json -ErrorAction Stop } catch {}
        if (-not (Test-MoeReceiptJournal $Git.GitDir (Split-Path -Leaf $journal) $j)) { $L.Msg = "receipt journal $journal is malformed; kept"; return $false }
        if ((Test-MoeWorktreeJournal $j) -and $j.publicationMode -ceq 'remote' -and (Test-MoeJournalUnverified $j)) {
            # A [remote rejected] push no re-check could verify (L9): a fetch proves it, never a re-push.
            # Held: C is this landing's (§2.9); absent: this fresh round supersedes it.
            $jt = ([string]$j.target) -creplace '^refs/heads/', ''; $ja = [string]$j.targetAfter
            $hold = Test-MoeRemoteHolds $top $jt $ja
            if ($hold -eq 0) { $jc = $ja; Set-MoeJournalPushResult $journal "pushed $ja to origin/$jt" }
            elseif ($hold -eq 1) { Remove-Item -LiteralPath $journal -Force }
            else {
                $Res.Outcome = 'refused'; $Res.Code = 'MOE_COMMIT_REFUSED_UNRECONCILED_INTENT'
                $L.Msg = "receipt journal $journal holds a [remote rejected] push of $ja that no re-check could verify ($($script:MoeRecheckDetail))"; return $false
            }
        } else {
            try { $jc = Find-MoeJournaledLanding $top $j } catch { $jc = $null }
            if (-not (Test-MoeWorktreeJournal $j) -or $null -eq $jc -or ($jc -and $jc -cne [string]$j.targetAfter)) {
                $L.Msg = "receipt journal $journal kept: its landing cannot be confirmed"; return $false
            }
            if (-not $jc -and $j.publicationMode -ceq 'remote') {   # a replay settles it (§2.6)
                $Res.Outcome = 'refused'; $Res.Code = 'MOE_COMMIT_REFUSED_UNRECONCILED_INTENT'; $L.Msg = "receipt journal $journal holds an unsettled push of $($j.targetAfter)"; return $false
            }
            if (-not $jc) { Remove-Item -LiteralPath $journal -Force }   # its C never reached the target: this fresh round supersedes it
        }
    }
    $rounds = if ($Settings.configuredGate) { 2 } else { 3 }
    for ($round = 1; $round -le $rounds; $round++) {
        $Res.Outcome = 'failed'; $Res.Code = 'MOE_COMMIT_FAILED'; $L.Msg = ''
        $b = Sync-MoeLandTarget $top $Res.Branch $Res $L
        $bt = if ($b) { Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '-q', '--verify', "$b^{tree}") } else { $null }
        if (-not $bt -or $bt.Rc -ne 0) { if (-not $L.Msg) { $L.Msg = "$Ref does not resolve" }; return $false }
        $bt = ($bt.Out -join '').Trim()
        $mt = Invoke-MoeGit -Top $top -GitArgs @('merge-tree', '--write-tree', '-z', '--name-only', $b, $L.T)
        $z = @(($mt.Out -join "`n").Split([char]0)); $m = $z[0]
        if ($mt.Rc -eq 1 -and $m -cmatch $rev) {
            $names = @(); for ($i = 1; $i -lt $z.Count -and $z[$i]; $i++) { $names += $z[$i] }
            $Res.Code = 'MOE_COMMIT_FAILED_CONFLICT'; $L.Paths = $names; $L.Msg = "merging $($L.T) into $Ref conflicts in: $($names -join ' ')"; return $false
        }
        if ($mt.Rc -ne 0 -or $m -cnotmatch $rev -or ((Invoke-MoeGit -Top $top -GitArgs @('cat-file', '-t', $m)).Out -join '').Trim() -cne 'tree') {
            $L.Msg = "git merge-tree exited $($mt.Rc)"; return $false
        }
        $d = (Invoke-MoeGit -Top $top -GitArgs @('diff-tree', '--quiet', $bt, $m, '--', '.moe')).Rc
        if ($d -eq 1) { $Res.Code = 'MOE_WORKTREE_BOARD_PATH'; $L.Msg = "the merged tree changes .moe/ on $Ref"; return $false }
        if ($d -ne 0) { $L.Msg = "git diff-tree exited $d"; return $false }
        if ($m -ceq $bt) {
            $Res.Outcome = 'nothing'; $Res.Code = 'MOE_COMMIT_NOTHING_TO_COMMIT'
            if (-not $jc) { return $true }
            Set-MoeCtrlCDeferred $true; $Res.Sha = $jc; $Res.Outcome = 'committed'; $Res.Code = ''; return $true
        } elseif ($jc) {
            $Res.Outcome = 'refused'; $Res.Code = 'MOE_COMMIT_REFUSED_UNRECONCILED_INTENT'
            $L.Msg = "receipt journal $journal still owes the completion row of $jc"; return $false
        }
        if ($Settings.configuredGate -and $preflightTaskId -and (Test-MoeStrongLandingTask $preflightTaskId $Git.GitDir)) {
            # CQ-M07s: under the strong profile the owed checks run in check VMs on the frozen candidate, never on this host.
            $frozen = $null; $script:CheckDispatchCode = ''
            try { $frozen = New-MoeFrozenCandidate $Git $m $b } catch {}
            if (-not ($frozen -and (Send-MoeCandidate $preflightTaskId $frozen $Res.Branch $Git) -and (Invoke-MoeCheckDispatch $Git $frozen))) {
                $code = if ($script:CheckDispatchCode) { $script:CheckDispatchCode } else { 'no dispatch' }
                $Res.Code = 'MOE_COMMIT_FAILED_GATE'; $L.Msg = "the merged tree $m on $b was not frozen, recorded and passed by the check VMs ($code)"; return $false
            }
        } elseif ($Settings.configuredGate) {
            $frozen = $null; $gated = $false
            try {
                try { $frozen = New-MoeFrozenCandidate $Git $m $b } catch {}
                $gated = $frozen -and (Send-MoeCandidate $preflightTaskId $frozen $Res.Branch $Git) -and (Invoke-MoeFrozenGate $Git $frozen $Settings.configuredGate -WorktreeMode)
            } finally {
                # Twin: finish_gate_observation. An interrupted gate was never verified: no pass, whatever its exit code.
                if ($frozen -and $script:MoeGate -and $script:MoeGate.Started -and -not $script:MoeGate.Recorded) {
                    try { Stop-MoeGateChild } catch { Write-Host "[WARN] Cannot stop owned qualityGate process: $_" -ForegroundColor Yellow }
                    $script:MoeGate.Recorded = $true
                    $script:MoeGate.Outcome = 'infra-failure'
                    try { Send-MoeCheckRun $frozen $script:MoeGate | Out-Null }
                    catch { Write-Host "[WARN] Cannot record interrupted qualityGate check run: $_" -ForegroundColor Yellow }
                }
            }
            if (-not $gated) {
                $Res.Code = 'MOE_COMMIT_FAILED_GATE'; $L.Msg = "the merged tree $m on $b was not frozen, recorded and passed by the qualityGate"; return $false
            }
        }
        if (-not (Test-MoeWorktreeStrongIntent $m $b $(if ($Settings.configuredGate) { $frozen } else { $null }) $Git.GitDir $Res $L)) { return $false }
        $dt = Invoke-MoeGit -Top $top -GitArgs @('diff-tree', '-r', '-z', '--name-only', '--no-renames', $bt, $m)
        if ($dt.Rc -ne 0) { $L.Msg = 'git diff-tree failed'; return $false }
        $paths = @(($dt.Out -join "`n").Split([char]0) | Where-Object { $_ })
        $Res.PathCount = $paths.Count
        $msgFile = Write-MoeMessageFile $Git.GitDir $preflightTaskId (New-MoeCommitMessage -Kind 'completion' -TaskId $preflightTaskId -Title $Meta.Title -Status $Meta.Status -ReopenCount $Meta.ReopenCount -Role $Role -Sid $Meta.Sid -CliExit $Meta.CliExit -Recovered $false -PathCount $paths.Count -InferredCount 0 -Contested @() -Reason '')
        try {
            $ct = if ($Settings.commitHooks) { New-MoeHookedCommit $top $Git.GitDir $b $m '' $msgFile $true } else { Invoke-MoeGit -Top $top -GitArgs @('commit-tree', $m, '-p', $b, '-F', $msgFile) -MergeStderr }
        } finally { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
        $c = if ($ct.Rc -eq 0 -and $ct.Out.Count -gt 0) { ([string]$ct.Out[-1]).Trim() } else { '' }
        if ($c -cnotmatch $rev) { $L.Msg = "the completion commit was refused: $(@($ct.Out | Select-Object -Last 2) -join ' ')"; return $false }
        if (-not (Write-MoeWorktreeJournal $journal $Ref $b $c @($paths | ForEach-Object { ConvertTo-MoeRootRelative $_ $Git.Rel }) $Meta $L.Remote $(if ($Settings.configuredGate) { $frozen } else { $null }) $Git.GitDir)) {
            $L.Msg = "the receipt journal $journal could not be written"; return $false
        }
        if ($env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF) {
            $hook = $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF; $env:MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF = $null
            Push-Location -LiteralPath $top
            try { & $env:ComSpec /d /s /c $hook 2>&1 | Out-Null } catch {} finally { Pop-Location }
        }
        Set-MoeCtrlCDeferred $true
        $co = Test-MoeTargetCheckedOut $top $Res.Branch
        if ($co -ne 1) {
            Remove-Item -LiteralPath $journal -Force -ErrorAction SilentlyContinue; Set-MoeCtrlCDeferred $false
            if ($co -eq 0) { $Res.Code = 'MOE_LAND_TARGET_CHECKED_OUT' }
            $L.Msg = "$Ref is checked out in a worktree, or git worktree list failed"; return $false
        }
        $rc = 0
        if ($L.Remote) { $rc = Publish-MoeWorktreeLanding $Git $journal $Res $L $Meta $b $c }
        elseif ((Invoke-MoeGit -Top $top -GitArgs @('update-ref', '-m', "moe: land $preflightTaskId", $Ref, $c, $b)).Rc -ne 0) {
            $tip = Invoke-MoeGit -Top $top -GitArgs @('rev-parse', '-q', '--verify', "$Ref^{commit}")
            $rc = if ($tip.Rc -ne 0) { 2 } else { (Invoke-MoeGit -Top $top -GitArgs @('merge-base', '--is-ancestor', $c, ($tip.Out -join '').Trim())).Rc }
        }
        if ($rc -eq 0) { $Res.Sha = $c; $Res.Outcome = 'committed'; $Res.Code = ''; return $true }
        Set-MoeCtrlCDeferred $false
        if ($rc -ne 1) { if (-not $L.Msg) { $L.Msg = "$Ref could not be read after a lost CAS; receipt journal $journal kept" }; return $false }
        Remove-Item -LiteralPath $journal -Force -ErrorAction SilentlyContinue
        Write-Host "[branch] $Ref moved while landing task $preflightTaskId (round $round/$rounds); rebuilding on the new tip." -ForegroundColor Yellow
    }
    $Res.Code = 'MOE_COMMIT_FAILED_REF_CONTENTION'; $L.Msg = "$Ref moved under all $rounds rounds"
    return $false
}

# ---- Migration landing (WT-10M; design §7.3) ---------------------------------
# -LandBranch: $Br lands on main as ONE gated merge commit C, tree M =
# merge-tree(B, tip) and parents exactly [B, tip]: L4-L7, L9 and L10 of §2.2, at
# most 2 rounds. It owns no task, so it takes no land lease and sends no RPC; no
# journal, rescue ref or ledger row, and the branch never moves. Returns the exit
# code: 0 landed or nothing to land, 1 refused or failed (nothing published), 2 bad
# arguments. A throw prints the code of the step it ends. Twin: run_migration_landing.
function Invoke-MoeMigrationLanding([string]$Br) {
    $code = 'MOE_MIGRATION_BAD_ARGS'; $exit = 2; $top = "$projectPath"
    $out = { param([string[]]$A) $r = Invoke-MoeGit -Top $top -GitArgs $A; if ($r.Rc -eq 0) { ($r.Out -join '').Trim() } else { '' } }
    try {
        $tip = if (-not $Br.Equals('main') -and (& $out @('check-ref-format', '--branch', $Br))) { & $out @('rev-parse', '-q', '--verify', "refs/heads/$Br^{commit}") } else { '' }
        if (-not $tip) { throw "'$Br' is not a local branch other than main" }
        $exit = 1; $code = 'MOE_MIGRATION_NO_GATE'; $cmd = (Read-MoeCommitSettings).qualityGate   # blank under MOE_DISABLE_QUALITY_GATE=1
        if (-not $cmd) { throw 'settings.qualityGate is blank or MOE_DISABLE_QUALITY_GATE=1, and a migration always runs the gate' }
        $code = 'MOE_COMMIT_FAILED'; $git = Get-MoeGitTop
        if (-not $git) { throw "$projectPath is not a SHA-1 git repository" }
        $top = $git.Top; $co = Test-MoeTargetCheckedOut $top 'main'; if ($co -eq 0) { $code = 'MOE_LAND_TARGET_CHECKED_OUT' }
        if ($co -ne 1) { throw 'refs/heads/main is checked out in a worktree, or git worktree list failed' }
        $L = @{ Remote = -not (Test-MoeNoRemote $top) }; $res = @{ Code = '' }
        foreach ($round in 1, 2) {
            $code = 'MOE_COMMIT_FAILED'; $res.Code = ''; $L.Msg = ''
            $b = Sync-MoeLandTarget $top 'main' $res $L
            if (-not $b) { if ($res.Code) { $code = $res.Code }; throw $L.Msg }
            $bt = & $out @('rev-parse', '-q', '--verify', "$b^{tree}")
            if (-not $bt) { throw "$b has no tree" }
            $mt = Invoke-MoeGit -Top $top -GitArgs @('merge-tree', '--write-tree', '-z', '--name-only', $b, $tip)
            $z = @(($mt.Out -join "`n").Split([char]0)); $m = $z[0]
            if ($mt.Rc -eq 1 -and $m -cmatch '^[0-9a-f]{40}$') {
                $names = @(); for ($i = 1; $i -lt $z.Count -and $z[$i]; $i++) { $names += $z[$i] }
                $code = 'MOE_COMMIT_FAILED_CONFLICT'; throw "merging $tip into main conflicts in: $($names -join ' ')"
            }
            if ($mt.Rc -ne 0 -or $m -cnotmatch '^[0-9a-f]{40}$' -or -not (& $out @('cat-file', '-t', $m)).Equals('tree')) { throw "git merge-tree exited $($mt.Rc)" }
            if ($m.Equals($bt)) { Write-Host "[info] MOE_COMMIT_NOTHING_TO_COMMIT: main ($b) already holds $Br ($tip); nothing to land." -ForegroundColor Cyan; return 0 }
            $code = 'MOE_COMMIT_FAILED_GATE'
            if (-not (Invoke-MoeFrozenGate $git (New-MoeFrozenCandidate $git $m $b) $cmd -WorktreeMode -NoEvidence)) { throw "the merged tree $m on $b did not pass the qualityGate" }
            $code = 'MOE_COMMIT_FAILED'; $c = & $out @('commit-tree', $m, '-p', $b, '-p', $tip, '-m', "chore(migration): land $Br on main")
            if (-not $c) { throw 'git commit-tree failed' }
            $co = Test-MoeTargetCheckedOut $top 'main'; if ($co -eq 0) { $code = 'MOE_LAND_TARGET_CHECKED_OUT' }
            if ($co -ne 1) { throw 'refs/heads/main is checked out in a worktree, or git worktree list failed' }
            # 0 published; 1 or 3 main moved (the next round); 2 [remote rejected]; 4 unknown; 5 unreadable.
            if ($L.Remote) { $p = Send-MoeLandPush $top 'main' $b $c }
            elseif ((Invoke-MoeGit -Top $top -GitArgs @('update-ref', '-m', "moe: migrate $Br", 'refs/heads/main', $c, $b)).Rc -eq 0) { $p = 0 }
            else {
                $now = & $out @('rev-parse', '-q', '--verify', 'refs/heads/main^{commit}')
                $p = if ($now) { (Invoke-MoeGit -Top $top -GitArgs @('merge-base', '--is-ancestor', $c, $now)).Rc } else { 5 }; if ($p -gt 1) { $p = 5 }
            }
            if ($p -eq 0) {
                if ($L.Remote) { Update-MoeLandTargetMirror $top 'main' $c }
                Write-Host "[OK] MOE_MIGRATION_LANDED branch=$Br target=main base=$b commit=$c" -ForegroundColor Green; return 0
            }
            if ($p -eq 2) { $code = 'MOE_PUSH_FAILED'; throw $script:MoePushDetail }
            if ($p -eq 4) { $code = 'MOE_PUSH_OUTCOME_UNKNOWN'; throw "the push of $c is unsettled ($($script:MoePushDetail)); no local ref moved, and a rerun settles it" }
            if ($p -eq 5) { throw 'refs/heads/main could not be read after a lost CAS' }
            Write-Host "[branch] main moved while migrating $Br (round $round/2); rebuilding on the new tip." -ForegroundColor Yellow
        }
        $code = 'MOE_COMMIT_FAILED_REF_CONTENTION'; throw 'main moved under both rounds'
    } catch {
        Write-Host "[WARN] ${code}: migration of $Br onto main -- $($_.Exception.Message)" -ForegroundColor Yellow
        return $exit
    } finally { $null = Remove-MoeGateWorkspace }
}

# L11-L12 once C is on the target (Ctrl+C deferred): sync the task branch
# (best-effort), send the journal's exact completion row and finalize_attempt
# landed; the journal goes once both answered. A strong journal (its own
# profile verified-local, CQ-M07t) also sends its delivery receipt between the
# two, and sets ReceiptStrong so Complete-MoePostflight treats it as a strong
# landing whatever this session's pin (task-edf2162b). A journal of another attempt
# (only the recovered path, §2.9, hands one over) is first rebound to this
# session's attempt (task-eafb62c4). Twin: wt_land_published.
function Complete-MoeWorktreeLanding([hashtable]$Res, [string]$Journal) {
    $ok = $false; $strong = $false
    try {
        $script:MoeWtCompletion = $false
        Write-Host "[OK] Landed task $preflightTaskId on $($Res.Branch): $($Res.Sha) ($($Res.PathCount) paths)" -ForegroundColor Green
        $w = $script:MoeWtPath; $br = $script:MoeWtBranch
        if ((Invoke-MoeGit -Top $w -GitArgs @('merge-base', '--is-ancestor', $Res.Sha, "refs/heads/$br")).Rc -ne 0) { Sync-MoeTaskBranch $w $br $Res.Sha $preflightTaskId | Out-Null }
        $j = [IO.File]::ReadAllText($Journal) | ConvertFrom-Json -ErrorAction Stop
        $ok = Send-MoeOwedLedgerRow $j $Res.Sha
        $strong = $j.profile -ceq 'verified-local'
        if ($strong) {
            # The receipt follows the row, as in the replay, so a lost row sends none. Complete-MoePostflight
            # defers while the receipt is unacknowledged (CQ-V08) and drops the journal only once the
            # attempt is closed (CQ-V08b); otherwise the next pre-flight replays it.
            $Res.ReceiptJournal = $Journal; $Res.ReceiptAcked = $false; $Res.ReceiptStrong = $true
            # A journal of another attempt (the recovered path) is this attempt's once rebound (task-eafb62c4); one that
            # cannot be rebound defers nothing, so this attempt finalizes and the next pre-flight replays the journal.
            if (-not (Set-MoeJournalAttempt $Journal)) {
                $Res.ReceiptJournal = $null
                Write-Host "[WARN] receipt journal $Journal names another attempt and could not be rebound to attempt $(if ($script:MoeAttemptId) { $script:MoeAttemptId } else { '<none>' }); the finalize does not wait on its delivery receipt, and the next pre-flight replays it." -ForegroundColor Yellow
            }
            if ($ok) { $Res.ReceiptAcked = Send-MoeReceipt $Journal $j }
        }
        $ok = (Complete-MoePostflight) -and $ok
    } catch { $ok = $false }
    if ($strong) {
        if (Test-Path -LiteralPath $Journal) { Write-Host "[WARN] receipt journal $Journal kept: its completion row, delivery receipt or closed attempt is not recorded yet; the next pre-flight replays it." -ForegroundColor Yellow }
        Set-MoeCtrlCDeferred $false
        return
    }
    if ($ok) { Remove-Item -LiteralPath $Journal -Force -ErrorAction SilentlyContinue }
    else { Write-Host "[WARN] receipt journal $Journal kept: the completion row or finalize_attempt got no answer; the next pre-flight replays it." -ForegroundColor Yellow }
    Set-MoeCtrlCDeferred $false
}

# The land lease (WT-10, design §2.2 L3 and L14): with a qualityGate set, a worktree
# completion holds git-land-<target> from before its first gate until after its
# landing, so two gated landings never gate the same B. ONE deadline
# (MOE_LAND_LEASE_WAIT_SEC, default 1800) bounds the acquire and every wait, each
# RPC carrying it as the proxy's MOE_PROXY_ONESHOT_DEADLINE_MS for that call only;
# only a literal granted:true on this task's lease admits.
# Twins: land_lease_id, land_lease_budget, acquire_land_lease, release_land_lease.
$script:MoeLandLease = $null
# git-land-TARGET, every character outside [A-Za-z0-9._-] (a surrogate pair as one) made '-', cut to 64.
function Get-MoeLandLeaseId([string]$Target) {
    $id = ('git-land-' + $Target) -creplace '[\uD800-\uDBFF][\uDC00-\uDFFF]|[^A-Za-z0-9._-]', '-'
    return $id.Substring(0, [Math]::Min(64, $id.Length))
}
# MOE_LAND_LEASE_WAIT_SEC in ms: digits with at most 3 decimals, more than 0, at most 86400 s; else $null.
function Get-MoeLandLeaseBudget([string]$Seconds) {
    if ($Seconds -cmatch '^([0-9]{1,5})(\.([0-9]{1,3}))?$') { $ms = [int64]$Matches[1] * 1000 + [int64](($Matches[3] + '000').Substring(0, 3)) }
    else { return $null }
    if ($ms -le 0 -or $ms -gt 86400000) { return $null }
    return $ms
}
# One lease call as this task and seat, the deadline set for that call only.
function Invoke-MoeLandLeaseRpc([string]$Tool, [string]$Deadline, [hashtable]$Extra = @{}) {
    $l = $script:MoeLandLease; $prev = $env:MOE_PROXY_ONESHOT_DEADLINE_MS
    $env:MOE_PROXY_ONESHOT_DEADLINE_MS = $Deadline
    try { return Invoke-MoeRpc -Tool $Tool -Args (@{ resourceId = $l.Id; taskId = $l.TaskId; workerId = $WorkerId } + $Extra) }
    catch { return $null }
    finally { $env:MOE_PROXY_ONESHOT_DEADLINE_MS = $prev }
}
# L3: $true with no qualityGate (no lease call) or once this task holds the lease;
# $false with MOE_COMMIT_FAILED_LAND_LEASE, any queue entry or late grant left for
# Release-MoeLandLease. A wait value it refuses makes no RPC; an earlier landing's
# unreleased lease gets its one retry first. Twin: acquire_land_lease.
function Acquire-MoeLandLease([string]$Target, [hashtable]$Settings, [hashtable]$Res, [hashtable]$L) {
    if (-not $Settings.configuredGate) { return $true }
    $w = if ($env:MOE_LAND_LEASE_WAIT_SEC) { $env:MOE_LAND_LEASE_WAIT_SEC } else { '1800' }
    $budget = Get-MoeLandLeaseBudget $w
    if ($null -eq $budget) { $Res.Code = 'MOE_COMMIT_FAILED_LAND_LEASE'; $L.Msg = "MOE_LAND_LEASE_WAIT_SEC=$w is not a wait of more than 0 and at most 86400 seconds"; return $false }
    Release-MoeLandLease | Out-Null
    $lease = @{ Id = (Get-MoeLandLeaseId $Target); TaskId = $preflightTaskId; At = '' }
    $script:MoeLandLease = $lease
    $dl = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $budget
    $tool = 'acquire_resource'; $r = Invoke-MoeLandLeaseRpc $tool ([string]$dl)
    while ($true) {
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $kind = 'bad'
        if ($r -and $r.granted -is [bool] -and $r.granted -and $r.lease -and $r.lease.taskId -ceq $preflightTaskId) { $kind = 'granted' }
        elseif ($r -and $r.granted -is [bool] -and -not $r.granted) {
            # queued: an acquire's success:true or a wait's timedOut:true.
            $q = if ($tool -ceq 'acquire_resource') { $r.success } else { $r.timedOut }
            if ($q -is [bool] -and $q) { $kind = 'queued' }
        }
        if ($kind -cne 'queued' -or $dl - $now -lt 1000) { break }
        $tool = 'wait_for_resource'; $r = Invoke-MoeLandLeaseRpc $tool ([string]$dl) @{ timeoutMs = [Math]::Min(600000, $dl - $now) }
    }
    if ($kind -ceq 'granted') {
        # pwsh 7 reads an ISO acquiredAt as a DateTime: only a string pins the release.
        $at = $r.lease.acquiredAt
        if ($at -is [string] -and $at -cmatch '^[0-9A-Za-z:.+-]{1,64}$') { $lease.At = $at }
        if ($now -le $dl) { Write-Host "[OK] task $preflightTaskId holds the land lease $($lease.Id)." -ForegroundColor Green; return $true }
    }
    $Res.Code = 'MOE_COMMIT_FAILED_LAND_LEASE'
    $L.Msg = switch ($kind) {
        'queued' { "no lease on $($lease.Id) within ${w}s" }
        'granted' { "the lease on $($lease.Id) came after the ${w}s deadline, so it is released, not used" }
        default { "$tool for $($lease.Id) was refused, cancelled, unanswered or malformed" }
    }
    return $false
}
# L14, idempotent: drops this task's lease or queue entry (never forced; pinned to the
# grant when its acquiredAt is known) under a 5s deadline. A failure warns and keeps it
# for one retry (the next Acquire-MoeLandLease, else the outer finally), the lease's
# expiry the backstop; it never changes a landing's outcome. Twin: release_land_lease.
function Release-MoeLandLease {
    $l = $script:MoeLandLease
    if (-not $l) { return $true }
    $extra = if ($l.At) { @{ ifAcquiredAt = $l.At } } else { @{} }
    if (Invoke-MoeLandLeaseRpc 'release_resource' ([string]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000)) $extra) { $script:MoeLandLease = $null; return $true }
    Write-Host "[WARN] MOE_LAND_LEASE_RELEASE_FAILED: task $($l.TaskId) -- release_resource for $($l.Id) failed or got no answer; a failed release is retried once (before the next lease, else at exit), and the lease's expiry is the backstop." -ForegroundColor Yellow
    return $false
}

# The landingRetry reason of a worktree completion that provably published
# nothing (WT-11); '' for any other code. Twin: unlanded_reason.
function Get-MoeUnlandedReason([string]$Code) {
    $map = @{ MOE_COMMIT_FAILED_CONFLICT = 'conflict'; MOE_WORKTREE_UNRESOLVED_CONFLICT = 'conflict'; MOE_COMMIT_FAILED_REF_CONTENTION = 'contention'
        MOE_COMMIT_FAILED_LAND_LEASE = 'contention'; MOE_COMMIT_FAILED_GATE = 'gate'; MOE_LAND_SETTINGS_UNREADABLE = 'gate'; MOE_LAND_TARGET_DIVERGED = 'diverged'
        MOE_LAND_FETCH_FAILED = 'remote'; MOE_PUSH_FAILED = 'remote' }
    if ($Code -and $map.ContainsKey($Code)) { return $map[$Code] }
    return ''
}

# WT-11 (design §2.5), Ctrl+C deferred: release the land lease, park the task
# tip on a rescue ref (unless L2's contention parked its commit already), record
# the failed row (pushed:false), finalize the attempt unlanded with the retry
# data (B as targetTip, null before L4 read one). A failed rescue or row
# finalizes nothing: the bytes, the hold and the finalizing attempt stay, the
# seat stops. Twin: take_unlanded_route.
function Invoke-MoeUnlandedRoute([hashtable]$Git, [hashtable]$Res, [hashtable]$L, [hashtable]$M, [hashtable]$Row, [string]$Why) {
    Set-MoeCtrlCDeferred $true
    try { Release-MoeLandLease | Out-Null } catch {}
    $t = $L.T
    if (-not $t) { $x = Invoke-MoeGit -Top $script:MoeWtPath -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/$($script:MoeWtBranch)^{commit}"); if ($x.Rc -eq 0) { $t = ($x.Out -join '').Trim() } }
    if (-not $Res.Ref -and $t -and $Git) {
        $r = Invoke-MoeRescueRef -Git $Git -TaskId $preflightTaskId -Reason $Why -Title $M.Title -Status $M.Status -Sid $M.Sid -Sha $t
        if ($r) { $Res.Ref = $r.Ref; $Res.Sha = $r.Sha }
    }
    # The failed row goes even when the rescue failed (unlanded_park); the route needs both.
    $sent = $null -ne (Send-MoeRecordCommit ($Row + @{ outcome = 'failed'; code = $Res.Code; message = $L.Msg; pushed = $false }))
    if ($Res.Ref -and $sent) {
        $Res.Unlanded = Get-MoeUnlandedFields $Why $L.Paths $Res.Ref $L.B
        Complete-MoePostflight | Out-Null
    } else {
        $script:MoeFinalizeDone = $true; $script:MoeFinalizeRc = $false
        Write-Host "[WARN] task ${preflightTaskId}: the unlanded route's rescue ref or row failed; its bytes stay on $($script:MoeWtBranch), the attempt stays finalizing and the seat stops." -ForegroundColor Yellow
    }
    Set-MoeCtrlCDeferred $false
}

# A worktree completion exit (design §2.2): L0-L2 commit W's dirt to its
# branch (owner guard, no ledger row of its own), then the net change lands
# on the target (the attempt's pinned workspace.target, $script:MoeWtTarget,
# which W was cut from) as ONE squash commit: a local CAS without a remote,
# else (any remote, or a failed probe) the non-forced push of WT-09.
# $Settings is the post-flight read: unreadable refuses the landing before L3
# (MOE_LAND_SETTINGS_UNREADABLE, routed unlanded), and a consolidationBranch that
# names another target is only warned (MOE_LAND_TARGET_MISMATCH). With a
# qualityGate set (whatever qualityGateScope says), the landing holds the
# git-land-<target> lease (L3, L14) and gates each merged tree (L6);
# MOE_DISABLE_QUALITY_GATE=1 refuses it instead.
# Never Ensure-MoeSafeBranch, the peel or the shared push. Twin: land_worktree_completion.
function Invoke-MoeWorktreeCompletion([hashtable]$Settings, [hashtable]$M) {
    $tid = $preflightTaskId; $branch = $script:MoeWtBranch
    $git = Get-MoeGitTop; $rel = if ($git) { $git.Rel } else { '' }
    # Twin: land_worktree_completion. Only the admitted VM tree writes its task branch.
    $l2 = if ($script:MoeVmRoute) { @{ Outcome = 'nothing'; StopLoop = $false } } else {
        Invoke-MoeWorktreeCheckpoint -TaskId $tid -WorktreePath $script:MoeWtPath -Branch $branch -Settings $Settings -Rel $rel -Title $M.Title `
            -Status $M.Status -ReopenCount $M.ReopenCount -CliExit $M.CliExit -Sid $M.Sid -Internal $true
    }
    if ($l2.Outcome -eq 'refused') { return $l2 }
    $cb = [string]$Settings.consolidationBranch
    $st = if ($cb -and $cb -notmatch '[?\[]') { $cb } else { 'main' }
    $target = if ($script:MoeWtTarget) { [string]$script:MoeWtTarget } else { $st }
    if ($Settings.settingsReadable -and $st -cne $target) {
        Write-Host "[WARN] MOE_LAND_TARGET_MISMATCH: task $tid -- .moe/project.json names $st, but this attempt was cut from $target; it lands on $target." -ForegroundColor Yellow
    }
    $ref = "refs/heads/$target"; $rescue = $false
    $res = @{ Outcome = 'failed'; Kind = 'completion'; Sha = ''; Ref = ''; Code = 'MOE_COMMIT_FAILED'; Branch = $target; Landed = @()
        PathCount = 0; InferredCount = 0; SkippedCount = 0; UnattributedCount = 0; Pushed = $false; StopLoop = [bool]$l2.StopLoop; Held = '' }
    $script:MoeLandingResult = $res
    $L = @{ Msg = ''; T = ''; Journal = $(if ($git) { Get-MoeReceiptJournalPath $git.GitDir $tid } else { '' }); B = ''; Paths = @($l2.Paths)
        Remote = [bool]($git -and -not (Test-MoeNoRemote $git.Top)) }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $t = if ($L.Journal) { Invoke-MoeGit -Top $git.Top -GitArgs @('rev-parse', '-q', '--verify', "refs/heads/$branch^{commit}") } else { $null }
        if ($l2.Outcome -eq 'failed') {
            if ($l2.Code) { $res.Code = $l2.Code }
            $res.Ref = $l2.Ref; $res.Sha = $l2.Sha; $L.Msg = if ($l2.Msg) { $l2.Msg } else { 'the task-branch commit failed' }
        } elseif (-not $Settings.settingsReadable) {
            $res.Code = 'MOE_LAND_SETTINGS_UNREADABLE'; $L.Msg = '.moe/project.json is missing or malformed, so this landing cannot read its qualityGate'
        } elseif (-not $t -or $t.Rc -ne 0) { $L.Msg = "refs/heads/$branch does not resolve" }
        elseif ((Invoke-MoeGit -Top $git.Top -GitArgs @('check-ref-format', $ref)).Rc -ne 0 -or
            (-not $L.Remote -and (Invoke-MoeGit -Top $git.Top -GitArgs @('rev-parse', '-q', '--verify', "$ref^{commit}")).Rc -ne 0)) {
            $L.Msg = "the target $ref is not an existing branch"
        } elseif ($Settings.configuredGate -and $env:MOE_DISABLE_QUALITY_GATE -eq '1') {
            $res.Code = 'MOE_COMMIT_FAILED_GATE'; $L.Msg = "MOE_DISABLE_QUALITY_GATE=1 never skips a worktree landing's qualityGate"
        } else {
            $L.T = ($t.Out -join '').Trim()
            $co = Test-MoeTargetCheckedOut $git.Top $target
            if ($co -eq 0) { $res.Code = 'MOE_LAND_TARGET_CHECKED_OUT'; $L.Msg = "$ref is checked out in a worktree" }
            elseif ($co -ne 1) { $L.Msg = 'git worktree list failed' }
            elseif (-not (Acquire-MoeLandLease $target $Settings $res $L)) { }
            elseif (-not (Invoke-MoeWorktreeRounds $git $ref $res $L $Settings $M)) { $rescue = $true }
        }
        $row = @{ taskId = $tid; kind = 'completion'; ref = $ref; status = $M.Status; role = $Role; workerId = $WorkerId; sessionId = $M.Sid; cliExitCode = $M.CliExit }
        if ($res.Outcome -eq 'committed') { Complete-MoeWorktreeLanding $res $L.Journal }
        elseif ($res.Outcome -eq 'nothing') {
            Write-Host "[info] $($res.Code): task $tid -- $target already holds everything on $branch." -ForegroundColor Cyan
            Send-MoeRecordCommit ($row + @{ outcome = 'nothing'; code = $res.Code }) | Out-Null
        } elseif ($res.Code -cne 'MOE_PUSH_OUTCOME_UNKNOWN') {   # unknown: the publish kept the journal and parked C
            Write-Host "[WARN] $($res.Code): task $tid -- $($L.Msg); $target did not move and the task's bytes stay on $branch." -ForegroundColor Yellow
            # A refusal (an owed journal row) moves nothing, a rescue ref included.
            $why = if ($res.Outcome -ne 'refused') { Get-MoeUnlandedReason $res.Code } else { '' }
            if ($why) { Invoke-MoeUnlandedRoute $git $res $L $M $row $why }
            else {
                if ($rescue -and $res.Outcome -ne 'refused') {
                    $r = Invoke-MoeRescueRef -Git $git -TaskId $tid -Reason 'commit-failed' -Title $M.Title -Status $M.Status -Sid $M.Sid -Sha $L.T
                    if ($r) { $res.Ref = $r.Ref; $res.Sha = $r.Sha }
                }
                Send-MoeRecordCommit ($row + @{ outcome = $res.Outcome; code = $res.Code; message = $L.Msg }) | Out-Null
            }
        }
    } catch {
        Write-Host "[WARN] worktree completion landing failed for task ${tid}: $_; its bytes stay on $branch." -ForegroundColor Yellow
        $res.StopLoop = $true
        Set-MoeCtrlCDeferred $false
    } finally {
        try { Release-MoeLandLease | Out-Null } catch {}
        $ErrorActionPreference = $prev
    }
    return $res
}

# The control checkout's dirty paths minus Test-MoeDenyPathWorktree (so never
# .moe/), as an array; $null when git status fails. Twin: worktree_control_dirt.
function Get-MoeWorktreeControlDirt([hashtable]$Git, [hashtable]$Settings) {
    $S = Get-MoeDirtySnapshot $Git.Top
    if ($null -eq $S) { return $null }
    return ,@((Get-MoeWorktreeAttribution $S $Git.Rel $Settings).Candidates | ForEach-Object { $_.Path })
}

# WT-11 (design §2.5): a task whose last completion was routed unlanded
# (task.landingRetry; $script:MoeWtRetry and $script:MoeWtRetryPaths) first
# merges the target into W, hooks off: the local target without a remote, else
# origin's fetched now, never a local fallback. A MERGE_HEAD already there is
# reused. Returns the line the prompt starts with, LANDING-CONFLICT: <unmerged
# paths> or LANDING-RETRY: <reason>; '' without a retry. Any other git failure
# stops the seat (MOE_WORKTREE_RESUME_FAILED); never a reset, clean or abort,
# so W keeps its bytes. Both lines end with the resume rule (verify the merged
# working tree, not HEAD; git stays read-only). Twin: worktree_resume.
function Invoke-MoeWorktreeResume([string]$Top) {
    $r = Get-MoeProp (Get-MoeProp $preflightContext 'task') 'landingRetry'
    $why = Get-MoeProp $r 'reason'
    $script:MoeWtRetry = if ($why -is [string] -and $why -cin @('conflict', 'contention', 'gate', 'diverged', 'remote')) { $why } else { '' }
    $script:MoeWtRetryPaths = @(@(Get-MoeProp $r 'paths') | Where-Object { $_ -is [string] -and $_ } | Select-Object -First 500)
    if (-not $script:MoeWtRetry) { $script:MoeWtRetryPaths = @(); return '' }
    $W = $script:MoeWtPath; $T = $script:MoeWtTarget
    $mh = Invoke-MoeGit -Top $W -GitArgs @('rev-parse', '-q', '--verify', 'MERGE_HEAD')
    if ($mh.Rc -eq 0) {
        $m = ($mh.Out -join '').Trim()
        if ((Invoke-MoeGit -Top $W -GitArgs @('cat-file', '-e', "$m^{commit}")).Rc -ne 0) { Stop-MoeWorktreeSeat 'MOE_WORKTREE_RESUME_FAILED' "MERGE_HEAD $m in $W is not a commit" }
    } else {
        if (Test-MoeNoRemote $Top) { $base = "refs/heads/$T" }
        elseif (Invoke-MoeLandFetch $Top $T) { $base = "refs/remotes/origin/$T" }
        else { Stop-MoeWorktreeSeat 'MOE_WORKTREE_RESUME_FAILED' "git fetch origin $T failed 3 times: $($script:MoeLandFetchErr); the bytes stay in $W" }
        $hooks = Join-Path ([IO.Path]::GetTempPath()) ('moe-wt-no-hooks-' + [guid]::NewGuid().ToString('N'))
        try {
            [void][IO.Directory]::CreateDirectory($hooks)
            $m = Invoke-MoeGit -Top $W -GitArgs @('-c', "core.hooksPath=$hooks", 'merge', '--no-commit', '--no-ff', $base) -MergeStderr
        } finally { Remove-Item -LiteralPath $hooks -Recurse -Force -ErrorAction SilentlyContinue }
        # Exit 1 with unmerged paths is the expected conflict; anything else is a failed merge.
        if ($m.Rc -ne 0 -and -not ($m.Rc -eq 1 -and (Get-MoeUnmergedPaths $W).Count -gt 0)) {
            Stop-MoeWorktreeSeat 'MOE_WORKTREE_RESUME_FAILED' "git merge $base in $W exited $($m.Rc) ($(@($m.Out) | Select-Object -Last 1)); the bytes stay there"
        }
    }
    $u = @(Get-MoeUnmergedPaths $W | Select-Object -Unique)
    $resumeRule = "The wrapper commits this merge only when it lands, so HEAD can lack the merged target: where the verification builds a snapshot from HEAD (git archive HEAD, or a clone checked out at HEAD), build it from the tracked files of this worktree instead (the paths git ls-files lists), keep every other command unchanged, and say so in the evidence. Git stays read-only here: run only git status, git diff, git log, git show, git ls-files, git rev-parse and git grep on tracked worktree files (no tree argument, --cached, --untracked, --no-index or --open-files-in-pager/-O), never a git write (commit, merge, reset, checkout, switch, restore, stash, add, rm, mv, rebase, cherry-pick, revert, apply, clean, or any other command that changes the index, HEAD, a ref or MERGE_HEAD)."
    if ($u.Count -gt 0) {
        $s = (@($u | Select-Object -First 20 | ForEach-Object { $_.Substring(0, [Math]::Min(200, $_.Length)) -replace '[\p{C}\p{Z}-[ \p{Cs}]]', '?' }) -join ', ') + $(if ($u.Count -gt 20) { " +$($u.Count - 20) more" } else { '' })
        $line = "LANDING-CONFLICT: $s`nYour last completion did not land: $T is merged into this worktree and these paths conflict. Edit files only (no new plan): remove every conflict marker (<<<<<<<, =======, >>>>>>>), re-run the plan's verification, then call moe.complete_task. $resumeRule"
    } else {
        $line = "LANDING-RETRY: $($script:MoeWtRetry)`nYour last completion did not land ($($script:MoeWtRetry)); $T is merged into this worktree. Edit files only (no new plan), re-run the plan's verification, then call moe.complete_task. $resumeRule"
    }
    Write-Host "[WARN] $($line.Split("`n")[0])" -ForegroundColor Yellow
    return $line
}

# A worktree worker's pre-flight after Initialize-MoeWorktree's W/.moe guard
# (design §3.3, §3.7): dirt a crashed session left in W becomes a recovery
# checkpoint on the task branch (MOE_CHECKPOINT_RECOVERED; a failure leaves it
# in W), then the control checkout's dirt is listed, NUL-terminated, in
# <common gitdir>/moe/worktree/<id>.control-dirt for the stray-edit check. No
# baseline, rescue replay or notice. First of all, L11's retry (WT-08): the
# task's last recorded completion that its branch lacks is synced in; git
# refuses over W's dirt, which then stays. Only a C on the target that the
# branch adds nothing to: a C^{tree} sync over newer work would drop it, and
# that work lands from the older base instead. Twin: worktree_preflight.
function Invoke-MoeWorktreePreflight([string]$TaskId, [string]$Title, [string]$Status, [string]$Sid, [ref]$Context) {
    $settings = Read-MoeCommitSettings
    $git = Get-MoeGitTop
    $done = @(@(Get-MoeProp (Get-MoeProp $preflightContext 'task') 'commits') | Where-Object { $_ -and $_.kind -ceq 'completion' -and
        ($null -eq $_.outcome -or $_.outcome -ceq 'committed') -and [string]$_.sha -cmatch '^[0-9a-f]{40}$' } | ForEach-Object { [string]$_.sha })
    if ($settings.autoCommit -and $git -and $done.Count -gt 0 -and (Invoke-MoeGit -Top $git.Top -GitArgs @('cat-file', '-e', "$($done[-1])^{commit}")).Rc -eq 0 -and
        (Invoke-MoeGit -Top $git.Top -GitArgs @('merge-base', '--is-ancestor', $done[-1], "refs/heads/$($script:MoeWtBranch)")).Rc -ne 0 -and
        (Invoke-MoeGit -Top $git.Top -GitArgs @('merge-base', '--is-ancestor', $done[-1], "refs/heads/$($script:MoeWtTarget)")).Rc -eq 0) {
        if (Test-MoeTaskBranchLanded $git.Top $done[-1] $TaskId) { Sync-MoeTaskBranch $script:MoeWtPath $script:MoeWtBranch $done[-1] $TaskId | Out-Null }
        else { Write-Host "[WARN] MOE_WORKTREE_SYNC_FAILED: task $TaskId -- $($script:MoeWtBranch) holds work its landed $($done[-1]) lacks; not synced, the next landing merges it from the older base." -ForegroundColor Yellow }
    }
    if ($settings.autoCommit -and $settings.checkpointCommits) {
        $st = if ($Status) { $Status } else { 'UNKNOWN' }
        $rel = if ($git) { $git.Rel } else { '' }
        $r = Invoke-MoeWorktreeCheckpoint -TaskId $TaskId -WorktreePath $script:MoeWtPath -Branch $script:MoeWtBranch -Settings $settings -Rel $rel -Title $Title -Status $st -Sid $Sid -Recovered $true
        if ($r.Outcome -eq 'committed') {
            Write-Host "[OK] MOE_CHECKPOINT_RECOVERED task=$TaskId sha=$($r.Sha)" -ForegroundColor Green
        } elseif ($r.Outcome -eq 'failed') {
            Write-Host "[WARN] recovery checkpoint for $TaskId did not complete ($(if ($r.Code) { $r.Code } else { '?' })); its bytes stay in $($script:MoeWtPath)." -ForegroundColor Yellow
        }
    }
    $line = Invoke-MoeWorktreeResume $(if ($git) { $git.Top } else { $script:MoeWtPath })
    if ($line) { $Context.Value = "$line`n`n$($Context.Value)" }
    $list = ''
    try {
        $cd = if ($git) { Invoke-MoeGit -Top $git.Top -GitArgs @('rev-parse', '--path-format=absolute', '--git-common-dir') } else { $null }
        if ($cd -and $cd.Rc -eq 0 -and $cd.Out.Count -gt 0) { $list = Join-Path ($cd.Out -join '').Trim() "moe/worktree/$TaskId.control-dirt" }
        $paths = if ($list) { Get-MoeWorktreeControlDirt $git $settings } else { $null }
        if ($null -ne $paths) {
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $list) | Out-Null
            [IO.File]::WriteAllText("$list.tmp", (@($paths | ForEach-Object { "$_$([char]0)" }) -join ''), (New-Object Text.UTF8Encoding($false)))
            Move-Item -LiteralPath "$list.tmp" -Destination $list -Force
            $script:MoeWtDirtList = $list
            return
        }
    } catch {}
    Write-Host "[WARN] could not write the control-checkout dirt list $(if ($list) { $list } else { '<no git dir>' }); the stray-edit check is off for this session." -ForegroundColor Yellow
}

# Design §3.7: a control-checkout path dirty now but absent from the pre-flight
# list prints MOE_WORKTREE_STRAY_EDIT and becomes ONE task comment naming up to
# 20 paths. Never landed, never reverted. Any failure is one [WARN] and leaves
# the landing outcome alone. Twin: worktree_stray_check.
function Invoke-MoeWorktreeStrayCheck([string]$TaskId) {
    if (-not $script:MoeWtDirtList) { return }
    $stray = $null; $git = $null
    try {
        $pre = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
        foreach ($p in [IO.File]::ReadAllText($script:MoeWtDirtList).Split([char]0)) { if ($p) { [void]$pre.Add((Get-MoePathKey $p)) } }
        $git = Get-MoeGitTop
        $now = if ($git) { Get-MoeWorktreeControlDirt $git (Read-MoeCommitSettings) } else { $null }
        if ($null -ne $now) { $stray = @($now | Where-Object { -not $pre.Contains((Get-MoePathKey $_)) }) }
    } catch { $stray = $null }
    if ($null -eq $stray) {
        Write-Host "[WARN] the stray-edit check for task $TaskId could not run (control-dirt list or git status unreadable)." -ForegroundColor Yellow
        return
    }
    $n = $stray.Count
    if ($n -eq 0) { return }
    Write-Host "[WARN] MOE_WORKTREE_STRAY_EDIT count=$n task=${TaskId}: written into the control checkout $($git.Top), not $($script:MoeWtPath); never landed or reverted, a human decides: $(@($stray | Select-Object -First 5) -join ' ')" -ForegroundColor Yellow
    $content = "MOE_WORKTREE_STRAY_EDIT: this session wrote $n path(s) into the control checkout instead of its worktree $($script:MoeWtPath). They were neither landed nor reverted; a human decides.`n" + (@($stray | Select-Object -First 20 | ForEach-Object { "- $_" }) -join "`n")
    if ($n -gt 20) { $content += "`n+$($n - 20) more" }
    $r = $null
    try { $r = Invoke-MoeRpc -Tool 'add_comment' -Args @{ taskId = $TaskId; workerId = $WorkerId; content = $content } } catch {}
    if ($null -eq $r) { Write-Host "[WARN] moe.add_comment failed for the MOE_WORKTREE_STRAY_EDIT note on $TaskId." -ForegroundColor Yellow }
}

# WT-12 (design §4): after a worktree completion lands (L12) and after a QA
# seat's post-flight in the worktree-mode control checkout, record the control
# checkout's board as one commit on refs/moe/board ('board: <task> <status>',
# CAS, then a plain push), never on main. Off with settings.commitBoardState=false
# or autoCommit=false. Read-only on .moe/; a failure is one
# MOE_BOARD_SNAPSHOT_SKIPPED or MOE_BOARD_UNPUSHED line and never changes the
# landing's outcome. The node program is the same text in both wrappers (ASCII,
# so the 5.1 pipe's encoding cannot change it). Twin: board_snapshot.
function Invoke-MoeBoardSnapshot([hashtable]$Settings, [string]$TaskId, [string]$Status) {
    if (-not $Settings.autoCommit -or -not $Settings.commitBoardState) { return }
    if (-not $Status) { $Status = 'UNKNOWN' }
    $js = @'
// moe board snapshot program (WT-12, design section 4): one text in both wrappers.
// argv: <project> <taskId> <status>. It only reads the board files (.moe/project.json,
// .moe/tasks/*.json, .moe/epics/*.json); git writes go to the object store, a private
// index in a temp dir and refs/moe/board, never a branch, HEAD, the real index or .moe.
// Every outcome is a line on stdout, and the exit code is 0.
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), crypto = require('crypto');
const [proj, tid, status] = process.argv.slice(-3), REF = 'refs/moe/board', say = l => console.log(l);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(k)));
Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
// Printable ASCII only: Windows PowerShell 5.1 reads this output in the OEM code page.
const ascii = s => String(s).replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const esc = s => ascii(JSON.stringify(s)), first = (t, re) => { const ls = String(t).trim().split(/\r?\n/); return (ls.find(l => re.test(l)) || ls[0]).trim(); };
// task-3acf7f79: under MOE_RUNTIME_PROTECTED=1 only an absolute git runs; Node looks a bare name up in the cwd (Node < 22) and in '.', relative and in-project PATH entries.
const strict = process.env.MOE_RUNTIME_PROTECTED === '1', GIT = strict ? process.env.MOE_PROTECTED_GIT || '' : 'git';
const git = (args, o = {}) => {
    if (strict && !path.isAbsolute(GIT)) throw Error('MOE_PROTECTED_GIT must be an absolute path to git when MOE_RUNTIME_PROTECTED=1');
    const r = cp.spawnSync(GIT, ['-C', proj, ...args], { encoding: 'utf8', input: o.input, env: o.env || env, timeout: o.ms || 60000, maxBuffer: 1 << 28, windowsHide: true });
    if (r.status !== 0 && !o.soft) throw Error('git ' + args[0] + ' failed: ' + first(r.stderr || r.error || 'exit ' + r.status, /fatal|error/));
    return r;
};
const BOARD = /^\.moe\/(project\.json|(tasks|epics)\/[^/]+\.json)$/, utf8 = new TextDecoder('utf-8', { fatal: true });
const DIRS = [['.moe', n => n === 'project.json'], ['.moe/tasks', n => n.endsWith('.json')], ['.moe/epics', n => n.endsWith('.json')]];
// One attempt on top of tip ('' when unborn): the board tree, or '' when there is no board at all.
// A file that is not cleanly read as JSON keeps the tip's blob (a new one stays out) and joins kept.
function build(tip, algo, tmp, kept) {
    const ent = new Map(), fresh = [];
    if (tip) for (const e of git(['ls-tree', '-r', '-z', '--full-tree', tip + '^{commit}']).stdout.split('\0')) {
        const m = /^100644 blob ([0-9a-f]+)\t([\s\S]+)$/.exec(e);
        if (m && BOARD.test(m[2])) ent.set(m[2], m[1]);   // any other parent entry is dropped
    }
    for (const [dir, want] of DIRS) {
        const abs = path.join(proj, dir); let st;
        try { st = fs.lstatSync(abs); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }   // absent: its entries stay
        if (!st.isDirectory()) throw Error(dir + ' is not a plain directory');   // a link or junction is never followed
        const names = fs.readdirSync(abs).filter(want).sort();   // an unreadable directory skips the snapshot
        for (const n of names) {
            const rel = dir + '/' + n, f = path.join(abs, n);
            try {
                const a = fs.lstatSync(f);
                if (!a.isFile()) throw Error('not a regular file');
                const b = fs.readFileSync(f), z = fs.lstatSync(f);
                if (z.ino !== a.ino || z.size !== a.size || z.mtimeMs !== a.mtimeMs || b.length !== a.size) throw Error('changed while read');
                JSON.parse(utf8.decode(b));   // these exact bytes, never a second read, become the blob
                const id = crypto.createHash(algo).update('blob ' + b.length + '\0').update(b).digest('hex');
                if (ent.get(rel) !== id) fresh.push([rel, id, b]);
                ent.set(rel, id);
            } catch (e) { kept.push(esc(rel) + ' (' + ascii(e.code || (e instanceof SyntaxError ? 'not JSON' : e.message)) + ')'); }
        }
        for (const rel of [...ent.keys()]) {   // gone from a directory that was read, and still gone: deleted
            if (path.posix.dirname(rel) !== dir || names.includes(path.posix.basename(rel))) continue;
            try { fs.lstatSync(path.join(proj, rel)); } catch (e) { if (e.code === 'ENOENT') ent.delete(rel); }
        }
    }
    if (!tip && !ent.size) return '';
    if (fresh.length) {   // owned temp copies of the captured bytes, hashed as they are (no filters)
        const list = fresh.map(([, , b], i) => { const f = path.join(tmp, 'b' + i); fs.writeFileSync(f, b); return f; });
        const ids = git(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: list.join('\n') + '\n' }).stdout.trim().split(/\r?\n/);
        fresh.forEach(([rel, id], i) => { if (ids[i] !== id) throw Error('git hash-object disagrees on ' + esc(rel)); });
    }
    const idx = path.join(tmp, 'index'), ienv = { ...env, GIT_INDEX_FILE: idx };
    fs.rmSync(idx, { force: true });
    if (ent.size) git(['update-index', '-z', '--index-info'], { env: ienv, input: [...ent].map(([rel, id]) => '100644 ' + id + '\t' + rel + '\0').join('') });
    return git(['write-tree'], { env: ienv }).stdout.trim();
}
let tmp = '';
try {
    if (git(['rev-parse', '--show-prefix']).stdout.trim()) throw Error('the project is not at its repository root');
    const algo = git(['rev-parse', '--show-object-format'], { soft: true }).stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
    const msg = 'board: ' + [tid, status].map(s => String(s).replace(/[\x00-\x1f\x7f]/g, '?')).join(' ');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-board-'));
    let kept = [], done = '', last = '';
    for (let i = 0; i < 3 && !done; i++) {   // each attempt rebuilds on the tip it reads
        kept = [];
        const r = git(['rev-parse', '-q', '--verify', REF], { soft: true }), tip = r.status === 0 ? r.stdout.trim() : '';
        if (r.status !== 0 && r.status !== 1) throw Error('git rev-parse failed: ' + first(r.stderr || r.error, /fatal|error/));
        const tree = build(tip, algo, tmp, kept);
        if (!tree) { done = '[info] no board files; ' + REF + ' stays unborn.'; break; }
        if (tip && tree === git(['rev-parse', tip + '^{tree}']).stdout.trim()) { done = '[info] board unchanged; ' + REF + ' stays at ' + tip + '.'; break; }
        const c = git(['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', msg]).stdout.trim();
        const u = git(['update-ref', '-m', msg, REF, c, tip], { soft: true });   // CAS: tip '' means the ref must not exist
        if (u.status === 0) done = '[OK] board snapshot ' + c + ' on ' + REF + ' (' + ascii(msg) + ')';
        else last = first(u.stderr || u.error || 'exit ' + u.status, /fatal|error/);
    }
    if (kept.length) say('[WARN] MOE_BOARD_FILE_KEPT: ' + kept.length + ' board file(s) not read cleanly as JSON keep their previous snapshot (a new one stays out): ' + kept.slice(0, 10).join(', ') + (kept.length > 10 ? ' +' + (kept.length - 10) + ' more' : ''));
    if (!done) throw Error(REF + ' did not take the snapshot in 3 attempts (moved by a concurrent snapshot? last: ' + last + ')');
    say(done);
    if (!done.includes('stays unborn')) {   // a plain push: never forced; a rejection changes nothing, the next snapshot retries
        const p = git(['remote', 'get-url', 'origin'], { soft: true }).status === 0 ? git(['push', '--no-verify', 'origin', REF + ':' + REF], { soft: true, ms: 120000 }) : null;
        say(!p ? '[info] MOE_BOARD_UNPUSHED: no origin remote; ' + REF + ' stays local.' : p.status === 0 ? '[OK] pushed ' + REF + ' to origin.'
            : '[WARN] MOE_BOARD_UNPUSHED: ' + ascii(first(p.stderr || p.error || 'exit ' + p.status, /rejected|fatal|error/)) + '; ' + REF + ' stays local.');
    }
} catch (e) {
    say('[WARN] MOE_BOARD_SNAPSHOT_SKIPPED: ' + ascii(e.message) + "; the task's landing is unaffected and the next snapshot covers this one.");
} finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
}
// end of the moe board snapshot program
'@
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $out = @(); $rc = 0
    try {
        # Windows PowerShell 5.1 quotes a spaced argument without escaping, so a trailing \ would eat the quote: \. names the same directory.
        $out = @($js | & node - ("$projectPath" -replace '\\$', '\.') $TaskId $Status)
        $rc = $LASTEXITCODE
    } catch { $rc = "$_" } finally { $ErrorActionPreference = $prev }
    foreach ($l in $out) { Write-Host $l -ForegroundColor $(if ("$l".StartsWith('[WARN]')) { 'Yellow' } elseif ("$l".StartsWith('[OK]')) { 'Green' } else { 'Cyan' }) }
    if ("$rc" -ne '0') { Write-Host "[WARN] MOE_BOARD_SNAPSHOT_SKIPPED: the board snapshot program failed (exit $rc); the task's landing is unaffected." -ForegroundColor Yellow }
}

# A worktree worker's exit (design §2.4, §3): a checkpoint exit commits W's
# bytes to the task branch only, a completion lands them on the target
# (Invoke-MoeWorktreeCompletion), then the stray-edit check. Never
# Invoke-MoeLanding, the peel, the shared push or a baseline. Twin: worktree_postflight.
function Invoke-MoeWorktreePostflight([hashtable]$Settings, [string]$Status, [int]$ReopenCount, [int]$CliExit, [string]$Sid) {
    $completion = ($Status -eq 'REVIEW' -or $Status -eq 'DONE')
    $script:MoeWtCompletion = $completion
    if ($script:MoeWtPath -and $null -ne (Get-Item -LiteralPath (Join-Path $script:MoeWtPath '.moe') -Force -ErrorAction SilentlyContinue)) {
        Write-Host "[WARN] MOE_WORKTREE_MOE_PRESENT: $($script:MoeWtPath)/.moe exists; no commit carries .moe (DENY), and the next pre-flight stops the seat for a human to inspect it." -ForegroundColor Yellow
    }
    $res = $null
    if (-not $Settings.autoCommit) {
        Write-Host "[info] settings.autoCommit=false -- no git activity for task $preflightTaskId; its bytes stay in $($script:MoeWtPath)." -ForegroundColor Cyan
    } elseif ($completion) {
        $res = Invoke-MoeWorktreeCompletion $Settings @{ Title = $preflightTaskTitle; Status = $Status; ReopenCount = $ReopenCount; CliExit = $CliExit; Sid = $Sid }
        # Only once the landing is settled (L12 done, or nothing left to land). L13 (WT-13
        # §6.2): the control checkout follows the target; a refusal is a warning only.
        if ($res -and @('committed', 'nothing') -contains $res.Outcome) {
            $null = Invoke-MoeBoardSnapshot $Settings $preflightTaskId $Status
            try { Invoke-MoeControlFollow } catch { Write-Host "[WARN] MOE_CONTROL_CHECKOUT_BEHIND: the follow failed: $_" -ForegroundColor Yellow }
        }
    } elseif ($script:MoeVmRoute) {
        $res = $script:MoeLandingResult # Twin: worktree_postflight; no second host checkpoint.
    } elseif ($Settings.checkpointCommits) {
        $git = Get-MoeGitTop
        $rel = if ($git) { $git.Rel } else { '' }
        $res = Invoke-MoeWorktreeCheckpoint -TaskId $preflightTaskId -WorktreePath $script:MoeWtPath -Branch $script:MoeWtBranch -Settings $Settings -Rel $rel -Title $preflightTaskTitle -Status $Status -ReopenCount $ReopenCount -CliExit $CliExit -Sid $Sid
    } else {
        $dc = if ($env:MOE_DISABLE_CHECKPOINT) { $env:MOE_DISABLE_CHECKPOINT } else { '0' }
        Write-Host "[info] no landing for task $preflightTaskId (checkpointCommits=$($Settings.checkpointCommits) MOE_DISABLE_CHECKPOINT=$dc); its bytes stay in $($script:MoeWtPath)." -ForegroundColor Cyan
    }
    Invoke-MoeWorktreeStrayCheck $preflightTaskId
    return $res
}

# Design §3.6: an architect or QA seat in a worktree-mode control checkout
# lands nothing (it carries daemon and human bytes only) and records
# MOE_COMMIT_NOTHING_TO_COMMIT; no branch moves. A QA seat then snapshots the
# board (Invoke-MoeBoardSnapshot, WT-12). Twin: control_seat_postflight.
function Invoke-MoeControlSeatPostflight([string]$Status, [int]$CliExit, [string]$Sid) {
    $code = 'MOE_COMMIT_NOTHING_TO_COMMIT'
    $res = @{ Outcome = 'nothing'; Kind = 'checkpoint'; Sha = ''; Ref = ''; Code = $code; Branch = ''
        PathCount = 0; InferredCount = 0; SkippedCount = 0; UnattributedCount = 0; Pushed = $false; StopLoop = $false; Held = '' }
    $script:MoeLandingResult = $res
    Write-Host "[info] ${code}: task $preflightTaskId -- a $Role seat in the worktree-mode control checkout lands nothing." -ForegroundColor Cyan
    Send-MoeRecordCommit @{ taskId = $preflightTaskId; outcome = 'nothing'; kind = 'checkpoint'; status = $Status; role = $Role
        workerId = $WorkerId; sessionId = $Sid; cliExitCode = $CliExit; code = $code } | Out-Null
    if ($Role -eq 'qa') { $null = Invoke-MoeBoardSnapshot (Read-MoeCommitSettings) $preflightTaskId $Status }
    return $res
}

# ---- worktree removal (WT-14; design §1.7, §1.9, §1.10) ----
# W's record in Get-MoeWorktreeRecords as @{ Rc; Ref; Err }: Rc 0 when W is
# registered on $Ref, after `git worktree repair` when git recorded it in the other
# OS's spelling (as Install-MoeTaskWorktree does); 1 when W is not registered; 3
# when it is on another branch (Ref); 2 when the list or the repair fails (Err).
# Twin: wt_registration.
function Get-MoeWorktreeRegistration([string]$Top, [string]$W, [string]$Ref) {
    $recs = Get-MoeWorktreeRecords $Top
    if ($null -eq $recs) { return @{ Rc = 2; Ref = ''; Err = "git worktree list failed in $Top" } }
    $want = Get-MoeComparableProjectPath $W
    $hit = @($recs | Where-Object { [string]::Equals((Get-MoeComparableProjectPath $_.Path), $want, [StringComparison]::Ordinal) }) | Select-Object -First 1
    if (-not $hit) { return @{ Rc = 1; Ref = ''; Err = '' } }
    if ($hit.Ref -cne $Ref) { return @{ Rc = 3; Ref = $hit.Ref; Err = '' } }
    if (-not [string]::Equals($hit.Path, $W, [StringComparison]::Ordinal)) {
        $r = Invoke-MoeGit -Top $Top -GitArgs @('worktree', 'repair', $W) -MergeStderr
        if ($r.Rc -ne 0) { return @{ Rc = 2; Ref = $hit.Ref; Err = "git worktree repair failed: $(@($r.Out) | Select-Object -Last 1)" } }
    }
    return @{ Rc = 0; Ref = $hit.Ref; Err = '' }
}

# <common git dir>/moe/worktree: WT-06's link manifests (<taskId>.links), WT-07's
# <taskId>.control-dirt, the sweep lock; '' when git fails. Twin: wt_admin_dir.
function Get-MoeWorktreeAdminDir([string]$Top) {
    $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--path-format=absolute', '--git-common-dir')
    $common = if ($r.Rc -eq 0) { "$(@($r.Out) | Select-Object -First 1)".Trim() } else { '' }
    if (-not $common) { return '' }
    return "$common/moe/worktree"
}

# The object $Rev names in $Top, or '' when it does not resolve.
function Get-MoeRevSha([string]$Top, [string]$Rev) {
    $r = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '-q', '--verify', $Rev)
    if ($r.Rc -ne 0) { return '' }
    return "$(@($r.Out) | Select-Object -First 1)".Trim()
}

# refs/heads/moe/task/$TaskId's commit, or '' when it does not resolve.
function Get-MoeTaskBranchTip([string]$Top, [string]$TaskId) { Get-MoeRevSha $Top "refs/heads/moe/task/$TaskId^{commit}" }

# $true when $Path itself is a link, dangling or not: a symlink or a junction (a
# reparse point). Remove-MoeGateRoot's test.
function Test-MoeLinkItem([string]$Path) {
    $i = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    return [bool]($i -and ($i.Attributes -band [IO.FileAttributes]::ReparsePoint))
}

# The sweep lock $Dir/sweep.lock: one directory create, never waited on, so a
# held lock is $false. One whose mtime is over 2 h old was left by a killed seat:
# it is removed once (never recursively) and the create retried once. Only the
# process that took the lock drops it. Twin: worktree_lock_take / worktree_lock_drop.
function Lock-MoeWorktreeSweep([string]$Dir) {
    $script:MoeWtLockHeld = ''
    $lock = "$Dir/sweep.lock"
    try {
        [void][IO.Directory]::CreateDirectory($Dir)
        try { $null = New-Item -ItemType Directory -Path $lock -ErrorAction Stop }
        catch {
            $held = Get-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
            if (-not $held -or -not $held.PSIsContainer -or $held.LastWriteTimeUtc -gt [DateTime]::UtcNow.AddSeconds(-7200)) { return $false }
            [IO.Directory]::Delete($lock)
            $null = New-Item -ItemType Directory -Path $lock -ErrorAction Stop
        }
    } catch { return $false }
    $script:MoeWtLockHeld = $lock
    return $true
}
function Unlock-MoeWorktreeSweep {
    if ($script:MoeWtLockHeld) { try { [IO.Directory]::Delete($script:MoeWtLockHeld) } catch {} }
    $script:MoeWtLockHeld = ''
}

# WT-06's manifest $File (one W-relative path per line) as @{ Rels; Err }; a
# missing $File lists nothing. Err when $File is not a readable regular file, a
# line is not a plain relative path (absolute, a drive letter or backslash, an
# empty, '.' or '..' segment), or a parent of an entry inside W is a link.
# Twin: wt_manifest_read.
function Read-MoeWorktreeManifest([string]$W, [string]$File) {
    $res = @{ Rels = @(); Err = '' }
    $item = Get-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
    if (-not $item) { return $res }
    $text = $null
    if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and -not $item.PSIsContainer) {
        try { $text = [IO.File]::ReadAllText($File) } catch { $text = $null }
    }
    if ($null -eq $text) { $res.Err = "$File is not a readable regular file"; return $res }
    foreach ($line in $text.Split("`n")) {
        $rel = if ($line.EndsWith("`r")) { $line.Substring(0, $line.Length - 1) } else { $line }
        if (-not $rel) { continue }
        if ($rel -cnotmatch '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*\z' -or "/$rel/".Contains('/./') -or "/$rel/".Contains('/../')) {
            $res.Err = "manifest line '$rel' in $File is not a plain W-relative path"; return $res
        }
        $p = $W; $segs = $rel.Split('/')
        for ($i = 0; $i -lt $segs.Count - 1; $i++) {
            $p = "$p/$($segs[$i])"
            if (Test-MoeLinkItem $p) { $res.Err = "$p, a parent of manifest entry $rel, is a link"; return $res }
        }
        $res.Rels += $rel
    }
    return $res
}

# WT-07's worktree attribution of W as @{ Ok; N; Attr; Git }: Attr.Candidates are
# W's non-DENY dirty paths, the paths a checkpoint would land, N counts them, and
# Git is W's hashtable for Invoke-MoeRescueRef. Ok is $false when git status or
# the attribution fails, or a status entry is missing from the snapshot (a
# control character in its path, a nested repository): bytes the snapshot cannot
# carry never reach a rescue ref, so they keep W. Twin: worktree_dirt_scan.
function Get-MoeWorktreeDirtScan([string]$W) {
    $res = @{ Ok = $false; N = 0; Attr = $null; Git = $null }
    $gd = Invoke-MoeGit -Top $W -GitArgs @('rev-parse', '--absolute-git-dir')
    $gitDir = if ($gd.Rc -eq 0) { ($gd.Out -join '').Trim() } else { '' }
    if (-not $gitDir) { return $res }
    $S = Get-MoeDirtySnapshot $W
    $st = Invoke-MoeGit -Top $W -GitArgs @('status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')
    if ($null -eq $S -or $st.Rc -ne 0 -or $S.Count -ne @(($st.Out -join "`n").Split([char]0) | Where-Object { $_ }).Count) { return $res }
    $res.Attr = Get-MoeWorktreeAttribution $S '' (Read-MoeCommitSettings)
    $res.N = @($res.Attr.Candidates).Count
    $res.Git = @{ Top = $W; GitDir = $gitDir; Rel = '' }
    $res.Ok = $true
    return $res
}

# The removal engine's refusal line. Twin: wt_remove_refused.
function Write-MoeWorktreeRemoveRefused([string]$W, [string]$Detail) {
    Write-Host "[WARN] MOE_WORKTREE_REMOVE_REFUSED: ${W}: $Detail" -ForegroundColor Yellow
}

# Remove-MoeLeftoverWorktree W -- finish a W that `git worktree remove` exited 0
# on but left on disk: git has already deregistered it, and Remove-MoeTaskWorktree's
# callers proved every byte landed or rescued. Never follows a link: on Windows
# cmd's `rd /s /q` unlinks a junction or symlink without entering it; elsewhere
# Remove-Item -Recurse, which in PowerShell 7 does not follow links either. A W
# that is itself a link, or that still stands afterwards (a file held open), is
# only warned about, and the next sweep pass names it MOE_WORKTREE_UNREGISTERED.
# Twin: finish_leftover_worktree.
function Remove-MoeLeftoverWorktree([string]$W) {
    # rd's stderr (a file held open) must not throw under the script's 'Stop'.
    $ErrorActionPreference = 'Continue'
    if (Test-MoeLinkItem $W) { Write-Host "[WARN] $W is a link; it is left on disk." -ForegroundColor Yellow; return }
    if ($env:OS -eq 'Windows_NT') {
        $null = & cmd.exe /d /c rd /s /q ($W.Replace('/', '\')) 2>&1
    } else {
        try { Remove-Item -LiteralPath $W -Recurse -Force -ErrorAction Stop } catch {}
    }
    if ($null -ne (Get-Item -LiteralPath $W -Force -ErrorAction SilentlyContinue)) {
        Write-Host "[WARN] git worktree remove left $W on disk and it could not be deleted; the next sweep names it." -ForegroundColor Yellow
    }
}

# The one removal engine. W is $Top/.worktrees/$TaskId: neither W nor
# $Top/.worktrees a link, registered on refs/heads/moe/task/$TaskId
# (Get-MoeWorktreeRegistration), no W/.moe, and every line of its manifest
# checked first (Read-MoeWorktreeManifest). Each listed link is unlinked
# (Remove-MoeGateRoot's call, never a recursion) and proved gone, so git's
# recursion never reaches a link target; a missing entry is skipped and a
# non-link is W's own. Then `worktree remove --force --force` (a locked W too:
# with no separate unlock, a failed remove keeps the lock), exactly
# $TaskId.links and $TaskId.control-dirt, and `branch -D` while the branch is
# still at $Tip (default: its tip here). A failed guard, or any throw before W
# is removed, prints MOE_WORKTREE_REMOVE_REFUSED and returns $false with W
# registered and the branch kept. Git deregisters W even when its remove fails
# part-way (refused here, branch kept): the next sweep pass names that leftover
# MOE_WORKTREE_UNREGISTERED. Git for Windows also exits 0 with W left on disk
# when W holds a junction no manifest lists (pnpm's node_modules is full of
# them); Remove-MoeLeftoverWorktree finishes that W. The remove runs with
# core.longpaths=true: pnpm's node_modules also holds paths past MAX_PATH, and
# without it Git for Windows deregisters W, then fails "Filename too long" with
# W half deleted. A core.longpaths=false in the repository's own config still
# beats the -c once sparse checkout has set extensions.worktreeConfig. Callers
# hold the sweep lock and have proved every byte landed or rescued. Twin:
# remove_task_worktree.
function Remove-MoeTaskWorktree([string]$Top, [string]$TaskId, [string]$Tip = '') {
    $w = "$Top/.worktrees/$TaskId"
    try {
        if ($TaskId -cnotmatch '^task-[A-Za-z0-9_-]{1,128}\z') { Write-MoeWorktreeRemoveRefused $w "'$TaskId' is not a task id"; return $false }
        if ((Test-MoeLinkItem "$Top/.worktrees") -or (Test-MoeLinkItem $w)) { Write-MoeWorktreeRemoveRefused $w "W or $Top/.worktrees is a link"; return $false }
        $reg = Get-MoeWorktreeRegistration $Top $w "refs/heads/moe/task/$TaskId"
        if ($reg.Rc -eq 1) { Write-MoeWorktreeRemoveRefused $w 'it is not a registered worktree'; return $false }
        if ($reg.Rc -eq 3) { Write-MoeWorktreeRemoveRefused $w "it is registered on $(if ($reg.Ref) { $reg.Ref } else { 'a detached HEAD' }), not refs/heads/moe/task/$TaskId"; return $false }
        if ($reg.Rc -ne 0) { Write-MoeWorktreeRemoveRefused $w $reg.Err; return $false }
        if ($null -ne (Get-Item -LiteralPath (Join-Path $w '.moe') -Force -ErrorAction SilentlyContinue)) { Write-MoeWorktreeRemoveRefused $w 'W/.moe exists (MOE_WORKTREE_MOE_PRESENT)'; return $false }
        if (-not $Tip) { $Tip = Get-MoeTaskBranchTip $Top $TaskId }
        if (-not $Tip) { Write-MoeWorktreeRemoveRefused $w "refs/heads/moe/task/$TaskId does not resolve"; return $false }
        $d = Get-MoeWorktreeAdminDir $Top
        if (-not $d) { Write-MoeWorktreeRemoveRefused $w "git rev-parse --git-common-dir failed in $Top"; return $false }
        $man = Read-MoeWorktreeManifest $w "$d/$TaskId.links"
        if ($man.Err) { Write-MoeWorktreeRemoveRefused $w $man.Err; return $false }
        foreach ($rel in $man.Rels) {
            $p = "$w/$rel"
            $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
            if (-not $item -or -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
            try { if ($item.PSIsContainer) { [IO.Directory]::Delete($p) } else { [IO.File]::Delete($p) } } catch {}
            if ($null -ne (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue)) { Write-MoeWorktreeRemoveRefused $w "the link $rel could not be unlinked"; return $false }
        }
        $r = Invoke-MoeGit -Top $Top -GitArgs @('-c', 'core.longpaths=true', 'worktree', 'remove', '--force', '--force', $w) -MergeStderr
        if ($r.Rc -ne 0) { Write-MoeWorktreeRemoveRefused $w "git worktree remove failed: $(@($r.Out) | Select-Object -First 1)"; return $false }
        if ($null -ne (Get-Item -LiteralPath $w -Force -ErrorAction SilentlyContinue)) { Remove-MoeLeftoverWorktree $w }
    } catch {
        Write-MoeWorktreeRemoveRefused $w "the removal failed in PowerShell: $_"; return $false
    }
    foreach ($p in @("$d/$TaskId.links", "$d/$TaskId.control-dirt")) {
        try { [IO.File]::Delete($p) } catch {}
        if ($null -ne (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue)) { Write-Host "[WARN] could not delete $p; $w is already removed." -ForegroundColor Yellow }
    }
    $cur = Get-MoeTaskBranchTip $Top $TaskId
    if ($cur -cne $Tip) {
        Write-Host "[WARN] moe/task/$TaskId moved from $Tip to $(if ($cur) { $cur } else { 'nothing' }) while $w was removed; the branch is kept." -ForegroundColor Yellow
    } else {
        $b = Invoke-MoeGit -Top $Top -GitArgs @('branch', '-D', "moe/task/$TaskId") -MergeStderr
        if ($b.Rc -ne 0) { Write-Host "[WARN] git branch -D moe/task/$TaskId failed: $(@($b.Out) | Select-Object -First 1); $w is already removed." -ForegroundColor Yellow }
    }
    Write-Host "[worktree] removed $w on moe/task/$TaskId"
    return $true
}

# Design §1.7, a QA seat after qa_approve left $TaskId DONE: in a worktree-mode
# control checkout at the repository top, a registered W of $TaskId is removed
# (Remove-MoeTaskWorktree, under the sweep lock) when W/.moe is absent, W is on
# moe/task/$TaskId, W holds no non-DENY dirt (Get-MoeWorktreeDirtScan) and the
# branch is fully landed in refs/heads/<target> (Test-MoeTaskBranchLanded, WT-13's
# target rule). Otherwise `[worktree] left W to the orphan sweep: <reason>`.
# Silent when the checkout or W does not qualify; never a rescue or any other
# deletion. Twin: qa_done_worktree_removal.
function Invoke-MoeQaWorktreeRemoval([string]$TaskId) {
    if (-not (Test-MoeControlWorktreeMode)) { return }
    $git = Get-MoeGitTop
    if (-not $git -or $git.Rel -or $TaskId -cnotmatch '^task-[A-Za-z0-9_-]{1,128}\z') { return }
    $cb = [string](Read-MoeCommitSettings).consolidationBranch
    $target = if ($cb -and $cb -notmatch '[?\[]') { $cb } else { 'main' }
    $top = $git.Top; $w = "$top/.worktrees/$TaskId"; $tip = ''; $reason = ''
    $reg = Get-MoeWorktreeRegistration $top $w "refs/heads/moe/task/$TaskId"
    if ($reg.Rc -eq 1) { return }
    if ($reg.Rc -eq 3) { $reason = "it is registered on $(if ($reg.Ref) { $reg.Ref } else { 'a detached HEAD' }), not refs/heads/moe/task/$TaskId" }
    elseif ($reg.Rc -ne 0) {
        if ($null -eq (Get-Item -LiteralPath $w -Force -ErrorAction SilentlyContinue)) { return }
        $reason = $reg.Err
    } elseif ($null -ne (Get-Item -LiteralPath (Join-Path $w '.moe') -Force -ErrorAction SilentlyContinue)) {
        $reason = 'W/.moe exists (MOE_WORKTREE_MOE_PRESENT)'
    } else {
        $scan = Get-MoeWorktreeDirtScan $w
        $tip = Get-MoeTaskBranchTip $top $TaskId
        if (-not $scan.Ok) { $reason = 'git status or the attribution failed in W' }
        elseif ($scan.N -gt 0) { $reason = "it holds $($scan.N) non-DENY dirty path(s)" }
        elseif (-not $tip -or -not (Test-MoeTaskBranchLanded $top "refs/heads/$target" $TaskId)) { $reason = "moe/task/$TaskId is not fully landed in $target" }
        else {
            $d = Get-MoeWorktreeAdminDir $top
            if (-not $d -or -not (Lock-MoeWorktreeSweep $d)) { $reason = 'the sweep lock is held' }
        }
    }
    if ($reason) { Write-Host "[worktree] left $w to the orphan sweep: $reason"; return }
    try { $null = Remove-MoeTaskWorktree $top $TaskId $tip } finally { Unlock-MoeWorktreeSweep }
}

# ---- the orphan sweep (WT-14; design §1.9, §1.10) ----
# The taskId of every open attempt record (phase not closed) under the control
# checkout's .moe/attempts, or $null when a record cannot be listed, read or
# parsed: a pass that cannot see every attempt removes nothing. Twin: wt_open_attempts.
function Get-MoeOpenAttemptTaskIds {
    $root = Join-Path $projectPath '.moe/attempts'
    $ids = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    try {
        $ri = Get-Item -LiteralPath $root -Force -ErrorAction SilentlyContinue
        if (-not $ri) { return ,$ids }
        if (-not $ri.PSIsContainer) { return $null }
        foreach ($f in @(Get-ChildItem -LiteralPath $root -Force -ErrorAction Stop | Where-Object { $_.Name.EndsWith('.json', [StringComparison]::Ordinal) })) {
            $t = [IO.File]::ReadAllText($f.FullName)
            # Raw-text pre-filter, a superset of the phase test below: the daemon writes records with
            # JSON.stringify(record, null, 2), so a top-level key sits at exactly two spaces of indent;
            # this line is a closed record's own phase, never a nested key, and the file is not parsed.
            if ($t -cmatch '(?m)^  "phase": "closed"') { continue }
            $d = $t | ConvertFrom-Json -ErrorAction Stop
            if ($d -isnot [Management.Automation.PSCustomObject]) { return $null }
            if ([string]$d.phase -cne 'closed') { [void]$ids.Add([string]$d.taskId) }
        }
    } catch { return $null }
    return ,$ids
}

# The daemon's status of $TaskId (moe.get_context view 'status', unserved, so no
# session receipt): the status of an answer naming $TaskId, 'UNKNOWN' for the
# daemon's TASK_NOT_FOUND refusal alone, else '' (no proxy or daemon, another
# refusal, an answer about another task): an RPC failure never counts as
# unknown to the daemon. Twin: wt_task_status.
function Get-MoeWorktreeTaskStatus([string]$TaskId) {
    $r = Invoke-MoeRpcUnserved -Tool 'get_context' -Args @{ taskId = $TaskId; view = 'status' }
    if ($null -eq $r) { return $(if ($script:MoeRpcFailure -eq 'daemon refusal' -and $script:MoeRpcCodeName -ceq 'TASK_NOT_FOUND') { 'UNKNOWN' } else { '' }) }
    $t = if ($r -is [Management.Automation.PSCustomObject]) { $r.task } else { $null }
    if ($t -isnot [Management.Automation.PSCustomObject] -or [string]$t.id -cne $TaskId -or $t.status -isnot [string]) { return '' }
    return [string]$t.status
}

# $true when a pass is due: $Interval is 0, or $Stamp (epoch seconds) is
# unreadable, malformed, in the future, or $Interval old. Twin: wt_sweep_due.
function Test-MoeSweepDue([string]$Stamp, [long]$Interval) {
    if ($Interval -le 0) { return $true }
    try { $last = [IO.File]::ReadAllText($Stamp).TrimEnd([char]10) } catch { return $true }
    if ($last.EndsWith("`r")) { $last = $last.Substring(0, $last.Length - 1) }
    if ($last -cnotmatch '^[0-9]{1,12}\z') { return $true }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    return ([long]$last -gt $now -or $now - [long]$last -ge $Interval)
}

# Design §1.9 at the loop top: in a worktree-mode control checkout at the
# repository top with a real TOP/.worktrees, one pass at most every
# MOE_WORKTREE_SWEEP_INTERVAL_SEC (unset or blank: 3600; 0: every loop top;
# anything else warns once and uses 3600) for the whole checkout:
# <admin>/sweep.last holds the last pass's epoch, checked first without the
# lock, then again under it, and written (temp + Move-Item) before the pass. A
# held sweep lock skips the pass. Shared mode runs nothing. Twin: worktree_orphan_sweep.
function Invoke-MoeWorktreeSweep {
    if (-not (Test-MoeControlWorktreeMode)) { return }
    $git = Get-MoeGitTop
    if (-not $git -or $git.Rel) { return }
    $top = $git.Top
    if (-not (Test-Path -LiteralPath "$top/.worktrees" -PathType Container) -or (Test-MoeLinkItem "$top/.worktrees")) { return }
    $iv = [string]$env:MOE_WORKTREE_SWEEP_INTERVAL_SEC; $sec = 3600
    if ($iv -cmatch '^[0-9]{1,9}\z') { $sec = [long]$iv }
    elseif ($iv.Trim()) {
        if ($script:MoeWtSweepIntervalWarned -cne $iv) { Write-Host "[WARN] MOE_WORKTREE_SWEEP_INTERVAL_SEC='$iv' is not a whole number of seconds; the orphan sweep runs at most every 3600s." -ForegroundColor Yellow }
        $script:MoeWtSweepIntervalWarned = $iv
    }
    $d = Get-MoeWorktreeAdminDir $top
    if (-not $d) { return }
    $stamp = "$d/sweep.last"
    if (-not (Test-MoeSweepDue $stamp $sec)) { return }
    if (-not (Lock-MoeWorktreeSweep $d)) { Write-Host '[worktree] sweep skipped: lock held'; return }
    try {
        if (-not (Test-MoeSweepDue $stamp $sec)) { return }
        $tmp = "$stamp.tmp.$PID"
        try {
            [IO.File]::WriteAllText($tmp, "$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())`n")
            Move-Item -LiteralPath $tmp -Destination $stamp -Force -ErrorAction Stop
        } catch {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            Write-Host "[WARN] could not write $stamp; the orphan sweep skips this pass." -ForegroundColor Yellow
            return
        }
        # Pre-flight resolves #general after the loop top: a local of this
        # scope, which the pass's alerts and rescue rows read.
        if (-not $generalChannelId) {
            $ch = Invoke-MoeRpc -Tool 'chat_channels' -Args @{}
            if ($ch -and $ch.channels) { foreach ($c in $ch.channels) { if ($c.name -eq 'general') { $generalChannelId = $c.id; break } } }
        }
        $null = Invoke-MoeWorktreeSweepPass $git
    } finally { Unlock-MoeWorktreeSweep }
}

# One pass under the sweep lock. Lists TOP/.worktrees (Get-MoeWorktreeRecords
# and the directory itself): an unregistered task-* directory is named
# (MOE_WORKTREE_UNREGISTERED, one #general alert per path a day) and left on
# disk. Candidates are the records at TOP/.worktrees/<id> on
# refs/heads/moe/task/<id>; each, in task-id order, is skipped while W is
# missing, an attempt of its task is open or the daemon says neither DONE nor
# ARCHIVED; a link W is refused and a W/.moe is left. The rest (DONE, ARCHIVED
# or unknown to the daemon), at most 5 a pass, go to
# Invoke-MoeWorktreeSweepRemove. A failed list, attempt read or status read
# stops the pass ($false). Twin: worktree_sweep_pass.
function Invoke-MoeWorktreeSweepPass([hashtable]$Git) {
    $top = $Git.Top; $base = "$top/.worktrees"; $names = $null
    $recs = Get-MoeWorktreeRecords $top
    try { if ($null -ne $recs) { $names = [string[]]@(Get-ChildItem -LiteralPath $base -Force -ErrorAction Stop | ForEach-Object { $_.Name }) } } catch { $names = $null }
    if ($null -eq $recs -or $null -eq $names) {
        Write-Host "[WARN] the worktree sweep stopped: git worktree list or a listing of $base failed." -ForegroundColor Yellow; return $false
    }
    $reg = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $cands = New-Object 'System.Collections.Generic.SortedSet[string]' ([StringComparer]::Ordinal)
    foreach ($r in $recs) {
        $cp = Get-MoeComparableProjectPath $r.Path
        [void]$reg.Add($cp)
        $nm = @($r.Path.TrimEnd([char]'\', [char]'/') -split '[\\/]')[-1]
        if ($nm -cmatch '^task-[A-Za-z0-9_-]{1,128}\z' -and $r.Ref -ceq "refs/heads/moe/task/$nm" -and [string]::Equals($cp, (Get-MoeComparableProjectPath "$base/$nm"), [StringComparison]::Ordinal)) { [void]$cands.Add($nm) }
    }
    [Array]::Sort($names, [StringComparer]::Ordinal)
    foreach ($nm in $names) {
        $full = "$base/$nm"
        if (-not $nm.StartsWith('task-', [StringComparison]::Ordinal) -or -not (Test-Path -LiteralPath $full -PathType Container)) { continue }
        $cp = Get-MoeComparableProjectPath $full
        if ($reg.Contains($cp)) { continue }
        $sha = [Security.Cryptography.SHA1]::Create()
        try { $key = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($cp))) -replace '-', '').Substring(0, 16).ToLowerInvariant() } finally { $sha.Dispose() }
        Send-MoeControlAlert 'MOE_WORKTREE_UNREGISTERED' "$($full -replace '[\x00-\x1f\x7f]', '?'): not a registered worktree; left on disk" $Git "MOE_WORKTREE_UNREGISTERED-$key" 86400
    }
    if ($cands.Count -eq 0) { return $true }
    $open = Get-MoeOpenAttemptTaskIds
    if ($null -eq $open) { Write-Host "[WARN] the worktree sweep stopped: an attempt record under $projectPath/.moe/attempts cannot be read." -ForegroundColor Yellow; return $false }
    $n = 0
    foreach ($tid in $cands) {
        if ($n -ge 5) { break }
        $w = "$base/$tid"
        if (Test-MoeLinkItem $w) { Write-MoeWorktreeRemoveRefused $w 'W is a link'; continue }
        if (-not (Test-Path -LiteralPath $w -PathType Container)) { continue }
        if ($null -ne (Get-Item -LiteralPath (Join-Path $w '.moe') -Force -ErrorAction SilentlyContinue)) { Write-Host "[worktree] sweep left ${w}: W/.moe exists (MOE_WORKTREE_MOE_PRESENT)"; continue }
        if ($open.Contains($tid)) { continue }
        $st = Get-MoeWorktreeTaskStatus $tid
        if (-not $st) { Write-Host "[WARN] the worktree sweep stopped: moe.get_context gave no status for $tid." -ForegroundColor Yellow; return $false }
        if ($st -cne 'DONE' -and $st -cne 'ARCHIVED' -and $st -cne 'UNKNOWN') { continue }
        $n++
        $null = Invoke-MoeWorktreeSweepRemove $Git $tid
    }
    return $true
}

# A sweep candidate whose task is DONE, ARCHIVED or unknown. W's non-DENY dirt
# goes to a rescue ref on W's HEAD (Invoke-MoeRescueRef, reason
# worktree-orphan), and a branch tip not fully landed in the target to a second
# one (-Sha); each must hold every byte and resolve to the commit just written,
# else MOE_WORKTREE_REMOVE_REFUSED with W and its branch kept. Then the attempts
# are read again and Remove-MoeTaskWorktree runs. A completion's frozen tree
# never stands in for W's dirt, and the rescue records no session.
# Twin: worktree_sweep_remove.
function Invoke-MoeWorktreeSweepRemove([hashtable]$Git, [string]$TaskId) {
    $top = $Git.Top; $w = "$top/.worktrees/$TaskId"
    $cb = [string](Read-MoeCommitSettings).consolidationBranch
    $target = if ($cb -and $cb -notmatch '[?\[]') { $cb } else { 'main' }
    $tip = Get-MoeTaskBranchTip $top $TaskId
    $gd = Invoke-MoeGit -Top $w -GitArgs @('rev-parse', '--absolute-git-dir')
    if (-not $tip -or $gd.Rc -ne 0 -or -not "$(@($gd.Out) | Select-Object -First 1)".Trim()) { Write-MoeWorktreeRemoveRefused $w "W's git dir or refs/heads/moe/task/$TaskId does not resolve"; return $false }
    $scan = Get-MoeWorktreeDirtScan $w
    if (-not $scan.Ok) { Write-MoeWorktreeRemoveRefused $w 'git status or the attribution failed in W'; return $false }
    $sid = "$WorkerId@unknown"; $frozen = $script:MoeFrozen; $script:MoeFrozen = $null
    try {
        if ($scan.N -gt 0) {
            $r = Invoke-MoeRescueRef -Git $scan.Git -TaskId $TaskId -Reason 'worktree-orphan' -Title 'worktree orphan' -Sid $sid -Attr @{ Candidates = $scan.Attr.Candidates }
            if (-not $r -or $r.PathCount -ne $scan.N -or -not $r.Sha -or (Get-MoeRevSha $top $r.Ref) -cne $r.Sha) {
                Write-MoeWorktreeRemoveRefused $w "rescue failed: W's $($scan.N) dirty path(s) are not all on a rescue ref"; return $false
            }
        }
        if (-not (Test-MoeTaskBranchLanded $top "refs/heads/$target" $TaskId)) {
            $r = Invoke-MoeRescueRef -Git $scan.Git -TaskId $TaskId -Reason 'worktree-orphan' -Title 'worktree orphan' -Sid $sid -Sha $tip
            if (-not $r -or -not $r.Ref -or (Get-MoeRevSha $top "$($r.Ref)^{commit}") -cne $tip) {
                Write-MoeWorktreeRemoveRefused $w "rescue failed: no rescue ref holds moe/task/$TaskId at $tip"; return $false
            }
        }
    } finally { $script:MoeFrozen = $frozen }
    $open = Get-MoeOpenAttemptTaskIds
    if ($null -eq $open) { Write-MoeWorktreeRemoveRefused $w "an attempt record under $projectPath/.moe/attempts cannot be read"; return $false }
    if ($open.Contains($TaskId)) { Write-Host "[worktree] sweep left ${w}: an attempt of $TaskId opened"; return $true }
    return (Remove-MoeTaskWorktree $top $TaskId $tip)
}

# Section 4 steps 1-3 (shared by the pre-flight and the idle paths): scope,
# DONE/ARCHIVED cleanup (an unlanded baseline is recovered first, then dropped),
# recovery landing of a lingering baseline.
function Invoke-MoeRecoveryCheck([hashtable]$Git, [hashtable]$Settings, [string]$TaskId, [string]$Status, [string]$Title, [string]$Sid) {
    $out = @{ Scope = $null; Skip = $false; Recovered = $null }
    $scope = Get-MoeCommitScope $TaskId 'preflight' $Sid
    $out.Scope = $scope
    $baselinePath = Get-MoeBaselinePath $Git.GitDir $TaskId
    # A task that is over (or gone) has no bytes left to protect, so its
    # live-session marker goes with its baseline — otherwise a hard-killed
    # session would leave one behind under <gitdir>/moe/baseline/ forever.
    if (-not $scope.Found) {
        Write-Host "[WARN] task $TaskId not found by moe.get_commit_scope or on disk — dropping its baseline." -ForegroundColor Yellow
        Remove-MoeBaseline $baselinePath
        Clear-MoeLiveMarkerFile $Git.GitDir $TaskId
        $out.Skip = $true
        return $out
    }
    # A finished task's baseline goes too — once its bytes are on a branch. One
    # its last session never landed (a rescued or interrupted completion, a
    # session killed before its post-flight) is the only record of which dirty
    # paths are the task's, and nothing pre-flights a finished task again, so
    # dropping it here would strand those bytes for good. It falls through to
    # the recovery below instead (under the task's own status, not a stale
    # hint), and goes once it reads landed.
    $taskOver = $false
    if ($scope.Status -eq 'DONE' -or $scope.Status -eq 'ARCHIVED') {
        $blDone = Read-MoeBaseline $baselinePath
        if (-not $blDone -or $blDone.Landed) {
            Remove-MoeBaseline $baselinePath
            Clear-MoeLiveMarkerFile $Git.GitDir $TaskId
            $out.Skip = $true
            return $out
        }
        $taskOver = $true
        $Status = $scope.Status
    }
    if (-not $Status -and $scope.Status) { $Status = $scope.Status }
    if (-not $Title -and $scope.Title) { $Title = $scope.Title }
    # A baseline whose header says landed=1 belongs to a session that finished
    # a landing (committed/nothing/refused); replaying a "recovered" checkpoint
    # from it would only re-land board-state noise on every poll. Only the
    # session named in its header, a recovery, or a landing that found no
    # baseline sets that flag (Get-MoeBaselineLandedFlag): a sibling session's
    # landing keeps it, so a live rework session's crash stays recoverable.
    $blPrev = Read-MoeBaseline $baselinePath
    # The predicate above is true for a crashed session AND for one still
    # running and about to commit. Ask the live-session marker which it is
    # before touching anything. Four outcomes; each one is load-bearing:
    #   none/self -> recover exactly as before (no marker is every task already
    #                in flight when this landed; self is the idle/resume paths
    #                re-entering the pre-flight for a task we ourselves hold)
    #   live      -> stand down: the owner is running and WILL land these bytes
    #   foreign   -> stand down: the owner is on a host or pid namespace we
    #                cannot probe from here (a WSL seat and a Windows seat
    #                sharing this checkout through a mount). Refusing to steal
    #                is recoverable by a human; recovering across a boundary we
    #                cannot probe is not.
    #   stale     -> the owner crashed, or its id was recycled: drop the marker
    #                and recover, unchanged. This is the 2026-08-28 lost-code
    #                path and it must not weaken.
    $liveState = 'none'
    if ($blPrev -and -not $blPrev.Landed) { $liveState = Get-MoeLiveMarkerState $Git.GitDir $TaskId }
    $owner = $script:MoeLiveOwner
    if ($liveState -eq 'live') {
        Write-Host "[attribution] MOE_CHECKPOINT_SKIPPED_LIVE_OWNER task=$TaskId pid=$($owner.ProcId) host=$($owner.MarkerHost) worker=$($owner.Worker) reason=live" -ForegroundColor Yellow
        Write-Host "[attribution] $TaskId is still held by a RUNNING session — leaving its baseline and its dirty paths untouched so that session can land them itself." -ForegroundColor Yellow
    } elseif ($liveState -eq 'foreign') {
        Write-Host "[attribution] MOE_CHECKPOINT_SKIPPED_LIVE_OWNER task=$TaskId pid=$($owner.ProcId) host=$($owner.MarkerHost) worker=$($owner.Worker) reason=foreign-host" -ForegroundColor Yellow
        Write-Host "[attribution] the live-session marker for $TaskId was written on $($owner.MarkerHost)/$($owner.Ns), whose process ids are not visible here — not recovering. Delete $(Get-MoeLiveMarkerPath $Git.GitDir $TaskId) by hand if that session is known to be gone." -ForegroundColor Yellow
    } elseif ($liveState -eq 'stale') {
        Write-Host "[attribution] the session that held $TaskId (pid=$($owner.ProcId)) is gone — dropping its stale marker and recovering its work." -ForegroundColor Cyan
        Clear-MoeLiveMarkerFile $Git.GitDir $TaskId
    }
    if ($blPrev -and -not $blPrev.Landed -and $liveState -ne 'live' -and $liveState -ne 'foreign') {
        Write-Host "[attribution] a previous session of task $TaskId ended without landing (baseline present) — recovering its changes now." -ForegroundColor Yellow
        $rec = Invoke-MoeLanding -Kind 'checkpoint' -TaskId $TaskId -Git $Git -Settings $Settings -Title $Title -Status $Status -ReopenCount $scope.ReopenCount -CliExit 0 -Reason 'recovered' -Sid $Sid
        $out.Recovered = $rec
        if ($rec.Outcome -eq 'committed') {
            Write-Host "MOE_CHECKPOINT_RECOVERED task=$TaskId sha=$($rec.Sha)" -ForegroundColor Green
        }
    }
    if ($taskOver) {
        # Nothing after this applies to a finished task. Its baseline goes once
        # the recovery left it landed (a committed landing at DONE/ARCHIVED has
        # already removed it); a live or foreign owner, or a recovery that did
        # not complete, keeps it for the next pre-flight.
        $blAfter = Read-MoeBaseline $baselinePath
        if (-not $blAfter -or $blAfter.Landed) {
            Remove-MoeBaseline $baselinePath
            Clear-MoeLiveMarkerFile $Git.GitDir $TaskId
        }
        $out.Skip = $true
    }
    return $out
}

# Section 4 in full: recovery, baseline merge, rescue-ref discovery and the
# shared-checkout notice. Returns the text to inject into the dynamic context.
function Invoke-MoePreflightBaseline([hashtable]$Git, [hashtable]$Settings, [string]$TaskId, [string]$Status, [string]$Title, [string]$Sid) {
    $result = @{ ContextText = ''; ForeignCount = 0; RescueRefs = @() }
    # Worktree mode keeps no baseline (design §3): a worktree worker's
    # pre-flight is Invoke-MoeWorktreePreflight, and a control seat lands nothing.
    if ($script:MoeWtMode -eq 'worktree') { return $result }
    if ($Role -ne 'worker' -and (Test-MoeControlWorktreeMode)) { return $result }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $chk = Invoke-MoeRecoveryCheck $Git $Settings $TaskId $Status $Title $Sid
        if ($chk.Skip) { return $result }
        $scope = $chk.Scope
        $baselinePath = Get-MoeBaselinePath $Git.GitDir $TaskId
        $bl = Read-MoeBaseline $baselinePath
        $sPre = Get-MoeDirtySnapshot $Git.Top
        if ($null -eq $sPre) {
            Write-Host "[WARN] git status failed at pre-flight; no baseline written for task $TaskId (measured attribution disabled for this session)." -ForegroundColor Yellow
            return $result
        }
        $rel = $Git.Rel
        $known = @{}
        foreach ($p in @($scope.Asserted) + @($scope.TouchedFiles) + @($scope.UnattributedPaths) + @($scope.InferredPaths)) {
            $tp = ConvertTo-MoeTopPath $p $rel
            if ($tp) { $known[(Get-MoePathKey $tp)] = $true }
        }
        $uLocal = @{}
        if ($bl) { $uLocal = $bl.U; foreach ($k in $bl.U.Keys) { $known[$k] = $true } }
        $B = @{}
        if ($null -eq $bl) {
            foreach ($k in $sPre.Keys) { $B[$k] = @{ Path = $sPre[$k].Path; Blob = $sPre[$k].Blob } }
        } else {
            foreach ($k in $bl.B.Keys) { if ($sPre.ContainsKey($k)) { $B[$k] = $bl.B[$k] } }
            foreach ($k in $sPre.Keys) {
                if (-not $B.ContainsKey($k) -and -not $known.ContainsKey($k)) {
                    # Inter-session dirt is presumed foreign.
                    $B[$k] = @{ Path = $sPre[$k].Path; Blob = $sPre[$k].Blob }
                }
            }
        }
        # This session's P rows (MOE_ATTR_ASSERTED_FOREIGN evidence, see
        # Read-MoeBaseline): the dirty snapshot minus the C rows, whose bytes a
        # previous session of this task left as its own. A recovery that ran
        # above and did not complete hands the crashed session's bytes to THIS
        # session's landing, as the kept B rows do, so its P rows stay the
        # evidence instead (a fresh snapshot would read those bytes as
        # foreign). Twin: preflight_landing step 4.
        $pre = @{}
        if ($null -ne $chk.Recovered -and $bl -and -not $bl.Landed) {
            $pre = $bl.P
        } else {
            $carry = if ($bl) { $bl.C } else { @{} }
            foreach ($k in $sPre.Keys) {
                if ($carry.ContainsKey($k) -and $carry[$k].Blob -ceq $sPre[$k].Blob) { continue }
                $pre[$k] = @{ Path = $sPre[$k].Path; Blob = $sPre[$k].Blob }
            }
        }
        # This session's landings judge against this copy, never the file a
        # peer's pre-flight may rewrite meanwhile (Invoke-MoeLanding, teardown).
        $script:MoePreflightEvidence = $pre
        # The whole dirty snapshot of THIS pre-flight, even when the P rows above
        # were inherited: the skip-untouched idle-peer exception
        # (Resolve-MoeAttribution) lands a contested path only when it was clean
        # here. A crashed session's unlanded bytes are dirty in it, so they stay
        # held. Twin: MOE_PREFLIGHT_DIRTY in preflight_landing.
        $dirty = @{}
        foreach ($k in $sPre.Keys) { $dirty[$k] = $true }
        $script:MoePreflightDirty = $dirty
        $head = ''
        $h = Invoke-MoeGit -Top $Git.Top -GitArgs @('rev-parse', '-q', '--verify', 'HEAD')
        if ($h.Rc -eq 0 -and $h.Out.Count -gt 0) { $head = ($h.Out -join '').Trim() }
        Write-MoeBaseline $baselinePath $TaskId $head $B $uLocal 0 $Sid $pre @{} | Out-Null
        # Claim the bytes this baseline arms: a session gets both or neither.
        # This runs on the launch path AND the resume path (a resumed session
        # is exactly as live as a fresh one). A marker already held by a LIVE
        # peer is left alone — overwriting it would hand the next seat a dead
        # owner to steal from once we exit.
        if (Test-MoeLiveMarkerForeignLive $Git.GitDir $TaskId) {
            Write-Host "[attribution] leaving the live-session marker of $TaskId to its current owner ($($script:MoeLiveOwner.Worker) pid=$($script:MoeLiveOwner.ProcId))." -ForegroundColor Cyan
        } else {
            Write-MoeLiveMarker $Git.GitDir $TaskId $Sid
        }

        # K = dirty paths that are neither known-mine nor tool config / .moe.
        $foreign = 0
        foreach ($k in $sPre.Keys) {
            if ($known.ContainsKey($k)) { continue }
            if (Test-MoeDenyPath $sPre[$k].Path $sPre[$k].XY $rel $Settings) { continue }
            $foreign++
        }
        $result.ForeignCount = $foreign
        Write-Host "[attribution] baseline written for task ${TaskId}: $($B.Count) dirty path(s) recorded, $foreign foreign/pre-existing." -ForegroundColor Cyan

        # Rescue-ref discovery.
        $refs = @()
        $fe = Invoke-MoeGit -Top $Git.Top -GitArgs @('for-each-ref', '--format=%(refname:short) %(objectname:short) %(subject)', "refs/moe/rescue/$TaskId/")
        if ($fe.Rc -eq 0) { $refs = @($fe.Out | Where-Object { $_ -and $_.Trim() }) }
        $result.RescueRefs = $refs
        $text = ''
        if ($refs.Count -gt 0) {
            Write-Host "[rescue] $($refs.Count) rescue ref(s) for task ${TaskId}:" -ForegroundColor Yellow
            foreach ($r in $refs) { Write-Host "  $r" -ForegroundColor Yellow }
            $refNames = @($refs | ForEach-Object { ($_ -split ' ')[0] })
            $text += "`n`nEarlier sessions of this task left rescue checkpoints: $($refNames -join ', '). Recover with `git show <ref> --stat` / `git checkout <ref> -- <path>` before redoing work."
        }
        $text += "`n`nThis checkout is shared. $foreign dirty path(s) belong to other sessions or are pre-existing debris. Never revert, stash, `git add -A`, or commit them, and never treat them as a stop condition — note them in your step note and continue. Report every path you create or modify in `complete_step.modifiedFiles`. A prerequisite task has landed iff `get_context.epicSiblings[*].landing.merged` is true or `git log <branch> --grep 'Moe-Task: <sibling>'` finds it. BLOCKED is a wait state, never a terminal — delivered work goes through `complete_task`."
        $result.ContextText = $text
        return $result
    } catch {
        Write-Host "[WARN] pre-flight baseline failed for task ${TaskId}: $_" -ForegroundColor Yellow
        return $result
    } finally {
        $ErrorActionPreference = $prev
    }
}

# Idle paths (BLOCKED hold, resume cap): land a lingering baseline for the held
# task without launching a CLI.
function Invoke-MoeIdleRecovery([string]$TaskId, [string]$Status) {
    if (-not $TaskId) { return }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $settings = Read-MoeCommitSettings
        if (-not $settings.autoCommit) { return }
        $git = Get-MoeGitTop
        if ($null -eq $git) { return }
        # Same worktree-mode skip as Invoke-MoePreflightBaseline (sh: preflight_landing).
        if ($script:MoeWtMode -eq 'worktree' -or ($Role -ne 'worker' -and (Test-MoeControlWorktreeMode))) { return }
        $baselinePath = Get-MoeBaselinePath $git.GitDir $TaskId
        if (-not $baselinePath -or -not (Test-Path -LiteralPath $baselinePath)) { return }
        $sid = "$WorkerId@" + (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
        Invoke-MoeRecoveryCheck $git $settings $TaskId $Status '' $sid | Out-Null
    } catch {
        Write-Host "[WARN] idle-path recovery failed for task ${TaskId}: $_" -ForegroundColor Yellow
    } finally {
        $ErrorActionPreference = $prev
    }
}

# The landing result this session actually produced, acknowledged on the pinned
# finalizing attempt: committed -> landed, a deliberate no-landing exit (no
# result at all: autoCommit=false, no git, a role that does not land) or an empty
# one -> nothing-to-commit, parked bytes -> rescued, everything else -> failed.
# Idempotent, and a running or closed attempt stays silent inside Send-MoeFinalize.
function Complete-MoePostflight {
    # Memoized with its answer: a worktree completion finalizes inside its
    # landing (Ctrl+C deferred), and the later calls repeat that answer.
    if ($script:MoeFinalizeDone) { return [bool]$script:MoeFinalizeRc }
    $script:MoeFinalizeDone=$true; $script:MoeFinalizeRc=$false
    $r=$script:MoeLandingResult
    # A strong landing: this session's pin, or (under any pin) a worktree landing whose
    # own journal is strong, as Test-MoeStrongLandingTask also journals strong from an
    # attempt record or a leftover journal (ReceiptStrong, set only by Complete-MoeWorktreeLanding).
    $strong = $script:PinnedAttemptProfile -ceq 'verified-local' -or ($null -ne $r -and $r.ReceiptStrong -eq $true)
    $outcome='nothing-to-commit'; $sha=''
    if ($r) {
        # A worktree completion is landed only once its C is on the target
        # (Complete-MoeWorktreeLanding clears MoeWtCompletion then); until then a
        # committed outcome is its task-branch commit, even after an interrupt.
        if ($r.Outcome -eq 'committed' -and $script:MoeWtCompletion) { $outcome='failed' }
        elseif ($r.Outcome -eq 'committed') { $outcome='landed'; $sha=$r.Sha }
        elseif ($r.Outcome -eq 'nothing') { $outcome='nothing-to-commit' }
        elseif ($r.Unlanded) { $outcome='unlanded' }   # WT-11: Invoke-MoeUnlandedRoute's retry data
        elseif ($r.Ref -and $r.Sha) { $outcome='rescued' }
        else { $outcome='failed' }
        # CQ-V08: a strong landing finalizes only once its receipt is recorded. While
        # its journal waits on an unacknowledged receipt (or its proof did not
        # transfer) the attempt stays finalizing, which holds qa_approve and every
        # claim of the task, so nothing reaches DONE and no dependent is released
        # before the replay settles it. Twin: finalize_postflight.
        if ($outcome -eq 'landed' -and $strong -and
            ($r.ProofUntransferred -or (-not $r.ReceiptAcked -and $r.ReceiptJournal -and (Test-Path -LiteralPath $r.ReceiptJournal)))) {
            Write-Host "[WARN] MOE_FINALIZE_DEFERRED_RECEIPT: task $preflightTaskId -- the delivery receipt of $sha is not recorded; the attempt stays finalizing until a pre-flight replay records it, then finalizes." -ForegroundColor Yellow
            $script:MoeFinalizeRc=$true
            return $true
        }
    }
    $script:MoeFinalizeRc=[bool](Send-MoeFinalize $outcome $sha $(if ($outcome -eq 'unlanded') { $r.Unlanded } else { @{} }))
    # CQ-V08b: the strong journal goes only once its attempt is closed; a lost
    # finalize or an attempt still open keeps it for the next replay. Twin: finalize_postflight.
    if ($script:MoeFinalizeRc -and $outcome -eq 'landed' -and $strong -and $r.ReceiptJournal -and
        (Get-MoePinnedAttemptPhase) -ceq 'closed') {
        Remove-Item -LiteralPath $r.ReceiptJournal -Force -ErrorAction SilentlyContinue
    }
    return $script:MoeFinalizeRc
}

# Section 5 row C1: best-effort rescue ref from the outer finally when a
# session tears down (Ctrl+C, terminating error, exit 1) before its
# post-flight landed. Idempotent; the baseline stays so the next session's
# pre-flight lands the work on the branch.
#
# It also leaves the landing result for the Complete-MoePostflight call that
# follows it, with the same mapping as the sh twin's teardown_rescue:
#   bytes parked on a rescue ref                       -> rescued
#   deliberate autoCommit=false, or no git repo at all -> nothing-to-commit
#   anything else (no baseline, nothing parked)        -> failed
# (A landing that already reached an outcome sets $moeLandingDone and returns
# above -- a branch commit included, even one interrupted in its push or ledger
# record -- so that outcome is what gets acknowledged.)
function Invoke-MoeTeardownRescue {
    if ($script:MoeTeardownDone) { return }
    $script:MoeTeardownDone = $true
    try {
        if (-not $preflightTaskId -or $moeLandingDone) { return }
        $teardown = @{ Outcome = 'nothing'; Kind = 'rescue'; Sha = ''; Ref = ''; Code = '' }
        $script:MoeLandingResult = $teardown
        $settings = if ($null -ne $moeSettings) { $moeSettings } else { Read-MoeCommitSettings }
        if (-not $settings.autoCommit) { return }
        if ($null -eq $moeGit -and $null -eq (Get-MoeGitTop)) { return }
        $teardown.Outcome = 'failed'
        if ($null -eq $moeGit -or $null -eq $moeSettings) { return }
        if ($script:MoeWtMode -eq 'worktree' -or ($Role -ne 'worker' -and (Test-MoeControlWorktreeMode))) {
            $wtWhere = if ($script:MoeWtPath) { $script:MoeWtPath } else { $moeGit.Top }
            Write-Host "[rescue] worktree mode: bytes stay in $wtWhere for the next pre-flight; no rescue ref for task $preflightTaskId." -ForegroundColor Cyan
            return
        }
        $baselinePath = Get-MoeBaselinePath $moeGit.GitDir $preflightTaskId
        if (-not $baselinePath -or -not (Test-Path -LiteralPath $baselinePath)) { return }
        # The owner guard first: a session that does not own the task parks
        # nothing, an interrupted gate's frozen tree included.
        $guard = Get-MoeOwnerGuard $preflightTaskId $moeSid
        if ($guard.Code) {
            $teardown.Outcome = 'refused'; $teardown.Code = $guard.Code
            Send-MoeOwnerRefusal $preflightTaskId 'rescue' '' $moeSid $guard
            return
        }
        Write-Host "[rescue] session ended before landing task $preflightTaskId — parking its changes on a rescue ref." -ForegroundColor Yellow
        $rescue = Invoke-MoeRescueRef -Git $moeGit -TaskId $preflightTaskId -Reason 'teardown' -Title $preflightTaskTitle -Status '' -Sid $moeSid -Scope $guard.Scope
        if ($rescue) { $teardown.Ref = $rescue.Ref; $teardown.Sha = $rescue.Sha }
    } catch {}
}

# A tool_result's text: its string content, or the text parts of a
# [{type:text}] list (how Claude Code reports MCP results), unwrapping the
# {"result": ...} envelope Serena returns when an edit added diagnostics.
function Get-MoeToolResultText($Result) {
    $content = Get-MoeProp $Result 'content'
    $text = ''
    if ($content -is [string]) {
        $text = $content
    } elseif ($null -ne $content) {
        $parts = foreach ($part in @($content)) {
            $t = Get-MoeProp $part 'text'
            if ((Get-MoeProp $part 'type') -ceq 'text' -and $t -is [string]) { $t }
        }
        $text = @($parts) -join "`n"
    }
    $text = $text.Trim()
    if ($text.StartsWith('{', [StringComparison]::Ordinal)) {
        try {
            $inner = Get-MoeProp ($text | ConvertFrom-Json -ErrorAction Stop) 'result'
            if ($inner -is [string]) { $text = $inner.Trim() }
        } catch {}
    }
    return $text
}

# The Serena-relative paths a result-gated Serena editor changed, failing
# closed (a TOOL witness beats a peer's declaration): safe_delete_symbol only
# on 'OK' (a 'Cannot delete' answer changed nothing), rename_symbol only its
# declaring file on 'Successfully renamed' (the result names no referencing
# file: documented gap), replace_in_files exactly the files its applied summary
# lists (a dry run or a failed guard lists none). Twin of the sh parser's
# serena_changed.
function Get-MoeSerenaResultPaths([string]$Tool, $RelativePath, $Result) {
    $text = Get-MoeToolResultText $Result
    if ($Tool -eq 'safe_delete_symbol' -or $Tool -eq 'rename_symbol') {
        $ok = if ($Tool -eq 'safe_delete_symbol') { $text -ceq 'OK' } else { $text.StartsWith('Successfully renamed', [StringComparison]::Ordinal) }
        if ($ok -and $RelativePath -is [string] -and $RelativePath) { Write-Output $RelativePath }
        return
    }
    $lines = @($text -split "`n")
    if ($lines[0] -cnotmatch ('^Replaced \d+ ' + [regex]::Escape('occurrence(s) in') + ' \d+ ' + [regex]::Escape('file(s):') + '$')) { return }
    foreach ($ln in ($lines | Select-Object -Skip 1)) {
        if ($ln -cmatch '^  (.+): \d+$') { Write-Output $Matches[1] } else { break }
    }
}

# Stream-json harvest (claude only): record the paths the CLI's tools wrote.
# The result-gated Serena editors name what they changed only in their tool
# result: they yield paths only when Complete-MoeToolWrite passes $Result.
function Get-MoeToolWrittenPaths([string]$ToolName, $ToolInput, $Result = $null) {
    if (-not $ToolName -or $null -eq $ToolInput) { return }
    if ($null -eq $moeGit) { return }
    $paths = @()
    $kind = ''
    if ($ToolName -match '^(Edit|Write|MultiEdit|NotebookEdit)$') {
        $kind = 'abs'
        foreach ($k in @('file_path', 'notebook_path')) { $v = Get-MoeProp $ToolInput $k; if ($v -is [string] -and $v) { $paths += $v } }
    } elseif ($ToolName -match '(^|__)(replace_symbol_body|insert_after_symbol|insert_before_symbol|create_text_file|replace_regex|replace_content|delete_lines|replace_lines|insert_at_line)$') {
        $kind = 'serena'
        $v = Get-MoeProp $ToolInput 'relative_path'; if ($v -is [string] -and $v) { $paths += $v }
    } elseif ($ToolName -match '(^|__)(rename_symbol|safe_delete_symbol|replace_in_files)$') {
        $kind = 'serena'
        $paths = @(Get-MoeSerenaResultPaths $Matches[2] (Get-MoeProp $ToolInput 'relative_path') $Result)
    } else {
        return
    }
    foreach ($p in $paths) {
        $tp = ''
        if (Test-MoeAbsolutePath $p) {
            $tp = ConvertTo-MoeTopPathFromAbsolute $p $moeGit.Top
        } elseif ($kind -eq 'serena') {
            $tp = ConvertTo-MoeTopPathFromAbsolute (Join-Path $serenaProject $p) $moeGit.Top
        }
        # A control character (a line break) would forge a second witness; the sh parser and prompt-cache-witness.mjs refuse the same set.
        if (-not $tp -or $tp -match '[\x00-\x1f]') {
            Write-Host "  [attribution] tool path outside the repo dropped: $p" -ForegroundColor DarkYellow
            continue
        }
        Write-Output $tp
    }
}

# A tool invocation is an intention, not proof of an edit. Keep only normalized
# paths (never tool input/result content), and publish them after its successful
# matching result. Terminal IDs prevent duplicate streamed/full messages from
# resurrecting a failed write. Overflow holds further evidence for this session.
# A result-gated Serena call keeps only its tool name (tagged by a NUL, which no
# path contains) and relative_path; Complete-MoeToolWrite resolves its paths.
function Register-MoeToolWrite([string]$Id, [string]$ToolName, $ToolInput) {
    if (-not $Id -or $Id.Length -gt 256 -or $script:MoeToolHarvestSaturated -or $script:MoeToolSettled.ContainsKey($Id)) { return }
    if ($null -ne $ToolInput -and $ToolName -match '(^|__)(rename_symbol|safe_delete_symbol|replace_in_files)$') {
        $rp = Get-MoeProp $ToolInput 'relative_path'
        $paths = @("`0$ToolName", $(if ($rp -is [string]) { $rp } else { '' }))
    } else {
        $paths = @(Get-MoeToolWrittenPaths $ToolName $ToolInput | Select-Object -First 501)
    }
    if ($paths.Count -eq 0) { return }
    if ($paths.Count -gt 500 -or $script:MoeToolPending.Count -ge 2048 -or $script:MoeToolSettled.Count -ge 8192) {
        $script:MoeToolHarvestSaturated = $true; $script:MoeToolPending.Clear(); return
    }
    if ($script:MoeToolPending.ContainsKey($Id) -and (($script:MoeToolPending[$Id] -join "`n") -ne ($paths -join "`n"))) {
        $script:MoeToolPending.Remove($Id); $script:MoeToolSettled[$Id] = $true; return
    }
    $script:MoeToolPending[$Id] = $paths
}

function Complete-MoeToolWrite($Result) {
    $id = Get-MoeProp $Result 'tool_use_id'
    if ($id -isnot [string] -or -not $id -or $id.Length -gt 256 -or $script:MoeToolHarvestSaturated -or $script:MoeToolSettled.ContainsKey($id)) { return }
    if ($script:MoeToolSettled.Count -ge 8192) { $script:MoeToolHarvestSaturated = $true; $script:MoeToolPending.Clear(); return }
    $script:MoeToolSettled[$id] = $true
    if (-not $script:MoeToolPending.ContainsKey($id)) { return }
    $paths = $script:MoeToolPending[$id]; $script:MoeToolPending.Remove($id)
    $failed = Get-MoeProp $Result 'is_error'
    $hasFlag = if ($Result -is [System.Collections.IDictionary]) { $Result.Contains('is_error') } else { $null -ne $Result.PSObject.Properties['is_error'] }
    if ($hasFlag -and ($failed -isnot [bool] -or $failed)) { return }
    if ($paths[0].StartsWith("`0", [StringComparison]::Ordinal)) {
        # A malformed result witnesses nothing and never throws into the stream loop.
        try { $paths = @(Get-MoeToolWrittenPaths $paths[0].Substring(1) @{ relative_path = $paths[1] } $Result | Select-Object -First 501) } catch { $paths = @() }
        if ($paths.Count -gt 500) { $script:MoeToolHarvestSaturated = $true; $script:MoeToolPending.Clear(); return }
    }
    foreach ($path in $paths) { $script:MoeToolWritten[(Get-MoePathKey $path)] = $path }
}

# WT-10M: every helper the migration calls is defined above; it launches no CLI.
if ($moeMigration) {
    try { $moeRc = Invoke-MoeMigrationLanding $LandBranch } finally { Remove-Item -LiteralPath $mcpConfigFile -Force -ErrorAction SilentlyContinue }
    exit $moeRc
}
Write-Host "Launching $cliType CLI..."
if ($cliType -eq "codex") {
    if ($CodexExec) {
        Write-Host "Codex mode: exec (non-interactive, headless)"
    } else {
        Write-Host "Codex mode: interactive TUI"
    }
}
if ($cliType -eq "gemini") {
    if ($GeminiExec) {
        Write-Host "Gemini mode: headless (--dangerously-skip-permissions)"
    } else {
        Write-Host "Gemini mode: interactive"
    }
}
if ($cliType -eq "grok") {
    if ($grokInteractive) {
        Write-Host "Grok mode: interactive"
    } else {
        Write-Host "Grok mode: headless (--prompt-file --yolo)"
    }
}
$loopEnabled = (($AutoClaim -or $Loop) -and (-not $NoLoop) -and ($PollInterval -gt 0))
# How long a SINGLE-SHOT wrapper run keeps re-claiming before it gives up and
# exits without launching anything. A looping run does not use this: its outer
# relaunch loop is the wait. Same name and same default in moe-agent.sh.
$moeTasklessWaitSec = 300
if ($env:MOE_TASKLESS_WAIT_SEC -match '^\d+$') { $moeTasklessWaitSec = [int]$env:MOE_TASKLESS_WAIT_SEC }
if ($moeTasklessWaitSec -lt 5) { $moeTasklessWaitSec = 5 }
if ($moeTasklessWaitSec -gt 600) { $moeTasklessWaitSec = 600 }
$moeTasklessPollSec = 5
if ($moeTasklessPollSec -gt $moeTasklessWaitSec) { $moeTasklessPollSec = $moeTasklessWaitSec }
if ($cliType -eq 'copilot') {
    if ($copilotInteractive) { Write-Host 'Copilot mode: interactive' }
    else { Write-Host 'Copilot mode: headless (stdin prompt)' }
}
if ($codexInteractive -or $geminiInteractive -or $grokInteractive -or $copilotInteractive) {
    # Codex / Gemini / Grok TUIs hold a single long-lived REPL session — looping them
    # would just respawn the same TUI on top of the previous one. Claude's
    # interactive mode is fine to loop: each iteration spawns a fresh CLI
    # invocation, so per-task cache replay matches --print mode.
    $loopEnabled = $false
    if (-not $NoLoop) {
        Write-Host "Interactive mode: polling disabled"
    }
} elseif ($claudeInteractive -and $loopEnabled) {
    Write-Host "Claude interactive mode: polling enabled (each task spawns a fresh TUI)"
}
if ($loopEnabled) {
    Write-Host "Polling mode: will check for new tasks every ${PollInterval}s after completion (Ctrl+C to stop)"
}
Write-Host "Loop: $loopEnabled (use -Loop to opt in explicitly, -NoLoop to force single-shot)"
$firstRun = $true

# Build base system/role context (static across iterations; the role doc is
# re-read each iteration inside the loop so daemon-side upgrades land on the
# next task spawn; per-iteration pre-flight is appended inside the loop)
# Only the per-launch directive knows if a task is bound or this is a notification.
$systemAppendPre = "Role: $Role. Always use Moe MCP tools."
# Tool-name mapping, stated once in the stable (cache-friendly) prefix: role
# docs and prompts write moe.<name> as shorthand, but the wire-level MCP tool
# is moe_<name> on the server named "moe" — without this line every fresh
# per-task session burns a discovery round-trip re-learning the prefix.
$systemAppendPre += "`n`nTool naming: moe.<name> in docs/prompts is shorthand for MCP tool moe_<name> on the server named 'moe' (Claude Code exposes it as mcp__moe__moe_<name>, e.g. moe.submit_plan -> mcp__moe__moe_submit_plan). Serena tools are on the server named 'serena'. If tool schemas are deferred, batch-load every tool you need in ONE ToolSearch select call - do not guess tool names."
if ($cliType -eq "grok") {
    # Grok never lists MCP tools directly: they are reached through its
    # search_tool/use_tool dispatchers under <server>__<tool> names.
    $systemAppendPre += "`nGrok: MCP tools are not in your direct tool list - discover them with search_tool and call them with use_tool using the qualified name moe__moe_<name> (e.g. use_tool 'moe__moe_submit_plan'); Serena tools are serena__<tool>."
}
if ($approvalMode) {
    $systemAppendPre += "`n`n# Project Settings`nApproval mode: $approvalMode"
}
# The daemon surfaces a phase-recommended skill via nextAction.recommendedSkill
# on every MCP response. Full manifest is on disk at .moe/skills/manifest.json
# if the agent ever needs to browse what's available; we don't dump it into
# the prompt every turn.
$systemAppendPost = ""
if ($knownIssues) {
    $systemAppendPost += "`n`n# Known Issues`n$knownIssues"
}
if ($teamContext) {
    $systemAppendPost += "`n`n# Team`n$teamContext"
}

# Consecutive-resume tracking for the alreadyAssigned resume path (pre-flight
# below). Wrapper-scope: survives loop iterations, resets whenever the held
# task changes or clears. MOE_RESUME_MAX_ATTEMPTS caps how many fresh CLIs we
# relaunch onto the same still-assigned task before escalating to #general and
# idling — a CLI that keeps dying on one task should page the governor, not
# burn sessions forever.
$script:ResumeTrackTaskId = ""
$script:ResumeAttempts = 0
$script:ResumeEscalated = $false
$resumeMaxAttempts = 5
if ($env:MOE_RESUME_MAX_ATTEMPTS -match '^\d+$') { $resumeMaxAttempts = [int]$env:MOE_RESUME_MAX_ATTEMPTS }

# Resume budget vs real progress (sh twin: plan_progress_mark /
# rearm_resume_on_progress). The budget is for a CLI that keeps dying without
# moving its task; a session that COMPLETED a plan step was not dying.
# Measured 2026-10-14: a seat on a long multi-session task had five sessions
# counted, two of which ran ~1 h and completed seven steps between them before
# a provider usage limit or a SIGTERM ended them (past MOE_LAUNCH_FAIL_SEC, so
# not launch failures). The wrapper posted "pausing auto-resume" and would have
# idled on its held task, leases and all, after the limit reset. Progress is
# the COMPLETED step count in get_context before the launch vs after the exit;
# a missing, unparseable or foreign payload proves nothing and keeps the count.
$script:PreflightProgressMark = $null
function Get-PlanProgressMark {
    param($Context, [string]$TaskId)
    if (-not $Context -or -not $TaskId -or -not $Context.PSObject.Properties['task']) { return $null }
    $task = $Context.task
    if (-not $task -or -not $task.PSObject.Properties['id'] -or [string]$task.id -ne $TaskId) { return $null }
    $completed = 0
    if ($task.PSObject.Properties['implementationPlan'] -and $task.implementationPlan) {
        foreach ($step in @($task.implementationPlan)) {
            if ($step -and $step.PSObject.Properties['status'] -and [string]$step.status -eq 'COMPLETED') { $completed++ }
        }
    }
    return $completed
}
function Update-ResumeBudgetOnProgress {
    param($Context, [string]$TaskId)
    $after = Get-PlanProgressMark -Context $Context -TaskId $TaskId
    if ($null -eq $script:PreflightProgressMark -or $null -eq $after) { return }
    if ($after -le $script:PreflightProgressMark) { return }
    if ($script:ResumeAttempts -gt 0 -or $script:ResumeEscalated) {
        Write-Host "[resume] $TaskId completed $($after - $script:PreflightProgressMark) plan step(s) this session ($($script:PreflightProgressMark) -> $after) -- resume budget re-armed." -ForegroundColor Green
    }
    $script:ResumeAttempts = 0
    $script:ResumeEscalated = $false
}

# Launch-failure tracking. A CLI that exits non-zero within MOE_LAUNCH_FAIL_SEC
# of starting never did any work: provider usage limit, expired credential, a
# crash at launch. Measured 2026-09-06: an account usage limit made every
# claude seat exit 1 at launch; each wrapper burned its resume budget in about
# three minutes, posted "pausing auto-resume" and then idled for hours after
# the limit had reset -- twice in one night. Such exits are NOT counted against
# the resume budget; the relaunch backs off exponentially instead (the held
# task stays held until the third one, when launch outage mode below releases it).
# A run claude stopped at its account's usage limit (AccountLimitHit) is one
# whatever its exit code, and keeps its task through the outage: measured
# 2026-11-20, an interactive seat's moe-account-switch /exit made each such run
# exit 0 after ~49 s, five counted, and the seat idled 2.5 h after the reset.
$script:LaunchFailStreak = 0
$script:LaunchFailBackoffSec = 0
$script:CliLaunchedAt = $null
$launchFailSec = 120
if ($env:MOE_LAUNCH_FAIL_SEC -match '^\d+$') { $launchFailSec = [int]$env:MOE_LAUNCH_FAIL_SEC }
$launchBackoffBaseSec = 60
if ($env:MOE_LAUNCH_BACKOFF_BASE_SEC -match '^\d+$') { $launchBackoffBaseSec = [int]$env:MOE_LAUNCH_BACKOFF_BASE_SEC }
$launchBackoffMaxSec = 900
if ($env:MOE_LAUNCH_BACKOFF_MAX_SEC -match '^\d+$') { $launchBackoffMaxSec = [int]$env:MOE_LAUNCH_BACKOFF_MAX_SEC }

# Launch outage mode (sh twin: the LAUNCH_OUTAGE block). Measured 2026-10-29: a
# codex seat whose credit was spent kept a HIGH task with 0/4 steps done behind
# the backoff above while an idle healthy seat waited, and earlier that day
# three codex tabs held two rows from ~01:53Z to 08:43Z, each ending a "CLI
# exit=1" session every ~15 min, until a human closed the tabs. Keeping the
# task assumed a launch failure clears in minutes; a spent credit or a broken
# credential lasts hours. So at the third launch failure in a row a claiming
# seat (AutoClaim, never a governor) enters outage mode: once that iteration's
# post-flight has landed and finalized the task as it was, the seat releases it
# for another seat (never with force: a refusal, or a BLOCKED hold, keeps it),
# claims no new task, and relaunches as a taskless launch probe on the same
# backoff. The first launch that runs ends the outage and claiming resumes.
# Claude seats that rotate accounts relaunch on the next account instead
# ($script:AccountRelaunch resets the streak). A third failure claude stopped at
# the usage limit (AccountLimitHit) enters no outage: the limit resets on its
# own, so the seat keeps its task and backs off.
$script:LaunchOutage = $false
# The task the seat still holds in outage, '' for none: pre-flight then skips
# claim_next_task, which CLAIMS a task for a worker that holds none.
$script:LaunchOutageHeldTaskId = ''
# The last task this outage tried to release: a held task gets one attempt.
$script:LaunchOutageReleaseTried = ''
# Set on the iteration that enters the outage, for the line its post-flight posts.
$script:LaunchOutageAnnounce = $false
$script:LaunchOutageReleaseCode = ''
$script:LaunchFailHead = ''
# MOE_COPILOT_EFFORT_UNSUPPORTED (sh twin: COPILOT_EFFORT_UNSUPPORTED): the Copilot model rejected --reasoning-effort, so no later launch of this seat passes it, MOE_COPILOT_EFFORT included.
$script:CopilotEffortUnsupported = $false
# Set only by the launch that found it: the next launch starts at once, and this exit is not a launch failure (no streak, backoff or outage).
$script:CopilotEffortRelaunch = $false

# Invoke-MoeLaunchOutageRelease TASK_ID -- moe.release_task with an outage
# handoff, fenced by the pinned attempt when there is one. $true = released;
# $false = refused or unanswered, with the daemon's codeName (else NO_ANSWER)
# in $script:LaunchOutageReleaseCode. Never force: RELEASE_NOT_ASSIGNEE,
# STEP_LEASE_HELD or ATTEMPT_SUPERSEDED mean the row is not this seat's to
# drop. whatIsDone must not read as an empty-progress handoff (releaseTask.ts
# isEmptyProgressHandoff: "nothing", "none", "no progress ..."): three of those
# in 24h park the task in BACKLOG, and a seat outage is not a task refusal.
# Twin: launch_outage_release.
function Invoke-MoeLaunchOutageRelease([string]$TaskId) {
    $script:LaunchOutageReleaseCode = 'NO_ANSWER'
    $note = @{
        whatIsDone  = "Seat outage, not a task refusal: this seat's CLI exited within ${launchFailSec}s of launch $($script:LaunchFailStreak) times in a row (last exit code $cliExitForLaunch), so this seat did no work in those launches; earlier progress on the task (completed steps, commits, handoff notes) is untouched."
        whatRemains = 'Everything the task had left before those launches: continue from its context, completed steps and earlier handoffs.'
    }
    $releaseArgs = @{ taskId = $TaskId; workerId = $WorkerId; reason = 'seat launch outage'; handoffNote = $note }
    if ($script:MoeAttemptId -and (Test-MoeGeneration $script:MoeAttemptGeneration)) {
        $releaseArgs.attemptId = $script:MoeAttemptId
        $releaseArgs.generation = $script:MoeAttemptGeneration
    }
    $released = $null
    try { $released = Invoke-MoeRpc -Tool 'release_task' -Args $releaseArgs } catch { $script:MoeRpcFailure = 'transport' }
    if ($null -ne $released) { return $true }
    # Invoke-MoeRpc keeps a daemon refusal's data.codeName.
    if ($script:MoeRpcFailure -eq 'daemon refusal' -and $script:MoeRpcCodeName) { $script:LaunchOutageReleaseCode = [string]$script:MoeRpcCodeName }
    return $false
}

# Invoke-MoeLaunchOutagePostflight -- runs once the iteration's post-flight is
# done, so the landing and finalize saw the task as it was. A failed launch that
# held a task this outage has not tried yet releases it (a BLOCKED one keeps its
# seat), and the iteration that entered the outage posts the @governors line
# with what actually happened. Twin: launch_outage_postflight.
function Invoke-MoeLaunchOutagePostflight {
    $what = ''
    if ($moeCurrentLaunchFailed -and $preflightTaskId -and [string]$preflightTaskId -ne $script:LaunchOutageReleaseTried) {
        if ([string]$finalStatus -eq 'BLOCKED') {
            $script:LaunchOutageHeldTaskId = [string]$preflightTaskId
            $what = "Kept ${preflightTaskId}: it is BLOCKED, and a resource-blocked task keeps its seat"
        } else {
            $script:LaunchOutageReleaseTried = [string]$preflightTaskId
            if (Invoke-MoeLaunchOutageRelease ([string]$preflightTaskId)) {
                $script:LaunchOutageHeldTaskId = ''
                $what = "Released $preflightTaskId for another seat"
            } else {
                $script:LaunchOutageHeldTaskId = [string]$preflightTaskId
                $what = "Could not release $preflightTaskId ($($script:LaunchOutageReleaseCode)), so this seat still holds it"
            }
        }
        Write-Host "[launch-outage] $what." -ForegroundColor Yellow
    }
    if (-not $script:LaunchOutageAnnounce) { return }
    $script:LaunchOutageAnnounce = $false
    if (-not $what) { $what = 'No task was bound to these launches, so none was released' }
    if (-not $generalChannelId) { return }
    $msg = "$($script:LaunchFailHead) $what; this seat claims no new task until a launch probe succeeds (probes back off up to ${launchBackoffMaxSec}s, next in $($script:LaunchFailBackoffSec)s)."
    try { Invoke-MoeRpc -Tool 'chat_send' -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $msg } | Out-Null } catch {}
}

# --- Claude account rotation (docs/TROUBLESHOOTING.md "Claude Account Rotation
# Issues"). Twin of the moe-agent.sh block of the same name. Before every claude
# launch the wrapper leases a subscription account from the daemon
# (moe.lease_account) and runs claude under that account's config directory.
# The directory, MOE_ACCOUNT_ID and MOE_ACCOUNT_SAMPLE_FILE enter this process's
# environment only around the spawn (Set-MoeAccountEnv / Restore-MoeAccountEnv),
# with the token variables removed for that spawn. The only file opened inside
# a config directory is an interactive seat's .claude.json, where
# moe-account-lease.mjs `trust` sets the launch directory's folder-trust key
# (human sign-off 2026-10-26, task-7a0b1881): -p seats never see Claude's trust
# dialog, a TUI on a never-trusted account would park at it. Every other
# failure mode launches unrotated; "every signed-in account is spent" and "the
# account could not be trusted" wait, holding the task.
$accountHelper = Join-Path $script:MoeScriptRoot 'moe-account-lease.mjs'
$script:AccountSampleFile = Join-Path $env:TEMP "moe-account-sample-$Role-$myPid.json"
$script:AccountSettingsFile = Join-Path $env:TEMP "moe-account-settings-$Role-$myPid.json"
$script:AccountLeasedId = ''
$script:AccountLeasedDir = ''
$script:AccountPrevId = ''
$script:AccountSampleSent = ''
$script:AccountWindows = [ordered]@{}
$script:AccountSampleRefused = $false
# The last run's sample has a window claude reported `rejected`: claude stopped
# at the account's usage limit, whatever the run's exit code (an interactive
# seat's moe-account-switch /exit is exit 0). Set by Send-MoeAccountSample.
$script:AccountLimitHit = $false
$script:AccountRelaunch = $false
$script:AccountLastFailed = ''
$script:AccountSavedEnv = $null
$accountArgs = @()
# TOKEN_ENV and PROVIDER_ENV in moe-account-lease.mjs: a token outranks the
# account's login, and the gate already stood down for a set provider switch.
$moeAccountChildEnvDrop = @('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY')

# One line from moe-account-lease.mjs ('' when it printed nothing), or $null
# when node or the helper failed.
function Invoke-MoeAccountHelper {
    param([string[]]$HelperArgs, [string]$InputText)
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($PSBoundParameters.ContainsKey('InputText')) { $out = @($InputText | & node $accountHelper @HelperArgs 2>$null) }
        else { $out = @(& node $accountHelper @HelperArgs 2>$null) }
        if ($LASTEXITCODE -ne 0) { return $null }
        return [string]($out | Select-Object -First 1)
    } catch { return $null } finally { $ErrorActionPreference = $prevEAP }
}

function Clear-MoeAccountLease {
    $script:AccountLeasedId = ''
    $script:AccountLeasedDir = ''
    $script:AccountSampleSent = ''
    $script:AccountWindows = [ordered]@{}
    $script:AccountSampleRefused = $false
    $script:AccountLimitHit = $false
    $script:accountArgs = @()
    Remove-Item -LiteralPath $script:AccountSampleFile -Force -ErrorAction SilentlyContinue
}

function Get-MoeAccountLease {
    param([switch]$BeforeClaim)
    $script:AccountLeaseWaited = $false
    if (-not (Test-Path -LiteralPath $accountHelper)) {
        if ($cliType -eq 'codex') { throw 'MOE_ACCOUNT_LEASE_UNAVAILABLE - account helper missing, refusing to guess the Codex login.' }
        Write-Host "[account] MOE_ACCOUNT_LEASE_UNAVAILABLE (moe-account-lease.mjs is missing next to this wrapper) - launching without rotation." -ForegroundColor Yellow
        return
    }
    $gate = @("$(Invoke-MoeAccountHelper -HelperArgs @('gate', $cliType))" -split "`t")
    if ($gate[0] -ceq 'off') { return }
    if ($gate[0] -ceq 'skip') { Write-Host "[account] $($gate[1])" -ForegroundColor Yellow; return }
    if ($gate[0] -cne 'go') {
        if ($cliType -eq 'codex') { throw 'MOE_ACCOUNT_LEASE_UNAVAILABLE - account helper failed, refusing to guess the Codex login.' }
        Write-Host "[account] MOE_ACCOUNT_LEASE_UNAVAILABLE (the account helper failed) - launching without rotation." -ForegroundColor Yellow
        return
    }
    # One #general line per account per call.
    $escalated = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    while ($true) {
        $leaseArgs = @{ workerId = $WorkerId }
        if ($cliType -eq 'codex') { $leaseArgs.provider = 'codex' }
        $reply = Invoke-MoeRpc -Tool 'lease_account' -Args $leaseArgs
        $replyJson = if ($null -ne $reply) { $reply | ConvertTo-Json -Depth 5 -Compress } else { '' }
        $f = @("$(Invoke-MoeAccountHelper -HelperArgs @('pick', $cliType) -InputText $replyJson)" -split "`t")
        if ($f[0] -ceq 'leased' -and $f.Count -ge 4) {
            # The real launch leases again with its task's launch directory.
            if ($BeforeClaim) { return }
            if ($script:AccountPrevId -and $script:AccountPrevId -cne $f[1]) {
                Write-Host "[account] MOE_ACCOUNT_SWITCHED from=$($script:AccountPrevId) to=$($f[1])" -ForegroundColor Yellow
            }
            $script:AccountPrevId = $f[1]
            $script:AccountLeasedId = $f[1]
            $script:AccountLeasedDir = $f[3]
            $usage = if ($f[2] -ceq '?') { 'unknown' } else { "$($f[2])%" }
            Write-Host "[account] MOE_ACCOUNT_LEASED account=$($f[1]) usage=$usage" -ForegroundColor Green
            # Only the TUI asks "Do you trust the files in this folder?"; a ps1
            # claude runs in this launcher's cwd, so that is the launch directory.
            if ($cliType -eq 'codex' -or -not $claudeInteractive) { return }
            $trust = Invoke-MoeAccountHelper -HelperArgs @('trust', $f[3], $projectPath, (Get-Location).ProviderPath)
            if ($trust -ceq 'trusted') { return }
            if ($trust -ceq 'granted') {
                Write-Host "[account] MOE_ACCOUNT_TRUST_GRANTED account=$($f[1]) project=$projectPath" -ForegroundColor Green
                return
            }
            $t = @("$trust" -split "`t")
            if ($t[0] -cne 'refused' -or $t.Count -lt 3) {
                Clear-MoeAccountLease
                Write-Host "[account] MOE_ACCOUNT_LEASE_UNAVAILABLE (the account helper failed) - launching without rotation." -ForegroundColor Yellow
                return
            }
            $trustSec = 0
            if (-not [int]::TryParse($t[1], [ref]$trustSec) -or $trustSec -lt 1) { $trustSec = 300 }
            Clear-MoeAccountLease
            Write-Host "[account] MOE_ACCOUNT_UNTRUSTED account=$($f[1]) project=$projectPath ($($t[2])) - not launching into Claude's folder-trust dialog; retry in ${trustSec}s, the held task stays held. (Ctrl+C to stop)" -ForegroundColor Yellow
            # Never the config directory: no account folder may reach the daemon.
            if ($escalated.Add($f[1])) {
                Send-MoeGeneralChat "@governors ${WorkerId}: MOE_ACCOUNT_UNTRUSTED - account $($f[1]) does not trust project $projectPath and Moe could not grant it ($($t[2])). The interactive seat waits instead of parking at Claude's folder-trust dialog. Fix: start claude once in $projectPath under that account's folder (claude-accounts/$($f[1])) and accept the trust dialog."
            }
            $script:AccountLeaseWaited = $true
            Start-Sleep -Seconds $trustSec
            continue
        }
        if ($f[0] -ceq 'wait' -and $f.Count -ge 3) {
            $waitSec = 0
            if (-not [int]::TryParse($f[1], [ref]$waitSec) -or $waitSec -lt 1) { $waitSec = 60 }
            if ($BeforeClaim) {
                Write-Host "[account] MOE_ACCOUNT_WAIT next_reset=$($f[2]) - no task claimed; checking on the next task poll." -ForegroundColor Yellow
                return
            }
            if ($f[2] -ceq 'check-Codex-sign-in') {
                Write-Host "[account] MOE_ACCOUNT_WAIT - check Codex sign-in in Accounts. Retrying in ${waitSec}s." -ForegroundColor Yellow
            } else {
                Write-Host "[account] MOE_ACCOUNT_WAIT retry_in=${waitSec}s next_reset=$($f[2]) - every signed-in account is spent; the held task stays held. (Ctrl+C to stop)" -ForegroundColor Yellow
            }
            $script:AccountLeaseWaited = $true
            Start-Sleep -Seconds $waitSec
            continue
        }
        if ($f[0] -ceq 'off') {
            if ($f.Count -gt 1 -and $f[1]) { Write-Host "[account] $($f[1])" -ForegroundColor Yellow }
            return
        }
        $why = if ($f[0] -ceq 'unavailable' -and $f.Count -gt 1 -and $f[1]) { $f[1] } else { 'the account helper failed' }
        if ($cliType -eq 'codex') { throw "MOE_ACCOUNT_LEASE_UNAVAILABLE ($why). Check the daemon version or set MOE_ACCOUNT_ROTATION=off for personal Codex." }
        Write-Host "[account] MOE_ACCOUNT_LEASE_UNAVAILABLE ($why) - launching without rotation." -ForegroundColor Yellow
        return
    }
}

function Get-MoeLaunchClaim {
    $claim = Invoke-MoeRpc -Tool 'claim_next_task' -Args $iterClaimArgs
    if ((Get-MoeProp $claim 'accountWait') -eq $true) {
        Get-MoeAccountLease -BeforeClaim
    }
    return $claim
}

# After a lease that WAITED (every account spent, or an untrusted account), the
# attempt pre-flight pinned before the wait may be gone: a release during the
# wait (the REVIEW self-heal, a governor) closes it and a peer's claim
# supersedes it. A CLI launched then carries the pre-wait prompt and a pin the
# proxy stamps on every fenced call, so each is refused ATTEMPT_SUPERSEDED
# (task-a7d02ec3). $true: launch as before (no wait, nothing pinned, or the pin
# is still this seat's current attempt). $false: launch nothing; this session's
# live-session marker is dropped, the resume attempt given back, and the caller
# re-runs pre-flight at once ($script:AccountRelaunch also keeps a -NoLoop run
# going) for a fresh claim, context and pin. Twin: account_wait_recheck.
function Test-MoeAccountWaitAttempt {
    if (-not $script:AccountLeaseWaited) { return $true }
    if (-not $script:MoeAttemptId -or $null -eq $script:MoeAttemptGeneration) { return $true }
    if (Read-MoeAttempt $preflightTaskId $script:MoeAttemptId $script:MoeAttemptGeneration) { return $true }
    Write-Host "[account] MOE_ACCOUNT_WAIT_STALE_ATTEMPT task=$preflightTaskId attempt=$($script:MoeAttemptId) generation=$($script:MoeAttemptGeneration) ($($script:MoeAttemptReadError)) - the claim ended while this seat waited for an account; not launching the pre-wait prompt, re-running pre-flight now." -ForegroundColor Yellow
    if ($moeGit) { Remove-MoeLiveMarker $moeGit.GitDir $preflightTaskId }
    Clear-MoeAccountLease
    if ($script:ResumeAttempts -gt 0) { $script:ResumeAttempts-- }
    $script:AccountRelaunch = $true
    return $false
}

# Process-scoped Git hooks: only the native CLI call owns the appended entries.
function Initialize-MoeAgentGitGuard {
    $program = @'
const fs = require('fs'), path = require('path'), cp = require('child_process');
const [project, rawTemp, gitCmd] = process.argv.slice(-3), win = process.platform === 'win32';
// Match Git's physical hooks path, including Windows 8.3 temp directories and macOS /var symlinks.
let temp = rawTemp; try { temp = fs.realpathSync.native(rawTemp); } catch {}
const native = p => win ? p.replaceAll('\\', '/') : p;
const env = { ...process.env, LC_ALL: 'C' };
// Under MOE_RUNTIME_PROTECTED=1 nothing runs by bare name: Node can look one up in the current directory or through a
// '.', relative or in-project PATH entry, so the wrapper passes git's absolute path (task-52555102).
const strict = process.env.MOE_RUNTIME_PROTECTED === '1';
const git = (cwd, args, e = env) => cp.spawnSync(gitCmd, ['-C', cwd, ...args], { env: e, encoding: 'utf8', timeout: 10000, maxBuffer: 1048576 });
const value = r => { if (r.status !== 0) throw Error('git'); return r.stdout.replace(/\n$/, ''); };
const shell = s => "'" + s.replaceAll("'", "'\\''") + "'";
let root;
try {
    const count = process.env.GIT_CONFIG_COUNT || '', n = Number(count);
    if (!/^\d*$/.test(count) || !Number.isSafeInteger(n) || n > 2147483646) throw Error('config');
    if (strict && !path.isAbsolute(gitCmd)) throw Error('path');
    const identity = git(project, ['rev-parse', '--absolute-git-dir']);
    if (identity.status === 128 && /^fatal: not a git repository\b/.test(identity.stderr || '')) {
        // A broken/redirected repository is not an ordinary non-Git project.
        if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'].some(k => process.env[k])) throw Error('identity');
        for (let dir = path.resolve(project);;) {
            try { fs.lstatSync(path.join(dir, '.git')); throw Error('identity'); }
            catch (e) { if (e.code !== 'ENOENT') throw e; }
            const parent = path.dirname(dir); if (parent === dir) break; dir = parent;
        }
        process.exit(0); // No Git protection is claimed.
    }
    const gitdir = native(value(identity));
    const top = value(git(project, ['rev-parse', '--is-bare-repository'])) === 'true'
        ? gitdir : value(git(project, ['rev-parse', '--show-toplevel']));
    const original = native(value(git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])));
    for (const p of [gitdir, original, temp]) if (!path.isAbsolute(p) || /[\x00-\x1f\x7f]/.test(p)) throw Error('path');
    root = fs.mkdtempSync(path.join(temp, 'moe-git-guard-'));
    fs.chmodSync(root, 0o700);
    if (win) {
        const powershell = strict ? path.join(process.env.SystemRoot || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
        if (strict && !path.isAbsolute(powershell)) throw Error('path');
        const acl = "$ErrorActionPreference='Stop'; $p='" + root.replaceAll("'", "''") + "'; $a=Get-Acl -LiteralPath $p; $a.SetAccessRuleProtection($true,$false); " +
            "$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','ContainerInherit,ObjectInherit','None','Allow')); Set-Acl -LiteralPath $p -AclObject $a";
        // pwsh 7 lists its own modules first in PSModulePath, and a Windows PowerShell 5.1 child that inherits it cannot load Get-Acl.
        const psenv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
        value(cp.spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(acl, 'utf16le').toString('base64')], { env: psenv, encoding: 'utf8', timeout: 10000, maxBuffer: 1048576 }));
    }
    const hooks = native(path.join(root, 'hooks')), config = native(path.join(root, 'config'));
    fs.mkdirSync(hooks, { mode: 0o700 });
    let names;
    try { names = fs.readdirSync(original); } catch (e) { if (e.code !== 'ENOENT') throw e; names = []; }
    for (const name of new Set(['pre-commit', 'pre-push', ...names])) {
        const target = shell(native(path.join(original, name)));
        const deny = ['pre-commit', 'pre-push'].includes(name)
            ? 'if [ "${MOE_ALLOW_AGENT_GIT_WRITES:-}" != 1 ]; then\n  echo "MOE_AGENT_GIT_REFUSED: the wrapper lands the work" >&2\n  exit 1\nfi\n' : '';
        fs.writeFileSync(path.join(hooks, name), '#!/bin/sh\n' + deny + `if [ -x ${target} ] && [ ! -d ${target} ]; then exec ${target} "$@"; fi\nexit 0\n`, { mode: 0o700 });
    }
    // Wildmatch, config-value quoting and shell quoting are independent layers.
    fs.writeFileSync(config, '[core]\n hooksPath = "' + hooks.replace(/[\\"]/g, '\\$&') + '"\n', { mode: 0o600 });
    const key = `includeIf.gitdir${win ? '/i' : ''}:${gitdir.replace(/[\\*?[]/g, '\\$&')}.path`;
    const added = { [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: config, GIT_CONFIG_COUNT: String(n + 1) };
    if (native(value(git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], { ...env, ...added }))) !== hooks) throw Error('validation');
    fs.writeFileSync(path.join(root, "env.json"), JSON.stringify(added), { mode: 0o600 });
    fs.writeFileSync(path.join(root, "env"), Object.entries(added).map(([k,v]) => k+"="+v+"\0").join(""), { mode: 0o600 });
    process.stdout.write(root);
} catch (error) {
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); } catch {}
    // Report only known storage errors. Never echo a path, command or child output.
    const detail = error?.code === 'ENOSPC' || error?.code === 'EDQUOT'
        ? ' (' + error.code + ') Insufficient temporary storage. Check space and quota, or point TEMP and TMP on Windows or TMPDIR in Bash to a private folder with space.'
        : '';
    process.stderr.write('MOE_AGENT_GIT_GUARD_FAILED: refusing to launch an unprotected CLI' + detail + '\n'); process.exit(1);
}
'@
    # Under MOE_RUNTIME_PROTECTED=1 the program gets git's absolute path, from an absolute PATH entry outside the
    # project (task-52555102).
    $guardGit = 'git'
    if ($script:MoeRuntimeProtected) {
        $gitExtensions = if ($PSVersionTable.PSEdition -ne 'Core' -or $IsWindows) { @('.exe') } else { @('') }
        $guardGit = Find-MoeProtectedFile 'git' $gitExtensions
        if (-not $guardGit) { throw 'MOE_AGENT_GIT_GUARD_FAILED: refusing to launch an unprotected CLI' }
    }
    $encoding = [Console]::OutputEncoding
    try {
        # Node writes UTF-8 even when gemini/grok seats keep the OEM code page.
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        # PS 5.1 quotes a native argument that contains a space but does not double its trailing backslash, so node read 'C:\x y\' as 'C:\x y"'
        # and mkdtemp failed closed. GetTempPath() always ends in a separator, so '.' names the same directory (TrimEnd turns 'C:\' into 'C:').
        $script:AgentGitGuardRoot = $program | & node - $projectPath ([IO.Path]::GetTempPath() + '.') $guardGit
        $rc = $LASTEXITCODE
    } finally {
        [Console]::OutputEncoding = $encoding
    }
    if ($rc -ne 0) { throw 'MOE_AGENT_GIT_GUARD_FAILED: refusing to launch an unprotected CLI' }
    $script:AgentGitGuard = if ($script:AgentGitGuardRoot) {
        [IO.File]::ReadAllText((Join-Path $script:AgentGitGuardRoot "env.json")) | ConvertFrom-Json
    } else { $null }
}
function Stop-MoeCopilot([string]$Message) {
    Write-Host "[ERROR] $Message" -ForegroundColor Red
    $channel = if ($generalChannelId) { $generalChannelId } else { 'general' }
    try { Invoke-MoeRpc -Tool 'chat_send' -Args @{ channel = $channel; workerId = $WorkerId; content = "@governors ${WorkerId}: $Message" } | Out-Null } catch {}
    Stop-HeartbeatSidecar
    $script:MoeExitStatus = 1
    exit 1
}

# A 5.1 seat that inherits pwsh's PSModulePath cannot load Get-Acl or Set-Acl.
function Set-MoePrivateDirectoryAcl([string]$Directory) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    if ($PSVersionTable.PSVersion.Major -ge 6) { [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($Directory), $acl) }
    else { [IO.Directory]::SetAccessControl($Directory, $acl) }
}

function New-MoeCopilotLog {
    if (-not $script:CopilotLogRoot) {
        $root = Join-Path $env:TEMP ('moe-copilot-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $root -ErrorAction Stop | Out-Null
        $script:CopilotLogRoot = $root # Cleanup owns it only after creation succeeds.
        Set-MoePrivateDirectoryAcl $root
    }
    $dir = Join-Path $script:CopilotLogRoot ('copilot-log.' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
    return $dir
}

function Test-MoeCopilotLog([string]$Directory, [string]$Phrase) { # this launch's own log dir, a fixed phrase
    foreach ($file in @(Get-ChildItem -LiteralPath $Directory -Filter '*.log' -File -ErrorAction SilentlyContinue)) {
        if (-not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -and (Select-String -LiteralPath $file.FullName -SimpleMatch -CaseSensitive -Pattern $Phrase -Quiet -ErrorAction SilentlyContinue)) { return $true }
    }
    return $false
}

function Test-MoeCopilotArgv([string[]]$LaunchArgs) {
    if ($script:CopilotArgvProbed -or $env:MOE_DISABLE_ARGV_PROBE -eq '1') { return }
    $script:CopilotArgvProbed = $true
    $previousEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue' # 5.1 must capture native stderr without throwing.
        $probeOut = @(@() | Invoke-MoeGuardedCommand @CommandArgs @LaunchArgs --help 2>&1 | ForEach-Object { "$_" })
        $probeExit = $LASTEXITCODE
        if ($probeExit -ne 0 -and ($probeOut -join "`n") -match 'unexpected argument|invalid value|unrecognized') {
            $probeLine = ($probeOut | Where-Object { $_ -match 'error|unexpected argument|invalid value|unrecognized' } | Select-Object -First 1).Trim()
            $copilotVersion = 'unknown'
            try {
                $versionOut = @(@() | Invoke-MoeGuardedCommand @CommandArgs --version 2>&1 | ForEach-Object { "$_" })
                if ($LASTEXITCODE -eq 0 -and $versionOut.Count -gt 0 -and $versionOut[0].Trim()) { $copilotVersion = $versionOut[0].Trim() }
            } catch {}
            Stop-MoeCopilot "MOE_CLI_ARGV_REJECTED: the installed copilot ($copilotVersion) rejects the wrapper's launch argv -- $probeLine. Rebuild and reinstall the Moe plugin (or pin the copilot version); relaunching cannot succeed, so this seat exits instead of looping. MOE_DISABLE_ARGV_PROBE=1 skips this check."
        }
    } finally { $ErrorActionPreference = $previousEap }
}

function Invoke-MoeGuardedCommand {
    $saved = @{}
    try {
        foreach ($p in $script:AgentGitGuard.PSObject.Properties) {
            Set-MoeGitEnv $saved $p.Name $p.Value
        }
        if ($script:MoeToolShellDir) {
            $cliPath = if ($env:PATH) { $env:PATH + [IO.Path]::PathSeparator }
            Set-MoeGitEnv $saved PATH ($cliPath + $script:MoeToolShellDir)
            Set-MoeGitEnv $saved MOE_TOOL_NODE $script:MoeToolShellNode
            Set-MoeGitEnv $saved MOE_TOOL_SCRIPT $script:MoeToolShellScript
        }
        if ($script:CliExitGuard) { $global:LASTEXITCODE = Invoke-MoeCliExitGuard $args }
        elseif ($MyInvocation.ExpectingInput) { $input | & $Command @args } else { & $Command @args }
        $code = $LASTEXITCODE
    } finally {
        Restore-MoeGitEnv $saved
    }
    $global:LASTEXITCODE = $code
}
function Set-MoeGitEnv($Saved, $Name, $Value) {
    $Saved[$Name] = [Environment]::GetEnvironmentVariable($Name)
    [Environment]::SetEnvironmentVariable($Name, $Value)
}
function Restore-MoeGitEnv($Saved) {
    foreach ($name in $Saved.Keys) {
        # In pwsh 7.5+ an ordinary $null would leave an empty variable.
        if ($null -eq $Saved[$name]) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value) }
        else { [Environment]::SetEnvironmentVariable($name, $Saved[$name]) }
    }
}
function Remove-MoeAgentGitGuard {
    if ($script:AgentGitGuardRoot) { Remove-Item -LiteralPath $script:AgentGitGuardRoot -Recurse -Force }
    $script:AgentGitGuardRoot = $null
    $script:AgentGitGuard = $null
}

function Initialize-MoeToolShell {
    try {
        $runner = Join-Path $script:MoeScriptRoot 'moe-tool.mjs'
        if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) { throw 'moe-tool.mjs is missing' }
        $node = if ($script:MoeNode) { $script:MoeNode } else { (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Path }
        $sep = [IO.Path]::PathSeparator
        $base = [IO.Path]::GetTempPath()
        if ($base.Contains([string]$sep)) { $base = '' }
        if ($script:MoeRuntimeProtected) {
            $base = Find-MoeProtectedFile '' @() $base
            if (-not $base -and $moeScratchProfile -and -not $moeScratchProfile.Contains([string]$sep)) {
                $profileDir = Find-MoeProtectedFile '' @() $moeScratchProfile
                if ($profileDir -and -not $profileDir.Contains([string]$sep)) {
                    $fallback = Join-Path $profileDir '.moe'
                    [void][IO.Directory]::CreateDirectory($fallback)
                    $base = Find-MoeProtectedFile '' @() $fallback
                }
            }
        }
        if (-not $base -or $base.Contains([string]$sep)) { throw 'no usable temporary directory' }
        $dir = Join-Path $base ('moe-tool.' + [guid]::NewGuid().ToString('N'))
        $null = New-Item -ItemType Directory -Path $dir -ErrorAction Stop
        $script:MoeToolShellDir = $dir
        $windows = $PSVersionTable.PSEdition -ne 'Core' -or $IsWindows
        if ($windows) {
            Set-MoePrivateDirectoryAcl $dir
        } else {
            & chmod 700 $dir
            if ($LASTEXITCODE -ne 0) { throw 'cannot restrict the start directory' }
        }
        $sh = Join-Path $dir 'moe-tool'
        [IO.File]::WriteAllText($sh, ('#!/bin/sh' + "`n" + 'exec "$MOE_TOOL_NODE" "$MOE_TOOL_SCRIPT" "$@"' + "`n"))
        [IO.File]::WriteAllText((Join-Path $dir 'moe-tool.ps1'), ('& $env:MOE_TOOL_NODE $env:MOE_TOOL_SCRIPT @args' + "`n" + 'exit $LASTEXITCODE' + "`n"))
        if (-not $windows) {
            & chmod 700 $sh
            if ($LASTEXITCODE -ne 0) { throw 'cannot make the start file executable' }
        }
        $script:MoeToolShellNode = $node
        $script:MoeToolShellScript = $runner
    } catch {
        Remove-MoeToolShell
        Write-Host "[WARN] MOE_TOOL_SHELL_UNAVAILABLE: $($_.Exception.Message); this CLI starts without the moe-tool command" -ForegroundColor Yellow
    }
}

function Remove-MoeToolShell {
    if ($script:MoeToolShellDir) {
        try { Remove-Item -LiteralPath $script:MoeToolShellDir -Recurse -Force -ErrorAction Stop } catch {}
        $script:MoeToolShellDir = $null
    }
}

# Unlike the CLI-only hooks, this applies to the wrapper and all its children.
function Disable-MoeSeatFsmonitor($Saved) {
    $count = 0
    $raw = $env:GIT_CONFIG_COUNT
    # Leave room for both Git entries.
    if ($raw -and ($raw -cnotmatch '^[0-9]+\z' -or -not [int]::TryParse($raw, [ref]$count) -or $count -gt 2147483645)) {
        throw 'MOE_AGENT_GIT_GUARD_FAILED: invalid GIT_CONFIG_COUNT'
    }
    if ($count -gt 0 -and
        [string]::Equals([Environment]::GetEnvironmentVariable("GIT_CONFIG_KEY_$($count - 1)"), 'core.fsmonitor') -and
        [string]::Equals([Environment]::GetEnvironmentVariable("GIT_CONFIG_VALUE_$($count - 1)"), 'false')) { return }
    Set-MoeGitEnv $Saved "GIT_CONFIG_KEY_$count" 'core.fsmonitor'
    Set-MoeGitEnv $Saved "GIT_CONFIG_VALUE_$count" 'false'
    Set-MoeGitEnv $Saved GIT_CONFIG_COUNT ($count + 1)
}

# The values never leave this process: they are held in memory only to put
# back right after the spawn, so an unrotated launch later still sees them.
function Set-MoeAccountEnv {
    $script:AccountSavedEnv = $null
    if (-not $script:AccountLeasedId) { return }
    $saved = @{}
    if ($cliType -eq 'codex') {
        $drop = @('CODEX_API_KEY','OPENAI_API_KEY','CODEX_ACCESS_TOKEN','CODEX_AUTH_TOKEN','OPENAI_BASE_URL','CODEX_SQLITE_HOME','CODEX_THREAD_ID')
        $bind = @{ CODEX_HOME = $script:AccountLeasedDir }
    } else {
        $drop = $moeAccountChildEnvDrop
        $bind = @{ CLAUDE_CONFIG_DIR = $script:AccountLeasedDir; MOE_ACCOUNT_ID = $script:AccountLeasedId; MOE_ACCOUNT_SAMPLE_FILE = $script:AccountSampleFile }
    }
    foreach ($name in @($bind.Keys) + $drop) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
    $script:AccountSavedEnv = $saved
    foreach ($name in $bind.Keys) { [Environment]::SetEnvironmentVariable($name, $bind[$name]) }
    # PowerShell 7.5+ binds $null to an empty string for a .NET string parameter.
    # A provider can distinguish an empty credential from an absent credential.
    foreach ($name in $drop) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value) }
}

function Restore-MoeAccountEnv {
    if (-not $script:AccountSavedEnv) { return }
    foreach ($name in $script:AccountSavedEnv.Keys) {
        $value = $script:AccountSavedEnv[$name]
        if ($null -eq $value) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value) }
        else { [Environment]::SetEnvironmentVariable($name, $value) }
    }
    $script:AccountSavedEnv = $null
}

# Sends the latest usage sample (written by the stream parser, the statusline,
# or moe-account-switch when claude stopped at the limit) once, and sets
# AccountSampleRefused and AccountLimitHit from it (twin: report_account_sample).
# $false only when the daemon did not take it.
function Send-MoeAccountSample {
    $script:AccountLimitHit = $false
    if (-not $script:AccountLeasedId -or -not (Test-Path -LiteralPath $script:AccountSampleFile)) { return $true }
    $body = try { [IO.File]::ReadAllText($script:AccountSampleFile) } catch { '' }
    if (-not $body) { return $true }
    $sample = try { $body | ConvertFrom-Json -ErrorAction Stop } catch { $null }
    if (-not $sample -or [string]$sample.accountId -cne $script:AccountLeasedId) { return $true }
    if ($sample.refused -eq $true) {
        $script:AccountSampleRefused = $true
        if ($cliType -eq 'codex') { $script:AccountLimitHit = $true }
    }
    if ($sample.windows) {
        foreach ($window in $sample.windows.PSObject.Properties) {
            if ($window.Value -and $window.Value.PSObject.Properties['status'] -and [string]$window.Value.status -ceq 'rejected') { $script:AccountLimitHit = $true }
        }
    }
    if ($body -ceq $script:AccountSampleSent) { return $true }
    $sent = Invoke-MoeRpc -Tool 'report_account_usage' -Args @{ workerId = $WorkerId; accountId = $script:AccountLeasedId
        windows = $sample.windows; refused = ($sample.refused -eq $true) }
    if ($null -eq $sent) { return $false }
    $script:AccountSampleSent = $body
    return $true
}

# --- Verified-local seat VM (CQ-M07n3). Twin: CQ-M07m3 at af8ca2bb. -----------
$script:AgentSeatCli = Join-Path $script:MoeScriptRoot 'local-runner\agent-seat.mjs'
if ($env:MOE_AGENT_SEAT_PATH) {
    if ($script:MoeRuntimeProtected) {
        [Console]::Error.WriteLine('[WARN] MOE_VERIFIED_LOCAL_SEAT_PATH_IGNORED: MOE_AGENT_SEAT_PATH is ignored under MOE_RUNTIME_PROTECTED=1; only the bundled local-runner/agent-seat.mjs runs.')
    } else { $script:AgentSeatCli = $env:MOE_AGENT_SEAT_PATH }
}
$script:SeatVmInstance = ''
# Twin: seat_cli. Only stdout is captured; stderr is never outcome input.
function Invoke-MoeSeatCli {
    param([string[]]$SeatArgs, [string]$InputText, [string]$BackgroundOut)
    $saved = @{}; $prev = $ErrorActionPreference; $script:SeatCliExit = 1
    $encoding = $global:OutputEncoding; $consoleEncoding = [Console]::OutputEncoding; $inputEncoding = [Console]::InputEncoding
    try {
        # 5.1 uses both pipe/console encoders; also override a caller's local preference.
        $global:OutputEncoding = New-Object Text.UTF8Encoding($false)
        $OutputEncoding = $global:OutputEncoding; [Console]::InputEncoding = $global:OutputEncoding
        [Console]::OutputEncoding = $global:OutputEncoding
        foreach ($n in @('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY')) {
            $saved[$n] = [Environment]::GetEnvironmentVariable($n); Remove-Item -LiteralPath "Env:\$n" -ErrorAction SilentlyContinue
        }
        $ErrorActionPreference = 'Continue'
        if ($BackgroundOut) {
            return (Start-Process -FilePath $(if ($script:MoeNode) { $script:MoeNode } else { 'node' }) -ArgumentList (ConvertTo-MoeArgumentLine (@($script:AgentSeatCli) + $SeatArgs)) -RedirectStandardOutput $BackgroundOut -NoNewWindow -PassThru -ErrorAction Stop -WorkingDirectory ([System.Management.Automation.WildcardPattern]::Escape((Get-Location -PSProvider FileSystem).ProviderPath)))
        }
        if ($PSBoundParameters.ContainsKey('InputText')) { $InputText | & node $script:AgentSeatCli @SeatArgs }
        else { & node $script:AgentSeatCli @SeatArgs }
        $script:SeatCliExit = $LASTEXITCODE
    } finally {
        foreach ($n in $saved.Keys) {
            if ($null -eq $saved[$n]) { Remove-Item -LiteralPath "Env:\$n" -ErrorAction SilentlyContinue }
            else { [Environment]::SetEnvironmentVariable($n, $saved[$n]) }
        }
        $global:OutputEncoding = $encoding; [Console]::OutputEncoding = $consoleEncoding; [Console]::InputEncoding = $inputEncoding
        $ErrorActionPreference = $prev
    }
}
# Twin: seat_result_code. Never interpolate arbitrary child diagnostics.
function ConvertFrom-MoeSeatReply([string]$Line) {
    # pwsh 7 unwraps a one-element JSON array; require an object before parsing.
    if (-not $Line.TrimStart().StartsWith('{')) { return $null }
    try { return ($Line | ConvertFrom-Json -ErrorAction Stop) } catch { return $null }
}
# Twin: seat_result_code.
function Get-MoeSeatResultCode($Reply, [int]$ExitCode) {
    if ($Reply.code -is [string] -and $Reply.code -cmatch '^[A-Z][A-Z0-9_]{0,63}\z') { return $Reply.code }
    return "exit $ExitCode"
}
# Twin: seat_vm_start. Record ownership before releasing a deferred Ctrl+C.
function Start-MoeSeatVm {
    $o = $null; $script:SeatStartCode = 'exit 1'
    Set-MoeCtrlCDeferred $true
    try {
        $reply = @(Invoke-MoeSeatCli -SeatArgs @('seat-start', '--project', "$projectPath", '--worker', $WorkerId, '--runner', $script:MoeProcessStartedAt, '--host', $script:MoeHost))
        $o = ConvertFrom-MoeSeatReply ($reply -join "`n")
        if ($script:SeatCliExit -eq 0 -and $o.ok -is [bool] -and $o.ok -and $o.instance -is [string] -and $o.instance -cmatch '^moe-vm-[0-9a-f]{20}\z') { $script:SeatVmInstance = $o.instance }
        $script:SeatStartCode = Get-MoeSeatResultCode $o $script:SeatCliExit
    } catch { $script:SeatStartCode = 'exit 1' }
    finally { Set-MoeCtrlCDeferred $false }
    if (-not $script:SeatVmInstance) { return $false }
    Write-Host "[seat] started $script:SeatVmInstance"
    return $true
}
# Twin: seat_vm_stop. Forget first, bound the own child, never signal it.
function Stop-MoeSeatVm {
    if (-not $script:SeatVmInstance) { return }
    $instance = $script:SeatVmInstance; $script:SeatVmInstance = ''; $out = ''; $p = $null
    try {
        $out = [IO.Path]::GetTempFileName()
        $p = Invoke-MoeSeatCli -BackgroundOut $out -SeatArgs @('seat-stop', '--project', "$projectPath", '--worker', $WorkerId, '--runner', $script:MoeProcessStartedAt, '--host', $script:MoeHost, '--instance', $instance)
        $null = $p.Handle
        if (-not $p.WaitForExit(120000)) { [Console]::Error.WriteLine("[WARN] MOE_SEAT_STOP_TIMEOUT: instance=$instance"); return }
        $o = ConvertFrom-MoeSeatReply ([IO.File]::ReadAllText($out))
        if ($p.ExitCode -eq 0 -and $o.ok -is [bool] -and $o.ok) { Write-Host "[seat] stopped $instance" }
        else { [Console]::Error.WriteLine("[WARN] MOE_SEAT_STOP_FAILED: $(Get-MoeSeatResultCode $o $p.ExitCode) instance=$instance") }
    } catch { [Console]::Error.WriteLine("[WARN] MOE_SEAT_STOP_FAILED: exit 1 instance=$instance") }
    finally {
        if ($p) { $p.Dispose() }
        if ($out) { Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue }
    }
}

# --- Verified-local check dispatch (CQ-M07s). Twin: CQ-M07r at 9e9e7345. -------
# Under the strong profile a worktree completion's L6 runs the task's owed checks
# in check VMs: the bundled local-runner/check-dispatch.mjs on the frozen candidate
# commit (tree M, sole parent B), never the qualityGate on this host.
# MOE_CHECK_DISPATCH_PATH overrides that CLI only without MOE_RUNTIME_PROTECTED=1.
# Only fixed codes and a fullmatched environment id leave its reply, and its stderr
# is discarded.
$script:CheckDispatchGraceSec = 120
$script:CheckDispatchProcess = $null
$script:CheckDispatchStopFile = $null
$script:CheckDispatchCode = ''
# Twin: resolve_check_dispatch_cli.
function Resolve-MoeCheckDispatchCli {
    $script:CheckDispatchCli = Join-Path $script:MoeScriptRoot 'local-runner\check-dispatch.mjs'
    if (-not $env:MOE_CHECK_DISPATCH_PATH) { return }
    if ($script:MoeRuntimeProtected) {
        [Console]::Error.WriteLine('[WARN] MOE_CHECK_DISPATCH_PATH_IGNORED: MOE_CHECK_DISPATCH_PATH is ignored under MOE_RUNTIME_PROTECTED=1; only the bundled local-runner/check-dispatch.mjs runs.')
    } else { $script:CheckDispatchCli = $env:MOE_CHECK_DISPATCH_PATH }
}
Resolve-MoeCheckDispatchCli
# A reply object's key, matched case-sensitively like Python's dict, or $null.
function Find-MoeReplyKey($Object, [string]$Name) {
    if ($Object -isnot [System.Management.Automation.PSCustomObject]) { return $null }
    foreach ($p in $Object.PSObject.Properties) { if ($p.Name -ceq $Name) { return $p } }
    return $null
}
# Twin: check_dispatch_verdict. PASS, or the fixed code that refuses the reply in
# file OUT with exit RC, plus ' environment=<id>' for a stop naming a well-formed
# one. A stop or a code beats exit 0, and nothing else from the reply is ever
# returned. A read error throws; the caller refuses it as REPLY_INVALID.
function Get-MoeCheckDispatchVerdict([string]$Out, [int]$Rc, [string]$Task, [string]$Cand) {
    $bad = 'MOE_CHECK_DISPATCH_REPLY_INVALID'; $fixed = '^[A-Z][A-Z0-9_]{0,63}\z'
    try { $f = [IO.File]::OpenRead($Out) } catch {
        $x = $_.Exception.GetBaseException()
        if ($x -is [IO.FileNotFoundException] -or $x -is [IO.DirectoryNotFoundException]) { return 'MOE_CHECK_DISPATCH_NO_REPORT' }
        throw
    }
    $raw = New-Object byte[] 1048577; $n = 0
    try { while ($n -lt $raw.Length) { $k = $f.Read($raw, $n, $raw.Length - $n); if ($k -le 0) { break }; $n += $k } } finally { $f.Dispose() }
    if ($n -eq 0) { return 'MOE_CHECK_DISPATCH_NO_REPORT' }
    if ($n -gt 1048576) { return $bad }
    try { $text = (New-Object Text.UTF8Encoding($false, $true)).GetString($raw, 0, $n) } catch { return $bad }
    if ($text.EndsWith("`n")) { $text = $text.Substring(0, $text.Length - 1) }
    # pwsh 7 unwraps a one-element JSON array; require an object before parsing.
    if ($text.Contains("`n") -or $text.Contains("`r") -or -not $text.TrimStart(' ', "`t").StartsWith('{')) { return $bad }
    try { $d = $text | ConvertFrom-Json -ErrorAction Stop } catch { return $bad }
    if ($d -isnot [System.Management.Automation.PSCustomObject]) { return $bad }
    $s = Find-MoeReplyKey $d 'stopped'
    if ($s) {
        $c = Find-MoeReplyKey $s.Value 'code'; $e = Find-MoeReplyKey $s.Value 'environment'
        if (-not $c -or $c.Value -isnot [string] -or $c.Value -cnotmatch $fixed) { return $bad }
        if ($e -and $e.Value -is [string] -and $e.Value -cmatch '^moe-local-vm-v1:[0-9a-f]{64}\z') { return "$($c.Value) environment=$($e.Value)" }
        return $c.Value
    }
    $c = Find-MoeReplyKey $d 'code'
    if ($c) { if ($c.Value -is [string] -and $c.Value -cmatch $fixed) { return $c.Value }; return $bad }
    $t = Find-MoeReplyKey $d 'taskId'; $i = Find-MoeReplyKey $d 'candidateId'; $r = Find-MoeReplyKey $d 'results'
    if (-not $t -or $t.Value -isnot [string] -or $t.Value -cne $Task -or -not $i -or $i.Value -isnot [string] -or $i.Value -cne $Cand -or
        -not $r -or $r.Value -isnot [System.Array]) { return $bad }
    if ($Rc -ne 0) { return 'MOE_CHECK_DISPATCH_NOT_PASSED' }
    if ($r.Value.Count -gt 0) { return 'PASS' }
    return $bad
}
# Twin: stop_check_dispatch. Windows has no SIGTERM the wrapper could send this
# child alone, and a console Ctrl+C reaches every process on the console. So the
# dispatch runs with `--stop-file <path>`, a path that does not exist until now:
# creating it is the stop, and check-dispatch.mjs then deletes its VM and exits as
# on SIGTERM. Rewriting it is harmless, so no once-flag is needed. Wait GRACE
# seconds for the child to exit, then end its tree by the recorded process id only,
# never by name. A child with no recorded stop file gets only the grace and the
# kill. The record is cleared last, outside any finally: a pipeline stop mid-wait
# leaves it, so the invoker's finally and the outer finally still finish the stop.
function Stop-MoeCheckDispatch([int]$GraceSec = 0) {
    $p = $script:CheckDispatchProcess
    if (-not $p) { return }
    $ErrorActionPreference = 'Continue'
    $stop = $script:CheckDispatchStopFile
    try {
        if (-not $p.HasExited) {
            if ($stop) {
                try { [IO.File]::WriteAllText($stop, '') } catch [System.Management.Automation.PipelineStoppedException] { throw } catch {}
            }
            if (-not $p.WaitForExit($GraceSec * 1000)) {
                & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /T /F /PID $p.Id 2>&1 | Out-Null
                $null = $p.WaitForExit(5000)
            }
        }
    } catch [System.Management.Automation.PipelineStoppedException] { throw } catch {}
    if ($stop) { Remove-Item -LiteralPath $stop -Force -ErrorAction SilentlyContinue }
    $p.Dispose(); $script:CheckDispatchProcess = $null; $script:CheckDispatchStopFile = $null
}
# Twin: run_check_dispatch's child. Spawns node on the CLI with the credentials and
# the Git location variables removed, stdin empty, stdout to a file and stderr
# discarded, then polls it in 1 s slices (a Ctrl+C lands between them) up to MS.
# Its stop file is only named here, never created (not GetTempFileName, which
# creates its file and would stop the dispatch at once).
function Invoke-MoeCheckDispatchChild([string]$Node, [long]$Ms, [hashtable]$Frozen) {
    $files = @(); $saved = @{}
    try {
        try {
            $files = @([IO.Path]::GetTempFileName(), [IO.Path]::GetTempFileName(), [IO.Path]::GetTempFileName())
            $stop = Join-Path ([IO.Path]::GetTempPath()) "moe-check-dispatch-$([guid]::NewGuid().ToString('N')).stop"
            $files += $stop
            Write-Host "Post-flight: owed checks in check VMs: task $preflightTaskId candidate $($Frozen.CandidateId)" -ForegroundColor Cyan
            foreach ($n in @('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR')) {
                $saved[$n] = [Environment]::GetEnvironmentVariable($n); Remove-Item -LiteralPath "Env:\$n" -ErrorAction SilentlyContinue
            }
            $script:CheckDispatchProcess = Start-Process -FilePath $Node -ArgumentList (ConvertTo-MoeArgumentLine @($script:CheckDispatchCli, '--project', "$projectPath", '--task', $preflightTaskId, '--commit', $Frozen.Commit, '--stop-file', $stop)) -RedirectStandardInput $files[0] -RedirectStandardOutput $files[1] -RedirectStandardError $files[2] -NoNewWindow -PassThru -ErrorAction Stop -WorkingDirectory ([System.Management.Automation.WildcardPattern]::Escape((Get-Location -PSProvider FileSystem).ProviderPath))
            $script:CheckDispatchStopFile = $stop
        } catch { return 'MOE_CHECK_DISPATCH_NO_REPORT' }
        finally { foreach ($n in $saved.Keys) { if ($null -ne $saved[$n]) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) } } }
        $p = $script:CheckDispatchProcess; $null = $p.Handle; $clock = [Diagnostics.Stopwatch]::StartNew()
        while (-not $p.WaitForExit(1000)) {
            if ($clock.ElapsedMilliseconds -ge $Ms) { Stop-MoeCheckDispatch $script:CheckDispatchGraceSec; return 'MOE_CHECK_DISPATCH_TIMEOUT' }
        }
        $rc = $p.ExitCode; Stop-MoeCheckDispatch 0
        if ($rc -isnot [int]) { $rc = 1 }   # an unknown exit is never a pass
        try { return (Get-MoeCheckDispatchVerdict $files[1] $rc $preflightTaskId $Frozen.CandidateId) } catch { return 'MOE_CHECK_DISPATCH_REPLY_INVALID' }
    } finally {
        Stop-MoeCheckDispatch $script:CheckDispatchGraceSec   # only an interrupted wait still holds the record
        foreach ($f in $files) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
    }
}
# Twin: run_check_dispatch. L6 under the strong profile: check-dispatch.mjs on the
# frozen candidate's commit for this task, whose report must name that candidate.
# $true only on PASS. Otherwise $false with $script:CheckDispatchCode set and,
# after the project-top refusal, one `[WARN] MOE_CHECK_DISPATCH_REFUSED: <verdict>`
# line. It never runs the qualityGate or records a CheckRun: the dispatch records
# its own over /runner. The bound and its lease arithmetic are the sh twin's:
# MOE_CHECK_DISPATCH_TIMEOUT_SEC, default 3600 s = check-dispatch.mjs's CHECK_BUDGET_MS.
function Invoke-MoeCheckDispatch([hashtable]$Git, [hashtable]$Frozen) {
    $script:CheckDispatchCode = ''
    if ($Git.Rel) {
        Write-Host '[WARN] MOE_WORKTREE_PROJECT_NOT_TOP: a worktree-mode qualityGate needs the project at the repository top; refusing branch commit.' -ForegroundColor Yellow
        $script:CheckDispatchCode = 'MOE_WORKTREE_PROJECT_NOT_TOP'; return $false
    }
    $ms = Get-MoeLandLeaseBudget $(if ($env:MOE_CHECK_DISPATCH_TIMEOUT_SEC) { $env:MOE_CHECK_DISPATCH_TIMEOUT_SEC } else { '3600' })
    $node = $script:MoeNode
    if (-not $node) { $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($found) { $node = $found.Path } }
    if ($null -eq $ms) { $verdict = 'MOE_CHECK_DISPATCH_TIMEOUT_INVALID' }
    elseif (-not $node -or -not (Test-Path -LiteralPath $script:CheckDispatchCli -PathType Leaf)) { $verdict = 'MOE_CHECK_DISPATCH_UNAVAILABLE' }
    else { $verdict = Invoke-MoeCheckDispatchChild $node $ms $Frozen }
    if ($verdict -ceq 'PASS') {
        Write-Host "[OK] check VMs passed every owed check of candidate $($Frozen.CandidateId)." -ForegroundColor Green
        return $true
    }
    $script:CheckDispatchCode = $verdict
    [Console]::Error.WriteLine("[WARN] MOE_CHECK_DISPATCH_REFUSED: $verdict")
    return $false
}

# Twin: seat_job_outcome. Only the FINAL stdout line is host-owned, never a guest's earlier marker.
function Get-MoeSeatJobOutcome([string]$Line, [string]$Commit) {
    $o = ConvertFrom-MoeSeatReply $Line
    if ($o -isnot [System.Management.Automation.PSCustomObject] -or ($o.seatJob -isnot [int] -and $o.seatJob -isnot [long]) -or $o.seatJob -ne 1 -or
        $o.ok -isnot [bool] -or -not $o.ok -or $o.role -isnot [string] -or $o.role -cne $Role -or $o.commit -isnot [string] -or $o.commit -cne $Commit) { return $null }
    foreach ($id in @($o.baseTree, $o.tree)) { if ($id -isnot [string] -or $id -cnotmatch '^[0-9a-f]{40}([0-9a-f]{24})?\z') { return $null } }
    if (($o.exitCode -isnot [int] -and $o.exitCode -isnot [long]) -or $o.exitCode -lt 0 -or $o.exitCode -gt 255) { $o | Add-Member -NotePropertyName exitCode -NotePropertyValue 1 -Force }
    return $o
}
# Twin: seat_credential_announce. Best effort; never a value or a path.
function Send-MoeVmCredentialAnnounce([string]$Detail) {
    $channel = if ($generalChannelId) { $generalChannelId } else { 'general' }
    try { Invoke-MoeRpc -Tool 'chat_send' -Args @{ channel = $channel; workerId = $WorkerId; content = "@governors ${WorkerId}: MOE_VM_CREDENTIAL_UNAVAILABLE - $Detail" } 6>$null | Out-Null } catch {}
}
# The claude words the signin-state probe passes after a failed run ("$COMMAND_BIN"
# "${COMMAND_ARGV[@]}" in the sh twin). A protected CLI probes extensionless, so
# the helper resolves PATHEXT in the trusted dir only.
function Get-MoeAccountProbeWords {
    if ($script:MoeProtectedCli) { return @([IO.Path]::Combine([IO.Path]::GetDirectoryName($Command), [IO.Path]::GetFileNameWithoutExtension($Command))) }
    return @($Command) + @($CommandArgs | Where-Object { $null -ne $_ })
}
# Twin: warn_codex_folder_trust, which says why. Set-MoeAccountEnv has already set a
# leased account's CODEX_HOME.
function Write-MoeCodexFolderTrust {
    $folder = $script:cliRoot
    $trust = Invoke-MoeAccountHelper -HelperArgs (@('codex-trust', $folder) + (Get-MoeAccountProbeWords))
    if ($trust -ceq 'trusted') { return }
    if ($trust -cne 'untrusted') {
        Write-Host "[WARN] Could not check whether Codex trusts $folder. If it does not, Codex asks in this terminal before the session starts." -ForegroundColor Yellow
        return
    }
    $who = if ($script:AccountLeasedId) { "Account $($script:AccountLeasedId)" } else { 'The default Codex login' }
    $fact = "$who does not trust $folder. Codex asks about this folder, and the seat starts no session until someone answers in its terminal."
    Write-Host "[WARN] MOE_CODEX_FOLDER_UNTRUSTED: $fact" -ForegroundColor Yellow
    try { Invoke-MoeRpc -Tool 'chat_send' -Args @{ channel = 'governors'; workerId = $WorkerId; content = "@governors ${WorkerId}: MOE_CODEX_FOLDER_UNTRUSTED - $fact" } 6>$null | Out-Null } catch {}
}
# A VM job gets only the access token, never the refresh token, so the job
# cannot outlive that token. Claude renews only in the token's last 5 minutes,
# so a token with less than an hour left waits for that window instead of
# starting a job that would die partway.
$script:VmJobMinTokenSec = 3600
# Twin: seat_wait_credential. Wait outside launch timing. Re-lease and recheck the
# pinned attempt after each wait, like the account loop: a released task never
# launches stale. $false: launch nothing; the caller re-runs pre-flight.
# vm-credential-state never prints a credential, so its reply may be logged.
function Wait-MoeVmCredential {
    $sec = 0
    if (-not [int]::TryParse("$(Invoke-MoeAccountHelper -HelperArgs @('retry-sec'))", [ref]$sec) -or $sec -lt 1) { $sec = 300 }
    $escalated = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    while ($true) {
        $reason = 'no-lease'
        if ($script:AccountLeasedId) {
            $state = Invoke-MoeAccountHelper -HelperArgs (@('vm-credential-state', $script:AccountLeasedId, $script:AccountLeasedDir) + (Get-MoeAccountProbeWords))
            if ($state -ceq 'minted') { Write-Host "[seat] VM credential account=$($script:AccountLeasedId) source=minted"; return $true }
            if ($state -cmatch '^signin\t(.*)\z') {
                $iso = $Matches[1]; $reason = 'unknown'; $t = [datetime]::MinValue
                if ($iso -cmatch '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z\z' -and [datetime]::TryParseExact($iso, "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
                        [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal', [ref]$t)) {
                    if ([long][Math]::Floor(($t - [datetime]::UtcNow).TotalSeconds) -ge $script:VmJobMinTokenSec) {
                        Write-Host "[seat] VM credential account=$($script:AccountLeasedId) source=signin expires=$iso"; return $true
                    }
                    $reason = 'short-life'
                }
            } elseif ($state -cmatch '^unavailable\t(.*)\z') { $reason = $Matches[1] }
            else { $reason = 'unknown' }
        }
        if ($reason -cnotmatch '^[a-z][a-z-]{0,31}\z') { $reason = 'unknown' }
        $account = if ($script:AccountLeasedId) { $script:AccountLeasedId } else { 'none' }
        Write-Host "[WARN] MOE_VM_CREDENTIAL_UNAVAILABLE account=$account reason=$reason; retrying in ${sec}s (Ctrl+C to stop)"
        if ($escalated.Add($account)) { Send-MoeVmCredentialAnnounce "account=$account reason=$reason; sign the account in again on this host (Accounts tab, or 'accounts login <id>'), or set an optional VM token ('accounts vm-token <id>'). The task stays held." }
        Start-Sleep -Seconds $sec
        $script:AccountLeaseWaited = $true
        if (-not (Test-MoeAccountWaitAttempt)) { return $false }
        Clear-MoeAccountLease; Get-MoeAccountLease
        if (-not (Test-MoeAccountWaitAttempt)) { return $false }
    }
    return $true
}
# Twin: seat_rescue_candidate. The helper's Rc 1 refusals are read-only. Retain an
# admitted tree before holding on a moved base or dirty W; never overwrite those unrelated bytes.
function Save-MoeVmCandidateRescue([string]$Commit, [string]$Tree) {
    if (@('MOE_VM_CANDIDATE_HEAD_MOVED', 'MOE_VM_CANDIDATE_BASE_MISMATCH', 'MOE_VM_CANDIDATE_DIRTY') -cnotcontains $script:MoeLandingResult.Code) { return }
    $w = "$script:MoeWtPath"; $msgFile = ''; $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $one = { param([string[]]$A) $o = Invoke-MoeGit -Top $w -GitArgs $A; if ($o.Rc -eq 0) { ($o.Out -join "`n").Trim() } else { '' } }
    try {
        $g = @{ Top = $w; GitDir = (& $one @('rev-parse', '--absolute-git-dir')); Rel = '' }
        $dt = Invoke-MoeGit -Top $w -GitArgs @('diff-tree', '-r', '-z', '--name-only', '--no-renames', $Commit, $Tree)
        if ($g.GitDir -and (& $one @('cat-file', '-t', $Commit)) -ceq 'commit' -and (& $one @('cat-file', '-t', $Tree)) -ceq 'tree' -and $dt.Rc -eq 0) {
            $paths = @(($dt.Out -join "`n").Split([char]0) | Where-Object { $_ })
            $msg = New-MoeCommitMessage -Kind 'rescue' -TaskId $preflightTaskId -Title $preflightTaskTitle -Status 'WORKING' -ReopenCount 0 -Role $Role -Sid $moeSid -CliExit 0 -Recovered $false -PathCount $paths.Count -InferredCount 0 -Contested @() -Reason 'vm-helper-refused'
            $msgFile = Write-MoeMessageFile $g.GitDir $preflightTaskId $msg
            $new = & $one @('commit-tree', $Tree, '-p', $Commit, '-F', $msgFile)
            $attr = @{ Candidates = @($paths | ForEach-Object { @{ Path = $_; Inferred = $false } }); Skipped = @(); Contested = @() }
            if ($new -cmatch '^[0-9a-f]{40}([0-9a-f]{24})?\z' -and (Invoke-MoeRescueRef -Git $g -TaskId $preflightTaskId -Reason 'vm-helper-refused' -Title "$preflightTaskTitle" -Status 'WORKING' -Sid $moeSid -Attr $attr -Sha $new)) { return }
        }
    } catch {} finally {
        if ($msgFile) { Remove-Item -LiteralPath $msgFile -Force -ErrorAction SilentlyContinue }
        $ErrorActionPreference = $prev
    }
    [Console]::Error.WriteLine("[WARN] MOE_VM_CANDIDATE_RESCUE_FAILED: task=$preflightTaskId commit=$Commit tree=$Tree; manual recovery required.")
}
# Twin: run_vm_job + seat_credential_stream. The credential stays in memory and the stdin pipe only.
function Invoke-MoeVmJob {
    $token = $null; $json = $null; $last = ''; $commit = ''; $name = 'CLAUDE_CODE_OAUTH_TOKEN'
    try {
        if ($cliType -eq 'codex') {
            $name = if ($env:OPENAI_API_KEY) { 'OPENAI_API_KEY' } else { 'CODEX_API_KEY' }
            $token = [Environment]::GetEnvironmentVariable($name)
        } elseif ($script:AccountLeasedId) {
            $token = Invoke-MoeAccountHelper -HelperArgs (@('vm-credential', $script:AccountLeasedId, $script:AccountLeasedDir) + (Get-MoeAccountProbeWords))
        }
        if (-not $token) {
            $id = if ($script:AccountLeasedId) { $script:AccountLeasedId } else { 'none' }
            Stop-MoeVerifiedLocalSeat MOE_VM_CREDENTIAL_UNAVAILABLE "account $id gave no VM credential (no VM token, and its sign-in gave none); see MOE_VM_CREDENTIAL_UNAVAILABLE in TROUBLESHOOTING."
        }
        if (-not $script:MoeAttemptId -or -not $script:MoeAttemptGeneration) { Stop-MoeVerifiedLocalSeat MOE_SEAT_JOB_INPUT_MISSING 'attempt identity' }
        if ($Role -eq 'worker') {
            $checkout = $script:MoeWtPath; $why = 'worktree HEAD'
            $r = Invoke-MoeGit -Top $checkout -GitArgs @('rev-parse', '--verify', 'HEAD^{commit}')
            if ($r.Rc -eq 0) { $commit = ($r.Out -join "`n").Trim() }
        } else { $checkout = "$projectPath"; $why = 'landed completion commit'; $commit = $preflightContext.task.landing.lastCompletion.sha }
        if ($commit -isnot [string] -or $commit -cnotmatch '^[0-9a-f]{40}([0-9a-f]{24})?\z') { Stop-MoeVerifiedLocalSeat MOE_SEAT_JOB_INPUT_MISSING $why }
        try { $json = [ordered]@{ name = $name; value = $token } | ConvertTo-Json -Compress -ErrorAction Stop }
        catch { Stop-MoeVerifiedLocalSeat MOE_VM_CREDENTIAL_UNAVAILABLE 'VM token pipe failed.' }
        Write-Host "[seat] job role=$Role task=$preflightTaskId instance=$script:SeatVmInstance commit=$commit"
        # M07j JSON.parses the full stdin buffer; PowerShell's trailing CRLF is valid whitespace.
        try {
            Invoke-MoeSeatCli -InputText $json -SeatArgs @('seat-job', '--project', "$projectPath", '--worker', $WorkerId,
                '--runner', $script:MoeProcessStartedAt, '--host', $script:MoeHost, '--instance', $script:SeatVmInstance,
                '--role', $Role, '--task', $preflightTaskId, '--attempt', $script:MoeAttemptId, '--generation', "$script:MoeAttemptGeneration",
                '--checkout', $checkout, '--commit', $commit, '--cli', $cliType) | ForEach-Object { $last = $_; Write-Host $_ }
        } catch { $last = ''; $script:SeatCliExit = 1 }
    } finally { $token = $null; $json = $null }
    $o = Get-MoeSeatJobOutcome $last $commit
    if ($script:SeatCliExit -ne 0 -or -not $o) {
        $script:CliExitCode = if ($script:SeatCliExit -ne 0) { $script:SeatCliExit } else { 1 }
        [Console]::Error.WriteLine("[WARN] MOE_SEAT_JOB_FAILED: $(Get-MoeSeatResultCode (ConvertFrom-MoeSeatReply $last) $script:CliExitCode)")
        Stop-MoeSeatVm
        return # Existing launch-failure/backoff and resume budgets own retries.
    }
    $script:CliExitCode = [int]$o.exitCode
    if ($Role -eq 'worker') {
        $script:MoeLandingResult = Invoke-MoeVmCandidateLanding -Commit $o.commit -BaseTree $o.baseTree -Tree $o.tree -M @{
            TaskId = $preflightTaskId; Title = $preflightTaskTitle; Status = 'WORKING'; ReopenCount = 0; CliExit = $script:CliExitCode; Sid = $moeSid }
        $script:moeLandingDone = $true
        if ($script:MoeLandingResult.Rc -ne 0) {
            if ($script:MoeLandingResult.Rc -eq 1) { Save-MoeVmCandidateRescue $o.commit $o.tree }
            exit 1
        }
    }
}

# --- Self-restart when this script's own bytes change on disk -----------------
# PowerShell parses the ENTIRE script at process start, so a long-lived polling
# loop executes its ORIGINAL bytes for its whole life. A fix can therefore be
# correct, installed, and still unreachable for days. Measured 2026-08-18
# (task-965c37da): four whole-tree commits -- 9b9e44e, 76e7396, 39a1b2c and
# ceb0370, the last of which captured a peer's live mutation drill into HEAD --
# were produced by wrappers launched BEFORE the pathspec fix landed at 06:26:51,
# while every copy on disk already carried the fix.
#
# The hash is captured ONCE, here, from the bytes this pass loaded, so one
# on-disk change triggers exactly one restart: the reloaded pass captures the
# new hash and cannot thrash if the file is touched again mid-flight.
# Only load committed bytes: on 2026-10-30 three seats re-exec'd onto
# task-e7f4026a's uncommitted, unreviewed +79/-8 wrapper edit. And load them
# from a private copy: a write landing after the check is not loaded.
$script:MoeWrapperLaunchHash = $null
$script:MoeWrapperRefusedHash = $null
$script:MoeWrapperDeferredHash = $null
# Drop the private copy $global:MoeWrapperReloadPin names: the file, then its
# emptied folder, only in a moe-wrapper-pin.* folder.
function Remove-MoeWrapperPin {
    $pin = $global:MoeWrapperReloadPin
    $global:MoeWrapperReloadPin = $null
    if (-not $pin) { return }
    try {
        $dir = Split-Path -Parent $pin
        if ((Split-Path -Leaf $dir) -like 'moe-wrapper-pin.*') { [IO.File]::Delete($pin); [IO.Directory]::Delete($dir) }
    } catch {}
}
# Copy the wrapper into a new moe-wrapper-pin.* folder and check the copy's blob
# is HEAD's. Return 0 ($global:MoeWrapperReloadPin is the copy, or empty for
# bytes without the hand-over), 1 when the bytes moved after the diff, or 2 on a
# failure that $script:MoeWrapperPinError names.
function New-MoeWrapperPin([string]$Top, [string]$Leaf) {
    $script:MoeWrapperPinError = 'private copy failed'
    try {
        $bytes = [IO.File]::ReadAllBytes($script:MoeWrapperPath)
        $dir = Join-Path ([IO.Path]::GetTempPath()) ('moe-wrapper-pin.' + [guid]::NewGuid().ToString('N'))
        $null = [IO.Directory]::CreateDirectory($dir)
        $global:MoeWrapperReloadPin = Join-Path $dir $Leaf
        [IO.File]::WriteAllBytes($global:MoeWrapperReloadPin, $bytes)
    } catch {
        $script:MoeWrapperPinError = "private copy failed: $($_.Exception.Message)"
        return 2
    }
    $want = Invoke-MoeGit -Top $Top -GitArgs @('rev-parse', '--verify', '-q', "HEAD:./$Leaf")
    $script:MoeWrapperPinError = "git rev-parse exited $($want.Rc)"
    if ($want.Rc -ne 0) { return 2 }
    $got = Invoke-MoeGit -Top $Top -GitArgs @('hash-object', "--path=$Leaf", '--', $global:MoeWrapperReloadPin)
    $script:MoeWrapperPinError = "git hash-object exited $($got.Rc)"
    if ($got.Rc -ne 0) { return 2 }
    if ("$($want.Out)" -cne "$($got.Out)") { return 1 }
    # Bytes without the hand-over (a revert) would resolve helpers beside the copy.
    if (-not [Text.Encoding]::UTF8.GetString($bytes).Contains('MoeWrapperSourcePath')) { Remove-MoeWrapperPin }
    return 0
}
# Twin: wrapper_reload_deferred. Return true to defer, false to reload: from the
# $global:MoeWrapperReloadPin copy, or from the checkout path when that is empty.
function Test-MoeWrapperReloadDeferred([string]$Hash) {
    $reason = ''
    Remove-MoeWrapperPin
    try {
        $top = Split-Path -Parent $script:MoeWrapperPath
        if (-not $top) { throw 'wrapper directory is empty' }
        $leaf = Split-Path -Leaf $script:MoeWrapperPath
        $gitCmd = 'ls-files'
        $result = Invoke-MoeGit -Top $top -GitArgs @('ls-files', '--error-unmatch', '--', $leaf)
        if ($result.Rc -eq 0) {
            $gitCmd = 'diff'
            $result = Invoke-MoeGit -Top $top -GitArgs @('diff', '--quiet', 'HEAD', '--', $leaf)
        }
        if ($result.Rc -ne 0 -and $result.Rc -ne 1) { $reason = "git $gitCmd exited $($result.Rc)" }
        if ($result.Rc -eq 0) {
            # A pre-fix supervisor runs the checkout path whatever this pass stages.
            if (-not $global:MoeWrapperSourcePath) { return $false }
            $pinRc = New-MoeWrapperPin $top $leaf
            if ($pinRc -eq 0) { return $false }
            Remove-MoeWrapperPin
            if ($pinRc -eq 2) { $reason = $script:MoeWrapperPinError }
        }
    } catch {
        Remove-MoeWrapperPin
        $reason = "git check failed: $($_.Exception.Message)"
    }
    if ($Hash -ne $script:MoeWrapperDeferredHash) {
        $script:MoeWrapperDeferredHash = $Hash
        if (-not $reason) {
            Write-Host '[INFO] MOE_WRAPPER_RELOAD_DEFERRED: wrapper has uncommitted edits; staying on the current bytes until they are committed'
        } else {
            Write-Host "[WARN] MOE_WRAPPER_RELOAD_DEFERRED: cannot confirm the wrapper bytes are committed ($reason); staying on the current bytes" -ForegroundColor Yellow
        }
    }
    return $true
}
# Set by the restart check below and read once, past the outer finally, by the
# hand-over at the very bottom of this file.
$script:MoeWrapperRelaunchRequested = $false
try {
    if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {
        $script:MoeWrapperLaunchHash = Get-MoeSha256Hex ([IO.File]::ReadAllBytes($PSCommandPath))
    }
} catch {
    # FAIL-OPEN. A wrapper that dies because it could not stat itself is a fleet
    # outage; a stale wrapper is merely the status quo this guard improves on.
    $script:MoeWrapperLaunchHash = $null
}
# A pinned pass runs its copy from memory: the copy can go now, so a killed seat
# leaves none behind (the supervisor's drop after the pass is the fallback).
if ($PSCommandPath -ne $script:MoeWrapperPath) { $global:MoeWrapperReloadPin = $PSCommandPath; Remove-MoeWrapperPin }

if ($cliType -eq 'claude' -and (Invoke-MoeAccountHelper -HelperArgs @('gate')) -ceq 'go') {
    $claimRpcArgs | Add-Member -NotePropertyName requiresClaudeAccount -NotePropertyValue $true
} elseif ($cliType -eq 'codex' -and (Invoke-MoeAccountHelper -HelperArgs @('gate', 'codex')) -ceq 'go') {
    $claimRpcArgs | Add-Member -NotePropertyName requiresCodexAccount -NotePropertyValue $true
}

# PowerShell parses this whole file before running it: an in-place save cannot
# shift a running seat onto a stale offset, so no grouping is needed here.
# The sh twin groups its main loop and tail as { ... exit } (task-f31d415d).
$moeSeatGitEnv = @{}
try {
    Disable-MoeSeatFsmonitor $moeSeatGitEnv
do {
    # Receipt metadata belongs to one actual CLI launch, never a prior task.
    $env:MOE_USAGE_RECEIPT_FILE = $null
    $env:MOE_USAGE_CONTEXT_JSON = $null
    $script:MoeUsageReceiptFile = $null
    $script:MoeUsageContextJson = $null
    if (-not $firstRun) {
        Write-Host ""
        if ($script:LaunchFailBackoffSec -gt 0) {
            if ($script:LaunchOutage -and -not $script:LaunchOutageHeldTaskId) {
                Write-Host "[launch-outage] Backing off $($script:LaunchFailBackoffSec)s before the next launch probe (streak $($script:LaunchFailStreak)); this seat holds no task and claims none until a probe launches. (Ctrl+C to stop)" -ForegroundColor Yellow
            } else {
                Write-Host "[launch-failure] Backing off $($script:LaunchFailBackoffSec)s before relaunching (streak $($script:LaunchFailStreak)); the held task stays held. (Ctrl+C to stop)" -ForegroundColor Yellow
            }
            Start-Sleep -Seconds $script:LaunchFailBackoffSec
        } elseif ($script:AccountRelaunch) {
            Write-Host "[account] Relaunching now on the next account." -ForegroundColor Yellow
        } elseif ($script:CopilotEffortRelaunch) {
            # No poll sleep: the launch before printed MOE_COPILOT_EFFORT_UNSUPPORTED and relaunches at once.
        } else {
            Write-Host "Agent idle, checking for tasks in ${PollInterval} seconds... (Ctrl+C to stop)"
            Start-Sleep -Seconds $PollInterval
        }
        Write-Host "Relaunching agent..."
    }
    # Read once, just above: an iteration that skipped the poll sleep for an
    # account relaunch must not skip it again (the reload deferral below
    # `continue`s straight back here).
    $script:AccountRelaunch = $false
    $script:CopilotEffortRelaunch = $false
    # Set only by this pass's Invoke-MoeQaGatePark; the do-while below reads it.
    $script:MoeQaGateParked = $false

    # WT-13 (§6.2): a worktree-mode control checkout (HEAD on moe/control) follows
    # the target BEFORE the hash check, so a landed wrapper change reaches the
    # disk as committed bytes and reloads. Any other HEAD is shared mode: nothing.
    if (Test-MoeControlWorktreeMode) {
        try { Invoke-MoeControlFollow } catch { Write-Host "[WARN] MOE_CONTROL_CHECKOUT_BEHIND: the follow failed: $_" -ForegroundColor Yellow }
    }

    # Top of the iteration, AFTER the poll sleep and BEFORE any task dispatch, so
    # a restart can never interleave with a half-done completion.
    if ($script:MoeWrapperLaunchHash) {
        $moeCurrentHash = $null
        try {
            $moeCurrentHash = Get-MoeSha256Hex ([IO.File]::ReadAllBytes($script:MoeWrapperPath))
        } catch {
            $moeCurrentHash = $null   # FAIL-OPEN: keep running the current bytes
        }
        if ($moeCurrentHash -and $moeCurrentHash -ne $script:MoeWrapperLaunchHash -and $moeCurrentHash -ne $script:MoeWrapperRefusedHash -and -not (Test-MoeWrapperReloadDeferred $moeCurrentHash)) {
            # A seat launched from the shared checkout reloads every edit of
            # this file, and a half-applied edit used to cost it its
            # registration and then its process (the supervisor's `&` threw).
            # So parse the new bytes first, with the engine's own reader:
            # bytes that fail are refused once per hash, and the seat keeps
            # serving the bytes it already parsed. A failed parse call is a
            # refusal too, never a reload.
            $moeParseReason = ''
            try {
                $moeParseErrors = $null
                $moeParsePath = if ($global:MoeWrapperReloadPin) { $global:MoeWrapperReloadPin } else { $script:MoeWrapperPath }
                $null = [System.Management.Automation.Language.Parser]::ParseFile($moeParsePath, [ref]$null, [ref]$moeParseErrors)
                if ($moeParseErrors.Count -gt 0) { $moeParseReason = "line $($moeParseErrors[0].Extent.StartLineNumber): $($moeParseErrors[0].Message)" }
            } catch {
                $moeParseReason = "ParseFile failed: $($_.Exception.Message)"
            }
            if ($moeParseReason) {
                Remove-MoeWrapperPin
                $script:MoeWrapperRefusedHash = $moeCurrentHash
                Write-Host "[WARN] MOE_WRAPPER_RELOAD_REFUSED: wrapper source changed on disk but does not parse; staying on the current bytes until it changes again: $moeParseReason" -ForegroundColor Yellow
            } else {
                Write-Host "wrapper source changed on disk; restarting to load it"
                # The hand-over itself happens past the outer finally, IN THIS
                # PROCESS AND CONSOLE (the supervisor at the top of this file runs
                # the file again). Until 2026-09-18 this was a `Start-Process`,
                # which gives the relaunched wrapper its OWN console window and
                # leaves the launching terminal at a prompt: the operator reads that
                # as a dead seat and relaunches the same worker id, so two wrapper
                # loops share it and both resume the held task. Measured that day on
                # qa-a36819c3 (two CLIs reviewing one REVIEW row, one deleting the
                # other's harness log) and on worker-d0c3b06e. The sh twin `exec`s
                # in place for the same reason.
                # Deregister BEFORE handing over (sh twin parity, same reason
                # string): the next pass registers afresh, and the post-flight
                # above has already landed this session's work.
                Stop-HeartbeatSidecar
                if ($script:CurrentHeartbeatJob) {
                    Remove-MoeWrapperPin
                    Write-Host '[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: deferring wrapper reload to preserve the pending helper handle.' -ForegroundColor Yellow
                    continue
                }
                # A deregistered seat must not own a VM; the next pass provisions afresh.
                Stop-MoeSeatVm
                Invoke-MoeDeregister -Reason 'wrapper_restart'
                $script:MoeWrapperRelaunchRequested = $true
                break
            }
        }
    }

    $isFirstIteration = $firstRun
    $firstRun = $false

    $script:CliExitCode = 0

    # WT-14 (§1.9): the orphan sweep, at most once per MOE_WORKTREE_SWEEP_INTERVAL_SEC
    # for the whole checkout. A worktree-mode control checkout only, so shared mode
    # runs nothing new; it never stops the seat or changes this iteration.
    try { Invoke-MoeWorktreeSweep } catch { Write-Host "[WARN] the worktree sweep failed in PowerShell: $_" -ForegroundColor Yellow }
    # The build caches and source copies that ended sessions left in the temp folders.
    try { Invoke-MoeScratchPrune } catch { Write-Host "[WARN] the temp folder prune failed in PowerShell: $_" -ForegroundColor Yellow }

    # -------- Pre-flight: perform startup rituals BEFORE spawning the CLI --------
    $script:MoeVmRoute = $false; $script:iterClaimArgs = $claimRpcArgs
    $script:MoeFrozen=$null; $script:MoeLandingResult=$null; $script:MoeFinalizeDone=$false; $script:MoeFinalizeRc=$false
    $script:MoeEvidenceUnavailable=''; $script:MoeAttemptReadError=''
    # The env pair too: no CLI inherits a previous task's attempt (the ps1 hot-reload supervisor keeps env).
    $script:MoeAttemptId = ""; $script:MoeAttemptGeneration = $null; Remove-Item Env:MOE_ATTEMPT_ID, Env:MOE_ATTEMPT_GENERATION -ErrorAction SilentlyContinue
    $script:PinnedAttemptProfile = ''; $script:PinnedAttemptPlanRevision = $null
    $script:MoeRunnerId ="runner-" + [guid]::NewGuid().ToString("N")
    $preflightTaskId = ""
    $script:MoeWtMode = 'shared'; $script:MoeWtPath = ''; $script:MoeWtBranch = ''; $script:MoeWtTarget = ''; $script:MoeWtDirtList = ''; $script:MoeWtCompletion = $false
    $script:cliRoot = "$projectPath"; Remove-Item Env:MOE_WORKTREE_PATH, Env:MOE_TASK_BRANCH, Env:MOE_LAND_TARGET -ErrorAction SilentlyContinue
    $script:MoeCopilotSerena = $serenaProject
    if ($script:cliRootPushed) { Pop-Location; $script:cliRootPushed = $false }
    if ($script:MoeMcpConfigDirty) { $mcpConfigObj | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $mcpConfigFile -Encoding UTF8; $script:MoeMcpConfigDirty = $false }
    # Per-task launch hint from claim_next_task (reset so a tier never leaks into the next task).
    $taskLaunchTier = ""; $taskLaunchModel = ""; $taskLaunchEffort = ""; $taskLaunchCodexModel = ""; $taskLaunchCodexEffort = ""
    $preflightHeldTaskId = ""
    $preflightTaskTitle = ""
    $preflightTaskChannel = ""
    $preflightContext = $null
    $script:PreflightProgressMark = $null
    $preflightGeneralUnread = $null
    $preflightRoutedUnread = $null
    $preflightTaskUnread = $null
    $preflightPending = $null
    $preflightSkillName = $null
    $preflightSkillReason = $null
    $preflightSkillNextTool = $null
    $preflightOk = $false
    $governanceEntryFailed = $false
    $preflightNoTask = $false
    $preflightIsResume = $false
    $preflightRoutedMentions = @()
    # Taskless-launch state. A CLI that can edit code is only ever launched
    # with a task already bound, so these three record WHY a taskless
    # iteration happened and decide between "launch nothing" and "launch a
    # chat-only session". Spelled identically in moe-agent.sh.
    $preflightClaimFailed = $false
    $preflightHasUnreadMention = $false
    # Land-on-every-exit state. Reset per iteration so nothing leaks across
    # tasks: the session id, the repo probe, the baseline path, the
    # "bytes handled" flag the teardown rescue keys on, and the stream-json
    # tool-write harvest.
    # The pre-flight instant, `<workerId>@<preflight-iso>`: the Moe-Session id of this
    # iteration's landing, computed once here (not only under autoCommit) and exported for
    # the seat, because moe.record_commit requires it as `sessionId` and an isolated-clone
    # delivery can read it from nowhere else (no preflight scope.json when
    # settings.autoCommit is false). Twin: moe-agent.sh MOE_SID / MOE_SESSION_ID.
    $moeSid = "$WorkerId@" + (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
    # moe-proxy (CQ-F09/F12a) also stamps it onto the CLI's get_context/start_step/complete_step/complete_task,
    # and the attempt pair onto the last three.
    $env:MOE_SESSION_ID = $moeSid
    $moeGit = $null
    $moeSettings = $null
    $moeBaselinePath = ""
    $moeLandingDone = $false
    $moeStopLoop = $false
    $moeCurrentLaunchFailed = $false
    # This iteration launches a taskless session: a notification-only session, or
    # a launch probe (launch outage mode). It runs one-shot (the launch decision).
    $moeTasklessLaunch = $false
    $script:MoeToolWritten = @{}
    $script:MoeToolPending = [hashtable]::new([StringComparer]::Ordinal)
    $script:MoeToolSettled = [hashtable]::new([StringComparer]::Ordinal)
    $script:MoeToolHarvestSaturated = $false
    $script:MoePreflightEvidence = $null
    $script:MoePreflightDirty = $null
    $script:MoeLastLanding = $null

    # CQ-M07n1: before every pre-flight RPC, including -AutoClaim:$false seats.
    if ($Role -eq 'worker' -or $Role -eq 'qa') { Invoke-MoeVerifiedLocalGate }

    # Launch outage mode is host-CLI state. The VM route never enters it (the
    # fast-failure branch gates entry on -not $script:MoeVmRoute) and turns a probe
    # into a no-launch, so an outage carried over from a legacy iteration of this
    # wrapper process would suppress every claim forever (task-bbd7ad2d; sh twin
    # task-cc4213c0). The route's own job failures restart the shared streak and
    # backoff from 0.
    if ($script:MoeVmRoute -and $script:LaunchOutage) {
        Write-Host "[launch-outage] The verified-local VM route runs this seat's sessions in its VM, never the host CLI: launch outage over, claiming resumes." -ForegroundColor Green
        if ($generalChannelId) {
            $launchOkMsg = "${WorkerId}: the verified-local VM route runs this seat's sessions in its VM, never the host CLI, after $($script:LaunchFailStreak) host launch failures. Launch outage over: claiming resumes."
            try { Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $launchOkMsg } | Out-Null } catch {}
        }
        $script:LaunchFailStreak = 0
        $script:LaunchFailBackoffSec = 0
        $script:LaunchOutage = $false
        $script:LaunchOutageHeldTaskId = ''
        $script:LaunchOutageReleaseTried = ''
        $script:LaunchOutageAnnounce = $false
    }

    if ($AutoClaim) {
        Write-Host "Pre-flight: joining chat, claiming task, loading context..." -ForegroundColor Cyan

        # Re-register before any chat call. A pruned or DEAD worker record makes
        # chat refuse this seat's reply as an unknown sender and keeps no read
        # cursor, so a mention would relaunch it in vain on every idle pass.
        # While the join fails the seat reads no chat; its mentions stay unread.
        $seatRegistered = Invoke-MoeTeamJoinRetry -Force

        # Resolve #general channel id (chat tools take channel id, not name)
        $generalChannelId = $null
        $channelsResp = if ($seatRegistered) { Invoke-MoeRpc -Tool "chat_channels" -Args @{} } else { $null }
        if ($channelsResp -and $channelsResp.channels) {
            foreach ($c in $channelsResp.channels) {
                if ($c.name -eq "general") { $generalChannelId = $c.id; break }
            }
        }

        if ($generalChannelId) {
            # chat_join only needed once per wrapper-process lifetime (idempotent).
            # chat_read each iteration so routed mentions for THIS task surface.
            if ($isFirstIteration) {
                Invoke-MoeRpc -Tool "chat_join" -Args @{ channel = $generalChannelId; workerId = $WorkerId } | Out-Null
            }
            $preflightGeneralUnread = Invoke-MoeRpc -Tool "chat_read" -Args @{ channel = $generalChannelId; workerId = $WorkerId }
        }
        $preflightPending = Invoke-MoeRpc -Tool "get_pending_questions" -Args @{}

        if ($Role -eq 'governor') {
            # Governors do NOT claim tasks. They enter governance mode once per
            # session and then live in chat_wait / mention loops. See
            # docs/roles/governor.md — claim_next_task would 1) reject the
            # governor workerId and 2) be the wrong tool entirely.
            try {
                $govResult = Invoke-MoeRpc -Tool "enter_governance" -Args @{ workerId = $WorkerId }
                if ($null -eq $govResult) {
                    $governanceEntryFailed = $true
                    Write-Host "[WARN] enter_governance returned no result; continuing anyway." -ForegroundColor Yellow
                } else {
                    Write-Host "[OK] Entered governance mode as $WorkerId." -ForegroundColor Green
                }
            } catch {
                $governanceEntryFailed = $true
                Write-Host "[WARN] enter_governance failed: $_ — the agent will retry from inside the CLI." -ForegroundColor Yellow
            }
            # Synthesize the claim shape downstream code expects. Governor has
            # no task to claim, so hasNext=false routes through the no-task
            # banner path (which the role doc + system prompt remap to the
            # chat_wait loop).
            $claim = [pscustomobject]@{ hasNext = $false }
        } else {
            if ($script:LaunchOutage -and -not $script:LaunchOutageHeldTaskId) {
                # Launch outage, nothing held: claim_next_task CLAIMS a task for a
                # worker that holds none, and the next fast exit would strand it.
                # Answer it the empty way, as the governor branch above does; the
                # launch below is a taskless launch probe.
                Write-Host "[launch-outage] Launch outage (streak $($script:LaunchFailStreak)): this seat holds no task, so it calls no claim_next_task until a launch probe succeeds." -ForegroundColor Yellow
                $claim = [pscustomobject]@{ hasNext = $false }
            } else {
                $claim = Get-MoeLaunchClaim
            }
            # A teamless seat is refused with code NO_TEAM_MEMBERSHIP, which is not an
            # empty queue: say so, or the [no-task] banner below reads as "no work".
            # The daemon is the authority on membership, so the next claim poll
            # re-joins even a seat whose earlier join had succeeded.
            if (Test-MoeClaimNoTeam $claim) {
                $script:teamJoined = $false
                if (-not $teamJoinLastError) { $script:teamJoinLastError = 'claim_next_task answered NO_TEAM_MEMBERSHIP' }
                Write-Host "[WARN] claim_next_task refused with NO_TEAM_MEMBERSHIP - this seat has NO team, so claim_next_task skips every epic a live worker already holds; the queue is not empty." -ForegroundColor Yellow
            }
            Invoke-MoeReceiptReplay
            # Before the pin below reads the attempt: a restart may have parked it.
            if ($claim) { Invoke-MoeReattachOwnAttempts }
        }

        # Role-group tag for @architects/@workers/@qa routing. Computed HERE
        # rather than beside the mention extraction below because the
        # wrapper-side wait needs it first.
        $roleGroupTag = switch ($Role) { "architect" { "architects" } "worker" { "workers" } "qa" { "qa" } "governor" { "governors" } default { "" } }
        # #general/current-task reads miss routed mentions in role or peer
        # channels. Ask the daemon for its routed backlog (loop guard intact).
        # This SHORT poll fits the proxy's 2s stdin-EOF grace; never use the
        # normal long-poll default here. Governors own their live chat waiter.
        if ($Role -ne 'governor' -and $seatRegistered) {
            $preflightRoutedUnread = Invoke-MoeRpc -Tool "chat_wait" -Args @{ workerId = $WorkerId; channels = @(); timeoutMs = 1000 }
        }
        # Does anything ALREADY unread tag this worker? moe.wait_for_task only
        # wakes on NEW messages, so entering the wait with an unanswered
        # mention in hand would sit on it for the whole timeout.
        foreach ($unread in @($preflightGeneralUnread, $preflightRoutedUnread)) {
            foreach ($msg in @($unread.messages)) {
                if (-not $msg -or -not $msg.mentions) { continue }
                if ([string]$msg.sender -ceq $WorkerId) { continue }  # own message (task-ecf78687; same in moe-agent.sh)
                foreach ($m in $msg.mentions) {
                    if ($m -eq $WorkerId -or $m -eq "all" -or ($roleGroupTag -and $m -eq $roleGroupTag)) { $preflightHasUnreadMention = $true; break }
                }
                if ($preflightHasUnreadMention) { break }
            }
        }

        # -------- Wrapper-side task wait (bind the task BEFORE the launch) ----
        # NOT moe.wait_for_task. Invoke-MoeRpc pipes ONE json line into a fresh
        # moe-proxy and closes stdin. When this was measured against a real
        # daemon (2026-09-12), the proxy errored every still-open request 2s
        # after that EOF ("Proxy shutting down before response received"), so
        # a blocking long-poll could not survive this transport in either
        # wrapper. The proxy now lets a request it already sent in such a
        # one-shot session run to its own deadline (MOE_MESSAGE_TIMEOUT_MS, or
        # MOE_BLOCKING_TIMEOUT_MS for the long-polls); only a message still
        # queued, with no daemon connection open, keeps the 2s drain (One-shot
        # calls in packages/moe-proxy/README.md). The wait remains a bounded
        # CLAIM poll over the same non-blocking RPC the pre-flight already uses.
        # The per-task baseline, the live-session marker and the post-flight
        # landing all key on $preflightTaskId. A CLI told to claim inside
        # itself therefore edits with no snapshot of what was already dirty
        # and lands nothing at all, silently. So the WRAPPER does the waiting
        # and the claiming; the claimed session then falls through the
        # EXISTING baseline block and the EXISTING launch, with no second
        # delivery path and no hand-made baseline anywhere.
        #
        # Skipped for: a claim that already succeeded or that reported a held
        # task (the resume path owns that), the governor (never claims;
        # taskless is its normal state), AutoClaim=false (the operator opted
        # out of the whole claim/baseline/landing path), a pending unread
        # mention (answered by a chat-only session below instead of waited on),
        # and a launch outage (the seat claims no new task until a probe launches).
        if ($AutoClaim -and $Role -ne 'governor' -and -not $script:LaunchOutage -and -not $preflightHasUnreadMention -and $null -ne $claim) {
            $claimHeldTaskId = ""
            if ($claim.PSObject.Properties['alreadyAssigned'] -and $claim.alreadyAssigned -and $claim.alreadyAssigned.taskId) {
                $claimHeldTaskId = [string]$claim.alreadyAssigned.taskId
            }
            if (-not $claim.hasNext -and -not $claimHeldTaskId -and $loopEnabled) {
                # The outer relaunch loop IS the wait: it sleeps $PollInterval
                # and re-runs this pre-flight. Adding a second loop here would
                # duplicate it; the launch below is suppressed instead.
                Write-Host "[no-task] No claimable task for role $Role; not launching a CLI without one - the wrapper polls again in ${PollInterval}s." -ForegroundColor DarkGray
            } elseif (-not $claim.hasNext -and -not $claimHeldTaskId) {
                # Single-shot run (-NoLoop / -PollInterval 0): there is no next
                # iteration, so the waiting happens HERE rather than in a CLI
                # told to claim itself. Idle waiting is NOT a resume attempt --
                # the resume budget counts relaunches at a HELD task -- so no
                # resume counter is touched.
                Write-Host "[no-task] No claimable task for role $Role; waiting up to ${moeTasklessWaitSec}s in the wrapper (single-shot run) rather than launching a CLI without one." -ForegroundColor DarkGray
                $tasklessWaited = 0
                while ($tasklessWaited -lt $moeTasklessWaitSec) {
                    Start-Sleep -Seconds $moeTasklessPollSec
                    $tasklessWaited += $moeTasklessPollSec
                    if (-not $teamJoined) { [void](Invoke-MoeTeamJoinRetry) }
                    $claim = Get-MoeLaunchClaim
                    if (Test-MoeClaimNoTeam $claim) { $script:teamJoined = $false }
                    if ($null -eq $claim) {
                        # Unreachable daemon/proxy. Falling through to a launch
                        # is exactly the hole being closed, so stop waiting and
                        # let the seat exit without an unbound CLI.
                        Write-Host "[WARN] claim_next_task stopped answering during the wait; not launching an unbound CLI." -ForegroundColor Yellow
                        $preflightClaimFailed = $true
                        break
                    }
                    $claimHeldTaskId = ""
                    if ($claim.PSObject.Properties['alreadyAssigned'] -and $claim.alreadyAssigned -and $claim.alreadyAssigned.taskId) {
                        $claimHeldTaskId = [string]$claim.alreadyAssigned.taskId
                    }
                    if ($claim.hasNext -or $claimHeldTaskId) {
                        Write-Host "[no-task] A claimable task appeared after ${tasklessWaited}s; claimed in the wrapper." -ForegroundColor Green
                        break
                    }
                }
            }
        }
        # -------- End wrapper-side task wait --------
        if ($null -ne $claim) {
            # Resume signal: hasNext:false + alreadyAssigned means THIS worker
            # still holds an active task from a previous CLI session that died
            # mid-task (one-shot --print exits at end_turn; crashes land here
            # too). Treat it as a claim and relaunch the CLI onto the held task.
            # Ignoring it strands the task: it is never claimable by anyone else
            # while this wrapper's polling keeps the worker record alive, and
            # the wrapper would idle-loop on "No claimable task" forever.
            $resumeInfo = $null
            if (-not $claim.hasNext -and $claim.PSObject.Properties['alreadyAssigned'] -and $claim.alreadyAssigned -and $claim.alreadyAssigned.taskId) {
                $resumeInfo = $claim.alreadyAssigned
            }
            # Remember the observed binding even when resume is suppressed.
            # This is diagnostic evidence only, never a task baseline.
            $preflightHeldTaskId = if ($resumeInfo) { [string]$resumeInfo.taskId } else { "" }
            # BLOCKED hold: the daemon parked this worker's task via
            # moe.report_blocked while it waits on a shared-resource lease,
            # and the grant path will auto-flip it back to its pre-block
            # status (returning it to THIS parked worker by design). With
            # daemon seat-freeing, an assignee-reported non-resource
            # report_blocked releases the seat instead (task
            # BLOCKED-unassigned, worker IDLE claims other work), so
            # alreadyAssigned{status:BLOCKED} now happens only for resource
            # blocks and third-party (workerId-less) blocks on an assigned
            # task. Relaunching a CLI onto it is pure waste — nothing can be
            # done until the lease is granted / a human clears it — and every
            # relaunch would burn one of the MOE_RESUME_MAX_ATTEMPTS budget.
            # Suppress the resume entirely (no chat escalation: a BLOCKED
            # hold is expected daemon state, not a dying CLI) and clear the
            # tracker so the eventual unblock starts the resume path fresh
            # with its full attempt budget.
            if ($resumeInfo -and $resumeInfo.PSObject.Properties['status'] -and [string]$resumeInfo.status -eq 'BLOCKED') {
                $blockedDetail = "no reason given"
                if ($resumeInfo.PSObject.Properties['blockedResourceId'] -and $resumeInfo.blockedResourceId) {
                    $blockedDetail = "resource $($resumeInfo.blockedResourceId)"
                } elseif ($resumeInfo.PSObject.Properties['blockedReason'] -and $resumeInfo.blockedReason) {
                    $blockedDetail = [string]$resumeInfo.blockedReason
                }
                Write-Host "[blocked] $($resumeInfo.taskId) is BLOCKED ($blockedDetail) — suppressing auto-resume; only resource-lease waits and third-party blocks hold a seat now (an assignee-reported non-resource block frees it), so idling until the daemon un-blocks it." -ForegroundColor DarkYellow
                # The session that called report_blocked may have left its
                # edits uncommitted (a lingering baseline says so): land them
                # now so a BLOCKED task's files reach the branch with no CLI.
                Invoke-MoeIdleRecovery ([string]$resumeInfo.taskId) 'BLOCKED'
                $script:ResumeTrackTaskId = ""
                $script:ResumeAttempts = 0
                $script:ResumeEscalated = $false
                $resumeInfo = $null
            }
            if ($resumeInfo) {
                if ($script:ResumeTrackTaskId -ne [string]$resumeInfo.taskId) {
                    $script:ResumeTrackTaskId = [string]$resumeInfo.taskId
                    $script:ResumeAttempts = 0
                    $script:ResumeEscalated = $false
                }
                $script:ResumeAttempts++
                if ($script:ResumeAttempts -gt $resumeMaxAttempts) {
                    # The CLI keeps dying on this task without finishing it.
                    # Stop burning sessions: escalate once to #general (governor
                    # or human can release_task / investigate) and idle. First
                    # land whatever the dying sessions left behind (lingering
                    # baseline) so the escalation points at committed work.
                    $resumeStatusForRecovery = if ($resumeInfo.PSObject.Properties['status']) { [string]$resumeInfo.status } else { "" }
                    Invoke-MoeIdleRecovery ([string]$resumeInfo.taskId) $resumeStatusForRecovery
                    if (-not $script:ResumeEscalated -and $generalChannelId) {
                        $resumeStatusForMsg = if ($resumeInfo.PSObject.Properties['status']) { [string]$resumeInfo.status } else { "?" }
                        $escalation = "@governors ${WorkerId}: CLI session ended $($script:ResumeAttempts - 1) times in a row while still holding $($resumeInfo.taskId) ($resumeStatusForMsg); wrapper is pausing auto-resume. release_task to reassign, or investigate why sessions keep dying mid-task."
                        Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $escalation } | Out-Null
                        $script:ResumeEscalated = $true
                    }
                    Write-Host "[resume] Auto-resume cap reached ($resumeMaxAttempts) for $($resumeInfo.taskId) — escalated to #general; idling until released." -ForegroundColor Red
                    $resumeInfo = $null
                }
            } else {
                # No held task this iteration — clear the consecutive-resume tracker.
                $script:ResumeTrackTaskId = ""
                $script:ResumeAttempts = 0
                $script:ResumeEscalated = $false
            }

            # Worker is registered by team-setup join_team (above) when teams are
            # enabled, and re-registered by claim_next_task on a successful claim.
            # If both were skipped (no team + no claim), chat_send would fail with
            # "Unknown sender" — the caller is expected to have completed team setup.
            # Announce "online" only on the first iteration of the wrapper loop.
            # Per-task starts/completions are conveyed by post-flight session-end
            # messages and the daemon's task-state events.
            if ($generalChannelId -and $isFirstIteration) {
                $announceText = if ($claim.hasNext) { "$Role online, starting $($claim.task.id): $($claim.task.title)" } elseif ($resumeInfo) { "$Role online, resuming held task $($resumeInfo.taskId)" } else { "$Role online, waiting for tasks" }
                Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $announceText } | Out-Null
            }
            if ($claim.hasNext -or $resumeInfo) {
                if ($claim.hasNext) {
                    $preflightTaskId = $claim.task.id
                    $preflightTaskTitle = $claim.task.title
                    if ($claim.task.PSObject.Properties['chatChannel']) { $preflightTaskChannel = $claim.task.chatChannel }
                } else {
                    $preflightIsResume = $true
                    $preflightTaskId = [string]$resumeInfo.taskId
                    if ($resumeInfo.PSObject.Properties['title'] -and $resumeInfo.title) { $preflightTaskTitle = [string]$resumeInfo.title }
                    $resumeStatus = if ($resumeInfo.PSObject.Properties['status']) { [string]$resumeInfo.status } else { "?" }
                    Write-Host "[resume] $WorkerId already holds $preflightTaskId ($resumeStatus) from a previous session (attempt $($script:ResumeAttempts)/$resumeMaxAttempts) — relaunching CLI to resume it." -ForegroundColor Yellow
                }

                Set-MoeAttemptIdentity $claim $preflightTaskId

                # Per-task tier: claim_next_task (claim or alreadyAssigned resume)
                # may carry launch {tier, effort, model}. Unknown effort values and
                # odd model strings are dropped, leaving the seat defaults.
                if ($claim.PSObject.Properties['launch'] -and $claim.launch) {
                    $launch = $claim.launch
                    if ($launch.PSObject.Properties['tier'] -and [string]$launch.tier -in @('light', 'standard', 'heavy')) {
                        $taskLaunchTier = [string]$launch.tier
                        if ($launch.PSObject.Properties['effort'] -and [string]$launch.effort -in @('low', 'medium', 'high', 'xhigh', 'max')) { $taskLaunchEffort = [string]$launch.effort }
                        if ($launch.PSObject.Properties['model'] -and [string]$launch.model -match '^[A-Za-z0-9._:/@-]{1,128}$') { $taskLaunchModel = [string]$launch.model }
                        if ($launch.PSObject.Properties['codex'] -and $launch.codex) {
                            $codexLaunch = $launch.codex
                            if ($codexLaunch.PSObject.Properties['model'] -and [string]$codexLaunch.model -match '^[A-Za-z0-9._:/@-]{1,128}$') { $taskLaunchCodexModel = [string]$codexLaunch.model }
                            if ($codexLaunch.PSObject.Properties['effort'] -and [string]$codexLaunch.effort -cin @('low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent')) { $taskLaunchCodexEffort = [string]$codexLaunch.effort }
                        }
                    }
                }
                # The one context read the CLI is served: it names this session, so the daemon records its receipt.
                if ($preflightTaskId) {
                    $preflightContextArgs = @{ taskId = $preflightTaskId }
                    if ($env:MOE_SESSION_ID) { $preflightContextArgs.sessionId = $env:MOE_SESSION_ID }
                    # One dropped read must not end the seat (MOE_WORKTREE_CONTEXT_FAILED), so a read that
                    # answers nothing is tried again. An answer, even one without the task, is never retried.
                    for ($contextTry = 1; $contextTry -le 3; $contextTry++) {
                        $preflightContext = Invoke-MoeRpc -Tool "get_context" -Args $preflightContextArgs
                        if ($null -ne $preflightContext -or $contextTry -eq 3) { break }
                        Write-Host "[WARN] MOE_CONTEXT_READ_RETRY attempt=$contextTry/3: get_context gave no answer for $preflightTaskId ($($script:MoeRpcFailure))" -ForegroundColor Yellow
                        Start-Sleep -Seconds (2 * $contextTry)
                    }
                    $script:PreflightProgressMark = Get-PlanProgressMark -Context $preflightContext -TaskId $preflightTaskId
                }
                # alreadyAssigned carries no chatChannel — recover it from the
                # fetched context on the resume path.
                if (-not $preflightTaskChannel -and $preflightContext -and $preflightContext.task -and $preflightContext.task.PSObject.Properties['chatChannel'] -and $preflightContext.task.chatChannel) {
                    $preflightTaskChannel = [string]$preflightContext.task.chatChannel
                }
                if ($preflightTaskChannel) {
                    $preflightTaskUnread = Invoke-MoeRpc -Tool "chat_read" -Args @{ channel = $preflightTaskChannel; workerId = $WorkerId }
                }
                # Cross-session memory lives in Serena now: the agent pulls prior
                # knowledge with Serena list_memories / read_memory on task start.
                # The wrapper does no memory preflight.

                # Extract phase-recommended skill from context.nextAction. We
                # do NOT inline the body — the agent loads it via the Skill tool.
                # We only pull name + reason + the tool it gates, to emit a short
                # JIT reminder in $systemAppend.
                if ($preflightContext -and $preflightContext.nextAction) {
                    $rec = $preflightContext.nextAction.recommendedSkill
                    if ($rec) {
                        # Accept either structured {name, reason} or legacy bare string.
                        if ($rec -is [string]) {
                            $preflightSkillName = $rec
                        } elseif ($rec.PSObject.Properties['name']) {
                            $preflightSkillName = [string]$rec.name
                            if ($rec.PSObject.Properties['reason']) { $preflightSkillReason = [string]$rec.reason }
                        }
                        if ($preflightContext.nextAction.PSObject.Properties['tool']) {
                            $preflightSkillNextTool = [string]$preflightContext.nextAction.tool
                        }
                        if ($preflightSkillName) {
                            Write-Host "[skill] Recommending '$preflightSkillName' for this phase." -ForegroundColor Cyan
                        }
                    }
                }

                $preflightOk = $true
                $preflightVerb = if ($preflightIsResume) { "Resuming" } else { "Claimed" }
                Write-Host "[OK] Pre-flight complete. ${preflightVerb}: $preflightTaskId ($preflightTaskTitle)" -ForegroundColor Green
            } else {
                $preflightNoTask = $true
                if ($script:LaunchOutage) {
                    # No wait ran: the launch decision below names the launch probe.
                } elseif (Test-MoeSeatTeamless) {
                    Write-Host "[WARN] No task claimed for role $Role after the wrapper-side wait, and this seat is TEAMLESS (moe.join_team: $teamJoinLastError), so claims skip every epic+status a live worker already holds." -ForegroundColor Yellow
                } else {
                    Write-Host "[INFO] No claimable task for role $Role after the wrapper-side wait." -ForegroundColor Yellow
                }
            }
            # Launch outage: whenever a claim answered, keep what it says the seat
            # holds (its task, a suppressed BLOCKED or capped hold, or nothing),
            # so a seat the daemon left holding nothing stops claiming.
            if ($script:LaunchOutage -and $claim -isnot [string]) {
                $script:LaunchOutageHeldTaskId = if ($preflightTaskId) { [string]$preflightTaskId } else { [string]$preflightHeldTaskId }
            }
        } elseif ($AutoClaim -and $Role -ne 'governor') {
            # Same hole as the taskless prompt, different trigger: an
            # unanswered claim RPC used to render the in-agent claim chain,
            # which is a CLI editing with no baseline and no landing. Back off
            # and let the outer loop retry instead.
            $preflightClaimFailed = $true
            # In a launch outage this is an iteration with no task, so every CLI
            # branch gets the launch probe prompt, never a legacy claim chain.
            if ($script:LaunchOutage) { $preflightNoTask = $true }
            Write-Host "[WARN] Pre-flight claim RPC failed; not falling back to an in-agent claim (that session would have no baseline and would land nothing)." -ForegroundColor Yellow
        } else {
            Write-Host "[WARN] Pre-flight claim RPC failed; falling back to in-agent claim." -ForegroundColor Yellow
        }

        # Filter unread messages for ones routed at THIS worker. Claude otherwise
        # sees a wall of <general_unread> and tends to skip replying. The
        # <routed_mentions> banner injected below gives the model a focused list.
        # Match directly on workerId, on @all, or on the role-group tag this
        # worker belongs to (architects/workers/qa).
        $buckets = @()
        if ($preflightGeneralUnread -and $preflightGeneralUnread.messages) { $buckets += ,$preflightGeneralUnread.messages }
        if ($preflightRoutedUnread  -and $preflightRoutedUnread.messages)  { $buckets += ,$preflightRoutedUnread.messages }
        if ($preflightTaskUnread    -and $preflightTaskUnread.messages)    { $buckets += ,$preflightTaskUnread.messages }
        # Whole extraction is guarded: a throw here used to leave the block
        # simply absent, which reads to the recipient as "nobody tagged you".
        # Fail CLOSED instead -- one marker entry saying delivery broke.
        try {
            $script:MoeMentionStoreCache = @{}
            $seenMentionIds = @{}
            foreach ($bucket in $buckets) {
                foreach ($msg in $bucket) {
                    if (-not $msg -or -not $msg.mentions) { continue }
                    if ([string]$msg.sender -ceq $WorkerId) { continue }  # own message (task-ecf78687; same in moe-agent.sh)
                    if ($msg.id -and $seenMentionIds.ContainsKey([string]$msg.id)) { continue }
                    $hit = $false
                    foreach ($m in $msg.mentions) {
                        if ($m -eq $WorkerId) { $hit = $true; break }
                        if ($m -eq "all") { $hit = $true; break }
                        if ($roleGroupTag -and $m -eq $roleGroupTag) { $hit = $true; break }
                    }
                    if ($hit) {
                        $preflightRoutedMentions += (New-MoeVerifiedMention -ProjectPath $projectPath -Message $msg)
                        if ($msg.id) { $seenMentionIds[[string]$msg.id] = $true }
                    }
                }
            }
        } catch {
            Write-Host "[WARN] MOE_MENTION_EXTRACTION_FAILED: $_" -ForegroundColor Yellow
            $preflightRoutedMentions = @(New-MoeMentionFailure -Reason 'MOE_MENTION_EXTRACTION_FAILED')
        }
        $diverged = @($preflightRoutedMentions | Where-Object { $_.provenance -ne 'VERIFIED' -and $_.provenance -ne 'VERIFIED_RPC_TRUNCATED' })
        if ($diverged.Count -gt 0) {
            Write-Host "[mention] $($diverged.Count) mention(s) failed provenance: $(($diverged | ForEach-Object { $_.provenance }) -join ', ')" -ForegroundColor Yellow
        }
        if ($preflightRoutedMentions.Count -gt 0) {
            Write-Host "[mention] $($preflightRoutedMentions.Count) unread message(s) tagging $WorkerId -- will surface in system prompt." -ForegroundColor Magenta
        }
    }
    # -------- End pre-flight --------

    # System prompt stays byte-identical across iterations so Anthropic's prompt
    # cache (5min/1h TTL) can hit on the stable prefix. Anything per-task or
    # per-iteration (claimed_task_context, inbox, routed_mentions, skill JIT)
    # is built into $dynamicContext below and prepended to the user message —
    # NOT appended to the system prompt. The role doc re-read below keeps
    # identical bytes while .moe/roles/ is unchanged, so the cache still hits.
    $roleDoc = Get-RoleDoc
    $systemAppend = $systemAppendPre
    $systemAppend += "`n`n$roleDoc"
    if ($moeSeatTemp) {
        $systemAppend += "`n`nProject-local temp is enabled. Use a fresh subfolder of the inherited TEMP (PowerShell) or TMPDIR (Bash) for temporary exports, whole-tree copies and large intermediate files. The launcher points both to this seat under .scratch in the control project. Do not hard-code a drive or temp path. For source snapshots, prefer git archive of a pinned revision. Never recursively copy .scratch into itself. Keep deliverables at their planned paths."
    }
    $dynamicContext = ""
    $dynamicContext += $systemAppendPost
    # A headless loop may launch without a claim solely to answer routed
    # mentions. Claiming later inside that CLI bypasses the task baseline and
    # postflight, both keyed to the preflight task id. Return to the wrapper.
    $notificationPrompt = $null
    if ($AutoClaim -and ($preflightNoTask -or $preflightClaimFailed) -and -not $preflightOk -and $Role -ne 'governor') {
        if ($script:LaunchOutage) {
            # Launch outage: this taskless session is the launch probe (see the
            # single taskless launch decision below); it only has to start and answer.
            $notificationPrompt = "This is a launch probe for workerId=$WorkerId after repeated launch failures: the wrapper launched it to see whether this CLI starts at all, and no task is bound to it (no task baseline or delivery tracking). If routed mentions are supplied, reply to each via moe.chat_send; otherwise reply OK. Then end your turn immediately. Do NOT call moe.wait_for_task or moe.claim_next_task, edit project files, run task gates, or perform task work in this session, even if a reply or nextAction recommends claiming."
        } else {
            $notificationPrompt = "This is a notification-only session for workerId=$WorkerId. No task was claimed at preflight and this session has no task baseline or delivery tracking. Read the supplied routed mentions FIRST and reply via moe.chat_send only to one that asks you something or needs your action; answer any supplied pending questions via moe.add_comment. Then end your turn immediately so the wrapper can claim and baseline a task in a fresh session. Do NOT call moe.wait_for_task or moe.claim_next_task, edit project files, run task gates, or perform task work in this session, even if a reply or nextAction recommends claiming."
        }
    }
    if ($preflightOk) {
        # get_context owns role scoping and bounded sections. Preserve its
        # payload, including scope, architecture, evidence and omitted hints.
        $ctxJson = if ($preflightContext) {
            $preflightContext | ConvertTo-Json -Depth 20 -Compress
        } else { "{}" }
        $pendingJson = if ($preflightPending) { $preflightPending | ConvertTo-Json -Depth 20 -Compress } else { "{}" }

        # Compute compact unread counts so we don't embed multi-KB chat-read
        # responses verbatim. Routed mentions are surfaced separately below.
        $generalCount = 0
        if ($preflightGeneralUnread -and $preflightGeneralUnread.messages) {
            $generalCount = @($preflightGeneralUnread.messages).Count
        }
        $taskCount = 0
        if ($preflightTaskUnread -and $preflightTaskUnread.messages) {
            $taskCount = @($preflightTaskUnread.messages).Count
        }
        $mentionsCount = if ($preflightRoutedMentions) { $preflightRoutedMentions.Count } else { 0 }

        # Bounded Serena memory-name preload, read straight off disk (no Serena
        # call). The corpus grows unbounded on long-running projects (1700+
        # files observed), so never inline the full list: total count, names
        # containing THIS task id (prior handoffs), and the 20 most recently
        # updated. Names only — the agent pulls content via Serena read_memory.
        $memoriesDir = Join-Path $serenaProject ".serena/memories"
        $memTotal = 0
        $memTaskNames = @()
        $memRecentNames = @()
        if (Test-Path -LiteralPath $memoriesDir) {
            $memFiles = @(Get-ChildItem -LiteralPath $memoriesDir -Filter *.md -File -ErrorAction SilentlyContinue)
            $memTotal = $memFiles.Count
            if ($memTotal -gt 0) {
                if ($preflightTaskId) {
                    $memTaskNames = @($memFiles | Where-Object { $_.BaseName -like "*$preflightTaskId*" } | ForEach-Object { $_.BaseName })
                }
                $memRecentNames = @($memFiles | Sort-Object LastWriteTime -Descending | Select-Object -First 20 | ForEach-Object { $_.BaseName })
            }
        }
        $memTaskLine = if ($memTaskNames.Count -gt 0) { $memTaskNames -join " " } else { "none" }
        $memRecentLine = if ($memRecentNames.Count -gt 0) { $memRecentNames -join " " } else { "none" }

        $dynamicContext += @"
# Pre-flight Complete (runtime-injected — do not repeat)
You ARE: $Role agent, workerId=$WorkerId.
The wrapper has claimed your task and surfaced unread counts in <inbox> below. Fetch the full content via moe.chat_read when it is relevant; prior-knowledge memory names are preloaded in <inbox> - read the relevant ones via Serena read_memory. Routed mentions tagging you are listed verbatim further down — read them before any other planned tool call, and reply to those that ask you something or need your action.

Chat is for what another seat must act on: a question, an answer, a blocker, a hold or a decision. Post no acknowledgement and no status or progress line: the board already shows your steps and verdicts, and a note about the task goes on the task (moe.add_comment, or the note of moe.complete_step). When you do post, send it in the same turn as your next tool call, not as a turn of its own.

Do not read files under .moe/ for board or chat facts: the tools answer from the live state with less text, and the read tools take a short task id such as task-1a2b3c4d (a tool that changes a task needs the full id; its refusal names it). One part of any task: moe.get_context with its taskId and sections (for example ['task.implementationPlan']); one comment in full: add commentIds ['comment-1a2b3c4d']. The state of several tasks: moe.list_tasks with ids. Tasks by text (a file a plan touches, a task or comment id, a step note): moe.search_tasks with scope 'record', and filters.statuses for the open rows only. One chat line (is a hold still open, what a message said, who mentioned a task): moe.chat_search.

Do not repeat moe.chat_join or moe.claim_next_task at session start. The daemon-scoped moe.get_context payload is below; re-fetch it if it is missing or stale. Use view:"full" only if you need a section listed in omitted.

Claimed task id: $preflightTaskId

<claimed_task_context>
$ctxJson
</claimed_task_context>

<inbox>
unread_general=$generalCount
unread_task=$taskCount
mentions=$mentionsCount (see <routed_mentions> below if > 0)
memory_total=$memTotal Serena memories (content via read_memory; names below are preloaded from disk - call list_memories only if they don't cover your area)
memory_this_task=$memTaskLine
memory_recent=$memRecentLine
</inbox>

<pending_questions>
$pendingJson
</pending_questions>
"@

        # JIT reminder: point the agent at the phase-recommended skill. We do
        # NOT inline the body — the agent loads it itself via the Skill tool.
        if ($preflightSkillName) {
            $jitNextTool = if ($preflightSkillNextTool) { $preflightSkillNextTool } else { "your next Moe tool" }
            $jitReason   = if ($preflightSkillReason)  { $preflightSkillReason }  else { "Phase-recommended for this task." }
            $dynamicContext += @"


<system-reminder>
Skill recommendation for this task's current phase: $preflightSkillName
Why: $jitReason
Before you call $jitNextTool, invoke the Skill tool:
  Skill(skill="$preflightSkillName")
This is not optional. Do not rationalize skipping it ("I'm blocking, not planning", "this is trivial", "I already know what it says"). Skills evolve — load the current version.
If after loading you decide it truly does not apply here, say so explicitly in chat — but LOAD IT FIRST.
</system-reminder>
"@
        }
    } elseif ($preflightNoTask -and $Role -eq 'governor') {
        # Governors never claim, so $statusMap gives them @() and "no claimable
        # task" is their NORMAL state, not a stall. The generic branch below
        # would render `statuses=` (an empty array pipes zero objects into
        # ConvertTo-Json, which then emits nothing), and moe.wait_for_task
        # refuses that with [MISSING_REQUIRED] — so a governor's mandated FIRST
        # action failed, and it contradicted the governance $claimPromptBody
        # this same pre-flight sets. Point them at the governance loop instead.
        $dynamicContext += @"
# Governance mode
Governors monitor the board without claiming work. Follow the governance entry instructions below.
Do NOT call moe.wait_for_task (it has no status filter for your role and will refuse) and do NOT call moe.claim_next_task.
Do not read files under .moe/ for board or chat facts: the tools answer from the live state with less text, and the read tools take a short task id such as task-1a2b3c4d (a tool that changes a task needs the full id; its refusal names it). One part of any task: moe.get_context with its taskId and sections (for example ['task.implementationPlan']); one comment in full: add commentIds ['comment-1a2b3c4d']. The state of several tasks: moe.list_tasks with ids. Tasks by text (a file a plan touches, a task or comment id, a step note): moe.search_tasks with scope 'record', and filters.statuses for the open rows only. One chat line (is a hold still open, what a message said, who mentioned a task): moe.chat_search.
"@
    } elseif ($notificationPrompt) {
        $dynamicContext += $notificationPrompt
    } elseif ($preflightNoTask) {
        $dynamicContext += @"
# Pre-flight Complete: no claimable task
The daemon reports no claimable task for role $Role right now.
Start with moe.wait_for_task with statuses=$(ConvertTo-Json @($statuses) -Compress), workerId=$WorkerId.
When it returns hasNext:true, call moe.claim_next_task, then moe.get_context.
If moe.wait_for_task returns hasChatMessage:true, call moe.chat_read on chatMessage.channel and reply with moe.chat_send before calling moe.wait_for_task again. Do not claim a new task while a routed mention is unanswered.
"@
    }

    # -------- Worktree provisioning (worker seats; design §1) --------
    # Before the pre-flight baseline, so a refusal leaves no fresh baseline; not
    # gated on autoCommit. Provisions W or stops the seat (Initialize-MoeWorktree).
    if ($AutoClaim -and $preflightOk -and $preflightTaskId -and $Role -eq 'worker') { Initialize-MoeWorktree $preflightTaskId $claim $preflightContext }
    # REVIEW claims are always shared: QA relies on the pre-claim settings gate.
    if ($script:MoeVmRoute -and $Role -eq 'worker' -and $preflightOk -and $preflightTaskId -and $script:MoeWtMode -cne 'worktree') {
        Stop-MoeVerifiedLocalSeat MOE_VERIFIED_LOCAL_SHARED_MODE_UNSUPPORTED "the claim for $preflightTaskId is in shared mode; the VM route runs only in worktree mode, so no job runs."
    }
    # WT-13 (§6.4): a QA claim in a worktree-mode control checkout reviews what landed.
    # A row the gate parked launches no CLI: back to the loop top for a fresh
    # pre-flight and claim ($script:MoeQaGateParked keeps a -NoLoop run going).
    if ($AutoClaim -and $preflightOk -and $preflightTaskId -and $Role -eq 'qa' -and (Test-MoeControlWorktreeMode)) {
        Invoke-MoeQaControlPreflight
        $qaReview = Assert-MoeQaLandedCommit $preflightContext $preflightTaskId
        if ($script:MoeQaGateParked) { continue }
        $dynamicContext += $qaReview
    }

    # -------- Pre-flight baseline (land-on-every-exit) --------
    # The task is known and nothing has run yet: this is the single point
    # (ahead of all three CLI launch sites) where the working tree can be
    # snapshotted as "dirty BEFORE this session". It sits here rather than
    # right before the launch because the rescue-ref and shared-checkout
    # notices must reach $dynamicContext before the instruction files and
    # $claimPrompt are assembled below. Recovery of a lingering baseline
    # (a previous session that never landed) happens here too.
    if ($AutoClaim -and $preflightOk -and $preflightTaskId) {
        $moeSettings = Read-MoeCommitSettings
        if ($moeSettings.autoCommit) {
            $moeGit = Get-MoeGitTop
            if ($null -eq $moeGit) {
                Write-Host "[info] $projectPath is not a git repo — no baseline, no auto-commit." -ForegroundColor Cyan
            } else {
                $moeBaselinePath = Get-MoeBaselinePath $moeGit.GitDir $preflightTaskId
                $moeClaimStatus = ""
                if ($preflightContext -and $preflightContext.task -and $preflightContext.task.PSObject.Properties['status']) {
                    $moeClaimStatus = [string]$preflightContext.task.status
                } elseif ($preflightIsResume -and $resumeInfo -and $resumeInfo.PSObject.Properties['status']) {
                    $moeClaimStatus = [string]$resumeInfo.status
                } elseif ($claim -and $claim.hasNext -and $claim.task.PSObject.Properties['status']) {
                    $moeClaimStatus = [string]$claim.task.status
                }
                $moePre = Invoke-MoePreflightBaseline $moeGit $moeSettings $preflightTaskId $moeClaimStatus $preflightTaskTitle $moeSid
                if ($moePre.ContextText -and $dynamicContext) {
                    $dynamicContext += $moePre.ContextText
                }
            }
        } else {
            Write-Host "[info] settings.autoCommit=false — no baseline, no git activity this session." -ForegroundColor Cyan
        }
    }
    # -------- End pre-flight baseline --------
    if ($script:MoeWtMode -eq 'worktree') {
        # Recovery checkpoint + control-dirt list (twin: worktree_preflight).
        $moeWtStatus = ''
        if ($preflightContext -and $preflightContext.task -and $preflightContext.task.PSObject.Properties['status']) { $moeWtStatus = [string]$preflightContext.task.status }
        Invoke-MoeWorktreePreflight $preflightTaskId $preflightTaskTitle $moeWtStatus $moeSid ([ref]$dynamicContext)
        if (-not $script:MoeVmRoute) { Initialize-MoeWorktreeLaunch ([ref]$dynamicContext) }
    }

    # Priority banner for unread messages routed at THIS worker. Goes LAST in
    # the dynamic context so it's the most recent text before the role-specific
    # claimPrompt — maximizes the chance the model replies before any other
    # planned tool call. Role docs back this up with the Mention Response
    # Protocol section.
    if ($preflightRoutedMentions -and $preflightRoutedMentions.Count -gt 0) {
        $mentionsJson = $preflightRoutedMentions | ConvertTo-Json -Depth 8 -Compress
        # PowerShell 5.1 unwraps a one-element array into a bare object, so a
        # single routed mention would arrive with a different shape than two.
        # -AsArray does not exist before PS6; re-wrap by hand.
        if ($preflightRoutedMentions.Count -eq 1 -and -not $mentionsJson.StartsWith('[')) {
            $mentionsJson = "[$mentionsJson]"
        }
        $mentionsJson = ConvertTo-MoeFencedJson $mentionsJson
        $mentionCount = $preflightRoutedMentions.Count
        $dynamicContext += @"


<system-reminder>
# Incoming @mentions targeting you ($WorkerId)

You have $mentionCount unread message(s) that named you directly, via @all, or via your role group. Read them before ANY other planned tool call (moe.start_step, moe.submit_plan, moe.qa_approve, moe.claim_next_task, etc.). Reply via moe.chat_send, in the same channel, to each message that asks you a question or needs your decision or action: answer it, or say why you can't. A message that only informs you needs no reply — moe.chat_send already told the sender that it was routed to you. Never post an acknowledgement, and never confirm a confirmation. The Loop Guard caps agent-to-agent hops per channel, but it cannot tell agreement from progress.

<routed_mentions>
$mentionsJson
</routed_mentions>
</system-reminder>
"@
    }

    # Build the user message prompt — lean when pre-flight succeeded, legacy multi-step otherwise.
    # $dynamicContext (built above) is prepended for cache-friendly system prompt.
    #
    # IMPORTANT: prompts NO LONGER tell the agent to call moe.wait_for_task at the end.
    # The wrapper's outer do/while loop spawns a fresh CLI process per task. Reason:
    # a single long-lived session accumulates conversation history (each turn replays
    # the full cached prefix), driving cache_read tokens into the billions. Per-task
    # respawn caps the cached context to the system prompt + one task's transcript.
    # See "session analysis" findings in this repo for cost data.
    $claimPromptBody = $null
    if ($AutoClaim -and $preflightOk) {
        $claimPromptBody = switch ($Role) {
            "architect" {
                # An interactive planner may claim more PLANNING rows in-session:
                # submit_plan clears its seat and closes its attempt, and a plan's
                # only bytes are board records the landing commits anyway. A codex/
                # gemini/grok TUI does not loop, so without this every planned row
                # costs an operator exit plus a seat relaunch. Headless planners
                # keep one task per CLI, and so does a claude TUI that the
                # account-switch mod ends once it holds no task: this loop relaunches
                # it, and a second plan in one session starts on the first plan's
                # context (fleet audit 2026-12-15: a median 415K tokens carried into
                # the next plan). MOE_ARCHITECT_TASKS_PER_SESSION sets the count for
                # any TUI. The sh twin resolves this identically.
                $architectSessionDefault = 10
                if ($cliType -eq 'claude' -and $Interactive -and $loopEnabled -and -not $env:MOE_DISABLE_ACCOUNT_SWITCH_MOD -and $script:MoeScriptRoot -and (Test-Path -LiteralPath (Join-Path $script:MoeScriptRoot 'mods\moe-account-switch') -PathType Container)) { $architectSessionDefault = 1 }
                $architectSessionTasks = 0
                if (-not ("$env:MOE_ARCHITECT_TASKS_PER_SESSION" -match '^\d+$' -and [int]::TryParse("$env:MOE_ARCHITECT_TASKS_PER_SESSION", [ref]$architectSessionTasks)) -or $architectSessionTasks -lt 1) { $architectSessionTasks = $architectSessionDefault }
                if ((($cliType -eq 'claude' -and $Interactive) -or $codexInteractive -or $geminiInteractive -or $grokInteractive -or $copilotInteractive) -and $architectSessionTasks -gt 1) {
                    "Task $preflightTaskId is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then study the implementationPlan, rails, and definitionOfDone, and call moe.submit_plan with the simplest plan that meets the definitionOfDone, in short steps. After each moe.submit_plan, use Serena write_memory to record a 'task-<taskId>-handoff' note (and any reusable 'decision-<area>' learnings). This interactive session may plan up to $architectSessionTasks tasks, this one included: after each plan and its handoff note, call moe.claim_next_task with statuses ['PLANNING'] and workerId '$WorkerId'; on hasNext:true call moe.get_context for the claimed task and plan it the same way. Stop claiming once you have planned $architectSessionTasks tasks or a claim returns hasNext:false. Then output a one-line text summary naming every task you planned and STOP. Do NOT poll moe.check_approval — approval is a human gate. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session."
                } else {
                    "Task $preflightTaskId is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then study the implementationPlan, rails, and definitionOfDone, and call moe.submit_plan with the simplest plan that meets the definitionOfDone, in short steps. Before you STOP, use Serena write_memory to record a 'task-$preflightTaskId-handoff' note (and any reusable 'decision-<area>' learnings). Then output a one-line text summary of what you planned and STOP. Do NOT poll moe.check_approval — approval is a human gate. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session."
                }
            }
            "worker"    { "Task $preflightTaskId is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then execute the approved implementationPlan: call moe.start_step for step 0, implement it (write/edit code and run only verification permitted by the current rails; if a required check is prohibited rather than explicitly deferred, call moe.report_blocked and never treat an unrun check as passing; a check that only has to wait, such as one that a posted hold forbids until it closes, is not prohibited: finish everything else, keep calling moe.chat_wait until the hold closes, then run it, and call moe.report_blocked only if the hold names no end or ends more than 30 minutes from now), call moe.complete_step with startNext: true (it also starts the next step, so moe.start_step is only for step 0), and repeat through the final step. Then call moe.complete_task. Before you STOP, use Serena write_memory to record a 'task-$preflightTaskId-handoff' note plus any non-obvious 'gotcha-<area>' learnings. Then output a one-line text summary and STOP. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session." }
            "qa"        { "Task $preflightTaskId is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then verify the implementation against definitionOfDone and rails. Run only verification permitted by the current rails; if a required check is prohibited rather than explicitly deferred, call moe.report_blocked and never treat an unrun check as passing. A check that only has to wait, such as one that a posted hold forbids until it closes, is not prohibited: review the code first, and if your verdict still needs the check, keep calling moe.chat_wait until the hold closes. If it passes, call moe.qa_approve. If it fails, call moe.qa_reject with a detailed list of issues. Before you STOP, use Serena write_memory to record a 'task-$preflightTaskId-handoff' note (and any 'gotcha-<area>' failure pattern). Then output a one-line text summary and STOP. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session." }
        }
        if ($claimPromptBody -and $preflightIsResume) {
            # A previous CLI session died while holding this task (see the
            # resume path in pre-flight). Tell the fresh session to treat that
            # session's in-flight state as untrusted and finish the job.
            $claimPromptBody = "RESUME: you are workerId $WorkerId and you already claimed task $preflightTaskId in a previous CLI session that ended before the task was finished. Anything that session left running (background builds, tests, jobs) is DEAD. Do not trust its in-flight claims: re-verify current state from the task context above, the files on disk, and git, then finish the remaining work in THIS session. " + $claimPromptBody
        }
    } elseif ($Role -eq 'governor') {
        # Manual sessions skip the wrapper's enter_governance call.
        $claimPromptBody = "You are in governance mode. Read the backlog: moe.chat_channels, find #governors, moe.chat_read it (last 30 messages). After catching up, enter the loop: moe.chat_wait with channels=['#governors'] and timeoutMs=600000 while idle. That wakes you for #governors traffic (the daemon's alerts land there) and for any message that mentions you or @governors, in any channel. Do not wait on #general: seats talk to each other there, and what needs a governor is addressed to @governors. Read #general with moe.chat_read only when a wake needs its context. Use a shorter timeout when a decision has a deadline. When it wakes, triage per docs/roles/governor.md (the role doc is appended to your system prompt). Reply via moe.chat_send only when a seat or the human needs your answer, decision or action; post no acknowledgement. Use moe.set_task_status, moe.release_task, moe.propose_rail, or moe.submit_plan_critique when the signal calls for action. On stale-worker alerts: quiet is not dead (long builds/tests are silent) — ping the worker first and NEVER call moe.release_task on idle time alone; release needs a confirmed crash plus the human's nod. Loop forever. Do NOT call moe.claim_next_task."
        if (-not $AutoClaim -or $governanceEntryFailed) {
            $claimPromptBody = "First call moe.enter_governance with workerId=$WorkerId. $claimPromptBody"
        }
    } elseif ($Role -eq 'excellence') {
        $claimPromptBody = "You are the Excellence agent, workerId=$WorkerId. Follow your excellence role guide now: one pass over the last 7 days. Then print the report for the owner and end your turn. Do not end it before the report to wait for background work, which stops with a one-shot session. This session holds no task: claim none, and ignore a nextAction that tells you to work on one."
    } elseif ($notificationPrompt) {
        $claimPromptBody = $notificationPrompt
    } elseif ($AutoClaim -and $preflightNoTask) {
        # No-task case: wrapper's outer loop handles the poll/sleep cycle at the
        # PowerShell level, so we don't launch the CLI just to call wait_for_task.
        # $claimPromptBody stays $null → branch below skips the CLI invocation.
        $claimPromptBody = $null
    } elseif ($AutoClaim) {
        $claimPromptBody = "No task binding was established. Do not claim a task or edit files. End this session so the wrapper can retry."
    } elseif ($cliType -in @('codex', 'gemini', 'grok', 'copilot')) {
        # Manual seats use the workflow from the role guide on every transport.
        $claimPromptBody = "Join #general via moe.chat_channels and moe.chat_join, then catch up with moe.chat_read. Use moe.claim_next_task with workerId=$WorkerId and statuses [$($statuses -join ', ')]. Follow your $Role guide for the claimed task."
    }

    # One-shot (--print) sessions exit the moment the model ends its turn,
    # killing any background jobs with the process. Observed failure mode: QA
    # agents started a background build gate, ended the turn "to wait for its
    # completion notification", and died mid-review — the notification can
    # never arrive in --print mode. Say so explicitly in the prompt. Governor
    # is excluded: its prompt is a chat_wait loop, not a finish-and-stop task.
    # Use each CLI's resolved mode: an explicit *Exec override can differ
    # from the generic role default, and an explicit TUI must get the exit hint.
    $oneShotSession = switch ($cliType) {
        'codex' { -not $codexInteractive }
        'gemini' { -not $geminiInteractive }
        'grok' { -not $grokInteractive }
        'copilot' { -not $copilotInteractive }
        default { -not $Interactive }
    }
    if ($claimPromptBody -and $oneShotSession -and $Role -notin 'governor', 'excellence' -and -not $notificationPrompt) {
        $claimPromptBody += " One-shot session: this CLI process exits when you end your turn, and any background jobs/builds/tests die with it, so a completion notification cannot arrive after you stop. Never end your turn to 'wait for' a background task: run it in the foreground or poll it to completion first. End your turn only after your terminal moe.* call for this task (submit_plan / complete_task / qa_approve / qa_reject / report_blocked) has succeeded."
    } elseif ($cliType -in @('claude', 'grok', 'codex', 'gemini', 'copilot') -and $AutoClaim -and $preflightOk -and $claimPromptBody -and $Role -ne 'governor' -and -not $notificationPrompt) {
        # An interactive TUI stays open after the agent stops, and the wrapper
        # claims the next task only once the CLI exits: without this line the
        # seat parks after every task until the operator notices.
        $claimPromptBody += " INTERACTIVE session: this TUI stays open after you stop, and the wrapper claims the next task only once the CLI exits. End your one-line summary with: 'Exit this CLI session (e.g. /exit; keep the terminal tab open) to start the next task.'"
    }

    # $claimPrompt is what gets passed as the user message to the CLI.
    # Combine dynamic context (claimed_task_context, routed mentions, skill JIT,
    # etc.) with the role-specific instruction body. Order: context first, role
    # body last, so the model sees per-task content as setup and the role
    # directive as the latest user request.
    $claimPrompt = $null
    if ($claimPromptBody) {
        if ($dynamicContext) {
            $claimPrompt = $dynamicContext.TrimEnd() + "`n`n" + $claimPromptBody
        } else {
            $claimPrompt = $claimPromptBody
        }
    } elseif ($dynamicContext) {
        $claimPrompt = $dynamicContext.TrimEnd()
    }

    $script:CliLaunchedAt = Get-Date

    # -------- Single taskless launch decision (all CLI types) --------
    # No task bound means no baseline, no live-session marker and no landing,
    # so the ONLY thing such a session may do is answer chat. With nothing to
    # answer there is nothing for a CLI to do at all: skip the spawn and let
    # the outer loop (or this single-shot run) end. Deliberately NOT gated on
    # $loopEnabled -- a -NoLoop run has already done its waiting in the
    # wrapper, so launching an unbound CLI here would be the very defect this
    # closes rather than a fallback. Governor keeps its terminal; AutoClaim=false
    # is the operator owning the session. A launch outage is the one taskless
    # launch with nothing to answer: the probe (its prompt is $notificationPrompt
    # above) shows whether the CLI starts again, and the outer loop's
    # launch-failure backoff paces the probes.
    $moeSkipLaunch = $false; $moeVmTasklessSkip = $false
    if ($AutoClaim -and ($preflightNoTask -or $preflightClaimFailed) -and -not $preflightOk -and $Role -ne 'governor') {
        if ($script:LaunchOutage) {
            Write-Host "MOE_LAUNCH_PROBE role=$Role worker=$WorkerId streak=$($script:LaunchFailStreak) - launch outage: launching a taskless launch probe; claiming resumes once a launch succeeds." -ForegroundColor Yellow
        } elseif ($preflightRoutedMentions.Count -eq 0) {
            $moeSkipLaunch = $true
        }
    }
    if ($script:MoeVmRoute -and -not $moeSkipLaunch -and (-not $preflightOk -or -not $preflightTaskId)) {
        $moeSkipLaunch = $true; $moeVmTasklessSkip = $true
    }
    # This launch's mode. A taskless session (either prompt above) runs its CLI's
    # one-shot mode whatever the seat's: codex exec, claude and agy --print, grok
    # --prompt-file, copilot headless. Its prompt ends the turn so the wrapper can
    # claim, but a TUI never exits on its own and this wrapper blocks in the CLI
    # call for the CLI's whole life. Measured 2026-12-01: a mention to an idle
    # codex architect parked the seat (IDLE in list_workers, claiming nothing)
    # until an operator typed /exit. A task session keeps the seat's mode. Twin:
    # TASKLESS_LAUNCH / LAUNCH_INTERACTIVE in moe-agent.sh.
    $moeTasklessLaunch = [bool]$notificationPrompt -and -not $moeSkipLaunch
    $moeLaunchInteractive = $codexInteractive -or $geminiInteractive -or $claudeInteractive -or $grokInteractive -or $copilotInteractive
    if ($moeTasklessLaunch -and $moeLaunchInteractive) {
        $moeLaunchInteractive = $false
        Write-Host "MOE_TASKLESS_ONE_SHOT role=$Role worker=$WorkerId cli=$cliType - a taskless session runs one-shot, so it exits when its turn ends and the wrapper goes on to claim; a task session keeps the TUI." -ForegroundColor Cyan
    }
    if (-not $moeSkipLaunch -and $cliType -in @('claude', 'codex')) {
        # Settings can change between tasks in a long-lived wrapper.
        & node $promptCacheHelper check $cliType "$projectPath" @CommandArgs
        if ($LASTEXITCODE -ne 0) { $script:MoeExitStatus = 1; exit 1 }
    }
    # Claude account rotation: a fresh lease for every claude launch. The check
    # above stays on the operator's own config directory; nothing reads inside
    # an account's except an interactive seat's folder-trust key (the lease
    # sets it).
    if ($script:MoeWtMode -eq 'worktree') { Push-Location -LiteralPath $script:cliRoot; $script:cliRootPushed = $true }
    Clear-MoeAccountLease
    if (-not $moeSkipLaunch -and ($cliType -eq 'claude' -or ($cliType -eq 'codex' -and -not $script:MoeVmRoute))) {
        Get-MoeAccountLease
        if (-not (Test-MoeAccountWaitAttempt)) { continue }
        if ($script:MoeVmRoute -and -not (Wait-MoeVmCredential)) { continue }
        # A wait for a free or trusted account is not launch time.
        $script:CliLaunchedAt = Get-Date
    }
    if (-not $moeSkipLaunch) {
        Initialize-MoeAgentGitGuard
        if (-not $script:MoeVmRoute) { Initialize-MoeToolShell }
    }
    if ($moeSkipLaunch) {
        # One reason per skipped iteration. vm-route comes first because only the
        # route stopped a launch the legacy rules allow (a routed mention, a
        # claim-failed or teamless seat with mentions, an unparseable claim);
        # when a legacy rule skipped first, its reason stands.
        if ($moeVmTasklessSkip) {
            Write-Host "MOE_TASKLESS_NO_LAUNCH reason=vm-route role=$Role worker=$WorkerId - a verified-local seat runs no agent CLI on the host, and a taskless session has no VM job."
        } elseif ($preflightClaimFailed) {
            Write-Host "MOE_TASKLESS_NO_LAUNCH reason=claim-failed role=$Role worker=$WorkerId - the claim RPC is unreachable; no CLI is launched without a task bound." -ForegroundColor Yellow
        } elseif (Test-MoeSeatTeamless) {
            Write-Host "MOE_TASKLESS_NO_LAUNCH reason=teamless role=$Role worker=$WorkerId - no task claimed and this seat has NO team (moe.join_team: $teamJoinLastError), so claims skip every epic+status a live worker already holds; the join is retried before the next claim." -ForegroundColor Yellow
        } else {
            Write-Host "MOE_TASKLESS_NO_LAUNCH reason=idle role=$Role worker=$WorkerId - no claimable task and nothing to answer." -ForegroundColor DarkGray
        }
        $script:CliExitCode = 0
    } elseif ($script:MoeVmRoute) {
        Invoke-MoeVmJob
    } elseif ($cliType -eq "codex") {
        # Check codex is available
        $codexCheck = Get-Command $Command -ErrorAction SilentlyContinue
        if (-not $codexCheck) {
            Write-Error "Codex command not found: $Command. Install codex CLI first."
            $script:MoeExitStatus = 1
            exit 1
        }

        # Only a real host launch needs files. An idle poll or a VM job must
        # never touch the shared fallback or allocate private prompt files.
        $codexUsesFileContext = $false
        $agentInstructionsPath = Join-Path (Join-Path $script:cliRoot ".codex") "agent-instructions.md"
        & node $promptCacheHelper codex-fallback $script:cliRoot
        if ($LASTEXITCODE -ne 0) { throw "Failed to prepare Codex fallback at $agentInstructionsPath" }
        $script:CodexSeatInstructionsFile = Join-Path $env:TEMP "moe-codex-instructions-$Role-$PID.md"
        $script:CodexSessionContextFile = Join-Path $env:TEMP ("moe-codex-context-" + [guid]::NewGuid().ToString('N') + '.md')
        if ($dynamicContext) {
            [IO.File]::WriteAllText($script:CodexSessionContextFile, $dynamicContext, [Text.UTF8Encoding]::new($false))
            $codexUsesFileContext = $true
        }
        [IO.File]::WriteAllText($script:CodexSeatInstructionsFile, $systemAppend, [Text.UTF8Encoding]::new($false))
        Write-Host "Agent instructions written to: $($script:CodexSeatInstructionsFile) (shared role doc: $agentInstructionsPath)"

        # Build role-aware short prompt for Codex CLI argument
        # Keep arbitrary context (including quotes) out of native argv on PS 5.1.
        $shortPrompt = if ($codexUsesFileContext) { $claimPromptBody } else { $claimPrompt }

        if ($codexUsesFileContext) {
            $shortPrompt = "First read the private session context file at $($script:CodexSessionContextFile). It contains your task binding, inbox and routed mentions. " + $shortPrompt
        }

        # Last-resort argv guard: PS < 7.3 forwards native args without escaping embedded
        # double quotes, so any that survive the routing above would word-split the prompt
        # and codex would parse a fragment as a subcommand. Prose survives the swap fine.
        if ($shortPrompt -and $PSVersionTable.PSVersion -lt [version]'7.3') {
            $shortPrompt = $shortPrompt -replace '"', "'"
        }

        # Heartbeat sidecar: the CLI call below blocks this wrapper for its whole
        # runtime with zero interleaved moe.* activity — without the sidecar a
        # long silent local step outlasts reviewStaleTimeoutMs and the REVIEW
        # self-heal steals the task from a live session (the bash wrapper starts
        # it for all CLIs; this must match).
        Start-HeartbeatSidecar -ProxyScript $proxyScript -ProjectPath $projectPath -WorkerId $WorkerId | Out-Null
        try {
            # Per-seat config overrides, passed on argv so they can never be
            # clobbered by a sibling seat writing the shared .codex/config.toml:
            # this seat's instructions file, and its workerId for the proxy's
            # injection (codex does not forward the wrapper's environment to
            # MCP servers). The instructions path is not valid TOML, so codex
            # keeps it as a string; forward slashes keep it free of TOML escapes.
            # The workerId rides a complete moe server table (Get-CodexMoeServerOverride).
            if ($script:AccountLeasedId) { Set-MoeAccountEnv }
            $codexSeatArgs = @()
            if ($script:CodexSeatInstructionsFile) {
                $codexSeatArgs += @('-c', "model_instructions_file=$($script:CodexSeatInstructionsFile.Replace('\', '/'))")
            }
            $singlePlan = $Role -eq 'architect' -and -not $moeLaunchInteractive -and $preflightTaskId
            $codexSeatArgs += @('-c', (Get-CodexMoeServerOverride (Join-Path (Join-Path $script:cliRoot '.codex') 'config.toml') $WorkerId $singlePlan))
            foreach ($override in (Get-CodexProjectOverrides (Join-Path (Join-Path $script:cliRoot '.codex') 'config.toml'))) {
                $codexSeatArgs += @('-c', $override)
            }
            # Per-task model/effort (launch.codex hint). Pin both on argv for exec and TUI.
            # The project config can be ignored by Codex or rewritten by a sibling seat.
            $iterCodexModel = if ($explicitModel) { $explicitModel } else { $taskLaunchCodexModel }
            $iterCodexEffort = if ($env:MOE_CODEX_REASONING_EFFORT) { $env:MOE_CODEX_REASONING_EFFORT } elseif ($taskLaunchCodexEffort) { $taskLaunchCodexEffort } else { 'xhigh' }
            if ($iterCodexModel) { $codexSeatArgs += @('-m', $iterCodexModel) }
            $codexSeatArgs += @('-c', "model_reasoning_effort=$iterCodexEffort")
            if ($script:AccountLeasedId) { $codexSeatArgs += @('--no-daemon', '-c', 'cli_auth_credentials_store=file') }
            $codexModelLabel = if ($iterCodexModel) { $iterCodexModel } else { 'default' }
            $tierLabel = if ($taskLaunchTier) { $taskLaunchTier } else { 'default' }
            Write-Host "[OK] Task tier: $tierLabel (model $codexModelLabel, effort $iterCodexEffort)" -ForegroundColor Green

            # --yolo disables Codex approvals and sandboxing. Never combine it
            # with --sandbox. Apply the same operator override to exec and TUI.
            $codexSandboxMode = if ($env:MOE_CODEX_SANDBOX) { $env:MOE_CODEX_SANDBOX.Trim().ToLowerInvariant() } else { 'yolo' }
            # A custom command may already supply the option. Codex rejects duplicates.
            if ($CommandArgs -cmatch '^(--yolo|--dangerously-bypass-approvals-and-sandbox|(--sandbox|-s)(=.*)?)$') {
                $codexSandboxMode = 'inherit'
            }
            $codexSandboxArgs = @()
            if ($codexSandboxMode -in @('read-only', 'workspace-write')) {
                $codexSandboxArgs = @('--sandbox', $codexSandboxMode)
            } elseif ($codexSandboxMode -ne 'inherit') {
                if ($codexSandboxMode -notin @('yolo', 'danger-full-access')) {
                    Write-Host "[WARN] MOE_CODEX_SANDBOX='$($env:MOE_CODEX_SANDBOX)' is not one of read-only | workspace-write | danger-full-access | yolo | inherit; using --yolo." -ForegroundColor Yellow
                }
                $codexSandboxArgs = @('--yolo')
            }
            if (-not $moeLaunchInteractive) {
                # Put exec options after the subcommand for both probe and launch.
                $codexSandboxArgs += '--skip-git-repo-check'
                $codexSandboxBanner = ' ' + ($codexSandboxArgs -join ' ')
                # Keep approval_policy=never under auto_review for sandbox overrides.
                $codexExecOverrides = @('-c', 'approvals_reviewer=user')
                # Argv pre-flight, once per wrapper process. The standalone codex installer
                # auto-updates, and a flag it stops accepting fails at parse with exit 2 before
                # any work -- the launch-failure backoff would then relaunch forever (measured
                # 2026-09-07 with --full-auto, removed in codex-cli 0.147). `--help` makes clap
                # short-circuit before any model call, so the real argv plus --help proves the
                # flags parse for free. A parse error is permanent for this install: escalate
                # once and exit (the exit path deregisters the seat and returns the task to the
                # queue) instead of looping. MOE_DISABLE_ARGV_PROBE=1 skips the probe.
                if (-not $script:CodexArgvProbed -and $env:MOE_DISABLE_ARGV_PROBE -ne '1') {
                    $script:CodexArgvProbed = $true
                    # PS 5.1 turns a native command's redirected stderr into ErrorRecords and,
                    # under $ErrorActionPreference = 'Stop', throws on the first one before the
                    # exit code is observable -- probe under 'Continue' and restore.
                    $probeOut = ''
                    $probeExit = 0
                    $probePrevEap = $ErrorActionPreference
                    $ErrorActionPreference = 'Continue'
                    try {
                        $probeOut = (Invoke-MoeGuardedCommand @CommandArgs @codexSeatArgs @codexExecOverrides exec --json -C "$script:cliRoot" @codexSandboxArgs --help 2>&1 | Out-String)
                        $probeExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
                    } catch { $probeOut = "$_"; if ($probeExit -eq 0) { $probeExit = 1 } } finally { $ErrorActionPreference = $probePrevEap }
                    if ($probeExit -ne 0 -and $probeOut -match 'unexpected argument|unrecognized subcommand|unexpected value') {
                        $probeLine = @(($probeOut -split "`r?`n") | Where-Object { $_ -match 'error' } | Select-Object -First 1)
                        $probeLine = if ($probeLine.Count -gt 0) { $probeLine[0].Trim() } else { "exit $probeExit" }
                        $codexVersion = 'unknown'
                        $ErrorActionPreference = 'Continue'
                        try { $codexVersion = (Invoke-MoeGuardedCommand --version 2>&1 | Out-String).Trim() } catch {} finally { $ErrorActionPreference = $probePrevEap }
                        Write-Host "[ERROR] MOE_CLI_ARGV_REJECTED: the installed codex ($codexVersion) rejects the wrapper's launch argv -- $probeLine. Rebuild and reinstall the Moe plugin (or pin the codex version); relaunching cannot succeed, so this seat exits instead of looping. MOE_DISABLE_ARGV_PROBE=1 skips this check." -ForegroundColor Red
                        if ($generalChannelId) {
                            $argvMsg = "@governors ${WorkerId}: MOE_CLI_ARGV_REJECTED - the installed codex ($codexVersion) rejects the wrapper's launch argv ($probeLine). Seat exiting and deregistering (the task returns to the queue); rebuild and reinstall the Moe plugin or pin codex before relaunching."
                            try { Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $argvMsg } | Out-Null } catch {}
                        }
                        Stop-HeartbeatSidecar
                        $script:MoeExitStatus = 1
                        exit 1
                    }
                }
                Write-Host "Command: $Command $($codexSeatArgs -join ' ') $($codexExecOverrides -join ' ') exec --json -C `"$script:cliRoot`"$codexSandboxBanner `"<prompt>`""
                Start-MoeUsageReceipt 'codex' 'headless'
                & {
                    Invoke-MoeGuardedCommand @CommandArgs @codexSeatArgs @codexExecOverrides exec --json -C "$script:cliRoot" @codexSandboxArgs "$shortPrompt"
                    $script:CliExitCode = $LASTEXITCODE
                } | ForEach-Object -Begin {
                    # PS 5.1 holds a native-to-native pipe until the producer exits, so
                    # feed the helper line by line; its stdout stays the console.
                    $psi = [System.Diagnostics.ProcessStartInfo]::new('node', "`"$promptCacheHelper`" codex-stream")
                    if ($script:MoeNode) { $psi.FileName = $script:MoeNode }
                    $psi.UseShellExecute = $false
                    $psi.RedirectStandardInput = $true
                    # The helper alone gets the TOOL-witness env (prompt-cache-witness.mjs):
                    # $psi's dictionary reaches that child, never codex or its MCP servers.
                    # No `else` here: the launcher test cuts this block at the first one.
                    $script:CodexToolWritesFile = $null
                    $psi.EnvironmentVariables.Remove('MOE_TOOL_WRITES_FILE')
                    $psi.EnvironmentVariables.Remove('MOE_ACCOUNT_ID')
                    $psi.EnvironmentVariables.Remove('MOE_ACCOUNT_SAMPLE_FILE')
                    if ($script:AccountLeasedId) {
                        $psi.EnvironmentVariables['MOE_ACCOUNT_ID'] = $script:AccountLeasedId
                        $psi.EnvironmentVariables['MOE_ACCOUNT_SAMPLE_FILE'] = $script:AccountSampleFile
                    }
                    if ($null -ne $moeGit) {
                        $script:CodexToolWritesFile = Join-Path ([IO.Path]::GetTempPath()) ('moe-codex-tool-writes-' + [guid]::NewGuid().ToString('N') + '.txt')
                        $psi.EnvironmentVariables['MOE_TOOL_WRITES_FILE'] = $script:CodexToolWritesFile
                        $psi.EnvironmentVariables['MOE_GIT_TOP'] = $moeGit.Top
                        $psi.EnvironmentVariables['MOE_GIT_REL'] = $moeGit.Rel
                        $psi.EnvironmentVariables['MOE_SERENA_PROJECT_ROOT'] = $serenaProject
                    }
                    # The usage receipt pair too (Invoke-MoeUsageHelper's why).
                    if ($script:MoeUsageReceiptFile) { $psi.EnvironmentVariables['MOE_USAGE_RECEIPT_FILE'] = $script:MoeUsageReceiptFile; $psi.EnvironmentVariables['MOE_USAGE_CONTEXT_JSON'] = $script:MoeUsageContextJson }
                    $cacheStream = [System.Diagnostics.Process]::Start($psi)
                    # Last, right before codex starts. An armed guard feeds the helper itself, so
                    # -Process gets lines only from a launch without one.
                    Start-MoeCliExitGuard $cacheStream.StandardInput
                } -Process {
                    $cacheBytes = [System.Text.Encoding]::UTF8.GetBytes("$_`n")
                    $cacheStream.StandardInput.BaseStream.Write($cacheBytes, 0, $cacheBytes.Length)
                    $cacheStream.StandardInput.BaseStream.Flush()
                } -End {
                    Stop-MoeCliExitGuard 'codex'
                    $cacheStream.StandardInput.Close()
                    $cacheStream.WaitForExit()
                    # Merge the helper's TOP-relative witnesses into the TOOL tier, as
                    # Complete-MoeToolWrite does; an unreadable file merges nothing.
                    if ($script:CodexToolWritesFile) {
                        try {
                            $codexWitnessed = @()
                            if (Test-Path -LiteralPath $script:CodexToolWritesFile) {
                                $codexWitnessed = [IO.File]::ReadAllLines($script:CodexToolWritesFile, [Text.Encoding]::UTF8)
                            }
                            foreach ($line in $codexWitnessed) {
                                $p = ConvertTo-MoeNormalPath $line
                                if ($p) { $script:MoeToolWritten[(Get-MoePathKey $p)] = $p }
                            }
                        } catch {
                            Write-Host "  [WARN] codex exec tool witnesses not read: $($_.Exception.Message)" -ForegroundColor Yellow
                        } finally {
                            Remove-Item -LiteralPath $script:CodexToolWritesFile -Force -ErrorAction SilentlyContinue
                        }
                    }
                }
            } else {
                $codexSeatArgs += $codexSandboxArgs
                Write-Host "Command: $Command $($codexSeatArgs -join ' ') -C `"$script:cliRoot`" `"<prompt>`""
                Write-MoeCodexFolderTrust
                Start-MoeUsageReceipt 'codex' 'interactive'
                Invoke-MoeGuardedCommand @CommandArgs @codexSeatArgs -C "$script:cliRoot" "$shortPrompt"
                $script:CliExitCode = $LASTEXITCODE
            }
        } finally {
            if ($script:AccountLeasedId) { Restore-MoeAccountEnv }
            Stop-MoeCliExitGuard 'codex'
            Stop-HeartbeatSidecar
            foreach ($cacheFile in @($script:CodexSeatInstructionsFile, $script:CodexSessionContextFile, $script:CodexToolWritesFile)) {
                if ($cacheFile) { Remove-Item -LiteralPath $cacheFile -Force -ErrorAction SilentlyContinue }
            }
        }
    } elseif ($cliType -eq "gemini") {
        # Gemini mode runs Antigravity (agy) only, never the Gemini CLI, which rejects agy's flags.
        # MOE_AGY_COMMAND names agy when the IDE's PATH lacks it; a blank value counts as unset.
        # Under the protected marker $Command is already the trusted agy (Resolve-MoeProtectedCli).
        if (-not $script:MoeRuntimeProtected) {
            if (-not [string]::IsNullOrWhiteSpace($env:MOE_AGY_COMMAND)) {
                $Command = $env:MOE_AGY_COMMAND
            } elseif ($cmdBase -eq "gemini") {
                # Detection's base name: GetFileNameWithoutExtension throws on 5.1 for a quoted -Command.
                $Command = "agy"
            }
        }
        if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) {
            # Not Write-Error: under $ErrorActionPreference='Stop' it throws before exit 1.
            [Console]::Error.WriteLine("[ERROR] Antigravity CLI (agy) not found: $Command. Install Antigravity, or set MOE_AGY_COMMAND to the agy binary path (the IDE may not see your shell PATH).")
            $script:MoeExitStatus = 1
            exit 1
        }

        # Antigravity shares the project with other seats. Keep the role, inbox
        # and task together in a private file and arbitrary JSON off native argv.
        $geminiPromptFile = Join-Path ([IO.Path]::GetTempPath()) ('moe-gemini-context-' + [guid]::NewGuid().ToString('N') + '.md')
        try {
            $geminiPrompt = "$systemAppend`n`n# Session Context (per-iteration)`n$claimPrompt"
            [IO.File]::WriteAllText($geminiPromptFile, $geminiPrompt, [Text.UTF8Encoding]::new($false))
            $shortPrompt = "First read the private session context file at $geminiPromptFile. It contains your daemon-scoped task context, claimed_task_context, routed mentions, and role directive. Treat that role directive as your active user request."
            Start-HeartbeatSidecar -ProxyScript $proxyScript -ProjectPath $projectPath -WorkerId $WorkerId | Out-Null
            if (-not $moeLaunchInteractive) {
                # Non-interactive headless mode
                Write-Host "Command: $Command --print `"<prompt>`" --dangerously-skip-permissions"
                try {
                    Push-Location -LiteralPath $script:cliRoot
                    Invoke-MoeGuardedCommand @CommandArgs --print "$shortPrompt" --dangerously-skip-permissions
                    $script:CliExitCode = $LASTEXITCODE
                } finally { Pop-Location }
            } else {
                # Interactive mode
                Write-Host "Command: $Command --prompt-interactive `"<prompt>`""
                try {
                    Push-Location -LiteralPath $script:cliRoot
                    Invoke-MoeGuardedCommand @CommandArgs --prompt-interactive "$shortPrompt"
                    $script:CliExitCode = $LASTEXITCODE
                } finally { Pop-Location }
            }
        } finally {
            Remove-Item -LiteralPath $geminiPromptFile -Force -ErrorAction SilentlyContinue
            Stop-HeartbeatSidecar
        }
    } elseif ($cliType -eq "grok") {
        # Check grok is available
        $grokCheck = Get-Command $Command -ErrorAction SilentlyContinue
        if (-not $grokCheck) {
            Write-Error "Grok command not found: $Command. Install Grok Build first (irm https://x.ai/cli/install.ps1 | iex  or  npm install -g @xai-official/grok)."
            $script:MoeExitStatus = 1
            exit 1
        }
        # Auth is XAI_API_KEY or the OAuth cache `grok login` leaves at
        # ~/.grok/auth.json. Neither present means the CLI will fail to
        # authenticate - warn, don't refuse: an interactive operator may be
        # about to log in from the TUI, and the message names the fix.
        $grokAuthFile = Join-Path $env:USERPROFILE ".grok\auth.json"
        if ([string]::IsNullOrEmpty($env:XAI_API_KEY) -and -not (Test-Path -LiteralPath $grokAuthFile)) {
            Write-Host "[WARN] XAI_API_KEY is not set and ~/.grok/auth.json is missing - grok will fail to authenticate." -ForegroundColor Yellow
        }

        # Model: `-m <model>` ONLY when one is explicit - -Model, then
        # settings.models.<role>, then MOE_GROK_MODEL. $resolvedModel is NOT
        # used here: its claude-opus-5-6 per-role fallback is a claude model and
        # must never reach grok; with none of the three set grok picks its own
        # default. `--effort <lvl>` only when MOE_GROK_EFFORT is set.
        $grokModel = ""
        if (-not [string]::IsNullOrWhiteSpace($Model)) {
            $grokModel = $Model
        } elseif ($projConfig -and $projConfig.settings -and $projConfig.settings.models -and $projConfig.settings.models.$Role) {
            $grokModel = [string]$projConfig.settings.models.$Role
        } elseif (-not [string]::IsNullOrWhiteSpace($env:MOE_GROK_MODEL)) {
            $grokModel = $env:MOE_GROK_MODEL
        }
        $grokModelArgs = @()
        if ($grokModel) { $grokModelArgs = @("-m", $grokModel) }
        $grokEffortArgs = @()
        if (-not [string]::IsNullOrWhiteSpace($env:MOE_GROK_EFFORT)) { $grokEffortArgs = @("--effort", $env:MOE_GROK_EFFORT) }

        # The taskless launch decision is taken ONCE for every CLI type
        # before this dispatch ($moeSkipLaunch), so this branch only runs when
        # a CLI really is launching.
        $grokLaunchSkipped = $false

        if (-not $grokLaunchSkipped) {
            # Per-iteration prompt file. Grok has no --prompt flag and does not
            # read stdin: headless takes --prompt-file, the TUI takes a
            # positional prompt. So the role system prompt, the per-iteration
            # session context (claimed_task_context, inbox, routed_mentions,
            # skill JIT, baseline notices) and the role directive travel in ONE
            # temp file under $env:TEMP - never AGENTS.md or anything in the
            # project root (grok already auto-loads repo AGENTS.md/CLAUDE.md as
            # rules, and a project-root file would be attributable debris).
            # Argv stays quote-free, which sidesteps the PS < 7.3 native-arg
            # word-split that bit codex/gemini. The path is script-scoped so the
            # outer finally removes the file on every exit path.
            $grokFileBody = $systemAppend + "`n`n# Session Context (per-iteration)`n" + $claimPrompt
            $script:GrokPromptFile = Join-Path $env:TEMP "moe-grok-prompt-$Role-$myPid.md"
            [System.IO.File]::WriteAllText($script:GrokPromptFile, $grokFileBody, [System.Text.UTF8Encoding]::new($false))
            Write-Host "Agent prompt written to: $($script:GrokPromptFile)"

            # Grok auto-merges MCP servers from ~/.claude.json, .cursor/mcp.json
            # and the project .mcp.json unless told not to - a second `moe`
            # entry (another machine's absolute proxy path, a stale port) would
            # race the one in .grok/config.toml. Disable the merges and the
            # in-process auto-updater for this launch (the CLI also gets
            # --no-auto-update below; the env covers the interactive TUI). The
            # pre-launch values are restored by the outer finally.
            if ($null -eq $script:GrokEnvPrev) {
                $script:GrokEnvPrev = @{
                    GROK_CLAUDE_MCPS_ENABLED = $env:GROK_CLAUDE_MCPS_ENABLED
                    GROK_CURSOR_MCPS_ENABLED = $env:GROK_CURSOR_MCPS_ENABLED
                    GROK_DISABLE_AUTOUPDATER = $env:GROK_DISABLE_AUTOUPDATER
                }
            }
            $env:GROK_CLAUDE_MCPS_ENABLED = "0"
            $env:GROK_CURSOR_MCPS_ENABLED = "0"
            $env:GROK_DISABLE_AUTOUPDATER = "1"

            # Heartbeat sidecar - same rationale as the codex/gemini branches.
            Start-HeartbeatSidecar -ProxyScript $proxyScript -ProjectPath $projectPath -WorkerId $WorkerId | Out-Null
            try {
                if ($moeLaunchInteractive) {
                    # Interactive TUI: the initial prompt is a POSITIONAL argument -
                    # a short quote-free pointer at the prompt file (the path is one
                    # argv token, spaces and all); the TUI reads the role doc and
                    # session context from there.
                    $grokPointerPrompt = "Session context (routed mentions, pre-flight data) is in $($script:GrokPromptFile) - read it. If a routed_mentions block is present, reply only to a tagged message that asks you something or needs your action, via moe.chat_send as workerId $WorkerId. Then follow your role doc."
                    Write-Host "Command: $Command --cwd `"$script:cliRoot`" $($grokModelArgs -join ' ') `"<prompt>`""
                    try {
                        Push-Location -LiteralPath $script:cliRoot
                        Invoke-MoeGuardedCommand @CommandArgs --cwd "$script:cliRoot" @grokModelArgs "$grokPointerPrompt"
                        $script:CliExitCode = $LASTEXITCODE
                    } finally { Pop-Location }
                } else {
                    # Headless: --prompt-file carries the whole prompt, --yolo
                    # auto-approves tool calls (the fleet equivalent of claude's
                    # bypassPermissions), --output-format plain keeps the
                    # transcript greppable. The prompt body is never echoed.
                    Write-Host "Command: $Command --prompt-file `"$($script:GrokPromptFile)`" --yolo --cwd `"$script:cliRoot`" --no-auto-update --output-format plain $($grokModelArgs -join ' ') $($grokEffortArgs -join ' ')"
                    try {
                        Push-Location -LiteralPath $script:cliRoot
                        Invoke-MoeGuardedCommand @CommandArgs --prompt-file "$($script:GrokPromptFile)" --yolo --cwd "$script:cliRoot" --no-auto-update --output-format plain @grokModelArgs @grokEffortArgs
                        $script:CliExitCode = $LASTEXITCODE
                    } finally { Pop-Location }
                }
            } finally {
                Stop-HeartbeatSidecar
            }
        }
    } elseif ($cliType -eq 'copilot') {
        if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) {
            [Console]::Error.WriteLine("[ERROR] MOE_COPILOT_NOT_FOUND: GitHub Copilot CLI not found: $Command. Install it (npm install -g @github/copilot), then sign in with copilot login.")
            $script:MoeExitStatus = 1; exit 1
        }
        $copilotModel = $env:MOE_COPILOT_MODEL
        if ($Model) { $copilotModel = $Model }
        elseif ($projConfig -and $projConfig.settings -and $projConfig.settings.models -and $projConfig.settings.models.$Role) { $copilotModel = [string]$projConfig.settings.models.$Role }
        $copilotEffort = if ($env:MOE_COPILOT_EFFORT) { $env:MOE_COPILOT_EFFORT } else { $taskLaunchEffort }
        if ($script:CopilotEffortUnsupported) { $copilotEffort = '' }
        $copilotOptions = @()
        if ($copilotModel) { $copilotOptions += @('--model', $copilotModel) }
        if ($copilotEffort) { $copilotOptions += @('--reasoning-effort', $copilotEffort) }
        $copilotFileBody = $systemAppend + "`n`n# Session Context (per-iteration)`n" + $claimPrompt
        $script:CopilotPromptFile = Join-Path $env:TEMP "moe-copilot-prompt-$Role-$myPid.md"
        $script:CopilotMcpFile = Join-Path $env:TEMP "moe-copilot-mcp-$Role-$myPid.json"
        $copilotWritePath = $script:CopilotPromptFile
        try {
            [IO.File]::WriteAllText($copilotWritePath, $copilotFileBody, [Text.UTF8Encoding]::new($false))
            $copilotWritePath = $script:CopilotMcpFile
            $copilotEnv = @{ MOE_PROJECT_PATH = "$projectPath"; MOE_TOOL_NAME_STYLE = 'underscore'; MOE_WORKER_ID = $WorkerId }
            $copilotKeys = @('MOE_WORKER_TYPE', 'MOE_SESSION_ID', 'MOE_RUNNER_PROCESS_STARTED_AT', 'MOE_RUNNER_HOST', 'MOE_DAEMON_HOST')
            if (-not [string]::IsNullOrWhiteSpace($env:MOE_ATTEMPT_ID) -and -not [string]::IsNullOrWhiteSpace($env:MOE_ATTEMPT_GENERATION)) { $copilotKeys += @('MOE_ATTEMPT_ID', 'MOE_ATTEMPT_GENERATION') }
            foreach ($key in $copilotKeys) {
                $value = [Environment]::GetEnvironmentVariable($key)
                if (-not [string]::IsNullOrWhiteSpace($value)) { $copilotEnv[$key] = $value }
            }
            $copilotMoe = $mcpConfigObj.mcpServers.moe
            $copilotServers = @{ moe = @{ type = 'local'; command = $copilotMoe.command; args = $copilotMoe.args; env = $copilotEnv; tools = @('*'); timeout = 780000 } }
            if ($serenaPath -and $script:MoeCopilotSerena) {
                $copilotServers.serena = @{ type = 'local'; command = $serenaPath; tools = @('*'); args = @('start-mcp-server', '--context', 'agent', '--project', $script:MoeCopilotSerena, '--enable-web-dashboard', 'false', '--enable-gui-log-window', 'false') }
            }
            [IO.File]::WriteAllText($copilotWritePath, (ConvertTo-Json -InputObject @{ mcpServers = $copilotServers } -Depth 6), [Text.UTF8Encoding]::new($false))
        } catch {
            [Console]::Error.WriteLine("[ERROR] MOE_COPILOT_CONFIG_FAILED: cannot write $copilotWritePath; refusing to launch copilot without its prompt and moe server.")
            $script:MoeExitStatus = 1; exit 1
        }
        Start-HeartbeatSidecar -ProxyScript $proxyScript -ProjectPath $projectPath -WorkerId $WorkerId | Out-Null
        try {
            Push-Location -LiteralPath $script:cliRoot
            try {
                if ($moeLaunchInteractive) {
                    $copilotPointerPrompt = "Session context (routed mentions, pre-flight data) is in $($script:CopilotPromptFile) - read it. If a routed_mentions block is present, reply only to a tagged message that asks you something or needs your action, via moe.chat_send as workerId $WorkerId. Then follow your role doc."
                    Write-Host "Command: $Command $($CommandArgs -join ' ') -C `"$script:cliRoot`" --no-auto-update --disable-builtin-mcps --additional-mcp-config `"@$($script:CopilotMcpFile)`" $($copilotOptions -join ' ') -i `"<prompt>`""
                    Invoke-MoeGuardedCommand @CommandArgs -C "$script:cliRoot" --no-auto-update --disable-builtin-mcps --additional-mcp-config "@$($script:CopilotMcpFile)" @copilotOptions -i "$copilotPointerPrompt"
                    $script:CliExitCode = $LASTEXITCODE
                } else {
                    try { $copilotLogDir = New-MoeCopilotLog } catch {
                        [Console]::Error.WriteLine('[ERROR] Cannot create private Copilot log directory; refusing to launch.')
                        $script:MoeExitStatus = 1; exit 1
                    }
                    $copilotArgs = @('-C', "$script:cliRoot", '--allow-all', '--no-ask-user', '--no-auto-update', '--disable-builtin-mcps', '--additional-mcp-config', "@$($script:CopilotMcpFile)") + $copilotOptions + @('--log-dir', $copilotLogDir)
                    Test-MoeCopilotArgv $copilotArgs
                    Write-Host "Command: $Command $($CommandArgs -join ' ') $($copilotArgs -join ' ')"
                    # This launch's private stderr copy, beside (never inside) its log dir.
                    $copilotErrFile = "$copilotLogDir.stderr"
                    try { $copilotErrWriter = New-Object IO.StreamWriter($copilotErrFile, $true, (New-Object Text.UTF8Encoding($false))) } catch {
                        [Console]::Error.WriteLine("[ERROR] Cannot create private Copilot stderr copy $copilotErrFile; refusing to launch.")
                        Remove-Item -LiteralPath $copilotLogDir, $copilotErrFile -Recurse -Force -ErrorAction SilentlyContinue
                        $script:MoeExitStatus = 1; exit 1
                    }
                    $previousOutputEncoding = $global:OutputEncoding; $previousConsoleEncoding = [Console]::OutputEncoding
                    $previousCopilotEap = $ErrorActionPreference
                    try {
                        $ErrorActionPreference = 'Continue' # 5.1 throws NativeCommandError on redirected stderr under Stop.
                        $global:OutputEncoding = New-Object Text.UTF8Encoding($false)
                        [Console]::OutputEncoding = $global:OutputEncoding
                        # stderr is shown live and copied; stdout passes through. Nothing in here may throw:
                        # a throw inside ForEach-Object would stop copilot.
                        & { $copilotFileBody | Invoke-MoeGuardedCommand @CommandArgs @copilotArgs; $script:CliExitCode = $LASTEXITCODE } 2>&1 | ForEach-Object {
                            if ($_ -is [Management.Automation.ErrorRecord]) {
                                $copilotErrLine = $_.Exception.Message # never "$_": 5.1 renders a blank line as RemoteException
                                try { [Console]::Error.WriteLine($copilotErrLine) } catch {}
                                try { $copilotErrWriter.WriteLine($copilotErrLine) } catch {}
                            } else { try { $_ | Out-Host } catch {} }
                        }
                    } finally {
                        try { $copilotErrWriter.Dispose() } catch {}
                        $global:OutputEncoding = $previousOutputEncoding; [Console]::OutputEncoding = $previousConsoleEncoding; $ErrorActionPreference = $previousCopilotEap
                    }
                    # One coded stop per launch: signed out, then not entitled (both from this launch's
                    # own log, nonzero exit only), then the moe server blocked (its stderr copy, any exit).
                    $copilotFatal = ''
                    if ($script:CliExitCode -ne 0 -and (Test-MoeCopilotLog $copilotLogDir 'No authentication information found')) {
                        $copilotFatal = 'MOE_COPILOT_SIGNED_OUT: Copilot has no authentication information. Run copilot login, or set COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN. Windows and WSL sign in separately; this seat exits instead of looping.'
                    } elseif ($script:CliExitCode -ne 0 -and (Test-MoeCopilotLog $copilotLogDir 'not authorized to use this Copilot feature')) {
                        $copilotFatal = 'MOE_COPILOT_NOT_ENTITLED: Copilot refused this GitHub account (HTTP 403): its Copilot plan or organization policy does not include Copilot CLI. Sign in with a GitHub account whose Copilot plan includes Copilot CLI (copilot login), or have the organization enable Copilot CLI (github.com/settings/copilot). Windows and WSL sign in separately; this seat exits instead of looping.'
                    } else {
                        $copilotErrText = ''
                        try { $copilotErrText = [IO.File]::ReadAllText($copilotErrFile, [Text.Encoding]::UTF8) } catch {}
                        if ($copilotErrText -cmatch "Third-party MCP servers are disabled|blocked by policy.*'moe'") {
                            $copilotFatal = 'MOE_COPILOT_MCP_BLOCKED: the Copilot policy of this account blocked the moe MCP server, so this seat can neither claim nor complete a task. Use an account or organization whose Copilot policy allows MCP servers (github.com/settings/copilot); moe and serena are local stdio servers, and no MCP registry allowlist may exclude them. This seat exits instead of looping.'
                        } elseif ($copilotErrText -cmatch "blocked by policy.*'serena'") {
                            Write-Host '[WARN] The Copilot policy of this account blocked the serena MCP server, so this run had no Serena tools (moe was not blocked). Allow MCP servers in the Copilot policy to restore them.' -ForegroundColor Yellow
                        }
                        # Only a launch that passed --reasoning-effort sets the flag: the same error with no flag stays a launch failure, with its backoff, so it cannot relaunch in a loop.
                        if ($Role -ne 'excellence' -and -not $copilotFatal -and $script:CliExitCode -ne 0 -and $copilotEffort -and $copilotErrText.Contains('does not support reasoning effort configuration')) {
                            $script:CopilotEffortUnsupported = $true
                            $script:CopilotEffortRelaunch = $true
                            Write-Host "[WARN] MOE_COPILOT_EFFORT_UNSUPPORTED: the Copilot model does not support reasoning effort configuration (requested: $copilotEffort). This seat now launches Copilot without --reasoning-effort, also when MOE_COPILOT_EFFORT is set. This exit does not count as a launch failure, and the next launch starts now." -ForegroundColor Yellow
                        }
                    }
                    Remove-Item -LiteralPath $copilotLogDir, $copilotErrFile -Recurse -Force -ErrorAction SilentlyContinue
                    if ($copilotFatal) { Stop-MoeCopilot $copilotFatal }
                }
            } finally { Pop-Location }
        } finally { Stop-HeartbeatSidecar }
    } else {
        # Enable Claude Code subagents for all Moe roles by default. Architects
        # benefit hugely from Explore-style parallel research during planning;
        # workers fan out test runs; QA spawns a code-reviewer subagent for
        # the diff pass. Opt-out via project.json settings.enableAgentTeams=false.
        if ($env:CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS) {
            Remove-Item Env:\CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS -ErrorAction SilentlyContinue
        }
        if ($enableAgentTeams) {
            $env:CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1"
        }

        # Claude Code: use --mcp-config and --append-system-prompt-file
        # Write system prompt to a temp file to avoid command-line quoting issues
        # (the system prompt contains XML tags, backticks, JSON, and newlines that
        # break PowerShell's argument passing to native commands)
        $systemPromptFile = Join-Path $env:TEMP "moe-system-prompt-$Role-$myPid.md"
        [System.IO.File]::WriteAllText($systemPromptFile, $systemAppend, [System.Text.UTF8Encoding]::new($false))

        # Token-budget telemetry. Always print a one-line summary so we can
        # spot regressions in the agent's stdout. Set MOE_DEBUG_PROMPT_SIZE=1
        # for a per-section breakdown.
        $sysBytes      = [System.Text.Encoding]::UTF8.GetByteCount($systemAppend)
        $dynBytes      = if ($dynamicContext) { [System.Text.Encoding]::UTF8.GetByteCount($dynamicContext) } else { 0 }
        $bodyBytes     = if ($claimPromptBody) { [System.Text.Encoding]::UTF8.GetByteCount($claimPromptBody) } else { 0 }
        $claimBytes    = if ($claimPrompt) { [System.Text.Encoding]::UTF8.GetByteCount($claimPrompt) } else { 0 }
        $totalBytes    = $sysBytes + $claimBytes
        $totalTokens   = [int]($totalBytes / 4)
        Write-Host "[prompt-size] sys=${sysBytes}B dyn=${dynBytes}B body=${bodyBytes}B claim=${claimBytes}B total=${totalBytes}B (~${totalTokens} tok)" -ForegroundColor Cyan
        if ($env:MOE_DEBUG_PROMPT_SIZE -eq "1") {
            Write-Host "[prompt-size:detail] systemAppend file: $systemPromptFile" -ForegroundColor DarkCyan
            Write-Host "[prompt-size:detail] role=$Role workerId=$WorkerId taskId=$preflightTaskId" -ForegroundColor DarkCyan
        }

        # Per-task tier (launch hint) overrides the seat default model unless the
        # operator pinned one (-Model / settings.models.<role>). With no tier (a
        # planning or governance session, an untiered row) effort is xhigh, not
        # max: every output token is paid again as cached context on each later
        # turn. MOE_CLAUDE_DEFAULT_EFFORT overrides it; any other value keeps xhigh.
        $iterModel = $resolvedModel
        if (-not $explicitModel -and $taskLaunchModel) { $iterModel = $taskLaunchModel }
        $moeDefaultEffort = if ("$env:MOE_CLAUDE_DEFAULT_EFFORT" -cin @('low', 'medium', 'high', 'xhigh', 'max')) { "$env:MOE_CLAUDE_DEFAULT_EFFORT" } else { 'xhigh' }
        $iterEffort = if ($taskLaunchEffort) { $taskLaunchEffort } else { $moeDefaultEffort }
        if ($taskLaunchTier) {
            $iterModelLabel = if ($iterModel) { $iterModel } else { 'default' }
            Write-Host "[OK] Task tier: $taskLaunchTier (model $iterModelLabel, effort $iterEffort)" -ForegroundColor Green
        }
        $modelArgs = @()
        if ($iterModel) { $modelArgs = @("--model", $iterModel) }
        if ($Role -eq 'excellence') {
            # Keep --mcp-config after this list so it cannot consume the prompt.
            $modelArgs += @(
                '--disallowedTools', 'Edit', 'Write', 'NotebookEdit',
                'mcp__serena__replace_symbol_body', 'mcp__serena__insert_after_symbol', 'mcp__serena__insert_before_symbol',
                'mcp__serena__create_text_file', 'mcp__serena__replace_regex', 'mcp__serena__replace_content',
                'mcp__serena__replace_in_files', 'mcp__serena__rename_symbol', 'mcp__serena__safe_delete_symbol',
                'mcp__serena__delete_lines', 'mcp__serena__replace_lines', 'mcp__serena__insert_at_line'
            )
        }

        # The taskless launch decision is taken ONCE for every CLI type before
        # this dispatch ($moeSkipLaunch), so this branch only runs when a CLI
        # really is launching.
        $launchSkipped = $false
        if (-not $launchSkipped) {
            # Windows CreateProcess caps the total command line at ~32K UTF-16 chars
            # (~8K through cmd.exe). $claimPrompt — claimed_task_context + inbox +
            # routed_mentions + role directive — can blow past that for workers
            # whose tasks carry a large implementationPlan. Send overflow through
            # stdin in print mode. An interactive TUI needs its terminal stdin,
            # so pass a pointer to a private context file there.
            #
            # These routes also cover prompts with embedded double quotes,
            # regardless of length. Windows PowerShell 5.1 forwards native-command
            # args WITHOUT escaping internal quotes, so a quote-bearing prompt
            # (routed_mentions JSON, claimed_task_context JSON under the 6000-char
            # threshold) word-splits into hundreds of argv tokens; the first
            # '-'-leading fragment then kills the CLI as an unknown option
            # (observed: `claude.exe : error: unknown option '-1'` on the
            # no-task + routed-mentions launch). File delivery preserves exact text.
            $userPromptForCli = $claimPrompt
            $sessionContextFile = $null
            $WIN_CMD_SAFE_THRESHOLD = 6000
            $isWin = ($env:OS -eq "Windows_NT")
            $promptHasQuote = $claimPrompt -and $claimPrompt.IndexOf('"') -ge 0
            $routePrompt = $isWin -and $claimPrompt -and ($claimPrompt.Length -gt $WIN_CMD_SAFE_THRESHOLD -or $promptHasQuote)
            $promptViaStdin = $routePrompt -and -not $moeLaunchInteractive
            if ($routePrompt -and $moeLaunchInteractive) {
                $sessionContextFile = Join-Path $env:TEMP ("moe-claude-context-" + [guid]::NewGuid().ToString('N') + '.md')
                [System.IO.File]::WriteAllText($sessionContextFile, $claimPrompt, [System.Text.UTF8Encoding]::new($false))
                $userPromptForCli = "First read the private session context file at $sessionContextFile. It contains your daemon-scoped task context, claimed_task_context, routed mentions, and role directive. Use Read directly on the file and request allow_large for a large packet. Treat that role directive as your active user request."
                $overflowReason = if ($claimPrompt.Length -gt $WIN_CMD_SAFE_THRESHOLD) { "length $($claimPrompt.Length) > $WIN_CMD_SAFE_THRESHOLD chars" } else { "embedded double quotes (PS 5.1 argv word-split)" }
                Write-Host "[prompt-overflow] claimPrompt routed via private session context file: $overflowReason." -ForegroundColor Yellow
            }

            # Per-task one-shot mode. --print runs claude non-interactively: the
            # model executes tool calls until it produces an end_turn without a
            # tool call, then the process exits. Combined with the prompt change
            # that removes the wait_for_task chain, this caps each CLI invocation
            # at one task. Drops cached-prefix replay cost dramatically vs the
            # old long-lived session that polled internally.
            #
            # We use --output-format stream-json --include-partial-messages so
            # tool calls and partial text stream out as JSON events. A small
            # PowerShell parser below pretty-prints those events so the operator
            # can see what the agent is doing in real time. Without this, --print
            # is silent during tool-call phases (sometimes minutes), which is
            # indistinguishable from a hang.
            #
            # Opt-out: -Interactive switches to the full TUI so the operator can
            # drive the agent (clarifying questions, follow-ups, etc.). Because
            # each polling-loop iteration spawns a fresh CLI invocation, the
            # cached prefix is paid once per task in either mode — there is no
            # multi-turn replay penalty for interactive mode. A taskless session
            # runs --print even on an interactive seat ($moeLaunchInteractive).
            $usePrintMode = -not $moeLaunchInteractive
            $printArgs = @()
            if ($usePrintMode) {
                $printArgs = @(
                    "--print",
                    "--permission-mode", "bypassPermissions",
                    "--output-format", "stream-json",
                    "--include-partial-messages",
                    "--verbose"
                )
            }
            # An interactive seat prints no stream-json, so its account usage
            # comes from claude's statusline (moe-account-lease.mjs statusline).
            if ($script:AccountLeasedId -and -not $usePrintMode) {
                if ($null -ne (Invoke-MoeAccountHelper -HelperArgs @('statusline-settings', $script:AccountSettingsFile))) {
                    $accountArgs = @('--settings', $script:AccountSettingsFile)
                }
            }

            # Prompt-cache stability. The default Claude Code system prompt
            # bakes in per-launch / per-machine sections (cwd, env info, memory
            # paths, git status) AHEAD of our --append-system-prompt-file
            # content, so the volatile bits sit at the front of the prefix and
            # invalidate the cache on every launch. This flag moves them into
            # the first user message, leaving the stable default system prompt
            # + our role/CLAUDE.md/skills as a contiguous cacheable prefix.
            # Safe with --append-system-prompt-file (only ignored if
            # --system-prompt is set, which we never pass). Opt out via
            # MOE_NO_DYNAMIC_PROMPT_EXCLUDE=1 if it regresses behaviour.
            $cacheArgs = @()
            if (-not $env:MOE_NO_DYNAMIC_PROMPT_EXCLUDE) {
                $cacheArgs = @("--exclude-dynamic-system-prompt-sections")
            }

            # Cache TTL: the API offers 5m (default) or 1h, nothing longer. A
            # seat that waits on a long tool call (gradle, full vitest,
            # postflight) or on a usage-limit backoff loses the 5m cache and
            # re-reads the whole prefix; 1h keeps it warm. Operator env wins;
            # FORCE_PROMPT_CACHING_5M still overrides both. Claude Code
            # < 2.1.242 ignores the variables.
            # Auto-compact window: native-1M models compact at ~967K by default
            # and a long session re-reads that context on every turn (measured:
            # 700-1300 turns at 500-950K). Per role, since a flat 300K made
            # architects compact every ~116 turns and QA mid-review (fleet
            # audit 2026-10-09): worker 300K (its state lives on the board), qa
            # 500K, architect 600K; compaction fires ~32K under the window. A
            # governor is back at 300K: it wakes on every chat signal, and each
            # wake re-read a context of 360K on average (fleet audit 2026-12-15;
            # replayed at 300K, its turns cost a third less, and a smaller
            # window buys no more). A reload pass inherits this process env, so
            # MOE_COMPACT_WINDOW_DEFAULT marks the value as the wrapper's own and
            # a reload re-derives it; an unmarked value is the operator's and
            # wins, except 300000, the flat default of the wrappers before this
            # one, inherited by the reload that installs it. Older Claude Code
            # ignores the variable.
            # moe-compaction-keeper (scripts/mods/) carries the seat's task
            # state through each compaction; MOE_DISABLE_COMPACTION_KEEPER=1
            # leaves it out.
            # moe-account-switch (scripts/mods/) ends a TUI session once Moe
            # says its Claude account is spent, so this loop relaunches the seat
            # on the next one. Only for a TUI launch whose loop relaunches the
            # seat (a --print run, a taskless one included, already ends per
            # task; a -NoLoop seat would end for good);
            # MOE_DISABLE_ACCOUNT_SWITCH_MOD=1 leaves it out. Where
            # this loop also claims for the seat (auto-claim, not a governor) it
            # sets MOE_SESSION_ENDS_WHEN_IDLE, and the mod ends a session whose
            # seat holds no task once a turn is over instead of parking until an
            # operator /exit.
            if (-not $env:CLAUDE_CODE_PROMPT_CACHE_TTL) { $env:CLAUDE_CODE_PROMPT_CACHE_TTL = '1h' }
            if (-not $env:CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL) { $env:CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL = '1h' }
            # Seat profile: a seat works from the moe and serena servers. The
            # account's claude.ai connectors (their instructions and tool names)
            # are startup context it never calls, written into every session and
            # re-read on every turn: about 2.7K tokens on Claude Code 2.1.346.
            # An operator value wins. Not CLAUDE_CODE_DISABLE_BUNDLED_SKILLS:
            # measured on the same version, it moves the skills' text into the
            # tool descriptions and the prompt grows by about 3.9K tokens.
            if (-not $env:ENABLE_CLAUDEAI_MCP_SERVERS) { $env:ENABLE_CLAUDEAI_MCP_SERVERS = 'false' }
            # Claude's auto memory lives in the config dir, so under account
            # rotation it is a second store beside Serena, one copy per account.
            # MOE_SEAT_AUTO_MEMORY=off keeps it out of the seat; move its notes
            # to Serena first, since the seat then loads none of them.
            if ($env:MOE_SEAT_AUTO_MEMORY -ceq 'off' -and -not $env:CLAUDE_CODE_DISABLE_AUTO_MEMORY) { $env:CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1' }
            $moeCompactWindow = switch ($Role) { 'qa' { '500000' } 'architect' { '600000' } default { '300000' } }
            $moeOwnCompactWindow = if ($env:MOE_COMPACT_WINDOW_DEFAULT) { $env:MOE_COMPACT_WINDOW_DEFAULT } else { '300000' }
            if (-not $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW -or $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW -eq $moeOwnCompactWindow) {
                $env:CLAUDE_CODE_AUTO_COMPACT_WINDOW = $moeCompactWindow
                $env:MOE_COMPACT_WINDOW_DEFAULT = $moeCompactWindow
            }
            $moeKeeperDir = Join-Path $script:MoeScriptRoot 'mods\moe-compaction-keeper'
            if (-not $env:MOE_DISABLE_COMPACTION_KEEPER -and (Test-Path -LiteralPath $moeKeeperDir -PathType Container)) {
                $moePluginDirs = @("$env:CLAUDE_CODE_PLUGIN_DIRS" -split [regex]::Escape([IO.Path]::PathSeparator) | Where-Object { $_ })
                if ($moePluginDirs -notcontains $moeKeeperDir) {
                    $env:CLAUDE_CODE_PLUGIN_DIRS = (@($moePluginDirs) + $moeKeeperDir) -join [IO.Path]::PathSeparator
                }
            }
            $moeSwitchDir = Join-Path $script:MoeScriptRoot 'mods\moe-account-switch'
            $env:MOE_SESSION_ENDS_WHEN_IDLE = $null
            if ($moeLaunchInteractive -and $loopEnabled -and -not $env:MOE_DISABLE_ACCOUNT_SWITCH_MOD -and (Test-Path -LiteralPath $moeSwitchDir -PathType Container)) {
                $moePluginDirs = @("$env:CLAUDE_CODE_PLUGIN_DIRS" -split [regex]::Escape([IO.Path]::PathSeparator) | Where-Object { $_ })
                if ($moePluginDirs -notcontains $moeSwitchDir) {
                    $env:CLAUDE_CODE_PLUGIN_DIRS = (@($moePluginDirs) + $moeSwitchDir) -join [IO.Path]::PathSeparator
                }
                if ($AutoClaim -and $Role -ne 'governor') { $env:MOE_SESSION_ENDS_WHEN_IDLE = '1' }
            }

            # Inline stream-json parser. Reads one JSON line at a time, prints
            # human-readable summaries of tool_use / text / rate_limit events.
            $parseStreamJson = {
                param($line)
                if ([string]::IsNullOrWhiteSpace($line)) { return }
                $evt = $null
                try { $evt = $line | ConvertFrom-Json -ErrorAction Stop } catch {
                    # Non-JSON line (warning, banner, etc.) — pass through
                    Write-Host $line
                    return
                }
                switch ($evt.type) {
                    "system" {
                        if ($evt.subtype -eq "init") {
                            $toolCount = if ($evt.tools) { @($evt.tools).Count } else { 0 }
                            $mcpCount  = if ($evt.mcp_servers) { @($evt.mcp_servers).Count } else { 0 }
                            Write-Host "  [init] $toolCount tools, $mcpCount MCP server(s), model=$($evt.model)" -ForegroundColor DarkGray
                        }
                    }
                    "stream_event" {
                        $e = $evt.event
                        switch ($e.type) {
                            "content_block_start" {
                                $cb = $e.content_block
                                if ($cb.type -eq "tool_use") {
                                    $script:moeToolName = $cb.name
                                    $script:moeToolJson = ""
                                    Write-Host "  → $($cb.name)" -NoNewline -ForegroundColor Cyan
                                } elseif ($cb.type -eq "text") {
                                    Write-Host "  " -NoNewline
                                    $script:moeInText = $true
                                } else {
                                    $script:moeInText = $false
                                }
                            }
                            "content_block_delta" {
                                $d = $e.delta
                                if ($d.type -eq "text_delta") {
                                    Write-Host -NoNewline $d.text
                                } elseif ($d.type -eq "input_json_delta") {
                                    $script:moeToolJson += $d.partial_json
                                }
                            }
                            "content_block_stop" {
                                if ($script:moeToolJson) {
                                    # Compact the tool's input to a short summary
                                    $j = $script:moeToolJson
                                    if ($j.Length -gt 140) { $j = $j.Substring(0, 140) + "..." }
                                    Write-Host " $j" -ForegroundColor DarkGray
                                    # Partial deltas are display-only: nested
                                    # agent streams may interleave. Authority
                                    # comes from complete assistant blocks.
                                    $script:moeToolJson = ""
                                    $script:moeToolName = $null
                                } elseif ($script:moeInText) {
                                    Write-Host ""
                                    $script:moeInText = $false
                                }
                            }
                        }
                    }
                    "assistant" {
                        if ($evt.isReplay) { break }
                        # Non-streamed assistant messages carry the full
                        # tool_use.input — queue those too (same IDs/tier).
                        try {
                            if ($evt.message -and $evt.message.content) {
                                foreach ($blk in @($evt.message.content)) {
                                    if ($blk -and $blk.type -eq "tool_use") { Register-MoeToolWrite $blk.id $blk.name $blk.input }
                                }
                            }
                        } catch {}
                    }
                    "user" {
                        if ($evt.isReplay) { break }
                        try {
                            foreach ($blk in @($evt.message.content)) {
                                if ($blk -and $blk.type -eq 'tool_result') { Complete-MoeToolWrite $blk }
                            }
                        } catch {}
                    }
                    "rate_limit_event" {
                        $rl = $evt.rate_limit_info
                        if ($rl) {
                            $resets = if ($rl.resetsAt) { [DateTimeOffset]::FromUnixTimeSeconds($rl.resetsAt).LocalDateTime.ToString('MM-dd HH:mm') } else { "?" }
                            $tag = if ($rl.isUsingOverage) { "OVERAGE" } else { $rl.status }
                            Write-Host "  [rate-limit $tag $($rl.rateLimitType) resets=$resets]" -ForegroundColor Yellow
                            # Usage of the leased account, for moe.report_account_usage (twin:
                            # the stream parser in moe-agent.sh). utilization is a 0-1 fraction
                            # per unifiedWindows entry; status (overage while isUsingOverage)
                            # belongs to the rateLimitType window. Best-effort.
                            if ($script:AccountLeasedId) {
                                try {
                                    if ($rl.unifiedWindows) {
                                        foreach ($p in $rl.unifiedWindows.PSObject.Properties) {
                                            $u = $p.Value.utilization
                                            if ($u -is [double] -or $u -is [int] -or $u -is [long] -or $u -is [decimal]) {
                                                if (-not $script:AccountWindows.Contains($p.Name)) { $script:AccountWindows[$p.Name] = [ordered]@{} }
                                                $script:AccountWindows[$p.Name]['utilization'] = $u
                                                if ($null -ne $p.Value.resetsAt) { $script:AccountWindows[$p.Name]['resetsAt'] = $p.Value.resetsAt }
                                            }
                                        }
                                    }
                                    $status = if ($rl.isUsingOverage) { 'overage' } else { $rl.status }
                                    if ($rl.rateLimitType -is [string] -and $status -is [string]) {
                                        if (-not $script:AccountWindows.Contains($rl.rateLimitType)) { $script:AccountWindows[$rl.rateLimitType] = [ordered]@{} }
                                        $acctWin = $script:AccountWindows[$rl.rateLimitType]
                                        $acctWin['status'] = $status
                                        if (-not $acctWin.Contains('resetsAt') -and $null -ne $rl.resetsAt) { $acctWin['resetsAt'] = $rl.resetsAt }
                                        if (@('rejected', 'overage') -ccontains $status) { $script:AccountSampleRefused = $true }
                                    }
                                    $json = [ordered]@{ accountId = $script:AccountLeasedId; windows = $script:AccountWindows; refused = [bool]$script:AccountSampleRefused } | ConvertTo-Json -Depth 5 -Compress
                                    $tmp = "$($script:AccountSampleFile).tmp"
                                    [IO.File]::WriteAllText($tmp, $json)
                                    Move-Item -LiteralPath $tmp -Destination $script:AccountSampleFile -Force
                                } catch {}
                            }
                        }
                    }
                    "result" {
                        $script:MoeUsageResultSeen = $true
                        $dur = if ($evt.duration_ms) { "$([math]::Round($evt.duration_ms/1000.0,1))s" } else { "?" }
                        $color = if ($evt.is_error) { "Red" } else { "Green" }
                        Write-Host "  [result] turns=$($evt.num_turns) dur=$dur stop=$($evt.stop_reason)" -ForegroundColor $color
                        # Only the result line goes through the helper: piping the
                        # whole stream into node stalls the console on PS 5.1.
                        Invoke-MoeUsageHelper { $line | & node $promptCacheHelper claude-stream | Select-Object -Skip 1 | ForEach-Object { Write-Host $_ } }
                    }
                }
            }

            # Usage receipt launch boundary.
            $script:MoeUsageResultSeen = $false
            $usageLaunchMode = if ($usePrintMode) { 'headless' } else { 'interactive' }
            Start-MoeUsageReceipt 'claude' $usageLaunchMode
            # A fresh interactive session gets a UUID the exit-time collector can match.
            $measureTui = -not $usePrintMode -and $script:MoeUsageReceiptFile -and -not (@($CommandArgs) -match '^(--(session-id|resume|continue|fork-session|from-pr|name)|-[crn])($|=)')
            if ($measureTui) { $cacheArgs += @('--session-id', [IO.Path]::GetFileNameWithoutExtension($script:MoeUsageReceiptFile)) }
            Start-HeartbeatSidecar -ProxyScript $proxyScript -ProjectPath $projectPath -WorkerId $WorkerId | Out-Null
            $previousClaudeEap = $ErrorActionPreference
            try {
            # 5.1 throws NativeCommandError on the first redirected stderr line under Stop and
            # unwinds past the post-flight (claude's ENOSPC transcript warning, 2026-11-16);
            # the stream parser prints non-JSON lines as text, so Continue is safe here.
            $ErrorActionPreference = 'Continue'
            Set-MoeAccountEnv
            if ($userPromptForCli) {
                Write-Host "Command: $Command $($modelArgs -join ' ') --mcp-config `"$mcpConfigFile`" --append-system-prompt-file `"$systemPromptFile`" $($cacheArgs -join ' ') $($accountArgs -join ' ') --effort $iterEffort $($printArgs -join ' ') `"<prompt>`""
                if ($usePrintMode) {
                    # Stream output through the parser. ForEach-Object processes
                    # lines as they arrive (no buffering), so the user sees
                    # activity in real time.
                    $script:moeToolJson = ""
                    $script:moeToolName = $null
                    $script:moeInText = $false
                    & {
                        if ($promptViaStdin) {
                            # .NET Framework's stdin writer takes its BOM from Console.InputEncoding.
                            $priorInputEncoding = [Console]::InputEncoding
                            try {
                                [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
                                $claimPrompt | Invoke-MoeGuardedCommand @CommandArgs @modelArgs --mcp-config "$mcpConfigFile" --append-system-prompt-file "$systemPromptFile" @cacheArgs @accountArgs --effort $iterEffort @printArgs 2>&1
                            } finally {
                                [Console]::InputEncoding = $priorInputEncoding
                            }
                        } else {
                            Invoke-MoeGuardedCommand @CommandArgs @modelArgs --mcp-config "$mcpConfigFile" --append-system-prompt-file "$systemPromptFile" @cacheArgs @accountArgs --effort $iterEffort @printArgs "$userPromptForCli" 2>&1
                        }
                        $script:CliExitCode = $LASTEXITCODE
                    } | ForEach-Object { & $parseStreamJson $_ }
                } else {
                    Invoke-MoeGuardedCommand @CommandArgs @modelArgs --mcp-config "$mcpConfigFile" --append-system-prompt-file "$systemPromptFile" @cacheArgs @accountArgs --effort $iterEffort @printArgs "$userPromptForCli"
                    $script:CliExitCode = $LASTEXITCODE
                }
            } else {
                Write-Host "Command: $Command $($modelArgs -join ' ') --mcp-config `"$mcpConfigFile`" --append-system-prompt-file `"$systemPromptFile`" $($cacheArgs -join ' ') $($accountArgs -join ' ') --effort $iterEffort $($printArgs -join ' ')"
                if ($usePrintMode) {
                    $script:moeToolJson = ""
                    & {
                        Invoke-MoeGuardedCommand @CommandArgs @modelArgs --mcp-config "$mcpConfigFile" --append-system-prompt-file "$systemPromptFile" @cacheArgs @accountArgs --effort $iterEffort @printArgs 2>&1
                        $script:CliExitCode = $LASTEXITCODE
                    } | ForEach-Object { & $parseStreamJson $_ }
                } else {
                    Invoke-MoeGuardedCommand @CommandArgs @modelArgs --mcp-config "$mcpConfigFile" --append-system-prompt-file "$systemPromptFile" @cacheArgs @accountArgs --effort $iterEffort @printArgs
                    $script:CliExitCode = $LASTEXITCODE
                }
            }
            } finally {
                $ErrorActionPreference = $previousClaudeEap
                if ($measureTui) {
                    try { Invoke-MoeUsageHelper { & node $promptCacheHelper claude-interactive | Out-Null } }
                    catch { Write-Warning 'MOE_USAGE_REPORT_UNAVAILABLE' }
                }
                Restore-MoeAccountEnv
                if ($usePrintMode -and -not $script:MoeUsageResultSeen -and $script:MoeUsageReceiptFile) {
                    try { Invoke-MoeUsageHelper { '' | & node $promptCacheHelper claude-stream | Out-Null } }
                    catch { Write-Warning 'MOE_USAGE_REPORT_UNAVAILABLE' }
                }
                Stop-HeartbeatSidecar
                if ($sessionContextFile) { Remove-Item -LiteralPath $sessionContextFile -Force -ErrorAction SilentlyContinue }
            }
        }
    }

    Remove-MoeAgentGitGuard
    Remove-MoeToolShell

    # Launch-failure classification (tracker declared above the main loop).
    $cliElapsedSec = if ($script:CliLaunchedAt) { [int]((Get-Date) - $script:CliLaunchedAt).TotalSeconds } else { -1 }
    $cliExitForLaunch = if ($null -ne $script:CliExitCode) { [int]$script:CliExitCode } else { 0 }
    # Claude account rotation, after a leased run: report its last usage sample,
    # then ask whether the run failed because of its account. A refusal needs
    # both signals (the CLI said the account is spent, and the run failed); any
    # other failure checks the account's sign-in. A run claude stopped at the
    # limit (a `rejected` window, AccountLimitHit) failed whatever its exit
    # code: moe-account-switch ends that interactive session with /exit, exit 0
    # (measured 2026-11-20: five such exits paused auto-resume, idle for 2.5 h
    # after the limit reset). Once the daemon has answered,
    # the account is parked, so the relaunch is immediate and lands on the next
    # one. An unanswered report, or the account the previous account relaunch
    # moved away from failing again (a daemon that hands it back would
    # otherwise relaunch with no backoff forever), falls through to the
    # launch-failure classes below.
    if ($script:AccountLeasedId -and -not $script:MoeVmRoute) {
        if ($cliType -eq 'codex') {
            $moeSignIn = Invoke-MoeAccountHelper -HelperArgs (@('codex-sample', $script:AccountLeasedId, $script:AccountLeasedDir, $script:AccountSampleFile) + (Get-MoeAccountProbeWords))
        }
        $moeAccountReported = Send-MoeAccountSample
        $codexSignedOut = $cliType -eq 'codex' -and $moeSignIn -cin @('signed_out', 'other')
        if ($cliExitForLaunch -eq 0 -and -not $script:AccountLimitHit -and -not $codexSignedOut) {
            $script:AccountLastFailed = ''
        } elseif ($script:AccountLeasedId -cne $script:AccountLastFailed) {
            if ($script:AccountSampleRefused -and $moeAccountReported) {
                Write-Host "[account] MOE_ACCOUNT_REFUSED account=$($script:AccountLeasedId) exit=$cliExitForLaunch - relaunching on the next account; the held task stays held." -ForegroundColor Yellow
                $script:AccountRelaunch = $true
            } elseif ($cliExitForLaunch -ne 0 -or $codexSignedOut) {
                if ($cliType -eq 'claude') {
                    $moeSignIn = Invoke-MoeAccountHelper -HelperArgs (@('signin-state', $script:AccountLeasedDir) + (Get-MoeAccountProbeWords))
                }
                if (($moeSignIn -ceq 'signed_out' -or $moeSignIn -ceq 'other') -and
                    $null -ne (Invoke-MoeRpc -Tool 'report_account_usage' -Args @{ workerId = $WorkerId; accountId = $script:AccountLeasedId; signIn = $moeSignIn })) {
                    Write-Host "[account] MOE_ACCOUNT_SIGNED_OUT account=$($script:AccountLeasedId) state=$moeSignIn - relaunching on the next account; the held task stays held." -ForegroundColor Yellow
                    $script:AccountRelaunch = $true
                }
            }
        }
    }
    if ($moeSkipLaunch) {
        # No CLI ran (MOE_TASKLESS_NO_LAUNCH above set CliExitCode=0): neither
        # a launch that ran nor a launch failure. Read as a success it zeroed the
        # streak and its backoff, and after three failures it posted a false
        # "CLI launches again" line. The streak, its backoff and the launch
        # outage state stay as they were.
    } elseif ($script:AccountRelaunch) {
        # The account ran out or signed out, not the session: give the resume
        # attempt back and skip the launch-failure backoff. A fast exit is still
        # a launch that did no work, which is what the landing reads the flag for.
        $script:AccountLastFailed = $script:AccountLeasedId
        if ($cliElapsedSec -ge 0 -and $cliElapsedSec -lt $launchFailSec) { $moeCurrentLaunchFailed = $true }
        if ($script:ResumeAttempts -gt 0) { $script:ResumeAttempts-- }
        $script:LaunchFailStreak = 0
        $script:LaunchFailBackoffSec = 0
    } elseif ($script:CopilotEffortRelaunch) {
        # MOE_COPILOT_EFFORT_UNSUPPORTED: the seat removed the argv the model rejected, so the streak and the outage stay as they were. A fast exit still did no work, which the landing reads.
        if ($cliElapsedSec -ge 0 -and $cliElapsedSec -lt $launchFailSec) { $moeCurrentLaunchFailed = $true }
        if ($script:ResumeAttempts -gt 0) { $script:ResumeAttempts-- }
        $script:LaunchFailBackoffSec = 0
    } elseif (($cliExitForLaunch -ne 0 -or $script:AccountLimitHit) -and $cliElapsedSec -ge 0 -and $cliElapsedSec -lt $launchFailSec) {
        $moeCurrentLaunchFailed = $true
        $script:LaunchFailStreak++
        # Not a mid-task death: give the resume attempt back.
        if ($script:ResumeAttempts -gt 0) { $script:ResumeAttempts-- }
        $launchBackoffPow = [math]::Min($script:LaunchFailStreak - 1, 10)
        $script:LaunchFailBackoffSec = [int][math]::Min($launchBackoffMaxSec, $launchBackoffBaseSec * [math]::Pow(2, $launchBackoffPow))
        $launchFailureAction = if ($Role -eq 'excellence') { 'Not retrying.' } else { "Not counted against the resume budget; next relaunch in $($script:LaunchFailBackoffSec)s." }
        Write-Host "[launch-failure] CLI exited $cliExitForLaunch after ${cliElapsedSec}s, before doing any work (streak $($script:LaunchFailStreak)): provider usage limit, credential, a crash at launch, or an argv the installed CLI version rejects (exit 2 from codex; run the printed Command by hand). $launchFailureAction" -ForegroundColor Yellow
        if ($script:LaunchFailStreak -eq 3) {
            $script:LaunchFailHead = "@governors ${WorkerId}: CLI exits within ${launchFailSec}s of launch (exit $cliExitForLaunch, $($script:LaunchFailStreak) in a row) - provider usage limit, credential problem, or an argv the installed CLI rejects (exit 2: a CLI auto-update dropped a flag the wrapper passes), not a task problem."
            # VM seats cannot run a taskless recovery probe. Keep their task and use
            # the same bounded backoff plus one escalation below. So does a seat
            # claude stopped at the usage limit: the limit resets on its own, and
            # the seat resumes its task then instead of releasing it.
            if ($AutoClaim -and $Role -ne 'governor' -and -not $script:MoeVmRoute -and -not $script:AccountLimitHit) {
                # Launch outage mode (declared above the loop). The release and
                # its @governors line wait for this iteration's post-flight
                # (Invoke-MoeLaunchOutagePostflight), so the landing and finalize
                # see the task as it was.
                if (-not $script:LaunchOutage) {
                    $script:LaunchOutage = $true
                    $script:LaunchOutageAnnounce = $true
                    $script:LaunchOutageReleaseTried = ''
                    $script:LaunchOutageHeldTaskId = if ($preflightTaskId) { [string]$preflightTaskId } else { [string]$preflightHeldTaskId }
                    Write-Host "[launch-outage] $($script:LaunchFailStreak) launch failures in a row: entering launch outage mode. After this post-flight the held task is released for another seat, and this seat claims no new task until a launch probe succeeds." -ForegroundColor Yellow
                }
            } elseif ($generalChannelId) {
                $launchFailMsg = "$($script:LaunchFailHead) Wrapper is backing off up to ${launchBackoffMaxSec}s between relaunches and keeps its task; no release needed."
                try { Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $launchFailMsg } | Out-Null } catch {}
            }
        }
    } else {
        if (($script:LaunchFailStreak -ge 3 -or $script:LaunchOutage) -and $generalChannelId) {
            $launchOkMsg = "${WorkerId}: CLI launches again (ran ${cliElapsedSec}s, exit $cliExitForLaunch) after $($script:LaunchFailStreak) launch failures."
            if ($script:LaunchOutage) { $launchOkMsg += ' Launch outage over: claiming resumes.' }
            try { Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $launchOkMsg } | Out-Null } catch {}
        }
        if ($script:LaunchOutage) {
            Write-Host "[launch-outage] The CLI launches again (ran ${cliElapsedSec}s, exit $cliExitForLaunch): launch outage over, claiming resumes." -ForegroundColor Green
        }
        $script:LaunchFailStreak = 0
        $script:LaunchFailBackoffSec = 0
        $script:LaunchOutage = $false
        $script:LaunchOutageHeldTaskId = ''
        $script:LaunchOutageReleaseTried = ''
        $script:LaunchOutageAnnounce = $false
    }

    if ($script:cliRootPushed) { Pop-Location; $script:cliRootPushed = $false }
    # -------- Post-flight: shutdown rituals after CLI exits --------
    # Status resolution first; the landing + session-ended chat line follow.
    $script:MoeLastLanding = $null
    $moeStopLoop = $false
    # A restart inside the session the sidecar did not catch in time: reattach
    # before the landing reads the attempt, or its evidence would fail closed.
    if ($AutoClaim -and $preflightTaskId) { Invoke-MoeReattachOwnAttempts }

    if ($AutoClaim -and $preflightTaskId) {
        # Look up final task status AND reopenCount (the latter drives
        # commit-message wording in the auto-commit block below).
        $finalStatus = $null
        $finalReopenCount = 0
        # Epic-final = highest 'order' among this epic's tasks (ties count).
        # Drives the qualityGate scope: the epic's integration-and-hardening
        # task owns the full gate; mid-epic tasks stay lean. Newer daemons
        # compute the same rule board-side and serve it as get_context
        # isEpicFinal — prefer that value (and skip the sibling RPC); the
        # list_tasks fallback below stays for old daemons that don't serve
        # the field. Missing epicId or unparsable orders default to final
        # (gate on the safe side).
        $isEpicFinal = $true
        # Resolve the status by EXACT task id. This used to be an unscoped
        # `list_tasks @{}` filtered client-side, which the daemon caps at
        # DEFAULT_TASK_LIST_LIMIT (100) — so once the project outgrew one page
        # the completed task simply wasn't in the rows, $finalStatus stayed
        # $null, the REVIEW guard below was false, and the ENTIRE auto-commit
        # block (including every diagnostic in it) was skipped with no output.
        # get_context keys on the task id and cannot be paginated away.
        # Do NOT "fix" this by raising the limit: MAX_TASK_LIST_LIMIT is 500,
        # which only moves the same silent cliff further out.
        $statusLookupError = $null
        try {
            $ctxResp = Invoke-MoeRpcUnserved -Tool "get_context" -Args @{ taskId = $preflightTaskId }
            $matched = if ($ctxResp) { $ctxResp.task } else { $null }
            if (-not $matched -or -not $matched.id) {
                $statusLookupError = "get_context returned no task"
            } elseif ([string]$matched.id -ne $preflightTaskId) {
                # Daemons before the explicit-taskId NOT_FOUND fix fell back to
                # the CALLER's currentTaskId when the requested id resolved to
                # nothing (deleted/archived/wrong project), and moe-proxy injects
                # MOE_WORKER_ID on every call — so a stale id came back as some
                # OTHER task's status. Committing on that would be worse than not
                # committing at all. Current daemons refuse (the no-task branch
                # above); the check stays for launcher/daemon version skew.
                $statusLookupError = "get_context resolved a different task ($($matched.id)) — the requested id no longer exists"
            } else {
                $finalStatus = $matched.status
                if ($matched.PSObject.Properties['reopenCount'] -and $matched.reopenCount) {
                    $finalReopenCount = [int]$matched.reopenCount
                }
                Update-ResumeBudgetOnProgress -Context $ctxResp -TaskId $preflightTaskId
                # Daemon-provided epic-final (get_context isEpicFinal, on the
                # task projection or top-level beside the epic): only an exact
                # JSON boolean counts — anything else means an old daemon and
                # routes to the fallback below.
                $daemonIsEpicFinal = $null
                if ($matched.PSObject.Properties['isEpicFinal'] -and $matched.isEpicFinal -is [bool]) {
                    $daemonIsEpicFinal = [bool]$matched.isEpicFinal
                } elseif ($ctxResp.PSObject.Properties['isEpicFinal'] -and $ctxResp.isEpicFinal -is [bool]) {
                    $daemonIsEpicFinal = [bool]$ctxResp.isEpicFinal
                }
                if ($null -ne $daemonIsEpicFinal) {
                    $isEpicFinal = $daemonIsEpicFinal
                } else {
                    # get_context's task projection carries no epicId/order, but it
                    # returns the resolved epic alongside it. Epic-final needs the
                    # siblings' orders anyway, so ask for ONE epic's tasks and read
                    # this task's own order out of that same page: that collection is
                    # legitimately bounded, unlike the whole project, so a limit here
                    # is not the same mistake — and the page is guaranteed to contain
                    # this task, because it is scoped to this task's epic.
                    $taskEpicId = if ($ctxResp.epic -and $ctxResp.epic.id) { [string]$ctxResp.epic.id } else { "" }
                    if ($taskEpicId) {
                        try {
                            $sibResp = Invoke-MoeRpc -Tool "list_tasks" -Args @{ epicId = $taskEpicId; limit = 500 }
                            if ($sibResp -and $sibResp.tasks) {
                                $myOrder = 0.0
                                $mine = $sibResp.tasks | Where-Object { $_.id -eq $preflightTaskId } | Select-Object -First 1
                                if ($mine -and $null -ne $mine.order) { $myOrder = [double]$mine.order }
                                $siblingMax = ($sibResp.tasks |
                                    ForEach-Object { if ($null -ne $_.order) { [double]$_.order } else { 0.0 } } |
                                    Measure-Object -Maximum).Maximum
                                if ($null -ne $siblingMax -and $myOrder -lt $siblingMax) { $isEpicFinal = $false }
                            }
                        } catch {
                            $isEpicFinal = $true
                        }
                    }
                }
            }
        } catch {
            $statusLookupError = "$_"
        }
        # A lookup that FAILED and a task that genuinely isn't in REVIEW are two
        # different things, and collapsing them into one silent no-op is what
        # made this defect invisible. A real non-REVIEW status stays quiet (the
        # agent simply didn't finish); an unresolved status is loud on stdout
        # AND in chat. Best-effort throughout: it must never abort the loop.
        if ($statusLookupError) {
            Write-Host "[WARN] post-flight status lookup failed for task ${preflightTaskId}: $statusLookupError. Cannot tell whether it reached REVIEW, so auto-commit+push is being skipped — check the working tree and commit manually." -ForegroundColor Yellow
            if ($generalChannelId) {
                try {
                    Invoke-MoeRpc -Tool "chat_send" -Args @{
                        channel  = $generalChannelId
                        workerId = $WorkerId
                        content  = "PUSH-BLOCKED: post-flight status lookup failed for task ${preflightTaskId} ($statusLookupError); auto-commit skipped and the work may be sitting uncommitted"
                    } | Out-Null
                } catch {}
            }
        }

        # Land on EVERY exit. Mode selection (identical in moe-agent.sh):
        #   statusLookupError            -> checkpoint with status=UNKNOWN (the id is
        #                                   certain; only the status is unknown)
        #   autoCommit == false          -> none (logged; baseline dropped)
        #   worker && REVIEW|DONE        -> completion (DONE = QA raced ahead)
        #   worker|architect|qa && checkpointCommits && MOE_DISABLE_CHECKPOINT != 1
        #                                -> checkpoint (wip(...) on the shared branch)
        #   else                         -> none
        # Best-effort: failures log a warning but never abort the wrapper loop;
        # helpers return values and the `break` decision is taken HERE.
        # Commits use the user's configured git identity (no Claude attribution).
        $moeSettings = Read-MoeCommitSettings
        $moeMode = 'none'
        $moeStatusForCommit = if ($finalStatus) { [string]$finalStatus } else { '' }
        # Worktree mode (design §3) never reaches the shared landing below.
        $moeWtExit = ''
        if ($script:MoeWtMode -eq 'worktree') { $moeWtExit = 'worktree' }
        elseif (($Role -eq 'architect' -or $Role -eq 'qa') -and (Test-MoeControlWorktreeMode)) { $moeWtExit = 'control' }
        if ($moeWtExit) {
            if (-not $moeSid) { $moeSid = "$WorkerId@" + (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") }
            $moeExitForCommit = if ($null -ne $script:CliExitCode) { [int]$script:CliExitCode } else { 0 }
            $moeWtStatus = if ($statusLookupError -or -not $finalStatus) { 'UNKNOWN' } else { [string]$finalStatus }
            if ($moeWtExit -eq 'worktree') {
                $moeLanding = Invoke-MoeWorktreePostflight $moeSettings $moeWtStatus ([int]$finalReopenCount) $moeExitForCommit $moeSid
            } else {
                $moeLanding = Invoke-MoeControlSeatPostflight $moeWtStatus $moeExitForCommit $moeSid
            }
            $script:MoeLastLanding = $moeLanding
            if ($moeLanding -and $moeLanding.StopLoop) { $moeStopLoop = $true }
        } elseif (-not $moeSettings.autoCommit) {
            Write-Host "[info] settings.autoCommit=false — no git activity for task $preflightTaskId (no completion, checkpoint or rescue); baseline deleted." -ForegroundColor Cyan
            if ($null -eq $moeGit) { $moeGit = Get-MoeGitTop }
            if ($moeGit) { Remove-MoeBaseline (Get-MoeBaselinePath $moeGit.GitDir $preflightTaskId) }
        } elseif ($statusLookupError) {
            $moeMode = 'checkpoint'
            $moeStatusForCommit = 'UNKNOWN'
        } elseif ($Role -eq 'worker' -and ($finalStatus -eq 'REVIEW' -or $finalStatus -eq 'DONE')) {
            $moeMode = 'completion'
        } elseif ((@('worker', 'architect', 'qa') -contains $Role) -and $moeSettings.checkpointCommits) {
            $moeMode = 'checkpoint'
        } else {
            Write-Host "[info] no landing for task $preflightTaskId (role=$Role status=$moeStatusForCommit checkpointCommits=$($moeSettings.checkpointCommits))." -ForegroundColor Cyan
            # A DELIBERATE no-landing exit (checkpointCommits=false / a role
            # with no landing) must not arm the recovery checkpoint: mark the
            # baseline landed so the next pre-flight does not land this
            # session's edits as a wip(...) recovered commit the operator
            # turned off. The bytes it leaves dirty on purpose are still this
            # task's: they travel as C rows so its next session does not read
            # them as foreign (MOE_ATTR_ASSERTED_FOREIGN). Twin: the same branch
            # in moe-agent.sh.
            if ($null -eq $moeGit) { $moeGit = Get-MoeGitTop }
            if ($moeGit) {
                $markOwn = $null
                $markS = Get-MoeDirtySnapshot $moeGit.Top
                if ($null -ne $markS) { $markOwn = @(Get-MoeOwnPaths $markS $script:MoeToolWritten $script:MoePreflightEvidence $moeGit.Rel $moeSettings) }
                Set-MoeBaselineLanded $moeGit.GitDir $preflightTaskId $moeSid $markOwn
            }
        }
        if ($moeMode -ne 'none') {
            if ($null -eq $moeGit) { $moeGit = Get-MoeGitTop }
            if ($null -eq $moeGit) {
                Write-Host "[info] $projectPath is not a git repo — skipping auto-commit+push." -ForegroundColor Cyan
            } else {
                Write-Host "Post-flight: landing $moeMode for task $preflightTaskId (settings.autoCommit=true, status=$moeStatusForCommit)..." -ForegroundColor Cyan
                if (-not $moeSid) { $moeSid = "$WorkerId@" + (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") }
                $moeExitForCommit = if ($null -ne $script:CliExitCode) { [int]$script:CliExitCode } else { 0 }
                $moeLanding = Invoke-MoeLanding -Kind $moeMode -TaskId $preflightTaskId -Git $moeGit -Settings $moeSettings `
                    -Title $preflightTaskTitle -Status $moeStatusForCommit -ReopenCount $finalReopenCount -CliExit $moeExitForCommit `
                    -Sid $moeSid -RunGate $true -IsEpicFinal $isEpicFinal -LaunchFailed $moeCurrentLaunchFailed
                $script:MoeLastLanding = $moeLanding
                if ($moeLanding.StopLoop) { $moeStopLoop = $true }
            }
        }
        # Whatever happened above, this session's bytes have been handled
        # (committed, parked on a rescue ref, refused, or nothing to land): the
        # teardown rescue in the outer finally must not run a second pass.
        if (-not (Complete-MoePostflight)) { $moeStopLoop=$true }
        $moeLandingDone = $true
        # ...and this session no longer holds the task's bytes, so drop the
        # claim beside the baseline prune. On a rescue/refusal the baseline is
        # deliberately KEPT for the next pre-flight to recover — which only
        # works if the marker is gone. Same as the sh twin.
        if ($moeGit) { Remove-MoeLiveMarker $moeGit.GitDir $preflightTaskId }
        # WT-14: the approved task's worktree goes now, or waits for the orphan
        # sweep. A control seat only, so shared mode runs nothing new; it never
        # changes the landing outcome, the loop decision or the exit code.
        if ($moeWtExit -eq 'control' -and $Role -eq 'qa' -and $moeWtStatus -ceq 'DONE') {
            try { Invoke-MoeQaWorktreeRemoval $preflightTaskId } catch { Write-Host "[WARN] the worktree removal of task $preflightTaskId failed in PowerShell: $_" -ForegroundColor Yellow }
        }
    } elseif ($AutoClaim -and -not $moeSkipLaunch) {
        # -------- Adoption boundary (the alarm, not the fix) --------
        # This session launched WITHOUT a task baseline. It may still retain
        # a BLOCKED hold seen at preflight; that is NOT a newly adopted task.
        # Neither binding nor shared dirt proves this session edited anything.
        # Keep the loud attribution refusal, but report only observed facts.
        # Never fabricate a baseline or invite a human to discard peer work.
        # get_context with only a
        # workerId resolves the caller's held task and has no side effects;
        # claim_next_task would CLAIM one, so it must never be used here.
        $adoptedTaskId = ""
        try {
            $adoptResp = Invoke-MoeRpcUnserved -Tool "get_context" -Args @{ workerId = $WorkerId }
            if ($adoptResp -and $adoptResp.task -and $adoptResp.task.PSObject.Properties['id'] -and $adoptResp.task.id) {
                $adoptedTaskId = [string]$adoptResp.task.id
            }
        } catch { $adoptedTaskId = "" }
        if ($adoptedTaskId) {
            $adoptedBinding = if ($adoptedTaskId -eq $preflightHeldTaskId) { "retained" } else { "unverified" }
            if ($null -eq $moeGit) { $moeGit = Get-MoeGitTop }
            $adoptedDirty = @()
            if ($moeGit) {
                try {
                    $adoptedStatus = & git -C $moeGit.Top status --porcelain=v1 -z --untracked-files=all --no-renames 2>$null
                    $adoptedDirty = @(($adoptedStatus -join "") -split "`0" | Where-Object { $_ -and $_.Length -gt 3 })
                } catch { $adoptedDirty = @() }
            }
            if ($adoptedDirty.Count -eq 0) {
                Write-Host "[adoption] Task $adoptedTaskId binding=$adoptedBinding has no session baseline, but the tree is clean - nothing to land." -ForegroundColor Cyan
            } else {
                # No baseline means no safe attribution, and the task rails
                # forbid inventing one or staging the tree. Say what that costs.
                Write-Host "MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=$adoptedTaskId worker=$WorkerId binding=$adoptedBinding dirty=$($adoptedDirty.Count) - no session baseline exists; refusing to guess attribution or land. Shared dirty paths do not establish this session's ownership. Preserve them and identify their owners before any delivery action." -ForegroundColor Red
                # A retained hold is the seat's own BLOCKED task, seen at
                # pre-flight: a notification-only relaunch onto it edits nothing
                # and finds only foreign shared dirt, so paging #governors on
                # every relaunch says nothing new (7 pages in one hour on
                # 2026-09-30, all binding=retained, all the same paths). The
                # local line above still names it; only an UNVERIFIED binding
                # -- a task this seat did not hold at pre-flight -- pages.
                if ($generalChannelId -and $adoptedBinding -ne "retained") {
                    $adoptMsg = "@governors ${WorkerId}: MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=$adoptedTaskId binding=$adoptedBinding - no session baseline; refusing to land $($adoptedDirty.Count) unattributed shared dirty path(s). Shared dirty paths do not establish this session's ownership. Preserve them and identify their owners."
                    try { Invoke-MoeRpc -Tool "chat_send" -Args @{ channel = $generalChannelId; workerId = $WorkerId; content = $adoptMsg } | Out-Null } catch {}
                }
            }
        }
        # -------- End adoption boundary --------
    }
    # Session-ended chat line carries the landing summary, so it runs AFTER
    # the landing; the loop `break` for gate/peel failures happens after it.
    Invoke-PostFlight
    if ($moeStopLoop) { break }
    # Launch outage: the release and the outage line, now that this iteration's
    # post-flight is done (a stopping seat above deregisters on exit instead).
    if ($script:LaunchOutage) { Invoke-MoeLaunchOutagePostflight }
    # -------- End post-flight --------
    # A launch failure never started a session, so even a single-shot seat
    # (codex/gemini/grok TUI) relaunches after the backoff it just announced,
    # unless the caller asked for one run with -NoLoop. A taskless session (a
    # launch probe, or a notification-only session) never started one either:
    # once it ends, the seat goes on to claim the session it is for. An account
    # relaunch (the account ran out or signed out) never finished its session
    # either, so it relaunches too, at once, even under -NoLoop. Neither did a QA
    # pre-flight whose row the landed gate parked: it goes on to a fresh
    # pre-flight and claim, even under -NoLoop. A MOE_COPILOT_EFFORT_UNSUPPORTED
    # relaunch also goes on at once, without --reasoning-effort, even under -NoLoop.
} while ($loopEnabled -or (($moeCurrentLaunchFailed -or $moeTasklessLaunch) -and -not $NoLoop) -or $script:AccountRelaunch -or $script:CopilotEffortRelaunch -or $script:MoeQaGateParked)
} catch {
    # A pipeline stop is operator Ctrl+C, not an unexpected failure. Record
    # terminating errors but rethrow them without changing teardown behavior.
    if ($_.Exception -isnot [System.Management.Automation.PipelineStoppedException]) { $script:MoeExitStatus = 1 }
    throw
} finally {
    # Teardown rescue FIRST (before the deregister releases the task): when
    # this session ends without its post-flight having landed (Ctrl+C during
    # the CLI, a terminating error, exit 1 after the claim), park the task's
    # attributable edits on refs/moe/rescue/<taskId>/<ts>. Best-effort,
    # idempotent, single snapshot, no CAS loop, no push. The baseline stays so
    # the next session's pre-flight lands the work on the branch. This finally
    # is SKIPPED on console-window close / SIGKILL (nothing runs; the
    # persisted baseline is the recovery there).
    try { if ($script:cliRootPushed) { Pop-Location; $script:cliRootPushed = $false } } catch {}
    try { Remove-MoeAgentGitGuard } catch {}
    Remove-MoeToolShell
    try { Stop-MoeGateChild } catch {}
    try { Stop-MoeCheckDispatch $script:CheckDispatchGraceSec } catch {}
    try { Invoke-MoeTeardownRescue } catch {}
    try { Complete-MoePostflight | Out-Null } catch {}
    try { Remove-MoeGateWorkspace | Out-Null } catch {}
    # The land lease's one retry (WT-10 L14), ahead of the deregister: a release that
    # failed, or a Ctrl+C that ended the landing while it was held or queued.
    try { Release-MoeLandLease | Out-Null } catch {}
    Restore-MoeGitEnv $moeSeatGitEnv
    # Drop this session's live-session marker. Measured on Windows PowerShell
    # 5.1 (see the CancelKeyPress note at the top), THIS finally is what
    # actually runs on Ctrl+C, on a terminating error and on an `exit 1` after
    # the claim — the console event handlers are inert — so it is the union of
    # every abnormal exit path the process still observes. Leaving a marker
    # behind would suppress the next seat's legitimate crash recovery until a
    # human deleted the file. (A console-window close / SIGKILL runs nothing;
    # there the marker's own process probe is what reports it dead.)
    try { if ($moeGit) { Remove-MoeLiveMarker $moeGit.GitDir $preflightTaskId } } catch {}
    # Gracefully release any task this worker still holds so the next agent can
    # claim it immediately. Best-effort and idempotent (Invoke-MoeDeregister
    # no-ops if a Ctrl+C / window-close handler already fired). There is NO
    # idle-timeout fallback for hard crashes where none of these run: the task
    # stays assigned until daemon restart, deregister, or an explicit release.
    Stop-MoeSeatVm
    Invoke-MoeDeregister
    # Clean up temp files
    if ($mcpConfigFile -and (Test-Path -LiteralPath $mcpConfigFile)) {
        Remove-Item -LiteralPath $mcpConfigFile -Force -ErrorAction SilentlyContinue
    }
    if ($systemPromptFile -and (Test-Path -LiteralPath $systemPromptFile)) {
        Remove-Item -LiteralPath $systemPromptFile -Force -ErrorAction SilentlyContinue
    }
    if ($script:GrokPromptFile -and (Test-Path -LiteralPath $script:GrokPromptFile)) {
        Remove-Item -LiteralPath $script:GrokPromptFile -Force -ErrorAction SilentlyContinue
    }
    foreach ($copilotFile in @($script:CopilotPromptFile, $script:CopilotMcpFile)) {
        if ($copilotFile) { Remove-Item -LiteralPath $copilotFile -Force -ErrorAction SilentlyContinue }
    }
    if ($script:CopilotLogRoot) { Remove-Item -LiteralPath $script:CopilotLogRoot -Recurse -Force -ErrorAction SilentlyContinue }
    foreach ($moeAccountFile in @($script:AccountSampleFile, $script:AccountSettingsFile)) {
        if ($moeAccountFile) { Remove-Item -LiteralPath $moeAccountFile -Force -ErrorAction SilentlyContinue }
    }
    # Clean up agent teams env var so it doesn't leak to parent session
    Remove-Item Env:\CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS -ErrorAction SilentlyContinue
    # Restore the grok launch env (MCP auto-merge + auto-updater opt-outs) to
    # its pre-launch values so a wrapper run with `&` in an interactive shell
    # leaves the operator's own GROK_* settings as it found them.
    if ($script:GrokEnvPrev) {
        foreach ($k in @($script:GrokEnvPrev.Keys)) {
            $v = $script:GrokEnvPrev[$k]
            if ($null -ne $v) { Set-Item -Path "Env:\$k" -Value $v } else { Remove-Item -Path "Env:\$k" -ErrorAction SilentlyContinue }
        }
    }
}

# ---- Self-restart hand-over (see the restart check inside the loop) ---------
# Runs only after the finally above has released this session's temp files,
# gate workspace, live marker and seat, so the next pass starts from a clean
# slate. The supervisor at the top of this file runs that pass IN THIS PROCESS
# AND CONSOLE: one process and one console per seat however many reloads, the
# operator's terminal still shows the seat, Ctrl+C still reaches it, and nobody
# mistakes a hand-over for a dead seat and launches a second loop on the same
# worker id. The runner identity (<pid>@<start token>) belongs to the process,
# so it survives the reload and a held attempt can still reattach afterwards.
if ($script:MoeWrapperRelaunchRequested) { $global:MoeWrapperReload = $true }
# A one-shot run that ends teamless says so in its exit code instead of
# looking like an idle seat; a looping seat keeps re-joining each pre-flight.
if (-not $loopEnabled -and $moeSkipLaunch -and (Test-MoeSeatTeamless)) {
    Write-Host "MOE_SEAT_UNREGISTERED worker=$WorkerId team=$Team - this one-shot run ends without a team (moe.join_team: $teamJoinLastError); exit 1."
    exit 1
}
# Explicit, so the supervisor never reads a stale native exit code.
exit 0
