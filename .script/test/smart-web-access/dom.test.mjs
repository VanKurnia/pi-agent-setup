// Run from repo root: node .script/test/smart-web-access/dom.test.mjs
// Locks the linkedom contract dom.ts guarantees to defuddle/node.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const { parseLinkedomHTML } = await importProd(jiti, "agent/extensions/smart-web-access/dom.js");
const { Defuddle } = await import("defuddle/node");

const ARTICLE = `<html><head><title>Title</title></head><body><article><h1>H</h1>
<p>${"Sentence about a topic. ".repeat(40)}</p></article></body></html>`;
const URL = "https://example.com/a";

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("a parsed document carries the shims defuddle reads", () => {
    const document = parseLinkedomHTML(ARTICLE, URL);

    assert.ok(Array.isArray(document.styleSheets), "styleSheets must be iterable");
    assert.equal(document.URL, URL);
    assert.equal(document.defaultView.getComputedStyle(document.body).display, "");
});

test("the url shim is skipped when no url is given", () => {
    assert.equal(parseLinkedomHTML(ARTICLE).URL, undefined);
});

test("no global is polluted", () => {
    parseLinkedomHTML(ARTICLE, URL);

    assert.equal(globalThis.document, undefined);
    assert.equal(globalThis.window, undefined);
});

test("defuddle accepts the document and extracts through it", async () => {
    const result = await Defuddle(parseLinkedomHTML(ARTICLE, URL), URL, { markdown: true });

    assert.equal(result.title, "Title");
    assert.ok(result.content.includes("Sentence about a topic."), result.content.slice(0, 120));
});

await runCases(cases, "\nsmart-web-access dom");
