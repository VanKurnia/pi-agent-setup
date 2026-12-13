import {
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Box, Container, MouseRegion, Text, type Component } from "@earendil-works/pi-tui";
import { type AssistantMessage, contentText, uuidv7 } from "@earendil-works/pi-ai";
import {
    type EntryRenderer,
    estimateTokens,
    type ExtensionAPI,
    type ExtensionContext,
    type MessageRenderer,
    type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
    getBlackholeDataDir,
    isModelTarget,
    loadBlackholeConfig,
    type BlackholeConfig,
} from "./config.ts";

type Theme = Parameters<MessageRenderer>[2];

// ── Types ───────────────────────────────────────────────────────────────────

export type ObservationRelevance = "low" | "medium" | "high" | "critical";
export type CoverageTier = "none" | "partial" | "strong";

export interface PendingObservation {
    id: string;
    text: string;
    /** Entry ids this observation was extracted from; filtered against the chunk it was shown. */
    sourceEntryIds?: string[];
    /** Drop resistance, set by the observer. Absent on stores written before this field existed. */
    relevance?: ObservationRelevance;
    createdAt: number;
}

export interface PendingReflection {
    id: string;
    text: string;
    /** Observation ids this reflection was synthesized from — the dropper's coverage evidence. */
    supportingObservationIds?: string[];
    createdAt: number;
}

export interface PendingOMState {
    observations: PendingObservation[];
    reflections: PendingReflection[];
    lastObservedEntryId?: string;
    lastReflectedEntryId?: string;
    /** Consecutive observer cycles that extracted nothing from the same chunk head. */
    observerStallCount?: number;
    /** Entry id at the head of the chunk that stalled; a different head resets the counter. */
    observerStallEntryId?: string;
    /** Entry cursor of the last dropper evaluation, so accumulated data can re-arm it. */
    lastDropperEntryId?: string;
    /** Pool identity the dropper last evaluated; an unchanged pool is not re-evaluated. */
    lastDropperPoolSignature?: string;
}

const OBSERVATION_RELEVANCES = new Set<ObservationRelevance>(["low", "medium", "high", "critical"]);

function isRelevance(value: unknown): value is ObservationRelevance {
    return typeof value === "string" && OBSERVATION_RELEVANCES.has(value as ObservationRelevance);
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
}

// ── Storage ─────────────────────────────────────────────────────────────────

/** Live sessions keep their memory this long after their last write. */
const STORE_MAX_AGE_DAYS = 14;

export function getPendingFilePath(sessionId: string): string {
    return join(getBlackholeDataDir(), `${sessionId}-pending.json`);
}

function getPendingBackupPath(sessionId: string): string {
    return join(getBlackholeDataDir(), `${sessionId}-pending.stale.json`);
}

/** Parse one store file; undefined when it is missing, unreadable or corrupt. */
function readStateFile(filePath: string): PendingOMState | undefined {
    if (!existsSync(filePath)) return undefined;
    try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        const observations: PendingObservation[] = (
            Array.isArray(parsed.observations) ? parsed.observations : []
        )
            .filter(
                (item: unknown): item is PendingObservation =>
                    typeof (item as PendingObservation)?.id === "string",
            )
            .map((item: PendingObservation) => ({
                ...item,
                sourceEntryIds: stringArray(item.sourceEntryIds),
                relevance: isRelevance(item.relevance) ? item.relevance : "medium",
            }));
        const reflections: PendingReflection[] = (
            Array.isArray(parsed.reflections) ? parsed.reflections : []
        )
            .filter(
                (item: unknown): item is PendingReflection =>
                    typeof (item as PendingReflection)?.id === "string",
            )
            .map((item: PendingReflection) => ({
                ...item,
                supportingObservationIds: stringArray(item.supportingObservationIds),
            }));
        return {
            observations,
            reflections,
            lastObservedEntryId:
                typeof parsed.lastObservedEntryId === "string"
                    ? parsed.lastObservedEntryId
                    : undefined,
            lastReflectedEntryId:
                typeof parsed.lastReflectedEntryId === "string"
                    ? parsed.lastReflectedEntryId
                    : undefined,
            observerStallCount:
                typeof parsed.observerStallCount === "number"
                    ? parsed.observerStallCount
                    : undefined,
            observerStallEntryId:
                typeof parsed.observerStallEntryId === "string"
                    ? parsed.observerStallEntryId
                    : undefined,
            lastDropperEntryId:
                typeof parsed.lastDropperEntryId === "string"
                    ? parsed.lastDropperEntryId
                    : undefined,
            lastDropperPoolSignature:
                typeof parsed.lastDropperPoolSignature === "string"
                    ? parsed.lastDropperPoolSignature
                    : undefined,
        };
    } catch {
        return undefined;
    }
}

export function readPendingState(sessionId: string): PendingOMState {
    const main = readStateFile(getPendingFilePath(sessionId));
    if (main) return main;
    // Main file missing or unreadable: recover the last good state instead of
    // reporting "no memory". A corrupt main file is left in place as evidence.
    return readStateFile(getPendingBackupPath(sessionId)) ?? { observations: [], reflections: [] };
}

export function writePendingState(sessionId: string, state: PendingOMState): void {
    const dataDir = getBlackholeDataDir();
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    const filePath = getPendingFilePath(sessionId);
    const tmpPath = `${filePath}.tmp`;
    // Rotate only a file we can still read: a corrupt main file must never
    // displace a good backup.
    if (readStateFile(filePath)) {
        try {
            copyFileSync(filePath, getPendingBackupPath(sessionId));
        } catch {
            // Backup is best-effort; the atomic write below still protects the store.
        }
    }
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmpPath, filePath);
}

/**
 * Forget one session's memory. Both stores go: `readPendingState` recovers from
 * the backup, and a leftover tmp file would be renamed into place by the next
 * write. Best effort — a missing file is the desired end state.
 */
export function clearSessionMemory(sessionId: string): void {
    for (const filePath of [
        getPendingFilePath(sessionId),
        getPendingBackupPath(sessionId),
        `${getPendingFilePath(sessionId)}.tmp`,
    ]) {
        try {
            unlinkSync(filePath);
        } catch {
            // Already gone, or locked by a worker still writing it.
        }
    }
}

// ── Summarization for Compaction ───────────────────────────────────────────

/** Token estimate for plain memory text (chars / 4), used by every pool bound. */
export function estimateTextTokens(text: string): number {
    return Math.ceil(text.length / 4);
}

/**
 * Newest-first selection of the memory that is safe to show the model, bounded by
 * the configured pool budgets. Returns oldest→newest so rendered output is stable.
 */
export function activeMemory(
    state: PendingOMState,
    config: BlackholeConfig,
    opts?: { observationBudget?: number },
): { reflections: PendingReflection[]; observations: PendingObservation[] } {
    const reflectionBudget = config.reflectionsPoolMaxTokens ?? 8000;
    const observationBudget = opts?.observationBudget ?? config.observationsPoolMaxTokens ?? 40000;

    const pick = <T extends { text: string }>(items: T[], budget: number): T[] => {
        const kept: T[] = [];
        let used = 0;
        for (let i = items.length - 1; i >= 0; i--) {
            const cost = estimateTextTokens(items[i].text);
            if (used + cost > budget && kept.length > 0) break;
            kept.unshift(items[i]);
            used += cost;
        }
        return kept;
    };

    return {
        reflections: pick(state.reflections, reflectionBudget),
        observations: pick(state.observations, observationBudget),
    };
}

/**
 * Trim a state in place to the pool budgets (observations down to the target,
 * reflections down to their pool). Pure except for the state mutation; the caller
 * persists and notifies.
 */
export function trimForDropper(
    state: PendingOMState,
    config: BlackholeConfig,
): { droppedObservations: number; droppedReflections: number } {
    const trim = <T extends { text: string }>(items: T[], budget: number): number => {
        let tokens = items.reduce((sum, item) => sum + estimateTextTokens(item.text), 0);
        let dropped = 0;
        while (items.length > 0 && tokens > budget) {
            tokens -= estimateTextTokens(items[0].text);
            items.shift();
            dropped++;
        }
        return dropped;
    };

    return {
        droppedObservations: trim(state.observations, config.observationsPoolTargetTokens ?? 20000),
        droppedReflections: trim(state.reflections, config.reflectionsPoolMaxTokens ?? 8000),
    };
}

/** Trim the reflection pool to its own budget; the observations bound is the dropper's job. */
export function trimReflectionPool(state: PendingOMState, config: BlackholeConfig): number {
    const budget = config.reflectionsPoolMaxTokens ?? 8000;
    let tokens = state.reflections.reduce((sum, item) => sum + estimateTextTokens(item.text), 0);
    let dropped = 0;
    while (state.reflections.length > 0 && tokens > budget) {
        tokens -= estimateTextTokens(state.reflections[0].text);
        state.reflections.shift();
        dropped++;
    }
    return dropped;
}

/**
 * Re-anchor cursors whose entry id no longer exists in the branch (a compaction
 * rewrote history). Mutates `state`, returns whether anything changed.
 */
export function reanchorMissingCursors(
    state: PendingOMState,
    entries: Array<{ id?: string }>,
): boolean {
    const ids = new Set<string>();
    let newestId: string | undefined;
    for (const entry of entries) {
        if (entry.id) {
            ids.add(entry.id);
            newestId = entry.id;
        }
    }
    let changed = false;
    if (state.lastObservedEntryId && !ids.has(state.lastObservedEntryId)) {
        state.lastObservedEntryId = newestId;
        changed = true;
    }
    if (state.lastReflectedEntryId && !ids.has(state.lastReflectedEntryId)) {
        state.lastReflectedEntryId = newestId;
        changed = true;
    }
    return changed;
}

export function buildOmCompactionSummary(sessionId: string): string {
    const { reflections, observations } = activeMemory(
        readPendingState(sessionId),
        loadBlackholeConfig(),
    );
    const sections: string[] = [];

    if (reflections.length > 0) {
        sections.push(
            `#### Key Reflections\n${reflections.map((r) => `- [${r.id}] ${r.text}`).join("\n")}`,
        );
    }
    if (observations.length > 0) {
        sections.push(
            `#### Key Observations\n${observations.map((o) => `- [${o.id}] ${o.text}`).join("\n")}`,
        );
    }

    return sections.join("\n\n");
}

/** 12 lowercase hex chars — the id `recall` resolves and its drill-down contract expects. */
function observationId(): string {
    return uuidv7().replace(/-/g, "").slice(-12);
}

export function estimateEntryTokens(entry: SessionEntry): number {
    if (entry.type === "message") return estimateTokens(entry.message);
    if (entry.type === "custom_message") return estimateTextTokens(String(entry.content));
    return 0;
}

export function calculateTokensAfter(entries: SessionEntry[], cursorId?: string): number {
    let startIndex = -1;
    if (cursorId) {
        startIndex = entries.findIndex((e) => e.id === cursorId);
        // A cursor that vanished (compaction rewrote the branch) means "unknown
        // position", not "count everything" — counting the whole branch here
        // made the observer replay the entire conversation.
        if (startIndex === -1) return 0;
    }
    let tokens = 0;
    for (let i = startIndex + 1; i < entries.length; i++) {
        tokens += estimateEntryTokens(entries[i]);
    }
    return tokens;
}

export function formatChunkEntries(
    entries: SessionEntry[],
    maxTokens = 60000,
): { text: string; entryIds: string[]; lastEntryId?: string } {
    let totalTokens = 0;
    const kept: SessionEntry[] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
        const est = estimateEntryTokens(entries[i]);
        if (totalTokens + est > maxTokens && kept.length > 0) break;
        totalTokens += est;
        kept.unshift(entries[i]);
    }

    const blocks: string[] = [];
    const entryIds: string[] = [];
    for (const entry of kept) {
        if (entry.type !== "message") continue;
        const { role } = entry.message;
        // Custom message variants (branch summary, bash execution) carry no `content`.
        const content = "content" in entry.message ? entry.message.content : "";
        const text = Array.isArray(content)
            ? content
                  .map((block) => (block.type === "text" ? block.text : JSON.stringify(block)))
                  .join(" ")
            : content;
        if (text.trim()) {
            blocks.push(`[Source entry id: ${entry.id}]\n[${role.toUpperCase()}]: ${text.trim()}`);
            entryIds.push(entry.id);
        }
    }
    // `lastEntryId` is the last entry the model could actually see, which is what
    // the cursor may advance over — not the last entry that was weighed.
    return { text: blocks.join("\n\n"), entryIds, lastEntryId: entryIds.at(-1) };
}

// ── Observer/reflector reply protocol ────────────────────────────────────────

export interface ObservationReplyItem {
    text: string;
    relevance: ObservationRelevance;
    sourceEntryIds: string[];
}

const OBSERVATION_LINE = /^\[(low|medium|high|critical)\]\s*\(src:\s*([^)]*)\)\s*([\s\S]+)$/i;
const COMPLETE_LINE = /^\[?complete\]?$/i;

/**
 * Parse an observer reply into observations. Unknown source ids are dropped from an item, never the
 * item itself, and an item with no valid source id is discarded — coverage must be traceable.
 */
export function parseObservationReply(
    text: string,
    allowedEntryIds: ReadonlySet<string>,
): { items: ObservationReplyItem[]; complete: boolean } {
    const items: ObservationReplyItem[] = [];
    let complete = false;
    for (const raw of text.split("\n")) {
        const line = raw.trim().replace(/^[*-]\s*/, "");
        if (line.length === 0) continue;
        if (COMPLETE_LINE.test(line)) {
            complete = true;
            continue;
        }
        const match = OBSERVATION_LINE.exec(line);
        if (!match) continue;
        const sourceEntryIds = match[2]
            .split(",")
            .map((id) => id.trim())
            .filter((id) => allowedEntryIds.has(id));
        const body = match[3].trim();
        if (sourceEntryIds.length === 0 || body.length === 0) continue;
        items.push({
            text: body,
            relevance: match[1].toLowerCase() as ObservationRelevance,
            sourceEntryIds: [...new Set(sourceEntryIds)],
        });
    }
    return { items, complete };
}

const CITES = /\s*\(cites:\s*([^)]*)\)\s*$/i;

/** Parse a reflector reply: citations are stripped from the text and filtered to known ids. */
export function parseReflectionReply(
    text: string,
    allowedObservationIds: ReadonlySet<string>,
): { text: string; supportingObservationIds: string[] } | undefined {
    const line = text.trim().replace(/^[*-]\s*/, "");
    if (line.length === 0) return undefined;
    const match = CITES.exec(line);
    const body = (match ? line.slice(0, match.index) : line).trim();
    if (body.length === 0) return undefined;
    const supportingObservationIds = match
        ? [
              ...new Set(
                  match[1]
                      .split(",")
                      .map((id) => id.trim())
                      .filter((id) => allowedObservationIds.has(id)),
              ),
          ]
        : [];
    return { text: body, supportingObservationIds };
}

/** How many distinct reflections cite each observation: 0 → none, 1 → partial, 2+ → strong. */
export function coverageById(
    observations: readonly PendingObservation[],
    reflections: readonly PendingReflection[],
): Map<string, CoverageTier> {
    const counts = new Map<string, number>();
    for (const reflection of reflections) {
        for (const id of new Set(reflection.supportingObservationIds ?? [])) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    return new Map(
        observations.map((observation) => {
            const cited = counts.get(observation.id) ?? 0;
            const tier: CoverageTier = cited === 0 ? "none" : cited === 1 ? "partial" : "strong";
            return [observation.id, tier];
        }),
    );
}

export interface ObserverAdvance {
    /** Cursor to persist; undefined means "leave the previous cursor in place". */
    cursor?: string;
    stallCount: number;
    stallEntryId?: string;
    /** True when the whole chunk was skipped after repeated empty extractions. */
    skipped: boolean;
}

/** Longest contiguous prefix of `chunkEntryIds` that the reply actually cited. */
export function contiguousCursor(
    chunkEntryIds: readonly string[],
    cited: ReadonlySet<string>,
    complete: boolean,
): string | undefined {
    if (complete) return chunkEntryIds.at(-1);
    let cursor: string | undefined;
    for (const id of chunkEntryIds) {
        if (!cited.has(id)) break;
        cursor = id;
    }
    return cursor;
}

/**
 * Decide the next observer cursor. A reply that cites nothing must not move it past unread text;
 * a chunk that yields nothing three times in a row is skipped loudly instead of being retried for
 * the rest of the session.
 */
export function decideObserverAdvance(input: {
    chunkEntryIds: readonly string[];
    cited: ReadonlySet<string>;
    complete: boolean;
    stallCount?: number;
    stallEntryId?: string;
}): ObserverAdvance {
    const cursor = contiguousCursor(input.chunkEntryIds, input.cited, input.complete);
    if (cursor) return { cursor, stallCount: 0, stallEntryId: undefined, skipped: false };

    const head = input.chunkEntryIds[0];
    const stallCount = input.stallEntryId === head ? (input.stallCount ?? 0) + 1 : 1;
    if (stallCount >= 3) {
        return {
            cursor: input.chunkEntryIds.at(-1),
            stallCount: 0,
            stallEntryId: undefined,
            skipped: true,
        };
    }
    return { stallCount, stallEntryId: head, skipped: false };
}

/** Observations the reflector has not been given evidence about, oldest first, within a budget. */
export function uncoveredObservations(
    state: PendingOMState,
    maxTokens: number,
): PendingObservation[] {
    const covered = coverageById(state.observations, state.reflections);
    const kept: PendingObservation[] = [];
    let tokens = 0;
    for (const observation of state.observations) {
        if (covered.get(observation.id) !== "none") continue;
        const cost = estimateTextTokens(observation.text);
        if (tokens + cost > maxTokens && kept.length > 0) break;
        tokens += cost;
        kept.push(observation);
    }
    return kept;
}

/** Smallest chunk worth sending; below this the cycle is skipped instead of dispatched. */
export const MIN_CHUNK_TOKENS = 2000;

/** Output room reserved per call, capped by the model's own completion limit. */
export function outputReserveTokens(model: { maxTokens: number }): number {
    return Math.min(model.maxTokens, 2048);
}

/**
 * Token budget for the conversation chunk: the configured cap, shrunk to what the window leaves
 * after the preamble, the static instruction text and the output reserve.
 */
export function chunkTokenBudget(input: {
    contextWindow?: number;
    preambleTokens: number;
    staticTokens: number;
    configuredMax: number;
    outputReserve: number;
}): number {
    if (!input.contextWindow || input.contextWindow <= 0) return input.configuredMax;
    return Math.min(
        input.configuredMax,
        input.contextWindow - input.preambleTokens - input.staticTokens - input.outputReserve,
    );
}

// ── Background Worker Pipeline ──────────────────────────────────────────────

export const ANSI_BLUE = "\x1b[38;2;122;162;247m";
export const ANSI_ORANGE = "\x1b[38;2;255;158;100m";
export const ANSI_GREEN = "\x1b[38;2;158;206;106m";
export const ANSI_WHITE = "\x1b[38;2;230;235;255m";
export const ANSI_RESET = "\x1b[39m";

let isConsolidationRunning = false;

const WORKER_TIMEOUT_MS = 120_000;
const WORKER_COOLDOWN_MS = 5 * 60_000;

/** In-memory only: a restart clears it. Keys are worker names. */
const workerCooldowns = new Map<string, number>();

export function isWorkerCoolingDown(name: string, now = Date.now()): boolean {
    const until = workerCooldowns.get(name);
    return until !== undefined && now < until;
}

export function markWorkerFailure(name: string, now = Date.now()): void {
    workerCooldowns.set(name, now + WORKER_COOLDOWN_MS);
}

export function clearWorkerCooldown(name: string): void {
    workerCooldowns.delete(name);
}

/**
 * Run one model stream with a hard timeout so a hung provider cannot hold the
 * background pipeline open forever.
 */
export async function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`worker timeout after ${ms}ms`)), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function notifyWorkerFailure(
    pi: ExtensionAPI,
    config: BlackholeConfig,
    name: "observer" | "reflector" | "dropper",
    err: unknown,
): void {
    if (config.showWorkerMessages === false) return;
    const message = err instanceof Error ? err.message : String(err);
    notifyWorkerAction(
        pi,
        name,
        `${ANSI_ORANGE}${ANSI_RESET} ${ANSI_BLUE}[blackhole:${name}]${ANSI_RESET}${ANSI_WHITE} - worker error; paused for ${Math.round(WORKER_COOLDOWN_MS / 60000)} minutes${ANSI_RESET}`,
        `${ANSI_WHITE}${message}${ANSI_RESET}`,
    );
}

function formatBoxBg(text: string, theme?: Theme): string {
    const mode = typeof theme?.getColorMode === "function" ? theme.getColorMode() : "truecolor";
    if (mode === "256color") {
        return `\x1b[48;5;234m${text}\x1b[49m`;
    }
    return `\x1b[48;2;26;27;38m${text}\x1b[49m`;
}

export class WorkerMessageComponent extends Box {
    expanded = false;
    summaryLine: string;
    detailText?: string;
    theme?: Theme;

    constructor(summaryLine: string, detailText?: string, initialExpanded = false, theme?: Theme) {
        super(1, 0, (t) => formatBoxBg(t, theme));
        this.summaryLine = summaryLine;
        this.detailText = detailText;
        this.expanded = initialExpanded;
        this.theme = theme;
        this.updateDisplay();
    }

    setExpanded(val: boolean): void {
        if (this.expanded !== val) {
            this.expanded = val;
            this.updateDisplay();
        }
    }

    updateDisplay(): void {
        this.clear();
        const content = new Container();
        content.addChild(new Text(this.summaryLine, 0, 0));
        if (this.expanded && this.detailText) {
            content.addChild(new Text(this.detailText, 0, 0));
        }
        this.addChild(
            new MouseRegion(content, (event) => {
                if (event.type === "click" && event.button === "left") {
                    this.setExpanded(!this.expanded);
                    return { handled: true };
                }
            }),
        );
    }
}

export function notifyWorkerAction(
    pi: ExtensionAPI,
    workerName: "observer" | "reflector" | "dropper",
    summary: string,
    details?: string,
): void {
    try {
        // A custom entry, not a custom message: entries render in the TUI but do
        // not participate in LLM context, which is what keeps worker noise and
        // ANSI escapes out of the model's conversation.
        pi.appendEntry(`blackhole:${workerName}`, { summary, details });
    } catch {
        // Non-interactive or testing fallback
    }
}

type WorkerName = "observer" | "reflector" | "dropper";

/**
 * Run one background-worker call under the failure guard: a failed or hung call pauses
 * that worker instead of retrying it every turn. Returns the raw reply, or undefined when
 * the worker was paused.
 */
async function runWorkerText(
    pi: ExtensionAPI,
    config: BlackholeConfig,
    name: WorkerName,
    call: () => Promise<AssistantMessage>,
): Promise<string | undefined> {
    try {
        const message = await withTimeout(call, WORKER_TIMEOUT_MS);
        clearWorkerCooldown(name);
        // The worker ran out of band: without this the footer's cost and `/session`
        // count every token the session spent except these. `responseModel` is the
        // model that answered, which is what pi's own out-of-band path attributes to.
        pi.appendUsage({
            kind: `blackhole:${name}`,
            provider: message.provider,
            model: message.responseModel ?? message.model,
            usage: message.usage,
        });
        return contentText(message.content);
    } catch (err) {
        markWorkerFailure(name);
        notifyWorkerFailure(pi, config, name, err);
        return undefined;
    }
}

/** The observer's static instruction text; a module constant so its token size is measurable. */
const OBSERVER_INSTRUCTIONS = `Extract 1-3 concise, factual observations from the NEW CONVERSATION CHUNK.

One line per observation, exactly this shape:
[relevance] (src: entryId, entryId) text

- relevance is one of low, medium, high, critical. Use critical for user constraints, preferences,
  corrections, or facts that must never be lost.
- src lists the [Source entry id: ...] labels of the entries that directly support the observation.
  Never invent ids, and never cite an id that is not in the chunk.
- text is single-line plain prose.
- Do not repeat facts already present in CURRENT REFLECTIONS or CURRENT OBSERVATIONS.

The final line of the reply is exactly:
[complete]

Write it only when the whole chunk has been covered. Omit it when the chunk was only partly
reviewed, so the rest can be offered again.`;

/** Observation input budget for one reflector call. */
const REFLECTOR_INPUT_MAX_TOKENS = 8000;

async function runReflectorWorker(
    ctx: ExtensionContext,
    config: BlackholeConfig,
    pi: ExtensionAPI,
    sessionId: string,
    state: PendingOMState,
    entries: SessionEntry[],
): Promise<void> {
    if (isWorkerCoolingDown("reflector")) return;
    if (state.observations.length === 0) return;
    const reflectThreshold = config.reflectAfterTokens ?? 25000;
    const tokensSinceReflect = calculateTokensAfter(entries, state.lastReflectedEntryId);
    if (tokensSinceReflect < reflectThreshold) return;

    const modelTarget = config.reflectorModel || config.model;
    if (!isModelTarget(modelTarget)) return;

    const candidates = uncoveredObservations(state, REFLECTOR_INPUT_MAX_TOKENS);
    if (candidates.length === 0) return;
    // Coverage is evidence, not a quota: a line already cited by a reflection is shown
    // with its tier so the model does not restate it, and an inflated support list would
    // make the observations behind it unsafe to drop.
    const coverage = coverageById(state.observations, state.reflections);
    const prompt = `Synthesize these observations into 1 concise, durable high-level reflection. Answer in one bullet; end it with (cites: id, id) naming the observations you actually used. It is better to answer (none) than to invent a reflection.\n${candidates
        .map(
            (o) =>
                `- [${o.id}] [${o.relevance ?? "medium"}] [coverage: ${coverage.get(o.id) ?? "none"}] ${o.text}`,
        )
        .join("\n")}`;

    const model = ctx.modelRegistry.find(modelTarget.provider, modelTarget.id) || ctx.model;
    if (!model) return;

    const reply = await runWorkerText(pi, config, "reflector", () =>
        ctx.modelRegistry.complete(model, {
            messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        }),
    );
    if (reply === undefined) return;

    const parsed = parseReflectionReply(reply, new Set(state.observations.map((o) => o.id)));
    if (!parsed) return;

    const newReflections: PendingReflection[] = [
        {
            id: observationId(),
            text: parsed.text,
            supportingObservationIds: parsed.supportingObservationIds,
            createdAt: Date.now(),
        },
    ];
    state.reflections.push(newReflections[0]);

    // The cursor moves only over entries the cited observations actually came from: nothing
    // was reflected about the rest of the branch, so it stays on offer.
    const citedEntries = new Set(
        state.observations
            .filter((o) => parsed.supportingObservationIds.includes(o.id))
            .flatMap((o) => o.sourceEntryIds ?? []),
    );
    const newest = entries.filter((e) => citedEntries.has(e.id)).at(-1);
    if (newest) state.lastReflectedEntryId = newest.id;

    trimReflectionPool(state, config);
    writePendingState(sessionId, state);
    if (newReflections.length > 0 && config.showWorkerMessages !== false) {
        notifyWorkerAction(
            pi,
            "reflector",
            `${ANSI_ORANGE}${ANSI_RESET} ${ANSI_BLUE}[blackhole:reflector]${ANSI_RESET}${ANSI_WHITE} - synthesized ${ANSI_RESET}${ANSI_GREEN}${newReflections.length} reflection(s)${ANSI_RESET}${ANSI_WHITE} from observations${ANSI_RESET}`,
            newReflections
                .map(
                    (r) =>
                        `${ANSI_WHITE}- [${ANSI_ORANGE}${r.id}${ANSI_WHITE}] ${r.text}${ANSI_RESET}`,
                )
                .join("\n"),
        );
    }
}

async function runDropperWorker(
    ctx: ExtensionContext,
    config: BlackholeConfig,
    pi: ExtensionAPI,
    sessionId: string,
    state: PendingOMState,
    entries: SessionEntry[],
    observedThisTurn: boolean,
    reflectedThisTurn: boolean,
): Promise<void> {
    if (isWorkerCoolingDown("dropper")) return;

    // Loaded on demand: a static import would pay for this module at boot, and it only
    // runs once the pool is under pressure.
    const dropper = await import("./dropper.ts");

    const poolTokens = state.observations.reduce((sum, o) => sum + estimateTextTokens(o.text), 0);
    if (state.observations.length === 0) {
        // A reflections-only overrun is a trim, never a model call.
        if (trimReflectionPool(state, config) > 0) writePendingState(sessionId, state);
        return;
    }

    const signature = dropper.poolSignature(state.observations);
    const shouldRun = dropper.shouldRunDropper(config, {
        poolTokens,
        observedThisTurn,
        reflectedThisTurn,
        tokensSinceDrop: calculateTokensAfter(entries, state.lastDropperEntryId),
        signature,
        lastSignature: state.lastDropperPoolSignature,
    });
    if (!shouldRun) {
        if (trimReflectionPool(state, config) > 0) writePendingState(sessionId, state);
        return;
    }

    const modelTarget = config.dropperModel || config.model;
    if (!isModelTarget(modelTarget)) {
        // No model to ask: fall back to the deterministic bound rather than keeping everything.
        const { droppedObservations, droppedReflections } = trimForDropper(state, config);
        if (droppedObservations + droppedReflections > 0) writePendingState(sessionId, state);
        return;
    }

    const model = ctx.modelRegistry.find(modelTarget.provider, modelTarget.id) || ctx.model;
    if (!model) return;

    const maxDrops = dropper.maxDropCountForPool(
        state.observations,
        poolTokens,
        config.observationsPoolMaxTokens ?? 40000,
    );
    const coverage = coverageById(state.observations, state.reflections);
    const prompt = dropper.buildDropperPrompt(
        config,
        state.observations,
        state.reflections,
        maxDrops,
        poolTokens,
    );

    const reply = await runWorkerText(pi, config, "dropper", () =>
        ctx.modelRegistry.complete(model, {
            messages: [
                { role: "system", content: dropper.DROPPER_SYSTEM, timestamp: Date.now() },
                { role: "user", content: prompt, timestamp: Date.now() },
            ],
        }),
    );
    if (reply === undefined) return;

    const proposed = dropper.parseDropIds(reply, new Set(state.observations.map((o) => o.id)));
    const selected = dropper.selectDropCandidates(proposed, state.observations, maxDrops, coverage);
    const drop = new Set(selected);
    if (drop.size > 0) {
        state.observations = state.observations.filter((o) => !drop.has(o.id));
    }

    state.lastDropperEntryId = entries.at(-1)?.id;
    // Record the pool this run judged: an untouched pool is not billed again.
    state.lastDropperPoolSignature = dropper.poolSignature(state.observations);

    const droppedReflections = trimReflectionPool(state, config);

    // A model that keeps answering "keep" cannot push the pool past its ceiling.
    const remaining = state.observations.reduce((sum, o) => sum + estimateTextTokens(o.text), 0);
    if (dropper.exceedsHardCeiling(remaining, config)) trimForDropper(state, config);

    writePendingState(sessionId, state);

    if (drop.size > 0 || droppedReflections > 0) {
        if (config.showWorkerMessages !== false) {
            notifyWorkerAction(
                pi,
                "dropper",
                `${ANSI_ORANGE}󰃢${ANSI_RESET} ${ANSI_BLUE}[blackhole:dropper]${ANSI_RESET}${ANSI_WHITE} - dropped ${ANSI_RESET}${ANSI_GREEN}${drop.size} observation(s)${ANSI_RESET}${ANSI_WHITE} and ${ANSI_RESET}${ANSI_GREEN}${droppedReflections} reflection(s)${ANSI_RESET}${ANSI_WHITE} (${ANSI_RESET}${ANSI_GREEN}${state.observations.length} / ${state.reflections.length} remaining${ANSI_RESET}${ANSI_WHITE})${ANSI_RESET}`,
                selected
                    .map(
                        (id) =>
                            `${ANSI_WHITE}- [${ANSI_ORANGE}${id}${ANSI_WHITE}] [coverage: ${coverage.get(id) ?? "none"}]${ANSI_RESET}`,
                    )
                    .join("\n"),
            );
        }
    }
}

export async function runBackgroundConsolidation(
    ctx: ExtensionContext,
    config: BlackholeConfig,
    pi: ExtensionAPI,
): Promise<void> {
    if (isConsolidationRunning || config.memory === false) return;
    const sessionId = ctx.sessionManager.getSessionId();
    isConsolidationRunning = true;
    try {
        const state = readPendingState(sessionId);
        const entries = ctx.sessionManager.getBranch();
        if (entries.length < 2) return;

        if (reanchorMissingCursors(state, entries)) {
            writePendingState(sessionId, state);
        }

        const observeThreshold = config.observeAfterTokens ?? 25000;
        const unobservedTokens = calculateTokensAfter(entries, state.lastObservedEntryId);
        const observationCountBefore = state.observations.length;

        // A labelled block: every early exit here skips the observer only, so a chunk that
        // cannot be sent never takes the reflector and the dropper down with it.
        observer: {
            if (isWorkerCoolingDown("observer")) break observer;
            if (unobservedTokens < observeThreshold) break observer;

            const modelTarget = config.observerModel || config.model;
            if (!isModelTarget(modelTarget)) break observer;

            let startIndex = -1;
            if (state.lastObservedEntryId) {
                startIndex = entries.findIndex((e) => e.id === state.lastObservedEntryId);
                // Belt-and-braces: a vanished anchor must never mean "from the
                // start of the branch" (replay would duplicate observations).
                if (startIndex === -1) return;
            }
            const unobservedEntries = entries
                .slice(startIndex + 1)
                .filter((e) => e.type === "message");

            const preamble = activeMemory(state, config, {
                observationBudget: Math.floor((config.observerChunkMaxTokens ?? 60000) * 0.3),
            });
            const model = ctx.modelRegistry.find(modelTarget.provider, modelTarget.id) || ctx.model;
            if (!model) break observer;

            const budget = chunkTokenBudget({
                contextWindow: model.contextWindow,
                preambleTokens: estimateTextTokens(
                    `${preamble.reflections.map((r) => `- ${r.text}`).join("\n")}${preamble.observations.map((o) => `- ${o.text}`).join("\n")}`,
                ),
                staticTokens: estimateTextTokens(OBSERVER_INSTRUCTIONS),
                configuredMax: config.observerChunkMaxTokens ?? 60000,
                outputReserve: outputReserveTokens(model),
            });
            if (budget < MIN_CHUNK_TOKENS) {
                if (config.showWorkerMessages !== false) {
                    notifyWorkerAction(
                        pi,
                        "observer",
                        `${ANSI_ORANGE}󰈈${ANSI_RESET} ${ANSI_BLUE}[blackhole:observer]${ANSI_RESET}${ANSI_WHITE} - skipped: context window cannot fit a chunk${ANSI_RESET}`,
                    );
                }
                break observer;
            }

            const chunk = formatChunkEntries(unobservedEntries, budget);
            if (chunk.entryIds.length === 0) break observer;

            const prompt = `You are a background observer compressing recent conversation into durable insights.\nCURRENT REFLECTIONS:\n${preamble.reflections.map((r) => `- ${r.text}`).join("\n") || "(None)"}\n\nCURRENT OBSERVATIONS:\n${preamble.observations.map((o) => `- ${o.text}`).join("\n") || "(None)"}\n\nNEW CONVERSATION CHUNK:\n${chunk.text}\n\n${OBSERVER_INSTRUCTIONS}`;

            const reply = await runWorkerText(pi, config, "observer", () =>
                ctx.modelRegistry.complete(model, {
                    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
                }),
            );
            // The guard paused this worker; nothing to persist.
            if (reply === undefined) break observer;

            const parsed = parseObservationReply(reply, new Set(chunk.entryIds));
            const newObservations: PendingObservation[] = [];
            for (const item of parsed.items) {
                const observation: PendingObservation = {
                    id: observationId(),
                    text: item.text,
                    sourceEntryIds: item.sourceEntryIds,
                    relevance: item.relevance,
                    createdAt: Date.now(),
                };
                state.observations.push(observation);
                newObservations.push(observation);
            }

            const advance = decideObserverAdvance({
                chunkEntryIds: chunk.entryIds,
                cited: new Set(parsed.items.flatMap((item) => item.sourceEntryIds)),
                complete: parsed.complete,
                stallCount: state.observerStallCount,
                stallEntryId: state.observerStallEntryId,
            });
            // A reply that only moved the cursor still has to persist, or the next
            // turn re-sends the same chunk.
            const changed =
                newObservations.length > 0 ||
                advance.cursor !== undefined ||
                state.observerStallCount !== advance.stallCount ||
                state.observerStallEntryId !== advance.stallEntryId;
            if (advance.cursor) state.lastObservedEntryId = advance.cursor;
            state.observerStallCount = advance.stallCount;
            state.observerStallEntryId = advance.stallEntryId;

            if (changed) writePendingState(sessionId, state);

            if (newObservations.length > 0 && config.showWorkerMessages !== false) {
                notifyWorkerAction(
                    pi,
                    "observer",
                    `${ANSI_ORANGE}󰈈${ANSI_RESET} ${ANSI_BLUE}[blackhole:observer]${ANSI_RESET}${ANSI_WHITE} - recorded ${ANSI_RESET}${ANSI_GREEN}${newObservations.length} observation(s)${ANSI_RESET}`,
                    newObservations
                        .map(
                            (o) =>
                                `${ANSI_WHITE}- [${ANSI_ORANGE}${o.id}${ANSI_WHITE}] (src: ${o.sourceEntryIds?.join(", ") ?? "none"}) ${o.text}${ANSI_RESET}`,
                        )
                        .join("\n"),
                );
            }
            if (advance.skipped && config.showWorkerMessages !== false) {
                notifyWorkerAction(
                    pi,
                    "observer",
                    `${ANSI_ORANGE}󰈈${ANSI_RESET} ${ANSI_BLUE}[blackhole:observer]${ANSI_RESET}${ANSI_WHITE} - skipped ${ANSI_RESET}${ANSI_GREEN}${chunk.entryIds.length} entries${ANSI_RESET}${ANSI_WHITE} after 3 empty replies${ANSI_RESET}`,
                    `${ANSI_WHITE}first: ${chunk.entryIds[0]} last: ${chunk.entryIds.at(-1)}${ANSI_RESET}`,
                );
            }
        }

        // Chained execution of Reflector and Dropper subagents with token cadence gates
        const observedThisTurn = state.observations.length > observationCountBefore;
        const reflectionCountBefore = state.reflections.length;
        await runReflectorWorker(ctx, config, pi, sessionId, state, entries);
        const reflectedThisTurn = state.reflections.length > reflectionCountBefore;
        await runDropperWorker(
            ctx,
            config,
            pi,
            sessionId,
            state,
            entries,
            observedThisTurn,
            reflectedThisTurn,
        );
    } catch {
        // Background errors are non-fatal to user session. Worker-level failures
        // are handled per worker above (cooldown + one notice), so this only
        // covers the branch read and state persistence.
    } finally {
        isConsolidationRunning = false;
    }
}

export function registerConsolidationHooks(pi: ExtensionAPI): void {
    const renderWorkerMessage: MessageRenderer = (message, options, theme): Component => {
        const details = (message.details as { summary?: string; details?: string }) || {};
        let summaryLine = details.summary;
        let detailText = details.details;

        if (!summaryLine) {
            const contentStr = Array.isArray(message.content)
                ? message.content.map((c) => (c as { text?: string }).text || "").join("\n")
                : String(message.content || "");
            const firstNewline = contentStr.indexOf("\n");
            if (firstNewline !== -1) {
                summaryLine = contentStr.slice(0, firstNewline).trim();
                detailText = contentStr.slice(firstNewline + 1).trim();
            } else {
                summaryLine = contentStr.trim();
            }
        }

        return new WorkerMessageComponent(summaryLine, detailText, options.expanded, theme);
    };

    // Legacy path: sessions written before the appendEntry switch already contain
    // blackhole:* custom_message entries; keep rendering them as worker cards.
    pi.registerMessageRenderer("blackhole:observer", renderWorkerMessage);
    pi.registerMessageRenderer("blackhole:reflector", renderWorkerMessage);
    pi.registerMessageRenderer("blackhole:dropper", renderWorkerMessage);

    const renderWorkerEntry: EntryRenderer<{ summary?: string; details?: string }> = (
        entry,
        options,
        theme,
    ): Component => {
        const data = entry.data || {};
        return new WorkerMessageComponent(
            data.summary || `[blackhole:${entry.customType}]`,
            data.details,
            options.expanded,
            theme,
        );
    };

    pi.registerEntryRenderer("blackhole:observer", renderWorkerEntry);
    pi.registerEntryRenderer("blackhole:reflector", renderWorkerEntry);
    pi.registerEntryRenderer("blackhole:dropper", renderWorkerEntry);
    pi.registerEntryRenderer("blackhole:compaction", renderWorkerEntry);

    pi.on("turn_end", async (_event, ctx) => {
        // Read per turn, not once at registration: an edit through
        // /blackhole-model has to take effect without a reload.
        void runBackgroundConsolidation(ctx, loadBlackholeConfig(), pi);
    });
}

// ── Cleanup Utility ─────────────────────────────────────────────────────────

// Store files key on the session id their name leads with: the shapes this
// extension writes (`<id>-pending.json`, `-pending.stale.json`,
// `-pending.json.tmp`) and any other `<id>-<suffix>.json`, whose suffix is then
// obsolete or foreign — the leading id still identifies the session.
function sessionIdFromStoreFilename(file: string): string {
    const base = file.endsWith(".tmp") ? file.slice(0, -".tmp".length) : file;
    const stem = base.slice(0, -".json".length);
    for (const suffix of ["-pending.stale", "-pending"]) {
        if (stem.endsWith(suffix)) return stem.slice(0, -suffix.length);
    }
    const dash = stem.lastIndexOf("-");
    return dash > 0 ? stem.slice(0, dash) : stem;
}

/** Bytes scanned for a session header, which ends at the first newline long before this cap. */
const MAX_HEADER_BYTES = 1024 * 1024;

/**
 * Session id from a transcript's header line. The file is read in chunks because transcripts reach
 * hundreds of MB and only the first line carries the id.
 */
function readSessionId(filePath: string): string | undefined {
    const fd = openSync(filePath, "r");
    const parts: Buffer[] = [];
    try {
        const chunk = Buffer.allocUnsafe(4096);
        let total = 0;
        while (total < MAX_HEADER_BYTES) {
            const read = readSync(fd, chunk, 0, chunk.length, null);
            if (read === 0) break;
            const slice = chunk.subarray(0, read);
            const newline = slice.indexOf(0x0a);
            if (newline !== -1) {
                parts.push(slice.subarray(0, newline));
                break;
            }
            parts.push(Buffer.from(slice));
            total += read;
        }
    } finally {
        closeSync(fd);
    }
    if (parts.length === 0) return undefined;
    const header = JSON.parse(Buffer.concat(parts).toString("utf8"));
    return header?.type === "session" && typeof header?.id === "string" ? header.id : undefined;
}

export function cleanupOrphanedPendingFiles(keepSessionId?: string): {
    removed: number;
    preserved: number;
} {
    const dataDir = getBlackholeDataDir();
    if (!existsSync(dataDir)) return { removed: 0, preserved: 0 };

    const sessionsDir = resolve(dataDir, "..", "sessions");
    const activeSessionIds = new Set<string>();
    // The starting session may not have its file on disk yet.
    if (keepSessionId) activeSessionIds.add(keepSessionId);

    const transcripts: string[] = [];
    if (existsSync(sessionsDir)) {
        const stack: string[] = [sessionsDir];
        while (stack.length > 0) {
            const current = stack.pop()!;
            try {
                for (const entry of readdirSync(current, { withFileTypes: true })) {
                    // Retired transcripts live in dot-directories (session-mgr's trash), so
                    // nothing under one can keep a store alive.
                    if (entry.name.startsWith(".")) continue;
                    const fullPath = join(current, entry.name);
                    if (entry.isDirectory()) {
                        stack.push(fullPath);
                        continue;
                    }
                    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
                    transcripts.push(fullPath);
                    // pi names a transcript `<timestamp>_<sessionId>.jsonl`, and its
                    // timestamp carries no underscore, so the id runs to the end.
                    const stem = entry.name.slice(0, -".jsonl".length);
                    const underscore = stem.indexOf("_");
                    if (underscore !== -1) activeSessionIds.add(stem.slice(underscore + 1));
                }
            } catch {
                // Directory inaccessible — skip
            }
        }
    }

    let removed = 0;
    let preserved = 0;

    const filesById = new Map<string, string[]>();
    for (const file of readdirSync(dataDir)) {
        if (!file.endsWith(".json") && !file.endsWith(".json.tmp")) continue;
        const id = sessionIdFromStoreFilename(file);
        const list = filesById.get(id);
        if (list) list.push(file);
        else filesById.set(id, [file]);
    }

    // A header is authoritative, and it is the only source of an id for a transcript
    // whose name carries none. Reading every header costs a file open each, so it is
    // paid only when a store id matched no filename — the only case where a deletion
    // would rest on a missing id.
    const unmatched = [...filesById.keys()].some((id) => !activeSessionIds.has(id));
    if (unmatched) {
        for (const transcript of transcripts) {
            try {
                const sessionId = readSessionId(transcript);
                if (sessionId) activeSessionIds.add(sessionId);
            } catch {
                // Unreadable/corrupted session file — skip
            }
        }
    }

    const maxAgeMs = STORE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    for (const [id, files] of filesById) {
        const mainFile = files.find((file) => file.endsWith("-pending.json"));
        const staleFile = files.find((file) => file.endsWith("-pending.stale.json"));
        // The main store's contents only matter while a backup exists: a live store
        // is judged by age, and an unreachable one is deleted whatever it holds.
        // Undefined covers both "missing" and "corrupt", equally unrecoverable.
        const mainState =
            staleFile && mainFile ? readStateFile(join(dataDir, mainFile)) : undefined;
        const active = activeSessionIds.has(id);

        const keep = (file: string): boolean => {
            // No live transcript anywhere (the trash graveyard is skipped by the walk).
            if (!active) return false;
            // A backup earns its disk only while the main store cannot be parsed.
            if (file === staleFile) return mainState === undefined;
            // A corrupt main is evidence; with a backup it is the only way back.
            if (file === mainFile && mainState === undefined && staleFile) return true;
            try {
                return Date.now() - statSync(join(dataDir, file)).mtimeMs < maxAgeMs;
            } catch {
                return true;
            }
        };

        for (const file of files) {
            if (keep(file)) {
                preserved++;
                continue;
            }
            try {
                unlinkSync(join(dataDir, file));
                removed++;
            } catch {
                preserved++;
            }
        }
    }

    return { removed, preserved };
}
