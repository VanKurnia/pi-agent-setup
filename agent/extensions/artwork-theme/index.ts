import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Follows the herdr window's artwork: pi wears the `artwork` theme while herdr paints from a cover,
 * and the person's own theme when it stops.
 *
 * `/artwork` reports, `/artwork off|on` stops and resumes following.
 */
export default function artworkTheme(pi: ExtensionAPI): void {
    let stop: (() => void) | undefined;

    pi.on("session_start", async (_event, ctx) => {
        if (ctx.mode !== "tui") return;
        const { start } = await import("./follow.ts");
        stop?.();
        stop = start(ctx);
    });

    pi.on("session_shutdown", () => {
        stop?.();
        stop = undefined;
    });

    pi.registerCommand("artwork", {
        description: "Follow the herdr window's artwork (on | off)",
        handler: async (args, ctx) => {
            const { command } = await import("./follow.ts");
            command(ctx, args);
        },
    });
}
