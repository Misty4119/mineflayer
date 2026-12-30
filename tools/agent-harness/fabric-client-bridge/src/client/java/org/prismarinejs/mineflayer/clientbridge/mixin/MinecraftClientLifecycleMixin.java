package org.prismarinejs.mineflayer.clientbridge.mixin;

import net.minecraft.client.Minecraft;
import org.prismarinejs.mineflayer.clientbridge.ClientBridgeMod;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Client lifecycle hooks that keep the bridge independent of Fabric API. */
@Mixin(Minecraft.class)
abstract class MinecraftClientLifecycleMixin {
    @Inject(method = "tick", at = @At("TAIL"))
    private void mineflayerBridge$endClientTick(CallbackInfo callbackInfo) {
        ClientBridgeMod.onClientTick((Minecraft) (Object) this);
    }

    @Inject(method = "stop", at = @At("HEAD"))
    private void mineflayerBridge$onStop(CallbackInfo callbackInfo) {
        ClientBridgeMod.onClientStopping();
    }

    @Inject(method = "close", at = @At("HEAD"))
    private void mineflayerBridge$onClose(CallbackInfo callbackInfo) {
        ClientBridgeMod.onClientStopping();
    }
}
