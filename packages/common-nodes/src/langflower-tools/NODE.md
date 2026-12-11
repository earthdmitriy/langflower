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
wired in (starter Helper already does).

Local `emitRegistrationTools` peeks this node’s seeded ExecutionContext
for bus RPC. Other packs keep `defineToolRegistrations` (agent `toolCtx`);
do not put that peek in the author SDK factory.

Tools: `compile_custom_nodes`, `arrange_canvas`, `list_workflows`,
`read_workflow`, `describe_node_types`, `edit_workflow`, `read_node`,
`edit_node`, `view_harness_settings` and `activate_workflow`. The wire is the
user's consent: an agent without this node cannot change any workflow. There is
no other permission.

**Highest privilege** ([ADR-048](../../../../docs/adr/048-langflower-tools-is-the-highest-privilege.md)).
An agent wired to this node can do what the user can do in the project: change
workflows and any agent's permissions (its own included), write and run custom
node code, start MCP servers and run shell commands. Wire it only to an agent
you trust as much as yourself. On that agent, `toolPermissions` such as
`bash: ask` show its commands to the user; they are not a security boundary.

The workflow tools are direct server calls (`workflow.list`, `workflow.read`,
`nodeTypes.describe`, `workflow.edit`, `node.read`, `node.edit`,
`workflow.activate` on the Langflower Tools RPC); they answer
with text for the agent, prefixed `{ ok: false }` on failure.

- `list_workflows` — name, id, and which workflow is open or running. Also
  broadcasts `workflow.list.snapshot`, so every tab's catalog shows files the
  agent wrote (raw file tools included) without reconnecting.
- `read_workflow({ workflow? })` — the topology: nodes as id, type and label
  (the caller marked "(you)") and wires as `node.port → node.port`.
- `describe_node_types({ types?, parts? })` — one line per type; with `types`,
  the full description, input ports (wire type, inline value kind, default,
  options), output ports and settings (default, options the project resolves);
  `parts` picks some of `description` / `inputs` / `outputs` / `settings`.
- `edit_workflow({ workflow?, edits })` — `workflow` is `"current"` (default), an
  id or name, or `{ "create": "Name" }` (also accepted as that JSON in a
  string: some tool-call clients send objects that way). `edits` are topology
  only: `addNode` (`ref`, `type`, `label?`, `position?`) / `removeNode` /
  `addWire` / `removeWire`. The `ref` becomes the new node's id (letters,
  digits, `-`, `_`; not an id already used), so later calls name the node the
  same way; nodes are named by id or label, wire ends as `"node.port"`. Every
  edit is checked on a scratch copy first; if one fails, nothing changes and
  each failure has its reason. A workflow that is not open is written to its
  file (arranged when nodes came or went). The open workflow changes through
  the canvas edit paths, so every tab sees it, then arranges and zooms to fit
  (`editor.fit`); the user saves it. During a run these pass: new nodes and
  wires, wired by the runner at once when they connect to the run (a gate
  beside the agent's loop: an existing output → gate → previews, or a loop handle the
  agent calls to run the gate); wiring or unwiring agent `tools` (callable from
  the agent's next step); and removing nodes added during the run. The nodes
  the run started with stay until it stops.
- `read_node({ workflow?, node })` — one node as the inspector shows it: each
  `uiSchema` setting (value or default, options, configured models), the tool
  permission table (a decision per wired tool) and each input that takes a
  value (value or default, options, or the wire that feeds it).
- `edit_node({ workflow?, node, label?, settings?, inputs? })` — the inspector
  edit path (`applyEditorUpdateNode`) for the open workflow, the file for
  others. Only the fields passed change: `rolePreset` applies the preset's
  params first, `toolPermissions` merges `{ toolId: decision }` into the table.
  Values are checked against options; wired inputs take no value. During a run
  labels, input values and settings change now; the node is not rebuilt. An
  input is connected to the new value; changed settings reach the node as a
  new run context, which it uses from its next step (an agent on its next
  turn, keeping its conversation). Setting `rolePreset` or `toolPermissions`
  is a permission-table edit. When bash is not allow for every command, that
  call is refused: the refusal names those settings, and nothing else in the
  call is applied. Other settings and inputs go in a separate `edit_node`
  that omits them.

`try_node({ nodeType, inputs?, settings?, timeoutSeconds? })` (`node.try`) runs
one compiled **custom** node once, off the canvas and beside any run. The server
builds its real run context (`buildExecutionContext`, project permissions; no one
answers permission asks), feeds the given inputs (others get their inline default),
and reports every output value and error until the outputs go quiet or the time
runs out (default 60 s, at most 600). Values of streaming ports such as `progress`
are reported but do not end the try.

**Shell commands.** `common-cli` and `common-cli-gate` run their `command` with
no harness ask, so an agent could run shell commands past its `bash`
permission. `try_node` (`inputs.command`) and `edit_node` (`inputs.command`)
therefore resolve the calling agent's effective `bash` permission (project
floor merged with the agent's `toolPermissions`, matched on the command text):
`deny` refuses with the usual denial text, `ask` emits `runner.permission.ask`
and waits, `allow` goes on. A node type list lives in
`@langflower/common-nodes/cli/shell-command-nodes`. `edit_workflow` refuses a new wire into `command` of those types unless every
`bash` rule of the agent is `allow` (the wired text cannot be checked or asked
about); the refusal points to `edit_node`. Hand-built workflows and runs are
unchanged.

`arrange_canvas` (no args) emits `editor.arrange.requested` — same as the
canvas **Arrange** button. The server lays out every node (no overlaps, loops
kept together, return nodes in a lane below the main flow, fewer crossings),
changes positions only, and marks the workflow unsaved. It works during a run
too.

`view_harness_settings` (no args) returns a read-only rendering of the
effective harness settings (`harness.settings.view` → `view-harness-settings.ts`):
default model / embedding, providers (id, name, baseURL with userinfo stripped,
`hasApiKey` flag, models), MCP servers (id, kind, command/urlHost, header
keys only), permission floor, harness sandbox and skills catalog. The
sanitizer never emits apiKey values, `{env:…}` / `{lf_secrets:…}` refs,
header values or URL credentials — it is built by allowlist, not by regex.
Use it to pick a provider/model id or check MCP availability.

`compile_custom_nodes`: same intent as Custom → **Update**
(`customPalette.update.requested` → `customPalette.snapshot`). After writing
`.ts`, call with no args (fingerprint miss). Pass `{ force: true }` to rebuild
when hashes match. Failures also write pack `COMPILATION_ERRORS.md`.

`activate_workflow({ workflow })` (`workflow.activate`) opens a workflow in
the editor with a **fresh session from its saved file**. The tool result
returns first; the switch then runs server-side
(`planWorkflowActivation` → `runWorkflowActivationSwitch`): stop the run
(interrupt, same body as the Stop button) → leave the bound session (flush
autosave) → load the target → create a fresh session → broadcast every slice
to all tabs (feed reset, current snapshot, session list/current, catalog).
Consent is prompt-level: the description tells the agent to explain +
`ask_user` BEFORE calling and to prefill the new workflow's Chat Input
`inputs.message` with `edit_node` first — the call is its last act. Refusals
(the agent can still react): `{ create }` objects (create with `edit_workflow`
first), nothing open for `"current"`, unbound-dirty outgoing edits (names the
workflow; never auto-saves or discards), and repair-needed targets — every
dropped node/edge id is listed so the agent fixes them with `edit_workflow`
and retries before the user ever opens the file. The already-open workflow
is allowed: the run stops and a fresh session opens from the saved file; the
old conversation stays in its session tab.
