// Render invariants for the two components that still carry style variants.
// Both renderers are pure functions of (config, values), so a variant can only
// be deleted safely once these assertions pin what the live style emits.
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { createTestJiti, importProd } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const { config } = await importProd(jiti, "agent/extensions/zentui/config.ts");
const { renderEditorMetadataFormatSplit } = await importProd(
    jiti,
    "agent/extensions/zentui/format.ts",
);
const { renderUserMessageStyle } = await importProd(jiti, "agent/extensions/zentui/ui.ts");

// Colour is irrelevant to layout, so a passthrough theme keeps the expectations
// readable and independent of the active pi theme.
const theme = { fg: (_color, text) => text, bg: (_color, text) => text };
const plain = (lines) => lines.map((line) => stripVTControlCharacters(line));

// --- editor metadata -------------------------------------------------------
assert.equal(
    typeof config.components.editor.metadataFormat,
    "string",
    "the editor must own one metadata format",
);

const metadata = renderEditorMetadataFormatSplit(
    config.components.editor.metadataFormat,
    {
        model: "deepseek-v4.1-flash",
        modelId: "deepseek-v4.1-flash",
        modelName: "Deepseek V4.1 Flash",
        provider: "Opencode Go",
        thinking: "low",
    },
    theme,
    config,
);

const metadataText = plain(Object.values(metadata)).join(" ");
assert.match(metadataText, /deepseek-v4\.1-flash/, "editor metadata must render the model");
assert.match(metadataText, /Opencode Go/, "editor metadata must render the provider");
assert.match(metadataText, /low/, "editor metadata must render the thinking level");

// An empty thinking level must not leave its separator behind, which is the
// behaviour `$thinking` group elision provides.
const noThinking = renderEditorMetadataFormatSplit(
    config.components.editor.metadataFormat,
    {
        model: "m",
        modelId: "m",
        modelName: "m",
        provider: "p",
        thinking: "off",
    },
    theme,
    config,
);
assert.doesNotMatch(
    plain(Object.values(noThinking)).join(" "),
    /off/,
    "a thinking level of off must render nothing",
);

// --- user message ----------------------------------------------------------
const message = plain(
    renderUserMessageStyle({
        text: "hello world",
        width: 40,
        theme: undefined,
        config,
    }),
);
assert.ok(message.length > 1, "a framed message must occupy more than one row");
assert.match(message[0], /^\s*\S/, "the first row must open the frame");
assert.ok(
    message.some((line) => line.includes("hello world")),
    "the message text must appear in the frame",
);
assert.ok(
    message.every((line) => stripVTControlCharacters(line).length <= 40),
    "no framed row may exceed the requested width",
);

// A long message must wrap rather than overflow.
const wrapped = plain(
    renderUserMessageStyle({
        text: "word ".repeat(40).trim(),
        width: 30,
        theme: undefined,
        config,
    }),
);
assert.ok(wrapped.length > 2, "long text must wrap across rows");
assert.ok(
    wrapped.every((line) => stripVTControlCharacters(line).length <= 30),
    "wrapped rows must respect the requested width",
);

console.log("  8 passed, 0 failed");
