# Mineflayer 4.40.0 — Minecraft Java 26.4.1

This Misty4119 Fork release adds native support for Minecraft Java Edition 26.4.1 (protocol 779, data version 5141). It is distributed as a GitHub Release portable bundle. This Fork has not published an npm package.

## Install the portable bundle

1. Download `mineflayer-4.40.0-26.4.1-portable.zip` from the [4.40.0 GitHub Release](https://github.com/Misty4119/mineflayer/releases/tag/4.40.0).
2. Extract it to a directory on a disk with enough free space.
3. Open PowerShell in the extracted `project` directory and install the exact bundled dependency set:

```powershell
npm ci
```

Node.js 22 or newer is required. The bundle contains the Mineflayer source, lockfile, and 11 local PrismarineJS dependency tarballs. It does not contain `node_modules`, a Java runtime, Minecraft server JARs, account credentials, or game assets. The downloaded checksum file is `SHA256SUMS.txt`.

Run the offline test suite with:

```powershell
npm test
```

Run lint and TypeScript checks with:

```powershell
npm run lint
npm run typecheck
```

## Connect a Mineflayer bot

From the extracted `project` directory:

```powershell
$env:MINECRAFT_HOST = '127.0.0.1'
$env:MINECRAFT_PORT = '25565'
$env:MINECRAFT_USERNAME = 'Agent2641'
node examples/minecraft-26.4.1.js
```

The example uses the normal Mineflayer API and explicitly selects `version: '26.4.1'`. The defaults target a local offline test server. For a server that requires authentication, supply the normal Mineflayer authentication options for that environment; do not put credentials in the example or shell history.

## Run the real-client background acceptance scene

The bundle includes the Fabric client bridge and a two-client example. The scene launches two isolated 26.4.1-Fabric clients with synthetic offline identities, connects only to a loopback Vanilla server, and writes PNGs plus JSON sidecars under the selected task root.

Prepare an isolated local 26.4.1 Vanilla server directory containing the exact `server-26.4.1.jar` and an `eula.txt` that records an EULA acceptance. The server is not bundled. Install a local 26.4.1-Fabric profile and Java 25. Then set the test paths:

```powershell
$env:MINEFLAYER_AGENT_TASK_ROOT = 'E:\Mineflayer-QA'
$env:MC_SERVER_JAR_DIR = 'F:\Minecraft\vanilla-26.4.1'
$env:MC_TEST_VERSIONS = '26.4.1'
```

If the Fabric profile does not find Java 25 automatically, create a config with a trusted local `javaPath`:

```powershell
$config = Get-Content -Raw tools/agent-harness/examples/rendered-client-26.4.1.json | ConvertFrom-Json
$config | Add-Member -NotePropertyName javaPath -NotePropertyValue 'C:\Program Files\Java\jdk-25\bin\java.exe' -Force
$configPath = Join-Path $env:MINEFLAYER_AGENT_TASK_ROOT 'rendered-client-local.json'
[System.IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 8), [System.Text.UTF8Encoding]::new($false))
node tools/agent-harness/examples/rendered-client-26.4.1.js --config $configPath --background
```

Background mode creates non-focusable client windows. Input is applied through each client’s Minecraft game-thread handlers; the GUI cursor is per client. Each screenshot comes from the corresponding client framebuffer after a newer frame has rendered. The harness records action IDs, frame sequences, focus state, PNG hashes, and image-comparison results. A stalled background renderer fails the capture instead of activating a window. Minimized-window rendering is not supported by this acceptance claim.

For the API, resource-pack recovery scenario, report fields, and full command options, see [`tools/agent-harness/README.md`](../tools/agent-harness/README.md).

## Verified scope and limits

- Protocol 779 and data version 5141 are covered by the 26.4.1 compatibility and local Vanilla tests.
- The integrated portable bundle passed a clean `npm ci`, lint, TypeScript checks, the internal test suite, and all 154 Agent harness tests.
- The final integrated-source background run passed the chest, item-tooltip slot switch, HUD movement, paired fresh-frame capture, and one-client reconnect cases. All three visual comparisons passed; each screenshot has a JSON sidecar.
- Representative Vanilla regression results are recorded for 26.4, 26.3, and 1.8.8.
- Microsoft online authentication and every third-party server/plugin combination were not tested. PDC values never sent to a client cannot be observed by Mineflayer. Rendered behavior beyond the tested Fabric profile and scene is not implied.
- Desktop foreground stayed on a non-Minecraft process during the final background run. Windows cursor coordinates changed during that run and the change could not be attributed. The bridge and runner do not call global cursor positioning or global keyboard/mouse injection APIs; the evidence does not claim that the desktop cursor stayed fixed when other desktop activity was present.
- The final portable install audit reported 13 dependency advisories (1 low, 5 moderate, 7 high). No automated dependency update was applied.

See the [full Traditional Chinese acceptance report](https://github.com/Misty4119/mineflayer/releases/download/4.40.0/acceptance-26.4.1-rc2-final-20261231.html) for commit IDs, test evidence, screenshots, and remaining boundaries.