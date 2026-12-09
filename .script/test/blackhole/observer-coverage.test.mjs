// Test: blackhole observer/reflector reply protocol, cursor honesty and coverage tiers.
// Run from repo root: node .script/test/blackhole/observer-coverage.test.mjs
//
// Every helper here is pure: no model, no filesystem, no timers.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const om = await importProd(jiti, "agent/extensions/blackhole/om.js");
const {
    MIN_CHUNK_TOKENS,
    chunkTokenBudget,
    contiguousCursor,
    coverageById,
    decideObserverAdvance,
    formatChunkEntries,
    parseObservationReply,
    parseReflectionReply,
    uncoveredObservations,
} = om;
for (const [name, fn] of Object.entries({
    chunkTokenBudget,
    contiguousCursor,
    coverageById,
    decideObserverAdvance,
    formatChunkEntries,
    parseObservationReply,
    parseReflectionReply,
    uncoveredObservations,
})) {
    assert.equal(typeof fn, "function", `${name} missing`);
}

const observation = (id, text = `obs-${id}`, extra = {}) => ({
    id,
    text,
    createdAt: 1,
    ...extra,
});
const reflection = (id, supports = []) => ({
    id,
    text: `ref-${id}`,
    supportingObservationIds: supports,
    createdAt: 2,
});
const state = (observations, reflections) => ({ observations, reflections });
const ids = (...list) => new Set(list);

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("parseObservationReply reads [relevance] (src: ids) text into one item", () => {
    const { items, complete } = parseObservationReply(
        "[high] (src: e1, e2) the user wants measurements",
        ids("e1", "e2"),
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].text, "the user wants measurements");
    assert.equal(items[0].relevance, "high");
    assert.deepEqual(items[0].sourceEntryIds, ["e1", "e2"]);
    assert.equal(complete, false);
});

test("parseObservationReply drops unknown source ids but keeps a partly known item", () => {
    const { items } = parseObservationReply("[low] (src: e1, gone) still useful", ids("e1"));
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].sourceEntryIds, ["e1"]);
    assert.equal(items[0].relevance, "low");
});

test("parseObservationReply discards unciteable items; only rendered entries are citeable", () => {
    const reply = [
        "[medium] (src: gone, also-gone) untraceable",
        "a plain bullet with no source",
        "[high] (src: e1) the only real one",
    ].join("\n");
    const { items } = parseObservationReply(reply, ids("e1"));
    assert.equal(items.length, 1);
    assert.equal(items[0].text, "the only real one");

    const chunk = formatChunkEntries([
        {
            id: "e1",
            type: "message",
            message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
        { id: "e2", type: "message", message: { role: "assistant", content: [] } },
        {
            id: "e3",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "world" }] },
        },
    ]);
    assert.deepEqual(chunk.entryIds, ["e1", "e3"], "an unrendered entry must not be citeable");
    assert.equal(chunk.lastEntryId, "e3", "the cursor may only name an entry the model saw");
});

test("parseObservationReply reports complete only for a trailing [complete] line", () => {
    const reply = "[high] (src: e1) noted\n[complete]";
    assert.equal(parseObservationReply(reply, ids("e1")).complete, true);
    assert.equal(parseObservationReply("[high] (src: e1) noted", ids("e1")).complete, false);
});

test("parseObservationReply yields nothing for prose or an empty reply", () => {
    const prose = "I reviewed the chunk and it looks fine.";
    assert.deepEqual(parseObservationReply(prose, ids("e1")), { items: [], complete: false });
    assert.deepEqual(parseObservationReply("", ids("e1")), { items: [], complete: false });
});

test("contiguousCursor returns the last id when the whole chunk is cited", () => {
    assert.equal(contiguousCursor(["a", "b", "c"], ids("a", "b", "c"), false), "c");
});

test("contiguousCursor stops at a gap and never moves past the head", () => {
    assert.equal(contiguousCursor(["a", "b", "c"], ids("a", "b"), false), "b");
    assert.equal(contiguousCursor(["a", "b", "c"], ids("a", "c"), false), "a");
    assert.equal(contiguousCursor(["a", "b", "c"], ids("b", "c"), false), undefined);
    assert.equal(contiguousCursor(["a"], ids(), false), undefined);
});

test("contiguousCursor trusts complete even when nothing is cited", () => {
    assert.equal(contiguousCursor(["a", "b", "c"], ids(), true), "c");
});

test("decideObserverAdvance advances on a partial cite and clears the stall counter", () => {
    const advance = decideObserverAdvance({
        chunkEntryIds: ["a", "b", "c"],
        cited: ids("a"),
        complete: false,
        stallCount: 2,
        stallEntryId: "a",
    });
    assert.deepEqual(advance, { cursor: "a", stallCount: 0, stallEntryId: undefined, skipped: false });
});

test("decideObserverAdvance leaves the cursor alone on the first empty reply", () => {
    const advance = decideObserverAdvance({
        chunkEntryIds: ["a", "b", "c"],
        cited: ids(),
        complete: false,
    });
    assert.equal(advance.cursor, undefined);
    assert.equal(advance.skipped, false);
    assert.equal(advance.stallCount, 1);
    assert.equal(advance.stallEntryId, "a");
});

test("decideObserverAdvance skips a chunk that yields nothing three times", () => {
    const second = decideObserverAdvance({
        chunkEntryIds: ["a", "b", "c"],
        cited: ids(),
        complete: false,
        stallCount: 1,
        stallEntryId: "a",
    });
    assert.equal(second.cursor, undefined);
    assert.equal(second.stallCount, 2);

    const third = decideObserverAdvance({
        chunkEntryIds: ["a", "b", "c"],
        cited: ids(),
        complete: false,
        stallCount: 2,
        stallEntryId: "a",
    });
    assert.deepEqual(third, { cursor: "c", stallCount: 0, stallEntryId: undefined, skipped: true });
});

test("decideObserverAdvance restarts the count when the chunk head changes", () => {
    const advance = decideObserverAdvance({
        chunkEntryIds: ["b", "c"],
        cited: ids(),
        complete: false,
        stallCount: 2,
        stallEntryId: "a",
    });
    assert.equal(advance.stallCount, 1);
    assert.equal(advance.stallEntryId, "b");
    assert.equal(advance.cursor, undefined);
    assert.equal(advance.skipped, false);
});

test("coverageById tiers 0/1/2+ citations and folds repeated ids once", () => {
    const observations = [observation("o1"), observation("o2"), observation("o3")];
    const reflections = [
        reflection("r1", ["o1", "o2", "o2"]),
        reflection("r2", ["o2"]),
        reflection("r3", ["unseen-id"]),
    ];
    const coverage = coverageById(observations, reflections);
    assert.equal(coverage.get("o1"), "partial");
    assert.equal(coverage.get("o2"), "strong", "a repeated id inside one reflection counts once");
    assert.equal(coverage.get("o3"), "none");
    assert.equal(coverage.size, 3, "ids no observation has must not appear");
});

test("uncoveredObservations keeps only none-coverage items, oldest first, in budget", () => {
    const observations = [
        observation("o1", "a".repeat(400)),
        observation("o2", "b".repeat(400)),
        observation("o3", "c".repeat(400)),
    ];
    const reflections = [reflection("r1", ["o2"])];
    const all = uncoveredObservations(state(observations, reflections), 100_000);
    assert.deepEqual(
        all.map((o) => o.id),
        ["o1", "o3"],
        "covered observations must not be re-offered",
    );

    const bounded = uncoveredObservations(state(observations, reflections), 150);
    assert.deepEqual(
        bounded.map((o) => o.id),
        ["o1"],
        "budget must cut the list, and at least one item survives",
    );
});

test("chunkTokenBudget respects the configured cap and the model window", () => {
    const base = { preambleTokens: 1000, staticTokens: 500, configuredMax: 60000, outputReserve: 2048 };
    assert.equal(chunkTokenBudget(base), 60000, "no contextWindow means no shrink");
    assert.equal(chunkTokenBudget({ ...base, contextWindow: 32000 }), 28452);
    assert.equal(chunkTokenBudget({ ...base, contextWindow: 100000 }), 60000);

    const tooSmall = chunkTokenBudget({ ...base, contextWindow: 3000 });
    assert.ok(tooSmall < MIN_CHUNK_TOKENS, `expected a below-minimum budget, got ${tooSmall}`);
});

test("parseReflectionReply strips, filters and degrades citations", () => {
    const known = ids("o1", "o2");
    const cited = parseReflectionReply("- The user wants measurement. (cites: o1, gone, o2)", known);
    assert.equal(cited.text, "The user wants measurement.");
    assert.deepEqual(cited.supportingObservationIds, ["o1", "o2"]);

    const uncited = parseReflectionReply("A reflection with no citation tail.", known);
    assert.deepEqual(uncited.supportingObservationIds, []);
    assert.equal(uncited.text, "A reflection with no citation tail.");

    assert.equal(parseReflectionReply("   ", known), undefined);
    assert.equal(parseReflectionReply("(cites: o1)", known), undefined, "an empty body must vanish");
});

await runCases(cases, "\nblackhole observer coverage");
