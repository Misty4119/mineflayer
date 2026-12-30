# Mineflayer Fabric Client Bridge

This is an opt-in, client-only Fabric mod for isolated Minecraft Java Edition
26.4.1 QA. It exposes a small TCP control surface on 127.0.0.1 so an external
test runner can observe and operate a real client. It does not start a server
or authenticate a Minecraft account.

## Build

Requirements: Java 25 and network access to the official Fabric Maven and
Gradle distribution repositories.
If JAVA_HOME points to an older JDK, set it to the installed JDK 25 before
running the wrapper.

From this directory:

    .\gradlew.bat build

The output mod jar is under build\libs. Building does not start Minecraft.
The module uses the official Fabric 26.4.1 example template versions:

- Minecraft 26.4.1
- Fabric Loader 0.20.1
- Fabric Loom 1.20-SNAPSHOT
- Gradle wrapper 9.9.4
- Java release 25

The mod has no Fabric API dependency. Its client tick and shutdown hooks use a
small client-only mixin shipped in this jar. The Gradle check task inspects the
packaged jar and fails unless metadata dependencies are exactly Fabric Loader,
Minecraft, and Java, and no Fabric API classes are bundled.

## Launch properties

Supply all four JVM properties to an isolated 26.4.1 Fabric client. The port
must be available. The token should be a fresh random base64url value per
client launch, at least 32 characters long. Do not put it in logs or commit it.
outputDir is the absolute per-client run directory used only for bridge
screenshots; the mod creates it if needed.

    -Dmineflayer.clientBridge.port=49152
    -Dmineflayer.clientBridge.token=<fresh-random-base64url-token>
    -Dmineflayer.clientBridge.outputDir=F:\Mineflayer-Development\runs\client-a\screenshots
    -Dmineflayer.clientBridge.clientId=client-a

With none of these properties present, the mod does not open a socket. A
partial property set is rejected. clientId must match
[A-Za-z0-9_-]{1,32}. The bridge binds only IPv4 loopback.

## Wire protocol

Each request uses a new TCP connection to 127.0.0.1:<port>. Send one UTF-8
JSON object terminated by LF, then read one JSON response line. Every request
includes a unique string id, the launch token, and an allowed operation:

    {"id":"r1","token":"<launch-token>","op":"status"}

Successful responses have { "id": "...", "ok": true, "result": { ... } }.
Errors have { "id": "...", "ok": false, "error": { "code": "...", "message": "..." } }.
The bridge never prints or returns the token.

Allowed operations:

| Operation | Arguments | Result |
| --- | --- | --- |
| status | none | clientId, username, connected, server, dimension, position, yaw, pitch, screen, target, contentWidth, contentHeight |
| look | finite yaw, pitch in [-90, 90] | applied yaw, pitch |
| key | key: forward, back, left, right, jump, sprint, sneak; action: press or release | key/action and maximum hold time |
| mouse | x/y content pixels; button: left, right, middle, none; action: move, press, release, click | accepted, x/y, button/action, contentWidth, contentHeight |
| keyboard | key: ENTER, ESCAPE, E, SPACE, TAB, ARROW_LEFT, ARROW_RIGHT; action: press, release, tap | accepted, key/action, maximum hold time |
| interact | none | main-hand interaction result with current crosshair target, or main-hand use when there is no block/entity target |
| attack | none | attacks current entity target or starts breaking current block target |
| closeScreen | none | closes the current screen |
| screenshot | name: basename matching [A-Za-z0-9_-]{1,64} | relativePath, width, height, sha256 |
| quit | none | acknowledges, releases bridge-held keys, then stops the client |

The screenshot operation always adds .png, writes beneath the configured
outputDir, refuses an existing output name, and never accepts a path.
status.target is null on a miss; block targets include coordinates and a
registry id, and entity targets include id, UUID, type, and displayed name.
Server and client data are values exposed by the Minecraft client and do not
include account credentials.

Mouse x/y use the current content framebuffer pixel dimensions reported as
contentWidth/contentHeight. The bridge rejects positions outside those bounds;
Minecraft maps valid content pixels to its scaled GUI coordinates. A runner
should compare these returned dimensions with its configured client resolution
before sending cursor operations.

## Limits and lifecycle

- Request line maximum: 8192 bytes, strict UTF-8, LF terminated.
- Socket read timeout: 3 seconds.
- Client-thread operation deadline: 8 seconds.
- At most 2 active workers and 16 queued requests.
- Movement, keyboard, and mouse presses expire automatically after 30 seconds
  unless released earlier.
- Bridge-held inputs are released when the client leaves its world, on quit,
  and when Fabric signals client shutdown.
- interact and attack use the main hand and the client's current crosshair
  target. Server permissions and plugin behavior can still reject an action.
- The bridge exposes protocol-visible client state. It cannot verify how a
  resource pack, font, or custom item is visually rendered.

This bridge is intended for a per-run isolated QA client and local harness.
It is not an internet-facing service.
