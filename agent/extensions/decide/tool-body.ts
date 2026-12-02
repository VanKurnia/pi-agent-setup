/**
 * decide — payload behind the `decide` tool.
 *
 * Model choice lives in `agent/ext-config/decide.json`: the pinned model first, then
 * `fallbacks` (`"auto"` walks every classifier whose provider has credentials). A pinned
 * route that is down today — an `ECONNRESET`, a rejected key — is skipped instead of
 * failing the call, so a session never has to probe providers by hand.
 */

import { readFileSync } from "node:fs";
import type {
    ClassifierApi,
    ClassifierContext,
    ClassifierModel,
    ClassifierResult,
    JsonValue,
} from "@earendil-works/pi-ai";

import { extConfigPath } from "../shared/ext-config.ts";
import type { DecideOutput, DecideParams } from "./types.ts";

type Classifier = ClassifierModel<ClassifierApi>;

/** The slice of `ctx.modelRegistry` this tool needs. `classify()` never rejects. */
export type DecideRegistry = {
    findOfType(type: "classifier", provider: string, modelId: string): Classifier | undefined;
    getAvailableOfType(type: "classifier"): Promise<readonly Classifier[]>;
    classify(model: Classifier, context: ClassifierContext): Promise<ClassifierResult>;
};

type DecideConfig = {
    provider?: string;
    model?: string;
    fallbacks?: "auto" | { provider: string; model: string }[];
};

function readConfig(): DecideConfig {
    try {
        return JSON.parse(readFileSync(extConfigPath("decide.json"), "utf-8")) as DecideConfig;
    } catch {
        return {};
    }
}

function id(model: Classifier): string {
    return `${model.provider}/${model.id}`;
}

async function candidates(registry: DecideRegistry): Promise<Classifier[]> {
    const config = readConfig();
    const found: (Classifier | undefined)[] = [];

    if (config.provider && config.model) {
        found.push(registry.findOfType("classifier", config.provider, config.model));
    }

    const fallbacks = config.fallbacks ?? "auto";
    if (fallbacks === "auto") {
        found.push(...(await registry.getAvailableOfType("classifier")));
    } else {
        for (const entry of fallbacks) {
            found.push(registry.findOfType("classifier", entry.provider, entry.model));
        }
    }

    const seen = new Set<string>();
    return found.filter((model): model is Classifier => {
        if (!model || seen.has(id(model))) return false;
        seen.add(id(model));
        return true;
    });
}

function toContext(params: DecideParams): ClassifierContext {
    // `state` is validated as unknown values, `ClassifierContext` wants JSON: the schema
    // permits only JSON at the tool boundary in practice, so one cast covers it.
    const context: ClassifierContext = {
        state: params.state as ClassifierContext["state"],
        questions: params.questions,
    };
    if (params.images?.length) {
        context.images = params.images.map((image) => ({ type: "image", ...image }));
    }
    return context;
}

export async function runDecide(params: DecideParams, registry: DecideRegistry) {
    const context = toContext(params);
    const list = await candidates(registry);
    const attempts: DecideOutput["attempts"] = [];

    for (const model of list) {
        const result = await registry.classify(model, context);
        if (result.stopReason === "stop") {
            const output: DecideOutput = {
                ok: true,
                provider: model.provider,
                model: model.id,
                answers: result.answers,
                usage: result.usage,
                attempts,
            };
            return {
                content: [{ type: "text" as const, text: JSON.stringify(output) }],
                structuredContent: output as unknown as JsonValue,
                usage: result.usage,
                details: undefined,
            };
        }
        attempts.push({
            provider: model.provider,
            model: model.id,
            error: result.errorMessage ?? result.stopReason,
        });
    }

    const output: DecideOutput = { ok: false, attempts };
    return {
        content: [
            {
                type: "text" as const,
                text: list.length
                    ? `decide: every configured classifier failed — ${attempts.map((a) => `${a.provider}/${a.model}: ${a.error}`).join("; ")}`
                    : "decide: no classifier is available — pin one in agent/ext-config/decide.json, or authenticate a provider that serves decision models.",
            },
        ],
        structuredContent: output as unknown as JsonValue,
        details: undefined,
        isError: true,
    };
}
