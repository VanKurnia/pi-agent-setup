/**
 * decide — a configured front door to pi's decision models.
 *
 * The model is pinned in `agent/ext-config/decide.json` and the call itself is pi's
 * `modelRegistry.classify()`; this extension only picks candidates and reports which one answered.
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
            "Answer typed questions (choice/score/bool) about JSON state with the decision model pinned in ext-config/decide.json, walking its fallbacks when a route fails.",
        promptSnippet: "Judge JSON state with pi's decision models; names the model that answered",
        promptGuidelines: [
            "decide answers every question in one call, so send a batch of judgements together instead of calling once per label.",
            "decide reports the answering model in provider/model and every skipped candidate in attempts; an empty attempts means the pinned route worked.",
        ],
        exposure: "codemode",
        parameters: decideParameters,
        outputSchema: decideOutputSchema,
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const { runDecide } = await import("./tool-body.ts");
            return runDecide(params, ctx.modelRegistry, signal);
        },
    });
}
