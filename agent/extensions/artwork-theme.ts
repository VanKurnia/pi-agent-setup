/**
 * Follows the artwork's identity: pi wears the theme named `artwork` while herdr is painting from a
 * cover, and your own theme — `tokyo-night`, whatever you had — the moment it stops.
 *
 * The colours are not this file's business. `mods/herdr-media-pywal/pywal.py` maps the cover's
 * palette onto `<agent dir>/themes/artwork.json`, and pi reloads that file by itself while it is the
 * active theme: `startThemeWatcher()` in pi's `theme.js` watches the themes folder and re-reads the
 * active custom theme whenever it changes. What a file cannot do is change which theme is active —
 * that is one call inside the running process, so that, and only that, happens here.
 *
 * Nothing is written to the theme file, and nothing is mapped here: one palette, one mapping.
 *
 *   /artwork        what it is doing, and which theme it will go back to
 *   /artwork off    stop following for the rest of the session
 *   /artwork on     follow again now
 *
 * It never fights a theme picked by hand: if the active theme is not `artwork`, that is taken as
 * "yours", remembered, and used as the theme to return to.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HERDR_HOME = process.env.HERDR_APP_HOME ?? path.join(os.homedir(), ".config", "herdr-app");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
const NOW_FILE = path.join(HERDR_HOME, "data", "herdr-media-pywal", "now.json");
/** Remembers the theme the person wears when pi is not wearing `artwork`, across sessions. */
const STATE_FILE = path.join(AGENT_DIR, "artwork-theme.json");
const THEME_NAME = "artwork";
const POLL_MS = 2000;

type Now = { active?: boolean; title?: string };
type State = { home?: string };

function readJson<T>(file: string): T | undefined {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8")) as T;
    } catch {
        return undefined;
    }
}

export default function artworkTheme(pi: ExtensionAPI): void {
    let ctx: ExtensionContext | undefined;
    let timer: ReturnType<typeof setInterval> | null = null;
    let following = true;
    let home: string | undefined = readJson<State>(STATE_FILE)?.home;

    /** Any theme that is not ours is the person's: keep it as the one to come back to. */
    function remember(name: string | undefined): void {
        if (!name || name === THEME_NAME || name === home) return;
        home = name;
        try {
            fs.writeFileSync(STATE_FILE, `${JSON.stringify({ home }, null, 2)}\n`, "utf8");
        } catch {
            // A read-only agent folder is not worth a crash: the theme still switches, it just forgets.
        }
    }

    function apply(): void {
        if (!ctx) return;
        const active = ctx.ui.theme?.name;
        if (active && active !== THEME_NAME) remember(active);

        const now = readJson<Now>(NOW_FILE);
        const wanted = following && now?.active ? THEME_NAME : home;
        if (!wanted || wanted === active) return; // already there, or nothing to go back to

        const result = ctx.ui.setTheme(wanted);
        if (!result.success) {
            ctx.ui.notify(
                `artwork: could not switch to “${wanted}”: ${result.error ?? "unknown error"}`,
                "error",
            );
        }
    }

    pi.on("session_start", async (_event, sessionCtx) => {
        if (sessionCtx.mode !== "tui") return; // themes are a terminal concern
        ctx = sessionCtx;
        apply();
        if (!timer) {
            timer = setInterval(apply, POLL_MS);
            timer.unref?.();
        }
    });

    pi.on("session_shutdown", () => {
        if (timer) clearInterval(timer);
        timer = null;
    });

    pi.registerCommand("artwork", {
        description: "Follow the herdr window's artwork (on | off)",
        handler: async (args, commandCtx) => {
            ctx = ctx ?? commandCtx;
            const what = (args ?? "").trim().toLowerCase();
            if (what === "off") {
                following = false;
                apply();
                commandCtx.ui.notify(`artwork: off${home ? `, back to “${home}”` : ""}`, "info");
                return;
            }
            if (what === "on") {
                following = true;
                apply();
                commandCtx.ui.notify("artwork: on, following herdr", "info");
                return;
            }
            const now = readJson<Now>(NOW_FILE);
            const active = commandCtx.ui.theme?.name ?? "?";
            const state = !following
                ? "off"
                : now?.active
                  ? "following a cover"
                  : "waiting (herdr is not painting)";
            commandCtx.ui.notify(
                `artwork: ${state}; wearing “${active}”${home ? `, returns to “${home}”` : ""}`,
                "info",
            );
        },
    });
}
