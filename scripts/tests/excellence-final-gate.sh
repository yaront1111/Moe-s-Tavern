#!/usr/bin/env bash
# excellence-final-gate.sh <seat temp folder>: XA-12's verification gate, its checkRefs[0]. Run it in WSL from a checkout on a
# Windows drive, by a caller that holds the jetbrains-gradle lease. It must end within 20 minutes.
# HEAD plus this task's own files go into memory, mounted on a fresh folder under the given temp: on the drive itself, healthy
# tests miss their time limits while other seats load it. npm and the suites run there, on Linux Node 24 and without the seat's
# variables. Windows cannot see that mount. So the four launcher files that run on both systems get a copy of the snapshot on
# the drive, and the JetBrains tests and parity-check.ps1 run in the checkout. The full wrapper postflights and the Windows rows
# of agent-git-guard and protected-agent-command stay nightly. Stopping this script does not stop the programs on the Windows
# side: let them end before the next run.
set -uo pipefail; umask 022
die() { echo "GATE FAIL: $*" >&2; exit 2; }

if [ "${2:-}" != inner ]; then # Mounting takes root in a namespace of its own. A second namespace makes it the caller again.
  S=$(wslpath -u "${1:?usage: excellence-final-gate.sh <seat temp folder>}") && S=$(mktemp -d "$S/excellence-gate.XXXXXX") && mkdir "$S"/{repo,win,temp,logs} || exit 2
  trap : INT TERM # The inner half ends itself.
  unshare --user --map-root-user --mount bash -c 'mount -t tmpfs tmpfs "$1/repo" &&
    exec unshare --user --map-user="$2" --map-group="$3" bash "$0" "$1" inner' "$0" "$S" "$(id -u)" "$(id -g)" && { rm -rf -- "$S"; exit 0; }
  code=$?; echo "GATE: the logs are in $S/logs" >&2; exit "$code"
fi
ROOT=$(cd "$(dirname "$0")/../.." && pwd) || exit 2
OWN=(.github/workflows/ci.yml docs/{PLUGIN_SPEC,UI_SPEC,roles/excellence}.md packages/moe-daemon/src/generated/initFiles.ts
  scripts/tests/excellence-{e2e.test.mjs,final-gate.sh})
BOTH=(scripts/tests/{excellence-e2e,excellence-seat,moe-tool,moe-tool-shell}.test.mjs) # on Linux and on Windows
ROWS=('an Excellence seat finds the shared command, files a BACKLOG task and claims nothing'
  'an architect seat runs the shared command with moe-tool'
  'a governor seat gets the saved result without a second run')
GIT=$(command -v git.exe) && PWSH=$(command -v pwsh.exe) || die 'needs Windows Git and PowerShell 7 on PATH'
NODE=$(ls -d "$HOME"/.nvm/versions/node/v24.*/bin | sort -V | tail -n 1) && [ -n "$NODE" ] || die 'needs Node 24 in ~/.nvm'
INTEROP=(env WSL_INTEROP="${WSL_INTEROP:-}" WSL_DISTRO_NAME="${WSL_DISTRO_NAME:-}" /init)
for name in $(compgen -e); do [ "$name" = HOME ] || unset "$name"; done
export PATH="$NODE:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 NO_COLOR=1

export GIT_CEILING_DIRECTORIES="$1" TMPDIR; TMPDIR=$(mktemp -d) || exit 2 # A Windows drive holds no sockets or FIFOs.
R=$1/repo W=$1/win T=$1/temp L=$1/logs D=$1/repo/packages/moe-daemon P=$1/repo/packages/moe-proxy BAD=0
declare -A PID=()
trap 'trap "" INT TERM; rm -rf -- "$TMPDIR" "$R"/* "$W" "$T"' EXIT # timeout signals this script twice. The outer half deletes the rest.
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
windows() { # <PowerShell text>: with a temp folder of the gate's own, and without the seat's variables, which the interop hands on
  "${INTEROP[@]}" "$PWSH" pwsh -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item Env:MOE_*, Env:CLAUDE*, Env:GIT_*
    \$env:TEMP = \$env:TMP = \$env:TMPDIR = '$(wslpath -w "$T")'; \$env:GIT_CEILING_DIRECTORIES = '$(wslpath -w "$GIT_CEILING_DIRECTORIES")'
    \$ErrorActionPreference = 'Stop'; $1; exit \$LASTEXITCODE" # Without Stop a missing program exits 0.
}
install() { npm ci --no-audit --no-fund --prefer-offline; }
# Fewer workers and a longer default limit leave healthy tests room on a busy host. A test's own limit still holds.
suite() { npx vitest run --reporter=verbose --maxWorkers=8 --testTimeout=60000 "$@"; }
on_windows() { # <test files>: Node processes there wait for each other at their start, so only two files at a time
  local build='npm.cmd ci --no-audit --no-fund --prefer-offline && npm.cmd run build'
  windows "cd packages/moe-daemon && $build && cd ../moe-proxy && $build && cd ../.. && node --test --test-concurrency=2 $*"
}
launchers() { bash scripts/tests/parity-check.sh && npm run lint && cd "$ROOT" && windows "& '$(wslpath -w scripts/tests/parity-check.ps1)'"; }
jetbrains() { # the Excellence item of the Agents menu, and the Excellence tab, which the epic leaves alone
  local options='-Dorg.gradle.daemon=false -Dorg.gradle.project.kotlin.compiler.execution.strategy=in-process'
  local classes=(TerminalAgentLauncher MoeProjectInitializer ExcellencePanel MoeProjectConnection)
  windows "\$env:GRADLE_OPTS='$options'; ./gradlew.bat test --rerun$(printf -- ' --tests *.%sTest' "${classes[@]}")" &&
    cd build/test-results/test && grep -ho '<testsuite [^>]*' $(printf 'TEST-*.%sTest.xml ' "${classes[@]}")
}

cd "$ROOT" && HEAD=$("${INTEROP[@]}" "$GIT" git rev-parse HEAD | tr -d '\r') || exit 2
"${INTEROP[@]}" "$GIT" git archive "$HEAD" | tar -x -C "$R" && cp --parents "${OWN[@]}" "$R" && cp -R "$R/." "$W" && cd "$R" || die "no snapshot of $HEAD"
start ci-daemon "$D" install; start ci-proxy "$P" install
collect ci-daemon ci-proxy
start build-daemon "$D" npm run build; start build-proxy "$P" npm run build
collect build-daemon build-proxy
[ "$BAD" = 0 ] || die 'the install or the build failed'
start baseline "$D" suite src/benchmarks/baselineRun.test.ts
start daemon "$D" suite --exclude src/benchmarks/baselineRun.test.ts
start proxy "$P" suite
start linux . node --test "${BOTH[@]}" scripts/tests/{agent-git-guard,protected-agent-command,seat-registration,taskless-handoff}.test.mjs \
  scripts/tests/{prompt-cache-launcher,usage-report,usage-receipt,local-runner-bundle,ci-workflows}.test.mjs
start windows "$W" on_windows "${BOTH[@]}"
start launchers . launchers
start jetbrains "$ROOT/moe-jetbrains" jetbrains
collect baseline daemon proxy linux windows launchers jetbrains
for leg in linux windows; do for row in "${ROWS[@]}"; do
  tr -d '\r\0' < "$L/$leg.log" | grep -F -- "$row" | grep '✔' || { echo "GATE FAIL: not passed on $leg: $row"; BAD=1; }
done; done
echo "wall $SECONDS s"
[ "$BAD" = 0 ] && echo "PASS excellence-final-gate at $HEAD"
