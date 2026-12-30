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

`limits.headless` and `limits.rendered` are independent positive integer hard caps. Each defaults to 1 when omitted. Without an adaptive provider, the scheduler keeps the original static-cap behavior. Cases in one class queue when that class reaches its limit, while cases in the other class may continue.

For resource-aware admission, supply a synchronous `resourceLimitProvider` that returns `{ limits: { headless, rendered }, snapshot }`. The provider is rechecked before admissions and at `resourceCheckIntervalMs` (default 1000 ms) while work is queued. Effective limits are clamped to the configured hard caps. A zero limit pauses that class; active cases are allowed to finish, and queued cases resume when a later provider sample reports capacity. Provider errors fail closed, are recorded as a generic reason without the exception message, and are retried while cases remain queued. `cleanup()` cancels the wake timer. Each case result includes its sanitized `resourceAdmissions`, wait count, provider-failure count, and last resource status; `getCapacityStatus()` returns the latest manager-level snapshot.

`recommendConcurrency()` is a pure policy helper for logical CPU count, CPU utilization, available RAM, available disk, GPU utilization, free VRAM, and optional server load. The local provider factory measures logical CPUs, CPU utilization deltas, system free RAM, free disk on the output volume, and NVIDIA GPU utilization/free VRAM through `nvidia-smi`. GPU queries run asynchronously with a bounded child-process timeout and a single-flight cache, so capacity checks do not wait for the command. GPU snapshots report `pending`, `fresh`, `stale`, or `unavailable`; stale and unavailable data keeps rendered work capped at one. When runner placement is not pinned, the VRAM budget uses the least-free eligible NVIDIA device and utilization uses the highest eligible device reading. If the runner pins rendered clients to one NVIDIA device, pass its `gpuDeviceIndex` to the local provider to use that device's values; this option describes placement and does not pin the process itself. Server load is not inferred by the harness; pass a `serverLoadProvider` callback if the caller can measure it. If GPU or VRAM data is absent, rendered work stays capped at one. GPU figures are system-wide and cannot be attributed to a particular client. Resource snapshots omit secret-like keys, file paths, usernames, and arbitrary string values.

```js
const { createLocalResourceLimitProvider } = require('./tools/agent-harness')

const outputDir = './agent-output'
const resourceLimitProvider = createLocalResourceLimitProvider({ outputDir })
// Pass resourceLimitProvider to AgentHarnessManager with your existing cases and runner.
```

The local provider does not measure server TPS or per-client GPU memory. A programmatic caller can provide server load through a synchronous callback. The JSON CLI has no callback field: it marks server load unavailable rather than loading arbitrary code.

The CLI can opt into its built-in provider with a validated JSON object. These values bound polling and policy caps; `limits` above remain the hard admission ceilings:

```json
{
  "resourceAware": {
    "enabled": true,
    "checkIntervalMs": 5000,
    "maxHeadless": 4,
    "maxRendered": 2
  }
}
```

Only `enabled`, `checkIntervalMs`, `maxHeadless`, and `maxRendered` are accepted. The CLI rejects unknown `resourceAware` keys and never evaluates code from this object.

The included Mineflayer example is headless. A case should use the `rendered` class only when its runner actually owns a renderer. `createRenderedClientSession()` provides an isolated Windows session for the locally installed Minecraft 26.4.1-Fabric profile. It uses a synthetic offline identity, requires a loopback server when connecting, and copies only the selected bridge JAR into a unique game directory. It does not read launcher credentials or download game assets.

Each session gets a unique `clientId`, bridge port, game directory, and screenshot directory. To reconnect the same synthetic player in a new isolated session, pass a fresh `clientId` and the previous session's `username` as `offlineUsername`; the helper validates the Minecraft username format and derives the same offline UUID. Do not use `offlineUsername` for an authenticated account.

`createRenderedClientSession()` accepts `serverPackPolicy: 'prompt' | 'enabled' | 'disabled'` for its own Quick Play entry. The preference is seeded in that isolated run's `servers.dat` and does not change launcher-wide settings.

```js
const { createRenderedClientSession } = require('./tools/agent-harness')

async function main () {
  const session = await createRenderedClientSession({
    outputRoot: './agent-output/rendered',
    bridgeJarPath: './tools/agent-harness/fabric-client-bridge/build/libs/mineflayer-client-bridge-0.1.0-rc1.jar',
    clientId: 'client-a-reconnect',
    offlineUsername: 'MFReconnect42',
    localServer: { host: '127.0.0.1', port: 25565 },
    resolution: { width: 1280, height: 720 }
  })
  try {
    const status = await session.status()
    const capture = await session.screenshot({ name: 'reconnect-status' })
    console.log({ status, capture })
  } finally {
    await session.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
```

The rendered session API and the single-command dual-client acceptance example are tested with synthetic local fixtures. A passing synthetic test does not establish that the installed client, bridge, GPU, or rendered acceptance scenario passed at runtime; use the recorded real-client evidence for those claims.

## Dual rendered-client acceptance run

Run the isolated real-client scene with:

```powershell
node tools/agent-harness/examples/rendered-client-26.4.1.js
```

Run the two Fabric clients in background mode while another desktop window
remains foreground with:

```powershell
node tools/agent-harness/examples/rendered-client-26.4.1.js --background
```

Background mode makes each test window non-focusable at native window creation.
The loopback bridge applies look, movement, and GUI cursor operations on that
client's game thread. Its cursor is an internal per-client GUI position; the
runner does not activate a client window, move the system cursor, inject global
keyboard/mouse events, or capture the desktop. Screenshot requests wait for a
frame sequence newer than the pre-request status and capture the Minecraft
client framebuffer after GUI/HUD rendering. Sidecars and `results.json` link
each client action ID, timestamp, frame sequence, focus state, observed scene,
PNG hash, and comparison/diff evidence. Before and after each paired capture,
the runner checks that neither rendered client owns the foreground and records
the foreground identity and read-only system-cursor coordinates. No code path
moves the system cursor. Pointer changes are recorded without attributing them
to the runner. A rendered client becoming foreground stops the run; no code
path falls back to foreground activation.
The report preserves Minecraft's `windowActive` value but bases its background
focus gate on SDL's per-window `nativeWindowFocused` and
`nativeWindowFocusable` flags. This allows the report to expose disagreements
between the game-level flag and the operating-system window state without
mistaking one for the other.
If another non-client window becomes foreground, the runner records that
change and can finish the client checks; the overall result is marked
partially verified because the same desktop foreground was not held for the
full run.

The background scene opens a chest on client A, moves its virtual GUI cursor
between different item slots, and requires the resulting tooltip screenshot
comparison. Client B moves and updates its unique scoreboard/bossbar/actionbar
HUD. The runner overlaps fresh captures, checks that the screenshots and
metadata remain assigned to their own client IDs, and reconnects A while B
stays online and unfocused. This proves protocol and framebuffer observations
from the tested installed Fabric client; it does not prove a resource pack's
visual correctness on every machine or plugin. Minimized-window rendering is a
separate, unverified capability. If an unfocused client stops rendering, the
capture fails with a render-stalled error and does not activate the window.

`runRenderedAcceptance({ backgroundMode: true })` enables the same mode in
code. `--foreground` overrides a JSON config that sets `backgroundMode: true`.
The portable bundle includes the bridge and example; after installing its
bundled package dependencies, invoke the same `--background` command from the
portable `project` directory.

To build a source-tree portable bundle, initialize any Git submodules in its
local file dependencies first. `npm run bundle:portable -- <output-directory>`
checks each dependency's recursive submodule status and stops before packing if
one is missing or checked out at a different commit.

The runner uses two 1280×720 windowed sessions with GUI scale 3, FOV 70, render distance 4, simulation distance 8, and a 60 FPS cap. FOV 70 is stored in 26.4.1's normalized options codec as `fov:0.0`; writing `fov:70` decodes to 2870 and is rejected. After the bridge becomes ready, its read-only `settings` operation reads the in-memory options and window resolution on Minecraft's client thread; callers can request the same snapshot with `session.settings()`. Session startup checks those values against the requested settings and records the result separately from the isolated `options.txt` observation. This confirms the option values and dimensions exposed by Minecraft, but not rendered visual appearance. It uses separate offline identities, bridge ports, game directories, and screenshot directories. The default capacity estimate reserves 1 GiB of free VRAM and budgets 1.5 GiB per rendered client for this no-shader scene; it records measured CPU, RAM, disk, GPU, and VRAM snapshots before launch and checks that the reserve remains after both clients are online. Use the same fixed settings when comparing runs. Resource-pack lifecycle and custom-asset cases are reported separately and must not be inferred from the chest/HUD scene.

If the installed launcher profile does not have its selected Java 25 runtime locally, add a trusted Java 25 executable path to the JSON config as `"javaPath": "C:\\path\\to\\jdk-25\\bin\\java.exe"`. The runner does not download Java or accept a shell command string.

### Background resource-pack visuals and failure recovery

Run the dual-client resource-pack scene with the included background config:

```powershell
node tools/agent-harness/examples/rendered-client-26.4.1.js --config tools/agent-harness/examples/rendered-client-resource-pack-background-26.4.1.json --background
```

Client A accepts the local fixture pack, renders its custom diamond-sword model, name, and lore, then removes the pack. The image comparator uses a generated mask for the hovered item slot, so transient toasts and unrelated screen pixels do not decide the model result. Client B runs the disabled policy and records the server's `DECLINED` response without downloading the pack. The result report links the active and removed screenshots, their sidecars, the mask, comparison, and diff.

The same fixture includes a bitmap font glyph and a `minecraft:text_display` scene. With the pack active, the runner waits for three stable, new client framebuffer frames and saves `a-custom-font-text-display.png` with a JSON sidecar. The result labels this capture `captured-for-visual-review`; a PNG must be inspected before calling the glyph and display visually verified. The post-removal flow closes and reopens the chest after the client resource reload so its virtual hover targets the refreshed slot layout.

Run the separate checksum-failure, prompt-decline, and valid-pack recovery flow with:

```powershell
$env:MC_TEST_VERSIONS = '26.4.1'
node tools/agent-harness/examples/resource-pack-failure-recovery-26.4.1.js --run --config tools/agent-harness/examples/resource-pack-failure-recovery-background-26.4.1.json --background
```

The first isolated client receives a fixture with a deliberately incorrect SHA-1 and must stay connected without applying it. The second displays the resource-pack confirmation screen before joining, sends `DECLINED` through the per-client bridge keyboard, and joins without downloading the pack. A fresh client with the same synthetic offline identity, a new game directory, client ID, and bridge port then downloads and applies the valid pack. Each phase verifies native unfocused/non-focusable state. The runner preserves per-phase results and closes each client, local pack server, and Vanilla server.

The session bridge may report a null username while the client is still on the resource-pack confirmation screen. Before world join, session identity checks use the isolated bridge `clientId`; once connected, they also verify the expected synthetic player name. No account credentials are needed for these offline fixture runs.

The run writes exclusive per-run evidence under `<task-root>/agent-harness-runtime/rendered-clients/<run-id>/`, including screenshots, JSON sidecars, baselines, diffs and their sidecars, masks and their sidecars, comparison reports, server identity, resource snapshots, and cleanup state. It never overwrites an earlier run. Generated PNG sidecars record artifact kind, dimensions, timestamp, SHA-256, and source/client links where they apply.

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

Endurance mode keeps all three clients connected, records world/entity/Node and host-memory samples every minute from the start through the deadline (61 samples for a 60-minute run), and reconnects the movement client every ten minutes while checking that its siblings remain connected. The movement client also records Node external/ArrayBuffer memory, V8 heap statistics, cumulative GC counts and durations, interval event-loop utilization and delay percentiles, listener counts, and active resource counts with socket-like and timer summaries. It records Java process CPU and memory values when the local Windows process query succeeds. A bounded `nvidia-smi` query runs once per minute for system-wide GPU utilization and VRAM; this cannot attribute GPU usage to a specific client. Missing or failed metric providers are represented with explicit availability and reason fields rather than as zero-valued measurements.

The task root defaults to the source worktree's task directory. When run from a copied portable bundle's `project` directory, it defaults to the bundle root. Set `MINEFLAYER_AGENT_TASK_ROOT` to choose another existing root on E: or F:. `MC_SERVER_JAR_DIR` selects the directory containing `server-26.4.1.jar` and an existing `eula=true` authorization. The source worktree default uses its existing sibling Vanilla server directory; the copied-bundle default is `<bundle-root>/servers/vanilla-26.4.1`. Both paths must be absolute, non-drive-root directories on E: or F:, with no symlink or junction in their path. Runtime files and evidence stay under `<task-root>/agent-harness-runtime/live-vanilla-26.4.1`; the runner rejects writes outside the canonical selected task root. It checks the jar's SHA-1 against the recorded 26.4.1 server-bundle digest `20079a472e74225dc17f924ae69eb7710b372f58` during preflight and again immediately before launch. It fails before launch if any server precondition or digest check fails. The runner reads the jar and EULA file, creates a fresh offline server world under the selected task root, binds only to `127.0.0.1`, and starts three local identities concurrently through `AgentHarnessManager`. It does not use credentials, download a server, or connect to a public server.

For a copied bundle, create an existing E:/F: task directory and set the optional paths before running the rendered example:

```powershell
Set-Location .\project
$env:MINEFLAYER_AGENT_TASK_ROOT = 'E:\Mineflayer-QA'
$env:MC_SERVER_JAR_DIR = 'F:\Minecraft\vanilla-26.4.1'
node .\tools\agent-harness\examples\rendered-client-26.4.1.js
```

If `MINEFLAYER_AGENT_TASK_ROOT` is omitted, the bundle root is selected automatically. If `MC_SERVER_JAR_DIR` is omitted in a bundle, the runner expects the server jar under `<bundle-root>/servers/vanilla-26.4.1`.

Run the paired serial/parallel workload benchmark with:

```powershell
node tools/agent-harness/examples/live-vanilla-26.4.1-benchmark.js --trials 5
```

The benchmark uses the same task-root and server-directory selection as the live Vanilla runner. In a copied portable bundle, it defaults to `<bundle-root>/agent-harness-runtime/serial-parallel-26.4.1` and `<bundle-root>/servers/vanilla-26.4.1`. To use existing E:/F: directories elsewhere, set both paths before starting it:

```powershell
$env:MINEFLAYER_AGENT_TASK_ROOT = 'E:\Mineflayer-QA'
$env:MC_SERVER_JAR_DIR = 'F:\Minecraft\vanilla-26.4.1'
node tools/agent-harness/examples/live-vanilla-26.4.1-benchmark.js --trials 5
```

The benchmark reuses the endurance runner's verified Java process-tree shutdown path. Each workload mode takes explicit start/end process snapshots; a mode is marked `partial` unless it has two complete Java process-tree memory samples and one CPU interval wholly inside the mode. Parallel/serial improvement is only reported when all three parallel workload cases overlap. In a Git worktree, the report fingerprints `HEAD` and the contents of changed tracked and untracked files. In a portable bundle without `.git`, it verifies the bundle manifest, lockfile and local dependency tarballs, then fingerprints the extracted project and installed local packages under the bundle. The portable report records the source commit and packaged dirty state; `changedFileCount` is `null` because Git change records are unavailable there.

The cases record movement and chunk/block observations, craft a crafting table from server-granted planks, and inspect scoreboard/bossbar packets. The craft workload requests a full inventory sync after each craft and requires the exact expected crafting-table count, zero oak planks across inventory and cursor, and an empty cursor. The third case is explicitly headless packet/state observation and does not produce a rendered screenshot. GPU telemetry is a separate system-wide measurement, not proof of a particular client's rendering load. The same-scene bread handoff is observed by the third client after the source starts `tossStack`, so setup-time item entities cannot be mistaken for the test item. Before the drop, the source waits for an outgoing look packet and records that it precedes the first toss packet. The observer records the dropped item's spawn velocity; the run verifies its horizontal direction points toward the receiver and that pickup occurs within 1.5 blocks of the receiver's configured position. The receiver repeatedly follows the observed entity and retries approach/jump pickup attempts within a 20-second bound as the dropped item moves. Success requires both a receiver `playerCollect` event for that exact entity and an increased bread inventory; it does not receive a `/give` command. Per-case evidence records receiver and item positions, spawn velocity, packet order, each approach and jump attempt, collect packets, and before/after inventory counts if pickup fails. The run also reconnects the movement client while the other two record their connection state. Manager `startedAt`/`endedAt` values are used to calculate case overlap.

For benchmark provenance, `sourceFingerprintAtStart` and `sourceFingerprint` record the Mineflayer commit, source type, dirty state and digest before and after the run. Every direct `file:` dependency records its source provenance and digest plus the installed package path, entry point, file count, byte count and content digest. A passing top-level report requires the before/after fingerprints to match, all five serial/parallel pairs to be comparable, complete resource samples in every mode, and verified Java process-tree cleanup with no untracked descendants.

Each run gets a unique, safe ID capped at 48 characters and an exclusive `runs/<run-id>/` directory. Per-case `result.json` files, event/log JSONL files, batch `results.json`, and `live-run.json` are written in its `evidence/` subdirectory. Run evidence is retained until manually removed; the runner never prunes or deletes prior result directories. Each case owns and closes its bot connections. The supervisor sends the server `stop` command, then takes a fresh process snapshot and launches `taskkill.exe /PID <run PID> /T /F` directly as a Node child if the direct Java child remains alive. It records and waits for that helper's `close` event; a timeout without confirmed close fails cleanup. Root adoption requires the spawned PID's parent to be this Node process, a recent creation time, and `java.exe` identity; executable path is compared when Windows provides it. The monitor records snapshot counts, timestamps, errors, root identity assessments, and PID/creation-time pairs in the process tree. On direct-child exit, cleanup checks recursively under the root and every tracked PID, including parents that have exited, and fails closed if it finds any untracked descendant. It never kills by process image name, and requires the direct child, tracked descendants, and taskkill helper to be confirmed gone before removing this run's disposable world and Java temp directory. PID-based taskkill cannot make its creation-time precheck atomic, so the post-kill tree snapshot remains required. If process identity or tree exit cannot be confirmed, it preserves those current-run directories and reports their paths instead of deleting files still in use. No runtime/world/evidence directory is created under the OS temp directory or C:.

## Rendered screenshot comparisons

`rendered-image-compare.js` compares actual client PNG captures to an explicitly maintained baseline. It writes a separate diff PNG and JSON result; it never updates or replaces a baseline. White pixels in an optional mask participate in the comparison, while black and transparent pixels are ignored. Use `--tolerance`, `--max-difference`, or `--min-change` to make the pixel thresholds explicit. `--require-change true` is useful for a before/after resource-pack check. A sidecar JSON can bind a capture to its client, scenario, capture time, and PNG SHA-256; repeated hashes and captures older than `--captured-after` are rejected as stale.

```powershell
node tools/agent-harness/rendered-image-compare.js `
  --baseline artifacts/baselines/chest.png `
  --actual artifacts/run-a/chest.png `
  --diff artifacts/run-a/chest-diff.png `
  --report artifacts/run-a/chest-diff.json `
  --metadata artifacts/run-a/chest.json `
  --client-id render-a `
  --scenario-id chest-open `
  --captured-after 2026-12-30T10:00:00.000Z `
  --tolerance 3 `
  --max-difference 0.01
```

Supported PNG input is 8-bit non-interlaced imagery. The checker reports a black frame, unexpected dimensions, metadata mismatch, stale capture, or excessive changed-pixel ratio as a failed result. Keep baseline files under source control or another reviewed evidence store; generated diffs and reports belong in per-run output directories.

## Test and lint

The focused tests use fake runners and never start a Minecraft server:

```powershell
node --test tools/agent-harness/test/*.test.js
npx standard tools/agent-harness
npx standard-markdown tools/agent-harness/README.md
```
