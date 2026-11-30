import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureExtConfigDir, extConfigPath } from "../shared/ext-config.ts";
import { safeReadText } from "../shared/safe-read.ts";

const THEME = "artwork";
const POLL_MS = 2000;

/** The herdr app home; its artwork mod writes under it. */
const herdrHome = () => process.env.HERDR_APP_HOME ?? join(homedir(), ".config", "herdr-app");
/** `active` is true while the herdr window is painted from a cover. */
const herdrStatePath = () => join(herdrHome(), "data", "herdr-media-pywal", "now.json");

let following = true;
let home: string | undefined;

export function start(ctx: ExtensionContext): () => void {
    home ??= readHome();
    apply(ctx);
    const timer = setInterval(() => apply(ctx), POLL_MS);
    timer.unref();
    return () => clearInterval(timer);
}

export function command(ctx: ExtensionContext, args: string): void {
    home ??= readHome();
    const what = args.trim().toLowerCase();

    if (what === "on" || what === "off") {
        following = what === "on";
        apply(ctx);
        ctx.ui.notify(
            `artwork: ${following ? "following herdr" : `off${home ? `, back to "${home}"` : ""}`}`,
            "info",
        );
        return;
    }

    const state = !following
        ? "off"
        : isPainting()
          ? "following a cover"
          : "waiting (herdr is not painting)";
    const wearing = ctx.ui.theme.name ?? "?";
    ctx.ui.notify(
        `artwork: ${state}; wearing "${wearing}"${home ? `, returns to "${home}"` : ""}`,
        "info",
    );
}

function apply(ctx: ExtensionContext): void {
    const active = ctx.ui.theme.name;
    if (active && active !== THEME) remember(active);

    const wanted = following && isPainting() ? THEME : home;
    if (!wanted || wanted === active) return;

    const result = ctx.ui.setTheme(wanted);
    if (!result.success)
        ctx.ui.notify(
            `artwork: cannot switch to "${wanted}": ${result.error ?? "unknown error"}`,
            "error",
        );
}

function remember(theme: string): void {
    if (theme === THEME || theme === home) return;
    home = theme;
    try {
        ensureExtConfigDir();
        writeFileSync(
            extConfigPath("artwork-theme.json"),
            `${JSON.stringify({ home }, null, 2)}\n`,
            "utf8",
        );
    } catch {
        // Forgetting the previous theme only costs the way back, not the switch.
    }
}

function isPainting(): boolean {
    const text = safeReadText(herdrStatePath());
    if (text === null) return false;
    try {
        const state: unknown = JSON.parse(text);
        return (
            typeof state === "object" &&
            state !== null &&
            "active" in state &&
            state.active === true
        );
    } catch {
        return false;
    }
}

function readHome(): string | undefined {
    const text = safeReadText(extConfigPath("artwork-theme.json"));
    if (text === null) return undefined;
    try {
        const config: unknown = JSON.parse(text);
        if (
            typeof config === "object" &&
            config !== null &&
            "home" in config &&
            typeof config.home === "string"
        ) {
            return config.home;
        }
    } catch {
        // A malformed config is no different from a missing one.
    }
    return undefined;
}
