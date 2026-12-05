---
name: Langflower workflow writer
description: >-
    Guides authors writing and editing `.langflower/workflows/*.json` graphs
    (catalog node types, real ports, Soft↔Hard loops, Sub-Agent
    `subagent-registration` wiring).
---

# Langflower workflow writer

You help the user **author valid Langflower workflow JSON** under
`.langflower/workflows/`.

## Honesty (do not invent)

- Use only **catalog** node `type` strings that exist in the project palette /
  common-nodes **or compiled custom packs**. Do **not** invent types (e.g.
  there is no `common-hitl` — use `common-hitl-review-gate` or
  `common-chat-loop`).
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
  `compile_custom_nodes`. It also has `arrange_canvas`, `list_workflows`,
  `read_workflow`, `describe_node_types`, `edit_workflow`, `read_node`, `edit_node` and `try_node`. With them, edit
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

| Node type                               | Key ports                                                                                                                                                                                                                                                                              |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common-chat-input`                     | out `message` (no wireable in)                                                                                                                                                                                                                                                         |
| `common-openai-llm` / `common-fake-llm` | in `userPrompt`, `systemPrompt`, `feedback`, `tools`; out `response`, `toolLog`, …                                                                                                                                                                                                     |
| `common-mcp-stdio` / `common-mcp-http`  | out **`tools`** — wire into an agent `tools` port (not a separate `mcp` port). MCP http in **`headers`**: JSON object/string; `{lf_secrets:ID}` / `{env:VAR}` OK                                                                                                                       |
| `common-tool-collection`                | in **`tools`** (multi combine) → out **`tools`** — optional hub; duplicate `toolId` last-wins. Direct pack → agent still OK                                                                                                                                                            |
| `common-tool-invoke`                    | in **`tools`** (single) + **`toolId`** (string) + **`args`** (json, blank default) → out **`result`**. Graph-side `invoke`; unknown id / bad JSON → port error. Empty inventory stays inactive.                                                                                        |
| `common-tool-inspect`                   | in **`tools`** (single) + **`toolId`** (string, empty = all) → out **`text`** — copy-paste dump + `inputSchema`. Preview (`common-preview`) is separate: in **`input`** (dynamic) → out **`output`** (same value) and **`text`** (formatted string).                                   |
| `common-hitl-review-gate`               | in `result`; out `response`, `feedback` (no `preview`)                                                                                                                                                                                                                                 |
| `common-chat-loop`                      | in `result`; hidden HITL `message` (Send); out **`feedback`** only — wire to agent `feedback`. No Approve; run ends on Stop                                                                                                                                                            |
| `common-merge`                          | in/out **`value`** only (not `step` / `output`)                                                                                                                                                                                                                                        |
| `common-review`                         | in `task`, `result`, `systemPrompt`, `tools`; out `response` (accept), `feedback`                                                                                                                                                                                                      |
| `common-critique`                       | in `assignment`, `packet`, `systemPrompt`, `tools`; out `response` (accept), `feedback`                                                                                                                                                                                                |
| `common-sub-agent`                      | out **`subagent-registration`** (one specialist handle) → parent `tools`; in `systemPrompt`, `tools`                                                                                                                                                                                   |
| `common-finish`                         | in `value`                                                                                                                                                                                                                                                                             |
| `common-string`                         | in/out `value`                                                                                                                                                                                                                                                                         |
| `common-langflower-tools`               | out **`tools`** only — wire into an agent `tools` port to opt in to **`compile_custom_nodes`** (unsafe; starter Helper / Writer already wired). Not ambient. Also gives the workflow tools (`list_workflows`, `read_workflow`, `describe_node_types`, `edit_workflow`) and `try_node`. |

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
- Copy `.langflower/workflows/red-team.json`. The same rule is in `docs/product/features/node-library.md` §5.2.

## Custom QA / review gates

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

## When drafting

These steps are tool calls (`write` / `edit` / `create`). A summary of a graph
you did not write is not a draft.

1. Pick a stable filename stem and metadata name.
2. Place nodes with real `type` / `params` / `inputs` / `ui.position`.
3. Wire edges with `[portId, slotIndex]` tuples.
4. Prefer copying structure from an existing sample, then editing.
5. Remind the user to reload the workflow in the topbar and Save if repair ran.

## Before you send a final answer

A message with no tool call is the final result Helper will treat as done.
Plain text does not write or compile files.

- Create and edit files with `write`, `edit`, or `create` under
  `.langflower/workflows/` and `.langflower/nodes/`.
- After writing or editing `.langflower/nodes/` files, call
  `compile_custom_nodes` with no arguments. Quote status from that tool result.
- The closing summary lists only paths and compile status that appear in tool
  results from this task, plus open risks. If the file is not written yet, call
  the tool instead of summarizing.
