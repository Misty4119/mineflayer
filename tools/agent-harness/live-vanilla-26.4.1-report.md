# Live Vanilla 26.4.1 acceptance runner

## Command and expected output

Run from the Mineflayer repository root on the authorized Windows development machine:

```powershell
node tools/agent-harness/examples/live-vanilla-26.4.1.js
```

The runner checks for the exact local jar at `F:\Mineflayer-Development\servers\vanilla-26.4.1\server-26.4.1.jar` and requires an existing `eula=true` in that source directory. The expected server-bundle SHA-1 is `20079a472e74225dc17f924ae69eb7710b372f58`, recorded in `node-minecraft-protocol/test/fixtures/java264/README.md`. The runner computes and checks the full jar SHA-1 during preflight and again immediately before spawn; a same-size jar with different contents is rejected. Both observed digests are recorded in `live-run.json`. It does not modify the source server directory. It makes a new temporary world, writes a loopback-only offline server configuration, starts that jar, then runs three offline Mineflayer identities with a headless concurrency cap of three.

The task root is derived from the worktree and must resolve to `F:\Mineflayer-Development\rc2`. Runtime artifacts are stored under `F:\Mineflayer-Development\rc2\agent-harness-runtime\live-vanilla-26.4.1`; the runner fails before creating runtime paths if that root does not match. It uses `lstat` for every existing component from the drive root through each runtime target, rejects symlinks/junctions, creates missing directories one component at a time, then checks `realpath` containment under the canonical task root. The fresh world and Java temp directory are both placed there, with the JVM temp property and environment directed to the per-run F: directory. No world, runtime, or evidence file is written under the OS temp directory or C:.

Every invocation creates a 48-character-maximum run ID from a UTC timestamp, process ID, and random suffix. It claims a new `runs/<run-id>/` directory exclusively, then writes evidence in its `evidence/` child. A directory collision fails before writing to that run path. `results.json` contains manager case records and their start/end timestamps. Each case has `result.json`, `events.jsonl`, and `logs.jsonl`. `live-run.json` records case interval overlap, server process lifecycle, Node/host metrics, reconnect observations, cleanup outcome, and the explicit visual-evidence boundary. Completed evidence directories are retained until manually removed; the runner does not automatically prune or delete old results.

Expected successful cases:

- **A — movement/world:** observes a loaded chunk and stone floor, performs a short movement, attempts an item handoff, and reconnects its client.
- **B — inventory/crafting:** crafts one crafting table from four oak planks, moves toward the dropped bread entity observed by C under a seven-second bound, verifies a real inventory pickup, and records that its connection stayed alive during A's reconnect. It does not grant bread to the recipient.
- **C — HUD packets:** observes scoreboard objective/display/score and bossbar packets, sees the dropped item entity, and records that its connection stayed alive during A's reconnect. This is headless packet/state evidence; it is not a rendered screenshot and includes no GPU/render metrics.

The one-unit bread handoff is observed by C. B follows C's current item position, records sampled receiver/item positions, and checks both inventory count and collect events. If pickup still fails, B writes the approach and pickup diagnostics into its per-case event/result evidence and the top-level `itemHandoff` report field. A failed pickup or missing observer packet fails the related case rather than reporting success.

## Cleanup

Each Mineflayer connection is registered with `AgentHarnessManager` and closed during case cleanup. Reconnect replaces A's first connection with a second connection under the same offline identity; both are registered for cleanup. Case timeouts, errors, and process signals abort sibling waits so the manager can settle and close all clients.

The supervisor owns the Java child process. Jar/EULA preflight completes before it allocates the run's Java temp directory. It requests a normal `stop`, then takes a fresh process snapshot before launching `taskkill.exe /PID <run PID> /T /F` directly as a Node child if the direct Java child remains alive. The snapshot must match the recorded PID, creation time, and executable identity when available. The runner waits for the taskkill child's `close` event; if that event does not arrive after the bounded termination wait, the helper is explicitly unconfirmed and cleanup fails. Root adoption also requires the Java PID's parent to equal this Node process PID, plus a recent creation time and `java.exe` name. `live-run.json` records process snapshot attempt/success counts, first/last timestamps, recent errors, the latest root identity assessment/conflict, and a post-exit PID observation. While Java runs, a process snapshot monitor records descendant PID and creation-time pairs. On direct-child exit, cleanup checks recursively under the root and every tracked PID, including rows whose tracked parent has exited; any untracked descendant makes cleanup fail closed. It tree-terminates only tracked descendants whose PID and creation time still match, and never kills by process image name. It verifies the direct child, tracked descendants, and taskkill helper are gone before reporting a stopped process tree. A PID mismatch is treated as a reused PID and is left alone. Before removing a world or Java temp directory, the runner rechecks all path components, validates the entire current-run tree has no symlinks/junctions, and confirms the target is a direct child with this run's unique name. It removes only this run's world and Java temp directory after process-tree exit is confirmed. If setup fails after creating an empty Java temp directory, the same checks apply before its removal. If it cannot establish process identity or confirm tree exit, it returns a failure and preserves/reports those current-run paths rather than deleting files that may still be in use. The PID-based taskkill check cannot be atomic with its creation-time precheck, so the immediate post-kill tree snapshot remains necessary. Older evidence is never part of cleanup. The original authorized server directory and active user client are never used as the working world or connection target.

## Validation boundary

The first pre-fix live attempt, run `20261229182345765-326524-ef8087b69ec0bd7f`, failed: B timed out waiting for A's bread while C observed the dropped item at approximately `(0.5, 66.32, 0.5)`. The run's `live-run.json` records direct Java PID `271100` exiting with code 0, but root identity was not captured; the runner correctly preserved that run's world and Java temp directories. The post-run PID comparison found no new Java process remained. The run evidence remains under `F:\Mineflayer-Development\rc2\agent-harness-runtime\live-vanilla-26.4.1\runs\20261229182345765-326524-ef8087b69ec0bd7f`. This change adds recipient-side movement and detailed process monitor evidence. The post-fix runner has not been launched against Vanilla; live validation is deferred until review resumes.

Static validation and synthetic tests cover item approach bounds/diagnostics and process-tree identity/descendant analysis. The Windows process snapshot and taskkill lifecycle paths remain unexercised after this change.

Static checks run:

```text
node --check tools/agent-harness/examples/live-vanilla-26.4.1.js                       passed
node --check tools/agent-harness/examples/live-vanilla-26.4.1-process-tree.js         passed
node --check tools/agent-harness/examples/live-vanilla-26.4.1-item-handoff.js         passed
npx standard tools/agent-harness/examples/live-vanilla-26.4.1.js                      passed
npx standard tools/agent-harness/examples/live-vanilla-26.4.1-process-tree.js         passed
npx standard tools/agent-harness/examples/live-vanilla-26.4.1-item-handoff.js         passed
npx standard tools/agent-harness/test/live-vanilla-26.4.1-process-tree.test.js       passed
npx standard tools/agent-harness/test/live-vanilla-26.4.1-item-handoff.test.js       passed
node --test tools/agent-harness/test/live-vanilla-26.4.1-process-tree.test.js tools/agent-harness/test/live-vanilla-26.4.1-item-handoff.test.js  passed
npx standard-markdown tools/agent-harness/README.md tools/agent-harness/live-vanilla-26.4.1-report.md  passed
git diff --check                                                                      passed
```

Only focused synthetic helper tests ran; no full agent-harness suite, internal Mineflayer suite, external suite, or post-fix live-server run was performed.
