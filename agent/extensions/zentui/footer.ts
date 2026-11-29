import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
    componentColor,
    FOOTER_FORMAT_ALIASES,
    FOOTER_FORMAT_VARIABLES,
    isHostTemplateVariable,
    renderStyleForSource,
    type ModelLabelSource,
    type SeparatorStyle,
    type ZentuiConfig,
    type HostTemplateValues,
} from "./config.ts";
import {
    buildTokenLabel,
    formatProviderLabel,
    emptyGitStatus,
    sanitizeEditorMetadataText,
    compiledFooterFormat,
    renderFormatTokens,
    stripOrphanSeparators,
    compactChunkBudget,
    packCompactChunks,
    packCompactZones,
    truncateFooterText,
    buildContextDisplayLabel,
    contextColorTier,
    formatCwdLabel,
    formatGitBranchText,
    resolveContextUsage,
    type UsageTotals,
    type GitStatusSummary,
    type GitReadResult,
    type CompiledCompactChunk,
    type CompactLayoutChunk,
    type ContextUsageSnapshot,
} from "./format.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

export class SessionLifecycle {
    private generation = 0;
    private active = false;
    private readonly timeouts = new Set<ReturnType<typeof setTimeout>>();

    start(): number {
        this.cancelTimeouts();
        this.generation += 1;
        this.active = true;
        return this.generation;
    }

    currentGeneration(): number {
        return this.generation;
    }

    isCurrent(generation = this.generation): boolean {
        return this.active && generation === this.generation;
    }

    defer(callback: () => void, delayMs = 0): () => void {
        if (!this.active) return () => {};
        const generation = this.generation;
        let canceled = false;
        const timeout = setTimeout(() => {
            this.timeouts.delete(timeout);
            if (!canceled && this.isCurrent(generation)) callback();
        }, delayMs);
        this.timeouts.add(timeout);
        return () => {
            if (canceled) return;
            canceled = true;
            clearTimeout(timeout);
            this.timeouts.delete(timeout);
        };
    }

    queueMicrotask(callback: () => void): () => void {
        let canceled = !this.active;
        const generation = this.generation;
        queueMicrotask(() => {
            if (!canceled && this.isCurrent(generation)) callback();
        });
        return () => {
            canceled = true;
        };
    }

    shutdown(): void {
        if (!this.active && this.timeouts.size === 0) return;
        this.active = false;
        this.generation += 1;
        this.cancelTimeouts();
    }

    private cancelTimeouts(): void {
        for (const timeout of this.timeouts) clearTimeout(timeout);
        this.timeouts.clear();
    }
}
export type StopProjectRefreshInterval = () => void;

export type ScheduleProjectRefreshOptions = {
    force?: boolean;
};

export type ProjectRefreshRun = {
    isCurrent: () => boolean;
};

export type ProjectRefreshScheduler<T> = {
    schedule: (target: T, options?: ScheduleProjectRefreshOptions) => void;
    invalidate: () => void;
    stop: () => void;
};

export const PROJECT_REFRESH_THROTTLE_MS = 5_000;

export function startProjectRefreshInterval(
    intervalMs: number,
    refresh: () => void,
): StopProjectRefreshInterval {
    if (intervalMs <= 0) return () => {};

    const timer = setInterval(refresh, intervalMs);
    timer.unref?.();

    return () => clearInterval(timer);
}

/** A refresh may return false when no visible snapshot changed; void/errors still notify. */
export function createProjectRefreshScheduler<T>(
    refresh: (target: T, run: ProjectRefreshRun) => Promise<void> | Promise<boolean>,
    afterRefresh: () => void,
    throttleMs = PROJECT_REFRESH_THROTTLE_MS,
): ProjectRefreshScheduler<T> {
    let refreshInFlight = false;
    let refreshPending = false;
    let pendingForce = false;
    let pendingTarget: T | undefined;
    let delayedRefresh: ReturnType<typeof setTimeout> | undefined;
    let lastRefreshStartedAt: number | undefined;
    let generation = 0;

    const clearDelayedRefresh = () => {
        if (!delayedRefresh) return;
        clearTimeout(delayedRefresh);
        delayedRefresh = undefined;
    };

    const runRefresh = (target: T, options: ScheduleProjectRefreshOptions = {}) => {
        clearDelayedRefresh();
        if (refreshInFlight) {
            refreshPending = true;
            pendingForce ||= options.force === true;
            pendingTarget = target;
            return;
        }

        const currentGeneration = generation;
        const run: ProjectRefreshRun = {
            isCurrent: () => currentGeneration === generation,
        };
        refreshInFlight = true;
        lastRefreshStartedAt = Date.now();
        let notify = true;
        void refresh(target, run)
            .then(
                (changed) => {
                    notify = changed !== false;
                },
                () => undefined,
            )
            .finally(() => {
                if (currentGeneration !== generation) return;
                refreshInFlight = false;
                if (notify) afterRefresh();
                if (refreshPending) {
                    refreshPending = false;
                    const nextForce = pendingForce;
                    pendingForce = false;
                    const nextTarget = pendingTarget ?? target;
                    pendingTarget = undefined;
                    schedule(nextTarget, { force: nextForce });
                }
            });
    };

    const schedule = (target: T, options: ScheduleProjectRefreshOptions = {}) => {
        if (options.force || throttleMs <= 0 || lastRefreshStartedAt === undefined) {
            runRefresh(target, options);
            return;
        }

        const delayMs = Math.max(0, throttleMs - (Date.now() - lastRefreshStartedAt));
        if (delayMs === 0) {
            runRefresh(target);
            return;
        }

        pendingTarget = target;
        if (delayedRefresh) return;
        delayedRefresh = setTimeout(() => {
            delayedRefresh = undefined;
            const nextTarget = pendingTarget ?? target;
            pendingTarget = undefined;
            runRefresh(nextTarget);
        }, delayMs);
        delayedRefresh.unref?.();
    };

    const invalidate = () => {
        generation += 1;
        clearDelayedRefresh();
        refreshInFlight = false;
        refreshPending = false;
        pendingForce = false;
        pendingTarget = undefined;
        lastRefreshStartedAt = undefined;
    };

    return {
        schedule,
        invalidate,
        stop: invalidate,
    };
}

/** Find the nearest ancestor containing either a .git directory or worktree .git file. */
/** Return only a current, still-present root produced for this exact cwd. */
export type LiveContextOverride = {
    tokens: number;
};

function usageComponent(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function calculateLiveContextTokens(usage: Usage | undefined): number | undefined {
    if (!usage) return undefined;
    const totalTokens = usageComponent(usage.totalTokens);
    if (totalTokens > 0) return totalTokens;
    const calculated =
        usageComponent(usage.input) +
        usageComponent(usage.output) +
        usageComponent(usage.cacheRead) +
        usageComponent(usage.cacheWrite);
    return calculated > 0 ? calculated : undefined;
}

export function liveContextFromMessage(message: unknown): LiveContextOverride | undefined {
    if (!message || typeof message !== "object") return undefined;
    const assistant = message as Partial<AssistantMessage>;
    if (assistant.role !== "assistant") return undefined;
    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return undefined;
    const tokens = calculateLiveContextTokens(assistant.usage);
    return tokens === undefined ? undefined : { tokens };
}

export class LiveContextController {
    private readonly lifecycle: SessionLifecycle;
    private readonly requestRender: () => void;
    private override: LiveContextOverride | undefined;
    private overrideGeneration: number | undefined;
    private cancelScheduledRender: (() => void) | undefined;
    private scheduledGeneration: number | undefined;

    constructor(lifecycle: SessionLifecycle, requestRender: () => void) {
        this.lifecycle = lifecycle;
        this.requestRender = requestRender;
    }

    get(): LiveContextOverride | undefined {
        return this.override;
    }

    update(message: unknown): boolean {
        const next = liveContextFromMessage(message);
        if (!next || !this.lifecycle.isCurrent()) return false;
        const generation = this.lifecycle.currentGeneration();
        if (this.overrideGeneration === generation && this.override?.tokens === next.tokens)
            return false;
        this.override = next;
        this.overrideGeneration = generation;
        if (this.cancelScheduledRender && this.scheduledGeneration !== generation) {
            this.cancelScheduledRender = undefined;
            this.scheduledGeneration = undefined;
        }
        if (!this.cancelScheduledRender) {
            this.scheduledGeneration = generation;
            this.cancelScheduledRender = this.lifecycle.defer(() => {
                this.cancelScheduledRender = undefined;
                this.scheduledGeneration = undefined;
                if (this.override) this.requestRender();
            }, 250);
        }
        return true;
    }

    clear(): void {
        this.override = undefined;
        this.overrideGeneration = undefined;
        this.cancelScheduledRender?.();
        this.cancelScheduledRender = undefined;
        this.scheduledGeneration = undefined;
    }
}

export type FooterState = GitStatusSummary & {
    modelLabel: string;
    modelId: string;
    modelName: string;
    providerLabel: string;
    tokenLabel: string;
    usageTotals: UsageTotals;
    autoCompaction: boolean;
    sessionStartEpoch?: number;
};

export function createInitialState(gitDefaults: GitStatusSummary): FooterState {
    return {
        modelLabel: "no-model",
        modelId: "",
        modelName: "",
        providerLabel: "Unknown",
        tokenLabel: "↑0 ↓0",
        usageTotals: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            latestCacheHitRate: undefined,
            cost: 0,
        },
        autoCompaction: false,
        sessionStartEpoch: Date.now(),
        ...gitDefaults,
    };
}

export function modelLabelFor(
    state: Pick<FooterState, "modelId" | "modelName">,
    source: ModelLabelSource,
): string {
    return source === "name"
        ? state.modelName || state.modelId || "no-model"
        : state.modelId || "no-model";
}

export function syncUsageState(
    state: FooterState,
    totals: UsageTotals,
    cacheHitIcon: string,
): void {
    state.tokenLabel = buildTokenLabel(totals, cacheHitIcon);
    state.usageTotals = totals;
}

/** Refresh model identity without rescanning usage or project state. */
export function syncModelState(state: FooterState, model: ExtensionContext["model"]): void {
    state.modelId = model?.id ?? "";
    state.modelName = model?.name ?? "";
    state.modelLabel = modelLabelFor(state, "id");
    state.providerLabel = formatProviderLabel(model?.provider);
}

export function syncState(
    state: FooterState,
    ctx: ExtensionContext,
    usageTotals: UsageTotals,
    cacheHitIcon: string,
): void {
    syncModelState(state, ctx.model);
    syncUsageState(state, usageTotals, cacheHitIcon);
}

/** Value snapshot of project fields, excluding unrelated session state. */
export function projectStateSnapshot(
    state: FooterState,
    cwd: string | undefined,
    root: string | undefined,
): string {
    return JSON.stringify([
        cwd,
        root,
        state.branch,
        state.dirty,
        state.ahead,
        state.behind,
        state.conflicted,
        state.untracked,
        state.modified,
        state.staged,
        state.renamed,
        state.deleted,
        state.typechanged,
    ]);
}

/**
 * Apply a project refresh (git) onto footer state, preserving
 * last-good values on transient errors and clearing on cwd change / not-a-repo.
 *
 * Returns the cwd to store as `previousCwd` for the next refresh.
 */
export function applyProjectRefreshToState(
    state: FooterState,
    args: {
        cwd: string;
        previousCwd: string | undefined;
        git: GitReadResult;
    },
): string {
    const cwdChanged = args.previousCwd !== undefined && args.previousCwd !== args.cwd;

    if (cwdChanged) {
        Object.assign(state, emptyGitStatus());
    }

    if (args.git.kind === "ok") {
        Object.assign(state, args.git.status);
    } else if (args.git.kind === "not_a_repo") {
        Object.assign(state, emptyGitStatus());
    }
    // kind === "error": keep previous git fields (unless cwdChanged already cleared)

    return args.cwd;
}

const separatorText = {
    pipe: " | ",
    dot: " · ",
    chevron: " › ",
    none: " ",
} as const satisfies Record<SeparatorStyle, string>;

export function installFooter(
    ctx: ExtensionContext,
    state: FooterState,
    getConfig: () => ZentuiConfig,
    hooks: {
        setRequestRender: (fn: (() => void) | undefined) => void;
        scheduleProjectRefresh: (ctx: ExtensionContext) => void;
        getThinkingLevel?: () => string | undefined;
        getFastMode?: () => string | undefined;
        getLiveContext?: () => LiveContextOverride | undefined;
        getCustomVariables?: () => ReadonlyMap<string, string>;
        getHostTemplateValues?: (names: ReadonlySet<string>) => HostTemplateValues | undefined;
        onDispose?: () => void;
        onProjectChanged?: () => void;
        beforeRender?: () => void;
    },
): void {
    ctx.ui.setFooter((tui, theme, footerData) => {
        hooks.setRequestRender(() => tui.requestRender());
        const unsubscribeBranch = footerData.onBranchChange(() => {
            hooks.onProjectChanged?.();
            hooks.scheduleProjectRefresh(ctx);
            tui.requestRender();
        });

        return {
            dispose: () => {
                unsubscribeBranch();
                hooks.setRequestRender(undefined);
                hooks.onDispose?.();
            },
            invalidate() {},
            render: function renderFooter(
                width: number,
                contextSnapshot?: ContextUsageSnapshot,
                builtinSnapshots = new Map<string, string>(),
            ): string[] {
                if (width <= 0) return [""];
                hooks.beforeRender?.();
                const config = getConfig();
                const footer = config.components.footer;
                const compactFormat = compiledFooterFormat(
                    footer.styles.starship.compactFormat,
                    FOOTER_FORMAT_ALIASES,
                );
                const compactReferences = compactFormat.references;
                const colorSource = config.components.footer.colorSource;
                const pathDisplay = config.components.footer.styles.starship.pathDisplay;
                const formattedCwd = sanitizeEditorMetadataText(
                    formatCwdLabel(ctx.cwd, config.icons.cwd, {
                        mode: pathDisplay.mode,
                        depth: pathDisplay.depth,
                    }),
                );
                const branch = sanitizeEditorMetadataText(state.branch ?? "") || undefined;
                const innerWidth = Math.max(1, width - 2);
                const cwdLabel = renderStyleForSource(
                    theme,
                    colorSource,
                    componentColor(config, "footer", "cwd"),
                    formattedCwd,
                );
                const needsSessionName = compactReferences.includes("session_name");
                const sessionName =
                    needsSessionName && !builtinSnapshots.has("session_name")
                        ? sanitizeEditorMetadataText(ctx.sessionManager.getSessionName() ?? "")
                        : "";
                const sessionNameLabel =
                    builtinSnapshots.get("session_name") ??
                    (sessionName
                        ? renderStyleForSource(
                              theme,
                              colorSource,
                              componentColor(config, "footer", "sessionName"),
                              sessionName,
                          )
                        : "");
                if (needsSessionName) builtinSnapshots.set("session_name", sessionNameLabel);
                const branchText = branch
                    ? formatGitBranchText(
                          branch,
                          config.components.footer.styles.starship.gitBranch.maxLength,
                      )
                    : undefined;
                const needsContext =
                    compactReferences.includes("context") ||
                    (state.autoCompaction && compactReferences.includes("auto_compaction"));
                // Reuse only within this render, including resolved unknown usage.
                const context =
                    contextSnapshot ??
                    (needsContext
                        ? resolveContextUsage(ctx, hooks.getLiveContext?.())
                        : { percent: undefined, contextWindow: undefined });
                const { percent: contextPercent, contextWindow } = context;
                const contextLabel = buildContextDisplayLabel({
                    percent: contextPercent,
                    contextWindow,
                    style: "text",
                });
                const tier = contextColorTier(
                    contextPercent,
                    config.components.footer.styles.starship.contextThresholds,
                );
                const contextColor =
                    tier === "error"
                        ? componentColor(config, "footer", "contextError")
                        : tier === "warning"
                          ? componentColor(config, "footer", "contextWarning")
                          : componentColor(config, "footer", "contextNormal");
                const gitColor = (text: string) =>
                    renderStyleForSource(
                        theme,
                        colorSource,
                        componentColor(config, "footer", "gitBranch"),
                        text,
                    );
                const gitStatusColor = (text: string) =>
                    renderStyleForSource(
                        theme,
                        colorSource,
                        componentColor(config, "footer", "gitStatus"),
                        text,
                    );
                const gitIcon = config.icons.git ? gitColor(config.icons.git) : "";
                const sepLabel = renderStyleForSource(
                    theme,
                    colorSource,
                    componentColor(config, "footer", "separator"),
                    separatorText[config.components.footer.styles.starship.separator],
                );
                const allStatus = [
                    state.conflicted > 0 ? config.icons.conflicted : "",
                    state.deleted > 0 ? config.icons.deleted : "",
                    state.renamed > 0 ? config.icons.renamed : "",
                    state.modified > 0 ? config.icons.modified : "",
                    state.typechanged > 0 ? config.icons.typechanged : "",
                    state.staged > 0 ? config.icons.staged : "",
                    state.untracked > 0 ? config.icons.untracked : "",
                ].join("");
                const aheadBehind = (() => {
                    if (state.ahead > 0 && state.behind > 0) return config.icons.diverged;
                    if (state.ahead > 0) return config.icons.ahead;
                    if (state.behind > 0) return config.icons.behind;
                    return "";
                })();
                const statusBlock =
                    allStatus || aheadBehind ? gitStatusColor(`[${allStatus}${aheadBehind}]`) : "";
                const renderBuiltInVariable = (name: string): string => {
                    const canonical = FOOTER_FORMAT_ALIASES[name] ?? name;
                    if (isHostTemplateVariable(canonical))
                        return builtinSnapshots.get(canonical) ?? "";
                    switch (canonical) {
                        case "cwd":
                            return cwdLabel;
                        case "session_name":
                            return sessionNameLabel;
                        case "git_branch":
                            return branchText
                                ? gitIcon
                                    ? `${gitIcon} ${gitColor(branchText)}`
                                    : gitColor(branchText)
                                : "";
                        case "git_status":
                            return statusBlock;
                        case "context": {
                            const label = renderStyleForSource(
                                theme,
                                colorSource,
                                contextColor,
                                contextLabel,
                            );
                            return state.autoCompaction
                                ? `${label} ${renderStyleForSource(theme, colorSource, contextColor, "(auto)")}`
                                : label;
                        }
                        case "tokens":
                            return renderStyleForSource(
                                theme,
                                colorSource,
                                componentColor(config, "footer", "tokens"),
                                state.tokenLabel,
                            );
                        case "sep":
                            return sepLabel;
                        default:
                            return "";
                    }
                };
                // Reserve actual referenced builtin output, not just static state. Reuse the
                // same values during scans, packing and fallback so callbacks cannot collide later.
                const builtinNames = new Set<string>(FOOTER_FORMAT_VARIABLES);
                for (const name of compactReferences) {
                    if (builtinNames.has(name) && !builtinSnapshots.has(name))
                        builtinSnapshots.set(name, renderBuiltInVariable(name));
                }
                const renderVariable = (name: string): string => {
                    const canonical = FOOTER_FORMAT_ALIASES[name] ?? name;
                    if (builtinSnapshots.has(canonical))
                        return builtinSnapshots.get(canonical) ?? "";
                    return renderBuiltInVariable(name);
                };
                const extensionLeftSegments: string[] = [];
                const extensionMiddleSegments: string[] = [];
                const extensionRightSegments: string[] = [];
                const chunkBudget = compactChunkBudget(innerWidth);
                const compactCwdLabel = truncateFooterText(cwdLabel, chunkBudget, "…");
                const compactSessionNameLabel = truncateFooterText(
                    sessionNameLabel,
                    Math.max(1, chunkBudget - visibleWidth("in ")),
                    "…",
                );
                const compactBranchBudget = Math.max(
                    1,
                    chunkBudget -
                        visibleWidth("on ") -
                        (statusBlock ? visibleWidth(statusBlock) + 1 : 0),
                );
                const compactBranchLabel = truncateFooterText(
                    renderVariable("git_branch"),
                    compactBranchBudget,
                    "…",
                );
                const renderCompactVariable = (name: string): string => {
                    const canonical = FOOTER_FORMAT_ALIASES[name] ?? name;
                    switch (canonical) {
                        case "cwd":
                            return compactCwdLabel;
                        case "session_name":
                            return compactSessionNameLabel;
                        case "git_branch":
                            return compactBranchLabel;
                        default:
                            return renderVariable(name);
                    }
                };
                const renderCompactChunks = (
                    chunks: readonly CompiledCompactChunk[],
                ): CompactLayoutChunk[] => {
                    const compactChunks: CompactLayoutChunk[] = [];
                    for (const chunk of chunks) {
                        if (chunk.kind === "extensions") {
                            const statuses = [
                                ...extensionLeftSegments,
                                ...extensionMiddleSegments,
                                ...extensionRightSegments,
                            ];
                            for (const [index, text] of statuses.entries()) {
                                compactChunks.push({
                                    text,
                                    boundary: index === 0 ? chunk.boundary : "space",
                                });
                            }
                            continue;
                        }
                        let rendered = stripOrphanSeparators(
                            renderFormatTokens(chunk.tokens, renderCompactVariable),
                        );
                        const references = chunk.references;
                        if (
                            ["cwd", "session_name", "git_branch"].some((name) =>
                                references.includes(name),
                            )
                        ) {
                            rendered = truncateFooterText(rendered, chunkBudget, "…");
                        }
                        if (rendered)
                            compactChunks.push({ text: rendered, boundary: chunk.boundary });
                    }
                    return compactChunks;
                };
                const compact = compactFormat.compact;
                const compactLeft = renderCompactChunks(compact.left);
                const compactRight = renderCompactChunks(compact.right);
                const rows = compact.alignRight
                    ? packCompactZones(
                          compactLeft,
                          compactRight,
                          innerWidth,
                          footer.styles.starship.compactMaxLines,
                          sepLabel,
                      )
                    : packCompactChunks(
                          compactLeft,
                          innerWidth,
                          footer.styles.starship.compactMaxLines,
                          sepLabel,
                      );
                return rows.map((row) => {
                    const framed = width > 2 ? ` ${truncateFooterText(row, width - 2, "")} ` : row;
                    return truncateFooterText(framed, width, "");
                });
            },
        };
    });
}
