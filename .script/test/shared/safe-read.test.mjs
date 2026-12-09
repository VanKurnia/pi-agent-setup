// Test: the bounded read returns only the tail, and reads nothing when there is none.
// Run from repo root: node .script/test/shared/safe-read.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const safeReadMod = await importProd(jiti, "agent/extensions/shared/safe-read.js");
const { safeReadTextFrom } = safeReadMod;
assert.equal(typeof safeReadTextFrom, "function", "safeReadTextFrom missing");

const dir = mkdtempSync(join(tmpdir(), "safe-read-"));
// runCases() ends the process, so cleanup rides the exit hook.
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
let fileCount = 0;
const write = (content, encoding) => {
    const path = join(dir, `case-${fileCount++}`);
    writeFileSync(path, content, encoding);
    return path;
};

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("returns only the bytes after the offset", () => {
    const path = write(`${"A".repeat(1000)}TAIL`);
    assert.equal(safeReadTextFrom(path, 1000), "TAIL");
});

test("returns an empty string at or past EOF and null for a missing file", () => {
    const path = write("short");
    assert.equal(safeReadTextFrom(path, 5), "");
    assert.equal(safeReadTextFrom(path, 500), "");
    assert.equal(safeReadTextFrom(join(dir, "absent"), 0), null);
});

test("keeps UTF-8 valid when the offset splits a multi-byte character", () => {
    // "é" is two bytes, so offset 1 lands inside the first character.
    const path = write("é".repeat(10), "utf8");
    const text = safeReadTextFrom(path, 1);
    assert.equal(typeof text, "string", "expected text, got null");
    assert.ok(!text.includes("\uFFFD"), `replacement character in ${JSON.stringify(text)}`);
});

await runCases(cases, "\nshared safe-read");
