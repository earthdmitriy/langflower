---
kind: adr
owner: docs
covers: []
status: current
id: ADR-046
supersedes: []
superseded-by: []
package: docs
---

# ADR: Context handover is a loop-level control tool

| Field      | Value                                                                        |
| ---------- | ---------------------------------------------------------------------------- |
| **Status** | accepted                                                                     |
| **Date**   | 2026-10-30                                                                   |
| **Scope**  | `packages/common-nodes` (LLM loop), `packages/node-sdk` (capability), server |

## Context

A long agent run collects noise. Compaction summarizes it automatically, but
the agent cannot choose to leave a finished phase behind, and it cannot change
the skill it works with. The author asked for a tool the agent calls itself:
drop the history, keep what matters, continue.

Builtin tools return a string and cannot touch the session messages. Control
tools that change the flow (Review accept/feedback) live in the loop policy.

## Decision

Add two tools run by the LLM loop, `handover` and `skill` (epic 53).

- **`handover({ task, skill? })` is applied by the loop.** The loop owns
  `committedMessages`. A new reducer action, `handover.applied`, replaces them
  with `[system, first user message, brief]`, bumps `iteration`, counts the
  handover, and the loop emits `historySync` so the session history and the
  saved node state follow.
- **Terminal.** The decision is taken at `provider.done`, before any tool of the
  round starts. When the tool is in the live inventory, the round's calls are
  narrowed to the handover. The other calls are dropped, so there is nothing to
  cancel and no unmatched `tool_calls` in the history.
- **First user message survives.** It is the original request; the new context
  cannot drift from it. Later `feedback` turns are dropped and the brief carries
  them forward.
- **Skill replaces.** A passed skill replaces the selected one; omitted means no
  skill. The skill reader is a new optional `promptContext` field,
  `readSkill(skillId)`, memoized per run by the server.
- **Off by default, per node.** A node offers the tools only when its
  `toolPermissions` entry is `allow` or `ask`; a missing entry is off. They are
  not harness builtins: a node can only tighten the project floor, so a floor
  of deny could never be switched on. The Inspector lists them for nodes whose
  loop applies them (OpenAI LLM, Fake LLM, Sub-Agent). Review, Critique and
  path-choice nodes have a fixed completion contract and do not get them.
- **Bounded.** `maxHandovers` per turn, default 3. The iteration counter is not
  reset, so `maxIterations` still ends a turn. Failures (empty brief, unknown
  skill, limit, denied ask) are ordinary error tool results; the history stays.
- **Quiet while paused.** Pause aborts the stream before `provider.done`, so a
  handover that finishes streaming after Pause never lands.
- **Visible.** The call and the brief go out as `toolLog`, then a
  `Context handed over` line. The UI keeps the old messages.

## Consequences

- This is **context** handover (same node, fresh context). Transfer of control
  to another agent is a loop handle whose chain is not wired back to
  `taskResult`; for a fixed set of targets, wire one handle per target (a
  decision router),
  [ADR-045](./045-loop-handle-is-a-call-return-boundary-on-the-canvas.md).
- A vague brief loses work. The tool description teaches what a brief must hold;
  the system prompt of the node can tighten it.
- Checkpoint resume is unchanged: the node state is `{ history, runId }` and now
  holds the short history.
- `LlmLoopState` gains `handovers`; `LlmLoopAction` gains `handover.applied`.
- Node docs: [LLM_NODES § Control tools](../reference/LLM_NODES.md#control-tools-handover-and-skill).
  Plan and acceptance: epic 53 (`docs/_archive/DONE/EPICS/53-context-handover.md`).
