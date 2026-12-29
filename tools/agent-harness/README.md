# Agent harness

The agent harness runs independent case functions with per-client identity, lifecycle, timeout, event and log capture, output directories, and class-specific concurrency limits. It uses only Node.js built-ins and a runner supplied by the caller.

## Run cases from JSON

The example config uses three different offline player names and one shared local server. It does not contain account credentials. Start a disposable offline server separately, then run:

```powershell
node tools/agent-harness/cli.js --config tools/agent-harness/examples/parallel-clients.json
```

Run one configured case, or rerun only failed and timed out cases recorded in `results.json`:

```powershell
node tools/agent-harness/cli.js --config tools/agent-harness/examples/parallel-clients.json --case builder-west
node tools/agent-harness/cli.js --config tools/agent-harness/examples/parallel-clients.json --failed
```

The CLI writes a batch `results.json` plus `events.jsonl`, `logs.jsonl`, and `result.json` under a separate `outputDir/<case-id>/attempt-N/` directory for every attempt. The batch result has `schemaVersion`, run timestamps, and a `results` array that another agent can read. A nonzero exit code reports a failed, timed out, cancelled, or invalid run.

`limits.headless` and `limits.rendered` are independent positive integer caps. Each defaults to 1 when omitted. Configure them for the machine and workload that will run the cases; the harness does not guess CPU, memory, GPU, or VRAM capacity. Cases in one class queue when that class reaches its limit, while cases in the other class may continue.

The included Mineflayer example is headless. A case should use the `rendered` class only when its runner actually owns a renderer; the scheduler contract is ready for such an adapter, but this harness does not provide one.

Each case needs a stable `id` and distinct `identity` label. Use a nonsecret label there; do not use an account name or email address. Output is isolated by case ID and attempt. Add secret field names to `secretKeys`; common token, password, key, cookie, and authorization names are redacted automatically from captured values and inline log text. Do not place credentials in a config or log. The harness does not copy the config into output.

## Programmatic API

```js
const { AgentHarnessManager } = require('./tools/agent-harness')

async function main () {
  const manager = new AgentHarnessManager({
    cases: [
      { id: 'case-a', identity: 'Agent A', class: 'headless', timeoutMs: 30000 },
      { id: 'case-b', identity: 'Agent B', class: 'rendered', timeoutMs: 60000 }
    ],
    outputDir: './agent-output',
    limits: { headless: 2, rendered: 1 },
    runner: async (spec, context) => {
      context.log('info', 'case started', { id: spec.id })
      context.emitEvent('ready', { id: context.id })
      return { ok: true }
    }
  })

  manager.startAll()
  await manager.waitForIdle()
  return manager.getResult('case-a')
}

main().then(console.log)
```

Use `startCase(id)`, `getStatus(id)`, `getResult(id)`, `cancel(id)`, and `retry(id)` to manage one case. Retry is allowed for `failed` or `timed_out` cases after cleanup and output persistence finish. The transient `finalizing` state prevents an attempt from being retried while it is still closing. `waitForIdle()` includes cleanup and persistence. A runner receives its case spec and a context with `signal`, `outputDir`, `emitEvent`, `log`, `listen`, `onAbort`, `setTimeout`, `setInterval`, `registerCleanup`, and `ownChild`. The manager removes registered listeners and timers, runs cleanup callbacks in reverse order, and terminates child processes passed to `ownChild` when the case settles. The CLI also calls manager cleanup on SIGINT and SIGTERM.

## Shared-server coordination

Use separate player identities and case output paths for each client. Cases that mutate global server time, weather, game rules, or reset a world must be serialized or use separate servers. Multiple clients working in the same scene need explicit synchronization points and timeouts in their runner logic; the scheduler does not infer scene ownership or coordinate gameplay actions.

## Live Vanilla 26.4.1 acceptance run

On the authorized Windows development machine, run the live headless acceptance runner with one command:

```powershell
node tools/agent-harness/examples/live-vanilla-26.4.1.js
```

Run the optional continuous endurance tier for a bounded whole number of minutes (the final acceptance run uses 60):

```powershell
node tools/agent-harness/examples/live-vanilla-26.4.1.js --endurance-minutes 60
```

Endurance mode keeps all three clients connected, records world/entity/Node and host-memory samples every minute from the start through the deadline (61 samples for a 60-minute run), and reconnects the movement client every ten minutes while checking that its siblings remain connected. It also records Java process CPU and memory values when the local Windows process query succeeds; unavailable samples are reported explicitly rather than treated as measurements.

It derives the task root from this worktree and requires it to be `F:\Mineflayer-Development\rc2`. Runtime files and evidence stay under `F:\Mineflayer-Development\rc2\agent-harness-runtime\live-vanilla-26.4.1`; the runner refuses to write if the derived root differs. It checks existing path components with `lstat`, rejects symlinks and junctions, creates missing directories one component at a time, and verifies real paths stay within the canonical task root. It requires `F:\Mineflayer-Development\servers\vanilla-26.4.1\server-26.4.1.jar` and an existing `eula=true` authorization in that directory. It checks the jar's SHA-1 against the recorded 26.4.1 server-bundle digest `20079a472e74225dc17f924ae69eb7710b372f58` during preflight and again immediately before launch. It fails before launch if any server precondition or digest check fails. The runner reads the jar and EULA file, creates a fresh offline server world on F:, binds only to `127.0.0.1`, and starts three local identities concurrently through `AgentHarnessManager`. It does not use credentials, download a server, or connect to a public server.

The cases record movement and chunk/block observations, craft a crafting table from server-granted planks, and inspect scoreboard/bossbar packets. The third case is explicitly headless packet/state observation; it does not produce a rendered screenshot or GPU metrics. The same-scene bread handoff is observed by the third client after the source starts `tossStack`, so setup-time item entities cannot be mistaken for the test item. Before the drop, the source waits for an outgoing look packet and records that it precedes the first toss packet. The observer records the dropped item's spawn velocity; the run verifies its horizontal direction points toward the receiver and that pickup occurs within 1.5 blocks of the receiver's configured position. The receiver repeatedly follows the observed entity and retries approach/jump pickup attempts within a 20-second bound as the dropped item moves. Success requires both a receiver `playerCollect` event for that exact entity and an increased bread inventory; it does not receive a `/give` command. Per-case evidence records receiver and item positions, spawn velocity, packet order, each approach and jump attempt, collect packets, and before/after inventory counts if pickup fails. The run also reconnects the movement client while the other two record their connection state. Manager `startedAt`/`endedAt` values are used to calculate case overlap.

Each run gets a unique, safe ID capped at 48 characters and an exclusive `runs/<run-id>/` directory. Per-case `result.json` files, event/log JSONL files, batch `results.json`, and `live-run.json` are written in its `evidence/` subdirectory. Run evidence is retained until manually removed; the runner never prunes or deletes prior result directories. Each case owns and closes its bot connections. The supervisor sends the server `stop` command, then takes a fresh process snapshot and launches `taskkill.exe /PID <run PID> /T /F` directly as a Node child if the direct Java child remains alive. It records and waits for that helper's `close` event; a timeout without confirmed close fails cleanup. Root adoption requires the spawned PID's parent to be this Node process, a recent creation time, and `java.exe` identity; executable path is compared when Windows provides it. The monitor records snapshot counts, timestamps, errors, root identity assessments, and PID/creation-time pairs in the process tree. On direct-child exit, cleanup checks recursively under the root and every tracked PID, including parents that have exited, and fails closed if it finds any untracked descendant. It never kills by process image name, and requires the direct child, tracked descendants, and taskkill helper to be confirmed gone before removing this run's disposable world and Java temp directory. PID-based taskkill cannot make its creation-time precheck atomic, so the post-kill tree snapshot remains required. If process identity or tree exit cannot be confirmed, it preserves those current-run directories and reports their paths instead of deleting files still in use. No runtime/world/evidence directory is created under the OS temp directory or C:.

## Test and lint

The focused tests use fake runners and never start a Minecraft server:

```powershell
node --test tools/agent-harness/test/*.test.js
npx standard tools/agent-harness
npx standard-markdown tools/agent-harness/README.md
```
