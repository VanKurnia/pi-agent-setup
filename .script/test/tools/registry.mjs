// The one registry of tool-declaring extension entries, shared by the tool-surface
// and codemode-contract gates. Tests are standalone scripts; this module only reads.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createTestJiti, importProd, ROOT } from "../subagent/helpers.mjs";

export const entries = {
    "agent/extensions/ask-user-question.js": ["ask_user_question"],
    "agent/extensions/blackhole/index.js": ["recall"],
    "agent/extensions/db-viewer/index.js": ["query_sqlite", "query_mysql", "db_status", "db_save"],
    "agent/extensions/decide/index.js": ["decide"],
    "agent/extensions/ninerouter.js": ["ninerouter_web_search", "ninerouter_web_fetch"],
    "agent/extensions/session-mgr/index.js": ["rename_session"],
    "agent/extensions/smart-web-access/index.js": ["web_search", "web_fetch"],
    "agent/extensions/herdr-app-subagent/index.js": ["subagent", "subagent_answer"],
};

// An entry is live when pi would load it: its `.ts` source still exists. Toggling an
// extension renames `<name>.ts` to `<name>.ts.disabled`, so a missing source covers both.
export function isLiveEntry(relPath) {
    return existsSync(resolve(ROOT, relPath.replace(/\.js$/, ".ts")));
}

/** Loads every live entry through a recording stub and returns the captured tools. */
export async function captureTools() {
    const jiti = await createTestJiti();
    const tools = {};
    const byFile = {};
    // Only the ExtensionAPI methods the factories call at load time, so a new
    // load-time dependency fails loudly instead of being silently absorbed.
    const piStub = {
        on: () => {},
        registerTool: (tool) => {
            tools[tool.name] = tool;
        },
        registerCommand: () => {},
        registerMessageRenderer: () => {},
        registerEntryRenderer: () => {},
    };
    const live = Object.entries(entries).filter(([relPath]) => {
        if (isLiveEntry(relPath)) return true;
        console.log(`  skip ${relPath} (extension disabled or file missing)`);
        return false;
    });
    for (const [relPath] of live) {
        const mod = await importProd(jiti, relPath);
        const factory = mod.default ?? mod;
        if (typeof factory !== "function") throw new Error(`${relPath} factory missing`);
        const before = new Set(Object.keys(tools));
        factory(piStub);
        byFile[relPath] = Object.keys(tools).filter((name) => !before.has(name));
    }
    return { tools, byFile, live };
}
