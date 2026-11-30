import type {
    ExtensionAPI,
    ExtensionToolContext,
    KeybindingsManager,
    Theme,
} from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
    CombinedAutocompleteProvider,
    Container,
    Editor,
    Key,
    SelectList,
    Spacer,
    Text,
    type AutocompleteProvider,
    type EditorTheme,
    type SelectListTheme,
    type TUI,
    matchesKey,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface AskOption {
    label: string;
    value: string;
    description?: string;
}

interface OptionItem {
    kind: "option";
    /** 1-based position shown in the list and reported to the model. */
    index: number;
    label: string;
    value: string;
    description?: string;
}

type ChoiceItem = OptionItem | { kind: "other"; label: string };
type MultiChoiceItem = ChoiceItem | { kind: "submit" };

interface TextAnswer {
    type: "text";
    label: string;
    value: string;
}

interface OptionAnswer {
    type: "option";
    label: string;
    value: string;
    index: number;
}

interface OtherAnswer {
    type: "other";
    label: string;
    value: string;
}

type AskAnswer = TextAnswer | OptionAnswer | OtherAnswer;
type AskUserQuestionStatus = "answered" | "cancelled" | "unavailable";
type AskUserQuestionMode = "text" | "single-select" | "multi-select";

interface AskUserQuestionResultDetails {
    status: AskUserQuestionStatus;
    question: string;
    context?: string;
    mode: AskUserQuestionMode;
    answers: AskAnswer[];
    message?: string;
}

const OptionSchema = Type.Object({
    label: Type.String({
        description:
            'Display label for the option (max 50 chars — longer labels overflow in interactive UI). If you recommend an option, place it first and append "(Recommended)" to the label.',
    }),
    value: Type.Optional(
        Type.String({
            description:
                "Optional machine-readable value returned for the option. Defaults to the label.",
        }),
    ),
    description: Type.Optional(
        Type.String({ description: "Optional extra detail shown below the option." }),
    ),
});

const AskUserQuestionParams = Type.Object({
    question: Type.String({
        description: "The single question to ask the user. Ask exactly one question per tool call.",
    }),
    details: Type.Optional(
        Type.String({
            description: "Optional extra context or instructions shown under the question.",
        }),
    ),
    options: Type.Optional(
        Type.Array(OptionSchema, {
            description:
                "Optional multiple-choice options. Omit or pass an empty array for free-form text input. Users will always be able to choose Other and type a custom answer when options are provided.",
        }),
    ),
    multiSelect: Type.Optional(
        Type.Boolean({
            description: "Set to true to allow multiple answers to be selected for a question.",
        }),
    ),
});

function normalizeOptions(
    options: Array<{ label: string; value?: string; description?: string }> | undefined,
): AskOption[] {
    return (options || [])
        .map((option) => ({
            label: option.label.trim(),
            value: option.value?.trim() || option.label.trim(),
            description: option.description?.trim() || undefined,
        }))
        .filter((option) => option.label.length > 0);
}

function getOtherLabel(options: AskOption[]): string {
    return options.some((option) => option.label.toLowerCase() === "other")
        ? "Other (custom)"
        : "Other";
}

function createEditorTheme(theme: Theme): EditorTheme {
    return {
        borderColor: (s) => theme.fg("accent", s),
        selectList: {
            selectedPrefix: (t) => theme.fg("accent", t),
            selectedText: (t) => theme.fg("accent", t),
            description: (t) => theme.fg("muted", t),
            scrollInfo: (t) => theme.fg("dim", t),
            noMatch: (t) => theme.fg("warning", t),
        },
    };
}

function createListTheme(theme: Theme): SelectListTheme {
    return createEditorTheme(theme).selectList;
}

/** Rows a list shows before it starts scrolling through the selection. */
const MAX_VISIBLE_ROWS = 14;

/**
 * Dialog shell: accent frame, question and its details, then the body the caller fills in.
 */
function createDialog(theme: Theme, question: string, context: string | undefined) {
    const border = (line: string) => theme.fg("accent", line);
    const container = new Container();
    container.addChild(new DynamicBorder(border));
    container.addChild(new Text(theme.fg("text", question), 1, 0));
    if (context) {
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("muted", context), 1, 0));
    }
    container.addChild(new Spacer(1));

    const body = new Container();
    container.addChild(body);

    const footer = new Text("", 1, 0);
    container.addChild(new Spacer(1));
    container.addChild(footer);
    container.addChild(new DynamicBorder(border));

    return {
        body,
        footer,
        view(handleInput: (data: string) => void) {
            return {
                render: (width: number) => container.render(width),
                invalidate: () => container.invalidate(),
                handleInput,
            };
        },
    };
}

function footerLines(theme: Theme, hint: string, warning?: string): string {
    const hintLine = theme.fg("dim", hint);
    return warning ? `${theme.fg("warning", warning)}\n${hintLine}` : hintLine;
}

function formatAnswerForModel(answer: AskAnswer): string {
    switch (answer.type) {
        case "text":
            return answer.label;
        case "other":
            return `Other: ${answer.label}`;
        case "option":
            return `${answer.index}. ${answer.label}`;
    }
}

function answerSortRank(answer: AskAnswer): number {
    switch (answer.type) {
        case "option":
            return answer.index;
        case "other":
            return Number.MAX_SAFE_INTEGER - 1;
        case "text":
            return Number.MAX_SAFE_INTEGER;
    }
}

function sortAnswers(answers: AskAnswer[]): AskAnswer[] {
    return [...answers].sort((a, b) => answerSortRank(a) - answerSortRank(b));
}

function buildStructuredResult(
    status: AskUserQuestionStatus,
    question: string,
    mode: AskUserQuestionMode,
    answers: AskAnswer[],
    context?: string,
    message?: string,
): AskUserQuestionResultDetails {
    return { status, question, context, mode, answers, message };
}

function cancelledResult(question: string, mode: AskUserQuestionMode, context?: string) {
    const message = "User cancelled the question";
    return {
        content: [{ type: "text" as const, text: message }],
        details: buildStructuredResult("cancelled", question, mode, [], context, message),
    };
}

function unavailableResult(
    question: string,
    mode: AskUserQuestionMode,
    message: string,
    context?: string,
) {
    return {
        content: [{ type: "text" as const, text: message }],
        details: buildStructuredResult("unavailable", question, mode, [], context, message),
    };
}

function buildResult(
    question: string,
    context: string | undefined,
    mode: AskUserQuestionMode,
    answers: AskAnswer[],
) {
    let text: string;
    if (mode === "text") {
        const answer = answers[0];
        text =
            answer.label.trim().length > 0
                ? `User answered: ${answer.label}`
                : "User submitted an empty response";
    } else if (mode === "single-select") {
        text = `User selected: ${formatAnswerForModel(answers[0])}`;
    } else {
        text = `User selected:\n${answers.map((answer) => `- ${formatAnswerForModel(answer)}`).join("\n")}`;
    }

    return {
        content: [{ type: "text" as const, text }],
        details: buildStructuredResult("answered", question, mode, answers, context),
    };
}

function createAnswerEditor(tui: TUI, theme: Theme, autocomplete: AutocompleteProvider): Editor {
    const editor = new Editor(tui, createEditorTheme(theme));
    editor.setAutocompleteProvider(autocomplete);
    return editor;
}

function optionItems(options: AskOption[]): OptionItem[] {
    return options.map((option, index) => ({ ...option, kind: "option", index: index + 1 }));
}

/**
 * While its suggestion list is open the editor owns the keyboard, except Enter: the editor would
 * submit instead of applying the highlighted completion, which is what Tab does.
 */
function handleAutocompleteInput(editor: Editor, data: string, tui: TUI): boolean {
    if (!editor.isShowingAutocomplete()) return false;
    editor.handleInput(matchesKey(data, Key.enter) ? "\t" : data);
    tui.requestRender();
    return true;
}

function handleEditModeInput(
    editor: Editor,
    kb: KeybindingsManager,
    data: string,
    tui: TUI,
    onBack: () => void,
): void {
    if (handleAutocompleteInput(editor, data, tui)) return;
    if (kb.matches(data, "tui.select.cancel")) {
        onBack();
        tui.requestRender();
        return;
    }
    editor.handleInput(data);
    tui.requestRender();
}

async function askFreeText(
    ctx: ExtensionToolContext,
    question: string,
    context: string | undefined,
    autocomplete: AutocompleteProvider,
): Promise<string | null> {
    return ctx.ui.custom(
        (tui, theme, kb, done: (result: string | null) => void) => {
            const dialog = createDialog(theme, question, context);
            const editor = createAnswerEditor(tui, theme, autocomplete);
            editor.onSubmit = (value) => done(value);
            dialog.body.addChild(editor);
            dialog.footer.setText(footerLines(theme, "Enter to submit • Tab insert • Esc cancel"));

            return dialog.view((data) => {
                if (handleAutocompleteInput(editor, data, tui)) return;
                if (kb.matches(data, "tui.select.cancel")) {
                    done(null);
                    return;
                }
                editor.handleInput(data);
                tui.requestRender();
            });
        },
        // pi is waiting on the user, not working: report OSC 7501 "blocked" for this inline dialog.
        { blocked: { kind: "question", message: question } },
    );
}

async function askSingleChoice({
    ctx,
    question,
    context,
    options,
    autocomplete,
}: {
    ctx: ExtensionToolContext;
    question: string;
    context: string | undefined;
    options: AskOption[];
    autocomplete: AutocompleteProvider;
}): Promise<AskAnswer | null> {
    const items: ChoiceItem[] = [
        ...optionItems(options),
        { kind: "other", label: getOtherLabel(options) },
    ];

    return ctx.ui.custom(
        (tui, theme, kb, done: (result: AskAnswer | null) => void) => {
            const dialog = createDialog(theme, question, context);
            const editor = createAnswerEditor(tui, theme, autocomplete);
            let editMode = false;

            const list = new SelectList(
                items.map((item, position) => ({
                    value: String(position),
                    label: item.kind === "option" ? `${item.index}. ${item.label}` : item.label,
                    description: item.kind === "option" ? item.description : undefined,
                })),
                MAX_VISIBLE_ROWS,
                createListTheme(theme),
            );
            list.onCancel = () => done(null);
            list.onSelect = (selected) => {
                const item = items[Number(selected.value)];
                if (item.kind !== "other") {
                    done({
                        type: "option",
                        label: item.label,
                        value: item.value,
                        index: item.index,
                    });
                    return;
                }
                editMode = true;
                editor.setText("");
                renderBody();
            };

            editor.onSubmit = (value) => {
                const trimmed = value.trim();
                if (!trimmed) return;
                done({ type: "other", label: trimmed, value: trimmed });
            };

            function renderBody(): void {
                dialog.body.clear();
                dialog.body.addChild(list);
                if (editMode) {
                    dialog.body.addChild(
                        new Text(theme.fg("muted", "Write your custom answer:"), 1, 0),
                    );
                    dialog.body.addChild(editor);
                }
                dialog.body.invalidate();
                dialog.footer.setText(
                    footerLines(
                        theme,
                        editMode
                            ? "Enter to submit • Tab insert • Esc to go back"
                            : "↑↓ navigate • Enter select • Esc cancel",
                    ),
                );
                tui.requestRender();
            }

            function handleInput(data: string): void {
                if (!editMode) {
                    list.handleInput(data);
                    tui.requestRender();
                    return;
                }
                handleEditModeInput(editor, kb, data, tui, () => {
                    editMode = false;
                    editor.setText("");
                    renderBody();
                });
            }

            renderBody();
            return dialog.view(handleInput);
        },
        { blocked: { kind: "question", message: question } },
    );
}

async function askMultiChoice(
    ctx: ExtensionToolContext,
    question: string,
    context: string | undefined,
    options: AskOption[],
    autocomplete: AutocompleteProvider,
): Promise<AskAnswer[] | null> {
    const items: MultiChoiceItem[] = [
        ...optionItems(options),
        { kind: "other", label: getOtherLabel(options) },
        { kind: "submit" },
    ];

    return ctx.ui.custom(
        (tui, theme, kb, done: (result: AskAnswer[] | null) => void) => {
            const dialog = createDialog(theme, question, context);
            const editor = createAnswerEditor(tui, theme, autocomplete);
            const checked = new Set<number>();
            let otherAnswer: string | undefined;
            let editMode = false;
            let cursor = 0;
            let list = createList();

            function selectedCount(): number {
                return checked.size + (otherAnswer === undefined ? 0 : 1);
            }

            function answers(): AskAnswer[] {
                const picked: AskAnswer[] = [];
                for (const item of items) {
                    if (item.kind !== "option" || !checked.has(item.index)) continue;
                    picked.push({
                        type: "option",
                        label: item.label,
                        value: item.value,
                        index: item.index,
                    });
                }
                if (otherAnswer !== undefined) {
                    picked.push({ type: "other", label: otherAnswer, value: otherAnswer });
                }
                return sortAnswers(picked);
            }

            function rowLabel(item: MultiChoiceItem): string {
                switch (item.kind) {
                    case "option":
                        return `${checked.has(item.index) ? "[x]" : "[ ]"} ${item.index}. ${item.label}`;
                    case "other":
                        return otherAnswer === undefined
                            ? `[ ] ${item.label}`
                            : `[x] ${item.label} — ${otherAnswer}`;
                    case "submit":
                        return selectedCount() > 0
                            ? `✓ Submit (${selectedCount()} selected)`
                            : "○ Submit";
                }
            }

            function createList(): SelectList {
                const next = new SelectList(
                    items.map((item, position) => ({
                        value: String(position),
                        label: rowLabel(item),
                        description: item.kind === "option" ? item.description : undefined,
                    })),
                    MAX_VISIBLE_ROWS,
                    createListTheme(theme),
                );
                next.setSelectedIndex(cursor);
                next.onCancel = () => done(null);
                next.onSelect = (selected) => select(items[Number(selected.value)]);
                next.onSelectionChange = (selected) => {
                    cursor = Number(selected.value);
                };
                return next;
            }

            function select(item: MultiChoiceItem): void {
                switch (item.kind) {
                    case "option":
                        if (checked.has(item.index)) checked.delete(item.index);
                        else checked.add(item.index);
                        renderBody();
                        return;
                    case "other":
                        editMode = true;
                        editor.setText(otherAnswer ?? "");
                        renderBody();
                        return;
                    case "submit":
                        if (selectedCount() > 0) done(answers());
                        return;
                }
            }

            editor.onSubmit = (value) => {
                const trimmed = value.trim();
                if (!trimmed) return;
                otherAnswer = trimmed;
                editMode = false;
                renderBody();
            };

            function renderBody(): void {
                list = createList();
                dialog.body.clear();
                dialog.body.addChild(list);
                if (editMode) {
                    dialog.body.addChild(
                        new Text(theme.fg("muted", "Write your custom answer:"), 1, 0),
                    );
                    dialog.body.addChild(editor);
                }
                dialog.body.invalidate();
                dialog.footer.setText(
                    footerLines(
                        theme,
                        editMode
                            ? "Enter to save • Tab insert • Esc to go back"
                            : "↑↓ navigate • Space toggle • Enter edit/submit • Esc cancel",
                        !editMode && selectedCount() === 0
                            ? "Select at least one answer before submitting."
                            : undefined,
                    ),
                );
                tui.requestRender();
            }

            function handleInput(data: string): void {
                if (editMode) {
                    handleEditModeInput(editor, kb, data, tui, () => {
                        editMode = false;
                        editor.setText(otherAnswer ?? "");
                        renderBody();
                    });
                    return;
                }
                if (matchesKey(data, Key.space)) {
                    const selected = list.getSelectedItem();
                    const item = selected ? items[Number(selected.value)] : undefined;
                    if (item?.kind === "option") {
                        select(item);
                    } else if (item?.kind === "other") {
                        if (otherAnswer === undefined) select(item);
                        else {
                            otherAnswer = undefined;
                            renderBody();
                        }
                    }
                    return;
                }
                list.handleInput(data);
                tui.requestRender();
            }

            renderBody();
            return dialog.view(handleInput);
        },
        { blocked: { kind: "question", message: question } },
    );
}

export default function askUserQuestion(pi: ExtensionAPI) {
    pi.registerTool<typeof AskUserQuestionParams, AskUserQuestionResultDetails>({
        name: "ask_user_question",
        label: "ask_user_question",
        exposure: "model-only",
        annotations: { readOnlyHint: true, idempotentHint: false },
        description: "Ask the user a single question and pause execution until they answer.",
        promptSnippet:
            "Ask one clarifying question when the requirement, preference, or path is unclear",
        parameters: AskUserQuestionParams,

        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const options = normalizeOptions(params.options);
            const context = params.details?.trim() || undefined;
            const mode: AskUserQuestionMode =
                options.length === 0
                    ? "text"
                    : params.multiSelect
                      ? "multi-select"
                      : "single-select";

            if (signal?.aborted) {
                return cancelledResult(params.question, mode, context);
            }

            if (!ctx.hasUI) {
                return unavailableResult(
                    params.question,
                    mode,
                    "ask_user_question is not supported in non-interactive or subagent sessions. Provide all instructions and parameters upfront.",
                    context,
                );
            }

            const autocomplete = new CombinedAutocompleteProvider(pi.getCommands(), ctx.cwd, "fd");

            if (mode === "text") {
                const answer = await askFreeText(ctx, params.question, context, autocomplete);
                if (answer === null) {
                    return cancelledResult(params.question, mode, context);
                }
                return buildResult(params.question, context, mode, [
                    { type: "text", label: answer.trim(), value: answer.trim() },
                ]);
            }

            if (mode === "single-select") {
                const answer = await askSingleChoice({
                    ctx,
                    question: params.question,
                    context,
                    options,
                    autocomplete,
                });
                if (!answer) {
                    return cancelledResult(params.question, mode, context);
                }
                return buildResult(params.question, context, mode, [answer]);
            }

            const answers = await askMultiChoice(
                ctx,
                params.question,
                context,
                options,
                autocomplete,
            );
            if (!answers) {
                return cancelledResult(params.question, mode, context);
            }
            return buildResult(params.question, context, mode, answers);
        },

        renderCall(args, theme) {
            const options = normalizeOptions(args.options);
            let text =
                theme.fg("toolTitle", theme.bold("ask_user_question ")) +
                theme.fg("muted", args.question);
            if (args.multiSelect) {
                text += theme.fg("dim", " [multi-select]");
            }
            if (options.length > 0) {
                const labels = [
                    ...options.map((option) => option.label),
                    getOtherLabel(options),
                ].join(", ");
                text += `\n${theme.fg("dim", `  Options: ${labels}`)}`;
            }
            return new Text(text, 0, 0);
        },

        renderResult(result, _options, theme) {
            const details = result.details;
            if (!details) {
                const first = result.content[0];
                return new Text(first?.type === "text" ? first.text : "", 0, 0);
            }

            if (details.status === "cancelled") {
                return new Text(theme.fg("warning", details.message || "Cancelled"), 0, 0);
            }

            if (details.status === "unavailable") {
                return new Text(
                    theme.fg("warning", details.message || "ask_user_question unavailable"),
                    0,
                    0,
                );
            }

            const lines = details.answers.map((answer) => {
                switch (answer.type) {
                    case "text":
                        return `${theme.fg("success", "✓ ")}${theme.fg("accent", answer.label || "(empty response)")}`;
                    case "other":
                        return `${theme.fg("success", "✓ ")}${theme.fg("muted", "Other: ")}${theme.fg("accent", answer.label)}`;
                    case "option":
                        return `${theme.fg("success", "✓ ")}${theme.fg("accent", `${answer.index}. ${answer.label}`)}`;
                }
            });
            return new Text(lines.join("\n"), 0, 0);
        },
    });
}
