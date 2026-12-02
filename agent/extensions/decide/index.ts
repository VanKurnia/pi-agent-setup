/**
 * decide — a configured front door to pi's decision models.
 *
 * Registered at `codemode` exposure, so it is callable from codemode scripts as
 * `tools.decide(...)` and is never declared to the model: no prompt cost until a script
 * reaches for it (`describeTool("decide")` returns the schema). Model selection and
 * fallbacks come from `agent/ext-config/decide.json`; the call itself is pi's own
 * `modelRegistry.classify()`, so nothing about decision models is reimplemented here.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { decideOutputSchema, decideParameters } from "./types.ts";

export default function decideExtension(pi: ExtensionAPI): void {
    pi.registerTool<typeof decideParameters, undefined>({
        name: "decide",
        label: "decide",
        annotations: {
            readOnlyHint: true,
            openWorldHint: true,
            idempotentHint: false,
        },
        description:
            "Answer typed questions (choice/score/bool) about JSON state with the decision model pinned in ext-config/decide.json, walking its fallbacks when a route fails. Returns which model answered.",
        exposure: "codemode",
        parameters: decideParameters,
        outputSchema: decideOutputSchema,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const { runDecide } = await import("./tool-body.ts");
            return runDecide(params, ctx.modelRegistry);
        },
    });
}
