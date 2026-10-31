---
kind: work
owner: docs
covers: []
status: current
---

# 53 — Context handover and dynamic skills

**Status:** landed (epic 53); P0–P2 landed, see [P0 results](#p0-results)
and [ADR-046](../../../adr/046-context-handover-is-a-loop-level-control-tool.md).
Archived at the maintainer's request; the by-hand canvas check was not run and no
real-model run was done. Depends on: none. Part of the
[Multi-agent patterns](../../../_work/TODO/EPICS/multiagent-patterns.md) feature. This is **context**
handover: the same node starts a fresh context. Transfer of control to
**another** agent is a loop handle without a `taskResult` wire
([52](52-loop-handle.md), one-shot transfer); to pick among several targets,
wire one handle per target (decision router).

## Problem statement

A long agent run collects noise: dead ends, large tool results, finished
sub-goals. When the focus shifts (research done, now implement) the agent keeps
paying for, and being distracted by, the old context. Today the only relief is
automatic compaction, which the agent does not control and which cannot change
the skill the agent works with.

What ships, with evidence:

- The loop policy can already replace the history. `LlmLoopPolicy.decideCompletion`
  may return `{ kind: 'continue', messages, chunks }`, and `decisionPackets`
  then sets `committedMessages` and `roundCheckpoint` to those messages and bumps
  `iteration` (`run-llm-loop.ts`). Nothing uses it for a reset yet.
- `decideCompletion` runs at `provider.done`, before any tool of that round
  starts. A decision made there means the round's tool calls never run.
- Builtin tools cannot do this. They return a string
  (`BuiltinTool.invoke(ctx, args): Promise<string>`, `tools/src/builtins`) and
  have no access to the session messages. Control tools that change the flow
  (Review accept/feedback) are handled in the loop policy instead.
- The system prompt is built from parts by `buildEffectiveSystemPrompt`
  (preset or panel text, AGENTS.md, README, environment, harness text, skill
  catalog, selected skill). It receives a `skillMarkdown` string and the catalog
  of ids, names and paths. There is no runtime lookup from skill id to markdown
  inside the loop.
- The inspector lists tools from the builtin id lists, and allow/deny comes from
  `toolPermissions` keyed by tool id. The id list is duplicated in
  `@langflower/tools` (`BUILTIN_TOOL_IDS`), `@langflower/shared`
  (`resolve-wired-tool-options.ts`) and `common-nodes` (`HARNESS_BUILTIN_TOOL_IDS`
  in `llm-role-preset.ts`).
- The saved node state is `{ history, runId }`. After a reset it simply holds the
  new, short history (ADR-044).
- Loop chunks of kind `toolLog` already reach the feed, so a handover can be
  shown without a new frame type.

## Goal

1. A `handover` tool on LLM nodes. The agent calls it when the context is noisy
   or the focus shifts, passing a brief (`task`) and optionally a `skill`. The
   node drops its history and starts a new one: system prompt, the original
   task, the selected skill, and the brief.
2. A `skill` tool that loads a skill into the current context on demand. It
   reuses the id-to-markdown lookup built for `handover`.
3. Both are **off by default**, visible in the inspector, and switched by the
   user with the normal allow/deny.
4. A skeleton workflow, `Pattern - Context handover`, with both tools **on**.

## Mechanics

### `handover({ task, skill? })`

- `task` (string, required): what the next context must do. `skill` (string,
  optional): a skill id from the catalog.
- **Terminal.** At `provider.done`, if the tool calls include `handover`,
  `decideCompletion` returns `continue` and no tool of that round runs. The
  other calls in the same message are dropped, not executed, so there is nothing
  to cancel. This also covers a parallel round: no call has started yet.
- **New history**, in this order:
    1. the system prompt, rebuilt with the new skill (see below);
    2. the **original task** as the first user message, verbatim. It is always
       kept, so the new context cannot drift away from what the user asked;
    3. the brief as a user message, labelled as handed over from the previous
       context so the model does not take it for a user message.
- **Skill (optional).** The skill **replaces** the previous selected skill in
  the system prompt (the focus shifts). If `skill` is omitted, the new session
  has **no** selected skill: the previous one is not inherited. The skill
  catalog block stays. A passed id is validated against the catalog; an unknown
  id is an error result to the model and the history is **not** reset.
- **Limit.** `maxHandovers` per turn (a turn is one `userPrompt` or `feedback`
  value), default 3. The iteration counter is **not** reset, so `maxIterations`
  still bounds the turn. Above the limit the call returns an error result and
  the history stays.
- **Original task.** The first user message of the run, always. Later
  `feedback` turns are not the original task and are dropped with the rest of
  the history (the brief is what carries them forward).
- **Feed.** A `toolLog` chunk carries the brief, so the transcript shows the
  handover. The UI keeps the old messages; only the model forgets them.
- **State.** The node state hook saves the new history as usual, with the same
  `runId`.

### `skill({ id })`

- Returns the skill markdown as the tool result. It appends to the context, it
  does not reset it. An unknown id is an error result.
- Shares the lookup with `handover`. No second code path.

### Steer and pause

While a node is paused or steered it must not act. Incoming provider tokens are
ignored, so a `handover` call that finishes streaming during a pause does not
reset the history. P0 verifies what the loop does today on `steerControl` and
fixes it in this epic if tokens still land.

### Which nodes

- `defineLlmNode` nodes (OpenAI LLM, Fake LLM) and Sub-Agent: available, off by
  default.
- Review and Critique: **not available.** Their policy is a fixed
  accept/feedback contract.

### The tool description

The description is the product. It must teach the agent when and how to hand
over, in the tool text itself, not only in a prompt:

- when: context is noisy, the focus moves to another kind of work, a sub-goal is
  finished and its detail is no longer needed;
- when not: mid-task, to avoid a hard step, or because the context is merely
  long;
- what the brief must hold: the goal, decisions made and why, key facts, file
  paths and identifiers, what is done, the exact next step, how to verify;
- the consequence: everything else is forgotten, only the original task
  survives, the previous skill is dropped (pass `skill` to load one), and the
  call ends the turn's other calls;
- a short good example and a short bad example.

The `skill` description says to load a skill when the task matches its catalog
description, and not to reload one that is already in context.

## Phases

### P0 — Spike

Prove with the scripted fake LLM:

1. A scripted `handover` turn returns `continue` and the next provider call
   receives exactly `[system, original task, brief]`.
2. Other tool calls in the same message do not run.
3. Steer or pause during streaming leaves the history untouched.
4. A restored node (resume) continues from the new history.
5. The skill lookup can run inside the loop (where it gets the catalog and the
   skill reader).

Write findings into this file; stop for review if any check fails.

#### P0 results

Run on 2026-10-30 with `llm-loop/handover.test.ts` and the WS scenario
`execute-context-handover.ws.test.ts`.

1. **Reset shape.** The next provider call receives exactly
   `[system, first user message, brief]`; the loop emits `historySync` with the
   same messages. Tested.
2. **Mixed calls.** Other calls in the handover message are narrowed away at
   `provider.done` and never run. Tested. If the tool is not in the inventory,
   nothing is narrowed and the call returns the allowlist error. Tested.
3. **Pause.** Pause aborts the stream before `provider.done`, so a handover that
   finishes streaming afterwards never lands: one provider call, no
   `historySync`. Tested. No loop change was needed.
4. **Resume.** Not tested separately. The handover reaches the saved state
   through `historySync` and the existing end-of-turn commit of
   `{ history, runId }`.
5. **Skill lookup.** The loop gets a `readSkill(id)` callback. It comes from a new
   optional `promptContext` field, memoized per run on the server, so the
   skill list toggle is not required.

Deviations from the plan above:

- The tools are **not** harness builtins, so the id is not added to the three
  builtin id lists (`@langflower/tools`, shared, `llm-role-preset`). A node can
  only tighten the project floor, so a builtin whose floor is deny could never
  be switched on. Instead: `LLM_CONTROL_TOOL_IDS` (common-nodes presets, `deny`),
  `LLM_CONTROL_TOOL_OPTIONS` (shared, Inspector rows, only on OpenAI LLM, Fake
  LLM and Sub-Agent), and the UI table defaults these two ids to `deny`.
- `maxHandovers` is a constant (3), not an Inspector param.

### P1 — Tools

- `handover` and `skill` registrations, ids added to the three id lists, off by
  default in every preset, listed in the inspector.
- Loop policy: terminal handling, history rebuild, `maxHandovers`.
- Skill lookup by id, shared by both tools.
- Fake LLM: scripted handover and skill turns.
- Unit tests: the P0 checks, unknown skill, over the limit, mixed calls, tool
  denied (the call returns the denial and nothing resets), `skill` appends.

### P2 — Pattern and docs

- `Pattern - Context handover` skeleton workflow under
  `packages/server/skeleton/workflows/` with a `common-hint` manual. One agent
  with both tools allowed, a system prompt for two phases (research, then
  implement), and the manual's pitfalls. Added to the bootstrap test lists.
- Docs: `LLM_NODES.md`, node docs for OpenAI LLM, Fake LLM and Sub-Agent,
  `status-common-nodes.md`, the helper KB (`langflower-helper` SKILL.md in
  skeleton, `demo-project` and root `.langflower`), a new ADR for the loop-level
  control tools.
- Integration test through the WS bridge: scripted agent, handover, then the
  final answer.

## Prompt references

The `handover` description and the brief prefix were tuned against how other
tools brief a fresh context (checked 2026-10-30):

- OpenAI Codex CLI compaction prompt: "handoff summary for another LLM that will
  resume the task" with progress and decisions, constraints and user
  preferences, remaining work with next steps, critical data and references. A
  prefix tells the resuming model another model began the work, to build on it
  and not duplicate it
  ([community copy](https://gist.github.com/badlogic/cd2ef65b0697c4dbe2d13fbecb0a0a5f)).
- OpenCode and Claude Code compaction prompts: what was done, in progress,
  files modified, next steps, user constraints, key technical decisions and
  their rationale (same gist).
- Amp handoff: extract what the next task needs instead of summarizing; a good
  goal is specific and tied to one next step
  ([Amp](https://ampcode.com/news/handoff)).
- Anthropic, context engineering: keep decisions, unresolved bugs and
  implementation details; drop raw tool output; tune for recall first, then
  precision
  ([post](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).
- Anthropic, multi-agent research: a brief needs an objective, an output
  format, tool guidance and boundaries; vague one-liners cause duplicated work
  and gaps
  ([post](https://www.anthropic.com/engineering/multi-agent-research-system)).

What this added over the first draft: the brief must restate user instructions
given after the first message (only the first message survives), list files
changed with their state, record rejected options, give a finish line, and end
with a self-check. The prefix tells the new context it is continuing and not to
repeat finished work. Not yet measured against a real model.

## In scope

- `handover` and `skill` tools, loop handling, shared skill lookup, inspector
  entries, steer behaviour, the skeleton pattern, tests, docs.

## Out of scope

- Transfer of control to another agent (a loop handle without `taskResult`, epic 52).
- Automatic handover triggered by size. Compaction stays as it is.
- Persisting the dropped history. The feed already shows it.
- Handover in Review and Critique.

## Acceptance

1. With the tool off (default) the model never sees `handover` or `skill`, and
   the inspector shows both as denied.
2. With `handover` allowed, a call resets the history to system prompt,
   original task and brief, and the agent continues the turn.
3. The new system prompt carries the passed skill and not the previous one.
   Without `skill`, it carries no selected skill.
4. Other calls in the handover message do not run.
5. Pause or steer: no handover happens and late tokens are ignored.
6. `maxHandovers` and `maxIterations` both bound a handover loop.
7. The feed shows the handover and its brief.
8. A resumed node continues from the new history.
9. `skill` appends the skill and does not reset.
10. `Pattern - Context handover` seeds on bootstrap and runs.
11. Format, typecheck, `npm run test` (unit, docs-boundaries, integration),
    `dead-code` and `check-exports` pass.

## Decided

- Original task = first user message of the run.
- The handover `skill` is optional; omitted means no skill in the new session.
- A passed skill replaces the previous one.
- The `skill` tool is off by default, like `handover`.

## Open questions

None.

## Verify

Close-out: `npm run format`, `npm run typecheck`, `npm run test` (unit,
docs-boundaries, integration), `dead-code`, `check-exports`, then
`node build/tools/agent-run.mjs docs-gen`.
