/** The payload behind the `decide` tool: pick a classifier from config, then let pi answer. */

import type {
    ClassifierApi,
    ClassifierContext,
    ClassifierModel,
    JsonValue,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import { extConfigPath } from "../shared/ext-config.ts";
import { safeReadText } from "../shared/safe-read.ts";
import type { DecideAttempt, DecideOutput, DecideParams } from "./types.ts";

type Classifier = ClassifierModel<ClassifierApi>;
type Route = { provider: string; model: string };

function route(value: unknown): Route | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    if (!("provider" in value) || typeof value.provider !== "string") return undefined;
    if (!("model" in value) || typeof value.model !== "string") return undefined;
    return { provider: value.provider, model: value.model };
}

/** The pinned model and its fallbacks; anything unreadable counts as absent. */
function readConfig(): Record<string, unknown> {
    const text = safeReadText(extConfigPath("decide.json"));
    if (text === null) return {};
    try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === "object" && parsed !== null ? { ...parsed } : {};
    } catch {
        return {};
    }
}

/** Pinned route first, then its fallbacks; `"auto"` means every classifier with credentials. */
async function candidates(registry: ModelRegistry): Promise<Classifier[]> {
    const config = readConfig();
    const pinned = route(config);
    const fallbacks = Array.isArray(config.fallbacks) ? config.fallbacks : "auto";

    const found: (Classifier | undefined)[] = [];
    if (pinned) found.push(registry.findOfType("classifier", pinned.provider, pinned.model));
    if (fallbacks === "auto") {
        found.push(...(await registry.getAvailableOfType("classifier")));
    } else {
        for (const entry of fallbacks) {
            const next = route(entry);
            if (next) found.push(registry.findOfType("classifier", next.provider, next.model));
        }
    }

    const unique = new Map<string, Classifier>();
    for (const model of found) {
        if (model) unique.set(`${model.provider}/${model.id}`, model);
    }
    return [...unique.values()];
}

function toContext(params: DecideParams): ClassifierContext {
    const context: ClassifierContext = { state: params.state, questions: params.questions };
    if (params.images?.length) {
        context.images = params.images.map((image) => ({ ...image, type: "image" }));
    }
    return context;
}

export async function runDecide(
    params: DecideParams,
    registry: ModelRegistry,
    signal: AbortSignal | undefined,
) {
    const context = toContext(params);
    const attempts: DecideAttempt[] = [];

    for (const model of await candidates(registry)) {
        const result = await registry.classify(model, context, { signal });
        if (result.stopReason === "stop") {
            const output: DecideOutput = {
                kind: "answered",
                provider: model.provider,
                model: model.id,
                answers: result.answers,
                attempts,
            };
            return {
                content: [{ type: "text" as const, text: JSON.stringify(output) }],
                structuredContent: output as JsonValue,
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

    const output: DecideOutput = { kind: "failed", attempts };
    return {
        content: [
            {
                type: "text" as const,
                text: attempts.length
                    ? `decide: every candidate failed — ${attempts.map((a) => `${a.provider}/${a.model}: ${a.error}`).join("; ")}`
                    : "decide: no classifier is available — pin one in agent/ext-config/decide.json, or authenticate a provider that serves decision models.",
            },
        ],
        structuredContent: output as JsonValue,
        details: undefined,
        isError: true,
    };
}
