import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

type ThemeLike = {
    fg(color: string, text: string): string;
    bold?: (text: string) => string;
    italic?: (text: string) => string;
    underline?: (text: string) => string;
};
export type { ThemeLike };

export const EDITOR_ACCENT_STYLE = "blue";

export const EDITOR_BORDER_STYLE = "bright-black";

export const MAX_SAFE_SGR_PREFIX_CODE_UNITS = 96;

export const MAX_SAFE_SGR_PREFIX_SEQUENCES = 4;

export type SourceStyleFallback = {
    theme: ColorSpec;
    terminal: ColorSpec;
};

export const EDITOR_ACCENT_FALLBACK: SourceStyleFallback = {
    theme: "accent",
    terminal: EDITOR_ACCENT_STYLE,
};

export const EDITOR_BORDER_FALLBACK: SourceStyleFallback = {
    theme: "borderMuted",
    terminal: EDITOR_BORDER_STYLE,
};

export const EDITOR_SHELL_RAIL_STYLE = "bright-cyan";

export const EDITOR_SHELL_RAIL_FALLBACK: SourceStyleFallback = {
    theme: "bashMode",
    terminal: EDITOR_SHELL_RAIL_STYLE,
};

function isHexColor(value: string): boolean {
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value);
}

function expandHexColor(hex: string): string {
    const body = hex.slice(1);
    if (body.length === 3) {
        return body
            .split("")
            .map((ch) => ch + ch)
            .join("");
    }
    return body;
}

function hexToAnsi(hex: string, isBackground = false): string {
    const normalized = expandHexColor(hex);
    const r = Number.parseInt(normalized.slice(0, 2), 16);
    const g = Number.parseInt(normalized.slice(2, 4), 16);
    const b = Number.parseInt(normalized.slice(4, 6), 16);
    return `\x1b[${isBackground ? 48 : 38};2;${r};${g};${b}m`;
}

const terminalColorCodes = new Map([
    ["black", 30],
    ["red", 31],
    ["green", 32],
    ["yellow", 33],
    ["blue", 34],
    ["purple", 35],
    ["cyan", 36],
    ["white", 37],
    ["bright-black", 90],
    ["bright-red", 91],
    ["bright-green", 92],
    ["bright-yellow", 93],
    ["bright-blue", 94],
    ["bright-purple", 95],
    ["bright-cyan", 96],
    ["bright-white", 97],
]);

const terminalStyleModifiers = new Map([
    ["bold", 1],
    ["dim", 2],
    ["dimmed", 2],
    ["italic", 3],
    ["underline", 4],
]);

const themeColorNameMap = new Map([
    ["red", "error"],
    ["bright-red", "error"],
    ["green", "success"],
    ["bright-green", "success"],
    ["yellow", "warning"],
    ["bright-yellow", "warning"],
    ["blue", "syntaxFunction"],
    ["bright-blue", "syntaxFunction"],
    ["cyan", "syntaxFunction"],
    ["bright-cyan", "syntaxFunction"],
    ["purple", "syntaxKeyword"],
    ["bright-purple", "syntaxKeyword"],
    ["black", "muted"],
    ["bright-black", "muted"],
    ["white", "text"],
    ["bright-white", "text"],
]);

const themeStyleModifiers = new Set(["bold", "italic", "underline"]);

const themeColorTokens = new Set<ThemeColor>([
    "accent",
    "border",
    "borderAccent",
    "borderMuted",
    "success",
    "error",
    "warning",
    "muted",
    "dim",
    "text",
    "thinkingText",
    "userMessageText",
    "customMessageText",
    "customMessageLabel",
    "toolTitle",
    "toolOutput",
    "mdHeading",
    "mdLink",
    "mdLinkUrl",
    "mdCode",
    "mdCodeBlock",
    "mdCodeBlockBorder",
    "mdQuote",
    "mdQuoteBorder",
    "mdHr",
    "mdListBullet",
    "toolDiffAdded",
    "toolDiffRemoved",
    "toolDiffContext",
    "syntaxComment",
    "syntaxKeyword",
    "syntaxFunction",
    "syntaxVariable",
    "syntaxString",
    "syntaxNumber",
    "syntaxType",
    "syntaxOperator",
    "syntaxPunctuation",
    "thinkingOff",
    "thinkingMinimal",
    "thinkingLow",
    "thinkingMedium",
    "thinkingHigh",
    "thinkingXhigh",
    "thinkingMax",
    "bashMode",
]);

function terminalColorToAnsi(color: string, isBackground = false): string | undefined {
    const normalized = color.toLowerCase();
    const colorCode = terminalColorCodes.get(normalized);
    if (colorCode !== undefined) return `${isBackground ? colorCode + 10 : colorCode}`;

    if (/^(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/.test(normalized)) {
        return `${isBackground ? 48 : 38};5;${normalized}`;
    }

    if (isHexColor(normalized)) return hexToAnsi(normalized, isBackground).slice(2, -1);
    return undefined;
}

function isExplicitTerminalColorToken(token: string): boolean {
    const normalized = token.toLowerCase();
    if (normalized.startsWith("fg:") || normalized.startsWith("bg:")) return true;
    if (isHexColor(normalized)) return true;
    return /^(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/.test(normalized);
}

function isSupportedStyleToken(token: string): boolean {
    const normalized = token.toLowerCase();
    if (terminalStyleModifiers.has(normalized)) return true;
    if (terminalColorToAnsi(normalized) !== undefined) return true;

    const isForeground = normalized.startsWith("fg:");
    const isBackground = normalized.startsWith("bg:");
    if (isForeground || isBackground) {
        return terminalColorToAnsi(normalized.slice(3), isBackground) !== undefined;
    }

    return themeColorTokens.has(token as ThemeColor);
}

export function isSupportedColorSpec(style: ColorSpec): boolean {
    const trimmed = style.trim();
    if (trimmed === "") return true;
    return trimmed.split(/\s+/).every(isSupportedStyleToken);
}

function applyThemeModifiers(theme: ThemeLike, styleTokens: string[], text: string): string {
    let rendered = text;
    for (const token of styleTokens) {
        const normalized = token.toLowerCase();
        if (normalized === "bold") rendered = theme.bold?.(rendered) ?? rendered;
        if (normalized === "italic") rendered = theme.italic?.(rendered) ?? rendered;
        if (normalized === "underline") rendered = theme.underline?.(rendered) ?? rendered;
    }
    return rendered;
}

export function safeThemeFg(theme: ThemeLike, color: string, text: string): string {
    try {
        return theme.fg(color, text);
    } catch {
        return text;
    }
}

function mapThemeColor(styleTokens: string[]): string | undefined {
    let fallback: string | undefined;
    for (const token of styleTokens) {
        const normalized = token.toLowerCase();
        if (themeStyleModifiers.has(normalized)) continue;
        if (normalized === "dim" || normalized === "dimmed") {
            fallback = "muted";
            continue;
        }

        const mapped = themeColorNameMap.get(normalized);
        if (mapped) return mapped;
        return token;
    }
    return fallback;
}

/**
 * Colorize text using a theme color token or hex color.
 * Non-hex values are passed directly to `theme.fg()`; invalid tokens fall back
 * to unstyled text so a config typo does not break rendering.
 */
export function colorize(theme: ThemeLike, color: ColorSpec, text: string): string {
    if (isHexColor(color)) {
        return `${hexToAnsi(color)}${text}\x1b[39m`;
    }
    return safeThemeFg(theme, color, text);
}

export function renderTerminalStyle(style: string, text: string): string {
    const codes: string[] = [];
    for (const token of style.trim().split(/\s+/)) {
        if (!token) continue;

        const normalized = token.toLowerCase();
        const modifier = terminalStyleModifiers.get(normalized);
        if (modifier !== undefined) {
            codes.push(`${modifier}`);
            continue;
        }

        const isForeground = normalized.startsWith("fg:");
        const isBackground = normalized.startsWith("bg:");
        const colorName = isForeground || isBackground ? normalized.slice(3) : normalized;
        const color = terminalColorToAnsi(colorName, isBackground);
        if (color) codes.push(color);
    }

    return codes.length ? `\x1b[${codes.join(";")}m${text}\x1b[0m` : text;
}

/**
 * Apply Starship-style terminal styling first, falling back to Pi theme tokens for
 * legacy config values such as "accent" or "syntaxKeyword".
 */
export function renderStyle(theme: ThemeLike, style: ColorSpec, text: string): string {
    if (style.trim() === "") return text;
    const styled = renderTerminalStyle(style, text);
    return styled === text ? colorize(theme, style, text) : styled;
}

export function renderThemeStyle(theme: ThemeLike, style: ColorSpec, text: string): string {
    const trimmed = style.trim();
    if (trimmed === "") return text;

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.some(isExplicitTerminalColorToken)) return renderTerminalStyle(style, text);

    const color = mapThemeColor(tokens) ?? "text";
    return safeThemeFg(theme, color, applyThemeModifiers(theme, tokens, text));
}

function renderStyleStrict(theme: ThemeLike, style: ColorSpec, text: string): string {
    if (style.trim() === "") return text;
    const styled = renderTerminalStyle(style, text);
    return styled === text ? theme.fg(style, text) : styled;
}

function renderThemeStyleStrict(theme: ThemeLike, style: ColorSpec, text: string): string {
    const trimmed = style.trim();
    if (trimmed === "") return text;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.some(isExplicitTerminalColorToken)) return renderTerminalStyle(style, text);
    const color = mapThemeColor(tokens) ?? "text";
    return theme.fg(color, applyThemeModifiers(theme, tokens, text));
}

export function renderStyleForSource(
    theme: ThemeLike,
    source: ColorSource,
    style: ColorSpec,
    text: string,
): string {
    return source === "terminal"
        ? renderStyle(theme, style, text)
        : renderThemeStyle(theme, style, text);
}

export function renderStyleForSourceOrFallback(
    theme: ThemeLike,
    source: ColorSource,
    style: ColorSpec | undefined,
    fallback: ColorSpec | SourceStyleFallback,
    text: string,
): string {
    const fallbackStyle = typeof fallback === "string" ? fallback : fallback[source];
    return renderStyleForSource(theme, source, style ?? fallbackStyle, text);
}

export function renderStyleForSourceOrFallbackStrict(
    theme: ThemeLike,
    source: ColorSource,
    style: ColorSpec | undefined,
    fallback: ColorSpec | SourceStyleFallback,
    text: string,
): string {
    const fallbackStyle = typeof fallback === "string" ? fallback : fallback[source];
    const resolvedStyle = style ?? fallbackStyle;
    return source === "terminal"
        ? renderStyleStrict(theme, resolvedStyle, text)
        : renderThemeStyleStrict(theme, resolvedStyle, text);
}

export function renderEditorBorder(text: string): string {
    return renderTerminalStyle(EDITOR_BORDER_STYLE, text);
}

export const componentColorKeys = {
    footer: [
        "prNumber",
        "prUrl",
        "ci",
        "tokenRate",
        "cwd",
        "sessionName",
        "gitBranch",
        "gitStatus",
        "contextNormal",
        "contextWarning",
        "contextError",
        "cost",
        "sessionDuration",
        "tokens",
        "separator",
        "extensionStatus",
        "gitCommit",
        "gitMetricsAdded",
        "gitMetricsDeleted",
        "username",
        "time",
        "os",
    ],
    editor: [
        "prNumber",
        "prUrl",
        "ci",
        "tokenRate",
        "cwd",
        "sessionName",
        "gitBranch",
        "gitStatus",
        "contextNormal",
        "contextWarning",
        "contextError",
        "cacheHit",
        "cost",
        "sessionDuration",
        "accent",
        "border",
        "prompt",
        "rail",
        "shellRail",
        "model",
        "provider",
        "thinking",
        "thinkingMinimal",
        "thinkingLow",
        "thinkingMedium",
        "thinkingHigh",
        "thinkingXhigh",
        "thinkingMax",
    ],
    userMessages: ["accent", "border"],
    selectorBorders: ["border"],
} as const;

export type ColorOwner = keyof typeof componentColorKeys;

export type ComponentColorKey<O extends ColorOwner> = (typeof componentColorKeys)[O][number];

export type ComponentColors<O extends ColorOwner> = Partial<
    Record<ComponentColorKey<O>, ColorSpec>
>;

const editorLegacyKeys = {
    accent: "editorAccent",
    border: "editorBorder",
    prompt: "editorPrompt",
    rail: "editorRail",
    shellRail: "editorShellRail",
    gitBranch: "editorGitBranch",
    model: "editorModel",
    provider: "editorProvider",
    thinking: "editorThinking",
    thinkingMinimal: "editorThinkingMinimal",
    thinkingLow: "editorThinkingLow",
    thinkingMedium: "editorThinkingMedium",
    thinkingHigh: "editorThinkingHigh",
    thinkingXhigh: "editorThinkingXhigh",
    thinkingMax: "editorThinkingMax",
} as const;

/** Resolve only raw styles. Role-specific chains and selected-source defaults stay with the renderer. */
export function componentColor(
    config: ZentuiConfig,
    owner: "footer",
    key: ComponentColorKey<"footer">,
): string;

export function componentColor(
    config: ZentuiConfig,
    owner: "editor",
    key: Exclude<ComponentColorKey<"editor">, keyof typeof editorLegacyKeys | "cacheHit">,
): string;

export function componentColor<O extends ColorOwner>(
    config: ZentuiConfig,
    owner: O,
    key: ComponentColorKey<O>,
): string | undefined;

export function componentColor<O extends ColorOwner>(
    config: ZentuiConfig,
    owner: O,
    key: ComponentColorKey<O>,
): string | undefined {
    const local = (
        config.components[owner].colors as Partial<Record<string, string>> | undefined
    )?.[key];
    if (typeof local === "string" && isSupportedColorSpec(local)) return local;
    if (owner === "selectorBorders" || ["prNumber", "prUrl", "ci", "tokenRate"].includes(key))
        return undefined;
    const legacy =
        owner === "editor"
            ? (editorLegacyKeys[key as keyof typeof editorLegacyKeys] ?? key)
            : owner === "userMessages"
              ? key === "accent"
                  ? "editorAccent"
                  : "editorBorder"
              : key;
    return config.colors[legacy as keyof PolishedTuiColors];
}

/** Opencode chrome style (rail + model label) while the input is in shell-command mode. */
export function editorShellColor(config: ZentuiConfig): {
    color: ColorSpec | undefined;
    fallback: SourceStyleFallback;
} {
    return {
        color:
            componentColor(config, "editor", "shellRail") ??
            componentColor(config, "editor", "accent"),
        fallback: EDITOR_SHELL_RAIL_FALLBACK,
    };
}

function normalizeStatusWhitespace(value: string): string {
    return value
        .replace(/[\r\n\t\f\v]+/g, " ")
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function sanitizeExtensionStatusText(value: string): string {
    return normalizeStatusWhitespace(stripVTControlCharacters(value));
}

function sanitizeExtensionStatusOriginalText(value: string): string {
    // Preserve only SGR and HTTP(S) OSC 8 links. Never pass title/clipboard/cursor controls.
    const marker = `__ZENTUI_${randomUUID()}_`;
    const sequences: Array<{ sequence: string; url: string | undefined }> = [];
    const protectedValue = value.replace(
        /\x1b\[[0-9;:]*m|\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g,
        (sequence, url: string | undefined) =>
            `${marker}${sequences.push({ sequence, url }) - 1}__`,
    );
    const cleaned = normalizeStatusWhitespace(stripVTControlCharacters(protectedValue));
    let activeLink = false;
    const restored = cleaned.replace(new RegExp(`${marker}(\\d+)__`, "g"), (_match, index) => {
        const entry = sequences[Number(index)];
        if (!entry) return "";
        const { sequence, url } = entry;
        if (url === undefined) return sequence;
        const close = activeLink ? "\x1b]8;;\x07" : "";
        activeLink = false;
        if (!url || /[\s\x00-\x1f\x7f-\x9f]/.test(url)) return close;
        try {
            const parsed = new URL(url);
            if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return close;
            activeLink = true;
            return `${close}\x1b]8;;${parsed.href}\x07`;
        } catch {
            return close;
        }
    });
    const result = restored + (activeLink ? "\x1b]8;;\x07" : "");
    return sanitizeExtensionStatusText(result).length > 0 ? result : "";
}

export const MAX_CUSTOM_VARIABLES = 16;

export const MAX_CUSTOM_VARIABLE_KEY_CODE_UNITS = 64;

export type CustomVariableColorMode = "original" | "zentui";

/** A safe single-line value, closing publisher links and styles before adjacent frame content. */
export function sanitizeCustomVariableText(
    value: string,
    colorMode: CustomVariableColorMode = "original",
): string {
    if (colorMode === "zentui") return sanitizeExtensionStatusText(value);
    const text = sanitizeExtensionStatusOriginalText(value);
    let lastSgr: string | undefined;
    for (const match of text.matchAll(/\x1b\[[0-9;:]*m/g)) lastSgr = match[0];
    return lastSgr && lastSgr !== "\x1b[0m" && lastSgr !== "\x1b[m" ? `${text}\x1b[0m` : text;
}

export type CustomValueColors = Readonly<Record<string, ColorSpec>>;

const MAX_CUSTOM_VALUE_COLOR_STYLE_CODE_UNITS = 4096;

const excludedKeys = new Set(["__proto__", "constructor", "prototype"]);

function isPublisherKey(key: string): boolean {
    return (
        typeof key === "string" &&
        key.length > 0 &&
        key.length <= MAX_CUSTOM_VARIABLE_KEY_CODE_UNITS &&
        !excludedKeys.has(key) &&
        !/[\s\x00-\x20\x7f-\x9f]/.test(key)
    );
}

function isStyle(value: unknown): value is ColorSpec {
    return (
        typeof value === "string" &&
        value.length <= MAX_CUSTOM_VALUE_COLOR_STYLE_CODE_UNITS &&
        isSupportedColorSpec(value)
    );
}

/** Resolve by stable publisher ID, never an alias or prototype lookup. Empty is an override. */
export function customValueColor(
    colors: CustomValueColors | undefined,
    key: string,
): ColorSpec | undefined {
    try {
        if (!colors || typeof colors !== "object" || Array.isArray(colors) || !isPublisherKey(key))
            return undefined;
        const descriptor = Object.getOwnPropertyDescriptor(colors, key);
        return descriptor?.enumerable && "value" in descriptor && isStyle(descriptor.value)
            ? descriptor.value
            : undefined;
    } catch {
        return undefined;
    }
}

export function renderCustomValue(options: {
    key: string;
    raw: string;
    colors?: CustomValueColors;
    mode: CustomVariableColorMode;
    theme: ThemeLike;
    source: ColorSource;
    fallbackStyle: ColorSpec;
}): string {
    const { key, raw, colors, mode, theme, source, fallbackStyle } = options;
    const override = customValueColor(colors, key);
    // An explicit override replaces all publisher SGR and links, including resets.
    const text = sanitizeCustomVariableText(raw, override === undefined ? mode : "zentui");
    if (!text) return "";
    if (override !== undefined) return renderStyleForSource(theme, source, override, text);
    return mode === "zentui" ? renderStyleForSource(theme, source, fallbackStyle, text) : text;
}

/** Owner-local aliases reserve builtins, except the backward-compatible ci alias. */
export function normalizeTemplateVariables(
    value: unknown,
    reserved: readonly string[],
): Record<string, string> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const excluded = new Set([
        ...reserved,
        "__proto__",
        "constructor",
        "prototype",
        "fill",
        "wrap",
        "wrap_sep",
        "join_sep",
        "extensions",
    ]);
    return Object.fromEntries(
        Object.entries(value)
            .filter(
                ([name, key]) =>
                    /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) &&
                    (!excluded.has(name) || name === "ci") &&
                    typeof key === "string" &&
                    key.length > 0 &&
                    key.length <= MAX_CUSTOM_VARIABLE_KEY_CODE_UNITS &&
                    !/[\s\x00-\x20\x7f-\x9f]/.test(key),
            )
            .slice(0, MAX_CUSTOM_VARIABLES),
    );
}

/** Internal width-equivalent probes survive packing only when a complete value fits.
 * Probes are restored before any terminal output; publisher strings are never parsed as probes.
 */
export type IconGlyphs = {
    cwd: string;
    git: string;
    ahead: string;
    behind: string;
    diverged: string;
    conflicted: string;
    untracked: string;
    stashed: string;
    modified: string;
    staged: string;
    renamed: string;
    deleted: string;
    typechanged: string;
    cacheHit: string;
    editorPrompt: string;
    rail: string;
    username: string;
    time: string;
    os: string;
};

export type ResolvedIcons = IconGlyphs;

/** Nerd Font defaults, from the Starship Nerd Font preset (https://starship.rs/presets/nerd-font). */
export const DEFAULT_ICONS: IconGlyphs = {
    cwd: "",
    git: "",
    ahead: "↑",
    behind: "↓",
    diverged: "⇕",
    conflicted: "=",
    untracked: "?",
    stashed: "$",
    modified: "!",
    staged: "+",
    renamed: "»",
    deleted: "✘",
    typechanged: "T",
    cacheHit: "󰆼",
    editorPrompt: "",
    rail: "│",
    username: "",
    time: "",
    os: "",
};

export const OS_PLATFORM_ICONS_NERD: Record<string, string> = {
    darwin: "\uf179",
    linux: "\uf17c",
    win32: "\uf17a",
};

export function resolveConfiguredIcons(overrides: Partial<IconGlyphs> = {}): ResolvedIcons {
    const rail =
        typeof overrides.rail === "string" && overrides.rail.trim().length > 0
            ? overrides.rail
            : DEFAULT_ICONS.rail;
    return { ...DEFAULT_ICONS, ...overrides, rail };
}

/** Explicit Zentui template names; host segment IDs are not template aliases. */
export const HOST_TEMPLATE_VARIABLES = [
    "session_id",
    "pr_number",
    "pr_url",
    "ci",
    "subagent_count",
    "token_rate",
    "active_time",
    "hostname",
    "usage_quota",
    "collaboration",
    "stream_state",
    "vim_mode",
    "plan_mode",
    "prewalk_mode",
    "goal_mode",
    "vibe_mode",
    "loop_mode",
] as const;

export type HostTemplateVariable = (typeof HOST_TEMPLATE_VARIABLES)[number];

export type HostTemplateValues = Readonly<Partial<Record<HostTemplateVariable, string>>>;

const names: ReadonlySet<string> = new Set(HOST_TEMPLATE_VARIABLES);

export function isHostTemplateVariable(name: string): name is HostTemplateVariable {
    return names.has(name);
}

/** New roles have no legacy shared-color key; consumers supply their existing safe fallback. */
export function liveMetadataColor(
    config: ZentuiConfig,
    owner: "editor" | "footer",
    name: string,
): string | undefined {
    const role =
        name === "pr_number"
            ? "prNumber"
            : name === "pr_url"
              ? "prUrl"
              : name === "ci"
                ? "ci"
                : name === "token_rate"
                  ? "tokenRate"
                  : undefined;
    return role ? componentColor(config, owner, role) : undefined;
}

export type ColorSpec = string;

export type ColorSource = "theme" | "terminal";

export type ContextStyle = "text" | "gauge" | "text+gauge";

export type SeparatorStyle = "pipe" | "dot" | "chevron" | "none";

export type ModelLabelSource = "id" | "name";

export type EditorStyle = "opencode" | "opencode-copy-friendly";

export type UserMessageStyle = "framed" | "framed-copy-friendly" | "compact" | "labeled";

export type SelectorBorderStyle = "zentui";

export type FooterStyle = "starship";

export type EditorBorderColorMode = "static" | "adaptive";

export type CompletionMenuStyle = "native" | "palette";

export type CompactFooterMaxLines = 1 | 2 | 3 | "unlimited";

export type ExtensionStatusColorMode = "zentui" | "original";

export const DEFAULT_COMPACT_FOOTER_FORMAT =
    "$cwd$wrap(in $session_name)$wrap(on $git_branch) $git_status$fill$context$wrap_sep$tokens";

export type ContextThresholds = { warning: number; error: number };

export type PathDisplayMode = "basename" | "full" | "repository";

export type PathDisplayConfig = { mode: PathDisplayMode; depth: number };

export type GitBranchMaxLength = "full" | number;

export type GitBranchConfig = { maxLength: GitBranchMaxLength };

export type TemplateVariableConfig = {
    variables?: Record<string, string>;
    extensionColorMode?: ExtensionStatusColorMode;
};

export const OPENCODE_FORMAT_VARIABLES = [
    "model",
    "model_id",
    "model_name",
    "provider",
    "thinking",
    "fast_mode",
    "session_name",
    "context",
    "tokens",
    "cache_hit",
    "sep",
    "join_sep",
    "separator",
    ...HOST_TEMPLATE_VARIABLES,
] as const;

export type PolishedEditorStyleConfig = TemplateVariableConfig & {
    metadataFormat: string;
    completionMenu: CompletionMenuStyle;
};

export type PolishedCopyFriendlyEditorStyleConfig = PolishedEditorStyleConfig;

export type EditorComponentConfig = {
    colors?: ComponentColors<"editor">;
    customValueColors?: CustomValueColors;
    enabled: boolean;
    rail?: string;
    asciiRail?: string;
    style: EditorStyle;
    colorSource: ColorSource;
    borderColorMode: EditorBorderColorMode;
    modelLabel: ModelLabelSource;
    viewportIndicators: boolean;
    styles: {
        opencode: PolishedEditorStyleConfig;
        "opencode-copy-friendly": PolishedCopyFriendlyEditorStyleConfig;
    };
};

export type UserMessagesComponentConfig = {
    colors?: ComponentColors<"userMessages">;
    enabled: boolean;
    rail?: string;
    asciiRail?: string;
    style: UserMessageStyle;
    colorSource: ColorSource;
    styles: {
        framed: Record<string, never>;
        "framed-copy-friendly": Record<string, never>;
        compact: Record<string, never>;
        labeled: Record<string, never>;
    };
};

export type SelectorBordersComponentConfig = {
    colors?: ComponentColors<"selectorBorders">;
    enabled: boolean;
    style: SelectorBorderStyle;
    colorSource: ColorSource;
};

export type StarshipFooterStyleConfig = TemplateVariableConfig & {
    compactFormat: string;
    compactMaxLines: CompactFooterMaxLines;
    separator: SeparatorStyle;
    contextThresholds: ContextThresholds;
    pathDisplay: PathDisplayConfig;
    gitBranch: GitBranchConfig;
};

export type FooterComponentConfig = {
    colors?: ComponentColors<"footer">;
    customValueColors?: CustomValueColors;
    style: FooterStyle;
    colorSource: ColorSource;
    modelLabel: ModelLabelSource;
    styles: { starship: StarshipFooterStyleConfig };
};

export type ComponentsConfig = {
    editor: EditorComponentConfig;
    userMessages: UserMessagesComponentConfig;
    selectorBorders: SelectorBordersComponentConfig;
    footer: FooterComponentConfig;
};

export type PolishedTuiColors = {
    cwd: ColorSpec;
    sessionName: ColorSpec;
    gitBranch: ColorSpec;
    gitStatus: ColorSpec;
    contextNormal: ColorSpec;
    contextWarning: ColorSpec;
    contextError: ColorSpec;
    tokens: ColorSpec;
    cacheHit?: ColorSpec;
    cost: ColorSpec;
    separator: ColorSpec;
    extensionStatus: ColorSpec;
    sessionDuration: ColorSpec;
    gitCommit: ColorSpec;
    gitMetricsAdded: ColorSpec;
    gitMetricsDeleted: ColorSpec;
    username: ColorSpec;
    time: ColorSpec;
    os: ColorSpec;
    editorAccent?: ColorSpec;
    editorShellRail?: ColorSpec;
    editorRail?: ColorSpec;
    editorPrompt?: ColorSpec;
    editorBorder?: ColorSpec;
    editorGitBranch?: ColorSpec;
    editorModel?: ColorSpec;
    editorProvider?: ColorSpec;
    editorThinking?: ColorSpec;
    editorThinkingMinimal?: ColorSpec;
    editorThinkingLow?: ColorSpec;
    editorThinkingMedium?: ColorSpec;
    editorThinkingHigh?: ColorSpec;
    editorThinkingXhigh?: ColorSpec;
    editorThinkingMax?: ColorSpec;
    workingLineLow?: ColorSpec;
    workingLineMid?: ColorSpec;
    workingLineHigh?: ColorSpec;
};

export type ZentuiConfig = {
    projectRefreshIntervalMs: number;
    icons: ResolvedIcons;
    colors: PolishedTuiColors;
    components: ComponentsConfig;
};

export type PolishedTuiConfig = ZentuiConfig;

export const FOOTER_FORMAT_VARIABLES = [
    "cwd",
    "session_name",
    "git_branch",
    "git_status",
    "git_state",
    "model",
    "provider",
    "thinkingLevel",
    "fast_mode",
    "session_duration",
    "username",
    "os",
    "time",
    "context",
    "tokens",
    "cache_read",
    "cache_write",
    "cost",
    "subscription",
    "auto_compaction",
    "git_commit",
    "git_tag",
    "git_metrics",
    "git_added",
    "git_deleted",
    "sep",
    "join_sep",
    ...HOST_TEMPLATE_VARIABLES,
] as const;

export const FOOTER_FORMAT_ALIASES: Record<string, string> = {
    directory: "cwd",
    branch: "git_branch",
    status: "git_status",
    state: "git_state",
    commit: "git_commit",
    tag: "git_tag",
    duration: "session_duration",
    separator: "sep",
};

const starshipStyle: StarshipFooterStyleConfig = {
    compactFormat: DEFAULT_COMPACT_FOOTER_FORMAT,
    compactMaxLines: 2,
    separator: "dot",
    contextThresholds: { warning: 70, error: 90 },
    pathDisplay: { mode: "basename", depth: 0 },
    gitBranch: { maxLength: "full" },
};

const components: ComponentsConfig = {
    editor: {
        enabled: true,
        style: "opencode-copy-friendly",
        colorSource: "theme",
        borderColorMode: "adaptive",
        modelLabel: "id",
        viewportIndicators: true,
        styles: {
            opencode: {
                metadataFormat: "$model  $provider(  $thinking)",
                completionMenu: "palette",
            },
            "opencode-copy-friendly": {
                metadataFormat: "$model  $provider(  $thinking)",
                completionMenu: "palette",
            },
        },
    },
    userMessages: {
        enabled: true,
        style: "framed-copy-friendly",
        colorSource: "terminal",
        styles: { framed: {}, "framed-copy-friendly": {}, compact: {}, labeled: {} },
    },
    selectorBorders: { enabled: true, style: "zentui", colorSource: "terminal" },
    footer: {
        style: "starship",
        colorSource: "theme",
        modelLabel: "id",
        styles: { starship: starshipStyle },
    },
};

export const config: PolishedTuiConfig = {
    projectRefreshIntervalMs: 30_000,
    icons: resolveConfiguredIcons(),
    colors: {
        cwd: "bold cyan",
        sessionName: "bold green",
        gitBranch: "bold purple",
        gitStatus: "bold red",
        contextNormal: "text",
        contextWarning: "bold yellow",
        contextError: "bold red",
        tokens: "text",
        cost: "bold green",
        separator: "bright-black",
        extensionStatus: "bright-black",
        sessionDuration: "yellow",
        gitCommit: "bold green",
        gitMetricsAdded: "bold green",
        gitMetricsDeleted: "bold red",
        username: "bold yellow",
        time: "bold yellow",
        os: "bold white",
    },
    components,
};

type ConfigRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is ConfigRecord {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
