// Test: ninerouter's two tools hand codemode scripts a structured result (ok,
// route, payload fields) instead of parking the machine data in `details`.
// Run from repo root: node .script/test/ninerouter/tool-contract.test.mjs
//
// Hermetic: globalThis.fetch is stubbed with a scripted queue and the config is
// supplied through NINE_ROUTER_* env vars, so no router is needed.
import assert from "node:assert/strict";
import { createTestJiti, importProd, runCases } from "../subagent/helpers.mjs";

const ENV_KEYS = [
    "NINE_ROUTER_BASE_URL",
    "NINE_ROUTER_API_KEY",
    "NINE_ROUTER_WEB_SEARCH_ROUTE",
    "NINE_ROUTER_WEB_FETCH_ROUTE",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

process.env.NINE_ROUTER_BASE_URL = "http://router.test";
process.env.NINE_ROUTER_API_KEY = "key-test";
process.env.NINE_ROUTER_WEB_SEARCH_ROUTE = "search-a";
process.env.NINE_ROUTER_WEB_FETCH_ROUTE = "fetch-a";

const jiti = await createTestJiti();
const ninerouterMod = await importProd(jiti, "agent/extensions/ninerouter.js");
const { __resetRouteCacheForTests } = ninerouterMod;
assert.equal(typeof __resetRouteCacheForTests, "function", "no test reset");

const stub = {};
const factory = ninerouterMod.default ?? ninerouterMod;
factory({
    registerTool: (tool) => {
        stub[tool.name] = tool;
    },
});
for (const name of ["ninerouter_web_search", "ninerouter_web_fetch"]) {
    assert.equal(typeof stub[name]?.execute, "function", `${name} was not registered`);
}

/** A response `fetchJson` accepts: `ok`, `status` and a `text()` carrying JSON. */
const respond = (body) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
});

let queue = [];
let calls = 0;
const realFetch = globalThis.fetch;
const realWarn = console.warn;

globalThis.fetch = async () => {
    calls++;
    const next = queue.shift();
    if (next === undefined) throw new Error("fetch called with an empty queue");
    if (next instanceof Error) throw next;
    return next;
};

/** Each case starts from a cold cache and a scripted queue. */
const script = (...steps) => {
    __resetRouteCacheForTests();
    queue = steps;
    calls = 0;
};

console.warn = () => {};

const SEARCH_ROUTES = [{ id: "search-a", kind: "webSearch" }];
const FETCH_ROUTES = [{ id: "fetch-a", kind: "webFetch" }];

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("search success hands the route, provider and results to the script", async () => {
    script(
        respond({ data: SEARCH_ROUTES }),
        respond({
            results: [{ title: "T", url: "https://e.test/a", snippet: "S" }],
            provider: "p1",
        }),
    );
    const result = await stub.ninerouter_web_search.execute("call-1", { query: "q" });
    assert.equal(result.isError, undefined, "a successful call must not set isError");
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.route, "search-a");
    assert.equal(result.structuredContent.provider, "p1");
    assert.deepEqual(result.structuredContent.results, [
        { title: "T", url: "https://e.test/a", snippet: "S" },
    ]);
    assert.ok(result.structuredContent.text.includes("1. T"), result.structuredContent.text);
    assert.equal(result.content[0].text, result.structuredContent.text);
});

test("search failure returns a structured payload instead of only a sentence", async () => {
    // Only the routes response is scripted: the search request throws.
    script(respond({ data: SEARCH_ROUTES }));
    const result = await stub.ninerouter_web_search.execute("call-2", { query: "q" });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.ok, false);
    assert.deepEqual(result.structuredContent.results, []);
    assert.ok(
        result.structuredContent.text.startsWith("9router web search failed:"),
        result.structuredContent.text,
    );
    assert.equal(result.details.ok, false, "details must keep its shape");
});

test("fetch success exposes the untruncated body alongside the text", async () => {
    script(
        respond({ data: FETCH_ROUTES }),
        respond({
            url: "https://e.test/a",
            title: "T",
            content: { text: "hello", format: "markdown" },
        }),
    );
    const result = await stub.ninerouter_web_fetch.execute("call-3", { url: "https://e.test/a" });
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.body, "hello");
    assert.equal(result.structuredContent.truncatedChars, 0);
    assert.equal(result.structuredContent.format, "markdown");
    assert.ok(result.structuredContent.text.includes("hello"), result.structuredContent.text);
});

test("fetch truncation keeps the full body while the text stays truncated", async () => {
    const body = "abcdefghij";
    script(
        respond({ data: FETCH_ROUTES }),
        respond({ url: "https://e.test/a", content: { text: body, format: "markdown" } }),
    );
    const result = await stub.ninerouter_web_fetch.execute("call-4", {
        url: "https://e.test/a",
        max_characters: 3,
    });
    assert.equal(result.structuredContent.body, body, "the body must stay untruncated");
    assert.equal(result.structuredContent.truncatedChars, body.length - 3);
    assert.ok(result.structuredContent.text.includes("[truncated "), result.structuredContent.text);
    assert.ok(!result.structuredContent.text.includes(body), "text must be truncated");
});

test("no route yields a structured payload with the configured-hint text", async () => {
    // No explicit `route` and no configured default: an empty discovery leaves
    // nothing to resolve, which is the only way to reach the no-route branch.
    delete process.env.NINE_ROUTER_WEB_SEARCH_ROUTE;
    script(respond({ data: [] }));
    try {
        const result = await stub.ninerouter_web_search.execute("call-5", { query: "q" });
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.ok, false);
        assert.deepEqual(result.structuredContent.results, []);
        assert.ok(
            result.structuredContent.text.includes("No 9router web route is configured"),
            result.structuredContent.text,
        );
    } finally {
        process.env.NINE_ROUTER_WEB_SEARCH_ROUTE = "search-a";
    }
});

try {
    await runCases(cases, "\nninerouter tool contract");
} finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
}
