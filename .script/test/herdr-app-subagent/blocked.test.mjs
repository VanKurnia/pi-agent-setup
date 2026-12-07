// Tests for the blocked-child policy in the dispatch (tool-body.ts): one block
// is survivable, but only while a human is there to clear the dialog.
// Run from repo root: node .script/test/herdr-app-subagent/blocked.test.mjs
// Pure helper only: the wait loop needs a live herdr-core and a live agent.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const body = await importProd(jiti, "agent/extensions/herdr-app-subagent/tool-body.js");

await runCases(
    [
        [
            "block: a UI is present and the block is not yet extended",
            () => assert.equal(body.waitThroughBlock(true, false), true),
        ],
        [
            "block: no UI, so nothing can answer the dialog",
            () => assert.equal(body.waitThroughBlock(false, false), false),
        ],
        [
            "block: the single extension is spent",
            () => assert.equal(body.waitThroughBlock(true, true), false),
        ],
    ],
    "blocked-child policy",
);
