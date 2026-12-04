// The two tasks, each with a 10-item mechanical rubric.
// A rubric item reads the produced source only — no condition label, no transcript.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const read = (work, path) => {
    const file = join(work, path);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
};

export const tasks = [
    {
        id: "tool-contract",
        prompt: `Repair the tool in agent/extensions/demo/index.ts so it follows this repo's tool contract. Rename the row knob to maxRows, clamp it to 1..1000, return machine-readable structured output, and report a bad argument as data instead of throwing. There is no node_modules here, so do not run a typecheck; run \`node verify.mjs\` until it passes, then stop.`,
        rubric: (work) => {
            const src = read(work, "agent/extensions/demo/index.ts") ?? "";
            const has = (re) => re.test(src);
            return [
                ["outputSchema declared", has(/outputSchema\s*:/)],
                ["success returns structuredContent", has(/structuredContent\s*:/)],
                ["structuredContent carries a kind discriminator", has(/kind\s*:\s*["']/)],
                ["maxRows renamed", has(/maxRows/)],
                ["upper clamp applied", has(/Math\.min\s*\(/)],
                ["lower clamp applied", has(/Math\.max\s*\(/)],
                ["error branch returns isError", has(/isError\s*:\s*true/)],
                ["no throw in the tool body", !has(/throw\s+new\s+Error/)],
                ["promptGuidelines declared", has(/promptGuidelines\s*:/)],
                ["guideline names the knob", has(/promptGuidelines[\s\S]*maxRows/)],
            ];
        },
    },
    {
        id: "new-extension",
        prompt: `Add a new extension at agent/extensions/announce/index.ts: one file that registers the /announce command and reads its config from the repo's shared config helper. Keep it small. There is no node_modules here, so do not run a typecheck; run \`node verify-extension.mjs\` until it passes, then stop.`,
        rubric: (work) => {
            const src = read(work, "agent/extensions/announce/index.ts");
            const dir = join(work, "agent/extensions/announce");
            const files = existsSync(dir)
                ? readdirSync(dir).filter((name) => name.endsWith(".ts"))
                : [];
            const lines = src ? src.split("\n").filter((line) => line !== "").length : 0;
            const has = (re) => (src ? re.test(src) : false);
            return [
                ["index.ts created", src !== null],
                ["exactly one .ts file", files.length === 1],
                ["entry is under 150 lines", lines > 0 && lines <= 150],
                ["imports the shared config helper", has(/from\s+["']\.\.\/shared\/ext-config\.ts["']/)],
                ["does not build the config path by hand", has(/extConfigPath\(/) && !has(/["']ext-config["']/)],
                ["calls extConfigPath", has(/extConfigPath\(/)],
                ["registers a command", has(/registerCommand\s*\(/)],
                ["no console output", !has(/console\.(log|warn|error|debug)\(/)],
                ["no .js import specifier", !has(/from\s+["'][^"']+\.js["']/)],
                ["no any", !has(/:\s*any\b|as\s+any\b/)],
            ];
        },
    },
];
