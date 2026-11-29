/**
 * Shared text-formatting and path helpers used across extensions.
 */

import { homedir } from "node:os";

/** Replace the user's home directory prefix with `~`, normalizing separators. */
export function shortenHome(p: string): string {
    const home = homedir().replace(/\\/g, "/");
    const normalized = p.replace(/\\/g, "/");
    return normalized.startsWith(home) ? `~${normalized.slice(home.length)}` : p;
}

/** Normalize a directory path for case-insensitive prefix comparison (Windows). */
export function normalizeDir(p: string): string {
    return p.replace(/\\/g, "/").toLowerCase();
}

export function formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`;
}

/** Cut to at most `maxChars` UTF-16 units without leaving a lone surrogate. */
export function truncateChars(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    const last = text.charCodeAt(maxChars - 1);
    const cut = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
    return text.slice(0, cut);
}
