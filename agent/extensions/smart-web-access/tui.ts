/**
 * The tool cards for `web_search` and `web_fetch`, drawn with pi-tui
 * primitives. Registration stays in `index.ts`.
 */

import {
    formatSize,
    type KeybindingHints,
    type Theme,
    type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, type Component, visibleWidth } from "@earendil-works/pi-tui";
import { truncLine } from "../shared/text-format.ts";
import { createCachedMarkdownResult } from "../shared/markdown.ts";
import {
    type FetchResult,
    type OutputFormat,
    type QueryProgress,
    type QueryStatus,
    type WebFetchInput,
    type WebSearchInput,
    isFileFetchResult,
} from "./types.ts";

// =============================================================================
// TUI Helpers: Search
// =============================================================================

export function createWebSearchCallComponent(
    args: Partial<WebSearchInput>,
    theme: Pick<Theme, "fg" | "bold">,
): Text {
    const count = args.searches?.length;
    const summary = count === undefined ? "..." : `${count} ${count === 1 ? "query" : "queries"}`;
    return new Text(
        theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", summary),
        0,
        0,
    );
}

const STATUS_STYLES: Record<QueryStatus, { color: ThemeColor; glyph: string }> = {
    queued: { color: "muted", glyph: "." },
    loading: { color: "accent", glyph: "." },
    done: { color: "success", glyph: "+" },
    error: { color: "error", glyph: "x" },
};

const STATUS_BADGE_TEXT_WIDTH = 9;

function formatStatusBadge(status: QueryStatus): string {
    const spacesNeeded = Math.max(0, STATUS_BADGE_TEXT_WIDTH - status.length);
    const spacesBefore = Math.floor(spacesNeeded / 2);
    const spacesAfter = spacesNeeded - spacesBefore;
    return `[ ${" ".repeat(spacesBefore)}${status}${" ".repeat(spacesAfter)} ]`;
}

const GLYPH_COLUMN_WIDTH = 2;

export function createSearchProgressCard(
    progressByQuery: QueryProgress[],
    theme: Pick<Theme, "fg" | "bold">,
): Component {
    return {
        invalidate(): void {},
        render(width: number): readonly string[] {
            const available = Math.max(24, width);
            const succeeded = progressByQuery.filter((entry) => entry.status === "done").length;
            const failed = progressByQuery.filter((entry) => entry.status === "error").length;

            const lines = [
                theme.fg(
                    "muted",
                    `${succeeded + failed}/${progressByQuery.length} done · ok ${succeeded} · err ${failed}`,
                ),
            ];

            for (const entry of progressByQuery) {
                const badge = formatStatusBadge(entry.status);
                const style = STATUS_STYLES[entry.status];
                const roomForQuery = available - GLYPH_COLUMN_WIDTH - badge.length - 1;
                const query = truncLine(entry.query, Math.max(1, roomForQuery));
                const gapBeforeBadge = Math.max(
                    1,
                    available - GLYPH_COLUMN_WIDTH - visibleWidth(query) - badge.length,
                );

                lines.push(
                    `${theme.fg(style.color, style.glyph)} ${theme.fg("accent", query)}` +
                        `${" ".repeat(gapBeforeBadge)}${theme.fg(style.color, badge)}`,
                );
            }

            return lines;
        },
    };
}

// =============================================================================
// TUI Helpers: Fetch
// =============================================================================

export type WebFetchRenderDetails =
    | { error: true; userErrorSummary: string }
    | { fetchResult: FetchResult; format: OutputFormat };

export function createWebFetchCallComponent(
    args: Partial<WebFetchInput>,
    theme: Pick<Theme, "fg" | "bold">,
): Text {
    const format = args.format ? ` [${args.format}]` : "";
    return new Text(
        `${theme.fg("toolTitle", theme.bold("web_fetch"))} ${theme.fg("accent", args.url ?? "...")}${theme.fg("dim", format)}`,
        0,
        0,
    );
}

function formatMeta(parts: Array<string | undefined>): string {
    return ` (${parts.filter(Boolean).join(" · ")})`;
}

export function createWebFetchResultComponent(
    details: WebFetchRenderDetails,
    expanded: boolean,
    theme: Pick<Theme, "fg" | "bold">,
    context: KeybindingHints & { state?: Record<string, unknown> },
): Container {
    const container = new Container();
    if ("error" in details) {
        container.addChild(new Text(theme.fg("error", `✗ ${details.userErrorSummary}`), 0, 0));
        return container;
    }

    const result = details.fetchResult;

    if (isFileFetchResult(result)) {
        const meta = formatMeta([
            formatSize(result.fileSize),
            result.contentType,
            `${result.browser}/${result.os}`,
        ]);
        container.addChild(
            new Text(
                `${theme.fg("success", "✓")} ${theme.fg("accent", result.title || result.finalUrl || result.url)}${theme.fg("dim", meta)}`,
                0,
                0,
            ),
        );
        container.addChild(new Spacer(1));
        container.addChild(
            new Text(`${theme.fg("muted", "Saved:")} ${theme.fg("accent", result.filePath)}`, 0, 0),
        );
        return container;
    }

    const meta = formatMeta([
        `${result.wordCount.toLocaleString()} words`,
        details.format,
        result.site,
        `${result.browser}/${result.os}`,
    ]);

    container.addChild(
        new Text(
            `${theme.fg("success", "✓")} ${theme.fg("accent", result.title || result.finalUrl || result.url)}${theme.fg("dim", meta)}`,
            0,
            0,
        ),
    );

    if (expanded) {
        container.addChild(new Spacer(1));
        container.addChild(
            createCachedMarkdownResult(context.state, "__webFetchBody", result.content),
        );
    } else {
        const previewLines = result.content
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 4);
        if (previewLines.length > 0) {
            container.addChild(new Spacer(1));
            for (const line of previewLines) {
                container.addChild(new Text(theme.fg("dim", line.slice(0, 120)), 0, 0));
            }
        }
        container.addChild(new Spacer(1));
        container.addChild(
            new Text(
                `${theme.fg("muted", "... (")} ${context.keyHint("app.tools.expand", "to expand full document")} ${theme.fg("muted", ")")}`,
                0,
                0,
            ),
        );
    }

    return container;
}
