# Live Vanilla 26.4.1 acceptance runner

## Command and expected output

Run from the Mineflayer repository root on the authorized Windows development machine:

```powershell
node tools/agent-harness/examples/live-vanilla-26.4.1.js
```

The runner checks for the exact local jar at `F:\Mineflayer-Development\servers\vanilla-26.4.1\server-26.4.1.jar` and requires an existing `eula=true` in that source directory. It does not modify the source server directory. It makes a new temporary world, writes a loopback-only offline server configuration, starts that jar, then runs three offline Mineflayer identities with a headless concurrency cap of three.

The output directory is printed at the end and is under the OS temp directory. `results.json` contains manager case records and their start/end timestamps. Each case has `result.json`, `events.jsonl`, and `logs.jsonl`. `live-run.json` records case interval overlap, server process lifecycle, Node/host metrics, reconnect observations, cleanup outcome, and the explicit visual-evidence boundary.

Expected successful cases:

- **A — movement/world:** observes a loaded chunk and stone floor, performs a short movement, attempts an item handoff, and reconnects its client.
- **B — inventory/crafting:** crafts one crafting table from four oak planks, receives bread tossed by A, and records that its connection stayed alive during A's reconnect.
- **C — HUD packets:** observes scoreboard objective/display/score and bossbar packets, sees the dropped item entity, and records that its connection stayed alive during A's reconnect. This is headless packet/state evidence; it is not a rendered screenshot and includes no GPU/render metrics.

The one-unit bread handoff is an attempt with an observer and recipient check. A failed pickup or missing observer packet fails the related case rather than reporting success.

## Cleanup

Each Mineflayer connection is registered with `AgentHarnessManager` and closed during case cleanup. Reconnect replaces A's first connection with a second connection under the same offline identity; both are registered for cleanup. Case timeouts, errors, and process signals abort sibling waits so the manager can settle and close all clients.

The supervisor owns the Java child process. It requests a normal `stop`, waits for exit, and escalates to `SIGTERM` and then `SIGKILL` with bounded waits. It removes the uniquely generated temp world only after confirming the server process exited. If it cannot confirm exit, it returns a failure and preserves/reports the temporary world path rather than deleting files that may still be in use. The original authorized server directory and active user client are never used as the working world or connection target.

## Validation boundary

This implementation was not launched against Vanilla and no integration acceptance was run. That run is intentionally deferred until review. Static validation is limited to syntax and lint checks; no new test files were added.

Static checks run:

```text
node --check tools/agent-harness/examples/live-vanilla-26.4.1.js                       passed
npx standard tools/agent-harness/examples/live-vanilla-26.4.1.js                      passed
npx standard-markdown tools/agent-harness/README.md tools/agent-harness/live-vanilla-26.4.1-report.md  passed
```

No unit, internal, external, or live-server tests were run for this change.
