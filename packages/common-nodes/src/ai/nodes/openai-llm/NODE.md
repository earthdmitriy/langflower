---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/nodes/openai-llm/**'
status: current
---

# OpenAI-compatible LLM

|              |                     |
| ------------ | ------------------- |
| **Type**     | `common-openai-llm` |
| **Category** | AI                  |

## Summary

Streams **real** chat completions from an OpenAI-compatible HTTP API (official
`openai` npm package on the server). Same Inspector panel and ports as
`common-fake-llm`, minus `tokenDelayMs`.

**Session model (ADR-016):** init ports build agent context; each init re-emission
starts a **new** session (clears history). `feedback` is **not** an init peer —
turn 0 is primed with `feedback.pipe(startWith(''), concatMap…)` so Soft↔Hard
loops do not deadlock; later non-empty feedback appends to conversation history
(full history sent every turn until compaction shrinks it via `historySync`).
One shared `cycle$` fans out to reasoning / draft / toolLog / response
(`StatefulObservable` is already hot — do not add `shareReplay`).

**OpenAI-compatible** means any provider with a compatible REST API — set
`options.baseURL` in `langflower.jsonc` (LM Studio, local proxies, OpenAI, …).

Credentials resolve **only on the server** via `resolveProviderCredentials`.
The node reads the host-bound factory from declared caps (`ec.chat`, via
`defineLlmNode` / `requires`) and never sees `apiKey` values.

**Internal tool loop (epics 01 / 16):** allowlisted builtins
(`@langflower/tools`, including default `ask_user`), wired registrations,
and MCP tools (`EC.toolHandles` ∪ port `tools`) are passed to the chat API
as `tools`. The node never expands MCP server config.
When the model returns `tool_calls`, the loop invokes `ToolHandle.invoke`
([ADR-019](../../../../../../docs/adr/019-toolhandle-invocation-not-harness-toolid-registry.md)),
appends tool results, and re-completes until final text or `maxIterations`.
Do **not** call `ctx.harness` — that field is not on public EC.
`ask_user` pauses the loop for operator text (question in the work log;
composer Send — not Allow/Deny).
Observability is the `toolLog` feed port — not per-call
canvas edges. MCP is optional and never a substitute for builtins.

Plan / Coder / Explorer are **instance presets** on this one node type — not
separate palette entries.

## Inputs

| Port           | Type                  | Notes                                                                                                        |
| -------------- | --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `userPrompt`   | `string \| user-turn` | required; init — change recreates session. A string is a question with no files                              |
| `systemPrompt` | string                | optional multiline; init                                                                                     |
| `tools`        | tool-handle           | multi combine; packs, MCP nodes, Sub-Agent handles, jsonc MCP                                                |
| `steerControl` | any                   | hidden HITL Steer (ADR-032). Send may include `files`                                                        |
| `foreman`      | `foreman-handle`      | optional Foreman; it observes, pauses and steers this agent, and accepts each final answer (held until then) |
| `feedback`     | `string \| user-turn` | turn input (not init); advances history; `multi: 'merge'`                                                    |

## Outputs

| Port            | Type                                                     | Notes                                                                                                     |
| --------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `reasoning`     | string                                                   | API reasoning tokens (`delta.reasoning` / `reasoning_content`); feed role `reasoning`                     |
| `draftResponse` | string                                                   | streamed API content tokens; feed role `draft`                                                            |
| `toolLog`       | string or `{ text, file }` or `{ callId, status, text }` | tool call lines per `callId` (`generating` → `running` → `done`), notices as plain text; feed role `tool` |
| `recovery`      | any                                                      | stuck / dead-loop / timeout notices; feed role `recovery`; **hidden** (feed only)                         |
| `response`      | string                                                   | final assembled text; feed role `result`                                                                  |

No fake emissions; Deny after continue HITL (e.g. `maxFeedbackTurns`) errors
the cycle — see
[LLM_NODES.md](../../../../../../docs/reference/LLM_NODES.md) § Port events.

Wire a Sub-Agent `subagent-registration` output into this `tools` input — the specialist is a
normal `ToolHandle` (epic 41). Do **not** look for `spawn_subagent` ports.

## Params

| Field                | Type                  | Default  | Notes                                                                                                                                                                                                                                                                                              |
| -------------------- | --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rolePreset`         | select                | `custom` | `custom` \| `plan` \| `coder` \| `explorer` — fills tools + permission posture                                                                                                                                                                                                                     |
| `providerId`         | select                | —        | from `langflower.jsonc` providers                                                                                                                                                                                                                                                                  |
| `model`              | select                | —        | per selected provider                                                                                                                                                                                                                                                                              |
| `reasoningEffort`    | select                | empty    | Chat Completions `reasoning_effort`. Empty omits the field (provider default). `none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`. Some newer models accept only `none` when tools are enabled; an unsupported value is a provider error. Compaction summaries do not send it. |
| `skillId`            | select                | —        | from skills catalog                                                                                                                                                                                                                                                                                |
| `includeAgentsMd`    | boolean               | `false`  | when true, append project-root `AGENTS.md` into effective system prompt                                                                                                                                                                                                                            |
| `includeReadme`      | boolean               | `false`  | when true, append project-root `README.md`                                                                                                                                                                                                                                                         |
| `includeEnvironment` | boolean               | `true`   | when true, add OS, working directory and date                                                                                                                                                                                                                                                      |
| `includeHarness`     | boolean               | `true`   | when true, tell the agent it runs inside a Langflower graph (multi-agent, HITL, review gates)                                                                                                                                                                                                      |
| `includeSkillList`   | boolean               | `false`  | when true, list every available skill (id, name, description, file path)                                                                                                                                                                                                                           |
| `muteStreaming`      | boolean               | `false`  | when true, reasoning, drafts and tool calls stay out of the work log; answers and errors still show                                                                                                                                                                                                |
| `toolPermissions`    | tool-permission-table | —        | deny/ask/allow per tool; unset → role preset; clamped to project floor                                                                                                                                                                                                                             |
| `maxIterations`      | number                | `0`      | caps internal tool-loop rounds **per feedback turn** (`0` = unlimited; no hard product ceiling)                                                                                                                                                                                                    |
| `maxFeedbackTurns`   | number                | `0`      | max feedback turns after turn 0; `0` = unlimited; further feedback → continue HITL ask (Deny → `toolLog` + `response` error)                                                                                                                                                                       |
| `contextSize`        | number                | `200000` | approx input token budget (`chars/4` of messages+tools); `0` disables proactive compaction                                                                                                                                                                                                         |
| `compactOnError`     | boolean               | `true`   | on context-length create error: force-compact once and retry before failing                                                                                                                                                                                                                        |

Selecting a role preset materializes `toolPermissions` (Inspector). Runtime
permission posture overlays project `permission` per role. Merge rules:
[docs/reference/LLM_NODES.md](../../../../../../docs/reference/LLM_NODES.md).

The table also lists `handover` and `skill`, **off by default** (a missing
entry is off). `handover` drops the history and continues from the system
prompt, the first user message and a brief the agent writes; `skill` loads a
skill on demand. See
[LLM_NODES § Control tools](../../../../../../docs/reference/LLM_NODES.md#control-tools-handover-and-skill).

**Context compaction:** when the request estimate exceeds ~80% of `contextSize`,
the node summarizes contiguous unprotected history via a no-tools completion,
emits `historySync`, then continues. `compactOnError` covers servers whose
window is smaller than `contextSize`. Sub-Agent owns the same compaction
params in-node (no separate body LLM).

Run cancel (`runner.interrupt`) aborts in-flight HTTP streams best-effort via
`AbortSignal`.

See [docs/reference/LLM_NODES.md](../../../../../../docs/reference/LLM_NODES.md) and
[docs/adr/README.md](../../../../../../docs/adr/README.md) ADR-016 /
epic 04 (`docs/_archive/DONE/EPICS/04-role-tool-profiles.md`).
