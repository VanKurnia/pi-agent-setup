// The working row only appears while an assistant stream is in flight, so its
// throttle, its reliability floors and its reset path are driven here through
// the same hook calls `index.ts` makes, against a recording `ctx.ui`.
import { createTestJiti, importProd } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const { config } = await importProd(jiti, "agent/extensions/zentui/config.ts");
const { WorkingLineController } = await importProd(
    jiti,
    "agent/extensions/zentui/working-line.ts",
);

const workingLineConfig = config.components.workingLine;
// Colour is irrelevant here, so a passthrough theme keeps the strings readable.
const theme = { fg: (_color, text) => text, bg: (_color, text) => text };

// The engine reads wall-clock time in five places; a monotonic stub makes each
// window boundary exact instead of a sleep.
const realNow = Date.now;
let clock = 1_000_000;
Date.now = () => clock;

const failures = [];
let ran = 0;
const check = (name, condition, detail) => {
    ran++;
    if (condition) {
        console.log(`  ok   ${name}`);
        return;
    }
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
};

const makeCtx = () => {
    const calls = [];
    return {
        calls,
        ctx: { hasUI: true, ui: { theme, setWorkingMessage: (...args) => calls.push(args) } },
    };
};
const controller = (overrides = {}) =>
    new WorkingLineController({ ...workingLineConfig, ...overrides });
const delta = (output) => ({ type: "text_delta", delta: "tok", partial: { usage: { output } } });
const lastRendered = (calls) => calls.at(-1)?.[0];

try {
    // --- a stream paints the configured row --------------------------------
    clock = 1_000_000;
    const streaming = makeCtx();
    const line = controller();
    line.onMessageStart(streaming.ctx, "assistant");
    line.onMessageUpdate(streaming.ctx, "assistant", delta(10));
    const painted = lastRendered(streaming.calls);
    check(
        "a streaming message renders the working row",
        typeof painted === "string" && painted.includes(workingLineConfig.workingPrefix),
        String(painted),
    );
    line.onShutdown(streaming.ctx);

    // --- the render interval throttles updates -----------------------------
    clock = 1_000_000;
    const throttled = makeCtx();
    const throttledLine = controller();
    throttledLine.onMessageStart(throttled.ctx, "assistant");
    throttledLine.onMessageUpdate(throttled.ctx, "assistant", delta(10));
    clock += 100;
    throttledLine.onMessageUpdate(throttled.ctx, "assistant", delta(20));
    check(
        "two deltas inside one render interval render once",
        throttled.calls.length === 1,
        `renders=${throttled.calls.length}`,
    );
    clock += 200;
    throttledLine.onMessageUpdate(throttled.ctx, "assistant", delta(30));
    check(
        "a delta after the render interval renders again",
        throttled.calls.length === 2,
        `renders=${throttled.calls.length}`,
    );
    throttledLine.onTurnEnd();
    throttledLine.onShutdown(throttled.ctx);

    // --- a stream too short to read shows no number ------------------------
    clock = 1_000_000;
    const brief = makeCtx();
    const briefLine = controller();
    briefLine.onMessageStart(brief.ctx, "assistant");
    clock += 200;
    briefLine.onMessageUpdate(brief.ctx, "assistant", delta(5));
    const briefText = lastRendered(brief.calls);
    check(
        "a stream shorter than the reliability floor renders --",
        typeof briefText === "string" && briefText.includes("--") && !/\d/.test(briefText),
        String(briefText),
    );
    briefLine.onTurnEnd();
    briefLine.onShutdown(brief.ctx);

    // --- a rate above the display ceiling shows no number -------------------
    clock = 1_000_000;
    const fast = makeCtx();
    const fastLine = controller();
    fastLine.onMessageStart(fast.ctx, "assistant");
    fastLine.onMessageUpdate(fast.ctx, "assistant", delta(1000));
    clock += 1000;
    fastLine.onMessageUpdate(fast.ctx, "assistant", delta(2000));
    const fastText = lastRendered(fast.calls);
    check(
        "a rate above the display ceiling renders --",
        typeof fastText === "string" && fastText.includes("--") && !/\d/.test(fastText),
        String(fastText),
    );
    fastLine.onTurnEnd();

    // --- agent_end hands the row back to pi --------------------------------
    fastLine.onAgentEnd(fast.ctx);
    check(
        "agent_end restores the default row",
        Array.isArray(fast.calls.at(-1)) && fast.calls.at(-1).length === 0,
        JSON.stringify(fast.calls.at(-1)),
    );

    // --- shutdown restores it too, and stops the interval ------------------
    clock = 1_000_000;
    const shutdown = makeCtx();
    const shutdownLine = controller();
    shutdownLine.onMessageStart(shutdown.ctx, "assistant");
    shutdownLine.onMessageUpdate(shutdown.ctx, "assistant", delta(10));
    shutdownLine.onShutdown(shutdown.ctx);
    const afterShutdown = shutdown.calls.length;
    await new Promise((resolve) => setTimeout(resolve, workingLineConfig.renderIntervalMs * 2));
    check(
        "shutdown restores the default row and stops rendering",
        Array.isArray(shutdown.calls.at(-1)) &&
            shutdown.calls.at(-1).length === 0 &&
            shutdown.calls.length === afterShutdown,
        `renders=${shutdown.calls.length} after=${afterShutdown}`,
    );

    // --- a disabled row never writes ---------------------------------------
    clock = 1_000_000;
    const disabled = makeCtx();
    const disabledLine = controller({ enabled: false });
    disabledLine.onSessionStart();
    disabledLine.onAgentStart(disabled.ctx);
    disabledLine.onTurnStart(disabled.ctx);
    disabledLine.onMessageStart(disabled.ctx, "assistant");
    disabledLine.onMessageUpdate(disabled.ctx, "assistant", delta(10));
    disabledLine.onMessageEnd({ usage: { output: 10 } });
    disabledLine.onTurnEnd();
    disabledLine.onAgentEnd(disabled.ctx);
    disabledLine.onShutdown(disabled.ctx);
    check(
        "a disabled working line never writes the row",
        disabled.calls.length === 0,
        `renders=${disabled.calls.length}`,
    );
} finally {
    Date.now = realNow;
}

console.log(`\n${ran - failures.length} passed, ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
