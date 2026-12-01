/**
 * ninerouter — 9router's two web tools: POST {baseUrl}/v1/search and
 * POST {baseUrl}/v1/web/fetch. Routes are discovered lazily from
 * GET {baseUrl}/v1/models/web and cached per router identity; an explicit
 * `route` or a configured default wins even when discovery is unavailable.
 *
 * Config: `<agentDir>/ext-config/9router-config.json` (`baseUrl`, `apiKey`,
 * `webSearchRoute`, `webFetchRoute`), each overridable through
 * NINE_ROUTER_BASE_URL, NINE_ROUTER_API_KEY, NINE_ROUTER_WEB_SEARCH_ROUTE and
 * NINE_ROUTER_WEB_FETCH_ROUTE.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { extConfigPath } from "./shared/ext-config.ts";
import { safeReadText } from "./shared/safe-read.ts";
import { truncateChars } from "./shared/text-format.ts";

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface NinerouterConfig {
    baseUrl: string;
    apiKey: string | undefined;
    webSearchRoute: string | undefined;
    webFetchRoute: string | undefined;
}

const DEFAULT_BASE_URL = "http://localhost:20128";
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SEARCH_RESULTS = 5;
const MAX_SEARCH_RESULTS = 20;
const DEFAULT_FETCH_CHARACTERS = 12000;
const MAX_FETCH_CHARACTERS = 50000;

function cleanString(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
}

type ConfigFile = Partial<Record<string, unknown>>;

/** Hand-edited user file: a missing or malformed one falls through to env/defaults. */
function readConfigFile(): ConfigFile {
    const text = safeReadText(extConfigPath("9router-config.json"));
    if (!text) return {};
    try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === "object" && parsed !== null ? (parsed as ConfigFile) : {};
    } catch {
        return {};
    }
}

function loadConfig(): NinerouterConfig {
    const file = readConfigFile();

    const env = process.env;
    return {
        baseUrl: (
            cleanString(env.NINE_ROUTER_BASE_URL) ??
            cleanString(file.baseUrl) ??
            DEFAULT_BASE_URL
        ).replace(/\/$/, ""),
        apiKey: cleanString(env.NINE_ROUTER_API_KEY) ?? cleanString(file.apiKey),
        webSearchRoute:
            cleanString(env.NINE_ROUTER_WEB_SEARCH_ROUTE) ?? cleanString(file.webSearchRoute),
        webFetchRoute:
            cleanString(env.NINE_ROUTER_WEB_FETCH_ROUTE) ?? cleanString(file.webFetchRoute),
    };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function authHeaders(config: NinerouterConfig): Record<string, string> {
    const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
    };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    return headers;
}

async function fetchJson(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
): Promise<unknown> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(url, {
        ...init,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let payload: unknown;
    try {
        payload = JSON.parse(text);
    } catch {
        payload = { text };
    }
    if (!response.ok) {
        throw new Error(
            `9router ${url} → ${response.status}: ${JSON.stringify(payload).slice(0, 500)}`,
        );
    }
    return payload;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Web routes (lazy, in-memory)
// ---------------------------------------------------------------------------

type WebKind = "webSearch" | "webFetch";

interface WebRoute {
    id: string;
    kind?: string;
    owned_by?: string;
}

let cachedRoutes: WebRoute[] = [];
let cachedFor = "";

export async function getRoutes(
    config: NinerouterConfig,
    signal?: AbortSignal,
): Promise<WebRoute[]> {
    const identity = `${config.baseUrl}::${config.apiKey ?? ""}`;
    const reusable = cachedFor === identity;
    if (reusable && cachedRoutes.length > 0) return cachedRoutes;
    try {
        const payload = (await fetchJson(
            `${config.baseUrl}/v1/models/web`,
            { method: "GET", headers: authHeaders(config) },
            signal,
        )) as { data?: WebRoute[] };
        const routes = Array.isArray(payload.data)
            ? payload.data.filter((r) => r?.kind === "webSearch" || r?.kind === "webFetch")
            : [];
        if (routes.length === 0) return [];
        cachedRoutes = routes;
        cachedFor = identity;
        return routes;
    } catch (err) {
        console.warn(
            `[ninerouter] Route discovery failed: ${errorText(err)}; ` +
                `${reusable ? "using cached routes." : "no cached routes for this router."}`,
        );
        return [];
    }
}

/** Test helper: forget which router the cached routes belong to. */
export function __resetRouteCacheForTests(): void {
    cachedRoutes = [];
    cachedFor = "";
}

/** 9router addresses a combo by its full id, every other route by the plain model id. */
function toApiModel(id: string, kind: WebKind, discovered: WebRoute | undefined): string {
    if (discovered?.owned_by === "combo") return id;
    const suffix = kind === "webSearch" ? "/search" : "/fetch";
    return id.endsWith(suffix) ? id.slice(0, -suffix.length) : id;
}

function resolveRoute(
    paramRoute: string | undefined,
    defaultRoute: string | undefined,
    routes: WebRoute[],
    kind: WebKind,
): { route: string; apiModel: string } | undefined {
    const explicit = paramRoute?.trim();
    if (explicit) {
        const known = routes.find((r) => r.id === explicit && r.kind === kind);
        return { route: explicit, apiModel: toApiModel(explicit, kind, known) };
    }
    const preferred = defaultRoute?.trim();
    if (preferred) {
        const known = routes.find((r) => r.id === preferred && r.kind === kind);
        if (known) return { route: known.id, apiModel: toApiModel(known.id, kind, known) };
        // An unknown default still gets a try when nothing was discovered, so
        // the tools work against a 9router whose discovery is unavailable.
        const first = routes.find((r) => r.kind === kind);
        if (first) return { route: first.id, apiModel: toApiModel(first.id, kind, first) };
        return { route: preferred, apiModel: toApiModel(preferred, kind, undefined) };
    }
    const first = routes.find((r) => r.kind === kind);
    return first ? { route: first.id, apiModel: toApiModel(first.id, kind, first) } : undefined;
}

// ---------------------------------------------------------------------------
// Response formatting
// ---------------------------------------------------------------------------

function toSearchOutput(query: string, route: string, payload: unknown) {
    const response = payload as {
        results?: Record<string, unknown>[];
        answer?: unknown;
        provider?: unknown;
        errors?: unknown[];
    };
    const results = Array.isArray(response.results) ? response.results : [];
    const lines = [
        `9router web search: ${query}`,
        `Route: ${route}${response.provider ? ` (provider: ${String(response.provider)})` : ""}`,
    ];
    if (typeof response.answer === "string" && response.answer.trim()) {
        lines.push("", `Answer: ${response.answer.trim()}`);
    }
    if (results.length === 0) {
        lines.push("", "No results returned.");
    } else {
        lines.push("", "Results:");
        results.forEach((result, index) => {
            const title = typeof result.title === "string" ? result.title : "Untitled";
            const url = typeof result.url === "string" ? result.url : "";
            const snippet = typeof result.snippet === "string" ? result.snippet : "";
            lines.push(`${index + 1}. ${title}`);
            if (url) lines.push(`   ${url}`);
            if (snippet) lines.push(`   ${snippet}`);
        });
    }
    if (Array.isArray(response.errors) && response.errors.length > 0) {
        const errStr = JSON.stringify(response.errors);
        lines.push("", `Errors: ${errStr.length > 500 ? errStr.slice(0, 500) + "…" : errStr}`);
    }
    const provider = typeof response.provider === "string" ? response.provider : undefined;
    const answer =
        typeof response.answer === "string" && response.answer.trim()
            ? response.answer.trim()
            : undefined;
    const errors =
        Array.isArray(response.errors) && response.errors.length > 0
            ? response.errors.map((error) =>
                  typeof error === "string" ? error : JSON.stringify(error),
              )
            : undefined;
    return {
        ok: true,
        text: lines.join("\n"),
        route,
        // Absent optionals are omitted, not set to undefined: `structuredContent` is a
        // JsonValue and `undefined` is not a member of that union.
        ...(provider === undefined ? {} : { provider }),
        ...(answer === undefined ? {} : { answer }),
        ...(errors === undefined ? {} : { errors }),
        results: results.map((result) => ({
            title: typeof result.title === "string" ? result.title : "Untitled",
            url: typeof result.url === "string" ? result.url : "",
            snippet: typeof result.snippet === "string" ? result.snippet : "",
        })),
    };
}

function toFetchOutput(route: string, payload: unknown, maxCharacters: number) {
    const response = payload as {
        url?: unknown;
        title?: unknown;
        provider?: unknown;
        content?: { text?: unknown; format?: unknown };
    };
    const raw = typeof response.content?.text === "string" ? response.content.text : "";
    const head = truncateChars(raw, maxCharacters);
    const rendered =
        head === raw ? raw : `${head}\n\n[truncated ${raw.length - head.length} chars]`;
    const lines = [
        `9router web fetch: ${typeof response.url === "string" ? response.url : ""}`,
        `Route: ${route}${response.provider ? ` (provider: ${String(response.provider)})` : ""}`,
    ];
    if (typeof response.title === "string" && response.title.trim()) {
        lines.push(`Title: ${response.title.trim()}`);
    }
    if (response.content?.format) lines.push(`Format: ${String(response.content.format)}`);
    lines.push("", rendered || "No content returned.");
    const url = typeof response.url === "string" ? response.url : undefined;
    const title = typeof response.title === "string" ? response.title : undefined;
    const format =
        typeof response.content?.format === "string" ? response.content.format : undefined;
    return {
        ok: true,
        text: lines.join("\n"),
        route,
        ...(url === undefined ? {} : { url }),
        ...(title === undefined ? {} : { title }),
        ...(format === undefined ? {} : { format }),
        body: raw,
        truncatedChars: raw.length - head.length,
    };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

interface SearchParams {
    query: string;
    route?: string;
    max_results?: number;
    search_type?: string;
    country?: string;
    language?: string;
    time_range?: string;
    offset?: number;
    domain_filter?: string[];
    content_options?: Record<string, unknown>;
    provider_options?: Record<string, unknown>;
}

interface FetchParams {
    url: string;
    route?: string;
    format?: string;
    max_characters?: number;
}

const NO_ROUTE_HINT =
    "No 9router web route is configured or discovered. Add a web provider/combo in 9router, then set webSearchRoute/webFetchRoute in <agentDir>/ext-config/9router-config.json (or pass route explicitly).";

const searchOutput = Type.Object({
    ok: Type.Boolean({ description: "False when no route was resolved or the request failed" }),
    text: Type.String({ description: "The model-facing text, unchanged" }),
    route: Type.Optional(Type.String({ description: "Route that answered" })),
    provider: Type.Optional(Type.String()),
    answer: Type.Optional(Type.String({ description: "Provider answer, when it returned one" })),
    results: Type.Array(
        Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() }),
        { description: "Results for this query; empty when ok is false" },
    ),
    errors: Type.Optional(Type.Array(Type.String())),
});

const fetchOutput = Type.Object({
    ok: Type.Boolean(),
    text: Type.String({ description: "The model-facing text, unchanged" }),
    route: Type.Optional(Type.String()),
    url: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    format: Type.Optional(Type.String()),
    body: Type.Optional(Type.String({ description: "Extracted content, before truncation" })),
    truncatedChars: Type.Optional(Type.Number()),
});

function noRouteResult(structured: (text: string) => JsonValue) {
    return {
        content: [{ type: "text" as const, text: NO_ROUTE_HINT }],
        isError: true,
        structuredContent: structured(NO_ROUTE_HINT),
        details: { ok: false },
    };
}

function failureResult(
    label: string,
    error: unknown,
    route: string,
    request: Record<string, unknown>,
    structured: (text: string) => JsonValue,
) {
    const text = `9router ${label} failed: ${errorText(error)}`;
    return {
        content: [{ type: "text" as const, text }],
        isError: true,
        structuredContent: structured(text),
        details: { ok: false, route, request },
    };
}

export default function ninerouter(pi: ExtensionAPI) {
    pi.registerTool({
        name: "ninerouter_web_search",
        label: "9router Web Search",
        annotations: {
            readOnlyHint: true,
            openWorldHint: true,
            idempotentHint: true,
        },
        description: "Search the web through your 9router instance.",
        promptSnippet: "Fallback web search via 9router when web_search fails",
        promptGuidelines: [
            "ninerouter_web_search: fallback only — retry the same query once after web_search errors, times out, or comes back empty.",
        ],
        parameters: Type.Object({
            query: Type.String({ description: "Search query." }),
            route: Type.Optional(
                Type.String({
                    description:
                        "Optional 9router web search route, provider alias, or combo name.",
                }),
            ),
            max_results: Type.Optional(
                Type.Number({
                    description: `Maximum results to return, capped at ${MAX_SEARCH_RESULTS}. Defaults to ${DEFAULT_SEARCH_RESULTS}.`,
                    minimum: 1,
                    maximum: MAX_SEARCH_RESULTS,
                }),
            ),
            search_type: Type.Optional(
                Type.String({
                    description:
                        "9router search_type, forwarded as-is. Examples depend on provider (web, news, images).",
                }),
            ),
            country: Type.Optional(
                Type.String({ description: "Optional country/region hint forwarded to 9router." }),
            ),
            language: Type.Optional(
                Type.String({
                    description: "Optional language hint forwarded to 9router, e.g. en.",
                }),
            ),
            time_range: Type.Optional(
                Type.String({
                    description:
                        "Optional recency filter forwarded to 9router, e.g. day, week, month, year.",
                }),
            ),
            offset: Type.Optional(
                Type.Number({
                    description: "Optional result offset for providers that support pagination.",
                    minimum: 0,
                }),
            ),
            domain_filter: Type.Optional(
                Type.Array(Type.String(), {
                    description:
                        "Optional domain filters. Some providers support negative entries like -example.com.",
                }),
            ),
            content_options: Type.Optional(
                Type.Object(
                    {},
                    {
                        description: "Forwarded to the 9router request as-is.",
                        additionalProperties: true,
                    },
                ),
            ),
            provider_options: Type.Optional(
                Type.Object(
                    {},
                    {
                        description: "Forwarded to the 9router request as-is.",
                        additionalProperties: true,
                    },
                ),
            ),
        }),
        outputSchema: searchOutput,
        async execute(_toolCallId, params: SearchParams, signal, onUpdate) {
            const config = loadConfig();
            const routes = await getRoutes(config, signal);
            const resolved = resolveRoute(params.route, config.webSearchRoute, routes, "webSearch");
            if (!resolved) return noRouteResult((text) => ({ ok: false, text, results: [] }));
            onUpdate?.({
                content: [
                    { type: "text", text: `Searching via 9router route ${resolved.route}...` },
                ],
                details: { partial: true, route: resolved.route },
            });
            const body: Record<string, unknown> = {
                model: resolved.apiModel,
                query: params.query,
                max_results: params.max_results ?? DEFAULT_SEARCH_RESULTS,
            };
            for (const key of [
                "search_type",
                "country",
                "language",
                "time_range",
                "offset",
                "domain_filter",
                "content_options",
                "provider_options",
            ] as const) {
                if (params[key] !== undefined) body[key] = params[key];
            }
            try {
                const payload = await fetchJson(
                    `${config.baseUrl}/v1/search`,
                    {
                        method: "POST",
                        headers: authHeaders(config),
                        body: JSON.stringify(body),
                    },
                    signal,
                );
                const output = toSearchOutput(params.query, resolved.route, payload);
                return {
                    content: [{ type: "text", text: output.text }],
                    structuredContent: output,
                    details: { ok: true, route: resolved.route, request: body, response: payload },
                };
            } catch (err) {
                return failureResult("web search", err, resolved.route, body, (text) => ({
                    ok: false,
                    text,
                    results: [],
                }));
            }
        },
    });

    pi.registerTool({
        name: "ninerouter_web_fetch",
        label: "9router Web Fetch",
        annotations: {
            readOnlyHint: true,
            openWorldHint: true,
            idempotentHint: true,
        },
        description: "Fetch and extract a URL through your 9router instance.",
        promptSnippet: "Fallback URL fetch via 9router when web_fetch fails",
        promptGuidelines: [
            "ninerouter_web_fetch: fallback only — retry a URL once after web_fetch errors, is blocked, times out, or extracts empty.",
        ],
        parameters: Type.Object({
            url: Type.String({ description: "URL to fetch and extract." }),
            route: Type.Optional(
                Type.String({
                    description: "Optional 9router web fetch route, provider alias, or combo name.",
                }),
            ),
            format: Type.Optional(
                Type.String({
                    description:
                        "Output format requested from 9router. Common values: markdown, text, html.",
                }),
            ),
            max_characters: Type.Optional(
                Type.Number({
                    description: `Maximum characters to return, capped at ${MAX_FETCH_CHARACTERS}. Defaults to ${DEFAULT_FETCH_CHARACTERS}.`,
                    minimum: 1,
                    maximum: MAX_FETCH_CHARACTERS,
                }),
            ),
        }),
        outputSchema: fetchOutput,
        async execute(_toolCallId, params: FetchParams, signal, onUpdate) {
            const config = loadConfig();
            const routes = await getRoutes(config, signal);
            const resolved = resolveRoute(params.route, config.webFetchRoute, routes, "webFetch");
            if (!resolved) return noRouteResult((text) => ({ ok: false, text }));
            onUpdate?.({
                content: [
                    { type: "text", text: `Fetching URL via 9router route ${resolved.route}...` },
                ],
                details: { partial: true, route: resolved.route },
            });
            const maxCharacters = params.max_characters ?? DEFAULT_FETCH_CHARACTERS;
            const body: Record<string, unknown> = {
                model: resolved.apiModel,
                url: params.url,
                format: params.format ?? "markdown",
                max_characters: maxCharacters,
            };
            try {
                const payload = await fetchJson(
                    `${config.baseUrl}/v1/web/fetch`,
                    {
                        method: "POST",
                        headers: authHeaders(config),
                        body: JSON.stringify(body),
                    },
                    signal,
                );
                const output = toFetchOutput(resolved.route, payload, maxCharacters);
                return {
                    content: [{ type: "text", text: output.text }],
                    structuredContent: output,
                    details: { ok: true, route: resolved.route, request: body, response: payload },
                };
            } catch (err) {
                return failureResult("web fetch", err, resolved.route, body, (text) => ({
                    ok: false,
                    text,
                }));
            }
        },
    });
}
