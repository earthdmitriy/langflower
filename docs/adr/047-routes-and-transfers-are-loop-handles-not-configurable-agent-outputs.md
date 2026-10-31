---
kind: adr
owner: docs
covers: []
status: current
id: ADR-047
supersedes: []
superseded-by: []
package: docs
---

# ADR: Routes and transfers are loop handles, not configurable agent outputs

| Field      | Value                                                                  |
| ---------- | ---------------------------------------------------------------------- |
| **Status** | accepted                                                               |
| **Date**   | 2026-10-30                                                             |
| **Scope**  | `packages/node-sdk` (ports), `packages/common-nodes`, workflow loading |

## Context

Two patterns need an agent to pick where work goes:

- a **decision router**: the agent chooses one of several pre-defined paths;
- a **transfer of control**: the agent hands the rest of the run to a specialist
  and does not resume.

[ADR-045](./045-loop-handle-is-a-call-return-boundary-on-the-canvas.md) covers
both with the loop handle: one handle per path, wired into the agent's `tools`;
the agent's tool call is the route; a chain wired back to `taskResult` returns,
a chain left unwired transfers.

A natural alternative is to put the routes on the agent node itself: an
editable field (a list of routes) that decides which control tools the agent is
offered **and how many output ports the node has**. A tool call would end the
turn and emit on the matching port, and the author would wire each port to its
path. One node, one place to edit the route list, no handle nodes.

## Decision

Keep routes and transfers as **loop handles on the canvas**. Do not add
configurable output ports to agent nodes.

The runtime does not support a node whose port set depends on its settings:

- **Ports are fixed by the definition.** `defineReactiveNode` probes `bind` once
  with a context that carries no params and records `inputsConfigs` and
  `outputsConfigs` for the registry and the palette
  ([REACTIVE_NODES](../reference/REACTIVE_NODES.md#definereactivenode-lifecycle)).
  A port count taken from a param cannot be known at that point.
- **Loading enforces them.** `repairWorkflowGraph` drops saved edges that point
  at a port the definition does not have, so a route port that exists only on
  one instance would be stripped when the workflow is opened.
- **No dynamic port set exists to build on.** The only dynamic port metadata is
  the wire type (`wireType: "dynamic"` with `fromInput`,
  [ADR-042](./042-runtime-editor-runner.md)) and the growth of slots on an
  existing multi-input port. Neither adds a named output.
- **Precedent.** Path-choice nodes (Review, Critique) have fixed ports
  (`accept` / `feedback`). [ADR-021](./021-sub-agent-registration-port-routed-spawn-nodeid-filter.md)
  chose to work without dynamic outputs for the same reason.
- **Editing ports of a placed node** also means removing or re-validating the
  edges on the ports that disappear, in the editor, the saved file, the UI and
  the generated MCP metadata. That is a new mechanism, not a field.

The handle needs none of it: its ports are static (`tool`, `task`,
`taskResult`), the route set is the set of handle nodes on the canvas, and a
tool call already ends in the loop through the existing `tool-handle` wire.

## Alternatives considered

| Option                                              | Why not                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Configurable output ports on the agent node         | Needs per-instance port metadata through definition, registry, repair, UI and MCP (above) |
| Fixed control tools with static ports (path-choice) | Binary or fixed set; the author cannot add a route without a new node type                |
| Structured LLM output into `common-switch`          | Needs typed arguments and a structured-output contract; out of scope in epic 52           |
| Runtime-created routes                              | Needs a mid-run editor mutation (TBD-011) and a second run scope                          |

## Consequences

- (+) No runtime, SDK or loading change. Routing and transfer are an authoring
  pattern over shipped nodes, covered by tests.
- (+) Each route is a visible node with its own `name`, `description` and chain,
  so the agent sees one tool per path and the author sees the same on the
  canvas.
- (+) Return versus transfer is chosen per handle, not per agent.
- (−) A router with many paths is many nodes, and there is no single list to
  edit. Equal handle names get an index suffix the model cannot tell apart, so
  the author names each one.
- (−) Route descriptions live on the handles, not on the agent.

## Exit criteria

Revisit when the runtime can give a node instance its own port set (port
metadata persisted per instance and honoured by the definition, registry,
repair, editor and UI). A `routes` field on an agent could then be sugar that
produces the same tool handles; the loop-handle contract would not change.
