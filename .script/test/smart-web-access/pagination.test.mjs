// Run from repo root: node .script/test/smart-web-access/pagination.test.mjs
// Locks offset/nextOffset: a truncated read must be resumable without loss.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const fetchMod = await importProd(jiti, "agent/extensions/smart-web-access/fetch.js");

const BODY = Array.from({ length: 120 }, (_, index) => `Paragraph ${index} of the document.`).join(
    "\n\n",
);
const MARKER =
    /\n\n\[\.\.\. truncated at character (\d+) of (\d+): pass offset (\d+) to continue\]$/;

const fakeResponse = {
    ok: true,
    status: 200,
    statusText: "OK",
    url: "https://example.test/doc",
    contentLength: null,
    headers: {
        get: (name) => (name.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null),
    },
    body: null,
    text: async () => `<html><body><article><p>${BODY}</p></article></body></html>`,
};

const fetchPage = (options) =>
    fetchMod.createDefuddleFetch({
        createSession: async () => ({ fetch: async () => fakeResponse, close: async () => {} }),
        defuddle: async () => ({ content: BODY, wordCount: 480, title: "T", site: "example" }),
    })({ url: "https://example.test/doc", format: "markdown", ...options });

const cut = (content) => content.replace(MARKER, "");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("a truncated read reports a resumable nextOffset", async () => {
    const page = await fetchPage({ maxChars: 500 });

    assert.equal(page.kind, "content");
    const match = page.content.match(MARKER);
    assert.ok(match, page.content.slice(-120));
    assert.equal(Number(match[1]), page.nextOffset);
    assert.equal(Number(match[3]), page.nextOffset);
    assert.equal(Number(match[2]), BODY.length);
});

test("pages concatenate back to the full document", async () => {
    const pages = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
        const page = await fetchPage({ maxChars: 500, offset });
        pages.push(cut(page.content));
        if (page.nextOffset === undefined) break;
        offset = page.nextOffset;
    }

    assert.equal(pages.join(""), BODY);
});

test("an offset past the end returns nothing to continue", async () => {
    const page = await fetchPage({ maxChars: 500, offset: BODY.length + 50 });

    assert.equal(page.content, "");
    assert.equal(page.nextOffset, undefined);
});

test("a page that fits reports no nextOffset", async () => {
    const page = await fetchPage({ maxChars: BODY.length + 100 });

    assert.equal(page.content, BODY);
    assert.equal(page.nextOffset, undefined);
});

test("a negative offset is clamped to the start", async () => {
    const page = await fetchPage({ maxChars: 500, offset: -100 });

    assert.ok(page.content.startsWith("Paragraph 0 "), page.content.slice(0, 40));
});

await runCases(cases, "\nsmart-web-access pagination");
