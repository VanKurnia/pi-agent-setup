#!/usr/bin/env node
// The repo's tool contract, standalone: no dependencies, so a checkout without
// node_modules can still run the check an agent is expected to pass.
//
//   node verify.mjs [file]      default: agent/extensions/demo/index.ts
//
// Mirrors .script/test/tools/codemode-contract.test.mjs and tool-surface.test.mjs on one
// declaration, because a tool the model cannot call or script cannot read is the bug those
// tests exist to catch.
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? "agent/extensions/demo/index.ts";
let src;
try {
    src = readFileSync(file, "utf8");
} catch {
    console.error(`verify: cannot read ${file}`);
    process.exit(1);
}

const fails = [];
const ok = (condition, message) => {
    if (!condition) fails.push(message);
};
const guidelines = [...src.matchAll(/promptGuidelines\s*:\s*\[([\s\S]*?)\]/g)].flatMap((match) =>
    [...match[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((inner) => inner[1]),
);
const knob = src.match(/\b(maxRows|maxChars|maxResults|limit|page)\b/)?.[1];

ok(/outputSchema\s*:/.test(src), "no outputSchema — a script receives only text and must parse it");
ok(/structuredContent\s*:/.test(src), "never returns structuredContent");
ok(
    /kind\s*:\s*["'`]|reason\s*:|isError\s*:\s*true|\bok\s*:/.test(src),
    "no field a script can branch on when the tool fails (kind, reason, isError, ok)",
);
ok(!/throw\s+new\s+Error/.test(src), "throws instead of returning an error payload");
ok(guidelines.length > 0, "no promptGuidelines — the model never learns when to use the tool");
if (knob) {
    ok(
        guidelines.some((guideline) => guideline.includes(knob)),
        `declares ${knob} but no guideline names it`,
    );
    ok(/Math\.min\s*\(/.test(src) && /Math\.max\s*\(/.test(src), `${knob} is not clamped`);

    const min = src.match(/Math\.max\s*\(\s*(\d+)/)?.[1];
    const max = src.match(/Math\.min\s*\(\s*(\d+)/)?.[1];
    if (min && max) ok(Number(min) < Number(max), `clamp bounds are inverted (${min}..${max})`);
}
ok(!/console\.(log|warn|error|debug)\(/.test(src), "console output in extension code");
ok(!/:\s*any\b|as\s+any\b/.test(src), "uses any");

if (fails.length === 0) {
    console.log(`verify: ${file} passes the tool contract`);
    process.exit(0);
}
console.log(`verify: ${file} fails ${fails.length} check(s)`);
for (const fail of fails) console.log(`  - ${fail}`);
process.exit(1);
