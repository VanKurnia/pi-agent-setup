import {
    type AgentToolResult,
    type ExtensionContext,
    SessionManager,
} from "@earendil-works/pi-coding-agent";
import { contentText, type TextContent } from "@earendil-works/pi-ai";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { getExtensionApi, getParentLinkGlobal } from "../shared/cross-extension-api.js";
import { truncateChars } from "../shared/text-format.ts";
import type { SubagentParentLink, SubagentsApi } from "../subagents/src/core.ts";
import { collectTouchedFiles } from "./compaction.ts";
import { loadBlackholeConfig } from "./config.ts";
import { readPendingState } from "./om.ts";
import type { RecallParams } from "./recall-schema.ts";

/** Build a case-insensitive regex; an invalid pattern falls back to a literal search. */
function safeRegex(query: string): RegExp {
    try {
        return new RegExp(query, "i");
    } catch {
        return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
}

/** Parent transcript the given child session file records, or undefined when the file has
 * no usable header. Reads one chunk: a transcript can reach hundreds of MB. */
function readParentSessionPath(filePath: string): string | undefined {
    let fd: number | undefined;
    try {
        fd = openSync(filePath, "r");
        const chunk = Buffer.alloc(8192);
        const bytes = readSync(fd, chunk, 0, chunk.length, 0);
        const line = chunk.toString("utf8", 0, bytes).split("\n")[0] ?? "";
        if (line.trim() === "") return undefined;
        const header: unknown = JSON.parse(line);
        if (typeof header !== "object" || header === null) return undefined;
        if (!("parentSession" in header) || typeof header.parentSession !== "string") {
            return undefined;
        }
        return header.parentSession || undefined;
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // Descriptor already gone; nothing to clean up.
            }
        }
    }
}

interface DrillWindow {
    selector: string;
    offset: number;
    limit?: number;
    full: boolean;
}

/** Parent transcript an out-of-process child reads, plus the ids its store and paths are keyed on. */
interface ParentTranscript {
    messages: Array<{ role?: string; content?: unknown }>;
    sessionId: string;
    cwd: string;
}

/** Parent transcripts above this size are not parsed on a tool call: pi's loader reads the whole
 * file and every entry, which costs ~0.8 s per 100 MB. */
const PARENT_TRANSCRIPT_MAX_BYTES = 20 * 1024 * 1024;

type ParentRead =
    | { ok: true; transcript: ParentTranscript }
    | { ok: false; reason: "missing" | "too-large" };

/** Parent transcript the child's own session header names, or why there is none to read.
 * An out-of-process child (herdr pi-bolt) has no live manager to ask. */
function readParentTranscript(ctx: ExtensionContext): ParentRead {
    const ownFile = ctx.sessionManager.getSessionFile();
    const parentFile = ownFile ? readParentSessionPath(ownFile) : undefined;
    if (!parentFile) return { ok: false, reason: "missing" };
    try {
        if (statSync(parentFile).size > PARENT_TRANSCRIPT_MAX_BYTES) {
            return { ok: false, reason: "too-large" };
        }
    } catch {
        return { ok: false, reason: "missing" };
    }
    try {
        const parent = SessionManager.open(parentFile);
        const header = parent.getHeader();
        const messages = parent.buildSessionProjection().messages;
        if (!header || messages.length === 0) return { ok: false, reason: "missing" };
        return {
            ok: true,
            transcript: { messages, sessionId: header.id, cwd: header.cwd || ctx.cwd },
        };
    } catch {
        return { ok: false, reason: "missing" };
    }
}

/**
 * Parse the `#N:<selector>[:<offset>:<limit>|:full]` drill-down syntax. Trailing
 * segments only count as a window when they are `full` or two numbers, so paths
 * keeps their colons intact.
 */
function parseDrillWindow(raw: string): DrillWindow {
    const parts = raw.split(":");
    const last = parts[parts.length - 1] ?? "";
    let full = false;
    let offset = 0;
    let limit: number | undefined;
    if (last === "full") {
        full = true;
        parts.pop();
    } else if (/^\d+$/.test(last) && /^\d+$/.test(parts[parts.length - 2] ?? "")) {
        limit = Number(parts.pop());
        offset = Number(parts.pop());
    }
    return { selector: parts.join(":").trim(), full, offset, limit };
}

/**
 * One window of a drill-down payload plus the range it covers, so a caller can page
 * through a long entry instead of only ever seeing its head.
 */
function windowPayload(
    body: string,
    window: DrillWindow,
    continueHint: string,
    maxChars: number,
): string {
    if (window.full) {
        return `${body}\n[chars 0-${body.length} of ${body.length}]`;
    }
    const start = Math.min(window.offset, body.length);
    const size = Math.min(window.limit ?? maxChars, maxChars);
    const end = Math.min(start + size, body.length);
    const next = end < body.length ? ` — continue with ${continueHint}:${end}:${size}` : "";
    return `${body.slice(start, end)}\n[chars ${start}-${end} of ${body.length}]${next}`;
}

/** Body of the `recall` tool. Lazy-loaded: the tool is call-only, so its code stays off the boot path. */
export async function runRecallTool(
    params: RecallParams,
    ctx: ExtensionContext,
): Promise<AgentToolResult<undefined>> {
    const maxChars = loadBlackholeConfig().recallResponseMaxChars || 4000;
    // Parent reads are explicit and mutate neither session.
    const childSessionId = ctx.sessionManager.getSessionId();
    let targetManager: ExtensionContext["sessionManager"] = ctx.sessionManager;
    let omSessionId = childSessionId;
    let readCwd = ctx.cwd;
    let fileMessages: Array<{ role?: string; content?: unknown }> | undefined;
    if (params.source === "parent") {
        const api = getExtensionApi<SubagentsApi>("subagents");
        // Registry first; globalThis fallback covers loader module
        // isolation (per-extension jiti instances) and children that
        // never load the provider extension at all.
        const link =
            api?.resolveParentLink(childSessionId) ??
            getParentLinkGlobal<SubagentParentLink>(childSessionId);
        if (link?.parentSessionManager) {
            targetManager = link.parentSessionManager;
            omSessionId = link.parentSessionId;
            readCwd = link.parentCwd || ctx.cwd;
        } else {
            const parentRead = readParentTranscript(ctx);
            if (!parentRead.ok) {
                const tooLarge = parentRead.reason === "too-large";
                const text = tooLarge
                    ? `Parent transcript is too large to load inside a tool call (> ${PARENT_TRANSCRIPT_MAX_BYTES / (1024 * 1024)} MB). Search this session's own history instead, or recall a specific memory id.`
                    : api
                      ? `No parent session linked to this session (child: ${childSessionId || "unknown"}). source:"parent" only works inside a subagent child run dispatched from a parent session.`
                      : 'Subagent snapshot provider not available in this session and no parent link found; source:"parent" needs a dispatcher-registered parent link (herdr delegates via session header; disk fallback applies).';
                return {
                    content: [{ type: "text", text }],
                    structuredContent: { kind: "parent-unavailable", text },
                    details: undefined,
                };
            }
            fileMessages = parentRead.transcript.messages;
            omSessionId = parentRead.transcript.sessionId;
            readCwd = parentRead.transcript.cwd;
        }
    }
    const messages: Array<{ role?: string; content?: unknown }> =
        fileMessages ??
        (params.scope === "all"
            ? targetManager
                  .getEntries()
                  .filter((entry) => entry.type === "message")
                  .map((entry) => entry.message)
            : targetManager.buildSessionProjection().messages);
    const query = (params.query || "").trim();

    // 1. Hex Memory ID lookup (12-char hex)
    if (/^[a-f0-9]{12}$/.test(query)) {
        const state = readPendingState(omSessionId);
        const obs = state.observations.find((o) => o.id === query);
        const ref = state.reflections.find((r) => r.id === query);
        if (obs || ref) {
            const text = obs
                ? `[Observation ${obs.id}] (${new Date(obs.createdAt).toISOString()}):\n${obs.text}`
                : `[Reflection ${ref!.id}] (${new Date(ref!.createdAt).toISOString()}):\n${ref!.text}`;
            return {
                content: [{ type: "text", text }],
                structuredContent: { kind: "memory", text, id: query },
                details: undefined,
            };
        }
    }

    // 2. Touched files aggregation (mode: "touched")
    if (params.mode === "touched") {
        const touched = collectTouchedFiles(messages, readCwd);
        const text =
            touched.length > 0
                ? `Files touched in session (${touched.length}):\n${touched.map((f) => `- ${f}`).join("\n")}`
                : "No files touched in session.";
        return {
            content: [{ type: "text", text }],
            structuredContent: { kind: "touched", text, files: touched },
            details: undefined,
        };
    }

    // 3. Entry drill-down (#N:text, #N:file or #N:<path>), optionally windowed
    const drillDownMatch = query.match(/^#(\d+):(.+)$/);
    if (drillDownMatch) {
        const idx = Number.parseInt(drillDownMatch[1], 10);
        const drill = parseDrillWindow(drillDownMatch[2].trim());
        const msg = messages[idx];
        if (!msg) {
            const text = `Entry #${idx} not found.`;
            return {
                content: [{ type: "text", text }],
                structuredContent: { kind: "missing", text, entry: idx },
                details: undefined,
            };
        }
        const continueHint = `#${idx}:${drill.selector}`;
        if (drill.selector.startsWith("text")) {
            const body = contentText(msg.content as string | readonly TextContent[]);
            const text = windowPayload(body, drill, continueHint, maxChars);
            return {
                content: [{ type: "text", text }],
                structuredContent: { kind: "entry-text", text, entry: idx },
                details: undefined,
            };
        }
        if (Array.isArray(msg.content)) {
            const callArgs = (b: unknown): Record<string, unknown> | undefined =>
                (b as { arguments?: Record<string, unknown> }).arguments;
            const tc = msg.content.find((b) => {
                const args = callArgs(b);
                if (!args) return false;
                const p = String(args.path || args.file || args.filePath || "");
                if (!p) return false;
                return drill.selector === "file" ? true : p.includes(drill.selector);
            });
            if (tc) {
                const body = JSON.stringify(tc, null, 2);
                const text = windowPayload(body, drill, continueHint, maxChars);
                return {
                    content: [{ type: "text", text }],
                    structuredContent: { kind: "entry-payload", text, entry: idx },
                    details: undefined,
                };
            }
        }
    }

    // 4. Standalone Expand parameter
    if (params.expand && params.expand.length > 0) {
        const expandedEntries = params.expand.map((idx) => {
            const msg = messages[idx];
            return msg
                ? `[#${idx} ${msg.role || "unknown"}]:\n${JSON.stringify(msg, null, 2)}`
                : `[#${idx}]: not found`;
        });
        const text = truncateChars(expandedEntries.join("\n\n---\n\n"), maxChars);
        return {
            content: [{ type: "text", text }],
            structuredContent: { kind: "expand", text, entries: params.expand },
            details: undefined,
        };
    }

    if (!query) {
        const text = `Session contains ${messages.length} messages. Specify a query or #N index to inspect.`;
        return {
            content: [{ type: "text", text }],
            structuredContent: { kind: "session", text, messages: messages.length },
            details: undefined,
        };
    }

    // 5. Simple index lookup (#N)
    const indexMatch = query.match(/^#(\d+)$/);
    if (indexMatch) {
        const targetIdx = Number.parseInt(indexMatch[1], 10);
        const targetMsg = messages[targetIdx];
        if (!targetMsg) {
            const text = `Entry #${targetIdx} not found in session.`;
            return {
                content: [{ type: "text", text }],
                structuredContent: { kind: "missing", text, entry: targetIdx },
                details: undefined,
            };
        }
        const serialized = JSON.stringify(targetMsg, null, 2);
        const text =
            truncateChars(serialized, maxChars) +
            (serialized.length > maxChars ? "\n... (truncated)" : "");
        return {
            content: [{ type: "text", text }],
            structuredContent: { kind: "entry", text, entry: targetIdx },
            details: undefined,
        };
    }

    // 6. Paginated keyword/regex search with mode filter
    // Text a message contributes to a search: its text blocks plus, for
    // mode:"file", the JSON of its tool-call arguments (where write/edit
    // file content lives).
    const messageSearchText = (m: { content?: unknown }, includeToolArgs: boolean): string =>
        Array.isArray(m.content)
            ? m.content
                  .map((c) => {
                      const block = c as {
                          type?: string;
                          text?: string;
                          arguments?: unknown;
                      };
                      if (includeToolArgs && block?.type === "toolCall" && block.arguments) {
                          return JSON.stringify(block.arguments);
                      }
                      return block?.text || "";
                  })
                  .join(" ")
            : String(m.content || "");

    // mode:"file" only searches messages that carry tool-call payloads.
    const candidateMessages = messages
        .map((m, idx) => ({ m, idx }))
        .filter(
            ({ m }) =>
                params.mode !== "file" ||
                (Array.isArray(m.content) &&
                    m.content.some((b) => (b as { type?: string })?.type === "toolCall")),
        );

    const regex = safeRegex(query);
    const matched: Array<{ index: number; role: string; text: string }> = [];
    for (const { m, idx } of candidateMessages) {
        const text = messageSearchText(m, params.mode === "file");
        if (regex.test(text)) {
            matched.push({ index: idx, role: m.role || "unknown", text: truncateChars(text, 200) });
        }
    }
    const hits = matched.map((hit) => `[#${hit.index} ${hit.role}]: ${hit.text}...`);

    const pageSize = 5;
    const page = Math.max(1, params.page || 1);
    const totalPages = Math.max(1, Math.ceil(hits.length / pageSize));
    const pageHits = hits.slice((page - 1) * pageSize, page * pageSize);
    const pageMatches = matched
        .slice((page - 1) * pageSize, page * pageSize)
        .map(({ index, role, text }) => ({ index, role, preview: text }));
    const outputHeader = `Matches for "${query}" (page ${page}/${totalPages}, total ${hits.length}):\n\n`;
    const output =
        hits.length > 0
            ? outputHeader + pageHits.join("\n\n")
            : `No matches found for query "${query}".`;
    const text =
        truncateChars(output, maxChars) + (output.length > maxChars ? "\n... (truncated)" : "");

    return {
        content: [{ type: "text", text }],
        structuredContent: {
            kind: "search",
            text,
            page,
            totalPages,
            total: hits.length,
            matches: pageMatches,
        },
        details: undefined,
    };
}
