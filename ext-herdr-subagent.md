# A leaner `herdr-app-subagent` — let herdr-core own the waiting

Scope: `agent/extensions/herdr-app-subagent/` — 1769 non-blank `.ts` lines (1874 with blanks) across
six modules. This is not a rewrite memo. Every change below maps a need onto **a method herdr-core
already speaks**, verified against the live schema (`hc schema`, herdr-core **0.1.23**), so the
extension becomes plumbing instead of protocol.

---

## 1. The short version

| Need | What the extension does today | herdr-core already has | Verdict |
|---|---|---|---|
| Answer a stalled child, then wait | `fresh:false` reuse — `ready[0]` addressing, and it *closes* the sibling children | `terminal.send {wait, timeout, if, force}` — "then wait for the turn this send started" | **use it**; one RPC, exact addressing |
| Wake when any child has news | one wait per child | `terminal.wait {children:"any"}` — "next news or a message to you" | **use for fan-out** |
| Wake when all children are idle | — | `terminal.wait {children:"all"}` | only after §4.5 |
| Child asks the parent a question | nothing (only `blocked` dialogs surface) | `doc.set` / `doc.get` — versioned JSON, 1 MiB, cross-machine | **use it**; no file convention of ours |
| Launch a child and wait for its turn | `terminal.run`, then a `for(;;)` `terminal.wait` check-in loop | `terminal.run {wait, timeout}` — but see §4.2: it only completes a **template** launch task, and this extension launches by argv | **keep the loop**; the shortcut does not fit this launch style |
| Live status instead of re-entering | check-in loop | `events.subscribe {children_of}` | optional; the blocking wait is enough |
| Notes typed into the parent's terminal | disabled (`no_notify:true`) | `terminal.run {no_notify}` | **keep disabled** (§5) |
| Reply channel | child session JSONL tail, read from the dispatch offset | nothing in hc does this | **keep** (§5) |

The rule this memo follows: if `hc` has the method, call it; do not build a second protocol beside it.
Where the method exists but does not fit (one row above), say so rather than wrapping it anyway.

---

## 2. Today: what the extension hand-rolls

It is already a real JSON-RPC client — `herdr.ts` speaks newline-delimited JSON over
`HC_TERMINAL_SOCKET`, gated by a `hello` handshake against `REQUIRED_METHODS`
(`herdr.ts:10-19`, eight methods including `terminal.send`). What it hand-rolls is *policy around*
those calls:

| Module | Lines (non-blank) | Role |
|---|---|---|
`index.ts` | 54 | registration + the `subagentOutput` contract (`index.ts:20-31`) |
`tool-body.ts` | 601 | dispatch, reuse, the wait loop, every failure shape |
`session.ts` | 330 | child session discovery, locks, snapshot, transcript hygiene |
`herdr.ts` | 378 | JSON-RPC client + typed wrappers |
`agents.ts` | 296 | agent discovery and per-agent model flags |
`settings-command.ts` | 110 | `/herdr-subagent:settings` |

Four pieces of hand-rolled protocol are worth naming, because each has a core equivalent:

1. **The wait loop** (`tool-body.ts:506-524`). `terminal.wait` is armed with the whole remaining
   budget, so this is a *check-in* loop, not polling — it exists only because the core's wait
   returns after `wait_timeout` (default 180 s).
2. **The stale-turn guard** (`turnBefore`, `classifyWait`, `tool-body.ts:151-167`). A child can report
   `done` from an earlier turn, so the code compares `Terminal.turn` ("goes up each time the status
   leaves `working`") before believing a turn ended. It is armed after **fresh** launches too
   (`tool-body.ts:449`, `:454`), because a child that boots idle has not done any work yet.
3. **Reuse as an answer channel** (`findReusableChild` `:276-283`, `pruneIdleSiblings` `:286-297`).
   `ready[0]` picks *a* child, and every other idle/done sibling with the same
   `{subagent.parent, subagent.agent}` labels is closed.
4. **Failure classification** (`classifyWait`) with five verdicts — `done / waiting / blocked /
   exited / not-started` — feeding the `status` union in `index.ts:20-31`.

---

## 3. What herdr-core already speaks

From `hc schema` on the installed core (`herdr-core 0.1.23`, `hc 0.1.23`). Only the methods this
extension needs today:

```
terminal.run    argv, caller, cwd, die_with_parent, display, env, keep, labels, line, name,
                no_notify, no_parent, on, outlive_parent, parent, rm, size, timeout, wait
terminal.send   caller, force, if, terminal, text, timeout, wait
terminal.wait   caller, children, output, terminal, timeout
terminal.get    caller, terminal
terminal.list   all, labels
terminal.read   caller, lines, terminal
terminal.kill   caller, terminal
terminal.rm     caller, terminal
doc.get / doc.set   name, [value, version], on
```

(`terminal.keys`, `terminal.interrupt`, `events.subscribe` and the `put_*` family also exist but are
not called anywhere in the module today.)

The four that change the design:

- **`terminal.send.wait`** — *"Then wait for the turn this send started."* The core tracks *which turn
  the send began*, which is exactly the fact `turnBefore` reconstructs by hand. `if: "<status>"`
  ("Only type if the status is exactly this", enum `idle | working`) and `force` ("Type even if the
  program is blocked") make delivery deterministic.
- **`terminal.send.turn`** — "The turn when the text went in", i.e. the core hands back `turnBefore`
  in the same reply.
- **`terminal.wait.children`** — `any`: *"the parent's unseen news (a turn ended, it blocked, it hit
  an error, it exited), else the next child to stop working"*; `all`: until none is working.
- **`doc.get` / `doc.set`** — any JSON value, ≤ 1 MiB serialized, `null` deletes the value, `version`
  is **required** (compare-and-set; `0` for a name never written), `on` addresses another machine,
  and names follow the terminal-name rules (`1-32 of a-z 0-9 - _`).

Two details that cost time if missed:

- **Results nest.** `RunResult.wait` and `SendResult.wait` are `WaitResult | null` ("With `wait`: how
  the wait ended" / "how that turn ended"); `ended`/`reason`/`status`/`turn` live *inside* that
  object. Only `terminal.wait` returns them at the top level, which is what `classifyWait` reads
  (`herdr.ts:213-218`). A `send{wait}` wrapper must unwrap `reply.wait` before reusing the classifier.
- **`caller` is not universal.** Seven wrappers pass `caller: callerId()`
  (`herdr.ts:208,235,280,290,306,359,387`); `getTerminal` omits it *deliberately* — "a caller looking
  at its child has seen its news, and reading the turn must not swallow the completion the wait is
  about to report" (`herdr.ts:263-266`) — and `listTerminals` omits it too. `hello` is sent with no
  params (`herdr.ts:69`). The terminal's own address comes from `HC_TERMINAL_ID` (`herdr.ts:36-39`),
  **not** from a `hello` reply.

`terminal.get.caller` ("Who is calling; a parent looking at its child has seen its news") is the
semantics behind that deliberate omission; nothing in this memo changes it.

---

## 4. Changes, in order

### 4.1 `blocked` is not the end when a human is there

**Now:** `classifyWait` maps status `blocked` to verdict `blocked`, and `tool-body.ts:525` returns
`blockedResult` — the parent bails out, gets up to 40 lines of the child's screen
(`readAgentTail`, `herdr.ts:301-315`), and the only way forward is a *new* dispatch with
`fresh:false`. A human who answers the dialog in the child's pane therefore costs the parent an extra
turn.

**Change:** keep the child, keep waiting while `ctx.hasUI` is true. Surface the block as a notice
through the harness's `onUpdate` parameter — which `index.ts:46` currently ignores as `_onUpdate`, so
this would be its first use, not "an existing channel" — extend the deadline once, and return
`blocked` only when the budget ends. With no UI attached, keep today's behaviour.

**Risk to design for:** `blocked` is *sticky* — a blocked child reports it on every check-in, so the
loop needs the existing 1 s backoff (`tool-body.ts:523`) and the deadline must stay escapable.

**Cost:** roughly ten lines. **Saves** one parent turn per human-assisted child (an estimate, not a
measurement).

### 4.2 `run {wait}` does **not** fit this launch style

This was the most attractive shortcut and the review killed it, so it is recorded as a negative
result.

`terminal.run.wait` says: *"Then wait until it is not working, like `terminal.wait`, and return its
output."* And `terminal.wait.children` explains when idle means finished:

> A child with a sent launch task counts as working until its turn advances past delivery, or it
> reports done, blocked, error, or exits. Startup idle does not complete that task in either mode.
> **Without a launch task, idle still counts as stopped.**

A "launch task" is a *template* task (`hc run reviewer "review src/x.rs"`) — the core knows the task
and delivers it. This extension launches raw argv and inlines the task into it
(`tool-body.ts:347` `argv.push(\`Task:\n${task}\`)`), or sends it *after* the launch when it does not
fit (`tool-body.ts:350`). The core has no notion of a task in that case, so:

- `run {wait:true}` can return at **startup idle**, before the child has seen any task — `output`
  would be the boot screen;
- or, for a program that never reports status, it waits until exit.

That is why the code arms `turnBefore` even for a fresh child. **Verdict: keep the check-in loop for
argv launches.** The one path where `run {wait}` would be safe is a switch to template launches
(`terminal.template`/`labels` and `first_message` in `RunResult`) — a product change with its own
blast radius into `agents.ts` and the agent markdown, not a cleanup. Do not do it as part of this.

### 4.3 Answer a child in one RPC — no `fresh:false` detour

**Now:** the only way to give a child more input is `subagent {fresh:false}`, which resolves a child
by `ready[0]` and closes the others. Correct for a single child, wrong the moment two exist.

**Change:** add `subagent_answer`, a thin wrapper over one call:

```
terminal.send { terminal, text, wait: true, if: "idle", timeout }
```

- `if:"idle"` — refuses to type into a working or blocked child instead of racing it.
- `wait:true` — returns when *that* send's turn ends, so the stale-`done` guard becomes the core's
  job: unwrap `reply.wait` into `WaitOutcome`, and `reply.turn` gives the baseline the send used.
- `force` stays unused: typing into a blocked dialog is the human's decision, not the model's.

The tool then reads the new session bytes exactly as a dispatch does (`sizeBefore` →
`lastAssistantText`, `tool-body.ts:303-315`) and returns the same shape. This is ~15 lines of wrapper
plus a method already listed in `REQUIRED_METHODS`.

**Also:** give `subagent` an optional `terminal` param so `fresh:false` can address a specific child
instead of trusting `ready[0]`.

### 4.4 The question channel: `doc.get` / `doc.set`

**Now:** the child can reach the parent only by ending its turn (reads as `done`) or by a dialog
(status `blocked`). "I stopped because I need input" has no signal.

**Change**, three parts and no new storage:

1. **Child side** — a tool registered only when a parent link exists (`HC_TERMINAL_ID` plus
   `terminal.get` showing a `parent`, since the address is not something `hello` returns). It writes
   `doc.set {name, value: {question, blocking, default}, version: <from doc.get>}` and **ends its
   turn**, so it goes `idle` and can be typed into later. Stating a `default` is what keeps this
   rare: the parent can accept the default instead of answering.
2. **Parent side** — at each check-in, one `doc.get` per live child. A present question maps to a new
   verdict and a new `status: "needs-input"` in `subagentOutput`, carrying the question text
   (bounded, e.g. 2 k chars) and the terminal address.
3. **Answer** — `subagent_answer` (§4.3) into that terminal. The child's next turn sees the answer,
   then clears the value (`set` with `null`); the doc name and its version stay.

**Name scheme.** Doc names must satisfy the terminal-name rules (`1-32 of a-z 0-9 - _`), so
`q-<terminal>` works only on the local core: a child on another machine is addressed `machine/t7`,
and `/` is not allowed. Use a short derived key instead — e.g. `q` + the last 8 hex of the child's
session id — and keep the terminal address inside the value. `version` is required, and `null` deletes
the *value* while retaining the version, so "no cleanup pass" holds but "deletes the doc" does not.

**Escalation order** (what the prompt should say): child proceeds with a stated assumption when it
can → parent answers when the answer is in its context → `ask-user-question` in the child's own pane
only when neither can know. `agents/scout.md` (36 non-blank lines) and `agents/worker.md` (25) are
where that sentence belongs, and it saves more tokens than the channel itself: an assumption in the
final reply costs nothing, a question costs a round trip on both sides (an argument, not a
measurement).

### 4.5 Fan-out, only when it is real

`terminal.wait {children:"all"}` / `children:"any"` are ready, but three things forbid using them
today:

1. `pruneIdleSiblings` closes every idle/done sibling with `{subagent.parent, subagent.agent}`, and
   `findReusableChild` assumes exactly one child.
2. `agent/skills/orchestrator/SKILL.md:23` — *"This is the only parallel path; subagent dispatch stays
   sequential"* — and `agent/skills/improve/SKILL.md:47` — *"no parallel fan-out and no background
   agent"*.
3. Answering N children needs per-dispatch labels and explicit terminal addressing (§4.3).

So fan-out is a product decision that starts in the skills, not a transport feature waiting to be
wired. Do not ship the transport first.

---

## 5. What must not change

1. **The reply channel stays the child's session JSONL.** Only the bytes appended after dispatch are
   read (`sizeBefore` → `lastAssistantText`), which yields exactly one final assistant message.
   Terminal text cannot: `terminal.read` is a screen with scrollback limits, and
   `terminal.wait.output` is explicitly "for programs, not agents".
2. **`no_notify:true` stays.** Notes are *keystrokes into the parent's TUI*; in a pi session that
   arrives as an injected user message mid-turn, with no dedup, no size budget and no `status` field.
   Herdr's default is the opposite; the opt-out (`herdr.ts:237`) is deliberate.
3. **`subagentOutput` stays a structured contract.** Codemode scripts branch on `status`/`reason`
   (`AGENTS.md`, tool hygiene rule 4); a note can carry neither.
4. **An aborted wait leaves the child running** (`abortResult`, `tool-body.ts:81-93`). `outlive_parent`
   is never set, so the child still ends with its parent — that part is the core's job already.
5. **`turnBefore` stays** for every launch (§4.2), and as the backstop until `send{wait}` is verified
   to carry the turn the send started.
6. **`caller` stays absent where it is absent.** `getTerminal`'s omission is load-bearing.

---

## 6. Line budget and blast radius

Expected after the changes: `tool-body.ts` shrinks (the reuse-as-answer path collapses),
`herdr.ts` gains one wrapper pair (`doc.get`, `doc.set`) and a `WaitResult` unwrap, `index.ts` gains
one tool registration plus `needs-input` in `subagentOutput`. Net roughly flat — the win is RPCs per
dispatch, not lines.

| Touch | Why |
|---|---|
`tool-body.ts` | blocked policy (4.1), `answer` tool (4.3), question verdict (4.4) |
`herdr.ts` | `doc.get`/`doc.set` in `REQUIRED_METHODS` + wrappers; `send` gains `wait`/`if` |
`index.ts` | register `subagent_answer`; `needs-input` in `subagentOutput`; `terminal?` on `subagent` |
`session.ts`, `agents.ts`, `settings-command.ts` | unchanged |
`agent/skills/orchestrator/SKILL.md` | mentions `subagent` on 4 lines (`:3,23,24,25`); `:23` forbids fan-out |
`agent/skills/improve/SKILL.md` (+ `README.md`, `references/{closing-the-loop,audit-playbook}.md`) | fan-out policy, `:47` |
`agent/skills/grill-me/SKILL.md`, `.pi/skills/herdr-tui/SKILL.md` | pass references to subagent dispatch |
`agents/{scout,worker}.md` | the assumption-first sentence (§4.4) |

Six skill files reference `subagent`, not one — the earlier "only orchestrator" reading came from
counting files, not hits.

---

## 7. Verification — commands, not vibes

1. **`send --wait` reply shape.** Start a scratch terminal, then
   `hc send <t> "say hi" --wait --json`. Confirm `wait` is a nested object carrying
   `ended / reason / status / turn`, and that top-level `turn` is the baseline the send used. Unwrap
   before feeding `classifyWait`; only then retire `turnBefore` for reused children.
2. **`run` waits by default.** `hc run --json --timeout 30 "sleep 2"` — there is **no** `--wait` flag
   (`--bg` is the opt-out). Confirm the reply has `output` and a nested `wait`. Then repeat with a
   real pi child launched by argv and confirm it returns at **startup idle**, which is the §4.2
   finding — if it instead blocks until the turn ends, §4.2 is wrong and `run {wait}` becomes usable.
3. **RPC count per dispatch.** Today a fresh dispatch is `hello + run + (wait × check-ins) + get +
   read?`; after 4.3 an answer is `send{wait} + read`.
4. **Sticky-blocked loop.** Block a child (permission dialog) with `hasUI` true and confirm the loop
   backs off (1 s) and still respects the deadline.
5. **`doc` round trip.** `doc.set` from one terminal, `doc.get` from another; confirm a stale
   `version` is rejected, `null` clears the value, and the version is retained.

---

## 8. Sources

- Live core schema — `hc schema` (herdr-core **0.1.23**, `hc --version` 0.1.23): every method, param
  and description quoted above is verbatim from it, including `RunResult.wait`, `SendResult.wait`,
  `SendResult.turn` and the `children` idle rule.
- CLI help — `hc wait --help`, `hc run --help` (no `--wait`; waits unless `--bg`), `hc` top level
  (notes, `draft_wait`, `wait_timeout`).
- This repo: `agent/extensions/herdr-app-subagent/{index.ts,herdr.ts,tool-body.ts,session.ts,agents.ts,settings-command.ts}`,
  `agent/extensions/herdr-app-subagent/agents/{scout,worker}.md`,
  `agent/skills/{orchestrator,improve,grill-me}/SKILL.md`, `.pi/skills/herdr-tui/SKILL.md`.
