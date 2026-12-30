package org.prismarinejs.mineflayer.clientbridge.mixin;

import net.minecraft.client.Minecraft;
import net.minecraft.client.renderer.GameRenderer;
import org.prismarinejs.mineflayer.clientbridge.ClientBridgeMod;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Services screenshot requests after the rendered GUI and HUD are complete. */
@Mixin(GameRenderer.class)
abstract class GameRendererFrameCaptureMixin {
    @Inject(method = "render()V", at = @At("TAIL"))
    private void mineflayer$afterRenderedFrame(CallbackInfo callbackInfo) {
        ClientBridgeMod.onRenderComplete(Minecraft.getInstance());
    }
}
