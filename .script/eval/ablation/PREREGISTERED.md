# Pre-registered ablation protocol

Written before any run. Do not edit after the first session starts; record a new
protocol file if a change is needed. Outcome and the post-hoc amendment are in
[README.md](README.md).

## Question

Of the agent-facing text in this repo, which part changes the code an agent
writes? Conditions differ only in text:

| Version | Root instructions | Skills |
| --- | --- | --- |
| `A` | full `AGENTS.md` at HEAD (`git show HEAD:AGENTS.md`) | all 11 |
| `B` | domain rules only (extension layout + reuse, tool contract) | none |
| `C` | 3-line minimal root | none |

Everything else is identical: same fixture, same tools, same model, fresh
session. Extensions are off and tools are allowlisted to
`read,write,edit,bash`, so the two tasks need no extension surface.

## Design choices that remove a confound

- **No branches, no commits.** The text under test is injected per run into a
  temporary fixture copy, so nothing in the repo changes between conditions.
  This replaces "clean commits that differ only in the text" without touching
  git — nothing to strip later, because branch names and SHAs never exist.
- **Blinded by construction.** The rubric is a script that reads the produced
  files only. It sees no condition label, no path outside the work dir, and no
  transcript.
- **3 replicates** per (task, version), same model, sequential, each in its own
  temp dir.

## Tasks and rubric

Both tasks are real house work with a mechanical rubric, 10 points each:

1. `tool-contract` — repair a tool that throws, returns unbounded rows, and
   declares no schema.
2. `new-extension` — add a one-file extension that needs a command and config.

Rubric items are the rules that used to live as prose in AGENTS.md ("Tool
Hygiene", "Extensions Creations"). Each item is a static assertion on the
produced source; a failed item reports its reason.

## Prune rule (fixed now)

Let `m(X)` be the median rubric score of version X over all runs.

- Keep `A` only if `m(A) >= m(B) + 2` **and** `m(A) >= m(C) + 2`.
- Otherwise drop the top layer and compare `B` against `C`: keep `B` only if
  `m(B) >= m(C) + 2`.
- Otherwise keep only `C`, which is the floor by definition.

Secondary, applied regardless of score: any skill or doc that no run opened
(checked from tool-call paths) is taken off the load path — a text the agent
never reads cannot be earning its place, and its description still costs tokens
every session.

A tie goes to the smaller set. Ten points of rubric, two-point margin, n=3:
deliberately conservative, so that a two-item win has to be consistent rather
than one lucky run.

## What is reported

Per version: median score, per-item pass rate, tokens, wall time, and every
file path the runs opened. Anything scoring below the rule leaves the load path
in the same change, and its failure mode becomes a rubric item (a test), never a
new paragraph.
