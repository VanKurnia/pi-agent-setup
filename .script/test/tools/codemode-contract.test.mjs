// Test: every tool a codemode script can call declares a machine-readable result.
// Run from repo root: node .script/test/tools/codemode-contract.test.mjs
//
// A tool that declares `outputSchema` hands scripts `structuredContent` instead of
// text; a tool without one hands them text they must parse. `ask_user_question` is
// `model-only`, so scripts can never call it and it is exempt.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runCases } from "../subagent/helpers.mjs";
import { captureTools } from "./registry.mjs";
import { ROOT } from "../subagent/helpers.mjs";

const { tools, byFile, live } = await captureTools();
const scoped = Object.keys(tools);

// Parameters that bound how much a tool returns. Prose alone used to say a guideline must
// name its knob; this is that rule, checked.
const BOUNDED_KNOBS = ["maxRows", "maxChars", "maxResults", "limit", "page"];
// One of these must appear in outputSchema so a script can branch on failure instead of
// parsing text. `ok: false` and `status` carry the same information as a `kind` union.
const DIAGNOSTIC_FIELDS = ["kind", "reason", "message", "errors", "isError", "status", "ok"];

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

test("a bounded output knob is named in a guideline", () => {
    for (const name of scoped) {
        const guidelines = tools[name].promptGuidelines ?? [];
        const properties = Object.keys(tools[name].parameters?.properties ?? {});
        for (const knob of properties.filter((property) => BOUNDED_KNOBS.includes(property))) {
            assert.ok(
                guidelines.some((guideline) => guideline.includes(knob)),
                `${name}: declares ${knob} but no guideline names it — the caller cannot know it must be set`,
            );
        }
    }
});

test("every tool that can fail exposes a field a script can branch on", () => {
    // A tool can fail when its own execute declares `isError`. The slice from a tool's
    // `name:` to the next one keeps that per tool; a registration that delegates still
    // carries its schema, so the fallback is the whole module.
    const slices = new Map();
    for (const [relPath, names] of Object.entries(byFile)) {
        const source = readFileSync(join(ROOT, relPath.replace(/\.js$/, ".ts")), "utf8");
        const parts = source.split(/\bname:\s*["']/);
        for (const name of names) {
            const part = parts.find((chunk) => chunk.startsWith(name));
            slices.set(name, part ?? source);
        }
    }
    for (const name of scoped) {
        if (name === "ask_user_question") continue;
        if (!(slices.get(name) ?? "").includes("isError")) continue;
        const properties = Object.keys(tools[name].outputSchema?.properties ?? {});
        assert.ok(
            properties.some((property) => DIAGNOSTIC_FIELDS.includes(property)),
            `${name}: returns isError but outputSchema has none of ${DIAGNOSTIC_FIELDS.join("/")} — a failure would reach the script as text`,
        );
    }
});

test("the registry covered something", () => {
    assert.ok(live.length >= 5, "the registry stopped matching live entries");
});

await runCases(cases, "\ncodemode contract");
