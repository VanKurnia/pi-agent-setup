import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createToolResultComponent } from "../shared/markdown.ts";

export default function dbViewerExtension(pi: ExtensionAPI) {
    // Injected once per session (plus branch-dedup for /reload + resume).
    let hasInjectedDbConnections = false;

    pi.on("session_start", async () => {
        hasInjectedDbConnections = false;
    });

    pi.on("before_agent_start", async (event, ctx) => {
        // A run started by pi.sendMessage(..., { triggerTurn: true }) is not a user prompt.
        if (event.messageType !== "user") return;
        if (hasInjectedDbConnections) return;
        const alreadyInjected = ctx.sessionManager
            .getBranch()
            .some(
                (entry) =>
                    entry.type === "custom_message" && entry.customType === "db-viewer-connections",
            );
        if (alreadyInjected) {
            hasInjectedDbConnections = true;
            return;
        }
        const lines = await (await import("./tools.ts")).buildConnectionContext(ctx);
        if (!lines) return;
        hasInjectedDbConnections = true;
        return {
            message: {
                customType: "db-viewer-connections",
                content: lines.join("\n"),
                display: false,
            },
        };
    });
    // Tool 1: SQLite Query Executor
    pi.registerTool({
        name: "query_sqlite",
        label: "Query SQLite",
        description: "Run a read-only SQL query on a SQLite database file.",
        annotations: {
            readOnlyHint: true,
            idempotentHint: true,
        },
        promptSnippet: "Query a SQLite database file",
        promptGuidelines: [
            "query_sqlite: maxRows truncates silently — raise it before concluding a table is short; writes are blocked, only SELECT/SHOW/DESCRIBE/EXPLAIN/PRAGMA/USE/WITH run.",
        ],
        parameters: Type.Object({
            dbPath: Type.Optional(
                Type.String({
                    description:
                        "Omit to use closest-dir default from db-config.json; pass a connection name, path, or full URI to override.",
                }),
            ),
            query: Type.String({ description: "SQL query to execute" }),
            maxRows: Type.Optional(
                Type.Number({ description: "Maximum rows to return (default 200, 1-1000)" }),
            ),
        }),
        outputSchema: Type.Object({
            rowCount: Type.Number({ description: "Total rows returned before truncation" }),
            rows: Type.Array(Type.Record(Type.String(), Type.Any()), {
                description: "Result rows, JSON-encoded",
            }),
            reason: Type.Optional(
                StringEnum(["blocked", "unknown-connection", "driver-error"] as const, {
                    description: "Why the query did not run; absent on success",
                }),
            ),
            message: Type.Optional(
                Type.String({ description: "Driver or guard message; absent on success" }),
            ),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tools = await import("./tools.ts");
            return tools.runSqliteQuery(params, ctx);
        },
        renderResult(result, options, _theme, context) {
            return createToolResultComponent(result, options, context);
        },
    });

    // Tool 2: MySQL Query Executor
    pi.registerTool({
        name: "query_mysql",
        label: "Query MySQL",
        description: "Run a read-only SQL query on a MySQL database.",
        annotations: {
            readOnlyHint: true,
            idempotentHint: true,
        },
        promptSnippet: "Query a MySQL database",
        promptGuidelines: [
            "query_mysql: maxRows truncates silently — raise it before concluding a table is short; writes are blocked, only SELECT/SHOW/DESCRIBE/EXPLAIN/PRAGMA/USE/WITH run.",
        ],
        parameters: Type.Object({
            connectionString: Type.Optional(
                Type.String({
                    description:
                        "Omit to use closest-dir default from db-config.json; pass a connection name, path, or full URI to override.",
                }),
            ),
            query: Type.String({ description: "SQL query to execute" }),
            maxRows: Type.Optional(
                Type.Number({ description: "Maximum rows to return (default 200, 1-1000)" }),
            ),
        }),
        outputSchema: Type.Object({
            rowCount: Type.Number({ description: "Total rows returned before truncation" }),
            rows: Type.Array(Type.Record(Type.String(), Type.Any()), {
                description: "Result rows, JSON-encoded",
            }),
            reason: Type.Optional(
                StringEnum(
                    ["blocked", "unknown-connection", "driver-missing", "driver-error"] as const,
                    { description: "Why the query did not run; absent on success" },
                ),
            ),
            message: Type.Optional(
                Type.String({ description: "Driver or guard message; absent on success" }),
            ),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tools = await import("./tools.ts");
            return tools.runMysqlQuery(params, ctx);
        },
        renderResult(result, options, _theme, context) {
            return createToolResultComponent(result, options, context);
        },
    });

    // Tool 3: DB connectivity probe (model-callable; models cannot call slash-commands)
    pi.registerTool({
        name: "db_status",
        label: "DB Status",
        description:
            "Probe the closest-dir default databases and report reachability and latency per driver.",
        annotations: {
            readOnlyHint: true,
            idempotentHint: true,
        },
        promptSnippet: "Check whether the default SQLite/MySQL connections are reachable",
        parameters: Type.Object({
            driver: Type.Optional(
                Type.Union([Type.Literal("sqlite"), Type.Literal("mysql")], {
                    description: "Only probe this driver; omit to probe both.",
                }),
            ),
        }),
        outputSchema: Type.Object({
            cwd: Type.String({ description: "Directory the defaults were resolved for" }),
            matches: Type.Array(
                Type.Object({
                    driver: Type.String({ description: "Driver probed" }),
                    name: Type.String({ description: "Matched connection name" }),
                    directory: Type.String({
                        description: "Config directory the match was resolved from",
                    }),
                    default: Type.Optional(
                        Type.Boolean({ description: "True when the match is a default entry" }),
                    ),
                    ok: Type.Boolean({ description: "Whether SELECT 1 AS ping succeeded" }),
                    latencyMs: Type.Number({ description: "Probe round-trip time in ms" }),
                    error: Type.Optional(
                        Type.String({ description: "Sanitized driver error when ok is false" }),
                    ),
                }),
                { description: "Per-driver probe results for the closest-dir matches" },
            ),
            connections: Type.Array(Type.String(), {
                description: "All configured connection names",
            }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tools = await import("./tools.ts");
            return tools.readDbStatus(params, ctx);
        },
        renderResult(result, options, _theme, context) {
            return createToolResultComponent(result, options, context);
        },
    });

    // Tool 4: save a connection entry (first write path — destructive by design).
    pi.registerTool({
        name: "db_save",
        label: "DB Save",
        description: "Save a database connection for a working directory to db-config.json.",
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
        },
        promptSnippet: "Save a DB connection for this directory",
        promptGuidelines: [
            "db_save: probes first — unreachable credentials are rejected, never stored.",
            "db_save: if the result says covered-by-parent, use the parent entry — do not re-save.",
        ],
        parameters: Type.Object({
            name: Type.String({
                description: "Connection name, unique case-insensitive.",
            }),
            driver: Type.Union([Type.Literal("sqlite"), Type.Literal("mysql")]),
            connection: Type.String({
                description: "File path (sqlite) or full URI (mysql).",
            }),
            directory: Type.Optional(
                Type.String({
                    description: "Working directory to save for; defaults to cwd.",
                }),
            ),
            overwrite: Type.Optional(
                Type.Boolean({
                    description: "Replace the entry when name already exists; default false.",
                }),
            ),
        }),
        outputSchema: Type.Object({
            saved: Type.Boolean({
                description: "Whether the entry was written to db-config.json",
            }),
            name: Type.String({ description: "Requested connection name" }),
            reason: Type.Optional(
                Type.Union(
                    [
                        Type.Literal("covered-by-parent"),
                        Type.Literal("probe-failed"),
                        Type.Literal("saved"),
                        Type.Literal("name-exists"),
                    ],
                    { description: "Save outcome" },
                ),
            ),
            parent: Type.Optional(
                Type.String({ description: "Covering parent entry name, when any" }),
            ),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tools = await import("./tools.ts");
            return tools.saveDbConnection(params, ctx);
        },
        renderResult(result, options, _theme, context) {
            return createToolResultComponent(result, options, context);
        },
    });

    // Command: /db-status — thin notify-only wrapper over the same probe helper.
    // Read-only, masked output always (never prints full URIs/passwords).
    pi.registerCommand("db-status", {
        description: "Check database connectivity for the closest-dir defaults.",
        handler: async (args, ctx) => {
            const tools = await import("./tools.ts");
            return tools.runDbStatusCommand(args, ctx);
        },
    });

    // Command: /sqlite-schema — inspect a local SQLite database
    pi.registerCommand("sqlite-schema", {
        description: "Inspect schema of a SQLite database",
        handler: async (args, ctx) => {
            const tools = await import("./tools.ts");
            return tools.runSqliteSchemaCommand(args, ctx);
        },
    });

    // Command: /mysql-schema — inspect a MySQL database
    pi.registerCommand("mysql-schema", {
        description: "Inspect schema of a MySQL database",
        handler: async (args, ctx) => {
            const tools = await import("./tools.ts");
            return tools.runMysqlSchemaCommand(args, ctx);
        },
    });
}
