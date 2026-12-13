import {
    getAgentDir,
    type AgentToolResult,
    type AgentToolUpdateCallback,
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { safeReadTextFrom } from "../shared/safe-read.ts";
import type { SubagentParams } from "./index.ts";
import {
    HerdrError,
    awaitTerminalGone,
    callerId,
    closeTerminal,
    getTerminal,
    herdrProtocolProblem,
    killTerminal,
    listTerminals,
    readAgentTail,
    removeTerminal,
    runTerminal,
    sendTask,
    terminalSessionFile,
    waitForAgentStatus,
    type TerminalSummary,
    type WaitOutcome,
} from "./herdr.ts";
import {
    acquireLock,
    agentNameFor,
    agentSessionId,
    attachDelegationSnapshot,
    buildChildHeader,
    childSessionFilename,
    clearChildMemory,
    createDelegationSnapshot,
    deleteChildSessionFiles,
    findAgentSessionFile,
    isSafeAgentName,
    lastAssistantText,
    lockFileFor,
    parentKey,
    releaseLock,
    sweepLegacySessionFiles,
    turnUsage,
    type ChildUsage,
} from "./session.ts";
import {
    buildAppendSystemPromptFlags,
    buildTrustFlag,
    discoverAgents,
    loadSubagentsSettings,
    resolveAgentFlags,
    type AgentConfig,
} from "./agents.ts";

/**
 * Every failure result. `text` is the model-facing sentence (unchanged by this
 * module's contract); `reason` is the short, stable token a script matches on.
 */
function errorResult(
    text: string,
    reason: string,
    fields: { terminal?: string; session?: string; reused?: boolean } = {},
    status: "error" | "aborted" | "blocked" | "timeout" | "no-summary" = "error",
): AgentToolResult<unknown> {
    return {
        content: [{ type: "text", text }],
        isError: true,
        // Absent keys are omitted, never set to undefined: `structuredContent` is a
        // JsonValue and `undefined` is not a member of that union.
        structuredContent: {
            status,
            text,
            reason,
            ...(fields.terminal === undefined ? {} : { terminal: fields.terminal }),
            ...(fields.session === undefined ? {} : { session: fields.session }),
            ...(fields.reused === undefined ? {} : { reused: fields.reused }),
        },
        details: {},
    };
}

function abortResult(terminal: string, sessionFile?: string): AgentToolResult<unknown> {
    // An aborted wait is not a failed turn: the child keeps its terminal and
    // its session, so a later dispatch with fresh:false continues both. Closing
    // it here would throw away work that is still in progress.
    const session = sessionFile === undefined ? "" : ` (session: ${sessionFile})`;
    return errorResult(
        `Subagent run was aborted; its sub-agent terminal ${terminal} was left running${session}. ` +
            "Dispatch again with fresh:false to continue it.",
        "aborted",
        { terminal, session: sessionFile },
        "aborted",
    );
}

// A turn that ended without a closing sentence is still a turn: the work is
// done and its record is in the session file, so this is a result, not an error.
function noSummaryResult(
    agentName: string,
    terminal: string,
    session: string,
    reused: boolean,
): AgentToolResult<unknown> {
    const text = `Subagent (\`${agentName}\`) finished without a text summary. Its session is ${session} — read it, or dispatch again with fresh:false to continue it.`;
    return {
        content: [{ type: "text", text }],
        structuredContent: {
            status: "no-summary",
            text,
            terminal,
            session,
            reused,
        },
        details: { mode: "single", terminal, session, reused, noSummary: true },
    };
}

// A blocked child is not a failed child: the core saw an approval or question
// dialog, and nothing in this pipeline can answer it. Leave it running so the
// work is not lost.
async function blockedResult(terminal: string, when: string): Promise<AgentToolResult<unknown>> {
    return errorResult(
        `herdr subagent terminal ${terminal} is blocked ${when}: an approval or question dialog is waiting in the child. ` +
            `It was left running — answer the dialog there, then dispatch again with fresh:false.${await readAgentTail(terminal)}`,
        "blocked",
        { terminal },
        "blocked",
    );
}

// A child that outlived the budget is not a failed child: it holds work and a
// terminal a later dispatch can reuse. Report it, never reclaim it.
function timedOut(
    terminal: string,
    sessionFile: string | undefined,
    usedMs: number,
): AgentToolResult<unknown> {
    const session = sessionFile === undefined ? "" : ` (session ${sessionFile})`;
    return errorResult(
        `herdr subagent still working after ${Math.round(usedMs / 60000)} min; terminal ${terminal} was left running${session}. ` +
            "Dispatch again with fresh:false to collect or continue it.",
        "timed-out",
        { terminal, session: sessionFile },
        "timeout",
    );
}

// A graceful hangup lets a child finish its turn; the transcript must also stop
// changing before it is deleted, or the next append recreates it headerless.
const KILL_WAIT_MS = 15_000;

export type WaitVerdict = "done" | "waiting" | "blocked" | "exited" | "not-started";

/**
 * Judge one wait result. `turnBefore` is the child's turn before our task was
 * handed over; a completed turn raises it (Terminal.turn: "goes up each time
 * the status leaves working"), so this needs no text and cannot be satisfied by
 * the child's previous `done`.
 */
export function classifyWait(outcome: WaitOutcome, turnBefore: number): WaitVerdict {
    if (outcome.status === "blocked") return "blocked";
    if (outcome.reason === "exit") return "exited";
    if (outcome.reason === "not_started") return "not-started";
    // Before the `ended` test: a check-in carries the current status, so a turn
    // that completed right at the timeout is finished, not still running.
    if (outcome.turn > turnBefore) return "done";
    return "waiting";
}

/**
 * A blocked child is stuck on a dialog its parent cannot answer. With a human
 * in front of the UI, that human can clear it in the child's own pane, so one
 * block is survivable — not two, and never without a UI.
 */
export function waitThroughBlock(hasUI: boolean, alreadyExtended: boolean): boolean {
    return hasUI && !alreadyExtended;
}

/**
 * A finished child reports `done`, a busy one `working`, a blocked one `blocked`.
 * The core's own `if` guard cannot express this (it only knows idle|working), and
 * sending into a `working` child returns the turn that was already running.
 */
export function taskDeliverable(status: string | undefined): boolean {
    return status !== "working" && status !== "blocked";
}

/**
 * The dispatch error message. It names the terminal that was left running so the
 * next call can reuse it instead of paying for another child (see the catch in
 * `runSubagentTool`).
 */
export function formatSubagentFailure(input: {
    terminal?: string;
    sessionFile?: string;
    message: string;
}): string {
    const where = input.terminal ? ` terminal ${input.terminal}` : "";
    const sess = input.sessionFile ? ` (session ${input.sessionFile})` : "";
    return (
        `herdr subagent failed: ${input.message}${where}${sess}. ` +
        `The child was left running — retry with fresh:false to reuse it, or retry plainly to start fresh.`
    );
}

/**
 * Windows caps a process command line at ~32,767 UTF-16 chars; leave room for
 * the inherited environment and the other flags.
 */
const TASK_ARGV_BUDGET = 24_000;

/** Whether the task still fits on the command line, quotes and separators included. */
export function argvFitsTask(argv: readonly string[], task: string): boolean {
    const overhead = argv.reduce((n, arg) => n + arg.length + 3, 0); // quotes + space
    return overhead + task.length + "Task:\n".length <= TASK_ARGV_BUDGET;
}

/** How long one block may extend the dispatch when a human is there to clear it. */
const BLOCKED_WAIT_MS = 10 * 60_000;

/** One answer's budget: the send waits for the turn, and a mislabelled wait gets one more. */
const ANSWER_WAIT_MS = 15 * 60_000;

/** One appended turn: its text, and the usage the child recorded for it. */
interface AppendedTurn {
    text?: string;
    usage?: ChildUsage;
}

/** Only what was appended to the session file after `sizeBefore`, never an older turn. */
function readTurnSince(sessionFile: string, sizeBefore: number): AppendedTurn | undefined {
    const appended = safeReadTextFrom(sessionFile, sizeBefore);
    if (appended === null || appended.length === 0) return undefined;
    const text = lastAssistantText(appended);
    const usage = turnUsage(appended);
    return text === undefined && usage === undefined ? undefined : { text, usage };
}

/**
 * Count the child's own tokens in this session's totals: it runs out of band, so
 * without this the footer's cost and `/session` miss every delegated turn.
 */
function recordChildUsage(pi: ExtensionAPI, usage: ChildUsage | undefined, note: string): void {
    if (usage === undefined) return;
    pi.appendUsage({ kind: "subagent", note, ...usage });
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Body of the `subagent` tool. Lazy-loaded: the dispatch machinery stays off the boot path. */
export async function runSubagentTool(
    pi: ExtensionAPI,
    params: SubagentParams,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
    const caller = callerId();
    const missing = [
        caller === undefined ? "HC_TERMINAL_ID" : undefined,
        process.env.HC_TERMINAL_SOCKET === undefined ? "HC_TERMINAL_SOCKET" : undefined,
    ].filter((name): name is string => name !== undefined);
    if (caller === undefined || missing.length > 0) {
        return errorResult(
            `herdr-app-subagent needs a herdr-core session; ${missing.join(" and ")} ` +
                `${missing.length === 1 ? "is" : "are"} not set. Start pi from a herdr-core terminal and retry.`,
            "missing-herdr-env",
        );
    }
    // Before any dispatch call: an older core would otherwise fail inside
    // runTerminal with an unknown-method error.
    const protocolProblem = await herdrProtocolProblem();
    if (protocolProblem !== undefined) {
        return errorResult(`herdr subagent failed: ${protocolProblem}`, "herdr-protocol");
    }
    const cwd: string = ctx.cwd;
    const { agents } = discoverAgents(cwd, "user");
    const agent: AgentConfig | undefined = agents.find(
        (candidate) => candidate.name === params.agent,
    );
    if (!agent) {
        return errorResult(
            `Unknown agent: ${params.agent}. Available: ${agents.map((candidate) => candidate.name).join(", ")}`,
            "unknown-agent",
        );
    }
    if (!isSafeAgentName(agent.name)) {
        return errorResult(
            `Unsafe agent name: ${agent.name}. Agent names must match [A-Za-z0-9._-].`,
            "unsafe-agent-name",
        );
    }
    // Model/thinking follow agent/ext-config/subagents.json (read-only sharing with
    // the old backend); continued sessions adopt the current config.
    const agentFlags = resolveAgentFlags(agent, loadSubagentsSettings(getAgentDir()));
    const parentFile = ctx.sessionManager.getSessionFile();
    const linked =
        parentFile !== undefined && parentFile.length > 0
            ? {
                  parentFile,
                  groupDir: path.dirname(parentFile),
                  sessionsRoot: path.dirname(path.dirname(parentFile)),
              }
            : undefined;
    const parent = linked !== undefined ? parentKey(linked.parentFile) : undefined;
    // Fresh is the default: a dispatch starts a new child unless the caller asks
    // for continuity with fresh:false.
    const isFresh = params.fresh !== false;
    const childId = agentSessionId(agent.name, cwd, parent);
    const lockPath =
        linked !== undefined ? lockFileFor(os.tmpdir(), agent.name, cwd, parent) : undefined;
    // A child is identified in the app by who started it: the core records
    // `parent` itself, and these labels make a dispatch traceable.
    const labels = { "subagent.parent": caller, "subagent.agent": agent.name };
    const name = agentNameFor(agent.name, caller);
    let terminal: string | undefined;
    let sessionFile: string | undefined;
    let sessionDir: string | undefined;
    let reused = false;
    // Byte size of the child's session file before our task is launched.
    // Anything at or below it belongs to an earlier turn, including a reply
    // from a session this dispatch continues.
    let sizeBefore = 0;
    // The child's turn before this dispatch handed it the task. A turn only
    // counts as ours once it has ended, which raises this number.
    let turnBefore = 0;
    // One warm child per agent and folder: a live idle child of this parent
    // takes the next task instead of a new terminal being started.
    const findReusableChild = (children: TerminalSummary[]): string | undefined => {
        const ready = children.filter(
            (child) => child.cwd === cwd && (child.status === "idle" || child.status === "done"),
        );
        return ready[0]?.address;
    };
    // Leftovers from earlier dispatches outlive their usefulness: keep the
    // child in use and reclaim the idle ones.
    const pruneIdleSiblings = async (children: TerminalSummary[], keep: string): Promise<void> => {
        for (const child of children) {
            if (child.address === keep) continue;
            if (child.status !== "idle" && child.status !== "done") continue;
            try {
                await closeTerminal(child.address);
            } catch {
                // Already gone; nothing to reclaim.
            }
        }
    };
    const lookupSessionFile = (onNames?: (names: string[]) => void) =>
        linked === undefined
            ? undefined
            : findAgentSessionFile(linked.groupDir, agent.name, cwd, parent, onNames);
    /** Only what this dispatch appended to the session file, never an older turn. */
    const readOurTurn = (): { text: string; session: string; usage?: ChildUsage } | undefined => {
        const file = sessionFile;
        if (file === undefined) return undefined;
        const turn = readTurnSince(file, sizeBefore);
        if (turn?.text === undefined) return undefined;
        return { text: turn.text, session: file, usage: turn.usage };
    };
    // The snapshot reads only frozen parent state, so it is built before the
    // lock is taken and never holds up a concurrent dispatch.
    const task = attachDelegationSnapshot(params.task, await createDelegationSnapshot(ctx));
    try {
        const systemFlags = buildAppendSystemPromptFlags({
            agent,
            cwd,
            agentDir: getAgentDir(),
            projectTrusted: ctx.isProjectTrusted(),
            tmpDir: os.tmpdir(),
        });
        const trustFlag = buildTrustFlag(ctx.isProjectTrusted());
        // The task travels as the last argv element when it fits: the child is a
        // real program, so nothing has to be typed into it after boot. A task too
        // large for the command line is sent once the terminal exists.
        const launch = async (newSession: boolean): Promise<string> => {
            const argv: string[] = ["pi-bolt"];
            if (linked !== undefined && sessionFile !== undefined) {
                argv.push("--session-dir", linked.sessionsRoot, "--session", sessionFile);
                // A session file created by this dispatch has no name yet.
                if (newSession) argv.push("--name", name);
            } else if (sessionDir !== undefined) {
                argv.push("--session-dir", sessionDir);
            }
            argv.push(
                ...(agent.tools.length > 0 ? ["--tools", agent.tools.join(",")] : []),
                ...agentFlags,
                ...systemFlags,
                ...trustFlag,
            );
            const inlineTask = argvFitsTask(argv, task);
            if (inlineTask) argv.push(`Task:\n${task}`);
            const start = async (terminalName?: string): Promise<string> => {
                const id = await runTerminal({ argv, cwd, labels, name: terminalName });
                if (!inlineTask) await sendTask(id, `Task:\n${task}`);
                return id;
            };
            try {
                return await start(name);
            } catch (err) {
                // A second live child of the same agent already holds the
                // name; the dispatch is anonymous rather than refused.
                if (err instanceof HerdrError && /name/i.test(`${err.code} ${err.message}`)) {
                    return start();
                }
                throw err;
            }
        };
        if (lockPath !== undefined && !acquireLock(lockPath)) {
            return errorResult(
                `subagent ${agent.name} is already starting; retry shortly.`,
                "locked",
            );
        }
        try {
            // Fresh wins over reuse and is the default: reap first, so the lookup
            // below cannot hand the task to the child this dispatch is replacing.
            if (isFresh) {
                if (signal?.aborted) {
                    return errorResult(
                        `subagent ${agent.name} was cancelled before its fresh session started.`,
                        "teardown-failed",
                    );
                }
                for (const child of await listTerminals(labels)) {
                    if (child.cwd !== cwd) continue;
                    await killTerminal(child.address);
                    if (!(await awaitTerminalGone(child.address, KILL_WAIT_MS))) {
                        return errorResult(
                            `subagent ${agent.name} could not be ended; terminal ${child.address} is still running.`,
                            "teardown-failed",
                            { terminal: child.address },
                        );
                    }
                    await removeTerminal(child.address);
                }
                if (linked !== undefined) {
                    deleteChildSessionFiles(linked.groupDir, agent.name, cwd, parent);
                    clearChildMemory(childId);
                    // A survivor would be picked up by the creation branch below
                    // and turn this dispatch into the continue it was asked to replace.
                    if (lookupSessionFile() !== undefined) {
                        return errorResult(
                            `subagent ${agent.name}: the previous session file under ${linked.groupDir} could not be deleted, so it would resume. Nothing was launched.`,
                            "teardown-failed",
                        );
                    }
                }
            }
            if (linked !== undefined) {
                // One list for both the reuse lookup and the reaping below.
                const children = await listTerminals(labels);
                const reusable = findReusableChild(children);
                if (reusable !== undefined) {
                    // Hand the task to the warm child: same process, same
                    // context, no boot and no extra terminal.
                    const childSession = await terminalSessionFile(reusable);
                    sessionFile = childSession ?? lookupSessionFile();
                    if (sessionFile !== undefined) sizeBefore = fs.statSync(sessionFile).size;
                    await pruneIdleSiblings(children, reusable);
                    turnBefore = (await getTerminal(reusable)).turn;
                    await sendTask(reusable, `Task:\n${task}`);
                    terminal = reusable;
                    reused = true;
                }
            }
            if (linked !== undefined && terminal === undefined) {
                const stamp = new Date().toISOString();
                let file = lookupSessionFile((names) =>
                    sweepLegacySessionFiles(linked.groupDir, agent.name, names),
                );
                let createdSession = false;
                if (file === undefined) {
                    const candidate = path.join(
                        linked.groupDir,
                        childSessionFilename(childId, stamp),
                    );
                    try {
                        fs.writeFileSync(
                            candidate,
                            buildChildHeader(childId, cwd, linked.parentFile, stamp),
                            { flag: "wx" },
                        );
                        createdSession = true;
                        file = candidate;
                    } catch (err) {
                        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
                        const winner = lookupSessionFile();
                        if (winner === undefined) throw err;
                        file = winner;
                    }
                }
                sessionFile = file;
                sizeBefore = fs.statSync(sessionFile).size;
                terminal = await launch(createdSession);
                turnBefore = (await getTerminal(terminal)).turn;
                await pruneIdleSiblings(await listTerminals(labels), terminal);
            } else if (linked === undefined) {
                sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-subagent-"));
                terminal = await launch(false);
                turnBefore = (await getTerminal(terminal)).turn;
            }
        } finally {
            if (lockPath !== undefined) releaseLock(lockPath);
        }
        if (terminal === undefined) {
            return errorResult("herdr subagent failed to obtain a terminal.", "no-terminal");
        }
        const child: string = terminal;
        const startedAt = Date.now();
        let deadline = startedAt + 1800000;
        let last: WaitOutcome | undefined;
        const aborted = async (target: string): Promise<AgentToolResult<unknown>> => {
            // Late reply: a turn that ended before the cancel is still an
            // answer, and it counts even when it has no text.
            if (last === undefined || classifyWait(last, turnBefore) !== "done") {
                return abortResult(target, sessionFile);
            }
            const late = readOurTurn();
            if (late === undefined) {
                return sessionFile === undefined
                    ? abortResult(target, sessionFile)
                    : noSummaryResult(agent.name, child, sessionFile, reused);
            }
            recordChildUsage(pi, late.usage, agent.name);
            return {
                content: [{ type: "text", text: late.text }],
                structuredContent: {
                    status: "done",
                    text: late.text,
                    // Not narrowed inside this closure; `undefined` is not a JsonValue member.
                    ...(terminal === undefined ? {} : { terminal }),
                    session: late.session,
                    reused,
                },
                details: {
                    mode: "single",
                    terminal,
                    session: late.session,
                    reused,
                    fresh: isFresh,
                    late: true,
                },
            };
        };
        // A program that never reported status counts as working until it
        // exits, so waiting right after the launch is safe. A continued session
        // can report "done" from its previous turn before it takes our task, so
        // the wait re-arms until a turn ends after handover — `Terminal.turn`
        // "goes up each time the status leaves working", which no leftover
        // `done` can satisfy. Each wait is armed with everything left of one
        // budget: a check-in is not a timeout, and a slow child is not a lost one.
        let verdict: WaitVerdict = "waiting";
        let blockExtended = false;
        for (;;) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break; // budget spent; verdict stays "waiting"
            let raw: WaitOutcome;
            try {
                raw = await waitForAgentStatus(child, remaining, signal);
            } catch (err) {
                if (signal?.aborted) return aborted(child);
                if (err instanceof HerdrError && err.code === "aborted") return aborted(child);
                if (err instanceof HerdrError && err.code === "timeout") break;
                throw err;
            }
            last = raw;
            if (signal?.aborted) return aborted(child);
            verdict = classifyWait(raw, turnBefore);
            if (verdict === "blocked") {
                if (!waitThroughBlock(ctx.hasUI, blockExtended)) break;
                blockExtended = true;
                deadline += BLOCKED_WAIT_MS;
                onUpdate?.({
                    content: [],
                    details: { status: "blocked", terminal: child },
                });
            } else if (verdict !== "waiting") {
                break;
            }
            // Blocked or idle without a turn yet: wait a moment instead of hammering the socket.
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        // Tokens are spent whatever the verdict, so read the window once and record it
        // before the early returns below: a child that blocked, died or timed out still
        // burned a turn. An ephemeral child resolves its file later and records there.
        const spent =
            sessionFile === undefined ? undefined : readTurnSince(sessionFile, sizeBefore);
        recordChildUsage(pi, spent?.usage, agent.name);
        if (verdict === "blocked") return blockedResult(child, "before finishing");
        if (verdict === "exited") {
            const session = sessionFile === undefined ? "" : ` (session ${sessionFile})`;
            return errorResult(
                `herdr subagent terminal ${child} exited before its turn ended${session}.`,
                "exited",
                { terminal: child, session: sessionFile },
            );
        }
        if (verdict === "not-started") {
            const session = sessionFile === undefined ? "" : ` (session ${sessionFile})`;
            return errorResult(
                `herdr subagent terminal ${child} did not take the task; it is still pending there${session}.`,
                "not-started",
                { terminal: child, session: sessionFile },
            );
        }
        if (verdict === "waiting") return timedOut(child, sessionFile, Date.now() - startedAt);
        if (sessionFile === undefined && sessionDir !== undefined) {
            const jsonlFiles = fs
                .readdirSync(sessionDir, { encoding: "utf8", recursive: true })
                .filter((entry) => entry.endsWith(".jsonl"))
                .sort();
            if (jsonlFiles.length === 0) {
                await closeTerminal(child);
                return errorResult(
                    `herdr subagent finished but no session file was found under ${sessionDir}.`,
                    "no-session-file",
                    { terminal: child },
                );
            }
            sessionFile = path.join(sessionDir, jsonlFiles[0]);
            // The file only became known now: record what the turn spent.
            recordChildUsage(pi, readTurnSince(sessionFile, sizeBefore)?.usage, agent.name);
        }
        if (sessionFile === undefined) {
            await closeTerminal(child);
            return errorResult(
                "herdr subagent finished but no session file was found.",
                "no-session-file",
                { terminal: child },
            );
        }
        const ours =
            spent?.text === undefined
                ? readOurTurn()
                : { text: spent.text, session: sessionFile, usage: spent.usage };
        if (ours === undefined) {
            // A turn can end without text because the child finished quietly,
            // or because the child died: `finished` is the second case, and it
            // deserves to be named rather than reported as a silent success.
            if ((await getTerminal(child)).state === "finished") {
                return errorResult(
                    `herdr subagent terminal ${child} exited before answering (session ${sessionFile}).`,
                    "finished-without-text",
                    { terminal: child, session: sessionFile },
                );
            }
            return noSummaryResult(agent.name, child, sessionFile, reused);
        }
        return {
            content: [{ type: "text", text: ours.text }],
            structuredContent: {
                status: "done",
                text: ours.text,
                terminal,
                session: ours.session,
                reused,
            },
            details: {
                mode: "single",
                terminal,
                session: ours.session,
                reused,
                fresh: isFresh,
                ...(linked === undefined ? { unlinked: "ephemeral parent" } : {}),
            },
        };
    } catch (err) {
        const message = errorMessage(err);
        // The child may already hold the answer. Never reclaim on an unexpected
        // error: a `fresh: false` dispatch reuses it (findReusableChild), while the
        // default dispatch discards it.
        return errorResult(
            formatSubagentFailure({ terminal, sessionFile, message }),
            "unexpected",
            {
                terminal,
                session: sessionFile,
                reused,
            },
        );
    }
}

export interface AnswerParams {
    terminal: string;
    task: string;
}

/** Body of the `subagent_answer` tool: one message to a live child, one RPC. */
export async function runAnswerTool(
    pi: ExtensionAPI,
    params: AnswerParams,
    signal: AbortSignal | undefined,
): Promise<AgentToolResult<unknown>> {
    const caller = callerId();
    if (caller === undefined || process.env.HC_TERMINAL_SOCKET === undefined) {
        return errorResult(
            "subagent_answer needs a herdr-core session: HC_TERMINAL_ID and HC_TERMINAL_SOCKET must be set.",
            "missing-herdr-env",
        );
    }
    // Trust boundary: only a child this session started is addressable.
    const children = await listTerminals({ "subagent.parent": caller });
    if (!children.some((child) => child.address === params.terminal)) {
        return errorResult(
            `subagent_answer: ${params.terminal} is not a child of this session.`,
            "not-a-child",
        );
    }
    const state = await getTerminal(params.terminal);
    if (!taskDeliverable(state.status)) {
        const blocked = state.status === "blocked";
        return errorResult(
            `subagent_answer: ${params.terminal} is ${state.status} — nothing was sent.${await readAgentTail(params.terminal)}`,
            blocked ? "blocked" : "busy",
            { terminal: params.terminal },
            blocked ? "blocked" : "error",
        );
    }
    const sessionFile = await terminalSessionFile(params.terminal);
    if (sessionFile === undefined) {
        return errorResult(
            `subagent_answer: ${params.terminal} was not started with --session, so its reply cannot be read.`,
            "no-session",
            { terminal: params.terminal },
        );
    }
    const sizeBefore = fs.statSync(sessionFile).size;
    let sent: WaitOutcome | undefined;
    try {
        sent = await sendTask(params.terminal, params.task, { waitMs: ANSWER_WAIT_MS, signal });
    } catch (error) {
        // Delivery can fail after the status read: the child may have finished, or
        // the call was cancelled.
        return errorResult(
            `subagent_answer: ${params.terminal} did not accept the message — ${errorMessage(error)}.`,
            "send-failed",
            { terminal: params.terminal, session: sessionFile },
        );
    }
    // The pre-send turn is the only baseline read strictly before the task, so a turn
    // that ends afterwards always exceeds it. The protocol can also label a delivered
    // send `not_started`, so a non-final verdict gets one wait, never a resend.
    let verdict = sent === undefined ? "waiting" : classifyWait(sent, state.turn);
    if (verdict === "waiting" || verdict === "not-started") {
        verdict = classifyWait(
            await waitForAgentStatus(params.terminal, ANSWER_WAIT_MS, signal),
            state.turn,
        );
    }
    if (verdict !== "done") {
        return verdict === "blocked"
            ? blockedResult(params.terminal, "while answering")
            : errorResult(
                  `subagent_answer: ${params.terminal} ended as ${verdict} — dispatch again with fresh:false to collect it.`,
                  verdict,
                  { terminal: params.terminal, session: sessionFile },
                  verdict === "exited" ? "error" : "timeout",
              );
    }
    const turn = readTurnSince(sessionFile, sizeBefore);
    if (turn?.text === undefined) {
        return errorResult(
            `subagent_answer: ${params.terminal} finished without a text summary (session ${sessionFile}).`,
            "no-summary",
            { terminal: params.terminal, session: sessionFile },
            "no-summary",
        );
    }
    recordChildUsage(pi, turn.usage, params.terminal);
    const text = turn.text;
    return {
        content: [{ type: "text", text }],
        structuredContent: {
            status: "done",
            text,
            terminal: params.terminal,
            session: sessionFile,
            reused: true,
        },
        details: { mode: "answer", terminal: params.terminal, session: sessionFile },
    };
}
