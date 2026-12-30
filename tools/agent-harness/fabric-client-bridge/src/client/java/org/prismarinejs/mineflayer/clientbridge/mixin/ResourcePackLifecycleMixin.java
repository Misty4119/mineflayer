package org.prismarinejs.mineflayer.clientbridge.mixin;

import net.minecraft.client.multiplayer.ClientCommonPacketListenerImpl;
import net.minecraft.client.Minecraft;
import net.minecraft.network.protocol.common.ClientboundResourcePackPopPacket;
import net.minecraft.network.protocol.common.ClientboundResourcePackPushPacket;
import org.prismarinejs.mineflayer.clientbridge.ClientBridgeMod;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Records client-visible server resource-pack requests and their status responses. */
@Mixin(ClientCommonPacketListenerImpl.class)
abstract class ResourcePackLifecycleMixin {
    @Inject(method = "handleResourcePackPush", at = @At("HEAD"))
    private void mineflayerBridge$onResourcePackPush(
            ClientboundResourcePackPushPacket packet,
            CallbackInfo callbackInfo
    ) {
        if (Minecraft.getInstance().packetProcessor().isSameThread()) {
            ClientBridgeMod.onResourcePackPush(packet.id(), packet.required());
        }
    }

    @Inject(method = "handleResourcePackPop", at = @At("HEAD"))
    private void mineflayerBridge$onResourcePackPop(
            ClientboundResourcePackPopPacket packet,
            CallbackInfo callbackInfo
    ) {
        if (Minecraft.getInstance().packetProcessor().isSameThread()) {
            ClientBridgeMod.onResourcePackPop(packet.id());
        }
    }
}
