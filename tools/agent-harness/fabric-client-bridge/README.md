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
    -Dmineflayer.clientBridge.backgroundMode=true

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
| status | none | clientId, username, connected, server, dimension, position, yaw, pitch, screen, target, contentWidth, contentHeight, windowActive, nativeWindowFocused, nativeWindowFocusable, backgroundModeEnabled, frameSequence, lastRenderedAtEpochMs, scaledMouse, containerHover, resourcePack |
| settings | none | current FOV, render distance, simulation distance, frame-rate limit, GUI scale, and window resolution |
| look | finite yaw, pitch in [-90, 90] | applied yaw, pitch |
| key | key: forward, back, left, right, jump, sprint, sneak; action: press or release | key/action and maximum hold time |
| mouse | x/y content pixels; button: left, right, middle, none; action: move, press, release, click | accepted, x/y, button/action, contentWidth, contentHeight |
| keyboard | key: ENTER, ESCAPE, E, SPACE, TAB, ARROW_LEFT, ARROW_RIGHT; action: press, release, tap | accepted, key/action, maximum hold time |
| interact | none | main-hand interaction result with current crosshair target, or main-hand use when there is no block/entity target |
| attack | none | attacks current entity target or starts breaking current block target |
| closeScreen | none | closes the current screen |
| screenshot | name: basename matching [A-Za-z0-9_-]{1,64}; minFrameSequence: nonnegative integer | relativePath, width, height, sha256, actionId, minFrameSequence, frameSequence, capturedAtEpochMs, windowActive, nativeWindowFocused, nativeWindowFocusable, backgroundModeEnabled |
| quit | none | acknowledges, releases bridge-held keys, then stops the client |

`settings` is read-only. It snapshots Minecraft's current `Options` values and
the current window screen dimensions on the owning client thread; it does not
read or modify `options.txt`.

The screenshot operation always adds .png, writes beneath the configured
outputDir, refuses an existing output name, and never accepts a path.
It queues the request for the next completed `GameRenderer.render()` frame,
after the GUI and HUD have been drawn. `frameSequence` must be greater than
`minFrameSequence`; the result includes the bridge request ID as `actionId`,
the client focus state, and the capture timestamp. If the client does not
render a later frame within the request deadline, the bridge returns
`render_stalled` and does not try to activate the window.
status.target is null on a miss; block targets include coordinates and a
registry id, and entity targets include id, UUID, type, and displayed name.
Server and client data are values exposed by the Minecraft client and do not
include account credentials.

`status.windowActive` is Minecraft's internal active-window value. The bridge
also reports `nativeWindowFocused` and `nativeWindowFocusable` from SDL window
flags. Background acceptance gates use both SDL values: the native window must
not have input focus and must not be focusable. This distinction matters because
Minecraft's internal value can remain true for a non-focusable background
window. Screenshot replies record the SDL focus flags observed on the render
thread for that captured frame.
`status.frameSequence` monotonically increases once per completed render frame;
`lastRenderedAtEpochMs` is the timestamp of that frame. In background mode the
bridge adds SDL's non-focusable window flag when the native window is created.
Look, movement, keyboard and mouse operations stay inside that client's
Minecraft game-thread handlers. Mouse positions are virtual per-client GUI
coordinates and are not sent to the operating system. The runner does not
request foreground activation, inject global input or capture the desktop.
`status.scaledMouse` reports the current cursor coordinates in GUI units, with
the current GUI width and height. Its `available` flag is false and x/y are
null when the coordinates are outside the GUI or cannot be represented within
the bounded dimensions. `status.containerHover` is available only while a
container screen is open and its slot inspection succeeds. `hoveredSlotIndex`
is null when no slot is under the stored cursor position. `hoveredItemId` is
null when no slot is under the cursor or the slot is empty. `widgetHovered`
reports whether Minecraft's slot widget processed a hover state; this
distinguishes coordinate overlap from delivered GUI hover.
These are read-only snapshots taken on the client thread. They do not by
themselves prove that a tooltip was drawn; screenshot evidence is still needed
for visible tooltip acceptance.

Mouse x/y use the current content framebuffer pixel dimensions reported as
contentWidth/contentHeight. The bridge rejects positions outside those bounds;
Minecraft maps valid content pixels to its scaled GUI coordinates. A runner
should compare these returned dimensions with its configured client resolution
before sending cursor operations.

resourcePack is a read-only snapshot of the current client ResourceManager and
the recent resource-pack protocol events observed by the bridge. Its state is
active when one or more active pack IDs begin with server/, none when the
resource manager is available and no such pack is active, and unknown when
that observation is unavailable. It reports at most 32 active IDs and marks a
truncated list.

`events` contains the newest 32 client-visible events, in sequence order:

- `push`: the server requested a pack; includes its ID and `required` flag.
- `response`: the client sent a resource-pack status, such as `ACCEPTED`,
  `DOWNLOADED`, `SUCCESSFULLY_LOADED`, `DECLINED`, `FAILED_DOWNLOAD`,
  `INVALID_URL`, `FAILED_RELOAD`, or `DISCARDED`.
- `pop`: the server requested removal; `id` is null when the server removed
  all server packs.

`eventHistoryAvailable`, `eventHistoryLimit`, and `eventHistoryDropped`
describe the bounded event buffer. A `pop` event means removal was requested;
confirm removal by observing that the corresponding ID is no longer in
`activeServerPackIds`. The bridge does not retain or return pack URLs or
hashes. In 26.4.1, a server-directed pop does not itself send `DISCARDED`; that
status is reserved for client-side discard outcomes. ResourceManager state
proves which packs are active, while response events report the client
protocol status; neither claims visual correctness without screenshot
evidence.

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
- background mode only covers unfocused windows that continue to render. A
  minimized-window rendering guarantee has not been established; a stalled
  renderer produces an explicit error with no focus fallback.
- The bridge exposes protocol-visible client state. It cannot verify how a
  resource pack, font, or custom item is visually rendered.

This bridge is intended for a per-run isolated QA client and local harness.
It is not an internet-facing service.
