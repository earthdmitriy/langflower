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

This pack may grow more bus-backed tools later (`editor.addNode` /
`removeNode` / `addEdge` / `removeEdge`). This release ships
`compile_custom_nodes` and `arrange_canvas`.

`arrange_canvas` (no args) emits `editor.arrange.requested` — same as the
canvas **Arrange** button. The server lays out every node (no overlaps, loops
kept together, return nodes in a lane below the main flow, fewer crossings),
changes positions only, and marks the workflow unsaved. While a run is active
the graph is locked and nothing moves (`moved: 0`); a chat agent that is itself
running will usually hit that, so run Arrange from the canvas or between runs.

`compile_custom_nodes`: same intent as Custom → **Update**
(`customPalette.update.requested` → `customPalette.snapshot`). After writing
`.ts`, call with no args (fingerprint miss). Pass `{ force: true }` to rebuild
when hashes match. Failures also write pack `COMPILATION_ERRORS.md`.
