---
kind: work
owner: docs
covers: []
status: current
---

# 55 — Runtime live rewiring: add nodes and wires to a running graph

**Status:** landed (epic 55): steps 1–4. `RuntimeRunner.applyLiveEdit` adds nodes and wires
to an active run; proven by
[runtime-live-edit.test.ts](../../../../packages/runtime/src/runtime-live-edit.test.ts)
and [live-gate.workflow.test.ts](../../../../packages/runtime/src/testing/workflows/live-gate.workflow.test.ts).
The server calls it for edits during a run (Live edit 1d). Learning tests:
[learn-live-rewire.test.ts](../../../../packages/runtime/src/testing/learn-live-rewire.test.ts).
Split out of [Live edit](../../../_work/TODO/EPICS/live-edit.md) phase 1d, which needs it: a hard gate is a
node inserted after an agent's `response` while the run goes on.

**Scope:** `@langflower/runtime` only. The server, the bridge and the canvas
stay as they are until the runner can do this on its own, proven by runtime
unit and workflow tests.

## Before this epic

`RuntimeRunner` wires the whole graph once, when a run starts
(`wireScope`). `RuntimeEditor` takes `whileLocked` edits during a run (Live edit
1a), but they change the graph only. Agents see new tool wires because they
read the live graph before each step, not because the runner wires them.

The learning tests pin this:

| Case                                          | Today                                                 |
| --------------------------------------------- | ----------------------------------------------------- |
| Node and wire added during a run              | The new node gets nothing                             |
| Wire removed during a run                     | Values keep flowing over it                           |
| Source added to a `merge` input during a run  | Not merged: the merge was built at start              |
| Next start after such edits                   | Everything is wired                                   |
| `connect()` on a live input                   | Switches to the new source at once; the old one stops |
| A new subscriber to an output that is watched | Gets the output's last value                          |
| An output with no subscriber left             | Forgets its last value                                |
| Equal values in a row                         | All delivered; there is no de-duplication             |

During a run the runner watches every output, so outputs stay hot. A new wire
from a live output therefore delivers its **last value again**. Inserting a gate
in front of an input this way repeats the last answer downstream, and rebuilding
a `merge` input repeats the old sources. Both are proven in the learning tests.

**Fresh-only wiring fixes it.** A new wire subscribes to the source but drops
what the subscription replays, so only values that arrive later pass. With it,
the learning tests show:

- a new wire from a live output gets only new values;
- a gate inserted in front of a `single` input: no repeat, then only gated values;
- a `merge` input rebuilt from fresh sources: no repeats, the new source joins.

**Decided (2026-12-05): a new wire shares the last value.** Fresh-only for every
new wire was too strict: a gate wired from an output that already had a value
waited for the next one. An output can have many consumers, and a new consumer
gets the last value as on start. Old consumers still get no repeat: wires that
were in a rebuilt `merge` input before the edit stay fresh-only. Where a new
consumer must not see the current value, a skip node belongs in front of it
(none exists yet).

## Design (built)

One runner method takes the whole edit, so a gate insert (add a node, remove a
wire, add wires) is checked and applied at once. No subscription to editor
changes. Contract: [runtime spec § Live edits](../../../../packages/runtime/spec.md#live-edits).

```ts
runner.applyLiveEdit({ addNodes?, removeEdges?, removeNodes?, addEdges?, readsLive? }): RuntimeLiveEditResult
```

1. **Graph, as a transaction.** Every editor change goes through
   `editor.apply(edit, { whileLocked?, check? })`; `addNode`, `addEdge`,
   `replaceEdge`, `swapNode`, `removeNode` and `removeEdge` are one-step edits
   through it, so there is one edit path. The transaction
   (`graph-transaction.ts`) runs over the editor's raw steps: snapshot → add /
   swap nodes, remove edges, remove nodes, add edges → settle once (drop wires whose types
   no longer match the final graph) → compare with the snapshot → the caller's
   check → keep, or restore with the same edge ids. The difference includes the
   editor's own drops and a removed node's splices. The live edit
   (`live-graph-edit.ts`) is `apply` with `whileLocked` and the run's check of
   every changed wire (`LiveRunView`).
2. **Wiring** of exactly that difference, in `wireScope` order: new nodes' outputs → removed wires → added
   wires (with the source's last value) → rebuilt `merge` inputs (old wires fresh only) → direct watchers for
   outputs left unwired and `stopsRun` → port defaults → new nodes' seeds.

The run keeps what it wired, so teardown still disconnects everything:
`watchedByKey`, `outputEdgeIds` (shared with telemetry), `multyInputGroups` and
`directlyWatched` live on `ActiveRun`.

**Found while testing the gate workflow:** replacing an output's only wire
dropped it to no subscriber for a moment. The output reset and computed its last
value again for the new wire, and that is a new value, so fresh-only wiring did
not stop it. The runner now holds every output of the run while it changes the
wiring.

**Found with the side-branch gate (step 4b):** a value node → gate branch added
in one edit never fired. The value node gave its value when its output was
watched, before the wire to the gate existed, and fresh-only wiring then
dropped it. Superseded the same day: every added wire now shares its source's
last value.

## Steps

1. **Learn** — done: the learning tests above.
2. **Runner method** — done: `applyLiveEdit` for `single` and `merge` inputs,
   new nodes with seeds, telemetry and `stopsRun`; refusals change nothing.
3. **Workflow tests** — done: a gate inserted after the test agent's answer, its
   `fail` as the agent's feedback, a second gate after the first, interrupt and
   the next start.
4. **Hand-off** — Live edit 1d calls `applyLiveEdit` from the server.
    - 4a. **One server edit path** — done: every change to the open workflow
      is one `applySessionGraphEdit` (`apply-editor-mutation.ts`): run policy →
      runtime instances → one `editor.apply` → the saved workflow follows.
      Canvas composers and the custom-node hot swap build batches for it;
      `edit_workflow` sends the difference between the open graph and the
      planner's checked graph, with its ids. No replay, no id mapping, no
      partial apply. A changed input value connects that input of the same
      node to the new value (no swap, also during a run). The transaction now removes edges before nodes, so a
      node removed with its wires leaves no splice.
    - 4b. **Running edits through the runner** — done: during a run,
      `applySessionGraphEdit` sends new nodes and wires to `applyLiveEdit`.
      Each new node's context seed is an Observable built from the run's
      `RunResources` (config, secrets, MCP servers, kept from the start).
      Tool packs and agent tool wires stay graph-only (question 7). Proven by
      the gate test in `tests/integration/ws/live-tool-edit.ws.test.ts`.

## Open questions

1. Does `connect()` on a live input show `pending` first, so the canvas flickers?
   The telemetry shows `pending` on new wires; check on the canvas in 1d.
2. Answered: a node added during a run gets its context seed from the run's
   `RunResources`, built lazily when the runner wires it. A gate that needs an
   MCP server the run did not start gets that server's error as its context.
3. `combine` and `zip` inputs: refused for now.
4. Answered: resume after live edits. A point stores the graph fingerprint, and
   resume refuses a point whose fingerprint differs (`POINT_STALE`), so points
   taken before a live edit go stale. Points taken after it resume the whole
   current graph. 1d must update the workflow session's graph on each live edit
   so the fingerprint changes.
5. Answered (2026-12-05): only nodes added during the run can be removed. The
   runner keeps a subscription bundle per added node and ends it on removal,
   with the node's inputs, watchers and pushed sources. A finish node added and
   removed again simply never ends the run. The server refuses removing a node
   with an open ask-user or permission question. An added agent that removes
   itself through its own tool call is not guarded. A node added during a run
   joins it only through a wire to the run ([Live edit § Phase 2](../../../_work/TODO/EPICS/live-edit.md#phase-2--edits-that-do-not-touch-the-running-part)).
6. Answered: the transaction restores side removals on a refusal and unwires
   them on success.
7. Answered: the server sends one batch per change. Agent tool wires carry
   state (tool handles), not events, agents read them from the live graph
   before each step, and a `tools` input is `combine`, which the runner does
   not rewire. Since phase 2 every run edit goes to the runner, which takes
   `readsLive` from the server and records those wires without wiring them; a
   tool wire still joins its node to the run, so a tool node gets its context.
   Mixing tool wires with other wires in one edit is allowed.
