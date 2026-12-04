---
kind: work
owner: docs
covers: []
status: current
---

# Workflow builder

**Status:** unscheduled draft. Comes after phase 1 of [Live edit](live-edit.md),
then [research](#research-phase-required-first). No epic number and no
implementation until the research questions are answered.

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
  with file tools.
- It may write custom nodes. It tests them in the same conversation, which needs
  [Live edit](live-edit.md).

## What already ships

| Step                       | Today                                                                                                                                                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask the user               | `ask_user` is allowed by default. `starter` also has a Review Gate for replies                                                                                                                                                               |
| Write a workflow           | Helper hands the work to the Writer Sub-Agent, which writes `.langflower/workflows/*.json` with file tools                                                                                                                                   |
| Add a custom node          | Writer writes the pack and calls `compile_custom_nodes`                                                                                                                                                                                      |
| Prefill the task           | Chat Input keeps its text in `inputs.message`, and the composer shows it ([workflow-execution](../../../product/features/workflow-execution.md))                                                                                             |
| Run without choosing model | An agent node with an empty provider and model uses the project default ([CONFIG](../../../reference/CONFIG.md))                                                                                                                             |
| Open a broken file         | Load removes unknown nodes and bad edges and opens the rest as unsaved ([repair-workflow-graph.ts](../../../../packages/server/src/workflow/repair-workflow-graph.ts)). The user sees a notice; the agent that wrote the file learns nothing |

## Missing capabilities

### 1. Edit workflows reliably

Checked: Langflower Tools has only `compile_custom_nodes` and `arrange_canvas`
([node.ts](../../../../packages/common-nodes/src/langflower-tools/node.ts)).
An agent can still edit a workflow **file**. What is missing around that:

- **No check.** Nothing validates the JSON until the user opens the workflow. The
  agent cannot find out that a node type, port or wire is wrong.
- **No node catalog.** The skill tells the agent to read ports from `NODE.md`,
  but those files are not in a user's project or in the npm package.
- **No layout.** `arrange_canvas` works on the open workflow only, and does
  nothing during a run.
- **The workflow list is stale.** The editor updates its list when a workflow is
  saved or renamed in the editor, or on connect. A file an agent wrote does not
  appear there.

### 2. Switch the open workflow

Checked: agents cannot do it. Three separate things are in the way:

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

Give the current `starter` 8–10 real tasks (fix a bug, write an article, research
a topic, review a pull request, process a list of files). Use at least one local
model and one strong hosted model. For each task record: did the file open without
repairs, did it run to the end, was the shape sensible, how many questions were
asked. This is the baseline, and it shows which gap costs the most.

### R2. What does the editing tool look like?

Decided: a tool that checks every edit and returns the mistakes to the agent.
Nothing invalid reaches the disk. It covers at least unknown nodes, missing ports,
wires between types that do not match, required inputs with nothing connected, and
unknown settings. It also places the nodes and updates the workflow list.

Open is what the agent passes in:

| Option                                        | For                                       | Against                                          |
| --------------------------------------------- | ----------------------------------------- | ------------------------------------------------ |
| A. The whole workflow as JSON                 | One call; the current format              | Long and error-prone for small models            |
| B. Small edits (add node, connect, set value) | Each mistake is reported where it happens | Many calls for a new workflow                    |
| C. A template name plus small edits           | Most likely to run; teaches known shapes  | Needs good templates; poor fit for unusual tasks |

Starting guess: B, with C for new workflows. R1 may change it. The tool must work on
a workflow that is not open. If the edited workflow is the open one, the rules of
[Live edit](live-edit.md) apply.

### R3. How does the switch happen?

| Option                                       | For                               | Against                                                    |
| -------------------------------------------- | --------------------------------- | ---------------------------------------------------------- |
| A. Switch when the agent's turn has finished | Matches the north star            | The server must tell "waiting for the user" from "working" |
| B. **Open workflow** button in the work log  | Simple; the user stays in control | One more click                                             |
| C. Stop the run at once and switch           | Simple                            | A stopped turn is not saved, so the last answer is lost    |

Starting guess: A. In `starter` the run does not end by itself: it waits at the
Review Gate. The topbar already stops such a waiting run before a switch
([settle-parked-run.ts](../../../../packages/ui/src/app/features/topbar/settle-parked-run.ts)).

Also answer:

- Unsaved changes in the workflow being left.
- Load opens the newest **session** of a workflow, which has its own copy of the
  graph ([SESSIONS](../../../reference/SESSIONS.md)). After an agent edits an
  existing workflow file, the user could see the old graph. This must be solved,
  because changing existing workflows is in scope.
- Several browser tabs: all of them switch today.
- The work log clears on a switch. Where does the explanation stay readable: in a
  Hint node, in the `starter` session, or both?

### R4. What knowledge does the agent need, and in what form?

- How large the patterns, the node knowledge and the interview guide are together,
  and so whether the separate `workflow-builder` skill is needed. The limit is the
  context of a local model.
- Where the node catalog comes from: a tool that reads the live palette (includes
  custom nodes) or generated text in the skill.
- Can one agent do the interview and the building, or is the Helper and Writer
  split still right?

## Scope after research (provisional)

**In:** the editing tool, a node catalog, opening a workflow from an agent, the
workflow list refresh, pattern knowledge, `starter` prompts, and a new use-case.

**Out:** editing a running graph ([Live edit](live-edit.md)), starting the new workflow without the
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
