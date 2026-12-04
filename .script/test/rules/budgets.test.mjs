// Test: the layout rules for extensions, skills and root instructions hold.
//
// These rules used to live as prose in AGENTS.md. Here they are checked, and the
// numbers in budgets.json are ratchets: growth fails, so a limit that is already
// exceeded stays visible without blocking work, while every new directory is held
// to the real limit (5 .ts files, 150-line entry, 4 KB skill).
//
// Run from repo root: node .script/test/rules/budgets.test.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const budgets = JSON.parse(readFileSync(join(root, ".script/test/rules/budgets.json"), "utf8"));
const EXT_DIR = join(root, "agent/extensions");
const SKILL_ROOTS = [join(root, "agent/skills"), join(root, ".pi/skills")];

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const tsFiles = (dir) =>
    readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".disabled"));
const declaredEntry = (dir) => {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) return "";
    const parsed = JSON.parse(readFileSync(manifest, "utf8"));
    const declared = parsed.pi?.extensions;
    return (Array.isArray(declared) ? declared[0] : parsed.main) ?? "";
};

const extensionDirs = readdirSync(EXT_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "shared")
    .map((entry) => join(EXT_DIR, entry.name));

test("every extension directory resolves to one entry file", () => {
    for (const dir of extensionDirs) {
        const active = existsSync(join(dir, "index.ts"));
        const off = existsSync(join(dir, "index.ts.disabled"));
        assert.ok(
            active || off || declaredEntry(dir),
            `${basename(dir)}: no index.ts, no index.ts.disabled, no package.json entry`,
        );
        assert.ok(
            !(active && off),
            `${basename(dir)}: both index.ts and index.ts.disabled exist — extmgr reads the first`,
        );
    }
});

test("no extension exceeds its .ts file budget", () => {
    for (const dir of extensionDirs) {
        const name = basename(dir);
        const budget = budgets.extensions[name]?.tsFiles ?? budgets.defaults.tsFiles;
        const count = tsFiles(dir).length;
        assert.ok(
            count <= budget,
            `${name}: ${count} .ts files (budget ${budget}) — split per role or raise the ratchet in budgets.json`,
        );
    }
});

test("no extension entry file exceeds its line budget", () => {
    for (const dir of extensionDirs) {
        const name = basename(dir);
        const entry = join(dir, "index.ts");
        if (!existsSync(entry)) continue;
        const lines = readFileSync(entry, "utf8").split("\n");
        if (lines.at(-1) === "") lines.pop();
        const budget = budgets.extensions[name]?.entryLines ?? budgets.defaults.entryLines;
        assert.ok(
            lines.length <= budget,
            `${name}: index.ts is ${lines.length} lines (budget ${budget}) — move the work behind an await import()`,
        );
    }
});

test("`any` and `console` do not spread through extension code", () => {
    const sources = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === "node_modules") continue;
            const path = join(dir, entry.name);
            if (entry.isDirectory()) walk(path);
            else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".disabled")) {
                sources.push(readFileSync(path, "utf8"));
            }
        }
    };
    walk(EXT_DIR);
    const joined = sources.join("\n");
    const counts = {
        anyCount: joined.match(/: any\b|as any\b/g)?.length ?? 0,
        consoleCount: joined.match(/console\.(log|warn|error|debug)\(/g)?.length ?? 0,
    };
    for (const [key, actual] of Object.entries(counts)) {
        const budget = budgets.code[key];
        assert.ok(
            actual <= budget,
            `${key}: ${actual} (budget ${budget}) — a new occurrence; use unknown/boundary validation, or the extension's UI instead of console`,
        );
    }
});

test("budgets.json lists only extensions that exist", () => {
    const live = new Set(extensionDirs.map((dir) => basename(dir)));
    for (const name of Object.keys(budgets.extensions)) {
        assert.ok(live.has(name), `budgets.json lists "${name}", which is not an extension directory`);
    }
});

test("a .js file under agent/extensions is a browser asset a sibling page loads", () => {
    const offenders = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === "node_modules") continue;
            const path = join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(path);
                continue;
            }
            if (!entry.name.endsWith(".js")) continue;
            const html = readdirSync(dir).filter((name) => name.endsWith(".html"));
            const loaded = html.some((name) =>
                readFileSync(join(dir, name), "utf8").includes(entry.name),
            );
            if (!loaded) offenders.push(path.slice(root.length + 1));
        }
    };
    walk(EXT_DIR);
    assert.deepEqual(offenders, [], "extension code is .ts; .js is only for a page asset");
});

test("every skill is named after its directory and stays inside its size budget", () => {
    const seen = new Set();
    for (const skillRoot of SKILL_ROOTS) {
        for (const entry of readdirSync(skillRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const file = join(skillRoot, entry.name, "SKILL.md");
            assert.ok(existsSync(file), `${entry.name}: directory has no SKILL.md`);
            const text = readFileSync(file, "utf8");
            const front = text.match(/^---\n([\s\S]*?)\n---\n/);
            assert.ok(front, `${entry.name}: SKILL.md has no front matter`);
            const name = front[1].match(/^name:\s*(.+)$/m)?.[1].trim();
            const description = front[1].match(/^description:\s*(.+)$/m)?.[1].trim();
            assert.equal(name, entry.name, `${entry.name}: front matter name is "${name}"`);
            assert.ok(
                description && description.length > 0,
                `${entry.name}: no description — the session never learns when to load it`,
            );
            const bytes = Buffer.byteLength(text);
            const budget = budgets.skills[entry.name]?.bytes ?? budgets.defaults.skillBytes;
            assert.ok(
                bytes <= budget,
                `${entry.name}: SKILL.md is ${bytes} bytes (budget ${budget}) — see .pi/skills/skill-diet`,
            );
            assert.ok(!seen.has(entry.name), `${entry.name}: two skills share this name`);
            seen.add(entry.name);
        }
    }
});

test("every repo path AGENTS.md names exists", () => {
    const text = readFileSync(join(root, "AGENTS.md"), "utf8");
    const referenced = new Set(
        [...text.matchAll(/`((?:agent|\.script|\.pi)\/[^`\s]+)`/g)].map((match) => match[1]),
    );
    for (const path of referenced) {
        assert.ok(existsSync(join(root, path)), `AGENTS.md names ${path}, which does not exist`);
    }
});

let failed = 0;
for (const [name, fn] of cases) {
    try {
        await fn();
        console.log(`ok ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`FAIL ${name}\n  ${error.message}`);
    }
}
console.log(`\n${cases.length - failed}/${cases.length} rule checks passed`);
process.exit(failed === 0 ? 0 : 1);
