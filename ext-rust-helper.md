# A Rust helper for this setup — where it could go, and where it can't

Research memo, 2026-12-07, at commit `fd976cb`. Everything below is either measured on this
machine, read out of the repo, or read from the crate's own docs — the source for each claim is
listed at the end. Numbers marked *projected* are not measurements.

---

## 1. The short version

Two surfaces in this setup are plausibly CPU-bound enough to hand to Rust:

| Surface | Verdict |
|---|---|
| HTML → markdown extraction in `smart-web-access` | **Feasible and cheap to try.** Rust already has a mature drop-in: `dom_smoothie` (a port of readability.js) ships its own wasm-bindgen wrapper. No crate to write. But the JS it replaces is only *projected* at ~15–20 ms/page (no harness in this repo measures it; §3.6's 18 ms is a third-party number), so the win is tens of milliseconds, not seconds. |
| `recall` searching the session transcript | **Probably don't.** The Rust `regex` crate cannot reproduce JS `RegExp` semantics, so the swap would either change results or reintroduce a ReDoS surface. The real win there is caching, in TypeScript. |
| Everything in `shared/`, including the ANSI stripper | **No.** One stripper, not several; ~1.5–4.5 µs per line and ~18 ms per 756 KB output, and memoising beats any boundary crossing. Full audit in §7. |
| Startup reads in `blackhole` / `session-mgr` | **No.** 4.6 ms per start and 45 ms once a day — but the audit found the one genuinely heavy read in the repo: `recall`'s parent-transcript fallback, ~0.8–1.4 s on the 141.7 MB transcript. See §8. |

Everything else that looked heavy turned out not to be CPU-bound at all — it is network, model
calls, database drivers, or pi's own TypeScript loader.

---

## 2. What is actually heavy (measured)

Boot bench on this machine, `.script/bench-extensions-pi-bolt.mjs 3` (re-run at time of writing), 17
extension entries; rank order is stable only above ~15 ms and run-to-run spread is ±10%:

| Row | mean ms | median ms | share of extension load |
|---|---|---|---|
| `<jiti loader init, one-time>` | 53 | 52 | 17.0% |
| `<first builtin entry, one-time>` | 49 | 49 | 15.8% |
| `zentui/index.ts` | 28 | 29 | 9.0% |
| `blackhole/index.ts` | 23 | 23 | 7.4% |
| `db-viewer/index.ts` | 18 | 19 | 5.8% |
| `smart-web-access/index.ts` | 18 | 18 | 5.8% |
| `ninerouter.ts` | 11 | 11 | 3.5% |
| `pi-speeed/index.ts` | 10 | 6 | 3.2% |

`@ff-labs/pi-fff` (pure TS, no `.node` payload) measured 31–40 ms across runs — 11.1% in an earlier
run, below the 10 ms cut in the latest — so it belongs in the same band as `zentui`.

Total extension load **median 314 ms**; full boot **median 1003 ms**. Shares are of the *mean* total,
not the median, so they do not sum to 100% against the median column.

That table is the argument against the obvious version of this idea. The cost is jiti transpiling
TypeScript — including for `pi-fff`, which is pure TS with no native payload. Every extension entry
must stay a `.ts` module loaded by pi's loader, so moving logic into Rust removes **no** transpile
time: the entry file still exists and is still parsed. **A Rust helper cannot make this setup boot
faster.**

The per-turn hot path is not it either. `message_update` fires per streamed delta and runs
`liveContext.update()` (`zentui/footer.ts:271`, returns early when tokens are unchanged) and
`speedTracker.recordDelta()` (`pi-speeed/index.ts:483`) — microseconds of arithmetic. Crossing a
process or wasm boundary per delta would cost more than the work.

What is left, and what is not:

| Extension | Real bottleneck | Rust helps? |
|---|---|---|
| `blackhole` | compaction = model call + filesystem (`blackhole/index.ts:59-181`) | No |
| `db-viewer` | sqlite/MySQL driver, already native | No |
| `ninerouter` | network | No |
| `decide` | classifier model call | No |
| `blackhole` token estimation | O(messages) string math, once per settle (`compaction.ts:162-195`) | No — microseconds |
| `smart-web-access` | network + DOM parse + Defuddle extraction | **Maybe** |
| `recall` search | in-process regex over the transcript | **Probably not** |

---

## 3. Candidate 1 — HTML → markdown in `smart-web-access`

### 3.1 What the code does today

`fetch.ts:2` describes the pipeline: *"fetch with TLS fingerprinting → linkedom parse → Defuddle
extract"*. The fetch half is already Rust — `wreq-js` is a napi addon that ships seven platform
binaries (`node_modules/wreq-js/rust/*.node`). The extraction half is JavaScript.

Two things stand out on reading it:

1. **The same document is parsed twice per extraction.** `fetch.ts:1940` and `fetch.ts:1941` both
   call `parseLinkedomHTML(rawBody, finalUrl)` — one document for the X/Twitter 404 detection, one
   for extraction. The body is parsed again at `:1803` and `:1852` on other branches.
2. **linkedom needs shims before Defuddle can read it** — `dom.ts:19-27` patches `styleSheets`,
   `defaultView.getComputedStyle` and `URL` onto the document.

The duplicate parse is free to remove and worth doing whatever happens with Rust.

### 3.2 The swap is structurally easy

The extraction dependency is already injected, so a native fast path needs no signature change:

- `fetch.ts:1564` — `createDefuddleFetch(dependencies: FetchDependencies = runtimeDependencies)`
- `types.ts:153-156` — `FetchDependencies { createSession, defuddle }`
- already stubbed by tests: `.script/test/smart-web-access/pagination.test.mjs:29-32`, `views.test.mjs:191-195`

Adding an optional third dependency and letting Defuddle stay as fallback keeps every existing test
green by construction.

### 3.3 What Rust already has (this is the useful part)

**`dom_smoothie`** — a Rust port that closely follows readability.js. MIT, 4.5 K SLoC, **≈270 k
downloads/month** (crates.io `recent_downloads` 812,554 over its 90-day window), 87 dependent crates
as of writing.

```rust
let mut readability = Readability::new(html, Some(document_url), Some(cfg))?;
let article: Article = readability.parse()?;
```

`Article` exposes exactly the metadata `web_fetch` already returns:
`title, byline, content, text_content, length, excerpt, site_name, dir, lang, published_time,
modified_time, image, favicon, url`.

`Config` maps onto discipline this repo already has:

| Field | Why it matters here |
|---|---|
| `text_mode: Raw \| Formatted \| Markdown` | markdown comes out of `text_content` — no second markdown library |
| `max_elements_to_parse` | native analogue of the `maxChars` bound; upstream errors `TooManyElements` |
| `strict_visibility` | strips screen-reader-only and hidden fallback text (off by default) |
| `n_top_candidates`, `char_threshold`, `min_score_to_adjust` | documented precision/speed tradeoffs; `min_score_to_adjust` 5–10 skips link-density work |
| `candidate_select_mode` | `Readability` (mozilla-compatible) vs their own — keep `Readability` |
| `disable_json_ld` | leave off, or `published_time` / `url` stop populating |

There is also `Readability::extract`, which returns the processed DOM and metadata *without*
building the article strings — the cheapest shape if only DOM access is wanted.

**Dependencies are all pure Rust and thread-free** — `dom_query, flagset, foldhash, gjson,
html-escape, itoa, phf, tendril, thiserror, unicode-segmentation`, plus optional `aho-corasick` and
`serde`. That is why wasm is viable at all.

**wasm is a tested target upstream, not an aspiration:**

- `tests/wasm.rs` — `#![cfg(target_arch = "wasm32")]` with `wasm_bindgen_test`
- `.cargo/config.toml` — `[target.wasm32-unknown-unknown] runner = 'wasm-bindgen-test-runner'`
- `wasm-bindgen-test` is a dev-dependency

### 3.4 The delivery mechanism is already written by upstream

`dom_smoothie`'s repo contains `crates/js` — **`dom-smoothie-js`**, a wasm-bindgen wrapper:

```js
import { Readability } from "dom-smoothie-js";
const article = new Readability(html, documentUrl, cfg).parse();
```

Its `Cargo.toml` is the whole build plan:

```toml
[lib]
crate-type = ["cdylib", "rlib"]

[dependencies]
wasm-bindgen = "0.2.84"
dom_smoothie = { path = "../..", features = ["serde"] }
serde-wasm-bindgen = "0.6.5"
lol_alloc = { version = "0.4.1", optional = true }
console_error_panic_hook = { version = "0.1.7", optional = true }

[package.metadata.wasm-pack.profile.release]
wasm-opt = ['-Oz']
```

The *crate* is `publish = false`, but a JS wrapper **is** published: `dom-smoothie-js@0.16.0` on npm
(MIT, 985 KB unpacked — checked against the registry). It lags the crate (0.16 vs 0.20), so a
`wasm-pack build --release` plus a vendored artifact is still the way to get parity — but it is no
longer the only route. Building is not a design problem either way: allocator, panic hook,
marshalling and the `wasm-opt` preset are all already decided by upstream.

**Size, from published artifacts rather than guesses:** the `lol-html` crate is 715 KB of source
(15 K SLoC), and the lol-html-based npm package `html-rewriter-wasm` unpacks to **967 KB**. Budget
**0.5–1 MB** for the `.wasm`. `wasm-pack` strips debuginfo, `wasm-opt` strips the names section,
and wasm gzips to well under half — for a local file none of that matters, but keep
`console_error_panic_hook` off in release and `lol_alloc` on.

### 3.5 What the mechanism costs, and what it does not

| Option | Artifact | Per-platform matrix | Verdict |
|---|---|---|---|
| **`dom-smoothie-js`** (upstream wasm-bindgen) | one `.wasm` + glue | none | **First choice** |
| Hand-rolled wasm ABI (`alloc`/`extract`/`free`) | one `.wasm` | none | Fallback — but then you own memory ownership, which `html-rewriter-wasm`'s `rewriter.free()` and one-instance-per-transform rules exist to manage |
| napi `.node` addon | native binary | **seven** (the `wreq-js` precedent) | Only if wasm is measurably too slow |
| Spawned sidecar binary | `.exe` | yes — and `*.exe` is in `.gitignore`, so it cannot be committed | Dead on arrival: 20–50 ms spawn on Windows |

Note on Asyncify: `html-rewriter-wasm` needs Binaryen's Asyncify pass *because it supports async
handlers*. Synchronous extraction needs none of that.

### 3.6 Two things to check before believing any speedup

**The ceiling is small.** A 50-page, third-party benchmark of the JS extractors on real pages:
Mozilla Readability **18 ms median per page**, jsdom-backed readability **14 ms warm / 310 ms cold
init**, Trafilatura 85 ms. That is the same order as the code here. So a 3× Rust win saves roughly
**10–15 ms per fetch** — against a `web_fetch` call whose wall clock is dominated by hundreds of
milliseconds of network. It is a real saving for batch use and a rounding error for one page.

This also means the sensible acceptance test is not "is it 3× faster" but "does it save ≥10 ms
absolute per fetch, and what share of end-to-end time is that".

**Markdown quality is unverified.** Upstream ships `.html` and `.txt` fixtures in `test-pages/`, no
markdown fixture, so `TextMode::Markdown` output has not been compared against Defuddle. Before
shipping, diff both on the same pages. If markdown quality falls short, `fast_html2md` (spider-rs,
MIT, lol_html rewriter, used in production by Spider) is the fallback for the markdown step — and
if the DOM walk is the problem, the fallback is *not* `html2md` (**GPL-3.0+**, incompatible with
this repo's MIT `LICENSE`) and *not* `html2md-rs` (self-described as "a pragmatic HTML subset, not
a browser-grade HTML5 parser").

### 3.7 What Rust would *not* replace

Defuddle's site-specific extractors — X/Twitter oEmbed, GitHub and friends — plus `removeImages`
and `includeReplies`. And the X 404 detection at `fetch.ts:1991-2000` depends on Defuddle logging an
`oEmbed request failed: 404` through `console.error`, captured at `:1979-1987`. A Rust fast path must
be **additive with fallback**, never a replacement, and pages routed through Rust must skip that
check rather than fake it.

---

## 4. Candidate 2 — `recall` over the transcript

### 4.1 What the code does

`recall` re-scans the whole transcript on every call — including every page of one query:

- `recall-tool.ts:167-175` builds `messages` from `buildSessionProjection()` — already in memory,
  nothing comes off disk at search time
- `:307-323` `messageSearchText` joins the text blocks per message (and, in `mode: "file"`, the
  JSON of tool-call arguments)
- `:325-332` `candidateMessages` is rebuilt
- `:334` `safeRegex(query)` compiles a fresh `RegExp`
- `:336-340` `regex.test` per message, `truncateChars(text, 200)` per hit
- `:344-348` `page` only slices the result that was just computed

So query page 2 costs exactly as much as page 1.

### 4.2 Why Rust is the wrong fix

**The semantics don't port.** The `regex` crate docs are explicit: it *"lacks several features that
are not known how to implement efficiently. This includes, but is not limited to, look-around and
backreferences"*, in exchange for `O(m·n)` worst-case time. `recall` accepts a raw pattern from the
model, and JS `RegExp` supports both look-around and backreferences — so a Rust scanner either
changes results or needs `fancy-regex`, which reintroduces backtracking, i.e. a ReDoS surface on
model-authored patterns.

**Case-folding differs.** JS's `i` flag and the crate's `(?i)` fold case differently at the edges,
so a query that matches in JS can silently miss in Rust. `safeRegex` (`recall-tool.ts:17-23`) *is*
the current contract.

**The boundary eats the win.** The text is already in JS memory. Any naive design copies megabytes
per query; the only shape that could win is a persistent wasm instance holding the transcript and
returning byte offsets — which means stateful native memory on top of a tool whose current failure
mode is "no matches", plus invalidation on `session_tree`, `session_compact` and projection changes.
And V8's `irregexp` is already native C++ with SIMD literal scanning.

**The cheap fix is the real one.** Cache `messageSearchText` per message object in a `WeakMap`
(messages are immutable once projected, so invalidation is free), compile the regex once per call,
and cache the `matched` array per `(query, mode, sessionId, messages.length)` so pages 2..N don't
rescan. That is a small, testable change with no new mechanism.

If a Rust scanner is ever genuinely wanted, the crates are `regex` (call `is_match`, not `find` —
the docs' "only ask for what you need"), `memchr` for literal substrings with a reusable
`memmem::Finder`, and `aho-corasick` for many patterns at once. But the honest conclusion is that
caching beats all three here.

---

## 5. What to do instead, in order

1. **Remove the duplicate DOM parse** (`fetch.ts:1940-1941`). Free, no mechanism, no approval.
2. **Bound `recall`'s parent-transcript read** by size (§8.4). Removes a possible ~1 s + ~1 GB stall
   from a tool call — the single biggest number in this memo.
3. **`recall` paging cache** (§4.2). Turns "rescan per page" into "scan once".
4. **Fold `pi-speeed` into `zentui`**.
   Removes a whole extension (8 ms import) and one of the two `message_update` listeners, the
   highest-frequency callback in a session.
5. **Memoise `stripAnsi`** on a `Map<string, string>` (§7.4). Beats a Rust port and costs one
   field; the render loop hands over the same lines every frame.
6. **Unify the C1 remap** into one `shared/ansi.ts` — `stripAnsi` and `zentui`'s `normalizeC1Csi`
   already disagree on malformed C1 (§7.4).
7. **Delete dead trees**: `agent/extensions/browser-tools/` and `agent/extensions/pi-cbm/` (only
   `node_modules`, no entry — they never load, yet `npm-ci-all.sh` installs them),
   `agent/extensions/smart-web-access/node_modules/wreq-js.stale/`, and with
   `pi-tool-display/` its duplicate `stripAnsi`.
8. **Only then** consider the extractor: profile one real session (`node --cpu-prof`) and see
   whether extraction clears even 2% of self time. If it doesn't, this whole memo is a "no" with a
   number attached.

---

## 6. If the extractor is attempted

The shape that keeps the blast radius small:

- Vendor `dom-smoothie-js` `pkg/` into `agent/extensions/smart-web-access/rust/`, with a `README.md`
  recording the pinned upstream commit and the exact `wasm-pack` command.
- One loader module, `rust-extract.ts`, imported with `await import()` at first use — never at
  registration. No top-level `WebAssembly.instantiate`.
- Add an optional third member to `FetchDependencies`; when absent, behaviour must be
  byte-identical to today (five existing tests prove it).
- Try the native path first for generic pages; fall through to Defuddle for site-specific URLs,
  `includeReplies`, `removeImages`, or an empty result.
- Set the `Config` knobs explicitly rather than inheriting: `text_mode: Markdown`,
  `candidate_select_mode: Readability`, a finite `max_elements_to_parse`.
- Diff markdown, `title` and metadata against Defuddle on the same pages before enabling it.
- Check the new boot row afterwards: `smart-web-access` sits at 19 ms today, and a lazy wasm load
  should leave it within a couple of ms of that.

This is a new mechanism for a pi extension — extensions are `.ts` modules, and nothing in pi's
official surface is native. Per `AGENTS.md` rule 3 it needs explicit approval before it is built,
not after.

---

## 7. Case study — the ANSI strippers, which turn out to be one

This was the most promising `shared/` target, so it got its own pass: find every ANSI-stripping
function under `agent/extensions/`, diff their behaviour on tricky inputs, then decide whether to
aggregate and whether to port. Short version: **active extensions have exactly one, and it is a fix
rather than a duplicate — but the fix is duplicated at one spot, and that spot is worth unifying.**

### 7.1 Inventory

| Where | Role | Status |
|---|---|---|
| `shared/strip-ansi.ts:8` | **The only implementation.** Wraps pi-tui's `stripTerminalSequences` after remapping C1 `\u009b` → `\x1b[` | active, 9 lines |
| `zentui/format.ts:16,129` | consumer — `stripAnsi(truncateToWidth(branch, …))` for the git branch label | active |
| `zentui/ui.ts:21,250,1782` | consumer — `isHorizontalBorderLine`, `ansiStrippedText` | active |
| `pi-tool-display/pistyle-shared.ts:16` | its own byte loop (CSI + OSC + APC, no C1) | **disabled tree**, and on the deletion list |
| `zentui/ui.ts:343` `normalizeC1Csi` | the *same* C1 remap, but **keeps** the sequence, because `truncateTerminalLine` / `fillTerminalLine` need C1 rewritten so pi-tui's `visibleWidth` can measure it | active, different job |

Nothing else in the active 17 calls a stripper — `blackhole`, `custom-header` and `zentui/config.ts`
only *emit* escapes. The "several versions" impression comes from `pi-tool-display` (dead code) and
from `normalizeC1Csi` (same transform, opposite policy).

### 7.2 Differential result — the wrapper differs from the primitive on 1 of 13 inputs

Harness: `tmp/diff-ansi2.mjs` (throwaway, loads both real modules).

| Input | `shared/stripAnsi` | pi-tui `stripTerminalSequences` |
|---|---|---|
| `\u009b31mred\u009b0m` (C1 CSI) | `"red"` | `"31mred0m"` — C1 byte dropped, params leak as text |
| SGR, OSC-8 hyperlink, OSC title via BEL, APC (kitty/marker), nested OSC, lone trailing ESC, pseudo-graphics ESC `(B` / `=`, emoji | identical | identical |

So `shared/strip-ansi.ts` exists because pi-tui's parser is ESC-only, not a duplicate that drifted.

**A limitation both share**, straight out of pi-tui's `ansiCodeLength` (`dist/utils.js`): a CSI counts
as a sequence only when its final byte is one of `m G K H J`. Measured — neither implementation
strips these, they survive as literal text:

```
\x1b[?25l    cursor hide
\x1b[1 q     cursor style
```

### 7.3 Cost on the active path

| Input | ms/call | MB/s | per 100-line frame |
|---|---|---|---|
| 63 B (one line) | 0.0045 | 14.1 | 0.45 ms |
| 315 B (5 lines) | 0.013 | 24.8 | 0.25 ms |
| 3,150 B (50 lines) | 0.074 | 42.8 | 0.15 ms |
| 63,000 B (1,000 lines) | 1.675 | 37.6 | 0.17 ms |
| 756,000 B (12,000 lines) | 17.99 | 42.0 | 0.15 ms |

Sizes above are the fixture's real byte lengths (`tmp/bench-ansi-sizes.mjs`); an earlier version of
this table paired `bench-shared`'s line sizes with `diff-ansi2`'s timings, which made the rows
mutually inconsistent. The 585 KB no-ESC fast path from `tmp/bench-shared.mjs` still measures
**0.039 ms** (identity, early exit), unchanged.

Throughput is ~15–45 MB/s because pi-tui scans char-by-char and builds the result with `result += str[i]`.
On single rendered lines the fixed overhead dominates, which is precisely the regime where a wasm
call (≈1–3 µs of string marshalling each way) cannot win.

### 7.4 Verdict

**Aggregate?** Nothing meaningful to merge in the active set — one implementation, two call sites.
The real cleanup is the duplicated C1 policy: `shared/strip-ansi.ts` snaps every C1 byte with a blind
`/\u009b/g` replace, while `zentui/ui.ts:343` parses a proper CSI grammar. They already disagree on a
malformed C1.

**Params at the call sites?** No. A `mode: "strip" | "normalize"` switch on a 9-line helper with two
callers is the premature abstraction `AGENTS.md` rule 2 forbids. Two named functions in one
`shared/ansi.ts` (`stripAnsi`, `normalizeC1Csi`) say the same thing without a boolean.

**Rust?** Not on the active path. 1.5–4.5 µs per line, 0.15–0.45 ms per 100-line frame, and memoising
the stripped string in a `Map` beats a boundary crossing outright — the lines repeat every frame,
which is why pi-tui already caches widths. The ~18 ms case is one 756 KB string handed over in a
single call; the active call sites pass single lines (§7.1), so that regime is not reached today, and
it would only come back with the disabled `pi-tool-display`.

**The one honest Rust argument is correctness, not speed**: a full ECMA-48 CSI grammar (final byte
any `@`–`~`) would strip `\x1b[?25l` and `\x1b[1 q`. But pi-tui's own `visibleWidth` keeps using the
narrow rule, so a stricter stripper makes strip and width disagree — a cosmetic bug traded for a
layout bug. Fix that upstream in pi-tui, not with a wasm artifact.

**Order of work:** (1) memoise `stripAnsi`; (2) move the C1 remap into one `shared/ansi.ts` so
`stripAnsi` and `normalizeC1Csi` cannot drift; (3) delete `pistyle-shared.ts` with the
`pi-tool-display` tree; (4) Rust only if that tree returns and keeps stripping whole outputs.

### 7.5 The rest of `shared/` — nothing worth porting

Same audit, same conclusion, one line each (line counts are non-blank, so `wc -l` runs ~15% higher):
`filechanges-core.ts` (692 lines) delegates the actual
diff to pi's `generateUnifiedPatch`, and its own per-edit work is `countDiffLines` at **0.698 ms** for
a 4000-line diff; `db.ts` (294) is a config cache plus a markdown table, with `node:sqlite` and
`mysql2` doing the real work; `picker.ts` (182) is pi-tui widgets; `markdown.ts` (67) wraps pi-tui's
`Markdown` and already caches the instance so parsed lines survive redraws; `query-safe.ts` (74)
costs **0.004 ms** per query, of which the `stripSqlNoise` sub-step is 0.002 ms;
`cross-extension-api.ts`, `blackhole-api.ts`, `filechanges-api.ts`,
`ext-config.ts`, `safe-read.ts`, `text-format.ts` are registries, path joins and one-line wrappers.

The pattern is that `shared/` is glue: every real algorithm lives in `@earendil-works/pi-tui` or
`@earendil-works/pi-coding-agent`. Porting `shared/` to Rust would port the call sites and leave the
work where it is. Two exceptions worth noting, neither of them Rust:

- **`filechanges-core.ts` memory, not CPU** — `TrackedFile` keeps `originalContent` + `currentContent`
  + `diff` per file (`:41-52`), i.e. three full copies of everything edited. For a 10 MB file that is
  ~30 MB of strings. Dropping the stored `diff` and computing it at render is the fix.
- **`query-safe.ts` correctness, not speed** — 4 µs is fine, but the check is thinner than it looks: it
  rejects `PRAGMA … = …`, inspects the *last* keyword for `WITH`, and fires on a few banned pairs — so
  `SELECT 1; DROP TABLE x` still passes as "safe" because the second statement is never examined. It is
  not exploitable today: `node:sqlite`'s `prepare()` rejects multi-statement strings and `mysql2` has
  `multipleStatements: false` by default — the driver is the real guard. A Rust SQL parser
  (`sqlparser-rs`) would make the check genuinely correct, but a wasm build plus a boundary for a
  4 µs check is not a trade worth making; tighten the regex instead.

---

## 8. Reads at startup — `blackhole` and `session-mgr`

Both were suspected of heavy work on `session_start`. Measured with a read-only replay
(`tmp/bench-start.mjs` — nothing deleted, nothing written):

```
A. blackhole session_start (walk sessions tree)          4.58 ms   {transcripts:51, stores:24}
B. session-mgr auto-clean scan (stat+8KB+32KB tail)     44.54 ms   {folders:3, files:51, sizeMB:372.9}
C. JSONL parse throughput (real transcript, 35 MB slice) 100-190 MB/s across runs
   -> the 141.7 MB transcript costs 0.8-1.4 s to parse once
```

Run-to-run spread on this machine is large (the same 35 MB slice measured 187, 138, then 100 MB/s),
so treat C as a band, not a constant.

### 8.1 Neither is heavy at start

| Path | What it actually does | Cost |
|---|---|---|
| `blackhole/index.ts:52` `session_start` | `cleanupOrphanedPendingFiles` — recursive `readdirSync` over `agent/sessions` plus the 24 store files. Header reads are **already gated**: `om.ts:817-828` only opens a transcript when a store id matched no filename | **4.6 ms**, every start |
| `session-mgr/index.ts:95` `session_start` | `handleAutoCleanupOnStart` → `collectCleanupCandidates`: per transcript `statSync` + 8 KB head (`readFileHead`) + 32 KB tail (`readSessionName`, `TAIL_SCAN_BYTES = 32768`) ≈ 2 MB read | **44.5 ms**, but gated to once per 24 h (`cleanup.ts:648`) and only with UI |
| `blackhole` store writes | 24 small JSON files, well under 0.1 MB total; `writePendingState` copies a backup then renames atomically | negligible |
| `blackhole` compaction | `execFileSync("git", ["log", "-n", "5", "--oneline"])` (`compaction.ts:1,25`) — a *synchronous* spawn, 30–80 ms on Windows, on the compaction path only | rare |

5 ms per start and 45 ms per day do not pay for a binary.

### 8.2 What is heavy is the transcript, not the extension

`agent/sessions` holds **51 files / 372.9 MB** (re-measured after the audit); the largest single
transcript is **141.7 MB**, the median transcript 1.3 MB. pi parses eagerly:
`SessionManager._setSessionFile` calls `loadEntriesFromFile(this.sessionFile)`, which `readSync`s the
whole file and `JSON.parse`s every line, then `_loadEntries` walks the entries to build the
id/label/leaf index (pi's `dist/bundle/chunks/chunk-Q6QBNASS.js`). `buildSessionProjection(entries,
leafId, byId)` is a *separate* call made by whoever needs messages — it receives already-parsed
entries and maps over them again. At 100–190 MB/s that is **~0.8–1.4 s** for the big file, before the
projection — inside pi's own startup.

The one place *our* code triggers a full parse is `recall`:

- `recall-tool.ts:70-77` — `readParentTranscript` → `SessionManager.open(parentFile)` →
  `buildSessionProjection().messages`
- reachable whenever `recall source:"parent"` runs without a registered parent link — exactly the
  herdr out-of-process child case the comment describes
- one call on the 141.7 MB parent = the full ~0.8–1.4 s parse, plus the entry tree in memory

That is the heaviest read anywhere in the extension set — an order of magnitude above every other
number in this memo (`recall`'s own scan is single-digit ms, the extractor 15–20 ms *projected*, the
ANSI strip ~1.5–4.5 µs per line).

### 8.3 Where this sits in the Rust ranking

Highest *absolute* payoff found (hundreds of ms versus tens), and still not a Rust job:

1. **The output is not strings.** `buildSessionProjection(entries, …)` needs real entry objects —
   compaction entries, `context_edit`, labels, branch/leaf. A Rust parser still leaves the JS object
   construction, which was **not** measured, so 1.0 s → 200 ms is unproven.
2. **pi owns session loading.** Re-implementing entry semantics to feed a Rust reader is rewriting the
   official way, which `AGENTS.md` rule 1 forbids.
3. **The real defect is a 141 MB transcript.** `session-mgr` can delete whole files, never compact one.

If anyone pursues it, the experiment is: time `SessionManager.open` end-to-end on the 141 MB file,
then time a Rust parse of the same bytes into JSON strings — the gap is the true ceiling, and it will
be smaller than ~1 s.

### 8.4 What to do instead

1. **Bound `readParentTranscript` by size** — the highest-value change in this whole memo. If the
   parent transcript exceeds ~20 MB, skip `SessionManager.open` and either return the existing
   `kind: "parent-unavailable"` shape with a reason, or scan the JSONL *tail* backwards for the last N
   entries (line-delimited — the first 100 MB is never needed). `recall` already has paging and `#N:`
   drill-down, so it degrades gracefully. This removes a possible ~1 s + ~1 GB stall from a tool call.
2. **Move `session-mgr`'s 45 ms off the startup path** — it is sync I/O inside `session_start` before
   first paint. The answer does not change, only when it is computed.
3. **Stop walking the same tree twice** — `blackhole` (4.6 ms, every start) and `session-mgr`
   (45 ms, daily) both enumerate `agent/sessions` independently. A shared `sessions.index.json`
   (id → path/size/mtime/cwd/name/parent, invalidated by mtime) would make both O(1). Still not Rust:
   it is directory I/O measured in milliseconds.
4. **Session hygiene over machinery** — 373 MB across 51 transcripts, one at 141.7 MB, is the root cost.
   Lowering it beats every micro-optimisation here, including the extractor.

---

## 9. Sources

- `dom_smoothie` repo — `README.md`, `Cargo.toml`, `CHANGELOG.md`, `tests/wasm.rs`, `.cargo/config.toml`,
  and `crates/js/{Cargo.toml,README.md,src/lib.rs,tests/web.rs}` — https://github.com/niklak/dom_smoothie
- `dom_smoothie` API — https://docs.rs/dom_smoothie/latest/dom_smoothie/ (`Readability`, `Config`,
  `Article`, `TextMode`, `ParsePolicy`)
- Dependency set — https://crates.io/api/v1/crates/dom_smoothie/0.20.0/dependencies
- `html-rewriter-wasm` (lol-html in wasm; Asyncify and `free()` caveats) —
  https://github.com/cloudflare/html-rewriter-wasm; unpacked size via https://registry.npmjs.org/html-rewriter-wasm
- Crate sizes, licenses, download counts — https://lib.rs/crates/{dom_smoothie,lol_html,fast_html2md,html2md,html2md-rs}
- `regex` crate syntax limits and performance guidance — https://docs.rs/regex/latest/regex/
- `memchr` — https://docs.rs/memchr/latest/memchr/ ; `aho-corasick` — https://github.com/BurntSushi/aho-corasick
- wasm size levers — https://rustwasm.github.io/book/reference/code-size.html
- JS extractor benchmark, 50 real pages — https://bulkmd.app/blog/readability-vs-trafilatura-extractors
- This repo: `agent/extensions/smart-web-access/{fetch.ts,dom.ts,types.ts}`,
  `agent/extensions/blackhole/{recall-tool.ts,compaction.ts,om.ts,index.ts}`,
  `agent/extensions/session-mgr/{index.ts,cleanup.ts,session-ops.ts}`,
  `agent/extensions/shared/*.ts`, `agent/extensions/zentui/{ui.ts,format.ts}`,
  `.script/bench-extensions-pi-bolt.mjs`
- pi's session loader — `node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/chunk-Q6QBNASS.js`:
  `SessionManager._setSessionFile` → `loadEntriesFromFile` → `_loadEntries`; `buildSessionProjection(entries, …)`
  is called separately by consumers
- Harnesses behind the numbers in this file (throwaway, under `tmp/`): `.script/bench-extensions-pi-bolt.mjs`
  for §2, `tmp/bench-shared.mjs` for §7.5 and the no-ESC fast path, `tmp/diff-ansi2.mjs` for the §7.2
  diff, `tmp/bench-ansi-sizes.mjs` for the §7.3 table, `tmp/bench-start.mjs` for the §8 startup replay
  and JSONL throughput
- `node_modules/@earendil-works/pi-tui/dist/utils.js` — `stripTerminalSequences`, `extractAnsiCodes`,
  `ansiCodeLength` (the CSI final-byte allowlist `m G K H J` behind §7.2)
