package org.prismarinejs.mineflayer.clientbridge;

import net.fabricmc.api.ClientModInitializer;
import net.minecraft.client.Minecraft;

import java.nio.file.Path;

/** Installs the opt-in, loopback-only bridge for an isolated QA client. */
public final class ClientBridgeMod implements ClientModInitializer {
    private static final String PORT_PROPERTY = "mineflayer.clientBridge.port";
    private static final String TOKEN_PROPERTY = "mineflayer.clientBridge.token";
    private static final String OUTPUT_PROPERTY = "mineflayer.clientBridge.outputDir";
    private static final String CLIENT_ID_PROPERTY = "mineflayer.clientBridge.clientId";

    private static volatile ClientBridgeServer activeBridge;

    @Override
    public void onInitializeClient() {
        String portText = System.getProperty(PORT_PROPERTY);
        String token = System.getProperty(TOKEN_PROPERTY);
        String outputDir = System.getProperty(OUTPUT_PROPERTY);
        String clientId = System.getProperty(CLIENT_ID_PROPERTY);

        if (portText == null && token == null && outputDir == null && clientId == null) {
            return; // Ordinary client launches do not expose a control socket.
        }
        if (portText == null || token == null || outputDir == null || clientId == null) {
            throw new IllegalStateException("Client bridge requires all four mineflayer.clientBridge JVM properties");
        }

        try {
            int port = Integer.parseInt(portText);
            ClientBridgeServer bridge = new ClientBridgeServer(port, token, clientId, Path.of(outputDir));
            bridge.start();
            activeBridge = bridge;
        } catch (RuntimeException exception) {
            // Property values, including the secret token, are deliberately excluded.
            throw new IllegalStateException("Could not start the Mineflayer client bridge", exception);
        }
    }

    /** Called by the client lifecycle mixin at the end of each Minecraft tick. */
    public static void onClientTick(Minecraft client) {
        ClientBridgeServer bridge = activeBridge;
        if (bridge != null) {
            bridge.onClientTick(client);
        }
    }

    /** Called from both Minecraft stop and close paths; bridge shutdown is idempotent. */
    public static void onClientStopping() {
        ClientBridgeServer bridge = activeBridge;
        activeBridge = null;
        if (bridge != null) {
            bridge.close();
        }
    }
}
