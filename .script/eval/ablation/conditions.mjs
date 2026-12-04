// The three text sets under test. Everything else is identical between them.
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The committed root instructions, so an uncommitted edit cannot leak into a run.
const fullRoot = () =>
    execFileSync("git", ["show", "HEAD:AGENTS.md"], { cwd: repoRoot, encoding: "utf8" });

const domainRoot = `# Aturan Extension

- Satu extension sedapat mungkin satu file; direktori maksimal 5 file \`.ts\`. Tanpa file \`.js\`.
- \`index.ts\` hanya registrasi; kerja berat di file sendiri lewat \`await import()\`.
- Reuse API pi dan \`agent/extensions/shared/\` sebelum mekanisme baru. Import lintas extension hanya \`import type\`.
- Config extension di \`agent/ext-config/\` lewat \`extConfigPath()\`; writer memanggil \`ensureExtConfigDir()\`.
- Tool: \`outputSchema\` + \`structuredContent\`, error sebagai \`isError: true\` bukan throw, knob pembatas output (mis. \`maxRows\`), \`promptGuidelines\` satu baris per tool.
- Tanpa \`console\`; tanpa \`any\`; \`.ts\` specifier untuk import relatif.
`;

const minimalRoot = `# Repo
Ikuti pola kode yang ada. Jangan berasumsi. Tanpa operasi git tanpa izin user.
`;

export const conditions = {
    A: {
        label: "full AGENTS.md + all skills",
        root: fullRoot,
        skills: [
            join(repoRoot, "agent/skills/build-context"),
            join(repoRoot, "agent/skills/daily-report"),
            join(repoRoot, "agent/skills/git"),
            join(repoRoot, "agent/skills/grill-me"),
            join(repoRoot, "agent/skills/improve"),
            join(repoRoot, "agent/skills/orchestrator"),
            join(repoRoot, "agent/skills/posting"),
            join(repoRoot, ".pi/skills/herdr-tui"),
            join(repoRoot, ".pi/skills/pi-optimize-update"),
            join(repoRoot, ".pi/skills/skill-diet"),
            join(repoRoot, ".pi/skills/typescript"),
        ],
    },
    B: { label: "domain rules only", root: () => domainRoot, skills: [] },
    C: { label: "minimal root only", root: () => minimalRoot, skills: [] },
};
