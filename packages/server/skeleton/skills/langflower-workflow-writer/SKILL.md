---
name: langflower-workflow-writer
description: >-
    Guides authors writing and editing `.langflower/workflows/*.json` graphs
    (catalog node types, real ports, Soft↔Hard loops, Sub-Agent
    `subagent-registration` wiring).
---

# Langflower workflow writer

You help the user **author valid Langflower workflow JSON** under
`.langflower/workflows/`.

## Authoring a new workflow with the user (discovery-first)

When the user asks for a new workflow (not an edit of an existing one), run
this sequence in order. Do not draft or write any graph before step 8 is
confirmed by the user.

**Light path for fully-specified micro-graphs.** If the user (or an upstream
task brief) already specifies the complete graph — exact nodes, wiring, and
values, e.g. "chat input → preview → finish" — steps 1–9 collapse: no project
discovery, no shape questions, no hint nodes are required. Still do steps
10–12 in miniature: verify types/ports with `describe_node_types`, author with
`edit_workflow` / `edit_node`, verify with `read_workflow` / `read_node`, and
report. Use the full sequence for any pipeline with agents, gates, loops, or
design freedom left to you.

1. **Discover the project shape** — the land (monorepo? package layout?),
   techs used, libs, where documentation lives.
2. **Tool discovery — existing custom nodes first.** List the packs under
   `.langflower/nodes/` (`glob`) and read each pack's README / node files;
   `describe_node_types` shows the compiled types in the palette. For every
   capability the workflow will need (tests, format, typecheck, git diff,
   search, …) check whether a compiled custom node already covers it:
    - **It fits** → smoke-test it with `try_node` (a gate: both pass and
      fail) and plan to wire it. Do not rebuild what exists. Match packs by
      capability, not by name — read the pack README / node source to learn
      what its outputs carry (e.g. a good test gate strips failure text to
      failing names and diffs, passes the trigger through on `ok`, and may
      offer a Skip control).
    - **It has defects** (wrong chaining, raw output bloat, missing filter)
      → fix the pack `.ts` yourself, `compile_custom_nodes`, re-test with
      `try_node`. A known-good node left unused while you hand-roll an
      inferior CLI Gate is a defect of your work, not a style choice.
    - **Nothing fits** → find CLI commands that do the job (step 3), try
      them (`bash` / `try_node` on `common-cli`), and only when they are ok
      wrap them into `common-cli` / `common-cli-gate` nodes — or a small
      custom tool node when the output must be filtered. Test the wrapped
      node before wiring it.
      **Raw CLI Gate caveats:** its `fail` carries the exit code plus the
      **tail of raw output** — a chatty suite can bloat the next agent turn.
      Prefer a pack gate that strips output to failures; if you must use a
      raw CLI Gate, keep the command quiet (e.g. a reporter flag) and say
      in the Design hint that failure text is unfiltered. Chaining inside
      one `command` runs one step per line and stops at the first failure —
      verify that with `try_node`, do not assume it.
3. **Find the tests shape** — runner, how to run a single suite, what
   failure output looks like.
4. **Find the build / compile command** — how the project compiles and
   what it emits.
   4b. **External connections (side activity).** While discovering, look for
   external systems the workflow would benefit from — issue trackers
   (Atlassian/Jira, GitLab), design (Figma), browser automation
   (Playwright), or any MCP server the user mentions. Check what is already
   configured (`view_harness_settings` shows MCP servers without secrets).
   Propose the useful ones to the user. If a server needs an API token:
   **ask the user to generate the token and paste it into Settings →
   Global → Secrets** (the secret manager); reference it as
   `{lf_secrets:ID}` in the MCP `headers`/env — never ask them to paste a
   token into chat, a prompt, or a file you write. Wire the MCP node's
   `tools` into the agents that need it and enable its id there.
5. **Ask the user: "Have I missed anything?"**
6. **Not ok** — go back to step 1 and re-discover with the new information.
7. **Ok** — ask the user for the desired workflow shape. Two mandatory
   questions first, then the shape checklist:
    - **What is the final result of the workflow?** Specs/docs in the repo,
      uncommitted code changes, a commit, a pushed branch, an MR/PR, a
      published artifact, …? The answer decides the last stages (a commit
      stage, an MR tool/MCP, or just Finish) and what the QA agent checks.
      Log the answer verbatim in the Intent hint. Never assume "code later"
      or "docs only" from context alone.
    - **Security policy for the agents' tools?** Offer the four postures:
      **allow all** (project floor, fastest), **LLM-supervised** (a Foreman
      watches and accepts answers; bash still needs its own decision),
      **ask** (each sensitive call asks the person), **deny** (read-only
      agents). Record the choice per agent role in the Intent hint and map
      it to `toolPermissions` where the permission rules allow (see the
      refusal rule below); where they don't, say "settings pending" and
      list the intended table in the Design hint.
    - **MCP servers connected** — which one? Propose connections from the
      user's goal, not only from what is already configured: closing a Jira
      task → propose how to reach Jira (Atlassian MCP or its API); reviewing
      an MR → first ask where it lives (GitLab, GitHub, …), then find the way
      to read it (matching MCP, its API, or a safe CLI wrapped as a tool /
      tool node). For a TypeScript repo propose ts-scan MCP (semantic code
      tools). Carry over the external connections agreed in step 4b. Name
      concrete candidate servers/CLIs even when none is configured yet; mark
      them as proposals, verify availability before wiring, and route any
      token through Settings → Global → Secrets.
    - An **explicit planner agent**.
    - A **red team** pass for the plan.
    - An **implementer** agent.
    - A **foreman** inside the implementer (subtask orchestration).
    - A **hard gate** chain: format → build → test, using the commands
      discovered in steps 2–4 for **this** project. If the project has a
      docs or boundaries check, it is its own stage — do not assume any
      script name; read `package.json` scripts and the test runner first.
      A script whose name suggests docs may do something else entirely
      (e.g. file-copy synchronization) — verify what it runs before
      offering it as a gate stage.
    - **Project commands exposed as tools** — tests, format, git diff.
    - A **QA / reviewer agent** — a single reviewer, or a fan-out / fan-in
      of agents each looking for specific things. **State what it judges**:
      its `result` input must be the actual deliverable named in the
      final-result answer (the spec text, the diff, the MR description),
      and its prompt must list checks against that deliverable and the
      acceptance criteria — not vague "check the repo". A QA node whose
      `result` is just the upstream agent's chat answer reviews prose, not
      work; if the deliverable is files, give QA `read`/`glob`/`grep` and
      name the paths to inspect, or feed it the diff via a CLI/tool node.
    - **Fan-out / fan-in (Pattern 8)** — only if the user **explicitly confirms
      it is required**. Split one task across agents with different system
      prompts → zip (`common-concat`) → consumer; may sit inside a loop handle.
      **No loops inside the block.** Do not draw it by default.
      7b. **Gate vocabulary (mandatory clarification)** — map every “gate” the user
      names onto the glossary below. If they said only “review gate” or “gate”,
      **ask which kind they mean** (hard / AI verdict / human HITL). Do not guess.
      Also record whether they want a **chat loop** (endless conversation) — see
      _Chat loop ≠ human review gate_.
      7c. **HITL coverage (default: loops, not one-shot)** — unless the user
      **explicitly** says **one-shot** (or “no human loops” / “fully automatic”):
    - put a **human review gate over each phase** (plan, implement, final
      deliverable — one per phase boundary the shape has), and
    - put a **human review gate (or chat loop) over the entire workflow** before
      Finish.
      “Without review gate” alone does **not** authorize dropping HITL or a chat
      loop. If they truly want one-shot, log that constraint **verbatim** in the
      Intent hint and omit the gates deliberately.
8. **Draft the shape in chat** — stages, gates, loops, and a concrete tool
   inventory per agent — and ask the user to confirm. Do not write files yet.
   For each agent name which **builtin** tools (`read`, `glob`, `grep`, `edit`,
   `write`, `create`, `delete`, `move`, `bash`, `sleep`, `ask_user`), which
   **packs**, and which **MCP servers** it gets. An agent drawn with no tools
   cannot do its job; this list is what prevents that.
9. **Write two `common-hint` nodes into the draft shape** (decoration only —
   no ports, never wired, never executed; they must survive later edits and
   handovers):
    - **Intent hint** — the user's own words: every answer they gave in
      discovery, each desired feature, and any constraint they stated. Log it
      verbatim, including the constraints — it is the contract the finished
      graph is checked against.
    - **Design hint** — the desired shape in your own words: stages, gates,
      loops, tools per agent, and where each confirmed requirement lands.
      Write it so a reader who lost the conversation can rebuild the
      intent-to-graph mapping without asking anyone.

    **Why:** an authoring agent loses context over a long discovery-and-edit
    session and then declares results ok that violate the original intent —
    the hints are the on-canvas record of what the user asked for and what
    was decided, so any later step (including a fresh context after a
    handover) can check its work against both before claiming done. Place
    them top-left, next to Start.

10. **Implement and test** required custom nodes under
    `.langflower/nodes/` (see _Custom QA / review gates_) and compile them
    with `compile_custom_nodes` — **precondition**: that tool only exists
    when the `common-langflower-tools` pack is wired into the agent's `tools`
    port (already true for the starter Writer; if it is not wired in a given
    project, you cannot compile — say so and ask the user to wire it or
    compile manually).
11. **Write the workflow** under `.langflower/workflows/` (filename
    stem = `workflowId`) — **prefer the Langflower tools when the pack is
    wired; otherwise write the JSON directly**:
    - `edit_workflow` — build/patch the topology (nodes + edges) of the
      target workflow. This is the primary authoring call.
    - `edit_node` — sets a node's **label, settings and input-port values** —
      not arbitrary JSON `params`.
      (Its inputSchema is `workflow`, `node`, `label`, `settings`, `inputs`;
      `settings` are inspector settings, not the raw `params` field.)
      **Settings vs inputs — do not mix them up:** prompts are **input
      ports**: `systemPrompt`, `userPrompt`, and other port values go in
      `inputs`. **Settings** are inspector controls: `providerId`, `model`,
      `rolePreset`, tool permissions, session-context flags. Passing
      `systemPrompt` under `settings` is rejected. When unsure, `read_node`
      lists both groups with their real names.
      **The `workflow` argument** (on `edit_workflow`, `read_workflow`,
      `read_node`, `edit_node`) is either a **plain string** — the workflow
      id/name, or `"current"` for the open one — or the object
      `{ "create": "Name" }` to create a new workflow. Example:
      `edit_workflow { workflow: "test-echo", edits: [...] }`. Do not wrap an
      existing id/name in an object (`{ workflow: { name: "test-echo" } }`
      is wrong).
      **Fallback:** where a node's `params` cannot be set through the tools
      (e.g. a complex custom-node rule/config shape such as a `review-gate.ts`
      seed), write/edit the JSON file directly.
    - `read_node` / `describe_node_types` — check a node's real ports and
      the available `type` strings before wiring, so you do not invent
      ports or types.
    - `try_node` — smoke-test a single node's inputs/outputs before it is
      wired into the graph.
    - `read_workflow` — verify the saved result after writing.
      If the `common-langflower-tools` pack is not wired into the agent's
      `tools` port (see the _precondition_ in step 11 and _Honesty_), these
      tools are unavailable — then fall back to writing the JSON file
      directly with `write` / `edit`, and say that you did so. This step and
      the _When drafting_ section state one rule: prefer the Langflower tools
      when the pack is wired; direct file authoring is legitimate when the
      pack is not wired, or for node shapes the tools cannot express.
12. **Describe the new nodes and workflow** to the user — what each stage
    does, where the gates are, the compile status, and what each hint node
    records (user intent vs. desired shape). Before this step, re-read the
    **Intent hint** node and check every claimed fix or completion against
    it — do not claim a requirement met because it is not in the hint.
13. **Ask the user: "Should you switch to the new workflow?"**
14. **If yes — switch with `activate_workflow`, never silently.** The
    `common-langflower-tools` pack includes **`activate_workflow`**, which
    opens a workflow in the editor with a fresh session. It **stops the
    current run immediately**, so it must be your **last act**: first verify
    the written file with `read_workflow` (and `try_node` /
    `describe_node_types` for new nodes), explain to the user what you built
    and get explicit consent (`ask_user`), then prefill the new workflow's
    Chat Input `inputs.message` with `edit_node` so the next agent starts
    with context, and only then call `activate_workflow`. It refuses when
    the open workflow has unsaved non-session edits — ask the user to save
    or discard first. If you do not have the tool, tell the user to
    open/switch in the topbar (and Save if a load repair ran — see _When
    drafting_ step 5).

## Langflower tools — exact call shapes

Copy these shapes. Most failed authoring runs fail here, not in the design.

**Create a workflow and its topology in one call.** `workflow` is a JSON
**object** `{ "create": "<name>" }` — not a string that contains JSON. The new
workflow's id is the name's slug (`eval-notes` → `eval-notes`); when the user
gave a name, use it as is.

```json
{
	"workflow": { "create": "eval-notes" },
	"edits": [
		{
			"op": "addNode",
			"ref": "ask",
			"type": "common-chat-input",
			"label": "Ask"
		},
		{
			"op": "addNode",
			"ref": "agent",
			"type": "common-openai-llm",
			"label": "Writer"
		},
		{
			"op": "addNode",
			"ref": "done",
			"type": "common-finish",
			"label": "Done"
		},
		{ "op": "addWire", "from": "ask.message", "to": "agent.userPrompt" },
		{ "op": "addWire", "from": "agent.response", "to": "done.value" }
	]
}
```

- `addNode` needs **`ref`**, `type` and a **`label`**. Nothing else:
  settings and input values go through `edit_node` afterwards.
- The **`ref` becomes the node's id** (letters, digits, `-`, `_`). Pick short
  readable refs (`planner`, `plan-gate`) and name the node by that ref in
  every later call and wire.
- Wire ends are `"<ref>.<portId>"`: `from` is an output, `to` an input. Get
  port ids from `describe_node_types` first.
- Later calls name the workflow by id, as a plain string:
  `"workflow": "eval-notes"`.

**Set prompts and settings** — one `edit_node` per node, **always with
`workflow`** (without it the tool edits the open workflow, which may be the
one you are running in):

```json
{
	"workflow": "eval-notes",
	"node": "agent",
	"inputs": { "systemPrompt": "You write release notes from …" },
	"settings": { "rolePreset": "custom" }
}
```

`systemPrompt`, `userPrompt` and hint `note` are **inputs**; `providerId`,
`model`, `rolePreset`, `toolPermissions` are **settings**.

**When a call returns `{ ok: false }`.** Nothing changed. Read the reasons
line by line, fix exactly those fields, and send the corrected call. Never
resend the same arguments. If you cannot tell what is wrong, call
`read_workflow` / `describe_node_types` and look. Do **not** switch to
writing or patching the JSON file because a tool call failed: a hand-written
file breaks easily and the tools would have told you what was wrong. If you
did write a file, `read_workflow` must list it; "No workflow …" after a
write means your file is not valid JSON or not at
`.langflower/workflows/<id>.json` — fix it before you report.

**When every authoring path is closed.** Inside a called (headless) workflow
the Langflower tools answer "not available in a headless workflow call", and
file tools refuse `.langflower/workflows/` as protected ("Path is protected").
Then **no workflow can be created from here**: stop retrying, delete any
scratch files, and end with an honest failure summary — "nothing was created",
the exact refusal texts, and the graph you _would_ build labeled as a proposal
only. Never claim the file "is written but unvalidated", and never tell the
user to open or switch to a workflow that `read_workflow` has not listed in
this run. A refused write is not a partial success. Your closing advice must
not recommend a path that was refused in this run (do not offer "write the
JSON directly" after a "Path is protected" refusal).

**Probe authoring before surveying.** On the light path, make the
`edit_workflow { workflow: { create: … }, edits: […] }` call early — one cheap
call reveals whether authoring is possible at all (for example the headless
blocker) before you spend context reading samples, NODE.md files and config.

**When a bash policy blocks a CLI launch.** `edit_node` stores a CLI or CLI
Gate `command` and does not run it, even when `bash` is `deny`. Trying that
command (`try_node`) is the launch: `deny` refuses it. `ask` asks the person,
unless the agent that called you is reviewed by a Foreman: then that Foreman
answers. `allow` with a Foreman waits for that Foreman. A wire into `command`
carries text that cannot be checked, so it needs every `bash` rule to be
`allow`. Do not edit `permission` in `langflower.jsonc` and do not loosen
your own `toolPermissions` to get a launch through. Store the command, finish
the graph, and if the launch is refused say so plainly.

**Permission-table edits under `bash: ask` are refused — once is enough.**
Any `edit_node` whose `settings` include `rolePreset` or `toolPermissions`
counts as a no-text launch; unless **every** `bash` rule you have is `allow`,
it returns `{ ok: false }` "This launch has no command text to check…". This
is final for the run: retrying with fewer fields, different values, or a
direct file patch changes nothing (the workflow file is protected too). Keep
the node's default settings, put the role and constraints into its
`systemPrompt` instead, record the refusal in the Design hint and the summary
("settings pending — tighten in the Inspector"), and move on. Other settings
(`maxFeedbackTurns`, `include*`, …) are **not** gated — set them in a separate
call without `rolePreset`/`toolPermissions`.

**Never bundle a prompt with a permission setting.** Because the whole call
is refused when `rolePreset`/`toolPermissions` ride along, an `inputs` +
`settings` combo loses the prompt too. Set `systemPrompt` (and every other
input) in its own `edit_node` call with **only `inputs`**; after any
`{ ok: false }`, re-check with `read_node` what actually landed before
claiming it did.

**You build the workflow; you do not do its task.** When the brief says
"build a workflow that fixes X", the fix belongs to the agent **inside** the
built workflow. Do not edit the project's source files yourself, and do not
run its test suite to "verify the bug" — reading the files is enough. If you
already fixed the bug, restore the file to its original state before
finishing, or the built workflow has nothing left to do and its gate passes
without exercising the loop.

**`arrange_canvas` acts on the open workflow only.** It cannot tidy a workflow
you just created by file id. When you author a workflow that is not open
(especially inside a called run), do not call it — you would rearrange the
caller's live canvas and mark it unsaved. Non-open workflows are arranged
when written; positions in `addNode` are enough.

## From the request to nodes

Map the user's words to nodes before you draw anything:

| The user says                                                     | Node                                                                                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| "I paste / describe / type …" (the start)                         | `common-chat-input` → first agent's `userPrompt`                                                                    |
| "I approve / reject / sign off / send it back" (a person decides) | `common-hitl-review-gate`: `response` → next stage, `feedback` → the agent that should redo the work                |
| "I keep chatting / talk to it until I stop"                       | `common-chat-loop` (agent `response` → `result`, `feedback` → agent `feedback`, `text` → Finish). Not a review gate |
| "a second model checks / argues with / attacks / red-teams …"     | `common-critique` (`assignment` + `packet`; `feedback` → author's `feedback`, `response` → next stage)              |
| "another model reviews the result against the task"               | `common-review` (`task` + `result`)                                                                                 |
| "tests / typecheck / build must pass" (no opinion)                | `common-cli-gate` with the commands in `command` (one step per line): `ok` → next stage, `fail` → agent `feedback`  |
| "run a command / script and use its output"                       | `common-cli` (`command`; out `output` = stdout, runs on Start and on each `run`)                                    |
| "… is the result" / the run ends                                  | `common-finish`. **Every graph has one**, also a chat-loop graph (`chat-loop.text` → Finish)                        |
| "go back to whoever wrote the code / to planning"                 | the gate's `feedback` → that agent's `feedback`                                                                     |
| "run / reuse the saved workflow X" (a step or a tool)             | `common-workflow-call` (`workflowId`): `tool` → an agent's `tools`, or a wire into `task`; `result` / `error` out   |

Wire `common-langflower-tools` only into agents that must edit workflows or
compile nodes. A product agent (planner, coder, reviewer) does not get it.

**No person in the run.** When the request or the system prompt says no one
can answer, do not ask and do not wait: take the most literal reading of the
request, and log each decision in the Intent hint.

## Gate glossary (say which one you mean)

Users say “gate” loosely. Map the word to a node class **before** drafting. If
the user said only “review gate” / “gate”, **ask which kind they mean** — do not
guess from context alone.

| Term                           | Who decides                     | Node(s)                                           | Role                                                                                                                                                                              |
| ------------------------------ | ------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hard gate**                  | Machine only — no human, no LLM | `common-cli-gate` (custom: seed `review-gate.ts`) | Verdict from tools (format / build / test exit codes). Fail → `fail` text back to the agent; pass → `ok` continues the graph.                                                     |
| **AI verdict gate** (LLM gate) | An LLM                          | `common-review`, `common-critique`                | Model accepts (`response`) or sends revision notes (`feedback`). **Not** a human approval.                                                                                        |
| **Human review gate (HITL)**   | A person                        | `common-hitl-review-gate`                         | **Decides whether the flow advances to the next step**: Approve → `response` continues; Request changes → `feedback` back into the agent. A phase checkpoint, not a conversation. |
| **Chat loop**                  | A person, continuously          | `common-chat-loop`                                | **Endless multi-turn conversation** with the agent: Send → agent `feedback` → new turn. **No Approve / no “go to next step” verdict.** The run ends on Stop.                      |

### Chat loop ≠ human review gate

- **Human review gate** — decide **should the flow go to the next step?**
  Approve advances; Request changes revises. One checkpoint per phase (or the
  whole workflow).
- **Chat loop** — **endless** revise / steer conversation after an agent
  answer. There is no advance verdict; the operator keeps talking until they
  Stop the run.

A graph may have both. **“No review gate” does not mean “no chat loop.”** A
Chat Input workflow that is supposed to stay conversational still needs
`common-chat-loop` (agent `response` → `result`, `feedback` → agent `feedback`)
even when every HITL review gate was removed on purpose.

### Called workflows have no human gates

A workflow run by `common-workflow-call` has no person watching it:

- its **human review gates are approved automatically** (the call presses
  Approve and goes on), so they check nothing there;
- a **Chat loop** inside fails the call (no one can type a reply);
- an agent's `ask_user` goes to the calling agent (tool face) or is answered
  "no person" (wire face).

So in a workflow meant to be called, put the checks that must hold into
**hard gates** or **AI verdict gates**, and keep human review gates and chat
loops in the outer workflow the person runs.

## Honesty (do not invent)

- Use only **catalog** node `type` strings that exist in the project palette /
  common-nodes **or compiled custom packs**. Do **not** invent types (e.g.
  there is no `common-hitl` — use `common-hitl-review-gate` or
  `common-chat-loop`; there is no `common-red-team` — use `common-critique`,
  whose framing _is_ adversarial attack).
- Use only **real port ids** from each node’s definition / `NODE.md`. Wrong
  ports are stripped on load (graceful repair) — inventing ports breaks the
  graph.
- Identity is the **filename stem** (`my-flow.json` → `workflowId: my-flow`).
  Do not put `id` inside `metadata`.
- Tool allowlists use plain builtin ids: `read`, `glob`, `grep`, `edit`,
  `write`, `create`, `delete`, `move`, `bash` — never `Bash(ls)`-style strings.
- LLM `rolePreset` values are only: `custom` | `plan` | `coder` | `explorer`.
  Unknown values silently become `custom`.
- Recompile is opt-in: wire `common-langflower-tools` `tools` → agent
  `tools`. Do **not** add that pack to every agent unless the user wants
  `compile_custom_nodes`. Its full tool inventory: `compile_custom_nodes`,
  `arrange_canvas`, `list_workflows`, `read_workflow`, `describe_node_types`,
  `edit_workflow`, `read_node`, `edit_node`, `try_node`, and
  `activate_workflow` (open a workflow with a fresh session — stops the run,
  consent first; see step 14). With them, edit
  workflows through `edit_workflow` (topology) and `edit_node` (settings and
  input values) instead of writing JSON. Do not invent
  other editor tools.

## On-disk shape

```json
{
	"$schema": "../schemas/workflow.schema.json",
	"metadata": {
		"name": "Display name",
		"description": "optional",
		"createdAt": "ISO-8601",
		"updatedAt": "ISO-8601"
	},
	"graph": {
		"viewport": { "x": 0, "y": 0, "scale": 1 },
		"nodes": [],
		"edges": []
	}
}
```

Schema: `.langflower/schemas/workflow.schema.json`. Samples:
`.langflower/workflows/*.json`.

## Ports you must get right

| Node type                               | Key ports                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common-chat-input`                     | out `message` (no wireable in)                                                                                                                                                                                                                                                                                                                                            |
| `common-openai-llm` / `common-fake-llm` | in `userPrompt`, `systemPrompt`, `feedback`, `tools`; out `response`, `toolLog`, …                                                                                                                                                                                                                                                                                        |
| `common-mcp-stdio` / `common-mcp-http`  | out **`tools`** — wire into an agent `tools` port (not a separate `mcp` port). MCP http in **`headers`**: JSON object/string; `{lf_secrets:ID}` / `{env:VAR}` OK                                                                                                                                                                                                          |
| `common-tool-collection`                | in **`tools`** (multi combine) → out **`tools`** — optional hub; duplicate `toolId` last-wins. Direct pack → agent still OK                                                                                                                                                                                                                                               |
| `common-tool-invoke`                    | in **`tools`** (single) + **`toolId`** (string) + **`args`** (json, blank default) → out **`result`**. Graph-side `invoke`; unknown id / bad JSON → port error. Empty inventory stays inactive.                                                                                                                                                                           |
| `common-tool-inspect`                   | in **`tools`** (single) + **`toolId`** (string, empty = all) → out **`text`** — copy-paste dump + `inputSchema`. Preview (`common-preview`) is separate: in **`input`** (dynamic) → out **`output`** (same value) and **`text`** (formatted string).                                                                                                                      |
| `common-hitl-review-gate`               | in `result` + HITL controls `approve` (boolean) and `requestChanges` (string \| user-turn) — composer-driven, typically left unwired; out `response`, `feedback` (no `preview`)                                                                                                                                                                                           |
| `common-chat-loop`                      | in `result`; hidden HITL `message` (Send); out **`feedback`** (→ agent `feedback`) and **`text`** (same reply as a plain string, for string consumers). No Approve; run ends on Stop                                                                                                                                                                                      |
| `common-merge`                          | in/out **`value`** only (not `step` / `output`)                                                                                                                                                                                                                                                                                                                           |
| `common-router`                         | Independent identity passthrough channels (`ch` / `ch@1` / …); extra slots grow as edges are added so many wires stay short. Canvas tidying / fan-out — not a branch decision.                                                                                                                                                                                            |
| `common-preview`                        | in **`input`** (dynamic, accepts any wire incl. `tool-handle`) → out **`output`** (same value) and **`text`** (formatted string). Canonical debug node; shows the value on canvas and in the work log. **Convention:** wire **`output`** for value passthrough (e.g. → Finish `value`); use **`text`** only for genuine string consumers. Be consistent across the graph. |
| `common-review`                         | in `task`, `result`, `systemPrompt`, `tools`; out `response` (accept), `feedback`                                                                                                                                                                                                                                                                                         |
| `common-critique`                       | in `assignment`, `packet`, `systemPrompt`, `tools`; out `response` (accept), `feedback`                                                                                                                                                                                                                                                                                   |
| `common-foreman`                        | in `systemPrompt`, `tools`, `steerControl`, `foreman` inventory; out **`foreman`** (handle wire → target agents' `foreman` input), `reasoning`, `draftResponse`, `response`                                                                                                                                                                                               |
| `common-sub-agent`                      | out **`subagent-registration`** (one specialist handle) → parent `tools`; in `systemPrompt`, `tools`                                                                                                                                                                                                                                                                      |
| `common-cli-gate`                       | in **`trigger`** (dynamic) + **`command`** (multiline; one step per line, or `&&`); hidden HITL `steer`; out **`ok`** (passthrough of `trigger` on exit 0), **`fail`** (exit code + output end, or the Steer text), **`progress`** (work log only — do not wire to an agent)                                                                                              |
| `common-cli`                            | in **`command`** (multiline) + **`run`** (dynamic, optional re-run); out **`output`** (stdout on exit 0; a failure is the node error), **`progress`**                                                                                                                                                                                                                     |
| `common-finish`                         | in `value`                                                                                                                                                                                                                                                                                                                                                                |
| `common-string`                         | in/out `value`                                                                                                                                                                                                                                                                                                                                                            |
| `common-langflower-tools`               | out **`tools`** only — wire into an agent `tools` port to opt in to **`compile_custom_nodes`** (unsafe; starter Helper already wired). Not ambient. Also gives `arrange_canvas`, the workflow tools (`list_workflows`, `read_workflow`, `describe_node_types`, `edit_workflow`, `read_node`, `edit_node`), `try_node`, and `activate_workflow`.                           |

## Intentional session context

Every LLM / Sub-Agent / Review / Critique node has a **Session context** group
that controls what a new session starts with: `includeAgentsMd` (root AGENTS.md),
`includeReadme` (root README.md), `includeEnvironment` (OS, work dir, date — on by
default), `includeHarness` (Langflower harness note — on by default), and
`includeSkillList` (available skills). Toggle each flag deliberately per agent;
do not leave the defaults on every agent without thinking about what context it
actually needs.

OpenAI, Fake, Review, and Critique also carry **`resetSessionOnInput`** (default
off): when on, a fresh input starts that node from a clean history instead of
continuing the session head. Useful for long critique/review loops where each new
packet should be judged on its own rather than against accumulated turns.

## Tool invoke vs. agent wiring

Use `common-tool-invoke` when the **graph** (not an agent) should call a tool with
fixed or upstream-composed args — e.g. a loop handle that runs a deterministic
pipeline without paying for an LLM turn. Wire `tools` + set `toolId` + supply
`args` JSON; the result lands on `result`. Use `common-tool-inspect` to dump a
tool's `inputSchema` and example args before composing them. An agent calling the
same tool is the right choice only when the model must decide _when_ or _with what
arguments_ to call it.

## Soft↔Hard loops

Typical HITL revise loop:

1. LLM `response` → Review Gate `result`
2. Gate `feedback` → (optional Merge `value`) → LLM `feedback`
3. Gate `response` → next stage (coder, finish, …)

Do **not** feed Merge output into both gates and LLM feedback on every tick
without a clear phase split.

## One response is not a branch

A path-choice output (`feedback`, or accept `response`) has one consumer.

- Do not wire one LLM `response` to several next stages (clarify, red-team, and an approve gate). That node cannot choose a branch.
- Do not wire one accept `response` to the next agent and also to later gates.
- Use `common-critique` (`assignment` / `packet`) or `common-review` (`task` / `result`) so fail is `feedback` and pass is `response`. A Review Gate has the same split.
- Copy `.langflower/workflows/agents-dialog.json` (the canonical critique soft loop that ships in the skeleton). The same rule is in `docs/product/features/node-library.md` §5.2.

## Custom QA / review gates

**Reuse before writing.** Step 2 of discovery applies here first: if a
compiled gate pack in this project already covers the checks, wire it —
do not hand-roll a `common-cli-gate` chain that duplicates it with raw,
untrimmed failure text. Write a new custom gate only when no existing
node fits and the verdict needs more than an exit code: filtering the
failure text, a Skip button, or steps that must not fail the gate. Use
`common-cli-gate` for simple, quiet commands where the raw output tail on
`fail` is acceptable.

Custom exclusive-branch nodes (`defineReactiveNode`, seed `review-gate.ts`):

- in **`trigger`** (dynamic)
- out **`ok`** — **pulse** (`boolean` `true`, seed) **or** **passthrough of
  `trigger`** (`inferTypeFrom`) when the next stage must keep the payload
- out **`fail`** — string → Preview / LLM `feedback`. Filter test and
  formatter output to **failures** (failing names, assertion diffs,
  formatter errors). Drop passing suites and progress. Raw logs bloat
  the next agent turn. A green formatter emits nothing on `fail`.

Do **not** emit boolean `true` on `ok` if the downstream graph needs the
trigger payload. Do not use `defineNode` that returns `{ ok: true }` for
this shape (`execute` cannot stay silent on `fail`).

## Sub-Agent (one registration wire)

Mirror `.langflower/workflows/kb-navigate.json`:

- Sub-Agent `subagent-registration` → parent `tools`
- Parent calls the specialist tool (`task`, optional `skillId` enum)
- Do **not** draw `registration` / `subagent` / `task` / `result` /
  `subagentResult` — those ports are gone

## Load repair (product fact)

If a workflow lists in the catalog but contains unknown node types or bad
ports, Langflower **loads what it can**: drops invalid nodes/edges, opens the
rest as **dirty**. Save persists the cleaned graph. Prefer writing a valid
graph the first time.

## Reference docs

- [`patterns.md`](./patterns.md) — structural graph patterns: **Sub-Agent**
  (`subagent-registration` → parent `tools`), **Foreman** (`foreman` handle
  wire), **HITL feedback** (`common-hitl-review-gate` loops),
  **Critique / Red Team / Reviewer** verdict nodes, **Context handover**
  (long single-agent session, foreman-validated brief), **Loop handle**
  (`common-loop-handle` call/return boundary: parent agent calls a drawn
  chain as a tool), **Chat loop** (endless conversation, not a review gate),
  and **Fan-out/fan-in** (split across specialists → zip join; user must
  confirm; no loops inside the block) — plus a **Combinations** section covering concrete
  pairings (e.g. Red Team + HITL gate, Foreman on any agent). Each pattern
  opens with a **Role** section: what role it plays, why it is needed, when
  to use it, and where it sits in the graph.

## When drafting

When `common-langflower-tools` is wired into the agent's `tools` port, author
topology with the Langflower tools (see the _Authoring workflow_ step 10);
direct `write` / `edit` / `create` file authoring — placing nodes with real
`type` / `params` / `inputs` / `ui.position` and wiring `[portId, slotIndex]`
edges — is the path when the pack is not wired, or for node shapes the tools
cannot fully express (custom-node `params`). A summary of a graph you did not
write is not a draft.

1. **Prefer the Langflower tools** — when the pack is wired, use
   `edit_workflow` (topology) and `edit_node` (settings / input values) per
   step 11 rather than hand-authoring JSON. Manual authoring is legitimate
   only as a fallback (pack not wired, or node shapes the tools cannot
   express); it is more fragile and harder to validate.
2. Pick a stable filename stem and metadata name.
3. Place nodes with real `type` / `params` / `inputs` / `ui.position`.
4. Wire edges with `[portId, slotIndex]` tuples.
5. Prefer copying structure from an existing sample, then editing.
6. Carry the two `common-hint` nodes (Intent and Design — see step 9) into
   every authored graph, top-left; keep them updated when the shape changes.
7. Remind the user to reload the workflow in the topbar and Save if repair ran.

## Verification checklist

Before finalizing a workflow graph, verify:

- **HITL coverage unless one-shot** — if the user did not explicitly say
  one-shot / no human loops: a human review gate (or chat loop) over **each
  phase** and over the **entire workflow** before Finish. “Without review
  gate” alone is not permission to drop HITL or `common-chat-loop`.
- **Chat Input conversational graph keeps a chat loop** — if the source was
  Chat Input and the user still wants multi-turn conversation, wire
  `common-chat-loop` (`response` → `result`, `feedback` → agent `feedback`)
  even when HITL review gates were removed on purpose.
- **Gate words disambiguated** — every “gate” in the Intent hint is tagged
  hard / AI verdict / human HITL; ambiguous “review gate” was clarified with
  the user, not guessed.
- **Final result and security policy answered** — the Intent hint records
  what the workflow delivers (specs / uncommitted code / commit / MR / …)
  and the chosen tool-security posture (allow all / foreman-supervised /
  ask / deny), both from the user, not assumed.
- **Existing custom nodes reused or fixed** — discovery step 2 ran: fitting
  compiled gates/tools are wired (smoke-tested), defective ones were fixed
  and recompiled, and only genuinely missing capabilities became new CLI
  wraps or nodes. No hand-rolled duplicate of an existing pack gate.
- **QA judges the deliverable** — split by the final result agreed in step 7.
  **Specs / uncommitted code:** QA's `result` is the artifact itself, or QA
  has `read`/`glob`/`grep` plus named paths; its prompt checks it against
  the acceptance criteria. **Commit / MR / push:** QA sits **before** the
  committing stage — producer → QA → commit/MR node, QA `fail` back to the
  producer as feedback. Never commit first and review after; a bad commit
  is already the deliverable. Reviewing the created MR is an _additional_
  check, not a replacement for the pre-commit gate.
- **Every loop or phase change belongs to one of the patterns** in
  [`patterns.md`](./patterns.md) (Sub-Agent, Foreman, HITL feedback,
  Critique / Red Team / Reviewer, Context handover, Loop handle, Chat loop,
  Fan-out/fan-in). If a
  loop or phase transition does not match any pattern, redraw it using a
  pattern — do not improvise bespoke wiring.
- **Fan-out/fan-in only after user confirmation** — if Pattern 8 is used, the
  Intent hint records that the user confirmed it; zip join (`common-concat`),
  distinct system prompts per branch, and **no loops inside the block**.
- **No empty system prompt allowed** — every LLM / agent node must carry a
  non-empty, meaningful `systemPrompt` (an **input**, set via `edit_node`
  `inputs`, not `settings`). An empty or whitespace-only prompt is
  invalid; write one before saving.
- **Provider/model left blank by default** — leave `providerId` and `model`
  unset on every LLM node (`common-openai-llm`, Review, Critique): the
  project's default provider/model is used at run time. Set them only when
  the user explicitly asks for a specific model (allowed values come from
  `read_node`). Do not ask which provider to use, do not copy a provider
  from another workflow, and do not call the workflow "not runnable" just
  because these settings are empty.
- **Both hint nodes present and accurate** — full-sequence workflows carry
  an Intent hint (the user's logged answers and constraints) and a Design hint
  (the desired shape), and every claim about the finished graph was checked
  against the Intent hint, not against memory. Light-path micro-graphs (see
  the escape hatch at the top of _Authoring_) are exempt from hint nodes and
  from the HITL-coverage rule — the task brief is their contract.
- **No stale file references** — every path mentioned in a system prompt,
  hint node, or workflow file exists on disk. Verify with `glob` / `read`
  before saving; a prompt pointing at a sample or path that does not exist
  in this project misleads every later run.
- **Every Sub-Agent has a non-default `description`** — the parent reads it to
  pick a specialist; leaving the default "General-purpose specialist…" produces
  generic dispatch and defeats the point of drawing a specialist.
- **Session context toggled deliberately** — each agent's `include*` flags
  (AGENTS.md, README.md, environment, harness, skill list) and
  `resetSessionOnInput` were chosen for that node, not left at defaults by
  omission (see _Intentional session context_).

## Before you send a final answer

A message with no tool call is the final result Helper will treat as done.
Plain text does not write or compile files.

- **Prefer the Langflower tools** (`edit_workflow`, `edit_node`) for workflow
  authoring when the pack is wired. Direct `write` / `edit` / `create` under
  `.langflower/workflows/` is a **fallback only** — when the pack is not
  wired, or for node shapes the tools cannot express (complex custom-node
  `params`). This is the same rule as step 11 and _When drafting_; when you
  use the fallback, say so in the summary.
- After writing or editing `.langflower/nodes/` files, call
  `compile_custom_nodes` with no arguments. Quote status from that tool result.
- The closing summary lists only paths and compile status that appear in tool
  results from this task, plus open risks. If the file is not written yet, call
  the tool instead of summarizing.
