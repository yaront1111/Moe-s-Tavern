# Write a project toolbox tool

A tool is project code plus a manifest entry, not a Moe extension. This guide
adds an advisory check for an empty orders file. For the full call contract,
scopes and refusals, see [Project Toolbox in the MCP reference](MCP_SERVER.md#project-toolbox).

## Add and run your first tool

1. Save this as `tools/orders-present.mjs` in your project. Create
   `data/orders.json` with a JSON array, for example `[]` to see a finding.

```js
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: { data } } = parseArgs({ options: { data: { type: 'string' } } });
let orders;
try {
  orders = JSON.parse(readFileSync(data, 'utf8'));
} catch {
  // A missing or unreadable input is not a clean check.
}
const complete = Array.isArray(orders);
const findings = complete && orders.length === 0
  ? [{ rule: 'orders-present', severity: 'error', path: data, message: 'No orders' }]
  : [];
console.log(JSON.stringify({
  moeReport: 1, tool: 'orders-present', complete,
  coverage: { total: 1, checked: complete ? 1 : 0, skipped: complete ? 0 : 1 },
  findings,
}));
process.exitCode = !complete ? 2 : findings.length ? 1 : 0;
```

2. Add the entry below to `moe-toolbox.json` at the project root (if it already
   exists, append to its `tools` array). Set `tools/*.mjs text eol=lf` in
   `.gitattributes`, and do the same for pinned configs with their own patterns.
   Save the files as LF before hashing: a checkout that converts pinned bytes to
   CRLF causes `TOOL_SOURCE_DRIFT`. Replace `<sha256>` with the file's raw
   64-character lowercase hex digest, for example from
   `sha256sum tools/orders-present.mjs` in Bash.

```json
{
  "protocol": 1,
  "tools": [{
    "id": "orders-present",
    "version": "1.0.0",
    "entry": { "path": "tools/orders-present.mjs", "sha256": "<sha256>", "runtime": "node" },
    "environments": ["linux-x64", "linux-arm64"],
    "arguments": [{ "name": "data", "type": "path", "required": true }],
    "outcomes": ["diagnostics"],
    "triggers": ["on-demand"],
    "scope": { "read": ["data"], "write": [] },
    "limits": { "timeoutMs": 30000, "maxOutputBytes": 262144, "maxCpuSeconds": 5 }
  }]
}
```

3. Commit the manifest, source, attributes and sample data. Bring the tool
   changes into the checkout the daemon serves: it reads the manifest and
   pinned files from its project root, not from a task worktree before landing.
4. Call `moe.toolbox` with `action: "describe"` and `tool: "orders-present"`.
   The owner reviews the committed tool and copies the exact entry from
   `TOOL_NOT_APPROVED` into `.moe/project.json` at `settings.toolbox.approvals`.
   Call `describe` again once the settings reload and take its `identity`.
5. From a standalone MCP session without seat fields, call `run` with that
   tool and identity, `scope: "project"`, `args: { "data": "data/orders.json" }`,
   and a fresh `invocationId` (`inv-` plus 32 lowercase hex digits). This needs
   the installed toolbox host and an owner-approved VM environment in
   [`settings.checkEnvironments`](CONFIGURATION.md#settings-reference).
6. Poll `result` with the same scope and invocation id until final. With `[]`,
   expect `outcome: "completed"`, exit code 1 and a complete report with one
   error. The receipt contains counts and fingerprint/severity pairs (up to 64),
   not finding text or raw output. Run the tool locally to see the report text.
   Neither a clean report nor a finding is required-check evidence.

## Author contract

- The tool starts in `source/`: it sees only project files under declared scope
  roots. Use real project-relative folders such as `data`, never `.`. The run
  reads one Git commit from the selected workspace; uncommitted changes to
  logs or data are not included. VM writes do not change the project.
- The runner places the entry and each declared, hashed `configs` file under
  `../tool/` at its declared path. Use paths relative to the entry for imports
  and configs, and paths relative to the working directory for source inputs.
  Literal manifest `args` come first, then one `--name=value` token per supplied
  argument in name order. Nothing is split by a shell.
- Tools do not inherit the host environment or have outside network access.
  The runner does not provide `node_modules` for tools; use built-ins and
  declared pinned files.
- Write exactly one UTF-8 JSON report to stdout, without log lines. Use
  `moeReport: 1`, the matching tool id, `complete`, `coverage` and `findings`
  as above. Coverage uses nonnegative integers and `checked + skipped = total`
  for a complete report. Each finding needs `rule`, `severity` (`error`,
  `warning` or `info`) and `message`; an optional path is project-relative.
  Keep stdout at or below 256 KiB and within the tool's output budget. The
  budget covers both stdout and stderr. Malformed reports yield no findings.
- The example convention is 0 for clean, 1 for findings, 2 for incomplete.
  Moe records the exit code separately; exit 0 cannot make malformed or
  incomplete output a complete report.

## Test and ship a change

Copy [the example test harness](../examples/toolbox/tools.test.mjs) into your
project and adapt its manifest, inputs and assertions. Run `node --test` on
that file. It reproduces the layout and checks the hashes and report for trusted
fixtures; it does not emulate VM isolation. The [example project](../examples/toolbox)
tests a TAP summarizer and a schema checker with a pinned JSON config.

When you commit a tool change, update the file hashes and bump the version.
Changing a tool's specification or a pinned hash changes its identity, not
the identities of other tools. A data-only commit does not change tool identity. The
next call after the changes land and the owner approves the new identity sees
the change without restarting Moe or reconnecting MCP. An in-flight invocation
keeps its original pin. To roll back, restore the earlier manifest entry and
its files; if the approval is still listed, no new one is needed. Add the id to
`settings.toolbox.disabled` to stop new runs without deleting the approvals.

## Operate the toolbox

For the project owner. Everything starts off, and each step is its own decision.
None of them enables `verified-local` or approves production use.

1. **Off.** With no entry in `settings.toolbox.approvals`, no tool runs.
2. **Read-only pilot.** Approve one `diagnostics` tool, and list the check VM's
   exact id in `settings.checkEnvironments`; without one nothing runs. An
   `on-demand` tool runs when called. An `after-step` or `before-review` tool
   also runs by itself after a worker's steps, until `complete_task` cancels it.
   It reads the candidate or a preview of the isolated worktree, never a shared
   checkout. Silence is not a pass: clean, repeated, stale and refused runs post
   nothing. Past 64 findings, unchanged ones read as unclassified. Automatic
   checks have been tested with a stand-in for the VM, not in a live one.
3. **Fixes.** A patch recipe needs its own approval, and a formatter or import
   rule a second one for its tool (`RecipeDefinition` in [SCHEMA.md](SCHEMA.md)).
   No Moe command runs a recipe yet.

To go back, edit `settings.toolbox`: add an id to `disabled` to stop one tool,
remove its entry to revoke one version, or empty `approvals` to stop them all.
To return to an approved version, restore its manifest entry and files. An
on-demand run in flight finishes on its own pin; an automatic one is discarded.

### Excellence

In JetBrains, the Excellence tab of Moe Project Settings controls an observer
that is off until started, calls no model or tool, and changes nothing on the
board. VS Code only says that it is unavailable there.

- **Refresh** shows its status and today's grant for each declared tool. A grant
  does not prove that the tool can run.
- **Start** takes a budget of 1 to 32 batches and up to 8 receipt ids of
  project-scope runs. Without ids it has no findings to group.
- **Stop (pause)** ends it and drops a late report. **Restart (renew)** starts a
  new budget with the ids shown. A daemon restart stops it; closing Settings
  does not.

A finding seen in two or more receipts becomes a draft tool, `exc-` plus 60 hex
digits. A draft is not a board proposal and grants nothing. To adopt one:

1. A person opens a task, and its worker writes a read-only `on-demand`
   diagnostics tool with that id.
2. The approved plan declares a protected check with id `H`, command
   `node tests/excellence/H.mjs` and that file in `scripts`, where `H` is the 64
   hex digits of the new tool's identity. The runner must record its pass on the
   current candidate in an approved environment.
3. A QA seat other than the producer approves that candidate.
4. The owner adds the approval with `reviewTaskId` naming that task. Reopening
   the task or changing its candidate withdraws the trust, and a changed tool is
   a new identity that needs all four steps again.

### Measure

Receipts, drafts and counters show activity, not savings. To compare a workload
with and without the tools, follow
[Comparing recorded runs](matched-workload-corpus.md#comparing-recorded-runs).
One pair is one observation, missing usage or a missing verdict is unknown
rather than zero, and tokens are not subscription cost. A real batch spends
model usage. It needs a person's go-ahead, the `claude` CLI (a Codex pair is
never conclusive) and a local runner that works in the driver's private `HOME`.
None has been run, so savings are unknown.
