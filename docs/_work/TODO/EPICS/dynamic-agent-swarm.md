---
kind: work
owner: docs
covers: []
status: current
---

# Dynamic agent swarm (runtime agent registry)

**Status:** unscheduled. No epic number until the open questions below are
answered and a spike (option C) has a verdict. Part of
[Multi-agent patterns](multiagent-patterns.md) (Tier B). This is the
foundation epic for runtime-spawned agents. [Dynamic pipelines](dynamic-pipelines.md)
option H (subgraph call) needs the same run-host extraction as option D below. Handover to a pre-drawn agent is a loop handle without a
`taskResult` wire (epic 52, landed); to a runtime-spawned agent it is not
planned. Context handover is epic 53 (landed). Both are archived in
`docs/_archive/DONE/EPICS/`.

## Problem statement

The author wants a swarm: several agents that message each other, and a lead
that can create more workers when the task needs them. Today the set of
agents is exactly the nodes drawn before Start
([agent-swarm](../../../product/use-cases/agent-swarm.md): "a topology the run
grows or rewires by itself is not a current promise").

Why it cannot be done by the existing pieces:

- `common-sub-agent` is a canvas node with its own LLM loop, registered as one
  `ToolHandle` and called as a tool. Calls to one sub-agent are serialized by
  a per-node promise chain (`invokeTail`), and a call returns a string to the
  caller. There is no peer messaging.
- Nothing blocks a sub-agent from being wired into another sub-agent's
  `tools` (ADR-022 L2), but there is no depth cap or recursion guard. A cycle
  A↔B deadlocks on `invokeTail`. The parent's abort signal is not propagated
  to the child, and the sub-agent's `steerControl` is separate.
- The graph is locked while a run is active. `RuntimeEditor.addNode`,
  `addEdge`, `replaceEdge`, `removeNode`, `removeEdge` return `false`; server
  `applyEditor*` early-returns when `isGraphLocked()`; only `swapNode`
  (custom-node hot swap, epic 40) is allowed. TBD-011 records why a mid-run
  edit is hard (see Mechanics).
- A node can reach the editor only through the `editorBus` capability, and
  `createLangflowerToolsRpc` allows two intents: `customPalette.update.requested`
  and `editor.arrange.requested`.
- Feed frames identify the producer by `nodeId` only. No parent id, no
  nesting. A run has one `RuntimeFacade` per session, one run at a time.
- There is no sub-workflow or workflow-as-a-node. `workflow.*` and `runner.*`
  intents are exposed to the external MCP and the UI, not to nodes.

## What already ships

- Per-node `ExecutionContext` built at start from `session.activeWorkflow`
  (`buildContextSeeds` / `buildExecutionContext`), with permission and ask hooks
  keyed by `hooks.nodeId`.
- Tools re-read every loop round via `getLiveWiredTools`, so tool lists can
  change without resetting a session (ADR-016).
- `pushIntoInput` (`runner.hitl.event`) delivers a value into an unwired
  single-mode input of a node in scope while the run is active.
- Self-describing feed frames (epic 47): the UI fold needs no palette lookup,
  and a synthetic `nodeId` still renders as a card with the raw id as title.
  Other consumers know only graph nodes: `execution-chrome-fold`,
  `execution-live-graph-fold`, `execution-hitl-fold`, permission asks.
- `common-memory-tools` and the Tool collection give agents shared state.

## Goal

A lead agent can address other agents by name, and, in the later phase,
create new agent instances during the run. Limits (count, depth, budget) are
explicit, every instance is visible in the feed and stoppable, and the run
still ends deterministically.

## System mechanics: options

### Option A — Pool of dormant canvas agents plus a mailbox

Topology stays static; communication becomes dynamic.

- The author draws N worker agents in a swarm group. Each carries
  `capabilities: { swarmMember: { name, description } }`.
- A new tool pack, `swarm_tools`, is wired into every member's `tools`:
  `list_agents`, `send_message({to, text})`, `read_messages()`,
  `broadcast`, `wait_for({from?, timeoutMs})`.
- State lives in a run-scoped **mailbox service** in the runtime (not in a
  node): `Map<AgentName, Queue<Message>>`, created in `runScope`, torn down in
  `teardownRun`, and observable as a `swarm.*` fact stream.
- A message to a dormant member wakes it: the service pushes into that node's
  unwired `feedback` input via `pushIntoInput`. Members still run their own
  loops, so replies are asynchronous (no `invokeTail` blocking, no recursion
  deadlock).
- Pros: no editor mutation, no new node IDs, UI works unchanged (all nodes are
  canvas cards), permissions per node as today. Fits the lifecycle of one
  `runScope`.
- Cons: the swarm size is fixed by the canvas. "Spawn a new worker" is
  impossible. Needs termination rules (below).

### Option B — Runtime-only agent instances from a template

`spawn_agent({ template, task, name? })` creates an instance that is not in the
editor graph.

- A template is a canvas agent (`common-sub-agent` or LLM node) marked
  `capabilities: { swarmTemplate: { maxInstances } }` that never runs on its
  own. Its params (provider, model, skills, `toolPermissions`) seed the
  instance.
- The registry creates an ExecutionContext for a synthetic `nodeId`
  `template#n`, runs the same node `bind()` in an isolated stream scope
  (`runScope` extension), and returns a handle: `{agentId, send, stop}`.
- Runtime changes:
    - `RuntimeRunner` grows a second scope kind: instances created after
      `wireScope`, torn down with the run. The editor stays locked and unchanged.
    - Frames use the synthetic `nodeId`. Add optional `parentNodeId` to the
      feed meta (slot 6 of `PortTelemetry`) so the UI can group, plus a label
      source for instance ids (`nodeLabel` currently reads the workflow snapshot).
    - Permissions: instance ExecutionContext = template node posture clamped to
      the **spawner's** posture (never wider), plus the project floor.
    - New facts on the bridge: `swarm.agentSpawned`, `swarm.agentRetired`
      (ADR-012, facts only; spawning is a tool call, not a client intent).
    - Abort: the parent signal is propagated to children (fixes the current gap).
- Pros: real dynamic swarms; canvas stays truthful because instances are not
  drawn; fits TBD-011's recommended safe design.
- Cons: biggest runtime change; UI consumers (live graph, HITL, permissions,
  `nodeIdsKey` document-switch rule) must tolerate nodes not in the workflow.

### Option C — Mid-run editor mutation (TBD-011 spike)

Let the runner adopt edges and nodes while running (`adoptEdge` / `dropEdge`
into `activeRun`, no teardown), so spawned agents are real canvas nodes.

- Blockers recorded in TBD-011 and the code: `wireScope` snapshots edges once;
  per-node EC seeds are built only at start from `session.activeWorkflow`, so
  a new node has no ctx and `combineInputs` would stall; `RunProgressAccumulator`
  and `resolveCheckpointBoundary` read the workflow snapshot; the `editorBus`
  allowlist lacks add/remove intents and their handlers demand a `clientId`.
- Pros: the user sees and can edit the result; the graph is the truth.
- Cons: touches locking, sessions, checkpoints and the UI run-lock chrome.
  High risk. Use as a **spike only**, deciding whether B is enough.

### Option D — Agents as workflow sessions

Each swarm agent is a separate workflow session run concurrently.

- Blocked: the server is hard-bound to one session (`binding`), `runner.start`
  returns `false` while running, and nothing lets a node call `workflow.*` or
  `runner.*`. Needs multi-facade hosting. Reject for this epic; revisit only
  with a sub-workflow epic.

### Cross-cutting design (needed by A and B)

- **Addressing:** stable names (`Writer`, `Writer#2`), unique per run.
- **Termination:** a run ends only through a `stopsRun` node today. Add a
  swarm quiescence rule (no running agent, empty mailboxes, lead finished) as
  a fact the Finish node can wait for, plus hard limits: `maxAgents`,
  `maxDepth`, `maxMessages`, `maxWallClockMs`. Exceeding a limit returns a tool
  error, never a silent drop.
- **Deadlock:** async mailboxes, no blocking calls between agents; reject a
  cycle of `wait_for` with a timeout.
- **Budget:** a shared token budget tracker; each instance reports usage.
- **HITL:** `ask_user` and permission asks from instances carry the instance id
  and queue in the existing composer.

## Recommendation

Ship A first (pool + mailbox + limits + feed), since it delivers real
peer-to-peer behaviour with no graph mutation. Run C as a time-boxed spike
only to decide whether B is sufficient. Then B, reusing the mailbox. D is
rejected for now.

## In scope

- Mailbox service, `swarm_tools` pack, node capability `swarmMember`, limits,
  quiescence fact, feed grouping, tests (scripted fake LLM: two agents
  ping-pong, broadcast, limit hit, interrupt kills all, cycle timeout), a
  `Pattern - Agent swarm` workflow with manual, `agent-swarm.md` Status update.
- Phase 2: template spawn (option B) behind its own acceptance criteria.

## Out of scope

- Editing the canvas graph live for the user's benefit (TBD-011 as a product
  feature).
- Cross-run persistence of the swarm (sessions epic follow-up: node state hook
  for mailboxes).

## Open questions

- Does the spike (C) change the answer, or is B always preferable?
- Where does mailbox state live for session resume (node state hook per
  member, or a runtime-level hook)?
- Does a spawned instance appear on the canvas as a transient ghost node, or
  only in the feed?
- Tool surface: one pack for peer messaging and spawning, or two?

## Verify

Close-out: `npm run format`, `npm run typecheck`, `npm run test` (unit,
docs-boundaries, integration), then `node build/tools/agent-run.mjs docs-gen`.
