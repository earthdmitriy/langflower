---
kind: work
owner: docs
covers: []
status: current
---

# 58 — Live edit — change a workflow while it runs

**Status:** **landed** 2026-12-09 — phases 1 (1a–1d) and 2, acceptance met
(see [Real-model check](#real-model-check-2026-12-09)). Phase 3 and the open
questions moved back to
[TBD-011](../../../_work/TBD.md#tbd-011--live-editing-of-a-running-workflow);
it starts only when its spike is green. The
[Workflow builder](../../../_work/TODO/EPICS/workflow-builder.md) builds on
these editing tools.

## Problem statement

An agent in `starter` writes a custom node and compiles it. It cannot test it.
The user has to:

1. stop the workflow;
2. drag the new node from the palette and wire it to the agent;
3. start again and explain: "you made this node in the last session, test it now".

The cause is general: a workflow cannot be changed while it runs. Neither the user
nor an agent can add a node, draw a wire or move a box.

## Goal

An agent can read and edit any workflow through one set of tools. The open
workflow, and the running one, are special cases of that, not separate tools. A
running workflow takes the edits it can; an agent uses a tool connected during the
run on its next step, and keeps its conversation. The user sees every change on the
canvas.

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

### Phase 1 — Edit workflows, tools and gates during a run

Solves the problem statement. Four parts, in this order.

**1a. Tools during a run — landed (2026-12-04)**

- The user or an agent adds a **tool node** and connects it to the `tools` input of
  a running agent. The agent can call it on its next step.
- Disconnecting the tool takes it away on the next step.
- On the canvas the user first presses **Unlock live edit**. Without it a run locks the
  canvas as before. Agents do not need it: their consent is the Langflower Tools wire.
- Only tool packs without run context could be added at first. Since phase 2 any
  node can be added; it gets its run context when a wire joins it to the run.
  Wires through a router or a muted node stay locked.
- Shipped as `connect_tool` / `disconnect_tool`. Replaced by `edit_workflow` in 1b.

**1b. Workflow editing tools**

One contract for every workflow. Langflower Tools gets these tools; they replace
`connect_tool` and `disconnect_tool`.

Reading:

| Tool                                      | Returns                                                                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_workflows()`                        | Id, name, and whether it is open or running                                                                                                                      |
| `read_workflow({ workflow })`             | Nodes (id, type, label) and wires (`node.port` → `node.port`)                                                                                                    |
| `read_node({ workflow, node })`           | One node as the inspector shows it: settings (value, default, allowed values, a permission per wired tool) and input values                                      |
| `describe_node_types({ types?, parts? })` | Description, inputs (wire type, value kind, default, allowed values), outputs, settings. `parts` picks some. From the live palette, so custom nodes are included |

Editing: `edit_workflow({ workflow, edits })` for the topology, and
`edit_node({ workflow, node, label?, settings?, inputs? })` for one node's label,
settings and input values. Decided (2026-12-05): two tools, so `edit_workflow`
stays small in the agent's context.

- `workflow` is an id or name, `"current"` for the open one, or `{ create: name }`.
- Edits, applied in order:

| Edit         | Fields                                 |
| ------------ | -------------------------------------- |
| `addNode`    | `ref`, `type`, `label?`, `position?`   |
| `removeNode` | `node`                                 |
| `addWire`    | `from: "node.port"`, `to: "node.port"` |
| `removeWire` | `from`, `to`                           |

- `node` is an id, a label, or the `ref` of a node added earlier in the same batch.
  Slots of multi-input ports are chosen automatically.
- `edit_node` `settings` covers everything the inspector shows, for example an
  agent's model, role preset and tool permissions. `inputs` covers every input
  that takes a value, such as the command that starts an MCP server. Secrets are
  set by name only, never by value.
- **All or nothing.** Every edit is checked before anything changes. One failure
  leaves the workflow as it was.
- **Every failure says why, in words the agent can act on.** Each problem names the
  edit by its position and what to do instead, for example: `edits[2]: node "Tests"
(type my-tests) has no input "input". Inputs: trigger.` Checks cover unknown node
  types, nodes, ports and settings, values that are not allowed, wire types that do
  not match, a second wire into a single input, required inputs left empty, and
  edits a running workflow cannot take yet.
- A success lists what changed and, during a run, when each edit takes effect.

Where the edits land:

| Target                      | Effect                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------- |
| A workflow that is not open | Written to its file once every check passes                                           |
| The open workflow, idle     | Applied to the open session, like a canvas edit. Saving stays manual                  |
| The open workflow, running  | The same, and each edit is marked **now**, **next start**, or refused with the reason |

During a run, at first: tool nodes and tool wires (1a) and a node inserted after an
output (1d) take effect **now**. Changed settings take effect at the **next start**.
A changed input value or label takes effect **now**: decided (2026-12-05), the
input is connected to the new value and the node is not rebuilt. Removing a node
that is running is refused. Phases 2 and 3 widen this without new tools.

**Observability.** When an edit to the open workflow adds or moves nodes, the canvas
arranges itself and zooms to fit in every open tab, so the user sees what changed.
New nodes are placed by Arrange unless `position` is given. This needs arranging
during a run (positions only), which is part of phase 2 brought forward. The agent's
tool call and its result appear in the work log as for any tool.

Landed (2026-12-05) as above, with these differences:

- During a run, new nodes other than self-contained tool packs were refused at
  first, not queued for the next start (lifted by 1d and phase 2). Changed
  settings applied at the next start at first; since 2026-12-09 they reach the
  running node as a new run context (an agent on its next turn).
- Not checked yet: required inputs left empty, and secrets by name.
- Agent edits arrange the whole canvas, not only the new nodes. The user accepts
  this: in practice only `starter` is watched while an agent edits it.
- An agent may edit a workflow that is not open. That is intended: it prepares a
  workflow, describes it, and asks the user whether to activate it (see
  [Workflow builder § R3](../../../_work/TODO/EPICS/workflow-builder.md#r3-how-does-the-switch-happen)).

**1c. Try any custom node**

- An agent runs a compiled node once, outside the workflow, with inputs it chooses,
  and gets the outputs or the error back. For example
  `try_node({ nodeType, inputs, settings })`.
- This is how it checks that a gate both passes and fails before relying on it.
  It also covers custom nodes that are neither tools nor gates.

Landed (2026-12-05) as `try_node({ nodeType, inputs?, settings?, timeoutSeconds? })`.
A private instance beside any run answers open question 5: no second runtime is
needed. It gets the node's real run context. Permission asks have no one to answer
them, so the project's rules apply as they are. It runs custom nodes only at
first; since 2026-12-09 any palette node, so an agent can try CLI Gate. It ends
when the outputs go quiet (streaming `progress` does not count) or at the timeout.

**1d. Hard gates**

A hard gate is a node the agent's answer must pass, such as "the project starts" or
"the tests are green". The agent cannot skip it, unlike a tool it may forget to call.

There is no gate tool. A gate is one `edit_workflow` batch: remove the wire from the
agent's `response` to the next node, add the gate, and add three wires:

| From             | To                                    |
| ---------------- | ------------------------------------- |
| agent `response` | gate `trigger`                        |
| gate `ok`        | the node that received `response`     |
| gate `fail`      | agent `feedback` (next to the others) |

A second gate goes between the first one and the next node. The user can do the same
on the canvas.

What the runner must learn: **insert a node after an output during a run.** This is
its own epic: Runtime live rewiring, landed as epic 55
(`docs/_archive/DONE/EPICS/55-runtime-live-rewiring.md`).

Landed (2026-12-05) for `edit_workflow`: new nodes and wires during a run go to
`runner.applyLiveEdit` as one batch, each new node with its run context.
General enough for any check, still far short of phase 3.

Closed (2026-12-05): the canvas matches. With **Unlock live edit** on, the user
can drop any node, draw and remove wires, rename nodes and change input values
during a run. The canvas puts a removed wire back and lets the server's
broadcast remove it, so a wire the run refuses stays. Removing nodes came with
phase 2.

Changed (2026-12-09): the helper skill (§11c) teaches the gate in the agent's
answer path after all, with the built-in CLI Gate: `response` → gate
`trigger`, `ok` → the node that took the answer, `fail` → the agent's
`feedback`. A gate is not a tool: an agent that only needs to run a command
uses `bash`. Inserting a node after an agent's own `response` during a run is
proven in `live-tool-edit.ws.test.ts`. The earlier decision, for reference:

Decided (2026-12-05): cutting the agent's `response` is not needed. A gate goes
beside the agent's loop with the user, which stays intact:

- **Existing output → gate → previews.** It checks the output's current value
  at once. A value node → gate → previews branch with no wire to the run ran
  once when added until phase 2; since then it stays outside the run (decided
  2026-12-06). Starting such a cluster on request is
  [TBD-013](../../../_work/TBD.md#tbd-013--agent-starts-a-cluster-it-built-in-the-running-workflow).
- **Loop handle.** `task` → gate → `taskResult` and the handle's `tool` → agent
  `tools`, in one edit since phase 2. The agent runs the gate by calling the
  tool and gets its result.

Decided (2026-12-05): running a check again on demand needs nothing new. The
agent calls a custom node that offers a tool (1a), or a gate behind a loop
handle wired to its `tools`; each call runs it again. A finished node does not
run again because of an edit (see Rules).

Both are proven in `tests/integration/ws/live-tool-edit.ws.test.ts`. They found
one runner bug, now fixed: a wire from a node added in the same edit dropped
that node's first value as if it were a replay.

- The new node's inputs take existing outputs and get their current value, so a gate
  checks what is already there (decided 2026-12-05).
- Its outputs can replace the source of an existing `single` input, or join a `merge`
  input such as `feedback`, without the input's other wires repeating their values.
- Build the run context for one node. A gate needs at least the project folder.
- Show the new wires' values in the work log and the run state, as for other wires.

Fallback, not needed so far: the agent itself holds its answer until the gate
accepts it. The [Foreman](../../../reference/FOREMAN.md) already works that way with
OpenAI, Fake and Sub-Agent.

### Phase 2 — Edits that do not touch the running part

- Move, resize, rename and arrange nodes (arranging comes early, with 1b).
- Add, connect and remove nodes that are not connected to the running part.
- Saving and switching rules stay as they are.

Decided (2026-12-05):

- **A node added during a run joins it only through a wire.** A run may cover
  one cluster of the workflow (a partial start), so a node with no wire to the
  run stays outside it: no context, no values. Wires between nodes outside the
  run change the graph only. A wire to the run joins the node, and what it is
  wired to that was added during the run, and then gets its run context.
- **Only nodes added during this run can be removed.** The nodes the run started
  with stay until it stops. The runner keeps the subscriptions of each added
  node apart and ends them on removal; a `single` input it fed is left without
  a source, a `merge` input keeps its other wires.
- **A node waiting for an answer** (an ask-user or permission question) cannot
  be removed until the question is answered.

Landed (2026-12-05) as decided. Every graph edit during a run goes to
`runner.applyLiveEdit`; agent tool wires are marked as read live, so the runner
records them without wiring them, and tool wires no longer need an edit of their
own. `edit_workflow` `removeNode` and the canvas (with **Unlock live edit**) can
remove nodes added during the run. Open: a wire from a joining node to a node
that is neither in the run nor added during it is kept in the graph but not
wired.

### Phase 3 — Edit the running part

Most of the spike's question is answered by phases 1d and 2: the runner adds and
removes wires and nodes in an active run without a restart (`single` and `merge`
inputs, a new wire gets its source's last value), and no agent loses its
conversation. Phase 3 is what is still refused or missing, each its own
decision:

- **`combine` and `zip` inputs.** Rewiring them in a run is refused. Agent
  `tools` is `combine` but read live, so it is not affected. The meaning of a
  new wire for each mode is worked out in
  [Dynamic pipelines, option G](../../../_work/TODO/EPICS/dynamic-pipelines.md).
- **Router lanes and muted nodes.** Wires through them stay locked.
- **Removing the nodes the run started with.** Refused until the run stops.
- **A joining node's older wires.** A wire from a node that joins the run to a
  node neither in the run nor added during it stays in the graph, unwired.
- **Starting a cluster an agent built beside the run.** Not a live edit:
  [TBD-013](../../../_work/TBD.md#tbd-013--agent-starts-a-cluster-it-built-in-the-running-workflow).

### Real-model check (2026-12-06)

The Goal prompt ran in `starter` against an external provider
(`qwen/qwen4-35b-a3b`), driven through the Langflower MCP and the canvas.

- **Turn 1** ("Create the tools you need, and hard gates…"): Writer wrote two
  custom nodes (a run gate and a tool that starts the project), Helper compiled
  them and tried each with `try_node`, passing and failing. Nothing was wired;
  it asked which workflow to use.
- **Turn 2** ("Wire them into this running starter workflow now…"): Helper
  added, wired and removed nodes during the run through `edit_workflow` and
  changed inputs with `edit_node`; every accepted edit took effect at once and
  the canvas showed it. It ended with a Loop handle → Tool invoke chain wired to
  its own `tools`, but checked with `try_node` instead of calling that tool.

Found:

- `edit_workflow` items are one flat schema with every field of every `op`, so
  the model mixed fields (`addWire` with `type`, `removeNode` with `to`) and sent
  the same refused batch seven times although each error named the fix.
  Fixed (2026-12-09): each `op` has its own closed schema (`anyOf`), so an
  edit offers only its own fields.
- Writer ran `tsc` through `bash` instead of `compile_custom_nodes`; the
  node-writer skill called the pack `tsconfig` "the `tsc --noEmit` gate". Fixed
  in the skill, with the stale "other new types wait until the run is stopped"
  lines in the skeleton.
- `runner.start.requested` from the Langflower MCP never started the run; the
  same prompt from the canvas did. Fixed: a plain start skips parts that begin
  at a chat input, and now answers `runner.start.failed` (`chat-entry`) instead
  of nothing; start `starter` with `runner_hitl_event` to the chat input. See
  [BUG-2026-12-06](../../../bugs/BUG-2026-12-06-start-request-refused-silently.md).
- The chat loop takes an empty reply; the agent ignores it and both then wait.
  Fixed (2026-12-09): Chat Loop ignores a blank reply and keeps waiting; see
  [BUG-2026-12-09b](../../../bugs/BUG-2026-12-09b-chat-loop-blank-reply-deadlock.md).
- The demo project has no `package.json`, so `npm start` resolves to the
  Langflower monorepo above it. The prompt needs a project with scripts to
  judge "hard gates for the project and its tests". Fixed (2026-12-09): the
  demo is a dependency-free todo list with `npm start` and `npm test`
  (`node --test`); see `demo-project/README.md`.

Acceptance is not met yet: the agent did not, in one prompt, put a gate it then
used before answering.

### Real-model check (2026-12-09)

Same model and prompt, with the commands named ("The project runs with
`npm start` and its tests with `npm test`"), on the demo todo project.

- First run, with the Writer Sub-Agent still in `starter`: Helper tried two CLI
  Gates with `try_node` and handed Writer a tool pack. Writer has a 32k context;
  it compacted three times in about 15 minutes, re-read the same skills and
  files, and wrote nothing. Stopped.
- Fixed (2026-12-09): `starter` has no Writer. Helper writes workflows and
  nodes itself and loads `langflower-workflow-writer` /
  `langflower-node-writer` with the `skill` tool (`skill: allow`, skill list
  on).
- Second run, one prompt, no help: Helper read the workflow and
  `package.json`, tried CLI Gates for `npm start` and `npm test` (both pass),
  added them unwired, set each command with `edit_node`, then in one batch
  rewired `helper.response` → start gate → (`ok`) test gate → (`ok`)
  `review.result`, each `fail` → `helper.feedback`. Its own answer then went
  through both gates (start, then `node --test` 4/4) and reached Review. About
  three minutes.

Acceptance met for the Goal prompt: in one prompt the agent put a gate in its
answer path during the run and its answer passed through it.

Two more probes in the same day, each prompt naming every fact about the
commands and saying "Do not use bash" (a bash call means something is
missing):

- **Probe A** (write a tool, compile, connect, call), on `qwen/qwen4-35b-a3b`:
  the Helper wrote, compiled and wired `count_open_todos`, then never called
  it. It tried `echo`, Tool invoke nodes and old session logs instead. The
  model did get the tool: the prompt cache missed on the next step and the
  input grew by one tool definition. Fixed (2026-12-09): during a run the
  `edit_workflow` result names the tools the edit gave the calling agent or
  took from it ("Your tools now include: …"). This model then ran
  `bash count_open_todos`, so it does not take tools added mid-conversation.
- **Probe A** on `deepseek/deepseek-v4.1-flash-1017`: one prompt, no bash.
  Skill → write → `compile_custom_nodes` → `edit_workflow` → called
  `count_open_todos` → "2 of 3 open".
- **Probe B** (failure path), same run: asked through Review for two CLI
  Gates, it added them by recipe 11c. Then `formatTodos` was broken by hand
  and it was asked for `removeTodo` with a test. Its answer failed the
  `npm test` gate; the failure came back on `feedback`; it found and fixed
  the stray `'
 '`, and the next answer passed both gates to Review. No bash.

Phase 1 acceptance is met with a model that calls tools added during a run.
Small models may not; the tools now say so in the result.

Found and fixed (2026-12-09): `try_node` runs any palette node, and the CLI
and CLI Gate nodes run shell commands without a permission ask. A command an
agent sets or tries on them now follows that agent's `bash` permission.

## Rules

- **An agent can manage nodes only when Langflower Tools is wired to it.** By default
  agents cannot change their own workflow. The wire is the user's consent: it covers
  reading and editing any workflow, recompiling and trying nodes, gates included.
  There is no extra question for each edit, removing a gate included. The project's tool permissions apply as they do to
  any tool.
- `starter` has Langflower Tools wired, so it can do this from the start.
- An agent's conversation is never reset by an edit
  ([ADR-016](../../../adr/016-llm-session-init-vs-feedback-turns.md)).
- Finished nodes do not run again because of an edit.
- Edits to the open workflow go into the open **session's** copy of the graph, as all
  edits in a session do ([SESSIONS](../../../reference/SESSIONS.md)). The workflow
  file changes only when the user saves. An edit makes the session's earlier
  Continue points outdated.
- Edits to a workflow that is not open are written to its file.
- All open browser tabs see the edit.

## Research before phase 1

### Answered (2026-12-04)

A throwaway test changed the wiring of a running graph from outside the runner. It
used the real OpenAI-compatible agent and Review Gate, with a scripted model.

| Question                                             | Result                                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Is a tool added during a run usable?                 | **Yes**, on the agent's next step, also when the agent had no tools at start                      |
| Is a tool added during a run gone when disconnected? | **Yes**, on the next step                                                                         |
| Is a tool from the start gone when disconnected?     | **No.** It stayed callable until the run ended. Fixed in 1a                                       |
| Do small local models use a tool that appears later? | **Yes**: a 4B and a 9B model in LM Studio, one run each, though the system prompt did not list it |
| Does a gate added by the agent work?                 | **Yes**: one check per answer, one new turn per failure, and Review Gate sees only passed answers |
| Does a second gate work?                             | **Yes**, also when the agent adds it while it fixes the first gate's failure                      |
| Does the conversation continue?                      | **Yes**, in every case                                                                            |

A gate added while the agent waits at the Review Gate checks the current answer at
once. A failure then starts a new turn without the user. This is the proposed
behaviour. Starting only with the next answer also worked.

Not covered: the runner doing this wiring itself, the end of a run, the server and
the canvas, and agents other than the OpenAI-compatible one.

### Open

1. Fake, Review, Critique and Sub-Agent: the same tool and gate checks.
2. A tool connected during the run follows the project's permissions from its first
   call. Is that true today?
3. What happens to the new node when the run stops, and on the next start?
4. What does the canvas need to show a node that joined during a run?
5. Can `try_node` run a node alone beside an active run? A second, private runtime is the first
   thing to try.
6. Which ports make a node a gate? `trigger`, `ok` and `fail` are a habit today, not
   a rule. `describe_node_types` could say so, so an agent finds gates.
7. Where does `edit_workflow` share checks with workflow load
   ([repair-workflow-graph.ts](../../../../packages/server/src/workflow/repair-workflow-graph.ts))?
   Load repairs quietly; the tool must refuse with a reason.

## Out of scope

- Switching the workflow during a run. The [Workflow builder](../../../_work/TODO/EPICS/workflow-builder.md)
  has its own way to do it.
- Agents that create other agents
  ([Dynamic agent swarm](../../../_work/TODO/EPICS/dynamic-agent-swarm.md)).
- Undo.

## Acceptance

**Phase 1**

- In `starter`, one prompt is enough: the agent writes a tool node, compiles it,
  connects it with `edit_workflow`, calls it and reports the result. The user does not stop the run or
  touch the canvas.
- The prompt from the [Goal](#goal) works: the agent writes the tools and the gates,
  tries each gate and connects them. Its next
  answer reaches the user only after the gates pass. A failure goes back to the agent.
- The user can do the same by hand: drag the node from the palette, draw the wire.
- An agent changes a setting of a node, such as an MCP server's command, in the open
  workflow and in one that is not open.
- An invalid batch changes nothing, and its result tells the agent what is wrong and
  what is allowed instead.
- After an agent adds a node to the open workflow, every tab shows the canvas
  arranged and zoomed to fit.
- A disconnected tool is gone on the next step.
- The agent's conversation continues through all of it.
- An agent without Langflower Tools has no way to change the workflow.

**Phase 2**

- The user can arrange the canvas and draw an unconnected part during a run. The run
  is not affected.

**Phase 3:** written after the spike.

## Open questions

- A workflow that is not open, but has sessions: loading it opens its newest session,
  which has its own copy of the graph, so the user would not see the agent's edit.
  Proposed: after an edit, the next load opens a new session from the file. The older
  sessions stay in the session list.
- Arranging the whole canvas moves the user's own layout. Arrange only the new nodes
  and their neighbours if that turns out to annoy.
- The queued [Wiring helper](../../../_work/TODO/wiring-helper.md) locks wiring in the UI during a run;
  it must follow **Unlock live edit**.

## Verify

**Close-out (required):** `npm run format`, then `npm run typecheck` **and**
`npm run test` or full `verify`. Integration covers a tool connected to and
disconnected from a running agent, a setting changed in a workflow that is not open, a
refused batch that changes nothing, a gate added during a run that fails once and then
passes, and an agent without Langflower Tools that cannot change the workflow.
