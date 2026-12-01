// Test: every tool a codemode script can call declares a machine-readable result.
// Run from repo root: node .script/test/tools/codemode-contract.test.mjs
//
// A tool that declares `outputSchema` hands scripts `structuredContent` instead of
// text; a tool without one hands them text they must parse. `ask_user_question` is
// `model-only`, so scripts can never call it and it is exempt.
import assert from "node:assert/strict";
import { runCases } from "../subagent/helpers.mjs";
import { captureTools } from "./registry.mjs";

const { tools, live } = await captureTools();
const scoped = Object.keys(tools);

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("ask_user_question stays model-only", () => {
    assert.equal(
        tools.ask_user_question.exposure,
        "model-only",
        "ask_user_question became callable from scripts — that must be a deliberate change with its own plan",
    );
});

test("every other captured tool declares an outputSchema", () => {
    for (const name of scoped) {
        if (name === "ask_user_question") continue;
        assert.equal(
            typeof tools[name].outputSchema,
            "object",
            `${name}: no outputSchema — a codemode script receives only text and must parse it`,
        );
    }
});

test("every schema is a non-trivial object schema", () => {
    for (const name of scoped) {
        const schema = tools[name].outputSchema;
        if (!schema) continue;
        assert.equal(schema.type, "object", `${name}: outputSchema is not an object schema`);
        assert.ok(
            Array.isArray(schema.required) && schema.required.length > 0,
            `${name}: outputSchema has no required fields — scripts get no guaranteed data`,
        );
    }
});

test("no captured tool is model-only besides ask_user_question", () => {
    assert.deepEqual(
        scoped.filter((name) => tools[name].exposure === "model-only"),
        ["ask_user_question"],
        "a new model-only tool silently removes a capability from scripts — add it here deliberately",
    );
});

test("the registry covered something", () => {
    assert.ok(live.length >= 5, "the registry stopped matching live entries");
});

await runCases(cases, "\ncodemode contract");
