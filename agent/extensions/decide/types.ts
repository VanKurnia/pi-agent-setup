/** Schemas and result shape for the `decide` tool. Mirrors pi's `ClassifierContext` contract. */

import { type Static, Type } from "typebox";

const question = Type.Union([
    Type.Object({
        type: Type.Literal("choice"),
        instructions: Type.String(),
        criteria: Type.Record(Type.String(), Type.String(), {
            description: "One entry per label.",
        }),
    }),
    Type.Object({
        type: Type.Literal("score"),
        instructions: Type.String(),
        criteria: Type.Array(Type.String(), { description: "One entry per level, lowest first." }),
    }),
    Type.Object({
        type: Type.Literal("bool"),
        instructions: Type.String(),
        criteria: Type.Object({ true: Type.String(), false: Type.String() }),
    }),
]);

export const decideParameters = Type.Object({
    state: Type.Record(Type.String(), Type.Unknown(), {
        description: "The JSON state to judge.",
    }),
    questions: Type.Record(Type.String(), question, {
        description: "Questions by ID; one call answers all of them.",
    }),
    images: Type.Optional(
        Type.Array(Type.Object({ data: Type.String(), mimeType: Type.String() }), {
            description: "Images judged with the state. Only models with image input accept them.",
        }),
    ),
});

export type DecideParams = Static<typeof decideParameters>;

export type DecideAttempt = { provider: string; model: string; error: string };

export type DecideOutput = {
    ok: boolean;
    provider?: string;
    model?: string;
    answers?: Record<string, unknown>;
    usage?: unknown;
    /** Every model tried before the answering one, in order. Empty means the first candidate worked. */
    attempts: DecideAttempt[];
};

export const decideOutputSchema = Type.Object({
    ok: Type.Boolean(),
    provider: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    answers: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    usage: Type.Optional(Type.Unknown()),
    attempts: Type.Array(
        Type.Object({ provider: Type.String(), model: Type.String(), error: Type.String() }),
    ),
});
