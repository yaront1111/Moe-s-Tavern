#!/usr/bin/env bash
# toolbox-final-gate.sh <seat temp folder>: EX-24's verification gate, its checkRefs[0]. Run it in WSL from a checkout on a
# Windows drive, by a caller that holds the jetbrains-gradle lease. It must end within 20 minutes.
# HEAD plus this task's own files go into memory, mounted on a fresh folder under the given temp: on the drive itself, healthy
# tests miss their time limits while other seats load it. npm and the suites run there, on Linux Node 24 and without the seat's
# variables. Windows cannot see that mount, so the JetBrains tests and parity-check.ps1 run in the checkout. The full wrapper
# postflights stay nightly. Stopping this script does not stop Gradle on the Windows side: let that end before the next run.
set -uo pipefail; umask 022
die() { echo "GATE FAIL: $*" >&2; exit 2; }

if [ "${2:-}" != inner ]; then # Mounting takes root in a namespace of its own. A second namespace makes it the caller again.
  S=$(wslpath -u "${1:?usage: toolbox-final-gate.sh <seat temp folder>}") && S=$(mktemp -d "$S/toolbox-gate.XXXXXX") && mkdir "$S"/{repo,logs} || exit 2
  trap : INT TERM # The inner half ends itself.
  unshare --user --map-root-user --mount bash -c 'mount -t tmpfs tmpfs "$1/repo" &&
    exec unshare --user --map-user="$2" --map-group="$3" bash "$0" "$1" inner' "$0" "$S" "$(id -u)" "$(id -g)" && { rm -rf -- "$S"; exit 0; }
  code=$?; echo "GATE: the logs are in $S/logs" >&2; exit "$code"
fi
ROOT=$(cd "$(dirname "$0")/../.." && pwd) || exit 2
OWN=(docs/{ARCHITECTURE,CONFIGURATION,MCP_SERVER,SCHEMA,TOOLBOX}.md scripts/tests/toolbox-{install.mjs,final-gate.sh}
  packages/moe-daemon/src/{benchmarks/baselineRun,toolbox/approvedPatch}.test.ts packages/moe-proxy/src/toolbox.integration.test.ts)
ROWS=('never takes a clean advisory run on the same candidate for a missing check'
  'takes one docs edit from its recipe to independent approval on a worker identity, with no model'
  'reloads one tool in each of two projects from one install, and neither project reaches the other'
  'E12 a fresh matched pair: only the after worker acts on a real advisory finding, and both arms are accepted')
GIT=$(command -v git.exe) && PWSH=$(command -v pwsh.exe) || die 'needs Windows Git and PowerShell 7 on PATH'
NODE=$(ls -d "$HOME"/.nvm/versions/node/v24.*/bin | sort -V | tail -n 1) && [ -n "$NODE" ] || die 'needs Node 24 in ~/.nvm'
INTEROP=(env WSL_INTEROP="${WSL_INTEROP:-}" WSL_DISTRO_NAME="${WSL_DISTRO_NAME:-}" /init)
for name in $(compgen -e); do [ "$name" = HOME ] || unset "$name"; done
export PATH="$NODE:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 NO_COLOR=1

export GIT_CEILING_DIRECTORIES="$1" TMPDIR; TMPDIR=$(mktemp -d) || exit 2 # A Windows drive holds no sockets or FIFOs.
R=$1/repo L=$1/logs D=$1/repo/packages/moe-daemon P=$1/repo/packages/moe-proxy BAD=0
declare -A PID=()
trap 'trap "" INT TERM; rm -rf -- "$TMPDIR" "$R"/*' EXIT # timeout signals this script twice. The outer half deletes the rest.
trap 'exit 143' INT TERM # Without it a timeout skips the line above.
start() { # <leg> <folder> <command...>: in the background, with its own log
  local leg=$1 dir=$2; shift 2
  (SECONDS=0; cd "$dir" && "$@"; code=$?; echo "$leg: exit $code after $SECONDS s"; exit "$code") < /dev/null > "$L/$leg.log" 2>&1 &
  PID[$leg]=$!
}
collect() { # <leg...>: waits for every one and shows how it ended
  local leg lines
  for leg; do
    lines=12; wait "${PID[$leg]}" || { BAD=1; lines=100; }
    echo "=== $leg"; tr -d '\r\0' < "$L/$leg.log" | tail -n "$lines"
  done
}
windows() { # <PowerShell text>: drops the seat's variables, which the interop hands on. Without Stop a missing program exits 0.
  "${INTEROP[@]}" "$PWSH" pwsh -NoProfile -ExecutionPolicy Bypass -Command \
    "\$ErrorActionPreference = 'Stop'; Remove-Item Env:MOE_*, Env:CLAUDE*; $1; exit \$LASTEXITCODE"
}
install() { npm ci --no-audit --no-fund --prefer-offline; }
# Fewer workers and a longer default limit leave healthy tests room on a busy host. A test's own limit still holds.
suite() { npx vitest run --reporter=verbose --maxWorkers=8 --testTimeout=60000 "$@"; }
launchers() { bash scripts/tests/parity-check.sh && npm run lint && cd "$ROOT" && windows "& '$(wslpath -w scripts/tests/parity-check.ps1)'"; }
jetbrains() {
  local options='-Dorg.gradle.daemon=false -Dorg.gradle.project.kotlin.compiler.execution.strategy=in-process'
  windows "Set-Location '$(wslpath -w .)'; \$env:GRADLE_OPTS='$options'; ./gradlew.bat test --rerun --tests com.moe.toolwindow.ExcellencePanelTest --tests com.moe.services.MoeProjectConnectionTest" &&
    grep -ho '<testsuite [^>]*' build/test-results/test/TEST-*{ExcellencePanel,MoeProjectConnection}Test.xml
}

cd "$ROOT" && HEAD=$("${INTEROP[@]}" "$GIT" git rev-parse HEAD | tr -d '\r') || exit 2
"${INTEROP[@]}" "$GIT" git archive "$HEAD" | tar -x -C "$R" && cp --parents "${OWN[@]}" "$R" && cd "$R" || die "no snapshot of $HEAD"
start ci-daemon "$D" install; start ci-proxy "$P" install; start ci-vscode moe-vscode install
collect ci-daemon ci-proxy ci-vscode
start build-daemon "$D" npm run build; start build-proxy "$P" npm run build
collect build-daemon build-proxy
[ "$BAD" = 0 ] || die 'the install or the build failed'
start baseline "$D" suite src/benchmarks/baselineRun.test.ts
start daemon "$D" suite --exclude src/benchmarks/baselineRun.test.ts
start proxy "$P" suite
start scripts . node --test scripts/tests/{local-runner*,compiler-lint,usage-report}.test.mjs
start starters "$D" node --import tsx --test "$R"/examples/native-starters/*.test.mjs
start vscode moe-vscode node --test tests/settings-*.test.cjs
start launchers . launchers
start jetbrains "$ROOT/moe-jetbrains" jetbrains
collect baseline daemon proxy scripts starters vscode launchers jetbrains
for row in "${ROWS[@]}"; do
  tr -d '\0' < <(cat "$L"/{baseline,daemon,proxy}.log) | grep -F -- "$row" | grep '✓' || { echo "GATE FAIL: not passed: $row"; BAD=1; }
done
grep -a '^EX-24 matched pair ' "$L/baseline.log" || { echo 'GATE FAIL: no matched pair'; BAD=1; }
echo "wall $SECONDS s"
[ "$BAD" = 0 ] && echo "PASS toolbox-final-gate at $HEAD"
