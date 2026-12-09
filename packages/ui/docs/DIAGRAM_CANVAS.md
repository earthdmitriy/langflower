---
kind: architecture
owner: ui
covers: ['packages/ui/**']
status: current
---

# ngDiagram canvas — context & pitfalls

Guide for restoring editor/canvas context after a break and for avoiding
recurring ng-diagram integration bugs.

Canvas work derives domain data from `LangflowerBridgeClient` and uses Tailwind
for styling. Complements [`AGENTS.md`](../AGENTS.md), [`TYPOGRAPHY.md`](TYPOGRAPHY.md),
and [`THEMES.md`](THEMES.md).

Cross-cutting bugs (execution, WS, DI scope) belong in
[`docs/bugs/README.md`](../../../docs/bugs/README.md) — use this incident log for
canvas-specific symptoms; link to `FOUND_BUGS` when the design lesson is broader.

## When stuck — ask (skinbag is your friend)

Canvas bugs are easy to misdiagnose (port CSS, sizing, snap distance, middleware
order). **Interrupt execution** instead of trying random fixes.

- **Skinbag is your friend** — ask the user when repro steps, expected layout,
  or acceptance criteria are unclear.
- **Prefer the AskQuestion tool** for choices you cannot resolve from code
  alone (e.g. port placement, autoSize vs fixed height, multi-wire exceptions).
- Read this doc and grep the incident log below first; if the symptom is new or
  ambiguous, ask before large template or middleware changes.

## Quick file map

| Concern                                              | File                                                                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Node template (ports, inline fields, preview layout) | `src/app/features/canvas/components/lf-node.component.ts`                                                                                    |
| Shared port row (single in/out)                      | `src/app/features/canvas/components/lf-node-port-row.component.ts`                                                                           |
| Shared port pair row (router)                        | `src/app/features/canvas/components/lf-node-bypass-port-row.component.ts`                                                                    |
| Port layout CSS contract                             | `src/app/components/node-port-layout.css`                                                                                                    |
| Port hover tooltip (name · type, description, arrow) | `src/app/features/canvas/components/lf-port-tip.directive.ts` (card on `document.body`; styles global in `src/styles.scss`)                  |
| Multi-input / bypass / output port row resolution    | `src/app/diagram/resolve-diagram-node-ports.ts` (`resolveNodePorts`)                                                                         |
| Inline editors (port-attached)                       | `src/app/components/lf-inline-field.component.ts`, `src/app/features/canvas/services/node-preview-values.service.ts`                         |
| Static port row (palette drag ghost + palette card)  | `src/app/components/lf-node-port-row-static.component.ts` (drag: stacked; card: pairing wrapper over `resolveNodePorts`)                     |
| Palette → canvas drag MIME                           | `src/app/diagram/palette-drag.ts`                                                                                                            |
| Workflow ↔ diagram projection                        | `src/app/services/bridge-diagram.service.ts` (`persistedNodeToDiagram`)                                                                      |
| Port ID prefix (`in:` / `out:`) + bypass slot handle | `src/app/diagram/diagram-port-id.ts` (bypass `@n` via `@langflower/runtime` `bypassOutputPortId` / `parseBypassOutputPortId`)                |
| Dynamic port rows (multi-input / bypass growth)      | `src/app/features/canvas/components/lf-node.component.ts` — derived **live** from `NgDiagramModelService.edges()`, not cached on node `data` |
| Viewport publish gate                                | `src/app/features/canvas/utils/canvas-viewport-sync.ts`                                                                                      |
| Canvas host                                          | `src/app/features/canvas/components/flow-canvas.component.ts`                                                                                |
| Edge chrome (select / hover / execution colours)     | `src/app/features/canvas/components/lf-edge-chrome.component.ts` + global `lf-edge.*` rules in `src/styles.scss`                             |
| Back-edge route (two-node return wires)              | `features/canvas/utils/back-edge-aware-orthogonal-routing.ts` + `is-back-edge.ts` / `build-below-route-points.ts`                            |
| Editor shell (side panels + composer resize)         | `src/app/features/editor/components/editor-shell.component.ts`, `.../editor/utils/clamp-divider-positions.ts`                                |
| Right sidebar (work log / node params)               | work log: `src/app/features/feed/`; inspector/settings: `src/app/features/sidebar/`                                                          |
| Node definitions (shared)                            | `packages/common-nodes/src/**/node.ts` (`@langflower/common-nodes`)                                                                          |
| Port type rules                                      | `packages/shared/src/validators/connection-validator.ts`                                                                                     |

---

## Right sidebar

| Mode                   | Trigger                | Content                                                                                                                                 |
| ---------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Work log** (default) | No node selected       | `lf-work-log-panel` — feed sections newest-last, output content, collapsed `<details>` of recent inputs                                 |
| **Node params**        | Click a node on canvas | `lf-inspector-panel` — all input ports (including `hidden`), editable inline fields, `uiSchema` panel fields, cached outputs (readonly) |

- Selection: `EditorShellComponent` tracks `session.state.snapshot.selectedNode` /
  `editor.nodeSelected` (mirrors what `lf-inspector-panel.component.ts` already does)
  and swaps the two components in its right `<aside>` — see
  `packages/ui/src/app/features/editor/components/editor-shell.component.ts`.
  Same-id `workflow.current.snapshot` (Save) must **not** reseed
  `initializeModel` — persisted edges have no path points, so a reseed
  drops orthogonal routing. `modelAdapter` keeps the first seed on this
  canvas instance; Load of another workflow remounts on `workflowId`.
  Inspector **Close** (and a belt re-apply of `lastConfirmedSelectedNodeId`)
  still emit / restore `editor.selectNode.requested`.
- Work log source: `ExecutionFeedService` (`packages/ui/src/app/features/feed-folding/`),
  an append-only fold of `runner.port` frames + `executionFeed.snapshot` replay —
  see `packages/ui/src/app/features/feed-folding/README.md` and
  [docs/product/features/feed-panel.md](../../../docs/product/features/feed-panel.md).
  Node params surface: [docs/product/features/inspector.md](../../../docs/product/features/inspector.md).
- Partial run: a node's own feed sections from a prior `runId` are dropped
  lazily on its first event under a new `runId`; nodes not touched by the
  new run keep their old sections untouched (no `partial-run-plan.ts` —
  that file is planned, not implemented).

### Side panel / composer resize

Palette (left), work-log/inspector (right), and the HITL composer height are
resizable via drag handles on `lf-editor-shell`. Positions persist as
`DividerPositions` (`editor.dividers.requested` / snapshot +
`.langflower/langflower.jsonc`).

| Bound                       | Rule                                                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Min left / right / composer | Content floors (`120` / `120` / `120` — Tailwind `min-w-[120px]`)                                                                                                       |
| Max                         | **Viewport-relative only** — leave a thin canvas strip (`64px`) between sidebars, and a work-log/inspector band (`80px`) above the composer. No fixed 480/560/320 caps. |
| Server                      | Mins + sanity ceiling (`10000`) only; overlap is enforced on the client                                                                                                 |

Helpers: `clampDividerDrag` / `clampDividerPositionsToViewport` in
`clamp-divider-positions.ts`. Window / shell `ResizeObserver` reclamps and
debounced-persists when the layout shrinks.

---

## Incident log (problems & fixes)

The incident log is in [diagram-canvas-incidents.md](diagram-canvas-incidents.md).

## Port layout rules (ng-diagram)

Shared contract: [`node-port-layout.css`](../src/app/components/node-port-layout.css),
[`lf-node-port-row.component.ts`](../src/app/features/canvas/components/lf-node-port-row.component.ts),
[`lf-node-bypass-port-row.component.ts`](../src/app/features/canvas/components/lf-node-bypass-port-row.component.ts).

ng-diagram port hosts use **absolute** positioning:

```text
:host.left  { top: 50%; left: 0 }
:host.right { top: 50%; left: 100% }
```

Implications:

1. **Containing block matters.** Each port’s `top: 50%` is relative to the
   closest ancestor with `position: relative` (or absolute/fixed).
2. **One anchor per port row.** Each `<ng-diagram-port>` lives in
   `.lf-port-anchor` inside `.lf-port-row` (`position: relative`) so `50%`
   means “center of this row”, not “center of the whole node”.
3. **Pull dots to the node edge.** Node chrome uses `--lf-node-chrome-padding-x`
   (default `20px`) on `.lf-node-chrome`. Anchors use absolute offsets:
   `--in` → `left: calc(-1 * var(--lf-node-chrome-padding-x))`,
   `--out` → `right: calc(-1 * var(--lf-node-chrome-padding-x))`.
   **Do not** use grid columns (`0` / `1fr`) or margin hacks for port position.
4. **`originPoint`.** Use `centerLeft` on input ports. Output ports omit
   `centerRight` (router pattern) — absolute anchor + `left: 100%` is sufficient.
5. **Measurement.** Ports are found via `[data-port-id]` and
   `getBoundingClientRect`. Zero-size or off-screen anchors produce missing or
   unsnappable ports.

### Layout modes

| Mode        | Component                                  | When                                    |
| ----------- | ------------------------------------------ | --------------------------------------- |
| **SideRow** | `lf-node-port-row` (`side="in"` / `"out"`) | Stacked inputs then outputs (`lf-node`) |
| **PairRow** | `lf-node-bypass-port-row`                  | Input + output on same Y (`lf-router`)  |

### Input port checklist

- [ ] One `lf-node-port-row side="in"` (or pair row) per input port
- [ ] Port inside `.lf-port-anchor--in` with row `position: relative`
- [ ] Row content (inline field, label, or preview) gives non-zero height
- [ ] `side="left"` + `type="target"` + `originPoint="centerLeft"`
- [ ] Unique `id` via `toInputPortId(portName)`
- [ ] Node `size.height` fits all rows **or** `autoSize: true`

### Output port checklist

- [ ] One `lf-node-port-row side="out"` per visible output port
- [ ] Port inside `.lf-port-anchor--out` (`position: absolute; right: -padding`)
- [ ] Label in `.lf-port-row__content` with `text-align: right`
- [ ] `side="right"` + `type="source"` (no `originPoint` unless verified needed)
- [ ] Unique `id` via `toOutputPortId(portName)`
- [ ] `autoSize: true` when many output rows (Agent, LLM)

### Multi-input node checklist

Same as [Input port checklist](#input-port-checklist) — one row per slot handle.

---

## Port ID & workflow handles

| Layer               | Input example                | Output example                 |
| ------------------- | ---------------------------- | ------------------------------ |
| Workflow JSON       | `targetHandle: "text"`       | `sourceHandle: "value"`        |
| Diagram edge        | `targetPort: "in:text"`      | `sourcePort: "out:value"`      |
| `<ng-diagram-port>` | `[id]="inputPortId('text')"` | `[id]="outputPortId('value')"` |

**Multi input slots** (logical port `lines` with `multi: true`):

| Slot | Workflow `targetHandle` | Diagram port id |
| ---- | ----------------------- | --------------- |
| 0    | `lines`                 | `in:lines`      |
| 1    | `lines@1`               | `in:lines@1`    |
| N    | `lines@N`               | `in:lines@N`    |

Slot list is stored on the node as `data.multiInputSlots.lines` (ordered handles).
Palette drop and `persistedNodeToDiagram` init one slot per multi port. Extra
slots appear when the live edge list grows (`resolveNodePorts`).

There is **no** `diagram.config.ts` / `connection-validation.middleware.ts`.
Do not restore them. Type rules stay in `@langflower/shared`
`canConnectPorts`; canvas topology is projected from the server workflow
(`BridgeDiagramService`).

---

## Multi input ports (dynamic slots)

Nodes with `multi: true` on an input port (e.g. `common-collect` / `lines`), and
bypass channel ports (e.g. `common-router`), grow a trailing empty slot as they
get wired. This is computed **reactively**, not patched imperatively:

1. **Live derivation** — `LfNodeComponent` computes `inputPortRows()` /
   `bypassPortRows()` from `resolveNodePorts(portsConfig, nodeId, connectedEdges)`
   (`resolve-diagram-node-ports.ts`), where `connectedEdges` is a `computed()`
   filtering `NgDiagramModelService.edges()` (the **live** reactive signal) by
   node id. Every edge add/remove or unrelated node update automatically
   re-triggers this `computed()` — there is nothing on node `data` to patch or
   go stale.
2. **Growth rule** — for each base port, the highest wired slot index + 1 is
   always rendered as a free row (`maxInputSlot` / `maxBypassSlot` in
   `resolve-diagram-node-ports.ts`).
3. **One edge per slot** — each slot handle is a distinct target
   (`lines` vs `lines@1`). The server graph is the source of truth; do not
   restore `single-input-edge.ts`.
4. **Disconnect** — hover `×` removes the edge; the trailing empty row
   disappears on its own next time `connectedEdges()` recomputes (no separate
   trim step needed).
5. **Wire-only MVP** — multi ports do not show inline editors (`supportsInlinePortInput`).

**Superseded:** an earlier version of this feature patched `data.ports` in
place from `bridge-diagram.service.ts`'s `buildDynamicPortUpdates` on every
`editor.addEdges` / `editor.deleteEdges` delta. That pipeline was deleted — it
raced with `editor.updateNodes`/`editor.addNodes`, which recomputed the same
port rows from `graphInput().edges`, a **frozen init-time snapshot** (see the
`graphInput` rule below and `docs/bugs/README.md`), silently reverting the
patch on any unrelated node update (e.g. a drag). Do not reintroduce
data-cached port rows; derive them live in the component instead.

**`graphInput` is an init-only snapshot.** `FlowCanvasComponent.graphInput` /
any `WorkflowPersistedGraph` passed into it is bound **once**, from the first
`workflow.current.snapshot` push, purely to seed `initializeModel` inside the
`modelAdapter` computed. It is never refreshed by incremental `editor.*`
deltas. **Never read `graphInput()` for "current" edges/nodes after diagram
init** — the live source of truth from that point on is
`NgDiagramModelService` (`.nodes()` / `.edges()`), which every mutation
(`addEdges`, `updateNodes`, …) actually keeps current.

**Palette is not a model-seed dependency.** `modelAdapter` reads `palette`
via `untracked` for the initial `portsConfig` only. Later `palette` input
changes patch live node `data.portsConfig` through `updateNodes` — they must
**not** re-call `initializeModel` (BUG-2026-07-22a).

**Same-id Save must not reseed.** A later `workflow.current.snapshot` with a
new `graph` object (Save) still binds `[graphInput]`. `modelAdapter` returns
the first `initializeModel` result so live auto-routing stays. Viewport
hydrate uses the first seed graph only.

**Arrange.** The bottom-right button left of Fit emits
`editor.arrange.requested` (no payload) and is disabled while a run is active
(`WorkflowExecutionService.isRunning`). The UI computes nothing: the server
arranges from persisted data and broadcasts `editor.updateNodes`, which the
canvas applies like any node move. The viewport is not changed; use Fit
afterwards if nodes moved off-screen. Algorithm and limits:
[auto-arrange](../../../docs/_work/TODO/TBD/auto-arrange.md). The server also
arranges during a run (positions only); only the button stays disabled.

**Agent edits.** When an agent changes the open workflow with `edit_workflow`, the
server broadcasts the diff as ordinary `editor.*` facts; when nodes came or went it
arranges, then emits `editor.fit` (no payload). `edit_node` changes broadcast as
`editor.updateNodes` only. `FlowCanvasComponent` answers it
with `handleFitToNodes()`, so every tab zooms to show what changed.

**Live edit.** `LiveEditService` holds the per-tab **Unlock live edit** toggle. During
a run the canvas is locked; with the toggle on (`LiveEditService.canEdit`) the user can drop
any palette node, draw and remove wires, delete nodes, rename nodes and change inline input
values and settings (on the node and in the inspector). The server decides what the run
takes: new nodes and wires are wired now, a changed value is connected to the same running
node, changed settings reach it as a new run context, and only nodes added during the run
can be deleted. ngDiagram
deletes a selection before `selectionRemoved` fires, so during a run `putBackDuringRun` puts
everything back and the canvas asks for the removals as when idle; the server's
`editor.deleteNodes` / `editor.deleteEdges` broadcasts remove what the run took, on every
tab, and a refused node or wire stays.

**Fit to nodes.** The bottom-right button in `FlowCanvasComponent` calls
`viewportService.zoomToFit({ padding: 24, edgeIds: [] })` (no-op on an empty
graph). It does not publish anything itself: the viewport change goes through
the normal debounced `editor.viewport.requested` stream, so other tabs follow.
A tab with a different window size may show the synced viewport misaligned;
that is accepted. The minimap sits bottom-left and the ngDiagram watermark top-right, keeping the bottom-right corner free.

Manual check: drop Collect → wire two Constants → third empty slot visible
below. Wire an edge to a router's bypass port → drag the router → the empty
slot must still be there afterwards (regression for the bug above).

---

## Node sizing

Sizing is **width-gated** in
[`persistedNodeToDiagram`](../src/app/services/bridge-diagram.ts)
(see `docs/_archive/DONE/UI/00-bridge-and-persistence.md` § Sizing):

| Mode             | Condition                                          | `autoSize` | Behavior                                                                                                                 |
| ---------------- | -------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| A — content auto | `ui.position.width` unset                          | `true`     | Both axes follow content, unless the definition declares `defaultCanvasSize` (then mode B; `common-preview` is 320×280)  |
| B — width locked | `ui.position.width` set (SE resize / paste / load) | `false`    | Width sticky; on **port row-count** change, height is re-fitted and persisted via `updateNode` `{ ui: { height } }` only |

- All custom nodes are `resizable: true` and wrap content in
  `<ng-diagram-node-resize-adornment>`. The library only mounts handles while
  selected — we render a permanent `.lf-node-se-handle` (always visible
  diagonal-slash corner grip) that drives `resizeNode` +
  `editor.updateNode.requested`.
- **Host fill:** only `lf-node` (`:host.lf-diagram-node`), its resize
  adornment, and `.lf-node-chrome` are `width/height: 100%` of the diagram
  box. Port-row hosts (`lf-port-row-host`) stay content-sized flex children of
  `.lf-node-content` — never `height: 100%` (that stacked every row on top of
  the others). Content lives in `.lf-node-content` for min-size measure.
  Grow rows must keep `overflow: visible` on the host/wrapper so
  absolutely-positioned port anchors (negative left/right) are not clipped;
  clip only `.lf-port-row__inline`.
- Min size: `resize.getMinNodeSize` + clamp on `nodeResizeEnded` via
  `NodeContentMinSizeService`. Floor is **intrinsic** (grow multiline rows
  use label + `--lf-multiline-min`, not collapsed flex height) so SE resize
  cannot hide inputs; mode B also clamps back up if already below the floor.
- Never invent `width` when only `height` is persisted (that would silently
  enter mode B).
- ng-diagram has no height-only `autoSize` — do not re-enable `autoSize: true`
  after width is set.
- **Multiline fill (ADR-017):** **canvas-only** — `text-multiline` /
  `markdown` have **no** native textarea grip (`resize: none`, 100px floor).
  Authors opt fields into sharing leftover node height via `InlineConfig`
  `{ type: 'text-multiline' | 'markdown', flex?, minHeightPx? }` (shorthand
  `'text-multiline'` / `'markdown'` ⇒ `flex: 1`). Persist **node** height
  only — never per-field `ui.inlineHeights`. Inspector multiline (no `fill`)
  uses `resize: vertical` without persistence. `'markdown'` idles as
  rendered markdown and edits as a textarea (author-time, not
  `preview-markdown`).

**Rule:** In mode B, if content exceeds `size.height` before the next
row-count sync, bottom ports may be unreachable until height re-fits (or the
user SE-resizes). Preview `inline` rows grow-fill leftover node height; the
measure floor is label + 16px (`--lf-multiline-min`), so payload must not
drive node size. Opted-in multiline fields fill leftover height instead of
growing the node from the textarea.

---

## Preview node pattern

Preview (`common-preview`) is not special-cased in the template — it renders
through the generic `inputPortRows` / `lf-node-port-row` path like every other
node:

- Input `input` has `inline: 'preview-markdown'` — `lf-inline-field` runs
  `renderMarkdown` on the live value (plain `'preview'` / `'preview-code'`
  still exist for other nodes). Preview kinds are never `disabled` since
  there is nothing to edit.
- Canvas preview rows use `lf-port-row-host--grow` + `--preview`: they fill
  leftover node height; payload scrolls inside (`overflow-y: auto`). Measure
  floor is 16px, not live `offsetHeight` / `max-height: 10rem`. Inspector
  (no `fill`) still caps at `max-height: 10rem`.
- Operator SE-resize still changes the node; extra height goes to the pane.
  Incoming `runner.port` `'in'` frames must not change width or height.
  Default drop / unset size is **320×280** (mode B) so markdown cannot
  autoSize the node wider.
- Live value: `NodePreviewValuesService` (`node-preview-values.service.ts`)
  subscribes to `runner.port` `'in'` frames and keys values by
  `${nodeId}:${portId}`; `LfNodeComponent.previewValueFor(basePortId)` feeds
  it into the row's `previewValue` input. Before a run starts (or after a
  reload) there is no live value yet — the row falls back to the port's
  design-time `value`.

---

## Edge & connection behaviour

| Rule               | Where                                                              |
| ------------------ | ------------------------------------------------------------------ |
| Type compatibility | `canConnectPorts` in `@langflower/shared` (server/runtime also)    |
| Canvas topology    | `BridgeDiagramService` projects the authoritative workflow graph   |
| One wire per input | Server workflow + reconcile; do not restore `single-input-edge.ts` |

Default `portSnapDistance` is **10px** — users must drop near the visible dot.
If connections feel “impossible”, check port position first, not validation.

---

## Port info popover

**Removed.** Canvas ports have no hover metadata panel. Do not restore
`lf-port-info-popover` / `lf-port-hover-zone`. Port rows are
`lf-node-port-row` and `lf-node-bypass-port-row` only.

Historical 2026-06-17 alignment work targeted those deleted components; see
[FOUND_BUGS](../../../docs/bugs/README.md) BUG-2026-06-17 (popover). Current
disconnect UX is whatever the inspector / edge chrome exposes — not a port
hover overlay.

---

## Edge chrome (select / hover / execution)

Custom edge template: `lf-edge` → `LfEdgeChromeComponent` →
`ng-diagram-base-edge` (edges are created with `type: 'lf-edge'` in
`bridge-diagram.service.ts`).

| State                                        | How it is applied                                                                                                                      | Colour intent                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Idle default                                 | ng-diagram `--ngd-default-edge-stroke` (gray)                                                                                          | Quiet wire                                        |
| Idle **hover**                               | `--edge-stroke` on `lf-edge:hover:not(.lf-edge--selected)` (host + global `styles.scss`)                                               | Mid blue between default gray and selected blue   |
| **Selected**                                 | `lf-edge--selected` → `--edge-stroke` / `--ngd-default-edge-stroke*` blue                                                              | Strong selection                                  |
| Execution pending / value / error            | `lf-edge--pending\|value\|error` → `--edge-stroke` / `--ngd-default-edge-stroke` on host (path `stroke:` in `styles.scss` is fallback) | Dark yellow / green / rose (overrides idle hover) |
| Value pulse                                  | `lf-edge--pulse` animation                                                                                                             | Brief green flash on deliver                      |
| **Back-edge** (lower leg of a two-node loop) | Host `lf-edge--back`; U-route below both node boxes via custom `orthogonal` routing (auto mode)                                        | Return loop from HITL up to FakeLLM               |
| Back-edge without node sizes                 | Same host class; port-Y fallback + `strokeDasharray: '6 4'`                                                                            | Dashed until bounds exist                         |

**Back-edge heuristic:** in a **two-node loop** (reverse edge exists), route
below one leg (no Y-margin — equal centers are same-row):

- **Same row:** leftward leg (`targetCenterX < sourceCenterX`).
- **Stacked** (upper not right of lower): lower→upper return
  (HITL.feedback → FakeLLM).
- **Diagonal** (upper centerX > lower centerX + 40): **swap** — upper→lower
  forward (FakeLLM.response → HITL); feedback stays on built-in orthogonal.
  One-way edges (HITL → Finish) never match. Port fallback mirrors the same
  rules.

**Routing:** matching return edges use a U under both node bottoms
(`build-below-route-points.ts`).

Geometry is recomputed on every node move by
`createBackEdgeAwareOrthogonalRouting` (registered in `flow-canvas`
`diagramInit`, replaces built-in `orthogonal` after capturing it via
`getBuiltinOrthogonalRouting` — `EdgeRoutingManager` is not a runtime export).
Chrome only owns dash / `lf-edge--back`.

**Do not** pass `routingMode: 'manual'` + `points` into `ng-diagram-base-edge` —
base-edge syncs those into the model (`syncEdgePropertiesToModel`) and the
path freezes after drag until reload.

Rules:

1. **Custom templates own hover.** Do not expect
   `ng-diagram-base-edge.default-edge:hover` to style `lf-edge`. Set
   `--edge-stroke` yourself so the path’s
   `stroke="var(--edge-stroke, var(--ngd-default-edge-stroke))"` updates.
2. **Hover colour is between default and selected** — not as dark as selected,
   not as muted as idle gray (`rgb(74 108 182)` light /
   `rgb(120 160 220)` dark).
3. **Hit testing:** `.edges-container` is `pointer-events: none`; the base edge
   SVG keeps a wide transparent path (`stroke-width: 20`) with
   `pointer-events: visibleStroke`. `lf-edge` uses `pointer-events: all` so
   `:hover` on the host fires.
4. **Selected wins over hover** (`:not(.lf-edge--selected)`). Execution path
   `stroke:` rules win over CSS variables while a run paints the wire.

Files: `lf-edge-chrome.component.ts`, global `lf-edge:*` / `lf-edge:hover` in
`src/styles.scss`, tests in `lf-edge-chrome.test.ts` / `is-back-edge.test.ts` /
`build-below-route-points.test.ts` / `compute-back-edge-aware-points.test.ts`.

---

## Disconnecting edges

ng-diagram **cannot** start a linking gesture from an input port (`type="target"`).
`startLinking` returns early for target ports — drag-from-input disconnect is not
available without forking the library.

### Primary: port info popover

When a port has wired edge(s), hover the port dot and click **Disconnect** (or
**Disconnect all (N)** on outputs with multiple edges) in the popover.

Click removes edge(s) via `diagramModel.model.updateEdges`; `WorkflowSyncService`
syncs to `WorkflowStore`. Inline fields re-enable when the row's `connected`
(`DiagramInputPortRow.connected`) becomes `false`.

Helpers:

- `findIncomingDiagramEdge(edges, nodeId, inputPortId)` — input disconnect
- `findOutgoingDiagramEdges(edges, nodeId, outputPortId)` — output disconnect all

`pointerdown.stopPropagation()` on popover controls prevents ng-diagram port
linking from firing.

### Fallback: select edge + Delete

ng-diagram ships `Delete` / `Backspace` → `deleteSelection` for selected edges.
Click an edge, then press Delete. No Langflower code required.

---

## Adding a new common node — checklist

1. **Definition** — `packages/common-nodes/src/<category>/<name>/node.ts`,
   registered in `packages/common-nodes/src/catalog.ts` (no barrel `index.ts`).
2. **Distinct port names** across inputs and outputs on the same node.
3. **Node size** — `persistedNodeToDiagram` / `bridge-diagram.service.ts`
   (`autoSize` vs locked width).
4. **Template** — use `lf-node-port-row` for port rows; it renders inline
   editors on its own from `InputPortMeta.inline` — no custom body needed.
5. **On-canvas value display** — set `inline: 'preview' | 'preview-markdown' |
'preview-code'` on the input if the node should show upstream data flowing
   through it during a run (`NodePreviewValuesService` supplies the value).
6. **Example workflow** — `packages/server/skeleton/` samples and
   `demo-project/.langflower/workflows/example.json`.
7. **Tests** — `canConnectPorts` unit tests; canvas port-row tests if wiring
   UX changes. Do not add `single-input-edge.test.ts`.

---

## Manual smoke test (canvas)

After canvas changes:

1. Load example workflow — Constant → Preview edge on **left** input.
2. Drop Concat — two left dots at **different** heights; wire `a` and `b`.
3. Rewire Constant to Concat `a` twice — only latest edge remains.
4. Drop new Preview from palette — connect Constant output to left dot beside
   textarea.
5. Edit Constant value inline — updates without reload.
6. Hover wired input row → click × → edge removed; inline field editable again.
7. Drop Collect — wire two inputs; third empty slot appears; disconnect last wired
   row trims trailing empty slot only.
8. Agent node — four output dots on the **right border**; hover `draftResponse`
   — popover left with stream=Yes and help tooltip.
9. Output with two edges — popover shows **Disconnect all (2)**; both removed.
10. Hover an idle (non-selected) wire — stroke shifts to mid blue; select the
    edge — full selected blue; during a run pending/value/error colours still
    override hover.
11. `node build/tools/agent-run.mjs test --unit` and `build-all` pass.

---

## Theming canvas components

Canvas node/edge UI must use theme tokens from [`THEMES.md`](THEMES.md):

| Component                      | Tokens / classes                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `lf-node.component.ts`         | `--lf-bg-surface`, `--lf-border`, `--lf-node-glow-*`, `--lf-node-border-*`, `.lf-btn`, `.lf-node-chrome`                                  |
| `node-port-layout.css`         | `--lf-node-chrome-padding-x`, `.lf-port-row`, `.lf-port-anchor`                                                                           |
| `lf-edge-chrome.component.ts`  | select / idle hover / pending / value / error via `--edge-stroke`; `lf-edge--pulse` / `--back` (path `stroke:` fallback in `styles.scss`) |
| `lf-inline-field.component.ts` | `.lf-input`, `.lf-textarea`                                                                                                               |

Node UI states (`inactive`, `pending`, `value`, `error`, `hitl`) apply via
`lf-node-chrome--pending` / `--value` / `--error` / `--hitl` classes
(alongside `--selected` / `--hovered`), driven by
`LfNodeComponent` → `CanvasNodeStatusService.getNodeStatusEvents(nodeId)`
(`status$` + `pulse$`). Selected and hover stay outside that fold (diagram
`node.selected` + `NodeHoverService`). CSS cascade in `node-port-layout.css`
is status → pulse → selected → hovered so editor chrome overrides execution
colors. Wire UI states (`inactive`, `pending`, `value`, `error`) apply via
`lf-edge--inactive` / `--pending` / `--value` / `--error` on the
`LfEdgeChromeComponent` host (a custom `NgDiagramEdgeTemplate`; edges carry
`type: 'lf-edge'`), driven by `WorkflowExecutionService.wireStatus(edgeId)`
(raw port states — edges are not streaming-aware). A transient green pulse (a
delivered value) is `lf-node-chrome--pulse` / `lf-edge--pulse` /
`lf-port-anchor--pulse`, from the pure `valuePulseCommands$` /
`valuePulseActive$` helper (`pulseOn` then `pulseOff` via RxJS `timer`) —
nodes bind factory `pulse$` (output `{ value }` only — input delivery does
not green-flash the box); edges/ports still filter live
`getEventsForEdge` / `getEventsForPort` / `getInputEventsForPort`. Port pulse
uses a global infinite keyframe while the class is on (so unwired streaming
outs like `reasoning` / `draftResponse` keep a visible throb without needing
an edge); edge pulse stays a one-shot path animation. **Idle edge hover** is
separate: set `--edge-stroke` on `lf-edge:hover` (see
[Edge chrome](#edge-chrome-select--hover--execution)); do not rely on
DefaultEdge’s `.default-edge:hover` selectors. Styles map to
`.lf-node-chrome--*` border/glow rules in `node-port-layout.css` and the
`lf-edge--*` / `lf-edge:hover` stroke rules in `styles.scss`. Node
`--pending` is a muted 1px amber border only (no outer ring) so emit flash
on ports/edges stays the primary activity cue.

**Node status fold** (`features/canvas-node-status-folding`): any
`input-received` / `output-emitted` → `pending` (amber); streaming output
`value` (`feed.streaming` on event or palette) stays `pending`; non-streaming
output `value` → `value` (green); any output `error` → `error`; chrome HITL
await (port events + palette) → `hitl`. Composer HITL tabs / idle chat-entry /
permission UI stay on `WorkflowExecutionService` — a separate fold; see
`canvas-node-status-folding/README.md`. Streaming-only nodes keep amber after run
done/interrupt. Wire chrome remains the edge-side raw port-state projection:
each `output-emitted` carries the `edgeIds` it flows into. Both chrome sets
are self-contained per element so colour appears as soon as ng-diagram paints
and survives mid-run reconnect (`executionFeed.snapshot` replay). A node never
reached in the current run stays `inactive`.

Partial runs: a node keeps its chrome from the current run only; a new `runId`
clears the per-node fold (same reset as edge chrome).

---

## Related tests

| Test file                                | Covers                                                                        |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `diagram-port-id.ts` (no dedicated test) | `in:` / `out:` prefix helpers                                                 |
| `lf-node-chrome.test.ts`                 | `lf-node-chrome--*` from `CanvasNodeStatusService` + pulse + select/hover     |
| `canvas-node-status-projection.test.ts`  | Streaming-aware per-node status append / snapshot parity                      |
| `canvas-node-hitl-projection.test.ts`    | Node-scoped chrome HITL open/close from port events                           |
| `fold-canvas-node-hitl.test.ts`          | Feed snapshot before palette still opens the node HITL ring                   |
| `lf-edge-chrome.test.ts`                 | `lf-edge--*` from `wireStatus` + pulse + host pointer-events + back-edge dash |
| `lf-node-port-row-pulse.test.ts`         | Port-anchor `--pulse` from output-emitted / input-received                    |
| `value-pulse-active.test.ts`             | Pure `pulseOn` / `pulseOff` command stream + boolean projection               |
| `is-back-edge.test.ts`                   | Lower-source (return wire) heuristic                                          |
| `build-below-route-points.test.ts`       | Below U-route + `resolveNodeBounds`                                           |
| `compute-back-edge-aware-points.test.ts` | Below vs forward points for replaced `orthogonal`                             |
| `canvas-viewport-sync.test.ts`           | Viewport publish gate (`gateCanvasViewportPublish`)                           |
| `flatten-feed-rows.test.ts`              | Work-log header + per-bubble rows from `feed-folding`                         |
| `format-port-value.test.ts`              | Port value display formatters                                                 |
