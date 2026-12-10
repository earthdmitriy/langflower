---
kind: work
owner: docs
covers: []
status: current
---

# Workflow builder

**Status:** unscheduled draft. Comes after phase 1 of Live edit (`docs/_archive/DONE/EPICS/58-live-edit.md`),
then [research](#research-phase-required-first). No epic number; the remaining
implementation waits for the research answers. Exception (operator, 2026-12-07):
the three technical blockers — `activate_workflow`, the workflow list refresh,
and load-repair feedback to the agent — are implemented and gate-verified
([R3](#r3-how-does-the-switch-happen)).

## North star

1. In the `starter` workflow the user writes: "I have a task: ‹description›.
   Build a workflow for me."
2. The agent looks at the project and asks about what is unclear.
3. It creates a workflow, explains in plain words what each part does, and asks
   if everything is OK. Changes are made until the user agrees.
4. It opens the new workflow in the editor.
5. The task is already filled in in the chat input. The user presses **Start**.

## Decisions

- The builder is part of `starter`.
- If its knowledge is too large for one skill, `starter` keeps its own skill and
  loads a separate `workflow-builder` skill with the `skill` tool when it is needed.
  That tool exists and is off by default.
- It creates new workflows and changes existing ones.
- Workflows are edited through a **tool with built-in checks**, not by writing JSON
  with file tools. That tool is `edit_workflow`, with `read_workflow`,
  `list_workflows` and `describe_node_types`, built in phase 1b of
  Live edit (`docs/_archive/DONE/EPICS/58-live-edit.md`). It
  works on any workflow, open or not, and covers nodes, wires and settings.
- It may write custom nodes. It tests them in the same conversation, which needs
  Live edit (`docs/_archive/DONE/EPICS/58-live-edit.md`).

## What already ships

| Step                       | Today                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask the user               | `ask_user` is allowed by default. `starter` also has a Review Gate for replies                                                                                                                                                                                                                                                                                         |
| Write a workflow           | The Helper loads the workflow-writer skill (`skill` tool) and builds the graph with `edit_workflow` / `edit_node`, which check every edit; starter's prompt says so since 2026-12-09 (the Writer Sub-Agent left starter the same day)                                                                                                                                  |
| Add a custom node          | The Helper loads the node-writer skill, writes the pack, calls `compile_custom_nodes`, wires it to itself and calls it in the same run (Live edit probe A, 2026-12-09)                                                                                                                                                                                                 |
| Prefill the task           | Chat Input keeps its text in `inputs.message`, and the composer shows it ([workflow-execution](../../../product/features/workflow-execution.md))                                                                                                                                                                                                                       |
| Run without choosing model | An agent node with an empty provider and model uses the project default ([CONFIG](../../../reference/CONFIG.md))                                                                                                                                                                                                                                                       |
| Open a broken file         | Load removes unknown nodes and bad edges and opens the rest as unsaved ([repair-workflow-graph.ts](../../../../packages/server/src/workflow/repair-workflow-graph.ts)). The user sees a notice. Since 2026-12-07 `activate_workflow` refuses a repair-needed target and lists every dropped node/edge id to the agent, so it can fix them before anyone opens the file |

## Missing capabilities

### 1. Edit workflows reliably — moves to Live edit

Checked before Live edit: Langflower Tools had only `compile_custom_nodes` and
`arrange_canvas`. An agent could still edit a workflow **file**. What was missing
around that, and where Live edit 1b answers it:

- **No check.** Nothing validates the JSON until the user opens the workflow. The
  agent cannot find out that a node type, port or wire is wrong. _Answered:_
  `edit_workflow` refuses with a reason per edit.
- **No node catalog.** The skill tells the agent to read ports from `NODE.md`,
  but those files are not in a user's project or in the npm package. _Answered:_
  `describe_node_types`.
- **No layout.** `arrange_canvas` works on the open workflow only, and does
  nothing during a run. _Answered for the open workflow:_ every edit arranges and
  zooms to fit. A workflow that is not open is arranged when it is written.
- **The workflow list is stale.** _Answered 2026-12-07._ `list_workflows` and
  `activate_workflow` both broadcast `workflow.list.snapshot` to all tabs, so a
  file an agent wrote (raw file tools included) appears without reconnecting.
  Save/rename/connect refresh is unchanged.

### 2. Switch the open workflow — implemented 2026-12-07

`activate_workflow` ships on Langflower Tools ([R3](#r3-how-does-the-switch-happen)).
The three browser-path blockers below were re-verified 2026-12-07 and are all
still real; the direct server call routes around them without weakening the
browser path:

- `workflow.load.requested` is not on the list of messages the tools node may
  send ([langflower-tools-rpc.ts](../../../../packages/server/src/bridge/langflower-tools-rpc.ts)).
- The load handler ignores a request that does not come from a connected
  browser ([wire-workflow-handlers.ts](../../../../packages/server/src/bridge/wire-workflow-handlers.ts)).
- Load is refused during a run (`GRAPH_LOCKED`), and the agent that asks is
  itself part of the run.

## Missing knowledge

`langflower-workflow-writer` explains the file format, the main ports and the
feedback loop. It lacks:

- **Patterns.** No catalog of workflow shapes and no guide from a kind of task to
  a shape (one agent, plan and review, fan-out, test gate, red team, loop handle,
  Foreman, context handover).
- **Most nodes.** Fewer than half of the built-in node types are mentioned. Loop,
  If, Switch, Concat, Loop handle and Foreman are not.
- **Working references.** It points to `red-team.json` and to a file under
  `docs/`. A new project has neither.
- **How to interview.** Nothing says what to ask before building, or how to
  explain a graph to someone who has not used Langflower.

The sample workflows planned in [Multi-agent patterns](multiagent-patterns.md)
could be both the user's manuals and the builder's templates.

## Research phase (required first)

Output: answers written into this file, with evidence from real runs. Throwaway
code only.

### R1. How well does it work today?

Give the current `starter` 8–10 real tasks. Use at least one local model and
one strong hosted model. This is the baseline, and it shows which gap costs the
most.

**Draft (2026-12-09), to be agreed before any run.** The tasks run on the demo
project: a todo list with `npm start` (prints the list and exits) and
`npm test` (`node --test`, 4 tests), inside the Langflower git repo.

| #   | Task (what the user writes after "I have a task:")                                                                                                                   | Shape it should find                                | Main gap it probes               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------- |
| 1   | "`openTodos` returns done todos too. Fix it; `npm test` must pass." (the bug is planted first; it differs from the `formatTodos` break used in the Live edit probes) | coder agent + CLI Gate on `npm test`                | test gate, one agent             |
| 2   | "Add `removeTodo(todos, id)` with a test."                                                                                                                           | planner → coder + test gate                         | plan and review                  |
| 3   | "Review my uncommitted changes in `demo-project/` and list problems." (a small diff is made first)                                                                   | reviewer agent with `git diff`                      | project commands as tools        |
| 4   | "Write a short README section on how to use the todo CLI."                                                                                                           | writer + critic loop                                | loop handle / feedback           |
| 5   | "Debate `proposer.txt` against `critique.txt` for three rounds and summarize who is right."                                                                          | two agents in a dialog, fixed rounds                | red team, Loop                   |
| 6   | "For each file in `src/`, write a one-paragraph summary into `notes/`."                                                                                              | Loop over a file list → agent per file              | fan-out, Loop, Concat            |
| 7   | "Research whether this project should switch from `node --test` to Vitest and give a recommendation."                                                                | one research agent, read-only tools                 | the plain case: do not overbuild |
| 8   | "Build a workflow where an agent counts open todos with a tool and reports the count after each change."                                                             | custom tool node pack wired into the built workflow | custom nodes in a built workflow |
| 9   | "Show me what `npm start` prints." (no agent needed)                                                                                                                 | CLI → Preview, no agent                             | light path, micro-graph          |
| 10  | "Add a reviewer to the workflow you built for task 2." (runs after task 2, on its saved workflow)                                                                    | `edit_workflow` on an existing workflow             | changing, not creating           |

**Protocol.**

- One new `starter` session per task, in the table's order (task 10 uses task
  2's saved workflow).
- The first message is "I have a task: ‹task›. Build a workflow for me." plus
  the commands it needs (`npm start`, `npm test`), so the builder has no
  reason to probe with `bash`.
- "No `bash`" applies to the builder (the `starter` Helper) only. A `bash`
  call by the builder is a finding. Agents inside the built workflow may use
  `bash` or CLI nodes; that is their job.
- Permission asks are expected: a CLI or CLI Gate command the builder sets
  with `edit_node` or tries with `try_node` follows its `bash: ask`. The
  probe driver allows safe commands the task needs (project scripts,
  read-only commands) and counts every ask; anything else goes to the user.
- Questions get the same scripted facts each time. Activation is approved,
  then the new workflow is started once with the prefilled task.

**Models.**

- Hosted: `deepseek/deepseek-v4.1-flash-1017` (project default; it calls
  tools added during a run). All 10 tasks.
- Local: the LM Studio model loaded at the time, named in the results. Tasks
  1 (gate), 6 (Loop), 9 (micro-graph) and 10 (change an existing workflow),
  after the hosted run.
- `qwen/qwen4-35b-a3b` is out: it did not call tools added during a run (Live
  edit probes).

**Record per task and model.** Compactions are the evidence for R4: the
Writer Sub-Agent failed on context, not on a wrong decision.

| #   | Model | Opened without repair | Ran to the end | Shape sensible | Questions asked | Permission asks | Builder `bash` calls | Compactions | Notes |
| --- | ----- | --------------------- | -------------- | -------------- | --------------- | --------------- | -------------------- | ----------- | ----- |

**Support tooling (added 2026-12-07):** `view_harness_settings` on Langflower
Tools returns a read-only rendering of the effective config (defaults +
providers with `hasApiKey` flags + models list + MCP + permission floor +
harness + skills). Used to pick exact provider/model ids before a baseline
run without the operator typing them blind. Activates after a server
rebuild/restart; the tool is in production `common-nodes`, not a custom pack.

### R2. What does the editing tool look like?

**Answered** by Live edit (`docs/_archive/DONE/EPICS/58-live-edit.md`) 1b: small edits in one batch, applied all or
nothing, each failure returned with its reason. R1 decides only whether templates are
needed on top (`{ create: name }` from a template name).

### R3. How does the switch happen?

| Option                                       | For                               | Against                                                    |
| -------------------------------------------- | --------------------------------- | ---------------------------------------------------------- |
| A. Switch when the agent's turn has finished | Matches the north star            | The server must tell "waiting for the user" from "working" |
| B. **Open workflow** button in the work log  | Simple; the user stays in control | One more click                                             |
| C. Stop the run at once and switch           | Simple                            | A stopped turn is not saved, so the last answer is lost    |

**Consent (decided by the user 2026-12-05):** the agent prepares the workflow with
`edit_workflow`, describes it, then asks the user: "Is it OK? Should I activate this
workflow? The current session will be paused." Only on a yes does the switch happen,
and the current session is paused, not lost.

**Three decisions (user, 2026-12-07):**

1. **Immediate switch.** The run stops the moment the agent calls the tool, not
   after its turn. The call is the agent's last act; the explanation must be
   sent before it. Option C's lost-answer risk is handled by that ordering.
2. **Fresh session.** Activation creates a new session from the saved workflow
   file; it never binds the newest existing session. This answers the
   session-copy vs file-graph question ([SESSIONS](../../../reference/SESSIONS.md)):
   after an agent edits a file, the user sees the file's graph. Older sessions
   stay listed.
3. **Do not save dirty edits.** If the workflow being left has unsaved unbound
   edits, the tool refuses with a reason and names the workflow; the user saves
   or discards first. Never auto-save, never silently discard. Bound-session
   edits are autosaved and flushed already, so they are safe.

**Design: `activate_workflow` on Langflower Tools** — a direct server call in
`createLangflowerToolsRpc` (the `workflow.edit` pattern), not a browser intent.
The three blockers under "Missing capabilities" were re-verified 2026-12-07 and
are all still real; the direct call routes around them without weakening the
browser path. "Paused, not lost" needs no new pause primitive: hard Stop already
flushes the session head, and the `starter` conversation stays in its session.

Sequence:

1. Preconditions, refuse with a reason: the target workflow exists; the outgoing
   graph is not unbound-dirty (decision 3).
2. Return the tool result, then run the switch **outside** the tool call — the
   handler must not await the settle of its own run (deadlock). Server-side
   mirror of the topbar's stop-then-load
   ([settle-parked-run.ts](../../../../packages/ui/src/app/features/topbar/settle-parked-run.ts)):
   interrupt the run → wait for settle → leave the bound session →
   `loadWorkflowIntoSession` → `createWorkflowSession` from the file (fresh,
   decision 2) → bind → set the current workflow id → broadcast current /
   session / feed snapshots to **all** tabs.
3. The work log clears by design; the explanation stays readable in the
   `starter` session feed (going back to `starter` shows it). The task goes into
   the new workflow's Chat Input `inputs.message` **before** the call.

**Implemented 2026-12-07** — the three technical blockers (activation tool,
list refresh, repair feedback) were exempted from the R1/R4 gate by the
operator and shipped:

- `planWorkflowActivation`
  ([activate-workflow.ts](../../../../packages/server/src/workflow/edit/activate-workflow.ts))
  prechecks before the result returns: refuses `{ create }` objects, nothing
  open for `"current"`, unbound-dirty outgoing edits (names the workflow), and
  repair-needed targets — listing every dropped node/edge id with "fix with
  `edit_workflow` and retry", so the agent learns every mistake before anyone
  opens the file.
- `runWorkflowActivationSwitch`
  ([activate-workflow-switch.ts](../../../../packages/server/src/bridge/activate-workflow-switch.ts))
  runs after the tool result (`setTimeout(…, 0)` — the handler never awaits its
  own run's settle): stop → leave session → load → fresh session from the saved
  file → `setCurrentWorkflowId` → broadcast all slices to every tab, including
  the catalog. Load failures/repairs broadcast (no browser requester; see
  [BRIDGE.md](../../../../packages/server/src/bridge/BRIDGE.md)).
- `list_workflows` broadcasts `workflow.list.snapshot` too (list refresh for
  files written with raw file tools).
- Already-open target: allowed — the run stops and a fresh session opens from
  the saved file; the old conversation stays in its session tab (unit-tested).
- The unbound-dirty refusal is unit-only: `ensureSessionForRun` binds a session
  at run start, so a running agent cannot observe that state.
- Gates green 2026-12-07: `npm run typecheck` + unit + integration
  (`tests/integration/ws/activate-workflow.ws.test.ts` covers the switch from a
  running agent and the repair refusal). **Restart the dev server** to activate
  the tool (production `common-nodes` change).

### R4. What knowledge does the agent need, and in what form?

- How large the patterns, the node knowledge and the interview guide are together,
  and so whether the separate `workflow-builder` skill is needed. The limit is the
  context of a local model.
- Where the node catalog comes from: a tool that reads the live palette (includes
  custom nodes) or generated text in the skill.
- ~~Can one agent do the interview and the building, or is the Helper and Writer
  split still right?~~ Answered 2026-12-09 for building: one agent. Writer had
  a 32k context, compacted three times and wrote nothing; the Helper alone
  built gates and a tool node. R1 checks the interview on top.

## Scope after research (provisional)

**In:** templates if R1 asks for them, pattern knowledge, `starter` prompts,
and a new use-case. Opening a workflow from an agent and the workflow list
refresh shipped 2026-12-07 (see above).

**Out:** the editing tools and the node catalog, and editing a running graph (all
Live edit (`docs/_archive/DONE/EPICS/58-live-edit.md`)), starting the new workflow without the
user, agents created at run time ([Dynamic agent swarm](dynamic-agent-swarm.md)),
and comparing several built workflows ([Eval kit](eval-kit.md)).

## Acceptance (provisional)

- From a new project with a provider set, a task description leads to an open
  workflow with the task prefilled. The user's only remaining action is **Start**.
- Nothing is switched before the user agrees.
- The workflow opens without repairs, and the agent was told about every mistake
  before that.
- The `starter` conversation is still there when the user goes back.
- An existing workflow is changed only after the user agreed to the change.
- The R1 tasks are repeated, and the results are better than the baseline. The
  target numbers are set after R1.

## Verify

- Research: no gate beyond the docs checks. Findings land in this file.
- **Close-out of the implementation (required):** `npm run format`, then
  `npm run typecheck` **and** `npm run test` or full `verify`. Integration covers
  the switch from a running agent.
