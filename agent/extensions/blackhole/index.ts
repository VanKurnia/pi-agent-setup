import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setBlackholeSnapshotApi } from "../shared/blackhole-api.ts";
import { recallOutput, recallParams } from "./recall-schema.ts";
import { getBlackholeConfigPath, loadBlackholeConfig } from "./config.ts";
import { compileVccSummary } from "./compaction.ts";
import {
    buildOmCompactionSummary,
    cleanupOrphanedPendingFiles,
    clearSessionMemory,
    readPendingState,
    registerConsolidationHooks,
} from "./om.ts";

export default function (pi: ExtensionAPI): void {
    // Publish the snapshot provider for cross-extension consumers (subagents'
    // delegation snapshot). Global-backed: the module registry does not cross
    // extension boundaries under the loader's per-extension jiti instances.
    setBlackholeSnapshotApi({ compileVccSummary, buildOmCompactionSummary, clearSessionMemory });

    // ── 1. Background Workers (Observational Memory) ──
    registerConsolidationHooks(pi);

    // Store files of sessions that no longer exist are unreachable, so reap them
    // on every start instead of waiting for a manual /blackhole-prune.
    pi.on("session_start", (_event, ctx) => {
        const { removed } = cleanupOrphanedPendingFiles(ctx.sessionManager.getSessionId());
        if (removed > 0) {
            ctx.ui.notify(`blackhole: reaped ${removed} orphaned store files.`, "info");
        }
    });

    // ── 2. VCC Compaction Hook ──
    pi.on("session_before_compact", async (event, ctx) => {
        const config = loadBlackholeConfig();
        if (config.compaction === "off") return;
        // "pi-default" defers to the host's own summarizer.
        if (config.compactionEngine === "pi-default") return;
        const sessionId = ctx.sessionManager.getSessionId();
        const omSummary = sessionId ? buildOmCompactionSummary(sessionId) : "";
        // A split turn passes its earlier part separately
        // (compaction.d.ts: turnPrefixMessages); without it, file edits made
        // before the split disappear from ### Files Touched.
        const messages = [
            ...event.preparation.turnPrefixMessages,
            ...event.preparation.messagesToSummarize,
        ];

        const summary = compileVccSummary({
            messages,
            previousSummary: event.preparation.previousSummary,
            cwd: ctx.cwd,
            omSummary,
        });

        if (summary.trim().length > 0) {
            return {
                compaction: {
                    summary,
                    firstKeptEntryId: event.preparation.firstKeptEntryId,
                    tokensBefore: event.preparation.tokensBefore,
                },
            };
        }
    });

    // ── 3. Commands ──
    pi.registerCommand("blackhole-prune", {
        description: "Prune orphaned blackhole store files",
        handler: async (_args, ctx) => {
            const report = cleanupOrphanedPendingFiles();
            ctx.ui.notify(
                `Cleaned up ${report.removed} orphaned store files (${report.preserved} active preserved).`,
                "info",
            );
        },
    });
    pi.registerCommand("blackhole-memory", {
        description: "Show blackhole observation/reflection counts",
        handler: async (_args, ctx) => {
            const sessionId = ctx.sessionManager.getSessionId();
            const state = readPendingState(sessionId);
            ctx.ui.notify(
                `Observational Memory: ${state.observations.length} observations, ${state.reflections.length} reflections recorded.`,
                "info",
            );
        },
    });
    pi.registerCommand("blackhole-model", {
        description: "Edit blackhole models and pi-blackhole-config.json settings",
        handler: async (_args, ctx) => {
            if (!ctx.hasUI) {
                ctx.ui.notify(
                    `Blackhole settings live in ${getBlackholeConfigPath()} (no interactive menu in this mode).`,
                    "info",
                );
                return;
            }
            const { editBlackholeSettings } = await import("./settings-ui.ts");
            await editBlackholeSettings(ctx);
        },
    });

    // ── 4. Unified Recall Tool ──
    pi.registerTool({
        name: "recall",
        label: "Recall",
        annotations: {
            readOnlyHint: true,
            idempotentHint: true,
        },
        description:
            "Search this session's history — messages, file write/edit payloads, observations — by text or regex.",
        promptSnippet:
            "Search your own earlier session history and file write/edit payloads by text or regex",
        promptGuidelines: [
            "recall: page only advances a truncated result, so never re-run a query for later pages; if nothing matches, retry with fewer terms or a different pattern.",
        ],
        parameters: recallParams,
        outputSchema: recallOutput,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const { runRecallTool } = await import("./recall-tool.ts");
            return runRecallTool(params, ctx);
        },
    });
}
