// Tests for the answer path's two pure decisions: unwrapping a core's WaitResult
// (herdr.ts) and deciding whether a child can take a task at all (tool-body.ts).
// Run from repo root: node .script/test/herdr-app-subagent/answer.test.mjs
//
// The guard/send/read sequence in `runAnswerTool` needs a live herdr-core and is
// not covered here: the repo has no seam to inject one. Case 1's reply is copied
// from a real `terminal.send {wait:true}` reply, so core drift fails loudly.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const herdr = await importProd(jiti, "agent/extensions/herdr-app-subagent/herdr.js");
const body = await importProd(jiti, "agent/extensions/herdr-app-subagent/tool-body.js");

await runCases(
    [
        [
            "wait: a send's nested wait reports the turn that ended",
            () => {
                const reply = {
                    started: true,
                    status: "idle",
                    turn: 0,
                    wait: {
                        children: [],
                        ended: true,
                        exit_code: null,
                        reason: "status",
                        signal: null,
                        status: "done",
                        terminal: "t1r9",
                        turn: 1,
                    },
                };
                assert.deepEqual(herdr.toWaitOutcome(reply.wait), {
                    ended: true,
                    reason: "status",
                    status: "done",
                    turn: 1,
                });
            },
        ],
        [
            "wait: a timed-out check-in is reported as itself, not as success",
            () => {
                const outcome = { ended: false, reason: "timeout", status: "working", turn: 3 };
                assert.deepEqual(herdr.toWaitOutcome(outcome), outcome);
            },
        ],
        [
            "deliverable: idle, done and an unknown word can take a task",
            () => {
                assert.equal(body.taskDeliverable("idle"), true);
                assert.equal(body.taskDeliverable("done"), true);
                assert.equal(body.taskDeliverable(undefined), true);
            },
        ],
        [
            "deliverable: a working or blocked child cannot",
            () => {
                assert.equal(body.taskDeliverable("working"), false);
                assert.equal(body.taskDeliverable("blocked"), false);
            },
        ],
    ],
    "\nsubagent answer path",
);
