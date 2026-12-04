// Test: every relative link in every SKILL.md resolves.
//
// The check itself lives in skill-diet's own script, which is the tool that owns
// the rule; this file only runs it for both skill roots so `npm test` covers it.
//
// Run from repo root: node .script/test/skills/links.test.mjs
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const checker = join(root, ".pi/skills/skill-diet/scripts/eval.mjs");
let failed = 0;

for (const skillRoot of ["agent/skills", ".pi/skills"]) {
    const result = spawnSync(process.execPath, [checker, "check", join(root, skillRoot)], {
        cwd: root,
        encoding: "utf8",
    });
    process.stdout.write(result.stdout ?? "");
    if (result.status !== 0) {
        failed += 1;
        process.stderr.write(result.stderr ?? "");
        console.error(`FAIL ${skillRoot}: the link check exited ${result.status}`);
    }
}

console.log(failed === 0 ? "\nlinks ok in both skill roots" : "\nlink check failed");
process.exit(failed === 0 ? 0 : 1);
