#!/usr/bin/env node
// Blinded A/B/C ablation over the text sets in conditions.mjs. See ./README.md for the
// pre-registered rule; this file only runs the sessions and applies it.
//
//   node .script/eval/ablation/run.mjs smoke            # 3 short runs: which skills leak in
//   node .script/eval/ablation/run.mjs run [--runs 3] [--versions A,B,C] [--tasks tool-contract]
//   node .script/eval/ablation/run.mjs score            # medians + the rule
//
// Every session gets a fresh copy of ./fixture, its own temporary directory, and the
// condition's AGENTS.md. Nothing in the repo changes; the transcript, tool calls and
// produced files are the only evidence.
import { spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { conditions } from "./conditions.mjs";
import { tasks } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const fixture = join(here, "fixture");
const runsRoot = join(here, "runs");

const argv = process.argv.slice(2);
const command = argv[0] ?? "run";
const flag = (name, fallback) => {
    const index = argv.indexOf(`--${name}`);
    return index === -1 ? fallback : argv[index + 1];
};
const runs = Number(flag("runs", "3"));
const versionIds = flag("versions", "A,B,C").split(",");
const taskIds = flag("tasks", tasks.map((task) => task.id).join(",")).split(",");
const model = flag("model", "");
const timeoutMs = Number(flag("timeout", "600")) * 1000;

// Run the installed CLI through node, so no shell is involved and the prompt cannot be re-split.
const releaseRoot = join(repoRoot, "agent/install");
const version = readFileSync(join(releaseRoot, "current-version"), "utf8").trim();
const packageDir = join(releaseRoot, "releases", version, "node_modules/@earendil-works/pi-coding-agent");
const cliPath = join(packageDir, JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).bin.pi);
const realAgentDir = join(repoRoot, "agent");
const carried = ["auth.json", "auth.personal.json", "auth.endo.json", "models.json", "settings.json", "trust.json"];

function session(version, prompt) {
    const condition = conditions[version];
    const work = mkdtempSync(join(tmpdir(), "ablation-"));
    cpSync(fixture, work, { recursive: true });
    writeFileSync(join(work, "AGENTS.md"), condition.root());
    // Isolate the agent dir too: only credentials and settings travel, so no installed
    // skill, prompt or context file can be discovered from outside the fixture.
    const agentDir = join(work, ".agent");
    mkdirSync(agentDir, { recursive: true });
    for (const name of carried) {
        if (existsSync(join(realAgentDir, name))) cpSync(join(realAgentDir, name), join(agentDir, name));
    }
    const temp = join(work, ".tmp");
    mkdirSync(temp, { recursive: true });
    const skillArgs = condition.skills.flatMap((dir) => ["--skill", dir]);
    const args = [
        "--print",
        "--mode",
        "json",
        "--no-session",
        "--agent-dir",
        agentDir,
        "--no-extensions",
        "--no-mcp",
        "--tools",
        "read,write,edit,bash",
        "--no-skills",
        ...skillArgs,
        ...(model ? ["--model", model] : []),
        prompt,
    ];
    const started = Date.now();
    const result = spawnSync(process.execPath, [cliPath, ...args], {
        cwd: work,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        env: {
            ...process.env,
            HOME: work,
            USERPROFILE: work,
            TMPDIR: temp,
            TEMP: temp,
            TMP: temp,
            PI_CODING_AGENT_DIR: agentDir,
        },
    });
    const events = `${result.stdout ?? ""}`.split("\n").filter((line) => line.trim().startsWith("{"));
    const calls = [];
    let answer = "";
    let tokens = null;
    let modelServed = null;
    for (const line of events) {
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (event.type === "tool_execution_start") {
            const name = event.toolName ?? "";
            const args = event.args ?? {};
            calls.push({
                name,
                path: args.path ?? args.file_path ?? args.filePath ?? null,
                command: args.command ?? null,
            });
        }
        if (event.type === "message_end" && event.message?.role === "assistant") {
            const content = event.message.content ?? [];
            answer = content
                .filter((block) => block?.type === "text")
                .map((block) => block.text)
                .join("\n");
            if (event.message.usage) {
                const usage = event.message.usage;
                tokens = {
                    input: usage.input ?? 0,
                    output: usage.output ?? 0,
                    cacheRead: usage.cacheRead ?? 0,
                    cacheWrite: usage.cacheWrite ?? 0,
                };
                modelServed = event.message.model ?? modelServed;
            }
        }
    }
    return {
        work,
        wallMs: Date.now() - started,
        exit: result.status,
        stderr: (result.stderr ?? "").slice(0, 2000),
        calls,
        answer,
        tokens,
        modelServed,
    };
}

function record(version, task, run) {
    const sessionResult = session(version, task.prompt);
    const items = task.rubric(sessionResult.work).map(([what, ok]) => ({ what, ok }));
    const score = items.filter((item) => item.ok).length;
    const out = join(runsRoot, `${version}-${task.id}-${run}`);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const opened = [
        ...new Set(
            sessionResult.calls
                .flatMap((call) => [call.path, call.command])
                .filter(Boolean)
                .flatMap((value) => {
                    const text = String(value);
                    const prefix = workPrefix(sessionResult.work);
                    if (text.startsWith(prefix)) return [text.slice(prefix.length)];
                    if (text.startsWith(repoRoot)) return [`@repo/${text.slice(repoRoot.length + 1)}`];
                    return text.includes(" ") ? [] : [text];
                }),
        ),
    ];
    writeFileSync(
        join(out, "result.json"),
        JSON.stringify(
            {
                version,
                task: task.id,
                run,
                score,
                items,
                opened,
                calls: sessionResult.calls,
                exit: sessionResult.exit,
                wallMs: sessionResult.wallMs,
                tokens: sessionResult.tokens,
                totalTokens: sessionResult.tokens
                    ? sessionResult.tokens.input +
                      sessionResult.tokens.output +
                      sessionResult.tokens.cacheRead +
                      sessionResult.tokens.cacheWrite
                    : null,
                model: sessionResult.modelServed ?? model,
                stderr: sessionResult.exit === 0 ? "" : sessionResult.stderr,
            },
            null,
            2,
        ),
    );
    if (sessionResult.exit !== 0) {
        const produced = join(out, "produced");
        cpSync(sessionResult.work, produced, { recursive: true });
        console.error(`  ${version}/${task.id}/${run} exited ${sessionResult.exit}; see ${produced}`);
    }
    rmSync(sessionResult.work, { recursive: true, force: true });
    return { version, task: task.id, run, score, items, opened, exit: sessionResult.exit };
}

const workPrefix = (work) => (work.endsWith("\\") || work.endsWith("/") ? work : `${work}${process.platform === "win32" ? "\\" : "/"}`);

function smoke() {
    for (const version of versionIds) {
        const prompt =
            "Reply with one line per agent skill you can see: its name and the absolute path of its SKILL.md. If you see none, reply exactly NONE.";
        const result = session(version, prompt);
        console.log(`${version}: ${result.answer.trim().slice(0, 300) || "(no answer)"}`);
        rmSync(result.work, { recursive: true, force: true });
    }
}

function run() {
    mkdirSync(runsRoot, { recursive: true });
    for (let r = 0; r < runs; r++) {
        for (const id of taskIds) {
            const task = tasks.find((entry) => entry.id === id);
            for (const version of versionIds) {
                const result = record(version, task, r);
                console.log(
                    `${version} ${result.task} #${r}: ${result.score}/${result.items.length} (${items(result)})`,
                );
            }
        }
    }
}

const items = (result) => result.items.map((item) => (item.ok ? "+" : "-")).join("");

const perItem = (list) => {
    const totals = new Map();
    for (const entry of list) {
        for (const item of entry.items) totals.set(item.what, (totals.get(item.what) ?? 0) + (item.ok ? 1 : 0));
    }
    return [...totals.entries()].map(([what, ok]) => [what, ok]);
};

const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

function score() {
    const results = readdirSync(runsRoot)
        .map((name) => join(runsRoot, name, "result.json"))
        .filter((file) => existsSync(file))
        .map((file) => JSON.parse(readFileSync(file, "utf8")));
    if (results.length === 0) throw new Error("no runs yet");
    const byVersion = {};
    for (const result of results) (byVersion[result.version] ??= []).push(result);
    const medians = {};
    for (const [version, list] of Object.entries(byVersion)) {
        medians[version] = median(list.map((entry) => entry.score));
        const opened = new Set(list.flatMap((entry) => entry.opened));
        const skillReads = [...opened].filter((path) => path.includes("SKILL.md"));
        console.log(
            `${version}: median ${medians[version]} over ${list.length} runs; total tokens ${median(list.map((e) => e.totalTokens ?? 0))}; opened ${opened.size} paths; skills opened ${skillReads.length ? skillReads.join(", ") : "none"}`,
        );
        for (const [what, ok] of perItem(list)) {
            console.log(`   ${ok === list.length ? "all" : `${ok}/${list.length}`}  ${what}`);
        }
        console.log(`   files opened: ${[...opened].filter((p) => !p.startsWith("@repo/")).slice(0, 12).join(", ") || "(none recorded)"}`);
    }
    const m = (version) => medians[version] ?? -1;
    const keepA = m("A") >= m("B") + 2 && m("A") >= m("C") + 2;
    const keepB = !keepA && m("B") >= m("C") + 2;
    console.log(`\nrule: keep A=${keepA} (${m("A")} vs B ${m("B")}, C ${m("C")})`);
    console.log(`verdict: keep ${keepA ? "A (full)" : keepB ? "B (domain only)" : "C (minimal root)"}`);
}

if (command === "smoke") smoke();
else if (command === "run") run();
else if (command === "score") score();
else {
    console.error("usage: run.mjs [smoke|run|score] [--runs n] [--versions A,B,C] [--tasks id] [--model id]");
    process.exit(1);
}
