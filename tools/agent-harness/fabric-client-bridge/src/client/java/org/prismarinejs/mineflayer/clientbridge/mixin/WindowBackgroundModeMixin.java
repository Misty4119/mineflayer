package org.prismarinejs.mineflayer.clientbridge.mixin;

import com.mojang.blaze3d.platform.Window;
import org.lwjgl.sdl.SDLVideo;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArg;

/** Prevents the isolated rendered QA client from activating its desktop window. */
@Mixin(Window.class)
abstract class WindowBackgroundModeMixin {
    private static final String BACKGROUND_MODE_PROPERTY = "mineflayer.clientBridge.backgroundMode";

    @ModifyArg(
            method = "createWindow(Lcom/mojang/renderpearl/api/device/GpuBackend;IILjava/lang/String;)J",
            at = @At(
                    value = "INVOKE",
                    target = "Lcom/mojang/renderpearl/api/device/GpuBackend;createWindow(Ljava/lang/String;IIJ)J"
            ),
            index = 3
    )
    private long mineflayer$disableWindowFocus(long flags) {
        if (!Boolean.getBoolean(BACKGROUND_MODE_PROPERTY)) {
            return flags;
        }
        return flags | SDLVideo.SDL_WINDOW_NOT_FOCUSABLE;
    }
}
