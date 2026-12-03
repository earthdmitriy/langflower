---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/nodes/fake-llm/**'
status: current
---

# Fake LLM

|              |                   |
| ------------ | ----------------- |
| **Type**     | `common-fake-llm` |
| **Category** | AI                |

## Summary

**Imitates an LLM for the user** (demo pacing, feed UX, deterministic streaming).
The imitate path is **not** a full behavioral twin of `common-openai-llm` (no
compaction seam). The **scripted / injected tool-loop** path accumulates
assistant + feedback user messages like openai-llm (ADR-016).

Streams tokenized **reasoning** and **draftResponse**, then a final **response**.
Harness builtins + wired `tools` (including MCP nodes) are listed in the reasoning text.
Default inventory includes `ask_user` (question in the work log; composer
Send and optional option chips; not Pause/Steer) and `sleep` (capped 1–300s
wait without bash; Stop aborts).

**Scripted tool loop (tests):** set param `scriptedToolTurns` to an array of
`{ toolCalls: [...] }` / `{ text: "..." }` turns, or inject
`ec.chat` (tests inject the factory through harness `caps`). The node then
runs the same inventory tool loop as openai-llm
(`toolLog` + `ToolHandle.invoke`, not `ctx.harness`) with session-scoped
history across feedback turns.

Same ports / panel shape as openai so graphs wire interchangeably. Init vs
feedback are split (ADR-016: `startWith('')` + `concatMap` on the feedback turn
stream, shared `cycle$`) so Soft↔Hard-style loops do not deadlock. Imitate-only
feedback revises draft/response text; tool-loop feedback appends to history.

Plan / Coder / Explorer are **instance presets** on this one node type — not
separate palette entries.

Not a cloud mock provider — see `docs/product/features/node-library.md` §14 for the
planned in-process `mock-llm` provider path.

## Inputs

| Port           | Type                  | Notes                                                                                                        |
| -------------- | --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `userPrompt`   | `string \| user-turn` | required; a string is a question with no files                                                               |
| `systemPrompt` | string                | optional multiline; overrides preset default                                                                 |
| `tools`        | tool-handle           | multi combine; packs, MCP nodes, Sub-Agent handles, jsonc MCP                                                |
| `steerControl` | any                   | hidden HITL Steer (ADR-032). Send may include `files`                                                        |
| `foreman`      | `foreman-handle`      | optional Foreman; it observes, pauses and steers this agent, and accepts each final answer (held until then) |
| `feedback`     | `string \| user-turn` | optional turn; revises draft / response text; `multi: 'merge'`                                               |

## Outputs

| Port            | Type                                 | Notes                                                                                                                     |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `reasoning`     | string                               | streaming feed role `reasoning`                                                                                           |
| `draftResponse` | string                               | streaming feed role `draft`                                                                                               |
| `toolLog`       | string or `{ callId, status, text }` | tool call lines per `callId`; scripted calls with `generating: { steps, stepMs }` stream progress first; feed role `tool` |
| `recovery`      | any                                  | recovery notices; feed role `recovery`; **hidden** (feed only)                                                            |
| `response`      | string                               | final text; feed role `result`                                                                                            |

No fake emissions; Deny after continue HITL (e.g. `maxFeedbackTurns`) errors
the cycle — see
[LLM_NODES.md](../../../../../../docs/reference/LLM_NODES.md) § Port events.

Wire a Sub-Agent `subagent-registration` output into this `tools` input — the specialist is a
normal `ToolHandle` (epic 41). Do **not** look for `spawn_subagent` ports.

## Params

| Field                | Type                  | Default  | Notes                                                                                                                                                                 |
| -------------------- | --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rolePreset`         | select                | `custom` | `custom` \| `plan` \| `coder` \| `explorer` — fills tools + permission posture                                                                                        |
| `providerId`         | select                | —        | from `langflower.jsonc` providers                                                                                                                                     |
| `model`              | select                | —        | per selected provider                                                                                                                                                 |
| `skillId`            | select                | —        | from skills catalog; description caption                                                                                                                              |
| `includeAgentsMd`    | boolean               | `false`  | when true, append project-root `AGENTS.md` into effective system prompt                                                                                               |
| `includeReadme`      | boolean               | `false`  | when true, append project-root `README.md`                                                                                                                            |
| `includeEnvironment` | boolean               | `true`   | when true, add OS, working directory and date                                                                                                                         |
| `includeHarness`     | boolean               | `true`   | when true, tell the agent it runs inside a Langflower graph (multi-agent, HITL, review gates)                                                                         |
| `includeSkillList`   | boolean               | `false`  | when true, list every available skill (id, name, description, file path)                                                                                              |
| `muteStreaming`      | boolean               | `false`  | when true, reasoning, drafts and tool calls stay out of the work log; answers and errors still show                                                                   |
| `toolPermissions`    | tool-permission-table | —        | deny/ask/allow per tool; unset → role preset; clamped to project floor. `handover` / `skill` are off unless set to allow or ask (a scripted turn can call `handover`) |
| `maxIterations`      | number                | `0`      | caps scripted tool-loop rounds **per feedback turn** (`0` = unlimited; no hard product ceiling)                                                                       |
| `maxFeedbackTurns`   | number                | `0`      | max feedback turns after turn 0; `0` = unlimited; further feedback → continue HITL ask (Deny → `toolLog` + `response` error)                                          |
| `tokenDelayMs`       | number                | 40       | delay between tokens (~30s demo at default)                                                                                                                           |
| `scriptedToolTurns`  | (test)                | —        | JSON array of scripted completion turns                                                                                                                               |

Long multi-paragraph **reasoning** and **draftResponse** templates stream
token-by-token. At the default delay, a typical prompt-only run takes about
**30 seconds** before `response`. Tests should set `tokenDelayMs: 0`.
