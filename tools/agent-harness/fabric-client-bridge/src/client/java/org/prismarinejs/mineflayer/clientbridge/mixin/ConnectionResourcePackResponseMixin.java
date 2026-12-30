package org.prismarinejs.mineflayer.clientbridge.mixin;

import net.minecraft.network.Connection;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.common.ServerboundResourcePackPacket;
import org.prismarinejs.mineflayer.clientbridge.ClientBridgeMod;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Observes resource-pack status packets at the connection send boundary. */
@Mixin(Connection.class)
abstract class ConnectionResourcePackResponseMixin {
    @Inject(method = "send(Lnet/minecraft/network/protocol/Packet;)V", at = @At("HEAD"))
    private void mineflayerBridge$onOutgoingPacket(Packet<?> packet, CallbackInfo callbackInfo) {
        if (packet instanceof ServerboundResourcePackPacket response) {
            ClientBridgeMod.onResourcePackResponse(response.id(), response.action());
        }
    }
}
