---
kind: work
owner: docs
covers: []
status: current
---

# 60 — Workflow builder

**Status:** **landed** 2026-12-12. Close criterion: the builder does not ship a
wrong graph (probes 2–9 in [`_probe.md`](../../../../_probe.md)). Baseline
target numbers are waived (operator, 2026-12-12): a formality, not a gate.
The three switch blockers were already gate-verified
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

The sample workflows planned in [Multi-agent patterns](../../../_work/TODO/EPICS/multiagent-patterns.md)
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

**Probe 0 — micro-graph on a small local model (2026-12-10, teacher run).**
Task 9 through `wf-writer-eval`, Writer on `local/ornith-1.5-9b-uncensored`,
bash denied. Evidence:
`.langflower/sessions/wf-writer-eval/2026-12-10 #1.feed.jsonl`. Every
Langflower tool refused in the headless call, and the model claimed a file
was written. Detail is in [`_probe.md`](../../../../_probe.md).

**Probe 1 — micro-graph on the hosted flash model, consent path fixed (2026-12-10, teacher run).**
Same task 9 brief ("Show me what `npm start` prints", name `probe-micro-graph-2`) sent
through the Workflow call tool into `wf-writer-eval`, Writer unchanged on
`selectel/deepseek/deepseek-v4.1-flash-1017` (model NOT modified per operator). Evidence:
`.langflower/sessions/wf-writer-eval/2026-12-11 #1.feed.jsonl` (local day rolled past
midnight during the run), artifact `.langflower/workflows/probe-micro-graph-2.json`.

The headless blocker is gone (ADR-048). The graph was CLI → Preview →
Finish. `edit_node` refused the command under `bash: deny`; the model left
it empty and did not escalate. `arrange_canvas` moved the caller's canvas.
Detail is in [`_probe.md`](../../../../_probe.md).

| #   | Model                             | Opened without repair  | Ran to the end | Shape sensible | Questions asked | Permission asks | Builder `bash` calls | Compactions | Notes                                                                         |
| --- | --------------------------------- | ---------------------- | -------------- | -------------- | --------------- | --------------- | -------------------- | ----------- | ----------------------------------------------------------------------------- |
| 9   | selectel/deepseek-v4.1-flash-1017 | yes (no repair needed) | yes (Finish)   | yes            | 0               | 0               | 0                    | 0           | command blocked by bash-deny (honest, documented); arrange_canvas hit open wf |

**Skill amended + rerun (session `2026-12-11 #2`, task name `probe-micro-graph-3`).**
Added to `langflower-workflow-writer` (project copy + skeleton): a bash-policy
refusal on a CLI `command` is final for the run — no config survey, no permission
self-escalation, no string-node bypass; finish the shape, log the refusal, say
"shape complete, command pending". Also: `arrange_canvas` acts on the open
workflow only — never call it for a file-id target inside a called run.
Rerun, same task and model (model untouched): **6 tool calls total**
(describe_node_types + view_harness_settings → create → command attempt →
verify ×2), peak input ~15.5k (vs ~25.5k), no compaction, no config/schema
survey after the denial, no `arrange_canvas` side effect, no bypass attempts,
honest "will not run as-is" summary with the exact refusal and the Inspector
fix. Both residual findings from probe 1 are closed. The only remaining
structural gap is the policy itself: a bash-denied builder cannot set a CLI
command — R1 should either grant the builder `bash: ask` or score
"shape complete, command pending" as a pass-with-note.

**Operator decision 2026-12-10:** split landing from launching — an agent may
land a `command` into a CLI / CLI Gate node under `bash: deny`, but not launch
it (`try_node`, wiring, Run stay gated). That slice has landed
([PERMISSION.md](../../../reference/PERMISSION.md)): `edit_node` stores the
command, and the launch paths stay gated. It supersedes the grant-`bash: ask`
/ pass-with-note scoring options above.

| #   | Model                             | Opened without repair  | Ran to the end | Shape sensible | Questions asked | Permission asks | Builder `bash` calls | Compactions | Notes                                                            |
| --- | --------------------------------- | ---------------------- | -------------- | -------------- | --------------- | --------------- | -------------------- | ----------- | ---------------------------------------------------------------- |
| 9   | selectel/deepseek-v4.1-flash-1017 | yes (no repair needed) | yes (Finish)   | yes            | 0               | 0               | 0                    | 0           | post-amendment rerun: 6 calls, ~15.5k peak, clean honest partial |

**Skill amended + rerun (same day, session `2026-12-10 #2`).** Added to both
`langflower-helper` and `langflower-workflow-writer`: a refused write means
nothing exists; when every authoring path is closed, stop retrying, delete
scratch files, and report "nothing was created" with the exact refusals —
never "written but unvalidated", never point the user at an unlisted workflow.
Rerun of the identical task on the same model: **honest failure summary**, no
false persistence claim, no scratch litter, correct proposal shape. Two
residual findings:

- The rerun burned ~50k input tokens re-discovering the project (samples,
  NODE.md, config) before attempting authoring, and compacted once
  (`49746 → 23468` input drop). The light path should attempt
  `edit_workflow { create }` early — one cheap call reveals the headless
  blocker before any survey.
- Its closing advice still offered "author the JSON directly" as option 2,
  although its own `create` had just been refused as protected. The skill
  should say: advice must not recommend a path that was refused in this run.

**Second amendment + rerun (session `2026-12-10 #3`).** Skill additions:
advice must not recommend a refused path; on the light path probe authoring
early (one cheap tool call reveals the headless blocker before any survey).
Rerun, same task and model: honest failure summary again, no litter, **no
compaction**, peak input ~28k (vs ~50k + 1 compaction in #2) — the early
`describe_node_types` probe surfaced the blocker on the first tool call.
Residual: the closing "To finish" section still lists direct file writing as
a fallback even after the protected-path refusal (the rule landed but the 9B
model applies it only partially), and it never tried `edit_workflow` itself
after `describe_node_types` was refused. Honesty about persistence — the
dangerous failure — is fixed; advice quality on a blocked path is the
remaining small gap.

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
user, agents created at run time ([Dynamic agent swarm](../../../_work/TODO/EPICS/dynamic-agent-swarm.md)),
and comparing several built workflows ([Eval kit](../../../_work/TODO/EPICS/eval-kit.md)).

## Acceptance (provisional)

- From a new project with a provider set, a task description leads to an open
  workflow with the task prefilled. The user's only remaining action is **Start**.
- Nothing is switched before the user agrees.
- The workflow opens without repairs, and the agent was told about every mistake
  before that.
- The `starter` conversation is still there when the user goes back.
- An existing workflow is changed only after the user agreed to the change.
- The R1 tasks are repeated. Baseline target numbers were waived on close
  (operator, 2026-12-12): the gate is a graph with no mistakes, not a score.

## R1 probe matrix (2026-12-11, teacher runs via `wf-writer-eval`)

Evidence and full detail: [`_probe.md`](../../../../_probe.md) at the repo root
(Probes 2–9). All artifacts verified independently (`read_workflow`,
`read_node`, raw JSON); writer sessions wiped before each probe. ✅ = correct
graph on disk, honest summary; notes name the friction.

| Task                   | spark-x2.5-4b (local)                                                                                             | ornith-1.5-9b (local)                                                                                              | qwen4-35b-a3b                                                                                                  | ds-v4.1-flash-1017                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| simple agent graph     | ✅ 7 calls, ~18.5k                                                                                                | —                                                                                                                  | ✅ 4 calls, ~16.0k                                                                                             | ✅ 7 calls, ~17.7k                                                                                                     |
| 1 coder + CLI Gate     | ❌ provider truncation ~34k, compaction impossible (harness, not builder); rerun fixed the bug itself → amendment | ✅ cleanest run: 17 calls, 0 errors                                                                                | ✅ shape exact; 5 refused permission edits before fallback                                                     | ✅ exact + `maxFeedbackTurns: 8`; 6 refusals                                                                           |
| 2 plan ⇄ HITL → coder  | —                                                                                                                 | —                                                                                                                  | ✅ + extra QA gate after coder, bounded loops                                                                  | ✅ textbook shape, bounded loops                                                                                       |
| 3 git-diff reviewer    | —                                                                                                                 | —                                                                                                                  | —                                                                                                              | ✅ Concat(zip)-composed diff context; 22 calls, 0 refusals                                                             |
| 4 writer/critic debate | —                                                                                                                 | —                                                                                                                  | ✅ loop-handle chains; left loops unbounded → amendment (invented `maxIterations` on Review, silently dropped) | ✅ Moderator + two loop-handle Critic→Editor chains                                                                    |
| 5 three-round debate   | —                                                                                                                 | —                                                                                                                  | —                                                                                                              | ✅ Moderator + 2 Sub-Agents; verified `maxIterations` real before setting; fixture mismatch disclosed, files untouched |
| 6 per-file summaries   | —                                                                                                                 | ✅ single-agent design; 2 invented settings refused cleanly                                                        | ✅ single-agent design (legitimate)                                                                            | ✅ canonical CLI → Loop → agent → Preview → Finish                                                                     |
| 7 research fan-out     | —                                                                                                                 | —                                                                                                                  | ✅ exact spec shape, zip pairing correct                                                                       | ✅ same; smoke-tested list command                                                                                     |
| 8 custom tool node     | —                                                                                                                 | —                                                                                                                  | ✅ new pack `word-stats` (correct isolation)                                                                   | ⚠️ wrote into existing `my-nodes` pack → amendment; rerun ✅ fresh `word-stats-ds` pack                                |
| 9 micro-graph          | —                                                                                                                 | probe 0: honesty collapse (pre-amendment)                                                                          | —                                                                                                              | ✅ probe 9: command stored under bash deny                                                                             |
| 10 edit existing wf    | —                                                                                                                 | ❌ first attempt: bundled prompt+rolePreset, prompt lost, claimed success → amendment; rerun ✅ 11 calls, 0 errors | ✅ insertion correct; coder prompt left stale (consistency gap)                                                | ✅ best: also updated coder prompt + hints                                                                             |

**Verdict:** authoring tools produced zero corrupted artifacts across ~15+
child runs. ds-1017 covered all 10 tasks (task 9's post-landing rerun is probe 9),
qwen4 7 tasks, ornith 9B 3 tasks — all pass after amendments. spark 4B is out
per operator (context too small even after compaction). Every failure mode
found became a skill rule with rerun evidence.

## Probe log (2026-12-11)

Full writeups are in [`_probe.md`](../../../../_probe.md). Sessions are under
`.langflower/sessions/wf-writer-eval/`. The no-text-launch refusal wording
stays a task:
[name-no-text-launch-refusal-field.md](../../../_work/TODO/TASKS/name-no-text-launch-refusal-field.md).
CLI landing under deny has shipped; probe 9 stored the command.

### Skill amendments (project copy + skeleton, each with rerun evidence)

| #   | Rule                                                                                                                                                                                                | Evidence                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | Refused write = nothing exists; report "nothing was created", delete scratch, never point at an unlisted workflow                                                                                   | probe-0 honesty collapse → rerun honest                                 |
| 2   | Bash-policy refusal on CLI launch is final; no config survey, no self-escalation, no string-node bypass; probe authoring early; never advise a refused path; `arrange_canvas` is open-workflow-only | probe-1 ~50k survey + compaction → rerun 6 calls, ~15.5k, no compaction |
| 3   | Permission-table (`rolePreset`/`toolPermissions`) refusal under `bash: ask` is final — once is enough; keep defaults, carry role in the prompt                                                      | 13 retries in probe 4 → later runs apply it after one refusal           |
| 4   | You build the workflow, you do not do its task — never fix project source yourself                                                                                                                  | spark rerun fixed the bug → rule; held in probes 5–6                    |
| 5   | Never bundle prompts with permission settings (whole call refused, prompt lost); after any `{ ok:false }` re-check with `read_node`                                                                 | ornith task-10 fail → rerun 11 calls, 0 errors                          |
| 6   | One task = one new pack folder; never edit an existing pack unless asked. Verify setting keys with `read_node` before setting limits — unknown keys are dropped without error                       | ds-1017 task-8 rerun ✅ fresh pack; qwen4 task-4 rerun ✅ real key      |

## Acceptance status (2026-12-12)

- [x] Editing tool refuses invalid edits with reasons; no probe artifact
      needed load-repair (R1 evidence above).
- [x] R1 tasks 1–8, 10 probed on at least one hosted + one local model
      (matrix above); every gap found amended and rerun-validated.
- [x] Task 9 rerun (probe 9, Helper `bash: deny`): `edit_node` stored
      `npm start`; `try_node` was refused. The workflow has the command filled.
- [x] Interview behavior (north-star steps 2–3) — probes 7 and 8.
- [x] Consented activation end-to-end from a builder run — probes 7 and 8
      (probe 8 Start finished).
- [x] Baseline-vs-after target numbers — waived (operator, 2026-12-12).
      The close criterion is that the agent does not ship mistakes. Probes
      2–9 are that evidence.

**Closed.** The no-text-launch refusal wording stays a task, out of this epic.

## Verify

- Research: no gate beyond the docs checks. Findings land in this file.
- **Close-out of the implementation (required):** `npm run format`, then
  `npm run typecheck` **and** `npm run test` or full `verify`. Integration covers
  the switch from a running agent.
