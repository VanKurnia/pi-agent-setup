import type {
    ExtensionContext,
    MessageUpdateEvent,
    ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { WorkingLineComponentConfig } from "./config.ts";

const SPEED_ANIMATION_MS = 1800;
const SLIDING_WINDOW_MS = 1000;
const MIN_RELIABLE_DURATION_MS = 1000;
const MAX_DISPLAY_TOK_S = 500;
const USE_PROVIDER_TOKENS = true;
const COMPACTION_THRESHOLD = 5000;

type Theme = ExtensionContext["ui"]["theme"];
type AssistantStreamEvent = MessageUpdateEvent["assistantMessageEvent"];

// Two-character icons starting with a badge opener glyph are rendered as a
// wrapping pair (opener ... closer); every other value is a plain prefix.
const BADGE_CLOSERS: Record<string, string> = {
    "\uE0B6": "\uE0B4",
    "\uE0C7": "\uE0C6",
};

/** Speed tier colors: a slow stream reads red, a saturated one green. The tiers
 *  are half-open, so a value landing on a boundary takes the faster tier
 *  (15 → orange, 30 → yellow, 60 → blue, 100 → green). `syntaxNumber` is the
 *  theme's orange; `success` is the fastest tier's tone. */
function speedTone(speed: number): ThemeColor {
    if (speed < 15) return "error";
    if (speed < 30) return "syntaxNumber";
    if (speed < 60) return "warning";
    if (speed < 100) return "accent";
    return "success";
}

function styledSpeedText(theme: Theme, config: WorkingLineComponentConfig, speed: number | null) {
    const value = speed === null ? "--" : speed.toFixed(1);
    const valueTone = speed === null ? "dim" : speedTone(speed);
    return `${theme.fg(valueTone, value)} ${theme.fg("dim", config.label)}`;
}

function styledSpeedBadge(theme: Theme, config: WorkingLineComponentConfig, speed: number | null) {
    const speedText = styledSpeedText(theme, config, speed);
    const icon = config.icon.trim();
    if (icon === "none" || icon === "") return speedText;
    if (icon.length === 2 && BADGE_CLOSERS[icon[0]] === icon[1])
        return `${theme.fg("accent", icon[0])}${speedText}${theme.fg("accent", icon[1])}`;
    return `${theme.fg("accent", icon)} ${speedText}`;
}

export function renderStyledWorkingTokS(
    theme: Theme,
    config: WorkingLineComponentConfig,
    speed: number | null,
) {
    return `${theme.fg("muted", config.workingPrefix)}  ${styledSpeedBadge(theme, config, speed)}`;
}

type TokenEvent = { time: number; tokens: number };

/** `message_end` carries an untyped message union; pull `usage.output` when present. */
function extractOutputTokens(message: unknown): number {
    if (typeof message !== "object" || message === null) return 0;
    const usage = (message as { usage?: unknown }).usage;
    if (typeof usage !== "object" || usage === null) return 0;
    const output = (usage as { output?: unknown }).output;
    return typeof output === "number" && Number.isFinite(output) ? output : 0;
}

function estimateTokensFromDelta(text: string) {
    if (!text) return 0;
    const matches = text.match(/\w+|[^\s\w]/g);
    return matches ? matches.length : 0;
}

class TokenSpeedEngine {
    private _isStreaming = false;
    private _tokenCount = 0;
    private _startTime = 0;
    private _endTime = 0;
    private _events: TokenEvent[] = [];
    private _windowStartIndex = 0;
    private _countedUsageOutput = 0;
    private _lastStableTokS = 0;

    get isStreaming() {
        return this._isStreaming;
    }
    get elapsedMs() {
        if (this._startTime === 0) return 0;
        if (this._isStreaming) return Date.now() - this._startTime;
        return this._endTime - this._startTime;
    }
    get avgTokS() {
        const elapsedSec = this.elapsedMs / 1000;
        if (elapsedSec <= 0) return 0;
        return this._tokenCount / elapsedSec;
    }
    sanitizeTokS(value: number | null, durationMs = this.elapsedMs) {
        if (value === null || !Number.isFinite(value) || value <= 0) return null;
        if (durationMs < MIN_RELIABLE_DURATION_MS) return null;
        if (value > MAX_DISPLAY_TOK_S) return null;
        return value;
    }
    /** Sliding-window tok/s; suppresses unreliable burst-only readings. */
    get tokS() {
        const stable = this.sanitizeTokS(this.rawTokS);
        if (stable !== null) this._lastStableTokS = stable;
        return this._lastStableTokS;
    }
    /** The rate before the reliability floors `tokS` applies. */
    get rawTokS() {
        if (this.elapsedMs < SLIDING_WINDOW_MS) return this.avgTokS;
        if (!this._isStreaming) return this.avgTokS;
        const now = Date.now();
        const windowStart = now - SLIDING_WINDOW_MS;
        while (
            this._windowStartIndex < this._events.length &&
            this._events[this._windowStartIndex].time < windowStart
        ) {
            this._windowStartIndex++;
        }
        if (this._windowStartIndex >= this._events.length) return this.avgTokS;
        let windowTokenCount = 0;
        for (let i = this._windowStartIndex; i < this._events.length; i++) {
            windowTokenCount += this._events[i].tokens;
        }
        if (windowTokenCount === 0) return this.avgTokS;
        const windowDuration = (now - this._events[this._windowStartIndex].time) / 1000;
        if (windowDuration <= 0) return 0;
        return windowTokenCount / windowDuration;
    }
    start() {
        this._tokenCount = 0;
        this._isStreaming = true;
        this._startTime = Date.now();
        this._endTime = Date.now();
        this._events = [];
        this._windowStartIndex = 0;
        this._countedUsageOutput = 0;
        this._lastStableTokS = 0;
    }
    stop() {
        this._isStreaming = false;
        this._endTime = Date.now();
        this._events = [];
        this._windowStartIndex = 0;
    }
    recordDelta(delta: string, usageOutput?: number) {
        if (!this._isStreaming) return;
        if (
            USE_PROVIDER_TOKENS &&
            usageOutput !== undefined &&
            usageOutput > this._countedUsageOutput
        ) {
            this.recordTokens(usageOutput - this._countedUsageOutput);
            this._countedUsageOutput = usageOutput;
            return;
        }
        this.recordTokens(estimateTokensFromDelta(delta));
    }
    reconcileTotal(tokens: number) {
        if (tokens > 0) this._tokenCount = tokens;
    }
    recordTokens(tokens: number) {
        if (!this._isStreaming || tokens <= 0) return;
        this._tokenCount += tokens;
        this._events.push({ time: Date.now(), tokens });
        if (this._windowStartIndex >= COMPACTION_THRESHOLD) this.compact();
    }
    private compact() {
        if (this._windowStartIndex === 0) return;
        this._events = this._events.slice(this._windowStartIndex);
        this._windowStartIndex = 0;
    }
}

class SpeedAnimator {
    private from: number | null = null;
    private target: number | null = null;
    private startedAt = 0;

    constructor(private readonly durationMs: number) {}
    reset(value: number | null = null, now = Date.now()) {
        this.from = value;
        this.target = value;
        this.startedAt = now;
    }
    setTarget(target: number | null, now = Date.now()) {
        if (target === null) {
            this.reset(null, now);
            return null;
        }
        const current = this.value(now);
        if (current === null) {
            this.reset(target, now);
            return target;
        }
        if (this.target !== null && Math.abs(target - this.target) < 0.05) return current;
        this.from = current;
        this.target = target;
        this.startedAt = now;
        return current;
    }
    value(now = Date.now()) {
        if (this.target === null) return null;
        if (this.from === null || this.durationMs <= 0) return this.target;
        const progress = Math.max(0, Math.min(1, (now - this.startedAt) / this.durationMs));
        if (progress >= 1) {
            this.from = this.target;
            return this.target;
        }
        return this.from + (this.target - this.from) * progress;
    }
}

class SpeedTracker {
    private readonly engine = new TokenSpeedEngine();
    private lastStableTokS: number | null = null;

    get isStreaming() {
        return this.engine.isStreaming;
    }
    get lastTokS() {
        return this.lastStableTokS;
    }
    startMessage() {
        this.engine.start();
    }
    recordDelta(delta: string, usageOutput?: number) {
        this.engine.recordDelta(delta, usageOutput);
    }
    stopMessage() {
        if (this.engine.isStreaming) this.engine.stop();
    }
    liveTokS() {
        const speed = this.engine.tokS;
        return speed > 0 ? speed : this.lastStableTokS;
    }
    finishMessage(outputTokens: number) {
        if (!this.engine.isStreaming) return;
        this.engine.reconcileTotal(outputTokens);
        this.lastStableTokS = this.engine.sanitizeTokS(this.engine.avgTokS, this.engine.elapsedMs);
        this.engine.stop();
    }
}

/** Owns the working row; its methods map onto the hook points `index.ts` wires. */
export class WorkingLineController {
    private readonly speedTracker = new SpeedTracker();
    private readonly liveSpeedAnimator = new SpeedAnimator(SPEED_ANIMATION_MS);
    private liveAnimationTimer: ReturnType<typeof setInterval> | undefined;
    private lastRenderedAt = 0;

    constructor(private readonly config: WorkingLineComponentConfig) {}

    private renderWorking(ctx: ExtensionContext, speed = this.speedTracker.liveTokS()) {
        if (!this.config.enabled || !ctx.hasUI) return;
        ctx.ui.setWorkingMessage(renderStyledWorkingTokS(ctx.ui.theme, this.config, speed));
    }

    private renderLiveSpeed(ctx: ExtensionContext) {
        const displayedSpeed = this.liveSpeedAnimator.setTarget(this.speedTracker.liveTokS());
        this.renderWorking(ctx, displayedSpeed);
    }

    private stopLiveAnimation() {
        if (!this.liveAnimationTimer) return;
        clearInterval(this.liveAnimationTimer);
        this.liveAnimationTimer = undefined;
    }

    private startLiveAnimation(ctx: ExtensionContext) {
        if (this.liveAnimationTimer || !ctx.hasUI) return;
        this.liveAnimationTimer = setInterval(() => {
            if (!this.config.enabled || !this.speedTracker.isStreaming) {
                this.stopLiveAnimation();
                return;
            }
            this.renderLiveSpeed(ctx);
        }, this.config.renderIntervalMs);
    }

    private resetWorkingUi(ctx: ExtensionContext) {
        this.liveSpeedAnimator.reset(this.speedTracker.lastTokS);
        this.renderWorking(ctx, this.speedTracker.lastTokS);
    }

    onSessionStart() {
        this.stopLiveAnimation();
    }

    onAgentStart(ctx: ExtensionContext) {
        if (!this.config.enabled) return;
        this.resetWorkingUi(ctx);
    }

    onTurnStart(ctx: ExtensionContext) {
        if (!this.config.enabled) return;
        this.resetWorkingUi(ctx);
    }

    onMessageStart(ctx: ExtensionContext, role: string) {
        if (!this.config.enabled || role !== "assistant") return;
        this.speedTracker.startMessage();
        this.liveSpeedAnimator.reset(this.speedTracker.lastTokS);
        this.startLiveAnimation(ctx);
        this.lastRenderedAt = 0;
    }

    onMessageUpdate(ctx: ExtensionContext, role: string, event: AssistantStreamEvent) {
        if (!this.config.enabled || role !== "assistant" || !this.speedTracker.isStreaming) return;
        if (event.type === "text_delta" || event.type === "thinking_delta") {
            this.speedTracker.recordDelta(event.delta, event.partial.usage?.output);
        }
        if (event.type === "start") this.resetWorkingUi(ctx);
        const now = Date.now();
        if (now - this.lastRenderedAt < this.config.renderIntervalMs && event.type !== "done")
            return;
        this.lastRenderedAt = now;
        this.renderLiveSpeed(ctx);
    }

    onMessageEnd(message: unknown) {
        if (!this.config.enabled) return;
        this.speedTracker.finishMessage(extractOutputTokens(message));
    }

    onTurnEnd() {
        this.speedTracker.stopMessage();
        this.stopLiveAnimation();
    }

    onAgentEnd(ctx: ExtensionContext) {
        if (!this.config.enabled) return;
        this.speedTracker.stopMessage();
        this.stopLiveAnimation();
        if (ctx.hasUI) ctx.ui.setWorkingMessage();
    }

    onShutdown(ctx: ExtensionContext) {
        if (!this.config.enabled) return;
        this.stopLiveAnimation();
        if (ctx.hasUI) ctx.ui.setWorkingMessage();
    }
}
