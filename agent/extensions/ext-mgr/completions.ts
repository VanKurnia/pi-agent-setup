/**
 * ext-mgr — the `/extensions` argument grammar and its completion, kept out of
 * the command handler so a keystroke costs nothing but this module.
 *
 * Pi hands the whole argument text back as the completion prefix and replaces
 * exactly that text, so every item carries the full argument it produces.
 */
import type { AutocompleteItem } from "@earendil-works/pi-tui";

/** Every verb `handleExtensionsCommand` dispatches. */
const VERBS = ["list", "extensions", "plugins", "preset", "presets"];
const PRESET_VERBS = ["list", "save", "load", "delete"];
/** Sub-verbs whose remaining argument is an existing preset name. */
const NAMED_PRESET_VERBS = new Set(["load", "delete"]);

function argumentItems(head: string, candidates: string[], partial: string): AutocompleteItem[] {
    return candidates
        .filter((candidate) => candidate.startsWith(partial))
        .map((candidate) => ({ value: `${head}${candidate}`, label: candidate }));
}

export async function extensionsCompletions(
    argumentText: string,
): Promise<AutocompleteItem[] | null> {
    const atWordStart = argumentText === "" || /\s$/.test(argumentText);
    const words = argumentText.split(/\s+/).filter(Boolean);

    if (words.length === 0) return argumentItems("", VERBS, "");
    if (words.length === 1 && !atWordStart) return argumentItems("", VERBS, words[0]);

    const [verb, ...rest] = words;
    if (verb !== "preset" && verb !== "presets") return null;
    if (rest.length === 0) return argumentItems(`${verb} `, PRESET_VERBS, "");
    const [subVerb, ...names] = rest;
    if (rest.length === 1 && !atWordStart) return argumentItems(`${verb} `, PRESET_VERBS, subVerb);
    if (!NAMED_PRESET_VERBS.has(subVerb) || names.length > 1) return null;

    const { readPresetFile } = await import("./manager.js");
    const stored = await readPresetFile();
    return argumentItems(
        `${verb} ${subVerb} `,
        Object.keys(stored.presets),
        atWordStart ? "" : (names[0] ?? ""),
    );
}
