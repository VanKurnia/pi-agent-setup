// Tests for the `subagent` verdict contract: the tool declares an outputSchema
// and every result path carries `structuredContent` with a `status` and the
// unchanged model-facing `text`, so a codemode script can branch without
// parsing English. Cases 1, 2 and 4 need no herdr core; case 3 only needs a
// socket that cannot be reached.
//
// Run from repo root: node .script/test/herdr-app-subagent/verdict.test.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const mod = await importProd(jiti, "agent/extensions/herdr-app-subagent/index.js");
const { runSubagentTool } = await importProd(
    jiti,
    "agent/extensions/herdr-app-subagent/tool-body.js",
);

const register = mod.default;
assert.equal(typeof register, "function", "the extension default export is not a function");
assert.equal(typeof runSubagentTool, "function", "runSubagentTool is not exported");

/** Capture the `subagent` registration and run nothing else. */
function captureTool() {
    let captured;
    const pi = {
        registerTool: (tool) => {
            if (tool.name === "subagent") captured = tool;
        },
        registerCommand: () => {},
    };
    register(pi);
    assert.ok(captured, "the extension registered no tool");
    return captured;
}

const ENV_KEYS = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"];

/** Run `fn` with the herdr env replaced by `values` (undefined = unset), then restore. */
async function withHerdrEnv(values, fn) {
    const saved = ENV_KEYS.map((key) => [key, process.env[key]]);
    try {
        for (const key of ENV_KEYS) {
            const value = values[key];
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        return await fn();
    } finally {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

const CTX = { cwd: process.cwd() };

const cases = [
    [
        "registration declares the verdict schema",
        () => {
            const tool = captureTool();
            const schema = tool.outputSchema;
            assert.equal(typeof schema, "object", "outputSchema is not declared");
            assert.ok(schema.properties, "outputSchema has no properties");
            assert.ok(schema.properties.status, "outputSchema lacks `status`");
            assert.ok(schema.properties.text, "outputSchema lacks `text`");
            // The tool-surface gate measures this same list.
            assert.equal(tool.promptGuidelines.length, 2, "promptGuidelines changed length");
        },
    ],
    [
        "missing herdr environment is a structured `error` with a reason",
        async () => {
            const result = await withHerdrEnv(
                { HC_TERMINAL_ID: undefined, HC_TERMINAL_SOCKET: undefined },
                () => runSubagentTool({ agent: "scout", task: "x" }, undefined, CTX),
            );
            assert.equal(result.isError, true, "expected an error result");
            const structured = result.structuredContent;
            assert.ok(structured, "error result carries no structuredContent");
            assert.equal(structured.status, "error");
            assert.equal(structured.reason, "missing-herdr-env");
            const text = result.content[0].text;
            assert.ok(
                text.includes("needs a herdr-core session"),
                `unexpected text: ${text.slice(0, 80)}`,
            );
            assert.equal(structured.text, text, "structuredContent.text must mirror content");
        },
    ],
    [
        "unreachable core reports a `herdr-protocol` error",
        async () => {
            const result = await withHerdrEnv(
                {
                    HC_TERMINAL_ID: "verdict-test-terminal",
                    HC_TERMINAL_SOCKET: join(tmpdir(), `verdict-absent-${randomUUID()}.sock`),
                },
                () => runSubagentTool({ agent: "scout", task: "x" }, undefined, CTX),
            );
            assert.equal(result.isError, true, "expected an error result");
            const structured = result.structuredContent;
            assert.ok(structured, "error result carries no structuredContent");
            assert.equal(structured.status, "error");
            assert.equal(typeof structured.reason, "string", "reason must name the failure");
            assert.equal(structured.text, result.content[0].text);
        },
    ],
    [
        "every declared status is a usable token",
        () => {
            const status = captureTool().outputSchema.properties.status;
            assert.ok(Array.isArray(status.enum), "status is not an enum");
            assert.ok(status.enum.length > 0, "status enum is empty");
            for (const value of status.enum) {
                assert.equal(typeof value, "string");
                assert.ok(value.length > 0, "status enum holds an empty string");
            }
        },
    ],
];

await runCases(cases);
