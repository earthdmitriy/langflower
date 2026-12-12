---
kind: asset
owner: docs
covers: []
status: current
---

# Changelog

What changed in each version of the `langflower` npm package. The
[desktop launcher](#desktop-launcher) has its own versions, listed at the end.

## Upcoming

### Added

- An interrupted session can be continued. The nearest person-gate opens on the last completed output, or the agent's Steer opens when the graph has no such gate: Continue runs another turn, and typed text is the next instruction. A run that reached Finish does not offer this.

### Changed

- A new project ignores `.langflower/instances/` as well as `.langflower/temp/`.
- An MCP tool that returns an image shows that image to the model for this run. The bytes stay in process memory, with or without a workflow session.

### Fixed

- Opening a workflow shows that session's work log. The saved feed is no longer dropped when the graph arrives.
- Arrange from Langflower MCP waits for the canvas update. It no longer fails with `Unknown inbound bus event: editor.updateNodes` before any node moves.
- Arrange stays available during a run. It only moves nodes, the same as Fit.

## 0.6.0 (2026-12-12)

### Added

- **Langflower MCP in the product build.** `langflower-mcp` ships next to
  `langflower`. It speaks MCP on stdout and stays disconnected until a tool
  names an instance. Each running Langflower writes
  `.langflower/instances/<id>.json`. A second `langflower start` in that
  folder exits with an error that names the live id and port;
  `--new-instance` starts another headless process. Closing the MCP host
  does not stop Langflower.
- **CLI** and **CLI Gate** nodes run shell commands from the project folder.
  CLI sends the output on; CLI Gate is a ready hard gate: it passes on exit 0
  and sends the failure back to the agent. Write one command per line. When an
  agent tries the command (`try_node`) or wires a value into `command`, its
  `bash` permission decides. Storing the command with `edit_node` does not run
  it. `deny` refuses a launch. `ask` asks you, unless the agent that called
  this one has its commands reviewed by a Foreman: then that Foreman answers,
  including when this agent's bash is `ask`. `allow` with a Foreman wired to
  that agent asks the Foreman, and the feed names who answered in a sentence.
  An agent cannot
  wire a value into `command` unless every `bash` rule is allow. A `deny` agent
  cannot call another workflow.
- **Run a workflow from the command line**: `langflower run <workflow> --input
"<task>"` runs a saved workflow without the UI and prints what reaches its
  Finish node. A run that stops at a review gate exits with code `2` and lists
  the gate; continue it with `--session <id> --reply <node>.<port>`. Questions
  from `ask_user` are answered for the agent, and tools that ask for permission
  are denied unless you pass `--allow <tool>`. Add `--json` for the whole
  outcome, including token usage, and `--no-session` to keep no session file.
  Press Ctrl-C to stop the run (exit code `130`); the session keeps what it
  wrote.
- **Workflow call node**: let an agent call another saved workflow as a tool.
  Set the node's workflow, name and description, and wire its `tool` into the
  agent's `tools`. The agent's task goes into the workflow's Chat Input, and
  what reaches its Finish node comes back as the tool result. Review gates in
  the called workflow are approved automatically, since no person watches
  it; a Chat Loop there fails the call. When one of its agents calls
  `ask_user`, the calling agent gets the question and answers it with a
  second call (it can ask you first); Stop on the agent stops the called
  workflow too. The node's `progress` output shows each
  call's status, time and token usage. The node also works on a wire: each
  value on its `task` input is one call, the Finish value comes out on
  `result`, the name of the Finish that fired on `finish`, and a failure on
  `error`.
- **Live edit**: give an agent new tools while it works. Press the lock button on
  the canvas during a run, add a tool node and connect it. The agent can use it on
  its next step. Disconnecting a tool takes it away. With live edit on you can
  also add any node, connect and disconnect wires, rename nodes, and change input
  values and settings on the canvas or in the inspector. The running node gets
  a new value at once; an agent uses changed settings, such as its model, role
  or tool permissions, from its next turn and keeps its conversation. The
  inspector says so while you edit a running workflow; how a custom node takes
  new settings depends on how it is written. A node you add joins the run when you wire it to the run, and you can
  delete it again while the run goes on; the nodes the run started with stay
  until it stops. An agent can do the same with `edit_workflow`, and wire its
  tools and other nodes in one edit.
- An agent with **Langflower Tools** can read and edit workflows: list them, read
  one, look up node types, and add, change or remove nodes and wires, settings
  included. It can also create a workflow, and during a run add and wire tools to
  itself, so it can write a tool, compile it and test it without you restarting
  the workflow. If any edit is wrong, nothing changes and the agent is told why.
  Changes to the open workflow show on every tab, arranged and zoomed to fit, and
  stay unsaved until you save.
- An agent with **Langflower Tools** can read and change any node's settings and
  input values, the same ones the inspector shows: for example the model, role,
  system prompt and tool permissions of an agent it just added. It can also look
  up everything about a node type in the palette, or only its inputs, outputs or
  settings. A changed input value reaches a running node at once, without
  restarting the workflow.
- **Long tool results are saved in full.** When a tool returns more than the
  agent's limit (`maxToolResultChars`), the agent gets the start of it and a
  note with the path of a file under `.langflower/temp/` that holds all of it,
  so it can read the rest. New projects ignore `.langflower/temp/` in git.
- An agent with **Langflower Tools** can try a node on its own (`try_node`),
  built-in or custom: it runs the node once with inputs it chooses and sees
  what came out, for example to check that a gate both passes and fails before
  using it.

### Changed

- A **Foreman** checks its agents every 180 seconds. Its default policy, and
  the prompt that reviews a shell command, allow `bash` only when the command
  is read-only and every path stays inside the project. Dropping a Foreman
  onto the canvas shows that policy in **systemPrompt**, so it can be read
  and extended.
- The docs now say plainly that wiring **Langflower Tools** to an agent is the
  highest privilege: that agent can change any agent's permissions and run
  custom node code, so its `bash: ask` shows you its commands but does not
  protect you. Wire it only to agents you trust (ADR-048).
- **Starter** builds and changes workflows with `edit_workflow` and
  `edit_node`, which check every edit, instead of writing workflow JSON files.
- When an agent wires a tool to itself during a run, the `edit_workflow`
  result names the new tools (and the ones it lost), so the agent calls them
  instead of looking for another way.
- **Starter** has no Writer Sub-Agent any more. The Helper writes workflows
  and custom nodes itself and loads the workflow-writer or node-writer skill
  when it needs one, so it no longer hands the work to an agent with a small
  context.
- Asked for hard gates, the starter helper puts a **CLI Gate** in front of
  its own answer during the run: the answer goes on only when the command
  passes, and a failure comes back to it. It no longer stops the run to add a
  new node.

### Fixed

- An `edit_node` that sets `rolePreset` or `toolPermissions` and is refused
  because bash is not allow for every command now names those settings, and
  names any other fields in that call that were left unchanged. The edit
  still does not land.
- An agent that has already answered no longer starts its opening turn again
  when a wired tool handle refreshes (for example after `edit_node` on a
  Workflow call). The answer stays out, and the agent waits for `feedback`.
  A Foreman accepting that answer does not start the turn either.
- Agents editing a workflow get one set of fields per kind of edit, so they
  no longer send a wire edit with a node's fields and repeat a refused batch.
- A gate written with the node-writer skill no longer skips every later turn
  after one **Skip**: the skill now ends each gate turn on its first verdict.
- A blank reply to a **Chat Loop** (for example one sent through the
  Langflower MCP) no longer leaves the agent and the loop both waiting: the
  loop ignores it and waits for a reply with text.
- A workflow file without a canvas `viewport` no longer breaks its session.
  Before, after Run and Stop every session action failed with "No workflow
  session", and switching to another workflow hung until a restart. Session
  files already saved this way open again.
- A long note in a **Hint** node now scrolls inside the node instead of
  spilling out of it.
- **Writing workflows with an agent is more reliable.** `edit_workflow` now
  accepts `{ "create": "Name" }` when a model sends it as text, which some
  models always do. A node added with `edit_workflow` takes its `ref` as its
  id, so the agent can name it the same way later instead of copying a long
  generated id.
- **A called workflow no longer hangs when its agent gives up or stalls.**
  When an agent inside a Workflow call runs out of retries and pauses for
  Steer or Resume, the tool result tells the parent to call again with a new
  task (a fresh session). It does not ask the parent to Steer. The same
  happens after 3 minutes of silence, or 3 minutes of recovery retries with
  no completed tool, response, or Finish. Output truncation that cannot
  compact history (`Cannot compact history:`) suspends on the first failure
  instead of generating again. `langflower run` still uses `--timeout` and
  does not use this watchdog.
- Two Langflower processes starting a session of the same workflow at the
  same moment no longer write the same `YYYY-MM-DD #N` session file; the
  second one takes the next number.
- Starting a run from the Langflower MCP no longer waits forever when the run
  cannot start. The server now answers with `runner.start.failed` and the
  reason; a workflow that starts at a chat input (such as `starter`) says to
  send its first message with `runner_hitl_event` instead.
- In new projects, the starter agents compile custom nodes with
  `compile_custom_nodes` instead of running `tsc` themselves, and know that a
  new gate can be added during a run once it is wired to the run.
- Nodes deleted on the canvas during a run no longer disappear from view while
  they are still part of the workflow.
- Trying a custom node that fails now shows the real error message instead of
  `[object Object]`.
- An object wired into an agent's prompt, feedback or observation input is no
  longer sent to the model as `[object Object]`; it is left out. Numbers and
  booleans still arrive as text.
- A workflow edit by an agent applies completely or not at all; it no longer
  stops halfway. A paste whose wires do not fit adds nothing.
- Changing a node's input value on the canvas no longer drops wires of other
  nodes whose types no longer matched; the node keeps running and gets the new
  value.
- During a run an agent can add nodes and wires with `edit_workflow`, and the
  run wires them at once. For example it adds a gate beside its loop with the
  user: an existing output → the gate → previews, or a loop handle it calls as
  a tool to run the gate. A new wire gets its source's current value, so a gate
  wired from an existing output checks it at once.

## 0.5.0 (2026-12-03)

### Added

- **Foreman** node: an agent that watches other agents, steers or pauses them,
  and accepts or rejects each final answer. Sample: `pattern-foreman`.
- **Loop handle** node: an agent calls a drawn chain of nodes as a tool and gets
  its result back. Several handles on one agent work as a decision router.
  Sample: `pattern-loop-handle`.
- **Context handover**: an agent can start a fresh context with its own brief.
  Off by default. Sample: `pattern-context-handover`.
- **Skill** tool: an agent can load a skill on demand. Off by default.
- **Steer** on the sample test gate: skip a running test and send an instruction
  to the agent instead.
- The sample test gate shows its test output in the work log while it runs.
- **Mute streaming in the work log**, a setting on every LLM node.
- The work log shows a tool call while the model is still writing its arguments,
  and marks calls that failed.
- `usage` output on every LLM node with the tokens spent per call.
- **Arrange** button that lays out the canvas. Agents can use it as a tool too.
- **Fit to viewport** button.
- Tooltips on node ports.

### Changed

- Agent tool-loop and feedback limits are `0` (unlimited) by default. Saved
  workflows keep their own values.
- The Sub-Agent description is a multiline field with a default text.
- The sample document search skips files ignored by Git.
- `grep` skips the `.langflower` folder unless you search in it.
- New work log activity always appears at the bottom.

### Fixed

- A Pause sent while a tool was running was lost.

## 0.4.0 (2026-10-26)

### Added

- **Attachments**: add images, audio and PDF files to a chat turn, with
  thumbnails and a preview.
- A tool list with permissions in the agent's Inspector, including the tools
  wired to it.
- Context compaction and recovery settings in the Inspector.
- A default chat model in the configuration.
- `agents-dialog` sample workflow.

### Changed

- Chat Input, Chat Loop and Review Gate were reworked.
- Ports that accept several types connect when they share at least one.
- `kb-rag` sample workflow was updated.

### Fixed

- A reply to a waiting human gate recovers the run.

## 0.3.0 (2026-10-16)

### Added

- **Sessions**: every run is saved in a session tab next to the workflow name
  and can be continued after a restart.
- Deleting a node reconnects the wires around it.

## 0.2.2 (2026-10-06)

### Added

- Reasoning effort setting on agent nodes.
- **Expand** on multiline fields, for editing long texts.

### Fixed

- Steering an agent after it ran out of retries.
- A wired input could still be edited in the Inspector.

## 0.2.1 (2026-09-30)

### Fixed

- New projects were created without their `.gitignore`.

## 0.2.0 (2026-09-28)

### Added

- **Chat Loop** node.
- **Hint** node: notes on the canvas.
- `move` and `sleep` tools for agents.
- A question form in the composer for `ask_user`.

### Changed

- Preview accepts a value of any type.
- The starter workflow's skills were updated.
- Large internal cleanup.

### Fixed

- Clear did not empty the work log until a reload.

## 0.1.3 (2026-09-17)

### Added

- First version of the desktop launcher.

## 0.1.2 (2026-09-15)

### Added

- `ask_user` tool: an agent can ask you a question during a run.
- `spec-architect` skill, used for planning by default.

### Changed

- Memory tools keep plans separate from other notes.
- Each tool call has its own entry in the work log.

## 0.1.1 (2026-09-02)

### Added

- **Secret manager**: HTTP MCP servers and custom nodes can use stored keys.
- **Tool invoke** and **Tool inspect** nodes for trying out external MCP servers.

### Changed

- Faster startup. Custom nodes are compiled only when they change.
- Smoother scrolling in a long work log.

### Fixed

- Repeating data was sometimes taken for a stuck model.

## 0.1.0 (2026-08-27)

### Added

- **Embeddings**: a default embedding model in the configuration, embedding
  nodes, and sample workflows for search over your documents.
- Multiline text and paced split nodes.
- An option to hide the node palette.
- Install scripts.

### Changed

- Chat Input shares its text with the composer and can save it in the workflow.
- Clearer node descriptions.
- The work log leaves out technical messages, and the canvas has a new look.

## 0.0.10 (2026-08-18)

### Changed

- Tools, MCP servers and sub-agents connect to an agent in the same way.
- Controls are disabled while a workflow runs.

## 0.0.9 (2026-08-16)

### Added

- **Langflower Tools** node: agents can work with workflows and compile custom
  nodes.
- Custom nodes are reloaded after compilation without a restart.
- Agents recover when a model stops responding or repeats itself.

### Changed

- The Repeat node emits the current index.
- Smaller messages between the server and the editor.

## 0.0.8 (2026-08-08)

### Fixed

- Saving an API key.

## 0.0.7 (2026-08-06)

### Changed

- Better `grep` tool for agents.
- Node status on the canvas was reworked.

## 0.0.1 to 0.0.6 (2026-07-27 to 2026-08-05)

First public versions: the workflow editor, agents with tools, human gates, the
work log, custom nodes, settings and evaluation.

## Desktop launcher

### 0.2.1 (2026-09-30)

- Fixed: the packed macOS launcher did not find its paths.
- Fixed: signing on Apple silicon Macs.

### 0.2.0 (2026-09-27)

- macOS: the launcher is now an app, so Finder no longer opens a terminal.

### 0.1.0 (2026-09-17)

- First version.
