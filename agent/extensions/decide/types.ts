/** Schemas and result shape for the `decide` tool, mirroring pi's `ClassifierContext` contract. */

import type { JsonObject } from "@earendil-works/pi-ai";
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

const answer = Type.Union([
    Type.Object({
        type: Type.Literal("choice"),
        choice: Type.String(),
        probabilities: Type.Record(Type.String(), Type.Number()),
        confidence: Type.Number(),
    }),
    Type.Object({
        type: Type.Literal("score"),
        score: Type.Number(),
        confidence: Type.Number(),
    }),
    Type.Object({
        type: Type.Literal("bool"),
        probability: Type.Number(),
    }),
]);

export const decideParameters = Type.Object({
    state: Type.Unsafe<JsonObject>({
        type: "object",
        additionalProperties: true,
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

export const decideOutputSchema = Type.Object({
    kind: Type.Union([Type.Literal("answered"), Type.Literal("failed")], {
        description: "`answered` when a classifier replied, `failed` when every candidate did not.",
    }),
    provider: Type.Optional(Type.String({ description: "Provider of the answering model." })),
    model: Type.Optional(Type.String({ description: "ID of the answering model." })),
    answers: Type.Optional(Type.Record(Type.String(), answer)),
    attempts: Type.Array(
        Type.Object({ provider: Type.String(), model: Type.String(), error: Type.String() }),
        {
            description: "Candidates tried before the answering one, in order.",
        },
    ),
});

export type DecideParams = Static<typeof decideParameters>;
export type DecideOutput = Static<typeof decideOutputSchema>;
export type DecideAttempt = DecideOutput["attempts"][number];
