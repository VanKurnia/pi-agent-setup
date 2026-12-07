import { uuidv7 } from "@earendil-works/pi-ai";
import net from "node:net";

import { asRecord } from "./agents.ts";

/**
 * Methods this client needs. A core advertises what it speaks in `hello`;
 * a missing name is an upgrade hint, not a mysterious dispatch failure.
 */
const REQUIRED_METHODS = [
    "terminal.run",
    "terminal.wait",
    "terminal.send",
    "terminal.get",
    "terminal.list",
    "terminal.read",
    "terminal.kill",
    "terminal.rm",
] as const;

/**
 * herdr-core hands every program it starts its own socket. A bare pipe name is
 * accepted too, so a session that exports the short form still works.
 */
function socketEndpoint(): string {
    const endpoint = process.env.HC_TERMINAL_SOCKET;
    if (!endpoint) {
        throw new Error("HC_TERMINAL_SOCKET is not set: this pi was not started by herdr-core.");
    }
    return process.platform === "win32" && !endpoint.startsWith("\\\\")
        ? `\\\\.\\pipe\\${endpoint}`
        : endpoint;
}

/** This session's own terminal address, or undefined outside herdr-core. */
export function callerId(): string | undefined {
    const id = process.env.HC_TERMINAL_ID;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}

export class HerdrError extends Error {
    code: string;
    constructor(message: string, code: string) {
        super(message);
        this.name = "HerdrError";
        this.code = code;
    }
}

/** Why a core cannot be used, or undefined when it speaks everything we call. */
export function protocolProblem(hello: unknown): string | undefined {
    const info = asRecord(hello);
    const methods = Array.isArray(info?.methods)
        ? info.methods.filter((name): name is string => typeof name === "string")
        : [];
    if (methods.length === 0) {
        return `herdr-core ${String(info?.version ?? "unknown")} returned no method list; update herdr-core and retry.`;
    }
    const missing = REQUIRED_METHODS.filter((name) => !methods.includes(name));
    if (missing.length > 0) {
        return `herdr-core ${String(info?.version ?? "unknown")} does not speak ${missing.join(", ")}; update herdr-core and retry.`;
    }
    return undefined;
}

/** Why the running core cannot be used, or undefined when it can. */
export async function herdrProtocolProblem(): Promise<string | undefined> {
    try {
        return protocolProblem(await callHerdr("hello", {}));
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

/**
 * One newline-delimited JSON-RPC call over the core's socket. The connection
 * is per call: replies are matched by id, and the socket is destroyed either
 * way, so a slow method cannot block the next one.
 */
function callHerdr(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 8000,
    signal?: AbortSignal,
): Promise<unknown> {
    return new Promise((resolve, reject) => {
        let endpoint: string;
        try {
            endpoint = socketEndpoint();
        } catch (err) {
            reject(err);
            return;
        }
        const id = uuidv7();
        let sock: net.Socket;
        try {
            sock = net.createConnection(endpoint);
        } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
            return;
        }
        let buffer = "";
        let settled = false;
        // Every exit runs the same teardown exactly once; the callback
        // only chooses the outcome.
        const settle = (outcome: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            try {
                sock.destroy();
            } catch {
                // Already gone; nothing to clean up.
            }
            outcome();
        };
        const timer = setTimeout(() => {
            settle(() =>
                reject(
                    new HerdrError(
                        `herdr-core ${method} timed out waiting for a response.`,
                        "timeout",
                    ),
                ),
            );
        }, timeoutMs);
        timer.unref();
        const fail = (message: string): void => {
            settle(() => reject(new Error(message)));
        };
        function onAbort(): void {
            settle(() => reject(new HerdrError(`herdr-core ${method} aborted.`, "aborted")));
        }
        signal?.addEventListener("abort", onAbort);
        if (signal?.aborted) onAbort();
        sock.on("error", (err: Error) =>
            fail(`herdr-core ${method} failed: ${err?.message ?? String(err)}`),
        );
        sock.on("connect", () => {
            try {
                sock.write(`${JSON.stringify({ id, method, params })}\n`);
            } catch (err) {
                fail(
                    `herdr-core ${method} failed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        });
        sock.on("data", (chunk: Buffer) => {
            if (settled) return;
            buffer += chunk.toString("utf8");
            for (const line of buffer.split("\n")) {
                if (!line.trim()) continue;
                let message: unknown;
                try {
                    message = JSON.parse(line);
                } catch {
                    continue;
                }
                const reply = asRecord(message);
                if (!reply || reply.id !== id) continue;
                settle(() => {
                    const error = asRecord(reply.error);
                    if (error) {
                        // The core reports a machine-readable `kind` in data
                        // (unknown_method, not_found, ...); the numeric code
                        // alone says nothing useful.
                        const code = asRecord(error.data);
                        const kind = String(code?.kind ?? error.code ?? "unknown");
                        reject(
                            new HerdrError(
                                `herdr-core ${method} error ${kind}: ${String(error.message)}`,
                                kind,
                            ),
                        );
                    } else {
                        resolve(reply.result);
                    }
                });
                return;
            }
        });
    });
}

/** The wait's outcome: the word that ended it, and whether it ended at all. */
export interface WaitOutcome {
    ended: boolean;
    reason: string;
    status: string | undefined;
    turn: number;
}

/** The WaitResult shape, from `terminal.wait` directly or nested under `send`/`run`'s `wait`. */
export function toWaitOutcome(raw: unknown): WaitOutcome {
    const reply = asRecord(raw);
    return {
        ended: reply?.ended !== false,
        reason: typeof reply?.reason === "string" ? reply.reason : "unknown",
        status: typeof reply?.status === "string" ? reply.status : undefined,
        turn: typeof reply?.turn === "number" ? reply.turn : 0,
    };
}

/**
 * Wait until the program stops working. A program that never reported status
 * counts as working until it exits, so this is safe to call right after a
 * launch. `timeoutMs` is converted to the core's seconds.
 */
export async function waitForAgentStatus(
    terminal: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<WaitOutcome> {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    return toWaitOutcome(
        await callHerdr(
            "terminal.wait",
            { terminal, caller: callerId(), timeout: seconds },
            timeoutMs + 15000,
            signal,
        ),
    );
}

/**
 * Start a child and return its address. The task travels as the last argv
 * element: a terminal is a real program, so nothing has to be typed into it
 * after boot.
 */
export async function runTerminal(input: {
    argv: string[];
    cwd: string;
    name?: string;
    labels: Record<string, string>;
}): Promise<string> {
    const params: Record<string, unknown> = {
        argv: input.argv,
        cwd: input.cwd,
        caller: callerId(),
        labels: input.labels,
        no_notify: true,
    };
    if (input.name !== undefined) params.name = input.name;
    const result = await callHerdr("terminal.run", params, 30000);
    const address = asRecord(result)?.address;
    if (typeof address !== "string" || address.length === 0) {
        throw new Error(`herdr-core terminal.run returned no address: ${JSON.stringify(result)}`);
    }
    return address;
}

export interface TerminalState {
    /** The program's own word: working, blocked, idle or done; undefined until it says. */
    status: string | undefined;
    /** live or finished. */
    state: string;
    /** Goes up each time the status leaves `working`. */
    turn: number;
}

/** The program's own word for its state, read from a core status record. */
function statusState(status: unknown): string | undefined {
    const state = asRecord(status)?.state;
    return typeof state === "string" ? state : undefined;
}

export function getTerminal(terminal: string): Promise<TerminalState> {
    // No caller: a caller looking at its child has seen its news, and reading
    // the turn must not swallow the completion the wait is about to report.
    return callHerdr("terminal.get", { terminal }).then((raw) => {
        const result = asRecord(raw);
        return {
            status: statusState(result?.status),
            state: typeof result?.state === "string" ? result.state : "",
            turn: typeof result?.turn === "number" ? result.turn : 0,
        };
    });
}

/** Paste a task into an idle child and submit it; `waitMs` also waits for that turn. */
export async function sendTask(
    terminal: string,
    text: string,
    options: { waitMs?: number; signal?: AbortSignal } = {},
): Promise<WaitOutcome | undefined> {
    // Refuses a blocked program, which is what a dispatch wants: an
    // unanswered dialog is reported, never typed over.
    const params: Record<string, unknown> = { terminal, caller: callerId(), text };
    if (options.waitMs !== undefined) {
        params.wait = true;
        params.timeout = Math.max(1, Math.ceil(options.waitMs / 1000));
    }
    const reply = asRecord(
        await callHerdr("terminal.send", params, (options.waitMs ?? 0) + 15000, options.signal),
    );
    return reply?.wait === undefined || reply.wait === null ? undefined : toWaitOutcome(reply.wait);
}

/**
 * The session file a child was started with, read from its own argv. A reused
 * child may be running a different session file than the newest one on disk.
 * This one keeps `caller`: the dispatch is about to take the child over, so
 * accepting that child's news is the intended effect, not a side effect.
 */
export async function terminalSessionFile(terminal: string): Promise<string | undefined> {
    const result = asRecord(await callHerdr("terminal.get", { terminal, caller: callerId() }));
    const argv = Array.isArray(result?.argv)
        ? result.argv.filter((arg: unknown): arg is string => typeof arg === "string")
        : [];
    const index = argv.indexOf("--session");
    if (index < 0) return undefined;
    const file = argv[index + 1];
    return typeof file === "string" && file.length > 0 ? file : undefined;
}

/** Tail of a terminal's screen and history, for a blocked report. */
export async function readAgentTail(terminal: string, lines = 40): Promise<string> {
    try {
        const result = asRecord(
            await callHerdr("terminal.read", {
                terminal,
                caller: callerId(),
                lines,
            }),
        );
        const text = result?.text;
        return typeof text === "string" ? `\n--- terminal ${terminal} ---\n${text}` : "";
    } catch {
        return "";
    }
}

export interface TerminalSummary {
    address: string;
    parent?: string;
    cwd?: string;
    name?: string;
    status?: string;
    state?: string;
}

/** Live terminals, optionally filtered by labels. Finished ones are excluded. */
export function listTerminals(labels?: Record<string, string>): Promise<TerminalSummary[]> {
    const params: Record<string, unknown> = {};
    if (labels !== undefined) params.labels = labels;
    return callHerdr("terminal.list", params).then((raw) => {
        const terminals = asRecord(raw)?.terminals;
        if (!Array.isArray(terminals)) {
            throw new Error(
                `herdr-core terminal.list returned no terminals: ${JSON.stringify(raw)}`,
            );
        }
        return terminals.flatMap((entry): TerminalSummary[] => {
            const terminal = asRecord(entry);
            const address = terminal?.address;
            // An entry with no address names nothing this client can reach.
            if (typeof address !== "string") return [];
            return [
                {
                    address,
                    parent: typeof terminal?.parent === "string" ? terminal.parent : undefined,
                    cwd: typeof terminal?.cwd === "string" ? terminal.cwd : undefined,
                    name: typeof terminal?.name === "string" ? terminal.name : undefined,
                    status: statusState(terminal?.status),
                    state: typeof terminal?.state === "string" ? terminal.state : undefined,
                },
            ];
        });
    });
}

/** End a program. A record the core no longer knows is not an error. */
export async function killTerminal(terminal: string): Promise<void> {
    try {
        await callHerdr("terminal.kill", { terminal, caller: callerId() });
    } catch (err) {
        if (!(err instanceof HerdrError && err.code === "not_found")) throw err;
    }
}

/**
 * Wait until the program is gone: `state` turns `finished`, or the record is
 * already gone. A transcript must not be deleted while its writer lives, so the
 * caller needs this fact before unlinking.
 */
export async function awaitTerminalGone(terminal: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            if ((await getTerminal(terminal)).state === "finished") return true;
        } catch (err) {
            if (err instanceof HerdrError && err.code === "not_found") return true;
            throw err;
        }
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
}

/** Drop the record of a finished terminal. Requires the program to be gone. */
export async function removeTerminal(terminal: string): Promise<void> {
    try {
        await callHerdr("terminal.rm", { terminal, caller: callerId() });
    } catch (err) {
        if (!(err instanceof HerdrError && err.code === "not_found")) throw err;
    }
}

/**
 * End a child and forget it, without waiting to observe the program's end.
 * Best effort — a child that already exited, or one the core no longer knows,
 * is not an error worth failing a dispatch over.
 */
export async function closeTerminal(terminal: string): Promise<void> {
    await killTerminal(terminal);
    await removeTerminal(terminal);
}
