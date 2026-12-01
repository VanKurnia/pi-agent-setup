// Test: recall returns structured matches and page state next to the prose.
// Run from repo root: node .script/test/blackhole/recall-structured.test.mjs
//
// Harness shape copied from recall-search.test.mjs: import the real extension
// factory, capture the registered tool, drive it with stub ctx. PI_CODING_AGENT_DIR
// points at a temp agent dir so the memory-store case writes nothing live.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestJiti, importProd, runCases, textMsg } from "../subagent/helpers.mjs";

const agentDir = mkdtempSync(join(tmpdir(), "recall-structured-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = await createTestJiti();
const blackholeMod = await importProd(jiti, "agent/extensions/blackhole/index.js");
const om = await importProd(jiti, "agent/extensions/blackhole/om.js");
const factory = blackholeMod.default ?? blackholeMod;
assert.equal(typeof factory, "function", "blackhole factory missing");

const SESSION_ID = "recall-structured-test";

let recall;
const piStub = {
    on: () => {},
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerTool: (tool) => {
        if (tool.name === "recall") recall = tool;
    },
};
factory(piStub);
assert.ok(recall, "recall tool not registered");

const MESSAGES = [
    textMsg("user", "ticket ABC-123 opened for the compactor"),
    textMsg("assistant", "literal needle appears here"),
    {
        role: "assistant",
        content: [
            {
                type: "toolCall",
                arguments: { path: "src/a.ts", content: "const UNIQUE_MARKER = 1;" },
            },
        ],
    },
    textMsg("user", "unrelated closing note"),
    textMsg("assistant", "short tail"),
];

const ctxStub = {
    cwd: process.cwd(),
    sessionManager: {
        getSessionId: () => SESSION_ID,
        getSessionFile: () => undefined,
        buildSessionProjection: () => ({ messages: MESSAGES }),
        getEntries: () => [],
    },
};

const run = (params) => recall.execute("call-1", params, undefined, undefined, ctxStub);
const out = async (params) => (await run(params)).content.map((c) => c.text || "").join("");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("search: structured page state and matches, text unchanged", async () => {
    const result = await run({ query: "needle" });
    const s = result.structuredContent;
    assert.equal(s.kind, "search");
    assert.equal(s.page, 1);
    assert.equal(s.total, 1);
    assert.equal(s.totalPages, 1);
    assert.equal(s.matches.length, 1);
    assert.equal(s.matches[0].index, 1);
    assert.equal(s.matches[0].role, "assistant");
    assert.ok(
        s.matches[0].preview.startsWith("literal needle"),
        `preview: ${s.matches[0].preview}`,
    );
    const text = result.content.map((c) => c.text || "").join("");
    assert.equal(s.text, text);
    assert.ok(text.includes("literal needle appears here"));
});

test("search: a page past the end reports an empty match list", async () => {
    const result = await run({ query: "needle", page: 2 });
    const s = result.structuredContent;
    assert.equal(s.kind, "search");
    assert.deepEqual(s.matches, []);
    assert.equal(s.total, 1);
    assert.equal(s.totalPages, 1);
    assert.ok(s.text.includes("page 2/1"), `header lost: ${s.text.slice(0, 120)}`);
});

test('mode:"touched" lists files structurally', async () => {
    const result = await run({ mode: "touched" });
    const s = result.structuredContent;
    assert.equal(s.kind, "touched");
    assert.ok(s.files.includes("src/a.ts"), `files: ${JSON.stringify(s.files)}`);
    assert.ok(s.text.startsWith("Files touched in session ("), `text: ${s.text.slice(0, 80)}`);
});

test("no query reports the message count", async () => {
    const s = (await run({})).structuredContent;
    assert.equal(s.kind, "session");
    assert.equal(s.messages, MESSAGES.length);
});

test("#N returns the entry and the same text as content", async () => {
    const result = await run({ query: "#1" });
    const s = result.structuredContent;
    assert.equal(s.kind, "entry");
    assert.equal(s.entry, 1);
    assert.equal(s.text, await out({ query: "#1" }));
});

test("#N past the end is a missing entry, not an error", async () => {
    const result = await run({ query: "#999" });
    const s = result.structuredContent;
    assert.equal(s.kind, "missing");
    assert.equal(s.entry, 999);
    assert.notEqual(result.isError, true);
});

test("#N:text is an entry-text window", async () => {
    const s = (await run({ query: "#1:text" })).structuredContent;
    assert.equal(s.kind, "entry-text");
    assert.equal(s.entry, 1);
});

test("expand returns the indices it covered", async () => {
    const s = (await run({ expand: [0] })).structuredContent;
    assert.equal(s.kind, "expand");
    assert.deepEqual(s.entries, [0]);
});

test('source:"parent" without a link is parent-unavailable', async () => {
    const s = (await run({ source: "parent", query: "x" })).structuredContent;
    assert.equal(s.kind, "parent-unavailable");
});

test("a stored observation id returns kind memory with its id", async () => {
    const id = "aaaaaaaaaaaa";
    const state = { observations: [{ id, text: "stored memory", createdAt: 1 }], reflections: [] };
    om.writePendingState(SESSION_ID, state);
    try {
        const result = await run({ query: id });
        const s = result.structuredContent;
        assert.equal(s.kind, "memory");
        assert.equal(s.id, id);
        assert.ok(s.text.includes("stored memory"), `text: ${s.text.slice(0, 80)}`);
    } finally {
        rmSync(om.getPendingFilePath(SESSION_ID), { force: true });
    }
});

await runCases(cases, "\nblackhole recall structured");
