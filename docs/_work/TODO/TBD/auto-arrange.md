---
kind: work
owner: docs
covers: []
status: current
---

# Auto-arrange: one command to lay out the whole canvas

**Status:** TBD — implemented and wired; kept here for the open limits below
(calibration of the modelled geometry). The
result is a heuristic, not an optimal layout; read
[§ Verdict](#6-verdict-and-recommendation).

**Wired:** payload-free bus intent `editor.arrange.requested` (server handler
`applyEditorArrange`, reuses the `editor.updateNodes` broadcast), the canvas
**Arrange** button (enabled during a run; positions only, like Fit), the `arrange_canvas` tool in
`langflower-tools`, and an MCP tool (`editor_arrange_requested`, allowlisted
individually; other `editor.*` stay internal).

**Implemented:** the pure module
[`packages/shared/src/workflow/arrange/`](../../../../packages/shared/src/workflow/arrange/arrange-workflow.ts)
(persisted graph + node definitions in, arranged graph out; custom code, no new
dependencies), with unit tests and a corpus test over every shipped workflow
(`packages/server/src/workflow/arrange-corpus.test.ts`). Modelled wire
crossings across the corpus: 240 → 134, zero overlaps. Beyond this
document: both lane placements and every plausible loop entry are tried and
the best kept; a loop is entered through the member whose returning wires land
on multi-input (feedback) ports. **No quality gate:** arrange always applies,
even when the hand layout scores better on the modelled crossings (a button
that silently does nothing reads as broken; decided after `agents-dialog` was
rejected by the gate). A handful of small workflows (`gate`, `fixer`,
`simple-coder`) still come out 1 crossing worse than the hand layout by the
model.

## 1. Intent

### Scope

One command that repositions **every node** of the current workflow.

### Goals (in priority order)

1. **No node overlap** — hard constraint, must always hold.
2. **Fewer wire crossings** — minimize, not eliminate.
3. **Visual clarity** — flow reads left → right, a loop reads as a loop, tool
   and handle wires do not cut through unrelated nodes.

### Surfaces

- **Canvas button**, next to the existing fit-to-viewport control in the
  canvas toolbar.
- **`langflower-tools` pack node**, as a new tool beside `compile_custom_nodes`
  (see [NODE.md](../../../../packages/common-nodes/src/langflower-tools/NODE.md)).
  Agents can then tidy a graph they just edited.

### Why TBD

A crossing-minimal layout is NP-hard in general, and workflows here are
**cyclic** (feedback edges, review gates) with **nested** loops. The question
is whether a _reliable, deterministic_ algorithm exists for that input class.
This document compares options and picks one, or says no.

## 2. Input model (what the algorithm sees)

Facts from the current code:

- Graph = `nodes[]` + `edges[]` in `WorkflowNodeUiState`. A node has
  `ui.position {x, y, width?, height?}`. Size is optional and often absent;
  the effective size comes from `defaultCanvasSize` on the node definition
  plus UI-only measurement (`node-content-min-size.service.ts`), which the server never sees.
- Edges are port-to-port: `fromPort: [name, index]` → `toPort: [name, index]`.
  Inputs render on the left, outputs on the right, in row order
  (`node-port-layout.css`). Port row order is therefore a layout input.
- Real graphs are small. Shipped workflows: `langflower-dev` 18 nodes /
  24 edges, `kb-rag` 7 / 8, `agents-dialog` 5 / 7. Design for ≤ 100 nodes.
- **Cycles are normal.** In `langflower-dev`: `plan ↔ router`,
  `coder ↔ review gate`, and the gate output also feeds `plan`. A larger
  loop contains smaller ones (inner `coder ↔ gate` inside outer
  `plan → … → coder → … → plan`). That is the "nested loops" problem.
- **Fan-in hubs.** A `tool-collection` or `memory-tools` node feeds several
  agents; its wires are the main source of crossings.
- A graph can be disconnected (several independent chains).
- A single-node move while a run is active is rejected by the graph lock
  (`editor.updateNode.requested` returns `[]` for `position`/`ui`). Arrange
  is the exception: it only moves positions, so it stays enabled during a
  run, the same as Fit.

## 2a. Node geometry: size and port positions

Layout quality depends on where wires actually attach, not on node centers,
and on real node sizes. Facts from
[DIAGRAM_CANVAS § Port layout rules](../../../../packages/ui/docs/DIAGRAM_CANVAS.md#port-layout-rules-ng-diagram)
and the canvas code:

**Size**

- Users resize nodes (SE handle → `resizeNode`); the result persists as
  `ui.position.width/height`. Absent values mean "default size / auto-size".
- The content floor (`NodeContentMinSizeService`, default min 160×72) is
  live UI state, not persisted. A persisted size can therefore be smaller
  than what the UI would allow after a content change; arrange must not rely
  on it being valid.
- Some nodes use `autoSize: true` (many output rows: Agent, LLM), so their
  height depends on content, not on stored data.
- Size is part of the user's intent. **Arrange moves nodes; it never
  resizes them** (v1). A node the user made large stays large and is packed
  as that large box.

**Ports**

- Inputs attach on the **left edge**, outputs on the **right edge**; no
  top/bottom ports. A port's vertical position is the **center of its row**,
  so it is `node.y + rowOffset`, where `rowOffset` depends on the header,
  the stack order (**inputs first, then outputs** in `SideRow` mode), and
  each row's height (inline fields and previews make rows taller).
- `PairRow` nodes (`router`) put an input and an output on the **same Y**.
- Port dots protrude by `--lf-node-chrome-padding-x` (default 20 px) outside
  the node box. The horizontal gap between layers must be ≥ both nodes'
  protrusions plus a wire stub; node-box-only gaps cause wires to start
  inside neighbouring nodes.
- Hidden input ports (wire-only / preview) have no row and no anchor.
- Wires end at specific rows, so a **node's own port order decides which
  neighbour goes above which**: an output on row 1 and an output on row 3
  feeding two different consumers should place those consumers in that
  order.

**Consequences for the algorithm**

1. Crossings are counted between **port anchors**, not node centers.
2. Crossing-reduction ordering uses the port's row index (barycenter of
   anchor Y), not the node's.
3. Final Y assignment aligns connected anchors where possible (a wire
   between two ports on the same Y is a straight line — the best wire
   there is), then resolves overlaps using real heights.
4. Layer gaps and vertical gaps come from real sizes plus port protrusion,
   not constants.
5. Back edges (output → an earlier node's input) leave on the right and enter
   on the left, and the UI routes them as U-shapes below/above the nodes in
   between, so they need clearance in the **inter-layer gap** and a free
   horizontal lane outside the node rows; each back edge adds to the gap
   width and the loop block gets vertical padding.

**Geometry input — LOCKED: server-side model, never measured.** The UI is
stateless and arrange runs on the server (see
[§ 6 decision 2](#decisions-to-lock-before-implementation)), so geometry is
always **derived from persisted data plus a heuristic model**:

```text
NodeGeometry = {
  size: { width, height },                      // modelled render size
  ports: { [portId]: { side: 'in'|'out', dy } } // modelled anchor offset from node top
}
```

- **Size:** persisted `ui.position.width/height` when present (this covers
  user-resized nodes), else `defaultCanvasSize` from the node definition,
  else the model below. Never smaller than the modelled content floor.
- **Port anchor `dy`:** header height + sum of preceding row heights + half
  of the port's own row. Row height = nominal row height, plus extra for rows
  with an inline field or preview (per-port-type constants). `PairRow`
  nodes share one `dy` for the input and output.
- **Wire path:** the UI draws **rectangular (orthogonal) wires**: ngDiagram's
  built-in `orthogonal` routing, wrapped by
  [`back-edge-aware-orthogonal-routing.ts`](../../../../packages/ui/src/app/features/canvas/utils/back-edge-aware-orthogonal-routing.ts).
  The wrapper only changes one case: the lower leg of a **two-node loop**
  (A→B and B→A) takes a U-route below both node boxes; everything else is
  the built-in. The server models this as a rectilinear polyline:
    - forward edge: horizontal stub out of the source anchor → one vertical
      run at an x inside the inter-layer gap → horizontal stub into the
      target anchor (H-V-H);
    - back edge: stub right → vertical run → horizontal run **below or
      above** the layers it spans → vertical run → stub into the target
      (U-shape), needing a free lane;
    - two-node loop: the lower leg is the U-route below both boxes.
      Crossings are counted between these polylines (H×V intersections), not
      straight lines; this also lets the arranger give each vertical run its own
      x in the gap so parallel wires do not overlap. The model is a proxy of
      ngDiagram's output, **not verified against the built-in's exact elbow
      placement** (where in the gap the vertical run sits, corner rounding);
      confirm it in the spike by comparing modelled and rendered paths on
      `langflower-dev`.
- **One module owns every constant** (header height, row heights, port
  protrusion, gaps) so calibration against the real canvas is a one-file
  change. Calibration is manual: render a reference workflow, compare
  anchors, adjust constants. Wrong constants degrade quality (misaligned
  wires, extra crossings) but never break the guarantees: overlap-freedom is
  computed against the modelled boxes plus a safety margin.
- **Accepted limitation:** nodes whose rendered height depends on content the
  server cannot see (long previews, auto-sized agents with many ports) can be
  under- or over-estimated. The safety margin absorbs most of it; residual
  overlap of a few pixels is a known risk, not a bug. Do not add UI
  measurement to fix it; extend the model instead.
- The result reports `geometry: 'modelled'` so agents/UI know positions are
  approximate with respect to rendering.

## 3. Constraints on any solution

| Constraint           | Meaning                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------- |
| Deterministic        | Same graph → same positions. No random seeds; stable tie-break by node id. Needed for tests. |
| Idempotent           | Running it twice changes nothing the second time.                                            |
| Always applies       | No quality gate (removed): a no-op button reads as broken, so the result is always applied.  |
| Single undo          | One user action = one history entry (or one snapshot restore).                               |
| Server-side, no DOM  | The UI is stateless; geometry is modelled from persisted data, never measured.               |
| Thin server          | Server is transport only; the algorithm must live in a pure module, not in `server`.         |
| No barrels, no `any` | Repo rules; the module is plain functions with `Result` for failures.                        |

## 4. Options

### A. Layered (Sugiyama) with cycle breaking

Classic pipeline: break cycles (reverse a feedback arc set) → assign layers →
order nodes inside layers to cut crossings (barycenter sweeps) → assign
coordinates. Back edges are drawn right-to-left as normal wires.

- **Pro:** best-known fit for left-to-right dataflow; deterministic;
  mature (ELK `layered`, dagre).
- **Con:** minimum feedback arc set is NP-hard, so the heuristic picks
  _a_ set; crossing minimization is heuristic too. Loops are not kept
  visually contiguous — a nested loop can be smeared across layers.
- **Cost:** library adoption (ELK ≈ 1+ MB, async/worker; dagre is
  unmaintained and has no ports) or ~600 lines custom.

### B. SCC condensation + recursive layered layout (recommended core)

Treat each strongly connected component (a loop) as a unit.

1. Tarjan SCC → collapse each SCC into one super-node → the result is a DAG.
2. Layered layout (option A) on the condensed DAG.
3. Recurse **inside** each SCC: pick an entry node (the one with an incoming
   edge from outside, ties by id), drop that SCC's back edges (DFS from the
   entry), which exposes any **nested** SCCs; condense and lay those out
   the same way; repeat until a component is a single node.
4. Expand: each super-node's bounding box is the footprint of its inner
   layout; compose bottom-up into absolute coordinates.

- **Pro:** nested loops are handled by construction, depth is bounded by
  node count; every loop stays contiguous (a loop reads as a block); fully
  deterministic; overlap-free by construction (boxes are packed, not
  nudged).
- **Con:** still heuristic for crossings (inside each level). A loop with
  heavy edges to many outside nodes becomes a large opaque block that forces
  long wires around it. Entry-node choice changes the look of the loop.
- **Cost:** ~800–1200 lines in a pure module (ELK hierarchical mode would
  shrink this but is excluded — see decision 1).

### C. Force-directed (d3-force style)

- **Pro:** trivial to add; handles any topology.
- **Con:** **not deterministic** without fixed seed and fixed iteration
  order; ignores port sides, so wires run backwards; overlaps need a
  second collision pass; crossings are not part of the energy. Fails goals 2
  and 3. **Rejected.**

### D. Planarization / orthogonal (Tamassia, topology-shape-metrics)

- **Pro:** theoretically minimizes crossings (on planar-ish inputs).
- **Con:** heavy, complex, and no maintained JS library; the node-with-ports
  model is awkward. Overkill for ≤ 100 nodes. **Rejected.**

### E. Overlap removal only (nudge)

Keep user positions, push colliding nodes apart.

- **Pro:** respects the user's mental map; small, deterministic, fast.
- **Con:** does nothing for crossings; goals 2 and 3 unmet.
- **Use:** as the **fallback** and as a mode ("Resolve overlaps"), not as
  the main answer.

### F. Hybrid: B + local crossing refinement + quality gate

Option B, then a bounded local-search pass (swap adjacent nodes in a layer
if the crossing count drops; fixed iteration cap; stable tie-break). An
earlier version added a **quality gate** that kept the input when the result
scored worse; it was **removed** because rejected arrangements made the button
look broken.

### G. Implicit clusters (arrange tightly coupled nodes into blocks)

Derive clusters from the graph, persist nothing, lay each cluster out as a
block, then lay the blocks out. Two ways to derive them:

- **G1. Structural rules (deterministic, cheap).** Loops (SCCs) are already
  clusters in option B. Add _attachment clusters_: a node whose only role is
  to feed one consumer (handle/provider/tool-collection with a single
  consumer, e.g. `embed-provider` → `search-handle`) is glued next to that
  consumer and moves with it. Fan-in hubs with several consumers stay free.
- **G2. Community detection** (label propagation / Louvain on edge
  weights). Finds soft clusters without loops.
    - **Con:** a second heuristic stacked on the layout heuristic; hubs
      (tool collections, memory tools) couple to everything and blur
      communities; a small edit can reshuffle whole clusters, so the layout
      "jumps" between runs; the user cannot see why nodes were grouped (no
      boundary on canvas).
    - Needs weights (port type? edge count?) that are product decisions
      nobody has made.

**Assessment:** G1 is a cheap extension of B and fits the "lightweight,
custom module" preference. **Adopt G1.** G2 is **rejected for v1**: unstable
and unexplainable for a gain that graphs of ≤ 100 nodes rarely need.

### H. Explicit clusters (user-defined subgraphs, as in ComfyUI)

The user (or an agent) groups nodes into a named subgraph; the layout treats
each group as a compound node.

- **Pro:** the user's intent is explicit; hierarchy is stable and visible;
  layout becomes easier and more predictable because groups are boxes the
  user chose; large graphs become readable; agents could build modular
  workflows.
- **Con (large scope, not a layout feature):**
    - Persisted schema change in `@langflower/shared` (group membership,
      group UI state), migration for existing workflows.
    - Execution semantics must be decided: pure visual grouping, or a real
      subgraph with its own boundary ports (Comfy-style reusable node)?
      The second touches runtime, editor, and the bridge protocol.
    - Canvas: ngDiagram group support, collapse/expand, port proxying across
      the boundary, drag-in/drag-out, selection rules.
    - Bus protocol, MCP tools, session snapshots, and the Feed/visit
      boundary all gain a new concept.
- **Assessment:** valuable but a separate epic with its own product
  decision. It does **not** replace auto-arrange (ungrouped graphs still
  need a layout) and is **not required** for it. **Out of scope here.**
  Design option B so the recursion consumes a generic _cluster tree_
  (`cluster = { members, children }`): today the tree comes from SCCs and G1
  attachments; if explicit groups ever ship, they feed the same tree and
  arrange needs no rewrite.

## 5. Trade-off summary

| Option        | Crossings | Loops contiguous | Deterministic | Overlap-free | Effort | Verdict          |
| ------------- | --------- | ---------------- | ------------- | ------------ | ------ | ---------------- |
| A layered     | good      | no               | yes           | yes          | M      | acceptable       |
| **B SCC+rec** | good      | **yes**          | yes           | yes          | M–L    | **core**         |
| C force       | poor      | no               | no            | needs pass   | S      | rejected         |
| D orthogonal  | best      | n/a              | yes           | yes          | XL     | rejected         |
| E nudge       | unchanged | n/a              | yes           | yes          | S      | fallback mode    |
| **F hybrid**  | good+     | yes              | yes           | yes          | L      | **recommended**  |
| G1 attachment | good+     | yes              | yes           | yes          | S      | **adopt** (on F) |
| G2 community  | unclear   | soft             | yes, unstable | yes          | M      | rejected (v1)    |
| H explicit    | good      | yes (by user)    | yes           | yes          | XL     | separate epic    |

## 6. Verdict and recommendation

**Verdict: implementable, but only as a deterministic heuristic.** An
optimal (crossing-minimal) layout for cyclic, nested graphs is not
achievable in general and the feature must not promise it. A _reliable_
outcome is achievable: **zero overlaps (guaranteed), crossings usually
reduced (not guaranteed per workflow), loops visually grouped, reproducible
output.** That meets goals 1 and 3 firmly and goal 2 on a
best-effort basis.

**Recommend option F** (B plus bounded refinement plus gate), plus G1
attachment clusters, with E as the fallback when the gate rejects a result.
Explicit clusters (H) are a separate epic; the recursion is built on a
generic cluster tree so H can plug in later.

If the team requires _provably minimal crossings_ the honest answer is
**not implementable**; the spec should then be closed as won't-do and only
option E shipped.

### Decisions to lock before implementation

1. **Engine — LOCKED: custom pure module, no new dependencies.** The
   product stays lightweight; ELK/dagre/d3 are not imported. Rejected
   alternative: ELK (large bundle, async/worker boundary, its cycle breaking
   can disagree with our SCC grouping). Cost accepted: we own and test the
   layering, ordering, and packing code. The spike still has to confirm
   quality on `langflower-dev` and a synthetic nested-loop graph.
2. **Where it runs — LOCKED: on the server.** The UI is stateless, so the
   UI button and the tools node both just emit one intent; the server
   computes and commits. The algorithm is an isolated, deterministic pure
   module (`arrangeWorkflowGraph(graph) → Result<positions>`, geometry model
   inside) with no I/O, unit-testable without a browser. Module home is
   still open: `@langflower/shared` fits its no-I/O rule, but check
   [PRINCIPLES](../../../architecture/PRINCIPLES.md) and
   [NAVIGATION](../../../architecture/NAVIGATION.md) — `@langflower/server` must
   stay thin (transport/composition), so the module should not live in
   `server` itself; the server only calls it. Cost accepted: port and wire
   positions are heuristic (see [§ 2a](#2a-node-geometry-size-and-port-positions)).
3. **Geometry — LOCKED: modelled on the server**
   ([§ 2a](#2a-node-geometry-size-and-port-positions)). No UI measurement
   path. Arrange never resizes nodes.
4. **Apply path:** batch the updates and commit as one change.
    - Today: one `editor.updateNode.requested` per node (no batch).
    - Server-side compute makes this simple: a payload-free
      `editor.arrange.requested` intent; the server reads the session
      document, runs the module, writes all positions, and broadcasts
      `editor.updateNodes` once.
    - Leaning: **new intent** (not a loop of per-node updates), so it is atomic, lock-checked once, and one
      history entry. Needs approval since it touches the WS protocol
      ([ADR-012](../../../adr/012-internal-websocket-bus-rest-for-bulk-escape-hatches.md)).
5. **Tools-node tool:** add `arrange_canvas` to
   [`langflower-tools`](../../../../packages/common-nodes/src/langflower-tools/node.ts).
   It is an unsafe graph-mutating tool by the pack's definition; no extra
   gating beyond wiring the `tools` port. Returns before/after counts.
6. **Options surface:** v1 has none (one button, one tool, no
   parameters). Possible later: `scope: all | selection`, direction
   (LR/TB), "overlaps only".
7. **Pinned nodes:** v1 ignores them (arranges everything).

## 7. Algorithm sketch (option F)

```text
arrange(graph, geometry):
  1. Build adjacency from edges; self-loops and parallel edges collapse for layout.
  2. For each weakly connected component (stable order by min node id):
       layoutComponent(component)
  3. Stack/shelf-pack components (left→right, wrap by canvas width budget).
  4. Quality gate: count overlaps + crossings vs. input; keep the better.

layoutComponent(nodes):
  SCCs = tarjan(nodes)                       # stable: sort members by id
  dag  = condense(SCCs)
  for scc in SCCs where size > 1:
    entry   = entryNode(scc)                 # external incoming, tie by id
    back    = backEdges(DFS(entry))
    fb      = tails(back)                    # feedback nodes -> lane below (§7a)
    inner   = scc minus back edges minus fb
    block   = layoutComponent(inner nodes)   # recursion exposes nested loops
    block   = placeFeedbackLane(block, fb, back)  # lane + left/bottom margins
    scc.box = block.boundingBox, block.relativePositions
  layers = longestPathLayering(dag)          # then compact
  order  = barycenterSweeps(layers, portAnchors, maxSweeps = 24)  # anchor Y, not node center
  order  = adjacentSwapRefine(order, maxPasses = 8)               # crossings between anchors
  coords = assignCoordinates(layers, order, geometry)             # align anchors, real heights,
                                                                  # gaps = protrusion + back-edge lanes
  return compose(coords, scc.relativePositions)
```

Notes:

- Barycenters use **port row index** so wires from an upper output stay
  above wires from a lower output.
- Hub wires (tool/memory collections): placed in a layer left of all their
  consumers; their consumer order is the tie-breaker for the hub's row.
- Back edges are the _only_ wires allowed to flow right → left.
- Every loop (`maxSweeps`, `maxPasses`) has a hard cap; the output never
  depends on wall-clock time.

### 7a. Feedback lane rule (loop return nodes go below the main flow)

Product rule (from the canvas): in a loop, the **feedback node** — the node
that emits a back edge, e.g. Review / Review Gate / Chat Loop returning to an
agent's `feedback` input — sits **below** the main flow, not further right.
The back edge then reads as a short return path under the loop instead of a
long wire across the whole row. Reference: Helper (main row) with Review
directly beneath it, `Review.feedback` wrapping back to `Helper.feedback`.

Definitions (per SCC, after dropping back edges by DFS from the entry node):

- **Spine** — the forward path(s) through the loop starting at the entry;
  nodes on it form the **main row** and use the normal layers.
- **Feedback node** — a spine-side node that is the **tail of a back edge**
  and is not needed to reach any other loop member. Its _other_ outputs
  (e.g. `response` → next stage) are ordinary forward edges and may leave
  the loop to the right.

Placement:

1. The feedback node goes into the **feedback lane**: a row below the lowest
   node of the loop's main row (use the real/modelled heights; a tall node
   like an Agent with many ports pushes the lane down).
2. Horizontally it sits in the **same layer column as its forward
   predecessor**, offset right by one port-protrusion step so the predecessor's
   output wire does not run straight into its own node's edge. This is the
   Helper → Review pose from the canvas.
3. Its back edge leaves right, drops to a lane **below** the feedback node,
   runs left under the whole loop, and rises on the **left** side of the
   target to the target's `feedback` input port. The block therefore reserves
   a left margin and a bottom margin for the lane.
4. Several feedback nodes in one loop (e.g. Gate → `coder` and Gate → `plan`)
   stack as separate lane levels, ordered so wires do not cross: the back edge
   that returns **furthest left** takes the **outermost** (lowest) level.
5. **Nested loops:** the rule applies recursively. An inner loop is a block
   inside the outer main row with its own lane underneath it; the outer loop's
   lane goes below the whole outer block (inner lane included), so inner
   return wires stay inside outer ones and never cross them.
6. Several feedback nodes are not required to share a lane row; if two are
   in non-overlapping columns they may share one row to save height.

Consequences and trade-offs:

- The main row stays a clean left-to-right flow; the lane absorbs all return
  wires, so crossings between forward and return wires drop sharply.
- Blocks get taller (lane height + clearance). Acceptable; the layout is
  wider than tall by default.
- The predecessor → feedback-node wire goes from a right-edge output to a
  left-edge input of a node below it, so it is a short S/U-shaped wire. That
  is the accepted look (it is what the canvas shows today) and it is cheap:
  one bend pair in the gap.
- A feedback node that is also the loop's exit (Review with a `response`
  going on to the next stage) keeps its forward wire going right. The next
  stage is placed on the main row **after the loop block** (the block's
  width includes the lane column), not in the lane row.
- Self-loops (a node feeding its own input) have no lane; they stay as a
  small wire on the node.

Pseudocode additions: in `layoutComponent`, after `inner = scc minus back
edges`, classify `feedbackNodes = tails(backEdges)`; lay out `inner −
feedbackNodes` as the main row; then `placeLane(feedbackNodes)` as above;
the block bounding box includes lane and margins.

## 8. Risks

| Risk                                                                                          | Mitigation                                                                                   |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Result looks worse than the user's hand layout                                                | Quality gate; single undo; "overlaps only" mode.                                             |
| Huge SCC (whole workflow is one loop) degenerates to a column                                 | Within an SCC, layer by DFS depth from the entry; cap block aspect ratio and wrap rows.      |
| Entry-node choice is arbitrary for fully symmetric loops                                      | Document tie-break (lowest id); accept it.                                                   |
| Modelled port anchors / sizes differ from the rendered ones (tall fields, previews, autoSize) | One constants module; manual calibration; safety margin; result says `geometry: 'modelled'`. |
| Modelled rectilinear wires differ from ngDiagram's routed paths (elbow x, rounding, U-routes) | Crossing proxy only; verify against rendered paths in the spike; accept residual.            |
| Protocol change touches the WS bus                                                            | Gate on human approval; co-version `shared` and the generated MCP tools.                     |

## 9. Test plan

- **Unit (pure module):**
    - no overlaps on random graphs (seeded generator for the _test_ only);
    - idempotence: `arrange(arrange(g)) == arrange(g)`;
    - determinism: shuffled node/edge input order gives the same positions;
    - feedback node lies below the main row of its loop and its back edge
      lane is outside the loop's node boxes (Helper/Review fixture);
    - several feedback nodes in one loop: lane levels do not cross;
    - nested loops: 3-level SCC fixture keeps each loop's members inside one
      contiguous box;
    - disconnected components do not overlap;
    - crossings never exceed the input's (gate).
- **Golden fixtures:** `langflower-dev`, `kb-rag`, `agents-dialog` from
  `.langflower/workflows/`, with stored expected crossing counts so a
  regression is visible.
- **Integration (WS):** arrange is accepted while a run is active (positions
  only) and when idle; one broadcast.
- **Tools node:** tool returns counts; not callable unless wired.
- **UI:** button stays enabled while running; click moves nodes and the
  viewport stays valid. Do not fake ngDiagram behaviour — ask for a repro
  if the diagram boundary misbehaves
  ([DIAGRAM_CANVAS](../../../../packages/ui/docs/DIAGRAM_CANVAS.md)).

## 10. Docs to update when this ships

- [`langflower-tools/NODE.md`](../../../../packages/common-nodes/src/langflower-tools/NODE.md)
  — new tool.
- [`DIAGRAM_CANVAS.md`](../../../../packages/ui/docs/DIAGRAM_CANVAS.md) —
  toolbar button and apply path.
- [`LANGFLOWER_MCP.md`](../../../reference/LANGFLOWER_MCP.md) — new intent, if
  added.
- Helper KB: `packages/server/skeleton/skills/langflower-helper/` (Can /
  Cannot), then sync `demo-project/.langflower/skills/langflower-helper/`.
- An ADR if the new intent or the engine choice is accepted.

## 11. Suggested next step

Timeboxed spike (≈ 1 day): implement option B+F as a pure function against
the three shipped workflows plus one synthetic 3-level nested loop; report
crossings before/after and a screenshot. Decide **go / won't-do** from that,
then lock the §6 decisions.
