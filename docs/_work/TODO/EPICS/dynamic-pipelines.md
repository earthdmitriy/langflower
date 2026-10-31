---
kind: work
owner: docs
covers: []
status: current
---

# Dynamic loops and pipelines (agent-defined stages)

**Status:** unscheduled. No epic number until the spikes under
[Spikes](#spikes) have a verdict and the open questions are answered. Part of
[Multi-agent patterns](multiagent-patterns.md) (Tier B). Options A and B need no
registry. Option C is folded into option H. Option H shares its host
refactor with [Dynamic agent swarm](dynamic-agent-swarm.md) option B and
option D there. Options G and H are the two big directions (mutate the run, or
run another graph); the recommendation compares them.

## Problem statement

The author wants an agent to decide how many steps a job needs and what each
step is, then run them: a planner emits "research → draft → critique → polish"
for one request and "draft → polish" for another, or "process these 7 files"
with a different body per item. Today:

- `common-loop` iterates a **given list** with **one fixed body** wired on the
  canvas (`item → specialist → bodyResult`). The body is not a sub-graph.
  Pacing is serial: the next `item` is emitted when a `bodyResult` arrives.
  `results` is a JSON-string array.
- `common-repeat` copies one value N times, N from an inline param.
- An agent cannot create nodes or edges. The graph is locked during a run
  (`RuntimeEditor.addNode`, `addEdge`, `replaceEdge` and the removals return
  `false` while `locked`; server `applyEditor*` early-return on
  `isGraphLocked()`; TBD-011). The Langflower Tools pack exposes only
  `compile_custom_nodes` and `arrange_canvas`, and the workflow-writer skill
  says not to invent editor mutation tools.
- An agent can edit workflow JSON files with file tools, but nothing applies
  them to the live editor, and a running graph cannot adopt them.
- A node cannot start a workflow or session (`editorBus` allows two intents).
- The LLM node has no structured output, so a plan arrives as free text. The
  loop accepts a JSON array string or newline list and treats each item as a
  string (`normalizeLoopItems`).

What does work today: planner LLM → `common-loop` over a plan the planner
printed as lines → one executor body. That is the Tier A planner/executor
pattern. It cannot vary the body per item or build a chain whose length the
agent chooses. A loop handle (epic 52) lets the agent choose when and how often
to call a drawn pipeline, but not its shape.

## What already ships

- `common-loop` with `rerunItems` (re-run matching entries and keep other
  slots), `common-repeat`, `common-checkpoint`.
- `common-tool-collection` and `common-tool-invoke` (tools as nodes).
- Sub-Agent as a tool, with `skillId` selectable per call (`inputSchema`
  `{task, skillId?}` with an enum of the node's `skillIds`). One node can
  already play different roles per call.
- `common-gate`, `common-switch` and `common-if` for conditional stages.
- Loop handle (epic 52): a call/return boundary around a drawn chain; several
  handles on one agent are a decision router; an unwired chain is a one-shot
  transfer. Serial, one call at a time, fixed shape.
- Node-writer workflow: an agent can author TS node packs and call
  `compile_custom_nodes` (idle topology only).
- Workflow-writer skill: an agent can write a valid workflow JSON with file
  tools. Nothing runs it from inside a run.
- Workflow sessions (epic 49): a session keeps its **own graph snapshot**
  (`session.activeWorkflow` is the snapshot while bound) and a point log.
  Snapshot and workflow file are separate and can be promoted either way
  (`writeSnapshotToWorkflow`, `replaceSnapshotFromWorkflow`). This matters for
  any option that changes a graph during a run.
- `RuntimeFacade` (editor + runner) is a self-contained class. The server owns
  one per `LangflowerSession` (`runtime = new RuntimeFacade(...)`), and the
  session adds permission and ask-user queues, an MCP dispose hook and the
  active workflow document around it.

## Goal

An agent can submit a pipeline description (ordered stages, optional
per-item fan-out, bounded loop) as data. The runtime executes it with
visible progress, honours limits, and returns the combined result to the
agent as a tool result. The baseline needs no graph mutation; the larger
options below say what they cost and what only they can do.

## System mechanics: options

### Option A — Pipeline-as-data runner over a template agent

New node `common-pipeline` (and a tool handle `run_pipeline`) holding a
**template agent** configuration (provider, model, tools, skills).

- Input schema of the tool:

    ```
    run_pipeline({
      stages: [{ name, role, prompt, skillId?, mode: 'serial'|'map', items?: string[] }],
      maxStages?: number
    })
    ```

- Execution: for each stage, run the template's agent loop with the stage
  `role` as system prompt and the previous stage output as `userPrompt`.
  `map` stages fan out over `items` serially (reusing the pacing logic of
  `map-collect-body`) or with a bounded concurrency `N`. Output: JSON array
  `[{stage, output}]` returned as the tool result.
- Implementation reuse: `runAgentLoop` as `common-sub-agent` does (it already
  runs a node-owned loop per call); stage state is local to the call.
- Feed: one canvas card for the node; stages appear as labelled visits
  (`closesPreviousVisit` between them, header text with the stage name). No
  new node ids.
- Limits: `maxStages`, `maxItems`, per-stage `maxIterations`, wall clock,
  validated before the first stage runs.
- Pros: no graph mutation, no registry; most of the use cases (variable chain
  length, per-item work, role per stage) are covered. Safe by construction:
  the stage vocabulary is data, not nodes.
- Cons: stages are all LLM stages on one template, not arbitrary nodes; no
  deterministic nodes (tests, shell) inside the chain unless exposed as
  stage types.

### Option B — Expose existing flow nodes as callable tools

Make `common-loop` and a "run body" contract callable from an agent through
the Tool collection / `common-tool-invoke` path: `map({items, body})` where
`body` is the name of a pre-drawn canvas sub-chain (an entry node with a
single-mode input and a sink).

- The runtime drives the chain per item through `pushIntoInput` into the
  entry, and waits for the sink value.
- Pros: reuses the author's own drawn chain, including deterministic nodes;
  the agent decides the list and the number of iterations.
- Cons: body is still fixed per name; concurrency is one at a time per chain
  (single entry input); reentrancy into a running graph is the "node → editor
  reentrancy" spike area; needs a roster of "callable chains" and a
  correlation id so concurrent calls do not mix results. Largely **superseded
  by the loop handle** (epic 52), which already provides the call/return
  contract, the queue and the tool shape.

### Option C — Spawned sub-graph instance from an inline spec

The agent submits a small graph spec: nodes from an **allowlist** of types,
edges, and params. The runtime builds a runtime-only second scope (as in
Dynamic agent swarm option B), wires it, runs it to its stop node, and returns
the output.

- Validation: schema check against the palette's port catalog (types and
  modes), no cycles unless through `common-loop`, caps on node count and depth,
  permissions clamped to the spawner's, no custom or MCP nodes unless
  whitelisted.
- Representation: reuse `WorkflowPersistedGraph` so a spec can also be saved
  as a workflow (`workflow.save`) when the user promotes it ("keep this
  pipeline").
- Pros: real dynamic pipelines of arbitrary shape, replayable and promotable.
- Cons: needs the second-scope runner extension, feed grouping and ghost-node
  UI from the swarm epic; largest validation surface; prompt-injection risk is
  higher because the model authors topology (mitigate with allowlist and
  permission clamp).
- **Folded into option H.** An inline `graph` argument is the same call as a
  `workflow` argument, with a child `RuntimeFacade` instead of a second scope
  inside the parent runner (H explains why that is simpler).

### Option D — Edit the live editor graph

Let the agent mutate the canvas through editor tools (`editor.addNode`, etc.).
Expanded and judged as **option G** below.

### Option E — Plan JSON via structured output + loop

Add structured output to the LLM node and feed `plan` into `common-loop`
with typed items `{role, prompt}`; the single body is a generic executor that
reads the role from the item.

- Pros: tiny graph, reuses `common-loop`; structured output has other users.
- Cons: still serial and flat (no stage dependency, no per-item sub-pipeline);
  provider support for JSON schema varies. A good stop-gap and probably the
  Tier A pattern, not the end state.

### Option F — Loop handle (epic 52, landed)

A call/return node: the parent calls a tool, the handle emits the task into a
drawn chain, and the chain's result returns as the tool result. The agent
chooses when and how often to call; the author draws the pipeline, including
review gates and merges. Serial only. See epic 52 (loop handle, landed,
archived in `docs/_archive/DONE/EPICS/`). It covers a fixed-shape pipeline and
makes option A optional; it does not give an agent-chosen number or kind of
stages. Options G and H are what lift that limit with real nodes.

## Two ways to make the shape dynamic

The graph is the unit of execution, and the runtime assumes it does not change
while it runs. Facts that every real option has to deal with (checked in
`runtime-runner.ts`, `runtime-editor.ts`, `langflower-session.ts`):

| Fact                                                                         | Where                         |
| ---------------------------------------------------------------------------- | ----------------------------- |
| The editor has one `locked` flag; five mutators refuse while it is set       | `RuntimeEditor`               |
| `swapNode` (hot swap of a custom node) is the one mutation allowed           | `RuntimeEditor` (epic 40)     |
| `wireScope` runs once per run; it taps every edge and builds multi groups    | `RuntimeRunner.wireScope`     |
| It disconnects every driven input first, then connects the sources           | `wireScope` (BUG-2026-07-12b) |
| `merge`, `combine`, `zip` groups are built from a **fixed** array of sources | `wireScope` (BUG-2026-07-15c) |
| `runScope` returns `false` while the runner is `running`                     | `RuntimeRunner.runScope`      |
| A run has one `activeRun`; teardown disconnects its slots and unlocks        | `teardownRun`                 |
| Per-node ctx is seeded once at start from `session.activeWorkflow`           | `buildContextSeeds` (server)  |
| The server binds one `LangflowerSession` (and one facade) to the UI          | `LangflowerSession`, bridge   |

So there are exactly two places to put the dynamism:

- **Inside the run** (G): make the wiring incremental, so a node or edge can
  join an active run.
- **Around the run** (H, I): keep every graph static once it starts, and make a
  _new_ run cheap and callable from a node.

### Option G — Modify the runtime: nodes and wiring during the run

The agent adds nodes, adds and removes edges and sets params while its run is
active. The result is real canvas nodes the user sees, edits and can keep.

**What must change**

1. **Runner.** Replace the one-shot `wireScope` body with a composition of
   `wireEdge(edge)` / `unwireEdge(edge)` steps, so the initial wiring is just a
   loop over the same steps. `activeRun` gains `adoptNode`, `adoptEdge`,
   `dropEdge`, `dropNode` (TBD-011 names the spike `adoptEdge` / `dropEdge`).
2. **Editor.** Unlock the mutators for a _run-owned_ caller and keep them
   locked for the UI. Today one boolean answers both questions. The lock
   becomes "who may mutate", not "may anyone".
3. **Context.** A node added mid-run needs an `ExecutionContext` built on
   demand (`buildContextSeeds` for one node id). Without it `combineInputs`
   stalls and MCP never connects.
4. **Run end.** The run ends when appended finish sinks (one per terminal node)
   all settle. Adding or removing a terminal node changes that set, so the sink
   set must be recomputed per mutation.
5. **Server and bus.** `applyEditor*` handlers demand a `clientId` and the
   `editorBus` allowlist has no add/remove intent. Mutations become facts
   (`editor.node.added`, `editor.edge.connected`, ...), folded into the session
   graph, so the UI, the snapshot and a resume replay all see the same log.
6. **Agent tools.** Expose the mutations through the Langflower Tools node:
   `add_node({type, params})`, `connect({from, to})`, `disconnect`,
   `remove_node`, `set_param`, plus `describe_palette` (types, ports, wire
   types, modes). Results are synchronous: ok or a structured error.
7. **Session graph, not the workflow file.** A bound workflow session already
   holds its own graph snapshot. Mutations land there; the workflow file is
   untouched until the user promotes the snapshot ("keep this pipeline").
8. **Guardrails.** Palette allowlist per agent, caps (nodes, edges, depth),
   permissions of an added agent clamped to the caller's, no custom or MCP node
   types unless allowed, a mutation budget per run.

**Multi-input ports.** This is the part that decides feasibility. Today a multi
group is `merge(...fixed)`, `combineLatest(fixed)` or `zip(fixed)`. A source
set that changes needs a defined meaning for each mode:

| Mode      | Add an edge to a running port                                                                         | Remove an edge                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `single`  | Connect (port was empty) or replace the source. The node sees the replayed last value as an emission. | Disconnect. Decide: node keeps its last value and nothing is emitted (recommended).   |
| `merge`   | New source joins; its last value is emitted once. Easy: a `Subject` of sources into `mergeAll`.       | Source unsubscribed; in-flight values dropped; nothing emitted.                       |
| `combine` | The array grows. Nothing is emitted until the new slot has a value, so the node pauses.               | The array shrinks and a new tuple is emitted at once. Slot indexes must be compacted. |
| `zip`     | New slot has an empty queue; tuples wait for it. Buffered values in other slots pair with stale data. | The slot's buffered values are dropped; tuples shrink.                                |

Consumers that assume a fixed array length (`common-concat` with `zip`) break
when `combine` and `zip` change arity. Recommended rule: **a `combine` or
`zip` group is open until its first emission, then sealed**; `merge` is always
open. Dynamic fan-in is then `merge` into a _collector_ that knows how many
results to wait for (`collect({expected})`), not a `zip` whose width changes.
That collector does not exist today.

Ports replay their last value on subscribe (the loop handle drops such replays
on `task`). An edge added later therefore delivers **state**, not **history**;
a node that needs the event it missed gets nothing. The spec must say so and
the tool results must say so to the agent.

**Roast**

- Pros: the only option where the result is real, visible, user-editable
  canvas; arbitrary node types and shape; nothing to learn for authors who
  already know the canvas; promotion is a snapshot write.
- Cons and traps:
    - It breaks the invariant every node was written against ("my wiring does
      not change while I run"). `defineReactiveNode` pipelines build
      `combineLatest` over inputs at `bind`; a port that gains or loses a source
      under them is a new class of bug. `getTools()` already needs a "union with
      frozen `combineInputs`" fix for this (TBD-011).
    - Nodes are long-lived stream processors with cursors (`common-repeat`,
      `common-loop`, LLM sessions), not invocations. "Run this pipeline twice"
      means adding the nodes twice and removing both copies afterwards. The
      agent must manage ids and cleanup, and leaks are invisible except on the
      canvas.
    - Every check that reads the workflow snapshot (`RunProgressAccumulator`,
      `resolveCheckpointBoundary`, run-end sinks) is wrong the moment the graph
      changes. Checkpoints taken before a mutation are stale; resume needs the
      mutation log.
    - The model authors topology live. A bad wire does not fail validation, it
      fails mid-run, maybe after side effects. Dry-run validation per call
      helps but cannot see runtime wiring state.
    - UI: run-lock chrome and `wiring-helper` assume the freeze; the canvas
      must animate growth and keep ngDiagram mutation at the diagram boundary.
    - Size: multi-quarter (TBD-011). A narrow cut (tools edges plus producers,
      i.e. only hot-plug of `ToolHandle`s) is smaller and already useful, but
      it is the epic 40 direction and does not give dynamic pipelines.
- Verdict: highest ceiling, highest risk, and its main product value ("the
  graph grows in front of the user") is not needed for the goal here. Park
  behind a spike (see Spikes).

### Option H — Subgraphs: a node that runs another workflow

A node runs a **separate workflow** (a saved file, or an inline graph in the
persisted format) as its own run, and returns the child's output. The parent
graph never changes and stays locked; every child graph is static from its own
start. Dynamism moves to _which_ graph the agent starts, and agents can already
write graphs.

**Shapes**

- **H-a, as a tool:** `common-workflow-call` exposes one `ToolHandle`
  (`longRunning`, same call/return contract as the loop handle):
  `run_workflow({ workflow | graph, input, params? })` returns the child's
  output as the tool result. The agent chooses the workflow, or writes one with
  file tools and the workflow-writer skill and calls it. Calls can run in
  parallel, one child instance per call.
- **H-b, as a node:** `workflow` and `input` ports in, `result` port out, so an
  author can wire a subgraph into a drawn flow (workflow-as-a-node) with no
  agent involved.

**The contract of a callable workflow.** Workflows have no declared interface
today. Add two marker nodes: `common-workflow-input` (emits the call `input`)
and `common-workflow-output` (its first value is the result), the file-level
twins of the loop handle's `task` and `taskResult`. Their `description` fields
become the tool's `inputSchema` text. A scan of the persisted graph finds them.
`params` overrides named node inputs per call, so one file serves many roles.

**Parallelism.** A second `RuntimeFacade` is a second editor and a second
runner, so concurrency needs no change in `RuntimeRunner`: the parent runner
stays at `running` and `runScope` returning `false` is about _that_ runner.
What a child needs from the host is the part of `LangflowerSession` that is
not UI:

| Concern                      | Today                                          | Child needs                                                                           |
| ---------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| Runner and editor            | `session.runtime`                              | A new `RuntimeFacade` per call                                                        |
| Active workflow document     | `session.activeWorkflow` read by ctx builders  | A headless host that owns the child document                                          |
| Context seeds                | `buildContextSeeds(session, ...)`              | The same builder, fed the host (not the UI session)                                   |
| Permission and ask-user asks | queues on the session, keyed by `hooks.nodeId` | Routed to the parent queue with a qualified id `call/child-node`                      |
| MCP clients                  | one run-scoped dispose hook on the session     | Per-child ownership, closed at child end                                              |
| Feed frames                  | producer = `nodeId`; no parent id              | `scopeId` / `parentNodeId` on feed meta; fold groups under the call card              |
| Stop, Pause, Steer           | per node composer; abort not propagated        | Parent abort aborts children; composer tabs per child node                            |
| Node state, checkpoints      | session node-state hook                        | Child runs are not resumable (a call re-runs), or a child is its own workflow session |
| Recursion and cost           | none                                           | Depth cap, workflow-id call stack check, max concurrent children, token budget        |

Refactor needed: split `LangflowerSession` into a **run host** (facade, asks,
MCP hook, active document) and the bridge/UI binding around it. The bridge
stays bound to one host; children are hosts nobody binds to. This is the same
extraction that Dynamic agent swarm option D ("agents as workflow sessions")
is blocked on.

**Inline spec versus file.** `graph` (an inline persisted graph) lets the
agent skip the file; `workflow` (an id) lets a user inspect, edit and reuse it.
Support both. Validate either with the loader the server already uses
(`repairWorkflowGraph` drops unknown ports and edges), then run a stricter
agent check on top: type allowlist, caps, clamped permissions.

**Second scope inside the parent runner (rejected variant).** Adding a second
scope kind to `RuntimeRunner` (as in swarm option B and option C) shares
nothing useful: the runner has one `activeRun`, one status, one editor lock.
A child facade reuses all of that unchanged.

**Roast**

- Pros:
    - The lock invariant survives. No node ever sees its wiring change.
    - All node types, the loader, repair, and the persisted format work
      unchanged. A pipeline the agent wrote is a workflow file the user can
      open, edit, and keep.
    - Real parallelism and per-call isolation: each call gets fresh nodes, so
      no cursors or sessions leak between calls (loop handle shares them).
    - Composes with what exists: a child can contain loop handles, review gates,
      other `common-workflow-call` nodes (depth capped).
    - Size is bounded: host extraction plus one node plus feed grouping.
- Cons and traps:
    - The user cannot see the child on the canvas while it runs. Needs a
      drill-in (open the child as a read-only tab, like a workflow session tab)
      or at least grouped feed rows under the call card.
    - Larger blast radius: an agent writes a graph and runs shell, file and MCP
      nodes unattended. Permission clamp (child posture never wider than the
      caller's), project floor, an allowlist on `graph`, and `ask` on the first
      call of an agent-written graph.
    - Interface by convention (marker nodes). A file without them is an error at
      call time; the scan and the error must be clear.
    - Parallel children that write the same files conflict. That is the
      author's problem, but the manual must say it (git worktrees are the usual
      answer and out of scope).
    - A workflow cannot be paused halfway through a child and resumed after a
      restart in the first cut.
- Verdict: best fit for "agent decides the number and kind of stages" with
  real nodes. Moderate, well-bounded cost. The spike must prove two facades
  run side by side in one server process.

### Option I — Run chaining (trampoline), a cheaper alternative

The agent writes (or picks) a workflow and asks the **runtime** to start it
_after_ the current run ends, carrying a value in. A new node,
`common-continue-with`, ends the run like Finish and emits one intent:
`runner.chain.requested { workflow, seed }`. The server, between runs (graph
unlocked, nothing running), loads the workflow into the same session and starts
it with `seed` on its `common-workflow-input` node.

- Reuses: loader, repair, session tabs, `runner.start`, the one-shot transfer
  semantics from the loop handle. No second facade, no concurrency, no change
  to locking.
- Dynamism: unlimited shape, because each stage is a whole workflow the agent
  can write. The pipeline is a **relay**, not a call: control does not come
  back.
- Fits: "plan, then execute the plan" where the executor is a different graph;
  long pipelines that should show on the real canvas stage by stage; no need
  for the parent to wait.
- Does not fit: anything that needs a return value in the parent's context,
  parallel fan-out, or a parent that continues afterwards. A relay of relays
  can encode a return (the child ends by chaining back with its result) but
  loses the parent's in-memory state; use a session point or a file.
- Cons: loops are possible (workflow chains to itself), so a chain-depth cap
  and a visible chain log are required; permissions have to survive the hop or
  be re-asked; it replaces the run, so runner status flickers `idle` between
  stages and anything watching it must tolerate that.
- Verdict: S-sized, and useful on its own for sequential agent-defined
  pipelines. It is a good first step because it needs `common-workflow-input`
  and the workflow-interface scan that option H needs too.

## Comparison

| Option                 | Dynamic shape        | Real nodes | Parallel      | Return to caller | Visible on canvas   | Touches runtime invariants | Size |
| ---------------------- | -------------------- | ---------- | ------------- | ---------------- | ------------------- | -------------------------- | ---- |
| A pipeline-as-data     | stages (LLM only)    | no         | bounded `map` | yes              | one card, stages    | no                         | M    |
| E plan JSON + loop     | list of roles        | no         | no            | yes              | yes                 | no                         | S    |
| F loop handle (landed) | no (fixed drawn)     | yes        | no            | yes              | yes                 | no                         | done |
| G mutate the run       | yes                  | yes        | yes           | yes              | yes, live           | **yes (wiring, ports)**    | XL   |
| H subgraph call        | yes (graph per call) | yes        | yes           | yes              | grouped / drill-in  | no (host split)            | L    |
| I run chaining         | yes (graph per hop)  | yes        | no            | no (relay)       | yes, stage by stage | no                         | S    |

## Recommendation

1. **Option A** first, as before: it makes "agent decides number and kind of
   stages" real with no graph change, and its stage schema is the data shape of
   the larger options.
2. **Option I next, together with the workflow interface** (marker nodes and
   the scan). It is small, gives sequential agent-written pipelines on the real
   canvas, and builds what H needs.
3. **Option H as the main epic** for parallel, call/return, per-call isolated
   pipelines. Do the host extraction first and prove it with the spike. This
   subsumes option C.
4. **Option G stays parked behind the TBD-011 spike.** Take it up only if
   product asks for "the user watches and edits the graph as the agent grows
   it". It costs the most, breaks the invariant all nodes rely on, and H plus
   a drill-in view delivers most of the same value. If G is ever built, ship
   `merge` and `single` first and the sealed-group rule for `combine`/`zip`.
5. Option B is dropped (loop handle covers it). Option E ships as the Tier A
   planner/executor with a manual that names its limits.

What would change this order: if authors mostly want _per-item_ work with an
LLM and no custom nodes, A alone is enough. If they need the agent to modify a
graph the user already drew (add a review step to _this_ canvas), only G does
it; H cannot.

## Spikes

**Spike H (time-boxed, runs first).** In a server test with a scripted fake
LLM:

1. Build a headless host from a workflow file (own `RuntimeFacade`, own
   active document, no bridge) and run it to completion while the parent run
   is `running`.
2. Run two children of the same file at once. Prove no cross-talk in node
   state, ctx seeds, MCP clients or ask queues.
3. Forward child feed frames with a qualified id and a `parentNodeId`; check
   the fold groups them under the call card.
4. Abort the parent; check both children stop and nothing keeps running.

Pass: all four. Fail: record which singleton leaks (the likely ones are
`buildContextSeeds` reading `session.activeWorkflow` and the shared ask
queues) and decide whether the split is a day or a quarter.

**Spike G (existing TBD-011 spike, extended).** Prove `adoptEdge` /
`dropEdge` for `single` and `merge` into an `activeRun` without `teardownRun`,
a late node getting a one-node ctx, recomputed finish sinks, and `getTools()`
reflecting connect and disconnect on the next iteration with no ADR-016 reset.
Write the `combine` and `zip` rule before any code. Park G if this fails.

## Behaviour details to decide

- Stage output handoff: text only, or text plus files (`InventoryToolResult`
  already has `files?`).
- Failure policy per stage: `abort | retry(n) | skip | feedback to planner`.
- Resume: stage cursor is a `NodeStateHook` so a checkpointed run continues
  after the finished stages (like `common-repeat`'s cursor).
- Permissions: stage agents use the template's posture; `ask_user` and
  permission asks are labelled with the stage.
- HITL gate between stages (optional `gate: true` per stage reuses
  `common-hitl-review-gate` semantics).
- Tool timeout: parent `toolTimeoutMs` is skipped for sub-agent-named tools by
  a name-suffix match (`isSubAgentToolCall`). The new handle must use a typed
  marker instead of another suffix hack. The loop handle already uses
  `ToolHandle.longRunning`; reuse it.
- Subgraph interface (H, I): marker nodes versus a declared `interface` block
  in the workflow file; how `params` overrides name their target.
- Agent-written graphs (H, I): `ask` before the first run of an unseen graph,
  or trust the clamp alone.
- Child lifetime (H): does the child keep a point log, or only the parent
  does? Is a finished child kept as a read-only tab?

## In scope

- Option A node and tool, the stage schema and validation, limits, feed
  labelling, state hook, unit tests (validation, ordering, map, failure
  policies), an integration test with a scripted fake LLM, a
  `Pattern - Dynamic pipeline` workflow with manual, updates to the Tier A
  planner/executor manual pointing to it.
- Both spikes and a written verdict before any epic number is assigned to
  H or G.

## Out of scope

- Concurrent map beyond a small bound in the first cut of option A.
- Editing the canvas the user drew (option G) until its spike passes.
- Resuming a half-run child after a restart (option H first cut).
- Isolating files between parallel children.

## Open questions

- A and E together, or A only?
- Should `run_pipeline` be a node-owned loop (like Sub-Agent) or drive the
  runner through `pushIntoInput`? (Option B's route is probably dead; A's
  node-owned loop is the default.)
- Should the stage schema be the future subset of `WorkflowPersistedGraph`
  that H accepts as `graph`?
- Where do stage prompts live: inline in the tool call, or only skill ids?
- H or I first? I is smaller; H is the real feature. Is a relay enough for the
  first users?
- Does the product need G at all once H has a drill-in view?

## Verify

Close-out: `npm run format`, `npm run typecheck`, `npm run test` (unit,
docs-boundaries, integration), then `node build/tools/agent-run.mjs docs-gen`.
