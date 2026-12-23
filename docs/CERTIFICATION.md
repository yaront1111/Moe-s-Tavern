# Isolation Certification

`node scripts/local-runner/cli.mjs certify --work-dir <absolute directory>` (`scripts/local-runner/certify.mjs`) is the
only evidence that can establish an isolation support claim for a host platform. It launches real Multipass VMs, so an
operator runs it on real hardware, never CI. Mocks cannot certify: an injected run always reports `transport: 'injected'`
and `certified: false`. The architecture it exercises is in [ARCHITECTURE.md](ARCHITECTURE.md#local-runner-isolation).

## What it never claims

A report switches nothing on by itself, and every report carries `executionReady: false`. A certified report filed in
the host certification store is one input of `verified-local` readiness, which only the daemon's own evaluation decides
(the `executionProfile` row of [CONFIGURATION.md](CONFIGURATION.md)); the operator flow is **Activation** below.
Satisfied `prerequisites` and a passed `native-smoke` (provider support evidence) are never certification.

## What it checks

The checks run in this order. After the first failure the rest are `not-run`, except `teardown`, which always runs.
Each failure is one fixed code; no path, guest byte or credential reaches the report.

| Check | What a pass shows |
|---|---|
| `provision` | One owned VM provisions from the pinned Ubuntu 24.04 image with the real `guest-supervisor.py` and a fresh 32-byte credential. |
| `readiness` | The real boot reaches a clean cloud-init `done`/`done`, then readiness holds: zero mounts, the installed supervisor and MCP shim hashes, the credential and its cloud-init copies denied to the job identities, and locked, unprivileged identities. |
| `no-mounts` | The guest has no host-sharing mount. |
| `bridge-framing` | 2 MiB of frame bytes cross the guest SSH route exactly, in both directions. |
| `bridge-eof` | Host EOF on stdin reaches the supervisor with no pty: it kills the job and exits 74. |
| `guest-network` | Neither job identity can connect to the VM gateway, at certify's own loopback listener or at the default daemon port 9876. |
| `writer-containment` | The agent identity can read neither the supervisor credential nor the root-only workspace manifest, and can write neither `/opt/moe`, another job's home, the supervisor nor the installed toolchain. |
| `check-containment` | Three check runs, each in a fresh VM. The check identity has only `lo` and no route, cannot read the credential, write a protected file or raise its rlimits, and gets `EFBIG` past the file-size limit. A root change of a protected file mid-run resolves `inconclusive` (exit 80), and an edit of a tracked file verifies `changed`. |
| `controller-replacement` | A supervisor replaced as root fails readiness with `SUPERVISOR_HASH_MISMATCH`, and cleanup leaves the VM and its ledger record, rewritten to another owner, alone. |
| `cancellation` | A check run aborted after its session started resolves without `passed`, with its VM deleted and its record `deleted`. |
| `recovery` | A controller child SIGKILLed after its VM launched leaves a real orphan. Reconcile plus cleanup delete exactly that VM, and a foreign record in the same ledger survives. |
| `canary-check` | Three real checks, each in a fresh VM: the pinned Node toolchain, an offline install of `is-number@7.0.0` from a lockfile, then `npm test`. A passing test passes with the workspace intact and the expected environment identity, a failing one is `code-failure`, and an altered lockfile integrity is refused before any session. |
| `teardown` | The certify VM is deleted by its exact owned name. |

## How to run it

1. Install Multipass 1.17.0 with the driver `scripts/local-runner/certified-provider.json` names: Windows x64 `hcs`,
   Linux x64 `qemu` (the snap), macOS x64 or arm64 `qemu`. Keep the installer's default location: Moe runs only the
   pinned client (`%ProgramFiles%\Multipass\bin\multipass.exe`, `/snap/bin/multipass`, `/usr/local/bin/multipass`),
   never a `multipass` found on `PATH`, and reports `PROVIDER_NOT_FOUND` when it is missing.
   On Linux a refresh hold (`sudo snap refresh --hold multipass`) is allowed and keeps the certified 1.17.0 when a
   newer Multipass reaches the stable channel; `snap list multipass` then shows the note `held`. Any other note,
   alone or with `held` (devmode, classic, jailmode, try, disabled, broken), fails the `multipass-snap` item.
   The host also needs the in-box OpenSSH client at its pinned path: `/usr/bin/ssh` on Linux and macOS,
   `%SystemRoot%\System32\OpenSSH\ssh.exe` on Windows. Without it provisioning refuses with
   `PROVISION_TRANSPORT_UNAVAILABLE`. Certify writes each VM's transport keys under `<home>/.moe/guest-ssh` and removes
   them with that VM.
2. Run `node scripts/local-runner/cli.mjs prerequisites --cache-dir <work-dir>/images`. Certify caches the image in
   `<work-dir>/images`. The command exits 0 only when every item is satisfied, and each unmet item names its `action`.
   On Linux the strictly confined snap reads only paths under your home directory with no hidden segment, so the
   work dir must be one (no segment starting with `.`). On Windows it must be a drive-letter path, not a UNC path.
3. Run `node scripts/local-runner/cli.mjs certify --work-dir <work-dir>`. It prints the report as one JSON line and exits
   0 only when `certified` is true, else 2. A refusal prints only `{code, certified: false, executionReady: false}`:
   `CERTIFY_INPUT_INVALID` or `CERTIFY_UNSUPPORTED_HOST` before any check, `CERTIFY_REPORT_WRITE_FAILED` when the report
   file cannot be created, else `CERTIFY_UNAVAILABLE`. A usage error prints `CLI_INPUT_INVALID` with the usage line.

The exact commands, with Node 24 (the version CI tests). `<repo>` is a checkout of the commit under test.

```bash
# Linux x64, macOS x64 or arm64
mkdir -p "$HOME/moe-certify" && cd "$HOME/moe-certify"
node <repo>/scripts/local-runner/cli.mjs prerequisites --cache-dir "$HOME/moe-certify/images"
node <repo>/scripts/local-runner/cli.mjs certify --work-dir "$HOME/moe-certify"
```

```powershell
# Windows x64
New-Item -ItemType Directory -Force C:\moe-certify | Out-Null; Set-Location C:\moe-certify
node <repo>\scripts\local-runner\cli.mjs prerequisites --cache-dir C:\moe-certify\images
node <repo>\scripts\local-runner\cli.mjs certify --work-dir C:\moe-certify
```

**Resources and duration.** A run launches nine VMs: the certify VM, three for `check-containment`, one each for
`cancellation` and `recovery`, and three for `canary-check`. Two run at once, each with 2 CPUs, 4 GiB of memory and a
20 GiB disk, so the host needs room for twice that. Readiness waits up to 15 minutes for each VM. The recorded runs
below took about 17 minutes (linux x64) and about 8 minutes (win32 x64); each report's `startedAt` and `finishedAt`
record its own.

**Network.** The first run downloads the pinned image (about 600 MB, from cloud-images.ubuntu.com), the pinned Node
toolchain (nodejs.org) and one registry tarball, `is-number@7.0.0` (registry.npmjs.org). They stay in `<work-dir>/images`
and are re-verified against their pins on every use. The altered-integrity canary run downloads the tarball again on
every run, on purpose. A network failure fails closed (for example `CERTIFY_CANARY_NOT_PASSED`); re-run certify.

**Windows image.** Multipass 1.17.0+win cannot launch a local image file. Its client sends `file://C:/…`, which the
daemon refuses because it reads `C:` as a host (canonical/multipass#5490), and `file:///C:/…` gains the current drive
(`file://D:/C:/…` from `D:`). A UNC path imports, but `hcs` converts it in place into a sparse VHDX that it cannot resize,
`0xC03A001A` (#5491). So on Windows Moe still downloads and checks its own copy in `<work-dir>/images` first, then
launches `release:<pin sha256>`. Multipass takes that exact image from its official Ubuntu release stream and checks the
download's sha256 before using it. Moe then refuses the guest with `IMAGE_PROVIDER_HASH_MISMATCH` unless `multipass info`
reports the pin as `image_hash`. The host needs HTTPS to cloud-images.ubuntu.com, and the first launch downloads the
621 MB image again, inside the launch's 15-minute window.

**Cleanup.** Certify deletes every VM it launches by exact owned name, and a check that cannot fails with its
`*_VM_NOT_DELETED` code. An interrupted run can leave a `moe-vm-<20 hex>` VM, recorded in `<work-dir>/ledger/<name>.json`.
Delete exactly that name with `multipass delete --purge <name>`, never `multipass delete --all` or `multipass purge`,
which are global. Remove the work dir once `multipass list` shows none of the run's VMs, keeping the report.

## The report

`<work-dir>/certification-<platform>-<arch>-<YYYYMMDDTHHMMSSZ>-<6 hex>.json`: one JSON line, created exclusively (it
never overwrites) with mode 0600.

| Field | Value |
|---|---|
| `kind`, `version` | `'isolation-certification'`, `1` |
| `platform`, `arch` | `'win32'`, `'linux'` or `'darwin'`; the image arch `'x64'` or `'arm64'`, or `null` |
| `transport` | `'native'` for the CLI run, `'injected'` for tests |
| `provider` | `{ name: 'multipass', version }`, the version the provider doctor read, or `null` |
| `image` | `{ sourceSha256, providerImageHash }`: the pinned image's sha256 and Multipass's id of the prepared image; on Windows both values are the pin |
| `supervisorSha256` | The sha256 of the `guest-supervisor.py` bytes the run installed |
| `startedAt`, `finishedAt` | ISO-8601 UTC |
| `checks` | The checks above, in order, each `{ id, result: 'passed' \| 'failed' \| 'not-run', code }`, with a code only on `'failed'` |
| `certified` | `true` only for a native run in which every check passed |
| `executionReady` | Always `false` |

`validateCertificationReport` (exported by `certify.mjs`) returns a deep-frozen copy only of a value with exactly these
keys, the current checks in order, `not-run` exactly after the first failure, `arch` and the three hashes `null` only on
an uncertified report, and `certified` true exactly for a native all-passed run. Anything else throws
`CERTIFY_REPORT_INVALID`. It checks shape only: it cannot tell a real run's report from a hand-written one, so each
recorded report rests on the operator who ran it. From the repository root:

```bash
node --input-type=module -e "import { readFileSync } from 'node:fs'; import { validateCertificationReport } from './scripts/local-runner/certify.mjs'; const r = validateCertificationReport(JSON.parse(readFileSync(process.argv[1], 'utf8'))); console.log(r.platform, r.arch, r.transport, r.certified, r.supervisorSha256);" <report.json>
```

CQ-R13 records a platform and arch as certified only when its own report meets both of these:
- `validateCertificationReport` accepts the report, `transport` is `'native'` and `certified` is `true`;
- `supervisorSha256` equals the sha256 of `scripts/local-runner/guest-supervisor.py` at the commit under test, which
  is also `CERTIFICATION_PINS.supervisorSha256` in `packages/moe-daemon/src/delivery/certificationEvidence.ts`.

CQ-R13 required a passing report for `win32` x64 and for `linux` x64. No macOS host was available, so both `darwin`
arches ship with no report and no support claim (CQ-R13's task rail, approved as prop-29ce59fa). Like any host
without a recorded report, they stay unsupported: the daemon's certification store accepts only a report for the
host's own platform and arch (`readCertificationStore`). Without one, the host's readiness keeps
`isolated-agent-and-qa-vms` and `isolated-check-vm` missing, so `verified-local` cannot be switched on there.

## Activation

`verified-local` is refused until the daemon's own readiness evaluation passes (`EXECUTION_PROFILE_NOT_READY`; the five
capabilities and ten evidence ids are in the `executionProfile` row of [CONFIGURATION.md](CONFIGURATION.md)). Nothing
an operator sets grants it: each step below supplies evidence the daemon checks, at start and every five minutes.
`<plugin>` is the folder the IDE installed the Moe JetBrains plugin into, holding `daemon/`, `proxy/` and `scripts/`;
`<project>` is the project's absolute path.

1. **Certify each host** (Windows x64, Linux x64) with the install the daemon runs, so the report matches that install's
   image and supervisor pins. Follow **How to run it** above, with `<plugin>` in place of `<repo>`:

   ```bash
   node <plugin>/scripts/local-runner/cli.mjs prerequisites --cache-dir "$HOME/moe-certify/images"
   node <plugin>/scripts/local-runner/cli.mjs certify --work-dir "$HOME/moe-certify"
   ```

   On Windows:

   ```powershell
   node <plugin>\scripts\local-runner\cli.mjs prerequisites --cache-dir C:\moe-certify\images
   node <plugin>\scripts\local-runner\cli.mjs certify --work-dir C:\moe-certify
   ```

   A native, certified run files its report in `<OS account home>/.moe/certification` (see the host certification store in
   [CONFIGURATION.md](CONFIGURATION.md)). A plugin update that moves a pin, or a Multipass upgrade, needs a re-certify
   (`certification-report-mismatch`, `provider-version-mismatch`).
2. **Sign in each rotation account**: the **Accounts** tab's Sign in, or `node <plugin>/daemon/index.js accounts login
   <id>` (on Windows `node <plugin>\daemon\index.js accounts login <id>`). On Windows and Linux nothing more is needed:
   a claude seat VM gets a short-lived credential from the leased account's own sign-in, renewed on the host by claude.
   A VM token stays optional: `accounts vm-token <id>`, or **Set VM token...** on the Accounts tab, runs `claude
   setup-token` and stores a year-long token outside every project. It stays because it is the route on macOS, whose
   sign-in is in the Keychain, and because it never expires in the middle of a long job. A codex seat instead needs
   `OPENAI_API_KEY` or `CODEX_API_KEY` in the environment the IDE launches seats with.
3. **Run the plugin's installed daemon** (`protected-host-control-plane`: the daemon's install tree must lie outside the
   project). Opening the project in JetBrains starts the bundled daemon when `MOE_DAEMON_COMMAND` is unset and no
   `packages/moe-daemon/dist/index.js` or `moe-daemon/dist/index.js` sits in the project or a parent folder. Once the
   project declares `verified-local` (step 6), the plugin's protected profile starts only the installed daemon and asks
   to replace a running daemon it cannot verify. A daemon run from the project's own checkout never passes; in a
   checkout of Moe's own source, do step 6 first and accept that replacement. The daemon files the project's runner
   key outside the project at start (`authenticated-runner-evidence`).
4. **Project settings.** Set the **Quality gate** in the JetBrains settings dialog: a non-blank `qualityGate`, which
   also resolves an unset `worktreeMode` to `on` (or set `"worktreeMode": "on"` in `<project>/.moe/project.json`).
   Shared mode is refused below. **Quality gate scope** `everyTask` makes every task owe the gate; under `epicFinal`
   every other task needs its own `executionContract.requiredChecks` (see `docs/roles/architect.reference.md`,
   **Verified-local plans**). Write `"deliveryPolicy": "local-branch"` in `<project>/.moe/project.json`
   (`revision-bound-local-delivery`); no dialog or `UPDATE_SETTINGS` message sets it.
5. **Confirm readiness** with `moe.get_execution_readiness`, a wrapper tool that `scripts/moe-call.sh` can call. It must
   answer `"ready": true` with an empty `missingCapabilities`, else each missing id names the step to redo:

   ```bash
   MOE_PROXY_PATH="<plugin>/proxy/index.js" bash "<plugin>/scripts/moe-call.sh" get_execution_readiness '{"refresh":true}' --project "<project>"
   ```

   On Windows run the same line from Git Bash, with `<plugin>` and `<project>` written as `C:/…` paths.
6. **Set the profile**: write `"executionProfile": "verified-local"` in `<project>/.moe/project.json` (no settings dialog
   edits it). Every gate checks the held readiness again, so a host that stops being ready refuses the strong tasks
   instead of running them unprotected.
7. **Start worker and QA seats** with JetBrains **Start Agent**, running claude or codex. A verified-local worker or QA
   seat runs the native PowerShell wrapper and one seat VM, even with "Run Agents in WSL" on (see the **Seat VM route**
   in [ARCHITECTURE.md](ARCHITECTURE.md#local-runner-isolation)); Start Agent refuses it while readiness is not ready.
8. **Approve the check environment.** The first owed check stops before any check runs, and the completion's wrapper
   prints `[WARN] MOE_CHECK_DISPATCH_REFUSED: RUNNER_ENVIRONMENT_NOT_APPROVED environment=moe-local-vm-v1:<sha256>`.
   Add that id to `"checkEnvironments"` in `<project>/.moe/project.json` (the only place it can be set); the task's
   next completion landing runs its checks. A changed image, supervisor, VM size, toolchain or dependency tree yields a new
   id (`checkEnvironment` in `scripts/local-runner/check-evidence.mjs`).

Still unsupported:
- macOS: no certified report is recorded (**Certified platforms**), so the host has no support claim and its
  readiness keeps the isolation capabilities missing.
- gemini and grok seats: only claude and codex run in a seat VM (`MOE_VERIFIED_LOCAL_CLI_UNSUPPORTED`).
- shared mode (`worktreeMode` `off`): worker and QA seats refuse it (`MOE_VERIFIED_LOCAL_SHARED_MODE_UNSUPPORTED`).
- `check-architecture` as a required check: until the check guest resolves `moe-daemon` only to a trusted install built
  at the base revision, such a check never delivers (`required-check-untrusted-checker`).

## Certified platforms

A host with no recorded report is unsupported. Each recorded report follows the table verbatim.

| Platform | Arch | Multipass | Image sha256 | Supervisor sha256 | Finished | Report sha256 |
|---|---|---|---|---|---|---|
| `win32` | `x64` | `1.17.0+win` | `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94` | `adee5b3d7c577e37271e56a9423a8611f7aafe084d62b0a6fbb4931b04211fcb` | `2026-12-23T09:12:41.475Z` | `94b2a21e3d5abadc04958977e396c30d0a9935e2e27f398b4d809d3255af4ee2` |
| `linux` | `x64` | `1.17.0` | `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94` | `adee5b3d7c577e37271e56a9423a8611f7aafe084d62b0a6fbb4931b04211fcb` | `2026-12-23T09:02:39.035Z` | `999c33098f6fa243663dd9d048132b2fb1d34f03cb0f26322de822c1f1c279ad` |
| `darwin` | `x64` | unsupported: no report | | | | |
| `darwin` | `arm64` | unsupported: no report | | | | |

Both reports come from native `cli.mjs certify` runs of commit `41cf94969f11eaa9b25f7c606d841299819a3987`. Each block
below is the report file's one JSON line; with its trailing newline it hashes to the table's report sha256.

### `win32` `x64`


`certification-win32-x64-20261223T090441Z-b0a309.json`, from Windows x64 with Multipass 1.17.0+win (`hcs`) and Node v24.16.0.
On this host, the Windows hosts file pinned `cloud-images.ubuntu.com` to IPv4 (`185.125.190.37`) because the IPv6
route did not connect. The host's `~/.moe` ACL was restricted to the account owner, SYSTEM and Administrators
so OpenSSH would accept the per-VM private key. Neither workaround changed Moe code:

```json
{"kind":"isolation-certification","version":1,"platform":"win32","arch":"x64","transport":"native","provider":{"name":"multipass","version":"1.17.0+win"},"image":{"sourceSha256":"04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94","providerImageHash":"04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94"},"supervisorSha256":"adee5b3d7c577e37271e56a9423a8611f7aafe084d62b0a6fbb4931b04211fcb","startedAt":"2026-12-23T09:04:41.554Z","finishedAt":"2026-12-23T09:12:41.475Z","checks":[{"id":"provision","result":"passed","code":null},{"id":"readiness","result":"passed","code":null},{"id":"no-mounts","result":"passed","code":null},{"id":"bridge-framing","result":"passed","code":null},{"id":"bridge-eof","result":"passed","code":null},{"id":"guest-network","result":"passed","code":null},{"id":"writer-containment","result":"passed","code":null},{"id":"check-containment","result":"passed","code":null},{"id":"controller-replacement","result":"passed","code":null},{"id":"cancellation","result":"passed","code":null},{"id":"recovery","result":"passed","code":null},{"id":"canary-check","result":"passed","code":null},{"id":"teardown","result":"passed","code":null}],"certified":true,"executionReady":false}
```

### `linux` `x64`


`certification-linux-x64-20261223T084527Z-00ca70.json`, from Linux x64 under WSL with Multipass 1.17.0 and Node v24.21.0.
No workaround was used:

```json
{"kind":"isolation-certification","version":1,"platform":"linux","arch":"x64","transport":"native","provider":{"name":"multipass","version":"1.17.0"},"image":{"sourceSha256":"04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94","providerImageHash":"04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94"},"supervisorSha256":"adee5b3d7c577e37271e56a9423a8611f7aafe084d62b0a6fbb4931b04211fcb","startedAt":"2026-12-23T08:45:27.187Z","finishedAt":"2026-12-23T09:02:39.035Z","checks":[{"id":"provision","result":"passed","code":null},{"id":"readiness","result":"passed","code":null},{"id":"no-mounts","result":"passed","code":null},{"id":"bridge-framing","result":"passed","code":null},{"id":"bridge-eof","result":"passed","code":null},{"id":"guest-network","result":"passed","code":null},{"id":"writer-containment","result":"passed","code":null},{"id":"check-containment","result":"passed","code":null},{"id":"controller-replacement","result":"passed","code":null},{"id":"cancellation","result":"passed","code":null},{"id":"recovery","result":"passed","code":null},{"id":"canary-check","result":"passed","code":null},{"id":"teardown","result":"passed","code":null}],"certified":true,"executionReady":false}
```
