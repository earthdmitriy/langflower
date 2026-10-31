---
kind: adr
owner: docs
covers: []
status: current
id: ADR-045
supersedes: []
superseded-by: []
package: docs
---

# ADR: Loop handle is a call/return boundary on the canvas

| Field      | Value                                                       |
| ---------- | ----------------------------------------------------------- |
| **Status** | accepted                                                    |
| **Date**   | 2026-10-29                                                  |
| **Scope**  | `packages/common-nodes`, `packages/node-sdk` (`ToolHandle`) |

## Context

A parent agent could call a specialist only through `common-sub-agent`: one
node, one in-node LLM loop, one string back. An author could not put a review
gate, a test gate, a second agent or a branch between "the parent asked" and
"the parent got an answer", because the call and the work lived inside one
node. Runtime-created agents and graph mutation were rejected for this need
(the graph is locked during a run, TBD-011).

## Decision

Add `common-loop-handle` (epic 52). It registers one `ToolHandle`. A call is
emitted on `task` into a chain of ordinary canvas nodes; the first value that
reaches `taskResult` is the tool result.

- **Shape.** Inputs `name`, `description`, `taskResult`; outputs `tool`,
  `task`, and a hidden `result` passthrough. The tool takes exactly one
  argument, `task: string`.
- **`taskResult` is a turn input** (`merge`, default `''`), like LLM
  `feedback`. An init input would gate start and deadlock: the chain only runs
  after a call.
- **Demand.** Nothing pulls on `taskResult` until a call runs, and the chain
  only runs when pulled. The hidden `result` output keeps `taskResult`
  subscribed. Without it `task` has no subscriber.
- **Serial.** One call is in flight; calls queue in order. A parent round of
  parallel tool calls therefore runs one after another and each call gets its
  own result. Replayed port values are dropped (`skipSyncReplay`).
- **Ends two ways.** A value arrives, or the user presses Stop, which settles
  pending and queued calls with an error string. No per-call timeout, `error`
  input or `cancelled` output: a per-call end would leave the chain running
  while the next queued call starts.
- **`ToolHandle.longRunning`.** A typed marker replaces the name-suffix match
  (`_subagent`, `(subagent)`) that exempted Sub-Agent from `toolTimeoutMs`.
  Sub-Agent and the loop handle both set it.
- **Duplicate tool names.** On the wired `tools` port a repeated `toolId` gets
  an index suffix (`name`, `name_2`, …) in slot order instead of last-wins. The
  live-wired list is indexed separately and then replaces the frozen snapshot by
  `toolId`, so a hot-swapped handle still wins over its stale copy.

- **No static cycle check in v1.** Any node holding a `tool` can call the
  handle (`common-tool-invoke` drives it with no agent), and the server has no
  "run start refused" fact. A handle reachable from its own chain waits until
  Stop; NODE.md says so.

## Consequences

- Sub-Agent is the special case "handle + one LLM". It stays; its `userPrompt`
  session resets per call where Sub-Agent keeps its transcript, so the closer
  match is `task` into `feedback`.
- Nested call/return (L2 of [ADR-022](./022-sub-agent-layers-swarm-nested-monte-carlo.md))
  is now possible through topology: a chain agent may hold another handle's
  `tool`. The shape is still drawn before Start. Dynamic topology, handover,
  swarm messaging and concurrent calls are not part of this decision.
- Checkpoint resume is refused for a graph that emitted a `tool` value, as for
  Sub-Agent: a `ToolHandle` carries functions and is not JSON.
- **Decision router.** Several handles wired into one agent's `tools` are a
  router: each handle is a pre-defined path, and the agent's tool call is the
  routing decision. No router node or structured-output switch is needed. A
  path whose chain ends in `taskResult` returns its result to the agent.
  Why not configurable output ports on the agent node:
  [ADR-047](./047-routes-and-transfers-are-loop-handles-not-configurable-agent-outputs.md).
- **One-shot transfer of control.** A chain left without a `taskResult` wire
  never returns. The caller stays blocked on that tool call, the chain owns the
  rest of the run, and a `common-finish` (or Stop) ends it. This needs no extra
  mechanism and is covered by a WS scenario. The handle is a one-time exit:
  later calls queue behind the pending one.
- Every LLM node in a chain has its own composer tab; Pause and Steer do not
  cascade ([LLM_NODES § Control scope](../reference/LLM_NODES.md#control-scope-stop-pause-steer-asks)).
- Source of the node contract:
  [NODE.md](../../packages/common-nodes/src/flow/loop-handle/NODE.md). Plan and
  acceptance: epic 52 (`docs/_archive/DONE/EPICS/52-loop-handle.md`).
