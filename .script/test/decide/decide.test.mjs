// Test: `decide` hands scripts a structured answer and walks its candidates in config order.
// Run from repo root: node .script/test/decide/decide.test.mjs
//
// Hermetic: the model registry is a scripted stub, so no classifier or credential is needed.
// Config comes from the real `agent/ext-config/decide.json`, so the assertions follow whatever
// route that file pins instead of hardcoding a model id.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const mod = await importProd(jiti, "agent/extensions/decide/index.js");
const factory = mod.default ?? mod;

const tool = {};
factory({ registerTool: (registered) => (tool[registered.name] = registered) });
assert.equal(typeof tool.decide?.execute, "function", "decide was not registered");
assert.equal(tool.decide.exposure, "codemode", "decide is callable from scripts only");
assert.equal(typeof tool.decide.outputSchema, "object", "decide declares no outputSchema");

const PARAMS = {
    state: { text: "the button is missing from the toolbar" },
    questions: {
        flag: {
            type: "bool",
            instructions: "Is this a bug report?",
            criteria: { true: "a bug", false: "not a bug" },
        },
    },
};

const usage = {
    input: 12,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
};
const answers = { flag: { type: "bool", probability: 0.93 } };

/** A model as the registry hands it back; `classify()` only needs provider and id. */
const model = (provider, id) => ({ type: "classifier", provider, id, api: "typesafe-system-one" });

/**
 * Scripted registry: `findOfType` answers every route with a model for it, `available` is what
 * `"auto"` sees, and `replies` is consumed one classify call at a time.
 */
function registry(available, replies) {
    const calls = [];
    return {
        calls,
        findOfType: (_type, provider, id) => model(provider, id),
        getAvailableOfType: async () => available,
        classify: async (target, _context, options) => {
            calls.push({ provider: target.provider, model: target.id, signal: options?.signal });
            const reply = replies.shift();
            if (!reply) throw new Error("classify called more times than scripted");
            return reply;
        },
    };
}

const call = (reg, signal) =>
    tool.decide.execute("call-1", PARAMS, signal, undefined, { modelRegistry: reg });

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("the first candidate answers and nothing is skipped", async () => {
    const reg = registry([], [{ stopReason: "stop", answers, usage }]);
    const result = await call(reg);

    assert.equal(result.isError, undefined, "a successful answer must not report an error");
    assert.equal(result.structuredContent.kind, "answered");
    assert.deepEqual(result.structuredContent.answers, answers);
    assert.deepEqual(result.structuredContent.attempts, []);
    assert.deepEqual(result.usage, usage, "nested classifier usage is returned for pi to account");
});

test("a failing candidate is skipped and reported in attempts", async () => {
    const pinned = model("opencode", "jev-1.13-free");
    const backup = model("typesafe", "jev-latest");
    const reg = registry(
        [pinned, backup],
        [
            { stopReason: "error", errorMessage: "ECONNRESET" },
            { stopReason: "stop", answers, usage },
        ],
    );
    const result = await call(reg);

    assert.equal(result.structuredContent.kind, "answered");
    assert.deepEqual(result.structuredContent.attempts, [
        { provider: "opencode", model: "jev-1.13-free", error: "ECONNRESET" },
    ]);
    assert.equal(reg.calls.length, 2, "the pinned route was retried through the auto list");
    assert.deepEqual(reg.calls[1], {
        provider: "typesafe",
        model: "jev-latest",
        signal: undefined,
    });
});

test("a failing route without an errorMessage reports its stopReason", async () => {
    const reg = registry([], [{ stopReason: "aborted", answers: {} }]);
    const result = await call(reg);
    assert.deepEqual(result.structuredContent.attempts, [
        { provider: reg.calls[0].provider, model: reg.calls[0].model, error: "aborted" },
    ]);
});

test("no candidate at all is a structured failure with no attempt", async () => {
    const reg = { findOfType: () => undefined, getAvailableOfType: async () => [] };
    const result = await call(reg);

    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { kind: "failed", attempts: [] });
    assert.match(result.content[0].text, /decide\.json/);
});

test("every candidate failing is a structured failure naming each one", async () => {
    const reg = registry(
        [model("typesafe", "jev-latest")],
        [
            { stopReason: "error", errorMessage: "ECONNRESET" },
            { stopReason: "error", errorMessage: "401" },
        ],
    );
    const result = await call(reg);

    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.attempts.length, 2);
    assert.match(result.content[0].text, /ECONNRESET/);
    assert.match(result.content[0].text, /401/);
});

test("the caller's signal reaches the classifier request", async () => {
    const signal = new AbortController().signal;
    const reg = registry([], [{ stopReason: "stop", answers, usage }]);
    await call(reg, signal);
    assert.equal(reg.calls[0].signal, signal);
});

test("absent optionals are omitted, never undefined", async () => {
    const reg = { findOfType: () => undefined, getAvailableOfType: async () => [] };
    const { structuredContent } = await call(reg);
    for (const key of ["provider", "model", "answers"]) {
        assert.equal(key in structuredContent, false, `failed output carries an undefined ${key}`);
    }
});

await runCases(cases, "\ndecide");
