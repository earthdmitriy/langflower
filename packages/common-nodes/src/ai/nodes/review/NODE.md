---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/nodes/review/**'
status: current
---

# Review

|              |                 |
| ------------ | --------------- |
| **Type**     | `common-review` |
| **Category** | AI              |

## Summary

Dedicated **Review** node (not an LLM role preset). Its job is **graph path
choice** via **node-private** control tools:

1. Internal tools `accept` / `feedback` (strong LLM descriptions) — defined under
   `ai/features/path-choice/`; imported only by Review / Critique — never merged into
   shared inventory or other LLM nodes.
2. Tool call payloads route to output ports: `accept` → `response` (passthrough
   of input `result`), `feedback` → `feedback` (revision notes).
3. Free-form / missing control tool → node appends a reminder user message and
   retries; fails closed after 5 such replies in a row or `maxIterations`.

**Requires a model with native tool / function calling.** Path choice reads
OpenAI-style `tool_calls` only; prose or markdown `tool_code` fences do not
route to `response` / `feedback`.

Built with `defineLlmNode`: shared inventory ports (`tools`, `steerControl`,
`toolLog`, `recovery`) match Fake/OpenAI LLM — Review is a **full agent plus**
the accept/feedback fork, not a yes/no stub. Sub-Agent specialists wire into
`tools` like any other handle.

## Inputs

| Port           | Type             | Notes                                                                          |
| -------------- | ---------------- | ------------------------------------------------------------------------------ |
| `task`         | string           | required — acceptance criteria                                                 |
| `result`       | string           | required — artifact under review                                               |
| `systemPrompt` | string           | optional author criteria                                                       |
| `tools`        | tool-handle      | multi — packs / MCP / Sub-Agent handles / jsonc MCP                            |
| `steerControl` | any              | hidden HITL Steer (ADR-032)                                                    |
| `foreman`      | `foreman-handle` | optional Foreman; observes, pauses and steers this node; verdicts are not held |

## Outputs

| Port            | Type                                 | Notes                                                                                                        |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `reasoning`     | string                               | API reasoning tokens when provider emits them; feed role `reasoning`                                         |
| `draftResponse` | string                               | streamed content tokens before a tool call; feed role `draft`                                                |
| `toolLog`       | string or `{ callId, status, text }` | tool call lines per `callId` (`accept` / `feedback` logged as call + result), reminders as text; feed `tool` |
| `recovery`      | any                                  | recovery notices; **hidden** (feed only)                                                                     |
| `response`      | string                               | on **accept** — passthrough of `result`                                                                      |
| `feedback`      | string                               | on **feedback** — revision notes                                                                             |

## Params

| Field             | Type    | Default  | Notes                                               |
| ----------------- | ------- | -------- | --------------------------------------------------- |
| `providerId`      | select  | —        | from `langflower.jsonc` providers                   |
| `model`           | select  | —        | per selected provider                               |
| `reasoningEffort` | select  | empty    | Chat Completions `reasoning_effort`; empty omits it |
| `skillId`         | select  | —        | optional skill markdown                             |
| `maxIterations`   | number  | `0`      | caps completions per verdict (`0` = unlimited)      |
| `contextSize`     | number  | `200000` | approx input token budget; shared OpenAI compaction |
| `compactOnError`  | boolean | `true`   | retry once after context-length create error        |

## Forced tools (Review-private)

| Tool       | Port       | Arguments                        |
| ---------- | ---------- | -------------------------------- |
| `accept`   | `response` | optional `notes`                 |
| `feedback` | `feedback` | required `notes` (revision text) |

These chat tools must not appear on openai-llm / Fake inventories or harness
allowlists. They exist only on Review completion `tools` lists.
