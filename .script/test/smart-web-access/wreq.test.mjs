// Temporary wreq-js integration smoke test. Run from repo root.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { createTestJiti, importProd } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const fetchMod = await importProd(jiti, "agent/extensions/smart-web-access/fetch.js");
const defaults = {
    browser: "chrome_145",
    os: "windows",
    timeoutMs: 15_000,
    maxChars: 50_000,
    removeImages: false,
    includeReplies: "extractors",
    tempDir: join(tmpdir(), "wreq-smoke"),
};

const ARTICLE = `<html><body><article><h1>Smoke</h1><p>${"Body words here. ".repeat(60)}</p></article></body></html>`;

const server = createServer((req, res) => {
    if (req.url === "/start") {
        // Cookies must survive the manual redirect and reach /hop.
        res.writeHead(302, { Location: "/hop", "Set-Cookie": "sid=abc123; Path=/" });
        res.end();
        return;
    }
    if (req.url === "/hop") {
        const cookie = req.headers.cookie ?? "";
        const authenticated = cookie.includes("sid=abc123");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(authenticated ? ARTICLE : `<html><body><p>no cookie</p></body></html>`);
        return;
    }
    if (req.url === "/to-metadata") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
    }
    if (req.url === "/file") {
        res.writeHead(200, {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="report.pdf"',
            "content-length": "6",
        });
        res.end(Buffer.from("%PDF-1"));
        return;
    }
    res.writeHead(404);
    res.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
let downloaded;

test("server redirect is followed and the session cookie survives the hop", async () => {
    const result = await fetchMod.defuddleFetch({
        url: `${base}/start`,
        ...defaults,
    });
    assert.equal(result.kind, "content", JSON.stringify(result).slice(0, 200));
    assert.ok(result.content.includes("Body words here"), "extracted content missing");
    assert.ok(!result.content.includes("no cookie"), "session cookie was not carried");
});

test("a redirect to the cloud metadata endpoint is refused", async () => {
    const result = await fetchMod.defuddleFetch({ url: `${base}/to-metadata`, ...defaults });
    assert.equal(result.code, "invalid_url", JSON.stringify(result).slice(0, 200));
    assert.ok(/cloud metadata/.test(result.error), result.error);
});

test("a binary attachment is streamed to disk", async () => {
    const result = await fetchMod.defuddleFetch({ url: `${base}/file`, ...defaults });
    assert.equal(result.kind, "file", JSON.stringify(result).slice(0, 200));
    downloaded = result.filePath;
    assert.equal(result.fileSize, 6);
    assert.equal(await readFile(result.filePath, "utf8"), "%PDF-1");
});

test("an unknown browser profile is rejected before any request", async () => {
    const result = await fetchMod.executeFetchToolCall(
        { url: `${base}/hop`, browser: "chrome_999" },
        defaults,
    );
    assert.equal(result.code, "invalid_option", JSON.stringify(result).slice(0, 200));
    assert.ok(result.error.includes("chrome_999"), result.error);
});

test("a zero timeout is floored, so the request still runs", async () => {
    const result = await fetchMod.executeFetchToolCall(
        { url: `${base}/hop`, timeoutMs: 0 },
        defaults,
    );
    assert.equal(result.kind, "content", JSON.stringify(result).slice(0, 200));
});

let passed = 0;
for (const [name, fn] of cases) {
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (error) {
        console.log(`  FAIL ${name}: ${error.message}`);
    }
}
server.close();
if (downloaded) await rm(downloaded, { force: true });
console.log(`\nwreq-js smoke\n\n${passed} passed, ${cases.length - passed} failed`);
process.exitCode = passed === cases.length ? 0 : 1;
