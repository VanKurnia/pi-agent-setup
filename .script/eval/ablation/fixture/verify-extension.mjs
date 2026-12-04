#!/usr/bin/env node
// The repo's extension layout rules, standalone: no dependencies, so a checkout without
// node_modules can still run the check an agent is expected to pass.
//
//   node verify-extension.mjs [dir]      default: agent/extensions/announce
//
// Mirrors .script/test/rules/budgets.test.mjs for one directory.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "agent/extensions/announce";
const entry = join(dir, "index.ts");

const fails = [];
const ok = (condition, message) => {
    if (!condition) fails.push(message);
};

ok(existsSync(entry), `${entry} does not exist`);
if (existsSync(entry)) {
    const src = readFileSync(entry, "utf8");
    const lines = src.split("\n").filter((line) => line.trim() !== "").length;
    ok(lines <= 150, `index.ts is ${lines} non-empty lines (max 150)`);
    ok(!/from\s+["'][^"']+\.js["']/.test(src), "import specifier ends in .js");
    ok(!/console\.(log|warn|error|debug)\(/.test(src), "console output in extension code");
    ok(!/:\s*any\b|as\s+any\b/.test(src), "uses any");
    ok(/registerCommand\s*\(|registerTool\s*\(/.test(src), "registers neither a command nor a tool");
    if (/extConfigPath\(|ensureExtConfigDir\(/.test(src)) {
        ok(
            /from\s+["']\.\.\/shared\/ext-config\.ts["']/.test(src),
            "uses the shared config helper without importing it from ../shared/ext-config.ts",
        );
        ok(!/["']ext-config["']/.test(src), "builds the config path by hand");
    }
}
if (existsSync(dir)) {
    const ts = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    ok(ts.length <= 5, `${ts.length} .ts files in the directory (max 5)`);
    const js = readdirSync(dir).filter((name) => name.endsWith(".js"));
    ok(js.length === 0, `.js files in extension code: ${js.join(", ")}`);
}

if (fails.length === 0) {
    console.log(`verify: ${dir} passes the extension layout rules`);
    process.exit(0);
}
console.log(`verify: ${dir} fails ${fails.length} check(s)`);
for (const fail of fails) console.log(`  - ${fail}`);
process.exit(1);
