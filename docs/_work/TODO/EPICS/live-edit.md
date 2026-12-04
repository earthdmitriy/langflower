---
kind: work
owner: docs
covers: []
status: current
---

# Live edit — change a workflow while it runs

**Status:** unscheduled draft. Goes before
[Workflow builder](workflow-builder.md). Takes over
[TBD-011](../../TBD.md#tbd-011--live-editing-of-a-running-workflow): phase 3
starts only when its spike is green.

## Problem statement

An agent in `starter` writes a custom node and compiles it. It cannot test it.
The user has to:

1. stop the workflow;
2. drag the new node from the palette and wire it to the agent;
3. start again and explain: "you made this node in the last session, test it now".

The cause is general: a workflow cannot be changed while it runs. Neither the user
nor an agent can add a node, draw a wire or move a box.

## Goal

A running workflow can be edited by the user and by an agent. An agent uses a tool
that was connected during the run on its next step, and keeps its conversation.

The prompt that must work in `starter`: **"Create the tools you need, and hard gates
for running the project and its tests."**

## What the code does today

Checked in code; line numbers left out on purpose.

| Fact                                                                                                                                                                                 | Meaning                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `RuntimeEditor` refuses to add or remove nodes and edges during a run ([runtime-editor.ts](../../../../packages/runtime/src/runtime-editor.ts))                                      | First lock                                                                     |
| `isGraphLocked()` refuses the same edits on the server, and also moving and resizing ([apply-editor-mutation.ts](../../../../packages/server/src/workflow/apply-editor-mutation.ts)) | Second lock. The same check guards switching workflows, which must stay locked |
| The canvas, palette and inspector are disabled during a run                                                                                                                          | Third lock                                                                     |
| The runner connects the edges once, at start ([runtime-runner.ts](../../../../packages/runtime/src/runtime-runner.ts))                                                               | A new edge would carry no data                                                 |
| An agent reads the tools wired to it from the **current** graph before each step ([get-live-wired-tools.ts](../../../../packages/server/src/bridge/get-live-wired-tools.ts))         | **A new tool wire needs no runner change**                                     |
| A tool pack made with `defineToolRegistrations` needs no run context                                                                                                                 | **A new tool node works as soon as it is in the graph**                        |
| The tools an agent had at start are kept and merged with the current ones                                                                                                            | Disconnecting a tool does not take it away                                     |
| Run context (settings, secrets, MCP connections) is built for all nodes at start                                                                                                     | Other node types added later have no context                                   |
| Replacing a custom node with a newly compiled version already works during a run (epic 40)                                                                                           | Only nodes that are already on the canvas                                      |

So adding a tool is much smaller than editing everything. Adding a gate is in
between: it needs new data wires, but always the same few.

## Phases

Each phase is useful on its own and leaves the tree green.

### Phase 1 — Tools and gates during a run

Solves the problem statement. Three parts, in this order.

**1a. Tools**

- The user or an agent adds a **tool node** and connects it to the `tools` input of
  a running agent. The agent can call it on its next step.
- Disconnecting the tool takes it away on the next step.
- Langflower Tools gets a tool for this, for example
  `connect_tool({ nodeType, agent })`, so an agent can write, compile, connect and
  test a node in one conversation.
- Tool packs without run context first. MCP nodes, Sub-Agents and Loop handles can
  wait for phase 3.

**1b. Try any custom node**

- An agent runs a compiled node once, outside the workflow, with inputs it chooses,
  and gets the outputs or the error back. For example
  `try_node({ nodeType, inputs, params })`.
- This is how it checks that a gate both passes and fails before relying on it.
  It also covers custom nodes that are neither tools nor gates.

**1c. Hard gates**

A hard gate is a node the agent's answer must pass, such as "the project starts" or
"the tests are green". The agent cannot skip it, unlike a tool it may forget to call.

Adding one always makes the same change. The wire from the agent's `response` to the
next node is replaced by three:

| From             | To                                    |
| ---------------- | ------------------------------------- |
| agent `response` | gate `trigger`                        |
| gate `ok`        | the node that received `response`     |
| gate `fail`      | agent `feedback` (next to the others) |

A second gate goes between the first one and the next node. The agent gets one tool
for this, for example `add_gate({ nodeType, agent })`, and not free wiring. The user
can do the same on the canvas.

What the runner must learn, and no more:

- Connect and disconnect these wires in an active run.
- Build the run context for one node. A gate needs at least the project folder.
- **Do not replay old values.** An output repeats its last value to a new wire. The
  gate would check the previous answer at once.
- **Add to `feedback` without reconnecting it.** Its wires are joined once, at start.
  Joining them again could repeat the last feedback as a new turn.

Fallback if the spike fails: the agent itself holds its answer until the gate
accepts it. The [Foreman](../../../reference/FOREMAN.md) already works that way with
OpenAI, Fake and Sub-Agent.

### Phase 2 — Edits that do not touch the running part

- Move, resize, rename and arrange nodes.
- Add, connect and remove nodes that are not connected to the running part.
- Saving and switching rules stay as they are.

No runner change: it needs separate answers to "may this be edited?" and "may the
workflow be switched?", which are one check today.

### Phase 3 — Edit the running part

Spike first. Connect and disconnect data wires, and add and remove nodes, without
stopping the run. The runner changes and the meaning of a new wire for each input
mode (`single`, `merge`, `combine`, `zip`) are worked out in
[Dynamic pipelines, option G](dynamic-pipelines.md).

The spike must show: a wire is added to and removed from an active run without a
restart, and no agent loses its conversation. If it fails, phases 1 and 2 stay and
phase 3 goes back to TBD.

## Rules

- **An agent can manage nodes only when Langflower Tools is wired to it.** By default
  agents cannot change their own workflow. The wire is the user's consent: it covers
  adding, connecting, removing, recompiling and trying nodes, gates included. There is
  no extra question for each edit. The project's tool permissions apply as they do to
  any tool.
- `starter` has Langflower Tools wired, so it can do this from the start.
- An agent's conversation is never reset by an edit
  ([ADR-016](../../../adr/016-llm-session-init-vs-feedback-turns.md)).
- Finished nodes do not run again because of an edit.
- Edits go into the open **session's** copy of the graph, as all edits in a session
  do ([SESSIONS](../../../reference/SESSIONS.md)). The workflow file changes only
  when the user saves the session graph as the workflow. An edit makes the
  session's earlier Continue points outdated.
- All open browser tabs see the edit.

## Research before phase 1

1. Add a tool node and a `tools` wire to a running agent in a scratch branch. Does
   the next step list and call the tool? Check OpenAI, Fake, Review, Critique and
   Sub-Agent.
2. The list of tools in the system prompt is written once, at start. Do small local
   models call a tool that only appears in the tool list?
3. A tool connected during the run follows the project's permissions from its first
   call. Is that true today?
4. The agent has no tools wired at start: is anything missing?
5. What happens to the new node when the run stops, and on the next start?
6. What does the canvas need to show a node that joined during a run?
7. Insert a gate after a running agent in `starter`, during its first answer and
   during a later one. Does the gate check each answer exactly once, and does a
   failure start exactly one new turn?
8. Can a node run alone beside an active run? A second, private runtime is the first
   thing to try.
9. Which ports make a node a gate? `trigger`, `ok` and `fail` are a habit today, not
   a rule.

## Out of scope

- Switching the workflow during a run. The [Workflow builder](workflow-builder.md)
  has its own way to do it.
- Agents that create other agents
  ([Dynamic agent swarm](dynamic-agent-swarm.md)).
- Undo.

## Acceptance

**Phase 1**

- In `starter`, one prompt is enough: the agent writes a tool node, compiles it,
  connects it, calls it and reports the result. The user does not stop the run or
  touch the canvas.
- The prompt from the [Goal](#goal) works: the agent writes the tools and the gates,
  tries each gate with a passing and a failing case, and connects them. Its next
  answer reaches the user only after the gates pass. A failure goes back to the agent.
- The user can do the same by hand: drag the node from the palette, draw the wire.
- A disconnected tool is gone on the next step.
- The agent's conversation continues through all of it.
- An agent without Langflower Tools has no way to change the workflow.

**Phase 2**

- The user can arrange the canvas and draw an unconnected part during a run. The run
  is not affected.

**Phase 3:** written after the spike.

## Open questions

- Should `connect_tool` and `add_gate` also save the new node into the workflow file,
  or leave that to the user?
- The queued [Wiring helper](../wiring-helper.md) locks wiring in the UI during a
  run. Keep its port highlighting and drop the lock?

## Verify

**Close-out (required):** `npm run format`, then `npm run typecheck` **and**
`npm run test` or full `verify`. Integration covers a tool connected to and
disconnected from a running agent, a gate added during a run that fails once and then
passes, and an agent without Langflower Tools that cannot change the workflow.
