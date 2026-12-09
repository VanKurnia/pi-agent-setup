// Test: the dropper's pure layer — gate, drop cap, prompt inputs, reply parsing and ranking.
// Run from repo root: node .script/test/blackhole/dropper-selection.test.mjs
//
// Everything here is pure (no filesystem, no timers, no model). `coverageById` is plan 119's
// and is covered by observer-coverage.test.mjs; these fixtures pass the coverage map directly.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const dropper = await importProd(jiti, "agent/extensions/blackhole/dropper.js");
const {
    DROP_MAX_RATIO,
    DROP_SKIP_FULLNESS,
    DROP_TOKEN_CADENCE,
    DROPPER_SYSTEM,
    buildDropperPrompt,
    exceedsHardCeiling,
    maxDropCountForPool,
    parseDropIds,
    poolSignature,
    selectDropCandidates,
    shouldRunDropper,
} = dropper;
for (const [name, value] of Object.entries({
    poolSignature,
    shouldRunDropper,
    maxDropCountForPool,
    buildDropperPrompt,
    parseDropIds,
    selectDropCandidates,
    exceedsHardCeiling,
})) {
    assert.equal(typeof value, "function", `${name} missing`);
}
assert.ok(DROPPER_SYSTEM.includes("Default action is KEEP"), "dropper prompt must default to keep");

const observation = (id, over = {}) => ({ id, text: "x", relevance: "medium", createdAt: 1, ...over });
const coverageOf = (pairs) => new Map(pairs);

const gateConfig = (over = {}) => ({ observationsPoolMaxTokens: 1000, ...over });
const gateInput = (over = {}) => ({
    poolTokens: 900,
    observedThisTurn: false,
    reflectedThisTurn: false,
    tokensSinceDrop: 0,
    signature: "o1,o2",
    lastSignature: undefined,
    ...over,
});

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("poolSignature ignores order and follows the id set", () => {
    const pool = [observation("b"), observation("a")];
    assert.equal(poolSignature(pool), poolSignature([...pool].reverse()));
    assert.notEqual(poolSignature(pool), poolSignature([observation("a")]));
});

test("shouldRunDropper stands down when the observer or reflector wrote this turn", () => {
    assert.equal(shouldRunDropper(gateConfig(), gateInput({ observedThisTurn: true })), false);
    assert.equal(shouldRunDropper(gateConfig(), gateInput({ reflectedThisTurn: true })), false);
    assert.equal(shouldRunDropper(gateConfig(), gateInput()), true);
});

test("shouldRunDropper stays off below the pool fullness threshold", () => {
    const poolTokens = Math.floor(1000 * DROP_SKIP_FULLNESS) - 1;
    assert.equal(
        shouldRunDropper(
            gateConfig(),
            gateInput({ poolTokens, tokensSinceDrop: DROP_TOKEN_CADENCE * 2 }),
        ),
        false,
    );
});

test("shouldRunDropper fires at pressure on a changed pool only", () => {
    assert.equal(shouldRunDropper(gateConfig(), gateInput()), true);
    assert.equal(
        shouldRunDropper(gateConfig(), gateInput({ lastSignature: "o1,o2" })),
        false,
        "an evaluated, untouched pool must not be billed again",
    );
});

test("shouldRunDropper fires from the new-data path below pressure", () => {
    const belowPressure = gateInput({ poolTokens: 300 });
    assert.equal(
        shouldRunDropper(gateConfig(), { ...belowPressure, tokensSinceDrop: DROP_TOKEN_CADENCE }),
        true,
    );
    assert.equal(
        shouldRunDropper(gateConfig(), {
            ...belowPressure,
            tokensSinceDrop: DROP_TOKEN_CADENCE - 1,
        }),
        false,
    );
});

test("shouldRunDropper disables the pressure path at a threshold of 1", () => {
    const config = gateConfig({ dropperPressureThreshold: 1 });
    assert.equal(shouldRunDropper(config, gateInput({ poolTokens: 1000 })), false);
});

test("maxDropCountForPool is 0 below the fullness floor and with nothing droppable", () => {
    const pool = Array.from({ length: 10 }, (_, i) => observation(`o${i}`));
    assert.equal(maxDropCountForPool(pool, 0, 1000), 0);
    const allCritical = pool.map((o) => ({ ...o, relevance: "critical" }));
    assert.equal(maxDropCountForPool(allCritical, 1000, 1000), 0);
});

test("maxDropCountForPool grows with fullness and caps at half the droppable pool", () => {
    const pool = Array.from({ length: 20 }, (_, i) => observation(`o${i}`, { relevance: "low" }));
    const atFloor = maxDropCountForPool(pool, 100, 1000);
    const mid = maxDropCountForPool(pool, 550, 1000);
    const full = maxDropCountForPool(pool, 1000, 1000);
    assert.ok(atFloor >= 1, `no drops allowed at the floor: ${atFloor}`);
    assert.ok(mid > atFloor, `mid ${mid} must exceed floor ${atFloor}`);
    assert.ok(full >= mid, `full ${full} must cover mid ${mid}`);
    assert.ok(full <= Math.floor(pool.length * DROP_MAX_RATIO), `cap exceeded: ${full}`);
});

test("parseDropIds reads every reply shape, drops strangers and duplicates, never throws", () => {
    const known = new Set(["a1", "b2", "c3"]);
    assert.deepEqual(parseDropIds('["a1","b2"]', known), ["a1", "b2"]);
    assert.deepEqual(parseDropIds("a1, b2", known), ["a1", "b2"]);
    assert.deepEqual(parseDropIds("a1\nb2", known), ["a1", "b2"]);
    assert.deepEqual(parseDropIds("- [a1]\n- b2", known), ["a1", "b2"]);
    assert.deepEqual(parseDropIds("a1 zz9 a1", known), ["a1"]);
    assert.deepEqual(parseDropIds("I will keep everything.", known), []);
    const empty = parseDropIds("", known);
    assert.deepEqual(empty, []);
});

test("selectDropCandidates ranks coverage, then relevance, then age, and slices", () => {
    const pool = [
        observation("old-critical", { relevance: "critical", createdAt: 1 }),
        observation("new-low", { relevance: "low", createdAt: 5 }),
        observation("covered", { relevance: "critical", createdAt: 9 }),
    ];
    const coverage = coverageOf([["covered", "strong"]]);
    const ids = ["old-critical", "new-low", "covered"];

    assert.deepEqual(selectDropCandidates(ids, pool, 3, coverage), [
        "covered",
        "new-low",
        "old-critical",
    ]);
    assert.deepEqual(selectDropCandidates(ids, pool, 1, coverage), ["covered"]);
    assert.deepEqual(selectDropCandidates(ids, pool, 0, coverage), []);
    assert.deepEqual(
        selectDropCandidates(["older", "newer"], [
            observation("older", { createdAt: 1 }),
            observation("newer", { createdAt: 2 }),
        ], 2, coverageOf([])),
        ["older", "newer"],
        "older first on a tie",
    );
});

test("selectDropCandidates ignores proposed ids that are not in the pool", () => {
    const pool = [observation("o1")];
    assert.deepEqual(selectDropCandidates(["ghost", "o1"], pool, 5, coverageOf([])), ["o1"]);
});

test("exceedsHardCeiling is true only above observationsPoolMaxTokens", () => {
    assert.equal(exceedsHardCeiling(40000, {}), false);
    assert.equal(exceedsHardCeiling(40001, {}), true);
    assert.equal(exceedsHardCeiling(500, { observationsPoolMaxTokens: 500 }), false);
});

await runCases(cases, "\nblackhole dropper selection");
