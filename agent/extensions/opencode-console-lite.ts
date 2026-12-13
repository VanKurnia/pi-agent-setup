/**
 * opencode-console-lite: serve the OpenCode Console workspace's models as plain Pi providers.
 *
 * A thin stand-in for the `pi-extension.js` that `npx @opencode/console setup pi` loads: one 778 KB
 * bundle that costs ~576 ms of every boot. This reads what the installed `opencode-console` binary
 * already keeps on disk — the workspace model catalog, its sign-in and its provider headers — and
 * registers the providers with `pi.registerProvider`, so boot costs a few file reads (~10 ms).
 *
 * Not a replacement for the real extension: no tool-call, `!command` or skill policy checks, no
 * provider denials, no workspace MCP servers, skills or instructions, no event watches, no usage
 * reporting. It only serves models. Turn it off when the real extension is in Pi's settings.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Api } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const home = homedir();
const CATALOG = join(home, ".cache/opencode-console/pi-models.json");
const CONFIG = join(home, ".cache/opencode-console/config.json");
const CREDENTIAL = join(home, ".local/share/opencode-console/credential.json");
const BINARY = ["opencode-console.exe", "opencode-console"]
    .map((name) => join(home, ".local/share/opencode-console/cli", name))
    .find(existsSync);
const STALE_MS = 60 * 60 * 1000;

/** The protocols the Console gateway serves a chat model in, by models.dev's name. */
const PROTOCOLS = {
    messages: "anthropic-messages",
    responses: "openai-responses",
    "chat-completions": "openai-completions",
    "generate-content": "google-generative-ai",
} as const satisfies Record<string, Api>;

type Node = Record<string, unknown>;

const record = (value: unknown): Node =>
    typeof value === "object" && value !== null ? (value as Node) : {};
const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;
const load = (path: string): unknown => {
    if (!existsSync(path)) return undefined;
    try {
        return JSON.parse(readFileSync(path, "utf-8"));
    } catch {
        return undefined;
    }
};

/** One catalog entry as a Pi model: the first protocol the gateway serves it in, and where. */
function toModel(id: string, entry: Node): ProviderModelConfig | undefined {
    const apis = record(entry.api);
    const protocol = Object.keys(PROTOCOLS).find((key) => key in apis) as
        | keyof typeof PROTOCOLS
        | undefined;
    const baseUrl = protocol && text(record(apis[protocol]).base_url);
    if (!protocol || !baseUrl) return undefined;
    const api = PROTOCOLS[protocol];
    const cost = record(record(entry.cost).text);
    const cache = record(record(cost.input).cache);
    const limit = record(entry.limit);
    const inputs = record(entry.modalities).input;
    return {
        id,
        name: text(entry.name) ?? id,
        api,
        // Pi's Anthropic client adds `/v1/messages` itself.
        baseUrl: api === "anthropic-messages" ? baseUrl.replace(/\/v1\/?$/, "") : baseUrl,
        reasoning: record(record(entry.capabilities).reasoning).supported === true,
        input:
            Array.isArray(inputs) && inputs.some((kind) => String(kind).startsWith("image"))
                ? ["text", "image"]
                : ["text"],
        cost: {
            input: num(record(cost.input).price) ?? 0,
            output: num(record(cost.output).price) ?? 0,
            cacheRead: num(cache.read) ?? 0,
            cacheWrite: num(cache.write) ?? 0,
        },
        contextWindow: num(limit.context) ?? 128_000,
        maxTokens: num(limit.output) ?? 16_384,
    };
}

/** Provider ID to its enabled models, from the catalog the installed binary keeps fresh. */
function providers(catalog: unknown, workspace: Node): Map<string, ProviderModelConfig[]> {
    const grouped = new Map<string, ProviderModelConfig[]>();
    for (const [provider, entry] of Object.entries(record(catalog))) {
        const disabled = record(record(record(workspace)[provider]).models);
        const models = Object.entries(record(record(entry).models)).flatMap(([id, model]) => {
            const mapped =
                record(disabled[id]).disabled === true ? undefined : toModel(id, record(model));
            return mapped ? [mapped] : [];
        });
        if (models.length > 0) grouped.set(provider, models);
    }
    return grouped;
}

/** The stored sign-in's access token. The binary refreshes it; `refresh` below keeps it current. */
function apiKey(): string {
    return text(record(load(CREDENTIAL)).access) ?? "";
}

/** Refreshes the workspace config and the sign-in with the installed binary, off the boot path, at most hourly. */
function refresh(pi: ExtensionAPI): void {
    if (!BINARY || !existsSync(CONFIG) || Date.now() - statSync(CONFIG).mtimeMs < STALE_MS) return;
    pi.on("session_start", () => {
        if (Date.now() - statSync(CONFIG).mtimeMs < STALE_MS) return;
        spawn(BINARY, ["sync"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    });
}

export default async function opencodeConsoleLite(pi: ExtensionAPI): Promise<void> {
    const catalog = load(CATALOG);
    if (catalog === undefined) return;
    // The file wraps the models document beside the keys that name the workspace it came from.
    const document = record(record(catalog).document ?? catalog);
    const workspace = record(record(record(load(CONFIG)).config).providers);
    const served = providers(document, workspace);
    for (const [id, models] of served) {
        const config = record(record(workspace)[id]);
        const org = text(record(config.headers)["x-opencode-org-id"]);
        pi.registerProvider(id, {
            name: text(config.name) ?? id,
            apiKey: apiKey(),
            authHeader: true,
            headers: org ? { "x-opencode-org-id": org } : {},
            models,
            refreshModels: async () =>
                providers(record(record(load(CATALOG)).document), workspace).get(id) ?? [],
        });
    }
    // The workspace's own OpenCode providers are the workspace's alone: Pi's catalog of them points at public Zen,
    // so one the workspace doesn't serve is emptied, as the real extension does.
    for (const id of ["opencode", "opencode-go"])
        if (!served.has(id) && record(workspace)[id]) pi.registerProvider(id, { models: [] });
    refresh(pi);
}
