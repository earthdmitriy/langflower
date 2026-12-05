---
kind: feature
owner: docs
covers: []
status: current
---

# Visual workflow editor

## Goal

Let a user compose an LLM chain by dragging nodes onto a canvas and wiring
them together — without writing code — and see the result of every edit
immediately.

## Core Principles

- **Direct manipulation** — nodes and connections are placed and rewired by
  mouse, not by editing JSON or config files.
- **Type-safe wiring** — a connection is only allowed when the source and
  target port types are compatible; invalid connections are rejected at
  drop time, not discovered at run time.
- **Edit primitive values without a wire** — simple values (string, number,
  boolean) can always be entered directly on the node, whether or not that
  port is ever connected.
- **A wire always wins** — if a port is connected, its on-node control is
  disabled and the wired value is authoritative.
- **Every edit applies to the live graph immediately, saving to disk is a
  separate step** — there is no "apply" button for an edit itself: add a
  node, draw a wire, or type into a field, and it is part of the graph right
  away and visible in every other open tab. Writing that graph to disk under
  its current name is the explicit **Save** action described in
  [workflow-management.md](workflow-management.md), which is also what
  clears the "unsaved changes" indicator.

## Feature Details

The editor screen has four areas:

- **Left palette** — every available node type, grouped by category, that
  can be dragged onto the canvas. Collapse it with `<<` on the Palette title
  row; a floating `>>` at the canvas top-left restores it (`Show palette`
  tip to the right). Visibility is shared across tabs and survives restart
  (`paletteVisible` in project `langflower.jsonc`; missing key = shown).
  Less-common / dual-surface graph I/O types live under a collapsed
  **Advanced** group
  ([ADR-023](../../adr/023-palette-palettesecondary-collapsed-advanced.md)).
- **Center canvas** — the interactive graph: place node instances, draw
  connections between ports, move/delete nodes and edges, pan and zoom, a bottom-right "Arrange nodes" button (the server lays out every node: no
  overlaps, loops together with return nodes below the main flow, fewer
  crossings; disabled while running), and a bottom-right "Fit to nodes"
  button that zooms and pans the viewport to show every node with a small
  margin (synced to other tabs like any viewport change).
- **Right panel** — either the work log (execution order and outputs) when
  nothing is selected, or the selected node's full parameter/port view
  (including hidden ports and panel-level settings) when a node is clicked.
- **Top toolbar** — workflow load/save/rename/delete, reload node palette,
  and the active project directory. Run/Stop and the chat composer live in
  the right panel's feed instead — see
  [feed-panel.md](feed-panel.md) and [workflow-execution.md](workflow-execution.md).
- **Transport disconnect** — when the WebSocket status becomes
  `disconnected`, a full-viewport overlay blocks the editor (palette,
  canvas, toolbar, composer). A background probe retries `/ws` every few
  seconds and reloads the page when the server is reachable again. The
  overlay does not appear while status is still `connecting`.

**Placing and connecting nodes:**

- Dragging a node from the palette onto the canvas creates a new instance
  with a generated id and default name. While a run is active, palette rows
  are not draggable (`cursor-not-allowed`) and canvas drop does not add a
  node.
- **Unlock live edit** (lock button, bottom right, shown during a run) allows the
  edits a run can take: adding a tool node that has no inputs or settings, and
  connecting or disconnecting an agent's tools. The agent uses the change on its
  next step. Everything else stays locked. The button applies to the current tab.
- Dragging from an output port to an input port creates a connection, if the
  two port types are compatible. Incompatible connections are refused with
  no edge drawn.
- A node can have at most one connection into any given input port; wiring a
  new source to an already-connected input replaces the previous connection.
- Combining several values into one input is always explicit, never an
  implicit side effect of wiring two sources to the same port. A node author
  opts a port into accepting multiple incoming wires (e.g. combining several
  text values); those ports grow an extra empty slot automatically as each
  slot gets wired, so there is always exactly one free slot to connect next.
  A user can also drop a dedicated **Merge** node to explicitly wait for
  several upstream branches and combine them into one value.
- Hovering a port shows its name, type, and description; wired ports offer a
  one-click disconnect. Edges can also be selected and removed with Delete.
- Deleting a node reconnects wires along a continuation that node declares.
  A passthrough output (`fromInput`, such as Preview **output** or Delay
  **value**) and an output marked `rewireFrom` (Review Gate **response**
  continues **result**) splice the single incoming wire onto every compatible
  outgoing wire of that output. When several wires feed that input and the
  output accepts only one source, those wires leave with the node. Outputs
  without a continuation (Preview **text**, Review Gate **feedback**)
  disconnect with the node. A splice that would loop a node back to itself
  is skipped. Deleting a chain of nodes splices one node at a time, so
  `A → B → C → D` with `B` and `C` both removed becomes `A → D` when each
  middle node declares that continuation.

**Editing values on a node:**

- String/number/boolean input ports show an editable control directly on the
  node body by default — no need to open the side panel or wire in a literal
  value.
- Multiline and markdown fields on the node, and the same unwired fields in
  the inspector, have an **Expand** control. It opens a tall editor (max
  width 700px) for long prompts. Keystrokes there write through the same
  `editor.updateNode.requested` path as the small field. Expand is not shown
  once a wire is connected to that input.
- That inline control is greyed out (read-only) on the canvas and in the
  inspector the moment a wire is connected to the port, since the wire's
  value is what actually gets used. Unwired inline fields and the node
  **label** are also locked while a run is active (`cursor-not-allowed` on
  disabled controls).
- Some fields (e.g. structured JSON, long text, non-primitive types) only
  ever appear in the right-hand parameter panel, not inline on the node.
- While a workflow is running, ports with a "preview" style inline field show
  the live value flowing through them instead of the design-time value.

**Reload and recover from broken custom nodes:** a toolbar action re-scans
and re-registers custom node packages; if a custom node fails to compile, the
palette reports the compilation error instead of silently dropping the node.

## Implementation Details

- Canvas rendering is built on ngDiagram; the port layout, sizing, and
  drag/connect contract (and a running incident log of past canvas bugs) is
  documented in [packages/ui/docs/DIAGRAM_CANVAS.md](../../../packages/ui/docs/DIAGRAM_CANVAS.md).
- Editor layout / feature-folder map: [packages/ui/AGENTS.md](../../../packages/ui/AGENTS.md)
  (§ Feature Structure, § Palette sidebar, § Inline editing).
- Diagram ↔ workflow graph mapping:
  `packages/ui/src/app/services/bridge-diagram.ts`;
  port id prefixing: `packages/ui/src/app/diagram/diagram-port-id.ts`.
  Do not restore `workflow-diagram.mapper.ts` or `single-input-edge.ts`.
- Multi-wire ports (`multi: 'merge' | 'combine'` on a port definition) and their
  dynamic slot growth: `packages/ui/src/app/diagram/resolve-diagram-node-ports.ts`
  (`resolveNodePorts`), documented in
  [packages/ui/docs/DIAGRAM_CANVAS.md](../../../packages/ui/docs/DIAGRAM_CANVAS.md)
  § Multi input ports. Dedicated combining node: `common-merge`
  (`packages/common-nodes/src/flow/merge/node.ts`), see
  [node-library.md §7.1](node-library-catalog.md#71-logic).
- Connection type-compatibility rules:
  `packages/shared/src/validators/connection-validator.ts` (`canConnectPorts`).
  The UI does not host `diagram.config.ts`.
- Palette catalog and node metadata: `packages/ui/src/app/features/palette/`;
  secondary → Advanced: [ADR-023](../../adr/023-palette-palettesecondary-collapsed-advanced.md);
  reload/compile-error flow described in [docs/architecture/ARCHITECTURE.md](../../architecture/ARCHITECTURE.md)
  and spec.md (`docs/_archive/spec.md`) §4.
- Inline vs panel field placement, port descriptors, and canvas layout timing
  background: [docs/architecture/ui/NG_DIAGRAM.md](../../architecture/ui/NG_DIAGRAM.md), spec.md (`docs/_archive/spec.md`) §3.2.
- Node-authoring conventions for adding a new node to the canvas: [docs/reference/NODES.md](../../reference/NODES.md).
