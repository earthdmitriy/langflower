---
kind: work
owner: docs
covers: []
status: current
---

# 52 — Loop handle

**Status:** landed (epic 52). Archived at the maintainer's request; the by-hand
canvas check (acceptance) was not run and stays as the manual regression script.
Depends on: none. Part of the
[Multi-agent patterns](../../../_work/TODO/EPICS/multiagent-patterns.md) feature; it is the one Tier B
mechanism taken into the queue. P0 (spike) and P1 (node, `longRunning`,
duplicate-name index) have landed, and so has P2 (skeleton workflow, docs).
The static cycle check is dropped for v1 (see [P0 results](#p0-results)). Also
covers the decision router and one-shot transfer of control (several handles on
one agent; a chain left unwired), see
[ADR-045](../../../adr/045-loop-handle-is-a-call-return-boundary-on-the-canvas.md)
and [ADR-047](../../../adr/047-routes-and-transfers-are-loop-handles-not-configurable-agent-outputs.md).

## Problem statement

A parent agent can call a specialist today only through `common-sub-agent`.
Its shape is closed: one node, one LLM loop, one string back. The author cannot
put a review gate, a test gate, a second agent or a fan-out between "the parent
asked" and "the parent got an answer", because the call and the work live
inside one node.

What ships, with evidence:

- `common-sub-agent`
  ([node.ts](../../../../packages/common-nodes/src/ai/nodes/sub-agent/node.ts))
  registers one `ToolHandle` on `subagent-registration`
  ([tool-handle.ts](../../../../packages/node-sdk/src/node-factory/define-tool-registrations/tool-handle.ts)):
  `{ toolId, name, description, inputSchema, invoke }`, where
  `invoke(args, ctx) => Promise<string>`. The parent wires it into `tools`.
- The child runs its own `runAgentLoop` inside the node. Calls to one
  sub-agent are serialized by a promise chain (`invokeTail`) and each call gets
  a fresh `requestId`.
- The parent loop appends the returned string as a `role: 'tool'` message and
  continues (`run-llm-loop.ts`, reducer action `tool.completed`). Tools are
  re-read every round, so a handle can change between rounds without a session
  reset (ADR-016).
- The parent's `toolTimeoutMs` is skipped for sub-agents by a **name-suffix**
  match (`isSubAgentToolCall`: names ending `_subagent` or `(subagent)`).
- The parent's abort signal is not propagated to the child. There is no
  recursion or depth guard.
- Review/Critique show that a control-style node can sit between a task and a
  result (`common-review` inputs `task` and `result`; outputs `response` and
  `feedback`), but only inside a drawn chain, not behind a tool call.
- Graph cycles through a turn input already exist and work
  (`starter.json`: Helper → Review gate → `feedback` → Helper). The `feedback`
  input is `multi: 'merge'` with `defaultValue ''` and is a turn input, not an
  init input (ADR-016).
- The graph is locked while a run is active. A node cannot add nodes or edges
  (TBD-011). This epic does not need to.

## Goal

A new node, the **loop handle**, is a call/return boundary on the canvas. A
parent agent calls it as a tool. The handle emits the call as a `task` string
into a chain of ordinary canvas nodes. Whatever the chain delivers to the
handle's `task result` input is returned to the parent as the tool result.

```
parent LLM ──tools◄── [ Loop handle ] ──task──► agent ─► review gate ─► …
                          ▲   description              │
                          └────────── task result ◄────┘
```

Sub-Agent becomes a special case: a loop handle wired to one LLM node. The
difference is that the body between `task` and `task result` is drawn by the
author, so it can be extended with more agents, review gates, test gates,
branches and merges. The agent chooses when, how often, and with what task to
call the pipeline. The author chooses its shape.

## Node contract (v1)

Working type id `common-loop-handle`. Final name is an open question.

| Port / param  | Kind   | Details                                                                                                                                                                                                                          |
| ------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | input  | String, single line, inline. Init input: the tool name the parent LLM sees. The author names the tool here. `toolId` is a slug of it. A duplicate name among the parent's tools gets an index suffix (see Duplicate tool names). |
| `description` | input  | String, multiline, inline. Init input: a new value re-registers the tool with the new description. It is the text the parent LLM reads.                                                                                          |
| `taskResult`  | input  | String. **Turn input, not an init input**: `multi: 'merge'`, `defaultValue ''`, like LLM `feedback`. Feed role `result`.                                                                                                         |
| `tool`        | output | One `ToolHandle` (`TOOL_HANDLE_WIRE_TYPE`). `inputSchema` is `{ task: string (required) }`. Name from the `name` input, description from `description`.                                                                          |
| `task`        | output | String. One emission per accepted call. Feed role `progress`.                                                                                                                                                                    |

The contract is deliberately small: three inputs (`name`, `description`,
`taskResult`), two visible outputs (`tool`, `task`) and a hidden `result`
passthrough of `taskResult` that keeps the chain pulled (P0 finding 1). There is no
`error` input, no `cancelled` output and no per-call timeout in v1 (see
[Call path](#call-path)).

Single-exit rule: a call completes when the **first** value arrives on
`taskResult` after that call's `task` emission. The chain must deliver exactly
one value per call: the handle cannot tell a late second value from the next
call's answer, so a stray value would complete the next call. The handle takes
one value and promises nothing about combining
several. If the chain fans out from `task` to several agents, the author joins
their results **before** `taskResult` with a node that waits for all of them
(`common-concat` has `multi: 'zip'`). `common-merge` is not a join: it emits
once per branch, so on a merge the fastest branch wins the call.

Chain rules (documented in the manual and NODE.md):

- The chain must not contain a node that ends the run (`stopsRun`, for example
  `common-finish`). It would end the whole run from inside a tool call.
- Nodes with a cursor or one-shot state (`common-repeat`, `common-checkpoint`,
  `common-loop`) keep that state between calls. The author decides whether
  that is intended.
- The topology is the author's. The handle does not try to prevent every bad
  wiring (for example a chain that feeds the parent's own `userPrompt`, or a
  chain that waits on a human gate for hours). Only the cycle that hangs the
  run is rejected (see Cycle guard). A slow or stuck chain holds the parent
  until the chain answers or the user presses Stop; that is intended.

## System mechanics

### One argument: `task` (decided)

The tool takes exactly one argument, `task: string`. There is no schema editor
and no extra named arguments. Reasons:

- Arguments beyond `task` would need new mechanics: a schema editor, parsing
  and validation of the call, and a port per argument (or a JSON port plus
  unpacking nodes) so the chain can read them.
- Agent nodes accept only `string | user-turn` on `userPrompt` and `feedback`.
  A structured argument would have to be flattened back into a string anyway.
- The parent LLM already writes natural language. Anything the chain needs
  (file, scope, constraints) goes inside `task`, and `description` tells the
  parent what to put there.

Typed arguments can come later with structured output
([Dynamic pipelines](../../../_work/TODO/EPICS/dynamic-pipelines.md) option E needs the same piece), as a
separate epic.

### Parallel calls look like parallel tool calling

The parent agent has no separate parallelism API. It issues several tool calls
to the handle in one assistant round, exactly as it does for any tool, and gets
one `role: 'tool'` result per call id. That is the whole contract.

- Today the parent loop runs the tool calls of one round **serially**
  (`pendingToolCalls.slice(1)` in `run-llm-loop.ts`). Several calls to one
  handle therefore arrive one after another, and the handle's serial queue is
  never contended by a single parent. Results are identical to a parallel run;
  only wall-clock time differs.
- The queue still matters when two parents wire the same handle, or when the
  parent loop later runs a round's calls concurrently. In both cases calls wait
  in call order and each gets its own result. Nothing is dropped and nothing
  is merged.
- Real concurrency is a change in **two** places: the parent loop executing a
  round's tool calls concurrently, and the handle running more than one call at
  once (a correlation value carried through the chain, option B below). Neither
  is in this epic, and there is no `concurrency` param. The handle is serial.
  The author gets concurrency from topology: several handles, or fan-out inside
  the chain. When per-call concurrency comes, the parent-facing contract does
  not change.
- Fan-out inside the chain (several agents off `task`, merged before
  `taskResult`) is a different thing: it parallelises the work of **one** call,
  not several calls.

### Wiring: why `taskResult` must be a turn input

`wireScope` connects each edge by port mode and `combineInputs` waits for all
**init** inputs before a node starts. If `taskResult` were an init input the
handle would wait for a result before it emitted `tool`, and the result is
produced by a chain that only runs after a tool call. That is a deadlock. As a
turn input with a default it never gates start. The cycle handle → chain →
handle has the same shape as the existing feedback cycles.

### Call path

1. The parent loop calls `handle.invoke({ task }, ctx)`.
2. `invoke` enqueues a call on a serial queue (the same idea as Sub-Agent's
   `invokeTail`, implemented as a `concatMap` over a `Subject<Call>`), so only
   one call is in flight per handle.
3. When the call reaches the head of the queue the node records the call
   epoch and emits `task`.
4. The chain runs. Its normal feed frames appear for each canvas node, since
   they are real nodes.
5. The first `taskResult` value after the epoch resolves the promise.
6. The queue releases and the next call may start.

A call ends in exactly two ways: a value arrives on `taskResult`, or the user
stops the run. Stop tears down the whole graph, so no chain keeps running.
There is no per-call timeout, `error` input or `cancelled` output in v1. A
per-call end would leave the chain still running while the next queued call
starts, which breaks the one-call-in-flight rule. A stuck chain therefore holds
the parent until the user presses Stop, like any stuck node. A per-call timeout
can return later together with a way for chain nodes to receive a cancel.

### Replay trap

Port values are `StatefulObservable`s and replay the last value to a new
subscriber. A stale `taskResult` from call 1 must not resolve call 2. The node
drops synchronous replay (the technique `common-loop` uses with
`skipSyncReplay`) and pairs a result to a call by epoch, not by arrival alone.

### Downstream sessions

An LLM node wired to `task` through `userPrompt` resets its session on each
call, because `userPrompt` is an init input (ADR-016). A chain that wants
memory across calls wires `task` into `feedback` instead. Both are legal and the
manual says which does what. Sub-Agent keeps its transcript across calls, so
"handle + one LLM on `userPrompt`" is not identical to Sub-Agent; the
`feedback` wiring is the closer match.

### Duplicate tool names

Today `collectAgentToolHandles`
(`packages/common-nodes/src/tools/collect-agent-tool-handles.ts`) is last-wins
on `toolId`, so two handles (or a handle and an MCP tool) with the same name
shadow each other silently. The tool collector adds an index instead: the first
handle keeps its name, later ones become `name_2`, `name_3`, in the `tools`
port's slot order. Both `toolId` and the tool `name` sent to the model are
indexed so the model never sees two tools with one name. This changes the
collector for every handle kind, so its existing last-wins tests are updated in
the same change.

### Typed long-running marker

`isSubAgentToolCall` is a name-suffix match. A second kind of long call needs
a typed marker rather than a second suffix. `ToolHandle` gains an optional
`longRunning: true`, `appliesToolTimeout` checks it, and the Sub-Agent handle
sets it. The suffix match is deleted in the same change (project rule: delete
replaced code).

### Cycle guard (static)

> **Dropped for v1** (see [P0 results](#p0-results)). The text below is the
> original design and is kept for a later epic.

A chain worker does not know about the outer call: it receives `task` and
produces a result. So there is no runtime depth counter. Nesting without a
cycle is bounded by the number of handles on the canvas. The only runaway is a
cycle: handle A's chain contains an agent holding handle B's tool, and B's
chain contains an agent holding A's tool (or A's own). With a serial queue the
inner call waits behind the outer call that waits on it, and the run hangs.

A cycle is a property of the graph, visible from edges
(`handle.task → … → agent.tools ← handle.tool`), so it is rejected before the
run starts, not at call time. Where this validation lives (run start in the
runner or server, or the editor) is an open question. The check also covers a
handle that is reachable from its own chain.

Parent abort needs no work here: the parent's signal fires when the run stops,
and a stopped run tears down the chain too.

### Feed

The handle sets `feedVisitBoundary` like Sub-Agent so the caller's visit closes
when the handle's first frame arrives and the chain's cards read in order. No
new frame fields, no synthetic node ids. The card title is the node label, so
the author labels the handle node, not only its `name` input. Every agent in
the chain is a canvas node, so chrome, live graph, HITL and permission asks
work unchanged.

Expected visit order for one call, per the feed-folding rules
([README](../../../../packages/ui/src/app/features/feed-folding/README.md),
"Orchestrator → Explorer → Orchestrator ⇒ three visits"):

1. Parent (streaming, then its tool call), closed by the next frame.
2. Handle (`task` frame).
3. Chain nodes, one visit each, in the order they first emit.
4. Handle (`taskResult` frame, role `result`).
5. Parent, a **new** visit, for the next provider round.

P1 pins the exact frames against the fold fixture
(`execution-feed.service.fixture.ts`).

### Composer and interference

Existing behaviour, no work in this epic. Every `defineLlmNode` has its own
hidden `steerControl` input and its own composer tab (ADR-032;
[hitl-chat](../../../product/features/hitl-chat.md): "Pause is per-node"). The
user can steer or pause any LLM node in a chain at any time, as they can for
`common-sub-agent` today. There is no cascade: pausing or steering the parent
does not pause the chain, and the reverse. Stop is the only run-wide control.
The loop-handle manual and NODE.md repeat this; no code changes.

### Permissions

Each chain agent keeps its own `toolPermissions` and the project floor, as for
any canvas node. The handle adds no tools. Wiring the `tool` edge is the
consent to call it, as for Sub-Agent.

### Sessions

An in-flight call is not persisted. No `NodeStateHook` in v1; this is the same
limit Sub-Agent has.

Resume and partial start need a rule for the `task` output, not only for
`taskResult`. `resume` replaces completed sources with
`statefulObservable(of(snapshot))`, and `startNode` wires the whole connected
cluster. A restored or re-wired `task` value must not fire the chain with no
pending call. The handle emits `task` only for a call that is waiting on its
queue, and never replays an old `task` to a new subscriber. The spike proves
this.

### Decision router: several handles on one agent

A decision router needs no node of its own. Wire **several loop handles into
one agent's `tools`**. Each handle is one pre-defined path (a drawn chain); its
`name` and `description` tell the agent when to choose it; the agent's tool call
**is** the routing decision. This replaces the old decision-router and
dynamic-handover drafts for a fixed set of targets.

```text
                 ┌─tools◄── [Handle: Billing]   ──task──► billing chain ──► taskResult
Triage agent ────┼─tools◄── [Handle: Technical] ──task──► tech chain    ──► taskResult
                 └─tools◄── [Handle: Sales]     ──task──► sales chain   ──► taskResult
```

Rules:

- **One chain per handle.** Do not share a node between two chains: its output
  would reach both `taskResult` inputs.
- **Distinct names.** Equal names get an index suffix (`name_2`), which the model
  cannot tell apart. Name each path for what it does.
- **Return or transfer, per handle.** Wire the chain's end to `taskResult` and
  the path's output is the tool result: the agent then answers, calls another
  path, or calls none. Leave `taskResult` unwired and the call is a **one-shot
  transfer of control** (next section).
- **Not a switch.** `common-switch` routes on a value you compute; this routes on
  the agent's judgement. Use a switch when a rule decides, handles when the
  agent should.

Covered by a unit test (two handles, two chains, each call gets its own chain's
result) and by the `Pattern - Loop handle` manual.

### One-shot transfer of control (no return)

The graph does not force a chain back into `taskResult`. With it unwired, a
call is a one-shot transfer: the chain runs and owns the rest of the run, and
the calling agent stays blocked on that tool call until the run ends. Verified
end to end in `tests/integration/ws/execute-loop-handle-transfer.ws.test.ts`
(Main calls `Escalate`; specialist answers; Finish ends the run; Main never
resumes).

- Something must end the run: a `common-finish` on the chain, or Stop, or a node
  that owns the conversation (a chat loop). Without one the run hangs.
- On run end the pending call settles with the `stopped` error text.
- No timeout (`longRunning`), and later calls to the same handle queue behind
  the pending one. A transfer handle is a one-time exit.
- Not covered: a transfer that leaves the calling agent free to continue (that
  is just a handle that returns), and transfer to a runtime-created agent.

### Relationship to other nodes

- `common-sub-agent` stays. The skeleton can show it as the simplest
  "loop handle + one LLM" preset. Retiring it is a separate decision (open
  question).
- Nested handles are nesting through topology. ADR-022 lists L1+/nested swarm
  as deferred and `agent-swarm.md` says a grown topology is not a promise. This
  epic keeps both true (the shape is still drawn before Start) but must update
  the wording in both to say that nested call/return is now supported.
- `common-loop` is list-driven; the handle is call-driven. A `common-loop` body
  may be a handle chain, and a parent may call the tool N times, which is an
  agent-driven loop.
- `common-router` stays a passthrough hub; `common-switch` / `common-if` can
  branch inside the chain.

## Considered, out of scope

| Option                                 | Dynamic part                  | Why not here                                                                                                    |
| -------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| A. Loop handle, serial (**this epic**) | when / how often / which task | Low cost: one node, no editor or UI change                                                                      |
| B. Concurrent calls via a call id      | parallel calls                | Needs a correlation value carried through arbitrary chain nodes                                                 |
| C. Runtime spawn of agent instances    | the shape too                 | Second run scope, ghost nodes, permission clamp (see [swarm](../../../_work/TODO/EPICS/dynamic-agent-swarm.md)) |
| D. Pipeline-as-data (`run_pipeline`)   | stage list per call           | Fixed vocabulary, LLM stages only (see [pipelines](../../../_work/TODO/EPICS/dynamic-pipelines.md))             |

Swarm / peer messaging is also out of this epic. The handle is call/return,
and a chain left without a `taskResult` wire is a one-shot transfer of control.

## Phases

### P0 — Spike (gate for the rest)

Prove with a throwaway test node on a scripted fake LLM:

1. A cycle `handle.task → fake agent → handle.taskResult` wires and starts
   with `taskResult` as a merge turn input (no start deadlock).
2. A second call is not resolved by call 1's value (replay dropped).
3. The unwired `tool` output is demanded, and the parent sees the handle in its
   `tools` through `getLiveWiredTools`.
4. Interrupt mid-call tears down the run and the chain; the parent's loop
   does not hang.
5. Two calls with an **identical** `task` string both fire the chain (no
   de-duplication of equal consecutive values between handle and chain).
6. Resume from a snapshot and `startNode` on a chain node do not emit a stray
   `task`.

If any check fails, write the finding into this file, adjust the contract, and
stop for review before P1.

#### P0 results

Run on 2026-10-29 with `packages/common-nodes/src/flow/loop-handle/node.test.ts`
(runtime + scripted chain nodes) and the WS scenario
`tests/integration/ws/execute-loop-handle.ws.test.ts`.

1. **Demand deadlock found and fixed.** The cycle wired and started, but the
   first run timed out: nothing pulled on `taskResult` until a call ran, so the
   chain was never demanded, `task` had no subscriber, and the call waited
   forever. The fix is the documented one (REACTIVITY: an explicit passthrough
   keeps an input pulled): a hidden `result` output that passes `taskResult`
   through. The runner subscribes unwired outputs, which pulls the chain.
2. **Replay dropped.** `skipSyncReplay` (now shared in
   `flow/skip-sync-replay.ts`) keeps a stale `taskResult` from resolving the
   next call.
3. **Identical tasks fire.** Two calls with the same string both reach the
   chain; nothing between handle and chain de-duplicates.
4. **Stop settles.** Interrupt settles the pending and the queued calls with
   an error string. A caller abort settles the call.
5. **No stray `task`.** Nothing is emitted at start, and none on a partial
   start (`startNode`) of a chain node.
6. **Resume.** The handle emits a `ToolHandle` (functions) on `tool`, so any
   checkpoint point written in that run is flagged unsupported and resume is
   refused (`toCheckpointJsonValue` in `shared`, `workflow-session-run.ts`).
   Same limit as Sub-Agent. So a replayed `task` snapshot cannot reach a
   resumed chain. Not tested at the runner level.
7. **Cycle check: dropped for v1.** The server has no generic "run start
   refused" fact, and the caller need not be an agent: `common-tool-invoke`
   drives a handle with no model (unit test). A self-reachable handle waits
   until Stop.

Also found: the tool collector merged the frozen `tools` snapshot with the
live-wired list and relied on last-wins to let a hot-swapped handle replace its
stale copy. Indexing duplicate names over the merged list broke
`custom-palette-compile-tool`. The collector now indexes the snapshot and the
live list separately, then lets the live list replace the snapshot by `toolId`.

### P1 — Node and guards

- `common-loop-handle` (`defineReactiveNode`), NODE.md, catalog entry, palette
  copy, `status-common-nodes.md` row.
- Serial queue and epoch pairing; no replay of `task` or `taskResult`.
- `ToolHandle.longRunning`; delete the suffix match.
- No static cycle check in v1 (decided after P0): any node holding a `tool`
  can be a caller (`common-tool-invoke` drives a handle with no agent), the
  server has no "run start refused" fact, and a self-reachable handle waits
  until Stop (documented in NODE.md).
- Index suffix for duplicate tool names in `collectAgentToolHandles`.
- Unit tests (queue order, replay, identical tasks, Tool invoke as caller, duplicate
  names, resume and partial start emitting no stray `task`) and integration
  tests through the WS bridge (see Acceptance).

### P2 — Skeleton and docs

- One skeleton workflow, `Pattern - Loop handle`, under
  `packages/server/skeleton/workflows/`, with a `common-hint` manual node.
  Added to the bootstrap test lists. One is enough: the chain between `task`
  and `taskResult` can hold any other pattern (red team, gate, fan-out and
  fan-in), so the manual points to those patterns instead of repeating them.
- Helper KB (`langflower-helper` SKILL.md and layout), `agent-swarm.md` Status,
  `docs/product/features/node-library.md`, node docs, and an ADR for the
  call/return boundary and the `ToolHandle.longRunning` contract change
  (node-sdk is public to custom-node authors). Update ADR-022 wording.

## In scope

- The serial loop handle node and its contract above.
- The typed `longRunning` marker.
- The `Pattern - Loop handle` skeleton workflow and its docs.

## Out of scope

- A transfer that frees the calling agent to continue, and handover to a
  runtime-created agent.
- Swarm, peer messaging, mailbox, member capability.
- Runtime spawn, ghost nodes, second run scope, editor mutation (TBD-011).
- Concurrent calls and call ids.
- Result policies other than `first`.
- Per-call timeout, `error` input and `cancelled` output.
- Joining several results inside the handle (the author joins upstream with a
  zip node).
- Parent abort propagation into `common-sub-agent` (a separate task).
- Pipeline-as-data (`run_pipeline`) and structured output.
- Persisting an in-flight call across resume.
- Retiring `common-sub-agent`.

## Acceptance

All with a scripted fake LLM unless noted.

1. One call: the parent calls the tool, the chain runs, the chain's result is
   the tool result string.
2. Chain with a review gate: the gate sends `feedback` back inside the chain,
   and the parent receives only the approved result.
3. Two sequential calls return their own results; no stale value leaks.
4. Parallel tool calling: one assistant round with two tool calls to the same
   handle returns two `role: 'tool'` results, each matched to its own call id
   and its own task. A direct concurrent `invoke` (two parents on one handle)
   is queued and runs one at a time in call order.
5. Fan-out from `task` to two agents joined by `common-concat` (zip) into
   `taskResult` returns the joined value.
6. Two calls with an identical `task` string both run the chain and return
   their own results.
7. Interrupt during a call stops the run and tears down the chain; the parent's
   loop does not hang.
8. Nested handles (a chain agent has another handle's tool) work. A graph in
   which a handle is reachable from its own chain, directly or through another
   handle, is rejected before the run starts.
9. A handle named without the old suffixes still skips `toolTimeoutMs`
   through `longRunning`; the suffix match no longer exists.
10. Feed order for one call, asserted with the feed-folding fixture: visits
    are [Parent, Handle, chain nodes in first-emit order, Handle (result),
    Parent (new visit)].
11. Resume from a snapshot and `startNode` on a chain node emit no stray `task`
    and start no chain run without a pending call.
12. A chain with a human gate that replies after a delay returns the approved
    result to the parent, and the parent's loop waits without a tool timeout.
13. Two handles with the same `name` are both callable: the second is exposed
    as `name_2`, and each call reaches its own chain.
14. The `Pattern - Loop handle` workflow opens in a seeded project, passes the
    existing skeleton scanners, and carries a non-empty hint note.
15. Manual canvas check by the maintainer: drag a handle onto the canvas, name
    it, wire a two-agent chain, run it from a parent agent.

## Open questions

- Name: `loop handle` vs `agent entry` / `call port`. It is a call boundary;
  the loop comes from the caller.
- Do chain nodes need a way to tell a call's start from a restart (a hidden
  `callId` output), or is the `task` emission enough?
- Does `common-sub-agent` migrate onto the handle, stay as sugar, or retire
  later?
- Palette category: Flow or AI.
- Static cycle check: dropped for v1. Revisit only with a generic "run start
  refused" fact and a check that follows `tool` wires to any caller.
- Should P1's `longRunning` marker be extracted into a task that lands first?
- Does the result policy ever need `all` (collect N)? Deferred, not decided.

## Verify

- Intermediate: focused vitest for the new node, `verify --quick`.
- **Close-out (required):** `npm run format`, then `npm run typecheck`
  (or `agent-run.mjs typecheck`) **and** `npm run test` or full `verify`
  (unit, docs-boundaries, integration, one after another). Then
  `dead-code`, delete findings, `check-exports`, and
  `node build/tools/agent-run.mjs docs-gen`. Resolve any `DOC REMINDER`.
