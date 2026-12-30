package org.prismarinejs.mineflayer.clientbridge;

import com.google.gson.JsonElement;
import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.google.gson.JsonParser;
import com.google.gson.JsonSyntaxException;
import com.mojang.blaze3d.platform.InputConstants;
import com.mojang.blaze3d.platform.NativeImage;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Screenshot;
import net.minecraft.client.gui.components.inventory.SlotWidget;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.client.input.KeyEvent;
import net.minecraft.client.input.MouseButtonInfo;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;
import org.lwjgl.sdl.SDLVideo;
import org.prismarinejs.mineflayer.clientbridge.mixin.AbstractContainerScreenInvoker;

import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStreamWriter;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.EnumMap;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/** Bounded one-request-per-connection JSON control service for a local QA client. */
final class ClientBridgeServer implements AutoCloseable {
    private static final int MAX_REQUEST_BYTES = 8 * 1024;
    private static final int SOCKET_READ_TIMEOUT_MS = 3_000;
    private static final long CLIENT_ACTION_TIMEOUT_SECONDS = 8;
    private static final long MAX_KEY_HOLD_NANOS = TimeUnit.SECONDS.toNanos(30);
    private static final int MAX_ID_LENGTH = 128;
    private static final int MAX_ACTIVE_SERVER_PACK_IDS = 32;
    private static final int MAX_STATUS_GUI_DIMENSION = 32_768;
    private static final int MAX_STATUS_SLOT_INDEX = 65_535;
    private static final int MAX_STATUS_ITEM_ID_LENGTH = 128;
    private static final int MAX_RESOURCE_PACK_EVENTS = 32;
    private static final String SCREENSHOT_NAME_REGEX = "[A-Za-z0-9_-]{1,64}";

    private final int port;
    private final byte[] expectedToken;
    private final String clientId;
    private final Path screenshotDirectory;
    private final ServerSocket serverSocket = createServerSocket();
    private final ExecutorService workers = new ThreadPoolExecutor(
            2, 2, 0L, TimeUnit.MILLISECONDS,
            new ArrayBlockingQueue<>(16),
            runnable -> {
                Thread thread = new Thread(runnable, "mineflayer-client-bridge-worker");
                thread.setDaemon(true);
                return thread;
            }
    );
    private final Set<Socket> activeSockets = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private final Map<ControlKey, Long> heldUntil = new EnumMap<>(ControlKey.class);
    private final Map<KeyboardKey, Long> heldKeyboardUntil = new EnumMap<>(KeyboardKey.class);
    private final Map<Integer, Long> heldMouseUntil = new java.util.HashMap<>();
    private final ArrayDeque<ResourcePackEvent> resourcePackEvents = new ArrayDeque<>();
    private final ConcurrentLinkedQueue<PendingScreenshot> pendingScreenshots = new ConcurrentLinkedQueue<>();
    private final AtomicLong renderFrameSequence = new AtomicLong();
    private final AtomicBoolean closed = new AtomicBoolean();
    private volatile boolean connectedLastTick;
    private volatile long lastRenderedAtEpochMs;
    private long resourcePackEventSequence;
    private long resourcePackEventDroppedCount;
    private Thread acceptThread;

    private static ServerSocket createServerSocket() {
        try {
            return new ServerSocket();
        } catch (IOException exception) {
            throw new IllegalStateException("Could not create the bridge socket", exception);
        }
    }

    ClientBridgeServer(int port, String token, String clientId, Path outputDirectory) {
        if (port < 1 || port > 65_535) {
            throw new IllegalArgumentException("Bridge port must be in the range 1..65535");
        }
        if (token.length() < 32 || token.length() > 256 || !token.matches("[A-Za-z0-9_-]+")) {
            throw new IllegalArgumentException("Bridge token must be a 32..256 character base64url value");
        }
        if (!clientId.matches("[A-Za-z0-9_-]{1,32}")) {
            throw new IllegalArgumentException("Bridge clientId must match [A-Za-z0-9_-]{1,32}");
        }
        if (!outputDirectory.isAbsolute()) {
            throw new IllegalArgumentException("Bridge outputDir must be absolute");
        }

        this.port = port;
        this.expectedToken = token.getBytes(StandardCharsets.UTF_8);
        this.clientId = clientId;
        try {
            Files.createDirectories(outputDirectory);
            this.screenshotDirectory = outputDirectory.toRealPath();
            if (!Files.isDirectory(this.screenshotDirectory)) {
                throw new IllegalArgumentException("Bridge outputDir must resolve to a directory");
            }
        } catch (IOException exception) {
            throw new IllegalArgumentException("Bridge outputDir could not be prepared", exception);
        }
    }

    void start() {
        try {
            serverSocket.setReuseAddress(false);
            serverSocket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 8);
            serverSocket.setSoTimeout(500);
        } catch (IOException exception) {
            close();
            throw new IllegalStateException("Bridge could not bind the requested loopback port", exception);
        }

        acceptThread = new Thread(this::acceptLoop, "mineflayer-client-bridge-accept-" + clientId);
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    private void acceptLoop() {
        while (!closed.get()) {
            Socket socket = null;
            try {
                socket = serverSocket.accept();
                socket.setSoTimeout(SOCKET_READ_TIMEOUT_MS);
                socket.setTcpNoDelay(true);
                activeSockets.add(socket);
                Socket accepted = socket;
                workers.execute(() -> serve(accepted));
            } catch (java.net.SocketTimeoutException ignored) {
                // Periodically observe shutdown without a busy loop.
            } catch (java.util.concurrent.RejectedExecutionException overloaded) {
                if (socket != null) {
                    activeSockets.remove(socket);
                    sendErrorAndClose(socket, null, "busy", "Bridge request capacity is full");
                }
            } catch (IOException exception) {
                if (!closed.get()) {
                    close();
                }
            }
        }
    }

    private void serve(Socket socket) {
        String id = null;
        boolean authenticated = false;
        try {
            String line = readRequestLine(socket.getInputStream());
            JsonObject request;
            try {
                JsonElement parsed = JsonParser.parseString(line);
                if (!parsed.isJsonObject()) {
                    throw new BridgeException("invalid_request", "Request must be a JSON object");
                }
                request = parsed.getAsJsonObject();
            } catch (JsonSyntaxException exception) {
                throw new BridgeException("invalid_json", "Request is not valid JSON");
            }

            id = requireString(request, "id", MAX_ID_LENGTH);
            String suppliedToken = requireString(request, "token", 256);
            if (!MessageDigest.isEqual(expectedToken, suppliedToken.getBytes(StandardCharsets.UTF_8))) {
                throw new BridgeException("unauthorized", "Bridge token was rejected");
            }
            authenticated = true;
            String operation = requireString(request, "op", 32);
            Dispatch dispatch = dispatch(operation, request);
            JsonObject result = dispatch.result();
            result.addProperty("actionId", id);
            result.addProperty("clientFrameSequence", renderFrameSequence.get());
            result.addProperty("completedAtEpochMs", System.currentTimeMillis());
            JsonObject windowState = onClientThread(this::windowState);
            for (Map.Entry<String, JsonElement> entry : windowState.entrySet()) {
                if (!result.has(entry.getKey())) result.add(entry.getKey(), entry.getValue());
            }
            writeJson(socket, success(id, result));
            if (dispatch.stopAfterResponse()) {
                Minecraft.getInstance().execute(() -> {
                    releaseAllInputs();
                    Minecraft.getInstance().stop();
                });
            }
        } catch (BridgeException exception) {
            if (authenticated) {
                releaseAllInputsSafely();
            }
            sendError(socket, id, exception.code(), exception.getMessage());
        } catch (IOException | RuntimeException exception) {
            if (authenticated) {
                releaseAllInputsSafely();
            }
            sendError(socket, id, "internal_error", "Bridge operation failed");
        } finally {
            activeSockets.remove(socket);
            try {
                socket.close();
            } catch (IOException ignored) {
                // Request socket is already finished.
            }
        }
    }

    private Dispatch dispatch(String operation, JsonObject request) throws BridgeException {
        return switch (operation) {
            case "status" -> new Dispatch(onClientThread(this::status), false);
            case "settings" -> new Dispatch(onClientThread(this::settings), false);
            case "look" -> new Dispatch(onClientThread(() -> look(request)), false);
            case "key" -> new Dispatch(onClientThread(() -> key(request)), false);
            case "mouse" -> new Dispatch(onClientThread(() -> mouse(request)), false);
            case "keyboard" -> new Dispatch(onClientThread(() -> keyboard(request)), false);
            case "interact" -> new Dispatch(onClientThread(this::interact), false);
            case "attack" -> new Dispatch(onClientThread(this::attack), false);
            case "closeScreen" -> new Dispatch(onClientThread(this::closeScreen), false);
            case "screenshot" -> new Dispatch(screenshot(request), false);
            case "quit" -> new Dispatch(onClientThread(this::quit), true);
            default -> throw new BridgeException("unknown_op", "Operation is not allowed");
        };
    }

    private JsonObject status() {
        Minecraft minecraft = Minecraft.getInstance();
        var player = minecraft.player;
        var level = minecraft.level;
        boolean connected = player != null && level != null;
        JsonObject result = new JsonObject();
        result.addProperty("clientId", clientId);
        result.addProperty("username", connected ? bounded(player.getName().getString(), 64) : null);
        result.addProperty("connected", connected);
        ServerData server = minecraft.getCurrentServer();
        result.addProperty("server", server == null ? null : bounded(server.ip, 256));
        result.addProperty("dimension", connected ? level.dimension().identifier().toString() : (String) null);
        result.addProperty("contentWidth", minecraft.getWindow().getScreenWidth());
        result.addProperty("contentHeight", minecraft.getWindow().getScreenHeight());
        result.addProperty("windowActive", minecraft.isWindowActive());
        addWindowState(result, minecraft);
        result.addProperty("frameSequence", renderFrameSequence.get());
        result.addProperty("lastRenderedAtEpochMs", lastRenderedAtEpochMs);
        result.add("scaledMouse", scaledMouseState(minecraft));
        result.add("containerHover", containerHoverState(minecraft));

        if (connected) {
            JsonObject position = new JsonObject();
            position.addProperty("x", player.getX());
            position.addProperty("y", player.getY());
            position.addProperty("z", player.getZ());
            result.add("position", position);
            result.addProperty("yaw", player.getYRot());
            result.addProperty("pitch", player.getXRot());
        } else {
            result.add("position", JsonNull.INSTANCE);
            result.add("yaw", JsonNull.INSTANCE);
            result.add("pitch", JsonNull.INSTANCE);
        }

        var screen = minecraft.gui.screen();
        result.addProperty("screen", screen == null
                ? null
                : bounded(screen.getClass().getName(), 256));
        result.addProperty("screenTitle", screen == null ? null : bounded(screen.getTitle().getString(), 256));
        result.add("target", connected ? target(minecraft) : JsonNull.INSTANCE);
        result.add("resourcePack", resourcePackState(minecraft));
        return result;
    }

    private JsonObject windowState() {
        return windowState(Minecraft.getInstance()).json();
    }

    private static WindowState windowState(Minecraft minecraft) {
        long flags = SDLVideo.SDL_GetWindowFlags(minecraft.getWindow().handle());
        return new WindowState(
                minecraft.isWindowActive(),
                (flags & SDLVideo.SDL_WINDOW_INPUT_FOCUS) != 0,
                (flags & SDLVideo.SDL_WINDOW_NOT_FOCUSABLE) == 0,
                Boolean.getBoolean("mineflayer.clientBridge.backgroundMode")
        );
    }

    private static void addWindowState(JsonObject target, Minecraft minecraft) {
        WindowState state = windowState(minecraft);
        target.addProperty("windowActive", state.windowActive());
        target.addProperty("nativeWindowFocused", state.nativeWindowFocused());
        target.addProperty("nativeWindowFocusable", state.nativeWindowFocusable());
        target.addProperty("backgroundModeEnabled", state.backgroundModeEnabled());
    }

    private JsonObject settings() {
        Minecraft minecraft = Minecraft.getInstance();
        var window = minecraft.getWindow();
        JsonObject result = new JsonObject();
        result.addProperty("fov", minecraft.options.fov().get());
        result.addProperty("renderDistance", minecraft.options.renderDistance().get());
        result.addProperty("simulationDistance", minecraft.options.simulationDistance().get());
        result.addProperty("maxFps", minecraft.options.framerateLimit().get());
        result.addProperty("guiScale", minecraft.options.guiScale().get());
        JsonObject windowResolution = new JsonObject();
        windowResolution.addProperty("width", window.getScreenWidth());
        windowResolution.addProperty("height", window.getScreenHeight());
        result.add("windowResolution", windowResolution);
        return result;
    }

    private JsonObject scaledMouseState(Minecraft minecraft) {
        var window = minecraft.getWindow();
        int guiWidth = window.getGuiScaledWidth();
        int guiHeight = window.getGuiScaledHeight();
        boolean validDimensions = guiWidth > 0 && guiHeight > 0
                && guiWidth <= MAX_STATUS_GUI_DIMENSION
                && guiHeight <= MAX_STATUS_GUI_DIMENSION;
        double x = minecraft.mouseHandler.getScaledXPos(window);
        double y = minecraft.mouseHandler.getScaledYPos(window);
        boolean validPosition = validDimensions && Double.isFinite(x) && Double.isFinite(y)
                && x >= 0.0 && y >= 0.0 && x < guiWidth && y < guiHeight;

        JsonObject result = new JsonObject();
        result.addProperty("available", validPosition);
        result.addProperty("guiWidth", validDimensions ? guiWidth : null);
        result.addProperty("guiHeight", validDimensions ? guiHeight : null);
        result.add("x", validPosition ? new JsonPrimitive(x) : JsonNull.INSTANCE);
        result.add("y", validPosition ? new JsonPrimitive(y) : JsonNull.INSTANCE);
        return result;
    }

    private JsonObject containerHoverState(Minecraft minecraft) {
        JsonObject result = new JsonObject();
        result.add("hoveredSlotIndex", JsonNull.INSTANCE);
        result.add("hoveredItemId", JsonNull.INSTANCE);
        result.add("widgetHovered", JsonNull.INSTANCE);

        var screen = minecraft.gui.screen();
        if (!(screen instanceof AbstractContainerScreen<?> containerScreen)) {
            result.addProperty("available", false);
            result.addProperty("reason", screen == null ? "no_screen" : "not_container_screen");
            return result;
        }

        try {
            SlotWidget hoveredWidget = ((AbstractContainerScreenInvoker) (Object) containerScreen)
                    .mineflayerBridge$getHoveredSlot();
            result.addProperty("available", true);
            if (hoveredWidget == null) {
                return result;
            }

            Slot slot = hoveredWidget.slot();
            if (slot == null || slot.index < 0 || slot.index > MAX_STATUS_SLOT_INDEX) {
                result.addProperty("available", false);
                result.addProperty("reason", "slot_index_out_of_range");
                return result;
            }

            result.addProperty("hoveredSlotIndex", slot.index);
            result.addProperty("widgetHovered", hoveredWidget.isHovered());
            ItemStack item = slot.getItem();
            if (!item.isEmpty()) {
                var itemId = BuiltInRegistries.ITEM.getKey(item.getItem());
                if (itemId != null) {
                    result.addProperty("hoveredItemId", bounded(itemId.toString(), MAX_STATUS_ITEM_ID_LENGTH));
                }
            }
        } catch (RuntimeException exception) {
            result.addProperty("available", false);
            result.addProperty("reason", "inspection_unavailable");
            result.add("hoveredSlotIndex", JsonNull.INSTANCE);
            result.add("hoveredItemId", JsonNull.INSTANCE);
            result.add("widgetHovered", JsonNull.INSTANCE);
        }
        return result;
    }

    private JsonObject resourcePackState(Minecraft minecraft) {
        JsonObject result = new JsonObject();
        result.addProperty("source", "client_resource_manager");
        JsonArray activeServerPackIds = new JsonArray();
        result.add("activeServerPackIds", activeServerPackIds);

        try {
            var resourceManager = minecraft.getResourceManager();
            if (resourceManager == null) {
                result.addProperty("state", "unknown");
                result.addProperty("observationAvailable", false);
                result.add("reportedActiveServerPackIdCount", JsonNull.INSTANCE);
                result.add("activeServerPackIdsTruncated", JsonNull.INSTANCE);
                appendResourcePackEventHistory(result);
                return result;
            }

            var observedIds = resourceManager.listPacks()
                    .map(pack -> pack.packId())
                    .filter(packId -> packId != null && packId.startsWith("server/"))
                    .distinct()
                    .sorted()
                    .limit(MAX_ACTIVE_SERVER_PACK_IDS + 1L)
                    .toList();
            boolean truncated = observedIds.size() > MAX_ACTIVE_SERVER_PACK_IDS;
            int reportedCount = Math.min(observedIds.size(), MAX_ACTIVE_SERVER_PACK_IDS);
            for (int index = 0; index < reportedCount; index++) {
                activeServerPackIds.add(observedIds.get(index));
            }

            result.addProperty("state", reportedCount > 0 ? "active" : "none");
            result.addProperty("observationAvailable", true);
            result.addProperty("reportedActiveServerPackIdCount", reportedCount);
            result.addProperty("activeServerPackIdsTruncated", truncated);
        } catch (RuntimeException exception) {
            result.addProperty("state", "unknown");
            result.addProperty("observationAvailable", false);
            result.add("reportedActiveServerPackIdCount", JsonNull.INSTANCE);
            result.add("activeServerPackIdsTruncated", JsonNull.INSTANCE);
        }
        appendResourcePackEventHistory(result);
        return result;
    }

    void recordResourcePackPush(UUID id, boolean required) {
        recordResourcePackEvent("push", id, required, null);
    }

    void recordResourcePackPop(UUID id) {
        recordResourcePackEvent("pop", id, null, null);
    }

    void recordResourcePackResponse(UUID id, String action) {
        recordResourcePackEvent("response", id, null, action);
    }

    private void recordResourcePackEvent(String type, UUID id, Boolean required, String status) {
        synchronized (resourcePackEvents) {
            if (resourcePackEvents.size() == MAX_RESOURCE_PACK_EVENTS) {
                resourcePackEvents.removeFirst();
                resourcePackEventDroppedCount++;
            }
            resourcePackEvents.addLast(new ResourcePackEvent(
                    ++resourcePackEventSequence,
                    Instant.now().toEpochMilli(),
                    type,
                    id == null ? null : id.toString(),
                    required,
                    status
            ));
        }
    }

    private void appendResourcePackEventHistory(JsonObject result) {
        JsonArray events = new JsonArray();
        synchronized (resourcePackEvents) {
            for (ResourcePackEvent event : resourcePackEvents) {
                JsonObject entry = new JsonObject();
                entry.addProperty("sequence", event.sequence());
                entry.addProperty("atEpochMs", event.atEpochMs());
                entry.addProperty("type", event.type());
                entry.addProperty("id", event.id());
                entry.addProperty("required", event.required());
                entry.addProperty("status", event.status());
                events.add(entry);
            }
            result.addProperty("eventHistoryAvailable", true);
            result.addProperty("eventHistoryLimit", MAX_RESOURCE_PACK_EVENTS);
            result.addProperty("eventHistoryDropped", resourcePackEventDroppedCount);
        }
        result.add("events", events);
    }

    private record ResourcePackEvent(
            long sequence,
            long atEpochMs,
            String type,
            String id,
            Boolean required,
            String status
    ) {}

    private JsonElement target(Minecraft minecraft) {
        HitResult hit = minecraft.hitResult;
        if (hit == null || hit.getType() == HitResult.Type.MISS) {
            return JsonNull.INSTANCE;
        }
        JsonObject target = new JsonObject();
        target.addProperty("type", hit.getType().name().toLowerCase(Locale.ROOT));
        if (hit instanceof BlockHitResult blockHit && minecraft.level != null) {
            var position = blockHit.getBlockPos();
            target.addProperty("x", position.getX());
            target.addProperty("y", position.getY());
            target.addProperty("z", position.getZ());
            target.addProperty("block", BuiltInRegistries.BLOCK.getKey(minecraft.level.getBlockState(position).getBlock()).toString());
        } else if (hit instanceof EntityHitResult entityHit) {
            Entity entity = entityHit.getEntity();
            target.addProperty("entityId", entity.getId());
            target.addProperty("uuid", entity.getUUID().toString());
            target.addProperty("entityType", BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString());
            target.addProperty("name", bounded(entity.getName().getString(), 256));
        }
        return target;
    }

    private JsonObject look(JsonObject request) throws BridgeException {
        double yaw = requireNumber(request, "yaw");
        double pitch = requireNumber(request, "pitch");
        if (pitch < -90.0 || pitch > 90.0) {
            throw new BridgeException("invalid_argument", "pitch must be between -90 and 90");
        }
        Minecraft minecraft = requirePlayer();
        minecraft.player.setYRot((float) yaw);
        minecraft.player.setXRot((float) pitch);
        JsonObject result = new JsonObject();
        result.addProperty("yaw", minecraft.player.getYRot());
        result.addProperty("pitch", minecraft.player.getXRot());
        return result;
    }

    private JsonObject key(JsonObject request) throws BridgeException {
        String keyName = requireString(request, "key", 16);
        String action = requireString(request, "action", 16);
        ControlKey key;
        try {
            key = ControlKey.valueOf(keyName.toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new BridgeException("invalid_argument", "key is not allowed");
        }
        if (!action.equals("press") && !action.equals("release")) {
            throw new BridgeException("invalid_argument", "action must be press or release");
        }

        Minecraft minecraft = Minecraft.getInstance();
        KeyMapping mapping = key.mapping(minecraft);
        if (action.equals("press")) {
            requirePlayer();
            mapping.setDown(true);
            heldUntil.put(key, System.nanoTime() + MAX_KEY_HOLD_NANOS);
        } else {
            mapping.setDown(false);
            heldUntil.remove(key);
        }
        JsonObject result = new JsonObject();
        result.addProperty("key", keyName);
        result.addProperty("action", action);
        result.addProperty("maxHoldMs", action.equals("press") ? 30_000 : 0);
        return result;
    }

    private JsonObject mouse(JsonObject request) throws BridgeException {
        double x = requireNumber(request, "x");
        double y = requireNumber(request, "y");
        String buttonName = requireString(request, "button", 16);
        String action = requireString(request, "action", 16);
        Minecraft minecraft = Minecraft.getInstance();
        var window = minecraft.getWindow();
        int width = window.getScreenWidth();
        int height = window.getScreenHeight();
        if (x < 0 || y < 0 || x >= width || y >= height) {
            throw new BridgeException("invalid_argument", "mouse coordinates are outside the current content area");
        }
        if (!Set.of("move", "press", "release", "click").contains(action)) {
            throw new BridgeException("invalid_argument", "mouse action is not allowed");
        }

        MouseButton button;
        try {
            button = MouseButton.valueOf(buttonName.toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new BridgeException("invalid_argument", "mouse button is not allowed");
        }
        if (action.equals("move") != (button == MouseButton.NONE)) {
            throw new BridgeException("invalid_argument", "move uses button none; press/release/click require a button");
        }

        minecraft.mouseHandler.onMove(window.handle(), x, y, 0, 0);
        if (button != MouseButton.NONE) {
            MouseButtonInfo info = new MouseButtonInfo(button.code, 0);
            switch (action) {
                case "press" -> {
                    minecraft.mouseHandler.onButton(window.handle(), info, InputConstants.PRESS);
                    heldMouseUntil.put(button.code, System.nanoTime() + MAX_KEY_HOLD_NANOS);
                }
                case "release" -> {
                    minecraft.mouseHandler.onButton(window.handle(), info, InputConstants.RELEASE);
                    heldMouseUntil.remove(button.code);
                }
                case "click" -> {
                    minecraft.mouseHandler.onButton(window.handle(), info, InputConstants.PRESS);
                    minecraft.mouseHandler.onButton(window.handle(), info, InputConstants.RELEASE);
                }
                default -> throw new BridgeException("invalid_argument", "mouse action is not allowed");
            }
        }

        JsonObject result = new JsonObject();
        result.addProperty("accepted", true);
        result.addProperty("x", x);
        result.addProperty("y", y);
        result.addProperty("button", buttonName);
        result.addProperty("action", action);
        result.addProperty("contentWidth", width);
        result.addProperty("contentHeight", height);
        return result;
    }

    private JsonObject keyboard(JsonObject request) throws BridgeException {
        String keyName = requireString(request, "key", 24);
        String action = requireString(request, "action", 16);
        KeyboardKey key;
        try {
            key = KeyboardKey.valueOf(keyName.toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new BridgeException("invalid_argument", "keyboard key is not allowed");
        }
        if (!Set.of("press", "release", "tap").contains(action)) {
            throw new BridgeException("invalid_argument", "keyboard action is not allowed");
        }

        if (action.equals("press")) {
            sendKeyboard(key, InputConstants.PRESS);
            heldKeyboardUntil.put(key, System.nanoTime() + MAX_KEY_HOLD_NANOS);
        } else if (action.equals("release")) {
            sendKeyboard(key, InputConstants.RELEASE);
            heldKeyboardUntil.remove(key);
        } else {
            sendKeyboard(key, InputConstants.PRESS);
            sendKeyboard(key, InputConstants.RELEASE);
        }
        JsonObject result = new JsonObject();
        result.addProperty("accepted", true);
        result.addProperty("key", keyName.toUpperCase(Locale.ROOT));
        result.addProperty("action", action);
        result.addProperty("maxHoldMs", action.equals("press") ? 30_000 : 0);
        return result;
    }

    private static void sendKeyboard(KeyboardKey key, int action) {
        Minecraft minecraft = Minecraft.getInstance();
        minecraft.keyboardHandler.keyPress(
                minecraft.getWindow().handle(),
                action,
                new KeyEvent(key.scanCode, key.keyCode, 0, false));
    }

    private JsonObject interact() throws BridgeException {
        Minecraft minecraft = requirePlayer();
        if (minecraft.gameMode == null) {
            throw new BridgeException("not_ready", "Client interaction manager is unavailable");
        }

        String result;
        if (minecraft.hitResult instanceof BlockHitResult blockHit) {
            result = minecraft.gameMode.useItemOn(minecraft.player, InteractionHand.MAIN_HAND, blockHit).toString();
        } else if (minecraft.hitResult instanceof EntityHitResult entityHit) {
            result = minecraft.gameMode.interact(
                    minecraft.player, entityHit.getEntity(), entityHit, InteractionHand.MAIN_HAND).toString();
        } else {
            result = minecraft.gameMode.useItem(minecraft.player, InteractionHand.MAIN_HAND).toString();
        }
        JsonObject response = new JsonObject();
        response.addProperty("result", result);
        return response;
    }

    private JsonObject attack() throws BridgeException {
        Minecraft minecraft = requirePlayer();
        if (minecraft.gameMode == null) {
            throw new BridgeException("not_ready", "Client interaction manager is unavailable");
        }
        JsonObject response = new JsonObject();
        if (minecraft.hitResult instanceof EntityHitResult entityHit) {
            minecraft.gameMode.attack(minecraft.player, entityHit.getEntity());
            response.addProperty("target", "entity");
            response.addProperty("accepted", true);
        } else if (minecraft.hitResult instanceof BlockHitResult blockHit) {
            boolean accepted = minecraft.gameMode.startDestroyBlock(blockHit.getBlockPos(), blockHit.getDirection());
            response.addProperty("target", "block");
            response.addProperty("accepted", accepted);
        } else {
            response.addProperty("target", "none");
            response.addProperty("accepted", false);
        }
        return response;
    }

    private JsonObject closeScreen() {
        Minecraft.getInstance().setScreenAndShow(null);
        JsonObject response = new JsonObject();
        response.addProperty("closed", true);
        return response;
    }

    private JsonObject screenshot(JsonObject request) throws BridgeException {
        String name = requireString(request, "name", 64);
        if (!name.matches(SCREENSHOT_NAME_REGEX)) {
            throw new BridgeException("invalid_argument", "screenshot name must match [A-Za-z0-9_-]{1,64}");
        }
        long minFrameSequence = requireFrameSequence(request, "minFrameSequence");
        if (pendingScreenshots.size() >= 8) {
            throw new BridgeException("busy", "Screenshot queue is full");
        }
        CompletableFuture<RenderedScreenshot> imageFuture = new CompletableFuture<>();
        PendingScreenshot pending = new PendingScreenshot(imageFuture, minFrameSequence);
        if (closed.get()) throw new BridgeException("stopping", "Client bridge is stopping");
        pendingScreenshots.add(pending);

        RenderedScreenshot rendered;
        try {
            rendered = imageFuture.get(CLIENT_ACTION_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (TimeoutException exception) {
            pendingScreenshots.remove(pending);
            imageFuture.cancel(false);
            throw new BridgeException("render_stalled", "Client did not render a new frame for the screenshot request");
        } catch (InterruptedException exception) {
            pendingScreenshots.remove(pending);
            Thread.currentThread().interrupt();
            imageFuture.cancel(false);
            throw new BridgeException("interrupted", "Screenshot request was interrupted");
        } catch (ExecutionException exception) {
            throw new BridgeException("screenshot_failed", "Client could not capture a screenshot");
        }

        NativeImage captured = rendered.image();
        Path destination = screenshotDirectory.resolve(name + ".png").normalize();
        if (!destination.startsWith(screenshotDirectory)) {
            captured.close();
            throw new BridgeException("invalid_argument", "screenshot path is outside the configured output directory");
        }
        if (Files.exists(destination, LinkOption.NOFOLLOW_LINKS)) {
            captured.close();
            throw new BridgeException("file_exists", "screenshot name already exists");
        }

        Path temporary = screenshotDirectory.resolve(".bridge-" + UUID.randomUUID() + ".png");
        int width;
        int height;
        try (NativeImage image = captured) {
            width = image.getWidth();
            height = image.getHeight();
            image.writeToFile(temporary.toFile());
            Files.move(temporary, destination);
        } catch (IOException exception) {
            try {
                Files.deleteIfExists(temporary);
            } catch (IOException ignored) {
                // A failed cleanup does not permit an arbitrary path write.
            }
            throw new BridgeException("screenshot_failed", "Screenshot could not be written");
        }

        JsonObject response = new JsonObject();
        response.addProperty("relativePath", name + ".png");
        response.addProperty("width", width);
        response.addProperty("height", height);
        response.addProperty("frameSequence", rendered.frameSequence());
        response.addProperty("capturedAtEpochMs", rendered.capturedAtEpochMs());
        response.addProperty("windowActive", rendered.windowActive());
        response.addProperty("nativeWindowFocused", rendered.nativeWindowFocused());
        response.addProperty("nativeWindowFocusable", rendered.nativeWindowFocusable());
        response.addProperty("backgroundModeEnabled", Boolean.getBoolean("mineflayer.clientBridge.backgroundMode"));
        response.addProperty("minFrameSequence", minFrameSequence);
        try {
            response.addProperty("sha256", sha256(destination));
        } catch (IOException exception) {
            throw new BridgeException("screenshot_failed", "Screenshot hash could not be calculated");
        }
        return response;
    }

    /** Called at GameRenderer.render TAIL after the client GUI and HUD have been drawn. */
    void onRenderComplete(Minecraft minecraft) {
        long frameSequence = renderFrameSequence.incrementAndGet();
        long capturedAtEpochMs = System.currentTimeMillis();
        lastRenderedAtEpochMs = capturedAtEpochMs;
        for (PendingScreenshot pending : pendingScreenshots.toArray(PendingScreenshot[]::new)) {
            if (frameSequence <= pending.minFrameSequence() || !pendingScreenshots.remove(pending)) continue;
            try {
                WindowState windowState = windowState(minecraft);
                Screenshot.takeScreenshot(minecraft.gameRenderer.mainRenderTarget(), image -> {
                    RenderedScreenshot captured = new RenderedScreenshot(
                            image,
                            frameSequence,
                            capturedAtEpochMs,
                            minecraft.isWindowActive(),
                            windowState.nativeWindowFocused(),
                            windowState.nativeWindowFocusable()
                    );
                    if (!pending.future().complete(captured)) {
                        image.close();
                    }
                });
            } catch (RuntimeException exception) {
                pending.future().completeExceptionally(exception);
            }
        }
    }

    private JsonObject quit() {
        releaseAllInputs();
        JsonObject response = new JsonObject();
        response.addProperty("stopping", true);
        return response;
    }

    void onClientTick(Minecraft minecraft) {
        boolean connected = minecraft.player != null && minecraft.level != null;
        if (!connected && connectedLastTick) {
            releaseAllInputs();
        }
        connectedLastTick = connected;

        long now = System.nanoTime();
        for (ControlKey key : ControlKey.values()) {
            Long deadline = heldUntil.get(key);
            if (deadline != null && now >= deadline) {
                key.mapping(minecraft).setDown(false);
                heldUntil.remove(key);
            }
        }
        for (KeyboardKey key : KeyboardKey.values()) {
            Long deadline = heldKeyboardUntil.get(key);
            if (deadline != null && now >= deadline) {
                sendKeyboard(key, InputConstants.RELEASE);
                heldKeyboardUntil.remove(key);
            }
        }
        for (Integer button : heldMouseUntil.keySet().toArray(Integer[]::new)) {
            Long deadline = heldMouseUntil.get(button);
            if (deadline != null && now >= deadline) {
                minecraft.mouseHandler.onButton(
                        minecraft.getWindow().handle(),
                        new MouseButtonInfo(button, 0),
                        InputConstants.RELEASE);
                heldMouseUntil.remove(button);
            }
        }
    }

    private Minecraft requirePlayer() throws BridgeException {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft.player == null || minecraft.level == null) {
            throw new BridgeException("not_connected", "Client is not in a world");
        }
        return minecraft;
    }

    private <T> T onClientThread(CheckedSupplier<T> action) throws BridgeException {
        Minecraft minecraft = Minecraft.getInstance();
        CompletableFuture<T> future = new CompletableFuture<>();
        minecraft.execute(() -> {
            if (future.isCancelled()) {
                return;
            }
            try {
                future.complete(action.get());
            } catch (BridgeException exception) {
                future.completeExceptionally(exception);
            } catch (RuntimeException exception) {
                future.completeExceptionally(new BridgeException("operation_failed", "Client operation failed"));
            }
        });

        try {
            return future.get(CLIENT_ACTION_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (TimeoutException exception) {
            future.cancel(false);
            throw new BridgeException("timeout", "Client did not complete the operation in time");
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            future.cancel(false);
            throw new BridgeException("interrupted", "Bridge request was interrupted");
        } catch (ExecutionException exception) {
            Throwable cause = exception.getCause();
            if (cause instanceof BridgeException bridgeException) {
                throw bridgeException;
            }
            throw new BridgeException("operation_failed", "Client operation failed");
        }
    }

    private static JsonObject success(String id, JsonObject result) {
        JsonObject response = new JsonObject();
        response.addProperty("id", id);
        response.addProperty("ok", true);
        response.add("result", result);
        return response;
    }

    private static void sendErrorAndClose(Socket socket, String id, String code, String message) {
        try (socket) {
            sendError(socket, id, code, message);
        } catch (IOException ignored) {
            // The peer may have already disconnected.
        }
    }

    private static void sendError(Socket socket, String id, String code, String message) {
        try {
            JsonObject error = new JsonObject();
            error.addProperty("code", code);
            error.addProperty("message", message);
            JsonObject response = new JsonObject();
            if (id == null) {
                response.add("id", JsonNull.INSTANCE);
            } else {
                response.addProperty("id", id);
            }
            response.addProperty("ok", false);
            response.add("error", error);
            writeJson(socket, response);
        } catch (IOException ignored) {
            // The peer may have already disconnected.
        }
    }

    private static void writeJson(Socket socket, JsonObject response) throws IOException {
        BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8));
        writer.write(response.toString());
        writer.write('\n');
        writer.flush();
    }

    private static String readRequestLine(InputStream input) throws IOException, BridgeException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream(256);
        while (true) {
            int next = input.read();
            if (next < 0) {
                throw new BridgeException("incomplete_request", "Expected one newline-terminated JSON request");
            }
            if (next == '\n') {
                if (bytes.size() == 0) {
                    throw new BridgeException("invalid_request", "Request line is empty");
                }
                try {
                    return StandardCharsets.UTF_8.newDecoder()
                            .onMalformedInput(CodingErrorAction.REPORT)
                            .onUnmappableCharacter(CodingErrorAction.REPORT)
                            .decode(ByteBuffer.wrap(bytes.toByteArray()))
                            .toString();
                } catch (CharacterCodingException exception) {
                    throw new BridgeException("invalid_encoding", "Request must be UTF-8");
                }
            }
            if (bytes.size() == MAX_REQUEST_BYTES) {
                throw new BridgeException("too_large", "Request exceeds the 8192 byte limit");
            }
            bytes.write(next);
        }
    }

    private static String requireString(JsonObject object, String property, int maxLength) throws BridgeException {
        JsonElement value = object.get(property);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
            throw new BridgeException("invalid_argument", property + " must be a string");
        }
        String text = value.getAsString();
        if (text.isEmpty() || text.length() > maxLength) {
            throw new BridgeException("invalid_argument", property + " has an invalid length");
        }
        return text;
    }

    private static double requireNumber(JsonObject object, String property) throws BridgeException {
        JsonElement value = object.get(property);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
            throw new BridgeException("invalid_argument", property + " must be a number");
        }
        double number = value.getAsDouble();
        if (!Double.isFinite(number) || Math.abs(number) > 1_000_000.0) {
            throw new BridgeException("invalid_argument", property + " is out of range");
        }
        return number;
    }

    private static String bounded(String text, int maxLength) {
        return text.length() <= maxLength ? text : text.substring(0, maxLength);
    }

    private static String sha256(Path path) throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable", exception);
        }
        try (InputStream input = Files.newInputStream(path)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) >= 0) {
                digest.update(buffer, 0, read);
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private void releaseAllInputs() {
        Minecraft minecraft = Minecraft.getInstance();
        for (ControlKey key : heldUntil.keySet().toArray(ControlKey[]::new)) {
            key.mapping(minecraft).setDown(false);
        }
        heldUntil.clear();
        for (KeyboardKey key : heldKeyboardUntil.keySet().toArray(KeyboardKey[]::new)) {
            sendKeyboard(key, InputConstants.RELEASE);
        }
        heldKeyboardUntil.clear();
        for (Integer button : heldMouseUntil.keySet().toArray(Integer[]::new)) {
            minecraft.mouseHandler.onButton(
                    minecraft.getWindow().handle(),
                    new MouseButtonInfo(button, 0),
                    InputConstants.RELEASE);
        }
        heldMouseUntil.clear();
    }

    private void releaseAllInputsSafely() {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft.isSameThread()) {
            releaseAllInputs();
        } else if (!closed.get()) {
            minecraft.execute(this::releaseAllInputs);
        }
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        PendingScreenshot pending;
        while ((pending = pendingScreenshots.poll()) != null) {
            pending.future().completeExceptionally(new IllegalStateException("client bridge closed before the next rendered frame"));
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft.isSameThread()) {
            releaseAllInputs();
        } else {
            minecraft.execute(this::releaseAllInputs);
        }
        try {
            serverSocket.close();
        } catch (IOException ignored) {
            // Shutdown is best effort; socket workers are closed below.
        }
        for (Socket socket : activeSockets) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // Continue closing the remaining loopback clients.
            }
        }
        workers.shutdownNow();
        if (acceptThread != null && acceptThread != Thread.currentThread()) {
            acceptThread.interrupt();
        }
        Arrays.fill(expectedToken, (byte) 0);
    }

    private static long requireFrameSequence(JsonObject request, String property) throws BridgeException {
        JsonElement value = request.get(property);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
            throw new BridgeException("invalid_argument", property + " must be a non-negative integer");
        }
        long sequence;
        try {
            sequence = value.getAsLong();
        } catch (NumberFormatException exception) {
            throw new BridgeException("invalid_argument", property + " must be a non-negative integer");
        }
        if (sequence < 0 || !value.getAsJsonPrimitive().getAsString().equals(Long.toString(sequence))) {
            throw new BridgeException("invalid_argument", property + " must be a non-negative integer");
        }
        return sequence;
    }

    private record PendingScreenshot(CompletableFuture<RenderedScreenshot> future, long minFrameSequence) { }

    private record RenderedScreenshot(
            NativeImage image,
            long frameSequence,
            long capturedAtEpochMs,
            boolean windowActive,
            boolean nativeWindowFocused,
            boolean nativeWindowFocusable
    ) { }

    private record WindowState(boolean windowActive, boolean nativeWindowFocused, boolean nativeWindowFocusable, boolean backgroundModeEnabled) {
        private JsonObject json() {
            JsonObject result = new JsonObject();
            result.addProperty("windowActive", windowActive);
            result.addProperty("nativeWindowFocused", nativeWindowFocused);
            result.addProperty("nativeWindowFocusable", nativeWindowFocusable);
            result.addProperty("backgroundModeEnabled", backgroundModeEnabled);
            return result;
        }
    }

    private enum ControlKey {
        FORWARD {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keyUp; }
        },
        BACK {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keyDown; }
        },
        LEFT {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keyLeft; }
        },
        RIGHT {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keyRight; }
        },
        JUMP {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keyJump; }
        },
        SPRINT {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keySprint; }
        },
        SNEAK {
            @Override KeyMapping mapping(Minecraft minecraft) { return minecraft.options.keyShift; }
        };

        abstract KeyMapping mapping(Minecraft minecraft);
    }

    private enum MouseButton {
        LEFT(0),
        RIGHT(1),
        MIDDLE(2),
        NONE(-1);

        private final int code;

        MouseButton(int code) {
            this.code = code;
        }
    }

    private enum KeyboardKey {
        ENTER(InputConstants.KEY_RETURN, InputConstants.KEYCODE_RETURN),
        ESCAPE(InputConstants.KEY_ESCAPE, 27),
        E(InputConstants.KEY_E, InputConstants.KEYCODE_E),
        SPACE(InputConstants.KEY_SPACE, InputConstants.KEYCODE_SPACE),
        TAB(InputConstants.KEY_TAB, InputConstants.KEYCODE_TAB),
        ARROW_LEFT(InputConstants.KEY_LEFT, InputConstants.KEYCODE_LEFT),
        ARROW_RIGHT(InputConstants.KEY_RIGHT, InputConstants.KEYCODE_RIGHT);

        private final int scanCode;
        private final int keyCode;

        KeyboardKey(int scanCode, int keyCode) {
            this.scanCode = scanCode;
            this.keyCode = keyCode;
        }
    }

    private record Dispatch(JsonObject result, boolean stopAfterResponse) { }

    @FunctionalInterface
    private interface CheckedSupplier<T> {
        T get() throws BridgeException;
    }

    private static final class BridgeException extends Exception {
        private final String code;

        private BridgeException(String code, String message) {
            super(message);
            this.code = code;
        }

        private String code() {
            return code;
        }
    }
}
