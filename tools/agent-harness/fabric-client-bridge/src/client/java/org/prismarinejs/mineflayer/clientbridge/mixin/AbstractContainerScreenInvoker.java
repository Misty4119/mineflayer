package org.prismarinejs.mineflayer.clientbridge.mixin;

import net.minecraft.client.gui.components.inventory.SlotWidget;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Invoker;

/** Read-only access to the slot currently under the client cursor. */
@Mixin(AbstractContainerScreen.class)
public interface AbstractContainerScreenInvoker {
    @Invoker("getHoveredSlot")
    SlotWidget mineflayerBridge$getHoveredSlot();
}
