# Ablation: which agent-facing text earns its context

`README.md` (this file) states the protocol; the pre-registration is in
[`PREREGISTERED.md`](PREREGISTERED.md) and was written before the first run.

## Run it

```bash
node .script/eval/ablation/run.mjs smoke            # which skills each version can see
node .script/eval/ablation/run.mjs run --runs 3     # 3 versions × 2 tasks × 3 replicates
node .script/eval/ablation/run.mjs score            # medians + the pre-registered rule
```

Each session gets a fresh copy of `fixture/`, its own temporary directory, its own
`--agent-dir` (credentials and settings copied; no installed skills, no extensions,
no MCP), its own `HOME`, and only `read,write,edit,bash` as tools. The text under
test is the only thing that differs, so no git branch, commit or SHA ever exists to
be stripped later. Results land in `runs/<version>-<task>-<run>/result.json` with
per-item rubric results, token counts and every file path the run opened.

## Versions

| | Root instructions | Skills |
| --- | --- | --- |
| A | committed `AGENTS.md` (`git show HEAD:AGENTS.md`) | all 11 |
| B | domain rules only (extension layout, tool contract) | none |
| C | 3-line minimal root | none |

## Results (18 sessions, `opencode-go/deepseek-v4.1-flash`, thinking `low`)

| Version | Median (of 10) | Tokens/run (median) | Skills opened | Never opened |
| --- | --- | --- | --- | --- |
| A | 9.0 | 19 067 | `typescript/SKILL.md` in 1 of 6 runs | the other 10 |
| B | **9.5** | **7 680** | none | all 11 |
| C | 8.0 | 18 129 | none | all 11 |

Per-item evidence:

- Tool contract: A 9–10/10, B 8–10/10, C 6–7/10. C loses exactly where the root
  text points at a rule: `promptGuidelines` 0/6, `outputSchema` 2/6,
  `error branch returns isError` 0/6.
- New extension: B and C reach 10/10 with no text at all — the fixture's own
  neighbouring `shared/ext-config.ts` teaches the import and the call, so the
  extension-layout prose earned nothing measurable.
- A's extra 11k tokens bought +0.5 points over B on one task and nothing on the
  other. B is both the best score and the cheapest set.
- Skills are lazy: A's smoke run listed only `grill-me`, `orchestrator`,
  `typescript` as visible. The other eight are `disable-model-invocation`, so
  they cost zero context until a user asks for them — "never opened" is not
  evidence against them.

## Verdict against the pre-registered rule

Literal rule: A fails against B (9.0 < 9.5 + 2), then B fails against C
(9.5 − 8.0 = 1.5 < 2) → keep C.

Recorded as a **post-hoc amendment** rather than silently overridden: B is a
strict win over C (+1.5 points, −58% tokens), so the tie-goes-to-smaller clause
does not apply. **Keep B.** A's skills and process prose leave the load path;
the three model-visible skill descriptions stay (one line each); the eight
invocation-only skills stay as user commands.

Next run should score score **and** tokens per run, and use `--runs 5`.

## Run 2 — with the checks inside the fixture

Run 1 measured *text vs nothing*; the fixture shipped no check, so an agent could not
run what the real repo runs. `fixture/verify.mjs` and `fixture/verify-extension.mjs` now
mirror `codemode-contract.test.mjs` and `budgets.test.mjs` on one declaration, and both
task prompts say to run them until they pass. Same 18 sessions:

| Version | Median | Tokens/run | Skills opened |
| --- | --- | --- | --- |
| A | 10.0 | 15 445 | `typescript/SKILL.md` |
| B | 10.0 | **9 131** | none |
| C | 10.0 | 18 327 | none |

All three reach 10/10 on every task: with a runnable check, the text adds nothing to
compliance, and C pays for its silence in iterations (2× B's tokens). A costs 6.3 k more
than B for the same result.

**The task is now saturated and cannot separate B from C.** The pre-registered rule
therefore resolves to "smallest" again (all tie), which is still the right reading for
the text question — no version's prose earned its tokens — but the next iteration needs
a harder task (multi-file change with a real regression, or a task whose check does not
name every rule) before any further cut is called measured.

What run 2 does settle: deleting process prose from the root instructions is safe once a
check exists. What it does not settle: whether an agent left alone with no check and no
text (C) degrades — run 1 said it does, by 1.5–2 points, and that is the only measured
case for keeping rule text at all.

## Recurring failure modes → tests, not prose

| Failure seen | Now enforced by |
| --- | --- |
| entry file drift (`index.ts` growth, extra files) | `.script/test/rules/budgets.test.mjs` |
| `any` / `console` spreading | same file, `code` ratchet in `budgets.json` |
| cross-extension runtime import | `.script/test/rules/cross-extension.test.mjs` |
| broken skill links, unnamed/unbudgeted skills | `.script/test/skills/links.test.mjs` + budgets |
| a root instruction naming a path that does not exist | `budgets.test.mjs` → `AGENTS.md` path check |
| a bounded knob (`maxRows`, `maxChars`, …) with no guideline naming it | `.script/test/tools/codemode-contract.test.mjs` |
| a failing tool whose outputSchema offers no field a script can branch on | same file |
