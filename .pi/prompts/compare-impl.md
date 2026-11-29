---
description: Compare our implementation against another implementation's source, list the features actually needed, and port only the minimal ones worth having
argument-hint: "<ours> vs <theirs: path, repo, or URL>"
---

# Compare ${1:-our implementation} against ${2:-the reference}

Read both in full before judging: ours, theirs, and every call site of ours that
a port would touch. Their code is evidence, not a template. The house rules that
bound what you may take are in @AGENTS.md (Extensions Creations) and
@agent/prompts/simplify-changes.md.

For pi APIs, read the declarations in `node_modules/@earendil-works/pi-*` and
the docs in `node_modules/@earendil-works/pi-coding-agent/docs` before borrowing
a pattern: their repo is not the API's truth and ours is not either.

## Harvest list

One line per difference, each with a verdict:

- **adopt** — needed now, and theirs is smaller than what we have
- **steal idea** — the trick is worth having, their code is not
- **skip** — no current caller needs it, or it costs more than the gap it closes

Name what theirs does, what ours does, and the smallest shape it would take in
our code. Skip is the default verdict: a feature no existing call site or
requirement asks for stays out, however neat it looks.

## What to port

- Write it in our shape: our names, types, error handling, and layer.
- Reuse `agent/extensions/shared/` or an existing helper before adding
  anything, and reuse an existing extension before adding a mechanism.
- Take the behavior, never the file: no vendored copy, no abstraction that
  exists only because their structure had it.
- One ported difference per change, each behavior-preserving on its own.
- Read the approval gate in simplify-changes.md before a port that changes what
  a person sees, a persisted format, or a public API, and ask first.

If theirs has nothing worth taking, say so plainly and change nothing. A
manufactured port is worse than an empty report.

## Finish

Run whatever validation the touched files require (`npm run check`, and
`node .script/bench-extensions.mjs` for extension boot paths). A change without
a passing check is not finished.

Report:

- the harvest list with verdicts;
- what was ported, and where it replaced ours;
- what was skipped and why;
- the cleverest thing they do that we now do too, or that we do better;
- what the checks printed, and what only a running session can confirm.
