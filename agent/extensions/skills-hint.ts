/**
 * skills-hint — argument autocomplete for the builtin `/skill:<name>` commands.
 *
 * Pi builds those commands without `getArgumentCompletions` (only name and
 * description reach the provider), so their arguments have exactly one hook:
 * `ctx.ui.addAutocompleteProvider`. This wrapper answers
 * `/skill:<name> <partial>` from the skill's frontmatter `argument-hint`
 * (`metadata.argument-hint` first, top-level fallback) and hands every other
 * input back to pi's own provider. Only the first argument token completes;
 * later arguments keep pi's file completion.
 */
import {
    CONFIG_DIR_NAME,
    getAgentDir,
    loadSkillsFromDir,
    parseFrontmatter,
    type ExtensionAPI,
    type SkillFrontmatter,
} from "@earendil-works/pi-coding-agent";
import type {
    AutocompleteItem,
    AutocompleteProvider,
    AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
import { homedir } from "node:os";
import { safeReadText } from "./shared/safe-read.ts";

// "[quick | plan <desc>] [--issues]" -> ["quick", "plan", "--issues"].
function hintToTokens(hint: string): string[] {
    const cleaned = hint.replace(/<[^>]*>/g, " ");
    return [...new Set(cleaned.match(/-{0,2}[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? [])];
}

/** YAML gives a string for a quoted hint and a sequence for an unquoted one. */
function hintText(value: unknown): string | null {
    const text = Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string").join(" ")
        : value;
    return typeof text === "string" ? text.trim() || null : null;
}

function readHintTokens(file: string): string[] {
    const text = safeReadText(file);
    if (!text) return [];
    try {
        const { frontmatter } = parseFrontmatter<SkillFrontmatter>(text);
        const metadata = frontmatter.metadata;
        const nested =
            typeof metadata === "object" && metadata !== null
                ? (metadata as Record<string, unknown>)
                : {};
        const hint = hintText(nested["argument-hint"]) ?? hintText(frontmatter["argument-hint"]);
        return hint ? hintToTokens(hint) : [];
    } catch {
        return [];
    }
}

function loadHintedSkills(cwd: string): Map<string, string[]> {
    const dirs = [
        join(getAgentDir(), "skills"),
        join(homedir(), ".agents", "skills"),
        join(cwd, CONFIG_DIR_NAME, "skills"),
        join(cwd, ".agents", "skills"),
    ];
    const out = new Map<string, string[]>();
    for (const dir of dirs) {
        for (const skill of loadSkillsFromDir({ dir, source: "skills-hint" }).skills) {
            const tokens = readHintTokens(skill.filePath);
            if (tokens.length > 0 && !out.has(skill.name)) out.set(skill.name, tokens);
        }
    }
    return out;
}

// `/skill:improve re|` -> { name: "improve", partial: "re" }; else null.
// The required space keeps plain `/skill:imp` name completion on the builtin path.
function matchSkillInput(textBeforeCursor: string): { name: string; partial: string } | null {
    const m = textBeforeCursor.match(/\/skill:([A-Za-z0-9_-]+)\s+(\S*)$/);
    return m ? { name: m[1], partial: m[2] } : null;
}

function createSkillHintProvider(
    current: AutocompleteProvider,
    skills: Map<string, string[]>,
): AutocompleteProvider {
    return {
        async getSuggestions(
            lines,
            cursorLine,
            cursorCol,
            options,
        ): Promise<AutocompleteSuggestions | null> {
            const match = matchSkillInput((lines[cursorLine] ?? "").slice(0, cursorCol));
            if (!match || options.signal.aborted) {
                return current.getSuggestions(lines, cursorLine, cursorCol, options);
            }
            const hits = skills.get(match.name)?.filter((t) => t.startsWith(match.partial)) ?? [];
            if (hits.length === 0) {
                return current.getSuggestions(lines, cursorLine, cursorCol, options);
            }
            const items: AutocompleteItem[] = hits.map((value) => ({ value, label: value }));
            return { items, prefix: match.partial };
        },

        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
            return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        },

        shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
            return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
        },
    };
}

export default function (pi: ExtensionAPI): void {
    pi.on("session_start", async (_event, ctx) => {
        if (ctx.mode !== "tui") return;
        const skills = loadHintedSkills(ctx.cwd);
        if (skills.size === 0) return;
        ctx.ui.addAutocompleteProvider((current) => createSkillHintProvider(current, skills));
    });
}
