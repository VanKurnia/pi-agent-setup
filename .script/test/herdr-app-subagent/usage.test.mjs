// Tests for reading a child's turn out of its session window: the text, and the
// usage summed over every model call the turn made (session.ts).
// Run from repo root: node .script/test/herdr-app-subagent/usage.test.mjs
//
// Pure parsing over synthetic JSONL: no herdr socket, no terminal, no model calls.
// One delegated turn is many assistant messages (one per tool round-trip), so a
// reader that stops at the last one reports a fraction of the spend.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const session = await importProd(jiti, "agent/extensions/herdr-app-subagent/session.js");
const { lastAssistantText, turnUsage } = session;

assert.equal(typeof lastAssistantText, "function", "lastAssistantText is not exported");
assert.equal(typeof turnUsage, "function", "turnUsage is not exported");

const usage = (input, output) => ({
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: input / 1000, output: output / 1000, cacheRead: 0, cacheWrite: 0, total: (input + output) / 1000 },
});

const entry = (id, parentId, role, extra = {}) => ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-13T00:00:00.000Z",
    message: { role, content: [{ type: "text", text: `${role}-${id}` }], ...extra },
});

const assistant = (id, parentId, tokens, extra = {}) =>
    entry(id, parentId, "assistant", { provider: "p", model: "m", usage: tokens, ...extra });

const jsonl = (entries) => entries.map((e) => JSON.stringify(e)).join("\n");

/** A window shaped like a real child turn: user, then three model calls. */
const TURN = [
    entry("u1", null, "user"),
    assistant("a1", "u1", usage(1000, 10)),
    assistant("a2", "a1", usage(20, 30)),
    assistant("a3", "a2", usage(5, 7)),
];

await runCases([
    [
        "usage: every model call of the turn is summed, not only the last",
        () => {
            const got = turnUsage(jsonl(TURN));
            assert.equal(got?.usage.input, 1025);
            assert.equal(got?.usage.output, 47);
            assert.equal(got?.usage.totalTokens, 1072);
            assert.equal(got?.usage.cost.total, 1.072);
        },
    ],
    [
        "usage: provider and the served model are attributed from the answering call",
        () => {
            const got = turnUsage(
                jsonl([...TURN.slice(0, 3), assistant("a4", "a3", usage(1, 1), { responseModel: "served" })]),
            );
            assert.equal(got?.provider, "p");
            assert.equal(got?.model, "served");
        },
    ],
    [
        "usage: optional token splits stay absent when no call reported them",
        () => {
            const got = turnUsage(jsonl(TURN));
            assert.equal("reasoning" in (got?.usage ?? {}), false);
            assert.equal("cacheWrite1h" in (got?.usage ?? {}), false);
        },
    ],
    [
        "usage: a split reported by one call is summed, not dropped",
        () => {
            const got = turnUsage(
                jsonl([...TURN.slice(0, 3), assistant("a4", "a3", { ...usage(0, 4), reasoning: 3 })]),
            );
            assert.equal(got?.usage.reasoning, 3);
        },
    ],
    [
        "usage: an ancestor outside the window is not counted",
        () => {
            // The window starts mid-branch: a2's parent (a1) is absent, so the walk
            // ends at a2 and the earlier call stays out of the sum.
            const got = turnUsage(jsonl(TURN.slice(2)));
            assert.equal(got?.usage.input, 25);
            assert.equal(got?.usage.output, 37);
        },
    ],
    [
        "usage: a window with no assistant message reports nothing",
        () => {
            assert.equal(turnUsage(jsonl([entry("u1", null, "user")])), undefined);
            assert.equal(turnUsage(""), undefined);
        },
    ],
    [
        "text: still the last assistant message of the turn",
        () => {
            assert.equal(lastAssistantText(jsonl(TURN)), "assistant-a3");
        },
    ],
]);
