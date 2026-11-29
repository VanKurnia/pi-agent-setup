// Parser invariants for `git status --porcelain=2 --branch` output.
// The parser is the extension's only hand-written boundary, so every branch
// that can move a footer icon is pinned here against real porcelain shapes.
import assert from "node:assert/strict";
import { createTestJiti, importProd } from "../subagent/helpers.mjs";

const jiti = await createTestJiti();
const { emptyGitStatus, parseGitStatusPorcelain } = await importProd(
    jiti,
    "agent/extensions/zentui/format.ts",
);

// --- clean branch, ahead of origin ----------------------------------------
const ahead = parseGitStatusPorcelain(
    [
        "# branch.oid 4f1c2ab",
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +3 -0",
    ].join("\n"),
);
assert.deepEqual(
    { ...ahead },
    { ...emptyGitStatus(), branch: "main", ahead: 3, behind: 0 },
    "an ahead branch reports only ahead",
);
assert.equal(ahead.dirty, false, "header lines alone are not a dirty worktree");

// --- diverged -------------------------------------------------------------
const diverged = parseGitStatusPorcelain(["# branch.head feat/x", "# branch.ab +2 -5"].join("\n"));
assert.equal(diverged.ahead, 2, "diverged reports ahead");
assert.equal(diverged.behind, 5, "diverged reports behind");

// --- detached head keeps no branch name ----------------------------------
const detached = parseGitStatusPorcelain(["# branch.head (detached)"].join("\n"));
assert.equal(detached.branch, undefined, "a detached head has no branch label");

// --- one line per status class -------------------------------------------
const mixed = parseGitStatusPorcelain(
    [
        "# branch.head main",
        "? new-file.txt",
        "u UU conflict.txt",
        "1 .M worktree-modified.txt",
        "1 M. index-modified.txt",
        "1 D. staged-delete.txt",
        "1 .D worktree-delete.txt",
        "2 R. old.txt\tnew.txt",
        "1 T. typechange.txt",
    ].join("\n"),
);
assert.deepEqual(
    {
        untracked: mixed.untracked,
        conflicted: mixed.conflicted,
        modified: mixed.modified,
        staged: mixed.staged,
        deleted: mixed.deleted,
        renamed: mixed.renamed,
        typechanged: mixed.typechanged,
        dirty: mixed.dirty,
    },
    {
        untracked: 1,
        conflicted: 1,
        modified: 1,
        staged: 1,
        // 1 D. (index) and 1 .D (worktree) both count as deleted.
        deleted: 2,
        renamed: 1,
        // `1 T.` reports an index-side typechange.
        typechanged: 1,
        dirty: true,
    },
    "each status class increments exactly its own counter",
);

// `2 ` rename lines re-use the X column, so the second file path must not leak
// into the counts of the following line.
assert.equal(mixed.renamed, 1, "a rename counts once");

// --- CRLF and empty output ------------------------------------------------
assert.deepEqual(
    { ...parseGitStatusPorcelain("") },
    { ...emptyGitStatus() },
    "empty porcelain output yields the empty summary",
);
assert.equal(
    parseGitStatusPorcelain("# branch.head main\r\n1 .M a.txt\r\n").modified,
    1,
    "CRLF output parses identically",
);

// --- typechange is reported for both columns -----------------------------
const typechanged = parseGitStatusPorcelain(["1 T. a", "1 .T b"].join("\n"));
assert.equal(typechanged.typechanged, 2, "typechange counts in either column");

console.log("git-status: OK");
