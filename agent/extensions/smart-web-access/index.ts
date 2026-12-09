/**
 * smart-web-access — unified local web access extension for Pi.
 * Registers `web_search` and `web_fetch`.
 *
 * Heavy dependencies (wreq-js, linkedom, defuddle) are lazily loaded inside
 * execute() handlers so startup cost remains near zero.
 */

import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";

import { createCachedMarkdownResult } from "../shared/markdown.ts";

import {
    DEFAULT_FORMAT,
    type WebFetchOutput,
    type WebSearchDetails,
    type WebSearchOutput,
    isError,
    isFileFetchResult,
    resolveFetchToolDefaults,
    searchParametersSchema,
    webFetchOutputSchema,
    webFetchParameters,
    webSearchOutputSchema,
} from "./types.ts";
import type { WebFetchRenderDetails } from "./tui.ts";

type TuiModule = typeof import("./tui.ts");

let tuiModule: TuiModule | undefined;
let tuiLoading: Promise<void> | undefined;

/** pi draws tool results synchronously, so the first frame after a call can run before this has
 * finished loading; callers fall back to plain text for that one frame. A failed load clears the
 * pending promise so the next frame retries instead of pinning the fallback for the session. */
function loadTui(): TuiModule | undefined {
    if (tuiModule) return tuiModule;
    tuiLoading ??= import("./tui.ts")
        .then((loaded) => {
            tuiModule = loaded;
        })
        .catch(() => {
            tuiLoading = undefined;
        });
    return undefined;
}

/** A fresh instance per call: `Text` caches its rendered lines and width on the instance, so one
 * shared component must not be returned across renderers or turns. */
function tuiFallback(): Text {
    return new Text("web access", 0, 0);
}

// =============================================================================
// Extension Entry Point
// =============================================================================

export default function smartWebAccessExtension(pi: ExtensionAPI): void {
    pi.registerTool<typeof searchParametersSchema, WebSearchDetails>({
        name: "web_search",
        label: "web_search",
        annotations: {
            readOnlyHint: true,
            openWorldHint: true,
            idempotentHint: true,
        },
        description:
            "Search the web and return per-query results as markdown — title, URL and snippet — followed by a summary of every result link.",
        promptSnippet: "Search the web for current or external information",
        promptGuidelines: [
            "web_search: when current or external information would change the answer, then open the few most relevant links with web_fetch (in parallel through codemode).",
        ],
        parameters: searchParametersSchema,
        outputSchema: webSearchOutputSchema,

        renderCall(args, theme) {
            const tui = loadTui();
            return tui ? tui.createWebSearchCallComponent(args, theme) : tuiFallback();
        },

        async execute(_toolCallId, params, signal, onUpdate) {
            const [{ executeWebSearch }, { readSmartFetchSettings }] = await Promise.all([
                import("./search.js"),
                import("./settings.js"),
            ]);
            const settings = readSmartFetchSettings(pi.getSettings());
            const result = await executeWebSearch(
                params.searches,
                resolveFetchToolDefaults(settings),
                settings.resultsPerQuery,
                (progressByQuery) => {
                    onUpdate?.({ content: [], details: { progressByQuery } });
                },
                signal,
            );
            const results: WebSearchOutput["results"] = result.details.progressByQuery.map(
                (progress) => {
                    const outcome = progress.result;
                    return outcome?.ok
                        ? {
                              query: progress.query,
                              ok: true,
                              links: outcome.links.map((link) => ({
                                  title: link.title,
                                  url: link.url,
                              })),
                          }
                        : {
                              query: progress.query,
                              ok: false,
                              error: outcome?.error ?? "no response",
                              links: [],
                          };
                },
            );
            const structuredContent: WebSearchOutput = { queries: params.searches, results };
            return {
                content: [{ type: "text", text: result.text }],
                structuredContent: structuredContent as JsonValue,
                details: result.details,
            };
        },

        renderResult(result, opts, theme, context) {
            const answer = result.content
                .map((block) => ("text" in block ? block.text : ""))
                .join("");
            const container = new Container();
            const tui = loadTui();
            container.addChild(
                tui
                    ? tui.createSearchProgressCard(result.details.progressByQuery, theme)
                    : tuiFallback(),
            );
            container.addChild(new Spacer(1));
            container.addChild(
                opts.expanded && answer
                    ? createCachedMarkdownResult(context.state, "__webSearchAnswer", answer)
                    : new Text(
                          theme.fg("muted", "... (") +
                              context.keyHint("app.tools.expand", "to show results") +
                              theme.fg("muted", ")"),
                          0,
                          0,
                      ),
            );

            return container;
        },
    });

    pi.registerTool<typeof webFetchParameters, WebFetchRenderDetails>({
        name: "web_fetch",
        label: "web_fetch",
        annotations: {
            readOnlyHint: true,
            openWorldHint: true,
            idempotentHint: true,
        },
        description:
            "Fetch a URL and return it as readable markdown (html, text, json or raw on request). Extractors add title, author and date when the page publishes them. Does not execute JavaScript.",
        promptSnippet: "Fetch a URL and extract readable content (does not run JavaScript)",
        promptGuidelines: [
            "web_fetch: raise maxChars and continue from nextOffset instead of re-fetching a page that was truncated.",
        ],
        parameters: webFetchParameters,
        outputSchema: webFetchOutputSchema,

        renderCall(args, theme) {
            const tui = loadTui();
            return tui ? tui.createWebFetchCallComponent(args, theme) : tuiFallback();
        },

        async execute(_toolCallId, params, signal) {
            const [{ readSmartFetchSettings }, fetch] = await Promise.all([
                import("./settings.js"),
                import("./fetch.js"),
            ]);
            const settings = readSmartFetchSettings(pi.getSettings());
            const runtimeDefaults = resolveFetchToolDefaults(settings);
            const verbose = params.verbose ?? settings.verboseByDefault;

            try {
                const result = await fetch.executeFetchToolCall(params, runtimeDefaults, signal);

                if (isError(result)) {
                    const userSummary = fetch.buildUserFacingFetchErrorSummary(result);
                    const fullError = fetch.buildFetchErrorResponseText(result);
                    const structuredContent: WebFetchOutput = {
                        url: params.url,
                        finalUrl: result.finalUrl || params.url,
                        title: "Error",
                        content: fullError,
                        wordCount: 0,
                        statusCode: result.statusCode,
                        isError: true,
                    };
                    return {
                        content: [{ type: "text", text: fullError }],
                        structuredContent: structuredContent as JsonValue,
                        isError: true,
                        details: { error: true, userErrorSummary: userSummary },
                    };
                }

                const responseText = fetch.buildFetchResponseText(result, { verbose });
                const isFile = isFileFetchResult(result);
                const structuredContent: WebFetchOutput = {
                    url: result.url,
                    finalUrl: result.finalUrl,
                    title: result.title,
                    content: result.content,
                    wordCount: result.wordCount,
                    site: result.site || undefined,
                    warning: result.warning,
                    author: result.author || undefined,
                    published: result.published || undefined,
                    filePath: isFile ? result.filePath : undefined,
                    fileSize: isFile ? result.fileSize : undefined,
                    nextOffset: isFile ? undefined : result.nextOffset,
                    isError: false,
                };
                return {
                    content: [{ type: "text", text: responseText }],
                    structuredContent: structuredContent as JsonValue,
                    details: { fetchResult: result, format: params.format ?? DEFAULT_FORMAT },
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const structuredContent: WebFetchOutput = {
                    url: params.url,
                    finalUrl: params.url,
                    title: "Error",
                    content: message,
                    wordCount: 0,
                    isError: true,
                };
                return {
                    content: [{ type: "text", text: `Error: ${message}` }],
                    structuredContent: structuredContent as JsonValue,
                    isError: true,
                    details: { error: true, userErrorSummary: message },
                };
            }
        },

        renderResult(result, { expanded }, theme, context) {
            const tui = loadTui();
            return tui
                ? tui.createWebFetchResultComponent(result.details, expanded, theme, context)
                : tuiFallback();
        },
    });
}
