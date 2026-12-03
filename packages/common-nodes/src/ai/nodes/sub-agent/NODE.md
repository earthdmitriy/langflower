---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/nodes/sub-agent/**'
status: current
---

# Sub-Agent

|              |                    |
| ------------ | ------------------ |
| **Type**     | `common-sub-agent` |
| **Category** | AI                 |

## Summary

Ordinary OpenAI-compatible agent that announces **one** `ToolHandle` on
`subagent-registration` ([ADR-021](../../../../../../docs/adr/021-sub-agent-registration-port-routed-spawn-nodeid-filter.md),
epic 41). Parent agents wire that output into their `tools` inventory
and invoke it like any other tool. `invoke` runs this node's in-node chat
(same tool loop / compaction as `common-openai-llm`) and returns a **string**.
Blank specialist completion (empty `response` and no draft/reasoning) becomes
`Error: Sub-Agent returned no content` — never a silent empty string.

Inspector **Skills** (`skillIds`) become the handle `inputSchema.skillId`
enum (omitted when the selector is empty) and are listed in `description`.
Unknown `skillId` → error string, not a hang.

Bake-off / model compare = **N Sub-Agent nodes** on the canvas, each with its
own `providerId` / `model` / `contextSize` — no separate body LLM.

**Subagent description** (`description`, multiline) says what this specialist
is good for. It opens the handle's description, so the parent agent picks a
specialist by it: "Has a vision model. Use it to view images by path."
A new node starts with a general-purpose text to edit.

## Inspector

| Param                               | UI                                                                            | Notes                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `name` / `description` / `skillIds` | text / multiline / multiselect                                                | Handle `name` is `{name}(subagent)`; `toolId` is the slug (`Explorer_subagent`)    |
| LLM panel                           | provider / model / role / skill / Include root AGENTS.md / tools / iterations | Same as OpenAI LLM                                                                 |
| `reasoningEffort`                   | select                                                                        | Same as OpenAI LLM. Empty omits `reasoning_effort`.                                |
| Compaction                          | `contextSize` / `compactOnError`                                              | Same as OpenAI LLM (`compactOnError` defaults to `true`)                           |
| Recovery                            | including `subagentTimeoutMs`                                                 | `0` = unlimited (default). Optional wall-clock; stuck specialists use LLM recovery |

CI Fake path may set param `scriptedToolTurns` (not Inspector) — same scripted
factory as Fake LLM.

`handover` and `skill` (off by default) work here too. The transcript is shared
by all invokes, so a handover keeps the first user message of that transcript
(the first task the parent sent) and the brief. See
[LLM_NODES § Control tools](../../../../../../docs/reference/LLM_NODES.md#control-tools-handover-and-skill).

## Ports

| Port                                       | Dir       | Type                            | Notes                                                                                      |
| ------------------------------------------ | --------- | ------------------------------- | ------------------------------------------------------------------------------------------ |
| `subagent-registration`                    | out       | `tool-handle`                   | One specialist `ToolHandle[]` → parent `tools` (combine)                                   |
| `systemPrompt`                             | in        | string                          | Optional override / role seed                                                              |
| `reasoning` / `draftResponse` / `response` | out       | string                          | Feed streams (same as OpenAI LLM)                                                          |
| `tools` / `steerControl`                   | inventory | —                               | Nested specialists / packs / MCP into this node (`tools` in)                               |
| `foreman`                                  | in        | `foreman-handle`                | Optional Foreman; observes, pauses and steers each call; holds each answer for its verdict |
| `toolLog` / `recovery`                     | out       | tool-call entries or text / any | Real tool facts per `callId` / recovery notices (`recovery` is hidden)                     |
| `usage`                                    | out       | any                             | One token-usage record per model call; kept out of the feed                                |

The node persists `{ usage }` in the session file (no transcript).

In is inventory for _this_ loop; out `subagent-registration` is the handle
the parent calls.

## Graph shape

```text
Sub-Agent.subagent-registration ──combine──► Parent.tools
packs / MCP ──tools──► Sub-Agent.tools   # nested inventory
```

Handle: `{ toolId, name, description, inputSchema: { task, skillId? }, invoke }`.
`name` is `{Inspector name}(subagent)` (e.g. `Writer(subagent)`); `toolId` is
the slug (`Writer_subagent`) so OpenAI-compatible function names stay valid.
Description is the author's text, then that this is a canvas Sub-Agent, not a
regular tool.
The first feed frame from this node closes the caller visit.
`invoke({ task, skillId? })` → non-empty string (success or
`Error: …`).

## Control

The Sub-Agent has its own `steerControl` input and its own composer tab. The
user can pause or steer it independently of the parent, and pausing the parent
does not pause the Sub-Agent. Only Stop is run-wide. See
[LLM_NODES § Control scope](../../../../../../docs/reference/LLM_NODES.md#control-scope-stop-pause-steer-asks).

Layers (swarm serial default, nested recursive `tools`, Loop Monte Carlo):
[ADR-022](../../../../../../docs/adr/022-sub-agent-layers-swarm-nested-monte-carlo.md).
