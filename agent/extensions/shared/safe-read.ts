import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

/** Read a text file, returning null on any error (missing, EACCES, etc.). */
export function safeReadText(path: string): string | null {
    try {
        return readFileSync(path, "utf-8");
    } catch {
        return null;
    }
}

/**
 * Bytes from `offset` to end of file as text, or null on any error. Returns "" when the file is
 * shorter than `offset`, so a truncated or rewritten file reads as "nothing appended".
 */
export function safeReadTextFrom(path: string, offset: number): string | null {
    try {
        const { size } = statSync(path);
        if (size <= offset) return "";
        const fd = openSync(path, "r");
        try {
            const buffer = Buffer.allocUnsafe(size - offset);
            const read = readSync(fd, buffer, 0, buffer.length, offset);
            let start = 0;
            // The offset may land inside a multi-byte character: skip that character's
            // continuation bytes so the tail decodes as text instead of opening with U+FFFD.
            while (start < read && ((buffer[start] as number) & 0xc0) === 0x80) start++;
            return buffer.toString("utf8", start, read);
        } finally {
            closeSync(fd);
        }
    } catch {
        return null;
    }
}
