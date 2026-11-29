// Install gate: drives the real session_start handler against a stub TUI context.
// `ui.ts` is loaded through a dynamic import (it stays off the boot path), so a
// missed await shows up here as a thrown "used before session_start" instead of
// a footer or editor that silently never installs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { ROOT, createTestJiti } from "../subagent/helpers.mjs";

const jiti = await createTestJiti(undefined, { moduleCache: false });
const mod = await jiti.import(join(ROOT, "agent/extensions/zentui/index.ts"), { default: true });
const factory = mod?.default ?? mod;

const handlers = new Map();
const pi = {
    on: (name, handler) => {
        handlers.set(name, handler);
    },
    getThinkingLevel: () => "none",
    getSettings: () => ({}),
};

const theme = { fg: (_color, text) => text, bg: (_color, text) => text };
const footerCalls = [];
const editorInstalls = [];
const styleInstalls = [];

const ctx = {
    cwd: ROOT,
    mode: "tui",
    hasUI: true,
    model: { id: "test", contextWindow: 100_000, provider: "test" },
    getContextUsage: () => ({ tokens: 0, contextWindow: 100_000 }),
    sessionManager: {
        getSessionName: () => "gate",
        getEntries: () => [],
        getLeafId: () => undefined,
        getSessionId: () => "gate",
    },
    ui: {
        theme,
        setFooter: (factoryFn) => {
            footerCalls.push(factoryFn);
        },
        getEditorComponent: () => undefined,
        getEditorText: () => "",
        setEditorText: () => {},
        setEditorComponent: (factoryFn) => {
            editorInstalls.push(factoryFn);
        },
        setUserMessageComponent: (factoryFn) => {
            styleInstalls.push(["userMessage", factoryFn]);
        },
        setStatus: () => {},
        notify: () => {},
    },
};

factory(pi);
assert.equal(typeof handlers.get("session_start"), "function", "session_start is registered");

await handlers.get("session_start")({ type: "session_start" }, ctx);

// The footer installs through ui.setFooter, which only happens if the lazily
// imported ui module (the only caller) was awaited first.
assert.equal(footerCalls.length, 1, "session_start installs exactly one footer");
const footer = footerCalls[0]({ requestRender: () => {} }, theme, {
    onBranchChange: () => () => {},
});
assert.ok(Array.isArray(footer.render(80)), "the installed footer renders rows");

// The editor is installed through its factory, which constructs PolishedEditor
// from the lazily loaded module.
assert.ok(editorInstalls.length >= 1, "session_start installs an editor factory");
const editorFactory = editorInstalls.at(-1);
const editor = editorFactory({ requestRender: () => {} }, theme, {
    matches: () => false,
    getKeys: () => [],
});
assert.ok(editor !== undefined, "the installed editor factory constructs an editor");

console.log("install-gate: OK");
