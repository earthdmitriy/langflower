---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/nodes/critique/**'
status: current
---

# Critique

|              |                   |
| ------------ | ----------------- |
| **Type**     | `common-critique` |
| **Category** | AI                |

## Summary

Dedicated **Critique** node (adversarial red-team). Same path-choice kernel as
Review (`accept` / `feedback` via `ai/features/path-choice/`), different LLM framing:

1. First input is the **original assignment / topic** — not acceptance criteria
   to fulfill.
2. Second input is the **packet to attack** (e.g. proposer draft).
3. `accept` → `response` (passthrough of `packet`) means «agreed enough to stop».
4. `feedback` → revision findings for the upstream author.
5. Free-form / missing control tool → reminder, retry; fails closed after 5
   such replies in a row or `maxIterations`.

**Requires a model with native tool / function calling.**

Built with `defineLlmNode` from `@langflower/node-sdk`.

## Inputs

| Port           | Type             | Notes                                                                          |
| -------------- | ---------------- | ------------------------------------------------------------------------------ |
| `assignment`   | string           | required — original assignment / topic                                         |
| `packet`       | string           | required — artifact under attack                                               |
| `systemPrompt` | string           | optional author attack rubric                                                  |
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
| `response`      | string                               | on **accept** — passthrough of `packet`                                                                      |
| `feedback`      | string                               | on **feedback** — attack / revision notes                                                                    |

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
