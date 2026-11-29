// Footer layout: the compact format must right-align its post-`$fill` zone, so the
// context/token segments sit on the terminal's right edge at every width.
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { createTestJiti, importProd } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const { DEFAULT_COMPACT_FOOTER_FORMAT } = await importProd(
    jiti,
    "agent/extensions/zentui/config.ts",
);
const { parseFooterFormat, compileCompactFormatSplit, packCompactZones } = await importProd(
    jiti,
    "agent/extensions/zentui/format.ts",
);

const split = compileCompactFormatSplit(parseFooterFormat(DEFAULT_COMPACT_FOOTER_FORMAT));
assert.equal(split.alignRight, true, "compact format must declare a right zone via $fill");
assert.ok(split.right.length > 0, "right zone must contain the post-fill segments");

const right = [
    { text: "CTX", boundary: "space" },
    { text: "TOK", boundary: "separator" },
];
const left = [{ text: "dir", boundary: "space" }];
for (const innerWidth of [40, 80, 120]) {
    const rows = packCompactZones(left, right, innerWidth, 2, " · ");
    const row = rows.find((line) => line.includes("TOK"));
    assert.ok(row, `right zone missing at width ${innerWidth}`);
    const plain = stripVTControlCharacters(row);
    assert.equal(plain.endsWith("TOK"), true, `right zone not right-aligned at ${innerWidth}`);
    assert.equal(plain.length, innerWidth, `row not padded to inner width ${innerWidth}`);
}

console.log("  3 passed, 0 failed");
