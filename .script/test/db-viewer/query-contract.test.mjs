// Test: db-viewer's query tools return failure payloads as data, not opaque errors.
// Run from repo root: node .script/test/db-viewer/query-contract.test.mjs
//
// codemode rejects an `isError` result that carries no `structuredContent`, so
// every error return of query_sqlite/query_mysql must satisfy its outputSchema
// (rowCount 0, rows [], reason, message) while its model-facing text stays
// byte-identical. Harness shape copied from
// .script/test/blackhole/recall-search.test.mjs: import the real extension
// factory, capture the registered tools, drive them with a stub ctx.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

// Hermeticity first: the tools read agent/ext-config/db-config.json through
// getAgentDir(). Point it at an empty temp dir so the developer's real config
// never decides the outcome. Same redirect as .script/test/shared/ext-config.test.mjs.
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = mkdtempSync(join(tmpdir(), "db-contract-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

// The fixture db lives inside its own cwd, because a caller-supplied sqlite
// path outside the project is refused by design.
const workDir = mkdtempSync(join(tmpdir(), "db-contract-work-"));
const fixture = join(workDir, "fixture.db");
const seed = new DatabaseSync(fixture);
seed.exec("CREATE TABLE t(a)");
seed.exec("INSERT INTO t VALUES (1)");
seed.close();

process.on("exit", () => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

const jiti = await createTestJiti();
const dbViewer = await importProd(jiti, "agent/extensions/db-viewer/index.js");
const factory = dbViewer.default ?? dbViewer;
assert.equal(typeof factory, "function", "db-viewer factory missing");

const tools = new Map();
const piStub = {
    on: () => {},
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    sendMessage: () => {},
};
factory(piStub);
for (const name of ["query_sqlite", "query_mysql"]) {
    assert.ok(tools.has(name), `${name} not registered`);
}

const ctxStub = { cwd: workDir };
const run = (name, params) => tools.get(name).execute("call-1", params, undefined, undefined, ctxStub);
const textOf = (result) => result.content.map((c) => c.text || "").join("");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("query_sqlite: a blocked statement returns its payload as data", async () => {
    const result = await run("query_sqlite", { query: "DELETE FROM x" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.rowCount, 0);
    assert.deepEqual(result.structuredContent.rows, []);
    assert.equal(result.structuredContent.reason, "blocked");
    assert.equal(typeof result.structuredContent.message, "string");
    assert.ok(textOf(result).startsWith("Blocked: "), `text changed: ${textOf(result)}`);
});

test("query_sqlite: success is unchanged and carries no reason", async () => {
    const result = await run("query_sqlite", { dbPath: fixture, query: "SELECT a FROM t" });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.rowCount, 1);
    assert.deepEqual(result.structuredContent.rows, [{ a: 1 }]);
    assert.equal(result.structuredContent.reason, undefined);
});

test("query_sqlite: a driver error returns its payload as data", async () => {
    const result = await run("query_sqlite", { dbPath: fixture, query: "SELECT * FROM missing_table" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.rowCount, 0);
    assert.deepEqual(result.structuredContent.rows, []);
    assert.equal(result.structuredContent.reason, "driver-error");
    assert.ok(textOf(result).startsWith("SQLite Error: "), `text changed: ${textOf(result)}`);
});

test("query_mysql: an unresolvable connection returns its payload as data", async () => {
    // The only reachable unknown-connection path: no default in an empty agent
    // dir, and no explicit connection string, so nothing resolves.
    const result = await run("query_mysql", { query: "SELECT 1" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.rowCount, 0);
    assert.deepEqual(result.structuredContent.rows, []);
    assert.equal(result.structuredContent.reason, "unknown-connection");
    assert.ok(textOf(result).length > 0, "unknown-connection text lost");
});

test("query_mysql: a blocked statement never reaches the driver", async () => {
    const result = await run("query_mysql", { query: "DROP TABLE x" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.rowCount, 0);
    assert.deepEqual(result.structuredContent.rows, []);
    assert.equal(result.structuredContent.reason, "blocked");
    assert.ok(textOf(result).startsWith("Blocked: "), `text changed: ${textOf(result)}`);
});

await runCases(cases, "\ndb-viewer query contract");
