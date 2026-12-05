---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/langflower-tools/**'
status: current
---

# Langflower Tools

Pack node: emits bus-backed tools for agent inventory. **Unsafe** graph /
compile actions — an agent can call them only if this node’s `tools` port is
wired in (starter Helper / Writer already do).

Local `emitRegistrationTools` peeks this node’s seeded ExecutionContext
for bus RPC. Other packs keep `defineToolRegistrations` (agent `toolCtx`);
do not put that peek in the author SDK factory.

Tools: `compile_custom_nodes`, `arrange_canvas`, `list_workflows`,
`read_workflow`, `describe_node_types`, `edit_workflow`, `read_node` and
`edit_node`. The wire is the
user's consent: an agent without this node cannot change any workflow. There is
no other permission.

The workflow tools are direct server calls (`workflow.list`, `workflow.read`,
`nodeTypes.describe`, `workflow.edit`, `node.read`, `node.edit` on the
Langflower Tools RPC); they answer
with text for the agent, prefixed `{ ok: false }` on failure.

- `list_workflows` — name, id, and which workflow is open or running.
- `read_workflow({ workflow? })` — the topology: nodes as id, type and label
  (the caller marked "(you)") and wires as `node.port → node.port`.
- `describe_node_types({ types?, parts? })` — one line per type; with `types`,
  the full description, input ports (wire type, inline value kind, default,
  options), output ports and settings (default, options the project resolves);
  `parts` picks some of `description` / `inputs` / `outputs` / `settings`.
- `edit_workflow({ workflow?, edits })` — `workflow` is `"current"` (default), an
  id or name, or `{ "create": "Name" }`. `edits` are topology only: `addNode`
  (`ref`, `type`, `label?`, `position?`) / `removeNode` / `addWire` /
  `removeWire`; nodes are named by id, label, or the
  `ref` of a node added earlier in the batch, wire ends as `"node.port"`. Every
  edit is checked on a scratch copy first; if one fails, nothing changes and
  each failure has its reason. A workflow that is not open is written to its
  file (arranged when nodes came or went). The open workflow changes through
  the canvas edit paths, so every tab sees it, then arranges and zooms to fit
  (`editor.fit`); the user saves it. During a run these pass: new nodes and
  wires, wired by the runner at once (a gate beside the agent's loop: a value
  node → gate → previews, or a loop handle the agent calls to run the gate);
  a **self-contained tool pack** (`defineToolRegistrations`: no inputs, settings
  or host access) and wiring or unwiring agent `tools` (callable from the
  agent's next step; tool wires go in an edit of their own). Removing nodes
  waits for the run to stop.
- `read_node({ workflow?, node })` — one node as the inspector shows it: each
  `uiSchema` setting (value or default, options, configured models), the tool
  permission table (a decision per wired tool) and each input that takes a
  value (value or default, options, or the wire that feeds it).
- `edit_node({ workflow?, node, label?, settings?, inputs? })` — the inspector
  edit path (`applyEditorUpdateNode`) for the open workflow, the file for
  others. Only the fields passed change: `rolePreset` applies the preset's
  params first, `toolPermissions` merges `{ toolId: decision }` into the table.
  Values are checked against options; wired inputs take no value. During a run
  settings apply at the next start; labels and input values change now (the
  input is connected to the new value, the node is not rebuilt).

`try_node({ nodeType, inputs?, settings?, timeoutSeconds? })` (`node.try`) runs
one compiled **custom** node once, off the canvas and beside any run. The server
builds its real run context (`buildExecutionContext`, project permissions; no one
answers permission asks), feeds the given inputs (others get their inline default),
and reports every output value and error until the outputs go quiet or the time
runs out (default 60 s, at most 600). Values of streaming ports such as `progress`
are reported but do not end the try.

`arrange_canvas` (no args) emits `editor.arrange.requested` — same as the
canvas **Arrange** button. The server lays out every node (no overlaps, loops
kept together, return nodes in a lane below the main flow, fewer crossings),
changes positions only, and marks the workflow unsaved. It works during a run
too.

`compile_custom_nodes`: same intent as Custom → **Update**
(`customPalette.update.requested` → `customPalette.snapshot`). After writing
`.ts`, call with no args (fingerprint miss). Pass `{ force: true }` to rebuild
when hashes match. Failures also write pack `COMPILATION_ERRORS.md`.
