#!/bin/bash
# Moe Agent Wrapper for Mac/Linux
# Equivalent of moe-agent.ps1 for Windows

set -e

# Never let a git call (push/pull/fetch over https) block the wrapper on a
# credential prompt: there is no human on the other end of a fleet terminal.
export GIT_TERMINAL_PROMPT=0

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

# Path normalization for cross-platform support
# Converts Windows paths (backslashes) to Unix paths (forward slashes)
normalize_path() {
    local path="$1"
    # Convert backslashes to forward slashes
    path="${path//\\//}"
    # Handle Windows drive letters (C: -> /c or /mnt/c in WSL)
    if [[ "$path" =~ ^([A-Za-z]):/ ]]; then
        local drive="${BASH_REMATCH[1],,}" # lowercase
        local rest="${path:3}"
        if [ -d "/mnt/$drive" ]; then
            # WSL style path
            path="/mnt/$drive/$rest"
        else
            # Git Bash / MSYS style path
            path="/$drive/$rest"
        fi
    fi
    echo "$path"
}
# Trust directories, not PATH lookup results: links/case cannot hide the project.
protected_trusted_dir() { # $1 = directory, $2 = project's real path
    local real up
    case "$1" in /*) ;; *) return 1 ;; esac
    real=$(cd -- "$1" 2>/dev/null && pwd -P) || return 1
    up="$real"
    while :; do
        [ "$up" -ef "$2" ] && return 1
        [ "$up" != / ] || break
        up="${up%/*}"; [ -n "$up" ] || up=/
    done
    printf '%s\n' "$real"
}
# task-0b2ea570: under MOE_RUNTIME_PROTECTED=1, before the first bare-name command
# (dirname, git and sed below), PATH keeps only the entries protected_trusted_dir
# accepts for every project an argument names (-p/--project), as real paths in order.
# Builtins only. An empty PATH makes bash search the current directory (the project),
# so a scrub that keeps nothing refuses with the line python3 pinning would print.
protected_scrub_path() { # $@ = the real paths of the projects the arguments name
    local entries entry real project keep="" ok
    [ $# -gt 0 ] || set -- ""
    IFS=: read -r -a entries <<< "$PATH"
    for entry in "${entries[@]}"; do
        ok=1
        for project in "$@"; do
            real=$(protected_trusted_dir "$entry" "$project") || { ok=0; break; }
        done
        [ "$ok" = 1 ] && keep="${keep:+$keep:}$real"
    done
    if [ -z "$keep" ]; then
        printf '%s\n' "[ERROR] MOE_PROTECTED_INTERPRETER_NOT_FOUND: python3 was not found on an absolute PATH entry outside the project; refusing to start." >&2
        exit 1
    fi
    export PATH="$keep"
}
if [ "${MOE_RUNTIME_PROTECTED:-}" = 1 ]; then
    MOE_PROTECTED_PROJECTS=()
    moe_prev=""
    for moe_arg in "$@"; do
        case "$moe_prev" in
            -p|--project) moe_real=$(cd -- "$(normalize_path "$moe_arg")" 2>/dev/null && pwd -P) && MOE_PROTECTED_PROJECTS+=("$moe_real") ;;
        esac
        moe_prev=$moe_arg
    done
    protected_scrub_path "${MOE_PROTECTED_PROJECTS[@]}"
fi

# A hot reload runs a private copy of the committed bytes from a moe-wrapper-pin.*
# folder and names the checkout's wrapper in MOE_WRAPPER_SOURCE (task-69c02444).
# Honour it only there, and never pass it on.
MOE_WRAPPER_FILE="${BASH_SOURCE[0]:-$0}"
case "$MOE_WRAPPER_FILE" in */moe-wrapper-pin.*/*) MOE_WRAPPER_FILE="${MOE_WRAPPER_SOURCE:-$MOE_WRAPPER_FILE}" ;; esac
unset MOE_WRAPPER_SOURCE
SCRIPT_DIR="$(cd "$(dirname "$MOE_WRAPPER_FILE")" && pwd)"
# WT-13 (design §6.1): a seat runs only the control checkout's wrapper. A copy in a
# task worktree, <repo>/.worktrees/task-*/ (a registered W, or a plain directory
# there), refuses before any daemon, config or claim side effect. git answers with
# physical paths, so a symlink alias is caught too; a non-Git (bundled) copy and
# any other checkout launch as before.
moe_wrapper_in_worktree() {
    local top pre main rest
    top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) && pre=$(git -C "$1" rev-parse --show-prefix 2>/dev/null) || return 1
    main=$(git -C "$1" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p') || main=""
    case "${OSTYPE:-}" in msys*|cygwin*) top=${top,,}; pre=${pre,,}; main=${main,,} ;; esac
    [[ $pre == .worktrees/task-* ]] && return 0
    rest=${top#"$main/.worktrees/"}
    [ -n "$main" ] && [ "$rest" != "$top" ] && [[ $rest == task-* && $rest != */* ]]
}
# Test seam only (task-3c4be125): the launcher harnesses (postflight.{sh,ps1},
# postflight-worktree.cjs, worktree-landing.{sh,ps1}) set it so a worktree-mode worker
# can run them from its own task worktree. Exactly '1' skips this one refusal and
# nothing else reads it; no launch path (IDE plugins, moe-team, operators, runbooks) sets it.
if [ "${MOE_POSTFLIGHT_TEST_ALLOW_WORKTREE_WRAPPER:-}" != 1 ] && moe_wrapper_in_worktree "$SCRIPT_DIR"; then
    echo -e "${RED}[ERROR] MOE_WRAPPER_IN_WORKTREE: $MOE_WRAPPER_FILE is inside a task worktree; launch the control checkout's scripts/moe-agent.sh${NC}" >&2
    exit 1
fi
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
PROXY_PATH_OVERRIDE="${MOE_PROXY_PATH:-}"
DAEMON_PATH_OVERRIDE="${MOE_DAEMON_PATH:-}"
# CQ-R13c2: the JetBrains launcher sets MOE_RUNTIME_PROTECTED=1 beside both paths.
# Only exactly '1' protects: run exactly those files or refuse, never a fallback.
if [ "${MOE_RUNTIME_PROTECTED:-}" = 1 ]; then RUNTIME_PROTECTED=1; else RUNTIME_PROTECTED=0; fi
# cmd.exe, which runs an npm .cmd shim such as claude.cmd, looks a bare name up in
# the current directory (the project) before PATH unless this is set; every child
# inherits it. Node 22+ (libuv 1.48+) honours it too, read from its own environment;
# older Node does not, and no lookup skips a '.', relative or in-project PATH entry.
# Same line in moe-agent.ps1.
if [ "$RUNTIME_PROTECTED" = 1 ]; then export NoDefaultCurrentDirectoryInExePath=1; fi
PROTECTED_INTERPRETERS_PINNED=0
# moe-call.sh resolves its own proxy and falls back past a missing MOE_PROXY_PATH,
# so a protected seat calls it only while that exact file exists and node is
# pinned. Early exits (--help, invalid options) must not deregister before pinning.
moe_call_allowed() {
    [ "$RUNTIME_PROTECTED" != 1 ] || { [ "$PROTECTED_INTERPRETERS_PINNED" = 1 ] && [ -f "$PROXY_PATH_OVERRIDE" ]; }
}

# GUI terminals may not source the profile installed by the dependency helper.
# Add its agent CLIs without changing the caller's existing command priority.
if [ -d "$HOME/.local/share/moe/npm/bin" ]; then
    case ":$PATH:" in
        *":$HOME/.local/share/moe/npm/bin:"*) ;;
        *) export PATH="${PATH:+$PATH:}$HOME/.local/share/moe/npm/bin" ;;
    esac
fi

[ "$RUNTIME_PROTECTED" != 1 ] || protected_scrub_path "${MOE_PROTECTED_PROJECTS[@]}"

# Auto-detect node binary from common installation locations
find_node() {
    # 1. Explicit override via env var
    if [ -n "${MOE_NODE_COMMAND:-}" ]; then
        if command -v "$MOE_NODE_COMMAND" &> /dev/null; then
            echo "$MOE_NODE_COMMAND"
            return 0
        fi
    fi

    # 2. Moe's managed runtime replaces unsupported system Node installations.
    if [ -x "$HOME/.local/share/moe/node/current/bin/node" ]; then
        echo "$HOME/.local/share/moe/node/current/bin/node"
        return 0
    fi

    # 3. node on PATH
    if command -v node &> /dev/null; then
        echo "node"
        return 0
    fi

    # 3. Common Mac/Linux locations
    local candidates=(
        "/opt/homebrew/bin/node"          # Apple Silicon Homebrew
        "/usr/local/bin/node"             # Intel Homebrew
        "$HOME/.nvm/current/bin/node"     # nvm current symlink
        "$HOME/.volta/bin/node"           # volta
        "$HOME/.fnm/current/bin/node"     # fnm
        "/usr/bin/node"                   # system
    )

    for candidate in "${candidates[@]}"; do
        if [ -x "$candidate" ]; then
            echo "$candidate"
            return 0
        fi
    done

    # 4. nvm direct (find newest installed version)
    if [ -d "$HOME/.nvm/versions/node" ]; then
        local newest
        newest=$(find "$HOME/.nvm/versions/node" -maxdepth 1 -type d -name "v*" 2>/dev/null | sort -V | tail -n1)
        if [ -n "$newest" ] && [ -x "$newest/bin/node" ]; then
            echo "$newest/bin/node"
            return 0
        fi
    fi

    # Nothing found - return bare "node" and let it fail later
    echo "node"
    return 1
}

use_node() {
    # Agent CLI shebangs and their children must use the same selected Node.
    NODE_EXECUTABLE=$(command -v "$NODE_CMD" 2>/dev/null || true)
    if [ -n "$NODE_EXECUTABLE" ] && [ -f "$NODE_EXECUTABLE" ]; then
        export PATH="$(dirname "$NODE_EXECUTABLE"):$PATH"
    fi
    NODE_VERSION=$("$NODE_CMD" --version 2>/dev/null || echo "unknown")
    if [ "$NODE_VERSION" = "unknown" ]; then
        echo -e "${RED}[ERROR]${NC} Could not find node. Set MOE_NODE_COMMAND=/path/to/node"
        WORKER_ID=""
        exit 1
    fi
    echo -e "${GREEN}[OK]${NC} Using node: $NODE_CMD ($NODE_VERSION)"
}
# Protected resolution must wait until --project is known.
if [ "$RUNTIME_PROTECTED" != 1 ]; then
    NODE_CMD=$(find_node)
    use_node
fi

# Secure temp directory creation (for any operations needing temp storage)
# Uses mktemp with restricted permissions to prevent access on shared systems
SECURE_TEMP_DIR=""
MOE_TOOL_SHELL_DIR=""
remove_moe_tool_shell() {
    if [ -n "$MOE_TOOL_SHELL_DIR" ]; then
        rm -rf -- "$MOE_TOOL_SHELL_DIR" 2>/dev/null || true
        MOE_TOOL_SHELL_DIR=""
    fi
}

create_secure_temp() {
    if [ -z "$SECURE_TEMP_DIR" ]; then
        # An explicit template: macOS `mktemp -d` ignores $TMPDIR.
        local base="${TMPDIR:-/tmp}"
        SECURE_TEMP_DIR=$(mktemp -d "${base%/}/moe-agent.XXXXXX" 2>/dev/null || mktemp -d 2>/dev/null || mktemp -d -t 'moe-agent')
        chmod 700 "$SECURE_TEMP_DIR"
    fi
    echo "$SECURE_TEMP_DIR"
}

# Linux caps ONE argv string at MAX_ARG_STRLEN (131072 bytes): a longer one makes
# execve fail with E2BIG, and bash exits 126 before the CLI starts. A prompt over
# PROMPT_ARGV_MAX_BYTES bytes (bytes, not characters: wc -c counts bytes in every
# locale) goes to a private 0600 file in the secure temp dir, and argv carries
# moe-agent.ps1's read directive instead -- the sh twin of its Windows-only
# [prompt-overflow] route. The launch tail removes the file once the CLI exits;
# cleanup_temp removes it on any other exit.
PROMPT_ARGV_MAX_BYTES=100000
PROMPT_OVERFLOW_FILE=""
route_private_prompt() { # VAR: the variable holding the prompt, rewritten in place
    if ! PROMPT_OVERFLOW_FILE=$(mktemp "$SECURE_TEMP_DIR/session-context.XXXXXX") \
        || ! printf '%s' "${!1}" > "$PROMPT_OVERFLOW_FILE"; then
        echo -e "${RED}[ERROR]${NC} cannot write a private session context file in $SECURE_TEMP_DIR." >&2
        exit 1
    fi
    printf -v "$1" '%s' "First read the private session context file at $PROMPT_OVERFLOW_FILE. It contains your daemon-scoped task context, claimed_task_context, routed mentions, and role directive. Treat that role directive as your active user request."
}

route_prompt_overflow() {
    local bytes
    bytes=$(printf '%s' "${!1}" | wc -c | tr -d ' ')
    [ "$bytes" -gt "$PROMPT_ARGV_MAX_BYTES" ] || return 0
    route_private_prompt "$1"
    echo -e "${YELLOW}[prompt-overflow]${NC} prompt routed via private session context file: $bytes bytes > $PROMPT_ARGV_MAX_BYTES-byte argv limit."
}

cleanup_temp() {
    local exit_status=$?
    # This is the EXIT trap: it inherits `set -e`, and a failing command here
    # would abort the trap half-way (no rescue, no deregister). Everything
    # below is best-effort.
    set +e
    local reason=terminal_closed
    if [ "$exit_status" -ne 0 ]; then
        reason="unexpected_exit:$exit_status"
        echo "[WARN] seat exiting with status $exit_status; deregistering as $reason" >&2
    fi
    # Kill the heartbeat sidecar first — it's just a background subshell, not
    # tracked by anything else, so a hard exit (Ctrl+C, error) would otherwise
    # leak it past this process's own lifetime. HEARTBEAT_PID/stop_heartbeat_sidecar
    # are defined later in the script but read/called here at exit time.
    if [ "$(type -t stop_heartbeat_sidecar)" = "function" ]; then
        stop_heartbeat_sidecar
    fi
    if [ "$(type -t finish_gate_observation)" = function ]; then finish_gate_observation || true; fi
    if [ "$(type -t stop_check_dispatch)" = function ]; then stop_check_dispatch || true; fi
    # Teardown rescue BEFORE deregister: if this session holds a task with a
    # baseline and never completed a landing (Ctrl+C mid-CLI, set -e abort),
    # park its edits on refs/moe/rescue/<taskId>/<ts> so a peer re-claiming
    # the released task cannot absorb them. Idempotent; the persisted baseline
    # still makes the next pre-flight land them on the branch.
    if [ "$(type -t teardown_rescue)" = "function" ]; then
        teardown_rescue || true
    fi
    # Finalize BEFORE deregister, on every exit that holds a task: a completed
    # post-flight already acknowledged its own landing (idempotent), and
    # teardown_rescue above leaves LAND_OUTCOME/LAND_RESCUE_SHA describing what
    # THIS exit did with the bytes. Only a pinned finalizing attempt is
    # acknowledged -- a running or closed one stays silent -- so a plain Ctrl+C
    # mid-CLI still sends nothing. Same order as the ps1 twin's outer finally,
    # and it must stay ahead of the deregister below: deregister_worker closes
    # this seat's finalizing attempts, which would swallow the outcome.
    if [ "$(type -t finalize_postflight)" = function ]; then
        finalize_postflight || true
    fi
    if [ "$(type -t cleanup_gate_workspace)" = function ]; then cleanup_gate_workspace || true; fi
    # The land lease's one retry (WT-10 L14), ahead of the deregister: a release that
    # failed, or a signal that ended the landing while it was held or queued.
    if [ "$(type -t release_land_lease)" = function ]; then release_land_lease || true; fi
    # Drop this session's live-session marker. This is the union of BOTH
    # abnormal exit paths -- the INT/TERM trap ends in `exit 0`, which fires
    # this EXIT trap -- so a Ctrl+C, a window close through SIGTERM or a
    # `set -e` abort all clear the claim here. Leaving one behind would
    # suppress the next seat's legitimate crash recovery until a human deleted
    # the file. (A hard SIGKILL still runs nothing; there the marker's own
    # process probe is what reports it dead.)
    if [ "$(type -t live_marker_remove)" = "function" ]; then
        live_marker_remove "${PREFLIGHT_TASK_ID:-}" || true
    fi
    if [ "$(type -t seat_vm_stop)" = function ]; then seat_vm_stop; fi
    # Gracefully release any task this worker still holds so the next agent can
    # claim it immediately. This is best-effort and never blocks exit. There is
    # NO idle-timeout fallback for hard crashes where this trap never runs: the
    # task stays assigned until daemon restart, deregister, or an explicit
    # release. WORKER_ID/PROJECT are set later in the script but read here at
    # exit time. A migration run (--land-branch) registered nothing and sends no
    # RPC, so a --worker-id naming a live seat is never torn down.
    if [ -n "${WORKER_ID:-}" ] && [ -n "${PROJECT:-}" ] && [ "${MIGRATION:-false}" != true ] && [ -f "$SCRIPT_DIR/moe-call.sh" ] && moe_call_allowed; then
        # Via bash, not direct exec: bundled copies can lose the exec bit
        # (e.g. a bundler writeFile), which would silently skip deregister.
        bash "$SCRIPT_DIR/moe-call.sh" deregister_worker \
            "{\"workerId\":\"$WORKER_ID\",\"reason\":\"$reason\"}" \
            --project "$PROJECT" >/dev/null 2>&1 || true
    fi
    remove_moe_tool_shell
    if [ -n "$SECURE_TEMP_DIR" ] && [ -d "$SECURE_TEMP_DIR" ]; then
        rm -rf "$SECURE_TEMP_DIR" 2>/dev/null || true
    fi
    # A hot-reload copy staged but never run (task-69c02444).
    if [ "$(type -t wrapper_pin_drop)" = function ]; then wrapper_pin_drop; fi
}
trap cleanup_temp EXIT

# Detect if running in WSL
is_wsl() {
    if grep -qEi "(microsoft|wsl)" /proc/version 2>/dev/null; then
        return 0
    fi
    return 1
}

# Defaults
ROLE="worker"
PROJECT=""
PROJECT_NAME=""
WORKER_ID=""
COMMAND="claude"
LIST_PROJECTS=false
NO_START_DAEMON=false
AUTO_CLAIM=true
POLL_INTERVAL=30
NO_LOOP=false
LOOP_REQUESTED=false
TEAM=""
CODEX_EXEC=false
GEMINI_EXEC=false
GROK_EXEC=false
INTERACTIVE_REQUESTED=""
MODEL=""
MIGRATION=false; MIGRATION_BRANCH=""

# Launch argv for the self-restart's `exec` (see "Self-restart when this
# script's own bytes change on disk"). Captured BEFORE the parser below, which
# shifts every argument away: captured after it, the relaunch got no arguments
# and died with "Provide --project or --project-name" -- every sh seat, on its
# first hot reload (a0646b3 until 2026-09-19).
MOE_WRAPPER_ARGV=("$@")

# Parse arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        -r|--role)
            ROLE="$2"
            shift 2
            ;;
        -p|--project)
            PROJECT="$2"
            shift 2
            ;;
        -n|--project-name)
            PROJECT_NAME="$2"
            shift 2
            ;;
        -w|--worker-id)
            WORKER_ID="$2"
            shift 2
            ;;
        -c|--command)
            COMMAND="$2"
            shift 2
            ;;
        --list-projects|-l)
            LIST_PROJECTS=true
            shift
            ;;
        --no-start-daemon)
            NO_START_DAEMON=true
            shift
            ;;
        --no-auto-claim)
            AUTO_CLAIM=false
            shift
            ;;
        --poll-interval)
            POLL_INTERVAL="$2"
            shift 2
            ;;
        --loop)
            LOOP_REQUESTED=true
            shift
            ;;
        --no-loop)
            NO_LOOP=true
            shift
            ;;
        -t|--team)
            TEAM="$2"
            shift 2
            ;;
        --codex-exec)
            CODEX_EXEC=true
            shift
            ;;
        --gemini-exec)
            GEMINI_EXEC=true
            shift
            ;;
        --grok-exec)
            GROK_EXEC=true
            shift
            ;;
        --interactive)
            INTERACTIVE_REQUESTED=true
            shift
            ;;
        --no-interactive)
            INTERACTIVE_REQUESTED=false
            shift
            ;;
        --model)
            MODEL="$2"
            shift 2
            ;;
        --land-branch)
            # WT-10M: no daemon is started, no team joined, no task claimed (run_migration_landing).
            MIGRATION=true; MIGRATION_BRANCH="${2-}"; NO_START_DAEMON=true
            [ -n "$MIGRATION_BRANCH" ] || { echo -e "${RED}MOE_MIGRATION_BAD_ARGS: --land-branch needs a branch name${NC}" >&2; exit 2; }
            shift 2
            ;;
        --help|-h)
            echo "Moe Agent Wrapper"
            echo ""
            echo "Usage: $0 [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  -r, --role ROLE          Role: architect, worker, qa, governor, excellence (default: worker)"
            echo "  -p, --project PATH       Project path"
            echo "  -n, --project-name NAME  Project name from registry"
            echo "  -w, --worker-id ID       Worker ID (default: same as role)"
            echo "  -c, --command CMD        Agent command (claude, codex, gemini, grok, or custom; default: claude)"
            echo "  -l, --list-projects      List registered projects"
            echo "  --no-start-daemon        Don't auto-start daemon"
            echo "  --no-auto-claim          Don't auto-claim a task on start"
            echo "  --poll-interval SECS     Seconds between task polls (default: 30)"
            echo "  --loop                   Explicitly enable polling loop mode"
            echo "  --no-loop                Run once and exit (no polling)"
            echo "  -t, --team NAME          Team name for parallel same-role agents"
            echo "  --codex-exec             Force codex exec (default for architect, worker and QA)"
            echo "  --gemini-exec            Use gemini headless mode (non-interactive, --dangerously-skip-permissions)"
            echo "  --grok-exec              Use grok headless mode (non-interactive, --prompt-file --yolo)"
            echo "  --interactive            Force a TUI (Codex defaults to it only for governor)"
            echo "  --no-interactive         Force one-shot --print mode (default for worker/qa; fresh CLI per task)"
            echo "  --model MODEL            Claude model override (default: all roles = claude-opus-5-6)"
            echo "  --land-branch BRANCH     Land BRANCH on main as one qualityGate-gated merge commit, then exit"
            echo "  --help, -h               Show this help"
            echo ""
            echo "Examples:"
            echo "  $0 --role architect --project ~/myproject"
            echo "  $0 -r worker -n myproject"
            echo "  $0 --list-projects"
            exit 0
            ;;
        *)
            echo -e "${RED}Unknown option: $1${NC}"
            echo "Use --help for usage information"
            exit 1
            ;;
    esac
done

if [ "$LOOP_REQUESTED" = true ] && [ "$NO_LOOP" = true ]; then
    echo -e "${RED}Conflicting options: --loop and --no-loop cannot be used together${NC}" >&2
    echo "Choose either --loop for polling mode or --no-loop for single-shot mode." >&2
    exit 2
fi

# Create the temp dir in THIS shell before any `$(create_secure_temp)` subshell
# runs, or each subshell makes its own dir that cleanup_temp never sees. Kept
# below the option parser on purpose: --help and bad options exit without one,
# which a minimal GUI-launch PATH with no mktemp relies on (agent-runtime.test.mjs).
USE_REPO_SCRATCH=false
if [ "${MOE_REPO_SCRATCH:-}" = 1 ] || { [ -z "${MOE_REPO_SCRATCH:-}" ] && [ -f "$HOME/.moe/use-repo-scratch" ]; }; then
    # Wait for project resolution, the worker id and protected interpreter lookup.
    USE_REPO_SCRATCH=true
else
    create_secure_temp >/dev/null
fi

# Validate role
if [[ ! "$ROLE" =~ ^(architect|worker|qa|governor|excellence)$ ]]; then
    echo -e "${RED}Invalid role: $ROLE${NC}"
    echo "Valid roles: architect, worker, qa, governor, excellence"
    exit 1
fi
if [ "$ROLE" = excellence ]; then
    AUTO_CLAIM=false
    NO_LOOP=true
fi

# Detect CLI type from command name. Parse $COMMAND once into a binary + argv array so quoted multi-word paths
# (e.g. "C:\Program Files\claude\claude.exe") AND inline args
# (e.g. "claude --foo") both round-trip correctly. The previous
# `${COMMAND%% *}` would split the first space, mangling either case.
COMMAND_BIN=""
COMMAND_ARGV=()
parse_command_into_argv() {
    local line="$1"
    # The protected gate admits only a bare known CLI; do not run shlex yet.
    if [ "${RUNTIME_PROTECTED:-0}" = 1 ]; then
        COMMAND_BIN="$line"
        COMMAND_ARGV=()
        return 0
    fi
    # A string that names an existing path is one binary, spaces and all
    # ("/opt/my tools/claude"). Same rule as the ps1 twin's
    # Resolve-CommandParts, which splits -Command only when the whole string
    # is not an existing path; shlex below would cut it at every space.
    if [ -e "$line" ]; then
        COMMAND_BIN="$line"
        COMMAND_ARGV=()
        return 0
    fi
    local python_bin="${PYTHON_CMD:-python3}"
    if command -v "$python_bin" &> /dev/null; then
        # \x1f-separated so argv elements containing whitespace survive read.
        # NOT NUL: bash command substitution strips NUL bytes, which merged all
        # tokens and left COMMAND_BIN empty (launch exec'd "" -> ": command not
        # found").
        local parsed
        parsed=$("$python_bin" -c 'import shlex,sys
for t in shlex.split(sys.argv[1], posix=True):
    sys.stdout.write(t + "\x1f")' "$line" 2>/dev/null) || return 1
        COMMAND_ARGV=()
        while IFS= read -r -d $'\x1f' tok; do
            COMMAND_ARGV+=("$tok")
        done <<< "$parsed"
        COMMAND_BIN="${COMMAND_ARGV[0]:-}"
        if [ ${#COMMAND_ARGV[@]} -gt 0 ]; then
            COMMAND_ARGV=("${COMMAND_ARGV[@]:1}")
        fi
        return 0
    fi
    # Fallback if python is unavailable. Strip one layer of surrounding quotes
    # and treat the rest as a single binary path (no extra args). Good enough
    # for the dominant case (`claude` / `codex` / a single quoted path).
    local stripped="$line"
    stripped="${stripped#\"}"
    stripped="${stripped%\"}"
    stripped="${stripped#\'}"
    stripped="${stripped%\'}"
    COMMAND_BIN="$stripped"
    COMMAND_ARGV=()
    return 0
}
parse_command_first_token() {
    # Convenience wrapper that returns just the first token. Used during
    # CLI-type detection before find_python has fully run (the function above
    # tolerates a missing PYTHON_CMD but is overkill for that path).
    parse_command_into_argv "$1"
    printf '%s\n' "$COMMAND_BIN"
}

# Protected agent command: under MOE_RUNTIME_PROTECTED=1 the command can come
# from repository content (settings.agentCommand), so only claude, codex, gemini
# or grok runs, by bare name, resolved by protected_resolve_cli below. Lines are
# byte-identical in moe-agent.ps1. Nothing has registered yet, so a refusal
# clears WORKER_ID: the EXIT trap must deregister nothing.
refuse_protected_agent() { # $1 = the line
    printf '%s\n' "$1" >&2
    WORKER_ID=""
    exit 1
}
protected_path_lookup() { # $1 = name, $2 = project directory, $3 = msys/cygwin extensions (default .exe .cmd)
    local entries entry real ext exts="" project_real
    [ -n "$2" ] || return 1
    project_real=$(cd -- "$2" 2>/dev/null && pwd -P) || return 1
    case "$OSTYPE" in msys*|cygwin*) exts="${3-.exe .cmd}" ;; esac
    IFS=: read -r -a entries <<< "$PATH"
    for entry in "${entries[@]}"; do
        real=$(protected_trusted_dir "$entry" "$project_real") || continue
        for ext in "" $exts; do
            if [ -f "$real/$1$ext" ] && [ -x "$real/$1$ext" ]; then
                printf '%s\n' "$real/$1$ext"
                return 0
            fi
        done
    done
    return 1
}
protected_pin_interpreters() {
    local project project_real="" candidate real exe=""
    case "$OSTYPE" in msys*|cygwin*) exe=".exe" ;; esac
    project=$(normalize_path "$PROJECT")
    if [ -n "$project" ]; then
        project_real=$(cd -- "$project" 2>/dev/null && pwd -P) || project_real=""
    fi
    NODE_CMD=""
    # use_node puts only the pinned file's dir first on PATH, while moe-call.sh and
    # env shebangs look up the NAME node: pin only a file that name resolves to.
    for candidate in "${MOE_NODE_COMMAND:-}" "$HOME/.local/share/moe/node/current/bin/node"; do
        [ -n "$project_real" ] || break
        case "$candidate" in /*) ;; *) continue ;; esac
        case "${candidate##*/}" in node|"node$exe") ;; *) continue ;; esac
        [ -f "$candidate" ] && [ -x "$candidate" ] || continue
        real=$(protected_trusted_dir "${candidate%/*}/" "$project_real") || continue
        NODE_CMD="$real/${candidate##*/}"
        break
    done
    if [ -z "$NODE_CMD" ]; then
        NODE_CMD=$(protected_path_lookup node "$project" "$exe") || refuse_protected_agent "[ERROR] MOE_PROTECTED_INTERPRETER_NOT_FOUND: node was not found on an absolute PATH entry outside the project; refusing to start."
    fi
    use_node
    PYTHON_CMD=$(protected_path_lookup python3 "$project") || refuse_protected_agent "[ERROR] MOE_PROTECTED_INTERPRETER_NOT_FOUND: python3 was not found on an absolute PATH entry outside the project; refusing to start."
    # The only git the wrapper's Node programs may spawn (task-3acf7f79); none found leaves it empty, so they fail closed.
    MOE_PROTECTED_GIT=$(protected_path_lookup git "$project" .exe) || MOE_PROTECTED_GIT=""
    export MOE_PROTECTED_GIT
    PROTECTED_INTERPRETERS_PINNED=1
}
if [ "$RUNTIME_PROTECTED" = 1 ]; then
    case "$COMMAND" in
        claude|codex|gemini|grok|copilot) ;;
        *)
            PROTECTED_SHOWN="${COMMAND//[[:cntrl:]]/?}"
            refuse_protected_agent "[ERROR] MOE_PROTECTED_AGENT_COMMAND_REFUSED: '${PROTECTED_SHOWN:0:200}' is not one of claude, codex, gemini, grok, copilot; the protected runtime runs only these agent CLIs by name. Refusing to start."
            ;;
    esac
fi

CLI_TYPE="claude"
CMD_FIRST=$(parse_command_first_token "$COMMAND")
CMD_BASE=$(basename "$CMD_FIRST")
# Strip Windows extension so `claude.exe` / `codex.cmd` etc. still match.
CMD_BASE="${CMD_BASE%.*}"
if [ "$CMD_BASE" = "codex" ]; then
    CLI_TYPE="codex"
elif [ "$CMD_BASE" = "gemini" ] || [ "$CMD_BASE" = "agy" ]; then
    CLI_TYPE="gemini"
elif [ "$CMD_BASE" = "grok" ]; then
    CLI_TYPE="grok"
elif [ "$CMD_BASE" = "copilot" ]; then
    CLI_TYPE="copilot"
fi
# The seat's worker.type: moe-proxy forwards it on claim_next_task/join_team.
# Replaces an inherited value (a hot reload keeps env). Bash 3.2 has no ${x^^}.
case "$CLI_TYPE" in codex) MOE_WORKER_TYPE=CODEX ;; gemini) MOE_WORKER_TYPE=GEMINI ;; grok) MOE_WORKER_TYPE=GROK ;; copilot) MOE_WORKER_TYPE=COPILOT ;; *) MOE_WORKER_TYPE=CLAUDE ;; esac
export MOE_WORKER_TYPE

# Codex is interactive (TUI) by default only for governors. The TUI stays
# open and disables polling. Run each task in a fresh process, including
# plans, unless the operator explicitly requests --interactive.
if [ "$CLI_TYPE" = codex ] && [ "$ROLE" != governor ] && [ "$INTERACTIVE_REQUESTED" != true ]; then
    CODEX_EXEC=true
fi
CODEX_INTERACTIVE=false
if [ "$CLI_TYPE" = "codex" ] && [ "$CODEX_EXEC" = false ]; then
    CODEX_INTERACTIVE=true
fi
GEMINI_INTERACTIVE=false
if [ "$CLI_TYPE" = "gemini" ] && [ "$GEMINI_EXEC" = false ]; then
    GEMINI_INTERACTIVE=true
fi

# Resolve final INTERACTIVE: explicit --interactive / --no-interactive wins,
# otherwise architect, governor and excellence default to true (the owner
# can ask questions), worker and qa default to false. The
# false default is load-bearing, not cosmetic: the TUI never exits on its own,
# and this wrapper blocks inside the CLI call for its whole lifetime, so an
# interactive worker never reaches the post-flight below -- no session-end
# announce and, worse, no auto-commit+push for a task that reached REVIEW.
if [ -n "$INTERACTIVE_REQUESTED" ]; then
    INTERACTIVE="$INTERACTIVE_REQUESTED"
elif [ "$ROLE" = "architect" ] || [ "$ROLE" = "governor" ] || [ "$ROLE" = excellence ]; then
    INTERACTIVE=true
else
    INTERACTIVE=false
fi
CLAUDE_INTERACTIVE=false
if [ "$CLI_TYPE" = "claude" ] && [ "$INTERACTIVE" = true ]; then
    CLAUDE_INTERACTIVE=true
fi
# Grok follows the claude-style ROLE polarity (architect/governor/excellence TUI, worker/qa
# headless), not the codex/gemini "interactive unless --*-exec" one -- so it is
# computed here, AFTER INTERACTIVE is resolved. --grok-exec forces headless.
GROK_INTERACTIVE=false
if [ "$CLI_TYPE" = "grok" ] && [ "$INTERACTIVE" = true ] && [ "$GROK_EXEC" = false ]; then
    GROK_INTERACTIVE=true
fi
COPILOT_INTERACTIVE=false
if [ "$CLI_TYPE" = "copilot" ] && [ "$INTERACTIVE" = true ]; then
    COPILOT_INTERACTIVE=true
fi

# Auto-detect python3 from common installation locations
find_python() {
    # Actually run --version to filter out the Windows Store shim that resolves
    # via `command -v python3` but errors with "Python was not found" when executed.
    if command -v python3 &> /dev/null && python3 --version &> /dev/null 2>&1; then
        echo "python3"
        return 0
    fi

    local candidates=(
        "/opt/homebrew/bin/python3"                      # Apple Silicon Homebrew
        "/usr/local/bin/python3"                         # Intel Homebrew
        "/usr/bin/python3"                               # System / Xcode CLT
        "/Library/Developer/CommandLineTools/usr/bin/python3"  # Xcode CLT explicit
    )

    for candidate in "${candidates[@]}"; do
        if [ -x "$candidate" ]; then
            echo "$candidate"
            return 0
        fi
    done

    # Windows (Git Bash / MSYS / WSL) -- PEP 397 launcher
    if command -v py &> /dev/null; then
        if py -3 --version &> /dev/null 2>&1; then
            echo "py -3"
            return 0
        fi
    fi

    # Last resort: plain `python` if it reports Python 3.x
    if command -v python &> /dev/null; then
        local py_version
        py_version=$(python --version 2>&1)
        if [[ "$py_version" == *"Python 3."* ]]; then
            echo "python"
            return 0
        fi
    fi

    echo ""
    return 1
}

if [ "$RUNTIME_PROTECTED" = 1 ]; then
    protected_pin_interpreters
else
    PYTHON_CMD=$(find_python)
fi
if [ -z "$PYTHON_CMD" ]; then
    echo -e "${RED}Error: python3 is required but not found${NC}"
    echo "Install Python 3: brew install python3"
    exit 1
fi
echo -e "${GREEN}[OK]${NC} Using python3: $PYTHON_CMD"

# Re-parse $COMMAND now that PYTHON_CMD is resolved, so quoted paths and
# inline args are split correctly via shlex (the initial parse during
# CLI-type detection may have hit the no-python fallback).
parse_command_into_argv "$COMMAND"
if [ -z "$COMMAND_BIN" ]; then
    echo -e "${RED}[ERROR]${NC} Could not parse --command '$COMMAND' into a binary; refusing to launch an empty command."
    exit 1
fi

# Read install path from ~/.moe/config.json
get_moe_install_path() {
    local config_file="$HOME/.moe/config.json"
    if [ ! -f "$config_file" ]; then
        echo ""
        return
    fi
    local install_path
    install_path=$($PYTHON_CMD -c "
import json, sys
try:
    with open(sys.argv[1]) as f:
        config = json.load(f)
    path = config.get('installPath', '')
    if path:
        print(path)
except:
    pass
" "$config_file" 2>/dev/null)
    if [ -z "$install_path" ]; then
        echo ""
        return
    fi
    local canary="$install_path/packages/moe-daemon/dist/index.js"
    if [ ! -f "$canary" ]; then
        echo ""
        return
    fi
    echo "$install_path"
}

# Load project registry
load_registry() {
    local registry_file="$HOME/.moe/projects.json"
    if [ -f "$registry_file" ]; then
        cat "$registry_file"
    else
        echo "[]"
    fi
}

# List projects
if [ "$LIST_PROJECTS" = true ]; then
    echo "Registered Moe projects:"
    echo ""
    registry=$(load_registry)
    if [ "$registry" = "[]" ]; then
        echo "No projects registered."
        echo "Open a project with the JetBrains plugin to register it."
    else
        echo "$registry" | $PYTHON_CMD -c "
import json, sys
data = json.load(sys.stdin)
if not data:
    print('No projects registered.')
else:
    for p in sorted(data, key=lambda x: x.get('lastOpenedAt', ''), reverse=True):
        print(f\"  {p.get('name', 'unnamed')}: {p.get('path', 'no path')}\")
" 2>/dev/null || echo "$registry"
    fi
    exit 0
fi

# Resolve project path
if [ -z "$PROJECT" ]; then
    if [ -n "$PROJECT_NAME" ]; then
        # Look up in registry. Pass PROJECT_NAME via argv to prevent shell->python
        # injection if the name contains single quotes or backslashes.
        registry=$(load_registry)
        PROJECT=$(echo "$registry" | $PYTHON_CMD -c "
import json, sys
data = json.load(sys.stdin)
name = sys.argv[1]
for p in data:
    if p.get('name') == name:
        print(p.get('path', ''))
        sys.exit(0)
sys.exit(1)
" "$PROJECT_NAME" 2>/dev/null)
        if [ -z "$PROJECT" ]; then
            echo -e "${RED}Project not found in registry: $PROJECT_NAME${NC}"
            echo "Use --list-projects to see registered projects."
            exit 1
        fi
    else
        echo -e "${RED}Error: Provide --project or --project-name${NC}"
        echo "Use --list-projects to see registered projects."
        exit 1
    fi
fi

# Normalize path for cross-platform support (Windows paths -> Unix paths)
PROJECT=$(normalize_path "$PROJECT")

# Resolve to absolute path
PROJECT=$(cd "$PROJECT" 2>/dev/null && pwd || echo "$PROJECT")

# Shared policy applies to every resolved project before task claim/model calls.
PROMPT_CACHE_HELPER="$SCRIPT_DIR/prompt-cache.mjs"
# The launch's receipt path and context live in UNEXPORTED shell variables
# (USAGE_RECEIPT_FILE / USAGE_RECEIPT_CONTEXT) and reach only the wrapper's own
# usage helpers, as per-command MOE_USAGE_* prefixes. task-03418dc2 found fixture
# usage from processes a CLI started in 48 live receipts, so no agent CLI, nothing
# the CLI starts and no other wrapper child (the post-flight quality gate
# included) may inherit the pair. ps1 twin: Invoke-MoeUsageHelper.
start_moe_usage_receipt() {
    unset MOE_USAGE_RECEIPT_FILE MOE_USAGE_CONTEXT_JSON USAGE_RECEIPT_FILE USAGE_RECEIPT_CONTEXT
    [ "${MOE_USAGE_REPORTING:-}" != off ] || return 0
    local provider="$1" mode="$2" requested_model="" requested_effort="" prepared="" receipt_file="" receipt_context="" supplied=""
    case "$provider" in
        claude) requested_model="${ITER_MODEL:-${RESOLVED_MODEL:-}}"; requested_effort="${ITER_EFFORT:-max}" ;;
        codex) requested_model="${ITER_CODEX_MODEL:-}"; requested_effort="${ITER_CODEX_EFFORT:-${MOE_CODEX_REASONING_EFFORT:-xhigh}}" ;;
        *) return 0 ;;
    esac
    if ! supplied=$($PYTHON_CMD -c 'import json,sys
keys=["taskId","workerId","role","attemptId","requestedModel","requestedEffort","launchMode"]
print(json.dumps(dict(zip(keys,[v or None for v in sys.argv[1:]]))))' \
        "${PREFLIGHT_TASK_ID:-}" "$WORKER_ID" "$ROLE" "${MOE_ATTEMPT_ID:-}" "$requested_model" "$requested_effort" "$mode" 2>/dev/null); then
        echo '[usage] MOE_USAGE_REPORT_UNAVAILABLE' >&2; return 0
    fi
    prepared=$(MOE_USAGE_CONTEXT_JSON="$supplied" "$NODE_CMD" "$SCRIPT_DIR/usage-session.mjs" "$PROJECT" 2>/dev/null) || prepared=""
    receipt_file=$($PYTHON_CMD -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["context"]["launchId"]; print(d["file"])' "$prepared" 2>/dev/null) || receipt_file=""
    receipt_context=$($PYTHON_CMD -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["context"]))' "$prepared" 2>/dev/null) || receipt_context=""
    if [ -z "$receipt_file" ] || [ -z "$receipt_context" ]; then
        echo '[usage] MOE_USAGE_REPORT_UNAVAILABLE' >&2; return 0
    fi
    USAGE_RECEIPT_FILE="$receipt_file" USAGE_RECEIPT_CONTEXT="$receipt_context"
    # Pending is a launch marker, not measured zero usage or a terminal result.
    MOE_USAGE_RECEIPT_FILE="$USAGE_RECEIPT_FILE" MOE_USAGE_CONTEXT_JSON="$USAGE_RECEIPT_CONTEXT" "$NODE_CMD" "$PROMPT_CACHE_HELPER" usage-start "$provider" >/dev/null || true
}
# End usage receipt helpers.
if [ "$CLI_TYPE" = "claude" ] || [ "$CLI_TYPE" = "codex" ]; then
    parse_command_into_argv "$COMMAND"
    "$NODE_CMD" "$PROMPT_CACHE_HELPER" check "$CLI_TYPE" "$PROJECT" "${COMMAND_ARGV[@]}" || exit 1
fi
if [ ! -d "$PROJECT" ]; then
    echo -e "${RED}Project path not found: $PROJECT${NC}"
    if is_wsl; then
        echo -e "${YELLOW}Note: Running in WSL. Windows paths should be like /mnt/c/Users/...${NC}"
    fi
    exit 1
fi

# Check if project is initialized for Moe
MOE_DIR="$PROJECT/.moe"
if [ ! -d "$MOE_DIR" ]; then
    echo -e "${RED}Project is not initialized for Moe: $PROJECT${NC}"
    echo "Initialize it by opening in JetBrains IDE with Moe plugin, or create .moe folder manually."
    exit 1
fi

# Set environment variables
export MOE_PROJECT_PATH="$PROJECT"
if [ -z "$WORKER_ID" ]; then
    # 8 hex chars (~4 billion space) -- 4 chars (~65K space) collided under
    # simultaneous multi-agent launches from JetBrains.
    SHORT_ID=$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n' | head -c 8)
    WORKER_ID="${ROLE}-${SHORT_ID}"
fi
export MOE_WORKER_ID="$WORKER_ID"
# Windows Python reads UTF-8 files and git output as cp1252: seats get UTF-8 mode unless already set.
: "${PYTHONUTF8:=1}"; export PYTHONUTF8
# On Windows, Python 3.13+ takes an empty stdin (NUL) for a console, and its new prompt then spins forever: seats get the old one, which exits.
: "${PYTHON_BASIC_REPL:=1}"; export PYTHON_BASIC_REPL

# Protected runtime gate, before any MCP config, daemon, proxy RPC or CLI. The
# refusal names the variable, never its value; byte-identical in moe-agent.ps1.
refuse_unprotected_runtime() { # $1 = the variable name
    printf '%b[ERROR]%b %s\n' "$RED" "$NC" "MOE_RUNTIME_PROTECTED_PATH_MISSING: $1 must be an absolute path to an existing file when MOE_RUNTIME_PROTECTED=1; refusing to start." >&2
    # Nothing has registered yet, so the EXIT trap must deregister nothing.
    WORKER_ID=""
    exit 1
}
require_protected_runtime_file() { # $1 = the variable name, $2 = its value
    case "$2" in /*|[A-Za-z]:[\\/]*) [ -f "$2" ] && return 0 ;; esac
    refuse_unprotected_runtime "$1"
}
# A protected CLI runs only from an absolute PATH entry outside the project:
# never an empty, '.' or relative entry (the cwd), nor one whose real path is
# the project or under it (-ef compares inodes, so links and case cannot hide
# it). A manual scan: bash's hash table, aliases and functions never answer.
protected_resolve_cli() { # $1 = the CLI name; sets COMMAND_BIN to its absolute path
    COMMAND_BIN=$(protected_path_lookup "$1" "$PROJECT") || refuse_protected_agent "[ERROR] MOE_PROTECTED_AGENT_CLI_NOT_FOUND: $1 was not found on an absolute PATH entry outside the project; refusing to start."
    COMMAND_ARGV=()
    printf '%s\n' "[INFO] MOE_PROTECTED_AGENT_CLI: $1 -> $COMMAND_BIN"
}
if [ "$RUNTIME_PROTECTED" = 1 ]; then
    require_protected_runtime_file MOE_PROXY_PATH "$PROXY_PATH_OVERRIDE"
    require_protected_runtime_file MOE_DAEMON_PATH "$DAEMON_PATH_OVERRIDE"
    # Gemini mode runs Antigravity only: the trusted lookup takes agy, never the Gemini CLI.
    if [ "$CLI_TYPE" = "gemini" ]; then protected_resolve_cli agy; else protected_resolve_cli "$COMMAND"; fi
fi

# Twin of moe-agent.ps1. Scratch stays with the control project when the CLI
# changes to a task worktree. Only the nested wrapper directory is ephemeral.
if [ "$USE_REPO_SCRATCH" = true ]; then
    seat_temp=$("$NODE_CMD" "$SCRIPT_DIR/moe-agent-scratch.mjs" "$PROJECT" "$WORKER_ID") || { WORKER_ID=""; exit 1; }
    case "$OSTYPE" in msys*|cygwin*) seat_temp=$(cygpath -u "$seat_temp") || { WORKER_ID=""; exit 1; } ;; esac
    if [ -z "$seat_temp" ] || [ ! -d "$seat_temp" ] || ! SECURE_TEMP_DIR=$(mktemp -d "$seat_temp/moe-agent.XXXXXX"); then
        echo 'MOE_AGENT_SCRATCH_FAILED: cannot create the selected project temp directory' >&2
        WORKER_ID=""; exit 1
    fi
    export TEMP="$seat_temp" TMP="$seat_temp" TMPDIR="$seat_temp"
    # Bound Git discovery for plain exports without hiding nested worktrees.
    # Preserve existing limits and avoid growing the list on a hot reload.
    moe_ceiling=${seat_temp%/*/*}
    moe_separator=:
    case "$OSTYPE" in msys*|cygwin*) moe_ceiling=$(cygpath -am "$moe_ceiling") || { WORKER_ID=""; exit 1; }; moe_separator=';' ;; esac
    case "$moe_separator${GIT_CEILING_DIRECTORIES:-}$moe_separator" in
        *"$moe_separator$moe_ceiling$moe_separator"*) ;;
        *) export GIT_CEILING_DIRECTORIES="$moe_ceiling${GIT_CEILING_DIRECTORIES:+$moe_separator$GIT_CEILING_DIRECTORIES}" ;;
    esac
    printf '[OK] Moe agent temp: %s\n' "$seat_temp"
fi

# Twin of Invoke-MoeScratchPrune, for the loop top: once before the first claim
# and once after each CLI run, when no session of this seat is open. It frees the
# build caches and source copies that ended sessions left in the temp folders.
SCRATCH_PRUNED_AT=never
prune_seat_scratch() {
    if [ "$USE_REPO_SCRATCH" != true ] || [ "$SCRATCH_PRUNED_AT" = "$CLI_LAUNCHED_AT" ]; then return 0; fi
    SCRATCH_PRUNED_AT=$CLI_LAUNCHED_AT
    "$NODE_CMD" "$SCRIPT_DIR/moe-agent-scratch.mjs" --prune "$PROJECT" "$WORKER_ID"
}

# serena_ignore_override ROOT -- hand Serena git's own ignore sources (docs/MEMORY.md,
# "Serena startup ignore override"). Serena 1.6's startup .gitignore walk ignores
# .git/info/exclude and core.excludesFile, so it walked every tree they exclude (15-23 min
# on a big one). moe-serena-ignore.mjs keeps a Moe block in ROOT/.serena/project.local.yml
# that turns the walk off; it always exits 0 with one line and fails open, and the launch
# never fails because of it. Opt out: MOE_SERENA_IGNORE_OVERRIDE=0. Twin: Invoke-MoeSerenaIgnoreOverride.
serena_ignore_override() { # $1 = Serena's project root
    local helper="$SCRIPT_DIR/moe-serena-ignore.mjs" line="" rc=0
    if [ ! -f "$helper" ]; then
        printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "MOE_SERENA_IGNORE_SKIPPED: moe-serena-ignore.mjs is missing next to this wrapper; Serena keeps its own .gitignore walk"
        return 0
    fi
    line=$("$NODE_CMD" "$helper" "$1" 2>/dev/null) || rc=$?
    line=${line##*$'\n'}
    if [ "$rc" -ne 0 ] || [ -z "$line" ]; then
        printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "MOE_SERENA_IGNORE_SKIPPED: moe-serena-ignore.mjs gave no result (exit $rc); Serena keeps its own .gitignore walk"
    elif [ "${line#\[OK\] }" != "$line" ]; then
        printf '%b[OK]%b %s\n' "$GREEN" "$NC" "${line#\[OK\] }"
    else
        printf '%s\n' "$line"
    fi
    return 0
}

# True when the global npm bin $1 resolves to an executable file. `command -v`
# also reports a non-executable match, and a rebuild behind `npm link` re-emits
# dist/index.js without the exec bit npm set at install time, so trusting it
# would make every seat RPC fail with a swallowed "Permission denied".
global_bin_runnable() {
    local resolved
    resolved=$(command -v "$1" 2>/dev/null) || return 1
    [ -x "$resolved" ]
}

# Ensure MCP config for Claude Code
ensure_mcp_config() {
    local config_dir="$HOME/.config/claude"
    local config_file="$config_dir/mcp_servers.json"

    # Find moe-proxy command
    PROXY_CMD=""
    PROXY_ARGS=""
    if [ -n "$PROXY_PATH_OVERRIDE" ] && [ -f "$PROXY_PATH_OVERRIDE" ]; then
        PROXY_CMD="$NODE_CMD"
        PROXY_ARGS="$PROXY_PATH_OVERRIDE"
    elif [ "$RUNTIME_PROTECTED" = 1 ]; then
        refuse_unprotected_runtime MOE_PROXY_PATH
    elif global_bin_runnable moe-proxy; then
        PROXY_CMD="moe-proxy"
    else
        PROXY_SCRIPT="$ROOT_DIR/packages/moe-proxy/dist/index.js"
        if [ -f "$PROXY_SCRIPT" ]; then
            PROXY_CMD="$NODE_CMD"
            PROXY_ARGS="$PROXY_SCRIPT"
        else
            # Fall back to global install config
            local global_install
            global_install=$(get_moe_install_path)
            if [ -n "$global_install" ]; then
                PROXY_SCRIPT="$global_install/packages/moe-proxy/dist/index.js"
                if [ -f "$PROXY_SCRIPT" ]; then
                    PROXY_CMD="$NODE_CMD"
                    PROXY_ARGS="$PROXY_SCRIPT"
                fi
            fi
            if [ -z "$PROXY_CMD" ]; then
                echo -e "${YELLOW}[WARN]${NC} moe-proxy not found, MCP config not updated"
                return
            fi
        fi
    fi

    mkdir -p "$config_dir"

    # Resolve the Serena binary (LSP symbol navigation/editing). Pinned to this
    # project below so agents get exact cross-file code intelligence. Empty if not
    # installed -> the python writers skip the serena entry. Override: MOE_SERENA_PATH.
    SERENA_CMD="${MOE_SERENA_PATH:-}"
    if [ -z "$SERENA_CMD" ]; then
        if [ -x "$HOME/.local/bin/serena" ]; then
            SERENA_CMD="$HOME/.local/bin/serena"
        elif command -v serena &> /dev/null; then
            SERENA_CMD="serena"
        fi
    fi

    # Resolve Serena's project root, DECOUPLED from the Moe project root. A
    # multi-repo workspace root (no single language root, e.g. no root go.mod)
    # yields near-empty symbol intelligence from gopls/Serena, so pin Serena at
    # the actual code repo. Resolution order:
    #   1) "serenaProject" in <project>/.moe-agent.json  (per-project, lives with the workspace)
    #   2) $MOE_SERENA_PROJECT                            (ad-hoc / CI override)
    #   3) the Moe project root                           (correct for single-repo projects)
    # Computed ONCE here (where SERENA_CMD is resolved) and exported so the
    # claude/codex/gemini/grok config writers below all see the same value; they read
    # it via argv (their heredocs are quoted, so bash does not interpolate inside).
    SERENA_PROJECT=""
    SERENA_PROJECT_SOURCE="project root"
    local moe_agent_config="$PROJECT/.moe-agent.json"
    if [ -f "$moe_agent_config" ]; then
        SERENA_PROJECT=$($PYTHON_CMD -c "
import json, sys
try:
    with open(sys.argv[1]) as f:
        d = json.load(f)
    print(d.get('serenaProject', ''))
except Exception:
    print('')
" "$moe_agent_config" 2>/dev/null)
        if [ -n "$SERENA_PROJECT" ]; then
            SERENA_PROJECT_SOURCE=".moe-agent.json"
        fi
    fi
    if [ -z "$SERENA_PROJECT" ] && [ -n "${MOE_SERENA_PROJECT:-}" ]; then
        SERENA_PROJECT="$MOE_SERENA_PROJECT"
        SERENA_PROJECT_SOURCE="MOE_SERENA_PROJECT"
    fi
    if [ -n "$SERENA_PROJECT" ] && [ ! -d "$SERENA_PROJECT" ]; then
        echo -e "${YELLOW}[WARN]${NC} Serena project '$SERENA_PROJECT' (from $SERENA_PROJECT_SOURCE) not found; using Moe project root" >&2
        SERENA_PROJECT=""
        SERENA_PROJECT_SOURCE="project root (override not found)"
    fi
    if [ -z "$SERENA_PROJECT" ]; then
        SERENA_PROJECT="$PROJECT"
    fi
    export SERENA_PROJECT
    if [ -n "$SERENA_CMD" ]; then
        echo -e "${GREEN}[OK]${NC} Serena MCP project: $SERENA_PROJECT (source: $SERENA_PROJECT_SOURCE)"
        serena_ignore_override "$SERENA_PROJECT"
    fi

    # Create or update config
    if [ ! -f "$config_file" ]; then
        # Create new config using python for safe JSON generation
        $PYTHON_CMD - "$config_file" "$PROJECT" "$PROXY_CMD" "$PROXY_ARGS" "$SERENA_CMD" "$SERENA_PROJECT" << 'EOF'
import json, sys
config_file = sys.argv[1]
project_path = sys.argv[2]
proxy_cmd = sys.argv[3]
proxy_args = sys.argv[4] if len(sys.argv) > 4 else ""
serena_cmd = sys.argv[5] if len(sys.argv) > 5 else ""
serena_project = sys.argv[6] if len(sys.argv) > 6 else project_path
entry = {'command': proxy_cmd, 'env': {'MOE_PROJECT_PATH': project_path}}
if proxy_args:
    entry['args'] = [proxy_args]
config = {'mcpServers': {'moe': entry}}
if serena_cmd:
    config['mcpServers']['serena'] = {
        'command': serena_cmd,
        'args': ['start-mcp-server', '--context', 'claude-code', '--project', serena_project,
                 '--enable-web-dashboard', 'false', '--enable-gui-log-window', 'false'],
    }
with open(config_file, 'w') as f:
    json.dump(config, f, indent=2)
EOF
        echo -e "${GREEN}[OK]${NC} Created MCP config: $config_file"
    else
        # Update existing config using python3 (pass vars via argv to prevent injection)
        $PYTHON_CMD - "$config_file" "$PROJECT" "$PROXY_CMD" "$PROXY_ARGS" "$SERENA_CMD" "$SERENA_PROJECT" << 'EOF'
import json
import sys

config_file = sys.argv[1]
project_path = sys.argv[2]
proxy_cmd = sys.argv[3]
proxy_args = sys.argv[4] if len(sys.argv) > 4 else ""
serena_cmd = sys.argv[5] if len(sys.argv) > 5 else ""
serena_project = sys.argv[6] if len(sys.argv) > 6 else project_path

try:
    with open(config_file, 'r') as f:
        config = json.load(f)
except:
    config = {}

if 'mcpServers' not in config:
    config['mcpServers'] = {}

entry = {
    'command': proxy_cmd,
    'env': {
        'MOE_PROJECT_PATH': project_path
    }
}
if proxy_args:
    entry['args'] = [proxy_args]
config['mcpServers']['moe'] = entry

if serena_cmd:
    config['mcpServers']['serena'] = {
        'command': serena_cmd,
        'args': ['start-mcp-server', '--context', 'claude-code', '--project', serena_project,
                 '--enable-web-dashboard', 'false', '--enable-gui-log-window', 'false'],
    }
elif 'serena' in config['mcpServers']:
    del config['mcpServers']['serena']

with open(config_file, 'w') as f:
    json.dump(config, f, indent=2)

print(f"[OK] Updated MCP config: {config_file}")
EOF
    fi

    write_project_mcp_json "$PROJECT" "$SERENA_PROJECT"
}

# write_project_mcp_json ROOT SERENA_PROJECT -- ROOT/.mcp.json (the control, or
# the task worktree). Its moe server's MOE_PROJECT_PATH stays the control.
write_project_mcp_json() {
    local root="$1" SERENA_PROJECT="$2"
    # Also write project-level .mcp.json so Claude Code finds MCP tools
    # regardless of working directory or global config issues
    local project_mcp="$root/.mcp.json"
    if [ -n "$PROXY_CMD" ]; then
        $PYTHON_CMD - "$project_mcp" "$PROXY_CMD" "$PROXY_ARGS" "$PROJECT" "$SERENA_CMD" "$SERENA_PROJECT" << 'MCPEOF' || return 1
import json
import sys

project_mcp = sys.argv[1]
proxy_cmd = sys.argv[2]
proxy_args = sys.argv[3] if len(sys.argv) > 3 else ""
project_path = sys.argv[4] if len(sys.argv) > 4 else ""
serena_cmd = sys.argv[5] if len(sys.argv) > 5 else ""
serena_project = sys.argv[6] if len(sys.argv) > 6 else project_path

entry = {
    'command': proxy_cmd,
    'env': {
        'MOE_PROJECT_PATH': project_path
    }
}
if proxy_args:
    entry['args'] = [proxy_args]

config = {'mcpServers': {'moe': entry}}

if serena_cmd:
    config['mcpServers']['serena'] = {
        'command': serena_cmd,
        'args': ['start-mcp-server', '--context', 'claude-code', '--project', serena_project,
                 '--enable-web-dashboard', 'false', '--enable-gui-log-window', 'false'],
    }

with open(project_mcp, 'w') as f:
    json.dump(config, f, indent=2)
print(f"[OK] Wrote project MCP config: {project_mcp}")
MCPEOF
    fi
}

ensure_mcp_config

# For codex: write project-scoped .codex/config.toml instead of global registration
# (write_codex_config ROOT SERENA_PROJECT: ROOT is the control or the task worktree)
write_codex_config() {
    local root="$1" SERENA_PROJECT="$2"
    echo "Writing project-scoped Codex MCP config..."
    CODEX_CONFIG_DIR="$root/.codex"
    CODEX_CONFIG_FILE="$CODEX_CONFIG_DIR/config.toml"
    mkdir -p "$CODEX_CONFIG_DIR" || return 1

    # Determine the proxy command and args for TOML
    TOML_PROXY_CMD=""
    TOML_PROXY_ARGS=""
    if [ -n "$PROXY_ARGS" ]; then
        TOML_PROXY_CMD="$NODE_CMD"
        TOML_PROXY_ARGS="$PROXY_ARGS"
    elif [ -n "$PROXY_CMD" ]; then
        TOML_PROXY_CMD="$PROXY_CMD"
    else
        echo -e "${YELLOW}[WARN]${NC} moe-proxy not found; cannot write Codex MCP config"
    fi

    # Normalize the Serena project path the same way PROJECT is normalized (line
    # ~505) so a raw Windows backslash path from .moe-agent.json/MOE_SERENA_PROJECT
    # becomes a forward-slash path before it lands in the TOML string.
    TOML_SERENA_PROJECT=$(normalize_path "$SERENA_PROJECT")

    if [ -n "$TOML_PROXY_CMD" ]; then
        $PYTHON_CMD - "$CODEX_CONFIG_FILE" "$TOML_PROXY_CMD" "$TOML_PROXY_ARGS" "$PROJECT" "$ROLE" "$SERENA_CMD" "$TOML_SERENA_PROJECT" "${MOE_CODEX_REASONING_EFFORT:-xhigh}" << 'PYEOF' || return 1
import sys, os, re, json

config_file = sys.argv[1]
proxy_cmd = sys.argv[2]
proxy_args = sys.argv[3]
project_path = sys.argv[4]
role = sys.argv[5] if len(sys.argv) > 5 else "worker"
serena_cmd = sys.argv[6] if len(sys.argv) > 6 else ""
serena_project = sys.argv[7] if len(sys.argv) > 7 else project_path
reasoning_effort = sys.argv[8] if len(sys.argv) > 8 else "xhigh"

# Top-level config lines (role instructions + model instructions)
top_level_lines = [
    'model_instructions_file = "agent-instructions.md"',
    'model_reasoning_effort = ' + json.dumps(reasoning_effort),
    'developer_instructions = """You are an agent in the Moe AI Workforce system. Your role is supplied in the private model instructions. You MUST use Moe MCP tools (moe.*) for ALL task operations. Follow the Moe workflow strictly. Never edit .moe/ files directly unless the project\'s CLAUDE.md or AGENTS.md explicitly permits that path."""',
]
top_level_block = "\n".join(top_level_lines)

# Build the moe MCP server TOML block. Emit every string/array value via
# json.dumps -- JSON strings are valid TOML basic strings, so this escapes
# Windows backslashes and embedded quotes instead of injecting raw text into the
# TOML (which a backslash path or a quote would otherwise corrupt).
# Codex's default MCP startup timeout is 30s, which the proxy can exceed while
# it waits for a supervised daemon (re)start to rewrite daemon.json.
try:
    startup_timeout_sec = int(os.environ.get("MOE_CODEX_MCP_STARTUP_TIMEOUT_SEC", "120"))
except ValueError:
    startup_timeout_sec = 120
moe_block_lines = [
    "",
    "[mcp_servers.moe]",
    'command = ' + json.dumps(proxy_cmd),
]
if proxy_args:
    moe_block_lines.append('args = ' + json.dumps([proxy_args]))
moe_block_lines.append('startup_timeout_sec = %d' % startup_timeout_sec)
# codex 0.148+ refuses every MCP tool it deems approval-worthy (no readOnlyHint
# annotation -- every moe.* tool) whenever approval_policy = never meets a
# sandbox: "MCP tool call requires approval, but approval policy is never".
# `approve` pre-approves the server's tools (enum auto | prompt | writes |
# approve, codex 0.147+; older versions ignore the key), so headless seats can
# call start_step under any MOE_CODEX_SANDBOX and TUI seats never see a prompt.
moe_block_lines.append('default_tools_approval_mode = "approve"')
# Cover Moe's 600s blocking polls and the proxy's 660s response budget.
moe_block_lines.append('tool_timeout_sec = 720')
moe_block_lines.extend([
    "",
    "[mcp_servers.moe.env]",
    'MOE_PROJECT_PATH = ' + json.dumps(project_path),
])
# Persist a pre-set daemon host override (WSL cross-boundary runs). The
# discovered-at-runtime case is handled by the post-discovery upsert in the
# main flow -- daemon host probing runs after this writer.
if os.environ.get("MOE_DAEMON_HOST"):
    moe_block_lines.append('MOE_DAEMON_HOST = ' + json.dumps(os.environ["MOE_DAEMON_HOST"]))
moe_block = "\n".join(moe_block_lines)

# Build the serena MCP server TOML block (LSP code intelligence + memory, pinned
# to this project). Empty when Serena isn't installed. Serena needs no .env table.
serena_block = ""
if serena_cmd:
    serena_block = "\n".join([
        "",
        "[mcp_servers.serena]",
        'command = ' + json.dumps(serena_cmd),
        'args = ' + json.dumps(["start-mcp-server", "--context", "codex", "--project", serena_project,
                                 "--enable-web-dashboard", "false", "--enable-gui-log-window", "false"]),
        'default_tools_approval_mode = "approve"',
    ])

if os.path.exists(config_file):
    # Merge: read existing, remove old moe sections and moe-managed top-level keys
    with open(config_file, "r") as f:
        content_str = f.read()

    # Remove old model_instructions_file / model_reasoning_effort lines
    content_str = re.sub(r'^model_instructions_file\s*=.*\n?', '', content_str, flags=re.MULTILINE)
    content_str = re.sub(r'^model_reasoning_effort\s*=.*\n?', '', content_str, flags=re.MULTILINE)

    # Remove old developer_instructions (triple-quoted multi-line)
    content_str = re.sub(r'^developer_instructions\s*=\s*""".*?"""\s*\n?', '', content_str, flags=re.MULTILINE | re.DOTALL)
    # Remove old developer_instructions (single-line)
    content_str = re.sub(r'^developer_instructions\s*=\s*"[^"]*"\s*\n?', '', content_str, flags=re.MULTILINE)

    # Filter out the sections this writer owns and re-emits: [mcp_servers.moe],
    # [mcp_servers.moe.env], [mcp_servers.serena]. Serena SUBtables (e.g.
    # [mcp_servers.serena.tools.*], user-authored per-tool config) are kept while
    # Serena is installed, but must be stripped when it is not: an orphaned
    # [mcp_servers.serena.*] with no parent transport makes codex reject the
    # whole config ("invalid transport in mcp_servers.serena").
    def strips(header):
        if header.startswith("[mcp_servers.moe]") or header.startswith("[mcp_servers.moe.env]"):
            return True
        if header.startswith("[mcp_servers.serena]"):
            return True
        if not serena_cmd and header.startswith("[mcp_servers.serena."):
            return True
        return False

    lines = content_str.splitlines(True)
    cleaned = []
    skip = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("["):
            skip = strips(stripped)
        if not skip:
            cleaned.append(line)

    # Ensure agent-instructions.md is in project_doc_fallback_filenames
    content_str = "".join(cleaned)
    if "project_doc_fallback_filenames" in content_str and "agent-instructions.md" not in content_str:
        content_str = content_str.replace(
            'project_doc_fallback_filenames = ["CLAUDE.md"]',
            'project_doc_fallback_filenames = ["CLAUDE.md", ".codex/agent-instructions.md"]'
        )

    # Safety: if merge produced empty/whitespace-only content, fall back to fresh config
    if not content_str.strip():
        content_str = '# Codex project config (auto-generated by moe-agent)\nproject_doc_fallback_filenames = ["CLAUDE.md", ".codex/agent-instructions.md"]\n'

    # Insert top-level keys BEFORE the first [section] header to keep them at TOML root level
    first_section = re.search(r'^\[', content_str, re.MULTILINE)
    if first_section:
        pos = first_section.start()
        content = content_str[:pos].rstrip() + "\n" + top_level_block + "\n\n" + content_str[pos:].rstrip() + "\n" + moe_block + serena_block + "\n"
    else:
        content = content_str.rstrip() + "\n" + top_level_block + "\n" + moe_block + serena_block + "\n"
else:
    # Create new config
    content = '# Codex project config (auto-generated by moe-agent)\nproject_doc_fallback_filenames = ["CLAUDE.md", ".codex/agent-instructions.md"]\n' + top_level_block + "\n" + moe_block + serena_block + "\n"

with open(config_file, "w") as f:
    f.write(content)
PYEOF

        if [ -f "$CODEX_CONFIG_FILE" ]; then
            echo -e "${GREEN}[OK]${NC} Codex MCP config written to: $CODEX_CONFIG_FILE"
        else
            echo -e "${RED}[ERROR]${NC} Failed to write Codex MCP config"
            return 1
        fi
    fi
}
if [ "$CLI_TYPE" = "codex" ]; then write_codex_config "$PROJECT" "$SERENA_PROJECT" || exit 1; fi

# For gemini: write project-scoped .gemini/settings.json with MCP config
write_gemini_config() {
    local root="$1" SERENA_PROJECT="$2"
    echo "Writing project-scoped Gemini MCP config..."
    GEMINI_CONFIG_DIR="$root/.gemini"
    GEMINI_CONFIG_FILE="$GEMINI_CONFIG_DIR/settings.json"
    mkdir -p "$GEMINI_CONFIG_DIR" || return 1

    if [ -z "$PROXY_CMD" ]; then
        echo -e "${YELLOW}[WARN]${NC} moe-proxy not found; cannot write Gemini MCP config"
    else
        $PYTHON_CMD - "$GEMINI_CONFIG_FILE" "$PROJECT" "$PROXY_CMD" "$PROXY_ARGS" "$SERENA_CMD" "$SERENA_PROJECT" << 'GEMINIEOF' || return 1
import json
import sys

config_file = sys.argv[1]
project_path = sys.argv[2]
proxy_cmd = sys.argv[3]
proxy_args = sys.argv[4] if len(sys.argv) > 4 else ""
serena_cmd = sys.argv[5] if len(sys.argv) > 5 else ""
serena_project = sys.argv[6] if len(sys.argv) > 6 else project_path

# Build the desired moe MCP server entry
moe_entry = {
    'command': proxy_cmd,
    'env': {
        'MOE_PROJECT_PATH': project_path
    }
}
if proxy_args:
    moe_entry['args'] = [proxy_args]

# Merge with existing settings.json if present
try:
    with open(config_file, 'r') as f:
        config = json.load(f)
except (FileNotFoundError, json.JSONDecodeError):
    config = {}

if 'mcpServers' not in config:
    config['mcpServers'] = {}
config['mcpServers']['moe'] = moe_entry

# Serena MCP (LSP code intelligence + memory), pinned to this project. Set/refresh
# when installed; drop a stale entry when it isn't, for parity with the claude writer.
if serena_cmd:
    config['mcpServers']['serena'] = {
        'command': serena_cmd,
        'args': ['start-mcp-server', '--context', 'agent', '--project', serena_project,
                 '--enable-web-dashboard', 'false', '--enable-gui-log-window', 'false'],
    }
elif 'serena' in config.get('mcpServers', {}):
    del config['mcpServers']['serena']

with open(config_file, 'w') as f:
    json.dump(config, f, indent=2)

print(f"[OK] Gemini MCP config written to: {config_file}")
GEMINIEOF

        if [ -f "$GEMINI_CONFIG_FILE" ]; then
            echo -e "${GREEN}[OK]${NC} Gemini MCP config written to: $GEMINI_CONFIG_FILE"
        else
            echo -e "${RED}[ERROR]${NC} Failed to write Gemini MCP config"
            return 1
        fi
    fi
}
if [ "$CLI_TYPE" = "gemini" ]; then write_gemini_config "$PROJECT" "$SERENA_PROJECT" || exit 1; fi

copilot_fatal() {
    local message="$1" args
    printf '[ERROR] %s\n' "$message" >&2
    args=$($PYTHON_CMD -c 'import json,sys; print(json.dumps(dict(channel=sys.argv[1],workerId=sys.argv[2],content="@governors " + sys.argv[2] + ": " + sys.argv[3])))' "${GENERAL_CHANNEL_ID:-general}" "$WORKER_ID" "$message")
    moe_rpc chat_send "$args" >/dev/null 2>&1 || true
    stop_heartbeat_sidecar
    exit 1
}

copilot_log_has() { # $1 = this launch's own log dir, $2 = fixed phrase
    local file
    for file in "$1"/*.log; do
        [ -f "$file" ] && [ ! -L "$file" ] && grep -Fq -- "$2" "$file" 2>/dev/null && return 0
    done
    return 1
}

write_copilot_mcp_config() {
    $PYTHON_CMD - "$1" "$PROJECT" "$PROXY_CMD" "$PROXY_ARGS" "$SERENA_CMD" "$2" "$WORKER_ID" << 'COPILOTEOF'
import json, os, sys
file, project, proxy, arg, serena, root, worker = sys.argv[1:]
env = {'MOE_PROJECT_PATH': project, 'MOE_TOOL_NAME_STYLE': 'underscore', 'MOE_WORKER_ID': worker}
keys = ['MOE_WORKER_TYPE', 'MOE_SESSION_ID', 'MOE_RUNNER_PROCESS_STARTED_AT', 'MOE_RUNNER_HOST', 'MOE_DAEMON_HOST']
pair = ['MOE_ATTEMPT_ID', 'MOE_ATTEMPT_GENERATION']
if all(os.environ.get(k, '').strip() for k in pair):
    keys += pair
env.update({k: os.environ[k] for k in keys if os.environ.get(k, '').strip()})
moe = {'type': 'local', 'command': proxy, 'env': env, 'tools': ['*'], 'timeout': 780000}
if arg:
    moe['args'] = [arg]
servers = {'moe': moe}
if serena and root:
    servers['serena'] = {'type': 'local', 'command': serena, 'tools': ['*'],
        'args': ['start-mcp-server', '--context', 'agent', '--project', root,
                 '--enable-web-dashboard', 'false', '--enable-gui-log-window', 'false']}
with open(file, 'w', encoding='utf-8') as f:
    json.dump({'mcpServers': servers}, f)
COPILOTEOF
}

# Print this seat's `mcp_servers.moe=<inline table>` codex override: the
# [mcp_servers.moe] and [mcp_servers.moe.env] tables of $1 (.codex/config.toml)
# plus, when exported, the seat's execution identity (MOE_SESSION_ID and the
# MOE_ATTEMPT_ID/MOE_ATTEMPT_GENERATION pair, which moe-proxy stamps) and
# MOE_WORKER_TYPE, then MOE_WORKER_ID=$2 and the seat's runner identity
# (MOE_RUNNER_PROCESS_STARTED_AT/MOE_RUNNER_HOST): codex hands an MCP server
# only the env its table names. The override must be a complete server definition:
# codex 0.163 TUI bootstrap rejects a partial dotted one
# (`-c mcp_servers.moe.env.MOE_WORKER_ID=...`) with "account/read failed:
# failed to load workspace requirements (code -32603)", exit 1 before any work.
# The writer above emits every value as one-line TOML, so values are reused
# verbatim. Falls back to the dotted form when the tables are missing.
codex_moe_server_override() {
    $PYTHON_CMD - "$1" "$2" "${3:-false}" << 'PYEOF' 2>/dev/null || printf 'mcp_servers.moe.env.MOE_WORKER_ID=%s' "$2"
import sys, json, os
config_file, worker_id = sys.argv[1], sys.argv[2]
seat_keys = ("MOE_WORKER_ID", "MOE_RUNNER_PROCESS_STARTED_AT", "MOE_RUNNER_HOST")
identity_keys = ("MOE_SESSION_ID", "MOE_ATTEMPT_ID", "MOE_ATTEMPT_GENERATION", "MOE_WORKER_TYPE")
server, env, section = [], [], None
with open(config_file, "r", encoding="utf-8-sig") as f:
    for line in f:
        s = line.strip()
        if s.startswith("["):
            section = s
            continue
        if not s or s.startswith("#") or "=" not in s:
            continue
        key, value = (p.strip() for p in s.split("=", 1))
        if key in seat_keys or key in identity_keys:
            continue
        if section == "[mcp_servers.moe]":
            server.append(key + "=" + value)
        elif section == "[mcp_servers.moe.env]":
            env.append(key + "=" + value)
if not any(p.startswith("command=") for p in server):
    sys.exit(1)
# submit_plan can suggest these tools, but only the wrapper claims the next plan.
if sys.argv[3] == "true":
    server.append('disabled_tools=["moe.claim_next_task","moe.wait_for_task"]')
for key in identity_keys:
    if os.environ.get(key):
        env.append(key + "=" + json.dumps(os.environ[key]))
env.append("MOE_WORKER_ID=" + json.dumps(worker_id))
for key in seat_keys[1:]:
    if os.environ.get(key):
        env.append(key + "=" + json.dumps(os.environ[key]))
print("mcp_servers.moe={" + ",".join(server + ["env={" + ",".join(env) + "}"]) + "}", end="")
PYEOF
}

# Codex skips project-local config on an untrusted account. Forward the other
# launcher-owned values without changing the account's trust settings.
codex_project_overrides() {
    $PYTHON_CMD - "$1" << 'PYEOF'
import re, sys

try:
    with open(sys.argv[1], encoding="utf-8-sig") as f:
        content = f.read()
except (OSError, UnicodeError):
    content = ""

sections = re.split(r"(?m)^[ \t]*(\[[^\n]+\])[ \t]*(?:#.*)?$", content)
overrides = []
for header, body in zip(sections[1::2], sections[2::2]):
    if header != "[mcp_servers.serena]":
        continue
    pairs = re.findall(r"(?m)^[ \t]*(\w+)[ \t]*=[ \t]*(.+)$", body)
    if any(key == "command" for key, _ in pairs):
        overrides.append("mcp_servers.serena={" + ",".join(key + "=" + value.strip() for key, value in pairs) + "}")
    break

instructions = re.search(r'^developer_instructions[ \t]*=[ \t]*"""([^\n]*?)"""', sections[0], re.M)
if instructions and instructions[1]:
    overrides.append("developer_instructions=" + instructions[1])
else:
    print("[WARN] Codex project config has no developer_instructions; mcp_servers.serena and project_doc_fallback_filenames may also be missing.", file=sys.stderr)
fallback = re.search(r"(?m)^project_doc_fallback_filenames[ \t]*=[ \t]*(\[.*\])", sections[0])
if fallback:
    overrides.append("project_doc_fallback_filenames=" + fallback[1])

# Write LF even when Git Bash calls a native Windows Python.
sys.stdout.buffer.write("".join(value + "\n" for value in overrides).encode("utf-8"))
PYEOF
}

# For grok: write project-scoped .grok/config.toml (same [mcp_servers.*] TOML
# shape as codex). Project-level grok config may ONLY carry [mcp_servers.*] /
# [plugins] / [permission] / [mcp] tables -- NO top-level keys -- so this is a
# deliberate duplicate of the codex writer minus its top-level lines, not a
# shared helper (the codex output must stay byte-identical). Grok expands
# ${VAR:-default} inside env/args/command values at load time, so the worker
# id is written as the LITERAL "${MOE_WORKER_ID:-}" (quoted heredoc: bash must
# not expand it) and resolves per grok process, empty for a human running grok
# by hand.
# Grok refuses a project's .grok/config.toml MCP servers until the folder is
# trusted in <GROK_HOME|~/.grok>/trusted_folders.toml -- silently: the servers
# never spawn and the session reports them as "failed to connect" (grok mcp
# doctor says "folder untrusted"). The TUI asks on first open; a headless
# worker never sees that prompt. Grant trust up front; idempotent, a present
# entry is left alone (a `trusted = false` there is a human's decline -- it is
# reported, never overturned). Key format mirrors grok's own writes:
# [folders.'<absolute path>'] -- the path exactly as grok sees its cwd.
grant_grok_folder_trust() {
    local project="${1%/}"
    [ -n "$project" ] || return 0
    # grok keeps its store under GROK_HOME when that is set, else ~/.grok.
    local grok_home="${GROK_HOME:-$HOME/.grok}"
    local trust_file="$grok_home/trusted_folders.toml"
    # Git Bash / MSYS driving a native grok.exe: grok canonicalises --cwd to
    # the Windows form and keys trust on that, not on the /d/... form this
    # shell resolves. WSL and native Unix hosts keep the POSIX path.
    case "$(uname -s 2>/dev/null)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v cygpath >/dev/null 2>&1; then
                project="$(cygpath -w "$project" 2>/dev/null || printf '%s' "$project")"
                project="${project%\\}"
            fi
            ;;
    esac
    case "$project" in
        *"'"*)
            echo -e "${YELLOW}[WARN]${NC} Cannot pre-trust '$project' for grok (quote in path) - accept the trust prompt once in the grok TUI."
            return 0
            ;;
    esac
    if ! mkdir -p "$grok_home" 2>/dev/null; then
        echo -e "${YELLOW}[WARN]${NC} Could not pre-trust the project for grok (cannot create $grok_home)."
        return 0
    fi
    # moe-team.sh launches every role at once and each wrapper runs this
    # pre-flight; serialise the check-then-append with a mkdir lock (portable:
    # macOS ships no flock) so two first launches cannot double-append the
    # table -- grok then fails to parse the file and treats the project as
    # untrusted for good.
    local lock_dir="$trust_file.lock" waited=0
    while ! mkdir "$lock_dir" 2>/dev/null; do
        waited=$((waited + 1))
        if [ "$waited" -gt 100 ]; then
            echo -e "${YELLOW}[WARN]${NC} Could not pre-trust the project for grok (lock $lock_dir held too long)."
            return 0
        fi
        sleep 0.1
    done
    local header="[folders.'$project']"
    if [ -f "$trust_file" ] && grep -qF "$header" "$trust_file"; then
        # Present. `trusted = false` under it is a human's decline in the TUI;
        # do not overturn it silently, but say why grok will refuse.
        if MOE_TRUST_HDR="$header" awk 'BEGIN { h = ENVIRON["MOE_TRUST_HDR"] } index($0, h) == 1 { inblk = 1; next } /^[[:space:]]*\[/ { inblk = 0 } inblk && /^[[:space:]]*trusted[[:space:]]*=[[:space:]]*false/ { found = 1 } END { exit found ? 0 : 1 }' "$trust_file"; then
            echo -e "${YELLOW}[WARN]${NC} grok trust for '$project' was declined in the grok TUI ($trust_file) - grok will not start the project's MCP servers. Set trusted = true there, or accept the prompt in the TUI."
        fi
        rmdir "$lock_dir" 2>/dev/null
        return 0
    fi
    {
        if [ -s "$trust_file" ]; then printf '\n'; fi
        printf "%s\ntrusted = true\ndecided_at = %s\n" "$header" "$(date +%s)"
    } >> "$trust_file" 2>/dev/null || {
        rmdir "$lock_dir" 2>/dev/null
        echo -e "${YELLOW}[WARN]${NC} Could not pre-trust the project for grok (cannot write $trust_file)."
        return 0
    }
    rmdir "$lock_dir" 2>/dev/null
    echo -e "${GREEN}[OK]${NC} Grok folder trust granted: $project"
}

write_grok_config() {
    local root="$1" SERENA_PROJECT="$2"
    echo "Writing project-scoped Grok MCP config..."
    GROK_CONFIG_DIR="$root/.grok"
    GROK_CONFIG_FILE="$GROK_CONFIG_DIR/config.toml"
    mkdir -p "$GROK_CONFIG_DIR" || return 1

    # Determine the proxy command and args for TOML
    TOML_PROXY_CMD=""
    TOML_PROXY_ARGS=""
    if [ -n "$PROXY_ARGS" ]; then
        TOML_PROXY_CMD="$NODE_CMD"
        TOML_PROXY_ARGS="$PROXY_ARGS"
    elif [ -n "$PROXY_CMD" ]; then
        TOML_PROXY_CMD="$PROXY_CMD"
    else
        echo -e "${YELLOW}[WARN]${NC} moe-proxy not found; cannot write Grok MCP config"
    fi

    # Same normalization as the codex writer: a raw Windows backslash path from
    # .moe-agent.json/MOE_SERENA_PROJECT becomes a forward-slash path first.
    TOML_SERENA_PROJECT=$(normalize_path "$SERENA_PROJECT")

    if [ -n "$TOML_PROXY_CMD" ]; then
        $PYTHON_CMD - "$GROK_CONFIG_FILE" "$TOML_PROXY_CMD" "$TOML_PROXY_ARGS" "$PROJECT" "$SERENA_CMD" "$TOML_SERENA_PROJECT" << 'PYEOF' || return 1
import sys, os, re, json

config_file = sys.argv[1]
proxy_cmd = sys.argv[2]
proxy_args = sys.argv[3]
project_path = sys.argv[4]
serena_cmd = sys.argv[5] if len(sys.argv) > 5 else ""
serena_project = sys.argv[6] if len(sys.argv) > 6 else project_path

# Build the moe MCP server TOML block. Every string/array value goes through
# json.dumps -- JSON strings are valid TOML basic strings, so Windows
# backslashes and embedded quotes are escaped instead of corrupting the TOML.
# Grok's MCP startup timeout key is startup_timeout_sec like codex; the proxy
# can wait past a short default while a supervised daemon restarts.
# Digits only (parity with the ps1 writer's ^\d+$ check): anything else keeps 120.
# Digits only, at most nine (the ps1 twin's [int] cast has the same cap, so a
# 20-digit value falls back to the default on both hosts instead of diverging).
_timeout_raw = os.environ.get("MOE_GROK_MCP_STARTUP_TIMEOUT_SEC", "")
startup_timeout_sec = int(_timeout_raw) if (_timeout_raw.isdigit() and len(_timeout_raw) <= 9) else 120
# Per-call timeout on grok's side. Grok's default is 6000s, and a response
# grok fails to decode (seen once on a 68 KB list_tasks result:
# mcp_transport_decode_error, then the call sat for minutes until cancelled
# by hand) is simply lost -- the proxy's own 30s guard only covers daemon
# silence. 120s fails such a call fast so the model retries; the three
# blocking long-polls keep a budget above the daemon's 10-minute park.
_tool_timeout_raw = os.environ.get("MOE_GROK_MCP_TOOL_TIMEOUT_SEC", "")
tool_timeout_sec = int(_tool_timeout_raw) if (_tool_timeout_raw.isdigit() and len(_tool_timeout_raw) <= 9) else 120
moe_block_lines = [
    "",
    "[mcp_servers.moe]",
    'command = ' + json.dumps(proxy_cmd),
]
if proxy_args:
    moe_block_lines.append('args = ' + json.dumps([proxy_args]))
moe_block_lines.append('startup_timeout_sec = %d' % startup_timeout_sec)
moe_block_lines.append('tool_timeout_sec = %d' % tool_timeout_sec)
moe_block_lines.append('tool_timeouts = { moe_wait_for_task = 720, moe_chat_wait = 720, moe_wait_for_resource = 720 }')
moe_block_lines.extend([
    "",
    "[mcp_servers.moe.env]",
    'MOE_PROJECT_PATH = ' + json.dumps(project_path),
    # Literal: grok expands ${MOE_WORKER_ID:-} per process at config load.
    'MOE_WORKER_ID = "${MOE_WORKER_ID:-}"',
    # The same for the runner identity, set for architect/QA/governor seats
    # only; empty (unset, to the proxy) for a worker or a human run.
    'MOE_RUNNER_PROCESS_STARTED_AT = "${MOE_RUNNER_PROCESS_STARTED_AT:-}"',
    'MOE_RUNNER_HOST = "${MOE_RUNNER_HOST:-}"',
    # The seat's execution identity, which moe-proxy stamps onto
    # get_context/start_step/complete_step/complete_task (the attempt pair only on
    # the last three); empty (unset, to the proxy) outside a task.
    'MOE_SESSION_ID = "${MOE_SESSION_ID:-}"',
    'MOE_ATTEMPT_ID = "${MOE_ATTEMPT_ID:-}"',
    'MOE_ATTEMPT_GENERATION = "${MOE_ATTEMPT_GENERATION:-}"',
    # The seat's CLI (the wrapper exports GROK), forwarded on registration.
    'MOE_WORKER_TYPE = "${MOE_WORKER_TYPE:-}"',
    # Grok drops any MCP tool whose name contains a dot (it namespaces tools
    # as <server>__<tool> and validates the result), so the daemon's moe.<name>
    # tools all vanish -- "connected, 0 tools", then "failed to connect"
    # (measured 2026-09-05, grok 1.0.13). The proxy exposes moe_<name> instead
    # and maps it back on tools/call.
    'MOE_TOOL_NAME_STYLE = "underscore"',
])
# Persist a pre-set daemon host override (WSL cross-boundary runs). The
# discovered-at-runtime case is handled by the post-discovery upsert in the
# main flow -- daemon host probing runs after this writer.
if os.environ.get("MOE_DAEMON_HOST"):
    moe_block_lines.append('MOE_DAEMON_HOST = ' + json.dumps(os.environ["MOE_DAEMON_HOST"]))
moe_block = "\n".join(moe_block_lines)

# Serena MCP server block (LSP code intelligence + memory, pinned to this
# project). Empty when Serena isn't installed. Context is the generic "agent".
serena_block = ""
if serena_cmd:
    serena_block = "\n".join([
        "",
        "[mcp_servers.serena]",
        'command = ' + json.dumps(serena_cmd),
        'args = ' + json.dumps(["start-mcp-server", "--context", "agent", "--project", serena_project,
                                 "--enable-web-dashboard", "false", "--enable-gui-log-window", "false"]),
    ])

header = '# Grok project config (auto-generated by moe-agent)\n'

if os.path.exists(config_file):
    # Merge: read existing, drop the sections this writer owns and re-emits
    # ([mcp_servers.moe], [mcp_servers.moe.env], [mcp_servers.serena]); keep
    # every other user section. Serena SUBtables ([mcp_servers.serena.*]) are
    # kept while Serena is installed but stripped when it is not -- an
    # orphaned subtable with no parent transport is an invalid server entry.
    with open(config_file, "r") as f:
        content_str = f.read()

    def strips(header_line):
        if header_line.startswith("[mcp_servers.moe]") or header_line.startswith("[mcp_servers.moe.env]"):
            return True
        if header_line.startswith("[mcp_servers.serena]"):
            return True
        if not serena_cmd and header_line.startswith("[mcp_servers.serena."):
            return True
        return False

    lines = content_str.splitlines(True)
    cleaned = []
    skip = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("["):
            skip = strips(stripped)
        if not skip:
            cleaned.append(line)
    content_str = "".join(cleaned)

    # Safety: if the merge produced empty/whitespace-only content, start fresh.
    if not content_str.strip():
        content_str = header

    # No top-level keys to place, so the managed blocks simply go last (after
    # any user sections). rstrip + "\n" keeps a re-run byte-identical.
    content = content_str.rstrip() + "\n" + moe_block + serena_block + "\n"
else:
    # Create new config
    content = header + moe_block + serena_block + "\n"

with open(config_file, "w") as f:
    f.write(content)
PYEOF

        if [ -f "$GROK_CONFIG_FILE" ]; then
            echo -e "${GREEN}[OK]${NC} Grok MCP config written to: $GROK_CONFIG_FILE"
            grant_grok_folder_trust "$root"
        else
            echo -e "${RED}[ERROR]${NC} Failed to write Grok MCP config"
            return 1
        fi
    fi
}
if [ "$CLI_TYPE" = "grok" ]; then write_grok_config "$PROJECT" "$SERENA_PROJECT" || exit 1; fi

# HTTP /health probe against a daemon endpoint. Used when a PID check cannot
# answer liveness (a Windows daemon's PID is invisible inside WSL), and to ask a
# live daemon which project it serves: once this project's daemon dies, another
# project's daemon can take its port (task-e7f4026a). Exit 0 = healthy, exit 1 =
# unreachable/unhealthy/unparseable. With $3 (the expected project), a 200 or
# 503 reply naming another ABSOLUTE project exits 3 and prints that path (one
# line, at most 300 chars). A relative or missing projectPath cannot be judged.
# Paths compare by moe-proxy's comparableProjectPath (D:\x == D:/x == /mnt/d/x),
# Drive/UNC use a port of comparableProjectPath's collapse rule: drop empty and
# '.' segments; '..' never climbs past the drive or UNC server and share.
# POSIX uses posixpath, never os.path, so Windows python agrees. WSL shares
# strip host/distro, preserving POSIX tail case before /mnt mapping. Bounded:
# 3 s total (the watchdog also covers a trickled reply) and 64 KiB of body.
# Resolve a name once and dial its first address: the /health guard refuses
# a DNS-name Host. IP literals and localhost keep their original request.
probe_daemon_health() {
    local host="$1"
    local port="$2"
    local project="${3:-}"
    $PYTHON_CMD -c '
import ipaddress, json, os, posixpath, re, socket, sys, threading, urllib.error, urllib.request
watchdog = threading.Timer(3, os._exit, (1,))
watchdog.daemon = True
watchdog.start()
WINDOWS = re.compile(r"[A-Za-z]:[\\/]|[\\/]{2}[^\\/]")
def collapse(p, keep):
    kept = []
    for s in p.split("/"):
        if s in ("", "."):
            continue
        if s != "..":
            kept.append(s)
        elif len(kept) > keep:
            kept.pop()
    return "/".join(kept)
def absolute(p):
    return isinstance(p, str) and (bool(WINDOWS.match(p)) or p.startswith("/"))
def comparable(p):
    p = p.strip()
    if WINDOWS.match(p):
        s = p.replace("\\", "/")
        share = re.match(r"//(?:wsl\$|wsl\.localhost)/[^/]+(/.*)?$",
                         s, re.IGNORECASE | re.ASCII)
        if not share:
            unc = s.startswith("//")
            return (("//" if unc else "") + collapse(s, 2 if unc else 1)).lower()
        p = "/" + (share.group(1) or "").lstrip("/")
    p = posixpath.normpath(p)
    m = re.match(r"/mnt/([A-Za-z])(?:/(.*))?$", p)
    return (m.group(1) + ":" + ("/" + m.group(2) if m.group(2) else "")).lower() if m else p
try:
    host = sys.argv[1]
    try:
        ipaddress.ip_address(host[1:-1] if host[:1] == "[" and host[-1:] == "]" else host)
    except ValueError:
        if host.lower() != "localhost":
            address = socket.getaddrinfo(host, None, 0, socket.SOCK_STREAM)[0][4][0]
            host = "[%s]" % address if ":" in address else address
    try:
        r = urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
            "http://%s:%s/health" % (host, sys.argv[2]), timeout=3)
    except urllib.error.HTTPError as e:
        if e.code != 503:
            sys.exit(1)
        r = e
    code = r.getcode()
    body = r.read(65537)
    if len(body) > 65536:
        sys.exit(1)
    d = json.loads(body)
    served = d.get("projectPath")
    if (code in (200, 503) and absolute(served) and absolute(sys.argv[3])
            and comparable(served) != comparable(sys.argv[3])):
        shown = re.sub(r"[\x00-\x1f\x7f]", "?", served)
        sys.stdout.write(shown if len(shown) <= 300 else shown[:300] + "...")
        sys.exit(3)
    sys.exit(0 if code != 503 and d.get("status") == "healthy" else 1)
except Exception:
    sys.exit(1)
' "$host" "$port" "$project" 2>/dev/null
}

# The project as probe_daemon_health compares it. Git Bash/Cygwin spell PROJECT
# /d/..., which no daemon reports; when cygpath fails, pass nothing (unknown)
# rather than refuse this project's own daemon over a spelling.
daemon_identity_project() {
    case "$OSTYPE" in
        msys*|cygwin*) cygpath -m "$PROJECT" 2>/dev/null || true ;;
        *) printf '%s' "$PROJECT" ;;
    esac
}

# A reachable daemon serves another project, so daemon.json is stale. Deletes,
# starts and exports nothing. The three sentences are byte-identical in
# moe-agent.ps1.
refuse_foreign_daemon() { # $1 = host, $2 = port, $3 = served projectPath
    printf '%b[ERROR]%b %s\n' "$RED" "$NC" "MOE_DAEMON_FOREIGN_PROJECT: the daemon at $1:$2 serves $3, not this project ($PROJECT)."
    printf '%s\n' "$DAEMON_INFO is stale: this project's daemon is not running. Start it (the IDE's Restart Daemon, or moe-daemon start --project $PROJECT); it takes the next free port."
    printf '%s\n' "Refusing to register, claim or bridge to another project's daemon."
    exit 1
}

# Default gateway of a NAT-mode WSL distro = the Windows host.
wsl_gateway_host() {
    ip route show default 2>/dev/null | awk '{print $3; exit}'
}

# daemon.json is repository content: read at most 64 KiB + 1 byte and treat a
# larger file like unparseable JSON (python exits non-zero). Same cap as the
# daemon, proxy, IDE plugins and moe-agent.ps1's Read-MoeDaemonJsonText.
daemon_json_field() { # $1 = daemon.json path, $2 = key; prints the value
    $PYTHON_CMD -c 'import json,sys
d=open(sys.argv[1],"rb").read(65537)
if len(d)>65536: sys.exit("daemon.json is larger than 64 KiB")
sys.stdout.write(str(json.loads(d).get(sys.argv[2],"")))' "$1" "$2"
}

# Start daemon if needed
if [ "$NO_START_DAEMON" = false ]; then
    DAEMON_INFO="$MOE_DIR/daemon.json"
    RUNNING=false
    FOREIGN_DAEMON=false

    if [ -f "$DAEMON_INFO" ]; then
        # Try to read PID/port/projectPath from daemon.json
        # NOTE: Uses sys.argv[1] instead of string interpolation to safely handle
        # paths containing single quotes, double quotes, or spaces.
        PID_EXIT_CODE=0
        PID_OUTPUT=$(daemon_json_field "$DAEMON_INFO" pid 2>&1) || PID_EXIT_CODE=$?

        if [ $PID_EXIT_CODE -ne 0 ]; then
            echo -e "${YELLOW}[WARN]${NC} Failed to parse daemon.json: $PID_OUTPUT"
            echo -e "${YELLOW}[WARN]${NC} Will attempt to start a new daemon"
            PID=""
        else
            PID="$PID_OUTPUT"
        fi

        DAEMON_PORT=$(daemon_json_field "$DAEMON_INFO" port 2>/dev/null || echo "")
        DAEMON_PROJECT=$(daemon_json_field "$DAEMON_INFO" projectPath 2>/dev/null || echo "")

        # daemon.json written by a Windows-side daemon while we run under
        # WSL/Linux: its PID is invisible here, so kill -0 would misread a live
        # daemon as stale, delete its discovery file, and spawn a duplicate
        # daemon onto the same .moe/. Detect via the projectPath form and
        # answer liveness over HTTP instead.
        if [[ "$OSTYPE" != "msys" && "$OSTYPE" != "cygwin" && "$DAEMON_PROJECT" =~ ^[A-Za-z]:[\\/] ]]; then
            FOREIGN_DAEMON=true
        fi

        # daemon.json written in another pid namespace (a Docker container, another
        # WSL distro): its pid means nothing here, so kill -0 would misread a live
        # daemon as stale, delete its discovery file and start a duplicate daemon
        # onto the same .moe/. The daemon records pidNamespace (task-da89f620);
        # only the exact pid:[<digits>] form counts, as in its isOtherPidNamespace,
        # and a host with no readable namespace (macOS, Git Bash) counts any such
        # value as another. /health decides: an answer for this project is
        # running, no answer is stale. The drive-letter rule above wins.
        NAMESPACED_DAEMON=false
        DAEMON_PID_NS=$(daemon_json_field "$DAEMON_INFO" pidNamespace 2>/dev/null || echo "")
        PID_NS_FORM='^pid:\[[0-9]{1,20}]$'
        if [ "$FOREIGN_DAEMON" = false ] && [[ "$DAEMON_PID_NS" =~ $PID_NS_FORM ]] \
            && [ "$DAEMON_PID_NS" != "$(readlink /proc/self/ns/pid 2>/dev/null || true)" ]; then
            NAMESPACED_DAEMON=true
        fi

        if [ "$FOREIGN_DAEMON" = true ]; then
            if [ -z "$DAEMON_PORT" ]; then
                echo -e "${RED}[ERROR]${NC} daemon.json (Windows daemon) has no port; cannot probe it from this environment"
                exit 1
            fi
            # Candidate hosts: explicit override, loopback (mirrored networking),
            # then the WSL default gateway (NAT mode: the Windows WSL adapter
            # address, which a daemon started with --host wsl also listens on).
            DAEMON_HOST_CANDIDATES=""
            [ -n "${MOE_DAEMON_HOST:-}" ] && DAEMON_HOST_CANDIDATES="$MOE_DAEMON_HOST"
            DAEMON_HOST_CANDIDATES="$DAEMON_HOST_CANDIDATES 127.0.0.1"
            if is_wsl; then
                GW=$(wsl_gateway_host)
                [ -n "$GW" ] && DAEMON_HOST_CANDIDATES="$DAEMON_HOST_CANDIDATES $GW"
            fi
            for CANDIDATE in $DAEMON_HOST_CANDIDATES; do
                PROBE_RC=0
                SERVED=$(probe_daemon_health "$CANDIDATE" "$DAEMON_PORT" "$(daemon_identity_project)") || PROBE_RC=$?
                if [ "$PROBE_RC" -eq 3 ]; then
                    refuse_foreign_daemon "$CANDIDATE" "$DAEMON_PORT" "$SERVED"
                fi
                if [ "$PROBE_RC" -eq 0 ]; then
                    export MOE_DAEMON_HOST="$CANDIDATE"
                    echo -e "${GREEN}[OK]${NC} Windows-side daemon reachable at $CANDIDATE:$DAEMON_PORT (cross-boundary)"
                    RUNNING=true
                    break
                fi
            done
            if [ "$RUNNING" = false ]; then
                echo -e "${RED}[ERROR]${NC} daemon.json points at a Windows-side daemon ($DAEMON_PROJECT, port $DAEMON_PORT) that is not reachable from here (tried:$DAEMON_HOST_CANDIDATES)."
                echo -e "${YELLOW}Fix options:${NC}"
                echo "  - Restart the daemon listening on loopback plus the WSL adapter: --host wsl (or MOE_BIND_HOST=wsl)"
                echo "  - Allow inbound TCP $DAEMON_PORT from the WSL subnet in Windows Defender Firewall"
                echo "  - Or set MOE_DAEMON_HOST to the address the daemon is reachable at"
                echo "Refusing to touch daemon.json or start a second daemon over the same .moe/."
                echo "If the Windows daemon is genuinely gone, delete $DAEMON_INFO manually and re-run."
                exit 1
            fi
        elif [ "$NAMESPACED_DAEMON" = true ]; then
            PROBE_HOST="${MOE_DAEMON_HOST:-127.0.0.1}"
            PROBE_RC=1
            if [[ "$DAEMON_PORT" =~ ^[0-9]+$ ]]; then
                PROBE_RC=0
                SERVED=$(probe_daemon_health "$PROBE_HOST" "$DAEMON_PORT" "$(daemon_identity_project)") || PROBE_RC=$?
            fi
            if [ "$PROBE_RC" -eq 3 ]; then
                refuse_foreign_daemon "$PROBE_HOST" "$DAEMON_PORT" "$SERVED"
            elif [ "$PROBE_RC" -eq 0 ]; then
                echo -e "${GREEN}[OK]${NC} Daemon reachable at $PROBE_HOST:$DAEMON_PORT (daemon.json from another pid namespace)"
                RUNNING=true
            else
                echo -e "${YELLOW}[INFO]${NC} Stale daemon.json detected (no /health answer at $PROBE_HOST:$DAEMON_PORT from its pid namespace)"
                echo -e "${YELLOW}[INFO]${NC} Cleaning up stale daemon.json..."
                rm -f "$DAEMON_INFO"
            fi
        elif [ -n "$PID" ]; then
            # Validate PID is numeric
            if ! [[ "$PID" =~ ^[0-9]+$ ]]; then
                echo -e "${YELLOW}[WARN]${NC} Invalid PID in daemon.json: '$PID' (not numeric)"
                PID=""
            elif ! kill -0 "$PID" 2>/dev/null; then
                echo -e "${YELLOW}[INFO]${NC} Stale daemon.json detected (PID $PID is not running)"
                echo -e "${YELLOW}[INFO]${NC} Cleaning up stale daemon.json..."
                rm -f "$DAEMON_INFO"
                PID=""
            else
                # A live PID proves a process, not which project it serves.
                if [[ "$DAEMON_PORT" =~ ^[0-9]+$ ]]; then
                    PROBE_HOST="${MOE_DAEMON_HOST:-127.0.0.1}"
                    PROBE_RC=0
                    SERVED=$(probe_daemon_health "$PROBE_HOST" "$DAEMON_PORT" "$(daemon_identity_project)") || PROBE_RC=$?
                    if [ "$PROBE_RC" -eq 3 ]; then
                        refuse_foreign_daemon "$PROBE_HOST" "$DAEMON_PORT" "$SERVED"
                    fi
                fi
                RUNNING=true
            fi
        fi
    fi

    if [ "$RUNNING" = false ]; then
        echo -e "${YELLOW}Starting Moe daemon...${NC}"

        # Find daemon script
        DAEMON_CMD=""
        DAEMON_ARGS=()
        if [ -n "$DAEMON_PATH_OVERRIDE" ] && [ -f "$DAEMON_PATH_OVERRIDE" ]; then
            DAEMON_CMD="$NODE_CMD"
            DAEMON_ARGS=("$DAEMON_PATH_OVERRIDE")
        elif [ "$RUNTIME_PROTECTED" = 1 ]; then
            refuse_unprotected_runtime MOE_DAEMON_PATH
        elif global_bin_runnable moe-daemon; then
            DAEMON_CMD="moe-daemon"
        else
            DAEMON_SCRIPT="$ROOT_DIR/packages/moe-daemon/dist/index.js"
            if [ ! -f "$DAEMON_SCRIPT" ]; then
                # Fall back to global install config
                global_install=$(get_moe_install_path)
                if [ -n "$global_install" ]; then
                    DAEMON_SCRIPT="$global_install/packages/moe-daemon/dist/index.js"
                fi
            fi
            if [ ! -f "$DAEMON_SCRIPT" ]; then
                echo -e "${RED}Daemon not found. Run install-mac.sh first.${NC}"
                exit 1
            fi
            DAEMON_CMD="$NODE_CMD"
            DAEMON_ARGS=("$DAEMON_SCRIPT")
        fi

        # Start daemon in background
        "$DAEMON_CMD" "${DAEMON_ARGS[@]}" start --project "$PROJECT" &
        DAEMON_PID=$!

        # Wait for daemon to be ready (poll for up to 10 seconds)
        MAX_WAIT=10
        WAITED=0
        while [ $WAITED -lt $MAX_WAIT ]; do
            sleep 1
            WAITED=$((WAITED + 1))

            # Check if daemon.json exists and process is running
            if [ -f "$DAEMON_INFO" ]; then
                NEW_PID=$(daemon_json_field "$DAEMON_INFO" pid 2>/dev/null || echo "")
                if [ -n "$NEW_PID" ] && kill -0 "$NEW_PID" 2>/dev/null; then
                    echo -e "${GREEN}[OK]${NC} Daemon started (waited ${WAITED}s)"
                    break
                fi
            fi

            # Check if daemon process died
            if ! kill -0 "$DAEMON_PID" 2>/dev/null; then
                echo -e "${RED}[ERROR]${NC} Daemon process exited unexpectedly"
                exit 1
            fi

            echo -e "${YELLOW}Waiting for daemon... (${WAITED}/${MAX_WAIT}s)${NC}"
        done

        if [ $WAITED -ge $MAX_WAIT ]; then
            echo -e "${RED}[ERROR]${NC} Daemon failed to start within ${MAX_WAIT}s"
            exit 1
        fi
    else
        echo -e "${GREEN}[OK]${NC} Daemon already running"
    fi
fi

# Persist the discovered cross-boundary daemon host into the codex / grok MCP
# config. Both TOML writers run BEFORE daemon host discovery, so a WSL launch
# would otherwise leave [mcp_servers.moe.env] without MOE_DAEMON_HOST and the
# proxy dialing loopback whenever the CLI doesn't forward the wrapper's
# environment to spawned MCP servers. Idempotent; no-op when MOE_DAEMON_HOST is
# unset (same-host daemon) or the config doesn't exist.
DAEMON_HOST_TOML_FILE=""
DAEMON_HOST_TOML_LABEL=""
if [ "$CLI_TYPE" = "codex" ]; then
    DAEMON_HOST_TOML_FILE="$PROJECT/.codex/config.toml"
    DAEMON_HOST_TOML_LABEL="Codex"
elif [ "$CLI_TYPE" = "grok" ]; then
    DAEMON_HOST_TOML_FILE="$PROJECT/.grok/config.toml"
    DAEMON_HOST_TOML_LABEL="Grok"
fi
if [ -n "$DAEMON_HOST_TOML_FILE" ] && [ -n "${MOE_DAEMON_HOST:-}" ] && [ -f "$DAEMON_HOST_TOML_FILE" ]; then
    $PYTHON_CMD - "$DAEMON_HOST_TOML_FILE" "$MOE_DAEMON_HOST" "$DAEMON_HOST_TOML_LABEL" << 'PYEOF'
import sys, re, json

config_file, daemon_host = sys.argv[1], sys.argv[2]
label = sys.argv[3] if len(sys.argv) > 3 else "Codex"
with open(config_file, "r") as f:
    lines = f.read().splitlines(True)

entry = 'MOE_DAEMON_HOST = ' + json.dumps(daemon_host) + "\n"
out, in_env, done = [], False, False
for line in lines:
    stripped = line.strip()
    if stripped.startswith("["):
        if in_env and not done:
            if out and not out[-1].endswith("\n"):
                out[-1] += "\n"
            out.append(entry)
            done = True
        in_env = stripped == "[mcp_servers.moe.env]"
        out.append(line)
        continue
    if in_env and not done and re.match(r'^MOE_DAEMON_HOST\s*=', stripped):
        out.append(entry)
        done = True
        continue
    out.append(line)
if in_env and not done:
    if out and not out[-1].endswith("\n"):
        out[-1] += "\n"
    out.append(entry)
    done = True

if done:
    with open(config_file, "w") as f:
        f.write("".join(out))
    print(f"[OK] {label} MCP config: MOE_DAEMON_HOST={daemon_host}")
PYEOF
fi

# Auto-join role's default team (required for chat_send to accept the workerId)
# If --team not specified, use role-based default name
TEAM_CONTEXT=""
# TEAM_JOINED is the wrapper's view of this seat's membership. It starts false
# and turns true only on a join the daemon answered without an error; while it
# is false, retry_team_join re-runs the join before every claim poll.
TEAM_ID=""
TEAM_JOINED=false
TEAM_JOIN_LAST_ERROR=""
if [ -z "$TEAM" ]; then
    case $ROLE in
        architect) TEAM="Architects" ;;
        worker)    TEAM="Workers" ;;
        qa)        TEAM="QA" ;;
        governor)  TEAM="Governors" ;;
        excellence) TEAM="Excellence" ;;
    esac
fi
if [ -n "$TEAM" ] && [ "$MIGRATION" != true ]; then
    echo -e "${BLUE}Setting up team '$TEAM' for role '$ROLE'...${NC}"

    # Find proxy script
    TEAM_PROXY=""
    if [ -n "$PROXY_ARGS" ]; then
        TEAM_PROXY="$PROXY_ARGS"
    elif [ -n "$PROXY_CMD" ] && [ "$PROXY_CMD" != "$NODE_CMD" ]; then
        # proxy is a standalone binary
        TEAM_PROXY=""
    else
        TEAM_PROXY="$ROOT_DIR/packages/moe-proxy/dist/index.js"
        if [ ! -f "$TEAM_PROXY" ]; then
            global_install=$(get_moe_install_path)
            if [ -n "$global_install" ]; then
                TEAM_PROXY="$global_install/packages/moe-proxy/dist/index.js"
            fi
        fi
    fi

    # Use python to safely construct JSON (prevents injection from special chars in team name).
    # Team creation is idempotent on (name, role). enter_governance strictly requires
    # team.role === 'governor', so the governor role gets a role-bound team. For
    # architect/worker/qa we omit role: a user-supplied $TEAM like "Cordum" should
    # mean ONE shared team across those roles. The mention router falls back to a
    # workerId-substring match for @architects/@workers/@qa when team.role isn't set.
    if [ "$ROLE" = "governor" ]; then
        TEAM_CREATE_JSON=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'name':sys.argv[1],'role':'governor'}))" "$TEAM" 2>/dev/null)
    else
        TEAM_CREATE_JSON=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'name':sys.argv[1]}))" "$TEAM" 2>/dev/null)
    fi
    TEAM_CREATE_RPC=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'moe.create_team','arguments':json.loads(sys.argv[1])}}))" "$TEAM_CREATE_JSON" 2>/dev/null)

    TEAM_RESULT=""
    if [ -n "$TEAM_PROXY" ]; then
        TEAM_RESULT=$(echo "$TEAM_CREATE_RPC" | "$NODE_CMD" "$TEAM_PROXY" 2>/dev/null || true)
    else
        TEAM_RESULT=$(echo "$TEAM_CREATE_RPC" | "$PROXY_CMD" 2>/dev/null || true)
    fi

    if [ -n "$TEAM_RESULT" ]; then
        TEAM_ID=$($PYTHON_CMD -c "
import json, sys
try:
    data = json.loads(sys.stdin.read())
    text = data['result']['content'][0]['text']
    team = json.loads(text)
    print(team['team']['id'])
except:
    pass
" <<< "$TEAM_RESULT" 2>/dev/null || true)

        if [ -n "$TEAM_ID" ]; then
            echo -e "${GREEN}[OK]${NC} Team '$TEAM' ready (id: $TEAM_ID)"

            TEAM_JOIN_JSON=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'teamId':sys.argv[1],'workerId':sys.argv[2]}))" "$TEAM_ID" "$WORKER_ID" 2>/dev/null)
            TEAM_JOIN_RPC=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'jsonrpc':'2.0','id':2,'method':'tools/call','params':{'name':'moe.join_team','arguments':json.loads(sys.argv[1])}}))" "$TEAM_JOIN_JSON" 2>/dev/null)

            # Read the answer. A refused join (e.g. "Team X is full (max N members)")
            # leaves this seat SOLO, and claim_next_task then skips every epic a live
            # worker already holds: the seat reports "no claimable task" while the
            # board is full of work. Never print success blind. Twin: moe-agent.ps1.
            TEAM_JOIN_RESULT=""
            if [ -n "$TEAM_PROXY" ]; then
                TEAM_JOIN_RESULT=$(echo "$TEAM_JOIN_RPC" | "$NODE_CMD" "$TEAM_PROXY" 2>/dev/null || true)
            else
                TEAM_JOIN_RESULT=$(echo "$TEAM_JOIN_RPC" | "$PROXY_CMD" 2>/dev/null || true)
            fi
            TEAM_JOIN_ERROR=$($PYTHON_CMD -c "
import json, sys
err = ''
for line in reversed([l for l in sys.stdin.read().splitlines() if l.strip()]):
    try:
        data = json.loads(line)
    except Exception:
        continue
    e = data.get('error') if isinstance(data, dict) else None
    if e:
        err = (e.get('message') if isinstance(e, dict) else str(e)) or 'unknown error'
    break
print(err)
" <<< "$TEAM_JOIN_RESULT" 2>/dev/null || true)
            if [ -n "$TEAM_JOIN_ERROR" ]; then
                TEAM_JOIN_LAST_ERROR="$TEAM_JOIN_ERROR"
                echo -e "${YELLOW}[WARN]${NC} moe.join_team refused: $TEAM_JOIN_ERROR - this seat has NO team, so claim_next_task skips every epic a live worker already holds. Raise the team's maxSize or free a seat; a claiming seat retries the join before every claim."
            elif [ -z "$TEAM_JOIN_RESULT" ]; then
                TEAM_JOIN_LAST_ERROR="no answer"
                echo -e "${YELLOW}[WARN]${NC} moe.join_team got no answer; team membership is unconfirmed."
            else
                TEAM_JOINED=true
                echo -e "${GREEN}[OK]${NC} Worker $WORKER_ID joined team '$TEAM'"
                TEAM_CONTEXT="You are part of team '$TEAM' (id: $TEAM_ID, role: $ROLE). Team members can work in parallel on the same epic."
            fi
        else
            TEAM_JOIN_LAST_ERROR="no team id in the moe.create_team answer"
            echo -e "${YELLOW}[WARN]${NC} Failed to parse team ID from response"
        fi
    else
        TEAM_JOIN_LAST_ERROR="moe.create_team got no answer"
        echo -e "${YELLOW}[WARN]${NC} Failed to create team '$TEAM'"
    fi
fi

# Determine status filter based on role
case $ROLE in
    architect)
        STATUSES='["PLANNING"]'
        ;;
    worker)
        STATUSES='["WORKING"]'
        ;;
    qa)
        STATUSES='["REVIEW"]'
        ;;
    governor|excellence)
        # Neither role claims tasks. Keep CLAIM_JSON well-defined.
        STATUSES='[]'
        ;;
esac

echo ""
echo -e "${BLUE}================================${NC}"
echo -e "Role:      ${GREEN}$ROLE${NC}"
echo -e "Project:   $PROJECT"
echo -e "WorkerId:  $WORKER_ID"
echo -e "AutoClaim: $AUTO_CLAIM"
if [ -n "$TEAM" ]; then
    echo -e "Team:      ${GREEN}$TEAM${NC}"
fi
echo -e "${BLUE}================================${NC}"
echo ""

# Build claim command
CLAIM_JSON="{\"statuses\":$STATUSES,\"workerId\":\"$WORKER_ID\"}"

# Load role documentation. load_role_doc is re-run every loop iteration: the
# daemon upgrades .moe/roles/ in place (sha-marker convention) while this
# wrapper runs, and a respawned agent must pick up the latest guidance.
# Unchanged file -> identical bytes -> the prompt-cache prefix stays stable.
load_role_doc() {
    for ROLE_DOC_PATH in "$MOE_DIR/roles/$ROLE.md" "$ROOT_DIR/docs/roles/$ROLE.md"; do
        [ -f "$ROLE_DOC_PATH" ] || continue
        ROLE_DOC=$(cat "$ROLE_DOC_PATH") || exit 1
        if [[ "$ROLE_DOC" =~ [^[:space:]] ]]; then return 0; fi
    done
    echo "Missing or blank role guide for $ROLE in $MOE_DIR/roles or $ROOT_DIR/docs/roles." >&2
    exit 1
}

load_role_doc
echo -e "${GREEN}[OK]${NC} Loaded role doc from: $ROLE_DOC_PATH"

# Agent context is no longer auto-injected; role doc + CLAUDE.md cover the same
# ground without duplication. Per-task context comes from <claimed_task_context>.
AGENT_CONTEXT=""

# Read approval mode from project.json (lightweight, no jq dependency)
APPROVAL_MODE=""
PROJECT_JSON="$MOE_DIR/project.json"
if [ -f "$PROJECT_JSON" ]; then
    APPROVAL_MODE=$(grep -o '"approvalMode"[[:space:]]*:[[:space:]]*"[^"]*"' "$PROJECT_JSON" 2>/dev/null | head -1 | sed 's/.*"approvalMode"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/' || true)
    if [ -n "$APPROVAL_MODE" ]; then
        echo -e "${GREEN}[OK]${NC} Approval mode: $APPROVAL_MODE"
    fi
fi

# Read enableAgentTeams from project.json. Subagents are now on by default for
# every Moe role; explicit `false` opts out. Was previously opt-in for workers only.
ENABLE_AGENT_TEAMS="true"
if [ -f "$PROJECT_JSON" ]; then
    RAW=$(grep -o '"enableAgentTeams"[[:space:]]*:[[:space:]]*[a-z]*' "$PROJECT_JSON" 2>/dev/null | head -1 | sed 's/.*:[[:space:]]*//' || true)
    if [ "$RAW" = "false" ]; then
        ENABLE_AGENT_TEAMS="false"
        echo -e "${GREEN}[OK]${NC} Agent Teams: disabled (project.json opt-out)"
    else
        echo -e "${GREEN}[OK]${NC} Agent Teams: enabled"
    fi
fi

# Resolve Claude model for this role.
# Precedence: --model flag -> project.json settings.models.<role> -> per-role default.
# All roles -> Opus 5.6. Override per role via project.json settings.models.{role}.
RESOLVED_MODEL="$MODEL"
if [ -z "$RESOLVED_MODEL" ] && [ -f "$PROJECT_JSON" ] && [ -n "$PYTHON_CMD" ]; then
    RESOLVED_MODEL=$($PYTHON_CMD -c "
import json, sys
try:
    with open(sys.argv[1], 'r', encoding='utf-8') as f:
        d = json.load(f)
    print((d.get('settings', {}).get('models', {}) or {}).get(sys.argv[2], '') or '')
except Exception:
    pass
" "$PROJECT_JSON" "$ROLE" 2>/dev/null || true)
fi
# The EXPLICIT model (--model flag or settings.models.<role>) before the claude
# default is applied: grok is launched with -m ONLY when one of these exists,
# never with the claude-opus-5-6 fallback below.
EXPLICIT_MODEL="$RESOLVED_MODEL"
if [ "$CLI_TYPE" = claude ] && [ -z "$MODEL" ]; then
    case "$EXPLICIT_MODEL" in gpt-*|codex-*) RESOLVED_MODEL=""; EXPLICIT_MODEL="" ;; esac
fi
if [ "$CLI_TYPE" = codex ]; then
    if [ -z "$MODEL" ]; then
        case "$EXPLICIT_MODEL" in claude-*|opus|sonnet|haiku|fable) EXPLICIT_MODEL="" ;; esac
    fi
    case "${MOE_CODEX_REASONING_EFFORT:-}" in
        ''|low|medium|high|xhigh|max|ultra|persistent) ;;
        *) echo 'Invalid MOE_CODEX_REASONING_EFFORT. Use low, medium, high, xhigh, max, ultra or persistent.' >&2; exit 1 ;;
    esac
fi
if [ -z "$RESOLVED_MODEL" ]; then
    # Every role defaults to Opus 5.6 -- matches moe-agent.ps1. Launched with
    # --effort xhigh below (MOE_CLAUDE_DEFAULT_EFFORT) unless the claimed task
    # carries a launch tier.
    # Override per role via project.json settings.models.{role}.
    case "$ROLE" in
        architect) RESOLVED_MODEL="claude-opus-5-6" ;;
        worker)    RESOLVED_MODEL="claude-opus-5-6" ;;
        qa)        RESOLVED_MODEL="claude-opus-5-6" ;;
        governor)  RESOLVED_MODEL="claude-opus-5-6" ;;
        excellence) RESOLVED_MODEL="claude-opus-5-6" ;;
    esac
fi
if [ "$CLI_TYPE" = claude ] && [ -n "$RESOLVED_MODEL" ]; then
    echo -e "${GREEN}[OK]${NC} Model: $RESOLVED_MODEL"
fi

# Load known issues if present
KNOWN_ISSUES=""
KNOWN_ISSUES_PATH="$MOE_DIR/KNOWN_ISSUES.md"
if [ -f "$KNOWN_ISSUES_PATH" ]; then
    KNOWN_ISSUES=$(cat "$KNOWN_ISSUES_PATH")
    echo -e "${GREEN}[OK]${NC} Loaded known issues from: $KNOWN_ISSUES_PATH"
fi

# Skill discovery: the daemon surfaces phase-recommended skills via
# nextAction.recommendedSkill on every MCP response. Skills live on disk under
# .moe/skills/; the agent loads them via its host's Skill tool when relevant.

# Mirror .moe/agents/<name>.md to .claude/agents/<name>.md so Claude Code's
# subagent loader discovers them. Idempotent: only copies files that don't
# already exist in the destination (preserves user customizations); a
# destination another seat creates meanwhile is kept too.
if [ "$ENABLE_AGENT_TEAMS" = "true" ] && [ -d "$MOE_DIR/agents" ]; then
    CLAUDE_AGENTS_DIR="$PROJECT/.claude/agents"
    mkdir -p "$CLAUDE_AGENTS_DIR"
    AGENT_MIRRORED=0
    AGENT_SKIPPED=0
    for src in "$MOE_DIR/agents"/*.md; do
        [ -f "$src" ] || continue
        name=$(basename "$src")
        dest="$CLAUDE_AGENTS_DIR/$name"
        if [ -e "$dest" ]; then
            AGENT_SKIPPED=$((AGENT_SKIPPED + 1))
            continue
        fi
        # Two seats can pass -e together: GNU cp uses O_EXCL for a missing
        # destination, so the loser sees EEXIST while its peer writes the same
        # source. Count that file as kept (task-b6a3d41e).
        if ! AGENT_CP_ERR=$(cp "$src" "$dest" 2>&1); then
            if [ -e "$dest" ]; then
                AGENT_SKIPPED=$((AGENT_SKIPPED + 1))
                continue
            fi
            # A real failure still prints cp's diagnostic and ends pre-flight.
            printf '%s\n' "$AGENT_CP_ERR" >&2
            exit 1
        fi
        AGENT_MIRRORED=$((AGENT_MIRRORED + 1))
    done
    if [ $AGENT_MIRRORED -gt 0 ] || [ $AGENT_SKIPPED -gt 0 ]; then
        echo -e "${GREEN}[OK]${NC} Subagents: mirrored $AGENT_MIRRORED, kept $AGENT_SKIPPED existing (.moe/agents/ -> .claude/agents/)"
    fi
fi

LOOP_ENABLED=false
if [ "$AUTO_CLAIM" = true ] && [ "$POLL_INTERVAL" -gt 0 ] 2>/dev/null; then
    LOOP_ENABLED=true
fi
if [ "$LOOP_REQUESTED" = true ] && [ "$POLL_INTERVAL" -gt 0 ] 2>/dev/null; then
    LOOP_ENABLED=true
fi
if [ "$NO_LOOP" = true ]; then
    LOOP_ENABLED=false
fi
# How long a SINGLE-SHOT wrapper run keeps re-claiming before it gives up and
# exits without launching anything. A looping run does not use this: its outer
# relaunch loop is the wait. Same name and same default in moe-agent.ps1.
MOE_TASKLESS_WAIT_SEC="${MOE_TASKLESS_WAIT_SEC:-300}"
case "$MOE_TASKLESS_WAIT_SEC" in ''|*[!0-9]*) MOE_TASKLESS_WAIT_SEC=300 ;; esac
if [ "$MOE_TASKLESS_WAIT_SEC" -lt 5 ] 2>/dev/null; then MOE_TASKLESS_WAIT_SEC=5; fi
if [ "$MOE_TASKLESS_WAIT_SEC" -gt 600 ] 2>/dev/null; then MOE_TASKLESS_WAIT_SEC=600; fi
MOE_TASKLESS_POLL_SEC=5
if [ "$MOE_TASKLESS_POLL_SEC" -gt "$MOE_TASKLESS_WAIT_SEC" ] 2>/dev/null; then MOE_TASKLESS_POLL_SEC="$MOE_TASKLESS_WAIT_SEC"; fi

# Grok launch mode, printed once (the ps1 twin prints it beside the polling gate).
if [ "$CLI_TYPE" = "grok" ]; then
    if [ "$GROK_INTERACTIVE" = true ]; then
        echo "Grok mode: interactive"
    else
        echo "Grok mode: headless (--prompt-file --yolo)"
    fi
fi
if [ "$CLI_TYPE" = "copilot" ]; then
    if [ "$COPILOT_INTERACTIVE" = true ]; then
        echo "Copilot mode: interactive"
    else
        echo "Copilot mode: headless (stdin prompt)"
    fi
fi
if [ "$CODEX_INTERACTIVE" = true ] || [ "$GEMINI_INTERACTIVE" = true ] || [ "$GROK_INTERACTIVE" = true ] || [ "$COPILOT_INTERACTIVE" = true ]; then
    # Codex / Gemini / Grok TUIs hold a single long-lived REPL session — looping them
    # would just respawn the same TUI on top of the previous one. Claude's
    # interactive mode is fine to loop: each iteration spawns a fresh CLI
    # invocation, so per-task cache replay matches --print mode.
    LOOP_ENABLED=false
    if [ "$NO_LOOP" = false ]; then
        echo "Interactive mode: polling disabled"
    fi
elif [ "$CLAUDE_INTERACTIVE" = true ] && [ "$LOOP_ENABLED" = true ]; then
    echo "Claude interactive mode: polling enabled (each task spawns a fresh TUI)"
fi

if [ "$LOOP_ENABLED" = true ]; then
    echo -e "Polling mode: will check for new tasks every ${POLL_INTERVAL}s after completion (Ctrl+C to stop)"
fi

# Trap SIGINT/SIGTERM to exit cleanly from the loop
# exit 0 triggers the EXIT trap which runs cleanup_temp. An interrupted
# --land-branch migration landed nothing, so it exits 130 instead.
LOOP_RUNNING=true
if [ "$MIGRATION" = true ]; then trap 'exit 130' INT TERM
else trap 'echo ""; echo "Agent stopped."; exit 0' INT TERM; fi

# An externally killed idle/backoff sleep must not end the seat under set -e
# (five seats lost on 2026-10-31). The wrapper's own INT/TERM still stops it:
# Bash runs that trap's exit 0 when sleep returns, before evaluating the ||.
idle_wait() {
    local rc=0
    sleep "$1" || rc=$?
    [ "$rc" -eq 0 ] || echo "[WARN] MOE_IDLE_WAIT_INTERRUPTED: the ${1}s wait ended early (sleep exited $rc); the seat keeps looping." >&2 || true
    return 0
}

# moe_rpc TOOL ARGS_JSON
# Calls an MCP tool via the proxy and prints the tool's result text to stdout.
# Uses TEAM_PROXY / PROXY_CMD resolved earlier. Returns non-zero on failure.
moe_rpc() {
    local tool="$1"
    # NOTE: not "${2:-{}}" — bash ends the brace expansion at the FIRST '}',
    # so with $2 set that form appends a stray '}' to the caller's JSON
    # ('{"a":1}' -> '{"a":1}}'), silently failing every RPC that passes args.
    local args_json="${2:-}"
    if [ -z "$args_json" ]; then args_json='{}'; fi
    local rpc
    rpc=$(PYTHONIOENCODING=utf-8 $PYTHON_CMD -c "
import json, sys
tool = sys.argv[1]
args = json.load(sys.stdin)
if not tool.startswith('moe.'):
    tool = 'moe.' + tool
print(json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':tool,'arguments':args}}))
" "$tool" 2>/dev/null <<< "$args_json") || return 1

    local raw=""
    if [ -n "${TEAM_PROXY:-}" ]; then
        raw=$(echo "$rpc" | MOE_PROJECT_PATH="$PROJECT" "$NODE_CMD" "$TEAM_PROXY" 2>/dev/null) || return 1
    elif [ -n "${PROXY_CMD:-}" ]; then
        raw=$(echo "$rpc" | MOE_PROJECT_PATH="$PROJECT" $PROXY_CMD 2>/dev/null) || return 1
    else
        return 1
    fi

    PYTHONIOENCODING=utf-8 $PYTHON_CMD -c "
import json, sys
raw = sys.stdin.read().strip()
if not raw:
    sys.exit(1)
for line in reversed(raw.split('\n')):
    line = line.strip()
    if not line:
        continue
    try:
        d = json.loads(line)
    except Exception:
        continue
    if 'error' in d:
        sys.stderr.write(json.dumps(d['error']) + '\n')
        sys.exit(1)
    if 'result' in d:
        r = d['result']
        if isinstance(r, dict) and r.get('isError') is True:
            sys.stderr.write('MCP daemon refusal\\n'); sys.exit(1)
        if isinstance(r, dict) and 'content' in r:
            for c in r['content']:
                if c.get('type') == 'text':
                    print(c['text'])
                    sys.exit(0)
        print(json.dumps(r))
        sys.exit(0)
sys.exit(1)
" <<< "$raw"
}

# A wrapper-only read the CLI is never served: a blank MOE_SESSION_ID keeps
# moe-proxy from stamping this session's sessionId, so it mints no receipt.
moe_rpc_unserved() { MOE_SESSION_ID= moe_rpc "$@"; }

# claim_refused_no_team CLAIM_JSON
# 0 when a claim answer is the daemon's NO_TEAM_MEMBERSHIP refusal
# (claimNextTask.ts noTeamMembershipRefusal): the seat is SOLO and every
# claimable candidate sits in an epic+status a live worker already holds.
claim_refused_no_team() {
    [ -n "${1:-}" ] && [ -n "$PYTHON_CMD" ] || return 1
    $PYTHON_CMD -c "
import json, sys
try:
    sys.exit(0 if (json.loads(sys.stdin.read()) or {}).get('code') == 'NO_TEAM_MEMBERSHIP' else 1)
except Exception:
    sys.exit(1)
" <<< "$1" 2>/dev/null
}

# seat_is_teamless: 0 when this claiming seat meant to join a team and has not.
seat_is_teamless() {
    [ -n "$TEAM" ] && [ "$ROLE" != "governor" ] && [ "$TEAM_JOINED" != true ]
}

# retry_team_join [force]
# The startup join is one shot. A seat it left SOLO (the team was full, or the
# daemon did not answer) stayed solo until someone relaunched it: raising the
# team's maxSize or freeing a seat changed nothing, and the seat logged
# "No claimable task ... MOE_TASKLESS_NO_LAUNCH reason=idle" every poll while
# claim_next_task skipped every epic+status a live worker held. So a claiming
# seat re-runs the join (and the create, if that never answered) before each
# claim until the daemon accepts it; join_team is idempotent for a member.
# `force` re-joins even a seat the wrapper believes joined, governors included:
# the daemon may have pruned the seat's record (stale) or left it DEAD (a hot
# reload deregisters), and chat then refuses it as an unknown sender. A join
# re-registers it. Only an answer listing this seat as a member counts.
# Returns 0 once joined. Twin: moe-agent.ps1 Invoke-MoeTeamJoinRetry.
retry_team_join() {
    local force="${1:-}"
    [ "$TEAM_JOINED" = true ] && [ "$force" != force ] && return 0
    [ -n "$TEAM" ] && { [ "$ROLE" != "governor" ] || [ "$force" = force ]; } && [ -n "$PYTHON_CMD" ] || return 1
    local was_joined="$TEAM_JOINED" previous_error="$TEAM_JOIN_LAST_ERROR" failure="" rpc_args rpc_out rpc_rc
    TEAM_JOINED=false
    if [ -z "$TEAM_ID" ]; then
        # enter_governance requires a role-bound governor team (see the startup create).
        rpc_args=$($PYTHON_CMD -c "import json,sys; a={'name':sys.argv[1]}; a.update({'role':'governor'} if sys.argv[2]=='governor' else {}); print(json.dumps(a))" "$TEAM" "$ROLE" 2>/dev/null) || return 1
        if rpc_out=$(moe_rpc create_team "$rpc_args" 2>/dev/null); then
            TEAM_ID=$($PYTHON_CMD -c "
import json, sys
try:
    print(json.loads(sys.stdin.read())['team']['id'])
except Exception:
    pass
" <<< "$rpc_out" 2>/dev/null || true)
            [ -n "$TEAM_ID" ] || failure="no team id in the moe.create_team answer"
        else
            failure="moe.create_team got no answer"
        fi
    fi
    if [ -z "$failure" ]; then
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'teamId':sys.argv[1],'workerId':sys.argv[2]}))" "$TEAM_ID" "$WORKER_ID" 2>/dev/null) || return 1
        # moe_rpc prints the tool's answer on stdout and the JSON-RPC error on stderr.
        rpc_rc=0; rpc_out=$(moe_rpc join_team "$rpc_args" 2>&1) || rpc_rc=$?
        failure=$($PYTHON_CMD -c "
import json, sys
rc, team_id, worker_id = sys.argv[1:4]
raw = sys.stdin.read().strip()
if rc == '0':
    try:
        team = json.loads(raw)['team']
        ok = team['id'] == team_id and isinstance(team['memberIds'], list) and worker_id in team['memberIds']
    except Exception:
        ok = False
    print('' if ok else 'the moe.join_team answer does not list this seat as a member')
    sys.exit(0)
msg = ''
for line in reversed([l for l in raw.splitlines() if l.strip()]):
    try:
        e = json.loads(line)
    except Exception:
        continue
    msg = (e.get('message') if isinstance(e, dict) else str(e)) or ''
    break
print(msg or raw[:200] or 'no answer')
" "$rpc_rc" "$TEAM_ID" "$WORKER_ID" <<< "$rpc_out" 2>/dev/null || echo "unreadable moe.join_team answer")
        if [ -z "$failure" ]; then
            TEAM_JOINED=true
            TEAM_JOIN_LAST_ERROR=""
            TEAM_CONTEXT="You are part of team '$TEAM' (id: $TEAM_ID, role: $ROLE). Team members can work in parallel on the same epic."
            # A healthy seat's forced re-join each pre-flight stays quiet.
            [ "$was_joined" = true ] || echo -e "${GREEN}[OK]${NC} Worker $WORKER_ID joined team '$TEAM' on retry; this seat is no longer teamless."
            return 0
        fi
    fi
    TEAM_JOIN_LAST_ERROR="$failure"
    # A team deleted under the seat: drop its id so the next retry re-creates it by name.
    # The daemon's refusal reads "[NOT_FOUND] Team not found: <id>", so match inside it, not at its start.
    case "$failure" in *"Team not found: "*) TEAM_ID="" ;; esac
    # Warn when the refusal changes, not on every poll: the per-poll banners
    # already name a teamless seat.
    if [ "$failure" != "$previous_error" ]; then
        if [ "$force" = force ]; then
            echo -e "${YELLOW}[WARN]${NC} MOE_SEAT_UNREGISTERED worker=$WORKER_ID team=$TEAM - moe.join_team: $failure; this seat's chat stays unread until a pre-flight join succeeds."
        else
            echo -e "${YELLOW}[WARN]${NC} moe.join_team retry refused: $failure - this seat is still TEAMLESS; the wrapper retries before the next claim."
        fi
    fi
    return 1
}

# Candidate evidence is pinned outside the CLI's mutable context projection.
# Reading the existing store does not claim, repair or write an attempt.
moe_attempt_read() {
    $PYTHON_CMD - "$PROJECT" "$WORKER_ID" "$PREFLIGHT_TASK_ID" "$1" "$2" <<'PY'
import glob,json,os,re,sys
project,worker,task,aid,generation=sys.argv[1:]
try:
    # Raw-text pre-filter, a superset of the taskId match below: a record whose taskId is task
    # carries that string, so a file without it is never parsed (identical results).
    texts=[t for t in (open(p,encoding='utf-8-sig').read() for p in glob.glob(os.path.join(project,'.moe','attempts','*.json'))) if task in t]
    records=[json.loads(t) for t in texts]
    records=[a for a in records if a.get('taskId')==task]
    opened=[a for a in records if a.get('phase')!='closed']
    if len(opened)!=1: raise ValueError('ambiguous or missing open attempt')
    a=opened[0]; g=a.get('generation')
    if a.get('workerId')!=worker or type(g)!=int or not 0<g<=9007199254740991: raise ValueError('identity')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',a.get('id','')): raise ValueError('id')
    if a.get('phase') not in ('running','finalizing'): raise ValueError('phase')
    if aid and (a['id']!=aid or str(g)!=generation): raise ValueError('stale identity')
    print(json.dumps(a))
except Exception as e:
    sys.stderr.write('Attempt identity unavailable: '+str(e)+'\n'); sys.exit(1)
PY
}

# Exported for the CLI's moe-proxy, which stamps the pair onto
# start_step/complete_step/complete_task (CQ-F09, F12a). The
# pair moves together: only an identity verified against the store is kept.
# The same verified record pins its execution profile and plan revision (CQ-V07)
# in PINNED_ATTEMPT_PROFILE / PINNED_ATTEMPT_PLAN_REVISION: never exported, so no
# CLI can set or read them, and reset with the pair. Twin: Set-MoeAttemptIdentity.
pin_attempt_identity() {
    export MOE_ATTEMPT_ID="" MOE_ATTEMPT_GENERATION=""
    unset PINNED_ATTEMPT_PROFILE PINNED_ATTEMPT_PLAN_REVISION
    local pinned tokens attempt_id generation record policy
    tokens=$($PYTHON_CMD -c '
import json,re,sys
c=json.load(sys.stdin); a=c.get("attemptId"); g=c.get("generation")
if a is None and g is None and c.get("alreadyAssigned"): print("resume"); sys.exit(0)
if not isinstance(a,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}",a): sys.exit(1)
if type(g)!=int or not 0<g<=9007199254740991: sys.exit(1)
print(a+" "+str(g))
' <<< "$CLAIM_RESULT") || return 1
    if [ "$tokens" = resume ]; then
        pinned=$(moe_attempt_read "" "") || return 1
        tokens=$($PYTHON_CMD -c 'import json,sys;a=json.load(sys.stdin);print(a["id"]+" "+str(a["generation"]))' <<< "$pinned") || return 1
    fi
    read -r attempt_id generation <<< "$tokens"
    record=$(moe_attempt_read "$attempt_id" "$generation") || return 1
    MOE_ATTEMPT_ID="$attempt_id"; MOE_ATTEMPT_GENERATION="$generation"
    # A missing or malformed snapshot pins nothing: that attempt lands as legacy.
    policy=$($PYTHON_CMD -c '
import json,re,sys
s=json.load(sys.stdin).get("executionPolicySnapshot")
s=s if isinstance(s,dict) else {}
p=s.get("profile"); r=s.get("planRevision")
print(p if isinstance(p,str) and re.fullmatch(r"[a-z][a-z-]{0,31}",p) else "-", r if type(r)==int and 0<r<=9007199254740991 else "-")
' <<< "$record" 2>/dev/null) || policy="- -"
    read -r PINNED_ATTEMPT_PROFILE PINNED_ATTEMPT_PLAN_REVISION <<< "$policy"
    [ "$PINNED_ATTEMPT_PROFILE" != - ] || PINNED_ATTEMPT_PROFILE=""
    [ "$PINNED_ATTEMPT_PLAN_REVISION" != - ] || PINNED_ATTEMPT_PLAN_REVISION=""
}

moe_evidence_rpc() {
    local tool="$1" args="$2" tries="${3:-1}" result n
    local expected="$SECURE_TEMP_DIR/evidence-expected.json" reply="$SECURE_TEMP_DIR/evidence-reply.json"
    printf '%s' "$args" > "$expected" || return 1
    for ((n=1;n<=tries;n++)); do
        if result=$(moe_rpc "$tool" "$args"); then
            printf '%s' "$result" > "$reply" || return 1
            if $PYTHON_CMD - "$tool" "$expected" "$reply" <<'PY'
import json,sys
try:
    tool,p,r=sys.argv[1:]; p=json.load(open(p,encoding='utf-8')); r=json.load(open(r,encoding='utf-8'))
    assert isinstance(r,dict) and r.get('success') is True
    if tool=='finalize_attempt':
        assert r.get('phase')=='closed'
        keys=('taskId','attemptId','generation','outcome','landedRevision'); record=r
    else:
        record=r.get({'record_candidate':'candidate','record_delivery_receipt':'receipt'}.get(tool,'checkRun'))
        keys=[k for k in p if k not in ('workerId','generation')]
        assert isinstance(record,dict) and isinstance(r.get('duplicate'),bool)
    assert all(record.get(k)==p.get(k) and type(record.get(k))==type(p.get(k)) for k in keys)
except Exception:
    sys.exit(1)
PY
            then return 0; fi
            echo "[WARN] $tool invalid payload acknowledgement; not persisted evidence." >&2
        else
            echo "[WARN] $tool transport failure or daemon refusal; not persisted evidence." >&2
        fi
    done
    return 1
}

# protected_entries_json ARGS -- ARGS (today's record_candidate JSON) with protectedEntries
# appended, printed only on a strong landing (strong_landing_task) whose pre-flight context
# declares a non-empty task.executionContract.requiredChecks. The entries are the candidate
# tree's (FROZEN_TREE's) blobs under every definition's configs, scripts and assertionRoots,
# exact {path, oid} in UTF-8 byte order, listed the way the daemon's
# measureRequiredCheckSnapshot lists them ([] for no path, with no git call: ls-tree without
# a pathspec lists the whole tree). Prints nothing and returns 1 otherwise. A tree it cannot
# measure faithfully also prints one [WARN] line: the field is omitted, never invented, so
# qa_approve fails closed (protected-checks-unmeasured). Twin: Get-MoeProtectedEntries.
protected_entries_json() {
    local out rc=0 reason
    strong_landing_task "$LAND_TASK_ID" || return 1
    out=$($PYTHON_CMD -c '
import json,re,subprocess,sys
task,tree,top,args=sys.argv[1:]
try:
    t=json.loads(sys.stdin.buffer.read().decode("utf-8"))["task"]
    assert t["id"]==task
    defs=t["executionContract"]["requiredChecks"]
    assert isinstance(defs,list) and defs
except Exception:
    sys.exit(3)
def unmeasured(reason):
    print(reason); sys.exit(4)
def unsupported(p):
    return (not p or p!=p.strip() or p[0]==chr(0xfeff) or p[-1]==chr(0xfeff) or "\\" in p or chr(0xfffd) in p
            or len(p.encode("utf-16-le"))>1000 or re.search("[\x00-\x1f\x7f]",p) or p[0]=="/"
            or re.match("[A-Za-z]:/",p) or any(s in ("",".","..") for s in p.split("/")))
paths=[]
for d in defs:
    if not isinstance(d,dict): unmeasured("requiredChecks unreadable")
    for k in ("configs","scripts","assertionRoots"):
        v=d.get(k)
        v=[] if v is None else v
        if not isinstance(v,list) or not all(isinstance(p,str) and p for p in v): unmeasured("requiredChecks unreadable")
        for p in v:
            if p not in paths: paths.append(p)
entries=[]
if paths:
    r=subprocess.run(["git","-C",top,"--literal-pathspecs","ls-tree","-r","-z","--full-tree",tree,"--"]+paths,
                     stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    if r.returncode or not r.stdout.endswith(b"\0") and r.stdout: unmeasured("git ls-tree failed")
    for rec in r.stdout.split(b"\0")[:-1]:
        m=re.fullmatch(rb"(100644|100755|120000) blob ([0-9a-f]{40})\t(.+)",rec,re.S)
        if not m: unmeasured("non-blob entry")
        try: p=m.group(3).decode("utf-8")
        except UnicodeDecodeError: unmeasured("unsupported path")
        if unsupported(p): unmeasured("unsupported path")
        entries.append({"path":p,"oid":m.group(2).decode("ascii")})
    if len(entries)>2000: unmeasured("more than 2000 entries")
entries.sort(key=lambda e:e["path"].encode("utf-8"))
a=json.loads(args); a["protectedEntries"]=entries
print(json.dumps(a))
' "$LAND_TASK_ID" "$FROZEN_TREE" "$MOE_TOP" "$1" 2>/dev/null <<< "${PREFLIGHT_CONTEXT:-}") || rc=$?
    if [ "$rc" = 0 ] && [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
    [ "$rc" != 3 ] || return 1
    reason="git ls-tree failed"; [ "$rc" != 4 ] || [ -z "$out" ] || reason="$out"
    printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "record_candidate: the protected check files of task $LAND_TASK_ID were not measured on tree $FROZEN_TREE ($reason); the candidate is recorded without protectedEntries, so qa_approve will report protected-checks-unmeasured." >&2
    return 1
}

# Candidate evidence needs this seat's CURRENT attempt. When the pinned attempt is
# missing, closed or superseded by another claim, or parked, no gate result can
# be bound to it: GATE_EVIDENCE_UNAVAILABLE tells the landing to park the frozen
# bytes without running the gate and without announcing a gate failure.
record_candidate_rpc() {
    local args detail measured
    GATE_EVIDENCE_UNAVAILABLE=false; GATE_EVIDENCE_DETAIL=""
    if [ -z "$MOE_ATTEMPT_ID" ] || [ -z "$MOE_ATTEMPT_GENERATION" ]; then
        GATE_EVIDENCE_UNAVAILABLE=true; GATE_EVIDENCE_DETAIL="no pinned attempt identity"; return 1
    fi
    if ! detail=$(moe_attempt_read "$MOE_ATTEMPT_ID" "$MOE_ATTEMPT_GENERATION" 2>&1 >/dev/null); then
        GATE_EVIDENCE_UNAVAILABLE=true; GATE_EVIDENCE_DETAIL="${detail:-attempt not current}"; return 1
    fi
    args=$($PYTHON_CMD -c '
import json,sys
t,a,g,w,c,b,s,r=sys.argv[1:]
print(json.dumps(dict(taskId=t,attemptId=a,generation=int(g),workerId=w,id=c,baseRevision=b,treeSha=s,deliveryTarget=r)))
' "$LAND_TASK_ID" "$MOE_ATTEMPT_ID" "$MOE_ATTEMPT_GENERATION" "$WORKER_ID" "$FROZEN_CANDIDATE_ID" "$FROZEN_BASE_REVISION" "$FROZEN_TREE" "refs/heads/$LAND_BRANCH") || return 1
    # The strong profile's protected check files (task-ee10405f); every other landing keeps args.
    measured=$(protected_entries_json "$args") && args="$measured"
    moe_evidence_rpc record_candidate "$args" && return 0
    # A claim can supersede the attempt between the read above and the RPC.
    if ! detail=$(moe_attempt_read "$MOE_ATTEMPT_ID" "$MOE_ATTEMPT_GENERATION" 2>&1 >/dev/null); then
        GATE_EVIDENCE_UNAVAILABLE=true; GATE_EVIDENCE_DETAIL="${detail:-attempt not current}"
    fi
    return 1
}

record_check_run_rpc() {
    local args
    args=$($PYTHON_CMD - "$FROZEN_CANDIDATE_ID" "$FROZEN_TREE" "$QUALITY_GATE" "$GATE_RC" "$MOE_RUNNER_ID" "$GATE_CHECK_ID" "$GATE_LOG" "$WORKER_ID" "${GATE_OUTCOME:-}" <<'PY'
import json,sys
c,t,command,rc,runner,cid,log,worker,outcome=sys.argv[1:]
with open(log,'rb') as f:
    f.seek(0,2); f.seek(max(0,f.tell()-16384)); b=f.read(16384)
while b and b[0]&0xc0==0x80: b=b[1:]
tail=b.decode('utf-8','replace').encode('utf-8')[-16384:].decode('utf-8','ignore')
run=dict(id=cid,candidateId=c,treeSha=t,command=command,exitCode=int(rc),
    runnerId=runner,source='runner-observed',outputTail=tail,workerId=worker)
if outcome: run['outcome']=outcome
print(json.dumps(run))
PY
    ) || return 1
    moe_evidence_rpc record_check_run "$args"
}

# The post-flight acknowledges only this seat's own FINALIZING attempt, under the
# identity pinned at claim time. A closed, running, reconciling, missing or
# no-longer-matching attempt is nothing to acknowledge: no RPC, and the loop
# goes on. A finalizing attempt with no pinned identity is never acknowledged,
# and it stops the loop, as an exhausted acknowledgement does: the daemon
# refuses this seat's next claim while an attempt of it is finalizing.
finalize_attempt_rpc() {
    [ "$ROLE" = worker ] && [ -n "${PREFLIGHT_TASK_ID:-}" ] || return 0
    local outcome="$1" sha="${2:-}" phase ids args
    if [ -z "${MOE_ATTEMPT_ID:-}" ] || [ -z "${MOE_ATTEMPT_GENERATION:-}" ]; then
        ids=$(moe_seat_finalizing_attempts) || ids=""
        if [ -n "$ids" ]; then
            echo "[WARN] finalize refused: finalizing attempt $ids on task $PREFLIGHT_TASK_ID has no pinned identity; not acknowledging." >&2
            return 1
        fi
        echo "[finalize] no finalizing attempt for this seat on task $PREFLIGHT_TASK_ID; nothing to acknowledge."
        return 0
    fi
    phase=$(moe_pinned_attempt_phase)
    case "$phase" in
        finalizing) ;;
        closed|running) return 0 ;;
        *) echo "[finalize] no finalizing attempt for this seat on task $PREFLIGHT_TASK_ID; nothing to acknowledge."; return 0 ;;
    esac
    args=$(finalize_args "$PREFLIGHT_TASK_ID" "$MOE_ATTEMPT_ID" "$MOE_ATTEMPT_GENERATION" "$WORKER_ID" "$outcome" "$sha") || return 1
    if moe_evidence_rpc finalize_attempt "$args" 3; then return 0; fi
    echo "[WARN] finalize_attempt acknowledgement exhausted; stopping new-task loop (no repeated Git effect)." >&2
    return 1
}

# finalize_args TASK ATTEMPT GENERATION WORKER OUTCOME [SHA] -- finalize_attempt's
# payload. unlanded (WT-11) adds landedRevision null, MOE_UNLANDED_REASON, the
# NUL-separated MOE_UNLANDED_PATHS (safe relative paths, deduped, at most 500),
# LAND_RESCUE_REF and MOE_UNLANDED_TIP (null when unset). Twin: Send-MoeFinalize.
finalize_args() {
    $PYTHON_CMD - "$1" "$2" "$3" "$4" "$5" "${6:-}" "$MOE_RUNNER_ID" "${MOE_UNLANDED_REASON:-}" "${MOE_UNLANDED_PATHS:-}" \
        "${LAND_RESCUE_REF:-}" "${MOE_UNLANDED_TIP:-}" <<'PY'
import json,re,sys
t,a,g,w,o,s,r,why,pf,rescue,tip=sys.argv[1:]
p=dict(taskId=t,attemptId=a,generation=int(g),workerId=w,runnerId=r,outcome=o)
if o=='landed': p['landedRevision']=s
if o=='unlanded':
    paths=[]
    try: raw=open(pf,'rb').read().split(b'\0') if pf else []
    except OSError: raw=[]
    for x in raw:
        try: x=x.decode('utf-8')
        except UnicodeDecodeError: continue
        if x and x not in paths and not re.search(r'[\\\x00-\x1f\x7f]',x) and all(q not in ('','.','..') for q in x.split('/')): paths.append(x)
    p.update(landedRevision=None,unlandedReason=why,conflictPaths=paths[:500],rescueRef=rescue,targetTip=tip or None)
print(json.dumps(p))
PY
}

# Phase of the pinned attempt record; "mismatch" when the file is missing,
# unreadable or no longer carries this seat's exact identity. Optional
# ATTEMPT_ID TASK_ID GENERATION WORKER name an identity pinned elsewhere (a
# receipt journal, whose worker may be another seat).
moe_pinned_attempt_phase() {
    $PYTHON_CMD - "$PROJECT" "${1:-$MOE_ATTEMPT_ID}" "${2:-$PREFLIGHT_TASK_ID}" "${4:-$WORKER_ID}" "${3:-$MOE_ATTEMPT_GENERATION}" <<'PY' 2>/dev/null || echo mismatch
import json,os,sys
project,aid,task,worker,generation=sys.argv[1:]
try:
    a=json.load(open(os.path.join(project,'.moe','attempts',aid+'.json'),encoding='utf-8-sig'))
    g=a.get('generation')
    same=a.get('id')==aid and a.get('taskId')==task and a.get('workerId')==worker and type(g)==int and str(g)==generation
    print(a['phase'] if same and isinstance(a.get('phase'),str) else 'mismatch')
except Exception:
    print('mismatch')
PY
}

# This seat's finalizing attempts on the task (space-separated ids). A sibling
# file that cannot be parsed is skipped, never fatal.
moe_seat_finalizing_attempts() {
    $PYTHON_CMD - "$PROJECT" "$PREFLIGHT_TASK_ID" "$WORKER_ID" <<'PY'
import glob,json,os,sys
project,task,worker=sys.argv[1:]
ids=[]
for p in sorted(glob.glob(os.path.join(project,'.moe','attempts','*.json'))):
    try:
        t=open(p,encoding='utf-8-sig').read()
        if task not in t or worker not in t: continue   # raw-text pre-filter, a superset of the match below
        a=json.loads(t)
    except Exception:
        continue
    if isinstance(a,dict) and a.get('taskId')==task and a.get('workerId')==worker and a.get('phase')=='finalizing':
        ids.append(str(a.get('id')))
print(' '.join(ids))
PY
}

# moe_reattach TASK_ID ATTEMPT_ID GENERATION -- a daemon restart parked this
# seat's attempt in `reconciling`: present its id and generation with THIS
# process's identity so it runs again instead of being given up after the
# reconcile window. 0 running again; 1 refused, which never heals (the same
# values are refused again), so callers stop asking; 2 no usable answer, ask
# again later. One line either way, and it never fails its caller.
# Twin: Invoke-MoeReattach.
moe_reattach() {
    local args out rc=0 verdict
    args=$($PYTHON_CMD -c 'import json,sys;t,a,g,w,r,p,h=sys.argv[1:];print(json.dumps(dict(taskId=t,workerId=w,runnerId=r,attemptId=a,generation=int(g),processStartedAt=p,host=h)))' \
        "$1" "$2" "$3" "$WORKER_ID" "$MOE_RUNNER_ID" "$MOE_PROCESS_STARTED_AT" "$MOE_HOST" 2>/dev/null) || return 2
    out=$(moe_rpc reattach_attempt "$args" 2>&1) || rc=$?
    verdict=$($PYTHON_CMD -c '
import json,sys
rc,out=sys.argv[1:]
try: d=json.loads(out)
except Exception: d=None
d=d if isinstance(d,dict) else {}
data=d.get("data") if isinstance(d.get("data"),dict) else {}
if rc=="0" and d.get("success") is True and d.get("phase")=="running": print("running")
elif rc!="0" and data.get("codeName"): print("refused "+str(data["codeName"]))
else: print("none")
' "$rc" "$out" 2>/dev/null) || verdict=none
    case "$verdict" in
        running) echo -e "${GREEN}[reattach]${NC} attempt $2 (generation $3) on task $1 is running again after a daemon restart."; return 0 ;;
        refused\ *) echo -e "${YELLOW}[reattach]${NC} moe.reattach_attempt refused for attempt $2 (${verdict#refused }); not retrying it."; return 1 ;;
    esac
    echo -e "${YELLOW}[WARN]${NC} moe.reattach_attempt got no answer for attempt $2; retrying later."
    return 2
}

# The main loop's half, for what the sidecar cannot see: the pre-flight (a
# restart between two sessions leaves a resumed attempt parked, and the pin
# would fail closed on it) and the moment the CLI exits (a restart inside a
# session that ended before the sidecar's next ping). Every attempt this seat
# owns in `reconciling` is reattached once; a refusal is remembered for the life
# of this wrapper. ATTEMPT_ID (the sidecar's) reads that one record instead of
# scanning them all. Twin: Invoke-MoeReattachOwnAttempts.
MOE_REATTACH_REFUSED=" "
reattach_own_attempts() {
    [ -n "$MOE_PROCESS_STARTED_AT" ] && [ -n "$PYTHON_CMD" ] || return 0
    local parked tid aid gen rc
    parked=$($PYTHON_CMD - "$PROJECT" "$WORKER_ID" "${1:-}" <<'PY' 2>/dev/null
import glob,json,os,re,sys
project,worker,only=sys.argv[1:]
safe=lambda v: isinstance(v,str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}',v)
attempts=os.path.join(project,'.moe','attempts')
for p in [os.path.join(attempts,only+'.json')] if safe(only) else sorted(glob.glob(os.path.join(attempts,'*.json'))):
    try:
        t=open(p,encoding='utf-8-sig').read()
        if worker not in t: continue   # raw-text pre-filter, a superset of the workerId match below
        a=json.loads(t)
        g=a.get('generation')
        if a.get('workerId')==worker and a.get('phase')=='reconciling' and type(g)==int and 0<g<=9007199254740991 and safe(a.get('id')) and safe(a.get('taskId')):
            print(a['taskId'],a['id'],g)
    except Exception:
        continue
PY
    ) || return 0
    while read -r tid aid gen; do
        [ -n "$gen" ] || continue
        case "$MOE_REATTACH_REFUSED" in *" $aid "*) continue ;; esac
        rc=0; moe_reattach "$tid" "$aid" "$gen" || rc=$?
        [ "$rc" -ne 1 ] || MOE_REATTACH_REFUSED="$MOE_REATTACH_REFUSED$aid "
    done <<< "$parked"
    return 0
}

# The CLI invocation below blocks this process for the CLI's entire runtime
# with no interleaved activity of our own. moe-proxy opens a fresh connection
# per RPC call rather than holding one for the CLI's lifetime, so the
# daemon's ONLY liveness signal is "did this worker call a moe.* tool
# recently." A long silent local step (a build, a full test run) can go quiet
# longer than the 30-min REVIEW self-heal window even while the CLI is very
# much still running and about to call qa_approve/qa_reject — the self-heal
# then yanks the task out from under a live session. This sidecar pings
# moe.heartbeat on a timer from a background subshell (inherits moe_rpc and
# every resolved proxy/project variable, so no separate resolution needed) so
# a genuinely-alive-but-quiet session keeps its task. Runs for the whole CLI
# lifetime (24h default via MOE_HEARTBEAT_MAX_DURATION_SEC, and it stops when
# this wrapper process is gone). The old 2h ceiling silently ended the
# heartbeat under every long LIVE session; measured 2026-09-06, architects'
# lastActivityAt froze at exactly launch+2h and a governor seat was deleted by
# the stale sweep while its CLI was running. The daemon never auto-releases
# WORKING/PLANNING on idle, so a longer heartbeat defeats nothing.
HEARTBEAT_PID=""
start_heartbeat_sidecar() {
    local worker_id="$1"
    if [ "${MOE_DISABLE_HEARTBEAT:-}" = "1" ]; then return; fi
    # Never overwrite ownership of a helper whose bounded stop timed out.
    if [ -n "$HEARTBEAT_PID" ]; then
        stop_heartbeat_sidecar
        if [ -n "$HEARTBEAT_PID" ]; then return; fi
    fi
    local interval_sec="${MOE_HEARTBEAT_INTERVAL_SEC:-60}"
    local max_duration_sec="${MOE_HEARTBEAT_MAX_DURATION_SEC:-86400}"
    local wrapper_pid=$$
    (
        set +e
        noted=" "
        end_time=$(( $(date +%s) + max_duration_sec ))
        while [ "$(date +%s)" -lt "$end_time" ]; do
            sleep "$interval_sec"
            # The wrapper that owns this job is gone: stop heartbeating for a dead seat.
            kill -0 "$wrapper_pid" 2>/dev/null || break
            # Mid-run usage of the leased account, so the next lease sees a
            # window crossing the switch percent before this run ends.
            [ -z "$ACCOUNT_LEASED_ID" ] || report_account_sample
            reply=$(moe_rpc "heartbeat" "{\"workerId\":\"$worker_id\"}" 2>/dev/null) || continue
            # A daemon restart parked this seat's attempt: the one the wrapper
            # pinned at claim time, or one the agent claimed inside its session
            # (moe-proxy stamps that claim with this wrapper's identity). Reattach
            # the attempt the answer names, with the generation its record
            # carries (the answer has none); the daemon's identity check decides
            # whether it is this process's. Any other reason, or no identity to
            # present, names nothing this process may reattach: say so once. A
            # refusal never heals, so it is not asked again on every later ping.
            case "$reply" in *reattachRequired*) ;; *) continue ;; esac
            ask=$($PYTHON_CMD -c 'import json,sys;d=json.loads(sys.stdin.read());print(str(d.get("reason") or "?")+" "+str(d.get("attemptId") or ""))' <<< "$reply" 2>/dev/null) || continue
            reason="${ask%% *}"
            if [ "$reason" = attempt-reconciling ] && [ -n "$MOE_PROCESS_STARTED_AT" ]; then
                reattach_own_attempts "${ask#* }"
            else
                case "$noted" in *" $reason "*) continue ;; esac
                noted="$noted$reason "
                echo "[reattach] heartbeat asks for reattachment ($reason) but this seat owns no reconciling attempt this wrapper can reattach; nothing to reattach."
            fi
        done
    ) &
    HEARTBEAT_PID=$!
}

heartbeat_sidecar_running() {
    # Use this shell's job table, not kill -0 alone: a stale/reused PID must
    # never authorize signalling a peer. Include stopped jobs (TERM alone
    # cannot finish one). The sidecar is one direct background subshell.
    local active
    [[ "$1" =~ ^[1-9][0-9]*$ ]] || return 1
    for active in $(jobs -pr; jobs -ps); do
        if [ "$active" = "$1" ]; then return 0; fi
    done
    return 1
}

stop_heartbeat_sidecar() {
    local owned_pid="$HEARTBEAT_PID" tick
    [ -n "$owned_pid" ] || return 0
    if ! [[ "$owned_pid" =~ ^[1-9][0-9]*$ ]]; then
        HEARTBEAT_PID=""
        return 0
    fi
    if heartbeat_sidecar_running "$owned_pid"; then
        kill -TERM "$owned_pid" 2>/dev/null || true
        for tick in {1..20}; do
            heartbeat_sidecar_running "$owned_pid" || break
            sleep 0.1
        done
        if heartbeat_sidecar_running "$owned_pid"; then
            echo "[WARN] MOE_HEARTBEAT_STOP_ESCALATED: terminating owned helper $owned_pid after TERM grace; task and lease unchanged." >&2
            kill -KILL "$owned_pid" 2>/dev/null || true
            for tick in {1..20}; do
                heartbeat_sidecar_running "$owned_pid" || break
                sleep 0.1
            done
        fi
        if heartbeat_sidecar_running "$owned_pid"; then
            echo "[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: owned helper $owned_pid still present; retaining ownership, not blocking post-flight or starting a duplicate." >&2
            return 0
        fi
    fi
    # Reap only after the job is terminal/absent. An unconditional wait here
    # stranded a live wrapper for hours when TERM did not stop its helper.
    wait "$owned_pid" 2>/dev/null || true
    HEARTBEAT_PID=""
}

post_flight() {
    local exit_code="${CLI_EXIT_CODE:-0}"

    if [ "${PREFLIGHT_OK:-false}" != "true" ] || [ -z "${PREFLIGHT_TASK_ID:-}" ]; then
        return 0
    fi

    # Session handoff is no longer persisted by the wrapper: cross-session memory
    # now lives in Serena (the agent writes a `task-<id>-handoff` note before it
    # stops). The post-flight chat message below remains the session-ended signal.
    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
        local content rpc_args
        content="$ROLE session ended: task=$PREFLIGHT_TASK_ID (CLI exit=$exit_code) commit=${LAND_SUMMARY_SHA:-none} kind=${LAND_SUMMARY_KIND:-none} paths=${LAND_SUMMARY_PATHS:-0} inferred=${LAND_SUMMARY_INFERRED:-0} unattributed=${LAND_SUMMARY_UNATTR:-0}"
        # Same suffix as the ps1 twin: a landing that did not commit carries
        # its outcome + code so governors can triage from the chat line alone.
        if [ -n "${LAND_SUMMARY_OUTCOME:-}" ] && [ "${LAND_SUMMARY_OUTCOME:-}" != "committed" ] && [ -n "${LAND_SUMMARY_CODE:-}" ]; then
            content="$content outcome=$LAND_SUMMARY_OUTCOME code=$LAND_SUMMARY_CODE"
        fi
        # Own contested paths the landing held back (ps1 twin): visible before QA.
        if [ -n "${LAND_SUMMARY_HELD:-}" ]; then
            content="$content held=$LAND_SUMMARY_HELD"
        fi
        # Bash 3.2 brace-expands Python dicts inside nested quoted arguments.
        # Build the payload separately; keep serialization/RPC best-effort.
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
            "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$content" 2>/dev/null || true)
        if ! moe_rpc chat_send "$rpc_args" > /dev/null 2>&1; then
            echo -e "${YELLOW}[WARN]${NC} post-flight chat_send failed" >&2
        fi
    fi

    return 0
}

# announce_push_failure TASK_ID
# A failed branch push does not prove a task commit is local-only: completion
# also syncs after a nothing/refused landing, and an isolated delivery may
# already be on the remote. Keep the warning, but require SHA verification.
# Posts to #general via chat_send (the daemon broadcasts it to every connected
# client) and always returns 0 so it never aborts the loop.
announce_push_failure() {
    local task_id="$1" rpc_args
    local msg="PUSH FAILED for task $task_id -- branch sync failed; task delivery is not established by this push. Verify recorded task SHAs against the remote before review; existing local commits may still need pushing."
    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
            "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$msg" 2>/dev/null || true)
        moe_rpc chat_send "$rpc_args" > /dev/null 2>&1 || true
    fi
    return 0
}

# announce_gate_failure TASK_ID GATE_CMD GATE_RC GATE_OUT
# Best-effort loud, daemon-visible warning that settings.qualityGate failed and
# the auto-commit+push were skipped for a task that has already flipped to
# REVIEW. Posts to #general via chat_send and attaches the tail of the gate
# output to the task via add_comment so QA/humans can see WHY without digging
# through wrapper logs. Always returns 0 so it never aborts the loop.
announce_gate_failure() {
    local task_id="$1" rpc_args
    local gate_cmd="$2"
    local gate_rc="$3"
    local gate_out="$4"
    local msg="🚫 PUSH-BLOCKED: qualityGate failed for task $task_id: $gate_cmd (exit $gate_rc)"
    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
            "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$msg" 2>/dev/null || true)
        moe_rpc chat_send "$rpc_args" > /dev/null 2>&1 || true
    fi
    # Last ~50 lines only (and cap the bytes): add_comment rejects content over
    # 10k chars and a failing build's full output can be huge.
    local out_tail content
    out_tail=$(printf '%s\n' "$gate_out" | tail -50 | tail -c 8000)
    content="$msg

$out_tail"
    rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'taskId':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
        "$task_id" "$WORKER_ID" "$content" 2>/dev/null || true)
    moe_rpc add_comment "$rpc_args" > /dev/null 2>&1 || true
    return 0
}

# =============================================================================
# Land-on-every-exit machinery (twin: moe-agent.ps1 -- same reason codes,
# banners, chat prefixes and settings keys; scripts/tests/parity-check.sh greps
# both wrappers for the shared vocabulary and fails on asymmetry).
#
# Vocabulary: ROOT = $PROJECT; TOP = repo toplevel; REL = `rev-parse
# --show-prefix` ('' when ROOT == TOP); GITDIR = --absolute-git-dir. EVERY git
# call runs `-C $MOE_TOP` and every path is handled TOP-relative: `status
# --porcelain` paths are always TOP-relative while add/ls-files/hash-object are
# cwd-relative, so mixing the two silently mis-stages under a sub-directory
# ROOT. Declared (ROOT-relative) paths are converted with REL + path. The
# per-task baseline lives at GITDIR/moe/baseline/<taskId>.tsv, the landing temp
# index at GITDIR/moe/idx-<taskId>-<pid>.
#
# Every `VAR=$(git ...)` below carries `|| VAR=""`: under `set -e` a failing
# substitution in an assignment aborts the whole wrapper (measured on the old
# detached-HEAD `symbolic-ref` probe), and a wrapper that dies inside its
# post-flight strands the session's edits -- the very defect this fixes.
# GIT_INDEX_FILE is set per plumbing call only (a leaked export would make every
# later git call, including the CLI's, use the temp index).
# =============================================================================
MOE_TAB=$'\t'
MOE_ZERO_OID="0000000000000000000000000000000000000000"

# read_commit_settings -- one project.json read per iteration, plus the worktree
# completion's fresh post-flight read. Explicit-false semantics as today for
# autoCommit (opt-out); commitHooks is opt-in. A key left out takes its default.
# CS_SETTINGS_READABLE is true only when the file parsed as a JSON object whose
# settings value is absent, null or an object; a file that is missing,
# unreadable, not JSON or not a JSON object, or whose settings value is present
# and not an object, is unreadable (the worktree completion refuses to land).
read_commit_settings() {
    CS_SETTINGS_READABLE="false"
    CS_AUTO_COMMIT="true"
    CS_CHECKPOINT_COMMITS="true"
    CS_CHECKPOINT_PUSH="true"
    CS_COMMIT_BOARD_STATE="true"
    CS_COMMIT_HOOKS="false"
    CS_ATTR_UNDECLARED="solo"
    CS_ATTR_CONTESTED="skip-untouched"
    CS_ATTR_EXCLUDE=""
    CS_CONSOLIDATION_BRANCH=""
    CS_QUALITY_GATE=""
    local parsed
    parsed=$($PYTHON_CMD -c "
import json, os, sys
p = os.path.join(sys.argv[1], 'project.json')
def clean(s):
    return str(s).replace('\r', ' ').replace('\n', ' ').replace('\x1f', ' ').replace('\x1e', ' ')
try:
    d = json.load(open(p, encoding='utf-8'))
except Exception:
    d = None
s = d.get('settings') if isinstance(d, dict) else None
readable = isinstance(d, dict) and (s is None or isinstance(s, dict))
if not isinstance(s, dict):
    s = {}
attr = s.get('attribution') if isinstance(s.get('attribution'), dict) else {}
def flag(key, default):
    v = s.get(key)
    if v is True:
        return 'true'
    if v is False:
        return 'false'
    return default
und = attr.get('undeclared')
und = und if und in ('solo', 'never', 'always') else 'solo'
con = attr.get('contested')
con = con if con in ('commit', 'skip', 'skip-untouched') else 'skip-untouched'
exc = attr.get('exclude')
exc = [clean(e.strip()) for e in exc if isinstance(e, str) and e.strip()] if isinstance(exc, list) else []
cb = s.get('consolidationBranch')
cb = cb.strip() if isinstance(cb, str) and cb.strip() and '*' not in cb else ''
qg = s.get('qualityGate')
qg = qg.strip() if isinstance(qg, str) else ''
fields = [flag('autoCommit', 'true'), flag('checkpointCommits', 'true'), flag('checkpointPush', 'true'),
          flag('commitBoardState', 'true'), flag('commitHooks', 'false'), und, con, '\x1e'.join(exc), clean(cb), clean(qg),
          'true' if readable else 'false']
sys.stdout.write('\x1f'.join(fields) + '\x1f')
" "$MOE_DIR" 2>/dev/null) || parsed=""
    if [ -n "$parsed" ]; then
        { IFS= read -r -d $'\x1f' CS_AUTO_COMMIT
          IFS= read -r -d $'\x1f' CS_CHECKPOINT_COMMITS
          IFS= read -r -d $'\x1f' CS_CHECKPOINT_PUSH
          IFS= read -r -d $'\x1f' CS_COMMIT_BOARD_STATE
          IFS= read -r -d $'\x1f' CS_COMMIT_HOOKS
          IFS= read -r -d $'\x1f' CS_ATTR_UNDECLARED
          IFS= read -r -d $'\x1f' CS_ATTR_CONTESTED
          IFS= read -r -d $'\x1f' CS_ATTR_EXCLUDE
          IFS= read -r -d $'\x1f' CS_CONSOLIDATION_BRANCH
          IFS= read -r -d $'\x1f' CS_QUALITY_GATE
          IFS= read -r -d $'\x1f' CS_SETTINGS_READABLE
        } <<< "$parsed" 2>/dev/null || true
    fi
    # Fail closed: a failed or empty python run reads as unreadable.
    CS_SETTINGS_READABLE="${CS_SETTINGS_READABLE:-false}"
    # CS_QUALITY_GATE stays the configured gate whatever MOE_DISABLE_QUALITY_GATE says:
    # a worktree landing gates on it or refuses (WT-10); the shared gate keeps its own
    # opt-out (twin: Read-MoeCommitSettings' configuredGate).
    CS_AUTO_COMMIT="${CS_AUTO_COMMIT:-true}"
    CS_CHECKPOINT_COMMITS="${CS_CHECKPOINT_COMMITS:-true}"
    CS_CHECKPOINT_PUSH="${CS_CHECKPOINT_PUSH:-true}"
    CS_COMMIT_BOARD_STATE="${CS_COMMIT_BOARD_STATE:-true}"
    CS_COMMIT_HOOKS="${CS_COMMIT_HOOKS:-false}"
    CS_ATTR_UNDECLARED="${CS_ATTR_UNDECLARED:-solo}"
    CS_ATTR_CONTESTED="${CS_ATTR_CONTESTED:-skip-untouched}"
    # MOE_ATTRIBUTION=declared: declared-only attribution for this run.
    if [ "${MOE_ATTRIBUTION:-}" = "declared" ]; then
        CS_ATTR_UNDECLARED="never"
    fi
    return 0
}

# git_top -- resolve TOP / REL / GITDIR for $PROJECT. Returns 1 when not a repo,
# and for a sha256 repository: Moe's delivery records hold SHA-1 ids only, so such
# a project lands nothing, exactly as a no-git one, and the wrapper says so once
# (a hot reload starts over). See docs/CONFIGURATION.md autoCommit. Twin: Get-MoeGitTop.
MOE_OBJECT_FORMAT_WARNED=false
git_top() {
    MOE_TOP=""
    MOE_REL=""
    MOE_GITDIR=""
    local top rel gitdir fmt
    top=$(git -C "$PROJECT" rev-parse --show-toplevel 2>/dev/null) || top=""
    [ -n "$top" ] || return 1
    rel=$(git -C "$PROJECT" rev-parse --show-prefix 2>/dev/null) || rel=""
    gitdir=$(git -C "$PROJECT" rev-parse --absolute-git-dir 2>/dev/null) || gitdir=""
    [ -n "$gitdir" ] || return 1
    # Any other answer proceeds: a git older than 2.29 echoes the unknown flag
    # back, and it cannot open a sha256 repository anyway.
    fmt=$(git -C "$PROJECT" rev-parse --show-object-format 2>/dev/null) || fmt=""
    if [ "$fmt" = "sha256" ]; then
        if [ "$MOE_OBJECT_FORMAT_WARNED" != true ]; then
            MOE_OBJECT_FORMAT_WARNED=true
            echo -e "${YELLOW}[WARN]${NC} MOE_COMMIT_REFUSED_OBJECT_FORMAT: $top uses the sha256 object format; Moe's delivery records hold SHA-1 ids only, so this seat lands nothing there, as in a no-git project."
        fi
        return 1
    fi
    MOE_TOP="$top"
    MOE_REL="$rel"
    MOE_GITDIR="$gitdir"
    return 0
}

# task_branch_landed REF TASKID -- 0 when refs/heads/moe/task/TASKID is fully
# landed in REF: merging it into REF writes REF's own tree (design §1.7).
# Ancestry cannot be the test, because a worktree completion lands as a squash
# commit. Any failure (git < 2.38, an unknown ref, a conflict) is 1, not landed.
# WT-14 reuses it with REF=refs/heads/<target>. Twin: Test-MoeTaskBranchLanded.
task_branch_landed() {
    local merged tree
    merged=$(git -C "$MOE_TOP" merge-tree --write-tree "$1" "refs/heads/moe/task/$2" 2>/dev/null) || return 1
    tree=$(git -C "$MOE_TOP" rev-parse --verify --quiet "$1^{tree}" 2>/dev/null) || return 1
    [ -n "$tree" ] && [ "${merged%%$'\n'*}" = "$tree" ]
}

# worktree_stop CODE DETAIL -- refuse this worker seat before any CLI launch:
# print the code, park the task with one moe.report_blocked, stop the sidecar
# and exit 1 (the EXIT trap deregisters, as for MOE_CLI_ARGV_REJECTED). Call it
# from the main shell only, never inside $(...), a pipeline or a subshell,
# where exit would not end the seat. Twin: Stop-MoeWorktreeSeat.
worktree_stop() {
    local args
    printf '%b[ERROR]%b %s: %s\n' "$RED" "$NC" "$1" "$2"
    if ! args=$($PYTHON_CMD -c 'import json,sys; t,w,r=sys.argv[1:]; print(json.dumps({"taskId":t,"workerId":w,"reason":r}))' "$PREFLIGHT_TASK_ID" "$WORKER_ID" "$1: $2" 2>/dev/null) \
        || ! moe_rpc report_blocked "$args" > /dev/null 2>&1; then
        printf '%b[WARN]%b moe.report_blocked failed for %s; the seat stops anyway.\n' "$YELLOW" "$NC" "$PREFLIGHT_TASK_ID"
    fi
    stop_heartbeat_sidecar
    exit 1
}

# wt_porcelain TOP find W -- `git worktree list --porcelain -z` in TOP, parsed
# into worktree and branch records, paths matched under probe_daemon_health's
# rule (D:/x is /mnt/d/x): `found<US>RAW<US>REF` for W's record, else `absent`.
# wt_porcelain TOP sweep BASE (BASE = TOP/.worktrees; WT-14's orphan sweep):
# `C<TAB>TID` per record at BASE/TID on refs/heads/moe/task/TID (TID a task
# id), then `U<TAB>KEY<TAB>PATH` per BASE/task-* directory no record names
# (KEY: 16 hex of the SHA-1 of its matched form; control characters in PATH
# print as ?), both sorted. Nothing else under BASE is listed. 1 when git,
# python or listing BASE fails. Shared by provision_worktree and WT-14.
wt_porcelain() {
    (set -o pipefail; git -C "$1" worktree list --porcelain -z 2>/dev/null | $PYTHON_CMD -c '
import ntpath, posixpath, re, sys
WINDOWS = re.compile(r"[A-Za-z]:[\\/]|[\\/]{2}[^\\/]")
def comparable(p):
    p = p.strip()
    if WINDOWS.match(p):
        return ntpath.normpath(p).replace("\\", "/").rstrip("/").lower()
    p = posixpath.normpath(p)
    m = re.match(r"/mnt/([A-Za-z])(?:/(.*))?$", p)
    return (m.group(1) + ":" + ("/" + m.group(2) if m.group(2) else "")).lower() if m else p
mode, recs = sys.argv[1], []
for f in sys.stdin.buffer.read().decode("utf-8", "surrogateescape").split("\0"):
    if f.startswith("worktree "):
        recs.append([f[9:], ""])
    elif f.startswith("branch ") and recs:
        recs[-1][1] = f[7:]
if mode == "find":
    want = comparable(sys.argv[2])
    hit = [r for r in recs if comparable(r[0]) == want]
    out = "found\x1f" + hit[0][0] + "\x1f" + hit[0][1] if hit else "absent"
elif mode == "sweep":
    import hashlib, os
    base, TID = sys.argv[2], re.compile(r"task-[A-Za-z0-9_-]{1,128}")
    reg = set(comparable(r[0]) for r in recs)
    names = [re.split(r"[\\/]", r[0].rstrip("\\/"))[-1] for r in recs]
    rows = ["C\t" + n for n in sorted(set(n for n, r in zip(names, recs) if TID.fullmatch(n)
            and r[1] == "refs/heads/moe/task/" + n and comparable(r[0]) == comparable(base + "/" + n)))]
    for n in sorted(os.listdir(base)):
        full = base + "/" + n
        if n.startswith("task-") and os.path.isdir(full) and comparable(full) not in reg:
            key = hashlib.sha1(comparable(full).encode("utf-8", "surrogateescape")).hexdigest()[:16]
            rows.append("U\t" + key + "\t" + re.sub(r"[\x00-\x1f\x7f]", "?", full))
    out = "\n".join(rows)
else:
    sys.exit(2)
sys.stdout.buffer.write(out.encode("utf-8", "surrogateescape"))
' "$2" "${3:-}")
}

# enable_worktree_config -- before W's first sparse-checkout, make sure the common
# config has extensions.worktreeConfig=true (task-c7ca56e6). Otherwise git's
# sparse-checkout sets it itself under the shared .git/config.lock, and of two seats
# provisioning at once one fails with `could not lock config file`. Once it is set,
# sparse-checkout writes only W's own config.worktree. No write when it is already
# true. A common config with core.worktree or core.bare=true keeps git's own upgrade
# (init_worktree_config moves those two into config.worktree; a plain write would
# not). Only a lock collision is retried, 5 attempts, and another seat's write counts
# as success. Any other failure returns 1 with MOE_WT_CONFIG_ERR set. The gate arm's
# and the hooked scratch's sparse-checkouts need no call: this worker pre-flight runs
# first in the same repository. Call it from the main shell. Twin: Enable-MoeWorktreeConfig.
enable_worktree_config() {
    local n=1 out
    MOE_WT_CONFIG_ERR=""
    if git -C "$MOE_TOP" config --local --get core.worktree > /dev/null 2>&1 \
        || [ "$(git -C "$MOE_TOP" config --local --get --type=bool core.bare 2>/dev/null)" = true ]; then
        return 0
    fi
    while :; do
        [ "$(git -C "$MOE_TOP" config --local --get --type=bool extensions.worktreeConfig 2>/dev/null)" = true ] && return 0
        [ "$n" -le 5 ] || break
        # LC_ALL=C: git's message stays matchable under any locale (its exit code, 255, is generic).
        out=$(LC_ALL=C git -C "$MOE_TOP" config --local extensions.worktreeConfig true 2>&1) && return 0
        case "$out" in
            # Only EEXIST is a collision; any other errno (EACCES, ...) refuses at once.
            *'could not lock config file'*': File exists'*) ;;
            *) MOE_WT_CONFIG_ERR="git config extensions.worktreeConfig true failed: ${out##*$'\n'}"; return 1 ;;
        esac
        if [ "$n" -lt 5 ]; then
            echo -e "${BLUE}[info]${NC} MOE_WORKTREE_CONFIG_RETRY attempt=$n/5: .git/config is locked by another git process"
            sleep "0.$(( RANDOM % 5 + 2 ))"
        fi
        n=$((n + 1))
    done
    MOE_WT_CONFIG_ERR="git config extensions.worktreeConfig true failed 5 times: .git/config stayed locked by another git process"
    return 1
}

# provision_worktree -- worker pre-flight, design §1.1-§1.6. The fresh claim's
# workspace (WT-01) names the mode, else get_context's (WT-02), read only from a
# context that answered for this task (its task.id is the claimed id); on such a
# context no workspace is shared. With neither (a failed, empty or foreign read)
# the mode is unknown: shared, unless the control checkout is on moe/control,
# where it refuses MOE_WORKTREE_CONTEXT_FAILED (task-31187ec1). Worktree mode
# refuses the same without that context, whose task.commits its ledger guard reads.
# Shared mode refuses only an unlanded moe/task/<id> branch and touches nothing
# else (epic rail 4). Worktree mode runs the guards, then reuses, re-adds or
# creates the locked sparse worktree W = <git top>/.worktrees/<id> on
# moe/task/<id>, cut from the target (origin's in remote mode), or refuses: no fallback to
# the shared checkout. It never deletes a branch, W/.moe, or a W it did not add
# in this session. Sets MOE_WT_MODE/PATH/BRANCH/TARGET. Twin: Initialize-MoeWorktree.
provision_worktree() {
    local tid="$PREFLIGHT_TASK_ID" parsed mode ctxread target foreign ver head w branch base found raw ref out verb longest sha fref fail
    local added=false finish=false
    local -a rows=()
    # The claim and context travel on stdin: one env string is capped at 128 KiB.
    parsed=$(printf '%s\036%s' "${CLAIM_RESULT:-}" "${PREFLIGHT_CONTEXT:-}" | $PYTHON_CMD -c '
import json, re, sys
tid = sys.argv[1]
claim, _, ctx = sys.stdin.buffer.read().decode("utf-8", "replace").partition("\x1e")
def load(s):
    try:
        d = json.loads(s)
    except Exception:
        return {}
    return d if isinstance(d, dict) else {}
claim, ctx = load(claim), load(ctx)
task = ctx.get("task") if isinstance(ctx.get("task"), dict) else {}
# Read: get_context answered for THIS task. An error, {} or another task proves nothing.
read = task.get("id") == tid
if not read:
    ctx, task = {}, {}
cws = claim.get("workspace")
ws = cws if isinstance(cws, dict) else ctx.get("workspace")
ws = ws if isinstance(ws, dict) else {}
mode = "worktree" if ws.get("mode") == "worktree" else "shared" if isinstance(cws, dict) or read else "unknown"
t = ws.get("target").strip() if isinstance(ws.get("target"), str) else ""
t = "?" if re.search(r"[\x00-\x1f\x7f]", t) else t
own = {"moe/task/" + tid, "refs/heads/moe/task/" + tid, t, "refs/heads/" + t}
rows = task.get("commits") if isinstance(task.get("commits"), list) else []
# A row before the last completion on the target is not stranded: the delivery landed after it.
landed = max([i for i, r in enumerate(rows) if isinstance(r, dict) and r.get("kind") == "completion"
              and isinstance(r.get("ref"), str) and r.get("ref") in (t, "refs/heads/" + t)] or [-1])
out = []
for r in rows[landed + 1:]:
    if not isinstance(r, dict) or r.get("kind") not in ("checkpoint", "completion"):
        continue
    sha, ref = r.get("sha"), r.get("ref") if isinstance(r.get("ref"), str) else ""
    if isinstance(sha, str) and re.fullmatch(r"[0-9a-fA-F]{40}", sha) and ref not in own:
        out.append(sha.lower() + ":" + (re.sub(r"[^A-Za-z0-9._/@-]", "_", ref) or "-"))
sys.stdout.write(mode + "\x1f" + ("1" if read else "0") + "\x1f" + t + "\x1f" + " ".join(out))
' "$tid" 2>/dev/null) || parsed=""
    IFS=$'\x1f' read -r mode ctxread target foreign <<< "$parsed" || true
    # A failed parse (no python, a crash) is unknown, never shared or worktree.
    case "$mode" in worktree|shared) ;; *) mode=unknown ;; esac
    if [ "$mode" != worktree ]; then
        git_top || return 0
        if [ "$mode" = unknown ] && control_worktree_mode; then
            worktree_stop MOE_WORKTREE_CONTEXT_FAILED "get_context gave no context for $tid and the claim names no workspace, while the control checkout is on moe/control; unblock the task once get_context answers"
        fi
        if git -C "$MOE_TOP" rev-parse --verify --quiet "refs/heads/moe/task/$tid" > /dev/null && ! task_branch_landed HEAD "$tid"; then
            worktree_stop MOE_WORKTREE_MODE_MISMATCH "shared-mode claim, but moe/task/$tid holds worktree bytes HEAD lacks; land or rescue that branch first"
        fi
        return 0
    fi
    ver=$(git --version 2>/dev/null) || ver=""
    ver="${ver#git version }"
    if ! [[ "$ver" =~ ^([0-9]+)\.([0-9]+) ]] || [ "${BASH_REMATCH[1]}" -lt 2 ] || { [ "${BASH_REMATCH[1]}" -eq 2 ] && [ "${BASH_REMATCH[2]}" -lt 38 ]; }; then
        worktree_stop MOE_WORKTREE_UNSUPPORTED_GIT "git ${ver:-(no version)} is older than 2.38; worktree mode needs git merge-tree --write-tree"
    fi
    if ! git_top || [ -n "$MOE_REL" ]; then
        worktree_stop MOE_WORKTREE_PROJECT_NOT_TOP "$PROJECT is not the top level of a git work tree; worktree mode needs the project at the repository root"
    fi
    # WT-13 (§6.5): the one caller that may switch the control checkout onto moe/control.
    follow_control_checkout switch
    head=$(git -C "$MOE_TOP" symbolic-ref -q HEAD 2>/dev/null) || head=""
    if [ "$head" != refs/heads/moe/control ]; then
        worktree_stop MOE_CONTROL_NOT_FOLLOWING "the control checkout is on ${head:-a detached HEAD}, not refs/heads/moe/control; switch it to moe/control first"
    fi
    if [ -z "$target" ] || [ "$(git -C "$MOE_TOP" check-ref-format --branch "$target" 2>/dev/null)" != "$target" ] \
        || ! git -C "$MOE_TOP" rev-parse --verify --quiet "refs/heads/$target^{commit}" > /dev/null; then
        worktree_stop MOE_WORKTREE_CREATE_FAILED "the claim's target '$target' is not a local branch"
    fi
    [ "$ctxread" = 1 ] || worktree_stop MOE_WORKTREE_CONTEXT_FAILED "get_context gave no context for $tid, so its commits cannot be checked against $target; unblock the task once get_context answers"
    read -ra rows <<< "$foreign" || true
    for sha in "${rows[@]}"; do
        fref="${sha#*:}"; sha="${sha%%:*}"
        git -C "$MOE_TOP" merge-base --is-ancestor "$sha" "refs/heads/$target" 2>/dev/null \
            || worktree_stop MOE_WORKTREE_MODE_MISMATCH "task commit $sha on $fref is not in $target; land or rescue the shared-mode bytes first"
    done
    w="$MOE_TOP/.worktrees/$tid"; branch="moe/task/$tid"; base="refs/heads/$target"
    case "${OSTYPE:-}" in
        msys*|cygwin*)
            # A failed git or python step refuses: the budget is never assumed to fit.
            longest=$(set -o pipefail; git -C "$MOE_TOP" ls-tree -r -z --name-only "refs/heads/$target" 2>/dev/null | $PYTHON_CMD -c 'import sys; print(max([len(n.decode("utf-8", "replace").encode("utf-16-le")) // 2 for n in sys.stdin.buffer.read().split(b"\0") if n] or [0]))' 2>/dev/null) \
                && [[ "$longest" =~ ^[0-9]+$ ]] || worktree_stop MOE_WORKTREE_CREATE_FAILED "git ls-tree failed on $target; the Windows path budget cannot be checked"
            if [ $(( ${#w} + 1 + longest )) -gt 240 ] && [ "$(git -C "$MOE_TOP" config --bool core.longpaths 2>/dev/null)" != true ]; then
                worktree_stop MOE_WORKTREE_PATH_TOO_LONG "$w plus its longest path ($longest characters) is over 240 characters and core.longpaths is off"
            fi ;;
    esac
    # W's registration, matched under probe_daemon_health's path rule (D:/x is /mnt/d/x).
    found=$(wt_porcelain "$MOE_TOP" find "$w") || worktree_stop MOE_WORKTREE_CREATE_FAILED "git worktree list failed in $MOE_TOP"
    IFS=$'\x1f' read -r found raw ref <<< "$found" || true
    if [ "$found" = found ]; then
        verb=reused
        [ "$ref" = "refs/heads/$branch" ] || worktree_stop MOE_WORKTREE_CREATE_FAILED "$w is registered on ${ref:-a detached HEAD}, not refs/heads/$branch"
        if [ "$raw" != "$w" ]; then
            out=$(git -C "$MOE_TOP" worktree repair "$w" 2>&1) || worktree_stop MOE_WORKTREE_CREATE_FAILED "git worktree repair failed: ${out##*$'\n'}"
        fi
        # No index file: a session died between the add and read-tree. Finish it, but
        # only a W holding nothing but .git: with no index, a sparse read-tree overwrites
        # a file already in W with HEAD's bytes and still exits 0.
        # An empty index proves nothing: an agent's `git rm -r .` empties one on purpose.
        out=$(git -C "$w" rev-parse --path-format=absolute --git-path index 2>/dev/null) && [ -n "$out" ] \
            || worktree_stop MOE_WORKTREE_CREATE_FAILED "git rev-parse failed in $w"
        if [ ! -e "$out" ]; then
            out=$(ls -A "$w" 2>/dev/null) && [ "$out" = .git ] \
                || worktree_stop MOE_WORKTREE_CREATE_FAILED "$w has no index file but holds more than .git; a human must inspect it"
            finish=true
        fi
    elif [ -e "$w" ] || [ -L "$w" ]; then
        worktree_stop MOE_WORKTREE_CREATE_FAILED "$w exists but is not a registered worktree; a human must inspect it"
    elif git -C "$MOE_TOP" rev-parse --verify --quiet "refs/heads/$branch" > /dev/null; then
        verb=re-added; added=true
        out=$(git -C "$MOE_TOP" worktree add --lock --reason "moe $tid" --no-checkout "$w" "$branch" 2>&1) \
            || worktree_stop MOE_WORKTREE_CREATE_FAILED "git worktree add failed: ${out##*$'\n'}"
    else
        verb=created; added=true
        if ! no_git_remote; then
            # §1.2: remote mode cuts W from origin's target, fetched now (else as last fetched).
            land_fetch "$target" || echo -e "${YELLOW}[WARN]${NC} MOE_LAND_FETCH_FAILED: git fetch origin $target failed 3 times ($LAND_FETCH_ERR); W is cut from origin's $target as last fetched."
            base="refs/remotes/origin/$target"
            git -C "$MOE_TOP" rev-parse -q --verify "$base^{commit}" > /dev/null || worktree_stop MOE_WORKTREE_CREATE_FAILED "$base does not exist, so W cannot be cut from origin's $target"
        fi
        out=$(git -C "$MOE_TOP" worktree add --lock --reason "moe $tid" --no-checkout --no-track -b "$branch" "$w" "$base" 2>&1) \
            || worktree_stop MOE_WORKTREE_CREATE_FAILED "git worktree add failed: ${out##*$'\n'}"
    fi
    if [ "$added" = true ] || [ "$finish" = true ]; then
        fail=""
        if ! enable_worktree_config; then
            fail="$MOE_WT_CONFIG_ERR"
        # MSYS would rewrite '/*' into a Windows path under Git Bash.
        elif ! out=$(MSYS2_ARG_CONV_EXCL='*' git -C "$w" sparse-checkout set --no-cone '/*' '!/.moe/' 2>&1) \
            || ! out=$(git -C "$w" read-tree -mu HEAD 2>&1); then
            fail="git sparse-checkout or read-tree failed in $w: ${out##*$'\n'}"
        fi
        if [ -n "$fail" ]; then
            if [ "$added" = true ] && [ "$(git -C "$MOE_TOP" rev-list --count "$base..refs/heads/$branch" 2>/dev/null)" = 0 ]; then
                git -C "$MOE_TOP" worktree remove --force --force "$w" > /dev/null 2>&1 || true
            fi
            worktree_stop MOE_WORKTREE_CREATE_FAILED "$fail"
        fi
    fi
    if [ -e "$w/.moe" ] || [ -L "$w/.moe" ]; then
        worktree_stop MOE_WORKTREE_MOE_PRESENT "$w/.moe exists; a worktree never holds .moe files, so a human must inspect it"
    fi
    MOE_WT_MODE=worktree; MOE_WT_PATH="$w"; MOE_WT_BRANCH="$branch"; MOE_WT_TARGET="$target"
    printf '[worktree] %s %s on %s\n' "$verb" "$w" "$branch"
    return 0
}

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
# It runs from a function, not inside $( ): macOS /bin/bash 3.2 cannot parse a quoted heredoc inside $( ).
worktree_tooling_node() {
    "$NODE_CMD" - "$PROJECT" "$CLI_ROOT" "$SERENA_PROJECT" "$PREFLIGHT_TASK_ID" <<'MOE_WT_TOOLING_JS'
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
MOE_WT_TOOLING_JS
}

# prepare_worktree_launch -- worktree mode, design §5.1/§5.2: the CLI runs in
# CLI_ROOT=W. Writes into W what the pre-flight writes into the control for
# this CLI (the grok writer also trusts W), mirrors .moe/agents/*.md into
# W/.claude/agents and exports the worktree names; MOE_PROJECT_PATH stays the
# control. A failed write refuses the seat: nothing falls back to the control.
# Twin: Initialize-MoeWorktreeLaunch.
prepare_worktree_launch() {
    local src out mode serena line re
    CLI_ROOT="$MOE_WT_PATH"
    export MOE_WORKTREE_PATH="$MOE_WT_PATH" MOE_TASK_BRANCH="$MOE_WT_BRANCH" MOE_LAND_TARGET="$MOE_WT_TARGET"
    # The tooling program (worktree_tooling_node above) prints its WARN lines, then W, KEEP or OFF.
    out=$(worktree_tooling_node) || worktree_stop MOE_WORKTREE_CREATE_FAILED "cannot prepare Serena, the shared links and the dependency check in $CLI_ROOT: ${out##*$'\n'}"
    mode=${out##*$'\n'}
    [ "$out" = "$mode" ] || while IFS= read -r line; do printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "$line"; done <<< "${out%$'\n'*}"
    case "$mode" in W) serena="$CLI_ROOT" ;; KEEP) serena="$SERENA_PROJECT" ;; *) serena="" ;; esac
    # W's own ignore override, after the tooling program wrote W/.serena/project.yml (KEEP's root
    # had its override at the pre-flight).
    if [ "$mode" = W ] && [ -n "$SERENA_CMD" ]; then serena_ignore_override "$CLI_ROOT"; fi
    if [ -z "$serena" ]; then
        # No Serena, so no memory names to read through it (a literal replace: a glob over this text is quadratic).
        re=$'\nmemory_total=[^\n]*\nmemory_this_task=[^\n]*\nmemory_recent=[^\n]*'
        [[ $DYNAMIC_CONTEXT =~ $re ]] && DYNAMIC_CONTEXT=${DYNAMIC_CONTEXT/"${BASH_REMATCH[0]}"/$'\n'"memory_total=0 (Serena is off for this launch: MOE_WORKTREE_LINK_FAILED .serena/memories)"}
    fi
    DYNAMIC_CONTEXT="$DYNAMIC_CONTEXT

Before testing a package in this worktree, install its dependencies with the command for its lockfile (package-lock.json: npm ci --prefer-offline; pnpm-lock.yaml: pnpm install --frozen-lockfile), plus its build step where its tests require built output."
    # The writers take Serena's root as an argument; an empty SERENA_CMD drops the server (stale entries too).
    SERENA_CMD="${serena:+$SERENA_CMD}" write_project_mcp_json "$CLI_ROOT" "$serena" \
        || worktree_stop MOE_WORKTREE_CREATE_FAILED "cannot write the MCP config ($CLI_ROOT/.mcp.json)"
    case "$CLI_TYPE" in
        copilot) COPILOT_SERENA_ROOT="$serena" ;;
        codex|gemini|grok)
            SERENA_CMD="${serena:+$SERENA_CMD}" "write_${CLI_TYPE}_config" "$CLI_ROOT" "$serena" \
                || worktree_stop MOE_WORKTREE_CREATE_FAILED "cannot write the $CLI_TYPE config ($CLI_ROOT/.$CLI_TYPE)" ;;
    esac
    if [ "$ENABLE_AGENT_TEAMS" = "true" ] && [ -d "$MOE_DIR/agents" ]; then
        mkdir -p "$CLI_ROOT/.claude/agents" \
            || worktree_stop MOE_WORKTREE_CREATE_FAILED "cannot create the subagents dir ($CLI_ROOT/.claude/agents)"
        for src in "$MOE_DIR/agents"/*.md; do
            [ -f "$src" ] || continue
            cp -f "$src" "$CLI_ROOT/.claude/agents/" \
                || worktree_stop MOE_WORKTREE_CREATE_FAILED "cannot copy a subagent ($src)"
        done
    fi
}

# moe_snapshot_hash P -- the snapshot blob of TOP-relative P, the blob `git add`
# would store; prints nothing and returns non-zero when P cannot be hashed. A
# symlink is hashed by its link text: hash-object follows a link to its
# target's bytes, so a retarget to identical bytes read as unchanged, an edit
# to the target as a change to the link, and a dangling link failed the whole
# --stdin-paths batch. `update-index --add --info-only` into a throwaway index
# runs git's own add path (readlink; Git for Windows turns backslashes into
# slashes) and writes no object. Twin: Get-MoeSnapshotBlob.
moe_snapshot_hash() {
    local idx row
    if [ ! -L "$MOE_TOP/$1" ]; then
        git -C "$MOE_TOP" hash-object -- "$1" 2>/dev/null
        return
    fi
    idx="$(create_secure_temp)/link-$$.idx"
    rm -f "$idx" 2>/dev/null || true
    row=$(GIT_INDEX_FILE="$idx" git -C "$MOE_TOP" update-index --add --info-only -- "$1" 2>/dev/null \
        && GIT_INDEX_FILE="$idx" git -C "$MOE_TOP" ls-files -s -- ":(literal)$1" 2>/dev/null) || row=""
    rm -f "$idx" 2>/dev/null || true
    [ -n "$row" ] || return 1
    row="${row#* }"
    printf '%s\n' "${row%% *}"
}

# git_dirty_snapshot OUT -- `status --porcelain=v1 -z --untracked-files=all
# --no-renames` mapped to `<blob|D>\t<XY>\t<path>` lines (TOP-relative). Blobs
# come from ONE `hash-object --stdin-paths` (newline-separated: git has no -z
# for it), so a path carrying a newline/tab/CR is dropped with a WARN -- it
# can never be committed by this machinery, which is the safe direction. A
# symlink is hashed alone, by its link text (moe_snapshot_hash).
# Returns 1 when `git status` itself fails: a failed status is NOT a clean
# tree, and masking it as an empty snapshot would mark the landing "nothing"
# (landed=1) and silently strand the session's real edits as inter-session
# foreign dirt at the next baseline merge -- callers must fail closed instead
# (MOE_COMMIT_FAILED_ATTRIBUTION, baseline kept), like the ps1 twin.
git_dirty_snapshot() {
    local out="$1"
    local work status_z paths_txt
    work="$(create_secure_temp)"
    status_z="$work/snapshot-status-$$.z"
    paths_txt="$work/snapshot-paths-$$.txt"
    : > "$out"
    if ! git -C "$MOE_TOP" status --porcelain=v1 -z --untracked-files=all --no-renames > "$status_z" 2>/dev/null; then
        rm -f "$status_z" "$paths_txt" 2>/dev/null || true
        return 1
    fi
    : > "$paths_txt"
    local -a present_paths=() present_xy=()
    local entry xy p n_present=0 h
    while IFS= read -r -d '' entry; do
        [ "${#entry}" -ge 4 ] || continue
        xy="${entry:0:2}"
        p="${entry:3}"
        case "$p" in
            *$'\n'*|*"$MOE_TAB"*|*$'\r'*)
                echo -e "${YELLOW}[WARN]${NC} [attribution] a dirty path contains a control character and cannot be represented -- it is never committed by the wrapper." >&2
                continue ;;
        esac
        # A nested repository / submodule shows as a directory: skip it.
        if [ -d "$MOE_TOP/$p" ] && [ ! -L "$MOE_TOP/$p" ]; then continue; fi
        # A symlink never joins the batch, which would follow it; an
        # unhashable one gets '?', which always counts as changed.
        if [ -L "$MOE_TOP/$p" ]; then
            h=$(moe_snapshot_hash "$p") || h=""
            printf '%s\t%s\t%s\n' "${h:-?}" "$xy" "$p" >> "$out"
            continue
        fi
        if [ -e "$MOE_TOP/$p" ]; then
            present_paths+=("$p")
            present_xy+=("$xy")
            printf '%s\n' "$p" >> "$paths_txt"
            n_present=$((n_present + 1))
        else
            printf 'D\t%s\t%s\n' "$xy" "$p" >> "$out"
        fi
    done < "$status_z"
    if [ "$n_present" -gt 0 ]; then
        local hashes="" n_hashes=0 i=0
        hashes=$(git -C "$MOE_TOP" hash-object --stdin-paths < "$paths_txt" 2>/dev/null) || hashes=""
        if [ -n "$hashes" ]; then
            n_hashes=$(printf '%s\n' "$hashes" | wc -l | tr -d '[:space:]')
        fi
        if [ "${n_hashes:-0}" -eq "$n_present" ]; then
            while IFS= read -r h; do
                printf '%s\t%s\t%s\n' "$h" "${present_xy[$i]}" "${present_paths[$i]}" >> "$out"
                i=$((i + 1))
            done <<< "$hashes"
        else
            # Batch failed (an unreadable file?) -- hash one at a time; an
            # unhashable path gets '?' which always counts as changed.
            for ((i = 0; i < n_present; i++)); do
                h=$(git -C "$MOE_TOP" hash-object -- "${present_paths[$i]}" 2>/dev/null) || h=""
                [ -n "$h" ] || h="?"
                printf '%s\t%s\t%s\n' "$h" "${present_xy[$i]}" "${present_paths[$i]}" >> "$out"
            done
        fi
    fi
    rm -f "$status_z" "$paths_txt" 2>/dev/null || true
    return 0
}

# ---- baseline TSV: header + B/U/P/C rows --------------------------------------
# `#moe-baseline v1 task=<id> at=<iso> head=<sha> landed=<0|1> session=<sid>` then
# `B\t<blob|D>\t<path>` rows (dirty state presumed foreign) and `U\t<blob>\t<path>`
# rows (the locally persisted unattributed set). `session` is the Moe-Session id
# (<workerId>@<pre-flight UTC second>) of the pre-flight that took this baseline.
# `landed=1` marks that session's completed landing so the next pre-flight does
# not replay a recovery checkpoint for nothing; absent (a twin that does not
# write it) means "recover". Only three writers may put landed=1: that session's
# own landing, a recovery landing, or a landing that found no baseline
# (baseline_landed_flag). A header with no session= (older twin) belongs to
# nobody. Written .tmp + rename. Twin: Read-MoeBaseline /
# Get-MoeBaselineLandedFlag.
# Evidence for MOE_ATTR_ASSERTED_FOREIGN (older readers skip both kinds):
# `P\t<blob|D>\t<path>` = dirty at that session's pre-flight and not this
# task's own -- the snapshot a recovery landing judges its bytes against (no P
# rows at all = a baseline an older twin wrote: every byte counts as changed,
# as before). `C\t<blob|D>\t<path>` = this task's own bytes a session left
# unlanded (importee-held, contested, checkpoints off); the next pre-flight
# reads them as the task's, not as foreign dirt, and drops the rows.
baseline_path() {
    printf '%s/moe/baseline/%s.tsv' "$MOE_GITDIR" "$1"
}

baseline_read() { # $1 taskId, $2 out B rows (blob\tpath), $3 out U rows; 1 = none
    local f line
    f="$(baseline_path "$1")"
    : > "$2"
    : > "$3"
    [ -f "$f" ] || return 1
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            B"$MOE_TAB"*) printf '%s\n' "${line#B$MOE_TAB}" >> "$2" ;;
            U"$MOE_TAB"*) printf '%s\n' "${line#U$MOE_TAB}" >> "$3" ;;
        esac
    done < "$f"
    return 0
}

baseline_landed() { # $1 taskId -- 0 when the header says landed=1
    local f
    f="$(baseline_path "$1")"
    [ -f "$f" ] || return 1
    head -n1 "$f" 2>/dev/null | grep -q ' landed=1' 2>/dev/null
}

baseline_write() { # $1 taskId, $2 head, $3 B rows file, $4 U rows file, $5 landed(0|1), $6 session, [$7 P/C rows file, verbatim]
    local dir="$MOE_GITDIR/moe/baseline" line
    mkdir -p "$dir" 2>/dev/null || return 1
    local f="$dir/$1.tsv" tmp="$dir/$1.tsv.tmp.$$"
    {
        printf '#moe-baseline v1 task=%s at=%s head=%s landed=%s session=%s\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" "${5:-0}" "${6:-}"
        if [ -f "$3" ]; then
            while IFS= read -r line || [ -n "$line" ]; do
                [ -n "$line" ] && printf 'B\t%s\n' "$line"
            done < "$3"
        fi
        if [ -f "$4" ]; then
            while IFS= read -r line || [ -n "$line" ]; do
                [ -n "$line" ] && printf 'U\t%s\n' "$line"
            done < "$4"
        fi
        if [ -n "${7:-}" ] && [ -f "$7" ]; then
            while IFS= read -r line || [ -n "$line" ]; do
                case "$line" in P"$MOE_TAB"*|C"$MOE_TAB"*) printf '%s\n' "$line" ;; esac
            done < "$7"
        fi
        :
    } > "$tmp" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
    mv -f "$tmp" "$f" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
    return 0
}

baseline_delete() {
    [ -n "${MOE_GITDIR:-}" ] || return 0
    rm -f "$(baseline_path "$1")" 2>/dev/null || true
    return 0
}

# baseline_session TASKID -- print the header's session= value; '' when the
# token or the file is absent. Prints only and always returns 0, so it is safe
# inside $(...) under set -e.
baseline_session() {
    local f
    f="$(baseline_path "$1")"
    [ -f "$f" ] || return 0
    head -n1 "$f" 2>/dev/null | sed -n 's/.* session=\([^ ]*\).*/\1/p' 2>/dev/null || true
    return 0
}

# baseline_landed_flag TASKID RECOVERED(true|false) -- print the landed flag a
# landing writes back. It belongs to the session whose pre-flight took the
# baseline: on 2026-09-17 (task-49ec8755) QA's exit landing rewrote a live
# rework session's baseline to landed=1, and that session's crash was never
# recovered. So 1 only for that session's own landing (header session ==
# MOE_SID), a recovery (the idle paths recover under a fresh sid per poll and
# would replay it forever) or a landing that found no baseline; any other
# landing keeps the header's flag. Prints only and always returns 0 (safe in
# $(...) under set -e). Twin: Get-MoeBaselineLandedFlag.
baseline_landed_flag() {
    local sess
    if [ ! -f "$(baseline_path "$1")" ] || [ "${2:-false}" = "true" ]; then
        printf '1'
        return 0
    fi
    sess="$(baseline_session "$1")"
    if [ -n "$sess" ] && [ "$sess" = "${MOE_SID:-}" ]; then
        printf '1'
    elif baseline_landed "$1"; then
        printf '1'
    else
        printf '0'
    fi
    return 0
}

# baseline_extra_rows SRC OWN STAGED OUT -- the P/C rows a baseline rewrite
# keeps: SRC's P rows (they belong to the header's session, which a landing
# never takes over) minus the paths STAGED landed, pruned exactly like B; and
# C rows = OWN (resolve_attribution's `own` records) minus those paths -- or,
# with no OWN file, SRC's C rows verbatim. Twin: Get-MoeCarryRows.
baseline_extra_rows() {
    $PYTHON_CMD - "$1" "${2:-}" "${3:-}" "$4" <<'PYEOF' 2>/dev/null || : > "$4"
import os, sys
src, own_f, staged_f, out_f = sys.argv[1:5]
CI = sys.platform in ('win32', 'darwin')
def key(p):
    return p.lower() if CI else p
def recs(path):
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as fh:
            return [r.split('\t') for r in fh.read().split('\0') if r]
    except Exception:
        return []
landed = set(key('\t'.join(r[2:])) for r in recs(staged_f) if len(r) >= 3)
pre, carry = [], []
try:
    with open(src, encoding='utf-8', errors='surrogateescape') as fh:
        for line in fh:
            line = line.rstrip('\n').rstrip('\r')
            parts = line.split('\t', 2)
            if len(parts) < 3:
                continue
            if parts[0] == 'P' and key(parts[2]) not in landed:
                pre.append(line)
            elif parts[0] == 'C':
                carry.append(line)
except Exception:
    pass
if own_f and os.path.isfile(own_f):
    carry = ['C\t' + r[0] + '\t' + '\t'.join(r[1:]) for r in recs(own_f)
             if len(r) >= 2 and key('\t'.join(r[1:])) not in landed]
with open(out_f, 'w', encoding='utf-8', errors='surrogateescape', newline='') as out:
    out.write(''.join(line + '\n' for line in pre + carry))
PYEOF
    return 0
}

# baseline_mark_landed TASKID [OWN] -- flip the header's landed flag in place.
# Caller: the post-flight's deliberate LANDING_MODE=none exit (checkpoint
# commits off / a role with no landing), so the next pre-flight does not
# replay a "recovered" checkpoint the operator turned off. A sibling's
# deliberate exit must not mark another session's baseline landed, so the
# flag goes through baseline_landed_flag (MOE_SID is this iteration's
# pre-flight id) and the header's session is kept. OWN (the session's own
# bytes, left dirty on purpose) becomes the C rows its next session lands.
baseline_mark_landed() {
    local f work b u head flag sess
    f="$(baseline_path "$1")"
    [ -f "$f" ] || return 0
    flag="$(baseline_landed_flag "$1" false)"
    sess="$(baseline_session "$1")"
    work="$(create_secure_temp)"
    baseline_read "$1" "$work/bl-b-$$.tsv" "$work/bl-u-$$.tsv" || true
    baseline_extra_rows "$f" "${2:-}" "" "$work/bl-x-$$.tsv"
    head=$(head -n1 "$f" 2>/dev/null | sed -n 's/.* head=\([^ ]*\).*/\1/p') || head=""
    baseline_write "$1" "$head" "$work/bl-b-$$.tsv" "$work/bl-u-$$.tsv" "$flag" "$sess" "$work/bl-x-$$.tsv" || true
    rm -f "$work/bl-b-$$.tsv" "$work/bl-u-$$.tsv" "$work/bl-x-$$.tsv" 2>/dev/null || true
    return 0
}

# ---- live-session marker ----------------------------------------------------
# `<gitdir>/moe/baseline/<taskId>.live`, a sibling of the per-task baseline,
# written by the pre-flight that takes that baseline and removed by every exit
# that ends this session's ownership of the task.
#
# It exists because the recovery predicate ("a baseline that never reached a
# completed landing") is true in TWO different worlds: the previous session
# crashed, and the previous session is STILL RUNNING and about to commit. On
# 2026-09-11 the second world cost two tasks their completion diffs -- a QA
# seat claimed a REVIEW task inside the window between complete_task and the
# worker wrapper's post-flight, and its pre-flight landed the live worker's
# whole implementation as a `role=qa ... recovered` checkpoint. The marker is
# the only local fact that discriminates them: is the process that wrote it
# still running in this checkout.
#
# One header line, same shape as the baseline header:
#   #moe-live v1 task=<id> pid=<n> host=<h> ns=<n> worker=<id> session=<sid> start=<tok>
# `start` is a per-process start token, which is what makes the probe safe
# against process-id REUSE on a long-lived box. `ns` names the pid NAMESPACE
# the id belongs to: a Git Bash pid is invisible to PowerShell's Get-Process
# and vice versa, and a WSL seat and a Windows seat share this checkout through
# a mount with the SAME host name -- without it a foreign-namespace id would be
# probed against the wrong process table and a live owner could read as dead,
# which is the byte-loss direction. Twin: the ps1 Get-MoeLiveMarkerPath family.
live_marker_path() {
    printf '%s/moe/baseline/%s.live' "$MOE_GITDIR" "$1"
}

live_marker_ns() {
    case "$(uname -s 2>/dev/null)" in
        MINGW*|MSYS*|CYGWIN*) printf 'msys' ;;
        *) printf 'posix' ;;
    esac
}

live_marker_host() {
    hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]'
}

# proc_start_token PID -- a stable per-process start token, or '' when this
# platform does not expose one cheaply. /proc/<pid>/stat field 22 (starttime in
# clock ticks) is present on Linux, on WSL and on MSYS/Git Bash; the comm field
# can contain spaces and parentheses, so the fields are counted after the LAST
# ')'. MSYS `ps` has no `-o`, so there is deliberately no second source: an
# empty token degrades the probe to identity alone, which the probe documents.
proc_start_token() {
    [ -r "/proc/$1/stat" ] || return 0
    sed -n 's/.*) //p' "/proc/$1/stat" 2>/dev/null | awk '{print $20}' | tr -d '[:space:]'
}

# Runner process identity: which process opened an attempt. Every claim this
# wrapper makes records it, so moe.reattach_attempt can match it after a daemon
# restart parks that attempt in `reconciling`. It is THIS wrapper process (it
# outlives every CLI respawn): <pid>@<start token> plus the host, the same pair
# the live-session marker names, computed ONCE -- the daemon compares exact
# strings, so a value this process could spell differently later would refuse
# every reattach. Without /proc (macOS) the token is `ps` lstart, whitespace
# squeezed. Both are sent or neither: a partial identity records something no
# reattach can ever reproduce. A match narrows WHICH process; it is never
# evidence that the process is alive. Twin: the same block in moe-agent.ps1.
MOE_PROCESS_STARTED_AT=""; MOE_HOST=""; CLAIM_RPC_JSON="$CLAIM_JSON"
moe_runner_identity() {
    local token host why="" claim
    token="$(proc_start_token "$$")"
    [ -n "$token" ] || token="$(ps -p "$$" -o lstart= 2>/dev/null | tr -s '[:space:]' ' ' | sed 's/^ //;s/ $//')"
    host="$(live_marker_host)"
    if [ -z "$token" ]; then why="process start time unreadable"
    elif [ -z "$host" ]; then why="hostname empty"
    else
        token="$$@$token"
        case "$token$host" in *[[:cntrl:]]*) why="control characters" ;; esac
        if [ -z "$why" ] && { [ "${#token}" -gt 200 ] || [ "${#host}" -gt 255 ]; }; then why="too long"; fi
    fi
    if [ -z "$why" ]; then
        claim=$($PYTHON_CMD -c 'import json,sys;d=json.loads(sys.argv[1]);d.update(processStartedAt=sys.argv[2],host=sys.argv[3]);print(json.dumps(d))' \
            "$CLAIM_JSON" "$token" "$host" 2>/dev/null) || why="claim arguments unbuildable"
    fi
    if [ -n "$why" ]; then
        echo -e "${YELLOW}[WARN]${NC} Runner identity unavailable ($why); claims carry no processStartedAt/host, so this seat cannot reattach after a daemon restart."
        return 0
    fi
    MOE_PROCESS_STARTED_AT="$token"; MOE_HOST="$host"; CLAIM_RPC_JSON="$claim"
    echo "Runner identity: processStartedAt=$MOE_PROCESS_STARTED_AT host=$MOE_HOST"
}
moe_runner_identity
# Architect, QA and governor seats hand the identity to the CLI as well:
# moe-proxy adds it to a moe.claim_next_task that names none, so a row the
# agent claims inside its session (an architect plans several per CLI) records
# it too and the heartbeat sidecar can reattach that attempt after a daemon
# restart. Never for a worker: an identity on its attempt hands the finalize to
# this wrapper, which finalizes only the attempt it pinned, so an in-session
# worker claim would be left `finalizing`. Unset otherwise, so a value inherited
# from an outer seat never reaches this one. Twin: the same block in moe-agent.ps1.
if [ -n "$MOE_PROCESS_STARTED_AT" ] && [ "$ROLE" != worker ]; then
    export MOE_RUNNER_PROCESS_STARTED_AT="$MOE_PROCESS_STARTED_AT" MOE_RUNNER_HOST="$MOE_HOST"
else
    unset MOE_RUNNER_PROCESS_STARTED_AT MOE_RUNNER_HOST
fi

# live_marker_write TASKID -- claim the task's dirty bytes for THIS session.
# Best-effort by design: a marker that cannot be written is a warning and the
# session proceeds. The marker prevents a misattributed commit; refusing to run
# without one would be strictly worse than the defect it prevents.
MOE_LIVE_MARKER_LINE=""
live_marker_write() {
    local tid="$1" f dir line
    MOE_LIVE_MARKER_LINE=""
    [ -n "$tid" ] && [ -n "${MOE_GITDIR:-}" ] || return 0
    f="$(live_marker_path "$tid")"
    dir="$(dirname "$f")"
    mkdir -p "$dir" 2>/dev/null || {
        echo -e "${YELLOW}[WARN]${NC} [attribution] could not create $dir for the live-session marker of $tid -- a peer's pre-flight may recover this session's work as a checkpoint."
        return 0
    }
    line="$(printf '#moe-live v1 task=%s pid=%s host=%s ns=%s worker=%s session=%s start=%s' \
        "$tid" "$$" "$(live_marker_host)" "$(live_marker_ns)" "${WORKER_ID:-}" "${MOE_SID:-}" "$(proc_start_token "$$")")"
    if printf '%s\n' "$line" > "$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" 2>/dev/null; then
        MOE_LIVE_MARKER_LINE="$line"
    else
        rm -f "$f.tmp.$$" 2>/dev/null || true
        echo -e "${YELLOW}[WARN]${NC} [attribution] could not write the live-session marker for $tid -- a peer's pre-flight may recover this session's work as a checkpoint."
    fi
    return 0
}

# live_marker_remove TASKID -- drop OUR claim. Only ours: a byte-identical
# match against the line this session wrote. A peer that claimed the same task
# after us owns the file, and deleting its marker would re-arm the exact theft
# this whole mechanism prevents.
live_marker_remove() {
    local tid="$1" f
    [ -n "$tid" ] && [ -n "${MOE_GITDIR:-}" ] || return 0
    [ -n "$MOE_LIVE_MARKER_LINE" ] || return 0
    f="$(live_marker_path "$tid")"
    [ -f "$f" ] || return 0
    if [ "$(head -n1 "$f" 2>/dev/null)" = "$MOE_LIVE_MARKER_LINE" ]; then
        rm -f "$f" 2>/dev/null || true
        MOE_LIVE_MARKER_LINE=""
    fi
    return 0
}

# live_marker_clear TASKID -- unconditional delete, ignoring ownership. Only
# two callers may use it: the DONE/ARCHIVED prune (the task is over -- nothing
# left to protect) and the `stale` branch of the recovery gate (the owner is
# PROVEN gone). Never call it on a live owner. Twin: Clear-MoeLiveMarkerFile.
live_marker_clear() {
    [ -n "${1:-}" ] && [ -n "${MOE_GITDIR:-}" ] || return 0
    rm -f "$(live_marker_path "$1")" 2>/dev/null || true
    return 0
}

# proc_alive PID -- 0 when that id belongs to a running process. /proc is
# authoritative where it exists (Linux, WSL and MSYS/Git Bash all have it), so
# an absent /proc/<pid> is a definitive "gone" and the crash path keeps working
# unchanged. `kill -0` is the fallback elsewhere; it answers EPERM for another
# user's process, which reads as gone -- acceptable because a marker is only
# ever written by a seat running as the same user in the same checkout.
proc_alive() {
    case "${1:-}" in ''|*[!0-9]*) return 1 ;; esac
    [ "$1" -gt 0 ] || return 1
    if [ -d /proc ]; then
        [ -d "/proc/$1" ] && return 0
        return 1
    fi
    kill -0 "$1" 2>/dev/null && return 0
    return 1
}

# live_marker_state TASKID -- sets MOE_LIVE_STATE to exactly one of:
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
# Also sets MOE_LIVE_OWNER_* for the caller's message. It ASSIGNS rather than
# echoing (the ps1 twin returns the state as a value) precisely so callers do
# not wrap it in `$(...)`: that subshell would discard every MOE_LIVE_OWNER_*
# assignment and the operator line would come out with empty fields.
MOE_LIVE_STATE="none"
MOE_LIVE_OWNER_PID=""
MOE_LIVE_OWNER_HOST=""
MOE_LIVE_OWNER_NS=""
MOE_LIVE_OWNER_WORKER=""
MOE_LIVE_OWNER_START=""
live_marker_state() {
    local tid="$1" f line now_tok
    MOE_LIVE_STATE="none"
    MOE_LIVE_OWNER_PID=""; MOE_LIVE_OWNER_HOST=""; MOE_LIVE_OWNER_NS=""
    MOE_LIVE_OWNER_WORKER=""; MOE_LIVE_OWNER_START=""
    [ -n "$tid" ] && [ -n "${MOE_GITDIR:-}" ] || return 0
    f="$(live_marker_path "$tid")"
    [ -f "$f" ] || return 0
    line="$(head -n1 "$f" 2>/dev/null)" || line=""
    case "$line" in '#moe-live v1 '*) : ;; *) return 0 ;; esac
    MOE_LIVE_OWNER_PID=$(printf '%s' "$line" | sed -n 's/.* pid=\([^ ]*\).*/\1/p')
    MOE_LIVE_OWNER_HOST=$(printf '%s' "$line" | sed -n 's/.* host=\([^ ]*\).*/\1/p')
    MOE_LIVE_OWNER_NS=$(printf '%s' "$line" | sed -n 's/.* ns=\([^ ]*\).*/\1/p')
    MOE_LIVE_OWNER_WORKER=$(printf '%s' "$line" | sed -n 's/.* worker=\([^ ]*\).*/\1/p')
    MOE_LIVE_OWNER_START=$(printf '%s' "$line" | sed -n 's/.* start=\([^ ]*\).*/\1/p')
    case "$MOE_LIVE_OWNER_PID" in ''|*[!0-9]*) return 0 ;; esac
    if [ "$MOE_LIVE_OWNER_HOST" != "$(live_marker_host)" ] || [ "$MOE_LIVE_OWNER_NS" != "$(live_marker_ns)" ]; then
        MOE_LIVE_STATE="foreign"; return 0
    fi
    if [ "$MOE_LIVE_OWNER_PID" = "$$" ]; then MOE_LIVE_STATE="self"; return 0; fi
    proc_alive "$MOE_LIVE_OWNER_PID" || { MOE_LIVE_STATE="stale"; return 0; }
    # Same id, different process: a recycled id is not the owner. When either
    # side has no token the probe is identity-only (documented in
    # proc_start_token) and a running id counts as the owner -- the safe side.
    now_tok="$(proc_start_token "$MOE_LIVE_OWNER_PID")" || now_tok=""
    if [ -n "$MOE_LIVE_OWNER_START" ] && [ -n "$now_tok" ] && [ "$MOE_LIVE_OWNER_START" != "$now_tok" ]; then
        MOE_LIVE_STATE="stale"; return 0
    fi
    MOE_LIVE_STATE="live"
    return 0
}

# live_marker_foreign_live TASKID -- 0 when SOMEONE ELSE still holds the task's
# bytes (running here, or on a host/namespace we cannot probe). Callers use it
# to stand down without duplicating the state machine.
live_marker_foreign_live() {
    live_marker_state "$1"
    case "$MOE_LIVE_STATE" in
        live|foreign) return 0 ;;
        *) return 1 ;;
    esac
}

# commit_scope PHASE TASKID OUT -- moe.get_commit_scope, with the disk fallback
# (own record + every other .moe/tasks/*.json; policy forced undeclared=never,
# peersActive=true) when the daemon cannot answer. Sets MOE_SCOPE_FALLBACK.
commit_scope() {
    local phase="$1" task_id="$2" out="$3" args="" resp=""
    MOE_SCOPE_FALLBACK=0
    args=$($PYTHON_CMD -c "
import json, sys
d = {'taskId': sys.argv[1], 'workerId': sys.argv[2], 'phase': sys.argv[3]}
if sys.argv[4]:
    d['sessionId'] = sys.argv[4]
if sys.argv[5]:
    d['since'] = sys.argv[5]
print(json.dumps(d))
" "$task_id" "$WORKER_ID" "$phase" "${MOE_SID:-}" "${MOE_PREFLIGHT_ISO:-}" 2>/dev/null) || args=""
    if [ -n "$args" ]; then
        resp=$(moe_rpc get_commit_scope "$args" 2>/dev/null) || resp=""
    fi
    if [ -n "$resp" ] && $PYTHON_CMD -c "
import json, sys
d = json.loads(sys.stdin.read())
sys.exit(0 if isinstance(d, dict) and d.get('taskId') else 1)
" <<< "$resp" 2>/dev/null; then
        printf '%s' "$resp" > "$out"
        return 0
    fi
    MOE_SCOPE_FALLBACK=1
    if ! $PYTHON_CMD - "$PROJECT" "$task_id" > "$out" 2>/dev/null <<'PYEOF'
import glob, json, os, re, sys
project, task_id = sys.argv[1], sys.argv[2]
tasks_dir = os.path.join(project, '.moe', 'tasks')
CI = sys.platform in ('win32', 'darwin')
def norm(raw):
    if not isinstance(raw, str):
        return None
    p = raw.strip()
    if not p or len(p) > 500:
        return None
    p = p.replace('\\', '/')
    if p.startswith('./'):
        p = p[2:]
    if p.startswith('/') or re.match(r'^[A-Za-z]:/', p):
        return None
    if any(seg == '..' for seg in p.split('/')):
        return None
    return p
def key(p):
    return p.lower() if CI else p
class PS:
    def __init__(self):
        self.m = {}
    def add(self, raw):
        n = norm(raw)
        if n is None:
            return None
        k = key(n)
        if k in self.m:
            return self.m[k]
        self.m[k] = n
        return n
    def addall(self, xs):
        if isinstance(xs, list):
            for x in xs:
                self.add(x)
        return self
    def has(self, p):
        n = norm(p)
        return n is not None and key(n) in self.m
    def values(self):
        return list(self.m.values())
def steps(t):
    s = t.get('implementationPlan')
    return s if isinstance(s, list) else []
def tiers(t):
    a = PS()
    for s in steps(t):
        if isinstance(s, dict) and s.get('status') == 'COMPLETED':
            a.addall(s.get('modifiedFiles') or s.get('affectedFiles') or [])
    a.addall(t.get('filesModified')).addall(t.get('declaredFiles')).addall(t.get('touchedFiles'))
    for c in (t.get('commits') or []):
        if not isinstance(c, dict):
            continue
        inf = PS().addall(c.get('inferredPaths'))
        for p in (c.get('paths') or []):
            n = norm(p)
            if n is None or inf.has(n):
                continue
            a.add(n)
    pl = PS()
    for s in steps(t):
        if not isinstance(s, dict):
            continue
        for raw in list(s.get('affectedFiles') or []) + list(s.get('newFiles') or []) + list(s.get('modifiedFiles') or []):
            n = norm(raw)
            if n is None or a.has(n):
                continue
            pl.add(n)
    for raw in (t.get('inferredPaths') or []):
        n = norm(raw)
        if n is None or a.has(n):
            continue
        pl.add(n)
    return a.values(), pl.values()
def load(path):
    try:
        with open(path, encoding='utf-8') as fh:
            d = json.load(fh)
        return d if isinstance(d, dict) else None
    except Exception:
        return None
own = None
for cand in (os.path.join(tasks_dir, task_id + '.json'), os.path.join(tasks_dir, 'task-' + task_id + '.json')):
    own = load(cand)
    if own is not None:
        break
out = {'taskId': task_id, 'fallback': True}
always = []
if own is None:
    out['notFound'] = True
    out.update(title='', status='', asserted=[], declared=[], planned=[], touchedFiles=[], inferredPaths=[], unattributedPaths=[])
else:
    a, pl = tiers(own)
    out.update(title=own.get('title') or '', status=own.get('status') or '', epicId=own.get('epicId'),
               reopenCount=own.get('reopenCount') or 0,
               asserted=a, declared=PS().addall(own.get('declaredFiles')).values(), planned=pl,
               touchedFiles=PS().addall(own.get('touchedFiles')).values(),
               inferredPaths=PS().addall(own.get('inferredPaths')).values(),
               unattributedPaths=PS().addall(own.get('unattributedPaths')).values())
    # Only a key the record really has: an absent one is an unknown owner.
    if 'assignedWorkerId' in own:
        out['assignedWorkerId'] = own['assignedWorkerId']
    always.append('.moe/tasks/' + task_id + '.json')
always.append('.moe/project.json')
for f in sorted(glob.glob(os.path.join(project, '.moe', 'epics', '*.json'))):
    always.append('.moe/epics/' + os.path.basename(f))
# One entry per path: taskId is its first claimant, taskIds every contributing
# open task in record-file order, editingTaskIds those with an IN_PROGRESS step
# naming it. No activity data here, so any IN_PROGRESS step counts (fail closed).
peer = []
by_key = {}
live = []
for f in sorted(glob.glob(os.path.join(tasks_dir, '*.json'))):
    t = load(f)
    if t is None or not t.get('id') or t.get('id') == task_id:
        continue
    if t.get('status') in ('DONE', 'ARCHIVED'):
        continue
    # Liveness is unknown without the daemon: every open task counts as a live
    # peer, so no other task record is ever a board candidate in fallback mode.
    live.append(t.get('id'))
    a2, p2 = tiers(t)
    editing = PS()
    for s in steps(t):
        if isinstance(s, dict) and s.get('status') == 'IN_PROGRESS':
            editing.addall(s.get('affectedFiles')).addall(s.get('newFiles')).addall(s.get('modifiedFiles'))
    for p in a2 + p2:
        e = by_key.get(key(p))
        if e is None:
            e = by_key[key(p)] = {'path': p, 'taskId': t.get('id'), 'taskIds': [], 'editingTaskIds': []}
            peer.append(e)
        if t.get('id') in e['taskIds']:
            continue
        e['taskIds'].append(t.get('id'))
        if editing.has(p):
            e['editingTaskIds'].append(t.get('id'))
out.update(peerDeclared=peer, livePeerIds=live, activePeerIds=live, peersActive=True,
           alwaysInclude=always, excludePrefixes=[],
           policy={'undeclared': 'never', 'contested': 'skip-untouched'})
print(json.dumps(out))
PYEOF
    then
        printf '{"taskId":"%s","notFound":true,"fallback":true,"asserted":[],"planned":[],"peerDeclared":[],"livePeerIds":[],"peersActive":true,"alwaysInclude":[],"excludePrefixes":[],"policy":{"undeclared":"never","contested":"skip-untouched"}}' "$task_id" > "$out"
    fi
    return 0
}

# landing_owner_guard TASKID SCOPE_JSON -- may this session land the task's
# bytes? 0 = yes; 1 = no, with LAND_GUARD_CODE / LAND_GUARD_DETAIL. Twin:
# Get-MoeOwnerGuard; the rule is **Owner guard** in scripts/CLAUDE.md. Only the
# assignee lands while it is protected (assigneeProtected; assigneeAlive is
# presence, not death) or another seat's attempt is finalizing; only a JSON
# false clears a foreign owner, anything else is OWNER_UNKNOWN. The finalizing
# attempt comes from get_commit_scope.finalizingAttempt; .moe/attempts is
# scanned only when that field is absent (older daemon) or malformed, or the
# scope is the disk fallback.
# ponytail: the scope read and the landing CAS are two steps, not one atomic check.
landing_owner_guard() {
    local out=""
    LAND_GUARD_CODE="MOE_COMMIT_REFUSED_OWNER_UNKNOWN"; LAND_GUARD_DETAIL="the ownership check did not run"
    out=$($PYTHON_CMD - "$1" "$2" "${WORKER_ID:-}" "${MOE_SCOPE_FALLBACK:-0}" "$PROJECT" <<'PYEOF' 2>/dev/null
import glob, json, os, sys
tid, scope_f, me, fallback, project = sys.argv[1:6]
ACTIVE, UNKNOWN = 'MOE_COMMIT_REFUSED_ACTIVE_ASSIGNEE', 'MOE_COMMIT_REFUSED_OWNER_UNKNOWN'
def verdict():
    try:
        with open(scope_f, encoding='utf-8') as fh:
            d = json.load(fh)
    except Exception:
        return UNKNOWN, 'its commit scope is unreadable'
    if not isinstance(d, dict) or d.get('taskId') != tid or 'assignedWorkerId' not in d:
        return UNKNOWN, 'its commit scope names no owner'
    owner = d['assignedWorkerId']
    if owner is not None and not isinstance(owner, str):
        return UNKNOWN, 'its commit scope has a malformed owner'
    if me and owner == me:
        return '', ''
    if owner is not None:
        protected = d.get('assigneeProtected')
        if fallback == '1':
            return UNKNOWN, 'it is assigned to %s and the daemon is unreachable' % owner
        if protected is True:
            return ACTIVE, 'it is assigned to %s, a live seat or one holding an open attempt' % owner
        if protected is not False:
            return UNKNOWN, 'it is assigned to %s with no assigneeProtected answer' % owner
    fa = d.get('finalizingAttempt')
    if fallback != '1' and 'finalizingAttempt' in d and (fa is None or (isinstance(fa, dict)
            and isinstance(fa.get('attemptId'), str) and fa['attemptId'].strip()
            and isinstance(fa.get('workerId'), str) and fa['workerId'].strip()
            and type(fa.get('generation')) is int and 1 <= fa['generation'] <= 9007199254740991)):
        if fa is not None and fa['workerId'] != me:
            return ACTIVE, 'attempt %s of %s is still finalizing' % (fa['attemptId'], fa['workerId'])
        return '', ''
    for f in sorted(glob.glob(os.path.join(project, '.moe', 'attempts', '*.json'))):
        try:
            with open(f, encoding='utf-8-sig') as fh:
                t = fh.read()
            if tid not in t:   # raw-text pre-filter, a superset of the taskId match below
                continue
            a = json.loads(t)
        except Exception:
            continue
        if not isinstance(a, dict) or a.get('phase') != 'finalizing' or a.get('taskId') != tid:
            continue
        aid, w, g = a.get('id'), a.get('workerId'), a.get('generation')
        if isinstance(aid, str) and aid.strip() and isinstance(w, str) and w.strip() and w != me \
                and type(g) is int and 1 <= g <= 9007199254740991:
            return ACTIVE, 'attempt %s of %s is still finalizing' % (aid, w)
    return '', ''
code, detail = verdict()
sys.stdout.write(code + '\x1f' + detail.replace('\x1f', ' ').replace('\n', ' ') + '\x1f')
PYEOF
    ) || out=""
    [ -n "$out" ] || return 1
    { IFS= read -r -d $'\x1f' LAND_GUARD_CODE; IFS= read -r -d $'\x1f' LAND_GUARD_DETAIL; } <<< "$out" 2>/dev/null || true
    [ -z "$LAND_GUARD_CODE" ]
}

# landing_refuse_owner KIND -- record landing_owner_guard's refusal (no sha, ref,
# push or path field) and fill the session-ended summary; no byte, index entry,
# ref or baseline row is touched. ATTR_DIR must be a fresh empty directory.
landing_refuse_owner() {
    LAND_OUTCOME="refused"; LAND_CODE="$LAND_GUARD_CODE"; LAND_TOOL_FILE_EFFECTIVE=""
    echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $LAND_GUARD_DETAIL; this session is not its owner, so it lands none of the task's bytes (tree and baseline left as they are)."
    record_commit_rpc "refused" "$1" "" "" "$LAND_CODE" "$LAND_GUARD_DETAIL" "" "" "" || true
    MOE_LANDING_DONE=true
    LAND_SUMMARY_SHA="none"; LAND_SUMMARY_KIND="$1"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_HELD=""
    LAND_SUMMARY_OUTCOME="refused"; LAND_SUMMARY_CODE="$LAND_CODE"
}

# strong_landing_task TASKID -- 0 when a wrapper- or daemon-written record names
# the task's profile verified-local (CQ-V08b): this session's pinned profile for
# its own task, the newest readable .moe/attempts record of the task (highest
# generation; an unreadable record is skipped, never trusted), or the task's
# receipt journal's own profile. Never an environment variable a CLI can set.
# Twin: Test-MoeStrongLandingTask.
strong_landing_task() {
    [ "$1" = "${PREFLIGHT_TASK_ID:-}" ] && [ "${PINNED_ATTEMPT_PROFILE:-}" = verified-local ] && return 0
    $PYTHON_CMD - "$PROJECT" "$1" "$(receipt_journal_path "$1")" <<'PY' 2>/dev/null
import glob,json,os,sys
project,task,journal=sys.argv[1:]
def load(p):
    try:
        d=json.load(open(p,encoding='utf-8-sig'))
        return d if isinstance(d,dict) else None
    except Exception: return None
def load_attempt(p):
    # Raw-text pre-filter, a superset of the taskId match below: a file whose text lacks task is never parsed.
    try:
        t=open(p,encoding='utf-8-sig').read()
        if task not in t: return None
        d=json.loads(t)
        return d if isinstance(d,dict) else None
    except Exception: return None
def strong(d):
    s=d.get('executionPolicySnapshot')
    return isinstance(s,dict) and s.get('profile')=='verified-local'
records=[a for a in map(load_attempt,glob.glob(os.path.join(project,'.moe','attempts','*.json')))
         if a is not None and a.get('taskId')==task and type(a.get('generation')) is int]
# A generation tie counts as strong: fail closed.
newest=max(((a['generation'],strong(a)) for a in records),default=(0,False))
j=load(journal) if journal else None
sys.exit(0 if newest[1] or (j is not None and j.get('profile')=='verified-local') else 1)
PY
}

# landing_refuse_strong KIND -- under the strong profile only a verified
# completion moves the target: record the checkpoint's refusal and fill the
# session-ended summary. No byte, index entry, ref, rescue ref or baseline row
# is touched, so the bytes stay for that completion. Twin: Send-MoeStrongRefusal.
landing_refuse_strong() {
    LAND_OUTCOME="refused"; LAND_CODE="MOE_COMMIT_REFUSED_STRONG_CHECKPOINT"; LAND_TOOL_FILE_EFFECTIVE=""
    local detail="it runs under the strong profile (verified-local), where only a verified completion moves $(current_branch_name)"
    echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $detail; its bytes and baseline stay for that completion (no ref, rescue ref or index written)."
    record_commit_rpc "refused" "$1" "" "" "$LAND_CODE" "$detail" "" "" "" || true
    MOE_LANDING_DONE=true
    LAND_SUMMARY_SHA="none"; LAND_SUMMARY_KIND="$1"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_HELD=""
    LAND_SUMMARY_OUTCOME="refused"; LAND_SUMMARY_CODE="$LAND_CODE"
}

# resolve_attribution MODE TASKID SNAPSHOT B_FILE U_FILE TOOL_FILE SCOPE_JSON OUT_DIR POLICY_OVERRIDE
# The exact tiered algorithm (see docs/CONFIGURATION.md "attribution"), in ONE
# python pass -- bash 3.2 has no associative arrays. Writes NUL-terminated
# records into OUT_DIR: candidates (reason\tblob\tpath), skipped (code\tpath),
# unattributed (blob\tpath), contested (peer\tpath), missing (path), own
# (blob\tpath: the dirty paths whose bytes this task can vouch for, which a
# baseline rewrite carries to its next session as C rows), plus a KEY=VALUE
# summary. MODE carry writes `own` only. Tiers: BOARD (own task record always;
# project.json / epics / non-live-peer records when changed) > DENY (.moe/**,
# .mcp.json, .codex/**, .gemini/**, .grok/**, .claude/agents/**,
# .claude/settings.local.json, untracked .serena/**, .worktrees/**,
# .moe-worktree*, attribution.exclude) > ASSERTED ∪ TOOL ∪ own Serena memories
# (CONTESTED when a peer declared them too; committed regardless of the
# baseline, except that a path asserted only by history -- not declare_files,
# not TOOL -- whose bytes this task did not produce is MOE_ATTR_ASSERTED_FOREIGN)
# > PEER-declared (skipped) > PREEXISTING (dirty before the task and
# untouched: NEVER committed, the hard constraint) > PLANNED (plan-declared,
# changed since baseline) > MEASURED (undeclared, changed; policy 'always', or
# 'solo' with no active peer; inferred=true, never promoted) > UNATTRIBUTED
# (reported, never staged). LAND_EVIDENCE_FILE names the pre-flight evidence
# (P rows, see baseline_path) of the session whose bytes land; '' = none.
# LAND_PREFLIGHT_DIRTY names this session's whole pre-flight dirty snapshot
# (the skip-untouched idle-peer exception); '' = none, the exception is off.
LAND_EVIDENCE_FILE=""
LAND_PREFLIGHT_DIRTY=""
resolve_attribution() {
    local mode="$1" tid="$2" snap="$3" bfile="$4" ufile="$5" toolfile="$6" scopefile="$7" outdir="$8" override="${9:-}"
    mkdir -p "$outdir" 2>/dev/null || return 1
    MOE_PY_UNDECLARED="$CS_ATTR_UNDECLARED" MOE_PY_CONTESTED="$CS_ATTR_CONTESTED" MOE_PY_EXCLUDE="$CS_ATTR_EXCLUDE" \
    MOE_PY_BOARD_STATE="$CS_COMMIT_BOARD_STATE" MOE_PY_POLICY_OVERRIDE="$override" \
    MOE_PY_BASE="${10:-}" MOE_PY_INDEX="${11:-}" MOE_PY_EVIDENCE="${LAND_EVIDENCE_FILE:-}" \
    MOE_PY_PREFLIGHT_DIRTY="${LAND_PREFLIGHT_DIRTY:-}" \
    MOE_GIT_TOP="$MOE_TOP" MOE_GIT_REL="$MOE_REL" MOE_GIT_DIR="$MOE_GITDIR" \
    $PYTHON_CMD - "$mode" "$tid" "$snap" "$bfile" "$ufile" "$toolfile" "$scopefile" "$outdir" 2>"$outdir/attr.err" <<'PYEOF'
import json, os, re, subprocess, sys
mode, task_id, snap_f, b_f, u_f, tool_f, scope_f, out_dir = sys.argv[1:9]
env = os.environ
top = (env.get('MOE_GIT_TOP') or '').replace('\\', '/').rstrip('/')
rel = env.get('MOE_GIT_REL') or ''
undeclared = env.get('MOE_PY_UNDECLARED') or 'solo'
contested_policy = env.get('MOE_PY_CONTESTED') or 'skip-untouched'
board_state = (env.get('MOE_PY_BOARD_STATE') or 'true') == 'true'
override = env.get('MOE_PY_POLICY_OVERRIDE') or ''
if override == 'never':
    undeclared = 'never'
exclude_extra = [e for e in (env.get('MOE_PY_EXCLUDE') or '').split('\x1e') if e]
CI = sys.platform in ('win32', 'darwin')
def key(p):
    return p.lower() if CI else p
def norm_decl(raw):
    # ROOT-relative declared path -> TOP-relative; None when unusable.
    if not isinstance(raw, str):
        return None
    p = raw.strip().replace('\\', '/')
    if not p:
        return None
    while p.startswith('./'):
        p = p[2:]
    if p.startswith('/') or re.match(r'^[A-Za-z]:/', p):
        return None
    if any(seg == '..' for seg in p.split('/')):
        return None
    p = p.rstrip('/')
    return (rel + p) if p else None
def norm_top(raw):
    if not isinstance(raw, str):
        return None
    p = raw.replace('\\', '/')
    while p.startswith('./'):
        p = p[2:]
    return p or None
def read_rows(path):
    rows = []
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as fh:
            for line in fh:
                line = line.rstrip('\n').rstrip('\r')
                if line:
                    rows.append(line.split('\t'))
    except Exception:
        pass
    return rows
S = {}
for parts in ([] if mode == 'index' else read_rows(snap_f)):
    if len(parts) < 3:
        continue
    p = norm_top('\t'.join(parts[2:]))
    if p:
        S[key(p)] = (p, parts[0], parts[1])
B = {}
for parts in read_rows(b_f):
    if len(parts) < 2:
        continue
    p = norm_top('\t'.join(parts[1:]))
    if p:
        B[key(p)] = parts[0]
TOOL = set()
try:
    with open(tool_f, encoding='utf-8', errors='surrogateescape') as fh:
        for line in fh:
            p = norm_top(line.rstrip('\n').rstrip('\r'))
            if p:
                TOOL.add(key(p))
except Exception:
    pass
try:
    with open(scope_f, encoding='utf-8') as fh:
        scope = json.load(fh)
    if not isinstance(scope, dict):
        scope = {}
except Exception:
    scope = {}
def decl_set(lst):
    out = {}
    if isinstance(lst, list):
        for raw in lst:
            n = norm_decl(raw)
            if n:
                out.setdefault(key(n), n)
    return out
ASSERTED = decl_set(scope.get('asserted'))
# moe.declare_files: the part of ASSERTED committed regardless of the
# baseline. None = a daemon older than the field, which keeps that behaviour
# for every ASSERTED path (ps1 twin: Scope.Declared).
DECLARED = decl_set(scope.get('declared')) if isinstance(scope.get('declared'), list) else None
PLANNED = dict((k, v) for k, v in decl_set(scope.get('planned')).items() if k not in ASSERTED)
PEER = {}
# PEER_IDLE[k]: every entry for k reports peerActive as a JSON false. Absent,
# null or anything else (an older daemon, the disk fallback) is active.
PEER_IDLE = {}
# PEER_IDS[k]: every contesting task of k, the first entry's taskId first, then
# each entry's taskIds (first-seen order). PEER_EDITING[k]: those mid-step on k
# with a live session (editingTaskIds). A missing or non-list field (an older
# daemon) gives [taskId] and [], which lands byte-for-byte as before.
# PEER_ACTIVE_IDS[k]: those with a session (activeTaskIds), set only when an
# entry for k carries that list.
PEER_IDS = {}
PEER_EDITING = {}
PEER_ACTIVE_IDS = {}
def id_list(v):
    return [x for x in v if isinstance(x, str) and x] if isinstance(v, list) else []
for ent in (scope.get('peerDeclared') or []):
    if isinstance(ent, dict):
        n = norm_decl(ent.get('path'))
        if n:
            PEER.setdefault(key(n), str(ent.get('taskId') or ''))
            PEER_IDLE[key(n)] = PEER_IDLE.get(key(n), True) and (ent.get('peerActive') is False)
            ids = PEER_IDS.setdefault(key(n), [PEER[key(n)]])
            editing = PEER_EDITING.setdefault(key(n), [])
            for t in id_list(ent.get('taskIds')):
                if t and t not in ids:
                    ids.append(t)
            for t in id_list(ent.get('editingTaskIds')):
                if t not in editing:
                    editing.append(t)
            if isinstance(ent.get('activeTaskIds'), list):
                active = PEER_ACTIVE_IDS.setdefault(key(n), [])
                for t in id_list(ent.get('activeTaskIds')):
                    if t not in active:
                        active.append(t)
# peer_order(k): PEER_IDS[k] in cause order -- editing, then active, then the
# rest, each in PEER_IDS order -- so contested rows, trailers and held= name
# the cause first (at 8f62fa0f held= named idle task-001d8ab3 while live
# task-1e7f5a2d held the path). Built from PEER_IDS only: never a new id.
# Without activeTaskIds (an older daemon, the disk fallback): PEER_IDS order.
def peer_order(k):
    ids, editing, active = PEER_IDS[k], PEER_EDITING.get(k, []), PEER_ACTIVE_IDS.get(k)
    if active is None:
        return ids
    return [t for t in ids if t in editing] \
        + [t for t in ids if t not in editing and t in active] \
        + [t for t in ids if t not in editing and t not in active]
# This session's whole pre-flight dirty snapshot (blob, xy, path rows) as a
# key set; None = none (a recovery landing, a failed copy): no exception.
PREFLIGHT_DIRTY = None
pd_f = env.get('MOE_PY_PREFLIGHT_DIRTY') or ''
if pd_f and os.path.isfile(pd_f):
    try:
        with open(pd_f, encoding='utf-8', errors='surrogateescape') as fh:
            pd_lines = fh.read().split('\n')
        PREFLIGHT_DIRTY = set()
        for line in pd_lines:
            parts = line.rstrip('\r').split('\t')
            p = norm_top('\t'.join(parts[2:])) if len(parts) >= 3 else None
            if p:
                PREFLIGHT_DIRTY.add(key(p))
    except Exception:
        PREFLIGHT_DIRTY = None
peers_active = bool(scope.get('peersActive'))
if override == 'never' or scope.get('fallback'):
    peers_active = True
always_include = decl_set(scope.get('alwaysInclude'))
exclude_prefixes = [n for n in (norm_decl(e) for e in (scope.get('excludePrefixes') or []) if isinstance(e, str)) if n]
exclude_prefixes += [n for n in (norm_decl(e) for e in exclude_extra) if n]
MINE = set(ASSERTED) | TOOL
own_records = set()
for name in (task_id + '.json', 'task-' + task_id + '.json'):
    n = norm_decl('.moe/tasks/' + name)
    if n:
        own_records.add(key(n))
board_always = set(own_records) if board_state else set()
board_changed = set(k for k in always_include if k not in own_records) if board_state else set()
if board_state and not always_include:
    n = norm_decl('.moe/project.json')
    if n:
        board_changed.add(key(n))
roots = [key(rel)] + ([''] if rel else [])
def is_epic_record(pk):
    # THIS project's epics only (REL-prefixed): when the Moe project is nested
    # in a larger repo, an OUTER `.moe/epics/*.json` belongs to another fleet
    # and must fall through to denied() (bare root stays in `roots`), never
    # become this task's BOARD candidate.
    head = key(rel) + '.moe/epics/'
    return pk.startswith(head) and pk.endswith('.json') and '/' not in pk[len(head):]
def denied(p, xy):
    pk = key(p)
    for pre in roots:
        if pk.startswith(pre + '.moe/'):
            return True
        if pk == pre + '.mcp.json' or pk == pre + '.claude/settings.local.json':
            return True
        if pk.startswith(pre + '.codex/') or pk.startswith(pre + '.gemini/') or pk.startswith(pre + '.grok/') or pk.startswith(pre + '.claude/agents/'):
            return True
        if pk.startswith(pre + 'logs/moe-usage/'):
            return True
        if pk.startswith(pre + '.serena/') and xy == '??':
            return True
        if pk.startswith(pre + '.worktrees/') or pk.startswith(pre + '.moe-worktree'):
            return True
    for ex in exclude_prefixes:
        ek = key(ex)
        if pk == ek or pk.startswith(ek.rstrip('/') + '/'):
            return True
    return False
def own_memory(p, xy):
    if xy == '??':
        return False
    pk = key(p)
    if '.serena/memories/' not in pk:
        return False
    return key(task_id) in pk.rsplit('/', 1)[-1]
def changed(pk, blob):
    if pk not in B:
        return True
    return blob == '?' or B[pk] != blob
# Evidence for the historically-asserted rule: the P rows of the session whose
# bytes land -- the paths dirty at its pre-flight that were not carried as
# this task's own (C rows) -- with their blobs then. Unlike B, whose blobs
# can be days older than the session, these are that session's own snapshot.
# No evidence (a pre-flight that could not snapshot) fails closed: only TOOL.
PRE = None
ev_f = env.get('MOE_PY_EVIDENCE') or ''
if ev_f and os.path.isfile(ev_f):
    PRE = {}
    for parts in read_rows(ev_f):
        if len(parts) >= 3 and parts[0] == 'P':
            p = norm_top('\t'.join(parts[2:]))
            if p:
                PRE[key(p)] = parts[1]
def own_bytes(pk, blob):
    # This task produced the bytes: its session's editing tools wrote them, or
    # they differ from what was already dirty when the session started.
    if pk in TOOL or blob == '?':
        return True
    return PRE is not None and PRE.get(pk) != blob
own = []
for pk in sorted(S):
    if not denied(S[pk][0], S[pk][2]) and own_bytes(pk, S[pk][1]):
        own.append(S[pk][1] + '\t' + S[pk][0])
with open(os.path.join(out_dir, 'own'), 'w', encoding='utf-8', errors='surrogateescape', newline='') as fh:
    fh.write(''.join(rec + '\0' for rec in own))
if mode == 'carry':
    sys.exit(0)
if mode == 'worktree':
    # A task worktree holds this task's bytes only (design §3.2): no baseline,
    # no tiers. Every dirty path lands except DENY = denied() plus
    # .claude/skills/** (the link the launch makes), .serena/project.yml (WT-06
    # rewrites W's copy to project_name <name>@<taskId> at every launch, so it is
    # tooling's, never task bytes, even when the project tracks it and git shows
    # ' M'; denied() holds .serena/** only while untracked), .moe/** with no BOARD
    # exception. Ps1 twin: Test-MoeDenyPathWorktree.
    def denied_wt(p, xy):
        pk = key(p)
        return denied(p, xy) or any(pk == pre + '.claude/skills' or pk.startswith(pre + '.claude/skills/') or pk == pre + '.serena/project.yml' for pre in roots)
    held = set(pk for pk in S if denied_wt(S[pk][0], S[pk][2]))
    recs = {'candidates': [('WORKTREE', S[pk][1], S[pk][0]) for pk in sorted(S) if pk not in held],
            'skipped': [('MOE_ATTR_EXCLUDED', S[pk][0]) for pk in sorted(held)],
            'unattributed': [], 'contested': [], 'missing': []}
    for name, rows in recs.items():
        with open(os.path.join(out_dir, name), 'w', encoding='utf-8', errors='surrogateescape', newline='') as fh:
            fh.write(''.join('\t'.join(r) + '\0' for r in rows))
    with open(os.path.join(out_dir, 'summary'), 'w', newline='') as fh:
        n = len(recs['candidates'])
        fh.write('N_CANDIDATES=%d\nN_NON_BOARD=%d\nN_SKIPPED=%d\nN_EXCLUDED=%d\n' % (n, n, len(held), len(held)))
    sys.exit(0)
cands, skipped, unattributed, contested, missing = [], [], [], [], []
n_pre = n_exc = n_inf = n_foreign = 0
for pk in sorted(S):
    p, blob, xy = S[pk]
    if pk in board_always:
        cands.append(('BOARD', blob, p))
        continue
    if pk in board_changed or (board_state and is_epic_record(pk)):
        if changed(pk, blob):
            cands.append(('BOARD', blob, p))
        else:
            skipped.append(('MOE_ATTR_EXCLUDED', p))
            n_exc += 1
        continue
    if denied(p, xy):
        skipped.append(('MOE_ATTR_EXCLUDED', p))
        n_exc += 1
        continue
    if pk in MINE or own_memory(p, xy):
        if pk in PEER:
            order = peer_order(pk)
            for t in order:
                contested.append((t, p))
            if contested_policy == 'skip':
                skipped.append(('MOE_ATTR_CONTESTED', p))
                continue
            # A contesting task mid-step on the path holds it even when this
            # session's tool wrote it: completion e67ca0e swept such a peer's
            # unfinished hunks. This only adds holds (ps1 twin).
            if contested_policy == 'skip-untouched' and PEER_EDITING.get(pk):
                skipped.append(('MOE_ATTR_CONTESTED_EDITING(%s)' % PEER_EDITING[pk][0], p))
                continue
            # 'skip-untouched' (default since 2026-09-06): a contested path
            # lands only when THIS session's editing tools wrote it -- an
            # untouched one carries the PEER's unlanded hunks (ps1 twin).
            # Idle-peer exception: a path clean at this session's pre-flight,
            # whose every contesting task has had no session since (no active
            # assignee, open attempt or attempt phase change), holds only this
            # session's bytes (a Bash or python edit leaves no TOOL witness).
            # A path already dirty at pre-flight stays held even if this
            # session rewrote it: it can carry the peer's earlier hunks.
            idle_clean = PREFLIGHT_DIRTY is not None and pk not in PREFLIGHT_DIRTY \
                and PEER_IDLE.get(pk) is True
            if contested_policy == 'skip-untouched' and pk not in TOOL and not idle_clean:
                skipped.append(('MOE_ATTR_CONTESTED_UNTOUCHED(%s)' % order[0], p))
                continue
        # Asserted only by history (filesModified, completed steps, prior
        # commits, touchedFiles -- never declare_files): a claim on the PATH,
        # not on whatever bytes sit in it now. Bytes that were already dirty
        # when the session started and are untouched since are someone
        # else's (2026-09-30: a foreign edit to a delivered file landed under
        # the task whose filesModified named it) -- skipped, never staged.
        if DECLARED is not None and pk in ASSERTED and pk not in DECLARED \
                and not own_memory(p, xy) and not own_bytes(pk, blob):
            skipped.append(('MOE_ATTR_ASSERTED_FOREIGN', p))
            n_foreign += 1
            continue
        cands.append(('ASSERTED', blob, p))
        continue
    if pk in PEER:
        skipped.append(('MOE_ATTR_PEER_DECLARED(%s)' % PEER[pk], p))
        continue
    if not changed(pk, blob):
        skipped.append(('MOE_ATTR_PREEXISTING', p))
        n_pre += 1
        continue
    if pk in PLANNED:
        cands.append(('PLANNED', blob, p))
        continue
    if undeclared == 'always' or (undeclared == 'solo' and not peers_active):
        cands.append(('MEASURED', blob, p))
        n_inf += 1
        continue
    unattributed.append((blob, p))
# Internal final-index validation reuses the same lexer/closure, but never
# re-applies ownership policy to the builder's already-attributed staged set.
if mode == 'index':
    with open(snap_f, encoding='utf-8', errors='surrogateescape') as fh:
        cands = [tuple(row.split('\t', 2)) for row in fh.read().split('\0') if row]
    if any(len(c) != 3 for c in cands) or not env.get('MOE_PY_INDEX'):
        raise ValueError('MOE_IMPORTEE_INDEX_INPUT_INVALID')
# MERGE GUARD (ps1 twin: Get-MoeMergeHeldPaths). A candidate unmerged in the
# shared index, or whose bytes hold a line starting '<<<<<<< ' or '>>>>>>> '
# while a merge, rebase, cherry-pick or revert is in progress, is held as
# MOE_ATTR_MERGE_IN_PROGRESS: it stays out of the commit and its bytes stay in
# the working tree for whoever concludes the operation (2026-12-13: a
# checkpoint landed five files mid-merge with their markers, and the branch
# stopped compiling). A bare '=======' is no marker: setext headings use it.
# Before the importee guard, so an importer of a held path is held too. Every
# landing passes the git dir (git_top); with none there is no merge state to
# read, and with one an unreadable index fails the landing.
git_dir = env.get('MOE_GIT_DIR') or ''
if mode != 'index' and cands and git_dir:
    r = subprocess.run(['git', '-C', top, 'ls-files', '-u', '-z'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if r.returncode != 0:
        raise ValueError('MOE_MERGE_STATE_UNREADABLE')
    unmerged = set(key(rec.split('\t', 1)[1]) for rec in r.stdout.decode('utf-8', 'surrogateescape').split('\0') if '\t' in rec)
    in_progress = any(os.path.exists(os.path.join(git_dir, n))
                      for n in ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'))
    def has_markers(p):
        full = (top + '/' + p) if top else p
        if os.path.islink(full) or not os.path.isfile(full):
            return False
        try:
            with open(full, 'rb') as fh:
                return any(line.startswith((b'<<<<<<< ', b'>>>>>>> ')) for line in fh)
        except OSError:
            return True
    merge_held = set(key(c[2]) for c in cands if key(c[2]) in unmerged or (in_progress and has_markers(c[2])))
    skipped += [('MOE_ATTR_MERGE_IN_PROGRESS', c[2]) for c in cands if key(c[2]) in merge_held]
    cands = [c for c in cands if key(c[2]) not in merge_held]
# IMPORTEE GUARD (ps1 twin: Get-MoeMissingImportees). A landing source file
# must not import a relative module that is neither in HEAD nor landing in
# this same commit; such a path stays dirty, is reported as unattributed and
# lands at the next exit once its importee is in HEAD or declared.
SRC_EXT = ('.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx')
def relative_imports(source, jsx_source=False):
    # Lex first: comments, strings, regex bodies and template text are not code.
    # Template interpolations ARE code and feed the same token stream recursively.
    tokens, i, size = [], 0, len(source)
    def escape():
        nonlocal i
        if i >= size:
            raise ValueError('unterminated escape')
        ch = source[i]
        i += 1
        if ch in '\r\n':
            if ch == '\r' and i < size and source[i] == '\n':
                i += 1
            return ''
        if ch in ('x', 'u'):
            if ch == 'u' and i < size and source[i] == '{':
                end = source.find('}', i + 1)
                if end < 0:
                    raise ValueError('unterminated unicode escape')
                value = chr(int(source[i + 1:end], 16))
                i = end + 1
                return value
            count = 2 if ch == 'x' else 4
            digits = source[i:i + count]
            if len(digits) != count or not re.fullmatch('[0-9a-fA-F]+', digits):
                raise ValueError('invalid character escape')
            i += count
            return chr(int(digits, 16))
        return {'n': '\n', 'r': '\r', 't': '\t', 'b': '\b', 'f': '\f', 'v': '\v', '0': '\0'}.get(ch, ch)
    def quoted(quote):
        nonlocal i
        i += 1
        value = ''
        while i < size:
            ch = source[i]
            i += 1
            if ch == quote:
                return value
            if ch in '\r\n':
                raise ValueError('unterminated string')
            value += escape() if ch == '\\' else ch
        raise ValueError('unterminated string')
    def template():
        nonlocal i
        i += 1
        value, interpolated = '', False
        while i < size:
            ch = source[i]
            i += 1
            if ch == '`':
                tokens.append(('literal' if interpolated else 'string', value))
                return
            if ch == '\\':
                value += escape()
            elif ch == '$' and i < size and source[i] == '{':
                i += 1
                interpolated = True
                tokens.append(('punct', '('))
                scan(True)
                tokens.append(('punct', ')'))
            else:
                value += ch
        raise ValueError('unterminated template')
    def looks_like_jsx():
        if not jsx_source:
            return False
        if source.startswith('<>', i):
            return True
        match = re.match(r'<([A-Za-z_$][\w.$:-]*)(?=[\s/>])', source[i:])
        if not match:
            return False
        # TSX generic arrows (<T extends X>) are not tags. A tag either closes
        # itself or has its matching close; plain .ts never enters JSX mode.
        close = r'</' + re.escape(match.group(1)) + r'\s*>'
        return bool(re.search(close, source[i:]) or re.match(r'<[^>]+/\s*>', source[i:]))
    def jsx():
        nonlocal i
        depth = 0
        while i < size:
            if source[i] == '<':
                i += 1
                closing = i < size and source[i] == '/'
                if closing:
                    i += 1
                self_closed = False
                while i < size and source[i] != '>':
                    ch = source[i]
                    if ch in ('"', "'"):
                        quoted(ch)
                    elif ch == '{':
                        i += 1
                        tokens.append(('punct', '('))
                        scan(True)
                        tokens.append(('punct', ')'))
                    elif source.startswith('/>', i):
                        self_closed = True
                        i += 1
                    else:
                        i += 1
                if i >= size:
                    raise ValueError('unterminated JSX tag')
                i += 1
                if closing:
                    depth -= 1
                elif not self_closed:
                    depth += 1
                if depth == 0:
                    tokens.append(('literal', 'jsx'))
                    return
            elif source[i] == '{':
                i += 1
                tokens.append(('punct', '('))
                scan(True)
                tokens.append(('punct', ')'))
            else:
                i += 1
        raise ValueError('unterminated JSX')
    def scan(interpolation=False):
        nonlocal i
        depth = 0
        while i < size:
            ch = source[i]
            if ch.isspace():
                i += 1
                continue
            if source.startswith('//', i):
                end = source.find('\n', i + 2)
                i = size if end < 0 else end + 1
                continue
            if source.startswith('/*', i):
                end = source.find('*/', i + 2)
                if end < 0:
                    raise ValueError('unterminated comment')
                i = end + 2
                continue
            if ch in ('"', "'"):
                tokens.append(('string', quoted(ch)))
                continue
            if ch == '`':
                template()
                continue
            if ch == '<' and looks_like_jsx():
                jsx()
                continue
            previous = tokens[-1][1] if tokens else ''
            # '>' includes the end of =>: arrow expression bodies may begin
            # with regex literals. Keep this context in the PowerShell twin.
            if ch == '/' and previous in ('', '=', '(', '[', '{', ',', ':', ';', '!', '?', '&', '|', '>', 'return', 'throw', 'yield', 'case', 'void', 'typeof', 'delete'):
                i += 1
                in_class, closed = False, False
                while i < size:
                    part = source[i]
                    i += 1
                    if part == '\\':
                        i += 1
                    elif part in '\r\n':
                        break
                    elif part == '[':
                        in_class = True
                    elif part == ']':
                        in_class = False
                    elif part == '/' and not in_class:
                        closed = True
                        break
                if not closed:
                    raise ValueError('unterminated regex')
                while i < size and source[i].isalpha():
                    i += 1
                tokens.append(('literal', 'regex'))
                continue
            if ch.isalpha() or ch in '_$':
                start = i
                i += 1
                while i < size and (source[i].isalnum() or source[i] in '_$'):
                    i += 1
                tokens.append(('name', source[start:i]))
                continue
            i += 1
            if ch == '{':
                depth += 1
            elif ch == '}':
                if interpolation and depth == 0:
                    return
                depth -= 1
            tokens.append(('punct', ch))
        if interpolation:
            raise ValueError('unterminated interpolation')
    scan()
    imports = []
    for pos, token in enumerate(tokens):
        if token[0] != 'name' or token[1] not in ('import', 'export', 'require'):
            continue
        if pos > 0 and tokens[pos - 1][1] == '.':
            continue
        rest = tokens[pos + 1:]
        spec = None
        if token[1] in ('import', 'require') and len(rest) >= 3 and rest[0][1] == '(' and rest[1][0] == 'string' and rest[2][1] in (')', ','):
            spec = rest[1][1]
        elif token[1] == 'import' and rest and rest[0][0] == 'string':
            spec = rest[0][1]
        elif token[1] in ('import', 'export'):
            for j, part in enumerate(rest):
                if part == ('name', 'from') and j + 1 < len(rest) and rest[j + 1][0] == 'string':
                    spec = rest[j + 1][1]
                    break
                if part[0] != 'name' and part[1] not in ('{', '}', ',', '*'):
                    break
        if spec is not None and spec.startswith(('./', '../')):
            imports.append(spec)
    return imports
def head_paths():
    try:
        target = env.get('MOE_PY_BASE', '') if mode == 'index' else 'HEAD'
        if not target:
            return set()
        r = subprocess.run(['git', '-C', top, 'ls-tree', '-r', '--name-only', '-z', target], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if r.returncode != 0:
            # Prove an unborn symbolic HEAD; other read failures are not empty trees.
            if mode != 'index':
                sym = subprocess.run(['git', '-C', top, 'symbolic-ref', '-q', 'HEAD'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                if sym.returncode == 0:
                    ref = sym.stdout.decode('utf-8', 'strict').strip()
                    absent = subprocess.run(['git', '-C', top, 'show-ref', '--verify', '--quiet', ref], stderr=subprocess.DEVNULL)
                    if absent.returncode == 1:
                        return set()
            return None
        return set(key(n) for n in r.stdout.decode('utf-8', 'surrogateescape').split('\0') if n)
    except Exception:
        return None
def resolve_rel(dirname, spec):
    parts = [s for s in dirname.split('/') if s]
    for seg in spec.split('/'):
        if seg in ('', '.'):
            continue
        if seg == '..':
            if not parts:
                return None
            parts.pop()
            continue
        parts.append(seg)
    return '/'.join(parts)
def importee_present(target, head, landing):
    stem, ext = os.path.splitext(target)
    ext = ext.lower()
    cands = [target]
    if ext == '.js':
        cands += [stem + e for e in ('.ts', '.tsx', '.mts', '.cts')]
    elif ext == '.mjs':
        cands.append(stem + '.mts')
    elif ext == '.cjs':
        cands.append(stem + '.cts')
    elif ext == '.jsx':
        cands.append(stem + '.tsx')
    elif ext not in SRC_EXT:
        # No source extension, though the last segment may hold a dot that
        # splitext reports as one ('[...path]' -> '.path]', 'vite.config'), so
        # resolvers append it. Ps1 twin: Test-MoeImporteePresent. (2026-11-05:
        # a test importing '../pages/api/platform/[...path]' was held twice as
        # MOE_ATTR_IMPORTEE_MISSING while HEAD had '[...path].ts'.)
        cands += [target + e for e in ('.ts', '.tsx', '.js', '.mjs', '.mts')] + [target + '/index' + e for e in ('.ts', '.tsx', '.js')]
    return any((key(c) in head) or (key(c) in landing) for c in cands)
src_cands = [c for c in cands if c[0] != 'BOARD' and c[1] != 'D' and os.path.splitext(c[2])[1].lower() in SRC_EXT]
if src_cands:
    HEAD_SET = head_paths()
    if HEAD_SET is None:
        raise ValueError('MOE_IMPORTEE_BASE_UNREADABLE')
    if HEAD_SET is not None:
        # A deleted importee is absent from the resulting tree, even if HEAD owns it.
        HEAD_SET -= set(key(c[2]) for c in cands if c[1] == 'D')
        drop = {}
        references = {}
        for reason, blob, p in src_cands:
            full = (top + '/' + p) if top else p
            if mode == 'index':
                index_env = dict(env, GIT_INDEX_FILE=env['MOE_PY_INDEX'])
                actual = subprocess.run(['git', '-C', top, 'rev-parse', '--verify', ':0:' + p], env=index_env,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                if actual.returncode != 0 or actual.stdout.decode('ascii', 'strict').strip() != blob:
                    raise ValueError('MOE_IMPORTEE_INDEX_BLOB_MISMATCH')
                content = subprocess.run(['git', '-C', top, 'cat-file', 'blob', blob],
                                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                if content.returncode != 0:
                    raise ValueError('MOE_IMPORTEE_BLOB_UNREADABLE')
                text = content.stdout.decode('utf-8', 'surrogateescape')
            try:
                if mode != 'index':
                    with open(full, encoding='utf-8', errors='surrogateescape') as fh:
                        text = fh.read()
                references[key(p)] = relative_imports(text, os.path.splitext(p)[1].lower() in ('.tsx', '.jsx'))
            except Exception:
                drop[key(p)] = '<unparseable-source>'
        # Remove to a fixed point: a rejected new B cannot continue satisfying A.
        # A closed cycle remains present because no member is rejected initially.
        while True:
            landing = set(key(c[2]) for c in cands if c[1] != 'D' and key(c[2]) not in drop)
            newly_missing = {}
            for reason, blob, p in src_cands:
                if key(p) in drop:
                    continue
                dirname = p.rsplit('/', 1)[0] if '/' in p else ''
                for spec in references[key(p)]:
                    target = resolve_rel(dirname, spec)
                    if target is not None and importee_present(target, HEAD_SET, landing):
                        continue
                    newly_missing[key(p)] = spec
                    break
            if not newly_missing:
                break
            drop.update(newly_missing)
        if drop:
            kept = []
            for c in cands:
                if key(c[2]) in drop:
                    skipped.append(('MOE_ATTR_IMPORTEE_MISSING(%s)' % drop[key(c[2])], c[2]))
                    unattributed.append((c[1], c[2]))
                else:
                    kept.append(c)
            cands = kept
all_missing = 1 if ASSERTED else 0
for ak, ap in ASSERTED.items():
    if ak in S:
        all_missing = 0
        continue
    full = (top + '/' + ap) if top else ap
    if os.path.lexists(full):
        all_missing = 0
        continue
    in_head = False
    try:
        r = subprocess.run(['git', '-C', top, 'cat-file', '-e', 'HEAD:' + ap], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        in_head = (r.returncode == 0)
    except Exception:
        in_head = False
    if in_head:
        all_missing = 0
        continue
    missing.append(ap)
def write_recs(name, recs):
    with open(os.path.join(out_dir, name), 'w', encoding='utf-8', errors='surrogateescape', newline='') as fh:
        for rec in recs:
            fh.write('\t'.join(rec) + '\0')
write_recs('candidates', cands)
write_recs('skipped', skipped)
write_recs('unattributed', unattributed)
write_recs('contested', contested)
write_recs('missing', [(m,) for m in missing])
declared = set(ASSERTED) | set(PLANNED)
with open(os.path.join(out_dir, 'summary'), 'w', newline='') as fh:
    fh.write('N_CANDIDATES=%d\nN_NON_BOARD=%d\nN_INFERRED=%d\nN_SKIPPED=%d\nN_UNATTRIBUTED=%d\nN_MISSING=%d\nN_PREEXISTING=%d\nN_EXCLUDED=%d\nN_DECLARED=%d\nN_ASSERTED=%d\nALL_ASSERTED_MISSING=%d\nN_TOOL=%d\nN_CONTESTED=%d\nPEERS_ACTIVE=%d\nN_ASSERTED_FOREIGN=%d\n' % (
        len(cands), sum(1 for c in cands if c[0] != 'BOARD'), n_inf, len(skipped), len(unattributed), len(missing), n_pre, n_exc, len(declared), len(ASSERTED), all_missing, len(TOOL), len(contested), 1 if peers_active else 0, n_foreign))
PYEOF
}

# attr_summary_load DIR -- read the summary into ATTR_* globals.
attr_summary_load() {
    ATTR_N_CANDIDATES=0; ATTR_N_INFERRED=0; ATTR_N_SKIPPED=0; ATTR_N_UNATTRIBUTED=0; ATTR_N_MISSING=0
    ATTR_N_PREEXISTING=0; ATTR_N_EXCLUDED=0; ATTR_N_DECLARED=0; ATTR_N_ASSERTED=0; ATTR_ALL_ASSERTED_MISSING=0
    ATTR_N_TOOL=0; ATTR_N_CONTESTED=0; ATTR_PEERS_ACTIVE=0; ATTR_N_ASSERTED_FOREIGN=0
    ATTR_N_NON_BOARD=unknown
    [ -f "$1/summary" ] || return 1
    local k v
    while IFS='=' read -r k v; do
        v="${v%$'\r'}"
        case "$k" in
            N_CANDIDATES) ATTR_N_CANDIDATES="$v" ;;
            N_NON_BOARD) case "$v" in ''|*[!0-9]*) : ;; *) ATTR_N_NON_BOARD="$v" ;; esac ;;
            N_INFERRED) ATTR_N_INFERRED="$v" ;;
            N_SKIPPED) ATTR_N_SKIPPED="$v" ;;
            N_UNATTRIBUTED) ATTR_N_UNATTRIBUTED="$v" ;;
            N_MISSING) ATTR_N_MISSING="$v" ;;
            N_PREEXISTING) ATTR_N_PREEXISTING="$v" ;;
            N_EXCLUDED) ATTR_N_EXCLUDED="$v" ;;
            N_DECLARED) ATTR_N_DECLARED="$v" ;;
            N_ASSERTED) ATTR_N_ASSERTED="$v" ;;
            ALL_ASSERTED_MISSING) ATTR_ALL_ASSERTED_MISSING="$v" ;;
            N_TOOL) ATTR_N_TOOL="$v" ;;
            N_CONTESTED) ATTR_N_CONTESTED="$v" ;;
            PEERS_ACTIVE) ATTR_PEERS_ACTIVE="$v" ;;
            N_ASSERTED_FOREIGN) ATTR_N_ASSERTED_FOREIGN="$v" ;;
        esac
    done < "$1/summary"
    return 0
}

# attr_print_skips DIR -- `[skip] <path> <code>` per dropped path (EXCLUDED
# runtime paths are summarised, PREEXISTING capped at 20 -- a busy shared
# checkout carries hundreds).
attr_print_skips() {
    local rec code p n_pre=0
    while IFS= read -r -d '' rec; do
        code="${rec%%"$MOE_TAB"*}"
        p="${rec#*"$MOE_TAB"}"
        [ "$code" = "MOE_ATTR_EXCLUDED" ] && continue
        if [ "$code" = "MOE_ATTR_PREEXISTING" ]; then
            n_pre=$((n_pre + 1))
            [ "$n_pre" -le 20 ] || continue
        fi
        echo "[skip] $p $code"
    done < "$1/skipped"
    if [ "$n_pre" -gt 20 ]; then
        echo "[skip] ... $((n_pre - 20)) more MOE_ATTR_PREEXISTING path(s)"
    fi
    while IFS= read -r -d '' rec; do
        echo "[skip] $rec MOE_ATTR_MISSING"
    done < "$1/missing"
    return 0
}

# What concludes a merge hold (twins: Get-MoeMergeHeldRemedy, and
# recordCommit.ts MERGE_HELD_REMEDY).
MOE_MERGE_HELD_REMEDY="a merge, rebase, cherry-pick or revert is in progress in the shared checkout and these paths are unmerged or hold conflict markers, so the landing left them out with their bytes untouched; whoever started the operation resolves and concludes it, or aborts it, and this task's next landing re-checks them. Never hand-land a path that still holds conflict markers."

# attr_held_list ATTR_DIR -- the own paths a landing held back, as
# `<path>(<peer>)` joined by ',' (a merge hold reads `<path>(merge)`), at most
# 5 then `,+<N> more`, then one MOE_CONTESTED_HELD remedy: the strict sentence,
# else one clause per held kind (untouched, then editing), then which sessions
# leave a TOOL witness, before the closing sentence; then the
# MOE_MERGE_IN_PROGRESS_HELD remedy (ps1 twin: Get-MoeHeldList). Feeds the
# session-ended line's held= suffix; an unreadable file gives ''.
attr_held_list() {
    local rec code p peer crec out="" n=0 strict="" untouched="" editing="" merge=""
    [ -r "$1/skipped" ] || return 0
    while IFS= read -r -d '' rec; do
        code="${rec%%"$MOE_TAB"*}"
        p="${rec#*"$MOE_TAB"}"
        case "$code" in
            "MOE_ATTR_CONTESTED_UNTOUCHED("*")") untouched=1; peer="${code#MOE_ATTR_CONTESTED_UNTOUCHED(}"; peer="${peer%)}" ;;
            "MOE_ATTR_CONTESTED_EDITING("*")") editing=1; peer="${code#MOE_ATTR_CONTESTED_EDITING(}"; peer="${peer%)}" ;;
            MOE_ATTR_CONTESTED)
                strict=1
                peer=""
                while IFS= read -r -d '' crec; do
                    [ "${crec#*"$MOE_TAB"}" = "$p" ] && { peer="${crec%%"$MOE_TAB"*}"; break; }
                done 2>/dev/null < "$1/contested"
                ;;
            MOE_ATTR_MERGE_IN_PROGRESS) merge=1; peer=merge ;;
            *) continue ;;
        esac
        n=$((n + 1))
        [ "$n" -le 5 ] && out="${out:+$out,}$p($peer)"
    done < "$1/skipped"
    [ "$n" -gt 5 ] && out="$out,+$((n - 5)) more"
    # Neither a declaration nor an idle peer releases a path dirty at
    # pre-flight, so name what does. Strict skip wins: no editing tool
    # releases MOE_ATTR_CONTESTED.
    if [ -n "$strict" ]; then
        out="$out MOE_CONTESTED_HELD remedy: attribution.contested=skip holds these paths whatever this session edits; only resolving, completing or archiving the peer task releases them. declare_files, unblocking or a shell touch alone does not release a hold."
    elif [ -n "$untouched$editing" ]; then
        out="$out MOE_CONTESTED_HELD remedy:"
        [ -z "$untouched" ] || out="$out verify the bytes are this task's and coordinate any live peer; a held path then lands once a one-shot Claude or codex exec session of this task edits it, once a later session of this task that found it clean at pre-flight edits it while every contesting peer stays idle, or once the stale peer task is completed or archived."
        [ -z "$editing" ] || out="$out the named peer was mid-step on each MOE_ATTR_CONTESTED_EDITING path with a live session, so this session's edit did not release it (the file can carry that peer's unfinished hunks); coordinate that peer and let its step finish, then have a one-shot Claude or codex exec session of this task re-edit the path, or let the peer's own landing carry the bytes."
        # Twin: recordCommit.ts HELD_REMEDY_WITNESS (task-7cc959e9 brings it to this sentence).
        out="$out Only a one-shot Claude (claude -p) or codex exec session's editing call (Claude Edit/Write, Codex apply_patch, or a Serena editor) leaves a TOOL witness; a Codex TUI, Gemini, Grok or interactive Claude session's edits, Serena's included, leave none."
        out="$out declare_files, unblocking or a shell touch alone does not release a hold."
    fi
    [ -z "$merge" ] || out="$out MOE_MERGE_IN_PROGRESS_HELD remedy: $MOE_MERGE_HELD_REMEDY"
    printf '%s' "$out"
}

# ---- temp index --------------------------------------------------------------
# moe_temp_index_build BASE CAND_FILE STAGED_OUT DROPPED_OUT
# BASE = commit/tree to start from ('' = unborn -> empty index). Stages every
# candidate with `:(literal)` into GITDIR/moe/idx-<task>-<pid> (never the
# shared index), then verifies the staged blob equals the snapshot blob (or no
# entry for a deletion), else that a fresh snapshot-style hash still does; a
# path that moved under us is dropped with MOE_ATTR_CONCURRENT (re-attempted
# next exit). Sets TI_INDEX,
# TI_N_STAGED, TI_N_INFERRED.
moe_temp_index_build() {
    local base="$1" cand="$2" staged_out="$3" dropped_out="$4"
    TI_INDEX="$MOE_GITDIR/moe/idx-${LAND_TASK_ID}-$$"
    TI_N_STAGED=0
    TI_N_INFERRED=0
    mkdir -p "$MOE_GITDIR/moe" 2>/dev/null || return 1
    rm -f "$TI_INDEX" 2>/dev/null || true
    : > "$staged_out"
    : > "$dropped_out"
    if [ -n "$base" ]; then
        GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" read-tree "$base" >/dev/null 2>&1 || return 1
    else
        GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" read-tree --empty >/dev/null 2>&1 || return 1
    fi
    local rec reason rest blob p actual rehash moved
    while IFS= read -r -d '' rec; do
        reason="${rec%%"$MOE_TAB"*}"
        rest="${rec#*"$MOE_TAB"}"
        blob="${rest%%"$MOE_TAB"*}"
        p="${rest#*"$MOE_TAB"}"
        [ -n "$p" ] || continue
        if ! GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" add -- ":(literal)$p" >/dev/null 2>&1; then
            printf 'MOE_ATTR_MISSING\t%s\0' "$p" >> "$dropped_out"
            continue
        fi
        actual=$(GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" ls-files -s -- ":(literal)$p" 2>/dev/null | head -n1 | awk '{print $2}') || actual=""
        moved=0
        if [ "$blob" = "D" ]; then
            [ -z "$actual" ] || moved=1
        elif [ "$actual" != "$blob" ]; then
            # Never compare across conversion paths. `git add` reads the temp
            # index (seeded from BASE), so git's safer-autocrlf rule keeps a CRLF
            # blob BASE already holds; the snapshot's `hash-object` loads no index
            # and normalizes it to LF (core.autocrlf=true/input, text=auto). So
            # re-run the snapshot's own hash (moe_snapshot_hash, which reads a
            # symlink's link text, never its target): unchanged since the
            # snapshot keeps the blob git add staged (recorded as staged, which
            # the importee guard checks against the index); anything else, a
            # failed hash included, moved.
            # ponytail: the re-hash runs after `git add`, so an edit reverted in
            # that window (ABA) keeps the intermediate staged blob. Hashing the
            # staged bytes through the same conversion would close it, but needs a
            # binary pipe the ps1 twin cannot do safely.
            rehash=$(moe_snapshot_hash "$p") || rehash=""
            if [ -n "$actual" ] && [ -n "$rehash" ] && [ "$rehash" = "$blob" ]; then
                blob="$actual"
            else
                moved=1
            fi
        fi
        if [ "$moved" = 1 ]; then
            if [ -n "$base" ]; then
                GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" reset -q "$base" -- ":(literal)$p" >/dev/null 2>&1 || true
            else
                GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" rm -q --cached -- ":(literal)$p" >/dev/null 2>&1 || true
            fi
            printf 'MOE_ATTR_CONCURRENT\t%s\0' "$p" >> "$dropped_out"
            continue
        fi
        printf '%s\t%s\t%s\0' "$reason" "$blob" "$p" >> "$staged_out"
        TI_N_STAGED=$((TI_N_STAGED + 1))
        [ "$reason" = "MEASURED" ] && TI_N_INFERRED=$((TI_N_INFERRED + 1))
    done < "$cand"
    # Staging may drop a dependency that changed since attribution. Validate the
    # remaining immutable index blobs, then restore rejected importers to BASE.
    local guard
    guard="$(create_secure_temp)/index-importees-$$"
    if ! resolve_attribution index "$LAND_TASK_ID" "$staged_out" "" "" "" "" "$guard" "" "$base" "$TI_INDEX"; then
        return 1
    fi
    while IFS= read -r -d '' rec; do
        p="${rec#*"$MOE_TAB"}"
        if [ -n "$base" ]; then
            GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" reset -q "$base" -- ":(literal)$p" >/dev/null 2>&1 || return 1
        else
            GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" rm -q --cached -- ":(literal)$p" >/dev/null 2>&1 || return 1
        fi
        printf '%s\0' "$rec" >> "$dropped_out"
    done < "$guard/skipped"
    cp "$guard/candidates" "$staged_out" || return 1
    TI_N_STAGED=0
    TI_N_INFERRED=0
    while IFS= read -r -d '' rec; do
        TI_N_STAGED=$((TI_N_STAGED + 1))
        [ "${rec%%"$MOE_TAB"*}" = "MEASURED" ] && TI_N_INFERRED=$((TI_N_INFERRED + 1))
    done < "$staged_out"
    return 0
}

# moe_temp_index_has_changes BASE -- 0 when the temp index differs from BASE
# (unborn: any entry counts).
moe_temp_index_has_changes() {
    local base="$1"
    if [ -n "$base" ]; then
        if GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" diff-index --cached --quiet "$base" >/dev/null 2>&1; then
            return 1
        fi
        return 0
    fi
    local first
    first=$(GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" ls-files -z 2>/dev/null | head -c 1) || first=""
    [ -n "$first" ]
}

moe_temp_index_drop() {
    [ -n "${TI_INDEX:-}" ] && rm -f "$TI_INDEX" 2>/dev/null
    TI_INDEX=""
    return 0
}

# index_refresh STAGED_FILE -- after a plumbing landing, make the SHARED index
# agree with HEAD for exactly the landed paths (`git reset -q -- <specs>`) so
# `git status` is clean for them while peers' pre-staged entries survive.
# 5 x 2 s retry on index.lock; the commit already exists either way.
index_refresh() {
    local -a specs=()
    local rec p i out=""
    while IFS= read -r -d '' rec; do
        p="${rec##*"$MOE_TAB"}"
        [ -n "$p" ] && specs+=(":(literal)$p")
    done < "$1"
    [ "${#specs[@]}" -gt 0 ] || return 0
    for i in 1 2 3 4 5; do
        if out=$(git -C "$MOE_TOP" reset -q -- "${specs[@]}" 2>&1); then
            return 0
        fi
        case "$out" in
            *index.lock*) sleep 2 ;;
            *) break ;;
        esac
    done
    echo -e "${YELLOW}[WARN]${NC} MOE_COMMIT_INDEX_REFRESH_FAILED: the commit exists but the shared index could not be refreshed for the landed paths ($(printf '%s' "$out" | tail -n1))."
    return 1
}

# ---- branch safety -----------------------------------------------------------
peel_target_branch() {
    if [ -n "${CS_CONSOLIDATION_BRANCH:-}" ]; then
        printf '%s' "$CS_CONSOLIDATION_BRANCH"
    else
        printf 'moe/work-%s' "$(date +%Y-%m-%d)"
    fi
}

current_branch_name() {
    local b
    b=$(git -C "$MOE_TOP" symbolic-ref --short -q HEAD 2>/dev/null) || b=""
    if [ -z "$b" ]; then
        b=$(git -C "$MOE_TOP" rev-parse --abbrev-ref HEAD 2>/dev/null) || b=""
    fi
    printf '%s' "$b"
}

# ensure_safe_branch -- never commit on main/master/detached/unborn: peel onto
# the literal settings.consolidationBranch (no `*`) else moe/work-<date>
# (local, then origin/, then create). Existing non-default branches are reused
# as-is (not branch-per-task). Sets MOE_SHARED_BRANCH; returns 1 on failure.
# A consolidationBranch naming main/master is the main-direct opt-in: a tree
# already on it stays there and no checkout runs. An EXPLICIT consolidationBranch
# is honoured from ANY branch, so a checkout parked on a stale moe/work-* is
# returned to it; without the setting the peel is unchanged and existing
# non-default branches are still reused as-is. Twin: Ensure-MoeSafeBranch.
# symbolic-ref returns the name on an unborn branch and FAILS on a detached
# HEAD; rev-parse is the fallback but returns the literal "HEAD" for both, so
# detached ("HEAD" / '') and main/master are all unsafe.
ensure_safe_branch() {
    MOE_SHARED_BRANCH=""
    local current target
    current="$(current_branch_name)"
    target="$(peel_target_branch)"
    if [ "$current" = "main" ] || [ "$current" = "master" ] || [ "$current" = "HEAD" ] || [ -z "$current" ] \
       || { [ -n "${CS_CONSOLIDATION_BRANCH:-}" ] && [ "$current" != "$target" ]; }; then
        case "$target" in
            main|master)
                if [ "$target" = "$current" ]; then
                    echo -e "${YELLOW}[branch]${NC} staying on $current: settings.consolidationBranch names the default branch (main-direct project)."
                    MOE_SHARED_BRANCH="$current"
                    return 0
                fi
                echo -e "${YELLOW}[branch]${NC} on ${current:-detached/unborn}; checking out $target: settings.consolidationBranch names the default branch (main-direct project)." ;;
            *)
                echo -e "${YELLOW}[branch]${NC} on ${current:-detached/unborn}; switching to $target so we don't commit to the default branch." ;;
        esac
        if git -C "$MOE_TOP" rev-parse --verify --quiet "refs/heads/$target" > /dev/null 2>&1; then
            git -C "$MOE_TOP" checkout "$target" 2>&1 | tail -2
        elif git -C "$MOE_TOP" rev-parse --verify --quiet "refs/remotes/origin/$target" > /dev/null 2>&1; then
            git -C "$MOE_TOP" checkout -b "$target" "origin/$target" 2>&1 | tail -2
        else
            git -C "$MOE_TOP" checkout -b "$target" 2>&1 | tail -2
        fi
        current="$(current_branch_name)"
        if [ "$current" != "$target" ]; then
            echo -e "${YELLOW}[WARN]${NC} [branch] failed to switch off ${current:-detached/unborn} onto $target; refusing to commit to the default branch."
            return 1
        fi
    fi
    MOE_SHARED_BRANCH="$current"
    return 0
}

# ---- commit messages (grep-stable; identical in moe-agent.ps1) -----------------
# write_commit_message KIND OUT N_PATHS N_INFERRED
write_commit_message() {
    local kind="$1" out="$2" n_paths="${3:-0}" n_inferred="${4:-0}"
    local subject body contested_lines="" rec srec peer p prev="" ids="" staged=0
    # A trailer claims a landed contested path, so a held one (still in the
    # contested list for the ledger) gets none. A path's rows are adjacent, so
    # its ONE trailer names every contesting task (ps1 twin: New-MoeCommitMessage).
    while IFS= read -r -d '' rec; do
        peer="${rec%%"$MOE_TAB"*}"
        p="${rec#*"$MOE_TAB"}"
        if [ "$p" = "$prev" ]; then ids="$ids, $peer"; continue; fi
        [ "$staged" = 1 ] && contested_lines="$contested_lines
Moe-Contested: $prev ($ids)"
        prev="$p"; ids="$peer"; staged=0
        while IFS= read -r -d '' srec; do
            [ "${srec#*"$MOE_TAB"*"$MOE_TAB"}" = "$p" ] && { staged=1; break; }
        done 2>/dev/null < "${LAND_STAGED_FILE:-/dev/null}"
    done < "$ATTR_DIR/contested"
    [ "$staged" = 1 ] && contested_lines="$contested_lines
Moe-Contested: $prev ($ids)"
    if [ "$kind" = "completion" ]; then
        local ctype="feat" suffix=""
        if [ "${LAND_REOPEN:-0}" -gt 0 ] 2>/dev/null; then
            ctype="fix"
            suffix=" (retry after qa_reject #$LAND_REOPEN)"
        fi
        subject="$ctype($LAND_TASK_ID): ${LAND_TITLE:-completed task}$suffix"
        body="Completed via Moe worker session."
    else
        local rec_suffix=""
        [ "${LAND_RECOVERED:-false}" = "true" ] && rec_suffix=" recovered"
        subject="wip($LAND_TASK_ID): ${LAND_TITLE:-checkpoint} [status=${LAND_STATUS:-UNKNOWN} role=$ROLE cli-exit=${LAND_CLI_EXIT:-0}]$rec_suffix"
        body="Checkpoint via Moe $ROLE session; not a completion."
    fi
    printf '%s\n\n%s\n\nMoe-Task: %s\nMoe-Kind: %s\nMoe-Session: %s\nMoe-Status: %s\nMoe-Paths: %s\nMoe-Inferred: %s%s\n' \
        "$subject" "$body" "$LAND_TASK_ID" "$kind" "$MOE_SID" "${LAND_STATUS:-UNKNOWN}" "$n_paths" "$n_inferred" "$contested_lines" > "$out"
}

write_rescue_message() { # $1 reason, $2 out
    printf 'rescue(%s): %s [reason=%s]\n\nRescue snapshot via Moe %s session; recover with git checkout <ref> -- <path>.\n\nMoe-Task: %s\nMoe-Kind: rescue\nMoe-Session: %s\nMoe-Reason: %s\n' \
        "$LAND_TASK_ID" "${LAND_TITLE:-rescue snapshot}" "$1" "$ROLE" "$LAND_TASK_ID" "$MOE_SID" "$1" > "$2"
}

# ---- landing -----------------------------------------------------------------
# Run hooks against the validated private index. The detached helper worktree
# owns HEAD; GIT_WORK_TREE preserves hooks' project cwd without re-reading paths.
# A 6th argument `worktree` (WT-08) runs them in that helper instead: sparse
# without .moe/, the tree read into its own index while HEAD stays BASE, and a
# hook that leaves unstaged edits or a .moe path behind refuses the commit.
moe_commit_with_hooks() {
    local base="$1" tree="$2" index="$3" msgfile="$4" err="$5" work scratch private_git sha="" actual_tree="" parents="" rc=1
    local hook_directory setting source_value private_value source_rc private_rc signing_matches=true root="$MOE_TOP"
    local -a configuration=()
    local -a query=()
    HOOK_COMMIT_SHA=""
    if [ -z "$base" ]; then
        printf '%s\n' 'Hook-enabled completion requires an existing commit; snapshot retained for rescue.' > "$err"
        return 1
    fi
    hook_directory=$(git -C "$MOE_TOP" rev-parse --path-format=absolute --git-path hooks 2>/dev/null) || return 1
    work="$(create_secure_temp)"
    scratch="$work/hook-worktree"
    if ! git -C "$MOE_TOP" worktree add --detach --no-checkout "$scratch" "$base" > "$err" 2>&1; then
        return 1
    fi
    private_git=$(git -C "$scratch" rev-parse --absolute-git-dir 2>/dev/null) || private_git=""
    if [ "${6:-}" = worktree ]; then
        root="$scratch"; index="$private_git/index"
        # The patterns go via stdin, which MSYS never converts: Git Bash rewrites a '!/.moe/' argument
        # into a Windows path, and MSYS2_ARG_CONV_EXCL='*' would also stop converting the POSIX -C "$scratch".
        if [ -z "$private_git" ] || ! { printf '%s\n' '/*' '!/.moe/' | git -C "$scratch" sparse-checkout set --no-cone --stdin \
            && git -C "$scratch" read-tree -mu "$tree"; } > "$err" 2>&1 || [ -e "$scratch/.moe" ] || [ -L "$scratch/.moe" ]; then
            printf '%s\n' 'hooked-commit-worktree-failed' > "$err"
            if ! git -C "$MOE_TOP" worktree remove --force "$scratch" >/dev/null 2>&1; then
                printf '%s\n' 'Could not remove the private hook worktree; refusing publication.' > "$err"
            fi
            return 1
        fi
    fi
    if [ -f "$MOE_GITDIR/config.worktree" ]; then
        configuration=(-c "include.path=$MOE_GITDIR/config.worktree")
    fi
    configuration+=(-c "core.hooksPath=$hook_directory")
    # Conditional includes can differ in the detached gitdir. Never silently
    # weaken signing or change author identity; compare only these effective
    # settings, without logging their values.
    for setting in commit.gpgSign user.signingKey gpg.format gpg.program gpg.openpgp.program gpg.ssh.program gpg.ssh.defaultKeyCommand gpg.x509.program user.name user.email; do
        query=(config --get "$setting")
        [ "$setting" = commit.gpgSign ] && query=(config --bool --get "$setting")
        if source_value=$(git -C "$MOE_TOP" "${query[@]}" 2>/dev/null); then source_rc=0; else source_rc=$?; fi
        if private_value=$(GIT_DIR="$private_git" GIT_WORK_TREE="$root" git -C "$root" "${configuration[@]}" "${query[@]}" 2>/dev/null); then private_rc=0; else private_rc=$?; fi
        if [ "$source_rc" -gt 1 ] || [ "$private_rc" -gt 1 ]; then signing_matches=false; break; fi
        case "$setting" in
            commit.gpgSign)
                [ "$source_rc" -eq 1 ] && source_value=false
                [ "$private_rc" -eq 1 ] && private_value=false
                source_rc=0; private_rc=0 ;;
            gpg.format)
                [ "$source_rc" -eq 1 ] && source_value=openpgp
                [ "$private_rc" -eq 1 ] && private_value=openpgp
                source_rc=0; private_rc=0 ;;
        esac
        if [ "$source_rc" -ne "$private_rc" ] || [ "$source_value" != "$private_value" ]; then signing_matches=false; break; fi
    done
    if [ "$signing_matches" != true ]; then
        printf '%s\n' 'hooked-commit-config-mismatch' > "$err"
    elif [ -n "$private_git" ] && GIT_DIR="$private_git" GIT_WORK_TREE="$root" GIT_INDEX_FILE="$index" \
        git -C "$root" "${configuration[@]}" commit -F "$msgfile" > "$err" 2>&1; then
        sha=$(git -C "$scratch" rev-parse HEAD 2>/dev/null) || sha=""
        if [ -n "$sha" ]; then
            actual_tree=$(git -C "$MOE_TOP" rev-parse "$sha^{tree}" 2>/dev/null) || actual_tree=""
            parents=$(git -C "$MOE_TOP" show -s --format=%P "$sha" 2>/dev/null) || parents=""
            if [ "$actual_tree" = "$tree" ] && [ "$parents" = "$base" ] && { [ "$root" = "$MOE_TOP" ] \
                || { git -C "$scratch" diff --quiet 2>/dev/null && [ ! -e "$scratch/.moe" ] && [ ! -L "$scratch/.moe" ]; }; }; then
                HOOK_COMMIT_SHA="$sha"
                rc=0
            else
                printf '%s\n' 'Hook commit changed the validated tree or parent; refusing publication.' > "$err"
            fi
        fi
    fi
    # SCRATCH was created only by this invocation beneath its fresh secure temp.
    if ! git -C "$MOE_TOP" worktree remove --force "$scratch" >/dev/null 2>&1; then
        printf '%s\n' 'Could not remove the private hook worktree; refusing publication.' > "$err"
        HOOK_COMMIT_SHA=""
        return 1
    fi
    return "$rc"
}


# One disposable checkout per frozen CAS candidate. No shared helpers copied.
gate_git() {
    (unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
     git -C "$GATE_WORKSPACE" "$@")
}
gate_integrity() {
    [ "$(gate_git rev-parse HEAD 2>/dev/null)" = "$FROZEN_COMMIT" ] || return 1
    [ "$(gate_git write-tree 2>/dev/null)" = "$FROZEN_TREE" ] || return 1
    # update-index applies only its first marking option, so clear each bit in its
    # own pass: an edit or deletion hidden behind either must reach diff-files.
    gate_git ls-files -z "$@" | gate_git update-index --no-skip-worktree -z --stdin || return 1
    gate_git ls-files -z "$@" | gate_git update-index --no-assume-unchanged -z --stdin || return 1
    gate_git diff-files --quiet --ignore-submodules=none --
}
# Worktree-mode integrity (WT-S §2.2 L6): the gate checkout never holds .moe, and
# every tracked path outside .moe keeps the shared checks; .moe/ keeps its S bits.
gate_integrity_wt() {
    if [ -e "$GATE_WORKSPACE/.moe" ] || [ -L "$GATE_WORKSPACE/.moe" ]; then
        echo "[WARN] MOE_WORKTREE_GATE_INTEGRITY: the qualityGate worktree holds .moe; refusing branch commit." >&2; return 1
    fi
    gate_integrity -- ':(top,exclude).moe'
}
stop_gate_child() {
    [ -n "${GATE_PID:-}" ] || return 0
    # Job control gave this invocation its OWN process group, descendants included.
    kill -TERM -- "-$GATE_PID" 2>/dev/null || true
    # Explicit shutdown, never an idle timeout: TERM may be ignored by a gate.
    kill -KILL -- "-$GATE_PID" 2>/dev/null || true
    if [ "${GATE_FINISHED:-false}" != true ]; then
        if wait "$GATE_PID"; then GATE_RC=0; else GATE_RC=$?; fi
        GATE_FINISHED=true
    fi
    wait "$GATE_PID" 2>/dev/null || true
    GATE_PID=""
}
# Removes every owned gate checkout this run still holds: the current one and any
# earlier one whose removal failed. A failure is reported and kept for the next
# cleanup point (the next gate, the end of the iteration, the EXIT trap); it
# never changes a landing decision and never stops the loop.
GATE_PENDING_ROOTS=""
remove_gate_root() {
    # A gate-made .moe link is unlinked, never followed (WT-S §1.10); a failed
    # unlink keeps the root pending. Shared mode has no link: .moe is tracked or absent.
    if [ -L "$1/tree/.moe" ]; then rm -f -- "$1/tree/.moe" || return 1; fi
    if [ -e "$1/tree/.git" ]; then
        git -C "$MOE_TOP" worktree remove --force "$1/tree" >/dev/null 2>&1 || return 1
    fi
    rm -rf -- "$1"
}
cleanup_gate_workspace() {
    stop_gate_child
    if [ -n "${GATE_ROOT:-}" ]; then
        GATE_PENDING_ROOTS="${GATE_PENDING_ROOTS:-}$GATE_ROOT"$'\n'
        GATE_ROOT=""; GATE_WORKSPACE=""; GATE_LOG=""
    fi
    local root kept=""
    while IFS= read -r root; do
        [ -n "$root" ] || continue
        if ! remove_gate_root "$root"; then
            kept="$kept$root"$'\n'
            echo "[WARN] Cannot remove owned qualityGate workspace: $root; cleanup will be retried." >&2
        fi
    done <<< "${GATE_PENDING_ROOTS:-}"
    GATE_PENDING_ROOTS="$kept"
    [ -z "$kept" ]
}
freeze_candidate() {
    local old="$1" tree="$2"
    FROZEN_TREE="$tree"; FROZEN_BASE="$old"; FROZEN_COMMIT=""
    FROZEN_BASE_REVISION="$old"
    if [ -n "$old" ]; then
        FROZEN_COMMIT=$(printf '%s\n' 'Moe frozen candidate snapshot' | git -C "$MOE_TOP" commit-tree "$tree" -p "$old") || return 1
    else
        FROZEN_BASE_REVISION=$(git -C "$MOE_TOP" hash-object -w -t tree --stdin </dev/null) || return 1
        FROZEN_COMMIT=$(printf '%s\n' 'Moe frozen candidate snapshot' | git -C "$MOE_TOP" commit-tree "$tree") || return 1
    fi
    FROZEN_CANDIDATE_ID=$($PYTHON_CMD -c 'import uuid;print("cand-"+uuid.uuid4().hex)') || return 1
    # noevidence (the migration, WT-10M): no Candidate record, and nothing else changes.
    [ "${3:-}" = noevidence ] || record_candidate_rpc
}
# run_frozen_gate [worktree [noevidence]]: no argument is today's full shared checkout
# (rail 4); `worktree` is the .moe-free sparse arm WT-10 calls (WT-S §2.2 L6), and
# `noevidence` (the migration) records no CheckRun, an interrupted run included.
run_frozen_gate() {
    [ -n "${QUALITY_GATE:-}" ] || return 0
    local integrity=gate_integrity
    if [ "${1:-}" = worktree ]; then
        integrity=gate_integrity_wt
        # A nested project's <rel>/.moe is outside '!/.moe/': refuse before any directory.
        if [ -n "${MOE_REL:-}" ]; then
            echo "[WARN] MOE_WORKTREE_PROJECT_NOT_TOP: a worktree-mode qualityGate needs the project at the repository top; refusing branch commit." >&2; return 1
        fi
    fi
    cleanup_gate_workspace || true
    # Assignment runs in the parent; never create_secure_temp in a subshell.
    if [ "${USE_REPO_SCRATCH:-false}" = true ]; then
        GATE_ROOT=$(mktemp -d "$TMPDIR/moe-gate.XXXXXXXX") || return 1
    else
        GATE_ROOT=$(mktemp -d -t moe-gate.XXXXXXXX) || return 1
    fi
    GATE_WORKSPACE="$GATE_ROOT/tree"; GATE_LOG="$GATE_ROOT/output.log"
    GATE_STARTED=false; GATE_FINISHED=false; GATE_RECORDED=false
    [ "${2:-}" != noevidence ] || GATE_RECORDED=true
    GATE_RC=0; GATE_OUTCOME=""; GATE_OUT=""; GATE_PID=""
    if [ "$integrity" = gate_integrity_wt ]; then
        # Sparse from the start, never a full checkout: .moe/ is never written. The
        # patterns go via stdin: Git Bash's MSYS rewrites a '!/.moe/' argument into a
        # Windows path, and MSYS2_ARG_CONV_EXCL='*' would also stop converting the POSIX -C path.
        { git -C "$MOE_TOP" -c core.hooksPath=/dev/null worktree add --detach --no-checkout "$GATE_WORKSPACE" "$FROZEN_COMMIT" \
            && printf '%s\n' '/*' '!/.moe/' | gate_git sparse-checkout set --no-cone --stdin \
            && gate_git read-tree -mu HEAD; } >"$GATE_LOG" 2>&1 \
            || { echo "[WARN] qualityGate workspace materialization failed." >&2; return 1; }
    elif ! git -C "$MOE_TOP" -c core.hooksPath=/dev/null -c core.sparseCheckout=false \
        -c core.sparseCheckoutCone=false worktree add --detach "$GATE_WORKSPACE" "$FROZEN_COMMIT" >"$GATE_LOG" 2>&1; then
        echo "[WARN] qualityGate workspace materialization failed." >&2; return 1
    fi
    $integrity || { echo "[WARN] qualityGate initial tree integrity failed." >&2; return 1; }
    [ -d "$GATE_WORKSPACE/$MOE_REL" ] || return 1
    GATE_CHECK_ID=$($PYTHON_CMD -c 'import uuid;print("check-"+uuid.uuid4().hex)') || return 1
    echo -e "$BLUE Post-flight: quality gate: $QUALITY_GATE$NC"
    set -m
    (unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
     cd "$GATE_WORKSPACE/$MOE_REL" || exit 125
     export MOE_PROJECT_PATH="$PWD"
     exec bash -c "$QUALITY_GATE") >"$GATE_LOG" 2>&1 &
    GATE_PID=$!; GATE_STARTED=true
    set +m
    if wait "$GATE_PID"; then GATE_RC=0; else GATE_RC=$?; fi
    GATE_FINISHED=true
    stop_gate_child
    # Classify BEFORE recording: the run must never read as a pass when the gate
    # mutated its checkout. 'passed' needs exit 0 AND an intact tree, index and
    # HEAD; a failing integrity probe is 'inconclusive', never 'passed'. The
    # probe runs once, and only after a zero exit.
    if [ "$GATE_RC" -ne 0 ]; then GATE_OUTCOME=code-failure
    elif $integrity; then GATE_OUTCOME=passed
    else GATE_OUTCOME=inconclusive; fi
    GATE_RECORDED=true
    [ "${2:-}" = noevidence ] || record_check_run_rpc || return 1
    if [ "$GATE_RC" -ne 0 ]; then
        echo "[WARN] qualityGate failed (exit $GATE_RC); refusing branch commit." >&2; return 1
    fi
    [ "$GATE_OUTCOME" = passed ] || { echo "[WARN] qualityGate tracked tree/index/HEAD mutation; refusing branch commit." >&2; return 1; }
    echo -e "$GREEN[OK]$NC qualityGate passed."
    # Landing is decided by the exit code and integrity above; a failed removal
    # of the disposable checkout is reported and retried, never a gate failure.
    cleanup_gate_workspace || true
}

# land_commit KIND -- §7: branch (peel), then plumbing (temp index +
# commit-tree + update-ref CAS, 3 attempts). With commitHooks=true, a private
# ordinary commit runs hooks against the validated index before the same CAS.
# Returns 0 committed, 2 nothing, 1 failed (rescue attempted),
# 3 peel-failed (rescue attempted; caller must stop the loop).
land_commit() {
    local kind="$1" work
    work="$(create_secure_temp)"
    LAND_STAGED_FILE="$work/land-staged-$$.z"
    LAND_DROPPED_FILE="$work/land-dropped-$$.z"
    : > "$LAND_STAGED_FILE"
    : > "$LAND_DROPPED_FILE"
    LAND_SHA=""
    LAND_TREE=""
    LAND_BRANCH=""
    LAND_N_PATHS=0
    LAND_N_INFERRED=0
    if ! ensure_safe_branch; then
        LAND_OUTCOME="failed"
        LAND_CODE="MOE_COMMIT_FAILED_PEEL"
        rescue_ref "peel-failed" "$ATTR_DIR/candidates" || true
        return 3
    fi
    LAND_BRANCH="$MOE_SHARED_BRANCH"
    land_plumbing "$work/land-msg-$$.txt"
    return $?
}

land_plumbing() {
    local msgfile="$1" ref="refs/heads/$LAND_BRANCH" attempt old="" seed="" tree="" new="" rc err attempts="1 2 3"
    err="$(create_secure_temp)/land-err-$$.txt"
    # A task branch gets ONE CAS (design §2.2 L2): a moved tip is contention, never a rebuild.
    [ "${LAND_ONE_CAS:-}" != true ] || attempts=1
    if [ "$LAND_KIND" = completion ] && [ "${PINNED_ATTEMPT_PROFILE:-}" = verified-local ]; then
        # CQ-V08: a journal still on disk is an earlier landing of this task whose
        # effect the pre-flight replay could not settle. Landing again would
        # double-land and overwrite that intent: refuse, leave it untouched.
        local stale; stale="$(receipt_journal_path "$LAND_TASK_ID")"
        if [ -n "$stale" ] && [ -e "$stale" ]; then
            LAND_OUTCOME="refused"; LAND_CODE="MOE_COMMIT_REFUSED_UNRECONCILED_INTENT"
            LAND_MESSAGE="the receipt journal $stale of an earlier landing is unreconciled"
            echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $LAND_MESSAGE; no ref moves until a pre-flight replay settles it (no update-ref, no rescue ref, no push). The bytes and baseline stay for the next session."
            return 4
        fi
    fi
    for attempt in $attempts; do
        old=$(git -C "$MOE_TOP" rev-parse -q --verify "$ref" 2>/dev/null) || old=""
        # WT-11: a pending merge (LAND_MERGE_HEAD) stages W onto wt_merge_seed, lands whole and
        # commits with MERGE_HEAD as the second parent even when the tree equals T's.
        seed="$old"
        [ -z "${LAND_MERGE_HEAD:-}" ] || seed=$(wt_merge_seed "$old" "$LAND_MERGE_HEAD") || seed=""
        if { [ -z "$seed" ] && [ -n "$old" ]; } || ! moe_temp_index_build "$seed" "$ATTR_DIR/candidates" "$LAND_STAGED_FILE" "$LAND_DROPPED_FILE"; then
            moe_temp_index_drop
            LAND_OUTCOME="failed"
            LAND_CODE="MOE_COMMIT_FAILED"
            echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: could not build the landing index for task $LAND_TASK_ID."
            return 1
        fi
        if [ -n "${LAND_MERGE_HEAD:-}" ] && [ -s "$LAND_DROPPED_FILE" ]; then
            moe_temp_index_drop
            LAND_OUTCOME="failed"; LAND_CODE="MOE_COMMIT_FAILED"; LAND_MESSAGE="staging dropped a path of the pending merge, which lands whole or not at all"
            echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $LAND_MESSAGE; nothing is committed and MERGE_HEAD stays."
            return 1
        fi
        local changed=true
        [ -n "${LAND_MERGE_HEAD:-}" ] || moe_temp_index_has_changes "$old" || changed=false
        write_commit_message "$LAND_KIND" "$msgfile" "$TI_N_STAGED" "$TI_N_INFERRED"
        tree=$(GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" write-tree 2>"$err") || tree=""
        # Only a completion that will actually run a gate freezes and records a
        # candidate. A completion with no gate to run (unset, disabled, deferred)
        # lands exactly as before, whoever owns the attempt by now.
        if [ "$LAND_KIND" = completion ] && [ -n "${QUALITY_GATE:-}" ]; then
            GATE_EVIDENCE_UNAVAILABLE=false; GATE_EVIDENCE_DETAIL=""
            # A retry whose rebuilt tree AND base both equal the gated candidate's IS
            # that candidate, so its passed gate stands. Any other difference, or a
            # pair that cannot be read back, re-freezes a new candidate and reruns
            # the gate: a result from another tree or base is never evidence here.
            if [ "$attempt" -gt 1 ] && [ -n "$tree" ] && [ -n "${FROZEN_CANDIDATE_ID:-}" ] && [ -n "${FROZEN_TREE:-}" ] \
                && [ "$tree" = "$FROZEN_TREE" ] && [ "$old" = "${FROZEN_BASE:-}" ]; then
                echo -e "${BLUE}[info]${NC} qualityGate result reused: the rebuilt candidate has the same tree and base."
            elif [ -z "$tree" ] || ! freeze_candidate "$old" "$tree" || ! run_frozen_gate; then
                LAND_OUTCOME="failed"; LAND_CODE="MOE_COMMIT_FAILED_GATE"
                if [ "$GATE_EVIDENCE_UNAVAILABLE" = true ]; then
                    LAND_MESSAGE="qualityGate not run: candidate evidence unavailable ($GATE_EVIDENCE_DETAIL)"
                else
                    GATE_FAILED=true
                fi
                rescue_ref "gate-failed" "$ATTR_DIR/candidates" || true
                moe_temp_index_drop
                return 4
            fi
        fi
        if [ "$changed" = false ]; then
            moe_temp_index_drop
            LAND_OUTCOME="nothing"
            return 2
        fi
        if [ -n "$tree" ]; then
            if [ "$LAND_KIND" = "completion" ] && [ "$CS_COMMIT_HOOKS" = "true" ]; then
                if moe_commit_with_hooks "$old" "$tree" "$TI_INDEX" "$msgfile" "$err"; then
                    new="$HOOK_COMMIT_SHA"
                else
                    new=""
                fi
            elif [ -n "$old" ]; then
                new=$(git -C "$MOE_TOP" commit-tree "$tree" -p "$old" ${LAND_MERGE_HEAD:+-p "$LAND_MERGE_HEAD"} -F "$msgfile" 2>"$err") || new=""
            else
                new=$(git -C "$MOE_TOP" commit-tree "$tree" -F "$msgfile" 2>"$err") || new=""
            fi
        fi
        if [ -z "$new" ]; then
            moe_temp_index_drop
            LAND_OUTCOME="failed"
            LAND_CODE="MOE_COMMIT_FAILED"
            LAND_MESSAGE="$(tail -n3 "$err" 2>/dev/null | tr '\n' ' ')"
            echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: git commit-tree failed for task $LAND_TASK_ID (identity? gpg?): $LAND_MESSAGE"
            rescue_ref "commit-failed" "$ATTR_DIR/candidates" || true
            return 1
        fi
        # Test seam: runs once, between commit-tree and update-ref, so a
        # harness can move the branch and prove the CAS retry rebuilds.
        if [ -n "${MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF:-}" ]; then
            local hook="$MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF"
            unset MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF
            (cd "$MOE_TOP" && bash -c "$hook") >/dev/null 2>&1 || true
        fi
        if [ "$LAND_KIND" = completion ] && [ "${PINNED_ATTEMPT_PROFILE:-}" = verified-local ]; then
            # CQ-V07: under the strong profile this journal IS the landing's
            # intent, mandatory and on disk before the ref can move. No frozen
            # candidate of this very tree, or a journal that did not reach the
            # disk, refuses the completion: no update-ref, no rescue ref and no
            # push, so no ref moves at all; the bytes and baseline stay for the
            # next session. The expected-old CAS below is unchanged.
            RECEIPT_BEFORE="${old:-$MOE_ZERO_OID}"; RECEIPT_LANDED="$new"
            RECEIPT_JOURNAL="$(receipt_journal_path "$LAND_TASK_ID")"
            local pending="push result unknown: the landing stopped before its push finished" intent="" refusal=""
            if no_git_remote; then pending=""; fi
            if [ -z "${FROZEN_CANDIDATE_ID:-}" ] || [ -z "${FROZEN_TREE:-}" ] || [ "$tree" != "$FROZEN_TREE" ] \
                || [ -z "${PINNED_ATTEMPT_PLAN_REVISION:-}" ] || [ -z "$MOE_ATTEMPT_ID" ]; then
                refusal="MOE_COMMIT_REFUSED_INTENT_INCOMPLETE"
                LAND_MESSAGE="no frozen candidate of this tree, or no pinned attempt and plan revision, to journal"
            elif ! intent=$(receipt_report "$RECEIPT_BEFORE" "$RECEIPT_LANDED" "$pending" 1) \
                || ! intent_journal_write "$RECEIPT_JOURNAL" "$intent"; then
                refusal="MOE_COMMIT_REFUSED_INTENT_UNWRITABLE"
                LAND_MESSAGE="the intent journal ${RECEIPT_JOURNAL:-<none>} could not be made durable"
            fi
            if [ -n "$refusal" ]; then
                moe_temp_index_drop
                LAND_OUTCOME="refused"; LAND_CODE="$refusal"; RECEIPT_LANDED=""
                echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $LAND_MESSAGE; the strong profile moves no ref without it (no update-ref, no rescue ref, no push). The bytes and baseline stay for the next session."
                return 4
            fi
        elif [ "$LAND_KIND" = completion ] && [ -n "${QUALITY_GATE:-}" ]; then
            # The receipt report is journaled BEFORE the ref can move. targetBefore
            # is the CAS base: the candidate's baseRevision, git's zero id if unborn.
            RECEIPT_BEFORE="${old:-$MOE_ZERO_OID}"; RECEIPT_LANDED="$new"
            RECEIPT_JOURNAL="$(receipt_journal_path "$LAND_TASK_ID")"
            local pending="push result unknown: the landing stopped before its push finished"
            if no_git_remote; then pending=""; fi
            receipt_journal_write "$RECEIPT_JOURNAL" "$(receipt_report "$RECEIPT_BEFORE" "$RECEIPT_LANDED" "$pending" 1)"
        fi
        if [ -n "$old" ]; then
            if git -C "$MOE_TOP" update-ref "$ref" "$new" "$old" >/dev/null 2>&1; then rc=0; else rc=1; fi
        else
            if git -C "$MOE_TOP" update-ref "$ref" "$new" "$MOE_ZERO_OID" >/dev/null 2>&1; then rc=0; else rc=1; fi
        fi
        moe_temp_index_drop
        if [ "$rc" -ne 0 ] && [ -n "${RECEIPT_LANDED:-}" ]; then
            # The ref never moved, so this attempt's report describes nothing.
            [ -z "$RECEIPT_JOURNAL" ] || rm -f "$RECEIPT_JOURNAL"
            RECEIPT_LANDED=""
        fi
        if [ "$rc" -eq 0 ]; then
            LAND_SHA="$new"
            LAND_TREE="$tree"
            LAND_OUTCOME="committed"
            LAND_N_PATHS="$TI_N_STAGED"
            LAND_N_INFERRED="$TI_N_INFERRED"
            [ "${LAND_KEEP_INDEX:-}" = true ] || index_refresh "$LAND_STAGED_FILE" || true
            return 0
        fi
        # FROZEN_* stay: the next attempt compares its rebuilt tree and base to them.
        [ "${LAND_ONE_CAS:-}" = true ] || echo -e "${YELLOW}[branch]${NC} $ref moved while landing task $LAND_TASK_ID (attempt $attempt/3); rebuilding on the new tip."
    done
    LAND_OUTCOME="failed"
    LAND_CODE="MOE_COMMIT_FAILED_REF_CONTENTION"
    echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: $ref kept moving; keeping the snapshot on a rescue ref."
    RESCUE_STAGED_FILE="${LAND_STAGED_FILE:-}"
    rescue_ref_from_commit "$new" "ref-contention" || true
    return 1
}

# ---- rescue refs -------------------------------------------------------------

rescue_frozen_tree() {
    local reason="$1" file sha
    file="$SECURE_TEMP_DIR/frozen-rescue-msg.txt"
    write_rescue_message "$reason" "$file"
    local -a args=(commit-tree "$FROZEN_TREE" -F "$file")
    [ -z "$FROZEN_BASE" ] || args+=(-p "$FROZEN_BASE")
    sha=$(git -C "$MOE_TOP" "${args[@]}" 2>/dev/null) || return 1
    RESCUE_STAGED_FILE="${LAND_STAGED_FILE:-}"
    rescue_ref_from_commit "$sha" "$reason"
}
finish_gate_observation() {
    stop_gate_child
    if [ "${GATE_STARTED:-false}" = true ] && [ "${GATE_RECORDED:-false}" != true ]; then
        GATE_RECORDED=true
        # An interrupted gate was never verified: no pass, whatever its exit code.
        GATE_OUTCOME=infra-failure
        record_check_run_rpc || return 1
    fi
}
finalize_postflight() {
    # Memoized with its answer: a worktree completion finalizes inside its
    # landing (signals deferred), and the later calls repeat that answer.
    [ "${MOE_FINALIZE_DONE:-false}" != true ] || return "${MOE_FINALIZE_RC:-0}"
    MOE_FINALIZE_DONE=true
    MOE_FINALIZE_RC=1
    local outcome=failed strong=""
    # A strong landing: this session's pin, or (under any pin) a worktree landing whose
    # own journal is strong, as strong_landing_task also journals strong from an attempt
    # record or a leftover journal (RECEIPT_STRONG, set only by wt_land_published).
    if [ "${PINNED_ATTEMPT_PROFILE:-}" = verified-local ] || [ "${RECEIPT_STRONG:-}" = true ]; then strong=1; fi
    case "${LAND_OUTCOME:-nothing}" in
        # A worktree completion is landed only once its C is on the target
        # (land_worktree_completion clears MOE_WT_COMPLETION then); until then a
        # committed outcome is its task-branch commit, even after an interrupt.
        committed) [ "${MOE_WT_COMPLETION:-}" = true ] || outcome=landed ;;
        nothing) outcome=nothing-to-commit ;;
        # WT-11: take_unlanded_route sets the reason of a proven-unpublished landing.
        *) if [ -n "${MOE_UNLANDED_REASON:-}" ]; then outcome=unlanded; elif [ -n "${LAND_RESCUE_SHA:-}" ]; then outcome=rescued; fi ;;
    esac
    # CQ-V08: a strong landing finalizes only once its receipt is recorded. While
    # its journal waits on an unacknowledged receipt (or its proof did not
    # transfer) the attempt stays finalizing, which holds qa_approve and every
    # claim of the task, so nothing reaches DONE and no dependent is released
    # before the replay settles it.
    if [ "$outcome" = landed ] && [ -n "$strong" ] \
        && { [ "${LAND_PROOF_UNTRANSFERRED:-}" = true ] \
            || { [ "${RECEIPT_ACKED:-}" != true ] && [ -n "${RECEIPT_JOURNAL:-}" ] && [ -e "$RECEIPT_JOURNAL" ]; }; }; then
        echo -e "${YELLOW}[WARN]${NC} MOE_FINALIZE_DEFERRED_RECEIPT: task ${LAND_TASK_ID:-} -- the delivery receipt of $LAND_SHA is not recorded; the attempt stays finalizing until a pre-flight replay records it, then finalizes."
        MOE_FINALIZE_RC=0
        return 0
    fi
    finalize_attempt_rpc "$outcome" "${LAND_SHA:-}" || return 1
    MOE_FINALIZE_RC=0
    # CQ-V08b: the strong journal goes only once its attempt is closed; a lost
    # finalize (above) or an attempt still open keeps it for the next replay.
    if [ "$outcome" = landed ] && [ -n "$strong" ] && [ -n "${RECEIPT_JOURNAL:-}" ] \
        && [ "$(moe_pinned_attempt_phase)" = closed ]; then
        rm -f "$RECEIPT_JOURNAL"
    fi
}

# rescue_ref REASON CAND_FILE -- park the candidate snapshot on
# refs/moe/rescue/<taskId>/<utc-ts> (tree built exactly like §7.2 against
# HEAD; commit-tree -p HEAD, no parent when unborn). HEAD, the branch and the
# shared index are untouched; never pushed. Announced via MOE_RESCUE_REF in
# #general and recorded daemon-side (kind rescue). Returns 1 when there was
# nothing to rescue or the ref could not be written.
rescue_ref() {
    local reason="$1" cand="$2" work head="" tree="" sha="" ts ref msgfile
    LAND_RESCUE_REF=""
    LAND_RESCUE_SHA=""
    RESCUE_STAGED_FILE=""
    if [ -n "${FROZEN_TREE:-}" ]; then rescue_frozen_tree "$reason"; return $?; fi
    if [ ! -s "$cand" ]; then
        echo -e "${BLUE}[rescue]${NC} nothing to rescue for task $LAND_TASK_ID (no candidate paths) [reason=$reason]"
        return 1
    fi
    work="$(create_secure_temp)"
    head=$(git -C "$MOE_TOP" rev-parse -q --verify HEAD 2>/dev/null) || head=""
    if ! moe_temp_index_build "$head" "$cand" "$work/rescue-staged-$$.z" "$work/rescue-dropped-$$.z"; then
        moe_temp_index_drop
        echo -e "${YELLOW}[WARN]${NC} [rescue] could not build the rescue index for task $LAND_TASK_ID [reason=$reason]"
        return 1
    fi
    if ! moe_temp_index_has_changes "$head"; then
        moe_temp_index_drop
        echo -e "${BLUE}[rescue]${NC} nothing to rescue for task $LAND_TASK_ID (candidates match HEAD) [reason=$reason]"
        return 1
    fi
    tree=$(GIT_INDEX_FILE="$TI_INDEX" git -C "$MOE_TOP" write-tree 2>/dev/null) || tree=""
    moe_temp_index_drop
    [ -n "$tree" ] || return 1
    msgfile="$work/rescue-msg-$$.txt"
    write_rescue_message "$reason" "$msgfile"
    if [ -n "$head" ]; then
        sha=$(git -C "$MOE_TOP" commit-tree "$tree" -p "$head" -F "$msgfile" 2>/dev/null) || sha=""
    else
        sha=$(git -C "$MOE_TOP" commit-tree "$tree" -F "$msgfile" 2>/dev/null) || sha=""
    fi
    if [ -z "$sha" ]; then
        echo -e "${YELLOW}[WARN]${NC} [rescue] commit-tree failed; the snapshot could not be parked [reason=$reason]"
        return 1
    fi
    RESCUE_STAGED_FILE="$work/rescue-staged-$$.z"
    rescue_ref_from_commit "$sha" "$reason"
}

# rescue_ref_from_commit SHA REASON -- point a fresh rescue ref at an existing
# commit (the CAS-exhausted `new` on ref-contention, or the tree just built).
rescue_ref_from_commit() {
    local sha="$1" reason="$2" ts ref
    [ -n "$sha" ] || return 1
    ts=$(date -u +%Y%m%dT%H%M%SZ)
    ref="refs/moe/rescue/$LAND_TASK_ID/$ts"
    if git -C "$MOE_TOP" rev-parse -q --verify "$ref" >/dev/null 2>&1; then
        ref="$ref-$$"
    fi
    if ! git -C "$MOE_TOP" update-ref "$ref" "$sha" >/dev/null 2>&1; then
        echo -e "${YELLOW}[WARN]${NC} [rescue] update-ref $ref failed [reason=$reason]"
        return 1
    fi
    LAND_RESCUE_REF="$ref"
    LAND_RESCUE_SHA="$sha"
    echo -e "${YELLOW}[rescue]${NC} MOE_RESCUE_REF task=$LAND_TASK_ID ref=$ref sha=$sha reason=$reason"
    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
        local rpc_args
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
            "$GENERAL_CHANNEL_ID" "$WORKER_ID" "MOE_RESCUE_REF task=$LAND_TASK_ID ref=$ref sha=$sha reason=$reason" 2>/dev/null || true)
        moe_rpc chat_send "$rpc_args" > /dev/null 2>&1 || true
    fi
    # The rescued paths travel in the ledger entry (same as the ps1 twin), and
    # the MOE_RESCUE_REF line rides in `message` for the daemon's re-emission.
    record_commit_rpc "committed" "rescue" "$sha" "$ref" "$reason" \
        "MOE_RESCUE_REF task=$LAND_TASK_ID ref=$ref sha=$sha reason=$reason" "false" "${RESCUE_STAGED_FILE:-}" "" || true
    return 0
}

# ---- push --------------------------------------------------------------------
# no_git_remote -- 0 only when git positively reports no remote at all. A probe
# that fails is "remote unknown" (1), so it can never silently stop a push.
# Twin: Test-MoeNoRemote.
no_git_remote() {
    local remotes
    remotes=$(git -C "$MOE_TOP" remote 2>/dev/null) && [ -z "$remotes" ]
}

announce_checkpoint_unpushed() { # $1 taskId, $2 branch
    local rpc_args
    local msg="CHECKPOINT-UNPUSHED task=$1 -- checkpoint committed locally only on $2; push when the remote is reachable"
    echo -e "${YELLOW}[WARN]${NC} $msg"
    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
            "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$msg" 2>/dev/null || true)
        moe_rpc chat_send "$rpc_args" > /dev/null 2>&1 || true
    fi
    return 0
}

# push_branch KIND -- today's push (`-u` on first push). A rejected push is
# announced, never repaired: the launcher does not `pull --rebase` the checkout
# it lands in, because that checkout is shared with every other seat -- a
# rebase replays peers' unlanded commits, rewrites the working tree under their
# concurrent landings and drops the files a replayed commit stops tracking.
# MOE_PUSH_REBASE=1 restores the one `pull --rebase` retry (`rebase --abort` on
# conflict) for a seat that owns a private checkout. Banners per kind:
# completion -> `PUSH FAILED ... do not review until pushed`; checkpoint ->
# `CHECKPOINT-UNPUSHED task=<id>` -- unpushed is a visibility problem, not a
# loss. Returns 0 when pushed.
# LAND_PUSH_RESULT is what a delivery receipt reports: empty (null) when no push
# was attempted (the repository has no remote at all), else one bounded line. A
# `git remote` probe that fails falls through to the push, so it can never
# silently stop one.
push_branch() {
    local kind="$1" branch="$LAND_BRANCH" tid="$LAND_TASK_ID" PUSH_OUT="" REBASE_OUT="" ok=false why
    local rejected="git push rejected (the remote moved?) -- not rebasing a shared checkout: a pull --rebase here replays peers' unlanded commits under their landings (MOE_PUSH_REBASE=1 opts a private checkout back in); sync it by hand or deliver from an isolated clone."
    LAND_PUSH_RESULT=""
    [ -n "$branch" ] || return 1
    if no_git_remote; then
        echo -e "${BLUE}[info]${NC} no git remote configured; push skipped, the commit stays local on $branch."
        return 1
    fi
    # CQ-V08: a pull --rebase rewrites the verified commit onto another tree.
    local rebase="${MOE_PUSH_REBASE:-0}"
    if [ "$rebase" = 1 ] && [ "${PINNED_ATTEMPT_PROFILE:-}" = verified-local ]; then
        rebase=0
        echo -e "${BLUE}[info]${NC} strong delivery is exact: MOE_PUSH_REBASE=1 is ignored, a rejected push is never rebased, so $branch keeps the verified commit."
    fi
    if git -C "$MOE_TOP" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' > /dev/null 2>&1; then
        if PUSH_OUT=$(git -C "$MOE_TOP" push 2>&1); then
            ok=true
        else
            printf '%s\n' "$PUSH_OUT" | tail -5
            if [ "$rebase" = 1 ]; then
                echo -e "${YELLOW}[WARN]${NC} git push failed; MOE_PUSH_REBASE=1: trying git pull --rebase then re-push..."
                if REBASE_OUT=$(git -C "$MOE_TOP" pull --rebase 2>&1); then
                    printf '%s\n' "$REBASE_OUT" | tail -5
                    if PUSH_OUT=$(git -C "$MOE_TOP" push 2>&1); then
                        ok=true
                    else
                        printf '%s\n' "$PUSH_OUT" | tail -5
                        echo -e "${YELLOW}[WARN]${NC} git push still failing (auth? network? conflict?) -- resolve and push manually."
                    fi
                else
                    printf '%s\n' "$REBASE_OUT" | tail -5
                    git -C "$MOE_TOP" rebase --abort 2>/dev/null || true
                    echo -e "${YELLOW}[WARN]${NC} git pull --rebase failed (conflict? unstaged changes?); aborted rebase to restore a clean tree -- resolve and push manually."
                fi
            else
                echo -e "${YELLOW}[WARN]${NC} $rejected"
            fi
        fi
    else
        if PUSH_OUT=$(git -C "$MOE_TOP" push -u origin "$branch" 2>&1); then
            ok=true
        else
            printf '%s\n' "$PUSH_OUT" | tail -5
            if [ "$rebase" = 1 ]; then
                echo -e "${YELLOW}[WARN]${NC} git push failed; MOE_PUSH_REBASE=1: trying git pull --rebase then re-push..."
                if REBASE_OUT=$(git -C "$MOE_TOP" pull --rebase origin "$branch" 2>&1); then
                    printf '%s\n' "$REBASE_OUT" | tail -5
                    if PUSH_OUT=$(git -C "$MOE_TOP" push -u origin "$branch" 2>&1); then
                        ok=true
                    else
                        printf '%s\n' "$PUSH_OUT" | tail -5
                        echo -e "${YELLOW}[WARN]${NC} git push still failing (auth? network? conflict?) -- resolve and push manually."
                    fi
                else
                    printf '%s\n' "$REBASE_OUT" | tail -5
                    git -C "$MOE_TOP" rebase --abort 2>/dev/null || true
                    echo -e "${YELLOW}[WARN]${NC} git pull --rebase failed (conflict? unstaged changes?); aborted rebase to restore a clean tree -- resolve and push manually."
                fi
            else
                echo -e "${YELLOW}[WARN]${NC} $rejected"
            fi
        fi
    fi
    if [ "$ok" = true ]; then
        printf '%s\n' "$PUSH_OUT" | tail -5
        echo -e "${GREEN}[OK]${NC} Pushed task $tid to $branch."
        LAND_PUSH_RESULT="pushed $branch"
        return 0
    fi
    # One line from git's own diagnosis, never raw push output: the receipt
    # refuses more than 2000 chars rather than truncating them.
    why=$(printf '%s\n' "$PUSH_OUT" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | grep -m1 -E '^(fatal|error): ' || true)
    LAND_PUSH_RESULT="push failed: ${why:-git push failed}"
    LAND_PUSH_RESULT="${LAND_PUSH_RESULT:0:500}"
    if [ "$kind" = "completion" ]; then
        announce_push_failure "$tid"
    else
        announce_checkpoint_unpushed "$tid" "$branch"
    fi
    return 1
}

# ---- daemon ledger -----------------------------------------------------------
# record_commit_rpc OUTCOME KIND SHA REF CODE MESSAGE PUSHED STAGED_FILE DROPPED_FILE
# Best-effort moe.record_commit with every outcome; never breaks the loop.
# Paths go back ROOT-relative (REL stripped); lists are capped daemon-side too.
# Returns 0 only when the daemon answered (callers that do not care add || true).
record_commit_rpc() {
    local args=""
    args=$(MOE_RC_TASK="$LAND_TASK_ID" MOE_RC_OUTCOME="$1" MOE_RC_KIND="$2" MOE_RC_SHA="${3:-}" MOE_RC_REF="${4:-}" \
           MOE_RC_CODE="${5:-}" MOE_RC_MSG="${6:-}" MOE_RC_PUSHED="${7:-}" MOE_RC_STAGED="${8:-}" MOE_RC_DROPPED="${9:-}" \
           MOE_RC_SKIPPED="${ATTR_DIR:-}/skipped" MOE_RC_UNATTR="${ATTR_DIR:-}/unattributed" MOE_RC_CONTESTED="${ATTR_DIR:-}/contested" \
           MOE_RC_TOOL="${LAND_TOOL_FILE_EFFECTIVE:-}" MOE_RC_STATUS="${LAND_STATUS:-}" MOE_RC_ROLE="$ROLE" MOE_RC_WORKER="$WORKER_ID" \
           MOE_RC_SID="${MOE_SID:-}" MOE_RC_CLI_EXIT="${LAND_CLI_EXIT:-}" MOE_RC_TREE="${LAND_TREE:-}" MOE_GIT_REL="${MOE_REL:-}" \
           MOE_RC_WT="${MOE_WT_MODE:-}" $PYTHON_CMD - <<'PYEOF' 2>/dev/null
import json, os, sys
e = os.environ
rel = e.get('MOE_GIT_REL') or ''
CI = sys.platform in ('win32', 'darwin')
def root_rel(p):
    if rel and (p.lower() if CI else p).startswith(rel.lower() if CI else rel):
        return p[len(rel):]
    return p
def recs(path):
    out = []
    if not path:
        return out
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as fh:
            data = fh.read()
    except Exception:
        return out
    for rec in data.split('\0'):
        if rec:
            out.append(rec.split('\t'))
    return out
def lines(path):
    out = []
    if not path:
        return out
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as fh:
            for line in fh:
                line = line.rstrip('\n').rstrip('\r')
                if line:
                    out.append(line)
    except Exception:
        pass
    return out
def dedupe(items):
    seen, out = set(), []
    for p in items:
        k = p.lower() if CI else p
        if k in seen:
            continue
        seen.add(k)
        out.append(p)
    return out
d = {'taskId': e['MOE_RC_TASK'], 'outcome': e['MOE_RC_OUTCOME'], 'kind': e['MOE_RC_KIND'], 'role': e['MOE_RC_ROLE'] or 'worker',
     'sessionId': e.get('MOE_RC_SID') or (e['MOE_RC_WORKER'] + '@unknown')}
if e.get('MOE_RC_WORKER'):
    d['workerId'] = e['MOE_RC_WORKER']
for k, name in (('sha', 'MOE_RC_SHA'), ('ref', 'MOE_RC_REF'), ('code', 'MOE_RC_CODE'), ('status', 'MOE_RC_STATUS'), ('treeId', 'MOE_RC_TREE')):
    v = e.get(name)
    if v:
        d[k] = v
msg = e.get('MOE_RC_MSG')
if msg:
    d['message'] = msg[:2000]
if e.get('MOE_RC_PUSHED') in ('true', 'false'):
    d['pushed'] = (e['MOE_RC_PUSHED'] == 'true')
try:
    d['cliExitCode'] = int(e.get('MOE_RC_CLI_EXIT') or '')
except Exception:
    pass
staged = recs(e.get('MOE_RC_STAGED'))
paths = dedupe([root_rel('\t'.join(r[2:])) for r in staged if len(r) >= 3])
inferred = dedupe([root_rel('\t'.join(r[2:])) for r in staged if len(r) >= 3 and r[0] == 'MEASURED'])
if paths:
    d['paths'] = paths[:500]
# A worktree landing infers nothing, and says so with an explicit [].
if inferred or e.get('MOE_RC_WT') == 'worktree':
    d['inferredPaths'] = inferred[:500]
touched = dedupe([root_rel(p) for p in lines(e.get('MOE_RC_TOOL'))])
if touched:
    d['touchedPaths'] = touched[:500]
# unattributedPaths REPLACES the stored set daemon-side and an explicit []
# clears it -- send it only when attribution actually RAN this pass (the file
# exists; resolve_attribution always writes it, even empty, on success). A
# record from a path where attribution never ran must OMIT the field so the
# daemon keeps the stored evidence -- same as the ps1 twin's failure records.
unattr_f = e.get('MOE_RC_UNATTR')
if unattr_f and os.path.exists(unattr_f):
    unattr = dedupe([root_rel('\t'.join(r[1:])) for r in recs(unattr_f) if len(r) >= 2])
    d['unattributedPaths'] = unattr[:500]
skipped = []
for r in recs(e.get('MOE_RC_SKIPPED')) + recs(e.get('MOE_RC_DROPPED')):
    if len(r) >= 2 and r[0] != 'MOE_ATTR_EXCLUDED':
        skipped.append({'path': root_rel('\t'.join(r[1:])), 'code': r[0]})
if skipped:
    d['skipped'] = skipped[:100]
contested = [{'path': root_rel('\t'.join(r[1:])), 'taskId': r[0]} for r in recs(e.get('MOE_RC_CONTESTED')) if len(r) >= 2]
if contested:
    d['contested'] = contested[:100]
print(json.dumps(d))
PYEOF
    ) || args=""
    [ -n "$args" ] || return 1
    moe_rpc record_commit "$args" >/dev/null 2>&1 || return 1
    return 0
}

# baseline_after_landing TASKID B_FILE U_SRC STAGED_FILE LANDED SESSION [SRC OWN] -- remove
# the landed paths from B, replace U with this pass's unattributed set, keep the
# file (it lives until the task is DONE/ARCHIVED), refresh head. LANDED and
# SESSION come from run_landing (baseline_landed_flag / the header's session):
# a landing never takes over another session's baseline. SRC (the baseline as
# the landing read it) keeps its P rows; OWN minus the landed paths becomes
# the C rows (baseline_extra_rows).
baseline_after_landing() {
    local tid="$1" bfile="$2" unattr="$3" staged="$4" landed="$5" session="${6:-}" work head
    work="$(create_secure_temp)"
    baseline_extra_rows "${7:-}" "${8:-}" "$staged" "$work/bl-next-x-$$.tsv"
    $PYTHON_CMD - "$bfile" "$staged" "$unattr" "$work/bl-next-b-$$.tsv" "$work/bl-next-u-$$.tsv" <<'PYEOF' 2>/dev/null || return 0
import sys
b_f, staged_f, unattr_f, out_b, out_u = sys.argv[1:6]
CI = sys.platform in ('win32', 'darwin')
def key(p):
    return p.lower() if CI else p
landed = set()
try:
    with open(staged_f, encoding='utf-8', errors='surrogateescape') as fh:
        for rec in fh.read().split('\0'):
            parts = rec.split('\t')
            if len(parts) >= 3:
                landed.add(key('\t'.join(parts[2:])))
except Exception:
    pass
with open(out_b, 'w', encoding='utf-8', errors='surrogateescape', newline='') as out:
    try:
        with open(b_f, encoding='utf-8', errors='surrogateescape') as fh:
            for line in fh:
                line = line.rstrip('\n').rstrip('\r')
                parts = line.split('\t')
                if len(parts) < 2:
                    continue
                if key('\t'.join(parts[1:])) in landed:
                    continue
                out.write(line + '\n')
    except Exception:
        pass
with open(out_u, 'w', encoding='utf-8', errors='surrogateescape', newline='') as out:
    try:
        with open(unattr_f, encoding='utf-8', errors='surrogateescape') as fh:
            for rec in fh.read().split('\0'):
                parts = rec.split('\t')
                if len(parts) >= 2:
                    out.write(parts[0] + '\t' + '\t'.join(parts[1:]) + '\n')
    except Exception:
        pass
PYEOF
    head=$(git -C "$MOE_TOP" rev-parse -q --verify HEAD 2>/dev/null) || head=""
    baseline_write "$tid" "$head" "$work/bl-next-b-$$.tsv" "$work/bl-next-u-$$.tsv" "$landed" "$session" "$work/bl-next-x-$$.tsv" || true
    rm -f "$work/bl-next-b-$$.tsv" "$work/bl-next-u-$$.tsv" "$work/bl-next-x-$$.tsv" 2>/dev/null || true
    return 0
}

# ---- delivery receipt ----------------------------------------------------------
# <gitdir>/moe/receipt/<taskId>.json, beside the baseline. A gated completion
# writes its whole receipt report here BEFORE update-ref can move the target,
# rewrites it once the push resolved, and deletes it once
# moe.record_delivery_receipt holds the receipt. A crash between the ref move and
# that answer leaves the journal for receipt_replay to re-send verbatim: a
# recomputed report is exactly what a replay conflicts on.
# Twin: Get-MoeReceiptJournalPath / Write-MoeReceiptJournal.
receipt_journal_path() {
    case "$1" in ''|*[!A-Za-z0-9_.-]*) return 0 ;; esac
    printf '%s/moe/receipt/%s.json' "$MOE_GITDIR" "$1"
}

# receipt_report TARGET_BEFORE LANDED PUSH_RESULT [LEDGER] -- the report as one
# JSON line from the landing's globals ('' PUSH_RESULT = null). A non-empty
# LEDGER adds `ledger`, the committed ledger row this landing owes until
# moe.record_commit acknowledges it (the sessionId record_commit_rpc sends).
# Under the strong profile the report is also the landing's intent (CQ-V07):
# treeSha, baseRevision (= targetBefore), planRevision and profile.
receipt_report() {
    $PYTHON_CMD -c '
import json,sys
t,w,a,g,c,target,before,landed,push,owed,sid,role,status,prof,rev,tree=sys.argv[1:]
d=dict(taskId=t,workerId=w,attemptId=a,generation=int(g),candidateId=c,target=target,
    targetBefore=before,targetAfter=landed,landedRevision=landed,pushResult=push or None)
if owed: d["ledger"]=dict(sessionId=sid,role=role,status=status)
if prof=="verified-local": d.update(treeSha=tree,baseRevision=before,planRevision=int(rev),profile=prof)
print(json.dumps(d))
' "$LAND_TASK_ID" "$WORKER_ID" "$MOE_ATTEMPT_ID" "$MOE_ATTEMPT_GENERATION" "$FROZEN_CANDIDATE_ID" "refs/heads/$LAND_BRANCH" "$1" "$2" "$3" \
        "${4:-}" "${MOE_SID:-$WORKER_ID@unknown}" "$ROLE" "${LAND_STATUS:-}" "${PINNED_ATTEMPT_PROFILE:-}" "${PINNED_ATTEMPT_PLAN_REVISION:-}" "${FROZEN_TREE:-}"
}

# receipt_journal_write PATH REPORT -- atomic (.tmp + rename) and best-effort: an
# unwritable journal never blocks a landing.
receipt_journal_write() {
    [ -n "$1" ] || return 0
    if [ -n "$2" ] && mkdir -p "$(dirname "$1")" 2>/dev/null && printf '%s' "$2" > "$1.tmp.$$" 2>/dev/null \
        && mv -f "$1.tmp.$$" "$1" 2>/dev/null; then
        return 0
    fi
    rm -f "$1.tmp.$$" 2>/dev/null || true
    echo -e "${YELLOW}[WARN]${NC} receipt journal not written ($1); a crash before the receipt would leave this landing without one."
    return 0
}

# intent_journal_write PATH REPORT -- the strong profile's durable journal
# (CQ-V07): write a tmp file, flush and fsync it, rename it over PATH, then fsync
# the directory. Windows cannot open a directory to fsync it and relies on the
# NTFS rename. A crash before the rename leaves only a *.tmp.* file, which
# nothing reads. Returns 1 on any failure, with neither the tmp file nor PATH
# left behind: the caller then moves no ref, so no journal may describe the
# landing. Twin: Write-MoeIntentJournal.
intent_journal_write() {
    [ -n "$1" ] && [ -n "$2" ] || return 1
    $PYTHON_CMD - "$1" "$2" <<'PY' 2>/dev/null
import os,sys
path,report=sys.argv[1:]
d=os.path.dirname(path); tmp=path+'.tmp.'+str(os.getpid()); replaced=False
try:
    os.makedirs(d,exist_ok=True)
    with open(tmp,'w',encoding='utf-8',newline='') as f:
        f.write(report); f.flush(); os.fsync(f.fileno())
    os.replace(tmp,path); replaced=True
    if os.name!='nt':
        fd=os.open(d,os.O_RDONLY)
        try: os.fsync(fd)
        finally: os.close(fd)
except Exception:
    for p in [tmp]+([path] if replaced else []):
        try: os.unlink(p)
        except OSError: pass
    sys.exit(1)
PY
}

# receipt_send REPORT JOURNAL -- the delivery receipt, the landing's last daemon
# call. Bookkeeping only: 1 (a refusal, a lost answer) never rolls back, re-lands
# or stops the loop, and keeps the journal for the next pre-flight to replay.
# DELIVERY_RECEIPT_CONFLICT means a receipt already records this candidate's
# landing: logged, never retried. RECEIPT_ACKED=true on either answer. A strong
# journal (its own profile verified-local) outlives an accepted or a conflicting
# receipt until its attempt is closed (CQ-V08b): finalize_postflight or the next
# replay drops it. Twin: Send-MoeReceipt.
receipt_send() {
    local report="$1" journal="$2" parsed args cand strong err="$SECURE_TEMP_DIR/receipt-err.txt"
    RECEIPT_ACKED=""
    parsed=$($PYTHON_CMD -c '
import json,sys
d=json.load(sys.stdin)
p={k:d[k] for k in ("candidateId","target","targetBefore","targetAfter","landedRevision")}
if d.get("pushResult") is not None: p["pushResult"]=d["pushResult"]
p["workerId"]=sys.argv[1]
print(d["candidateId"]); print("1" if d.get("profile")=="verified-local" else "-"); print(json.dumps(p))
' "$WORKER_ID" <<< "$report") || return 1
    cand="${parsed%%$'\n'*}"; parsed="${parsed#*$'\n'}"; strong="${parsed%%$'\n'*}"; args="${parsed#*$'\n'}"
    if moe_evidence_rpc record_delivery_receipt "$args" 2>"$err"; then
        cat "$err" >&2 2>/dev/null || true
        RECEIPT_ACKED=true
        [ -z "$journal" ] || [ "$strong" = 1 ] || rm -f "$journal"
        return 0
    fi
    cat "$err" >&2 2>/dev/null || true
    if grep -q '"codeName": *"DELIVERY_RECEIPT_CONFLICT"' "$err" 2>/dev/null; then
        echo -e "${YELLOW}[WARN]${NC} candidate $cand already has a delivery receipt that differs from this report; keeping the recorded one, not retrying."
        RECEIPT_ACKED=true
        [ -z "$journal" ] || [ "$strong" = 1 ] || rm -f "$journal"
        return 0
    fi
    echo -e "${YELLOW}[WARN]${NC} delivery receipt not recorded for candidate $cand; journal kept at $journal for the next pre-flight to replay."
    return 1
}

# receipt_journal_fields JOURNAL -- the replay's fields of a well-formed journal,
# \x1f-separated (owed is 1 while it owes a ledger row; the last, wt, is a worktree
# journal's publicationMode, local or remote: no candidate unless strong, and its ledger is the
# exact committed row); 1 when malformed. The optional `ledger` must be {sessionId,
# role, status?} inside the bounds moe.record_commit takes.
# Twin: Invoke-MoeReceiptReplay's check + Test-MoeOwedLedger.
receipt_journal_fields() {
    $PYTHON_CMD - "$1" <<'PY' 2>/dev/null
import json,os,re,sys
f=sys.argv[1]; d=json.load(open(f,encoding='utf-8'))
rev=re.compile(r'[0-9a-fA-F]{40}'); ids=re.compile(r'[A-Za-z0-9_-]{1,128}'); g=d.get('generation'); l=d.get('ledger')
pm=d.get('publicationMode') if d.get('workspaceMode')=='worktree' else None; wt=pm in ('local','remote')
if wt and not (isinstance(l,dict) and l.get('pushed') is (None if pm=='remote' else False) and l.get('sha')==d.get('targetAfter') and l.get('ref')==d.get('target')
    and l.get('taskId')==d.get('taskId') and l.get('outcome')=='committed' and l.get('kind')=='completion'
    and all(isinstance(l.get(k),list) for k in ('paths','inferredPaths','unattributedPaths'))): sys.exit(1)
ok=(os.path.basename(f)==str(d.get('taskId'))+'.json' and re.fullmatch(r'[A-Za-z0-9_.-]+',str(d.get('taskId')))
    and all(isinstance(d.get(k),str) and ids.fullmatch(d[k]) for k in (('attemptId',) if wt else ('candidateId','attemptId')))
    and type(g)==int and 0<g<=9007199254740991 and isinstance(d.get('workerId'),str) and d['workerId']
    and isinstance(d.get('target'),str) and d['target']
    and all(isinstance(d.get(k),str) and rev.fullmatch(d[k]) for k in ('targetBefore','targetAfter','landedRevision'))
    and (l is None or (isinstance(l,dict) and all(isinstance(l.get(k),str) and l[k].strip() and len(l[k])<=n
        for k,n in (('sessionId',255),('role',64))) and (l.get('status') is None or isinstance(l['status'],str)))))
strong=d.get('profile')=='verified-local'
if not ok or (strong and not (isinstance(d.get('treeSha'),str) and rev.fullmatch(d['treeSha'])
    and isinstance(d.get('candidateId'),str) and ids.fullmatch(d['candidateId']))): sys.exit(1)
print('\x1f'.join([d['taskId'],d['target'],d['targetAfter'],d['attemptId'],str(g),d['workerId'],d['targetBefore'],'' if l is None else '1',
    '1' if strong else '',d['treeSha'].lower() if strong else '',pm if wt else '']))
PY
}

# receipt_landed_as TARGET AFTER BEFORE -- where a journal's target shows its
# landing: AFTER itself, or the copy a pull --rebase in the push rewrote it into
# -- a commit after the CAS base that carries the landing's own Moe-Session and
# Moe-Kind: completion trailers (a session lands at most one completion, and its
# pre-flight recovery checkpoint is a wip commit already under the base).
# Prints that commit, or nothing when the ref never moved; returns 1 with the
# reason printed when git cannot answer. Twin: Find-MoeJournaledLanding.
receipt_landed_as() {
    local target="$1" after="$2" before="$3" tip rc msg line sid="" range
    if tip=$(git -C "$MOE_TOP" rev-parse -q --verify "$target^{commit}" 2>/dev/null); then :; else
        rc=$?; [ "$rc" -ne 1 ] || return 0
        echo "git rev-parse exited $rc"; return 1
    fi
    if git -C "$MOE_TOP" merge-base --is-ancestor "$after" "$tip" 2>/dev/null; then echo "$after"; return 0; else rc=$?; fi
    [ "$rc" -eq 1 ] || { echo "git merge-base --is-ancestor exited $rc"; return 1; }
    if msg=$(git -C "$MOE_TOP" log -1 --format=%B "$after" 2>/dev/null); then :; else rc=$?; echo "git log exited $rc"; return 1; fi
    while IFS= read -r line; do
        case "$line" in 'Moe-Session: '*) sid="${line#Moe-Session: }"; sid="${sid%$'\r'}"; break ;; esac
    done <<< "$msg"
    [ -n "$sid" ] || return 0
    range="$before..$tip"; [ "$before" != "$MOE_ZERO_OID" ] || range="$tip"
    if msg=$(git -C "$MOE_TOP" log -n1 --format=%H --fixed-strings --all-match --grep="Moe-Session: $sid" \
        --grep="Moe-Kind: completion" "$range" 2>/dev/null); then :; else rc=$?; echo "git log exited $rc"; return 1; fi
    printf '%s\n' "$msg"
}

# receipt_ledger_send JOURNAL SHA -- the committed ledger row a journal still
# owes, recorded for the commit git shows on the target (the daemon merges a
# repeated sha). pushed follows the journaled push result and is omitted while
# that is unknown. A worktree journal's ledger is the exact row, sent as it is but
# for workerId (the recording seat) and, once a remote one says 'pushed ', pushed.
# 0 once moe.record_commit answered. Twin: Send-MoeOwedLedgerRow.
receipt_ledger_send() {
    local row
    row=$($PYTHON_CMD - "$1" "$2" "$WORKER_ID" <<'PY' 2>/dev/null
import json,sys
f,sha,worker=sys.argv[1:]; d=json.load(open(f,encoding='utf-8')); l=d['ledger']; push=d.get('pushResult')
if d.get('workspaceMode')=='worktree':
    print(json.dumps(dict(l,workerId=worker,**({'pushed':True} if str(push).startswith('pushed ') else {})))); sys.exit(0)
t=d['target']; p='refs/heads/'; ref=t[len(p):] if t.startswith(p) and len(t)>len(p) else t
row=dict(taskId=d['taskId'],outcome='committed',kind='completion',sha=sha,ref=ref,role=l['role'],sessionId=l['sessionId'],workerId=worker)
if l.get('status'): row['status']=l['status']
if push is None or str(push).startswith('push failed: '): row['pushed']=False
elif str(push).startswith('pushed '): row['pushed']=True
print(json.dumps(row))
PY
    ) || return 1
    moe_rpc record_commit "$row" >/dev/null 2>&1
}

# receipt_replay -- crash replay of delivery receipts, run right AFTER the
# pre-flight claim: a seat's still-finalizing attempt makes that claim refuse
# (ATTEMPT_FINALIZING), which also keeps a single-shot run out of the taskless
# wait -- close the attempt first and the claim would answer "nothing
# claimable" and wait. For each journal whose task no other live session holds:
# git shows its revision on the target, or the copy a pull --rebase rewrote it
# into -> record the ledger row the journal still owes (then drop it from the
# journal, so a receipt refused from there on never re-sends it), re-send the
# journaled report verbatim, and close the journaled attempt as landed while it
# is still finalizing under the journal's worker, whichever seat replays
# (finalize_attempt is fenced by attempt id + generation); a strong journal is
# dropped only once that attempt is closed (CQ-V08b; still running, reconciling
# or unreadable keeps it); git shows neither ->
# the ref never moved, drop the journal (the baseline recovery owns those
# bytes). Reads git, never moves a ref, never re-freezes or re-gates. Each step
# is safe to repeat. Best-effort: a failure logs and keeps that journal. The git
# globals are local, so the pre-flight's own probe is untouched. A 'push
# remote-rejected-unverified' journal (wt_publish) is never re-pushed: a fetch
# drops it when origin lacks its C, and keeps it while origin holds C (for the
# task's next landing; settled at once while its attempt is still finalizing) or
# cannot be read.
# Twin: Invoke-MoeReceiptReplay.
receipt_replay() {
    [ "${CS_AUTO_COMMIT:-true}" = "true" ] || return 0
    local MOE_TOP="" MOE_REL="" MOE_GITDIR="" f fields tid target after aid gen owner before owed strong tree wt ltree landed args report phase rc
    git_top || return 0
    [ -d "$MOE_GITDIR/moe/receipt" ] || return 0
    for f in "$MOE_GITDIR"/moe/receipt/*.json; do
        [ -f "$f" ] || continue
        if ! fields=$(receipt_journal_fields "$f"); then
            [ -f "$f" ] || continue
            echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: malformed journal"
            continue
        fi
        IFS=$'\x1f' read -r tid target after aid gen owner before owed strong tree wt <<< "$fields" || true
        if live_marker_foreign_live "$tid"; then continue; fi
        if [ "$wt" = remote ] && wt_journal_unverified "$f"; then
            # A [remote rejected] C no re-check could verify is never re-pushed: one fetch decides. Held, it
            # stays for the task's next landing (L5 records its row, finalizes landed), or is settled below
            # while its attempt is still finalizing; absent, it goes; unreadable, it stays.
            rc=0; wt_remote_holds "${target#refs/heads/}" "$after" || rc=$?
            if [ "$rc" = 2 ]; then echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: the [remote rejected] push of $after is still unverified ($LAND_RECHECK_DETAIL)."; continue; fi
            phase=$(moe_pinned_attempt_phase "$aid" "$tid" "$gen" "$owner")
            if [ "$rc" = 0 ] && [ "$phase" != finalizing ]; then
                echo -e "${BLUE}[receipt]${NC} origin's ${target#refs/heads/} holds $after, the [remote rejected] push of task $tid; $f kept until that task lands again, which records its row and finalizes landed."; continue
            fi
            if [ "$(receipt_journal_fields "$f")" != "$fields" ]; then echo -e "${BLUE}[receipt]${NC} $f was rewritten or removed meanwhile; left to its lander."; continue; fi
            if [ "$rc" = 1 ]; then
                [ "$phase" != finalizing ] \
                    || replay_unlanded "$tid" "$aid" "$gen" "$owner" "$target" "$before" remote MOE_PUSH_FAILED "origin's ${target#refs/heads/} does not hold the [remote rejected] landing $after" \
                    || { echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: the unlanded route of attempt $aid failed."; continue; }
                rm -f "$f"; echo -e "${BLUE}[receipt]${NC} origin's ${target#refs/heads/} does not hold $after, the [remote rejected] push of task $tid; dropped $f."; continue
            fi
            wt_journal_push_result "$f" "pushed $after to origin/${target#refs/heads/}"   # held and finalizing: reconciled below, no push
        fi
        if [ "$wt" = remote ]; then
            # WT-09 (§2.6): origin settles the journaled C; nothing is merged, gated or built.
            rc=0; reconcile_push "${target#refs/heads/}" "$before" "$after" || rc=$?
            [ "$rc" != 2 ] || { echo -e "${YELLOW}[WARN]${NC} MOE_PUSH_OUTCOME_UNKNOWN: task $tid -- $after is still unsettled on origin ($LAND_PUSH_DETAIL); $f kept."; continue; }
            # Drop only the journal read above: a live lander's next round may have rewritten it meanwhile (ponytail: the re-read and rm leave a millisecond window; a per-journal lock closes it).
            if [ "$rc" = 1 ] && [ "$(receipt_journal_fields "$f")" != "$fields" ]; then echo -e "${BLUE}[receipt]${NC} $f was rewritten or removed meanwhile; left to its lander."; continue; fi
            if [ "$rc" = 1 ]; then
                echo -e "${YELLOW}[WARN]${NC} MOE_PUSH_FAILED: task $tid -- origin moved past $before without $after, which can never apply."
                # WT-11: a still-finalizing attempt is routed unlanded first; a failed route keeps the journal.
                [ "$(moe_pinned_attempt_phase "$aid" "$tid" "$gen" "$owner")" != finalizing ] \
                    || replay_unlanded "$tid" "$aid" "$gen" "$owner" "$target" "$before" remote MOE_PUSH_FAILED "origin moved past $before without the journaled landing" \
                    || { echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: the unlanded route of attempt $aid failed."; continue; }
                rm -f "$f"; echo -e "${BLUE}[receipt]${NC} dropped $f."; continue
            fi
            mirror_land_target "${target#refs/heads/}" "$after"; landed="$after"
        elif ! landed=$(receipt_landed_as "$target" "$after" "$before"); then
            echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: $landed"
            continue
        fi
        # A worktree journal (WT-08) whose C is absent stays for the task's next
        # worktree landing to supersede; one whose C is there owes its exact row.
        # WT-11: absent while its attempt is still finalizing, its lander died before
        # the CAS: routed unlanded, so the task's next worker re-lands from W.
        if [ -n "$wt" ] && [ -z "$landed" ]; then
            if [ "$(moe_pinned_attempt_phase "$aid" "$tid" "$gen" "$owner")" = finalizing ]; then
                replay_unlanded "$tid" "$aid" "$gen" "$owner" "$target" "$before" contention MOE_COMMIT_FAILED_REF_CONTENTION \
                    "$target never took the journaled landing $after; its session is gone" && { rm -f "$f"; echo -e "${BLUE}[receipt]${NC} dropped $f."; continue; }
                echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: the unlanded route of attempt $aid failed."; continue
            fi
            echo -e "${BLUE}[receipt]${NC} $target does not contain $after; $f kept until task $tid lands again."
            continue
        elif [ -n "$wt" ] && { [ "$landed" != "$after" ] || ! receipt_ledger_send "$f" "$after"; }; then
            echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: the completion row of $after on $target is not recorded"
            continue
        fi
        if [ -z "$landed" ]; then
            echo -e "${BLUE}[receipt]${NC} $target does not contain $after: that landing never moved the ref; dropping $f."
            rm -f "$f"
            continue
        fi
        # CQ-V08: a strong journal's proof binds to its verified tree. A copy on
        # another tree is not that landing: keep the journal, send nothing.
        if [ -n "$strong" ]; then
            if ! ltree=$(git -C "$MOE_TOP" rev-parse "$landed^{tree}" 2>/dev/null); then
                echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: git rev-parse $landed^{tree} failed"
                continue
            fi
            if [ "$ltree" != "$tree" ]; then
                echo -e "${YELLOW}[WARN]${NC} MOE_DELIVERY_PROOF_NOT_TRANSFERRED: task $tid -- $target carries the landing as $landed, whose tree $ltree is not the verified tree $tree; receipt journal $f kept, nothing recorded or finalized."
                continue
            fi
        fi
        [ "$landed" = "$after" ] || echo -e "${BLUE}[receipt]${NC} a pull --rebase rewrote $after; $target carries it as $landed."
        echo -e "${BLUE}[receipt]${NC} replaying the delivery receipt of task $tid from $f"
        if [ -n "$owed" ] && [ -z "$wt" ]; then
            echo -e "${BLUE}[receipt]${NC} recording the owed ledger row of task $tid: $landed on $target"
            if ! receipt_ledger_send "$f" "$landed"; then
                echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: moe.record_commit did not record the owed ledger row"
                continue
            fi
            report=$($PYTHON_CMD -c 'import json,sys;d=json.load(open(sys.argv[1],encoding="utf-8"));d.pop("ledger",None);print(json.dumps(d))' "$f" 2>/dev/null) || report=""
            receipt_journal_write "$f" "$report"
        fi
        # A worktree journal sends a receipt only under the strong profile (CQ-M07t).
        [ -n "$wt" ] && [ -z "$strong" ] || receipt_send "$(cat "$f")" "$f" || continue
        phase=$(moe_pinned_attempt_phase "$aid" "$tid" "$gen" "$owner")
        if [ "$phase" = finalizing ]; then
            args=$(finalize_args "$tid" "$aid" "$gen" "$owner" landed "$landed") || continue
            if ! moe_evidence_rpc finalize_attempt "$args" 3; then
                echo -e "${YELLOW}[WARN]${NC} attempt $aid is still finalizing after its replayed receipt; its finalizing holds stay until it closes."
                continue
            fi
            phase=closed
        fi
        # CQ-V08b: a strong journal (kept past its accepted receipt) goes only
        # once its attempt is closed.
        if [ -n "$strong" ] && [ "$phase" != closed ]; then
            [ -e "$f" ] || continue
            echo -e "${YELLOW}[WARN]${NC} receipt journal $f kept: attempt $aid of task $tid is $phase, not closed; nothing finalized."
            continue
        fi
        # A different attempt can reuse this task's journal name during the RPCs.
        if [ -n "$wt" ] && [ "$(receipt_journal_fields "$f")" != "$fields" ]; then
            [ ! -e "$f" ] || echo -e "${BLUE}[receipt]${NC} $f was rewritten or removed meanwhile; left to its lander."
            continue
        fi
        [ -z "$wt" ] && [ -z "$strong" ] || rm -f "$f"
    done
    return 0
}

# ---- the landing driver ------------------------------------------------------
# run_landing [current-launch-failed=false] -- other inputs via LAND_* globals:
#   LAND_KIND completion|checkpoint, LAND_TASK_ID, LAND_TITLE, LAND_STATUS,
#   LAND_REOPEN, LAND_CLI_EXIT, LAND_RECOVERED, LAND_GATE_FAILED,
#   LAND_POLICY_OVERRIDE ('' | never), LAND_SNAPSHOT_FILE ('' = take one now),
#   LAND_TOOL_FILE ('' = none), LAND_SCOPE_FILE ('' = fetch postflight scope).
# Outputs: LAND_OUTCOME committed|nothing|refused|failed, LAND_SHA, LAND_CODE,
#   LAND_BRANCH, LAND_PUSHED, LAND_N_PATHS, LAND_N_INFERRED, LAND_RESCUE_REF,
#   LAND_SUMMARY_* for the session-ended chat line.
# Returns 0 (committed/nothing/refused), 1 failed, 3 peel-failed (stop the
# loop), 4 gate-failed (stop the loop). Sets MOE_LANDING_DONE on every path so
# the teardown rescue never double-parks a session that already landed.
run_landing() {
    FROZEN_TREE=""; FROZEN_BASE=""; FROZEN_COMMIT=""
    local current_launch_failed="${1:-false}"
    local work rc=0 snap tool head_before head_after n_skipped
    work="$(create_secure_temp)/landing-$$"
    rm -rf "$work" 2>/dev/null || true
    mkdir -p "$work"
    ATTR_DIR="$work/attr"
    mkdir -p "$ATTR_DIR"
    LAND_OUTCOME="failed"; LAND_SHA=""; LAND_TREE=""; LAND_CODE=""; LAND_MESSAGE=""; LAND_BRANCH=""; LAND_PUSHED=""; LAND_RECORDED=""; LAND_PUSH_RESULT=""
    RECEIPT_BEFORE=""; RECEIPT_LANDED=""; RECEIPT_JOURNAL=""; LAND_PROOF_UNTRANSFERRED=""; RECEIPT_ACKED=""; RECEIPT_STRONG=""
    LAND_N_PATHS=0; LAND_N_INFERRED=0; LAND_RESCUE_REF=""; LAND_STAGED_FILE=""; LAND_DROPPED_FILE=""
    TI_N_STAGED=0; TI_N_INFERRED=0
    local policy_override="${LAND_POLICY_OVERRIDE:-}"
    if [ -z "${LAND_SCOPE_FILE:-}" ] || [ ! -f "$LAND_SCOPE_FILE" ]; then
        commit_scope postflight "$LAND_TASK_ID" "$work/scope.json"
        LAND_SCOPE_FILE="$work/scope.json"
    fi
    if [ "${MOE_SCOPE_FALLBACK:-0}" = "1" ]; then
        policy_override="never"
        echo -e "${YELLOW}[attribution]${NC} moe.get_commit_scope unavailable -- disk fallback (declared-only, peers assumed active)."
    fi
    # Before anything reads or writes the task's bytes, baseline or refs.
    if ! landing_owner_guard "$LAND_TASK_ID" "$LAND_SCOPE_FILE"; then
        landing_refuse_owner "$LAND_KIND"
        return 0
    fi
    # CQ-V08b: every checkpoint path (post-flight exit, pre-flight and idle
    # recoveries) lands through here, so this one gate holds them all.
    if [ "$LAND_KIND" = checkpoint ] && strong_landing_task "$LAND_TASK_ID"; then
        landing_refuse_strong "$LAND_KIND"
        return 0
    fi
    # Every baseline write below keeps the header's session: a landing never
    # takes over another session's baseline, it only prunes B and replaces U.
    local bl_flag bl_session
    bl_flag="$(baseline_landed_flag "$LAND_TASK_ID" "${LAND_RECOVERED:-false}")"
    bl_session="$(baseline_session "$LAND_TASK_ID")"
    cp -f "$(baseline_path "$LAND_TASK_ID")" "$work/BL.tsv" 2>/dev/null || : > "$work/BL.tsv"
    # MOE_ATTR_ASSERTED_FOREIGN evidence: a recovery lands the crashed session's
    # bytes against the P rows ITS pre-flight persisted; every other landing
    # uses the evidence this session's own pre-flight kept in memory, never the
    # file, which a peer's pre-flight may have rewritten meanwhile.
    # A recovery lands a dead session's bytes, whose window predates `since`:
    # no pre-flight snapshot, so the idle-peer exception stays off.
    if [ "${LAND_RECOVERED:-false}" = true ]; then
        LAND_EVIDENCE_FILE="$work/BL.tsv"
        LAND_PREFLIGHT_DIRTY=""
    else
        LAND_EVIDENCE_FILE="${MOE_PREFLIGHT_EVIDENCE:-}"
        LAND_PREFLIGHT_DIRTY="${MOE_PREFLIGHT_DIRTY:-}"
    fi
    if ! baseline_read "$LAND_TASK_ID" "$work/B.tsv" "$work/U.tsv"; then
        bl_session="${MOE_SID:-}"
        # Fail CLOSED on missing evidence: with no readable baseline every
        # pre-session dirty path would read as "changed since baseline" and the
        # MEASURED tier would sweep foreign debris into this task's commit. The
        # policy is forced to 'never' for this landing (undeclared paths are
        # reported, never committed); ASSERTED/TOOL/PLANNED/BOARD still land.
        policy_override="never"
        echo -e "${YELLOW}[attribution]${NC} no readable baseline for task $LAND_TASK_ID -- measured attribution disabled for this landing (undeclared paths are reported, never committed)."
    fi
    snap="${LAND_SNAPSHOT_FILE:-}"
    if [ -z "$snap" ] || [ ! -f "$snap" ]; then
        snap="$work/S.tsv"
        if ! git_dirty_snapshot "$snap"; then
            LAND_CODE="MOE_COMMIT_FAILED_ATTRIBUTION"
            echo -e "${YELLOW}[WARN]${NC} git status failed; cannot attribute the working tree for task $LAND_TASK_ID -- nothing committed, baseline kept."
            record_commit_rpc "failed" "$LAND_KIND" "" "" "$LAND_CODE" "" "" "" "" || true
            MOE_LANDING_DONE=true
            LAND_SUMMARY_SHA="none"; LAND_SUMMARY_KIND="$LAND_KIND"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_HELD=""
            LAND_SUMMARY_OUTCOME="failed"; LAND_SUMMARY_CODE="$LAND_CODE"
            return 1
        fi
    fi
    tool="${LAND_TOOL_FILE:-}"
    if [ -z "$tool" ] || [ ! -f "$tool" ]; then
        tool="$work/tool.txt"
        : > "$tool"
    fi
    LAND_TOOL_FILE_EFFECTIVE="$tool"
    if ! resolve_attribution "$LAND_KIND" "$LAND_TASK_ID" "$snap" "$work/B.tsv" "$work/U.tsv" "$tool" "$LAND_SCOPE_FILE" "$ATTR_DIR" "$policy_override" \
        || ! attr_summary_load "$ATTR_DIR"; then
        LAND_CODE="MOE_COMMIT_FAILED_ATTRIBUTION"
        echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: attribution failed for task $LAND_TASK_ID ($(tail -n1 "$ATTR_DIR/attr.err" 2>/dev/null)); nothing committed, baseline kept."
        record_commit_rpc "failed" "$LAND_KIND" "" "" "$LAND_CODE" "" "" "" "" || true
        MOE_LANDING_DONE=true
        LAND_SUMMARY_SHA="none"; LAND_SUMMARY_KIND="$LAND_KIND"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_HELD=""
        LAND_SUMMARY_OUTCOME="failed"; LAND_SUMMARY_CODE="$LAND_CODE"
        return 1
    fi
    attr_print_skips "$ATTR_DIR"
    local held
    held="$(attr_held_list "$ATTR_DIR")" || held=""
    if [ "${ATTR_N_PREEXISTING:-0}" -gt 0 ]; then
        echo -e "${BLUE}[attribution]${NC} $ATTR_N_PREEXISTING pre-session dirty path(s) untouched"
    fi
    if [ "${ATTR_N_EXCLUDED:-0}" -gt 0 ]; then
        echo -e "${BLUE}[attribution]${NC} $ATTR_N_EXCLUDED excluded path(s) untouched (MOE_ATTR_EXCLUDED: .moe/, tool config, worktrees)"
    fi
    if [ "${ATTR_N_ASSERTED_FOREIGN:-0}" -gt 0 ]; then
        echo -e "${YELLOW}[attribution]${NC} $ATTR_N_ASSERTED_FOREIGN path(s) this task asserted earlier were already dirty when the session started and are untouched since -- held as MOE_ATTR_ASSERTED_FOREIGN; moe.declare_files them only if those bytes are this task's."
    fi
    local merge_list="" mrec
    while IFS= read -r -d '' mrec; do
        case "$mrec" in "MOE_ATTR_MERGE_IN_PROGRESS$MOE_TAB"*) merge_list="$merge_list ${mrec#*"$MOE_TAB"}" ;; esac
    done < "$ATTR_DIR/skipped"
    if [ -n "$merge_list" ]; then
        echo -e "${YELLOW}[attribution]${NC} MOE_MERGE_IN_PROGRESS_HELD task=$LAND_TASK_ID:$merge_list"
        echo -e "${YELLOW}[attribution]${NC} $MOE_MERGE_HELD_REMEDY"
    fi

    if [ "${LAND_GATE_FAILED:-false}" = "true" ]; then
        LAND_OUTCOME="failed"
        LAND_CODE="MOE_COMMIT_FAILED_GATE"
        rescue_ref "gate-failed" "$ATTR_DIR/candidates" || true
        record_commit_rpc "failed" "$LAND_KIND" "" "" "$LAND_CODE" "qualityGate failed" "" "" "" || true
        MOE_LANDING_DONE=true
        # Summary convention (same as the ps1 twin): kind = the ATTEMPTED
        # landing kind, sha = the rescue sha when one was parked.
        LAND_SUMMARY_SHA="${LAND_RESCUE_SHA:-none}"
        [ -n "$LAND_SUMMARY_SHA" ] || LAND_SUMMARY_SHA="none"
        LAND_SUMMARY_KIND="$LAND_KIND"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR="${ATTR_N_UNATTRIBUTED:-0}"; LAND_SUMMARY_HELD="$held"
        LAND_SUMMARY_OUTCOME="failed"; LAND_SUMMARY_CODE="$LAND_CODE"
        return 4
    fi

    # Defer only resolved BOARD bytes from this failed launch. Sharing the
    # nothing epilogue handles this session's baseline without pruning those
    # bytes, so a retry cannot recover the skipped checkpoint. Unknown counts
    # are not proof; recovery callers keep the false default.
    if [ "$LAND_KIND" = checkpoint ] && [ "${LAND_RECOVERED:-false}" != true ] &&
        [ "$current_launch_failed" = true ] && [ "${ATTR_N_CANDIDATES:-0}" -gt 0 ] &&
        [ "$ATTR_N_NON_BOARD" = 0 ]; then
        LAND_OUTCOME="nothing"
        LAND_CODE="MOE_CHECKPOINT_SKIPPED_LAUNCH_FAILURE_BOARD_ONLY"
        echo -e "${BLUE}[skip]${NC} $LAND_CODE: task $LAND_TASK_ID -- launch failed; dirty BOARD state deferred until a real landing."
    elif [ "${ATTR_N_CANDIDATES:-0}" -gt 0 ] || {
        [ "$LAND_KIND" = completion ] && [ "${ATTR_N_DECLARED:-0}" -gt 0 ] &&
        [ "${ATTR_ALL_ASSERTED_MISSING:-0}" != 1 ]; }; then
        head_before=$(git -C "$MOE_TOP" rev-parse -q --verify HEAD 2>/dev/null) || head_before=""
        if land_commit "$LAND_KIND"; then rc=0; else rc=$?; fi
        if [ "$rc" -eq 0 ]; then
            head_after="$LAND_SHA"
        fi
    else
        rc=0
        if [ "$LAND_KIND" = "completion" ] && [ "${ATTR_N_DECLARED:-0}" -eq 0 ]; then
            LAND_OUTCOME="refused"
            LAND_CODE="MOE_COMMIT_REFUSED_NO_OWNED_PATHS"
        elif [ "${ATTR_ALL_ASSERTED_MISSING:-0}" = "1" ] && [ "${ATTR_N_TOOL:-0}" -eq 0 ]; then
            LAND_OUTCOME="refused"
            LAND_CODE="MOE_COMMIT_REFUSED_OWNED_PATH_MISSING"
        else
            LAND_OUTCOME="nothing"
        fi
        if [ "$LAND_KIND" = "completion" ]; then
            # Today's shape: peel happens before staging even when nothing is
            # staged, so pre-existing local commits still get pushed.
            if ! ensure_safe_branch; then
                LAND_OUTCOME="failed"
                LAND_CODE="MOE_COMMIT_FAILED_PEEL"
                rescue_ref "peel-failed" "$ATTR_DIR/candidates" || true
                rc=3
            else
                LAND_BRANCH="$MOE_SHARED_BRANCH"
            fi
        fi
    fi

    # A "nothing" outcome carries its code (the ps1 twin sets $res.Code on
    # every nothing branch): the session-ended chat line's outcome=/code=
    # suffix must read the same on both wrappers.
    if [ "$LAND_OUTCOME" = "nothing" ] && [ -z "${LAND_CODE:-}" ]; then
        LAND_CODE="MOE_COMMIT_NOTHING_TO_COMMIT"
    fi

    case "$LAND_OUTCOME" in
        committed)
            # Non-excluded attribution skips (incl. MISSING) plus staging-time
            # drops — same arithmetic as the ps1 twin's SkippedCount.
            local n_dropped=0
            if [ -n "${LAND_DROPPED_FILE:-}" ] && [ -f "$LAND_DROPPED_FILE" ]; then
                n_dropped=$(tr -cd '\0' < "$LAND_DROPPED_FILE" 2>/dev/null | wc -c | tr -d '[:space:]') || n_dropped=0
            fi
            n_skipped=$(( ${ATTR_N_SKIPPED:-0} - ${ATTR_N_EXCLUDED:-0} + ${ATTR_N_MISSING:-0} + ${n_dropped:-0} ))
            echo -e "${GREEN}[OK]${NC} Committed $LAND_KIND for task $LAND_TASK_ID on $LAND_BRANCH: $LAND_SHA ($LAND_N_PATHS paths, $LAND_N_INFERRED inferred, $n_skipped skipped, ${ATTR_N_UNATTRIBUTED:-0} unattributed)"
            ;;
        refused)
            # An intent refusal already said why; committing by hand would bypass the intent.
            case "$LAND_CODE" in MOE_COMMIT_REFUSED_INTENT_INCOMPLETE|MOE_COMMIT_REFUSED_INTENT_UNWRITABLE|MOE_COMMIT_REFUSED_UNRECONCILED_INTENT) ;; *)
            echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- refusing to auto-commit; there is no whole-tree fallback. Commit the task's own paths by hand: git commit -- <path> [<path>...]"
            ;; esac
            ;;
        nothing)
            echo -e "${BLUE}[info]${NC} $LAND_CODE: task $LAND_TASK_ID -- nothing landed; candidate bytes, if any, remain deferred."
            ;;
    esac
    if [ "${ATTR_N_UNATTRIBUTED:-0}" -gt 0 ]; then
        local unattr_list="" rec
        while IFS= read -r -d '' rec; do
            unattr_list="$unattr_list ${rec#*"$MOE_TAB"}"
        done < "$ATTR_DIR/unattributed"
        echo -e "${YELLOW}[attribution]${NC} MOE_ATTRIBUTION_UNRESOLVED task=$LAND_TASK_ID:$unattr_list"
        echo -e "${YELLOW}[attribution]${NC} these changed paths were neither declared by the task nor written by its tools while other workers were active; report them via complete_step.modifiedFiles or moe.declare_files."
    fi

    # The landing has reached its outcome, and a failed one has already parked
    # its rescue ref. An interrupt from here on (the push, the ledger record)
    # reports THIS outcome: the EXIT trap's teardown must not rescue a second
    # time -- for a no-change completion whose gate passed, that would park the
    # frozen tree as 'qualityGate interrupted'. The ps1 twin sets $res.Outcome
    # before its push/record the same way. A committed landing interrupted here
    # still gets its ledger row re-sent: teardown_rescue checks that first.
    # A pre-flight recovery is the previous session's landing and never marks
    # this one done here (the ps1 twin's `recovered` rule).
    [ "${LAND_RECOVERED:-false}" = true ] || MOE_LANDING_DONE=true

    # Push policy: completion pushes as today (also after refusals/nothing AND
    # after a failed commit, so pre-existing local commits reach origin -- same
    # as the ps1 twin; push_branch itself announces PUSH FAILED when the push
    # cannot reach the remote). Checkpoints only when settings.checkpointPush.
    # Ref-contention skips the push: the branch is moving under a peer.
    LAND_PUSHED=""
    if [ "$rc" -ne 3 ] && [ "$rc" -ne 4 ]; then
        if [ "$LAND_KIND" = "completion" ]; then
            if [ "$LAND_OUTCOME" = "failed" ] && [ "${LAND_CODE:-}" = "MOE_COMMIT_FAILED_REF_CONTENTION" ]; then
                LAND_PUSHED=""
            elif push_branch "completion"; then
                LAND_PUSHED="true"
            else
                LAND_PUSHED="false"
            fi
        elif [ "$LAND_OUTCOME" = "committed" ]; then
            if [ "$CS_CHECKPOINT_PUSH" = "true" ]; then
                if push_branch "checkpoint"; then LAND_PUSHED="true"; else LAND_PUSHED="false"; fi
            else
                LAND_PUSHED="false"
                echo -e "${BLUE}[info]${NC} settings.checkpointPush=false -- checkpoint kept local on $LAND_BRANCH."
            fi
        fi
    fi

    # Record (rebase-safe sha lookup by the Moe-Session trailer).
    if [ "$LAND_OUTCOME" = "committed" ]; then
        local found
        found=$(git -C "$MOE_TOP" log -n1 --format=%H --fixed-strings --grep="Moe-Session: $MOE_SID" "$LAND_BRANCH" 2>/dev/null) || found=""
        # CQ-V08: under the strong profile the proof binds to the verified tree, so
        # a trailer-matched commit stands for this landing only on that tree.
        if [ -n "$found" ] && [ "${PINNED_ATTEMPT_PROFILE:-}" = verified-local ] && [ -n "${RECEIPT_LANDED:-}" ] \
            && [ "$(git -C "$MOE_TOP" rev-parse "$found^{tree}" 2>/dev/null)" != "${FROZEN_TREE:-}" ]; then
            LAND_PROOF_UNTRANSFERRED=true
            echo -e "${YELLOW}[WARN]${NC} MOE_DELIVERY_PROOF_NOT_TRANSFERRED: task $LAND_TASK_ID -- $LAND_BRANCH carries this landing's trailers on $found, whose tree is not the verified candidate's; the proof stays with candidate ${FROZEN_CANDIDATE_ID:-}, no receipt is sent and the journal stays."
            found=""
        fi
        if [ -n "$found" ]; then
            LAND_SHA="$found"
            LAND_TREE=$(git -C "$MOE_TOP" rev-parse "$found^{tree}" 2>/dev/null) || LAND_TREE=""
        fi
        local owed=1
        if record_commit_rpc "committed" "$LAND_KIND" "$LAND_SHA" "$LAND_BRANCH" "" "" "$LAND_PUSHED" "$LAND_STAGED_FILE" "$LAND_DROPPED_FILE"; then owed=""; fi
        LAND_RECORDED=true
        baseline_after_landing "$LAND_TASK_ID" "$work/B.tsv" "$ATTR_DIR/unattributed" "$LAND_STAGED_FILE" "$bl_flag" "$bl_session" "$work/BL.tsv" "$ATTR_DIR/own"
        if [ -n "${RECEIPT_LANDED:-}" ]; then
            local report
            # Only an acknowledged row leaves the journal; a lost one is replayed.
            report=$(receipt_report "$RECEIPT_BEFORE" "$RECEIPT_LANDED" "$LAND_PUSH_RESULT" "$owed") || report=""
            receipt_journal_write "$RECEIPT_JOURNAL" "$report"
            [ -z "$report" ] || [ "${LAND_PROOF_UNTRANSFERRED:-}" = true ] || receipt_send "$report" "$RECEIPT_JOURNAL" || true
        fi
    elif [ "$LAND_OUTCOME" = "nothing" ]; then
        record_commit_rpc "nothing" "$LAND_KIND" "" "$LAND_BRANCH" "$LAND_CODE" "" "" "" "${LAND_DROPPED_FILE:-}" || true
        baseline_after_landing "$LAND_TASK_ID" "$work/B.tsv" "$ATTR_DIR/unattributed" "$work/none.z" "$bl_flag" "$bl_session" "$work/BL.tsv" "$ATTR_DIR/own"
    elif [ "$LAND_OUTCOME" = "refused" ]; then
        record_commit_rpc "refused" "$LAND_KIND" "" "$LAND_BRANCH" "$LAND_CODE" "${LAND_MESSAGE:-}" "" "" "" || true
        baseline_after_landing "$LAND_TASK_ID" "$work/B.tsv" "$ATTR_DIR/unattributed" "$work/none.z" "$bl_flag" "$bl_session" "$work/BL.tsv" "$ATTR_DIR/own"
    else
        record_commit_rpc "failed" "$LAND_KIND" "" "$LAND_BRANCH" "${LAND_CODE:-MOE_COMMIT_FAILED}" "${LAND_MESSAGE:-}" "" "" "$LAND_DROPPED_FILE" || true
    fi
    MOE_LANDING_DONE=true
    # Summary convention (same as the ps1 twin): sha falls back to the rescue
    # sha on a failed landing that parked its bytes on a rescue ref.
    LAND_SUMMARY_SHA="${LAND_SHA:-}"
    [ -n "$LAND_SUMMARY_SHA" ] || LAND_SUMMARY_SHA="${LAND_RESCUE_SHA:-}"
    [ -n "$LAND_SUMMARY_SHA" ] || LAND_SUMMARY_SHA="none"
    LAND_SUMMARY_KIND="$LAND_KIND"
    LAND_SUMMARY_PATHS="$LAND_N_PATHS"
    LAND_SUMMARY_INFERRED="$LAND_N_INFERRED"
    LAND_SUMMARY_UNATTR="${ATTR_N_UNATTRIBUTED:-0}"
    LAND_SUMMARY_HELD="$held"
    LAND_SUMMARY_OUTCOME="$LAND_OUTCOME"
    LAND_SUMMARY_CODE="${LAND_CODE:-}"
    if [ "$rc" -eq 3 ]; then return 3; fi
    if [ "$LAND_OUTCOME" = "failed" ]; then return 1; fi
    return 0
}

# ---- worktree landing (design §2.2 L0-L2, §2.4, §3) ----------------------------
# control_worktree_mode -- 0 when this checkout is a worktree-mode control
# checkout: its HEAD is refs/heads/moe/control (design §7.2). HEAD only, so
# WT-13 can reuse it. Twin: Test-MoeControlWorktreeMode.
control_worktree_mode() {
    local head
    [ -n "${MOE_TOP:-}" ] || git_top || return 1
    head=$(git -C "$MOE_TOP" symbolic-ref -q HEAD 2>/dev/null) || return 1
    [ "$head" = refs/heads/moe/control ]
}

# control_alert CODE DETAIL [KEY [WINDOW]] -- a [WARN] line on every call, plus
# a #general alert at most once per WINDOW seconds (default 3600) per KEY
# (default CODE) for the whole checkout (every seat of it): the stamp
# <gitdir>/moe/control-alert-KEY holds the last alert's UTC epoch (one
# that is unreadable or in the future counts as old), read and updated only
# under the exclusive-create lock file control-alert.lock. A held lock is
# skipped, never waited on; one older than 10 minutes was left by a killed seat
# and is removed. No failure here stops a follow or a landing.
# Twin: Send-MoeControlAlert.
control_alert() {
    local dir lock stamp now last args won=false key="${3:-$1}" window="${4:-3600}"
    echo -e "${YELLOW}[WARN]${NC} $1: $2"
    [ -n "${GENERAL_CHANNEL_ID:-}" ] && [ -n "${MOE_GITDIR:-}" ] || return 0
    dir="$MOE_GITDIR/moe"; lock="$dir/control-alert.lock"; stamp="$dir/control-alert-$key"; now=$(date +%s)
    mkdir -p "$dir" 2>/dev/null || return 0
    find "$lock" -maxdepth 0 -type f -mmin +10 -exec rm -f {} + 2>/dev/null || true
    ( set -C; : > "$lock" ) 2>/dev/null || return 0
    last=$(cat "$stamp" 2>/dev/null) || last=""
    if ! [[ "$last" =~ ^[0-9]{1,12}$ ]] || [ "$last" -gt "$now" ] || [ $((now - last)) -ge "$window" ]; then
        printf '%s\n' "$now" > "$stamp" 2>/dev/null && won=true
    fi
    rm -f "$lock" 2>/dev/null || true
    [ "$won" = true ] || return 0
    args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$1: $2 (control checkout $MOE_TOP)" 2>/dev/null) \
        && moe_rpc chat_send "$args" >/dev/null 2>&1 || true
}

# follow_control_checkout [switch] -- design §6.2/§6.5: fast-forward moe/control
# to refs/heads/<target> (literal consolidationBranch, else main) with hooks off.
# `merge --ff-only` moves HEAD and the files together, so the wrapper on disk is
# always committed bytes. Off moe/control nothing runs, except with `switch` (a
# worker pre-flight after a worktree claim): HEAD on the target, or detached, at
# the target's commit switches to moe/control, made there or reused only at that
# same commit; any other HEAD is MOE_CONTROL_NOT_FOLLOWING. Never a reset, stash,
# force or clean: a refusal is an alert, nothing moves, and the caller goes on.
# Twin: Invoke-MoeControlFollow.
follow_control_checkout() {
    local target="${CS_CONSOLIDATION_BRANCH:-main}" head old tip mc sw hooks err new attempt rc=0
    case "$target" in *'?'*|*'['*) target=main ;; esac
    [ -n "${MOE_TOP:-}" ] || git_top || return 0
    head=$(git -C "$MOE_TOP" symbolic-ref -q HEAD 2>/dev/null) || head=""
    [ "$head" = refs/heads/moe/control ] || [ "${1:-}" = switch ] || return 0
    # HEAD before the target: a peer's follow in between leaves old an ancestor of tip.
    old=$(git -C "$MOE_TOP" rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null) || old=""
    tip=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$target^{commit}" 2>/dev/null) || tip=""
    if [ -z "$old" ] || [ -z "$tip" ]; then
        control_alert MOE_CONTROL_NOT_FOLLOWING "HEAD or refs/heads/$target does not resolve in $MOE_TOP; nothing followed"; return 0
    fi
    hooks="$(create_secure_temp)/wt-no-hooks"; mkdir -p "$hooks" 2>/dev/null || true
    if [ "$head" != refs/heads/moe/control ]; then
        mc=$(git -C "$MOE_TOP" rev-parse -q --verify 'refs/heads/moe/control^{commit}' 2>/dev/null) || mc=""
        if [ -z "$mc" ]; then sw=-c; else sw=--no-guess; fi
        if { [ "$head" = "refs/heads/$target" ] || [ -z "$head" ]; } && [ "$old" = "$tip" ] && { [ -z "$mc" ] || [ "$mc" = "$old" ]; } \
            && git -C "$MOE_TOP" -c core.hooksPath="$hooks" switch -q "$sw" moe/control >/dev/null 2>&1; then
            echo -e "${GREEN}[OK]${NC} control checkout switched from ${head:-a detached HEAD} to moe/control at $old"
            return 0
        fi
        control_alert MOE_CONTROL_NOT_FOLLOWING "the control checkout is on ${head:-a detached HEAD} at $old, not moe/control or $target's commit $tip; nothing followed"
        return 0
    fi
    [ "$old" != "$tip" ] || return 0
    git -C "$MOE_TOP" merge-base --is-ancestor "$old" "$tip" 2>/dev/null || rc=$?
    if [ "$rc" -eq 1 ]; then
        control_alert MOE_CONTROL_CHECKOUT_DIVERGED "moe/control at $old is not an ancestor of $target at $tip; nothing was reset, reconcile it by hand"; return 0
    elif [ "$rc" -ne 0 ]; then
        control_alert MOE_CONTROL_CHECKOUT_BEHIND "git merge-base --is-ancestor exited $rc; moe/control stays at $old"; return 0
    fi
    if ! git -C "$MOE_TOP" diff --quiet "$old" "$tip" -- "${MOE_REL}.moe" 2>/dev/null; then
        control_alert MOE_CONTROL_CHECKOUT_BEHIND "$old..$tip changes daemon-owned ${MOE_REL}.moe paths (or the diff failed); moe/control stays at $old"; return 0
    fi
    # The checked tip, not the ref: a target that moved since carries unchecked .moe paths.
    # A held .git/index.lock (the IDE's git, a peer's landing or follow) is retried like
    # index_refresh: at most 5 tries, 2 s apart. Any other failure is final. Never delete the lock.
    for attempt in 1 2 3 4 5; do
        rc=0
        err=$(git -C "$MOE_TOP" -c core.hooksPath="$hooks" merge -q --ff-only --no-autostash "$tip" 2>&1 >/dev/null) || rc=$?
        new=$(git -C "$MOE_TOP" rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null) || new=""
        [ "$rc" -ne 0 ] || break
        # A peer's follow that held the index lock may already have moved HEAD to the tip.
        [ -n "$new" ] && git -C "$MOE_TOP" merge-base --is-ancestor "$tip" "$new" 2>/dev/null && return 0
        if [ "$attempt" -lt 5 ] && [[ "$err" == *index.lock* ]]; then sleep 2; continue; fi
        control_alert MOE_CONTROL_CHECKOUT_BEHIND "moe/control stays at $old, behind $target at $tip: ${err:0:1500}"; return 0
    done
    [ "$new" = "$old" ] || echo -e "${GREEN}[OK]${NC} MOE_CONTROL_ADVANCED $old..$new"
}

# qa_control_preflight -- design §6.4, a QA seat in a worktree-mode control
# checkout, after its claim: in remote mode L4's fetch and mirror first
# (sync_land_target, on local copies of its globals), so a commit landed from
# another clone counts; then the follow. A failed sync warns and the follow uses
# the local target. Sets QA_LAND_B for qa_landed_gate: the target tip this
# pre-flight synced (origin's as just fetched; in local mode the local target,
# read before the follow), or "" when the sync failed or the target does not
# resolve. Twin: Invoke-MoeQaControlPreflight.
qa_control_preflight() {
    local target="${CS_CONSOLIDATION_BRANCH:-main}" LAND_WT_PUB=remote LAND_B="" LAND_CODE="" LAND_MESSAGE="" LAND_FETCH_ERR=""
    case "$target" in *'?'*|*'['*) target=main ;; esac
    QA_LAND_B=""
    no_git_remote && LAND_WT_PUB=local
    if sync_land_target "$target"; then
        QA_LAND_B="$LAND_B"
    elif [ "$LAND_WT_PUB" = remote ]; then
        echo -e "${YELLOW}[WARN]${NC} ${LAND_CODE:-MOE_LAND_FETCH_FAILED}: the QA pre-flight could not sync origin's $target (${LAND_MESSAGE:-no detail}); the follow uses the local $target."
    fi
    follow_control_checkout
}

# qa_gate_park DETAIL -- qa_landed_gate's row-level miss: this task, not the
# seat, has no landed completion to review. One moe.report_blocked parks the task
# (a non-resource block by its assignee frees the seat; blockedOnTaskIds [] so no
# task id in DETAIL can make it a dependency wait), a [WARN] line says so,
# and the caller launches no CLI and goes back to the loop top for a fresh
# pre-flight and claim. A report_blocked that fails stops the seat as
# worktree_stop does, without a second call, so a row the daemon never parked is
# not claimed again in a loop. Main shell only. Twin: Invoke-MoeQaGatePark.
qa_gate_park() {
    local args
    if args=$($PYTHON_CMD -c 'import json,sys; t,w,r=sys.argv[1:]; print(json.dumps({"taskId":t,"workerId":w,"reason":r,"blockedOnTaskIds":[]}))' "$PREFLIGHT_TASK_ID" "$WORKER_ID" "MOE_CONTROL_CHECKOUT_BEHIND: $1" 2>/dev/null) \
        && moe_rpc report_blocked "$args" > /dev/null 2>&1; then
        printf '%b[WARN]%b MOE_CONTROL_CHECKOUT_BEHIND: %s\n' "$YELLOW" "$NC" "$1"
        printf '%b[WARN]%b task %s is parked with no CLI run; this seat goes on to its next claim.\n' "$YELLOW" "$NC" "$PREFLIGHT_TASK_ID"
        return 0
    fi
    printf '%b[ERROR]%b MOE_CONTROL_CHECKOUT_BEHIND: %s\n' "$RED" "$NC" "$1"
    printf '%b[WARN]%b moe.report_blocked failed for %s; the seat stops anyway.\n' "$YELLOW" "$NC" "$PREFLIGHT_TASK_ID"
    stop_heartbeat_sidecar
    exit 1
}

# qa_landed_gate -- design §6.4, after qa_control_preflight: QA reviews only
# landed bytes. The task's recorded completion C (get_context
# task.landing.lastCompletion.sha; never a checkpoint, rescue ref or task-branch
# tip) must be a commit and an ancestor of the control HEAD, which may be later.
# Exception: the daemon can name an explicit no-change review; that needs the
# synced target itself and every listed checkpoint on it, not a substitute C.
# A miss is MOE_CONTROL_CHECKOUT_BEHIND, one report_blocked and no CLI, split by
# what it is a fact about:
# - the row (qa_gate_park, then 1: the caller goes back to the loop top): this
#   task's context records no usable completion; or C is not a commit here, or
#   not in HEAD, while HEAD holds QA_LAND_B, so C is not on the target;
# - the seat (worktree_stop, exit 1): no context for this task, an unreadable
#   control HEAD, an ancestry check that fails with a git error, or a C miss
#   while HEAD does not hold QA_LAND_B (a failed sync or follow, which every row
#   would hit).
# Passing names C's own diff in the dynamic context and returns 0. Main shell
# only (both stops exit). Twin: Assert-MoeQaLandedCommit.
qa_landed_gate() {
    local tid="$PREFLIGHT_TASK_ID" sha head why="" rc=0
    sha=$(printf '%s' "${PREFLIGHT_CONTEXT:-}" | $PYTHON_CMD -c '
import json, re, sys
try:
    t = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))["task"]
    if t["id"] != sys.argv[1]:
        raise ValueError
except Exception:
    sys.exit(0)
try:
    landing = t["landing"]
    review = landing.get("noChangeReview")
    if "lastCompletion" not in landing and isinstance(review, list) and all(
        isinstance(c, str) and re.fullmatch(r"[0-9a-f]{40}", c) for c in review
    ):
        print("no-change:" + ",".join(review))
        sys.exit(0)
    s = landing["lastCompletion"]["sha"]
except Exception:
    s = ""
print(s if isinstance(s, str) and re.fullmatch(r"[0-9a-f]{40}", s) else "none")
' "$tid" 2>/dev/null) || sha=""
    [ -n "$sha" ] || worktree_stop MOE_CONTROL_CHECKOUT_BEHIND "task $tid: the pre-flight get_context did not answer for this task, so its recorded completion is unknown"
    if [ "$sha" = none ]; then
        qa_gate_park "task $tid: no recorded completion commit (get_context task.landing.lastCompletion.sha is missing or not 40 lowercase hex); QA reviews landed bytes only"
        return 1
    fi
    { [ -n "${MOE_TOP:-}" ] || git_top; } && head=$(git -C "$MOE_TOP" rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null) \
        || worktree_stop MOE_CONTROL_CHECKOUT_BEHIND "task $tid: cannot read the control HEAD to review completion $sha"
    if [[ "$sha" == no-change:* ]]; then
        [ "$head" = "${QA_LAND_B:-}" ] || worktree_stop MOE_CONTROL_CHECKOUT_BEHIND "task $tid: no-change review requires the synced target at control HEAD"
        local checkpoints="${sha#no-change:}" c
        local -a ids
        IFS=, read -r -a ids <<< "$checkpoints"
        for c in "${ids[@]}"; do
            if ! git -C "$MOE_TOP" cat-file -e "$c^{commit}" 2>/dev/null; then
                qa_gate_park "task $tid: checkpoint $c is not a commit in $MOE_TOP"
                return 1
            fi
            git -C "$MOE_TOP" merge-base --is-ancestor "$c" "$head" 2>/dev/null || rc=$?
            if [ "$rc" -ne 0 ]; then
                why="task $tid: checkpoint $c is not in the synced target $head (git merge-base --is-ancestor exited $rc)"
                [ "$rc" -eq 1 ] || worktree_stop MOE_CONTROL_CHECKOUT_BEHIND "$why"
                qa_gate_park "$why"
                return 1
            fi
        done
        DYNAMIC_CONTEXT="$DYNAMIC_CONTEXT

No-change review of task $tid at synced target $head. No new completion commit. Checkpoints: ${checkpoints:-none}. Verify the exact reported revision and every DoD item independently. Audit checkpoint diffs and path coverage, or confirm the plan permits verification alone. Never treat HEAD's diff, dirty files or the no-change result as delivery."
        return 0
    fi
    if ! git -C "$MOE_TOP" cat-file -e "$sha^{commit}" 2>/dev/null; then
        why="task $tid: completion $sha is not a commit in $MOE_TOP"
    else
        git -C "$MOE_TOP" merge-base --is-ancestor "$sha" "$head" 2>/dev/null || rc=$?
        if [ "$rc" -ne 0 ]; then
            why="task $tid: completion $sha is not in the control HEAD $head (git merge-base --is-ancestor exited $rc); QA reviews landed bytes only"
            # Exit 1 is git's "not an ancestor"; any other code is a git error.
            [ "$rc" -eq 1 ] || worktree_stop MOE_CONTROL_CHECKOUT_BEHIND "$why"
        fi
    fi
    if [ -n "$why" ]; then
        # HEAD holds the target tip this pre-flight synced, so C is not on the target.
        if [ -n "${QA_LAND_B:-}" ] && { [ "$QA_LAND_B" = "$head" ] || git -C "$MOE_TOP" merge-base --is-ancestor "$QA_LAND_B" "$head" 2>/dev/null; }; then
            qa_gate_park "$why"
            return 1
        fi
        worktree_stop MOE_CONTROL_CHECKOUT_BEHIND "$why"
    fi
    DYNAMIC_CONTEXT="$DYNAMIC_CONTEXT

Review commit $sha: the landed completion of task $tid, contained in this checkout's HEAD $head. Its diff is 'git diff $sha^ $sha'; HEAD may be later, so never read 'git diff HEAD~1' or the working tree as this task's change."
}

# push_task_branch W BRANCH -- push refs/heads/BRANCH to the same name on
# origin: no force, no upstream, no rebase (design §2.4). 0 = pushed. A missing
# remote is said once; a rejected or unreachable push is CHECKPOINT-UNPUSHED
# and moves no ref. Twin: Push-MoeTaskBranch.
push_task_branch() {
    local out
    if no_git_remote; then
        echo -e "${BLUE}[info]${NC} no git remote configured; push skipped, the checkpoint stays local on $2."
        return 1
    fi
    if out=$(git -C "$1" push --porcelain origin "refs/heads/$2:refs/heads/$2" 2>&1); then
        echo -e "${GREEN}[OK]${NC} Pushed task $LAND_TASK_ID to $2."
        return 0
    fi
    printf '%s\n' "$out" | tail -3
    announce_checkpoint_unpushed "$LAND_TASK_ID" "$2"
    return 1
}

# wt_marker_scan W PATH... -- WT-11 (design §2.5): print each W-relative PATH
# holding a conflict-marker line, one starting '<<<<<<< ' or '>>>>>>> ' or
# exactly '=======' (CRLF is a line end), and exit 1 on any. A missing path is
# a resolved deletion; one resolving out of W, a link (a linked parent too), a
# directory or other non-regular file, or an unreadable file is a hit, never a
# clean scan. Twin: Find-MoeConflictMarkers.
wt_marker_scan() {
    $PYTHON_CMD - "$@" <<'PY'
import os, sys
w = os.path.realpath(sys.argv[1]); hits = []; n = os.path.normcase
def inside(r):
    try: return os.path.commonpath([w, r]) == w and r != w
    except ValueError: return False
for p in dict.fromkeys(a for a in sys.argv[2:] if a):
    f = os.path.join(w, p); r = os.path.realpath(f)
    # A link anywhere below W, a linked parent too, resolves away from the lexical path.
    if not inside(r) or n(r) != n(os.path.normpath(f)): hits.append(p); continue
    if not os.path.lexists(f): continue
    if not os.path.isfile(r): hits.append(p); continue   # a directory, FIFO or device is never opened
    try:
        with open(r, "rb") as h:
            if any(l.rstrip(b"\r\n").startswith((b"<<<<<<< ", b">>>>>>> ")) or l.rstrip(b"\r\n") == b"=======" for l in h): hits.append(p)
    except OSError: hits.append(p)
if hits: print("\n".join(hits))
sys.exit(1 if hits else 0)
PY
}

# wt_merge_check W -- a completion's L2 guard (WT-11, design §2.5): with a
# pending merge in W (MERGE_HEAD) or a landingRetry, landingRetry.paths and W's
# unmerged paths are scanned. A hit is MOE_WORKTREE_UNRESOLVED_CONFLICT (return
# 1): nothing commits, W, its index and MERGE_HEAD stay, and the paths join the
# unlanded route's conflictPaths. Else LAND_MERGE_HEAD is the saved MERGE_HEAD
# (none: empty), L2's second parent.
wt_merge_check() {
    local mh hits="" p
    local -a ps=()
    mh=$(git -C "$1" rev-parse -q --verify MERGE_HEAD 2>/dev/null) || mh=""
    [ -n "$mh" ] || [ -n "${MOE_WT_RETRY:-}" ] || return 0
    while IFS= read -r -d '' p; do ps+=("$p"); done < <(cat "${MOE_WT_RETRY_PATHS:-/dev/null}" 2>/dev/null; git -C "$1" diff --name-only -z --diff-filter=U 2>/dev/null)
    if [ "${#ps[@]}" -gt 0 ] && ! hits=$(wt_marker_scan "$1" "${ps[@]}"); then
        [ -n "$hits" ] || hits=$(printf '%s\n' "${ps[@]}")   # a scan that could not run is no clean scan
        LAND_OUTCOME=failed; LAND_CODE=MOE_WORKTREE_UNRESOLVED_CONFLICT
        LAND_MESSAGE="conflict markers remain in: $(printf '%s\n' "$hits" | head -n 20 | tr '\n' ' ')"; LAND_MESSAGE="${LAND_MESSAGE% }"
        [ -z "${MOE_UNLANDED_PATHS:-}" ] || printf '%s\n' "$hits" | tr '\n' '\0' >> "$MOE_UNLANDED_PATHS"
        echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $LAND_MESSAGE; nothing is committed and $1 keeps its merge."
        return 1
    fi
    LAND_MERGE_HEAD="$mh"
}

# wt_merge_seed T MH -- print the tree a pending merge's L2 stages W onto
# (WT-11): git's own merge of T and MH with T's side on each conflicted path, so
# W's bytes resolve those and a path the task never stages (DENY, the sparse
# .moe/) keeps MH's side instead of reverting it. Twin: Get-MoeMergeSeed.
wt_merge_seed() {
    local out rc=0 f tree=""
    local -a names=()
    out="$(create_secure_temp)/wt-seed-$$"
    git -C "$MOE_TOP" merge-tree --write-tree -z --name-only "$1" "$2" > "$out" 2>/dev/null || rc=$?
    [ "$rc" -le 1 ] || return 1
    while IFS= read -r -d '' f; do
        if [ -z "$tree" ]; then tree="$f"; elif [ -n "$f" ]; then names+=(":(literal)$f"); else break; fi
    done < "$out"
    [ -n "$tree" ] || return 1
    if [ "${#names[@]}" -eq 0 ]; then printf '%s' "$tree"; return 0; fi
    GIT_INDEX_FILE="$out.idx" git -C "$MOE_TOP" read-tree "$tree" >/dev/null 2>&1 \
        && GIT_INDEX_FILE="$out.idx" git -C "$MOE_TOP" reset -q "$1" -- "${names[@]}" >/dev/null 2>&1 \
        && GIT_INDEX_FILE="$out.idx" git -C "$MOE_TOP" write-tree 2>/dev/null
}

# land_worktree_checkpoint W BRANCH -- commit every dirty path of the task
# worktree W except DENY to refs/heads/BRANCH as a checkpoint (design §2.2
# L0-L2): owner guard, W's snapshot through resolve_attribution's worktree
# mode, then land_plumbing (temp index from the tip T, commit-tree -p T, ONE
# CAS update-ref, W's index refresh, a rescue ref on lost contention), the
# push when settings.checkpointPush, and the ledger row with the full ref. No
# baseline, tier, peel or shared push: the target and the control checkout are
# never touched. MOE_TOP/MOE_GITDIR are shadowed, so every helper runs on W.
# Callers set LAND_TASK_ID/TITLE/STATUS/REOPEN/CLI_EXIT/RECOVERED; a recovery
# with nothing to land records nothing and never marks this session's landing
# done. Returns 1 on a failed landing. LAND_WT_INTERNAL=true is a completion's
# own L2 (land_worktree_completion): no ledger row, push or test hook, and an
# owner refusal is the completion's. Twin: Invoke-MoeWorktreeCheckpoint.
land_worktree_checkpoint() {
    local w="$1" branch="$2" work rc=0 kind=checkpoint
    local MOE_TOP="$1" MOE_GITDIR LAND_ONE_CAS=true LAND_MERGE_HEAD="" LAND_KEEP_INDEX=""
    if [ "${LAND_WT_INTERNAL:-}" = true ]; then local MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF=""; kind=completion; fi
    # WT-11: a checkpoint during a pending merge commits one parent and leaves W's index (its unmerged stages) and MERGE_HEAD alone.
    if [ "$kind" = checkpoint ] && git -C "$w" rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then LAND_KEEP_INDEX=true; fi
    MOE_GITDIR=$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null) || MOE_GITDIR=""
    LAND_KIND=checkpoint; LAND_OUTCOME=failed; LAND_SHA=""; LAND_TREE=""; LAND_CODE=""; LAND_MESSAGE=""
    LAND_BRANCH="$branch"; LAND_PUSHED=""; LAND_RECORDED=""; LAND_N_PATHS=0; LAND_N_INFERRED=0
    LAND_RESCUE_REF=""; LAND_RESCUE_SHA=""; LAND_TOOL_FILE_EFFECTIVE=""; FROZEN_TREE=""; FROZEN_BASE=""; RECEIPT_LANDED=""
    work="$(create_secure_temp)/wt-landing-$$"
    rm -rf "$work" 2>/dev/null || true
    mkdir -p "$work/attr" || return 1
    ATTR_DIR="$work/attr"; LAND_STAGED_FILE="$work/staged.z"; LAND_DROPPED_FILE="$work/dropped.z"
    : > "$LAND_STAGED_FILE"; : > "$LAND_DROPPED_FILE"
    commit_scope postflight "$LAND_TASK_ID" "$work/scope.json"
    if ! landing_owner_guard "$LAND_TASK_ID" "$work/scope.json"; then
        landing_refuse_owner "$kind"
        return 0
    fi
    if [ "$kind" = completion ] && ! wt_merge_check "$w"; then
        rc=1
    elif [ -z "$MOE_GITDIR" ] || ! git_dirty_snapshot "$work/S.tsv"; then
        LAND_CODE=MOE_COMMIT_FAILED_ATTRIBUTION; rc=1
        echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: git status failed in $w; nothing committed for task $LAND_TASK_ID, its bytes stay in the worktree."
    elif ! resolve_attribution worktree "$LAND_TASK_ID" "$work/S.tsv" "" "" "" "$work/scope.json" "$ATTR_DIR" "" \
        || ! attr_summary_load "$ATTR_DIR"; then
        LAND_CODE=MOE_COMMIT_FAILED_ATTRIBUTION; rc=1
        echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: attribution failed for task $LAND_TASK_ID ($(tail -n1 "$ATTR_DIR/attr.err" 2>/dev/null)); its bytes stay in the worktree."
    elif [ "${LAND_RECOVERED:-false}" = true ] && [ "${ATTR_N_CANDIDATES:-0}" -eq 0 ]; then
        LAND_OUTCOME=nothing
        return 0
    else
        attr_print_skips "$ATTR_DIR"
        [ "${ATTR_N_EXCLUDED:-0}" -eq 0 ] || echo -e "${BLUE}[attribution]${NC} $ATTR_N_EXCLUDED excluded path(s) untouched (MOE_ATTR_EXCLUDED: .moe/, tool config, worktrees)"
        LAND_OUTCOME=nothing
        # A pending merge commits even with no candidate: its resolution may equal T.
        if [ "${ATTR_N_CANDIDATES:-0}" -eq 0 ] && [ -z "$LAND_MERGE_HEAD" ]; then :
        elif ! git -C "$w" rev-parse -q --verify "refs/heads/$branch" >/dev/null 2>&1; then
            # No tip T to build on: never an orphan commit from an empty tree.
            LAND_OUTCOME=failed; LAND_CODE=MOE_COMMIT_FAILED_REF_CONTENTION; rc=1
            echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: refs/heads/$branch does not resolve; nothing committed for task $LAND_TASK_ID, its bytes stay in $w."
        elif land_plumbing "$work/msg.txt"; then
            rc=0
            # Only now, the CAS done, is the merge concluded; a failure leaves MERGE_HEAD for the next resume.
            if [ -n "$LAND_MERGE_HEAD" ] && [ "$LAND_OUTCOME" = committed ] && ! git -C "$w" merge --quit >/dev/null 2>&1; then
                echo -e "${YELLOW}[WARN]${NC} git merge --quit failed in $w; MERGE_HEAD stays and the next session resumes it."
            fi
        else rc=$?; fi
        [ "$rc" -ne 2 ] || rc=0
    fi
    [ "$LAND_OUTCOME" != nothing ] || LAND_CODE=MOE_COMMIT_NOTHING_TO_COMMIT
    [ "${LAND_RECOVERED:-false}" = true ] || MOE_LANDING_DONE=true
    if [ "$kind" = completion ]; then
        [ "$LAND_OUTCOME" != committed ] || echo -e "${GREEN}[OK]${NC} task $LAND_TASK_ID: $LAND_N_PATHS path(s) committed to $branch as $LAND_SHA"
    elif [ "$LAND_OUTCOME" = committed ]; then
        echo -e "${GREEN}[OK]${NC} Committed checkpoint for task $LAND_TASK_ID on $branch: $LAND_SHA ($LAND_N_PATHS paths)"
        LAND_PUSHED=false
        if [ "$CS_CHECKPOINT_PUSH" != true ]; then
            echo -e "${BLUE}[info]${NC} settings.checkpointPush=false -- checkpoint kept local on $branch."
        elif push_task_branch "$w" "$branch"; then
            LAND_PUSHED=true
        fi
        record_commit_rpc committed checkpoint "$LAND_SHA" "refs/heads/$branch" "" "" "$LAND_PUSHED" "$LAND_STAGED_FILE" "$LAND_DROPPED_FILE" || true
        LAND_RECORDED=true
    else
        [ "$LAND_OUTCOME" != nothing ] || echo -e "${BLUE}[info]${NC} $LAND_CODE: task $LAND_TASK_ID -- nothing to land from $w."
        record_commit_rpc "$LAND_OUTCOME" checkpoint "" "refs/heads/$branch" "${LAND_CODE:-MOE_COMMIT_FAILED}" "${LAND_MESSAGE:-}" "" "" "$LAND_DROPPED_FILE" || true
    fi
    LAND_SUMMARY_SHA="${LAND_SHA:-${LAND_RESCUE_SHA:-none}}"; LAND_SUMMARY_KIND=checkpoint; LAND_SUMMARY_PATHS="$LAND_N_PATHS"
    LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_HELD=""; LAND_SUMMARY_OUTCOME="$LAND_OUTCOME"; LAND_SUMMARY_CODE="${LAND_CODE:-}"
    return "$rc"
}

# ---- VM candidate (CQ-M07m2) --------------------------------------------------
# land_vm_candidate COMMIT BASE_TREE TREE -- a verified-local VM job's admitted
# TREE (CQ-M07j: the job ran on COMMIT, whose tree is BASE_TREE) becomes ONE
# checkpoint commit on moe/task/<id> in this claim's worktree W, through the
# wrapper's commit plumbing: commit-tree (no hooks), W's two-tree read-tree, then
# the CAS update-ref of the branch from COMMIT. Refusals write nothing (rc 1):
# NOT_WORKTREE, HEAD_MOVED, BASE_MISMATCH, DIRTY (W or a pending merge),
# TREE_INVALID, in that order. TREE == BASE_TREE is EMPTY (rc 0, nothing). A
# failed W update or a lost CAS parks the commit on a rescue ref (rc 2) and
# leaves W at COMMIT; an interrupt before the CAS leaves the bytes as dirt in W,
# which the next pre-flight's recovery checkpoint lands. The control checkout,
# the target branch and every remote stay untouched. Callers (CQ-M07m3) set
# LAND_TASK_ID/TITLE/STATUS/CLI_EXIT. Twin: CQ-M07n2.
# vm_candidate_stop OUTCOME CODE DETAIL [SHA REASON] -- rc 1, nothing written;
# with SHA, that commit is parked on a rescue ref and rc 2.
vm_candidate_stop() {
    LAND_OUTCOME="$1"; LAND_CODE="MOE_VM_CANDIDATE_$2"; LAND_MESSAGE="$3"
    if [ -z "${4:-}" ]; then
        echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task ${LAND_TASK_ID:-?} -- $3; nothing written."
        return 1
    fi
    rescue_ref_from_commit "$4" "$5" || true
    echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $3; the admitted commit $4 is kept on ${LAND_RESCUE_REF:-no ref (the rescue ref failed)}."
    return 2
}
land_vm_candidate() {
    local c="$1" bt="$2" t="$3" w="${MOE_WT_PATH:-}" br="${MOE_WT_BRANCH:-}" cgd="" head="" ct="" dirt="" work new="" n=0 p hook
    local MOE_TOP="${MOE_WT_PATH:-}" MOE_GITDIR="" LAND_RECOVERED=false
    LAND_OUTCOME=failed; LAND_CODE=""; LAND_MESSAGE=""; LAND_SHA=""; LAND_RESCUE_REF=""; LAND_RESCUE_SHA=""
    if [ "${MOE_WT_MODE:-}" = worktree ] && [ -n "$w" ] && [ -n "${LAND_TASK_ID:-}" ] && [ "$br" = "moe/task/$LAND_TASK_ID" ]; then
        MOE_GITDIR=$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null) || MOE_GITDIR=""
        cgd=$(git -C "$w" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || cgd=""
    fi
    if [ -z "$MOE_GITDIR" ] || [ -z "$cgd" ] || [ "$MOE_GITDIR" = "$cgd" ]; then
        vm_candidate_stop refused NOT_WORKTREE "the claim is not in worktree mode, or ${w:-its worktree} is not the linked worktree of moe/task/${LAND_TASK_ID:-?}" || return $?
    fi
    head=$(git -C "$w" symbolic-ref -q HEAD 2>/dev/null) || head=""
    if ! [[ $c =~ ^[0-9a-f]{40}$ ]] || [ "$head" != "refs/heads/$br" ] || [ "$(git -C "$w" rev-parse -q --verify "refs/heads/$br^{commit}" 2>/dev/null)" != "$c" ]; then
        vm_candidate_stop refused HEAD_MOVED "$w's HEAD is not refs/heads/$br at the job's base commit" || return $?
    fi
    ct=$(git -C "$w" rev-parse -q --verify "$c^{tree}" 2>/dev/null) || ct=""
    [ -n "$ct" ] && [ "$bt" = "$ct" ] || { vm_candidate_stop refused BASE_MISMATCH "the job's base tree is not $c's tree ${ct:-(none)}" || return $?; }
    if ! dirt=$(git -C "$w" --no-optional-locks status --porcelain --untracked-files=all 2>/dev/null) || [ -n "$dirt" ] \
        || git -C "$w" rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
        vm_candidate_stop refused DIRTY "$w has uncommitted changes, untracked files or a pending merge" || return $?
    fi
    if ! [[ $t =~ ^[0-9a-f]{40}$ ]] || [ "$(git -C "$w" cat-file -t "$t" 2>/dev/null)" != tree ]; then
        vm_candidate_stop refused TREE_INVALID "the admitted tree is not a tree object in this repository" || return $?
    fi
    if [ "$t" = "$bt" ]; then
        LAND_OUTCOME=nothing; LAND_CODE=MOE_VM_CANDIDATE_EMPTY
        echo -e "${BLUE}[info]${NC} $LAND_CODE: task $LAND_TASK_ID -- the admitted tree equals $c's; nothing committed."
        return 0
    fi
    create_secure_temp >/dev/null || true
    work="${SECURE_TEMP_DIR:-}/vm-candidate-$$"; ATTR_DIR="$work"; LAND_TREE="$t"; LAND_TOOL_FILE_EFFECTIVE=""
    if [ -n "${SECURE_TEMP_DIR:-}" ] && rm -rf "$work" && mkdir -p "$work" && : > "$work/contested" \
        && git -C "$w" diff-tree -r -z --name-only --no-renames "$bt" "$t" > "$work/diff.z" 2>/dev/null; then
        while IFS= read -r -d '' p; do printf 'WORKTREE\t-\t%s\0' "$p"; n=$((n + 1)); done < "$work/diff.z" > "$work/staged.z" \
            && write_commit_message checkpoint "$work/msg.txt" "$n" 0 \
            && new=$(git -C "$w" commit-tree "$t" -p "$c" -F "$work/msg.txt" 2>/dev/null) || new=""
    fi
    [ -n "$new" ] || { vm_candidate_stop failed COMMIT_FAILED "git commit-tree of the admitted tree on $c failed (identity? gpg?)" || return $?; }
    RESCUE_STAGED_FILE="$work/staged.z"
    git -C "$w" read-tree -m -u "$c" "$new" >/dev/null 2>&1 \
        || { vm_candidate_stop failed SYNC_FAILED "$w could not take the admitted commit; refs/heads/$br stays at $c" "$new" vm-sync-failed || return $?; }
    if [ "${RUNTIME_PROTECTED:-0}" != 1 ] && [ -n "${MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF:-}" ]; then
        hook="$MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF"; unset MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF   # test seam, once
        (cd "$w" && bash -c "$hook") >/dev/null 2>&1 || true
    fi
    if ! git -C "$w" update-ref -m "moe: vm candidate $LAND_TASK_ID" "refs/heads/$br" "$new" "$c" >/dev/null 2>&1; then
        git -C "$w" read-tree -m -u "$new" "$c" >/dev/null 2>&1 \
            || echo -e "${YELLOW}[WARN]${NC} $w could not be rolled back to $c; it holds the admitted bytes as uncommitted changes."
        vm_candidate_stop failed REF_CONTENTION "refs/heads/$br moved off $c before the CAS" "$new" vm-ref-contention || return $?
    fi
    LAND_KIND=checkpoint; LAND_BRANCH="$br"; LAND_SHA="$new"; LAND_N_PATHS="$n"; LAND_N_INFERRED=0; LAND_STAGED_FILE="$work/staged.z"
    LAND_DROPPED_FILE=""; LAND_PUSHED=false; LAND_OUTCOME=committed; LAND_CODE=""
    record_commit_rpc committed checkpoint "$new" "refs/heads/$br" "" "" false "$work/staged.z" || true
    LAND_RECORDED=true
    echo -e "${GREEN}[OK]${NC} MOE_VM_CANDIDATE_COMMITTED task=$LAND_TASK_ID sha=$new paths=$n branch=$br"
}

# ---- worktree completion (WT-08; design §2.2 L4-L12, §2.3, §2.7, §2.9) -------
# wt_target_checked_out TARGET -- 0 when refs/heads/TARGET is checked out in any
# worktree (the control checkout included), 1 when not, 2 when git cannot tell.
wt_target_checked_out() {
    local list
    list=$(set -o pipefail; git -C "$MOE_TOP" worktree list --porcelain -z 2>/dev/null | tr '\0' '\n') || return 2
    printf '%s\n' "$list" | grep -Fxq "branch refs/heads/$1"
}

# land_backoff -- sleep MOE_LAND_NET_BACKOFF_SEC between network tries: digits
# only and no floor (0 = no wait); anything else is 5.
land_backoff() { local v="${MOE_LAND_NET_BACKOFF_SEC-}"; case "$v" in ''|*[!0-9]*) v=5 ;; esac; [ "$v" = 0 ] || sleep "$v"; }

# land_fetch TARGET -- L4's fetch of origin's TARGET into refs/remotes/origin/TARGET
# (git from PATH, no '+': a refused non-fast-forward is a failed try), 3 tries
# the backoff apart. 1 when all fail, with git's last stderr line in LAND_FETCH_ERR.
land_fetch() {
    local try err
    for try in 1 2 3; do
        [ "$try" = 1 ] || land_backoff
        err=$(git -C "$MOE_TOP" fetch --no-write-fetch-head origin "refs/heads/$1:refs/remotes/origin/$1" 2>&1 >/dev/null) && return 0
        err="${err##*$'\n'}"; LAND_FETCH_ERR="${err:0:200}"
    done
    return 1
}

# sync_land_target TARGET -- L4 (design §2.2): this round's base LAND_B. Local
# mode: the local target. Remote mode (LAND_WT_PUB=remote): L, the local target,
# is read BEFORE the fetch, and B is refs/remotes/origin/TARGET, never the local
# target; an L that B lacks is MOE_LAND_TARGET_DIVERGED, else L mirrors to B.
# 1 with LAND_CODE/LAND_MESSAGE set and nothing moved. Twin: Sync-MoeLandTarget.
sync_land_target() {
    local l rc=0
    if [ "${LAND_WT_PUB:-local}" != remote ]; then
        LAND_B=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$1^{commit}" 2>/dev/null) && return 0
        LAND_MESSAGE="refs/heads/$1 does not resolve"; return 1
    fi
    l=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$1^{commit}" 2>/dev/null) || l=""
    land_fetch "$1" || { LAND_CODE=MOE_LAND_FETCH_FAILED; LAND_MESSAGE="git fetch origin $1 failed 3 times: $LAND_FETCH_ERR"; return 1; }
    LAND_B=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/remotes/origin/$1^{commit}" 2>/dev/null) || { LAND_MESSAGE="refs/remotes/origin/$1 does not resolve"; return 1; }
    [ -z "$l" ] || git -C "$MOE_TOP" merge-base --is-ancestor "$l" "$LAND_B" 2>/dev/null || rc=$?
    [ "$rc" -ne 1 ] || { LAND_CODE=MOE_LAND_TARGET_DIVERGED; LAND_MESSAGE="refs/heads/$1 holds commits origin's $1 lacks"; return 1; }
    [ "$rc" -eq 0 ] || { LAND_MESSAGE="git merge-base --is-ancestor exited $rc"; return 1; }
    mirror_land_target "$1" "$LAND_B"
}

# mirror_land_target TARGET NEW -- L10's rule (also L4's and the replay's): move
# refs/heads/TARGET to NEW only while it is absent or an ancestor of NEW and not
# checked out, re-read after a lost CAS (3 tries); one holding NEW needs nothing.
# Else MOE_LAND_MIRROR_SKIPPED, never a failure. Twin: Update-MoeLandTargetMirror.
mirror_land_target() {
    local old try rc
    for try in 1 2 3; do
        old=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$1^{commit}" 2>/dev/null) || old=""
        [ -z "$old" ] || ! git -C "$MOE_TOP" merge-base --is-ancestor "$2" "$old" 2>/dev/null || return 0
        [ -z "$old" ] || git -C "$MOE_TOP" merge-base --is-ancestor "$old" "$2" 2>/dev/null || break
        rc=0; wt_target_checked_out "$1" || rc=$?
        [ "$rc" -eq 1 ] || break
        git -C "$MOE_TOP" update-ref -m "moe: mirror origin/$1" "refs/heads/$1" "$2" "$old" >/dev/null 2>&1 && return 0
    done
    echo -e "${YELLOW}[WARN]${NC} MOE_LAND_MIRROR_SKIPPED: refs/heads/$1 stays at ${old:-nothing}: it does not fast-forward to $2, is checked out in a worktree, or kept moving."
    return 0
}

# reconcile_push TARGET B C -- §2.6: settle a push of C that got no definite answer;
# after the backoff L4's fetch decides, never a push's answer. 0 the tip holds C
# (published); 1 the tip is neither B nor holds C, which can then never apply; a
# tip still at B re-pushes the SAME C, 3 pushes in all; 2 unknown (a failed fetch,
# or still B), with LAND_PUSH_DETAIL. Twin: Resolve-MoePushOutcome.
reconcile_push() {
    local n tip rc
    for n in 1 2 3; do
        land_backoff
        land_fetch "$1" || { LAND_PUSH_DETAIL="git fetch failed: $LAND_FETCH_ERR"; return 2; }
        tip=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/remotes/origin/$1^{commit}" 2>/dev/null) || { LAND_PUSH_DETAIL="refs/remotes/origin/$1 does not resolve"; return 2; }
        rc=0; git -C "$MOE_TOP" merge-base --is-ancestor "$3" "$tip" 2>/dev/null || rc=$?
        [ "$rc" -ne 0 ] || return 0
        [ "$rc" -eq 1 ] || { LAND_PUSH_DETAIL="git merge-base --is-ancestor exited $rc"; return 2; }
        [ "$tip" = "$2" ] || return 1
        [ "$n" = 3 ] || git -C "$MOE_TOP" push --porcelain origin "$3:refs/heads/$1" >/dev/null 2>&1 || true
    done
    LAND_PUSH_DETAIL="origin's $1 is still at $2 after 3 pushes"
    return 2
}

# worktree_sync_branch W BRANCH C -- L11: T' = commit-tree C^{tree} -p T -p C, and
# W fast-forwards onto it with hooks off: never a reset, never over new dirt. A
# failure is MOE_WORKTREE_SYNC_FAILED only: the landing stands and the next
# pre-flight retries. Twin: Sync-MoeTaskBranch.
worktree_sync_branch() {
    local t tp hooks
    hooks="$(create_secure_temp)/wt-no-hooks"
    if mkdir -p "$hooks" && t=$(git -C "$1" rev-parse -q --verify "refs/heads/$2^{commit}" 2>/dev/null) \
        && tp=$(git -C "$1" commit-tree "$3^{tree}" -p "$t" -p "$3" -m "sync($LAND_TASK_ID): $2 takes the landed $3" 2>/dev/null) \
        && git -C "$1" -c core.hooksPath="$hooks" merge -q --ff-only "$tp" >/dev/null 2>&1; then
        return 0
    fi
    echo -e "${YELLOW}[WARN]${NC} MOE_WORKTREE_SYNC_FAILED: task $LAND_TASK_ID -- $2 did not take the landed $3; the landing stands and the next pre-flight retries."
    return 1
}

# wt_journal_write PATH B C -- L8, the strict worktree journal: identity, target,
# B, C, W, the task branch and the exact completion row it owes (no candidate,
# no delivery receipt). Under the strong profile (CQ-M07t) it also carries the
# frozen candidate and CQ-V07's intent fields, for the delivery receipt; any of
# them missing or malformed writes no journal. 1 on any write, rename or
# read-back failure, and then no journal describes C.
wt_journal_write() {
    local report strong=""
    [ -z "${LAND_TASK_ID:-}" ] || ! strong_landing_task "$LAND_TASK_ID" || strong=1
    report=$($PYTHON_CMD - "$2" "$3" "$LAND_TASK_ID" "$WORKER_ID" "${MOE_ATTEMPT_ID:-}" "${MOE_ATTEMPT_GENERATION:-}" \
        "${MOE_SID:-$WORKER_ID@unknown}" "refs/heads/$LAND_BRANCH" "$MOE_WT_PATH" "refs/heads/$MOE_WT_BRANCH" "$ROLE" \
        "${LAND_STATUS:-}" "${MOE_REL:-}" "$LAND_STAGED_FILE" "${LAND_WT_PUB:-local}" \
        "$strong" "${FROZEN_CANDIDATE_ID:-}" "${FROZEN_TREE:-}" "${PINNED_ATTEMPT_PLAN_REVISION:-}" <<'PY' 2>/dev/null
import json,re,sys
b,c,t,w,a,g,sid,target,wt,br,role,status,rel,staged,pm,strong,cand,tree,rev=sys.argv[1:]
if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',a) or not re.fullmatch(r'[1-9][0-9]{0,15}',g): sys.exit(1)
paths=[]
for r in open(staged,'rb').read().decode('utf-8','surrogateescape').split('\0'):
    p='\t'.join(r.split('\t')[2:])
    if p: paths.append(p[len(rel):] if rel and p.startswith(rel) else p)
row=dict(taskId=t,outcome='committed',kind='completion',sha=c,ref=target,role=role,sessionId=sid,workerId=w,
    paths=paths[:500],inferredPaths=[],unattributedPaths=[],**({} if pm=='remote' else {'pushed':False}))
if status: row['status']=status
d=dict(taskId=t,workerId=w,attemptId=a,generation=int(g),sessionId=sid,workspaceMode='worktree',publicationMode=pm,
    target=target,targetBefore=b,targetAfter=c,landedRevision=c,worktree=wt,taskBranch=br,ledger=row)
if strong:
    if not (re.fullmatch(r'[A-Za-z0-9_-]{1,128}',cand) and re.fullmatch(r'[0-9a-f]{40}',tree) and re.fullmatch(r'[1-9][0-9]{0,15}',rev)): sys.exit(1)
    d.update(candidateId=cand,treeSha=tree,baseRevision=b,planRevision=int(rev),profile='verified-local')
print(json.dumps(d))
PY
    ) && intent_journal_write "$1" "$report" || return 1
    [ "$(cat "$1" 2>/dev/null)" = "$report" ] && return 0
    rm -f "$1" 2>/dev/null
    return 1
}

# wt_journal_push_result JOURNAL RESULT -- the journal's pushResult, best-effort.
wt_journal_push_result() {
    receipt_journal_write "$1" "$($PYTHON_CMD -c 'import json,sys; d=json.load(open(sys.argv[1],encoding="utf-8")); d["pushResult"]=sys.argv[2]; print(json.dumps(d))' "$1" "$2" 2>/dev/null)"
}

# wt_journal_rebind JOURNAL -- task-eafb62c4: only the recovered path (§2.9: the
# target already holds the journaled C and T adds nothing) hands wt_land_published
# a journal of another attempt; a fresh round journals this one. Adopting that C
# rebinds the journal to this session's pinned attempt (attemptId, generation,
# workerId; every other field kept) before any receipt or finalize, so a deferred
# finalize (CQ-V08) is this attempt's and the next replay closes it. 0 once the
# journal names this attempt (no write when it already does); 1 when it cannot be
# rebound: no valid pinned identity, or the write failed, which removes its tmp
# file and leaves the journal as it was. Twin: Set-MoeJournalAttempt.
wt_journal_rebind() {
    local out
    out=$($PYTHON_CMD - "$1" "${MOE_ATTEMPT_ID:-}" "${MOE_ATTEMPT_GENERATION:-}" "$WORKER_ID" <<'PY' 2>/dev/null
import json,os,re,sys
f,a,g,w=sys.argv[1:]
if not (re.fullmatch(r'[A-Za-z0-9_-]{1,128}',a) and re.fullmatch(r'[1-9][0-9]{0,15}',g)): sys.exit(1)
with open(f,encoding='utf-8') as i: d=json.load(i)
if [d.get('attemptId'),d.get('generation'),d.get('workerId')]==[a,int(g),w]: sys.exit(0)
d.update(attemptId=a,generation=int(g),workerId=w); tmp=f+'.tmp.'+str(os.getpid())
try:
    with open(tmp,'w',encoding='utf-8',newline='') as o: o.write(json.dumps(d)); o.flush(); os.fsync(o.fileno())
    os.replace(tmp,f)
except Exception:
    try: os.unlink(tmp)
    except OSError: pass
    sys.exit(1)
print('rebound')
PY
    ) || return 1
    [ "$out" != rebound ] || echo -e "${BLUE}[receipt]${NC} receipt journal $1 now names attempt $MOE_ATTEMPT_ID (generation $MOE_ATTEMPT_GENERATION), which adopted its landing."
}

# wt_journal_unverified JOURNAL -- 0 when the journal's pushResult says a [remote
# rejected] push no re-check could verify (wt_publish); 1 otherwise or unreadable.
wt_journal_unverified() {
    $PYTHON_CMD -c 'import json,sys; sys.exit(0 if str(json.load(open(sys.argv[1],encoding="utf-8")).get("pushResult")).startswith("push remote-rejected-unverified: ") else 1)' "$1" 2>/dev/null
}

# wt_remote_holds TARGET C -- the ONE proof of a [remote rejected] push (a remote can
# refuse after it applied the update), by a fresh fetch (land_fetch, its 3 tries): 0
# origin's TARGET holds C; 1 the fetch worked and origin lacks C; 2 unverifiable (a
# failed fetch, or merge-base could not answer), with LAND_RECHECK_DETAIL. It never
# pushes. Twin: Test-MoeRemoteHolds.
wt_remote_holds() {
    local rc=0
    land_fetch "$1" || { LAND_RECHECK_DETAIL="git fetch failed: $LAND_FETCH_ERR"; return 2; }
    git -C "$MOE_TOP" merge-base --is-ancestor "$2" "refs/remotes/origin/$1^{commit}" >/dev/null 2>&1 || rc=$?
    [ "$rc" -gt 1 ] || return "$rc"
    LAND_RECHECK_DETAIL="git merge-base --is-ancestor exited $rc"; return 2
}

# wt_push_target TARGET B C -- L9 (design §2.2): ONE non-forced push of C, never via
# push_branch (so no MOE_PUSH_REBASE), read from the porcelain line for the target
# whatever git's exit code; no definite answer goes to reconcile_push. 0 published,
# or [remote rejected] while wt_remote_holds proves origin's TARGET holds C
# (MOE_PUSH_REMOTE_REJECTED_APPLIED); 1 [rejected]; 2 [remote rejected] with no such
# proof (C absent, or, with LAND_PUSH_UNVERIFIED=true and the reason appended to
# LAND_PUSH_DETAIL, a re-check that could not read origin); 3 reconciled as never
# applying; 4 unknown (§2.6). 2 and 4 set LAND_PUSH_DETAIL. It moves no local ref (the
# re-check only fetches). Twin: Send-MoeLandPush.
wt_push_target() {
    local out flag dst sum rc=5 hold=0 ref="refs/heads/$1"
    LAND_PUSH_UNVERIFIED=""
    out=$(git -C "$MOE_TOP" push --porcelain origin "$3:$ref" 2>/dev/null) || true
    while IFS=$'\t' read -r flag dst sum; do
        [ "${dst##*:}" = "$ref" ] || continue
        case "$flag$sum" in ' '*|'*'*|'='*) rc=0 ;; '![rejected]'*) rc=1 ;; '![remote rejected]'*) rc=2; LAND_PUSH_DETAIL="origin refused $3: $sum" ;; esac
        break
    done <<< "$out"
    [ "$rc" != 2 ] || wt_remote_holds "$1" "$3" || hold=$?
    if [ "$rc" = 2 ] && [ "$hold" = 0 ]; then
        rc=0; echo -e "${YELLOW}[WARN]${NC} MOE_PUSH_REMOTE_REJECTED_APPLIED: origin answered [remote rejected] for $3, but origin's $1 holds it; the push counts as published."
    elif [ "$hold" = 2 ]; then
        LAND_PUSH_UNVERIFIED=true; LAND_PUSH_DETAIL="$LAND_PUSH_DETAIL; the re-check could not read origin's $1 ($LAND_RECHECK_DETAIL)"
    fi
    [ "$rc" = 5 ] || return "$rc"
    rc=0; reconcile_push "$1" "$2" "$3" || rc=$?
    [ "$rc" = 0 ] || return $((rc + 2))
}
# wt_publish JOURNAL B C -- L9 through wt_push_target. 0 published (the journal says
# 'pushed …', L10 mirrored C; a [remote rejected] origin proved to hold C included);
# 1 the round ends; 2 final: [remote rejected] with no proof origin holds C
# (MOE_PUSH_FAILED: the journal dropped once origin is shown lacking C, else kept as
# 'push remote-rejected-unverified: …' for the task's next landing or a replay to
# prove by a fetch, never a re-push), or unknown (§2.6): the journal kept as 'push
# unknown: …', C on a push-unknown rescue ref, and no row or finalize.
wt_publish() {
    local rc=0
    wt_push_target "$LAND_BRANCH" "$2" "$3" || rc=$?
    if [ "$rc" = 3 ]; then
        rc=1; echo -e "${YELLOW}[WARN]${NC} MOE_PUSH_FAILED: task $LAND_TASK_ID -- origin's $LAND_BRANCH moved past $2 without $3, which can never apply."
    elif [ "$rc" = 4 ]; then
        rc=2; echo -e "${YELLOW}[WARN]${NC} MOE_PUSH_OUTCOME_UNKNOWN: task $LAND_TASK_ID -- the push of $3 to origin's $LAND_BRANCH is unsettled ($LAND_PUSH_DETAIL); no ref moves, and the attempt stays finalizing until a pre-flight replay settles it."
        wt_journal_push_result "$1" "push unknown: $LAND_PUSH_DETAIL"; rescue_ref_from_commit "$3" push-unknown || true
        MOE_FINALIZE_DONE=true; MOE_FINALIZE_RC=0; LAND_CODE=MOE_PUSH_OUTCOME_UNKNOWN; LAND_MESSAGE="$LAND_PUSH_DETAIL"
    elif [ "$rc" = 2 ]; then
        [ "$LAND_PUSH_UNVERIFIED" != true ] || wt_journal_push_result "$1" "push remote-rejected-unverified: $LAND_PUSH_DETAIL"
        wt_journal_unverified "$1" || rm -f "$1"   # unmarked (C absent, or the best-effort mark failed): dropped, never left for a replay to re-push
        LAND_CODE=MOE_PUSH_FAILED; LAND_MESSAGE="$LAND_PUSH_DETAIL"
    fi
    [ "$rc" = 0 ] || return "$rc"
    wt_journal_push_result "$1" "pushed $3 to origin/$LAND_BRANCH"
    mirror_land_target "$LAND_BRANCH" "$3"
    LAND_PUSHED=true
}

# INT/TERM wait from the CAS through the ledger row and finalize_attempt, then
# act; a hard kill there is the journal replay's.
wt_defer_signals() { MOE_WT_SIGNALED=""; trap 'MOE_WT_SIGNALED=1' INT TERM; }
wt_release_signals() {
    trap 'echo ""; echo "Agent stopped."; exit 0' INT TERM
    [ -z "${MOE_WT_SIGNALED:-}" ] || { echo ""; echo "Agent stopped."; exit 0; }
}

# wt_strong_intent M B -- CQ-V07's intent rule for one worktree completion round
# (CQ-M07m2). Under the strong profile (verified-local) the target moves only for
# the frozen candidate of exactly M on B, with the attempt and plan revision
# pinned; anything else is refused before L7 (no commit, journal, ref or rescue
# ref). A no-op for legacy, observe and a task-less landing. Twin: CQ-M07n2.
wt_strong_intent() {
    [ -n "${LAND_TASK_ID:-}" ] && strong_landing_task "$LAND_TASK_ID" || return 0
    if [ -n "${FROZEN_CANDIDATE_ID:-}" ] && [ -n "$1" ] && [ "${FROZEN_TREE:-}" = "$1" ] && [ -n "$2" ] && [ "${FROZEN_BASE:-}" = "$2" ] \
        && [ -n "${MOE_ATTEMPT_ID:-}" ] && [ -n "${PINNED_ATTEMPT_PLAN_REVISION:-}" ]; then
        return 0
    fi
    LAND_OUTCOME=refused; LAND_CODE=MOE_COMMIT_REFUSED_INTENT_INCOMPLETE
    LAND_MESSAGE="the strong profile lands only the frozen candidate of the merged tree $1 on $2, with a pinned attempt and plan revision"
    return 1
}

# wt_land_rounds JOURNAL WORK -- L4-L9 onto refs/heads/$LAND_BRANCH from the task
# tip LAND_WT_T, at most three rounds, two with a qualityGate (§2.3): B read fresh
# each round, merge-tree, the .moe guard, the gate on exactly M with parent B (L6),
# the strong intent rule, C, the strict journal, the S1 test hook, ONE CAS.
# 0 with LAND_OUTCOME committed (this C, or a journaled C the target holds while
# T adds nothing, §2.9; signals stay deferred) or nothing; 1 with LAND_CODE and
# LAND_MESSAGE set and no ref moved by this session. A journal kept as 'push
# remote-rejected-unverified' is proven by a fetch of origin instead (wt_remote_holds):
# held is that journaled C, absent drops the journal, unverifiable refuses.
wt_land_rounds() {
    local journal="$1" work="$2" ref="refs/heads/$LAND_BRANCH" round rounds=3 b bt m c rc tip hook names p jf jt ja jb jw jc=""
    [ -z "${QUALITY_GATE:-}" ] || rounds=2
    if [ -e "$journal" ]; then
        jf=$(receipt_journal_fields "$journal") || { LAND_MESSAGE="receipt journal $journal is malformed; kept"; return 1; }
        IFS=$'\x1f' read -r p jt ja p p p jb p p p jw <<< "$jf" || true
        if [ "$jw" = remote ] && wt_journal_unverified "$journal"; then
            # A [remote rejected] push no re-check could verify (L9): a fetch proves it, never a re-push.
            # Held: C is this landing's (§2.9); absent: this fresh round supersedes it.
            rc=0; wt_remote_holds "${jt#refs/heads/}" "$ja" || rc=$?
            if [ "$rc" = 0 ]; then jc="$ja"; wt_journal_push_result "$journal" "pushed $ja to origin/${jt#refs/heads/}"
            elif [ "$rc" = 1 ]; then rm -f "$journal"
            else LAND_OUTCOME=refused; LAND_CODE=MOE_COMMIT_REFUSED_UNRECONCILED_INTENT
                LAND_MESSAGE="receipt journal $journal holds a [remote rejected] push of $ja that no re-check could verify ($LAND_RECHECK_DETAIL)"; return 1
            fi
        else
            if [ -z "$jw" ] || ! jc=$(receipt_landed_as "$jt" "$ja" "$jb") || { [ -n "$jc" ] && [ "$jc" != "$ja" ]; }; then
                LAND_MESSAGE="receipt journal $journal kept: its landing cannot be confirmed"; return 1
            fi
            [ -n "$jc" ] || [ "$jw" != remote ] || { LAND_OUTCOME=refused; LAND_CODE=MOE_COMMIT_REFUSED_UNRECONCILED_INTENT   # a replay settles it (§2.6)
                LAND_MESSAGE="receipt journal $journal holds an unsettled push of $ja"; return 1; }
            [ -n "$jc" ] || rm -f "$journal"   # its C never reached the target: this fresh round supersedes it
        fi
    fi
    for ((round = 1; round <= rounds; round++)); do
        LAND_OUTCOME=failed; LAND_CODE=MOE_COMMIT_FAILED; LAND_MESSAGE=""; names=""; m=""
        sync_land_target "$LAND_BRANCH" || return 1
        b="$LAND_B"; bt=$(git -C "$MOE_TOP" rev-parse -q --verify "$b^{tree}" 2>/dev/null) || { LAND_MESSAGE="$ref does not resolve"; return 1; }
        rc=0; git -C "$MOE_TOP" merge-tree --write-tree -z --name-only "$b" "$LAND_WT_T" > "$work/merge.z" 2> "$work/merge.err" || rc=$?
        # The conflicted names (none on a clean merge) also go, NUL-terminated, to the unlanded route's list.
        { IFS= read -r -d '' m; while IFS= read -r -d '' p && [ -n "$p" ]; do names="$names $p"; printf '%s\0' "$p"; done >> "$MOE_UNLANDED_PATHS"; } < "$work/merge.z" 2>/dev/null || true
        if [ "$rc" -eq 1 ] && [[ $m =~ ^[0-9a-f]{40}$ ]]; then
            LAND_CODE=MOE_COMMIT_FAILED_CONFLICT; LAND_MESSAGE="merging $LAND_WT_T into $ref conflicts in:$names"; return 1
        elif [ "$rc" -ne 0 ] || ! [[ $m =~ ^[0-9a-f]{40}$ ]] || [ "$(git -C "$MOE_TOP" cat-file -t "$m" 2>/dev/null)" != tree ]; then
            LAND_MESSAGE="git merge-tree exited $rc"; return 1
        fi
        rc=0; git -C "$MOE_TOP" diff-tree --quiet "$bt" "$m" -- .moe || rc=$?
        if [ "$rc" -eq 1 ]; then LAND_CODE=MOE_WORKTREE_BOARD_PATH; LAND_MESSAGE="the merged tree changes .moe/ on $ref"; return 1; fi
        [ "$rc" -eq 0 ] || { LAND_MESSAGE="git diff-tree exited $rc"; return 1; }
        if [ "$m" = "$bt" ]; then
            LAND_OUTCOME=nothing; LAND_CODE=MOE_COMMIT_NOTHING_TO_COMMIT
            [ -n "$jc" ] || return 0
            wt_defer_signals; LAND_SHA="$jc"; LAND_OUTCOME=committed; LAND_CODE=""; LAND_WT_RECOVERED=true; return 0
        elif [ -n "$jc" ]; then
            LAND_OUTCOME=refused; LAND_CODE=MOE_COMMIT_REFUSED_UNRECONCILED_INTENT
            LAND_MESSAGE="receipt journal $journal still owes the completion row of $jc"; return 1
        fi
        if [ -n "${QUALITY_GATE:-}" ] && [ -n "${LAND_TASK_ID:-}" ] && strong_landing_task "$LAND_TASK_ID"; then
            # CQ-M07r: under the strong profile the owed checks run in check VMs on the frozen candidate, never on this host.
            CHECK_DISPATCH_CODE=""
            if ! { freeze_candidate "$b" "$m" && run_check_dispatch; }; then
                LAND_CODE=MOE_COMMIT_FAILED_GATE; LAND_MESSAGE="the merged tree $m on $b was not frozen, recorded and passed by the check VMs (${CHECK_DISPATCH_CODE:-no dispatch})"; return 1
            fi
        elif [ -n "${QUALITY_GATE:-}" ] && ! { freeze_candidate "$b" "$m" && run_frozen_gate worktree; }; then
            LAND_CODE=MOE_COMMIT_FAILED_GATE; LAND_MESSAGE="the merged tree $m on $b was not frozen, recorded and passed by the qualityGate"; return 1
        fi
        wt_strong_intent "$m" "$b" || return 1
        LAND_N_PATHS=0
        git -C "$MOE_TOP" diff-tree -r -z --name-only --no-renames "$bt" "$m" > "$work/diff.z" 2>/dev/null || { LAND_MESSAGE="git diff-tree failed"; return 1; }
        while IFS= read -r -d '' p; do printf 'WORKTREE\t-\t%s\0' "$p"; LAND_N_PATHS=$((LAND_N_PATHS + 1)); done < "$work/diff.z" > "$LAND_STAGED_FILE"
        write_commit_message completion "$work/msg.txt" "$LAND_N_PATHS" 0
        c=""
        if [ "$CS_COMMIT_HOOKS" != true ]; then
            c=$(git -C "$MOE_TOP" commit-tree "$m" -p "$b" -F "$work/msg.txt" 2> "$work/commit.err") || c=""
        elif moe_commit_with_hooks "$b" "$m" "" "$work/msg.txt" "$work/commit.err" worktree; then
            c="$HOOK_COMMIT_SHA"
        fi
        [ -n "$c" ] || { LAND_MESSAGE="the completion commit was refused: $(tail -n 2 "$work/commit.err" 2>/dev/null | tr '\n' ' ')"; return 1; }
        wt_journal_write "$journal" "$b" "$c" || { LAND_MESSAGE="the receipt journal $journal could not be written"; return 1; }
        if [ -n "${MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF:-}" ]; then
            hook="$MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF"
            unset MOE_POSTFLIGHT_TEST_HOOK_PRE_UPDATE_REF
            (cd "$MOE_TOP" && bash -c "$hook") >/dev/null 2>&1 || true
        fi
        wt_defer_signals
        rc=0; wt_target_checked_out "$LAND_BRANCH" || rc=$?
        if [ "$rc" -ne 1 ]; then
            rm -f "$journal"; wt_release_signals
            [ "$rc" -ne 0 ] || LAND_CODE=MOE_LAND_TARGET_CHECKED_OUT
            LAND_MESSAGE="$ref is checked out in a worktree, or git worktree list failed"; return 1
        fi
        if [ "${LAND_WT_PUB:-local}" = remote ]; then rc=0; wt_publish "$journal" "$b" "$c" || rc=$?
        elif git -C "$MOE_TOP" update-ref -m "moe: land $LAND_TASK_ID" "$ref" "$c" "$b" >/dev/null 2>&1; then rc=0
        elif ! tip=$(git -C "$MOE_TOP" rev-parse -q --verify "$ref^{commit}" 2>/dev/null); then rc=2
        else rc=0; git -C "$MOE_TOP" merge-base --is-ancestor "$c" "$tip" 2>/dev/null || rc=$?
        fi
        if [ "$rc" -eq 0 ]; then LAND_SHA="$c"; LAND_OUTCOME=committed; LAND_CODE=""; return 0; fi
        wt_release_signals
        [ "$rc" -eq 1 ] || { LAND_MESSAGE="${LAND_MESSAGE:-$ref could not be read after a lost CAS; receipt journal $journal kept}"; return 1; }
        rm -f "$journal"
        echo -e "${YELLOW}[branch]${NC} $ref moved while landing task $LAND_TASK_ID (round $round/$rounds); rebuilding on the new tip."
    done
    LAND_CODE=MOE_COMMIT_FAILED_REF_CONTENTION; LAND_MESSAGE="$ref moved under all $rounds rounds"
    return 1
}

# ---- migration landing (WT-10M; design §7.3) ----------------------------------
# run_migration_landing -- --land-branch: MIGRATION_BRANCH lands on main as ONE gated
# merge commit C, tree M = merge-tree(B, tip) and parents exactly [B, tip]: L4-L7, L9
# and L10 of §2.2, at most 2 rounds. It owns no task, so it takes no land lease and
# sends no RPC; no journal, rescue ref or ledger row, and the branch never moves.
# Exit 0 landed or nothing to land, 1 refused or failed (nothing published), 2 bad
# arguments. Twin: Invoke-MoeMigrationLanding.
migration_fail() { # $1 why, $2 exit code (default 1); LAND_CODE names the outcome
    echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: migration of $MIGRATION_BRANCH onto main -- $1"
    exit "${2:-1}"
}
migration_target_free() {
    local rc=0; wt_target_checked_out main || rc=$?
    [ "$rc" -ne 0 ] || LAND_CODE=MOE_LAND_TARGET_CHECKED_OUT
    [ "$rc" -eq 1 ] || migration_fail "refs/heads/main is checked out in a worktree, or git worktree list failed"
}
run_migration_landing() {
    local br="$MIGRATION_BRANCH" tip b bt m c rc round p names z="$SECURE_TEMP_DIR/migration-merge.z"
    LAND_CODE=MOE_MIGRATION_BAD_ARGS
    [ "$br" != main ] && git -C "$PROJECT" check-ref-format --branch "$br" >/dev/null 2>&1 \
        && tip=$(git -C "$PROJECT" rev-parse -q --verify "refs/heads/$br^{commit}" 2>/dev/null) \
        || migration_fail "'$br' is not a local branch other than main" 2
    read_commit_settings; QUALITY_GATE="$CS_QUALITY_GATE"; LAND_CODE=MOE_MIGRATION_NO_GATE
    [ -n "$QUALITY_GATE" ] && [ "${MOE_DISABLE_QUALITY_GATE:-0}" != 1 ] \
        || migration_fail "settings.qualityGate is blank or MOE_DISABLE_QUALITY_GATE=1, and a migration always runs the gate"
    LAND_CODE=MOE_COMMIT_FAILED
    git_top || migration_fail "$PROJECT is not a SHA-1 git repository"
    migration_target_free
    if no_git_remote; then LAND_WT_PUB=local; else LAND_WT_PUB=remote; fi
    for round in 1 2; do
        LAND_CODE=MOE_COMMIT_FAILED; LAND_MESSAGE=""
        sync_land_target main || migration_fail "$LAND_MESSAGE"
        b="$LAND_B"; bt=$(git -C "$MOE_TOP" rev-parse -q --verify "$b^{tree}" 2>/dev/null) || migration_fail "$b has no tree"
        rc=0; git -C "$MOE_TOP" merge-tree --write-tree -z --name-only "$b" "$tip" > "$z" 2>/dev/null || rc=$?
        names=""; { IFS= read -r -d '' m; while IFS= read -r -d '' p && [ -n "$p" ]; do names="$names $p"; done; } < "$z" 2>/dev/null || true
        if [ "$rc" -eq 1 ] && [[ $m =~ ^[0-9a-f]{40}$ ]]; then
            LAND_CODE=MOE_COMMIT_FAILED_CONFLICT; migration_fail "merging $tip into main conflicts in:$names"
        elif [ "$rc" -ne 0 ] || ! [[ $m =~ ^[0-9a-f]{40}$ ]] || [ "$(git -C "$MOE_TOP" cat-file -t "$m" 2>/dev/null)" != tree ]; then
            migration_fail "git merge-tree exited $rc"
        fi
        if [ "$m" = "$bt" ]; then
            echo -e "${BLUE}[info]${NC} MOE_COMMIT_NOTHING_TO_COMMIT: main ($b) already holds $br ($tip); nothing to land."; exit 0
        fi
        LAND_CODE=MOE_COMMIT_FAILED_GATE
        freeze_candidate "$b" "$m" noevidence && run_frozen_gate worktree noevidence || migration_fail "the merged tree $m on $b did not pass the qualityGate"
        LAND_CODE=MOE_COMMIT_FAILED
        c=$(git -C "$MOE_TOP" commit-tree "$m" -p "$b" -p "$tip" -m "chore(migration): land $br on main" 2>/dev/null) || migration_fail "git commit-tree failed"
        migration_target_free
        if [ "$LAND_WT_PUB" = remote ]; then rc=0; wt_push_target main "$b" "$c" || rc=$?
        elif git -C "$MOE_TOP" update-ref -m "moe: migrate $br" refs/heads/main "$c" "$b" >/dev/null 2>&1; then rc=0
        elif ! p=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/main^{commit}" 2>/dev/null); then rc=5
        else rc=0; git -C "$MOE_TOP" merge-base --is-ancestor "$c" "$p" 2>/dev/null || rc=$?; [ "$rc" -le 1 ] || rc=5
        fi
        case "$rc" in
            0) [ "$LAND_WT_PUB" = local ] || mirror_land_target main "$c"
               echo -e "${GREEN}[OK]${NC} MOE_MIGRATION_LANDED branch=$br target=main base=$b commit=$c"; exit 0 ;;
            2) LAND_CODE=MOE_PUSH_FAILED; migration_fail "$LAND_PUSH_DETAIL" ;;
            4) LAND_CODE=MOE_PUSH_OUTCOME_UNKNOWN; migration_fail "the push of $c is unsettled ($LAND_PUSH_DETAIL); no local ref moved, and a rerun settles it" ;;
            5) migration_fail "refs/heads/main could not be read after a lost CAS" ;;
        esac
        echo -e "${YELLOW}[branch]${NC} main moved while migrating $br (round $round/2); rebuilding on the new tip."
    done
    LAND_CODE=MOE_COMMIT_FAILED_REF_CONTENTION; migration_fail "main moved under both rounds"
}
# Every helper above is defined, and the loop below is never entered.
if [ "$MIGRATION" = true ]; then run_migration_landing; exit 1; fi

# wt_land_published W BRANCH JOURNAL -- L11-L12 once C is on the target (signals
# deferred): sync BRANCH (best-effort), send the journal's exact completion row
# and finalize_attempt landed; the journal goes once both answered. A strong
# journal (its own profile verified-local, CQ-M07t) also sends its delivery
# receipt between the two, and sets RECEIPT_STRONG so finalize_postflight treats
# it as a strong landing whatever this session's pin (task-edf2162b). A journal of
# another attempt (only the recovered path, §2.9, hands one over) is first rebound
# to this session's attempt (task-eafb62c4).
wt_land_published() {
    local ok=true
    MOE_WT_COMPLETION=false
    echo -e "${GREEN}[OK]${NC} Landed task $LAND_TASK_ID on $LAND_BRANCH: $LAND_SHA ($LAND_N_PATHS paths)"
    git -C "$1" merge-base --is-ancestor "$LAND_SHA" "refs/heads/$2" 2>/dev/null || worktree_sync_branch "$1" "$2" "$LAND_SHA" || true
    if receipt_ledger_send "$3" "$LAND_SHA"; then LAND_RECORDED=true; else ok=false; fi
    if $PYTHON_CMD -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1],encoding="utf-8")).get("profile")=="verified-local" else 1)' "$3" 2>/dev/null; then
        # The receipt follows the row, as in the replay, so a lost row sends none. finalize_postflight
        # defers while the receipt is unacknowledged (CQ-V08) and drops the journal only once the
        # attempt is closed (CQ-V08b); otherwise the next pre-flight replays it.
        RECEIPT_JOURNAL="$3"; RECEIPT_ACKED=""; RECEIPT_STRONG=true
        # A journal of another attempt (the recovered path) is this attempt's once rebound (task-eafb62c4); one that
        # cannot be rebound defers nothing, so this attempt finalizes and the next pre-flight replays the journal.
        wt_journal_rebind "$3" || { RECEIPT_JOURNAL=""; echo -e "${YELLOW}[WARN]${NC} receipt journal $3 names another attempt and could not be rebound to attempt ${MOE_ATTEMPT_ID:-<none>}; the finalize does not wait on its delivery receipt, and the next pre-flight replays it."; }
        [ "$ok" != true ] || receipt_send "$(cat "$3")" "$3" || true
        finalize_postflight || true
        [ ! -e "$3" ] || echo -e "${YELLOW}[WARN]${NC} receipt journal $3 kept: its completion row, delivery receipt or closed attempt is not recorded yet; the next pre-flight replays it."
        wt_release_signals
        return
    fi
    finalize_postflight || ok=false
    if [ "$ok" = true ]; then
        rm -f "$3"
    else
        echo -e "${YELLOW}[WARN]${NC} receipt journal $3 kept: the completion row or finalize_attempt got no answer; the next pre-flight replays it."
    fi
    wt_release_signals
}

# The land lease (WT-10, design §2.2 L3 and L14): with a qualityGate set, a worktree
# completion holds git-land-<target> from before its first gate until after its
# landing, so two gated landings never gate the same B. ONE deadline
# (MOE_LAND_LEASE_WAIT_SEC, default 1800) bounds the acquire and every wait, each
# RPC carrying it as the proxy's MOE_PROXY_ONESHOT_DEADLINE_MS for that call only;
# only a literal granted:true on this task's lease admits.
# Twins: Get-MoeLandLeaseId, Get-MoeLandLeaseBudget, Acquire-MoeLandLease, Release-MoeLandLease.
LAND_LEASE_RID=""; LAND_LEASE_TASK=""; LAND_LEASE_AT=""
land_now_ms() { $PYTHON_CMD -c 'import time; print(int(time.time() * 1000))'; }
# git-land-TARGET, every character outside [A-Za-z0-9._-] made '-', cut to 64.
land_lease_id() {
    $PYTHON_CMD -c 'import re,sys; sys.stdout.write(re.sub(r"[^A-Za-z0-9._-]", "-", "git-land-" + sys.argv[1])[:64])' "$1"
}
# MOE_LAND_LEASE_WAIT_SEC in ms: digits with at most 3 decimals, more than 0, at most 86400 s.
land_lease_budget() {
    local f
    [[ $1 =~ ^([0-9]{1,5})(\.([0-9]{1,3}))?$ ]] || return 1
    f="${BASH_REMATCH[3]}000"; f=$((10#${BASH_REMATCH[1]} * 1000 + 10#${f:0:3}))
    [ "$f" -gt 0 ] && [ "$f" -le 86400000 ] && echo "$f"
}
# land_lease_rpc TOOL DEADLINE_MS [ARG] -- one lease call as this task and seat;
# ARG is a wait's timeoutMs or a release's ifAcquiredAt.
land_lease_rpc() {
    local args
    args=$($PYTHON_CMD -c 'import json,sys
t,r,k,w,x=sys.argv[1:]
a=dict(resourceId=r,taskId=k,workerId=w)
if x and t=="wait_for_resource": a["timeoutMs"]=int(x)
elif x: a["ifAcquiredAt"]=x
print(json.dumps(a))' "$1" "$LAND_LEASE_RID" "$LAND_LEASE_TASK" "$WORKER_ID" "${3:-}" 2>/dev/null) || return 1
    MOE_PROXY_ONESHOT_DEADLINE_MS="$2" moe_rpc "$1" "$args" 2>/dev/null
}
# land_lease_read TOOL < REPLY -- "granted|queued|bad NOW_MS ACQUIRED_AT('-': none)".
# queued: an acquire's success:true or a wait's timedOut:true, with granted:false.
land_lease_read() {
    $PYTHON_CMD -c 'import json,re,sys,time
t,task=sys.argv[1:]; k="bad"; at="-"
try: d=json.loads(sys.stdin.read())
except Exception: d=None
if isinstance(d,dict):
    l=d.get("lease")
    if d.get("granted") is True and isinstance(l,dict) and l.get("taskId")==task:
        k="granted"; v=l.get("acquiredAt"); at=v if isinstance(v,str) and re.fullmatch(r"[0-9A-Za-z:.+-]{1,64}",v) else "-"
    elif d.get("granted") is False and d.get("success" if t=="acquire_resource" else "timedOut") is True: k="queued"
print(k,int(time.time()*1000),at)' "$1" "$LAND_LEASE_TASK" 2>/dev/null || echo bad
}
# acquire_land_lease TARGET -- L3. 0: no qualityGate (no lease call), or this task
# holds the lease; 1: MOE_COMMIT_FAILED_LAND_LEASE, with any queue entry or late
# grant left for release_land_lease. A wait value it refuses makes no RPC; an
# earlier landing's unreleased lease gets its one retry first.
acquire_land_lease() {
    local w="${MOE_LAND_LEASE_WAIT_SEC:-1800}" budget dl now at kind left tool=acquire_resource reply
    [ -n "${QUALITY_GATE:-}" ] || return 0
    if ! budget=$(land_lease_budget "$w"); then
        LAND_CODE=MOE_COMMIT_FAILED_LAND_LEASE; LAND_MESSAGE="MOE_LAND_LEASE_WAIT_SEC=$w is not a wait of more than 0 and at most 86400 seconds"; return 1
    fi
    release_land_lease || true
    if ! LAND_LEASE_RID=$(land_lease_id "$1") || [ -z "$LAND_LEASE_RID" ] || ! now=$(land_now_ms); then
        LAND_LEASE_RID=""; LAND_CODE=MOE_COMMIT_FAILED_LAND_LEASE; LAND_MESSAGE="the lease id or the clock could not be read"; return 1
    fi
    LAND_LEASE_TASK="$LAND_TASK_ID"; LAND_LEASE_AT=""; dl=$((now + budget))
    reply=$(land_lease_rpc "$tool" "$dl") || reply=""
    while read -r kind now at <<< "$(printf '%s' "$reply" | land_lease_read "$tool")" \
        && [ "$kind" = queued ] && left=$((dl - now)) && [ "$left" -ge 1000 ]; do
        [ "$left" -le 600000 ] || left=600000
        tool=wait_for_resource; reply=$(land_lease_rpc "$tool" "$dl" "$left") || reply=""
    done
    [ "$kind" != granted ] || [ "$at" = - ] || LAND_LEASE_AT="$at"
    if [ "$kind" = granted ] && [ "$now" -le "$dl" ]; then
        echo -e "${GREEN}[OK]${NC} task $LAND_TASK_ID holds the land lease $LAND_LEASE_RID."; return 0
    fi
    LAND_CODE=MOE_COMMIT_FAILED_LAND_LEASE
    case "$kind" in
        queued) LAND_MESSAGE="no lease on $LAND_LEASE_RID within ${w}s" ;;
        granted) LAND_MESSAGE="the lease on $LAND_LEASE_RID came after the ${w}s deadline, so it is released, not used" ;;
        *) LAND_MESSAGE="$tool for $LAND_LEASE_RID was refused, cancelled, unanswered or malformed" ;;
    esac
    return 1
}
# release_land_lease -- L14, idempotent: drops this task's lease or queue entry (never
# forced; pinned to the grant when its acquiredAt is known) under a 5s deadline. A
# failure warns and keeps it for one retry (the next acquire_land_lease, else the exit
# trap), the lease's expiry the backstop; it never changes a landing's outcome.
release_land_lease() {
    local now
    [ -n "${LAND_LEASE_RID:-}" ] || return 0
    now=$(land_now_ms) || now=""
    if land_lease_rpc release_resource "${now:+$((now + 5000))}" "$LAND_LEASE_AT" >/dev/null; then
        LAND_LEASE_RID=""; LAND_LEASE_AT=""; return 0
    fi
    echo -e "${YELLOW}[WARN]${NC} MOE_LAND_LEASE_RELEASE_FAILED: task $LAND_LEASE_TASK -- release_resource for $LAND_LEASE_RID failed or got no answer; a failed release is retried once (before the next lease, else at exit), and the lease's expiry is the backstop."
    return 1
}

# unlanded_reason CODE -- the landingRetry reason of a worktree completion that
# provably published nothing (WT-11); 1 for any other code. Twin: Get-MoeUnlandedReason.
unlanded_reason() {
    case "$1" in
        MOE_COMMIT_FAILED_CONFLICT|MOE_WORKTREE_UNRESOLVED_CONFLICT) echo conflict ;;
        MOE_COMMIT_FAILED_REF_CONTENTION|MOE_COMMIT_FAILED_LAND_LEASE) echo contention ;;
        MOE_COMMIT_FAILED_GATE|MOE_LAND_SETTINGS_UNREADABLE) echo gate ;;
        MOE_LAND_TARGET_DIVERGED) echo diverged ;;
        MOE_LAND_FETCH_FAILED|MOE_PUSH_FAILED) echo remote ;;
        *) return 1 ;;
    esac
}

# unlanded_park T REASON -- T on a rescue ref (unless L2's contention parked its
# commit already) and the failed completion row, pushed:false. 1 when either failed.
unlanded_park() {
    [ -n "${LAND_RESCUE_REF:-}" ] || rescue_ref_from_commit "$1" "$2" || true
    record_commit_rpc failed completion "" "refs/heads/$LAND_BRANCH" "$LAND_CODE" "$LAND_MESSAGE" false "" "" && [ -n "${LAND_RESCUE_REF:-}" ]
}

# take_unlanded_route REASON -- WT-11 (design §2.5), signals deferred: release
# the land lease, park the task tip, record the row, finalize the attempt
# unlanded with the retry data (B as targetTip, null before L4 read one). A
# failed rescue or row finalizes nothing: the bytes, the hold and the finalizing
# attempt stay, the seat stops. Twin: Invoke-MoeUnlandedRoute.
take_unlanded_route() {
    local t="${LAND_WT_T:-}"
    wt_defer_signals
    release_land_lease || true
    [ -n "$t" ] || t=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$MOE_WT_BRANCH^{commit}" 2>/dev/null) || t=""
    MOE_UNLANDED_REASON="$1"; MOE_UNLANDED_TIP="${LAND_B:-}"
    if unlanded_park "$t" "$1"; then
        finalize_postflight || true
    else
        MOE_FINALIZE_DONE=true; MOE_FINALIZE_RC=1
        echo -e "${YELLOW}[WARN]${NC} task $LAND_TASK_ID: the unlanded route's rescue ref or row failed; its bytes stay on $MOE_WT_BRANCH, the attempt stays finalizing and the seat stops."
    fi
    wt_release_signals
}

# replay_unlanded TASK ATTEMPT GENERATION WORKER TARGET B REASON CODE MESSAGE -- a
# journaled C that never landed routes its still-finalizing attempt unlanded under
# the journal's identity: the task tip rescued, the row, the finalize.
# Twin: Invoke-MoeReplayUnlanded.
replay_unlanded() {
    local LAND_TASK_ID="$1" LAND_BRANCH="${5#refs/heads/}" LAND_CODE="$8" LAND_MESSAGE="$9"
    local LAND_RESCUE_REF="" LAND_RESCUE_SHA="" MOE_UNLANDED_REASON="$7" MOE_UNLANDED_TIP="$6" MOE_UNLANDED_PATHS="" ATTR_DIR=""
    local LAND_TREE="" LAND_TOOL_FILE_EFFECTIVE="" LAND_STATUS="" LAND_CLI_EXIT="" RESCUE_STAGED_FILE="" t args
    t=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/moe/task/$1^{commit}" 2>/dev/null) || return 1
    unlanded_park "$t" "$7" && args=$(finalize_args "$1" "$2" "$3" "$4" unlanded) && moe_evidence_rpc finalize_attempt "$args" 3
}

# land_worktree_completion W BRANCH -- a worktree completion exit (design §2.2):
# L0-L2 commit W's dirt to BRANCH (owner guard, no ledger row of its own), then
# the net change lands on the target (the attempt's pinned workspace.target,
# MOE_WT_TARGET, which W was cut from) as ONE squash commit: a local CAS without
# a remote, else (any remote, or a failed probe) the non-forced push of WT-09.
# project.json is read afresh here: unreadable refuses the landing before L3
# (MOE_LAND_SETTINGS_UNREADABLE, routed unlanded), and a consolidationBranch that
# names another target is only warned (MOE_LAND_TARGET_MISMATCH). With a
# qualityGate set (whatever qualityGateScope says), the landing holds the
# git-land-<target> lease (L3, L14) and gates each merged tree (L6);
# MOE_DISABLE_QUALITY_GATE=1 refuses it instead.
# Never peel_target_branch, ensure_safe_branch or the shared push.
# Twin: Invoke-MoeWorktreeCompletion.
land_worktree_completion() {
    read_commit_settings
    local w="$1" branch="$2" work journal st="${CS_CONSOLIDATION_BRANCH:-main}" target="${MOE_WT_TARGET:-}" l2 l2msg rc=0 rescue=false why=""
    local LAND_WT_PUB=remote QUALITY_GATE="${CS_QUALITY_GATE:-}"
    MOE_UNLANDED_PATHS="$(create_secure_temp)/wt-unlanded-$$.z"; LAND_B=""
    : > "$MOE_UNLANDED_PATHS"
    no_git_remote && LAND_WT_PUB=local
    if [ "${VM_ROUTE:-false}" = true ]; then
        # The VM candidate helper alone owns this route's task-branch writes.
        LAND_OUTCOME=nothing; LAND_MESSAGE=""
    else
        LAND_WT_INTERNAL=true; land_worktree_checkpoint "$w" "$branch" || true; LAND_WT_INTERNAL=""
    fi
    [ "$LAND_OUTCOME" != refused ] || return 0
    l2="$LAND_OUTCOME"; l2msg="${LAND_MESSAGE:-}"
    case "$st" in *'?'*|*'['*) st=main ;; esac
    [ -n "$target" ] || target="$st"
    if [ "$CS_SETTINGS_READABLE" = true ] && [ "$st" != "$target" ]; then
        echo -e "${YELLOW}[WARN]${NC} MOE_LAND_TARGET_MISMATCH: task $LAND_TASK_ID -- .moe/project.json names $st, but this attempt was cut from $target; it lands on $target."
    fi
    work="$(create_secure_temp)/wt-complete-$$"
    rm -rf "$work" 2>/dev/null || true
    [ "$l2" = failed ] || LAND_CODE=MOE_COMMIT_FAILED
    LAND_KIND=completion; LAND_BRANCH="$target"; LAND_OUTCOME=failed; LAND_SHA=""; LAND_MESSAGE=""; LAND_RECORDED=""; LAND_PUSHED=false
    LAND_N_PATHS=0; LAND_TREE=""; LAND_TOOL_FILE_EFFECTIVE=""; LAND_WT_RECOVERED=""; LAND_WT_T=""; LAND_STAGED_FILE="$work/staged.z"; LAND_DROPPED_FILE=""
    [ "$LAND_WT_PUB" = local ] || LAND_PUSHED=""   # remote: unknown until wt_publish confirms it
    journal=$(receipt_journal_path "$LAND_TASK_ID")
    if [ "$l2" = failed ]; then
        LAND_CODE="${LAND_CODE:-MOE_COMMIT_FAILED}"; LAND_MESSAGE="${l2msg:-the task-branch commit failed}"
    elif [ "$CS_SETTINGS_READABLE" != true ]; then
        LAND_CODE=MOE_LAND_SETTINGS_UNREADABLE; LAND_MESSAGE=".moe/project.json is missing or malformed, so this landing cannot read its qualityGate"
    elif [ -z "$journal" ] || ! mkdir -p "$work" || ! LAND_WT_T=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$branch^{commit}" 2>/dev/null); then
        LAND_MESSAGE="refs/heads/$branch does not resolve"
    elif ! git check-ref-format "refs/heads/$target" \
        || { [ "$LAND_WT_PUB" = local ] && ! git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/$target^{commit}" >/dev/null 2>&1; }; then
        LAND_MESSAGE="the target refs/heads/$target is not an existing branch"
    elif [ -n "$QUALITY_GATE" ] && [ "${MOE_DISABLE_QUALITY_GATE:-0}" = 1 ]; then
        LAND_CODE=MOE_COMMIT_FAILED_GATE; LAND_MESSAGE="MOE_DISABLE_QUALITY_GATE=1 never skips a worktree landing's qualityGate"
    else
        wt_target_checked_out "$target" || rc=$?
        if [ "$rc" -eq 0 ]; then LAND_CODE=MOE_LAND_TARGET_CHECKED_OUT; LAND_MESSAGE="refs/heads/$target is checked out in a worktree"
        elif [ "$rc" -ne 1 ]; then LAND_MESSAGE="git worktree list failed"
        elif ! acquire_land_lease "$target"; then :
        elif ! wt_land_rounds "$journal" "$work"; then rescue=true
        fi
    fi
    if [ "$LAND_OUTCOME" = committed ]; then
        wt_land_published "$w" "$branch" "$journal"
    elif [ "$LAND_OUTCOME" = nothing ]; then
        echo -e "${BLUE}[info]${NC} $LAND_CODE: task $LAND_TASK_ID -- $target already holds everything on $branch."
        record_commit_rpc nothing completion "" "refs/heads/$target" "$LAND_CODE" "" "" "" "" || true
    elif [ "$LAND_CODE" != MOE_PUSH_OUTCOME_UNKNOWN ]; then   # unknown: wt_publish kept the journal and parked C
        echo -e "${YELLOW}[WARN]${NC} $LAND_CODE: task $LAND_TASK_ID -- $LAND_MESSAGE; $target did not move and the task's bytes stay on $branch."
        # A refusal (an owed journal row) moves nothing, a rescue ref included.
        [ "$LAND_OUTCOME" = refused ] || why=$(unlanded_reason "$LAND_CODE") || why=""
        if [ -z "$why" ]; then
            [ "$rescue" != true ] || [ "$LAND_OUTCOME" = refused ] || rescue_ref_from_commit "$LAND_WT_T" commit-failed || true
            record_commit_rpc "$LAND_OUTCOME" completion "" "refs/heads/$target" "$LAND_CODE" "$LAND_MESSAGE" "" "" "" || true
        fi
    fi
    if [ -n "$why" ]; then take_unlanded_route "$why"; else release_land_lease || true; fi
    LAND_SUMMARY_SHA="${LAND_SHA:-${LAND_RESCUE_SHA:-none}}"; LAND_SUMMARY_KIND=completion; LAND_SUMMARY_PATHS="$LAND_N_PATHS"
    LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_HELD=""; LAND_SUMMARY_OUTCOME="$LAND_OUTCOME"; LAND_SUMMARY_CODE="${LAND_CODE:-}"
}

# worktree_control_dirt OUT -- the control checkout's dirty paths minus
# denied_wt (so never .moe/), NUL-terminated, written OUT.tmp then mv.
worktree_control_dirt() {
    local d rec
    d="$(create_secure_temp)/wt-dirt-$$"
    rm -rf "$d" 2>/dev/null || true
    mkdir -p "$d" && git_dirty_snapshot "$d/S.tsv" || return 1
    resolve_attribution worktree "$PREFLIGHT_TASK_ID" "$d/S.tsv" "" "" "" "" "$d/attr" "" || return 1
    { while IFS= read -r -d '' rec; do printf '%s\0' "${rec##*"$MOE_TAB"}"; done < "$d/attr/candidates"; } > "$1.tmp" 2>/dev/null \
        && mv -f "$1.tmp" "$1"
}

# worktree_resume -- WT-11 (design §2.5): a task whose last completion was routed
# unlanded (task.landingRetry; MOE_WT_RETRY and its paths, NUL-separated, in
# MOE_WT_RETRY_PATHS) first merges the target into W, hooks off: the local
# target without a remote, else origin's fetched now, never a local fallback. A
# MERGE_HEAD already there is reused. The prompt then starts LANDING-CONFLICT:
# <unmerged paths> or LANDING-RETRY: <reason>. Any other git failure stops the
# seat (MOE_WORKTREE_RESUME_FAILED); never a reset, clean or abort, so W keeps
# its bytes. Both lines end with the resume rule (verify the merged working
# tree, not HEAD; git stays read-only). Twin: Invoke-MoeWorktreeResume.
worktree_resume() {
    local base mh rc=0 hooks err line resume_rule
    MOE_WT_RETRY_PATHS="$(create_secure_temp)/wt-retry-$$.z"
    MOE_WT_RETRY=$(printf '%s' "${PREFLIGHT_CONTEXT:-}" | $PYTHON_CMD -c 'import json,sys
try: r=json.load(sys.stdin)["task"]["landingRetry"]
except Exception: r=None
ok=isinstance(r,dict) and r.get("reason") in ("conflict","contention","gate","diverged","remote")
ps=[p for p in (r.get("paths") if ok and isinstance(r.get("paths"),list) else []) if isinstance(p,str) and p][:500]
open(sys.argv[1],"wb").write(b"".join(p.encode("utf-8","surrogateescape")+b"\0" for p in ps))
print(r["reason"] if ok else "")' "$MOE_WT_RETRY_PATHS" 2>/dev/null) || MOE_WT_RETRY=""
    [ -n "$MOE_WT_RETRY" ] || return 0
    if mh=$(git -C "$MOE_WT_PATH" rev-parse -q --verify MERGE_HEAD 2>/dev/null); then
        git -C "$MOE_WT_PATH" cat-file -e "$mh^{commit}" 2>/dev/null || worktree_stop MOE_WORKTREE_RESUME_FAILED "MERGE_HEAD $mh in $MOE_WT_PATH is not a commit"
    else
        if no_git_remote; then base="refs/heads/$MOE_WT_TARGET"
        elif land_fetch "$MOE_WT_TARGET"; then base="refs/remotes/origin/$MOE_WT_TARGET"
        else worktree_stop MOE_WORKTREE_RESUME_FAILED "git fetch origin $MOE_WT_TARGET failed 3 times: $LAND_FETCH_ERR; the bytes stay in $MOE_WT_PATH"; fi
        hooks="$(create_secure_temp)/wt-no-hooks"
        mkdir -p "$hooks" && err=$(git -C "$MOE_WT_PATH" -c core.hooksPath="$hooks" merge --no-commit --no-ff "$base" 2>&1) || rc=$?
        # Exit 1 with unmerged paths is the expected conflict; anything else is a failed merge.
        [ "$rc" -eq 0 ] || { [ "$rc" -eq 1 ] && [ -n "$(git -C "$MOE_WT_PATH" diff --name-only --diff-filter=U 2>/dev/null)" ]; } \
            || worktree_stop MOE_WORKTREE_RESUME_FAILED "git merge $base in $MOE_WT_PATH exited $rc (${err##*$'\n'}); the bytes stay there"
    fi
    line=$(git -C "$MOE_WT_PATH" diff --name-only -z --diff-filter=U 2>/dev/null | $PYTHON_CMD -c 'import sys
p=list(dict.fromkeys(x.decode("utf-8","replace") for x in sys.stdin.buffer.read().split(b"\0") if x))
s=", ".join("".join(c if c.isprintable() else "?" for c in x[:200]) for x in p[:20])
print(s+(" +%d more"%(len(p)-20) if len(p)>20 else ""))' 2>/dev/null) || line=""
    resume_rule="The wrapper commits this merge only when it lands, so HEAD can lack the merged target: where the verification builds a snapshot from HEAD (git archive HEAD, or a clone checked out at HEAD), build it from the tracked files of this worktree instead (the paths git ls-files lists), keep every other command unchanged, and say so in the evidence. Git stays read-only here: run only git status, git diff, git log, git show, git ls-files, git rev-parse and git grep on tracked worktree files (no tree argument, --cached, --untracked, --no-index or --open-files-in-pager/-O), never a git write (commit, merge, reset, checkout, switch, restore, stash, add, rm, mv, rebase, cherry-pick, revert, apply, clean, or any other command that changes the index, HEAD, a ref or MERGE_HEAD)."
    if [ -n "$line" ]; then
        line="LANDING-CONFLICT: $line
Your last completion did not land: $MOE_WT_TARGET is merged into this worktree and these paths conflict. Edit files only (no new plan): remove every conflict marker (<<<<<<<, =======, >>>>>>>), re-run the plan's verification, then call moe.complete_task. $resume_rule"
    else
        line="LANDING-RETRY: $MOE_WT_RETRY
Your last completion did not land ($MOE_WT_RETRY); $MOE_WT_TARGET is merged into this worktree. Edit files only (no new plan), re-run the plan's verification, then call moe.complete_task. $resume_rule"
    fi
    echo -e "${YELLOW}[WARN]${NC} ${line%%$'\n'*}"
    DYNAMIC_CONTEXT="$line

$DYNAMIC_CONTEXT"
}

# worktree_preflight TASKID TITLE STATUS -- a worktree worker's pre-flight
# after provision_worktree's W/.moe guard (design §3.3, §3.7): dirt a crashed
# session left in W becomes a recovery checkpoint on the task branch
# (MOE_CHECKPOINT_RECOVERED; a failure leaves it in W), then the control
# checkout's dirt is listed in <common gitdir>/moe/worktree/<id>.control-dirt
# for the stray-edit check. No baseline, rescue replay or notice. First of all,
# L11's retry (WT-08): the task's last recorded completion that its branch
# lacks is synced in; git refuses over W's dirt, which then stays. Only a C on
# the target that the branch adds nothing to: a C^{tree} sync over newer work
# would drop it, and that work lands from the older base instead.
worktree_preflight() {
    local list c
    c=$(printf '%s' "${PREFLIGHT_CONTEXT:-}" | $PYTHON_CMD -c 'import json,re,sys
try: cs=json.load(sys.stdin)["task"]["commits"]
except Exception: cs=[]
cs=[x["sha"] for x in cs if isinstance(x,dict) and x.get("kind")=="completion" and x.get("outcome","committed")=="committed" and re.fullmatch(r"[0-9a-f]{40}",str(x.get("sha")))]
print(cs[-1] if cs else "")' 2>/dev/null) || c=""
    if [ "$CS_AUTO_COMMIT" = true ] && [ -n "$c" ] && git -C "$MOE_TOP" cat-file -e "$c^{commit}" 2>/dev/null \
        && ! git -C "$MOE_TOP" merge-base --is-ancestor "$c" "refs/heads/$MOE_WT_BRANCH" 2>/dev/null \
        && git -C "$MOE_TOP" merge-base --is-ancestor "$c" "refs/heads/$MOE_WT_TARGET" 2>/dev/null; then
        LAND_TASK_ID="$1"
        if task_branch_landed "$c" "$1"; then worktree_sync_branch "$MOE_WT_PATH" "$MOE_WT_BRANCH" "$c" || true
        else echo -e "${YELLOW}[WARN]${NC} MOE_WORKTREE_SYNC_FAILED: task $1 -- $MOE_WT_BRANCH holds work its landed $c lacks; not synced, the next landing merges it from the older base."; fi
    fi
    if [ "$CS_AUTO_COMMIT" = true ] && [ "$CS_CHECKPOINT_COMMITS" = true ] && [ "${MOE_DISABLE_CHECKPOINT:-0}" != 1 ]; then
        LAND_TASK_ID="$1"; LAND_TITLE="$2"; LAND_STATUS="${3:-UNKNOWN}"; LAND_REOPEN=0; LAND_CLI_EXIT=0; LAND_RECOVERED=true
        if land_worktree_checkpoint "$MOE_WT_PATH" "$MOE_WT_BRANCH" && [ "$LAND_OUTCOME" = committed ]; then
            echo -e "${GREEN}[OK]${NC} MOE_CHECKPOINT_RECOVERED task=$1 sha=$LAND_SHA"
        elif [ "$LAND_OUTCOME" = failed ]; then
            echo -e "${YELLOW}[WARN]${NC} recovery checkpoint for $1 did not complete (${LAND_CODE:-?}); its bytes stay in $MOE_WT_PATH."
        fi
        LAND_OUTCOME=nothing; LAND_SHA=""; LAND_CODE=""; LAND_RECOVERED=false; MOE_LANDING_DONE=""
    fi
    worktree_resume
    list=$(git -C "$MOE_TOP" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && list="$list/moe/worktree/$1.control-dirt" || list=""
    if [ -n "$list" ] && mkdir -p "${list%/*}" 2>/dev/null && worktree_control_dirt "$list"; then
        MOE_WT_DIRT_LIST="$list"
    else
        echo -e "${YELLOW}[WARN]${NC} could not write the control-checkout dirt list ${list:-<no git dir>}; the stray-edit check is off for this session."
    fi
}

# worktree_stray_check -- design §3.7: a control-checkout path dirty now but
# absent from the pre-flight list prints MOE_WORKTREE_STRAY_EDIT and becomes
# ONE task comment naming up to 20 paths. Never landed, never reverted. Any
# failure is one [WARN] and leaves the landing outcome alone.
worktree_stray_check() {
    local tid="$PREFLIGHT_TASK_ID" now stray n more="" content args
    [ -n "${MOE_WT_DIRT_LIST:-}" ] || return 0
    now="$(create_secure_temp)/wt-dirt-post-$$"
    if [ ! -r "$MOE_WT_DIRT_LIST" ] || ! worktree_control_dirt "$now" \
        || ! stray=$($PYTHON_CMD -c 'import sys
load = lambda f: [p for p in open(f, "rb").read().split(b"\0") if p]
pre = set(load(sys.argv[1]))
sys.stdout.buffer.write(b"\n".join(p for p in load(sys.argv[2]) if p not in pre))' "$MOE_WT_DIRT_LIST" "$now" 2>/dev/null); then
        echo -e "${YELLOW}[WARN]${NC} the stray-edit check for task $tid could not run (control-dirt list or git status unreadable)."
        return 0
    fi
    [ -n "$stray" ] || return 0
    n=$(printf '%s\n' "$stray" | wc -l | tr -d '[:space:]')
    [ "$n" -le 20 ] || more="
+$((n - 20)) more"
    echo -e "${YELLOW}[WARN]${NC} MOE_WORKTREE_STRAY_EDIT count=$n task=$tid: written into the control checkout $MOE_TOP, not $MOE_WT_PATH; never landed or reverted, a human decides: $(printf '%s\n' "$stray" | head -n 5 | tr '\n' ' ')"
    content="MOE_WORKTREE_STRAY_EDIT: this session wrote $n path(s) into the control checkout instead of its worktree $MOE_WT_PATH. They were neither landed nor reverted; a human decides.
$(printf '%s\n' "$stray" | head -n 20 | sed 's/^/- /')$more"
    if ! args=$($PYTHON_CMD -c 'import json,sys; t,w,c=sys.argv[1:]; print(json.dumps({"taskId":t,"workerId":w,"content":c}))' "$tid" "$WORKER_ID" "$content" 2>/dev/null) \
        || ! moe_rpc add_comment "$args" > /dev/null 2>&1; then
        echo -e "${YELLOW}[WARN]${NC} moe.add_comment failed for the MOE_WORKTREE_STRAY_EDIT note on $tid."
    fi
    return 0
}

# board_snapshot_node TASK STATUS -- the board snapshot program (WT-12, design
# §4), the same text in both wrappers. It runs from a function, not inside $( ):
# macOS /bin/bash 3.2 cannot parse a quoted heredoc inside $( ).
board_snapshot_node() {
    "$NODE_CMD" - "$PROJECT" "$1" "$2" <<'MOE_WT_BOARD_JS'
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
MOE_WT_BOARD_JS
}

# board_snapshot TASK STATUS -- WT-12 (design §4): after a worktree completion
# lands (L12) and after a QA seat's post-flight in the worktree-mode control
# checkout, record the control checkout's board as one commit on refs/moe/board
# ('board: <task> <status>', CAS, then a plain push), never on main. Off with
# settings.commitBoardState=false or autoCommit=false. Read-only on .moe/; a
# failure is one MOE_BOARD_SNAPSHOT_SKIPPED or MOE_BOARD_UNPUSHED line and never
# changes the landing's outcome. Twin: Invoke-MoeBoardSnapshot.
board_snapshot() {
    local out rc=0
    { [ "$CS_AUTO_COMMIT" = true ] && [ "$CS_COMMIT_BOARD_STATE" = true ]; } || return 0
    out=$(board_snapshot_node "$1" "${2:-UNKNOWN}") || rc=$?
    [ -z "$out" ] || printf '%s\n' "$out"
    [ "$rc" -eq 0 ] || echo -e "${YELLOW}[WARN]${NC} MOE_BOARD_SNAPSHOT_SKIPPED: the board snapshot program failed (exit $rc); the task's landing is unaffected."
    return 0
}

# worktree_postflight -- a worktree worker's exit (design §2.4, §3): a
# checkpoint exit commits W's bytes to the task branch only, a completion lands
# them on the target (land_worktree_completion), then the stray-edit check.
# Never run_landing, the peel, the shared push or a baseline.
worktree_postflight() {
    local status="${FINAL_STATUS:-UNKNOWN}" completion=false
    [ -z "${STATUS_LOOKUP_ERROR:-}" ] || status=UNKNOWN
    case "$status" in REVIEW|DONE) completion=true ;; esac
    MOE_WT_COMPLETION="$completion"
    if [ -n "${MOE_WT_PATH:-}" ] && { [ -e "$MOE_WT_PATH/.moe" ] || [ -L "$MOE_WT_PATH/.moe" ]; }; then
        echo -e "${YELLOW}[WARN]${NC} MOE_WORKTREE_MOE_PRESENT: $MOE_WT_PATH/.moe exists; no commit carries .moe (DENY), and the next pre-flight stops the seat for a human to inspect it."
    fi
    if [ "$CS_AUTO_COMMIT" != true ]; then
        echo -e "${BLUE}[info]${NC} settings.autoCommit=false -- no git activity for task $PREFLIGHT_TASK_ID; its bytes stay in $MOE_WT_PATH."
    elif [ "$completion" = true ] || { [ "$CS_CHECKPOINT_COMMITS" = true ] && [ "${MOE_DISABLE_CHECKPOINT:-0}" != 1 ]; }; then
        LAND_TASK_ID="$PREFLIGHT_TASK_ID"; LAND_TITLE="$PREFLIGHT_TASK_TITLE"; LAND_STATUS="$status"
        LAND_REOPEN="${FINAL_REOPEN_COUNT:-0}"; LAND_CLI_EXIT="${CLI_EXIT_CODE:-0}"; LAND_RECOVERED=false
        if [ "$completion" = true ]; then
            land_worktree_completion "$MOE_WT_PATH" "$MOE_WT_BRANCH" || true
            # Only once the landing is settled (L12 done, or nothing left to land). L13 (WT-13
            # §6.2): the control checkout follows the target; a refusal is a warning only.
            case "$LAND_OUTCOME" in committed|nothing) board_snapshot "$PREFLIGHT_TASK_ID" "$status"; follow_control_checkout ;; esac
        elif [ "${VM_ROUTE:-false}" != true ]; then
            land_worktree_checkpoint "$MOE_WT_PATH" "$MOE_WT_BRANCH" || true
        fi
    else
        echo -e "${BLUE}[info]${NC} no landing for task $PREFLIGHT_TASK_ID (checkpointCommits=$CS_CHECKPOINT_COMMITS MOE_DISABLE_CHECKPOINT=${MOE_DISABLE_CHECKPOINT:-0}); its bytes stay in $MOE_WT_PATH."
    fi
    worktree_stray_check
}

# control_seat_postflight -- design §3.6: an architect or QA seat in a
# worktree-mode control checkout lands nothing (it carries daemon and human
# bytes only) and records MOE_COMMIT_NOTHING_TO_COMMIT; no branch moves. A QA
# seat then snapshots the board (board_snapshot, WT-12).
control_seat_postflight() {
    ATTR_DIR="$(create_secure_temp)/ctl-$$"
    rm -rf "$ATTR_DIR" 2>/dev/null || true
    mkdir -p "$ATTR_DIR" 2>/dev/null || true
    LAND_TASK_ID="$PREFLIGHT_TASK_ID"; LAND_STATUS="${FINAL_STATUS:-UNKNOWN}"; LAND_CLI_EXIT="${CLI_EXIT_CODE:-0}"
    LAND_TREE=""; LAND_TOOL_FILE_EFFECTIVE=""; LAND_OUTCOME=nothing; LAND_CODE=MOE_COMMIT_NOTHING_TO_COMMIT
    echo -e "${BLUE}[info]${NC} $LAND_CODE: task $LAND_TASK_ID -- a $ROLE seat in the worktree-mode control checkout lands nothing."
    record_commit_rpc nothing checkpoint "" "" "$LAND_CODE" "" "" "" "" || true
    LAND_SUMMARY_SHA=none; LAND_SUMMARY_KIND=checkpoint; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0
    LAND_SUMMARY_HELD=""; LAND_SUMMARY_OUTCOME=nothing; LAND_SUMMARY_CODE="$LAND_CODE"
    [ "$ROLE" != qa ] || board_snapshot "$LAND_TASK_ID" "$LAND_STATUS"
}

# ---- worktree removal (WT-14; design §1.7, §1.9, §1.10) ----------------------
# wt_registration TOP W REF -- W's record in wt_porcelain: 0 when W is
# registered on REF, after `git worktree repair` when git recorded it in the
# other OS's spelling (as provision_worktree does); 1 when W is not registered;
# 3 when it is on another branch (WT_REG_REF); 2 when the list or the repair
# fails (WT_REG_ERR).
wt_registration() {
    local out found raw
    WT_REG_REF=""; WT_REG_ERR=""
    if ! out=$(wt_porcelain "$1" find "$2"); then WT_REG_ERR="git worktree list failed in $1"; return 2; fi
    IFS=$'\x1f' read -r found raw WT_REG_REF <<< "$out" || true
    [ "$found" = found ] || return 1
    [ "$WT_REG_REF" = "$3" ] || return 3
    [ "$raw" != "$2" ] || return 0
    if ! out=$(git -C "$1" worktree repair "$2" 2>&1); then WT_REG_ERR="git worktree repair failed: ${out##*$'\n'}"; return 2; fi
}

# wt_admin_dir TOP -- print <common git dir>/moe/worktree: WT-06's link
# manifests (<taskId>.links), WT-07's <taskId>.control-dirt, the sweep lock.
wt_admin_dir() {
    local common
    common=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && [ -n "$common" ] || return 1
    printf '%s/moe/worktree' "$common"
}

# worktree_lock_take DIR / worktree_lock_drop -- the sweep lock DIR/sweep.lock:
# one mkdir, never waited on, so a held lock returns 1. One whose mtime is over
# 2 h old was left by a killed seat: it is removed once (rmdir) and the mkdir
# retried once. Only the process that took the lock drops it.
worktree_lock_take() {
    WT_LOCK_HELD=""
    mkdir -p "$1" 2>/dev/null || return 1
    if ! mkdir "$1/sweep.lock" 2>/dev/null; then
        [ -n "$(find "$1/sweep.lock" -maxdepth 0 -type d -mmin +120 2>/dev/null)" ] || return 1
        rmdir "$1/sweep.lock" 2>/dev/null && mkdir "$1/sweep.lock" 2>/dev/null || return 1
    fi
    WT_LOCK_HELD="$1/sweep.lock"
}
worktree_lock_drop() {
    [ -z "${WT_LOCK_HELD:-}" ] || rmdir "$WT_LOCK_HELD" 2>/dev/null || true
    WT_LOCK_HELD=""
}

# wt_manifest_read W FILE -- WT-06's manifest FILE (one W-relative path per
# line) into WT_MANIFEST_RELS; a missing FILE lists nothing. 1 with WT_RM_ERR
# when FILE is not a readable regular file, a line is not a plain relative
# path (absolute, a drive letter or backslash, an empty, '.' or '..'
# segment), or a parent of an entry inside W is a link.
wt_manifest_read() {
    local rel p part re='^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
    WT_MANIFEST_RELS=(); WT_RM_ERR=""
    if [ ! -e "$2" ] && [ ! -L "$2" ]; then return 0; fi
    if [ -L "$2" ] || [ ! -f "$2" ] || [ ! -r "$2" ]; then WT_RM_ERR="$2 is not a readable regular file"; return 1; fi
    while IFS= read -r rel || [ -n "$rel" ]; do
        rel="${rel%$'\r'}"
        [ -n "$rel" ] || continue
        if ! [[ "$rel" =~ $re ]] || [[ "/$rel/" == */./* || "/$rel/" == */../* ]]; then
            WT_RM_ERR="manifest line '$rel' in $2 is not a plain W-relative path"; return 1
        fi
        p="$1"; part="$rel"
        while [[ "$part" == */* ]]; do
            p="$p/${part%%/*}"; part="${part#*/}"
            if [ -L "$p" ]; then WT_RM_ERR="$p, a parent of manifest entry $rel, is a link"; return 1; fi
        done
        WT_MANIFEST_RELS+=("$rel")
    done < "$2"
}

# worktree_dirt_scan W DIR TID -- WT-07's worktree attribution of W into DIR
# under the same local MOE_TOP/MOE_REL/MOE_GITDIR shadow: DIR/attr/candidates
# lists W's non-DENY dirt, the paths a checkpoint would land, and WT_DIRT_N
# counts them. 1 when git status or the attribution fails, or a status entry
# is missing from the snapshot (a control character in its path, a nested
# repository): bytes the snapshot cannot carry never reach a rescue ref, so
# they keep W.
worktree_dirt_scan() {
    local MOE_TOP="$1" MOE_REL="" MOE_GITDIR n rows k v
    WT_DIRT_N=""
    MOE_GITDIR=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) && [ -n "$MOE_GITDIR" ] || return 1
    rm -rf "$2" 2>/dev/null || true
    mkdir -p "$2" && git_dirty_snapshot "$2/S.tsv" || return 1
    n=$(set -o pipefail; git -C "$1" status --porcelain=v1 -z --untracked-files=all --no-renames 2>/dev/null | tr -cd '\0' | wc -c) || return 1
    rows=$(wc -l < "$2/S.tsv") || return 1
    [ "$((rows))" -eq "$((n))" ] || return 1
    resolve_attribution worktree "$3" "$2/S.tsv" "" "" "" "" "$2/attr" "" && [ -f "$2/attr/candidates" ] || return 1
    while IFS='=' read -r k v; do [ "$k" != N_CANDIDATES ] || WT_DIRT_N="${v%$'\r'}"; done < "$2/attr/summary" || return 1
    [[ "$WT_DIRT_N" =~ ^[0-9]+$ ]]
}

# wt_remove_refused W DETAIL -- the removal engine's refusal line.
wt_remove_refused() { echo -e "${YELLOW}[WARN]${NC} MOE_WORKTREE_REMOVE_REFUSED: $1: $2"; }

# finish_leftover_worktree W -- finish a W that `git worktree remove` exited 0 on
# but left on disk: git has already deregistered it, and remove_task_worktree's
# callers proved every byte landed or rescued. `rm -rf --` never follows a link:
# it unlinks a symlink, and under msys a junction, without entering it. A W that
# is itself a link, or that still stands afterwards (a file held open), is only
# warned about, and the next sweep pass names it MOE_WORKTREE_UNREGISTERED.
# Twin: Remove-MoeLeftoverWorktree.
finish_leftover_worktree() {
    if [ -L "$1" ]; then echo -e "${YELLOW}[WARN]${NC} $1 is a link; it is left on disk."; return 0; fi
    rm -rf -- "$1" 2>/dev/null || true
    if [ -e "$1" ] || [ -L "$1" ]; then
        echo -e "${YELLOW}[WARN]${NC} git worktree remove left $1 on disk and it could not be deleted; the next sweep names it."
    fi
}

# remove_task_worktree TOP TID [TIP] -- the one removal engine. W is
# TOP/.worktrees/TID: neither W nor TOP/.worktrees a link, registered on
# refs/heads/moe/task/TID (wt_registration), no W/.moe, and every line of its
# manifest checked first (wt_manifest_read). Each listed link is unlinked
# (`rm --`, never a recursion) and proved gone, so git's recursion never
# reaches a link target; a missing entry is skipped and a non-link is W's own.
# Then `worktree remove --force --force` (a locked W too: with no separate
# unlock, a failed remove keeps the lock), exactly TID.links and
# TID.control-dirt, and `branch -D` while the branch is still at TIP (default:
# its tip here). A failed guard prints MOE_WORKTREE_REMOVE_REFUSED and returns
# 1 with W registered and the branch kept. Git deregisters W even when its
# remove fails part-way (refused here, branch kept): the next sweep pass names
# that leftover MOE_WORKTREE_UNREGISTERED. Git for Windows also exits 0 with W
# left on disk when W holds a junction no manifest lists (pnpm's node_modules is
# full of them); finish_leftover_worktree finishes that W. The remove runs with
# core.longpaths=true: pnpm's node_modules also holds paths past MAX_PATH, and
# without it Git for Windows deregisters W, then fails "Filename too long" with
# W half deleted (other gits ignore the key). A core.longpaths=false in the
# repository's own config still beats the -c once sparse checkout has set
# extensions.worktreeConfig. Callers hold the sweep lock and have proved every
# byte landed or rescued. Twin: Remove-MoeTaskWorktree.
remove_task_worktree() {
    local top="$1" tid="$2" tip="${3:-}" w="$1/.worktrees/$2" d rel p cur out rc=0
    if ! [[ "$tid" =~ ^task-[A-Za-z0-9_-]{1,128}$ ]]; then wt_remove_refused "$w" "'$tid' is not a task id"; return 1; fi
    if [ -L "$top/.worktrees" ] || [ -L "$w" ]; then wt_remove_refused "$w" "W or $top/.worktrees is a link"; return 1; fi
    wt_registration "$top" "$w" "refs/heads/moe/task/$tid" || rc=$?
    case "$rc" in
        0) ;;
        1) wt_remove_refused "$w" "it is not a registered worktree"; return 1 ;;
        3) wt_remove_refused "$w" "it is registered on ${WT_REG_REF:-a detached HEAD}, not refs/heads/moe/task/$tid"; return 1 ;;
        *) wt_remove_refused "$w" "$WT_REG_ERR"; return 1 ;;
    esac
    if [ -e "$w/.moe" ] || [ -L "$w/.moe" ]; then wt_remove_refused "$w" "W/.moe exists (MOE_WORKTREE_MOE_PRESENT)"; return 1; fi
    [ -n "$tip" ] || tip=$(git -C "$top" rev-parse -q --verify "refs/heads/moe/task/$tid^{commit}" 2>/dev/null) || tip=""
    if [ -z "$tip" ]; then wt_remove_refused "$w" "refs/heads/moe/task/$tid does not resolve"; return 1; fi
    if ! d=$(wt_admin_dir "$top"); then wt_remove_refused "$w" "git rev-parse --git-common-dir failed in $top"; return 1; fi
    if ! wt_manifest_read "$w" "$d/$tid.links"; then wt_remove_refused "$w" "$WT_RM_ERR"; return 1; fi
    for rel in ${WT_MANIFEST_RELS[@]+"${WT_MANIFEST_RELS[@]}"}; do
        p="$w/$rel"
        [ -L "$p" ] || continue
        rm -f -- "$p" 2>/dev/null || true
        if [ -e "$p" ] || [ -L "$p" ]; then wt_remove_refused "$w" "the link $rel could not be unlinked"; return 1; fi
    done
    if ! out=$(git -C "$top" -c core.longpaths=true worktree remove --force --force "$w" 2>&1); then
        wt_remove_refused "$w" "git worktree remove failed: ${out%%$'\n'*}"; return 1
    fi
    if [ -e "$w" ] || [ -L "$w" ]; then finish_leftover_worktree "$w"; fi
    for p in "$d/$tid.links" "$d/$tid.control-dirt"; do
        rm -f -- "$p" 2>/dev/null || true
        if [ -e "$p" ] || [ -L "$p" ]; then echo -e "${YELLOW}[WARN]${NC} could not delete $p; $w is already removed."; fi
    done
    cur=$(git -C "$top" rev-parse -q --verify "refs/heads/moe/task/$tid^{commit}" 2>/dev/null) || cur=""
    if [ "$cur" != "$tip" ]; then
        echo -e "${YELLOW}[WARN]${NC} moe/task/$tid moved from $tip to ${cur:-nothing} while $w was removed; the branch is kept."
    elif ! out=$(git -C "$top" branch -D "moe/task/$tid" 2>&1); then
        echo -e "${YELLOW}[WARN]${NC} git branch -D moe/task/$tid failed: ${out%%$'\n'*}; $w is already removed."
    fi
    printf '[worktree] removed %s on moe/task/%s\n' "$w" "$tid"
}

# qa_done_worktree_removal TID -- design §1.7, a QA seat after qa_approve left
# TID DONE: in a worktree-mode control checkout at the repository top, a
# registered W of TID is removed (remove_task_worktree, under the sweep lock)
# when W/.moe is absent, W is on moe/task/TID, W holds no non-DENY dirt
# (worktree_dirt_scan) and the branch is fully landed in refs/heads/<target>
# (task_branch_landed, WT-13's target rule). Otherwise `[worktree] left W to
# the orphan sweep: <reason>`. Silent when the checkout or W does not qualify;
# never a rescue or any other deletion. Twin: Invoke-MoeQaWorktreeRemoval.
qa_done_worktree_removal() {
    local tid="$1" target="${CS_CONSOLIDATION_BRANCH:-main}" w d scan tip="" reason="" rc=0
    case "$target" in *'?'*|*'['*) target=main ;; esac
    { control_worktree_mode && git_top && [ -z "$MOE_REL" ]; } || return 0
    [[ "$tid" =~ ^task-[A-Za-z0-9_-]{1,128}$ ]] || return 0
    w="$MOE_TOP/.worktrees/$tid"; scan="$(create_secure_temp)/wt-qa-$$"
    wt_registration "$MOE_TOP" "$w" "refs/heads/moe/task/$tid" || rc=$?
    case "$rc" in
        0) ;;
        1) return 0 ;;
        3) reason="it is registered on ${WT_REG_REF:-a detached HEAD}, not refs/heads/moe/task/$tid" ;;
        *) { [ -e "$w" ] || [ -L "$w" ]; } || return 0; reason="$WT_REG_ERR" ;;
    esac
    if [ -n "$reason" ]; then :
    elif [ -e "$w/.moe" ] || [ -L "$w/.moe" ]; then reason="W/.moe exists (MOE_WORKTREE_MOE_PRESENT)"
    elif ! worktree_dirt_scan "$w" "$scan" "$tid"; then reason="git status or the attribution failed in W"
    elif [ -s "$scan/attr/candidates" ]; then reason="it holds $WT_DIRT_N non-DENY dirty path(s)"
    elif ! tip=$(git -C "$MOE_TOP" rev-parse -q --verify "refs/heads/moe/task/$tid^{commit}" 2>/dev/null) \
        || ! task_branch_landed "refs/heads/$target" "$tid"; then reason="moe/task/$tid is not fully landed in $target"
    elif ! d=$(wt_admin_dir "$MOE_TOP") || ! worktree_lock_take "$d"; then reason="the sweep lock is held"
    fi
    if [ -n "$reason" ]; then printf '[worktree] left %s to the orphan sweep: %s\n' "$w" "$reason"; return 0; fi
    rc=0
    remove_task_worktree "$MOE_TOP" "$tid" "$tip" || rc=1
    worktree_lock_drop
    return "$rc"
}

# ---- the orphan sweep (WT-14; design §1.9, §1.10) -----------------------------
# general_channel_lookup -- GENERAL_CHANNEL_ID from moe.chat_channels for a
# caller ahead of pre-flight's own lookup (the loop-top sweep); empty on any
# failure, which only drops the #general rows.
general_channel_lookup() {
    local resp
    GENERAL_CHANNEL_ID=""
    resp=$(moe_rpc chat_channels "{}" 2>/dev/null) || return 0
    GENERAL_CHANNEL_ID=$(printf '%s' "$resp" | $PYTHON_CMD -c 'import json, sys
try:
    print(next((c.get("id", "") for c in json.load(sys.stdin).get("channels", []) if c.get("name") == "general"), ""))
except Exception:
    pass' 2>/dev/null) || GENERAL_CHANNEL_ID=""
}

# wt_open_attempts -- the taskId of every open attempt record (phase not
# closed) under $PROJECT/.moe/attempts, one per line, read as utf-8-sig. 1 when
# a record cannot be listed, read or parsed: a pass that cannot see every
# attempt removes nothing.
wt_open_attempts() {
    $PYTHON_CMD -c 'import json, os, re, sys
root, out = sys.argv[1], set()
for n in (os.listdir(root) if os.path.lexists(root) else []):
    if n.endswith(".json"):
        with open(os.path.join(root, n), encoding="utf-8-sig") as fh:
            t = fh.read()
        # Raw-text pre-filter, a superset of the phase test below: the daemon writes records
        # with JSON.stringify(record, null, 2), so a top-level key sits at exactly two spaces
        # of indent; this line is a closed record'"'"'s own phase, never a nested key, and the
        # file is not parsed.
        if re.search(r"^  \"phase\": \"closed\"", t, re.M):
            continue
        d = json.loads(t)
        if not isinstance(d, dict):
            sys.exit(1)
        if d.get("phase") != "closed":
            out.add(str(d.get("taskId")))
print("\n".join(sorted(out)))' "$PROJECT/.moe/attempts" 2>/dev/null
}

# wt_task_status TID -- WT_TASK_STATUS from the daemon's status view
# (moe.get_context {taskId, view:'status'}, unserved, so no session receipt):
# the status of an answer naming TID, or UNKNOWN for the daemon's
# TASK_NOT_FOUND refusal alone. 1 on anything else (no proxy or daemon,
# another refusal, an answer about another task): an RPC failure never counts
# as unknown to the daemon.
wt_task_status() {
    local args out err rc=0
    WT_TASK_STATUS=""
    args=$($PYTHON_CMD -c 'import json, sys; print(json.dumps({"taskId": sys.argv[1], "view": "status"}))' "$1" 2>/dev/null) || return 1
    err="$(create_secure_temp)/wt-status-$$.err"
    out=$(moe_rpc_unserved get_context "$args" 2>"$err") || rc=$?
    WT_TASK_STATUS=$(printf '%s' "$out" | $PYTHON_CMD -c 'import json, sys
tid, rc, errf = sys.argv[1:4]
if rc != "0":
    with open(errf, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                e = json.loads(line)
            except Exception:
                continue
            if isinstance(e, dict) and isinstance(e.get("data"), dict) and e["data"].get("codeName") == "TASK_NOT_FOUND":
                print("UNKNOWN")
                sys.exit(0)
    sys.exit(1)
t = json.load(sys.stdin).get("task")
s = t.get("status") if isinstance(t, dict) and t.get("id") == tid else None
if not isinstance(s, str) or not s:
    sys.exit(1)
print(s)' "$1" "$rc" "$err" 2>/dev/null) || WT_TASK_STATUS=""
    rm -f "$err" 2>/dev/null || true
    [ -n "$WT_TASK_STATUS" ]
}

# wt_sweep_due STAMP INTERVAL -- 0 when a pass is due: INTERVAL is 0, or STAMP
# (epoch seconds) is unreadable, malformed, in the future, or INTERVAL old.
wt_sweep_due() {
    local last now
    [ "$2" -gt 0 ] || return 0
    last=$(cat "$1" 2>/dev/null) || return 0
    last="${last%$'\r'}"
    [[ "$last" =~ ^[0-9]{1,12}$ ]] || return 0
    now=$(date +%s)
    [ "$((10#$last))" -le "$now" ] || return 0
    [ $((now - 10#$last)) -ge "$2" ]
}

# worktree_orphan_sweep -- design §1.9 at the loop top: in a worktree-mode
# control checkout at the repository top with a real TOP/.worktrees, one pass
# at most every MOE_WORKTREE_SWEEP_INTERVAL_SEC (unset or blank: 3600; 0: every
# loop top; anything else warns once and uses 3600) for the whole checkout:
# <admin>/sweep.last holds the last pass's epoch, checked first without the
# lock, then again under it, and written (temp + mv) before the pass. A held
# sweep lock skips the pass. Shared mode runs nothing. Twin: Invoke-MoeWorktreeSweep.
WT_SWEEP_INTERVAL_WARNED=""
worktree_orphan_sweep() {
    local MOE_TOP="" MOE_REL="" MOE_GITDIR="" GENERAL_CHANNEL_ID="${GENERAL_CHANNEL_ID:-}" iv="${MOE_WORKTREE_SWEEP_INTERVAL_SEC:-}" d stamp
    { control_worktree_mode && git_top && [ -z "$MOE_REL" ]; } || return 0
    [ -d "$MOE_TOP/.worktrees" ] && [ ! -L "$MOE_TOP/.worktrees" ] || return 0
    if [ -z "${iv//[[:space:]]/}" ]; then
        iv=3600
    elif ! [[ "$iv" =~ ^[0-9]{1,9}$ ]]; then
        [ "$WT_SWEEP_INTERVAL_WARNED" = "$iv" ] \
            || echo -e "${YELLOW}[WARN]${NC} MOE_WORKTREE_SWEEP_INTERVAL_SEC='$iv' is not a whole number of seconds; the orphan sweep runs at most every 3600s."
        WT_SWEEP_INTERVAL_WARNED="$iv"; iv=3600
    fi
    d=$(wt_admin_dir "$MOE_TOP") || return 0
    stamp="$d/sweep.last"
    wt_sweep_due "$stamp" "$iv" || return 0
    if ! worktree_lock_take "$d"; then printf '[worktree] sweep skipped: lock held\n'; return 0; fi
    if ! wt_sweep_due "$stamp" "$iv"; then :
    elif ! { date +%s > "$stamp.tmp.$$" && mv -f "$stamp.tmp.$$" "$stamp"; } 2>/dev/null; then
        rm -f "$stamp.tmp.$$" 2>/dev/null || true
        echo -e "${YELLOW}[WARN]${NC} could not write $stamp; the orphan sweep skips this pass."
    else
        [ -n "$GENERAL_CHANNEL_ID" ] || general_channel_lookup
        worktree_sweep_pass "$MOE_TOP" || true
    fi
    worktree_lock_drop
}

# worktree_sweep_pass TOP -- one pass under the sweep lock. Lists TOP/.worktrees
# (wt_porcelain sweep): an unregistered task-* directory is named
# (MOE_WORKTREE_UNREGISTERED, one #general alert per path a day) and left on
# disk. Each candidate, in task-id order, is skipped while W is missing, an
# attempt of its task is open or the daemon says neither DONE nor ARCHIVED; a
# link W is refused and a W/.moe is left. The rest (DONE, ARCHIVED or unknown
# to the daemon), at most 5 a pass, go to worktree_sweep_remove. A failed list,
# attempt read or status read stops the pass (1).
worktree_sweep_pass() {
    local top="$1" out kind a b tid w open n=0
    local -a cands=()
    if ! out=$(wt_porcelain "$top" sweep "$top/.worktrees"); then
        echo -e "${YELLOW}[WARN]${NC} the worktree sweep stopped: git worktree list or a listing of $top/.worktrees failed."; return 1
    fi
    while IFS=$'\t' read -r kind a b; do
        case "$kind" in
            C) cands+=("$a") ;;
            U) control_alert MOE_WORKTREE_UNREGISTERED "$b: not a registered worktree; left on disk" "MOE_WORKTREE_UNREGISTERED-$a" 86400 ;;
        esac
    done <<< "$out"
    [ "${#cands[@]}" -gt 0 ] || return 0
    if ! open=$(wt_open_attempts); then
        echo -e "${YELLOW}[WARN]${NC} the worktree sweep stopped: an attempt record under $PROJECT/.moe/attempts cannot be read."; return 1
    fi
    for tid in "${cands[@]}"; do
        [ "$n" -lt 5 ] || break
        w="$top/.worktrees/$tid"
        if [ -L "$w" ]; then wt_remove_refused "$w" "W is a link"; continue; fi
        [ -d "$w" ] || continue
        if [ -e "$w/.moe" ] || [ -L "$w/.moe" ]; then printf '[worktree] sweep left %s: W/.moe exists (MOE_WORKTREE_MOE_PRESENT)\n' "$w"; continue; fi
        case $'\n'"$open"$'\n' in *$'\n'"$tid"$'\n'*) continue ;; esac
        if ! wt_task_status "$tid"; then
            echo -e "${YELLOW}[WARN]${NC} the worktree sweep stopped: moe.get_context gave no status for $tid."; return 1
        fi
        case "$WT_TASK_STATUS" in DONE|ARCHIVED|UNKNOWN) ;; *) continue ;; esac
        n=$((n + 1))
        worktree_sweep_remove "$top" "$tid" || true
    done
}

# worktree_sweep_remove TOP TID -- a sweep candidate whose task is DONE,
# ARCHIVED or unknown. W's non-DENY dirt goes to a rescue ref on W's HEAD
# (rescue_ref, reason worktree-orphan), and a branch tip not fully landed in
# the target to a second one (rescue_ref_from_commit); each must hold every
# byte and resolve to the commit just written, else MOE_WORKTREE_REMOVE_REFUSED
# with W and its branch kept. Then the attempts are read again and
# remove_task_worktree runs. Landing globals are shadowed: the loop top's
# pre-flight state is untouched and the rescue records no session.
worktree_sweep_remove() {
    local top="$1" tid="$2" w="$1/.worktrees/$2" target="${CS_CONSOLIDATION_BRANCH:-main}" tip scan open
    local MOE_TOP="$1/.worktrees/$2" MOE_REL="" MOE_GITDIR="" MOE_WT_MODE="" MOE_SID="$WORKER_ID@unknown" ATTR_DIR="" FROZEN_TREE=""
    local LAND_TASK_ID="$2" LAND_TITLE="worktree orphan" LAND_STATUS="" LAND_TOOL_FILE_EFFECTIVE="" LAND_CLI_EXIT="" LAND_TREE=""
    local LAND_RESCUE_REF="" LAND_RESCUE_SHA="" RESCUE_STAGED_FILE="" TI_INDEX="" TI_N_STAGED=0 TI_N_INFERRED=0
    case "$target" in *'?'*|*'['*) target=main ;; esac
    tip=$(git -C "$top" rev-parse -q --verify "refs/heads/moe/task/$tid^{commit}" 2>/dev/null) || tip=""
    MOE_GITDIR=$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null) || MOE_GITDIR=""
    if [ -z "$tip" ] || [ -z "$MOE_GITDIR" ]; then wt_remove_refused "$w" "W's git dir or refs/heads/moe/task/$tid does not resolve"; return 1; fi
    scan="$(create_secure_temp)/wt-sweep-$$"
    if ! worktree_dirt_scan "$w" "$scan" "$tid"; then wt_remove_refused "$w" "git status or the attribution failed in W"; return 1; fi
    if [ "$WT_DIRT_N" -gt 0 ] && { ! rescue_ref worktree-orphan "$scan/attr/candidates" || [ "$TI_N_STAGED" != "$WT_DIRT_N" ] \
        || [ -z "$LAND_RESCUE_SHA" ] || [ "$(git -C "$top" rev-parse -q --verify "$LAND_RESCUE_REF" 2>/dev/null)" != "$LAND_RESCUE_SHA" ]; }; then
        wt_remove_refused "$w" "rescue failed: W's $WT_DIRT_N dirty path(s) are not all on a rescue ref"; return 1
    fi
    if ! task_branch_landed "refs/heads/$target" "$tid"; then
        RESCUE_STAGED_FILE=""; LAND_RESCUE_REF=""
        if ! rescue_ref_from_commit "$tip" worktree-orphan || [ -z "$LAND_RESCUE_REF" ] \
            || [ "$(git -C "$top" rev-parse -q --verify "$LAND_RESCUE_REF^{commit}" 2>/dev/null)" != "$tip" ]; then
            wt_remove_refused "$w" "rescue failed: no rescue ref holds moe/task/$tid at $tip"; return 1
        fi
    fi
    if ! open=$(wt_open_attempts); then wt_remove_refused "$w" "an attempt record under $PROJECT/.moe/attempts cannot be read"; return 1; fi
    case $'\n'"$open"$'\n' in *$'\n'"$tid"$'\n'*) printf '[worktree] sweep left %s: an attempt of %s opened\n' "$w" "$tid"; return 0 ;; esac
    remove_task_worktree "$top" "$tid" "$tip"
}

# ---- pre-flight --------------------------------------------------------------
# preflight_landing TASKID TITLE STATUS_HINT launch|idle
#   1. scope (preflight)  2. notFound -> drop baseline; DONE/ARCHIVED -> drop it
#   once landed (an unlanded one is recovered first, then dropped; a finished
#   task stops after step 3)  3. lingering
#   baseline -> recovery checkpoint NOW (MOE_CHECKPOINT_RECOVERED)  [idle stops
#   here]  4. baseline merge  5. rescue-ref discovery  6. shared-checkout notice
#   (both go into MOE_PREFLIGHT_NOTICE for the dynamic context).
preflight_landing() {
    local tid="$1" title="$2" status_hint="$3" phase="$4"
    MOE_PREFLIGHT_NOTICE=""
    MOE_BASELINE_PATH=""
    [ "$CS_AUTO_COMMIT" = "true" ] || return 0
    git_top || return 0
    # Worktree mode keeps no baseline (design §3): a worktree worker's
    # pre-flight is worktree_preflight, and a control seat lands nothing.
    [ "${MOE_WT_MODE:-}" != worktree ] || return 0
    if [ "$ROLE" != worker ] && control_worktree_mode; then return 0; fi
    local work parsed scope_status="" scope_title="" scope_notfound="0" rc=0 known_mine bp
    work="$(create_secure_temp)/preflight-$$"
    rm -rf "$work" 2>/dev/null || true
    mkdir -p "$work"
    known_mine="$work/known-mine.txt"
    commit_scope preflight "$tid" "$work/scope.json"
    parsed=$($PYTHON_CMD - "$work/scope.json" "$known_mine" "$MOE_REL" <<'PYEOF' 2>/dev/null || echo ""
import json, re, sys
scope_f, out_f, rel = sys.argv[1:4]
def clean(s):
    return str(s or '').replace('\r', ' ').replace('\n', ' ').replace('\x1f', ' ')
try:
    with open(scope_f, encoding='utf-8') as fh:
        d = json.load(fh)
    if not isinstance(d, dict):
        d = {}
except Exception:
    d = {}
def norm(raw):
    if not isinstance(raw, str):
        return None
    p = raw.strip().replace('\\', '/')
    while p.startswith('./'):
        p = p[2:]
    if not p or p.startswith('/') or re.match(r'^[A-Za-z]:/', p) or any(s == '..' for s in p.split('/')):
        return None
    return rel + p.rstrip('/')
with open(out_f, 'w', encoding='utf-8', errors='surrogateescape', newline='') as out:
    for k in ('asserted', 'touchedFiles', 'unattributedPaths', 'inferredPaths'):
        for raw in (d.get(k) or []):
            n = norm(raw)
            if n:
                out.write(n + '\n')
sys.stdout.write(clean(d.get('status')) + '\x1f' + clean(d.get('title')) + '\x1f' + ('1' if d.get('notFound') else '0') + '\x1f')
PYEOF
    )
    if [ -n "$parsed" ]; then
        { IFS= read -r -d $'\x1f' scope_status
          IFS= read -r -d $'\x1f' scope_title
          IFS= read -r -d $'\x1f' scope_notfound
        } <<< "$parsed" 2>/dev/null || true
    fi
    bp="$(baseline_path "$tid")"
    # A task that is over (or gone) has no bytes left to protect, so its
    # live-session marker goes with its baseline -- otherwise a hard-killed
    # session would leave one behind under <gitdir>/moe/baseline/ forever.
    if [ "${scope_notfound:-0}" = "1" ]; then
        echo -e "${YELLOW}[WARN]${NC} [attribution] task $tid not found in the daemon or on disk -- dropping its baseline."
        baseline_delete "$tid"
        live_marker_clear "$tid"
        return 0
    fi
    # A finished task's baseline goes too -- once its bytes are on a branch. One
    # its last session never landed (a rescued or interrupted completion, a
    # session killed before its post-flight) is the only record of which dirty
    # paths are the task's, and nothing pre-flights a finished task again, so
    # dropping it here would strand those bytes for good. It falls through to
    # the recovery below instead, and goes once it reads landed.
    local task_over=false
    if [ "$scope_status" = "DONE" ] || [ "$scope_status" = "ARCHIVED" ]; then
        if [ ! -f "$bp" ] || baseline_landed "$tid"; then
            baseline_delete "$tid"
            live_marker_clear "$tid"
            return 0
        fi
        task_over=true
    fi
    local status="${scope_status:-$status_hint}"
    [ -n "$status" ] || status="UNKNOWN"
    [ -n "$title" ] || title="$scope_title"

    # 3. Recovery: a baseline that never reached a completed landing means the
    # previous session ended without one (Ctrl+C, window close, crash, lookup
    # failure, CAS exhaustion). Land it as a checkpoint now.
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
    local live_state="none"
    if [ -f "$bp" ] && ! baseline_landed "$tid"; then
        live_marker_state "$tid"
        live_state="$MOE_LIVE_STATE"
    fi
    case "$live_state" in
        live)
            echo -e "${YELLOW}[attribution]${NC} MOE_CHECKPOINT_SKIPPED_LIVE_OWNER task=$tid pid=$MOE_LIVE_OWNER_PID host=$MOE_LIVE_OWNER_HOST worker=$MOE_LIVE_OWNER_WORKER reason=live"
            echo -e "${YELLOW}[attribution]${NC} $tid is still held by a RUNNING session -- leaving its baseline and its dirty paths untouched so that session can land them itself."
            ;;
        foreign)
            echo -e "${YELLOW}[attribution]${NC} MOE_CHECKPOINT_SKIPPED_LIVE_OWNER task=$tid pid=$MOE_LIVE_OWNER_PID host=$MOE_LIVE_OWNER_HOST worker=$MOE_LIVE_OWNER_WORKER reason=foreign-host"
            echo -e "${YELLOW}[attribution]${NC} the live-session marker for $tid was written on $MOE_LIVE_OWNER_HOST/$MOE_LIVE_OWNER_NS, whose process ids are not visible here -- not recovering. Delete $(live_marker_path "$tid") by hand if that session is known to be gone."
            ;;
        stale)
            echo -e "${BLUE}[attribution]${NC} the session that held $tid (pid=$MOE_LIVE_OWNER_PID) is gone -- dropping its stale marker and recovering its work."
            live_marker_clear "$tid"
            ;;
    esac
    if [ -f "$bp" ] && ! baseline_landed "$tid" && [ "$live_state" != "live" ] && [ "$live_state" != "foreign" ]; then
        echo -e "${BLUE}[info]${NC} lingering baseline for $tid -- landing the previous session's work before this one starts."
        LAND_KIND="checkpoint"; LAND_TASK_ID="$tid"; LAND_TITLE="$title"; LAND_STATUS="$status"; LAND_REOPEN=0
        LAND_CLI_EXIT=0; LAND_RECOVERED=true; LAND_GATE_FAILED=false; LAND_POLICY_OVERRIDE=""
        # A fresh scope (LAND_SCOPE_FILE=''): ownership may have moved since the read above.
        LAND_SNAPSHOT_FILE=""; LAND_TOOL_FILE=""; LAND_SCOPE_FILE=""
        if run_landing; then rc=0; else rc=$?; fi
        if [ "$LAND_OUTCOME" = "committed" ]; then
            echo -e "${GREEN}[OK]${NC} MOE_CHECKPOINT_RECOVERED task=$tid sha=$LAND_SHA"
        elif [ "$rc" -ne 0 ]; then
            echo -e "${YELLOW}[WARN]${NC} recovery landing for $tid did not complete (${LAND_CODE:-?}); baseline kept for the next attempt."
        fi
        MOE_SCOPE_FALLBACK=0
    fi
    if [ "$task_over" = true ]; then
        # Nothing below applies to a finished task. Its baseline goes once the
        # recovery left it landed; a live or foreign owner, or a recovery that
        # did not complete, keeps it for the next pre-flight.
        if baseline_landed "$tid"; then
            baseline_delete "$tid"
            live_marker_clear "$tid"
        fi
        return 0
    fi
    [ "$phase" = "idle" ] && return 0

    # 4. Baseline merge: inter-session dirt is presumed foreign unless the task
    # is already known to own it (asserted/touched/unattributed/inferred/U).
    # The same pass writes this session's P rows (MOE_ATTR_ASSERTED_FOREIGN
    # evidence, see baseline_path): the dirty snapshot minus the C rows, whose
    # bytes a previous session of this task left as its own. A recovery that
    # ran above and did not complete hands the crashed session's bytes to THIS
    # session's landing, as the kept B rows do, so its P rows stay the
    # evidence instead (a fresh snapshot would read those bytes as foreign).
    local spre="$work/S-pre.tsv" k_foreign="0" head="" inherit_pre=0
    if ! git_dirty_snapshot "$spre"; then
        echo -e "${YELLOW}[WARN]${NC} git status failed at pre-flight; no baseline written for $tid -- measured attribution is off for this session."
        return 0
    fi
    if [ -f "$bp" ] && ! baseline_landed "$tid" && [ "$live_state" != "live" ] && [ "$live_state" != "foreign" ]; then
        inherit_pre=1
    fi
    baseline_read "$tid" "$work/B-old.tsv" "$work/U.tsv" || true
    k_foreign=$($PYTHON_CMD - "$spre" "$work/B-old.tsv" "$known_mine" "$work/U.tsv" "$work/B-new.tsv" "$bp" "$inherit_pre" "$work/P-new.tsv" <<'PYEOF' 2>/dev/null || echo 0
import sys
spre_f, bold_f, mine_f, u_f, out_f, bl_f, inherit, pre_f = sys.argv[1:9]
CI = sys.platform in ('win32', 'darwin')
def key(p):
    return p.lower() if CI else p
def rows(path, min_parts):
    out = []
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as fh:
            for line in fh:
                line = line.rstrip('\n').rstrip('\r')
                parts = line.split('\t')
                if line and len(parts) >= min_parts:
                    out.append(parts)
    except Exception:
        pass
    return out
S = {}
for parts in rows(spre_f, 3):
    p = '\t'.join(parts[2:])
    S[key(p)] = (p, parts[0])
B = {}
for parts in rows(bold_f, 2):
    p = '\t'.join(parts[1:])
    B[key(p)] = (p, parts[0])
mine = set()
try:
    with open(mine_f, encoding='utf-8', errors='surrogateescape') as fh:
        for line in fh:
            line = line.rstrip('\n').rstrip('\r')
            if line:
                mine.add(key(line))
except Exception:
    pass
for parts in rows(u_f, 2):
    mine.add(key('\t'.join(parts[1:])))
carry, pre_old = {}, []
for parts in rows(bl_f, 3):
    if parts[0] == 'C':
        carry[key('\t'.join(parts[2:]))] = parts[1]
    elif parts[0] == 'P':
        pre_old.append('\t'.join(parts))
with open(pre_f, 'w', encoding='utf-8', errors='surrogateescape', newline='') as out:
    if inherit == '1':
        out.write(''.join(line + '\n' for line in pre_old))
    else:
        out.write(''.join('P\t' + S[k][1] + '\t' + S[k][0] + '\n' for k in sorted(S) if carry.get(k) != S[k][1]))
had_baseline = bool(B)
new = {}
if not had_baseline:
    new = dict(S)
else:
    for k, (p, blob) in S.items():
        if k in B:
            new[k] = B[k]
        elif k not in mine:
            new[k] = (p, blob)
foreign = sum(1 for k in S if k not in mine)
with open(out_f, 'w', encoding='utf-8', errors='surrogateescape', newline='') as out:
    for k in sorted(new):
        p, blob = new[k]
        out.write(blob + '\t' + p + '\n')
sys.stdout.write(str(foreign))
PYEOF
    )
    head=$(git -C "$MOE_TOP" rev-parse -q --verify HEAD 2>/dev/null) || head=""
    # This session's landings judge against this copy, never the file a
    # peer's pre-flight may rewrite meanwhile (run_landing, teardown_rescue).
    if [ -f "$work/P-new.tsv" ]; then
        MOE_PREFLIGHT_EVIDENCE="$(create_secure_temp)/preflight-evidence-$$.tsv"
        cp -f "$work/P-new.tsv" "$MOE_PREFLIGHT_EVIDENCE" 2>/dev/null || MOE_PREFLIGHT_EVIDENCE=""
    fi
    # The whole dirty snapshot of THIS pre-flight, even when the P rows above
    # were inherited: the skip-untouched idle-peer exception (resolve_attribution)
    # lands a contested path only when it was clean here. A crashed session's
    # unlanded bytes are dirty in it, so they stay held. '' = no exception.
    MOE_PREFLIGHT_DIRTY="$(create_secure_temp)/preflight-dirty-$$.tsv"
    cp -f "$spre" "$MOE_PREFLIGHT_DIRTY" 2>/dev/null || MOE_PREFLIGHT_DIRTY=""
    # A dead merge (B-new.tsv absent) must NOT write a header-only baseline:
    # an empty B reads as "everything changed since baseline" and re-arms the
    # MEASURED sweep the landing's fail-closed guard exists to prevent.
    if [ -f "$work/B-new.tsv" ] && baseline_write "$tid" "$head" "$work/B-new.tsv" "$work/U.tsv" 0 "$MOE_SID" "$work/P-new.tsv"; then
        MOE_BASELINE_PATH="$bp"
        echo -e "${BLUE}[attribution]${NC} baseline written for $tid (${k_foreign:-0} dirty path(s) belong to other sessions or are pre-existing)"
        # Claim the bytes this baseline arms: a session gets both or neither.
        # This runs on the launch path AND the resume path (a resumed session
        # is exactly as live as a fresh one). A marker already held by a LIVE
        # peer is left alone -- overwriting it would hand the next seat a dead
        # owner to steal from once we exit.
        if live_marker_foreign_live "$tid"; then
            echo -e "${BLUE}[attribution]${NC} leaving the live-session marker of $tid to its current owner (${MOE_LIVE_OWNER_WORKER:-?} pid=${MOE_LIVE_OWNER_PID:-?})."
        else
            live_marker_write "$tid"
        fi
    else
        echo -e "${YELLOW}[WARN]${NC} [attribution] could not write the baseline for $tid under $MOE_GITDIR/moe/baseline -- measured attribution is off for this session."
    fi

    # 5. Rescue-ref discovery.
    local rescue_list="" rescue_n=0 rescue_refs=""
    rescue_list=$(git -C "$MOE_TOP" for-each-ref --format='%(refname:short) %(objectname:short) %(subject)' "refs/moe/rescue/$tid/" 2>/dev/null) || rescue_list=""
    if [ -n "$rescue_list" ]; then
        rescue_n=$(printf '%s\n' "$rescue_list" | wc -l | tr -d '[:space:]')
        rescue_refs=$(printf '%s\n' "$rescue_list" | awk '{print $1}' | tr '\n' ' ' | sed 's/ *$//')
        echo -e "${YELLOW}[rescue]${NC} $rescue_n rescue ref(s) for $tid: $rescue_refs"
        MOE_PREFLIGHT_NOTICE="Earlier sessions of this task left rescue checkpoints: $rescue_refs. Recover with \`git show <ref> --stat\` / \`git checkout <ref> -- <path>\` before redoing work."
    fi

    # 6. Shared-checkout notice.
    local shared_branch
    shared_branch="$(current_branch_name)"
    case "$shared_branch" in main|master|HEAD|"") shared_branch="$(peel_target_branch)" ;; esac
    MOE_PREFLIGHT_NOTICE="${MOE_PREFLIGHT_NOTICE:+$MOE_PREFLIGHT_NOTICE
}This checkout is shared. ${k_foreign:-0} dirty path(s) belong to other sessions or are pre-existing debris. Never revert, stash, \`git add -A\`, or commit them, and never treat them as a stop condition -- note them in your step note and continue. Report every path you create or modify in \`complete_step.modifiedFiles\`. A prerequisite task has landed iff \`get_context.epicSiblings[*].landing.merged\` is true or \`git log $shared_branch --grep 'Moe-Task: <sibling>'\` finds it. BLOCKED is a wait state, never a terminal -- delivered work goes through \`complete_task\`."
    return 0
}

# ---- teardown ----------------------------------------------------------------
# teardown_rescue -- from the EXIT trap (Ctrl+C / SIGTERM / set -e abort),
# before deregister. If a task id + baseline exist and this session never
# completed a landing, park a single-snapshot rescue ref (policy never, no CAS
# loop, no push). Best-effort, idempotent; the persisted baseline stays the
# primary recovery (the next pre-flight lands it on the branch).
#
# It also leaves the landing result for the finalize cleanup_temp runs right
# after it, with the same mapping as the ps1 twin's Invoke-MoeTeardownRescue:
#   a branch commit already made (interrupted during its push/record) -> landed
#   any other outcome the landing reached before its push/record      -> kept
#   bytes parked on a rescue ref                                      -> rescued
#   deliberate autoCommit=false, or no git repo at all                -> nothing
#   anything else (no baseline, nothing parked, owner guard refused)  -> failed
MOE_TEARDOWN_DONE=false
teardown_rescue() {
    [ "$MOE_TEARDOWN_DONE" = true ] && return 0
    MOE_TEARDOWN_DONE=true
    set +e
    local tid="${PREFLIGHT_TASK_ID:-}"
    [ -n "$tid" ] || return 0
    if [ "${LAND_OUTCOME:-}" = "committed" ] && [ -n "${LAND_SHA:-}" ]; then
        # This session's CAS already moved the branch and the interrupt landed
        # after it (push, ledger row). The commit IS on the branch: never park
        # it again on a rescue ref and never report it as unlanded. The ledger
        # row is re-sent only when it did not get out; record_commit is
        # idempotent by sha either way. Checked before MOE_LANDING_DONE, which
        # run_landing sets ahead of its push and ledger record.
        local ref="$LAND_BRANCH"
        [ "${MOE_WT_MODE:-}" != worktree ] || ref="refs/heads/$LAND_BRANCH"
        [ "${LAND_RECORDED:-}" = "true" ] || record_commit_rpc "committed" "$LAND_KIND" "$LAND_SHA" "$ref" "" "" "${LAND_PUSHED:-}" "${LAND_STAGED_FILE:-}" "${LAND_DROPPED_FILE:-}" || true
        MOE_LANDING_DONE=true
        return 0
    fi
    [ "${MOE_LANDING_DONE:-}" = "true" ] && return 0
    LAND_RESCUE_SHA=""
    LAND_OUTCOME=nothing
    [ "${CS_AUTO_COMMIT:-true}" = "true" ] || return 0
    # Through the probe, in a subshell so MOE_TOP stays as the session left it:
    # a sha256 repository it refuses is a no-git exit, not a failed one.
    [ -n "${MOE_TOP:-}" ] || (git_top) || return 0
    LAND_OUTCOME=failed
    [ -n "${MOE_TOP:-}" ] && [ -n "${MOE_GITDIR:-}" ] || return 0
    if [ "${MOE_WT_MODE:-}" = worktree ] || { [ "$ROLE" != worker ] && control_worktree_mode; }; then
        echo -e "${BLUE}[rescue]${NC} worktree mode: bytes stay in ${MOE_WT_PATH:-$MOE_TOP} for the next pre-flight; no rescue ref for task $tid."
        return 0
    fi
    [ -f "$(baseline_path "$tid")" ] || return 0
    [ "$(type -t run_landing)" = "function" ] || return 0
    local work
    work="$(create_secure_temp)/teardown-$$"
    rm -rf "$work" 2>/dev/null
    mkdir -p "$work/attr" 2>/dev/null || return 0
    # The owner guard first: a session that does not own the task parks
    # nothing, an interrupted gate's frozen tree included.
    commit_scope postflight "$tid" "$work/scope.json"
    echo ""
    if ! landing_owner_guard "$tid" "$work/scope.json"; then
        ATTR_DIR="$work/attr"; LAND_TASK_ID="$tid"; LAND_STATUS="${LAND_STATUS:-UNKNOWN}"; LAND_CLI_EXIT="${CLI_EXIT_CODE:-}"; LAND_TREE=""
        landing_refuse_owner rescue
        return 0
    fi
    echo -e "${YELLOW}[rescue]${NC} session ending with task $tid unlanded -- taking a rescue snapshot before deregistering."
    if [ -n "${FROZEN_TREE:-}" ]; then
        LAND_CODE=MOE_COMMIT_FAILED_GATE
        rescue_ref "teardown" "" || true
        record_commit_rpc failed "$LAND_KIND" "" "" "$LAND_CODE" "qualityGate interrupted" "" "" "" || true
        MOE_LANDING_DONE=true
        return 0
    fi
    ATTR_DIR="$work/attr"
    LAND_KIND="rescue"; LAND_TASK_ID="$tid"; LAND_TITLE="${PREFLIGHT_TASK_TITLE:-}"; LAND_STATUS="${LAND_STATUS:-UNKNOWN}"
    LAND_CLI_EXIT="${CLI_EXIT_CODE:-}"; LAND_TREE=""; TI_N_STAGED=0; TI_N_INFERRED=0
    baseline_read "$tid" "$work/B.tsv" "$work/U.tsv" || true
    git_dirty_snapshot "$work/S.tsv" || return 0
    local tool="${MOE_TOOL_WRITES_FILE:-}"
    if [ -z "$tool" ] || [ ! -f "$tool" ]; then tool="$work/tool.txt"; : > "$tool"; fi
    LAND_TOOL_FILE_EFFECTIVE="$tool"
    LAND_EVIDENCE_FILE="${MOE_PREFLIGHT_EVIDENCE:-}"
    LAND_PREFLIGHT_DIRTY="${MOE_PREFLIGHT_DIRTY:-}"
    resolve_attribution "rescue" "$tid" "$work/S.tsv" "$work/B.tsv" "$work/U.tsv" "$tool" "$work/scope.json" "$ATTR_DIR" "never" || return 0
    LAND_OUTCOME=failed
    rescue_ref "teardown" "$ATTR_DIR/candidates" || true
    MOE_LANDING_DONE=true
    return 0
}

FIRST_RUN=true

# Consecutive-resume tracking for the alreadyAssigned resume path (pre-flight
# below). Wrapper-scope: survives loop iterations, resets whenever the held
# task changes or clears. MOE_RESUME_MAX_ATTEMPTS caps how many fresh CLIs we
# relaunch onto the same still-assigned task before escalating to #general and
# idling -- a CLI that keeps dying on one task should page the governor, not
# burn sessions forever.
RESUME_TRACK_TASK_ID=""
RESUME_ATTEMPTS=0
RESUME_ESCALATED=false
RESUME_MAX_ATTEMPTS="${MOE_RESUME_MAX_ATTEMPTS:-5}"
case "$RESUME_MAX_ATTEMPTS" in
    ''|*[!0-9]*) RESUME_MAX_ATTEMPTS=5 ;;
esac

# Resume budget vs real progress (PS twin: Get-PlanProgressMark /
# Update-ResumeBudgetOnProgress). The budget is for a CLI that keeps dying
# without moving its task; a session that COMPLETED a plan step was not dying.
# Measured 2026-10-14: a seat on a long multi-session task had five sessions
# counted, two of which ran ~1 h and completed seven steps between them before
# a provider usage limit or a SIGTERM ended them (past MOE_LAUNCH_FAIL_SEC, so
# not launch failures). The wrapper posted "pausing auto-resume" and would have
# idled on its held task, leases and all, after the limit reset. Progress is
# the COMPLETED step count in get_context before the launch vs after the exit;
# a missing, unparseable or foreign payload proves nothing and keeps the count.
PREFLIGHT_PROGRESS_MARK=""
plan_progress_mark() { # $1 = get_context JSON, $2 = the task id it must describe
    [ -n "$1" ] && [ -n "$2" ] && [ -n "${PYTHON_CMD:-}" ] || return 0
    $PYTHON_CMD -c "
import json, sys
try:
    t = json.loads(sys.stdin.read()).get('task') or {}
    if t.get('id') == sys.argv[1]:
        s = t.get('implementationPlan')
        print(sum(1 for x in (s if isinstance(s, list) else []) if isinstance(x, dict) and x.get('status') == 'COMPLETED'))
except Exception:
    pass
" "$2" <<< "$1" 2>/dev/null || true
}
rearm_resume_on_progress() { # $1 = the post-session get_context JSON
    local after
    after="$(plan_progress_mark "$1" "${PREFLIGHT_TASK_ID:-}")"
    case "${PREFLIGHT_PROGRESS_MARK:-}" in ''|*[!0-9]*) return 0 ;; esac
    case "$after" in ''|*[!0-9]*) return 0 ;; esac
    [ "$after" -gt "$PREFLIGHT_PROGRESS_MARK" ] || return 0
    if [ "$RESUME_ATTEMPTS" -gt 0 ] || [ "$RESUME_ESCALATED" = true ]; then
        echo -e "${GREEN}[resume]${NC} $PREFLIGHT_TASK_ID completed $((after - PREFLIGHT_PROGRESS_MARK)) plan step(s) this session ($PREFLIGHT_PROGRESS_MARK -> $after) -- resume budget re-armed."
    fi
    RESUME_ATTEMPTS=0
    RESUME_ESCALATED=false
}

# Launch-failure tracking (PS twin parity). A CLI that exits non-zero within
# MOE_LAUNCH_FAIL_SEC of starting never did any work: provider usage limit,
# expired credential, a crash at launch. Measured 2026-09-06: an account usage
# limit made every claude seat exit 1 at launch; each wrapper burned its resume
# budget in about three minutes, posted "pausing auto-resume" and idled for
# hours after the limit had reset. Such exits are NOT counted against the
# resume budget; the relaunch backs off exponentially instead (the held task
# stays held until the third one, when launch outage mode below releases it).
# A run claude stopped at its account's usage limit (ACCOUNT_LIMIT_HIT) is one
# whatever its exit code, and keeps its task through the outage: measured
# 2026-11-20, an interactive seat's moe-account-switch /exit made each such run
# exit 0 after ~49 s, five counted, and the seat idled 2.5 h after the reset.
LAUNCH_FAIL_STREAK=0
LAUNCH_FAIL_BACKOFF_SEC=0
CLI_LAUNCHED_AT=""
LAUNCH_FAIL_SEC="${MOE_LAUNCH_FAIL_SEC:-120}"
case "$LAUNCH_FAIL_SEC" in ''|*[!0-9]*) LAUNCH_FAIL_SEC=120 ;; esac
LAUNCH_BACKOFF_BASE_SEC="${MOE_LAUNCH_BACKOFF_BASE_SEC:-60}"
case "$LAUNCH_BACKOFF_BASE_SEC" in ''|*[!0-9]*) LAUNCH_BACKOFF_BASE_SEC=60 ;; esac
LAUNCH_BACKOFF_MAX_SEC="${MOE_LAUNCH_BACKOFF_MAX_SEC:-900}"
case "$LAUNCH_BACKOFF_MAX_SEC" in ''|*[!0-9]*) LAUNCH_BACKOFF_MAX_SEC=900 ;; esac

# Launch outage mode (PS twin: the $script:LaunchOutage* block). Measured
# 2026-10-29: a codex seat whose credit was spent kept a HIGH task with 0/4
# steps done behind the backoff above while an idle healthy seat waited, and
# earlier that day three codex tabs held two rows from ~01:53Z to 08:43Z, each
# ending a "CLI exit=1" session every ~15 min, until a human closed the tabs.
# Keeping the task assumed a launch failure clears in minutes; a spent credit
# or a broken credential lasts hours. So at the third launch failure in a row a
# claiming seat (AUTO_CLAIM, never a governor) enters outage mode: once that
# iteration's post-flight has landed and finalized the task as it was, the seat
# releases it for another seat (never with force: a refusal, or a BLOCKED hold,
# keeps it), claims no new task, and relaunches as a taskless launch probe on
# the same backoff. The first launch that runs ends the outage and claiming
# resumes. Claude seats that rotate accounts relaunch on the next account
# instead (ACCOUNT_RELAUNCH resets the streak). A third failure claude stopped
# at the usage limit (ACCOUNT_LIMIT_HIT) enters no outage: the limit resets on
# its own, so the seat keeps its task and backs off.
LAUNCH_OUTAGE=false
# The task the seat still holds in outage, "" for none: pre-flight then skips
# claim_next_task, which CLAIMS a task for a worker that holds none.
LAUNCH_OUTAGE_HELD_TASK_ID=""
# The last task this outage tried to release: a held task gets one attempt.
LAUNCH_OUTAGE_RELEASE_TRIED=""
# Set on the iteration that enters the outage, for the line its post-flight posts.
LAUNCH_OUTAGE_ANNOUNCE=false
LAUNCH_OUTAGE_RELEASE_CODE=""
# MOE_COPILOT_EFFORT_UNSUPPORTED (PS twin: $script:CopilotEffortUnsupported): the Copilot model rejected --reasoning-effort, so no later launch of this seat passes it, MOE_COPILOT_EFFORT included.
COPILOT_EFFORT_UNSUPPORTED=false
# Set only by the launch that found it: the next launch starts at once, and this exit is not a launch failure (no streak, backoff or outage).
COPILOT_EFFORT_RELAUNCH=false

# launch_outage_release TASK_ID -- moe.release_task with an outage handoff,
# fenced by the pinned attempt when there is one. 0 = released; 1 = refused or
# unanswered, with the daemon's codeName (else NO_ANSWER) in
# LAUNCH_OUTAGE_RELEASE_CODE. Never force: RELEASE_NOT_ASSIGNEE,
# STEP_LEASE_HELD or ATTEMPT_SUPERSEDED mean the row is not this seat's to
# drop. whatIsDone must not read as an empty-progress handoff (releaseTask.ts
# isEmptyProgressHandoff: "nothing", "none", "no progress ..."): three of those
# in 24h park the task in BACKLOG, and a seat outage is not a task refusal.
# Twin: Invoke-MoeLaunchOutageRelease.
launch_outage_release() {
    local args err
    LAUNCH_OUTAGE_RELEASE_CODE=NO_ANSWER
    args=$($PYTHON_CMD - "$1" "$WORKER_ID" "${MOE_ATTEMPT_ID:-}" "${MOE_ATTEMPT_GENERATION:-}" "$LAUNCH_FAIL_SEC" "$LAUNCH_FAIL_STREAK" "$CLI_EXIT_FOR_LAUNCH" <<'PY' 2>/dev/null
import json, sys
task, worker, aid, gen, sec, streak, code = sys.argv[1:]
p = {'taskId': task, 'workerId': worker, 'reason': 'seat launch outage', 'handoffNote': {
    'whatIsDone': ("Seat outage, not a task refusal: this seat's CLI exited within %ss of launch %s times in a row "
                   "(last exit code %s), so this seat did no work in those launches; earlier progress on the task "
                   "(completed steps, commits, handoff notes) is untouched." % (sec, streak, code)),
    'whatRemains': 'Everything the task had left before those launches: continue from its context, completed steps and earlier handoffs.'}}
if aid and gen.isdigit():
    p['attemptId'] = aid
    p['generation'] = int(gen)
print(json.dumps(p))
PY
    ) || return 1
    if err=$(moe_rpc release_task "$args" 2>&1 >/dev/null); then return 0; fi
    # moe_rpc prints a JSON-RPC error on stderr; a daemon refusal carries data.codeName.
    LAUNCH_OUTAGE_RELEASE_CODE=$($PYTHON_CMD -c '
import json, sys
for line in reversed(sys.stdin.read().strip().splitlines()):
    try:
        e = json.loads(line)
    except Exception:
        continue
    d = e.get("data") if isinstance(e, dict) and isinstance(e.get("data"), dict) else {}
    if d.get("codeName"):
        print(d["codeName"])
        break
' <<< "$err" 2>/dev/null || true)
    [ -n "$LAUNCH_OUTAGE_RELEASE_CODE" ] || LAUNCH_OUTAGE_RELEASE_CODE=NO_ANSWER
    return 1
}

# launch_outage_postflight -- runs once the iteration's post-flight is done, so
# the landing and finalize saw the task as it was. A failed launch that held a
# task this outage has not tried yet releases it (a BLOCKED one keeps its
# seat), and the iteration that entered the outage posts the @governors line
# with what actually happened. Twin: Invoke-MoeLaunchOutagePostflight.
launch_outage_postflight() {
    local what="" msg args
    if [ "$CURRENT_LAUNCH_FAILED" = true ] && [ -n "${PREFLIGHT_TASK_ID:-}" ] \
        && [ "$PREFLIGHT_TASK_ID" != "$LAUNCH_OUTAGE_RELEASE_TRIED" ]; then
        if [ "${FINAL_STATUS:-}" = BLOCKED ]; then
            LAUNCH_OUTAGE_HELD_TASK_ID="$PREFLIGHT_TASK_ID"
            what="Kept $PREFLIGHT_TASK_ID: it is BLOCKED, and a resource-blocked task keeps its seat"
        else
            LAUNCH_OUTAGE_RELEASE_TRIED="$PREFLIGHT_TASK_ID"
            if launch_outage_release "$PREFLIGHT_TASK_ID"; then
                LAUNCH_OUTAGE_HELD_TASK_ID=""
                what="Released $PREFLIGHT_TASK_ID for another seat"
            else
                LAUNCH_OUTAGE_HELD_TASK_ID="$PREFLIGHT_TASK_ID"
                what="Could not release $PREFLIGHT_TASK_ID ($LAUNCH_OUTAGE_RELEASE_CODE), so this seat still holds it"
            fi
        fi
        echo -e "${YELLOW}[launch-outage]${NC} $what."
    fi
    [ "$LAUNCH_OUTAGE_ANNOUNCE" = true ] || return 0
    LAUNCH_OUTAGE_ANNOUNCE=false
    [ -n "$what" ] || what="No task was bound to these launches, so none was released"
    [ -n "${GENERAL_CHANNEL_ID:-}" ] || return 0
    msg="$LAUNCH_FAIL_HEAD $what; this seat claims no new task until a launch probe succeeds (probes back off up to ${LAUNCH_BACKOFF_MAX_SEC}s, next in ${LAUNCH_FAIL_BACKOFF_SEC}s)."
    args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$msg" 2>/dev/null || true)
    moe_rpc chat_send "$args" > /dev/null 2>&1 || true
    return 0
}

# --- Claude account rotation (docs/TROUBLESHOOTING.md "Claude Account Rotation
# Issues"). Twin of the moe-agent.ps1 block of the same name. Before every
# claude launch the wrapper leases a subscription account from the daemon
# (moe.lease_account) and runs claude under that account's config directory.
# The directory, MOE_ACCOUNT_ID and MOE_ACCOUNT_SAMPLE_FILE reach only the CLI's
# subshell (apply_account_env), with the token variables removed there. The
# only file opened inside a config directory is an interactive seat's
# .claude.json, where moe-account-lease.mjs `trust` sets this project's
# folder-trust key (human sign-off 2026-10-26, task-7a0b1881): -p seats never
# see Claude's trust dialog, a TUI on a never-trusted account would park at it.
# Every other failure mode launches unrotated; "every signed-in account is
# spent" and "the account could not be trusted" wait, holding the task.
ACCOUNT_HELPER="$SCRIPT_DIR/moe-account-lease.mjs"
ACCOUNT_SAMPLE_FILE="$SECURE_TEMP_DIR/account-sample.json"
ACCOUNT_SETTINGS_FILE="$SECURE_TEMP_DIR/account-settings.json"
ACCOUNT_LEASED_ID=""
ACCOUNT_LEASED_DIR=""
ACCOUNT_PREV_ID=""
ACCOUNT_SAMPLE_SENT=""
ACCOUNT_SAMPLE_REFUSED=false
# The last run's sample has a window claude reported `rejected`: claude stopped
# at the account's usage limit, whatever the run's exit code (an interactive
# seat's moe-account-switch /exit is exit 0). Set by report_account_sample.
ACCOUNT_LIMIT_HIT=false
ACCOUNT_RELAUNCH=false
ACCOUNT_LAST_FAILED=""
ACCOUNT_ARGS=()

# printf, not echo -e: a reason from the daemon is printed as is.
account_say() { printf '%b[account] %b%s\n' "${2:-$YELLOW}" "$NC" "$1"; }

clear_account_lease() {
    ACCOUNT_LEASED_ID=""
    ACCOUNT_LEASED_DIR=""
    ACCOUNT_SAMPLE_SENT=""
    ACCOUNT_LIMIT_HIT=false
    ACCOUNT_ARGS=()
    rm -f "$ACCOUNT_SAMPLE_FILE" 2>/dev/null || true
}

# announce_account_untrusted ACCOUNT_ID REASON: best-effort #general line, the
# announce_push_failure pattern. Never the config directory: no account folder
# may reach the daemon.
announce_account_untrusted() {
    local rpc_args
    local msg="@governors $WORKER_ID: MOE_ACCOUNT_UNTRUSTED - account $1 does not trust project $PROJECT and Moe could not grant it ($2). The interactive seat waits instead of parking at Claude's folder-trust dialog. Fix: start claude once in $PROJECT under that account's folder (claude-accounts/$1) and accept the trust dialog."
    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
        rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
            "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$msg" 2>/dev/null || true)
        moe_rpc chat_send "$rpc_args" > /dev/null 2>&1 || true
    fi
    return 0
}

# Before an interactive Codex launch. In a folder its login does not trust, Codex's
# TUI asks first, also with --yolo, and starts no session until someone answers. Its
# full-screen question hides this console line, so #governors gets the same fact.
# Moe never answers for the user and never writes trust into a Codex account.
# agent_git_exec gives the check the launch's own CODEX_HOME.
warn_codex_folder_trust() {
    local folder="${CLI_ROOT:-$PROJECT}" who="The default Codex login" trust fact rpc_args
    trust=$(agent_git_exec "$NODE_CMD" "$ACCOUNT_HELPER" codex-trust "$folder" "$COMMAND_BIN" "${COMMAND_ARGV[@]}" 2>/dev/null) || trust=""
    if [ "$trust" = trusted ]; then return 0; fi
    if [ "$trust" != untrusted ]; then
        printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "Could not check whether Codex trusts $folder. If it does not, Codex asks in this terminal before the session starts."
        return 0
    fi
    if [ -n "$ACCOUNT_LEASED_ID" ]; then who="Account $ACCOUNT_LEASED_ID"; fi
    fact="$who does not trust $folder. Codex asks about this folder, and the seat starts no session until someone answers in its terminal."
    printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "MOE_CODEX_FOLDER_UNTRUSTED: $fact"
    rpc_args=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':'governors','workerId':sys.argv[1],'content':sys.argv[2]}))" \
        "$WORKER_ID" "@governors $WORKER_ID: MOE_CODEX_FOLDER_UNTRUSTED - $fact" 2>/dev/null || true)
    moe_rpc chat_send "$rpc_args" > /dev/null 2>&1 || true
}

# Sets ACCOUNT_LEASED_ID and ACCOUNT_LEASED_DIR, or leaves them empty to launch
# unrotated. moe-account-lease.mjs reads the reply and maps the directory to
# this machine (a Windows path becomes its /mnt form under WSL).
get_account_lease() {
    local gate reply pick kind f1 f2 f3 rest why trust trust_sec trust_why escalated=" "
    ACCOUNT_LEASE_WAITED=false
    if [ ! -f "$ACCOUNT_HELPER" ]; then
        if [ "$CLI_TYPE" = codex ]; then account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE - account helper missing, refusing to guess the Codex login."; exit 1; fi
        account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE (moe-account-lease.mjs is missing next to this wrapper) - launching without rotation."
        return 0
    fi
    gate=$("$NODE_CMD" "$ACCOUNT_HELPER" gate "$CLI_TYPE" 2>/dev/null) || gate=""
    case "$gate" in
        go) ;;
        off) return 0 ;;
        skip$'\t'*) account_say "${gate#*$'\t'}"; return 0 ;;
        *)
            if [ "$CLI_TYPE" = codex ]; then account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE - account helper failed, refusing to guess the Codex login."; exit 1; fi
            account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE (the account helper failed) - launching without rotation."; return 0 ;;
    esac
    while true; do
        local lease_args="{\"workerId\":\"$WORKER_ID\"}"
        if [ "$CLI_TYPE" = codex ]; then lease_args="{\"workerId\":\"$WORKER_ID\",\"provider\":\"codex\"}"; fi
        reply=$(moe_rpc lease_account "$lease_args" 2>/dev/null) || reply=""
        pick=$(printf '%s' "$reply" | "$NODE_CMD" "$ACCOUNT_HELPER" pick "$CLI_TYPE" 2>/dev/null) || pick=""
        IFS=$'\t' read -r kind f1 f2 f3 <<< "$pick" || true
        rest=""
        case "$pick" in *$'\t'*) rest="${pick#*$'\t'}" ;; esac
        if [ "$kind" = leased ] && [ -n "$f1" ] && [ -n "$f3" ]; then
            # The real launch leases again with its task's launch directory.
            [ "${1:-}" != before-claim ] || return 0
            if [ -n "$ACCOUNT_PREV_ID" ] && [ "$ACCOUNT_PREV_ID" != "$f1" ]; then
                account_say "MOE_ACCOUNT_SWITCHED from=$ACCOUNT_PREV_ID to=$f1"
            fi
            ACCOUNT_PREV_ID="$f1"
            ACCOUNT_LEASED_ID="$f1"
            ACCOUNT_LEASED_DIR="$f3"
            if [ "$f2" = "?" ]; then f2=unknown; else f2="$f2%"; fi
            account_say "MOE_ACCOUNT_LEASED account=$f1 usage=$f2" "$GREEN"
            # Only the TUI asks "Do you trust the files in this folder?"; claude
            # runs after `cd "${CLI_ROOT:-$PROJECT}"`, the launch directory (W is passed as launchDir).
            [ "$CLI_TYPE" = claude ] && [ "$CLAUDE_INTERACTIVE" = true ] || return 0
            trust=$("$NODE_CMD" "$ACCOUNT_HELPER" trust "$f3" "$PROJECT" ${CLI_ROOT:+"$CLI_ROOT"} 2>/dev/null) || trust=""
            case "$trust" in
                trusted) return 0 ;;
                granted) account_say "MOE_ACCOUNT_TRUST_GRANTED account=$f1 project=$PROJECT" "$GREEN"; return 0 ;;
                refused$'\t'*$'\t'*) ;;
                *)
                    clear_account_lease
                    account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE (the account helper failed) - launching without rotation."
                    return 0
                    ;;
            esac
            IFS=$'\t' read -r _ trust_sec trust_why <<< "$trust" || true
            case "$trust_sec" in ''|*[!0-9]*) trust_sec=300 ;; esac
            [ "$trust_sec" -ge 1 ] || trust_sec=300
            clear_account_lease
            account_say "MOE_ACCOUNT_UNTRUSTED account=$f1 project=$PROJECT ($trust_why) - not launching into Claude's folder-trust dialog; retry in ${trust_sec}s, the held task stays held. (Ctrl+C to stop)"
            case "$escalated" in
                *" $f1 "*) ;;
                *) escalated="$escalated$f1 "; announce_account_untrusted "$f1" "$trust_why" ;;
            esac
            ACCOUNT_LEASE_WAITED=true
            idle_wait "$trust_sec"
            continue
        fi
        if [ "$kind" = wait ] && [ -n "$f2" ]; then
            case "$f1" in ''|*[!0-9]*) f1=60 ;; esac
            [ "$f1" -ge 1 ] || f1=60
            if [ "${1:-}" = before-claim ]; then
                account_say "MOE_ACCOUNT_WAIT next_reset=$f2 - no task claimed; checking on the next task poll."
                return 0
            fi
            if [ "$f2" = check-Codex-sign-in ]; then
                account_say "MOE_ACCOUNT_WAIT - check Codex sign-in in Accounts. Retrying in ${f1}s."
            else
                account_say "MOE_ACCOUNT_WAIT retry_in=${f1}s next_reset=$f2 - every signed-in account is spent; the held task stays held. (Ctrl+C to stop)"
            fi
            ACCOUNT_LEASE_WAITED=true
            idle_wait "$f1"
            continue
        fi
        if [ "$kind" = off ]; then
            [ -z "$rest" ] || account_say "$rest"
            return 0
        fi
        why="the account helper failed"
        if [ "$kind" = unavailable ] && [ -n "$rest" ]; then why="$rest"; fi
        if [ "$CLI_TYPE" = codex ]; then
            account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE ($why). Check the daemon version or set MOE_ACCOUNT_ROTATION=off for personal Codex."
            exit 1
        fi
        account_say "MOE_ACCOUNT_LEASE_UNAVAILABLE ($why) - launching without rotation."
        return 0
    done
}

claim_for_launch() {
    CLAIM_RESULT=$(moe_rpc claim_next_task "$CLAIM_ITER_JSON" 2>/dev/null || echo "")
    # Task text can also mention accountWait. Only a top-level true signals a wait.
    if [[ "$CLAIM_RESULT" == *'"accountWait"'* ]] && $PYTHON_CMD -c 'import json,sys; sys.exit(json.load(sys.stdin).get("accountWait") is not True)' <<< "$CLAIM_RESULT" 2>/dev/null; then
        get_account_lease before-claim
    fi
}

# After a lease that WAITED (every account spent, or an untrusted account), the
# attempt pre-flight pinned before the wait may be gone: a release during the
# wait (the REVIEW self-heal, a governor) closes it and a peer's claim
# supersedes it. A CLI launched then carries the pre-wait prompt and a pin the
# proxy stamps on every fenced call, so each is refused ATTEMPT_SUPERSEDED
# (task-a7d02ec3). 0: launch as before (no wait, nothing pinned, or the pin is
# still this seat's current attempt). 1: launch nothing; this session's
# live-session marker is dropped, the resume attempt given back, and the caller
# re-runs pre-flight at once (ACCOUNT_RELAUNCH skips the poll sleep) for a
# fresh claim, context and pin. Twin: Test-MoeAccountWaitAttempt.
account_wait_recheck() {
    local detail
    [ "${ACCOUNT_LEASE_WAITED:-false}" = true ] || return 0
    { [ -n "${MOE_ATTEMPT_ID:-}" ] && [ -n "${MOE_ATTEMPT_GENERATION:-}" ]; } || return 0
    if detail=$(moe_attempt_read "$MOE_ATTEMPT_ID" "$MOE_ATTEMPT_GENERATION" 2>&1 >/dev/null); then return 0; fi
    account_say "MOE_ACCOUNT_WAIT_STALE_ATTEMPT task=$PREFLIGHT_TASK_ID attempt=$MOE_ATTEMPT_ID generation=$MOE_ATTEMPT_GENERATION (${detail:-attempt not current}) - the claim ended while this seat waited for an account; not launching the pre-wait prompt, re-running pre-flight now."
    live_marker_remove "$PREFLIGHT_TASK_ID" || true
    clear_account_lease
    if [ "${RESUME_ATTEMPTS:-0}" -gt 0 ]; then RESUME_ATTEMPTS=$((RESUME_ATTEMPTS - 1)); fi
    ACCOUNT_RELAUNCH=true
    return 1
}

# Unlike the CLI-only hooks, this applies to the wrapper and all its children.
disable_seat_fsmonitor() {
    local count=${GIT_CONFIG_COUNT:-0} key value
    # Bound the decimal before arithmetic and leave room for both Git entries.
    [[ $count =~ ^0*([0-9]{1,10})$ ]] || return 1
    count=$((10#${BASH_REMATCH[1]}))
    [ "$count" -le 2147483645 ] || return 1
    if [ "$count" -gt 0 ]; then
        # An exec reload inherits the previous pass's export.
        key=GIT_CONFIG_KEY_$((count - 1))
        value=GIT_CONFIG_VALUE_$((count - 1))
        if [ "${!key}" = core.fsmonitor ] && [ "${!value}" = false ]; then return 0; fi
    fi
    export "GIT_CONFIG_KEY_$count=core.fsmonitor" "GIT_CONFIG_VALUE_$count=false" GIT_CONFIG_COUNT=$((count + 1))
}

# The guard program runs from a function, not inside $( ): macOS /bin/bash 3.2 cannot parse a quoted heredoc inside $( ).
agent_git_guard_node() { # $1 = the git the program runs
    "$NODE_CMD" - "$PROJECT" "$SECURE_TEMP_DIR" "$1" <<'MOE_GIT_GUARD_JS'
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
MOE_GIT_GUARD_JS
}

# Process-scoped Git hooks: the wrapper and its sidecars never inherit this overlay.
prepare_agent_git_guard() {
    local entry guard_git=git
    # Under MOE_RUNTIME_PROTECTED=1 the program gets git's absolute path, from an absolute PATH entry outside the
    # project (task-52555102).
    if [ "$RUNTIME_PROTECTED" = 1 ]; then
        guard_git=$(protected_path_lookup git "$(normalize_path "$PROJECT")" .exe) || return 1
    fi
    AGENT_GIT_GUARD_ROOT=$(agent_git_guard_node "$guard_git") || return 1
    AGENT_GIT_GUARD_ENV=()
    [ -n "$AGENT_GIT_GUARD_ROOT" ] || return 0
    while IFS= read -r -d '' entry; do AGENT_GIT_GUARD_ENV+=("$entry"); done < "$AGENT_GIT_GUARD_ROOT/env"
    [ ${#AGENT_GIT_GUARD_ENV[@]} -eq 3 ]
}

prepare_moe_tool_shell() {
    local base node node_dir reason
    base=$([ -n "$SECURE_TEMP_DIR" ] && cd -- "$SECURE_TEMP_DIR" 2>/dev/null && pwd -P) || base=""
    if [ "$RUNTIME_PROTECTED" = 1 ] && ! base=$(protected_trusted_dir "$base" "$PROJECT"); then
        base=$(protected_trusted_dir "$(normalize_path "$HOME")" "$PROJECT") &&
            mkdir -p -- "$base/.moe" 2>/dev/null &&
            base=$(protected_trusted_dir "$base/.moe" "$PROJECT") || base=""
    fi
    case "$base" in *:*) base="";; esac
    node=$(normalize_path "${NODE_EXECUTABLE:-}")
    if [ ! -r "$SCRIPT_DIR/moe-tool.mjs" ]; then
        reason="moe-tool.mjs is missing"
    elif [[ "$node" != */* ]] || ! node_dir=$(cd -- "${node%/*}/" 2>/dev/null && pwd -P); then
        reason="cannot resolve node"
    elif [ -z "$base" ]; then
        reason="no usable temporary directory"
    elif MOE_TOOL_SHELL_DIR=$(mktemp -d "${base%/}/moe-tool.XXXXXX" 2>/dev/null) &&
        { printf '%s\n' '#!/bin/sh' 'exec "$MOE_TOOL_NODE" "$MOE_TOOL_SCRIPT" "$@"' > "$MOE_TOOL_SHELL_DIR/moe-tool" &&
            chmod 700 "$MOE_TOOL_SHELL_DIR/moe-tool"; } 2>/dev/null; then
        MOE_TOOL_SHELL_NODE="${node_dir%/}/${node##*/}"
        return 0
    else
        reason="cannot write the start file"
        remove_moe_tool_shell
    fi
    printf '[WARN] MOE_TOOL_SHELL_UNAVAILABLE: %s; this CLI starts without the moe-tool command\n' "$reason" >&2
}

agent_git_exec() (
    if [ "${CLI_TYPE:-}" = codex ] && [ -n "${ACCOUNT_LEASED_ID:-}" ]; then
        export CODEX_HOME="$ACCOUNT_LEASED_DIR"
        unset CODEX_API_KEY OPENAI_API_KEY CODEX_ACCESS_TOKEN CODEX_AUTH_TOKEN OPENAI_BASE_URL CODEX_SQLITE_HOME CODEX_THREAD_ID
    fi
    if [ ${#AGENT_GIT_GUARD_ENV[@]} -gt 0 ]; then export "${AGENT_GIT_GUARD_ENV[@]}"; fi
    if [ -n "${MOE_TOOL_SHELL_DIR:-}" ]; then
        export PATH="${PATH:+$PATH:}$MOE_TOOL_SHELL_DIR" MOE_TOOL_NODE="$MOE_TOOL_SHELL_NODE" MOE_TOOL_SCRIPT="$SCRIPT_DIR/moe-tool.mjs"
    fi
    exec "$@"
)

# Runs inside the CLI's subshell, so the account's directory and the removed
# token variables never reach this wrapper's own environment.
apply_account_env() {
    [ -n "$ACCOUNT_LEASED_ID" ] || return 0
    export CLAUDE_CONFIG_DIR="$ACCOUNT_LEASED_DIR" MOE_ACCOUNT_ID="$ACCOUNT_LEASED_ID" MOE_ACCOUNT_SAMPLE_FILE="$ACCOUNT_SAMPLE_FILE"
    # TOKEN_ENV and PROVIDER_ENV in moe-account-lease.mjs: a token outranks the
    # account's login, and the gate already stood down for a set provider switch.
    unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN \
        CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY
}

# Sends the latest usage sample (written by the stream parser, the statusline,
# or moe-account-switch when claude stopped at the limit) once and sets
# ACCOUNT_SAMPLE_REFUSED and ACCOUNT_LIMIT_HIT from it. Returns 1 only when
# the daemon did not take it.
report_account_sample() {
    local body args out
    ACCOUNT_SAMPLE_REFUSED=false
    ACCOUNT_LIMIT_HIT=false
    [ -n "$ACCOUNT_LEASED_ID" ] && [ -s "$ACCOUNT_SAMPLE_FILE" ] || return 0
    body=$(cat "$ACCOUNT_SAMPLE_FILE" 2>/dev/null) || return 0
    out=$(PYTHONIOENCODING=utf-8 $PYTHON_CMD -c '
import json, sys
s = json.loads(sys.stdin.read())
if not isinstance(s, dict) or s.get("accountId") != sys.argv[2]:
    sys.exit(1)
w = s.get("windows")
w = w if isinstance(w, dict) else {}
print(json.dumps({"workerId": sys.argv[1], "accountId": sys.argv[2], "windows": w, "refused": s.get("refused") is True}))
if any(isinstance(v, dict) and v.get("status") == "rejected" for v in w.values()):
    print("limit")
' "$WORKER_ID" "$ACCOUNT_LEASED_ID" <<< "$body" 2>/dev/null) || return 0
    out=${out//$'\r'/}
    args=${out%%$'\n'*}
    case "$out" in *$'\n'limit) ACCOUNT_LIMIT_HIT=true ;; esac
    case "$args" in *'"refused": true}') ACCOUNT_SAMPLE_REFUSED=true ;; esac
    [ "$body" != "$ACCOUNT_SAMPLE_SENT" ] || return 0
    moe_rpc report_account_usage "$args" >/dev/null 2>&1 || return 1
    ACCOUNT_SAMPLE_SENT="$body"
}

# After a leased run: report its last usage sample, then ask whether the run
# failed because of its account. A refusal needs both signals (the CLI said the
# account is spent, and the run failed); any other failure checks the account's
# sign-in. A run claude stopped at the limit (a `rejected` window,
# ACCOUNT_LIMIT_HIT) failed whatever its exit code: moe-account-switch ends that
# interactive session with /exit, exit 0 (measured 2026-11-20: five such exits
# paused auto-resume, idle for 2.5 h after the limit reset). Once the daemon has
# answered, the account is parked, so the relaunch
# is immediate and lands on the next one (ACCOUNT_RELAUNCH). An unanswered
# report, or the account the previous account relaunch moved away from failing
# again (a daemon that hands it back would otherwise relaunch with no backoff
# forever), falls through to the launch-failure classes.
account_after_exit() {
    local reported=true state=""
    [ -n "$ACCOUNT_LEASED_ID" ] || return 0
    if [ "$CLI_TYPE" = codex ]; then
        state=$("$NODE_CMD" "$ACCOUNT_HELPER" codex-sample "$ACCOUNT_LEASED_ID" "$ACCOUNT_LEASED_DIR" "$ACCOUNT_SAMPLE_FILE" "$COMMAND_BIN" "${COMMAND_ARGV[@]}" 2>/dev/null) || state=""
    fi
    report_account_sample || reported=false
    if [ "$CLI_TYPE" = codex ] && [ "$ACCOUNT_SAMPLE_REFUSED" = true ]; then ACCOUNT_LIMIT_HIT=true; fi
    if [ "$1" = 0 ] && [ "$ACCOUNT_LIMIT_HIT" != true ] && [ "$state" != signed_out ] && [ "$state" != other ]; then
        ACCOUNT_LAST_FAILED=""
        return 0
    fi
    [ "$ACCOUNT_LEASED_ID" != "$ACCOUNT_LAST_FAILED" ] || return 0
    if [ "$ACCOUNT_SAMPLE_REFUSED" = true ] && [ "$reported" = true ]; then
        account_say "MOE_ACCOUNT_REFUSED account=$ACCOUNT_LEASED_ID exit=$1 - relaunching on the next account; the held task stays held."
        ACCOUNT_RELAUNCH=true
        return 0
    fi
    if [ "$CLI_TYPE" = claude ]; then
        [ "$1" != 0 ] || return 0
        state=$("$NODE_CMD" "$ACCOUNT_HELPER" signin-state "$ACCOUNT_LEASED_DIR" "$COMMAND_BIN" "${COMMAND_ARGV[@]}" 2>/dev/null) || state=""
    fi
    case "$state" in signed_out|other) ;; *) return 0 ;; esac
    moe_rpc report_account_usage "{\"workerId\":\"$WORKER_ID\",\"accountId\":\"$ACCOUNT_LEASED_ID\",\"signIn\":\"$state\"}" >/dev/null 2>&1 || return 0
    account_say "MOE_ACCOUNT_SIGNED_OUT account=$ACCOUNT_LEASED_ID state=$state - relaunching on the next account; the held task stays held."
    ACCOUNT_RELAUNCH=true
}

# --- Verified-local seat VM (CQ-M07m3) ---------------------------------------
AGENT_SEAT_CLI="$SCRIPT_DIR/local-runner/agent-seat.mjs"
if [ -n "${MOE_AGENT_SEAT_PATH:-}" ]; then
    if [ "$RUNTIME_PROTECTED" = 1 ]; then
        echo '[WARN] MOE_VERIFIED_LOCAL_SEAT_PATH_IGNORED: MOE_AGENT_SEAT_PATH is ignored under MOE_RUNTIME_PROTECTED=1; only the bundled local-runner/agent-seat.mjs runs.' >&2
    else AGENT_SEAT_CLI="$MOE_AGENT_SEAT_PATH"; fi
fi
SEAT_VM_INSTANCE=""

# --- Verified-local check dispatch (CQ-M07r) ---------------------------------
# Under the strong profile a worktree completion's L6 runs the task's owed checks
# in check VMs: the bundled local-runner/check-dispatch.mjs on the frozen candidate
# commit (tree M, sole parent B), never the qualityGate on this host.
# MOE_CHECK_DISPATCH_PATH overrides that CLI only without MOE_RUNTIME_PROTECTED=1.
# Only fixed codes and a fullmatched environment id leave its reply, and its stderr
# is discarded. CQ-M07s ports this block to moe-agent.ps1.
CHECK_DISPATCH_GRACE_SEC=120
CHECK_DISPATCH_PID=""
CHECK_DISPATCH_TERMED=""
CHECK_DISPATCH_CODE=""
resolve_check_dispatch_cli() {
    CHECK_DISPATCH_CLI="$SCRIPT_DIR/local-runner/check-dispatch.mjs"
    [ -n "${MOE_CHECK_DISPATCH_PATH:-}" ] || return 0
    if [ "$RUNTIME_PROTECTED" = 1 ]; then
        echo '[WARN] MOE_CHECK_DISPATCH_PATH_IGNORED: MOE_CHECK_DISPATCH_PATH is ignored under MOE_RUNTIME_PROTECTED=1; only the bundled local-runner/check-dispatch.mjs runs.' >&2
    else CHECK_DISPATCH_CLI="$MOE_CHECK_DISPATCH_PATH"; fi
    return 0
}
resolve_check_dispatch_cli
# check_dispatch_verdict OUT RC TASK CANDIDATE -- one line from the dispatch's
# reply file OUT and its exit RC: PASS, or the fixed code that refuses it, plus
# ` environment=<id>` for a stop naming a well-formed one. A stop or a code beats
# exit 0, and nothing else from the reply is ever printed.
check_dispatch_verdict() {
    $PYTHON_CMD -c 'import json,re,sys
out,rc,task,cand=sys.argv[1:5]
FIXED="[A-Z][A-Z0-9_]{0,63}"; BAD="MOE_CHECK_DISPATCH_REPLY_INVALID"
def verdict():
    try:
        with open(out,"rb") as f: raw=f.read(1048577)
    except FileNotFoundError: return "MOE_CHECK_DISPATCH_NO_REPORT"
    if not raw: return "MOE_CHECK_DISPATCH_NO_REPORT"
    if len(raw)>1048576: return BAD
    try: text=raw.decode("utf-8")
    except UnicodeDecodeError: return BAD
    if text.endswith("\n"): text=text[:-1]
    if "\n" in text or "\r" in text: return BAD
    try: d=json.loads(text)
    except Exception: return BAD
    if not isinstance(d,dict): return BAD
    if "stopped" in d:
        s=d["stopped"]; c=s.get("code") if isinstance(s,dict) else None
        if not (isinstance(c,str) and re.fullmatch(FIXED,c)): return BAD
        e=s.get("environment")
        return c+" environment="+e if isinstance(e,str) and re.fullmatch("moe-local-vm-v1:[0-9a-f]{64}",e) else c
    if "code" in d:
        c=d["code"]
        return c if isinstance(c,str) and re.fullmatch(FIXED,c) else BAD
    if d.get("taskId")!=task or d.get("candidateId")!=cand or not isinstance(d.get("results"),list): return BAD
    if rc!="0": return "MOE_CHECK_DISPATCH_NOT_PASSED"
    return "PASS" if d["results"] else BAD
print(verdict())' "$1" "$2" "$3" "$4"
}
# stop_check_dispatch -- TERM the running dispatch's own process group once, give
# it CHECK_DISPATCH_GRACE_SEC to delete its VM, then KILL the group while the job
# still runs. Only the recorded job is signalled, and only while this shell's job
# table lists it. The pid is cleared last, so the EXIT trap of a wrapper stopped
# mid-stop still finishes it, without a second TERM: check-dispatch.mjs handles
# one, and a second would end its VM deletion. A job that outlives the KILL is
# never waited on (an unconditional wait can strand the wrapper).
stop_check_dispatch() {
    [ -n "${CHECK_DISPATCH_PID:-}" ] || return 0
    local pid="$CHECK_DISPATCH_PID" n=0
    if heartbeat_sidecar_running "$pid" && [ "${CHECK_DISPATCH_TERMED:-}" != "$pid" ]; then
        CHECK_DISPATCH_TERMED="$pid"; kill -TERM -- "-$pid" 2>/dev/null || true
    fi
    while heartbeat_sidecar_running "$pid" && [ "$n" -lt "$CHECK_DISPATCH_GRACE_SEC" ]; do sleep 1; n=$((n + 1)); done
    if heartbeat_sidecar_running "$pid"; then
        kill -KILL -- "-$pid" 2>/dev/null || true
        n=0; while heartbeat_sidecar_running "$pid" && [ "$n" -lt 5 ]; do sleep 1; n=$((n + 1)); done
    fi
    heartbeat_sidecar_running "$pid" || wait "$pid" 2>/dev/null || true
    CHECK_DISPATCH_PID=""; CHECK_DISPATCH_TERMED=""
}
# run_check_dispatch -- L6 under the strong profile: check-dispatch.mjs on
# FROZEN_COMMIT for LAND_TASK_ID, whose report must name FROZEN_CANDIDATE_ID. 0
# only on PASS. Otherwise 1 with CHECK_DISPATCH_CODE set and, after the project-top
# refusal, one `[WARN] MOE_CHECK_DISPATCH_REFUSED: <verdict>` line. It never runs
# the qualityGate or records a CheckRun: the dispatch records its own over /runner.
# The bound:
# - MOE_CHECK_DISPATCH_TIMEOUT_SEC, default 3600 s = check-dispatch.mjs's
#   CHECK_BUDGET_MS, so one full-budget check fits; the 120 s TERM grace comes on top.
# - A gated worktree completion runs at most 2 rounds, so L3-L14 hold the
#   git-land-<target> lease for up to about 2 x 3720 s (2 h 4 min) plus Git work.
# - This project's git-land-moe-work-2026-10-24 maxLeaseMs is 7200000 (2 h; an
#   undeclared id gets 24 h), so only a second full-budget round can outlive the
#   lease. The daemon then force-releases it, and the round's CAS (the ref update
#   from B, or the non-forced push) still refuses a moved target: the worst case is
#   MOE_COMMIT_FAILED_REF_CONTENTION and an unlanded 'contention', never a wrong landing.
# - MOE_LAND_LEASE_WAIT_SEC (default 1800) bounds only the acquire wait, never the hold.
run_check_dispatch() {
    local out="$SECURE_TEMP_DIR/check-dispatch.out" ms limit n=0 rc=0 verdict
    CHECK_DISPATCH_CODE=""
    if [ -n "${MOE_REL:-}" ]; then
        echo "[WARN] MOE_WORKTREE_PROJECT_NOT_TOP: a worktree-mode qualityGate needs the project at the repository top; refusing branch commit." >&2
        CHECK_DISPATCH_CODE=MOE_WORKTREE_PROJECT_NOT_TOP; return 1
    fi
    if ! ms=$(land_lease_budget "${MOE_CHECK_DISPATCH_TIMEOUT_SEC:-3600}"); then verdict=MOE_CHECK_DISPATCH_TIMEOUT_INVALID
    elif [ -z "${NODE_CMD:-}" ] || [ ! -f "${CHECK_DISPATCH_CLI:-}" ]; then verdict=MOE_CHECK_DISPATCH_UNAVAILABLE
    else
        echo -e "$BLUE Post-flight: owed checks in check VMs: task $LAND_TASK_ID candidate $FROZEN_CANDIDATE_ID$NC"
        set -m
        (unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
         exec "$NODE_CMD" "$CHECK_DISPATCH_CLI" --project "$PROJECT" --task "$LAND_TASK_ID" --commit "$FROZEN_COMMIT") </dev/null >"$out" 2>/dev/null &
        CHECK_DISPATCH_PID=$!
        set +m
        limit=$(( (ms + 999) / 1000 ))
        while heartbeat_sidecar_running "$CHECK_DISPATCH_PID" && [ "$n" -lt "$limit" ]; do sleep 1; n=$((n + 1)); done
        if heartbeat_sidecar_running "$CHECK_DISPATCH_PID"; then
            stop_check_dispatch; verdict=MOE_CHECK_DISPATCH_TIMEOUT
        else
            wait "$CHECK_DISPATCH_PID" || rc=$?
            CHECK_DISPATCH_PID=""
            verdict=$(check_dispatch_verdict "$out" "$rc" "$LAND_TASK_ID" "$FROZEN_CANDIDATE_ID" 2>/dev/null) && [ -n "$verdict" ] \
                || verdict=MOE_CHECK_DISPATCH_REPLY_INVALID
        fi
        rm -f "$out"
    fi
    if [ "$verdict" = PASS ]; then
        echo -e "$GREEN[OK]$NC check VMs passed every owed check of candidate $FROZEN_CANDIDATE_ID."
        return 0
    fi
    CHECK_DISPATCH_CODE="$verdict"
    echo "[WARN] MOE_CHECK_DISPATCH_REFUSED: $verdict" >&2
    return 1
}

# --- Verified-local seat VM (CQ-M07m3), continued ----------------------------
seat_cli() (
    unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY
    exec "$NODE_CMD" "$AGENT_SEAT_CLI" "$@"
)
# Only fixed codes cross the diagnostic boundary; never echo arbitrary child text.
seat_result_code() {
    $PYTHON_CMD -c 'import json,re,sys
try: c=json.load(sys.stdin).get("code", "")
except Exception: c=""
print(c if isinstance(c,str) and re.fullmatch("[A-Z][A-Z0-9_]{0,63}",c) else "exit "+sys.argv[1])' "$1"
}
seat_vm_start() {
    local reply rc=0 instance=""
    wt_defer_signals
    reply=$(seat_cli seat-start --project "$PROJECT" --worker "$WORKER_ID" --runner "$MOE_PROCESS_STARTED_AT" --host "$MOE_HOST") || rc=$?
    if [ "$rc" = 0 ]; then
        instance=$($PYTHON_CMD -c 'import json,re,sys
d=json.load(sys.stdin); i=d.get("instance")
if d.get("ok") is True and isinstance(i,str) and re.fullmatch("moe-vm-[0-9a-f]{20}",i): print(i)' 2>/dev/null <<< "$reply") || instance=""
    fi
    SEAT_VM_INSTANCE="$instance"
    SEAT_START_CODE=$(seat_result_code "$rc" <<< "$reply") || SEAT_START_CODE="exit $rc"
    wt_release_signals
    if [ -n "$instance" ]; then echo "[seat] started $instance"; return 0; fi
    [ "$rc" != 0 ] || rc=1
    return "$rc"
}
seat_vm_stop() {
    [ -n "${SEAT_VM_INSTANCE:-}" ] || return 0
    local instance="$SEAT_VM_INSTANCE" out="$SECURE_TEMP_DIR/seat-stop.json" pid n=0 rc=0 reply code
    SEAT_VM_INSTANCE=""
    seat_cli seat-stop --project "$PROJECT" --worker "$WORKER_ID" --runner "$MOE_PROCESS_STARTED_AT" --host "$MOE_HOST" --instance "$instance" > "$out" &
    pid=$!
    while heartbeat_sidecar_running "$pid"; do
        if [ "$n" -ge 120 ]; then echo "[WARN] MOE_SEAT_STOP_TIMEOUT: instance=$instance" >&2; return 0; fi
        sleep 1; n=$((n + 1))
    done
    wait "$pid" || rc=$?
    reply=$(cat "$out" 2>/dev/null) || reply=""; rm -f "$out"
    if [ "$rc" = 0 ] && $PYTHON_CMD -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("ok") is True else 1)' 2>/dev/null <<< "$reply"; then
        echo "[seat] stopped $instance"
    else
        code=$(seat_result_code "$rc" <<< "$reply") || code="exit $rc"
        echo "[WARN] MOE_SEAT_STOP_FAILED: $code instance=$instance" >&2
    fi
    return 0
}
seat_credential_json() {
    $PYTHON_CMD -c 'import json,sys; v=sys.stdin.read(); sys.exit(3) if not v else print(json.dumps({"name":sys.argv[1],"value":v}))' "$1"
}
seat_credential_stream() {
    if [ "$CLI_TYPE" = codex ]; then
        if [ -n "${OPENAI_API_KEY:-}" ]; then
            builtin printf %s "$OPENAI_API_KEY" | seat_credential_json OPENAI_API_KEY
        else builtin printf %s "${CODEX_API_KEY:-}" | seat_credential_json CODEX_API_KEY; fi
    else
        (set -o pipefail; "$NODE_CMD" "$ACCOUNT_HELPER" vm-credential "$ACCOUNT_LEASED_ID" "$ACCOUNT_LEASED_DIR" "$COMMAND_BIN" "${COMMAND_ARGV[@]}" 2>/dev/null \
            | seat_credential_json CLAUDE_CODE_OAUTH_TOKEN)
    fi
}
seat_credential_announce() {
    local args
    args=$($PYTHON_CMD -c 'import json,sys; print(json.dumps(dict(channel=sys.argv[1],workerId=sys.argv[2],content=sys.argv[3])))' \
        "${GENERAL_CHANNEL_ID:-general}" "$WORKER_ID" "@governors $WORKER_ID: MOE_VM_CREDENTIAL_UNAVAILABLE - $1" 2>/dev/null) || return 0
    moe_rpc chat_send "$args" >/dev/null 2>&1 || true
}
# A VM job gets only the access token, never the refresh token, so the job
# cannot outlive that token. Claude renews only in the token's last 5 minutes,
# so a token with less than an hour left waits for that window instead of
# starting a job that would die partway.
VM_JOB_MIN_TOKEN_SEC=3600
# Wait outside launch timing. Re-lease and recheck the pinned attempt after each
# wait, just like the account loop: a released task must never launch stale.
# vm-credential-state never prints a credential, so its reply may be logged.
seat_wait_credential() {
    local escalated=' ' account sec state reason iso left
    sec=$("$NODE_CMD" "$ACCOUNT_HELPER" retry-sec 2>/dev/null) || sec=300
    case "$sec" in ''|*[!0-9]*) sec=300 ;; esac
    [ "$sec" -ge 1 ] || sec=300
    while :; do
        reason=no-lease
        if [ -n "$ACCOUNT_LEASED_ID" ]; then
            state=$("$NODE_CMD" "$ACCOUNT_HELPER" vm-credential-state "$ACCOUNT_LEASED_ID" "$ACCOUNT_LEASED_DIR" "$COMMAND_BIN" "${COMMAND_ARGV[@]}" 2>/dev/null) || state=""
            case "$state" in
                minted) echo "[seat] VM credential account=$ACCOUNT_LEASED_ID source=minted"; return 0 ;;
                signin$'\t'*)
                    iso="${state#signin$'\t'}"; left=""; reason=unknown
                    if [[ $iso =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]]; then
                        left=$($PYTHON_CMD -c 'import sys,datetime as d; u=d.timezone.utc; print(int((d.datetime.strptime(sys.argv[1],"%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=u)-d.datetime.now(u)).total_seconds()))' "$iso" 2>/dev/null) || left=""
                    fi
                    if [[ $left =~ ^-?[0-9]+$ ]]; then
                        if [ "$left" -ge "$VM_JOB_MIN_TOKEN_SEC" ]; then
                            echo "[seat] VM credential account=$ACCOUNT_LEASED_ID source=signin expires=$iso"; return 0
                        fi
                        reason=short-life
                    fi ;;
                unavailable$'\t'*) reason="${state#unavailable$'\t'}" ;;
                *) reason=unknown ;;
            esac
        fi
        [[ $reason =~ ^[a-z][a-z-]{0,31}$ ]] || reason=unknown
        account="${ACCOUNT_LEASED_ID:-none}"
        echo "[WARN] MOE_VM_CREDENTIAL_UNAVAILABLE account=$account reason=$reason; retrying in ${sec}s (Ctrl+C to stop)"
        case "$escalated" in *" $account "*) ;; *)
            escalated="$escalated$account "
            seat_credential_announce "account=$account reason=$reason; sign the account in again on this host (Accounts tab, or 'accounts login <id>'), or set an optional VM token ('accounts vm-token <id>'). The task stays held." ;;
        esac
        idle_wait "$sec"
        ACCOUNT_LEASE_WAITED=true; account_wait_recheck || return 1
        clear_account_lease; get_account_lease
        account_wait_recheck || return 1
    done
}
seat_job_outcome() {
    $PYTHON_CMD -c 'import json,re,sys
d=json.load(sys.stdin)
if not (type(d.get("seatJob")) is int and d["seatJob"]==1 and d.get("ok") is True and d.get("role")==sys.argv[1] and d.get("commit")==sys.argv[2]): sys.exit(1)
bt,t=d.get("baseTree"),d.get("tree")
if not all(isinstance(v,str) and re.fullmatch("[0-9a-f]{40}([0-9a-f]{24})?",v) for v in (bt,t)): sys.exit(1)
c=d.get("exitCode"); print(c if type(c) is int and 0<=c<=255 else 1,bt,t)' "$ROLE" "$1" 2>/dev/null
}
# The helper's rc=1 refusals are read-only. Retain an admitted tree before
# holding on a moved base or dirty W; never overwrite those unrelated bytes.
seat_rescue_candidate() {
    case "$LAND_CODE" in MOE_VM_CANDIDATE_HEAD_MOVED|MOE_VM_CANDIDATE_BASE_MISMATCH|MOE_VM_CANDIDATE_DIRTY) ;; *) return 0 ;; esac
    local c="$1" t="$2" new p n=0 work="$SECURE_TEMP_DIR/vm-rescue" MOE_TOP="$MOE_WT_PATH"
    local ATTR_DIR="$work" RESCUE_STAGED_FILE="$work/staged.z"
    if [ "$(git -C "$MOE_TOP" cat-file -t "$c" 2>/dev/null)" = commit ] \
        && [ "$(git -C "$MOE_TOP" cat-file -t "$t" 2>/dev/null)" = tree ] \
        && mkdir -p "$work" && : > "$work/contested" \
        && git -C "$MOE_TOP" diff-tree -r -z --name-only --no-renames "$c" "$t" > "$work/diff.z"; then
        while IFS= read -r -d '' p; do printf 'WORKTREE\t-\t%s\0' "$p"; n=$((n + 1)); done < "$work/diff.z" > "$work/staged.z"
        if write_commit_message rescue "$work/msg" "$n" 0 \
            && new=$(git -C "$MOE_TOP" commit-tree "$t" -p "$c" -F "$work/msg" 2>/dev/null) \
            && rescue_ref_from_commit "$new" vm-helper-refused; then return 0; fi
    fi
    echo "[WARN] MOE_VM_CANDIDATE_RESCUE_FAILED: task=$LAND_TASK_ID commit=$c tree=$t; manual recovery required." >&2
    return 1
}
run_vm_job() {
    local checkout commit out="$SECURE_TEMP_DIR/seat-job.out" reply parsed code bt tree vm_rc=0
    local pipe_rc=()
    [ -n "$MOE_ATTEMPT_ID" ] && [ -n "$MOE_ATTEMPT_GENERATION" ] \
        || verified_local_refuse MOE_SEAT_JOB_INPUT_MISSING 'attempt identity'
    if [ "$ROLE" = worker ]; then
        checkout="$MOE_WT_PATH"
        commit=$(git -C "$checkout" rev-parse --verify 'HEAD^{commit}' 2>/dev/null) || commit=""
        code='worktree HEAD'
    else
        checkout="$PROJECT"; code='landed completion commit'
        commit=$($PYTHON_CMD -c 'import json,sys; print(json.load(sys.stdin)["task"]["landing"]["lastCompletion"]["sha"])' 2>/dev/null <<< "$PREFLIGHT_CONTEXT") || commit=""
    fi
    [[ $commit =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || verified_local_refuse MOE_SEAT_JOB_INPUT_MISSING "$code"
    echo "[seat] job role=$ROLE task=$PREFLIGHT_TASK_ID instance=$SEAT_VM_INSTANCE commit=$commit"
    set +e
    seat_credential_stream \
        | seat_cli seat-job --project "$PROJECT" --worker "$WORKER_ID" --runner "$MOE_PROCESS_STARTED_AT" --host "$MOE_HOST" \
            --instance "$SEAT_VM_INSTANCE" --role "$ROLE" --task "$PREFLIGHT_TASK_ID" --attempt "$MOE_ATTEMPT_ID" --generation "$MOE_ATTEMPT_GENERATION" \
            --checkout "$checkout" --commit "$commit" --cli "$CLI_TYPE" | tee "$out"
    pipe_rc=("${PIPESTATUS[@]}")
    set -e
    reply=$(tail -n 1 "$out" 2>/dev/null) || reply=""; rm -f "$out"
    parsed=$(seat_job_outcome "$commit" <<< "$reply") || parsed=""
    if [ "${pipe_rc[0]}" != 0 ] || [ "${pipe_rc[1]}" != 0 ] || [ "${pipe_rc[2]}" != 0 ] || [ -z "$parsed" ]; then
        CLI_EXIT_CODE="${pipe_rc[1]}"; [ "$CLI_EXIT_CODE" != 0 ] || CLI_EXIT_CODE=1
        code=$(seat_result_code "$CLI_EXIT_CODE" <<< "$reply") || code="exit $CLI_EXIT_CODE"
        echo "[WARN] MOE_SEAT_JOB_FAILED: $code" >&2
        seat_vm_stop
        return 0 # Existing launch-failure/backoff and resume budgets own retries.
    fi
    read -r CLI_EXIT_CODE bt tree <<< "$parsed"
    if [ "$ROLE" = worker ]; then
        LAND_TASK_ID="$PREFLIGHT_TASK_ID"; LAND_TITLE="$PREFLIGHT_TASK_TITLE"; LAND_STATUS=WORKING; LAND_CLI_EXIT="$CLI_EXIT_CODE"
        land_vm_candidate "$commit" "$bt" "$tree" || vm_rc=$?
        if [ "$vm_rc" != 0 ]; then
            [ "$vm_rc" != 1 ] || seat_rescue_candidate "$commit" "$tree" || true
            exit 1
        fi
    fi
    return 0
}

# --- Self-restart when this script's own bytes change on disk -----------------
# The shell reads this file incrementally, so an edit to a running script can
# even corrupt the current execution; either way a long-lived loop keeps serving
# whatever it already parsed. A fix can therefore be correct, installed, and
# still unreachable for days. Measured 2026-08-18 (task-965c37da): four
# whole-tree commits -- 9b9e44e, 76e7396, 39a1b2c and ceb0370, the last of which
# captured a peer's live mutation drill into HEAD -- were produced by wrappers
# launched BEFORE the pathspec fix landed, while every copy on disk had the fix.
#
# The hash is captured ONCE, here, from the bytes this process loaded, so one
# on-disk change triggers exactly one restart: the re-exec'd process captures the
# new hash and cannot thrash. Only load committed bytes: on 2026-10-30 three seats
# re-exec'd onto task-e7f4026a's uncommitted, unreviewed +79/-8 wrapper edit. And
# load them from a private copy: a write landing after the check is not loaded.
MOE_WRAPPER_PATH="$SCRIPT_DIR/${MOE_WRAPPER_FILE##*/}"
MOE_WRAPPER_LAUNCH_HASH=""
MOE_WRAPPER_REFUSED_HASH=""
MOE_WRAPPER_DEFERRED_HASH=""
MOE_WRAPPER_PIN=""
# Drop the private copy MOE_WRAPPER_PIN names: rm -f + rmdir, only in a
# moe-wrapper-pin.* folder.
wrapper_pin_drop() {
    local dir="${MOE_WRAPPER_PIN%/*}"
    case "${dir##*/}" in moe-wrapper-pin.*) rm -f "$MOE_WRAPPER_PIN" 2>/dev/null || true; rmdir "$dir" 2>/dev/null || true ;; esac
    MOE_WRAPPER_PIN=""
}
# Copy the wrapper into a new moe-wrapper-pin.* folder and check the copy's blob is
# HEAD's. Return 0 (MOE_WRAPPER_PIN is the copy), 1 when the bytes moved after the
# diff, or 2 on a failure that MOE_WRAPPER_PIN_ERR names.
wrapper_pin_stage() {
    local leaf="${MOE_WRAPPER_PATH##*/}" pin want got rc=0
    MOE_WRAPPER_PIN_ERR="private copy failed"
    pin="$(mktemp -d "${TMPDIR:-/tmp}/moe-wrapper-pin.XXXXXX" 2>/dev/null)" || return 2
    MOE_WRAPPER_PIN="$pin/$leaf"
    cp "$MOE_WRAPPER_PATH" "$MOE_WRAPPER_PIN" 2>/dev/null || return 2
    want="$(git -C "$SCRIPT_DIR" rev-parse --verify -q "HEAD:./$leaf" 2>/dev/null)" || rc=$?
    MOE_WRAPPER_PIN_ERR="git rev-parse exited $rc"
    [ "$rc" -eq 0 ] || return 2
    got="$(git -C "$SCRIPT_DIR" hash-object "--path=$leaf" -- "$MOE_WRAPPER_PIN" 2>/dev/null)" || rc=$?
    MOE_WRAPPER_PIN_ERR="git hash-object exited $rc"
    [ "$rc" -eq 0 ] || return 2
    [ "$want" = "$got" ] || return 1
}
# Twin: Test-MoeWrapperReloadDeferred. Return 0 to defer, 1 to reload: from the
# MOE_WRAPPER_PIN copy, or from the checkout path when that is empty.
wrapper_reload_deferred() {
    local rc=0 git_cmd=ls-files reason
    wrapper_pin_drop
    git -C "$SCRIPT_DIR" ls-files --error-unmatch -- "${MOE_WRAPPER_PATH##*/}" >/dev/null 2>&1 || rc=$?
    if [ "$rc" -eq 0 ]; then
        git_cmd=diff
        git -C "$SCRIPT_DIR" diff --quiet HEAD -- "${MOE_WRAPPER_PATH##*/}" >/dev/null 2>&1 || rc=$?
    fi
    reason="git $git_cmd exited $rc"
    if [ "$rc" -eq 0 ]; then
        wrapper_pin_stage || rc=$?
        reason="$MOE_WRAPPER_PIN_ERR"
        if [ "$rc" -eq 0 ]; then
            # Bytes without the hand-over (a revert) would resolve helpers beside the copy.
            grep -Fq MOE_WRAPPER_SOURCE "$MOE_WRAPPER_PIN" 2>/dev/null || wrapper_pin_drop
            return 1
        fi
        wrapper_pin_drop
    fi
    if [ "$MOE_WRAPPER_CURRENT_HASH" != "$MOE_WRAPPER_DEFERRED_HASH" ]; then
        MOE_WRAPPER_DEFERRED_HASH="$MOE_WRAPPER_CURRENT_HASH"
        if [ "$rc" -eq 1 ]; then
            echo "[INFO] MOE_WRAPPER_RELOAD_DEFERRED: wrapper has uncommitted edits; staying on the current bytes until they are committed"
        else
            echo "[WARN] MOE_WRAPPER_RELOAD_DEFERRED: cannot confirm the wrapper bytes are committed ($reason); staying on the current bytes" >&2
        fi
    fi
    return 0
}
if [ -f "${BASH_SOURCE[0]:-$0}" ]; then
    # FAIL-OPEN: a wrapper that dies because it could not hash itself is a fleet
    # outage; a stale wrapper is merely the status quo this guard improves on.
    MOE_WRAPPER_LAUNCH_HASH="$(sha256sum "${BASH_SOURCE[0]:-$0}" 2>/dev/null | cut -d' ' -f1 || true)"
fi
# A pinned seat runs its copy from the open file: the copy itself can go now.
if [ "${BASH_SOURCE[0]:-$0}" != "$MOE_WRAPPER_FILE" ]; then MOE_WRAPPER_PIN="${BASH_SOURCE[0]:-$0}"; wrapper_pin_drop; fi

# CQ-M07m1: the verified-local route gate. A worker or QA iteration reads
# moe.get_execution_readiness once, before any claim or chat read. A usable
# legacy or observe reply keeps the host route; verified-local needs a VM or
# refuses. Without a usable answer, permit the host route only when the
# project's own settings rule out strict execution.
# The gate's WSL check; is_wsl() and its other callers keep reading /proc/version.
vm_route_is_wsl() {
    # Test seam, sh only and ignored under MOE_RUNTIME_PROTECTED=1: MOE_POSTFLIGHT_WSL
    # 1 (WSL) or 0 (native) decides this check alone.
    if [ "$RUNTIME_PROTECTED" != 1 ]; then
        case "${MOE_POSTFLIGHT_WSL:-}" in 1) return 0 ;; 0) return 1 ;; esac
    fi
    is_wsl
}
# Print `on` when settings.worktreeMode resolves to 'on', else the clause the
# refusal names. Never fails. Mirrors resolveWorktreeMode at
# packages/moe-daemon/src/state/validators.ts:301-306 (WT-19): a present key is
# exactly 'off' or 'on', anything else (null included) is invalid; an absent key
# is 'on' only while settings.qualityGate is a string non-blank after JS trim().
# normalizeProject spreads a non-object settings to no keys, and JSON.parse
# refuses a BOM and NaN, so those read as unset and unreadable here too.
vm_route_worktree_mode() {
    local out
    out=$(PYTHONIOENCODING=utf-8 $PYTHON_CMD -c '
import json, sys
def refuse(c):
    raise ValueError(c)
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f, parse_constant=refuse)
s = d["settings"] if isinstance(d.get("settings"), dict) else {}
if "worktreeMode" not in s:
    # JS trim() whitespace (WhiteSpace and LineTerminator); str.strip() would also strip 0x1C-0x1F and 0x85.
    g, ws = s.get("qualityGate"), "".join(map(chr, (9, 10, 11, 12, 13, 32, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)))
    print("on" if isinstance(g, str) and g.strip(ws) else "is unset, which resolves to \x27off\x27 while settings.qualityGate is blank")
elif s["worktreeMode"] == "on":
    print("on")
elif s["worktreeMode"] == "off":
    print("is \x27off\x27")
else:
    print("is invalid (%s)" % "".join(c if c.isprintable() else "?" for c in json.dumps(s["worktreeMode"]))[:60])
' "$MOE_DIR/project.json" 2>/dev/null) || out="cannot be read (.moe/project.json is missing or not a JSON object)"
    printf '%s\n' "$out"
}
# Print a refusal clause, or nothing when the project permits the host route.
# Use the same JSON read rules as vm_route_worktree_mode.
vm_route_profile_refusal() {
    local clause
    clause=$($PYTHON_CMD -c '
import json, sys
def refuse(c):
    raise ValueError(c)
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f, parse_constant=refuse)
s = d["settings"] if isinstance(d.get("settings"), dict) else {}
if "executionProfile" in s:
    profile = s["executionProfile"]
    if profile == "verified-local":
        print("is \x27verified-local\x27")
    elif profile not in ("legacy", "observe"):
        print("is invalid")
' "$MOE_DIR/project.json" 2>/dev/null) || clause="cannot be read (.moe/project.json is missing or not a JSON object)"
    printf '%s' "$clause"
}
# Plain text, no colour codes, so `[ERROR] <CODE>:` greps exactly. WORKER_ID stays
# set: the EXIT trap deregisters the seat.
verified_local_refuse() {
    printf '[ERROR] %s: %s\n' "$1" "$2" >&2
    exit 1
}
verified_local_gate() {
    local reply parsed profile="" clause rest ready missing mode rc us=$'\x1f'
    if reply=$(moe_rpc get_execution_readiness '{}' 2>/dev/null) && parsed=$(PYTHONIOENCODING=utf-8 $PYTHON_CMD -c '
import json, sys
def refuse(c):
    raise ValueError(c)
d = json.loads(sys.stdin.read(), parse_constant=refuse)
p, r, m = d.get("profile"), d.get("ready"), d.get("missingCapabilities")
if p not in ("legacy", "observe", "verified-local", "unreadable") or not isinstance(r, bool) or not isinstance(m, list) or not all(isinstance(x, str) for x in m):
    sys.exit(1)
clean = lambda s: "".join(c if c.isprintable() else "?" for c in s)
sys.stdout.write("\x1f".join([p, "true" if r else "false", ", ".join(clean(x) for x in m)]))
' 2>/dev/null <<< "$reply"); then
        profile=${parsed%%"$us"*}
    fi
    case "$profile" in
        legacy|observe) return 0 ;;
        verified-local) ;;
        *)
            clause=$(vm_route_profile_refusal)
            [ -z "$clause" ] || verified_local_refuse MOE_VERIFIED_LOCAL_READINESS_UNAVAILABLE "the daemon gave no usable readiness answer and settings.executionProfile $clause; refusing to start this seat."
            return 0 ;;
    esac
    rest=${parsed#*"$us"}
    ready=${rest%%"$us"*}; missing=${rest#*"$us"}
    if vm_route_is_wsl; then
        verified_local_refuse MOE_VERIFIED_LOCAL_WSL_UNSUPPORTED "this project runs verified-local, whose worker and QA seats run natively on Windows (moe-agent.ps1), never inside WSL; refusing to start this seat."
    fi
    case "$CLI_TYPE" in
        claude|codex) ;;
        *) verified_local_refuse MOE_VERIFIED_LOCAL_CLI_UNSUPPORTED "this project runs verified-local, whose worker and QA seats run only claude or codex; this seat runs $CLI_TYPE; refusing to start this seat." ;;
    esac
    mode=$(vm_route_worktree_mode)
    if [ "$mode" != on ]; then
        verified_local_refuse MOE_VERIFIED_LOCAL_SHARED_MODE_UNSUPPORTED "this project runs verified-local, whose worker and QA seats run only in worktree mode; settings.worktreeMode $mode; refusing to start this seat."
    fi
    if [ "$ready" != true ]; then
        verified_local_refuse MOE_VERIFIED_LOCAL_NOT_READY "this project runs verified-local, which is not ready; missing: ${missing:-(none named)}; refusing to start this seat."
    fi
    [ "$AUTO_CLAIM" = true ] || verified_local_refuse MOE_VERIFIED_LOCAL_NO_AUTO_CLAIM "a --no-auto-claim seat cannot run under verified-local; the VM route needs the wrapper's marked claim."
    if [ "$CLI_TYPE" = codex ] && [ -z "${OPENAI_API_KEY:-}${CODEX_API_KEY:-}" ]; then
        seat_credential_announce "codex needs OPENAI_API_KEY or CODEX_API_KEY in the wrapper's environment. Nothing was claimed or provisioned."
        verified_local_refuse MOE_VM_CREDENTIAL_UNAVAILABLE "codex needs OPENAI_API_KEY or CODEX_API_KEY in the wrapper's environment"
    fi
    CLAIM_ITER_JSON=$($PYTHON_CMD -c 'import json,sys; d=json.load(sys.stdin); d["executionRoute"]="vm"; print(json.dumps(d))' 2>/dev/null <<< "$CLAIM_RPC_JSON") \
        || verified_local_refuse MOE_VERIFIED_LOCAL_CLAIM_UNBUILDABLE 'cannot build a marked VM claim.'
    VM_ROUTE=true
    while [ -z "$SEAT_VM_INSTANCE" ]; do
        rc=0; seat_vm_start || rc=$?
        [ "$rc" != 0 ] || break
        [ "$rc" = 75 ] || { echo "[ERROR] MOE_SEAT_START_FAILED: $SEAT_START_CODE" >&2; exit 1; }
        # Initial capacity waits hold nothing; re-provisioning after a failed job
        # retains the existing task. A governor can release that held task.
        echo "[seat] MOE_SEAT_CAPACITY_WAIT: $SEAT_START_CODE; no task is claimed; retrying in ${POLL_INTERVAL}s (Ctrl+C to stop)"
        idle_wait "$POLL_INTERVAL"
    done
}

if [ "$CLI_TYPE" = claude ] && [ -n "$PYTHON_CMD" ] && [ "$("$NODE_CMD" "$ACCOUNT_HELPER" gate 2>/dev/null)" = go ]; then
    CLAIM_RPC_JSON=$($PYTHON_CMD -c 'import json,sys; claim=json.load(sys.stdin); claim["requiresClaudeAccount"]=True; print(json.dumps(claim))' <<< "$CLAIM_RPC_JSON") || exit 1
elif [ "$CLI_TYPE" = codex ] && [ -n "$PYTHON_CMD" ] && [ "$("$NODE_CMD" "$ACCOUNT_HELPER" gate codex 2>/dev/null)" = go ]; then
    CLAIM_RPC_JSON=$($PYTHON_CMD -c 'import json,sys; claim=json.load(sys.stdin); claim["requiresCodexAccount"]=True; print(json.dumps(claim))' <<< "$CLAIM_RPC_JSON") || exit 1
fi

disable_seat_fsmonitor || { echo 'MOE_AGENT_GIT_GUARD_FAILED: invalid GIT_CONFIG_COUNT' >&2; exit 1; }

# Bash reads scripts incrementally from a saved file offset. An in-place save
# (same inode: editor/apply_patch) could end the loop on NEW bytes at the OLD
# offset ("e: command not found", task-f31d415d). Parse the loop and tail as one
# group before running; exit prevents any later file read. No re-indent by design.
{
while [ "$LOOP_RUNNING" = true ]; do
    # Receipt metadata belongs to one actual CLI launch, never a prior task.
    unset MOE_USAGE_RECEIPT_FILE MOE_USAGE_CONTEXT_JSON USAGE_RECEIPT_FILE USAGE_RECEIPT_CONTEXT
    if [ "$FIRST_RUN" = false ]; then
        echo ""
        if [ "${LAUNCH_FAIL_BACKOFF_SEC:-0}" -gt 0 ]; then
            if [ "$LAUNCH_OUTAGE" = true ] && [ -z "$LAUNCH_OUTAGE_HELD_TASK_ID" ]; then
                echo -e "${YELLOW}[launch-outage]${NC} Backing off ${LAUNCH_FAIL_BACKOFF_SEC}s before the next launch probe (streak $LAUNCH_FAIL_STREAK); this seat holds no task and claims none until a probe launches. (Ctrl+C to stop)"
            else
                echo -e "${YELLOW}[launch-failure]${NC} Backing off ${LAUNCH_FAIL_BACKOFF_SEC}s before relaunching (streak $LAUNCH_FAIL_STREAK); the held task stays held. (Ctrl+C to stop)"
            fi
            idle_wait "$LAUNCH_FAIL_BACKOFF_SEC"
        elif [ "$ACCOUNT_RELAUNCH" = true ]; then
            account_say "Relaunching now on the next account."
        elif [ "$COPILOT_EFFORT_RELAUNCH" = true ]; then
            : # No poll sleep: the launch before printed MOE_COPILOT_EFFORT_UNSUPPORTED and relaunches at once.
        else
            echo -e "${YELLOW}Agent idle, checking for tasks in ${POLL_INTERVAL} seconds... (Ctrl+C to stop)${NC}"
            # Honor --poll-interval (PS parity); a hardcoded 2s near-busy-spins a
            # full CLI relaunch every 2s on an idle worker.
            idle_wait "$POLL_INTERVAL"
        fi
        echo -e "${BLUE}Relaunching agent...${NC}"
    fi
    # Read once, just above: an iteration that skipped the poll sleep for an
    # account relaunch must not skip it again (the reload deferral below
    # `continue`s straight back here).
    ACCOUNT_RELAUNCH=false
    COPILOT_EFFORT_RELAUNCH=false

    # WT-13 (§6.2): a worktree-mode control checkout (HEAD on moe/control) follows
    # the target BEFORE the hash check, so a landed wrapper change reaches the
    # disk as committed bytes and reloads. Any other HEAD is shared mode: nothing.
    if control_worktree_mode; then read_commit_settings; follow_control_checkout; fi

    # Top of the iteration, AFTER the poll sleep and BEFORE any task dispatch, so
    # a restart can never interleave with a half-done completion.
    if [ -n "$MOE_WRAPPER_LAUNCH_HASH" ]; then
        MOE_WRAPPER_CURRENT_HASH="$(sha256sum "$MOE_WRAPPER_PATH" 2>/dev/null | cut -d' ' -f1 || true)"
        if [ -n "$MOE_WRAPPER_CURRENT_HASH" ] &&            [ "$MOE_WRAPPER_CURRENT_HASH" != "$MOE_WRAPPER_LAUNCH_HASH" ] &&
            [ "$MOE_WRAPPER_CURRENT_HASH" != "$MOE_WRAPPER_REFUSED_HASH" ] && ! wrapper_reload_deferred; then
            # A seat launched from the shared checkout reloads every edit of
            # this file, and a half-applied edit used to cost it its
            # registration and then its process. So parse the new bytes
            # first: bytes that fail are refused once per hash, and the seat
            # keeps serving the bytes it already parsed. The `||` keeps set -e
            # from ending the seat on the very failure this guards.
            MOE_WRAPPER_PARSE_RC=0
            MOE_WRAPPER_PARSE_ERR="$(bash -n "${MOE_WRAPPER_PIN:-$MOE_WRAPPER_PATH}" 2>&1)" || MOE_WRAPPER_PARSE_RC=$?
            if [ "$MOE_WRAPPER_PARSE_RC" -ne 0 ]; then
                MOE_WRAPPER_REFUSED_HASH="$MOE_WRAPPER_CURRENT_HASH"
                MOE_WRAPPER_PARSE_ERR=${MOE_WRAPPER_PARSE_ERR%%$'\n'*}
                # bash names the file it parsed: name the checkout, not the copy
                # (quoted, so bash 5.2 never reads an & in the path as the match).
                [ -z "$MOE_WRAPPER_PIN" ] || MOE_WRAPPER_PARSE_ERR=${MOE_WRAPPER_PARSE_ERR//"$MOE_WRAPPER_PIN"/"$MOE_WRAPPER_PATH"}
                wrapper_pin_drop
                echo "[WARN] MOE_WRAPPER_RELOAD_REFUSED: wrapper source changed on disk but does not parse; staying on the current bytes until it changes again: ${MOE_WRAPPER_PARSE_ERR:-bash -n exited $MOE_WRAPPER_PARSE_RC}" >&2
            else
                echo "wrapper source changed on disk; restarting to load it"
                # `exec` replaces this process WITHOUT running the EXIT trap, so
                # do its must-haves by hand: stop the sidecar and seat VM, then
                # deregister -- the re-exec'd wrapper registers afresh and any
                # held task is released for it (or a peer) to re-claim. The
                # previous post-flight already ran, so nothing is left to land.
                stop_heartbeat_sidecar
                if [ -n "$HEARTBEAT_PID" ]; then
                    echo "[WARN] MOE_HEARTBEAT_STOP_TIMEOUT: deferring wrapper reload to preserve the pending helper handle." >&2
                    wrapper_pin_drop
                    continue
                fi
                seat_vm_stop
                if [ -n "${WORKER_ID:-}" ] && [ -n "${PROJECT:-}" ] && [ -f "$SCRIPT_DIR/moe-call.sh" ] && moe_call_allowed; then
                    bash "$SCRIPT_DIR/moe-call.sh" deregister_worker \
                        "{\"workerId\":\"$WORKER_ID\",\"reason\":\"wrapper_restart\"}" \
                        --project "$PROJECT" >/dev/null 2>&1 || true
                fi
                if [ -n "$SECURE_TEMP_DIR" ] && [ -d "$SECURE_TEMP_DIR" ]; then
                    rm -rf "$SECURE_TEMP_DIR" 2>/dev/null || true
                fi
                # Run the verified copy and hand it the checkout's path; bytes
                # without the hand-over run from the checkout path.
                if [ -n "$MOE_WRAPPER_PIN" ]; then
                    MOE_WRAPPER_SOURCE="$MOE_WRAPPER_PATH" exec "$BASH" "$MOE_WRAPPER_PIN" "${MOE_WRAPPER_ARGV[@]}"
                else
                    exec "$BASH" "$MOE_WRAPPER_PATH" "${MOE_WRAPPER_ARGV[@]}"
                fi
                echo "wrapper relaunch failed; continuing on current bytes"
            fi
        fi
    fi

    IS_FIRST_ITERATION="$FIRST_RUN"
    FIRST_RUN=false

    CLI_EXIT_CODE=0
    CURRENT_LAUNCH_FAILED=false
    # This iteration launches a taskless session: a notification-only session, or
    # a launch probe (launch outage mode). It runs one-shot (the launch decision).
    TASKLESS_LAUNCH=false

    # WT-14 (§1.9): the orphan sweep, at most once per MOE_WORKTREE_SWEEP_INTERVAL_SEC
    # for the whole checkout. A worktree-mode control checkout only, so shared mode
    # runs nothing new; it never stops the seat or changes this iteration.
    worktree_orphan_sweep || true
    # The build caches and source copies that ended sessions left in the temp folders.
    prune_seat_scratch || true

    # -------- Pre-flight: perform startup rituals BEFORE spawning the CLI --------
    # Claim the next task, fetch context, read chat backlog.
    # Results are baked into SYSTEM_APPEND/PROMPT below so the agent starts
    # already initialized instead of being told to do these via prompt.
    MOE_FINALIZE_DONE=false; MOE_FINALIZE_RC=0; MOE_UNLANDED_REASON=""; FROZEN_TREE=""; FROZEN_BASE=""; FROZEN_COMMIT=""
    LAND_OUTCOME=nothing; LAND_SHA=""; LAND_RESCUE_SHA=""; LAND_RECORDED=""; RECEIPT_JOURNAL=""; LAND_PROOF_UNTRANSFERRED=""; RECEIPT_ACKED=""; RECEIPT_STRONG=""
    GATE_STARTED=false; GATE_FINISHED=false; GATE_RECORDED=false
    # Exported blank: no CLI inherits a previous task's attempt (sh hot reload keeps env).
    export MOE_ATTEMPT_ID="" MOE_ATTEMPT_GENERATION=""
    # Unset, not blanked: a same-named variable inherited from the environment
    # stays exported through a plain assignment; unset drops it (CQ-V07).
    unset PINNED_ATTEMPT_PROFILE PINNED_ATTEMPT_PLAN_REVISION
    MOE_RUNNER_ID=$($PYTHON_CMD -c 'import uuid;print("runner-"+uuid.uuid4().hex)')
    VM_ROUTE=false; CLAIM_ITER_JSON="$CLAIM_RPC_JSON"
    PREFLIGHT_TASK_ID=""
    PREFLIGHT_HELD_TASK_ID=""
    PREFLIGHT_TASK_TITLE=""
    PREFLIGHT_TASK_CHANNEL=""
    PREFLIGHT_CONTEXT=""
    PREFLIGHT_PROGRESS_MARK=""
    PREFLIGHT_GENERAL_UNREAD=""
    PREFLIGHT_ROUTED_UNREAD=""
    PREFLIGHT_TASK_UNREAD=""
    PREFLIGHT_PENDING=""
    PREFLIGHT_SKILL_NAME=""
    PREFLIGHT_SKILL_REASON=""
    PREFLIGHT_SKILL_NEXT_TOOL=""
    PREFLIGHT_NO_TASK=false
    PREFLIGHT_OK=false
    GOVERNANCE_ENTRY_FAILED=false
    PREFLIGHT_IS_RESUME=false
    PREFLIGHT_ROUTED_MENTIONS_JSON=""
    # Per-task launch hint from claim_next_task (reset so a tier never leaks into the next task).
    TASK_LAUNCH_TIER=""; TASK_LAUNCH_MODEL=""; TASK_LAUNCH_EFFORT=""; TASK_LAUNCH_CODEX_MODEL=""; TASK_LAUNCH_CODEX_EFFORT=""
    PREFLIGHT_ROUTED_MENTIONS_COUNT=0
    # Taskless-launch state. A CLI that can edit code is only ever launched
    # with a task already bound, so these record WHY a taskless iteration
    # happened and decide between "launch nothing" and "launch a chat-only
    # session". Spelled identically in moe-agent.ps1.
    PREFLIGHT_CLAIM_FAILED=false
    PREFLIGHT_HAS_UNREAD_MENTION=false
    # Landing state is per-iteration: a previous task's baseline, snapshot or
    # tool-write harvest must never leak into this task's attribution.
    MOE_PREFLIGHT_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    MOE_SID="$WORKER_ID@$MOE_PREFLIGHT_ISO"
    # Exported for the seat: moe.record_commit requires this `<workerId>@<preflight-iso>`
    # as `sessionId`, and an isolated-clone delivery can read it from nowhere else (the
    # wrapper writes no preflight scope.json when settings.autoCommit is false). Twin:
    # moe-agent.ps1 sets $env:MOE_SESSION_ID from $moeSid at the same point.
    # moe-proxy (CQ-F09/F12a) also stamps it onto the CLI's get_context/start_step/complete_step/complete_task,
    # and the attempt pair onto the last three.
    export MOE_SESSION_ID="$MOE_SID"
    MOE_TOP=""
    MOE_WT_MODE=shared; MOE_WT_PATH=""; MOE_WT_BRANCH=""; MOE_WT_TARGET=""; MOE_WT_DIRT_LIST=""; MOE_WT_COMPLETION=""; LAND_WT_INTERNAL=""
    CLI_ROOT=""; unset MOE_WORKTREE_PATH MOE_TASK_BRANCH MOE_LAND_TARGET
    COPILOT_SERENA_ROOT="$SERENA_PROJECT"
    MOE_REL=""
    MOE_GITDIR=""
    MOE_BASELINE_PATH=""
    MOE_PREFLIGHT_EVIDENCE=""
    MOE_PREFLIGHT_DIRTY=""
    MOE_LANDING_DONE=""
    MOE_PREFLIGHT_NOTICE=""
    MOE_TOOL_WRITES_FILE="$(create_secure_temp)/tool-writes-$$.txt"
    : > "$MOE_TOOL_WRITES_FILE"
    LAND_STATUS=""
    LAND_SUMMARY_SHA="none"; LAND_SUMMARY_KIND="none"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_OUTCOME=""; LAND_SUMMARY_CODE=""; LAND_SUMMARY_HELD=""
    POSTFLIGHT_SNAPSHOT=""
    read_commit_settings
    # CQ-M07m1: before any claim or chat read; a verified-local reply refuses here.
    case "$ROLE" in worker|qa) verified_local_gate ;; esac
    # Launch outage mode is host-CLI state. The VM route never enters it (the
    # fast-failure branch gates entry on VM_ROUTE != true) and turns a probe into
    # a no-launch, so an outage carried over from a legacy iteration of this
    # wrapper process would suppress every claim forever (task-cc4213c0). The
    # route's own job failures restart the shared streak and backoff from 0.
    if [ "$VM_ROUTE" = true ] && [ "$LAUNCH_OUTAGE" = true ]; then
        echo -e "${GREEN}[launch-outage]${NC} The verified-local VM route runs this seat's sessions in its VM, never the host CLI: launch outage over, claiming resumes."
        if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
            LAUNCH_OK_MSG="$WORKER_ID: the verified-local VM route runs this seat's sessions in its VM, never the host CLI, after $LAUNCH_FAIL_STREAK host launch failures. Launch outage over: claiming resumes."
            LAUNCH_OK_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$LAUNCH_OK_MSG" 2>/dev/null || true)
            moe_rpc chat_send "$LAUNCH_OK_ARGS" > /dev/null 2>&1 || true
        fi
        LAUNCH_FAIL_STREAK=0
        LAUNCH_FAIL_BACKOFF_SEC=0
        LAUNCH_OUTAGE=false
        LAUNCH_OUTAGE_HELD_TASK_ID=""
        LAUNCH_OUTAGE_RELEASE_TRIED=""
        LAUNCH_OUTAGE_ANNOUNCE=false
    fi

    if [ "$AUTO_CLAIM" = true ]; then
        echo -e "${BLUE}Pre-flight: joining chat, claiming task, loading context...${NC}"

        # Re-register before any chat call. A pruned or DEAD worker record makes
        # chat refuse this seat's reply as an unknown sender and keeps no read
        # cursor, so a mention would relaunch it in vain on every idle pass.
        # While the join fails the seat reads no chat; its mentions stay unread.
        SEAT_REGISTERED=false
        if retry_team_join force; then SEAT_REGISTERED=true; fi

        # 0. Resolve #general channel id (chat tools take id, not name)
        GENERAL_CHANNEL_ID=""
        CHANNELS_RESP=""
        [ "$SEAT_REGISTERED" != true ] || CHANNELS_RESP=$(moe_rpc chat_channels "{}" 2>/dev/null || echo "")
        if [ -n "$CHANNELS_RESP" ]; then
            GENERAL_CHANNEL_ID=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    for c in d.get('channels', []):
        if c.get('name') == 'general':
            print(c.get('id', ''))
            break
except Exception:
    pass
" <<< "$CHANNELS_RESP" 2>/dev/null || echo "")
        fi

        # 1. Join #general (only on first iteration; daemon-side join is idempotent
        #    and re-joining every loop iteration is wasted RPC). Read unread each
        #    iteration so routed mentions for THIS task surface in <routed_mentions>.
        if [ -n "$GENERAL_CHANNEL_ID" ]; then
            if [ "$IS_FIRST_ITERATION" = true ]; then
                PREFLIGHT_JOIN_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" 2>/dev/null || true)
                moe_rpc chat_join "$PREFLIGHT_JOIN_ARGS" > /dev/null 2>&1 || true
            fi

            # 2. Read unread #general messages
            PREFLIGHT_GENERAL_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" 2>/dev/null || true)
            PREFLIGHT_GENERAL_UNREAD=$(moe_rpc chat_read "$PREFLIGHT_GENERAL_ARGS" 2>/dev/null || echo "")
        fi

        # 3. Check pending questions
        PREFLIGHT_PENDING=$(moe_rpc get_pending_questions "{}" 2>/dev/null || echo "")

        # 4. Claim next task (auto-registers the worker).
        # Governors do NOT claim tasks. They enter governance mode once per
        # session and then live in chat_wait / mention loops. See
        # docs/roles/governor.md -- claim_next_task would reject the governor
        # workerId and is semantically wrong here. Synthesize a hasNext:false
        # claim result so downstream code routes through the no-task banner
        # (which the role doc remaps to the chat_wait loop).
        if [ "$ROLE" = "governor" ]; then
            GOV_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'workerId':sys.argv[1]}))" "$WORKER_ID" 2>/dev/null || echo "{}")
            if moe_rpc enter_governance "$GOV_ARGS" > /dev/null 2>&1; then
                echo -e "${GREEN}[OK]${NC} Entered governance mode as $WORKER_ID."
            else
                GOVERNANCE_ENTRY_FAILED=true
                echo -e "${YELLOW}[WARN]${NC} enter_governance failed -- the agent will retry from inside the CLI."
            fi
            CLAIM_RESULT='{"hasNext":false}'
        else
            if [ "$LAUNCH_OUTAGE" = true ] && [ -z "$LAUNCH_OUTAGE_HELD_TASK_ID" ]; then
                # Launch outage, nothing held: claim_next_task CLAIMS a task for a
                # worker that holds none, and the next fast exit would strand it.
                # Answer it the empty way, as the governor branch above does; the
                # launch below is a taskless launch probe.
                echo -e "${YELLOW}[launch-outage]${NC} Launch outage (streak $LAUNCH_FAIL_STREAK): this seat holds no task, so it calls no claim_next_task until a launch probe succeeds."
                CLAIM_RESULT='{"hasNext":false}'
            else
                claim_for_launch
            fi
            # A teamless seat is refused with code NO_TEAM_MEMBERSHIP, which is not an
            # empty queue: say so, or the [no-task] banner below reads as "no work".
            # The daemon is the authority on membership, so the next claim poll
            # re-joins even a seat whose earlier join had succeeded.
            if claim_refused_no_team "$CLAIM_RESULT"; then
                TEAM_JOINED=false
                TEAM_JOIN_LAST_ERROR="${TEAM_JOIN_LAST_ERROR:-claim_next_task answered NO_TEAM_MEMBERSHIP}"
                echo -e "${YELLOW}[WARN]${NC} claim_next_task refused with NO_TEAM_MEMBERSHIP - this seat has NO team, so claim_next_task skips every epic a live worker already holds; the queue is not empty."
            fi
            receipt_replay || true
            # Before the pin below reads the attempt: a restart may have parked it.
            [ -z "$CLAIM_RESULT" ] || reattach_own_attempts || true
        fi

        # Role-group tag for @architects/@workers/@qa routing. Computed HERE
        # rather than beside the mention extraction below because the
        # wrapper-side wait needs it first.
        ROLE_GROUP_TAG=""
        case "$ROLE" in
            architect) ROLE_GROUP_TAG="architects" ;;
            worker)    ROLE_GROUP_TAG="workers" ;;
            qa)        ROLE_GROUP_TAG="qa" ;;
            governor)  ROLE_GROUP_TAG="governors" ;;
        esac
        # #general/current-task reads miss routed mentions in role or peer
        # channels. Ask the daemon for its routed backlog (loop guard intact).
        # This SHORT poll fits the proxy's 2s stdin-EOF grace; never use the
        # normal long-poll default here. Governors own their live chat waiter.
        if [ "$ROLE" != "governor" ] && [ "$SEAT_REGISTERED" = true ]; then
            PREFLIGHT_ROUTED_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'workerId':sys.argv[1],'channels':[],'timeoutMs':1000}))" "$WORKER_ID" 2>/dev/null || true)
            PREFLIGHT_ROUTED_UNREAD=$(moe_rpc chat_wait "$PREFLIGHT_ROUTED_ARGS" 2>/dev/null || echo "")
        fi
        # Does anything ALREADY unread tag this worker? moe.wait_for_task only
        # wakes on NEW messages, so entering the wait with an unanswered
        # mention in hand would sit on it for the whole timeout.
        if [ -n "$PYTHON_CMD" ]; then
            set +e
            PREFLIGHT_GENERAL_UNREAD="$PREFLIGHT_GENERAL_UNREAD" \
                PREFLIGHT_ROUTED_UNREAD="$PREFLIGHT_ROUTED_UNREAD" \
                $PYTHON_CMD - "$WORKER_ID" "$ROLE_GROUP_TAG" >/dev/null 2>&1 <<'PYEOF'
import json, os, sys
worker_id, role_group = sys.argv[1], sys.argv[2]
msgs = []
for name in ("PREFLIGHT_GENERAL_UNREAD", "PREFLIGHT_ROUTED_UNREAD"):
    try:
        msgs.extend((json.loads(os.environ.get(name) or "{}") or {}).get("messages") or [])
    except Exception:
        pass
targets = {worker_id, "all"}
if role_group:
    targets.add(role_group)
# A seat's own message is never its mention (task-ecf78687; twin in moe-agent.ps1).
hit = any(targets & set(m.get("mentions") or []) for m in msgs if isinstance(m, dict) and m.get("sender") != worker_id)
sys.exit(0 if hit else 1)
PYEOF
            MENTION_PROBE_CODE=$?
            set -e
            if [ "$MENTION_PROBE_CODE" -eq 0 ]; then PREFLIGHT_HAS_UNREAD_MENTION=true; fi
        fi

        # -------- Wrapper-side task wait (bind the task BEFORE the launch) ----
        # The per-task baseline, the live-session marker and the post-flight
        # landing all key on PREFLIGHT_TASK_ID. A CLI told to claim inside
        # itself therefore edits with no snapshot of what was already dirty and
        # lands nothing at all, silently. So the WRAPPER does the waiting and
        # the claiming; the claimed session then falls through the EXISTING
        # baseline block and the EXISTING launch, with no second delivery path
        # and no hand-made baseline anywhere.
        #
        # Skipped for: a claim that already succeeded or that reported a held
        # task (the resume path owns that), the governor (never claims;
        # taskless is its normal state), AUTO_CLAIM=false (the operator opted
        # out of the whole claim/baseline/landing path), a pending unread
        # mention (answered by a chat-only session below instead of waited on),
        # and a launch outage (the seat claims no new task until a probe launches).
        # NOT moe.wait_for_task. moe_rpc pipes ONE json line into a fresh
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
        if [ "$AUTO_CLAIM" = true ] && [ "$ROLE" != "governor" ] && [ "$LAUNCH_OUTAGE" != true ] \
            && [ "$PREFLIGHT_HAS_UNREAD_MENTION" = false ] && [ -n "$CLAIM_RESULT" ] && [ -n "$PYTHON_CMD" ]; then
            CLAIM_WAIT_NEEDED=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    held = (d.get('alreadyAssigned') or {}).get('taskId')
    print('true' if (not d.get('hasNext')) and not held else 'false')
except Exception:
    print('false')
" <<< "$CLAIM_RESULT" 2>/dev/null || echo false)
            if [ "$CLAIM_WAIT_NEEDED" = true ] && [ "$LOOP_ENABLED" = true ]; then
                # The outer relaunch loop IS the wait: it sleeps POLL_INTERVAL
                # and re-runs this pre-flight. Adding a second loop here would
                # duplicate it; the launch below is suppressed instead.
                echo "[no-task] No claimable task for role $ROLE; not launching a CLI without one -- the wrapper polls again in ${POLL_INTERVAL}s."
            elif [ "$CLAIM_WAIT_NEEDED" = true ]; then
                # Single-shot run (--no-loop / --poll-interval 0): there is no
                # next iteration, so the waiting happens HERE rather than in a
                # CLI told to claim itself. Idle waiting is NOT a resume
                # attempt -- the resume budget counts relaunches at a HELD
                # task -- so no resume counter is touched.
                echo "[no-task] No claimable task for role $ROLE; waiting up to ${MOE_TASKLESS_WAIT_SEC}s in the wrapper (single-shot run) rather than launching a CLI without one."
                TASKLESS_WAITED=0
                while [ "$TASKLESS_WAITED" -lt "$MOE_TASKLESS_WAIT_SEC" ]; do
                    idle_wait "$MOE_TASKLESS_POLL_SEC"
                    TASKLESS_WAITED=$((TASKLESS_WAITED + MOE_TASKLESS_POLL_SEC))
                    [ "$TEAM_JOINED" = true ] || retry_team_join || true
                    claim_for_launch
                    if claim_refused_no_team "$CLAIM_RESULT"; then TEAM_JOINED=false; fi
                    if [ -z "$CLAIM_RESULT" ]; then
                        # Unreachable daemon/proxy. Falling through to a launch
                        # is exactly the hole being closed, so stop waiting and
                        # let the seat exit without an unbound CLI.
                        echo -e "${YELLOW}[WARN]${NC} claim_next_task stopped answering during the wait; not launching an unbound CLI."
                        PREFLIGHT_CLAIM_FAILED=true
                        break
                    fi
                    CLAIM_WAIT_NEEDED=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    held = (d.get('alreadyAssigned') or {}).get('taskId')
    print('true' if (not d.get('hasNext')) and not held else 'false')
except Exception:
    print('false')
" <<< "$CLAIM_RESULT" 2>/dev/null || echo false)
                    if [ "$CLAIM_WAIT_NEEDED" != true ]; then
                        echo -e "${GREEN}[no-task]${NC} A claimable task appeared after ${TASKLESS_WAITED}s; claimed in the wrapper."
                        break
                    fi
                done
            fi
        fi
        # -------- End wrapper-side task wait --------
        if [ -n "$CLAIM_RESULT" ]; then
            HAS_NEXT=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print('true' if d.get('hasNext') else 'false')
except Exception:
    print('error')
" <<< "$CLAIM_RESULT" 2>/dev/null || echo "error")

            # Resume signal: hasNext:false + alreadyAssigned means THIS worker
            # still holds an active task from a previous CLI session that died
            # mid-task (crash, or a one-shot session ending its turn early).
            # Treat it as a claim and relaunch the CLI onto the held task.
            # Ignoring it strands the task: it is never claimable by anyone
            # else while this wrapper's polling keeps the worker record alive,
            # and the wrapper would idle-loop on "No claimable task" forever.
            RESUME_TASK_ID=""
            RESUME_TASK_TITLE=""
            RESUME_TASK_STATUS=""
            RESUME_TASK_BLOCKED_RESOURCE=""
            RESUME_TASK_BLOCKED_REASON=""
            if [ "$HAS_NEXT" = "false" ]; then
                # Unit-separator (\x1f) fields, newlines sanitized: bash
                # command substitution strips NUL bytes, so a '\0' separator
                # would silently concatenate the fields.
                PARSED_RESUME=$($PYTHON_CMD -c "
import json, sys
def clean(s):
    return (s or '').replace('\r', ' ').replace('\n', ' ')
try:
    d = json.loads(sys.stdin.read())
    aa = d.get('alreadyAssigned') or {}
    tid = clean(aa.get('taskId'))
    if tid:
        sys.stdout.write(tid + '\x1f' + clean(aa.get('title')) + '\x1f' + clean(aa.get('status')) + '\x1f' + clean(aa.get('blockedResourceId')) + '\x1f' + clean(aa.get('blockedReason')))
except Exception:
    pass
" <<< "$CLAIM_RESULT" 2>/dev/null || echo "")
                if [ -n "$PARSED_RESUME" ]; then
                    IFS=$'\x1f' read -r RESUME_TASK_ID RESUME_TASK_TITLE RESUME_TASK_STATUS RESUME_TASK_BLOCKED_RESOURCE RESUME_TASK_BLOCKED_REASON <<< "$PARSED_RESUME" || true
                    RESUME_TASK_ID="${RESUME_TASK_ID:-}"
                    RESUME_TASK_TITLE="${RESUME_TASK_TITLE:-}"
                    RESUME_TASK_STATUS="${RESUME_TASK_STATUS:-}"
                    RESUME_TASK_BLOCKED_RESOURCE="${RESUME_TASK_BLOCKED_RESOURCE:-}"
                    RESUME_TASK_BLOCKED_REASON="${RESUME_TASK_BLOCKED_REASON:-}"
                fi
            fi
            # Remember the observed binding even when resume is suppressed.
            # This is diagnostic evidence only, never a task baseline.
            PREFLIGHT_HELD_TASK_ID="$RESUME_TASK_ID"
            # BLOCKED hold: the daemon parked this worker's task via
            # moe.report_blocked while it waits on a shared-resource lease,
            # and the grant path will auto-flip it back to its pre-block
            # status (returning it to THIS parked worker by design). With
            # daemon seat-freeing, an assignee-reported non-resource
            # report_blocked releases the seat instead (task
            # BLOCKED-unassigned, worker IDLE claims other work), so
            # alreadyAssigned{status:BLOCKED} now happens only for resource
            # blocks and third-party (workerId-less) blocks on an assigned
            # task. Relaunching a CLI onto it is pure waste -- nothing can be
            # done until the lease is granted / a human clears it -- and every
            # relaunch would burn one of the MOE_RESUME_MAX_ATTEMPTS budget.
            # Suppress the resume entirely (no chat escalation: a BLOCKED
            # hold is expected daemon state, not a dying CLI) and clear the
            # tracker so the eventual unblock starts the resume path fresh
            # with its full attempt budget. Clearing RESUME_TASK_ID routes
            # this iteration into the existing no-task path (same mechanism
            # as the cap path).
            if [ -n "$RESUME_TASK_ID" ] && [ "$RESUME_TASK_STATUS" = "BLOCKED" ]; then
                BLOCKED_DETAIL="no reason given"
                if [ -n "$RESUME_TASK_BLOCKED_RESOURCE" ]; then
                    BLOCKED_DETAIL="resource $RESUME_TASK_BLOCKED_RESOURCE"
                elif [ -n "$RESUME_TASK_BLOCKED_REASON" ]; then
                    BLOCKED_DETAIL="$RESUME_TASK_BLOCKED_REASON"
                fi
                echo -e "${YELLOW}[blocked]${NC} $RESUME_TASK_ID is BLOCKED ($BLOCKED_DETAIL) -- suppressing auto-resume; only resource-lease waits and third-party blocks hold a seat now (an assignee-reported non-resource block frees it), so idling until the daemon un-blocks it."
                # Land-on-every-exit (A5): the held BLOCKED task may carry a
                # lingering baseline from the session that blocked it. Recover
                # it onto the branch NOW so a blocked task's files reach git
                # with no CLI launched (steps 1-3 of the pre-flight landing).
                preflight_landing "$RESUME_TASK_ID" "$RESUME_TASK_TITLE" "$RESUME_TASK_STATUS" idle || true
                RESUME_TRACK_TASK_ID=""
                RESUME_ATTEMPTS=0
                RESUME_ESCALATED=false
                RESUME_TASK_ID=""
            fi
            if [ -n "$RESUME_TASK_ID" ]; then
                if [ "$RESUME_TRACK_TASK_ID" != "$RESUME_TASK_ID" ]; then
                    RESUME_TRACK_TASK_ID="$RESUME_TASK_ID"
                    RESUME_ATTEMPTS=0
                    RESUME_ESCALATED=false
                fi
                RESUME_ATTEMPTS=$((RESUME_ATTEMPTS + 1))
                if [ "$RESUME_ATTEMPTS" -gt "$RESUME_MAX_ATTEMPTS" ]; then
                    # The CLI keeps dying on this task without finishing it.
                    # Stop burning sessions: escalate once to #general (governor
                    # or human can release_task / investigate) and idle.
                    if [ "$RESUME_ESCALATED" = false ] && [ -n "$GENERAL_CHANNEL_ID" ]; then
                        ESCALATION_MSG="@governors $WORKER_ID: CLI session ended $((RESUME_ATTEMPTS - 1)) times in a row while still holding $RESUME_TASK_ID (${RESUME_TASK_STATUS:-?}); wrapper is pausing auto-resume. release_task to reassign, or investigate why sessions keep dying mid-task."
                        RESUME_ESCALATION_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$ESCALATION_MSG" 2>/dev/null || true)
                        moe_rpc chat_send "$RESUME_ESCALATION_ARGS" > /dev/null 2>&1 || true
                        RESUME_ESCALATED=true
                    fi
                    echo -e "${RED}[resume]${NC} Auto-resume cap reached ($RESUME_MAX_ATTEMPTS) for $RESUME_TASK_ID -- escalated to #general; idling until released."
                    # Land-on-every-exit (A6): same recovery landing as the
                    # BLOCKED hold -- the dying sessions' edits reach the
                    # branch before this wrapper idles on the held task.
                    preflight_landing "$RESUME_TASK_ID" "$RESUME_TASK_TITLE" "$RESUME_TASK_STATUS" idle || true
                    RESUME_TASK_ID=""
                fi
            else
                # No held task this iteration -- clear the consecutive-resume tracker.
                RESUME_TRACK_TASK_ID=""
                RESUME_ATTEMPTS=0
                RESUME_ESCALATED=false
            fi

            if [ "$HAS_NEXT" = "true" ] || [ -n "$RESUME_TASK_ID" ]; then
                if [ -n "$RESUME_TASK_ID" ]; then
                    PREFLIGHT_IS_RESUME=true
                    PREFLIGHT_TASK_ID="$RESUME_TASK_ID"
                    PREFLIGHT_TASK_TITLE="$RESUME_TASK_TITLE"
                    echo -e "${YELLOW}[resume]${NC} $WORKER_ID already holds $PREFLIGHT_TASK_ID (${RESUME_TASK_STATUS:-?}) from a previous session (attempt $RESUME_ATTEMPTS/$RESUME_MAX_ATTEMPTS) -- relaunching CLI to resume it."
                fi
                if [ "$HAS_NEXT" = "true" ]; then
                PREFLIGHT_TASK_ID=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print(d.get('task', {}).get('id', ''))
except Exception:
    pass
" <<< "$CLAIM_RESULT" 2>/dev/null || echo "")
                PREFLIGHT_TASK_TITLE=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print(d.get('task', {}).get('title', ''))
except Exception:
    pass
" <<< "$CLAIM_RESULT" 2>/dev/null || echo "")
                PREFLIGHT_TASK_CHANNEL=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print(d.get('task', {}).get('chatChannel') or '')
except Exception:
    pass
" <<< "$CLAIM_RESULT" 2>/dev/null || echo "")
                fi

                pin_attempt_identity || echo "[WARN] Missing/stale attempt identity; candidate completion will fail closed."

                # Per-task tier: claim_next_task (claim or alreadyAssigned resume)
                # may carry launch {tier, effort, model}. Unknown effort values and
                # odd model strings are dropped, leaving the seat defaults.
                PARSED_LAUNCH=$($PYTHON_CMD -c "
import json, re, sys
try:
    l = json.loads(sys.stdin.read()).get('launch') or {}
    t = l.get('tier') if l.get('tier') in ('light', 'standard', 'heavy') else ''
    e = l.get('effort') if l.get('effort') in ('low', 'medium', 'high', 'xhigh', 'max') else ''
    m = l.get('model') if isinstance(l.get('model'), str) and re.fullmatch(r'[A-Za-z0-9._:/@-]{1,128}', l.get('model')) else ''
    c = l.get('codex') if isinstance(l.get('codex'), dict) else {}
    cm = c.get('model') if isinstance(c.get('model'), str) and re.fullmatch(r'[A-Za-z0-9._:/@-]{1,128}', c.get('model')) else ''
    ce = c.get('effort') if c.get('effort') in ('low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent') else ''
    if t:
        sys.stdout.write(t + '\x1f' + m + '\x1f' + e + '\x1f' + cm + '\x1f' + ce)
except Exception:
    pass
" <<< "$CLAIM_RESULT" 2>/dev/null || echo "")
                if [ -n "$PARSED_LAUNCH" ]; then
                    IFS=$'\x1f' read -r TASK_LAUNCH_TIER TASK_LAUNCH_MODEL TASK_LAUNCH_EFFORT TASK_LAUNCH_CODEX_MODEL TASK_LAUNCH_CODEX_EFFORT <<< "$PARSED_LAUNCH" || true
                    TASK_LAUNCH_MODEL="${TASK_LAUNCH_MODEL:-}"; TASK_LAUNCH_EFFORT="${TASK_LAUNCH_EFFORT:-}"
                    TASK_LAUNCH_CODEX_MODEL="${TASK_LAUNCH_CODEX_MODEL:-}"; TASK_LAUNCH_CODEX_EFFORT="${TASK_LAUNCH_CODEX_EFFORT:-}"
                fi

                # 5. Fetch context for the claimed task
                if [ -n "$PREFLIGHT_TASK_ID" ]; then
                    PREFLIGHT_CONTEXT_ARGS=$($PYTHON_CMD -c "import json,sys; t,s=sys.argv[1:]; print(json.dumps(dict(taskId=t,sessionId=s) if s else dict(taskId=t)))" "$PREFLIGHT_TASK_ID" "${MOE_SESSION_ID:-}" 2>/dev/null || true)
                    # One dropped read must not end the seat (MOE_WORKTREE_CONTEXT_FAILED), so a read that
                    # answers nothing is tried again. An answer, even one without the task, is never retried.
                    for context_try in 1 2 3; do
                        PREFLIGHT_CONTEXT=$(moe_rpc get_context "$PREFLIGHT_CONTEXT_ARGS" 2>/dev/null || echo "")
                        if [ -n "$PREFLIGHT_CONTEXT" ] || [ "$context_try" -eq 3 ]; then break; fi
                        echo -e "${YELLOW}[WARN]${NC} MOE_CONTEXT_READ_RETRY attempt=$context_try/3: get_context gave no answer for $PREFLIGHT_TASK_ID"
                        idle_wait $((2 * context_try))
                    done
                    PREFLIGHT_PROGRESS_MARK="$(plan_progress_mark "$PREFLIGHT_CONTEXT" "$PREFLIGHT_TASK_ID")"
                    # alreadyAssigned carries no chatChannel -- recover it from
                    # the daemon context on the resume path.
                    if [ -z "$PREFLIGHT_TASK_CHANNEL" ] && [ -n "$PREFLIGHT_CONTEXT" ] && [ -n "$PYTHON_CMD" ]; then
                        PREFLIGHT_TASK_CHANNEL=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print((d.get('task') or {}).get('chatChannel') or '')
except Exception:
    pass
" <<< "$PREFLIGHT_CONTEXT" 2>/dev/null || echo "")
                    fi
                    # get_context owns role scoping and bounded sections. Pass it
                    # through intact so plans, architecture and evidence reach the CLI.
                fi

                # 6. Read task channel backlog
                if [ -n "$PREFLIGHT_TASK_CHANNEL" ]; then
                    PREFLIGHT_TASK_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2]}))" "$PREFLIGHT_TASK_CHANNEL" "$WORKER_ID" 2>/dev/null || true)
                    PREFLIGHT_TASK_UNREAD=$(moe_rpc chat_read "$PREFLIGHT_TASK_ARGS" 2>/dev/null || echo "")
                fi

                # 7. Cross-session memory lives in Serena now: the agent pulls prior
                #    knowledge with Serena list_memories / read_memory on task start.
                #    The wrapper does no memory preflight.

                # 8. Extract phase-recommended skill from context.nextAction. We
                #    DO NOT inline the body -- the agent loads it via the Skill tool.
                #    We only pull name + reason + the tool it gates, to emit a short
                #    JIT reminder further down in SYSTEM_APPEND.
                #
                #    The three fields are emitted \x1f-separated with newlines
                #    sanitized to spaces: bash command substitution strips NUL
                #    bytes, so the previous '\0' separator silently concatenated
                #    name+reason+tool into PREFLIGHT_SKILL_NAME.
                if [ -n "$PREFLIGHT_CONTEXT" ]; then
                    PARSED_SKILL=$($PYTHON_CMD -c "
import json, sys
def clean(s):
    return (s or '').replace('\r', ' ').replace('\n', ' ')
try:
    d = json.loads(sys.stdin.read())
    na = d.get('nextAction') or {}
    rec = na.get('recommendedSkill')
    name = ''
    reason = ''
    if isinstance(rec, dict):
        name = rec.get('name') or ''
        reason = rec.get('reason') or ''
    elif isinstance(rec, str):
        name = rec
    sys.stdout.write(clean(name) + '\x1f' + clean(reason) + '\x1f' + clean(na.get('tool')))
except Exception:
    pass
" <<< "$PREFLIGHT_CONTEXT" 2>/dev/null || echo "")
                    IFS=$'\x1f' read -r PREFLIGHT_SKILL_NAME PREFLIGHT_SKILL_REASON PREFLIGHT_SKILL_NEXT_TOOL <<< "$PARSED_SKILL" || true
                    # Fallback defaults if parse failed -- keep vars set to avoid
                    # "unbound variable" under `set -u` (not used today, but cheap).
                    PREFLIGHT_SKILL_NAME="${PREFLIGHT_SKILL_NAME:-}"
                    PREFLIGHT_SKILL_REASON="${PREFLIGHT_SKILL_REASON:-}"
                    PREFLIGHT_SKILL_NEXT_TOOL="${PREFLIGHT_SKILL_NEXT_TOOL:-}"
                fi
                if [ -n "$PREFLIGHT_SKILL_NAME" ]; then
                    echo -e "${BLUE}[skill]${NC} Recommending '$PREFLIGHT_SKILL_NAME' for this phase."
                fi

                PREFLIGHT_OK=true
                if [ "$PREFLIGHT_IS_RESUME" = true ]; then
                    echo -e "${GREEN}[OK]${NC} Pre-flight complete. Resuming: $PREFLIGHT_TASK_ID ($PREFLIGHT_TASK_TITLE)"
                else
                    echo -e "${GREEN}[OK]${NC} Pre-flight complete. Claimed: $PREFLIGHT_TASK_ID ($PREFLIGHT_TASK_TITLE)"
                fi

                # Announce "online" once per wrapper-process lifetime. Per-task
                # starts/completions are conveyed by post-flight session-end and
                # the daemon's task-state events.
                if [ -n "$GENERAL_CHANNEL_ID" ] && [ "$IS_FIRST_ITERATION" = true ]; then
                    ANNOUNCE_VERB="starting"
                    if [ "$PREFLIGHT_IS_RESUME" = true ]; then ANNOUNCE_VERB="resuming held task"; fi
                    ANNOUNCE_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]+' online, '+sys.argv[4]+' '+sys.argv[5]+': '+sys.argv[6]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$ROLE" "$ANNOUNCE_VERB" "$PREFLIGHT_TASK_ID" "$PREFLIGHT_TASK_TITLE" 2>/dev/null || true)
                    moe_rpc chat_send "$ANNOUNCE_ARGS" > /dev/null 2>&1 || true
                fi
            elif [ "$HAS_NEXT" = "false" ]; then
                PREFLIGHT_NO_TASK=true
                if [ "$LAUNCH_OUTAGE" = true ]; then
                    : # No wait ran: the launch decision below names the launch probe.
                elif seat_is_teamless; then
                    echo -e "${YELLOW}[WARN]${NC} No task claimed for role $ROLE after the wrapper-side wait, and this seat is TEAMLESS (moe.join_team: $TEAM_JOIN_LAST_ERROR), so claims skip every epic+status a live worker already holds."
                else
                    echo -e "${YELLOW}[INFO]${NC} No claimable task for role $ROLE after the wrapper-side wait."
                fi
            else
                echo -e "${YELLOW}[WARN]${NC} Pre-flight claim returned unparseable response; falling back to in-agent claim."
            fi
            # Launch outage: whenever a claim answered, keep what it says the seat
            # holds (its task, a suppressed BLOCKED or capped hold, or nothing),
            # so a seat the daemon left holding nothing stops claiming.
            if [ "$LAUNCH_OUTAGE" = true ] && { [ "$HAS_NEXT" = true ] || [ "$HAS_NEXT" = false ]; }; then
                LAUNCH_OUTAGE_HELD_TASK_ID="${PREFLIGHT_TASK_ID:-$PREFLIGHT_HELD_TASK_ID}"
            fi
        elif [ "$AUTO_CLAIM" = true ] && [ "$ROLE" != "governor" ]; then
            # Same hole as the taskless prompt, different trigger: an
            # unanswered claim RPC used to render the in-agent claim chain,
            # which is a CLI editing with no baseline and no landing. Back off
            # and let the outer loop retry instead.
            PREFLIGHT_CLAIM_FAILED=true
            # In a launch outage this is an iteration with no task, so every CLI
            # branch gets the launch probe prompt, never a legacy claim chain.
            if [ "$LAUNCH_OUTAGE" = true ]; then PREFLIGHT_NO_TASK=true; fi
            echo -e "${YELLOW}[WARN]${NC} Pre-flight claim RPC failed; not falling back to an in-agent claim (that session would have no baseline and would land nothing)."
        else
            echo -e "${YELLOW}[WARN]${NC} Pre-flight claim RPC failed (daemon/proxy error); falling back to in-agent claim."
        fi

        # Filter unread messages for ones routed at THIS worker. The model sees
        # <general_unread> as a wall and tends to skip replying. The
        # <routed_mentions> banner injected below gives it a focused list.
        # Match directly on WORKER_ID, on @all, or on the role-group tag this
        # worker belongs to (architects/workers/qa).
        if [ -n "$PYTHON_CMD" ]; then
            # Exit code is captured SEPARATELY instead of being swallowed by
            # `|| true`: that swallow is exactly the habit being removed here.
            # A routed mention that vanishes is the same harm class as one whose
            # body was replaced, so an extraction failure must reach the
            # recipient as a marker, not as an empty block.
            set +e
            MENTIONS_RESULT=$(PREFLIGHT_GENERAL_UNREAD="$PREFLIGHT_GENERAL_UNREAD" \
                              PREFLIGHT_ROUTED_UNREAD="$PREFLIGHT_ROUTED_UNREAD" \
                              PREFLIGHT_TASK_UNREAD="$PREFLIGHT_TASK_UNREAD" \
                              MOE_PROJECT_DIR="$PROJECT" \
                              $PYTHON_CMD - "$WORKER_ID" "$ROLE_GROUP_TAG" <<'PYEOF' 2>/dev/null
import sys, json, os, re
worker_id  = sys.argv[1]
role_group = sys.argv[2]
project    = os.environ.get("MOE_PROJECT_DIR", "")

# A routed @mention body is text written by someone else that gets injected
# into a teammate's session context, so the delivery path is an injection
# surface. Confirmed 11+ times: the delivered body was replaced with unrelated
# instruction-shaped content while the at-rest record stayed correct. The RPC
# response is therefore NOT authoritative for the body -- the jsonl is. Reason
# codes below are spelled IDENTICALLY in moe-agent.ps1.
MARKER = "MOE_MENTION_DELIVERY_FAILED"
# Whitelisted, not sanitised: the channel id reaches a path join, and a crafted
# id like "../../secrets" must be refused outright rather than rewritten.
SAFE_CHANNEL = re.compile(r"^[A-Za-z0-9_-]+$")
_store_cache = {}

def load_store(channel):
    if channel in _store_cache:
        return _store_cache[channel]
    recs = {}
    path = os.path.join(project, ".moe", "messages", channel + ".jsonl")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    # A partial trailing line from a concurrent append simply
                    # fails to parse and is skipped -- the mention then fails
                    # CLOSED to a marker rather than being served half a body.
                    continue
                if isinstance(obj, dict) and isinstance(obj.get("id"), str):
                    recs[obj["id"]] = obj
    except Exception:
        recs = None
    _store_cache[channel] = recs
    return recs

def stored_record(channel, mid):
    if not mid:
        return (False, "MOE_MENTION_ID_MISSING", None)
    if not channel or not SAFE_CHANNEL.match(channel):
        return (False, "MOE_MENTION_CHANNEL_UNSAFE", None)
    recs = load_store(channel)
    if recs is None:
        return (False, "MOE_MENTION_STORE_UNREADABLE", None)
    rec = recs.get(mid)
    if rec is None:
        return (False, "MOE_MENTION_ID_NOT_IN_STORE", None)
    if not isinstance(rec.get("content"), str):
        return (False, "MOE_MENTION_CONTENT_MISSING", None)
    return (True, "", rec)

def verified_mention(msg, mid):
    ok, reason, rec = stored_record(msg.get("channel"), mid)
    if not ok:
        return {
            "id": mid, "channel": msg.get("channel"), "sender": msg.get("sender"), "timestamp": None,
            "content": "%s reason=%s id=%s channel=%s" % (MARKER, reason, mid, msg.get("channel")),
            "provenance": reason,
        }
    # Identity comes from the store too, not just the body. An RPC response that
    # lied about `sender` could otherwise put words in a named teammate's mouth
    # while every byte of the body verified clean.
    body = rec["content"]
    sender = rec.get("sender") if isinstance(rec.get("sender"), str) else msg.get("sender")
    channel = rec.get("channel") if isinstance(rec.get("channel"), str) else msg.get("channel")
    # Historical messages need their stored time, never the RPC's claim of
    # freshness. Unavailable/non-string metadata remains explicitly unknown.
    timestamp = rec.get("timestamp") if isinstance(rec.get("timestamp"), str) else None
    rpc = msg.get("content")
    rpc = rpc if isinstance(rpc, str) else ""
    # The daemon ends a cut copy with U+2026 and sets contentTruncated, so only
    # the copy without that mark can be a prefix of the stored body.
    cut = rpc[:-1] if msg.get("contentTruncated") is True and rpc.endswith("…") else rpc
    if body == rpc:
        prov = "VERIFIED"
    elif cut and body.startswith(cut):
        # chat_read truncates at maxContentChars. Legitimate, but delivering
        # silently truncated bytes as "the message" is the same defect wearing a
        # different hat -- deliver the FULL stored body and label the RPC copy.
        prov = "VERIFIED_RPC_TRUNCATED"
    else:
        prov = "MOE_MENTION_CONTENT_DIVERGED"
    return {
        "id": mid, "channel": channel, "sender": sender, "timestamp": timestamp,
        "content": body, "provenance": prov,
    }

def extract_msgs(raw):
    if not raw:
        return []
    try:
        obj = json.loads(raw)
    except Exception:
        return []
    msgs = obj.get("messages") if isinstance(obj, dict) else None
    return msgs if isinstance(msgs, list) else []
hits = []
seen = set()
for env_name in ("PREFLIGHT_GENERAL_UNREAD", "PREFLIGHT_ROUTED_UNREAD", "PREFLIGHT_TASK_UNREAD"):
    for msg in extract_msgs(os.environ.get(env_name, "")):
        if not isinstance(msg, dict): continue
        if msg.get("sender") == worker_id: continue  # own message (task-ecf78687; same in moe-agent.ps1)
        mid = msg.get("id")
        if mid in seen: continue
        mentions = msg.get("mentions") or []
        if not isinstance(mentions, list): continue
        matched = False
        for m in mentions:
            if m == worker_id or m == "all" or (role_group and m == role_group):
                matched = True
                break
        if matched:
            hits.append(verified_mention(msg, mid))
            if mid is not None:
                seen.add(mid)
out = json.dumps({"count": len(hits), "messages": hits}, ensure_ascii=True)
# JSON's structural syntax uses no '<' and no '>', so those can only have come
# from a string VALUE. Escaping them is lossless -- a JSON reader decodes them
# back -- but it stops a body containing "</routed_mentions>" from closing the
# fence and landing instruction text OUTSIDE the block (measured: it did).
# ensure_ascii above does the same for non-ASCII, which crosses an environment
# variable on Windows.
print(out.replace("<", "\\u003c").replace(">", "\\u003e"))
PYEOF
            )
            MENTIONS_RC=$?
            set -e
            MENTION_FAIL_REASON=""
            if [ "$MENTIONS_RC" -ne 0 ] || [ -z "$MENTIONS_RESULT" ]; then
                MENTION_FAIL_REASON="MOE_MENTION_EXTRACTION_FAILED"
            else
                PREFLIGHT_ROUTED_MENTIONS_JSON="$MENTIONS_RESULT"
                set +e
                PREFLIGHT_ROUTED_MENTIONS_COUNT=$($PYTHON_CMD -c "import json,sys; print(json.loads(sys.stdin.read()).get('count',0))" <<<"$MENTIONS_RESULT" 2>/dev/null)
                COUNT_RC=$?
                set -e
                # `|| echo 0` used to turn an unparseable count into "no
                # mentions" -- a silent drop dressed as a quiet inbox.
                if [ "$COUNT_RC" -ne 0 ] || ! [ "${PREFLIGHT_ROUTED_MENTIONS_COUNT:-x}" -ge 0 ] 2>/dev/null; then
                    MENTION_FAIL_REASON="MOE_MENTION_COUNT_UNPARSEABLE"
                fi
            fi
            if [ -n "$MENTION_FAIL_REASON" ]; then
                echo -e "${YELLOW:-\033[1;33m}[WARN]${NC} $MENTION_FAIL_REASON: routed-mention delivery failed; surfacing a marker instead of an empty block."
                PREFLIGHT_ROUTED_MENTIONS_JSON="{\"count\":1,\"messages\":[{\"id\":\"unknown\",\"channel\":\"unknown\",\"sender\":\"moe-agent\",\"content\":\"MOE_MENTION_DELIVERY_FAILED reason=$MENTION_FAIL_REASON id=unknown channel=unknown\",\"provenance\":\"$MENTION_FAIL_REASON\"}]}"
                PREFLIGHT_ROUTED_MENTIONS_COUNT=1
            fi
            if [ "$PREFLIGHT_ROUTED_MENTIONS_COUNT" -gt 0 ] 2>/dev/null; then
                echo -e "${MAGENTA:-\033[0;35m}[mention]${NC} $PREFLIGHT_ROUTED_MENTIONS_COUNT unread message(s) tagging $WORKER_ID -- will surface in system prompt."
            fi
            unset MENTIONS_RESULT ROLE_GROUP_TAG MENTIONS_RC COUNT_RC MENTION_FAIL_REASON
        fi
    fi
    # -------- End pre-flight --------

    ROLE_STATUS_DESC=""
    case $ROLE in
        architect)
            ROLE_STATUS_DESC="You handle tasks in PLANNING status."
            ;;
        worker)
            ROLE_STATUS_DESC="You handle tasks in WORKING status."
            ;;
        qa)
            ROLE_STATUS_DESC="You handle tasks in REVIEW status (the REVIEW column on the board)."
            ;;
        governor)
            ROLE_STATUS_DESC="You govern in-flight work via moe.enter_governance + chat_wait. You do NOT claim tasks."
            ;;
    esac
    # Only the per-launch directive knows if a task is bound or this is a notification.
    SYSTEM_APPEND="Role: $ROLE. $ROLE_STATUS_DESC Always use Moe MCP tools."

    # Tool-name mapping, stated once in the stable (cache-friendly) prefix:
    # role docs and prompts write moe.<name> as shorthand, but the wire-level
    # MCP tool is moe_<name> on the server named "moe" -- without this line
    # every fresh per-task session burns a discovery round-trip re-learning
    # the prefix.
    SYSTEM_APPEND="$SYSTEM_APPEND

Tool naming: moe.<name> in docs/prompts is shorthand for MCP tool moe_<name> on the server named 'moe' (Claude Code exposes it as mcp__moe__moe_<name>, e.g. moe.submit_plan -> mcp__moe__moe_submit_plan). Serena tools are on the server named 'serena'. If tool schemas are deferred, batch-load every tool you need in ONE ToolSearch select call - do not guess tool names."
    if [ "$CLI_TYPE" = "grok" ]; then
        # Grok never lists MCP tools directly: they are reached through its
        # search_tool/use_tool dispatchers under <server>__<tool> names.
        SYSTEM_APPEND="$SYSTEM_APPEND
Grok: MCP tools are not in your direct tool list - discover them with search_tool and call them with use_tool using the qualified name moe__moe_<name> (e.g. use_tool 'moe__moe_submit_plan'); Serena tools are serena__<tool>."
    fi

    # Append approval mode
    if [ -n "$APPROVAL_MODE" ]; then
        SYSTEM_APPEND="$SYSTEM_APPEND

# Project Settings
Approval mode: $APPROVAL_MODE"
    fi

    # Append role doc (re-read each iteration to pick up daemon-side upgrades)
    load_role_doc
    SYSTEM_APPEND="$SYSTEM_APPEND

$ROLE_DOC"
    if [ "${USE_REPO_SCRATCH:-false}" = true ]; then
        SYSTEM_APPEND="$SYSTEM_APPEND

Project-local temp is enabled. Use a fresh subfolder of the inherited TEMP (PowerShell) or TMPDIR (Bash) for temporary exports, whole-tree copies and large intermediate files. The launcher points both to this seat under .scratch in the control project. Do not hard-code a drive or temp path. For source snapshots, prefer git archive of a pinned revision. Never recursively copy .scratch into itself. Keep deliverables at their planned paths."
    fi

    # The daemon surfaces a phase-recommended skill via nextAction.recommendedSkill
    # on every MCP response -- the agent invokes it via the host's Skill tool when
    # present. Full manifest is on disk at .moe/skills/manifest.json if the agent
    # ever needs to browse what's available; we don't dump it into the prompt.

    # Team identity and live issue context are not part of the reusable prefix.
    SESSION_SETTINGS=""
    if [ -n "$KNOWN_ISSUES" ]; then
        SESSION_SETTINGS="$SESSION_SETTINGS

# Known Issues
$KNOWN_ISSUES"
    fi

    # Append team context
    if [ -n "$TEAM_CONTEXT" ]; then
        SESSION_SETTINGS="$SESSION_SETTINGS

# Team
$TEAM_CONTEXT"
    fi

    # Pending-question handling: pre-flight already calls get_pending_questions
    # and the no-task banner instructs how to answer them when wait_for_task
    # wakes with hasPendingQuestion:true. No standalone block needed.

    # Fallback CLI helper: only inject when MOE_FALLBACK_CLI=1 (rare edge case).
    moe_call="$SCRIPT_DIR/moe-call.sh"
    if [ "${MOE_FALLBACK_CLI:-}" = "1" ] && [ -f "$moe_call" ]; then
        SYSTEM_APPEND="$SYSTEM_APPEND

# Fallback CLI
If MCP tools (moe.*) are not available, use: bash $moe_call <tool> '<json_args>' --project $PROJECT
Run: bash $moe_call --help for full list."
    fi

    # System prompt stays byte-identical across iterations so Anthropic's
    # prompt cache (5min/1h TTL) can hit on the stable prefix. Per-task and
    # per-iteration content (claimed_task_context, inbox, routed_mentions,
    # skill JIT) goes into DYNAMIC_CONTEXT and is prepended to the user
    # prompt -- NOT appended to SYSTEM_APPEND.
    DYNAMIC_CONTEXT=""
    # A headless loop may launch without a claim solely to answer routed
    # mentions. Claiming later inside that CLI bypasses the task baseline and
    # postflight, both keyed to the preflight task id. Return to the wrapper.
    NOTIFICATION_PROMPT=""
    if [ "$AUTO_CLAIM" = true ] && { [ "$PREFLIGHT_NO_TASK" = true ] || [ "$PREFLIGHT_CLAIM_FAILED" = true ]; } && [ "$PREFLIGHT_OK" != true ] && [ "$ROLE" != governor ]; then
        if [ "$LAUNCH_OUTAGE" = true ]; then
            # Launch outage: this taskless session is the launch probe (see the
            # single taskless launch decision below); it only has to start and answer.
            NOTIFICATION_PROMPT="This is a launch probe for workerId=$WORKER_ID after repeated launch failures: the wrapper launched it to see whether this CLI starts at all, and no task is bound to it (no task baseline or delivery tracking). If routed mentions are supplied, reply to each via moe.chat_send; otherwise reply OK. Then end your turn immediately. Do NOT call moe.wait_for_task or moe.claim_next_task, edit project files, run task gates, or perform task work in this session, even if a reply or nextAction recommends claiming."
        else
            NOTIFICATION_PROMPT="This is a notification-only session for workerId=$WORKER_ID. No task was claimed at preflight and this session has no task baseline or delivery tracking. Read the supplied routed mentions FIRST and reply via moe.chat_send only to one that asks you something or needs your action; answer any supplied pending questions via moe.add_comment. Then end your turn immediately so the wrapper can claim and baseline a task in a fresh session. Do NOT call moe.wait_for_task or moe.claim_next_task, edit project files, run task gates, or perform task work in this session, even if a reply or nextAction recommends claiming."
        fi
    fi
    if [ "$PREFLIGHT_OK" = true ]; then
        # Compute compact unread counts so we don't embed the full chat-read
        # responses (each one can be several KB of token-burning JSON).
        PREFLIGHT_GENERAL_COUNT=0
        if [ -n "$PREFLIGHT_GENERAL_UNREAD" ] && [ -n "$PYTHON_CMD" ]; then
            PREFLIGHT_GENERAL_COUNT=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print(len(d.get('messages', []) or []))
except Exception:
    print(0)
" <<< "$PREFLIGHT_GENERAL_UNREAD" 2>/dev/null || echo 0)
        fi
        PREFLIGHT_TASK_COUNT=0
        if [ -n "$PREFLIGHT_TASK_UNREAD" ] && [ -n "$PYTHON_CMD" ]; then
            PREFLIGHT_TASK_COUNT=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print(len(d.get('messages', []) or []))
except Exception:
    print(0)
" <<< "$PREFLIGHT_TASK_UNREAD" 2>/dev/null || echo 0)
        fi

        # Bounded Serena memory-name preload, read straight off disk (no Serena
        # call). The corpus grows unbounded on long-running projects (1700+
        # files observed), so never inline the full list: total count, names
        # containing THIS task id (prior handoffs), and the 20 most recently
        # updated. Names only -- the agent pulls content via Serena read_memory.
        # SERENA_PROJECT is exported by ensure_mcp_config; fall back to PROJECT
        # if that path was skipped.
        MEMORIES_DIR="${SERENA_PROJECT:-$PROJECT}/.serena/memories"
        MEM_TOTAL=0
        MEM_TASK_NAMES="none"
        MEM_RECENT_NAMES="none"
        if [ -d "$MEMORIES_DIR" ]; then
            MEM_TOTAL=$(find "$MEMORIES_DIR" -maxdepth 1 -type f -name '*.md' 2>/dev/null | wc -l | tr -d '[:space:]')
            [ -n "$MEM_TOTAL" ] || MEM_TOTAL=0
            if [ "$MEM_TOTAL" -gt 0 ] 2>/dev/null; then
                if [ -n "$PREFLIGHT_TASK_ID" ]; then
                    MEM_TASK_NAMES=$(cd "$MEMORIES_DIR" && ls -1 -- *.md 2>/dev/null | grep -F -- "$PREFLIGHT_TASK_ID" | sed 's/\.md$//' | tr '\n' ' ' | sed 's/ *$//' || true)
                    [ -n "$MEM_TASK_NAMES" ] || MEM_TASK_NAMES="none"
                fi
                MEM_RECENT_NAMES=$(cd "$MEMORIES_DIR" && ls -1t -- *.md 2>/dev/null | head -20 | sed 's/\.md$//' | tr '\n' ' ' | sed 's/ *$//' || true)
                [ -n "$MEM_RECENT_NAMES" ] || MEM_RECENT_NAMES="none"
            fi
        fi

        DYNAMIC_CONTEXT="# Pre-flight Complete (runtime-injected -- do not repeat)
You ARE: $ROLE agent, workerId=$WORKER_ID.
The wrapper has claimed your task and surfaced unread counts in <inbox> below. Fetch the full content via moe.chat_read when it is relevant; prior-knowledge memory names are preloaded in <inbox> - read the relevant ones via Serena read_memory. Routed mentions tagging you are listed verbatim further down -- read them before any other planned tool call, and reply to those that ask you something or need your action.

Chat is for what another seat must act on: a question, an answer, a blocker, a hold or a decision. Post no acknowledgement and no status or progress line: the board already shows your steps and verdicts, and a note about the task goes on the task (moe.add_comment, or the note of moe.complete_step). When you do post, send it in the same turn as your next tool call, not as a turn of its own.

Do not read files under .moe/ for board or chat facts: the tools answer from the live state with less text, and the read tools take a short task id such as task-1a2b3c4d (a tool that changes a task needs the full id; its refusal names it). One part of any task: moe.get_context with its taskId and sections (for example ['task.implementationPlan']); one comment in full: add commentIds ['comment-1a2b3c4d']. The state of several tasks: moe.list_tasks with ids. Tasks by text (a file a plan touches, a task or comment id, a step note): moe.search_tasks with scope 'record', and filters.statuses for the open rows only. One chat line (is a hold still open, what a message said, who mentioned a task): moe.chat_search.

Do not repeat moe.chat_join or moe.claim_next_task at session start. The daemon-scoped moe.get_context payload is below; re-fetch it if it is missing or stale. Use view:\"full\" only if you need a section listed in omitted.

Claimed task id: $PREFLIGHT_TASK_ID

<claimed_task_context>
$PREFLIGHT_CONTEXT
</claimed_task_context>

<inbox>
unread_general=$PREFLIGHT_GENERAL_COUNT
unread_task=$PREFLIGHT_TASK_COUNT
mentions=$PREFLIGHT_ROUTED_MENTIONS_COUNT (see <routed_mentions> below if > 0)
memory_total=$MEM_TOTAL Serena memories (content via read_memory; names below are preloaded from disk - call list_memories only if they don't cover your area)
memory_this_task=$MEM_TASK_NAMES
memory_recent=$MEM_RECENT_NAMES
</inbox>

<pending_questions>
$PREFLIGHT_PENDING
</pending_questions>"

        # JIT reminder: point the agent at the phase-recommended skill. We do
        # NOT inline the body -- the agent loads it itself via the Skill tool.
        if [ -n "$PREFLIGHT_SKILL_NAME" ]; then
            JIT_NEXT_TOOL="${PREFLIGHT_SKILL_NEXT_TOOL:-your next Moe tool}"
            JIT_REASON="${PREFLIGHT_SKILL_REASON:-Phase-recommended for this task.}"
            DYNAMIC_CONTEXT="$DYNAMIC_CONTEXT

<system-reminder>
Skill recommendation for this task's current phase: $PREFLIGHT_SKILL_NAME
Why: $JIT_REASON
Before you call $JIT_NEXT_TOOL, invoke the Skill tool:
  Skill(skill=\"$PREFLIGHT_SKILL_NAME\")
This is not optional. Do not rationalize skipping it (\"I'm blocking, not planning\", \"this is trivial\", \"I already know what it says\"). Skills evolve -- load the current version.
If after loading you decide it truly does not apply here, say so explicitly in chat -- but LOAD IT FIRST.
</system-reminder>"
        fi
    elif [ "$PREFLIGHT_NO_TASK" = true ] && [ "$ROLE" = "governor" ]; then
        # Governors never claim, so the case statement above gives them
        # STATUSES='[]' and "no claimable task" is their NORMAL state, not a
        # stall. The generic branch below would render `statuses=[]`, which
        # moe.wait_for_task refuses (an empty status list matches nothing and
        # the daemon requires a non-empty filter) -- so a governor's mandated
        # FIRST action failed, and it contradicted the governance PROMPT_BODY
        # this same pre-flight sets. Point them at the governance loop instead.
        DYNAMIC_CONTEXT="# Governance mode
Governors monitor the board without claiming work. Follow the governance entry instructions below.
Do NOT call moe.wait_for_task (it has no status filter for your role and will refuse) and do NOT call moe.claim_next_task.
Do not read files under .moe/ for board or chat facts: the tools answer from the live state with less text, and the read tools take a short task id such as task-1a2b3c4d (a tool that changes a task needs the full id; its refusal names it). One part of any task: moe.get_context with its taskId and sections (for example ['task.implementationPlan']); one comment in full: add commentIds ['comment-1a2b3c4d']. The state of several tasks: moe.list_tasks with ids. Tasks by text (a file a plan touches, a task or comment id, a step note): moe.search_tasks with scope 'record', and filters.statuses for the open rows only. One chat line (is a hold still open, what a message said, who mentioned a task): moe.chat_search."
    elif [ -n "$NOTIFICATION_PROMPT" ]; then
        DYNAMIC_CONTEXT="$NOTIFICATION_PROMPT"
    elif [ "$PREFLIGHT_NO_TASK" = true ]; then
        DYNAMIC_CONTEXT="# Pre-flight Complete: no claimable task
The daemon reports no claimable task for role $ROLE right now.
Start with moe.wait_for_task with statuses=$STATUSES, workerId=$WORKER_ID.
When it returns hasNext:true, call moe.claim_next_task, then moe.get_context.
If moe.wait_for_task returns hasChatMessage:true, call moe.chat_read on chatMessage.channel and reply with moe.chat_send before calling moe.wait_for_task again. Do not claim a new task while a routed mention is unanswered.
If hasPendingQuestion:true, call moe.get_pending_questions and answer with moe.add_comment."
    fi
    DYNAMIC_CONTEXT="$SESSION_SETTINGS
$DYNAMIC_CONTEXT"

    # Priority banner for unread messages routed at THIS worker. Goes LAST in
    # the dynamic context so it's the most recent text before the role-specific
    # PROMPT body -- maximizes the chance the model replies before any other
    # planned tool call.
    if [ "$PREFLIGHT_ROUTED_MENTIONS_COUNT" -gt 0 ] 2>/dev/null; then
        DYNAMIC_CONTEXT="$DYNAMIC_CONTEXT

<system-reminder>
# Incoming @mentions targeting you ($WORKER_ID)

You have $PREFLIGHT_ROUTED_MENTIONS_COUNT unread message(s) that named you directly, via @all, or via your role group. Read them before ANY other planned tool call (moe.start_step, moe.submit_plan, moe.qa_approve, moe.claim_next_task, etc.). Reply via moe.chat_send, in the same channel, to each message that asks you a question or needs your decision or action: answer it, or say why you can't. A message that only informs you needs no reply -- moe.chat_send already told the sender that it was routed to you. Never post an acknowledgement, and never confirm a confirmation. The Loop Guard caps agent-to-agent hops per channel, but it cannot tell agreement from progress.

<routed_mentions>
$PREFLIGHT_ROUTED_MENTIONS_JSON
</routed_mentions>
</system-reminder>"
    fi

    PROMPT_BODY=""
    if [ "$AUTO_CLAIM" = true ] || [ "$ROLE" = governor ]; then
        if [ "$PREFLIGHT_OK" = true ]; then
            # Lean per-role prompt body -- DYNAMIC_CONTEXT (above) carries the
            # per-task content; system prompt stays stable for cache hits.
            case $ROLE in
                architect)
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
                    # any TUI. The ps1 twin resolves this identically.
                    ARCHITECT_SESSION_DEFAULT=10
                    if [ "$CLI_TYPE" = claude ] && [ "$CLAUDE_INTERACTIVE" = true ] && [ "${LOOP_ENABLED:-false}" = true ] \
                        && [ -z "${MOE_DISABLE_ACCOUNT_SWITCH_MOD:-}" ] && [ -n "${SCRIPT_DIR:-}" ] \
                        && [ -d "${SCRIPT_DIR:-}/mods/moe-account-switch" ]; then
                        ARCHITECT_SESSION_DEFAULT=1
                    fi
                    ARCHITECT_SESSION_TASKS="${MOE_ARCHITECT_TASKS_PER_SESSION:-$ARCHITECT_SESSION_DEFAULT}"
                    case "$ARCHITECT_SESSION_TASKS" in ''|*[!0-9]*) ARCHITECT_SESSION_TASKS=$ARCHITECT_SESSION_DEFAULT ;; esac
                    if [ "$ARCHITECT_SESSION_TASKS" -lt 1 ]; then ARCHITECT_SESSION_TASKS=$ARCHITECT_SESSION_DEFAULT; fi
                    if { [ "$CLAUDE_INTERACTIVE" = true ] || [ "$CODEX_INTERACTIVE" = true ] || [ "$GEMINI_INTERACTIVE" = true ] || [ "$GROK_INTERACTIVE" = true ] || [ "$COPILOT_INTERACTIVE" = true ]; } && [ "$ARCHITECT_SESSION_TASKS" -gt 1 ]; then
                        PROMPT_BODY="Task $PREFLIGHT_TASK_ID is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then study the implementationPlan, rails, and definitionOfDone, and call moe.submit_plan with the simplest plan that meets the definitionOfDone, in short steps. After each moe.submit_plan, use Serena write_memory to record a 'task-<taskId>-handoff' note (and any reusable 'decision-<area>' learnings). This interactive session may plan up to $ARCHITECT_SESSION_TASKS tasks, this one included: after each plan and its handoff note, call moe.claim_next_task with statuses ['PLANNING'] and workerId '$WORKER_ID'; on hasNext:true call moe.get_context for the claimed task and plan it the same way. Stop claiming once you have planned $ARCHITECT_SESSION_TASKS tasks or a claim returns hasNext:false. Then output a one-line text summary naming every task you planned and STOP. Do NOT poll moe.check_approval — approval is a human gate. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session."
                    else
                        PROMPT_BODY="Task $PREFLIGHT_TASK_ID is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then study the implementationPlan, rails, and definitionOfDone, and call moe.submit_plan with the simplest plan that meets the definitionOfDone, in short steps. Before you STOP, use Serena write_memory to record a 'task-$PREFLIGHT_TASK_ID-handoff' note (and any reusable 'decision-<area>' learnings). Then output a one-line text summary of what you planned and STOP. Do NOT poll moe.check_approval — approval is a human gate. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session."
                    fi
                    ;;
                worker)
                    PROMPT_BODY="Task $PREFLIGHT_TASK_ID is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then execute the approved implementationPlan: call moe.start_step for step 0, implement it (write/edit code and run only verification permitted by the current rails; if a required check is prohibited rather than explicitly deferred, call moe.report_blocked and never treat an unrun check as passing; a check that only has to wait, such as one that a posted hold forbids until it closes, is not prohibited: finish everything else, keep calling moe.chat_wait until the hold closes, then run it, and call moe.report_blocked only if the hold names no end or ends more than 30 minutes from now), call moe.complete_step with startNext: true (it also starts the next step, so moe.start_step is only for step 0), and repeat through the final step. Then call moe.complete_task. Before you STOP, use Serena write_memory to record a 'task-$PREFLIGHT_TASK_ID-handoff' note plus any non-obvious 'gotcha-<area>' learnings. Then output a one-line text summary and STOP. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session."
                    ;;
                qa)
                    PROMPT_BODY="Task $PREFLIGHT_TASK_ID is claimed and its daemon-scoped context is above (<claimed_task_context>). If a <routed_mentions> block is present, read it FIRST and reply via moe.chat_send only to a message that asks you something or needs your action. Read the recent task comments before acting; if absent or truncated, call moe.get_context with sections ['task.comments'] and commentsMaxChars: 0 for them. Read prior knowledge via Serena read_memory on the memory names preloaded in <inbox> (call list_memories only if they don't cover your area). Then verify the implementation against definitionOfDone and rails. Run only verification permitted by the current rails; if a required check is prohibited rather than explicitly deferred, call moe.report_blocked and never treat an unrun check as passing. A check that only has to wait, such as one that a posted hold forbids until it closes, is not prohibited: review the code first, and if your verdict still needs the check, keep calling moe.chat_wait until the hold closes. If it passes, call moe.qa_approve. If it fails, call moe.qa_reject with a detailed list of issues. Before you STOP, use Serena write_memory to record a 'task-$PREFLIGHT_TASK_ID-handoff' note (and any 'gotcha-<area>' failure pattern). Then output a one-line text summary and STOP. Do NOT call moe.wait_for_task — the wrapper will pick up the next task in a fresh session."
                    ;;
            esac
            if [ "$PREFLIGHT_IS_RESUME" = true ] && [ -n "$PROMPT_BODY" ]; then
                # A previous CLI session died while holding this task (see the
                # resume path in pre-flight). Tell the fresh session to treat
                # that session's in-flight state as untrusted and finish the job.
                PROMPT_BODY="RESUME: you are workerId $WORKER_ID and you already claimed task $PREFLIGHT_TASK_ID in a previous CLI session that ended before the task was finished. Anything that session left running (background builds, tests, jobs) is DEAD. Do not trust its in-flight claims: re-verify current state from the task context above, the files on disk, and git, then finish the remaining work in THIS session. $PROMPT_BODY"
            fi
        elif [ "$ROLE" = "governor" ]; then
            # Manual sessions skip the wrapper's enter_governance call.
            PROMPT_BODY="You are in governance mode. Read the backlog: moe.chat_channels, find #governors, moe.chat_read it (last 30 messages). After catching up, enter the loop: moe.chat_wait with channels=['#governors'] and timeoutMs=600000 while idle. That wakes you for #governors traffic (the daemon's alerts land there) and for any message that mentions you or @governors, in any channel. Do not wait on #general: seats talk to each other there, and what needs a governor is addressed to @governors. Read #general with moe.chat_read only when a wake needs its context. Use a shorter timeout when a decision has a deadline. When it wakes, triage per docs/roles/governor.md (the role doc is appended to your system prompt). Reply via moe.chat_send only when a seat or the human needs your answer, decision or action; post no acknowledgement. Use moe.set_task_status, moe.release_task, moe.propose_rail, or moe.submit_plan_critique when the signal calls for action. On stale-worker alerts: quiet is not dead (long builds/tests are silent) — ping the worker first and NEVER call moe.release_task on idle time alone; release needs a confirmed crash plus the human's nod. Loop forever. Do NOT call moe.claim_next_task."
            if [ "$AUTO_CLAIM" != true ] || [ "${GOVERNANCE_ENTRY_FAILED:-false}" = true ]; then
                PROMPT_BODY="First call moe.enter_governance with workerId=$WORKER_ID. $PROMPT_BODY"
            fi
        elif [ -n "$NOTIFICATION_PROMPT" ]; then
            PROMPT_BODY="$NOTIFICATION_PROMPT"
        else
            PROMPT_BODY="No task binding was established. Do not claim a task or edit files. End this session so the wrapper can retry."
        fi
    elif [ "$ROLE" = excellence ]; then
        PROMPT_BODY="You are the Excellence agent, workerId=$WORKER_ID. Follow your excellence role guide now: one pass over the last 7 days. Then print the report for the owner and end your turn. Do not end it before the report to wait for background work, which stops with a one-shot session. This session holds no task: claim none, and ignore a nextAction that tells you to work on one."
    elif [ "$CLI_TYPE" != claude ]; then
        # Manual seats use the workflow from the role guide on every transport.
        PROMPT_BODY="Join #general via moe.chat_channels and moe.chat_join, then catch up with moe.chat_read. Use moe.claim_next_task with workerId=$WORKER_ID and statuses $STATUSES. Follow your $ROLE guide for the claimed task."
    fi

    # One-shot (--print) sessions exit the moment the model ends its turn,
    # killing any background jobs with the process — and the wrapper loop, not
    # the model, owns claiming the next task. Override the wait_for_task chain
    # baked into the role bodies above and forbid ending the turn "to wait".
    # Governor is excluded: its prompt is a chat_wait loop, not a finish-and-
    # stop task (and governors default to interactive anyway). Headless grok
    # (--prompt-file --yolo) is the same one-shot shape and gets it too.
    if { { [ "$CLI_TYPE" = codex ] && [ "$CODEX_INTERACTIVE" = false ]; } ||
         { [ "$CLI_TYPE" = "claude" ] && [ "$CLAUDE_INTERACTIVE" = false ]; } || { [ "$CLI_TYPE" = grok ] && [ "$GROK_INTERACTIVE" = false ]; } || { [ "$CLI_TYPE" = copilot ] && [ "$COPILOT_INTERACTIVE" = false ]; }; } &&
         [ "$ROLE" != governor ] && [ "$ROLE" != excellence ] && [ -n "$PROMPT_BODY" ] && [ -z "$NOTIFICATION_PROMPT" ]; then
        PROMPT_BODY="$PROMPT_BODY One-shot session: this CLI process exits when you end your turn, and any background jobs/builds/tests die with it, so a completion notification cannot arrive after you stop. Run verification in the foreground or poll it to completion. Do not call moe.wait_for_task at the end of the task: end your turn once your terminal moe.* call for this task (submit_plan / complete_task / qa_approve / qa_reject / report_blocked) has succeeded — the wrapper respawns a fresh session for the next task."
    elif { { [ "$CLI_TYPE" = claude ] && [ "$CLAUDE_INTERACTIVE" = true ]; } ||
           { [ "$CLI_TYPE" = grok ] && [ "$GROK_INTERACTIVE" = true ]; } ||
           { [ "$CLI_TYPE" = copilot ] && [ "$COPILOT_INTERACTIVE" = true ]; } ||
           { [ "$CLI_TYPE" = codex ] && [ "$CODEX_INTERACTIVE" = true ]; } ||
           { [ "$CLI_TYPE" = gemini ] && [ "$GEMINI_INTERACTIVE" = true ]; }; } &&
         [ "$AUTO_CLAIM" = true ] && [ "$PREFLIGHT_OK" = true ] && [ "$ROLE" != "governor" ] && [ -n "$PROMPT_BODY" ] && [ -z "$NOTIFICATION_PROMPT" ]; then
        # An interactive TUI stays open after the agent stops, and the wrapper
        # claims the next task only once the CLI exits: without this line the
        # seat parks after every task until the operator notices.
        PROMPT_BODY="$PROMPT_BODY INTERACTIVE session: this TUI stays open after you stop, and the wrapper claims the next task only once the CLI exits. End your one-line summary with: 'Exit this CLI session (e.g. /exit; keep the terminal tab open) to start the next task.'"
    fi

    # -------- Worktree provisioning (worker seats; design §1) --------
    # Before the pre-flight landing, so a refusal leaves no fresh baseline; not
    # gated on autoCommit. Provisions W or stops the seat (provision_worktree).
    if [ "$AUTO_CLAIM" = true ] && [ "$PREFLIGHT_OK" = true ] && [ -n "$PREFLIGHT_TASK_ID" ] && [ "$ROLE" = worker ]; then provision_worktree; fi
    # REVIEW claims are always shared: QA relies on the pre-claim settings gate.
    if [ "$VM_ROUTE" = true ] && [ "$ROLE" = worker ] && [ "$PREFLIGHT_OK" = true ] && [ -n "$PREFLIGHT_TASK_ID" ] && [ "${MOE_WT_MODE:-}" != worktree ]; then
        verified_local_refuse MOE_VERIFIED_LOCAL_SHARED_MODE_UNSUPPORTED "the claim for $PREFLIGHT_TASK_ID is in shared mode; the VM route runs only in worktree mode, so no job runs."
    fi
    # WT-13 (§6.4): a QA claim in a worktree-mode control checkout reviews what landed.
    # A row the gate parked launches no CLI: back to the loop top for a fresh
    # pre-flight and claim (the continue skips the --no-loop break, too).
    if [ "$AUTO_CLAIM" = true ] && [ "$PREFLIGHT_OK" = true ] && [ -n "$PREFLIGHT_TASK_ID" ] && [ "$ROLE" = qa ] && control_worktree_mode; then
        qa_control_preflight
        qa_landed_gate || continue
    fi
    if [ "${MOE_WT_MODE:-}" = worktree ]; then
        # Twin: $moeWtStatus, the pre-flight get_context's task.status; RESUME_TASK_STATUS is empty on a fresh claim.
        MOE_WT_PREFLIGHT_STATUS=$(printf '%s' "$PREFLIGHT_CONTEXT" | $PYTHON_CMD -c 'import json,sys
try: status=json.load(sys.stdin)["task"]["status"]
except Exception: status=""
print(status if isinstance(status,str) else "")' 2>/dev/null) || MOE_WT_PREFLIGHT_STATUS=""
        worktree_preflight "$PREFLIGHT_TASK_ID" "$PREFLIGHT_TASK_TITLE" "$MOE_WT_PREFLIGHT_STATUS"
    fi

    # -------- Pre-flight landing: recovery, baseline, rescue-ref discovery --------
    # Runs once the task id is known and before the CLI starts (fresh claim
    # and resume alike). Gated on settings.autoCommit and on $PROJECT being a
    # git repo (both inside preflight_landing). The notice it produces goes
    # into the dynamic context so the model knows which dirt is not its own.
    if [ "$AUTO_CLAIM" = true ] && [ "$PREFLIGHT_OK" = true ] && [ -n "$PREFLIGHT_TASK_ID" ]; then
        preflight_landing "$PREFLIGHT_TASK_ID" "$PREFLIGHT_TASK_TITLE" "${RESUME_TASK_STATUS:-}" launch || true
        # A recovery landing in there belongs to the PREVIOUS session; this
        # session's own landing is still ahead of us. Its outcome must not be
        # read as this session's either: the EXIT trap's teardown maps
        # LAND_OUTCOME onto the finalize outcome. Same rule as the ps1 twin,
        # where a `recovered` landing sets neither flag.
        MOE_LANDING_DONE=""
        LAND_OUTCOME=nothing; LAND_SHA=""; LAND_RESCUE_SHA=""; LAND_RECORDED=""
        LAND_SUMMARY_SHA="none"; LAND_SUMMARY_KIND="none"; LAND_SUMMARY_PATHS=0; LAND_SUMMARY_INFERRED=0; LAND_SUMMARY_UNATTR=0; LAND_SUMMARY_OUTCOME=""; LAND_SUMMARY_CODE=""; LAND_SUMMARY_HELD=""
        if [ -n "$MOE_PREFLIGHT_NOTICE" ]; then
            DYNAMIC_CONTEXT="$DYNAMIC_CONTEXT

<system-reminder>
$MOE_PREFLIGHT_NOTICE
</system-reminder>"
        fi
    fi
    if [ "${MOE_WT_MODE:-}" = worktree ] && [ "$VM_ROUTE" != true ]; then prepare_worktree_launch; fi

    # Compose final PROMPT = DYNAMIC_CONTEXT (per-iteration) + PROMPT_BODY (role).
    # Order: dynamic context first (sets the per-task scene), role body last (latest user instruction).
    if [ -n "$PROMPT_BODY" ]; then
        if [ -n "$DYNAMIC_CONTEXT" ]; then
            PROMPT="$DYNAMIC_CONTEXT

$PROMPT_BODY"
        else
            PROMPT="$PROMPT_BODY"
        fi
    elif [ -n "$DYNAMIC_CONTEXT" ]; then
        PROMPT="$DYNAMIC_CONTEXT"
    else
        PROMPT=""
    fi

    # -------- Single taskless launch decision (all CLI types) --------
    # No task bound means no baseline, no live-session marker and no landing,
    # so the ONLY thing such a session may do is answer chat. With nothing to
    # answer there is nothing for a CLI to do at all: skip the spawn and let
    # the outer loop (or this single-shot run) end. Deliberately NOT gated on
    # LOOP_ENABLED -- a --no-loop run has already done its waiting in the
    # wrapper, so launching an unbound CLI here would be the very defect this
    # closes rather than a fallback. Governor keeps its terminal;
    # AUTO_CLAIM=false is the operator owning the session. A launch outage is
    # the one taskless launch with nothing to answer: the probe (its prompt is
    # NOTIFICATION_PROMPT above) shows whether the CLI starts again, and the
    # outer loop's launch-failure backoff paces the probes.
    MOE_SKIP_LAUNCH=false; VM_TASKLESS_SKIP=false
    if [ "$AUTO_CLAIM" = true ] && { [ "$PREFLIGHT_NO_TASK" = true ] || [ "$PREFLIGHT_CLAIM_FAILED" = true ]; } \
        && [ "$PREFLIGHT_OK" != true ] && [ "$ROLE" != "governor" ]; then
        if [ "$LAUNCH_OUTAGE" = true ]; then
            echo "MOE_LAUNCH_PROBE role=$ROLE worker=$WORKER_ID streak=$LAUNCH_FAIL_STREAK - launch outage: launching a taskless launch probe; claiming resumes once a launch succeeds."
        elif [ "${PREFLIGHT_ROUTED_MENTIONS_COUNT:-0}" -eq 0 ] 2>/dev/null; then
            MOE_SKIP_LAUNCH=true
        fi
    fi

    if [ "$VM_ROUTE" = true ] && [ "$MOE_SKIP_LAUNCH" != true ] && { [ "$PREFLIGHT_OK" != true ] || [ -z "$PREFLIGHT_TASK_ID" ]; }; then
        MOE_SKIP_LAUNCH=true; VM_TASKLESS_SKIP=true
    fi
    # This launch's mode. A taskless session (either prompt above) runs its CLI's
    # one-shot mode whatever the seat's: codex exec, claude and agy --print, grok
    # --prompt-file, copilot headless. Its prompt ends the turn so the wrapper can
    # claim, but a TUI never exits on its own and this wrapper blocks in the CLI
    # call for the CLI's whole life. Measured 2026-12-01: a mention to an idle
    # codex architect parked the seat (IDLE in list_workers, claiming nothing)
    # until an operator typed /exit. A task session keeps the seat's mode. Twin:
    # $moeTasklessLaunch / $moeLaunchInteractive in moe-agent.ps1.
    TASKLESS_LAUNCH=false
    if [ -n "$NOTIFICATION_PROMPT" ] && [ "$MOE_SKIP_LAUNCH" != true ]; then TASKLESS_LAUNCH=true; fi
    LAUNCH_INTERACTIVE=false
    if [ "$CODEX_INTERACTIVE" = true ] || [ "$GEMINI_INTERACTIVE" = true ] || [ "$CLAUDE_INTERACTIVE" = true ] || [ "$GROK_INTERACTIVE" = true ] || [ "$COPILOT_INTERACTIVE" = true ]; then
        if [ "$TASKLESS_LAUNCH" = true ]; then
            echo "MOE_TASKLESS_ONE_SHOT role=$ROLE worker=$WORKER_ID cli=$CLI_TYPE - a taskless session runs one-shot, so it exits when its turn ends and the wrapper goes on to claim; a task session keeps the TUI."
        else
            LAUNCH_INTERACTIVE=true
        fi
    fi
    if [ "$MOE_SKIP_LAUNCH" != true ] && { [ "$CLI_TYPE" = claude ] || [ "$CLI_TYPE" = codex ]; }; then
        # Settings can change between tasks in a long-lived wrapper.
        "$NODE_CMD" "$PROMPT_CACHE_HELPER" check "$CLI_TYPE" "$PROJECT" "${COMMAND_ARGV[@]}" || exit 1
    fi
    # Claude account rotation: a fresh lease for every claude launch. The check
    # above stays on the operator's own config directory; nothing reads inside
    # an account's except an interactive seat's folder-trust key (the lease
    # sets it). A wait for a free or trusted account is not launch time, so the
    # launch timestamp is taken after the lease.
    clear_account_lease
    if [ "$MOE_SKIP_LAUNCH" != true ] && { [ "$CLI_TYPE" = claude ] || { [ "$CLI_TYPE" = codex ] && [ "$VM_ROUTE" != true ]; }; }; then
        get_account_lease
        account_wait_recheck || continue
        if [ "$VM_ROUTE" = true ]; then seat_wait_credential || continue; fi
    fi
    if [ "$MOE_SKIP_LAUNCH" != true ]; then
        prepare_agent_git_guard || { echo 'MOE_AGENT_GIT_GUARD_FAILED: refusing to launch an unprotected CLI' >&2; exit 1; }
        if [ "$VM_ROUTE" != true ]; then prepare_moe_tool_shell; fi
    fi
    CLI_LAUNCHED_AT=$(date +%s)
    start_heartbeat_sidecar "$WORKER_ID"

    if [ "$MOE_SKIP_LAUNCH" = true ]; then
        # One reason per skipped iteration. vm-route comes first because only the
        # route stopped a launch the legacy rules allow (a routed mention, a
        # claim-failed or teamless seat with mentions, an unparseable claim);
        # when a legacy rule skipped first, its reason stands.
        if [ "$VM_TASKLESS_SKIP" = true ]; then
            echo "MOE_TASKLESS_NO_LAUNCH reason=vm-route role=$ROLE worker=$WORKER_ID - a verified-local seat runs no agent CLI on the host, and a taskless session has no VM job."
        elif [ "$PREFLIGHT_CLAIM_FAILED" = true ]; then
            echo "MOE_TASKLESS_NO_LAUNCH reason=claim-failed role=$ROLE worker=$WORKER_ID - the claim RPC is unreachable; no CLI is launched without a task bound."
        elif seat_is_teamless; then
            echo "MOE_TASKLESS_NO_LAUNCH reason=teamless role=$ROLE worker=$WORKER_ID - no task claimed and this seat has NO team (moe.join_team: $TEAM_JOIN_LAST_ERROR), so claims skip every epic+status a live worker already holds; the join is retried before the next claim."
        else
            echo "MOE_TASKLESS_NO_LAUNCH reason=idle role=$ROLE worker=$WORKER_ID - no claimable task and nothing to answer."
        fi
        CLI_EXIT_CODE=0
    elif [ "$VM_ROUTE" = true ]; then
        run_vm_job
    elif [ "$CLI_TYPE" = "codex" ]; then
        # Check codex is available
        if ! command -v "$COMMAND_BIN" &> /dev/null; then
            echo -e "${RED}[ERROR]${NC} Codex command not found: $COMMAND_BIN. Install codex CLI first."
            exit 1
        fi

        # Keep the shared fallback role-neutral so another seat cannot change
        # this seat's prefix. Role instructions and task context are private,
        # separate files; only stable instructions become model_instructions_file.
        AGENT_INSTRUCTIONS_PATH="${CLI_ROOT:-$PROJECT}/.codex/agent-instructions.md"
        "$NODE_CMD" "$PROMPT_CACHE_HELPER" codex-fallback "${CLI_ROOT:-$PROJECT}" || exit 1
        CODEX_SEAT_INSTRUCTIONS_FILE="$(create_secure_temp)/moe-codex-instructions-${ROLE}-$$.md"
        CODEX_FILE_BODY="$SYSTEM_APPEND"
        CODEX_USES_FILE_CONTEXT=false
        CODEX_SESSION_CONTEXT_FILE="$(dirname "$CODEX_SEAT_INSTRUCTIONS_FILE")/session-context.md"
        if [ -n "$DYNAMIC_CONTEXT" ]; then
            printf '%s' "$DYNAMIC_CONTEXT" > "$CODEX_SESSION_CONTEXT_FILE"
            CODEX_USES_FILE_CONTEXT=true
        fi
        printf '%s' "$CODEX_FILE_BODY" > "$CODEX_SEAT_INSTRUCTIONS_FILE"
        echo -e "${GREEN}[OK]${NC} Agent instructions written to: $CODEX_SEAT_INSTRUCTIONS_FILE (shared role doc: $AGENT_INSTRUCTIONS_PATH)"
        CODEX_SINGLE_PLAN=false
        if [ "$ROLE" = architect ] && [ "$LAUNCH_INTERACTIVE" = false ] && [ -n "$PREFLIGHT_TASK_ID" ]; then
            CODEX_SINGLE_PLAN=true
        fi
        CODEX_MOE_OVERRIDE="$(codex_moe_server_override "${CLI_ROOT:-$PROJECT}/.codex/config.toml" "$WORKER_ID" "$CODEX_SINGLE_PLAN")"

        # Build role-aware short prompt for Codex CLI argument
        # Codex instruction delivery chain:
        # 1. AGENTS.md → loaded automatically as project docs (generic project context)
        # 2. model_instructions_file → private stable role instructions
        # 3. developer_instructions → stable role-neutral Moe guidance
        # 4. SHORT_PROMPT below → the user message prompt (role-aware first action)
        SHORT_PROMPT="$PROMPT"

        # When pre-flight produced per-task context, keep arbitrary task JSON
        # and routed-message text out of native argv. The private file is the
        # user-context source; the user prompt carries a pointer and directive.
        if [ "$CODEX_USES_FILE_CONTEXT" = true ]; then
            CONTEXT_POINTER="First read the private session context file at $CODEX_SESSION_CONTEXT_FILE. It contains your task binding, inbox and routed mentions."
            if [ -n "$PROMPT_BODY" ]; then
                SHORT_PROMPT="$CONTEXT_POINTER $PROMPT_BODY"
            else
                SHORT_PROMPT="$CONTEXT_POINTER If a routed_mentions block is present, reply only to a tagged message that asks you something or needs your action, via moe.chat_send as workerId $WORKER_ID. Then follow your role doc."
            fi
        fi

        CODEX_TASK_ARGS=()
        while IFS= read -r override; do
            CODEX_TASK_ARGS+=(-c "$override")
        done < <(codex_project_overrides "${CLI_ROOT:-$PROJECT}/.codex/config.toml")

        # Per-task model/effort (launch.codex hint). Pin both on argv for exec and TUI.
        ITER_CODEX_MODEL="${EXPLICIT_MODEL:-${TASK_LAUNCH_CODEX_MODEL:-}}"
        ITER_CODEX_EFFORT="${MOE_CODEX_REASONING_EFFORT:-${TASK_LAUNCH_CODEX_EFFORT:-xhigh}}"
        CODEX_TASK_ARGS+=(-c "model_reasoning_effort=$ITER_CODEX_EFFORT")
        if [ -n "$ITER_CODEX_MODEL" ]; then CODEX_TASK_ARGS+=(-m "$ITER_CODEX_MODEL"); fi
        if [ -n "${ACCOUNT_LEASED_ID:-}" ]; then CODEX_TASK_ARGS+=(--no-daemon -c cli_auth_credentials_store=file); fi
        echo -e "${GREEN}[OK]${NC} Task tier: ${TASK_LAUNCH_TIER:-default} (model ${ITER_CODEX_MODEL:-default}, effort $ITER_CODEX_EFFORT)"

        # --yolo disables Codex approvals and sandboxing. Never combine it
        # with --sandbox. Apply the same operator override to exec and TUI.
        CODEX_SANDBOX_MODE="$(printf '%s' "${MOE_CODEX_SANDBOX:-yolo}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
        # A custom command may already supply the option. Codex rejects duplicates.
        for codex_arg in "${COMMAND_ARGV[@]}"; do
            case "$codex_arg" in
                --yolo|--dangerously-bypass-approvals-and-sandbox|--sandbox|--sandbox=*|-s|-s=*) CODEX_SANDBOX_MODE=inherit ;;
            esac
        done
        case "$CODEX_SANDBOX_MODE" in
            inherit) CODEX_SANDBOX_ARGS=() ;;
            read-only|workspace-write) CODEX_SANDBOX_ARGS=(--sandbox "$CODEX_SANDBOX_MODE") ;;
            yolo|danger-full-access) CODEX_SANDBOX_ARGS=(--yolo) ;;
            *)
                echo -e "${YELLOW}[WARN]${NC} MOE_CODEX_SANDBOX='${MOE_CODEX_SANDBOX:-}' is not one of read-only | workspace-write | danger-full-access | yolo | inherit; using --yolo."
                CODEX_SANDBOX_ARGS=(--yolo) ;;
        esac
        if [ "$LAUNCH_INTERACTIVE" != true ]; then
            # Put exec options after the subcommand for both probe and launch.
            CODEX_SANDBOX_ARGS+=(--skip-git-repo-check)
            CODEX_SANDBOX_BANNER=" ${CODEX_SANDBOX_ARGS[*]}"
            # Keep approval_policy=never under auto_review for sandbox overrides.
            CODEX_EXEC_OVERRIDES=(-c approvals_reviewer=user)
            # Argv pre-flight, once per wrapper process. The standalone codex installer
            # auto-updates, and a flag it stops accepting fails at parse with exit 2 before
            # any work -- the launch-failure backoff would then relaunch forever (measured
            # 2026-09-07 with --full-auto, removed in codex-cli 0.147). `--help` makes clap
            # short-circuit before any model call, so the real argv plus --help proves the
            # flags parse for free. A parse error is permanent for this install: escalate
            # once and exit (the EXIT trap deregisters the seat and returns the task to the
            # queue) instead of looping. MOE_DISABLE_ARGV_PROBE=1 skips the probe.
            if [ "${CODEX_ARGV_PROBED:-false}" != true ] && [ "${MOE_DISABLE_ARGV_PROBE:-}" != "1" ]; then
                CODEX_ARGV_PROBED=true
                PROBE_EXIT=0
                PROBE_OUT="$(agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" -c "model_instructions_file=$CODEX_SEAT_INSTRUCTIONS_FILE" -c "$CODEX_MOE_OVERRIDE" "${CODEX_TASK_ARGS[@]}" "${CODEX_EXEC_OVERRIDES[@]}" exec --json -C "${CLI_ROOT:-$PROJECT}" "${CODEX_SANDBOX_ARGS[@]}" --help 2>&1)" || PROBE_EXIT=$?
                if [ "$PROBE_EXIT" -ne 0 ] && printf '%s\n' "$PROBE_OUT" | grep -qiE 'unexpected argument|unrecognized subcommand|unexpected value'; then
                    PROBE_LINE="$(printf '%s\n' "$PROBE_OUT" | grep -i 'error' | head -n1)"
                    [ -n "$PROBE_LINE" ] || PROBE_LINE="exit $PROBE_EXIT"
                    CODEX_VERSION="$(agent_git_exec "$COMMAND_BIN" --version 2>&1 | head -n1)"
                    echo -e "${RED}[ERROR]${NC} MOE_CLI_ARGV_REJECTED: the installed codex ($CODEX_VERSION) rejects the wrapper's launch argv -- $PROBE_LINE. Rebuild and reinstall the Moe plugin (or pin the codex version); relaunching cannot succeed, so this seat exits instead of looping. MOE_DISABLE_ARGV_PROBE=1 skips this check."
                    if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
                        ARGV_MSG="@governors $WORKER_ID: MOE_CLI_ARGV_REJECTED - the installed codex ($CODEX_VERSION) rejects the wrapper's launch argv ($PROBE_LINE). Seat exiting and deregistering (the task returns to the queue); rebuild and reinstall the Moe plugin or pin codex before relaunching."
                        ARGV_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$ARGV_MSG" 2>/dev/null || true)
                        moe_rpc chat_send "$ARGV_ARGS" > /dev/null 2>&1 || true
                    fi
                    stop_heartbeat_sidecar
                    exit 1
                fi
            fi
            echo -e "Starting Codex (exec, headless)..."
            echo ""
            # The banner is the line the launch-failure hint tells the operator to re-run by
            # hand, so it carries every argv token the real launch does (ps1 twin parity).
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} -c model_instructions_file=$CODEX_SEAT_INSTRUCTIONS_FILE -c '$CODEX_MOE_OVERRIDE' $(printf '%q ' "${CODEX_TASK_ARGS[@]}")${CODEX_EXEC_OVERRIDES[*]} exec --json -C \"${CLI_ROOT:-$PROJECT}\"${CODEX_SANDBOX_BANNER} \"<prompt>\""
            start_moe_usage_receipt codex headless
            set +e

            # Per-seat overrides on argv (PS twin parity): codex does not
            # forward the wrapper's environment to MCP servers, and the shared
            # .codex/config.toml cannot carry per-seat values without sibling
            # seats clobbering them. The helper alone gets the TOOL-witness env
            # the Claude stream parser gets (prompt-cache-witness.mjs), and the
            # usage receipt pair (MOE_USAGE_RECEIPT_FILE / MOE_USAGE_CONTEXT_JSON).
            agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" \
                -c "model_instructions_file=$CODEX_SEAT_INSTRUCTIONS_FILE" \
                -c "$CODEX_MOE_OVERRIDE" \
                "${CODEX_TASK_ARGS[@]}" "${CODEX_EXEC_OVERRIDES[@]}" exec --json -C "${CLI_ROOT:-$PROJECT}" "${CODEX_SANDBOX_ARGS[@]}" "$SHORT_PROMPT" | MOE_TOOL_WRITES_FILE="$MOE_TOOL_WRITES_FILE" MOE_GIT_TOP="$MOE_TOP" MOE_GIT_REL="$MOE_REL" MOE_SERENA_PROJECT_ROOT="${SERENA_PROJECT:-$PROJECT}" MOE_USAGE_RECEIPT_FILE="${USAGE_RECEIPT_FILE:-}" MOE_USAGE_CONTEXT_JSON="${USAGE_RECEIPT_CONTEXT:-}" MOE_ACCOUNT_ID="${ACCOUNT_LEASED_ID:-}" MOE_ACCOUNT_SAMPLE_FILE="${ACCOUNT_SAMPLE_FILE:-}" "$NODE_CMD" "$PROMPT_CACHE_HELPER" codex-stream

            CLI_EXIT_CODE=${PIPESTATUS[0]}

            set -e
        else
            CODEX_TASK_ARGS+=("${CODEX_SANDBOX_ARGS[@]}")
            echo "Starting Codex (interactive TUI)..."
            echo ""
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} -c model_instructions_file=$CODEX_SEAT_INSTRUCTIONS_FILE -c '$CODEX_MOE_OVERRIDE' $(printf '%q ' "${CODEX_TASK_ARGS[@]}")-C \"${CLI_ROOT:-$PROJECT}\" \"<prompt>\""
            warn_codex_folder_trust
            start_moe_usage_receipt codex interactive
            set +e

            agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" \
                -c "model_instructions_file=$CODEX_SEAT_INSTRUCTIONS_FILE" \
                -c "$CODEX_MOE_OVERRIDE" \
                "${CODEX_TASK_ARGS[@]}" -C "${CLI_ROOT:-$PROJECT}" "$SHORT_PROMPT"

            CLI_EXIT_CODE=$?

            set -e
        fi
        # Avoid retaining a prior iteration's seat context in a long-running
        # wrapper. The EXIT trap also removes the secure temp directory on
        # signals and other process exits.
        rm -f "$CODEX_SEAT_INSTRUCTIONS_FILE" 2>/dev/null || true
        rm -f "$CODEX_SESSION_CONTEXT_FILE" 2>/dev/null || true
    elif [ "$CLI_TYPE" = "gemini" ]; then
        # Gemini mode runs Antigravity (agy) only, never the Gemini CLI, which rejects agy's flags.
        # MOE_AGY_COMMAND names agy when the IDE's PATH lacks it; a blank value counts as unset.
        # Under the protected marker COMMAND_BIN is already the trusted agy (protected_resolve_cli).
        if [ "$RUNTIME_PROTECTED" != 1 ]; then
            case "${MOE_AGY_COMMAND:-}" in
                *[![:space:]]*) COMMAND_BIN="$MOE_AGY_COMMAND" ;;
                *) if [ "$CMD_BASE" = "gemini" ]; then COMMAND_BIN="agy"; fi ;;
            esac
        fi
        if ! command -v "$COMMAND_BIN" &> /dev/null; then
            # printf, not echo -e: a backslash in the path (agy\c) must not end or mangle the line.
            printf '%b[ERROR]%b %s\n' "$RED" "$NC" "Antigravity CLI (agy) not found: $COMMAND_BIN. Install Antigravity, or set MOE_AGY_COMMAND to the agy binary path (the IDE may not see your shell PATH)."
            exit 1
        fi

        # Antigravity shares the project with other seats. Never put a seat's
        # role, inbox or task in the project's persistent .gemini/GEMINI.md.
        SHORT_PROMPT="$SYSTEM_APPEND

# Session Context (per-iteration)
$PROMPT"
        route_private_prompt SHORT_PROMPT
        if [ "$LAUNCH_INTERACTIVE" != true ]; then
            # Non-interactive headless mode
            echo -e "Starting Gemini (headless, --dangerously-skip-permissions)..."
            echo ""
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} --print \"<prompt>\" --dangerously-skip-permissions"
            set +e

            (cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" --print "$SHORT_PROMPT" --dangerously-skip-permissions)

            CLI_EXIT_CODE=$?

            set -e
        else
            # Interactive mode
            echo "Starting Gemini (interactive)..."
            echo ""
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} --prompt-interactive \"<prompt>\""
            set +e

            (cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" --prompt-interactive "$SHORT_PROMPT")

            CLI_EXIT_CODE=$?

            set -e
        fi
    elif [ "$CLI_TYPE" = "grok" ]; then
        # Check grok (xAI Grok Build) is available
        if ! command -v "$COMMAND_BIN" &> /dev/null; then
            echo -e "${RED}[ERROR]${NC} Grok command not found: $COMMAND_BIN. Install Grok Build first (curl -fsSL https://x.ai/cli/install.sh | bash)."
            exit 1
        fi

        # Auth is XAI_API_KEY or the OAuth cache from `grok login`; missing
        # both is a WARN, not a stop -- grok reports the real failure itself.
        if [ -z "${XAI_API_KEY:-}" ] && [ ! -f "$HOME/.grok/auth.json" ]; then
            echo -e "${YELLOW}[WARN]${NC} XAI_API_KEY is not set and ~/.grok/auth.json is missing - grok will fail to authenticate."
        fi

        # Grok instruction delivery chain:
        # 1. AGENTS.md / CLAUDE.md -> auto-loaded as project rules (like codex)
        # 2. .grok/config.toml -> MCP servers (moe proxy + Serena), written at pre-flight
        # 3. GROK_PROMPT_FILE below -> role doc + pre-flight results + role body,
        #    delivered via --prompt-file (headless) or pointed at from a short
        #    positional prompt (interactive). grok reads no stdin and has no
        #    --prompt flag, so the per-iteration prompt travels through a file
        #    under the secure temp dir (removed with it at exit) -- never a
        #    file in the project root.
        # -m ONLY for an explicit model (--model, settings.models.<role>, else
        # MOE_GROK_MODEL) -- never the wrapper's claude-opus-5-6 fallback.
        # --effort only when MOE_GROK_EFFORT is set.
        GROK_MODEL_ARGS=()
        GROK_MODEL="${EXPLICIT_MODEL:-${MOE_GROK_MODEL:-}}"
        if [ -n "$GROK_MODEL" ]; then
            GROK_MODEL_ARGS=(-m "$GROK_MODEL")
        fi
        GROK_EFFORT_ARGS=()
        if [ -n "${MOE_GROK_EFFORT:-}" ]; then
            GROK_EFFORT_ARGS=(--effort "$MOE_GROK_EFFORT")
        fi
        # Grok auto-merges MCP servers from ~/.claude.json / .cursor/mcp.json /
        # the project .mcp.json unless told not to -- the moe entry must come
        # from .grok/config.toml only (one proxy per session, worker id via
        # ${MOE_WORKER_ID:-}), and the auto-updater must not race a fleet launch.
        # GROK_CLAUDE_MCPS_ENABLED=0 GROK_CURSOR_MCPS_ENABLED=0
        # GROK_DISABLE_AUTOUPDATER=1 go on as an inline env prefix of both
        # launch lines below. The display string mirrors the optional argv.
        GROK_EXTRA_DISPLAY=""
        [ ${#GROK_MODEL_ARGS[@]} -gt 0 ] && GROK_EXTRA_DISPLAY="$GROK_EXTRA_DISPLAY ${GROK_MODEL_ARGS[*]}"
        [ ${#GROK_EFFORT_ARGS[@]} -gt 0 ] && GROK_EXTRA_DISPLAY="$GROK_EXTRA_DISPLAY ${GROK_EFFORT_ARGS[*]}"

        # The taskless launch decision is taken ONCE for every CLI type before
        # this dispatch (MOE_SKIP_LAUNCH), so this branch only runs when a CLI
        # really is launching.
        LAUNCH_SKIPPED=false

        # SYSTEM_APPEND + per-iteration session context (bash PROMPT already
        # carries DYNAMIC_CONTEXT + the role body -- it is not added twice).
        # Written only when a CLI actually launches this iteration.
        GROK_PROMPT_FILE="$(create_secure_temp)/grok-prompt.md"
        if [ "$LAUNCH_SKIPPED" = false ]; then
            printf '%s\n\n# Session Context (per-iteration)\n%s' "$SYSTEM_APPEND" "$PROMPT" > "$GROK_PROMPT_FILE"
            echo -e "${GREEN}[OK]${NC} Grok prompt file written to: $GROK_PROMPT_FILE"
        fi

        # The heartbeat sidecar is started once, centrally, before this
        # dispatch (start_heartbeat_sidecar above) and stopped after it -- no
        # per-branch start here.
        if [ "$LAUNCH_SKIPPED" = true ]; then
            : # CLI spawn skipped this iteration; post-flight + loop continue below.
        elif [ "$LAUNCH_INTERACTIVE" != true ]; then
            # Non-interactive headless mode
            echo ""
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} --prompt-file \"$GROK_PROMPT_FILE\" --yolo --cwd \"${CLI_ROOT:-$PROJECT}\" --no-auto-update --output-format plain$GROK_EXTRA_DISPLAY"
            set +e

            (cd "${CLI_ROOT:-$PROJECT}" && GROK_CLAUDE_MCPS_ENABLED=0 GROK_CURSOR_MCPS_ENABLED=0 GROK_DISABLE_AUTOUPDATER=1 agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" --prompt-file "$GROK_PROMPT_FILE" --yolo --cwd "${CLI_ROOT:-$PROJECT}" --no-auto-update --output-format plain "${GROK_MODEL_ARGS[@]}" "${GROK_EFFORT_ARGS[@]}")

            CLI_EXIT_CODE=$?

            set -e
        else
            # Interactive TUI: the initial prompt is a positional argument, so
            # keep it a short quote-free pointer at the prompt file.
            GROK_POINTER_PROMPT="Session context (routed mentions, pre-flight data) is in $GROK_PROMPT_FILE - read it. If a routed_mentions block is present, reply only to a tagged message that asks you something or needs your action, via moe.chat_send as workerId $WORKER_ID. Then follow your role doc."
            echo ""
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} --cwd \"${CLI_ROOT:-$PROJECT}\"${GROK_MODEL_ARGS:+ ${GROK_MODEL_ARGS[*]}} \"<prompt>\""
            set +e

            (cd "${CLI_ROOT:-$PROJECT}" && GROK_CLAUDE_MCPS_ENABLED=0 GROK_CURSOR_MCPS_ENABLED=0 GROK_DISABLE_AUTOUPDATER=1 agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" --cwd "${CLI_ROOT:-$PROJECT}" "${GROK_MODEL_ARGS[@]}" "$GROK_POINTER_PROMPT")

            CLI_EXIT_CODE=$?

            set -e
        fi
    elif [ "$CLI_TYPE" = "copilot" ]; then
        if ! command -v "$COMMAND_BIN" &> /dev/null; then
            printf '%b[ERROR]%b %s\n' "$RED" "$NC" "MOE_COPILOT_NOT_FOUND: GitHub Copilot CLI not found: $COMMAND_BIN. Install it (npm install -g @github/copilot), then sign in with copilot login." >&2
            exit 1
        fi
        COPILOT_MODEL="${EXPLICIT_MODEL:-${MOE_COPILOT_MODEL:-}}"
        COPILOT_EFFORT="${MOE_COPILOT_EFFORT:-${TASK_LAUNCH_EFFORT:-}}"
        [ "$COPILOT_EFFORT_UNSUPPORTED" != true ] || COPILOT_EFFORT=""
        COPILOT_OPTIONS=()
        [ -z "$COPILOT_MODEL" ] || COPILOT_OPTIONS+=(--model "$COPILOT_MODEL")
        [ -z "$COPILOT_EFFORT" ] || COPILOT_OPTIONS+=(--reasoning-effort "$COPILOT_EFFORT")
        COPILOT_PROMPT_FILE="$(create_secure_temp)/copilot-prompt.md"
        COPILOT_MCP_FILE="$(create_secure_temp)/copilot-mcp.json"
        COPILOT_FAILED_FILE=""
        if [ -z "$PROXY_CMD" ]; then
            COPILOT_FAILED_FILE=moe-proxy
        elif ! printf '%s\n\n# Session Context (per-iteration)\n%s' "$SYSTEM_APPEND" "$PROMPT" > "$COPILOT_PROMPT_FILE"; then
            COPILOT_FAILED_FILE="$COPILOT_PROMPT_FILE"
        elif ! write_copilot_mcp_config "$COPILOT_MCP_FILE" "$COPILOT_SERENA_ROOT"; then
            COPILOT_FAILED_FILE="$COPILOT_MCP_FILE"
        fi
        if [ -n "$COPILOT_FAILED_FILE" ]; then
            printf '%b[ERROR]%b %s\n' "$RED" "$NC" "MOE_COPILOT_CONFIG_FAILED: cannot write $COPILOT_FAILED_FILE; refusing to launch copilot without its prompt and moe server." >&2
            exit 1
        fi
        if [ "$LAUNCH_INTERACTIVE" != true ]; then
            if ! COPILOT_LOG_DIR="$(mktemp -d "$SECURE_TEMP_DIR/copilot-log.XXXXXX")"; then
                printf '[ERROR] Cannot create private Copilot log directory; refusing to launch.\n' >&2
                exit 1
            fi
            # This launch's private stderr copy, beside (never inside) its log dir.
            COPILOT_ERR_FILE="$COPILOT_LOG_DIR.stderr"
            if ! { : > "$COPILOT_ERR_FILE"; } 2>/dev/null; then
                printf '[ERROR] Cannot create private Copilot stderr copy %s; refusing to launch.\n' "$COPILOT_ERR_FILE" >&2
                exit 1
            fi
            COPILOT_ARGS=(-C "${CLI_ROOT:-$PROJECT}" --allow-all --no-ask-user --no-auto-update --disable-builtin-mcps --additional-mcp-config "@$COPILOT_MCP_FILE" "${COPILOT_OPTIONS[@]}" --log-dir "$COPILOT_LOG_DIR")
            if [ "${COPILOT_ARGV_PROBED:-false}" != true ] && [ "${MOE_DISABLE_ARGV_PROBE:-}" != 1 ]; then
                COPILOT_ARGV_PROBED=true
                PROBE_EXIT=0
                PROBE_OUT="$(cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${COPILOT_ARGS[@]}" --help < /dev/null 2>&1)" || PROBE_EXIT=$?
                if [ "$PROBE_EXIT" -ne 0 ] && printf '%s\n' "$PROBE_OUT" | grep -qiE 'unexpected argument|invalid value|unrecognized'; then
                    PROBE_LINE="$(printf '%s\n' "$PROBE_OUT" | grep -iE 'error|unexpected argument|invalid value|unrecognized' | sed -n '1{s/\r//g;p;}')"
                    COPILOT_VERSION=unknown
                    if VERSION_OUT="$(agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" --version < /dev/null 2>&1)"; then
                        COPILOT_VERSION="$(printf '%s\n' "$VERSION_OUT" | sed -n '1{s/\r//g;p;}')"
                    fi
                    copilot_fatal "MOE_CLI_ARGV_REJECTED: the installed copilot (${COPILOT_VERSION:-unknown}) rejects the wrapper's launch argv -- $PROBE_LINE. Rebuild and reinstall the Moe plugin (or pin the copilot version); relaunching cannot succeed, so this seat exits instead of looping. MOE_DISABLE_ARGV_PROBE=1 skips this check."
                fi
            fi
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} ${COPILOT_ARGS[*]}"
            set +e
            # stderr is shown live and copied (tee); stdout stays the terminal (fd 3).
            { (cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${COPILOT_ARGS[@]}" < "$COPILOT_PROMPT_FILE") 2>&1 1>&3 3>&- | tee -a "$COPILOT_ERR_FILE" >&2 3>&-; CLI_EXIT_CODE=${PIPESTATUS[0]}; } 3>&1
            set -e
            # One coded stop per launch: signed out, then not entitled (both from this launch's
            # own log, nonzero exit only), then the moe server blocked (its stderr copy, any exit).
            COPILOT_FATAL=""
            if [ "$CLI_EXIT_CODE" -ne 0 ] && copilot_log_has "$COPILOT_LOG_DIR" 'No authentication information found'; then
                COPILOT_FATAL='MOE_COPILOT_SIGNED_OUT: Copilot has no authentication information. Run copilot login, or set COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN. Windows and WSL sign in separately; this seat exits instead of looping.'
            elif [ "$CLI_EXIT_CODE" -ne 0 ] && copilot_log_has "$COPILOT_LOG_DIR" 'not authorized to use this Copilot feature'; then
                COPILOT_FATAL='MOE_COPILOT_NOT_ENTITLED: Copilot refused this GitHub account (HTTP 403): its Copilot plan or organization policy does not include Copilot CLI. Sign in with a GitHub account whose Copilot plan includes Copilot CLI (copilot login), or have the organization enable Copilot CLI (github.com/settings/copilot). Windows and WSL sign in separately; this seat exits instead of looping.'
            elif grep -qE "Third-party MCP servers are disabled|blocked by policy.*'moe'" "$COPILOT_ERR_FILE" 2>/dev/null; then
                COPILOT_FATAL='MOE_COPILOT_MCP_BLOCKED: the Copilot policy of this account blocked the moe MCP server, so this seat can neither claim nor complete a task. Use an account or organization whose Copilot policy allows MCP servers (github.com/settings/copilot); moe and serena are local stdio servers, and no MCP registry allowlist may exclude them. This seat exits instead of looping.'
            elif grep -qE "blocked by policy.*'serena'" "$COPILOT_ERR_FILE" 2>/dev/null; then
                echo -e "${YELLOW}[WARN]${NC} The Copilot policy of this account blocked the serena MCP server, so this run had no Serena tools (moe was not blocked). Allow MCP servers in the Copilot policy to restore them."
            fi
            # Only a launch that passed --reasoning-effort sets the flag: the same error with no flag stays a launch failure, with its backoff, so it cannot relaunch in a loop.
            if [ "$ROLE" != excellence ] && [ -z "$COPILOT_FATAL" ] && [ "$CLI_EXIT_CODE" -ne 0 ] && [ -n "$COPILOT_EFFORT" ] \
                && grep -qF 'does not support reasoning effort configuration' "$COPILOT_ERR_FILE" 2>/dev/null; then
                COPILOT_EFFORT_UNSUPPORTED=true
                COPILOT_EFFORT_RELAUNCH=true
                printf '%b[WARN]%b %s\n' "$YELLOW" "$NC" "MOE_COPILOT_EFFORT_UNSUPPORTED: the Copilot model does not support reasoning effort configuration (requested: $COPILOT_EFFORT). This seat now launches Copilot without --reasoning-effort, also when MOE_COPILOT_EFFORT is set. This exit does not count as a launch failure, and the next launch starts now."
            fi
            rm -rf -- "$COPILOT_LOG_DIR" "$COPILOT_ERR_FILE" 2>/dev/null || true
            [ -z "$COPILOT_FATAL" ] || copilot_fatal "$COPILOT_FATAL"
        else
            COPILOT_POINTER_PROMPT="Session context (routed mentions, pre-flight data) is in $COPILOT_PROMPT_FILE - read it. If a routed_mentions block is present, reply only to a tagged message that asks you something or needs your action, via moe.chat_send as workerId $WORKER_ID. Then follow your role doc."
            echo "Command: $COMMAND_BIN ${COMMAND_ARGV[*]} -C \"${CLI_ROOT:-$PROJECT}\" --no-auto-update --disable-builtin-mcps --additional-mcp-config \"@$COPILOT_MCP_FILE\" ${COPILOT_OPTIONS[*]} -i \"<prompt>\""
            set +e
            (cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" -C "${CLI_ROOT:-$PROJECT}" --no-auto-update --disable-builtin-mcps --additional-mcp-config "@$COPILOT_MCP_FILE" "${COPILOT_OPTIONS[@]}" -i "$COPILOT_POINTER_PROMPT")
            CLI_EXIT_CODE=$?
            set -e
        fi
    else
        # Enable Claude Code subagents for all Moe roles by default. Architects
        # benefit hugely from Explore-style parallel research; workers fan out
        # test runs; QA spawns a code-reviewer subagent. Opt-out via
        # project.json settings.enableAgentTeams=false.
        unset CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
        if [ "$ENABLE_AGENT_TEAMS" = "true" ]; then
            export CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1
        fi

        # Write system prompt to a temp file to avoid command-line size/quoting issues
        # (system prompt contains XML tags, backticks, and JSON that can break arg passing)
        SYSTEM_PROMPT_FILE=$(create_secure_temp)/system-prompt.md
        printf '%s' "$SYSTEM_APPEND" > "$SYSTEM_PROMPT_FILE"
        if [ "$AUTO_CLAIM" = true ] || [ "$ROLE" = excellence ]; then route_prompt_overflow PROMPT; fi

        # Token-budget debug: set MOE_DEBUG_PROMPT_SIZE=1 to print final
        # SYSTEM_APPEND size before launching the agent. Used to measure
        # token-cut wins; not on by default.
        if [ "${MOE_DEBUG_PROMPT_SIZE:-}" = "1" ]; then
            PROMPT_BYTES=$(printf '%s' "$SYSTEM_APPEND" | wc -c | tr -d ' ')
            echo -e "${BLUE}[prompt-size]${NC} SYSTEM_APPEND = ${PROMPT_BYTES} bytes ($((PROMPT_BYTES / 4)) tokens approx)"
        fi

        # Only the `claude` CLI honors --model; codex/gemini pick their own.
        # Per-task tier (launch hint) overrides the seat default model unless the
        # operator pinned one (--model / settings.models.<role>). With no tier (a
        # planning or governance session, an untiered row) effort is xhigh, not
        # max: every output token is paid again as cached context on each later
        # turn. MOE_CLAUDE_DEFAULT_EFFORT overrides it; any other value keeps xhigh.
        ITER_MODEL="$RESOLVED_MODEL"
        if [ -z "$EXPLICIT_MODEL" ] && [ -n "$TASK_LAUNCH_MODEL" ]; then
            ITER_MODEL="$TASK_LAUNCH_MODEL"
        fi
        case "${MOE_CLAUDE_DEFAULT_EFFORT:-}" in
            low|medium|high|xhigh|max) MOE_DEFAULT_EFFORT="$MOE_CLAUDE_DEFAULT_EFFORT" ;;
            *) MOE_DEFAULT_EFFORT=xhigh ;;
        esac
        ITER_EFFORT="${TASK_LAUNCH_EFFORT:-$MOE_DEFAULT_EFFORT}"
        if [ "$CLI_TYPE" = "claude" ] && [ -n "$TASK_LAUNCH_TIER" ]; then
            echo -e "${GREEN}[OK]${NC} Task tier: $TASK_LAUNCH_TIER (model ${ITER_MODEL:-default}, effort $ITER_EFFORT)"
        fi
        MODEL_ARGS=()
        if [ "$CLI_TYPE" = "claude" ] && [ -n "$ITER_MODEL" ]; then
            MODEL_ARGS=(--model "$ITER_MODEL")
        fi
        if [ "$ROLE" = excellence ]; then
            # Keep --append-system-prompt-file after this list so it cannot consume the prompt.
            MODEL_ARGS+=(--disallowedTools Edit Write NotebookEdit
                mcp__serena__replace_symbol_body mcp__serena__insert_after_symbol mcp__serena__insert_before_symbol
                mcp__serena__create_text_file mcp__serena__replace_regex mcp__serena__replace_content
                mcp__serena__replace_in_files mcp__serena__rename_symbol mcp__serena__safe_delete_symbol
                mcp__serena__delete_lines mcp__serena__replace_lines mcp__serena__insert_at_line)
        fi

        # Prompt-cache stability. The default Claude Code system prompt bakes
        # in per-launch / per-machine sections (cwd, env info, memory paths,
        # git status) AHEAD of our --append-system-prompt-file content, so
        # the volatile bits sit at the front of the prefix and invalidate the
        # cache on every launch. This flag moves them into the first user
        # message, leaving the stable default system prompt + our role /
        # CLAUDE.md / skills as a contiguous cacheable prefix. Safe with
        # --append-system-prompt-file (only ignored if --system-prompt is
        # set, which we never pass). Opt out via MOE_NO_DYNAMIC_PROMPT_EXCLUDE=1.
        CACHE_ARGS=()
        if [ "$CLI_TYPE" = "claude" ] && [ -z "${MOE_NO_DYNAMIC_PROMPT_EXCLUDE:-}" ]; then
            CACHE_ARGS=(--exclude-dynamic-system-prompt-sections)
        fi

        # Cache TTL: the API offers 5m (default) or 1h, nothing longer. A seat
        # that waits on a long tool call (gradle, full vitest, postflight) or
        # on a usage-limit backoff loses the 5m cache and re-reads the whole
        # prefix; 1h keeps it warm. Operator env wins; FORCE_PROMPT_CACHING_5M
        # still overrides both. Claude Code < 2.1.242 ignores the variables.
        # Auto-compact window: native-1M models compact at ~967K by default and
        # a long session re-reads that context on every turn (measured: 700-1300
        # turns at 500-950K). Per role, since a flat 300K made architects
        # compact every ~116 turns and QA mid-review (fleet audit 2026-10-09):
        # worker 300K (its state lives on the board), qa 500K, architect 600K;
        # compaction fires ~32K under the window. A governor is back at 300K: it
        # wakes on every chat signal, and each wake re-read a context of 360K on
        # average (fleet audit 2026-12-15; replayed at 300K, its turns cost a
        # third less, and a smaller window buys no more). A self-restart
        # inherits this export, so MOE_COMPACT_WINDOW_DEFAULT marks the value as
        # the wrapper's own and a reload re-derives it; an unmarked value is the
        # operator's and wins, except 300000, the flat default of the wrappers
        # before this one, inherited by the reload that installs it. Older
        # Claude Code ignores the variable.
        # moe-compaction-keeper (scripts/mods/) carries the seat's task state
        # through each compaction; MOE_DISABLE_COMPACTION_KEEPER=1 leaves it out.
        # moe-account-switch (scripts/mods/) ends a TUI session once Moe says
        # its Claude account is spent, so this loop relaunches the seat on the
        # next one. Only for a TUI launch whose loop relaunches the seat (a
        # --print run, a taskless one included, already ends per task; a
        # --no-loop seat would end for good);
        # MOE_DISABLE_ACCOUNT_SWITCH_MOD=1 leaves it out. Where this loop
        # also claims for the seat (auto-claim, not a governor) it sets
        # MOE_SESSION_ENDS_WHEN_IDLE, and the mod ends a session whose seat holds
        # no task once a turn is over instead of parking until an operator /exit.
        if [ "$CLI_TYPE" = "claude" ]; then
            export CLAUDE_CODE_PROMPT_CACHE_TTL="${CLAUDE_CODE_PROMPT_CACHE_TTL:-1h}"
            export CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL="${CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL:-1h}"
            # Seat profile: a seat works from the moe and serena servers. The
            # account's claude.ai connectors (their instructions and tool names)
            # are startup context it never calls, written into every session and
            # re-read on every turn: about 2.7K tokens on Claude Code 2.1.346.
            # An operator value wins. Not CLAUDE_CODE_DISABLE_BUNDLED_SKILLS:
            # measured on the same version, it moves the skills' text into the
            # tool descriptions and the prompt grows by about 3.9K tokens.
            export ENABLE_CLAUDEAI_MCP_SERVERS="${ENABLE_CLAUDEAI_MCP_SERVERS:-false}"
            # Claude's auto memory lives in the config dir, so under account
            # rotation it is a second store beside Serena, one copy per account.
            # MOE_SEAT_AUTO_MEMORY=off keeps it out of the seat; move its notes
            # to Serena first, since the seat then loads none of them.
            if [ "${MOE_SEAT_AUTO_MEMORY:-}" = off ]; then
                export CLAUDE_CODE_DISABLE_AUTO_MEMORY="${CLAUDE_CODE_DISABLE_AUTO_MEMORY:-1}"
            fi
            case "$ROLE" in
                qa) moe_compact_window=500000 ;;
                architect) moe_compact_window=600000 ;;
                *) moe_compact_window=300000 ;;
            esac
            case "${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}" in
                ""|"${MOE_COMPACT_WINDOW_DEFAULT:-300000}")
                    export CLAUDE_CODE_AUTO_COMPACT_WINDOW="$moe_compact_window" MOE_COMPACT_WINDOW_DEFAULT="$moe_compact_window" ;;
            esac
            moe_keeper_dir="$SCRIPT_DIR/mods/moe-compaction-keeper"
            if [ -z "${MOE_DISABLE_COMPACTION_KEEPER:-}" ] && [ -d "$moe_keeper_dir" ]; then
                case ":${CLAUDE_CODE_PLUGIN_DIRS:-}:" in
                    *":$moe_keeper_dir:"*) ;;
                    *) export CLAUDE_CODE_PLUGIN_DIRS="${CLAUDE_CODE_PLUGIN_DIRS:+$CLAUDE_CODE_PLUGIN_DIRS:}$moe_keeper_dir" ;;
                esac
            fi
            moe_switch_dir="$SCRIPT_DIR/mods/moe-account-switch"
            unset MOE_SESSION_ENDS_WHEN_IDLE
            if [ "$LAUNCH_INTERACTIVE" = true ] && [ "$LOOP_ENABLED" = true ] \
                && [ -z "${MOE_DISABLE_ACCOUNT_SWITCH_MOD:-}" ] && [ -d "$moe_switch_dir" ]; then
                case ":${CLAUDE_CODE_PLUGIN_DIRS:-}:" in
                    *":$moe_switch_dir:"*) ;;
                    *) export CLAUDE_CODE_PLUGIN_DIRS="${CLAUDE_CODE_PLUGIN_DIRS:+$CLAUDE_CODE_PLUGIN_DIRS:}$moe_switch_dir" ;;
                esac
                if [ "$AUTO_CLAIM" = true ] && [ "$ROLE" != governor ]; then export MOE_SESSION_ENDS_WHEN_IDLE=1; fi
            fi
        fi

        # Per-task one-shot mode (parity with moe-agent.ps1). --print runs
        # claude non-interactively: the model executes tool calls until it
        # produces an end_turn without a tool call, then the process exits —
        # combined with the polling loop this caps each CLI invocation at one
        # task and resets context (and standards-compliance decay) per task.
        # Workers/QA default to it; architect/governor/excellence default to interactive;
        # --interactive / --no-interactive override (see INTERACTIVE above).
        # A taskless session runs --print even on an interactive seat
        # (LAUNCH_INTERACTIVE). stream-json + the parser below keep tool
        # activity visible — without it --print is silent for minutes during
        # tool phases, which is indistinguishable from a hang.
        PRINT_ARGS=()
        if [ "$CLI_TYPE" = "claude" ] && [ "$LAUNCH_INTERACTIVE" != true ]; then
            PRINT_ARGS=(--print --permission-mode bypassPermissions --output-format stream-json --include-partial-messages --verbose)
        fi
        # An interactive leased seat prints no stream-json, so its account usage
        # comes from claude's statusline (moe-account-lease.mjs statusline). The
        # account's config directory also holds none of the operator's
        # approvals for the project's .mcp.json servers, so they are named
        # explicitly (a -p seat connects them without asking).
        if [ -n "$ACCOUNT_LEASED_ID" ] && [ ${#PRINT_ARGS[@]} -eq 0 ]; then
            if [ -f "${CLI_ROOT:-$PROJECT}/.mcp.json" ]; then ACCOUNT_ARGS+=(--mcp-config "${CLI_ROOT:-$PROJECT}/.mcp.json"); fi
            if "$NODE_CMD" "$ACCOUNT_HELPER" statusline-settings "$ACCOUNT_SETTINGS_FILE" >/dev/null 2>&1; then
                ACCOUNT_ARGS+=(--settings "$ACCOUNT_SETTINGS_FILE")
            fi
        fi

        # Inline stream-json pretty-printer for --print mode (mirrors the
        # PowerShell launcher's parser): terse per-event lines for init /
        # tool_use / text / rate-limit / result; non-JSON lines pass through.
        # It ALSO harvests the paths the model's editing tools wrote into
        # $MOE_TOOL_WRITES_FILE, TOP-relative -- the TOOL tier of the
        # post-flight attribution: a path this session's tools wrote is the
        # session's own even when a peer's plan also names it and even with
        # other workers active. Only complete assistant tool_use blocks can
        # supply an editing call, followed by its matching successful tool_result.
        # Partial stream events are display only; calls alone are not writes.
        # What counts (ps1 twin: Get-MoeToolWrittenPaths / Complete-MoeToolWrite):
        #   Edit / Write / MultiEdit / NotebookEdit: file_path|notebook_path;
        #   Serena's single-file editors (old names kept for older installs,
        #     and the optional line editors): relative_path;
        #   safe_delete_symbol: relative_path, only on its 'OK' (a 'Cannot
        #     delete' answer changed nothing);
        #   rename_symbol: its declaring relative_path only, on 'Successfully
        #     renamed'. The result names no referencing file, so those get no
        #     witness (documented gap);
        #   replace_in_files: exactly the files its applied summary lists (a
        #     dry run or a failed guard lists none).
        # Absolute paths outside the repo are dropped
        # with a WARN. Gemini, grok and the codex TUI have no such stream: their
        # TOOL set is empty (documented). codex exec's --json stream is
        # harvested on the codex branch by prompt-cache-witness.mjs.
        STREAM_JSON_PARSER=$(cat <<'PYEOF'
import json, os, re, sys
tool_json = ''
tool_name = ''
pending_edits = {}
finished_edits = set()
in_text = False
harvest_path = os.environ.get('MOE_TOOL_WRITES_FILE') or ''
top = (os.environ.get('MOE_GIT_TOP') or '').replace('\\', '/').rstrip('/')
rel = os.environ.get('MOE_GIT_REL') or ''
serena_root = (os.environ.get('MOE_SERENA_PROJECT_ROOT') or '').replace('\\', '/').rstrip('/')
CI = sys.platform in ('win32', 'darwin')
WRITE_TOOLS = ('Edit', 'Write', 'MultiEdit', 'NotebookEdit')
SERENA_TOOLS = ('replace_symbol_body', 'insert_after_symbol', 'insert_before_symbol', 'create_text_file', 'replace_regex',
                'replace_content', 'delete_lines', 'replace_lines', 'insert_at_line',
                'rename_symbol', 'safe_delete_symbol', 'replace_in_files')
REPLACED_HEADER = re.compile(r'^Replaced \d+ ' + re.escape('occurrence(s) in') + r' \d+ ' + re.escape('file(s):') + '$')
REPLACED_FILE = re.compile(r'^  (.+): \d+$')
def w(s):
    sys.stdout.write(s); sys.stdout.flush()
ACCOUNT_ID = os.environ.get('MOE_ACCOUNT_ID') or ''
ACCOUNT_SAMPLE_FILE = os.environ.get('MOE_ACCOUNT_SAMPLE_FILE') or ''
account_windows = {}
account_refused = False
def account_sample(rl):
    # Usage of the leased account, for moe.report_account_usage (twin: the ps1
    # rate_limit_event branch). utilization is a 0-1 fraction per
    # unifiedWindows entry; status (overage while isUsingOverage) belongs to
    # the rateLimitType window. Best-effort.
    global account_refused
    if not ACCOUNT_ID or not ACCOUNT_SAMPLE_FILE:
        return
    try:
        uw = rl.get('unifiedWindows')
        if isinstance(uw, dict):
            for name, win in uw.items():
                u = win.get('utilization') if isinstance(win, dict) else None
                if isinstance(u, (int, float)) and not isinstance(u, bool):
                    entry = account_windows.setdefault(name, {})
                    entry['utilization'] = u
                    if win.get('resetsAt') is not None:
                        entry['resetsAt'] = win.get('resetsAt')
        status = 'overage' if rl.get('isUsingOverage') else rl.get('status')
        kind = rl.get('rateLimitType')
        if isinstance(kind, str) and isinstance(status, str):
            entry = account_windows.setdefault(kind, {})
            entry['status'] = status
            if 'resetsAt' not in entry and rl.get('resetsAt') is not None:
                entry['resetsAt'] = rl.get('resetsAt')
            if status in ('rejected', 'overage'):
                account_refused = True
        tmp = ACCOUNT_SAMPLE_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump({'accountId': ACCOUNT_ID, 'windows': account_windows, 'refused': account_refused}, fh)
        os.replace(tmp, ACCOUNT_SAMPLE_FILE)
    except Exception:
        pass
def base_name(n):
    n = n or ''
    return n.split('__')[-1] if n.startswith('mcp__') else n
def to_top_rel(raw):
    if not isinstance(raw, str) or not raw.strip():
        return None
    p = raw.strip().replace('\\', '/')
    if sys.platform == 'win32':
        m = re.match(r'^/([A-Za-z])/(.*)$', p)
        if m:
            p = m.group(1).upper() + ':/' + m.group(2)
    if p.startswith('/') or re.match(r'^[A-Za-z]:/', p):
        if not top:
            return None
        a = p.lower() if CI else p
        t = top.lower() if CI else top
        if not a.startswith(t + '/'):
            return None
        # A control character (a line break) would append a second, forged witness line;
        # prompt-cache-witness.mjs refuses the same set.
        rest = p[len(top) + 1:]
        return None if re.search(r'[\x00-\x1f]', rest) else rest
    while p.startswith('./'):
        p = p[2:]
    if not p or re.search(r'[\x00-\x1f]', p) or any(seg == '..' for seg in p.split('/')):
        return None
    return rel + p
def result_text(block):
    # The tool_result text: a string, or the text parts of a [{type:text}]
    # list (how Claude Code reports MCP results). Serena wraps an edit that
    # added diagnostics as {"result": <text>, "diagnostics...": ...}.
    c = block.get('content')
    if isinstance(c, list):
        c = '\n'.join(p['text'] for p in c if isinstance(p, dict) and p.get('type') == 'text' and isinstance(p.get('text'), str))
    if not isinstance(c, str):
        return ''
    c = c.strip()
    if c.startswith('{'):
        try:
            d = json.loads(c)
        except Exception:
            d = None
        if isinstance(d, dict) and isinstance(d.get('result'), str):
            c = d['result'].strip()
    return c
def serena_changed(n, inp, block):
    # The relative paths a Serena call demonstrably changed. Fail closed: a
    # TOOL witness beats a peer's declaration, so a result that does not
    # prove the edit witnesses nothing.
    rp = inp.get('relative_path')
    if n not in ('safe_delete_symbol', 'rename_symbol', 'replace_in_files'):
        return [rp]
    text = result_text(block)
    if n == 'safe_delete_symbol':
        return [rp] if text == 'OK' else []
    if n == 'rename_symbol':
        # The result names no file: the declaring file is witnessed, the
        # referencing files it rewrote are not (documented gap).
        return [rp] if text.startswith('Successfully renamed') else []
    lines = text.splitlines()
    if not lines or not REPLACED_HEADER.match(lines[0]):
        return []
    out = []
    for ln in lines[1:]:
        m = REPLACED_FILE.match(ln)
        if not m:
            break
        out.append(m.group(1))
    return out
def harvest(name, inp, block):
    if not harvest_path or not isinstance(inp, dict):
        return
    n = base_name(name)
    if n in WRITE_TOOLS:
        raws = [inp.get('file_path'), inp.get('notebook_path')]
    elif n in SERENA_TOOLS:
        # Serena resolves relative_path (and its summary paths) against ITS
        # project root (the serenaProject override can point outside this Moe
        # project): join it there first so the harvest maps the REAL file --
        # exactly what the ps1 twin's Get-MoeToolWrittenPaths does. Absolute
        # results outside the repo are then dropped by to_top_rel with the
        # usual WARN.
        raws = []
        for raw0 in serena_changed(n, inp, block):
            if isinstance(raw0, str) and raw0.strip() and serena_root:
                p0 = raw0.strip().replace('\\', '/')
                if not (p0.startswith('/') or re.match(r'^[A-Za-z]:/', p0)):
                    raw0 = serena_root + '/' + p0
            raws.append(raw0)
    else:
        # complete_step.modifiedFiles is a declaration, already in ASSERTED;
        # it is not evidence that this session's editing tools wrote the path.
        return
    for raw in raws:
        if not isinstance(raw, str) or not raw.strip():
            continue
        r = to_top_rel(raw)
        if r is None:
            w('  [WARN] tool write outside the repo not harvested: %s\n' % raw)
            continue
        try:
            with open(harvest_path, 'a', encoding='utf-8') as fh:
                fh.write(r + '\n')
        except Exception:
            pass
def queue_edit(identifier, name, inp):
    if not isinstance(identifier, str) or not identifier or identifier in finished_edits:
        return
    name = base_name(name)
    if name not in WRITE_TOOLS + SERENA_TOOLS or not isinstance(inp, dict):
        return
    value = (name, inp)
    # Stream and full assistant events may repeat one call. Conflicting repeats
    # cannot replace its identity and authorize another path.
    if identifier in pending_edits and pending_edits[identifier] != value:
        pending_edits[identifier] = None
    else:
        pending_edits[identifier] = value
def finish_edit(block):
    identifier = block.get('tool_use_id')
    if not isinstance(identifier, str) or identifier not in pending_edits:
        return
    value = pending_edits.pop(identifier)
    finished_edits.add(identifier)
    if value is not None and block.get('is_error', False) is False:
        harvest(value[0], value[1], block)
for line in sys.stdin:
    line = line.rstrip('\n')
    if not line.strip():
        continue
    try:
        evt = json.loads(line)
    except Exception:
        evt = None
    if not isinstance(evt, dict):
        w(line + '\n'); continue
    t = evt.get('type')
    if t == 'system' and evt.get('subtype') == 'init':
        w('  [init] %d tools, %d MCP server(s), model=%s\n' % (len(evt.get('tools') or []), len(evt.get('mcp_servers') or []), evt.get('model')))
    elif t == 'stream_event':
        e = evt.get('event') or {}
        et = e.get('type')
        if et == 'content_block_start':
            cb = e.get('content_block') or {}
            if cb.get('type') == 'tool_use':
                tool_json = ''
                tool_name = cb.get('name') or ''
                in_text = False
                w('  -> %s' % cb.get('name'))
            elif cb.get('type') == 'text':
                in_text = True
                w('  ')
            else:
                in_text = False
        elif et == 'content_block_delta':
            d = e.get('delta') or {}
            if d.get('type') == 'text_delta':
                w(d.get('text') or '')
            elif d.get('type') == 'input_json_delta':
                tool_json += d.get('partial_json') or ''
        elif et == 'content_block_stop':
            if tool_json:
                j = tool_json if len(tool_json) <= 140 else tool_json[:140] + '...'
                w(' %s\n' % j)
                tool_json = ''
            elif in_text:
                w('\n')
                in_text = False
    elif t == 'assistant' and evt.get('isReplay', False) is False:
        # Non-streamed assistant turns carry the full tool_use.input.
        msg = evt.get('message') or {}
        for blk in (msg.get('content') or []):
            if isinstance(blk, dict) and blk.get('type') == 'tool_use':
                try:
                    queue_edit(blk.get('id'), blk.get('name'), blk.get('input'))
                except Exception:
                    pass
    elif t == 'user' and evt.get('isReplay', False) is False:
        msg = evt.get('message') or {}
        for blk in (msg.get('content') or []):
            if isinstance(blk, dict) and blk.get('type') == 'tool_result':
                try:
                    finish_edit(blk)
                except Exception:
                    pass
    elif t == 'rate_limit_event':
        rl = evt.get('rate_limit_info') or {}
        tag = 'OVERAGE' if rl.get('isUsingOverage') else rl.get('status')
        w('  [rate-limit %s %s]\n' % (tag, rl.get('rateLimitType')))
        account_sample(rl)
    elif t == 'result':
        dur = evt.get('duration_ms')
        dur_s = ('%.1fs' % (dur / 1000.0)) if dur else '?'
        w('  [result] turns=%s dur=%s stop=%s\n' % (evt.get('num_turns'), dur_s, evt.get('stop_reason')))
PYEOF
)

        # The taskless launch decision is taken ONCE for every CLI type before
        # this dispatch (MOE_SKIP_LAUNCH), so this branch only runs when a CLI
        # really is launching.
        LAUNCH_SKIPPED=false

        prepare_claude_tui_usage() {
            MOE_MEASURE_TUI=false
            [ -n "${USAGE_RECEIPT_FILE:-}" ] || return 0
            local arg id
            for arg in "${COMMAND_ARGV[@]}"; do
                case "${arg%%=*}" in --session-id|--resume|--continue|--fork-session|--from-pr|--name|-c|-r|-n) return 0 ;; esac
            done
            # The usage helper may be native Windows node under Git Bash.
            id="${USAGE_RECEIPT_FILE##*\\}"; id="${id##*/}"
            CACHE_ARGS+=(--session-id "${id%.jsonl}")
            MOE_MEASURE_TUI=true
        }
        finish_claude_tui_usage() {
            if [ "$MOE_MEASURE_TUI" = true ]; then
                CLAUDE_CONFIG_DIR="${ACCOUNT_LEASED_DIR:-${CLAUDE_CONFIG_DIR:-}}" MOE_USAGE_RECEIPT_FILE="$USAGE_RECEIPT_FILE" MOE_USAGE_CONTEXT_JSON="$USAGE_RECEIPT_CONTEXT" "$NODE_CMD" "$PROMPT_CACHE_HELPER" claude-interactive || true
            fi
        }
        if [ "$LAUNCH_SKIPPED" = true ]; then
            : # CLI spawn skipped this iteration; post-flight + loop continue below.
        elif [ "$AUTO_CLAIM" = true ] || [ "$ROLE" = excellence ]; then
            # Usage receipt launch boundary.
            USAGE_LAUNCH_MODE=interactive
            [ ${#PRINT_ARGS[@]} -eq 0 ] || USAGE_LAUNCH_MODE=headless
            start_moe_usage_receipt "$CLI_TYPE" "$USAGE_LAUNCH_MODE"
            LAUNCH_LABEL="with auto-claim"
            if [ "$AUTO_CLAIM" != true ]; then LAUNCH_LABEL="for Excellence"; fi
            if [ ${#PRINT_ARGS[@]} -gt 0 ]; then
                echo "Starting ${CLI_TYPE} $LAUNCH_LABEL (one-shot --print)..."
            else
                echo "Starting ${CLI_TYPE} $LAUNCH_LABEL (interactive TUI)..."
            fi
            echo ""
            set +e

            if [ ${#PRINT_ARGS[@]} -gt 0 ]; then
                # Pipe through the parser; the subshell's exit (the CLI's) is
                # PIPESTATUS[0] — the parser's own status is irrelevant.
                (apply_account_env; cd "${CLI_ROOT:-$PROJECT}" || exit 1
                 if [ -n "${PROMPT_OVERFLOW_FILE:-}" ]; then
                     agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${MODEL_ARGS[@]}" --append-system-prompt-file "$SYSTEM_PROMPT_FILE" "${CACHE_ARGS[@]}" "${ACCOUNT_ARGS[@]}" --effort "$ITER_EFFORT" "${PRINT_ARGS[@]}" < "$PROMPT_OVERFLOW_FILE" 2>&1
                 else
                     agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${MODEL_ARGS[@]}" --append-system-prompt-file "$SYSTEM_PROMPT_FILE" "${CACHE_ARGS[@]}" "${ACCOUNT_ARGS[@]}" --effort "$ITER_EFFORT" "${PRINT_ARGS[@]}" "$PROMPT" 2>&1
                 fi) | MOE_USAGE_RECEIPT_FILE="${USAGE_RECEIPT_FILE:-}" MOE_USAGE_CONTEXT_JSON="${USAGE_RECEIPT_CONTEXT:-}" "$NODE_CMD" "$PROMPT_CACHE_HELPER" claude-stream | MOE_TOOL_WRITES_FILE="$MOE_TOOL_WRITES_FILE" MOE_GIT_TOP="$MOE_TOP" MOE_GIT_REL="$MOE_REL" MOE_SERENA_PROJECT_ROOT="${SERENA_PROJECT:-$PROJECT}" MOE_ACCOUNT_ID="$ACCOUNT_LEASED_ID" MOE_ACCOUNT_SAMPLE_FILE="$ACCOUNT_SAMPLE_FILE" $PYTHON_CMD -u -c "$STREAM_JSON_PARSER"
                CLI_EXIT_CODE=${PIPESTATUS[0]}
            else
                prepare_claude_tui_usage
                (apply_account_env; cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${MODEL_ARGS[@]}" --append-system-prompt-file "$SYSTEM_PROMPT_FILE" "${CACHE_ARGS[@]}" "${ACCOUNT_ARGS[@]}" --effort "$ITER_EFFORT" "$PROMPT")
                CLI_EXIT_CODE=$?
                finish_claude_tui_usage
            fi

            set -e
        else
            set +e

            if [ ${#PRINT_ARGS[@]} -gt 0 ]; then
                start_moe_usage_receipt "$CLI_TYPE" headless
                (apply_account_env; cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${MODEL_ARGS[@]}" --append-system-prompt-file "$SYSTEM_PROMPT_FILE" "${CACHE_ARGS[@]}" "${ACCOUNT_ARGS[@]}" --effort "$ITER_EFFORT" "${PRINT_ARGS[@]}" 2>&1) | MOE_USAGE_RECEIPT_FILE="${USAGE_RECEIPT_FILE:-}" MOE_USAGE_CONTEXT_JSON="${USAGE_RECEIPT_CONTEXT:-}" "$NODE_CMD" "$PROMPT_CACHE_HELPER" claude-stream | MOE_TOOL_WRITES_FILE="$MOE_TOOL_WRITES_FILE" MOE_GIT_TOP="$MOE_TOP" MOE_GIT_REL="$MOE_REL" MOE_SERENA_PROJECT_ROOT="${SERENA_PROJECT:-$PROJECT}" MOE_ACCOUNT_ID="$ACCOUNT_LEASED_ID" MOE_ACCOUNT_SAMPLE_FILE="$ACCOUNT_SAMPLE_FILE" $PYTHON_CMD -u -c "$STREAM_JSON_PARSER"
                CLI_EXIT_CODE=${PIPESTATUS[0]}
            else
                start_moe_usage_receipt "$CLI_TYPE" interactive
                prepare_claude_tui_usage
                (apply_account_env; cd "${CLI_ROOT:-$PROJECT}" && agent_git_exec "$COMMAND_BIN" "${COMMAND_ARGV[@]}" "${MODEL_ARGS[@]}" --append-system-prompt-file "$SYSTEM_PROMPT_FILE" "${CACHE_ARGS[@]}" "${ACCOUNT_ARGS[@]}" --effort "$ITER_EFFORT")
                CLI_EXIT_CODE=$?
                finish_claude_tui_usage
            fi

            set -e
        fi
    fi

    if [ -n "${AGENT_GIT_GUARD_ROOT:-}" ]; then rm -rf -- "$AGENT_GIT_GUARD_ROOT"; AGENT_GIT_GUARD_ROOT=""; fi
    remove_moe_tool_shell
    if [ -n "$PROMPT_OVERFLOW_FILE" ]; then rm -f -- "$PROMPT_OVERFLOW_FILE"; PROMPT_OVERFLOW_FILE=""; fi
    stop_heartbeat_sidecar

    # Launch-failure classification (tracker declared above the main loop).
    CLI_ELAPSED_SEC=-1
    if [ -n "$CLI_LAUNCHED_AT" ]; then CLI_ELAPSED_SEC=$(( $(date +%s) - CLI_LAUNCHED_AT )); fi
    CLI_EXIT_FOR_LAUNCH="${CLI_EXIT_CODE:-0}"
    # A failed VM job must not invoke the host CLI's signin-state probe.
    if [ "$VM_ROUTE" != true ]; then account_after_exit "$CLI_EXIT_FOR_LAUNCH"; fi
    if [ "$MOE_SKIP_LAUNCH" = true ]; then
        # No CLI ran (MOE_TASKLESS_NO_LAUNCH above set CLI_EXIT_CODE=0): neither
        # a launch that ran nor a launch failure. Read as a success it zeroed the
        # streak and its backoff, and after three failures it posted a false
        # "CLI launches again" line. The streak, its backoff and the launch
        # outage state stay as they were.
        :
    elif [ "$ACCOUNT_RELAUNCH" = true ]; then
        # The account ran out or signed out, not the session: give the resume
        # attempt back and skip the launch-failure backoff. A fast exit is still
        # a launch that did no work, which is what the landing reads the flag for.
        ACCOUNT_LAST_FAILED="$ACCOUNT_LEASED_ID"
        if [ "$CLI_ELAPSED_SEC" -ge 0 ] && [ "$CLI_ELAPSED_SEC" -lt "$LAUNCH_FAIL_SEC" ]; then CURRENT_LAUNCH_FAILED=true; fi
        if [ "$RESUME_ATTEMPTS" -gt 0 ]; then RESUME_ATTEMPTS=$((RESUME_ATTEMPTS - 1)); fi
        LAUNCH_FAIL_STREAK=0
        LAUNCH_FAIL_BACKOFF_SEC=0
    elif [ "$COPILOT_EFFORT_RELAUNCH" = true ]; then
        # MOE_COPILOT_EFFORT_UNSUPPORTED: the seat removed the argv the model rejected, so the streak and the outage stay as they were. A fast exit still did no work, which the landing reads.
        if [ "$CLI_ELAPSED_SEC" -ge 0 ] && [ "$CLI_ELAPSED_SEC" -lt "$LAUNCH_FAIL_SEC" ]; then CURRENT_LAUNCH_FAILED=true; fi
        if [ "$RESUME_ATTEMPTS" -gt 0 ]; then RESUME_ATTEMPTS=$((RESUME_ATTEMPTS - 1)); fi
        LAUNCH_FAIL_BACKOFF_SEC=0
    elif { [ "$CLI_EXIT_FOR_LAUNCH" != "0" ] || [ "$ACCOUNT_LIMIT_HIT" = true ]; } && [ "$CLI_ELAPSED_SEC" -ge 0 ] && [ "$CLI_ELAPSED_SEC" -lt "$LAUNCH_FAIL_SEC" ]; then
        CURRENT_LAUNCH_FAILED=true
        LAUNCH_FAIL_STREAK=$((LAUNCH_FAIL_STREAK + 1))
        # Not a mid-task death: give the resume attempt back.
        if [ "$RESUME_ATTEMPTS" -gt 0 ]; then RESUME_ATTEMPTS=$((RESUME_ATTEMPTS - 1)); fi
        LAUNCH_BACKOFF_POW=$((LAUNCH_FAIL_STREAK - 1))
        if [ "$LAUNCH_BACKOFF_POW" -gt 10 ]; then LAUNCH_BACKOFF_POW=10; fi
        LAUNCH_FAIL_BACKOFF_SEC=$(( LAUNCH_BACKOFF_BASE_SEC * (1 << LAUNCH_BACKOFF_POW) ))
        if [ "$LAUNCH_FAIL_BACKOFF_SEC" -gt "$LAUNCH_BACKOFF_MAX_SEC" ]; then LAUNCH_FAIL_BACKOFF_SEC="$LAUNCH_BACKOFF_MAX_SEC"; fi
        LAUNCH_FAILURE_ACTION="Not counted against the resume budget; next relaunch in ${LAUNCH_FAIL_BACKOFF_SEC}s."
        if [ "$ROLE" = excellence ]; then LAUNCH_FAILURE_ACTION="Not retrying."; fi
        echo -e "${YELLOW}[launch-failure]${NC} CLI exited $CLI_EXIT_FOR_LAUNCH after ${CLI_ELAPSED_SEC}s, before doing any work (streak $LAUNCH_FAIL_STREAK): provider usage limit, credential, a crash at launch, or an argv the installed CLI version rejects (exit 2 from codex; run the printed Command by hand). $LAUNCH_FAILURE_ACTION"
        if [ "$LAUNCH_FAIL_STREAK" -eq 3 ]; then
            LAUNCH_FAIL_HEAD="@governors $WORKER_ID: CLI exits within ${LAUNCH_FAIL_SEC}s of launch (exit $CLI_EXIT_FOR_LAUNCH, $LAUNCH_FAIL_STREAK in a row) - provider usage limit, credential problem, or an argv the installed CLI rejects (exit 2: a CLI auto-update dropped a flag the wrapper passes), not a task problem."
            # VM seats cannot run a taskless recovery probe. Keep their task
            # and use the same bounded backoff plus one escalation below. So
            # does a seat claude stopped at the usage limit: the limit resets on
            # its own, and the seat resumes its task then instead of releasing it.
            if [ "$AUTO_CLAIM" = true ] && [ "$ROLE" != "governor" ] && [ "$VM_ROUTE" != true ] && [ "$ACCOUNT_LIMIT_HIT" != true ]; then
                # Launch outage mode (declared above the loop). The release and
                # its @governors line wait for this iteration's post-flight
                # (launch_outage_postflight), so the landing and finalize see the
                # task as it was.
                if [ "$LAUNCH_OUTAGE" != true ]; then
                    LAUNCH_OUTAGE=true
                    LAUNCH_OUTAGE_ANNOUNCE=true
                    LAUNCH_OUTAGE_RELEASE_TRIED=""
                    LAUNCH_OUTAGE_HELD_TASK_ID="${PREFLIGHT_TASK_ID:-$PREFLIGHT_HELD_TASK_ID}"
                    echo -e "${YELLOW}[launch-outage]${NC} $LAUNCH_FAIL_STREAK launch failures in a row: entering launch outage mode. After this post-flight the held task is released for another seat, and this seat claims no new task until a launch probe succeeds."
                fi
            elif [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
                LAUNCH_FAIL_MSG="$LAUNCH_FAIL_HEAD Wrapper is backing off up to ${LAUNCH_BACKOFF_MAX_SEC}s between relaunches and keeps its task; no release needed."
                LAUNCH_FAIL_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$LAUNCH_FAIL_MSG" 2>/dev/null || true)
                moe_rpc chat_send "$LAUNCH_FAIL_ARGS" > /dev/null 2>&1 || true
            fi
        fi
    else
        if { [ "$LAUNCH_FAIL_STREAK" -ge 3 ] || [ "$LAUNCH_OUTAGE" = true ]; } && [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
            LAUNCH_OK_MSG="$WORKER_ID: CLI launches again (ran ${CLI_ELAPSED_SEC}s, exit $CLI_EXIT_FOR_LAUNCH) after $LAUNCH_FAIL_STREAK launch failures."
            if [ "$LAUNCH_OUTAGE" = true ]; then
                LAUNCH_OK_MSG="$LAUNCH_OK_MSG Launch outage over: claiming resumes."
            fi
            LAUNCH_OK_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$LAUNCH_OK_MSG" 2>/dev/null || true)
            moe_rpc chat_send "$LAUNCH_OK_ARGS" > /dev/null 2>&1 || true
        fi
        if [ "$LAUNCH_OUTAGE" = true ]; then
            echo -e "${GREEN}[launch-outage]${NC} The CLI launches again (ran ${CLI_ELAPSED_SEC}s, exit $CLI_EXIT_FOR_LAUNCH): launch outage over, claiming resumes."
        fi
        LAUNCH_FAIL_STREAK=0
        LAUNCH_FAIL_BACKOFF_SEC=0
        LAUNCH_OUTAGE=false
        LAUNCH_OUTAGE_HELD_TASK_ID=""
        LAUNCH_OUTAGE_RELEASE_TRIED=""
        LAUNCH_OUTAGE_ANNOUNCE=false
    fi

    # -------- Post-flight: shutdown rituals after CLI exits --------
    # Dirty snapshot FIRST: after the CLI exits and before any daemon RPC, so
    # the blobs the attribution compares are exactly what the session left.
    POSTFLIGHT_SNAPSHOT=""
    if [ "$AUTO_CLAIM" = true ] && [ -n "$PREFLIGHT_TASK_ID" ] && [ "$CS_AUTO_COMMIT" = "true" ] && [ -n "$MOE_TOP" ]; then
        POSTFLIGHT_SNAPSHOT="$(create_secure_temp)/S-post-$$.tsv"
        git_dirty_snapshot "$POSTFLIGHT_SNAPSHOT" || POSTFLIGHT_SNAPSHOT=""
    fi
    # A restart inside the session the sidecar did not catch in time: reattach
    # before the landing reads the attempt, or its evidence would fail closed.
    if [ "$AUTO_CLAIM" = true ] && [ -n "$PREFLIGHT_TASK_ID" ]; then reattach_own_attempts || true; fi
    # The session-ended chat line (post_flight) runs AFTER the landing now so
    # it can carry commit=<sha> kind=<k> paths=<n> -- see the end of the block.
    POSTFLIGHT_BREAK=false

    if [ "$AUTO_CLAIM" = true ] && [ -n "$PREFLIGHT_TASK_ID" ]; then
        # Check task's final status and reopenCount (agent may have completed,
        # paused, or bailed; reopenCount drives commit-message wording below).
        # Resolve the status by EXACT task id. This used to be an unscoped
        # `list_tasks '{}'` filtered client-side, which the daemon caps at
        # DEFAULT_TASK_LIST_LIMIT (100) -- so once the project outgrew one page
        # the completed task simply wasn't in the rows, FINAL_STATUS stayed
        # empty, the REVIEW guard below was false, and the ENTIRE auto-commit
        # block (including every diagnostic in it) was skipped with no output.
        # get_context keys on the task id and cannot be paginated away.
        # Do NOT "fix" this by raising the limit: MAX_TASK_LIST_LIMIT is 500,
        # which only moves the same silent cliff further out.
        POSTFLIGHT_CTX_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'taskId':sys.argv[1]}))" "$PREFLIGHT_TASK_ID" 2>/dev/null || true)
        POSTFLIGHT_CTX=$(moe_rpc_unserved get_context "$POSTFLIGHT_CTX_ARGS" 2>/dev/null || echo "")
        FINAL_STATUS=""
        FINAL_REOPEN_COUNT="0"
        IS_EPIC_FINAL="true"
        TASK_EPIC_ID=""
        STATUS_LOOKUP_ERROR=""
        PARSED_POSTFLIGHT=""
        if [ -n "$POSTFLIGHT_CTX" ]; then
            # Daemons before the explicit-taskId NOT_FOUND fix fell back to the
            # CALLER's currentTaskId when the requested id resolved to nothing
            # (deleted/archived/wrong project), and moe-proxy injects
            # MOE_WORKER_ID on every call -- so a stale id came back as some
            # OTHER task's status. Committing on that would be worse than not
            # committing at all, hence the id equality check, kept for
            # launcher/daemon version skew; current daemons refuse instead.
            # The task projection carries no epicId/order, but get_context
            # returns the resolved epic alongside it.
            PARSED_POSTFLIGHT=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    t = d.get('task') or {}
    e = d.get('epic') or {}
    if not t.get('id'):
        sys.stdout.write('NOTASK\x1f\x1f\x1f\x1f')
    elif t.get('id') != sys.argv[1]:
        sys.stdout.write('MISMATCH\x1f' + str(t.get('id')) + '\x1f\x1f\x1f')
    else:
        # \x1f-separated so we don't collide with whitespace in fields
        # (NOT NUL: command substitution strips NUL bytes).
        # isEpicFinal: newer daemons compute epic-final board-side and serve
        # it in get_context (task-level, else top-level). Serialize only an
        # exact JSON boolean; anything else stays '' = absent (old daemon).
        ief = t.get('isEpicFinal')
        if ief is None:
            ief = d.get('isEpicFinal')
        ief_s = 'true' if ief is True else ('false' if ief is False else '')
        sys.stdout.write(
            'OK\x1f'
            + (t.get('status') or '') + '\x1f'
            + str(t.get('reopenCount') or 0) + '\x1f'
            + (e.get('id') or '') + '\x1f'
            + ief_s + '\x1f'
        )
except Exception:
    pass
" "$PREFLIGHT_TASK_ID" <<< "$POSTFLIGHT_CTX" 2>/dev/null || echo "")
        fi
        LOOKUP_OUTCOME=""
        LOOKUP_DETAIL=""
        DAEMON_IS_EPIC_FINAL=""
        if [ -n "$PARSED_POSTFLIGHT" ]; then
            { IFS= read -r -d $'\x1f' LOOKUP_OUTCOME
              IFS= read -r -d $'\x1f' LOOKUP_DETAIL
              IFS= read -r -d $'\x1f' FINAL_REOPEN_COUNT
              IFS= read -r -d $'\x1f' TASK_EPIC_ID
              IFS= read -r -d $'\x1f' DAEMON_IS_EPIC_FINAL
            } <<< "$PARSED_POSTFLIGHT" 2>/dev/null || true
        fi
        case "${LOOKUP_OUTCOME:-}" in
            OK)
                FINAL_STATUS="${LOOKUP_DETAIL:-}"
                FINAL_REOPEN_COUNT="${FINAL_REOPEN_COUNT:-0}"
                TASK_EPIC_ID="${TASK_EPIC_ID:-}"
                rearm_resume_on_progress "$POSTFLIGHT_CTX"
                ;;
            MISMATCH)
                STATUS_LOOKUP_ERROR="get_context resolved a different task (${LOOKUP_DETAIL:-?}) -- the requested id no longer exists"
                DAEMON_IS_EPIC_FINAL=""
                ;;
            *)
                # The RPC failed, returned nothing, or carried no task. That is
                # NOT the same as "the task isn't in REVIEW" -- see below.
                STATUS_LOOKUP_ERROR="get_context returned no task"
                DAEMON_IS_EPIC_FINAL=""
                ;;
        esac
        FINAL_REOPEN_COUNT="${FINAL_REOPEN_COUNT:-0}"
        # Epic-final = highest 'order' among this epic's tasks (ties count).
        # Drives the qualityGate scope: the epic's integration-and-hardening
        # task owns the full gate; mid-epic tasks stay lean. Newer daemons
        # compute the same rule board-side and serve it as get_context
        # isEpicFinal -- prefer that value (and skip the sibling RPC); the
        # list_tasks+python fallback below stays for old daemons that don't
        # serve the field. Missing epicId or unparsable orders default to
        # final (gate on the safe side). The fallback asks epic-SCOPED: one
        # epic's siblings is a legitimately bounded collection, unlike the
        # whole project, so a limit is safe here -- and the page is
        # guaranteed to contain this task, so it also supplies MY_ORDER.
        if [ "$DAEMON_IS_EPIC_FINAL" = "true" ] || [ "$DAEMON_IS_EPIC_FINAL" = "false" ]; then
            IS_EPIC_FINAL="$DAEMON_IS_EPIC_FINAL"
        elif [ -z "$STATUS_LOOKUP_ERROR" ] && [ -n "$TASK_EPIC_ID" ]; then
            SIBLING_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'epicId':sys.argv[1],'limit':500}))" "$TASK_EPIC_ID" 2>/dev/null || true)
            SIBLING_STATE=$(moe_rpc list_tasks "$SIBLING_ARGS" 2>/dev/null || echo "")
            if [ -n "$SIBLING_STATE" ]; then
                IS_EPIC_FINAL=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    tasks = d.get('tasks', [])
    my_order = 0.0
    for s in tasks:
        if s.get('id') == sys.argv[1]:
            my_order = float(s.get('order') or 0)
            break
    sibling_max = max(
        (float(s.get('order') or 0) for s in tasks),
        default=my_order,
    )
    print('true' if my_order >= sibling_max else 'false')
except Exception:
    print('true')
" "$PREFLIGHT_TASK_ID" <<< "$SIBLING_STATE" 2>/dev/null || echo "true")
            fi
        fi
        IS_EPIC_FINAL="${IS_EPIC_FINAL:-true}"
        # A lookup that FAILED and a task that genuinely isn't in REVIEW are two
        # different things, and collapsing them into one silent no-op is what
        # made this defect invisible. A real non-REVIEW status stays quiet (the
        # agent simply didn't finish); an unresolved status is loud on stdout
        # AND in chat. Best-effort throughout: it must never abort the loop.
        if [ -n "$STATUS_LOOKUP_ERROR" ]; then
            echo -e "${YELLOW}[WARN]${NC} post-flight status lookup failed for task $PREFLIGHT_TASK_ID: $STATUS_LOOKUP_ERROR. Cannot tell whether it reached REVIEW, so auto-commit+push is being skipped -- check the working tree and commit manually."
            if [ -n "${GENERAL_CHANNEL_ID:-}" ]; then
                STATUS_CHAT_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" \
                    "$GENERAL_CHANNEL_ID" "$WORKER_ID" \
                    "PUSH-BLOCKED: post-flight status lookup failed for task $PREFLIGHT_TASK_ID ($STATUS_LOOKUP_ERROR); auto-commit skipped and the work may be sitting uncommitted" 2>/dev/null || true)
                moe_rpc chat_send "$STATUS_CHAT_ARGS" > /dev/null 2>&1 || true
            fi
        fi

        # -------- Landing: every exit path lands (land-on-every-exit) --------
        # Mode selection replaces the old `worker && REVIEW` guard. That guard
        # let every non-REVIEW exit (BLOCKED, WORKING after a CLI death, a
        # PLANNING flip, the DONE race with QA), every architect/qa session and
        # every Ctrl+C leave the session's edits dirty in the shared tree, where
        # the next session found them as foreign debris (measured: the moe-next
        # stranded sources). Now:
        #   autoCommit=false    -> none (logged, no longer silent; the master
        #                          switch also disables the UNKNOWN checkpoint)
        #   statusLookupError   -> checkpoint status=UNKNOWN (the task id is
        #                          certain; only its status is not)
        #   worker + REVIEW|DONE -> completion (DONE = QA raced ahead)
        #   worker|architect|qa + checkpointCommits -> checkpoint
        # Commits use whatever git identity the user has configured -- no
        # Claude/Codex attribution. Everything is best-effort: a failure logs
        # and parks the bytes on a rescue ref, it never aborts the loop.
        LANDING_MODE="none"
        LANDING_STATUS=""
        WT_CONTROL_SEAT=false
        # Worktree mode (design §3) never reaches the shared landing below.
        if [ "${MOE_WT_MODE:-}" = worktree ]; then
            worktree_postflight
        elif { [ "$ROLE" = architect ] || [ "$ROLE" = qa ]; } && control_worktree_mode; then
            WT_CONTROL_SEAT=true
            control_seat_postflight
        elif [ "$CS_AUTO_COMMIT" != "true" ]; then
            echo -e "${BLUE}[info]${NC} settings.autoCommit=false -- no git activity for task $PREFLIGHT_TASK_ID (no completion, checkpoint or rescue); baseline deleted."
            baseline_delete "$PREFLIGHT_TASK_ID"
        elif [ -n "$STATUS_LOOKUP_ERROR" ]; then
            LANDING_MODE="checkpoint"
            LANDING_STATUS="UNKNOWN"
        elif [ "$ROLE" = "worker" ] && { [ "$FINAL_STATUS" = "REVIEW" ] || [ "$FINAL_STATUS" = "DONE" ]; }; then
            LANDING_MODE="completion"
            LANDING_STATUS="$FINAL_STATUS"
        elif { [ "$ROLE" = "worker" ] || [ "$ROLE" = "architect" ] || [ "$ROLE" = "qa" ]; } \
            && [ "$CS_CHECKPOINT_COMMITS" = "true" ] && [ "${MOE_DISABLE_CHECKPOINT:-0}" != "1" ]; then
            LANDING_MODE="checkpoint"
            LANDING_STATUS="${FINAL_STATUS:-UNKNOWN}"
        else
            echo -e "${BLUE}[info]${NC} no landing for task $PREFLIGHT_TASK_ID (role=$ROLE status=${FINAL_STATUS:-?} checkpointCommits=$CS_CHECKPOINT_COMMITS MOE_DISABLE_CHECKPOINT=${MOE_DISABLE_CHECKPOINT:-0})."
            # A DELIBERATE no-landing exit (checkpointCommits=false / a role
            # with no landing) must not arm the recovery checkpoint: mark the
            # baseline landed so the next pre-flight does not land this
            # session's edits as a wip(...) recovered commit the operator
            # turned off. Same as the ps1 twin's Set-MoeBaselineLanded.
            # The bytes it leaves dirty on purpose are still this task's: they
            # travel as C rows so its next session does not read them as
            # foreign (MOE_ATTR_ASSERTED_FOREIGN).
            if [ -n "$MOE_TOP" ] || git_top; then
                MARK_OWN=""
                MARK_SNAP="${POSTFLIGHT_SNAPSHOT:-}"
                if [ -z "$MARK_SNAP" ] || [ ! -f "$MARK_SNAP" ]; then
                    MARK_SNAP="$(create_secure_temp)/S-mark-$$.tsv"
                    git_dirty_snapshot "$MARK_SNAP" || MARK_SNAP=""
                fi
                if [ -n "$MARK_SNAP" ]; then
                    LAND_EVIDENCE_FILE="${MOE_PREFLIGHT_EVIDENCE:-}"
                    if resolve_attribution carry "$PREFLIGHT_TASK_ID" "$MARK_SNAP" "" "" "${MOE_TOOL_WRITES_FILE:-}" "" "$(create_secure_temp)/carry-$$" ""; then
                        MARK_OWN="$(create_secure_temp)/carry-$$/own"
                    fi
                fi
                baseline_mark_landed "$PREFLIGHT_TASK_ID" "$MARK_OWN"
            fi
        fi
        if [ "$LANDING_MODE" != "none" ]; then
            if [ -z "$MOE_TOP" ] && ! git_top; then
                echo -e "${YELLOW}[info]${NC} $PROJECT is not a git repo -- skipping auto-commit+push."
            else
                echo -e "${BLUE}Post-flight: auto-commit+push (settings.autoCommit=true, mode=$LANDING_MODE, status=$LANDING_STATUS)...${NC}"
                GATE_FAILED=false
                GATE_EVIDENCE_UNAVAILABLE=false; GATE_EVIDENCE_DETAIL=""
                GATE_RC=0
                GATE_OUT=""
                QUALITY_GATE=""
                QUALITY_GATE_SCOPE="epicFinal"
                if [ "$LANDING_MODE" = "completion" ]; then
                    # Quality gate: settings.qualityGate is an optional shell
                    # command (lint/typecheck/tests) that must pass before the
                    # post-flight may commit+push a completion. The task already
                    # flipped to REVIEW, so a failing gate can't un-transition
                    # it -- it blocks the ship instead: the session's edits go
                    # to a rescue ref (never a branch commit, never pushed), a
                    # loud announce (chat + task comment with the output tail so
                    # QA rejects with evidence), and the worker loop hard-stops
                    # so the failed tree is handled by a human, not absorbed by
                    # the next task. Opt out per-run via MOE_DISABLE_QUALITY_GATE=1.
                    if [ "${MOE_DISABLE_QUALITY_GATE:-0}" != "1" ]; then
                        QUALITY_GATE=$($PYTHON_CMD -c "
import json, os, sys
p = os.path.join(sys.argv[1], 'project.json')
try:
    d = json.load(open(p))
    v = (d.get('settings') or {}).get('qualityGate')
    print(v.strip() if isinstance(v, str) else '')
except Exception:
    print('')
" "$MOE_DIR" 2>/dev/null || echo "")
                        QUALITY_GATE_SCOPE=$($PYTHON_CMD -c "
import json, os, sys
p = os.path.join(sys.argv[1], 'project.json')
try:
    d = json.load(open(p))
    v = (d.get('settings') or {}).get('qualityGateScope')
    print(v if v in ('epicFinal', 'everyTask') else 'epicFinal')
except Exception:
    print('epicFinal')
" "$MOE_DIR" 2>/dev/null || echo "epicFinal")
                    fi
                    # The full gate is deliberately NOT per-task: verification is
                    # concentrated on the epic's final integration-and-hardening
                    # task (same doctrine as the skills). Mid-epic tasks already
                    # carry their narrow plan-named verification via complete_task.
                    if [ -n "$QUALITY_GATE" ] && [ "$QUALITY_GATE_SCOPE" = "epicFinal" ] && [ "$IS_EPIC_FINAL" != "true" ]; then
                        echo -e "${BLUE}[info]${NC} qualityGate deferred: task $PREFLIGHT_TASK_ID is mid-epic (scope=epicFinal; the epic-final task runs the full gate)."
                        QUALITY_GATE=""
                    fi

                fi
                LAND_KIND="$LANDING_MODE"
                LAND_TASK_ID="$PREFLIGHT_TASK_ID"
                LAND_TITLE="$PREFLIGHT_TASK_TITLE"
                LAND_STATUS="$LANDING_STATUS"
                LAND_REOPEN="${FINAL_REOPEN_COUNT:-0}"
                LAND_CLI_EXIT="${CLI_EXIT_CODE:-0}"
                LAND_RECOVERED=false
                LAND_GATE_FAILED="$GATE_FAILED"
                LAND_POLICY_OVERRIDE=""
                LAND_SNAPSHOT_FILE="$POSTFLIGHT_SNAPSHOT"
                LAND_TOOL_FILE="$MOE_TOOL_WRITES_FILE"
                LAND_SCOPE_FILE=""
                if run_landing "$CURRENT_LAUNCH_FAILED"; then LAND_RC=0; else LAND_RC=$?; fi
                if [ "$GATE_FAILED" = true ]; then
                    if [ -n "${GATE_LOG:-}" ] && [ -f "$GATE_LOG" ]; then
                        GATE_OUT=$(PYTHONIOENCODING=utf-8 $PYTHON_CMD -c 'import sys;f=open(sys.argv[1],"rb");f.seek(0,2);f.seek(max(0,f.tell()-16384));print(f.read().decode("utf-8","ignore"))' "$GATE_LOG")
                    fi
                    announce_gate_failure "$PREFLIGHT_TASK_ID" "$QUALITY_GATE" "$GATE_RC" "$GATE_OUT"
                    echo -e "${YELLOW}[WARN]${NC} task $PREFLIGHT_TASK_ID parked on ${LAND_RESCUE_REF:-no rescue ref (nothing to rescue)} -- stopping the worker loop."
                    POSTFLIGHT_BREAK=true
                elif [ "$LAND_RC" -eq 3 ]; then
                    # Could not peel off main/master/detached: the bytes are on
                    # the rescue ref; hard-stop in BOTH modes (and both
                    # wrappers) so nothing later can sweep the tree.
                    # No PUSH FAILED chat here (nothing was committed): the
                    # MOE_RESCUE_REF chat line + the daemon's #governors alert
                    # from record_commit{outcome:failed} carry the signal —
                    # identical to the ps1 twin.
                    echo -e "${YELLOW}[WARN]${NC} task $PREFLIGHT_TASK_ID could not be landed on a safe branch; its edits are parked on ${LAND_RESCUE_REF:-no rescue ref (nothing to rescue)} -- stopping the worker loop."
                    POSTFLIGHT_BREAK=true
                elif [ "${GATE_EVIDENCE_UNAVAILABLE:-false}" = true ]; then
                    # No gate ran, so no gate failed: this seat no longer holds a
                    # current attempt (a QA claim superseded it, or none was
                    # pinned). The frozen bytes stay parked for the task's next
                    # session; finalize below decides whether the loop goes on.
                    echo -e "${YELLOW}[WARN]${NC} qualityGate not run: candidate evidence unavailable for task $PREFLIGHT_TASK_ID ($GATE_EVIDENCE_DETAIL); the completion is parked on ${LAND_RESCUE_REF:-no rescue ref (nothing to rescue)}."
                fi
            fi
        fi
        cleanup_gate_workspace || true
        if ! finalize_postflight; then POSTFLIGHT_BREAK=true; fi
        # Whatever happened above, this session's bytes have been handled
        # (committed, parked on a rescue ref, refused, nothing to land, or a
        # deliberate policy skip): the teardown rescue in the EXIT trap must
        # not run a second pass. Same as the ps1 twin's unconditional
        # $moeLandingDone after its landing selection.
        MOE_LANDING_DONE=true
        # ...and this session no longer holds the task's bytes, so drop the
        # claim beside the baseline prune. On a rescue/refusal the baseline is
        # deliberately KEPT for the next pre-flight to recover -- which only
        # works if the marker is gone. Same as the ps1 twin.
        live_marker_remove "$PREFLIGHT_TASK_ID"
        # WT-14: the approved task's worktree goes now, or waits for the orphan
        # sweep. A control seat only, so shared mode runs nothing new; it never
        # changes the landing outcome, the loop decision or the exit code.
        if [ "$WT_CONTROL_SEAT" = true ] && [ "$ROLE" = qa ] && [ "$FINAL_STATUS" = DONE ]; then
            qa_done_worktree_removal "$PREFLIGHT_TASK_ID" || true
        fi
    elif [ "$AUTO_CLAIM" = true ] && [ "$MOE_SKIP_LAUNCH" = false ] && [ -n "$PYTHON_CMD" ]; then
        # -------- Adoption boundary (the alarm, not the fix) --------
        # This session launched WITHOUT a task baseline. It may still retain
        # a BLOCKED hold seen at preflight; that is NOT a newly adopted task.
        # Neither binding nor shared dirt proves this session edited anything.
        # Keep the loud attribution refusal, but report only observed facts.
        # Never fabricate a baseline or invite a human to discard peer work.
        # get_context with only a
        # workerId resolves the caller's held task and has no side effects;
        # claim_next_task would CLAIM one, so it must never be used here.
        ADOPT_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'workerId':sys.argv[1]}))" "$WORKER_ID" 2>/dev/null || echo "")
        ADOPT_RESULT=""
        if [ -n "$ADOPT_ARGS" ]; then
            ADOPT_RESULT=$(moe_rpc_unserved get_context "$ADOPT_ARGS" 2>/dev/null || echo "")
        fi
        ADOPTED_TASK_ID=""
        if [ -n "$ADOPT_RESULT" ]; then
            ADOPTED_TASK_ID=$($PYTHON_CMD -c "
import json, sys
try:
    d = json.loads(sys.stdin.read())
    print(((d.get('task') or {}).get('id')) or '')
except Exception:
    print('')
" <<< "$ADOPT_RESULT" 2>/dev/null || echo "")
        fi
        if [ -n "$ADOPTED_TASK_ID" ]; then
            ADOPTED_BINDING=unverified
            if [ "$ADOPTED_TASK_ID" = "${PREFLIGHT_HELD_TASK_ID:-}" ]; then
                ADOPTED_BINDING=retained
            fi
            ADOPTED_DIRTY=0
            if [ -z "${MOE_TOP:-}" ]; then git_top || true; fi
            if [ -n "${MOE_TOP:-}" ]; then
                ADOPTED_DIRTY=$(git -C "$MOE_TOP" status --porcelain=v1 -z --untracked-files=all --no-renames 2>/dev/null \
                    | tr '\0' '\n' | grep -c . || true)
            fi
            if [ "${ADOPTED_DIRTY:-0}" -eq 0 ] 2>/dev/null; then
                echo "[adoption] Task $ADOPTED_TASK_ID binding=$ADOPTED_BINDING has no session baseline, but the tree is clean - nothing to land."
            else
                # No baseline means no safe attribution, and the task rails
                # forbid inventing one or staging the tree. Say what that costs.
                echo "MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=$ADOPTED_TASK_ID worker=$WORKER_ID binding=$ADOPTED_BINDING dirty=$ADOPTED_DIRTY - no session baseline exists; refusing to guess attribution or land. Shared dirty paths do not establish this session's ownership. Preserve them and identify their owners before any delivery action."
                # A retained hold is the seat's own BLOCKED task, seen at
                # pre-flight: a notification-only relaunch onto it edits nothing
                # and finds only foreign shared dirt, so paging #governors on
                # every relaunch says nothing new (7 pages in one hour on
                # 2026-09-30, all binding=retained, all the same paths). The
                # local line above still names it; only an UNVERIFIED binding
                # -- a task this seat did not hold at pre-flight -- pages.
                if [ -n "$GENERAL_CHANNEL_ID" ] && [ "$ADOPTED_BINDING" != retained ]; then
                    ADOPT_MSG="@governors ${WORKER_ID}: MOE_COMMIT_REFUSED_ADOPTED_NO_BASELINE task=$ADOPTED_TASK_ID binding=$ADOPTED_BINDING - no session baseline; refusing to land $ADOPTED_DIRTY unattributed shared dirty path(s). Shared dirty paths do not establish this session's ownership. Preserve them and identify their owners."
                    ADOPT_CHAT_ARGS=$($PYTHON_CMD -c "import json,sys; print(json.dumps({'channel':sys.argv[1],'workerId':sys.argv[2],'content':sys.argv[3]}))" "$GENERAL_CHANNEL_ID" "$WORKER_ID" "$ADOPT_MSG" 2>/dev/null || true)
                    moe_rpc chat_send "$ADOPT_CHAT_ARGS" > /dev/null 2>&1 || true
                fi
            fi
        fi
        # -------- End adoption boundary --------
    fi
    # Session-ended chat line (carries commit=<sha|none> kind=<k> paths=<n>).
    # Best-effort -- any RPC failure does not block loop continuation.
    post_flight || true
    if [ "$POSTFLIGHT_BREAK" = true ]; then
        break
    fi
    # Launch outage: the release and the outage line, now that this iteration's
    # post-flight is done (a stopping seat above deregisters on exit instead).
    if [ "$LAUNCH_OUTAGE" = true ]; then launch_outage_postflight || true; fi
    # -------- End post-flight --------

    # A launch failure never started a session, so even a single-shot seat
    # (codex/gemini/grok TUI) relaunches after the backoff it just announced,
    # unless the caller asked for one run with --no-loop. A taskless session (a
    # launch probe, or a notification-only session) never started one either:
    # once it ends, the seat goes on to claim the session it is for. An account
    # relaunch moves it onto the next account at once, even under --no-loop.
    # So does a MOE_COPILOT_EFFORT_UNSUPPORTED relaunch, without --reasoning-effort.
    if [ "$LOOP_ENABLED" = false ] && { [ "$NO_LOOP" = true ] || { [ "$CURRENT_LAUNCH_FAILED" != true ] && [ "$TASKLESS_LAUNCH" != true ]; }; } && [ "$ACCOUNT_RELAUNCH" != true ] && [ "$COPILOT_EFFORT_RELAUNCH" != true ]; then
        break
    fi
done

# A one-shot run that ends teamless says so in its exit code instead of
# looking like an idle seat; a looping seat keeps re-joining each pre-flight.
if [ "$LOOP_ENABLED" = false ] && [ "${MOE_SKIP_LAUNCH:-}" = true ] && seat_is_teamless; then
    echo "MOE_SEAT_UNREGISTERED worker=$WORKER_ID team=$TEAM - this one-shot run ends without a team (moe.join_team: $TEAM_JOIN_LAST_ERROR); exit 1."
    exit 1
fi
exit
}
