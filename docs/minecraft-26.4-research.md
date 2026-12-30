# Minecraft Java 26.4 and 26.4.1 support record

Updated: 2026-12-29. This record describes the isolated source-tree upgrade work. It is not a published npm release.

## Target versions and evidence boundary

| Release | Protocol | Data version | Status |
|---|---:|---:|---|
| 26.3 | 777 | 5023 | Existing compatibility baseline; regression suite included |
| 26.4 | 778 | 5136 | Data and protocol compatibility included |
| 26.4.1 | 779 | 5141 | Requested native target; tested against official Vanilla |

Mojang published 26.4.1 as a Java Edition patch release on 2026-12-17. Its protocol and data-version identifiers differ from 26.4, so this work retains release-specific registry, protocol, and server checks. Sources: [Mojang 26.4.1 notes](https://www.minecraft.net/en-us/article/minecraft-java-edition-26-4-1), [Mojang 26.4 notes](https://www.minecraft.net/en-us/article/minecraft-java-edition-26-4), and the [PrismarineJS protocol/data-version map](https://github.com/PrismarineJS/minecraft-data/blob/master/data/pc/common/protocolVersions.json).

The source tree now declares Mineflayer `4.40.0` for the Misty4119 Fork GitHub Release. This is not an npm publication; use the attached portable bundle to install this Fork's locked local dependencies. See `minecraft-26.4.1-release-4.40.0.md` for final release tests and client-rendered evidence. Online Microsoft authentication and visual behavior outside the recorded scenes were not tested.

## Cross-project changes

The isolated feature branches use `feature/minecraft-26.4.1` and are stored under `F:\Mineflayer-Development\worktrees`:

- `minecraft-data`: generated 26.4 and 26.4.1 data and protocol/data-version mappings.
- `node-minecraft-protocol`: protocol 778/779 negotiation and codecs, plus action-bar packet normalization.
- `prismarine-chunk`: block-resolution biome palettes and light/biome update support.
- `prismarine-item`: 26.4.1 item component hashing and registry resolution.
- `prismarine-windows`: updated menu IDs and window definitions.
- `prismarine-physics`: 26.4 movement and server-granted flight behavior.
- `mineflayer`: exact tested-version gates, actions and sequences, world/entity/time models, inventory comparisons, events, and TypeScript declarations.

The 26.4.1 feature metadata distinguishes the elytra entity-action name change: protocol 779 uses `start_fall_flying`; 26.3 and earlier protocol families retain their expected numeric or `start_elytra_flying` forms. Regression tests encode and decode the version-specific sprint, sneak, and flight actions.

The exact final source commits, dependency topology, and reproducible commands are listed in `F:\Mineflayer-Development\reports\acceptance-26.4.1.html` and `F:\Mineflayer-Development\reports\status-26.4.1.md`.

## Protocol and data notes

Mojang's 26.4 release notes describe connection-option negotiation for login encryption/compression, a Configuration-phase `minecraft:mod_list` payload, longer handshake host data with URI-style query properties, transfer target properties, and full-precision head rotation. Host query properties are unencrypted; credentials and tokens must not be placed there.

The local data and protocol fixtures target the exact 26.4 and 26.4.1 tuples. Codec and regression tests exercise the schema, while a successful handshake is treated only as connection evidence, not as proof of gameplay or generated-data coverage.

## Validation summary

The final source-tree evidence recorded on 2026-12-29 includes:

- Mineflayer lint and the public TypeScript contract check (`npx tsc --noEmit --skipLibCheck -p tsconfig.json`) passed. The unskipped root-config check reports errors in transitive dependency declarations; this boundary is captured in the HTML report.
- The combined internal, gameplay, protocol-resource-limit, 26.3 regression, and 26.4/26.4.1 compatibility run completed with 973 passing, 77 pending, and 0 failing tests.
- The final `node-minecraft-protocol` package suite completed with 7,349 passing, 79 pending, and 0 failing tests; lint passed. The suite covers 26.4.1 login-option rejection without credentials, bundle packet decoding, and the supported older protocol matrix.
- The `prismarine-chunk` package suite completed with 402 passing and 0 failing tests; lint passed. This includes 26.4.1 Java chunk, palette, light-mask, fluid-count, and oversized-palette cases, plus the Bedrock fixture matrix.
- The `prismarine-item` package suite and TypeScript check completed with 304 passing and 0 failing tests; lint passed. The 26.4.1 component-hash, registry, and full-width custom-data cases passed.
- The `prismarine-physics` package suite completed with 59 passing and 0 failing tests; lint passed. It covers the 26.4 movement paths and server-granted flight while retaining 26.2/26.3 regression cases.
- The `prismarine-windows` package suite completed with 29 passing, 1 pending, and 0 failing tests; lint passed. The 26.4/26.4.1 native menu IDs, component-preserving slot operations, and custom-data split/merge cases passed.
- The exact 26.4.1 offline Vanilla external suite completed with 63 passing, 0 pending, and 0 failing tests. The shared fixture reset clears control state and stale velocity between cases so the elytra-to-enchanting sequence starts from a stable state.
- `minecraft-data` completed with 1,977 passing and 1 pending test.
- A clean `npm ci` completed from the final Mineflayer master worktree. `npm ls` and runtime resolution checks found the local file packages, protocol 779/data version 5141, and SHA-256 comparisons matched selected installed package files to their final source worktrees. npm reported 23 dependency audit findings (1 low, 13 moderate, 8 high, 1 critical); no automated audit fix was run.
- Paper 26.4.1 build 94 beta and Canvas 26.4.1 build 1073 beta both passed the plugin fixture's protocol-visible acceptance checks. These are results for those exact beta builds, not all Paper/Canvas releases.
- The five-minute, three-bot Vanilla stability run lasted 300,007 ms with 3 controlled reconnects, 19 samples, and 0 errors. Mineflayer heap increased by 32,689,824 bytes (31.2 MiB); bot listener counts stayed at 24 and world listener counts at 3 in first/last samples. The Node process used 11.453 s user plus 2.609 s system CPU. The server process had 23 telemetry samples, 30.92 s CPU growth, 1,056.4–1,156.4 MiB working set, and 1,355.3–1,422.9 MiB private memory.
- The main-branch Paper 26.4.1 build 94 beta and Canvas build 1073 beta plugin fixture runs both emitted a JSON `PASS` record across the protocol-visible acceptance checks.

The final HTML report has the detailed matrix, exact per-repository commit IDs, commands, numeric measurements, and items that remain unverified. No test result is inferred from a version string or a successful login alone.

## Plugin automation and observation limits

The Paper test plugin and Mineflayer driver check client-visible custom item components and metadata, GUI slot updates and cancelled left/right/shift clicks, plugin-message round trips, Adventure text and HUD events, scoreboard, bossbar, player-list header/footer, Display entities, and Interaction entity activation. The fixture also exercises the resource-pack request and client status packets using a deterministic UUID and a non-routable `example.invalid` URL; it does not fetch or render a pack.

Mineflayer can expose data sent by a server. A headless protocol client cannot verify rendered textures, font shaping, custom-model appearance, pixel layout, or GUI visual composition. PDC values not serialized to the client are not observable through Mineflayer. Those claims require a real Minecraft client and are marked unverified.

## Server test assets

The isolated official Vanilla 26.4.1 server JAR was downloaded from Mojang's [server download page](https://www.minecraft.net/en-us/download/server) after the user accepted the Minecraft EULA for this local test server. It matched the official manifest SHA-1 `20079a472e74225dc17f924ae69eb7710b372f58` and measured 64,187,408 bytes. Test servers were loopback-only, offline-mode, and used disposable worlds.

Paper 26.4.1 build 94 and Canvas 26.4.1 build 1073 are beta builds used only as compatibility probes. Paper's release channel warns that beta builds may contain bugs and should not be used in production; see [Paper downloads](https://papermc.io/downloads/paper) and [download service documentation](https://docs.papermc.io/misc/downloads-service/). Canvas build metadata is available through its [official downloads](https://canvasmc.io/downloads/canvas) and [REST API documentation](https://docs.canvasmc.io/canvas/developers/rest-api/).
