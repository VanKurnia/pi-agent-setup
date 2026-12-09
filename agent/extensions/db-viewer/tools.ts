import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isQuerySafe } from "../shared/query-safe.ts";
import {
    formatRowsToMarkdown,
    getDbStatus,
    maskConnection,
    probeConnection,
    readDbConfig,
    resolveClosestConnection,
    resolveConnectionValue,
    type MysqlFactory,
    writeDbConfig,
} from "../shared/db.ts";
import { normalizeDir } from "../shared/text-format.ts";

/*
 * Everything in this file is reached through `await import("./tools.ts")` in
 * index.ts, so none of it is parsed until a tool call or a slash command needs
 * it. Registration data stays in index.ts; only bodies live here.
 */

function resolveMaxRows(raw: number | undefined): number {
    if (raw === undefined || !Number.isFinite(raw)) return 200;
    return Math.min(1000, Math.max(1, Math.floor(raw)));
}

/**
 * Resolve mysql2/promise's createConnection across ESM/CJS interop shapes.
 * Lives in this extension because bare imports resolve from the importing
 * file, and mysql2 is installed only in this package's node_modules.
 */
async function getMysqlCreateConnection(): Promise<MysqlFactory> {
    const mysql = (await import("mysql2/promise")) as unknown as {
        default?: { createConnection?: MysqlFactory };
        createConnection?: MysqlFactory;
    };
    const create = mysql.default?.createConnection ?? mysql.createConnection;
    if (!create) throw new Error("mysql2/promise does not export createConnection");
    return create;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

/**
 * `structuredContent` is typed as `JsonValue`, and driver rows are not JSON:
 * `SQLOutputValue` admits `bigint` and `Uint8Array`, neither of which is a
 * `JsonValue`, so assigning raw rows fails to typecheck. This converts them.
 *
 * Fidelity notes: `bigint` becomes a decimal string (JSON.stringify throws on
 * BigInt outright, so a replacer is required rather than optional), and BLOB
 * `Uint8Array` becomes an array of byte numbers. `details` still carries the
 * untouched driver rows, so anything needing the original values reads that.
 */
function toJsonRows(rows: readonly unknown[]): JsonValue[] {
    return JSON.parse(
        JSON.stringify(rows, (_key, value) =>
            typeof value === "bigint" ? value.toString() : value,
        ),
    ) as JsonValue[];
}

/** Strip `undefined` optionals so a plain object satisfies the `JsonValue` contract. */
function toJson(value: unknown): JsonValue {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** Shape a driver's rows into the result both query tools return. */
function tabularResult(rows: Record<string, unknown>[], rawMaxRows: number | undefined) {
    const maxRows = resolveMaxRows(rawMaxRows);
    const total = rows.length;
    const displayRows = total > maxRows ? rows.slice(0, maxRows) : rows;
    const notice =
        total > maxRows
            ? `\n\n_…truncated to ${maxRows} of ${total} rows — narrow the query or raise maxRows._`
            : "";
    return {
        content: [{ type: "text" as const, text: formatRowsToMarkdown(displayRows) + notice }],
        structuredContent: { rowCount: total, rows: toJsonRows(displayRows) },
        details: { rowsCount: total, rows: displayRows },
    };
}

/** Error text listing the available connections for `driver`, for unresolved defaults. */
function unknownConnectionError(driver: "sqlite" | "mysql"): string {
    const config = readDbConfig();
    const names = (config?.connections || []).filter((c) => c.driver === driver).map((c) => c.name);
    if (names.length > 0) {
        return (
            `No ${driver} connection found for this directory and no default configured. ` +
            `Available ${driver} connections: ${names.join(", ")}. ` +
            `Pass a connection name, path, or full URI explicitly.`
        );
    }
    return (
        `No ${driver} connections configured in db-config.json. ` +
        `Pass an explicit path/URI or add a connection entry.`
    );
}

/**
 * Resolve a SQLite path to an existing file. A caller-supplied path must also
 * stay inside the project; a configured connection may point anywhere. Never
 * opens a path that does not exist, so no empty database gets created.
 */
function sqliteFile(rawPath: string, cwd: string, allowOutsideProject: boolean): string {
    if (rawPath === ":memory:") return rawPath;
    // Models prefix path arguments with `@`; core's own tools strip it (docs/extensions.md).
    const resolved = resolve(cwd, rawPath.replace(/^@/, ""));
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        throw new Error(`sqlite database not found: ${resolved}`);
    }
    const rel = relative(resolve(cwd), resolved);
    if (!allowOutsideProject && (rel.startsWith("..") || isAbsolute(rel))) {
        throw new Error(
            `sqlite database is outside the project: ${resolved}\n` +
                `Configure it with the db_save tool (or a db-config.json entry) to allow it.`,
        );
    }
    return resolved;
}

export interface QuerySqliteParams {
    dbPath?: string;
    query: string;
    maxRows?: number;
}

export interface QueryMysqlParams {
    connectionString?: string;
    query: string;
    maxRows?: number;
}

export interface DbStatusParams {
    driver?: "sqlite" | "mysql";
}

export interface DbSaveParams {
    name: string;
    driver: "sqlite" | "mysql";
    connection: string;
    directory?: string;
    overwrite?: boolean;
}

/** Body of `query_sqlite`: one guarded read-only SQLite query. */
export async function runSqliteQuery(
    params: QuerySqliteParams,
    ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
    const safety = isQuerySafe(params.query);
    if (!safety.safe) {
        return {
            content: [{ type: "text", text: `Blocked: ${safety.reason}` }],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "blocked",
                message: String(safety.reason),
            },
            details: {},
        };
    }
    const resolved = resolveConnectionValue(params.dbPath, ctx.cwd, "sqlite");
    if (!resolved) {
        return {
            content: [{ type: "text", text: unknownConnectionError("sqlite") }],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "unknown-connection",
                message: unknownConnectionError("sqlite"),
            },
            details: {},
        };
    }
    const dbPath =
        "passthrough" in resolved
            ? sqliteFile(resolved.passthrough, ctx.cwd, false)
            : sqliteFile(resolved.connection, ctx.cwd, true);

    let db: DatabaseSync | null = null;
    try {
        db = new DatabaseSync(dbPath);
        db.exec("PRAGMA query_only = ON");
        return tabularResult(db.prepare(params.query).all(), params.maxRows);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            content: [{ type: "text", text: `SQLite Error: ${message}` }],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "driver-error",
                message,
            },
            details: {},
        };
    } finally {
        try {
            db?.close();
        } catch {}
    }
}

/** Body of `query_mysql`: one guarded read-only MySQL query. */
export async function runMysqlQuery(
    params: QueryMysqlParams,
    ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
    const safety = isQuerySafe(params.query);
    if (!safety.safe) {
        return {
            content: [{ type: "text", text: `Blocked: ${safety.reason}` }],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "blocked",
                message: String(safety.reason),
            },
            details: {},
        };
    }
    const resolved = resolveConnectionValue(params.connectionString, ctx.cwd, "mysql");
    if (!resolved) {
        return {
            content: [{ type: "text", text: unknownConnectionError("mysql") }],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "unknown-connection",
                message: unknownConnectionError("mysql"),
            },
            details: {},
        };
    }
    const connectionString = "passthrough" in resolved ? resolved.passthrough : resolved.connection;

    let createConnection: Awaited<ReturnType<typeof getMysqlCreateConnection>>;
    try {
        createConnection = await getMysqlCreateConnection();
    } catch (e: any) {
        return {
            content: [
                {
                    type: "text",
                    text: `Error loading mysql2: ${e.message}. Make sure npm dependencies are installed in the db-viewer extension directory.`,
                },
            ],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "driver-missing",
                message: `Error loading mysql2: ${e.message}`,
            },
            details: {},
        };
    }

    let connection;
    try {
        connection = await createConnection(connectionString);
        await connection.execute("SET SESSION TRANSACTION READ ONLY");
        const [rows] = await connection.execute(params.query);
        const rowsArray = Array.isArray(rows) ? rows : [rows];
        return tabularResult(rowsArray as Record<string, unknown>[], params.maxRows);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            content: [{ type: "text", text: `MySQL Error: ${message}` }],
            isError: true,
            structuredContent: {
                rowCount: 0,
                rows: [],
                reason: "driver-error",
                message,
            },
            details: {},
        };
    } finally {
        try {
            await connection?.end();
        } catch {}
    }
}

/** Body of `db_status`: probe the closest-dir defaults. */
export async function readDbStatus(
    params: DbStatusParams,
    ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
    const status = await getDbStatus(ctx.cwd, params.driver, getMysqlCreateConnection);
    const structuredContent = toJson({
        cwd: status.cwd,
        matches: status.matches,
        connections: status.connections,
    });
    return {
        content: [{ type: "text", text: status.text }],
        structuredContent,
        details: { matches: status.matches },
    };
}

/** Body of `db_save`: validate, probe, then write one connection entry. */
export async function saveDbConnection(
    params: DbSaveParams,
    ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
    // 1. Validate params + normalize directory.
    const name = params.name.trim();
    const connection = params.connection.trim();
    const driver = params.driver;
    const fail = (text: string, result: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text }],
        isError: true as const,
        structuredContent: toJson(result),
        details: { saved: false, name },
    });
    if (!name) return fail("Name must not be empty.", { saved: false, name });
    if (!connection) return fail("Connection must not be empty.", { saved: false, name });
    if (params.directory !== undefined && params.directory.trim() === "")
        return fail("Directory must not be empty; omit to use cwd.", {
            saved: false,
            name,
        });
    const directory = resolve(params.directory ?? ctx.cwd);
    // 2. Read config (missing file starts empty; written on successful save).
    const existing = readDbConfig();
    const config = existing ?? { connections: [] };
    if (!Array.isArray(config.connections)) config.connections = [];
    const overwrite = params.overwrite ?? false;
    const existingIndex = config.connections.findIndex(
        (c) => c.name.toLowerCase() === name.toLowerCase(),
    );
    if (existingIndex >= 0 && !overwrite) {
        const names = config.connections.map((c) => c.name).join(", ");
        return fail(
            `Name '${name}' already exists (name-exists). Existing: ${names}. Re-run with overwrite:true to replace. Not saved.`,
            { saved: false, name, reason: "name-exists" },
        );
    }
    // 3. Parent-dedup: exclude the entry being saved itself by name so an
    // update of its own entry never counts as "redundant against itself".
    const rawParent = resolveClosestConnection(directory, driver);
    const parent =
        rawParent && rawParent.name.toLowerCase() !== name.toLowerCase() ? rawParent : undefined;
    if (parent) {
        const same =
            driver === "sqlite"
                ? normalizeDir(resolve(parent.connection)) === normalizeDir(resolve(connection))
                : parent.connection === connection;
        if (same) {
            const text = `Already covered by '${parent.name}' (${parent.directory}) — not saved.`;
            const structuredContent = toJson({
                saved: false,
                name,
                reason: "covered-by-parent",
                parent: parent.name,
            });
            return {
                content: [{ type: "text" as const, text }],
                structuredContent,
                details: { saved: false, name, parent: parent.name },
            };
        }
    }
    // 4. Mandatory probe gate: reuse probeConnection with the unsaved values.
    // No bypass flag — a failed probe rejects the save.
    const probe = await probeConnection(
        { name, driver, directory, connection },
        getMysqlCreateConnection,
    );
    if (!probe.ok) {
        return fail(`Probe failed for '${name}': ${probe.error ?? "unreachable"}. Not saved.`, {
            saved: false,
            name,
            reason: "probe-failed",
            ...(parent ? { parent: parent.name } : {}),
        });
    }
    // 5. Insert or named-replace on overwrite (overwrite is true whenever
    // the name exists — step 2 returned otherwise). Never touches
    // `default` flags: new entries omit it, overwrites preserve the rest.
    if (existingIndex >= 0) {
        config.connections[existingIndex] = {
            ...config.connections[existingIndex],
            name,
            driver,
            directory,
            connection,
        };
    } else {
        config.connections.push({ name, driver, directory, connection });
    }
    writeDbConfig(config);
    const masked = maskConnection(connection);
    const parentNote = parent
        ? `Parent: '${parent.name}' (${parent.directory}) also covers this directory with a different connection.`
        : "New root (no covering parent).";
    const text = `Saved '${name}' (${driver}) for ${directory} — connection ${masked}. ${parentNote}`;
    const structuredContent = toJson({
        saved: true,
        name,
        reason: "saved",
        ...(parent ? { parent: parent.name } : {}),
    });
    return {
        content: [{ type: "text" as const, text }],
        structuredContent,
        details: {
            saved: true,
            name,
            ...(parent ? { parent: parent.name } : {}),
        },
    };
}

/** Connection lines for the once-per-session context message; undefined when there is none. */
export async function buildConnectionContext(ctx: ExtensionContext): Promise<string[] | undefined> {
    const cwd = ctx.cwd;
    const config = readDbConfig();
    if (!config || (config.connections || []).length === 0) return;
    const sqlite = resolveClosestConnection(cwd, "sqlite");
    const mysql = resolveClosestConnection(cwd, "mysql");
    if (!sqlite && !mysql) return;
    const lines = [
        "## Database connections (closest-dir defaults from db-config.json — omit dbPath/connectionString to use the default, or pass an explicit value to override)",
    ];
    const shown = new Set<string>();
    for (const match of [mysql, sqlite]) {
        if (!match || shown.has(match.name)) continue;
        shown.add(match.name);
        lines.push(
            `• ${match.name} (${match.driver}) — ${match.directory}${match.default ? " [default]" : ""} ← closest for this directory`,
        );
        lines.push(`  connection: ${match.connection}`);
    }
    for (const c of config.connections) {
        if (lines.length >= 14) break;
        if (shown.has(c.name)) continue;
        shown.add(c.name);
        lines.push(`• ${c.name} (${c.driver}) — ${c.directory}${c.default ? " [default]" : ""}`);
    }
    if (shown.size < config.connections.length) {
        lines.push(`…and ${config.connections.length - shown.size} more`);
    }
    return lines;
}

/** Body of `/db-status`. */
export async function runDbStatusCommand(args: string, ctx: ExtensionContext): Promise<void> {
    const raw = args?.trim().toLowerCase();
    const driver = raw === "sqlite" || raw === "mysql" ? raw : undefined;
    if (raw && !driver) {
        ctx.ui.notify("Usage: /db-status [sqlite|mysql]", "error");
        return;
    }
    const status = await getDbStatus(ctx.cwd, driver, getMysqlCreateConnection);
    ctx.ui.notify(status.text, "info");
}

/** Body of `/sqlite-schema`. */
export async function runSqliteSchemaCommand(args: string, ctx: ExtensionContext): Promise<void> {
    const dbPath = args?.trim();
    if (!dbPath) {
        ctx.ui.notify("Usage: /sqlite-schema <path-to-db>", "error");
        return;
    }

    let db: DatabaseSync | null = null;
    try {
        db = new DatabaseSync(dbPath);
        db.exec("PRAGMA query_only = ON");
        const tablesStatement = db.prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        );
        const tables = tablesStatement.all() as { name: string }[];

        if (tables.length === 0) {
            ctx.ui.notify("No user tables found", "info");
            return;
        }

        let schemaReport = `Tables in ${dbPath}:\n\n`;
        for (const table of tables) {
            schemaReport += `Table: ${table.name}\n`;
            const safeName = table.name.replace(/`/g, "``");
            const pragmaStmt = db.prepare(`PRAGMA table_info(\`${safeName}\`)`);
            const columns = pragmaStmt.all() as {
                name: string;
                type: string;
                notnull: number;
                pk: number;
            }[];

            for (const col of columns) {
                const pkMarker = col.pk ? " [PK]" : "";
                const nullMarker = col.notnull ? " NOT NULL" : "";
                schemaReport += `  - ${col.name} (${col.type})${pkMarker}${nullMarker}\n`;
            }
            schemaReport += "\n";
        }

        ctx.ui.setEditorText(schemaReport);
        ctx.ui.notify("SQLite Schema loaded to editor", "info");
    } catch (error: any) {
        ctx.ui.notify(`SQLite Error: ${error.message}`, "error");
    } finally {
        if (db) {
            try {
                db.close();
            } catch (e) {}
        }
    }
}

/** Body of `/mysql-schema`. */
export async function runMysqlSchemaCommand(args: string, ctx: ExtensionContext): Promise<void> {
    const connectionString = args?.trim();
    if (!connectionString) {
        ctx.ui.notify("Usage: /mysql-schema <connection-uri>", "error");
        return;
    }

    let createConnection: Awaited<ReturnType<typeof getMysqlCreateConnection>>;
    try {
        createConnection = await getMysqlCreateConnection();
    } catch (e: any) {
        ctx.ui.notify(`mysql2 error: ${e.message}`, "error");
        return;
    }

    let connection;
    try {
        connection = await createConnection(connectionString);
        await connection.execute("SET SESSION TRANSACTION READ ONLY");
        const [tablesRows] = await connection.execute("SHOW TABLES");
        const tables = tablesRows as any[];

        if (tables.length === 0) {
            ctx.ui.notify("No tables found", "info");
            return;
        }

        const tableKey = Object.keys(tables[0])[0];

        let schemaReport = `Tables in MySQL database:\n\n`;
        for (const tableRow of tables) {
            const tableName = tableRow[tableKey];
            schemaReport += `Table: ${tableName}\n`;

            const safeName = tableName.replace(/`/g, "``");
            const [columnsRows] = await connection.execute(`DESCRIBE \`${safeName}\``);
            const columns = columnsRows as any[];

            for (const col of columns) {
                const pkMarker = col.Key === "PRI" ? " [PK]" : "";
                const nullMarker = col.Null === "NO" ? " NOT NULL" : "";
                schemaReport += `  - ${col.Field} (${col.Type})${pkMarker}${nullMarker}\n`;
            }
            schemaReport += "\n";
        }

        ctx.ui.setEditorText(schemaReport);
        ctx.ui.notify("MySQL Schema loaded to editor", "info");
    } catch (error: any) {
        ctx.ui.notify(`MySQL Error: ${error.message}`, "error");
    } finally {
        if (connection) {
            try {
                await connection.end();
            } catch (e) {}
        }
    }
}
