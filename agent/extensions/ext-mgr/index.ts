/**
 * ext-mgr — extension manager with named presets.
 * Registers the `/extensions` command, lazily loading the completion grammar
 * and the discovery/UI manager on first use.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function extMgr(pi: ExtensionAPI) {
    pi.registerCommand("extensions", {
        description: "Manage extensions and plugins — toggle on/off or save/restore presets",
        getArgumentCompletions: async (argumentText) => {
            const { extensionsCompletions } = await import("./completions.ts");
            return extensionsCompletions(argumentText);
        },
        handler: async (args, ctx) => {
            const { handleExtensionsCommand } = await import("./manager.js");
            await handleExtensionsCommand(args, ctx);
        },
    });
}
