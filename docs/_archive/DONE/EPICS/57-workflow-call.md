---
kind: work
owner: docs
covers: []
status: current
---

# 57 — Workflow call: run a workflow from the CLI, from a tool, or as a node

**Status:** landed 2026-12-09. Phases 1–4 shipped; phase 4 became "no
human gates in called workflows" (operator, 2026-12-09) instead of
`exposeHitl`. Research R1–R6 is answered below; see the
[phases](#phases-provisional-after-research). Runs beside
[Live edit](../../../_work/TODO/EPICS/live-edit.md) and [Workflow builder](../../../_work/TODO/EPICS/workflow-builder.md); it is
not on their critical path.

## Why now

Refining a skill is a loop: change the skill, run the workflow that uses it on
a few tasks, read the results, change it again. Today every run needs the
canvas: open the workflow, type into the chat input, wait, read the feed. An
outside agent (Claude Code, which cannot be part of the harness) can drive the
Langflower MCP, but that takes over the single run of the open server, and a
user working in the UI blocks it (`runner.start.failed` `busy`).

One call — "run workflow W with input X, give me its result" — removes that
friction, for an outside agent and for an agent inside a workflow.

## Three faces, one engine

| Face                         | Who calls                 | Input             | Result                    |
| ---------------------------- | ------------------------- | ----------------- | ------------------------- |
| **CLI**                      | A person or outside agent | `--input` text    | stdout (text or `--json`) |
| **Workflow call, tool face** | An agent, as a tool       | tool arg `task`   | tool result string        |
| **Workflow call, wire face** | The graph (a wire)        | `task` input port | `result` output port      |

All three run the same thing: load the saved workflow file, start it in a run
of its own, put the input into its entry, wait for its Finish, return the
value. One engine, no second path per face.

This is the "nested workflow file" layer that
[ADR-022](../../../adr/022-sub-agent-layers-swarm-nested-monte-carlo.md) left
as far future (L∞).

## What already ships

- **One runtime per server.** `createServer` makes one `LangflowerSession`,
  which owns one `RuntimeFacade` (`packages/server/src/session/langflower-session.ts`).
  The session also owns the bound workflow session, its feed, node state, and
  the pending permission and `ask_user` asks. A second run cannot start while
  one is active.
- **`RuntimeFacade` is a class with no module state** in
  `@langflower/runtime`; a second instance in the same process is not ruled
  out by the runtime itself. Not proven by a test.
- **`try_node`** builds a private node instance beside an active run, with its
  own execution context (`packages/server/src/workflow/edit/try-node.ts`).
  Precedent for "run something beside the open run", but for one node, with no
  runtime.
- **Loop handle** (epic 52) is the call/return shape for a drawn chain: a
  `ToolHandle` with `{ task }`, one call at a time, first value on
  `taskResult` is the result. `common-tool-invoke` drives a handle without an
  agent, so a handle can already act as a graph node.
- **Starting a chat-input workflow** headlessly: push the first message into
  the chat input's `message` port; while idle that cold-starts its part
  (`runner.hitl.event`, see [LANGFLOWER_MCP](../../../reference/LANGFLOWER_MCP.md)).
- **Finish** (`common-finish`, `stopsRun`) ends a run on its first value and
  passes it through on `value`.
- **Nodes reach the server** through the Langflower Tools RPC
  (`createLangflowerToolsRpc`), already used by `edit_workflow`,
  `try_node` and `activate_workflow`.
- **CLI** has `start` and `eval` (`packages/cli/src`). `eval` runs a pack
  through an `EvalCaseRunner` that returns a string; it cannot run a workflow
  today.

## Goal

1. `langflower run <workflow> --input "<task>"` in a project folder runs that
   workflow to its Finish and prints the value. Exit code says how it ended.
   It works while the user has the UI open on the same project.
2. An agent wired to a **workflow handle** calls a saved workflow as a tool
   and gets its Finish value as the tool result.
3. A **workflow node** does the same from a wire.
4. Stop on the caller stops the inner run.

## Research first

### R1. A run of its own

Where does the inner run live?

- **A. A second `RuntimeFacade` in the same server process**, with its own
  run resources (MCP connections, execution contexts) and its own session
  record. Needs the parts of `LangflowerSession` that are per run (feed,
  node state, asks) split from the parts that are per server (open workflow,
  UI binding).
- **B. A child process** per inner run (`langflower run` itself). Full
  isolation, simple Stop (kill), but cold start per call (custom-node cache,
  config load) and no shared MCP connections.
- **C. Reuse the server's one runtime**, queued. Rejected unless A and B fail:
  it blocks the user's run and breaks the CLI-beside-UI goal.

**Answer (2026-12-08): A — a second `LangflowerSession` in the same
process, not attached to the bridge.**

What the spike proved, in
[learn-two-runtimes.test.ts](../../../../packages/runtime/src/testing/learn-two-runtimes.test.ts):

- Two `RuntimeFacade` instances run at the same time, with the same node ids,
  each to its own Finish value; their `events$` do not mix.
- While one runtime waits on a gate, its runner refuses a second `start`, but
  a second runtime starts and finishes. The gate then still takes its reply.
- Interrupting one runtime leaves the other running.

What the code shows (read, not yet run):

- **Node packages hold no shared run state.** `common-nodes`, `node-sdk` and
  `tools` have no module-level mutable state besides immutable sets and the
  `command-exists` cache. Each canvas node is a fresh `getInstance()`.
- **`LangflowerSession` is already the per-run unit.** It owns the runtime,
  the bound workflow session, the head node state, the feed offsets and the
  permission / `ask_user` asks. A second `new LangflowerSession()` is a second
  run context; the class does not need to be split for phase 1.
- **The run setup is mostly parametric.** `bindWorkflowToSessionEditor`
  takes an editor. `buildContextSeeds` reads only `activeWorkflow` and the two
  ask stores from the session; the emits, `requestLangflowerBus`,
  `getLiveWiredTools` and uploads are passed in. Head and feed persistence
  (`flushWorkflowSessionHead`, `beginSessionFeedRun`) take a session, so an
  inner run writes its own session file with the same code.
- **What must be built from the inner session, or it leaks into the open
  run:**
    - the Langflower Tools RPC: `edit_workflow` and friends act on the
      server's open workflow, so an inner agent with Langflower Tools would
      edit the caller's graph. Bind it to the inner session or refuse it in
      phase 1;
    - `getLiveWiredTools` / `refreshLiveWiredToolPacks`, which read
      `session.runtime.editor`;
    - the permission and `ask_user` emits, which go to the UI today (R3).
- **Cost:** `buildContextSeeds` starts the MCP servers a run needs, per run.
  An inner run starts its own set beside the caller's.

The CLI runs the same engine in its own process with no listening port, so
option B (a child process per call) is not a separate design. C stays
rejected. Whether that process can share the folder with an open UI server is
R4.

Not proven yet: real nodes (Fake LLM with node state) in two sessions at
once. That is the first test of phase 1.

### R2. Entry and exit contract

What is "the input" and "the result" of a workflow?

- Entry: the one `common-chat-input` (its `message` port)? A new
  `common-workflow-input` node? A named port chosen in the handle's settings?
  What if there are none, or several?
- Exit: the first `common-finish` value? Several Finish nodes? A run that
  settles with no Finish (idle, failed)?
- The answer also settles eval-kit's open question "how one task enters
  different graphs".

**Answer (2026-12-08): entry is the workflow's one Chat Input, exit is its
first Finish. No new node.**

What the 13 skeleton workflows look like (`packages/server/skeleton/workflows`):

| Shape                                       | Workflows                                                                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| One Chat Input + Finish                     | `advanced-coder`, `simple-coder`, `agents-dialog`, `kb-create`, `kb-rag`, `pattern-loop-handle`, `pattern-context-handover` |
| One Chat Input, no Finish (chat that loops) | `starter`, `kb-navigate`, `kb-tool`, `node-writer`, `pattern-foreman` (also a Chat Loop)                                    |
| No Chat Input + Finish (constants start it) | `kb-ingest`, `kb-manual-search`                                                                                             |

- Every workflow with an entry has exactly **one** Chat Input. Its node id
  varies (`chat`, `goal`, `brief`), so the contract is the node type, not an
  id. Chat Input `message` usually feeds an agent's `userPrompt`; `kb-rag`
  feeds `text` to a search `query`.
- Finish is fed by the **review gate's `response`** in four of seven (the
  result after Approve), by an agent's `response`, a Review, or a tool node.
  With a gate on the path, the result exists only after Approve, which is
  the exit-and-continue round of R3.
- The workflows without Finish are chats: a review gate's feedback loops back
  into the agent, and the run ends only on Stop.
- Finish values are not always strings: `kb-manual-search` ends on search
  `hits`, `kb-ingest` on an ingest summary.

Contract:

- **Entry.** The input is pushed into the one `common-chat-input`'s `message`,
  as the composer does (`pushIntoInput` cold-starts that node's part of the
  graph). A workflow must have an **explicit start**: exactly one Chat Input
  (operator, 2026-12-08). No Chat Input is refused, so `kb-ingest` and
  `kb-manual-search` are not callable until they get one. Two or more Chat
  Inputs: refused, naming them; a later `--entry <nodeId>` / handle setting
  can pick one. A new `common-workflow-input` node was rejected: it would be a
  second entry beside the one the UI already uses, and every shipped workflow
  would need it.
- **Exit.** The first value of any `common-finish` ends the call; Finish
  already ends the run (`stopsRun`). With several Finish nodes, they are
  alternative endings, so the result also names which one fired (node id and
  label). A workflow with no Finish is refused before it starts ("this
  workflow does not end"), for the CLI and the handle: a chat that loops
  would otherwise hold the caller until its timeout.
- **Value.** A string is the result as is. A `user-turn` gives its `text`.
  Anything else is JSON: printed as JSON by the CLI, and stringified for a
  tool result. `--json` carries the raw value.
- **Other endings.** A run that fails, or settles without a Finish value, is
  a failed call with the error or "ended without a result" (CLI exit `1`, tool
  result `Error: …`).

For eval-kit: one task enters different workflows through their Chat Input,
with no adapter per candidate, as long as each candidate has one Chat Input
and a Finish.

### R3. HITL inside the inner workflow

**Answer (2026-12-08), with one product decision left for the handle.**

#### What a "person needed" looks like in code

Three kinds, and only one is durable:

| Kind                                                         | How it waits                                                                                                                                             | Survives the process exit?                                                                                                                                                     |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Review gate**: review gate, Chat Loop, custom review gates | A node whose definition has HITL inputs (`HitlInputConfig`) without `closeOnOutput`. It got a value on a wired input and no reply on a HITL input since. | **Yes.** `planParkedRecovery` reads the same from the feed log, the gate re-opens its wait and the agents restore their conversation from the session head (commit `3c97c43`). |
| **`ask_user`** (agent tool)                                  | A promise in `PendingAskUserAsks`, inside the agent's tool call.                                                                                         | **No.** The agent's turn is mid-call; a new process has its history only up to the last finished turn.                                                                         |
| **Permission ask** (tool with `ask`)                         | A promise in `PendingPermissionAsks`, inside the tool loop.                                                                                              | **No**, for the same reason.                                                                                                                                                   |

Gates describe themselves, so the CLI needs no per-node code: each HITL input
has a `title`, a control (`button` with a payload, `textarea`, `file`) and
`promptFrom` (the output whose value is the question). A review gate reads as
"Approve (button) / Request changes (text)", with the agent's `result` as the
question.

**Review gates and steering are different things** (operator, 2026-12-08):

- A **review gate** is a real blocker. The run cannot go on until someone —
  a person, or an agent where the author allows it — makes an explicit
  decision (Approve / Request changes, a Chat Loop reply). Its HITL inputs
  have no `closeOnOutput`. Built-in review gate and Chat Loop are this kind.
- **Steer / bypass on a hard gate** is a convenience for a person watching:
  the gate runs by itself (tests, a build), and the control only lets the
  person cut in early when the result is plainly wrong. Its HITL input sets
  `closeOnOutput: true` (`my-nodes/review-gate.ts`, `lf-review-gate`).

Workflow call **ignores steer controls**: a hard gate is ordinary work that
ends by itself. It is never reported as needing input, never exposed to the
caller, and takes no `--reply`. Only review-gate inputs count.

A review gate is waiting once its wired input has arrived and no reply has.
The run **needs input** when at least one review gate is waiting **and
nothing else is still working** (no port pending), so a parallel branch is
not cut off by an early exit.

#### CLI

- **Gates: exit and continue.**
    1. The run gets quiet with gates waiting. The CLI flushes the session head,
       exits `2` and prints every waiting gate: `{ status: "needs-input",
sessionId, gates: [{ nodeId, label, question, replies: [{ portId, title,
kind }] }] }` (`--json`) or the same as text.
    2. `langflower run --session <id> --reply <nodeId>.<portId> [--text "…"]`
       reloads the session and pushes the reply. Buttons take their payload,
       a textarea takes `--text`. This is the restart path the UI already uses
       (`planParkedRecovery`), so it reuses that code. Then it runs to Finish
       or the next quiet gate.

    An agent behind `bash` cannot answer a prompt mid-run: its shell call runs
    to exit, and stdin is closed or not a terminal. The same pattern is what
    Claude, Cursor and OpenCode headless use (`--resume <id>`). In a terminal
    (TTY) a person gets the round inline in one process instead: the question
    is printed and the answer read from stdin. The CLI never prompts when stdin
    is not a TTY. `file` controls are out of phase 1.

- **`ask_user`: answered for the agent, not stopped.** It cannot be resumed
  after an exit, so in a non-TTY run the tool returns at once with "No person
  is available in this run. Decide yourself and state what you assumed." The
  question is listed in the output (`asks` in `--json`) so the caller sees what
  was asked. In a TTY it is asked inline.
- **Permission asks: denied, like `claude -p`.** A tool whose permission is
  `ask` is denied in a non-TTY run, and the denial is listed in the output.
  `--allow <tool>` (repeatable) allows one tool for this run only. No
  allow-everything flag. In a TTY it is asked inline.

#### Handle (and node)

- **Phase 2: stop at the gate.** When the inner run gets quiet at a gate, the
  call returns `Error: workflow <name> stopped at <gate label>, which needs a
person. Session <label> is kept; open it to continue.` The inner session file
  stays, so a person can open it in the UI and continue it there.
  `ask_user` and permission asks follow the CLI rules above (answered for the
  agent, denied), because the caller's UI cannot show them yet.
- **Phase 4: a handle setting `exposeHitl` (boolean) says who decides at an
  inner review gate** (operator, 2026-12-08):
    - **`false` — the parent agent decides.** The call returns the waiting
      gate as text (question and replies) and the inner session stays open in
      memory. The agent decides with a second call (`{ reply, text?,
sessionId }`). It may first call its own `ask_user`, so the person in the
      caller's UI can still weigh in, but the agent makes the reply. Inner
      `ask_user` questions come back to the agent the same way: the inner run
      is still in memory, so its pending ask can be answered. Cheap; same
      exit-and-continue shape as the CLI.
    - **`true` — the person decides.** The parent's tool call stays open and
      the inner gate shows in the parent's composer, labelled with the handle;
      inner `ask_user` and permission asks show there too. Costly: composer,
      feed and replies are keyed by node id in the open workflow, so inner
      gates need namespaced ids (`<handle>/<node>`) and the handle forwards the
      inner feed frames.

    Steer controls stay hidden in both modes. Proposed: default `false`, built
    first; `true` after it. Inner permission asks are denied with `false`, as
    in the CLI.

### R4. Running beside the UI

The CLI process and the UI server share one project folder: session files,
the custom-node cache, `.langflower/langflower.jsonc`. Which writes can race?
Does the CLI need the server to be down, or should it attach to it instead
(MCP-style) when it is up?

**Answer (2026-12-08): the CLI always starts a fresh instance of its own,
with no UI and no port, and that process exits when the call ends**
(operator). It does not look for a running server.

What two processes on one folder would race on:

| File                                                  | Who writes                                          | Race?                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New session `.langflower/sessions/<wf>/<day> #N.json` | `WorkflowSessionStore` (`nextOrdinal`, first write) | **Yes.** The ordinal and the first write are serialized by an in-process promise chain only. Two processes opening a session of the same workflow on the same day can pick the same `#N`; the later `copyFile` overwrites the earlier session. |
| An existing session, its `.feed.jsonl` and `uploads/` | the process that has it bound                       | **Yes**, if the CLI continues (`--session`) a session the UI has open: both rewrite the head and append to the feed. Writes are serialized per session only inside one process.                                                                |
| Custom-node cache `.langflower/.cache/nodes/**`       | compiler at startup and on `compile_custom_nodes`   | Only on a cache miss: both bundle the same file and prune stale entries. On a hit (the usual case once the UI has compiled) the CLI only reads.                                                                                                |
| `langflower.jsonc`, skeleton files                    | Settings save, bootstrap                            | No, if the CLI never bootstraps: it refuses a folder without a project.                                                                                                                                                                        |
| Bridge event log                                      | server                                              | No: one file per process (`<time>-<pid>-<uuid>.jsonl`).                                                                                                                                                                                        |
| Project files, memory, KB index                       | agents' tools                                       | The same as two agents in one folder; not this epic's problem.                                                                                                                                                                                 |

What that leaves to handle:

1. **Session label race: fixed in the store.** The first write of a new
   session creates its file exclusively (`wx`); on `EEXIST` it takes the next
   ordinal. This covers the CLI beside the UI and two CLI runs at once.
2. **Continuing a session the UI has open:** not guarded. `--session` is
   meant for sessions the CLI made; continuing one that is bound and running
   in the UI can interleave writes. Documented, not locked.
3. **The UI does not see a CLI session until its session list is read
   again** (reload, or switching to that workflow). Accepted: the CLI is not a
   UI client.
4. **Custom nodes:** the fresh instance compiles on a cache miss like any
   start; on a hit it only reads.
5. **Fast fail, before anything heavy** (operator, 2026-12-08). The CLI
   reads only the folder and the workflow file, then exits `4` with the
   reason, before it compiles custom nodes, starts MCP servers or opens a
   session, when:
    - the folder is not a Langflower project (it never seeds one);
    - no workflow has that id or name (the message lists the workflows);
    - the workflow has no explicit start (exactly one Chat Input) or no
      explicit end (a Finish) — R2.

    The handle applies the same checks when it is called.

Rejected: finding a running server and asking it to run the call (a
`server.json` marker and a bridge intent). More moving parts for no gain over
a short-lived process; the one real race, the session label, is fixed in the
store either way.

### R5. What the caller sees

- Inner run's feed: a session file of the inner workflow (so it can be opened
  and read later), a summary in the caller's tool row, or both.
- Usage (epic 56): the inner LLM nodes log into the inner session; does the
  caller's result carry a total?
- Depth: a handle that calls its own workflow, directly or through another.
  Cap, or refuse at bind.

**Answer (2026-12-08).**

- **The inner run is a session of the inner workflow.** Each call writes an
  ordinary session file (`.langflower/sessions/<workflow>/<day> #N.json` and
  its feed), the same as a run from the UI. Opening that session in the UI
  later shows the whole inner run: its feed, its gates, its node state. It is
  also what `--session` continues (R3). Nothing new is stored.
- **Or no session at all, for frequent runs** (operator, 2026-12-08). A
  skill-refining loop calls the same workflow many times and would fill
  `.langflower/sessions/`. CLI `--no-session` and a handle setting
  `keepSession` (sessions are kept by default for both; operator decision) run the call with nothing written:
  the run stays unbound in memory and is dropped when the call ends.
    - Today every run binds a session first (`ensureSessionForRun` in the
      start handler), so the engine needs an unbound path: skip that step,
      the head flush and the feed append. Node state still lives in memory for
      the length of the call, so agents keep their conversation across gate
      rounds inside one process.
    - What is lost: opening the run later, and the CLI's exit-and-continue.
      A review gate that waits in a `--no-session` CLI run ends the call as
      `needs-input` with exit `2` and the note that it cannot be continued;
      run again without `--no-session` to answer it. The handle is not
      affected: its inner run stays in memory between the parent's calls
      (`exposeHitl: false`) or waits for the person (`true`).
    - Still reported: result, which Finish fired, `asks`, `denied`, usage
      (summed from the in-memory node state) and elapsed time.
- **CLI output.**
    - stdout carries only the result, so `$(langflower run …)` captures it.
      A gate or a failure is printed on stderr in text mode.
    - stderr gets one start line and one settle line (workflow, session label,
      how it ended, elapsed). `--verbose` adds a line per agent turn and tool
      call, for a person watching.
    - `--json` prints one object on stdout: `{ status, result, finish,
sessionId, sessionLabel, gates?, asks?, denied?, usage, elapsedMs }`.
- **Handle in the caller's feed.** The parent's tool row shows the call and
  its result, as for Loop handle. The handle adds one progress line when the
  inner run starts, naming the workflow and the session label, so a person can
  open it. Inner frames do not enter the parent's feed while `exposeHitl` is
  `false`; with `true` (phase 4) the inner gates are forwarded, as R3 says.
- **Usage.** Every LLM node in the inner run logs its usage into the inner
  session's node state (epic 56). The CLI's `--json` and the end of the
  handle's progress line carry the total per provider + model, summed over
  every LLM node of the inner session. Because a continued session keeps its
  log, the total is for the whole session, which is what a call is. The tool
  result the parent agent reads does not carry usage: it is cost for the
  person or eval, not context for the agent. Eval-kit needs the same sum from
  a session file, so the helper is written once for both.
- **Depth and cycles.** Inner runs go through the same engine in one
  process, so the engine keeps the call chain (workflow ids, outermost first).
  A call is refused when its workflow is already in the chain ("<a> → <b> →
  <a> calls itself") or when the chain is already 3 deep. The check is made
  when the call starts, not when the handle is bound, because the inner
  workflow can change between calls and a handle on an unused branch is
  harmless. The CLI starts with an empty chain.
- **Stop and time.** Stop on the caller interrupts the inner runner and
  flushes the inner session, which can then be opened or continued. The
  handle has no timeout of its own, like Loop handle (`longRunning`). The CLI
  has `--timeout <s>` (exit `3`); the session is kept.

### R6. Handle and node: one node or two?

Loop handle + Tool invoke already turns a tool into a graph step. If the
workflow handle works with Tool invoke, a separate workflow node may be
unnecessary. Decide after the handle lands.

**Answer (2026-12-08): one node type with both faces, not two node types,
and not handle + Tool invoke.**

Handle + Tool invoke as a graph step works, but each gap would need glue:

| Need of a graph step                          | Handle + Tool invoke                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Take a string from the wire                   | `args` is JSON, so a node must wrap the text as `{"task": "…"}`, and `toolId` must match the handle slug                                    |
| Run again on the same input                   | Tool invoke does not re-run the same `toolId` + `args` inside one run, so a retry loop stalls                                               |
| Keep the result's type                        | `invoke` returns a string; a Finish that ends on search hits arrives as JSON text                                                           |
| Route a failure                               | An inner failure is a success string `Error: …`; downstream must match text. Tool invoke's `error` port fires only for a bad id or bad args |
| Decide at an inner gate (`exposeHitl: false`) | No agent on the wire to make the second call                                                                                                |

A graph-typed contract on a port is the External case of
MECHANICS (C3,
`docs/_archive/DONE/EPICS/MECHANICS-tool-execution.md`), so the wire face is real, not a convenience.

Design: **`common-workflow-call`** ("Workflow call"), one node with the
settings `workflowId`, `name`, `description`, `exposeHitl`, `keepSession`,
and two faces on the same engine and the same one-at-a-time queue:

- **Tool face:** output `tool` (`ToolHandle`, `longRunning`, `{ task }`),
  wired into an agent's `tools`. Result is the tool result string (R2).
- **Wire face:** input `task` (`string | user-turn`, a turn input that
  never gates start, like Loop handle `taskResult`); outputs `result` (the
  raw Finish value, any type), `finish` (which Finish fired) and `error` (the
  failure text). Each value on `task` is one call, the same value again
  included.

A wire call has no agent to decide at an inner gate, so `exposeHitl: false`
fails it on `error` ("needs a person"); with `true` the gate goes to the
person. Wiring both faces is allowed; calls from both share the queue.

Two node types were rejected: the same settings and engine twice, and an
author would have to know which one to pick. This follows Loop handle, which
is also one node with a tool face and wire ports.

## Phases (provisional, after research)

1. **Engine + CLI. Done 2026-12-08** (see `docs/reference/WORKFLOW_CALL.md`).
   Shipped differently from the plan below: `<workflow>` is still required
   with `--session` (the store is keyed by workflow); inline TTY rounds are
   not in (every run uses exit-and-continue); a gate counts once the run is
   silent for 1 s (no in-flight tracking); `--verbose` reports settled output
   values, not agent turns. A fresh instance with no UI and no port that exits
   when the call ends (R4); the session-label race fixed in the store. `langflower run <workflow> --input <text> [--json]
[--timeout <s>]`. Fresh session of the workflow, input into the entry,
   wait for Finish, print, exit. At a quiet gate: exit and continue with
   `--session <id> --reply …`; `ask_user` answered for the agent; permission
   asks denied unless `--allow` (R3). Exit codes: `0` finished, `1` failed,
   `2` needs input (gate printed, session resumable), `3` timeout, `4`
   refused (bad workflow, no entry). `--json` prints `{ status, result, sessionId, usage }`.
2. **Workflow call, tool face. Done 2026-12-08** (see
   `packages/common-nodes/src/flow/workflow-call/NODE.md`). Shipped
   differently: per-call progress (start, status, time, tokens) goes on a
   `progress` output port, not the tool row; inner `ask_user` and permission
   asks are handled as in the CLI (answered / denied), since `exposeHitl` is
   phase 4; a `stopped` status was added to the engine, and the CLI maps
   Ctrl-C to it (exit `130`). Chain depth (3) and cycles are checked at call
   time through the `workflowCall` capability. **Workflow call, tool face**
   (`common-workflow-call`, R6): settings
   `workflowId`, `name`, `description`, `keepSession`; output `tool`
   (`ToolHandle`, `longRunning`, `{ task }`). Calls run one at a time like
   Loop handle. Caller Stop interrupts the inner run. Inner gates end the call
   (R3 phase 2).
3. **Workflow call, wire face. Done 2026-12-08** (same NODE.md). Shipped
   differently: `finish` carries the label of the Finish that fired (else
   its id), and the engine outcome's `finish` became
   `{ nodeId, label, value }` (also in `langflower run --json`); only the
   text of a `user-turn` on `task` is passed (files are not); asks and
   denials inside are not reported on the wire. Gates end the call on
   `error` until `exposeHitl` (phase 4). **Workflow call, wire face** on the
   same node: input `task`, outputs
   `result`, `finish`, `error`.
4. **Inner HITL. Done 2026-12-09** (same NODE.md). The `exposeHitl`
   setting from R3 was dropped:
    - **4a. The parent agent answers.** The capability takes `onHold`; a
      tool-face call that goes quiet at an inner `ask_user` is held in
      memory and handed to the node. The agent continues it with
      `{ call, node, answer }`, where `call` is a node-local id (`call-1`,
      …), not the session id, so it also works with `keepSession` off. An
      answer to a node with no question keeps the call held. Held calls stop
      when the parent run ends. A first cut also held calls at inner review
      gates for the agent to decide; 4b replaced that.
    - **4b. No human gates in called workflows** (operator, 2026-12-09,
      replacing `exposeHitl: true`). A called workflow has no person, so the
      Workflow call node (both faces) approves each waiting review gate with
      its Approve button (`approveGates` on the request; labels in the
      outcome's `approved`, a note in the tool result). A gate with no
      Approve button (Chat Loop) fails the call. Inner gates and asks are
      never shown in the caller's composer. `langflower run` is unchanged:
      a gate exits `2`. The workflow-writer and helper skills say to put
      must-hold checks of a callable workflow into hard or AI verdict gates.

## Out of scope

- Editing the inner workflow from the call (that is Live edit /
  `edit_workflow`).
- Parallel calls into one handle (topology gives concurrency, as with Loop
  handle).
- Resuming an inner run from a checkpoint of the caller.
- A remote or cloud runner.

## Acceptance (provisional)

1. From a shell in a project with the UI open, `langflower run kb-rag --input
"…"` prints the workflow's answer and exits `0`; the UI's run is not
   touched.
2. A workflow with a review gate run by the CLI exits `2` and prints the
   gate; `langflower run --session <id> --reply …` continues it to Finish
   with the same agent conversation.
3. An agent wired to a workflow handle calls a saved workflow and uses its
   result in its next step; Stop on the agent ends the inner run.
4. Integration tests cover each face (execution and WS changes require them,
   see [TESTING](../../../guides/TESTING.md)).

## Verify

Close-out of any phase: `npm run format`, then `npm run typecheck` **and**
`npm run test` (or full `verify`). Not on `verify --quick` or on tests without
typecheck.
