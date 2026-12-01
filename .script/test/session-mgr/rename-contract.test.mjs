// Test: rename_session returns its failure payload as data, not an opaque error.
// Run from repo root: node .script/test/session-mgr/rename-contract.test.mjs
//
// codemode rejects an `isError` result that carries no `structuredContent`, so
// the empty-name failure must satisfy the tool's outputSchema while the
// model-facing text stays byte-identical. Harness shape copied from
// .script/test/blackhole/recall-search.test.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

// rename_session touches no ext-config, but redirect anyway so a future change
// there cannot silently reach the real agent dir.
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = mkdtempSync(join(tmpdir(), "session-mgr-contract-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => {
    rmSync(agentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

const jiti = await createTestJiti();
const sessionMgr = await importProd(jiti, "agent/extensions/session-mgr/index.js");
const factory = sessionMgr.default ?? sessionMgr;
assert.equal(typeof factory, "function", "session-mgr factory missing");

const renamedTo = [];
let rename;
const piStub = {
    on: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    setSessionName: (name) => renamedTo.push(name),
    registerTool: (tool) => {
        if (tool.name === "rename_session") rename = tool;
    },
};
factory(piStub);
assert.ok(rename, "rename_session not registered");

const run = (params) => rename.execute("call-1", params, undefined, undefined, { cwd: process.cwd() });
const textOf = (result) => result.content.map((c) => c.text || "").join("");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("an empty name returns its payload as data and does not rename", async () => {
    renamedTo.length = 0;
    const result = await run({ name: "   " });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { renamed: false, name: "   ", reason: "empty-name" });
    assert.equal(textOf(result), "Name cannot be empty.");
    assert.deepEqual(renamedTo, [], "an empty name must not be applied");
});

test("a real name still renames once and reports success", async () => {
    renamedTo.length = 0;
    const result = await run({ name: "x" });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { renamed: true, name: "x" });
    assert.deepEqual(renamedTo, ["x"], "setSessionName must be called once with the new name");
});

await runCases(cases, "\nsession-mgr rename contract");
