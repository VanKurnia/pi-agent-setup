// Test: one extension reaches another only through `import type`.
//
// Runtime coupling between extensions makes a disable toggle break a neighbour that
// looks unrelated. The shared modules in agent/extensions/shared/ are the sanctioned
// runtime path; anything else must be types only.
//
// Run from repo root: node .script/test/rules/cross-extension.test.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const extDir = join(root, "agent/extensions");
const specifiersOf = (source) => [
    ...source.matchAll(/^import\s+([\s\S]*?)\bfrom\s*["']([^"']+)["']/gm),
    ...source.matchAll(/^export\s+([\s\S]*?)\bfrom\s*["']([^"']+)["']/gm),
].map((match) => ({ clause: match[1], specifier: match[2] }));

const files = [];
const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name.endsWith(".disabled")) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts")) files.push(path);
    }
};
walk(extDir);

const violations = [];
for (const file of files) {
    const ownExtension = relative(extDir, file).split(sep)[0];
    for (const { clause, specifier } of specifiersOf(readFileSync(file, "utf8"))) {
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        if (!target.startsWith(extDir + sep)) continue;
        const targetExtension = relative(extDir, target).split(sep)[0];
        if (targetExtension === ownExtension || targetExtension === "shared") continue;
        if (/^\s*type\b/.test(clause)) continue;
        violations.push(`${relative(root, file)} imports ${specifier} at runtime`);
    }
}

assert.deepEqual(violations, [], "use `import type`, or move the code to agent/extensions/shared/");
console.log(`cross-extension imports ok (${files.length} files)`);
